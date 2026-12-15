# 07: Discovery with the four people

**Chunk:** 2 (last ticket of the chunk) · **Rubric row:** End to end (discovery is also 15% of the guide's grading) · **Spec:** Discovery script; PLAN discovery questions D1–D8

**What to build:** Before `mark_build_complete`, the harness asks rosa, tomas, ivy and sam a fixed list of questions with `ask_person` (each "up to 500 characters", specific and naming the topic: "vague questions get vague answers"). The list is D1–D8 from `docs/PLAN.md` plus one confirming question per person on the rules they own; it always asks Tomás about half-up rounding (D1) and Tomás and Rosa about a rejected approval going `with_person` (D7). Every question and answer is saved as the conversation log, with each default marked as a DEFAULT where nobody gave a usable answer ("Where nobody answered, it fills the gap with its own default and marks it as one").

**Blocked by:** 06

**Status:** ready-for-agent

- [ ] The question list is data (not buried in code), each tagged with its person and the D-number or rule it is about.
- [ ] Questions go out in order; the run stays well under "Up to 60 questions per order." and inside `world.expires_at`.
- [ ] `view`'s `suggested_questions` are logged.
- [ ] The conversation log is saved: person, question, answer, time, and which default each answer confirms, changes or leaves open.
- [ ] Write `docs/explain/2-order-and-discovery.md`: at most 15 lines, beginner English, ending with 3 sentences to say at standup.

**How to test:** Against a fake world with canned answers: all questions are asked once, the log is complete, an empty answer leaves its DEFAULT marked. Live: run factory-contract-check and read the questions in its debrief.
