/**
 * The shared delivery contract (2026-12-18, after rehearsal run 01a28aa2): which delivery kinds and
 * webhook types the app receives and what their payloads hold. Built once from the world and given,
 * inside harness/world-samples.json, to BOTH the examiner and the builder, so a check never sends a
 * request as a kind the code treats differently (the rehearsal's checks sent new tickets as
 * `schedule.refund_processing`; the code read that kind as a batch job and did nothing).
 *
 * Sources, generic for any client:
 * 1. the brief (`view.scenario.instruction_md`): every backticked `word.word` name. A name in a
 *    sentence about webhooks is a webhook type, else a delivery kind; backticked fields after the word
 *    "payload" in the same sentence are its payload (Halden: "`ticket.created` (payload `ticket_id`,
 *    `order_id`)"). Those payloads are `stated`;
 * 2. the mold's scheduled jobs: `schedule.<name>`, payload `job`, no customer data;
 * 3. when the brief names no delivery kind: the guide's common kinds ("ticket.created (a customer
 *    message) and schedule.<name>"), marked `source: default`; when it names no webhook: the guide's two.
 *
 * `checkStepAllowed` is the code-side rule the examiner's checks must pass (src/checks.ts).
 */
import type { Mold } from "./mold.js";

export interface DeliveryKind {
  kind: string;
  /** Payload field names. */
  payload: string[];
  /** True when the brief itself lists the payload: then a check may use no other fields. */
  stated: boolean;
  note: string;
}

export interface DeliveryContract {
  source: "brief" | "default";
  deliveries: DeliveryKind[];
  webhooks: Array<{ type: string; data: string[]; note: string }>;
  note: string;
}

const NAME = /`([a-z][a-z0-9_]*\.[a-z0-9_*<>]+)`/g;
const FIELD = /`([a-z][a-z0-9_]*)`/g;
/** Fields a scheduled job's payload may hold: the job and its time window, never a request. */
const SCHEDULE_FIELDS = /^(job|name|week|date|day|month|year|period|run_at|scheduled_for|time|since|until|from|to|window|batch|virtual_now)$/;

/** Webhooks the guide names (Factory contract v1). */
const GUIDE_WEBHOOKS = [
  { type: "approval.decided", data: ["approval_id", "subject", "amount", "decision", "by"], note: "the guide's webhook (not named in the brief)" },
  { type: "refund.settled", data: ["refund_id", "order_id", "amount", "status"], note: "the guide's webhook (not named in the brief)" },
];

/** The brief as one string: `scenario.instruction_md`, else older shapes. */
export function briefText(view: Record<string, unknown>): string {
  const sc = view.scenario as Record<string, unknown> | undefined;
  const b = sc?.instruction_md ?? sc?.brief ?? view.brief ?? view.description;
  return typeof b === "string" ? b : b ? JSON.stringify(b) : "";
}

export function contractFrom(brief: string, mold?: Pick<Mold, "scheduled_jobs">): DeliveryContract {
  const deliveries = new Map<string, DeliveryKind>();
  const webhooks = new Map<string, { type: string; data: string[]; note: string }>();
  for (const sentence of brief.split(/(?<=[.!?])\s+|\n+/)) {
    const names = [...sentence.matchAll(NAME)].map((m) => m[1]!).filter((n) => !/\.(md|json|ts|js|com|org)$/.test(n));
    if (!names.length) continue;
    const isWebhook = /webhook/i.test(sentence);
    const afterPayload = /payload/i.test(sentence) ? sentence.slice(sentence.search(/payload/i)) : "";
    const fields = [...new Set([...afterPayload.matchAll(FIELD)].map((m) => m[1]!).filter((f) => !f.includes(".")))];
    for (const n of names) {
      if (isWebhook) webhooks.set(n, { type: n, data: [], note: "named in the brief" });
      else if (!deliveries.has(n)) deliveries.set(n, { kind: n, payload: fields, stated: fields.length > 0, note: "named in the brief" });
    }
  }
  const fromBrief = deliveries.size > 0;
  if (!fromBrief) {
    deliveries.set("ticket.created", { kind: "ticket.created", payload: ["ticket_id", "order_id"], stated: false, note: "the guide's common kind: a customer message (the brief names no kind)" });
  }
  for (const j of mold?.scheduled_jobs ?? []) {
    const kind = `schedule.${j.name}`;
    if (!deliveries.has(kind)) deliveries.set(kind, { kind, payload: ["job"], stated: false, note: `a scheduled job from the mold: ${j.what.replace(/[.\s]+$/, "")}`.slice(0, 200) + ". It carries no customer request." });
  }
  if (![...deliveries.keys()].some((k) => k.startsWith("schedule."))) {
    deliveries.set("schedule.*", { kind: "schedule.*", payload: ["job"], stated: false, note: "the guide's scheduled job kind: carries no customer request" });
  }
  if (webhooks.size === 0) for (const w of GUIDE_WEBHOOKS) webhooks.set(w.type, w);
  return {
    source: fromBrief ? "brief" : "default",
    deliveries: [...deliveries.values()],
    webhooks: [...webhooks.values()],
    note: fromBrief
      ? "Delivery kinds as the client's brief states them. A customer request arrives only as the kind the brief names; scheduled jobs never carry a customer request."
      : "The brief names no delivery kind: these are the guide's common kinds (DEFAULT). A customer request arrives as ticket.created; scheduled jobs never carry a customer request.",
  };
}

/** Whether a check step fits the contract; the reason when it does not. */
export function checkStepAllowed(c: DeliveryContract, step: { kind: "deliver" | "webhook"; type: string; payload: Record<string, unknown> }): string | null {
  if (step.kind === "webhook") {
    return c.webhooks.some((w) => w.type === step.type) ? null : `webhook type ${step.type} is not in the shared delivery contract (${c.webhooks.map((w) => w.type).join(", ")})`;
  }
  const k = c.deliveries.find((d) => d.kind === step.type) ?? (step.type.startsWith("schedule.") ? c.deliveries.find((d) => d.kind === "schedule.*") : undefined);
  if (!k) return `delivery kind ${step.type} is not in the shared delivery contract (${c.deliveries.map((d) => d.kind).join(", ")})`;
  if (step.type.startsWith("schedule.")) {
    // A scheduled job is triggered by time, not by a customer: its payload names the job and its period only.
    const request = Object.keys(step.payload).filter((f) => !SCHEDULE_FIELDS.test(f));
    if (request.length) return `${step.type} is a scheduled job, but its payload carries request data (${request.join(", ")}); a customer request arrives as ${c.deliveries.filter((d) => !d.kind.startsWith("schedule.")).map((d) => d.kind).join(" or ") || "its own kind"}`;
  }
  if (k.stated) {
    const extra = Object.keys(step.payload).filter((f) => !k.payload.includes(f));
    if (extra.length) return `${step.type} payload has fields the brief does not list (${extra.join(", ")}); its payload is ${k.payload.join(", ")}`;
  }
  return null;
}
