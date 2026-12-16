# 13: E1 end to end through deliver

**Chunk:** 4 · **Rubric row:** End to end; Results on the solved case · **Spec:** Refund desk; Exactly once

**What to build:** The first full delivery. A `ticket.created` delivery (payload `{"ticket_id", "order_id"}`) is handled by the refund desk with the app-token client: `helpdesk_get_ticket` (top-level `text`) → ticket reader → find the order (`payments_get_order`; R9 from the text and email, the payload's `order_id` only cross-checked: DEFAULT) → `helpdesk_customer_returns` (90 days) → returns policy (version 1) → `payments_refund` with an idempotency key built from **ticket + line + action** → `helpdesk_reply` naming the rules, "plain and short … sign "Halden Trail Support"" → `helpdesk_set_status` solved → answer `handled` with `served_by_version` and a summary. The decision is stored per ticket and line.

**Blocked by:** 04, 06, 08, 12

**Status:** done

- [x] E1 through the fake relay and fake world: exactly one refund of 17200 on the right line, a reply naming R1 and R5, status solved, answer `handled`.
- [x] Every mutating call's idempotency key is built from ticket + line + kind of action, never from `request_id`.
- [x] The decision (amounts, rules, version) is stored per ticket and line.
- [x] The delivery log shows the world calls in order.

**How to test:** Seam 1 (front door with fake world and stub reader). Then by hand against the practice copy with an E1-like ticket, using the factory token, followed by `practice_reset`.

## Comments

From ticket 12 (reader → policy mapping to settle here): reader `reason` `wrong_size` and `unclear` (no reason given, e.g. E2) → policy `changed_mind` (not Halden Trail's error); `condition: "unclear"` only comes with Halden Trail's error (E4), where it does not matter; item names (and `part`, E9) must be matched to order lines; gift and dispute come from the order, never from the reader.

From the factory-contract-check run (2026-12-16): the real `ticket.created` payload is only `{order_id, ticket_id}` (a re-send adds `repeat_of`); there is no `text`, so the refund desk must read it with `helpdesk_get_ticket`. World replies are unwrapped by the world client (`{ok, data, error, grade}`). Tool names differ between worlds: check `missingTools(worldTools(memory, product_id), HALDEN_TICKET_TOOLS)` (src/world-tools.ts) and hand the ticket to a person if one is missing. `payload.repeat_of` is already handled in `deliver` (the original decision is reused). Until this ticket, the stub answers `deferred` (never `handled`).

Run scope (2026-12-16, second contract-check run reused order_id and request ids): every stored decision, approval, pending item and idempotency key must be scoped to the run. Use `runKey(d.run_id, …)` for memory keys and `idempotencyKey(d.run_id, ticket_id, line_id, action)` for world calls (src/run-scope.ts). `Delivery.run_id` comes from the inbox item. The ticket reader's cache stays global (facts only).

Done (2026-12-16): `src/refund-desk.ts` (the flow), `src/halden-shapes.ts` (reads the ticket, order and returns replies; fits our argument names to each tool's inputSchema, refusing rather than guessing), `src/line-match.ts` (order lines and kit parts matched from the customer's original text; the model's item names only as a second try). `deliver` no longer has a placeholder: `handlers` is required and `main.ts` passes the refund desk with the app-token client and the ticket reader (`orderId` = payload order_id). Tests: `test/refund-desk.test.ts` (fake world with Halden tools, strict schemas, real envelope). The by-hand practice-copy run is still to do.

DEFAULTs added: `wrong_size` → changed mind; reason `unclear` → changed mind only without a complaint word, else a person; reason `other` → a person; unclear condition on a changed mind → a person; on Halden Trail's error the condition does not matter (policy D23, a used wrong item is no longer declined). The decision is reused for the same ticket + same text (new request_id, no repeat_of) and the same calls repeat with the same keys. A shipping refund (D17) is its own `payments_refund` with `line_id: "shipping"` (unconfirmed shape; a refusal goes to a person). Any failure or an order shape we cannot read → internal note + `with_person`, answered `handled`. Until ticket 15, a decision that needs approval → note + `with_person`, no money. Until ticket 14, outcomes other than refund and hand-to-person → note + `with_person`.

Follow-up (2026-12-16, before ticket 15): guesses replaced where the guide answers. EXACT now: ticket `{ticket_id, ticket, text, replies, merged_into}`; order `gift`, `dispute_open`, lines `paid`, `list_price`, `final_sale`, `refunded`, `remaining`; `helpdesk_customer_returns(customer, days)`; statuses. From the contract-check world's tools/list (same tool names): `payments_refund {order_id, amount (minor units), reason, idempotency_key}` (all required: we now send `amount` and a `reason` naming the rules), `helpdesk_reply`/`helpdesk_set_status {ticket_id, text|status, idempotency_key}`, `teamchat_request_approval {channel, subject, amount, reason, idempotency_key}`. Arguments are fitted to the live tools/list schema; a rename or drop is logged (`world_args_fitted`), a misfit too (`world_args_mismatch`, with the schema). Any field read by a likely name or missing is logged with the full masked reply (`world_reply_shape`, `order_shape_not_understood`). A missing shipping fee counts as 0 unless R5 would refund it (then a person). Remaining guesses are listed at the top of `src/halden-shapes.ts`. Shipping refund: the guide does not say how; DEFAULT kept (own `payments_refund`, `line_id: "shipping"`).
