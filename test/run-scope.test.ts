/**
 * Second factory-contract-check run (2026-12-16): Sim Hours reused order_id "check-order-1" and the
 * request ids in a new run. Everything that detects a repeat is scoped to the run, so the second run
 * is handled fully again. Item shapes are the real ones (run_id at the item's top level).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createBuildJob } from "../src/build-job.js";
import { createDeliver, type DeliveryHandlers } from "../src/deliver.js";
import { createDiscovery } from "../src/discovery.js";
import { createFrontDoor } from "../src/front-door.js";
import { memoryLogger } from "../src/log.js";
import { openMemory } from "../src/memory.js";
import { createOrderFlow } from "../src/order-flow.js";
import { createItemHandler, RelayLoop, rememberReplies } from "../src/relay-loop.js";
import { idempotencyKey, runKey } from "../src/run-scope.js";
import { FakeRelay } from "./fake-relay.js";
import { APP_TOKEN, FACTORY_TOKEN, FakeWorld } from "./fake-world.js";

const RUN_1 = "01a27db5-c9dd-72e1-af33-64b3416ffda7";
const RUN_2 = "01a27dc3-37b2-722d-8540-5a7e30685e52";

const loops: RelayLoop[] = [];
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(loops.splice(0).map((l) => l.stop()));
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function start() {
  const world = new FakeWorld();
  world.people = [{ id: "sam", display_name: "Sam · Shop owner", role: "shop-owner", suggested_questions: [] }];
  const relay = new FakeRelay();
  const memory = openMemory(":memory:");
  const log = memoryLogger();
  let decided = 0;
  const handlers: DeliveryHandlers = {
    async ticketCreated(d) {
      decided++;
      return { status: "handled", summary: `decided ${d.request_id} in ${d.run_id}` };
    },
    async schedule() {
      return { status: "handled", summary: "noted" };
    },
  };
  const dir = mkdtempSync(join(tmpdir(), "harness-conv-"));
  dirs.push(dir);
  const discover = createDiscovery({ memory, logger: log.logger, conversationsDir: dir, maxQuestions: 3 });
  const buildJob = createBuildJob({ memory, logger: log.logger, connect: world.connect, discover, retryPausesMs: [5] });
  const orders = createOrderFlow({ memory, logger: log.logger, buildJob, connect: world.connect });
  const deliver = createDeliver({ memory, logger: log.logger, handlers });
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
  const call = async (runId: string, tool: string, args: Record<string, unknown>) => {
    const id = `msg_${++n}`;
    relay.push({ message_id: id, run_id: runId, kind: "call", tool, args, sent_at: new Date().toISOString(), deadline_ms: Date.now() + 10_000, delivery: 1 });
    await relay.waitForReplies([id]);
    return relay.replies.get(id) as { output?: Record<string, unknown> };
  };

  /** One whole contract-check run: the order, then CK-1, its re-send, and CK-2. */
  const run = async (runId: string) => {
    const order = await call(runId, "submit_order", {
      kind: "new_product",
      run_id: runId,
      order_id: "check-order-1",
      client_name: "Contract check shop",
      virtual_now: "2026-01-05T09:00:00Z",
      request_text: "Build an app that refunds what each ticket asks for and tells the customer.",
      world: {
        mcp_url: `https://simhours.example/api/mcp/runs/${runId}`,
        factory_token: FACTORY_TOKEN,
        app_token: APP_TOKEN,
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      },
    });
    await orders.idle();
    const ck = (requestId: string, payload: Record<string, unknown>, virtualNow: string) =>
      call(runId, "deliver", { kind: "ticket.created", payload, product_id: "check-order-1", request_id: requestId, virtual_now: virtualNow });
    const ck1 = await ck("CK-1", { order_id: "CKO-1", ticket_id: "CK-1" }, "2026-01-05T09:01:30Z");
    const ck1again = await ck("CK-1", { order_id: "CKO-1", repeat_of: "CK-1", ticket_id: "CK-1" }, "2026-01-05T09:02:00Z");
    const ck1b = await ck("CK-1b", { order_id: "CKO-1", repeat_of: "CK-1", ticket_id: "CK-1" }, "2026-01-05T09:02:10Z");
    const ck2 = await ck("CK-2", { order_id: "CKO-2", ticket_id: "CK-2" }, "2026-01-05T09:03:00Z");
    const status = await call(runId, "order_status", { order_id: "check-order-1" });
    return { order, ck1, ck1again, ck1b, ck2, status };
  };

  return { world, log, run, decided: () => decided, memory };
}

describe("a second run with the same order_id and request ids is handled fully again", () => {
  it("new order started, discovery and build run again, deliveries decided again", async () => {
    const h = start();
    const first = await h.run(RUN_1);
    expect(first.order.output).toMatchObject({ accepted: true });
    expect(first.status.output).toMatchObject({ state: "live" });
    expect(h.decided()).toBe(2); // CK-1 and CK-2; the re-sends reuse CK-1's decision
    expect(first.ck1again.output).toEqual(first.ck1.output);
    expect(first.ck1b.output).toEqual({ ...first.ck1.output, request_id: "CK-1b" });

    const viewsBefore = h.world.callsTo("view").length;
    const asksBefore = h.world.callsTo("ask_person").length;
    const second = await h.run(RUN_2);

    // The order is new in run 2: no order_repeat, the build job ran again.
    expect(h.log.events.some((e) => e.event === "order_repeat")).toBe(false);
    expect(h.world.callsTo("view").length).toBe(viewsBefore + 1);
    expect(h.world.callsTo("ask_person").length).toBeGreaterThan(asksBefore);
    expect(h.world.callsTo("mark_build_complete")).toHaveLength(2);
    expect(second.status.output).toMatchObject({ state: "live" });

    // Deliveries: CK-1 and CK-2 decided again for run 2, with run 2's answers.
    expect(h.decided()).toBe(4);
    expect(second.ck1.output).toMatchObject({ request_id: "CK-1", summary: `decided CK-1 in ${RUN_2}` });
    expect(second.ck2.output).toMatchObject({ summary: `decided CK-2 in ${RUN_2}` });
    // Within run 2, repeats are still repeats.
    expect(second.ck1again.output).toEqual(second.ck1.output);
    expect(second.ck1b.output).toEqual({ ...second.ck1.output, request_id: "CK-1b" });

    // Every delivery record names its run.
    expect(new Set(h.log.deliveries.map((d) => d.run_id))).toEqual(new Set([RUN_1, RUN_2]));
  });

  it("the same order_id twice within one run is still one order", async () => {
    const h = start();
    await h.run(RUN_1);
    await h.run(RUN_1);
    expect(h.log.events.filter((e) => e.event === "order_repeat")).toHaveLength(1);
    expect(h.world.callsTo("view")).toHaveLength(1);
    expect(h.decided()).toBe(2);
  });

  it("repeat_of is looked up in the same run only", async () => {
    const h = start();
    await h.run(RUN_1);
    // A run-2 re-send of CK-1 before run 2 ever saw CK-1: served as new, not run 1's decision.
    const memoryRun1 = h.memory.firstAnswer<Record<string, unknown>>("request_id", runKey(RUN_1, "CK-1"));
    expect(memoryRun1).toBeDefined();
    expect(h.memory.firstAnswer("request_id", runKey(RUN_2, "CK-1"))).toBeUndefined();
  });
});

describe("run-scoped keys", () => {
  it("runKey and idempotencyKey include the run", () => {
    expect(runKey(RUN_1, "CK-1")).toBe(`${RUN_1}/CK-1`);
    expect(runKey(undefined, "CK-1")).toBe("no-run/CK-1");
    expect(idempotencyKey(RUN_1, "CK-1", "L1", "refund")).toBe(`${RUN_1}:CK-1:L1:refund`);
    expect(idempotencyKey(RUN_1, "CK-1", "L1", "refund")).not.toBe(idempotencyKey(RUN_2, "CK-1", "L1", "refund"));
    expect(() => idempotencyKey(RUN_1)).toThrow();
  });
});
