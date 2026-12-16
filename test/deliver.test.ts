import { afterEach, describe as group, expect, it } from "vitest";
import { createDeliver, type Delivery, type DeliveryHandlers } from "../src/deliver.js";
import { stubHandlers } from "./stub-handlers.js";
import { createFrontDoor } from "../src/front-door.js";
import { setLiveVersion } from "../src/live-version.js";
import { runKey } from "../src/run-scope.js";
import { memoryLogger } from "../src/log.js";
import { openMemory, type Memory } from "../src/memory.js";
import { createItemHandler, RelayLoop, rememberReplies } from "../src/relay-loop.js";
import { FakeRelay } from "./fake-relay.js";

const loops: RelayLoop[] = [];
afterEach(async () => {
  await Promise.all(loops.splice(0).map((l) => l.stop()));
});

/** A harness on a fake relay whose kind handlers record which deliveries reached them. */
function start(opts: { handlers?: Partial<DeliveryHandlers>; memory?: Memory } = {}) {
  const relay = new FakeRelay();
  const memory = opts.memory ?? openMemory(":memory:");
  const log = memoryLogger();
  const reached: Array<{ handler: string; request_id: string; name?: string }> = [];
  const handlers: DeliveryHandlers = {
    ticketCreated: async (d, t) => {
      reached.push({ handler: "ticket.created", request_id: d.request_id });
      return (opts.handlers?.ticketCreated ?? stubHandlers.ticketCreated)(d, t);
    },
    schedule: async (name, d, t) => {
      reached.push({ handler: "schedule", request_id: d.request_id, name });
      return (opts.handlers?.schedule ?? stubHandlers.schedule)(name, d, t);
    },
  };
  const deliver = createDeliver({ memory, logger: log.logger, handlers });
  const loop = new RelayLoop({
    relay,
    logger: log.logger,
    handle: rememberReplies(createItemHandler(createFrontDoor({ deliver })), memory, log.logger),
    minEmptyPollMs: 0,
    staggerMs: 0,
  });
  loops.push(loop);
  loop.start();

  let n = 0;
  const call = async (args: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
    const id = `m-${++n}`;
    relay.push({ message_id: id, kind: "call", tool: "deliver", args, sent_wall_ms: Date.now(), ...extra });
    await relay.waitForReplies([id]);
    return relay.replies.get(id);
  };
  return { relay, memory, log, reached, call };
}

const ticket = (requestId: string, over: Record<string, unknown> = {}) => ({
  product_id: "ord-1",
  request_id: requestId,
  kind: "ticket.created",
  virtual_now: "2026-12-01T09:15:00-05:00",
  payload: { ticket_id: "T-1001", order_id: "HT-5001" },
  ...over,
});

group("deliver", () => {
  it("answers with request_id, status, served_by_version and a summary", async () => {
    const h = start();
    expect(await h.call(ticket("r-1"))).toEqual({
      output: {
        request_id: "r-1",
        status: "deferred",
        served_by_version: "1.0.0",
        summary: expect.stringMatching(/T-1001 not decided/),
      },
    });
  });

  it("reports the live version in served_by_version", async () => {
    const h = start();
    setLiveVersion(h.memory, { version: "1.1.0", policy: 2, sinceVirtual: "2026-12-01T10:00:00-05:00" }, runKey(undefined, "ord-1"));
    expect(await h.call(ticket("r-v2"))).toMatchObject({ output: { served_by_version: "1.1.0" } });
  });

  it("returns the first answer for a repeated request_id and does nothing again", async () => {
    let runs = 0;
    const h = start({
      handlers: {
        ticketCreated: async () => ({ status: "handled", summary: `run ${++runs}` }),
      },
    });
    const first = await h.call(ticket("r-dup"));
    // The retry is a new inbox item with the same request_id; even the live version changing
    // in between does not change the stored answer.
    setLiveVersion(h.memory, { version: "1.1.0", policy: 2 }, runKey(undefined, "ord-1"));
    const second = await h.call(ticket("r-dup"));

    expect(second).toEqual(first);
    expect(runs).toBe(1);
    expect(h.reached).toHaveLength(1);
    expect(h.log.deliveries.filter((r) => r.request_id === "r-dup")).toHaveLength(1);
    expect(h.log.events.some((e) => e.event === "delivery_repeat" && e.request_id === "r-dup")).toBe(true);
  });

  it("routes ticket.created and schedule.<name> to their own handlers", async () => {
    const h = start();
    await h.call(ticket("r-t"));
    const sched = await h.call({
      product_id: "ord-1",
      request_id: "r-s",
      kind: "schedule.packing_report",
      virtual_now: "2026-12-01T06:00:00-05:00",
      payload: { job: "packing_report", week: "2026-W49" },
    });
    expect(h.reached).toEqual([
      { handler: "ticket.created", request_id: "r-t" },
      { handler: "schedule", request_id: "r-s", name: "packing_report" },
    ]);
    expect(sched).toMatchObject({ output: { request_id: "r-s", status: "handled" } });
  });

  it("answers rejected, with no handler run, for an unknown kind or missing fields", async () => {
    const h = start();
    expect(await h.call(ticket("r-x", { kind: "mystery.event" }))).toMatchObject({
      output: { request_id: "r-x", status: "rejected", served_by_version: "1.0.0" },
    });
    expect(await h.call({ request_id: "r-y" })).toMatchObject({
      output: { request_id: "r-y", status: "rejected", summary: expect.stringContaining("product_id") },
    });
    expect(h.reached).toEqual([]);
  });

  it("answers an error when request_id is missing", async () => {
    const h = start();
    expect(await h.call({ product_id: "ord-1", kind: "ticket.created" })).toMatchObject({
      error: { code: "invalid_arguments" },
    });
  });

  it("keeps the summary within 2,000 characters", async () => {
    const h = start({ handlers: { ticketCreated: async () => ({ status: "handled", summary: "x".repeat(5_000) }) } });
    const reply = (await h.call(ticket("r-long"))) as { output: { summary: string } };
    expect(reply.output.summary.length).toBeLessThanOrEqual(2_000);
  });

  it("passes the item's deadline to the handler", async () => {
    let seen: Delivery | undefined;
    const h = start({
      handlers: {
        ticketCreated: async (d) => {
          seen = d;
          return { status: "handled", summary: "ok" };
        },
      },
    });
    await h.call(ticket("r-dl"), { deadline_ms: 1_797_358_007_603 });
    expect(seen?.deadlineWallMs).toBe(1_797_358_007_603);
  });
});

group("delivery log", () => {
  it("writes one record per delivery with request_id, kind, version, status, time and world calls", async () => {
    const h = start({
      handlers: {
        ticketCreated: async (_d, t) => {
          t.recordWorldCall({ tool: "helpdesk_get_ticket", args: { ticket_id: "T-1001" }, outcome: "ok" });
          return { status: "deferred", summary: "waiting on approval" };
        },
      },
    });
    await h.call(ticket("r-log"));
    expect(h.log.deliveries).toEqual([
      {
        run_id: null,
        request_id: "r-log",
        product_id: "ord-1",
        kind: "ticket.created",
        served_by_version: "1.0.0",
        status: "deferred",
        time: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
        virtual_now: "2026-12-01T09:15:00-05:00",
        message_id: "m-1",
        handle_ms: expect.any(Number),
        summary: "waiting on approval",
        world_calls: [
          { tool: "helpdesk_get_ticket", args: { ticket_id: "T-1001" }, outcome: "ok", at: expect.any(String) },
        ],
      },
    ]);
  });
});
