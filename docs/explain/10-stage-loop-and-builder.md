# Piece 5: the stage loop and the builder

`src/stage-loop.ts` builds one release in four stages, and each stage writes one ledger line (`STAGE_ROUTES` records each route's reason):
- **analyse** (NVIDIA through the router, free): writes build notes per decision. If no model answers, the build continues without them.
- **plan** (plain code): opens the umbrella issue "Build v1.0.0", which names the area issues. It then commits the skeleton: the runtime API, the world's tool list, the builder's rules and a stub that hands everything to a person.
- **implement** (Claude Code, Sonnet, `src/builder.ts`): `claude -p --model sonnet --restricted --strict-mcp-config --tools Read,Edit,Write,Glob,Grep`, run inside the product's working copy. It can't run commands, use the web or MCP, or read outside that folder. The folder lives outside the harness repo, so the hidden checks are out of its reach. Its environment holds no keys, and its usage and cost go to the ledger (`estimate` under a subscription). The harness, not Claude Code, commits its work as the bot.
- **evaluate** (plain code, `src/evaluate.ts`): type check, load in a real version process, health, and a handler for every scheduled job.

If evaluate (or the gate, from piece 6) fails, the problems go back to the builder as feedback, with at most 2 more tries and never past the time left. The gate's feedback names rules and the kind of difference, never a check's contents.

**What I can say in the interview:**
Each release goes through analyse, plan, implement and evaluate, and each stage writes a ledger line with its harness, model, tokens, cost, time and commit. Claude Code runs on Sonnet in restricted mode inside the product's own folder: it can only read and edit files there, has no shell, no web and no keys, and the harness commits its work as the GitHub App. A failed type check, load test or hidden check is sent back as feedback for at most two more tries, and a version that never passes is never released.
