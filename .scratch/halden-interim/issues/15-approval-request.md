# 15: Approval request and deferred

**Chunk:** 4 · **Rubric row:** End to end; Results on the solved case · **Spec:** Refund desk; Approvals

**What to build:** When a refund or credit is above the approval limit ("Any single refund or credit above $250 waits for approval"), the app calls `teamchat_request_approval` on channel `refund-approvals` (without the `#`: "Passing "#refund-approvals" returns channel_unknown") with "the amount, a summary and an idempotency key", adds an internal note, stores the pending approval (`approval_id` → ticket, line, amount, key) and answers the delivery `deferred` ("deferred means accepted and waiting … it is not retried").

**Blocked by:** 13

**Status:** ready-for-agent

- [ ] E2 → one approval request for 41200 on `refund-approvals`, an internal note, answer `deferred`, no refund yet.
- [ ] The approval request's idempotency key comes from ticket + line + "approval".
- [ ] The pending approval is stored.

**How to test:** Seam 1 with E2. Check the fake team chat received exactly one request with the right channel name.
