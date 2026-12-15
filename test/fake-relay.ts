/**
 * An in-memory stand-in for Sim Hours' relay inbox. Tests push items as Sim Hours would and
 * read back what the harness did, in order, in `events`.
 */
import type { ToolResult } from "../src/front-door.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { RelayToolError, type RelayConnection, type ReplyStatus } from "../src/relay.js";

/**
 * The server's view of open long-polls, shared by every connection of one endpoint, like the
 * real relay: "at most 4 long-polls at once per endpoint" → relay_too_many_polls.
 */
export class ServerPolls {
  open = 0;
  max = 0;
  rejected = 0;
  constructor(readonly limit = 4) {}
  begin(): boolean {
    if (this.open >= this.limit) {
      this.rejected++;
      return false;
    }
    this.open++;
    this.max = Math.max(this.max, this.open);
    return true;
  }
  end() {
    this.open--;
  }
}

export type RelayEvent =
  | { type: "ack"; messageId: string }
  | { type: "reply"; messageId: string; result: ToolResult; at: number }
  | { type: "handle"; messageId: string };

export class FakeRelay implements RelayConnection {
  readonly events: RelayEvent[] = [];
  readonly replies = new Map<string, ToolResult>();
  private queue: unknown[] = [];
  private waiters: Array<(item: unknown) => void> = [];
  /** Highest number of inbox_next calls waiting at the same time. */
  maxWaitingPolls = 0;
  private waitingPolls = 0;
  /** If set, the next inbox_next calls throw this, as a dropped connection would. */
  failNextPolls = 0;
  /** Errors the next inbox_next calls throw, in order (e.g. a timeout, relay_too_many_polls). */
  pollErrors: unknown[] = [];
  /** When each inbox_next call arrived (ms). */
  readonly pollTimes: number[] = [];
  /** How long an empty poll waits before answering null (the real relay waits wait_s). */
  emptyPollMs = 30;
  /**
   * Simulates the slow real relay: the next N polls get no answer in time. The client sees a
   * timeout after `timeoutAfterMs`, but the poll stays open on the server `serverHoldMs` longer
   * (the SDK leaves the HTTP request open).
   */
  slowPolls = 0;
  timeoutAfterMs = 20;
  serverHoldMs = 100;
  closed = false;

  constructor(readonly server = new ServerPolls()) {}

  push(...items: unknown[]) {
    for (const item of items) {
      const waiter = this.waiters.shift();
      if (waiter) waiter(item);
      else this.queue.push(item);
    }
  }

  async inboxNext(_waitS: number): Promise<unknown | null> {
    if (this.closed) throw new Error("connection closed");
    this.pollTimes.push(Date.now());
    if (this.pollErrors.length > 0) throw this.pollErrors.shift();
    if (this.failNextPolls > 0) {
      this.failNextPolls--;
      throw new Error("fetch failed: socket hang up");
    }
    if (!this.server.begin()) {
      throw new RelayToolError("relay tool error", "relay_too_many_polls");
    }
    if (this.slowPolls > 0) {
      this.slowPolls--;
      setTimeout(() => this.server.end(), this.timeoutAfterMs + this.serverHoldMs);
      await new Promise((r) => setTimeout(r, this.timeoutAfterMs));
      throw new McpError(ErrorCode.RequestTimeout, "Request timed out");
    }
    if (this.queue.length > 0) {
      this.server.end();
      return this.queue.shift();
    }
    this.waitingPolls++;
    this.maxWaitingPolls = Math.max(this.maxWaitingPolls, this.waitingPolls);
    return new Promise((resolve) => {
      const waiter = (item: unknown) => {
        clearTimeout(timer);
        this.waitingPolls--;
        this.server.end();
        resolve(item);
      };
      // Short "wait_s" so tests run fast: an empty poll returns null after emptyPollMs.
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== waiter);
        this.waitingPolls--;
        this.server.end();
        resolve(null);
      }, this.emptyPollMs);
      this.waiters.push(waiter);
    });
  }

  async inboxAck(messageId: string): Promise<boolean> {
    this.events.push({ type: "ack", messageId });
    return true;
  }

  async reply(messageId: string, result: ToolResult): Promise<ReplyStatus> {
    this.events.push({ type: "reply", messageId, result, at: Date.now() });
    if (this.replies.has(messageId)) return "duplicate";
    this.replies.set(messageId, result);
    return "accepted";
  }

  async close() {
    this.closed = true;
  }

  /** Waits until every given message_id has a reply. */
  async waitForReplies(ids: string[], timeoutMs = 2_000): Promise<void> {
    const start = Date.now();
    while (!ids.every((id) => this.replies.has(id))) {
      if (Date.now() - start > timeoutMs) throw new Error(`no reply for ${ids.filter((id) => !this.replies.has(id))}`);
      await new Promise((r) => setTimeout(r, 5));
    }
  }
}
