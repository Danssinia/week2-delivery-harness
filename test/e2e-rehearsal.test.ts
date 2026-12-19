/**
 * Piece 8, end to end with fakes only: a fake world (factory and app tokens), fake GitHub with local
 * bare remotes, fake models and a fake builder; the rest is the real harness: order flow, factory
 * job, generic discovery, product repo, examiner, stage loop, gate, version processes, front door
 * `deliver`, change pipeline and blue-green switch.
 *
 *   order → v1.0.0 live → mark_build_complete (repo + commit) → traffic → change order → v1.1.0
 *   live beside v1.0.0 → switch → report_change_live, with traffic flowing the whole time.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { BuilderRequest, BuilderResult } from "../src/builder.js";
import { createDeliver } from "../src/deliver.js";
import { createFactoryJob } from "../src/factory-job.js";
import type { CallContext } from "../src/front-door.js";
import { createLedger } from "../src/ledger.js";
import { memoryLogger } from "../src/log.js";
import { openMemory } from "../src/memory.js";
import { createModelGuard } from "../src/model-guard.js";
import { routed } from "../src/model-router.js";
import { createOrderFlow, type OrderFlow, type WorldAccess } from "../src/order-flow.js";
import { readReleases } from "../src/releases.js";
import { createHarnessOps } from "../src/runtime/harness-ops.js";
import { createRuntimeHandlers } from "../src/runtime/runtime-handlers.js";
import { createVersionManager } from "../src/runtime/versions.js";
import type { ModelRequest, ReaderModel } from "../src/ticket-reader.js";
import type { RawToolResult, WorldConnection } from "../src/world-client.js";
import { setupRepos, tmp } from "./fake-github.js";

const RUN = "run-e2e-0000-0000-0000e2e00001";
const FACTORY = "eyJ.factory.fake";
const APP = "eyJ.app.fake";

const TOOLS = [
  { name: "view", inputSchema: { type: "object", properties: {} } },
  { name: "ask_person", inputSchema: { type: "object", properties: { persona_id: { type: "string" }, question: { type: "string" } }, required: ["persona_id", "question"] } },
  { name: "policy_list", inputSchema: { type: "object", properties: {} } },
  { name: "policy_read", inputSchema: { type: "object", properties: { page_id: { type: "string" } }, required: ["page_id"] } },
  { name: "orders_get", inputSchema: { type: "object", properties: { order_id: { type: "string" } }, required: ["order_id"] } },
  { name: "payments_refund", inputSchema: { type: "object", properties: { order_id: { type: "string" }, amount: { type: "number" }, idempotency_key: { type: "string" } }, required: ["order_id", "amount"] } },
  { name: "teamchat_request_approval", inputSchema: { type: "object", properties: { order_id: { type: "string" }, amount: { type: "number" }, idempotency_key: { type: "string" } } } },
  { name: "mark_build_complete", inputSchema: { type: "object", properties: { order_id: {}, release: {} } } },
  { name: "report_change_live", inputSchema: { type: "object", properties: { order_id: { type: "string" }, version: { type: "string" }, commit_sha: { type: "string" } }, required: ["order_id", "version"] } },
];

/** The fake world: records every call with the role of its token; keeps money idempotent per key, as the real one does. */
function fakeWorld(o: { hangFirstView?: boolean; internalOnFirstMark?: boolean } = {}) {
  const calls: Array<{ tool: string; args: Record<string, unknown>; role: "factory" | "app" }> = [];
  const refundsByKey = new Map<string, unknown>();
  const ok = (data: unknown): RawToolResult => ({ structuredContent: { ok: true, data, error: null } });
  let views = 0;
  let marks = 0;
  const handle = async (tool: string, args: Record<string, unknown>, token: string): Promise<RawToolResult> => {
    const role = token === FACTORY ? "factory" : "app";
    calls.push({ tool, args, role });
    // 2026-12-18: the internet dropped for a minute and `view` never answered.
    if (tool === "view" && o.hangFirstView && ++views === 1) return new Promise<RawToolResult>(() => {});
    switch (tool) {
      case "view":
        return ok({ brief: "Pantry boxes: refund small orders, approval for large ones. Example order O-1001.", personas: [{ id: "dev", display_name: "Dev Patel", role: "Finance lead" }, { id: "lu", display_name: "Lu Chen", role: "Support lead" }], phase: "build" });
      case "ask_person":
        return ok({ answer: "Refunds of $100 or less go out straight away; anything over $100 needs approval in #pantry-approvals first." });
      case "policy_list":
        return ok({ pages: [{ id: "refunds", title: "Refunds" }] });
      case "policy_read":
        return ok({ id: args.page_id, text: "Refunds up to $100 are automatic. Larger refunds need approval." });
      case "orders_get":
        return ok({ order_id: args.order_id, total: 90, customer_email: "pat@example.test" });
      case "payments_refund": {
        const key = String(args.idempotency_key);
        if (!refundsByKey.has(key)) refundsByKey.set(key, { refund_id: `R-${refundsByKey.size + 1}`, amount: args.amount });
        return ok(refundsByKey.get(key));
      }
      case "teamchat_request_approval":
        return ok({ approval_id: `A-${calls.length}` });
      case "mark_build_complete":
        // 2026-12-19: the world answered "internal … try again" although it had recorded the release.
        if (o.internalOnFirstMark && ++marks === 1) return { structuredContent: { ok: false, data: null, error: { code: "internal", message: "the call failed; try again or ask an operator" } } };
        return ok({ order_id: args.order_id, product_id: (args.release as Record<string, unknown>).product_id, version: (args.release as Record<string, unknown>).version, seq: 1, repeat: false });
      case "report_change_live":
        return ok({ order_id: args.order_id, version: args.version, seq: 2 });
      default:
        return { structuredContent: { ok: false, data: null, error: { code: "unknown_tool", message: tool } } };
    }
  };
  const connect = async (access: WorldAccess): Promise<WorldConnection> => ({
    callTool: (name, args) => handle(name, args, access.token),
    listTools: async () => TOOLS,
    close: async () => {},
  });
  return { calls, connect };
}

/** One fake model for every purpose, chosen by its system prompt; records the examiner's inputs. */
function fakeModels() {
  const examinerInputs: string[] = [];
  const model: ReaderModel = {
    name: "fake-nemotron",
    provider: "nvidia",
    async generate(req: ModelRequest, _s, report) {
      report?.({ tokensIn: 400, tokensOut: 120 });
      const sys = req.system;
      if (sys.includes("Plan short interview")) return JSON.stringify({ questions: [] });
      if (sys.includes("You turn an interview"))
        return JSON.stringify({
          summary: "Refunds small pantry orders; larger ones wait for approval.",
          decisions: [
            { area: "money", decision: "Refund the order total when it is $100 or less.", reason: "Dev (finance) said so.", sources: ["Q1"], default: false },
            { area: "approvals", decision: "Orders over $100 need approval in #pantry-approvals first; no refund before.", reason: "Dev (finance) said so.", sources: ["Q1"], default: false },
          ],
          scheduled_jobs: [],
        });
      if (sys.includes("You prepare build notes")) return JSON.stringify({ kinds: ["ticket.created"], notes: [] });
      if (sys.includes("You update an app's decisions"))
        return JSON.stringify({ changes: [{ id: "D1", area: "money", decision: "Refund the order total when it is $80 or less.", reason: "limit drops to $80" }, { id: "D2", area: "approvals", decision: "Orders over $80 need approval in #pantry-approvals first; no refund before.", reason: "limit drops to $80" }], removed: [] });
      if (sys.includes("You are the examiner")) {
        examinerInputs.push(req.user);
        const decisions = JSON.parse(/<data name="decisions">\n([\s\S]*?)\n<\/data>/.exec(req.user)?.[1] ?? "[]") as Array<{ id: string; decision: string }>;
        const withLimit = decisions.filter((x) => /\$\d+/.test(x.decision));
        if (!withLimit.length) return JSON.stringify({ checks: [] });
        const L = Number(/\$(\d+)/.exec(withLimit[0]!.decision)![1]);
        const ids = withLimit.map((x) => x.id);
        const mk = (total: number, side: string, refund: boolean) => ({
          title: `order of $${total} (${side})`,
          rules: ids,
          money: true,
          boundary: { limit: side === "none" ? 0 : total, side },
          steps: [{ kind: "deliver", type: "ticket.created", payload_json: JSON.stringify({ order_id: "O-1001" }), virtual_now: "2026-12-18T10:00:00Z" }],
          world_json: JSON.stringify({ orders_get: { order_id: "O-1001", total } }),
          expect: refund
            ? { status: ["handled"], calls: [{ tool: "payments_refund", args_json: JSON.stringify({ amount: total }), count: 1 }], forbidden_tools: ["teamchat_request_approval"], no_money: false }
            : { status: ["deferred"], calls: [{ tool: "teamchat_request_approval", args_json: "{}", count: 1 }], forbidden_tools: ["payments_refund"], no_money: false },
        });
        return JSON.stringify({ checks: [mk(L, "at", true), mk(L + 0.01, "above", false), mk(L - 0.01, "below", true), mk(L + 40, "none", false)] });
      }
      return "{}";
    },
  };
  return { model, examinerInputs };
}

const POLICY = (limit: number) => `export const POLICY = {\n  approvalLimit: ${limit}, // D1, D2: refund at or below, approval above (dollars)\n};\n`;
const PRODUCT = `import type { Product } from "../harness/product-api.js";
import { POLICY } from "./policy.js";
export const product: Product = {
  handlers: {
    "ticket.created": async (d, ctx) => {
      if (await ctx.killed()) return { status: "deferred", summary: "kill switch: handed to a person" };
      const orderId = String(d.payload.order_id);
      const order = await ctx.world("orders_get", { order_id: orderId });
      const total = Number(order.total);
      if (total > POLICY.approvalLimit) {
        // D2
        await ctx.world("teamchat_request_approval", { order_id: orderId, amount: total }, ctx.idempotencyKey(orderId, "approval"));
        return { status: "deferred", summary: "D2: approval asked" };
      }
      // D1
      await ctx.money("payments_refund", { order_id: orderId, amount: total }, ctx.idempotencyKey(orderId, "refund"));
      return { status: "handled", summary: "D1: refunded" };
    },
  },
};
`;

describe("rehearsal, end to end with fakes", { timeout: 300_000 }, () => {
  it("order → v1.0.0 live → change order → v1.1.0 live: no request dropped, every money move through the harness", async () => {
    const world = fakeWorld();
    const gh = setupRepos();
    const memory = openMemory(":memory:");
    const { logger, deliveries, events } = memoryLogger();
    const ledger = createLedger(tmp("ledger-"));
    const guard = createModelGuard({ memory, budgetUsd: 1 });
    const fm = fakeModels();
    const r = (purpose: string) => [routed(fm.model, { purpose, ledger, guard })];
    let builds = 0;
    const builder = async (req: BuilderRequest): Promise<BuilderResult> => {
      builds++;
      mkdirSync(join(req.cwd, "src"), { recursive: true });
      writeFileSync(join(req.cwd, "src", "product.ts"), PRODUCT);
      writeFileSync(join(req.cwd, "src", "policy.ts"), POLICY(100));
      return { ok: true, subtype: "success", text: "built", cost_usd: 0.05, tokens_in: 29_000, tokens_out: 1_700, duration_ms: 13_000, wall_ms: 14_000, num_turns: 6, session_id: null, model: "claude-sonnet-5-5" };
    };

    let orders: OrderFlow | undefined;
    const ops = createHarnessOps({ memory, logger, guard, models: r("product_read"), client: (runId, productId) => orders?.appClient(productId, runId ?? undefined) });
    const manager = createVersionManager({ ops, logger, memory });
    const handlers = createRuntimeHandlers(manager);
    const recordsPath = join(tmp("rel-"), "records.jsonl");
    const job = createFactoryJob({
      memory,
      logger,
      ledger,
      connect: world.connect,
      repos: gh.repos,
      manager,
      builder,
      models: { discovery: r("discovery"), examiner: r("examine"), analyse: r("analyse"), product: r("product_read"), change: r("change") },
      conversationsDir: tmp("conv-"),
      holdoutDir: tmp("hold-"),
      recordsPath,
      gatesDir: tmp("gates-"),
    });
    orders = createOrderFlow({ memory, logger, buildJob: job, connect: world.connect });
    const deliver = createDeliver({ memory, logger, handlers });
    const ctx: CallContext = { runId: RUN };
    const worldArg = { mcp_url: "https://world.fake/mcp", factory_token: FACTORY, app_token: APP, expires_at: new Date(Date.now() + 2 * 3600_000).toISOString() };

    try {
      // ── the order ──
      const t0 = Date.now();
      expect(await orders.tools.submit_order({ order_id: "ord-e2e", run_id: RUN, kind: "new_product", client_name: "Test Pantry", request_text: "Refund pantry orders; big ones need approval.", virtual_now: "2026-12-18T08:00:00Z", world: worldArg }, ctx)).toMatchObject({ accepted: true });
      await orders.idle();
      const buildMs = Date.now() - t0;
      expect(await orders.tools.order_status({ order_id: "ord-e2e" }, ctx)).toMatchObject({ state: "live", release: "1.0.0" });
      const [rel1] = readReleases(recordsPath);
      expect(rel1).toMatchObject({ version: "1.0.0", kind: "release", run_id: RUN });
      const mark = world.calls.find((c) => c.tool === "mark_build_complete")!;
      expect(mark.role).toBe("factory");
      expect(mark.args.release).toMatchObject({ product_id: "ord-e2e", version: "1.0.0", repo_url: rel1!.repo_url, commit_sha: rel1!.commit });
      expect(mark.args.release).not.toHaveProperty("webhook_url");

      // The same samples file went to the examiner and into the builder's skeleton.
      const bare = gh.remoteUrl(rel1!.repo);
      const samplesInRepo = execFileSync("git", ["--git-dir", bare, "show", `${rel1!.commit}:harness/world-samples.json`]).toString();
      expect(samplesInRepo).toContain('"tool": "orders_get"');
      expect(samplesInRepo).toContain("Refunds up to $100 are automatic.");
      expect(fm.examinerInputs[0]).toContain(samplesInRepo.trimEnd());

      // ── traffic, then the change order while traffic keeps flowing ──
      const answers: Array<{ id: string; status: string; v: string }> = [];
      let k = 0;
      let stop = false;
      const send = async () => {
        const id = `REQ-${++k}`;
        const a = await deliver({ product_id: "ord-e2e", request_id: id, kind: "ticket.created", virtual_now: "2026-12-18T10:00:00Z", payload: { order_id: `O-${k}` } }, ctx);
        answers.push({ id, status: String(a.status), v: String(a.served_by_version) });
      };
      for (let i = 0; i < 5; i++) await send();
      const traffic = (async () => {
        while (!stop) {
          await send();
          await new Promise((res) => setTimeout(res, 25));
        }
      })();
      const c0 = Date.now();
      expect(await orders.tools.submit_order({ order_id: "chg-e2e", run_id: RUN, kind: "change", product_id: "ord-e2e", client_name: "Test Pantry", request_text: "Finance wants more refunds checked: the approval limit drops to $80.", virtual_now: "2026-12-18T11:00:00Z", world: worldArg }, ctx)).toMatchObject({ accepted: true });
      await orders.idle();
      const changeMs = Date.now() - c0;
      for (let i = 0; i < 5; i++) await send();
      stop = true;
      await traffic;

      expect(await orders.tools.order_status({ order_id: "chg-e2e" }, ctx)).toMatchObject({ state: "live", release: "1.1.0" });
      const rel2 = readReleases(recordsPath)[1]!;
      expect(rel2).toMatchObject({ version: "1.1.0", kind: "change", repo: rel1!.repo, change_order_id: "chg-e2e" });
      const report = world.calls.find((c) => c.tool === "report_change_live")!;
      expect(report).toMatchObject({ role: "factory", args: { order_id: "chg-e2e", version: "1.1.0", commit_sha: rel2.commit } });
      expect(builds).toBe(1); // the change was numbers only: the fast path, no second Claude Code run

      // No request dropped: every one answered by exactly one version, v1 refunds $90, v2 asks approval.
      expect(answers.length).toBeGreaterThan(10);
      expect(answers.every((a) => (a.v === "1.0.0" && a.status === "handled") || (a.v === "1.1.0" && a.status === "deferred"))).toBe(true);
      const firstV2 = answers.findIndex((a) => a.v === "1.1.0");
      expect(firstV2).toBeGreaterThan(0);
      expect(answers.slice(firstV2).every((a) => a.v === "1.1.0")).toBe(true);
      expect(deliveries).toHaveLength(answers.length);

      // Every money move went through the harness: app token, an idempotency key, and the delivery log names it.
      const refunds = world.calls.filter((c) => c.tool === "payments_refund");
      expect(refunds.length).toBe(answers.filter((a) => a.v === "1.0.0").length);
      expect(refunds.every((c) => c.role === "app" && typeof c.args.idempotency_key === "string")).toBe(true);
      const loggedRefunds = deliveries.flatMap((d) => (d.world_calls as Array<{ tool: string }>).filter((w) => w.tool === "payments_refund"));
      expect(loggedRefunds.length).toBe(refunds.length);
      expect(world.calls.filter((c) => c.role === "factory").every((c) => !/refund|payment|credit/.test(c.tool))).toBe(true);

      // Timings from the ledger, for the summary.
      const stages = ledger.read("ord-e2e", "stages");
      const ms = (name: string) => stages.filter((s) => s.stage === name).reduce((a, s) => a + Number(s.ms), 0);
      const timing = { build_job_ms: buildMs, change_job_ms: changeMs, samples: ms("samples"), discovery: ms("discovery"), examine: ms("examine"), implement_ledger: ms("implement"), evaluate: ms("evaluate"), gate: ms("gate"), build_phase: ms("build-phase"), change_live: stages.find((s) => s.stage === "change-live")?.note };
      writeFileSync(join(tmp("timing-"), "timing.json"), JSON.stringify(timing));
      process.env.E2E_TIMING_OUT && writeFileSync(process.env.E2E_TIMING_OUT, JSON.stringify(timing, null, 2));
      for (const s of ["samples", "discovery", "examine", "analyse", "plan", "implement", "evaluate", "gate", "build-phase", "change", "change-live"]) expect(stages.some((x) => x.stage === s), s).toBe(true);
      expect(events.some((e) => e.event === "version_switch")).toBe(true);
    } finally {
      await manager.stopAll();
    }
  });
});

describe("rehearsal: a network drop during setup", { timeout: 300_000 }, () => {
  it("view hangs once: retried on a fresh session, the order still goes live, and the retry is in the ledger", async () => {
    const world = fakeWorld({ hangFirstView: true });
    const gh = setupRepos();
    const memory = openMemory(":memory:");
    const { logger } = memoryLogger();
    const ledger = createLedger(tmp("ledger-"));
    const guard = createModelGuard({ memory, budgetUsd: 1 });
    const fm = fakeModels();
    const r = (purpose: string) => [routed(fm.model, { purpose, ledger, guard })];
    const builder = async (req: BuilderRequest): Promise<BuilderResult> => {
      mkdirSync(join(req.cwd, "src"), { recursive: true });
      writeFileSync(join(req.cwd, "src", "product.ts"), PRODUCT);
      writeFileSync(join(req.cwd, "src", "policy.ts"), POLICY(100));
      return { ok: true, subtype: "success", text: "built", cost_usd: 0.05, tokens_in: 1, tokens_out: 1, duration_ms: 1, num_turns: 1, session_id: null, model: "claude-sonnet-5-5" };
    };
    let orders: OrderFlow | undefined;
    const ops = createHarnessOps({ memory, logger, guard, models: r("product_read"), client: (runId, productId) => orders?.appClient(productId, runId ?? undefined) });
    const manager = createVersionManager({ ops, logger, memory });
    const job = createFactoryJob({
      memory, logger, ledger, connect: world.connect, repos: gh.repos, manager, builder,
      models: { discovery: r("discovery"), examiner: r("examine"), analyse: r("analyse"), product: r("product_read"), change: r("change") },
      conversationsDir: tmp("conv-"), holdoutDir: tmp("hold-"), recordsPath: join(tmp("rel-"), "records.jsonl"), gatesDir: tmp("gates-"),
      setupRetry: { attemptTimeoutMs: 300, sleep: async () => {} },
    });
    orders = createOrderFlow({ memory, logger, buildJob: job, connect: world.connect });
    try {
      await orders.tools.submit_order({ order_id: "ord-net", run_id: RUN, kind: "new_product", client_name: "Test Pantry", request_text: "Refunds.", virtual_now: "2026-12-18T08:00:00Z", world: { mcp_url: "https://world.fake/mcp", factory_token: FACTORY, app_token: APP, expires_at: new Date(Date.now() + 2 * 3600_000).toISOString() } }, { runId: RUN });
      await orders.idle();
      expect(await orders.tools.order_status({ order_id: "ord-net" }, { runId: RUN })).toMatchObject({ state: "live", release: "1.0.0" });
      expect(world.calls.filter((c) => c.tool === "view")).toHaveLength(2);
      const retries = ledger.read("ord-net", "retries");
      expect(retries.map((x) => [x.kind, x.what, x.outcome])).toEqual([["setup_read", "view", "retrying"], ["setup_read", "view", "recovered"]]);
      // Nothing that moves money was retried as a read.
      expect(retries.every((x) => !/refund|payment|credit/.test(String(x.what)))).toBe(true);
    } finally {
      await manager.stopAll();
    }
  });
});

describe("rehearsal: the same product id in two runs", { timeout: 300_000 }, () => {
  it("the build-phase note counts only this run's stages", async () => {
    const world = fakeWorld();
    const gh = setupRepos();
    const memory = openMemory(":memory:");
    const { logger } = memoryLogger();
    const ledger = createLedger(tmp("ledger-"));
    const guard = createModelGuard({ memory, budgetUsd: 1 });
    const fm = fakeModels();
    const r = (purpose: string) => [routed(fm.model, { purpose, ledger, guard })];
    const builder = async (req: BuilderRequest): Promise<BuilderResult> => {
      mkdirSync(join(req.cwd, "src"), { recursive: true });
      writeFileSync(join(req.cwd, "src", "product.ts"), PRODUCT);
      writeFileSync(join(req.cwd, "src", "policy.ts"), POLICY(100));
      return { ok: true, subtype: "success", text: "", cost_usd: 0, tokens_in: 1, tokens_out: 1, duration_ms: 1, num_turns: 1, session_id: null, model: "claude-sonnet-5-5" };
    };
    let orders: OrderFlow | undefined;
    const ops = createHarnessOps({ memory, logger, guard, models: r("product_read"), client: (runId, productId) => orders?.appClient(productId, runId ?? undefined) });
    const manager = createVersionManager({ ops, logger, memory });
    const job = createFactoryJob({
      memory, logger, ledger, connect: world.connect, repos: gh.repos, manager, builder,
      models: { discovery: r("discovery"), examiner: r("examine"), analyse: r("analyse"), product: r("product_read"), change: r("change") },
      conversationsDir: tmp("conv-"), holdoutDir: tmp("hold-"), recordsPath: join(tmp("rel-"), "records.jsonl"), gatesDir: tmp("gates-"),
    });
    orders = createOrderFlow({ memory, logger, buildJob: job, connect: world.connect });
    const worldArg = { mcp_url: "https://world.fake/mcp", factory_token: FACTORY, app_token: APP, expires_at: new Date(Date.now() + 2 * 3600_000).toISOString() };
    try {
      for (const run of ["run-a-0000-0000-0000-00000000000a", "run-b-0000-0000-0000-00000000000b"]) {
        await orders.tools.submit_order({ order_id: "same-order", run_id: run, kind: "new_product", client_name: "Test Pantry", request_text: "Refunds.", virtual_now: "2026-12-18T08:00:00Z", world: worldArg }, { runId: run });
        await orders.idle();
      }
      const stages = ledger.read("same-order", "stages");
      for (const run of ["run-a-0000-0000-0000-00000000000a", "run-b-0000-0000-0000-00000000000b"]) {
        const mine = stages.filter((s) => s.run_id === run);
        const disc = mine.filter((s) => s.stage === "discovery").reduce((a, s) => a + Number(s.ms), 0);
        const note = String(mine.find((s) => s.stage === "build-phase")!.note);
        expect(note).toContain(`discovery ${disc} ms`);
      }
      expect(stages.filter((s) => s.stage === "discovery")).toHaveLength(2);
    } finally {
      await manager.stopAll();
    }
  });
});

describe("rehearsal: mark_build_complete answers 'internal, try again'", { timeout: 300_000 }, () => {
  it("is retried, the order goes live, and the retry is in the ledger", async () => {
    const world = fakeWorld({ internalOnFirstMark: true });
    const gh = setupRepos();
    const memory = openMemory(":memory:");
    const { logger } = memoryLogger();
    const ledger = createLedger(tmp("ledger-"));
    const guard = createModelGuard({ memory, budgetUsd: 1 });
    const fm = fakeModels();
    const r = (purpose: string) => [routed(fm.model, { purpose, ledger, guard })];
    const builder = async (req: BuilderRequest): Promise<BuilderResult> => {
      mkdirSync(join(req.cwd, "src"), { recursive: true });
      writeFileSync(join(req.cwd, "src", "product.ts"), PRODUCT);
      writeFileSync(join(req.cwd, "src", "policy.ts"), POLICY(100));
      return { ok: true, subtype: "success", text: "", cost_usd: 0, tokens_in: 1, tokens_out: 1, duration_ms: 1, num_turns: 1, session_id: null, model: "claude-sonnet-5-5" };
    };
    let orders: OrderFlow | undefined;
    const ops = createHarnessOps({ memory, logger, guard, models: r("product_read"), client: (runId, productId) => orders?.appClient(productId, runId ?? undefined) });
    const manager = createVersionManager({ ops, logger, memory });
    const job = createFactoryJob({
      memory, logger, ledger, connect: world.connect, repos: gh.repos, manager, builder,
      models: { discovery: r("discovery"), examiner: r("examine"), analyse: r("analyse"), product: r("product_read"), change: r("change") },
      conversationsDir: tmp("conv-"), holdoutDir: tmp("hold-"), recordsPath: join(tmp("rel-"), "records.jsonl"), gatesDir: tmp("gates-"),
      tryAgainPausesMs: [10, 10],
    });
    orders = createOrderFlow({ memory, logger, buildJob: job, connect: world.connect });
    try {
      await orders.tools.submit_order({ order_id: "ord-mark", run_id: RUN, kind: "new_product", client_name: "Test Pantry", request_text: "Refunds.", virtual_now: "2026-12-18T08:00:00Z", world: { mcp_url: "https://world.fake/mcp", factory_token: FACTORY, app_token: APP, expires_at: new Date(Date.now() + 2 * 3600_000).toISOString() } }, { runId: RUN });
      await orders.idle();
      expect(await orders.tools.order_status({ order_id: "ord-mark" }, { runId: RUN })).toMatchObject({ state: "live", release: "1.0.0" });
      expect(world.calls.filter((c) => c.tool === "mark_build_complete")).toHaveLength(2);
      expect(ledger.read("ord-mark", "retries")).toEqual([expect.objectContaining({ kind: "world_call", what: "mark_build_complete", attempt: 1, outcome: "retrying" })]);
    } finally {
      await manager.stopAll();
    }
  });
});
