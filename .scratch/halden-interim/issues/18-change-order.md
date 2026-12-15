# 18: The change order and report_change_live

**Chunk:** 5 (Change order) · **Rubric row:** End to end ("the change reported live"); Results on the solved case ("decisions after the change follow the new policy") · **Spec:** Order flow; Releases (the Wednesday shortcut)

**What to build:** A `submit_order` of kind `change` is accepted, switches the live policy to version 2, records the virtual moment the change went live, and calls `report_change_live` with the change's `order_id` and version "1.1.0" (DEFAULT; `commit_sha` optional). "Tickets opened after the change follow it": a ticket's version is chosen by the `virtual_now` of its `ticket.created` delivery (DEFAULT D5), so tickets opened earlier, including ones still waiting for approval, keep version 1. Every answer's `served_by_version` shows the version that decided it. The new $150 limit uses the approval path from 15. If `report_change_live` answers `build_not_complete`, it is retried after `mark_build_complete`. This is the Wednesday shortcut; the Friday method is build → gate → blue-green switch.

**Blocked by:** 03, 10, 14, 15

**Status:** ready-for-agent

- [ ] A change order → `accepted`, version 2 live, `report_change_live` called once with "1.1.0".
- [ ] E1-like ticket after the change → approval requested for 17200, `deferred`, `served_by_version` "1.1.0".
- [ ] E3-like ticket after the change → offer of 16720 credit or an exchange.
- [ ] A ticket opened before the change keeps version 1, even if its approval arrives after.
- [ ] The change-over is logged: order arrival, switch time, which deliveries each version served.
- [ ] Write `docs/explain/5-change-order.md`: at most 15 lines, beginner English, ending with 3 sentences to say at standup.

**How to test:** Seam 1: deliveries before and after a change order, checking amounts, approval path and `served_by_version`.
