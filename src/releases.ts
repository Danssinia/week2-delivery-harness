/**
 * Release records (Final 3: "`RELEASES.md`: each release of each product, with its version,
 * commit, time and the Sim Hours run it was made in"; gate: "A commit in `RELEASES.md` that is not
 * in its product repository scores 1").
 *
 * - A release is recorded only after GitHub confirms its commit is in the product repository.
 * - Records are JSONL in the harness repository (`releases/records.jsonl`, committed); RELEASES.md
 *   is generated from them, never typed by hand.
 * - `kind`: `release` (v1.0.0), `change` (a change order's release, e.g. v1.1.0, in the same
 *   repository) or `fallback` (plan decision 1: the checked "hand everything to a person" version,
 *   released when nothing passed the gate in time; marked as such here and in CLAIMS.md).
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

export interface ReleaseRecord {
  product_id: string;
  repo: string;
  repo_url: string;
  version: string;
  commit: string;
  tag: string | null;
  run_id: string | null;
  /** best-safe: no build passed every check; the one with the most passing that broke no safety rule. */
  kind: "release" | "change" | "fallback" | "best-safe";
  made_at: string;
  /** The gate record that allowed it (piece 6), when there is one. */
  gate: string | null;
  /** The change order it answers (kind change). */
  change_order_id?: string | null;
  notes?: string;
}

export class ReleaseNotOnRemote extends Error {}

export async function recordRelease(path: string, rec: ReleaseRecord, commitOnRemote: (repo: string, sha: string) => Promise<boolean>): Promise<ReleaseRecord> {
  if (!/^[0-9a-f]{40}$/.test(rec.commit)) throw new ReleaseNotOnRemote(`not a full commit sha: ${rec.commit}`);
  if (!(await commitOnRemote(rec.repo, rec.commit))) throw new ReleaseNotOnRemote(`commit ${rec.commit} is not in ${rec.repo}: not recorded`);
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, JSON.stringify(rec) + "\n");
  return rec;
}

export function readReleases(path: string): ReleaseRecord[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as ReleaseRecord);
}

export function renderReleasesMd(records: ReleaseRecord[]): string {
  const lines = [
    "# Releases",
    "",
    "Generated from `releases/records.jsonl` by `scripts/releases-md.ts`. A release is recorded only after GitHub confirmed its commit is in the product repository.",
    "",
    "| Product | Version | Kind | Commit | Made (UTC) | Sim Hours run | Gate | Notes |",
    "|---|---|---|---|---|---|---|---|",
  ];
  for (const r of records) {
    const kind = r.kind === "fallback" ? "**FALLBACK** (hand everything to a person)" : r.kind === "best-safe" ? "**BEST SAFE** (failed some checks; broke no safety rule)" : r.kind;
    lines.push(
      `| [${r.repo}](${r.repo_url}) | ${r.version} | ${kind} | [\`${r.commit.slice(0, 7)}\`](${r.repo_url}/commit/${r.commit}) | ${r.made_at} | \`${r.run_id ?? "none"}\` | ${r.gate ?? "—"} | ${(r.notes ?? "").replace(/\|/g, "\\|")} |`,
    );
  }
  if (records.length === 0) lines.push("| — | — | — | — | — | — | — | No release yet. |");
  return lines.join("\n") + "\n";
}
