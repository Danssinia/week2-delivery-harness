# 19: Clean Check contract and factory-contract-check

**Chunk:** 6 (Practice) · **Rubric row:** End to end · **Spec:** How to test, section 1

**What to build:** The harness passes all of Sim Hours' own checks. Check health green; Check contract passes "all 11 contract rules (health, answers for all 4 tools, idempotent on submit_order and deliver, duplicate_message, change, and signature)"; the factory-contract-check scenario runs until it "opens a clean Debrief". Fix whatever fails.

**Blocked by:** 05, 07, 16, 18

**Status:** ready-for-agent

- [ ] Check health green; Check contract all rules passed (or a written reason for any rule that cannot pass over the relay).
- [ ] factory-contract-check closed with a clean debrief.
- [ ] Each fix is a small commit naming this ticket.

**How to test:** The results in Sim Hours. Runs go one at a time ("At most 1 open Factory run per endpoint").
