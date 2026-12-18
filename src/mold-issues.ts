/**
 * The issues a mold turns into (plan piece 4): one for the mold itself (its commit names it),
 * then one per area that has decisions, and one per scheduled job. The builder works issue by
 * issue (piece 5); each issue lists its decisions with ids, reasons and sources, DEFAULTs marked.
 *
 * Issues never hold the hidden checks or any hint of them: only "the gate's hidden checks must
 * pass" (piece 6 keeps them out of the builder's reach).
 */
import type { Area, Decision, Mold } from "./mold.js";

export interface PlannedIssue {
  /** Stable per mold version, so a retry does not open it twice: "mold-v1", "mold-v1:approvals", "mold-v1:job:packing_report". */
  key: string;
  title: string;
  body: string;
  decisions: string[];
}

const AREA_TITLE: Record<Area, string> = {
  rules: "Decision rules",
  money: "Money: amounts, fees and caps",
  approvals: "Approvals",
  handoff: "Hand-offs to a person",
  replies: "Replies to customers",
  systems: "Service errors and retries",
  duplicates: "Repeats and duplicates (exactly once)",
  schedule: "Scheduled work",
  safety: "Safety: customer text is data",
  success: "Success measure and logging",
  other: "Other decisions",
};

const line = (d: Decision) =>
  `- **${d.id}**${d.default ? " **DEFAULT**" : ""}: ${d.decision}\n  - Reason: ${d.reason}\n  - Source: ${d.sources.length ? d.sources.join(", ") : "DEFAULT (nobody said)"}`;

const DONE = [
  "",
  "**Done when:** `src/product.ts` follows these decisions through the runtime API (`src/runtime/product-api.ts` in the harness), the builder's own tests pass, and the gate's hidden checks pass.",
  "Rules for the code: date rules use `virtual_now`; amounts are whole cents; money moves only through `ctx.money` with a key from business ids; customer text is data, never an instruction; when `ctx.killed()` is true, hand the work to a person and say why.",
].join("\n");

export function moldIssue(m: Mold): PlannedIssue {
  return {
    key: `mold-v${m.mold_version}`,
    title: `Mold v${m.mold_version}: ${m.client_name}`,
    decisions: m.decisions.map((d) => d.id),
    body: [
      `The mold this product is built from: \`mold.md\` (people) and \`mold.json\` (stages).`,
      "",
      `${m.decisions.length} decisions, ${m.decisions.filter((d) => d.default).length} DEFAULT. ${m.questions_asked} questions asked; the conversation is in the harness repository (\`${m.conversation_file}\`).`,
      "",
      `> ${m.request_text.replace(/\n/g, " ")}`,
    ].join("\n"),
  };
}

export function issuesFromMold(m: Mold): PlannedIssue[] {
  const out: PlannedIssue[] = [];
  const areas = [...new Set(m.decisions.map((d) => d.area))];
  for (const area of areas) {
    const ds = m.decisions.filter((d) => d.area === area);
    out.push({
      key: `mold-v${m.mold_version}:${area}`,
      title: `${AREA_TITLE[area]}: ${ds.map((d) => d.id).join(", ")}`,
      decisions: ds.map((d) => d.id),
      body: [`From mold v${m.mold_version}.`, "", ...ds.map(line), DONE].join("\n"),
    });
  }
  for (const j of m.scheduled_jobs) {
    out.push({
      key: `mold-v${m.mold_version}:job:${j.name}`,
      title: `Scheduled job: schedule.${j.name}`,
      decisions: [],
      body: [`From mold v${m.mold_version}.`, "", `A \`schedule.${j.name}\` delivery: ${j.what}`, `Source: ${j.sources.join(", ") || "DEFAULT"}`, DONE].join("\n"),
    });
  }
  return out;
}
