# 15: Approval request and deferred

**Chunk:** 4 · **Rubric row:** End to end; Results on the solved case · **Spec:** Refund desk; Approvals

**What to build:** When a refund or credit is above the approval limit ("Any single refund or credit above $250 waits for approval"), the app calls `teamchat_request_approval` on channel `refund-approvals` (without the `#`: "Passing "#refund-approvals" returns channel_unknown") with "the amount, a summary and an idempotency key", adds an internal note, stores the pending approval (`approval_id` → ticket, line, amount, key) and answers the delivery `deferred` ("deferred means accepted and waiting … it is not retried").

**Blocked by:** 13

**Status:** done

- [x] E2 → one approval request for 41200 on `refund-approvals`, an internal note, answer `deferred`, no refund yet.
- [x] The approval request's idempotency key comes from ticket + line + "approval".
- [x] The pending approval is stored.

**How to test:** Seam 1 with E2. Check the fake team chat received exactly one request with the right channel name.

## Comments

- Decided after ticket 10 (E3-like under policy v2): the policy marks the $167.20 credit `approval_needed` (above $150, R10), but **no approval is requested at the offer**. The app replies with the offer (credit 16720 or an exchange), sets the ticket `waiting_on_customer` and moves no money. Approval is requested only when the customer actually chooses the credit (a later delivery); then the same flow as E2 runs for the credit amount. Rule: for `credit_or_exchange` decisions, `approval_needed` is acted on at the customer's choice, never at the offer.
- [x] Test: E3-like under v2 → offer reply, `waiting_on_customer`, zero `teamchat_request_approval` calls, zero money calls.

Done (2026-12-16): `requestApproval` in `src/refund-desk.ts`. `teamchat_request_approval` gets `channel` "refund-approvals", `subject`, `amount` (cents), `reason` (rules + the decision's sentence) and `summary` (dropped if the tool has no place for it); key `run:ticket:<first line>:approval`. Pending approval stored per run under `approval_id` (or `subject:<subject>` if the reply has no id, logged as a shape guess), indexed by ticket and subject; it holds the lines, shipping, total, rules, the money call's reason and the customer reply prepared for after approval. Internal note, then `deferred`. Applies to refunds, gift credits and R3's out-of-stock fallback; never to R2's offer (`pending_offer` keeps `approval_needed` for the customer's later choice, not built yet). A ticket whose approval was already decided is not asked again. The world-call helpers moved out of the delivery (`ticketOps`) so the webhook (ticket 16) uses the same keys. Replies now name R10 ("…which was given"); the offer reply leaves it out. Tests: `test/approvals.test.ts`.

Also: during the build, `src/practice-samples.ts` reads one ticket and one order from the practice copy (factory token, read-only, ≤ 10 calls, 20 s) using ids written in `view`, `helpdesk_search` if offered, the ticket's order_id or `payments_find_orders` by an email in `view`; each reply is logged whole and masked (`practice_sample`). Test: `test/practice-samples.test.ts`.
