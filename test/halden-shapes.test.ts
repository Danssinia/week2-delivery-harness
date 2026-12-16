/**
 * Run-1 fixes 4 and 6: the ticket as Halden run 1 really sent it, and payments_get_order in the
 * shapes it may have (we have not seen a real one yet). Readers get the reply already unwrapped
 * from `{status, replayed, response, tool}` by the world client.
 */
import { describe, expect, it } from "vitest";
import { readOrder, readOrderIds, readReturnsCount, readTicket } from "../src/halden-shapes.js";

describe("ticket (real, run 1)", () => {
  // TK-131's `response`, verbatim.
  const tk131 = {
    merged_into: "",
    notes: 0,
    replies: 0,
    text: "Returning the hiking socks from HO-131, unused, wrong size.",
    ticket: { id: "TK-131", customer: "cust-131", email: "dee.hale@example.com", order_id: "HO-131", channel: "email", text: "Returning the hiking socks from HO-131, unused, wrong size.", status: "open", created_at: "2026-12-14T08:10:00-05:00" },
    ticket_id: "TK-131",
  };

  it("reads text, email, customer id and created_at, with nothing guessed", () => {
    const t = readTicket(tk131, "TK-131");
    expect(t).toMatchObject({
      ticket_id: "TK-131",
      text: "Returning the hiking socks from HO-131, unused, wrong size.",
      requester_email: "dee.hale@example.com",
      customer_id: "cust-131",
      created_at: "2026-12-14T08:10:00-05:00",
    });
    expect(t.guesses).toEqual([]);
    expect(t.merged_into).toBeUndefined();
  });
});

describe("order: likely shapes are read, money never guessed", () => {
  const ok = (data: Record<string, unknown>) => {
    const r = readOrder(data, "HO-1");
    if (!r.ok) throw new Error(`not read: ${r.problems.join("; ")}`);
    return r;
  };

  it("the guide's names: nothing guessed but the date, shipping, line id and name", () => {
    const r = ok({ order_id: "HO-1", customer: "cust-1", email: "a@example.com", delivered_on: "2026-12-01", shipping_fee: 695, gift: false, dispute_open: false, lines: [{ line_id: "L1", name: "Jacket", paid: 18000, list_price: 18000, final_sale: false, refunded: 0, remaining: 18000 }] });
    expect(r.value).toMatchObject({ delivered_on: "2026-12-01", shipping_fee_cents: 695, shipping_known: true, shipping_line_id: "SHIP", customer_id: "cust-1", customer_email: "a@example.com" });
    expect(r.value.lines).toEqual([{ line_id: "L1", name: "Jacket", paid_cents: 18000, final_sale: false, refunded_cents: 0 }]);
  });

  it("shipping as a SHIP line, the date nested under delivery, kit parts nested under kit", () => {
    const r = ok({
      id: "HO-1",
      delivery: { date: "2026-12-02T15:00:00-05:00" },
      gift: false,
      dispute_open: false,
      items: [
        { id: "L1", title: "Cook Kit", price_paid: 8000, final_sale: false, refunded: 0, kit: { parts: [{ sku: "POT", name: "Pot", list_price: 5000 }, { sku: "PAN", name: "Pan", list_price: 3000 }] } },
        { id: "SHIP", title: "Shipping", price_paid: 695 },
      ],
    });
    expect(r.value.shipping_fee_cents).toBe(695);
    expect(r.value.shipping_line_id).toBe("SHIP");
    expect(r.value.delivered_on).toBe("2026-12-02T15:00:00-05:00");
    expect(r.value.lines).toHaveLength(1);
    expect(r.value.lines[0]!.kit_parts).toEqual([{ part_id: "POT", name: "Pot", list_price_cents: 5000 }, { part_id: "PAN", name: "Pan", list_price_cents: 3000 }]);
    expect(r.guesses.join(" | ")).toMatch(/lines read from "items"/);
  });

  it("missing flags count as false and missing refunded as 0, each noted as a guess", () => {
    const r = ok({ order_id: "HO-1", delivered_at: "2026-12-01", lines: [{ line_id: "L1", name: "Socks", paid: 2400 }] });
    expect(r.value).toMatchObject({ gift: false, dispute_open: false, shipping_known: false });
    expect(r.value.lines[0]).toMatchObject({ final_sale: false, refunded_cents: 0 });
    expect(r.guesses).toEqual(expect.arrayContaining(["gift not found", "dispute_open not found", "line L1 refunded not found: counted as 0", "line L1 final_sale not found: counted as false"]));
  });

  it("refunded from remaining, or from the order's refunds list (the R6 trap stays covered)", () => {
    expect(ok({ order_id: "HO-1", delivered_at: "2026-12-01", lines: [{ line_id: "L1", paid: 18000, remaining: 13000 }] }).value.lines[0]!.refunded_cents).toBe(5000);
    const r = ok({ order_id: "HO-1", delivered_at: "2026-12-01", refunds: [{ line_id: "L1", amount: 5000 }], lines: [{ line_id: "L1", paid: 18000 }] });
    expect(r.value.lines[0]!.refunded_cents).toBe(5000);
  });

  it("a final-sale tag counts", () => {
    expect(ok({ order_id: "HO-1", delivered_at: "2026-12-01", lines: [{ line_id: "L1", paid: 1500, tags: ["clearance", "final sale"] }] }).value.lines[0]!.final_sale).toBe(true);
  });

  it("truly missing: no delivery date, or a line with no paid amount in whole cents → not read", () => {
    const noDate = readOrder({ order_id: "HO-1", lines: [{ line_id: "L1", paid: 1000 }] }, "HO-1");
    expect(noDate).toMatchObject({ ok: false, problems: ["no delivery date"] });
    const noPaid = readOrder({ order_id: "HO-1", delivered_at: "2026-12-01", lines: [{ line_id: "L1", name: "x" }] }, "HO-1");
    expect(noPaid.ok).toBe(false);
    const dollars = readOrder({ order_id: "HO-1", delivered_at: "2026-12-01", lines: [{ line_id: "L1", paid: 180.5 }] }, "HO-1");
    expect(dollars.ok).toBe(false);
    const onlyShipping = readOrder({ order_id: "HO-1", delivered_at: "2026-12-01", lines: [{ line_id: "SHIP", paid: 695 }] }, "HO-1");
    expect(onlyShipping.ok).toBe(false);
  });
});

describe("order (real, Halden run 2): lines keyed by line id", () => {
  // Verbatim `response`s from run 2 (emails masked).
  const ho104 = { order: { customer: "cust-104", delivered_on: "2026-12-10", dispute_open: false, email: "masked-104@example.com", gift: false, id: "HO-104", lines: { L1: { credited: 0, final_sale: false, line_id: "L1", list_price: 4500, name: "Headlamp", paid: 4500, parts: [], qty: 1, refunded: 0, remaining: 4500, sku: "headlamp" }, SHIP: { credited: 0, final_sale: false, line_id: "SHIP", list_price: 695, name: "Shipping", paid: 695, parts: [], qty: 1, refunded: 0, remaining: 695, sku: "shipping" } } } };
  const ho109 = { order: { customer: "cust-109", delivered_on: "2026-12-02", dispute_open: false, email: "masked-109@example.com", gift: false, id: "HO-109", lines: { L1: { credited: 0, final_sale: false, line_id: "L1", list_price: 14000, name: "Cook kit", paid: 12000, parts: [{ list_price: 8000, name: "Pot", part_id: "pot" }, { list_price: 6000, name: "Pan", part_id: "pan" }], qty: 1, refunded: 0, remaining: 12000, sku: "cook-kit" } } } };
  const ho119 = { order: { customer: "cust-119", delivered_on: "2026-12-07", dispute_open: false, email: "masked-119@example.com", gift: false, id: "HO-119", lines: { L1: { credited: 0, final_sale: false, line_id: "L1", list_price: 15000, name: "Sleeping bag", paid: 15000, parts: [], qty: 1, refunded: 5000, remaining: 10000, sku: "sleeping-bag" } } } };
  const read = (d: Record<string, unknown>, id: string) => {
    const r = readOrder(d, id);
    if (!r.ok) throw new Error(r.problems.join("; "));
    return r;
  };

  it("HO-104: SHIP is the shipping fee, not an item; nothing guessed", () => {
    const r = read(ho104, "HO-104");
    expect(r.guesses).toEqual([]);
    expect(r.value).toMatchObject({ order_id: "HO-104", delivered_on: "2026-12-10", shipping_fee_cents: 695, shipping_known: true, shipping_line_id: "SHIP", customer_id: "cust-104", customer_email: "masked-104@example.com" });
    expect(r.value.lines).toEqual([{ line_id: "L1", name: "Headlamp", sku: "headlamp", paid_cents: 4500, final_sale: false, refunded_cents: 0 }]);
  });

  it("HO-109: the line's parts are the kit's parts", () => {
    const l = read(ho109, "HO-109").value.lines[0]!;
    expect(l.kit_parts).toEqual([{ part_id: "pot", list_price_cents: 8000, name: "Pot" }, { part_id: "pan", list_price_cents: 6000, name: "Pan" }]);
  });

  it("HO-119: `remaining` is the cap (R6): 5000 already refunded", () => {
    expect(read(ho119, "HO-119").value.lines[0]).toMatchObject({ paid_cents: 15000, refunded_cents: 5000 });
    // remaining below paid − refunded (e.g. a credit) lowers what can still go back.
    const credited = { order: { ...ho119.order, lines: { L1: { ...ho119.order.lines.L1, credited: 2000, remaining: 8000 } } } };
    expect(read(credited, "HO-119").value.lines[0]).toMatchObject({ refunded_cents: 7000 });
  });

  it("a list of lines is still accepted", () => {
    const asList = { order: { ...ho104.order, lines: Object.values(ho104.order.lines) } };
    expect(read(asList, "HO-104").value.lines.map((l) => l.line_id)).toEqual(["L1"]);
  });
});

describe("helpdesk_customer_returns and payments_find_orders, read tolerantly", () => {
  const W = { asOf: "2026-12-14T08:00:00-05:00", days: 90 };
  it("returns: the reply as a list, a list (own ticket left out), one level down, a count", () => {
    expect(readReturnsCount([{}, {}, {}], "TK-1").count).toBe(3);
    expect(readReturnsCount({ returns: [{ ticket_id: "TK-1" }, { ticket_id: "TK-0" }] }, "TK-1").count).toBe(1);
    expect(readReturnsCount({ returns: ["RET-1", "RET-2", "RET-3", "RET-4"] }, "TK-1").count).toBe(4);
    expect(readReturnsCount({ data: { items: [{}, {}] } }, "TK-1").count).toBe(2);
    expect(readReturnsCount({ count: 5 }, "TK-1").count).toBe(5);
    expect(readReturnsCount({ total: "2" }, "TK-1").count).toBe(2);
    expect(readReturnsCount({ returns: 4 }, "TK-1").count).toBe(4);
    expect(readReturnsCount({ returns_count: "3" }, "TK-1").count).toBe(3);
  });
  it("dated items outside the window are left out; an unreadable date makes the count unreadable", () => {
    const list = { returns: [{ created_at: "2026-12-01" }, { created_at: "2026-10-01" }, { created_at: "2026-06-01" }] };
    expect(readReturnsCount(list, "TK-1", W).count).toBe(2);
    expect(readReturnsCount({ returns: [{ date: "last Tuesday" }] }, "TK-1", W).count).toBeUndefined();
  });
  it("nothing that fits → undefined, never 0", () => {
    expect(readReturnsCount({ weird: true }, "TK-1").count).toBeUndefined();
    expect(readReturnsCount({ customer: { name: "x" } }, "TK-1").count).toBeUndefined();
    expect(readReturnsCount({ count: -1 }, "TK-1").count).toBeUndefined();
    expect(readReturnsCount("many", "TK-1").count).toBeUndefined();
  });
  it("find_orders: the real {order_ids: []}, and other likely shapes", () => {
    expect(readOrderIds({ order_ids: [] }).ids).toEqual([]);
    expect(readOrderIds({ order_ids: ["HO-106"] })).toEqual({ ids: ["HO-106"], guesses: [] });
    expect(readOrderIds({ orders: [{ order_id: "HO-1" }, { id: "HO-2" }] }).ids).toEqual(["HO-1", "HO-2"]);
  });
});

describe("shipping known (run 2)", () => {
  it("keyed lines without SHIP: shipping 0 and known; a list without any shipping: unknown", () => {
    const keyed = readOrder({ order: { id: "HO-115", customer: "c", email: "e@example.com", delivered_on: "2026-07-20", gift: false, dispute_open: false, lines: { L1: { line_id: "L1", name: "Approach shoes", paid: 14000, refunded: 0, remaining: 14000, final_sale: false, parts: [] } } } }, "HO-115");
    expect(keyed.ok && [keyed.value.shipping_fee_cents, keyed.value.shipping_known]).toEqual([0, true]);
    const list = readOrder({ order_id: "HO-1", delivered_on: "2026-07-20", lines: [{ line_id: "L1", name: "x", paid: 100 }] }, "HO-1");
    expect(list.ok && list.value.shipping_known).toBe(false);
  });
});
