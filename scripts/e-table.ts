/**
 * Runs E1–E10 (and the injection texts) through the full reader and prints which reader answered,
 * the facts, and any disagreement with the rules or safety override.
 *
 *   npx tsx scripts/e-table.ts
 *
 * Uses NVIDIA_API_KEY / GEMINI_API_KEY when set (real calls, about 12 NVIDIA requests); without
 * keys, the rules answer as the backup. Throwaway memory; the keys are never printed.
 */
import { readerSettings } from "../src/config.js";
import { memoryLogger } from "../src/log.js";
import { openMemory } from "../src/memory.js";
import { readerModelsFrom } from "../src/reader-models.js";
import { createTicketReader } from "../src/ticket-reader.js";
import { E_TEXTS } from "../test/e-examples.js";

const settings = readerSettings();
const { logger } = memoryLogger();
const reader = createTicketReader({
  models: readerModelsFrom(settings),
  memory: openMemory(":memory:"),
  logger,
  budgetMs: settings.budgetMs,
  attemptTimeoutMs: settings.attemptTimeoutMs,
  nvidiaBudgetMs: settings.nvidiaBudgetMs,
  nvidiaAttemptTimeoutMs: settings.nvidiaAttemptTimeoutMs,
});

console.log("| Id | Reader | Order / email | Item | Reason | Condition | Wants | Flags | Disagreement / override | s |");
console.log("|---|---|---|---|---|---|---|---|---|---|");
for (const { id, text } of E_TEXTS) {
  const started = Date.now();
  const r = await reader.read({ ticketId: id, text });
  const secs = ((Date.now() - started) / 1000).toFixed(1);
  if (r.outcome === "with_person") {
    console.log(`| ${id} | with_person (${r.model ?? "-"}) | | | | | | ${r.reason}: ${r.detail.slice(0, 80)} | | ${secs} |`);
    continue;
  }
  const f = r.facts;
  const item = f.items.map((i) => (i.part ? `${i.part} of ${i.name}` : i.name)).join(", ") || "-";
  const flags = [f.injury_or_safety && "injury → R11", f.legal_threat && "legal → R11", f.gift_recipient && "gift (text)", f.contains_instructions && "instructions ignored"]
    .filter(Boolean).join(", ") || "-";
  const d = r.checks?.disagreement;
  const checks = [
    ...Object.entries(d ?? {}).map(([k, v]) => `${k}: ${r.reader} ${v.model} vs rules ${v.rules}`),
    ...(r.checks?.overrides ?? []).map((o) => `override ${o}`),
  ].join("; ") || "-";
  console.log(`| ${id} | ${r.reader} | ${f.order_number ?? f.email ?? "-"} | ${item} | ${f.reason} | ${f.condition} | ${f.wants} | ${flags} | ${checks} | ${secs} |`);
}
