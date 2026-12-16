/**
 * An inbox item from the relay, read leniently.
 *
 * A real `health` item from Sim Hours (logs/relay-items.jsonl, 2026-12-15):
 *   {"message_id":"msg_…","run_id":null,"kind":"health","sent_at":"2026-12-15T18:06:42.603000+00:00",
 *    "deadline":"2026-12-15T18:06:47.603000+00:00","deadline_ms":1797358007603,"delivery":1,
 *    "tool":"describe","args":{}}
 * So the send time is `sent_at` (ISO string), not `sent_wall_ms` as the guide says, and the item
 * carries its own absolute deadline (`deadline_ms`, epoch ms; `deadline`, ISO). Both spellings
 * are accepted; the raw item is always kept for the log.
 */
export type ItemKind = "call" | "health" | "webhook" | "probe";

export interface InboxItem {
  messageId: string;
  /** The Sim Hours run the item belongs to (`run_id`; null on health items). */
  runId: string | undefined;
  kind: string;
  /** When Sim Hours sent the item (epoch ms): `sent_wall_ms`, else `sent_at`. */
  sentWallMs: number | undefined;
  /** When the answer is due (epoch ms), or undefined if the item gives no way to tell. */
  deadlineWallMs: number | undefined;
  /** Where the deadline came from, for the log. */
  deadlineSource: "deadline_ms" | "deadline" | "sent_time+default" | "none";
  /** For `call` items: the front door tool name and its arguments. */
  tool: string | undefined;
  args: Record<string, unknown>;
  /** The item exactly as the relay sent it. */
  raw: Record<string, unknown>;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function firstString(...vals: unknown[]): string | undefined {
  for (const v of vals) if (typeof v === "string" && v.length > 0) return v;
  return undefined;
}

function firstObject(...vals: unknown[]): Record<string, unknown> | undefined {
  for (const v of vals) if (isObject(v)) return v;
  return undefined;
}

function epochMs(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string") {
    const t = Date.parse(v);
    if (Number.isFinite(t)) return t;
  }
  return undefined;
}

/**
 * Time budget when the item gives no deadline, from the guide's table: describe 5 s,
 * submit_order 10 s, order_status 5 s, deliver 60 s (default), webhooks 10 s (brief: "Answer
 * 2xx within 10 s"). DEFAULT: probe and anything unknown get 5 s.
 */
export function defaultBudgetMs(kind: string, tool: string | undefined): number {
  if (kind === "webhook") return 10_000;
  if (kind === "call" && tool === "submit_order") return 10_000;
  if (kind === "call" && tool === "deliver") return 60_000;
  return 5_000;
}

/** Returns undefined when the item has no `message_id` (it cannot be acked or answered). */
export function parseInboxItem(raw: unknown): InboxItem | undefined {
  if (!isObject(raw)) return undefined;
  const messageId = firstString(raw.message_id);
  if (!messageId) return undefined;

  // A call item may nest the tool call; accept the likely spellings (real items use tool + args).
  const call = firstObject(raw.call, raw.request, raw.params) ?? raw;
  const tool = firstString(call.tool, call.name, call.tool_name, raw.tool, raw.name, raw.tool_name);
  const args = firstObject(call.arguments, call.args, call.input, raw.arguments, raw.args, raw.input) ?? {};
  const kind = firstString(raw.kind, raw.type) ?? "unknown";
  const sentWallMs = epochMs(raw.sent_wall_ms) ?? epochMs(raw.sent_at);

  let deadlineWallMs: number | undefined;
  let deadlineSource: InboxItem["deadlineSource"] = "none";
  if (typeof raw.deadline_ms === "number") {
    deadlineWallMs = raw.deadline_ms;
    deadlineSource = "deadline_ms";
  } else if (epochMs(raw.deadline) !== undefined) {
    deadlineWallMs = epochMs(raw.deadline);
    deadlineSource = "deadline";
  } else if (sentWallMs !== undefined) {
    deadlineWallMs = sentWallMs + defaultBudgetMs(kind, tool);
    deadlineSource = "sent_time+default";
  }

  return { messageId, runId: firstString(raw.run_id), kind, sentWallMs, deadlineWallMs, deadlineSource, tool, args, raw };
}

/** Time left before the deadline. Undefined only if the item has no deadline and no send time. */
export function timeLeftMs(item: InboxItem, nowMs: number): number | undefined {
  return item.deadlineWallMs === undefined ? undefined : item.deadlineWallMs - nowMs;
}
