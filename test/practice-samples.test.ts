import { describe, expect, it } from "vitest";
import { memoryLogger } from "../src/log.js";
import { samplePracticeShapes } from "../src/practice-samples.js";
import { createWorldClient } from "../src/world-client.js";
import { FACTORY_TOKEN, FakeWorld } from "./fake-world.js";

describe("practice samples during the build", () => {
  it("reads one ticket and its order from the practice copy and logs them whole, tokens masked", async () => {
    const world = new FakeWorld();
    world.halden.tickets["T-1001"] = { text: "Order HT-10421, too big. token eyJabcdefghijkl.mnopqrstu.vwxyz123", email: "ana@example.com" };
    world.halden.orders.push({ order_id: "HT-10421", customer_id: "C-1", email: "ana@example.com", delivered_at: "2026-12-01", shipping_fee: 695, lines: [{ line_id: "L1", name: "Rain Jacket", paid: 18000 }] });
    const log = memoryLogger();
    const client = createWorldClient({ access: { role: "factory", mcpUrl: "https://w", token: FACTORY_TOKEN }, connect: world.connect, logger: log.logger });
    const got = await samplePracticeShapes({ world: client, logger: log.logger, view: { brief: "Example: ticket T-1001 about order HT-10421." }, toolNames: [], ids: { run_id: "r" } });
    expect(got).toEqual({ ticket: true, order: true });
    const samples = log.events.filter((e) => e.event === "practice_sample");
    expect(samples.map((e) => e.tool)).toEqual(["helpdesk_get_ticket", "payments_get_order"]);
    expect(samples[1]!.reply).toMatchObject({ order: { id: "HT-10421", lines: { L1: { line_id: "L1", paid: 18000 } } } });
    expect(JSON.stringify(samples[0]!.reply)).not.toContain("eyJabcdefghijkl");
    // Only reads.
    expect(world.calls.every((c) => !("idempotency_key" in c.args))).toBe(true);
  });

  it("never throws: no ids, no tools → logged, nothing found", async () => {
    const world = new FakeWorld();
    world.errors.helpdesk_get_ticket = "not_found";
    const log = memoryLogger();
    const client = createWorldClient({ access: { role: "factory", mcpUrl: "https://w", token: FACTORY_TOKEN }, connect: world.connect, logger: log.logger });
    const got = await samplePracticeShapes({ world: client, logger: log.logger, view: { brief: "No ids here." }, toolNames: ["view"], ids: {} });
    expect(got).toEqual({ ticket: false, order: false });
    expect(log.events.find((e) => e.event === "practice_samples_done")).toBeTruthy();
  });

  it("run 1: no ids in view and a version string that looks like an email → the run-1 ids; the order from ticket.order_id", async () => {
    const world = new FakeWorld();
    world.halden.tickets["TK-101"] = { text: "Hi, the rain jacket from order HO-101 is too big.", email: "avery.cole@example.com", order_id: "HO-101", created_at: "2026-12-14T08:20:00-05:00" };
    world.halden.orders.push({ order_id: "HO-101", customer_id: "cust-101", email: "avery.cole@example.com", delivered_at: "2026-12-01", shipping_fee: 695, lines: [{ line_id: "L1", name: "Rain Jacket", paid: 18000 }] });
    const log = memoryLogger();
    const client = createWorldClient({ access: { role: "factory", mcpUrl: "https://w", token: FACTORY_TOKEN }, connect: world.connect, logger: log.logger });
    const got = await samplePracticeShapes({ world: client, logger: log.logger, view: { brief: "Services: helpdesk@2.0.0, payments@1.4.0." }, toolNames: [], ids: {} });
    expect(got).toEqual({ ticket: true, order: true });
    const samples = log.events.filter((e) => e.event === "practice_sample");
    expect(samples.map((e) => [e.tool, e.ticket_id ?? e.order_id])).toEqual([["helpdesk_get_ticket", "TK-101"], ["payments_get_order", "HO-101"]]);
    expect(samples[0]!.reply).toMatchObject({ text: expect.stringContaining("rain jacket"), ticket: { customer: "cust-101" } });
    expect(world.callsTo("payments_find_orders")).toEqual([]);
  });
});
