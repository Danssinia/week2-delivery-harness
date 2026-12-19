import { describe, expect, it } from "vitest";
import { findConflicts, parseChecks, resolveConflicts, type Examined } from "../src/checks.js";
import { createLedger } from "../src/ledger.js";
import { memoryLogger } from "../src/log.js";
import { openMemory } from "../src/memory.js";
import { createModelGuard } from "../src/model-guard.js";
import { routed } from "../src/model-router.js";
import { checkMold, type Mold } from "../src/mold.js";
import type { ReaderModel } from "../src/ticket-reader.js";
import { tmp } from "./fake-github.js";

const MOLD: Mold = {
  mold_version: 1, client_name: "Shop", order_id: "o", run_id: "run-r6", product_id: "prod-r6", request_text: "r", unanswered: [], distilled: true, people: [], tools: [], conversation_file: "x", questions_asked: 1, made_at: "x",
  ...checkMold({ summary: "s", decisions: [
    { area: "money", decision: "Refunds of 300.00 or more need approval; below, they are paid.", reason: "Sam.", sources: ["Q1"] },
    { area: "replies", decision: "Reply to confirm.", reason: "Sam.", sources: ["Q1"] },
  ] }, new Set(["Q1"])),
};
const TOOLS = ["payments_refund", "payments_get", "teamchat_request_approval", "helpdesk_reply"];

const raw = (title: string, cents: number, expectation: "approval" | "pay" | "none") => ({
  title, rules: ["D1"], money: true, boundary: { limit: 30000, side: "none" },
  steps: [{ kind: "deliver", type: "ticket.created", payload_json: JSON.stringify({ ticket_id: "T", amount: cents }), virtual_now: "2026-01-01T00:00:00Z" }],
  world_json: JSON.stringify({ payments_get: { amount_cents: cents } }),
  expect: {
    status: ["handled"],
    calls: expectation === "approval" ? [{ tool: "teamchat_request_approval", args_json: JSON.stringify({ amount: cents }), count: 1 }] : expectation === "pay" ? [{ tool: "payments_refund", args_json: JSON.stringify({ amount: cents }), count: 1 }] : [],
    forbidden_tools: expectation === "none" ? ["payments_refund"] : [],
    no_money: expectation !== "pay",
  },
});

describe("contradicting checks (Larkspur attempt 1: 300.00 and 299.99)", () => {
  const parse = (rs: unknown[]) => parseChecks(rs as never, MOLD, TOOLS, "x").checks;

  it("finds the same amount with and without approval, and with and without a payment", () => {
    const cs = parse([raw("300 needs approval", 30000, "approval"), raw("300 is paid", 30000, "pay"), raw("299.99 is paid", 29999, "pay"), raw("299.99 moves no money", 29999, "none"), raw("300.01 needs approval", 30001, "approval")]);
    const c = findConflicts(cs);
    expect(c.map((x) => `${x.a}-${x.b}:${x.amounts}`)).toEqual(["C1-C2:30000", "C3-C4:29999"]);
  });

  it("does not flag checks at different amounts or with the same decision", () => {
    const cs = parse([raw("300 approval", 30000, "approval"), raw("299.99 paid", 29999, "pay"), raw("300 approval again", 30000, "approval")]);
    expect(findConflicts(cs)).toEqual([]);
  });

  it("sends both back to the examiner once, applies its fix, and writes the ledger line", async () => {
    const ledger = createLedger(tmp("l-"));
    const guard = createModelGuard({ memory: openMemory(":memory:"), budgetUsd: 1 });
    const checks = parse([raw("300 needs approval", 30000, "approval"), raw("300 is paid", 30000, "pay"), raw("299.99 is paid", 29999, "pay"), raw("other", 100, "pay")]);
    let calls = 0;
    // The examiner keeps C1 and fixes C2 to the 299.99 side (below the limit: paid).
    const model: ReaderModel = { name: "fake-examiner", provider: "openrouter", generate: async () => (calls++, JSON.stringify({ revisions: [{ id: "C1", action: "fix", reason: "ok", check: raw("300 needs approval", 30000, "approval") }, { id: "C2", action: "fix", reason: "300 is not below the limit", check: raw("299.99 paid", 29999, "pay") }] })) };
    const ex: Examined = { checks, dropped: [], coverage: {}, uncovered: [], boundary_gaps: [], model: "x", stageId: "S1" };
    const r = await resolveConflicts({ models: [routed(model, { purpose: "re-examine", ledger, guard })], ledger, logger: memoryLogger().logger, runId: "r" }, MOLD, TOOLS.map((name) => ({ name })), ex);
    expect(calls).toBe(1);
    expect(r.found).toHaveLength(1);
    expect(r.remaining).toEqual([]);
    expect(r.examined.checks.find((c) => c.id === "C2")!.expect.calls[0]).toMatchObject({ tool: "payments_refund", args: { amount: 29999 } });
    expect(ledger.read("prod-r6", "stages").some((s) => s.stage === "check-conflicts" && s.outcome === "resolved" && /C1 expects approval and C2 expects pay/.test(String(s.note)))).toBe(true);
  });

  it("makes no model call when nothing conflicts", async () => {
    const ledger = createLedger(tmp("l-"));
    const checks = parse([raw("300 approval", 30000, "approval"), raw("299.99 paid", 29999, "pay")]);
    const ex: Examined = { checks, dropped: [], coverage: {}, uncovered: [], boundary_gaps: [], model: "x", stageId: "S1" };
    const r = await resolveConflicts({ models: [], ledger, logger: memoryLogger().logger, runId: "r" }, MOLD, [], ex);
    expect(r.found).toEqual([]);
    expect(r.examined).toBe(ex);
  });
});

describe("generic fixes after Larkspur attempt 3: names and ids are never invented", () => {
  it("the builder rules forbid invented channels and ids and make hand-off notes optional", async () => {
    const { BUILDER_RULES } = await import("../src/stage-loop.js");
    expect(BUILDER_RULES).toMatch(/do not invent a team-chat channel/);
    expect(BUILDER_RULES).toMatch(/channel_unknown/);
  });
  it("discovery asks everyone responsible for hand-offs for the exact channel names", async () => {
    const { TOPICS } = await import("../src/generic-discovery.js");
    expect(TOPICS.find((t) => t.id === "channels")?.question).toMatch(/exact names/);
  });
});
