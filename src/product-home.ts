/**
 * Sets up a product's home from its mold (plan piece 4), all as the App's bot:
 *   1. the repository (`<client>-<run>` or `rehearsal-check-<run>`), private, in the org;
 *   2. issue "Mold v1: <client>", and a commit of mold.md + mold.json + README.md that names it,
 *      the run and discovery's ledger entry;
 *   3. one issue per decision area and per scheduled job (src/mold-issues.ts).
 * Safe to run again after a restart: the repository, issues and commit are each made once.
 */
import type { Mold } from "./mold.js";
import { renderMold } from "./mold.js";
import { issuesFromMold, moldIssue } from "./mold-issues.js";
import { repoNameFor, type ProductRepo, type ProductRepos } from "./product-repo.js";

export interface ProductHome {
  repo: ProductRepo;
  moldIssue: number;
  moldCommit: string;
  issues: Array<{ key: string; number: number; title: string; decisions: string[] }>;
}

export function productReadme(m: Mold, repo: string): string {
  return [
    `# ${m.client_name}`,
    "",
    m.summary,
    "",
    `Built by the delivery harness (the GitHub App \`danssinia-delivery-harness[bot]\`) for Sim Hours run \`${m.run_id ?? "none"}\`.`,
    "",
    "- `mold.md` / `mold.json`: the decisions this product is built from, each with its reason; DEFAULTs are marked.",
    "- `src/product.ts`: the product, written by the builder stage from the issues, against the harness's runtime API.",
    "- Every commit names its issue, the run and the ledger entry of the stage that made it.",
    "- The checks that gate each release are kept outside this repository, where the builder cannot read them.",
    "",
    `Repository: ${repo}`,
  ].join("\n") + "\n";
}

export async function setUpProductHome(
  repos: ProductRepos,
  m: Mold,
  opts: { repoPrefix?: string; discoveryLedgerId: string },
): Promise<ProductHome> {
  const name = repoNameFor(opts.repoPrefix ?? m.client_name, m.run_id ?? "norun");
  const repo = await repos.ensureRepo(name, `${m.client_name}: built by the delivery harness from its mold (run ${m.run_id ?? "none"}).`);

  const mi = moldIssue(m);
  const moldIssueNo = await repos.ensureIssue(repo, mi.key, mi.title, mi.body);
  const { sha } = await repos.commit(
    repo,
    { "mold.md": renderMold(m), "mold.json": JSON.stringify(m, null, 2) + "\n", "README.md": productReadme(m, repo.html_url) },
    { title: `Mold v${m.mold_version} from discovery`, issue: moldIssueNo, runId: m.run_id, ledgerId: opts.discoveryLedgerId, stage: "discovery" },
  );

  const issues: ProductHome["issues"] = [];
  for (const p of issuesFromMold(m)) {
    issues.push({ key: p.key, number: await repos.ensureIssue(repo, p.key, p.title, p.body), title: p.title, decisions: p.decisions });
  }
  return { repo, moldIssue: moldIssueNo, moldCommit: sha, issues };
}
