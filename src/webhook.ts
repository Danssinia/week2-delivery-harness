/**
 * Webhook items from the relay (spec, Modules 8; ticket 16).
 *
 * Guide: "Outbound webhooks (world → your app): POSTed to release.webhook_url (or sent as kind:
 * "webhook" over relay) … Deduplicate on webhook-id and event ids." Envelope
 * `{type, timestamp, data}`; approval.decided data `{approval_id, subject, amount, decision, by}`;
 * refund.settled data `{refund_id, order_id, amount, status}`. Brief: "Answer 2xx within 10 s".
 *
 * - Where the envelope and the webhook id sit in a relay item is not documented (GUESS): the body
 *   is read from `body`, `payload`, `event`, `webhook`, `args`, `data` or the item itself (a JSON
 *   string is parsed); the id from `webhook_id`, `headers["webhook-id"]`, `id`, or the body's `id`.
 *   Whenever a guess was needed, the whole item is logged (masked), so the first run shows the truth.
 *   Without any id, the event's own id stands in (`<type>:<approval_id|refund_id>`).
 * - Reply `{}` within 8 s (DEFAULT, inside the 10 s): work still running then goes on in the
 *   background and is logged when it ends.
 * - Exactly once: the webhook id in memory (per run) first; the desk then checks the event's own
 *   ids (approval_id, refund_id), so a re-sent event under a new webhook id changes nothing.
 */
import type { ToolResult } from "./front-door.js";
import type { InboxItem } from "./inbox-item.js";
import { maskSecrets, type Logger } from "./log.js";
import type { Memory } from "./memory.js";
import type { RefundDesk, WebhookEvent, WebhookOutcome } from "./refund-desk.js";
import { runKey } from "./run-scope.js";

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : typeof v === "number" ? String(v) : undefined);

function asObject(v: unknown): Record<string, unknown> | undefined {
  if (isObj(v)) return v;
  if (typeof v === "string") {
    try {
      const p = JSON.parse(v);
      return isObj(p) ? p : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export type ParsedWebhook = { ok: true; ev: WebhookEvent; guesses: string[] } | { ok: false; why: string };

export function parseWebhookItem(item: InboxItem): ParsedWebhook {
  const raw = item.raw;
  const guesses: string[] = [];
  const candidates: Array<[string, unknown]> = [
    ["body", raw.body], ["payload", raw.payload], ["event", raw.event], ["webhook", raw.webhook],
    ["args", raw.args], ["data", raw.data], ["item", raw],
  ];
  let body: Record<string, unknown> | undefined;
  let where = "";
  const isEnvelope = (o: Record<string, unknown> | undefined) => Boolean(o && typeof o.type === "string" && o.type.includes(".") && isObj(asObject(o.data)));
  for (const [name, v] of candidates) {
    const o = asObject(v);
    if (isEnvelope(o)) {
      body = o;
      where = name;
      break;
    }
    // One level down too: e.g. {args: {payload: {type, data}}} or {payload: {body: "…json…"}}.
    if (o && name !== "item") {
      for (const inner of ["body", "payload", "event", "webhook", "data"]) {
        const io = asObject(o[inner]);
        if (isEnvelope(io)) {
          body = io;
          where = `${name}.${inner}`;
          break;
        }
      }
      if (body) break;
    }
  }
  if (!body) return { ok: false, why: "no {type, data} envelope found in the item" };
  if (where !== "body") guesses.push(`envelope read from "${where}"`);
  const data = asObject(body.data)!;
  const type = body.type as string;

  const headers = asObject(raw.headers) ?? asObject(asObject(raw.args)?.headers) ?? asObject(asObject(raw.payload)?.headers) ?? {};
  let webhookId = str(raw.webhook_id) ?? str(headers["webhook-id"]) ?? str(headers["Webhook-Id"]);
  if (!webhookId) {
    webhookId = str(raw.id) ?? str(body.id) ?? str(body.webhook_id);
    if (webhookId) guesses.push("webhook id read from an `id` field");
  }
  if (!webhookId) {
    const eventId = str(data.approval_id) ?? str(data.refund_id);
    if (!eventId) return { ok: false, why: "no webhook id and no event id" };
    webhookId = `${type}:${eventId}`;
    guesses.push("no webhook id: the event id stands in");
  }
  const ev: WebhookEvent = { runId: item.runId, webhookId, type, data };
  const ts = str(body.timestamp);
  if (ts) ev.timestamp = ts;
  return { ok: true, ev, guesses };
}

export interface WebhookHandlerOptions {
  memory: Memory;
  logger: Logger;
  desk: Pick<RefundDesk, "webhook">;
  /** Reply by then even if the work is still running. DEFAULT 8 s (the brief allows 10 s). */
  replyWithinMs?: number;
}

export type WebhookHandler = ((item: InboxItem) => Promise<ToolResult>) & { idle(): Promise<void> };

export function createWebhookHandler(o: WebhookHandlerOptions): WebhookHandler {
  const { memory, logger } = o;
  const within = o.replyWithinMs ?? 8_000;
  const running = new Set<Promise<unknown>>();

  const handler = async (item: InboxItem): Promise<ToolResult> => {
    const parsed = parseWebhookItem(item);
    if (!parsed.ok) {
      logger.event("webhook_unreadable", { message_id: item.messageId, run_id: item.runId ?? null, why: parsed.why, item: maskSecrets(item.raw) });
      return { output: {} };
    }
    const { ev, guesses } = parsed;
    // Run-2 fix 5: no real webhook has been seen yet; the first one of each run is logged whole.
    if (!memory.get("webhook_first_seen", runKey(ev.runId, "first"))) {
      memory.put("webhook_first_seen", runKey(ev.runId, "first"), { message_id: item.messageId, at: new Date().toISOString() });
      logger.event("webhook_first_seen", { message_id: item.messageId, run_id: ev.runId ?? null, type: ev.type, guesses, item: maskSecrets(item.raw) });
    }
    const ids = {
      message_id: item.messageId,
      run_id: ev.runId ?? null,
      webhook_id: ev.webhookId,
      type: ev.type,
      approval_id: str(ev.data.approval_id) ?? null,
      refund_id: str(ev.data.refund_id) ?? null,
    };
    if (guesses.length) logger.event("webhook_shape", { ...ids, guesses, item: maskSecrets(item.raw) });

    const started = Date.now();
    const work = memory
      .once<WebhookOutcome>("webhook_id", runKey(ev.runId, ev.webhookId), () => o.desk.webhook(ev))
      .then(({ answer, repeat }) => {
        if (repeat) logger.event("webhook_duplicate", { ...ids, first_outcome: answer.outcome, note: "same webhook id: nothing done" });
        else logger.event("webhook_handled", { ...ids, outcome: answer.outcome, detail: answer.detail ?? null, world_calls: answer.world_calls, ms: Date.now() - started });
        return answer;
      })
      .catch((err) => {
        logger.event("webhook_failed", { ...ids, error: String(err).slice(0, 500), ms: Date.now() - started });
      });
    running.add(work);
    void work.finally(() => running.delete(work));

    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<"late">((r) => {
      timer = setTimeout(() => r("late"), within);
    });
    const first = await Promise.race([work, late]);
    clearTimeout(timer);
    if (first === "late") logger.event("webhook_replied_early", { ...ids, note: `work still running after ${within} ms; replied {} and it goes on` });
    return { output: {} };
  };
  return Object.assign(handler, {
    /** Resolves when no webhook work is running (tests, shutdown). */
    idle: async () => {
      while (running.size) await Promise.all([...running]);
    },
  });
}
