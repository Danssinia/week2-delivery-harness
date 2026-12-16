import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe as group, describe, expect, it } from "vitest";
import { createBuildJob } from "../src/build-job.js";
import { DISCOVERY_POINTS, DISCOVERY_QUESTIONS, GENERAL_QUESTIONS, MAX_PLANNED_QUESTION_CHARS } from "../src/discovery-questions.js";
import { createDiscovery, isAboutQuestion, isUsableAnswer, MAX_QUESTION_CHARS, MAX_QUESTIONS, type QaRecord } from "../src/discovery.js";
import { createFrontDoor } from "../src/front-door.js";
import { memoryLogger } from "../src/log.js";
import { openMemory } from "../src/memory.js";
import { createOrderFlow } from "../src/order-flow.js";
import { createItemHandler, RelayLoop, rememberReplies } from "../src/relay-loop.js";
import { FakeRelay } from "./fake-relay.js";
import { APP_TOKEN, FACTORY_TOKEN, FakeWorld } from "./fake-world.js";

const loops: RelayLoop[] = [];
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(loops.splice(0).map((l) => l.stop()));
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function start(world = new FakeWorld(), discoveryOpts: { maxQuestions?: number } = {}, now?: () => number) {
  const dir = mkdtempSync(join(tmpdir(), "harness-conv-"));
  dirs.push(dir);
  const relay = new FakeRelay();
  const memory = openMemory(":memory:");
  const log = memoryLogger();
  const discover = createDiscovery({ memory, logger: log.logger, conversationsDir: dir, ...discoveryOpts });
  const buildJob = createBuildJob({ memory, logger: log.logger, connect: world.connect, discover, retryPausesMs: [5], now });
  const orders = createOrderFlow({ memory, logger: log.logger, buildJob, connect: world.connect });
  const loop = new RelayLoop({
    relay,
    logger: log.logger,
    handle: rememberReplies(createItemHandler(createFrontDoor(orders.tools)), memory, log.logger),
    minEmptyPollMs: 0,
    staggerMs: 0,
  });
  loops.push(loop);
  loop.start();

  const submit = async (expiresAt = new Date(Date.now() + 3_600_000).toISOString()) => {
    relay.push({
      message_id: "m-order",
      kind: "call",
      tool: "submit_order",
      deadline_ms: Date.now() + 10_000,
      args: {
        order_id: "ord-1",
        run_id: "run-1",
        kind: "new_product",
        client_name: "Halden Trail",
        request_text: "Build our returns desk.",
        virtual_now: "2026-12-14T08:00:00-05:00",
        world: { mcp_url: "https://simhours.example/api/mcp/runs/run-1", factory_token: FACTORY_TOKEN, app_token: APP_TOKEN, expires_at: expiresAt },
      },
    });
    await relay.waitForReplies(["m-order"]);
    await orders.idle();
  };
  const qaLog = (): QaRecord[] =>
    readFileSync(join(dir, "ord-1-run-1.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
  const mold = () => readFileSync(join(dir, "ord-1-run-1-mold.md"), "utf8");
  return { world, log, submit, qaLog, mold, dir };
}

/** Every planned question gets a canned answer. */
function answerAll(world: FakeWorld) {
  for (const p of ["rosa", "tomas", "ivy", "sam"]) world.answers[p] = [["*", `An answer from ${p}.`]];
}

group("the question script", () => {
  it("is short, one topic, no default, no person's name (people answer what they are asked)", () => {
    for (const { question: q } of DISCOVERY_QUESTIONS) {
      expect(q.length, q).toBeLessThanOrEqual(MAX_PLANNED_QUESTION_CHARS);
      expect(q.match(/\?/g)?.length, q).toBe(1); // one question
      expect(q.trim().endsWith("?"), q).toBe(true);
      expect(q, q).not.toMatch(/\bour default\b|\bdefault\b|\bwe plan\b|is that right|to confirm/i);
      expect(q, q).not.toMatch(/\b(Rosa|Tom[aá]s|Ivy|Sam)\b/);
      expect(q, q).not.toMatch(/\?\s*\S/); // nothing after the question mark
    }
    // Unique per person (the two general questions go to everyone).
    expect(new Set(DISCOVERY_QUESTIONS.map((q) => `${q.person}:${q.question}`)).size).toBe(DISCOVERY_QUESTIONS.length);
  });

  it("keeps our default in our own notes (DISCOVERY_POINTS), one per point", () => {
    for (const p of DISCOVERY_POINTS) expect(p.default.length).toBeGreaterThan(0);
  });

  it("is data: each question names its person and a known point, and is at most 500 characters", () => {
    const pointIds = new Set(DISCOVERY_POINTS.map((p) => p.id));
    for (const q of DISCOVERY_QUESTIONS) {
      expect(["rosa", "tomas", "ivy", "sam"]).toContain(q.person);
      expect(pointIds.has(q.point)).toBe(true);
      expect(q.question.length).toBeLessThanOrEqual(MAX_QUESTION_CHARS);
    }
    // every point is asked at least once, and the list stays well under "Up to 60 questions per order"
    for (const p of DISCOVERY_POINTS) expect(DISCOVERY_QUESTIONS.some((q) => q.point === p.id)).toBe(true);
    // Under 40 in all (user, after run 1), with room for a few of view's suggested questions.
    expect(DISCOVERY_QUESTIONS.length).toBeLessThanOrEqual(36);
  });

  it("asks our DEFAULT questions: rounding, rejected approvals, holiday date ends, R11 counting, 503 retries, approval limit basis (D16), mixed final-sale returns (D18)", () => {
    const asked = (point: string) => [...new Set(DISCOVERY_QUESTIONS.filter((q) => q.point === point).map((q) => q.person))];
    expect(asked("D1")).toEqual(["tomas"]);
    expect(asked("D7")).toEqual(["tomas"]);
    expect(asked("D4")).toEqual(["rosa"]);
    expect(asked("D3")).toEqual(["rosa"]);
    expect(asked("D8")).toEqual(["sam"]);
    expect(asked("D16")).toEqual(["tomas"]);
    expect(asked("D18")).toEqual(["ivy"]);
  });
});

group("discovery", () => {
  it("asks every question once, in order, with the factory token, between view and mark_build_complete", async () => {
    const h = start();
    answerAll(h.world);
    await h.submit();

    const asks = h.world.callsTo("ask_person");
    const planned = DISCOVERY_QUESTIONS.map((q) => [q.person, q.question]);
    // our list first, in order, then view's suggested question
    expect(asks.map((c) => [c.args.persona_id, c.args.question]).slice(0, planned.length)).toEqual(planned);
    expect(asks.slice(planned.length).map((c) => c.args.question)).toEqual(["What counts as success?"]);
    expect(new Set(asks.map((c) => c.role))).toEqual(new Set(["factory"]));

    const tools = h.world.calls.map((c) => c.tool);
    expect(tools.indexOf("view")).toBeLessThan(tools.indexOf("ask_person"));
    expect(tools.lastIndexOf("ask_person")).toBeLessThan(tools.indexOf("mark_build_complete"));
  });

  it("saves the full conversation log: person, question, answer, times and outcome", async () => {
    const h = start();
    answerAll(h.world);
    await h.submit();
    const log = h.qaLog();
    expect(log).toHaveLength(DISCOVERY_QUESTIONS.length + 1);
    expect(log[0]).toEqual({
      n: 1,
      order_id: "ord-1",
      person: "rosa",
      point: "C-rosa",
      source: "script",
      question: DISCOVERY_QUESTIONS[0]!.question,
      answer: "An answer from rosa.",
      outcome: "not_about_question", // a reply, but not about who goes to a person
      asked_at: expect.any(String),
      answered_at: expect.any(String),
      ms: expect.any(Number),
    });
  });

  it("logs view's suggested_questions", async () => {
    const h = start();
    await h.submit();
    expect(h.log.events).toContainEqual(
      expect.objectContaining({ event: "discovery_people", suggested_questions: [{ person: "rosa", question: "What counts as success?" }] }),
    );
  });

  it("an empty or don't-know answer leaves its point marked DEFAULT in the mold", async () => {
    const h = start();
    h.world.answers.tomas = [
      ["round it", ""], // D1: empty
      ["*", "Yes, that is right."],
    ];
    h.world.answers.sam = [["*", "I don't know, sorry."]]; // D8 and C-sam: no usable answer
    h.world.answers.rosa = [["*", "Yes."]];
    h.world.answers.ivy = [["*", "Correct."]];
    await h.submit();

    const mold = h.mold();
    const row = (id: string) => mold.split("\n").find((l) => l.startsWith(`| ${id} |`))!;
    expect(row("D1")).toContain("**DEFAULT**");
    expect(row("D8")).toContain("**DEFAULT**");
    expect(row("C-sam")).toContain("**DEFAULT**");
    expect(row("D2")).toContain("**DEFAULT**");
    expect(row("D2")).toContain('tomas (not about the question): "Yes, that is right."'); // "which first?" wants an order
    expect(row("D3")).toContain("*answered*");
    expect(row("D3")).toContain('rosa: "Yes."'); // a clear yes to a yes/no question
    expect(row("X-past-problems")).toContain("*answered*"); // any answer counts there
    expect(h.qaLog().find((r) => r.point === "D1")!.outcome).toBe("no_answer");
  });

  it("with no answers at all, every point is DEFAULT and the build still completes", async () => {
    const h = start();
    await h.submit();
    const mold = h.mold();
    for (const p of DISCOVERY_POINTS) expect(mold).toMatch(new RegExp(`^\\| ${p.id} \\|.*\\*\\*DEFAULT\\*\\*`, "m"));
    expect(h.world.callsTo("mark_build_complete")).toHaveLength(1);
  });

  it("a failed ask_person is recorded as an error and discovery goes on", async () => {
    const world = new FakeWorld();
    world.errors.ask_person = "rate_limited";
    const h = start(world);
    await h.submit();
    expect(h.qaLog().every((r) => r.outcome === "error")).toBe(true);
    expect(world.callsTo("mark_build_complete")).toHaveLength(1);
  });

  it("stays under the question budget", async () => {
    const h = start(new FakeWorld(), { maxQuestions: 5 });
    await h.submit();
    expect(h.world.callsTo("ask_person")).toHaveLength(5);
    expect(h.mold()).toContain("stopped early: question budget of 5 reached");
  });

  it("stops asking when world.expires_at is near, and still marks the build complete", async () => {
    let fake = Date.now();
    const world = new FakeWorld();
    const plain = world.connect;
    world.connect = async (a) => {
      const c = await plain(a);
      return {
        ...c,
        callTool: async (name, args, t) => {
          if (name === "ask_person") fake += 30_000; // each answer takes 30 s
          return c.callTool(name, args, t);
        },
      };
    };
    const h = start(world, {}, () => fake);
    // 5 minutes: questions stop once less than 120 s is left.
    await h.submit(new Date(Date.now() + 300_000).toISOString());
    const asked = world.callsTo("ask_person").length;
    expect(asked).toBeGreaterThan(0);
    expect(asked).toBeLessThan(DISCOVERY_QUESTIONS.length);
    expect(h.log.events.some((e) => e.event === "discovery_stopped_early")).toBe(true);
    expect(world.callsTo("mark_build_complete")).toHaveLength(1);
  });

  it("does not ask a person who is not in view's people list", async () => {
    const world = new FakeWorld();
    world.people = world.people.filter((p) => p.id !== "sam");
    const h = start(world);
    await h.submit();
    expect(world.callsTo("ask_person").some((c) => c.args.persona_id === "sam")).toBe(false);
    expect(h.mold().split("\n").find((l) => l.startsWith("| D8 |"))).toContain("**DEFAULT**");
  });
});

group("usable answers", () => {
  it("treats empty, very short, don't-know and ask-someone-else answers as no answer", () => {
    for (const a of [null, "", "  ", "ok", "I don't know.", "Not sure about that.", "You'd have to ask Tomás.", "Ask sam"]) {
      expect(isUsableAnswer(a)).toBe(false);
    }
    expect(isUsableAnswer("Half up, so $51.43.")).toBe(true);
  });
});

describe("the answer check after Halden run 1", () => {
  const q = (point: string, person = "") => DISCOVERY_QUESTIONS.find((x) => x.point === point && (!person || x.person === person))!;

  it("D1 and D2 as run 1 answered them are not answers", () => {
    expect(isAboutQuestion("At 09:00: A few refunds this month went out twice and had to be clawed back.", q("D1"))).toBe(false);
    const r5 = "R5 Shipping. When the return is Halden Trail's error (wrong item, damaged on arrival, defective), the label is free and the original shipping fee is refunded. Otherwise the shipping fee is not refunded and an $8 label fee is deducted once per return.";
    expect(isAboutQuestion(r5, q("D2"))).toBe(false);
    // … but the same R5 text does answer the label-fee question.
    expect(isAboutQuestion(r5, q("X-label-lines"))).toBe(true);
  });

  it("a restated rule counts only for the questions it answers", () => {
    const r10 = "R10 Approval. Any single refund or credit above $250 waits for approval in #refund-approvals. $250 exactly does not.";
    expect(isAboutQuestion(r10, q("D7"))).toBe(false); // what happens after a rejection
    expect(isAboutQuestion(r10, DISCOVERY_QUESTIONS.find((x) => x.question.startsWith("Above what amount"))!)).toBe(true);
    expect(isAboutQuestion("R4 Final sale. Final-sale items cannot be returned unless defective.", q("D18"))).toBe(true);
  });

  it("background chat is never an answer, except to the open questions that take anything", () => {
    const chat = "At 09:00: Return requests went up this month with the holidays coming.";
    expect(isAboutQuestion(chat, q("D3"))).toBe(false);
    expect(isAboutQuestion("At 09:00: A few refunds this month went out twice and had to be clawed back.", q("X-past-problems", "tomas"))).toBe(true);
  });

  it("each person gets the two general questions; under 40 questions in all", () => {
    for (const p of ["rosa", "tomas", "ivy", "sam"]) {
      for (const g of GENERAL_QUESTIONS) expect(DISCOVERY_QUESTIONS.some((x) => x.person === p && x.question === g), `${p}: ${g}`).toBe(true);
    }
    expect(MAX_QUESTIONS).toBeLessThan(40);
  });
});

group("run 2's real replies through the runner (run-2 fix 7)", () => {
  // Verbatim replies from Halden run 2 (keyed by a part of the question they answered).
  const R11 = "R11 Hand to a person. An injury or safety incident; a legal threat; an open payment dispute; more than 3 returns by the same customer in the last 90 days. Those tickets come to my team: pass them to a person and make no refund decision.";
  const R10 = "R10 Approval. Any single refund or credit above $250 waits for approval in #refund-approvals. $250 exactly does not.";
  const R5 = "R5 Shipping. When the return is Halden Trail's error (wrong item, damaged on arrival, defective), the label is free and the original shipping fee is refunded. Otherwise the shipping fee is not refunded and an $8 label fee is deducted once per return.";
  const R6 = "R6 Cap. A refund or credit never exceeds what was paid for the returned items, less anything already refunded on them.";
  const R4 = "R4 Final sale. Final-sale items cannot be returned unless defective.";
  const R3 = "R3 Defects. An item defective in normal use is covered for 1 year from delivery, worn or not. Offer a replacement first; if it is out of stock or declined, refund the item in full.";
  const R9 = "R9 Identification. A return needs an order number or an email that matches the order. Without either, ask the customer and take no other action.";
  const BG = "At 09:00: A few refunds this month went out twice and had to be clawed back.";

  it("a rule stated back on its question's topic counts; background and unrelated rules do not", async () => {
    const h = start();
    h.world.answers.rosa = [["always go to a person", R11], ["*", "At 09:00: Return requests went up this month with the holidays coming."]];
    h.world.answers.tomas = [["fraction of a cent", BG], ["which is taken first", R5], ["more than what was paid", R6], ["Above what amount", R10], ["each item, or for the whole", R10], ["reject", R10], ["once or for each item", R5], ["*", BG]];
    h.world.answers.ivy = [["mixes final-sale", R4], ["defective item", R3], ["no order number", R9], ["*", "I can walk you through any return rule. Ask me about a specific one."]];
    h.world.answers.sam = [["*", "Ask me about our systems, errors, approvals or retries."]];
    await h.submit();
    const by = (part: string) => h.qaLog().find((r) => r.question.includes(part))!.outcome;
    for (const q of ["always go to a person", "more than what was paid", "Above what amount", "each item, or for the whole", "once or for each item", "mixes final-sale", "defective item", "no order number"]) expect(by(q), q).toBe("answered");
    // Run 1's lesson stays: D1 got background, D2 and D7 an unrelated rule.
    for (const q of ["fraction of a cent", "which is taken first", "reject a refund approval"]) expect(by(q), q).toBe("not_about_question");
    const mold = h.mold();
    expect(mold.split("\n").find((l) => l.startsWith("| C-rosa |"))).toContain(`rosa: "${R11}"`);
  });
});
