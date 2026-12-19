/**
 * Fixes after rehearsal 01a28d0d (2026-12-19), all generic: real reply shapes or ONE shared DEFAULT
 * list of assumed fields, a field-reading helper, re-examination limits with gaps in CLAIMS.md, and
 * parallel gates.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseChecks, reexamineSuspects, writeCheckGaps, type Examined } from "../src/checks.js";
import { evaluateProduct } from "../src/evaluate.js";
import { runGate } from "../src/gate.js";
import { createLedger } from "../src/ledger.js";
import { memoryLogger } from "../src/log.js";
import { openMemory } from "../src/memory.js";
import { createModelGuard } from "../src/model-guard.js";
import { routed } from "../src/model-router.js";
import { checkMold, type Mold } from "../src/mold.js";
import { fieldVariants, readCents, readField } from "../src/runtime/fields.js";
import type { ReaderModel } from "../src/ticket-reader.js";
import type { WorldClient } from "../src/world-client.js";
import { argTries, assumeReplyFields, collectWorldSamples, hasData } from "../src/world-samples.js";
import { tmp } from "./fake-github.js";

const API = readFileSync(join(import.meta.dirname, "..", "src", "runtime", "product-api.ts"), "utf8");
const FIELDS = readFileSync(join(import.meta.dirname, "..", "src", "runtime", "fields.ts"), "utf8");

const MOLD: Mold = {
  mold_version: 1, client_name: "Shop", order_id: "o", run_id: "run-r3", product_id: "prod-r3", request_text: "r", unanswered: [], distilled: true, people: [], tools: [], conversation_file: "x", questions_asked: 1, made_at: "x",
  ...checkMold({ summary: "s", decisions: [
    { area: "money", decision: "Refund what was asked, up to what was paid.", reason: "Sam.", sources: ["Q1"] },
    { area: "replies", decision: "Reply to confirm a refund.", reason: "Sam.", sources: ["Q1"] },
  ] }, new Set(["Q1"])),
};

describe("1. reading reply fields", () => {
  it("accepts the listed name and common variants: with/without _cents, swapped words, camelCase, nested", () => {
    expect(fieldVariants("paid_amount_cents")).toEqual(expect.arrayContaining(["paid_amount_cents", "paid_amount", "amount_paid", "amount_paid_cents"]));
    const logs: Array<[string, unknown]> = [];
    const ctx = { log: (e: string, f?: Record<string, unknown>) => void logs.push([e, f]) };
    // The rehearsal's mismatch, both ways round.
    expect(readCents({ amount_paid: 15 }, "paid_amount_cents", ctx)).toBe(1500);
    expect(readCents({ paid_amount_cents: 1500 }, "amount_paid", ctx)).toBe(1500);
    expect(readCents({ order: { paidAmountCents: 999 } }, "paid_amount_cents", ctx)).toBe(999);
    expect(readCents({ requested_amount: "$10.50" }, "requested_amount_cents", ctx)).toBe(1050);
    expect(readField({ status: "open" }, "status", ctx)).toEqual({ key: "status", value: "open" });
    expect(readField({ other: 1 }, "ticket_id", ctx)).toBeUndefined();
    expect(logs).toEqual(expect.arrayContaining([["field_matched", { wanted: "paid_amount_cents", matched: "amount_paid" }], ["field_missing", { wanted: "ticket_id" }]]));
    expect(logs.some(([e, f]) => e === "field_matched" && (f as { wanted: string }).wanted === "status")).toBe(false); // the listed name: no log
  });
});

describe("1. real reply shapes, or one shared DEFAULT list", () => {
  it("an empty search is not a sample: broader queries are tried until one holds data", async () => {
    expect(hasData({ ticket_ids: [] })).toBe(false);
    expect(hasData({ ticket_ids: ["T-1"] })).toBe(true);
    expect(hasData({ order: { order_id: "O-1" } })).toBe(true);
    const search = { name: "helpdesk_search", inputSchema: { properties: { query: { type: "string" } }, required: ["query"] } };
    expect(argTries(search, [], []).map((a) => a.query)).toEqual(["order", "", "a", "test", "1"]);
    const calls: Array<[string, unknown]> = [];
    const world: WorldClient = {
      role: "factory",
      async call(tool, args = {}) {
        calls.push([tool, args]);
        if (tool === "helpdesk_search") return { ticket_ids: args.query === "" ? ["T-7"] : [] };
        if (tool === "helpdesk_get_ticket") return { ticket: { ticket_id: args.ticket_id, order_id: "O-7" } };
        return {};
      },
      async listTools() { return []; },
      async close() {},
    };
    const tools = [search, { name: "helpdesk_get_ticket", inputSchema: { properties: { ticket_id: { type: "string" } }, required: ["ticket_id"] } }, { name: "payments_get", inputSchema: { properties: { charge_ref: { type: "string" } }, required: ["charge_ref"] } }];
    const s = await collectWorldSamples({ world, tools, view: {}, logger: memoryLogger().logger, ids: {} });
    expect(s.replies.map((r) => [r.tool, r.args])).toEqual([["helpdesk_search", { query: "" }], ["helpdesk_get_ticket", { ticket_id: "T-7" }]]);
    expect(s.no_data).toEqual(["payments_get"]); // its required id was never found
  });

  it("assumed fields: names only, snake_case, the tool's own inputs always in, marked DEFAULT; inputs only without a model", async () => {
    const ledger = createLedger(tmp("l-"));
    const guard = createModelGuard({ memory: openMemory(":memory:"), budgetUsd: 1 });
    const model: ReaderModel = { name: "fake-nemotron", provider: "nvidia", generate: async () => JSON.stringify({ tools: [{ tool: "payments_get", fields: ["paid_amount_cents", "refunded_amount_cents", "Bad Name", "status"] }] }) };
    const tools = [{ name: "payments_get", inputSchema: { properties: { order_id: {}, idempotency_key: {} } } }];
    const a = await assumeReplyFields({ models: [routed(model, { purpose: "assume-fields", ledger, guard })], ledger, runId: "r", productId: "p", tools, decisions: MOLD.decisions });
    expect(a).toMatchObject({ source: "DEFAULT", tools: { payments_get: ["order_id", "paid_amount_cents", "refunded_amount_cents", "status"] } });
    expect(ledger.read("p", "stages")[0]).toMatchObject({ stage: "assume-fields", outcome: "ok" });
    const none = await assumeReplyFields({ models: [], ledger, runId: "r", productId: "p", tools, decisions: [] });
    expect(none.tools.payments_get).toEqual(["order_id"]);
  });

  it("the examiner's fake replies must use the shared names; a check with other names is dropped", () => {
    const raw = (fields: Record<string, unknown>) => ({ title: "t", rules: ["D1"], money: true, boundary: { limit: 0, side: "none" }, steps: [{ kind: "deliver", type: "ticket.created", payload_json: '{"ticket_id":"T-1"}', virtual_now: "x" }], world_json: JSON.stringify({ payments_get: fields }), expect: { status: ["handled"], calls: [], forbidden_tools: [], no_money: false } });
    const assumedFields = { payments_get: ["order_id", "paid_amount_cents"] };
    const r = parseChecks([raw({ order_id: "O-1", paid_amount_cents: 1500 }) as never, raw({ order_id: "O-1", amount_paid: 15 }) as never], MOLD, ["payments_get"], "x", 1, { assumedFields });
    expect(r.checks).toHaveLength(1);
    expect(r.dropped[0]!.why).toMatch(/payments_get reply uses fields not in the shared assumed list \(amount_paid\)/);
  });

  it("evaluate refuses a build that does not read replies through harness/fields.ts when assumed fields are in use", async () => {
    const repo = tmp("ev-");
    mkdirSync(join(repo, "src"), { recursive: true });
    mkdirSync(join(repo, "harness"), { recursive: true });
    writeFileSync(join(repo, "harness", "product-api.ts"), API);
    writeFileSync(join(repo, "harness", "fields.ts"), FIELDS);
    const body = `export const product: Product = { handlers: { "*": async () => ({ status: "deferred", summary: "x" }) } };\n`;
    writeFileSync(join(repo, "src", "product.ts"), `import type { Product } from "../harness/product-api.js";\n${body}`);
    const without = await evaluateProduct({ repoDir: repo, evalDir: tmp("e-"), mold: MOLD, requireFieldsHelper: true });
    expect(without.problems).toEqual([expect.stringMatching(/must be read with readField\/readCents from harness\/fields.ts/)]);
    writeFileSync(join(repo, "src", "product.ts"), `import type { Product } from "../harness/product-api.js";\nimport { readCents } from "../harness/fields.js";\nvoid readCents;\n${body}`);
    expect((await evaluateProduct({ repoDir: repo, evalDir: tmp("e-"), mold: MOLD, requireFieldsHelper: true })).ok).toBe(true);
  });
});

describe("2. re-examination limits and gaps in CLAIMS.md", () => {
  const check = (title: string, rules: string[]) => ({ title, rules, money: true, boundary: { limit: 0, side: "none" }, steps: [{ kind: "deliver", type: "ticket.created", payload_json: "{}", virtual_now: "x" }], world_json: "{}", expect: { status: ["handled"], calls: [], forbidden_tools: [], no_money: false } });

  it("drops at most half of the suspects and never a decision's last check; the rest are kept as gaps", async () => {
    const ledger = createLedger(tmp("l-"));
    const guard = createModelGuard({ memory: openMemory(":memory:"), budgetUsd: 1 });
    // D1 has C1–C4; D2 only C5. The examiner wants every suspect dropped.
    const checks = parseChecks([check("a", ["D1"]), check("b", ["D1"]), check("c", ["D1"]), check("d", ["D1"]), check("e", ["D2"])] as never, MOLD, [], "x").checks;
    const ids = ["C1", "C2", "C3", "C5"];
    const model: ReaderModel = { name: "fake-examiner", provider: "openrouter", generate: async () => JSON.stringify({ revisions: ids.map((id) => ({ id, action: "drop", reason: "looks wrong", check: check("x", ["D1"]) })) }) };
    const ex: Examined = { checks, dropped: [], coverage: {}, uncovered: [], boundary_gaps: [], model: "x", stageId: "S1" };
    const out = await reexamineSuspects({ models: [routed(model, { purpose: "re-examine", ledger, guard })], ledger, logger: memoryLogger().logger, runId: "r" }, MOLD, [], ex, new Map(ids.map((id) => [id, "same failure"])));
    const by = Object.fromEntries(out.revisions!.map((r) => [r.id, r.action]));
    expect(by).toEqual({ C1: "dropped", C2: "dropped", C3: "kept", C5: "kept" });
    expect(out.revisions!.find((r) => r.id === "C5")!.reason).toMatch(/last check of D2/);
    expect(out.revisions!.find((r) => r.id === "C3")!.reason).toMatch(/at most 2 of 4 suspects may be dropped/);
    expect(out.checks.map((c) => c.id)).toEqual(["C3", "C4", "C5"]);
    expect(out.coverage.D2).toEqual(["C5"]);

    // The kept ones become gaps in CLAIMS.md: one generated block, replaced per product and mold, other lines kept.
    const claims = join(tmp("claims-"), "CLAIMS.md");
    writeFileSync(claims, "# Claims\n\n## Known gaps\n\n- An old hand-written gap.\n\n## For a client\n");
    writeCheckGaps(claims, "other-product", 1, [{ id: "C9", action: "kept", reason: "r", failure: "f", ledger: "S9" }]);
    writeCheckGaps(claims, "prod-r3", 1, out.revisions!);
    writeCheckGaps(claims, "prod-r3", 1, out.revisions!); // written twice: no duplicate lines
    const text = readFileSync(claims, "utf8");
    expect(text.match(/\[prod-r3 mold v1\]/g)).toHaveLength(2);
    expect(text).toContain("[other-product mold v1] **Suspect check C9 left unfixed**");
    expect(text).toContain("Suspect check C5 left unfixed");
    expect(text).toContain("- An old hand-written gap.");
    expect(text.indexOf("check-gaps:start")).toBeLessThan(text.indexOf("## For a client"));
  });
});

describe("4. parallel gates", { timeout: 120_000 }, () => {
  // A product that takes 150 ms per delivery, so the gate's own speed shows.
  const SLOW = `import type { Product } from "../harness/product-api.js";
export const product: Product = { handlers: { "ticket.created": async (d, ctx) => {
  await new Promise((r) => setTimeout(r, 150));
  const order = String(d.payload.order_id ?? "O");
  await ctx.money("payments_refund", { order_id: order, amount: 50 }, ctx.idempotencyKey(order, "refund"));
  return { status: "handled", summary: "D1" };
} } };
`;
  const raw = (n: number) => ({ title: `c${n}`, rules: ["D1"], money: true, boundary: { limit: 0, side: "none" }, steps: [{ kind: "deliver", type: "ticket.created", payload_json: JSON.stringify({ order_id: `O-${n}` }), virtual_now: "x" }], world_json: "{}", expect: { status: ["handled"], calls: [{ tool: "payments_refund", args_json: '{"amount":50}', count: 1 }], forbidden_tools: [], no_money: false } });

  it("same results one by one and in parallel; parallel is clearly faster", async () => {
    const dir = tmp("cand-");
    mkdirSync(join(dir, "src"), { recursive: true });
    mkdirSync(join(dir, "harness"), { recursive: true });
    writeFileSync(join(dir, "harness", "product-api.ts"), API);
    writeFileSync(join(dir, "src", "product.ts"), SLOW);
    const checks = parseChecks([1, 2, 3, 4].map(raw) as never, MOLD, ["payments_refund"], "x").checks;
    const gate = async (concurrency: number) => {
      const t0 = Date.now();
      const { record } = await runGate({ ledger: createLedger(tmp("l-")), logger: memoryLogger().logger, models: [], runId: "r", recordsDir: tmp("g-"), plantBugs: false, concurrency }, { productId: "p", version: "1.0.0", sha: "a".repeat(40), worktree: dir, attempt: 0, checks, coverage: {}, uncovered: [] });
      return { record, ms: Date.now() - t0 };
    };
    const one = await gate(1);
    const four = await gate(4);
    expect(four.record.pass).toBe(one.record.pass);
    expect(four.record.checks.map((c) => [c.id, c.runs, c.passed])).toEqual(one.record.checks.map((c) => [c.id, c.runs, c.passed]));
    // 4 money checks x3 + 4 repeat (2 deliveries) + 4 killed = 24 deliveries of 150 ms.
    expect(one.ms).toBeGreaterThan(3_000);
    expect(four.ms).toBeLessThan(one.ms * 0.6);
    writeFileSync(join(tmp("timing-"), "t.json"), JSON.stringify({ one: one.ms, four: four.ms }));
    process.env.GATE_TIMING_OUT && writeFileSync(process.env.GATE_TIMING_OUT, JSON.stringify({ sequential_ms: one.ms, parallel_ms: four.ms }));
  });
});
