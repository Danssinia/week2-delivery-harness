/**
 * Seam 1, ticket 17: re-sent requests (new request_id, new ticket id, forgotten keys, a restart)
 * and the help desk 503 outage, through `deliver`, the refund desk and the fake world (real reply
 * envelope, strict schemas, refunds capped by what is left on the line).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runKey } from "../src/run-scope.js";
import { E_TEXTS } from "./e-examples.js";
import { FakeWorld } from "./fake-world.js";
import { E1_ORDER, E2_ORDER, RUN, setup } from "./refund-desk-harness.js";

const text = (id: string) => E_TEXTS.find((e) => e.id === id)!.text;
const E1 = text("E1");
/** Forget our own per-line record, as if it were lost: only the order's refunded amount is left. */
const loseOurRecord = (s: ReturnType<typeof setup>, order: string, line: string, action = "refund") =>
  s.memory.put("money_done", runKey(RUN, `money:${order}:${line}:${action}`), null);

describe("re-sent requests", () => {
  it("E1 re-sent with a new request_id: same decision, one refund, no remainder refund (the R6 trap)", async () => {
    const s = setup();
    s.ticket("T-1", E1, E1_ORDER);
    const first = await s.send("T-1", "HT-10421");
    const again = await s.send("T-1", "HT-10421");
    expect(first.status).toBe("handled");
    expect(again).toMatchObject({ status: "handled", served_by_version: "1.0.0" });
    expect(String(again.summary)).toContain("refunded $172.00");
    expect(s.h.refunds).toEqual([{ order_id: "HT-10421", line_id: "L1", amount: 17200, key: `${RUN}:T-1:L1:refund` }]);
    expect(s.world.callsTo("payments_refund")).toHaveLength(1);
    expect(s.log.events.some((e) => e.event === "refund_desk_decision_reused")).toBe(true);
  });

  it("the payments service forgets its keys: our record stops the payment, no call made", async () => {
    const s = setup();
    s.ticket("T-1", E1, E1_ORDER);
    await s.send("T-1", "HT-10421");
    s.world.forgetKeys();
    await s.send("T-1", "HT-10421");
    expect(s.h.refunds).toHaveLength(1);
    expect(s.world.callsTo("payments_refund")).toHaveLength(1);
  });

  it("forgotten keys and our record lost: the order's refunded amount alone stops it", async () => {
    const s = setup();
    s.ticket("T-1", E1, E1_ORDER);
    await s.send("T-1", "HT-10421");
    s.world.forgetKeys();
    loseOurRecord(s, "HT-10421", "L1");
    const again = await s.send("T-1", "HT-10421");
    expect(again.status).toBe("handled");
    expect(s.h.refunds).toHaveLength(1);
    expect(s.world.callsTo("payments_refund")).toHaveLength(1);
    expect(s.log.events.find((e) => e.event === "refund_already_on_order")).toMatchObject({ amount: 17200, refunded_now: 17200, refunded_before: 0 });
  });

  it("a kit part (two parts share one order line): the refunded check still stops the second payment", async () => {
    const s = setup();
    const kit = {
      order_id: "HT-10412", customer_id: "C-9", email: "k@example.com", delivered_at: "2026-12-02", shipping_fee: 0,
      lines: [{ line_id: "L1", name: "Trailhead Cook Kit", paid: 12000, kit_parts: [{ part_id: "P-POT", name: "Pot", list_price: 8000 }, { part_id: "P-PAN", name: "Pan", list_price: 6000 }] }],
    };
    s.ticket("T-9", text("E9"), kit);
    await s.send("T-9", "HT-10412");
    s.world.forgetKeys();
    loseOurRecord(s, "HT-10412", "L1/P-PAN");
    await s.send("T-9", "HT-10412");
    expect(s.h.refunds.map((r) => r.amount)).toEqual([4343]);
  });

  it("Sim Hours re-sends under a new ticket id (same order, same text): the stored decision, no second refund", async () => {
    const s = setup();
    s.ticket("T-1", E1, E1_ORDER);
    await s.send("T-1", "HT-10421");
    s.ticket("T-1-again", E1, E1_ORDER);
    const again = await s.send("T-1-again", "HT-10421");
    expect(again.status).toBe("handled");
    expect(s.h.refunds).toHaveLength(1);
    expect(s.world.callsTo("payments_refund")).toHaveLength(1);
    expect(s.log.events.find((e) => e.event === "refund_desk_same_order_and_text")).toMatchObject({ first_ticket: "T-1" });
    // The new ticket gets the same answer and is closed the same way.
    expect(s.h.replies.map((r) => r.ticket_id)).toEqual(["T-1", "T-1-again"]);
    expect(s.h.replies[1]!.text).toBe(s.h.replies[0]!.text);
    expect(s.h.statuses.at(-1)).toEqual({ ticket_id: "T-1-again", status: "solved" });
  });

  it("E2 re-sent under a new ticket id while its approval is pending: not asked again", async () => {
    const s = setup();
    s.ticket("T-2", text("E2"), E2_ORDER);
    await s.send("T-2", "HT-10388");
    s.ticket("T-2b", text("E2"), E2_ORDER);
    const again = await s.send("T-2b", "HT-10388");
    expect(again.status).toBe("deferred");
    expect(String(again.summary)).toMatch(/already waits for approval AP-1/);
    expect(s.h.approvals).toHaveLength(1);
    expect(s.h.refunds).toEqual([]);
  });

  it("a ticket handed to a person before the policy, re-sent: same answer, no second note or status call", async () => {
    const s = setup();
    s.ticket("T-5", "", E1_ORDER);
    const first = await s.send("T-5", "HT-10421");
    expect(first).toMatchObject({ status: "handled", served_by_version: "1.0.0" });
    const again = await s.send("T-5", "HT-10421", { request_id: "again-T-5", virtual_now: "2026-12-16T01:02:00Z" });
    expect(again).toMatchObject({ status: "handled", served_by_version: "1.0.0" });
    expect(String(again.summary)).toMatch(/already handed to a person.*no customer text/);
    expect(s.world.callsTo("helpdesk_note")).toHaveLength(1);
    expect(s.world.callsTo("helpdesk_set_status")).toHaveLength(1);
  });

  it("two copies of the same ticket at the same time: one piece of work, one refund", async () => {
    const s = setup();
    s.world.delayMs = 5;
    s.ticket("T-1", E1, E1_ORDER);
    const [a, b] = await Promise.all([s.send("T-1", "HT-10421"), s.send("T-1", "HT-10421")]);
    expect([a.status, b.status]).toEqual(["handled", "handled"]);
    expect(s.h.refunds).toHaveLength(1);
    expect(s.world.callsTo("helpdesk_get_ticket")).toHaveLength(1);
    expect(s.log.events.some((e) => e.event === "ticket_already_running")).toBe(true);
  });

  describe("restart between the first send and the re-send", () => {
    let dir: string | undefined;
    afterEach(() => dir && rmSync(dir, { recursive: true, force: true }));

    it("same result, no second refund, even with the world's keys forgotten", async () => {
      dir = mkdtempSync(join(tmpdir(), "halden-restart-"));
      const world = new FakeWorld();
      const path = join(dir, "memory.sqlite");
      const before = setup({ world, memoryPath: path });
      before.ticket("T-1", E1, E1_ORDER);
      const first = await before.send("T-1", "HT-10421");
      before.memory.close();
      world.forgetKeys();

      const after = setup({ world, memoryPath: path });
      const again = await after.send("T-1", "HT-10421", { request_id: "req-after-restart" });
      expect(again.status).toBe(first.status);
      expect(world.halden.refunds).toHaveLength(1);
      expect(after.log.events.some((e) => e.event === "refund_desk_decision_reused")).toBe(true);
      after.memory.close();
    });
  });
});

describe("help desk 503 outage", () => {
  it("a short 503 burst → retried with the same keys, handled", async () => {
    const s = setup();
    s.world.fail503.helpdesk_get_ticket = 3;
    s.world.fail503.helpdesk_reply = 2;
    s.ticket("T-1", E1, E1_ORDER);
    const r = await s.send("T-1", "HT-10421", {}, Date.now() + 120_000);
    expect(r.status).toBe("handled");
    expect(s.h.refunds).toHaveLength(1);
    expect(s.h.replies).toHaveLength(1);
    expect(s.world.callsTo("helpdesk_reply").map((c) => c.args.idempotency_key)).toEqual(Array(3).fill(`${RUN}:T-1:ticket:reply-refund`));
    expect(s.log.events.filter((e) => e.event === "world_retry_503")).toHaveLength(5);
  });

  it("an outage longer than the deadline → deferred in time; the work completes once after the outage", async () => {
    // Deadline 15.4 s away, margin 15 s: the answer is due in about 400 ms; the help desk is down for 1.2 s.
    const s = setup({ retryPausesMs: [50] });
    s.ticket("T-1", E1, E1_ORDER);
    s.world.outage = { prefixes: ["helpdesk_"], untilMs: Date.now() + 1_200 };
    const started = Date.now();
    const r = await s.send("T-1", "HT-10421", {}, Date.now() + 15_400);
    const tookMs = Date.now() - started;

    expect(r.status).toBe("deferred");
    expect(String(r.summary)).toMatch(/goes on in the background with the same idempotency keys/);
    expect(tookMs).toBeLessThan(1_000);
    expect(s.h.refunds).toEqual([]);
    expect(s.deliveries().at(-1)).toMatchObject({ request_id: "req-1", status: "deferred" });

    // A re-send while the outage lasts joins the running work.
    const again = await s.send("T-1", "HT-10421", {}, Date.now() + 15_300);
    expect(again.status).toBe("deferred");

    await s.desk.idle();
    expect(s.h.refunds).toEqual([{ order_id: "HT-10421", line_id: "L1", amount: 17200, key: `${RUN}:T-1:L1:refund` }]);
    expect(s.h.replies).toHaveLength(1);
    expect(s.h.statuses).toEqual([{ ticket_id: "T-1", status: "solved" }]);
    const bg = s.log.events.filter((e) => e.event === "delivery_finished_in_background");
    expect(bg).toHaveLength(1);
    expect(bg[0]).toMatchObject({ request_id: "req-1", status: "handled" });

    // After recovery, the same ticket again: the stored decision, nothing new.
    const later = await s.send("T-1", "HT-10421");
    expect(later.status).toBe("handled");
    expect(s.h.refunds).toHaveLength(1);
    expect(s.h.replies).toHaveLength(1);
  });

  it("TK-122 (run 1): get_ticket, note and set_status all answer status unavailable → never 'handled'; deferred, then finished once", async () => {
    const s = setup({ retryPausesMs: [50] });
    s.ticket("T-9", "The camp stove from HT-10421 leaked fuel and flared up, I burned my hand.", E1_ORDER);
    s.world.outage = { prefixes: ["helpdesk_"], untilMs: Date.now() + 1_000 };
    const r = await s.send("T-9", "HT-10421", {}, Date.now() + 15_400);
    expect(r.status).toBe("deferred");
    expect(s.h.notes).toEqual([]);
    expect(s.h.statuses).toEqual([]);
    expect(s.deliveries().at(-1)).toMatchObject({ status: "deferred" });

    await s.desk.idle();
    expect(s.h.notes).toHaveLength(1);
    expect(s.h.statuses).toEqual([{ ticket_id: "T-9", status: "with_person" }]);
    expect(s.h.refunds).toEqual([]);
    expect(s.log.events.filter((e) => e.event === "delivery_finished_in_background")).toHaveLength(1);
  });

  it("TK-121 (run 2): helpdesk_get_ticket fails with 'fetch failed' twice → retried, read, refunded; not handed to a person", async () => {
    const s = setup();
    s.world.failNetwork.helpdesk_get_ticket = 2;
    s.ticket("T-21", "I'd like to return the hiking boots from HT-10421 for a refund. Never worn.", E1_ORDER);
    const r = await s.send("T-21", "HT-10421", {}, Date.now() + 120_000);
    expect(r.status).toBe("handled");
    expect(s.world.callsTo("helpdesk_get_ticket")).toHaveLength(3);
    expect(s.log.events.filter((e) => e.event === "world_retry_network")).toHaveLength(2);
    expect(s.h.statuses).toEqual([{ ticket_id: "T-21", status: "solved" }]);
    expect(s.h.refunds).toHaveLength(1);
  });

  it("TK-122 (run 2): a network outage past the deadline → deferred; finished once in the background, same keys", async () => {
    const s = setup({ retryPausesMs: [50] });
    s.ticket("T-22", E1, E1_ORDER);
    s.world.networkOutage = { prefixes: ["helpdesk_"], untilMs: Date.now() + 1_000 };
    const r = await s.send("T-22", "HT-10421", {}, Date.now() + 15_400);
    expect(r.status).toBe("deferred");
    expect(s.h.notes).toEqual([]);
    await s.desk.idle();
    expect(s.h.refunds).toEqual([{ order_id: "HT-10421", line_id: "L1", amount: 17200, key: `${RUN}:T-22:L1:refund` }]);
    expect(s.h.replies).toHaveLength(1);
    expect(s.h.statuses).toEqual([{ ticket_id: "T-22", status: "solved" }]);
    expect(s.log.events.filter((e) => e.event === "delivery_finished_in_background")).toHaveLength(1);
  });

  it("with no deadline on the item, Halden's 120 s is assumed (answered at once when the work is quick)", async () => {
    const s = setup();
    s.ticket("T-1", E1, E1_ORDER);
    const r = await s.send("T-1", "HT-10421");
    expect(r.status).toBe("handled");
    expect(s.log.events.some((e) => e.event === "delivery_deferred_in_time")).toBe(false);
  });
});
