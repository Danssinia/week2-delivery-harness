/**
 * The builder: Claude Code run headless inside the product's working copy (plan decision: Sonnet
 * only, no Opus). One call = one implement attempt.
 *
 *   claude -p <prompt> --model sonnet --output-format json
 *          --restricted --strict-mcp-config --tools Read,Edit,Write,Glob,Grep
 *          --permission-mode acceptEdits --no-session-persistence [--max-budget-usd N]
 *
 * Why these flags (Claude Code 2.1.x `--help`):
 * - `--restricted`: no Bash or other code-running tools, no WebFetch, user/project/local settings
 *   ignored, and "confines the file tools to the working directories". The working directory is
 *   the product's working copy, which lives outside the harness repository (product-repo.ts), so
 *   the builder cannot read the harness, its data folder or the hidden checks.
 * - `--strict-mcp-config` with no `--mcp-config`: no MCP servers (no Sim Hours, no GitHub).
 * - `--tools Read,Edit,Write,Glob,Grep`: file work only. The harness, not the builder, runs the
 *   checks, commits and pushes.
 * - The environment holds only PATH, HOME (Claude Code's own login lives in ~/.claude, outside
 *   our repositories) and a few locale variables: no GitHub, Sim Hours, OpenRouter or NVIDIA keys.
 * - `--output-format json`: one result object with cost, usage, turns and time, for the ledger.
 *   Under a subscription login `total_cost_usd` is Claude Code's own estimate, so the ledger marks
 *   it `estimate`.
 */
import { spawn } from "node:child_process";

export const BUILDER_TOOLS = "Read,Edit,Write,Glob,Grep";
export const BUILDER_MODEL = "sonnet";
const SAFE_ENV = ["PATH", "HOME", "LANG", "LC_ALL", "TZ", "TMPDIR", "XDG_CONFIG_HOME"];

export interface BuilderRequest {
  cwd: string;
  prompt: string;
  appendSystemPrompt?: string;
  timeoutMs: number;
  /** Passed as --max-budget-usd when set. */
  maxBudgetUsd?: number;
  /** Stops the build (e.g. the run ended): the process is killed and the result says `stopped`. */
  signal?: AbortSignal;
}

export interface BuilderResult {
  ok: boolean;
  /** success | error_max_turns | error_during_execution | timeout | spawn_error | bad_output | … */
  subtype: string;
  text: string;
  /** Claude Code's `total_cost_usd`: its own figure at list price (`cost_basis`), not a bill under a subscription. */
  cost_usd: number;
  /** `modelUsage.<model>.costBasis` (real run, 2026-12-18: "list"). */
  cost_basis?: string;
  tokens_in: number;
  tokens_out: number;
  /** Claude Code's own `duration_ms` (real run: 13.1 s of a 14.3 s wall time). */
  duration_ms: number;
  /** Wall time of the whole call, start-up included: what the ledger records as the stage's time. */
  wall_ms?: number;
  num_turns: number;
  session_id: string | null;
  model: string;
}

export type BuilderRunner = (req: BuilderRequest) => Promise<BuilderResult>;

export function builderArgs(req: BuilderRequest, model = BUILDER_MODEL): string[] {
  return [
    "-p",
    req.prompt,
    "--model",
    model,
    "--output-format",
    "json",
    "--restricted",
    "--strict-mcp-config",
    "--tools",
    BUILDER_TOOLS,
    "--permission-mode",
    "acceptEdits",
    "--no-session-persistence",
    ...(req.appendSystemPrompt ? ["--append-system-prompt", req.appendSystemPrompt] : []),
    ...(req.maxBudgetUsd ? ["--max-budget-usd", String(req.maxBudgetUsd)] : []),
  ];
}

/** Reads Claude Code's JSON result; tolerant of missing fields. */
export function parseBuilderOutput(stdout: string, model = BUILDER_MODEL): Omit<BuilderResult, "duration_ms"> & { duration_ms?: number } {
  const last = stdout.trim().split("\n").filter((l) => l.trim().startsWith("{")).pop();
  if (!last) return { ok: false, subtype: "bad_output", text: stdout.slice(-2_000), cost_usd: 0, tokens_in: 0, tokens_out: 0, num_turns: 0, session_id: null, model };
  let r: Record<string, any>;
  try {
    r = JSON.parse(last);
  } catch {
    return { ok: false, subtype: "bad_output", text: stdout.slice(-2_000), cost_usd: 0, tokens_in: 0, tokens_out: 0, num_turns: 0, session_id: null, model };
  }
  const u = (r.usage ?? {}) as Record<string, number>;
  const tokensIn = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
  const models = r.modelUsage && typeof r.modelUsage === "object" ? Object.keys(r.modelUsage) : [];
  const basis = models.map((m) => r.modelUsage[m]?.costBasis).find((b: unknown) => typeof b === "string") as string | undefined;
  return {
    ok: r.is_error !== true && (r.subtype ?? "success") === "success",
    subtype: String(r.subtype ?? (r.is_error ? "error" : "success")),
    text: String(r.result ?? "").slice(0, 4_000),
    cost_usd: Number(r.total_cost_usd ?? 0) || 0,
    ...(basis ? { cost_basis: basis } : {}),
    tokens_in: tokensIn,
    tokens_out: u.output_tokens ?? 0,
    duration_ms: typeof r.duration_ms === "number" ? r.duration_ms : undefined,
    num_turns: Number(r.num_turns ?? 0) || 0,
    session_id: typeof r.session_id === "string" ? r.session_id : null,
    model: models.join("+") || model,
  };
}

/** The real builder: spawns `claude`. Killed at the time limit. */
export function claudeCodeBuilder(opts: { bin?: string; model?: string } = {}): BuilderRunner {
  const bin = opts.bin ?? "claude";
  const model = opts.model ?? BUILDER_MODEL;
  return (req) =>
    new Promise((resolve) => {
      const env: NodeJS.ProcessEnv = {};
      for (const k of SAFE_ENV) if (process.env[k] !== undefined) env[k] = process.env[k];
      const t0 = Date.now();
      let out = "";
      let err = "";
      let timedOut = false;
      // Its own process group, so stopping it also stops every process it started (a child holding
      // the output pipe open would otherwise keep the build "running").
      const child = spawn(bin, builderArgs(req, model), { cwd: req.cwd, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
      const killAll = (sig: NodeJS.Signals) => {
        try {
          if (child.pid) process.kill(-child.pid, sig);
        } catch {
          child.kill(sig);
        }
      };
      const timer = setTimeout(() => {
        timedOut = true;
        killAll("SIGTERM");
        setTimeout(() => killAll("SIGKILL"), 5_000).unref();
      }, req.timeoutMs);
      let stopped = false;
      const onAbort = () => {
        stopped = true;
        killAll("SIGTERM");
        setTimeout(() => killAll("SIGKILL"), 5_000).unref();
      };
      if (req.signal?.aborted) onAbort();
      else req.signal?.addEventListener("abort", onAbort, { once: true });
      child.stdout.on("data", (b: Buffer) => (out += b.toString()));
      child.stderr.on("data", (b: Buffer) => (err += b.toString()));
      child.on("error", (e) => {
        clearTimeout(timer);
        resolve({ ok: false, subtype: "spawn_error", text: e.message, cost_usd: 0, tokens_in: 0, tokens_out: 0, duration_ms: Date.now() - t0, num_turns: 0, session_id: null, model });
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        req.signal?.removeEventListener("abort", onAbort);
        const parsed = parseBuilderOutput(out, model);
        const wall_ms = Date.now() - t0;
        const duration_ms = parsed.duration_ms ?? wall_ms;
        if (stopped) return resolve({ ...parsed, ok: false, subtype: "stopped", duration_ms, wall_ms, text: "stopped: the run ended" });
        if (timedOut) return resolve({ ...parsed, ok: false, subtype: "timeout", duration_ms, wall_ms, text: `stopped at the ${req.timeoutMs} ms limit. ${parsed.text}`.trim() });
        if (code !== 0 && parsed.subtype === "bad_output") return resolve({ ...parsed, duration_ms, wall_ms, text: `exit ${code}: ${err.slice(-1_500)}` });
        resolve({ ...parsed, duration_ms, wall_ms });
      });
    });
}
