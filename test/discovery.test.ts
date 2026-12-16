import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe as group, expect, it } from "vitest";
import { createBuildJob } from "../src/build-job.js";
import { DISCOVERY_POINTS, DISCOVERY_QUESTIONS, MAX_PLANNED_QUESTION_CHARS } from "../src/discovery-questions.js";
import { createDiscovery, isUsableAnswer, MAX_QUESTION_CHARS, type QaRecord } from "../src/discovery.js";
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
    expect(new Set(DISCOVERY_QUESTIONS.map((q) => q.question)).size).toBe(DISCOVERY_QUESTIONS.length);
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
    expect(DISCOVERY_QUESTIONS.length).toBeLessThanOrEqual(30);
  });

  it("asks our DEFAULT questions: rounding, rejected approvals (Tomás and Rosa), holiday date ends, R11 counting, 503 retries, approval limit basis (D16), mixed final-sale returns (D18)", () => {
    const asked = (point: string) => [...new Set(DISCOVERY_QUESTIONS.filter((q) => q.point === point).map((q) => q.person))];
    expect(asked("D1")).toEqual(["tomas"]);
    expect(asked("D7").sort()).toEqual(["rosa", "tomas"]);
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
      person: "tomas",
      point: "D1",
      source: "script",
      question: DISCOVERY_QUESTIONS[0]!.question,
      answer: "An answer from tomas.",
      outcome: "not_about_question", // a reply, but not about rounding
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
    expect(row("D2")).toContain("*answered*");
    expect(row("D2")).toContain('ivy: "Correct."'); // a clear yes to a yes/no question
    expect(row("D2")).toContain('tomas (not about the question): "Yes, that is right."'); // "which first?" wants an order
    expect(row("D7")).toContain("*answered*");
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
