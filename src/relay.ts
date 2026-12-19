/**
 * The connection to Sim Hours' relay MCP server (`/api/mcp/relay`, Streamable HTTP,
 * `Authorization: Bearer <relay key>`), as a small port the relay loop uses.
 *
 * Relay tools (guide):
 *   endpoint_inbox_next  wait_s (0–25, default 20)          → {"item": {...}} | {"item": null}
 *   endpoint_inbox_ack   message_id                          → {"acked": bool}
 *   endpoint_reply       message_id, output | error {code}   → {"status": accepted|duplicate|expired|unknown}
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import type { ToolResult } from "./front-door.js";

export type ReplyStatus = "accepted" | "duplicate" | "expired" | "unknown";

export interface RelayPort {
  inboxNext(waitS: number): Promise<unknown | null>;
  inboxAck(messageId: string): Promise<boolean>;
  reply(messageId: string, result: ToolResult): Promise<ReplyStatus>;
  /** Optional: resolves once a connection is up (rejects if this connect attempt fails). */
  ready?(): Promise<void>;
}

export interface RelayConnection extends RelayPort {
  close(): Promise<void>;
}

/** The relay answered, but with a tool error (e.g. `relay_too_many_polls`). The connection itself is fine. */
export class RelayToolError extends Error {
  constructor(
    message: string,
    readonly code: string | undefined,
  ) {
    super(message);
  }
}

/** Connecting to the relay failed, so the call never reached it (nothing to wait out on the server). */
export class RelayConnectError extends Error {
  constructor(readonly cause: unknown) {
    super(`relay connect failed: ${String(cause)}`);
  }
}

/** Our own client-side request timeout (MCP -32001). The relay was just slow: not a broken connection. */
export function isTimeout(err: unknown): boolean {
  return err instanceof McpError && err.code === ErrorCode.RequestTimeout;
}

/**
 * Is the connection really broken, so the session must be thrown away?
 * Not broken: a relay tool error, a request timeout, or any other JSON-RPC error the server sent
 * back (it answered, so the session works). Broken: "Connection closed" (-32000), and anything
 * else (network errors, HTTP errors such as an expired session), because reconnecting is the
 * safe answer to an error we do not recognise.
 */
export function isBrokenConnection(err: unknown): boolean {
  if (err instanceof RelayToolError) return false;
  if (err instanceof McpError) return err.code === ErrorCode.ConnectionClosed;
  return true;
}

/**
 * How long a relay call may take before the client gives up on it.
 *
 * Measured on 2026-12-15 (scripts/debug-relay-poll.ts): the real relay takes 3–17 s to answer
 * ANY request (initialize 3.2 s, tools/list 17 s, endpoint_inbox_next with wait_s 2 → 12 s).
 * Responses are plain JSON (not SSE) and an empty poll is {"item": null}, as the guide says.
 * So an empty wait_s 20 poll can take 20 s + ~17 s; our old 45 s limit was too tight.
 * The MCP SDK's default is 60 s (DEFAULT_REQUEST_TIMEOUT_MSEC); polls get wait_s + 60 s.
 *
 * When the SDK times a request out it only stops waiting: the HTTP request stays open, so the
 * server keeps counting that poll. The relay loop allows for that (abandonedPollHoldMs).
 */
export const pollTimeoutMs = (waitS: number) => (waitS + 60) * 1000;
/** Ack and reply: the relay has taken up to 17 s for a simple request. */
export const CALL_TIMEOUT_MS = 30_000;

function resultObject(result: unknown): Record<string, unknown> {
  const r = result as { structuredContent?: unknown; content?: unknown; isError?: boolean };
  let value: unknown = r.structuredContent;
  if (value === undefined && Array.isArray(r.content)) {
    const text = r.content.find((c: { type?: string }) => c?.type === "text") as { text?: string } | undefined;
    if (text?.text !== undefined) {
      try {
        value = JSON.parse(text.text);
      } catch {
        value = { text: text.text };
      }
    }
  }
  if (r.isError) {
    const v = value as { error?: { code?: unknown }; code?: unknown } | undefined;
    const code = v?.error?.code ?? v?.code;
    throw new RelayToolError(
      `relay tool error: ${JSON.stringify(value ?? r.content)}`,
      typeof code === "string" ? code : undefined,
    );
  }
  return (value ?? {}) as Record<string, unknown>;
}

/** Opens one MCP session to the relay. */
export async function connectRelay(url: URL, relayKey: string): Promise<RelayConnection> {
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: { headers: { Authorization: `Bearer ${relayKey}` } },
  });
  const client = new Client({ name: "halden-delivery-harness", version: "0.1.0" });
  await client.connect(transport);

  const call = async (name: string, args: Record<string, unknown>, timeoutMs: number) =>
    resultObject(await client.callTool({ name, arguments: args }, undefined, { timeout: timeoutMs }));

  return {
    async inboxNext(waitS) {
      const out = await call("endpoint_inbox_next", { wait_s: waitS }, pollTimeoutMs(waitS));
      return out.item ?? null;
    },
    async inboxAck(messageId) {
      const out = await call("endpoint_inbox_ack", { message_id: messageId }, CALL_TIMEOUT_MS);
      return out.acked === true;
    },
    async reply(messageId, result) {
      const out = await call("endpoint_reply", { message_id: messageId, ...result }, CALL_TIMEOUT_MS);
      return (typeof out.status === "string" ? out.status : "unknown") as ReplyStatus;
    },
    async close() {
      await client.close().catch(() => {});
    },
  };
}

/**
 * DEFAULT: wait before reconnect attempt 1, 2, 3, …: growing, capped at 20 s. Rehearsal 01a28aa2
 * (2026-12-18) showed a 60 s cap left the harness offline through a change order on a flaky link;
 * 20 s still never hammers the server (at most 3 attempts a minute).
 */
export const RECONNECT_BACKOFF_MS = [1_000, 2_000, 5_000, 10_000, 20_000];
/**
 * DEFAULT: while a run is active (an order arrived and its expires_at has not passed), no reconnect
 * waits longer than this. Larkspur attempt 1 (2026-12-19) lost 47 deliveries to timeouts around two
 * relay 502 outages, partly while the harness sat in a 20 s wait.
 */
export const ACTIVE_RUN_RECONNECT_CAP_MS = 5_000;
/** DEFAULT: a connection must stay healthy this long before the wait goes back to the start. */
export const RECONNECT_STABLE_MS = 30_000;

/**
 * A RelayPort that connects lazily. Only a really broken connection (see isBrokenConnection)
 * throws the session away; a timeout or a relay tool error on one call leaves it in place for
 * the other pollers. Several callers failing at once share one reconnect. Reconnects back off:
 * 1 s, 2 s, 5 s, 10 s, then every 20 s at most. The count goes back to zero only after a
 * connection has worked for `stableMs` (30 s): a connection that drops again right after a
 * reconnect keeps waiting longer instead of reconnecting at once.
 */
export class ReconnectingRelay implements RelayPort {
  private current: Promise<RelayConnection> | undefined;
  private failures = 0;
  private connectedAt = 0;

  constructor(
    private readonly connect: () => Promise<RelayConnection>,
    private readonly onEvent: (event: string, detail?: Record<string, unknown>) => void = () => {},
    private readonly backoffMs: number[] = RECONNECT_BACKOFF_MS,
    private readonly stableMs: number = RECONNECT_STABLE_MS,
    private readonly now: () => number = Date.now,
    /** Upper bound on a reconnect wait right now (e.g. ACTIVE_RUN_RECONNECT_CAP_MS during a run), or undefined. */
    private readonly capMs: () => number | undefined = () => undefined,
  ) {}

  private wait(failures: number): number {
    if (failures === 0) return 0;
    const w = this.backoffMs[Math.min(failures, this.backoffMs.length) - 1] ?? 0;
    const cap = this.capMs();
    return cap === undefined ? w : Math.min(w, cap);
  }

  private get(): Promise<RelayConnection> {
    if (!this.current) {
      const delay = this.wait(this.failures);
      const p = (async () => {
        if (delay > 0) await new Promise((r) => setTimeout(r, delay));
        return this.connect();
      })();
      this.current = p;
      p.then(
        () => {
          this.connectedAt = this.now();
          this.onEvent("relay_connected", { after_failures: this.failures, waited_ms: delay });
        },
        (err) => {
          if (this.current === p) this.current = undefined;
          this.failures++;
          this.onEvent("relay_connect_failed", { error: String(err), next_wait_ms: this.nextWait() });
        },
      );
    }
    return this.current;
  }

  private nextWait() {
    return this.wait(this.failures);
  }

  private async use<T>(fn: (c: RelayConnection) => Promise<T>): Promise<T> {
    const pending = this.get();
    let conn: RelayConnection;
    try {
      conn = await pending;
    } catch (err) {
      throw new RelayConnectError(err);
    }
    try {
      const result = await fn(conn);
      // Back to the shortest wait only once this connection has proved stable.
      if (this.failures > 0 && this.now() - this.connectedAt >= this.stableMs) this.failures = 0;
      return result;
    } catch (err) {
      if (isBrokenConnection(err) && this.current === pending) {
        this.current = undefined;
        this.failures++;
        this.onEvent("relay_dropped", { error: String(err), reconnect_in_ms: this.nextWait() });
        void conn.close();
      }
      throw err;
    }
  }

  async ready(): Promise<void> {
    await this.get();
  }

  inboxNext(waitS: number) {
    return this.use((c) => c.inboxNext(waitS));
  }
  inboxAck(messageId: string) {
    return this.use((c) => c.inboxAck(messageId));
  }
  reply(messageId: string, result: ToolResult) {
    return this.use((c) => c.reply(messageId, result));
  }

  async close() {
    const pending = this.current;
    this.current = undefined;
    if (pending) await (await pending.catch(() => undefined))?.close();
  }
}
