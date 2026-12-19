/**
 * Piece 7 with fakes: v1.0.0 is built and released first (fake builder, fake examiner, real gate
 * and version processes, fake GitHub with local bare remotes), then a change order goes through
 * the pipeline while deliveries keep arriving.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { BuilderRequest, BuilderResult } from "../src/builder.js";
import { loadHoldouts } from "../src/checks.js";
import { applyChange, nextMinor, numbersOnlyChange, patchPolicy, runChangeOrder } from "../src/change-pipeline.js";
import { createLedger } from "../src/ledger.js";
import { memoryLogger } from "../src/log.js";
import { openMemory } from "../src/memory.js";
import { createModelGuard } from "../src/model-guard.js";
import { checkMold, type Mold } from "../src/mold.js";
import { parseCommitMessage } from "../src/product-repo.js";
import { setUpProductHome } from "../src/product-home.js";
import { readReleases } from "../src/releases.js";
import { buildFirstRelease } from "../src/release.js";
import { createHarnessOps } from "../src/runtime/harness-ops.js";
import { createVersionManager } from "../src/runtime/versions.js";
import type { ReaderModel } from "../src/ticket-reader.js";
import { setupRepos, tmp } from "./fake-github.js";

const RUN = "run-change-0000-0000-00cd34ef";
const TOOLS = [
  { name: "orders_get", inputSchema: { type: "object", properties: { order_id: { type: "string" } } } },
  { name: "payments_refund", inputSchema: { type: "object", properties: { order_id: { type: "string" }, amount: { type: "number" } } } },
  { name: "teamchat_request_approval", inputSchema: { type: "object", properties: { order_id: { type: "string" }, amount: { type: "number" } } } },
];

const MOLD: Mold = {
  mold_version: 1,
  client_name: "Change Test Shop",
  order_id: "ord-c",
  run_id: RUN,
  product_id: "prod-c",
  request_text: "Refund small orders.",
  unanswered: [],
  distilled: true,
  people: [],
  tools: TOOLS.map((t) => t.name),
  conversation_file: "conversations/c.jsonl",
  questions_asked: 3,
  made_at: "2026-12-18T12:00:00Z",
  ...checkMold(
    {
      summary: "Refunds orders up to a limit; larger ones need approval.",
      decisions: [
        { area: "money", decision: "Refund the order total when it is $100 or less.", reason: "Dev.", sources: ["Q1"] },
        { area: "approvals", decision: "Orders over $100 need approval in team chat first; no refund before.", reason: "Dev.", sources: ["Q2"] },
      ],
    },
    new Set(["Q1", "Q2"]),
  ),
};

const POLICY = (limit: number) => `export const POLICY = {\n  approvalLimit: ${limit}, // D1, D2: refund at or below, approval above (dollars)\n};\n`;
const PRODUCT = (extra = "") => `import type { Product } from "../harness/product-api.js";
import { POLICY } from "./policy.js";
export const product: Product = {
  handlers: {
    "ticket.created": async (d, ctx) => {
      const orderId = String(d.payload.order_id);
      const order = await ctx.world("orders_get", { order_id: orderId });
      const total = Number(order.total);${extra}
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
/** v2 for the full-path test: orders from VIP-1 are always refunded (new decision D10). */
const VIP = `\n      // D10\n      if (d.payload.customer === "VIP-1") { await ctx.money("payments_refund", { order_id: orderId, amount: total }, ctx.idempotencyKey(orderId, "refund")); return { status: "handled", summary: "D10: VIP refund" }; }`;

/** An examiner that writes, for each decision it is shown with a $ limit, a refund check and the three boundaries. */
function examiner(): ReaderModel {
  return {
    name: "fake-examiner",
    provider: "nvidia",
    async generate(req) {
      const decisions = JSON.parse(/<data name="decisions">\n([\s\S]*?)\n<\/data>/.exec(req.user)?.[1] ?? "[]") as Array<{ id: string; decision: string }>;
      const checks: unknown[] = [];
      const limitOf = decisions.map((x) => /\$(\d+)/.exec(x.decision)?.[1]).find(Boolean);
      const ids = decisions.filter((x) => /\$\d+/.test(x.decision)).map((x) => x.id);
      const mk = (total: number, side: string, refund: boolean, customer?: string, rules = ids) => ({
        title: `order of $${total} (${side})`,
        rules,
        money: true,
        boundary: { limit: side === "none" ? 0 : total, side },
        steps: [{ kind: "deliver", type: "ticket.created", payload_json: JSON.stringify({ order_id: "O-1", ...(customer ? { customer } : {}) }), virtual_now: "2026-12-18T10:00:00Z" }],
        world_json: JSON.stringify({ orders_get: { total } }),
        expect: refund
          ? { status: ["handled"], calls: [{ tool: "payments_refund", args_json: JSON.stringify({ amount: total }), count: 1 }], forbidden_tools: ["teamchat_request_approval"], no_money: false }
          : { status: ["deferred"], calls: [{ tool: "teamchat_request_approval", args_json: JSON.stringify({ amount: total }), count: 1 }], forbidden_tools: ["payments_refund"], no_money: false },
      });
      if (limitOf && ids.length) {
        const L = Number(limitOf);
        checks.push(mk(L, "at", true), mk(L + 0.01, "above", false), mk(L - 0.01, "below", true), mk(L + 50, "none", false));
      }
      const vip = decisions.find((x) => /VIP-1/.test(x.decision));
      if (vip) checks.push(mk(500, "none", true, "VIP-1", [vip.id]));
      return JSON.stringify({ checks });
    },
  };
}

/** The change model: the limit becomes $80, or a VIP rule is added. */
function changeModel(kind: "limit" | "vip"): ReaderModel {
  return {
    name: "fake-change",
    provider: "nvidia",
    async generate() {
      return JSON.stringify(
        kind === "limit"
          ? { changes: [{ id: "D1", area: "money", decision: "Refund the order total when it is $80 or less.", reason: "limit drops to $80" }, { id: "D2", area: "approvals", decision: "Orders over $80 need approval in team chat first; no refund before.", reason: "limit drops to $80" }], removed: [] }
          : { changes: [{ id: "new", area: "rules", decision: "Orders from customer VIP-1 are always refunded in full, without approval.", reason: "VIP rule" }], removed: [] },
      );
    },
  };
}

function setup(builds: Array<Record<string, string>>) {
  const r = setupRepos();
  const memory = openMemory(":memory:");
  const { logger, events } = memoryLogger();
  const live: Array<{ tool: string; args: Record<string, unknown> }> = [];
  const ops = createHarnessOps({
    memory,
    logger,
    guard: createModelGuard({ memory, budgetUsd: 1 }),
    models: [],
    client: () => ({ role: "app", call: async (tool: string, args: Record<string, unknown> = {}) => (live.push({ tool, args }), tool === "orders_get" ? { total: 90 } : { ok: true }), listTools: async () => [], close: async () => {} }),
  });
  const manager = createVersionManager({ ops, logger });
  let n = 0;
  const builder = async (req: BuilderRequest): Promise<BuilderResult> => {
    const files = builds[Math.min(n++, builds.length - 1)]!;
    for (const [p, c] of Object.entries(files)) {
      mkdirSync(join(req.cwd, p, ".."), { recursive: true });
      writeFileSync(join(req.cwd, p), c);
    }
    return { ok: true, subtype: "success", text: "ok", cost_usd: 0.2, tokens_in: 2000, tokens_out: 300, duration_ms: 1000, num_turns: 4, session_id: null, model: "claude-sonnet-x" };
  };
  const reported: Array<{ version: string; sha: string }> = [];
  const deps = {
    repos: r.repos,
    manager,
    ledger: createLedger(tmp("led-")),
    logger,
    recordsPath: join(tmp("rel-"), "records.jsonl"),
    gatesDir: tmp("gates-"),
    examinerModels: [examiner()],
    productModels: [],
    analyseModels: [],
    builder,
  };
  return { ...r, deps, manager, live, events, reported, builderCalls: () => n };
}

async function v1(s: ReturnType<typeof setup>) {
  const home = await setUpProductHome(s.repos, MOLD, { repoPrefix: "rehearsal-check", discoveryLedgerId: "S1" });
  const holdoutDir = tmp("hold-");
  const first = await buildFirstRelease(s.deps, { home, mold: MOLD, runId: RUN, productKey: `${RUN}/prod-c`, worldTools: TOOLS, holdoutDir });
  expect(first.kind).toBe("release");
  const checks = loadHoldouts(join(holdoutDir, "prod-c", "checks-mold-v1.json")).checks;
  return { home, holdoutDir, checks };
}

describe("mold v2 and the fast path, in plain code", () => {
  it("numbersOnlyChange: the same text with other numbers; any other change is not", () => {
    expect(numbersOnlyChange("Refunds above $250 wait for approval.", "Refunds above $150 wait for approval.")).toEqual([{ from: 250, to: 150 }]);
    expect(numbersOnlyChange("Within 30 days, $8 label.", "Within 45 days, $8 label.")).toEqual([{ from: 30, to: 45 }]);
    expect(numbersOnlyChange("Refunds above $250 wait.", "Refunds above $150 wait for Tomás.")).toBeNull();
    expect(numbersOnlyChange("same $1", "same $1")).toBeNull();
  });

  it("patchPolicy edits only lines that name the decision, in dollars or cents; refuses when it cannot", () => {
    const src = "export const POLICY = {\n  approvalLimitCents: 25000, // D3\n  labelFeeCents: 800, // D5\n  windowDays: 30, // D1\n};\n";
    expect(patchPolicy(src, [{ decision: "D3", from: 250, to: 150 }])).toContain("approvalLimitCents: 15000, // D3");
    expect(patchPolicy(src, [{ decision: "D1", from: 30, to: 45 }])).toContain("windowDays: 45, // D1");
    expect(patchPolicy(src, [{ decision: "D5", from: 30, to: 45 }])).toBeNull(); // 30 is not on D5's line
    expect(patchPolicy(src, [{ decision: "D9", from: 1, to: 2 }])).toBeNull(); // no line names D9
    // Two decisions share one number: the second edit sees it is already done.
    expect(patchPolicy(POLICY(100), [{ decision: "D1", from: 100, to: 80 }, { decision: "D2", from: 100, to: 80 }])).toBe(POLICY(80));
  });

  it("applyChange keeps ids, marks the change as the source, appends new decisions; without a model the text is the rule", () => {
    const a = applyChange(MOLD, { changes: [{ id: "D1", area: "money", decision: "Refund the order total when it is $80 or less.", reason: "x" }, { id: "new", area: "rules", decision: "VIP rule.", reason: "y" }], removed: [] }, "chg-1", "text");
    expect(a.changed).toEqual(["D1"]);
    expect(a.added).toEqual([`D${MOLD.decisions.length + 1}`]);
    expect(a.mold.mold_version).toBe(2);
    expect(a.mold.decisions.find((d) => d.id === "D1")).toMatchObject({ sources: ["change:chg-1"], default: false });
    expect(MOLD.decisions.find((d) => d.id === "D1")!.decision).toContain("$100"); // v1 untouched
    const none = applyChange(MOLD, undefined, "chg-2", "Limit is now $80.");
    expect(none.added).toHaveLength(1);
    expect(none.mold.decisions.at(-1)!.decision).toContain("Limit is now $80.");
    expect(nextMinor("1.0.0")).toBe("1.1.0");
    expect(nextMinor("1.1.0")).toBe("1.2.0");
  });
});

describe("a change order end to end", { timeout: 300_000 }, () => {
  it("numbers only: fast path (no builder), v1.1.0 beside v1.0.0, switch with traffic flowing, reported live, same repo", async () => {
    const s = setup([{ "src/product.ts": PRODUCT(), "src/policy.ts": POLICY(100) }]);
    const key = `${RUN}/prod-c`;
    try {
      const { home, holdoutDir, checks } = await v1(s);
      const buildsBefore = s.builderCalls();

      // Traffic during the change: an order of $90 is refunded under v1 ($100 limit), needs approval under v2 ($80).
      let stop = false;
      const answers: Array<{ v: string; status: string }> = [];
      const traffic = (async () => {
        for (let k = 0; !stop; k++) {
          const a = await s.manager.deliver(key, { run_id: RUN, product_id: "prod-c", request_id: `T${k}`, kind: "ticket.created", virtual_now: "x", payload: { order_id: `O-${k}` } });
          answers.push({ v: a.served_by_version, status: a.result.status });
          await new Promise((r) => setTimeout(r, 20));
        }
      })();

      const out = await runChangeOrder(
        { ...s.deps, changeModels: [changeModel("limit")], reportLive: async (version, sha) => void s.reported.push({ version, sha }) },
        { home, mold: MOLD, checks, changeOrderId: "chg-1", changeText: "Finance wants more refunds checked: the approval limit drops to $80.", runId: RUN, productKey: key, liveVersion: "1.0.0", worldTools: TOOLS, holdoutDir },
      );
      await new Promise((r) => setTimeout(r, 300));
      stop = true;
      await traffic;

      expect(out).toMatchObject({ ok: true, version: "1.1.0", path: "fast" });
      expect(s.builderCalls()).toBe(buildsBefore); // no Claude Code run for a numbers-only change
      expect(s.reported).toEqual([{ version: "1.1.0", sha: out.record!.commit }]);
      expect(s.manager.live(key)).toMatchObject({ version: "1.1.0" });
      expect(readReleases(s.deps.recordsPath).map((r) => [r.version, r.kind, r.repo])).toEqual([["1.0.0", "release", home.repo.full_name], ["1.1.0", "change", home.repo.full_name]]);
      // No delivery dropped; v1 answers refund $90 (handled), v2 asks approval (deferred).
      expect(answers.length).toBeGreaterThan(5);
      expect(answers.every((a) => (a.v === "1.0.0" && a.status === "handled") || (a.v === "1.1.0" && a.status === "deferred"))).toBe(true);
      expect(answers.some((a) => a.v === "1.0.0") && answers.some((a) => a.v === "1.1.0")).toBe(true);
      // The fast-path commit names the change issue, the run and its ledger entry.
      const bare = s.remoteUrl(home.repo.full_name);
      const msg = parseCommitMessage(execFileSync("git", ["--git-dir", bare, "log", "-1", "--format=%B", out.record!.commit]).toString());
      expect(msg).toMatchObject({ run: RUN, stage: "implement" });
      const stage = s.deps.ledger.read("prod-c", "stages").find((x) => x.id === msg.ledger)!;
      expect(stage).toMatchObject({ harness: "harness", model: "none", commit: out.record!.commit });
      expect(String(stage.note)).toContain("D1 100→80");
      expect(execFileSync("git", ["--git-dir", bare, "show", `${out.record!.commit}:src/policy.ts`]).toString()).toContain("approvalLimit: 80");
      // Checks: v1 checks for unchanged decisions kept; new boundaries at $80.
      const v2checks = loadHoldouts(join(holdoutDir, "prod-c", "checks-mold-v2.json")).checks;
      expect(v2checks.some((c) => c.boundary?.limit === 80 && c.boundary.side === "at")).toBe(true);
      expect(v2checks.some((c) => c.boundary?.limit === 100)).toBe(false);
      expect(out.timeline.reported_ms).toBeGreaterThanOrEqual(out.timeline.switched_ms!);
      expect(s.deps.ledger.read("prod-c", "stages").at(-1)).toMatchObject({ stage: "change-live", outcome: "ok" });
    } finally {
      await s.manager.stopAll();
    }
  });

  it("a new rule: the full build (Claude Code) makes v1.1.0, gated, switched, reported", async () => {
    const s = setup([{ "src/product.ts": PRODUCT(), "src/policy.ts": POLICY(100) }, { "src/product.ts": PRODUCT(VIP) }]);
    const key = `${RUN}/prod-c`;
    try {
      const { home, holdoutDir, checks } = await v1(s);
      const out = await runChangeOrder(
        { ...s.deps, changeModels: [changeModel("vip")], reportLive: async (version, sha) => void s.reported.push({ version, sha }) },
        { home, mold: MOLD, checks, changeOrderId: "chg-2", changeText: "VIP-1 always gets a refund.", runId: RUN, productKey: key, liveVersion: "1.0.0", worldTools: TOOLS, holdoutDir },
      );
      expect(out).toMatchObject({ ok: true, version: "1.1.0", path: "full" });
      expect(s.reported).toHaveLength(1);
      const a = await s.manager.deliver(key, { run_id: RUN, product_id: "prod-c", request_id: "V1", kind: "ticket.created", virtual_now: "x", payload: { order_id: "O-v", customer: "VIP-1" } });
      expect(a).toMatchObject({ served_by_version: "1.1.0", result: { summary: "D10: VIP refund" } });
    } finally {
      await s.manager.stopAll();
    }
  });

  it("a change order's new check is wrong: it fails the same way twice, the examiner fixes it once, v1.1.0 is released", async () => {
    // The second build keeps the fast path's src/policy.ts ($80) and rewrites only the product.
    const s = setup([{ "src/product.ts": PRODUCT(), "src/policy.ts": POLICY(100) }, { "src/product.ts": PRODUCT() }]);
    const key = `${RUN}/prod-c`;
    const refund = (total: number, amount: number) => ({
      title: `an order of $${total} is refunded ${amount}`,
      rules: ["D1"],
      money: true,
      boundary: { limit: 0, side: "none" },
      steps: [{ kind: "deliver", type: "ticket.created", payload_json: JSON.stringify({ order_id: "O-9" }), virtual_now: "2026-12-18T10:00:00Z" }],
      world_json: JSON.stringify({ orders_get: { total } }),
      expect: { status: ["handled"], calls: [{ tool: "payments_refund", args_json: JSON.stringify({ amount }), count: 1 }], forbidden_tools: ["teamchat_request_approval"], no_money: false },
    });
    let reexamineCalls = 0;
    const base = examiner();
    // v2's examiner adds a wrong check (a $60 order refunded 42); asked again, it fixes every suspect it is shown.
    const wrongForV2: ReaderModel = {
      name: "fake-examiner",
      provider: "nvidia",
      async generate(req, signal, report) {
        if (req.system.includes("failed in exactly the same way")) {
          reexamineCalls++;
          const ids = (JSON.parse(/<data name="suspect_checks">\n([\s\S]*?)\n<\/data>/.exec(req.user)![1]!) as Array<{ id: string }>).map((c) => c.id);
          return JSON.stringify({ revisions: ids.map((id) => ({ id, action: "fix", reason: "a $60 order is under the $80 limit: refunded in full (60)", check: refund(60, 60) })) });
        }
        const out = JSON.parse(await base.generate(req, signal, report)) as { checks: unknown[] };
        if (req.user.includes("$80")) out.checks.push(refund(60, 42));
        return JSON.stringify(out);
      },
    };
    try {
      const { home, holdoutDir, checks } = await v1(s);
      const out = await runChangeOrder(
        { ...s.deps, examinerModels: [wrongForV2], changeModels: [changeModel("limit")], reportLive: async (version, sha) => void s.reported.push({ version, sha }) },
        { home, mold: MOLD, checks, changeOrderId: "chg-5", changeText: "The approval limit drops to $80.", runId: RUN, productKey: key, liveVersion: "1.0.0", worldTools: TOOLS, holdoutDir },
      );
      expect(out).toMatchObject({ ok: true, version: "1.1.0", path: "full" });
      expect(out.gates.map((g) => g.pass)).toEqual([false, false, true]); // fast path, full build 1, full build 2
      expect(reexamineCalls).toBe(1);
      expect(s.reported).toEqual([{ version: "1.1.0", sha: out.record!.commit }]);
      expect(s.manager.live(key)).toMatchObject({ version: "1.1.0" });
      expect(readReleases(s.deps.recordsPath).map((r) => [r.version, r.kind])).toEqual([["1.0.0", "release"], ["1.1.0", "change"]]);
      // Recorded: the ledger, the v2 holdouts, and COVERAGE.md in the checks repository.
      expect(s.deps.ledger.read("prod-c", "stages").some((x) => x.stage === "re-examine" && x.outcome === "ok")).toBe(true);
      const saved = loadHoldouts(join(holdoutDir, "prod-c", "checks-mold-v2.json")) as unknown as { revisions: Array<{ action: string }>; checks: Array<{ revised?: string }> };
      expect(saved.revisions.length).toBeGreaterThan(0);
      expect(saved.revisions.every((r) => r.action === "fixed")).toBe(true);
      expect(saved.checks.some((c) => c.revised?.startsWith("a $60 order"))).toBe(true);
      const checksRepo = s.remoteUrl(`${home.repo.full_name}-checks`);
      expect(execFileSync("git", ["--git-dir", checksRepo, "show", "main:mold-v2/COVERAGE.md"]).toString()).toContain("## Re-examined checks");
    } finally {
      await s.manager.stopAll();
    }
  });

  it("when no build passes every check but one is safe: that best safe build goes live and the ledger says so", async () => {
    // v2 "forgets" the VIP rule, so its check fails every time.
    const s = setup([{ "src/product.ts": PRODUCT(), "src/policy.ts": POLICY(100) }, { "src/product.ts": PRODUCT() }]);
    const key = `${RUN}/prod-c`;
    try {
      const { home, holdoutDir, checks } = await v1(s);
      const out = await runChangeOrder(
        { ...s.deps, changeModels: [changeModel("vip")], reportLive: async (version, sha) => void s.reported.push({ version, sha }) },
        { home, mold: MOLD, checks, changeOrderId: "chg-3", changeText: "VIP-1 always gets a refund.", runId: RUN, productKey: key, liveVersion: "1.0.0", worldTools: TOOLS, holdoutDir, maxRetries: 0 },
      );
      expect(out).toMatchObject({ ok: true, bestSafe: true, record: { kind: "best-safe" } });
      expect(s.reported).toHaveLength(1);
      expect(s.manager.live(key)).toMatchObject({ version: "1.1.0" });
      const stages = s.deps.ledger.read("prod-c", "stages");
      expect(stages.some((x) => x.stage === "best-safe")).toBe(true);
      expect(stages.at(-1)).toMatchObject({ stage: "change-live", outcome: "best_safe" });
    } finally {
      await s.manager.stopAll();
    }
  });
});
