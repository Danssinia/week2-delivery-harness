# After the first rehearsal (run 01a28aa2, composite 81)

**What went wrong:** the examiner sent new tickets as `schedule.refund_processing`, while the builder treated that kind as a batch job, so every build failed the same 42 checks and the fallback went live. Some checks also expected `ask_person` or exact free text. A flaky network left the relay offline during a 60 s wait, and the change order was missed.

**The fixes (all generic, none tuned to one scenario):**
1. **Shared delivery contract** (`src/delivery-contract.ts`): delivery kinds, payload fields and webhook types are read from the brief (`view.scenario.instruction_md`), plus the mold's scheduled jobs. When the brief names no kinds, the guide's defaults are used and marked `default`. The contract goes into `harness/world-samples.json`, the same text for examiner and builder. Code drops any check whose step is outside the contract, or that puts a customer request inside a scheduled job.
2. **Check rules** (`parseChecks`): a check that expects a factory tool is dropped. Idempotency keys, request ids and free text are never compared.
3. **Relay:** reconnect waits of 1, 2, 5, 10, then 20 s at most; the wait resets after 30 s of a stable connection.
4. **Discovery:** a question too close to one already asked of that person is skipped (word overlap ≥ 0.6). A person who repeats an answer gets no follow-ups, and after 3 repeats no more questions. Discovery also reads the real brief now, and the build clock respects `run.phase.real_limit_s`.
5. **Suspicious checks:** a check failing identically on 2+ builds, while the harness's own safety checks pass, goes back to the examiner once (with the failure; the builder never sees it), to be fixed or dropped. This is recorded in the ledger (`re-examine`) and in COVERAGE.md. It works the same way for the first release and for a change order's build (`suspectReexaminer` in `src/release.ts`, used by both).

**What I can say in the interview:**
The rehearsal showed the examiner and the builder could read the same mold differently, so both now get one delivery contract taken from the client's brief, and code drops any check that does not fit it. Checks never compare idempotency keys or free text, and never expect the factory's own tools. When a check fails the same way on every build while the build passes its safety checks, the harness sends that check back to the examiner once instead of blaming the code, and records the outcome.
