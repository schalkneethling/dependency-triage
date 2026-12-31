import type { Release } from "./core/release-notes.ts";
import { codeSpans } from "./core/text.ts";
import type { Update } from "./core/updates.ts";
import { hasNoUse, type Use } from "./use.ts";

// Packages of one repository can have the same releases, as `playwright` and `@playwright/test` do.
// Each release note would then be read and compared once for every package, and the answers can
// contradict each other. So one of the packages stands for all of them.

/** For each package that stands for others, the names of those others. */
export type SharedBy = Map<string, string[]>;

type Package = Use["packages"][number];
type Undeclared = NonNullable<Use["undeclared"]>[number];

/**
 * Leaves out the releases that another updated package has too, and gives that package the use of
 * both. This needs the same repository, the same versions, and the same release notes. The markers of
 * workarounds keep the name of their own package.
 */
export function mergeShared({
  updates,
  releases,
  sources,
  use,
}: {
  updates: Update[];
  releases: Release[];
  sources: Map<string, string>;
  use: Use;
}): { releases: Release[]; use: Use; sharedBy: SharedBy } {
  // The first one has the best tier, because its place decides what is read first.
  const names = [
    ...new Set(updates.toSorted((a, b) => a.tier.localeCompare(b.tier)).map(({ name }) => name)),
  ];
  const groups = Map.groupBy(names, (name) => {
    const own = releases.filter((release) => release.package === name);
    const source = sources.get(name);
    return source && own.some(({ items }) => items.length > 0)
      ? JSON.stringify([
          source,
          // Otherwise, the report could not say that the project does not use one of them.
          hasNoUse(use, name),
          updates.filter((update) => update.name === name).map(({ from, to }) => [from, to]),
          own.map(({ version, isElsewhere, items }) => [
            version,
            isElsewhere,
            items.map(({ heading, text, otherPackages }) => [heading, text, otherPackages]),
          ]),
        ])
      : name;
  });
  const shared = [...groups.values()].filter(({ length }) => length > 1);
  const sharedBy = new Map(shared.map(([first, ...others]) => [first!, others]));
  const left = new Set([...sharedBy.values()].flat());
  return {
    releases: releases.filter((release) => !left.has(release.package)),
    use: shared.reduce(mergeUse, use),
    sharedBy,
  };
}

/** The updated packages, without those that another one stands for. */
export function ownNames({ updates, sharedBy }: { updates: Update[]; sharedBy: SharedBy }) {
  const others = new Set([...sharedBy.values()].flat());
  return [...new Set(updates.map(({ name }) => name))].filter((name) => !others.has(name));
}

/** A package and those that it stands for. */
export const withOthers = (name: string, { sharedBy }: { sharedBy: SharedBy }) => [
  name,
  ...(sharedBy.get(name) ?? []),
];

export const namesOf = (name: string, facts: { sharedBy: SharedBy }) =>
  codeSpans(withOthers(name, facts));

/** Gives the first package the use of all of them, and removes the others. */
function mergeUse(use: Use, names: string[]): Use {
  const name = names[0]!;
  const isOne = (entry: { name: string }) => names.includes(entry.name);
  const isOther = (entry: { name: string }) => !isOne(entry);
  const undeclared = use.undeclared ?? [];
  const declared = use.packages.filter(isOne);
  const indirect = undeclared.filter(isOne);
  const actions = use.actions.filter(isOne);
  const entries: Package[] = [...declared, ...indirect];
  const merged = entries.length > 0 ? mergePackages(name, entries) : undefined;
  // One that a package.json declares makes the whole group declared.
  const isDeclared = declared.length > 0;
  return {
    ...use,
    packages: [...use.packages.filter(isOther), ...(merged && isDeclared ? [merged] : [])],
    ...(use.undeclared && {
      undeclared: [
        ...undeclared.filter(isOther),
        ...(merged && !isDeclared ? [{ ...merged, ...originOf(indirect) }] : []),
      ],
    }),
    actions: [
      ...use.actions.filter(isOther),
      ...(actions.length > 0 ? [{ name, files: union(actions, ({ files }) => files) }] : []),
    ],
  };
}

const originOf = (entries: Undeclared[]) => ({
  isIndirect: entries.every(({ isIndirect }) => isIndirect),
  neededBy: union(entries, ({ neededBy }) => neededBy),
});

function mergePackages(name: string, entries: Package[]): Package {
  // An imported name can be `constructor` or `__proto__`, which a plain object has already.
  const symbols = new Map<string, number>();
  for (const [symbol, count] of entries.flatMap((entry) => Object.entries(entry.symbols))) {
    symbols.set(symbol, (symbols.get(symbol) ?? 0) + count);
  }
  return {
    ...entries[0]!,
    name,
    symbols: Object.fromEntries(symbols),
    // Without the names of its commands, a package can be run in ways that the search does not know.
    bins: entries.map(({ bins }) => bins).find((bins) => bins && !bins.names) ?? entries[0]!.bins,
    declared: entries.flatMap(({ declared }) => declared),
    markers: entries.flatMap(({ markers }) => markers),
    files: union(entries, ({ files }) => files),
    opaqueFiles: union(entries, ({ opaqueFiles }) => opaqueFiles),
    subpaths: union(entries, ({ subpaths }) => subpaths),
    configFiles: union(entries, ({ configFiles }) => configFiles),
    namedFiles: union(entries, ({ namedFiles }) => namedFiles),
    configImports: union(entries, ({ configImports }) => configImports),
    unfollowedImports: union(entries, ({ unfollowedImports }) => unfollowedImports),
    unnamedFiles: union(entries, ({ unnamedFiles }) => unnamedFiles),
    reexportFiles: union(entries, ({ reexportFiles }) => reexportFiles),
    typeFiles: union(entries, ({ typeFiles }) => typeFiles),
    scripts: union(entries, ({ scripts }) => scripts),
    commandNames: union(entries, ({ commandNames }) => commandNames),
    runFiles: union(entries, ({ runFiles }) => runFiles),
  };
}

const union = <Entry, Value>(entries: Entry[], pick: (entry: Entry) => Value[]) => [
  ...new Set(entries.flatMap(pick)),
];
