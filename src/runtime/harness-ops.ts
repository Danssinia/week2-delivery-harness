/**
 * The harness side of the runtime connection: what a version process may ask for (plan piece 2).
 * All of it runs in the harness process, so the guards live in one place:
 *
 * - `world`: a world call with the run's app-token client. Money tools are refused here
 *   (code use_money), so money cannot slip past the kill switch.
 * - `money`: refused with code `killed` while the kill switch is on; needs an idempotency key.
 * - Every call with an idempotency key is made at most once per run: the first result is kept in
 *   memory and returned to any later call with the same tool and key, from any version.
 * - `read`: the model router's models in order (ledger line per call, budget, kill switch), under
 *   the delivery's call context; the first answer that parses as JSON wins.
 * - `state_get` / `state_put`: records per run and product, shared by all versions.
 * - `log`: into the harness log.
 * Every world call is noted on the delivery (`tools.recordWorldCall`) for the delivery log.
 */
import type { DeliveryTools } from "../deliver.js";
import type { Logger } from "../log.js";
import type { Memory } from "../memory.js";
import type { ModelGuard } from "../model-guard.js";
import { firstJson } from "../model-json.js";
import { withCallContext } from "../model-router.js";
import { runKey } from "../run-scope.js";
import type { ReaderModel } from "../ticket-reader.js";
import type { WorldClient } from "../world-client.js";
import { ProductCallError, type ReadResult } from "./product-api.js";
import type { RpcOp } from "./protocol.js";

/** Tools that move money, by name. Conservative: when in doubt a tool counts as money. */
export const MONEY_TOOL = /refund|credit|charge|payout|payment|capture|transfer|compensat|discount|voucher|coupon|reimburs/i;
export const isMoneyTool = (tool: string) => MONEY_TOOL.test(tool);
/**
 * Tools only the factory token may use: interviewing the client, the build phase's own calls. A
 * product never calls them (2026-12-19: a built product called ask_person on the live services).
 */
export const FACTORY_TOOLS = new Set(["view", "ask_person", "practice_reset", "mark_build_complete", "report_change_live"]);

/** A team-chat post tool (not an approval request): by name, as in src/release.ts chatTool. */
export const isChatPostTool = (tool: string) =>
  /(chat|team|slack|message|notify).*(post|send|message)|(post|send)_?(message|note)/i.test(tool) && !/approv/i.test(tool);

/** A failure that may pass by itself (outage, timeout, rate limit, 5xx): it does not stop the posts. */
const TRANSIENT = /unavailable|timeout|timed out|busy|rate.?limit|too many|fetch failed|network|econn|socket|\b5\d\d\b|try_again/i;
export const isTransientFailure = (err: unknown) => {
  const e = err as { code?: unknown; message?: unknown };
  return TRANSIENT.test(`${typeof e?.code === "string" ? e.code : ""} ${String(e?.message ?? err)}`);
};

const channelKey = (name: string) => name.trim().replace(/^#/, "").toLowerCase();

/**
 * The team-chat channel names a run may post to: only names the clients' people gave in discovery
 * (the mold) or the world itself showed in a reply (Larkspur attempt 3: 217 posts to an invented #care).
 */
export class ChannelBook {
  private byRun = new Map<string, Set<string>>();
  private set(runId: string | null) {
    const k = runId ?? "";
    if (!this.byRun.has(k)) this.byRun.set(k, new Set());
    return this.byRun.get(k)!;
  }
  add(runId: string | null, names: Iterable<string>) {
    for (const n of names) if (channelKey(n)) this.set(runId).add(channelKey(n));
  }
  has(runId: string | null, name: string) {
    return this.set(runId).has(channelKey(name));
  }
  /** Names in free text (#name) or in a reply's channel fields. */
  learn(runId: string | null, reply: unknown, depth = 0) {
    if (depth > 5 || reply === null || reply === undefined) return;
    if (typeof reply === "string") {
      for (const m of reply.matchAll(/(?:^|[\s(\[,;:])#([a-z0-9][a-z0-9_-]{1,40})/gi)) this.add(runId, [m[1]!]);
    } else if (Array.isArray(reply)) for (const x of reply) this.learn(runId, x, depth + 1);
    else if (isObject(reply))
      for (const [k, v] of Object.entries(reply)) {
        if (/^(channel|channel_name|channels|room|rooms)$/i.test(k)) {
          if (typeof v === "string") this.add(runId, [v]);
          else if (Array.isArray(v)) for (const x of v) this.add(runId, typeof x === "string" ? [x] : isObject(x) ? [String(x.name ?? x.id ?? "")] : []);
        }
        this.learn(runId, v, depth + 1);
      }
  }
}

/** The #names a mold's decisions and summary give. */
export function moldChannels(mold: { summary?: string; decisions?: Array<{ decision: string }> }): string[] {
  const text = [mold.summary ?? "", ...(mold.decisions ?? []).map((d) => d.decision)].join("\n");
  return [...text.matchAll(/(?:^|[\s(\[,;:])#([a-z0-9][a-z0-9_-]{1,40})/gi)].map((m) => m[1]!);
}

export interface OpScope {
  run_id: string | null;
  product_id: string;
  /** The request_id (delivery) or webhook id the call is for. */
  ref: string;
  version: string;
  tools?: DeliveryTools;
}

export interface HarnessOpsOptions {
  memory: Memory;
  logger: Logger;
  guard: ModelGuard;
  /** Routed models (src/reader-models.ts with routing), tried in order by `read`. */
  models: ReaderModel[];
  /** The app-token world client for a run and product. */
  client(runId: string | null, productId: string): WorldClient | undefined;
  /** One model call's time limit. DEFAULT 20 s. */
  readTimeoutMs?: number;
  /**
   * The channels a post may go to. When given, a team-chat post to a name not in it is skipped (not
   * invented, not sent); the names come from discovery and from the world's own replies.
   */
  channels?: ChannelBook;
}

export type HarnessOps = (op: RpcOp, args: Record<string, unknown>, scope: OpScope) => Promise<unknown>;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function createHarnessOps(o: HarnessOpsOptions): HarnessOps {
  const { memory, logger, guard, models, readTimeoutMs = 20_000, channels } = o;
  /** Runs whose team chat is closed after a failed post, and runs whose first failure is logged. */
  const chatClosed = new Set<string>();

  function skipPost(scope: OpScope, tool: string, args: Record<string, unknown>, why: string) {
    scope.tools?.recordWorldCall({ tool, args, outcome: `skipped: ${why}` });
    return { ok: false, skipped: why };
  }

  async function worldCall(scope: OpScope, tool: string, args: Record<string, unknown>, key: string | undefined) {
    const client = o.client(scope.run_id, scope.product_id);
    if (!client) throw new ProductCallError("no_world", "no live services for this run and product");
    const chat = isChatPostTool(tool);
    const chatKey = runKey(scope.run_id, "chat");
    if (chat) {
      // One failed post closes the team chat for the run: the hand-off goes on through the help desk alone.
      if (chatClosed.has(chatKey)) return skipPost(scope, tool, args, "team chat closed for this run after a failed post");
      const target = Object.entries(args).find(([k]) => /channel|room/i.test(k))?.[1];
      if (channels && !(typeof target === "string" && channels.has(scope.run_id, target)))
        return skipPost(scope, tool, args, `channel ${typeof target === "string" ? `"${target}"` : "(none)"} was not named in discovery or by the world`);
    }
    const call = async () => {
      try {
        const r = await client.call(tool, args, key ? { idempotencyKey: key } : {});
        scope.tools?.recordWorldCall({ tool, args, outcome: "ok" });
        channels?.learn(scope.run_id, r);
        return r;
      } catch (err) {
        scope.tools?.recordWorldCall({ tool, args, outcome: `error: ${String((err as Error).message).slice(0, 200)}` });
        if (chat && !isTransientFailure(err) && !chatClosed.has(chatKey)) {
          chatClosed.add(chatKey);
          // The cause, once per run (Larkspur attempt 5: 681 failed posts and no error text kept).
          logger.event("teamchat_post_first_failure", { run_id: scope.run_id, tool, version: scope.version, ref: scope.ref, args, code: (err as { code?: string }).code ?? null, error: String((err as Error).message).slice(0, 1_000) });
        }
        throw new ProductCallError("world_error", String((err as Error).message).slice(0, 1_000));
      }
    };
    if (!key) return call();
    const { answer, repeat } = await memory.once("world_call", runKey(scope.run_id, `${tool}:${key}`), call);
    if (repeat) {
      scope.tools?.recordWorldCall({ tool, args, outcome: "repeat: first result returned, nothing called" });
      logger.event("world_call_repeat", { run_id: scope.run_id, tool, idempotency_key: key, version: scope.version, ref: scope.ref });
    }
    return answer;
  }

  async function read(scope: OpScope, req: { system: string; user: string; schema: object }): Promise<ReadResult> {
    if (guard.killed(scope.run_id)) return { ok: false, reason: "killed" };
    return withCallContext({ run_id: scope.run_id, product_id: scope.product_id, ref: scope.ref, purpose: "product_read" }, () =>
      firstJson(models, req, { timeoutMs: readTimeoutMs }),
    );
  }

  return async (op, args, scope) => {
    const stateKey = (k: unknown) => runKey(scope.run_id, `${scope.product_id}:${String(k)}`);
    switch (op) {
      case "world": {
        const tool = String(args.tool ?? "");
        if (FACTORY_TOOLS.has(tool)) {
          scope.tools?.recordWorldCall({ tool, args: isObject(args.args) ? args.args : {}, outcome: "refused: factory tool" });
          throw new ProductCallError("factory_tool", `${tool} is the factory's own tool; the app never calls it`);
        }
        if (isMoneyTool(tool)) throw new ProductCallError("use_money", `${tool} moves money: call ctx.money, not ctx.world`);
        const key = typeof args.idempotencyKey === "string" && args.idempotencyKey ? args.idempotencyKey : undefined;
        return worldCall(scope, tool, isObject(args.args) ? args.args : {}, key);
      }
      case "money": {
        const tool = String(args.tool ?? "");
        const key = typeof args.idempotencyKey === "string" ? args.idempotencyKey : "";
        if (guard.killed(scope.run_id)) {
          scope.tools?.recordWorldCall({ tool, args: isObject(args.args) ? args.args : {}, outcome: "refused: kill switch on" });
          logger.event("money_refused_killed", { run_id: scope.run_id, tool, ref: scope.ref, version: scope.version });
          throw new ProductCallError("killed", "the kill switch is on: no money moves");
        }
        if (!key) throw new ProductCallError("needs_key", `${tool}: a money call needs an idempotency key`);
        return worldCall(scope, tool, isObject(args.args) ? args.args : {}, key);
      }
      case "killed":
        return guard.killed(scope.run_id);
      case "read":
        return read(scope, { system: String(args.system ?? ""), user: String(args.user ?? ""), schema: isObject(args.schema) ? args.schema : {} });
      case "state_get":
        return memory.get("product_state", stateKey(args.key));
      case "state_put":
        memory.put("product_state", stateKey(args.key), args.value ?? null);
        return true;
      case "log":
        logger.event("product_log", { run_id: scope.run_id, product_id: scope.product_id, version: scope.version, ref: scope.ref, product_event: String(args.event ?? ""), ...(isObject(args.fields) ? args.fields : {}) });
        return true;
      default:
        throw new ProductCallError("unknown_op", String(op));
    }
  };
}
