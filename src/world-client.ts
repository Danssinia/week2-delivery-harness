/**
 * The world client (spec, Modules 5): the only module that talks to `world.mcp_url`.
 *
 * - One client per token. The harness's build job gets a factory-token client; the refund desk
 *   gets an app-token client (order-flow's `appClient`), never the factory one.
 *   Guide: "authenticate with Authorization: Bearer <factory_token> (discovery, practice
 *   services, release calls) or Authorization: Bearer <app_token> (live services in Phase 2)".
 * - Every call that changes something carries an `idempotency_key` (guide: "every mutating call
 *   takes idempotency_key"). The caller chooses the key (e.g. ticket + line + action), because
 *   only the caller knows what makes two calls "the same"; a mutating call without one is refused
 *   here, before anything is sent.
 * - 503s and network failures (fetch failed, timeouts, MCP -32001; run 2's TK-121/TK-122) are
 *   retried with short pauses, inside a time budget, with the same arguments (and so the same
 *   idempotency key). Sam: "the help desk sometimes returns 503, so retry."
 * - Every reply is unwrapped here, in one place (`parse`): the world answers
 *   `{ok, data, error, grade}` (seen in the factory-contract-check run, 2026-12-16). `ok: false` is
 *   a WorldError with the error's code and message; otherwise the caller gets `data`. App services
 *   wrap `data` once more as `{status, replayed, response, tool}` (Halden run 1): the caller gets
 *   `response`; `status: "unavailable"` is a retryable 503; any other non-"ok" status an error.
 * - Every call is logged (tool, outcome, time), never the token, and every raw reply goes to
 *   `world-replies.jsonl` with secrets masked, so we can always see what came back.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Logger } from "./log.js";
import type { WorldAccess } from "./order-flow.js";

/**
 * World tools that change something, so they must carry an `idempotency_key`. From the guide's
 * two service lists (the generic one and Halden Trail's). `mark_build_complete` and
 * `report_change_live` are idempotent per run on the world's side and take no key.
 */
export const MUTATING_TOOLS = new Set([
  // help desk
  "helpdesk_reply",
  "helpdesk_note",
  "helpdesk_set_status",
  "helpdesk_merge",
  // payments and orders
  "payments_refund",
  "payments_credit",
  "payments_issue_credit",
  "payments_exchange",
  "payments_replacement",
  "payments_label",
  "orders_update_address",
  "subscription_skip",
  "subscription_pause",
  "subscription_cancel",
  "subscription_swap",
  // team chat
  "teamchat_post",
  "teamchat_request_approval",
  // kitchen schedule
  "kitchen_file_packing_report",
]);

/** A tool answered with an error (e.g. tool_not_allowed, phase_closed, build_not_complete). */
export class WorldError extends Error {
  constructor(
    readonly tool: string,
    readonly code: string,
    message: string,
    readonly detail?: unknown,
  ) {
    super(`${tool}: ${code}: ${message}`);
  }
}

/** The raw MCP side: one session to the world with one token. Faked in tests. */
export interface WorldConnection {
  callTool(name: string, args: Record<string, unknown>, timeoutMs: number): Promise<RawToolResult>;
  listTools(): Promise<Array<{ name: string; inputSchema?: Record<string, unknown> }>>;
  close(): Promise<void>;
}

export interface RawToolResult {
  structuredContent?: unknown;
  content?: unknown;
  isError?: boolean;
}

export interface CallOptions {
  /** Required for a mutating tool; sent as `idempotency_key`. */
  idempotencyKey?: string;
  /** Total time for this call including 503 retries. Default 30 s. */
  budgetMs?: number;
  /** One attempt's timeout. Default: what is left of the budget. */
  attemptTimeoutMs?: number;
}

export interface WorldCallEvent {
  role: WorldAccess["role"];
  tool: string;
  outcome: string;
  attempts: number;
  ms: number;
  idempotency_key?: string;
}

export interface WorldClient {
  readonly role: WorldAccess["role"];
  call(tool: string, args?: Record<string, unknown>, opts?: CallOptions): Promise<Record<string, unknown>>;
  /** The world's tool list with input schemas (cached after the first call). */
  listTools(): Promise<Array<{ name: string; inputSchema?: Record<string, unknown> }>>;
  close(): Promise<void>;
}

/** DEFAULT: pauses between 503 retries (then the last one repeats), all inside the budget. */
export const RETRY_PAUSES_MS = [500, 1_000, 2_000, 4_000];
/** DEFAULT: one world call may take up to 30 s in all, retries included. */
export const DEFAULT_BUDGET_MS = 30_000;
/**
 * DEFAULT: the most time opening a world session may take inside one attempt. Before 2026-12-18 a
 * stuck connect waited the MCP SDK's own 60 s, past the call's whole budget, so it was never retried.
 */
export const CONNECT_TIMEOUT_MS = 20_000;

/** The reply's body: structuredContent, or the JSON in its first text content. */
function body(r: RawToolResult): { value: unknown; text?: string } {
  if (r.structuredContent !== undefined) return { value: r.structuredContent };
  if (Array.isArray(r.content)) {
    const text = (r.content.find((c: { type?: string }) => c?.type === "text") as { text?: string } | undefined)?.text;
    if (text !== undefined) {
      try {
        return { value: JSON.parse(text), text };
      } catch {
        return { value: { text }, text };
      }
    }
  }
  return { value: undefined };
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Is this the world's envelope `{ok, data, error, grade}`? */
function isEnvelope(v: unknown): v is { ok: boolean; data?: unknown; error?: unknown; grade?: unknown } {
  return isObj(v) && typeof v.ok === "boolean" && ("data" in v || "error" in v);
}

/**
 * The one place a world reply is read. Unwraps `{ok, data, error, grade}`: `ok: false` throws a
 * WorldError (code and message from `error`); `ok: true` returns `data` (an object; a list or a
 * plain value comes back as `{value}`). A reply without the envelope is read as before.
 */
export function parse(tool: string, r: RawToolResult): Record<string, unknown> {
  const { value: raw, text } = body(r);
  if (isEnvelope(raw)) {
    if (!raw.ok || r.isError) {
      const e = raw.error;
      const code = (isObj(e) && typeof e.code === "string" && e.code) || (typeof e === "string" && e) || "not_ok";
      const message = (isObj(e) && typeof e.message === "string" && e.message) || (typeof e === "string" ? e : JSON.stringify(e ?? raw));
      throw new WorldError(tool, code, message, raw);
    }
    const data = raw.data;
    if (isServiceReply(data)) return unwrapService(tool, data);
    if (isObj(data)) return data;
    return data === undefined || data === null ? {} : { value: data };
  }
  return parseLegacy(tool, r, raw, text);
}

/**
 * The app services' own wrapper inside `data` (seen in Halden run 1, 2026-12-16, on every help
 * desk, payments, team chat and policy tool): `{status, replayed, response, tool}`. Factory tools
 * (view, ask_person, mark_build_complete, report_change_live) answer without it.
 */
function isServiceReply(v: unknown): v is { status: string; replayed?: unknown; response?: unknown; tool?: unknown } {
  return isObj(v) && typeof v.status === "string" && "response" in v && ("replayed" in v || "tool" in v);
}

/**
 * `status: "ok"` → `response`. An outage comes inside an `ok: true` envelope as
 * `{status: "unavailable", response: {error: "service_unavailable", status: 503}}`: a retryable
 * WorldError `service_unavailable`. Any other status is a WorldError with the response's error.
 */
function unwrapService(tool: string, data: { status: string; response?: unknown }): Record<string, unknown> {
  const resp = data.response;
  const r = isObj(resp) ? resp : {};
  const outage =
    data.status === "unavailable" || r.status === 503 || r.error === "service_unavailable" || (isObj(r.error) && r.error.code === "service_unavailable");
  if (outage) throw new WorldError(tool, "service_unavailable", `${tool} is unavailable (503)`, data);
  if (data.status !== "ok") {
    const e = r.error;
    const code = (typeof e === "string" && e) || (isObj(e) && typeof e.code === "string" && e.code) || data.status;
    const message = (typeof r.message === "string" && r.message) || (isObj(e) && typeof e.message === "string" && e.message) || JSON.stringify(resp ?? data);
    throw new WorldError(tool, code, message, data);
  }
  if (isObj(resp)) return resp;
  return resp === undefined || resp === null ? {} : { value: resp };
}

function parseLegacy(tool: string, r: RawToolResult, raw: unknown, text: string | undefined): Record<string, unknown> {
  const value = raw;
  const obj = (typeof value === "object" && value !== null ? value : { value }) as Record<string, unknown>;
  // A tool error can come as isError, or as a body {"error": {...}} (shapes are not documented).
  const errObj = obj.error;
  if (r.isError || (typeof errObj === "object" && errObj !== null)) {
    const e = (typeof errObj === "object" && errObj !== null ? errObj : obj) as Record<string, unknown>;
    const code =
      (typeof e.code === "string" && e.code) ||
      (typeof errObj === "string" && errObj) ||
      (text && /^[a-z][a-z0-9_.]*$/.test(text.trim()) ? text.trim() : undefined) ||
      "tool_error";
    const message = typeof e.message === "string" ? e.message : (text ?? JSON.stringify(obj));
    throw new WorldError(tool, code, message, obj);
  }
  return obj;
}

/**
 * Is this a 503 (service temporarily down)? The world's 503 shape is not documented, so accept
 * the likely ones: an error code such as `service_unavailable`/`unavailable`, a status 503 in
 * the error body, or "503" in a transport error (HTTP 503 from the server).
 */
export function is503(err: unknown): boolean {
  if (err instanceof WorldError) {
    if (["service_unavailable", "unavailable", "temporarily_unavailable", "http_503", "503"].includes(err.code)) {
      return true;
    }
    const d = err.detail as Record<string, unknown> | undefined;
    const e = (d?.error ?? d) as Record<string, unknown> | undefined;
    if (e && (e.status === 503 || e.http_status === 503 || e.status_code === 503)) return true;
    // Only a code-less error may be judged by its text (an id like "T-503" must not count).
    return err.code === "tool_error" && /\b503 service unavailable\b|\bhttp 503\b|^503\b/i.test(err.message);
  }
  return /\bHTTP 503\b|\b503 Service Unavailable\b|\bstatus 503\b|\(503\)/i.test(String(err));
}

/**
 * Is this a network failure (no answer from the world at all)? Run 2: TK-121 and TK-122 failed
 * with `TypeError: fetch failed` after ~10 s and were not retried. A dropped connection, a reset,
 * a refused or timed-out socket and the MCP SDK's request timeout (-32001) count. Retrying is
 * safe: the same arguments carry the same idempotency key, so a call that did land is answered
 * from its first result.
 */
export function isNetworkError(err: unknown): boolean {
  if (err instanceof WorldError) return false;
  const e = err as { code?: unknown; name?: unknown; cause?: { code?: unknown } } | undefined;
  if (e?.code === -32001) return true;
  const codes = [e?.code, e?.cause?.code].filter((c): c is string => typeof c === "string");
  if (codes.some((c) => /^(ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|UND_ERR_\w+)$/.test(c))) return true;
  if (e?.name === "AbortError" || e?.name === "TimeoutError") return true;
  return /fetch failed|socket hang up|network ?error|request timed out|timed? ?out|ECONNRESET|ECONNREFUSED|ETIMEDOUT|terminated|other side closed|MCP error -32001/i.test(String(err));
}

/**
 * The world said it failed on its side and to try again (2026-12-19: mark_build_complete answered
 * `internal: the call failed; try again or ask an operator`, although it had recorded the release).
 * Safe to repeat for idempotent factory calls: "A second call returns the first result".
 */
export function isTryAgain(err: unknown): boolean {
  if (!(err instanceof WorldError)) return false;
  return ["internal", "internal_error", "unavailable", "service_unavailable", "temporarily_unavailable", "timeout"].includes(err.code) || /try again/i.test(err.message);
}

/** Pauses between "try again" retries of an idempotent factory call (3 tries in all). */
export const TRY_AGAIN_PAUSES_MS = [2_000, 5_000];

/**
 * The world's session sequence was out of step (Larkspur attempt 1, 2026-12-19: `policy_list` failed
 * once with "expected_seq 6 but next_seq is 7", the read was not retried and the run had no policy
 * pages). A fresh session and the same call fixes it; a changing call re-sends the same
 * idempotency key, so one that did land is answered from its first result.
 */
export function isOrderingError(err: unknown): boolean {
  return /expected_seq|next_seq|out of order|sequence mismatch|seq(uence)? (conflict|mismatch)/i.test(String((err as Error)?.message ?? err));
}

/** Worth trying again with the same arguments: a 503, a network failure or a sequence ordering error. */
export const isRetryable = (err: unknown): boolean => is503(err) || isNetworkError(err) || isOrderingError(err);

export interface WorldClientOptions {
  access: WorldAccess;
  connect: (access: WorldAccess) => Promise<WorldConnection>;
  logger: Logger;
  /** Extra fields for every world_call log event (e.g. order_id, request_id). */
  context?: Record<string, unknown>;
  onCall?: (e: WorldCallEvent & { args: Record<string, unknown> }) => void;
  /** Called on every retry (the ledger's retries.jsonl). */
  onRetry?: (r: { tool: string; attempt: number; wait_ms: number; error: string }) => void;
  retryPausesMs?: number[];
  connectTimeoutMs?: number;
  now?: () => number;
}

export function createWorldClient(opts: WorldClientOptions): WorldClient {
  const { access, logger } = opts;
  const pauses = opts.retryPausesMs ?? RETRY_PAUSES_MS;
  const now = opts.now ?? Date.now;
  let conn: Promise<WorldConnection> | undefined;
  let tools: Promise<Array<{ name: string; inputSchema?: Record<string, unknown> }>> | undefined;

  const connection = () => {
    if (!conn) {
      const p = opts.connect(access);
      conn = p;
      p.catch(() => {
        if (conn === p) conn = undefined;
      });
    }
    return conn;
  };

  return {
    role: access.role,

    async call(tool, args = {}, o = {}) {
      const sent = { ...args };
      if (MUTATING_TOOLS.has(tool)) {
        if (!o.idempotencyKey) throw new Error(`${tool} changes something and needs an idempotency key`);
        sent.idempotency_key = o.idempotencyKey;
      }
      const budget = o.budgetMs ?? DEFAULT_BUDGET_MS;
      const started = now();
      let attempts = 0;
      const finish = (outcome: string) => {
        const e: WorldCallEvent = { role: access.role, tool, outcome, attempts, ms: now() - started };
        if (o.idempotencyKey) e.idempotency_key = o.idempotencyKey;
        logger.event("world_call", { ...opts.context, ...e });
        opts.onCall?.({ ...e, args: sent });
      };

      for (;;) {
        attempts++;
        const left = budget - (now() - started);
        try {
          const connectLimit = Math.max(1_000, Math.min(opts.connectTimeoutMs ?? CONNECT_TIMEOUT_MS, left));
          let connectTimer: ReturnType<typeof setTimeout> | undefined;
          const c = await Promise.race([
            connection(),
            new Promise<never>((_, rej) => {
              connectTimer = setTimeout(() => {
                conn = undefined;
                rej(new Error(`world connect timed out after ${connectLimit} ms`));
              }, connectLimit);
            }),
          ]).finally(() => clearTimeout(connectTimer));
          const raw = await c.callTool(tool, sent, Math.max(1_000, Math.min(o.attemptTimeoutMs ?? left, left)));
          // structuredContent when there is one (the text content repeats it), else the content.
          const reply = raw.structuredContent !== undefined ? { structuredContent: raw.structuredContent, isError: raw.isError } : raw;
          logger.worldReply({ ...opts.context, role: access.role, tool, attempt: attempts, args: sent, reply });
          const result = parse(tool, raw);
          finish("ok");
          return result;
        } catch (err) {
          const pause = pauses[Math.min(attempts - 1, pauses.length - 1)] ?? 1_000;
          const leftAfterPause = budget - (now() - started) - pause;
          if (isRetryable(err) && leftAfterPause > 1_000) {
            const network = !is503(err);
            const ordering = isOrderingError(err);
            if (ordering) conn = undefined; // a session out of step: start a fresh one
            logger.event(ordering ? "world_retry_ordering" : network ? "world_retry_network" : "world_retry_503", { ...opts.context, role: access.role, tool, attempt: attempts, pause_ms: pause, ...(network ? { error: String(err).slice(0, 200) } : {}) });
            opts.onRetry?.({ tool, attempt: attempts, wait_ms: pause, error: String(err).slice(0, 200) });
            if (!(err instanceof WorldError)) conn = undefined; // transport-level trouble: new session
            await new Promise((r) => setTimeout(r, pause));
            continue;
          }
          if (!(err instanceof WorldError)) conn = undefined; // network trouble: reconnect next time
          finish(err instanceof WorldError ? `error:${err.code}` : `failed:${String(err).slice(0, 200)}`);
          throw err;
        }
      }
    },

    listTools() {
      if (!tools) {
        const p = connection().then((c) => c.listTools());
        tools = p;
        p.catch(() => {
          if (tools === p) tools = undefined;
        });
      }
      return tools;
    },

    async close() {
      const c = conn;
      conn = undefined;
      if (c) await (await c.catch(() => undefined))?.close();
    },
  };
}

/** The real connection: MCP over Streamable HTTP to world.mcp_url with `Bearer <token>`. */
export async function connectWorld(access: WorldAccess): Promise<WorldConnection> {
  const transport = new StreamableHTTPClientTransport(new URL(access.mcpUrl), {
    requestInit: { headers: { Authorization: `Bearer ${access.token}` } },
  });
  const client = new Client({ name: "halden-delivery-harness", version: "0.1.0" });
  await client.connect(transport);
  return {
    async callTool(name, args, timeoutMs) {
      return (await client.callTool({ name, arguments: args }, undefined, { timeout: timeoutMs })) as RawToolResult;
    },
    async listTools() {
      const r = await client.listTools(undefined, { timeout: 60_000 });
      return r.tools.map((t) => ({ name: t.name, inputSchema: t.inputSchema as Record<string, unknown> }));
    },
    async close() {
      await client.close().catch(() => {});
    },
  };
}
