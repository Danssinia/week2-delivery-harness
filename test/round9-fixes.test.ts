import { describe, expect, it } from "vitest";
import { memoryLogger } from "../src/log.js";
import { openMemory } from "../src/memory.js";
import { createModelGuard } from "../src/model-guard.js";
import { chatTool, fallbackSource, handoffChannel } from "../src/release.js";
import { readFieldFresh } from "../src/runtime/fields.js";
import { ChannelBook, createHarnessOps, moldChannels, type OpScope } from "../src/runtime/harness-ops.js";
import { WorldError, type WorldClient } from "../src/world-client.js";

const RUN = "run-9";

function setup(o: { failPost?: () => Error | undefined; channels?: ChannelBook } = {}) {
  const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
  const client: WorldClient = {
    role: "app",
    async call(tool, args = {}) {
      calls.push({ tool, args });
      if (tool === "teamchat_post") {
        const e = o.failPost?.();
        if (e) throw e;
      }
      return { ok: true };
    },
    async listTools() {
      return [];
    },
    async close() {},
  } as WorldClient;
  const memory = openMemory(":memory:");
  const { logger, events } = memoryLogger();
  const ops = createHarnessOps({ memory, logger, guard: createModelGuard({ memory, budgetUsd: 1 }), models: [], client: () => client, channels: o.channels });
  const recorded: Array<{ tool: string; outcome: string }> = [];
  const scope: OpScope = { run_id: RUN, product_id: "p", ref: "REQ-1", version: "1.0.0", tools: { recordWorldCall: (c: { tool: string; outcome: string }) => recorded.push({ tool: c.tool, outcome: c.outcome }) } as never };
  const world = (tool: string, args: Record<string, unknown> = {}) => ops("world", { tool, args }, scope) as Promise<Record<string, unknown>>;
  return { calls, events, recorded, world };
}

describe("team chat stops after the first failed post", () => {
  it("skips every later post once one fails with channel_unknown, and the help desk calls still go through", async () => {
    const t = setup({ failPost: () => new WorldError("teamchat_post", "channel_unknown", "no channel #care") });
    await expect(t.world("teamchat_post", { channel: "care", text: "a" })).rejects.toThrow(/channel_unknown/);
    const r = await t.world("teamchat_post", { channel: "care", text: "b" });
    expect(r.skipped).toMatch(/closed/);
    await t.world("helpdesk_set_status", { ticket_id: "T-1", status: "with_person" });
    expect(t.calls.map((c) => c.tool)).toEqual(["teamchat_post", "helpdesk_set_status"]);
    expect(t.recorded.map((c) => c.outcome.split(":")[0])).toEqual(["error", "skipped", "ok"]);
  });

  it("closes on any 4xx-like failure but not on an outage or timeout", async () => {
    let n = 0;
    const t = setup({ failPost: () => (++n === 1 ? new WorldError("teamchat_post", "service_unavailable", "503") : n === 2 ? new WorldError("teamchat_post", "forbidden", "403") : undefined) });
    await expect(t.world("teamchat_post", { channel: "x", text: "1" })).rejects.toThrow();
    await expect(t.world("teamchat_post", { channel: "x", text: "2" })).rejects.toThrow(/forbidden/);
    expect((await t.world("teamchat_post", { channel: "x", text: "3" })).skipped).toBeTruthy();
    expect(t.calls.filter((c) => c.tool === "teamchat_post")).toHaveLength(2);
  });

  it("logs the error text of the first failed post once per run", async () => {
    const t = setup({ failPost: () => new WorldError("teamchat_post", "channel_unknown", "no channel named care") });
    await expect(t.world("teamchat_post", { channel: "care", text: "a" })).rejects.toThrow();
    await t.world("teamchat_post", { channel: "care", text: "b" });
    const e = t.events.filter((x) => x.event === "teamchat_post_first_failure");
    expect(e).toHaveLength(1);
    expect(String(e[0]!.error)).toContain("no channel named care");
    expect(e[0]!.code).toBe("channel_unknown");
  });

  it("does not treat an approval request as a chat post", async () => {
    const t = setup({ failPost: () => new WorldError("teamchat_post", "channel_unknown", "x") });
    await expect(t.world("teamchat_post", { channel: "a", text: "1" })).rejects.toThrow();
    await t.world("teamchat_request_approval", { channel: "refund-approvals", amount: 1 });
    expect(t.calls.at(-1)!.tool).toBe("teamchat_request_approval");
  });
});

describe("channel names come only from discovery or the world", () => {
  it("skips a post to a channel nobody named, sends one to a mold channel, learns channels from replies", async () => {
    const book = new ChannelBook();
    book.add(RUN, moldChannels({ summary: "", decisions: [{ decision: "Escalations go to #refund-desk." }] }));
    const t = setup({ channels: book });
    expect((await t.world("teamchat_post", { channel: "care", text: "x" })).skipped).toMatch(/not named/);
    expect(t.calls).toHaveLength(0);
    await t.world("teamchat_post", { channel: "#Refund-Desk", text: "y" });
    expect(t.calls).toHaveLength(1);
    book.learn(RUN, { policy: "Kitchen issues: post in #kitchen-ops", channels: [{ name: "front-desk" }] });
    expect(book.has(RUN, "kitchen-ops")).toBe(true);
    expect(book.has(RUN, "front-desk")).toBe(true);
    expect(book.has("other-run", "kitchen-ops")).toBe(false);
  });

  it("the fallback posts only to a channel the mold names", () => {
    const tools = [{ name: "teamchat_post", inputSchema: { properties: { channel: {}, text: {} } } }] as never;
    expect(handoffChannel({ decisions: [{ decision: "No channel mentioned." }] } as never)).toBeNull();
    expect(fallbackSource(tools, null)).toContain("const CHAT: { tool: string; channelArg: string; textArg: string; channel: string } | null = null;");
    expect(chatTool(tools)).not.toBeNull();
    expect(fallbackSource(tools, "care-team")).toContain('"channel":"care-team"');
  });
});

describe("a missing field is re-read once before handing off", () => {
  it("makes a fresh call when the field is missing, and not otherwise", async () => {
    let n = 0;
    const r = await readFieldFresh(async () => (++n === 1 ? { id: 1 } : { id: 1, cutoff_time: "10:00" }), "cutoff_time");
    expect(n).toBe(2);
    expect(r).toMatchObject({ value: "10:00", reread: true });
    n = 0;
    const ok = await readFieldFresh(async () => (++n, { cutoff_time: "09:00" }), "cutoff_time");
    expect(n).toBe(1);
    expect(ok.reread).toBe(false);
  });

  it("calls only twice and logs field_missing once when the field never comes", async () => {
    const log: string[] = [];
    let n = 0;
    const r = await readFieldFresh(async () => (++n, { id: 1 }), "never_there_field", { log: (e) => log.push(e) });
    expect(n).toBe(2);
    expect(r.value).toBeUndefined();
    expect(log).toEqual(["field_reread", "field_missing"]);
  });
});
