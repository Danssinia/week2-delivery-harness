# 01: Relay loop that answers health and describe

**Chunk:** 1 (Relay loop, the 4 tools, duplicates store) · **Rubric row:** End to end · **Spec:** `.scratch/halden-interim/spec.md` (Relay loop, Front door; ADR 0003)

**What to build:** A TypeScript project whose harness process connects out to Sim Hours' relay (`/api/mcp/relay`) with the relay key and keeps pulling work. It runs up to 4 polls at once (the maximum: "at most 4 polls may wait at once"), acknowledges every inbox item immediately, answers `health` items and `describe` calls (contract_version "1", name, version, plus models) within 5 s, replies to `probe` items at once with an empty output (DEFAULT), and logs every raw item. If the connection drops it reconnects by itself. Items are handled in parallel, so a slow one never holds up the others.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] Project set up in TypeScript with the official MCP TypeScript SDK and a test runner.
- [ ] A `.gitignore` keeps local env files, the SQLite file and logs out of git. No secret is ever committed.
- [ ] The relay key is read from an environment variable (`SIMHOURS_RELAY_KEY`, as the guide names it); the process refuses to start without it.
- [ ] The loop: `endpoint_inbox_next` (wait_s 20) → `endpoint_inbox_ack` at once → handle by kind → `endpoint_reply`. Up to 4 polls wait at the same time; items are handled concurrently.
- [ ] Every item's deadline is measured from `sent_wall_ms`; the time left is logged with each reply.
- [ ] Reconnects with a short pause after a dropped connection.
- [ ] Every raw item (kind, `message_id`, all fields) is written to a local log, to learn the real item shapes.
- [ ] Unknown tools in a `call` item get an `error` reply, not a crash.

**How to test:** Unit: a fake relay feeds a `health` item, a `describe` call and a `probe`; check the three replies and that ack came before handling. Feed 4 items where one is slow; the other three are answered without waiting. Live: register a Relay endpoint, start the harness, press **Check health** → green.
