/**
 * The order flow (spec, Modules 3): the front door's `submit_order` and `order_status`.
 *
 * Guide:
 *   submit_order  order_id, run_id, kind (new_product | change), client_name, request_text, world,
 *                 virtual_now (product_id for change, model_gateway)
 *                 → accepted (bool) (product_id, message). 10 s; idempotent on order_id.
 *   order_status  order_id → state (queued | discovering | building | testing | deploying | live |
 *                 failed) (stage, note, release — string, e.g. "1.0.0", not an object). 5 s.
 *
 * - `submit_order` only checks and records the order, then answers. The work runs in the
 *   background (the build job), so the answer comes back in well under 10 s.
 * - "The same order_id twice is one order", within one run: the first answer is stored in memory
 *   under run_id + order_id, and a repeat in the same run gets it back without starting anything.
 *   A new run with the same order_id is a new order (src/run-scope.ts).
 * - Order records, tokens and the app client are kept per run. `order_status` finds the order by
 *   the item's run_id (CallContext.runId), else by the run that last sent that order_id.
 * - The two world tokens are stored apart: the factory token per order (for the harness), the
 *   app token per product (for the refund desk). `appAccess` is the only way to the app token,
 *   and it never hands out the factory token.
 * - Guard (guide): "during Check contract, world.mcp_url is synthetic, so guard background world
 *   calls on mcp_url.startswith("https://")". A non-https order never reaches the build job.
 */
import { ToolError, type ToolHandler } from "./front-door.js";
import type { Logger } from "./log.js";
import type { Memory } from "./memory.js";
import { runKey } from "./run-scope.js";
import { createWorldClient, type WorldClient, type WorldConnection } from "./world-client.js";

export const ORDER_STATES = ["queued", "discovering", "building", "testing", "deploying", "live", "failed"] as const;
export type OrderState = (typeof ORDER_STATES)[number];
export type OrderKind = "new_product" | "change";

/** One world token with the door it opens. The refund desk only ever gets the "app" one. */
export interface WorldAccess {
  role: "factory" | "app";
  mcpUrl: string;
  token: string;
  expiresAt?: string;
}

/** What the harness keeps about an order (no tokens: those are stored apart). */
export interface OrderRecord {
  order_id: string;
  run_id: string;
  kind: OrderKind;
  product_id: string;
  client_name: string;
  request_text: string;
  virtual_now: string;
  mcp_url: string;
  expires_at?: string;
  received_at: string;
  state: OrderState;
  stage?: string;
  note?: string;
  release?: string;
}

export interface StatusUpdate {
  stage?: string;
  note?: string;
  release?: string;
}

/** What the background job gets: the order, the factory token, and a way to report progress. */
export interface BuildContext {
  order: Readonly<OrderRecord>;
  factory: WorldAccess;
  setState(state: OrderState, update?: StatusUpdate): void;
}

export type BuildJob = (ctx: BuildContext) => Promise<void>;

/**
 * Used only when no build job is given (tests). The real one is src/build-job.ts. It does no
 * world calls and ends `failed`, so order_status never claims a release that was not made.
 */
export const stubBuildJob: BuildJob = async ({ setState }) => {
  setState("failed", { stage: "build", note: "no build job configured" });
};

/**
 * DEFAULT: a synthetic world (Check contract) has nothing to build, so the order goes straight to
 * `live` with release "1.0.0" ("1.1.0" for a change), and no world call is made.
 */
const SYNTHETIC_RELEASE: Record<OrderKind, string> = { new_product: "1.0.0", change: "1.1.0" };

export interface OrderFlowOptions {
  memory: Memory;
  logger: Logger;
  buildJob?: BuildJob;
  /** Opens a world session for a token; needed for `appClient`. */
  connect?: (access: WorldAccess) => Promise<WorldConnection>;
  /** Called for every accepted order (e.g. to mark a run active until its expires_at). */
  onOrder?: (o: { run_id: string; order_id: string; kind: string; expires_at: string | null }) => void;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown) => (typeof v === "string" ? v : undefined);

type Checked =
  | { ok: true; order: Omit<OrderRecord, "received_at" | "state">; world: Record<string, unknown> }
  | { ok: false; problems: string[] };

/** Checks the fields from the guide's table. */
function checkSubmitOrder(args: Record<string, unknown>): Checked {
  const problems: string[] = [];
  for (const f of ["order_id", "run_id", "client_name", "request_text", "virtual_now"]) {
    if (typeof args[f] !== "string" || (f !== "request_text" && args[f] === "")) problems.push(`${f} must be a string`);
  }
  const kind = args.kind;
  if (kind !== "new_product" && kind !== "change") problems.push(`kind must be "new_product" or "change"`);
  if (kind === "change" && !str(args.product_id)) problems.push("product_id is required for a change order");
  const world = args.world;
  if (!isObject(world)) problems.push("world must be an object");
  else if (!str(world.mcp_url)) problems.push("world.mcp_url must be a string");
  if (problems.length > 0) return { ok: false, problems };

  const w = world as Record<string, unknown>;
  const orderId = args.order_id as string;
  return {
    ok: true,
    world: w,
    order: {
      order_id: orderId,
      run_id: args.run_id as string,
      kind: kind as OrderKind,
      // DEFAULT: a new product's id is its order_id (the guide's own default for product_id).
      product_id: kind === "change" ? (args.product_id as string) : orderId,
      client_name: args.client_name as string,
      request_text: args.request_text as string,
      virtual_now: args.virtual_now as string,
      mcp_url: w.mcp_url as string,
      expires_at: str(w.expires_at),
    },
  };
}

export function createOrderFlow(opts: OrderFlowOptions) {
  const { memory, logger } = opts;
  const buildJob = opts.buildJob ?? stubBuildJob;
  const jobs = new Set<Promise<void>>();
  const appClients = new Map<string, { token: string; client: WorldClient }>();

  const loadOrder = (runId: string, orderId: string) => memory.get<OrderRecord>("order", runKey(runId, orderId));
  /** The run that last sent this order_id (for order_status without a run_id). */
  const latestRun = (orderId: string) => memory.get<string>("order_latest_run", orderId);
  const latestProductRun = (productId: string) => memory.get<string>("product_latest_run", productId);

  const setState = (runId: string, orderId: string, state: OrderState, update: StatusUpdate = {}) => {
    const order = loadOrder(runId, orderId);
    if (!order) return;
    const next: OrderRecord = { ...order, state, ...update };
    memory.put("order", runKey(runId, orderId), next);
    logger.event("order_state", { order_id: orderId, run_id: runId, state, ...update });
  };

  const startJob = (order: OrderRecord, factory: WorldAccess) => {
    const job = (async () => {
      try {
        await buildJob({
          order: Object.freeze({ ...order }),
          factory,
          setState: (state, update) => setState(order.run_id, order.order_id, state, update),
        });
      } catch (err) {
        logger.event("order_job_failed", { order_id: order.order_id, run_id: order.run_id, error: String(err) });
        setState(order.run_id, order.order_id, "failed", { note: `background job failed: ${String(err).slice(0, 300)}` });
      }
    })();
    jobs.add(job);
    void job.finally(() => jobs.delete(job));
  };

  const submitOrder: ToolHandler = async (args) => {
    const checked = checkSubmitOrder(args);
    if (!checked.ok) {
      // DEFAULT: a malformed order is answered accepted: false and not stored, so a corrected
      // retry with the same order_id is still taken.
      logger.event("order_refused", { order_id: args.order_id ?? null, problems: checked.problems });
      return { accepted: false, message: `Order refused: ${checked.problems.join("; ")}` };
    }
    const { order: fields, world } = checked;

    const { answer, repeat } = await memory.once("order_id", runKey(fields.run_id, fields.order_id), async () => {
      const order: OrderRecord = { ...fields, received_at: new Date().toISOString(), state: "queued" };
      memory.put("order", runKey(order.run_id, order.order_id), order);
      memory.put("order_latest_run", order.order_id, order.run_id);
      memory.put("product_latest_run", order.product_id, order.run_id);

      // The two tokens, stored apart (never in the order record and never logged).
      const factory: WorldAccess = {
        role: "factory",
        mcpUrl: order.mcp_url,
        token: str(world.factory_token) ?? "",
        expiresAt: order.expires_at,
      };
      memory.put("world_access.factory", runKey(order.run_id, order.order_id), factory);
      if (str(world.app_token)) {
        const app: WorldAccess = {
          role: "app",
          mcpUrl: order.mcp_url,
          token: world.app_token as string,
          expiresAt: order.expires_at,
        };
        memory.put("world_access.app", runKey(order.run_id, order.product_id), app);
      }

      const synthetic = !order.mcp_url.startsWith("https://");
      logger.event("order_received", {
        order_id: order.order_id,
        run_id: order.run_id,
        kind: order.kind,
        product_id: order.product_id,
        client_name: order.client_name,
        virtual_now: order.virtual_now,
        mcp_url: order.mcp_url,
        expires_at: order.expires_at ?? null,
        has_factory_token: Boolean(factory.token),
        has_app_token: Boolean(str(world.app_token)),
        synthetic_world: synthetic,
      });
      opts.onOrder?.({ run_id: order.run_id, order_id: order.order_id, kind: order.kind, expires_at: order.expires_at ?? null });

      if (synthetic) {
        // A synthetic world (Check contract) has nothing to build or switch: no world call, no process.
        setState(order.run_id, order.order_id, "live", {
          release: SYNTHETIC_RELEASE[order.kind],
          note: "synthetic world (Check contract): background world calls skipped",
        });
      } else {
        startJob(order, factory);
      }

      const message =
        order.kind === "change"
          ? `Change order ${order.order_id} accepted for product ${order.product_id}.`
          : `Order ${order.order_id} accepted; work runs in the background.`;
      return { accepted: true, product_id: order.product_id, message };
    });

    if (repeat) {
      logger.event("order_repeat", { order_id: fields.order_id, run_id: fields.run_id, note: "same run_id + order_id: first answer returned, nothing started" });
    }
    return answer;
  };

  const orderStatus: ToolHandler = async (args, ctx) => {
    const orderId = str(args.order_id);
    if (!orderId) throw new ToolError("invalid_arguments", "order_id must be a string");
    const runId = ctx?.runId ?? str(args.run_id) ?? latestRun(orderId);
    const order = runId ? loadOrder(runId, orderId) : undefined;
    if (!order) throw new ToolError("unknown_order", `No order with order_id ${JSON.stringify(orderId)}`);
    const out: Record<string, unknown> = { state: order.state };
    if (order.stage !== undefined) out.stage = order.stage;
    if (order.note !== undefined) out.note = order.note;
    if (order.release !== undefined) out.release = order.release;
    return out;
  };

  return {
    tools: { submit_order: submitOrder, order_status: orderStatus } satisfies Record<string, ToolHandler>,
    /** The refund desk's door to the live services: the app token only. */
    appAccess(productId: string, runId: string | undefined = latestProductRun(productId)): WorldAccess | undefined {
      const access = runId ? memory.get<WorldAccess>("world_access.app", runKey(runId, productId)) : undefined;
      return access?.role === "app" ? access : undefined;
    },
    /**
     * The refund desk's world client: built from the app token only, one per product. There is
     * no way to get a factory-token client from here.
     */
    appClient(productId: string, runId: string | undefined = latestProductRun(productId)): WorldClient | undefined {
      const access = runId ? memory.get<WorldAccess>("world_access.app", runKey(runId, productId)) : undefined;
      if (access?.role !== "app" || !opts.connect || !runId) return undefined;
      const cacheKey = runKey(runId, productId);
      const cached = appClients.get(cacheKey);
      if (cached && cached.token === access.token) return cached.client;
      const client = createWorldClient({ access, connect: opts.connect, logger, context: { product_id: productId, run_id: runId } });
      appClients.set(cacheKey, { token: access.token, client });
      return client;
    },
    /** Resolves when no background job is running (for tests and shutdown). */
    async idle(): Promise<void> {
      while (jobs.size > 0) await Promise.all([...jobs]);
    },
  };
}

export type OrderFlow = ReturnType<typeof createOrderFlow>;
