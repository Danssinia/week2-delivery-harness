# 04: deliver skeleton and delivery log

**Chunk:** 1 · **Rubric row:** End to end; Understanding · **Spec:** Front door; Delivery log

**What to build:** Every `deliver` call gets an answer within its deadline, with `request_id`, a status, `served_by_version` and a short `summary` ("up to 2,000 characters"). For now the answer is a placeholder (`handled`, "not implemented yet"); ticket 13 adds the real work. "The same request_id twice returns the first result and changes nothing." Every delivery is written to the delivery log in the format Final 3's `deliveries/` needs: request id, version that served it, status and time, plus the world calls it made.

**Blocked by:** 02

**Status:** ready-for-agent

- [ ] `deliver` answers with all required fields and `served_by_version` from the live policy version.
- [ ] A repeated `request_id` returns the stored first answer and does nothing.
- [ ] Kinds `ticket.created` and `schedule.<name>` are routed to separate (stub) handlers.
- [ ] One log record per delivery: `request_id`, kind, `served_by_version`, status, time, world calls.

**How to test:** Send a `deliver` twice with the same `request_id` → equal answers, one log record of work. Send one of each kind → each reaches its handler.
