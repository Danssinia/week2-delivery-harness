/**
 * The change order (spec, Releases; ticket 18): the Wednesday shortcut.
 *
 * Guide: report_change_live (factory) {order_id: <change order id>, version: "1.1.0", commit_sha?,
 * endpoints?} → {order_id, version, seq}. "Returns build_not_complete if called before
 * mark_build_complete." Brief: "Your harness ships it while traffic continues and calls
 * report_change_live." "Tickets opened after the change follow it."
 *
 * - The switch is a settings change, not a rebuild: one memory write makes policy version 2 (the
 *   45-day holiday window, +10% on late store credit after the label fee, the $150 limit) live
 *   for the product, as release "1.1.0" (DEFAULT, the guide's example). It happens when the job
 *   starts, before `submit_order` answers, so it is live in well under the 10 s.
 * - Nothing stops and nothing is dropped: a delivery being served keeps the version it started
 *   with; the next one reads the new setting.
 * - D5: the moment the change went live is the change order's `virtual_now`. A ticket whose
 *   `ticket.created` came earlier (virtual time) keeps version 1, even if served or re-sent after.
 *   Decisions already stored, and approvals already asked for, keep their amounts.
 * - Then `report_change_live` at once (the change score rewards speed), with the factory token.
 *   On `build_not_complete` it waits for our own mark_build_complete (the build job records it),
 *   then tries again, with growing pauses, for up to 20 minutes. No `commit_sha` (optional).
 * - The change-over is logged (`change_over`, `change_reported_live`) and stored per run.
 * - The Friday method (build → gate → blue-green switch) is in docs/notes/change-order.md.
 */
import { liveVersion, setLiveVersion, type LiveVersion } from "./live-version.js";
import type { Logger } from "./log.js";
import type { Memory } from "./memory.js";
import type { BuildContext, OrderRecord, WorldAccess } from "./order-flow.js";
import { runKey } from "./run-scope.js";
import { createWorldClient, isTryAgain, TRY_AGAIN_PAUSES_MS, WorldError, type WorldClient, type WorldConnection } from "./world-client.js";

/** DEFAULT: the guide's example version for a change. */
export const CHANGE_VERSION = "1.1.0";
/** How long report_change_live keeps trying after build_not_complete or a lost answer. */
export const REPORT_PATIENCE_MS = 20 * 60_000;
/** Pauses between report_change_live tries (the last one repeats). */
export const REPORT_PAUSES_MS = [1_000, 2_000, 5_000, 10_000, 20_000];

/** Recorded by the build job once mark_build_complete succeeded (per run + product). */
export const BUILD_MARKED = "build_marked";

export interface ChangeOver {
  order_id: string;
  run_id: string;
  product_id: string;
  from_version: string;
  to_version: string;
  policy: 2;
  /** D5: tickets opened at or after this virtual moment follow version 2. */
  since_virtual: string;
  arrived_at: string;
  switched_at: string;
  reported_at?: string;
  report?: Record<string, unknown>;
}

/**
 * Makes policy version 2 live for the order's product (one memory write) and records the
 * change-over. A second call for the same product changes nothing.
 */
export function switchToChange(memory: Memory, logger: Logger, order: Pick<OrderRecord, "order_id" | "run_id" | "product_id" | "virtual_now" | "received_at">): LiveVersion {
  const scope = runKey(order.run_id, order.product_id);
  const before = liveVersion(memory, scope);
  if (before.policy === 2) {
    logger.event("change_already_live", { order_id: order.order_id, run_id: order.run_id, product_id: order.product_id, version: before.version });
    return before;
  }
  const next: LiveVersion = { version: CHANGE_VERSION, policy: 2, sinceVirtual: order.virtual_now, previous: before.version, changeOrderId: order.order_id };
  setLiveVersion(memory, next, scope);
  const rec: ChangeOver = {
    order_id: order.order_id,
    run_id: order.run_id,
    product_id: order.product_id,
    from_version: before.version,
    to_version: CHANGE_VERSION,
    policy: 2,
    since_virtual: order.virtual_now,
    arrived_at: order.received_at,
    switched_at: new Date().toISOString(),
  };
  memory.put("change_over", runKey(order.run_id, order.order_id), rec);
  logger.event("change_over", { ...rec, switch_ms: Date.parse(rec.switched_at) - Date.parse(rec.arrived_at) });
  return next;
}

export interface ChangeJobOptions {
  memory: Memory;
  logger: Logger;
  connect: (access: WorldAccess) => Promise<WorldConnection>;
  retryPausesMs?: number[];
  reportPausesMs?: number[];
  patienceMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

/** The background job for a `change` order: switch, then report_change_live. */
export function createChangeJob(opts: ChangeJobOptions) {
  const { memory, logger } = opts;
  const pauses = opts.reportPausesMs ?? REPORT_PAUSES_MS;
  const patience = opts.patienceMs ?? REPORT_PATIENCE_MS;
  const sleep = opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));

  return async ({ order, factory, setState }: BuildContext): Promise<void> => {
    const ids = { order_id: order.order_id, run_id: order.run_id, product_id: order.product_id };
    // 1. The switch, before anything is awaited (so before submit_order answers).
    const live = switchToChange(memory, logger, order);
    setState("deploying", { stage: "report_change_live", release: live.version, note: `policy v2 live for tickets opened from ${live.sinceVirtual ?? order.virtual_now}` });

    // 2. report_change_live, at once.
    const world = createWorldClient({ access: factory, connect: opts.connect, logger, context: ids, retryPausesMs: opts.retryPausesMs });
    try {
      const reported = await reportChangeLive({ world, memory, logger, order, version: live.version, pauses, patience, sleep });
      setState("live", { stage: "shift", release: live.version, note: `report_change_live seq ${String(reported.seq ?? "?")}` });
    } catch (err) {
      // The switch stays: version 2 is what Halden Trail asked for. Only the report failed.
      logger.event("change_report_failed", { ...ids, error: String(err).slice(0, 500) });
      setState("failed", { stage: "report_change_live", release: live.version, note: `policy v2 is live, but report_change_live failed: ${String(err).slice(0, 300)}` });
    } finally {
      await world.close();
    }
  };
}

/**
 * report_change_live with the factory client, at once; on build_not_complete it waits for our own
 * mark_build_complete, and a lost answer is tried again, with growing pauses, up to `patience`.
 * Used by the Wednesday shortcut and by the Friday change pipeline (src/change-pipeline.ts).
 */
export async function reportChangeLive(o: {
  world: Pick<WorldClient, "call">;
  memory: Memory;
  logger: Logger;
  order: Pick<OrderRecord, "order_id" | "run_id" | "product_id" | "received_at">;
  version: string;
  commitSha?: string;
  pauses?: number[];
  patience?: number;
  sleep?: (ms: number) => Promise<void>;
  tryAgainPausesMs?: number[];
}): Promise<Record<string, unknown>> {
  const { memory, logger, order } = o;
  const pauses = o.pauses ?? REPORT_PAUSES_MS;
  const patience = o.patience ?? REPORT_PATIENCE_MS;
  const sleep = o.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const ids = { order_id: order.order_id, run_id: order.run_id, product_id: order.product_id };
  const started = Date.now();
  let reported: Record<string, unknown> | undefined;
  let tryAgain = 0;
  for (let attempt = 1; !reported; attempt++) {
    try {
      reported = await o.world.call("report_change_live", { order_id: order.order_id, version: o.version, ...(o.commitSha ? { commit_sha: o.commitSha } : {}) }, { budgetMs: 60_000 });
    } catch (err) {
      const notComplete = err instanceof WorldError && err.code === "build_not_complete";
      const lost = !(err instanceof WorldError);
      // "internal / try again": up to 3 tries in all, short waits (a repeat returns the first result).
      if (err instanceof WorldError && !notComplete && isTryAgain(err) && ++tryAgain < 3) {
        const wait = o.tryAgainPausesMs?.[tryAgain - 1] ?? TRY_AGAIN_PAUSES_MS[tryAgain - 1] ?? 5_000;
        logger.event("change_report_retry", { ...ids, attempt, reason: `try again: ${err.code}`, pause_ms: wait });
        await sleep(wait);
        continue;
      }
      if ((!notComplete && !lost) || Date.now() - started > patience) throw err;
      const pause = pauses[Math.min(attempt - 1, pauses.length - 1)] ?? 5_000;
      const marked = Boolean(memory.get(BUILD_MARKED, runKey(order.run_id, order.product_id)));
      logger.event("change_report_retry", { ...ids, attempt, reason: notComplete ? "build_not_complete" : String(err).slice(0, 200), build_marked: marked, pause_ms: pause });
      await sleep(pause);
      // build_not_complete: wait for our own mark_build_complete before the next try.
      while (notComplete && !memory.get(BUILD_MARKED, runKey(order.run_id, order.product_id)) && Date.now() - started <= patience) {
        await sleep(pauses[0] ?? 1_000);
      }
    }
  }
  const rec = memory.get<ChangeOver>("change_over", runKey(order.run_id, order.order_id));
  if (rec) memory.put("change_over", runKey(order.run_id, order.order_id), { ...rec, reported_at: new Date().toISOString(), report: reported });
  logger.event("change_reported_live", { ...ids, version: o.version, result: reported, ms_after_arrival: Date.now() - Date.parse(order.received_at) });
  return reported;
}
