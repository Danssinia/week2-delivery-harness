import { describe, expect, it } from "vitest";
import { memoryLogger } from "../src/log.js";
import type { WorldClient } from "../src/world-client.js";
import { argsFor, bound, collectWorldSamples, isReadOnlyTool, samplesFile, trim } from "../src/world-samples.js";

describe("world samples", () => {
  it("only read-only lookups: no money, no mutating, no factory, no idempotency key", () => {
    expect(isReadOnlyTool({ name: "orders_get" })).toBe(true);
    expect(isReadOnlyTool({ name: "helpdesk_search" })).toBe(true);
    expect(isReadOnlyTool({ name: "payments_get_order" })).toBe(true); // a read, even under payments
    expect(isReadOnlyTool({ name: "payments_refund" })).toBe(false);
    expect(isReadOnlyTool({ name: "helpdesk_reply" })).toBe(false);
    expect(isReadOnlyTool({ name: "ask_person" })).toBe(false);
    expect(isReadOnlyTool({ name: "subscription_list", inputSchema: { properties: { idempotency_key: {} } } })).toBe(false);
  });

  it("fills required ids from earlier replies or view; skips what it cannot fill", () => {
    const t = { name: "orders_get", inputSchema: { properties: { order_id: { type: "string" } }, required: ["order_id"] } };
    expect(argsFor(t, [{ items: [{ order_id: "O-7" }] }], [])).toEqual({ order_id: "O-7" });
    expect(argsFor(t, [], ["O-1001"])).toEqual({ order_id: "O-1001" });
    expect(argsFor({ name: "customer_get", inputSchema: { properties: { email: { type: "string" } }, required: ["email"] } }, [{}], [])).toBeUndefined();
    expect(argsFor({ name: "helpdesk_search", inputSchema: { properties: { query: { type: "string" } }, required: ["query"] } }, [], [])).toEqual({ query: "order" });
  });

  it("collects pages and replies, masks secrets, stays bounded", async () => {
    const calls: string[] = [];
    const world: WorldClient = {
      role: "factory",
      async call(tool, args = {}) {
        calls.push(tool);
        if (tool === "policy_list") return { pages: [{ id: "p1" }] };
        if (tool === "policy_read") return { text: "x".repeat(10_000) };
        if (tool === "orders_list") return { orders: Array.from({ length: 50 }, (_, i) => ({ order_id: `O-${i}`, token: "secret-abc" })) };
        if (tool === "orders_get") return { order_id: args.order_id, total: 12 };
        throw new Error("no");
      },
      async listTools() {
        return [];
      },
      async close() {},
    };
    const tools = [{ name: "policy_list" }, { name: "policy_read", inputSchema: { properties: { page_id: {} }, required: ["page_id"] } }, { name: "orders_list" }, { name: "orders_get", inputSchema: { properties: { order_id: { type: "string" } }, required: ["order_id"] } }, { name: "payments_refund" }];
    const s = await collectWorldSamples({ world, tools, view: {}, logger: memoryLogger().logger, ids: {} });
    expect(calls).not.toContain("payments_refund");
    expect(s.policy_pages[0]!.text.length).toBeLessThanOrEqual(4_000);
    expect(s.replies.map((r) => r.tool)).toEqual(["orders_list", "orders_get"]);
    expect(s.replies[1]!.args).toEqual({ order_id: "O-0" });
    const file = samplesFile(s);
    expect(file).not.toContain("secret-abc");
    expect(file.length).toBeLessThanOrEqual(24_100);
  });

  it("bound drops replies only when cutting them is not enough", () => {
    const big = { note: "", made_at: "", policy_pages: [], replies: Array.from({ length: 200 }, (_, i) => ({ tool: `t${i}`, args: {}, reply: { a: "y".repeat(300) } })) };
    const b = bound(big, 5_000);
    expect(JSON.stringify(b, null, 2).length).toBeLessThanOrEqual(5_000);
    expect(b.replies.length).toBeGreaterThan(0);
    expect(trim([1, 2, 3, 4], 10, 2)).toEqual([1, 2, "… 2 more"]);
  });
});
