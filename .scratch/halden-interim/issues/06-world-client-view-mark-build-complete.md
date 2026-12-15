# 06: World client, view and mark_build_complete

**Chunk:** 2 (Order handling) · **Rubric row:** End to end · **Spec:** World client; Order flow; Releases

**What to build:** The thinnest path that starts a shift. A world client talks to `world.mcp_url` with one token (factory for the harness, app for the refund desk), adds an `idempotency_key` to every mutating call ("every mutating call takes idempotency_key"), and retries help desk 503s inside a time budget. The order's background job calls `view` (logs the brief, people and phase), reads the policy pages (`policy_list`, `policy_read`) and logs them, then calls `mark_build_complete` with `version` "1.0.0" (DEFAULT), `product_id` set explicitly, no `webhook_url` or `endpoints` (relay), and `notes`. `order_status` then says `live`. It finishes well before `world.expires_at`; if that is near, the order is marked `failed` (DEFAULT).

**Blocked by:** 03

**Status:** ready-for-agent

- [ ] One world client per token; the refund desk can only get the app-token client.
- [ ] Every mutating call carries an idempotency key; 503s are retried with short pauses within a budget.
- [ ] `view`, `policy_list` and `policy_read` results are logged.
- [ ] `mark_build_complete` is called once with the fields above; a second call is harmless ("A second call returns the first result").
- [ ] `world.expires_at` is checked before each step.

**How to test:** Against a fake world: an order runs `view` → policy pages → `mark_build_complete`, and `order_status` becomes `live`. Fake 503s on the help desk are retried. Live (after 05): run factory-contract-check up to the shift start.
