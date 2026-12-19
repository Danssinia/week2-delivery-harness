/**
 * Retrying GitHub calls on network trouble (Larkspur attempt 4, 2026-12-19: one `TypeError: fetch
 * failed` while creating the product repository failed the whole order, and the run scored 6).
 *
 * - A network error (fetch failed, reset, timeout, DNS, git's "could not resolve host") or a 502/503/504
 *   is retried after 2, 5, 10 and 20 s; if GitHub still fails, once every 20 s until 5 minutes have
 *   passed since the first failure, and only then does the call fail.
 * - A call that CREATES something passes `check`: before every retry it asks GitHub whether the first
 *   try already did the work (the repository exists, the issue with that title exists) and, if so,
 *   returns that instead of creating a second one.
 * - A GitHub answer such as 401, 404 or 422 is not a network error and is never retried here.
 */
import { GitHubError } from "./github-app.js";

export const GITHUB_RETRY_PAUSES_MS = [2_000, 5_000, 10_000, 20_000];
/** DEFAULT: keep retrying (every 20 s after the listed pauses) for this long after the first failure. */
export const GITHUB_PATIENCE_MS = 5 * 60_000;

export interface GitHubRetryOptions {
  pausesMs?: number[];
  patienceMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  onRetry?: (r: { what: string; attempt: number; wait_ms: number; error: string }) => void;
}

const NETWORK = /fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|ENETUNREACH|EHOSTUNREACH|UND_ERR|socket hang up|network|terminated|other side closed|timed? ?out|could not resolve host|unable to access|failed to connect|connection (reset|refused|timed out)|early eof|rpc failed|the remote end hung up/i;

export function isGitHubNetworkError(err: unknown): boolean {
  if (err instanceof GitHubError) return [502, 503, 504].includes(err.status);
  return NETWORK.test(String((err as Error)?.message ?? err));
}

export async function retryGitHub<T>(what: string, fn: () => Promise<T>, o: GitHubRetryOptions & { check?: () => Promise<T | undefined> } = {}): Promise<T> {
  const pauses = o.pausesMs ?? GITHUB_RETRY_PAUSES_MS;
  const patience = o.patienceMs ?? GITHUB_PATIENCE_MS;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = o.now ?? Date.now;
  let first: number | undefined;
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (!isGitHubNetworkError(err)) throw err;
      first ??= now();
      const wait = pauses[Math.min(attempt - 1, pauses.length - 1)] ?? 20_000;
      if (now() - first + wait > patience) throw err;
      o.onRetry?.({ what, attempt, wait_ms: wait, error: String((err as Error)?.message ?? err).slice(0, 200) });
      await sleep(wait);
      if (o.check) {
        try {
          const done = await o.check();
          if (done !== undefined) return done;
        } catch {
          // The check itself failed (still offline): go on and retry the call.
        }
      }
    }
  }
}
