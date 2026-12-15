# 03: submit_order and order_status

**Chunk:** 1 · **Rubric row:** End to end · **Spec:** Front door; Order flow

**What to build:** Sim Hours can place an order and watch it. `submit_order` answers within "10 s" with `accepted` and the `product_id`, starts a background job, and treats "The same order_id twice is one order" (a retried call with the same webhook-id and a new timestamp gets the first answer back). `order_status` answers within "5 s" with a state from "queued, discovering, building, testing, deploying, live, failed" and the release as a string (for example "1.0.0"). While Check contract runs, background world calls are skipped: "guard background world calls on mcp_url.startswith("https://")". The background job is a stub for now; ticket 06 fills it in.

**Blocked by:** 02

**Status:** ready-for-agent

- [x] `submit_order` validates the fields from the guide's table and answers fast; the work runs in the background.
- [x] A repeated `order_id` returns the stored first answer and starts nothing new.
- [x] The factory token and the app token from `world` are stored apart; the app token is the only one handed to the refund desk later.
- [x] `order_status` returns the job's current state, and the release version once there is one.
- [x] With a non-https `world.mcp_url`, no world call is made, and the order still answers correctly.

**How to test:** Through the fake relay: send `submit_order` twice with the same `order_id` → one background job, equal answers. Poll `order_status` → states move. Send one with `mcp_url` "synthetic" → no world calls.

## Comments

**2026-12-15, implementation (unit-tested with the fake relay; nothing run in Sim Hours):**
- Code: `src/order-flow.ts` (`createOrderFlow`: `submit_order`, `order_status`, `appAccess`); `ToolError` and the call context in `src/front-door.ts`. Tests: `test/order-flow.test.ts`.
- `submit_order` checks the guide's fields, stores the order, answers `{accepted, product_id, message}` and runs the build job in the background. A repeated `order_id` returns the stored first answer (`order_repeat` is logged) and starts nothing.
- **DEFAULT:** a new product's `product_id` is its `order_id` (the guide's own default); it is still sent explicitly later.
- **DEFAULT:** a malformed order gets `accepted: false` with the problems listed, and is not stored, so a corrected retry is taken.
- Tokens are stored apart: factory token per order (handed to the build job), app token per product (`appAccess`, role `app` only). Tokens are never in the order record or the harness log. (The raw item log still holds them; `logs/` is git-ignored.)
- **DEFAULT:** with a non-https `world.mcp_url` the build job is never called; the order goes straight to `live` with release "1.0.0" ("1.1.0" for a change), note "synthetic world (Check contract)". Check in ticket 05 whether Check contract expects something else.
- The build job is a stub until ticket 06: it makes no world call and ends `failed` ("not implemented yet"), so a real order never claims a release that wasn't made.
- `order_status` for an unknown order → `error {code: "unknown_order"}`.
- Not done: dedupe on a webhook-id carried in the item, because the real `call` item shape is unknown until ticket 05 (the `order_id` check already covers a retried `submit_order`).
