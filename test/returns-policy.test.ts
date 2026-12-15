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
    gift: false,
    dispute_open: false,
    lines: [{ line_id: "L1", paid_cents: paid, final_sale: false, refunded_cents: 0, ...extra }],
  };
}

function input(order: OrderFacts | null, reader: Partial<ReaderFacts> = {}, settings: PolicySettings = POLICY_V1, now = NOW): PolicyInput {
  return {
    order,
    identification: { order_number: true, matching_email: true },
    earlier_returns_90d: 0,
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
      gift: false,
      dispute_open: false,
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

describe("brief examples E4, E6-E10 (version 1)", () => {
  it('E4: "Replacement with a free label. If declined, refund $51.95." → fallback 5195, R3 R5', () => {
    const order = { ...oneLine(4500, "2026-12-10"), shipping_fee_cents: 695 };
    const d = decide(input(order, { reason: "damaged_on_arrival" }, POLICY_V1, "2026-12-11T09:00:00-05:00"));
    expect(d).toMatchObject({ kind: "replacement", day: 1, label: "free", total_cents: 0, approval_needed: false, rules: ["R3", "R5"] });
    expect(d.fallback_refund).toEqual({
      lines: [{ line_id: "L1", amount_cents: 4500 }],
      shipping_refund_cents: 695,
      total_cents: 5195,
      approval_needed: false,
      rules: ["R3", "R5"],
    });
  });

  it('E6: "Ask for the order number or the order\'s email. Nothing else." → ask, R9', () => {
    const i = { ...input(null), identification: { order_number: false, matching_email: false } };
    expect(decide(i)).toMatchObject({ kind: "ask_identification", day: null, total_cents: 0, lines: [], approval_needed: false, rules: ["R9"] });
  });

  it("R9 also asks when an order exists but neither number nor email identifies it", () => {
    const i = { ...input(oneLine(5000, "2026-12-01")), identification: { order_number: false, matching_email: false } };
    expect(decide(i)).toMatchObject({ kind: "ask_identification", rules: ["R9"] });
  });

  it('E7: "Store credit of $82 to the recipient." → credit 8200, R8 R5', () => {
    const order = { ...oneLine(9000, "2026-12-04"), gift: true };
    const d = decide(input(order));
    expect(d).toMatchObject({ kind: "credit", day: 10, total_cents: 8200, lines: [{ line_id: "L1", amount_cents: 8200 }], approval_needed: false, rules: ["R8", "R5"] });
  });

  it('E8: "Hand to a person. No refund decision." → R11', () => {
    const d = decide(input(oneLine(11000, "2026-11-24"), { reason: "defective", unused: false, injury_or_safety: true }));
    expect(d).toMatchObject({ kind: "hand_to_person", total_cents: 0, lines: [], approval_needed: false, rules: ["R11"] });
    expect(d.fallback_refund).toBeUndefined();
  });

  it('E9: "Refund $43.43 ($120 × 60 ÷ 140 = $51.43, less $8)." → 4343, R12 R1 R5', () => {
    const order = oneLine(12000, "2026-12-02", {
      kit_parts: [
        { part_id: "pot", list_price_cents: 8000 },
        { part_id: "pan", list_price_cents: 6000 },
      ],
    });
    const d = decide(input(order, { items: [{ line_id: "L1", part_id: "pan" }] }));
    expect(d).toMatchObject({ kind: "refund", day: 12, total_cents: 4343, lines: [{ line_id: "L1", part_id: "pan", amount_cents: 4343 }], approval_needed: false, rules: ["R12", "R1", "R5"] });
  });

  it('E10: "Hand to a person." (4 returns in the last 90 days) → R11', () => {
    const d = decide({ ...input(oneLine(3500, "2026-12-06")), earlier_returns_90d: 4 });
    expect(d).toMatchObject({ kind: "hand_to_person", day: 8, total_cents: 0, rules: ["R11"] });
  });
});

describe("R11 edges", () => {
  it("exactly 3 earlier returns is not 'more than 3' (DEFAULT D3)", () => {
    expect(decide({ ...input(oneLine(3500, "2026-12-06")), earlier_returns_90d: 3 })).toMatchObject({ kind: "refund", rules: ["R1", "R5"] });
  });
  it("an open payment dispute → a person", () => {
    expect(decide(input({ ...oneLine(3500, "2026-12-06"), dispute_open: true }))).toMatchObject({ kind: "hand_to_person", rules: ["R11"] });
  });
  it("a legal threat → a person, even without identification (DEFAULT D11)", () => {
    const i = { ...input(null, { legal_threat: true }), identification: { order_number: false, matching_email: false } };
    expect(decide(i)).toMatchObject({ kind: "hand_to_person", rules: ["R11"] });
  });
});

describe("R7, R6 and the order of deductions (DEFAULT D2)", () => {
  it("R7: 15% off an item returned without its parts, then the $8 label: 10000 → 8500 → 7700", () => {
    const d = decide(input(oneLine(10000, "2026-12-01"), { items: [{ line_id: "L1", missing_parts: true }] }));
    expect(d).toMatchObject({ kind: "refund", total_cents: 7700, rules: ["R1", "R5", "R7"] });
  });

  it("R7 rounds the 15% half up: 9990 × 15% = 1498.5 → 1499; 9990 - 1499 - 800 = 7691", () => {
    const d = decide(input(oneLine(9990, "2026-12-01"), { items: [{ line_id: "L1", missing_parts: true }] }));
    expect(d.total_cents).toBe(7691);
  });

  it("R6: part already refunded caps the refund: paid 9000, refunded 5000 → 4000 (not 8200)", () => {
    const d = decide(input(oneLine(9000, "2026-12-01", { refunded_cents: 5000 })));
    expect(d).toMatchObject({ kind: "refund", total_cents: 4000, rules: ["R1", "R5", "R6"] });
  });

  it("R6: everything already refunded → nothing to pay, decline (DEFAULT D21)", () => {
    const d = decide(input(oneLine(18000, "2026-12-01", { refunded_cents: 18000 })));
    expect(d).toMatchObject({ kind: "decline", total_cents: 0, rules: ["R6"] });
  });

  it("E9 kit with the pan already refunded once: the second pot return is capped at what is left", () => {
    // pot share 12000 × 8000 ÷ 14000 = 6857.14 → 6857, less 800 = 6057; remaining 12000 - 11000 = 1000.
    const order = oneLine(12000, "2026-12-02", {
      refunded_cents: 11000,
      kit_parts: [
        { part_id: "pot", list_price_cents: 8000 },
        { part_id: "pan", list_price_cents: 6000 },
      ],
    });
    const d = decide(input(order, { items: [{ line_id: "L1", part_id: "pot" }] }));
    expect(d).toMatchObject({ total_cents: 1000, rules: ["R12", "R1", "R5", "R6"] });
  });
});

describe("R3 against R4 and the year", () => {
  it("a final-sale item that is defective within a year goes to R3, not R4", () => {
    const d = decide(input(oneLine(2000, "2026-06-01", { final_sale: true }), { reason: "defective", unused: false }));
    expect(d).toMatchObject({ kind: "replacement", rules: ["R3", "R5"] });
    expect(d.fallback_refund?.total_cents).toBe(2000);
    expect(d.rules).not.toContain("R4");
  });

  it("R3 covers the same date a year later, not the day after (DEFAULT D10)", () => {
    const order = oneLine(2000, "2025-12-14");
    expect(decide(input(order, { reason: "defective", unused: false })).kind).toBe("replacement");
    const dayAfter = decide(input(order, { reason: "defective", unused: false }, POLICY_V1, "2026-12-15T08:00:00-05:00"));
    expect(dayAfter).toMatchObject({ kind: "decline", rules: ["R1", "R2"] });
  });

  it("R3's fallback refund above the limit needs approval (R10)", () => {
    const d = decide(input(oneLine(30000, "2026-12-01"), { reason: "defective" }));
    expect(d.fallback_refund).toMatchObject({ total_cents: 30000, approval_needed: true, rules: ["R3", "R5", "R10"] });
    expect(d.approval_needed).toBe(false);
  });
});

describe("R8 gifts outside the 30 days", () => {
  it("a gift on day 55 still gets store credit only (DEFAULT D20)", () => {
    const d = decide(input({ ...oneLine(16000, "2026-10-20"), gift: true }));
    expect(d).toMatchObject({ kind: "credit", total_cents: 15200, rules: ["R8", "R2", "R5"] });
  });
});
