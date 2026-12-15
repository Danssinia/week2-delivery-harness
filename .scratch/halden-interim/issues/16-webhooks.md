# 16: Webhooks: approvals (approved and rejected) and refund.settled

**Chunk:** 4 · **Rubric row:** End to end; Results on the solved case · **Spec:** Refund desk webhook handler; Exactly once table

**What to build:** `approval.decided` and `refund.settled` arrive as **webhook items**, not deliveries ("Some events reach your app as webhooks … not through deliver"). Approved → `payments_refund` with the stored amount and key, a reply naming the rules (E2: R1, R5, R10), solved. Rejected → no money, an internal note, `with_person` (DEFAULT D7). `refund.settled` → recorded against its `refund_id`, nothing else changes. Every webhook item is answered within "10 s". Duplicates and out-of-order arrivals change nothing: "deduplicate on webhook-id and the event's own ids".

**Blocked by:** 15

**Status:** ready-for-agent

- [ ] E2 approved → exactly one refund of 41200, reply naming R1, R5, R10, solved.
- [ ] Same webhook again (same webhook-id) → no world calls.
- [ ] Same `approval_id` with a different webhook-id → no world calls.
- [ ] Rejected approval → no money call, internal note, `with_person`.
- [ ] `refund.settled` before and after a duplicate approval → recorded once, no world change.
- [ ] Unknown `approval_id` → logged, no action.
- [ ] Every webhook item gets its reply within 10 s; webhooks are logged with their ids and outcome.

**How to test:** Seam 1 with fake webhook items, in normal, duplicated and shuffled orders.
