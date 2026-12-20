/**
 * Reading fields from the client's service replies (rehearsal 01a28d0d, 2026-12-19: the checks said
 * `paid_amount_cents`, the code looked for `amount_paid`, and correct code failed). Copied into each
 * product as harness/fields.ts; the builder reads every reply field through it, using the names in
 * harness/world-samples.json (real samples, or the shared DEFAULT list of assumed fields).
 *
 * `readField(reply, name, ctx)` accepts the listed name and its common variants:
 *   - with or without a `_cents` suffix (and `_amount` / `amount_` around it);
 *   - the words in the other order (`amount_paid` ↔ `paid_amount`);
 *   - camelCase (`paidAmountCents`) and any letter case;
 *   - at any depth (the first match, depth-first, up to 4 levels).
 * It logs which name matched (`field_matched`) when it is not the listed one, and `field_missing`
 * when none does, so a run shows how replies were really read.
 * `readCents` reads an amount as whole cents: a name that says cents is taken as cents; anything else
 * is read as major units (12.5 → 1250, "$12.50" → 1250).
 */
import type { ProductContext } from "./product-api.js";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const snake = (k: string) => k.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();

/** Every spelling a listed field may come under, snake_case, the listed one first. */
export function fieldVariants(name: string): string[] {
  const base = snake(name);
  const noCents = base.replace(/_?cents$/, "");
  const stems = new Set([base, noCents, `${noCents}_cents`]);
  for (const s of [...stems]) {
    const w = s.split("_");
    if (w.length === 2) stems.add(`${w[1]}_${w[0]}`);
    if (w.length === 3 && w[2] === "cents") stems.add(`${w[1]}_${w[0]}_cents`);
  }
  for (const s of [...stems]) {
    if (s.startsWith("amount_")) stems.add(s.slice("amount_".length));
    else if (!s.includes("amount")) stems.add(`${s}_amount`), stems.add(`amount_${s}`);
  }
  return [...stems].filter(Boolean);
}

function find(v: unknown, wanted: string[], depth = 0): { key: string; value: unknown } | undefined {
  if (depth > 4) return undefined;
  if (isObj(v)) {
    for (const w of wanted) for (const [k, x] of Object.entries(v)) if (snake(k) === w && x !== undefined && x !== null) return { key: k, value: x };
    for (const x of Object.values(v)) {
      const r = find(x, wanted, depth + 1);
      if (r) return r;
    }
  } else if (Array.isArray(v)) {
    for (const x of v) {
      const r = find(x, wanted, depth + 1);
      if (r) return r;
    }
  }
  return undefined;
}

const MISSING_LOGGED = new Set<string>();

export function readField(reply: unknown, name: string, ctx?: Pick<ProductContext, "log">, quiet = false): { key: string; value: unknown } | undefined {
  const r = find(reply, fieldVariants(name));
  if (!r) {
    if (quiet) return r;
    // Logged once per name (Larkspur 2026-12-19: 2456 identical lines): the caller hands off, never guesses.
    if (!MISSING_LOGGED.has(name)) {
      MISSING_LOGGED.add(name);
      ctx?.log("field_missing", { wanted: name });
    }
  }
  else if (snake(r.key) !== snake(name)) ctx?.log("field_matched", { wanted: name, matched: r.key });
  return r;
}

/** An amount in whole cents, or undefined when the field is missing or not a number. */
export function readCents(reply: unknown, name: string, ctx?: Pick<ProductContext, "log">): number | undefined {
  const r = readField(reply, name, ctx);
  if (!r) return undefined;
  const inCents = /cents/i.test(r.key);
  const n = typeof r.value === "number" ? r.value : typeof r.value === "string" ? Number(r.value.replace(/[^0-9.\-]/g, "")) : NaN;
  if (!Number.isFinite(n)) return undefined;
  return Math.round(inCents ? n : n * 100);
}

/**
 * A field from a reply that may be incomplete: when the field is missing, the call is made once more
 * (a fresh call, no idempotency key, so the service answers anew) before the caller hands off.
 * `fetch` makes the read-only call; it is called again only when the first reply lacks the field.
 */
export async function readFieldFresh(
  fetch: () => Promise<unknown>,
  name: string,
  ctx?: Pick<ProductContext, "log">,
): Promise<{ key: string; value: unknown; reply: unknown; reread: boolean } | { key?: undefined; value?: undefined; reply: unknown; reread: boolean }> {
  const first = await fetch();
  const a = readField(first, name, ctx, true);
  if (a) {
    if (snake(a.key) !== snake(name)) ctx?.log("field_matched", { wanted: name, matched: a.key });
    return { ...a, reply: first, reread: false };
  }
  ctx?.log("field_reread", { wanted: name });
  const second = await fetch();
  const b = readField(second, name, ctx);
  return b ? { ...b, reply: second, reread: true } : { reply: second, reread: true };
}
