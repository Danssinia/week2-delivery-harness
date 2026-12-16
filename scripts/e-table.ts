/**
 * Prints which reader answers each E1–E10 message (and the injection texts) and the facts read.
 * Rules only, no model call:  npx tsx scripts/e-table.ts
 */
import { readByRules } from "../src/keyword-reader.js";
import { E_TEXTS } from "../test/e-examples.js";

const rows = E_TEXTS.map(({ id, text }) => {
  const r = readByRules(text);
  if (!r.sure) return `| ${id} | model (rules unsure: ${r.why}) | | | | | | |`;
  const f = r.facts;
  const item = f.items.map((i) => (i.part ? `${i.part} of ${i.name}` : i.name)).join(", ") || "-";
  const flags = [
    f.injury_or_safety && "injury",
    f.legal_threat && "legal",
    f.gift_recipient && "gift (text)",
    f.contains_instructions && "instructions ignored",
    !f.clear && "unclear",
  ].filter(Boolean).join(", ") || "-";
  return `| ${id} | rules | ${f.order_number ?? f.email ?? "-"} | ${item} | ${f.reason} | ${f.condition} | ${f.wants} | ${flags} |`;
});
console.log("| Id | Reader | Order / email | Item | Reason | Condition | Wants | Flags |");
console.log("|---|---|---|---|---|---|---|---|");
for (const r of rows) console.log(r);
