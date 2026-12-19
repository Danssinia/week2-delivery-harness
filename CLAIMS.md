# Claims (DRAFT, 2026-12-18)

A draft, written before the Friday run. Every claim cites the file that backs it. Figures will be added only from files (`ledger/`, `deliveries/`, `gates/`, `releases/`), never typed by hand.

## Claims

| Claim | Backed by |
|---|---|
| Every model call goes through one router that writes a ledger line (tokens, cost, time, outcome), keeps a budget per run and obeys a kill switch. | `src/model-router.ts`, `src/model-guard.ts`, `test/model-router.test.ts`, `ledger/` |
| Each release runs as its own process with no keys in its environment; every world call, model call and money move it makes is a request to the harness. | `src/runtime/`, `test/runtime.test.ts` ("gets no secrets") |
| A money move is refused while the kill switch is on, and happens at most once per idempotency key, across versions. | `src/runtime/harness-ops.ts`, `test/runtime.test.ts` |
| Product repositories, issues and commits are made by the GitHub App; each commit names its issue, the run and its ledger entry. | `src/product-repo.ts`, `src/product-home.ts`, `scripts/github-app-check.ts`, `test/product-repo.test.ts` |
| The builder (Claude Code, Sonnet) runs restricted inside the product's folder, with no shell, no web, no MCP and no keys; the harness commits its work. | `src/builder.ts`, `test/stage-loop.test.ts`; real run of 2026-12-18 (`d542add`) |
| The hidden checks are written by a different model from the mold alone and kept out of the builder's reach; money checks run 3 times, each with a repeat check and a kill-switch check. | `src/checks.ts`, `src/gate.ts`, `test/gate.test.ts`, `data/holdouts/`, `<product>-checks` repositories |
| Every numeric limit gets checks at, just above and just below it, enforced by code. | `src/checks.ts` (`boundaryGaps`), `test/gate.test.ts` |
| A change goes live blue-green with no delivery dropped. | `src/runtime/versions.ts`, `src/change-pipeline.ts`, `test/runtime.test.ts`, `test/e2e-rehearsal.test.ts` |
| A release is recorded only after GitHub confirms its commit is in the product repository. | `src/releases.ts`, `releases/records.jsonl`, `RELEASES.md` |

## Known gaps

<!-- check-gaps:start (written by the harness from the re-examination records; do not edit by hand) -->
- [larkspur-order-1 mold v1] **Suspect check C3 left unfixed** (it failed the same way on every build): not dropped: it is the last check of D1, D2, D3, D4, D5 (the examiner said: The sample does not establish the spoiled item's value: its order has no item lines. The order total alone does not establish that the refund amount exceeds €300, so the asserted approval request and handoff are not grounded. Failure: helpdesk_reply was called, which this check forbids | helpdesk_set_status with {"ticket_id":"T-30001","status":"pending"}: 0 matching call(s), expected 1 (1 call(s) to helpdesk_set_status in all) | te. Ledger S13.
- [larkspur-order-1 mold v1] **Suspect check C8 left unfixed** (it failed the same way on every build): not dropped: at most 4 of 9 suspects may be dropped (the examiner said: D10 does not define refund eligibility, amounts, or the approval threshold. Additionally, the refund.settled webhook represents an already settled refund, so expecting another refund call is unsupported.). Failure: helpdesk_set_status with {"ticket_id":"T-299","status":"solved"}: 0 matching call(s), expected 1 (1 call(s) to helpdesk_set_status in all) | payments_get with {"order_id":"O-299"}: 0 matching call(s),. Ledger S13.
- [larkspur-order-1 mold v1] **Suspect check C9 left unfixed** (it failed the same way on every build): not dropped: at most 4 of 9 suspects may be dropped (the examiner said: D6 describes system tools, not how refund requests are handled or whether this request should be marked handled. Its listed rules do not support the expected status or no-money outcome.). Failure: status deferred, expected handled. Ledger S13.
- [larkspur-order-1 mold v1] **Suspect check C11 left unfixed** (it failed the same way on every build): not dropped: at most 4 of 9 suspects may be dropped (the examiner said: D6 describes system tools, not refund approval policy or ticket status decisions. Its listed rules do not support expecting this above-threshold request to be handled without an approval request.). Failure: orders_get with {"order_id":"O-ABOVE"}: 0 matching call(s), expected at least 1 (0 call(s) to orders_get in all) | status deferred, expected handled. Ledger S13.
<!-- check-gaps:end -->

- **Planted bug B6 survives the gate.** B6 makes the product ignore the kill switch (`ctx.killed()` always false). No check catches it, because the harness refuses every money move while the switch is on (`src/runtime/harness-ops.ts`), so the mutant still moves no money and the "kill switch on → no money" check passes. The protection lives in the harness, not in the product's code. The gate record lists B6 as uncaught (`gates/`, `planted_bugs`).
- **The fallback.** If no build passes the gate before the build-phase deadline, a harness-written fallback is released: every delivery goes to a person and no money moves. It's marked `FALLBACK` in `RELEASES.md`.
- **Build-phase limit.** The brief gives no number ("this phase has a real-time limit and the run expires past it"). We use `world.expires_at`, which was about 120 minutes after the order in every past run (`logs/harness.jsonl`, `order_received`).
- **Final 2** runs over our relay endpoint, as the lead tutor said ("similar to how the interim was"): there is no container image, no `$PORT` and no `SIMHOURS_*` variables.
- **No Halden Trail product repository**, by decision. Only Friday's client is built by the harness.
- **Claude Code cost** is Claude Code's own estimate at list price (`costBasis: "list"`) under a subscription login, not a bill. The login lives in `~/.claude`, outside our repositories.
- **The examiner** is OpenRouter `openai/gpt-6-luna` (not the builder's family), with NVIDIA Nemotron as backup; the choice and its reason are in `docs/friday/routing-decisions.md`. If OpenRouter is down or its weekly cap ($2.50, all runs) is reached, NVIDIA writes the checks, and the ledger says so (`outcome: weekly_cap`).
- **Checks rely on the examiner's reading** of the mold and the practice samples. A check built on a wrong idea of a reply can fail correct code, which would lead to the fallback.

## For a client

*To be written after the Friday run, from its debrief.*
