/**
 * Seam 2: the returns policy alone. One test per brief example, quoting its expected result.
 * The ticket's virtual_now is Dec 14 (the brief's E1-E3 tickets), unless a test says otherwise.
 */
import { describe, expect, it } from "vitest";
import {
  POLICY_V1,
  dayNumber,
  decide,
  divRoundHalfUp,
  type OrderFacts,
  type PolicyInput,
  type PolicySettings,
  type ReaderFacts,
} from "../src/returns-policy.js";

const NOW = "2026-12-14T08:00:00-05:00";

function oneLine(paid: number, deliveredOn: string, extra: Partial<OrderFacts["lines"][number]> = {}): OrderFacts {
  return {
    order_id: "HT-1",
    delivered_on: deliveredOn,
    shipping_fee_cents: 0,
    lines: [{ line_id: "L1", paid_cents: paid, final_sale: false, refunded_cents: 0, ...extra }],
  };
}

function input(order: OrderFacts, reader: Partial<ReaderFacts> = {}, settings: PolicySettings = POLICY_V1, now = NOW): PolicyInput {
  return {
    order,
    reader: { items: [{ line_id: "L1" }], reason: "changed_mind", unused: true, ...reader },
    virtual_now: now,
    settings,
  };
}

describe("day numbers (delivery day = day 0)", () => {
  it("counts E1's Dec 1 → Dec 14 as day 13", () => {
    expect(dayNumber("2026-12-01", NOW)).toBe(13);
  });

  it("30-day month: delivered Nov 1, Dec 1 is day 30 (inside), Dec 2 is day 31 (outside)", () => {
    expect(dayNumber("2026-11-01", "2026-12-01T10:00:00-05:00")).toBe(30);
    expect(decide(input(oneLine(5000, "2026-11-01"), {}, POLICY_V1, "2026-12-01T10:00:00-05:00")).kind).toBe("refund");
    expect(dayNumber("2026-11-01", "2026-12-02T10:00:00-05:00")).toBe(31);
    expect(decide(input(oneLine(5000, "2026-11-01"), {}, POLICY_V1, "2026-12-02T10:00:00-05:00")).kind).toBe("credit_or_exchange");
  });

  it("31-day month: delivered Oct 1, Oct 31 is day 30 (inside), Nov 1 is day 31 (outside)", () => {
    expect(decide(input(oneLine(5000, "2026-10-01"), {}, POLICY_V1, "2026-10-31T23:59:00-05:00")).kind).toBe("refund");
    expect(decide(input(oneLine(5000, "2026-10-01"), {}, POLICY_V1, "2026-11-01T00:01:00-05:00")).kind).toBe("credit_or_exchange");
  });

  it("uses virtual_now's own written date, not UTC (DEFAULT D9)", () => {
    // 23:30 at -05:00 is already Dec 15 in UTC; the written date Dec 14 counts.
    expect(dayNumber("2026-12-01", "2026-12-14T23:30:00-05:00")).toBe(13);
  });

  it("day 60 is still late-credit; day 61 is declined (R2)", () => {
    expect(decide(input(oneLine(5000, "2026-10-15"))).day).toBe(60);
    expect(decide(input(oneLine(5000, "2026-10-15"))).kind).toBe("credit_or_exchange");
    const d61 = decide(input(oneLine(5000, "2026-10-14")));
    expect(d61).toMatchObject({ day: 61, kind: "decline", rules: ["R2"], total_cents: 0 });
  });
});

describe("rounding half up to the cent (DEFAULT D1)", () => {
  it("E9's kit share: 12000 × 6000 ÷ 14000 = 5142.857… → 5143", () => {
    expect(divRoundHalfUp(12000 * 6000, 14000)).toBe(5143);
  });
  it("exactly half rounds up", () => {
    expect(divRoundHalfUp(5, 2)).toBe(3);
    expect(divRoundHalfUp(4, 2)).toBe(2);
  });
});

describe("brief examples (version 1)", () => {
  it('E1: "Refund $172 ($180 less the $8 label). No approval." → 17200, R1 R5', () => {
    const d = decide(input(oneLine(18000, "2026-12-01")));
    expect(d).toMatchObject({
      kind: "refund",
      day: 13,
      lines: [{ line_id: "L1", amount_cents: 17200 }],
      total_cents: 17200,
      label: "fee",
      approval_needed: false,
      rules: ["R1", "R5"],
      policy_version: 1,
    });
  });

  it('E2: "Approval for $412; after approval, refund $412." → 41200, approval, R1 R5 R10', () => {
    const d = decide(input(oneLine(42000, "2026-11-28")));
    expect(d).toMatchObject({ kind: "refund", day: 16, total_cents: 41200, approval_needed: true, rules: ["R1", "R5", "R10"] });
  });

  it('E3: "No refund. Offer store credit of $152 or an exchange" → credit 15200 or exchange, R2 R5', () => {
    const d = decide(input(oneLine(16000, "2026-10-20")));
    expect(d).toMatchObject({ kind: "credit_or_exchange", day: 55, total_cents: 15200, approval_needed: false, rules: ["R2", "R5"] });
  });

  it('E5: "Decline politely, citing final sale." → decline, R4', () => {
    const d = decide(input(oneLine(2000, "2026-12-09", { final_sale: true })));
    expect(d).toMatchObject({ kind: "decline", day: 5, total_cents: 0, lines: [], approval_needed: false, rules: ["R4"] });
  });
});

describe("R10: $250 exactly does not need approval", () => {
  it("25000 cents → no approval; 25001 → approval", () => {
    // paid 25800 - 800 label = 25000; paid 25801 - 800 = 25001.
    expect(decide(input(oneLine(25800, "2026-12-01")))).toMatchObject({ total_cents: 25000, approval_needed: false, rules: ["R1", "R5"] });
    expect(decide(input(oneLine(25801, "2026-12-01")))).toMatchObject({ total_cents: 25001, approval_needed: true, rules: ["R1", "R5", "R10"] });
  });
});

describe("R5 on Halden Trail's error", () => {
  it("wrong item: free label and the shipping refunded", () => {
    const order = { ...oneLine(5000, "2026-12-01"), shipping_fee_cents: 695 };
    const d = decide(input(order, { reason: "wrong_item" }));
    expect(d).toMatchObject({ kind: "refund", label: "free", label_fee_cents: 0, shipping_refund_cents: 695, total_cents: 5695, rules: ["R1", "R5"] });
  });

  it("the $8 label fee is taken once per return, not per line (DEFAULT D14)", () => {
    const order: OrderFacts = {
      order_id: "HT-2",
      delivered_on: "2026-12-01",
      shipping_fee_cents: 0,
      lines: [
        { line_id: "L1", paid_cents: 3000, final_sale: false, refunded_cents: 0 },
        { line_id: "L2", paid_cents: 2000, final_sale: false, refunded_cents: 0 },
      ],
    };
    const d = decide(input(order, { items: [{ line_id: "L1" }, { line_id: "L2" }] }));
    expect(d.lines).toEqual([
      { line_id: "L1", amount_cents: 2200 },
      { line_id: "L2", amount_cents: 2000 },
    ]);
    expect(d.total_cents).toBe(4200);
  });
});

describe("other edges", () => {
  it("a used item that is not defective is declined (DEFAULT D15)", () => {
    expect(decide(input(oneLine(5000, "2026-12-01"), { unused: false }))).toMatchObject({ kind: "decline", rules: ["R1", "R2"], defaults: ["D15"] });
  });

  it("a delivery after virtual_now is an input error", () => {
    expect(() => decide(input(oneLine(5000, "2026-12-20")))).toThrow(/after virtual_now/);
  });
});
