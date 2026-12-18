/**
 * The runtime connection: messages between the harness and a version process, over Node's IPC
 * channel (child_process.fork). JSON only.
 *
 *   harness → version: deliver, webhook, health, rpc_reply, stop
 *   version → harness: ready | load_failed, done, health_reply, rpc
 *
 * An `rpc` names the delivery or webhook it is for (`for`), so the harness knows the run, product
 * and request each world or model call belongs to.
 */
import type { ProductDelivery, ProductResult, ProductWebhook, WebhookResult } from "./product-api.js";

export interface WireError {
  code: string;
  message: string;
}

export type RpcOp = "world" | "money" | "killed" | "read" | "state_get" | "state_put" | "log";

export type ToVersion =
  | { t: "deliver"; id: string; delivery: ProductDelivery }
  | { t: "webhook"; id: string; event: ProductWebhook; run_id: string | null; product_id: string }
  | { t: "health"; id: string }
  | { t: "rpc_reply"; id: string; ok: true; value: unknown }
  | { t: "rpc_reply"; id: string; ok: false; error: WireError }
  | { t: "stop" };

export type FromVersion =
  | { t: "ready"; version: string; kinds: string[]; webhooks: string[] }
  | { t: "load_failed"; error: WireError }
  | { t: "done"; id: string; ok: true; value: ProductResult | WebhookResult }
  | { t: "done"; id: string; ok: false; error: WireError }
  | { t: "health_reply"; id: string; ok: boolean; detail?: string }
  | { t: "rpc"; id: string; for: string; op: RpcOp; args: Record<string, unknown> };
