/**
 * Discovery (spec, Modules 4; ticket 07): before mark_build_complete, ask rosa, tomas, ivy and
 * sam the fixed questions with `ask_person`, save every question and answer, and write the mold's
 * decisions with each unanswered point marked DEFAULT.
 *
 * - Questions go out one at a time, in the script's order (src/discovery-questions.ts).
 * - Budget: brief "Up to 60 questions per order". DEFAULT: we stop at 39, well under it.
 * - Time: DEFAULT: no new question with less than 120 s left before world.expires_at, so there is
 *   still time for the policy pages and mark_build_complete.
 * - `view`'s suggested_questions are logged. DEFAULT: they are also asked, after our own list,
 *   while under the budget (spec: "may be asked if under budget").
 * - Only the people `view` lists are asked, by their ids; never a fixed list. Each planned question
 *   names the Halden Trail person whose topic it is (rosa: customer operations, tomas: finance,
 *   ivy: support, sam: IT). If that id is not in view, the question goes to the person whose role
 *   covers the topic (a specific role first, then an owner or founder, who covers everything);
 *   if nobody covers it, it is skipped and the point keeps the DEFAULT. The same question is asked
 *   of one person only once. Questions name nobody, so they read right for whoever gets them.
 * - Files (conversations/, kept for Final 3's `conversations/`; practice runs go to
 *   conversations/practice/, git-ignored, see isPracticeRun):
 *     <order_id>.jsonl     one line per question: person, question, answer, times, outcome
 *     <order_id>-mold.md   the decisions: each point with its default, the answers, and a status:
 *                          "DEFAULT" (nobody gave a usable answer) or "answered" (to review, ticket 11)
 *   An answer is not yet read for whether it confirms or changes the default: ticket 11 does that.
 *   Until then every default stays in force.
 */
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Discover } from "./build-job.js";
import { DISCOVERY_POINTS, DISCOVERY_QUESTIONS, type DiscoveryPoint, type DiscoveryQuestion } from "./discovery-questions.js";
import type { Logger } from "./log.js";
import type { Memory } from "./memory.js";
import { runKey } from "./run-scope.js";

/** Brief: "Up to 60 questions per order." DEFAULT: our own cap, under 40 (user, after run 1). */
export const MAX_QUESTIONS = 39;
/** DEFAULT: no new question with less than this left before world.expires_at. */
export const QUESTION_RESERVE_MS = 120_000;
/** ask_person: "question (up to 500 characters)". */
export const MAX_QUESTION_CHARS = 500;
/** DEFAULT: one ask_person may take up to 60 s (people are simulated and can be slow). */
export const ASK_BUDGET_MS = 60_000;

/**
 * answered: usable and about the question. not_about_question: a reply, but not about what was
 * asked (kept as raw text; the point keeps its DEFAULT). no_answer: empty or "don't know". error: the call failed.
 */
export type QaOutcome = "answered" | "not_about_question" | "no_answer" | "error";

export interface QaRecord {
  n: number;
  order_id: string;
  person: string;
  point: string;
  source: "script" | "suggested";
  question: string;
  answer: string | null;
  outcome: QaOutcome;
  error?: string;
  asked_at: string;
  answered_at: string;
  ms: number;
}

export interface PointResult extends DiscoveryPoint {
  status: "answered" | "DEFAULT";
  answers: Array<{ person: string; answer: string }>;
  /** Replies that were not about the question: recorded, not used. */
  not_about: Array<{ person: string; answer: string }>;
}

export interface DiscoveryResult {
  order_id: string;
  asked: number;
  stopped_early: string | null;
  points: PointResult[];
}

/**
 * Is this a usable answer? DEFAULT heuristic: not empty, and not a plain "don't know" or a
 * pointer to someone else.
 */
export function isUsableAnswer(answer: string | null | undefined): answer is string {
  if (!answer) return false;
  const a = answer.trim();
  if (a.length < 3) return false;
  return !/^(i (really )?(don'?t|do not) know|not sure|no idea|i can'?t say|no comment|you('d| would)? (have|need) to ask|ask (rosa|tom[aá]s|ivy|sam))\b/i.test(a);
}

/** A clear yes or no at the start of an answer. */
const YES_NO = /^\W*(yes|yeah|yep|no|nope|correct|right|exactly|not|never|always|sure|of course|absolutely|definitely)\b/i;
/** A number, amount, percentage or limit, after taking out clock times such as "At 09:00:". */
const NUMBER = /\$\s*\d|\d+(\.\d+)?\s*%|\b\d+(\.\d+)?\b|\b(one|two|three|four|five|six|seven|eight|nine|ten|twice|once)\b/i;
const CLOCK_TIME = /\b\d{1,2}:\d{2}\b/g;

/** A scheduled background line, not an answer (Halden run 1: "At 09:00: Return requests went up …"). */
const BACKGROUND = /^\W*at \d{1,2}:\d{2}\b/i;
/** An answer that restates one of the policy's rules (Halden run 1: "R5 Shipping. When the return …"). */
const RULE_RESTATED = /^\W*R(\d{1,2})\b\s+[A-Z]/;

/**
 * Is a usable answer about the question? Deterministic, no model (tightened after Halden run 1,
 * where D1 got a background line and D2 an unrelated rule, and both counted):
 * - a question that takes any answer (anyAnswer, or no key words: view's suggested ones) → yes;
 * - a scheduled background line ("At 09:00: …") → no;
 * - a restated rule ("R5 Shipping. …") → only if that rule is one the question lists in `rules`;
 * - otherwise it names one of the topic's key words, or the question wants a number and the
 *   answer has one, or the question is a yes/no one and the answer starts with a clear yes or no.
 */
export function isAboutQuestion(answer: string, q: { expects?: "yes_no" | "number" | "open"; keywords?: string[]; rules?: string[]; anyAnswer?: boolean }): boolean {
  if (q.anyAnswer || !q.keywords || q.keywords.length === 0) return true;
  if (BACKGROUND.test(answer)) return false;
  const a = answer.toLowerCase();
  const onTopic = q.keywords.some((k) => a.includes(k.toLowerCase()));
  // A rule stated back counts when it is one of the question's rules or it is on the question's
  // topic (its keywords); an unrelated rule (R5 for "which deduction first?") does not.
  const rule = RULE_RESTATED.exec(answer);
  if (rule) return (q.rules ?? []).includes(`R${rule[1]}`) || onTopic;
  if (onTopic) return true;
  if (q.expects === "number" && NUMBER.test(answer.replace(CLOCK_TIME, ""))) return true;
  if (q.expects === "yes_no" && YES_NO.test(answer)) return true;
  return false;
}

/** ask_person's answer, wherever it is in the result (the shape is not documented). */
export function answerText(result: Record<string, unknown>): string | null {
  for (const k of ["answer", "reply", "text", "response", "content", "message"]) {
    if (typeof result[k] === "string") return result[k] as string;
  }
  if (typeof result.value === "string") return result.value;
  return null;
}

export interface Person {
  id: string;
  name: string;
  role: string;
  suggested: string[];
}

/**
 * view's people: [{id, display_name, role, suggested_questions}] (guide). The real view (already
 * unwrapped from {ok, data}) has them under `personas`, e.g.
 * {"id":"sam","display_name":"Sam · Shop owner","role":"shop-owner","suggested_questions":[]}.
 */
export function peopleFrom(view: Record<string, unknown>): Person[] | undefined {
  const list = view.people ?? view.personas;
  if (!Array.isArray(list)) return undefined;
  return list
    .filter((p): p is Record<string, unknown> => typeof p === "object" && p !== null)
    .map((p) => ({
      id: String(p.id ?? p.persona_id ?? ""),
      name: String(p.display_name ?? p.name ?? ""),
      role: String(p.role ?? ""),
      suggested: Array.isArray(p.suggested_questions) ? p.suggested_questions.filter((q): q is string => typeof q === "string") : [],
    }))
    .filter((p) => p.id);
}

/** The topic each planned Halden Trail person covers, as words to find in a role or name. */
const TOPIC_ROLES: Record<string, RegExp> = {
  rosa: /operations|\bops\b|head of|manager|director|success/i,
  tomas: /financ|account|billing|payment|money|\bcfo\b|controller/i,
  ivy: /support|customer service|service desk|help ?desk|agent|returns/i,
  sam: /\bit\b|tech|system|engineer|developer|infra|platform/i,
};
/** Someone who covers every topic when no specific role does. */
const COVERS_ALL = /owner|founder|\bceo\b|proprietor|general manager/i;

/**
 * Who to ask a question planned for `planned`: that id if view lists it, else the person whose
 * role covers the topic, else an owner or founder, else nobody (the point keeps the DEFAULT).
 */
export function personFor(planned: string, people: Person[]): Person | undefined {
  const exact = people.find((p) => p.id === planned);
  if (exact) return exact;
  const topic = TOPIC_ROLES[planned];
  const text = (p: Person) => `${p.role} ${p.name}`;
  return (topic && people.find((p) => topic.test(text(p)))) || people.find((p) => COVERS_ALL.test(text(p)));
}


export function renderMold(
  order: { order_id: string; client_name: string; request_text: string },
  result: DiscoveryResult,
  view: Record<string, unknown>,
): string {
  const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ");
  const lines = [
    `# Mold decisions: ${order.client_name} (order ${order.order_id})`,
    "",
    `Request: "${cell(order.request_text)}"`,
    "",
    `Questions asked: ${result.asked}${result.stopped_early ? ` (stopped early: ${result.stopped_early})` : ""}.`,
    "Status **DEFAULT** means nobody gave a usable answer, so our own default stands and is marked as one.",
    "Status *answered* means the answers below must still be read against the default (ticket 11); until then the default is in force.",
    "",
    "Replies that were not about the question are listed as such and do not change the default.",
    "",
    "| Point | Topic | Our default | Status | Answers |",
    "|---|---|---|---|---|",
  ];
  for (const p of result.points) {
    const answers =
      [
        ...p.answers.map((a) => `${a.person}: "${cell(a.answer)}"`),
        ...p.not_about.map((a) => `${a.person} (not about the question): "${cell(a.answer)}"`),
      ].join("<br>") || "—";
    lines.push(`| ${p.id} | ${cell(p.topic)} | ${cell(p.default)} | ${p.status === "DEFAULT" ? "**DEFAULT**" : "*answered*"} | ${answers} |`);
  }
  const people = peopleFrom(view);
  if (people) lines.push("", `People in view: ${people.map((p) => p.id).join(", ")}.`);
  return lines.join("\n") + "\n";
}

/** Practice runs' conversations go here, inside the conversations folder (git-ignored). */
export const PRACTICE_SUBDIR = "practice";

/**
 * A practice run, not a real product: the factory-contract-check scenario (its view's scenario id)
 * or a product id like `check-*`. Its Q&A goes to conversations/practice/, which git ignores; a
 * real product's (Halden Trail, Friday's client) stays in conversations/ and is committed for
 * Final 3.
 */
export function isPracticeRun(order: { order_id: string; product_id?: string }, view: Record<string, unknown>): boolean {
  const scenario = view.scenario as { id?: unknown } | undefined;
  if (scenario?.id === "factory-contract-check") return true;
  return [order.order_id, order.product_id].some((id) => typeof id === "string" && id.startsWith("check-"));
}

export interface DiscoveryOptions {
  memory: Memory;
  logger: Logger;
  conversationsDir: string;
  questions?: DiscoveryQuestion[];
  points?: DiscoveryPoint[];
  maxQuestions?: number;
  askSuggested?: boolean;
}

export function createDiscovery(opts: DiscoveryOptions): Discover {
  const { memory, logger } = opts;
  const script = opts.questions ?? DISCOVERY_QUESTIONS;
  const points = opts.points ?? DISCOVERY_POINTS;
  const max = Math.min(opts.maxQuestions ?? MAX_QUESTIONS, 60);

  return async ({ order, world, view, clock }) => {
    const ids = { order_id: order.order_id };
    const dir = isPracticeRun(order, view) ? join(opts.conversationsDir, PRACTICE_SUBDIR) : opts.conversationsDir;
    mkdirSync(dir, { recursive: true });
    // One pair of files per run: <order_id>-<run_id> (check runs reuse order ids).
    const safe = (v: string) => v.replace(/[^A-Za-z0-9_.-]/g, "_");
    const safeId = order.run_id ? `${safe(order.order_id)}-${safe(order.run_id)}` : safe(order.order_id);
    const logFile = join(dir, `${safeId}.jsonl`);
    const moldFile = join(dir, `${safeId}-mold.md`);

    const people = peopleFrom(view);
    const suggested = (people ?? []).flatMap((p) => p.suggested.map((q) => ({ person: p.id, question: q })));
    logger.event("discovery_people", { ...ids, people: people?.map((p) => p.id) ?? null, suggested_questions: suggested });

    const queue: Array<{ point: string; person: string; question: string; source: QaRecord["source"]; expects?: DiscoveryQuestion["expects"]; keywords?: string[]; rules?: string[]; anyAnswer?: boolean }> = [];
    if (!people || people.length === 0) {
      // Nobody to ask: every point keeps its DEFAULT. Never guess ids.
      logger.event("discovery_no_people", { ...ids, note: "view lists no people; every point keeps its DEFAULT" });
    } else {
      const asked = new Set<string>();
      for (const q of script) {
        const to = personFor(q.person, people);
        if (!to) {
          logger.event("discovery_person_missing", { ...ids, person: q.person, point: q.point, note: "nobody covers this topic; DEFAULT kept" });
          continue;
        }
        const once = `${to.id}\u0000${q.question.trim().toLowerCase()}`;
        if (asked.has(once)) continue;
        asked.add(once);
        if (to.id !== q.person) logger.event("discovery_rerouted", { ...ids, point: q.point, planned: q.person, to: to.id, role: to.role });
        // Run 2: `rules` and `anyAnswer` were left out here, so every on-topic rule statement was "not about".
        queue.push({ point: q.point, person: to.id, question: q.question, source: "script", expects: q.expects, keywords: q.keywords, ...(q.rules ? { rules: q.rules } : {}), ...(q.anyAnswer ? { anyAnswer: true } : {}) });
      }
    }
    if (opts.askSuggested ?? true) {
      const planned = new Set(queue.map((q) => q.question.trim().toLowerCase()));
      for (const s of suggested) {
        if (!planned.has(s.question.trim().toLowerCase())) queue.push({ point: "suggested", person: s.person, question: s.question, source: "suggested" });
      }
    }

    const records: QaRecord[] = [];
    let stoppedEarly: string | null = null;
    for (const q of queue) {
      if (records.length >= max) {
        stoppedEarly = `question budget of ${max} reached`;
        break;
      }
      const left = clock.leftMs();
      if (left !== undefined && left < QUESTION_RESERVE_MS) {
        stoppedEarly = `less than ${QUESTION_RESERVE_MS / 1000} s left before world.expires_at`;
        break;
      }
      const question = q.question.slice(0, MAX_QUESTION_CHARS);
      const askedAt = new Date();
      let answer: string | null = null;
      let outcome: QaOutcome;
      let error: string | undefined;
      try {
        const r = await world.call("ask_person", { persona_id: q.person, question }, { budgetMs: ASK_BUDGET_MS });
        answer = answerText(r);
        outcome = !isUsableAnswer(answer) ? "no_answer" : isAboutQuestion(answer, q) ? "answered" : "not_about_question";
      } catch (err) {
        outcome = "error";
        error = String(err).slice(0, 300);
      }
      const rec: QaRecord = {
        n: records.length + 1,
        order_id: order.order_id,
        person: q.person,
        point: q.point,
        source: q.source,
        question,
        answer,
        outcome,
        ...(error ? { error } : {}),
        asked_at: askedAt.toISOString(),
        answered_at: new Date().toISOString(),
        ms: Date.now() - askedAt.getTime(),
      };
      records.push(rec);
      appendFileSync(logFile, JSON.stringify(rec) + "\n"); // saved as we go: a crash keeps what was asked
      logger.event("discovery_qa", { ...ids, n: rec.n, person: rec.person, point: rec.point, outcome });
    }
    if (stoppedEarly) logger.event("discovery_stopped_early", { ...ids, reason: stoppedEarly });

    const result: DiscoveryResult = {
      order_id: order.order_id,
      asked: records.length,
      stopped_early: stoppedEarly,
      points: points.map((p) => {
        const of = (outcome: QaOutcome) =>
          records.filter((r) => r.point === p.id && r.outcome === outcome).map((r) => ({ person: r.person, answer: r.answer as string }));
        const answers = of("answered");
        return { ...p, status: answers.length > 0 ? "answered" : "DEFAULT", answers, not_about: of("not_about_question") };
      }),
    };
    memory.put("discovery", runKey(order.run_id, order.order_id), { result, records });
    writeFileSync(moldFile, renderMold(order, result, view));
    logger.event("discovery_done", {
      ...ids,
      asked: result.asked,
      answered_points: result.points.filter((p) => p.status === "answered").map((p) => p.id),
      default_points: result.points.filter((p) => p.status === "DEFAULT").map((p) => p.id),
      conversation_log: logFile,
      mold: moldFile,
    });
  };
}
