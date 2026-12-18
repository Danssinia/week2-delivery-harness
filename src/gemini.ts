/**
 * The ticket reader's real model: Google Gemini over the REST generateContent call, free tier,
 * our own key (spec: "Your harness calls models with your own keys").
 *
 * - The key goes in the `x-goog-api-key` header, never in the URL, a file or a log.
 * - Structured output: the facts JSON Schema in `generationConfig.responseFormat.text.schema`
 *   with mimeType `APPLICATION_JSON` (Google's structured-output page, REST example, checked
 *   Dec 2026). The answer is still checked by the reader.
 * - Thinking at the lowest level the model accepts (`thinkingConfig.thinkingLevel`, DEFAULT
 *   `low`): we only extract facts. No `temperature`: Google's thinking page says Gemini 3.6+
 *   ignores it and to remove it, so Gemini has no more deterministic setting. Consistency comes
 *   from the reader's cache (one reading per order and text).
 * - Errors become ModelCallError with the HTTP status and Google's own message: 429 →
 *   rate_limited, 5xx → unavailable (both with Retry-After / RetryInfo when given), a network
 *   failure → unavailable (with its cause), a blocked or empty answer → refused, 404 or 410 →
 *   gone (skipped from then on), other 4xx → bad_request.
 */
import { ModelCallError, type ModelRequest, type ModelUsage, type ReaderModel } from "./ticket-reader.js";

export const GEMINI_ENDPOINT = "https://generativelanguage.googleapis.com/v1beta";

export interface GeminiOptions {
  apiKey: string;
  model: string;
  /** Gemini's thinkingLevel; omitted when undefined. */
  thinkingLevel?: string;
  endpoint?: string;
  fetch?: typeof fetch;
}

export function geminiModel(opts: GeminiOptions): ReaderModel {
  const { apiKey, model, thinkingLevel, endpoint = GEMINI_ENDPOINT, fetch: doFetch = fetch } = opts;
  const url = `${endpoint}/models/${encodeURIComponent(model)}:generateContent`;

  return {
    name: model,
    provider: "gemini",
    async generate(req: ModelRequest, signal: AbortSignal, report?: (usage: ModelUsage) => void): Promise<string> {
      const body = {
        systemInstruction: { parts: [{ text: req.system }] },
        contents: [{ role: "user", parts: [{ text: req.user }] }],
        generationConfig: {
          responseFormat: { text: { mimeType: "APPLICATION_JSON", schema: req.schema } },
          ...(thinkingLevel ? { thinkingConfig: { thinkingLevel } } : {}),
        },
      };

      let res: Response;
      try {
        res = await doFetch(url, {
          method: "POST",
          headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
          body: JSON.stringify(body),
          signal,
        });
      } catch (err) {
        if (signal.aborted) throw new ModelCallError("timeout", "the call was stopped at the time limit");
        const e = err as Error & { cause?: { code?: string; message?: string } };
        const cause = e.cause ? ` (${[e.cause.code, e.cause.message].filter(Boolean).join(": ")})` : "";
        throw new ModelCallError("unavailable", `network error: ${e.message}${cause}`);
      }

      const raw = await res.text().catch(() => "");
      let data: GeminiResponse = {};
      try {
        data = JSON.parse(raw) as GeminiResponse;
      } catch {
        /* not JSON: the raw text goes in the message below */
      }
      if (!res.ok) {
        const said = data.error ? `${data.error.status ?? ""} ${data.error.message ?? ""}`.trim() : raw || res.statusText;
        const msg = `${model} HTTP ${res.status}: ${said.slice(0, 400)}`;
        const wait = retryAfterHeaderMs(res.headers.get("retry-after")) ?? retryDelayMs(data);
        if (res.status === 429) throw new ModelCallError("rate_limited", msg, wait);
        if (res.status >= 500) throw new ModelCallError("unavailable", msg, wait);
        if (res.status === 404 || res.status === 410) throw new ModelCallError("gone", msg);
        throw new ModelCallError("bad_request", msg);
      }

      if (data.usageMetadata) {
        report?.({ tokensIn: data.usageMetadata.promptTokenCount, tokensOut: (data.usageMetadata.candidatesTokenCount ?? 0) + (data.usageMetadata.thoughtsTokenCount ?? 0) });
      }
      if (data.promptFeedback?.blockReason) {
        throw new ModelCallError("refused", `${model} blocked: ${data.promptFeedback.blockReason}`);
      }
      const cand = data.candidates?.[0];
      const text = cand?.content?.parts?.map((p) => p.text ?? "").join("") ?? "";
      if (!text) throw new ModelCallError("refused", `${model}: no text in the answer (finishReason ${cand?.finishReason ?? "none"})`);
      return text;
    },
  };
}

interface GeminiResponse {
  candidates?: Array<{ content?: { parts?: Array<{ text?: string }> }; finishReason?: string }>;
  promptFeedback?: { blockReason?: string };
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number };
  error?: { message?: string; status?: string; details?: Array<{ retryDelay?: string }> };
}

/** An HTTP Retry-After header in seconds (a date form is ignored), in ms. */
function retryAfterHeaderMs(v: string | null): number | undefined {
  const n = Number(v);
  return v && Number.isFinite(n) && n >= 0 ? Math.round(n * 1000) : undefined;
}

/** Google's RetryInfo, e.g. "12s" or "1.5s", in ms. */
function retryDelayMs(data: GeminiResponse): number | undefined {
  for (const d of data.error?.details ?? []) {
    const m = /^(\d+(?:\.\d+)?)s$/.exec(d.retryDelay ?? "");
    if (m) return Math.round(Number(m[1]) * 1000);
  }
  return undefined;
}
