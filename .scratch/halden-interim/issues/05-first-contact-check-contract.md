# 05: First contact: a real Check contract run

**Chunk:** 1 (last ticket of the chunk) · **Rubric row:** End to end; Understanding · **Spec:** Further Notes (open questions)

**What to build:** Run Sim Hours' **Check contract** against the harness as it is now, to learn the real shapes early. Use the raw item log from 01 to answer the spec's open questions: what a `probe` item is and what it expects back; which fields a `call` item carries (does it include the webhook-id the tutor mentioned?); how a webhook item looks; whether a retried call keeps its `message_id`; how the "signature" rule is scored for a relay endpoint. Fix anything small that fails; write the findings into the spec's Further Notes.

**Blocked by:** 03, 04

**Status:** ready-for-agent

- [ ] Check health is green; Check contract has been run at least once.
- [ ] Each open question above has an answer (or "still unknown") written into the spec, quoting the logged item.
- [ ] Any failed rule that is a quick fix is fixed; the rest become notes on later tickets.
- [ ] Write `docs/explain/1-relay-and-contract.md`: at most 15 lines, beginner English, ending with 3 sentences to say at standup.

**How to test:** The Check contract result in Sim Hours, and the raw item log.
