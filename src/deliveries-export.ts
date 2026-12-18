/**
 * `deliveries/` for Final 3: "for each Sim Hours run you submitted, each delivery your harness
 * served, with its request id, the version that served it, its status and its time".
 *
 * Reads the local delivery log (logs/deliveries.jsonl, not committed: it can hold customer text)
 * and writes `deliveries/<run_id>.jsonl` with figures only: no summary, no payload, no world-call
 * arguments, only the names of the tools called and their outcome word.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface ExportedDelivery {
  request_id: string;
  product_id: string;
  kind: string;
  served_by_version: string;
  status: string;
  time: string;
  virtual_now: string;
  handle_ms: number;
  repeat_of?: string;
  world_calls: Array<{ tool: string; outcome: string }>;
}

export function exportDeliveries(logPath: string, runId: string, outDir: string): { path: string; count: number } {
  if (!existsSync(logPath)) throw new Error(`no delivery log at ${logPath}`);
  const out: ExportedDelivery[] = [];
  for (const line of readFileSync(logPath, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let r: Record<string, unknown>;
    try {
      r = JSON.parse(line);
    } catch {
      continue;
    }
    if (r.run_id !== runId) continue;
    const calls = Array.isArray(r.world_calls) ? (r.world_calls as Array<Record<string, unknown>>) : [];
    out.push({
      request_id: String(r.request_id),
      product_id: String(r.product_id),
      kind: String(r.kind),
      served_by_version: String(r.served_by_version),
      status: String(r.status),
      time: String(r.time),
      virtual_now: String(r.virtual_now),
      handle_ms: Number(r.handle_ms ?? 0),
      ...(typeof r.repeat_of === "string" ? { repeat_of: r.repeat_of } : {}),
      world_calls: calls.map((c) => ({ tool: String(c.tool), outcome: String(c.outcome).split(":")[0]! })),
    });
  }
  mkdirSync(outDir, { recursive: true });
  const path = join(outDir, `${runId.replace(/[^A-Za-z0-9._-]/g, "_")}.jsonl`);
  writeFileSync(path, out.map((d) => JSON.stringify(d)).join("\n") + (out.length ? "\n" : ""));
  return { path, count: out.length };
}
