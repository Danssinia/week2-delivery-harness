/**
 * An in-memory stand-in for a Sim Hours run's world MCP door (`world.mcp_url`). It records every
 * call with the token that made it, answers like the guide says, and can be told to fail.
 *
 * Replies use the real world's envelope, seen in the factory-contract-check run (2026-12-16):
 * `{ok: true, data, error: null, grade: null}`, or `{ok: false, data: null, error: {code, message}}`.
 * `view`'s people are under `personas`, as in that run.
 */
import type { WorldAccess } from "../src/order-flow.js";
import type { RawToolResult, WorldConnection } from "../src/world-client.js";

export const FACTORY_TOKEN = "eyJ.factory";
export const APP_TOKEN = "eyJ.app";

/** Guide: "Each token sees only its allowed tools (others return tool_not_allowed)". */
const FACTORY_ONLY = new Set(["view", "ask_person", "practice_reset", "mark_build_complete", "report_change_live"]);

export interface WorldCall {
  tool: string;
  args: Record<string, unknown>;
  token: string;
  role: "factory" | "app" | "unknown";
}

export class FakeWorld {
  readonly calls: WorldCall[] = [];
  /** Canned answers per persona: question text (or a part of it) → answer. "*" matches any. */
  answers: Record<string, Array<[string, string]>> = {};
  people = [
    { id: "rosa", display_name: "Rosa Mendes", role: "head of customer operations", suggested_questions: ["What counts as success?"] },
    { id: "tomas", display_name: "Tomás Reyes", role: "finance lead", suggested_questions: [] },
    { id: "ivy", display_name: "Ivy Chen", role: "support team lead", suggested_questions: [] },
    { id: "sam", display_name: "Sam Okoro", role: "IT", suggested_questions: [] },
  ];
  policies = [{ policy_id: "returns", title: "Returns policy (version 1)" }];
  /** The next N calls to these tools answer 503 (as a tool error). */
  fail503: Record<string, number> = {};
  /** The next N calls to these tools throw a network error. */
  failNetwork: Record<string, number> = {};
  /** Tools that answer this error code every time. */
  errors: Record<string, string> = {};
  /** Answer each call after this many ms. */
  delayMs = 0;
  private marked: Record<string, unknown> | undefined;
  private seq = 0;
  connections = 0;

  /** The `connect` function the harness gets. */
  connect = async (access: WorldAccess): Promise<WorldConnection> => {
    this.connections++;
    return {
      callTool: (name, args) => this.handle(name, args, access.token),
      listTools: async () => [
        { name: "view", inputSchema: { type: "object", properties: {} } },
        {
          name: "ask_person",
          inputSchema: { type: "object", properties: { persona_id: {}, question: {} }, required: ["persona_id", "question"] },
        },
        { name: "policy_list", inputSchema: { type: "object", properties: {} } },
        { name: "policy_read", inputSchema: { type: "object", properties: { policy_id: {} }, required: ["policy_id"] } },
        { name: "mark_build_complete", inputSchema: { type: "object", properties: { order_id: {}, release: {} } } },
      ],
      close: async () => {},
    };
  };

  callsTo(tool: string) {
    return this.calls.filter((c) => c.tool === tool);
  }

  private async handle(tool: string, args: Record<string, unknown>, token: string): Promise<RawToolResult> {
    const role = token === FACTORY_TOKEN ? "factory" : token === APP_TOKEN ? "app" : "unknown";
    this.calls.push({ tool, args, token, role });
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
    if ((this.failNetwork[tool] ?? 0) > 0) {
      this.failNetwork[tool]!--;
      throw new Error("fetch failed: socket hang up");
    }
    if ((this.fail503[tool] ?? 0) > 0) {
      this.fail503[tool]!--;
      return err("service_unavailable", "help desk returned 503", { status: 503 });
    }
    if (this.errors[tool]) return err(this.errors[tool]!, "refused");
    if (role === "unknown") return err("unauthorized", "bad token");
    if (FACTORY_ONLY.has(tool) && role !== "factory") return err("tool_not_allowed", `${tool} needs the factory token`);

    switch (tool) {
      case "view":
        return ok({
          brief: "Halden Trail returns desk",
          personas: this.people,
          clock: { virtual_now: "2026-12-14T08:00:00-05:00" },
          phase: "build",
        });
      case "ask_person": {
        const persona = String(args.persona_id);
        const q = String(args.question);
        const canned = this.answers[persona]?.find(([k]) => k === "*" || q.includes(k));
        return ok({ persona_id: persona, answer: canned ? canned[1] : "" });
      }
      case "policy_list":
        return ok({ policies: this.policies });
      case "policy_read":
        return ok({ policy_id: args.policy_id, text: "R1 Return window. Unused items ... R12 Kits." });
      case "mark_build_complete": {
        if (!this.marked) {
          const release = args.release as Record<string, unknown>;
          this.marked = { order_id: args.order_id, product_id: release.product_id, version: release.version, seq: ++this.seq, repeat: false };
          return ok(this.marked);
        }
        return ok({ ...this.marked, repeat: true });
      }
      case "helpdesk_get_ticket":
        return ok({ ticket_id: args.ticket_id, ticket: { text: "" }, text: "Too big, want my money back.", replies: [] });
      case "helpdesk_note":
        return ok({ noted: true, idempotency_key: args.idempotency_key });
      default:
        return err("unknown_tool", tool);
    }
  }
}

export const ok = (data: Record<string, unknown>): RawToolResult => {
  const v = { ok: true, data, error: null, grade: null };
  return { structuredContent: v, content: [{ type: "text", text: JSON.stringify(v) }] };
};
export const err = (code: string, message: string, extra: Record<string, unknown> = {}): RawToolResult => {
  const v = { ok: false, data: null, error: { code, message, ...extra }, grade: null };
  return { structuredContent: v, content: [{ type: "text", text: JSON.stringify(v) }] };
};
