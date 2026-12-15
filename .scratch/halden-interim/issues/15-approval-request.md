# 15: Approval request and deferred

**Chunk:** 4 · **Rubric row:** End to end; Results on the solved case · **Spec:** Refund desk; Approvals

**What to build:** When a refund or credit is above the approval limit ("Any single refund or credit above $250 waits for approval"), the app calls `teamchat_request_approval` on channel `refund-approvals` (without the `#`: "Passing "#refund-approvals" returns channel_unknown") with "the amount, a summary and an idempotency key", adds an internal note, stores the pending approval (`approval_id` → ticket, line, amount, key) and answers the delivery `deferred` ("deferred means accepted and waiting … it is not retried").

**Blocked by:** 13

**Status:** ready-for-agent

- [ ] E2 → one approval request for 41200 on `refund-approvals`, an internal note, answer `deferred`, no refund yet.
- [ ] The approval request's idempotency key comes from ticket + line + "approval".
- [ ] The pending approval is stored.

**How to test:** Seam 1 with E2. Check the fake team chat received exactly one request with the right channel name.

## Comments

- Decided after ticket 10 (E3-like under policy v2): the policy marks the $167.20 credit `approval_needed` (above $150, R10), but **no approval is requested at the offer**. The app replies with the offer (credit 16720 or an exchange), sets the ticket `waiting_on_customer` and moves no money. Approval is requested only when the customer actually chooses the credit (a later delivery); then the same flow as E2 runs for the credit amount. Rule: for `credit_or_exchange` decisions, `approval_needed` is acted on at the customer's choice, never at the offer.
- [ ] Test: E3-like under v2 → offer reply, `waiting_on_customer`, zero `teamchat_request_approval` calls, zero money calls.
