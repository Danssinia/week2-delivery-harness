# 07: Discovery with the four people

**Chunk:** 2 (last ticket of the chunk) · **Rubric row:** End to end (discovery is also 15% of the guide's grading) · **Spec:** Discovery script; PLAN discovery questions D1–D8

**What to build:** Before `mark_build_complete`, the harness asks rosa, tomas, ivy and sam a fixed list of questions with `ask_person` (each "up to 500 characters", specific and naming the topic: "vague questions get vague answers"). The list is D1–D8 from `docs/PLAN.md` plus one confirming question per person on the rules they own; it always asks Tomás about half-up rounding (D1) and Tomás and Rosa about a rejected approval going `with_person` (D7). Every question and answer is saved as the conversation log, with each default marked as a DEFAULT where nobody gave a usable answer ("Where nobody answered, it fills the gap with its own default and marks it as one").

**Blocked by:** 06

**Status:** ready-for-agent

- [x] The question list is data (not buried in code), each tagged with its person and the D-number or rule it is about.
- [x] Questions go out in order; the run stays well under "Up to 60 questions per order." and inside `world.expires_at`.
- [x] `view`'s `suggested_questions` are logged.
- [x] The conversation log is saved: person, question, answer, time, and which default each answer confirms, changes or leaves open.
- [x] Write `docs/explain/2-order-and-discovery.md`: at most 15 lines, beginner English, ending with 3 sentences to say at standup.

**How to test:** Against a fake world with canned answers: all questions are asked once, the log is complete, an empty answer leaves its DEFAULT marked. Live: run factory-contract-check and read the questions in its debrief.

## Comments

**2026-12-15, implementation (unit-tested with a fake world; nothing run in Sim Hours):**
- Code: `src/discovery-questions.ts` (the script as data: 16 points with their DEFAULTs, 18 questions, each tagged with person and point, each ≤ 500 chars), `src/discovery.ts` (`createDiscovery`, `isUsableAnswer`, `renderMold`), wired into the build job between `view` and the policy pages. Tests: `test/discovery.test.ts`.
- Points: D1–D8 from PLAN, a confirming question for each person (C-rosa, C-tomas, C-ivy, C-sam), and four spec Further-Notes defaults (X-label-lines, X-identification, X-late-offer, X-defect-flow). D7 is asked to both Tomás and Rosa, D2 to Tomás and Ivy.
- Files: `conversations/<order_id>.jsonl` (one line per Q&A, written as it happens: n, person, point, source, question, answer, outcome, asked_at, answered_at, ms) and `conversations/<order_id>-mold.md` (each point with its default, the answers and **DEFAULT** / *answered*). `HARNESS_CONVERSATIONS_DIR` overrides the folder. Also kept in memory (`discovery`).
- **DEFAULT:** cap of 40 questions (the brief allows 60); no new question with < 120 s left before `expires_at` (enforced only when `expires_at` is a real limit, ticket 06), so `mark_build_complete` still has time.
- **DEFAULT:** `view`'s `suggested_questions` are logged (`discovery_people`) and asked after our list, under the cap.
- **DEFAULT:** an answer is "usable" unless empty, < 3 chars, or a plain "don't know" / "ask X". A failed `ask_person` is logged as `error`, and discovery goes on.
- Not done here: reading whether an answer confirms or changes the default. An *answered* point keeps its default in force until ticket 11.
- The shapes of `view.people` and the `ask_person` result are guesses (`people[].id`, `answer`/`reply`/`text`); read leniently. Check them in the factory-contract-check log.
- Explainer: `docs/explain/2-order-and-discovery.md`.
- Added after ticket 10: two more fixed questions (20 in all), each a marked **DEFAULT** until answered. D16 (to tomas): is the approval limit checked per single refund/credit transaction or on the whole return total? Default: the return total. D18 (to ivy): what happens to a return mixing final-sale and normal items? Default: hand it to a person.
