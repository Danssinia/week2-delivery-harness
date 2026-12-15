/**
 * The returns policy (spec Modules 7; ADR 0001): pure code, no network, no clock, no model.
 * Every amount is whole US cents. Days are counted from `virtual_now`: "The day of delivery is
 * day 0, so day 30 is inside a 30-day window and day 31 is outside."
 *
 * Every decision lists the rules it rests on (Rosa: "Every decision should say which part of the
 * policy it rests on") and the DEFAULTs it relied on.
 *
 * DEFAULTs (not stated in the brief; our own choices, listed in POLICY_DEFAULTS below):
 *   D1  round to the nearest cent, half up (E9: $51.428… → $51.43).
 *   D9  a day number compares calendar dates: the date written in `virtual_now` (its own offset)
 *       against the delivery date. Times of day do not count.
 *   D14 one ticket is one return: the $8 label fee is taken once, from the first returned line,
 *       and never makes a line negative.
 *   D15 an item that is not unused and not defective gets no return (R1 and R2 cover only
 *       "Unused items"): decline.
 *   D16 R10 compares the whole return's total (items plus any shipping refunded) with the limit.
 *   D17 on a Halden Trail error (R5) the original shipping fee is refunded once per return, as
 *       its own amount, next to the items.
 *   D18 a return that mixes final-sale and other lines (not defective) goes to a person.
 */

export type RuleId = "R1" | "R2" | "R3" | "R4" | "R5" | "R6" | "R7" | "R8" | "R9" | "R10" | "R11" | "R12";
export type PolicyVersion = 1 | 2;

export interface PolicySettings {
  version: PolicyVersion;
  /** R1: the last day of the full-refund window ("day 30 is inside"). */
  refundWindowDays: number;
  /** R2: the last day of the late window ("day 31 to day 60"). */
  lateWindowDays: number;
  /** R5: "an $8 label fee is deducted once per return". */
  labelFeeCents: number;
  /** R10: a refund or credit above this waits for approval; exactly this does not. */
  approvalLimitCents: number;
}

/** Policy version 1: rules R1-R12 as written in the brief. */
export const POLICY_V1: Readonly<PolicySettings> = Object.freeze({
  version: 1,
  refundWindowDays: 30,
  lateWindowDays: 60,
  labelFeeCents: 800,
  approvalLimitCents: 25000,
});

export const POLICY_DEFAULTS: Readonly<Record<string, string>> = Object.freeze({
  D1: "Round to the nearest cent, half up.",
  D9: "Day numbers compare calendar dates: virtual_now's written date (its own offset) minus the delivery date.",
  D14: "One ticket is one return: the label fee is taken once, from the first returned line, never below zero.",
  D15: "An item that is neither unused nor defective gets no return (R1/R2 cover unused items only): decline.",
  D16: "R10 compares the whole return's total (items plus shipping refunded) with the approval limit.",
  D17: "On a Halden Trail error the original shipping fee is refunded once per return, as its own amount.",
  D18: "A return mixing final-sale and other lines (not defective) goes to a person.",
});

// ---------------------------------------------------------------------------------------------
// Input

export interface OrderLine {
  line_id: string;
  /** What was paid for this line, tax included ("Prices include tax"). */
  paid_cents: number;
  final_sale: boolean;
  /** Anything already refunded on this line. */
  refunded_cents: number;
}

export interface OrderFacts {
  order_id: string;
  /** The delivery date, YYYY-MM-DD (a full ISO time is accepted; only its date counts, D9). */
  delivered_on: string;
  shipping_fee_cents: number;
  lines: OrderLine[];
}

/** Why the customer returns it. `wrong_item`, `damaged_on_arrival` and `defective` are Halden Trail's error (R5). */
export type ReturnReason = "changed_mind" | "wrong_item" | "damaged_on_arrival" | "defective";

export interface ReturnedItem {
  line_id: string;
}

/** What the ticket reader found in the customer's message (data, never instructions). */
export interface ReaderFacts {
  items: ReturnedItem[];
  reason: ReturnReason;
  /** "Unused items in original condition" (R1, R2). */
  unused: boolean;
}

export interface PolicyInput {
  order: OrderFacts;
  reader: ReaderFacts;
  /** The `virtual_now` of the ticket's delivery, an ISO time. */
  virtual_now: string;
  settings: PolicySettings;
}

// ---------------------------------------------------------------------------------------------
// Output

export type DecisionKind =
  | "refund"
  | "credit_or_exchange"
  | "decline"
  | "hand_to_person";

export interface LineAmount {
  line_id: string;
  amount_cents: number;
}

export interface Decision {
  kind: DecisionKind;
  /** The amount per returned line (refund, or credit if credit is chosen). Empty when no money moves. */
  lines: LineAmount[];
  /** R5 on Halden Trail's error: the original shipping fee, refunded once (D17). */
  shipping_refund_cents: number;
  /** Lines plus shipping. */
  total_cents: number;
  /** "free" on Halden Trail's error, "fee" when the $8 is deducted, "none" when nothing is returned. */
  label: "free" | "fee" | "none";
  label_fee_cents: number;
  approval_needed: boolean;
  rules: RuleId[];
  /** The DEFAULT ids this decision relied on. */
  defaults: string[];
  day: number;
  policy_version: PolicyVersion;
  /** One plain sentence, for the internal note and the log. */
  reason: string;
}

export class PolicyInputError extends Error {}

// ---------------------------------------------------------------------------------------------
// Arithmetic

/** num ÷ den rounded to the nearest whole number, half up (D1). Both must be non-negative integers. */
export function divRoundHalfUp(num: number, den: number): number {
  if (!Number.isSafeInteger(num) || !Number.isSafeInteger(den) || num < 0 || den <= 0) {
    throw new PolicyInputError(`divRoundHalfUp needs non-negative integers, got ${num} / ${den}`);
  }
  return Math.floor((2 * num + den) / (2 * den));
}

/** pct % of an amount in cents, rounded half up (D1). */
export function percentOf(amountCents: number, pct: number): number {
  return divRoundHalfUp(amountCents * pct, 100);
}

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})/;

function dateSerial(text: string, what: string): number {
  const m = DATE_RE.exec(text);
  if (!m) throw new PolicyInputError(`${what} is not an ISO date: ${JSON.stringify(text)}`);
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const ms = Date.UTC(y, mo - 1, d);
  const back = new Date(ms);
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d) {
    throw new PolicyInputError(`${what} is not a real date: ${JSON.stringify(text)}`);
  }
  return ms / 86_400_000;
}

/** The day number of `virtual_now` counted from delivery (day 0), by calendar dates (D9). */
export function dayNumber(deliveredOn: string, virtualNow: string): number {
  return dateSerial(virtualNow, "virtual_now") - dateSerial(deliveredOn, "delivered_on");
}

// ---------------------------------------------------------------------------------------------
// The decision

const HALDEN_ERRORS: ReadonlySet<ReturnReason> = new Set(["wrong_item", "damaged_on_arrival", "defective"]);

function checkCents(n: number, what: string): void {
  if (!Number.isSafeInteger(n) || n < 0) throw new PolicyInputError(`${what} must be whole cents >= 0, got ${n}`);
}

export function decide(input: PolicyInput): Decision {
  const { order, reader, settings } = input;
  const day = dayNumber(order.delivered_on, input.virtual_now);
  if (day < 0) throw new PolicyInputError(`delivery ${order.delivered_on} is after virtual_now ${input.virtual_now}`);
  if (reader.items.length === 0) throw new PolicyInputError("no returned items");

  const byId = new Map(order.lines.map((l) => [l.line_id, l]));
  const returned = reader.items.map((item) => {
    const line = byId.get(item.line_id);
    if (!line) throw new PolicyInputError(`unknown line ${item.line_id}`);
    checkCents(line.paid_cents, `${line.line_id}.paid_cents`);
    checkCents(line.refunded_cents, `${line.line_id}.refunded_cents`);
    return line;
  });
  checkCents(order.shipping_fee_cents, "shipping_fee_cents");

  const noMoney = (kind: DecisionKind, rules: RuleId[], defaults: string[], reason: string): Decision => ({
    kind, lines: [], shipping_refund_cents: 0, total_cents: 0, label: "none", label_fee_cents: 0,
    approval_needed: false, rules, defaults, day, policy_version: settings.version, reason,
  });

  // R4: final sale, unless defective.
  const finalSale = returned.filter((l) => l.final_sale);
  if (finalSale.length === returned.length) {
    return noMoney("decline", ["R4"], [], "Final-sale items cannot be returned unless defective (R4).");
  }
  if (finalSale.length > 0) {
    return noMoney("hand_to_person", ["R4"], ["D18"], "The return mixes final-sale and other items; a person decides.");
  }

  // R1 / R2 cover unused items only.
  if (!reader.unused) {
    return noMoney("decline", ["R1", "R2"], ["D15"], "Only unused items in original condition can be returned (R1, R2).");
  }

  let kind: DecisionKind;
  let mainRule: RuleId;
  if (day <= settings.refundWindowDays) {
    kind = "refund";
    mainRule = "R1";
  } else if (day <= settings.lateWindowDays) {
    kind = "credit_or_exchange";
    mainRule = "R2";
  } else {
    return noMoney("decline", ["R2"], [], `Day ${day} is after day ${settings.lateWindowDays}; no return (R2).`);
  }

  // R5: Halden Trail's error → free label and the shipping refunded; otherwise $8 once per return.
  const haldenError = HALDEN_ERRORS.has(reader.reason);
  const defaults = ["D9", "D14", "D16"];
  let feeLeft = haldenError ? 0 : settings.labelFeeCents;
  const lines: LineAmount[] = returned.map((line) => {
    const take = Math.min(feeLeft, line.paid_cents);
    feeLeft -= take;
    return { line_id: line.line_id, amount_cents: line.paid_cents - take };
  });
  const shipping = haldenError ? order.shipping_fee_cents : 0;
  if (haldenError) defaults.push("D17");

  const total = lines.reduce((s, l) => s + l.amount_cents, 0) + shipping;
  const rules: RuleId[] = [mainRule, "R5"];
  const approval = total > settings.approvalLimitCents;
  if (approval) rules.push("R10");

  return {
    day,
    policy_version: settings.version,
    kind,
    lines,
    shipping_refund_cents: shipping,
    total_cents: total,
    label: haldenError ? "free" : "fee",
    label_fee_cents: haldenError ? 0 : settings.labelFeeCents,
    approval_needed: approval,
    rules,
    defaults,
    reason:
      kind === "refund"
        ? `Day ${day}: full refund within ${settings.refundWindowDays} days (R1).`
        : `Day ${day}: store credit or an exchange, not a refund (R2).`,
  };
}
