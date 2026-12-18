# Piece 6: the examiner, the hidden checks, the gate and the fallback

**Examiner** (`src/checks.ts`): a model that isn't the builder (NVIDIA now, OpenRouter later) reads only the mold and the world's tools. It writes checks as **data**: steps (deliveries or webhooks), what the world answers, and what must happen (status, calls with key arguments, forbidden tools, no money). Code decides which checks count, dropping any that name a missing decision or tool or contain broken JSON. A coverage table maps each decision to its checks; uncovered decisions get one more examiner pass, and anything still uncovered is listed as a gap.

**Holdouts:** the checks are saved in `data/holdouts/` inside the harness repo, out of the builder's reach (its folder is elsewhere and its tools are confined to it), and copied to a separate private `<product>-checks` repo.

**Gate** (`src/gate.ts`): the candidate commit runs in a real version process. Each check run has its own fake world, kill switch and exactly-once memory. Money checks run **3 times**, and each also gets two harness-made checks: *sent twice → no side effect twice*, and *kill switch on → no money moves*. **Planted bugs** (a boundary moved, a number changed, random idempotency keys…) each run every check once, and the gate record shows which checks caught them and which survived. The builder's feedback names rules and the kind of difference, never amounts.

**Release** (`src/release.ts`): tag `v1.0.0`, a checkout at the exact commit, start the process, record the release once GitHub has the commit, go live. If no attempt passes in time, the harness's own **fallback** hands every delivery to a person through the world's status tool. It has to pass its own gate (no money moves) and is released as `fallback`.

**What I can say in the interview:**
The checks are written by a different model from the mold alone and stored where the builder cannot read them, and code drops any check that names a decision or a tool that does not exist. The gate runs every money check three times and adds two checks of its own for each, one for a repeated request and one for the kill switch, and a release happens only when all of them pass. We plant small bugs in the product and record which checks catch them; a bug that survives shows us where the checks are weak, for example no check at an exact limit.
