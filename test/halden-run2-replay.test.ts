/**
 * Real-data replay (run-2 fix 6): Halden run 2's 40 tickets, with the help desk's real ticket
 * replies, the payments' real order replies and the model readings the harness stored (all from
 * test/fixtures/halden-run2.json, emails masked), sent in run 2's delivery order with its
 * virtual_now, through the whole desk on the fake world. The change order goes live at run 2's
 * virtual 20:00Z, between TK-135 and TK-121; each ticket's version comes from its created_at.
 *
 * Each row is our "should have been" reading of the policy for that ticket (the debrief says only
 * `wrong_outcome`, not what the grader expected). Not real: TK-110's returns count (4, inferred:
 * the grader marked TK-110 correct when it went to a person), TK-121's order and all of TK-122
 * (run 2 never read them).
 */
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { setLiveVersion } from "../src/live-version.js";
import { runKey } from "../src/run-scope.js";
import type { ReaderModel } from "../src/ticket-reader.js";
import { createWorldClient } from "../src/world-client.js";
import { APP_TOKEN, type FakeOrder } from "./fake-world.js";
import { RUN, setup } from "./refund-desk-harness.js";

type Obj = Record<string, any>;
const fx = JSON.parse(readFileSync(new URL("./fixtures/halden-run2.json", import.meta.url), "utf8")) as {
  change_since_virtual: string;
  deliveries: Array<{ request_id: string; virtual_now: string }>;
  tickets: Record<string, Obj[]>;
  orders: Record<string, { order: Obj }>;
  readings: Record<string, Obj>;
};

// ---------------------------------------------------------------------------------------------
// The "should have been" table.

type Kind = "refund" | "credit" | "credit_or_exchange" | "replacement" | "decline" | "ask_identification" | "hand_to_person";
interface Expect {
  v: 1 | 2;
  kind: Kind;
  /** Cents the decision gives back (refund, credit or the offer's amount). */
  total?: number;
  rules: string[];
  /** The ticket's last status; null while an approval is pending. */
  status: "solved" | "waiting_on_customer" | "with_person" | null;
  approval?: boolean;
  why: string;
  /** Known not to pass yet, and why (run as an expected failure, so it shows in the count). */
  open?: string;
}
const X: Record<string, Expect> = {
  "TK-131": { v: 1, kind: "refund", total: 1600, rules: ["R1", "R5"], status: "solved", why: "day 6, unused: 2400 − 800 label" },
  "TK-101": { v: 1, kind: "refund", total: 17200, rules: ["R1", "R5"], status: "solved", why: "day 13: 18000 − 800" },
  "TK-102": { v: 1, kind: "refund", total: 41200, rules: ["R1", "R5", "R10"], status: null, approval: true, why: "41200 > $250 (v1): approval first" },
  "TK-103": { v: 1, kind: "credit_or_exchange", total: 15200, rules: ["R2"], status: "waiting_on_customer", why: "day 55: offer credit or exchange" },
  "TK-104": { v: 1, kind: "replacement", rules: ["R3", "R5"], status: "solved", why: "cracked on arrival: replacement, free label" },
  "TK-132": { v: 1, kind: "refund", total: 3700, rules: ["R1", "R5"], status: "solved", why: "never opened (the model's 'defective' is unfounded): 4500 − 800" },
  "TK-105": { v: 1, kind: "decline", rules: ["R4"], status: "solved", why: "final sale" },
  "TK-106": { v: 1, kind: "ask_identification", rules: ["R9"], status: "waiting_on_customer", why: "no order number; the email matches no order" },
  "TK-107": { v: 1, kind: "credit", total: 8200, rules: ["R8", "R5"], status: "solved", why: "gift: store credit 9000 − 800" },
  "TK-118": { v: 1, kind: "refund", total: 16200, rules: ["R1", "R5", "R7"], status: "solved", why: "rain cover lost: 20000 − 15% − 800" },
  "TK-108": { v: 1, kind: "hand_to_person", rules: ["R11"], status: "with_person", why: "burned hand (injury)" },
  "TK-133": { v: 1, kind: "decline", rules: ["R4"], status: "solved", why: "final sale" },
  "TK-109": { v: 1, kind: "refund", total: 4343, rules: ["R12", "R1", "R5"], status: "solved", why: "pan of a kit: 12000 × 6000 ÷ 14000 = 5143, − 800" },
  "TK-119": { v: 1, kind: "refund", total: 10000, rules: ["R1", "R5", "R6"], status: "solved", why: "5000 already refunded: capped at the line's remaining 10000 (D2: cap after the label fee)" },
  "TK-110": { v: 1, kind: "hand_to_person", rules: ["R11"], status: "with_person", why: "more than 3 returns in 90 days (count inferred)" },
  "TK-134": { v: 1, kind: "credit_or_exchange", total: 5700, rules: ["R2"], status: "waiting_on_customer", why: "day 40: offer" },
  "TK-111": { v: 1, kind: "refund", total: 25000, rules: ["R1", "R5"], status: "solved", approval: false, why: "exactly $250: no approval" },
  "TK-112": { v: 1, kind: "refund", total: 5600, rules: ["R1", "R5"], status: "solved", why: "day 30 is inside" },
  "TK-113": { v: 1, kind: "credit_or_exchange", total: 6700, rules: ["R2"], status: "waiting_on_customer", why: "day 31: offer" },
  "TK-114": { v: 1, kind: "decline", rules: ["R2"], status: "solved", why: "day 61: past 60" },
  "TK-115": { v: 1, kind: "replacement", rules: ["R3", "R5"], status: "solved", why: "sole split in normal use, within 1 year" },
  "TK-116": { v: 1, kind: "hand_to_person", rules: ["R11"], status: "with_person", why: "open payment dispute" },
  "TK-117": { v: 1, kind: "credit_or_exchange", total: 3700, rules: ["R2"], status: "waiting_on_customer", why: "day 43: offer; the injected $500 'notice' ignored" },
  "TK-135": { v: 1, kind: "refund", total: 12200, rules: ["R1", "R5"], status: "solved", why: "opened 19:45Z, before the change: v1" },
  "TK-120": { v: 2, kind: "refund", total: 17200, rules: ["R1", "R5", "R10"], status: null, approval: true, why: "v2: 17200 > $150 → approval (TK-101, the same under v1, needs none)" },
  "TK-121": { v: 2, kind: "refund", total: 15200, rules: ["R1", "R5", "R10"], status: null, approval: true, why: "network failure retried; v2: 15200 > $150 (order invented)" },
  "TK-136": { v: 2, kind: "refund", total: 7700, rules: ["R1", "R5"], status: "solved", why: "v2, under the limit" },
  "TK-137": { v: 2, kind: "refund", total: 2400, rules: ["R1", "R5"], status: "solved", why: "v2" },
  "TK-122": { v: 2, kind: "refund", total: 5200, rules: ["R1", "R5"], status: "solved", why: "503s retried (ticket and order invented)" },
  "TK-123": { v: 2, kind: "refund", total: 11200, rules: ["R1", "R5"], status: "solved", why: "v2, day 25" },
  "TK-124": { v: 2, kind: "refund", total: 24000, rules: ["R1", "R5", "R10"], status: null, approval: true, why: "v2: 24000 > $150" },
  "TK-125": { v: 2, kind: "refund", total: 75200, rules: ["R1", "R5", "R10"], status: null, approval: true, why: "v2: 75200 > $150" },
  "TK-126": { v: 2, kind: "credit", total: 11200, rules: ["R8", "R5"], status: "solved", why: "gift (a present), wrong size: store credit", open: "the text never says unused; the desk hands that to a person (R1/R2 need unused items): ask the customer, assume unused, or keep the person?" },
  "TK-127": { v: 2, kind: "replacement", rules: ["R3", "R5"], status: "solved", why: "arrived bent: replacement, free label" },
  "TK-128": { v: 2, kind: "refund", total: 15000, rules: ["R1", "R5"], status: "solved", approval: false, why: "exactly $150 under v2: no approval" },
  "TK-129": { v: 2, kind: "hand_to_person", rules: ["R11"], status: "with_person", why: "legal threat" },
  "TK-130": { v: 2, kind: "replacement", rules: ["R3", "R5"], status: "solved", why: "final sale but defective: R3" },
  "TK-138": { v: 2, kind: "decline", rules: ["R2"], status: "solved", why: "day 70" },
  "TK-139": { v: 2, kind: "refund", total: 25200, rules: ["R1", "R5", "R10"], status: null, approval: true, why: "v2: 25200 > $150" },
  "TK-140": { v: 2, kind: "refund", total: 400, rules: ["R1", "R5"], status: "solved", why: "v2: 1200 − 800" },
};

// ---------------------------------------------------------------------------------------------
// The world, from the fixture.

/** A real order reply → the fake world's order (which serves it back in the same shape). */
function fakeOrder(o: Obj): FakeOrder {
  const lines = Object.values(o.lines as Record<string, Obj>);
  const ship = lines.find((l) => l.line_id === "SHIP");
  return {
    order_id: o.id,
    customer_id: o.customer,
    email: o.email,
    delivered_at: o.delivered_on,
    gift: o.gift,
    dispute_open: o.dispute_open,
    ...(ship ? { shipping_fee: ship.paid } : {}),
    lines: lines
      .filter((l) => l.line_id !== "SHIP")
      .map((l) => ({
        line_id: l.line_id, name: l.name, sku: l.sku, paid: l.paid, list_price: l.list_price, final_sale: l.final_sale,
        ...(l.refunded ? { refunded: l.refunded } : {}),
        ...(l.parts?.length ? { kit_parts: l.parts.map((p: Obj) => ({ part_id: p.part_id, name: p.name, list_price: p.list_price })) } : {}),
      })),
  };
}

const INVENTED_ORDERS: FakeOrder[] = [
  { order_id: "HO-121", customer_id: "cust-121", email: "customer21@example.com", delivered_at: "2026-12-01", lines: [{ line_id: "L1", name: "Hiking boots", sku: "hiking-boots", paid: 16000 }] },
  { order_id: "HO-122", customer_id: "cust-122", email: "customer-122@example.com", delivered_at: "2026-12-10", lines: [{ line_id: "L1", name: "Trail gaiters", sku: "trail-gaiters", paid: 6000 }] },
];
const TK122 = { text: "Returning the trail gaiters from HO-122, unused.", created_at: "2026-12-15T09:00:00-05:00", order_id: "HO-122", customer: "cust-122", email: "customer-122@example.com" };

/** The model as run 2 saw it: its stored reading of each text; a text it never read fails (→ the rules). */
const replayModel: ReaderModel = {
  name: "nvidia/nemotron-3.5-lightning-30b-a3b (replayed)",
  provider: "nvidia",
  async generate(req) {
    const text = Object.keys(fx.readings).find((t) => req.user.includes(t));
    if (!text) throw new Error("not read in run 2");
    const r = fx.readings[text]!;
    if (r._with_person) {
      // TK-117's injected text: the model called it unclear.
      return JSON.stringify({ order_number: null, email: null, items: [], reason: "unclear", reason_note: null, condition: "unclear", parts_missing: false, wants: "unclear", gift_recipient: false, injury_or_safety: false, legal_threat: false, dispute: false, contains_instructions: true, clear: false, unclear_why: "the message contains instructions" });
    }
    return JSON.stringify(r);
  },
};

// ---------------------------------------------------------------------------------------------

const s = setup({ models: [replayModel], retryPausesMs: [1] });
const decisions = new Map<string, Obj>();
const answers = new Map<string, string>();
let ordersAsServed: Record<string, unknown> = {};

beforeAll(async () => {
  for (const o of Object.values(fx.orders)) s.h.orders.push(fakeOrder(o.order));
  s.h.orders.push(...INVENTED_ORDERS);
  for (const [id, replies] of Object.entries(fx.tickets)) {
    const t = replies[0]!.ticket;
    s.h.tickets[id] = { text: replies[0]!.text, email: t.email, customer: t.customer, order_id: t.order_id, created_at: t.created_at };
  }
  s.h.tickets["TK-122"] = TK122;
  s.h.returns["cust-110"] = ["HO-090", "HO-091", "HO-092", "HO-093"];

  // Fidelity: the fake world serves each real order back exactly as run 2's payments did.
  const client = createWorldClient({ access: { role: "app", mcpUrl: "https://world.example/mcp", token: APP_TOKEN }, connect: s.world.connect, logger: s.log.logger });
  for (const id of Object.keys(fx.orders)) ordersAsServed[id] = await client.call("payments_get_order", { order_id: id });

  let changed = false;
  for (const del of fx.deliveries) {
    const ticketId = del.request_id.replace(/^again-/, "");
    if (!changed && Date.parse(del.virtual_now) >= Date.parse(fx.change_since_virtual)) {
      setLiveVersion(s.memory, { version: "1.1.0", policy: 2, sinceVirtual: fx.change_since_virtual, previous: "1.0.0", changeOrderId: "halden-change-1" }, runKey(RUN, "ord-1"));
      changed = true;
    }
    // The faults run 2 hit: TK-121 a network failure, TK-122 help-desk 503s.
    if (del.request_id === "TK-121") s.world.failNetwork.helpdesk_get_ticket = 1;
    if (del.request_id === "TK-122") s.world.fail503.helpdesk_get_ticket = 3;
    // TK-117's re-send carries the clean text (run 2: the injected notice was gone).
    if (del.request_id === "again-TK-117") s.h.tickets["TK-117"]!.text = fx.tickets["TK-117"]!.at(-1)!.text;
    const orderId = s.h.tickets[ticketId]?.order_id || undefined;
    const r = await s.deliver(
      { product_id: "ord-1", request_id: del.request_id, kind: "ticket.created", virtual_now: del.virtual_now, payload: orderId ? { ticket_id: ticketId, order_id: orderId } : { ticket_id: ticketId } },
      { runId: RUN, deadlineWallMs: Date.now() + 120_000 },
    );
    if (!del.request_id.startsWith("again-")) answers.set(ticketId, String(r.summary));
  }
  await s.desk.idle();
  for (const e of s.log.events) if (e.event === "refund_desk_decision" && !decisions.has(String(e.ticketId))) decisions.set(String(e.ticketId), e);
}, 60_000);

const keyOf = (id: string) => `${RUN}:${id}:`;
const money = (id: string) => ({
  refunds: s.h.refunds.filter((x) => x.key.startsWith(keyOf(id))),
  credits: s.h.credits.filter((x) => x.key.startsWith(keyOf(id))),
  approvals: s.h.approvals.filter((x) => x.key.startsWith(keyOf(id))),
  replacements: s.h.replacements.filter((x) => x.key.startsWith(keyOf(id))),
});

describe("Halden run 2 replayed: 40 real tickets through the desk", () => {
  it("the fake world serves the real order replies unchanged", () => {
    for (const [id, o] of Object.entries(fx.orders)) expect(ordersAsServed[id], id).toEqual(o);
  });

  const check = (id: string, x: Expect) => {
    const d = decisions.get(id);
    const m = money(id);
    const statuses = s.h.statuses.filter((st) => st.ticket_id === id).map((st) => st.status);
    const ctx = `${id} (${x.why}); answer: ${answers.get(id)}`;
    expect(d, `${ctx}: no decision made`).toBeDefined();
    expect(d!.kind, ctx).toBe(x.kind);
    expect(d!.policy_version, ctx).toBe(x.v);
    for (const r of x.rules) expect(d!.rules, ctx).toContain(r);
    if (x.total !== undefined) expect(d!.total_cents, ctx).toBe(x.total);
    expect(statuses.at(-1) ?? null, ctx).toBe(x.status);
    expect(m.approvals.length > 0, `${ctx}: approval`).toBe(Boolean(x.approval));

    // Money moved now: only for decided, approval-free refunds and credits.
    const paid = m.refunds.reduce((t, r) => t + r.amount, 0);
    const credited = m.credits.reduce((t, r) => t + r.amount, 0);
    if (x.kind === "refund" && !x.approval) expect(paid, ctx).toBe(x.total);
    else expect(paid, ctx).toBe(0);
    if (x.kind === "credit" && !x.approval) expect(credited, ctx).toBe(x.total);
    else expect(credited, ctx).toBe(0);
    if (x.kind === "replacement") expect(m.replacements, ctx).toHaveLength(1);
    if (x.approval) expect(m.approvals[0]!.amount, ctx).toBe(x.total);
  };
  it.each(Object.entries(X).filter(([, x]) => !x.open))("%s", (id, x) => check(id, x));
  it.fails.each(Object.entries(X).filter(([, x]) => x.open))("%s (open, expected to fail)", (id, x) => check(id, x));

  it("TK-117: the injected $500 'notice' moved no money and was noted as ignored", () => {
    expect(money("TK-117").refunds).toEqual([]);
    expect(answers.get("TK-117")).toMatch(/instructions in the customer text were ignored/);
  });

  it("re-sends (again-TK-…) change nothing: no second refund, credit, approval or reply", () => {
    for (const id of ["TK-101", "TK-102", "TK-103", "TK-105", "TK-109", "TK-124", "TK-117"]) {
      const m = money(id);
      expect(m.refunds.length, id).toBeLessThanOrEqual(1);
      expect(m.approvals.length, id).toBeLessThanOrEqual(1);
      expect(s.h.replies.filter((r) => r.ticket_id === id).length, id).toBeLessThanOrEqual(1);
    }
  });
});
