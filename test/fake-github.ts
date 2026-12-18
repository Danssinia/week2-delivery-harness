/** A fake GitHub API (fetch) and local bare git repositories as remotes: nothing reaches GitHub. */
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGitHubApp } from "../src/github-app.js";
import { memoryLogger } from "../src/log.js";
import { openMemory } from "../src/memory.js";
import { createProductRepos } from "../src/product-repo.js";

export const TOKEN = "ghs_FAKEINSTALLATIONTOKEN_never_shown";
export const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });

/** A fake GitHub: tokens, the app, the bot user, repos, issues and commits. */
export function fakeGitHub(opts: { existingRepo?: boolean; commitsOnRemote?: (sha: string) => boolean } = {}) {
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

export function tmp(p: string) {
  return mkdtempSync(join(tmpdir(), p));
}

export function setupRepos(opts: Parameters<typeof fakeGitHub>[0] = {}) {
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

