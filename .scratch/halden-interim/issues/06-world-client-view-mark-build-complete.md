# 06: World client, view and mark_build_complete

**Chunk:** 2 (Order handling) · **Rubric row:** End to end · **Spec:** World client; Order flow; Releases

**What to build:** The thinnest path that starts a shift. A world client talks to `world.mcp_url` with one token (factory for the harness, app for the refund desk), adds an `idempotency_key` to every mutating call ("every mutating call takes idempotency_key"), and retries help desk 503s inside a time budget. The order's background job calls `view` (logs the brief, people and phase), reads the policy pages (`policy_list`, `policy_read`) and logs them, then calls `mark_build_complete` with `version` "1.0.0" (DEFAULT), `product_id` set explicitly, no `webhook_url` or `endpoints` (relay), and `notes`. `order_status` then says `live`. It finishes well before `world.expires_at`; if that is near, the order is marked `failed` (DEFAULT).

**Blocked by:** 03

**Status:** ready-for-agent

- [x] One world client per token; the refund desk can only get the app-token client.
- [x] Every mutating call carries an idempotency key; 503s are retried with short pauses within a budget.
- [x] `view`, `policy_list` and `policy_read` results are logged.
- [x] `mark_build_complete` is called once with the fields above; a second call is harmless ("A second call returns the first result").
- [x] `world.expires_at` is checked before each step.

**How to test:** Against a fake world: an order runs `view` → policy pages → `mark_build_complete`, and `order_status` becomes `live`. Fake 503s on the help desk are retried. Live (after 05): run factory-contract-check up to the shift start.

## Comments

**2026-12-15, implementation (unit-tested with a fake world and a local MCP server; nothing run in Sim Hours):**
- Code: `src/world-client.ts` (`createWorldClient`, `connectWorld`, `MUTATING_TOOLS`, `is503`), `src/build-job.ts`, `appClient` in `src/order-flow.ts`, wired in `src/main.ts`. Tests: `test/world-client.test.ts`, `test/build-job.test.ts`, fake world in `test/fake-world.ts`.
- One client per token. The build job builds a factory-token client; the refund desk can only get `orders.appClient(product_id)`, built from the app token (tested: the app token gets `tool_not_allowed` on factory tools in the fake).
- Every tool in `MUTATING_TOOLS` (the guide's service tools that change something) must be given an idempotency key by the caller, sent as `idempotency_key`; without one, nothing is sent. `mark_build_complete` and `report_change_live` take none (idempotent per run on the world's side).
- **DEFAULT:** 503s on any tool are retried with the same arguments, pausing 0.5 s, 1 s, 2 s, 4 s, 4 s … inside a 30 s budget per call. The world's 503 shape is undocumented: codes `service_unavailable`/`unavailable`/`http_503`, a `status: 503` in the error body, or an HTTP 503 transport error count. Check the shape in the first practice run.
- Job: `view` (logged as `world_view`) → `tools/list` (logged as `world_tools`, for the exact schemas) → discovery hook (ticket 07) → `policy_list` + `policy_read` per page (argument name taken from `policy_read`'s schema; logged) → `mark_build_complete {order_id, release: {product_id, version "1.0.0", notes}}` (no `webhook_url`, no `endpoints`, no `repo_url`/`commit_sha`) → live version "1.0.0" → `order_status` `live`.
- `mark_build_complete` is sent again (up to 3 tries) if its answer is lost; a tool error (e.g. `phase_closed`) → `failed`.
- **DEFAULT:** policy page failures are logged and the build goes on (the rules are in code).
- **DEFAULT:** a step doesn't start with < 30 s left before `world.expires_at` → `failed`. Enforced only if `expires_at` was after the order's arrival (Check contract's `expires_at` = `virtual_now`, not a real limit; logged as `expires_at_ignored`).
- A change order ends `failed` ("not implemented yet (ticket 18)") with no world call.
