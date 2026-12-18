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
import { withCallContext } from "../model-router.js";
import { runKey } from "../run-scope.js";
import type { ReaderModel } from "../ticket-reader.js";
import type { WorldClient } from "../world-client.js";
import { ProductCallError, type ReadResult } from "./product-api.js";
import type { RpcOp } from "./protocol.js";

/** Tools that move money, by name. Conservative: when in doubt a tool counts as money. */
export const MONEY_TOOL = /refund|credit|charge|payout|payment|capture|transfer|compensat|discount|voucher|coupon|reimburs/i;
export const isMoneyTool = (tool: string) => MONEY_TOOL.test(tool);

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
}

export type HarnessOps = (op: RpcOp, args: Record<string, unknown>, scope: OpScope) => Promise<unknown>;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function createHarnessOps(o: HarnessOpsOptions): HarnessOps {
  const { memory, logger, guard, models, readTimeoutMs = 20_000 } = o;

  async function worldCall(scope: OpScope, tool: string, args: Record<string, unknown>, key: string | undefined) {
    const client = o.client(scope.run_id, scope.product_id);
    if (!client) throw new ProductCallError("no_world", "no live services for this run and product");
    const call = async () => {
      try {
        const r = await client.call(tool, args, key ? { idempotencyKey: key } : {});
        scope.tools?.recordWorldCall({ tool, args, outcome: "ok" });
        return r;
      } catch (err) {
        scope.tools?.recordWorldCall({ tool, args, outcome: `error: ${String((err as Error).message).slice(0, 200)}` });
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
    if (models.length === 0) return { ok: false, reason: "no_model" };
    const failures: string[] = [];
    return withCallContext({ run_id: scope.run_id, product_id: scope.product_id, ref: scope.ref, purpose: "product_read" }, async () => {
      for (const m of models) {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), readTimeoutMs);
        try {
          const text = await Promise.race([
            m.generate(req, ctrl.signal),
            new Promise<never>((_, rej) => ctrl.signal.addEventListener("abort", () => rej(new Error("timeout")))),
          ]);
          const body = text.trim().replace(/^```(?:json)?\s*|\s*```$/g, "");
          return { ok: true as const, value: JSON.parse(body), model: m.name };
        } catch (err) {
          failures.push(`${m.name}: ${String((err as Error).message).slice(0, 120)}`);
        } finally {
          clearTimeout(timer);
        }
      }
      return { ok: false as const, reason: `no model answered: ${failures.join("; ")}`.slice(0, 1_000) };
    });
  }

  return async (op, args, scope) => {
    const stateKey = (k: unknown) => runKey(scope.run_id, `${scope.product_id}:${String(k)}`);
    switch (op) {
      case "world": {
        const tool = String(args.tool ?? "");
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
