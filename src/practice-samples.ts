/**
 * During the build, read one ticket and one order from the PRACTICE copy of the services (factory
 * token) and log their full masked replies, so the real field names are known before the shift.
 * Read-only calls; best effort: nothing here can fail the build.
 *
 * Where ids come from (the guide gives no list tool for Halden Trail): ids written in `view`
 * (e.g. "HT-10421", "T-1001"), `helpdesk_search` when the world offers it, then the ids Halden run
 * 1 used (tickets TK-101…TK-140, orders HO-101…HO-140) and the brief's E1 order; the ticket's own
 * `ticket.order_id` comes first for the order; last, `payments_find_orders {query}` with an email
 * written in `view` (a real address: run 1 took "helpdesk@2.0.0", a version string, for one).
 * Replies arrive unwrapped from `{status, replayed, response, tool}` by the world client.
 */
import { readOrderIds } from "./halden-shapes.js";
import { maskSecrets, type Logger } from "./log.js";
import type { WorldClient } from "./world-client.js";

const ID = /\b[A-Z]{1,5}-\d{2,}\b/g;
/** An email with a real domain (letters in the top level), so "helpdesk@2.0.0" is not one. */
const EMAIL = /\b[\w.+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}\b/gi;
/** Ids Halden run 1 used (2026-12-16), and the brief's E1 order: tried after any written in view. */
export const KNOWN_TICKET_IDS = ["TK-101", "TK-131", "TK-110"];
export const KNOWN_ORDER_IDS = ["HO-101", "HT-10421"];
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Every string value under `v` whose key looks like `name` (e.g. "order_id"), first found first. */
function idsByKey(v: unknown, keys: RegExp, out: string[] = [], depth = 0): string[] {
  if (depth > 6) return out;
  if (Array.isArray(v)) v.forEach((x) => idsByKey(x, keys, out, depth + 1));
  else if (isObj(v)) {
    for (const [k, x] of Object.entries(v)) {
      if (keys.test(k) && ((typeof x === "string" && x.trim() !== "") || typeof x === "number")) out.push(String(x));
      else idsByKey(x, keys, out, depth + 1);
    }
  }
  return out;
}

export interface SampleOptions {
  world: WorldClient;
  logger: Logger;
  view: Record<string, unknown>;
  toolNames: string[];
  ids: Record<string, unknown>;
  /** Total time for all of it. DEFAULT 20 s. */
  budgetMs?: number;
}

export async function samplePracticeShapes(o: SampleOptions): Promise<{ ticket: boolean; order: boolean }> {
  const { world, logger, ids } = o;
  const has = (t: string) => o.toolNames.length === 0 || o.toolNames.includes(t);
  const deadline = Date.now() + (o.budgetMs ?? 20_000);
  const left = () => deadline - Date.now();
  const got = { ticket: false, order: false };
  let calls = 0;

  const tryCall = async (tool: string, args: Record<string, unknown>): Promise<Record<string, unknown> | undefined> => {
    if (!has(tool) || left() < 1_000 || calls >= 10) return undefined;
    calls++;
    try {
      return await world.call(tool, args, { budgetMs: Math.min(5_000, left()) });
    } catch (err) {
      logger.event("practice_sample_failed", { ...ids, tool, args, error: String(err).slice(0, 300) });
      return undefined;
    }
  };

  const viewText = JSON.stringify(o.view);
  const written = [...new Set(viewText.match(ID) ?? [])];
  const ticketIds = [...written, ...KNOWN_TICKET_IDS];
  const orderIds = [...written, ...KNOWN_ORDER_IDS];

  const search = await tryCall("helpdesk_search", { query: "return" });
  if (search) {
    logger.event("practice_sample", { ...ids, tool: "helpdesk_search", reply: maskSecrets(search) });
    ticketIds.unshift(...idsByKey(search, /^(ticket_id|id)$/));
    orderIds.unshift(...idsByKey(search, /^order_id$/));
  }

  for (const id of [...new Set(ticketIds)].slice(0, 5)) {
    const t = await tryCall("helpdesk_get_ticket", { ticket_id: id });
    if (!t) continue;
    logger.event("practice_sample", { ...ids, tool: "helpdesk_get_ticket", ticket_id: id, reply: maskSecrets(t) });
    got.ticket = true;
    orderIds.unshift(...idsByKey(t, /^order_id$/));
    break;
  }

  for (const id of [...new Set(orderIds)].slice(0, 5)) {
    const order = await tryCall("payments_get_order", { order_id: id });
    if (!order) continue;
    logger.event("practice_sample", { ...ids, tool: "payments_get_order", order_id: id, reply: maskSecrets(order) });
    got.order = true;
    break;
  }

  if (!got.order) {
    const email = (viewText.match(EMAIL) ?? [])[0];
    const found = email ? await tryCall("payments_find_orders", { query: email }) : undefined;
    if (found) {
      logger.event("practice_sample", { ...ids, tool: "payments_find_orders", reply: maskSecrets(found) });
      const id = readOrderIds(found as Record<string, unknown>).ids[0] ?? idsByKey(found, /^(order_id|id)$/)[0];
      const order = id ? await tryCall("payments_get_order", { order_id: id }) : undefined;
      if (order) {
        logger.event("practice_sample", { ...ids, tool: "payments_get_order", order_id: id, reply: maskSecrets(order) });
        got.order = true;
      }
    }
  }
  logger.event("practice_samples_done", { ...ids, ...got, calls, tried_ids: written.slice(0, 10) });
  return got;
}
