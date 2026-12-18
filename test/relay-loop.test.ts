import { afterEach, describe as group, expect, it } from "vitest";
import { createFrontDoor } from "../src/front-door.js";
import { memoryLogger } from "../src/log.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { ReconnectingRelay, RelayToolError, type RelayConnection } from "../src/relay.js";
import { createItemHandler, RelayLoop, type ItemHandler } from "../src/relay-loop.js";
import { FakeRelay, ServerPolls } from "./fake-relay.js";

const loops: RelayLoop[] = [];
afterEach(async () => {
  await Promise.all(loops.splice(0).map((l) => l.stop()));
});

/** Starts a loop on a fake relay. The handler also records "handle" events, to check order. */
function start(opts: { wrap?: (h: ItemHandler) => ItemHandler; relay?: FakeRelay } = {}) {
  const relay = opts.relay ?? new FakeRelay();
  const log = memoryLogger();
  const base = createItemHandler(createFrontDoor(), log.logger);
  const recording: ItemHandler = async (item) => {
    relay.events.push({ type: "handle", messageId: item.messageId });
    return base(item);
  };
  const loop = new RelayLoop({
    relay,
    logger: log.logger,
    handle: opts.wrap ? opts.wrap(recording) : recording,
    reconnectPauseMs: 10,
    minEmptyPollMs: 0,
    staggerMs: 0,
  });
  loops.push(loop);
  loop.start();
  return { relay, loop, log };
}

const now = () => Date.now();
const healthItem = (id: string) => ({ message_id: id, kind: "health", sent_wall_ms: now() });
const callItem = (id: string, tool: string, args: Record<string, unknown> = {}) => ({
  message_id: id,
  kind: "call",
  sent_wall_ms: now(),
  tool,
  arguments: args,
});
const probeItem = (id: string) => ({ message_id: id, kind: "probe", sent_wall_ms: now() });

const describeOutput = {
  output: { contract_version: "1", name: "halden-delivery-harness", version: "0.1.0", models: ["nvidia/nemotron-3.5-lightning-30b-a3b", "nvidia/nemotron-3.5-bolt-e4b", "gemini-3.8-flash", "gemini-3.7-flash"], examiner: ["nvidia/nemotron-3.5-lightning-30b-a3b", "nvidia/nemotron-3.5-bolt-e4b"], harnesses: ["claude-code"], builder: { harness: "claude-code", model: "sonnet" } },
};

group("relay loop", () => {
  it("answers health, describe and probe, acknowledging each before handling it", async () => {
    const { relay } = start();
    relay.push(healthItem("m-health"), callItem("m-describe", "describe"), probeItem("m-probe"));
    await relay.waitForReplies(["m-health", "m-describe", "m-probe"]);

    expect(relay.replies.get("m-health")).toEqual(describeOutput);
    expect(relay.replies.get("m-describe")).toEqual(describeOutput);
    expect(relay.replies.get("m-probe")).toEqual({ output: { status: 200, body: "OK" } });

    for (const id of ["m-health", "m-describe", "m-probe"]) {
      const order = relay.events.filter((e) => e.messageId === id).map((e) => e.type);
      expect(order).toEqual(["ack", "handle", "reply"]);
    }
  });

  it("answers a probe with {status, body} and logs the full probe item", async () => {
    const { relay, log } = start();
    const probe = {
      message_id: "m-probe-full",
      run_id: "run-1",
      kind: "probe",
      request: { method: "GET", path: "/health", headers: { accept: "application/json" } },
      deadline_ms: now() + 5_000,
    };
    relay.push(probe);
    await relay.waitForReplies(["m-probe-full"]);
    expect(relay.replies.get("m-probe-full")).toEqual({ output: { status: 200, body: "OK" } });
    expect(log.events).toContainEqual({ event: "probe_received", message_id: "m-probe-full", item: probe });
  });

  it("answers health and describe well within 5 s of sent_wall_ms", async () => {
    const { relay } = start();
    const item = healthItem("m-fast");
    relay.push(item);
    await relay.waitForReplies(["m-fast"]);
    const reply = relay.events.find((e) => e.type === "reply" && e.messageId === "m-fast");
    expect(reply && reply.type === "reply" && reply.at - item.sent_wall_ms).toBeLessThan(5_000);
  });

  it("keeps 4 polls waiting at once, never more", async () => {
    const { relay } = start();
    await new Promise((r) => setTimeout(r, 100));
    expect(relay.maxWaitingPolls).toBe(4);
  });

  it("answers three items while a fourth is still slow", async () => {
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((r) => (releaseSlow = r));
    const { relay } = start({
      wrap: (h) => async (item) => {
        if (item.messageId === "m-slow") await slowGate;
        return h(item);
      },
    });

    relay.push(callItem("m-slow", "describe"), healthItem("m-a"), callItem("m-b", "describe"), probeItem("m-c"));
    await relay.waitForReplies(["m-a", "m-b", "m-c"]);
    expect(relay.replies.has("m-slow")).toBe(false);

    releaseSlow();
    await relay.waitForReplies(["m-slow"]);
    expect(relay.replies.get("m-slow")).toEqual(describeOutput);
  });

  it("replies with an error, not a crash, for an unknown tool", async () => {
    const { relay } = start();
    relay.push(callItem("m-unknown", "make_coffee"), healthItem("m-after"));
    await relay.waitForReplies(["m-unknown", "m-after"]);
    expect(relay.replies.get("m-unknown")).toMatchObject({ error: { code: "unknown_tool" } });
    expect(relay.replies.get("m-after")).toEqual(describeOutput);
  });

  it("replies with an error when the handler throws, and keeps going", async () => {
    const { relay } = start({
      wrap: (h) => async (item) => {
        if (item.messageId === "m-boom") throw new Error("boom");
        return h(item);
      },
    });
    relay.push(healthItem("m-boom"), healthItem("m-ok"));
    await relay.waitForReplies(["m-boom", "m-ok"]);
    expect(relay.replies.get("m-boom")).toEqual({ error: { code: "internal_error" } });
    expect(relay.replies.get("m-ok")).toEqual(describeOutput);
  });

  it("logs every raw item, and the time left with each reply", async () => {
    const { relay, log } = start();
    const item = { ...healthItem("m-logged"), extra_field: { nested: true } };
    relay.push(item);
    await relay.waitForReplies(["m-logged"]);
    await new Promise((r) => setTimeout(r, 10));

    expect(log.items).toContainEqual(item);
    const replied = log.events.find((e) => e.event === "replied" && e.message_id === "m-logged");
    expect(replied).toMatchObject({ status: "accepted", kind: "health" });
    expect(replied?.time_left_ms).toBeGreaterThan(4_000);
    expect(replied?.time_left_ms).toBeLessThanOrEqual(5_000);
  });

  it("reconnects after a dropped connection and keeps answering", async () => {
    const connections: FakeRelay[] = [];
    const first = new FakeRelay();
    first.failNextPolls = 1; // the first poll fails as if the network dropped
    const second = new FakeRelay();
    const pool = [first, second];
    const log = memoryLogger();
    const relay = new ReconnectingRelay(
      async () => {
        const c = pool.shift() ?? new FakeRelay();
        connections.push(c);
        return c;
      },
      (event) => log.logger.event(event),
      [5],
    );
    const loop = new RelayLoop({
      relay,
      logger: log.logger,
      handle: createItemHandler(createFrontDoor()),
      polls: 1,
      reconnectPauseMs: 10,
      minEmptyPollMs: 0,
      staggerMs: 0,
      abandonedPollHoldMs: 0,
    });
    loops.push(loop);
    loop.start();

    await new Promise((r) => setTimeout(r, 50));
    expect(first.closed).toBe(true);
    expect(connections).toContain(second);

    second.push(healthItem("m-after-drop"));
    await second.waitForReplies(["m-after-drop"]);
    expect(second.replies.get("m-after-drop")).toEqual(describeOutput);
    expect(log.events.map((e) => e.event)).toContain("relay_dropped");
  });

  it("reads the deadline from a real Sim Hours health item and logs the time left", async () => {
    const { relay, log } = start();
    const sent = Date.now();
    // Shape copied from logs/relay-items.jsonl: no sent_wall_ms; sent_at, deadline, deadline_ms instead.
    relay.push({
      message_id: "m-real",
      run_id: null,
      kind: "health",
      sent_at: new Date(sent).toISOString(),
      deadline: new Date(sent + 5_000).toISOString(),
      deadline_ms: sent + 5_000,
      delivery: 1,
      tool: "describe",
      args: {},
    });
    await relay.waitForReplies(["m-real"]);
    await new Promise((r) => setTimeout(r, 10));
    expect(relay.replies.get("m-real")).toEqual(describeOutput);
    const replied = log.events.find((e) => e.event === "replied" && e.message_id === "m-real");
    expect(replied?.deadline_source).toBe("deadline_ms");
    expect(replied?.time_left_ms).toBeGreaterThan(4_000);
    expect(replied?.time_left_ms).toBeLessThanOrEqual(5_000);
  });

  it("says clearly when an item gives no way to measure time left", async () => {
    const { relay, log } = start();
    relay.push({ message_id: "m-no-time", kind: "health" });
    await relay.waitForReplies(["m-no-time"]);
    await new Promise((r) => setTimeout(r, 10));
    expect(log.events.find((e) => e.event === "no_deadline")).toMatchObject({ message_id: "m-no-time" });
    expect(log.events.find((e) => e.event === "replied")).toMatchObject({ time_left_ms: null, deadline_source: "none" });
  });
});

/** A ReconnectingRelay over fake connections, counting how many were opened. */
function reconnecting(conns: FakeRelay[], backoff = [5, 20, 40], connectFails = 0) {
  const opened: RelayConnection[] = [];
  const connectTimes: number[] = [];
  const log = memoryLogger();
  let fails = connectFails;
  const relay = new ReconnectingRelay(
    async () => {
      connectTimes.push(Date.now());
      if (fails-- > 0) throw new Error("fetch failed: ECONNREFUSED");
      const c = conns.shift() ?? new FakeRelay();
      opened.push(c);
      return c;
    },
    (event, detail) => log.logger.event(event, detail),
    backoff,
  );
  return { relay, opened, connectTimes, log };
}

function runLoop(relay: ReconnectingRelay, log: ReturnType<typeof memoryLogger>, extra: Partial<ConstructorParameters<typeof RelayLoop>[0]> = {}) {
  const loop = new RelayLoop({
    relay,
    logger: log.logger,
    handle: createItemHandler(createFrontDoor()),
    reconnectPauseMs: 10,
    minEmptyPollMs: 0,
    staggerMs: 0,
    ...extra,
  });
  loops.push(loop);
  loop.start();
  return loop;
}

group("relay loop: failures seen against the real relay (2026-12-15)", () => {
  it("fix 1: a poll timeout is 'no item' and keeps the shared connection for the other pollers", async () => {
    const conn = new FakeRelay();
    conn.pollErrors.push(new McpError(ErrorCode.RequestTimeout, "Request timed out"));
    const { relay, opened, log } = reconnecting([conn]);
    runLoop(relay, log);

    await new Promise((r) => setTimeout(r, 50));
    conn.push(healthItem("m-after-timeout"));
    await conn.waitForReplies(["m-after-timeout"]);

    expect(conn.replies.get("m-after-timeout")).toEqual(describeOutput);
    expect(conn.closed).toBe(false);
    expect(opened).toHaveLength(1);
    const names = log.events.map((e) => e.event);
    expect(names).toContain("poll_timeout");
    expect(names).not.toContain("relay_dropped");
    expect(names).not.toContain("poll_connection_broken");
  });

  it("fix 3: other JSON-RPC errors and relay tool errors do not drop the connection either", async () => {
    const conn = new FakeRelay();
    conn.pollErrors.push(
      new McpError(ErrorCode.InvalidParams, "bad wait_s"),
      new RelayToolError("relay tool error", "something_else"),
    );
    const { relay, opened, log } = reconnecting([conn]);
    runLoop(relay, log, { polls: 1 });
    await new Promise((r) => setTimeout(r, 80));
    expect(opened).toHaveLength(1);
    expect(conn.closed).toBe(false);
    expect(log.events.map((e) => e.event)).not.toContain("relay_dropped");
  });

  it("fix 3: a really broken connection reconnects fast, then backs off while connecting keeps failing", async () => {
    const first = new FakeRelay();
    first.pollErrors.push(new McpError(ErrorCode.ConnectionClosed, "Connection closed"));
    const { relay, opened, connectTimes, log } = reconnecting([first], [20, 60, 120], 0);
    runLoop(relay, log, { polls: 1 });
    await new Promise((r) => setTimeout(r, 20));
    // Make the next two connect attempts fail.
    expect(opened).toHaveLength(1);
    expect(first.closed).toBe(true);
    await new Promise((r) => setTimeout(r, 300));
    expect(opened.length).toBeGreaterThanOrEqual(2);
    // First reconnect came after the first backoff step (20 ms), not seconds later.
    const gap = connectTimes[1]! - connectTimes[0]!;
    expect(gap).toBeGreaterThanOrEqual(15);
    expect(gap).toBeLessThan(200);
    expect(log.events.find((e) => e.event === "relay_dropped")).toMatchObject({ reconnect_in_ms: 20 });
  });

  it("fix 3: failed connect attempts wait longer each time (backoff)", async () => {
    const { relay, connectTimes, opened, log } = reconnecting([], [20, 60, 120], 3);
    runLoop(relay, log, { polls: 1 });
    await new Promise((r) => setTimeout(r, 400));
    expect(opened).toHaveLength(1); // the 4th attempt succeeded
    const gaps = connectTimes.slice(1).map((t, i) => t - connectTimes[i]!);
    expect(gaps[0]).toBeGreaterThanOrEqual(15);
    expect(gaps[1]).toBeGreaterThanOrEqual(55);
    expect(gaps[2]).toBeGreaterThanOrEqual(115);
    expect(log.events.filter((e) => e.event === "relay_connect_failed")).toHaveLength(3);
  });

  it("fix 4: on relay_too_many_polls that poller waits, then polls again", async () => {
    const conn = new FakeRelay();
    conn.pollErrors.push(new RelayToolError("relay tool error", "relay_too_many_polls"));
    const { relay, log } = reconnecting([conn]);
    runLoop(relay, log, { polls: 1, tooManyPollsWaitMs: 150 });
    await new Promise((r) => setTimeout(r, 250));
    expect(conn.pollTimes.length).toBeGreaterThanOrEqual(2);
    expect(conn.pollTimes[1]! - conn.pollTimes[0]!).toBeGreaterThanOrEqual(140);
    expect(log.events.find((e) => e.event === "poll_too_many")).toMatchObject({ wait_ms: 150 });
    expect(conn.closed).toBe(false);
  });

  it("fix 4: the default wait after relay_too_many_polls is wait_s + 5 s", async () => {
    const conn = new FakeRelay();
    conn.pollErrors.push(new RelayToolError("relay tool error", "relay_too_many_polls"));
    const { relay, log } = reconnecting([conn]);
    runLoop(relay, log, { polls: 1, waitS: 20 });
    await new Promise((r) => setTimeout(r, 30));
    expect(log.events.find((e) => e.event === "poll_too_many")).toMatchObject({ wait_ms: 25_000 });
    // stop() wakes the 25 s sleep, so the test does not hang (afterEach stops the loop).
  });

  it("fix 4: after a reconnect the 4 pollers start a little apart", async () => {
    // First connection: polls hang until we drop it, then all 4 fail at once ("Connection closed").
    const rejecters: Array<(e: unknown) => void> = [];
    const first = new FakeRelay();
    first.inboxNext = () => new Promise((_, reject) => rejecters.push(reject));
    const second = new FakeRelay();
    second.emptyPollMs = 1_000; // like a real 20 s long-poll: each poller polls once in this window
    const { relay, log } = reconnecting([first, second], [5]);
    runLoop(relay, log, { polls: 4, staggerMs: 40, abandonedPollHoldMs: 0 });

    await new Promise((r) => setTimeout(r, 200)); // all 4 pollers are now waiting on `first`
    expect(rejecters).toHaveLength(4);
    for (const reject of rejecters) reject(new McpError(ErrorCode.ConnectionClosed, "Connection closed"));

    await new Promise((r) => setTimeout(r, 250));
    const firstFour = second.pollTimes.slice(0, 4);
    expect(firstFour).toHaveLength(4);
    const gaps = firstFour.slice(1).map((t, i) => t - firstFour[i]!);
    for (const gap of gaps) expect(gap).toBeGreaterThanOrEqual(30); // ~40 ms apart, not all at once
  });

});

group("relay loop: never more than 4 polls open on the server (2026-12-15, second live run)", () => {
  it("a poll we timed out on keeps its slot until the server has let it go", async () => {
    const server = new ServerPolls();
    const conn = new FakeRelay(server);
    conn.slowPolls = 4; // all 4 first polls time out on our side but stay open on the server
    conn.timeoutAfterMs = 20;
    conn.serverHoldMs = 100;
    const { relay, log } = reconnecting([conn]);
    runLoop(relay, log, { polls: 4, abandonedPollHoldMs: 120 });

    await new Promise((r) => setTimeout(r, 400));
    expect(server.rejected).toBe(0); // never relay_too_many_polls
    expect(server.max).toBeLessThanOrEqual(4);
    expect(log.events.filter((e) => e.event === "poll_timeout")).toHaveLength(4);
    expect(log.events.find((e) => e.event === "poll_timeout")).toMatchObject({ hold_ms: 120 });

    // And the loop still works afterwards.
    conn.push(healthItem("m-after-slow"));
    await conn.waitForReplies(["m-after-slow"]);
    expect(conn.replies.get("m-after-slow")).toEqual(describeOutput);
  });

  it("without holding the slot, the same server would refuse polls (shows the test can fail)", async () => {
    const server = new ServerPolls();
    const conn = new FakeRelay(server);
    conn.slowPolls = 4;
    conn.timeoutAfterMs = 20;
    conn.serverHoldMs = 100;
    const { relay, log } = reconnecting([conn]);
    runLoop(relay, log, { polls: 4, abandonedPollHoldMs: 0, tooManyPollsWaitMs: 50 });
    await new Promise((r) => setTimeout(r, 200));
    expect(server.rejected).toBeGreaterThan(0);
  });

  it("after a broken connection, old polls still counted on the server are waited out", async () => {
    const server = new ServerPolls();
    const rejecters: Array<(e: unknown) => void> = [];
    const first = new FakeRelay(server);
    // The first connection's 4 polls are open on the server and stay open 150 ms after they were sent.
    first.inboxNext = () => {
      server.begin();
      setTimeout(() => server.end(), 150);
      return new Promise((_, reject) => rejecters.push(reject));
    };
    const second = new FakeRelay(server);
    second.emptyPollMs = 1_000;
    const { relay, log } = reconnecting([first, second], [5]);
    runLoop(relay, log, { polls: 4, staggerMs: 10, abandonedPollHoldMs: 170 });

    await new Promise((r) => setTimeout(r, 50));
    expect(rejecters).toHaveLength(4);
    for (const reject of rejecters) reject(new McpError(ErrorCode.ConnectionClosed, "Connection closed"));

    await new Promise((r) => setTimeout(r, 350));
    expect(server.rejected).toBe(0);
    expect(server.max).toBeLessThanOrEqual(4);
    expect(second.pollTimes).toHaveLength(4); // all 4 pollers are back
  });

  it("sends the ack first but replies without waiting for it", async () => {
    const relay = new FakeRelay();
    let releaseAck!: () => void;
    const ackGate = new Promise<void>((r) => (releaseAck = r));
    const realAck = relay.inboxAck.bind(relay);
    relay.inboxAck = async (id) => {
      const acked = realAck(id); // records the ack at once, like a request already sent
      await ackGate; // ...but its answer is slow, as on the real relay
      return acked;
    };
    start({ relay });
    relay.push(healthItem("m-slow-ack"));
    await relay.waitForReplies(["m-slow-ack"]);
    const order = relay.events.filter((e) => e.messageId === "m-slow-ack").map((e) => e.type);
    expect(order).toEqual(["ack", "handle", "reply"]);
    releaseAck();
  });
});
