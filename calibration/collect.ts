import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { createGitHub } from "../src/github.ts";
import { createHttpClient, HttpError } from "../src/http.ts";
import { collectPool, readPulls } from "./pool.ts";

// Collects every release note in the Dependabot pull requests that calibration/README.md downloads,
// split into items by the same code as in the Action:
//
//   GITHUB_TOKEN=$(gh auth token) node calibration/collect.ts <folder with the pages> <pool.jsonl>
//
// It writes nothing when the releases of a repository cannot be read, unless it is started with
// --allow-missing.

const { values, positionals } = parseArgs({
  options: { "allow-missing": { type: "boolean" } },
  allowPositionals: true,
});
const [folder, output] = positionals;
if (!folder || !output || positionals.length > 2) {
  throw new Error(
    "Usage: node calibration/collect.ts <folder with the pages> <pool.jsonl> [--allow-missing]",
  );
}

const pulls = readPulls(folder);

const apiUrl = "https://api.github.com";
const token = process.env["GITHUB_TOKEN"] ?? "";
const http = createHttpClient({ allowed: apiUrl, fetch });

async function isPublic(repository: string) {
  try {
    const { body } = await http.get(`${apiUrl}/repos/${repository}`, {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "user-agent": "dependency-triage",
    });
    return JSON.parse(body).private === false;
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) {
      return false;
    }
    throw error;
  }
}

const { items, failures, gaps } = await collectPool({
  pulls,
  github: createGitHub({ apiUrl, repository: "", token, fetch }),
  isPublic,
});
for (const gap of gaps) {
  console.error(gap);
}
for (const [repository, reason] of failures) {
  console.error(`The releases of ${repository} were not read: ${reason}.`);
}
if (failures.size > 0 && !values["allow-missing"]) {
  throw new Error(
    "The pool lacks notes, so it was not written. Run this again, or accept that with --allow-missing.",
  );
}

writeFileSync(output, items.map((item) => `${JSON.stringify(item)}\n`).join(""));
console.log(
  `${pulls.length} pull requests, ${items.length} release notes, ${gaps.length} gaps that the Action has too`,
);
