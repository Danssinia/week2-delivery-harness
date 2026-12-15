# 03: submit_order and order_status

**Chunk:** 1 · **Rubric row:** End to end · **Spec:** Front door; Order flow

**What to build:** Sim Hours can place an order and watch it. `submit_order` answers within "10 s" with `accepted` and the `product_id`, starts a background job, and treats "The same order_id twice is one order" (a retried call with the same webhook-id and a new timestamp gets the first answer back). `order_status` answers within "5 s" with a state from "queued, discovering, building, testing, deploying, live, failed" and the release as a string (for example "1.0.0"). While Check contract runs, background world calls are skipped: "guard background world calls on mcp_url.startswith("https://")". The background job is a stub for now; ticket 06 fills it in.

**Blocked by:** 02

**Status:** ready-for-agent

- [ ] `submit_order` validates the fields from the guide's table and answers fast; the work runs in the background.
- [ ] A repeated `order_id` returns the stored first answer and starts nothing new.
- [ ] The factory token and the app token from `world` are stored apart; the app token is the only one handed to the refund desk later.
- [ ] `order_status` returns the job's current state, and the release version once there is one.
- [ ] With a non-https `world.mcp_url`, no world call is made, and the order still answers correctly.

**How to test:** Through the fake relay: send `submit_order` twice with the same `order_id` → one background job, equal answers. Poll `order_status` → states move. Send one with `mcp_url` "synthetic" → no world calls.
