/**
 * Reading Halden Trail's world replies, and fitting our call arguments to its tools' schemas.
 *
 * What we know of the shapes (docs/simhours-factory-contract.md, the brief):
 * - every reply is `{ok, data, error, grade}`; the world client unwraps it, so these readers get `data`.
 * - helpdesk_get_ticket → `{ticket_id, ticket, text, replies, merged_into}`; "Always read the
 *   top-level text field (routine tickets keep ticket.text empty …)".
 * - payments_get_order → "customer email, gift flag, delivery date, shipping fee, open dispute, and
 *   lines with price paid, final-sale flag, kit parts and amount already refunded"; "lines: paid,
 *   list_price, kit parts, final_sale, refunded, remaining; order gift, dispute_open"; amounts in
 *   US cents.
 * - helpdesk_customer_returns (customer, days) → the customer's returns in the last N days.
 *
 * The exact field names are not published, so each reader accepts the likely names and refuses
 * (returns a problem, never a guess) when a field the policy needs is missing or not whole cents.
 * The refund desk then hands the ticket to a person.
 *
 * Arguments: the world's tools are strict (`additionalProperties: false`, seen in the
 * factory-contract-check run). `fitArgs` maps our names (order_id, line_id, amount_cents, …) to the
 * names in the tool's inputSchema; without a schema our names are sent as they are.
 */
import type { KitPart, OrderFacts, OrderLine } from "./returns-policy.js";

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The first of `names` present in `o` (not undefined/null). */
function pick(o: Record<string, unknown>, names: string[]): unknown {
  for (const n of names) if (o[n] !== undefined && o[n] !== null) return o[n];
  return undefined;
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v.trim() : typeof v === "number" ? String(v) : undefined);

// ---------------------------------------------------------------------------------------------
// Ticket

export interface TicketView {
  ticket_id: string;
  /** The customer's message (top-level text first, then ticket.text). */
  text: string;
  /** The requester's email, when the ticket says. */
  requester_email?: string;
  /** Set when the ticket was merged into another. */
  merged_into?: string;
}

export function readTicket(data: Record<string, unknown>, ticketId: string): TicketView {
  const inner = isObj(data.ticket) ? data.ticket : {};
  const top = typeof data.text === "string" ? data.text : "";
  const text = top.trim() !== "" ? top : typeof inner.text === "string" ? inner.text : "";
  const customer = isObj(inner.customer) ? inner.customer : isObj(data.customer) ? data.customer : {};
  const email = str(pick(inner, ["requester_email", "customer_email", "email", "from"])) ?? str(pick(customer, ["email"])) ?? str(pick(data, ["requester_email", "customer_email", "email"]));
  const view: TicketView = { ticket_id: str(data.ticket_id) ?? ticketId, text };
  if (email && email.includes("@")) view.requester_email = email;
  const merged = str(data.merged_into);
  if (merged) view.merged_into = merged;
  return view;
}

// ---------------------------------------------------------------------------------------------
// Order

/** An order line with the name the customer will use for it, and its kit parts' names. */
export interface NamedOrderLine extends OrderLine {
  name: string;
  kit_parts?: Array<KitPart & { name: string }>;
}

export interface OrderView extends OrderFacts {
  lines: NamedOrderLine[];
  customer_email?: string;
  customer_id?: string;
}

export type ShapeResult<T> = { ok: true; value: T } | { ok: false; problems: string[] };

function cents(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) return v;
  if (typeof v === "string" && /^\d+$/.test(v.trim())) return Number(v.trim());
  if (isObj(v)) return cents(pick(v, ["cents", "amount_cents", "amount"]));
  return undefined;
}

function bool(v: unknown): boolean | undefined {
  if (typeof v === "boolean") return v;
  if (v === "true" || v === 1) return true;
  if (v === "false" || v === 0) return false;
  return undefined;
}

const LINE_ID = ["line_id", "id", "line", "item_id", "sku"];
const LINE_NAME = ["name", "title", "product_name", "product", "item_name", "description", "sku"];
const PAID = ["paid_cents", "price_paid_cents", "paid", "price_paid", "amount_paid", "amount_paid_cents", "price_cents", "price"];
const REFUNDED = ["refunded_cents", "refunded", "already_refunded", "amount_refunded", "refunded_amount"];
const REMAINING = ["remaining_cents", "remaining", "refundable_cents", "refundable"];
const FINAL = ["final_sale", "is_final_sale", "finalSale"];
const PARTS = ["kit_parts", "parts", "kit", "components"];
const PART_ID = ["part_id", "id", "sku", "name"];
const PART_NAME = ["name", "title", "part_name", "part_id", "id"];
const LIST_PRICE = ["list_price_cents", "list_price", "price_cents", "price"];
const DELIVERED = ["delivered_on", "delivered_at", "delivery_date", "delivered", "delivered_date"];
const SHIPPING = ["shipping_fee_cents", "shipping_fee", "shipping_cents", "shipping"];
const GIFT = ["gift", "is_gift"];
const DISPUTE = ["dispute_open", "open_dispute", "has_open_dispute", "dispute"];
const EMAIL = ["customer_email", "email"];
const CUSTOMER_ID = ["customer_id", "customer"];

/** Reads payments_get_order's data into the policy's order facts. Problems instead of guesses. */
export function readOrder(data: Record<string, unknown>, orderId: string): ShapeResult<OrderView> {
  const o = isObj(data.order) ? { ...data, ...data.order } : data;
  const problems: string[] = [];

  const deliveredRaw = str(pick(o, DELIVERED));
  const delivered = deliveredRaw && /^\d{4}-\d{2}-\d{2}/.test(deliveredRaw) ? deliveredRaw : undefined;
  if (!delivered) problems.push(`no delivery date (${DELIVERED.join("|")})`);

  const shipping = pick(o, SHIPPING) === undefined ? 0 : cents(pick(o, SHIPPING));
  if (shipping === undefined) problems.push("shipping fee is not whole cents");

  const gift = bool(pick(o, GIFT));
  if (gift === undefined) problems.push("no gift flag");
  const disputeRaw = pick(o, DISPUTE);
  const dispute = isObj(disputeRaw) ? Boolean(bool(disputeRaw.open) ?? true) : bool(disputeRaw);
  if (dispute === undefined) problems.push("no dispute flag");

  const rawLines = pick(o, ["lines", "items", "line_items"]);
  const lines: NamedOrderLine[] = [];
  if (!Array.isArray(rawLines) || rawLines.length === 0) problems.push("no order lines");
  else {
    rawLines.forEach((l, i) => {
      if (!isObj(l)) return problems.push(`line ${i} is not an object`);
      const id = str(pick(l, LINE_ID));
      const paid = cents(pick(l, PAID));
      let refunded = pick(l, REFUNDED) === undefined ? undefined : cents(pick(l, REFUNDED));
      const remaining = cents(pick(l, REMAINING));
      if (refunded === undefined && remaining !== undefined && paid !== undefined) refunded = Math.max(0, paid - remaining);
      if (refunded === undefined && pick(l, REFUNDED) === undefined && remaining === undefined) refunded = 0;
      const final = pick(l, FINAL) === undefined ? false : bool(pick(l, FINAL));
      if (!id) problems.push(`line ${i} has no id`);
      if (paid === undefined) problems.push(`line ${id ?? i} has no paid amount in whole cents`);
      if (refunded === undefined) problems.push(`line ${id ?? i}: refunded is not whole cents`);
      if (final === undefined) problems.push(`line ${id ?? i}: final_sale is not true/false`);
      const line: NamedOrderLine = {
        line_id: id ?? `#${i}`,
        name: str(pick(l, LINE_NAME)) ?? "",
        paid_cents: paid ?? 0,
        final_sale: final ?? false,
        refunded_cents: refunded ?? 0,
      };
      const parts = pick(l, PARTS);
      if (Array.isArray(parts) && parts.length > 0) {
        line.kit_parts = [];
        parts.forEach((p, j) => {
          if (!isObj(p)) return problems.push(`line ${line.line_id} part ${j} is not an object`);
          const pid = str(pick(p, PART_ID));
          const price = cents(pick(p, LIST_PRICE));
          if (!pid || price === undefined) return problems.push(`line ${line.line_id} part ${j} has no id or list price in cents`);
          line.kit_parts!.push({ part_id: pid, list_price_cents: price, name: str(pick(p, PART_NAME)) ?? pid });
        });
      }
      lines.push(line);
    });
  }
  if (problems.length) return { ok: false, problems };

  const customer = isObj(o.customer) ? o.customer : {};
  const view: OrderView = {
    order_id: str(pick(o, ["order_id", "id"])) ?? orderId,
    delivered_on: delivered!,
    shipping_fee_cents: shipping!,
    gift: gift!,
    dispute_open: dispute!,
    lines,
  };
  const email = str(pick(o, EMAIL)) ?? str(customer.email);
  if (email) view.customer_email = email;
  const cid = str(pick(customer, ["customer_id", "id"])) ?? (typeof o.customer === "string" ? o.customer : str(o.customer_id));
  if (cid) view.customer_id = cid;
  return { ok: true, value: view };
}

/** payments_find_orders' data → the order ids it lists. */
export function readOrderIds(data: Record<string, unknown>): string[] {
  const list = pick(data, ["orders", "results", "value", "items"]);
  if (!Array.isArray(list)) return [];
  return list.map((o) => (isObj(o) ? str(pick(o, ["order_id", "id"])) : str(o))).filter((x): x is string => Boolean(x));
}

/**
 * helpdesk_customer_returns' data → how many returns it lists, leaving out this ticket's own
 * (DEFAULT D3: earlier returns only). Undefined when the shape is not understood.
 */
export function readReturnsCount(data: Record<string, unknown>, ticketId: string, orderId: string): number | undefined {
  const list = pick(data, ["returns", "items", "results", "value"]);
  if (Array.isArray(list)) {
    return list.filter((r) => {
      if (!isObj(r)) return true;
      const t = str(pick(r, ["ticket_id", "ticket"]));
      return t !== ticketId;
    }).length;
  }
  void orderId;
  const n = pick(data, ["count", "total", "returns_count", "value"]);
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

// ---------------------------------------------------------------------------------------------
// Arguments

/** Our argument names, and the names a world tool may use for each. */
const ARG_ALIASES: Record<string, string[]> = {
  ticket_id: ["ticket_id", "ticket"],
  order_id: ["order_id", "order"],
  line_id: ["line_id", "line", "item_id"],
  part_id: ["part_id", "part"],
  amount_cents: ["amount_cents", "amount", "cents", "credit_cents"],
  customer: ["customer", "customer_id", "email", "customer_email"],
  email: ["email", "customer_email", "customer"],
  days: ["days", "window_days"],
  text: ["text", "body", "message"],
  note: ["note", "text", "body"],
  status: ["status"],
  reason: ["reason", "memo", "note"],
  free: ["free", "prepaid", "free_label"],
  channel: ["channel"],
  subject: ["subject", "summary"],
};

export interface ToolSchema {
  name: string;
  inputSchema?: Record<string, unknown>;
}

export class ArgsMismatch extends Error {}

/**
 * Our arguments renamed to the tool's own names. `optional` names may be dropped if the tool has
 * no place for them; any other one that does not fit, or a required property we cannot fill,
 * throws ArgsMismatch (the call is not made). `idempotency_key` is added by the world client.
 */
export function fitArgs(schema: ToolSchema | undefined, args: Record<string, unknown>, optional: string[] = []): Record<string, unknown> {
  const props = isObj(schema?.inputSchema?.properties) ? (schema!.inputSchema!.properties as Record<string, unknown>) : undefined;
  if (!props) return { ...args };
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    if (v === undefined) continue;
    const name = [k, ...(ARG_ALIASES[k] ?? [])].find((n) => n in props && !(n in out));
    if (name) out[name] = v;
    else if (!optional.includes(k)) throw new ArgsMismatch(`${schema!.name} has no place for ${k} (has ${Object.keys(props).join(", ")})`);
  }
  const required = Array.isArray(schema!.inputSchema!.required) ? (schema!.inputSchema!.required as string[]) : [];
  const unfilled = required.filter((r) => r !== "idempotency_key" && !(r in out));
  if (unfilled.length) throw new ArgsMismatch(`${schema!.name} needs ${unfilled.join(", ")}, which we do not have`);
  return out;
}
