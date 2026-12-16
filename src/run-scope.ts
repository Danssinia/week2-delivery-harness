/**
 * Everything that detects a repeat is scoped to the Sim Hours run (fix after the second
 * factory-contract-check run, 2026-12-16): a new run reused `order_id` "check-order-1" and
 * request ids like "CK-1", and an order-id-only memory answered `order_repeat`, so the new run never
 * started.
 *
 * Where run_id lives: `submit_order` has it in its args (`run_id`, required); every inbox item
 * carries it at the top level (`"run_id": "01a27db5-…"`, beside `message_id`; `null` on health
 * items). The relay loop passes the item's run_id to every tool call (CallContext.runId).
 *
 * Scoped to the run: orders, deliveries (request_id and repeat_of), stored decisions, the live
 * version, world tokens and tool lists, discovery records, and (from ticket 13) approvals, pending
 * items and the idempotency keys sent to the world. Not scoped: the ticket reader's cache (order id
 * + text), which stores facts only, never decisions.
 */

/** Used when an item has no run_id (health items, or tests). */
export const NO_RUN = "no-run";

/** A memory key for `id` inside run `runId`. */
export function runKey(runId: string | null | undefined, id: string): string {
  return `${runId || NO_RUN}/${id}`;
}

/**
 * An idempotency key for a world call: the run, then what makes the call "the same" (e.g. ticket,
 * line, action), so a new run never collides with an old one.
 *   idempotencyKey(run, "CK-1", "L1", "refund") → "<run>:CK-1:L1:refund"
 */
export function idempotencyKey(runId: string | null | undefined, ...parts: Array<string | number>): string {
  if (parts.length === 0) throw new Error("an idempotency key needs at least one part besides the run");
  return [runId || NO_RUN, ...parts.map(String)].join(":");
}
