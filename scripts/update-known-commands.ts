import { readFileSync, writeFileSync } from "node:fs";
import type { KnownCommands } from "../src/core/known-commands.ts";
import { compareVersions } from "../src/core/semver.ts";

// Reads the commands of the packages in src/core/known-commands.json from the npm registry again, and
// of any package that is named:
//
//   pnpm commands:update [package ...]

const FILE = new URL("../src/core/known-commands.json", import.meta.url);

// Old versions had these by accident, or they are the command of another tool. As ordinary words,
// they match scripts that do not run the package.
const NOT_COMMANDS: Record<string, string[]> = {
  "@playwright/test": ["test"],
  "@storybook/cli": ["cli"],
  "@tailwindcss/cli": ["cli"],
  "del-cli": ["de"],
  nuxt: ["next"],
};

interface Release {
  bin?: string | Record<string, string>;
}

function commandsOf(name: string, { bin }: Release): string[] {
  const names = typeof bin === "string" ? [name.replace(/^@[^/]+\//, "")] : Object.keys(bin ?? {});
  return names.filter((command) => !NOT_COMMANDS[name]?.includes(command));
}

async function read(name: string): Promise<KnownCommands> {
  const response = await fetch(`https://registry.npmjs.org/${encodeURIComponent(name)}`);
  if (!response.ok) {
    throw new Error(`The registry answered ${response.status} for ${name}`);
  }
  const { versions, time } = (await response.json()) as {
    versions: Record<string, Release>;
    time: Record<string, string>;
  };
  const stable = Object.keys(versions).filter((version) => !version.includes("-"));
  // Without a stable version, the names are only good for a search.
  const used = stable.length > 0 ? stable : Object.keys(versions);
  const recent = used.filter((version) => time[version]! > "2018");
  const without = recent.filter((version) => commandsOf(name, versions[version]!).length === 0);
  return {
    checked: stable.toSorted((a, b) => compareVersions(a, b) ?? 0).at(-1) ?? "0.0.0",
    commands: [
      ...new Set(used.flatMap((version) => commandsOf(name, versions[version]!))),
    ].toSorted(),
    // A few early versions without a command do not count.
    ...(without.length >= recent.length / 20 && without.length > 0 ? { varies: true } : {}),
  };
}

if (process.argv.slice(2).some((name) => !name.trim())) {
  throw new Error("The name of a package is empty");
}
const names = new Set([
  ...Object.keys(JSON.parse(readFileSync(FILE, "utf8"))),
  ...process.argv.slice(2),
]);
// All workers take their next name from this one iterator.
const queue = names.values();
const found = new Map<string, KnownCommands>();
await Promise.all(
  Array.from({ length: 16 }, async () => {
    for (const name of queue) {
      found.set(name, await read(name));
    }
  }),
);
const lines = [...names]
  .toSorted()
  .map((name) => `  ${JSON.stringify(name)}: ${JSON.stringify(found.get(name))}`);
writeFileSync(FILE, `{\n${lines.join(",\n")}\n}\n`);
console.log(`Wrote ${lines.length} packages. Run "pnpm exec vp check --fix" to format the file.`);
