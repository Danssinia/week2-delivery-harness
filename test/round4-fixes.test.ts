/**
 * Fixes after rehearsal 01a28d28 (2026-12-19), all generic: thin model answers fall back and fail
 * visibly; weak checks get one request for stronger ones; idempotent factory calls retry on
 * "internal / try again"; the sampler never repeats a query; a change build stops when the run ends;
 * a product can never call the factory's own tools.
 */
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { claudeCodeBuilder, type BuilderRequest, type BuilderResult } from "../src/builder.js";
import { reportChangeLive } from "../src/change-order.js";
import { runChangeOrder } from "../src/change-pipeline.js";
import { contractFrom } from "../src/delivery-contract.js";
import { createLedger } from "../src/ledger.js";
import { memoryLogger } from "../src/log.js";
import { openMemory } from "../src/memory.js";
import { createModelGuard } from "../src/model-guard.js";
import { firstJson } from "../src/model-json.js";
import { routed } from "../src/model-router.js";
import { checkMold, type Mold } from "../src/mold.js";
import { setUpProductHome } from "../src/product-home.js";
import { buildFirstRelease } from "../src/release.js";
import { createHarnessOps } from "../src/runtime/harness-ops.js";
import { ProductCallError } from "../src/runtime/product-api.js";
import { createVersionManager } from "../src/runtime/versions.js";
import type { ModelRequest, ReaderModel } from "../src/ticket-reader.js";
import { WorldError, type WorldClient } from "../src/world-client.js";
import { assumeReplyFields, collectWorldSamples } from "../src/world-samples.js";
import { setupRepos, tmp } from "./fake-github.js";

const REQ: ModelRequest = { system: "s", user: "u", schema: { type: "object" } };
const model = (name: string, answer: unknown): ReaderModel => ({ name, provider: "nvidia", generate: async () => JSON.stringify(answer) });

describe("1. thin or empty model answers", () => {
  it("an empty answer falls back to the next model, unless empty is a real answer", async () => {
    const r = await firstJson([model("a", { checks: [] }), model("b", { checks: [{ x: 1 }] })], REQ);
    expect(r).toMatchObject({ ok: true, model: "b", fellBack: ["a: empty answer"] });
    expect(await firstJson([model("a", { questions: [] })], REQ, { allowEmpty: true })).toMatchObject({ ok: true, model: "a" });
    const none = await firstJson([model("a", {}), model("b", { list: [] })], REQ);
    expect(none.ok).toBe(false);
    expect(none.fellBack).toEqual(["a: empty answer", "b: empty answer"]);
  });

  it("assume-fields: the real NVIDIA answer (inputs only) is too thin: the next model is used; if none is useful the stage fails visibly", async () => {
    const tools = [
      { name: "helpdesk_get_ticket", inputSchema: { properties: { ticket_id: {} } } },
      { name: "payments_get", inputSchema: { properties: { order_id: {} } } },
    ];
    // What nemotron really answered on 2026-12-19.
    const inputsOnly = model("nvidia/nemotron", { tools: [{ tool: "helpdesk_get_ticket", fields: ["ticket_id"] }, { tool: "payments_get", fields: ["order_id"] }] });
    const rich = model("openai/gpt-6-luna", { tools: [{ tool: "helpdesk_get_ticket", fields: ["ticket_id", "order_id", "status", "text", "customer_email"] }, { tool: "payments_get", fields: ["order_id", "status", "paid_amount_cents", "refunded_amount_cents"] }] });
    const ledger = createLedger(tmp("l-"));
    const guard = createModelGuard({ memory: openMemory(":memory:"), budgetUsd: 1 });
    const r = (m: ReaderModel) => routed(m, { purpose: "assume-fields", ledger, guard });
    const a = await assumeReplyFields({ models: [r(inputsOnly), r(rich)], ledger, runId: "r", productId: "p", tools, decisions: [] });
    expect(a.tools.payments_get).toEqual(["order_id", "status", "paid_amount_cents", "refunded_amount_cents"]);
    const st = ledger.read("p", "stages");
    expect(st[0]).toMatchObject({ stage: "assume-fields", outcome: "ok", model: "openai/gpt-6-luna" });
    expect(String(st[0]!.note)).toMatch(/fell back after: nvidia\/nemotron: answer too thin: only 0 of 2 tools got 3\+ reply fields/);
    const failed = await assumeReplyFields({ models: [r(inputsOnly)], ledger, runId: "r", productId: "p", tools, decisions: [] });
    expect(failed.tools).toEqual({ helpdesk_get_ticket: ["ticket_id"], payments_get: ["order_id"] });
    expect(ledger.read("p", "stages")[1]).toMatchObject({ stage: "assume-fields", outcome: "failed" });
  });
});

const MOLD: Mold = {
  mold_version: 1, client_name: "Shop", order_id: "o", run_id: "run-r4-0000-0000-000000000004", product_id: "prod-r4", request_text: "r", unanswered: [], distilled: true, people: [], tools: [], conversation_file: "x", questions_asked: 1, made_at: "x",
  // No number in the decisions: no boundary pass, so the first checks stay weak (status only).
  ...checkMold({ summary: "s", decisions: [
    { area: "money", decision: "Refund the order total for small orders.", reason: "Dev.", sources: ["Q1"] },
    { area: "approvals", decision: "Large orders need approval first; no refund before.", reason: "Dev.", sources: ["Q1"] },
  ] }, new Set(["Q1"])),
};
const TOOLS = [{ name: "orders_get" }, { name: "payments_refund" }, { name: "teamchat_request_approval" }];
const GOOD = `import type { Product } from "../harness/product-api.js";
export const product: Product = { handlers: { "ticket.created": async (d, ctx) => {
  if (await ctx.killed()) return { status: "deferred", summary: "kill switch" };
  const orderId = String(d.payload.order_id);
  const order = await ctx.world("orders_get", { order_id: orderId });
  const total = Number(order.total);
  if (total > 100) {
    await ctx.world("teamchat_request_approval", { order_id: orderId, amount: total }, ctx.idempotencyKey(orderId, "approval"));
    return { status: "deferred", summary: "D2" };
  }
  await ctx.money("payments_refund", { order_id: orderId, amount: total }, ctx.idempotencyKey(orderId, "refund"));
  return { status: "handled", summary: "D1" };
} } };
`;
const BRIEF = "Tickets arrive as `ticket.created` (payload `order_id`).";
const raw = (total: number, over: Record<string, unknown> = {}) => ({
  title: `order of $${total}`, rules: ["D1", "D2"], money: false, boundary: { limit: 0, side: "none" },
  steps: [{ kind: "deliver", type: "ticket.created", payload_json: JSON.stringify({ order_id: `O-${total}` }), virtual_now: "x" }],
  world_json: JSON.stringify({ orders_get: { total } }),
  expect: { status: [total > 100 ? "deferred" : "handled"], calls: [], forbidden_tools: [], no_money: false },
  ...over,
});
const strong = (total: number, side: string) => raw(total, {
  title: `${side} the $100 limit`, money: true, boundary: { limit: total, side },
  expect: total > 100
    ? { status: ["deferred"], calls: [{ tool: "teamchat_request_approval", args_json: JSON.stringify({ amount: total }), count: 1 }], forbidden_tools: ["payments_refund"], no_money: false }
    : { status: ["handled"], calls: [{ tool: "payments_refund", args_json: JSON.stringify({ amount: total }), count: 1 }], forbidden_tools: ["teamchat_request_approval"], no_money: false },
});

function release(strengthenAnswer: unknown) {
  const r = setupRepos();
  const memory = openMemory(":memory:");
  const { logger } = memoryLogger();
  const ledger = createLedger(tmp("l-"));
  const guard = createModelGuard({ memory, budgetUsd: 1 });
  let strengthenCalls = 0;
  // First pass: status-only checks (weak). Asked to strengthen: the given answer.
  const examiner: ReaderModel = {
    name: "fake-examiner",
    provider: "openrouter",
    async generate(req) {
      if (req.system.includes("let deliberately planted bugs through")) {
        strengthenCalls++;
        return JSON.stringify(strengthenAnswer);
      }
      if (req.user.includes("Boundary checks are missing")) return JSON.stringify({ checks: [raw(100, { boundary: { limit: 100, side: "at" } }), raw(100.01, { boundary: { limit: 100.01, side: "above" } }), raw(99.99, { boundary: { limit: 99.99, side: "below" } })] });
      return JSON.stringify(req.user.includes('"id":"D1"') ? { checks: [raw(50), raw(150)] } : { checks: [] });
    },
  };
  const ops = createHarnessOps({ memory, logger, guard, models: [], client: () => ({ role: "app", call: async () => ({ ok: true }), listTools: async () => [], close: async () => {} }) });
  const manager = createVersionManager({ ops, logger });
  const builder = async (req: BuilderRequest): Promise<BuilderResult> => {
    mkdirSync(join(req.cwd, "src"), { recursive: true });
    writeFileSync(join(req.cwd, "src", "product.ts"), GOOD);
    return { ok: true, subtype: "success", text: "", cost_usd: 0, tokens_in: 0, tokens_out: 0, duration_ms: 0, num_turns: 1, session_id: null, model: "claude-sonnet-x" };
  };
  const claimsPath = join(tmp("c-"), "CLAIMS.md");
  writeFileSync(claimsPath, "# Claims\n\n## Known gaps\n\n- hand-written\n");
  return { ...r, ledger, guard, manager, builder, claimsPath, examiner, logger, strengthenCalls: () => strengthenCalls };
}

describe("1. weak checks get one request for stronger ones", { timeout: 240_000 }, () => {
  it("weak (status-only) checks pass, catch no planted bug → stronger checks once → gate again → released with no gap", async () => {
    const s = release({ checks: [strong(100, "at"), strong(100.01, "above"), strong(99.99, "below")] });
    const home = await setUpProductHome(s.repos, MOLD, { repoPrefix: "rehearsal-check", discoveryLedgerId: "S1" });
    try {
      const out = await buildFirstRelease(
        { repos: s.repos, manager: s.manager, ledger: s.ledger, logger: s.logger, recordsPath: join(tmp("rel-"), "r.jsonl"), gatesDir: tmp("g-"), claimsPath: s.claimsPath, examinerModels: [routed(s.examiner, { purpose: "examine", ledger: s.ledger, guard: s.guard })], productModels: [], analyseModels: [], builder: s.builder },
        { home, mold: MOLD, runId: MOLD.run_id, productKey: `${MOLD.run_id}/prod-r4`, worldTools: TOOLS, holdoutDir: tmp("h-"), contract: contractFrom(BRIEF, MOLD) },
      );
      expect(out.kind).toBe("release");
      expect(s.strengthenCalls()).toBe(1);
      const [weak, stronger] = out.gates;
      const caught = (g: typeof weak) => g!.planted_bugs.filter((b) => b.valid && b.id !== "B6" && b.caught_by.length).length;
      expect(caught(weak)).toBe(0);
      expect(caught(stronger)).toBeGreaterThanOrEqual(2);
      expect(out.record.gate).toBe(stronger!.id);
      expect(s.ledger.read("prod-r4", "stages").find((x) => x.stage === "strengthen")).toMatchObject({ outcome: "ok" });
      expect(s.ledger.read("prod-r4", "stages").some((x) => x.stage === "weak-gate")).toBe(false);
      expect((await import("node:fs")).readFileSync(s.claimsPath, "utf8")).not.toContain("weak gate");
    } finally {
      await s.manager.stopAll();
    }
  });

  it("still weak after the one request: released anyway, the gap in the ledger and CLAIMS.md", async () => {
    const s = release({ checks: [] });
    const home = await setUpProductHome(s.repos, MOLD, { repoPrefix: "rehearsal-check", discoveryLedgerId: "S1" });
    try {
      const out = await buildFirstRelease(
        { repos: s.repos, manager: s.manager, ledger: s.ledger, logger: s.logger, recordsPath: join(tmp("rel-"), "r.jsonl"), gatesDir: tmp("g-"), claimsPath: s.claimsPath, examinerModels: [routed(s.examiner, { purpose: "examine", ledger: s.ledger, guard: s.guard })], productModels: [], analyseModels: [], builder: s.builder },
        { home, mold: MOLD, runId: MOLD.run_id, productKey: `${MOLD.run_id}/prod-r4`, worldTools: TOOLS, holdoutDir: tmp("h-"), contract: contractFrom(BRIEF, MOLD) },
      );
      expect(out.kind).toBe("release"); // better than the fallback
      expect(s.strengthenCalls()).toBe(1);
      expect(out.gates).toHaveLength(1); // nothing new came back: not gated again
      const st = s.ledger.read("prod-r4", "stages");
      expect(st.find((x) => x.stage === "strengthen")).toMatchObject({ outcome: "failed" });
      expect(st.find((x) => x.stage === "weak-gate")).toMatchObject({ outcome: "released_weak" });
      const claims = (await import("node:fs")).readFileSync(s.claimsPath, "utf8");
      expect(claims).toContain("[prod-r4 v1.0.0 weak gate] **Weak gate**: its checks caught 0 of");
      expect(claims).toContain("- hand-written");
    } finally {
      await s.manager.stopAll();
    }
  });
});

describe("2. idempotent factory calls retry on 'internal / try again'", () => {
  it("report_change_live: retried on internal, gives up after 3 tries", async () => {
    let n = 0;
    const world = { call: async () => (++n < 3 ? Promise.reject(new WorldError("report_change_live", "internal", "the call failed; try again or ask an operator")) : { seq: 7 }) };
    const order = { order_id: "chg", run_id: "r", product_id: "p", received_at: new Date().toISOString() };
    const ok = await reportChangeLive({ world, memory: openMemory(":memory:"), logger: memoryLogger().logger, order, version: "1.1.0", sleep: async () => {} });
    expect([ok, n]).toEqual([{ seq: 7 }, 3]);
    let m = 0;
    const never = { call: async () => (m++, Promise.reject(new WorldError("report_change_live", "internal", "try again"))) };
    await expect(reportChangeLive({ world: never, memory: openMemory(":memory:"), logger: memoryLogger().logger, order, version: "1.1.0", sleep: async () => {} })).rejects.toThrow(/internal/);
    expect(m).toBe(3);
  });
});

describe("3. the sampler never runs the same query twice", () => {
  it("an always-empty search is asked each distinct query once", async () => {
    const calls: string[] = [];
    const world: WorldClient = { role: "factory", async call(tool, args = {}) { calls.push(`${tool} ${JSON.stringify(args)}`); return { ticket_ids: [] }; }, async listTools() { return []; }, async close() {} };
    await collectWorldSamples({ world, tools: [{ name: "helpdesk_search", inputSchema: { properties: { query: {} }, required: ["query"] } }], view: {}, logger: memoryLogger().logger, ids: {} });
    expect(calls).toHaveLength(5);
    expect(new Set(calls).size).toBe(5);
  });
});

describe("4. a change build stops when the run ends", { timeout: 60_000 }, () => {
  it("the builder process is killed on abort and reports 'stopped'", async () => {
    const dir = tmp("fakeclaude-");
    const bin = join(dir, "claude");
    writeFileSync(bin, "#!/bin/sh\nsleep 30\necho '{}'\n");
    chmodSync(bin, 0o755);
    const ctrl = new AbortController();
    const t0 = Date.now();
    setTimeout(() => ctrl.abort(), 200);
    const r = await claudeCodeBuilder({ bin })({ cwd: tmp("p-"), prompt: "x", timeoutMs: 60_000, signal: ctrl.signal });
    expect(r).toMatchObject({ ok: false, subtype: "stopped" });
    expect(Date.now() - t0).toBeLessThan(10_000);
  });

  it("runChangeOrder with the run already over: stops, keeps the live version, writes it down", async () => {
    const r = setupRepos();
    const ledger = createLedger(tmp("l-"));
    const { logger, events } = memoryLogger();
    const home = await setUpProductHome(r.repos, MOLD, { repoPrefix: "rehearsal-check", discoveryLedgerId: "S1" });
    const ctrl = new AbortController();
    ctrl.abort();
    const out = await runChangeOrder(
      { repos: r.repos, manager: createVersionManager({ ops: async () => null, logger }), ledger, logger, recordsPath: join(tmp("rel-"), "r.jsonl"), changeModels: [], examinerModels: [], productModels: [], analyseModels: [], builder: async () => { throw new Error("must not build"); }, reportLive: async () => { throw new Error("must not report"); } },
      { home, mold: MOLD, checks: [], changeOrderId: "chg-1", changeText: "Limit $80.", runId: MOLD.run_id, productKey: "k", liveVersion: "1.0.0", worldTools: TOOLS, holdoutDir: tmp("h-"), signal: ctrl.signal },
    );
    expect(out).toMatchObject({ ok: false, reason: "the run ended", record: null });
    expect(ledger.read("prod-r4", "stages").at(-1)).toMatchObject({ stage: "change-live", outcome: "stopped" });
    expect(events.some((e) => e.event === "change_build_stopped")).toBe(true);
  });
});

describe("5. a product can never call the factory's own tools", () => {
  it("ctx.world('ask_person') is refused, nothing reaches the world", async () => {
    const calls: string[] = [];
    const memory = openMemory(":memory:");
    const ops = createHarnessOps({ memory, logger: memoryLogger().logger, guard: createModelGuard({ memory, budgetUsd: 1 }), models: [], client: () => ({ role: "app", call: async (t: string) => (calls.push(t), {}), listTools: async () => [], close: async () => {} }) });
    for (const tool of ["ask_person", "view", "mark_build_complete", "report_change_live", "practice_reset"]) {
      const err = (await ops("world", { tool, args: {} }, { run_id: "r", product_id: "p", ref: "REQ-1", version: "1.0.0" }).catch((e: unknown) => e)) as ProductCallError;
      expect(err).toBeInstanceOf(ProductCallError);
      expect(err.code).toBe("factory_tool");
    }
    expect(calls).toEqual([]);
  });
});

describe("6. exact call counts only for tools that change something (C5, rehearsal 01a28d39)", { timeout: 60_000 }, () => {
  // C5 exactly as the examiner wrote it (args_json as it arrived).
  const C5 = {
    title: "Repeated request produces only the first refund and confirmation",
    rules: ["D1"],
    money: true,
    boundary: { limit: 0, side: "none" },
    steps: [
      { kind: "deliver", type: "ticket.created", payload_json: '{"ticket_id":"T-103","order_id":"O-103"}', virtual_now: "2026-12-19T08:10:00Z" },
      { kind: "deliver", type: "ticket.created", payload_json: '{"ticket_id":"T-103","order_id":"O-103"}', virtual_now: "2026-12-19T08:10:01Z" },
    ],
    world_json: JSON.stringify({
      helpdesk_get_ticket: { ticket_id: "T-103", order_id: "O-103", requested_refund_amount_cents: 1600, status: "open" },
      payments_get: { order_id: "O-103", paid_amount_cents: 4200, refunded_amount_cents: 0, status: "paid" },
    }),
    expect: {
      status: ["handled"],
      calls: [
        { tool: "helpdesk_get_ticket", args_json: '{"ticket_id":"T-103"}', count: 1 },
        { tool: "payments_refund", args_json: '{"order_id":"O-103","amount":1600}', count: 1 },
        { tool: "helpdesk_reply", args_json: '{"ticket_id":"T-103"}', count: 1 },
        { tool: "helpdesk_set_status", args_json: '{"ticket_id":"T-103","status":"solved"}', count: 1 },
      ],
      forbidden_tools: ["payments_issue_credit", "teamchat_request_approval"],
      no_money: false,
    },
  };
  const tools = ["helpdesk_get_ticket", "payments_get", "payments_refund", "helpdesk_reply", "helpdesk_set_status", "payments_issue_credit", "teamchat_request_approval"];

  it("the lookup's exact count is relaxed and recorded; the counts on changes stay", async () => {
    const { isChangingTool } = await import("../src/checks.js");
    expect(["payments_refund", "helpdesk_reply", "helpdesk_set_status", "teamchat_request_approval", "helpdesk_note", "subscription_skip"].every(isChangingTool)).toBe(true);
    expect(["helpdesk_get_ticket", "payments_get", "helpdesk_search", "orders_list", "teamchat_get_approval"].some(isChangingTool)).toBe(false);
    const { parseChecks } = await import("../src/checks.js");
    const [c] = parseChecks([C5 as never], MOLD, tools, "x").checks;
    expect(c!.expect.calls.map((x) => [x.tool, x.count])).toEqual([["helpdesk_get_ticket", undefined], ["payments_refund", 1], ["helpdesk_reply", 1], ["helpdesk_set_status", 1]]);
    expect(c!.relaxed).toEqual(["helpdesk_get_ticket: exactly 1 → at least 1 (a lookup changes nothing)"]);
  });

  it("a correct product that reads the ticket on both sends (refunds and replies once) now passes C5", async () => {
    const { parseChecks } = await import("../src/checks.js");
    const { runGate } = await import("../src/gate.js");
    const API = (await import("node:fs")).readFileSync(join(import.meta.dirname, "..", "src", "runtime", "product-api.ts"), "utf8");
    const dir = tmp("c5-");
    mkdirSync(join(dir, "src"), { recursive: true });
    mkdirSync(join(dir, "harness"), { recursive: true });
    writeFileSync(join(dir, "harness", "product-api.ts"), API);
    // Reads the ticket every time (as the rehearsal's build did); money and replies keyed by the ticket.
    writeFileSync(join(dir, "src", "product.ts"), `import type { Product } from "../harness/product-api.js";
export const product: Product = { handlers: { "ticket.created": async (d, ctx) => {
  const t = String(d.payload.ticket_id);
  const ticket = await ctx.world("helpdesk_get_ticket", { ticket_id: t });
  const order = String(ticket.order_id);
  await ctx.money("payments_refund", { order_id: order, amount: Number(ticket.requested_refund_amount_cents) }, ctx.idempotencyKey(t, "refund"));
  await ctx.world("helpdesk_reply", { ticket_id: t, text: "Refunded." }, ctx.idempotencyKey(t, "reply"));
  await ctx.world("helpdesk_set_status", { ticket_id: t, status: "solved" }, ctx.idempotencyKey(t, "status"));
  return { status: "handled", summary: "D1" };
} } };
`);
    const opts = { ledger: createLedger(tmp("l-")), logger: memoryLogger().logger, models: [], runId: "r", recordsDir: tmp("g-"), plantBugs: false };
    const input = (checks: never[]) => ({ productId: "p", version: "1.0.0", sha: "a".repeat(40), worktree: dir, attempt: 0, checks, coverage: {}, uncovered: [] });
    // Before the fix (the count kept on the lookup): fails, as in the rehearsal.
    const strict = parseChecks([C5 as never], MOLD, tools, "x").checks.map((c) => ({ ...c, expect: { ...c.expect, calls: c.expect.calls.map((x) => (x.tool === "helpdesk_get_ticket" ? { ...x, count: 1 } : x)) } }));
    const before = await runGate(opts, input(strict as never[]));
    expect(before.record.pass).toBe(false);
    expect(before.record.failures[0]!.problems[0]).toMatch(/helpdesk_get_ticket .*2 call\(s\) to helpdesk_get_ticket in all/);
    // After: passes; the refund and the reply still count exactly once.
    const after = await runGate(opts, input(parseChecks([C5 as never], MOLD, tools, "x").checks as never[]));
    expect(after.record.pass).toBe(true);
  });
});
