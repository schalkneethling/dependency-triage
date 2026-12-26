import { globSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ecosystem, parseUpdates } from "../src/core/updates.ts";
import { createGitHub, type GitHubRelease } from "../src/github.ts";
import { gatherReleaseNotes } from "../src/notes.ts";

// Collects every release note in the Dependabot pull requests that calibration/README.md downloads,
// split into items by the same code as in the Action:
//
//   GITHUB_TOKEN=$(gh auth token) node calibration/collect.ts <folder with the pages> <pool.jsonl>

interface Pull {
  title: string;
  body: string;
  url: string;
  createdAt: string;
  headRefName: string;
  repository: { nameWithOwner: string };
  commits: { nodes: { commit: { message: string } }[] };
}

/** A release note, and the first pull request that has it. */
export interface PoolItem {
  id: string;
  package: string;
  version: string;
  heading: string;
  text: string;
  ecosystem: string;
  level: string;
  /** The repository of the package. */
  home: string;
  /** The project that got the update. */
  repository: string;
  pull: string;
}

const [folder, output] = process.argv.slice(2);
if (!folder || !output) {
  throw new Error("Usage: node calibration/collect.ts <folder with the pages> <pool.jsonl>");
}

// `gh api --paginate --slurp` writes one array with all pages.
const pulls = globSync("*.json", { cwd: folder })
  .flatMap((file) => JSON.parse(readFileSync(join(folder, file), "utf8")))
  .flatMap((page): Pull[] => page.data.search.nodes)
  .sort((a, b) => a.createdAt.localeCompare(b.createdAt));

const github = createGitHub({
  apiUrl: "https://api.github.com",
  repository: "",
  token: process.env["GITHUB_TOKEN"] ?? "",
  fetch,
});
// Many pull requests are about the same package, so the releases of a repository are read once.
const read = new Map<string, Promise<{ releases: GitHubRelease[]; isCut: boolean }>>();
const releases: typeof github.releases = (name) => {
  const found = read.get(name) ?? github.releases(name, () => false);
  read.set(name, found);
  return found;
};

const items = new Map<string, PoolItem>();
const queue = [...pulls];
async function work() {
  for (let pull = queue.shift(); pull; pull = queue.shift()) {
    const message = pull.commits.nodes[0]?.commit.message ?? "";
    const system = ecosystem(pull.headRefName);
    const { updates } = parseUpdates({ message, body: pull.body, files: [] });
    const { releases: found, sources } = await gatherReleaseNotes({
      github: { ...github, releases },
      root: "/dev/null", // No checkout, so the commit message names the repository of a package.
      ecosystem: system,
      updates,
      message,
      body: pull.body,
    });
    for (const { package: name, version, items: notes } of found) {
      const level = updates.find((update) => update.name === name)!.level;
      for (const note of notes) {
        if (!items.has(note.id)) {
          items.set(note.id, {
            ...note,
            package: name,
            version,
            ecosystem: system,
            level,
            home: sources.get(name)!,
            repository: pull.repository.nameWithOwner,
            pull: pull.url,
          });
        }
      }
    }
  }
}
await Promise.all(Array.from({ length: 8 }, work));

writeFileSync(output, [...items.values()].map((item) => `${JSON.stringify(item)}\n`).join(""));
console.log(`${pulls.length} pull requests, ${items.size} release notes`);
