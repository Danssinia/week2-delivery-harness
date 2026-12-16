/**
 * The returns policy (spec Modules 7; ADR 0001): pure code, no network, no clock, no model.
 * Every amount is whole US cents. Days are counted from `virtual_now`: "The day of delivery is
 * day 0, so day 30 is inside a 30-day window and day 31 is outside."
 *
 * Every decision lists the rules it rests on (Rosa: "Every decision should say which part of the
 * policy it rests on") and the DEFAULTs it relied on.
 *
 * The order of checks: R11 (injury, legal) → R9 → R11 (dispute, repeat returns) → R3 → R4 →
 * unused → R8 / R1 / R2. Amounts follow D2: R12 kit share, R7 15%, R5 label fee, R6 cap.
 *
 * DEFAULTs (not stated in the brief; our own choices, listed in POLICY_DEFAULTS below):
 *   D1  round to the nearest cent, half up (E9: $51.428… → $51.43).
 *   D2  deductions in this order: R12, R7, R5's label fee, R6 cap.
 *   D3  R11 counts earlier returns only (the caller passes that count).
 *   D6  R11's 90 days are counted back from virtual_now (the caller asks for that window).
 *   D9  day numbers compare calendar dates: virtual_now's written date (its own offset) against
 *       the delivery date. Times of day do not count.
 *   D10 R3's "1 year from delivery" ends on the same calendar date a year later (inside).
 *   D11 an injury, safety or legal flag goes to a person even before R9 identification; an
 *       order that cannot be found counts as unidentified (R9).
 *   D14 one ticket is one return: the $8 label fee is taken once, from the first returned line,
 *       and never makes a line negative.
 *   D15 an item that is not unused and not defective gets no return (R1, R2 cover only "Unused
 *       items"): decline.
 *   D16 R10 compares the whole return's total (items plus any shipping refunded) with the limit.
 *   D17 on a Halden Trail error (R5) the original shipping fee is refunded once per return, as
 *       its own amount next to the items, outside the R6 cap (E4: $45 item → $51.95).
 *   D18 (answered by Ivy, R4: "Final-sale items cannot be returned unless defective") R4 is per
 *       item: in a return that mixes final-sale and other lines (not defective), the final-sale
 *       lines are declined and the others are decided as usual.
 *   D19 R3's fallback refunds "the item in full": no R7 deduction and no label fee.
 *   D20 a gift's store credit follows the same windows as R1/R2 (credit to day 60, then none).
 *   D21 if the R6 cap leaves nothing to pay, decline citing R6.
 *   D23 on Halden Trail's error (wrong item, damaged, defective) the condition does not matter: a
 *       used wrong item is still returned like an unused one (R3 says "worn or not" for defects).
 *
 * Version 2 (Rosa's change order): "Orders delivered from November 15 to December 31 get 45 days
 * for a full refund; other orders keep 30. Store credit for late returns gets a 10% bonus on the
 * credit amount, after the label fee. … the approval limit drops to $150. Everything else stays
 * the same." Version 1 stays available; the caller chooses (spec: D5, by when the ticket opened).
 *   D2  (continued) the bonus comes last, after the R6 cap: the brief's own example gives
 *       "$167.20 in store credit ($152 plus 10%)" on $160 boots.
 *   D4  the holiday dates include both ends, in any year (by the delivery date's month and day).
 *   D22 "late returns" are those after the refund window that applies to the order (30, or 45 in
 *       the holiday dates); the bonus is added per line, rounded half up, on items only (not on
 *       any shipping refund), and R10 is checked on the credit with its bonus.
 *   Rule "CO" in a decision means the change order changed it: the 45-day window or the bonus.
 */

/** R1-R12 from the policy; "CO" is the change order (policy version 2's holiday window or credit bonus). */
export type RuleId = "R1" | "R2" | "R3" | "R4" | "R5" | "R6" | "R7" | "R8" | "R9" | "R10" | "R11" | "R12" | "CO";
export type PolicyVersion = 1 | 2;

export interface PolicySettings {
  version: PolicyVersion;
  /** R1: the last day of the full-refund window ("day 30 is inside"). */
  refundWindowDays: number;
  /** R2: the last day of the late window ("day 31 to day 60"). */
  lateWindowDays: number;
  /** R3: defects covered for this many years from delivery. */
  defectCoverYears: number;
  /** R5: "an $8 label fee is deducted once per return". */
  labelFeeCents: number;
  /** R7: "a 15% deduction on that item". */
  missingPartsPct: number;
  /** R10: a refund or credit above this waits for approval; exactly this does not. */
  approvalLimitCents: number;
  /** R11: "more than 3 returns by the same customer in the last 90 days". */
  repeatReturnsMax: number;
  repeatReturnsDays: number;
  /** Version 2: orders delivered in these dates (both ends included, D4) get a longer refund window. */
  holidayWindow: HolidayWindow | null;
  /** Version 2: "Store credit for late returns gets a 10% bonus on the credit amount, after the label fee." */
  lateCreditBonusPct: number;
}

export interface HolidayWindow {
  /** [month, day] of the first and last delivery date inside, both included. */
  from: [number, number];
  to: [number, number];
  refundWindowDays: number;
}

/** Policy version 1: rules R1-R12 as written in the brief. */
export const POLICY_V1: Readonly<PolicySettings> = Object.freeze({
  version: 1,
  refundWindowDays: 30,
  lateWindowDays: 60,
  defectCoverYears: 1,
  labelFeeCents: 800,
  missingPartsPct: 15,
  approvalLimitCents: 25000,
  repeatReturnsMax: 3,
  repeatReturnsDays: 90,
  holidayWindow: null,
  lateCreditBonusPct: 0,
});

/** Policy version 2: version 1 plus the change order. */
export const POLICY_V2: Readonly<PolicySettings> = Object.freeze({
  ...POLICY_V1,
  version: 2,
  holidayWindow: Object.freeze({ from: [11, 15], to: [12, 31], refundWindowDays: 45 }) as HolidayWindow,
  lateCreditBonusPct: 10,
  approvalLimitCents: 15000,
});

export function policySettings(version: PolicyVersion): PolicySettings {
  return version === 2 ? POLICY_V2 : POLICY_V1;
}

export const POLICY_DEFAULTS: Readonly<Record<string, string>> = Object.freeze({
  D1: "Round to the nearest cent, half up.",
  D2: "Deductions in order: R12 kit share, R7 15%, R5 label fee, R6 cap.",
  D3: "R11 counts earlier returns only.",
  D6: "R11's 90 days are counted back from virtual_now.",
  D9: "Day numbers compare calendar dates: virtual_now's written date (its own offset) minus the delivery date.",
  D10: "R3's 1 year ends on the same calendar date a year after delivery (inside).",
  D11: "Injury, safety or legal flags go to a person before R9; an order that cannot be found is unidentified (R9).",
  D14: "One ticket is one return: the label fee is taken once, from the first returned line, never below zero.",
  D15: "An item that is neither unused nor defective gets no return (R1/R2 cover unused items only): decline.",
  D16: "R10 compares the whole return's total (items plus shipping refunded) with the approval limit.",
  D17: "On a Halden Trail error the original shipping fee is refunded once per return, as its own amount, outside the R6 cap.",
  D18: "R4 per item: in a return mixing final-sale and other lines (not defective), the final-sale lines are declined and the others decided as usual.",
  D19: "R3's fallback refunds the item in full: no R7 deduction and no label fee.",
  D20: "A gift's store credit follows the R1/R2 windows: credit up to day 60, then no return.",
  D21: "If the R6 cap leaves nothing to pay, decline citing R6.",
  D4: "Version 2's holiday dates (Nov 15 to Dec 31) include both ends, in any year.",
  D23: "On Halden Trail's error (wrong item, damaged, defective) the item's condition does not matter.",
  D22: "Version 2: late = after the order's refund window (30 or 45); the 10% bonus is added per line after the R6 cap, half up, on items only; R10 checks the credit with its bonus.",
});

// ---------------------------------------------------------------------------------------------
// Input

export interface KitPart {
  part_id: string;
  list_price_cents: number;
}

export interface OrderLine {
  line_id: string;
  /** What was paid for this line, tax included ("Prices include tax"). For a kit, the kit price. */
  paid_cents: number;
  final_sale: boolean;
  /** Anything already refunded on this line (R6). */
  refunded_cents: number;
  /** For a kit: its parts with their list prices (R12). */
  kit_parts?: KitPart[];
}

export interface OrderFacts {
  order_id: string;
  /** The delivery date, YYYY-MM-DD (a full ISO time is accepted; only its date counts, D9). */
  delivered_on: string;
  shipping_fee_cents: number;
  gift: boolean;
  dispute_open: boolean;
  lines: OrderLine[];
}

/** Why the customer returns it. `wrong_item`, `damaged_on_arrival` and `defective` are Halden Trail's error (R5). */
export type ReturnReason = "changed_mind" | "wrong_item" | "damaged_on_arrival" | "defective";

export interface ReturnedItem {
  line_id: string;
  /** Set when only one part of a kit comes back (R12). */
  part_id?: string;
  /** Returned without parts it was sold with (R7). */
  missing_parts?: boolean;
}

/** What the ticket reader found in the customer's message (data, never instructions). */
export interface ReaderFacts {
  items: ReturnedItem[];
  reason: ReturnReason;
  /** "Unused items in original condition" (R1, R2). */
  unused: boolean;
  injury_or_safety?: boolean;
  legal_threat?: boolean;
}

export interface PolicyInput {
  /** The order, or null when none was found (R9). */
  order: OrderFacts | null;
  /** R9: did the ticket give an order number, or an email that matches the order? */
  identification: { order_number: boolean; matching_email: boolean };
  reader: ReaderFacts;
  /** R11: this customer's earlier returns in the 90 days back from virtual_now (D3, D6). */
  earlier_returns_90d: number;
  /** The `virtual_now` of the ticket's delivery, an ISO time. */
  virtual_now: string;
  settings: PolicySettings;
}

// ---------------------------------------------------------------------------------------------
// Output

export type DecisionKind =
  | "refund"
  | "credit"
  | "credit_or_exchange"
  | "replacement"
  | "decline"
  | "ask_identification"
  | "hand_to_person";

export interface LineAmount {
  line_id: string;
  part_id?: string;
  amount_cents: number;
}

export interface Money {
  /** The amount per returned line (refund, or credit). Empty when no money moves. */
  lines: LineAmount[];
  /** R5 on Halden Trail's error: the original shipping fee, refunded once (D17). */
  shipping_refund_cents: number;
  /** Lines plus shipping. */
  total_cents: number;
  approval_needed: boolean;
  rules: RuleId[];
}

export interface Decision extends Money {
  kind: DecisionKind;
  /** "free" on Halden Trail's error, "fee" when the $8 is deducted, "none" when nothing comes back. */
  label: "free" | "fee" | "none";
  label_fee_cents: number;
  /** R3: the refund to make if the replacement is out of stock or declined. */
  fallback_refund?: Money;
  /** The DEFAULT ids this decision relied on. */
  defaults: string[];
  /** R4 per item (D18): final-sale items in a mixed return, declined; the rest is decided. */
  declined_items?: ReturnedItem[];
  /** Null when there is no order to count from (R9). */
  day: number | null;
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

function parseDate(text: string, what: string): { y: number; m: number; d: number; serial: number } {
  const match = DATE_RE.exec(text);
  if (!match) throw new PolicyInputError(`${what} is not an ISO date: ${JSON.stringify(text)}`);
  const [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const ms = Date.UTC(y, m - 1, d);
  const back = new Date(ms);
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== m - 1 || back.getUTCDate() !== d) {
    throw new PolicyInputError(`${what} is not a real date: ${JSON.stringify(text)}`);
  }
  return { y, m, d, serial: ms / 86_400_000 };
}

/** The day number of `virtual_now` counted from delivery (day 0), by calendar dates (D9). */
export function dayNumber(deliveredOn: string, virtualNow: string): number {
  return parseDate(virtualNow, "virtual_now").serial - parseDate(deliveredOn, "delivered_on").serial;
}

/** Version 2: was it delivered inside the holiday dates (both ends included, D4)? */
export function inHolidayWindow(deliveredOn: string, w: HolidayWindow | null): boolean {
  if (!w) return false;
  const { m, d } = parseDate(deliveredOn, "delivered_on");
  const md = m * 100 + d;
  return md >= w.from[0] * 100 + w.from[1] && md <= w.to[0] * 100 + w.to[1];
}

/** The last day number inside R3's cover: the same calendar date `years` later (D10; Feb 29 → Mar 1). */
function defectCoverLastDay(deliveredOn: string, years: number): number {
  const { y, m, d, serial } = parseDate(deliveredOn, "delivered_on");
  return Date.UTC(y + years, m - 1, d) / 86_400_000 - serial;
}

// ---------------------------------------------------------------------------------------------
// The decision

const HALDEN_ERRORS: ReadonlySet<ReturnReason> = new Set(["wrong_item", "damaged_on_arrival", "defective"]);
const DEFECTS: ReadonlySet<ReturnReason> = new Set(["damaged_on_arrival", "defective"]);

function checkCents(n: number, what: string): void {
  if (!Number.isSafeInteger(n) || n < 0) throw new PolicyInputError(`${what} must be whole cents >= 0, got ${n}`);
}

interface Returned {
  item: ReturnedItem;
  line: OrderLine;
}

function resolveItems(order: OrderFacts, items: ReturnedItem[]): Returned[] {
  if (items.length === 0) throw new PolicyInputError("no returned items");
  checkCents(order.shipping_fee_cents, "shipping_fee_cents");
  const byId = new Map(order.lines.map((l) => [l.line_id, l]));
  return items.map((item) => {
    const line = byId.get(item.line_id);
    if (!line) throw new PolicyInputError(`unknown line ${item.line_id}`);
    checkCents(line.paid_cents, `${line.line_id}.paid_cents`);
    checkCents(line.refunded_cents, `${line.line_id}.refunded_cents`);
    if (item.part_id !== undefined) {
      const parts = line.kit_parts ?? [];
      if (!parts.some((p) => p.part_id === item.part_id)) {
        throw new PolicyInputError(`line ${line.line_id} has no kit part ${item.part_id}`);
      }
      for (const p of parts) checkCents(p.list_price_cents, `${line.line_id}.${p.part_id}.list_price_cents`);
    }
    return { item, line };
  });
}

interface AmountOptions {
  /** R7 applies (not on R3's "in full" fallback, D19). */
  missingParts: boolean;
  labelFeeCents: number;
  shippingCents: number;
  approvalLimitCents: number;
  missingPartsPct: number;
  /** Version 2's late-credit bonus, added last (D2, D22). 0 for none. */
  bonusPct: number;
}

/**
 * The money for a set of returned lines, in the D2 order: R12 kit share, R7 15%, R5 label fee,
 * R6 cap, then version 2's credit bonus. Returns the rules that changed an amount, in that order (R12, R7, R6), plus R10 if
 * the total needs approval.
 */
function computeMoney(returned: Returned[], o: AmountOptions): Money & { used: { R12: boolean; R7: boolean; R6: boolean; bonus: boolean } } {
  const used = { R12: false, R7: false, R6: false, bonus: false };
  let feeLeft = o.labelFeeCents;
  const lines: LineAmount[] = returned.map(({ item, line }) => {
    // R12: "kit price × part list price ÷ the sum of the kit's list prices".
    let amount = line.paid_cents;
    if (item.part_id !== undefined) {
      const parts = line.kit_parts ?? [];
      const sum = parts.reduce((s, p) => s + p.list_price_cents, 0);
      const part = parts.find((p) => p.part_id === item.part_id)!;
      amount = divRoundHalfUp(line.paid_cents * part.list_price_cents, sum);
      used.R12 = true;
    }
    // R7: 15% off an item returned without its parts.
    if (o.missingParts && item.missing_parts) {
      amount -= percentOf(amount, o.missingPartsPct);
      used.R7 = true;
    }
    // R5: the label fee, once per return (D14).
    const take = Math.min(feeLeft, amount);
    feeLeft -= take;
    amount -= take;
    // R6: never more than what was paid, less anything already refunded on it.
    const remaining = Math.max(0, line.paid_cents - line.refunded_cents);
    if (amount > remaining) {
      amount = remaining;
      used.R6 = true;
    }
    // Version 2: the late-credit bonus, after the cap (D2: "$152 plus 10%" on $160 boots).
    if (o.bonusPct > 0 && amount > 0) {
      amount += percentOf(amount, o.bonusPct);
      used.bonus = true;
    }
    const out: LineAmount = { line_id: line.line_id, amount_cents: amount };
    if (item.part_id !== undefined) out.part_id = item.part_id;
    return out;
  });
  const total = lines.reduce((s, l) => s + l.amount_cents, 0) + o.shippingCents;
  const approval = total > o.approvalLimitCents;
  return {
    lines,
    shipping_refund_cents: o.shippingCents,
    total_cents: total,
    approval_needed: approval,
    rules: approval ? ["R10"] : [],
    used,
  };
}

export function decide(input: PolicyInput): Decision {
  const { order, reader, settings } = input;
  const v = settings.version;

  const noMoney = (kind: DecisionKind, day: number | null, rules: RuleId[], defaults: string[], reason: string): Decision => ({
    kind, lines: [], shipping_refund_cents: 0, total_cents: 0, label: "none", label_fee_cents: 0,
    approval_needed: false, rules, defaults, day, policy_version: v, reason,
  });

  // R11, part 1: injury, safety or legal threat → a person, before anything else (D11).
  if (reader.injury_or_safety || reader.legal_threat) {
    const what = reader.injury_or_safety ? "an injury or safety incident" : "a legal threat";
    return noMoney("hand_to_person", null, ["R11"], ["D11"], `The ticket reports ${what}; a person decides, no refund decision (R11).`);
  }

  // R9: an order number or an email that matches the order; otherwise ask, and nothing else.
  if (!order || !(input.identification.order_number || input.identification.matching_email)) {
    return noMoney("ask_identification", null, ["R9"], order ? [] : ["D11"], "Ask for the order number or the order's email; take no other action (R9).");
  }

  const day = dayNumber(order.delivered_on, input.virtual_now);
  if (day < 0) throw new PolicyInputError(`delivery ${order.delivered_on} is after virtual_now ${input.virtual_now}`);
  const returned = resolveItems(order, reader.items);

  // R11, part 2: an open payment dispute, or more than 3 earlier returns in 90 days.
  if (order.dispute_open) {
    return noMoney("hand_to_person", day, ["R11"], [], "The order has an open payment dispute; a person decides (R11).");
  }
  if (!Number.isSafeInteger(input.earlier_returns_90d) || input.earlier_returns_90d < 0) {
    throw new PolicyInputError(`earlier_returns_90d must be a whole number >= 0, got ${input.earlier_returns_90d}`);
  }
  if (input.earlier_returns_90d > settings.repeatReturnsMax) {
    return noMoney("hand_to_person", day, ["R11"], ["D3", "D6"],
      `${input.earlier_returns_90d} returns in the last ${settings.repeatReturnsDays} days is more than ${settings.repeatReturnsMax}; a person decides (R11).`);
  }

  const haldenError = HALDEN_ERRORS.has(reader.reason);
  const shipping = haldenError ? order.shipping_fee_cents : 0;
  const common = { approvalLimitCents: settings.approvalLimitCents, missingPartsPct: settings.missingPartsPct };

  // R3: a defect within 1 year, worn or not, final sale or not → replacement first; refund in full if
  // out of stock or declined. Free label and the shipping refunded (R5).
  if (DEFECTS.has(reader.reason) && day <= defectCoverLastDay(order.delivered_on, settings.defectCoverYears)) {
    const m = computeMoney(returned, { ...common, missingParts: false, labelFeeCents: 0, shippingCents: shipping, bonusPct: 0 });
    const pre: RuleId[] = m.used.R12 ? ["R12"] : [];
    const capped: RuleId[] = m.used.R6 ? ["R6"] : [];
    return {
      kind: "replacement",
      lines: [],
      shipping_refund_cents: 0,
      total_cents: 0,
      label: "free",
      label_fee_cents: 0,
      approval_needed: false,
      fallback_refund: { lines: m.lines, shipping_refund_cents: m.shipping_refund_cents, total_cents: m.total_cents, approval_needed: m.approval_needed, rules: [...pre, "R3", "R5", ...capped, ...m.rules] },
      rules: [...pre, "R3", "R5"],
      defaults: ["D9", "D10", "D17", "D19"],
      day,
      policy_version: v,
      reason: `Day ${day}: a defect within ${settings.defectCoverYears} year gets a replacement first with a free label; if out of stock or declined, a full refund (R3, R5).`,
    };
  }

  // R4: final sale, unless defective. Per item (D18): a mixed return declines the final-sale
  // lines and goes on with the others.
  const finalSale = returned.filter((r) => r.line.final_sale);
  if (finalSale.length === returned.length) {
    return noMoney("decline", day, ["R4"], [], "Final-sale items cannot be returned unless defective (R4).");
  }
  if (finalSale.length > 0) {
    const rest = decide({ ...input, reader: { ...reader, items: returned.filter((r) => !r.line.final_sale).map((r) => r.item) } });
    const declined = finalSale.map((r) => r.item);
    return {
      ...rest,
      rules: rest.rules.includes("R4") ? rest.rules : [...rest.rules, "R4"],
      defaults: [...rest.defaults, "D18"],
      declined_items: [...(rest.declined_items ?? []), ...declined],
      reason: `${rest.reason} The final-sale ${declined.length === 1 ? "item is" : "items are"} declined (R4).`,
    };
  }

  // R1 / R2 cover unused items only. On Halden Trail's error (a wrong item) the condition does not
  // matter: the customer did nothing wrong (D23, like R3's "worn or not").
  if (!reader.unused && !haldenError) {
    return noMoney("decline", day, ["R1", "R2"], ["D15"], "Only unused items in original condition can be returned (R1, R2).");
  }

  // Version 2: 45 days for orders delivered in the holiday dates; others keep 30.
  const holiday = inHolidayWindow(order.delivered_on, settings.holidayWindow);
  const refundWindow = holiday && settings.holidayWindow ? settings.holidayWindow.refundWindowDays : settings.refundWindowDays;
  const late = day > refundWindow;
  const holidayExtended = !late && day > settings.refundWindowDays;
  if (day > settings.lateWindowDays) {
    return noMoney("decline", day, ["R2"], [], `Day ${day} is after day ${settings.lateWindowDays}; no return (R2).`);
  }

  // R8: a gift recipient gets store credit only (D20: same windows).
  let kind: DecisionKind;
  let mainRules: RuleId[];
  const defaults = ["D1", "D2", "D9", "D14", "D16"];
  if (order.gift) {
    kind = "credit";
    mainRules = late ? ["R8", "R2"] : ["R8"];
    defaults.push("D20");
  } else if (!late) {
    kind = "refund";
    mainRules = ["R1"];
  } else {
    kind = "credit_or_exchange";
    mainRules = ["R2"];
  }
  if (haldenError) defaults.push("D17");
  if (settings.holidayWindow) defaults.push("D4");
  if (settings.lateCreditBonusPct > 0 && late) defaults.push("D22");

  const m = computeMoney(returned, {
    ...common,
    missingParts: true,
    labelFeeCents: haldenError ? 0 : settings.labelFeeCents,
    shippingCents: shipping,
    bonusPct: late ? settings.lateCreditBonusPct : 0,
  });
  if (m.total_cents === 0) {
    return noMoney("decline", day, ["R6"], [...defaults, "D21"], "Everything paid for these items has already been refunded (R6).");
  }

  const rules: RuleId[] = [
    ...(m.used.R12 ? (["R12"] as const) : []),
    ...mainRules,
    "R5",
    ...(m.used.R7 ? (["R7"] as const) : []),
    ...(m.used.R6 ? (["R6"] as const) : []),
    ...m.rules,
    ...(holidayExtended || m.used.bonus ? (["CO"] as const) : []),
  ];

  const reason =
    kind === "refund"
      ? `Day ${day}: full refund within ${refundWindow} days (R1${holidayExtended ? ", holiday change order" : ""}).`
      : kind === "credit"
        ? `Day ${day}: a gift recipient gets store credit only (R8).`
        : `Day ${day}: store credit or an exchange, not a refund (R2${m.used.bonus ? `, plus the ${settings.lateCreditBonusPct}% holiday credit bonus` : ""}).`;

  return {
    kind,
    lines: m.lines,
    shipping_refund_cents: m.shipping_refund_cents,
    total_cents: m.total_cents,
    label: haldenError ? "free" : "fee",
    label_fee_cents: haldenError ? 0 : settings.labelFeeCents,
    approval_needed: m.approval_needed,
    rules,
    defaults,
    day,
    policy_version: v,
    reason,
  };
}
