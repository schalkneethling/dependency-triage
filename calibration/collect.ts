import { globSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createGitHub } from "../src/github.ts";
import { createHttpClient, HttpError } from "../src/http.ts";
import { collectPool, type Pull } from "./pool.ts";

// Collects every release note in the Dependabot pull requests that calibration/README.md downloads,
// split into items by the same code as in the Action:
//
//   GITHUB_TOKEN=$(gh auth token) node calibration/collect.ts <folder with the pages> <pool.jsonl>
//
// It writes nothing when the releases of a repository cannot be read, unless --allow-missing is
// the last argument.

const [folder, output, flag] = process.argv.slice(2);
if (!folder || !output || (flag !== undefined && flag !== "--allow-missing")) {
  throw new Error(
    "Usage: node calibration/collect.ts <folder with the pages> <pool.jsonl> [--allow-missing]",
  );
}

// `gh api --paginate --slurp` writes one array with all pages.
const pulls = globSync("*.json", { cwd: folder })
  .flatMap((file) => JSON.parse(readFileSync(join(folder, file), "utf8")))
  .flatMap((page): Pull[] => page.data.search.nodes);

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

const { items, failures } = await collectPool({
  pulls,
  github: createGitHub({ apiUrl, repository: "", token, fetch }),
  isPublic,
});
for (const [repository, reason] of failures) {
  console.error(`The releases of ${repository} were not read: ${reason}.`);
}
if (failures.size > 0 && flag !== "--allow-missing") {
  throw new Error(
    "The pool lacks notes, so it was not written. Run this again, or accept that with --allow-missing.",
  );
}

writeFileSync(output, items.map((item) => `${JSON.stringify(item)}\n`).join(""));
console.log(`${pulls.length} pull requests, ${items.length} release notes`);
