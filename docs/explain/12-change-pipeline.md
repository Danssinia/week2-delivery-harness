# Piece 7: a change order goes live blue-green

`src/change-pipeline.ts`, the Friday method, replaces Wednesday's settings switch:
1. **Mold v2:** a model reads mold v1 and the change order's text and says which decisions change and which are new. Code applies it: ids stay, changed decisions cite `change:<order>`, new ones are added at the end. Mold v2 is committed to the **same** product repo under a change issue. If no model answers, the change text itself becomes the new rule.
2. **Checks:** the examiner writes checks only for changed and new decisions (boundaries included). v1's checks for unchanged decisions are kept.
3. **Build, fast path:** if every change only changes numbers ($100 → $80), plain code edits `src/policy.ts` on the lines tagged with the decision id (the builder rules put every number there). The edit is committed as the bot with its own ledger entry, then goes through evaluate and the gate. No Claude Code run is needed.
   **Full build:** anything else, or a fast path that can't edit cleanly or fails the gate, goes through the stage loop with Claude Code, using the change order as its instructions.
4. **Release:** v1.1.0 is tagged and recorded as kind `change`, then started **beside** v1.0.0. The switch moves new deliveries to v1.1.0 in one step while v1.0.0 finishes what it holds. Then comes `report_change_live` with the commit (retried on `build_not_complete`).
5. **If nothing passes,** v1.0.0 stays live, nothing is reported, and the ledger says why.

A timeline (mold v2, checks, gated, switched, reported, in ms since the order arrived) goes into the `change-live` ledger line.

**What I can say in the interview:**
A change order becomes mold v2 in the same repository, and only the changed decisions get new hidden checks, while the old checks for everything else still run. If only numbers changed, the harness edits them in the product's policy file without calling Claude Code, but that edit still goes through a bot commit, the ledger, evaluate and the gate. The new version starts beside the old one, and traffic switches in one step only after it is healthy and gated: in a test, deliveries kept arriving during the switch and every one was answered by exactly one version.
