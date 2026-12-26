import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ecosystem, parseUpdates } from "../src/core/updates.ts";
import type { GitHub } from "../src/github.ts";
import { gatherReleaseNotes } from "../src/notes.ts";

export interface Pull {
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

/** Reads the pages that `gh api --paginate --slurp` wrote, each file as one array. */
export function readPulls(folder: string): Pull[] {
  const pulls = readdirSync(folder)
    .filter((file) => file.endsWith(".json"))
    .toSorted()
    .flatMap((file) => JSON.parse(readFileSync(join(folder, file), "utf8")))
    .flatMap((page): Pull[] => page.data.search.nodes);
  if (pulls.length === 0) {
    throw new Error(`${folder} has no pull requests`);
  }
  return pulls;
}

/**
 * Collects each release note once, with the code of the Action. `failures` has the reason for each
 * repository whose releases were needed but not read, because the pool then lacks notes. `gaps` has
 * what the Action says about notes that it cannot find, which another run does not change.
 */
export async function collectPool({
  pulls,
  github,
  isPublic,
}: {
  pulls: Pull[];
  github: GitHub;
  isPublic: (repository: string) => Promise<boolean>;
}): Promise<{ items: PoolItem[]; failures: Map<string, string>; gaps: string[] }> {
  const failures = new Map<string, string>();
  // A public pull request can name a private repository that the token of the owner can read. Its
  // notes must not reach the dataset, which is public.
  const readPublic = async (name: string) => {
    try {
      const releases = await github.releases(name, () => false);
      // Asked after the read, because a repository can become private at any time before it.
      if (!(await isPublic(name))) {
        throw new Error("it is not a public repository");
      }
      return releases;
    } catch (error) {
      failures.set(name, error instanceof Error ? error.message : String(error));
      throw error;
    }
  };
  // Many pull requests are about the same package, so the releases of a repository are read once.
  const read = new Map<string, ReturnType<GitHub["releases"]>>();
  const releases: GitHub["releases"] = (name) => {
    const found = read.get(name) ?? readPublic(name);
    read.set(name, found);
    return found;
  };

  const sorted = pulls.toSorted((a, b) => a.createdAt.localeCompare(b.createdAt));
  const found: PoolItem[][] = [];
  const gaps = new Set<string>();
  const queue = sorted.entries();
  async function work() {
    for (const [index, pull] of queue) {
      const { items, notes } = await collectPull(pull, { ...github, releases });
      found[index] = items;
      notes.forEach((note) => gaps.add(note));
    }
  }
  await Promise.all(Array.from({ length: 8 }, work));

  // Only now, because the requests end in any order, and the first pull request supplies the item.
  const items = new Map<string, PoolItem>();
  for (const item of found.flat()) {
    if (!items.has(item.id)) {
      items.set(item.id, item);
    }
  }
  return { items: [...items.values()], failures, gaps: [...gaps].toSorted() };
}

async function collectPull(pull: Pull, github: GitHub) {
  const message = pull.commits.nodes[0]?.commit.message ?? "";
  const system = ecosystem(pull.headRefName);
  const { updates } = parseUpdates({ message, body: pull.body, files: [] });
  const { releases, sources, notes } = await gatherReleaseNotes({
    github,
    root: "/dev/null", // No checkout, so the commit message names the repository of a package.
    ecosystem: system,
    updates,
    message,
    body: pull.body,
  });
  const items = releases.flatMap(({ package: name, version, items: found }) =>
    found.map((note): PoolItem => ({
      ...note,
      package: name,
      version,
      ecosystem: system,
      level: updates.find((update) => update.name === name)!.level,
      home: sources.get(name)!,
      repository: pull.repository.nameWithOwner,
      pull: pull.url,
    })),
  );
  return { items, notes };
}
