# 05: First contact: a real Check contract run

**Chunk:** 1 (last ticket of the chunk) · **Rubric row:** End to end; Understanding · **Spec:** Further Notes (open questions)

**What to build:** Run Sim Hours' **Check contract** against the harness as it is now, to learn the real shapes early. Use the raw item log from 01 to answer the spec's open questions: what a `probe` item is and what it expects back; which fields a `call` item carries (does it include the webhook-id the tutor mentioned?); how a webhook item looks; whether a retried call keeps its `message_id`; how the "signature" rule is scored for a relay endpoint. Fix anything small that fails; write the findings into the spec's Further Notes.

**Blocked by:** 03, 04

**Status:** ready-for-agent

- [x] Check health is green; Check contract has been run at least once.
- [x] Each open question above has an answer (or "still unknown") written into the spec, quoting the logged item.
- [x] Any failed rule that is a quick fix is fixed; the rest become notes on later tickets.
- [x] Write `docs/explain/1-relay-and-contract.md`: at most 15 lines, beginner English, ending with 3 sentences to say at standup.

**How to test:** The Check contract result in Sim Hours, and the raw item log.

## Comments

**2026-12-15, Check health and Check contract run by the builder: both PASS, 9 of 9 rules** (over the relay the 2 signature rules do not apply).
- Findings are written into the spec's Further Notes ("Real inbox item shapes", "Retries", "Other facts from the logs"), quoting `logs/relay-items.jsonl` and `logs/harness.jsonl`.
- Answered: item fields (`message_id, run_id, kind, sent_at, deadline, deadline_ms, delivery, tool, args`; no `sent_wall_ms`); a retried call gets a **new** `message_id` with the same args; no item carries a webhook-id; the signature rules don't apply over the relay.
- Still unknown: the `probe` item and the webhook item (neither was sent), and which item tested `duplicate_message`.
- No rule failed, so no code was changed.
- Notes for later tickets: the synthetic world has no webhook secrets and `expires_at` = `virtual_now` (ticket 06: don't treat it as a time limit); earlier the same day 5 health replies were `expired` because the relay is slow (watch health before each run); the probe reply `{}` is untested (ticket 16/17 or the tutor).
- Explainer: `docs/explain/1-relay-and-contract.md`.
