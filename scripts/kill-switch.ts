/**
 * The kill switch, from the command line, while the harness runs (plan piece 1).
 *
 *   npx tsx scripts/kill-switch.ts on  [run_id]   stop all model calls (for one run, or all runs)
 *   npx tsx scripts/kill-switch.ts off [run_id]   allow them again
 *   npx tsx scripts/kill-switch.ts status [run_id]  show the switch and what the run has spent
 *
 * Writes to the harness's memory file (HARNESS_DB_PATH, default data/harness.sqlite); the running
 * harness reads it before every model call.
 */
import { routerSettings } from "../src/config.js";
import { openMemory } from "../src/memory.js";
import { createModelGuard } from "../src/model-guard.js";

const [cmd, runId] = process.argv.slice(2);
if (!cmd || !["on", "off", "status"].includes(cmd)) {
  console.error("usage: kill-switch.ts on|off|status [run_id]");
  process.exit(2);
}
const memory = openMemory(process.env.HARNESS_DB_PATH?.trim() || "data/harness.sqlite");
const guard = createModelGuard({ memory, budgetUsd: routerSettings().runBudgetUsd });
if (cmd !== "status") guard.setKill(cmd === "on", runId);
const scope = runId ?? "all runs";
console.log(`kill switch for ${scope}: ${guard.killed(runId) ? "ON (no model calls)" : "off"}`);
if (runId) console.log(`run ${runId} spent $${guard.spent(runId).toFixed(6)} of $${guard.budgetUsd.toFixed(2)}`);
memory.close();
