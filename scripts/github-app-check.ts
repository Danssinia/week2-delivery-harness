/**
 * GitHub App check: can the harness act on GitHub under its own identity (PLAN B2)?
 *
 *   JWT (RS256, the app's private key) → installation access token → create a private repo
 *   "app-check-<timestamp>" in GITHUB_ORG → one issue → one commit (README) by `git push` →
 *   print who GitHub says made each → delete the repo (always, also after a failure).
 *
 * Settings from .env: GITHUB_APP_ID, GITHUB_APP_INSTALLATION_ID, GITHUB_APP_PRIVATE_KEY_PATH,
 * GITHUB_ORG. The key and the token are never printed, logged, put in a URL or in argv: git gets
 * the token through an http.extraHeader set in its environment (GIT_CONFIG_*).
 *
 * Needs the app's installation permissions: Administration (write, to create and delete repos),
 * Contents (write), Issues (write), Metadata (read).
 *
 * Run: npx tsx scripts/github-app-check.ts
 */
import { createSign } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const API = "https://api.github.com";

process.loadEnvFile(".env");

function setting(name: string): string {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`${name} is not set in .env`);
  return v;
}

const appId = setting("GITHUB_APP_ID");
const installationId = setting("GITHUB_APP_INSTALLATION_ID");
const keyPath = setting("GITHUB_APP_PRIVATE_KEY_PATH");
const org = setting("GITHUB_ORG");

function b64url(data: string | Buffer): string {
  return Buffer.from(data).toString("base64url");
}

/** GitHub's app JWT: iat 60 s in the past (clock drift), exp under 10 minutes, iss the app id. */
function appJwt(): string {
  const now = Math.floor(Date.now() / 1000);
  const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const body = b64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: appId }));
  const signer = createSign("RSA-SHA256");
  signer.update(`${head}.${body}`);
  return `${head}.${body}.${b64url(signer.sign(readFileSync(keyPath, "utf8")))}`;
}

/** A GitHub REST call. Errors carry status and GitHub's message only, never the credential. */
async function gh<T = any>(method: string, path: string, auth: string, body?: unknown): Promise<T> {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${auth}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "delivery-harness-app-check",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) {
    let msg = text;
    try { msg = JSON.parse(text).message ?? text; } catch { /* keep text */ }
    throw new Error(`${method} ${path} → ${res.status}: ${msg}`);
  }
  return (text ? JSON.parse(text) : undefined) as T;
}

function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}): string {
  return execFileSync("git", args, { cwd, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] })
    .toString()
    .trim();
}

async function main(): Promise<void> {
  const jwt = appJwt();
  const app = await gh<{ slug: string; name: string }>("GET", "/app", jwt);
  console.log(`App: ${app.name} (slug ${app.slug})`);

  const { token, expires_at } = await gh<{ token: string; expires_at: string }>(
    "POST", `/app/installations/${installationId}/access_tokens`, jwt,
  );
  console.log(`Installation token: obtained (expires ${expires_at}; not shown)`);

  const botLogin = `${app.slug}[bot]`;
  const bot = await gh<{ id: number; login: string }>("GET", `/users/${encodeURIComponent(botLogin)}`, token);
  const botEmail = `${bot.id}+${bot.login}@users.noreply.github.com`;

  const name = `app-check-${new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "").replace("T", "-")}`;
  const repo = await gh<{ html_url: string; full_name: string; owner: { login: string } }>(
    "POST", `/orgs/${org}/repos`, token,
    { name, private: true, description: "Temporary GitHub App check; deleted by the script.", auto_init: false },
  );
  console.log(`Repo created: ${repo.html_url} (private)`);

  const work = mkdtempSync(join(tmpdir(), "app-check-"));
  try {
    const issue = await gh<{ number: number; html_url: string; user: { login: string; type: string } }>(
      "POST", `/repos/${repo.full_name}/issues`, token,
      { title: "App check issue", body: "Created by scripts/github-app-check.ts." },
    );
    console.log(`Issue #${issue.number}: ${issue.html_url}`);
    console.log(`  created by: ${issue.user.login} (type ${issue.user.type})`);

    // One commit, pushed with git (as the sandbox will push to SIMHOURS_GIT_REMOTE).
    writeFileSync(join(work, "README.md"), `# ${name}\n\nTemporary repository for a GitHub App check.\n`);
    git(work, ["init", "-q", "-b", "main"]);
    git(work, ["add", "README.md"]);
    git(work, ["-c", `user.name=${bot.login}`, "-c", `user.email=${botEmail}`, "commit", "-q",
      "-m", `Add README (app check, issue #${issue.number})`]);
    const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
    git(work, ["push", "-q", `https://github.com/${repo.full_name}.git`, "main"], {
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
      GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
    });
    const sha = git(work, ["rev-parse", "HEAD"]);

    const commit = await gh<any>("GET", `/repos/${repo.full_name}/commits/${sha}`, token);
    console.log(`Commit ${sha.slice(0, 7)}: ${commit.html_url}`);
    console.log(`  author:    ${commit.author?.login ?? "(no GitHub account)"} <${commit.commit.author.email}>`);
    console.log(`  committer: ${commit.committer?.login ?? "(no GitHub account)"} <${commit.commit.committer.email}>`);

    const ok = issue.user.login === bot.login && commit.author?.login === bot.login;
    console.log(ok ? `OK: both made by ${bot.login}` : `CHECK: expected ${bot.login} on both`);
  } finally {
    rmSync(work, { recursive: true, force: true });
    try {
      await gh("DELETE", `/repos/${repo.full_name}`, token);
      console.log(`Repo deleted: ${repo.full_name}`);
    } catch (e) {
      console.error(`Repo NOT deleted, delete it by hand: ${repo.html_url} (${(e as Error).message})`);
      process.exitCode = 1;
    }
  }
}

main().catch((e) => {
  // execFileSync errors include argv and stderr; neither carries the token (it is only in env).
  console.error(`Failed: ${(e as Error).message}`);
  process.exitCode = 1;
});
