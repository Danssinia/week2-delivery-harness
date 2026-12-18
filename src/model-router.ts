/**
 * The model router: the one door every model call goes through (plan piece 1).
 *
 * `routed(model, …)` wraps any model (NVIDIA, Gemini, OpenRouter, or a fake in tests) so that each
 * call:
 *   1. is refused at once if the run's kill switch is on;
 *   2. for a paid model, reserves its estimated cost from the run's budget first, and is refused
 *      if that would pass the budget (src/model-guard.ts);
 *   3. is timed, and its tokens and cost are written to the ledger as one `model-calls` line,
 *      whatever the outcome (src/ledger.ts).
 * A refused call throws ModelCallError("refused"), which the reader never retries: it moves to
 * the next model or hands the ticket to a person.
 *
 * Which run, product and request a call belongs to comes from `withCallContext` (Node's
 * AsyncLocalStorage), set once around each delivery or stage. So the models themselves stay
 * unchanged.
 *
 * Prices: free tiers (NVIDIA, Gemini) cost 0 and need no budget. A paid model needs a price
 * (dollars per million tokens, in and out); without one it is not routed at all (see
 * reader-models.ts), so nothing can spend money unmetered.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { weekStartUtc, type CostKind, type Ledger } from "./ledger.js";
import type { ModelGuard } from "./model-guard.js";
import { ModelCallError, type ModelRequest, type ModelUsage, type ReaderModel } from "./ticket-reader.js";

export interface CallContext {
  run_id: string | null;
  product_id: string | null;
  /** What the calls serve: a request_id, a stage entry id, a question id … */
  ref: string | null;
  /** Overrides the purpose given to `routed` (e.g. a model shared by reader and examiner). */
  purpose?: string;
}

const store = new AsyncLocalStorage<CallContext>();

/** Runs `fn` with `ctx` as the context of every routed model call made inside it. */
export function withCallContext<T>(ctx: CallContext, fn: () => T): T {
  return store.run(ctx, fn);
}

export function callContext(): CallContext | undefined {
  return store.getStore();
}

/** US dollars per million tokens. */
export interface Price {
  inPerM: number;
  outPerM: number;
}

export interface RouteOptions {
  purpose: string;
  ledger: Ledger;
  guard: ModelGuard;
  /** Omit for a free model. */
  price?: Price;
  /** The most tokens one answer may use: the output part of the cost estimate. DEFAULT 1024. */
  maxOutTokens?: number;
  /**
   * A paid provider's weekly cap in dollars (all runs, from the ledger, since Monday 00:00 UTC).
   * A call that would pass it is refused before it is sent, so the chain falls back to the next
   * model; the ledger line says why (outcome `weekly_cap`).
   */
  weeklyCapUsd?: number;
  now?: () => number;
}

/** About 4 characters per token: rough, used only when the provider gives no figure. */
export const estimateTokens = (chars: number) => Math.ceil(chars / 4);

export function costOf(price: Price, tokensIn: number, tokensOut: number): number {
  return (tokensIn * price.inPerM + tokensOut * price.outPerM) / 1_000_000;
}

export function routed(model: ReaderModel, opts: RouteOptions): ReaderModel {
  const { ledger, guard, price, maxOutTokens = 1024, now = Date.now } = opts;

  return {
    name: model.name,
    provider: model.provider,
    async generate(req: ModelRequest, signal: AbortSignal, report?: (u: ModelUsage) => void): Promise<string> {
      const ctx = callContext();
      const runId = ctx?.run_id ?? null;
      const promptChars = req.system.length + req.user.length + JSON.stringify(req.schema).length;
      const base = {
        run_id: runId,
        product_id: ctx?.product_id ?? null,
        purpose: ctx?.purpose ?? opts.purpose,
        ref: ctx?.ref ?? null,
        provider: model.provider,
        model: model.name,
      };
      const write = (outcome: string, ms: number, tokensIn: number, tokensOut: number, source: "provider" | "estimate", cost: number, kind: CostKind, note?: string) =>
        ledger.modelCall({ ...base, tokens_in: tokensIn, tokens_out: tokensOut, usage_source: source, cost_usd: cost, cost_kind: kind, ms, outcome, ...(note ? { note } : {}) });

      // 1. Kill switch: free and paid alike.
      if (guard.killed(runId)) {
        write("killed", 0, 0, 0, "estimate", 0, price ? "estimate" : "free");
        throw new ModelCallError("refused", "kill switch is on: no model calls");
      }

      // 2. Budget, for paid models only: first the provider's weekly cap (all runs), then the run's.
      const estimate = price ? costOf(price, estimateTokens(promptChars), maxOutTokens) : 0;
      if (price && opts.weeklyCapUsd !== undefined) {
        const since = weekStartUtc(now());
        const spent = ledger.spentSince(model.provider, since);
        if (spent + estimate > opts.weeklyCapUsd) {
          const why = `fallback: ${model.provider} weekly cap $${opts.weeklyCapUsd.toFixed(2)} reached ($${spent.toFixed(4)} spent since ${new Date(since).toISOString()} + this call ~$${estimate.toFixed(4)}); the next model in the chain is used`;
          write("weekly_cap", 0, 0, 0, "estimate", 0, "estimate", why);
          throw new ModelCallError("refused", why);
        }
      }
      let settle: (usd: number) => void = () => {};
      if (price) {
        const r = guard.reserve(runId, estimate);
        if (!r.ok) {
          write(r.reason, 0, 0, 0, "estimate", 0, "estimate");
          throw new ModelCallError("refused", r.detail);
        }
        settle = r.settle;
      }

      // 3. The call, timed and written down.
      let usage: ModelUsage = {};
      const started = now();
      try {
        const text = await model.generate(req, signal, (u) => {
          usage = u;
          report?.(u);
        });
        const fromProvider = usage.tokensIn !== undefined && usage.tokensOut !== undefined;
        const tIn = usage.tokensIn ?? estimateTokens(promptChars);
        const tOut = usage.tokensOut ?? estimateTokens(text.length);
        let cost = 0;
        let kind: CostKind = "free";
        if (price) {
          kind = usage.costUsd !== undefined ? "billed" : "estimate";
          cost = usage.costUsd ?? costOf(price, tIn, tOut);
        }
        settle(cost);
        write("ok", now() - started, tIn, tOut, fromProvider ? "provider" : "estimate", cost, kind);
        return text;
      } catch (err) {
        const failure = err instanceof ModelCallError ? err.failure : "error";
        // A call stopped at its time limit may still be billed: keep the estimate to be safe.
        const cost = price && failure === "timeout" ? estimate : (usage.costUsd ?? 0);
        settle(cost);
        write(failure, now() - started, usage.tokensIn ?? 0, usage.tokensOut ?? 0, usage.tokensIn !== undefined ? "provider" : "estimate", cost, price ? (usage.costUsd !== undefined ? "billed" : "estimate") : "free");
        throw err;
      }
    },
  };
}
