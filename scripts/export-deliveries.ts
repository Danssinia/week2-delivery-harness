/**
 * Writes deliveries/<run_id>.jsonl from the local delivery log (Final 3's `deliveries/`).
 *
 *   npx tsx scripts/export-deliveries.ts <run_id> [log path, default logs/deliveries.jsonl]
 */
import { exportDeliveries } from "../src/deliveries-export.js";

const [runId, logPath = "logs/deliveries.jsonl"] = process.argv.slice(2);
if (!runId) {
  console.error("usage: export-deliveries.ts <run_id> [log path]");
  process.exit(2);
}
const { path, count } = exportDeliveries(logPath, runId, "deliveries");
console.log(`${count} deliveries of run ${runId} → ${path}`);
