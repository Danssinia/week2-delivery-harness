/**
 * The ledger (Final 3: "`ledger/`: every stage run for every product"; brief: "A ledger records
 * every stage run: product, stage, harness, model, tokens, cost, time, outcome and commit").
 *
 * Plain JSONL files, committed to the harness repository, so every figure in RESULTS.md has a
 * file behind it:
 *   ledger/<product>/stages.jsonl       one line per stage run (analyse, plan, implement, …)
 *   ledger/<product>/model-calls.jsonl  one line per model call (reader, examiner, analyse, …)
 * Calls that belong to no product yet go under `ledger/_harness/`.
 *
 * - Ids are short and sequential per product and file (`S1`, `S2`, … and `M1`, `M2`, …), so a
 *   commit message can name its ledger entry ("ledger S7").
 * - No prompt or answer text is written, only figures; every line is also passed through
 *   `maskSecrets` as a second guard.
 * - Money is in US dollars. `cost_kind` says what the figure is: `billed` (the provider said so),
 *   `estimate` (our price table × tokens, or Claude Code's own estimate under a subscription) or
 *   `free` (a free tier: always 0).
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { maskSecrets } from "./log.js";

export type CostKind = "billed" | "estimate" | "free";

export interface StageRunEntry {
  run_id: string | null;
  product_id: string;
  /** analyse | plan | implement | evaluate | examine | gate | … */
  stage: string;
  /** The coding harness or tool that ran the stage: "claude-code", "harness" (plain code), "nvidia", … */
  harness: string;
  /** The model, or "none" for a stage done in plain code. */
  model: string;
  tokens_in: number;
  tokens_out: number;
  cost_usd: number;
  cost_kind: CostKind;
  ms: number;
  /** ok | failed | retried | skipped | … */
  outcome: string;
  commit?: string | null;
  issue?: number | null;
  /** Which release the stage worked towards, e.g. "1.0.0". */
  version?: string | null;
  /** Retry number, 0 for the first try. */
  attempt?: number;
  note?: string;
}

export interface ModelCallEntry {
  run_id: string | null;
  product_id: string | null;
  /** Why the call was made: reader | examiner | analyse | plan | evaluate | discovery | … */
  purpose: string;
  /** What it served: a request_id, a stage entry id, a question id, … */
  ref: string | null;
  provider: string;
  model: string;
  tokens_in: number;
  tokens_out: number;
  /** `provider`: the provider's usage figures; `estimate`: characters ÷ 4. */
  usage_source: "provider" | "estimate";
  cost_usd: number;
  cost_kind: CostKind;
  ms: number;
  /** ok | killed | over_budget | weekly_cap | timeout | rate_limited | unavailable | refused | bad_request | gone | error */
  outcome: string;
  /** Why, when the call was refused or fell back (e.g. the weekly OpenRouter cap). */
  note?: string;
}

/** One retry of a network step (plan: "log every retry in the ledger"). */
export interface RetryEntry {
  run_id: string | null;
  product_id: string | null;
  /** relay_reconnect | world_call | setup_read */
  kind: string;
  /** The tool or step retried (view, tools/list, policy_read, relay, …). */
  what: string;
  attempt: number;
  /** How long it waits before the next try. */
  wait_ms: number;
  error: string;
  /** retrying | gave_up | recovered */
  outcome: string;
}

export type LedgerFile = "stages" | "model-calls" | "retries";

export interface Ledger {
  /** Writes one stage run; returns its id (e.g. "S3"). Pass an id from `reserveStage` to use it. */
  stage(entry: StageRunEntry, id?: string): string;
  /**
   * Takes the next stage id now, to be written later with `stage(entry, id)`: a commit message
   * must name its ledger entry, and that entry must name the commit.
   */
  reserveStage(productId: string): string;
  /** Writes one model call; returns its id (e.g. "M12"). */
  modelCall(entry: ModelCallEntry): string;
  /** Writes one retry; returns its id (e.g. "R3"). In ledger/<product>/retries.jsonl. */
  retry(entry: RetryEntry): string;
  /** Reads a product's lines back (for RESULTS, checks and tests). */
  read(productId: string | null, file: LedgerFile): Array<Record<string, unknown>>;
  /** Dollars spent with one provider since `sinceMs`, over every product's model-calls file (all runs). */
  spentSince(provider: string, sinceMs: number): number;
  readonly dir: string;
}

const NO_PRODUCT = "_harness";

/** A product id as a folder name: letters, digits, `.`, `_`, `-` only. */
export function ledgerFolder(productId: string | null | undefined): string {
  const p = (productId ?? "").trim();
  if (!p) return NO_PRODUCT;
  return p.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120);
}

export function createLedger(dir: string, now: () => Date = () => new Date()): Ledger {
  /** Next number per file, counted from the file once, then kept in memory. */
  const next = new Map<string, number>();

  const fileOf = (productId: string | null, file: LedgerFile) => join(dir, ledgerFolder(productId), `${file}.jsonl`);

  function take(path: string): number {
    if (!next.has(path)) {
      const lines = existsSync(path) ? readFileSync(path, "utf8").split("\n").filter((l) => l.trim()) : [];
      // The highest id written so far (reserved ids may be written out of order).
      const top = lines.reduce((m, l) => Math.max(m, Number(/"id":"[A-Z](\d+)"/.exec(l)?.[1] ?? 0)), 0);
      next.set(path, Math.max(top, lines.length) + 1);
    }
    const n = next.get(path)!;
    next.set(path, n + 1);
    return n;
  }

  function append(productId: string | null, file: LedgerFile, prefix: string, entry: object, reserved?: string): string {
    const path = fileOf(productId, file);
    const id = reserved ?? `${prefix}${take(path)}`;
    mkdirSync(join(dir, ledgerFolder(productId)), { recursive: true });
    const line = maskSecrets({ id, at: now().toISOString(), ...entry }) as Record<string, unknown>;
    appendFileSync(path, JSON.stringify(line) + "\n");
    return id;
  }

  return {
    dir,
    stage: (e, id) => append(e.product_id, "stages", "S", { ...e, cost_usd: roundUsd(e.cost_usd) }, id),
    reserveStage: (productId) => `S${take(fileOf(productId, "stages"))}`,
    modelCall: (e) => append(e.product_id, "model-calls", "M", { ...e, cost_usd: roundUsd(e.cost_usd) }),
    retry: (e) => append(e.product_id, "retries", "R", { ...e, error: e.error.slice(0, 300) }),
    spentSince(provider, sinceMs) {
      if (!existsSync(dir)) return 0;
      let total = 0;
      for (const folder of readdirSync(dir)) {
        const path = join(dir, folder, "model-calls.jsonl");
        if (!existsSync(path)) continue;
        for (const l of readFileSync(path, "utf8").split("\n")) {
          if (!l.trim()) continue;
          try {
            const c = JSON.parse(l) as { provider?: string; at?: string; cost_usd?: number };
            if (c.provider === provider && Date.parse(c.at ?? "") >= sinceMs) total += Number(c.cost_usd) || 0;
          } catch {
            /* a broken line is skipped */
          }
        }
      }
      return roundUsd(total);
    },
    read(productId, file) {
      const path = fileOf(productId, file);
      if (!existsSync(path)) return [];
      return readFileSync(path, "utf8")
        .split("\n")
        .filter((l) => l.trim())
        .map((l) => JSON.parse(l) as Record<string, unknown>);
    },
  };
}

/** Dollars kept to 6 decimals (a millionth of a dollar), so sums add up exactly enough. */
export function roundUsd(x: number): number {
  return Number.isFinite(x) ? Math.round(x * 1e6) / 1e6 : 0;
}

/** Monday 00:00 UTC of the week holding `ms` (OpenRouter's weekly limit resets on Monday). */
export function weekStartUtc(ms: number): number {
  const d = new Date(ms);
  const day = (d.getUTCDay() + 6) % 7; // Monday = 0
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - day);
}
