/**
 * The harness's own identity on GitHub: the GitHub App `danssinia-delivery-harness`, installed on
 * the org (brief: "A repository per product with issues, created by the harness under its own
 * identity (for example a GitHub App)"). Proven live by scripts/github-app-check.ts.
 *
 * - App JWT (RS256, the app's private key; iat 60 s back for clock drift, exp under 10 min) →
 *   installation access token. The token is cached and fetched again 5 minutes before it expires.
 * - The private key and the token are never printed, logged, put in a URL or in an error message.
 * - Settings (.env, git-ignored): GITHUB_APP_ID, GITHUB_APP_INSTALLATION_ID,
 *   GITHUB_APP_PRIVATE_KEY_PATH (the .pem lives outside the repo, chmod 600), GITHUB_ORG.
 */
import { createSign } from "node:crypto";
import { readFileSync } from "node:fs";

export const GITHUB_API = "https://api.github.com";

export interface GitHubSettings {
  appId: string;
  installationId: string;
  privateKeyPath: string;
  org: string;
}

/** The App's settings, or why they are missing. */
export function githubSettings(env: NodeJS.ProcessEnv = process.env): GitHubSettings | { missing: string[] } {
  const keys = ["GITHUB_APP_ID", "GITHUB_APP_INSTALLATION_ID", "GITHUB_APP_PRIVATE_KEY_PATH", "GITHUB_ORG"] as const;
  const missing = keys.filter((k) => !env[k]?.trim());
  if (missing.length) return { missing };
  return {
    appId: env.GITHUB_APP_ID!.trim(),
    installationId: env.GITHUB_APP_INSTALLATION_ID!.trim(),
    privateKeyPath: env.GITHUB_APP_PRIVATE_KEY_PATH!.trim(),
    org: env.GITHUB_ORG!.trim(),
  };
}

export class GitHubError extends Error {
  constructor(
    readonly status: number,
    readonly method: string,
    readonly path: string,
    message: string,
  ) {
    super(`GitHub ${method} ${path} → ${status}: ${message}`);
  }
}

import { retryGitHub, type GitHubRetryOptions } from "./github-retry.js";

export interface GitHubApp {
  readonly org: string;
  /** An installation token (cached). Pass it only to `api` and to git's environment, never to output. */
  token(): Promise<string>;
  /** `check` (for calls that create something): asked before each network retry whether the first try already did the work. */
  api<T = any>(method: string, path: string, body?: unknown, check?: () => Promise<T | undefined>): Promise<T>;
  /** The bot's git identity: `<slug>[bot]` and its noreply address (GitHub shows commits as the App). */
  botIdentity(): Promise<{ name: string; email: string }>;
}

export interface GitHubAppOptions {
  appId: string;
  installationId: string;
  org: string;
  /** The PEM text (read from GITHUB_APP_PRIVATE_KEY_PATH by `gitHubAppFrom`). */
  privateKey: string;
  fetch?: typeof fetch;
  now?: () => number;
  apiBase?: string;
  /** Network retry settings (tests: no real waiting). DEFAULT src/github-retry.ts */
  retry?: GitHubRetryOptions;
}

const b64url = (d: string | Buffer) => Buffer.from(d).toString("base64url");

export function appJwt(appId: string, privateKey: string, nowMs: number): string {
  const now = Math.floor(nowMs / 1000);
  const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const body = b64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: appId }));
  const signer = createSign("RSA-SHA256");
  signer.update(`${head}.${body}`);
  return `${head}.${body}.${b64url(signer.sign(privateKey))}`;
}

export function createGitHubApp(o: GitHubAppOptions): GitHubApp {
  const doFetch = o.fetch ?? fetch;
  const now = o.now ?? Date.now;
  const base = o.apiBase ?? GITHUB_API;
  let cached: { token: string; expiresMs: number } | undefined;
  let identity: { name: string; email: string } | undefined;

  async function call<T>(method: string, path: string, auth: string, body?: unknown): Promise<T> {
    const res = await doFetch(`${base}${path}`, {
      method,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${auth}`,
        "x-github-api-version": "2022-11-28",
        "user-agent": "delivery-harness",
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    if (!res.ok) {
      let msg = text;
      try {
        msg = (JSON.parse(text) as { message?: string }).message ?? text;
      } catch {
        /* keep the text */
      }
      throw new GitHubError(res.status, method, path, msg.replaceAll(auth, "[masked]").slice(0, 400));
    }
    return (text ? JSON.parse(text) : undefined) as T;
  }

  /** One try, no waiting: the callers below wrap it (so retries never nest and double the waiting). */
  async function freshToken(): Promise<string> {
    if (cached && cached.expiresMs - now() > 5 * 60_000) return cached.token;
    const jwt = appJwt(o.appId, o.privateKey, now());
    const r = await call<{ token: string; expires_at: string }>("POST", `/app/installations/${o.installationId}/access_tokens`, jwt);
    cached = { token: r.token, expiresMs: Date.parse(r.expires_at) };
    return r.token;
  }
  const token = () => retryGitHub("installation token", freshToken, o.retry);

  return {
    org: o.org,
    token,
    async api<T>(method: string, path: string, body?: unknown, check?: () => Promise<T | undefined>) {
      return retryGitHub(`${method} ${path}`, async () => call<T>(method, path, await freshToken(), body), { ...o.retry, check });
    },
    async botIdentity() {
      if (identity) return identity;
      const app = await call<{ slug: string }>("GET", "/app", appJwt(o.appId, o.privateKey, now()));
      const login = `${app.slug}[bot]`;
      const user = await call<{ id: number; login: string }>("GET", `/users/${encodeURIComponent(login)}`, await token());
      identity = { name: user.login, email: `${user.id}+${user.login}@users.noreply.github.com` };
      return identity;
    },
  };
}

/** From the settings: reads the key file once. */
export function gitHubAppFrom(s: GitHubSettings, extra: Partial<GitHubAppOptions> = {}): GitHubApp {
  return createGitHubApp({ appId: s.appId, installationId: s.installationId, org: s.org, privateKey: readFileSync(s.privateKeyPath, "utf8"), ...extra });
}
