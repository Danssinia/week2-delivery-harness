/**
 * The evaluate stage (plan piece 5): plain code, no model. Checks what the builder wrote before
 * the gate's hidden checks (piece 6) ever run:
 *   1. src/product.ts exists;
 *   2. it type-checks (the harness's own TypeScript, strict) together with harness/product-api.ts;
 *   3. it loads in a real version process and answers the health check;
 *   4. it has a handler for every scheduled job in the mold (`schedule.<name>`, `schedule.*` or `*`)
 *      and at least one handler;
 *   5. idempotency keys: every changing call passes one, and none depends on a repeat or the request
 *      (src/idempotency-lint.ts).
 * The problems found are the feedback for the builder's next attempt. The tsconfig is written
 * outside the product repository, so nothing of the harness is added to it.
 */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { idempotencyProblems } from "./idempotency-lint.js";
import { memoryLogger } from "./log.js";
import type { Mold } from "./mold.js";
import { ProductCallError } from "./runtime/product-api.js";
import { createVersionManager } from "./runtime/versions.js";

const run = promisify(execFile);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

export interface EvalResult {
  ok: boolean;
  problems: string[];
  kinds: string[];
  ms: number;
}

export async function typecheckProduct(repoDir: string, evalDir: string): Promise<string[]> {
  mkdirSync(evalDir, { recursive: true });
  const tsconfig = join(evalDir, "tsconfig.json");
  writeFileSync(
    tsconfig,
    JSON.stringify({
      compilerOptions: {
        target: "ES2023",
        module: "NodeNext",
        moduleResolution: "NodeNext",
        strict: true,
        skipLibCheck: true,
        noEmit: true,
        types: ["node"],
        typeRoots: [join(ROOT, "node_modules", "@types")],
      },
      include: [join(repoDir, "src", "**", "*.ts"), join(repoDir, "harness", "**", "*.ts")],
    }),
  );
  try {
    await run(join(ROOT, "node_modules", ".bin", "tsc"), ["-p", tsconfig], { cwd: evalDir, maxBuffer: 8 * 1024 * 1024 });
    return [];
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message: string };
    const lines = String(e.stdout || e.stderr || e.message)
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => l.replace(repoDir + "/", ""));
    return [`type errors (${lines.length} lines):`, ...lines.slice(0, 30)];
  }
}

export async function evaluateProduct(o: { repoDir: string; evalDir: string; mold: Mold; startTimeoutMs?: number; requireFieldsHelper?: boolean }): Promise<EvalResult> {
  const t0 = Date.now();
  const problems: string[] = [];
  const modulePath = join(o.repoDir, "src", "product.ts");
  if (!existsSync(modulePath)) return { ok: false, problems: ["src/product.ts does not exist"], kinds: [], ms: Date.now() - t0 };

  problems.push(...(await typecheckProduct(o.repoDir, o.evalDir)));
  const files = Object.fromEntries(readdirSync(join(o.repoDir, "src")).filter((f) => f.endsWith(".ts")).map((f) => [`src/${f}`, readFileSync(join(o.repoDir, "src", f), "utf8")]));
  problems.push(...idempotencyProblems(files));
  if (o.requireFieldsHelper) {
    const src = Object.values(files).join("\n");
    if (!/from\s+["']\.\.\/harness\/fields(\.js)?["']/.test(src)) problems.push("service replies must be read with readField/readCents from harness/fields.ts (assumed reply fields are in use): src/ does not import it");
  }

  // Load it in a real version process, with a harness that refuses every outside call.
  const { logger, events } = memoryLogger();
  const manager = createVersionManager({
    ops: async (op) => {
      throw new ProductCallError("evaluate", `no ${op} during evaluate`);
    },
    logger,
    startTimeoutMs: o.startTimeoutMs ?? 30_000,
  });
  let kinds: string[] = [];
  try {
    await manager.start({ productKey: "evaluate", run_id: null, product_id: "evaluate", version: "evaluate", modulePath });
    kinds = (events.find((e) => e.event === "version_ready")?.kinds as string[] | undefined) ?? [];
  } catch (err) {
    problems.push(`the module did not load or is not healthy: ${String((err as Error).message).slice(0, 800)}`);
  } finally {
    await manager.stopAll();
  }
  const stderr = events.filter((e) => e.event === "version_stderr").map((e) => String(e.text)).join("").trim();
  if (stderr && problems.some((p) => p.startsWith("the module did not load"))) problems.push(`stderr: ${stderr.slice(0, 1_500)}`);

  if (kinds.length === 0 && !problems.some((p) => p.startsWith("the module"))) problems.push("`product.handlers` is empty: no delivery kind is handled");
  for (const j of o.mold.scheduled_jobs) {
    if (!kinds.some((k) => k === `schedule.${j.name}` || k === "schedule.*" || k === "*")) problems.push(`no handler for the scheduled job schedule.${j.name} (mold)`);
  }
  return { ok: problems.length === 0, problems, kinds, ms: Date.now() - t0 };
}
