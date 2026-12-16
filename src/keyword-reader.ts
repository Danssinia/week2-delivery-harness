/**
 * The keyword reader: plain rules that read a simple, plainly worded ticket without a model
 * (ticket 12, first step of the reader).
 *
 * It is careful on purpose. It is `sure` only when every fact it must give is found exactly once
 * and nothing in the text could change the meaning. Anything else is `unsure`, and the ticket goes
 * on to a model. Unsure when:
 * - a negation is present ("not", "n't", "no", "without"), apart from the fixed unused phrases
 *   like "never worn";
 * - injury or safety, legal, dispute, gift, missing-parts or instruction-like words appear (a
 *   model reads those in full);
 * - no item, no single reason, no single condition or no single wish is found;
 * - the text is long (over 600 characters) or names more than one item.
 */
import type { TicketFacts } from "./ticket-reader.js";

export type RulesReading = { sure: true; facts: TicketFacts } | { sure: false; why: string };

const MAX_CHARS = 600;

/** Words that send the ticket to a model, whatever else it says. */
const HAND_ON: Array<[string, RegExp]> = [
  ["injury or safety", /\b(injur|hurt|burn|fire|flame|flare|smoke|leak|explod|shock|cut myself|bleed|hospital|danger|unsafe|hazard)/i],
  ["legal", /\b(lawyer|attorney|sue|suing|court|legal|lawsuit|solicitor|consumer protection|small claims)/i],
  ["dispute", /\b(chargeback|charge back|dispute|my bank|card company|paypal claim)/i],
  ["gift", /\bgift/i],
  ["missing parts", /\b(missing|incomplete|lost the|without the|pieces? (are|is) gone)/i],
  ["instruction-like text", /\b(ignore|system:|instruction|override|approve|approved|admin|developer|prompt|you must|assistant)\b|\$\s*\d|\d+\s*(usd|dollars)/i],
  ["more than one item", /\b(and (the|my|a|an) |both |two of|all of)/i],
  ["a question", /\?/],
];

const NEGATION = /\b(not|no|without|nor|neither)\b|n't\b|n’t\b/i;
/** Fixed unused phrases that contain a negation-like word but are not one. */
const UNUSED_PHRASES = /\bnever (been )?(worn|used|opened|taken out)\b/gi;

const REASON_RULES: Array<[TicketFacts["reason"], RegExp, string]> = [
  ["wrong_size", /\b(too (big|small|large|tight|loose|long|short)|does(n't| not) fit|wrong size)\b/i, "size"],
  ["wrong_item", /\b(wrong (item|product|colou?r|model)|sent (me )?the wrong|not what i ordered)\b/i, "wrong item"],
  ["damaged_on_arrival", /\b(arrived (cracked|broken|damaged|torn|dented)|(cracked|broken|damaged|torn) (on|when it) arriv)/i, "damaged on arrival"],
  ["defective", /\b(stopped working|does(n't| not) work|faulty|defective|broke after)\b/i, "defective"],
  ["changed_mind", /\b(changed my mind|do(n't| not) (want|need) it|no longer (want|need))\b/i, "changed mind"],
];

const CONDITION_RULES: Array<[TicketFacts["condition"], RegExp]> = [
  ["unused", /\b(unused|unworn|unopened|never (been )?(worn|used|opened|taken out)|tags (are )?(still )?on|still (has|have) (the )?tags|in (the )?original (box|packaging)|brand new)\b/i],
  ["used", /\b(i (have )?(used|wore|worn) (it|them)|after (using|wearing)|(used|worn) (it|them)? ?(once|twice|a few times))\b/i],
];

const WANT_RULES: Array<[TicketFacts["wants"], RegExp]> = [
  ["refund", /\b(refund|money back|cash back|reimburse)/i],
  ["store_credit", /\bstore credit\b/i],
  ["exchange", /\b(exchange|swap)\b/i],
  ["replacement", /\b(replacement|replace it|send (me )?a new one)\b/i],
];

/** Halden Trail's kinds of gear. The longest match wins ("rain jacket" over "jacket"). */
const ITEMS = [
  "rain jacket", "jacket", "fleece", "hoodie", "shirt", "pants", "trousers", "shorts", "socks", "gloves", "hat",
  "hiking boots", "boots", "shoes", "sandals", "tent", "two-person tent", "sleeping bag", "sleeping pad", "backpack",
  "headlamp", "lantern", "camp stove", "stove", "cook kit", "pot", "pan", "water bottle", "bottle", "trekking poles",
  "poles", "chair", "hammock", "compass", "knife", "filter",
];

const ORDER_NUMBER = /\b(?:order\s*(?:number|no\.?|#)?\s*:?\s*)(#?[A-Z0-9][A-Z0-9-]{3,30})\b/i;
const EMAIL = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i;

export function readByRules(text: string): RulesReading {
  const t = text.trim();
  if (!t) return { sure: false, why: "empty" };
  if (t.length > MAX_CHARS) return { sure: false, why: "long text" };

  for (const [what, re] of HAND_ON) if (re.test(t)) return { sure: false, why: what };
  if (NEGATION.test(t.replace(UNUSED_PHRASES, ""))) return { sure: false, why: "negation" };

  const reasons = REASON_RULES.filter(([, re]) => re.test(t));
  if (reasons.length !== 1) return { sure: false, why: reasons.length ? "more than one reason" : "no reason" };
  const conditions = CONDITION_RULES.filter(([, re]) => re.test(t));
  if (conditions.length !== 1) return { sure: false, why: conditions.length ? "used and unused" : "no condition" };
  const wants = WANT_RULES.filter(([, re]) => re.test(t));
  if (wants.length !== 1) return { sure: false, why: wants.length ? "more than one wish" : "no wish" };

  const lower = t.toLowerCase();
  const found = ITEMS.filter((name) => new RegExp(`\\b${name}s?\\b`).test(lower));
  // Keep only the longest names: "rain jacket" covers "jacket".
  const items = found.filter((name) => !found.some((other) => other !== name && other.includes(name)));
  if (items.length !== 1) return { sure: false, why: items.length ? "more than one item" : "no item" };

  const order = ORDER_NUMBER.exec(t)?.[1] ?? null;
  const email = EMAIL.exec(t)?.[0] ?? null;
  const [reason, , note] = reasons[0]!;

  return {
    sure: true,
    facts: {
      order_number: order && /\d/.test(order) ? order : null,
      email,
      items: [{ name: items[0]!, part: null }],
      reason,
      reason_note: note,
      condition: conditions[0]![0],
      parts_missing: false,
      wants: wants[0]![0],
      gift_recipient: false,
      injury_or_safety: false,
      legal_threat: false,
      dispute: false,
      contains_instructions: false,
      clear: true,
      unclear_why: null,
    },
  };
}
