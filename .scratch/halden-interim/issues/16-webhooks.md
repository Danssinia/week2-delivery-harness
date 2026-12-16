# 16: Webhooks: approvals (approved and rejected) and refund.settled

**Chunk:** 4 · **Rubric row:** End to end; Results on the solved case · **Spec:** Refund desk webhook handler; Exactly once table

**What to build:** `approval.decided` and `refund.settled` arrive as **webhook items**, not deliveries ("Some events reach your app as webhooks … not through deliver"). Approved → `payments_refund` with the stored amount and key, a reply naming the rules (E2: R1, R5, R10), solved. Rejected → no money, an internal note, `with_person` (DEFAULT D7). `refund.settled` → recorded against its `refund_id`, nothing else changes. Every webhook item is answered within "10 s". Duplicates and out-of-order arrivals change nothing: "deduplicate on webhook-id and the event's own ids".

**Blocked by:** 15

**Status:** done

- [x] E2 approved → exactly one refund of 41200, reply naming R1, R5, R10, solved.
- [x] Same webhook again (same webhook-id) → no world calls.
- [x] Same `approval_id` with a different webhook-id → no world calls.
- [x] Rejected approval → no money call, internal note, `with_person`.
- [x] `refund.settled` before and after a duplicate approval → recorded once, no world change.
- [x] Unknown `approval_id` → logged, no action.
- [x] Every webhook item gets its reply within 10 s; webhooks are logged with their ids and outcome.

**How to test:** Seam 1 with fake webhook items, in normal, duplicated and shuffled orders.

## Comments

Done (2026-12-16): `src/webhook.ts` (reads the relay item, dedupes on the webhook id per run, replies `{}` within 8 s and lets slower work finish in the background), the desk's `webhook` in `src/refund-desk.ts`, wired in `main.ts` through `createItemHandler(…, webhook)`. Tests: `test/webhooks.test.ts`.

- approval.decided: pending approval by `approval_id` (else by `subject`); a decided one changes nothing; once per approval (`approval_decided`), so two copies at once pay once. Approved → `payments_get_order`, then per line: our stored refund under the same key, then the order's refunded amount (`paid − refunded` below the amount → not paid again), then `payments_refund` with the stored key and reason; reply prepared at the request (names R1, R5, R10); solved. Rejected → note, `with_person` (D7). A failed payout → note, `with_person`, state `failed` (no retry on its own). Unknown approval → logged and stored as `approval_unknown`, no action.
- refund.settled: recorded once per `refund_id` (`refund_settled`), before or after its refund; the refund record gets `settled: true`. No world calls.
- Every refund (with or without approval) is stored by key and by `refund_id`.
- GUESSES (logged whole when used, `webhook_shape`): where the envelope sits in the relay item (`body`, else `payload`, `event`, `webhook`, `args`, `data`, the item) and the webhook id (`webhook_id`, `headers["webhook-id"]`, `id`; else `<type>:<event id>`).
