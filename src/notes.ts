import { readFileSync } from "node:fs";
import { join } from "node:path";
import { toPackageName } from "./core/dependency-map.ts";
import {
  notesInBody,
  reachesStart,
  type Release,
  repositoryUrl,
  selectReleases,
  sourceOf,
  toRelease,
} from "./core/release-notes.ts";
import { compareVersions } from "./core/semver.ts";
import { codeSpan, codeSpans } from "./core/text.ts";
import type { Update } from "./core/updates.ts";
import type { GitHub } from "./github.ts";
import { HttpError } from "./http.ts";

/**
 * Collects the release notes between the old and the new version of each update. Dependabot already
 * put them in the pull request, so GitHub is asked only when that text is shortened or in doubt.
 */
export async function gatherReleaseNotes({
  github,
  root,
  ecosystem,
  updates,
  message,
  body,
}: {
  github: GitHub;
  root: string;
  ecosystem: string;
  updates: Update[];
  /** Dependabot's own commit message. */
  message: string;
  /** The body of the pull request, which quotes text that the packages' authors wrote. */
  body: string;
}): Promise<{ releases: Release[]; sources: Map<string, string>; notes: string[] }> {
  const found = new Map<string, Release>();
  const sources = new Map<string, string>();
  const notes = new Set<string>();
  const add = (name: string, selected: { version: string; body: string }[]) => {
    const releases = selected.map((release) => toRelease(name, release));
    for (const release of releases) {
      found.set(`${name}@${release.version}`, release);
    }
    const elsewhere = releases.filter(({ isElsewhere }) => isElsewhere);
    if (elsewhere.length > 0) {
      const versions = elsewhere.map(({ version }) => codeSpan(version)).join(", ");
      notes.add(
        `These releases of ${codeSpan(name)} link to notes on another page, which was not read: ${versions}.`,
      );
    }
    const empty = releases.filter(({ items, isElsewhere }) => items.length === 0 && !isElsewhere);
    if (empty.length > 0) {
      const versions = empty.map(({ version }) => codeSpan(version)).join(", ");
      notes.add(`These releases of ${codeSpan(name)} have no notes: ${versions}.`);
    }
  };

  const isOnly = new Set(updates.map(({ name }) => name)).size === 1;
  const missing = updates
    .filter(({ level }) => level !== "removed")
    .flatMap((update) => {
      const { name, from, to } = update;
      const label = codeSpan(name);
      if (compareVersions(to, to) === null) {
        notes.add(
          `The release notes of ${label} were not looked for, because ${codeSpan(to || "unknown")} is not one version.`,
        );
        return [];
      }
      if (compareVersions(from, from) === null) {
        notes.add(
          `Only the notes of ${label} for ${codeSpan(to)} were looked for, because the old version is not known.`,
        );
      }
      const source = installedSource(root, ecosystem, name) ?? sourceOf(message, name);
      if (!source) {
        notes.add(
          `The release notes of ${label} were not looked for, because Dependabot's commit message names no repository for it.`,
        );
        return [];
      }
      sources.set(name, source);
      const { links, releases, isComplete } = notesInBody(body, update, isOnly);
      const foreign = links.find((link) => !isIn(link, source));
      if (foreign) {
        notes.add(
          `The pull request links to ${codeSpan(repositoryUrl(foreign) ?? foreign)} for the notes of ${label}, but the repository of the package is ${codeSpan(source)}. The notes in the pull request were not used.`,
        );
      }
      const quoted = foreign ? [] : selectReleases(releases, update);
      if (isComplete && hasTarget(quoted, to)) {
        add(name, quoted);
        return [];
      }
      return [{ update, source, quoted }];
    });

  // The rest is asked for one repository after the other, once for all packages in it.
  for (const [source, group] of Map.groupBy(missing, (entry) => entry.source)) {
    const { releases, isCut, problem } = await readReleases(github, source, group);
    const place = `${isCut ? `the newest ${releases.length} releases of ` : ""}${codeSpan(source)}`;
    for (const { update, quoted } of group) {
      const { name, from, to } = update;
      const label = codeSpan(name);
      const selected = selectReleases(releases, update);
      const guesses = selected.filter(({ isGuess }) => isGuess).map(({ titles }) => titles[0]!);
      add(name, selected.length > 0 ? selected : quoted);
      if (guesses.length > 0) {
        notes.add(
          `Some notes of ${label} can be those of another package, because these releases of ${codeSpan(source)} do not name it: ${codeSpans(guesses)}.`,
        );
      }
      if (selected.length === 0) {
        const rest =
          quoted.length > 0
            ? " Only the notes that the pull request quotes were read, and they are not complete."
            : "";
        notes.add(
          problem
            ? `The releases of ${label} could not be read from ${codeSpan(source)}: ${problem}.${rest}`
            : `No release of ${label}${from ? ` after ${codeSpan(from)}` : ""} up to ${codeSpan(to)} was found in ${place}.${rest}`,
        );
      } else if (!hasTarget(selected, to)) {
        notes.add(
          `The notes of ${label} can be incomplete, because no release for ${codeSpan(to)} was found in ${place}.`,
        );
      }
      if (selected.length > 0 && isCut && !reachesStart(releases, update)) {
        notes.add(
          `The notes of ${label} can be incomplete, because only the newest ${releases.length} releases of ${codeSpan(source)} were read.`,
        );
      }
    }
  }
  return { releases: [...found.values()], sources, notes: [...notes] };
}

const hasTarget = (selected: { version: string }[], to: string) =>
  selected.some(({ version }) => compareVersions(version, to) === 0);

async function readReleases(github: GitHub, source: string, group: { update: Update }[]) {
  const toListed = (releases: Awaited<ReturnType<GitHub["releases"]>>["releases"]) =>
    releases.map(({ tag_name, name, body }) => ({
      titles: [tag_name, name ?? ""],
      body: body ?? "",
    }));
  const prefix = "https://github.com/";
  if (!source.startsWith(prefix)) {
    return { releases: [], isCut: false, problem: "only releases on github.com are read" };
  }
  try {
    const { releases, isCut } = await github.releases(source.slice(prefix.length), (listed) =>
      group.every(({ update }) => reachesStart(toListed(listed), update)),
    );
    return { releases: toListed(releases), isCut, problem: "" };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const problem = error instanceof HttpError ? `status ${error.status}` : codeSpan(reason);
    return { releases: [], isCut: false, problem };
  }
}

/** Whether a link leads into a repository. GitHub does not tell upper case from lower case. */
const isIn = (link: string, source: string) =>
  `${repositoryUrl(link)}/`.toLowerCase().startsWith(`${source}/`.toLowerCase());

/**
 * The repository of a package that does not depend on what Dependabot wrote. The name of an action
 * is its repository. For an npm package, its installed package.json names one.
 */
function installedSource(root: string, ecosystem: string, name: string): string | undefined {
  if (ecosystem === "github-actions") {
    return repositoryUrl(`https://github.com/${name}`);
  }
  // The name comes from a commit message, so `../a` must not leave node_modules.
  if (ecosystem !== "npm" || toPackageName(name) !== name) {
    return undefined;
  }
  try {
    const manifest = readFileSync(join(root, "node_modules", name, "package.json"), "utf8");
    return repositoryUrl(JSON.parse(manifest).repository);
  } catch {
    return undefined;
  }
}
