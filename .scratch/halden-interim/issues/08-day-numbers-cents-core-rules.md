# 08: Day numbers, cents and the core rules (R1, R2, R4, R5, R10)

**Chunk:** 3 (Returns policy in plain code) · **Rubric row:** Results on the solved case · **Spec:** Returns policy (ADR 0001)

**What to build:** The returns policy as a pure module (no network, no clock), working in whole US cents. It counts day numbers in virtual time ("The day of delivery is day 0, so day 30 is inside a 30-day window and day 31 is outside"), rounds half-up to the cent (DEFAULT D1), and decides R1 (full refund within 30 days), R2 (credit or exchange on day 31–60; nothing after day 60 unless R3), R4 (final sale declined unless defective), R5 (label fee "$8 … deducted once per return" unless Halden Trail's error, which gets a free label and the shipping refunded) and R10 (approval "above $250. $250 exactly does not"). Each decision lists the rules it rests on.

**Blocked by:** None (can start immediately)

**Status:** done

- [x] Input/output shape as in the spec (order facts, reader facts, recent returns count, `virtual_now`, policy version and settings → decision, amounts per line in cents, approval needed, rules).
- [x] Day-number tests: day 30 inside, day 31 outside, across a 30-day and a 31-day month.
- [x] **E1** → refund 17200 cents, no approval, rules R1, R5.
- [x] **E2** → refund 41200, approval needed, rules R1, R5, R10.
- [x] **E3** → no refund; offer credit 15200 or an exchange; rules R2, R5.
- [x] **E5** → decline, rule R4.
- [x] Exactly-the-limit test: 25000 cents needs no approval; 25001 does.

**How to test:** Unit tests at seam 2 (the policy alone), one per example, quoting the brief's expected result in the test name.

## Comments

Done in `src/returns-policy.ts` (`decide`, `dayNumber`, `divRoundHalfUp`), tests in `test/returns-policy.test.ts`. New DEFAULTs (listed in `POLICY_DEFAULTS`): D9 day numbers by calendar date as written in `virtual_now`; D14 label fee once, from the first line; D15 used and not defective → decline; D16 R10 on the return's total; D17 shipping refunded once, as its own amount; D18 mixed final-sale return → person.
