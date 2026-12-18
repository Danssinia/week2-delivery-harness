# Piece 1: the ledger and the model router

**Ledger** (`src/ledger.ts`): plain JSONL files under `ledger/<product>/`. `stages.jsonl` gets one line per stage run (analyse, plan, implement…) and `model-calls.jsonl` one line per model call. Each line has an id (`S7`, `M12`), run, product, model, tokens, cost in dollars, `cost_kind` (billed / estimate / free), time and outcome. It holds figures only, never prompts or keys.

**Router** (`src/model-router.ts`): every model is wrapped by `routed()`, so each call goes through one door:
1. Kill switch on? The call is refused, nothing is sent.
2. Paid model? Its estimated cost is reserved from the run's budget first (`src/model-guard.ts`, default $1.00 per run). If that would go over the budget, the call is refused.
3. The call is timed, and its tokens and cost go into the ledger, whatever the outcome.

`withCallContext` tags every call with its run, product and request (set once per delivery in `deliver.ts`), so the models themselves don't change.

**OpenRouter** (`src/openrouter.ts`) is the paid model. It stays off until its key, model and prices are set, and it's tested only with a fake server so far. The reader's order is: NVIDIA, then OpenRouter, then Gemini. **Kill switch:** `npx tsx scripts/kill-switch.ts on|off|status [run_id]`.

**What I can say in the interview:**
Every model call in the harness goes through one router that writes a ledger line with its tokens, cost and time, so every cost figure in RESULTS.md comes from a file. A paid call must reserve its estimated cost from the run's budget before it is sent, and a kill switch stored in the shared memory file can stop all model calls from the command line. OpenRouter is never used without a price, so nothing can spend money without being counted.
