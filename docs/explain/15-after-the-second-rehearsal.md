# After the second rehearsal (run 01a28d0d, composite 100)

**What went wrong:** the practice services held no data, so the examiner and the builder guessed reply field names differently (`paid_amount_cents` against `amount_paid`). Correct code failed every build. Re-examination then dropped 5 of 8 checks.

**The fixes (all generic):**
1. **Reply shapes** (`src/world-samples.ts`): an empty reply isn't a sample. Search tools are tried with broader queries, ids are taken from plural lists (`ticket_ids: [...]`), and tools without required inputs are also tried with a limit. Tools that still return nothing get **one shared DEFAULT list of assumed reply field names** (names only, no values), written into `harness/world-samples.json` for both examiner and builder. A check whose fake reply uses other names is dropped by code.
2. **One reading helper** (`src/runtime/fields.ts`, copied into each product as `harness/fields.ts`): `readField` and `readCents` accept the listed name and common variants (with or without `_cents`, `amount_paid` ↔ `paid_amount`, camelCase, nested), and log which name matched. Evaluate refuses a build that doesn't use it while assumed fields are in play.
3. **Re-examination limits:** fixes are always allowed; at most half of the suspects may be dropped, never a decision's last check. Anything kept unfixed is written to a generated block in CLAIMS.md.
4. **The build-phase note** counts only this run's stages, even when a product id is reused across runs.
5. **Faster gates:** check runs and planted-bug runs go in parallel (4 runs and 2 mutants at a time, `HARNESS_GATE_CONCURRENCY`). Planted bugs are never skipped. On a slow product the gate went from 3.9 s to 1.2 s with the same results.

**What I can say in the interview:**
When the practice services return no data, the harness writes one shared list of assumed reply field names, marked DEFAULT, and gives it to both the examiner and the builder, so a check and the code can't disagree about a field's name. The builder must read every reply field through one helper that also accepts common variants and logs which name it found. Re-examination may fix checks freely but drop at most half of the suspects and never a decision's last check, and any check left unfixed is listed as a gap in CLAIMS.md.
