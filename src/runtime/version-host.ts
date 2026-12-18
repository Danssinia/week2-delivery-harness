/**
 * A version process: loads one product module at one commit and serves it over the runtime
 * connection (src/runtime/protocol.ts). Started by the version manager with
 *   node --import tsx src/runtime/version-host.ts <module path> <version>
 * and an environment with no secrets (no keys, no tokens).
 *
 * Everything the product needs from outside goes back to the harness as an `rpc`.
 */
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  ProductCallError,
  type Product,
  type ProductContext,
  type ProductDelivery,
  type ProductWebhook,
  type ReadResult,
} from "./product-api.js";
import type { FromVersion, RpcOp, ToVersion, WireError } from "./protocol.js";

const [modulePath, version = "0.0.0"] = process.argv.slice(2);

const send = (m: FromVersion) => process.send?.(m);
const wire = (err: unknown): WireError =>
  err instanceof ProductCallError
    ? { code: err.code, message: err.message }
    : { code: "product_error", message: String((err as Error)?.stack ?? err).slice(0, 2_000) };

let seq = 0;
const waiting = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

function rpc(forId: string, op: RpcOp, args: Record<string, unknown>): Promise<unknown> {
  const id = `r${++seq}`;
  return new Promise((res, rej) => {
    waiting.set(id, { resolve: res, reject: rej });
    send({ t: "rpc", id, for: forId, op, args });
  });
}

function contextFor(forId: string, runId: string | null, productId: string): ProductContext {
  return {
    version,
    run_id: runId,
    product_id: productId,
    world: (tool, args = {}, idempotencyKey) => rpc(forId, "world", { tool, args, idempotencyKey }) as Promise<Record<string, unknown>>,
    money: (tool, args, idempotencyKey) => rpc(forId, "money", { tool, args, idempotencyKey }) as Promise<Record<string, unknown>>,
    killed: () => rpc(forId, "killed", {}) as Promise<boolean>,
    read: (req) => rpc(forId, "read", req as unknown as Record<string, unknown>) as Promise<ReadResult>,
    state: {
      get: <T>(key: string) => rpc(forId, "state_get", { key }) as Promise<T | undefined>,
      put: async (key, value) => {
        await rpc(forId, "state_put", { key, value });
      },
    },
    log: (event, fields = {}) => {
      void rpc(forId, "log", { event, fields }).catch(() => {});
    },
    idempotencyKey: (...parts) => {
      if (parts.length === 0) throw new ProductCallError("bad_key", "an idempotency key needs at least one part");
      return [runId || "no-run", ...parts.map(String)].join(":");
    },
  };
}

function pick<T>(table: Record<string, T> | undefined, kind: string): T | undefined {
  if (!table) return undefined;
  return table[kind] ?? (kind.startsWith("schedule.") ? table["schedule.*"] : undefined) ?? table["*"];
}

async function main() {
  let product: Product;
  try {
    if (!modulePath) throw new Error("no product module path given");
    const mod = (await import(pathToFileURL(resolve(modulePath)).href)) as { product?: Product; default?: Product };
    product = (mod.product ?? mod.default) as Product;
    if (!product || typeof product.handlers !== "object") throw new Error("the module exports no `product` with `handlers`");
  } catch (err) {
    send({ t: "load_failed", error: wire(err) });
    setTimeout(() => process.exit(1), 50);
    return;
  }

  process.on("message", async (raw: unknown) => {
    const m = raw as ToVersion;
    switch (m.t) {
      case "rpc_reply": {
        const w = waiting.get(m.id);
        if (!w) return;
        waiting.delete(m.id);
        if (m.ok) w.resolve(m.value);
        else w.reject(new ProductCallError(m.error.code, m.error.message));
        return;
      }
      case "health": {
        try {
          const ok = product.health ? await product.health() : true;
          send({ t: "health_reply", id: m.id, ok: ok !== false });
        } catch (err) {
          send({ t: "health_reply", id: m.id, ok: false, detail: wire(err).message });
        }
        return;
      }
      case "deliver": {
        const d: ProductDelivery = m.delivery;
        const handler = pick(product.handlers, d.kind);
        if (!handler) {
          send({ t: "done", id: m.id, ok: true, value: { status: "rejected", summary: `This app has no handler for kind ${JSON.stringify(d.kind)}; no action taken.` } });
          return;
        }
        try {
          const value = await handler(d, contextFor(m.id, d.run_id, d.product_id));
          send({ t: "done", id: m.id, ok: true, value });
        } catch (err) {
          send({ t: "done", id: m.id, ok: false, error: wire(err) });
        }
        return;
      }
      case "webhook": {
        const ev: ProductWebhook = m.event;
        const handler = pick(product.webhooks, ev.type);
        if (!handler) {
          send({ t: "done", id: m.id, ok: true, value: { outcome: "ignored", detail: `no handler for ${ev.type}` } });
          return;
        }
        try {
          const value = await handler(ev, contextFor(m.id, m.run_id, m.product_id));
          send({ t: "done", id: m.id, ok: true, value });
        } catch (err) {
          send({ t: "done", id: m.id, ok: false, error: wire(err) });
        }
        return;
      }
      case "stop":
        process.exit(0);
    }
  });
  process.on("disconnect", () => process.exit(0));

  send({ t: "ready", version, kinds: Object.keys(product.handlers), webhooks: Object.keys(product.webhooks ?? {}) });
}

void main();
