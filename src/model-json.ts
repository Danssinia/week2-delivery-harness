/**
 * Asks models in order for one JSON answer: the first answer that parses as JSON (code fences
 * allowed) and passes `check` wins. Each model gets its own time limit. The models should be
 * routed (src/model-router.ts), so every try is in the ledger and obeys the budget and kill switch.
 */
import type { ModelRequest, ReaderModel } from "./ticket-reader.js";

export type JsonAnswer<T> = { ok: true; value: T; model: string } | { ok: false; reason: string };

export function parseJsonText(text: string): unknown {
  const body = text.trim().replace(/^```(?:json)?\s*|\s*```$/g, "");
  return JSON.parse(body);
}

export async function firstJson<T = unknown>(
  models: ReaderModel[],
  req: ModelRequest,
  opts: { timeoutMs?: number; check?: (v: unknown) => v is T } = {},
): Promise<JsonAnswer<T>> {
  const { timeoutMs = 20_000, check } = opts;
  if (models.length === 0) return { ok: false, reason: "no_model" };
  const failures: string[] = [];
  for (const m of models) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const text = await Promise.race([
        m.generate(req, ctrl.signal),
        new Promise<never>((_, rej) => ctrl.signal.addEventListener("abort", () => rej(new Error(`no answer within ${timeoutMs} ms`)))),
      ]);
      const value = parseJsonText(text);
      if (check && !check(value)) throw new Error("answer has the wrong shape");
      return { ok: true, value: value as T, model: m.name };
    } catch (err) {
      failures.push(`${m.name}: ${String((err as Error).message).slice(0, 160)}`);
    } finally {
      clearTimeout(timer);
    }
  }
  return { ok: false, reason: `no model answered: ${failures.join("; ")}`.slice(0, 1_000) };
}
