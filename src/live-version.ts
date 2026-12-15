/**
 * Which release is live, as `served_by_version` reports it on every delivery.
 *
 * DEFAULT (spec, Releases): "1.0.0" is policy version 1 (R1-R12), the release sent with
 * mark_build_complete; "1.1.0" is policy version 2, sent with report_change_live (ticket 18).
 * Until something is stored, "1.0.0" is live. Kept in memory, so it survives a restart.
 */
import type { Memory } from "./memory.js";

export interface LiveVersion {
  version: string;
  policy: 1 | 2;
  /** The virtual moment this version went live (set by the change order, ticket 18). */
  sinceVirtual?: string;
}

export const INITIAL_VERSION: LiveVersion = { version: "1.0.0", policy: 1 };

export function liveVersion(memory: Memory): LiveVersion {
  return memory.get<LiveVersion>("live_version", "current") ?? INITIAL_VERSION;
}

export function setLiveVersion(memory: Memory, v: LiveVersion): void {
  memory.put("live_version", "current", v);
}
