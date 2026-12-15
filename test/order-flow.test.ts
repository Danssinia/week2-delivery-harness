import { afterEach, describe as group, expect, it } from "vitest";
import { createFrontDoor } from "../src/front-door.js";
import { memoryLogger } from "../src/log.js";
import { openMemory } from "../src/memory.js";
import { createOrderFlow, type BuildContext, type BuildJob } from "../src/order-flow.js";
import { createItemHandler, RelayLoop, rememberReplies } from "../src/relay-loop.js";
import { FakeRelay } from "./fake-relay.js";

const loops: RelayLoop[] = [];
afterEach(async () => {
  await Promise.all(loops.splice(0).map((l) => l.stop()));
});

/** A harness on a fake relay, with a build job that records each world call it would make. */
function start(buildJob?: BuildJob) {
  const relay = new FakeRelay();
  const memory = openMemory(":memory:");
  const log = memoryLogger();
  const jobRuns: BuildContext[] = [];
  const worldCalls: string[] = [];
  const job: BuildJob =
    buildJob ??
    (async (ctx) => {
      jobRuns.push(ctx);
      worldCalls.push(`view @ ${ctx.factory.mcpUrl}`);
      ctx.setState("discovering");
    });
  const orders = createOrderFlow({
    memory,
    logger: log.logger,
    buildJob: async (ctx) => {
      if (buildJob) jobRuns.push(ctx);
      return job(ctx);
    },
  });
  const loop = new RelayLoop({
    relay,
    logger: log.logger,
    handle: rememberReplies(createItemHandler(createFrontDoor(orders.tools)), memory, log.logger),
    minEmptyPollMs: 0,
    staggerMs: 0,
  });
  loops.push(loop);
  loop.start();

  let n = 0;
  /** Sends one call item and returns its reply. */
  const call = async (tool: string, args: Record<string, unknown>, messageId = `m-${++n}`) => {
    relay.push({ message_id: messageId, kind: "call", tool, args, sent_wall_ms: Date.now() });
    await relay.waitForReplies([messageId]);
    return relay.replies.get(messageId);
  };
  return { relay, orders, log, jobRuns, worldCalls, call };
}

const world = (mcpUrl = "https://simhours.example/api/mcp/runs/run-1") => ({
  mcp_url: mcpUrl,
  factory_token: "eyJ.factory",
  app_token: "eyJ.app",
  webhook_secret: "whsec_a",
  inbound_url: "https://simhours.example/api/hooks/runs/run-1",
  inbound_secret: "whsec_b",
  expires_at: "2026-12-15T23:00:00+00:00",
});

const order = (over: Record<string, unknown> = {}) => ({
  order_id: "ord-1",
  run_id: "run-1",
  kind: "new_product",
  client_name: "Halden Trail",
  request_text: "Build our returns desk.",
  world: world(),
  virtual_now: "2026-11-30T08:00:00-05:00",
  ...over,
});

group("submit_order", () => {
  it("answers accepted with the product_id at once and starts the work in the background", async () => {
    const h = start();
    const reply = await h.call("submit_order", order());
    expect(reply).toEqual({
      output: { accepted: true, product_id: "ord-1", message: expect.any(String) },
    });
    await h.orders.idle();
    expect(h.jobRuns).toHaveLength(1);
  });

  it("answers within 10 s even while the background work is slow", async () => {
    let finish!: () => void;
    const h = start(async () => new Promise<void>((r) => (finish = r)));
    const sent = Date.now();
    const reply = await h.call("submit_order", order());
    expect(reply).toMatchObject({ output: { accepted: true } });
    expect(Date.now() - sent).toBeLessThan(10_000);
    finish();
    await h.orders.idle();
  });

  it("is one order when the same order_id comes twice (a retried call): equal answers, one job", async () => {
    const h = start();
    const first = await h.call("submit_order", order(), "m-first");
    // The retry is a new inbox item (new message_id) with the same order_id.
    const second = await h.call("submit_order", order(), "m-retry");
    await h.orders.idle();
    expect(second).toEqual(first);
    expect(h.jobRuns).toHaveLength(1);
    expect(h.log.events.some((e) => e.event === "order_repeat")).toBe(true);
  });

  it("refuses an order with missing or wrong fields, without starting work", async () => {
    const h = start();
    const reply = await h.call("submit_order", { order_id: "ord-bad", kind: "rebuild", world: "nope" });
    expect(reply).toMatchObject({ output: { accepted: false, message: expect.stringContaining("run_id") } });
    expect(reply).toMatchObject({ output: { message: expect.stringContaining("kind") } });
    expect(reply).toMatchObject({ output: { message: expect.stringContaining("world") } });
    await h.orders.idle();
    expect(h.jobRuns).toHaveLength(0);

    // Not stored: a corrected order with the same order_id is still taken.
    const fixed = await h.call("submit_order", order({ order_id: "ord-bad" }));
    expect(fixed).toMatchObject({ output: { accepted: true } });
  });

  it("needs product_id on a change order and answers with it", async () => {
    const h = start();
    expect(await h.call("submit_order", order({ order_id: "chg-1", kind: "change" }))).toMatchObject({
      output: { accepted: false },
    });
    expect(
      await h.call("submit_order", order({ order_id: "chg-2", kind: "change", product_id: "ord-1" })),
    ).toMatchObject({ output: { accepted: true, product_id: "ord-1" } });
  });
});

group("order_status", () => {
  it("returns the job's current state as it moves, and the release once there is one", async () => {
    const gates: Array<() => void> = [];
    const step = () => new Promise<void>((r) => gates.push(r));
    const h = start(async ({ setState }) => {
      setState("discovering", { stage: "discovery" });
      await step();
      setState("building");
      await step();
      setState("live", { release: "1.0.0" });
    });
    const status = () => h.call("order_status", { order_id: "ord-1" });

    await h.call("submit_order", order());
    expect(await status()).toEqual({ output: { state: "discovering", stage: "discovery" } });
    gates.shift()!();
    await waitUntil(() => gates.length === 1);
    expect(await status()).toMatchObject({ output: { state: "building" } });
    gates.shift()!();
    await h.orders.idle();
    const live = await status();
    expect(live).toMatchObject({ output: { state: "live", release: "1.0.0" } });
    // release is a string, not an object
    expect(typeof (live as { output: { release: unknown } }).output.release).toBe("string");
  });

  it("starts as queued before the job reports anything", async () => {
    let finish!: () => void;
    const h = start(async () => new Promise<void>((r) => (finish = r)));
    await h.call("submit_order", order());
    expect(await h.call("order_status", { order_id: "ord-1" })).toEqual({ output: { state: "queued" } });
    finish();
    await h.orders.idle();
  });

  it("says failed with a note when the job throws", async () => {
    const h = start(async () => {
      throw new Error("world said no");
    });
    await h.call("submit_order", order());
    await h.orders.idle();
    expect(await h.call("order_status", { order_id: "ord-1" })).toMatchObject({
      output: { state: "failed", note: expect.stringContaining("world said no") },
    });
  });

  it("answers an error for an unknown order", async () => {
    const h = start();
    expect(await h.call("order_status", { order_id: "nope" })).toMatchObject({ error: { code: "unknown_order" } });
  });
});

group("tokens and the Check contract guard", () => {
  it("keeps the factory token for the harness and hands the refund desk only the app token", async () => {
    const h = start();
    await h.call("submit_order", order());
    await h.orders.idle();
    expect(h.jobRuns[0]!.factory).toMatchObject({ role: "factory", token: "eyJ.factory" });
    const app = h.orders.appAccess("ord-1");
    expect(app).toEqual({
      role: "app",
      mcpUrl: "https://simhours.example/api/mcp/runs/run-1",
      token: "eyJ.app",
      expiresAt: "2026-12-15T23:00:00+00:00",
    });
    expect(JSON.stringify(app)).not.toContain("factory");
    // Tokens never reach the log.
    expect(JSON.stringify(h.log.events)).not.toContain("eyJ.");
  });

  it("makes no world call for a synthetic mcp_url, and the order still answers correctly", async () => {
    const h = start();
    const reply = await h.call("submit_order", order({ world: world("synthetic") }));
    expect(reply).toMatchObject({ output: { accepted: true, product_id: "ord-1" } });
    await h.orders.idle();
    expect(h.jobRuns).toHaveLength(0);
    expect(h.worldCalls).toEqual([]);
    expect(await h.call("order_status", { order_id: "ord-1" })).toMatchObject({
      output: { state: "live", release: "1.0.0" },
    });
  });

  it("treats http:// as not https (no world call)", async () => {
    const h = start();
    await h.call("submit_order", order({ world: world("http://simhours.example/api/mcp/runs/run-1") }));
    await h.orders.idle();
    expect(h.worldCalls).toEqual([]);
  });
});

async function waitUntil(cond: () => boolean, timeoutMs = 2_000) {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
}
