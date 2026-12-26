import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Update } from "../src/core/updates.ts";
import { gatherUse } from "../src/use.ts";
import type { PoolItem } from "./collect.ts";

// Picks the release notes to label from the pool, and adds how the project uses their packages:
//
//   node calibration/select.ts <pool.jsonl> <folder with owner/repo checkouts> <picked.jsonl>
//
// The order is that of a hash, so nobody chooses the items, and the same pool gives the same ones.

const [poolFile, checkouts, output] = process.argv.slice(2);
if (!poolFile || !checkouts || !output) {
  throw new Error("Usage: node calibration/select.ts <pool.jsonl> <checkouts> <picked.jsonl>");
}

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const words = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

const pool = readFileSync(poolFile, "utf8")
  .trim()
  .split("\n")
  .map((line): PoolItem => JSON.parse(line))
  .toSorted((a, b) => hash(a.id).localeCompare(hash(b.id)));

// `random` shows what a project really gets. Breaking changes and security fixes are rare there, so
// the other groups look for their words. They measure recall, and never the share of candidates.
const groups = [
  { source: "random", count: 120, perPackage: 3, pattern: /./ },
  {
    source: "breaking",
    count: 80,
    perPackage: 3,
    pattern:
      /breaking|\bdrop|\bremov|no longer|\brequires?\b|\bminimum|\brenam|\bmust\b|deprecat|\bend.of.life|\beol\b/i,
  },
  {
    source: "security",
    count: 60,
    perPackage: 4,
    pattern:
      /secur|\bcve\b|ghsa|vulnerab|\bxss\b|redos|inject|pollution|denial of service|travers|\bleak|sanitiz|bypass|untrusted|smuggl|\bssrf\b/i,
  },
  // Most matches of the second group break nothing, and this one adds those that say they do.
  {
    source: "breaking",
    count: 60,
    perPackage: 3,
    pattern:
      /breaking|major changes|^removed|removals|🚨|💥|💣|\b(?:feat|fix|chore|refactor|perf)(?:\([^)]*\))?!:/i,
  },
];

const seen = new Set<string>();
const picked = groups.flatMap(({ source, count, perPackage, pattern }) => {
  const counts = new Map<string, number>();
  const chosen: (PoolItem & { source: string })[] = [];
  for (const item of pool) {
    const key = words(item.text);
    const used = counts.get(item.package) ?? 0;
    if (
      chosen.length < count &&
      used < perPackage &&
      !seen.has(key) &&
      pattern.test(`${item.heading}\n${item.text}`)
    ) {
      // Packages of one repository often repeat the same notes.
      seen.add(key);
      counts.set(item.package, used + 1);
      chosen.push({ ...item, source });
    }
  }
  return chosen;
});

const withUse = picked.map((item) => {
  const update: Update = {
    name: item.package,
    from: "",
    to: item.version,
    level: "unknown",
    type: "",
    security: false,
    tier: "C",
  };
  const { packages, actions } = gatherUse({
    root: join(checkouts, item.repository),
    ecosystem: item.ecosystem,
    updates: [update],
    files: [],
  });
  const [used] = packages;
  return {
    ...item,
    use: used
      ? {
          symbols: Object.keys(used.symbols),
          isImported: used.files.length > 0,
          isOpaque: used.opaqueFiles.length > 0,
          hasConfig: used.configFiles.length > 0,
          hasScripts: used.scripts.length > 0,
        }
      : actions.length > 0
        ? "action"
        : "unknown",
  };
});

writeFileSync(output, withUse.map((item) => `${JSON.stringify(item)}\n`).join(""));
console.log(
  Object.entries(Object.groupBy(withUse, ({ source }) => source))
    .map(([source, items]) => `${source}: ${items!.length}`)
    .join(", "),
);
