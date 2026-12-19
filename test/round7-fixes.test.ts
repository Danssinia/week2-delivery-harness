import { describe, expect, it } from "vitest";
import { memoryLogger } from "../src/log.js";
import { readField } from "../src/runtime/fields.js";
import type { WorldClient } from "../src/world-client.js";
import { bound, collectWorldSamples, hasContent, probeReadOnly, refreshNoData, shapeOf } from "../src/world-samples.js";

const TOOLS = [
  { name: "kitchen_get_cutoffs", inputSchema: { properties: {} } },
  { name: "helpdesk_search", inputSchema: { properties: { status: { type: "string", enum: ["open", "pending"] }, limit: { type: "integer" } } } },
  { name: "helpdesk_get_ticket", inputSchema: { properties: { ticket_id: { type: "string" } }, required: ["ticket_id"] } },
  { name: "payments_refund", inputSchema: { properties: { order_id: { type: "string" }, idempotency_key: { type: "string" } }, required: ["order_id", "idempotency_key"] } },
  { name: "helpdesk_set_status", inputSchema: { properties: { ticket_id: { type: "string" }, status: { type: "string" }, idempotency_key: { type: "string" } } } },
  { name: "teamchat_post", inputSchema: { properties: { channel: { type: "string" }, text: { type: "string" }, idempotency_key: { type: "string" } } } },
  { name: "ask_person", inputSchema: { properties: { persona_id: { type: "string" }, question: { type: "string" } } } },
];

function fakeWorld(replies: Record<string, (a: Record<string, unknown>) => unknown>) {
  const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
  const world: WorldClient = {
    role: "factory",
    async call(tool: string, args: Record<string, unknown> = {}) {
      calls.push({ tool, args });
      const f = replies[tool];
      if (!f) throw new Error(`unexpected call to ${tool}`);
      return f(args) as never;
    },
    async listTools() {
      return [];
    },
    async close() {},
  } as never;
  return { world, calls };
}

describe("reply content and shapes", () => {
  it("counts scalar-only replies as content, but not empty lists or bookkeeping", () => {
    expect(hasContent({ cutoffs: { monday: "09:00", tuesday: "09:00" } })).toBe(true);
    expect(hasContent({ tickets: [] })).toBe(false);
    expect(hasContent({ ok: true, count: 0, total: 0 })).toBe(false);
    expect(shapeOf({ tickets: [], total: 0, next: null })).toEqual({ tickets: [], total: "number", next: "null" });
  });

  it("the first sampling now keeps a reply that only holds scalar values", async () => {
    const { world } = fakeWorld({ kitchen_get_cutoffs: () => ({ cutoffs: { monday: "09:00" } }), helpdesk_search: () => ({ tickets: [] }) });
    const s = await collectWorldSamples({ world, tools: TOOLS.slice(0, 2), view: {}, logger: memoryLogger().logger, ids: {} });
    expect(s.replies.map((r) => r.tool)).toEqual(["kitchen_get_cutoffs"]);
  });
});

describe("probing the practice copy when sampling found nothing", () => {
  it("uses enum values and discovered ids, keeps shapes of empty replies, and never calls anything that changes state", async () => {
    const { world, calls } = fakeWorld({
      kitchen_get_cutoffs: () => ({}),
      helpdesk_search: (a) => (a.status === "pending" ? { ticket_ids: ["T-1001"] } : { ticket_ids: [] }),
      helpdesk_get_ticket: (a) => ({ ticket_id: a.ticket_id, subject: "Skip my box" }),
    });
    const samples = { note: "n", made_at: "x", policy_pages: [], replies: [] as never[] };
    const probes = await probeReadOnly({ world, tools: TOOLS, view: {}, samples: samples as never, logger: memoryLogger().logger, ids: {} });
    // Only plain lookups were ever called.
    expect([...new Set(calls.map((c) => c.tool))].sort()).toEqual(["helpdesk_get_ticket", "helpdesk_search", "kitchen_get_cutoffs"]);
    expect(calls.some((c) => "idempotency_key" in c.args)).toBe(false);
    // The pending search found an id, and the second pass used it.
    expect(calls.some((c) => c.tool === "helpdesk_get_ticket" && c.args.ticket_id === "T-1001")).toBe(true);
    expect(samples.replies.map((r: { tool: string }) => r.tool).sort()).toEqual(["helpdesk_get_ticket", "helpdesk_search"]);
    // Every probe is listed, with its outcome, for the ledger.
    expect(probes.length).toBe(calls.length);
    expect(probes.some((p) => p.tool === "helpdesk_search" && p.outcome === "data")).toBe(true);
    expect(probes.some((p) => p.tool === "kitchen_get_cutoffs" && p.outcome === "empty")).toBe(true);
  });

  it("keeps the field names of an empty list reply as a shape, and refreshes no_data", async () => {
    const { world } = fakeWorld({ helpdesk_search: () => ({ tickets: [], total: 0 }) });
    const samples = { note: "n", made_at: "x", policy_pages: [], replies: [] as never[] };
    const probes = await probeReadOnly({ world, tools: [TOOLS[1]!], view: {}, samples: samples as never, logger: memoryLogger().logger, ids: {} });
    expect(probes.every((p) => p.outcome === "shape")).toBe(true);
    expect((samples as never as { shapes: Array<{ tool: string; shape: unknown }> }).shapes[0]).toMatchObject({ tool: "helpdesk_search", shape: { tickets: [], total: "number" } });
    const s = refreshNoData(samples as never, [TOOLS[1]!]);
    expect(s.no_data).toEqual([]);
    expect(JSON.stringify(bound(s))).toContain("shapes");
  });

  it("a failing probe is recorded, not thrown", async () => {
    const { world } = fakeWorld({ kitchen_get_cutoffs: () => { throw new Error("boom"); } });
    const samples = { note: "n", made_at: "x", policy_pages: [], replies: [] as never[] };
    const probes = await probeReadOnly({ world, tools: [TOOLS[0]!], view: {}, samples: samples as never, logger: memoryLogger().logger, ids: {} });
    expect(probes[0]!.outcome).toMatch(/^error:boom/);
  });
});

describe("a missing field is logged once", () => {
  it("logs field_missing a single time per name", () => {
    const logs: string[] = [];
    const ctx = { log: (e: string) => void logs.push(e) };
    for (let i = 0; i < 5; i++) expect(readField({ a: 1 }, "subscription_id_once_test", ctx)).toBeUndefined();
    expect(logs).toEqual(["field_missing"]);
  });
});
