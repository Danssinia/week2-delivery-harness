/**
 * The real MCP client path (connectRelay) against a local MCP server that plays the relay:
 * checks the Bearer header, the three relay tool names and arguments, and the result parsing.
 */
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createFrontDoor } from "../src/front-door.js";
import { memoryLogger } from "../src/log.js";
import { connectRelay, ReconnectingRelay } from "../src/relay.js";
import { createItemHandler, RelayLoop } from "../src/relay-loop.js";

const KEY = "swrelay.v1.test-only";
const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
const inbox: unknown[] = [];
let http: HttpServer;
let url: URL;

function relayServer() {
  const server = new Server({ name: "fake-relay", version: "0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const args = (req.params.arguments ?? {}) as Record<string, unknown>;
    calls.push({ name: req.params.name, args });
    let out: Record<string, unknown>;
    switch (req.params.name) {
      case "endpoint_inbox_next":
        out = { item: inbox.shift() ?? null };
        break;
      case "endpoint_inbox_ack":
        out = { acked: true };
        break;
      case "endpoint_reply":
        out = { status: "accepted" };
        break;
      default:
        return { isError: true, content: [{ type: "text", text: "tool_not_allowed" }] };
    }
    // Answer as text JSON only (no structuredContent), the harder case to parse.
    return { content: [{ type: "text", text: JSON.stringify(out) }] };
  });
  return server;
}

beforeAll(async () => {
  http = createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${KEY}`) {
      res.writeHead(401).end();
      return;
    }
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await relayServer().connect(transport);
    await transport.handleRequest(req, res);
  });
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  url = new URL(`http://127.0.0.1:${(http.address() as AddressInfo).port}/api/mcp/relay`);
});

afterAll(() => new Promise<void>((r) => http.close(() => r())));

it("polls, acks and replies over real MCP with the relay key", async () => {
  inbox.push({ message_id: "w-1", kind: "health", sent_wall_ms: Date.now() });
  const log = memoryLogger();
  const relay = new ReconnectingRelay(() => connectRelay(url, KEY));
  const loop = new RelayLoop({
    relay,
    logger: log.logger,
    handle: createItemHandler(createFrontDoor()),
    polls: 1,
    waitS: 0,
    minEmptyPollMs: 20,
  });
  loop.start();
  const start = Date.now();
  while (!calls.some((c) => c.name === "endpoint_reply") && Date.now() - start < 3_000) {
    await new Promise((r) => setTimeout(r, 10));
  }
  await loop.stop();
  await relay.close();

  const names = calls.map((c) => c.name);
  expect(names[0]).toBe("endpoint_inbox_next");
  expect(calls[0]?.args).toEqual({ wait_s: 0 });
  expect(calls.find((c) => c.name === "endpoint_inbox_ack")?.args).toEqual({ message_id: "w-1" });
  expect(calls.find((c) => c.name === "endpoint_reply")?.args).toEqual({
    message_id: "w-1",
    output: { contract_version: "1", name: "halden-delivery-harness", version: "0.1.0", models: ["nvidia/nemotron-3.5-lightning-30b-a3b", "nvidia/nemotron-3.5-bolt-e4b", "gemini-3.8-flash", "gemini-3.7-flash"], examiner: ["nvidia/nemotron-3.5-lightning-30b-a3b", "nvidia/nemotron-3.5-bolt-e4b"], harnesses: ["claude-code"], builder: { harness: "claude-code", model: "sonnet" } },
  });
  expect(log.events.find((e) => e.event === "replied")).toMatchObject({ status: "accepted" });
});

it("is refused without the right key", async () => {
  await expect(connectRelay(url, "wrong")).rejects.toThrow();
});
