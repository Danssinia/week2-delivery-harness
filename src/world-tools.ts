/**
 * Which tools a world offers, and which a job needs.
 *
 * Worlds differ: the factory-contract-check world (2026-12-16) offers `payments_get`,
 * `payments_issue_credit`, `helpdesk_search`, `helpdesk_merge`, `report_change_live` and no
 * `policy_list`/`policy_read`, while Halden Trail's guide names `payments_get_order`,
 * `payments_credit`, `policy_list` and others. So the build job records the world's tool names
 * (from tools/list) per product, and a job checks the tools it needs before it starts: a missing
 * one is logged and the ticket goes to a person, never guessed.
 */
import type { Memory } from "./memory.js";

/** Halden Trail's tool names, from the guide (spec, Modules 5). Needed by the refund desk (ticket 13). */
export const HALDEN_TICKET_TOOLS = [
  "helpdesk_get_ticket",
  "helpdesk_reply",
  "helpdesk_note",
  "helpdesk_set_status",
  "helpdesk_customer_returns",
  "payments_get_order",
  "payments_find_orders",
  "payments_refund",
  "payments_credit",
  "payments_exchange",
  "payments_replacement",
  "payments_label",
  "teamchat_request_approval",
  "teamchat_post",
  "teamchat_get_approval",
] as const;

/** Optional everywhere: the build goes on without them. */
export const POLICY_TOOLS = ["policy_list", "policy_read"] as const;

/** `scope` is `runKey(run_id, product_id)`: each run's world has its own tools. */
export function rememberWorldTools(memory: Memory, scope: string, names: string[]): void {
  memory.put("world_tools", scope, [...new Set(names)].sort());
}

/** The tool names the world offered for this run and product, or undefined if never listed. */
export function worldTools(memory: Memory, scope: string): string[] | undefined {
  return memory.get<string[]>("world_tools", scope);
}

/** The needed tools the world does not offer. Unknown (never listed) → none reported missing. */
export function missingTools(offered: string[] | undefined, needed: readonly string[]): string[] {
  if (!offered) return [];
  const have = new Set(offered);
  return needed.filter((t) => !have.has(t));
}
