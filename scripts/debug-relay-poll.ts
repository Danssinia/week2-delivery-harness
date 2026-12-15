/**
 * Debug: one empty poll against the real relay, over raw HTTP (no MCP SDK), to see exactly
 * what comes back. Reads SIMHOURS_RELAY_KEY and SIMHOURS_URL from the environment; never prints
 * the key.
 *
 *   npx tsx scripts/debug-relay-poll.ts [wait_s=2]
 *
 * Steps: initialize → notifications/initialized → tools/list (shows endpoint_inbox_next's real
 * input schema) → tools/call endpoint_inbox_next {wait_s} → DELETE the session.
 * For each request it logs: arguments, HTTP status, content-type, time to headers, every body
 * chunk with its arrival time (to tell JSON from an SSE stream that stays open), and total time.
 */
const key = process.env.SIMHOURS_RELAY_KEY?.trim();
const host = process.env.SIMHOURS_URL?.trim();
if (!key || !host) {
  console.error("Set SIMHOURS_RELAY_KEY and SIMHOURS_URL first.");
  process.exit(1);
}
const url = new URL("/api/mcp/relay", host);
const waitS = Number(process.argv[2] ?? 2);
const BODY_LIMIT_MS = 60_000;
let sessionId: string | undefined;
let nextId = 1;
const t0 = Date.now();
const at = () => `+${String(Date.now() - t0).padStart(6)} ms`;

async function post(label: string, message: Record<string, unknown>) {
  const body = JSON.stringify(message);
  console.log(`\n=== ${label} ===`);
  console.log(`${at()} request body: ${body}`);
  const headers: Record<string, string> = {
    Authorization: `Bearer ${key}`,
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": "2025-06-18",
  };
  if (sessionId) headers["mcp-session-id"] = sessionId;

  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), BODY_LIMIT_MS);
  const start = Date.now();
  try {
    const res = await fetch(url, { method: "POST", headers, body, signal: abort.signal });
    console.log(`${at()} status ${res.status}, headers after ${Date.now() - start} ms`);
    console.log(`         content-type: ${res.headers.get("content-type")}`);
    const sid = res.headers.get("mcp-session-id");
    if (sid) {
      sessionId = sid;
      console.log(`         mcp-session-id: ${sid.slice(0, 8)}… (received)`);
    }
    if (!res.body) return;
    const decoder = new TextDecoder();
    for await (const chunk of res.body) {
      const text = decoder.decode(chunk, { stream: true });
      console.log(`${at()} body chunk (${Date.now() - start} ms): ${JSON.stringify(text)}`);
    }
    console.log(`${at()} body closed, total ${Date.now() - start} ms`);
  } catch (err) {
    console.log(`${at()} FAILED after ${Date.now() - start} ms: ${String(err)}`);
  } finally {
    clearTimeout(timer);
  }
}

await post("initialize", {
  jsonrpc: "2.0",
  id: nextId++,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "relay-debug", version: "0" } },
});
await post("notifications/initialized", { jsonrpc: "2.0", method: "notifications/initialized" });
await post("tools/list", { jsonrpc: "2.0", id: nextId++, method: "tools/list" });
await post(`tools/call endpoint_inbox_next wait_s=${waitS}`, {
  jsonrpc: "2.0",
  id: nextId++,
  method: "tools/call",
  params: { name: "endpoint_inbox_next", arguments: { wait_s: waitS } },
});

if (sessionId) {
  const res = await fetch(url, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${key}`, "mcp-session-id": sessionId },
  }).catch((e) => e);
  console.log(`\n${at()} DELETE session → ${res instanceof Response ? res.status : String(res)}`);
}
