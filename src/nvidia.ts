/**
 * The ticket reader's first model backup: NVIDIA's hosted API (build.nvidia.com), which is
 * OpenAI-compatible, with our own key.
 *
 * From NVIDIA's API reference (docs.api.nvidia.com, checked Dec 2026):
 * - `POST https://integrate.api.nvidia.com/v1/chat/completions`, `Authorization: Bearer <key>`.
 *   The key goes only in that header, never in the URL, a file or a log.
 * - DEFAULT model `nvidia/nemotron-3-nano-30b-a3b` ("a unified model for both reasoning and
 *   non-reasoning tasks"), a setting: HARNESS_NVIDIA_MODEL.
 * - The hosted request schema lists no JSON-schema option (`response_format` / `guided_json`), so
 *   the facts JSON Schema goes in the system message and the reader checks the answer strictly.
 * - Thinking off: `chat_template_kwargs: {enable_thinking: false}`, the field NVIDIA's own
 *   request examples use (they show `true`; `false` is the model card's way to turn it off).
 * - `stream: false` (the hosted default is true).
 * - Errors become ModelCallError with the HTTP status and NVIDIA's message: 429 → rate_limited
 *   (free limit about 40 requests a minute; Retry-After respected), 5xx → unavailable, 404 or 410
 *   → gone (the model is unknown or end of life; the reader skips it from then on), other 4xx →
 *   bad_request.
 */
import { ModelCallError, type ModelRequest, type ModelUsage, type ReaderModel } from "./ticket-reader.js";

export const NVIDIA_ENDPOINT = "https://integrate.api.nvidia.com/v1";

export interface NvidiaOptions {
  apiKey: string;
  model: string;
  /** Sends `chat_template_kwargs: {enable_thinking: false}`. DEFAULT true. */
  thinkingOff?: boolean;
  /** The most tokens one answer may use. DEFAULT 1024 (a ticket reading); a mold needs more. */
  maxTokens?: number;
  endpoint?: string;
  fetch?: typeof fetch;
}

export function nvidiaModel(opts: NvidiaOptions): ReaderModel {
  const { apiKey, model, thinkingOff = true, maxTokens = 1024, endpoint = NVIDIA_ENDPOINT, fetch: doFetch = fetch } = opts;
  const url = `${endpoint}/chat/completions`;

  return {
    name: model,
    provider: "nvidia",
    async generate(req: ModelRequest, signal: AbortSignal, report?: (usage: ModelUsage) => void): Promise<string> {
      const system = `${req.system}\n\nThe JSON object must match this JSON Schema exactly (no other fields, no prose, no code fences):\n${JSON.stringify(req.schema)}`;
      const body = {
        model,
        messages: [
          { role: "system", content: system },
          { role: "user", content: req.user },
        ],
        // As deterministic as the hosted API allows: its schema has temperature > 0 (exclusive),
        // so the smallest step, a tiny top_p (nearly greedy) and a fixed seed.
        temperature: 0.01,
        top_p: 0.01,
        seed: 42,
        max_tokens: maxTokens,
        stream: false,
        ...(thinkingOff ? { chat_template_kwargs: { enable_thinking: false } } : {}),
      };

      let res: Response;
      try {
        res = await doFetch(url, {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json", authorization: `Bearer ${apiKey}` },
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
      let data: NvidiaResponse = {};
      try {
        data = JSON.parse(raw) as NvidiaResponse;
      } catch {
        /* not JSON: the raw text goes in the message below */
      }
      if (!res.ok) {
        const said = errorText(data) ?? (raw || res.statusText);
        const msg = `${model} HTTP ${res.status}: ${said.slice(0, 400)}`;
        const wait = retryAfterMs(res.headers.get("retry-after"));
        if (res.status === 429) throw new ModelCallError("rate_limited", msg, wait);
        if (res.status >= 500) throw new ModelCallError("unavailable", msg, wait);
        if (res.status === 404 || res.status === 410) throw new ModelCallError("gone", msg);
        throw new ModelCallError("bad_request", msg);
      }

      if (data.usage) report?.({ tokensIn: data.usage.prompt_tokens, tokensOut: data.usage.completion_tokens });
      const choice = data.choices?.[0];
      const text = choice?.message?.content ?? "";
      if (!text.trim()) throw new ModelCallError("refused", `${model}: no text in the answer (finish_reason ${choice?.finish_reason ?? "none"})`);
      return text;
    },
  };
}

interface NvidiaResponse {
  choices?: Array<{ message?: { content?: string | null }; finish_reason?: string }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
  error?: { message?: string } | string;
  detail?: string;
  title?: string;
}

function errorText(d: NvidiaResponse): string | undefined {
  if (typeof d.error === "string") return d.error;
  return d.error?.message ?? d.detail ?? d.title;
}

/** An HTTP Retry-After header in seconds (a date form is ignored), in ms. */
function retryAfterMs(v: string | null): number | undefined {
  const n = Number(v);
  return v && Number.isFinite(n) && n >= 0 ? Math.round(n * 1000) : undefined;
}
