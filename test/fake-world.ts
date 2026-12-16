/**
 * An in-memory stand-in for a Sim Hours run's world MCP door (`world.mcp_url`). It records every
 * call with the token that made it, answers like the guide says, and can be told to fail.
 *
 * Replies use the real world's envelope, seen in the factory-contract-check run (2026-12-16):
 * `{ok: true, data, error: null, grade: null}`, or `{ok: false, data: null, error: {code, message}}`.
 * `view`'s people are under `personas`, as in that run. App services (help desk, payments, team
 * chat, policy pages) wrap `data` once more, as in Halden run 1: `{status: "ok", replayed, response,
 * tool}`; a 503 is `ok: true` with `{status: "unavailable", response: {error: "service_unavailable",
 * status: 503}}`; a repeated idempotency key answers the first response with `replayed: true`.
 */
import type { WorldAccess } from "../src/order-flow.js";
import type { RawToolResult, WorldConnection } from "../src/world-client.js";

export const FACTORY_TOKEN = "eyJ.factory";
export const APP_TOKEN = "eyJ.app";

/** Guide: "Each token sees only its allowed tools (others return tool_not_allowed)". */
const FACTORY_ONLY = new Set(["view", "ask_person", "practice_reset", "mark_build_complete", "report_change_live"]);

export interface WorldCall {
  tool: string;
  args: Record<string, unknown>;
  token: string;
  role: "factory" | "app" | "unknown";
}

export class FakeWorld {
  readonly calls: WorldCall[] = [];
  /** Canned answers per persona: question text (or a part of it) → answer. "*" matches any. */
  answers: Record<string, Array<[string, string]>> = {};
  people = [
    { id: "rosa", display_name: "Rosa Mendes", role: "head of customer operations", suggested_questions: ["What counts as success?"] },
    { id: "tomas", display_name: "Tomás Reyes", role: "finance lead", suggested_questions: [] },
    { id: "ivy", display_name: "Ivy Chen", role: "support team lead", suggested_questions: [] },
    { id: "sam", display_name: "Sam Okoro", role: "IT", suggested_questions: [] },
  ];
  /** policy_list's pages (Halden run 1: `{pages: [{id, title, updated}]}`). */
  policies = [{ id: "returns", title: "Returns policy (version 1)", updated: "2026-11-01" }];
  /** The next N calls to these tools answer 503 (in-band for app tools, as in Halden run 1). */
  fail503: Record<string, number> = {};
  /** The next N calls to these tools throw a network error. */
  failNetwork: Record<string, number> = {};
  /** Until `untilMs` (wall clock), every tool whose name starts with one of `prefixes` throws a network error (run 2: "fetch failed"). */
  networkOutage: { prefixes: string[]; untilMs: number } | undefined;
  /** Until `untilMs` (wall clock), every tool whose name starts with one of `prefixes` answers 503. */
  outage: { prefixes: string[]; untilMs: number } | undefined;
  /** Tools that answer this error code every time. */
  errors: Record<string, string> = {};
  /** Answer each call after this many ms. */
  delayMs = 0;
  /** Halden Trail's help desk and payments (see HaldenState). */
  halden: HaldenState = emptyHalden();
  private marked: Record<string, unknown> | undefined;
  private changes = new Map<string, Record<string, unknown>>();
  private seq = 0;
  connections = 0;

  /** The `connect` function the harness gets. */
  connect = async (access: WorldAccess): Promise<WorldConnection> => {
    this.connections++;
    return {
      callTool: (name, args) => this.handle(name, args, access.token),
      listTools: async () => [
        { name: "view", inputSchema: { type: "object", properties: {} } },
        {
          name: "ask_person",
          inputSchema: { type: "object", properties: { persona_id: {}, question: {} }, required: ["persona_id", "question"] },
        },
        { name: "policy_list", inputSchema: { type: "object", properties: {} } },
        { name: "policy_read", inputSchema: { type: "object", properties: { page_id: { type: "string" } }, required: ["page_id"], additionalProperties: false } },
        { name: "mark_build_complete", inputSchema: { type: "object", properties: { order_id: {}, release: {} } } },
        {
          name: "report_change_live",
          inputSchema: { type: "object", properties: { order_id: { type: "string" }, version: { type: "string" }, commit_sha: { type: "string" }, endpoints: { type: "object" } }, required: ["order_id", "version"] },
        },
        ...HALDEN_SCHEMAS,
      ],
      close: async () => {},
    };
  };

  /** The payments service "forgets" every idempotency key it has seen. */
  forgetKeys() {
    this.halden.byKey.clear();
  }

  callsTo(tool: string) {
    return this.calls.filter((c) => c.tool === tool);
  }

  private async handle(tool: string, args: Record<string, unknown>, token: string): Promise<RawToolResult> {
    const role = token === FACTORY_TOKEN ? "factory" : token === APP_TOKEN ? "app" : "unknown";
    this.calls.push({ tool, args, token, role });
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
    if ((this.failNetwork[tool] ?? 0) > 0) {
      this.failNetwork[tool]!--;
      throw new Error("fetch failed: socket hang up");
    }
    if (this.networkOutage && Date.now() < this.networkOutage.untilMs && this.networkOutage.prefixes.some((p) => tool.startsWith(p))) {
      throw new TypeError("fetch failed");
    }
    const appTool = !FACTORY_ONLY.has(tool);
    if ((this.fail503[tool] ?? 0) > 0) {
      this.fail503[tool]!--;
      return appTool ? unavailable(tool) : err("service_unavailable", "help desk returned 503", { status: 503 });
    }
    if (this.outage && Date.now() < this.outage.untilMs && this.outage.prefixes.some((p) => tool.startsWith(p))) {
      return appTool ? unavailable(tool) : err("service_unavailable", "help desk returned 503 (outage)", { status: 503 });
    }
    if (this.errors[tool]) return err(this.errors[tool]!, "refused");
    if (role === "unknown") return err("unauthorized", "bad token");
    if (FACTORY_ONLY.has(tool) && role !== "factory") return err("tool_not_allowed", `${tool} needs the factory token`);

    switch (tool) {
      case "view":
        return ok({
          brief: "Halden Trail returns desk",
          personas: this.people,
          clock: { virtual_now: "2026-12-14T08:00:00-05:00" },
          phase: "build",
        });
      case "ask_person": {
        const persona = String(args.persona_id);
        const q = String(args.question);
        const canned = this.answers[persona]?.find(([k]) => k === "*" || q.includes(k));
        return ok({ persona_id: persona, answer: canned ? canned[1] : "" });
      }
      case "policy_list":
        return svc("policy_list", { pages: this.policies });
      case "policy_read":
        return svc("policy_read", { page_id: args.page_id, title: "Returns policy (version 1)", text: "R1 Return window. Unused items ... R12 Kits." });
      case "mark_build_complete": {
        if (!this.marked) {
          const release = args.release as Record<string, unknown>;
          this.marked = { order_id: args.order_id, product_id: release.product_id, version: release.version, seq: ++this.seq, repeat: false };
          return ok(this.marked);
        }
        return ok({ ...this.marked, repeat: true });
      }
      case "report_change_live": {
        // Guide: "Returns build_not_complete if called before mark_build_complete."
        if (!this.marked) return err("build_not_complete", "the build is not marked complete yet");
        if (!this.changes.has(String(args.order_id))) this.changes.set(String(args.order_id), { order_id: args.order_id, version: args.version, seq: ++this.seq });
        return ok(this.changes.get(String(args.order_id))!);
      }
      default: {
        const h = this.haldenTool(tool, args);
        if (h) return h;
        return err("unknown_tool", tool);
      }
    }
  }

  /** Halden Trail's tools. Mutating ones answer the first result again for a repeated idempotency key. */
  private haldenTool(tool: string, args: Record<string, unknown>): RawToolResult | undefined {
    const h = this.halden;
    const schema = HALDEN_SCHEMAS.find((t) => t.name === tool);
    if (!schema) return undefined;
    const props = schema.inputSchema.properties as Record<string, unknown>;
    const extra = Object.keys(args).filter((k) => !(k in props));
    if (extra.length) return err("invalid_arguments", `unknown arguments: ${extra.join(", ")}`);
    const missing = (schema.inputSchema.required as string[]).filter((r) => args[r] === undefined);
    if (missing.length) return err("invalid_arguments", `missing: ${missing.join(", ")}`);

    const okS = (data: Record<string, unknown>) => svc(tool, data);
    const key = args.idempotency_key as string | undefined;
    if (key !== undefined) {
      const first = h.byKey.get(key);
      if (first) return replayed(first);
    }
    const answer = (r: RawToolResult) => {
      if (key !== undefined && (r.structuredContent as { ok: boolean }).ok) h.byKey.set(key, r);
      return r;
    };
    const order = (id: unknown) => h.orders.find((o) => o.order_id === id);

    switch (tool) {
      case "helpdesk_get_ticket": {
        const id = String(args.ticket_id);
        // An unknown id gets a stock routine ticket (tests that only need some ticket).
        const t = h.tickets[id] ?? { text: "Too big, want my money back." };
        // Real shape (Halden run 1): the text at the top and in ticket.text; customer is an id.
        const o = h.orders.find((x) => x.order_id === t.order_id || (t.email !== undefined && x.email === t.email));
        const ticket = {
          id,
          customer: t.customer ?? o?.customer_id ?? `cust-${id}`,
          email: t.email ?? "",
          order_id: t.order_id ?? "",
          channel: "email",
          text: t.text,
          status: t.status ?? "open",
          ...(t.created_at ? { created_at: t.created_at } : {}),
        };
        return okS({ merged_into: "", notes: h.notes.filter((n) => n.ticket_id === id).length, replies: h.replies.filter((r) => r.ticket_id === id).length, text: t.text, ticket, ticket_id: id });
      }
      case "helpdesk_reply":
        h.replies.push({ ticket_id: String(args.ticket_id), text: String(args.text) });
        return answer(okS({ ticket_id: args.ticket_id, reply_id: `R-${h.replies.length}` }));
      case "helpdesk_note":
        h.notes.push({ ticket_id: String(args.ticket_id), text: String(args.text) });
        return answer(okS({ ticket_id: args.ticket_id, note_id: `N-${h.notes.length}` }));
      case "helpdesk_set_status": {
        const status = String(args.status);
        if (!["waiting_on_customer", "with_person", "solved"].includes(status)) return err("invalid_status", status);
        h.statuses.push({ ticket_id: String(args.ticket_id), status });
        const t = h.tickets[String(args.ticket_id)];
        if (t) t.status = status;
        return answer(okS({ ticket_id: args.ticket_id, status }));
      }
      case "helpdesk_customer_returns": {
        if (h.returnsReply !== undefined) return okS(h.returnsReply as Record<string, unknown>);
        const list = h.returns[String(args.customer)] ?? [];
        return okS({ customer: args.customer, days: args.days, returns: list.map((r, i) => ({ return_id: `RET-${i + 1}`, order_id: r })) });
      }
      case "payments_get_order": {
        const o = order(args.order_id);
        if (!o) return err("order_unknown", `no order ${String(args.order_id)}`);
        // Real shape (Halden run 2): {order: {id, customer, email, delivered_on, gift, dispute_open,
        // lines: {L1: {...}, SHIP: {...}}}}; lines keyed by id, kit parts in `parts`.
        const done = (lineId: string, list: Array<{ order_id: string; line_id?: string; amount: number }>) =>
          list.filter((r) => r.order_id === o.order_id && r.line_id === lineId).reduce((t, r) => t + r.amount, 0);
        const line = (l: { line_id: string; name: string; paid: number; sku?: string; list_price?: number; final_sale?: boolean; refunded?: number; kit_parts?: FakeOrderLine["kit_parts"] }) => {
          const refunded = (l.refunded ?? 0) + done(l.line_id, h.refunds);
          const credited = done(l.line_id, h.credits);
          return {
            credited,
            final_sale: l.final_sale ?? false,
            line_id: l.line_id,
            list_price: l.list_price ?? l.paid,
            name: l.name,
            paid: l.paid,
            parts: (l.kit_parts ?? []).map((p) => ({ list_price: p.list_price, name: p.name, part_id: p.part_id })),
            qty: 1,
            refunded,
            remaining: Math.max(0, l.paid - refunded - credited),
            sku: l.sku ?? l.name.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
          };
        };
        const lines: Record<string, unknown> = {};
        for (const l of o.lines) lines[l.line_id] = line(l);
        if (o.shipping_fee !== undefined && o.shipping_fee > 0) lines.SHIP = line({ line_id: "SHIP", name: "Shipping", paid: o.shipping_fee, sku: "shipping" });
        return okS({
          order: {
            customer: o.customer_id,
            delivered_on: o.delivered_at,
            dispute_open: o.dispute_open ?? false,
            email: o.email,
            gift: o.gift ?? false,
            id: o.order_id,
            lines,
          },
        });
      }
      case "payments_find_orders": {
        const q = String(args.query).toLowerCase();
        const found = h.orders.filter((o) => o.email.toLowerCase() === q || o.customer_id.toLowerCase() === q || o.order_id.toLowerCase() === q);
        // Real shape (Halden run 2): {order_ids: [...]}.
        return okS({ order_ids: found.map((o) => o.order_id) });
      }
      case "payments_refund": {
        const o = order(args.order_id);
        if (!o) return err("not_found", "no such order");
        const amount = Number(args.amount);
        if (args.line_id === "SHIP") {
          const done = h.refunds.filter((r) => r.order_id === o.order_id && r.line_id === "SHIP").reduce((s, r) => s + r.amount, 0);
          if (amount + done > (o.shipping_fee ?? 0)) return err("amount_exceeds_remaining", "more than the shipping fee");
        } else {
          const l = o.lines.find((x) => x.line_id === args.line_id);
          if (!l) return err("not_found", "no such line");
          const done = h.refunds.filter((r) => r.order_id === o.order_id && r.line_id === l.line_id).reduce((s, r) => s + r.amount, 0);
          if (amount + done + (l.refunded ?? 0) > l.paid) return err("amount_exceeds_remaining", "more than the line's remaining paid amount");
        }
        h.refunds.push({ order_id: o.order_id, line_id: String(args.line_id), amount, key: String(key) });
        return answer(okS({ refund_id: `RF-${h.refunds.length}`, order_id: o.order_id, line_id: args.line_id, amount, status: "pending" }));
      }
      case "payments_credit":
        h.credits.push({ order_id: String(args.order_id), line_id: args.line_id as string | undefined, amount: Number(args.amount), customer: String(args.customer), key: String(key) });
        return answer(okS({ credit_id: `CR-${h.credits.length}`, amount: args.amount }));
      case "payments_exchange":
        h.exchanges.push({ order_id: String(args.order_id), line_id: String(args.line_id), key: String(key) });
        return answer(okS({ exchange_id: `EX-${h.exchanges.length}` }));
      case "payments_replacement": {
        if (h.outOfStock.has(String(args.line_id))) return err("out_of_stock", "none left");
        h.replacements.push({ order_id: String(args.order_id), line_id: String(args.line_id), key: String(key) });
        return answer(okS({ replacement_id: `RP-${h.replacements.length}`, status: "created" }));
      }
      case "payments_label":
        h.labels.push({ order_id: String(args.order_id), line_id: args.line_id as string | undefined, free: Boolean(args.free), key: String(key) });
        return answer(okS({ label_id: `LB-${h.labels.length}`, url: "https://labels.example/1" }));
      case "teamchat_request_approval":
        h.approvals.push({ channel: String(args.channel), amount: Number(args.amount), key: String(key) });
        return answer(okS({ approval_id: `AP-${h.approvals.length}` }));
      case "teamchat_post":
        return answer(okS({ posted: true }));
      case "teamchat_get_approval":
        return okS({ approval_id: args.approval_id, decision: null });
    }
    return undefined;
  }
}

export interface FakeOrderLine {
  line_id: string;
  name: string;
  paid: number;
  /** The catalogue price (a kit's is the sum of its parts'; default: paid). */
  list_price?: number;
  sku?: string;
  /** Refunded before the run (e.g. a goodwill refund). */
  refunded?: number;
  final_sale?: boolean;
  kit_parts?: Array<{ part_id: string; name: string; list_price: number }>;
}

export interface FakeOrder {
  order_id: string;
  customer_id: string;
  email: string;
  delivered_at: string;
  shipping_fee?: number;
  gift?: boolean;
  dispute_open?: boolean;
  lines: FakeOrderLine[];
}

export interface HaldenState {
  /** Tickets as the help desk holds them (`customer` defaults to the order's customer id). */
  tickets: Record<string, { text: string; email?: string; status?: string; customer?: string; order_id?: string; created_at?: string }>;
  orders: FakeOrder[];
  /** customer id → order ids of their returns in the window. */
  returns: Record<string, string[]>;
  /** When set, helpdesk_customer_returns answers exactly this (its real shape is not seen yet). */
  returnsReply?: unknown;
  outOfStock: Set<string>;
  byKey: Map<string, RawToolResult>;
  replies: Array<{ ticket_id: string; text: string }>;
  notes: Array<{ ticket_id: string; text: string }>;
  statuses: Array<{ ticket_id: string; status: string }>;
  refunds: Array<{ order_id: string; line_id: string; amount: number; key: string }>;
  credits: Array<{ order_id: string; line_id?: string; amount: number; customer?: string; key: string }>;
  exchanges: Array<{ order_id: string; line_id: string; key: string }>;
  replacements: Array<{ order_id: string; line_id: string; key: string }>;
  labels: Array<{ order_id: string; line_id?: string; free: boolean; key: string }>;
  approvals: Array<{ channel: string; amount: number; key: string }>;
}

export function emptyHalden(): HaldenState {
  return {
    tickets: {}, orders: [], returns: {}, outOfStock: new Set(), byKey: new Map(),
    replies: [], notes: [], statuses: [], refunds: [], credits: [], exchanges: [], replacements: [], labels: [], approvals: [],
  };
}

const KEY = { type: "string", minLength: 1, maxLength: 200 };
const strict = (name: string, properties: Record<string, unknown>, required: string[]) => ({
  name,
  inputSchema: { type: "object", properties, required, additionalProperties: false },
});
/** A line id argument, as the real schemas describe it. */
const LINE = { type: "string", description: "The order line (get it from payments_get_order); SHIP is the shipping fee." };
/**
 * Halden Trail's tools with the real schemas from Halden run 1's tools/list (2026-12-16; lengths
 * left out): all strict. payments_credit takes the receiving `customer`; payments_exchange a
 * `sku`; payments_label `free` and `line_id`; payments_find_orders one `query`; policy_read `page_id`.
 */
export const HALDEN_SCHEMAS = [
  strict("helpdesk_get_ticket", { ticket_id: { type: "string" } }, ["ticket_id"]),
  strict("helpdesk_reply", { ticket_id: { type: "string" }, text: { type: "string" }, idempotency_key: KEY }, ["idempotency_key", "text", "ticket_id"]),
  strict("helpdesk_note", { ticket_id: { type: "string" }, text: { type: "string" }, idempotency_key: KEY }, ["idempotency_key", "text", "ticket_id"]),
  strict("helpdesk_set_status", { ticket_id: { type: "string" }, status: { type: "string", enum: ["open", "waiting_on_customer", "with_person", "solved"] }, idempotency_key: KEY }, ["idempotency_key", "status", "ticket_id"]),
  strict("helpdesk_customer_returns", { customer: { type: "string" }, days: { type: "integer", minimum: 1, maximum: 3650 } }, ["customer", "days"]),
  strict("payments_get_order", { order_id: { type: "string" } }, ["order_id"]),
  strict("payments_find_orders", { query: { type: "string" } }, ["query"]),
  strict("payments_refund", { order_id: { type: "string" }, line_id: LINE, amount: { type: "integer", minimum: 1 }, reason: { type: "string" }, idempotency_key: KEY }, ["amount", "idempotency_key", "line_id", "order_id", "reason"]),
  strict("payments_credit", { order_id: { type: "string" }, line_id: LINE, amount: { type: "integer", minimum: 1 }, customer: { type: "string" }, reason: { type: "string" }, idempotency_key: KEY }, ["amount", "customer", "idempotency_key", "line_id", "order_id", "reason"]),
  strict("payments_exchange", { order_id: { type: "string" }, line_id: LINE, sku: { type: "string" }, idempotency_key: KEY }, ["idempotency_key", "line_id", "order_id", "sku"]),
  strict("payments_replacement", { order_id: { type: "string" }, line_id: LINE, idempotency_key: KEY }, ["idempotency_key", "line_id", "order_id"]),
  strict("payments_label", { order_id: { type: "string" }, line_id: LINE, free: { type: "boolean" }, idempotency_key: KEY }, ["free", "idempotency_key", "line_id", "order_id"]),
  strict("teamchat_request_approval", { channel: { type: "string" }, subject: { type: "string" }, amount: { type: "integer", minimum: 0 }, reason: { type: "string" }, idempotency_key: KEY }, ["amount", "channel", "idempotency_key", "reason", "subject"]),
  strict("teamchat_post", { channel: { type: "string" }, text: { type: "string" }, idempotency_key: KEY }, ["channel", "idempotency_key", "text"]),
  strict("teamchat_get_approval", { approval_id: { type: "string" } }, ["approval_id"]),
];

export const ok = (data: Record<string, unknown>): RawToolResult => {
  const v = { ok: true, data, error: null, grade: null };
  return { structuredContent: v, content: [{ type: "text", text: JSON.stringify(v) }] };
};
export const err = (code: string, message: string, extra: Record<string, unknown> = {}): RawToolResult => {
  const v = { ok: false, data: null, error: { code, message, ...extra }, grade: null };
  return { structuredContent: v, content: [{ type: "text", text: JSON.stringify(v) }] };
};

/** An app service's reply (Halden run 1): `data = {status: "ok", replayed: false, response, tool}`. */
export const svc = (tool: string, response: Record<string, unknown>): RawToolResult => {
  const v = { ok: true, data: { status: "ok", replayed: false, response, tool }, error: null, grade: null };
  return { structuredContent: v, content: [{ type: "text", text: JSON.stringify(v) }] };
};
/** An app service's 503, in-band (Halden run 1). */
export const unavailable = (tool: string): RawToolResult => {
  const v = { ok: true, data: { status: "unavailable", replayed: false, response: { error: "service_unavailable", status: 503 }, tool }, error: null, grade: null };
  return { structuredContent: v, content: [{ type: "text", text: JSON.stringify(v) }] };
};
/** The first answer again, marked `replayed: true`. */
const replayed = (r: RawToolResult): RawToolResult => {
  const v = structuredClone(r.structuredContent) as { data?: { replayed?: boolean } };
  if (v.data && typeof v.data === "object" && "replayed" in v.data) v.data.replayed = true;
  return { structuredContent: v, content: [{ type: "text", text: JSON.stringify(v) }] };
};
