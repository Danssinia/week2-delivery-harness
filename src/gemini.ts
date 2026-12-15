/**
 * The ticket reader's real model: Google Gemini over the REST generateContent call, free tier,
 * our own key (spec: "Your harness calls models with your own keys").
 *
 * - The key goes in the `x-goog-api-key` header, never in the URL, a file or a log.
 * - Structured output: the facts JSON Schema in `generationConfig.responseFormat.text.schema`
 *   (Google's structured-output page, REST form). The answer is still checked by the reader.
 * - Errors become ModelCallError: 429 → rate_limited (with Google's retryDelay when given),
 *   5xx → unavailable, a blocked answer → refused, other 4xx → bad_request.
 */
import type { ReaderSettings } from "./config.js";
import { ModelCallError, type ModelRequest, type ReaderModel } from "./ticket-reader.js";

export const GEMINI_ENDPOINT = "https://generativelanguage.googleapis.com/v1beta";

export interface GeminiOptions {
  apiKey: string;
  model: string;
  endpoint?: string;
  fetch?: typeof fetch;
}

export function geminiModel(opts: GeminiOptions): ReaderModel {
  const { apiKey, model, endpoint = GEMINI_ENDPOINT, fetch: doFetch = fetch } = opts;
  const url = `${endpoint}/models/${encodeURIComponent(model)}:generateContent`;

  return {
    name: model,
    async generate(req: ModelRequest, signal: AbortSignal): Promise<string> {
      const body = {
        systemInstruction: { parts: [{ text: req.system }] },
        contents: [{ role: "user", parts: [{ text: req.user }] }],
        generationConfig: {
          temperature: 0,
          responseFormat: { text: { mimeType: "APPLICATION_JSON", schema: req.schema } },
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
        throw new ModelCallError("unavailable", `network error: ${(err as Error).message}`);
      }

      const data = (await res.json().catch(() => ({}))) as GeminiResponse;
      if (!res.ok) {
        const msg = `HTTP ${res.status}: ${(data.error?.message ?? res.statusText).slice(0, 300)}`;
        if (res.status === 429) throw new ModelCallError("rate_limited", msg, retryDelayMs(data));
        if (res.status >= 500) throw new ModelCallError("unavailable", msg);
        throw new ModelCallError("bad_request", msg);
      }

      if (data.promptFeedback?.blockReason) {
        throw new ModelCallError("refused", `blocked: ${data.promptFeedback.blockReason}`);
      }
      const cand = data.candidates?.[0];
      const text = cand?.content?.parts?.map((p) => p.text ?? "").join("") ?? "";
      if (!text) throw new ModelCallError("refused", `no text in the answer (finishReason ${cand?.finishReason ?? "none"})`);
      return text;
    },
  };
}

/** The real model from the settings, or null when GEMINI_API_KEY is not set. */
export function readerModelFrom(settings: ReaderSettings): ReaderModel | null {
  return settings.apiKey ? geminiModel({ apiKey: settings.apiKey, model: settings.model }) : null;
}

interface GeminiResponse {
  candidates?: Array<{ content?: { parts?: Array<{ text?: string }> }; finishReason?: string }>;
  promptFeedback?: { blockReason?: string };
  error?: { message?: string; details?: Array<{ retryDelay?: string }> };
}

/** Google's RetryInfo, e.g. "12s" or "1.5s", in ms. */
function retryDelayMs(data: GeminiResponse): number | undefined {
  for (const d of data.error?.details ?? []) {
    const m = /^(\d+(?:\.\d+)?)s$/.exec(d.retryDelay ?? "");
    if (m) return Math.round(Number(m[1]) * 1000);
  }
  return undefined;
}
