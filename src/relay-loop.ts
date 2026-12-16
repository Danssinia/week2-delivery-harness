/**
 * The relay loop (spec, Modules 1; ADR 0003):
 *   endpoint_inbox_next (wait_s 20) → endpoint_inbox_ack at once → handle by kind → endpoint_reply.
 *
 * - Up to 4 polls wait at once (brief: "at most 4 polls may wait at once"). DEFAULT: 4, the maximum.
 * - A poller never waits for handling: each item runs on its own, so a slow one holds up nothing.
 * - Deadlines come from the item (`deadline_ms`, else `deadline`, else send time + budget);
 *   the time left is logged with every reply.
 * - Never more than 4 polls open on the server. Each poller owns one "slot": it starts a new poll
 *   only when its last one has really ended on the server. A poll we gave up on may still be
 *   open there (the SDK leaves the HTTP request open after a timeout), so its slot stays held:
 *   - our request timed out → counts as "no item"; connection kept; the poller waits
 *     abandonedPollHoldMs (wait_s + 5 s) before polling again;
 *   - connection broken → ReconnectingRelay reconnects with backoff; the poller waits until
 *     wait_s + 5 s after its old poll was sent, then pollers restart a little apart;
 *   - `relay_too_many_polls` anyway (e.g. polls left by a previous process) → wait wait_s + 5 s.
 * - The ack is sent first but not waited for: the relay takes seconds per request, and a health
 *   item has 5 s from when it was sent. Handling and the reply go ahead at once.
 * - `duplicate` / `expired` reply statuses are logged, not retried.
 */
import { describe, type FrontDoor, type ToolResult } from "./front-door.js";
import { parseInboxItem, timeLeftMs, type InboxItem } from "./inbox-item.js";
import type { Logger } from "./log.js";
import type { Memory } from "./memory.js";
import { isBrokenConnection, isTimeout, RelayConnectError, RelayToolError, type RelayPort } from "./relay.js";

/** Guide: output is "an object, ≤ 64 KiB, no NUL bytes". */
const MAX_OUTPUT_BYTES = 64 * 1024;

export type ItemHandler = (item: InboxItem) => Promise<ToolResult>;

/** Hands an item to its handler by kind. */
export function createItemHandler(frontDoor: FrontDoor, logger?: Logger, webhook?: ItemHandler): ItemHandler {
  return async (item) => {
    switch (item.kind) {
      case "health":
        return { output: describe() };
      case "call":
        return frontDoor.call(item.tool, item.args, {
          messageId: item.messageId,
          runId: item.runId,
          deadlineWallMs: item.deadlineWallMs,
        });
      case "probe":
        // Relay tool description: a probe item carries `request`, and endpoint_reply takes "a
        // probe's {status, body}". DEFAULT: the types are not given, so answer like an HTTP 200
        // with a text body. The full item is logged, to learn the real request shape.
        logger?.event("probe_received", { message_id: item.messageId, item: item.raw });
        return { output: { status: 200, body: "OK" } };
      case "webhook":
        // approval.decided, refund.settled → the refund desk (src/webhook.ts), answered {} within 10 s.
        if (webhook) return webhook(item);
        return { error: { code: "not_implemented", message: "no webhook handler configured" } };
      default:
        return { error: { code: "unknown_kind", message: `Unknown item kind ${JSON.stringify(item.kind)}` } };
    }
  };
}

/**
 * A re-offered item (brief: "An item not acknowledged is offered again after 30 s with the same
 * message_id") is not handled again: its stored reply is sent again instead. An item that comes
 * back while the first copy is still being handled waits for that answer.
 * DEFAULT: an `internal_error` reply (our handler crashed) is not stored, so a re-offer retries.
 */
export function rememberReplies(handle: ItemHandler, memory: Memory, logger?: Logger): ItemHandler {
  return async (item) => {
    const { answer, repeat } = await memory.once(
      "message_id",
      item.messageId,
      () => handle(item),
      (result) => !("error" in result && result.error.code === "internal_error"),
    );
    if (repeat) {
      logger?.event("message_repeat", {
        message_id: item.messageId,
        kind: item.kind,
        tool: item.tool,
        delivery: item.raw.delivery ?? null,
        note: "re-offered item: not handled again; first reply sent again",
      });
    }
    return answer;
  };
}

function checkOutputSize(result: ToolResult): ToolResult {
  if (!("output" in result)) return result;
  const json = JSON.stringify(result.output);
  if (Buffer.byteLength(json) > MAX_OUTPUT_BYTES || json.includes("\\u0000")) {
    return { error: { code: "output_too_large", message: "output over 64 KiB or contains NUL" } };
  }
  return result;
}

export interface RelayLoopOptions {
  relay: RelayPort;
  handle: ItemHandler;
  logger: Logger;
  polls?: number;
  waitS?: number;
  /** Pause after an unexpected poll error (not a timeout, not too-many-polls, not a broken connection). */
  reconnectPauseMs?: number;
  /** Wait after `relay_too_many_polls`. Default: wait_s + 5 s, so the server's old polls have expired. */
  tooManyPollsWaitMs?: number;
  /** How long a poll we gave up on may still be open on the server. Default: wait_s + 5 s. */
  abandonedPollHoldMs?: number;
  /** Poller i waits i × this before its first poll, at start and after a broken connection. */
  staggerMs?: number;
  /** An empty poll that returns faster than this is followed by a short wait, to stay well under 600 polls/min. */
  minEmptyPollMs?: number;
  now?: () => number;
}

export class RelayLoop {
  private stopping = false;
  private pollers: Promise<void>[] = [];
  private readonly inFlight = new Set<Promise<void>>();
  private readonly sleepers = new Set<() => void>();
  private readonly o: Required<RelayLoopOptions>;

  constructor(opts: RelayLoopOptions) {
    const waitS = opts.waitS ?? 20;
    this.o = {
      polls: 4,
      waitS,
      reconnectPauseMs: 2_000,
      tooManyPollsWaitMs: (waitS + 5) * 1000,
      abandonedPollHoldMs: (waitS + 5) * 1000,
      staggerMs: 250,
      minEmptyPollMs: 1_000,
      now: Date.now,
      ...opts,
    };
    if (this.o.polls < 1 || this.o.polls > 4) throw new Error("polls must be 1–4 (at most 4 polls may wait at once)");
  }

  start(): void {
    this.stopping = false;
    for (let i = 0; i < this.o.polls; i++) this.pollers.push(this.poll(i));
    this.o.logger.event("loop_started", { polls: this.o.polls, wait_s: this.o.waitS });
  }

  /** Stops polling and waits for items already taken to be answered. */
  async stop(): Promise<void> {
    this.stopping = true;
    for (const wake of this.sleepers) wake();
    await Promise.all(this.pollers);
    this.pollers = [];
    await this.idle();
    this.o.logger.event("loop_stopped");
  }

  /** Resolves when no item is being handled. */
  async idle(): Promise<void> {
    while (this.inFlight.size > 0) await Promise.all([...this.inFlight]);
  }

  /** A sleep that ends early when the loop stops. */
  private sleep(ms: number): Promise<void> {
    if (ms <= 0 || this.stopping) return Promise.resolve();
    return new Promise((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        this.sleepers.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, ms);
      this.sleepers.add(wake);
    });
  }

  private async poll(poller: number): Promise<void> {
    const { relay, logger, waitS } = this.o;
    await this.sleep(poller * this.o.staggerMs);
    while (!this.stopping) {
      const started = this.o.now();
      let raw: unknown;
      try {
        raw = await relay.inboxNext(waitS);
      } catch (err) {
        if (isTimeout(err)) {
          // No answer in time. The connection is fine, but the HTTP request is still open, so the
          // server still counts this poll: keep the slot until it has surely ended there.
          const holdMs = this.o.abandonedPollHoldMs;
          logger.event("poll_timeout", {
            poller,
            note: "treated as no item; connection kept; server may still hold this poll",
            hold_ms: holdMs,
          });
          await this.sleep(holdMs);
        } else if (err instanceof RelayToolError && err.code === "relay_too_many_polls") {
          logger.event("poll_too_many", { poller, wait_ms: this.o.tooManyPollsWaitMs });
          await this.sleep(this.o.tooManyPollsWaitMs);
        } else if (err instanceof RelayConnectError) {
          // The poll never reached the relay; ReconnectingRelay backs off before the next attempt.
          logger.event("poll_not_sent", { poller, error: String(err) });
        } else if (isBrokenConnection(err)) {
          // ReconnectingRelay has dropped the session and reconnects with backoff. The old poll may
          // still be counted on the server until wait_s + 5 s after it was sent. Wait for the new
          // connection and for that, then start this poller a little after the others.
          const staggerMs = poller * this.o.staggerMs;
          const holdUntil = started + this.o.abandonedPollHoldMs;
          logger.event("poll_connection_broken", {
            poller,
            error: String(err),
            hold_ms: Math.max(0, holdUntil - this.o.now()),
            stagger_ms: staggerMs,
          });
          await relay.ready?.().catch(() => {});
          await this.sleep(Math.max(0, holdUntil - this.o.now()) + staggerMs);
        } else {
          logger.event("poll_failed", { poller, error: String(err), retry_in_ms: this.o.reconnectPauseMs });
          await this.sleep(this.o.reconnectPauseMs);
        }
        continue;
      }
      if (raw === null || raw === undefined) {
        const took = this.o.now() - started;
        if (took < this.o.minEmptyPollMs) await this.sleep(this.o.minEmptyPollMs - took);
        continue;
      }
      const task = this.take(raw).finally(() => this.inFlight.delete(task));
      this.inFlight.add(task);
    }
  }

  /** Ack, handle and reply for one item. Never throws. */
  private async take(raw: unknown): Promise<void> {
    const { relay, logger, handle } = this.o;
    logger.item(raw);

    const item = parseInboxItem(raw);
    if (!item) {
      logger.event("item_without_message_id", { raw });
      return;
    }
    const ids = { message_id: item.messageId, kind: item.kind, tool: item.tool };
    if (item.deadlineWallMs === undefined) {
      logger.event("no_deadline", {
        ...ids,
        note: "item has none of deadline_ms, deadline, sent_wall_ms, sent_at; time left cannot be measured",
      });
    }

    // Send the ack first, but do not wait for it (it takes seconds on the real relay).
    const ackDone = relay.inboxAck(item.messageId).then(
      (acked) => logger.event("acked", { ...ids, acked }),
      // Not acked means it may be re-offered after 30 s; it is still answered now.
      (err) => logger.event("ack_failed", { ...ids, error: String(err) }),
    );

    let result: ToolResult;
    const handleStart = this.o.now();
    try {
      result = checkOutputSize(await handle(item));
    } catch (err) {
      logger.event("handler_failed", { ...ids, error: String(err) });
      result = { error: { code: "internal_error" } };
    }
    const handleMs = this.o.now() - handleStart;

    await this.sendReply(item, ids, result, handleMs);
    await ackDone;
  }

  private async sendReply(
    item: InboxItem,
    ids: Record<string, unknown>,
    result: ToolResult,
    handleMs: number,
  ): Promise<void> {
    const { relay, logger } = this.o;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const status = await relay.reply(item.messageId, result);
        logger.event("replied", {
          ...ids,
          status,
          reply: "output" in result ? "output" : `error:${result.error.code}`,
          handle_ms: handleMs,
          time_left_ms: timeLeftMs(item, this.o.now()) ?? null,
          deadline_source: item.deadlineSource,
        });
        return;
      } catch (err) {
        logger.event("reply_failed", { ...ids, attempt, error: String(err) });
        const left = timeLeftMs(item, this.o.now());
        if (err instanceof RelayToolError || attempt === 3 || (left !== undefined && left <= 0)) return;
        await new Promise((r) => setTimeout(r, Math.min(500, this.o.reconnectPauseMs)));
      }
    }
  }
}
