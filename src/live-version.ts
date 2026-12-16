/**
 * Which release is live, as `served_by_version` reports it on every delivery.
 *
 * DEFAULT (spec, Releases): "1.0.0" is policy version 1 (R1-R12), the release sent with
 * mark_build_complete; "1.1.0" is policy version 2, sent with report_change_live (ticket 18).
 * Until something is stored, "1.0.0" is live. Kept in memory, so it survives a restart.
 * Kept per run and product (`runKey(run_id, product_id)`): a new run starts at "1.0.0" again.
 */
import type { Memory } from "./memory.js";

export interface LiveVersion {
  version: string;
  policy: 1 | 2;
  /** The virtual moment this version went live (set by the change order, ticket 18). */
  sinceVirtual?: string;
  /** The version live before the change (what policy 1 is served as). */
  previous?: string;
  /** The change order that made this version live. */
  changeOrderId?: string;
}

export const INITIAL_VERSION: LiveVersion = { version: "1.0.0", policy: 1 };

/** `scope` is `runKey(run_id, product_id)`. */
export function liveVersion(memory: Memory, scope: string): LiveVersion {
  return memory.get<LiveVersion>("live_version", scope) ?? INITIAL_VERSION;
}

/**
 * The release name for a decision made under `policy`: "1.1.0" (or the live change version) for
 * version 2; the version live before the change (else "1.0.0") for version 1. So a ticket opened
 * before the change but served after it still says it was decided by "1.0.0".
 */
export function releaseFor(lv: LiveVersion, policy: 1 | 2): string {
  if (policy === 2) return lv.policy === 2 ? lv.version : "1.1.0";
  return lv.policy === 2 ? (lv.previous ?? INITIAL_VERSION.version) : lv.version;
}

export function setLiveVersion(memory: Memory, v: LiveVersion, scope: string): void {
  memory.put("live_version", scope, v);
}
