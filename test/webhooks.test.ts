/**
 * Seam 1, ticket 16: approval.decided and refund.settled as relay webhook items, in normal,
 * duplicated and shuffled orders, through the fake world.
 */
import { afterEach, describe, expect, it } from "vitest";
import { createFrontDoor } from "../src/front-door.js";
import { parseInboxItem } from "../src/inbox-item.js";
import type { PendingApproval } from "../src/refund-desk.js";
import { createItemHandler, RelayLoop, rememberReplies } from "../src/relay-loop.js";
import { runKey } from "../src/run-scope.js";
import { createWebhookHandler, parseWebhookItem } from "../src/webhook.js";
import { E_TEXTS } from "./e-examples.js";
import { FakeRelay } from "./fake-relay.js";
import { E2_ORDER, RUN, setup } from "./refund-desk-harness.js";

const E2_TEXT = E_TEXTS.find((e) => e.id === "E2")!.text;
let n = 0;
/** A webhook item as we expect the relay to send it (GUESS: body + webhook_id; see src/webhook.ts). */
const item = (webhookId: string, type: string, data: Record<string, unknown>) => ({
  message_id: `msg-${++n}`,
  run_id: RUN,
  kind: "webhook",
  webhook_id: webhookId,
  sent_at: new Date().toISOString(),
  body: { type, timestamp: "2026-12-14T08:20:00-05:00", data },
});
const approved = (wh: string, id = "AP-1", decision = "approved") => item(wh, "approval.decided", { approval_id: id, subject: "x", amount: 41200, decision, by: "tomas" });
const settled = (wh: string, id = "RF-1") => item(wh, "refund.settled", { refund_id: id, order_id: "HT-10388", amount: 41200, status: "settled" });

/** E2 up to the approval request, plus a webhook handler on the same desk. */
async function e2(replyWithinMs = 8_000) {
  const s = setup();
  s.ticket("T-2", E2_TEXT, E2_ORDER);
  const first = await s.send("T-2", "HT-10388");
  expect(first.status).toBe("deferred");
  const hook = createWebhookHandler({ memory: s.memory, logger: s.log.logger, desk: s.desk, replyWithinMs });
  const callsBefore = s.world.calls.length;
  const handle = async (raw: Record<string, unknown>) => {
    const r = await hook(parseInboxItem(raw)!);
    await hook.idle();
    return r;
  };
  const worldCallsSince = () => s.world.calls.slice(callsBefore).map((c) => c.tool);
  return { ...s, hook, handle, worldCallsSince };
}

describe("approval.decided", () => {
  it("E2 approved → exactly one refund of 41200 (ticket + line key, with reason), reply naming R1, R5, R10, solved", async () => {
    const s = await e2();
    expect(await s.handle(approved("wh-1"))).toEqual({ output: {} });
    expect(s.h.refunds).toEqual([{ order_id: "HT-10388", line_id: "L1", amount: 41200, key: `${RUN}:T-2:L1:refund` }]);
    expect(s.world.callsTo("payments_refund")[0]!.args.reason).toMatch(/R1, R5, R10/);
    expect(s.h.replies).toHaveLength(1);
    for (const r of ["R1:", "R5:", "R10:"]) expect(s.h.replies[0]!.text).toContain(r);
    expect(s.h.replies[0]!.text).toMatch(/\$412\.00/);
    expect(s.h.statuses).toEqual([{ ticket_id: "T-2", status: "solved" }]);
    expect(s.worldCallsSince()).toEqual(["payments_get_order", "payments_refund", "helpdesk_reply", "helpdesk_set_status"]);
    expect(s.memory.get<PendingApproval>("pending_approval", runKey(RUN, "AP-1"))).toMatchObject({ state: "approved", decided_by: "tomas" });
    expect(s.log.events.find((e) => e.event === "webhook_handled")).toMatchObject({ webhook_id: "wh-1", type: "approval.decided", approval_id: "AP-1", outcome: "approved" });
  });

  it("the same webhook again (same webhook id) → no world calls", async () => {
    const s = await e2();
    await s.handle(approved("wh-1"));
    const after = s.world.calls.length;
    expect(await s.handle(approved("wh-1"))).toEqual({ output: {} });
    expect(s.world.calls.length).toBe(after);
    expect(s.log.events.some((e) => e.event === "webhook_duplicate" && e.webhook_id === "wh-1")).toBe(true);
  });

  it("the same approval_id under a new webhook id → no world calls", async () => {
    const s = await e2();
    await s.handle(approved("wh-1"));
    const after = s.world.calls.length;
    await s.handle(approved("wh-2"));
    expect(s.world.calls.length).toBe(after);
    expect(s.log.events.find((e) => e.event === "webhook_handled" && e.webhook_id === "wh-2")).toMatchObject({ outcome: "already_decided" });
    expect(s.h.refunds).toHaveLength(1);
  });

  it("two copies at the same moment → one refund", async () => {
    const s = await e2();
    await Promise.all([s.hook(parseInboxItem(approved("wh-1"))!), s.hook(parseInboxItem(approved("wh-2"))!)]);
    await s.hook.idle();
    expect(s.h.refunds).toHaveLength(1);
    expect(s.h.replies).toHaveLength(1);
  });

  it("a duplicate that gets past memory is stopped by the stored refund key, then by the order's refunded amount", async () => {
    const s = await e2();
    await s.handle(approved("wh-1"));
    const p = s.memory.get<PendingApproval>("pending_approval", runKey(RUN, "AP-1"))!;
    // As if the approval were stored again under another id (e.g. a lost write): our per-line record stops it.
    s.memory.put("pending_approval", runKey(RUN, "AP-X"), { ...p, approval_id: "AP-X", state: "pending" });
    await s.handle(approved("wh-3", "AP-X"));
    // And without our refund record, the order shows nothing left on the line.
    s.memory.put("money_done", runKey(RUN, "money:HT-10388:L1:refund"), null);
    s.memory.put("pending_approval", runKey(RUN, "AP-Y"), { ...p, approval_id: "AP-Y", state: "pending" });
    await s.handle(approved("wh-4", "AP-Y"));
    expect(s.h.refunds).toHaveLength(1);
    expect(s.world.callsTo("payments_refund")).toHaveLength(1);
    expect(s.log.events.some((e) => e.event === "refund_already_on_order")).toBe(true);
  });

  it("rejected → no money call, an internal note, with_person", async () => {
    const s = await e2();
    await s.handle(approved("wh-1", "AP-1", "rejected"));
    expect(s.h.refunds).toEqual([]);
    expect(s.h.replies).toEqual([]);
    expect(s.h.notes.at(-1)!.text).toMatch(/AP-1 was rejected by tomas: no refund of \$412\.00/);
    expect(s.h.statuses).toEqual([{ ticket_id: "T-2", status: "with_person" }]);
    // An "approved" arriving after the rejection changes nothing.
    await s.handle(approved("wh-2", "AP-1", "approved"));
    expect(s.h.refunds).toEqual([]);
  });

  it("an unknown approval_id → logged, no action", async () => {
    const s = await e2();
    await s.handle(approved("wh-9", "AP-404"));
    expect(s.worldCallsSince()).toEqual([]);
    expect(s.log.events.find((e) => e.event === "webhook_unknown_approval")).toMatchObject({ approval_id: "AP-404" });
  });

  it("a failed payout → note and with_person, never a second try on its own", async () => {
    const s = await e2();
    s.world.errors.payments_refund = "amount_exceeds_remaining";
    await s.handle(approved("wh-1"));
    expect(s.h.refunds).toEqual([]);
    expect(s.h.notes.at(-1)!.text).toMatch(/approved, but paying out failed/);
    expect(s.h.statuses).toEqual([{ ticket_id: "T-2", status: "with_person" }]);
    expect(s.memory.get<PendingApproval>("pending_approval", runKey(RUN, "AP-1"))!.state).toBe("failed");
  });
});

describe("refund.settled and order of arrival", () => {
  it("settled before and after a duplicate approval, shuffled → recorded once, one refund, no world change from settled", async () => {
    const s = await e2();
    await s.handle(settled("wh-s1")); // arrives before the approval it belongs to
    expect(s.worldCallsSince()).toEqual([]);
    await s.handle(approved("wh-1"));
    await s.handle(approved("wh-2"));
    const before = s.world.calls.length;
    await s.handle(settled("wh-s1")); // same webhook id
    await s.handle(settled("wh-s2")); // same refund_id, new webhook id
    expect(s.world.calls.length).toBe(before);
    expect(s.h.refunds).toHaveLength(1);
    expect(s.memory.get("refund_settled", runKey(RUN, "RF-1"))).toMatchObject({ refund_id: "RF-1", webhook_id: "wh-s1", known_refund: false });
    expect(s.memory.get("refund", runKey(RUN, "RF-1"))).toMatchObject({ refund_id: "RF-1", amount_cents: 41200, settled: true });
    expect(s.log.events.find((e) => e.event === "webhook_handled" && e.webhook_id === "wh-s2")).toMatchObject({ outcome: "duplicate_settled" });
  });

  it("settled after the refund → recorded against the known refund", async () => {
    const s = await e2();
    await s.handle(approved("wh-1"));
    await s.handle(settled("wh-s1"));
    expect(s.memory.get("refund", runKey(RUN, "RF-1"))).toMatchObject({ settled: true });
    expect(s.log.events.find((e) => e.event === "webhook_handled" && e.webhook_id === "wh-s1")).toMatchObject({ outcome: "settled_recorded" });
  });
});

describe("webhook items over the relay", () => {
  const loops: RelayLoop[] = [];
  afterEach(async () => {
    await Promise.all(loops.splice(0).map((l) => l.stop()));
  });

  it("answered {} through the relay loop, in time", async () => {
    const s = await e2();
    const relay = new FakeRelay();
    const loop = new RelayLoop({
      relay,
      logger: s.log.logger,
      handle: rememberReplies(createItemHandler(createFrontDoor({ deliver: s.deliver }), s.log.logger, s.hook), s.memory, s.log.logger),
      minEmptyPollMs: 0,
      staggerMs: 0,
    });
    loops.push(loop);
    loop.start();
    const it1 = approved("wh-1");
    const t0 = Date.now();
    relay.push(it1);
    await relay.waitForReplies([it1.message_id]);
    expect(relay.replies.get(it1.message_id)).toEqual({ output: {} });
    expect(Date.now() - t0).toBeLessThan(10_000);
    await s.hook.idle();
    expect(s.h.refunds).toHaveLength(1);
  });

  it("replies {} before slow work ends; the work still finishes", async () => {
    const s = await e2(30);
    s.world.delayMs = 40;
    const t0 = Date.now();
    const r = await s.hook(parseInboxItem(approved("wh-1"))!);
    expect(r).toEqual({ output: {} });
    expect(Date.now() - t0).toBeLessThan(150);
    expect(s.log.events.some((e) => e.event === "webhook_replied_early")).toBe(true);
    await s.hook.idle();
    expect(s.h.refunds).toHaveLength(1);
    expect(s.h.statuses).toEqual([{ ticket_id: "T-2", status: "solved" }]);
  });

  it("reads other likely item shapes and logs the guess with the whole item", () => {
    const raw = { message_id: "m", run_id: RUN, kind: "webhook", headers: { "webhook-id": "wh-h" }, payload: JSON.stringify({ type: "refund.settled", timestamp: "t", data: { refund_id: "RF-9" } }) };
    const p = parseWebhookItem(parseInboxItem(raw)!);
    expect(p).toMatchObject({ ok: true, ev: { webhookId: "wh-h", type: "refund.settled", data: { refund_id: "RF-9" } }, guesses: ['envelope read from "payload"'] });
    const noId = parseWebhookItem(parseInboxItem({ message_id: "m2", run_id: RUN, kind: "webhook", body: { type: "approval.decided", data: { approval_id: "AP-1" } } })!);
    expect(noId).toMatchObject({ ok: true, ev: { webhookId: "approval.decided:AP-1" } });
  });
});

describe("webhook items read tolerantly; the approval request fits the real schema (run-2 fix 5)", () => {
  const envelope = { type: "approval.decided", timestamp: "2026-12-14T08:20:00-05:00", data: { approval_id: "AP-1", subject: "x", amount: 41200, decision: "approved", by: "tomas" } };
  const base = { message_id: "msg-x", run_id: RUN, kind: "webhook", sent_at: new Date().toISOString() };

  it.each([
    ["args", { ...base, args: envelope }],
    ["payload", { ...base, payload: envelope }],
    ["body as a JSON string", { ...base, body: JSON.stringify(envelope) }],
    ["args.payload (one level down)", { ...base, args: { payload: envelope, headers: { "webhook-id": "wh-9" } } }],
    ["args.body as a JSON string", { ...base, args: { body: JSON.stringify(envelope) } }],
  ])("the guide's {type, timestamp, data} under %s", (_where, raw) => {
    const p = parseWebhookItem(parseInboxItem(raw as Record<string, unknown>)!);
    expect(p.ok).toBe(true);
    if (p.ok) expect(p.ev).toMatchObject({ type: "approval.decided", timestamp: "2026-12-14T08:20:00-05:00", data: { approval_id: "AP-1", decision: "approved", by: "tomas" } });
  });

  it("the webhook id under args.headers is used", () => {
    const p = parseWebhookItem(parseInboxItem({ ...base, args: { payload: envelope, headers: { "webhook-id": "wh-9" } } })!);
    expect(p.ok && p.ev.webhookId).toBe("wh-9");
  });

  it("the first webhook of a run is logged whole, once", async () => {
    const s = await e2();
    await s.handle(approved("wh-1"));
    await s.handle(settled("wh-2"));
    const first = s.log.events.filter((e) => e.event === "webhook_first_seen");
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ type: "approval.decided", item: { webhook_id: "wh-1", body: { type: "approval.decided" } } });
  });

  it.each([["approve"], ["Approved"], ["yes"]])("decision %s counts as approved", async (word) => {
    const s = await e2();
    await s.handle(approved("wh-1", "AP-1", word));
    expect(s.h.refunds).toHaveLength(1);
  });

  it("decision 'denied' counts as rejected: no money, with_person", async () => {
    const s = await e2();
    await s.handle(approved("wh-1", "AP-1", "denied"));
    expect(s.h.refunds).toEqual([]);
    expect(s.h.statuses).toEqual([{ ticket_id: "T-2", status: "with_person" }]);
  });

  it("teamchat_request_approval gets exactly the real schema's fields (no summary)", async () => {
    const s = await e2();
    const call = s.world.callsTo("teamchat_request_approval")[0]!;
    expect(Object.keys(call.args).sort()).toEqual(["amount", "channel", "idempotency_key", "reason", "subject"]);
    expect(call.args).toMatchObject({ channel: "refund-approvals", amount: 41200 });
    expect(String(call.args.subject).length).toBeLessThanOrEqual(200);
  });
});
