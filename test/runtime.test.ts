/**
 * The runtime (plan piece 2) with real version processes: each test forks the demo product
 * (test/fixtures/products/demo.ts) and talks to it over the runtime connection.
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDeliver, type DeliveryTools, type WorldCallRecord } from "../src/deliver.js";
import { exportDeliveries } from "../src/deliveries-export.js";
import { createLedger } from "../src/ledger.js";
import { memoryLogger } from "../src/log.js";
import { openMemory } from "../src/memory.js";
import { createModelGuard } from "../src/model-guard.js";
import { routed } from "../src/model-router.js";
import { runKey } from "../src/run-scope.js";
import { createHarnessOps, isMoneyTool } from "../src/runtime/harness-ops.js";
import { createRuntimeHandlers } from "../src/runtime/runtime-handlers.js";
import { createVersionManager, type VersionManager } from "../src/runtime/versions.js";
import type { ReaderModel } from "../src/ticket-reader.js";
import type { WorldClient } from "../src/world-client.js";

const FIX = join(import.meta.dirname, "fixtures", "products");
const DEMO = join(FIX, "demo.ts");
const RUN = "run-1";
const PRODUCT = "prod-1";
const KEY = runKey(RUN, PRODUCT);

const managers: VersionManager[] = [];
afterEach(async () => {
  await Promise.all(managers.splice(0).map((m) => m.stopAll()));
});

function fakeWorld() {
  const calls: Array<{ tool: string; args: Record<string, unknown>; key?: string }> = [];
  const client: WorldClient = {
    role: "app",
    async call(tool, args = {}, opts = {}) {
      calls.push({ tool, args, key: opts.idempotencyKey });
      return { tool, n: calls.length };
    },
    async listTools() {
      return [];
    },
    async close() {},
  };
  return { client, calls };
}

function setup(opts: { models?: ReaderModel[]; drainTimeoutMs?: number; maxRestarts?: number } = {}) {
  const memory = openMemory(":memory:");
  const { logger, events, deliveries } = memoryLogger();
  const guard = createModelGuard({ memory, budgetUsd: 1 });
  const world = fakeWorld();
  const ops = createHarnessOps({ memory, logger, guard, models: opts.models ?? [], client: () => world.client });
  const manager = createVersionManager({ ops, logger, memory, drainTimeoutMs: opts.drainTimeoutMs, maxRestarts: opts.maxRestarts });
  managers.push(manager);
  return { memory, logger, events, deliveries, guard, world, manager };
}

const spec = (version: string, modulePath = DEMO) => ({ productKey: KEY, run_id: RUN, product_id: PRODUCT, version, modulePath, commit: `c-${version}` });

let n = 0;
const delivery = (payload: Record<string, unknown>, kind = "ticket.created") => ({ run_id: RUN, product_id: PRODUCT, request_id: `REQ-${++n}`, kind, virtual_now: "2026-12-18T10:00:00Z", payload });

function recorder() {
  const calls: WorldCallRecord[] = [];
  const tools: DeliveryTools = { recordWorldCall: (c) => calls.push({ at: "t", ...c }) };
  return { calls, tools };
}

describe("version processes", { timeout: 60_000 }, () => {
  it("starts a version, checks its health, makes it live and serves a delivery", async () => {
    const { manager } = setup();
    const info = await manager.start(spec("1.0.0"));
    expect(info).toMatchObject({ version: "1.0.0", state: "ready", commit: "c-1.0.0" });
    await manager.goLive(KEY, "1.0.0");
    const a = await manager.deliver(KEY, delivery({ action: "echo" }));
    expect(a).toEqual({ result: { status: "handled", summary: "served by 1.0.0" }, served_by_version: "1.0.0" });
  });

  it("a version process gets no secrets in its environment", async () => {
    process.env.FAKE_TEST_API_KEY = "should-not-leak";
    try {
      const { manager } = setup();
      await manager.start(spec("1.0.0"));
      await manager.goLive(KEY, "1.0.0");
      const keys = JSON.parse((await manager.deliver(KEY, delivery({ action: "env" }))).result.summary) as string[];
      expect(keys).not.toContain("FAKE_TEST_API_KEY");
      expect(keys.every((k) => ["PATH", "HOME", "TMPDIR", "LANG", "TZ"].includes(k) || k.startsWith("TSX") || k.startsWith("NODE"))).toBe(true);
    } finally {
      delete process.env.FAKE_TEST_API_KEY;
    }
  });

  it("refuses to start a module that does not load, and one that is not healthy", async () => {
    const { manager } = setup();
    await expect(manager.start(spec("9.0.0", join(FIX, "broken.ts")))).rejects.toThrow(/failed to load/);
    await expect(manager.start(spec("9.0.1", join(FIX, "unhealthy.ts")))).rejects.toThrow(/not healthy/);
  });

  it("schedule.* kinds reach the product; an unknown kind is rejected by the host", async () => {
    const { manager } = setup();
    await manager.start(spec("1.0.0"));
    await manager.goLive(KEY, "1.0.0");
    expect((await manager.deliver(KEY, delivery({}, "schedule.packing_report"))).result.summary).toBe("schedule.packing_report done by 1.0.0");
    expect((await manager.deliver(KEY, delivery({}, "order.created"))).result.status).toBe("rejected");
  });
});

describe("guards in the harness", { timeout: 60_000 }, () => {
  it("a money call with the same key is made once, even from two versions", async () => {
    const { manager, world } = setup();
    await manager.start(spec("1.0.0"));
    await manager.goLive(KEY, "1.0.0");
    const r1 = recorder();
    await manager.deliver(KEY, delivery({ action: "refund", ticket: "T-1", amount: 10 }), { tools: r1.tools });
    await manager.start(spec("1.1.0"));
    const s = await manager.switchTo(KEY, "1.1.0");
    await s.drained;
    const r2 = recorder();
    const again = await manager.deliver(KEY, delivery({ action: "refund", ticket: "T-1", amount: 10 }), { tools: r2.tools });
    expect(world.calls.filter((c) => c.tool === "payments_refund")).toHaveLength(1);
    expect(world.calls[0]!.key).toBe(`${RUN}:T-1:refund`);
    expect(again.served_by_version).toBe("1.1.0");
    expect(r2.calls[0]!.outcome).toMatch(/^repeat/);
  });

  it("kill switch: money is refused and nothing is called; the product can see the switch", async () => {
    const { manager, world, guard } = setup();
    await manager.start(spec("1.0.0"));
    await manager.goLive(KEY, "1.0.0");
    guard.setKill(true, RUN);
    const rec = recorder();
    expect((await manager.deliver(KEY, delivery({ action: "refund", ticket: "T-2", amount: 5 }), { tools: rec.tools })).result.summary).toBe("error:killed");
    expect((await manager.deliver(KEY, delivery({ action: "killed" }))).result.summary).toBe("killed=true");
    expect(world.calls).toHaveLength(0);
    expect(rec.calls[0]!.outcome).toBe("refused: kill switch on");
  });

  it("a money tool through ctx.world is refused (use_money)", async () => {
    const { manager, world } = setup();
    await manager.start(spec("1.0.0"));
    await manager.goLive(KEY, "1.0.0");
    expect((await manager.deliver(KEY, delivery({ action: "world_refund" }))).result.summary).toBe("error:use_money");
    expect(world.calls).toHaveLength(0);
    expect(["payments_refund", "payments_credit", "issue_store_credit", "charge_card", "subscription_skip"].map(isMoneyTool)).toEqual([true, true, true, true, false]);
  });

  it("model reads go through the harness router: ledger line under the delivery's request id; refused when killed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rt-"));
    const memory = openMemory(":memory:");
    const guard = createModelGuard({ memory, budgetUsd: 1 });
    const ledger = createLedger(dir);
    const fake: ReaderModel = { name: "fake-m", provider: "fake", generate: async () => '{"wants":"refund"}' };
    const { logger } = memoryLogger();
    const ops = createHarnessOps({ memory, logger, guard, models: [routed(fake, { purpose: "reader", ledger, guard })], client: () => undefined });
    const manager = createVersionManager({ ops, logger });
    managers.push(manager);
    await manager.start(spec("1.0.0"));
    await manager.goLive(KEY, "1.0.0");
    const d = delivery({ action: "read", text: "hello" });
    expect(JSON.parse((await manager.deliver(KEY, d)).result.summary)).toEqual({ ok: true, value: { wants: "refund" }, model: "fake-m" });
    expect(ledger.read(PRODUCT, "model-calls")[0]).toMatchObject({ run_id: RUN, ref: d.request_id, purpose: "product_read", outcome: "ok" });
    guard.setKill(true, RUN);
    expect(JSON.parse((await manager.deliver(KEY, delivery({ action: "read", text: "x" }))).result.summary)).toEqual({ ok: false, reason: "killed" });
  });

  it("state is shared by versions", async () => {
    const { manager } = setup();
    await manager.start(spec("1.0.0"));
    await manager.goLive(KEY, "1.0.0");
    await manager.deliver(KEY, delivery({ action: "state", put: { waiting: "A-1" } }));
    await manager.start(spec("1.1.0"));
    await (await manager.switchTo(KEY, "1.1.0")).drained;
    expect((await manager.deliver(KEY, delivery({ action: "state" }))).result.summary).toBe('state={"waiting":"A-1"}');
  });
});

describe("blue-green switch", { timeout: 60_000 }, () => {
  it("deliveries in flight finish on the old version, new ones go to the new one, the old one stops after draining", async () => {
    const { manager, events } = setup();
    await manager.start(spec("1.0.0"));
    await manager.goLive(KEY, "1.0.0");
    const slow = [1, 2, 3].map(() => manager.deliver(KEY, delivery({ action: "slow", ms: 600 })));
    await new Promise((r) => setTimeout(r, 100));
    await manager.start(spec("1.1.0"));
    const s = await manager.switchTo(KEY, "1.1.0");
    const after = await manager.deliver(KEY, delivery({ action: "echo" }));
    expect(after).toMatchObject({ served_by_version: "1.1.0", result: { summary: "served by 1.1.0" } });
    for (const a of await Promise.all(slow)) expect(a).toMatchObject({ served_by_version: "1.0.0", result: { status: "handled", summary: "slow done by 1.0.0" } });
    const d = await s.drained;
    expect(d.timedOut).toBe(false);
    expect(manager.versions(KEY).find((v) => v.version === "1.0.0")!.state).toBe("stopped");
    expect(manager.live(KEY)!.version).toBe("1.1.0");
    expect(events.map((e) => e.event)).toEqual(expect.arrayContaining(["version_switch", "version_drained", "version_stopped"]));
  });

  it("under steady traffic across the switch: every delivery answered, none dropped, each attributed", async () => {
    const { manager } = setup();
    await manager.start(spec("1.0.0"));
    await manager.goLive(KEY, "1.0.0");
    await manager.start(spec("1.1.0"));
    const all: Array<Promise<{ result: { status: string }; served_by_version: string }>> = [];
    for (let i = 0; i < 40; i++) {
      all.push(manager.deliver(KEY, delivery({ action: "slow", ms: 50 + (i % 5) * 40 })));
      if (i === 20) void manager.switchTo(KEY, "1.1.0");
      await new Promise((r) => setTimeout(r, 15));
    }
    const answers = await Promise.all(all);
    expect(answers.every((a) => a.result.status === "handled")).toBe(true);
    const by = (v: string) => answers.filter((a) => a.served_by_version === v).length;
    expect(by("1.0.0") + by("1.1.0")).toBe(40);
    expect(by("1.0.0")).toBeGreaterThan(0);
    expect(by("1.1.0")).toBeGreaterThan(0);
    // Order: once a delivery was served by 1.1.0, no later one went back to 1.0.0.
    const first110 = answers.findIndex((a) => a.served_by_version === "1.1.0");
    expect(answers.slice(first110).every((a) => a.served_by_version === "1.1.0")).toBe(true);
  });

  it("an unhealthy new version is not switched to; the old one stays live", async () => {
    const { manager } = setup();
    await manager.start(spec("1.0.0"));
    await manager.goLive(KEY, "1.0.0");
    await expect(manager.switchTo(KEY, "1.1.0")).rejects.toThrow(/not healthy/);
    expect(manager.live(KEY)!.version).toBe("1.0.0");
    expect((await manager.deliver(KEY, delivery({ action: "echo" }))).served_by_version).toBe("1.0.0");
  });
});

describe("failures", { timeout: 60_000 }, () => {
  it("a crash answers that delivery rejected; the next delivery restarts the version", async () => {
    const { manager, events } = setup();
    await manager.start(spec("1.0.0"));
    await manager.goLive(KEY, "1.0.0");
    const crashed = await manager.deliver(KEY, delivery({ action: "crash" }));
    expect(crashed.result).toMatchObject({ status: "rejected" });
    expect(crashed.result.summary).toMatch(/version_exited/);
    expect((await manager.deliver(KEY, delivery({ action: "echo" }))).result.summary).toBe("served by 1.0.0");
    expect(events.some((e) => e.event === "version_restart")).toBe(true);
  });

  it("a product error answers rejected; a late answer is deferred at the deadline and logged when it comes", async () => {
    const { manager, events } = setup();
    await manager.start(spec("1.0.0"));
    await manager.goLive(KEY, "1.0.0");
    expect((await manager.deliver(KEY, delivery({ action: "throw" }))).result.status).toBe("rejected");
    const late = await manager.deliver(KEY, delivery({ action: "slow", ms: 1_800 }), { deadlineWallMs: Date.now() + 4_000 });
    expect(late.result.status).toBe("deferred");
    await new Promise((r) => setTimeout(r, 1_200));
    expect(events.some((e) => e.event === "version_late_answer")).toBe(true);
  });

  it("no live version: rejected, nothing done", async () => {
    const { manager } = setup();
    expect((await manager.deliver(KEY, delivery({ action: "echo" }))).result.status).toBe("rejected");
  });
});

describe("front door wiring and deliveries/", { timeout: 60_000 }, () => {
  it("deliver → live version; a repeated request_id gets the first answer; a webhook reaches the live version once", async () => {
    const { manager, memory, logger, deliveries, world } = setup();
    await manager.start(spec("1.0.0"));
    await manager.goLive(KEY, "1.0.0");
    const handlers = createRuntimeHandlers(manager);
    const deliver = createDeliver({ memory, logger, handlers });
    const ctx = { runId: RUN, messageId: "m1" } as Parameters<typeof deliver>[1];
    const args = { product_id: PRODUCT, request_id: "REQ-A", kind: "inventory.low", virtual_now: "2026-12-18T10:00:00Z", payload: { action: "echo" } };
    const first = await deliver(args, ctx);
    // "inventory.low" has no handler in the demo product: the host rejects it, and the answer says who served it.
    expect(first).toMatchObject({ status: "rejected", served_by_version: "1.0.0" });
    const t = await deliver({ ...args, request_id: "REQ-B", kind: "ticket.created" }, ctx);
    expect(t).toMatchObject({ status: "handled", served_by_version: "1.0.0", summary: "served by 1.0.0" });
    expect(await deliver({ ...args, request_id: "REQ-B", kind: "ticket.created" }, ctx)).toEqual(t);
    expect(deliveries).toHaveLength(2);

    const ev = { runId: RUN, webhookId: "wh-1", type: "approval.decided", data: { approval_id: "A-9", amount: 412 } };
    expect((await handlers.webhook(ev)).outcome).toBe("refunded");
    await handlers.webhook({ ...ev, webhookId: "wh-2" }); // same approval, new webhook id: the money key holds
    expect(world.calls.filter((c) => c.tool === "payments_refund")).toHaveLength(1);
  });

  it("export writes request id, version, status and time per delivery of one run, without summaries", () => {
    const dir = mkdtempSync(join(tmpdir(), "dx-"));
    const log = join(dir, "deliveries.jsonl");
    const rec = (run: string, id: string, v: string) => JSON.stringify({ run_id: run, request_id: id, product_id: PRODUCT, kind: "ticket.created", served_by_version: v, status: "handled", time: "2026-12-18T10:00:01Z", virtual_now: "x", handle_ms: 12, summary: "secret customer text", world_calls: [{ tool: "payments_refund", args: { email: "a@b.c" }, outcome: "ok" }] });
    writeFileSync(log, [rec(RUN, "R1", "1.0.0"), rec("other", "R2", "1.0.0"), rec(RUN, "R3", "1.1.0")].join("\n") + "\n");
    const { path, count } = exportDeliveries(log, RUN, join(dir, "deliveries"));
    expect(count).toBe(2);
    const text = readFileSync(path, "utf8");
    expect(text).not.toContain("secret customer text");
    expect(text).not.toContain("a@b.c");
    expect(text.trim().split("\n").map((l) => JSON.parse(l))).toEqual([
      expect.objectContaining({ request_id: "R1", served_by_version: "1.0.0", status: "handled", time: "2026-12-18T10:00:01Z", world_calls: [{ tool: "payments_refund", outcome: "ok" }] }),
      expect.objectContaining({ request_id: "R3", served_by_version: "1.1.0" }),
    ]);
  });
});
