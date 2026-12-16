/**
 * One real ticket reading, by hand (ticket 12). Uses NVIDIA_API_KEY and/or GEMINI_API_KEY.
 *
 *   npx tsx scripts/read-ticket.ts "customer text…"
 *
 * Uses a throwaway memory and prints the reader's events and its result. The key is never printed.
 */
import { readerSettings } from "../src/config.js";
import { readerModelsFrom } from "../src/reader-models.js";
import { memoryLogger } from "../src/log.js";
import { openMemory } from "../src/memory.js";
import { createTicketReader } from "../src/ticket-reader.js";

const text = process.argv.slice(2).join(" ");
if (!text) {
  console.error('Usage: npx tsx scripts/read-ticket.ts "customer text"');
  process.exit(2);
}
const settings = readerSettings();
if (!settings.apiKey) console.error("Note: GEMINI_API_KEY is not set, so Gemini is skipped.");
if (!settings.nvidiaApiKey) console.error("Note: NVIDIA_API_KEY is not set, so NVIDIA is skipped.");
// HARNESS_READER_SKIP_RULES=1 turns the rules off (no backup reader, no safety overrides), to test the models alone.
const skipRules = process.env.HARNESS_READER_SKIP_RULES === "1";

const { logger, events } = memoryLogger();
const reader = createTicketReader({
  models: readerModelsFrom(settings),
  memory: openMemory(":memory:"),
  logger,
  budgetMs: settings.budgetMs,
  attemptTimeoutMs: settings.attemptTimeoutMs,
  nvidiaBudgetMs: settings.nvidiaBudgetMs,
  nvidiaAttemptTimeoutMs: settings.nvidiaAttemptTimeoutMs,
  rules: !skipRules,
});
const started = Date.now();
const result = await reader.read({ ticketId: "manual-1", orderId: process.env.ORDER_ID, text });
console.log(JSON.stringify({ order: (() => {
  const ms = readerModelsFrom(settings).map((m) => `${m.provider}:${m.name}`);
  return [...ms.filter((m) => m.startsWith("nvidia:")), skipRules ? null : "rules", ...ms.filter((m) => !m.startsWith("nvidia:"))].filter(Boolean);
})(), seconds: (Date.now() - started) / 1000, events, result }, null, 2));
