/**
 * The refund desk (spec, Modules 8): what `deliver` does with a `ticket.created` delivery, through
 * the app-token world client only.
 *
 *   helpdesk_get_ticket (top-level text) → ticket reader → payments_get_order (R9 from the text and
 *   the email; the payload's order_id is only a cross-check) → helpdesk_customer_returns (90 days)
 *   → returns policy (the live version) → act in the world → answer with a summary.
 *
 * - Customer text is data. Facts come from the reader; gift, dispute, final sale, the delivery
 *   date and what was already refunded come from payments_get_order; the returns count from
 *   helpdesk_customer_returns. Never from the text.
 * - The order lines are matched in plain code against the customer's original text
 *   (src/line-match.ts), not only the model's item names.
 * - Reader → policy: `wrong_size` is `changed_mind`. A missing reason (`unclear`, like E2) is
 *   `changed_mind` only when the text has no complaint word; with one, the reader already asked
 *   the model, so the ticket goes to a person: the $8 label fee is never charged on a guess.
 *   `other` goes to a person. On Halden Trail's error the condition does not matter; otherwise an
 *   unclear condition counts as unused when the text has no complaint word (E7), else a person.
 * - Every call that changes something carries `idempotencyKey(run, ticket, line, action)` (money)
 *   or `idempotencyKey(run, ticket, "ticket", action)` (reply, note, status), never request_id, so
 *   a re-sent ticket moves no money twice.
 * - The decision is stored per ticket (and per ticket and line), with amounts, rules and version.
 *   The same ticket with the same text reuses it and repeats the same calls with the same keys.
 *   Ticket 17: the same text about the same order under a new ticket id reuses it too (never
 *   decided again: the R6 trap), and an approval already asked for is not asked again.
 * - Never act twice (ticket 17): each money or goods action is recorded per run + order + line +
 *   action; before a refund the order is re-read and, if its `refunded` already holds this amount
 *   on top of what was refunded at the decision, the refund counts as done and no call is made.
 * - Deadline (ticket 17): the answer goes out 15 s before the delivery deadline (120 s if the item
 *   gives none). World calls retry 503s with backoff; if the work is not done by then, the answer
 *   is `deferred` and the same work finishes in the background, once. Two deliveries for the same
 *   ticket at once share one piece of work.
 * - Run-1 fix 3: the policy version (D5) and the day count come from when the ticket opened (the
 *   help desk's `ticket.created_at`, kept from the first read), not the delivery's virtual_now.
 *   A ticket handed to a person is stored too: a re-send gets the same answer and version, and no
 *   call is made again.
 * - Anything the desk cannot settle safely (an order shape it does not understand, a tool it
 *   lacks, a failed call) ends with an internal note and `with_person`. No money moves on a guess.
 * - Replies (Ivy): plain and short, name the rule, sign "Halden Trail Support".
 * - Outcomes (spec, Further Notes DEFAULTs): refund → solved; gift store credit (payments_credit)
 *   → solved; R2's offer of credit or an exchange → no money, waiting_on_customer; R3 →
 *   payments_replacement and a free payments_label → solved, or out_of_stock → the full refund
 *   with the shipping fee → solved; decline → reply naming the rule, solved; R9 → ask, nothing
 *   else, waiting_on_customer; a person (R11, an unclear reading, anything unsure) → internal note,
 *   with_person, no reply. A refund or credit above the approval limit waits for ticket 15: note
 *   and with_person, no money.
 */
import { createHash } from "node:crypto";
import type { Delivery, DeliveryHandlers, DeliveryTools, HandlerResult, WorldCallRecord } from "./deliver.js";
import { ArgsMismatch, fitArgs, readOrder, readOrderIds, readReturnsCount, readTicket, type OrderView, type TicketView } from "./halden-shapes.js";
import { matchLines } from "./line-match.js";
import { liveVersion, releaseFor } from "./live-version.js";
import { maskSecrets } from "./log.js";
import type { Logger } from "./log.js";
import type { Memory } from "./memory.js";
import {
  decide,
  policySettings,
  type Decision,
  type LineAmount,
  type Money,
  type PolicyInput,
  type PolicyVersion,
  type ReturnReason,
  type ReturnedItem,
  type RuleId,
} from "./returns-policy.js";
import { idempotencyKey, runKey } from "./run-scope.js";
import { normalizeText, type ReaderResult, type ReadRequest, type TicketFacts } from "./ticket-reader.js";
import { isRetryable, WorldError, type CallOptions, type WorldClient } from "./world-client.js";
import { HALDEN_TICKET_TOOLS, missingTools, worldTools } from "./world-tools.js";

export const SIGNATURE = "Halden Trail Support";
/** Guide: "the approval channel is refund-approvals (without the #)". */
export const APPROVAL_CHANNEL = "refund-approvals";
/** R11's window, counted back from virtual_now (D6). */
const RETURNS_DAYS = 90;

/** Halden's deliver deadline, used when the item gives none (user, ticket 17: 120 s). */
export const DEFAULT_DELIVERY_MS = 120_000;
/** The answer goes out this long before the delivery deadline at the latest (ticket 17: 15 s). */
export const ANSWER_MARGIN_MS = 15_000;
/**
 * How long one world call keeps retrying 503s. Long on purpose: in an outage the delivery is
 * answered `deferred` at the margin, and the same call goes on retrying in the background.
 */
export const OUTAGE_BUDGET_MS = 10 * 60_000;
/** One world attempt never waits longer than this. */
const ATTEMPT_MS = 30_000;

export interface RefundDeskOptions {
  memory: Memory;
  logger: Logger;
  reader: { read(req: ReadRequest): Promise<ReaderResult> };
  /** The app-token world client for a run and product, if the order gave one. */
  client(runId: string | undefined, productId: string): WorldClient | undefined;
  /** DEFAULT 15 s. */
  answerMarginMs?: number;
  /** DEFAULT 120 s. */
  defaultDeliveryMs?: number;
  /** DEFAULT 10 min. */
  callBudgetMs?: number;
}

/** A refund or credit waiting for a person's approval in #refund-approvals (R10). Kept per run. */
export interface PendingApproval {
  run_id: string | null;
  product_id: string;
  ticket_id: string;
  order_id: string;
  approval_id: string | null;
  subject: string;
  /** What to pay once approved. */
  kind: "refund" | "credit";
  lines: LineAmount[];
  shipping_refund_cents: number;
  total_cents: number;
  rules: RuleId[];
  policy_version: PolicyVersion;
  /** The money call's `reason`, and the customer reply to send once paid (prepared at the request). */
  pay_reason: string;
  reply_text: string;
  approval_key: string;
  /** Each line's `refunded` on the order when the decision was made (the already-refunded check). */
  refunded_before?: Record<string, number>;
  /** "failed": approved, but paying out failed; the ticket was handed to a person. */
  state: "pending" | "approved" | "rejected" | "failed";
  requested_at: string;
  decided_at?: string;
  decided_by?: string;
}

/** What a webhook item carries (src/webhook.ts reads it from the relay item). */
export interface WebhookEvent {
  runId: string | undefined;
  webhookId: string;
  type: string;
  timestamp?: string;
  data: Record<string, unknown>;
}

export interface WebhookOutcome {
  outcome: string;
  detail?: string;
  world_calls: WorldCallRecord[];
}

export interface RefundDesk extends DeliveryHandlers {
  /** approval.decided and refund.settled. Event ids are checked here; webhook ids by the caller. */
  webhook(ev: WebhookEvent): Promise<WebhookOutcome>;
  /** Resolves when no ticket work is still running in the background (tests, shutdown). */
  idle(): Promise<void>;
}

/** What is stored per ticket (and per line): the decision and what was done. */
export interface TicketDecisionRecord {
  run_id: string | null;
  ticket_id: string;
  order_id: string | null;
  request_id: string;
  served_by_version: string;
  policy_version: PolicyVersion;
  /** The policy's decision, or null when the ticket went to a person before the policy. */
  decision: Decision | null;
  /** Why it went to a person, when it did before the policy. */
  person_reason?: string;
  items: ReturnedItem[];
  /** Set when this ticket reuses another ticket's decision (same order, same text). */
  same_as_ticket?: string;
  /** Each line's `refunded` on the order when the decision was made (the already-refunded check). */
  refunded_before?: Record<string, number>;
  outcome?: string;
  status?: "solved" | "waiting_on_customer" | "with_person";
  decided_at: string;
}

// ---------------------------------------------------------------------------------------------
// Reader facts → policy facts

/** Words that say something is wrong with the item: a missing reason is then not "changed mind". */
const COMPLAINT = /\b(broke|broken|break|breaks|crack|cracked|damag\w*|defect\w*|fault\w*|leak\w*|torn|tear|tears|ripped|rip|hole|holes|stain\w*|wrong|missing|not working|doesn'?t work|does not work|stopped working|problem|issue|faulty|malfunction\w*|dent\w*|scratch\w*|smell\w*|burn\w*|fell apart|falling apart|poor quality|unsafe|dangerous|complain\w*|disappoint\w*|faded|peel\w*)\b/i;

export function hasComplaint(text: string): boolean {
  // "wrong size" is the customer's choice (changed mind), not a problem with the item (TK-126).
  return COMPLAINT.test(normalizeText(text).replace(/\bwrong size\b/g, " "));
}

type Mapped = { ok: true; reason: ReturnReason; unused: boolean; notes: string[] } | { ok: false; why: string };

/** The reader's reason and condition in the policy's terms. */
export function mapReading(facts: TicketFacts, text: string): Mapped {
  const notes: string[] = [];
  let reason: ReturnReason;
  switch (facts.reason) {
    case "changed_mind":
      reason = "changed_mind";
      break;
    case "wrong_size":
      reason = "changed_mind";
      notes.push("wrong size counts as changed mind (not Halden Trail's error)");
      break;
    case "wrong_item":
    case "damaged_on_arrival":
    case "defective":
      reason = facts.reason;
      break;
    case "unclear":
      if (hasComplaint(text)) return { ok: false, why: "no clear reason, and the message describes a problem with the item" };
      reason = "changed_mind";
      notes.push("no reason given and no complaint: changed mind");
      break;
    default:
      return { ok: false, why: `the reason is "${facts.reason}", which the policy does not name` };
  }
  const haldenError = reason !== "changed_mind";
  let unused: boolean;
  if (haldenError) unused = true; // condition does not matter (R3 "worn or not", D23)
  else if (facts.condition === "unused") unused = true;
  else if (facts.condition === "used") unused = false;
  else if (!hasComplaint(text)) {
    // Decision (2026-12-16, after run 2's TK-126): no condition stated and no complaint words →
    // unused, as brief E7 (a gift fleece, no condition given, store credit $82) expects.
    unused = true;
    notes.push("no condition given and no complaint: counted as unused");
  } else return { ok: false, why: "the message does not say whether the item is unused, and it describes a problem" };
  return { ok: true, reason, unused, notes };
}

// ---------------------------------------------------------------------------------------------
// Replies

const dollars = (c: number) => `$${(c / 100).toFixed(2)}`;

function ruleText(rule: RuleId, d: Decision): string {
  const s = policySettings(d.policy_version);
  switch (rule) {
    case "R1": return `R1: unused items returned within ${d.rules.includes("CO") ? s.holidayWindow?.refundWindowDays ?? s.refundWindowDays : s.refundWindowDays} days get a full refund`;
    case "R2": return `R2: unused items returned on day ${s.refundWindowDays + 1} to ${s.lateWindowDays} get store credit or an exchange, not a refund`;
    case "R3": return `R3: a defect within ${s.defectCoverYears} year gets a replacement first, or a full refund if none is left`;
    case "R4": return "R4: final-sale items cannot be returned unless defective";
    case "R5": return d.label === "free" ? "R5: as this was our error, the return label is free" + (d.kind === "replacement" ? "" : " and the original shipping fee is refunded") : `R5: the shipping fee is not refunded and a ${dollars(s.labelFeeCents)} label fee is deducted`;
    case "R6": return "R6: a refund never exceeds what was paid, less anything already refunded";
    case "R7": return `R7: an item returned without all its parts has ${s.missingPartsPct}% deducted`;
    case "R8": return "R8: a gift is returned for store credit only";
    case "R9": return "R9: a return needs the order number or the email on the order";
    case "R10": return `R10: amounts above ${dollars(s.approvalLimitCents)} need a manager's approval, which was given`;
    case "R11": return "R11: a member of our team handles this case";
    case "R12": return "R12: a kit part is refunded at its share of the kit price";
    case "CO": return "our holiday returns policy applies";
  }
}

function itemName(order: OrderView | null, l: { line_id: string; part_id?: string }): string {
  const line = order?.lines.find((x) => x.line_id === l.line_id);
  if (!line) return "your item";
  const part = l.part_id ? line.kit_parts?.find((p) => p.part_id === l.part_id) : undefined;
  const name = line.name || "your item";
  return part ? `the ${part.name} from the ${name}` : `the ${name}`;
}

function names(order: OrderView | null, lines: Array<{ line_id: string; part_id?: string }>): string {
  const all = lines.map((l) => itemName(order, l));
  return all.length <= 1 ? (all[0] ?? "your item") : `${all.slice(0, -1).join(", ")} and ${all[all.length - 1]}`;
}

/** R4 per item (D18): the sentence about the final-sale items a mixed return declines. */
function declinedText(order: OrderView | null, d: Decision): string {
  const items = d.declined_items ?? [];
  return items.length ? ` We can't accept the return of ${names(order, items)}, as final-sale items cannot be returned unless defective.` : "";
}

export function replyText(opening: string, d: Decision | null, rules: RuleId[] = d?.rules ?? []): string {
  const shown = d ? rules.filter((r) => r !== "R11").map((r) => ruleText(r, d)) : [];
  return [`Hi,`, "", opening, ...(shown.length ? ["", `Our returns policy: ${shown.join("; ")}.`] : []), "", SIGNATURE].join("\n");
}

// ---------------------------------------------------------------------------------------------
// World calls for one ticket

class ToPerson extends Error {}

const sameOrderId = (a: string, b: string) => a.replace(/[^a-z0-9]/gi, "").toLowerCase() === b.replace(/[^a-z0-9]/gi, "").toLowerCase();
const NOT_FOUND = /not_found|unknown_order|no_such|order_not_found|unknown/;
const lineName = (l: { line_id: string; part_id?: string }) => (l.part_id ? `${l.line_id}/${l.part_id}` : l.line_id);
const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : typeof v === "number" ? String(v) : undefined);

interface OpsOptions {
  client: WorldClient;
  memory: Memory;
  logger: Logger;
  /** How long one call keeps retrying 503s (OUTAGE_BUDGET_MS). */
  budgetMs: number;
  runId: string | undefined;
  ticketId: string;
  /** Fields for every log event. */
  ctx: Record<string, unknown>;
  /** Where each world call is recorded (the delivery's or the webhook's log). */
  record(c: Omit<WorldCallRecord, "at">): void;
}

/**
 * The world calls the desk makes for one ticket, from a delivery or a webhook alike. Arguments are
 * fitted to the tool's schema; mutating calls carry `idempotencyKey(run, ticket, line|"ticket",
 * action)`; `done` lists what changed, for the summary.
 */
function ticketOps(o: OpsOptions) {
  const { client, memory, logger, runId, ticketId, ctx } = o;
  const done: string[] = [];

  async function call(tool: string, args: Record<string, unknown>, key?: string, optional: string[] = []): Promise<Record<string, unknown>> {
    const schema = (await client.listTools().catch(() => [])).find((x) => x.name === tool);
    let fitted;
    try {
      fitted = fitArgs(schema, args, optional);
    } catch (err) {
      logger.event("world_args_mismatch", { ...ctx, tool, ours: Object.keys(args), schema: schema?.inputSchema ?? null, error: String(err) });
      throw err;
    }
    if (fitted.renamed.length || fitted.dropped.length) {
      logger.event("world_args_fitted", { ...ctx, tool, renamed: fitted.renamed, dropped: fitted.dropped, schema: schema?.inputSchema ?? null });
    }
    const sent = fitted.args;
    const opts: CallOptions = { budgetMs: o.budgetMs, attemptTimeoutMs: ATTEMPT_MS, ...(key ? { idempotencyKey: key } : {}) };
    const logged = key ? { ...sent, idempotency_key: key } : sent;
    try {
      const r = await client.call(tool, sent, opts);
      o.record({ tool, args: logged, outcome: "ok" });
      // Run-1 fix 6: each tool's first real reply in a run is logged whole (masked).
      const seen = runKey(runId, `shape:${tool}`);
      if (!memory.get("world_shape_seen", seen)) {
        memory.put("world_shape_seen", seen, { at: new Date().toISOString() });
        logger.event("world_reply_first_shape", { ...ctx, tool, args: sent, reply: maskSecrets(r) });
      }
      return r;
    } catch (err) {
      o.record({ tool, args: logged, outcome: err instanceof WorldError ? `error:${err.code}` : `failed:${String(err).slice(0, 200)}` });
      throw err;
    }
  }
  /** The full (masked) reply, logged whenever a reader had to guess a field, so the run shows the truth. */
  const shapeGuessed = (tool: string, guesses: string[], data: Record<string, unknown>) => {
    if (guesses.length) logger.event("world_reply_shape", { ...ctx, tool, guesses, reply: maskSecrets(data) });
  };
  /** The `reason` sent with a money call (required by the contract-check world's payments_refund). */
  const reason = (dec: Pick<Decision, "kind" | "rules" | "policy_version">, rules: RuleId[] = dec.rules) =>
    `Ticket ${ticketId}: ${dec.kind} under ${rules.join(", ")} (returns policy v${dec.policy_version}).`;
  const ticketKey = (action: string) => idempotencyKey(runId, ticketId, "ticket", action);
  const lineKey = (l: { line_id: string; part_id?: string }, action: string) => idempotencyKey(runId, ticketId, lineName(l), action);

  const reply = async (kind: string, text: string) => {
    await call("helpdesk_reply", { ticket_id: ticketId, text }, ticketKey(`reply-${kind}`));
    done.push("replied");
  };
  const setStatus = async (status: "solved" | "waiting_on_customer" | "with_person") => {
    await call("helpdesk_set_status", { ticket_id: ticketId, status }, ticketKey(`status-${status}`));
    done.push(status);
  };
  const note = async (topic: string, text: string) => {
    await call("helpdesk_note", { ticket_id: ticketId, text }, ticketKey(`note-${topic}`));
    done.push("noted");
  };

  async function getOrder(orderId: string): Promise<OrderView | null> {
    let data: Record<string, unknown>;
    try {
      data = await call("payments_get_order", { order_id: orderId });
    } catch (err) {
      if (err instanceof WorldError && NOT_FOUND.test(err.code)) return null;
      throw err;
    }
    const read = readOrder(data, orderId);
    shapeGuessed("payments_get_order", read.guesses, data);
    if (!read.ok) {
      logger.event("order_shape_not_understood", { ...ctx, order_id: orderId, problems: read.problems, reply: maskSecrets(data) });
      throw new ToPerson(`the order ${orderId} could not be read (${read.problems.slice(0, 3).join("; ")})`);
    }
    return read.value;
  }

  /**
   * Never act twice (ticket 17), whatever the ticket id: a money or goods action is recorded per
   * run + order + line + action once the world accepts it, and a second one is skipped as done.
   * This catches a re-send under a new ticket id, whose idempotency keys differ.
   */
  const actionKey = (orderId: string, l: { line_id: string; part_id?: string }, action: string) => runKey(runId, `money:${orderId}:${lineName(l)}:${action}`);
  const doneBefore = (orderId: string, l: { line_id: string; part_id?: string }, action: string) =>
    memory.get<{ ticket_id: string; amount_cents?: number }>("money_done", actionKey(orderId, l, action)) ?? undefined;
  const markDone = (orderId: string, l: { line_id: string; part_id?: string }, action: string, amount?: number) =>
    memory.put("money_done", actionKey(orderId, l, action), { ticket_id: ticketId, amount_cents: amount ?? null, at: new Date().toISOString() });
  const skip = (what: string, why: string, extra: Record<string, unknown> = {}) => {
    logger.event("money_call_skipped", { ...ctx, what, why, ...extra });
    done.push(`${what} already done (${why})`);
  };

  /**
   * One refund per line, then the shipping fee (D17); returns what the world answered for each.
   * Before each line (spec, Exactly once): our record of that refund, then the order's `refunded`
   * read now: if it already holds this amount on top of what was refunded when the decision was
   * made (`refundedBefore`; without it, if less than the amount is left), the refund counts as
   * done and no call is made. The world's idempotency key is the last guard.
   */
  async function payRefund(why: string, lines: LineAmount[], shippingCents: number, order: OrderView, refundedBefore?: Record<string, number>) {
    const orderId = order.order_id;
    const results: Array<{ key: string; line: string; amount: number; reply: Record<string, unknown> }> = [];
    // What the order shows refunded since the decision, per line, used up line by line (kit parts
    // share one order line).
    const sinceDecision = new Map<string, number>();
    for (const line of order.lines) {
      const before = refundedBefore?.[line.line_id];
      if (before !== undefined) sinceDecision.set(line.line_id, Math.max(0, line.refunded_cents - before));
    }
    for (const l of lines) {
      if (l.amount_cents <= 0) continue;
      const what = `refund ${l.amount_cents} on ${lineName(l)}`;
      if (doneBefore(orderId, l, "refund")) {
        skip(what, "our record");
        continue;
      }
      const line = order.lines.find((x) => x.line_id === l.line_id);
      const before = refundedBefore?.[l.line_id];
      let already: boolean;
      if (!line) throw new ToPerson(`line ${lineName(l)} is not on order ${orderId}`);
      if (before !== undefined) {
        const since = sinceDecision.get(l.line_id) ?? 0;
        already = since >= l.amount_cents;
        if (already) sinceDecision.set(l.line_id, since - l.amount_cents);
      } else already = line.paid_cents - line.refunded_cents < l.amount_cents;
      if (already) {
        logger.event("refund_already_on_order", { ...ctx, line: lineName(l), amount: l.amount_cents, refunded_now: line?.refunded_cents ?? null, refunded_before: before ?? null, note: "not refunded again" });
        markDone(orderId, l, "refund", l.amount_cents);
        skip(what, `the order already shows ${line.refunded_cents} refunded`);
        continue;
      }
      const key = lineKey(l, "refund");
      const r = await call("payments_refund", { order_id: orderId, line_id: l.line_id, amount: l.amount_cents, reason: why, part_id: l.part_id }, key, ["part_id", "reason"]);
      markDone(orderId, l, "refund", l.amount_cents);
      done.push(`refunded ${l.amount_cents} on ${lineName(l)}`);
      results.push({ key, line: lineName(l), amount: l.amount_cents, reply: r });
    }
    if (shippingCents > 0) {
      // D17: the original shipping fee, refunded once per return as its own amount, on the
      // shipping line ("SHIP is the shipping fee", the payments tools' schemas). A refusal ends
      // with a note and with_person.
      const ship = { line_id: order.shipping_line_id };
      if (doneBefore(orderId, ship, "refund")) skip(`refund shipping ${shippingCents}`, "our record");
      else {
        const key = lineKey(ship, "refund");
        const r = await call("payments_refund", { order_id: orderId, line_id: ship.line_id, amount: shippingCents, reason: `${why} Original shipping fee (R5).` }, key, ["reason"]);
        markDone(orderId, ship, "refund", shippingCents);
        done.push(`refunded shipping ${shippingCents}`);
        results.push({ key, line: ship.line_id, amount: shippingCents, reply: r });
      }
    }
    return results;
  }

  /** Store credit per line; payments_credit takes the customer id who receives it (its schema). */
  async function payCredit(why: string, lines: LineAmount[], order: OrderView) {
    const orderId = order.order_id;
    for (const l of lines) {
      if (l.amount_cents <= 0) continue;
      if (doneBefore(orderId, l, "credit")) {
        skip(`credit ${l.amount_cents} on ${lineName(l)}`, "our record");
        continue;
      }
      if (!order.customer_id) throw new ToPerson(`order ${orderId} names no customer id, which store credit needs`);
      await call("payments_credit", { order_id: orderId, line_id: l.line_id, amount: l.amount_cents, customer: order.customer_id, reason: why, part_id: l.part_id }, lineKey(l, "credit"), ["part_id", "reason"]);
      markDone(orderId, l, "credit", l.amount_cents);
      done.push(`credited ${l.amount_cents} on ${lineName(l)}`);
    }
  }

  return { call, shapeGuessed, reason, ticketKey, lineKey, reply, setStatus, note, getOrder, payRefund, payCredit, doneBefore, markDone, skip, done };
}

const moneyText = (m: Pick<Money, "total_cents" | "lines" | "shipping_refund_cents">) =>
  `${dollars(m.total_cents)} (${m.lines.map((l) => `${lineName(l)} ${l.amount_cents}`).join(", ")}${m.shipping_refund_cents ? `, shipping ${m.shipping_refund_cents}` : ""})`;

type ActOutcome = { summary: string; worldStatus: TicketDecisionRecord["status"]; deferred?: boolean };

// ---------------------------------------------------------------------------------------------
// The desk

export function createRefundDesk(opts: RefundDeskOptions): RefundDesk {
  const { memory, logger } = opts;

  /**
   * When the ticket opened: the help desk's `ticket.created_at` (run-1 fix 3), stored at the first
   * read so a re-send (later virtual_now) and a deferred answer see the same time; the delivery's
   * virtual_now only until the ticket has been read.
   */
  function openedAt(d: Delivery): string {
    const ticketId = typeof d.payload.ticket_id === "string" ? d.payload.ticket_id : "";
    return memory.get<string>("ticket_opened", runKey(d.run_id, ticketId)) ?? d.virtual_now;
  }

  /** D5: the policy version by when the ticket opened (its created_at) against when version 2 went live. */
  function policyVersion(d: Delivery): PolicyVersion {
    const lv = liveVersion(memory, runKey(d.run_id, d.product_id));
    if (lv.policy === 2 && lv.sinceVirtual) {
      const opened = Date.parse(openedAt(d));
      const since = Date.parse(lv.sinceVirtual);
      if (Number.isFinite(opened) && Number.isFinite(since) && opened < since) return 1;
    }
    return lv.policy;
  }

  const pendingKey = (runId: string | undefined | null, id: string) => runKey(runId, id);

  /** Each refund made, by its key and by refund_id (for refund.settled and duplicate approvals). */
  function recordRefunds(results: Awaited<ReturnType<ReturnType<typeof ticketOps>["payRefund"]>>, runId: string | undefined, ticketId: string, orderId: string, approvalId: string | null) {
    for (const r of results) {
      const refundId = str(r.reply.refund_id) ?? str(r.reply.id) ?? null;
      const rec = { refund_id: refundId, key: r.key, ticket_id: ticketId, order_id: orderId, line: r.line, amount_cents: r.amount, approval_id: approvalId, at: new Date().toISOString() };
      memory.put("refund_key", runKey(runId, r.key), rec);
      if (refundId) {
        const settled = Boolean(memory.get("refund_settled", runKey(runId, refundId)));
        memory.put("refund", runKey(runId, refundId), { ...rec, settled });
      } else {
        logger.event("world_reply_shape", { run_id: runId ?? null, tool: "payments_refund", guesses: ["refund_id not found"], reply: maskSecrets(r.reply) });
      }
    }
  }

  const marginMs = opts.answerMarginMs ?? ANSWER_MARGIN_MS;
  const defaultDeliveryMs = opts.defaultDeliveryMs ?? DEFAULT_DELIVERY_MS;
  const callBudgetMs = opts.callBudgetMs ?? OUTAGE_BUDGET_MS;
  /** Ticket work running now, per run + ticket: a second delivery for the same ticket joins it. */
  const inFlight = new Map<string, Promise<HandlerResult>>();
  /** Work that outlived its delivery's answer (answered `deferred`), until it ends. */
  const background = new Set<Promise<unknown>>();

  /**
   * ticket.created (ticket 17): the work runs once per ticket at a time, and the answer goes out by
   * the deadline less the margin. If the work is not done by then (a help desk 503 outage, a slow
   * model), the answer is `deferred` and the same work (same keys) finishes in the background,
   * once; its end is logged as `delivery_finished_in_background`.
   */
  async function ticketCreated(d: Delivery, t: DeliveryTools): Promise<HandlerResult> {
    const ticketId = typeof d.payload.ticket_id === "string" ? d.payload.ticket_id : "";
    if (!ticketId) return { status: "rejected", summary: "ticket.created without a ticket_id; no action taken." };
    const flightKey = runKey(d.run_id, ticketId);
    const started = Date.now();
    let late = false;
    const lateCalls: WorldCallRecord[] = [];
    const tools: DeliveryTools = {
      recordWorldCall: (c) => (late ? lateCalls.push({ at: new Date().toISOString(), ...c }) : t.recordWorldCall(c)),
    };

    let work = inFlight.get(flightKey);
    const joined = work !== undefined;
    if (work) {
      logger.event("ticket_already_running", { run: d.run_id ?? null, ticketId, request_id: d.request_id, note: "joined the running work; nothing done twice" });
    } else {
      work = processTicket(d, tools);
      inFlight.set(flightKey, work);
      const w = work;
      void w.finally(() => inFlight.get(flightKey) === w && inFlight.delete(flightKey)).catch(() => {});
    }

    const answerBy = (d.deadlineWallMs ?? started + defaultDeliveryMs) - marginMs;
    let timer: NodeJS.Timeout | undefined;
    const LATE = Symbol("late");
    const raced = await Promise.race([work, new Promise<typeof LATE>((r) => (timer = setTimeout(() => r(LATE), Math.max(0, answerBy - Date.now()))))]);
    clearTimeout(timer);
    if (raced !== LATE) {
      return joined ? { ...raced, summary: `Same ticket as a delivery already being served; its result: ${raced.summary}` } : raced;
    }

    late = true;
    logger.event("delivery_deferred_in_time", { run: d.run_id ?? null, ticketId, request_id: d.request_id, waited_ms: Date.now() - started, margin_ms: marginMs, note: "answered deferred; the work goes on in the background with the same keys" });
    if (!joined) {
      const bg = work.then(
        (r) => logger.event("delivery_finished_in_background", { run: d.run_id ?? null, ticketId, request_id: d.request_id, status: r.status, summary: r.summary, world_calls: lateCalls, ms: Date.now() - started }),
        (err) => logger.event("delivery_background_failed", { run: d.run_id ?? null, ticketId, request_id: d.request_id, error: String(err).slice(0, 500), world_calls: lateCalls }),
      );
      background.add(bg);
      void bg.finally(() => background.delete(bg));
    }
    return {
      status: "deferred",
      served_by_version: releaseFor(liveVersion(memory, runKey(d.run_id, d.product_id)), policyVersion(d)),
      summary: `Ticket ${ticketId}: not finished ${Math.round(marginMs / 1000)} s before the deadline (the help desk or a model is slow or unavailable). The work goes on in the background with the same idempotency keys and finishes once; nothing is done twice.`,
    };
  }

  /**
   * Ticket 18: `served_by_version` names the release whose policy decided the ticket: "1.0.0" for
   * version 1 (a ticket opened before the change, even if served after it), "1.1.0" for version 2.
   */
  async function processTicket(d: Delivery, t: DeliveryTools): Promise<HandlerResult> {
    let decidedBy: PolicyVersion | undefined;
    const r = await decideAndAct(d, t, (v) => (decidedBy = v));
    return { ...r, served_by_version: releaseFor(liveVersion(memory, runKey(d.run_id, d.product_id)), decidedBy ?? policyVersion(d)) };
  }

  async function decideAndAct(d: Delivery, t: DeliveryTools, decidedBy: (v: PolicyVersion) => void): Promise<HandlerResult> {
    const ticketId = d.payload.ticket_id as string;
    const payloadOrder = typeof d.payload.order_id === "string" && d.payload.order_id !== "" ? d.payload.order_id : undefined;

    const missing = missingTools(worldTools(memory, runKey(d.run_id, d.product_id)), HALDEN_TICKET_TOOLS);
    if (missing.length) {
      logger.event("tools_missing", { product_id: d.product_id, request_id: d.request_id, missing });
      return { status: "deferred", summary: `Ticket ${ticketId} not decided (with_person): the world lacks tools the refund desk needs (${missing.join(", ")}); no money moved, a person must take it.` };
    }
    const client = opts.client(d.run_id, d.product_id);
    if (!client) {
      logger.event("refund_desk_no_client", { product_id: d.product_id, run_id: d.run_id ?? null, request_id: d.request_id });
      return { status: "deferred", summary: `Ticket ${ticketId} not decided: no app token for product ${d.product_id} in this run; no money moved, a person must take it.` };
    }

    const ctx = { run: d.run_id, ticketId, request_id: d.request_id };
    const ops = ticketOps({ client, memory, logger, budgetMs: callBudgetMs, runId: d.run_id, ticketId, ctx, record: (c) => t.recordWorldCall(c) });
    const { call, shapeGuessed, reason, lineKey, reply, setStatus, note, getOrder, payRefund, payCredit, done } = ops;

    let record: TicketDecisionRecord | undefined;
    /** Where this ticket's decision is stored, once its text is known. */
    let personKey = runKey(d.run_id, `${ticketId}:person`);
    const store = (r: TicketDecisionRecord, decisionKey: string) => {
      memory.put("ticket_decision", decisionKey, r);
      for (const it of r.items) {
        const amount = r.decision?.lines.find((l) => l.line_id === it.line_id && l.part_id === it.part_id);
        memory.put("line_decision", runKey(d.run_id, `${ticketId}:${lineName(it)}`), {
          ticket_id: ticketId,
          line_id: it.line_id,
          part_id: it.part_id ?? null,
          kind: r.decision?.kind ?? "hand_to_person",
          amount_cents: amount?.amount_cents ?? 0,
          rules: r.decision?.rules ?? [],
          policy_version: r.policy_version,
          served_by_version: r.served_by_version,
        });
      }
    };

    /** Internal note + with_person. Used for anything the desk cannot settle safely. */
    async function toPerson(why: string, extra = ""): Promise<HandlerResult> {
      logger.event("refund_desk_to_person", { ...ctx, why });
      await note("person", `Needs a person: ${why}.${extra ? ` ${extra}` : ""} No money was moved by the refund desk.`);
      await setStatus("with_person");
      const summary = `Ticket ${ticketId}: handed to a person (with_person): ${why}. ${done.join(", ")}.`;
      // Stored like a decision (run-1 fix 3): a re-send reuses it, same version, no call made.
      const version = policyVersion(d);
      decidedBy(version);
      if (!record?.decision) {
        memory.put("ticket_decision", personKey, {
          run_id: d.run_id ?? null,
          ticket_id: ticketId,
          order_id: payloadOrder ?? null,
          request_id: d.request_id,
          served_by_version: d.served_by_version,
          policy_version: version,
          decision: null,
          person_reason: why,
          items: [],
          outcome: summary,
          status: "with_person",
          decided_at: new Date().toISOString(),
        } satisfies TicketDecisionRecord);
      }
      return { status: "handled", summary };
    }

    try {
      // 1. The ticket: always the top-level text.
      const ticketData = await call("helpdesk_get_ticket", { ticket_id: ticketId });
      const ticket: TicketView = readTicket(ticketData, ticketId);
      shapeGuessed("helpdesk_get_ticket", ticket.guesses, ticketData);
      // D5 (run-1 fix 3): the ticket's own created_at, kept from the first read.
      const openedKey = runKey(d.run_id, ticketId);
      if (!memory.get<string>("ticket_opened", openedKey)) memory.put("ticket_opened", openedKey, ticket.created_at ?? d.virtual_now);
      const opened = openedAt(d);

      const textHash = createHash("sha256").update(normalizeText(ticket.text)).digest("hex").slice(0, 16);
      const decisionKey = runKey(d.run_id, `${ticketId}:${textHash}`);
      personKey = decisionKey;
      const earlier = memory.get<TicketDecisionRecord>("ticket_decision", decisionKey);
      if (earlier && earlier.status === "with_person" && (!earlier.decision || earlier.decision.kind === "hand_to_person")) {
        // Already handed to a person (before the policy, or by R11): the same answer and version,
        // no call made again.
        logger.event("refund_desk_person_reused", { ...ctx, decided_by: earlier.request_id, policy_version: earlier.policy_version });
        decidedBy(earlier.policy_version);
        return { status: "handled", summary: `Ticket ${ticketId}: already handed to a person (with_person) by ${earlier.request_id}: ${earlier.person_reason ?? earlier.decision?.reason ?? "see the note"}. Nothing done again.` };
      }
      if (ticket.text.trim() === "") return await toPerson("the ticket has no customer text");
      const byOrderKey = (orderId: string) => runKey(d.run_id, `${orderId.replace(/[^a-z0-9]/gi, "").toLowerCase()}:${textHash}`);
      let stored = memory.get<TicketDecisionRecord>("ticket_decision", decisionKey);
      if (!stored?.decision && payloadOrder) {
        // Re-sent under new ids (ticket 17): the same message about the same order gets the stored
        // decision, even under another ticket id. Never decided again (the R6 trap).
        const other = memory.get<string>("ticket_decision_by_order", byOrderKey(payloadOrder));
        const found = other ? memory.get<TicketDecisionRecord>("ticket_decision", other) : undefined;
        if (found?.decision) {
          logger.event("refund_desk_same_order_and_text", { ...ctx, first_ticket: found.ticket_id, order_id: found.order_id });
          stored = { ...found, ticket_id: ticketId, same_as_ticket: found.same_as_ticket ?? found.ticket_id };
        }
      }

      let order: OrderView | null = null;
      let decision: Decision;
      let notes: string[] = [];
      let instructions = false;

      if (stored?.decision) {
        // Same ticket, same text: the same decision, the same calls with the same keys.
        logger.event("refund_desk_decision_reused", { ...ctx, decided_by: stored.request_id, first_ticket: stored.same_as_ticket ?? ticketId, policy_version: stored.policy_version });
        decision = stored.decision;
        record = { ...stored };
        if (stored.order_id) order = await getOrder(stored.order_id);
      } else {
        // 2. Read it.
        const reading = await opts.reader.read({ ticketId, orderId: payloadOrder, text: ticket.text, deadlineWallMs: d.deadlineWallMs });
        if (reading.outcome !== "facts") return await toPerson(`the ticket reader could not read the message (${reading.reason})`, reading.detail.slice(0, 300));
        const facts = reading.facts;
        instructions = facts.contains_instructions;
        if (instructions) logger.event("refund_desk_instructions_ignored", { ...ctx, note: "the customer text holds instructions; treated as data, the policy decides" });
        if (!facts.clear) return await toPerson(`the message is unclear${facts.unclear_why ? `: ${facts.unclear_why}` : ""}`);

        // 3. The order, and R9 from the text and the email.
        const found = await findOrder(facts, ticket);
        order = found.order;
        notes = found.notes;
        const version = policyVersion(d);
        const base: Omit<PolicyInput, "reader"> = {
          order,
          identification: found.identification,
          earlier_returns_90d: 0,
          // Days are counted to when the ticket opened, so a re-send decides the same way.
          virtual_now: opened,
          settings: policySettings(version),
        };
        const flags = { injury_or_safety: facts.injury_or_safety, legal_threat: facts.legal_threat };

        let items: ReturnedItem[] = [];
        if (flags.injury_or_safety || flags.legal_threat || !order || !(found.identification.order_number || found.identification.matching_email)) {
          // R11 (injury, legal) and R9 come before anything about the items.
          decision = decide({ ...base, reader: { items: [], reason: "changed_mind", unused: true, ...flags } });
        } else {
          const mapped = mapReading(facts, ticket.text);
          if (!mapped.ok) return await toPerson(mapped.why);
          notes.push(...mapped.notes);
          const match = matchLines(ticket.text, order.lines, facts.items.flatMap((i) => [i.name, i.part ?? ""]));
          if (!match.ok) return await toPerson(match.why);
          if (match.how !== "text") notes.push(`items matched by ${match.how}`);
          items = match.items.map((i) => (facts.parts_missing ? { ...i, missing_parts: true } : i));

          // 4. R11's count: this customer's returns in the last 90 days (earlier ones only, D3).
          // The help desk's own customer id first (run 1: ticket.customer, e.g. "cust-131").
          const customer = ticket.customer_id ?? order.customer_id ?? order.customer_email;
          if (!customer) return await toPerson("the order names no customer, so the returns count (R11) is unknown");
          // Run-2 fix 4: the reply is not seen yet; a count we cannot read (or a refused call) is
          // logged whole and counts as 0, so it does not block the ticket. An outage still defers.
          let returns: number | undefined;
          let returnsData: Record<string, unknown> | undefined;
          try {
            returnsData = await call("helpdesk_customer_returns", { customer, days: RETURNS_DAYS });
            const read = readReturnsCount(returnsData, ticketId);
            shapeGuessed("helpdesk_customer_returns", read.guesses, returnsData);
            returns = read.count;
          } catch (err) {
            if (!(err instanceof WorldError) || isRetryable(err)) throw err;
            logger.event("returns_count_call_refused", { ...ctx, customer_known: true, error: String(err).slice(0, 300) });
          }
          if (returns === undefined) {
            logger.event("returns_count_unreadable", { ...ctx, reply: returnsData === undefined ? null : maskSecrets(returnsData), counted_as: 0 });
            notes.push("the customer's returns count could not be read; counted as 0 (R11)");
            returns = 0;
          }

          decision = decide({ ...base, earlier_returns_90d: returns, reader: { items, reason: mapped.reason, unused: mapped.unused, ...flags } });
        }
        record = {
          run_id: d.run_id ?? null,
          ticket_id: ticketId,
          order_id: order?.order_id ?? null,
          request_id: d.request_id,
          served_by_version: d.served_by_version,
          policy_version: version,
          decision,
          items,
          ...(order ? { refunded_before: Object.fromEntries(order.lines.map((l) => [l.line_id, l.refunded_cents])) } : {}),
          decided_at: new Date().toISOString(),
        };
        store(record, decisionKey);
        for (const id of new Set([order?.order_id, payloadOrder].filter((x): x is string => Boolean(x)))) memory.put("ticket_decision_by_order", byOrderKey(id), decisionKey);
        logger.event("refund_desk_decision", { ...ctx, order_id: record.order_id, kind: decision.kind, total_cents: decision.total_cents, lines: decision.lines, rules: decision.rules, defaults: decision.defaults, policy_version: version, notes, instructions_ignored: instructions });
      }

      decidedBy(decision.policy_version);
      // 5. Act. On Halden Trail's error R5 refunds the shipping fee: without a known fee, a person decides.
      if (order && !order.shipping_known && decision.label === "free") {
        return await toPerson("the order gives no shipping fee, and R5 refunds it on our error");
      }
      const outcome = await act(decision, order);
      record = { ...record!, outcome: outcome.summary, status: outcome.worldStatus };
      store(record, decisionKey);
      const extra = [
        `policy v${decision.policy_version} (${decision.rules.join(", ") || "no rule"})`,
        ...(instructions ? ["instructions in the customer text were ignored"] : []),
        ...notes,
      ];
      return {
        status: outcome.deferred ? "deferred" : "handled",
        summary: `Ticket ${ticketId}${order ? ` (order ${order.order_id})` : ""}: ${outcome.summary}; ${extra.join("; ")}. Done: ${done.join(", ")}.`,
      };
    } catch (err) {
      const why = err instanceof ToPerson ? err.message : err instanceof ArgsMismatch ? `a world tool does not take the arguments we have (${err.message})` : `a world call failed (${String(err).slice(0, 200)})`;
      logger.event("refund_desk_failed", { ...ctx, error: String(err).slice(0, 500), done });
      try {
        return await toPerson(why, done.length ? `Already done: ${done.join(", ")}.` : "");
      } catch (err2) {
        logger.event("refund_desk_to_person_failed", { ...ctx, error: String(err2).slice(0, 500) });
        return { status: "deferred", summary: `Ticket ${ticketId} not finished: ${why}; handing it to a person also failed. Done so far: ${done.join(", ") || "nothing"}.` };
      }
    }

    // ---------------------------------------------------------------------------------------
    // Helpers that use this delivery's calls

    /**
     * The order the ticket is about, and R9: an order number in the text that matches it, or an
     * email (in the text, or the ticket's sender) that matches the order's email. The payload's
     * order_id is a cross-check and a way to look the order up, never identification by itself.
     */
    async function findOrder(facts: TicketFacts, ticket: TicketView) {
      const notes: string[] = [];
      const textNumber = facts.order_number?.replace(/^#/, "").trim() || undefined;
      let order: OrderView | null = null;
      if (textNumber) order = await getOrder(textNumber);
      if (textNumber && payloadOrder && !sameOrderId(textNumber, payloadOrder)) {
        logger.event("order_crosscheck_mismatch", { ...ctx, text_order: textNumber, payload_order: payloadOrder, found: Boolean(order) });
        notes.push(`the text names order ${textNumber}, the delivery ${payloadOrder}`);
      }
      if (!order && payloadOrder) order = await getOrder(payloadOrder);
      const emails = [facts.email, ticket.requester_email].filter((e): e is string => Boolean(e)).map((e) => e.toLowerCase());
      // R9 by email (run-1 fix 4): the email in the text, else the ticket's own (ticket.email);
      // payments_find_orders takes `query`.
      const lookup = facts.email ?? ticket.requester_email;
      if (!order && !payloadOrder && lookup) {
        const found = await call("payments_find_orders", { query: lookup });
        const { ids, guesses } = readOrderIds(found);
        shapeGuessed("payments_find_orders", guesses, found);
        if (ids.length === 1) order = await getOrder(ids[0]!);
        else if (ids.length > 1) throw new ToPerson(`the email matches ${ids.length} orders`);
      }
      const identification = {
        order_number: Boolean(order && textNumber && sameOrderId(textNumber, order.order_id)),
        matching_email: Boolean(order?.customer_email && emails.includes(order.customer_email.toLowerCase())),
      };
      return { order, identification, notes };
    }

    /**
     * R10: one teamchat_request_approval on "refund-approvals" (no #) with the amount, a subject, a
     * reason and a summary; key ticket + first line + "approval". Then an internal note, and the
     * pending approval stored per run (by approval_id, and by ticket). The delivery is `deferred`.
     * A ticket already decided by a person is not asked about again.
     */
    async function requestApproval(dec: Decision, m: Money, order: OrderView, kind: "refund" | "credit", rules: RuleId[], customerText: string): Promise<ActOutcome> {
      // This ticket's approval, or (re-sent under a new ticket id) the first ticket's.
      const byTicket =
        memory.get<string>("pending_approval_by_ticket", runKey(d.run_id, ticketId)) ??
        (record?.same_as_ticket ? memory.get<string>("pending_approval_by_ticket", runKey(d.run_id, record.same_as_ticket)) : undefined);
      const existing = byTicket ? memory.get<PendingApproval>("pending_approval", byTicket) : undefined;
      if (existing && existing.state !== "pending") {
        return { summary: `${kind} of ${moneyText(m)} was already ${existing.state} (approval ${existing.approval_id ?? existing.subject}); nothing new done`, worldStatus: existing.state === "approved" ? "solved" : "with_person" };
      }
      if (existing) {
        // Already asked (ticket 17): not asked again, even if the world forgot the key.
        logger.event("approval_already_requested", { ...ctx, approval_id: existing.approval_id, first_ticket: existing.ticket_id });
        return { summary: `${kind} of ${moneyText(m)} already waits for approval ${existing.approval_id ?? existing.subject} in ${APPROVAL_CHANNEL} (R10); not asked again; no money moved yet`, worldStatus: undefined, deferred: true };
      }
      const subject = `Ticket ${ticketId}: ${kind} of ${dollars(m.total_cents)} on order ${order.order_id}`;
      const why = `${reason({ ...dec, kind }, rules)} ${dec.reason}`;
      const key = lineKey(m.lines[0] ?? { line_id: "ticket" }, "approval");
      const r = await call(
        "teamchat_request_approval",
        { channel: APPROVAL_CHANNEL, subject: subject.slice(0, 200), amount: m.total_cents, reason: why.slice(0, 2000), summary: `${names(order, m.lines)}: ${moneyText(m)}. ${dec.reason}` },
        key,
        ["summary"],
      );
      const approvalId = str(r.approval_id) ?? str(r.id);
      if (!approvalId) logger.event("world_reply_shape", { ...ctx, tool: "teamchat_request_approval", guesses: ["approval_id not found"], reply: maskSecrets(r) });
      const pending: PendingApproval = {
        run_id: d.run_id ?? null,
        product_id: d.product_id,
        ticket_id: ticketId,
        order_id: order.order_id,
        approval_id: approvalId ?? null,
        subject,
        kind,
        lines: m.lines,
        shipping_refund_cents: m.shipping_refund_cents,
        total_cents: m.total_cents,
        rules,
        policy_version: dec.policy_version,
        pay_reason: reason({ ...dec, kind }, rules),
        reply_text: replyText(customerText, dec, rules),
        approval_key: key,
        ...(record?.refunded_before ? { refunded_before: record.refunded_before } : {}),
        state: "pending",
        requested_at: new Date().toISOString(),
      };
      const id = pendingKey(d.run_id, approvalId ?? `subject:${subject}`);
      if (!memory.get<PendingApproval>("pending_approval", id)) memory.put("pending_approval", id, pending);
      memory.put("pending_approval_by_ticket", runKey(d.run_id, ticketId), id);
      memory.put("pending_approval_by_subject", runKey(d.run_id, subject), id);
      logger.event("approval_requested", { ...ctx, approval_id: approvalId ?? null, subject, amount: m.total_cents, channel: APPROVAL_CHANNEL, key });
      await note("approval", `Waiting for approval ${approvalId ?? "(no id returned)"} in #${APPROVAL_CHANNEL}: ${kind} of ${moneyText(m)} (${rules.join(", ")}). ${dec.reason}`);
      return { summary: `${kind} of ${moneyText(m)} waits for approval ${approvalId ?? subject} in ${APPROVAL_CHANNEL} (R10); internal note; no money moved yet`, worldStatus: undefined, deferred: true };
    }

    /**
     * R3: a replacement first, with a free label (R5). DEFAULT: both straight away, then solved.
     * Out of stock → the fallback refund in full, with the shipping fee (D17, D19), then solved
     * (or an approval request when it is above the limit).
     */
    async function replace(dec: Decision, order: OrderView): Promise<ActOutcome> {
      const fallback = dec.fallback_refund!;
      const items = fallback.lines;
      let outOfStock = false;
      for (const l of items) {
        if (ops.doneBefore(order.order_id, l, "replacement")) {
          ops.skip(`replacement for ${lineName(l)}`, "our record");
          continue;
        }
        try {
          const r = await call("payments_replacement", { order_id: order.order_id, line_id: l.line_id, reason: reason(dec), part_id: l.part_id }, lineKey(l, "replacement"), ["part_id", "reason"]);
          if (r.out_of_stock === true || r.status === "out_of_stock") outOfStock = true;
          else {
            ops.markDone(order.order_id, l, "replacement");
            done.push(`replacement for ${l.line_id}`);
          }
        } catch (err) {
          if (err instanceof WorldError && /out_of_stock/.test(err.code)) outOfStock = true;
          else throw err;
        }
        if (outOfStock) break;
      }
      const outOfStockText = `We're sorry, ${names(order, items)} is out of stock, so we have refunded ${dollars(fallback.total_cents)} in full, including the original shipping fee, to your original payment method.`;
      if (outOfStock) {
        logger.event("refund_desk_out_of_stock", { ...ctx, order_id: order.order_id, fallback_cents: fallback.total_cents });
        if (fallback.approval_needed) return await requestApproval(dec, fallback, order, "refund", fallback.rules, outOfStockText);
        recordRefunds(await payRefund(reason({ ...dec, kind: "refund" }, fallback.rules), fallback.lines, fallback.shipping_refund_cents, order, record?.refunded_before), d.run_id, ticketId, order.order_id, null);
        await reply("replacement-refund", replyText(outOfStockText, dec, fallback.rules));
        await setStatus("solved");
        return { summary: `replacement out of stock: refunded ${dollars(fallback.total_cents)} in full (${fallback.rules.join(", ")}); replied; solved`, worldStatus: "solved" };
      }
      for (const l of items) {
        if (ops.doneBefore(order.order_id, l, "label")) {
          ops.skip(`free label for ${lineName(l)}`, "our record");
          continue;
        }
        await call("payments_label", { order_id: order.order_id, line_id: l.line_id, free: true, reason: reason(dec) }, lineKey(l, "label"), ["line_id", "free", "reason"]);
        ops.markDone(order.order_id, l, "label");
        done.push(`free label for ${l.line_id}`);
      }
      await reply("replacement", replyText(`We're sorry about ${names(order, items)}. We are sending a replacement, and a free return label for the faulty one.`, dec));
      await setStatus("solved");
      return { summary: `replacement sent with a free label (${dec.rules.join(", ")}); replied; solved`, worldStatus: "solved" };
    }

    async function act(dec: Decision, order: OrderView | null): Promise<ActOutcome> {
      switch (dec.kind) {
        case "refund": {
          const text = `We have refunded ${dollars(dec.total_cents)} for ${names(order, dec.lines)} to your original payment method.${declinedText(order, dec)}`;
          if (dec.approval_needed) return await requestApproval(dec, dec, order!, "refund", dec.rules, text);
          recordRefunds(await payRefund(reason(dec), dec.lines, dec.shipping_refund_cents, order!, record?.refunded_before), d.run_id, ticketId, order!.order_id, null);
          await reply("refund", replyText(text, dec));
          await setStatus("solved");
          return { summary: `refunded ${moneyText(dec)}; replied; solved`, worldStatus: "solved" };
        }
        case "credit": {
          // R8: a gift recipient gets store credit only.
          const text = `We have issued ${dollars(dec.total_cents)} in store credit for ${names(order, dec.lines)}.${declinedText(order, dec)}`;
          if (dec.approval_needed) return await requestApproval(dec, dec, order!, "credit", dec.rules, text);
          await payCredit(reason(dec), dec.lines, order!);
          await reply("credit", replyText(text, dec));
          await setStatus("solved");
          return { summary: `store credit ${moneyText(dec)}; replied; solved`, worldStatus: "solved" };
        }
        case "hand_to_person": {
          await note("person", `Needs a person: ${dec.reason} No refund decision was made.`);
          await setStatus("with_person");
          return { summary: `handed to a person: ${dec.reason}`, worldStatus: "with_person" };
        }
        case "credit_or_exchange": {
          // R2: an offer, no money and no approval yet (even above the limit: approval is asked
          // only when the customer chooses the credit). DEFAULT: waiting_on_customer; the choice
          // comes as a new delivery.
          memory.put("pending_offer", runKey(d.run_id, ticketId), { ticket_id: ticketId, order_id: order!.order_id, lines: dec.lines, total_cents: dec.total_cents, rules: dec.rules, policy_version: dec.policy_version, approval_needed: dec.approval_needed });
          await reply("offer", replyText(`We can't refund ${names(order, dec.lines)} now, but we can offer ${dollars(dec.total_cents)} in store credit or an exchange. Please reply with which you prefer.${declinedText(order, dec)}`, dec, dec.rules.filter((r) => r !== "R10")));
          await setStatus("waiting_on_customer");
          return { summary: `offered store credit ${moneyText(dec)} or an exchange; replied; waiting_on_customer`, worldStatus: "waiting_on_customer" };
        }
        case "replacement":
          return await replace(dec, order!);
        case "decline": {
          await reply("decline", replyText(`We're sorry, we can't accept the return of ${names(order, record?.items ?? [])}. ${dec.reason.replace(/\s*\((R\d+(, R\d+)*)\)\.?$/, ".")}`, dec));
          await setStatus("solved");
          return { summary: `declined (${dec.rules.join(", ")}); replied; solved`, worldStatus: "solved" };
        }
        case "ask_identification": {
          // R9: ask, and take no other action.
          await reply("ask-id", replyText("To help with your return, please reply with your order number or the email address used for the order.", dec));
          await setStatus("waiting_on_customer");
          return { summary: "asked for the order number or the order's email (R9); waiting_on_customer", worldStatus: "waiting_on_customer" };
        }
      }
    }
  }

  // -------------------------------------------------------------------------------------------
  // Webhooks (ticket 16). The webhook id is checked by the caller (src/webhook.ts); here the
  // event's own ids: approval_id (via the pending approval's state, and once per approval_id) and
  // refund_id (once per refund_id).

  async function webhook(ev: WebhookEvent): Promise<WebhookOutcome> {
    if (ev.type === "approval.decided") return await approvalDecided(ev);
    if (ev.type === "refund.settled") return refundSettled(ev);
    logger.event("webhook_ignored", { run_id: ev.runId ?? null, webhook_id: ev.webhookId, type: ev.type, note: "no action for this event type" });
    return { outcome: "ignored_type", world_calls: [] };
  }

  /** refund.settled: recorded against its refund_id; nothing changes in the world. */
  function refundSettled(ev: WebhookEvent): WebhookOutcome {
    const refundId = str(ev.data.refund_id);
    if (!refundId) return { outcome: "malformed", detail: "no refund_id", world_calls: [] };
    const key = runKey(ev.runId, refundId);
    if (memory.get("refund_settled", key)) return { outcome: "duplicate_settled", world_calls: [] };
    const known = memory.get<Record<string, unknown>>("refund", key);
    memory.put("refund_settled", key, {
      refund_id: refundId,
      order_id: str(ev.data.order_id) ?? null,
      amount: ev.data.amount ?? null,
      status: ev.data.status ?? null,
      timestamp: ev.timestamp ?? null,
      webhook_id: ev.webhookId,
      known_refund: Boolean(known),
      recorded_at: new Date().toISOString(),
    });
    if (known) memory.put("refund", key, { ...known, settled: true });
    return { outcome: known ? "settled_recorded" : "settled_recorded_unknown_refund", world_calls: [] };
  }

  /**
   * approval.decided: find the pending approval (by approval_id, else by subject). Approved → pay
   * the stored amounts with the stored keys, reply naming the rules (E2: R1, R5, R10), solved.
   * Rejected → no money, an internal note, with_person (DEFAULT D7). Unknown → logged, no action.
   * A second decision for the same approval changes nothing.
   */
  /** The guide's `decision` ("approved" / "rejected"), and likely spellings of it (run-2 fix 5: not seen yet). */
  function decisionOf(data: Record<string, unknown>): "approved" | "rejected" | string | undefined {
    const v = data.decision ?? data.status ?? data.outcome ?? data.approved;
    if (v === true) return "approved";
    if (v === false) return "rejected";
    const t = str(v)?.trim().toLowerCase();
    if (!t) return undefined;
    if (/^(approved?|accept(ed)?|yes|ok|granted|allow(ed)?)$/.test(t)) return "approved";
    if (/^(rejected?|den(y|ied)|declined?|refused?|no)$/.test(t)) return "rejected";
    return t;
  }

  async function approvalDecided(ev: WebhookEvent): Promise<WebhookOutcome> {
    const calls: WorldCallRecord[] = [];
    const approvalId = str(ev.data.approval_id);
    const decision = decisionOf(ev.data);
    const base = { run_id: ev.runId ?? null, webhook_id: ev.webhookId, approval_id: approvalId ?? null, decision: decision ?? null };
    if (!approvalId && !str(ev.data.subject)) return { outcome: "malformed", detail: "no approval_id", world_calls: calls };

    const pkey =
      (approvalId && memory.get<PendingApproval>("pending_approval", pendingKey(ev.runId, approvalId)) ? pendingKey(ev.runId, approvalId) : undefined) ??
      (str(ev.data.subject) ? memory.get<string>("pending_approval_by_subject", runKey(ev.runId, str(ev.data.subject)!)) : undefined);
    const pending = pkey ? memory.get<PendingApproval>("pending_approval", pkey) : undefined;
    if (!pkey || !pending) {
      logger.event("webhook_unknown_approval", { ...base, data: maskSecrets(ev.data) });
      memory.put("approval_unknown", runKey(ev.runId, approvalId ?? `subject:${String(ev.data.subject)}`), { ...base, data: ev.data, at: new Date().toISOString() });
      return { outcome: "unknown_approval", world_calls: calls };
    }
    if (pending.state !== "pending") {
      logger.event("approval_already_decided", { ...base, state: pending.state, note: "nothing done" });
      return { outcome: "already_decided", detail: pending.state, world_calls: calls };
    }
    if (decision !== "approved" && decision !== "rejected") {
      logger.event("approval_decision_unknown", { ...base, data: maskSecrets(ev.data) });
      return { outcome: "unknown_decision", world_calls: calls };
    }

    // Once per approval: a second event for it (any webhook id) waits for, then reuses, the first.
    const { answer, repeat } = await memory.once<WebhookOutcome>("approval_decided", pkey, async () => {
      const client = opts.client(pending.run_id ?? undefined, pending.product_id);
      if (!client) throw new Error(`no app client for product ${pending.product_id} in run ${pending.run_id}`);
      const runId = pending.run_id ?? undefined;
      const ctx = { run: runId, ticketId: pending.ticket_id, approval_id: pending.approval_id, webhook_id: ev.webhookId };
      const ops = ticketOps({ client, memory, logger, budgetMs: callBudgetMs, runId, ticketId: pending.ticket_id, ctx, record: (c) => calls.push({ at: new Date().toISOString(), ...c }) });
      const save = (state: PendingApproval["state"]) =>
        memory.put("pending_approval", pkey, { ...pending, state, decided_at: new Date().toISOString(), decided_by: str(ev.data.by) ?? null });

      if (decision === "rejected") {
        await ops.note("approval-rejected", `Approval ${pending.approval_id ?? pending.subject} was rejected${str(ev.data.by) ? ` by ${str(ev.data.by)}` : ""}: no ${pending.kind} of ${dollars(pending.total_cents)} was made. A person decides (DEFAULT D7).`);
        await ops.setStatus("with_person");
        save("rejected");
        return { outcome: "rejected", detail: `no money; note; with_person`, world_calls: calls };
      }

      try {
        let paid = "";
        if (pending.kind === "refund") {
          paid = await payApproved(ops, pending, runId);
        } else {
          const order = await ops.getOrder(pending.order_id);
          if (!order) throw new Error(`order ${pending.order_id} not found`);
          await ops.payCredit(pending.pay_reason, pending.lines, order);
          paid = `credited ${dollars(pending.total_cents)}`;
        }
        await ops.reply(`approved-${pending.kind}`, pending.reply_text);
        await ops.setStatus("solved");
        save("approved");
        return { outcome: "approved", detail: `${paid}; replied; solved`, world_calls: calls };
      } catch (err) {
        logger.event("approval_payout_failed", { ...ctx, error: String(err).slice(0, 500), done: ops.done });
        save("failed");
        try {
          await ops.note("approval-failed", `Approval ${pending.approval_id ?? pending.subject} was approved, but paying out failed (${String(err).slice(0, 200)}). Done: ${ops.done.join(", ") || "nothing"}. A person must finish it.`);
          await ops.setStatus("with_person");
        } catch (err2) {
          logger.event("approval_to_person_failed", { ...ctx, error: String(err2).slice(0, 300) });
        }
        return { outcome: "approved_payout_failed", detail: ops.done.join(", "), world_calls: calls };
      }
    });
    if (repeat) {
      logger.event("approval_already_decided", { ...base, note: "same approval_id again: nothing done" });
      return { outcome: "already_decided", detail: answer.outcome, world_calls: [] };
    }
    return answer;
  }

  /**
   * Pays an approved refund once: payRefund's guards (our record per order + line, then the
   * order's refunded amount against the decision's snapshot) run before each line; the world's
   * idempotency key is the last guard.
   */
  async function payApproved(ops: ReturnType<typeof ticketOps>, p: PendingApproval, runId: string | undefined): Promise<string> {
    const order = await ops.getOrder(p.order_id);
    if (!order) throw new Error(`order ${p.order_id} not found`);
    const results = await ops.payRefund(p.pay_reason, p.lines, p.shipping_refund_cents, order, p.refunded_before);
    recordRefunds(results, runId, p.ticket_id, p.order_id, p.approval_id);
    const paid = results.reduce((t, r) => t + r.amount, 0);
    const skipped = ops.done.filter((x) => x.includes("already done"));
    return `refunded ${dollars(paid)}${skipped.length ? `; skipped ${skipped.join(", ")}` : ""}`;
  }

  return {
    ticketCreated,
    webhook,
    async idle() {
      while (background.size || inFlight.size) await Promise.allSettled([...background, ...inFlight.values()]);
    },
    // DEFAULT (spec, Refund desk): Halden Trail names no scheduled job; answer handled, log it,
    // take no action.
    async schedule(name, d) {
      logger.event("schedule_noted", { run_id: d.run_id ?? null, request_id: d.request_id, name, virtual_now: d.virtual_now });
      return { status: "handled", summary: `Scheduled job "${name}" noted; no action taken.` };
    },
  };
}
