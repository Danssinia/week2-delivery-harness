/**
 * A home per product (plan piece 4): one GitHub repository per product per run, created by the
 * App in the org, with issues and commits made by the App's bot.
 *
 * - Names (plan decision 2): `<client-slug>-<run-short-id>`; rehearsals `rehearsal-check-<run-short-id>`.
 *   A change order is a new release in the SAME repository, never a new one.
 * - `ensureRepo` creates the private repository (or finds it after a restart) and a local working
 *   copy in `<workdir>/<name>/repo`. The remote URL holds no token.
 * - `ensureIssue` opens an issue once per key (kept in memory, so a retry or restart does not
 *   open it twice).
 * - `commit` writes files, commits as `<slug>[bot]` with a message that names the issue, the run,
 *   the ledger entry and the stage (`commitMessage`), and pushes. Git gets the token only through
 *   its environment (an http extraHeader in GIT_CONFIG_*): never in argv, a URL, .git/config or a log.
 * - `tag` pushes a release tag (`v1.0.0`); `worktree` checks a commit out into its own folder, so
 *   each version process runs exactly the code of its commit.
 * - `commitOnRemote` asks GitHub whether a commit is there (the gate for RELEASES.md).
 */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { GitHubError, type GitHubApp } from "./github-app.js";
import { retryGitHub, type GitHubRetryOptions } from "./github-retry.js";
import type { Logger } from "./log.js";
import type { Memory } from "./memory.js";

const run = promisify(execFile);

export interface ProductRepo {
  name: string;
  full_name: string;
  html_url: string;
  /** The local working copy. */
  dir: string;
}

export interface CommitInfo {
  /** One line: what the commit does. */
  title: string;
  issue: number;
  runId: string | null;
  /** The ledger entry of the stage that made it, e.g. "S7". */
  ledgerId: string;
  stage: string;
}

/** "Implement approvals (#3)" + a trailer naming issue, run, ledger entry and stage. */
export function commitMessage(c: CommitInfo): string {
  return [`${c.title} (#${c.issue})`, "", `Issue: #${c.issue}`, `Run: ${c.runId ?? "none"}`, `Ledger: ${c.ledgerId}`, `Stage: ${c.stage}`].join("\n");
}

/** Reads the trailer back (for checks that every commit names its issue, run and ledger entry). */
export function parseCommitMessage(msg: string): { issue?: number; run?: string; ledger?: string; stage?: string } {
  const get = (k: string) => new RegExp(`^${k}: (.+)$`, "m").exec(msg)?.[1]?.trim();
  const issue = get("Issue")?.replace("#", "");
  return { issue: issue ? Number(issue) : undefined, run: get("Run"), ledger: get("Ledger"), stage: get("Stage") };
}

/** `<slug>-<first 8 of the run id>`, lower case, safe for GitHub. */
export function repoNameFor(clientOrPrefix: string, runId: string): string {
  const slug = clientOrPrefix.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "product";
  const short = runId.toLowerCase().replace(/[^a-z0-9]/g, "").slice(-8) || "norun";
  return `${slug}-${short}`;
}

/** HARNESS_WORKDIR, else ~/.local/share/delivery-harness/work (outside the harness repository). */
export function defaultWorkdir(env: NodeJS.ProcessEnv = process.env): string {
  return env.HARNESS_WORKDIR?.trim() || join(homedir(), ".local", "share", "delivery-harness", "work");
}

export interface ProductReposOptions {
  gh: GitHubApp;
  memory: Memory;
  logger: Logger;
  /**
   * Where working copies and version worktrees go. DEFAULT `defaultWorkdir()`: OUTSIDE the harness
   * repository, so the builder (confined to its working copy) can never reach the harness's files,
   * its data folder or the hidden checks.
   */
  workdir?: string;
  /** The push URL for a repository. DEFAULT https://github.com/<full_name>.git (tests: a local bare repo). */
  remoteUrl?: (fullName: string) => string;
  /** Network retry settings for git pushes (tests: no real waiting). */
  retry?: GitHubRetryOptions;
}

export function createProductRepos(o: ProductReposOptions) {
  const { gh, memory, logger } = o;
  const workdir = resolve(o.workdir ?? defaultWorkdir());
  const remoteUrl = o.remoteUrl ?? ((full: string) => `https://github.com/${full}.git`);

  async function git(dir: string, args: string[], withToken = false): Promise<string> {
    const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
    if (withToken) {
      const basic = Buffer.from(`x-access-token:${await gh.token()}`).toString("base64");
      Object.assign(env, { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader", GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}` });
    }
    try {
      // A push or fetch that fails on the network is retried (a push of the same commit is safe to repeat).
      const exec = async () => (await run("git", args, { cwd: dir, env, maxBuffer: 16 * 1024 * 1024 })).stdout.trim();
      return withToken ? await retryGitHub(`git ${args[0]}`, async () => {
        try {
          return await exec();
        } catch (err) {
          const e = err as Error & { stderr?: string };
          throw new Error(String(e.stderr ?? e.message));
        }
      }, { ...o.retry, onRetry: (r) => logger.event("github_retry", r) }) : await exec();
    } catch (err) {
      const e = err as Error & { stderr?: string };
      // argv holds no secret; stderr is trimmed and kept for the error.
      throw new Error(`git ${args[0]} failed in ${dir}: ${String(e.stderr ?? e.message).trim().slice(0, 600)}`);
    }
  }

  async function ensureRepo(name: string, description: string): Promise<ProductRepo> {
    const known = memory.get<Omit<ProductRepo, "dir">>("product_repo", name);
    let meta = known;
    if (!meta) {
      try {
        // After a network failure the first try may have created it: look before creating again.
        const exists = async () => gh.api<{ full_name: string; html_url: string }>("GET", `/repos/${gh.org}/${name}`).catch((e) => (e instanceof GitHubError && e.status === 404 ? undefined : Promise.reject(e)));
        const r = await gh.api<{ full_name: string; html_url: string }>("POST", `/orgs/${gh.org}/repos`, {
          name,
          private: true,
          description: description.slice(0, 300),
          has_issues: true,
          auto_init: false,
        }, exists);
        meta = { name, full_name: r.full_name, html_url: r.html_url };
        logger.event("product_repo_created", { repo: r.full_name });
      } catch (err) {
        if (!(err instanceof GitHubError && err.status === 422)) throw err;
        const r = await gh.api<{ full_name: string; html_url: string }>("GET", `/repos/${gh.org}/${name}`);
        meta = { name, full_name: r.full_name, html_url: r.html_url };
        logger.event("product_repo_found", { repo: r.full_name });
      }
      memory.put("product_repo", name, meta);
    }
    const dir = join(workdir, name, "repo");
    if (!existsSync(join(dir, ".git"))) {
      mkdirSync(dir, { recursive: true });
      await git(dir, ["init", "-q", "-b", "main"]);
      await git(dir, ["remote", "add", "origin", remoteUrl(meta.full_name)]);
    }
    return { ...meta, dir };
  }

  async function ensureIssue(repo: ProductRepo, key: string, title: string, body: string): Promise<number> {
    const k = `${repo.full_name}#${key}`;
    const known = memory.get<number>("product_issue", k);
    if (known) return known;
    const t = title.slice(0, 250);
    // After a network failure the first try may have opened it: look for an issue with that title first.
    const existing = async () => (await gh.api<Array<{ number: number; title: string; pull_request?: unknown }>>("GET", `/repos/${repo.full_name}/issues?state=all&per_page=100`)).find((i) => i.title === t && !i.pull_request);
    const r = await gh.api<{ number: number }>("POST", `/repos/${repo.full_name}/issues`, { title: t, body: body.slice(0, 60_000) }, existing);
    memory.put("product_issue", k, r.number);
    logger.event("product_issue_created", { repo: repo.full_name, key, number: r.number });
    return r.number;
  }

  async function commit(repo: ProductRepo, files: Record<string, string>, info: CommitInfo): Promise<{ sha: string; changed: boolean }> {
    for (const [path, content] of Object.entries(files)) {
      const full = join(repo.dir, path);
      if (!full.startsWith(repo.dir)) throw new Error(`file outside the repository: ${path}`);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content);
    }
    return commitWorkingCopy(repo, info, Object.keys(files));
  }

  /** Commits what is in the working copy (all of it, or `paths`) and pushes. Used by the builder too. */
  async function commitWorkingCopy(repo: ProductRepo, info: CommitInfo, paths?: string[]): Promise<{ sha: string; changed: boolean }> {
    await git(repo.dir, ["add", "-A", "--", ...(paths?.length ? paths : ["."])]);
    const staged = await git(repo.dir, ["diff", "--cached", "--name-only"]);
    if (!staged) {
      const head = await git(repo.dir, ["rev-parse", "HEAD"]).catch(() => "");
      logger.event("product_commit_nothing", { repo: repo.full_name, title: info.title });
      return { sha: head, changed: false };
    }
    const me = await gh.botIdentity();
    await git(repo.dir, ["-c", `user.name=${me.name}`, "-c", `user.email=${me.email}`, "commit", "-q", "-m", commitMessage(info)]);
    const sha = await git(repo.dir, ["rev-parse", "HEAD"]);
    await git(repo.dir, ["push", "-q", "origin", "HEAD:main"], true);
    logger.event("product_commit", { repo: repo.full_name, sha, issue: info.issue, run_id: info.runId, ledger: info.ledgerId, stage: info.stage });
    return { sha, changed: true };
  }

  async function tag(repo: ProductRepo, name: string, sha: string): Promise<void> {
    const me = await gh.botIdentity();
    await git(repo.dir, ["-c", `user.name=${me.name}`, "-c", `user.email=${me.email}`, "tag", "-a", "-f", name, sha, "-m", `Release ${name}`]);
    await git(repo.dir, ["push", "-q", "-f", "origin", `refs/tags/${name}`], true);
  }

  /** A folder holding exactly `sha` (for a version process). Made once per sha. */
  async function worktree(repo: ProductRepo, sha: string): Promise<string> {
    const dest = join(workdir, repo.name, "versions", sha.slice(0, 12));
    if (!existsSync(join(dest, ".git"))) await git(repo.dir, ["worktree", "add", "-q", "--detach", dest, sha]);
    return dest;
  }

  async function commitOnRemote(repo: Pick<ProductRepo, "full_name">, sha: string): Promise<boolean> {
    try {
      await gh.api("GET", `/repos/${repo.full_name}/commits/${sha}`);
      return true;
    } catch (err) {
      if (err instanceof GitHubError && (err.status === 404 || err.status === 422)) return false;
      throw err;
    }
  }

  return { ensureRepo, ensureIssue, commit, commitWorkingCopy, tag, worktree, commitOnRemote, git };
}

export type ProductRepos = ReturnType<typeof createProductRepos>;
