/**
 * A plain-code check of the builder's idempotency keys (evaluate stage, before the gate).
 * Larkspur attempt 1 (2026-12-19): every build failed the harness's repeat checks with "1 more
 * change": the code keyed its first reply `reply-<tag>` and its repeat reply `reply-repeat`, so a
 * re-sent ticket made a second change under a different key. Rules checked here:
 *   1. every call to a changing tool (`ctx.money`, or `ctx.world` on a tool without a read verb)
 *      passes a key as its third argument;
 *   2. a key never depends on the delivery being a repeat or on the request: no repeat/again/
 *      duplicate/retry words, no request_id, no clock or random value inside `idempotencyKey(...)`.
 */
import { isChangingTool } from "./checks.js";

const CALL = /ctx\.(world|money)\(\s*(["'`])([A-Za-z0-9_.-]+)\2/g;
const KEY_CALL = /idempotencyKey\(/g;
const BAD_KEY_PART = /\b(repeat|repeated|again|duplicate|dup|retry|resend|re_sent|request_?id|requestId|Date\.now|new Date|Math\.random|randomUUID|virtual_now)\b|["'`-](repeat|again|duplicate|dup|retry)\b/i;

/** The text of the parenthesised arguments starting at `open` (the index of "("). */
function argsAt(src: string, open: number): string {
  let depth = 0;
  let quote: string | null = null;
  for (let i = open; i < src.length; i++) {
    const ch = src[i];
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") {
      depth--;
      if (depth === 0) return src.slice(open + 1, i);
    }
  }
  return src.slice(open + 1);
}

/** Top-level argument count of an argument list text. */
function argCount(args: string): number {
  if (!args.trim()) return 0;
  let depth = 0;
  let quote: string | null = null;
  let n = 1;
  for (let i = 0; i < args.length; i++) {
    const ch = args[i];
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") depth--;
    else if (ch === "," && depth === 0 && args.slice(i + 1).trim()) n++;
  }
  return n;
}

export function idempotencyProblems(files: Record<string, string>): string[] {
  const problems: string[] = [];
  for (const [file, src] of Object.entries(files)) {
    for (const m of src.matchAll(CALL)) {
      const [, kind, , tool] = m;
      if (!tool || (kind === "world" && !isChangingTool(tool))) continue;
      const open = src.indexOf("(", m.index!);
      if (argCount(argsAt(src, open)) < 3) problems.push(`${file}: ctx.${kind}("${tool}", …) changes something but passes no idempotency key: use ctx.idempotencyKey(<business id>, "<fixed action name>")`);
    }
    for (const m of src.matchAll(KEY_CALL)) {
      const open = m.index! + m[0].length - 1;
      const args = argsAt(src, open);
      if (BAD_KEY_PART.test(args)) problems.push(`${file}: idempotencyKey(${args.replace(/\s+/g, " ").slice(0, 80)}) depends on the delivery being a repeat or on the request: a re-sent or repeated delivery must make the same calls with the same keys (or no change at all), never a new "repeat" change`);
    }
  }
  return [...new Set(problems)];
}
