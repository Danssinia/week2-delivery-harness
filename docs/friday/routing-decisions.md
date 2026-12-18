# Routing decisions (for RESULTS.md)

Each routing choice, with its reason and the file that measures its effect. Figures come only from `ledger/`.

## R1 · Examiner: OpenRouter `openai/gpt-6-luna`, then NVIDIA (2026-12-18)

- **Rule:** the checker must not be the builder's family (the builder is Claude Sonnet), so no Anthropic model.
- **Candidates** (OpenRouter `GET /api/v1/models`, 2026-12-18, all with `structured_outputs`):

  | Model | Input $/M | Output $/M |
  |---|---|---|
  | openai/gpt-6-luna | 0.10 | 0.50 |
  | deepseek/deepseek-v4.1-flash | 0.05 | 0.48 |
  | google/gemini-3.1-flash-lite | 0.25 | 1.50 |

- **Picked:** `openai/gpt-6-luna`. It's a family different from both the builder (Claude) and the backup examiner (NVIDIA Nemotron), handles OpenAI's strict structured output well for our nested check schema, and costs at most about $0.005 per examiner call. DeepSeek is slightly cheaper; we kept that margin for reliable JSON.
- **First real call** (`ledger/_harness/model-calls.jsonl`, M1): 876 tokens in, 720 out, **$0.000448 billed**, 5.8 s. Both boundary checks it wrote passed our parser and had the right values ($100 at → refund, $100.01 above → approval).
- **Order:** examiner chain OpenRouter → NVIDIA (→ Gemini). Reader chain NVIDIA → keyword rules → OpenRouter → Gemini → a person (`src/reader-models.ts`, `describe`).
- **Guards:** $1.00 per run (`HARNESS_RUN_BUDGET_USD`), and a weekly OpenRouter cap of $2.50 across all runs, summed from the ledger since Monday 00:00 UTC. At the cap, OpenRouter calls are refused before they're sent and the chain falls back to NVIDIA; the ledger line has outcome `weekly_cap` and gives the reason (`src/model-router.ts`, `test/model-router.test.ts`). The key's own limit is $3 a week.
- **Effect to measure in the rehearsal:** checks kept / dropped per examiner, cost and time per examine stage (`ledger/<product>/stages.jsonl`, stage `examine`), and planted bugs caught (`gates/`).
