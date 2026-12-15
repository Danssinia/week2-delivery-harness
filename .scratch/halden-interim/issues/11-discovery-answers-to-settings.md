# 11: (Optional) Discovery answers change the policy settings

**Chunk:** 3 · **Rubric row:** Results on the solved case (discovery reflected in decisions) · **Spec:** Discovery script; Returns policy settings

**What to build:** When a person's answer settles one of the defaults (D1 rounding, D2 deduction order, D3/D6 R11 counting, D4 holiday dates, D5 version by ticket-open time, D7 rejected approval), the policy settings use the answer instead of the default, and the conversation log records which answer changed which setting. Answers that are unclear leave the DEFAULT in place, still marked. **Drop this ticket first if time is short: the defaults already work.**

**Blocked by:** 07, 10

**Status:** ready-for-agent

- [ ] Each D-question has a small fixed menu of settings; an answer is matched to one menu choice or left as DEFAULT.
- [ ] The settings used for the shift are logged, each marked "from <person>'s answer" or "DEFAULT".
- [ ] Policy tests still pass with the defaults.

**How to test:** Canned answers that pick a non-default option (for example "count the current return too") change the matching policy test's outcome; an empty answer does not.
