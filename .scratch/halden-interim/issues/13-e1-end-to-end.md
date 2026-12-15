# 13: E1 end to end through deliver

**Chunk:** 4 · **Rubric row:** End to end; Results on the solved case · **Spec:** Refund desk; Exactly once

**What to build:** The first full delivery. A `ticket.created` delivery (payload `{"ticket_id", "order_id"}`) is handled by the refund desk with the app-token client: `helpdesk_get_ticket` (top-level `text`) → ticket reader → find the order (`payments_get_order`; R9 from the text and email, the payload's `order_id` only cross-checked: DEFAULT) → `helpdesk_customer_returns` (90 days) → returns policy (version 1) → `payments_refund` with an idempotency key built from **ticket + line + action** → `helpdesk_reply` naming the rules, "plain and short … sign "Halden Trail Support"" → `helpdesk_set_status` solved → answer `handled` with `served_by_version` and a summary. The decision is stored per ticket and line.

**Blocked by:** 04, 06, 08, 12

**Status:** ready-for-agent

- [ ] E1 through the fake relay and fake world: exactly one refund of 17200 on the right line, a reply naming R1 and R5, status solved, answer `handled`.
- [ ] Every mutating call's idempotency key is built from ticket + line + kind of action, never from `request_id`.
- [ ] The decision (amounts, rules, version) is stored per ticket and line.
- [ ] The delivery log shows the world calls in order.

**How to test:** Seam 1 (front door with fake world and stub reader). Then by hand against the practice copy with an E1-like ticket, using the factory token, followed by `practice_reset`.
