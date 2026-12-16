import { afterEach, describe as group, expect, it } from "vitest";
import { stubHandlers } from "./stub-handlers.js";
import { createBuildJob, RELEASE_NOTES } from "../src/build-job.js";
import { createDeliver } from "../src/deliver.js";
import { createFrontDoor } from "../src/front-door.js";
import { memoryLogger } from "../src/log.js";
import { openMemory } from "../src/memory.js";
import { createOrderFlow } from "../src/order-flow.js";
import { createItemHandler, RelayLoop, rememberReplies } from "../src/relay-loop.js";
import { FakeRelay } from "./fake-relay.js";
import { APP_TOKEN, FACTORY_TOKEN, FakeWorld } from "./fake-world.js";

const loops: RelayLoop[] = [];
afterEach(async () => {
  await Promise.all(loops.splice(0).map((l) => l.stop()));
});

/** The whole harness on a fake relay and a fake world. */
function start(world = new FakeWorld(), now?: () => number) {
  const relay = new FakeRelay();
  const memory = openMemory(":memory:");
  const log = memoryLogger();
  const buildJob = createBuildJob({ memory, logger: log.logger, connect: world.connect, retryPausesMs: [5, 10], now });
  const orders = createOrderFlow({ memory, logger: log.logger, buildJob, connect: world.connect });
  const deliver = createDeliver({ memory, logger: log.logger, handlers: stubHandlers });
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
  const call = async (tool: string, args: Record<string, unknown>) => {
    const id = `m-${++n}`;
    relay.push({ message_id: id, kind: "call", tool, args, sent_at: new Date().toISOString(), deadline_ms: Date.now() + 10_000 });
    await relay.waitForReplies([id]);
    return relay.replies.get(id);
  };
  return { world, orders, log, call, memory };
}

const inOneHour = () => new Date(Date.now() + 3_600_000).toISOString();
const order = (over: Record<string, unknown> = {}, worldOver: Record<string, unknown> = {}) => ({
  order_id: "ord-1",
  run_id: "run-1",
  kind: "new_product",
  client_name: "Halden Trail",
  request_text: "Build our returns desk.",
  virtual_now: "2026-12-14T08:00:00-05:00",
  world: {
    mcp_url: "https://simhours.example/api/mcp/runs/run-1",
    factory_token: FACTORY_TOKEN,
    app_token: APP_TOKEN,
    expires_at: inOneHour(),
    ...worldOver,
  },
  ...over,
});

group("build job", () => {
  it("runs view → policy pages → mark_build_complete with the factory token, then order_status says live", async () => {
    const h = start();
    await h.call("submit_order", order());
    await h.orders.idle();

    expect(h.world.calls.map((c) => c.tool)).toEqual(["view", "policy_list", "policy_read", "mark_build_complete"]);
    expect(new Set(h.world.calls.map((c) => c.role))).toEqual(new Set(["factory"]));
    expect(h.world.callsTo("policy_read")[0]!.args).toEqual({ policy_id: "returns" });
    expect(await h.call("order_status", { order_id: "ord-1" })).toMatchObject({ output: { state: "live", release: "1.0.0" } });
  });

  it("sends mark_build_complete with version and product_id, and no webhook_url or endpoints (relay)", async () => {
    const h = start();
    await h.call("submit_order", order());
    await h.orders.idle();
    expect(h.world.callsTo("mark_build_complete")[0]!.args).toEqual({
      order_id: "ord-1",
      release: { product_id: "ord-1", version: "1.0.0", notes: RELEASE_NOTES },
    });
  });

  it("logs view, policy_list and policy_read results", async () => {
    const h = start();
    await h.call("submit_order", order());
    await h.orders.idle();
    const names = h.log.events.map((e) => e.event);
    expect(names).toEqual(expect.arrayContaining(["world_view", "world_tools", "world_policy_list", "world_policy_read", "build_marked_complete"]));
    expect(h.log.events.find((e) => e.event === "world_view")!.view).toMatchObject({ phase: "build" });
  });

  it("deliveries after the build are served by the version mark_build_complete reported", async () => {
    const h = start();
    await h.call("submit_order", order());
    await h.orders.idle();
    expect(
      await h.call("deliver", { product_id: "ord-1", request_id: "r-1", kind: "ticket.created", virtual_now: "x", payload: {} }),
    ).toMatchObject({ output: { served_by_version: "1.0.0" } });
  });

  it("a mark_build_complete whose answer was lost is sent again, and the second call is harmless", async () => {
    const world = new FakeWorld();
    world.failNetwork.mark_build_complete = 1;
    const h = start(world);
    await h.call("submit_order", order());
    await h.orders.idle();
    expect(world.callsTo("mark_build_complete")).toHaveLength(2);
    expect(await h.call("order_status", { order_id: "ord-1" })).toMatchObject({ output: { state: "live" } });
  }, 10_000);

  it("marks the order failed if mark_build_complete is refused", async () => {
    const world = new FakeWorld();
    world.errors.mark_build_complete = "phase_closed";
    const h = start(world);
    await h.call("submit_order", order());
    await h.orders.idle();
    expect(await h.call("order_status", { order_id: "ord-1" })).toMatchObject({
      output: { state: "failed", note: expect.stringContaining("phase_closed") },
    });
  });

  it("goes on when the policy pages fail (the rules are in code)", async () => {
    const world = new FakeWorld();
    world.errors.policy_list = "tool_not_allowed";
    const h = start(world);
    await h.call("submit_order", order());
    await h.orders.idle();
    expect(world.callsTo("mark_build_complete")).toHaveLength(1);
  });

  it("checks expires_at before each step: near the limit, the order fails and mark is not called", async () => {
    let fake = Date.now();
    // 40 s left at arrival: view may start (it needs 30 s), but view takes 15 s of the 40.
    const world = new FakeWorld();
    const plain = world.connect;
    world.connect = async (a) => {
      const c = await plain(a);
      return {
        ...c,
        callTool: async (name, args, t) => {
          const r = await c.callTool(name, args, t);
          if (name === "view") fake += 15_000;
          return r;
        },
      };
    };
    const h = start(world, () => fake);
    await h.call("submit_order", order({}, { expires_at: new Date(Date.now() + 40_000).toISOString() }));
    await h.orders.idle();
    expect(world.callsTo("view")).toHaveLength(1);
    expect(world.callsTo("mark_build_complete")).toHaveLength(0);
    expect(await h.call("order_status", { order_id: "ord-1" })).toMatchObject({
      output: { state: "failed", note: expect.stringContaining("expires_at") },
    });
  });

  it("does not treat an expires_at that is not after the order's arrival as a limit (Check contract style)", async () => {
    const h = start();
    await h.call("submit_order", order({}, { expires_at: "2026-01-05T08:00:00+00:00" }));
    await h.orders.idle();
    expect(h.log.events.some((e) => e.event === "expires_at_ignored")).toBe(true);
    expect(h.world.callsTo("mark_build_complete")).toHaveLength(1);
  });

  it("a change order makes no world call yet (ticket 18) and says so", async () => {
    const h = start();
    await h.call("submit_order", order({ order_id: "chg-1", kind: "change", product_id: "ord-1" }));
    await h.orders.idle();
    expect(h.world.calls).toEqual([]);
    expect(await h.call("order_status", { order_id: "chg-1" })).toMatchObject({
      output: { state: "failed", note: expect.stringContaining("ticket 18") },
    });
  });
});

group("tokens", () => {
  it("the refund desk's client uses the app token, which cannot call factory tools", async () => {
    const h = start();
    await h.call("submit_order", order());
    await h.orders.idle();
    const desk = h.orders.appClient("ord-1")!;
    expect(desk.role).toBe("app");
    await desk.call("helpdesk_get_ticket", { ticket_id: "T-1" });
    await expect(desk.call("mark_build_complete", { order_id: "x", release: {} })).rejects.toMatchObject({
      code: "tool_not_allowed",
    });
    const deskCalls = h.world.calls.filter((c) => c.tool === "helpdesk_get_ticket" || c.args.order_id === "x");
    expect(deskCalls.map((c) => c.role)).toEqual(["app", "app"]);
  });

  it("there is no app client for an unknown product", () => {
    const h = start();
    expect(h.orders.appClient("nope")).toBeUndefined();
  });
});
