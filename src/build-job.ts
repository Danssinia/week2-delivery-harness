/**
 * The order's background job for a new product (spec, Modules 3; ticket 06):
 *   view → discovery (ticket 07) → practice samples (one ticket, one order, logged) → policy pages
 *   → mark_build_complete → live.
 *
 * - Uses the factory token only (`ctx.factory`).
 * - `world.expires_at` is checked before each step. DEFAULT: a step does not start with less
 *   than 30 s left, and the order is marked `failed`. The limit is enforced only if expires_at was
 *   still in the future when the order arrived: in Check contract it equals virtual_now, which is
 *   not a real limit (ticket 05). (Check contract never reaches this job anyway: non-https guard.)
 * - mark_build_complete: `version` "1.0.0" (DEFAULT), `product_id` set explicitly, no
 *   `webhook_url` and no `endpoints` (relay), `notes`. Guide: "A second call returns the first
 *   result", so a retry after a lost answer is harmless.
 * - A change order runs src/change-order.ts (ticket 18): the settings switch, then report_change_live.
 * - After mark_build_complete, `build_marked` is recorded (report_change_live waits for it), and
 *   the live version is set to "1.0.0" unless a change order already made version 2 live.
 */
import { BUILD_MARKED, createChangeJob } from "./change-order.js";
import { liveVersion, setLiveVersion } from "./live-version.js";
import { samplePracticeShapes } from "./practice-samples.js";
import { runKey } from "./run-scope.js";
import type { Logger } from "./log.js";
import type { Memory } from "./memory.js";
import type { BuildJob, OrderRecord } from "./order-flow.js";
import { createWorldClient, WorldError, type WorldClient, type WorldConnection } from "./world-client.js";
import { HALDEN_TICKET_TOOLS, missingTools, POLICY_TOOLS, rememberWorldTools } from "./world-tools.js";
import type { WorldAccess } from "./order-flow.js";

export const RELEASE_VERSION = "1.0.0";
/** DEFAULT: no step starts with less than this left before world.expires_at. */
export const STEP_MARGIN_MS = 30_000;

export const RELEASE_NOTES =
  "Interim release: the Halden Trail refund desk is hand-written in the harness repository and served " +
  "over the relay. The harness-built Halden Trail product repository comes before the finals.";

/** Time left before world.expires_at, or undefined when there is no real limit. */
export interface Clock {
  leftMs(): number | undefined;
}

export class OutOfTime extends Error {}

export function expiryClock(order: Pick<OrderRecord, "expires_at" | "received_at">, now: () => number, logger: Logger, orderId: string): Clock {
  const expires = order.expires_at ? Date.parse(order.expires_at) : NaN;
  const received = Date.parse(order.received_at);
  if (!Number.isFinite(expires) || !(expires > (Number.isFinite(received) ? received : now()))) {
    logger.event("expires_at_ignored", {
      order_id: orderId,
      expires_at: order.expires_at ?? null,
      note: "missing, unreadable, or not after the order arrived: not treated as a real limit",
    });
    return { leftMs: () => undefined };
  }
  return { leftMs: () => expires - now() };
}

/** What discovery (ticket 07) gets; it runs between view and the policy pages. */
export interface DiscoveryContext {
  order: Readonly<OrderRecord>;
  world: WorldClient;
  view: Record<string, unknown>;
  clock: Clock;
}
export type Discover = (ctx: DiscoveryContext) => Promise<void>;

export interface BuildJobOptions {
  memory: Memory;
  logger: Logger;
  connect: (access: WorldAccess) => Promise<WorldConnection>;
  discover?: Discover;
  now?: () => number;
  retryPausesMs?: number[];
}

/** The first array found in a tool result (policy_list's list may be under any key). */
export function firstArray(v: Record<string, unknown>): unknown[] {
  if (Array.isArray(v.value)) return v.value;
  for (const x of Object.values(v)) if (Array.isArray(x)) return x;
  return [];
}

/** Builds policy_read's arguments for one policy_list entry, using policy_read's input schema. */
export function policyReadArgs(entry: unknown, schema: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  const props = Object.keys((schema?.properties as Record<string, unknown> | undefined) ?? {});
  const required = (schema?.required as string[] | undefined) ?? [];
  const argName = required[0] ?? props.find((p) => p !== "idempotency_key") ?? "policy_id";
  if (typeof entry === "string") return { [argName]: entry };
  if (typeof entry !== "object" || entry === null) return undefined;
  const e = entry as Record<string, unknown>;
  const value = e[argName] ?? e.policy_id ?? e.id ?? e.slug ?? e.page_id ?? e.name;
  return value === undefined ? undefined : { [argName]: value };
}

export function createBuildJob(opts: BuildJobOptions): BuildJob {
  const { memory, logger, connect } = opts;
  const now = opts.now ?? Date.now;
  const changeJob = createChangeJob({ memory, logger, connect, retryPausesMs: opts.retryPausesMs });

  return async (ctx) => {
    if (ctx.order.kind === "change") return changeJob(ctx);
    const { order, factory, setState } = ctx;
    const ids = { order_id: order.order_id, run_id: order.run_id };
    const productScope = runKey(order.run_id, order.product_id);
    const world = createWorldClient({ access: factory, connect, logger, context: ids, retryPausesMs: opts.retryPausesMs, now });
    const clock = expiryClock(order, now, logger, order.order_id);
    const step = (name: string) => {
      const left = clock.leftMs();
      if (left !== undefined && left < STEP_MARGIN_MS) {
        throw new OutOfTime(`less than ${STEP_MARGIN_MS / 1000} s left before world.expires_at at step ${name}`);
      }
    };

    try {
      // 1. view: the brief, the people, the virtual clock and the phase.
      step("view");
      setState("discovering", { stage: "view" });
      const view = await world.call("view");
      logger.event("world_view", { ...ids, view });

      // The world's tools and their input schemas, for the record (the guide: "Inspect tools/list
      // on world.mcp_url for exact JSON Schemas"). Not needed to go on, so a failure is only logged.
      const tools = await world.listTools().catch((err) => {
        logger.event("world_tools_failed", { ...ids, error: String(err) });
        return [];
      });
      if (tools.length > 0) {
        const names = tools.map((t) => t.name);
        logger.event("world_tools", { ...ids, tools });
        logger.event("world_tool_names", {
          ...ids,
          names,
          missing_for_halden: missingTools(names, HALDEN_TICKET_TOOLS),
          policy_pages: POLICY_TOOLS.every((t) => names.includes(t)),
        });
        rememberWorldTools(memory, productScope, names);
      }

      // 2. discovery (ticket 07).
      if (opts.discover) {
        step("discovery");
        setState("discovering", { stage: "discovery" });
        await opts.discover({ order, world, view, clock });
      }

      // 2b. one ticket and one order from the practice copy, logged whole (masked), to learn the
      //     real field names before the shift. Best effort; never fails the build.
      step("practice samples");
      setState("building", { stage: "practice samples" });
      await samplePracticeShapes({ world, logger, view, toolNames: tools.map((t) => t.name), ids }).catch((err) =>
        logger.event("practice_samples_failed", { ...ids, error: String(err) }),
      );

      // 3. the policy pages, when the world offers them. DEFAULT: optional; a failure here is
      //    logged and the build goes on; the rules R1-R12 from the brief are in code either way.
      step("policy");
      setState("building", { stage: "policy pages" });
      const offersPolicy = tools.length === 0 || tools.some((t) => t.name === "policy_list");
      if (!offersPolicy) logger.event("world_policy_skipped", { ...ids, note: "the world offers no policy_list; policy pages are optional" });
      else try {
        const list = await world.call("policy_list");
        logger.event("world_policy_list", { ...ids, result: list });
        const readSchema = tools.find((t) => t.name === "policy_read")?.inputSchema;
        for (const entry of firstArray(list)) {
          step("policy_read");
          const args = policyReadArgs(entry, readSchema);
          if (!args) continue;
          try {
            const page = await world.call("policy_read", args);
            logger.event("world_policy_read", { ...ids, args, result: page });
            memory.put("policy_page", runKey(order.run_id, `${order.order_id}:${JSON.stringify(args)}`), page);
          } catch (err) {
            if (err instanceof OutOfTime) throw err;
            logger.event("world_policy_read_failed", { ...ids, args, error: String(err) });
          }
        }
      } catch (err) {
        if (err instanceof OutOfTime) throw err;
        logger.event("world_policy_failed", { ...ids, error: String(err) });
      }

      // 4. mark_build_complete. Retried on a lost answer (not on a tool error): a second call
      //    returns the first result.
      step("mark_build_complete");
      setState("deploying", { stage: "mark_build_complete" });
      const release = { product_id: order.product_id, version: RELEASE_VERSION, notes: RELEASE_NOTES };
      let marked: Record<string, unknown> | undefined;
      for (let attempt = 1; !marked; attempt++) {
        try {
          marked = await world.call("mark_build_complete", { order_id: order.order_id, release }, { budgetMs: 60_000 });
        } catch (err) {
          if (err instanceof WorldError || attempt >= 3) throw err;
          step("mark_build_complete");
          await new Promise((r) => setTimeout(r, 1_000 * attempt));
        }
      }
      logger.event("build_marked_complete", { ...ids, result: marked });

      const version = typeof marked.version === "string" ? marked.version : RELEASE_VERSION;
      memory.put(BUILD_MARKED, productScope, { order_id: order.order_id, version, seq: marked.seq ?? null, at: new Date().toISOString() });
      // A change order that arrived during the build already made version 2 live: keep it.
      if (liveVersion(memory, productScope).policy === 2) logger.event("live_version_kept", { ...ids, note: "a change order is already live; mark_build_complete does not switch back" });
      else setLiveVersion(memory, { version, policy: 1 }, productScope);
      setState("live", { stage: "shift", release: version, note: `mark_build_complete seq ${String(marked.seq ?? "?")}` });
    } catch (err) {
      const note = err instanceof OutOfTime ? err.message : `build failed: ${String(err).slice(0, 300)}`;
      logger.event("build_failed", { ...ids, error: String(err) });
      setState("failed", { note });
    } finally {
      await world.close();
    }
  };
}
