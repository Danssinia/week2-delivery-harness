# 3. The returns policy

The refund rules R1–R12 live in `src/returns-policy.ts` as plain code: no model, no network, no clock.
`decide()` gets the order, what the reader found in the message, the earlier returns count, `virtual_now` and a policy version.
It gives back one decision (refund, credit, offer, replacement, decline, ask, or hand to a person), the cents per line, whether approval is needed, and the rules it rests on.
Money is whole cents; days count from the delivery date as day 0, so day 30 is in and day 31 is out.
Deductions go in a fixed order: kit share (R12), 15% for missing parts (R7), the $8 label (R5), the cap (R6), then the v2 bonus.
Version 2 is Rosa's change order: 45 days for orders delivered Nov 15–Dec 31, a 10% bonus on late credit, and approval above $150; both versions stay, the caller picks one.
Every choice the brief leaves open (rounding, order of deductions, holiday date ends, …) is a marked DEFAULT in `POLICY_DEFAULTS`.
Tests in `test/returns-policy.test.ts` check E1–E10 and both change-order examples to the cent.

**At standup:**
The returns policy is now plain code that gets all ten brief examples and both change-order examples right to the cent.
Each decision lists the rules it rests on and the DEFAULTs we chose where the brief is silent.
Next I will turn the discovery answers into these settings, then build the ticket reader that feeds it.
