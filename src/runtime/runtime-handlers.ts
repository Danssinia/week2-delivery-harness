/**
 * Plugs the version manager into the front door (plan piece 2): `deliver` (src/deliver.ts) and the
 * webhook handler (src/webhook.ts) call these, exactly as they call the Halden refund desk. Every
 * kind goes to the product's live version; the answer carries the version that served it.
 *
 * Exactly once is kept where it already was: `deliver` stores the first answer per run and
 * request_id; the webhook handler stores the first outcome per webhook-id; world calls with an
 * idempotency key are made at most once per run by the harness ops.
 */
import type { Delivery, DeliveryHandlers, DeliveryTools, HandlerResult, WorldCallRecord } from "../deliver.js";
import type { WebhookEvent, WebhookOutcome } from "../refund-desk.js";
import { runKey } from "../run-scope.js";
import type { VersionManager } from "./versions.js";

export interface RuntimeHandlers extends DeliveryHandlers {
  other(d: Delivery, t: DeliveryTools): Promise<HandlerResult>;
  webhook(ev: WebhookEvent): Promise<WebhookOutcome>;
}

export function createRuntimeHandlers(manager: VersionManager): RuntimeHandlers {
  async function serve(d: Delivery, t: DeliveryTools): Promise<HandlerResult> {
    const { result, served_by_version } = await manager.deliver(
      runKey(d.run_id, d.product_id),
      { run_id: d.run_id ?? null, product_id: d.product_id, request_id: d.request_id, kind: d.kind, virtual_now: d.virtual_now, payload: d.payload },
      { deadlineWallMs: d.deadlineWallMs, tools: t },
    );
    return { status: result.status, summary: String(result.summary ?? ""), served_by_version };
  }

  return {
    ticketCreated: serve,
    schedule: (_name, d, t) => serve(d, t),
    other: serve,
    async webhook(ev) {
      const calls: WorldCallRecord[] = [];
      const tools: DeliveryTools = { recordWorldCall: (c) => calls.push({ at: new Date().toISOString(), ...c }) };
      // Webhooks name no product: the run's live product gets them (one product per run).
      const [key] = manager.productKeysForRun(ev.runId);
      if (!key) return { outcome: "no_live_product", detail: "no product is live in this run", world_calls: calls };
      const productId = key.slice(key.indexOf("/") + 1);
      const r = await manager.webhook(key, { type: ev.type, webhook_id: ev.webhookId, timestamp: ev.timestamp, data: ev.data }, ev.runId ?? null, productId, tools);
      return { outcome: r.outcome, detail: [r.detail, `served by ${r.served_by_version}`].filter(Boolean).join("; "), world_calls: calls };
    },
  };
}
