/**
 * The order job for Friday (plan piece 8): what runs in the background after `submit_order`.
 *
 * New product:
 *   view + tools/list → policy pages and practice samples (harness/world-samples.json) → generic
 *   discovery (src/generic-discovery.ts) → mold v1 → product repository by the App
 *   (src/product-home.ts) → examine, stage loop (Claude Code, Sonnet), gate
 *   (src/release.ts buildFirstRelease) → v1.0.0 live, or the checked fallback → mark_build_complete
 *   with the repository and the commit (the fallback is marked complete too, with a note).
 * Change order:
 *   the product's saved context → src/change-pipeline.ts (fast path or full build → gate →
 *   v1.1.0 beside v1.0.0 → switch → report_change_live). The Wednesday settings switch is gone
 *   from this path.
 *
 * Timing: discovery, build (implement/evaluate) and gate each write their own ledger lines; this job
 * adds `samples` and a `build-phase` line with the total time from the order to
 * mark_build_complete and the time `world.expires_at` allowed. The brief states no number for the
 * build-phase limit ("this phase has a real-time limit and the run expires past it"); expires_at is
 * the only figure we get, so it is the deadline everything checks.
 *
 * Only the factory token is used here; the live app reaches the services through the harness
 * ops with the app token (src/runtime/harness-ops.ts).
 */
import type { BuilderRunner } from "./builder.js";
import { expiryClock, OutOfTime } from "./build-job.js";
import { BUILD_MARKED, reportChangeLive } from "./change-order.js";
import { runChangeOrder } from "./change-pipeline.js";
import { loadHoldouts } from "./checks.js";
import { isPracticeRun } from "./discovery.js";
import { runDiscovery } from "./generic-discovery.js";
import type { Ledger } from "./ledger.js";
import type { Logger } from "./log.js";
import type { Memory } from "./memory.js";
import type { Mold } from "./mold.js";
import type { BuildJob, OrderRecord, WorldAccess } from "./order-flow.js";
import { setUpProductHome, type ProductHome } from "./product-home.js";
import type { ProductRepos } from "./product-repo.js";
import { buildFirstRelease } from "./release.js";
import { runKey } from "./run-scope.js";
import type { VersionManager } from "./runtime/versions.js";
import type { ReaderModel } from "./ticket-reader.js";
import { createWorldClient, isTryAgain, TRY_AGAIN_PAUSES_MS, WorldError, type WorldConnection } from "./world-client.js";
import { assumeReplyFields, bound, collectWorldSamples, probeReadOnly, refreshNoData, samplesFile } from "./world-samples.js";
import { join } from "node:path";
import { rememberWorldTools } from "./world-tools.js";
import { retryRead } from "./setup-retry.js";
import { moldChannels, type ChannelBook } from "./runtime/harness-ops.js";
import { briefText, contractFrom, type DeliveryContract } from "./delivery-contract.js";

/** What a change order needs from the first build, kept per run and product. */
export interface ProductContext {
  home: ProductHome;
  mold: Mold;
  holdoutPath: string;
  liveVersion: string;
  productKey: string;
  worldTools: Array<{ name: string; inputSchema?: Record<string, unknown> }>;
  samples: string;
  contract?: DeliveryContract;
  assumedFields?: Record<string, string[]>;
}

export interface FactoryJobOptions {
  /** Channel names a team-chat post may go to; discovery adds the mold's. */
  channels?: ChannelBook;
  memory: Memory;
  logger: Logger;
  ledger: Ledger;
  connect: (access: WorldAccess) => Promise<WorldConnection>;
  repos: ProductRepos;
  manager: VersionManager;
  builder: BuilderRunner;
  models: { discovery: ReaderModel[]; examiner: ReaderModel[]; analyse: ReaderModel[]; product: ReaderModel[]; change: ReaderModel[] };
  conversationsDir: string;
  holdoutDir: string;
  recordsPath: string;
  gatesDir?: string;
  /** CLAIMS.md: suspect checks left unfixed are written there as gaps. */
  claimsPath?: string;
  retryPausesMs?: number[];
  /** Change orders that arrive before the first build is done wait this long for it. DEFAULT 30 min. */
  changeWaitMs?: number;
  implementTimeoutMs?: number;
  /** How often a change build checks whether the run has ended. DEFAULT 30 s. */
  runEndPollMs?: number;
  /** Pauses between "try again" retries of mark_build_complete (tests: short). */
  tryAgainPausesMs?: number[];
  /** Overrides for the setup retries (tests: no real pauses). */
  setupRetry?: { retries?: number; pausesMs?: number[]; attemptTimeoutMs?: number; sleep?: (ms: number) => Promise<void> };
  now?: () => number;
}

const CONTEXT = "factory_product";
/** World answers that mean the run is over. */
const RUN_OVER = /run_ended|run_closed|phase_closed|expired|the run has ended/i;

export function createFactoryJob(o: FactoryJobOptions): BuildJob {
  const { memory, logger, ledger } = o;
  const now = o.now ?? Date.now;

  async function newProduct(order: OrderRecord, factory: WorldAccess, setState: Parameters<BuildJob>[0]["setState"]) {
    const ids = { order_id: order.order_id, run_id: order.run_id };
    const productId = order.product_id;
    const productKey = runKey(order.run_id, productId);
    const world = createWorldClient({ access: factory, connect: o.connect, logger, context: ids, retryPausesMs: o.retryPausesMs, now, onRetry: (r) => void ledger.retry({ run_id: order.run_id, product_id: productId, kind: "world_call", what: r.tool, attempt: r.attempt, wait_ms: r.wait_ms, error: r.error, outcome: "retrying" }) });
    const expiry = expiryClock(order, now, logger, order.order_id);
    const t0 = Date.parse(order.received_at) || now();
    // The build phase's own limit, when view states it (`run.phase.real_limit_s`): the earlier of it and expires_at.
    let phaseLimitMs: number | undefined;
    const clock = {
      leftMs: () => {
        const a = expiry.leftMs();
        const b = phaseLimitMs !== undefined ? t0 + phaseLimitMs - now() : undefined;
        return a === undefined ? b : b === undefined ? a : Math.min(a, b);
      },
    };
    // Read-only setup steps: retried up to 3 times on a timeout, each time on a fresh session.
    const read = <T>(what: string, fn: () => Promise<T>) => retryRead(what, fn, { ledger, logger, runId: order.run_id, productId, reset: () => world.close(), ...o.setupRetry });
    try {
      setState("discovering", { stage: "view" });
      const view = await read("view", () => world.call("view"));
      logger.event("world_view", { ...ids, view });
      const limitS = Number(((view.run as Record<string, unknown> | undefined)?.phase as Record<string, unknown> | undefined)?.real_limit_s);
      if (Number.isFinite(limitS) && limitS > 0) {
        phaseLimitMs = limitS * 1000;
        logger.event("build_phase_limit", { ...ids, real_limit_s: limitS });
      }
      const tools = await read("tools/list", () => world.listTools()).catch((err) => (logger.event("world_tools_failed", { ...ids, error: String(err) }), []));
      rememberWorldTools(memory, productKey, tools.map((t) => t.name));
      logger.event("world_tools", { ...ids, names: tools.map((t) => t.name) });

      // Policy pages and practice samples, before the mold: the same file for examiner and builder.
      setState("discovering", { stage: "world samples" });
      const sId = ledger.reserveStage(productId);
      const sT0 = now();
      let samples = await collectWorldSamples({ world, tools, view, logger, ids, read });
      // No sample reply at all: the harness probes the practice copy again, read-only, and records every probe.
      if (!samples.replies.length) {
        const pT0 = now();
        const probes = await probeReadOnly({ world, tools, view, samples, logger, ids });
        samples = bound(refreshNoData(samples, tools));
        ledger.stage({ run_id: order.run_id, product_id: productId, stage: "probe", harness: "harness", model: "none", tokens_in: 0, tokens_out: 0, cost_usd: 0, cost_kind: "free", ms: now() - pT0, outcome: samples.replies.length || samples.shapes?.length ? "learned" : "nothing", version: "1.0.0", note: `${probes.length} read-only probe(s): ${probes.map((p) => `${p.tool}${JSON.stringify(p.args).slice(0, 60)}=${p.outcome}`).join("; ")}`.slice(0, 1_500) });
      }
      ledger.stage({ run_id: order.run_id, product_id: productId, stage: "samples", harness: "harness", model: "none", tokens_in: 0, tokens_out: 0, cost_usd: 0, cost_kind: "free", ms: now() - sT0, outcome: "ok", version: "1.0.0", note: `${samples.policy_pages.length} policy pages, ${samples.replies.length} sample replies (${samples.replies.map((r) => r.tool).join(", ") || "none"})` }, sId);

      // Discovery → mold v1.
      setState("discovering", { stage: "discovery" });
      const disc = await runDiscovery(
        { memory, logger, ledger, conversationsDir: o.conversationsDir, models: o.models.discovery },
        { order, world, view, clock, tools: tools.map((t) => t.name), policyPages: samples.policy_pages },
      );

      // Only these channel names (and ones the world shows) may be posted to.
      o.channels?.add(order.run_id, moldChannels(disc.mold));

      // The shared delivery contract (brief + the mold's scheduled jobs), written into the samples
      // file, which is then serialised ONCE: the examiner and the builder get the same text.
      const contract = contractFrom(briefText(view), disc.mold);
      samples.delivery_contract = contract;
      // Tools with no real sample get ONE shared list of assumed reply fields (DEFAULT).
      const noData = tools.filter((t) => samples.no_data?.includes(t.name));
      if (noData.length) samples.assumed_fields = await assumeReplyFields({ models: o.models.analyse, ledger, runId: order.run_id, productId, tools: noData, decisions: disc.mold.decisions });
      const assumedFields = samples.assumed_fields?.tools;
      const samplesJson = samplesFile(samples);
      logger.event("delivery_contract", { ...ids, source: contract.source, deliveries: contract.deliveries.map((k) => k.kind), webhooks: contract.webhooks.map((w) => w.type) });

      // The product's home, then examine → build → gate → release (or the fallback).
      setState("building", { stage: "product repository" });
      const practice = isPracticeRun(order, view);
      const home = await setUpProductHome(o.repos, disc.mold, { repoPrefix: practice ? "rehearsal-check" : undefined, discoveryLedgerId: disc.stageId });
      setState("building", { stage: "examine, build, gate" });
      const first = await buildFirstRelease(
        { repos: o.repos, manager: o.manager, ledger, logger, recordsPath: o.recordsPath, gatesDir: o.gatesDir, claimsPath: o.claimsPath, examinerModels: o.models.examiner, productModels: o.models.product, analyseModels: o.models.analyse, builder: o.builder },
        { home, mold: disc.mold, runId: order.run_id, productKey, worldTools: tools, holdoutDir: o.holdoutDir, clock, samples: samplesJson, contract, assumedFields, implementTimeoutMs: o.implementTimeoutMs },
      );
      memory.put(CONTEXT, productKey, {
        home,
        mold: disc.mold,
        holdoutPath: join(o.holdoutDir, productId.replace(/[^A-Za-z0-9._-]/g, "_"), `checks-mold-v${disc.mold.mold_version}.json`),
        liveVersion: first.record.version,
        productKey,
        worldTools: tools,
        samples: samplesJson,
        contract,
        assumedFields,
      } satisfies ProductContext);

      // mark_build_complete with the repository and the commit (relay: no webhook_url, no endpoints).
      setState("deploying", { stage: "mark_build_complete", release: first.record.version });
      const notes =
        first.kind === "fallback"
          ? `FALLBACK release: no build passed the hidden checks in time; every delivery goes to a person and no money moves. Gate ${first.record.gate}.`
          : first.kind === "best-safe"
            ? `Best safe build: ${first.attempts} build attempt(s); none passed every check, this one broke no safety rule. Gate ${first.record.gate}.`
            : `Built by the harness: ${first.attempts} build attempt(s), gate ${first.record.gate}.`;
      const release = { product_id: productId, version: first.record.version, repo_url: first.record.repo_url, commit_sha: first.record.commit, notes };
      // Retried on a lost answer or an "internal / try again" answer, up to 3 tries: a second call
      // returns the first result. The order is marked failed only after the last try.
      let marked: Record<string, unknown> | undefined;
      for (let attempt = 1; !marked; attempt++) {
        try {
          marked = await world.call("mark_build_complete", { order_id: order.order_id, release }, { budgetMs: 60_000 });
        } catch (err) {
          const again = !(err instanceof WorldError) || isTryAgain(err);
          if (!again || attempt >= 3) throw err;
          const wait = o.tryAgainPausesMs?.[attempt - 1] ?? TRY_AGAIN_PAUSES_MS[attempt - 1] ?? 5_000;
          ledger.retry({ run_id: order.run_id, product_id: productId, kind: "world_call", what: "mark_build_complete", attempt, wait_ms: wait, error: String((err as Error).message).slice(0, 300), outcome: "retrying" });
          logger.event("mark_build_complete_retry", { ...ids, attempt, wait_ms: wait, error: String((err as Error).message).slice(0, 200) });
          await new Promise((r) => setTimeout(r, wait));
        }
      }
      memory.put(BUILD_MARKED, productKey, { order_id: order.order_id, version: first.record.version, seq: marked.seq ?? null, at: new Date().toISOString() });
      logger.event("build_marked_complete", { ...ids, kind: first.kind, version: first.record.version, commit: first.record.commit, result: marked });

      // The build phase as a whole, against what expires_at allowed.
      const window = order.expires_at ? Date.parse(order.expires_at) - t0 : NaN;
      // This run's stages only: the same product id can be built in more than one run.
      const stages = ledger.read(productId, "stages").filter((x) => x.run_id === order.run_id);
      const ms = (name: string) => stages.filter((x) => x.stage === name).reduce((a, x) => a + (Number(x.ms) || 0), 0);
      ledger.stage({
        run_id: order.run_id,
        product_id: productId,
        stage: "build-phase",
        harness: "harness",
        model: "none",
        tokens_in: 0,
        tokens_out: 0,
        cost_usd: 0,
        cost_kind: "free",
        ms: now() - t0,
        outcome: first.kind,
        commit: first.record.commit,
        version: first.record.version,
        note: `phase limit ${phaseLimitMs ? `${phaseLimitMs / 1000} s (view)` : "not stated"}; samples ${ms("samples")} ms, discovery ${ms("discovery")} ms, examine ${ms("examine")} ms, implement ${ms("implement")} ms, evaluate ${ms("evaluate")} ms, gate ${ms("gate") + ms("gate-fallback")} ms; expires_at allowed ${Number.isFinite(window) && window > 0 ? `${Math.round(window / 1000)} s` : "no real limit"}`,
      });
      setState("live", { stage: "shift", release: first.record.version, note: first.kind === "fallback" ? "FALLBACK release live" : first.kind === "best-safe" ? `BEST SAFE release live; mark_build_complete seq ${String(marked.seq ?? "?")}` : `mark_build_complete seq ${String(marked.seq ?? "?")}` });
    } catch (err) {
      const note = err instanceof OutOfTime ? err.message : `build failed: ${String((err as Error).message ?? err).slice(0, 300)}`;
      logger.event("build_failed", { ...ids, error: String(err) });
      setState("failed", { note });
    } finally {
      await world.close();
    }
  }

  async function change(order: OrderRecord, factory: WorldAccess, setState: Parameters<BuildJob>[0]["setState"]) {
    const ids = { order_id: order.order_id, run_id: order.run_id, product_id: order.product_id };
    const productKey = runKey(order.run_id, order.product_id);
    const world = createWorldClient({ access: factory, connect: o.connect, logger, context: ids, retryPausesMs: o.retryPausesMs, now });
    try {
      // A change that arrives during the first build waits for it.
      const until = now() + (o.changeWaitMs ?? 30 * 60_000);
      let ctx = memory.get<ProductContext>(CONTEXT, productKey);
      while (!ctx && now() < until) {
        await new Promise((r) => setTimeout(r, 2_000));
        ctx = memory.get<ProductContext>(CONTEXT, productKey);
      }
      if (!ctx) throw new Error("no built product to change in this run");
      setState("building", { stage: "change pipeline", release: ctx.liveVersion });
      // Watch for the run's end while the change builds: a build after the run is wasted work.
      const stop = new AbortController();
      const watch = setInterval(() => {
        void world.call("view", {}, { budgetMs: 10_000 }).catch((err) => {
          if (err instanceof WorldError && RUN_OVER.test(`${err.code} ${err.message}`)) {
            logger.event("run_ended_seen", { ...ids, code: err.code });
            stop.abort();
          }
        });
      }, o.runEndPollMs ?? 30_000);
      watch.unref?.();
      const out = await runChangeOrder(
        {
          repos: o.repos,
          manager: o.manager,
          ledger,
          logger,
          recordsPath: o.recordsPath,
          gatesDir: o.gatesDir,
          claimsPath: o.claimsPath,
          changeModels: o.models.change,
          examinerModels: o.models.examiner,
          productModels: o.models.product,
          analyseModels: o.models.analyse,
          builder: o.builder,
          reportLive: (version, sha) => reportChangeLive({ world, memory, logger, order, version, commitSha: sha }),
        },
        {
          home: ctx.home,
          mold: ctx.mold,
          checks: loadHoldouts(ctx.holdoutPath).checks,
          changeOrderId: order.order_id,
          changeText: order.request_text,
          runId: order.run_id,
          productKey,
          liveVersion: ctx.liveVersion,
          worldTools: ctx.worldTools,
          holdoutDir: o.holdoutDir,
          receivedAt: Date.parse(order.received_at) || now(),
          samples: ctx.samples,
          contract: ctx.contract,
          assumedFields: ctx.assumedFields,
          signal: stop.signal,
          clock: expiryClock(order, now, logger, order.order_id),
          implementTimeoutMs: o.implementTimeoutMs,
        },
      );
      clearInterval(watch);
      if (out.ok) {
        memory.put(CONTEXT, productKey, { ...ctx, mold: out.mold, liveVersion: out.version, holdoutPath: join(o.holdoutDir, order.product_id.replace(/[^A-Za-z0-9._-]/g, "_"), `checks-mold-v${out.mold.mold_version}.json`) } satisfies ProductContext);
        setState("live", { stage: "shift", release: out.version, note: `${out.path} path; live ${out.timeline.reported_ms} ms after the order` });
      } else if (stop.signal.aborted) {
        setState("failed", { stage: "change pipeline", release: ctx.liveVersion, note: `the run ended during the change build; ${ctx.liveVersion} stays live` });
      } else {
        setState("failed", { stage: "change pipeline", release: ctx.liveVersion, note: `${ctx.liveVersion} stays live: ${out.reason ?? "no build passed"}` });
      }
    } catch (err) {
      logger.event("change_failed", { ...ids, error: String(err) });
      setState("failed", { stage: "change pipeline", note: String((err as Error).message ?? err).slice(0, 300) });
    } finally {
      await world.close();
    }
  }

  return async ({ order, factory, setState }) => (order.kind === "change" ? change(order, factory, setState) : newProduct(order, factory, setState));
}
