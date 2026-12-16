/**
 * Seam 1: the front door's `deliver` with the refund desk, the fake world (real reply envelope,
 * strict schemas) and the ticket reader on its keyword rules (no model key), or a stub reader.
 * Orders follow the brief's examples; virtual_now is Dec 14 unless a test says otherwise.
 */
import { describe, expect, it } from "vitest";
import type { DeliveryRecord } from "../src/deliver.js";
import { readOrder } from "../src/halden-shapes.js";
import { matchLines } from "../src/line-match.js";
import { hasComplaint, mapReading } from "../src/refund-desk.js";
import { idempotencyKey, runKey } from "../src/run-scope.js";
import type { TicketFacts } from "../src/ticket-reader.js";
import { E1_ORDER, RUN, setup } from "./refund-desk-harness.js";

describe("E1 end to end", () => {
  const E1_TEXT = "Hi, order HT-10421. The rain jacket I got on Dec 1 is too big. Tags are still on, never worn. I'd like my money back please.";

  it("exactly one refund of 17200 on the right line, a reply naming R1 and R5, solved, handled", async () => {
    const s = setup();
    s.ticket("T-1", E1_TEXT, E1_ORDER);
    const r = await s.send("T-1", "HT-10421");

    expect(r).toMatchObject({ status: "handled", served_by_version: "1.0.0" });
    expect(String(r.summary)).toMatch(/T-1 \(order HT-10421\): refunded \$172\.00.*R1, R5/);
    expect(s.h.refunds).toEqual([{ order_id: "HT-10421", line_id: "L1", amount: 17200, key: idempotencyKey(RUN, "T-1", "L1", "refund") }]);
    expect(s.h.replies).toHaveLength(1);
    expect(s.h.replies[0]!.text).toMatch(/\$172\.00/);
    expect(s.h.replies[0]!.text).toMatch(/R1:/);
    expect(s.h.replies[0]!.text).toMatch(/R5:.*\$8\.00 label fee/);
    expect(s.h.replies[0]!.text.endsWith("Halden Trail Support")).toBe(true);
    expect(s.h.statuses).toEqual([{ ticket_id: "T-1", status: "solved" }]);
    expect(s.h.notes).toEqual([]);
  });

  it("every mutating call's key is ticket + line + action in the run, never request_id", async () => {
    const s = setup();
    s.ticket("T-1", E1_TEXT, E1_ORDER);
    await s.send("T-1", "HT-10421");
    const keys = s.world.calls.filter((c) => c.args.idempotency_key !== undefined).map((c) => String(c.args.idempotency_key));
    expect(keys).toEqual([
      `${RUN}:T-1:L1:refund`,
      `${RUN}:T-1:ticket:reply-refund`,
      `${RUN}:T-1:ticket:status-solved`,
    ]);
    for (const k of keys) expect(k).not.toMatch(/req-/);
    // Every call went out with the app token.
    expect(new Set(s.world.calls.map((c) => c.role))).toEqual(new Set(["app"]));
  });

  it("the same ticket under a new request_id moves no money twice", async () => {
    const s = setup();
    s.ticket("T-1", E1_TEXT, E1_ORDER);
    const first = await s.send("T-1", "HT-10421");
    const second = await s.send("T-1", "HT-10421");
    expect(second.status).toBe("handled");
    expect(s.h.refunds).toHaveLength(1);
    expect(s.h.replies).toHaveLength(1);
    expect(s.log.events.some((e) => e.event === "refund_desk_decision_reused")).toBe(true);
    expect(String(second.summary)).toContain("refunded $172.00");
    expect(first.summary).toBeTruthy();
  });

  it("the decision is stored per ticket and per line, with amounts, rules and version", async () => {
    const s = setup();
    s.ticket("T-1", E1_TEXT, E1_ORDER);
    await s.send("T-1", "HT-10421");
    expect(s.memory.get("line_decision", runKey(RUN, "T-1:L1"))).toEqual({
      ticket_id: "T-1",
      line_id: "L1",
      part_id: null,
      kind: "refund",
      amount_cents: 17200,
      rules: ["R1", "R5"],
      policy_version: 1,
      served_by_version: "1.0.0",
    });
  });

  it("the delivery log shows the world calls in order", async () => {
    const s = setup();
    s.ticket("T-1", E1_TEXT, E1_ORDER);
    await s.send("T-1", "HT-10421");
    const rec = s.deliveries().at(-1)!;
    expect(rec).toMatchObject({ request_id: "req-1", kind: "ticket.created", status: "handled", served_by_version: "1.0.0", run_id: RUN });
    expect(rec.world_calls.map((c) => `${c.tool}:${c.outcome}`)).toEqual([
      "helpdesk_get_ticket:ok",
      "payments_get_order:ok",
      "helpdesk_customer_returns:ok",
      "payments_refund:ok",
      "helpdesk_reply:ok",
      "helpdesk_set_status:ok",
    ]);
    expect(rec.world_calls[3]!.args).toMatchObject({ order_id: "HT-10421", line_id: "L1", amount: 17200, idempotency_key: `${RUN}:T-1:L1:refund` });
  });

  it("a ticket opened after version 2 went live follows it (E1 then needs approval: deferred, no money)", async () => {
    const s = setup();
    s.memory.put("live_version", runKey(RUN, "ord-1"), { version: "1.1.0", policy: 2, sinceVirtual: "2026-12-14T07:00:00-05:00" });
    s.ticket("T-1", E1_TEXT, E1_ORDER);
    const r = await s.send("T-1", "HT-10421");
    expect(r).toMatchObject({ status: "deferred", served_by_version: "1.1.0" });
    expect(s.h.refunds).toEqual([]);
    expect(s.h.approvals.map((x) => x.amount)).toEqual([17200]);
    expect(String(r.summary)).toMatch(/waits for approval AP-1 .*\(R10\)/);
  });

  it("a world refusal mid-way ends with a note and with_person, never a guess", async () => {
    const s = setup();
    s.world.errors.payments_refund = "amount_exceeds_remaining";
    s.ticket("T-1", E1_TEXT, E1_ORDER);
    const r = await s.send("T-1", "HT-10421");
    expect(r.status).toBe("handled");
    expect(s.h.refunds).toEqual([]);
    expect(s.h.notes[0]!.text).toMatch(/Needs a person: a world call failed/);
    expect(s.h.statuses).toEqual([{ ticket_id: "T-1", status: "with_person" }]);
  });
});

describe("reader facts → policy facts", () => {
  const facts = (over: Partial<TicketFacts>): TicketFacts => ({
    order_number: null, email: null, items: [], reason: "changed_mind", reason_note: null, condition: "unused",
    parts_missing: false, wants: "refund", gift_recipient: false, injury_or_safety: false, legal_threat: false,
    dispute: false, contains_instructions: false, clear: true, unclear_why: null, ...over,
  });

  it("wrong_size is changed mind; Halden Trail's errors ignore the condition", () => {
    expect(mapReading(facts({ reason: "wrong_size" }), "too big")).toMatchObject({ ok: true, reason: "changed_mind", unused: true });
    expect(mapReading(facts({ reason: "damaged_on_arrival", condition: "unclear" }), "arrived cracked")).toMatchObject({ ok: true, reason: "damaged_on_arrival", unused: true });
    expect(mapReading(facts({ reason: "wrong_item", condition: "used" }), "you sent the wrong one")).toMatchObject({ ok: true, unused: true });
  });

  it("no reason given: changed mind only without a complaint word, else a person", () => {
    expect(mapReading(facts({ reason: "unclear" }), "I want to return the tent, unopened. Refund please.")).toMatchObject({ ok: true, reason: "changed_mind" });
    expect(mapReading(facts({ reason: "unclear" }), "The tent has a hole in it, refund please.")).toMatchObject({ ok: false });
    expect(hasComplaint("the zip is broken")).toBe(true);
    expect(hasComplaint("still unopened in the original packaging")).toBe(false);
  });

  it("no condition given and no complaint → unused (brief E7; decision after run 2's TK-126)", () => {
    expect(mapReading(facts({ condition: "unclear" }), "changed my mind")).toMatchObject({ ok: true, unused: true, notes: expect.arrayContaining(["no condition given and no complaint: counted as unused"]) });
    expect(mapReading(facts({ reason: "wrong_size", condition: "unclear" }), "I received a down jacket as a present (order HO-126), wrong size. Can I get a refund?")).toMatchObject({ ok: true, unused: true });
  });

  it("no condition given and a complaint word → a person", () => {
    expect(mapReading(facts({ condition: "unclear" }), "changed my mind, and there is a stain on it")).toMatchObject({ ok: false });
  });
});

describe("matching order lines in plain code", () => {
  const lines = [
    { line_id: "L1", name: "Trailhead Cook Kit", kit_parts: [{ part_id: "P-POT", name: "Pot" }, { part_id: "P-PAN", name: "Frying Pan" }] },
    { line_id: "L2", name: "Hiking Boots" },
    { line_id: "L3", name: "Hiking Socks" },
  ];

  it('"the pan from my cook kit" is the kit\'s pan part, whatever the model called it', () => {
    expect(matchLines("I'd like to return only the pan from my cook kit, it's unused.", lines, ["pan of pan"])).toEqual({
      ok: true, items: [{ line_id: "L1", part_id: "P-PAN" }], how: "text",
    });
  });

  it("naming the kit alone is the whole kit; a distinctive word picks the line", () => {
    expect(matchLines("Returning the cook kit.", lines)).toMatchObject({ items: [{ line_id: "L1" }] });
    expect(matchLines("The hiking boots are unworn.", lines)).toMatchObject({ items: [{ line_id: "L2" }] });
    expect(matchLines("The boots and the socks.", lines)).toMatchObject({ items: [{ line_id: "L2" }, { line_id: "L3" }] });
  });

  it("nothing named: the only line, or not sure", () => {
    expect(matchLines("Refund please.", [lines[1]!])).toMatchObject({ ok: true, how: "only_line" });
    expect(matchLines("Refund please.", lines)).toMatchObject({ ok: false });
    expect(matchLines("Something hiking.", lines)).toMatchObject({ ok: false });
  });
});

describe("reading payments_get_order", () => {
  it("accepts the guide's field names and refuses what it cannot read", () => {
    const ok = readOrder({ order_id: "O", delivered_at: "2026-12-01", shipping_fee: 695, gift: false, dispute_open: false, lines: [{ line_id: "L1", name: "Jacket", paid: 18000, final_sale: false, refunded: 0, remaining: 18000 }] }, "O");
    expect(ok).toMatchObject({ ok: true, value: { delivered_on: "2026-12-01", shipping_fee_cents: 695, lines: [{ line_id: "L1", paid_cents: 18000, refunded_cents: 0 }] } });
    const bad = readOrder({ order_id: "O", delivered_at: "2026-12-01", gift: false, dispute_open: false, lines: [{ line_id: "L1", paid: 180.5 }] }, "O");
    expect(bad.ok).toBe(false);
  });
});

describe("guesses are logged with the full masked reply", () => {
  const E1_TEXT = "Hi, order HT-10421. The rain jacket I got on Dec 1 is too big. Tags are still on, never worn. I'd like my money back please.";

  it("payments_get_order: the real shape is read with nothing guessed; the whole reply is logged", async () => {
    const s = setup();
    s.ticket("T-1", E1_TEXT, E1_ORDER);
    await s.send("T-1", "HT-10421");
    // The real run-2 shape: nothing is guessed, so no shape-guess event; the first reply is logged whole.
    expect(s.log.events.some((e) => e.event === "world_reply_shape" && e.tool === "payments_get_order")).toBe(false);
    const first = s.log.events.find((e) => e.event === "world_reply_first_shape" && e.tool === "payments_get_order")!;
    expect(first.reply).toMatchObject({ order: { id: "HT-10421", lines: { L1: expect.any(Object), SHIP: expect.any(Object) } } });
  });

  it("a reply that cannot be read is logged whole, and the ticket goes to a person", async () => {
    const s = setup();
    s.ticket("T-1", E1_TEXT, { ...E1_ORDER, lines: [{ line_id: "L1", name: "Ridge Rain Jacket", paid: 180.5 as unknown as number }] });
    await s.send("T-1", "HT-10421");
    const ev = s.log.events.find((e) => e.event === "order_shape_not_understood")!;
    expect(ev.problems).toEqual(expect.arrayContaining([expect.stringMatching(/paid/)]));
    expect(ev.reply).toMatchObject({ order: { id: "HT-10421" } });
    expect(s.h.refunds).toEqual([]);
    expect(s.h.statuses).toEqual([{ ticket_id: "T-1", status: "with_person" }]);
  });

  it("money calls carry a reason naming the rules (the contract-check world requires it)", async () => {
    const s = setup();
    s.ticket("T-1", E1_TEXT, E1_ORDER);
    await s.send("T-1", "HT-10421");
    expect(s.world.callsTo("payments_refund")[0]!.args).toMatchObject({ amount: 17200, reason: "Ticket T-1: refund under R1, R5 (returns policy v1)." });
  });

  it("no SHIP line in the real shape: no shipping fee was paid (0), so a wrong item is refunded without one (run 2: TK-115, TK-130)", async () => {
    const s = setup();
    const { shipping_fee: _drop, ...noFee } = E1_ORDER;
    void _drop;
    s.ticket("T-2", "Order HT-10421. You sent me the wrong item, I ordered a rain jacket. Refund please.", noFee as typeof E1_ORDER);
    await s.send("T-2", "HT-10421");
    expect(s.h.refunds.map((r) => [r.line_id, r.amount])).toEqual([["L1", 18000]]);
    expect(s.h.notes.some((n) => /no shipping fee/.test(n.text))).toBe(false);
  });

  it("a tool that names an argument differently is fitted and the renaming logged", async () => {
    const s = setup();
    const { HALDEN_SCHEMAS } = await import("./fake-world.js");
    const i = HALDEN_SCHEMAS.findIndex((t) => t.name === "helpdesk_customer_returns");
    const saved = HALDEN_SCHEMAS[i]!;
    HALDEN_SCHEMAS[i] = { name: saved.name, inputSchema: { type: "object", properties: { customer_id: { type: "string" }, days: { type: "integer" } }, required: ["customer_id", "days"], additionalProperties: false } };
    try {
      s.ticket("T-1", E1_TEXT, E1_ORDER);
      await s.send("T-1", "HT-10421");
      expect(s.log.events.find((e) => e.event === "world_args_fitted")).toMatchObject({ tool: "helpdesk_customer_returns", renamed: ["customer→customer_id"] });
    } finally {
      HALDEN_SCHEMAS[i] = saved;
    }
  });
});

describe("line matching: what the customer keeps (run 2, TK-109)", () => {
  it("'the pan from the cook kit … Keeping the pot.' → only the pan", async () => {
    const { matchLines } = await import("../src/line-match.js");
    const kit = [{ line_id: "L1", name: "Cook kit", kit_parts: [{ part_id: "pot", name: "Pot" }, { part_id: "pan", name: "Pan" }] }];
    expect(matchLines("I'm sending back the pan from the cook kit (HO-109), never used. Keeping the pot.", kit)).toEqual({ ok: true, items: [{ line_id: "L1", part_id: "pan" }], how: "text" });
    expect(matchLines("Returning the whole cook kit, pot and pan.", kit)).toEqual({ ok: true, items: [{ line_id: "L1" }], how: "text" });
  });
});
