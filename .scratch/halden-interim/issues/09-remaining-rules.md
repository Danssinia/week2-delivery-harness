# 09: The remaining rules (R3, R6, R7, R8, R9, R11, R12) and the order of deductions

**Chunk:** 3 · **Rubric row:** Results on the solved case · **Spec:** Returns policy settings (DEFAULT D2, D3, D6)

**What to build:** The rest of policy version 1. R3: a defect within 1 year gets a replacement first, a full refund if out of stock or declined. R6: never more than "what was paid for the returned items, less anything already refunded on them". R7: a 15% deduction for missing parts. R8: "A gift recipient gets store credit only." R9: no order number and no matching email → ask, "no other action". R11: injury or safety, legal threat, open payment dispute, or "more than 3 returns by the same customer in the last 90 days" → hand to a person, no refund decision (DEFAULT D3: earlier returns only; D6: 90 days back from `virtual_now`). R12: kit part at "kit price × part list price ÷ the sum of the kit's list prices". Deductions apply in the DEFAULT D2 order: R12, then R7, then R5's label fee, then the R6 cap.

**Blocked by:** 08

**Status:** ready-for-agent

- [ ] **E4** → replacement with a free label; if out of stock, refund 5195 cents (item plus shipping); rules R3, R5.
- [ ] **E6** → ask for the order number or email; nothing else; rule R9.
- [ ] **E7** → store credit 8200; rules R8, R5.
- [ ] **E8** → hand to a person, no refund decision; rule R11.
- [ ] **E9** → refund 4343 (12000 × 6000 ÷ 14000 = 5143, less 800); rules R12, R1, R5.
- [ ] **E10** → hand to a person; rule R11.
- [ ] An R7 case (15% off one item) and an R6 cap case (part already refunded) pass.
- [ ] A final-sale defective item within a year goes to R3, not R4.

**How to test:** Unit tests at seam 2, one per example and edge case.
