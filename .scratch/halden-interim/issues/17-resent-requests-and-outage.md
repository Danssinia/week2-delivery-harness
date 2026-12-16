# 17: Re-sent requests and the help desk outage

**Chunk:** 4 (last ticket of the chunk) · **Rubric row:** Results on the solved case (no repeated side effects); End to end · **Spec:** Exactly once (backup, R6 trap); Help desk outage

**What to build:** Two safety nets. (1) A re-sent request ("Re-deliveries carry a new request_id") reuses the stored decision for that ticket and line and never re-runs R6; before any money call the app re-reads the order and, if the line's `refunded` already includes this decision's amount, records success and makes no call. (2) During "a short help-desk 503 outage", calls are retried inside the deadline (counted from `sent_wall_ms`); if still failing near the deadline, the delivery is answered `deferred` and the work finishes in the background with the same keys, exactly once.

**Blocked by:** 14

**Status:** done

- [x] E1 re-sent with a new `request_id` → same decision, no second refund, no remainder refund (the R6 trap).
- [x] Same, with the fake payments service "forgetting" its keys → the already-refunded check alone stops the payment.
- [x] A 503 burst shorter than the deadline → `handled` after retries.
- [x] A 503 burst longer than the deadline → `deferred` in time; the work completes once after the outage.
- [x] *(Can drop if time is short)* Restart between the first send and the re-send → same result.
- [x] Write `docs/explain/4-deliveries-and-webhooks.md`: at most 15 lines, beginner English, ending with 3 sentences to say at standup.

**How to test:** Seam 1 with the fake world's fault switches (503s, forgotten keys).

## Comments

Done (2026-12-16): `src/refund-desk.ts`, tests in `test/resend-and-outage.test.ts`.

- Re-sent: same ticket + text → stored decision (as before); same order + text under a new ticket id → the stored decision too (`refund_desk_same_order_and_text`). A pending approval is not asked again (`approval_already_requested`).
- Never act twice: each money/goods action recorded per run + order + line + action (`money_done`); before a refund the order is re-read, and `refunded` minus the snapshot taken at the decision (`refunded_before`) must not already cover the amount (`refund_already_on_order`). Works for kit parts sharing a line. The approval payout uses the same guards.
- Outage: world calls retry 503s with backoff for up to 10 min; the delivery is answered by deadline − 15 s (120 s when the item has none) → `deferred` if not done (`delivery_deferred_in_time`), and the same work finishes in the background once (`delivery_finished_in_background`). Two deliveries for one ticket at once share the work (`ticket_already_running`). Shutdown waits for it.
- Reader under load: NVIDIA budget 25 s (was 10 s), 12 s per call (was 5 s); everything still stops 15 s before the deadline.
