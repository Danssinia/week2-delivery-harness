import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, beforeAll, describe as group, expect, it } from "vitest";
import { memoryLogger } from "../src/log.js";
import type { WorldAccess } from "../src/order-flow.js";
import { connectWorld, createWorldClient, is503, isNetworkError, WorldError } from "../src/world-client.js";
import { APP_TOKEN, FACTORY_TOKEN, FakeWorld } from "./fake-world.js";

const factory = { role: "factory" as const, mcpUrl: "https://world.example/api/mcp/runs/r1", token: FACTORY_TOKEN };
const app = { role: "app" as const, mcpUrl: "https://world.example/api/mcp/runs/r1", token: APP_TOKEN };

function client(world: FakeWorld, access: WorldAccess = factory) {
  const log = memoryLogger();
  const calls: Array<{ tool: string; outcome: string; args: Record<string, unknown> }> = [];
  const c = createWorldClient({
    access,
    connect: world.connect,
    logger: log.logger,
    retryPausesMs: [5, 10, 20],
    onCall: (e) => calls.push(e),
  });
  return { c, log, calls };
}

group("world client", () => {
  it("sends each call with its own token", async () => {
    const world = new FakeWorld();
    await client(world, factory).c.call("view");
    await client(world, app).c.call("helpdesk_get_ticket", { ticket_id: "T-1" });
    expect(world.calls.map((c) => [c.tool, c.role])).toEqual([
      ["view", "factory"],
      ["helpdesk_get_ticket", "app"],
    ]);
  });

  it("adds the idempotency key to a call that changes something, and refuses one without", async () => {
    const world = new FakeWorld();
    const { c } = client(world, app);
    await c.call("helpdesk_note", { ticket_id: "T-1", text: "x" }, { idempotencyKey: "T-1:note:1" });
    expect(world.callsTo("helpdesk_note")[0]!.args).toEqual({ ticket_id: "T-1", text: "x", idempotency_key: "T-1:note:1" });

    await expect(c.call("payments_refund", { order_id: "HT-1" })).rejects.toThrow(/idempotency key/);
    expect(world.callsTo("payments_refund")).toHaveLength(0);
  });

  it("does not add a key to a read", async () => {
    const world = new FakeWorld();
    await client(world, app).c.call("helpdesk_get_ticket", { ticket_id: "T-1" });
    expect(world.calls[0]!.args).toEqual({ ticket_id: "T-1" });
  });

  it("retries a 503 with the same arguments and key, then succeeds", async () => {
    const world = new FakeWorld();
    world.fail503.helpdesk_note = 2;
    const { c, log, calls } = client(world, app);
    const out = await c.call("helpdesk_note", { ticket_id: "T-1", text: "x" }, { idempotencyKey: "k-1" });
    expect(out).toMatchObject({ note_id: "N-1" });
    const sent = world.callsTo("helpdesk_note").map((x) => x.args);
    expect(sent).toHaveLength(3);
    expect(new Set(sent.map((a) => JSON.stringify(a))).size).toBe(1);
    expect(log.events.filter((e) => e.event === "world_retry_503")).toHaveLength(2);
    expect(calls).toEqual([expect.objectContaining({ tool: "helpdesk_note", outcome: "ok", attempts: 3 })]);
  });

  it("gives up on 503 when the time budget runs out", async () => {
    const world = new FakeWorld();
    world.fail503.helpdesk_get_ticket = 1_000;
    const { c } = client(world, app);
    const started = Date.now();
    await expect(c.call("helpdesk_get_ticket", { ticket_id: "T-1" }, { budgetMs: 1_200 })).rejects.toMatchObject({
      code: "service_unavailable",
    });
    expect(Date.now() - started).toBeLessThan(1_500);
  });

  it("does not retry other tool errors", async () => {
    const world = new FakeWorld();
    const { c } = client(world, app);
    await expect(c.call("view")).rejects.toMatchObject({ code: "tool_not_allowed" });
    expect(world.callsTo("view")).toHaveLength(1);
  });

  it("logs every call without the token", async () => {
    const world = new FakeWorld();
    const { c, log } = client(world, factory);
    await c.call("view");
    expect(log.events).toContainEqual(expect.objectContaining({ event: "world_call", tool: "view", outcome: "ok", role: "factory" }));
    expect(JSON.stringify(log.events)).not.toContain(FACTORY_TOKEN);
  });

  it("knows a 503 when it sees one, and an id containing 503 is not one", () => {
    expect(is503(new WorldError("t", "service_unavailable", "x"))).toBe(true);
    expect(is503(new WorldError("t", "tool_error", "x", { error: { status: 503 } }))).toBe(true);
    expect(is503(new Error("Streamable HTTP error: Error POSTing to endpoint (HTTP 503): Service Unavailable"))).toBe(true);
    expect(is503(new WorldError("t", "not_found", "ticket T-503 not found"))).toBe(false);
    expect(is503(new WorldError("t", "phase_closed", "x"))).toBe(false);
  });
});

group("world client over real MCP", () => {
  let http: HttpServer;
  let url: string;
  const seen: Array<{ auth?: string; name: string; args: Record<string, unknown> }> = [];
  let currentAuth: string | undefined;

  beforeAll(async () => {
    http = createServer(async (req, res) => {
      currentAuth = req.headers.authorization;
      const server = new Server({ name: "fake-world", version: "0" }, { capabilities: { tools: {} } });
      server.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: [{ name: "view", inputSchema: { type: "object" as const, properties: {} } }],
      }));
      server.setRequestHandler(CallToolRequestSchema, async (r) => {
        seen.push({ auth: currentAuth, name: r.params.name, args: (r.params.arguments ?? {}) as Record<string, unknown> });
        if (r.params.name === "view") return { content: [{ type: "text", text: JSON.stringify({ phase: "build" }) }] };
        return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: { code: "phase_closed", message: "no" } }) }] };
      });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      await server.connect(transport);
      await transport.handleRequest(req, res);
    });
    await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
    url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/api/mcp/runs/r1`;
  });
  afterAll(() => new Promise<void>((r) => http.close(() => r())));

  it("sends Bearer <token>, parses a text-JSON result and a tool error", async () => {
    const log = memoryLogger();
    const c = createWorldClient({ access: { ...factory, mcpUrl: url }, connect: connectWorld, logger: log.logger });
    expect(await c.call("view")).toEqual({ phase: "build" });
    await expect(c.call("report_change_live", { order_id: "o", version: "1.1.0" })).rejects.toMatchObject({
      code: "phase_closed",
    });
    expect((await c.listTools()).map((t) => t.name)).toEqual(["view"]);
    await c.close();
    expect(seen.map((s) => [s.name, s.auth])).toEqual([
      ["view", `Bearer ${FACTORY_TOKEN}`],
      ["report_change_live", `Bearer ${FACTORY_TOKEN}`],
    ]);
  });
});

group("app service wrapper (Halden run 1 shapes)", () => {
  const raw = (data: unknown) => ({ structuredContent: { ok: true, data, error: null, grade: null }, isError: false });
  // TK-131's real reply, run 1.
  const ticketReply = {
    status: "ok",
    replayed: false,
    response: {
      merged_into: "",
      notes: 0,
      replies: 0,
      text: "Returning the hiking socks from HO-131, unused, wrong size.",
      ticket: { id: "TK-131", customer: "cust-131", email: "dee.hale@example.com", order_id: "HO-131", channel: "email", text: "Returning the hiking socks from HO-131, unused, wrong size.", status: "open", created_at: "2026-12-14T08:10:00-05:00" },
      ticket_id: "TK-131",
    },
    tool: "helpdesk_get_ticket",
  };
  // TK-122's real reply during the outage, run 1.
  const outage = { status: "unavailable", replayed: false, response: { error: "service_unavailable", status: 503 }, tool: "helpdesk_get_ticket" };

  it("returns the response, not the wrapper", async () => {
    const { parse } = await import("../src/world-client.js");
    const out = parse("helpdesk_get_ticket", raw(ticketReply));
    expect(out.text).toBe("Returning the hiking socks from HO-131, unused, wrong size.");
    expect((out.ticket as Record<string, unknown>).customer).toBe("cust-131");
  });

  it("reads status unavailable as a retryable 503", async () => {
    const { parse } = await import("../src/world-client.js");
    let e: unknown;
    try {
      parse("helpdesk_get_ticket", raw(outage));
    } catch (x) {
      e = x;
    }
    expect(e).toBeInstanceOf(WorldError);
    expect((e as WorldError).code).toBe("service_unavailable");
    expect(is503(e)).toBe(true);
  });

  it("reads any other non-ok status as an error, not a result", async () => {
    const { parse } = await import("../src/world-client.js");
    expect(() => parse("payments_refund", raw({ status: "error", replayed: false, response: { error: "amount_exceeds_remaining", message: "too much" }, tool: "payments_refund" }))).toThrow(
      /payments_refund: amount_exceeds_remaining: too much/,
    );
    expect(() => parse("payments_refund", raw({ status: "rejected", replayed: false, response: {}, tool: "payments_refund" }))).toThrow(/rejected/);
  });

  it("leaves factory replies (no wrapper) as they are", async () => {
    const { parse } = await import("../src/world-client.js");
    expect(parse("report_change_live", raw({ order_id: "halden-change-1", version: "1.1.0", seq: 233 }))).toEqual({ order_id: "halden-change-1", version: "1.1.0", seq: 233 });
  });

  it("network failures are retryable; world answers are not (run 2)", () => {
    expect(isNetworkError(new TypeError("fetch failed"))).toBe(true);
    expect(isNetworkError(Object.assign(new Error("MCP error -32001: Request timed out"), { code: -32001 }))).toBe(true);
    expect(isNetworkError(Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } }))).toBe(true);
    expect(isNetworkError(new WorldError("t", "ticket_unknown", "timed out looking"))).toBe(false);
    expect(isNetworkError(new Error("bad arguments"))).toBe(false);
  });

  it("retries a network failure with the same idempotency key", async () => {
    const world = new FakeWorld();
    world.failNetwork.helpdesk_note = 2;
    const { c, calls } = client(world, app);
    await c.call("helpdesk_note", { ticket_id: "TK-1", text: "x" }, { idempotencyKey: "k-1" });
    expect(world.callsTo("helpdesk_note").map((x) => x.args.idempotency_key)).toEqual(["k-1", "k-1", "k-1"]);
    expect(calls.at(-1)).toMatchObject({ outcome: "ok", attempts: 3 });
  });

  it("retries an in-band outage on the fake world until it ends", async () => {
    const world = new FakeWorld();
    world.fail503.helpdesk_get_ticket = 2;
    const { c, calls } = client(world, app);
    const out = await c.call("helpdesk_get_ticket", { ticket_id: "TK-1" });
    expect(out.text).toBeDefined();
    expect(world.callsTo("helpdesk_get_ticket")).toHaveLength(3);
    expect(calls.at(-1)).toMatchObject({ outcome: "ok", attempts: 3 });
  });
});
