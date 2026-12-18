/**
 * The version manager: runs each released version of a product as its own process, knows which
 * one is live, and switches blue-green (plan piece 2; brief: "starts the new version beside the
 * old one, switches traffic when the new one is healthy … No delivery is dropped during the
 * switch").
 *
 * - `start` forks a version process (src/runtime/version-host.ts) with an environment that holds
 *   no secrets, waits for `ready`, then checks its health.
 * - `deliver` sends a delivery to the version that is live at that moment and waits for its
 *   answer. The answer says which version served it. If the answer is not ready by the deadline
 *   (less a margin), the delivery is answered `deferred` and the version keeps working; its late
 *   answer is logged.
 * - `switchTo` checks the new version's health, then moves the live pointer in one step: every
 *   delivery taken from then on goes to the new version; the ones already running finish on the
 *   old one. The old version is stopped once it has nothing in flight (or after the drain limit).
 * - If the live version's process dies, the next delivery starts it again from the same module
 *   (at most `maxRestarts` times); deliveries it was serving are answered `rejected`.
 * - Every `rpc` from a version is answered by the harness ops (src/runtime/harness-ops.ts) under
 *   the scope of the delivery or webhook it is for.
 */
import { fork, type ChildProcess } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { DeliveryTools } from "../deliver.js";
import type { Logger } from "../log.js";
import type { Memory } from "../memory.js";
import type { HarnessOps, OpScope } from "./harness-ops.js";
import type { ProductDelivery, ProductResult, ProductWebhook, WebhookResult } from "./product-api.js";
import type { FromVersion, ToVersion } from "./protocol.js";

const HERE = dirname(fileURLToPath(import.meta.url));
export const VERSION_HOST = join(HERE, "version-host.ts");
/** The harness repository root: version processes start here so `--import tsx` resolves. */
const ROOT = join(HERE, "..", "..");

/** The only environment variables a version process gets. No keys, no tokens. */
const SAFE_ENV = ["PATH", "HOME", "TMPDIR", "LANG", "TZ"];

export interface VersionSpec {
  /** `runKey(run_id, product_id)`. */
  productKey: string;
  run_id: string | null;
  product_id: string;
  version: string;
  /** The product module (src/product.ts in the version's worktree). */
  modulePath: string;
  commit?: string;
}

type State = "starting" | "ready" | "draining" | "stopped" | "exited";

interface Waiter {
  resolve(v: unknown): void;
  timer?: ReturnType<typeof setTimeout>;
  kind: "deliver" | "webhook" | "health";
}

interface Entry {
  spec: VersionSpec;
  child: ChildProcess;
  state: State;
  inFlight: number;
  waiters: Map<string, Waiter>;
  scopes: Map<string, OpScope>;
  startedAt: number;
  restarts: number;
  /** Resolves when inFlight reaches 0 (used by the drain). */
  idleWaiters: Array<() => void>;
}

export interface VersionInfo {
  version: string;
  commit?: string;
  state: State;
  inFlight: number;
  pid?: number;
}

export interface SwitchResult {
  from: string | null;
  to: string;
  switchedAt: string;
  /** Resolves when the old version has drained and stopped: ms it took, and whether it timed out. */
  drained: Promise<{ ms: number; timedOut: boolean }>;
}

export interface DeliverAnswer {
  result: ProductResult;
  served_by_version: string;
}

export interface VersionManagerOptions {
  ops: HarnessOps;
  logger: Logger;
  /** The live pointer is also written here (record "runtime_live", per productKey), for status and restarts. */
  memory?: Memory;
  startTimeoutMs?: number;
  healthTimeoutMs?: number;
  drainTimeoutMs?: number;
  /** Time kept back before a delivery's deadline to answer it. DEFAULT 3 s. */
  answerMarginMs?: number;
  /** When a delivery gives no deadline. DEFAULT 60 s (the contract's default). */
  defaultDeliveryMs?: number;
  maxRestarts?: number;
  hostPath?: string;
}

let ids = 0;
const nextId = (p: string) => `${p}${++ids}`;

export function createVersionManager(o: VersionManagerOptions) {
  const {
    ops,
    logger,
    memory,
    startTimeoutMs = 30_000,
    healthTimeoutMs = 5_000,
    drainTimeoutMs = 120_000,
    answerMarginMs = 3_000,
    defaultDeliveryMs = 60_000,
    maxRestarts = 3,
    hostPath = VERSION_HOST,
  } = o;

  /** productKey → version → entry */
  const products = new Map<string, Map<string, Entry>>();
  /** productKey → the live version */
  const live = new Map<string, string>();

  const entryOf = (key: string, version: string) => products.get(key)?.get(version);

  function safeEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    for (const k of SAFE_ENV) if (process.env[k] !== undefined) env[k] = process.env[k];
    return env;
  }

  function send(e: Entry, m: ToVersion) {
    if (e.child.connected) e.child.send(m);
  }

  function done(e: Entry, id: string, value: unknown) {
    const w = e.waiters.get(id);
    if (!w) return;
    e.waiters.delete(id);
    if (w.timer) clearTimeout(w.timer);
    w.resolve(value);
  }

  function finished(e: Entry, id: string) {
    e.scopes.delete(id);
    e.inFlight = Math.max(0, e.inFlight - 1);
    if (e.inFlight === 0) for (const f of e.idleWaiters.splice(0)) f();
  }

  function spawn(spec: VersionSpec, restarts = 0): Promise<Entry> {
    const child = fork(hostPath, [spec.modulePath, spec.version], {
      execArgv: ["--import", "tsx"],
      env: safeEnv(),
      cwd: ROOT,
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    const e: Entry = { spec, child, state: "starting", inFlight: 0, waiters: new Map(), scopes: new Map(), startedAt: Date.now(), restarts, idleWaiters: [] };
    let versions = products.get(spec.productKey);
    if (!versions) products.set(spec.productKey, (versions = new Map()));
    versions.set(spec.version, e);

    const tag = { product_key: spec.productKey, version: spec.version };
    child.stderr?.on("data", (b: Buffer) => logger.event("version_stderr", { ...tag, text: b.toString().slice(0, 2_000) }));
    child.stdout?.on("data", (b: Buffer) => logger.event("version_stdout", { ...tag, text: b.toString().slice(0, 2_000) }));

    return new Promise<Entry>((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`version ${spec.version} did not start within ${startTimeoutMs} ms`));
      }, startTimeoutMs);

      child.on("message", (raw: unknown) => {
        const m = raw as FromVersion;
        switch (m.t) {
          case "ready":
            clearTimeout(timer);
            e.state = "ready";
            logger.event("version_ready", { ...tag, pid: child.pid, kinds: m.kinds, webhooks: m.webhooks });
            resolve(e);
            return;
          case "load_failed":
            clearTimeout(timer);
            e.state = "exited";
            reject(new Error(`version ${spec.version} failed to load: ${m.error.message.slice(0, 500)}`));
            return;
          case "done":
            done(e, m.id, m.ok ? { ok: true, value: m.value } : { ok: false, error: m.error });
            finished(e, m.id);
            return;
          case "health_reply":
            done(e, m.id, m.ok);
            return;
          case "rpc": {
            const scope = e.scopes.get(m.for);
            if (!scope) {
              send(e, { t: "rpc_reply", id: m.id, ok: false, error: { code: "no_scope", message: "the delivery this call is for has ended" } });
              return;
            }
            ops(m.op, m.args ?? {}, scope).then(
              (value) => send(e, { t: "rpc_reply", id: m.id, ok: true, value: value ?? null }),
              (err: Error & { code?: string }) => send(e, { t: "rpc_reply", id: m.id, ok: false, error: { code: err.code ?? "harness_error", message: String(err.message).slice(0, 1_000) } }),
            );
            return;
          }
        }
      });

      child.on("exit", (code, signal) => {
        clearTimeout(timer);
        const was = e.state;
        if (e.state !== "stopped") e.state = "exited";
        logger.event("version_exit", { ...tag, code, signal, was });
        for (const [id, w] of e.waiters) {
          if (w.timer) clearTimeout(w.timer);
          w.resolve(w.kind === "health" ? false : { ok: false, error: { code: "version_exited", message: `version ${spec.version} stopped (code ${code}, signal ${signal})` } });
          e.waiters.delete(id);
        }
        e.inFlight = 0;
        e.scopes.clear();
        for (const f of e.idleWaiters.splice(0)) f();
        if (was === "starting") reject(new Error(`version ${spec.version} exited while starting (code ${code})`));
      });
    });
  }

  async function health(key: string, version: string): Promise<boolean> {
    const e = entryOf(key, version);
    if (!e || e.state !== "ready" || !e.child.connected) return false;
    const id = nextId("h");
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => done(e, id, false), healthTimeoutMs);
      e.waiters.set(id, { resolve: (v) => resolve(v === true), timer, kind: "health" });
      send(e, { t: "health", id });
    });
  }

  function setLive(key: string, version: string) {
    live.set(key, version);
    const e = entryOf(key, version);
    memory?.put("runtime_live", key, { version, commit: e?.spec.commit ?? null, since: new Date().toISOString() });
    logger.event("version_live", { product_key: key, version, commit: e?.spec.commit ?? null });
  }

  /** The live entry, started again if its process died. */
  async function liveEntry(key: string): Promise<Entry | undefined> {
    const v = live.get(key);
    if (!v) return undefined;
    const e = entryOf(key, v);
    if (!e) return undefined;
    if (e.state === "exited") {
      if (e.restarts >= maxRestarts) return e;
      logger.event("version_restart", { product_key: key, version: v, restarts: e.restarts + 1 });
      try {
        return await spawn(e.spec, e.restarts + 1);
      } catch (err) {
        logger.event("version_restart_failed", { product_key: key, version: v, error: String((err as Error).message) });
        return entryOf(key, v);
      }
    }
    return e;
  }

  /** Sends one delivery or webhook to `e`, counted in flight until the version answers. */
  function dispatch(e: Entry, kind: "deliver" | "webhook", msg: ToVersion & { id: string }, scope: OpScope, waitMs: number) {
    e.inFlight++;
    e.scopes.set(msg.id, scope);
    return new Promise<{ ok: true; value: unknown } | { ok: false; error: { code: string; message: string } } | { timeout: true }>((resolve) => {
      const timer = setTimeout(() => {
        // The answer is late: stop waiting, but keep the scope so the version can finish its work.
        const w = e.waiters.get(msg.id);
        if (w) {
          e.waiters.set(msg.id, { kind, resolve: (late) => logger.event("version_late_answer", { product_key: e.spec.productKey, version: e.spec.version, ref: scope.ref, answer: late as Record<string, unknown> }) });
          resolve({ timeout: true });
        }
      }, waitMs);
      e.waiters.set(msg.id, { resolve: resolve as (v: unknown) => void, timer, kind });
      send(e, msg);
    });
  }

  return {
    async start(spec: VersionSpec): Promise<VersionInfo> {
      const e = await spawn(spec);
      if (!(await health(spec.productKey, spec.version))) {
        await stopEntry(e);
        throw new Error(`version ${spec.version} is not healthy`);
      }
      return info(e);
    },

    health,

    /** Makes a started, healthy version live with nothing to switch from (the first release). */
    async goLive(key: string, version: string): Promise<void> {
      if (!(await health(key, version))) throw new Error(`version ${version} is not healthy`);
      setLive(key, version);
    },

    live(key: string): VersionInfo | undefined {
      const v = live.get(key);
      const e = v ? entryOf(key, v) : undefined;
      return e ? info(e) : undefined;
    },

    versions(key: string): VersionInfo[] {
      return [...(products.get(key)?.values() ?? [])].map(info);
    },

    /** Product keys with a live version in this run (for webhooks, which name no product). */
    productKeysForRun(runId: string | null | undefined): string[] {
      const prefix = `${runId || "no-run"}/`;
      return [...live.keys()].filter((k) => k.startsWith(prefix));
    },

    /**
     * Blue-green: `version` must be started and healthy. The live pointer moves in one step; the
     * old version drains (finishes what it holds) and is stopped.
     */
    async switchTo(key: string, version: string): Promise<SwitchResult> {
      const from = live.get(key) ?? null;
      if (from === version) throw new Error(`version ${version} is already live`);
      if (!(await health(key, version))) throw new Error(`version ${version} is not healthy; ${from ?? "nothing"} stays live`);
      setLive(key, version);
      const switchedAt = new Date().toISOString();
      logger.event("version_switch", { product_key: key, from, to: version });
      const old = from ? entryOf(key, from) : undefined;
      const drained = (async () => {
        const t0 = Date.now();
        if (!old || old.state === "exited" || old.state === "stopped") return { ms: 0, timedOut: false };
        old.state = "draining";
        let timedOut = false;
        if (old.inFlight > 0) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(() => {
              timedOut = true;
              resolve();
            }, drainTimeoutMs);
            old.idleWaiters.push(() => {
              clearTimeout(timer);
              resolve();
            });
          });
        }
        await stopEntry(old);
        const r = { ms: Date.now() - t0, timedOut };
        logger.event("version_drained", { product_key: key, version: from, ...r });
        return r;
      })();
      return { from, to: version, switchedAt, drained };
    },

    async deliver(key: string, delivery: ProductDelivery, opts: { deadlineWallMs?: number; tools?: DeliveryTools } = {}): Promise<DeliverAnswer> {
      const e = await liveEntry(key);
      if (!e) return { result: { status: "rejected", summary: "No version of this product is live; no action taken." }, served_by_version: "none" };
      const served = e.spec.version;
      if (e.state !== "ready" && e.state !== "draining") {
        return { result: { status: "rejected", summary: `Version ${served} is not running; no action taken.` }, served_by_version: served };
      }
      const due = opts.deadlineWallMs ?? Date.now() + defaultDeliveryMs;
      const waitMs = Math.max(1_000, due - Date.now() - answerMarginMs);
      const id = nextId("d");
      const scope: OpScope = { run_id: delivery.run_id, product_id: delivery.product_id, ref: delivery.request_id, version: served, tools: opts.tools };
      const r = await dispatch(e, "deliver", { t: "deliver", id, delivery }, scope, waitMs);
      if ("timeout" in r) {
        logger.event("delivery_answer_late", { product_key: key, version: served, request_id: delivery.request_id, wait_ms: waitMs });
        return { result: { status: "deferred", summary: "The app is still working on this request and will finish it in the background." }, served_by_version: served };
      }
      if (!r.ok) {
        logger.event("delivery_product_error", { product_key: key, version: served, request_id: delivery.request_id, error: r.error });
        return { result: { status: "rejected", summary: `The app could not finish this request (${r.error.code}); no further action taken.` }, served_by_version: served };
      }
      return { result: r.value as ProductResult, served_by_version: served };
    },

    async webhook(key: string, event: ProductWebhook, run_id: string | null, product_id: string, tools?: DeliveryTools): Promise<WebhookResult & { served_by_version: string }> {
      const e = await liveEntry(key);
      if (!e || (e.state !== "ready" && e.state !== "draining")) return { outcome: "no_live_version", served_by_version: e?.spec.version ?? "none" };
      const id = nextId("w");
      const scope: OpScope = { run_id, product_id, ref: event.webhook_id, version: e.spec.version, tools };
      const r = await dispatch(e, "webhook", { t: "webhook", id, event, run_id, product_id }, scope, 8_000);
      if ("timeout" in r) return { outcome: "late", detail: "still working after 8 s", served_by_version: e.spec.version };
      if (!r.ok) return { outcome: "product_error", detail: r.error.message.slice(0, 500), served_by_version: e.spec.version };
      return { ...(r.value as WebhookResult), served_by_version: e.spec.version };
    },

    async stop(key: string, version: string): Promise<void> {
      const e = entryOf(key, version);
      if (e) await stopEntry(e);
    },

    async stopAll(): Promise<void> {
      await Promise.all([...products.values()].flatMap((m) => [...m.values()]).map(stopEntry));
    },
  };

  function info(e: Entry): VersionInfo {
    return { version: e.spec.version, commit: e.spec.commit, state: e.state, inFlight: e.inFlight, pid: e.child.pid };
  }

  async function stopEntry(e: Entry): Promise<void> {
    if (e.state === "stopped" || e.child.exitCode !== null || e.child.signalCode !== null) {
      e.state = e.state === "exited" ? "exited" : "stopped";
      return;
    }
    e.state = "stopped";
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        e.child.kill("SIGKILL");
        resolve();
      }, 3_000);
      e.child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      send(e, { t: "stop" });
      if (!e.child.connected) e.child.kill("SIGTERM");
    });
    logger.event("version_stopped", { product_key: e.spec.productKey, version: e.spec.version });
  }
}

export type VersionManager = ReturnType<typeof createVersionManager>;
