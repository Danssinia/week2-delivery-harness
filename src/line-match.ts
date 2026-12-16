/**
 * Which order lines (and kit parts) a customer means, decided in plain code from the customer's
 * ORIGINAL text against the order's line names and kit part names. The model's item names are only
 * a second try: a model once answered "pan of pan" for E9's "only the pan from my cook kit".
 *
 * - Words are compared, lower case, with a simple plural cut ("boots" = "boot") and without
 *   colour, size and filler words.
 * - A line is meant when the text names a word of it that no other named line shares
 *   ("hiking boots" picks the boots, not the hiking socks), or when it is the one best match.
 * - A kit line whose part is named on its own ("the pan from my cook kit") comes back as that
 *   part (R12). Naming every part, or none, is the whole kit.
 * - What the text says is kept ("keeping the pot", "except the poles") is not returned.
 * - Nothing named and only one line on the order: that line (DEFAULT). Otherwise: not sure, and
 *   the ticket goes to a person.
 */
import type { ReturnedItem } from "./returns-policy.js";

export interface MatchLine {
  line_id: string;
  name: string;
  kit_parts?: Array<{ part_id: string; name: string }>;
}

export type LineMatch =
  | { ok: true; items: ReturnedItem[]; how: "text" | "reader_names" | "only_line" }
  | { ok: false; why: string };

const IGNORE = new Set([
  "the", "a", "an", "my", "your", "of", "from", "and", "with", "for", "to", "in", "on", "only", "just", "it", "its",
  "halden", "trail", "ht", "men", "mens", "women", "womens", "unisex", "kid", "kids", "size",
  "xs", "s", "m", "l", "xl", "xxl", "small", "medium", "large",
  "black", "white", "blue", "red", "green", "grey", "gray", "orange", "yellow", "navy", "olive", "brown",
  "new", "pack", "set", "piece", "pcs", "one", "edition", "model",
]);

function stem(w: string): string {
  if (w.length > 4 && w.endsWith("ies")) return w.slice(0, -3) + "y";
  if (w.length > 3 && w.endsWith("es") && /(sh|ch|x|ss)es$/.test(w)) return w.slice(0, -2);
  if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) return w.slice(0, -1);
  return w;
}

export function words(text: string): string[] {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/['’]s\b/g, "")
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 0 && !IGNORE.has(w) && !/^\d+$/.test(w))
    .map(stem)
    .filter((w) => !IGNORE.has(w));
}

interface Scored {
  line: MatchLine;
  matched: Set<string>;
}

function selectLines(textWords: Set<string>, lines: MatchLine[]): MatchLine[] | "ambiguous" {
  const scored: Scored[] = lines
    .map((line) => {
      const own = new Set([...words(line.name), ...(line.kit_parts ?? []).flatMap((p) => words(p.name))]);
      return { line, matched: new Set([...own].filter((w) => textWords.has(w))) };
    })
    .filter((s) => s.matched.size > 0);
  if (scored.length === 0) return [];
  // A line with a matched word that no other candidate matched is meant.
  const distinct = scored.filter((s) => [...s.matched].some((w) => !scored.some((o) => o !== s && o.matched.has(w))));
  if (distinct.length > 0) return distinct.map((s) => s.line);
  const best = Math.max(...scored.map((s) => s.matched.size));
  const top = scored.filter((s) => s.matched.size === best);
  return top.length === 1 ? [top[0]!.line] : "ambiguous";
}

/** The kit parts named on their own (words of the part that are not words of the kit's name). */
function namedParts(textWords: Set<string>, line: MatchLine): string[] {
  const parts = line.kit_parts ?? [];
  if (parts.length === 0) return [];
  const kitWords = new Set(words(line.name));
  const named = parts.filter((p) => words(p.name).some((w) => !kitWords.has(w) && textWords.has(w)));
  return named.length > 0 && named.length < parts.length ? named.map((p) => p.part_id) : [];
}

function toItems(textWords: Set<string>, lines: MatchLine[]): ReturnedItem[] {
  return lines.flatMap((line) => {
    const parts = namedParts(textWords, line);
    return parts.length ? parts.map((part_id) => ({ line_id: line.line_id, part_id })) : [{ line_id: line.line_id }];
  });
}

/**
 * The returned items. `text` is the customer's original message; `readerNames` the model's item
 * names and parts, tried only when the text names no line.
 */
/** What the customer says they keep is not returned (run 2, TK-109: "the pan … Keeping the pot."). */
const KEPT = /\b(?:i(?:'|’)?(?:ll| will| am| 'm|m)? ?)?(?:keep(?:ing)?|not (?:returning|sending( back)?)|except(?: for)?)\b[^.,;!?]*/gi;

export function matchLines(text: string, lines: MatchLine[], readerNames: string[] = []): LineMatch {
  if (lines.length === 0) return { ok: false, why: "the order has no lines" };
  const fromText = new Set(words(text.replace(KEPT, " ")));
  const picked = selectLines(fromText, lines);
  if (picked === "ambiguous") return { ok: false, why: "the message could mean more than one order line" };
  if (picked.length > 0) return { ok: true, items: toItems(fromText, picked), how: "text" };

  const fromReader = new Set(words(readerNames.join(" ")));
  const second = selectLines(fromReader, lines);
  if (second !== "ambiguous" && second.length > 0) return { ok: true, items: toItems(fromReader, second), how: "reader_names" };

  if (lines.length === 1) return { ok: true, items: [{ line_id: lines[0]!.line_id }], how: "only_line" };
  return { ok: false, why: "the message names no item on the order" };
}
