/**
 * `harness/world-samples.json` (plan piece 8): the client's policy pages and real sample replies
 * from the PRACTICE copy of the services, read once before the mold is written (factory token,
 * read-only calls), and given as the very same text to the examiner and to the builder, so the
 * checks and the code agree on what the services really answer.
 *
 * - Policy pages: `policy_list`, then `policy_read` for each page (when the world has them).
 * - Replies: up to `maxCalls` lookups of read-only tools (a read verb in the name such as
 *   get/list/search/find/read, not a known mutating tool, no idempotency_key in their schema, not
 *   a factory tool). Arguments come from the tool's schema: required id fields are filled with ids written in
 *   `view` or in earlier replies; a tool whose required fields cannot be filled is skipped.
 * - Bounded: long strings and arrays are cut, the whole file stays under ~24 KB, so the examiner
 *   can be given all of it. Secrets are masked.
 */
import { firstArray, policyReadArgs } from "./build-job.js";
import type { DeliveryContract } from "./delivery-contract.js";
import { maskSecrets, type Logger } from "./log.js";
import { MUTATING_TOOLS, type WorldClient } from "./world-client.js";

type Tool = { name: string; inputSchema?: Record<string, unknown> };

const FACTORY_TOOLS = new Set(["view", "ask_person", "practice_reset", "mark_build_complete", "report_change_live", "policy_list", "policy_read"]);
const READ_ONLY = /(^|_)(get|list|search|find|read|lookup|show|status|query|fetch)(_|$)/i;
const ID = /\b[A-Z]{1,6}-\d{2,}\b/g;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export interface WorldSamples {
  note: string;
  made_at: string;
  /** The delivery kinds, payloads and webhook types: the same contract for examiner and builder. */
  delivery_contract?: DeliveryContract;
  policy_pages: Array<{ id: string; text: string }>;
  replies: Array<{ tool: string; args: Record<string, unknown>; reply: unknown }>;
}

/** Keeps the shape, cuts the size: strings to `str` chars, arrays to `arr` items, depth to 6. */
export function trim(v: unknown, str = 300, arr = 2, depth = 0): unknown {
  if (depth > 6) return "…";
  if (typeof v === "string") return v.length > str ? `${v.slice(0, str)}…` : v;
  if (Array.isArray(v)) return [...v.slice(0, arr).map((x) => trim(x, str, arr, depth + 1)), ...(v.length > arr ? [`… ${v.length - arr} more`] : [])];
  if (isObj(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, trim(x, str, arr, depth + 1)]));
  return v;
}

export function isReadOnlyTool(t: Tool): boolean {
  // A read verb in the name (get/list/search…), not a known mutating tool, no idempotency key: a
  // lookup. `payments_get_order` is read too: its replies are the most useful samples.
  if (FACTORY_TOOLS.has(t.name) || MUTATING_TOOLS.has(t.name) || !READ_ONLY.test(t.name)) return false;
  const props = Object.keys((t.inputSchema?.properties as Record<string, unknown> | undefined) ?? {});
  return !props.includes("idempotency_key");
}

/** Every string under `v` whose key matches `key` (e.g. "order_id"), first found first. */
function valuesByKey(v: unknown, key: RegExp, out: string[] = [], depth = 0): string[] {
  if (depth > 6) return out;
  if (Array.isArray(v)) v.forEach((x) => valuesByKey(x, key, out, depth + 1));
  else if (isObj(v)) {
    for (const [k, x] of Object.entries(v)) {
      if (key.test(k) && (typeof x === "string" || typeof x === "number") && String(x).trim()) out.push(String(x));
      else valuesByKey(x, key, out, depth + 1);
    }
  }
  return out;
}

/** Arguments for a lookup, from its schema and the ids seen so far; undefined when a required one cannot be filled. */
export function argsFor(t: Tool, seen: unknown[], viewIds: string[]): Record<string, unknown> | undefined {
  const props = (t.inputSchema?.properties as Record<string, { type?: string }> | undefined) ?? {};
  const required = (t.inputSchema?.required as string[] | undefined) ?? [];
  const args: Record<string, unknown> = {};
  for (const name of required) {
    const type = props[name]?.type;
    if (/^(query|q|search|text|term)$/i.test(name)) {
      args[name] = "order";
      continue;
    }
    if (type === "integer" || type === "number") {
      args[name] = /days?|limit|count/i.test(name) ? 90 : 1;
      continue;
    }
    const base = name.replace(/_?id$/i, "");
    const candidates = [...seen.flatMap((s) => valuesByKey(s, new RegExp(`^(${name}|${base}_?id)$`, "i"))), ...(/id$/i.test(name) ? viewIds : [])];
    if (/email/i.test(name)) candidates.unshift(...seen.flatMap((s) => valuesByKey(s, /email/i)));
    const v = candidates[0];
    if (v === undefined) return undefined;
    args[name] = type === "integer" || type === "number" ? Number(v) : v;
  }
  return args;
}

export async function collectWorldSamples(o: {
  world: WorldClient;
  tools: Tool[];
  view: Record<string, unknown>;
  logger: Logger;
  ids: Record<string, unknown>;
  maxCalls?: number;
  budgetMs?: number;
  /** Retries a read-only step on a timeout (src/setup-retry.ts); DEFAULT: one try. Used for the policy pages. */
  read?: <T>(what: string, fn: () => Promise<T>) => Promise<T>;
}): Promise<WorldSamples> {
  const read = o.read ?? (<T>(_what: string, fn: () => Promise<T>) => fn());
  const deadline = Date.now() + (o.budgetMs ?? 30_000);
  const left = () => deadline - Date.now();
  const names = new Set(o.tools.map((t) => t.name));
  const samples: WorldSamples = { note: "Read-only replies from the PRACTICE copy of the services, and the policy pages; the same file is given to the examiner and to the builder.", made_at: new Date().toISOString(), policy_pages: [], replies: [] };

  // Policy pages.
  if (names.has("policy_list")) {
    try {
      const list = await read("policy_list", () => o.world.call("policy_list", {}, { budgetMs: Math.min(10_000, left()) }));
      const readSchema = o.tools.find((t) => t.name === "policy_read")?.inputSchema;
      for (const entry of firstArray(list).slice(0, 8)) {
        if (left() < 2_000 || !names.has("policy_read")) break;
        const args = policyReadArgs(entry, readSchema);
        if (!args) continue;
        try {
          const page = await read("policy_read", () => o.world.call("policy_read", args, { budgetMs: Math.min(8_000, left()) }));
          const text = typeof page.text === "string" ? page.text : typeof page.content === "string" ? page.content : typeof page.body === "string" ? page.body : JSON.stringify(page);
          samples.policy_pages.push({ id: String(Object.values(args)[0]), text: text.slice(0, 4_000) });
        } catch (err) {
          o.logger.event("world_sample_failed", { ...o.ids, tool: "policy_read", error: String(err).slice(0, 200) });
        }
      }
    } catch (err) {
      o.logger.event("world_sample_failed", { ...o.ids, tool: "policy_list", error: String(err).slice(0, 200) });
    }
  }

  // Lookups: tools without required fields first, then the ones that need ids found along the way.
  const viewIds = [...new Set(JSON.stringify(o.view).match(ID) ?? [])];
  const seen: unknown[] = [o.view];
  const lookups = o.tools.filter(isReadOnlyTool).sort((a, b) => ((a.inputSchema?.required as unknown[] | undefined)?.length ?? 0) - ((b.inputSchema?.required as unknown[] | undefined)?.length ?? 0));
  let calls = 0;
  for (let pass = 0; pass < 2; pass++) {
    for (const t of lookups) {
      if (calls >= (o.maxCalls ?? 12) || left() < 2_000) break;
      if (samples.replies.some((r) => r.tool === t.name)) continue;
      const args = argsFor(t, seen, viewIds);
      if (!args) continue;
      calls++;
      try {
        const reply = await o.world.call(t.name, args, { budgetMs: Math.min(8_000, left()) });
        seen.push(reply);
        samples.replies.push({ tool: t.name, args, reply: maskSecrets(trim(reply)) });
      } catch (err) {
        o.logger.event("world_sample_failed", { ...o.ids, tool: t.name, args, error: String(err).slice(0, 200) });
      }
    }
  }
  return bound(samples);
}

/** Keeps the file under `max` characters: shorter replies first, then fewer of them. */
export function bound(s: WorldSamples, max = 24_000): WorldSamples {
  let out = s;
  for (const [str, arr] of [[300, 2], [160, 1], [80, 1]] as const) {
    out = { ...s, policy_pages: s.policy_pages.map((p) => ({ ...p, text: p.text.slice(0, str * 10) })), replies: s.replies.map((r) => ({ ...r, reply: trim(r.reply, str, arr) })) };
    if (JSON.stringify(out, null, 2).length <= max) return out;
  }
  while (out.replies.length && JSON.stringify(out, null, 2).length > max) out = { ...out, replies: out.replies.slice(0, -1) };
  return out;
}

export function samplesFile(s: WorldSamples): string {
  return JSON.stringify(s, null, 2) + "\n";
}
