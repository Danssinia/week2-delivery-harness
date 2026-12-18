/**
 * Guiderails for model calls (brief: "A budget and a kill switch per run").
 *
 * - **Kill switch.** A flag in lasting memory, for one run or for every run (`*`). Set from the
 *   command line (`scripts/kill-switch.ts`) while the harness runs: memory is one SQLite file, so
 *   the running harness sees it on its next call. While it is on, no model is called (and, from
 *   piece 2, no money moves: the product runtime asks `killed()` before each one).
 * - **Budget per run.** Paid calls (OpenRouter) must reserve their estimated cost first. A call
 *   whose estimate would take the run past its budget is refused before it is sent. After the
 *   call, the reservation is settled to the real cost. What a run has spent is kept in memory, so
 *   it survives a restart. Reservations are counted too, so calls made at the same moment cannot
 *   overspend together. Free models need no reservation.
 */
import type { Memory } from "./memory.js";

const KILL = "kill_switch";
const SPEND = "model_spend_usd";
const ALL_RUNS = "*";

export type Reservation =
  | { ok: true; settle(actualUsd: number): void }
  | { ok: false; reason: "killed" | "over_budget"; detail: string };

export interface ModelGuard {
  /** True when the kill switch is on for this run or for all runs. */
  killed(runId: string | null | undefined): boolean;
  /** Turns the kill switch on or off for one run, or for all runs when runId is omitted. */
  setKill(on: boolean, runId?: string | null): void;
  /** Reserves `estimateUsd` of the run's budget before a paid call. */
  reserve(runId: string | null | undefined, estimateUsd: number): Reservation;
  /** Dollars the run has spent on settled calls. */
  spent(runId: string | null | undefined): number;
  readonly budgetUsd: number;
}

const runOf = (runId: string | null | undefined) => (runId && runId.trim() ? runId : "no-run");

export function createModelGuard(opts: { memory: Memory; budgetUsd: number }): ModelGuard {
  const { memory, budgetUsd } = opts;
  /** Reserved and not yet settled, per run (this process only). */
  const pending = new Map<string, number>();

  const spent = (runId: string | null | undefined) => memory.get<number>(SPEND, runOf(runId)) ?? 0;
  const killed = (runId: string | null | undefined) =>
    memory.get<boolean>(KILL, ALL_RUNS) === true || memory.get<boolean>(KILL, runOf(runId)) === true;

  return {
    budgetUsd,
    killed,
    spent,
    setKill(on, runId) {
      memory.put(KILL, runId ? runOf(runId) : ALL_RUNS, on);
    },
    reserve(runId, estimateUsd) {
      const run = runOf(runId);
      if (killed(runId)) return { ok: false, reason: "killed", detail: `kill switch is on for ${run}` };
      const est = Math.max(0, estimateUsd);
      const held = pending.get(run) ?? 0;
      const used = spent(runId);
      if (used + held + est > budgetUsd) {
        return {
          ok: false,
          reason: "over_budget",
          detail: `run ${run}: spent $${used.toFixed(4)} + reserved $${held.toFixed(4)} + this call ~$${est.toFixed(4)} > budget $${budgetUsd.toFixed(2)}`,
        };
      }
      pending.set(run, held + est);
      let settled = false;
      return {
        ok: true,
        settle(actualUsd) {
          if (settled) return;
          settled = true;
          pending.set(run, Math.max(0, (pending.get(run) ?? 0) - est));
          memory.put(SPEND, run, spent(runId) + Math.max(0, actualUsd));
        },
      };
    },
  };
}
