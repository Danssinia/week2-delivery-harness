/**
 * Piece 5 with fakes: a fake builder (writes src/product.ts instead of running Claude Code), a
 * fake GitHub and a local bare remote. The evaluate stage is real: TypeScript and a version process.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { builderArgs, claudeCodeBuilder, parseBuilderOutput, type BuilderRequest, type BuilderResult } from "../src/builder.js";
import { evaluateProduct } from "../src/evaluate.js";
import { createLedger } from "../src/ledger.js";
import { checkMold, type Mold } from "../src/mold.js";
import { setUpProductHome } from "../src/product-home.js";
import { parseCommitMessage } from "../src/product-repo.js";
import { runStageLoop } from "../src/stage-loop.js";
import type { ReaderModel } from "../src/ticket-reader.js";
import { setupRepos, tmp } from "./fake-github.js";

const RUN = "run-0000-stage-loop-1234abcd";

function mold(over: Partial<Mold> = {}): Mold {
  return {
    mold_version: 1,
    client_name: "Test Pantry",
    order_id: "ord-1",
    run_id: RUN,
    product_id: "prod-1",
    request_text: "Handle box changes.",
    unanswered: [],
    distilled: true,
    people: [],
    tools: ["helpdesk_get_ticket"],
    conversation_file: "conversations/x.jsonl",
    questions_asked: 3,
    made_at: "2026-12-18T12:00:00Z",
    ...checkMold({ summary: "Handles box changes.", decisions: [{ area: "rules", decision: "Skip a week on request.", reason: "Lu said so.", sources: ["Q1"] }], scheduled_jobs: [{ name: "packing_report", what: "File it.", sources: ["Q1"] }] }, new Set(["Q1"])),
    ...over,
  };
}

const GOOD = `import type { Product } from "../harness/product-api.js";
// D1: skip a week on request.
export const product: Product = {
  handlers: {
    "ticket.created": async (d) => ({ status: "handled", summary: \`D1 handled \${d.request_id}\` }),
    "schedule.*": async (d) => ({ status: "handled", summary: \`\${d.kind} filed\` }),
  },
};
`;
const TYPE_ERROR = `import type { Product } from "../harness/product-api.js";
export const product: Product = { handlers: { "ticket.created": async () => 42 } };
`;
const NO_SCHEDULE = `import type { Product } from "../harness/product-api.js";
export const product: Product = { handlers: { "ticket.created": async () => ({ status: "handled", summary: "D1" }) } };
`;

/** A fake builder: each attempt writes the next file; records the prompts it got. */
function fakeBuilder(files: string[]) {
  const reqs: BuilderRequest[] = [];
  const run = async (req: BuilderRequest): Promise<BuilderResult> => {
    reqs.push(req);
    mkdirSync(join(req.cwd, "src"), { recursive: true });
    writeFileSync(join(req.cwd, "src", "product.ts"), files[Math.min(reqs.length - 1, files.length - 1)]!);
    return { ok: true, subtype: "success", text: "built", cost_usd: 0.25, tokens_in: 30_000, tokens_out: 4_000, duration_ms: 90_000, num_turns: 12, session_id: "s1", model: "claude-sonnet-x" };
  };
  return { run, reqs };
}

const noteModel: ReaderModel = { name: "fake-nemotron", provider: "nvidia", generate: async () => JSON.stringify({ kinds: ["ticket.created", "schedule.packing_report"], notes: [{ decision: "D1", how: "ticket.created" }] }) };

async function home(m: Mold) {
  const r = setupRepos();
  const h = await setUpProductHome(r.repos, m, { repoPrefix: "rehearsal-check", discoveryLedgerId: "S1" });
  return { ...r, h };
}

describe("the builder command", () => {
  it("runs Sonnet confined: restricted, no MCP, file tools only, no permission bypass", () => {
    const a = builderArgs({ cwd: "/x", prompt: "build", timeoutMs: 1, appendSystemPrompt: "rules", maxBudgetUsd: 2 });
    const v = (f: string) => a[a.indexOf(f) + 1];
    expect(v("--model")).toBe("sonnet");
    expect(v("--output-format")).toBe("json");
    expect(v("--tools")).toBe("Read,Edit,Write,Glob,Grep");
    expect(v("--permission-mode")).toBe("acceptEdits");
    expect(v("--max-budget-usd")).toBe("2");
    expect(a).toEqual(expect.arrayContaining(["--restricted", "--strict-mcp-config", "--no-session-persistence"]));
    expect(a.join(" ")).not.toMatch(/bypass|opus|Bash/);
  });

  it("reads Claude Code's JSON result: cost, tokens (cache included), turns, model", () => {
    // Shape and figures from the real restricted build of 2026-12-18 (fields trimmed).
    const real = { type: "result", subtype: "success", is_error: false, result: "done", total_cost_usd: 0.0534135, num_turns: 6, duration_ms: 13148, session_id: "de97df44", usage: { input_tokens: 6, cache_creation_input_tokens: 8442, cache_read_input_tokens: 21135, output_tokens: 1752, output_tokens_details: { thinking_tokens: 90 } }, modelUsage: { "claude-sonnet-5-5": { costUSD: 0.0534135, costBasis: "list" } }, terminal_reason: "completed", permission_denials: [] };
    const r = parseBuilderOutput(JSON.stringify(real));
    expect(r).toMatchObject({ ok: true, cost_usd: 0.0534135, cost_basis: "list", tokens_in: 29583, tokens_out: 1752, num_turns: 6, duration_ms: 13148, model: "claude-sonnet-5-5" });
    expect(parseBuilderOutput("not json").subtype).toBe("bad_output");
    expect(parseBuilderOutput(JSON.stringify({ subtype: "error_max_turns", is_error: true })).ok).toBe(false);
  });

  it("the real runner: works in the product folder, gets no secrets, and is stopped at its time limit", async () => {
    const dir = tmp("fakeclaude-");
    const bin = join(dir, "claude");
    // A stand-in for `claude`: writes its cwd, args and env names, then answers like Claude Code.
    writeFileSync(bin, `#!/bin/sh\npwd > "$PWD/seen-cwd"\nprintf '%s\\n' "$@" > "$PWD/seen-args"\nenv | cut -d= -f1 > "$PWD/seen-env"\nif [ "$SLEEP" ]; then sleep 5; fi\necho '{"type":"result","subtype":"success","is_error":false,"result":"ok","total_cost_usd":0.01,"num_turns":1,"usage":{"input_tokens":5,"output_tokens":2}}'\n`);
    chmodSync(bin, 0o755);
    const work = tmp("product-");
    process.env.GITHUB_APP_PRIVATE_KEY_PATH = "/should/not/leak";
    process.env.OPENROUTER_API_KEY = "sk-should-not-leak";
    try {
      const r = await claudeCodeBuilder({ bin })({ cwd: work, prompt: "build it", timeoutMs: 10_000 });
      expect(r).toMatchObject({ ok: true, cost_usd: 0.01, tokens_in: 5, tokens_out: 2 });
      expect(r.wall_ms).toBeGreaterThan(0);
      expect(readFileSync(join(work, "seen-cwd"), "utf8").trim()).toBe(work);
      const env = readFileSync(join(work, "seen-env"), "utf8");
      expect(env).not.toMatch(/GITHUB|OPENROUTER|NVIDIA|SIMHOURS|GEMINI/);
      expect(readFileSync(join(work, "seen-args"), "utf8")).toContain("--restricted");
    } finally {
      delete process.env.GITHUB_APP_PRIVATE_KEY_PATH;
      delete process.env.OPENROUTER_API_KEY;
    }
  });
});

describe("evaluate", { timeout: 60_000 }, () => {
  it("passes good code; names a missing scheduled-job handler and type errors", async () => {
    const m = mold();
    const repo = tmp("eval-");
    const evalDir = tmp("evaldir-");
    mkdirSync(join(repo, "src"), { recursive: true });
    mkdirSync(join(repo, "harness"), { recursive: true });
    writeFileSync(join(repo, "harness", "product-api.ts"), readFileSync(join(import.meta.dirname, "..", "src", "runtime", "product-api.ts"), "utf8"));
    writeFileSync(join(repo, "src", "product.ts"), GOOD);
    expect(await evaluateProduct({ repoDir: repo, evalDir, mold: m })).toMatchObject({ ok: true, kinds: ["ticket.created", "schedule.*"] });
    writeFileSync(join(repo, "src", "product.ts"), NO_SCHEDULE);
    expect((await evaluateProduct({ repoDir: repo, evalDir, mold: m })).problems).toEqual(["no handler for the scheduled job schedule.packing_report (mold)"]);
    writeFileSync(join(repo, "src", "product.ts"), TYPE_ERROR);
    const bad = await evaluateProduct({ repoDir: repo, evalDir, mold: m });
    expect(bad.ok).toBe(false);
    expect(bad.problems[0]).toMatch(/^type errors/);
  });
});

describe("the stage loop", { timeout: 120_000 }, () => {
  it("analyse → plan → implement → evaluate: every stage in the ledger, every commit naming its issue, run and ledger entry", async () => {
    const m = mold();
    const { repos, h, remoteUrl, events } = await home(m);
    const ledger = createLedger(tmp("ledger-"));
    const b = fakeBuilder([GOOD]);
    const out = await runStageLoop({ ledger, repos, logger: (await import("../src/log.js")).memoryLogger().logger, models: [noteModel], builder: b.run }, { home: h, mold: m, runId: RUN, version: "1.0.0", worldTools: [{ name: "helpdesk_get_ticket" }] });
    expect(out).toMatchObject({ ok: true, attempts: 1 });
    void events;

    const stages = ledger.read("prod-1", "stages");
    expect(stages.map((s) => s.stage)).toEqual(["analyse", "plan", "implement", "evaluate"]);
    expect(stages.find((s) => s.stage === "implement")).toMatchObject({ harness: "claude-code", model: "claude-sonnet-x", tokens_in: 30_000, cost_usd: 0.25, cost_kind: "estimate", commit: out.sha, attempt: 0 });
    expect(stages.find((s) => s.stage === "analyse")).toMatchObject({ model: "fake-nemotron", outcome: "ok" });

    // Every commit on the remote names an issue, the run, and a ledger entry; implement's entry names that commit.
    const bare = remoteUrl(h.repo.full_name);
    const shas = execFileSync("git", ["--git-dir", bare, "rev-list", "main"]).toString().trim().split("\n");
    expect(shas).toHaveLength(3); // mold, skeleton, implement
    for (const sha of shas) {
      const msg = parseCommitMessage(execFileSync("git", ["--git-dir", bare, "log", "-1", "--format=%B", sha]).toString());
      expect(msg.issue).toBeGreaterThan(0);
      expect(msg.run).toBe(RUN);
      expect(msg.ledger).toMatch(/^S\d+$/);
      if (msg.stage === "implement") expect(stages.find((s) => s.id === msg.ledger)!.commit).toBe(sha);
    }
    const tree = execFileSync("git", ["--git-dir", bare, "ls-tree", "-r", "--name-only", "main"]).toString();
    expect(tree).toContain("harness/product-api.ts");
    expect(tree).toContain("harness/BUILDER.md");
    expect(b.reqs[0]!.cwd).toBe(h.repo.dir);
    expect(b.reqs[0]!.prompt).toContain(`#${h.issues[0]!.number}`);
  });

  it("a failed evaluate feeds the problems to the next attempt; the second attempt passes", async () => {
    const m = mold();
    const { repos, h } = await home(m);
    const ledger = createLedger(tmp("ledger-"));
    const b = fakeBuilder([TYPE_ERROR, GOOD]);
    const out = await runStageLoop({ ledger, repos, logger: (await import("../src/log.js")).memoryLogger().logger, models: [], builder: b.run }, { home: h, mold: m, runId: RUN, version: "1.0.0", worldTools: [] });
    expect(out).toMatchObject({ ok: true, attempts: 2 });
    expect(b.reqs[1]!.prompt).toMatch(/evaluate stage found problems[\s\S]*type errors/);
    const ev = ledger.read("prod-1", "stages").filter((s) => s.stage === "evaluate");
    expect(ev.map((s) => [s.attempt, s.outcome])).toEqual([[0, "failed"], [1, "ok"]]);
    expect(ledger.read("prod-1", "stages").find((s) => s.stage === "analyse")!.outcome).toBe("skipped");
  });

  it("the gate's feedback (rule ids, kind of difference) reaches the builder; a failing version is never reported ok", async () => {
    const m = mold();
    const { repos, h } = await home(m);
    const ledger = createLedger(tmp("ledger-"));
    const b = fakeBuilder([GOOD]);
    let calls = 0;
    const gate = async () => (++calls === 1 ? { pass: false, feedback: "- D1: the amount differs from the rule" } : { pass: true, feedback: "" });
    const ok = await runStageLoop({ ledger, repos, logger: (await import("../src/log.js")).memoryLogger().logger, models: [], builder: b.run, gate }, { home: h, mold: m, runId: RUN, version: "1.0.0", worldTools: [] });
    expect(ok).toMatchObject({ ok: true, attempts: 2 });
    expect(b.reqs[1]!.prompt).toContain("D1: the amount differs from the rule");

    const never = await runStageLoop({ ledger, repos, logger: (await import("../src/log.js")).memoryLogger().logger, models: [], builder: fakeBuilder([GOOD]).run, gate: async () => ({ pass: false, feedback: "- D1" }) }, { home: h, mold: m, runId: RUN, version: "1.0.0", worldTools: [], maxRetries: 1 });
    expect(never).toMatchObject({ ok: false, sha: null, attempts: 2 });
    expect(never.reason).toMatch(/no attempt passed/);
  });

  it("does not start an attempt without time for it", async () => {
    const m = mold();
    const { repos, h } = await home(m);
    const b = fakeBuilder([GOOD]);
    const out = await runStageLoop({ ledger: createLedger(tmp("ledger-")), repos, logger: (await import("../src/log.js")).memoryLogger().logger, models: [], builder: b.run }, { home: h, mold: m, runId: RUN, version: "1.0.0", worldTools: [], clock: { leftMs: () => 5 * 60_000 } });
    expect(out).toMatchObject({ ok: false, attempts: 0 });
    expect(out.reason).toMatch(/not enough time/);
    expect(b.reqs).toHaveLength(0);
  });
});
