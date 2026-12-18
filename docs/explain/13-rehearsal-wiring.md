# Piece 8: the live path, wired end to end

`src/main.ts` now starts the Friday harness. The Halden refund desk and the Wednesday settings switch are no longer on the live path.

**New product** (`src/factory-job.ts`):
1. `view` and the world's tool list;
2. policy pages and read-only sample replies from the practice services (`src/world-samples.ts`), saved as one file, `harness/world-samples.json`;
3. generic discovery, giving mold v1;
4. the product repo, made by the GitHub App;
5. examine, then build (Claude Code, Sonnet), then the gate. The examiner and the builder get **the same samples file**;
6. v1.0.0 goes live, or the checked fallback if nothing passed;
7. `mark_build_complete` with the repo URL and the commit.

**Change order:** the product's saved context goes into the piece 7 pipeline: fast path or full build, then the gate, v1.1.0 beside v1.0.0, the switch, and `report_change_live` with the commit.

**Deliveries and webhooks** go to the live version's process.

**Timing:** samples, discovery, examine, implement, evaluate and gate each write ledger lines. A `build-phase` line adds the total time from order to `mark_build_complete`, and the time `expires_at` allowed. The brief gives no number for this limit; in every past run `expires_at` was about 120 minutes after the order.

`test/e2e-rehearsal.test.ts` runs the whole path against a fake world: order, v1.0.0, traffic, change order, v1.1.0. No request is dropped, and every refund uses the app token and an idempotency key and shows up in the delivery log.

**What I can say in the interview:**
One submit_order now drives the whole factory: samples from the practice services, discovery, a mold, a repository made by our App, a build by Claude Code, hidden checks and a gate, and mark_build_complete with the exact commit. The examiner and the builder are given the same file of real sample replies, so the checks and the code agree on what the client's services answer. An end-to-end test sends traffic through a change order and shows every request answered by exactly one version, with every refund made by the harness through the app token.
