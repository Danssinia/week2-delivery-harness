import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe as group, expect, it } from "vitest";
import type { ToolResult } from "../src/front-door.js";
import { memoryLogger } from "../src/log.js";
import { openMemory, type Memory } from "../src/memory.js";
import { rememberReplies, RelayLoop, type ItemHandler } from "../src/relay-loop.js";
import { FakeRelay } from "./fake-relay.js";

const loops: RelayLoop[] = [];
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(loops.splice(0).map((l) => l.stop()));
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempDbPath() {
  const dir = mkdtempSync(join(tmpdir(), "harness-memory-"));
  dirs.push(dir);
  return join(dir, "harness.sqlite");
}

/** A loop on a fake relay whose handler counts how often it really runs. */
function start(memory: Memory, relay = new FakeRelay()) {
  const runs: string[] = [];
  let n = 0;
  const handler: ItemHandler = async (item) => {
    runs.push(item.messageId);
    n++;
    // A different answer each run, so a second run would show up as a different reply.
    return { output: { run: n, tool: item.tool ?? null } } satisfies ToolResult;
  };
  const log = memoryLogger();
  const loop = new RelayLoop({
    relay,
    logger: log.logger,
    handle: rememberReplies(handler, memory, log.logger),
    minEmptyPollMs: 0,
    staggerMs: 0,
  });
  loops.push(loop);
  loop.start();
  return { relay, runs, log, loop };
}

const item = (id: string, delivery = 1) => ({
  message_id: id,
  kind: "call",
  tool: "describe",
  args: {},
  sent_wall_ms: Date.now(),
  delivery,
});

const repliesFor = (relay: FakeRelay, id: string) =>
  relay.events.filter((e) => e.type === "reply" && e.messageId === id).map((e) => (e.type === "reply" ? e.result : null));

group("lasting memory: re-offered items", () => {
  it("handles a re-offered item (same message_id) once and sends the stored reply again", async () => {
    const { relay, runs, log } = start(openMemory(":memory:"));
    relay.push(item("m-1"));
    await relay.waitForReplies(["m-1"]);
    relay.push(item("m-1", 2));
    await waitUntil(() => repliesFor(relay, "m-1").length === 2);

    expect(runs).toEqual(["m-1"]);
    const [first, second] = repliesFor(relay, "m-1");
    expect(second).toEqual(first);
    // Both copies are acknowledged, so the relay stops offering it.
    expect(relay.events.filter((e) => e.type === "ack" && e.messageId === "m-1")).toHaveLength(2);
    expect(log.events.some((e) => e.event === "message_repeat" && e.message_id === "m-1")).toBe(true);
  });

  it("a copy arriving while the first is still being handled waits for the same answer", async () => {
    const memory = openMemory(":memory:");
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let runs = 0;
    const handle = rememberReplies(async () => {
      runs++;
      await gate;
      return { output: { run: runs } };
    }, memory);
    const parsed = { messageId: "m-2", kind: "call", tool: "deliver", args: {}, raw: {} } as never;
    const a = handle(parsed);
    const b = handle(parsed);
    release();
    expect(await a).toEqual(await b);
    expect(runs).toBe(1);
  });

  it("different message_ids are each handled", async () => {
    const { relay, runs } = start(openMemory(":memory:"));
    relay.push(item("m-a"), item("m-b"));
    await relay.waitForReplies(["m-a", "m-b"]);
    expect(runs.sort()).toEqual(["m-a", "m-b"]);
  });

  it("does not store an internal_error, so a re-offer is handled again", async () => {
    const memory = openMemory(":memory:");
    let runs = 0;
    const handle = rememberReplies(async () => {
      runs++;
      return runs === 1 ? { error: { code: "internal_error" } } : { output: { ok: true } };
    }, memory);
    const parsed = { messageId: "m-3", kind: "call", tool: "x", args: {}, raw: {} } as never;
    expect(await handle(parsed)).toEqual({ error: { code: "internal_error" } });
    expect(await handle(parsed)).toEqual({ output: { ok: true } });
    expect(await handle(parsed)).toEqual({ output: { ok: true } });
    expect(runs).toBe(2);
  });

  it("remembers handled items across a process restart", async () => {
    const path = tempDbPath();
    const first = start(openMemory(path));
    first.relay.push(item("m-restart"));
    await first.relay.waitForReplies(["m-restart"]);
    const firstReply = repliesFor(first.relay, "m-restart")[0];
    await first.loop.stop();

    // "Restart": a new memory opened on the same file, a new loop, a new relay connection.
    const second = start(openMemory(path));
    second.relay.push(item("m-restart", 2));
    await second.relay.waitForReplies(["m-restart"]);
    expect(second.runs).toEqual([]);
    expect(repliesFor(second.relay, "m-restart")[0]).toEqual(firstReply);
  });
});

group("lasting memory: first answer for a key", () => {
  it("returns the first answer for (kind, key) and never runs the work again", async () => {
    const memory = openMemory(":memory:");
    const a = await memory.once("order_id", "o-1", async () => ({ accepted: true, n: 1 }));
    const b = await memory.once("order_id", "o-1", async () => ({ accepted: true, n: 2 }));
    expect(a).toEqual({ answer: { accepted: true, n: 1 }, repeat: false });
    expect(b).toEqual({ answer: { accepted: true, n: 1 }, repeat: true });
  });

  it("keeps kinds of key apart", async () => {
    const memory = openMemory(":memory:");
    await memory.once("order_id", "same", async () => "order");
    const r = await memory.once("request_id", "same", async () => "request");
    expect(r).toEqual({ answer: "request", repeat: false });
  });

  it("stores nothing when the work throws", async () => {
    const memory = openMemory(":memory:");
    await expect(memory.once("request_id", "r-1", async () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    expect(await memory.once("request_id", "r-1", async () => "second try")).toEqual({
      answer: "second try",
      repeat: false,
    });
  });

  it("keeps records and first answers after a restart", async () => {
    const path = tempDbPath();
    const m1 = openMemory(path);
    await m1.once("order_id", "o-9", async () => ({ accepted: true }));
    m1.put("order", "o-9", { state: "building" });
    m1.close();

    const m2 = openMemory(path);
    expect(m2.firstAnswer("order_id", "o-9")).toEqual({ accepted: true });
    expect(m2.get("order", "o-9")).toEqual({ state: "building" });
    m2.close();
  });
});

async function waitUntil(cond: () => boolean, timeoutMs = 2_000) {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
}
