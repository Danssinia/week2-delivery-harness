import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { routerSettings } from "../src/config.js";
import { createLedger, weekStartUtc } from "../src/ledger.js";
import { openMemory } from "../src/memory.js";
import { createModelGuard } from "../src/model-guard.js";
import { firstJson } from "../src/model-json.js";
import { costOf, routed, withCallContext } from "../src/model-router.js";
import { nvidiaModel } from "../src/nvidia.js";
import { openRouterModel } from "../src/openrouter.js";
import { readerModelsFrom } from "../src/reader-models.js";
import { readerSettings } from "../src/config.js";
import { ModelCallError, type ModelRequest, type ReaderModel } from "../src/ticket-reader.js";

const REQ: ModelRequest = { system: "Extract facts.", user: "<customer_message>hello</customer_message>", schema: { type: "object" } };
const KEY = "sk-or-v1-TESTKEY-never-printed";
const signal = () => new AbortController().signal;

function tmp() {
  return mkdtempSync(join(tmpdir(), "router-"));
}

/** A fake OpenRouter: records each request and answers with the next scripted reply. */
function fakeOpenRouter(replies: Array<{ status: number; body: unknown; headers?: Record<string, string> }>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const r = replies[Math.min(calls.length - 1, replies.length - 1)]!;
    return new Response(JSON.stringify(r.body), { status: r.status, headers: r.headers });
  }) as unknown as typeof fetch;
  return { f, calls };
}

const okReply = (cost?: number) => ({
  status: 200,
  body: { choices: [{ message: { content: '{"a":1}' }, finish_reason: "stop" }], usage: { prompt_tokens: 120, completion_tokens: 30, ...(cost !== undefined ? { cost } : {}) } },
});

function setup(budgetUsd = 1) {
  const dir = tmp();
  const ledger = createLedger(join(dir, "ledger"));
  const memory = openMemory(":memory:");
  const guard = createModelGuard({ memory, budgetUsd });
  return { dir, ledger, memory, guard };
}

const PRICE = { inPerM: 1, outPerM: 4 };

describe("ledger", () => {
  it("writes numbered lines per product and file, without secrets", () => {
    const { ledger } = setup();
    const base = { run_id: "r1", product_id: "p/1", stage: "implement", harness: "claude-code", model: "sonnet", tokens_in: 10, tokens_out: 5, cost_usd: 0.1234567, cost_kind: "estimate" as const, ms: 50, outcome: "ok" };
    expect(ledger.stage(base)).toBe("S1");
    expect(ledger.stage({ ...base, note: "Bearer abc.def" })).toBe("S2");
    expect(ledger.modelCall({ run_id: null, product_id: null, purpose: "reader", ref: null, provider: "x", model: "m", tokens_in: 1, tokens_out: 1, usage_source: "estimate", cost_usd: 0, cost_kind: "free", ms: 1, outcome: "ok" })).toBe("M1");
    const lines = ledger.read("p/1", "stages");
    expect(lines.map((l) => l.id)).toEqual(["S1", "S2"]);
    expect(lines[0]!.cost_usd).toBe(0.123457);
    expect(lines[1]!.note).toBe("[masked]");
    expect(ledger.read(null, "model-calls")).toHaveLength(1);
  });

  it("goes on numbering after a restart", () => {
    const dir = tmp();
    const e = { run_id: "r", product_id: "p", stage: "plan", harness: "h", model: "m", tokens_in: 0, tokens_out: 0, cost_usd: 0, cost_kind: "free" as const, ms: 0, outcome: "ok" };
    createLedger(dir).stage(e);
    expect(createLedger(dir).stage(e)).toBe("S2");
  });
});

describe("model guard", () => {
  it("refuses a reservation past the budget, counting reservations not yet settled", () => {
    const { guard } = setup(0.01);
    const a = guard.reserve("r1", 0.006);
    expect(a.ok).toBe(true);
    const b = guard.reserve("r1", 0.006);
    expect(b).toMatchObject({ ok: false, reason: "over_budget" });
    if (a.ok) a.settle(0.002);
    expect(guard.spent("r1")).toBeCloseTo(0.002);
    expect(guard.reserve("r1", 0.006).ok).toBe(true);
    expect(guard.reserve("r2", 0.009).ok).toBe(true); // budgets are per run
  });

  it("keeps what a run spent across a restart", () => {
    const path = join(tmp(), "m.sqlite");
    const m1 = openMemory(path);
    const r = createModelGuard({ memory: m1, budgetUsd: 1 }).reserve("r1", 0.5);
    if (r.ok) r.settle(0.4);
    m1.close();
    const m2 = openMemory(path);
    expect(createModelGuard({ memory: m2, budgetUsd: 1 }).spent("r1")).toBeCloseTo(0.4);
    m2.close();
  });

  it("kill switch: per run or for all runs, seen by another connection to the same file", () => {
    const path = join(tmp(), "m.sqlite");
    const harness = createModelGuard({ memory: openMemory(path), budgetUsd: 1 });
    const cli = createModelGuard({ memory: openMemory(path), budgetUsd: 1 });
    cli.setKill(true, "r1");
    expect(harness.killed("r1")).toBe(true);
    expect(harness.killed("r2")).toBe(false);
    cli.setKill(true);
    expect(harness.killed("r2")).toBe(true);
    expect(harness.reserve("r2", 0)).toMatchObject({ ok: false, reason: "killed" });
    cli.setKill(false);
    cli.setKill(false, "r1");
    expect(harness.killed("r1")).toBe(false);
  });
});

describe("OpenRouter client (fake server)", () => {
  it("sends the schema as json_schema, asks for usage, keeps the key in the header only", async () => {
    const { f, calls } = fakeOpenRouter([okReply(0.00042)]);
    const m = openRouterModel({ apiKey: KEY, model: "vendor/model-x", fetch: f });
    let usage: unknown;
    const text = await m.generate(REQ, signal(), (u) => (usage = u));
    expect(text).toBe('{"a":1}');
    expect(usage).toEqual({ tokensIn: 120, tokensOut: 30, costUsd: 0.00042 });
    const { url, init } = calls[0]!;
    expect(url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(url).not.toContain(KEY);
    expect((init.headers as Record<string, string>).authorization).toBe(`Bearer ${KEY}`);
    const body = JSON.parse(String(init.body));
    expect(body.response_format).toEqual({ type: "json_schema", json_schema: { name: "answer", strict: true, schema: { type: "object" } } });
    expect(body.usage).toEqual({ include: true });
    expect(body.model).toBe("vendor/model-x");
  });

  it("maps errors: 402 refused, 429 rate_limited with Retry-After, 503 unavailable; the key never shows", async () => {
    const cases: Array<[number, string, Record<string, string>?]> = [
      [402, "refused"],
      [429, "rate_limited", { "retry-after": "3" }],
      [503, "unavailable"],
      [404, "gone"],
      [401, "bad_request"],
    ];
    for (const [status, failure, headers] of cases) {
      const { f } = fakeOpenRouter([{ status, body: { error: { message: `bad key ${KEY}` } }, headers }]);
      const err = await openRouterModel({ apiKey: KEY, model: "m", fetch: f }).generate(REQ, signal()).catch((e) => e);
      expect(err).toBeInstanceOf(ModelCallError);
      expect(err.failure).toBe(failure);
      expect(err.message).not.toContain(KEY);
      if (status === 429) expect(err.retryAfterMs).toBe(3000);
    }
  });
});

describe("routed calls", () => {
  it("a free model: one ledger line with tokens from the provider, cost 0, under the call context", async () => {
    const { ledger, guard } = setup();
    const nv = nvidiaModel({
      apiKey: "nvapi-x",
      model: "nvidia/nemotron-test",
      fetch: (async () => new Response(JSON.stringify({ choices: [{ message: { content: "{}" } }], usage: { prompt_tokens: 50, completion_tokens: 7 } }), { status: 200 })) as unknown as typeof fetch,
    });
    const m = routed(nv, { purpose: "reader", ledger, guard });
    await withCallContext({ run_id: "r1", product_id: "prod-1", ref: "REQ-9" }, () => m.generate(REQ, signal()));
    const [line] = ledger.read("prod-1", "model-calls");
    expect(line).toMatchObject({ id: "M1", run_id: "r1", product_id: "prod-1", ref: "REQ-9", purpose: "reader", provider: "nvidia", model: "nvidia/nemotron-test", tokens_in: 50, tokens_out: 7, usage_source: "provider", cost_usd: 0, cost_kind: "free", outcome: "ok" });
  });

  it("a paid model: billed cost from the provider, added to the run's spending", async () => {
    const { ledger, guard } = setup();
    const { f } = fakeOpenRouter([okReply(0.00042)]);
    const m = routed(openRouterModel({ apiKey: KEY, model: "m", fetch: f }), { purpose: "examiner", ledger, guard, price: PRICE });
    await withCallContext({ run_id: "r1", product_id: "p", ref: "S3" }, () => m.generate(REQ, signal()));
    expect(ledger.read("p", "model-calls")[0]).toMatchObject({ cost_usd: 0.00042, cost_kind: "billed", purpose: "examiner", ref: "S3" });
    expect(guard.spent("r1")).toBeCloseTo(0.00042);
  });

  it("a paid model without a cost in the reply: priced from the table, marked estimate", async () => {
    const { ledger, guard } = setup();
    const { f } = fakeOpenRouter([okReply()]);
    const m = routed(openRouterModel({ apiKey: KEY, model: "m", fetch: f }), { purpose: "examiner", ledger, guard, price: PRICE });
    await withCallContext({ run_id: "r1", product_id: "p", ref: null }, () => m.generate(REQ, signal()));
    const want = costOf(PRICE, 120, 30);
    expect(ledger.read("p", "model-calls")[0]).toMatchObject({ cost_kind: "estimate", cost_usd: Math.round(want * 1e6) / 1e6 });
    expect(guard.spent("r1")).toBeCloseTo(want);
  });

  it("kill switch on: nothing is sent, the call is refused and written down", async () => {
    const { ledger, guard } = setup();
    guard.setKill(true, "r1");
    const { f, calls } = fakeOpenRouter([okReply(0.1)]);
    const m = routed(openRouterModel({ apiKey: KEY, model: "m", fetch: f }), { purpose: "reader", ledger, guard, price: PRICE });
    const err = await withCallContext({ run_id: "r1", product_id: "p", ref: "REQ-1" }, () => m.generate(REQ, signal())).catch((e) => e);
    expect(err.failure).toBe("refused");
    expect(calls).toHaveLength(0);
    expect(ledger.read("p", "model-calls")[0]).toMatchObject({ outcome: "killed", cost_usd: 0 });
  });

  it("over budget: nothing is sent; the budget is per run", async () => {
    const { ledger, guard } = setup(0.001);
    const { f, calls } = fakeOpenRouter([okReply(0.0001)]);
    // 1024 output tokens × $4/M ≈ $0.0041 estimate > $0.001
    const m = routed(openRouterModel({ apiKey: KEY, model: "m", fetch: f }), { purpose: "reader", ledger, guard, price: PRICE });
    const err = await withCallContext({ run_id: "r1", product_id: "p", ref: null }, () => m.generate(REQ, signal())).catch((e) => e);
    expect(err.failure).toBe("refused");
    expect(err.message).toMatch(/budget/);
    expect(calls).toHaveLength(0);
    expect(ledger.read("p", "model-calls")[0]).toMatchObject({ outcome: "over_budget" });
  });

  it("a failed call is written with its failure kind and costs nothing", async () => {
    const { ledger, guard } = setup();
    const { f } = fakeOpenRouter([{ status: 503, body: { error: { message: "down" } } }]);
    const m = routed(openRouterModel({ apiKey: KEY, model: "m", fetch: f }), { purpose: "reader", ledger, guard, price: PRICE });
    await withCallContext({ run_id: "r1", product_id: "p", ref: null }, () => m.generate(REQ, signal())).catch(() => {});
    expect(ledger.read("p", "model-calls")[0]).toMatchObject({ outcome: "unavailable", cost_usd: 0 });
    expect(guard.spent("r1")).toBe(0);
  });

  it("the ledger file never holds the key or the prompt", async () => {
    const { ledger, guard, dir } = setup();
    const { f } = fakeOpenRouter([okReply(0.0001)]);
    const m = routed(openRouterModel({ apiKey: KEY, model: "m", fetch: f }), { purpose: "reader", ledger, guard, price: PRICE });
    await withCallContext({ run_id: "r1", product_id: "p", ref: null }, () => m.generate(REQ, signal()));
    const raw = readFileSync(join(dir, "ledger", "p", "model-calls.jsonl"), "utf8");
    expect(raw).not.toContain(KEY);
    expect(raw).not.toContain("hello");
  });
});

describe("settings and reader models", () => {
  it("OpenRouter: on with the key alone (default model, prices, weekly cap); off without the key; a custom model needs prices", () => {
    expect(routerSettings({}).openrouterOff).toMatch(/OPENROUTER_API_KEY/);
    expect(routerSettings({ OPENROUTER_API_KEY: "k" }).openrouter).toMatchObject({ model: "openai/gpt-6-luna", price: { inPerM: 0.1, outPerM: 0.5 }, weeklyCapUsd: 2.5, maxTokens: 1024 });
    expect(routerSettings({ OPENROUTER_API_KEY: "k", HARNESS_OPENROUTER_MODEL: "vendor/other" }).openrouterOff).toMatch(/PRICE/);
    const on = routerSettings({ OPENROUTER_API_KEY: "k", HARNESS_OPENROUTER_MODEL: "m", HARNESS_OPENROUTER_PRICE_IN_PER_M: "0.5", HARNESS_OPENROUTER_PRICE_OUT_PER_M: "2", HARNESS_RUN_BUDGET_USD: "0.75", HARNESS_OPENROUTER_WEEKLY_CAP_USD: "1.5" });
    expect(on.openrouter).toMatchObject({ model: "m", price: { inPerM: 0.5, outPerM: 2 }, weeklyCapUsd: 1.5 });
    expect(on.runBudgetUsd).toBe(0.75);
    expect(routerSettings({}).runBudgetUsd).toBe(1);
  });

  it("reader order: NVIDIA, then OpenRouter, then Gemini; all routed", () => {
    const { ledger, guard } = setup();
    const rs = readerSettings({ NVIDIA_API_KEY: "n", GEMINI_API_KEY: "g" });
    const router = routerSettings({ OPENROUTER_API_KEY: "k" });
    const models: ReaderModel[] = readerModelsFrom(rs, { ledger, guard, router });
    expect(models.map((m) => m.provider)).toEqual(["nvidia", "nvidia", "openrouter", "gemini", "gemini"]);
    // Without routing, OpenRouter is never added (no unmetered spending).
    expect(readerModelsFrom(rs).map((m) => m.provider)).not.toContain("openrouter");
  });
});

describe("the weekly OpenRouter cap (all runs, from the ledger)", () => {
  const FRIDAY = Date.UTC(2026, 11, 18, 12); // Fri 2026-12-18 12:00 UTC; the week began Mon 2026-12-14
  const at = (iso: string) => () => new Date(iso);

  it("weeks start on Monday 00:00 UTC", () => {
    expect(new Date(weekStartUtc(FRIDAY)).toISOString()).toBe("2026-12-14T00:00:00.000Z");
    expect(new Date(weekStartUtc(Date.UTC(2026, 11, 14, 0, 0, 1))).toISOString()).toBe("2026-12-14T00:00:00.000Z");
    expect(new Date(weekStartUtc(Date.UTC(2026, 11, 20, 23))).toISOString()).toBe("2026-12-14T00:00:00.000Z"); // Sunday
  });

  it("at $2.50 spent this week OpenRouter is refused before sending; the chain falls back to NVIDIA; the ledger says why", async () => {
    const dir = tmp();
    const line = (iso: string, product: string, cost: number) =>
      createLedger(dir, at(iso)).modelCall({ run_id: "old", product_id: product, purpose: "examine", ref: null, provider: "openrouter", model: "openai/gpt-6-luna", tokens_in: 1, tokens_out: 1, usage_source: "provider", cost_usd: cost, cost_kind: "billed", ms: 1, outcome: "ok" });
    line("2026-12-13T23:59:00Z", "p-last-week", 5); // last week: does not count
    line("2026-12-15T09:00:00Z", "p-a", 1.5); // this week, another product and run: counts
    line("2026-12-16T09:00:00Z", "p-b", 0.999); // $2.499 spent; this call's estimate (~$0.0041) would pass $2.50
    const ledger = createLedger(dir, () => new Date(FRIDAY));
    expect(ledger.spentSince("openrouter", weekStartUtc(FRIDAY))).toBeCloseTo(2.499);
    const guard = createModelGuard({ memory: openMemory(":memory:"), budgetUsd: 1 });
    const { f, calls } = fakeOpenRouter([okReply(0.001)]);
    const or = routed(openRouterModel({ apiKey: KEY, model: "openai/gpt-6-luna", fetch: f }), { purpose: "examine", ledger, guard, price: { inPerM: 0.1, outPerM: 0.5 }, maxOutTokens: 8192, weeklyCapUsd: 2.5, now: () => FRIDAY });
    const nv: ReaderModel = routed({ name: "nvidia/nemotron", provider: "nvidia", generate: async () => '{"ok":true}' }, { purpose: "examine", ledger, guard, now: () => FRIDAY });
    const r = await withCallContext({ run_id: "r-now", product_id: "p-now", ref: "S1" }, () => firstJson([or, nv], REQ));
    expect(r).toMatchObject({ ok: true, value: { ok: true }, model: "nvidia/nemotron" });
    expect(r.fellBack).toEqual([expect.stringMatching(/^openai\/gpt-6-luna: fallback: openrouter weekly cap \$2\.50 reached/)]);
    expect(calls).toHaveLength(0); // nothing was sent to OpenRouter
    const [capped, served] = ledger.read("p-now", "model-calls");
    expect(capped).toMatchObject({ provider: "openrouter", outcome: "weekly_cap", cost_usd: 0 });
    expect(String(capped!.note)).toMatch(/^fallback: openrouter weekly cap \$2\.50 reached \(\$2\.4990 spent since 2026-12-14T00:00:00\.000Z/);
    expect(served).toMatchObject({ provider: "nvidia", outcome: "ok" });
    expect(JSON.stringify(ledger.read("p-now", "model-calls"))).not.toContain(KEY);
  });

  it("under the cap the call goes to OpenRouter and its cost counts toward the week", async () => {
    const dir = tmp();
    createLedger(dir, at("2026-12-15T09:00:00Z")).modelCall({ run_id: "old", product_id: "p-a", purpose: "examine", ref: null, provider: "openrouter", model: "m", tokens_in: 1, tokens_out: 1, usage_source: "provider", cost_usd: 1, cost_kind: "billed", ms: 1, outcome: "ok" });
    const ledger = createLedger(dir, () => new Date(FRIDAY));
    const guard = createModelGuard({ memory: openMemory(":memory:"), budgetUsd: 1 });
    const { f, calls } = fakeOpenRouter([okReply(0.002)]);
    const or = routed(openRouterModel({ apiKey: KEY, model: "m", fetch: f }), { purpose: "examine", ledger, guard, price: { inPerM: 0.1, outPerM: 0.5 }, weeklyCapUsd: 2.5, now: () => FRIDAY });
    await withCallContext({ run_id: "r", product_id: "p-now", ref: null }, () => or.generate(REQ, signal()));
    expect(calls).toHaveLength(1);
    expect(ledger.spentSince("openrouter", weekStartUtc(FRIDAY))).toBeCloseTo(1.002);
  });
});
