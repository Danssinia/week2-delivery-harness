# 02: Lasting memory and re-offered items

**Chunk:** 1 · **Rubric row:** End to end; Results on the solved case (no repeated side effects) · **Spec:** Memory; Exactly once table

**What to build:** A local SQLite store that the rest of the harness uses to remember what it has already done. This ticket uses it for the first job: an inbox item re-offered with the same `message_id` ("An item not acknowledged is offered again after 30 s with the same message_id") is not handled twice, and a stored reply is sent again instead. The store also offers "save the first answer for this key / return it next time", used later for `order_id`, `request_id`, webhook-ids, event ids and idempotency keys.

**Blocked by:** 01

**Status:** ready-for-agent

- [x] A store with: handled `message_id`s, and first answers keyed by (kind of key, key).
- [x] An item with a `message_id` already handled is not handled again; its stored reply is re-sent.
- [x] The SQLite file is outside git (covered by the `.gitignore` from 01).
- [x] *(Can drop if time is short)* Restart test: the memory survives a process restart.

**How to test:** Feed the same item twice through the fake relay: the handler runs once and both replies are equal. *(Optional)* Restart the process between the two and repeat.

## Comments

**2026-12-15, implementation (unit-tested with the fake relay; nothing run in Sim Hours):**
- Code: `src/memory.ts` (`openMemory`: `once`, `firstAnswer`, `get`, `put`), `rememberReplies` in `src/relay-loop.ts`, wired in `src/main.ts`. Tests: `test/memory.test.ts`.
- Uses Node's built-in `node:sqlite` (Node 24; prints an "experimental" warning, no extra dependency).
- **DEFAULT:** the file is `data/harness.sqlite` (`HARNESS_DB_PATH` overrides). `.gitignore` now also covers `data/` and the `*.sqlite-wal` / `*.sqlite-shm` side files.
- A re-offered item is still acked (so the relay stops offering it), then gets the stored reply; a copy arriving while the first is still running waits for the same answer. A `message_repeat` event is logged.
- **DEFAULT:** an `internal_error` reply (our handler crashed) is not stored, so a re-offer tries again.
- Restart test done: memory survives closing and reopening the file.
