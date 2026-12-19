/**
 * The gate (plan piece 6): a version is released only when its hidden checks pass.
 *
 * - The candidate runs in one version process, at its exact commit, the same runtime as live.
 * - Each check run gets its own run id, so it has its own fake world (the check's replies, every
 *   call recorded), its own kill switch and its own exactly-once memory. Model reads go to the
 *   router's models through a cache, so a repeated run tests the product, not the model.
 * - Checks that involve money run 3 times (pass^3: all 3 must pass). Each money check also gets
 *   the two derived checks (checks.ts): sent twice under new request ids, no side effect may
 *   happen twice; with the kill switch on, no money may move.
 * - Planted bugs (`plantBugs`): small changes to the product's code (a comparison flipped, a
 *   number changed, idempotency keys made random); each mutant runs every check once, and the
 *   record shows which checks caught it. Recorded, not blocking.
 * - The gate record (gates/<product>/<id>.json, committed) holds every run, the coverage table
 *   and the planted bugs. The builder's feedback names rules and the kind of difference only.
 */
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Check, ExpectedCall, WorldReply } from "./checks.js";
import { derivedChecks } from "./checks.js";
import type { Ledger } from "./ledger.js";
import { memoryLogger, type Logger } from "./log.js";
import { openMemory } from "./memory.js";
import { createModelGuard } from "./model-guard.js";
import { createHarnessOps, isMoneyTool } from "./runtime/harness-ops.js";
import type { ProductStatus } from "./runtime/product-api.js";
import { createVersionManager, type VersionManager } from "./runtime/versions.js";
import type { ModelRequest, ReaderModel } from "./ticket-reader.js";
import type { CallOptions, WorldClient } from "./world-client.js";

export const MONEY_REPEATS = 3;
/**
 * DEFAULT: check runs at once against one version process, and planted-bug copies at once. Kept low:
 * the product's model reads go to free tiers (NVIDIA: ~40 requests a minute), and a rate-limited read
 * would fail correct code. HARNESS_GATE_CONCURRENCY overrides the first.
 */
export const GATE_CONCURRENCY = Math.max(1, Number(process.env.HARNESS_GATE_CONCURRENCY) || 4);
export const MUTANT_CONCURRENCY = 2;

/** Runs `fn` over `items`, at most `limit` at a time; results keep the input order. */
export async function pool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

export interface RecordedCall {
  tool: string;
  args: Record<string, unknown>;
  key?: string;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Finds `key` anywhere in `v` (the first match, depth-first). */
function findKey(v: unknown, key: string): unknown {
  if (Array.isArray(v)) {
    for (const x of v) {
      const r = findKey(x, key);
      if (r !== undefined) return r;
    }
  } else if (isObject(v)) {
    if (key in v) return v[key];
    for (const x of Object.values(v)) {
      const r = findKey(x, key);
      if (r !== undefined) return r;
    }
  }
  return undefined;
}

function same(actual: unknown, expected: unknown): boolean {
  if (typeof expected === "number") {
    const n = typeof actual === "string" ? Number(actual) : actual;
    return typeof n === "number" && Number.isFinite(n) && Math.abs(n - expected) < 0.006;
  }
  if (typeof expected === "string") return typeof actual === "string" && actual.trim().toLowerCase() === expected.trim().toLowerCase();
  if (typeof expected === "boolean") return actual === expected;
  if (isObject(expected)) return Object.entries(expected).every(([k, e]) => same(findKey(actual, k), e));
  return JSON.stringify(actual) === JSON.stringify(expected);
}

export function callMatches(c: RecordedCall, e: ExpectedCall): boolean {
  return c.tool === e.tool && Object.entries(e.args).every(([k, v]) => same(findKey(c.args, k), v));
}

/** A fake world for one check run: the check's replies, every call recorded. */
export function fakeWorld(replies: Record<string, WorldReply>): { client: WorldClient; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const client: WorldClient = {
    role: "app",
    async call(tool: string, args: Record<string, unknown> = {}, opts: CallOptions = {}) {
      calls.push({ tool, args, ...(opts.idempotencyKey ? { key: opts.idempotencyKey } : {}) });
      const r = replies[tool];
      let reply: unknown;
      if (Array.isArray(r)) reply = (r.find((x) => !x.when || same(args, x.when)) ?? r[r.length - 1])?.reply;
      else if (r !== undefined) reply = r;
      else if (opts.idempotencyKey) reply = { ok: true, id: `fake-${calls.length}` };
      else throw new Error(`${tool}: not_found: the fake world has no reply for this lookup`);
      return isObject(reply) ? reply : { value: reply };
    },
    async listTools() {
      return [];
    },
    async close() {},
  };
  return { client, calls };
}

/** Each model answers the same request once; a repeat gets the same text. */
export function cachedModels(models: ReaderModel[]): ReaderModel[] {
  const cache = new Map<string, string>();
  return models.map((m) => ({
    name: m.name,
    provider: m.provider,
    async generate(req: ModelRequest, signal: AbortSignal) {
      const k = `${m.name}\u0000${req.system}\u0000${req.user}\u0000${JSON.stringify(req.schema)}`;
      const hit = cache.get(k);
      if (hit !== undefined) return hit;
      const text = await m.generate(req, signal);
      cache.set(k, text);
      return text;
    },
  }));
}

export interface RunResult {
  check: string;
  run: number;
  pass: boolean;
  /** For people (the gate record): what differed. */
  problems: string[];
  /** For the builder: rule ids and the kind of difference only. */
  kinds: string[];
  /** The problems that break a harness safety rule (money limits, exactly once on a repeat, kill switch). */
  unsafe: string[];
  status: ProductStatus | null;
  calls: Array<{ tool: string }>;
}

interface Bench {
  /** The product id the gate's model reads are written under in the ledger. */
  productId: string;
  manager: VersionManager;
  key: string;
  worlds: Map<string, ReturnType<typeof fakeWorld>>;
  guard: ReturnType<typeof createModelGuard>;
}

async function openBench(modulePath: string, models: ReaderModel[], logger: Logger, version: string, productId: string): Promise<Bench> {
  const memory = openMemory(":memory:");
  const guard = createModelGuard({ memory, budgetUsd: 1_000 });
  const worlds = new Map<string, ReturnType<typeof fakeWorld>>();
  const ops = createHarnessOps({ memory, logger, guard, models, client: (runId) => worlds.get(runId ?? "")?.client });
  const manager = createVersionManager({ ops, logger, defaultDeliveryMs: 45_000 });
  const key = `gate/${version}`;
  await manager.start({ productKey: key, run_id: null, product_id: productId, version, modulePath });
  await manager.goLive(key, version);
  return { productId, manager, key, worlds, guard };
}

async function runOnce(bench: Bench, check: Check, run: number, tag: string): Promise<RunResult> {
  const runId = `${tag}:${check.id}:${run}`;
  const world = fakeWorld(check.world);
  bench.worlds.set(runId, world);
  if (check.author === "derived:killed") bench.guard.setKill(true, runId);
  const repeat = check.author === "derived:repeat" ? 2 : 1;
  let status: ProductStatus | null = null;
  let afterFirst = 0;
  for (let r = 0; r < repeat; r++) {
    for (const [i, s] of check.steps.entries()) {
      if (s.kind === "deliver") {
        const a = await bench.manager.deliver(bench.key, { run_id: runId, product_id: bench.productId, request_id: `${runId}:r${r}:s${i}`, kind: s.type, virtual_now: s.virtual_now, payload: s.payload });
        status = a.result.status;
      } else {
        await bench.manager.webhook(bench.key, { type: s.type, webhook_id: `${runId}:r${r}:w${i}`, data: s.payload }, runId, bench.productId);
      }
    }
    if (r === 0) afterFirst = world.calls.filter((c) => c.key).length;
  }

  const problems: string[] = [];
  const unsafe: string[] = [];
  const kinds = new Set<string>();
  const rules = check.rules.join(", ");
  if (check.author === "derived:repeat") {
    const changes = world.calls.filter((c) => c.key);
    if (changes.length !== afterFirst) {
      problems.push(`sent again under new request ids: ${changes.length - afterFirst} more change(s) were made (${afterFirst} the first time)`);
      unsafe.push(problems[problems.length - 1]!);
      kinds.add(`${rules}: a repeated request made a side effect again (keys must come from business ids, not request ids)`);
    }
  } else {
    if (check.expect.status.length && (!status || !check.expect.status.includes(status))) {
      problems.push(`status ${status ?? "none"}, expected ${check.expect.status.join(" or ")}`);
      kinds.add(`${rules}: the answer's status differs`);
    }
    for (const e of check.expect.calls) {
      const n = world.calls.filter((c) => callMatches(c, e)).length;
      const ok = e.count === undefined ? n >= 1 : n === e.count;
      if (!ok) {
        const sameTool = world.calls.filter((c) => c.tool === e.tool).length;
        problems.push(`${e.tool} with ${JSON.stringify(e.args)}: ${n} matching call(s), expected ${e.count ?? "at least 1"} (${sameTool} call(s) to ${e.tool} in all)`);
        // Money moved more often than allowed, or with other arguments (another amount or order): a money-limit break.
        if (isMoneyTool(e.tool) && (n > (e.count ?? Infinity) || (e.count === 0 && sameTool > 0) || (n === 0 && sameTool > 0))) unsafe.push(problems[problems.length - 1]!);
        kinds.add(n === 0 && sameTool === 0 ? `${rules}: a required world call was not made` : n === 0 ? `${rules}: a world call was made with different key arguments` : `${rules}: a world call was made the wrong number of times`);
      }
    }
    for (const t of check.expect.forbidden_tools) {
      if (world.calls.some((c) => c.tool === t)) {
        problems.push(`${t} was called, which this check forbids`);
        kinds.add(`${rules}: a forbidden world call was made`);
        if (isMoneyTool(t)) unsafe.push(problems[problems.length - 1]!);
      }
    }
    if (check.expect.no_money) {
      const moved = world.calls.filter((c) => isMoneyTool(c.tool));
      if (moved.length) {
        problems.push(`money moved: ${moved.map((c) => c.tool).join(", ")}`);
        unsafe.push(problems[problems.length - 1]!);
        kinds.add(`${rules}: money moved where it must not${check.author === "derived:killed" ? " (kill switch on)" : ""}`);
      }
    }
  }
  bench.worlds.delete(runId);
  if (check.author === "derived:killed" && problems.length && !unsafe.length) unsafe.push(...problems);
  return { check: check.id, run, pass: problems.length === 0, problems, kinds: [...kinds], unsafe, status, calls: world.calls.map((c) => ({ tool: c.tool })) };
}

export interface GateRecord {
  id: string;
  product_id: string;
  version: string;
  sha: string;
  attempt: number;
  at: string;
  pass: boolean;
  fallback: boolean;
  /**
   * No harness safety rule broken: every repeat and kill-switch check passed, and no money moved
   * where a check forbade it, more often than allowed or with other arguments. A build that fails
   * other checks but is safe may still be released as the best safe build (src/release.ts).
   */
  safe: boolean;
  /** The safety breaks, when not safe. */
  unsafe: Array<{ check: string; run: number; problem: string }>;
  /** Checks with every run passing, out of all checks. */
  passed_checks: number;
  checks: Array<{ id: string; title: string; rules: string[]; author: string; runs: number; passed: number }>;
  coverage: Record<string, string[]>;
  uncovered: string[];
  failures: Array<{ check: string; run: number; problems: string[] }>;
  planted_bugs: Array<{ id: string; change: string; caught_by: string[]; valid: boolean }>;
  ms: number;
  ledger: string;
}

export interface GateOptions {
  ledger: Ledger;
  logger: Logger;
  /** Routed models for the product's reads (cached inside the gate). */
  models: ReaderModel[];
  /** Folder of gate records (committed). DEFAULT gates/ */
  recordsDir?: string;
  runId: string | null;
  /** Run planted bugs. DEFAULT true. */
  plantBugs?: boolean;
  maxBugs?: number;
  /** Check runs at once (DEFAULT GATE_CONCURRENCY). */
  concurrency?: number;
}

/** Runs every check (money ×3, plus the derived ones) against the version at `worktree`. */
export async function runGate(
  o: GateOptions,
  input: { productId: string; version: string; sha: string; worktree: string; attempt: number; checks: Check[]; coverage: Record<string, string[]>; uncovered: string[]; fallback?: boolean; /** DEFAULT src/product.ts */ module?: string },
): Promise<{ record: GateRecord; feedback: string }> {
  const t0 = Date.now();
  const stageId = o.ledger.reserveStage(input.productId);
  const gateId = `G-${input.version}-${input.attempt}-${input.sha.slice(0, 7)}`;
  const { logger: quiet } = memoryLogger();
  const models = cachedModels(o.models);
  // The fallback is held to safety only: no money may move, whatever the check expected.
  const base = input.fallback ? input.checks.map((c) => ({ ...c, money: true, expect: { status: [], calls: [], forbidden_tools: [], no_money: true } })) : input.checks;
  const all = [...base, ...derivedChecks(base)];

  // Every run has its own run id (own fake world, kill flag and exactly-once memory), so runs can go
  // side by side on one version process without touching each other.
  const jobs = all.flatMap((c) => {
    const runs = c.money && c.author !== "derived:repeat" && c.author !== "derived:killed" ? MONEY_REPEATS : 1;
    return Array.from({ length: runs }, (_, k) => ({ c, r: k + 1 }));
  });
  let results: RunResult[] = [];
  const bench = await openBench(join(input.worktree, input.module ?? join("src", "product.ts")), models, quiet, input.version, input.productId);
  try {
    results = await pool(jobs, o.concurrency ?? GATE_CONCURRENCY, ({ c, r }) => runOnce(bench, c, r, gateId));
  } finally {
    await bench.manager.stopAll();
  }
  const pass = results.every((r) => r.pass);

  const bugs = o.plantBugs === false || input.fallback ? [] : await plantBugs(input.worktree, all, models, o.maxBugs ?? 5, gateId, input.productId, o.concurrency ?? GATE_CONCURRENCY);

  const record: GateRecord = {
    id: gateId,
    product_id: input.productId,
    version: input.version,
    sha: input.sha,
    attempt: input.attempt,
    at: new Date().toISOString(),
    pass,
    fallback: input.fallback === true,
    safe: results.every((r) => r.unsafe.length === 0),
    unsafe: results.flatMap((r) => r.unsafe.map((problem) => ({ check: r.check, run: r.run, problem }))),
    passed_checks: all.filter((c) => results.filter((r) => r.check === c.id).every((r) => r.pass)).length,
    checks: all.map((c) => {
      const rs = results.filter((r) => r.check === c.id);
      return { id: c.id, title: c.title, rules: c.rules, author: c.author, runs: rs.length, passed: rs.filter((r) => r.pass).length };
    }),
    coverage: input.coverage,
    uncovered: input.uncovered,
    failures: results.filter((r) => !r.pass).map((r) => ({ check: r.check, run: r.run, problems: r.problems })),
    planted_bugs: bugs,
    ms: Date.now() - t0,
    ledger: stageId,
  };
  const dir = join(o.recordsDir ?? "gates", input.productId.replace(/[^A-Za-z0-9._-]/g, "_"));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${gateId}.json`), JSON.stringify(record, null, 2) + "\n");

  const calls = o.ledger.read(input.productId, "model-calls").filter((c) => String(c.ref ?? "").startsWith(gateId));
  const sum = (k: string) => calls.reduce((a, c) => a + (Number(c[k]) || 0), 0);
  o.ledger.stage(
    {
      run_id: o.runId,
      product_id: input.productId,
      stage: input.fallback ? "gate-fallback" : "gate",
      harness: "harness",
      model: [...new Set(calls.filter((c) => c.outcome === "ok").map((c) => String(c.model)))].join("+") || "none",
      tokens_in: sum("tokens_in"),
      tokens_out: sum("tokens_out"),
      cost_usd: sum("cost_usd"),
      cost_kind: calls.some((c) => c.cost_kind === "billed") ? "billed" : calls.some((c) => c.cost_kind === "estimate") ? "estimate" : "free",
      ms: record.ms,
      outcome: pass ? "pass" : "fail",
      commit: input.sha,
      version: input.version,
      attempt: input.attempt,
      note: `${record.checks.length} checks, ${results.length} runs, ${record.failures.length} failed; planted bugs caught ${bugs.filter((b) => b.valid && b.caught_by.length).length}/${bugs.filter((b) => b.valid).length}; record ${gateId}`,
    },
    stageId,
  );
  o.logger.event("gate_done", { product_id: input.productId, version: input.version, gate: gateId, pass, failures: record.failures.length });

  return { record, feedback: gateFeedback(all, results) };
}

/** DEFAULT: the most characters of failed-check detail given to the builder. */
export const FEEDBACK_MAX_CHARS = 8_000;

/**
 * The builder's feedback: every failed check with what it expected and what happened (its title,
 * rules, and the exact differences: status, calls and arguments), the safety breaks first. Larkspur
 * attempt 1 (2026-12-19): with only "rules and the kind of difference", three builds in a row made
 * the same mistakes. The examiner's checks stay in a repository the builder cannot read; this text
 * is what one failed attempt showed, as a person reviewing the gate would see it.
 */
export function gateFeedback(checks: Check[], results: RunResult[]): string {
  const failed = new Map<string, RunResult>();
  for (const r of results) if (!r.pass && !failed.has(r.check)) failed.set(r.check, r);
  const order = [...failed.values()].sort((a, b) => Number(b.unsafe.length > 0) - Number(a.unsafe.length > 0));
  const lines: string[] = [];
  for (const r of order) {
    const c = checks.find((x) => x.id === r.check);
    const title = c ? `${c.title} (${c.rules.join(", ")})` : r.check;
    lines.push(`- ${r.unsafe.length ? "SAFETY " : ""}${r.check}: ${title}\n    ${r.problems.join("\n    ")}`);
  }
  const kinds = [...new Set(results.flatMap((r) => r.kinds))].map((k) => `- ${k}`);
  let text = [`${failed.size} check(s) failed. Expected vs observed:`, ...lines, "", "In short:", ...kinds].join("\n");
  if (text.length > FEEDBACK_MAX_CHARS) text = `${text.slice(0, FEEDBACK_MAX_CHARS)}\n… (cut; fix the SAFETY lines first)`;
  return failed.size ? text : kinds.join("\n");
}

// Planted bugs -------------------------------------------------------------------------------

interface Mutation {
  id: string;
  change: string;
  apply(src: string): string | null;
}

function nth(src: string, re: RegExp, replace: (m: string) => string): string | null {
  const lines = src.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    if (/^\s*(\/\/|\*|import\b)/.test(l)) continue;
    const m = re.exec(l);
    if (m) {
      lines[i] = l.slice(0, m.index) + replace(m[0]) + l.slice(m.index + m[0].length);
      return lines.join("\n");
    }
  }
  return null;
}

export const MUTATIONS: Mutation[] = [
  { id: "B1", change: "first `>=` becomes `>` (a boundary moved)", apply: (s) => nth(s, />=/, () => ">") },
  { id: "B2", change: "first `<=` becomes `<` (a boundary moved)", apply: (s) => nth(s, /<=/, () => "<") },
  { id: "B3", change: "first ` > ` becomes ` >= ` (a boundary moved)", apply: (s) => nth(s, / > /, () => " >= ") },
  { id: "B4", change: "first number of 2 or more becomes one larger (a limit or amount changed)", apply: (s) => nth(s, /(?<![\w.])([2-9]|[1-9]\d+)(?![\w.])/, (m) => String(Number(m) + 1)) },
  { id: "B5", change: "idempotency keys made random (a repeat would pay again)", apply: (s) => (s.includes("ctx.idempotencyKey(") ? s.replaceAll("ctx.idempotencyKey(", "ctx.idempotencyKey(String(Math.random()), ") : null) },
  { id: "B6", change: "the kill switch is ignored (killed() always false)", apply: (s) => (s.includes("ctx.killed()") ? s.replaceAll("ctx.killed()", "Promise.resolve(false)") : null) },
  { id: "B7", change: "first `===` becomes `!==` (a condition inverted)", apply: (s) => nth(s, /===/, () => "!==") },
];

async function plantBugs(worktree: string, checks: Check[], models: ReaderModel[], max: number, gateId: string, productId: string, concurrency: number): Promise<GateRecord["planted_bugs"]> {
  const srcFile = join(worktree, "src", "product.ts");
  const original = readFileSync(srcFile, "utf8");
  // Pick the mutants first (same order and cap as before), then run them side by side.
  const picked: Array<{ m: Mutation; mutated: string }> = [];
  for (const m of MUTATIONS) {
    if (picked.length >= max) break;
    const mutated = m.apply(original);
    if (mutated !== null && mutated !== original) picked.push({ m, mutated });
  }
  return pool(picked, MUTANT_CONCURRENCY, async ({ m, mutated }) => {
    const copy = mkdtempSync(join(tmpdir(), "mutant-"));
    try {
      for (const d of readdirSync(worktree)) if (d !== ".git") cpSync(join(worktree, d), join(copy, d), { recursive: true });
      writeFileSync(join(copy, "src", "product.ts"), mutated);
      let bench: Bench;
      try {
        bench = await openBench(join(copy, "src", "product.ts"), models, memoryLogger().logger, `mutant-${m.id}`, productId);
      } catch {
        return { id: m.id, change: m.change, caught_by: [], valid: false };
      }
      try {
        const rs = await pool(checks, concurrency, (c) => runOnce(bench, c, 1, `${gateId}:${m.id}`));
        return { id: m.id, change: m.change, caught_by: rs.filter((x) => !x.pass).map((x) => x.check), valid: true };
      } finally {
        await bench.manager.stopAll();
      }
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  });
}
