# 04: deliver skeleton and delivery log

**Chunk:** 1 · **Rubric row:** End to end; Understanding · **Spec:** Front door; Delivery log

**What to build:** Every `deliver` call gets an answer within its deadline, with `request_id`, a status, `served_by_version` and a short `summary` ("up to 2,000 characters"). For now the answer is a placeholder (`handled`, "not implemented yet"); ticket 13 adds the real work. "The same request_id twice returns the first result and changes nothing." Every delivery is written to the delivery log in the format Final 3's `deliveries/` needs: request id, version that served it, status and time, plus the world calls it made.

**Blocked by:** 02

**Status:** ready-for-agent

- [x] `deliver` answers with all required fields and `served_by_version` from the live policy version.
- [x] A repeated `request_id` returns the stored first answer and does nothing.
- [x] Kinds `ticket.created` and `schedule.<name>` are routed to separate (stub) handlers.
- [x] One log record per delivery: `request_id`, kind, `served_by_version`, status, time, world calls.

**How to test:** Send a `deliver` twice with the same `request_id` → equal answers, one log record of work. Send one of each kind → each reaches its handler.

## Comments

**2026-12-15, implementation (unit-tested with the fake relay; nothing run in Sim Hours):**
- Code: `src/deliver.ts` (`createDeliver`, `stubHandlers`), `src/live-version.ts`, `Logger.delivery` in `src/log.ts` (writes `logs/deliveries.jsonl`). Tests: `test/deliver.test.ts`.
- Answer: `{request_id, status, served_by_version, summary}`, summary cut to 2,000 chars. `served_by_version` is the live version when the delivery is taken. **DEFAULT:** "1.0.0" until the change order (ticket 18) stores "1.1.0".
- A repeated `request_id` returns the stored first answer, runs no handler and writes no delivery record (`delivery_repeat` goes to the harness log).
- `ticket.created` → `ticketCreated` stub (`handled`, "not implemented yet"); `schedule.<name>` → `schedule` stub (`handled`, no action, spec DEFAULT). Handlers get the item's deadline (`deadlineWallMs`) and `recordWorldCall` for the log.
- **DEFAULT:** an unknown kind, or missing `product_id`/`kind`/`virtual_now`/`payload`, → `rejected` with a summary saying why (stored like any answer). A missing `request_id` → `error {code: "invalid_arguments"}`.
- Delivery record: `request_id, product_id, kind, served_by_version, status, time, virtual_now, message_id, handle_ms, summary, world_calls[]`.
- If a handler throws, nothing is stored and the item gets `internal_error`; a retry runs again. Ticket 13 must answer in time and use idempotency keys so a rerun never pays twice.
