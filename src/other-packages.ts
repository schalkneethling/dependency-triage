import { readFileSync } from "node:fs";
import { join, posix } from "node:path";
import type { FileDiff } from "./core/diff.ts";
import { lockfileChanges, packageNames } from "./core/lockfile.ts";
import { folderOf, type Release, scopesOf } from "./core/release-notes.ts";
import type { GitHub } from "./github.ts";

// The packages of one repository can share their release notes. A release of the AWS SDK has the
// notes of more than 400 clients, and a project installs a few of them. This finds the notes that
// name only packages that the project does not install, so that nobody has to read them.

/**
 * Adds the names of those packages to each such release note. A name counts only when it starts like
 * the folder of the updated package, such as `client-`, and the repository has a folder for it next
 * to that one. So a topic such as "css" is no package, and neither is a folder such as `utils`, which
 * can be a part of the updated package that has no name of its own on npm. When something is not known, for example because the project has another lockfile than
 * that of pnpm, the release notes stay as they are.
 */
export async function markOtherPackages({
  github,
  root,
  files,
  releases,
  sources,
  message,
}: {
  github: Pick<GitHub, "folders">;
  root: string;
  /** The diff of the pull request. */
  files: FileDiff[];
  releases: Release[];
  sources: Map<string, string>;
  /** Dependabot's own commit message, which links to the folder of each package. */
  message: string;
}): Promise<Release[]> {
  const installed = installedNames(root, files);
  if (!installed) {
    return releases;
  }
  // The folder of an updated package can have another name than the package.
  const updated = new Set(
    [...sources].flatMap(([name, source]) =>
      [name, folderOf(message, name, source) ?? name].map((path) => posix.basename(path)),
    ),
  );
  // Every package of a group asks for the same folder.
  const listed = new Map<string, Promise<string[]>>();
  const listFolders = (source: string, path: string) => {
    const key = `${source}/${path}`;
    const known = listed.get(key) ?? github.folders(source, path).catch(() => []);
    listed.set(key, known);
    return known;
  };

  return Promise.all(
    releases.map(async (release) => {
      const source = sources.get(release.package);
      const folder = source && folderOf(message, release.package, source);
      const parent = folder && posix.dirname(folder);
      const family = /^[^-]+-/.exec(posix.basename(folder ?? ""))?.[0];
      // The folders at the root of a repository are also docs, scripts, and the like.
      if (!family || !parent || parent === ".") {
        return release;
      }
      const isOther = (name: string) =>
        name.startsWith(family) && !updated.has(name) && !installed(name);
      const named = release.items.map(({ text }) => {
        // A list inside the note can name more packages.
        const lines = text.split("\n").map((line) => scopesOf(line.replace(/^[-*+]\s+/, "")));
        const scopes = [...new Set(lines.flat())];
        const isOwn = text.split(/[^\w-]+/).some((word) => updated.has(word));
        return lines[0]!.length > 0 && !isOwn && scopes.every(isOther) ? scopes : [];
      });
      if (named.every(({ length }) => length === 0)) {
        return release;
      }
      const folders = await listFolders(source, parent);
      return {
        ...release,
        items: release.items.map((item, index) => {
          const names = named[index]!;
          return names.length > 0 && names.every((name) => folders.includes(name))
            ? { ...item, otherPackages: names }
            : item;
        }),
      };
    }),
  );
}

/**
 * Returns a function that says whether the project can have a package with this folder name, before
 * or after the update. `@babel/parser` is in the folder `babel-parser`, so the end of a name is enough.
 */
function installedNames(root: string, files: FileDiff[]) {
  const lockfiles = files
    .map(({ path }) => path)
    .filter((path) => /(^|\/)pnpm-lock\.yaml$/.test(path));
  const names = new Set(lockfileChanges(files).map(({ name }) => name));
  try {
    for (const path of lockfiles) {
      const found = packageNames(readFileSync(join(root, path), "utf8"));
      if (found.length === 0) {
        return undefined;
      }
      found.forEach((name) => names.add(name));
    }
  } catch {
    return undefined;
  }
  const flat = [...names].map((name) => `-${name.replace("@", "").replaceAll("/", "-")}`);
  return flat.length > 0
    ? (folder: string) => flat.some((name) => name.endsWith(`-${folder}`))
    : undefined;
}
