/**
 * Piece 4 with fakes: a fake GitHub API (fetch) and a local bare git repository as the remote.
 * Nothing is sent to GitHub.
 */
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, createVerify } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { appJwt, createGitHubApp, githubSettings, GitHubError } from "../src/github-app.js";
import { memoryLogger } from "../src/log.js";
import { openMemory } from "../src/memory.js";
import { checkMold, type Mold } from "../src/mold.js";
import { issuesFromMold } from "../src/mold-issues.js";
import { setUpProductHome } from "../src/product-home.js";
import { commitMessage, createProductRepos, parseCommitMessage, repoNameFor } from "../src/product-repo.js";
import { readReleases, recordRelease, ReleaseNotOnRemote, renderReleasesMd, type ReleaseRecord } from "../src/releases.js";

const TOKEN = "ghs_FAKEINSTALLATIONTOKEN_never_shown";
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });

/** A fake GitHub: tokens, the app, the bot user, repos, issues and commits. */
function fakeGitHub(opts: { existingRepo?: boolean; commitsOnRemote?: (sha: string) => boolean } = {}) {
  const calls: Array<{ method: string; path: string; auth: string; body?: any }> = [];
  let issueNo = 0;
  let tokens = 0;
  const f = (async (url: string, init: RequestInit) => {
    const path = url.replace("https://api.github.com", "");
    const method = init.method ?? "GET";
    const auth = String((init.headers as Record<string, string>).authorization).replace("Bearer ", "");
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path, auth, body });
    const json = (status: number, b: unknown) => new Response(JSON.stringify(b), { status });
    if (path.endsWith("/access_tokens")) return json(201, { token: `${TOKEN}${++tokens}`, expires_at: new Date(Date.now() + 3600_000).toISOString() });
    if (path === "/app") return json(200, { slug: "test-harness" });
    if (path.startsWith("/users/")) return json(200, { id: 4242, login: "test-harness[bot]" });
    if (method === "POST" && path.startsWith("/orgs/")) {
      if (opts.existingRepo) return json(422, { message: "Repository creation failed: name already exists on this account" });
      return json(201, { full_name: `test-org/${body.name}`, html_url: `https://github.com/test-org/${body.name}` });
    }
    if (method === "GET" && /^\/repos\/[^/]+\/[^/]+$/.test(path)) return json(200, { full_name: path.slice(7), html_url: `https://github.com${path.slice(6)}` });
    if (method === "POST" && path.endsWith("/issues")) return json(201, { number: ++issueNo });
    if (method === "GET" && path.includes("/commits/")) {
      const sha = path.split("/commits/")[1]!;
      return (opts.commitsOnRemote ?? (() => true))(sha) ? json(200, { sha }) : json(404, { message: "No commit found" });
    }
    return json(404, { message: `fake: no route ${method} ${path}` });
  }) as unknown as typeof fetch;
  return { f, calls };
}

function tmp(p: string) {
  return mkdtempSync(join(tmpdir(), p));
}

function setup(opts: Parameters<typeof fakeGitHub>[0] = {}) {
  const gh = fakeGitHub(opts);
  const app = createGitHubApp({ appId: "123", installationId: "456", org: "test-org", privateKey, fetch: gh.f });
  const remotes = tmp("remotes-");
  const remoteUrl = (full: string) => {
    const bare = join(remotes, `${full.replace("/", "__")}.git`);
    try {
      execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare]);
    } catch {
      /* exists */
    }
    return bare;
  };
  const memory = openMemory(":memory:");
  const { logger, events } = memoryLogger();
  const repos = createProductRepos({ gh: app, memory, logger, workdir: tmp("work-"), remoteUrl });
  return { gh, app, repos, memory, events, remoteUrl };
}

const MOLD: Mold = {
  mold_version: 1,
  client_name: "Test Pantry",
  order_id: "ord-1",
  run_id: "01a2b3c4-dead-beef-0000-1234abcd5678",
  product_id: "prod-1",
  request_text: "Handle refunds for weekly boxes.",
  ...checkMold(
    {
      summary: "Handles box refunds.",
      decisions: [
        { area: "approvals", decision: "Refunds over $75 wait for approval in #pantry-approvals.", reason: "Dev said so.", sources: ["Q3"] },
        { area: "approvals", decision: "Approvals are asked once per order.", reason: "Dev said so.", sources: ["Q4"] },
      ],
      scheduled_jobs: [{ name: "packing_report", what: "File the week's packing report.", sources: ["Q9"] }],
    },
    new Set(["Q3", "Q4", "Q9"]),
  ),
  unanswered: [],
  distilled: true,
  people: [{ id: "dev", name: "Dev", role: "Finance" }],
  tools: [],
  conversation_file: "conversations/ord-1-run.jsonl",
  questions_asked: 12,
  made_at: "2026-12-18T12:00:00Z",
};

describe("the App's identity", () => {
  it("signs a valid RS256 JWT for the app id, valid under 10 minutes", () => {
    const now = Date.UTC(2026, 11, 18, 12);
    const jwt = appJwt("123", privateKey, now);
    const [h, b, s] = jwt.split(".");
    const v = createVerify("RSA-SHA256");
    v.update(`${h}.${b}`);
    expect(v.verify(publicKey, Buffer.from(s!, "base64url"))).toBe(true);
    const claims = JSON.parse(Buffer.from(b!, "base64url").toString());
    expect(claims.iss).toBe("123");
    expect(claims.exp - claims.iat).toBeLessThanOrEqual(600);
  });

  it("caches the installation token, and keeps it out of error messages", async () => {
    const { app, gh } = setup();
    await app.api("GET", "/repos/test-org/x");
    await app.api("GET", "/repos/test-org/y");
    expect(gh.calls.filter((c) => c.path.endsWith("/access_tokens"))).toHaveLength(1);
    const err = await app.api("GET", "/nowhere").catch((e) => e);
    expect(err).toBeInstanceOf(GitHubError);
    expect(err.message).not.toContain(TOKEN);
    expect(await app.botIdentity()).toEqual({ name: "test-harness[bot]", email: "4242+test-harness[bot]@users.noreply.github.com" });
  });

  it("settings: all four are needed", () => {
    expect(githubSettings({})).toEqual({ missing: ["GITHUB_APP_ID", "GITHUB_APP_INSTALLATION_ID", "GITHUB_APP_PRIVATE_KEY_PATH", "GITHUB_ORG"] });
    expect(githubSettings({ GITHUB_APP_ID: "1", GITHUB_APP_INSTALLATION_ID: "2", GITHUB_APP_PRIVATE_KEY_PATH: "/k.pem", GITHUB_ORG: "o" })).toMatchObject({ org: "o" });
  });
});

describe("names and commit messages", () => {
  it("repo names: client slug or rehearsal prefix, plus the run's last 8", () => {
    expect(repoNameFor("Larkspur Pantry!", "01a2b3c4-dead-beef-0000-1234abcd5678")).toBe("larkspur-pantry-abcd5678");
    expect(repoNameFor("rehearsal-check", "RUN_0042")).toBe("rehearsal-check-run0042");
  });

  it("every commit message names its issue, run, ledger entry and stage, and reads back", () => {
    const msg = commitMessage({ title: "Implement approvals", issue: 3, runId: "run-1", ledgerId: "S7", stage: "implement" });
    expect(msg.split("\n")[0]).toBe("Implement approvals (#3)");
    expect(parseCommitMessage(msg)).toEqual({ issue: 3, run: "run-1", ledger: "S7", stage: "implement" });
  });
});

describe("issues from the mold", () => {
  it("one per area with its decisions (DEFAULTs marked), one per scheduled job; nothing about hidden checks but that they exist", () => {
    const issues = issuesFromMold(MOLD);
    const appr = issues.find((i) => i.key === "mold-v1:approvals")!;
    expect(appr.title).toBe("Approvals: D1, D2");
    expect(appr.body).toContain("Refunds over $75");
    expect(issues.find((i) => i.key === "mold-v1:job:packing_report")!.title).toBe("Scheduled job: schedule.packing_report");
    const money = issues.find((i) => i.key === "mold-v1:money")!;
    expect(money.body).toContain("**DEFAULT**");
    expect(new Set(issues.map((i) => i.key)).size).toBe(issues.length);
    expect(issues.every((i) => i.body.includes("hidden checks pass"))).toBe(true);
  });
});

describe("a product's home (fake GitHub, local bare remote)", { timeout: 60_000 }, () => {
  it("creates the private repo, the mold issue, the mold commit as the bot naming issue + run + ledger, then the area issues", async () => {
    const { repos, gh, remoteUrl } = setup();
    const home = await setUpProductHome(repos, MOLD, { repoPrefix: "rehearsal-check", discoveryLedgerId: "S1" });
    expect(home.repo.full_name).toBe("test-org/rehearsal-check-abcd5678");
    const create = gh.calls.find((c) => c.method === "POST" && c.path === "/orgs/test-org/repos")!;
    expect(create.body).toMatchObject({ name: "rehearsal-check-abcd5678", private: true });
    expect(home.moldIssue).toBe(1);
    expect(home.issues.length).toBe(issuesFromMold(MOLD).length);

    const bare = remoteUrl(home.repo.full_name);
    const log = execFileSync("git", ["--git-dir", bare, "log", "-1", "--format=%an <%ae>%n%B", "main"]).toString();
    expect(log).toContain("test-harness[bot] <4242+test-harness[bot]@users.noreply.github.com>");
    expect(parseCommitMessage(log)).toEqual({ issue: 1, run: MOLD.run_id, ledger: "S1", stage: "discovery" });
    const files = execFileSync("git", ["--git-dir", bare, "ls-tree", "--name-only", "main"]).toString().split("\n");
    expect(files).toEqual(expect.arrayContaining(["README.md", "mold.json", "mold.md"]));
    expect(execFileSync("git", ["--git-dir", bare, "rev-parse", "main"]).toString().trim()).toBe(home.moldCommit);

    // The token is nowhere in the working copy's git config.
    expect(readFileSync(join(home.repo.dir, ".git", "config"), "utf8")).not.toContain("ghs_");
  });

  it("is safe to run twice: one repo, the same issues, no second commit", async () => {
    const { repos, gh } = setup();
    const a = await setUpProductHome(repos, MOLD, { repoPrefix: "rehearsal-check", discoveryLedgerId: "S1" });
    const b = await setUpProductHome(repos, MOLD, { repoPrefix: "rehearsal-check", discoveryLedgerId: "S1" });
    expect(gh.calls.filter((c) => c.method === "POST" && c.path.startsWith("/orgs/"))).toHaveLength(1);
    expect(gh.calls.filter((c) => c.method === "POST" && c.path.endsWith("/issues"))).toHaveLength(1 + a.issues.length);
    expect(b.moldCommit).toBe(a.moldCommit);
    expect(b.issues).toEqual(a.issues);
  });

  it("finds a repository that already exists (after a restart lost memory)", async () => {
    const { repos } = setup({ existingRepo: true });
    const r = await repos.ensureRepo("rehearsal-check-x", "d");
    expect(r.full_name).toBe("test-org/rehearsal-check-x");
  });

  it("a later commit, a release tag, and a worktree that holds exactly the tagged commit", async () => {
    const { repos, remoteUrl } = setup();
    const home = await setUpProductHome(repos, MOLD, { repoPrefix: "rehearsal-check", discoveryLedgerId: "S1" });
    const v1 = await repos.commit(home.repo, { "src/product.ts": "export const v = 1;\n" }, { title: "Implement approvals", issue: 2, runId: MOLD.run_id, ledgerId: "S5", stage: "implement" });
    await repos.tag(home.repo, "v1.0.0", v1.sha);
    await repos.commit(home.repo, { "src/product.ts": "export const v = 2;\n" }, { title: "Change", issue: 9, runId: MOLD.run_id, ledgerId: "S9", stage: "implement" });
    const wt = await repos.worktree(home.repo, v1.sha);
    expect(readFileSync(join(wt, "src", "product.ts"), "utf8")).toBe("export const v = 1;\n");
    const bare = remoteUrl(home.repo.full_name);
    expect(execFileSync("git", ["--git-dir", bare, "rev-parse", "v1.0.0^{commit}"]).toString().trim()).toBe(v1.sha);
    // Nothing changed → no empty commit.
    const same = await repos.commit(home.repo, { "src/product.ts": "export const v = 2;\n" }, { title: "No-op", issue: 9, runId: "r", ledgerId: "S10", stage: "implement" });
    expect(same.changed).toBe(false);
  });
});

describe("release records and RELEASES.md", () => {
  const rec = (over: Partial<ReleaseRecord> = {}): ReleaseRecord => ({
    product_id: "prod-1",
    repo: "test-org/rehearsal-check-abcd5678",
    repo_url: "https://github.com/test-org/rehearsal-check-abcd5678",
    version: "1.0.0",
    commit: "a".repeat(40),
    tag: "v1.0.0",
    run_id: "run-1",
    kind: "release",
    made_at: "2026-12-18T13:00:00Z",
    gate: "G1",
    ...over,
  });

  it("records a release only when GitHub has the commit; RELEASES.md is generated and marks a fallback", async () => {
    const path = join(tmp("rel-"), "releases", "records.jsonl");
    await recordRelease(path, rec(), async () => true);
    await recordRelease(path, rec({ version: "1.0.1", kind: "fallback", commit: "b".repeat(40), notes: "nothing passed the gate in time" }), async () => true);
    await expect(recordRelease(path, rec({ version: "1.1.0", commit: "c".repeat(40) }), async () => false)).rejects.toBeInstanceOf(ReleaseNotOnRemote);
    await expect(recordRelease(path, rec({ commit: "abc123" }), async () => true)).rejects.toThrow(/full commit sha/);
    const all = readReleases(path);
    expect(all.map((r) => r.version)).toEqual(["1.0.0", "1.0.1"]);
    const md = renderReleasesMd(all);
    expect(md).toContain("| 1.0.0 | release |");
    expect(md).toContain("**FALLBACK** (hand everything to a person)");
    expect(md).toContain(`/commit/${"a".repeat(40)}`);
    expect(md).toContain("`run-1`");
  });
});
