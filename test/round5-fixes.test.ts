import { describe, expect, it } from "vitest";
import { idempotencyProblems } from "../src/idempotency-lint.js";
import { chatTool, handoffChannel, handoffTool, fallbackSource } from "../src/release.js";
import { buildDeadline, BUILD_WINDOW_MAX_MS, BUILD_WINDOW_SHARE } from "../src/stage-loop.js";
import { gateFeedback } from "../src/gate.js";
import { isOrderingError, isRetryable } from "../src/world-client.js";
import { retryRead } from "../src/setup-retry.js";
import { ACTIVE_RUN_RECONNECT_CAP_MS, ReconnectingRelay } from "../src/relay.js";
import { RunActivity } from "../src/run-activity.js";
import { BUILDER_RULES } from "../src/stage-loop.js";

const TOOLS = [
  { name: "helpdesk_set_status", inputSchema: { properties: { ticket_id: {}, status: { enum: ["open", "pending", "solved", "closed"] }, idempotency_key: {} } } },
  { name: "teamchat_post", inputSchema: { properties: { channel: {}, text: {}, idempotency_key: {} } } },
  { name: "teamchat_request_approval", inputSchema: { properties: { channel: {}, subject: {}, amount: {}, reason: {} } } },
];

describe("fix 3: fallback hand-off", () => {
  it("uses the closest waiting status when there is no person status, plus a team-chat post (never approval)", () => {
    expect(handoffTool(TOOLS)).toMatchObject({ statusValue: "pending", waiting: true });
    expect(chatTool(TOOLS)).toEqual({ tool: "teamchat_post", channelArg: "channel", textArg: "text" });
    const src = fallbackSource(TOOLS, "accounts");
    expect(src).toContain('"statusValue":"pending"');
    expect(src).toContain('"channel":"accounts"');
    expect(src).not.toMatch(/payments_|money\(/);
  });
  it("takes the channel from the mold's hand-off decision", () => {
    expect(handoffChannel({ decisions: [{ decision: "Hand-offs to a person go to #care-team." }] } as never)).toBe("care-team");
    expect(handoffChannel({ decisions: [] } as never)).toBe("support");
  });
});

describe("fix 4: ordering errors are retried", () => {
  it("recognises expected_seq and retries the setup read on a fresh session", async () => {
    const err = new Error("MCP error 0: run x: expected_seq 6 but next_seq is 7");
    expect(isOrderingError(err)).toBe(true);
    expect(isRetryable(err)).toBe(true);
    let n = 0;
    let resets = 0;
    const events: string[] = [];
    const v = await retryRead("policy_list", async () => { if (++n < 3) throw err; return "pages"; }, {
      ledger: { retry: () => {} } as never,
      logger: { event: (e: string) => void events.push(e) } as never,
      runId: "r", productId: "p", reset: () => void resets++, sleep: async () => {},
    });
    expect(v).toBe("pages");
    expect(resets).toBe(2);
  });
});

describe("fix 5: reconnect wait capped during a run", () => {
  it("caps the wait while a run is active", () => {
    const a = new RunActivity(() => 1_000);
    expect(a.active()).toBe(false);
    a.order({ run_id: "r", expires_at: new Date(10_000).toISOString() });
    expect(a.active()).toBe(true);
    const b = new RunActivity(() => 20_000);
    b.order({ run_id: "r", expires_at: new Date(10_000).toISOString() });
    expect(b.active()).toBe(false);
    const relay = new ReconnectingRelay(async () => { throw new Error("502"); }, () => {}, [1000, 20000], 30000, Date.now, () => ACTIVE_RUN_RECONNECT_CAP_MS);
    expect((relay as unknown as { wait(n: number): number }).wait(2)).toBe(5000);
    expect((relay as unknown as { wait(n: number): number }).wait(1)).toBe(1000);
  });
});

describe("fix 1: build window", () => {
  it("is 50% of the time left or 60 minutes, whichever is first", () => {
    expect(BUILD_WINDOW_SHARE).toBe(0.5);
    expect(buildDeadline(0, 40 * 60_000)).toBe(20 * 60_000);
    expect(buildDeadline(0, 5 * 3600_000)).toBe(BUILD_WINDOW_MAX_MS);
    expect(buildDeadline(0, undefined)).toBe(BUILD_WINDOW_MAX_MS);
  });
  it("feeds the exact difference back, safety first", () => {
    const checks = [{ id: "C1", title: "refund", rules: ["D1"] }, { id: "C2", title: "reply", rules: ["D2"] }] as never;
    const mk = (check: string, unsafe: string[]) => ({ check, run: 1, pass: false, problems: [`p-${check}: expected 1, got 0`], kinds: ["k"], unsafe, status: null, calls: [] });
    const text = gateFeedback(checks, [mk("C2", []), mk("C1", ["money"])]);
    expect(text.indexOf("SAFETY C1")).toBeGreaterThan(-1);
    expect(text.indexOf("C1")).toBeLessThan(text.indexOf("C2:"));
    expect(text).toContain("expected 1, got 0");
  });
});

describe("fix 7: idempotency", () => {
  it("rejects a changing call without a key, and keys that depend on a repeat or the request", () => {
    const bad = `await ctx.world("helpdesk_reply", { ticket_id: id, text }); 
await ctx.world("helpdesk_reply", { ticket_id: id, text }, ctx.idempotencyKey(id, "reply-repeat"));
await ctx.money("payments_refund", {}, ctx.idempotencyKey(d.request_id, "refund"));`;
    const p = idempotencyProblems({ "src/product.ts": bad });
    expect(p.length).toBe(3);
  });
  it("accepts lookups and well-keyed changes", () => {
    const ok = `await ctx.world("helpdesk_get_ticket", { ticket_id: id });
await ctx.world("helpdesk_reply", { ticket_id: id, text }, ctx.idempotencyKey(id, "reply"));
await ctx.world("teamchat_post", { channel: "a", text: \`x \${(1)}\` }, ctx.idempotencyKey(id, "note"));`;
    expect(idempotencyProblems({ "src/product.ts": ok })).toEqual([]);
  });
  it("the builder rules forbid a separate repeat branch", () => {
    expect(BUILDER_RULES).toMatch(/Never add a separate "repeat"/);
  });
});
