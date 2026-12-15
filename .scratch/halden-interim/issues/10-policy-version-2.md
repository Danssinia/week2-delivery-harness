# 10: Policy version 2 (the holiday change)

**Chunk:** 3 (last ticket of the chunk) · **Rubric row:** Results on the solved case ("decisions after the change follow the new policy") · **Spec:** Returns policy, two versions

**What to build:** Version 2 of the returns policy, from Rosa's change order: "Orders delivered from November 15 to December 31 get 45 days for a full refund; other orders keep 30. Store credit for late returns gets a 10% bonus on the credit amount, after the label fee. … the approval limit drops to $150. Everything else stays the same." The holiday dates include both ends (DEFAULT D4). The bonus is applied after the R6 cap (DEFAULT D2), because the brief's own example gives $167.20 credit on $160 boots. Version 1 stays available; the caller chooses.

**Blocked by:** 09

**Status:** done

- [x] E1-like ticket under version 2 → refund 17200 with approval needed (above 15000); rules R1, R5, R10.
- [x] E3-like ticket under version 2 → offer 16720 credit ("$152 plus 10%") or an exchange.
- [x] Boots $160 delivered 20 November, ticket on 30 December (day 40): version 1 → credit 15200, no approval; version 2 → refund 15200, approval needed.
- [x] A ticket on a delivery outside the holiday dates keeps the 30-day window under version 2.
- [x] Write `docs/explain/3-returns-policy.md`: at most 15 lines, beginner English, ending with 3 sentences to say at standup.

**How to test:** Unit tests at seam 2, same examples run under both versions.

## Comments

Done: `POLICY_V2`, `policySettings(version)` and `inHolidayWindow` in `src/returns-policy.ts`; explainer in `docs/explain/3-returns-policy.md`. Finding: under R10's new $150 limit, the E3-like $167.20 credit is above the limit, so the decision says `approval_needed: true` (rules R2, R5, R10, CO). The brief's sentence names only the offer, so ticket 15 must decide when to ask for approval (when the customer picks credit). New DEFAULT D22: "late" means after the order's own window (30 or 45); the bonus is per line, after the cap, items only; R10 checks the credit with its bonus. Rule id "CO" marks a decision the change order changed.
