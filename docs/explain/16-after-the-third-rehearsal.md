# After the third rehearsal (run 01a28d28, composite 100, first real release)

**What went wrong:** the gate passed but caught 0 of 5 planted bugs, because the assumed reply fields held only each tool's input names. NVIDIA had copied the input schema, and the stage still logged `ok`. `mark_build_complete` answered `internal … try again` and wasn't retried. The sampler repeated its queries. A change build kept running after the run closed. And the built product called `ask_person`, a factory tool.

**The fixes (all generic):**
1. **Thin answers fail visibly** (`firstJson`): an empty answer, or one a stage finds too thin (assume-fields: 3+ reply fields beyond the inputs for at least half the tools), goes to the next model, and the stage logs `failed` when none is useful. The assume-fields prompt now asks for the fields a tool *returns*, not its inputs.
2. **Weak checks** (`weakGateStrengthener`): a passing gate whose checks catch fewer than half of the catchable planted bugs (B6 excluded, since the harness itself guards the kill switch) gets one request for stronger checks: amounts, statuses, boundaries. The same commit is then gated again. If it's still weak, it's released anyway (better than the fallback), with the gap in the ledger (`weak-gate`) and CLAIMS.md.
3. **"Internal / try again"** answers to `mark_build_complete` and `report_change_live` are retried up to 3 times (a repeat returns the first result). The order is marked failed only after the last try.
4. **The sampler** never sends the same tool and arguments twice.
5. **A change build stops when the run ends:** the change job checks `view` every 30 s, and "run ended / phase closed" aborts the build, killing Claude Code's whole process group. This is logged and recorded as `change-live: stopped`.
6. **Products can't call factory tools:** `ctx.world("ask_person")` and the other factory-only tools are refused by the harness.

**What I can say in the interview:**
A model answer that is empty or too thin to use, like a list of a tool's inputs instead of its reply fields, now falls back to the next model, and the stage says failed instead of ok. When a gate passes but its checks catch fewer than half the planted bugs, the examiner is asked once for stronger checks and the same commit is gated again; if it is still weak, we release it, because it passed, and write the weakness down. The harness also refuses any product call to the factory's own tools, which a real build tried in the rehearsal.
