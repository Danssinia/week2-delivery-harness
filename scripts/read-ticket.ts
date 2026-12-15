/**
 * One real ticket reading, by hand (ticket 12). Needs GEMINI_API_KEY in the environment.
 *
 *   npx tsx scripts/read-ticket.ts "customer text…"
 *
 * Uses a throwaway memory and prints the reader's events and its result. The key is never printed.
 */
import { readerSettings } from "../src/config.js";
import { readerModelsFrom } from "../src/gemini.js";
import { memoryLogger } from "../src/log.js";
import { openMemory } from "../src/memory.js";
import { createTicketReader } from "../src/ticket-reader.js";

const text = process.argv.slice(2).join(" ");
if (!text) {
  console.error('Usage: npx tsx scripts/read-ticket.ts "customer text"');
  process.exit(2);
}
const settings = readerSettings();
if (!settings.apiKey) console.error("Note: GEMINI_API_KEY is not set, so the answer will be with_person (no_model).");

const { logger, events } = memoryLogger();
const reader = createTicketReader({
  models: readerModelsFrom(settings),
  memory: openMemory(":memory:"),
  logger,
  budgetMs: settings.budgetMs,
  attemptTimeoutMs: settings.attemptTimeoutMs,
});
const started = Date.now();
const result = await reader.read({ ticketId: "manual-1", text });
console.log(JSON.stringify({ models: settings.models, thinking: settings.thinkingLevel, seconds: (Date.now() - started) / 1000, events, result }, null, 2));
