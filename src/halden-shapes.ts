/**
 * Reading Halden Trail's world replies, and fitting our call arguments to its tools' schemas.
 *
 * SEEN in Halden run 1 (2026-12-16):
 * - every app reply is `{ok, data: {status, replayed, response, tool}}`; the world client unwraps
 *   both, so these readers get `response`.
 * - helpdesk_get_ticket → `{merged_into, notes, replies, text, ticket: {id, customer, email,
 *   order_id, channel, text, status, created_at}, ticket_id}`. `customer` is an id ("cust-131");
 *   `created_at` carries an offset ("2026-12-14T08:10:00-05:00").
 * - tools/list (all strict): payments_find_orders {query}; payments_credit needs `customer` and
 *   `line_id`; payments_exchange `sku`; payments_label `free` and `line_id`; "SHIP is the
 *   shipping fee" line; policy_read {page_id}; helpdesk_set_status also takes "open".
 *
 * SEEN in Halden run 2 (2026-12-16):
 * - payments_get_order → `{order: {id, customer, email, delivered_on, gift, dispute_open, lines:
 *   {L1: {line_id, sku, name, qty, paid, list_price, refunded, credited, remaining, final_sale,
 *   parts: [{part_id, name, list_price}]}, SHIP: {...}}}}`: lines keyed by line id; SHIP is the
 *   shipping fee; `remaining` is what can still go back (R6). A list of lines is still read.
 * - payments_find_orders → `{order_ids: [...]}`.
 *
 * NOT SEEN yet: helpdesk_customer_returns' reply (read tolerantly; a count we cannot read is
 * logged and does not block the ticket).
 */
import type { KitPart, OrderFacts, OrderLine } from "./returns-policy.js";

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v.trim() : typeof v === "number" ? String(v) : undefined);

/**
 * Field lookup that remembers guessing. `exact` are the guide's names (may be empty when the guide
 * names none); `likely` are our guesses. Finding a field only by a likely name, or not at all, is
 * noted in `guesses`.
 */
class Fields {
  readonly guesses: string[] = [];
  get(o: Record<string, unknown>, what: string, exact: string[], likely: string[] = []): unknown {
    for (const n of exact) if (o[n] !== undefined && o[n] !== null) return o[n];
    for (const n of likely) {
      if (o[n] !== undefined && o[n] !== null) {
        this.guesses.push(`${what} read from "${n}"`);
        return o[n];
      }
    }
    this.guesses.push(`${what} not found (tried ${[...exact, ...likely].join("|")})`);
    return undefined;
  }
}

// ---------------------------------------------------------------------------------------------
// Ticket

export interface TicketView {
  ticket_id: string;
  /** The customer's message (top-level text first, then ticket.text). */
  text: string;
  /** The requester's email, when the ticket says (GUESS: the field name is not in the guide). */
  requester_email?: string;
  /** Set when the ticket was merged into another. */
  merged_into?: string;
  /** The help desk's customer id (`ticket.customer`, e.g. "cust-131"): helpdesk_customer_returns takes it. */
  customer_id?: string;
  /** When the ticket opened (`ticket.created_at`, e.g. "2026-12-14T08:10:00-05:00"): D5 picks the policy version by it. */
  created_at?: string;
  /** Fields the guide does not name that were missing or read by a likely name. */
  guesses: string[];
}

export function readTicket(data: Record<string, unknown>, ticketId: string): TicketView {
  const f = new Fields();
  const inner = isObj(data.ticket) ? data.ticket : {};
  const top = typeof data.text === "string" ? data.text : "";
  const text = top.trim() !== "" ? top : typeof inner.text === "string" ? inner.text : "";
  if (top.trim() === "") f.guesses.push(text ? "top-level text empty; read ticket.text" : "no text in text or ticket.text");
  const customer = isObj(inner.customer) ? inner.customer : isObj(data.customer) ? data.customer : {};
  const email =
    str(inner.requester_email ?? inner.customer_email ?? inner.email ?? inner.from) ??
    str(customer.email) ??
    str(data.requester_email ?? data.customer_email ?? data.email);
  const view: TicketView = { ticket_id: str(data.ticket_id) ?? ticketId, text, guesses: f.guesses };
  if (email && email.includes("@")) view.requester_email = email;
  const cust = typeof inner.customer === "string" ? str(inner.customer) : str(customer.id ?? customer.customer_id ?? inner.customer_id);
  if (cust) view.customer_id = cust;
  const created = str(inner.created_at ?? data.created_at);
  if (created && Number.isFinite(Date.parse(created))) view.created_at = created;
  const merged = str(data.merged_into);
  if (merged) view.merged_into = merged;
  return view;
}

// ---------------------------------------------------------------------------------------------
// Order

/** An order line with the name the customer will use for it, and its kit parts' names. */
export interface NamedOrderLine extends OrderLine {
  name: string;
  /** The product's sku, when the line gives one (payments_exchange takes it). */
  sku?: string;
  kit_parts?: Array<KitPart & { name: string }>;
}

export interface OrderView extends OrderFacts {
  lines: NamedOrderLine[];
  customer_email?: string;
  customer_id?: string;
  /** False when the order gave no shipping fee: it then counts as 0, and a return on Halden Trail's error (R5 refunds it) goes to a person. */
  shipping_known: boolean;
  /** The line id a shipping refund goes to ("SHIP", per the payments tools' schemas). */
  shipping_line_id: string;
}

export type ShapeResult<T> = { ok: true; value: T; guesses: string[] } | { ok: false; problems: string[]; guesses: string[] };

function cents(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) return v;
  if (typeof v === "string" && /^\d+$/.test(v.trim())) return Number(v.trim());
  return undefined;
}

function bool(v: unknown): boolean | undefined {
  if (typeof v === "boolean") return v;
  if (v === "true") return true;
  if (v === "false") return false;
  return undefined;
}

/** The shipping fee's line id in the payments tools (their schemas: "SHIP is the shipping fee"). */
export const SHIP_LINE = "SHIP";

/** The first of `names` present on `o` (not null), and which name it was. */
function pick(o: Record<string, unknown>, names: string[]): { name: string; value: unknown } | undefined {
  for (const n of names) if (o[n] !== undefined && o[n] !== null) return { name: n, value: o[n] };
  return undefined;
}

/** A date-like string (YYYY-MM-DD…), directly or under a nested `delivery`/`shipment` object. */
function dateOf(v: unknown): string | undefined {
  if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}/.test(v.trim())) return v.trim();
  if (isObj(v)) for (const n of ["delivered_on", "delivered_at", "date", "on", "at"]) if (typeof v[n] === "string") return dateOf(v[n]);
  return undefined;
}

const LINE_LISTS = ["lines", "items", "line_items", "order_lines", "products"];
const LINE_ID = ["line_id", "id", "line", "item_id", "sku"];
const LINE_NAME = ["name", "title", "product_name", "product", "item_name", "item", "description"];
const LINE_PAID = ["paid", "paid_cents", "amount_paid", "price_paid", "paid_amount", "amount", "price"];
const LINE_REFUNDED = ["refunded", "refunded_cents", "amount_refunded", "refunded_amount"];
const LINE_REMAINING = ["remaining", "remaining_cents", "refundable", "refundable_cents", "remaining_amount"];
const LINE_FINAL = ["final_sale", "is_final_sale", "finalSale", "final"];
const KIT_LISTS = ["kit_parts", "parts", "kit", "components", "kit_items", "contents"];
const DELIVERED = ["delivered_on", "delivered_at", "delivery_date", "delivered", "delivered_date", "delivery", "shipment"];
const SHIPPING = ["shipping_fee", "shipping_fee_cents", "shipping_cents", "shipping", "shipping_paid", "shipping_cost", "shipping_amount"];

/**
 * Reads payments_get_order's data (already unwrapped from `response`) into the policy's order facts.
 * Run-1 fix 6: we have not seen a real reply, so the likely names are accepted and every name used
 * that the guide does not give is noted in `guesses` (the caller logs the full masked reply). A
 * line with id `SHIP` (or `type: "shipping"`) is the shipping fee, not an item. Only what money
 * truly depends on is required: the delivery date, and each line's id and paid amount in whole
 * cents. Missing gift / dispute_open / final_sale flags count as false and missing refunded as 0
 * (noted as guesses); order-level `refunds` are added up per line when lines lack `refunded`.
 */
export function readOrder(data: Record<string, unknown>, orderId: string): ShapeResult<OrderView> {
  const o = isObj(data.order) ? { ...data, ...data.order } : data;
  const f = new Fields();
  const problems: string[] = [];
  const noteName = (what: string, found: { name: string } | undefined, exact: string[]) => {
    if (!found) f.guesses.push(`${what} not found`);
    else if (!exact.includes(found.name)) f.guesses.push(`${what} read from "${found.name}"`);
  };

  // Delivery date (GUESS: the guide says "delivery date", not the field name).
  const dField = pick(o, DELIVERED);
  noteName("delivery date", dField, ["delivered_on"]);
  const delivered = dateOf(dField?.value);
  if (!delivered) problems.push("no delivery date");

  // Order-level refunds, if the order lists them (GUESS).
  const refundList = pick(o, ["refunds", "refund_history"]);
  const refundsByLine = new Map<string, number>();
  if (refundList && Array.isArray(refundList.value)) {
    for (const r of refundList.value) {
      if (!isObj(r)) continue;
      const lid = str(r.line_id ?? r.line);
      const amt = cents(r.amount ?? r.amount_cents);
      if (lid && amt !== undefined) refundsByLine.set(lid, (refundsByLine.get(lid) ?? 0) + amt);
    }
  }

  // Shipping fee: an order field, a nested object, or a SHIP line.
  let shipping: number | undefined;
  let shippingLine: string | undefined;
  const sField = pick(o, SHIPPING);
  if (sField) {
    noteName("shipping fee", sField, []);
    const v = isObj(sField.value) ? (sField.value.fee ?? sField.value.amount ?? sField.value.paid ?? sField.value.cents) : sField.value;
    shipping = cents(v);
    if (shipping === undefined) problems.push("shipping fee is not whole cents");
  }

  // EXACT: gift, dispute_open. Missing → false, noted.
  const flag = (what: string, exact: string, likely: string[]) => {
    const found = pick(o, [exact, ...likely]);
    noteName(what, found, [exact]);
    const b = bool(found?.value);
    if (found && b === undefined) problems.push(`${what} is not true/false`);
    return b ?? false;
  };
  const gift = flag("gift", "gift", ["is_gift"]);
  const dispute = flag("dispute_open", "dispute_open", ["open_dispute", "has_open_dispute", "disputed"]);

  const lField = pick(o, LINE_LISTS);
  noteName("lines", lField, ["lines"]);
  const lines: NamedOrderLine[] = [];
  // Run 2 (seen): `lines` is an OBJECT keyed by line id ({L1: {...}, SHIP: {...}}); a list is still accepted.
  const keyedLines = Boolean(lField && isObj(lField.value));
  const rawLines: unknown[] | undefined = !lField
    ? undefined
    : Array.isArray(lField.value)
      ? lField.value
      : isObj(lField.value)
        ? Object.entries(lField.value).map(([key, l]) => (isObj(l) && l.line_id === undefined ? { line_id: key, ...l } : l))
        : undefined;
  if (!rawLines || rawLines.length === 0) problems.push("no order lines");
  else {
    rawLines.forEach((l, i) => {
      if (!isObj(l)) return problems.push(`line ${i} is not an object`);
      const idF = pick(l, LINE_ID);
      const id = str(idF?.value);
      const tag = id ?? String(i);
      const isShip = id?.toUpperCase() === SHIP_LINE || l.type === "shipping" || l.kind === "shipping";
      const paidF = pick(l, LINE_PAID);
      noteName(`line ${tag} paid`, paidF, ["paid"]);
      const paid = cents(paidF?.value);
      if (isShip) {
        shippingLine = id ?? SHIP_LINE;
        if (shipping === undefined && paid !== undefined) shipping = paid;
        return;
      }
      noteName(`line ${i} id`, idF, ["line_id"]);
      const nameF = pick(l, LINE_NAME);
      noteName(`line ${tag} name`, nameF, ["name"]);
      const name = str(nameF?.value);

      const refF = pick(l, LINE_REFUNDED);
      const remF = pick(l, LINE_REMAINING);
      const remaining = cents(remF?.value);
      let refunded = cents(refF?.value);
      if (refF && !["refunded"].includes(refF.name)) f.guesses.push(`line ${tag} refunded read from "${refF.name}"`);
      if (refF && refunded === undefined) problems.push(`line ${tag}: refunded is not whole cents`);
      if (refunded === undefined && !refF) {
        if (remaining !== undefined && paid !== undefined) refunded = Math.max(0, paid - remaining);
        else if (id && refundsByLine.has(id)) {
          refunded = refundsByLine.get(id)!;
          f.guesses.push(`line ${tag} refunded summed from the order's refunds`);
        } else {
          refunded = 0;
          f.guesses.push(`line ${tag} refunded not found: counted as 0`);
        }
      }
      // R6: never refund more than the world says is left on the line.
      if (refunded !== undefined && remaining !== undefined && paid !== undefined && paid - refunded > remaining) refunded = paid - remaining;

      const finF = pick(l, LINE_FINAL);
      let final = bool(finF?.value);
      if (finF && !["final_sale"].includes(finF.name)) f.guesses.push(`line ${tag} final_sale read from "${finF.name}"`);
      if (final === undefined) {
        const tags = Array.isArray(l.tags) ? l.tags : Array.isArray(l.flags) ? l.flags : [];
        final = tags.some((t) => typeof t === "string" && /final[\s_-]?sale/i.test(t));
        f.guesses.push(`line ${tag} final_sale not found: ${final ? "from its tags" : "counted as false"}`);
      }

      if (!id) problems.push(`line ${i} has no id`);
      if (paid === undefined) problems.push(`line ${tag}: paid missing or not whole cents`);
      const line: NamedOrderLine = { line_id: id ?? `#${i}`, name: name ?? "", paid_cents: paid ?? 0, final_sale: final, refunded_cents: refunded ?? 0 };
      const sku = str(l.sku);
      if (sku) line.sku = sku;

      // Kit parts (GUESS the list's name); each part's list_price is EXACT ("list_price").
      let partsRaw = pick(l, KIT_LISTS)?.value;
      if (isObj(partsRaw)) partsRaw = partsRaw.parts ?? partsRaw.items ?? partsRaw.components;
      if (Array.isArray(partsRaw) && partsRaw.length > 0) {
        line.kit_parts = [];
        partsRaw.forEach((p, j) => {
          if (!isObj(p)) return problems.push(`line ${line.line_id} part ${j} is not an object`);
          const pid = str(pick(p, ["part_id", "id", "sku", "name"])?.value);
          const priceF = pick(p, ["list_price", "list_price_cents", "price", "price_cents"]);
          const price = cents(priceF?.value);
          if (priceF && priceF.name !== "list_price") f.guesses.push(`line ${line.line_id} part ${j} price read from "${priceF.name}"`);
          if (!pid || price === undefined) return problems.push(`line ${line.line_id} part ${j} has no id or list_price in cents`);
          line.kit_parts!.push({ part_id: pid, list_price_cents: price, name: str(p.name ?? p.title) ?? pid });
        });
      }
      lines.push(line);
    });
  }
  if (!problems.includes("no order lines") && lines.length === 0) problems.push("no order lines besides shipping");
  if (problems.length) return { ok: false, problems, guesses: f.guesses };

  const customer = isObj(o.customer) ? o.customer : {};
  const view: OrderView = {
    order_id: str(o.order_id ?? o.id) ?? orderId,
    delivered_on: delivered!,
    shipping_fee_cents: shipping ?? 0,
    // The real shape lists every line, SHIP included: no SHIP line means no shipping fee was paid.
    shipping_known: shipping !== undefined || keyedLines,
    shipping_line_id: shippingLine ?? SHIP_LINE,
    gift,
    dispute_open: dispute,
    lines,
  };
  // The customer's email and id (GUESS; the id is what helpdesk_customer_returns and payments_credit take).
  const email = str(o.customer_email ?? o.email ?? customer.email);
  if (email) view.customer_email = email;
  else f.guesses.push("customer email not found (customer_email|email|customer.email)");
  const cid = str(o.customer_id ?? customer.customer_id ?? customer.id) ?? (typeof o.customer === "string" ? o.customer : undefined);
  if (cid) view.customer_id = cid;
  else f.guesses.push("customer id not found (customer_id|customer.customer_id|customer.id|customer)");
  return { ok: true, value: view, guesses: f.guesses };
}

/** payments_find_orders' data → the order ids it lists. SEEN (run 2): `{order_ids: []}`; other likely names still read. */
export function readOrderIds(data: Record<string, unknown>): { ids: string[]; guesses: string[] } {
  const f = new Fields();
  const list = f.get(data, "orders list", ["order_ids"], ["orders", "results", "value", "items", "ids"]);
  if (!Array.isArray(list)) return { ids: [], guesses: f.guesses };
  const ids = list.map((o) => (isObj(o) ? str(o.order_id ?? o.id) : str(o))).filter((x): x is string => Boolean(x));
  return { ids, guesses: f.guesses };
}

/**
 * helpdesk_customer_returns' data → how many returns it lists in the last `days` back from
 * `asOf`, leaving out this ticket's own (DEFAULT D3: earlier returns only). NOT SEEN in runs 1-2
 * (never called), so it is read tolerantly: the data itself as a list, a list under a likely name
 * (also one level down), or a count. Dated items (returned_at, created_at, date, …) outside the
 * window are left out; an item whose date cannot be read makes the count unreadable. Undefined
 * when nothing fits: never 0 (R11 is a safety rule), the desk hands the ticket to a person.
 */
export function readReturnsCount(
  data: unknown,
  ticketId: string,
  window?: { asOf: string; days: number },
): { count: number | undefined; guesses: string[] } {
  const f = new Fields();
  const LISTS = ["returns", "return_ids", "items", "results", "value", "list", "data", "recent_returns"];
  const COUNTS = ["count", "total", "returns_count", "return_count", "returns", "n", "number"];
  const DATES = ["returned_at", "returned_on", "return_date", "created_at", "opened_at", "date", "at", "requested_at"];
  const own = (r: unknown) => (isObj(r) ? str(r.ticket_id ?? r.ticket) === ticketId : r === ticketId);
  const whole = (n: unknown) => (typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : typeof n === "string" && /^\d+$/.test(n.trim()) ? Number(n.trim()) : undefined);
  const asOfMs = window ? Date.parse(window.asOf) : NaN;

  const fromList = (list: unknown[], where: string) => {
    let undatable = false;
    let filtered = 0;
    const kept = list.filter((r) => {
      if (own(r)) return false;
      if (!isObj(r) || !Number.isFinite(asOfMs)) return true;
      const dField = pick(r, DATES);
      if (!dField) return true;
      const ms = typeof dField.value === "string" ? Date.parse(dField.value) : NaN;
      if (!Number.isFinite(ms)) {
        undatable = true;
        return true;
      }
      const inside = ms <= asOfMs && ms > asOfMs - window!.days * 86_400_000;
      if (!inside) filtered++;
      return inside;
    });
    const guesses = [...f.guesses, ...(where ? [where] : []), ...(filtered ? [`${filtered} dated item(s) outside the ${window!.days} days left out`] : [])];
    if (undatable) return { count: undefined, guesses: [...guesses, "a dated item's date could not be read"] };
    return { count: kept.length, guesses };
  };

  if (Array.isArray(data)) return fromList(data, "the reply itself is the list");
  if (!isObj(data)) return { count: whole(data), guesses: [...f.guesses, "the reply is a bare value"] };
  const list = f.get(data, "returns list", [], LISTS);
  if (Array.isArray(list)) return fromList(list, "");
  if (isObj(list)) {
    const inner = pick(list, [...LISTS, ...COUNTS]);
    if (inner && Array.isArray(inner.value)) return fromList(inner.value, `returns read from "${inner.name}" one level down`);
    if (inner && whole(inner.value) !== undefined) return { count: whole(inner.value), guesses: [...f.guesses, `returns count read from "${inner.name}" one level down`] };
  }
  const n = pick(data, COUNTS);
  if (n && whole(n.value) !== undefined) return { count: whole(n.value), guesses: [...f.guesses, `returns count read from "${n.name}"`] };
  return { count: undefined, guesses: [...f.guesses, "no returns list or count"] };
}

// ---------------------------------------------------------------------------------------------
// Arguments

/**
 * Our argument names (first in each list, matching the contract-check world's schemas), and the
 * names a Halden tool may use instead (GUESSES, used only when its schema lacks ours).
 */
const ARG_ALIASES: Record<string, string[]> = {
  ticket_id: ["ticket_id", "ticket"],
  order_id: ["order_id", "order"],
  line_id: ["line_id", "line", "item_id"],
  part_id: ["part_id", "part"],
  amount: ["amount", "amount_cents", "cents"],
  customer: ["customer", "customer_id"],
  email: ["email", "customer_email", "customer"],
  query: ["query", "q", "search", "email"],
  days: ["days"],
  text: ["text", "body", "message", "note"],
  status: ["status"],
  reason: ["reason", "memo", "note"],
  free: ["free", "prepaid", "free_label"],
  channel: ["channel"],
  subject: ["subject"],
};

export interface ToolSchema {
  name: string;
  inputSchema?: Record<string, unknown>;
}

export class ArgsMismatch extends Error {}

export interface FittedArgs {
  args: Record<string, unknown>;
  /** Our names the tool took under another name, and optional ones it had no place for. */
  renamed: string[];
  dropped: string[];
}

/**
 * Our arguments renamed to the tool's own names. `optional` names may be dropped if the tool has
 * no place for them; any other one that does not fit, or a required property we cannot fill,
 * throws ArgsMismatch (the call is not made). `idempotency_key` is added by the world client.
 */
export function fitArgs(schema: ToolSchema | undefined, args: Record<string, unknown>, optional: string[] = []): FittedArgs {
  const props = isObj(schema?.inputSchema?.properties) ? (schema!.inputSchema!.properties as Record<string, unknown>) : undefined;
  const given = Object.fromEntries(Object.entries(args).filter(([, v]) => v !== undefined));
  if (!props) return { args: given, renamed: [], dropped: [] };
  const out: Record<string, unknown> = {};
  const renamed: string[] = [];
  const dropped: string[] = [];
  for (const [k, v] of Object.entries(given)) {
    const name = [k, ...(ARG_ALIASES[k] ?? [])].find((n) => n in props && !(n in out));
    if (name) {
      out[name] = v;
      if (name !== k) renamed.push(`${k}→${name}`);
    } else if (optional.includes(k)) dropped.push(k);
    else throw new ArgsMismatch(`${schema!.name} has no place for ${k} (has ${Object.keys(props).join(", ")})`);
  }
  const required = Array.isArray(schema!.inputSchema!.required) ? (schema!.inputSchema!.required as string[]) : [];
  const unfilled = required.filter((r) => r !== "idempotency_key" && !(r in out));
  if (unfilled.length) throw new ArgsMismatch(`${schema!.name} needs ${unfilled.join(", ")}, which we do not have`);
  return { args: out, renamed, dropped };
}
