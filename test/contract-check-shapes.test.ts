/**
 * Fixes from the factory-contract-check run (2026-12-16), tested with the shapes seen in its logs:
 * 1. world replies wrapped as {ok, data, error, grade}; 3. discovery asks view's people only;
 * 5. a delivery with payload.repeat_of reuses the original's decision.
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createRefundDesk } from "../src/refund-desk.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDeliver, type DeliveryHandlers } from "../src/deliver.js";
import { DISCOVERY_QUESTIONS } from "../src/discovery-questions.js";
import { createDiscovery, isAboutQuestion, isPracticeRun, peopleFrom, personFor, type Person } from "../src/discovery.js";
import { memoryLogger } from "../src/log.js";
import { openMemory } from "../src/memory.js";
import { createWorldClient, WorldError, type RawToolResult, type WorldConnection } from "../src/world-client.js";
import { rememberWorldTools } from "../src/world-tools.js";
import { runKey } from "../src/run-scope.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const asRaw = (v: unknown): RawToolResult => ({ structuredContent: v, content: [{ type: "text", text: JSON.stringify(v) }] });

/** The real view reply, trimmed: one person, Sam the shop owner. */
const REAL_VIEW = {
  ok: true,
  data: {
    run: { now_ms: 0, clock: "09:00", deadline: "09:12", clock_origin: "2026-01-05T09:00:00Z", phase: { id: "order", title: "Order and build" } },
    scenario: { id: "factory-contract-check", title: "Factory contract check" },
    personas: [{ id: "sam", display_name: "Sam · Shop owner", role: "shop-owner", suggested_questions: [] }],
    inbox: [],
  },
  error: null,
  grade: null,
};
const REAL_MARK = { ok: true, data: { order_id: "check-order-1", product_id: "check-order-1", version: "1.0.0", seq: 11, repeat: false }, error: null, grade: null };
const NOT_OK = { ok: false, data: null, error: { code: "persona_unknown", message: "tomas" }, grade: null };

/** A world connection that answers from a table: tool → reply (or a function of the args). */
function scripted(replies: Record<string, unknown | ((args: Record<string, unknown>) => unknown)>) {
  const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
  const conn: WorldConnection = {
    async callTool(tool, args) {
      calls.push({ tool, args });
      const r = replies[tool];
      if (r === undefined) return asRaw({ ok: false, data: null, error: { code: "unknown_tool", message: "no such tool" }, grade: null });
      return asRaw(typeof r === "function" ? (r as (a: Record<string, unknown>) => unknown)(args) : r);
    },
    async listTools() {
      return Object.keys(replies).map((name) => ({ name }));
    },
    async close() {},
  };
  return { conn, calls };
}

function client(replies: Parameters<typeof scripted>[0]) {
  const { conn, calls } = scripted(replies);
  const log = memoryLogger();
  const world = createWorldClient({
    access: { role: "factory", mcpUrl: "https://simhours.example/api/mcp", token: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.sig" },
    connect: async () => conn,
    logger: log.logger,
    context: { order_id: "check-order-1" },
    retryPausesMs: [1],
  });
  return { world, calls, log };
}

describe("1. world replies {ok, data, error, grade} are unwrapped in one place", () => {
  it("view returns data: the personas are found", async () => {
    const { world } = client({ view: REAL_VIEW });
    const view = await world.call("view");
    expect(view.scenario).toMatchObject({ id: "factory-contract-check" });
    expect(peopleFrom(view)).toEqual([{ id: "sam", name: "Sam · Shop owner", role: "shop-owner", suggested: [] }]);
  });

  it("mark_build_complete returns data: seq and version are read", async () => {
    const { world } = client({ mark_build_complete: REAL_MARK });
    expect(await world.call("mark_build_complete", { order_id: "check-order-1", release: {} })).toEqual(REAL_MARK.data);
  });

  it("ok: false is a WorldError with the error's code and message", async () => {
    const { world, log } = client({ ask_person: NOT_OK });
    const e = await world.call("ask_person", { persona_id: "tomas", question: "q" }).catch((x) => x);
    expect(e).toBeInstanceOf(WorldError);
    expect(e).toMatchObject({ code: "persona_unknown", message: "ask_person: persona_unknown: tomas" });
    expect(log.events.at(-1)).toMatchObject({ event: "world_call", tool: "ask_person", outcome: "error:persona_unknown" });
  });

  it("a service call (payments_get) is unwrapped the same way; a list comes back as {value}", async () => {
    const { world } = client({
      payments_get: { ok: true, data: { order_id: "CKO-1", lines: [{ line_id: "L1", paid: 18000 }] }, error: null, grade: null },
      helpdesk_search: { ok: true, data: [{ ticket_id: "CK-1" }], error: null, grade: null },
    });
    expect(await world.call("payments_get", { order_id: "CKO-1" })).toEqual({ order_id: "CKO-1", lines: [{ line_id: "L1", paid: 18000 }] });
    expect(await world.call("helpdesk_search", { q: "x" })).toEqual({ value: [{ ticket_id: "CK-1" }] });
  });

  it("a 503 inside the envelope is still retried", async () => {
    let n = 0;
    const { world, calls } = client({
      helpdesk_get_ticket: () =>
        ++n === 1
          ? { ok: false, data: null, error: { code: "service_unavailable", message: "503", status: 503 }, grade: null }
          : { ok: true, data: { ticket_id: "CK-1", text: "hi" }, error: null, grade: null },
    });
    expect(await world.call("helpdesk_get_ticket", { ticket_id: "CK-1" })).toEqual({ ticket_id: "CK-1", text: "hi" });
    expect(calls).toHaveLength(2);
  });

  it("2. every raw reply is logged with secrets masked", async () => {
    const order = {
      ok: true,
      data: { world: { app_token: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.sig", webhook_secret: "whsec_abc", inbound_url: "https://x" } },
      error: null,
      grade: null,
    };
    const { world, log } = client({ view: order });
    await world.call("view");
    const logged = JSON.stringify(log.worldReplies);
    expect(log.worldReplies[0]).toMatchObject({ tool: "view", order_id: "check-order-1", role: "factory" });
    expect(logged).toContain('"app_token":"[masked]"');
    expect(logged).toContain('"webhook_secret":"[masked]"');
    expect(logged).toContain("https://x");
    expect(logged).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(logged).not.toContain("whsec_abc");
  });
});

describe("2. masking, text-only replies", () => {
  it("a secret inside a text-only reply is masked", async () => {
    const log = memoryLogger();
    const text = JSON.stringify({ ok: true, data: { factory_token: "eyJabcdefghijklmnop.eyJx.sig", inbound_secret: "s3cr3t" }, error: null, grade: null });
    const world = createWorldClient({
      access: { role: "factory", mcpUrl: "https://x", token: "t" },
      connect: async () => ({ callTool: async () => ({ content: [{ type: "text", text }] }), listTools: async () => [], close: async () => {} }),
      logger: log.logger,
    });
    await world.call("view");
    const logged = JSON.stringify(log.worldReplies);
    expect(logged).not.toContain("s3cr3t");
    expect(logged).not.toContain("eyJabcdefghijklmnop");
  });
});

describe("3. discovery asks the people view lists, by role", () => {
  const halden: Person[] = [
    { id: "rosa", name: "Rosa Mendes", role: "head of customer operations", suggested: [] },
    { id: "tomas", name: "Tomás Reyes", role: "finance lead", suggested: [] },
  ];
  const sam: Person[] = [{ id: "sam", name: "Sam · Shop owner", role: "shop-owner", suggested: [] }];

  it("personFor: the planned id, else the role that covers the topic, else an owner, else nobody", () => {
    expect(personFor("tomas", halden)?.id).toBe("tomas");
    expect(personFor("ivy", [...halden, { id: "lee", name: "Lee", role: "support agent", suggested: [] }])?.id).toBe("lee");
    expect(personFor("tomas", sam)?.id).toBe("sam");
    expect(personFor("sam", [{ id: "kim", name: "Kim", role: "warehouse picker", suggested: [] }])).toBeUndefined();
  });

  function runDiscovery(view: Record<string, unknown>, answers: Record<string, string> = {}, orderId = "check-order-1") {
    const dir = mkdtempSync(join(tmpdir(), "harness-conv-"));
    dirs.push(dir);
    const { world, calls, log } = client({
      ask_person: (args: Record<string, unknown>) => ({ ok: true, data: { persona_id: args.persona_id, answer: answers[String(args.persona_id)] ?? "" }, error: null, grade: null }),
    });
    const discover = createDiscovery({ memory: openMemory(":memory:"), logger: log.logger, conversationsDir: dir });
    const order = { order_id: orderId, product_id: orderId, kind: "new_product", client_name: "Contract check shop", request_text: "Build an app." } as never;
    return {
      run: () => discover({ order, world, view, clock: { leftMs: () => undefined } }),
      calls,
      log,
      exists: (name: string) => existsSync(join(dir, name)),
    };
  }

  it("real check world (only Sam, shop owner): every question goes to sam, none to tomas/ivy/rosa", async () => {
    const d = runDiscovery(REAL_VIEW.data, { sam: "Retry three times, a second apart, then give up and tell a person." });
    await d.run();
    const asked = d.calls.filter((c) => c.tool === "ask_person");
    expect(asked.length).toBeGreaterThan(0);
    expect(new Set(asked.map((c) => c.args.persona_id))).toEqual(new Set(["sam"]));
    // Questions name nobody, are short, and each is asked of Sam once.
    for (const c of asked) {
      expect(String(c.args.question)).not.toMatch(/\b(Tom[aá]s|Ivy|Rosa|Sam)\b/);
      expect(String(c.args.question).length).toBeLessThanOrEqual(200);
    }
    const texts = asked.map((c) => c.args.question);
    expect(texts.length).toBe(new Set(texts).size);
    // Sam's answer is read from data.answer, so points are answered, not DEFAULT.
    const done = d.log.events.find((e) => e.event === "discovery_done")!;
    expect((done.answered_points as string[]).length).toBeGreaterThan(0);
    expect(d.log.events.some((e) => e.event === "discovery_rerouted" && e.planned === "tomas" && e.to === "sam")).toBe(true);
  });

  it("practice runs (check scenario or check-* ids) go to conversations/practice/; real products stay in conversations/", async () => {
    const practice = runDiscovery(REAL_VIEW.data);
    await practice.run();
    expect(practice.exists("practice/check-order-1.jsonl")).toBe(true);
    expect(practice.exists("practice/check-order-1-mold.md")).toBe(true);
    expect(practice.exists("check-order-1.jsonl")).toBe(false);

    const real = runDiscovery({ scenario: { id: "halden-trail" }, personas: REAL_VIEW.data.personas }, {}, "ord-halden-1");
    await real.run();
    expect(real.exists("ord-halden-1.jsonl")).toBe(true);
    expect(real.exists("practice")).toBe(false);

    expect(isPracticeRun({ order_id: "check-change-1" }, {})).toBe(true);
    expect(isPracticeRun({ order_id: "ord-1", product_id: "check-order-1" }, {})).toBe(true);
    expect(isPracticeRun({ order_id: "ord-1" }, { scenario: { id: "factory-contract-check" } })).toBe(true);
    expect(isPracticeRun({ order_id: "ord-1" }, { scenario: { id: "halden-trail" } })).toBe(false);
  });

  it("asks each person's suggested questions from view", async () => {
    const view = { personas: [{ id: "sam", display_name: "Sam · Shop owner", role: "shop-owner", suggested_questions: ["What should happen on a busy day?"] }] };
    const d = runDiscovery(view);
    await d.run();
    expect(d.calls.some((c) => c.args.question === "What should happen on a busy day?" && c.args.persona_id === "sam")).toBe(true);
  });

  it("nobody who covers a topic: skipped, the point keeps its DEFAULT; no people: nobody is asked", async () => {
    const d = runDiscovery({ personas: [{ id: "kim", display_name: "Kim", role: "warehouse picker", suggested_questions: [] }] });
    await d.run();
    expect(d.calls).toHaveLength(0);
    expect(d.log.events.some((e) => e.event === "discovery_person_missing")).toBe(true);
    const none = runDiscovery({});
    await none.run();
    expect(none.calls).toHaveLength(0);
    expect(none.log.events.some((e) => e.event === "discovery_no_people")).toBe(true);
  });
});

describe("5. payload.repeat_of reuses the original decision", () => {
  /** The real deliveries from the run (CK-1, its re-send, then CK-2). */
  const ck1 = { kind: "ticket.created", payload: { order_id: "CKO-1", ticket_id: "CK-1" }, product_id: "check-order-1", request_id: "CK-1", virtual_now: "2026-01-05T09:01:30Z" };

  function deliverWith(decisions: string[]) {
    const memory = openMemory(":memory:");
    const log = memoryLogger();
    let n = 0;
    const handlers: DeliveryHandlers = {
      async ticketCreated(d) {
        return { status: "handled", summary: `${decisions[n++] ?? "again"} for ${d.request_id}` };
      },
      async schedule() {
        return { status: "handled", summary: "noted" };
      },
    };
    return { deliver: createDeliver({ memory, logger: log.logger, handlers }), log, ran: () => n, memory };
  }

  it("a re-send under a new request_id gets the original's status and summary; the handler does not run again", async () => {
    const h = deliverWith(["Refund $172"]);
    const first = await h.deliver(ck1, {});
    const again = await h.deliver(
      { ...ck1, request_id: "CK-1b", virtual_now: "2026-01-05T09:02:00Z", payload: { order_id: "CKO-1", repeat_of: "CK-1", ticket_id: "CK-1" } },
      {},
    );
    expect(h.ran()).toBe(1);
    expect(again).toEqual({ ...first, request_id: "CK-1b" });
    expect(h.log.deliveries.at(-1)).toMatchObject({ request_id: "CK-1b", repeat_of: "CK-1", world_calls: [] });
    expect(h.log.events.some((e) => e.event === "delivery_repeat_of")).toBe(true);
  });

  it("the run's own shape (same request_id with repeat_of) is the first answer, nothing done", async () => {
    const h = deliverWith(["Refund $172"]);
    const first = await h.deliver(ck1, {});
    const again = await h.deliver({ ...ck1, virtual_now: "2026-01-05T09:02:00Z", payload: { ...ck1.payload, repeat_of: "CK-1" } }, {});
    expect(again).toEqual(first);
    expect(h.ran()).toBe(1);
  });

  it("repeat_of an unknown request is served as new", async () => {
    const h = deliverWith(["first", "second"]);
    await h.deliver({ ...ck1, request_id: "CK-9", payload: { order_id: "CKO-9", repeat_of: "CK-0", ticket_id: "CK-9" } }, {});
    expect(h.ran()).toBe(1);
    expect(h.log.events.some((e) => e.event === "delivery_repeat_of_unknown")).toBe(true);
  });
});

describe("6. a world without the refund desk's tools: the ticket is not handled", () => {
  it("deferred, with_person in the summary; missing Halden tools are named", async () => {
    const memory = openMemory(":memory:");
    const log = memoryLogger();
    rememberWorldTools(memory, runKey(undefined, "check-order-1"), ["helpdesk_get_ticket", "payments_get", "payments_issue_credit"]);
    const deliver = createDeliver({ memory, logger: log.logger, handlers: createRefundDesk({ memory, logger: log.logger, reader: { read: async () => { throw new Error("not read"); } }, client: () => undefined }) });
    const r = await deliver({ kind: "ticket.created", payload: { order_id: "CKO-2", ticket_id: "CK-2" }, product_id: "check-order-1", request_id: "CK-2", virtual_now: "2026-01-05T09:03:00Z" }, {});
    expect(r).toMatchObject({ status: "deferred" });
    expect(String(r.summary)).toMatch(/CK-2 not decided.*with_person.*payments_get_order/);
    expect(log.events.find((e) => e.event === "tools_missing")).toMatchObject({ product_id: "check-order-1" });
  });
});

describe("discovery: an answer counts only if it is about the question", () => {
  const q = (question: string) => DISCOVERY_QUESTIONS.find((x) => x.question.startsWith(question))!;

  it("the canned replies from the contract-check run are not about the questions", () => {
    const canned = [
      ["When a refund comes to a fraction", "Refund what the customer asks for, up to what they paid."],
      ["When an item gets both", "At 09:00: The test shop gets a handful of orders a day."],
      ["When the help desk returns a 503", "This is a quick check of your harness. Ask me anything."],
      ["For a defective item, should we send", "This is a quick check of your harness. Ask me anything."],
      ["Can the same approval decision", "A handful of test orders."],
      ["Does a holiday window", "At 09:00: The test shop gets a handful of orders a day."],
    ] as const;
    for (const [start, answer] of canned) expect(isAboutQuestion(answer, q(start)), start).toBe(false);
  });

  it("answers that are about the question count: key word, number, or a clear yes/no", () => {
    expect(isAboutQuestion("Nearest cent, half up.", q("When a refund comes to a fraction"))).toBe(true); // key word
    expect(isAboutQuestion("$51.43.", q("When a refund comes to a fraction"))).toBe(true); // number
    expect(isAboutQuestion("Three times, a second apart.", q("When the help desk returns a 503"))).toBe(true);
    expect(isAboutQuestion("Yes, both days are in.", q("Does a holiday window"))).toBe(true); // yes/no
    expect(isAboutQuestion("Anything over $150.", q("Above what amount"))).toBe(true);
    expect(isAboutQuestion("Whatever.", { keywords: [] })).toBe(true); // view's suggested questions: no topic words
  });

  it("every planned question has topic words (or takes any answer) and an expected kind", () => {
    for (const x of DISCOVERY_QUESTIONS) {
      if (!x.anyAnswer) expect(x.keywords.length, x.question).toBeGreaterThan(0);
      expect(["yes_no", "number", "open"]).toContain(x.expects);
    }
  });

  it("canned replies keep every point DEFAULT; raw replies are recorded as not about the question; files are per run", async () => {
    const dir = mkdtempSync(join(tmpdir(), "harness-conv-"));
    dirs.push(dir);
    const canned = ["Refund what the customer asks for, up to what they paid.", "At 09:00: The test shop gets a handful of orders a day.", "This is a quick check of your harness. Ask me anything."];
    let n = 0;
    const { world, log } = client({ ask_person: () => ({ ok: true, data: { answer: canned[n++ % canned.length] }, error: null, grade: null }) });
    const discover = createDiscovery({ memory: openMemory(":memory:"), logger: log.logger, conversationsDir: dir });
    const order = { order_id: "check-order-1", run_id: "01a27dde-a4e7", product_id: "check-order-1", kind: "new_product", client_name: "Contract check shop", request_text: "x" } as never;
    await discover({ order, world, view: REAL_VIEW.data, clock: { leftMs: () => undefined } });

    const done = log.events.find((e) => e.event === "discovery_done")!;
    // The canned replies rotate, so none lands on a question it answers; only the two general
    // questions ("What has gone wrong before?") take any answer.
    expect(done.answered_points).toEqual(["X-past-problems", "X-unstated"]);
    const files = readdirSync(join(dir, "practice")).sort();
    expect(files).toEqual(["check-order-1-01a27dde-a4e7-mold.md", "check-order-1-01a27dde-a4e7.jsonl"]);
    const records = readFileSync(join(dir, "practice", files[1]!), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(records.filter((r) => r.outcome === "not_about_question").length).toBeGreaterThan(20);
    expect(readFileSync(join(dir, "practice", files[0]!), "utf8")).toContain("(not about the question)");
  });
});
