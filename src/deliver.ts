/**
 * The front door's `deliver` tool and the delivery log (spec, Modules 8 and 10).
 *
 * Guide:
 *   deliver  product_id, request_id, kind, virtual_now, payload
 *            → request_id, status (handled | deferred | rejected) (served_by_version,
 *              summary ≤ 2,000 chars). 60 s default (scenario max 300 s); retried once on
 *              network/timeout with same request_id; idempotent on request_id.
 *
 * - "The same request_id twice returns the first result and changes nothing", within one run: the
 *   first answer is stored in memory under run_id + request_id (the item's top-level run_id); a
 *   repeat in the same run gets it back, runs no handler and writes no delivery record. A new run
 *   with the same request_id is served again (src/run-scope.ts).
 * - A re-send under a new request_id names the original in `payload.repeat_of` (factory-contract-
 *   check run: {"order_id":"CKO-1","repeat_of":"CK-1","ticket_id":"CK-1"}). It gets the original's
 *   stored decision (status, summary, version) under its own request_id, runs no handler and makes
 *   no world call ("the same decision when a request is sent again"). The original is looked up in
 *   the same run only. If it is unknown there, the delivery is served as new.
 * - Routing by kind: `ticket.created` → the ticket handler; `schedule.<name>` → the schedule
 *   handler. Both are stubs here; ticket 13 adds the real refund desk.
 * - `served_by_version` is the live version when the delivery is taken (src/live-version.ts).
 * - One delivery record per delivery served, in the shape Final 3's `deliveries/` needs ("each
 *   delivery your harness served, with its request id, the version that served it, its status and
 *   its time"), plus the world calls it made.
 */
import { ToolError, type CallContext, type ToolHandler } from "./front-door.js";
import { liveVersion } from "./live-version.js";
import type { Logger } from "./log.js";
import type { Memory } from "./memory.js";
import { runKey } from "./run-scope.js";
import { HALDEN_TICKET_TOOLS, missingTools, worldTools } from "./world-tools.js";

export type DeliveryStatus = "handled" | "deferred" | "rejected";

/** Guide: summary ≤ 2,000 chars. */
export const MAX_SUMMARY_CHARS = 2_000;

export interface Delivery {
  /** The Sim Hours run (the inbox item's run_id). Decisions, approvals and idempotency keys use it. */
  run_id?: string;
  product_id: string;
  request_id: string;
  kind: string;
  virtual_now: string;
  payload: Record<string, unknown>;
  /** The live version this delivery is served by. */
  served_by_version: string;
  /** When the answer is due (epoch ms), if the inbox item said. */
  deadlineWallMs?: number;
}

/** One world call made while serving a delivery, for the delivery log. */
export interface WorldCallRecord {
  tool: string;
  args?: Record<string, unknown>;
  outcome: string;
  at: string;
}

/** What a kind handler gets besides the delivery: a place to note each world call it makes. */
export interface DeliveryTools {
  recordWorldCall(call: Omit<WorldCallRecord, "at"> & { at?: string }): void;
}

export interface HandlerResult {
  status: DeliveryStatus;
  summary: string;
}

export interface DeliveryHandlers {
  ticketCreated(d: Delivery, t: DeliveryTools): Promise<HandlerResult>;
  /** `name` is what follows "schedule.", e.g. "packing_report". */
  schedule(name: string, d: Delivery, t: DeliveryTools): Promise<HandlerResult>;
}

/**
 * Placeholders until ticket 13 (the refund desk). They make no world call.
 *
 * A ticket is never answered `handled` here: nothing was done for it. It is `deferred` with a
 * summary saying a person must take it (DEFAULT). When the world's tool list is known and lacks a
 * tool the refund desk needs, the summary and the log name the missing tools.
 */
export function createStubHandlers(memory?: Memory, logger?: Logger): DeliveryHandlers {
  return {
    async ticketCreated(d) {
      const missing = memory ? missingTools(worldTools(memory, runKey(d.run_id, d.product_id)), HALDEN_TICKET_TOOLS) : [];
      if (missing.length) logger?.event("tools_missing", { product_id: d.product_id, request_id: d.request_id, missing });
      const ticket = typeof d.payload.ticket_id === "string" ? ` ${d.payload.ticket_id}` : "";
      return {
        status: "deferred",
        summary:
          `Ticket${ticket} not decided: the refund desk is not built yet (ticket 13), so no money moved and a person must take it (with_person).` +
          (missing.length ? ` The world also lacks tools it needs: ${missing.join(", ")}.` : ""),
      };
    },
    // DEFAULT (spec, Refund desk): Halden Trail names no scheduled job; answer handled, log it,
    // take no action.
    async schedule(name) {
      return { status: "handled", summary: `Scheduled job "${name}" noted; no action taken.` };
    },
  };
}

export const stubHandlers: DeliveryHandlers = createStubHandlers();

/** One line of the delivery log. */
export interface DeliveryRecord {
  run_id: string | null;
  request_id: string;
  product_id: string;
  kind: string;
  served_by_version: string;
  status: DeliveryStatus;
  /** Wall-clock time the answer was ready (ISO). */
  time: string;
  virtual_now: string;
  message_id: string | null;
  handle_ms: number;
  summary: string;
  world_calls: WorldCallRecord[];
  /** Set when this delivery re-sent an earlier one (payload.repeat_of) and reused its decision. */
  repeat_of?: string;
}

/** What `deliver` answers. */
interface DeliverAnswer {
  request_id: string;
  status: DeliveryStatus;
  served_by_version: string;
  summary: string;
}

export interface DeliverOptions {
  memory: Memory;
  logger: Logger;
  handlers?: DeliveryHandlers;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function shorten(summary: string): string {
  return summary.length <= MAX_SUMMARY_CHARS ? summary : summary.slice(0, MAX_SUMMARY_CHARS - 1) + "…";
}

export function createDeliver(opts: DeliverOptions): ToolHandler {
  const { memory, logger } = opts;
  const handlers = opts.handlers ?? createStubHandlers(memory, logger);

  async function serve(args: Record<string, unknown>, ctx: CallContext, requestId: string) {
    const started = Date.now();
    const served_by_version = liveVersion(memory, runKey(ctx.runId, String(args.product_id ?? ""))).version;
    const worldCalls: WorldCallRecord[] = [];
    const tools: DeliveryTools = {
      recordWorldCall: (c) => worldCalls.push({ at: new Date().toISOString(), ...c }),
    };

    const problems: string[] = [];
    for (const f of ["product_id", "kind", "virtual_now"]) {
      if (typeof args[f] !== "string" || args[f] === "") problems.push(`${f} must be a string`);
    }
    if (!isObject(args.payload)) problems.push("payload must be an object");

    const d: Delivery = {
      run_id: ctx.runId,
      product_id: String(args.product_id ?? ""),
      request_id: requestId,
      kind: String(args.kind ?? ""),
      virtual_now: String(args.virtual_now ?? ""),
      payload: isObject(args.payload) ? args.payload : {},
      served_by_version,
      deadlineWallMs: ctx.deadlineWallMs,
    };

    let result: HandlerResult;
    if (problems.length > 0) {
      // DEFAULT: a malformed delivery is answered `rejected` (and remembered like any other).
      result = { status: "rejected", summary: `Delivery refused: ${problems.join("; ")}` };
    } else if (d.kind === "ticket.created") {
      result = await handlers.ticketCreated(d, tools);
    } else if (d.kind.startsWith("schedule.") && d.kind.length > "schedule.".length) {
      result = await handlers.schedule(d.kind.slice("schedule.".length), d, tools);
    } else {
      // DEFAULT: a kind the guide does not name is answered `rejected`, with no action.
      result = { status: "rejected", summary: `Unknown delivery kind ${JSON.stringify(d.kind)}; no action taken.` };
    }

    const summary = shorten(result.summary);
    const record: DeliveryRecord = {
      run_id: ctx.runId ?? null,
      request_id: requestId,
      product_id: d.product_id,
      kind: d.kind,
      served_by_version,
      status: result.status,
      time: new Date().toISOString(),
      virtual_now: d.virtual_now,
      message_id: ctx.messageId ?? null,
      handle_ms: Date.now() - started,
      summary,
      world_calls: worldCalls,
    };
    logger.delivery(record as unknown as Record<string, unknown>);

    return { request_id: requestId, status: result.status, served_by_version, summary };
  }

  /** A re-send (payload.repeat_of): the original's decision under the new request_id. */
  async function reuse(args: Record<string, unknown>, ctx: CallContext, requestId: string, original: string, first: DeliverAnswer) {
    logger.event("delivery_repeat_of", { request_id: requestId, repeat_of: original, status: first.status, note: "original decision reused, nothing done" });
    const record: DeliveryRecord = {
      run_id: ctx.runId ?? null,
      request_id: requestId,
      product_id: String(args.product_id ?? ""),
      kind: String(args.kind ?? ""),
      served_by_version: first.served_by_version,
      status: first.status,
      time: new Date().toISOString(),
      virtual_now: String(args.virtual_now ?? ""),
      message_id: ctx.messageId ?? null,
      handle_ms: 0,
      summary: first.summary,
      world_calls: [],
      repeat_of: original,
    };
    logger.delivery(record as unknown as Record<string, unknown>);
    return { ...first, request_id: requestId };
  }

  return async (args, ctx) => {
    const requestId = args.request_id;
    if (typeof requestId !== "string" || requestId === "") {
      throw new ToolError("invalid_arguments", "request_id must be a string");
    }
    const { answer, repeat } = await memory.once("request_id", runKey(ctx.runId, requestId), () => {
      const original = isObject(args.payload) ? args.payload.repeat_of : undefined;
      if (typeof original === "string" && original !== "" && original !== requestId) {
        const first = memory.firstAnswer<DeliverAnswer>("request_id", runKey(ctx.runId, original));
        if (first) return reuse(args, ctx, requestId, original, first);
        logger.event("delivery_repeat_of_unknown", { request_id: requestId, repeat_of: original, note: "original not seen; served as new" });
      }
      return serve(args, ctx, requestId);
    });
    if (repeat) {
      logger.event("delivery_repeat", {
        request_id: requestId,
        run_id: ctx.runId ?? null,
        message_id: ctx.messageId ?? null,
        note: "same run_id + request_id: first answer returned, nothing done",
      });
    }
    return answer;
  };
}
