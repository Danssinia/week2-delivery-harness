import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createGitHubApp } from "../src/github-app.js";
import { isGitHubNetworkError, retryGitHub } from "../src/github-retry.js";
import { memoryLogger } from "../src/log.js";
import { openMemory } from "../src/memory.js";
import { createProductRepos } from "../src/product-repo.js";
import { tmp } from "./fake-github.js";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const FUTURE = new Date(Date.now() + 3_600_000).toISOString();

/** A GitHub whose first N repo POSTs create the repo but lose the answer (a network failure). */
function flakyGitHub(o: { loseAnswers: number; down?: boolean }) {
  const repos = new Map<string, { full_name: string; html_url: string }>();
  const calls: string[] = [];
  let lost = 0;
  const fetchFn = (async (url: string, init?: { method?: string; body?: string }) => {
    const path = new URL(url).pathname;
    const m = init?.method ?? "GET";
    calls.push(`${m} ${path}`);
    if (o.down) throw new TypeError("fetch failed");
    if (path.endsWith("/access_tokens")) return json(201, { token: "t", expires_at: FUTURE });
    if (m === "POST" && path === "/orgs/org/repos") {
      const name = JSON.parse(init!.body!).name as string;
      if (repos.has(name)) return json(422, { message: "name already exists" });
      repos.set(name, { full_name: `org/${name}`, html_url: `https://github.com/org/${name}` });
      if (lost++ < o.loseAnswers) throw new TypeError("fetch failed");
      return json(201, repos.get(name));
    }
    const g = /^\/repos\/org\/([^/]+)$/.exec(path);
    if (m === "GET" && g) return repos.has(g[1]!) ? json(200, repos.get(g[1]!)) : json(404, { message: "Not Found" });
    return json(404, { message: "?" });
  }) as unknown as typeof fetch;
  return { fetchFn, repos, calls };
}

const app = (fetchFn: typeof fetch, retry = {}) => createGitHubApp({ appId: "1", installationId: "2", org: "org", privateKey, fetch: fetchFn, retry: { sleep: async () => {}, ...retry } });

describe("GitHub network retries", () => {
  it("recognises network errors and 502/503/504, not GitHub's own answers", () => {
    expect(isGitHubNetworkError(new TypeError("fetch failed"))).toBe(true);
    expect(isGitHubNetworkError(new Error("fatal: unable to access 'https://github.com/x': Could not resolve host"))).toBe(true);
    expect(isGitHubNetworkError(Object.assign(new Error("x"), { status: 422 }))).toBe(false);
  });

  it("repo creation whose answer was lost does not make a duplicate: the retry finds the first one", async () => {
    const gh = flakyGitHub({ loseAnswers: 1 });
    const repos = createProductRepos({ gh: app(gh.fetchFn), memory: openMemory(":memory:"), logger: memoryLogger().logger, workdir: tmp("w-") });
    const r = await repos.ensureRepo("shop-1234", "d");
    expect(r.full_name).toBe("org/shop-1234");
    expect(gh.calls.filter((c) => c === "POST /orgs/org/repos")).toHaveLength(1); // never created twice
    expect(gh.repos.size).toBe(1);
  });

  it("waits 2, 5, 10 and 20 s, then keeps trying until 5 minutes have passed, then fails", async () => {
    const gh = flakyGitHub({ loseAnswers: 0, down: true });
    const waits: number[] = [];
    let t = 0;
    const gha = app(gh.fetchFn, { sleep: async (ms: number) => void ((t += ms), waits.push(ms)), now: () => t });
    await expect(gha.api("GET", "/repos/org/x")).rejects.toThrow(/fetch failed/);
    expect(waits.slice(0, 4)).toEqual([2_000, 5_000, 10_000, 20_000]);
    expect(waits.slice(4).every((w) => w === 20_000)).toBe(true);
    expect(t).toBeLessThanOrEqual(5 * 60_000);
    expect(t).toBeGreaterThan(4 * 60_000);
  });

  it("recovers when GitHub comes back within the time", async () => {
    let n = 0;
    const v = await retryGitHub("x", async () => { if (++n < 4) throw new TypeError("fetch failed"); return "ok"; }, { sleep: async () => {} });
    expect(v).toBe("ok");
    expect(n).toBe(4);
  });

  it("does not retry an answer from GitHub (422 or 404)", async () => {
    let n = 0;
    await expect(retryGitHub("x", async () => { n++; throw Object.assign(new Error("nope"), { status: 404 }); }, { sleep: async () => {} })).rejects.toThrow("nope");
    expect(n).toBe(1);
  });
});
