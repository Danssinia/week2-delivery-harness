# 17: Re-sent requests and the help desk outage

**Chunk:** 4 (last ticket of the chunk) · **Rubric row:** Results on the solved case (no repeated side effects); End to end · **Spec:** Exactly once (backup, R6 trap); Help desk outage

**What to build:** Two safety nets. (1) A re-sent request ("Re-deliveries carry a new request_id") reuses the stored decision for that ticket and line and never re-runs R6; before any money call the app re-reads the order and, if the line's `refunded` already includes this decision's amount, records success and makes no call. (2) During "a short help-desk 503 outage", calls are retried inside the deadline (counted from `sent_wall_ms`); if still failing near the deadline, the delivery is answered `deferred` and the work finishes in the background with the same keys, exactly once.

**Blocked by:** 14

**Status:** ready-for-agent

- [ ] E1 re-sent with a new `request_id` → same decision, no second refund, no remainder refund (the R6 trap).
- [ ] Same, with the fake payments service "forgetting" its keys → the already-refunded check alone stops the payment.
- [ ] A 503 burst shorter than the deadline → `handled` after retries.
- [ ] A 503 burst longer than the deadline → `deferred` in time; the work completes once after the outage.
- [ ] *(Can drop if time is short)* Restart between the first send and the re-send → same result.
- [ ] Write `docs/explain/4-deliveries-and-webhooks.md`: at most 15 lines, beginner English, ending with 3 sentences to say at standup.

**How to test:** Seam 1 with the fake world's fault switches (503s, forgotten keys).
