# 01: Relay loop that answers health and describe

**Chunk:** 1 (Relay loop, the 4 tools, duplicates store) · **Rubric row:** End to end · **Spec:** `.scratch/halden-interim/spec.md` (Relay loop, Front door; ADR 0003)

**What to build:** A TypeScript project whose harness process connects out to Sim Hours' relay (`/api/mcp/relay`) with the relay key and keeps pulling work. It runs up to 4 polls at once (the maximum: "at most 4 polls may wait at once"), acknowledges every inbox item immediately, answers `health` items and `describe` calls (contract_version "1", name, version, plus models) within 5 s, replies to `probe` items at once with an empty output (DEFAULT), and logs every raw item. If the connection drops it reconnects by itself. Items are handled in parallel, so a slow one never holds up the others.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [x] Project set up in TypeScript with the official MCP TypeScript SDK and a test runner.
- [x] A `.gitignore` keeps local env files, the SQLite file and logs out of git. No secret is ever committed.
- [x] The relay key is read from an environment variable (`SIMHOURS_RELAY_KEY`, as the guide names it); the process refuses to start without it.
- [x] The loop: `endpoint_inbox_next` (wait_s 20) → `endpoint_inbox_ack` at once → handle by kind → `endpoint_reply`. Up to 4 polls wait at the same time; items are handled concurrently.
- [x] Every item's deadline is measured from `sent_wall_ms`; the time left is logged with each reply.
- [x] Reconnects with a short pause after a dropped connection.
- [x] Every raw item (kind, `message_id`, all fields) is written to a local log, to learn the real item shapes.
- [x] Unknown tools in a `call` item get an `error` reply, not a crash.

**How to test:** Unit: a fake relay feeds a `health` item, a `describe` call and a `probe`; check the three replies and that ack came before handling. Feed 4 items where one is slow; the other three are answered without waiting. Live: register a Relay endpoint, start the harness, press **Check health** → green.

## Comments

**2026-12-15, implementation (unit-tested; live Check health not yet run):**
- Code: `src/` (config, relay, relay-loop, inbox-item, front-door, log, main); tests in `test/` (fake relay, and a real MCP round trip against a local relay server).
- **DEFAULT:** the Sim Hours host comes from `SIMHOURS_URL` (the guide names no variable for it); the relay is `$SIMHOURS_URL/api/mcp/relay`.
- **DEFAULT:** `describe.models` is `[]` until the ticket reader's model is chosen (ticket 12).
- **DEFAULT:** `webhook` items get `error {code: "not_implemented"}` until ticket 16; `submit_order`, `order_status`, `deliver` get `unknown_tool` until tickets 03/04.
- **DEFAULT:** deadlines when the item carries none: health/describe/order_status/probe 5 s, submit_order 10 s, webhook 10 s, deliver 60 s.
- Call items are read leniently (tool from `tool`/`name`/`tool_name`, args from `arguments`/`args`/`input`), because the real shape is unknown until ticket 05 reads `logs/relay-items.jsonl`.

**2026-12-15, fix after the first live run:**
- Bug: a client-side timeout on one `endpoint_inbox_next` (our limit was wait_s + 15 = 35 s; the relay answered later) was treated as a broken connection, so the shared session was closed and the other 3 polls died with "Connection closed". After reconnecting, the server still counted the old polls → `relay_too_many_polls`.
- Fix: a timeout counts as "no item" and the connection is kept. Only "Connection closed" and network/HTTP errors reconnect, backing off 250 ms, 1 s, 2 s, 4 s, 8 s, then 15 s. `relay_too_many_polls` → that poller waits wait_s + 5 s. Pollers start 250 ms apart, at start-up and after a reconnect. Poll timeout is now wait_s + 25 s (SDK default: 60 s).
- Real item shape (health): no `sent_wall_ms`; it has `sent_at` (ISO), `deadline` (ISO), `deadline_ms` (absolute epoch ms), `delivery`, `tool`, `args`, `run_id`. The deadline is now read from `deadline_ms`, then `deadline`, then send time + default; `replied` logs `deadline_source`; a `no_deadline` event is logged if an item has none.

**2026-12-15, second live run + debug (`scripts/debug-relay-poll.ts`):**
- Wire facts: `wait_s` is `{"type":"number","minimum":0,"maximum":25}`; replies are plain `application/json` (not SSE); an empty poll is `{"item": null}` (also as `structuredContent`). Our argument and parsing were right.
- The relay is slow on every request: initialize 3.2 s, notifications/initialized 2.6 s, tools/list 17 s, `endpoint_inbox_next` wait_s 2 → 12 s. So a wait_s 20 poll can need ~37 s+, past our 45 s limit.
- On a timeout the MCP SDK stops waiting but leaves the HTTP request open, so the server still counts the poll; new polls on top → `relay_too_many_polls`.
- Fix: poll timeout wait_s + 60 s; ack/reply timeout 30 s. A poll we gave up on keeps its poller's slot for wait_s + 5 s more (after a timeout), or until wait_s + 5 s after it was sent (after a broken connection), so at most 4 polls are ever open on the server. A failed connect sent no poll, so it doesn't hold the slot. The ack is sent first but not waited for, so a health reply isn't delayed by the ack's round trip (the last health reply was `expired` by 3.6 s).
- For tickets 05/16, from the relay's own tool descriptions: a probe item carries `request` and expects output `{status, body}` (our `{}` is probably wrong); a webhook item carries `type`, `webhook_id`, `body` and expects output `{}`.
