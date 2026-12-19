/**
 * Retrying the order's early READ-ONLY setup steps (view, tools/list, policy pages) on a timeout or
 * a network failure (2026-12-18: one minute without internet made `view` time out once, and the
 * whole order failed).
 *
 * - Up to `retries` more tries (DEFAULT 3) after the first, each with its own time limit and a fresh
 *   world session, after growing pauses (5 s, 15 s, 30 s). A tool error the world answered (a
 *   WorldError such as tool_not_allowed) is not retried: asking again would get the same answer.
 * - Refuses anything that changes something: a mutating tool or a money tool is never retried here.
 *   Those go through the world client and the harness ops, where a retry only ever re-sends the
 *   same idempotency key, so a call that did land is answered from its first result.
 * - Every retry is a line in the ledger (retries.jsonl) and the harness log.
 */
import type { Ledger } from "./ledger.js";
import type { Logger } from "./log.js";
import { isMoneyTool } from "./runtime/harness-ops.js";
import { isOrderingError, isRetryable, MUTATING_TOOLS, WorldError } from "./world-client.js";

export const SETUP_RETRY_PAUSES_MS = [5_000, 15_000, 30_000];
export const SETUP_ATTEMPT_TIMEOUT_MS = 30_000;
/** Pause before retrying a sequence ordering error (expected_seq): a fresh session fixes it at once. */
export const ORDERING_RETRY_PAUSE_MS = 500;

export class NotReadOnly extends Error {}

export async function retryRead<T>(
  what: string,
  attempt: () => Promise<T>,
  o: {
    ledger: Ledger;
    logger: Logger;
    runId: string | null;
    productId: string | null;
    /** Called before each retry: e.g. close the world client so the next try opens a fresh session. */
    reset?: () => Promise<void> | void;
    retries?: number;
    pausesMs?: number[];
    attemptTimeoutMs?: number;
    sleep?: (ms: number) => Promise<void>;
  },
): Promise<T> {
  if (MUTATING_TOOLS.has(what) || isMoneyTool(what)) throw new NotReadOnly(`${what} changes something: it is never retried as a read`);
  const retries = o.retries ?? 3;
  const pauses = o.pausesMs ?? SETUP_RETRY_PAUSES_MS;
  const limit = o.attemptTimeoutMs ?? SETUP_ATTEMPT_TIMEOUT_MS;
  const sleep = o.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  for (let n = 1; ; n++) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const v = await Promise.race([
        attempt(),
        new Promise<never>((_, rej) => {
          timer = setTimeout(() => rej(new Error(`${what} timed out after ${limit} ms`)), limit);
        }),
      ]);
      if (n > 1) o.ledger.retry({ run_id: o.runId, product_id: o.productId, kind: "setup_read", what, attempt: n, wait_ms: 0, error: "", outcome: "recovered" });
      return v;
    } catch (err) {
      const ordering = isOrderingError(err);
      const worldSaidNo = err instanceof WorldError && !isRetryable(err);
      const retryable = ordering || (!worldSaidNo && (isRetryable(err) || /timed out/i.test(String(err))));
      const last = n > retries;
      const wait = ordering ? ORDERING_RETRY_PAUSE_MS : (pauses[Math.min(n - 1, pauses.length - 1)] ?? 30_000);
      o.ledger.retry({ run_id: o.runId, product_id: o.productId, kind: "setup_read", what, attempt: n, wait_ms: retryable && !last ? wait : 0, error: String((err as Error)?.message ?? err), outcome: retryable && !last ? "retrying" : "gave_up" });
      o.logger.event(retryable && !last ? "setup_retry" : "setup_gave_up", { run_id: o.runId, product_id: o.productId, what, attempt: n, wait_ms: wait, error: String((err as Error)?.message ?? err).slice(0, 200) });
      if (!retryable || last) throw err;
      await o.reset?.();
      await sleep(wait);
    } finally {
      clearTimeout(timer);
    }
  }
}
