/**
 * Run-1 fixes 4 and 6: the ticket as Halden run 1 really sent it, and payments_get_order in the
 * shapes it may have (we have not seen a real one yet). Readers get the reply already unwrapped
 * from `{status, replayed, response, tool}` by the world client.
 */
import { describe, expect, it } from "vitest";
import { readOrder, readTicket } from "../src/halden-shapes.js";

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
