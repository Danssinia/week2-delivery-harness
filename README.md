# Verified Delivery Harness (TRP2 week 2)

A harness that takes a client's order over Sim Hours' relay, interviews the client's people, builds the product with a coding agent, checks it with hidden checks, deploys it blue-green, and serves the shift's deliveries. Design: `DESIGN.md`. Figures: `RESULTS.md`. Claims and gaps: `CLAIMS.md`. Releases: `RELEASES.md`.

## Start

```
npm install
# create .env (names only below; it is gitignored, never commit it)
npm start              # tsx src/main.ts
npm test               # vitest, 565 tests, all with fakes
npm run typecheck
```

`.env` holds (names only): `SIMHOURS_URL`, `SIMHOURS_RELAY_KEY`, `NVIDIA_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, and the GitHub App settings (App id, installation id, org `danssinia-factory`, and the path to its private key outside the repo). Also `HARNESS_RUN_BUDGET_USD` (default 1) and the weekly OpenRouter cap (default $2.50). A run is started from Sim Hours; the harness then waits for the order. Safety rules for starting runs are in `CLAUDE.md`. To stop a run: `npx tsx scripts/kill-switch.ts on <run_id>`.

## Coding harnesses and models

| Role | Harness / model | Where |
|---|---|---|
| Builder | Claude Code (`claude -p`), Sonnet, restricted tools, own process group, no keys in its environment | `src/builder.ts` |
| Examiner (hidden checks) | OpenRouter `openai/gpt-6-luna`, then NVIDIA `nvidia/nemotron-3.5-lightning-30b-a3b`, then Gemini | `src/reader-models.ts`, `docs/friday/routing-decisions.md` |
| Discovery, analyse, change reading, product reads | NVIDIA first, then OpenRouter, then Gemini | `src/model-router.ts` |
| Deployment and everything else | plain code | `src/runtime/` |

## Credit

- `@modelcontextprotocol/sdk` (MCP client for the relay and the world).
- **Reused from the interim (Halden Trail), hand-built with Claude Code:** the Halden desk: `src/refund-desk.ts`, `src/returns-policy.ts`, `src/ticket-reader.ts`, `src/halden-shapes.ts`, `src/keyword-reader.ts`, `src/discovery.ts`, `src/discovery-questions.ts`, `src/deliver.ts`, `src/webhook.ts`, `src/relay.ts`, `src/relay-loop.ts`, `src/world-client.ts`. These are kept for the Halden scenario and the relay transport.
- **Written for the finals (this harness's own parts):** the model router and ledger (`src/model-router.ts`, `src/ledger.ts`), the runtime and blue-green switch (`src/runtime/`), generic discovery and the mold (`src/generic-discovery.ts`, `src/mold.ts`), product repositories by the GitHub App (`src/github-app.ts`, `src/product-repo.ts`, `src/product-home.ts`), the stage loop, checks and gate (`src/stage-loop.ts`, `src/checks.ts`, `src/gate.ts`), releases and fallback (`src/release.ts`, `src/releases.ts`), the change pipeline (`src/change-pipeline.ts`), and `scripts/`.
- Per-piece notes: `docs/explain/`. The code was written with Claude Code; the user directed and reviewed each piece.
