# Piece 4: the product's home on GitHub, made by the App

**Identity** (`src/github-app.ts`): the harness signs a short JWT with the GitHub App's private key, exchanges it for an installation token, and caches that until 5 minutes before it expires. The key and the token never appear in output, URLs, `.git/config` or logs: git gets the token only through its environment.

**One repo per product per run** (`src/product-repo.ts`, `src/product-home.ts`), named `<client>-<run last 8>` or `rehearsal-check-<run last 8>`. From a mold the harness:
1. creates the private repo in the org (or finds it after a restart);
2. opens issue #1 "Mold v1" and commits `mold.md`, `mold.json` and `README.md` as `danssinia-delivery-harness[bot]`;
3. opens one issue per decision area and one per scheduled job (`src/mold-issues.ts`). Issues list decisions with reasons and DEFAULTs, never the hidden checks.

Every commit message names its issue, the run, the ledger entry and the stage (`Issue: #3 / Run: … / Ledger: S7 / Stage: implement`). Running it twice makes nothing twice. A release gets a tag (`v1.0.0`), and `worktree` checks out exactly that commit for its version process.

**Releases** (`src/releases.ts`): a release is recorded in `releases/records.jsonl` only after GitHub confirms its commit is in the repo. `scripts/releases-md.ts` generates `RELEASES.md` from those records and marks a fallback release as **FALLBACK**.

**What I can say in the interview:**
Every product repository, issue and commit is made by our GitHub App, and each commit message names its issue, the Sim Hours run and the ledger entry of the stage that made it. A release is only recorded after GitHub confirms its commit is in the product repository, and RELEASES.md is generated from those records, never typed. The App's token is never written to a URL, a config file or a log: git receives it only in its environment for each push.
