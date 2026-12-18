/**
 * OpenRouter: one paid, OpenAI-compatible model service, with our own key (OPENROUTER_API_KEY,
 * $3 of credit). Used by the examiner (piece 6) and as the reader's backup after NVIDIA.
 *
 * - `POST <endpoint>/chat/completions`, `Authorization: Bearer <key>`. The key goes only in that
 *   header, never in a URL, a file, a log or an error message.
 * - Structured output: `response_format: {type: "json_schema", json_schema: {name, strict, schema}}`.
 *   The answer is still checked by whoever asked (the reader validates it strictly).
 * - `usage: {include: true}` asks OpenRouter to put the call's cost in `usage.cost` (dollars);
 *   it is reported to the model router, which writes it to the ledger as `billed`. If a reply has
 *   no cost, the router falls back to the price table. TO CHECK when the key arrives: the field
 *   names on a real reply (this client was built against a fake).
 * - Errors become ModelCallError: 402 (out of credit) → refused (never retried), 429 →
 *   rate_limited, 5xx → unavailable, 404/410 → gone, other 4xx → bad_request.
 */
import { ModelCallError, type ModelRequest, type ModelUsage, type ReaderModel } from "./ticket-reader.js";

export const OPENROUTER_ENDPOINT = "https://openrouter.ai/api/v1";

export interface OpenRouterOptions {
  apiKey: string;
  model: string;
  /** The most tokens one answer may use. Also the router's cost estimate before the call. DEFAULT 1024. */
  maxTokens?: number;
  endpoint?: string;
  fetch?: typeof fetch;
}

export function openRouterModel(opts: OpenRouterOptions): ReaderModel & { maxTokens: number } {
  const { apiKey, model, maxTokens = 1024, endpoint = OPENROUTER_ENDPOINT, fetch: doFetch = fetch } = opts;
  const url = `${endpoint}/chat/completions`;

  return {
    name: model,
    provider: "openrouter",
    maxTokens,
    async generate(req: ModelRequest, signal: AbortSignal, report?: (usage: ModelUsage) => void): Promise<string> {
      const body = {
        model,
        messages: [
          { role: "system", content: req.system },
          { role: "user", content: req.user },
        ],
        response_format: { type: "json_schema", json_schema: { name: "answer", strict: true, schema: req.schema } },
        temperature: 0,
        max_tokens: maxTokens,
        stream: false,
        usage: { include: true },
      };

      let res: Response;
      try {
        res = await doFetch(url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json",
            authorization: `Bearer ${apiKey}`,
            "x-title": "delivery-harness",
          },
          body: JSON.stringify(body),
          signal,
        });
      } catch (err) {
        if (signal.aborted) throw new ModelCallError("timeout", "the call was stopped at the time limit");
        const e = err as Error & { cause?: { code?: string } };
        throw new ModelCallError("unavailable", `network error: ${e.message}${e.cause?.code ? ` (${e.cause.code})` : ""}`);
      }

      const raw = await res.text().catch(() => "");
      let data: OpenRouterResponse = {};
      try {
        data = JSON.parse(raw) as OpenRouterResponse;
      } catch {
        /* not JSON */
      }
      if (!res.ok) {
        const said = (typeof data.error === "string" ? data.error : data.error?.message) ?? (raw || res.statusText);
        const msg = `${model} HTTP ${res.status}: ${said.replaceAll(apiKey, "[masked]").slice(0, 400)}`;
        const wait = retryAfterMs(res.headers.get("retry-after"));
        if (res.status === 402) throw new ModelCallError("refused", `out of credit: ${msg}`);
        if (res.status === 429) throw new ModelCallError("rate_limited", msg, wait);
        if (res.status >= 500) throw new ModelCallError("unavailable", msg, wait);
        if (res.status === 404 || res.status === 410) throw new ModelCallError("gone", msg);
        throw new ModelCallError("bad_request", msg);
      }

      if (data.usage) {
        report?.({
          tokensIn: data.usage.prompt_tokens,
          tokensOut: data.usage.completion_tokens,
          costUsd: typeof data.usage.cost === "number" ? data.usage.cost : undefined,
        });
      }
      const choice = data.choices?.[0];
      const text = choice?.message?.content ?? "";
      if (!text.trim()) throw new ModelCallError("refused", `${model}: no text in the answer (finish_reason ${choice?.finish_reason ?? "none"})`);
      return text;
    },
  };
}

interface OpenRouterResponse {
  choices?: Array<{ message?: { content?: string | null }; finish_reason?: string }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number; cost?: number };
  error?: { message?: string; code?: number } | string;
}

function retryAfterMs(v: string | null): number | undefined {
  const n = Number(v);
  return v && Number.isFinite(n) && n >= 0 ? Math.round(n * 1000) : undefined;
}
