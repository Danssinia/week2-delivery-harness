# 22: (Optional) The harness builds the Halden Trail product repository

**Chunk:** after 6 · **Rubric row:** none for the interim; Final 3 "Discovery and molds" and "Build and traceability" · **Spec:** Out of Scope (optional); ADR 0002

**What to build:** Optional until the tutor answers which run the Halden Trail release should belong to. During the order, the harness itself (under its own identity, never a personal credential) creates the Halden Trail product repository with an issue, saves the discovery Q&A as the mold (defaults marked, each decision with its reason), commits the policy code with a message naming its issue and the run ("Each commit names its issue and the run that made it"), writes a ledger entry for that stage run ("product, stage, harness, model, tokens, cost, time, outcome and commit"), and sends `repo_url` and `commit_sha` in `mark_build_complete`.

**Blocked by:** 07, 10

**Order note:** if this ticket is done, it must be finished **before ticket 21** (the graded run), which then waits for it. Final 3 links each release to "the Sim Hours run it was made in", so the repository, commit and ledger entry have to be produced by the graded run itself, not added afterwards. This is the one exception to working tickets in number order.

**Status:** ready-for-agent

- [ ] The repository and issue are created by the harness's own identity.
- [ ] The mold file follows from the conversation log; every default is marked.
- [ ] The commit message names the issue and the Sim Hours run id.
- [ ] One ledger entry per stage run, with figures that come from real records (no invented numbers).
- [ ] `mark_build_complete` carries `repo_url` and `commit_sha`, and the commit exists in the repository.

**How to test:** A practice run: the repository, issue, commit and ledger entry exist and point at each other and at the run id.
