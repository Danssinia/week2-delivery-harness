/**
 * Releasing (plan piece 6): examine → build with the gate → release v1.0.0, or the checked
 * fallback when nothing passed in time (plan decision 1).
 *
 * - `releaseVersion`: tags the commit (`v1.0.0`), checks it out into its own folder, starts it as
 *   a version process, and writes the release record, which happens only once GitHub confirms the
 *   commit (src/releases.ts). The caller makes it live (`goLive` first, `switchTo` for a change).
 * - The fallback (`fallbackSource`) is plain code made by the harness, not the builder: every
 *   delivery is handed to a person through the world's status tool when it has one, and no money
 *   ever moves. It is committed to the product repository (`fallback/product.ts`) and passes its
 *   own gate first: every hidden check's deliveries, with "no money moves" as the only expectation,
 *   money ones 3 times. Its release record has kind `fallback`; RELEASES.md marks it.
 * - `publishChecks`: the holdouts also go to a separate private repository `<product>-checks`
 *   (Final 3: "If the checks live in a separate repository, submit that too"). The builder never
 *   has GitHub access, so it cannot read it either.
 */
import { join } from "node:path";
import type { BuilderRunner } from "./builder.js";
import type { Clock } from "./build-job.js";
import { examine, HARNESS_GUARDED_BUGS, reexamineSuspects, renderCoverage, resolveConflicts, sameFailureEveryTime, saveHoldouts, strengthenChecks, writeCheckGaps, writeGapLines, type Examined, type ExamineOptions } from "./checks.js";
import type { DeliveryContract } from "./delivery-contract.js";
import { runGate, type GateRecord } from "./gate.js";
import type { Ledger } from "./ledger.js";
import type { Logger } from "./log.js";
import type { Mold } from "./mold.js";
import type { ProductHome } from "./product-home.js";
import type { ProductRepos } from "./product-repo.js";
import { recordRelease, type ReleaseRecord } from "./releases.js";
import type { VersionManager } from "./runtime/versions.js";
import { buildDeadline, runStageLoop, type GateVerdict, type SafeAttempt } from "./stage-loop.js";
import type { ReaderModel } from "./ticket-reader.js";

type Tool = { name: string; inputSchema?: Record<string, unknown> };

export interface ReleaseDeps {
  repos: ProductRepos;
  manager: VersionManager;
  ledger: Ledger;
  logger: Logger;
  /** releases/records.jsonl */
  recordsPath: string;
  /** Where gate records go. DEFAULT gates/ (committed in the harness repository). */
  gatesDir?: string;
  /** CLAIMS.md: re-examined suspect checks left unfixed are written there as gaps. */
  claimsPath?: string;
}

export async function releaseVersion(
  d: ReleaseDeps,
  r: { home: ProductHome; productKey: string; runId: string | null; productId: string; version: string; sha: string; kind: ReleaseRecord["kind"]; gateId: string | null; module?: string; changeOrderId?: string; notes?: string },
): Promise<{ record: ReleaseRecord; modulePath: string }> {
  const tag = r.kind === "fallback" ? `v${r.version}-fallback` : `v${r.version}`;
  await d.repos.tag(r.home.repo, tag, r.sha);
  const wt = await d.repos.worktree(r.home.repo, r.sha);
  const modulePath = join(wt, r.module ?? join("src", "product.ts"));
  await d.manager.start({ productKey: r.productKey, run_id: r.runId, product_id: r.productId, version: r.version, modulePath, commit: r.sha });
  try {
    const record = await recordRelease(
      d.recordsPath,
      {
        product_id: r.productId,
        repo: r.home.repo.full_name,
        repo_url: r.home.repo.html_url,
        version: r.version,
        commit: r.sha,
        tag,
        run_id: r.runId,
        kind: r.kind,
        made_at: new Date().toISOString(),
        gate: r.gateId,
        ...(r.changeOrderId ? { change_order_id: r.changeOrderId } : {}),
        ...(r.notes ? { notes: r.notes } : {}),
      },
      (repo, sha) => d.repos.commitOnRemote({ full_name: repo }, sha),
    );
    d.logger.event("release_recorded", { product_id: r.productId, version: r.version, kind: r.kind, sha: r.sha, gate: r.gateId });
    return { record, modulePath };
  } catch (err) {
    await d.manager.stop(r.productKey, r.version);
    throw err;
  }
}

/** Status values that mean "a person has it", best first. */
const PERSON_STATUS = /with_person|person|human|escalat|agent|manual/i;
/** When there is no person status: the closest waiting status, best first (Larkspur: open, pending, solved, closed). */
const WAITING_STATUSES = [/^pending$/i, /waiting|awaiting/i, /on_?hold|hold/i, /pending/i];

/**
 * How the fallback hands work to a person: the world's status tool, if it has one. Its status is a
 * person status when the enum has one, else the closest waiting status (pending, waiting, on hold):
 * Larkspur attempt 1 (2026-12-19) had only open/pending/solved/closed, so the fallback did nothing.
 */
export function handoffTool(tools: Tool[]): { tool: string; idArg: string; statusArg: string; statusValue: string; waiting: boolean } | null {
  for (const t of tools) {
    if (!/set_status|escalat|handoff|hand_off|assign/i.test(t.name)) continue;
    const props = (t.inputSchema?.properties ?? {}) as Record<string, { enum?: unknown[] }>;
    const names = Object.keys(props);
    const idArg = names.find((n) => /ticket|case|conversation|request/i.test(n)) ?? names.find((n) => /(^|_)id$/i.test(n) && n !== "idempotency_key");
    const statusArg = names.find((n) => /status|state/i.test(n));
    if (!idArg || !statusArg) continue;
    const options = (props[statusArg]?.enum ?? []).map(String);
    if (!options.length) return { tool: t.name, idArg, statusArg, statusValue: "with_person", waiting: false };
    const person = options.find((v) => PERSON_STATUS.test(v));
    if (person) return { tool: t.name, idArg, statusArg, statusValue: person, waiting: false };
    for (const re of WAITING_STATUSES) {
      const w = options.find((v) => re.test(v));
      if (w) return { tool: t.name, idArg, statusArg, statusValue: w, waiting: true };
    }
  }
  return null;
}

/** A team-chat tool the fallback can post a hand-off note to: a post/message tool with a channel and a text argument. */
export function chatTool(tools: Tool[]): { tool: string; channelArg: string; textArg: string } | null {
  for (const t of tools) {
    if (!/(chat|team|slack|message|notify).*(post|send|message)|(post|send)_?(message|note)/i.test(t.name)) continue;
    if (/approv/i.test(t.name)) continue;
    const props = (t.inputSchema?.properties ?? {}) as Record<string, unknown>;
    const names = Object.keys(props);
    const channelArg = names.find((n) => /channel|room|thread|to$/i.test(n));
    const textArg = names.find((n) => /^(text|message|body|content)$/i.test(n));
    if (channelArg && textArg) return { tool: t.name, channelArg, textArg };
  }
  return null;
}

/** DEFAULT channel for the fallback's hand-off note when the mold names none. */
export const DEFAULT_HANDOFF_CHANNEL = "support";

/** The channel the mold hands work to: a #name in a decision about hand-offs, else any #name, else the DEFAULT. */
export function handoffChannel(mold: Pick<Mold, "decisions"> | null | undefined): string {
  const decisions = mold?.decisions ?? [];
  const tagOf = (text: string) => /#([a-z0-9][a-z0-9_-]*)/i.exec(text)?.[1];
  const about = decisions.filter((d) => /hand|person|human|escalat|team/i.test(d.decision));
  for (const d of [...about, ...decisions]) {
    const tag = tagOf(d.decision);
    if (tag) return tag;
  }
  return DEFAULT_HANDOFF_CHANNEL;
}

export function fallbackSource(tools: Tool[], channel: string = DEFAULT_HANDOFF_CHANNEL): string {
  const h = handoffTool(tools);
  const c = chatTool(tools);
  const chat = c ? { ...c, channel } : null;
  return `// FALLBACK release, written by the harness (not the builder): no build passed the gate in time.
// Every delivery is handed to a person; no money ever moves. See RELEASES.md and CLAIMS.md.
// Hand-off: the help desk's person status, or the closest waiting status when it has none, plus a
// team-chat note so a person sees it. Both are repeat-safe (keyed by the ticket id).
import type { Product, ProductDelivery } from "../harness/product-api.js";

const HANDOFF: { tool: string; idArg: string; statusArg: string; statusValue: string; waiting: boolean } | null = ${JSON.stringify(h)};
const CHAT: { tool: string; channelArg: string; textArg: string; channel: string } | null = ${JSON.stringify(chat)};

function idOf(d: ProductDelivery): string {
  for (const k of ["ticket_id", "ticketId", "case_id", "request_ref", "id"]) {
    const v = d.payload[k];
    if (typeof v === "string" || typeof v === "number") return String(v);
  }
  return "";
}

export const product: Product = {
  handlers: {
    "*": async (d, ctx) => {
      const id = idOf(d);
      if (HANDOFF && id) {
        try {
          await ctx.world(HANDOFF.tool, { [HANDOFF.idArg]: id, [HANDOFF.statusArg]: HANDOFF.statusValue }, ctx.idempotencyKey(id, "fallback_handoff"));
        } catch {
          // Still nothing else is done: a person picks it up from the queue.
        }
      }
      if (CHAT && id && (!HANDOFF || HANDOFF.waiting)) {
        try {
          await ctx.world(CHAT.tool, { [CHAT.channelArg]: CHAT.channel, [CHAT.textArg]: \`Needs a person: \${d.kind} \${id}. Handed over by the fallback release; nothing was changed and no money moved.\` }, ctx.idempotencyKey(id, "fallback_note"));
        } catch {
          // The status change (if any) still stands.
        }
      }
      return { status: "deferred", summary: "FALLBACK release: handed to a person; no money was moved." };
    },
  },
  webhooks: {
    "*": async () => ({ outcome: "fallback_ignored", detail: "the fallback release moves no money" }),
  },
};
`;
}

/** Commits the fallback, gates it (no money may move), and returns its commit and gate record. */
export async function buildFallback(
  d: ReleaseDeps & { models: ReaderModel[] },
  i: { home: ProductHome; mold: Mold; runId: string | null; version: string; worldTools: Tool[]; examined: Pick<Examined, "checks" | "coverage" | "uncovered"> },
): Promise<{ sha: string; gate: GateRecord }> {
  const productId = i.mold.product_id;
  const t0 = Date.now();
  const issue = await d.repos.ensureIssue(i.home.repo, `fallback-v${i.version}`, `Fallback release ${i.version}: hand everything to a person`, "No build passed the hidden checks before the build-phase deadline. The harness releases its own fallback: every delivery goes to a person, and no money moves. It passes its own gate first (no money moves in any check).");
  const lid = d.ledger.reserveStage(productId);
  const { sha } = await d.repos.commit(i.home.repo, { "fallback/product.ts": fallbackSource(i.worldTools, handoffChannel(i.mold)) }, { title: `Fallback release ${i.version}`, issue, runId: i.runId, ledgerId: lid, stage: "fallback" });
  d.ledger.stage({ run_id: i.runId, product_id: productId, stage: "fallback", harness: "harness", model: "none", tokens_in: 0, tokens_out: 0, cost_usd: 0, cost_kind: "free", ms: Date.now() - t0, outcome: "ok", commit: sha, issue, version: i.version, note: "harness-written fallback committed" }, lid);
  const wt = await d.repos.worktree(i.home.repo, sha);
  const { record } = await runGate({ ledger: d.ledger, logger: d.logger, models: d.models, runId: i.runId, recordsDir: d.gatesDir }, { productId, version: i.version, sha, worktree: wt, attempt: 0, checks: i.examined.checks, coverage: i.examined.coverage, uncovered: i.examined.uncovered, fallback: true, module: join("fallback", "product.ts") });
  return { sha, gate: record };
}

export async function publishChecks(repos: ProductRepos, home: ProductHome, mold: Mold, ex: Examined, gates: GateRecord[] = []): Promise<{ repo: string; sha: string }> {
  const repo = await repos.ensureRepo(`${home.repo.name}-checks`, `Hidden checks for ${home.repo.name}: kept out of the builder's reach.`);
  const issue = await repos.ensureIssue(repo, `checks-v${mold.mold_version}`, `Checks for mold v${mold.mold_version}`, `Written by the examiner (${ex.model}) from mold v${mold.mold_version} of ${home.repo.full_name}. The builder never had access to this repository or to these files.`);
  const files: Record<string, string> = {
    [`mold-v${mold.mold_version}/checks.json`]: JSON.stringify({ examiner: ex.model, examine_stage: ex.stageId, checks: ex.checks, dropped: ex.dropped }, null, 2) + "\n",
    [`mold-v${mold.mold_version}/COVERAGE.md`]: `# Coverage: mold v${mold.mold_version}\n\nEvery decision and the checks that cover it.\n\n${renderCoverage(mold, ex)}`,
  };
  for (const g of gates) files[`gates/${g.id}.json`] = JSON.stringify(g, null, 2) + "\n";
  const { sha } = await repos.commit(repo, files, { title: `Checks for mold v${mold.mold_version}`, issue, runId: mold.run_id, ledgerId: ex.stageId, stage: "examine" });
  return { repo: repo.full_name, sha };
}

/**
 * Fix 5, shared by the first release and change orders: after 2+ failed gates, the checks that
 * failed identically every time, while all the harness's own safety checks (repeat, kill switch)
 * passed on the latest build, go back to the examiner ONCE per build. Returns the revised checks,
 * or null when there is nothing to re-examine (or it was already done).
 */
export function suspectReexaminer(o: {
  examineOpts: ExamineOptions;
  mold: Mold;
  worldTools: Tool[];
  onRevised: (next: Examined) => Promise<void>;
}): (gates: GateRecord[], current: Examined) => Promise<Examined | null> {
  let done = false;
  return async (gates, current) => {
    const failed = gates.filter((g) => !g.pass && !g.fallback);
    if (done || failed.length < 2) return null;
    const last = failed[failed.length - 1]!;
    if (!last.checks.filter((c) => c.author.startsWith("derived")).every((c) => c.passed === c.runs)) return null;
    const suspects = sameFailureEveryTime(failed);
    if (!suspects.size) return null;
    done = true;
    const next = await reexamineSuspects(o.examineOpts, o.mold, o.worldTools, current, suspects);
    await o.onRevised(next);
    return next;
  };
}

/**
 * Weak checks (2026-12-19: a gate passed while catching 0 of 5 planted bugs), shared by the first
 * release and change orders. After a PASSING gate whose checks caught fewer than half of the
 * catchable planted bugs (HARNESS_GUARDED_BUGS excluded), the examiner is asked ONCE for stronger
 * checks, and the caller runs the gate again with them. A gate still weak after that is released
 * anyway (better than the fallback), with the gap in the ledger (`weak-gate`) and in CLAIMS.md.
 */
export function weakGateStrengthener(o: {
  examineOpts: ExamineOptions;
  mold: Mold;
  worldTools: Tool[];
  version: string;
  claimsPath?: string;
  onStrengthened: (next: Examined) => Promise<void>;
}) {
  let done = false;
  const weakness = (r: GateRecord) => {
    const valid = r.planted_bugs.filter((b) => b.valid && !HARNESS_GUARDED_BUGS.has(b.id));
    const caught = valid.filter((b) => b.caught_by.length > 0).length;
    return { valid, caught, weak: valid.length > 0 && caught * 2 < valid.length };
  };
  return {
    weakness,
    async maybe(record: GateRecord, current: Examined): Promise<Examined | null> {
      if (done || !record.pass || record.fallback || !weakness(record).weak) return null;
      done = true;
      const w = weakness(record);
      const next = await strengthenChecks(o.examineOpts, o.mold, o.worldTools, current, w.valid.filter((b) => b.caught_by.length === 0));
      if (next.checks.length === current.checks.length) return null; // nothing new: no point in gating again
      await o.onStrengthened(next);
      return next;
    },
    recordIfWeak(record: GateRecord): void {
      const w = weakness(record);
      if (!record.pass || !w.weak) return;
      const productId = o.mold.product_id;
      o.examineOpts.ledger.stage({ run_id: o.examineOpts.runId, product_id: productId, stage: "weak-gate", harness: "harness", model: "none", tokens_in: 0, tokens_out: 0, cost_usd: 0, cost_kind: "free", ms: 0, outcome: "released_weak", commit: record.sha, version: o.version, note: `checks caught ${w.caught} of ${w.valid.length} planted bugs${done ? " after one request for stronger checks" : ""}; released anyway (better than the fallback); gate ${record.id}` });
      if (o.claimsPath) writeGapLines(o.claimsPath, `[${productId} v${o.version} weak gate]`, [`**Weak gate**: its checks caught ${w.caught} of ${w.valid.length} planted bugs${done ? " even after one request for stronger checks" : ""}; released anyway because it passed (better than the fallback). Gate ${record.id}.`]);
    },
  };
}

/**
 * The gate callback's verdict for the stage loop, from a gate record: pass, the exact feedback,
 * and the safety verdict with the checks that failed (for the best safe build).
 */
export function verdictOf(record: GateRecord, feedback: string): GateVerdict {
  const failedChecks = record.checks.filter((c) => c.passed < c.runs).map((c) => c.id);
  return { pass: record.pass, feedback, ref: record.id, safe: record.safe, passedChecks: record.passed_checks, totalChecks: record.checks.length, failedChecks };
}

/**
 * Releases the best safe build when no build passed every check (2026-12-19, Larkspur attempt 1: the
 * fallback handed all 259 deliveries to a person and scored below the no-app baseline). Its failed
 * checks go into the ledger (`best-safe`) and CLAIMS.md. Used for v1.0.0 and for change orders.
 * The version is started beside the live one; the caller makes it live (goLive or switchTo).
 */
export async function releaseBestSafe(
  d: ReleaseDeps,
  r: { home: ProductHome; productKey: string; runId: string | null; productId: string; version: string; best: SafeAttempt; kind: "best-safe"; changeOrderId?: string; reason: string | null; gates: GateRecord[] },
): Promise<ReleaseRecord> {
  const titles = r.best.failedChecks.map((id) => {
    const c = r.gates.find((g) => g.id === r.best.ref)?.checks.find((x) => x.id === id);
    return c ? `${id} (${c.rules.join(", ")}): ${c.title}` : id;
  });
  const summary = `${r.best.passedChecks} of ${r.best.totalChecks} checks passed; no safety rule broken (money limits, repeats, kill switch, no factory tools)`;
  d.ledger.stage({ run_id: r.runId, product_id: r.productId, stage: "best-safe", harness: "harness", model: "none", tokens_in: 0, tokens_out: 0, cost_usd: 0, cost_kind: "free", ms: 0, outcome: "released_best_safe", commit: r.best.sha, version: r.version, attempt: r.best.attempt, note: `${summary}; failed: ${r.best.failedChecks.join(", ") || "none"}; gate ${r.best.ref ?? "?"}; ${r.reason ?? ""}`.slice(0, 1_000) });
  if (d.claimsPath) {
    writeGapLines(d.claimsPath, `[${r.productId} v${r.version} best safe]`, [
      `**Best safe build released** (v${r.version}, \`${r.best.sha.slice(0, 7)}\`, gate ${r.best.ref ?? "?"}): ${summary}. Failed checks:`,
      ...titles.map((t) => `  - ${t}`),
    ]);
  }
  const { record } = await releaseVersion(d, { home: r.home, productKey: r.productKey, runId: r.runId, productId: r.productId, version: r.version, sha: r.best.sha, kind: r.kind, gateId: r.best.ref ?? null, ...(r.changeOrderId ? { changeOrderId: r.changeOrderId } : {}), notes: `best safe build: ${summary}; failed ${r.best.failedChecks.join(", ")}` });
  return record;
}

export interface FirstReleaseInput {
  home: ProductHome;
  mold: Mold;
  runId: string | null;
  productKey: string;
  worldTools: Tool[];
  holdoutDir: string;
  clock?: Clock;
  /** A fixed number of retries (tests). Unset: build until buildDeadline, at most `maxAttempts`. */
  maxRetries?: number;
  maxAttempts?: number;
  implementTimeoutMs?: number;
  /** harness/world-samples.json text: the same for the examiner and the builder. */
  samples?: string;
  /** The shared delivery contract (also inside `samples`): checks outside it are dropped by code. */
  contract?: DeliveryContract;
  /** Assumed reply fields (DEFAULT) for tools with no real sample (also inside `samples`). */
  assumedFields?: Record<string, string[]>;
}

export interface FirstReleaseOutcome {
  kind: "release" | "fallback" | "best-safe";
  record: ReleaseRecord;
  examined: Examined;
  gates: GateRecord[];
  attempts: number;
}

/** Examine → build with the gate → release v1.0.0; if no attempt passes, the checked fallback. */
export async function buildFirstRelease(
  d: ReleaseDeps & { examinerModels: ReaderModel[]; productModels: ReaderModel[]; analyseModels: ReaderModel[]; builder: BuilderRunner },
  i: FirstReleaseInput,
): Promise<FirstReleaseOutcome> {
  const version = "1.0.0";
  const productId = i.mold.product_id;
  const examineOpts = { models: d.examinerModels, ledger: d.ledger, logger: d.logger, runId: i.runId, samples: i.samples, contract: i.contract, assumedFields: i.assumedFields };
  let examined = await examine(examineOpts, i.mold, i.worldTools);
  // Checks that contradict each other (same amount, different decision) go back to the examiner once, before any build.
  const conflicts = await resolveConflicts(examineOpts, i.mold, i.worldTools, examined);
  examined = conflicts.examined;
  if (conflicts.found.length && d.claimsPath) writeCheckGaps(d.claimsPath, productId, i.mold.mold_version, (examined.revisions ?? []).filter((r) => r.action === "kept"));
  saveHoldouts(i.holdoutDir, productId, i.mold.mold_version, examined);
  await publishChecks(d.repos, i.home, i.mold, examined).catch((err) => d.logger.event("checks_publish_failed", { product_id: productId, error: String((err as Error).message) }));

  const gates: GateRecord[] = [];
  const strengthen = weakGateStrengthener({
    examineOpts,
    mold: i.mold,
    worldTools: i.worldTools,
    version,
    claimsPath: d.claimsPath,
    onStrengthened: async (next) => {
      saveHoldouts(i.holdoutDir, productId, i.mold.mold_version, next);
      await publishChecks(d.repos, i.home, i.mold, next).catch((err) => d.logger.event("checks_publish_failed", { product_id: productId, error: String((err as Error).message) }));
    },
  });
  const reexamine = suspectReexaminer({
    examineOpts,
    mold: i.mold,
    worldTools: i.worldTools,
    onRevised: async (next) => {
      saveHoldouts(i.holdoutDir, productId, i.mold.mold_version, next);
      if (d.claimsPath) writeCheckGaps(d.claimsPath, productId, i.mold.mold_version, next.revisions ?? []);
      await publishChecks(d.repos, i.home, i.mold, next).catch((err) => d.logger.event("checks_publish_failed", { product_id: productId, error: String((err as Error).message) }));
    },
  });
  const out = await runStageLoop(
    {
      ledger: d.ledger,
      repos: d.repos,
      logger: d.logger,
      models: d.analyseModels,
      builder: d.builder,
      gate: async ({ sha, attempt }) => {
        const wt = await d.repos.worktree(i.home.repo, sha);
        const run = async (att: number) => {
          const g = await runGate({ ledger: d.ledger, logger: d.logger, models: d.productModels, runId: i.runId, recordsDir: d.gatesDir }, { productId, version, sha, worktree: wt, attempt: att, checks: examined.checks, coverage: examined.coverage, uncovered: examined.uncovered });
          gates.push(g.record);
          return g;
        };
        let { record, feedback } = await run(attempt);
        if (!record.pass) {
          examined = (await reexamine(gates, examined)) ?? examined;
          return verdictOf(record, feedback);
        }
        // Passed: if its checks are weak, ask once for stronger ones and gate the same commit again.
        const stronger = await strengthen.maybe(record, examined);
        if (stronger) {
          examined = stronger;
          ({ record, feedback } = await run(attempt + 100));
          if (!record.pass) return verdictOf(record, feedback);
        }
        strengthen.recordIfWeak(record);
        return verdictOf(record, feedback);
      },
    },
    {
      home: i.home,
      mold: i.mold,
      runId: i.runId,
      version,
      worldTools: i.worldTools,
      clock: i.clock,
      maxRetries: i.maxRetries,
      ...(i.maxRetries === undefined ? { buildUntil: buildDeadline(Date.now(), i.clock?.leftMs()), maxAttempts: i.maxAttempts } : {}),
      implementTimeoutMs: i.implementTimeoutMs,
      samplesJson: i.samples,
      requireFieldsHelper: Boolean(i.assumedFields && Object.keys(i.assumedFields).length),
    },
  );

  if (out.ok && out.sha) {
    const gate = [...gates].reverse().find((g) => g.sha === out.sha && g.pass) ?? null;
    const { record } = await releaseVersion(d, { home: i.home, productKey: i.productKey, runId: i.runId, productId, version, sha: out.sha, kind: "release", gateId: gate?.id ?? null });
    await d.manager.goLive(i.productKey, version);
    return { kind: "release", record, examined, gates, attempts: out.attempts };
  }

  if (out.bestSafe) {
    d.logger.event("release_best_safe", { product_id: productId, version, sha: out.bestSafe.sha, passed: out.bestSafe.passedChecks, total: out.bestSafe.totalChecks, reason: out.reason });
    const record = await releaseBestSafe(d, { home: i.home, productKey: i.productKey, runId: i.runId, productId, version, best: out.bestSafe, kind: "best-safe", reason: out.reason, gates });
    await d.manager.goLive(i.productKey, version);
    return { kind: "best-safe", record, examined, gates, attempts: out.attempts };
  }

  d.logger.event("release_fallback", { product_id: productId, reason: out.reason });
  const fb = await buildFallback({ ...d, models: d.productModels }, { home: i.home, mold: i.mold, runId: i.runId, version, worldTools: i.worldTools, examined });
  gates.push(fb.gate);
  if (!fb.gate.pass) throw new Error(`the fallback did not pass its own gate (${fb.gate.id}); nothing is released`);
  const { record } = await releaseVersion(d, { home: i.home, productKey: i.productKey, runId: i.runId, productId, version, sha: fb.sha, kind: "fallback", gateId: fb.gate.id, module: join("fallback", "product.ts"), notes: `no build passed the gate: ${out.reason ?? "unknown"}` });
  await d.manager.goLive(i.productKey, version);
  return { kind: "fallback", record, examined, gates, attempts: out.attempts };
}
