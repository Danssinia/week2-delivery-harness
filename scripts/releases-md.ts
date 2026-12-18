/**
 * Writes RELEASES.md from releases/records.jsonl (never typed by hand).
 *
 *   npx tsx scripts/releases-md.ts
 */
import { writeFileSync } from "node:fs";
import { readReleases, renderReleasesMd } from "../src/releases.js";

const records = readReleases("releases/records.jsonl");
writeFileSync("RELEASES.md", renderReleasesMd(records));
console.log(`RELEASES.md: ${records.length} release(s)`);
