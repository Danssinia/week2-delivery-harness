/**
 * Seam 1, ticket 15: a refund or credit above the approval limit asks for approval in
 * refund-approvals and answers `deferred`; nothing is paid yet.
 */
import { describe, expect, it } from "vitest";
import type { PendingApproval } from "../src/refund-desk.js";
import { runKey } from "../src/run-scope.js";
import { E_TEXTS } from "./e-examples.js";
import type { FakeOrder } from "./fake-world.js";
import { RUN, setup } from "./refund-desk-harness.js";

const text = (id: string) => E_TEXTS.find((e) => e.id === id)!.text;
export const E2_ORDER: FakeOrder = {
  order_id: "HT-10388",
  customer_id: "C-2",
  email: "lee@example.com",
  delivered_at: "2026-11-28",
  shipping_fee: 0,
  lines: [{ line_id: "L1", name: "Two-Person Tent", paid: 42000 }],
};

describe("approval requests (R10)", () => {
  it("E2: one approval request for 41200 on refund-approvals, an internal note, deferred, no refund", async () => {
    const s = setup();
    s.ticket("T-2", text("E2"), E2_ORDER);
    const r = await s.send("T-2", "HT-10388");
    expect(r.status).toBe("deferred");
    expect(s.h.approvals).toEqual([{ channel: "refund-approvals", amount: 41200, key: `${RUN}:T-2:L1:approval` }]);
    const sent = s.world.callsTo("teamchat_request_approval")[0]!.args;
    expect(sent).toMatchObject({ channel: "refund-approvals", amount: 41200, subject: expect.stringContaining("T-2"), reason: expect.stringMatching(/R1, R5, R10/) });
    expect(s.h.refunds).toEqual([]);
    expect(s.h.notes).toHaveLength(1);
    expect(s.h.notes[0]!.text).toMatch(/Waiting for approval AP-1 in #refund-approvals: refund of \$412\.00/);
    expect(s.h.replies).toEqual([]);
    expect(s.h.statuses).toEqual([]);
  });

  it("the pending approval is stored per run: approval_id → ticket, line, amount, key", async () => {
    const s = setup();
    s.ticket("T-2", text("E2"), E2_ORDER);
    await s.send("T-2", "HT-10388");
    const p = s.memory.get<PendingApproval>("pending_approval", runKey(RUN, "AP-1"))!;
    expect(p).toMatchObject({
      run_id: RUN, ticket_id: "T-2", order_id: "HT-10388", approval_id: "AP-1", kind: "refund",
      lines: [{ line_id: "L1", amount_cents: 41200 }], total_cents: 41200, rules: ["R1", "R5", "R10"],
      approval_key: `${RUN}:T-2:L1:approval`, state: "pending",
    });
    expect(p.reply_text).toMatch(/\$412\.00.*R10:/s);
    expect(s.memory.get("pending_approval_by_ticket", runKey(RUN, "T-2"))).toBe(runKey(RUN, "AP-1"));
  });

  it("exactly $250.00 does not need approval", async () => {
    const s = setup();
    s.ticket("T-5", "Order HT-500. Returning the tent, unused, changed my mind. Refund please.", { ...E2_ORDER, order_id: "HT-500", lines: [{ line_id: "L1", name: "Tent", paid: 25800 }] });
    const r = await s.send("T-5", "HT-500");
    expect(r.status).toBe("handled");
    expect(s.h.approvals).toEqual([]);
    expect(s.h.refunds.map((x) => x.amount)).toEqual([25000]);
  });

  it("the same ticket re-sent asks once (same key; the world answers the first approval)", async () => {
    const s = setup();
    s.ticket("T-2", text("E2"), E2_ORDER);
    await s.send("T-2", "HT-10388");
    const again = await s.send("T-2", "HT-10388");
    expect(again.status).toBe("deferred");
    expect(s.h.approvals).toHaveLength(1);
    expect(s.h.refunds).toEqual([]);
  });

  it("E3-like under version 2: the offer only; no approval request and no money at the offer", async () => {
    const s = setup();
    s.memory.put("live_version", runKey(RUN, "ord-1"), { version: "1.1.0", policy: 2, sinceVirtual: "2026-12-14T07:00:00-05:00" });
    s.ticket("T-3", text("E3"), { order_id: "HT-10102", customer_id: "C-3", email: "e3@example.com", delivered_at: "2026-10-20", lines: [{ line_id: "L1", name: "Summit Hiking Boots", paid: 16000 }] });
    const r = await s.send("T-3", "HT-10102");
    expect(r.status).toBe("handled");
    expect(s.h.replies[0]!.text).toMatch(/\$167\.20 in store credit or an exchange/);
    expect(s.h.replies[0]!.text).not.toMatch(/R10/);
    expect(s.h.statuses).toEqual([{ ticket_id: "T-3", status: "waiting_on_customer" }]);
    expect(s.world.callsTo("teamchat_request_approval")).toEqual([]);
    expect(s.h.refunds).toEqual([]);
    expect(s.h.credits).toEqual([]);
  });
});
