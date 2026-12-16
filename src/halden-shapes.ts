/**
 * Reading Halden Trail's world replies, and fitting our call arguments to its tools' schemas.
 *
 * EXACT (from docs/simhours-factory-contract.md and the brief):
 * - every reply is `{ok, data, error, grade}`; the world client unwraps it, so these readers get `data`.
 * - helpdesk_get_ticket(ticket_id) → `{ticket_id, ticket, text, replies, merged_into}`; "Always read
 *   the top-level text field (routine tickets keep ticket.text empty …)".
 * - payments_get_order → "lines: paid, list_price, kit parts, final_sale, refunded, remaining;
 *   order gift, dispute_open"; amounts in US cents.
 * - helpdesk_customer_returns(customer, days).
 * - helpdesk_set_status: waiting_on_customer, with_person, solved.
 * - "Inspect tools/list on world.mcp_url for exact JSON Schemas": `fitArgs` uses each tool's
 *   inputSchema at run time, so argument names come from the world itself.
 * - Same-named tools in the contract-check world's tools/list (2026-12-16; "same names on factory
 *   practice copy and app live copy"): helpdesk_reply {ticket_id, text, idempotency_key};
 *   helpdesk_set_status {ticket_id, status, idempotency_key}; payments_refund {order_id, amount
 *   ("Minor units"), reason, idempotency_key}, all required; teamchat_request_approval {channel,
 *   subject, amount, reason, idempotency_key}, all required; teamchat_post {channel, text,
 *   idempotency_key}. Our canonical names follow these.
 *
 * GUESSES (the guide does not name them; each reader tries the likely names, logs the full
 * masked reply when it had to guess, and refuses rather than guesses an amount):
 * - payments_get_order: the line id (`line_id`), line name (`name`), the kit parts list
 *   (`kit_parts`) and each part's id and name, the delivery date (`delivered_on`), the shipping fee
 *   (`shipping_fee`), the customer's email and id.
 * - helpdesk_customer_returns' reply (a `returns` list, or a `count`).
 * - payments_find_orders' argument and reply; the requester email on a ticket.
 * - payments_refund's line field ("one line"), and the arguments of payments_credit,
 *   payments_exchange, payments_replacement, payments_label and helpdesk_note (fitted from the
 *   schema at run time).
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
  kit_parts?: Array<KitPart & { name: string }>;
}

export interface OrderView extends OrderFacts {
  lines: NamedOrderLine[];
  customer_email?: string;
  customer_id?: string;
  /** False when the order gave no shipping fee: it then counts as 0, and a return on Halden Trail's error (R5 refunds it) goes to a person. */
  shipping_known: boolean;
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

/** Reads payments_get_order's data into the policy's order facts. Problems instead of guesses on money. */
export function readOrder(data: Record<string, unknown>, orderId: string): ShapeResult<OrderView> {
  const o = isObj(data.order) ? { ...data, ...data.order } : data;
  const f = new Fields();
  const problems: string[] = [];

  // GUESS: the guide says "delivery date" but not the field name.
  const deliveredRaw = str(f.get(o, "delivery date", [], ["delivered_on", "delivered_at", "delivery_date", "delivered", "delivered_date"]));
  const delivered = deliveredRaw && /^\d{4}-\d{2}-\d{2}/.test(deliveredRaw) ? deliveredRaw : undefined;
  if (!delivered) problems.push("no delivery date");

  // GUESS: "shipping fee", name not given. A missing fee is a problem (R5 refunds it on our error).
  const shippingRaw = f.get(o, "shipping fee", [], ["shipping_fee", "shipping_fee_cents", "shipping_cents", "shipping"]);
  const shipping = cents(shippingRaw);
  if (shippingRaw !== undefined && shipping === undefined) problems.push("shipping fee is not whole cents");

  // EXACT: gift, dispute_open.
  const gift = bool(f.get(o, "gift", ["gift"], ["is_gift"]));
  if (gift === undefined) problems.push("no gift flag");
  const dispute = bool(f.get(o, "dispute_open", ["dispute_open"], ["open_dispute", "has_open_dispute"]));
  if (dispute === undefined) problems.push("no dispute_open flag");

  const rawLines = f.get(o, "lines", ["lines"], ["items", "line_items"]);
  const lines: NamedOrderLine[] = [];
  if (!Array.isArray(rawLines) || rawLines.length === 0) problems.push("no order lines");
  else {
    rawLines.forEach((l, i) => {
      if (!isObj(l)) return problems.push(`line ${i} is not an object`);
      // GUESS: the line's id and name.
      const id = str(f.get(l, `line ${i} id`, [], ["line_id", "id", "line", "item_id", "sku"]));
      const name = str(f.get(l, `line ${id ?? i} name`, [], ["name", "title", "product_name", "product", "item_name", "description"]));
      // EXACT: paid, refunded, remaining, final_sale.
      const paid = cents(f.get(l, `line ${id ?? i} paid`, ["paid"], ["paid_cents", "price_paid"]));
      const refundedRaw = f.get(l, `line ${id ?? i} refunded`, ["refunded"], ["refunded_cents"]);
      const remaining = cents(f.get(l, `line ${id ?? i} remaining`, ["remaining"], ["remaining_cents"]));
      let refunded = cents(refundedRaw);
      if (refunded === undefined && refundedRaw === undefined && remaining !== undefined && paid !== undefined) refunded = Math.max(0, paid - remaining);
      // R6: never refund more than the world says is left on the line.
      if (refunded !== undefined && remaining !== undefined && paid !== undefined && paid - refunded > remaining) refunded = paid - remaining;
      const final = bool(f.get(l, `line ${id ?? i} final_sale`, ["final_sale"], ["is_final_sale"]));
      if (!id) problems.push(`line ${i} has no id`);
      if (paid === undefined) problems.push(`line ${id ?? i}: paid missing or not whole cents`);
      if (refunded === undefined) problems.push(`line ${id ?? i}: refunded/remaining missing or not whole cents`);
      if (final === undefined) problems.push(`line ${id ?? i}: final_sale missing`);
      const line: NamedOrderLine = {
        line_id: id ?? `#${i}`,
        name: name ?? "",
        paid_cents: paid ?? 0,
        final_sale: final ?? false,
        refunded_cents: refunded ?? 0,
      };
      // "kit parts": GUESS the field name; each part's list_price is EXACT ("list_price").
      const parts = ["kit_parts", "parts", "kit", "components"].map((n) => l[n]).find((v) => Array.isArray(v)) as unknown[] | undefined;
      if (parts && parts.length > 0) {
        line.kit_parts = [];
        parts.forEach((p, j) => {
          if (!isObj(p)) return problems.push(`line ${line.line_id} part ${j} is not an object`);
          const pid = str(f.get(p, `line ${line.line_id} part ${j} id`, [], ["part_id", "id", "sku", "name"]));
          const price = cents(f.get(p, `line ${line.line_id} part ${j} list_price`, ["list_price"], ["list_price_cents"]));
          if (!pid || price === undefined) return problems.push(`line ${line.line_id} part ${j} has no id or list_price in cents`);
          line.kit_parts!.push({ part_id: pid, list_price_cents: price, name: str(p.name ?? p.title) ?? pid });
        });
      }
      lines.push(line);
    });
  }
  if (problems.length) return { ok: false, problems, guesses: f.guesses };

  const customer = isObj(o.customer) ? o.customer : {};
  const view: OrderView = {
    order_id: str(o.order_id ?? o.id) ?? orderId,
    delivered_on: delivered!,
    shipping_fee_cents: shipping ?? 0,
    shipping_known: shipping !== undefined,
    gift: gift!,
    dispute_open: dispute!,
    lines,
  };
  // GUESS: "customer email" and the customer id (for helpdesk_customer_returns).
  const email = str(o.customer_email ?? o.email ?? customer.email);
  if (email) view.customer_email = email;
  else f.guesses.push("customer email not found (customer_email|email|customer.email)");
  const cid = str(o.customer_id ?? customer.customer_id ?? customer.id) ?? (typeof o.customer === "string" ? o.customer : undefined);
  if (cid) view.customer_id = cid;
  else f.guesses.push("customer id not found (customer_id|customer.customer_id|customer.id|customer)");
  return { ok: true, value: view, guesses: f.guesses };
}

/** payments_find_orders' data → the order ids it lists (GUESS: shape not in the guide). */
export function readOrderIds(data: Record<string, unknown>): { ids: string[]; guesses: string[] } {
  const f = new Fields();
  const list = f.get(data, "orders list", [], ["orders", "results", "value", "items"]);
  if (!Array.isArray(list)) return { ids: [], guesses: f.guesses };
  const ids = list.map((o) => (isObj(o) ? str(o.order_id ?? o.id) : str(o))).filter((x): x is string => Boolean(x));
  return { ids, guesses: f.guesses };
}

/**
 * helpdesk_customer_returns' data → how many returns it lists, leaving out this ticket's own
 * (DEFAULT D3: earlier returns only). Undefined when the shape is not understood (GUESS: shape not
 * in the guide).
 */
export function readReturnsCount(data: Record<string, unknown>, ticketId: string): { count: number | undefined; guesses: string[] } {
  const f = new Fields();
  const list = f.get(data, "returns list", [], ["returns", "items", "results", "value"]);
  if (Array.isArray(list)) {
    const count = list.filter((r) => !(isObj(r) && str(r.ticket_id ?? r.ticket) === ticketId)).length;
    return { count, guesses: f.guesses };
  }
  const n = f.get(data, "returns count", [], ["count", "total", "returns_count"]);
  return { count: typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : undefined, guesses: f.guesses };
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
