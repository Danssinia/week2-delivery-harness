# 02: Lasting memory and re-offered items

**Chunk:** 1 · **Rubric row:** End to end; Results on the solved case (no repeated side effects) · **Spec:** Memory; Exactly once table

**What to build:** A local SQLite store that the rest of the harness uses to remember what it has already done. This ticket uses it for the first job: an inbox item re-offered with the same `message_id` ("An item not acknowledged is offered again after 30 s with the same message_id") is not handled twice, and a stored reply is sent again instead. The store also offers "save the first answer for this key / return it next time", used later for `order_id`, `request_id`, webhook-ids, event ids and idempotency keys.

**Blocked by:** 01

**Status:** ready-for-agent

- [ ] A store with: handled `message_id`s, and first answers keyed by (kind of key, key).
- [ ] An item with a `message_id` already handled is not handled again; its stored reply is re-sent.
- [ ] The SQLite file is outside git (covered by the `.gitignore` from 01).
- [ ] *(Can drop if time is short)* Restart test: the memory survives a process restart.

**How to test:** Feed the same item twice through the fake relay: the handler runs once and both replies are equal. *(Optional)* Restart the process between the two and repeat.
