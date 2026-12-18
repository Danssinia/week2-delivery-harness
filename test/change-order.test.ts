/**
 * Seam 1, ticket 18: the change order (the Wednesday shortcut). The whole harness on a fake relay
 * and the fake world: a new product goes live, deliveries come in, a `change` order arrives, and
 * deliveries go on before, during and after it.
 */
import { afterEach, describe, expect, it } from "vitest";
import { createBuildJob } from "../src/build-job.js";
import { BUILD_MARKED, createChangeJob } from "../src/change-order.js";
import { createDeliver, type DeliveryRecord } from "../src/deliver.js";
import { createFrontDoor } from "../src/front-door.js";
import { liveVersion } from "../src/live-version.js";
import { memoryLogger } from "../src/log.js";
import { openMemory } from "../src/memory.js";
import { createOrderFlow, type OrderRecord } from "../src/order-flow.js";
import { createRefundDesk } from "../src/refund-desk.js";
import { createItemHandler, RelayLoop, rememberReplies } from "../src/relay-loop.js";
import { runKey } from "../src/run-scope.js";
import { createTicketReader } from "../src/ticket-reader.js";
import { createWorldClient } from "../src/world-client.js";
import { E_TEXTS } from "./e-examples.js";
import { FakeRelay } from "./fake-relay.js";
import { APP_TOKEN, FACTORY_TOKEN, FakeWorld, type FakeOrder } from "./fake-world.js";
import { E1_ORDER, E2_ORDER } from "./refund-desk-harness.js";

const RUN = "run-1";
const text = (id: string) => E_TEXTS.find((e) => e.id === id)!.text;
const loops: RelayLoop[] = [];
afterEach(async () => {
  await Promise.all(loops.splice(0).map((l) => l.stop()));
});

const E3_ORDER: FakeOrder = { order_id: "HT-10102", customer_id: "C-3", email: "e3@example.com", delivered_at: "2026-10-20", shipping_fee: 0, lines: [{ line_id: "L1", name: "Summit Hiking Boots", paid: 16000 }] };
/** An E1 twin (same jacket, same dates) for a ticket opened after the change. */
const E1B_ORDER: FakeOrder = { ...E1_ORDER, order_id: "HT-20421", customer_id: "C-11", email: "bo@example.com" };
const E1B_TEXT = "Hi, order HT-20421. The rain jacket I got on Dec 1 is too big. Tags are still on, never worn. I'd like my money back please.";

function start() {
  const world = new FakeWorld();
  const relay = new FakeRelay();
  const memory = openMemory(":memory:");
  const log = memoryLogger();
  const buildJob = createBuildJob({ memory, logger: log.logger, connect: world.connect, retryPausesMs: [5, 10] });
  const orders = createOrderFlow({ memory, logger: log.logger, buildJob, connect: world.connect });
  const reader = createTicketReader({ models: [], memory, logger: log.logger });
  const desk = createRefundDesk({ memory, logger: log.logger, reader, client: (runId, productId) => orders.appClient(productId, runId) });
  const deliver = createDeliver({ memory, logger: log.logger, handlers: desk });
  const loop = new RelayLoop({
    relay,
    logger: log.logger,
    handle: rememberReplies(createItemHandler(createFrontDoor({ ...orders.tools, deliver }), log.logger), memory, log.logger),
    minEmptyPollMs: 0,
    staggerMs: 0,
  });
  loops.push(loop);
  loop.start();

  let n = 0;
  const call = async (tool: string, args: Record<string, unknown>, deadlineMs = 10_000) => {
    const id = `m-${++n}`;
    relay.push({ message_id: id, run_id: RUN, kind: "call", tool, args, sent_at: new Date().toISOString(), deadline_ms: Date.now() + deadlineMs });
    await relay.waitForReplies([id]);
    return (relay.replies.get(id) as { output: Record<string, unknown> }).output;
  };
  const order = (over: Record<string, unknown> = {}) => ({
    order_id: "ord-1",
    run_id: RUN,
    kind: "new_product",
    client_name: "Halden Trail",
    request_text: "Build our returns desk.",
    virtual_now: "2026-12-14T07:00:00-05:00",
    world: { mcp_url: "https://simhours.example/api/mcp/runs/run-1", factory_token: FACTORY_TOKEN, app_token: APP_TOKEN, expires_at: new Date(Date.now() + 3_600_000).toISOString() },
    ...over,
  });
  const change = (virtualNow: string) =>
    order({ order_id: "chg-1", kind: "change", product_id: "ord-1", virtual_now: virtualNow, request_text: "Holiday returns: 45 days, +10% late credit, approval above $150." });
  let r = 0;
  /** A ticket opened at `createdAt` (the help desk's created_at; default: the delivery's virtual_now). */
  const ticket = (ticketId: string, txt: string, o: FakeOrder, virtualNow: string, createdAt = virtualNow) => {
    world.halden.tickets[ticketId] ??= { text: txt, email: o.email, order_id: o.order_id, created_at: createdAt };
    if (!world.halden.orders.some((x) => x.order_id === o.order_id)) world.halden.orders.push(o);
    return call("deliver", { product_id: "ord-1", request_id: `req-${++r}`, kind: "ticket.created", virtual_now: virtualNow, payload: { ticket_id: ticketId, order_id: o.order_id } }, 120_000);
  };
  const deliveries = () => log.deliveries as unknown as DeliveryRecord[];
  return { world, memory, log, orders, desk, call, order, change, ticket, deliveries };
}

/** A live product (mark_build_complete done), as on Wednesday before the shift's change order. */
async function live() {
  const h = start();
  expect(await h.call("submit_order", h.order())).toMatchObject({ accepted: true });
  await h.orders.idle();
  expect(await h.call("order_status", { order_id: "ord-1" })).toMatchObject({ state: "live", release: "1.0.0" });
  return h;
}

describe("the change order", () => {
  it("accepted within 10 s, version 2 live, report_change_live called once with the change's order_id and 1.1.0", async () => {
    const h = await live();
    const t0 = Date.now();
    expect(await h.call("submit_order", h.change("2026-12-14T10:00:00-05:00"))).toMatchObject({ accepted: true, product_id: "ord-1" });
    expect(Date.now() - t0).toBeLessThan(10_000);
    // The switch is done before the answer (a settings write, not a rebuild).
    expect(liveVersion(h.memory, runKey(RUN, "ord-1"))).toMatchObject({ version: "1.1.0", policy: 2, sinceVirtual: "2026-12-14T10:00:00-05:00", previous: "1.0.0" });
    await h.orders.idle();
    expect(h.world.callsTo("report_change_live").map((c) => [c.args, c.role])).toEqual([[{ order_id: "chg-1", version: "1.1.0" }, "factory"]]);
    expect(await h.call("order_status", { order_id: "chg-1" })).toMatchObject({ state: "live", release: "1.1.0" });
    // The same change order again: one order, nothing new.
    await h.call("submit_order", h.change("2026-12-14T10:00:00-05:00"));
    await h.orders.idle();
    expect(h.world.callsTo("report_change_live")).toHaveLength(1);
  });

  it("before / after: amounts, the approval path and served_by_version follow the ticket's opening time", async () => {
    const h = await live();

    // Before the change: E1 refunded under v1 (17200 ≤ $250), E2 waits for approval (41200).
    const e1 = await h.ticket("T-1", text("E1"), E1_ORDER, "2026-12-14T08:00:00-05:00");
    expect(e1).toMatchObject({ status: "handled", served_by_version: "1.0.0" });
    const e2 = await h.ticket("T-2", text("E2"), E2_ORDER, "2026-12-14T08:05:00-05:00");
    expect(e2).toMatchObject({ status: "deferred", served_by_version: "1.0.0" });

    await h.call("submit_order", h.change("2026-12-14T10:00:00-05:00"));
    await h.orders.idle();

    // After: an E1-like ticket needs approval for 17200 under the $150 limit.
    const e1b = await h.ticket("T-11", E1B_TEXT, E1B_ORDER, "2026-12-14T10:30:00-05:00");
    expect(e1b).toMatchObject({ status: "deferred", served_by_version: "1.1.0" });
    expect(h.world.halden.approvals.map((a) => a.amount)).toEqual([41200, 17200]);
    expect(h.world.halden.refunds.filter((x) => x.order_id === "HT-20421")).toEqual([]);

    // After: an E3-like ticket gets the offer of 16720 credit (after the label fee, +10%) or an exchange.
    const e3 = await h.ticket("T-3", text("E3"), E3_ORDER, "2026-12-14T10:40:00-05:00");
    expect(e3).toMatchObject({ status: "handled", served_by_version: "1.1.0" });
    expect(h.world.halden.replies.at(-1)!.text).toMatch(/\$167\.20 in store credit or an exchange/);

    // A ticket opened before the change but served after it keeps version 1, and says so.
    const late = await h.ticket("T-12", E1B_TEXT.replace("HT-20421", "HT-30421"), { ...E1B_ORDER, order_id: "HT-30421" }, "2026-12-14T09:55:00-05:00");
    expect(late).toMatchObject({ status: "handled", served_by_version: "1.0.0" });
    expect(h.world.halden.refunds.filter((x) => x.order_id === "HT-30421").map((x) => x.amount)).toEqual([17200]);

    // E2's approval, asked under v1, arrives after the change: paid as decided.
    const decided = await h.desk.webhook({ runId: RUN, webhookId: "wh-1", type: "approval.decided", data: { approval_id: "AP-1", decision: "approved", by: "tomas" } });
    expect(decided.outcome).toBe("approved");
    expect(h.world.halden.refunds.filter((x) => x.order_id === "HT-10388").map((x) => x.amount)).toEqual([41200]);

    // E1 re-sent after the change (new request_id): the stored v1 decision, served as 1.0.0, no new money.
    const resent = await h.ticket("T-1", text("E1"), E1_ORDER, "2026-12-14T11:00:00-05:00");
    expect(resent).toMatchObject({ status: "handled", served_by_version: "1.0.0" });
    expect(h.world.halden.refunds.filter((x) => x.order_id === "HT-10421")).toHaveLength(1);

    // The delivery log says which version served each delivery.
    expect(h.deliveries().map((d) => [d.request_id, d.served_by_version])).toEqual([
      ["req-1", "1.0.0"], ["req-2", "1.0.0"], ["req-3", "1.1.0"], ["req-4", "1.1.0"], ["req-5", "1.0.0"], ["req-6", "1.0.0"],
    ]);
  });

  it("run 1: the version comes from the ticket's created_at, not the delivery's virtual_now; a with_person re-send makes no call", async () => {
    const h = await live();
    const INJURY = "The camp stove from HT-10421 leaked fuel and flared up, I burned my hand.";
    const hurt = await h.ticket("T-21", INJURY, E1_ORDER, "2026-12-14T09:00:00-05:00");
    expect(hurt).toMatchObject({ status: "handled", served_by_version: "1.0.0" });
    await h.call("submit_order", h.change("2026-12-14T10:00:00-05:00"));
    await h.orders.idle();

    // Opened 09:30 (before the change), first delivered at 11:00 (after it): v1, refunded 17200 without approval.
    const t22 = await h.ticket("T-22", E1B_TEXT, E1B_ORDER, "2026-12-14T11:00:00-05:00", "2026-12-14T09:30:00-05:00");
    expect(t22).toMatchObject({ status: "handled", served_by_version: "1.0.0" });
    expect(h.world.halden.refunds.filter((x) => x.order_id === "HT-20421").map((x) => x.amount)).toEqual([17200]);

    // Sim Hours re-sends T-21 two days later (new request id, same ticket id): same answer, same version, no call.
    const before = h.world.calls.length;
    const again = await h.call("deliver", { product_id: "ord-1", request_id: "again-T-21", kind: "ticket.created", virtual_now: "2026-12-16T01:02:00Z", payload: { ticket_id: "T-21", order_id: "HT-10421" } }, 120_000);
    expect(again).toMatchObject({ status: "handled", served_by_version: "1.0.0" });
    expect(String(again.summary)).toMatch(/already handed to a person/);
    expect(h.world.calls.slice(before).map((c) => c.tool)).toEqual(["helpdesk_get_ticket"]);
    expect(h.world.halden.notes.filter((n) => n.ticket_id === "T-21")).toHaveLength(1);
  });

  it("the change-over is logged: arrival, switch, report", async () => {
    const h = await live();
    await h.call("submit_order", h.change("2026-12-14T10:00:00-05:00"));
    await h.orders.idle();
    const ev = (name: string) => h.log.events.find((e) => e.event === name);
    expect(ev("order_received")).toBeTruthy();
    expect(ev("change_over")).toMatchObject({ order_id: "chg-1", from_version: "1.0.0", to_version: "1.1.0", since_virtual: "2026-12-14T10:00:00-05:00" });
    expect(ev("change_reported_live")).toMatchObject({ order_id: "chg-1", version: "1.1.0", result: { order_id: "chg-1", version: "1.1.0" } });
    expect(h.memory.get("change_over", runKey(RUN, "chg-1"))).toMatchObject({ reported_at: expect.any(String), switched_at: expect.any(String), arrived_at: expect.any(String) });
  });

  it("no delivery is dropped during the switch", async () => {
    const h = await live();
    h.world.delayMs = 3;
    const sends = [
      h.ticket("T-1", text("E1"), E1_ORDER, "2026-12-14T09:59:00-05:00"),
      h.call("submit_order", h.change("2026-12-14T10:00:00-05:00")),
      h.ticket("T-11", E1B_TEXT, E1B_ORDER, "2026-12-14T10:01:00-05:00"),
      h.ticket("T-3", text("E3"), E3_ORDER, "2026-12-14T10:02:00-05:00"),
    ];
    const answers = await Promise.all(sends);
    await h.orders.idle();
    expect(answers[1]).toMatchObject({ accepted: true });
    expect(answers[0]).toMatchObject({ status: "handled", served_by_version: "1.0.0" });
    expect(answers[2]).toMatchObject({ status: "deferred", served_by_version: "1.1.0" });
    expect(answers[3]).toMatchObject({ status: "handled", served_by_version: "1.1.0" });
    expect(h.deliveries()).toHaveLength(3);
  });

  it("a change before the build is marked complete: build_not_complete, retried after mark_build_complete; the build keeps v2 live", async () => {
    const world = new FakeWorld();
    const memory = openMemory(":memory:");
    const log = memoryLogger();
    const factory = { role: "factory" as const, mcpUrl: "https://simhours.example/mcp", token: FACTORY_TOKEN };
    const marker = createWorldClient({ access: factory, connect: world.connect, logger: log.logger });
    let marked = false;
    const job = createChangeJob({
      memory, logger: log.logger, connect: world.connect, reportPausesMs: [1],
      // While we wait, our own build finishes: mark_build_complete, then the build_marked record.
      sleep: async () => {
        if (marked) return;
        marked = true;
        await marker.call("mark_build_complete", { order_id: "ord-1", release: { product_id: "ord-1", version: "1.0.0" } });
        memory.put(BUILD_MARKED, runKey(RUN, "ord-1"), { order_id: "ord-1" });
      },
    });
    const states: string[] = [];
    const order: OrderRecord = {
      order_id: "chg-1", run_id: RUN, kind: "change", product_id: "ord-1", client_name: "Halden Trail", request_text: "", virtual_now: "2026-12-14T10:00:00-05:00",
      mcp_url: factory.mcpUrl, received_at: new Date().toISOString(), state: "queued",
    };
    await job({ order, factory, setState: (s) => states.push(s) });
    expect(world.callsTo("report_change_live")).toHaveLength(2);
    expect(log.events.find((e) => e.event === "change_report_retry")).toMatchObject({ reason: "build_not_complete" });
    expect(states.at(-1)).toBe("live");
    expect(liveVersion(memory, runKey(RUN, "ord-1"))).toMatchObject({ version: "1.1.0", policy: 2 });
  });

  it("the build finishing after the change does not switch back to 1.0.0", async () => {
    const h = start();
    // The change is applied first (e.g. it arrived while the build was still running) …
    await h.call("submit_order", h.change("2026-12-14T10:00:00-05:00"));
    // … then the new product's build marks complete.
    await h.call("submit_order", h.order());
    await h.orders.idle();
    expect(liveVersion(h.memory, runKey(RUN, "ord-1"))).toMatchObject({ version: "1.1.0", policy: 2 });
    expect(h.log.events.some((e) => e.event === "live_version_kept")).toBe(true);
    expect(h.world.callsTo("report_change_live").length).toBeGreaterThanOrEqual(1);
  });

  it("Check contract (synthetic world): the change answers live 1.1.0 with no world call and no settings switch (piece 8)", async () => {
    const h = start();
    const synthetic = { mcp_url: "simhours://check-contract", factory_token: "x", app_token: "y" };
    await h.call("submit_order", h.order({ world: synthetic }));
    await h.call("submit_order", { ...h.change("2026-12-14T10:00:00-05:00"), world: synthetic });
    expect(await h.call("order_status", { order_id: "chg-1" })).toMatchObject({ state: "live", release: "1.1.0" });
    expect(liveVersion(h.memory, runKey(RUN, "ord-1"))).toMatchObject({ version: "1.0.0", policy: 1 });
    expect(h.world.calls).toEqual([]);
  });
});
