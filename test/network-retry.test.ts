/**
 * After the 2026-12-18 network drop: the relay reconnects with growing, capped waits that reset only
 * after a stable connection; a stuck world connect is a retryable timeout; read-only setup steps are
 * retried up to 3 times; nothing that changes something is retried as a read; every retry is in the ledger.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createLedger } from "../src/ledger.js";
import { memoryLogger } from "../src/log.js";
import { RECONNECT_BACKOFF_MS, RECONNECT_STABLE_MS, ReconnectingRelay, type RelayConnection } from "../src/relay.js";
import { NotReadOnly, retryRead } from "../src/setup-retry.js";
import { createWorldClient, WorldError, type RawToolResult, type WorldConnection } from "../src/world-client.js";

const ledger = () => createLedger(mkdtempSync(join(tmpdir(), "retry-")));

/** A relay connection whose inboxNext follows a script: "ok" or "broken" (a dropped connection). */
function conn(script: Array<"ok" | "broken">): RelayConnection {
  let i = 0;
  return {
    async inboxNext() {
      const step = script[Math.min(i++, script.length - 1)];
      if (step === "broken") throw new TypeError("fetch failed");
      return null;
    },
    async inboxAck() {
      return true;
    },
    async reply() {
      return "accepted" as never;
    },
    async close() {},
  };
}

describe("relay reconnect waits", () => {
  it("the defaults grow and stop at 20 s; a connection must stay up 30 s before the wait resets", () => {
    expect(RECONNECT_BACKOFF_MS).toEqual([1_000, 2_000, 5_000, 10_000, 20_000]);
    expect(RECONNECT_BACKOFF_MS.every((v, i, a) => i === 0 || v > a[i - 1]!)).toBe(true);
    expect(Math.max(...RECONNECT_BACKOFF_MS)).toBe(20_000);
    expect(RECONNECT_STABLE_MS).toBe(30_000);
  });

  it("failed connects wait longer each time, up to the cap", async () => {
    const events: Array<Record<string, unknown>> = [];
    let tries = 0;
    const relay = new ReconnectingRelay(
      async () => {
        if (++tries <= 5) throw new Error("MCP error -32001: Request timed out");
        return conn(["ok"]);
      },
      (event, d) => events.push({ event, ...d }),
      [1, 2, 3],
    );
    for (let k = 0; k < 6; k++) await relay.inboxNext(1).catch(() => {});
    const waits = events.filter((e) => e.event === "relay_connect_failed").map((e) => e.next_wait_ms);
    expect(waits).toEqual([1, 2, 3, 3, 3]);
    expect(events.at(-1)).toMatchObject({ event: "relay_connected", after_failures: 5 });
  });

  it("a connection that drops again soon keeps the longer wait; only a stable one resets it", async () => {
    let t = 0;
    const events: Array<Record<string, unknown>> = [];
    const scripts: Array<Array<"ok" | "broken">> = [["broken"], ["ok", "broken"], ["ok", "ok", "broken"]];
    let n = 0;
    const relay = new ReconnectingRelay(async () => conn(scripts[n++]!), (event, d) => events.push({ event, ...d }), [5, 10, 20, 40], 1_000, () => t);
    const drops = () => events.filter((e) => e.event === "relay_dropped").map((e) => e.reconnect_in_ms);

    await relay.inboxNext(1).catch(() => {}); // connection 1 drops at once
    expect(drops()).toEqual([5]);
    t += 10;
    await relay.inboxNext(1); // connection 2 works …
    await relay.inboxNext(1).catch(() => {}); // … but drops 10 ms later: the wait grows, not resets
    expect(drops()).toEqual([5, 10]);
    await relay.inboxNext(1); // connection 3 connects at t=10
    t += 2_000; // and stays up past stableMs
    await relay.inboxNext(1); // a success after 2 s: the count resets
    await relay.inboxNext(1).catch(() => {});
    expect(drops()).toEqual([5, 10, 5]);
  });
});

describe("world client: a stuck connect is a timeout that is retried", () => {
  it("a connect that never answers is cut at connectTimeoutMs, retried on a new session, and reported", async () => {
    let opened = 0;
    const retries: unknown[] = [];
    const ok: RawToolResult = { structuredContent: { ok: true, data: { brief: "b" }, error: null } };
    const client = createWorldClient({
      access: { role: "factory", mcpUrl: "https://w", token: "t" },
      connect: async (): Promise<WorldConnection> => {
        if (++opened === 1) return new Promise(() => {}); // hangs, as on 2026-12-18
        return { callTool: async () => ok, listTools: async () => [], close: async () => {} };
      },
      logger: memoryLogger().logger,
      connectTimeoutMs: 150,
      retryPausesMs: [50],
      onRetry: (r) => retries.push(r),
    });
    const t0 = Date.now();
    expect(await client.call("view", {}, { budgetMs: 5_000 })).toEqual({ brief: "b" });
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(opened).toBe(2);
    expect(retries).toEqual([expect.objectContaining({ tool: "view", attempt: 1, error: expect.stringMatching(/connect timed out/) })]);
  });
});

describe("retryRead: read-only setup steps", () => {
  const opts = (l = ledger()) => ({ ledger: l, logger: memoryLogger().logger, runId: "r1", productId: "p1", sleep: async () => {}, attemptTimeoutMs: 100 });

  it("retries a timeout up to 3 times, on a fresh session each time, and records each retry", async () => {
    const l = ledger();
    let calls = 0;
    let resets = 0;
    const v = await retryRead("view", async () => {
      if (++calls < 3) return new Promise<never>(() => {}); // hangs twice
      return "the view";
    }, { ...opts(l), reset: () => void resets++ });
    expect(v).toBe("the view");
    expect([calls, resets]).toEqual([3, 2]);
    expect(l.read("p1", "retries").map((r) => [r.what, r.attempt, r.outcome, r.wait_ms])).toEqual([
      ["view", 1, "retrying", 5_000],
      ["view", 2, "retrying", 15_000],
      ["view", 3, "recovered", 0],
    ]);
  });

  it("gives up after the first try plus 3 retries; the last line says so", async () => {
    const l = ledger();
    let calls = 0;
    await expect(retryRead("tools/list", async () => (calls++, Promise.reject(new TypeError("fetch failed"))), opts(l))).rejects.toThrow(/fetch failed/);
    expect(calls).toBe(4);
    expect(l.read("p1", "retries").at(-1)).toMatchObject({ attempt: 4, outcome: "gave_up" });
  });

  it("an answer the world gave (tool_not_allowed) is not retried", async () => {
    let calls = 0;
    await expect(retryRead("view", async () => (calls++, Promise.reject(new WorldError("view", "tool_not_allowed", "no"))), opts())).rejects.toBeInstanceOf(WorldError);
    expect(calls).toBe(1);
  });

  it("never retries anything that changes something: money and mutating tools are refused before any call", async () => {
    for (const tool of ["payments_refund", "payments_credit", "helpdesk_reply", "teamchat_request_approval"]) {
      let called = false;
      await expect(retryRead(tool, async () => (called = true), opts())).rejects.toBeInstanceOf(NotReadOnly);
      expect(called).toBe(false);
    }
  });
});
