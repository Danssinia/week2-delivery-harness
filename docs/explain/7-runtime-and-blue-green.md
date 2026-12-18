# Piece 2: versions as processes, and the blue-green switch

**A product** is one module (`src/product.ts` in its repo) written against `src/runtime/product-api.ts`. It has handlers per delivery kind (`ticket.created`, `schedule.*`, `*`) and per webhook type.

**Each version is its own process** (`src/runtime/version-host.ts`), started by the version manager (`src/runtime/versions.ts`). Its environment has no keys or tokens. It talks to the harness over Node's IPC channel (the runtime connection), and everything outside its own logic is a request to the harness (`src/runtime/harness-ops.ts`):
- world calls use the harness's app-token client. Money tools must use `money`, which is refused while the kill switch is on, and any call with an idempotency key happens at most once per run, from any version;
- model reads go through the model router (ledger, budget, kill switch);
- shared state is kept per run and product, so a new version sees what the old one stored.

**The switch:** the new version starts beside the old one and must pass a health check. Then the live pointer moves in one step. Deliveries already running finish on the old version, and new ones go to the new version. The old version stops once it has nothing in flight. Every answer says which version served it. A crashed version is restarted on the next delivery, and an answer that isn't ready by the deadline is sent as `deferred`.

`scripts/export-deliveries.ts <run_id>` writes `deliveries/<run_id>.jsonl` with the request id, version, status and time. It holds no customer text.

**What I can say in the interview:**
Each release runs as its own process without any secrets, and every world call, model call and money move it makes is a request to the harness, so the kill switch, the budget and exactly-once handling live in one place. A change goes live by starting the new version beside the old one, checking its health, and moving the live pointer in one step, while the old version finishes the deliveries it already holds. A test sends 40 deliveries across a switch and checks that every one is answered, none is dropped, and each names the version that served it.
