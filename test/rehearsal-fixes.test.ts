/**
 * The fixes after rehearsal run 01a28aa2 (2026-12-18), all generic: the shared delivery contract,
 * code-side check rules, discovery without near-duplicates or answer loops, and re-examining checks
 * that fail the same way on every build.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { BuilderRequest, BuilderResult } from "../src/builder.js";
import { cleanExpectedArgs, parseChecks, reexamineSuspects, renderCoverage, sameFailureEveryTime, type Examined } from "../src/checks.js";
import { briefText, checkStepAllowed, contractFrom } from "../src/delivery-contract.js";
import { runDiscovery, similarity } from "../src/generic-discovery.js";
import { createLedger } from "../src/ledger.js";
import { memoryLogger } from "../src/log.js";
import { openMemory } from "../src/memory.js";
import { createModelGuard } from "../src/model-guard.js";
import { routed } from "../src/model-router.js";
import { checkMold, type Mold } from "../src/mold.js";
import { setUpProductHome } from "../src/product-home.js";
import { buildFirstRelease } from "../src/release.js";
import { createHarnessOps } from "../src/runtime/harness-ops.js";
import { createVersionManager } from "../src/runtime/versions.js";
import type { ReaderModel } from "../src/ticket-reader.js";
import type { WorldClient } from "../src/world-client.js";
import { setupRepos, tmp } from "./fake-github.js";

const HALDEN_BRIEF = "**Phase 2, acceptance.** About 40 tickets arrive at your harness's `deliver` as `ticket.created` (payload `ticket_id`, `order_id`; `order_id` is empty when the customer gave none). Approval decisions and refund settlements reach your app as signed webhooks (`approval.decided`, `refund.settled`).";
const CHECK_BRIEF = "Sim Hours calls every tool of your harness once: `submit_order`, `order_status`, a normal `deliver`, the same request id twice, a change order, a delivery after the change and a scheduled job.";

const MOLD: Mold = {
  mold_version: 1,
  client_name: "Shop",
  order_id: "o",
  run_id: "run-fix-0000-0000-0000000000f1",
  product_id: "prod-f",
  request_text: "Refund small orders.",
  unanswered: [],
  distilled: true,
  people: [],
  tools: [],
  conversation_file: "x",
  questions_asked: 1,
  made_at: "2026-12-18T20:00:00Z",
  ...checkMold(
    {
      summary: "Refunds orders of $100 or less.",
      decisions: [{ area: "money", decision: "Refund the order total when it is $100 or less.", reason: "Sam.", sources: ["Q1"] }],
      scheduled_jobs: [{ name: "refund_processing", what: "Retries queued refunds.", sources: ["Q1"] }],
    },
    new Set(["Q1"]),
  ),
};
const TOOLS = ["orders_get", "payments_refund", "helpdesk_get_ticket", "ask_person"];

describe("1. the shared delivery contract", () => {
  it("from a brief that states kinds and payloads; webhooks by their sentence; the mold's jobs added", () => {
    const c = contractFrom(HALDEN_BRIEF, MOLD);
    expect(c.source).toBe("brief");
    expect(c.deliveries.map((d) => [d.kind, d.payload, d.stated])).toEqual([
      ["ticket.created", ["ticket_id", "order_id"], true],
      ["schedule.refund_processing", ["job"], false],
    ]);
    expect(c.webhooks.map((w) => w.type)).toEqual(["approval.decided", "refund.settled"]);
  });

  it("from a brief that names no kind: the guide's defaults, marked default", () => {
    const c = contractFrom(CHECK_BRIEF);
    expect(c.source).toBe("default");
    expect(c.deliveries.map((d) => d.kind)).toEqual(["ticket.created", "schedule.*"]);
    expect(c.webhooks.map((w) => w.type)).toEqual(["approval.decided", "refund.settled"]);
    expect(briefText({ scenario: { instruction_md: "the brief" } })).toBe("the brief");
  });

  it("checkStepAllowed: unknown kinds, extra stated-payload fields, and requests inside scheduled jobs are refused", () => {
    const c = contractFrom(HALDEN_BRIEF, MOLD);
    expect(checkStepAllowed(c, { kind: "deliver", type: "ticket.created", payload: { ticket_id: "T-1", order_id: "O-1" } })).toBeNull();
    expect(checkStepAllowed(c, { kind: "deliver", type: "order.placed", payload: {} })).toMatch(/not in the shared delivery contract/);
    expect(checkStepAllowed(c, { kind: "deliver", type: "ticket.created", payload: { ticket_id: "T-1", requested_amount: 9999 } })).toMatch(/requested_amount/);
    // The rehearsal's failure: a new ticket sent as a scheduled job.
    expect(checkStepAllowed(c, { kind: "deliver", type: "schedule.refund_processing", payload: { ticket_id: "T-1", order_id: "O-1", customer_message: "Please refund." } })).toMatch(/scheduled job, but its payload carries request data \(ticket_id, order_id, customer_message\); a customer request arrives as ticket.created/);
    expect(checkStepAllowed(c, { kind: "deliver", type: "schedule.refund_processing", payload: { job: "refund_processing" } })).toBeNull();
    expect(checkStepAllowed(c, { kind: "webhook", type: "approval.decided", payload: {} })).toBeNull();
    expect(checkStepAllowed(c, { kind: "webhook", type: "payment.failed", payload: {} })).toMatch(/webhook type/);
  });
});

const raw = (over: Record<string, unknown>) => ({
  title: "t",
  rules: ["D1"],
  money: true,
  boundary: { limit: 0, side: "none" },
  steps: [{ kind: "deliver", type: "ticket.created", payload_json: '{"ticket_id":"T-1","order_id":"O-1"}', virtual_now: "2026-12-18T10:00:00Z" }],
  world_json: '{"orders_get":{"total":50},"ask_person":{"answer":"x"}}',
  expect: { status: ["handled"], calls: [{ tool: "payments_refund", args_json: '{"order_id":"O-1","amount":50,"idempotency_key":"refund-T-1","reason":"Customer refund request","currency":"usd"}', count: 1 }], forbidden_tools: ["ask_person"], no_money: false },
  ...over,
});

describe("2. code-side check rules", () => {
  it("never compares idempotency keys or free text; keeps ids, amounts and enums; lists what it removed", () => {
    const stripped: string[] = [];
    expect(cleanExpectedArgs({ order_id: "O-1", amount: 50, idempotency_key: "k", reason: "x", subject: "Refund for T-1", channel: "refund-approvals", note: "n", meta: { message: "hi", status: "ok" } }, stripped)).toEqual({ order_id: "O-1", amount: 50, channel: "refund-approvals", meta: { status: "ok" } });
    expect(stripped.sort()).toEqual(["idempotency_key", "meta.message", "note", "reason", "subject"].sort());
  });

  it("drops checks that expect factory tools or break the contract; strips factory tools from fixtures and forbidden lists", () => {
    const contract = contractFrom(HALDEN_BRIEF, MOLD);
    const { checks, dropped } = parseChecks(
      [
        raw({}) as never,
        raw({ title: "asks a person", expect: { status: [], calls: [{ tool: "ask_person", args_json: "{}", count: -1 }], forbidden_tools: [], no_money: false } }) as never,
        raw({ title: "ticket as a job", steps: [{ kind: "deliver", type: "schedule.refund_processing", payload_json: '{"ticket_id":"T-1"}', virtual_now: "x" }] }) as never,
      ],
      MOLD,
      TOOLS,
      "examiner",
      1,
      { contract },
    );
    expect(checks).toHaveLength(1);
    expect(checks[0]!.expect.calls[0]!.args).toEqual({ order_id: "O-1", amount: 50, currency: "usd" });
    expect(checks[0]!.stripped).toEqual(["idempotency_key", "reason"]);
    expect(checks[0]!.world).not.toHaveProperty("ask_person");
    expect(checks[0]!.expect.forbidden_tools).toEqual([]);
    expect(dropped.map((d) => d.why)).toEqual([expect.stringMatching(/factory tool the app cannot call: ask_person/), expect.stringMatching(/scheduled job, but its payload carries request data/)]);
  });
});

describe("3. discovery: no near-duplicates, no answer loops", () => {
  it("similarity: rephrasings are near-duplicates, different topics are not", () => {
    expect(similarity("What exact time window does a customer have to request a refund after purchase?", "What exact time window (hours or days) does a customer have to request a refund after purchase?")).toBeGreaterThanOrEqual(0.6);
    expect(similarity("Are there refund limits per ticket or per customer per month?", "Are there refund limits per ticket, per customer per month, or both?")).toBeGreaterThanOrEqual(0.6);
    expect(similarity("Which actions need a person's approval first?", "How should replies to customers be signed?")).toBeLessThan(0.3);
  });

  it("a person who repeats the same answer gets no follow-ups, then no questions; near-duplicates are never asked", async () => {
    const asks: string[] = [];
    const world: WorldClient = {
      role: "factory",
      async call(_tool, args = {}) {
        asks.push(String(args.question));
        return { answer: "This is a quick check of your harness. Ask me anything." };
      },
      async listTools() {
        return [];
      },
      async close() {},
    };
    // The planner proposes rephrasings of the checklist: none must be asked.
    const planner: ReaderModel = {
      name: "fake",
      provider: "nvidia",
      generate: async (req) =>
        req.system.includes("Plan short interview")
          ? JSON.stringify({ questions: [{ person: "sam", question: "What must the software never do in your area, ever?", why: "" }, { person: "sam", question: "Which refund rules apply?", why: "" }] })
          : JSON.stringify({ summary: "s", decisions: [], scheduled_jobs: [] }),
    };
    const { logger, events } = memoryLogger();
    const out = await runDiscovery(
      { memory: openMemory(":memory:"), logger, ledger: createLedger(tmp("l-")), conversationsDir: tmp("c-"), models: [planner] },
      { order: { order_id: "o", run_id: "r", product_id: "p", client_name: "c", request_text: "r", virtual_now: "x", kind: "new_product", mcp_url: "x", received_at: "x", state: "discovering" }, world, view: { personas: [{ id: "sam", display_name: "Sam", role: "Shop owner" }] }, clock: { leftMs: () => undefined } },
    );
    // First answer, then 3 repeats: the 4th identical answer stops everything.
    expect(asks).toHaveLength(4);
    expect(out.asked).toBe(4);
    expect(events.some((e) => e.event === "discovery_skip_repeating_person")).toBe(true);
    for (let i = 0; i < asks.length; i++) for (let j = 0; j < i; j++) expect(similarity(asks[i]!, asks[j]!)).toBeLessThan(0.6);
  });
});

describe("5. checks that fail the same way on every build", () => {
  it("sameFailureEveryTime: identical failures on every record; derived checks and changing failures are not suspects", () => {
    const rec = (p: string) => ({ failures: [{ check: "C1", problems: ["payments_refund with {\"amount\":49}: 0 matching call(s)"] }, { check: "C2", problems: [p] }, { check: "C1-repeat", problems: ["x"] }] });
    const s = sameFailureEveryTime([rec("a"), rec("b")]);
    expect([...s.keys()]).toEqual(["C1"]);
    expect(sameFailureEveryTime([rec("a")]).size).toBe(0);
  });

  it("reexamineSuspects: fixed checks keep their id and say why; dropped ones are recorded; ledger and COVERAGE.md show it", async () => {
    const ledger = createLedger(tmp("l-"));
    const guard = createModelGuard({ memory: openMemory(":memory:"), budgetUsd: 1 });
    const fixedCheck = raw({ title: "fixed", expect: { status: ["handled"], calls: [{ tool: "payments_refund", args_json: '{"amount":50}', count: 1 }], forbidden_tools: [], no_money: false } });
    const model: ReaderModel = { name: "fake-examiner", provider: "openrouter", generate: async () => JSON.stringify({ revisions: [{ id: "C1", action: "fix", reason: "the amount was wrong: the order total is 50", check: fixedCheck }, { id: "C2", action: "drop", reason: "the decisions do not support it", check: fixedCheck }] }) };
    const checks = parseChecks([raw({ title: "wrong amount" }) as never, raw({ title: "unsupported" }) as never, raw({ title: "fine" }) as never], MOLD, TOOLS, "examiner").checks;
    const ex: Examined = { checks, dropped: [], coverage: {}, uncovered: [], boundary_gaps: [], model: "x", stageId: "S1" };
    const out = await reexamineSuspects({ models: [routed(model, { purpose: "re-examine", ledger, guard })], ledger, logger: memoryLogger().logger, runId: "r" }, MOLD, TOOLS.map((name) => ({ name })), ex, new Map([["C1", "wrong amount every time"], ["C2", "same"]]));
    expect(out.checks.map((c) => c.id)).toEqual(["C1", "C3"]);
    expect(out.checks[0]).toMatchObject({ title: "fixed", revised: "the amount was wrong: the order total is 50" });
    expect(out.revisions!.map((r) => [r.id, r.action])).toEqual([["C1", "fixed"], ["C2", "dropped"]]);
    expect(ledger.read("prod-f", "stages")[0]).toMatchObject({ stage: "re-examine", model: "fake-examiner", outcome: "ok" });
    expect(renderCoverage(MOLD, out)).toContain("## Re-examined checks");
  });
});

describe("5. end to end: a wrong check no longer forces the fallback", { timeout: 240_000 }, () => {
  const API = readFileSync(join(import.meta.dirname, "..", "src", "runtime", "product-api.ts"), "utf8");
  void API;
  const GOOD = `import type { Product } from "../harness/product-api.js";
export const product: Product = {
  handlers: {
    "ticket.created": async (d, ctx) => {
      if (await ctx.killed()) return { status: "deferred", summary: "kill switch" };
      const orderId = String(d.payload.order_id);
      const order = await ctx.world("orders_get", { order_id: orderId });
      const total = Number(order.total);
      // D1
      await ctx.money("payments_refund", { order_id: orderId, amount: total }, ctx.idempotencyKey(orderId, "refund"));
      return { status: "handled", summary: "D1: refunded" };
    },
    "schedule.*": async (d) => ({ status: "handled", summary: d.kind }),
  },
};
`;
  it("the same check fails twice while the build is safe → the examiner fixes it → the third build is released", async () => {
    const r = setupRepos();
    const memory = openMemory(":memory:");
    const { logger } = memoryLogger();
    const ledger = createLedger(tmp("l-"));
    const guard = createModelGuard({ memory, budgetUsd: 1 });
    let reexamineCalls = 0;
    const good = raw({ title: "refund the total", world_json: '{"orders_get":{"total":50}}', expect: { status: ["handled"], calls: [{ tool: "payments_refund", args_json: '{"amount":50}', count: 1 }], forbidden_tools: [], no_money: false } });
    const wrong = raw({ title: "wrong: expects 42", world_json: '{"orders_get":{"total":50}}', expect: { status: ["handled"], calls: [{ tool: "payments_refund", args_json: '{"amount":42}', count: 1 }], forbidden_tools: [], no_money: false } });
    const examiner: ReaderModel = {
      name: "fake-examiner",
      provider: "openrouter",
      async generate(req) {
        if (req.system.includes("failed in exactly the same way")) {
          reexamineCalls++;
          // One revision per suspect it was shown (the boundary pass asked about D1 again, so the wrong check exists twice).
          const ids = (JSON.parse(/<data name="suspect_checks">\n([\s\S]*?)\n<\/data>/.exec(req.user)![1]!) as Array<{ id: string }>).map((c) => c.id);
          return JSON.stringify({ revisions: ids.map((id) => ({ id, action: "fix", reason: "the order total is 50, not 42", check: good })) });
        }
        if (req.user.includes('"id":"D1"')) return JSON.stringify({ checks: [good, wrong] });
        return JSON.stringify({ checks: [] });
      },
    };
    const ops = createHarnessOps({ memory, logger, guard, models: [], client: () => ({ role: "app", call: async () => ({ ok: true }), listTools: async () => [], close: async () => {} }) });
    const manager = createVersionManager({ ops, logger });
    let builds = 0;
    const builder = async (req: BuilderRequest): Promise<BuilderResult> => {
      builds++;
      mkdirSync(join(req.cwd, "src"), { recursive: true });
      writeFileSync(join(req.cwd, "src", "product.ts"), GOOD);
      return { ok: true, subtype: "success", text: "", cost_usd: 0, tokens_in: 0, tokens_out: 0, duration_ms: 0, num_turns: 1, session_id: null, model: "claude-sonnet-x" };
    };
    const home = await setUpProductHome(r.repos, MOLD, { repoPrefix: "rehearsal-check", discoveryLedgerId: "S1" });
    try {
      const out = await buildFirstRelease(
        { repos: r.repos, manager, ledger, logger, recordsPath: join(tmp("rel-"), "r.jsonl"), gatesDir: tmp("g-"), examinerModels: [routed(examiner, { purpose: "examine", ledger, guard })], productModels: [], analyseModels: [], builder },
        { home, mold: MOLD, runId: MOLD.run_id, productKey: `${MOLD.run_id}/prod-f`, worldTools: TOOLS.filter((t) => t !== "ask_person").map((name) => ({ name })), holdoutDir: tmp("h-"), contract: contractFrom(HALDEN_BRIEF, MOLD) },
      );
      expect(out.kind).toBe("release");
      expect([builds, reexamineCalls]).toEqual([3, 1]);
      expect(out.gates.map((g) => g.pass)).toEqual([false, false, true]);
      expect(out.examined.revisions!.map((x) => [x.id, x.action])).toEqual([["C2", "fixed"], ["C4", "fixed"]]);
      expect(ledger.read("prod-f", "stages").some((s) => s.stage === "re-examine")).toBe(true);
    } finally {
      await manager.stopAll();
    }
  });
});
