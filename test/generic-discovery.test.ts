import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { OrderRecord } from "../src/order-flow.js";
import { roleTags, runDiscovery, topicQueue, TOPICS, MAX_QUESTION_CHARS } from "../src/generic-discovery.js";
import { createLedger } from "../src/ledger.js";
import { memoryLogger } from "../src/log.js";
import { openMemory } from "../src/memory.js";
import { createModelGuard } from "../src/model-guard.js";
import { routed } from "../src/model-router.js";
import { checkMold, REQUIRED_AREAS, validSources, type Mold } from "../src/mold.js";
import { runKey } from "../src/run-scope.js";
import type { ModelRequest, ReaderModel } from "../src/ticket-reader.js";
import type { WorldClient } from "../src/world-client.js";

const PEOPLE = [
  { id: "mara", display_name: "Mara Quinn", role: "Owner and founder", suggested_questions: ["When do weekly boxes ship?"] },
  { id: "dev", display_name: "Dev Patel", role: "Finance lead", suggested_questions: [] },
  { id: "lu", display_name: "Lu Chen", role: "Customer support lead", suggested_questions: [] },
  { id: "omar", display_name: "Omar Ali", role: "IT and systems", suggested_questions: [] },
];

const VIEW = { brief: "Larkspur-like test pantry: weekly boxes, substitutions, refunds.", personas: PEOPLE };

const order = (over: Partial<OrderRecord> = {}): OrderRecord => ({
  order_id: "ord-1",
  run_id: "run-1",
  kind: "new_product",
  product_id: "prod-1",
  client_name: "Test Pantry",
  request_text: "We want software that handles box changes and refunds.",
  virtual_now: "2026-12-18T08:00:00Z",
  mcp_url: "https://world.example/mcp",
  received_at: "2026-12-18T08:00:00Z",
  state: "discovering",
  ...over,
});

/** ask_person answers by keyword; everything else is a background line or "don't know". */
function fakeWorld(answer: (person: string, q: string) => string) {
  const asks: Array<{ person: string; question: string }> = [];
  const world: WorldClient = {
    role: "factory",
    async call(tool, args = {}) {
      if (tool !== "ask_person") throw new Error(`unexpected ${tool}`);
      asks.push({ person: String(args.persona_id), question: String(args.question) });
      return { answer: answer(String(args.persona_id), String(args.question)) };
    },
    async listTools() {
      return [{ name: "ask_person" }, { name: "payments_refund" }];
    },
    async close() {},
  };
  return { world, asks };
}

const answers = (person: string, q: string) => {
  if (/approval/i.test(q) && person === "dev") return "Any refund over $75 needs my approval in #pantry-approvals.";
  if (/scheduled/i.test(q)) return "Every Monday the packing report must be filed for the week.";
  if (/substitut/i.test(q)) return "Substitutions are free if the item is out of stock; never charge for them.";
  if (/twice/i.test(q)) return "I don't know.";
  if (/gone wrong/i.test(q)) return "At 09:00: Orders went up today.";
  return `Answer from ${person} about: ${q.slice(0, 40)}`;
};

/** A fake model: plans and follow-ups by prompt, then the mold draft. Counts its calls. */
function fakeModel(opts: { draft?: object; plan?: object[]; followups?: object[] } = {}) {
  let followupRounds = 0;
  const reqs: ModelRequest[] = [];
  const model: ReaderModel = {
    name: "fake-nemotron",
    provider: "nvidia",
    async generate(req, _signal, report) {
      reqs.push(req);
      report?.({ tokensIn: 100, tokensOut: 20 });
      if (req.system.includes("Plan short interview")) {
        if (req.user.includes("Read the answers")) {
          followupRounds++;
          return JSON.stringify({ questions: followupRounds === 1 ? (opts.followups ?? []) : [] });
        }
        return JSON.stringify({ questions: opts.plan ?? [] });
      }
      return JSON.stringify(opts.draft ?? { summary: "s", decisions: [], scheduled_jobs: [] });
    },
  };
  return { model, reqs };
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "disc-"));
  const memory = openMemory(":memory:");
  const ledger = createLedger(join(dir, "ledger"));
  const guard = createModelGuard({ memory, budgetUsd: 1 });
  const { logger, events } = memoryLogger();
  return { dir, memory, ledger, guard, logger, events };
}

const noLimit = { leftMs: () => undefined };

describe("who is asked what", () => {
  it("roles: finance, support, IT, owner; an unknown role counts as operations", () => {
    expect([...roleTags({ name: "Dev", role: "Finance lead" })]).toContain("finance");
    expect([...roleTags({ name: "Lu", role: "Customer support lead" })]).toContain("support");
    expect([...roleTags({ name: "Omar", role: "IT and systems" })]).toContain("it");
    expect([...roleTags({ name: "Mara", role: "Owner and founder" })]).toContain("owner");
    expect([...roleTags({ name: "Kit", role: "Gardener" })]).toEqual(["ops"]);
  });

  it("every topic goes to someone; open topics to everyone; approvals to finance, not to the owner", () => {
    const people = PEOPLE.map((p) => ({ id: p.id, name: p.display_name, role: p.role, suggested: [] }));
    const q = topicQueue(people);
    for (const t of TOPICS) expect(q.some((x) => x.source === `topic:${t.id}`), t.id).toBe(true);
    for (const p of people) expect(q.filter((x) => x.person === p.id && x.source === "topic:missing")).toHaveLength(1);
    expect(q.filter((x) => x.source === "topic:approvals").map((x) => x.person)).toEqual(["dev"]);
    expect(q.every((x) => x.question.length <= MAX_QUESTION_CHARS)).toBe(true);
    // With only an owner, the owner gets every topic.
    const solo = topicQueue([{ id: "o", name: "O", role: "Owner", suggested: [] }]);
    expect(new Set(solo.map((x) => x.source)).size).toBe(TOPICS.length);
  });
});

describe("a discovery run", () => {
  it("asks suggested, checklist, planned and follow-up questions; logs each; writes a checked mold and a ledger stage line", async () => {
    const { dir, memory, ledger, guard, logger } = setup();
    const { world, asks } = fakeWorld(answers);
    const { model } = fakeModel({
      plan: [
        { person: "lu", question: "How are substitutions handled when an item is out of stock?", why: "domain" },
        { person: "nobody", question: "Who are you?", why: "bad id" },
        { person: "lu", question: "x".repeat(400), why: "too long, cut" },
      ],
      followups: [{ person: "dev", question: "Which approval channel is used?", why: "detail" }],
      draft: {
        summary: "Handles box changes and refunds.",
        decisions: [
          { area: "approvals", decision: "Refunds over $75 wait for approval in #pantry-approvals.", reason: "Dev said so.", sources: ["Q99", "Q__"], default: false },
          { area: "rules", decision: "Substitutions are free when an item is out of stock.", reason: "Lu said so.", sources: [], default: false },
        ],
        scheduled_jobs: [{ name: "schedule.packing_report", what: "File the week's packing report every Monday.", sources: ["Q2"] }],
      },
    });
    const models = [routed(model, { purpose: "discovery", ledger, guard })];
    const out = await runDiscovery({ memory, logger, ledger, conversationsDir: join(dir, "conv"), models }, { order: order(), world, view: VIEW, clock: noLimit, tools: ["ask_person", "payments_refund"] });

    // Who and what
    expect(asks[0]).toEqual({ person: "mara", question: "When do weekly boxes ship?" });
    expect(asks.every((a) => PEOPLE.some((p) => p.id === a.person))).toBe(true);
    expect(asks.every((a) => a.question.length <= MAX_QUESTION_CHARS)).toBe(true);
    expect(asks.some((a) => a.question.startsWith("How are substitutions"))).toBe(true);
    // The checklist's "exact names of the channels" question now covers it; a near-duplicate follow-up is skipped.
    expect(asks.some((a) => /channel/i.test(a.question))).toBe(true);
    expect(new Set(asks.map((a) => `${a.person}|${a.question}`)).size).toBe(asks.length);

    // The conversation file: one line per question, as asked.
    const conv = readFileSync(out.conversationPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(conv).toHaveLength(asks.length);
    expect(conv.map((c) => c.q)).toEqual(asks.map((_, i) => `Q${i + 1}`));
    const bg = conv.find((c) => c.answer.startsWith("At 09:00"))!;
    expect(bg.usable).toBe(false);
    expect(conv.find((c) => c.answer === "I don't know.")!.usable).toBe(false);

    // The mold: invented sources dropped → DEFAULT with a reason; required areas filled; job kept.
    const m = out.mold;
    expect(m.distilled).toBe(true);
    const appr = m.decisions.find((d) => d.decision.includes("$75"))!;
    expect(appr).toMatchObject({ default: true, sources: [] });
    expect(appr.reason).toMatch(/^No source found/);
    for (const a of REQUIRED_AREAS) expect(m.decisions.some((d) => d.area === a), a).toBe(true);
    expect(m.decisions.every((d) => d.reason.length > 0)).toBe(true);
    expect(m.decisions.map((d) => d.id)).toEqual(m.decisions.map((_, i) => `D${i + 1}`));
    expect(m.scheduled_jobs).toEqual([{ name: "packing_report", what: "File the week's packing report every Monday.", sources: ["Q2"] }]);
    expect(m.unanswered.map((u) => u.q)).toEqual(conv.filter((c) => !c.usable).map((c) => c.q));

    // Files and memory
    const md = readFileSync(out.moldPath, "utf8");
    expect(md).toContain("**DEFAULT**");
    expect(md).toContain("`schedule.packing_report`");
    expect(JSON.parse(readFileSync(out.moldJsonPath, "utf8")).decisions).toHaveLength(m.decisions.length);
    expect(memory.get<Mold>("mold", runKey("run-1", "prod-1"))!.decisions).toHaveLength(m.decisions.length);

    // Ledger: model calls under discovery's ref, and one stage line that sums them.
    const calls = ledger.read("prod-1", "model-calls");
    expect(calls.length).toBe(3); // plan, follow-up 1 (its question is a near-duplicate of the channels topic: nothing asked, so no round 2), mold
    expect(calls.every((c) => c.ref === "discovery:ord-1" && c.purpose === "discovery")).toBe(true);
    const [stage] = ledger.read("prod-1", "stages");
    expect(stage).toMatchObject({ id: out.stageId, stage: "discovery", harness: "harness", model: "fake-nemotron", tokens_in: 400, tokens_out: 80, outcome: "ok" });
    expect(typeof stage!.ms).toBe("number");
  });

  it("with no model: only checklist questions; the mold lists DEFAULTs for every required area and says it was not distilled", async () => {
    const { dir, memory, ledger, logger } = setup();
    const { world, asks } = fakeWorld(answers);
    const out = await runDiscovery({ memory, logger, ledger, conversationsDir: dir, models: [] }, { order: order(), world, view: VIEW, clock: noLimit });
    // Near-duplicates are skipped across ALL people now (the client sees one interview).
    const queued = 1 + topicQueue(PEOPLE.map((p) => ({ id: p.id, name: p.display_name, role: p.role, suggested: [] }))).length;
    expect(asks.length).toBeGreaterThan(5);
    expect(asks.length).toBeLessThanOrEqual(queued);
    expect(out.mold.distilled).toBe(false);
    expect(out.mold.decisions.every((d) => d.default)).toBe(true);
    expect(out.mold.decisions.map((d) => d.area)).toEqual(REQUIRED_AREAS);
    expect(readFileSync(out.moldPath, "utf8")).toContain("Not distilled");
    expect(ledger.read("prod-1", "stages")[0]).toMatchObject({ model: "none", tokens_in: 0, cost_usd: 0 });
  });

  it("stops at the question cap, and asks nothing when too little time is left; both are logged", async () => {
    const { dir, memory, ledger, logger, events } = setup();
    const a = fakeWorld(answers);
    const capped = await runDiscovery({ memory, logger, ledger, conversationsDir: dir, models: [], maxQuestions: 5 }, { order: order(), world: a.world, view: VIEW, clock: noLimit });
    expect(a.asks).toHaveLength(5);
    expect(capped.stoppedEarly).toMatch(/cap of 5/);
    expect(ledger.read("prod-1", "stages")[0]!.outcome).toBe("stopped_early");

    const b = fakeWorld(answers);
    const late = await runDiscovery({ memory, logger, ledger, conversationsDir: dir, models: [] }, { order: order({ order_id: "ord-2" }), world: b.world, view: VIEW, clock: { leftMs: () => 60_000 } });
    expect(b.asks).toHaveLength(0);
    expect(late.stoppedEarly).toMatch(/left before world.expires_at/);
    expect(events.filter((e) => e.event === "discovery_stopped_early")).toHaveLength(2);
  });

  it("no people in view: nobody is asked and every area is a DEFAULT; a practice run's files go to conversations/practice", async () => {
    const { dir, memory, ledger, logger } = setup();
    const { world, asks } = fakeWorld(answers);
    const out = await runDiscovery({ memory, logger, ledger, conversationsDir: dir, models: [] }, { order: order({ product_id: "check-9", order_id: "check-order" }), world, view: { brief: "b" }, clock: noLimit });
    expect(asks).toHaveLength(0);
    expect(out.mold.decisions.every((d) => d.default)).toBe(true);
    expect(out.moldPath).toContain(join(dir, "practice"));
    expect(existsSync(out.moldPath)).toBe(true);
  });
});

describe("checkMold", () => {
  it("keeps real sources, drops invented ones, marks defaults with reasons, adds missing areas, numbers ids", () => {
    const valid = validSources(["Q1", "Q2"], ["returns"]);
    const r = checkMold(
      {
        summary: "x",
        decisions: [
          { area: "money", decision: "Cap at what was paid.", reason: "Dev, Q1.", sources: ["Q1", "Q7"] },
          { area: "replies", decision: "Sign 'Pantry Support'.", reason: "", sources: ["policy:returns"] },
          { area: "weird", decision: "Something else.", reason: "", sources: [], default: true },
        ],
      },
      valid,
    );
    expect(r.dropped_sources).toEqual(["Q7"]);
    expect(r.decisions[0]).toMatchObject({ id: "D1", area: "money", sources: ["Q1"], default: false });
    expect(r.decisions[1]).toMatchObject({ sources: ["policy:returns"], default: false });
    expect(r.decisions[2]).toMatchObject({ area: "other", default: true, reason: "Nobody said; chosen as the safe option." });
    expect(r.decisions.filter((d) => d.area === "money")).toHaveLength(1); // not duplicated by a default
    for (const a of REQUIRED_AREAS) expect(r.decisions.some((d) => d.area === a)).toBe(true);
  });
});
