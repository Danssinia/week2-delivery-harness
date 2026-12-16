/**
 * During the build, read one ticket and one order from the PRACTICE copy of the services (factory
 * token) and log their full masked replies, so the real field names are known before the shift.
 * Read-only calls; best effort: nothing here can fail the build.
 *
 * Where ids come from (the guide gives no list tool for Halden Trail): ids written in `view`
 * (e.g. "HT-10421", "T-1001"), `helpdesk_search` when the world offers it, the ticket's own
 * order_id, and `payments_find_orders` with an email written in `view`.
 */
import { maskSecrets, type Logger } from "./log.js";
import type { WorldClient } from "./world-client.js";

const ID = /\b[A-Z]{1,5}-\d{2,}\b/g;
const EMAIL = /\b[\w.+-]+@[\w-]+\.[\w.-]+\b/g;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Every string value under `v` whose key looks like `name` (e.g. "order_id"), first found first. */
function idsByKey(v: unknown, keys: RegExp, out: string[] = [], depth = 0): string[] {
  if (depth > 6) return out;
  if (Array.isArray(v)) v.forEach((x) => idsByKey(x, keys, out, depth + 1));
  else if (isObj(v)) {
    for (const [k, x] of Object.entries(v)) {
      if (keys.test(k) && (typeof x === "string" || typeof x === "number")) out.push(String(x));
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
  const ticketIds = [...written];
  const orderIds = [...written];

  const search = await tryCall("helpdesk_search", { query: "return" });
  if (search) {
    logger.event("practice_sample", { ...ids, tool: "helpdesk_search", reply: maskSecrets(search) });
    ticketIds.unshift(...idsByKey(search, /^(ticket_id|id)$/));
    orderIds.unshift(...idsByKey(search, /^order_id$/));
  }

  for (const id of [...new Set(ticketIds)].slice(0, 4)) {
    const t = await tryCall("helpdesk_get_ticket", { ticket_id: id });
    if (!t) continue;
    logger.event("practice_sample", { ...ids, tool: "helpdesk_get_ticket", ticket_id: id, reply: maskSecrets(t) });
    got.ticket = true;
    orderIds.unshift(...idsByKey(t, /^order_id$/));
    break;
  }

  for (const id of [...new Set(orderIds)].slice(0, 4)) {
    const order = await tryCall("payments_get_order", { order_id: id });
    if (!order) continue;
    logger.event("practice_sample", { ...ids, tool: "payments_get_order", order_id: id, reply: maskSecrets(order) });
    got.order = true;
    break;
  }

  if (!got.order) {
    const email = (viewText.match(EMAIL) ?? [])[0];
    const found = email ? await tryCall("payments_find_orders", { email }) : undefined;
    if (found) {
      logger.event("practice_sample", { ...ids, tool: "payments_find_orders", reply: maskSecrets(found) });
      const id = idsByKey(found, /^(order_id|id)$/)[0];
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
