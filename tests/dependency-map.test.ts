import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll as after, beforeAll as before, describe, it } from "vite-plus/test";

import {
  buildMap,
  computeFingerprint,
  extractScriptBlocks,
  formatText,
  parseMarkers,
  parseModuleReferences,
  parseStyleReferences,
  stripComments,
  toPackageName,
} from "../src/core/dependency-map.ts";

type DependencyMap = ReturnType<typeof buildMap>;
type PackageEntry = DependencyMap["packages"][number];

// Asserts that every expected item appears in actual, in any order.
function assertContainsAll(actual: unknown[], expected: unknown[]) {
  for (const item of expected) {
    assert.ok(
      actual.some((candidate) => {
        try {
          assert.deepEqual(candidate, item);
          return true;
        } catch {
          return false;
        }
      }),
      `Expected ${JSON.stringify(item)} in ${JSON.stringify(actual)}`,
    );
  }
}

describe("stripComments", () => {
  it("removes line comments but keeps the code before them", () => {
    const result = stripComments("import a from 'a' // import b from 'b'\n");
    assert.ok(result.includes("import a from 'a'"));
    assert.ok(!result.includes("'b'"));
  });

  it("removes block comments and preserves the newline count", () => {
    const source = "/* import x from 'x';\nimport y from 'y'; */\nconst z = 1;";
    const result = stripComments(source);
    assert.ok(!result.includes("'x'"));
    assert.ok(!result.includes("'y'"));
    assert.equal(result.split("\n").length, source.split("\n").length);
  });

  it("keeps comment-like sequences inside strings", () => {
    const source = "const u = 'https://example.com/a'; import q from 'q';";
    assert.equal(stripComments(source), source);
  });

  it("keeps comment-like sequences inside template literals", () => {
    const source = 'const t = `see http://x.test`; import q from "q";';
    assert.equal(stripComments(source), source);
  });
});

describe("parseModuleReferences", () => {
  const only = (source: string) => parseModuleReferences(stripComments(source));

  it("parses a default import", () => {
    assert.deepEqual(only("import React from 'react';"), [
      { specifier: "react", symbols: ["default"] },
    ]);
  });

  it("parses named imports, aliases, and inline type modifiers", () => {
    assert.deepEqual(only("import { a, b as c, type D } from 'lib';"), [
      { specifier: "lib", symbols: ["a", "b", "D"] },
    ]);
  });

  it("parses default plus named imports", () => {
    assert.deepEqual(only("import React, { useState } from 'react';"), [
      { specifier: "react", symbols: ["useState", "default"] },
    ]);
  });

  it("parses namespace imports", () => {
    assert.deepEqual(only("import * as ns from 'lib';"), [{ specifier: "lib", symbols: ["*"] }]);
  });

  it("parses multi-line named imports", () => {
    const source = "import {\n  one,\n  two,\n} from 'multi';";
    assert.deepEqual(only(source), [{ specifier: "multi", symbols: ["one", "two"] }]);
  });

  it("parses type-only imports", () => {
    assert.deepEqual(only("import type { Thing } from 'types-lib';"), [
      { specifier: "types-lib", symbols: ["Thing"] },
    ]);
  });

  it("parses side-effect imports with no symbols", () => {
    assert.deepEqual(only("import 'reset-css';"), [{ specifier: "reset-css", symbols: [] }]);
  });

  it("parses re-exports", () => {
    const refs = only(
      "export { a } from 'one';\nexport * from 'two';\nexport * as three from 'three';",
    );
    assertContainsAll(refs, [
      { specifier: "one", symbols: ["a"], isExported: true },
      { specifier: "two", symbols: ["*"], isExported: true },
      { specifier: "three", symbols: ["*"], isExported: true },
    ]);
  });

  it("parses dynamic imports", () => {
    assert.deepEqual(only("const m = await import('lazy');"), [
      { specifier: "lazy", symbols: ["(dynamic)"] },
    ]);
  });

  it("parses require calls, with and without destructuring", () => {
    const refs = only(
      "const { a, b: renamed } = require('destructured');\nconst whole = require('whole');\nrequire('bare');",
    );
    assertContainsAll(refs, [
      { specifier: "destructured", symbols: ["a", "b"] },
      { specifier: "whole", symbols: ["(require)"] },
      { specifier: "bare", symbols: ["(require)"] },
    ]);
    assert.equal(refs.length, 3);
  });

  it("ignores commented-out imports", () => {
    assert.deepEqual(only("// import gone from 'gone';\n/* import also from 'also'; */"), []);
  });

  it('does not let a dynamic import swallow a later unrelated "from" string', () => {
    const source = "const m = await import('lazy');\nconst msg = `data from \"somewhere\"`;";
    assert.deepEqual(only(source), [{ specifier: "lazy", symbols: ["(dynamic)"] }]);
  });
});

describe("parseStyleReferences", () => {
  it("finds @import, @plugin, @use, and @forward specifiers", () => {
    const css =
      '@import "tailwindcss";\n@plugin "@tailwindcss/typography";\n@use "sass:math";\n@forward "~legacy-lib/mixins";';
    assertContainsAll(parseStyleReferences(css), [
      { specifier: "tailwindcss", symbols: [] },
      { specifier: "@tailwindcss/typography", symbols: [] },
      { specifier: "sass:math", symbols: [] },
      { specifier: "legacy-lib/mixins", symbols: [] },
    ]);
  });

  it("supports url() and single quotes", () => {
    assert.deepEqual(parseStyleReferences("@import url('normalize.css');"), [
      { specifier: "normalize.css", symbols: [] },
    ]);
  });
});

describe("toPackageName", () => {
  for (const [input, expected] of [
    ["react", "react"],
    ["react/jsx-runtime", "react"],
    ["@scope/pkg", "@scope/pkg"],
    ["@scope/pkg/deep/path", "@scope/pkg"],
    ["lodash/debounce", "lodash"],
  ]) {
    it(`maps ${input} to ${expected}`, () => {
      assert.equal(toPackageName(input), expected);
    });
  }

  for (const input of [
    "./local",
    "../up",
    "/absolute",
    "node:fs",
    "#internal",
    "~/alias",
    "@/components/x",
    "https://cdn.test/x.js",
    "sass:math",
  ]) {
    it(`returns null for ${input}`, () => {
      assert.equal(toPackageName(input), null);
    });
  }
});

describe("parseMarkers", () => {
  it("parses all fields", () => {
    const text =
      "line one\n// WORKAROUND(some-lib): Compensates for broken focus | upstream: https://github.com/o/r/issues/1 | remove-when: >=2.4.1\n";
    assert.deepEqual(parseMarkers(text), [
      {
        package: "some-lib",
        description: "Compensates for broken focus",
        upstream: "https://github.com/o/r/issues/1",
        removeWhen: ">=2.4.1",
        line: 2,
      },
    ]);
  });

  it("allows description only", () => {
    assert.deepEqual(parseMarkers("// WORKAROUND(pkg): just a note"), [
      { package: "pkg", description: "just a note", upstream: null, removeWhen: null, line: 1 },
    ]);
  });

  it("supports scoped package names", () => {
    assert.equal(parseMarkers("# WORKAROUND(@scope/pkg): scoped")[0]?.package, "@scope/pkg");
  });

  it("strips closing comment tokens", () => {
    assert.equal(parseMarkers("<!-- WORKAROUND(pkg): in html -->")[0]?.description, "in html");
    // HTML also ends a comment at --!>, although it reports a parse error.
    assert.equal(parseMarkers("<!-- WORKAROUND(pkg): in html --!>")[0]?.description, "in html");
    assert.equal(
      parseMarkers("/* WORKAROUND(pkg): in css | remove-when: >=1.0.0 */")[0]?.removeWhen,
      ">=1.0.0",
    );
  });

  it("handles CRLF line endings", () => {
    assert.equal(parseMarkers("a\r\n// WORKAROUND(pkg): crlf\r\n")[0]?.description, "crlf");
  });

  it("returns an empty list when there are no markers", () => {
    assert.deepEqual(parseMarkers("nothing here"), []);
  });
});

describe("computeFingerprint", () => {
  const base = [
    { file: "src/a.js", symbols: ["x", "y"] },
    { file: "src/b.js", symbols: ["x"] },
  ];

  it("is a 12 character hex string", () => {
    assert.match(computeFingerprint(base), /^[0-9a-f]{12}$/);
  });

  it("does not depend on ordering", () => {
    assert.equal(computeFingerprint([...base].reverse()), computeFingerprint(base));
    assert.equal(
      computeFingerprint([{ file: "src/a.js", symbols: ["y", "x"] }, base[1]]),
      computeFingerprint(base),
    );
  });

  it("changes when a file or a symbol is added", () => {
    const original = computeFingerprint(base);
    assert.notEqual(computeFingerprint([...base, { file: "src/c.js", symbols: [] }]), original);
    assert.notEqual(
      computeFingerprint([{ file: "src/a.js", symbols: ["x", "y", "z"] }, base[1]]),
      original,
    );
  });

  it('returns "none" when nothing uses the package', () => {
    assert.equal(computeFingerprint([]), "none");
  });
});

describe("extractScriptBlocks", () => {
  it("returns plain code files unchanged", () => {
    assert.deepEqual(extractScriptBlocks("const a = 1;", ".js"), ["const a = 1;"]);
  });

  it("ends a script block at an end tag with whitespace or ignored text before >", () => {
    // HTML ends a script element at </script followed by whitespace, /, or >,
    // and ignores anything else up to >.
    for (const endTag of ["</script >", "</script\t\n bar>", "</script/>", "</SCRIPT>"]) {
      const svelte = `<script>\nimport { tick } from 'svelte'\n${endTag}\n<p>import x from 'not-code'</p>`;
      assert.deepEqual(extractScriptBlocks(svelte, ".svelte"), [
        "\nimport { tick } from 'svelte'\n",
      ]);
    }
  });

  it("does not end a script block at a tag that only starts with </script", () => {
    // Any other character after </script, such as - or s, makes it script text.
    for (const text of ["</script-foo>", "</scripts>"]) {
      const svelte = `<script>\nimport { tick } from 'svelte'\n${text}\n</script>`;
      assert.deepEqual(extractScriptBlocks(svelte, ".svelte"), [
        `\nimport { tick } from 'svelte'\n${text}\n`,
      ]);
    }
  });

  it("extracts script blocks from Vue and Svelte files", () => {
    const vue =
      "<template><p>Don't</p></template>\n<script setup>\nimport { ref } from 'vue'\n</script>";
    const joined = extractScriptBlocks(vue, ".vue").join("");
    assert.ok(joined.includes("import { ref } from 'vue'"));
    assert.ok(!joined.includes("template"));
  });

  it("extracts Astro frontmatter and script tags", () => {
    const astro =
      "---\nimport Layout from 'layout-lib';\n---\n<html></html>\n<script>import 'client-lib';</script>";
    const joined = extractScriptBlocks(astro, ".astro").join("\n");
    assert.ok(joined.includes("import Layout from 'layout-lib'"));
    assert.ok(joined.includes("import 'client-lib'"));
  });
});

describe("buildMap (integration)", () => {
  let root: string;

  const write = (relativePath: string, contents: string) => {
    const full = join(root, relativePath);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, contents);
  };

  before(() => {
    root = mkdtempSync(join(tmpdir(), "depmap-"));
    write(
      "package.json",
      JSON.stringify({
        name: "fixture",
        scripts: { test: "vitest run", lint: "eslint .", start: "node server.js" },
        dependencies: { react: "^18.3.0", lodash: "^4.17.21" },
        devDependencies: { vitest: "^2.0.0", "unused-lib": "^1.0.0", "@types/node": "^22.0.0" },
      }),
    );
    write(
      "src/a.js",
      "import { useState } from 'react';\nimport _ from 'lodash';\n_.debounce(() => {}, 10);\n",
    );
    write(
      "src/b.ts",
      "import { useState, useEffect } from 'react';\n// WORKAROUND(react): batch fix | upstream: https://example.test/1 | remove-when: >=18.3.1\n",
    );
    write("src/c.js", "import { ghost } from 'not-declared';\nimport fs from 'node:fs';\n");
    write("src/d.js", "const lazy = await import('lodash');\n");
    write(
      "vitest.config.ts",
      "import { defineConfig } from 'vitest/config';\nexport default defineConfig({});\n",
    );
    write("node_modules/react/index.js", "import { shouldBeIgnored } from 'react';\n");
    write("dist/out.js", "import { alsoIgnored } from 'react';\n");
  });

  after(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const find = (map: DependencyMap, name: string) => {
    const entry = map.packages.find((pkg) => pkg.name === name);
    assert.ok(entry, `${name} is not in the map`);
    return entry;
  };

  it("maps files, symbol counts, and declared sections for a package", () => {
    const map = buildMap({ root, packages: ["react"] });
    const react = find(map, "react");
    assert.equal(map.packages.length, 1);
    assert.deepEqual(react.files.toSorted(), ["src/a.js", "src/b.ts"]);
    assert.deepEqual(react.symbols, { useState: 2, useEffect: 1 });
    assert.deepEqual(react.declared, [
      { manifest: "package.json", section: "dependencies", range: "^18.3.0" },
    ]);
    assert.match(react.fingerprint, /^[0-9a-f]{12}$/);
  });

  it("ignores node_modules and build output", () => {
    const react = find(buildMap({ root, packages: ["react"] }), "react");
    assert.ok(!react.files.includes("node_modules/react/index.js"));
    assert.ok(!react.files.includes("dist/out.js"));
  });

  it("attaches WORKAROUND markers with file and line to the right package", () => {
    const react = find(buildMap({ root, packages: ["react"] }), "react");
    assert.deepEqual(react.markers, [
      {
        package: "react",
        file: "src/b.ts",
        line: 2,
        description: "batch fix",
        upstream: "https://example.test/1",
        removeWhen: ">=18.3.1",
      },
    ]);
  });

  it("flags files that import a package opaquely (default, namespace, or dynamic)", () => {
    const lodash = find(buildMap({ root, packages: ["lodash"] }), "lodash");
    assert.deepEqual(lodash.opaqueFiles, ["src/a.js", "src/d.js"]);
    assert.deepEqual(lodash.symbols, {});
  });

  it("does not match @types packages against package.json scripts", () => {
    const types = find(buildMap({ root, packages: ["@types/node"] }), "@types/node");
    assert.deepEqual(types.scripts, []);
  });

  it("finds config files and package.json scripts for tooling packages", () => {
    const vitest = find(buildMap({ root, packages: ["vitest"] }), "vitest");
    assert.deepEqual(vitest.configFiles, ["vitest.config.ts"]);
    assert.deepEqual(vitest.scripts, ["test"]);
    assert.deepEqual(vitest.files, ["vitest.config.ts"]);
    assert.deepEqual(vitest.subpaths, ["vitest/config"]);
  });

  it("reports declared but unused packages with zero files", () => {
    const unused = find(buildMap({ root, packages: ["unused-lib"] }), "unused-lib");
    assert.deepEqual(unused.files, []);
    assert.equal(unused.fingerprint, "none");
    assert.equal(unused.declared.length, 1);
  });

  it("reports requested packages that are not direct dependencies", () => {
    const transitive = find(buildMap({ root, packages: ["left-pad"] }), "left-pad");
    assert.deepEqual(transitive.declared, []);
    assert.deepEqual(transitive.files, []);
  });

  it("does not report undeclared imports when no filter is given", () => {
    const names = buildMap({ root }).packages.map((pkg) => pkg.name);
    for (const name of ["react", "lodash", "vitest", "unused-lib"]) {
      assert.ok(names.includes(name), `${name} is missing from ${names.join(", ")}`);
    }
    assert.ok(!names.includes("not-declared"));
    assert.ok(!names.includes("fs"));
  });

  it("formats compact text and truncates long file lists (see also formatText below)", () => {
    const map = buildMap({ root, packages: ["react"] });
    const text = formatText(map, { maxFiles: 1 });
    for (const part of [
      "react",
      "^18.3.0",
      "useState (2 files)",
      "(+1 more)",
      "WORKAROUND(react)",
      "remove-when: >=18.3.1",
    ]) {
      assert.ok(text.includes(part), `Expected "${part}" in:\n${text}`);
    }
  });
});

describe("buildMap markers in files that use # comments", () => {
  let root: string;

  before(() => {
    root = mkdtempSync(join(tmpdir(), "depmap-hash-"));
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ devDependencies: { lefthook: "^1.0.0" } }),
    );
    const markers = {
      "scripts/setup.sh": "# WORKAROUND(lefthook): shell | remove-when: >=2.0.0\n",
      "lefthook.yml": "# WORKAROUND(lefthook): yaml\n",
      ".github/workflows/ci.yaml": "# WORKAROUND(lefthook): workflow\n",
      "config.toml": "# WORKAROUND(lefthook): toml\n",
      "tools/check.py": "# WORKAROUND(lefthook): python\n",
      Dockerfile: "# WORKAROUND(lefthook): docker\n",
      "docker/Dockerfile.dev": "# WORKAROUND(lefthook): docker variant\n",
      "docker/api.Dockerfile": "# WORKAROUND(lefthook): named Dockerfile\n",
      "notes/Dockerfile-guide.md": "# WORKAROUND(lefthook): not a Dockerfile\n",
      ".npmrc": "# WORKAROUND(lefthook): npmrc\n",
    };
    for (const [file, text] of Object.entries(markers)) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), text);
    }
  });

  after(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("finds markers in shell, YAML, TOML, Python, Dockerfile, and .npmrc files, including Dockerfile variants", () => {
    const [lefthook] = buildMap({ root, packages: ["lefthook"] }).packages;
    assert.deepEqual(lefthook?.markers.map(({ file }) => file).toSorted(), [
      ".github/workflows/ci.yaml",
      ".npmrc",
      "Dockerfile",
      "config.toml",
      "docker/Dockerfile.dev",
      "docker/api.Dockerfile",
      "lefthook.yml",
      "scripts/setup.sh",
      "tools/check.py",
    ]);
    assert.equal(
      lefthook?.markers.find(({ file }) => file === "scripts/setup.sh")?.removeWhen,
      ">=2.0.0",
    );
  });
});

describe("buildMap and symlinks", () => {
  let parent: string;

  before(() => {
    parent = mkdtempSync(join(tmpdir(), "depmap-links-"));
    // A file outside the project that a symlink inside it points at.
    writeFileSync(
      join(parent, "outside.js"),
      "// WORKAROUND(react): outside the project\nimport { leaked } from 'react';\n",
    );
  });

  after(() => {
    rmSync(parent, { recursive: true, force: true });
  });

  const project = (name: string, { git }: { git: boolean }) => {
    const root = join(parent, name);
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ dependencies: { react: "^18.3.0" } }),
    );
    writeFileSync(join(root, "src/inside.js"), "import { useState } from 'react';\n");
    symlinkSync(join(parent, "outside.js"), join(root, "src/link.js"));
    symlinkSync(join(root, "src/inside.js"), join(root, "src/inside-link.js"));
    if (git) {
      execFileSync("git", ["init", "--quiet"], { cwd: root });
      execFileSync("git", ["add", "--all"], { cwd: root });
    }
    return root;
  };

  for (const git of [true, false]) {
    it(`does not read files through symlinks (${git ? "git" : "walk"} mode)`, () => {
      const map = buildMap({
        root: project(git ? "with-git" : "without-git", { git }),
        packages: ["react"],
      });
      const [react] = map.packages;

      assert.equal(map.mode, git ? "git" : "walk");
      assert.deepEqual(react?.files, ["src/inside.js"]);
      assert.deepEqual(react?.markers, []);
      assert.deepEqual(react?.symbols, { useState: 1 });
    });
  }
});

describe("buildMap errors", () => {
  it("throws a clear error when the root directory does not exist", () => {
    assert.throws(
      () => buildMap({ root: join(tmpdir(), "depmap-definitely-missing-dir") }),
      /does not exist/,
    );
  });
});

describe("formatText", () => {
  const packageEntry = (overrides: Partial<PackageEntry>): PackageEntry => ({
    name: "x",
    declared: [],
    files: [],
    symbols: {},
    opaqueFiles: [],
    subpaths: [],
    configFiles: [],
    namedFiles: [],
    configImports: [],
    unfollowedImports: [],
    unnamedFiles: [],
    reexportFiles: [],
    typeFiles: [],
    scripts: [],
    bins: null,
    commandNames: [],
    runFiles: [],
    fingerprint: "none",
    markers: [],
    ...overrides,
  });
  const wrap = (entry: PackageEntry): DependencyMap => ({
    root: "/r",
    mode: "git",
    files: ["package.json"],
    missingFiles: [],
    filesScanned: 1,
    skippedFiles: [],
    skippedFolders: [],
    packages: [entry],
    otherMarkers: [],
  });

  it("collapses identical declarations across many manifests", () => {
    const declared = Array.from({ length: 12 }, (_, index) => ({
      manifest: index === 0 ? "package.json" : `templates/t${index}/package.json`,
      section: "devDependencies",
      range: "^1.0.0",
    }));
    const text = formatText(wrap(packageEntry({ declared })));
    assert.ok(text.includes("devDependencies ^1.0.0 (12 manifests)"));
    assert.ok(!text.includes("templates/t5"));
  });

  it("does not repeat the file list when every import is opaque", () => {
    const files = ["a.js", "b.js"];
    const text = formatText(wrap(packageEntry({ files, opaqueFiles: files, fingerprint: "abc" })));
    assert.ok(text.includes("all imports are opaque"));
    assert.equal(text.match(/a\.js/g)?.length, 1);
  });
});

// ---------------------------------------------------------------------------
// Tests added in this repository. Everything above came from Calavera.
// ---------------------------------------------------------------------------

const scriptPath = fileURLToPath(new URL("../src/core/dependency-map.ts", import.meta.url));

/** Writes the files to a new folder, runs the callback with it, and removes the folder. */
function withProject(files: Record<string, string>, run: (root: string) => void) {
  const root = mkdtempSync(join(tmpdir(), "depmap-new-"));
  try {
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), text);
    }
    run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const reactManifest = JSON.stringify({ dependencies: { react: "^18.3.0" } });

/** Files of a one-file project that import react, according to the map. */
function reactFiles(file: string, text: string) {
  let files: string[] = [];
  withProject({ "package.json": reactManifest, [file]: text }, (root) => {
    files = buildMap({ root, packages: ["react"] }).packages[0].files;
  });
  return files;
}

/** Every marker in a one-file project, as "package@line". */
function markersIn(file: string, text: string) {
  let markers: string[] = [];
  withProject({ [file]: text }, (root) => {
    markers = buildMap({ root }).otherMarkers.map(({ package: name, line }) => `${name}@${line}`);
  });
  return markers;
}

function runScript(...args: string[]) {
  return spawnSync(process.execPath, [scriptPath, ...args], { encoding: "utf8" });
}

describe("import text that is not code", () => {
  for (const [name, source] of [
    ["a double-quoted string", `const s = "import { useState } from 'react'";`],
    ["a single-quoted string", `const s = 'import { useState } from "react"';`],
    ["a string with escaped quotes", String.raw`const s = "import { useState } from \"react\"";`],
    ["a string with a line continuation", `const s = "a \\\r\n import x from 'react'";`],
    ["a template literal", 'const t = `import x from "react"`;'],
    ["a template literal with a substitution", 'const t = `${a} import x from "react" ${b}`;'],
    ["a template literal with escapes", 'const t = `\\` import "react" \\${ require("react")`;'],
    ["a regular expression", `const r = /import x from "react"/;`],
    ["a regular expression after return", `function f() { return /require("react")/; }`],
    ["a regular expression after if (...)", `if (a) /require("react")/.test(b);`],
    ["a regular expression after a block", `if (a) { b(); }\n/require("react")/.test(c);`],
    ["JSX text", `const e = <p>import x from "react"</p>;`],
    ["JSX text before a closing tag with a space", `const e = <p>require("react")</ p>;`],
    ["JSX text in a fragment", `const e = <>import x from "react"</>;`],
    ["a JSX attribute", `const e = <p title='import "react"' />;`],
    ["JSX text after a generic", `<A<string> b={() => 1}>require("react")</A>;`],
    ["JSX text after an arrow type", `<A<() => void>>require("react")</A>;`],
    ["JSX text after an attribute with a >", `<a b='>' c=">">require("react")</a>;`],
    ["JSX text after an element attribute", `<a b=<i>c</i>>require("react")</a>;`],
    ["JSX text after a comment in the tag", `<a /* > */ b>require("react")</a>;`],
    ["JSX text after nested elements", `<a><b>c</b><i />{d}require("react")</a>;`],
    ["JSX text in nested braces", `<a b={{ c: 1 }}>{[<b>require("react")</b>]}</a>;`],
    ["a regular expression after if and a comment", `if /* a */ (b) /require("react")/.test(c);`],
    ["a regular expression after for (...)", `for (;;) /require("react")/.test(b);`],
    ["a regular expression after an operator", `a !== /require("react")/;`],
    ["a dynamic argument of require", `require("react" + a);`],
    ["a hashbang line", `#!/usr/bin/env node import "react"\nfoo();`],
    ["a property named import", `loader.import("react"); loader.require("react");`],
    ["a private method named require", `class A { b() { this?.require("react"); } }`],
    ["a dynamic specifier", 'import(`react/${name}`); import("react" + name); require(name);'],
  ]) {
    it(`does not count ${name}`, () => {
      assert.deepEqual(reactFiles("src/a.jsx", source), []);
    });
  }
});

describe("imports that surrounding syntax must not hide", () => {
  for (const [name, source] of [
    ["a regular expression with escaped slashes", `const u = /\\/\\//; import a from "react";`],
    ["a regular expression with a slash in a class", `const u = /[/'"]/; import a from "react";`],
    [
      "a regular expression with an escaped bracket",
      `const u = /[\\]'/]/g; import a from "react";`,
    ],
    ["a regular expression with a backtick", 'const u = /`/;\nimport a from "react";'],
    ["a regular expression with a comment opener", `const u = /a/*2; import a from "react"; // */`],
    ["a division", `const u = a / b; import a from "react"; c / d;`],
    ["a division after a parenthesis", `const u = (a) / 2; require("react"); 4 / 2;`],
    ["a division after an index", `const u = a[0] / 2; require("react"); 4 / 2;`],
    ["a division after an object", `const u = { a } / 2; require("react"); 4 / 2;`],
    ["a division after a postfix operator", `i++ / 2; require("react"); 4 / 2;`],
    ["a division after a non-null assertion", `const u = a! / 2; require("react"); 4 / 2;`],
    ["a division after a keyword property", `a.return / 2; require("react"); 4 / 2;`],
    ["a division after a method named if", `a.if(b) / 2; require("react"); 4 / 2;`],
    ["a division after a template literal", '`a` / 2; require("react"); 4 / 2;'],
    ["a negated regular expression", `const u = !/'/.test(a); require("react");`],
    ["a template literal substitution", 'const u = `a ${require("react").version} b`;'],
    ["nested template literals", 'const u = `${a ? `${{ b: "}" }.b}` : "`"}`; require("react");'],
    ["a string that ends in a backslash", `const u = "\\\\"; import a from "react";`],
    ["an apostrophe in JSX text", `const e = <p>Don't</p>; require("react");`],
    ["a backtick in JSX text", 'const e = <p>`</p>; require("react");'],
    ["a comment opener in JSX text", `const e = <p>https://x.test /* </p>; require("react");`],
    ["a less-than sign in JSX text", `const e = <p>a < b '</p>; require("react");`],
    ["a JSX expression", `const e = <p>it's <b a={{ c: 1 }}>{require("react").version}</b></p>;`],
    ["a JSX expression after a sibling", `const e = <p><i a={b} /><br />'{require("react")}</p>;`],
    ["a JSX attribute that ends in a backslash", `const e = <p a="\\" />; require("react");`],
    ["a JSX tag with a comment", `const e = <p // it's\n a='b' /* " */ />; require("react");`],
    ["a JSX element as an attribute value", `const e = <p a=<i>'</i>>'</p>; require("react");`],
    ["a JSX element with a member name", `const e = <a.b>'</a.b>; require("react");`],
    ["JSX after return", `function f() { return <p>'</p>; } require("react");`],
    ["JSX after a condition", `const e = a && <p>'</p>; require("react");`],
    ["JSX after a comparison", `const e = a < b; const f = <p>'</p>; require("react");`],
    ["a generic JSX element", `const e = <A<string> b={() => 1}>'</A>; require("react");`],
    ["a generic arrow function", `const f = <T,>(a: T) => a; require("react");`],
    ["a generic function type", `type F = { <T>(a: T): T }; require("react");`],
    [
      "a constrained type parameter",
      `const f = <T extends () => void>(a: T) => a; require("react");`,
    ],
    ["a type assertion", `const f = <string>a; const g = <RegExp>/'/; require("react");`],
    ["a stray less-than sign", `x = <a; require("react");`],
    ["a left shift", `var a = 1<<e || require("react") > b;`],
    [
      "a type parameter named like an element",
      `f = <Row,>(a: Row) => a; require("react"); <Row></Row>`,
    ],
    ["a const type parameter", `f = <const T,>(a: T) => a; require("react"); // </T>`],
    ["a type parameter with a base", `f = <T extends a>(b: T) => b; require("react"); // </T>`],
    [
      "an element that never closes",
      `const f = <T>(a: T) => a; require("react"); "<T></T><T>"; "</T "`,
    ],
    [
      "a block in a case clause",
      `switch (a) { case 1: { b(); } /['"]/.test(c); require("react"); }`,
    ],
    ["a division after a private name", `this.#default / 2 + require("react") / 2;`],
    ["an asserted specifier", `import("react" as string);`],
    ["a trailing comma", `require("react",);`],
    ["a specifier with a query", `import a from "react?raw";`],
    ["a specifier with a node_modules path", `import a from "../node_modules/react/a.js";`],
    ["an unmatched quote", `x = '; require("react");`],
    ["an unmatched backtick", 'x = `; require("react");'],
    ["a spread", `module.exports = [...require("react")];`],
    ["a comment inside the import", `import/* a */b/* c */from/* d */"react";`],
    ["a bundler comment", `import(/* webpackChunkName: "a" */ "react");`],
    ["import attributes", `import a from "react" with { type: "json" };`],
    ["import options", `import("react", { with: { type: "json" } });`],
    ["a template literal specifier", "import(`react`);"],
    ["a line separator", `// a\u2028import a from "react";`],
  ]) {
    it(`finds an import next to ${name}`, () => {
      assert.deepEqual(reactFiles("src/a.tsx", source), ["src/a.tsx"]);
    });
  }
});

describe("a / starts a regular expression", () => {
  const words =
    "await case default delete do else in instanceof new of return throw typeof void yield";
  for (const word of words.split(" ")) {
    it(`after ${word}`, () => {
      assert.deepEqual(reactFiles("a.js", `a ${word} /require("react")/;`), []);
    });
  }

  for (const before of ["a;", "{", "{}", "if (a)", "() =>", "else", "do", "case a:", "default:"]) {
    it(`after a block that follows ${before}`, () => {
      assert.deepEqual(reactFiles("a.js", `${before} { b } /require("react")/;`), []);
    });
  }

  const jumps = ["break", "continue", "break a", "continue a", "break /* b\n */", "debugger"];
  for (const jump of jumps) {
    it(`on the line after ${JSON.stringify(jump)}`, () => {
      const source = `a:\nfor (;;) { ${jump}\n/require("react")/.test(b); }`;
      assert.deepEqual(reactFiles("a.js", source), []);
    });

    it(`after a block that follows ${JSON.stringify(jump)}`, () => {
      const source = `a: for (;;) { ${jump}\n{ b }\n/require("react")/.test(b); }`;
      assert.deepEqual(reactFiles("a.js", source), []);
    });
  }

  it("but not after a value on the line after break", () => {
    for (const newline of ["\n", "\r", "\r\n", "\u2028", "\u2029"]) {
      for (const space of [newline, `/*${newline}*/`]) {
        const source = `for (;;) { break ${space} a / require("react") / b; }`;
        assert.deepEqual(reactFiles("a.js", source), ["a.js"], JSON.stringify(source));
      }
    }
  });

  it("after a ! that starts a line or belongs to an operator", () => {
    for (const source of [
      `a\n!/require("react")/.test(b);`,
      `a !== /require("react")/;`,
      `a != /require("react")/;`,
    ]) {
      assert.deepEqual(reactFiles("a.js", source), [], source);
    }
  });

  it("but not after a property named break", () => {
    assert.deepEqual(reactFiles("a.js", `a.break / require("react") / b;`), ["a.js"]);
  });
});

describe("files that cannot hold JSX", () => {
  const source = `const b = <button>get();\nconst r = require("react");\nconst c = "</button>";`;
  for (const file of ["a.ts", "a.mts", "a.cts"]) {
    it(`reads <button> as a type assertion in ${file}`, () => {
      assert.deepEqual(reactFiles(file, source), [file]);
    });
  }

  it("reads it as a type assertion in a script block without JSX", () => {
    assert.deepEqual(reactFiles("a.vue", `<script lang="ts">${source}</script>`), ["a.vue"]);
    for (const lang of [`lang="tsx"`, `lang='jsx'`, `lang=tsx`, `lang = "jsx"`]) {
      const jsx = `<script ${lang}>const b = <p>'{require("react")}</p>;</script>`;
      assert.deepEqual(reactFiles("a.vue", jsx), ["a.vue"], lang);
      const text = `<script ${lang}>const b = <p>require("react")</p>;</script>`;
      assert.deepEqual(reactFiles("a.vue", text), [], lang);
    }
  });

  it("ignores the lang attribute of other tags", () => {
    const text = `<script lang="ts">${source} // ${mark("c")}\n</script><Code lang="tsx" />`;
    assert.deepEqual(reactFiles("a.vue", text), ["a.vue"]);
    assert.deepEqual(markersIn("a.vue", text), ["c@3"]);
    const astro = `---\n${source}\n---\n<Code lang="tsx" />`;
    assert.deepEqual(reactFiles("a.astro", astro), ["a.astro"]);
  });
});

describe("escapes in a specifier", () => {
  for (const specifier of [
    String.raw`re\u0061ct`,
    String.raw`re\u{61}ct`,
    String.raw`re\u{000061}ct`,
    String.raw`re\x61ct`,
    String.raw`re\141ct`,
    String.raw`re\act`,
    "re\\\nact",
    "re\\\r\nact",
    "re\\\ract",
    "re\\\u2028act",
    "re\\\u2029act",
  ]) {
    it(`are decoded in ${JSON.stringify(specifier)}`, () => {
      for (const source of [
        `import "${specifier}";`,
        `import a from '${specifier}';`,
        `require("${specifier}");`,
        `import(\`${specifier}\`);`,
      ]) {
        assert.deepEqual(reactFiles("a.js", source), ["a.js"], source);
      }
    });
  }

  it("become the characters they stand for", () => {
    const source = String.raw`import "\b\f\n\r\t\v\0\\\"\u{1F600}\u{10FFFF}\u{110000}";`;
    const [{ specifier }] = parseModuleReferences(source);
    assert.equal(specifier, '\b\f\n\r\t\v\0\\"\u{1F600}\u{10FFFF}u{110000}');
  });

  it("do not turn the text of a string into an import", () => {
    const source = String.raw`const a = "\x22; import \x22react\x22;";`;
    assert.deepEqual(reactFiles("a.js", source), []);
  });
});

describe("URLs that contain node_modules", () => {
  it("name no package when they are remote", () => {
    for (const url of [
      "https://a.test/node_modules/react/index.js",
      "HTTP://a.test/node_modules/react",
      "https:a.test/node_modules/react/index.js",
      "http:/a.test/node_modules/react",
      "ftp:a.test/node_modules/react",
      "wss:a.test/node_modules/react",
      "a+b://a.test/node_modules/react",
      "//a.test/node_modules/react",
      `data:text/css,@import "/node_modules/react"`,
      "blob:https://a.test/node_modules/react/index.js",
      "blob:null/node_modules/react",
    ]) {
      assert.equal(toPackageName(url), null, url);
    }
  });

  it("name a package when they are paths", () => {
    for (const path of [
      "file:///a/node_modules/react/index.js",
      "/node_modules/react",
      "../node_modules/react/index.js",
      "C:/a/node_modules/react",
      "url:../node_modules/react/a.png",
      "pkg:react",
    ]) {
      assert.equal(toPackageName(path), "react", path);
    }
  });
});

describe("parseModuleReferences symbols", () => {
  for (const [source, symbols] of [
    [`import type from "a";`, ["default"]],
    [`import type, { b } from "a";`, ["b", "default"]],
    [`import type b from "a";`, ["default"]],
    [`import from from "a";`, ["default"]],
    [`import { from } from "a";`, ["from"]],
    [`import { type } from "a";`, ["type"]],
    [`import { type as b } from "a";`, ["type"]],
    [`import { type b as c } from "a";`, ["b"]],
    [`import { default as b } from "a";`, ["default"]],
    [`import { "b-c" as d } from "a";`, ["b-c"]],
    [`import defer * as b from "a";`, ["*"]],
    [`import source b from "a";`, ["default"]],
    [`import b, * as c from "a";`, ["*"]],
    [`import typeof b from "a";`, ["default"]],
    [`import {} from "a";`, []],
    [`const { b = 1, c: { d }, "e-f": g } = require("a");`, ["b", "c", "e-f"]],
    [`let { b = [c, d], e = f(g, h) } = require("a");`, ["b", "e"]],
    [`var { b } = require("a");`, ["b"]],
    [`const { b, ...rest } = require("a");`, ["b", "(require)"]],
    [`const { [b]: c } = require("a");`, ["(require)"]],
    [`const {} = require("a");`, ["(require)"]],
    [`import b = require("a");`, ["(require)"]],
    [`x = { b } = require("a");`, ["(require)"]],
  ] as const) {
    it(`reads ${JSON.stringify(symbols)} from ${source}`, () => {
      assert.deepEqual(parseModuleReferences(source), [{ specifier: "a", symbols }]);
    });
  }

  it("reads a type that a module exports again", () => {
    assert.deepEqual(parseModuleReferences(`export type { b } from "a";`), [
      { specifier: "a", symbols: ["b"], isTypeExported: true },
    ]);
  });

  it("does not say that an empty list exports something", () => {
    assert.deepEqual(parseModuleReferences(`export {} from "a";`), [
      { specifier: "a", symbols: [] },
    ]);
  });

  it("does not join a local export to the import after it", () => {
    assert.deepEqual(parseModuleReferences(`export { a }\nimport b from "c";`), [
      { specifier: "c", symbols: ["default"] },
    ]);
  });

  it("ignores import.meta and exports without a specifier", () => {
    const source = `import.meta.url; export const a = "b"; export { c }; export default "d";`;
    assert.deepEqual(parseModuleReferences(source), []);
  });

  it("counts a symbol that shares its name with an Object.prototype member", () => {
    withProject(
      { "package.json": reactManifest, "a.js": `import { toString } from "react";` },
      (root) => {
        assert.deepEqual(buildMap({ root }).packages[0].symbols, { toString: 1 });
      },
    );
  });
});

it("reports every import when a module takes too long to read", () => {
  const source = `import { a } from "b";\n${"{".repeat(8192)}${"}=c".repeat(8192)}`;
  assert.deepEqual(parseModuleReferences(source), [
    { specifier: "b", symbols: ["a"], isExported: true },
  ]);
});

// Stryker runs an instrumented copy that is too slow for a time limit.
describe.skipIf(process.env.STRYKER_MUTATOR_WORKER)("garbage input", () => {
  // Each of these took time that grows with the square of the length, so minutes for 1 MiB.
  // At 64 KiB that is still several seconds, against a few milliseconds.
  for (const unit of [
    '"\\',
    "/[",
    "\\`",
    "import {",
    "}=require('a');",
    "<a>",
    "/[\\\n",
    "\\'\\\n",
    "/*",
    "import'';",
    "WORKAROUND(",
  ]) {
    it(`reads a long line of ${unit} in seconds`, () => {
      const source = unit.repeat((64 * 1024) / unit.length);
      const start = performance.now();
      parseModuleReferences(stripComments(source));
      parseStyleReferences(source);
      extractScriptBlocks(source, ".vue");
      for (const file of ["a.js", "a.css", "a.vue", "a.sh"]) markersIn(file, source);
      assert.ok(performance.now() - start < 3000);
    }, 60_000);
  }

  for (const [name, source] of [
    ["blank lines in a doc comment", `/**${"\n".repeat(16_384)}x*/`],
    ["spaces in a marker", `// ${"WORKAROUND(a): b"}${" ".repeat(65_536)}c`],
    ["nested destructuring", `${"const{".repeat(8192)}${"}=require('a')".repeat(8192)}`],
    ["nested lists", `export default ${"{a:".repeat(8192)}b${"}".repeat(8192)}`],
    ["nested assignments", "{a=[".repeat(16_384)],
    ["nested declarations", "const[a=".repeat(8192)],
    ["long patterns", `export const {${"a,".repeat(16_384)}} = {${"b,".repeat(16_384)}}`],
    ["unclosed style blocks", "<style ".repeat(8192)],
  ]) {
    it(`reads ${name} in seconds`, () => {
      const start = performance.now();
      parseModuleReferences(source);
      markersIn("a.js", source);
      markersIn("a.vue", source);
      assert.ok(performance.now() - start < 3000);
    }, 60_000);
  }

  it("reads a file with very many markers and imports", () => {
    const count = 150_000;
    const source = `import"";`.repeat(count);
    assert.equal(parseModuleReferences(source).length, count);
    assert.deepEqual(reactFiles("a.js", `${source.slice(0, 1_000_000 - 1)};import "react"`), [
      "a.js",
    ]);
  }, 60_000);

  it("still finds an import after many lines with an unmatched quote", () => {
    const quotes = "'\n".repeat(200);
    assert.deepEqual(reactFiles("a.js", `${quotes}import a from "react";`), ["a.js"]);
    assert.deepEqual(reactFiles("a.css", `${quotes}@import "react";`), ["a.css"]);
  });
});

describe("parseStyleReferences and text that is not a rule", () => {
  const specifiers = (source: string, lineComments?: boolean) =>
    parseStyleReferences(source, lineComments).map(({ specifier }) => specifier);

  it("ignores rules inside comments and strings", () => {
    assert.deepEqual(
      specifiers(`/* @import "a"; */ // @import "b";\n.c { content: '@import "d"'; }`),
      [],
    );
  });

  it("does not start a comment inside url()", () => {
    assert.deepEqual(specifiers(`@import url(https://x.test/a.css); @import "b";`), [
      "https://x.test/a.css",
      "b",
    ]);
  });

  it("does not treat // as a comment in plain CSS", () => {
    assert.deepEqual(specifiers(`a { --b: //; } @import "c";`, false), ["c"]);
    assert.deepEqual(reactFiles("a.css", `a { --b: //; } @plugin "react";`), ["a.css"]);
    assert.deepEqual(reactFiles("a.scss", `// @use "react";`), []);
  });

  it("reads import lists and Less import options", () => {
    assert.deepEqual(specifiers(`@import "a", url("b"), 'c'; @import (reference) "d";`), [
      "a",
      "b",
      "c",
      "d",
    ]);
  });

  it("reads the ways Sass names a package", () => {
    for (const specifier of [
      "../node_modules/react/scss/a",
      "node_modules/react/a",
      "pkg:react",
      "~react/a",
    ]) {
      assert.deepEqual(reactFiles("a.scss", `@use "${specifier}";`), ["a.scss"], specifier);
    }
  });

  it("ends an unclosed comment at the end of its line", () => {
    // Indented Sass ends a comment by indentation.
    assert.deepEqual(reactFiles("a.sass", `/* heading\n@use "react"`), ["a.sass"]);
  });

  it("does not start a string at an escaped quote", () => {
    assert.deepEqual(specifiers(`.it\\'s {} @import 'a';`), ["a"]);
  });

  it("continues after an unmatched quote", () => {
    assert.deepEqual(specifiers(`a { b: '; }\n@import "c";`), ["c"]);
  });
});

describe("extractScriptBlocks and markup", () => {
  // Reading a script that is commented out costs a look at the file. Taking text such as an
  // attribute for the start of a comment would hide every import after it.
  it("reads a script block after text that looks like a comment or a tag", () => {
    for (const text of [
      `<input placeholder="<!-- note">`,
      `<a accept="image/{/*}" />`,
      `{{ '<style>' }}`,
      `{{ '<script>' }}`,
      "{@html `<style>${css}</style>`}",
      `<!-- <script>a</script> -->`,
    ]) {
      const blocks = extractScriptBlocks(`${text}<script>b</script>`, ".vue");
      assert.equal(blocks.at(-1), "b", text);
    }
  });

  it("reads past a > inside a quoted attribute", () => {
    const source = `<script lang="ts" generics="T extends Record<string, unknown>">a</script>`;
    assert.deepEqual(extractScriptBlocks(source, ".svelte"), ["a"]);
  });

  it("does not open a block at a self-closing or a longer tag name", () => {
    const source = `<script src="./a.js" /><script-a>b</script-a><script>c</script>`;
    assert.deepEqual(extractScriptBlocks(source, ".vue"), ["c"]);
  });

  it("reads Astro frontmatter with spaces after the fence", () => {
    assert.deepEqual(extractScriptBlocks("--- \r\na\n---\n<script>b</script>", ".astro"), [
      "a",
      "b",
    ]);
  });

  it("reads an unclosed script block to the end of the file", () => {
    assert.deepEqual(extractScriptBlocks("<script>a", ".vue"), ["a"]);
  });
});

// The marker text is built here, so no comment in this file holds a marker.
const mark = (name: string) => `WORKAROUND(${name}): x`;

describe("markers are read from comments only", () => {
  for (const [file, source, expected] of [
    ["a.js", `const a = "${mark("s")}"; // ${mark("c")}`, ["c@1"]],
    ["a.js", `const a = \`\n// ${mark("s")}\n\`;\n/* a\n ${mark("c")} */`, ["c@5"]],
    ["a.js", `const a = /${mark("s")}/;\r\n// ${mark("c")}`, ["c@2"]],
    ["a.js", `/* ${mark("c")} */ f("${mark("s")}"); /* ${mark("d")} */`, ["c@1", "d@1"]],
    ["a.js", `// eslint-disable-next-line a -- ${mark("c")}`, ["c@1"]],
    ["a.jsx", `const a = <p>\n// ${mark("s")}\n{/* ${mark("c")} */}</p>;`, ["c@3"]],
    ["a.css", `a { content: "${mark("s")}"; } /* ${mark("c")} */`, ["c@1"]],
    ["a.css", `// ${mark("s")}`, []],
    ["a.scss", `a { content: "// ${mark("s")}"; } // ${mark("c")}`, ["c@1"]],
    ["a.html", `<p>${mark("s")}</p>\n<!-- ${mark("c")} -->`, ["c@2"]],
    ["a.html", `<script>f("${mark("s")}"); // ${mark("c")}\n</script>`, ["c@1"]],
    ["a.html", `<style>\n/* ${mark("c")} */</style>{/* ${mark("s")} */}`, ["c@2"]],
    ["a.html", `<!-- ${mark("c")} <script> -->`, ["c@1"]],
    ["a.vue", `<!--\n${mark("c")}`, ["c@2"]],
    ["a.vue", `<template lang="pug">\n//- ${mark("c")}\n</template>`, ["c@2"]],
    ["a.vue", `<a href="https://a.test/${mark("s")}">`, []],
    ["a.astro", `{a.map((b) => {\n  // ${mark("c")}\n})}`, ["c@2"]],
    ["a.svelte", `<a on:click={() => { b(); /* ${mark("c")} */ }} />`, ["c@1"]],
    ["a.js", `/** @deprecated ${mark("c")} */`, ["c@1"]],
    ["a.js", `/**\n * - TODO: ${mark("c")}\n */`, ["c@2"]],
    ["a.sass", `/* ${mark("c")}\na`, ["c@1"]],
    ["a.vue", `<style lang="scss">// ${mark("c")}\n</style><p>${mark("s")}</p>`, ["c@1"]],
    ["a.vue", `<style>a { b: "// ${mark("s")}" }</style>\n<!-- ${mark("c")} -->`, ["c@2"]],
    ["a.astro", `---\n// ${mark("c")}\n---\n<p>{/* ${mark("d")} */}</p>`, ["c@2", "d@4"]],
    ["a.svelte", `<p>{ /* ${mark("c")} */ a}</p>`, ["c@1"]],
    ["a.sh", `echo "# ${mark("s")}" # ${mark("c")}`, ["c@1"]],
    ["a.sh", `echo a#${mark("s")} \\# ${mark("s")};# ${mark("c")}`, ["c@1"]],
    ["a.yml", `run: |\n  # ${mark("c")}\n  echo '# ${mark("s")}'`, ["c@2"]],
    ["a.yml", `a: 'b\n# ${mark("c")}\nd: 'e'`, ["c@2"]],
    ["a.yml", `a: 'b # ${mark("s")}' # ${mark("c")}`, ["c@1"]],
    ["a.sh", `echo \\" # ${mark("c")} "`, ["c@1"]],
    ["a.yml", `name: Don't # ${mark("c")}, can't`, ["c@1"]],
    ["a.toml", `a = "\\"# ${mark("s")}"# ${mark("c")}`, ["c@1"]],
    ["a.toml", `a = '''\n# ${mark("s")}\n'''\n# ${mark("c")}`, ["c@4"]],
    ["a.py", `"""\n# ${mark("s")}\n"""\na = 1# ${mark("c")}`, ["c@4"]],
    ["a.py", `a = 'it\\'s # ${mark("s")}' # ${mark("c")}`, ["c@1"]],
    ["a.rb", `a = "#{b} # ${mark("s")}" # ${mark("c")}`, ["c@1"]],
    ["a.toml", `a = 'C:\\' # ${mark("c")}, don't`, ["c@1"]],
    ["a.yml", `a: 'C:\\' # ${mark("c")}, don't`, ["c@1"]],
    ["a.sh", `tr '\\' a # ${mark("c")}, don't`, ["c@1"]],
    [".npmrc", `  ; ${mark("c")}\na=b ; ${mark("d")}\na=b;${mark("s")}`, ["c@1", "d@2"]],
    ["Dockerfile", `RUN echo "# ${mark("s")}"\n# ${mark("c")}`, ["c@2"]],
  ] as const) {
    it(`lists ${expected.join(" and ")} from ${file}: ${JSON.stringify(source)}`, () => {
      assert.deepEqual(markersIn(file, source), expected);
    });
  }

  it("keeps the description free of code after the comment", () => {
    withProject({ "a.js": `/* ${mark("a")} */ f(); /* b */` }, (root) => {
      assert.equal(buildMap({ root }).otherMarkers[0].description, "x");
    });
  });

  it("does not list this repository's map or its tests", () => {
    const own = ["src/core/dependency-map.ts", "tests/dependency-map.test.ts"];
    const root = fileURLToPath(new URL("..", import.meta.url));
    const { otherMarkers } = buildMap({ root });
    assert.deepEqual(
      otherMarkers.filter(({ file }) => own.includes(file)),
      [],
    );

    // A marker at the end of each file is found, so the files were read, and to the end.
    const files = own.map((file) => {
      return [file, `${readFileSync(join(root, file), "utf8")}// ${mark("end")}`];
    });
    withProject(Object.fromEntries(files), (copy) => {
      const found = buildMap({ root: copy }).otherMarkers.map((marker) => [
        marker.file,
        marker.package,
      ]);
      assert.deepEqual(
        found,
        own.map((file) => [file, "end"]),
      );
    });
  });
});

describe("the line of a marker", () => {
  for (const [name, newline] of [
    ["LF", "\n"],
    ["CRLF", "\r\n"],
    ["CR", "\r"],
    ["U+2028", "\u2028"],
    ["U+2029", "\u2029"],
  ]) {
    it(`counts ${name} as one line ending`, () => {
      const lines = [
        "a;",
        `// ${mark("b")}`,
        `/* ${mark("c")}`,
        `${mark("d")} */`,
        `// ${mark("e")}`,
      ];
      const text = lines.join(newline);
      assert.deepEqual(markersIn("a.js", text), ["b@2", "c@3", "d@4", "e@5"]);
    });
  }
});

describe("the files and folders that are read", () => {
  const code = ".js .mjs .cjs .jsx .ts .mts .cts .tsx".split(" ");
  const styles = ".css .scss .sass .less .pcss".split(" ");
  const hash = ".sh .bash .zsh .yml .yaml .toml .py .rb".split(" ");

  it("have these extensions", () => {
    const files = Object.fromEntries([
      ["package.json", reactManifest],
      ...code.map((extension) => [`a${extension}`, `import "react"; /* ${mark("c")} */`]),
      ...styles.map((extension) => [`a${extension}`, `@import "react"; /* ${mark("c")} */`]),
      ...hash.map((extension) => [`a${extension}`, `# ${mark("c")}`]),
      ["a.txt", `import "react"; /* ${mark("c")} */`],
    ]);
    withProject(files, (root) => {
      const { packages, otherMarkers } = buildMap({ root });
      const names = (extensions: string[]) => extensions.map((extension) => `a${extension}`).sort();
      assert.deepEqual(packages[0].files, names([...code, ...styles]));
      assert.deepEqual(
        otherMarkers.map(({ file }) => file),
        names([...code, ...styles, ...hash]),
      );
    });
  });

  it("are not in these folders", () => {
    const folders =
      ".cache .next .nuxt .output .svelte-kit .turbo .vite build coverage dist out target vendor";
    const files = [...folders.split(" "), ".git", "node_modules"].map((name) => [
      `${name}/a.js`,
      "",
    ]);
    withProject(Object.fromEntries(files), (root) => {
      const { filesScanned, skippedFolders } = buildMap({ root });
      assert.equal(filesScanned, 0);
      assert.deepEqual(skippedFolders, folders.split(" "));
    });
  });
});

describe("git mode and walk mode", () => {
  const files = {
    "package.json": reactManifest,
    "src/a.js": `import "react";`,
    "src/build.js": `import "react";`,
    "src/z/a.js": `import "react";`,
    "b.js": `import "react";`,
    "build/c.js": `import "react";`,
    "packages/d/vendor/e.js": `import "react";`,
    "node_modules/f/g.js": `import "react";`,
  };

  it("scan the same files and report the same skipped folders", () => {
    withProject(files, (root) => {
      mkdirSync(join(root, "nested"));
      writeFileSync(join(root, "nested/h.js"), `import "react";`);
      execFileSync("git", ["init", "--quiet"], { cwd: join(root, "nested") });

      const { mode: walkMode, ...walk } = buildMap({ root });
      execFileSync("git", ["init", "--quiet"], { cwd: root });
      const { mode: untrackedMode, ...untracked } = buildMap({ root });
      execFileSync("git", ["add", "src", "build", "packages", "b.js"], { cwd: root });
      const { mode: trackedMode, ...tracked } = buildMap({ root });

      assert.deepEqual([walkMode, untrackedMode, trackedMode], ["walk", "git", "git"]);
      assert.deepEqual(walk.packages[0].files, ["b.js", "src/a.js", "src/build.js", "src/z/a.js"]);
      assert.equal(walk.filesScanned, 5);
      assert.deepEqual(walk.skippedFolders, ["build", "nested", "packages/d/vendor"]);
      assert.deepEqual(untracked, walk);
      assert.deepEqual(tracked, walk);
      assert.ok(
        formatText({ mode: "git", ...tracked }).includes(
          "skipped folders (usage in them is unknown): build, nested, packages/d/vendor",
        ),
      );
    });
  });

  it("skip a nested repository whose files the outer repository tracks", () => {
    withProject({ "a.js": "", "b/c/d.js": "", "b/c/build/e.js": "" }, (root) => {
      const git = (folder: string, ...args: string[]) =>
        execFileSync("git", args, { cwd: join(root, folder) });
      git("", "init", "--quiet");
      git("", "add", ".");
      git("b/c", "init", "--quiet");
      const { mode, filesScanned, skippedFolders } = buildMap({ root });
      assert.deepEqual([mode, filesScanned, skippedFolders], ["git", 1, ["b/c"]]);
    });
  });

  it("differ on ignored files, which only the walk reads", () => {
    withProject({ ".gitignore": "b.js", "a.js": "", "b.js": "" }, (root) => {
      assert.equal(buildMap({ root }).filesScanned, 3);
      execFileSync("git", ["init", "--quiet"], { cwd: root });
      assert.equal(buildMap({ root }).filesScanned, 2);
    });
  });

  it("list a file with a merge conflict once", () => {
    withProject({ "a.js": `// ${mark("c")}\n` }, (root) => {
      const git = (args: string[], input?: string) =>
        execFileSync("git", args, { cwd: root, encoding: "utf8", input }).trim();
      git(["init", "--quiet"]);
      const hash = git(["hash-object", "-w", "a.js"]);
      const stages = [1, 2, 3].map((stage) => `100644 ${hash} ${stage}\ta.js\n`).join("");
      git(["update-index", "--index-info"], stages);

      const map = buildMap({ root });
      assert.equal(map.filesScanned, 1);
      assert.equal(map.otherMarkers.length, 1);
    });
  });

  it("report files that Git tracks but the checkout does not have", () => {
    withProject({ "a.js": "", "b.js": "", "c.txt": "", "d.config.json": "" }, (root) => {
      execFileSync("git", ["init", "--quiet"], { cwd: root });
      execFileSync("git", ["add", "."], { cwd: root });
      for (const file of ["b.js", "c.txt", "d.config.json"]) rmSync(join(root, file));
      const map = buildMap({ root });
      assert.equal(map.filesScanned, 1);
      const reason = "not checked out";
      assert.deepEqual(map.skippedFiles, [
        { file: "b.js", size: 0, reason },
        { file: "d.config.json", size: 0, reason },
      ]);
    });
  });

  it("do not read a tracked file through a folder that became a symlink", () => {
    withProject({ "root/a/b.js": "", "outside/b.js": `// ${mark("s")}` }, (parent) => {
      const root = join(parent, "root");
      execFileSync("git", ["init", "--quiet"], { cwd: root });
      execFileSync("git", ["add", "."], { cwd: root });
      rmSync(join(root, "a"), { recursive: true });
      symlinkSync(join(parent, "outside"), join(root, "a"));
      const map = buildMap({ root });
      assert.equal(map.mode, "git");
      assert.deepEqual(map.otherMarkers, []);
      assert.deepEqual(
        map.skippedFiles.map(({ file }) => file),
        ["a/b.js"],
      );
    });
  });

  it("fall back to the walk when git fails, and say so", () => {
    withProject({ ".git": "not a repository", "a.js": "" }, (root) => {
      const map = buildMap({ root });
      assert.equal(map.mode, "walk-git-failed");
      assert.equal(map.filesScanned, 1);
      assert.ok(formatText(map).includes("scan=walk-git-failed"));
    });
  });
});

describe("skipped files", () => {
  const limit = 1024 * 1024;
  const usage = `import "react";`;

  it("lists a source file over the limit with its size, and reads one at the limit", () => {
    withProject(
      {
        "package.json": reactManifest,
        "at.js": usage.padEnd(limit),
        "over.js": usage.padEnd(limit + 1),
        "over.txt": "".padEnd(limit + 1),
      },
      (root) => {
        const map = buildMap({ root });
        assert.deepEqual(map.packages[0].files, ["at.js"]);
        assert.deepEqual(map.skippedFiles, [
          { file: "over.js", size: limit + 1, reason: "over the 1048576-byte limit" },
        ]);
        assert.ok(
          formatText(map).includes(
            "skipped files (usage in them is unknown):\n  over.js  1048577 bytes, over the 1048576-byte limit",
          ),
        );
      },
    );
  });

  for (const text of ["{", "null", "[]", `"a"`]) {
    it(`lists a package.json that holds ${text}`, () => {
      withProject({ "package.json": text }, (root) => {
        assert.deepEqual(buildMap({ root }).skippedFiles, [
          { file: "package.json", size: text.length, reason: "not a JSON object" },
        ]);
      });
    });
  }

  it("lists a file that is not UTF-8 text", () => {
    withProject({}, (root) => {
      writeFileSync(join(root, "a.js"), Buffer.from(`\uFEFF${usage}`, "utf16le"));
      assert.deepEqual(
        buildMap({ root }).skippedFiles.map(({ reason }) => reason),
        ["not UTF-8 text"],
      );
    });
  });

  it("prints at most as many skipped files as --max-files allows", () => {
    withProject({ "a/package.json": "{", "b/package.json": "{" }, (root) => {
      const text = formatText(buildMap({ root }), { maxFiles: 1 });
      assert.ok(text.includes("a/package.json  1 bytes"));
      assert.ok(!text.includes("b/package.json"));
      assert.ok(text.includes("  (+1 more)"));
    });
  });

  it("reads a package.json that starts with a byte order mark", () => {
    withProject({ "package.json": `\uFEFF${reactManifest}` }, (root) => {
      assert.equal(buildMap({ root }).packages[0].name, "react");
    });
  });

  it("ignores package.json fields of the wrong type", () => {
    const manifest = {
      name: 1,
      dependencies: "abc",
      devDependencies: { a: { toString: 1 }, react: "1.0.0" },
      peerDependencies: null,
      scripts: { b: { toString: 1 }, c: "react" },
    };
    withProject({ "package.json": JSON.stringify(manifest) }, (root) => {
      const { packages } = buildMap({ root });
      assert.deepEqual(
        packages.map(({ name, scripts }) => [name, scripts]),
        [["react", ["c"]]],
      );
    });
  });

  it("prints no skipped section when nothing was skipped", () => {
    withProject({ "package.json": reactManifest }, (root) => {
      const map = buildMap({ root });
      assert.deepEqual([map.skippedFiles, map.skippedFolders], [[], []]);
      assert.ok(!formatText(map).includes("skipped"));
    });
  });
});

describe("declared packages", () => {
  const manifest = (name: string, dependencies = {}) => JSON.stringify({ name, dependencies });

  it("include a package that shares its name with a fixture in the project", () => {
    const files = {
      "package.json": manifest("a", { react: "^18.3.0" }),
      "tests/fixtures/react/package.json": manifest("react"),
    };
    withProject(files, (root) => {
      assert.deepEqual(
        buildMap({ root }).packages.map(({ name }) => name),
        ["react"],
      );
    });
  });

  it("leave out workspace packages that are linked", () => {
    const files = {
      "package.json": manifest("a", { b: "workspace:*", d: "file:./d", e: "link:./e" }),
      "b/package.json": manifest("b"),
      "d/package.json": manifest("d"),
    };
    withProject(files, (root) => {
      assert.deepEqual(
        buildMap({ root }).packages.map(({ name }) => name),
        ["e"],
      );
    });
  });

  /** The packages reported when a and b have package.json files and the root needs any version. */
  const reported = (workspaces: unknown, range = "*") => {
    const files = {
      "package.json": JSON.stringify({ workspaces, dependencies: { a: range, b: range } }),
      "apps/c/package.json": JSON.stringify({ workspaces: ["d"] }),
      "packages/a/package.json": manifest("a", { b: "*" }),
      "tests/fixtures/b/package.json": manifest("b"),
    };
    let names: string[] = [];
    withProject(files, (root) => {
      names = buildMap({ root }).packages.map(({ name }) => name);
    });
    return names;
  };

  it("leave out workspace members that accept any version", () => {
    for (const patterns of [
      ["packages/*"],
      ["./packages/a/"],
      ["packages/**"],
      [1, "packages/a"],
      ["packages/*", "!packages/c"],
    ]) {
      assert.deepEqual(reported(patterns), ["b"]);
      assert.deepEqual(reported({ packages: patterns }), ["b"]);
    }
  });

  it("include workspace members that need a released version", () => {
    assert.deepEqual(reported(["packages/*"], "^1.0.0"), ["a", "b"]);
  });

  it("include a package that accepts any version when no workspace has its name", () => {
    const patterns = [
      undefined,
      null,
      "packages/*",
      {},
      ["packages"],
      ["packages/*", "!packages/a"],
    ];
    for (const workspaces of patterns) {
      assert.deepEqual(reported(workspaces), ["a", "b"]);
    }
  });
});

describe("text output", () => {
  it("lists everything the map knows", () => {
    const manifest = {
      name: "root",
      scripts: { start: "a-lib && b", build: "a-lib build", test: "b" },
      dependencies: { "@s/a-lib": "^1.0.0", b: "^2.0.0" },
    };
    const files = {
      "package.json": JSON.stringify(manifest),
      "c/package.json": JSON.stringify({ devDependencies: { b: "^3.0.0" } }),
      "a-lib.config.js": `import a, { y, x } from "@s/a-lib"; import "@s/a-lib/sub";`,
      ".a-librc.json": "{}",
      "src/a.js": `import { x } from "@s/a-lib"; // WORKAROUND(@s/a-lib): y | upstream: z\n`,
      "src/b.js": `import * as b from "@s/a-lib/other"; // ${mark("c")}\n`,
      "src/c.js": `import * as b from "@s/a-lib"; // ${mark("b")} | remove-when: >=1.0.0\n`,
      "build/d.js": "",
    };
    withProject(files, (root) => {
      const map = buildMap({ root });
      const [first, second] = map.packages.map(({ fingerprint }) => fingerprint);
      assert.equal(
        formatText(map, { maxFiles: 2 }),
        `dependency-map  root=${root}  scan=walk  files=7
skipped folders (usage in them is unknown): build

@s/a-lib  [dependencies ^1.0.0]  fingerprint=${first}
  imported in 4 files: a-lib.config.js, src/a.js (+2 more)
  named symbols: x (2 files), y (1 file)
  opaque imports (default, namespace, or require; member usage not tracked, grep these files): a-lib.config.js, src/b.js (+1 more)
  subpaths: @s/a-lib/other, @s/a-lib/sub
  config files: .a-librc.json, a-lib.config.js
  package.json scripts: start, build
  bin names: unavailable (node_modules/@s/a-lib/package.json could not be read, and the lockfile and the known commands do not settle them), so scripts were searched for "a-lib" only
  workaround markers:
    src/a.js:1  WORKAROUND(@s/a-lib): y | upstream: z

b  [devDependencies ^3.0.0 in c/package.json; dependencies ^2.0.0]  fingerprint=${second}
  imported in: 0 files
  package.json scripts: start, test
  bin names: unavailable (node_modules/b/package.json could not be read, and the lockfile and the known commands do not settle them), so scripts were searched for "b" only
  workaround markers:
    src/c.js:1  WORKAROUND(b): x | remove-when: >=1.0.0

other workaround markers (name is not a declared package):
  src/b.js:1  WORKAROUND(c): x`,
      );
    });
  });

  it("escapes control characters, so a file name cannot start a line", () => {
    withProject({ "a\n::warning::b.js": `// ${mark("c")}` }, (root) => {
      const text = formatText(buildMap({ root }));
      assert.ok(text.includes("  a\\u000a::warning::b.js:1"));
      assert.ok(!/^::/m.test(text));
    });
  });
});

describe("the source of bin names", () => {
  const files = {
    "package.json": JSON.stringify({
      scripts: { test: "vp test", build: "tsc", pack: "vite-plus pack" },
      devDependencies: { "vite-plus": "1.11.1", "@types/node": "^24.0.0" },
    }),
  };
  const source = "node_modules/vite-plus/package.json";
  const vitePlus = (root: string) => {
    const map = buildMap({ root, packages: ["vite-plus"] });
    return { ...map.packages[0], text: formatText(map) };
  };

  it("says that the bin names were unavailable when nothing names them", () => {
    withProject({ "package.json": JSON.stringify({ dependencies: { a: "1" } }) }, (root) => {
      const map = buildMap({ root });
      const manifest = "node_modules/a/package.json";
      assert.deepEqual(map.packages[0].bins, { source: manifest, names: null });
      assert.ok(
        formatText(map).includes(
          `  bin names: unavailable (${manifest} could not be read, and the lockfile and the known commands do not settle them), so scripts were searched for "a" only`,
        ),
      );
    });
  });

  describe("without node_modules", () => {
    const known = "the list of known commands";
    const npm = (packages: object) =>
      JSON.stringify({ lockfileVersion: 3, packages: { "": {}, ...packages } });
    // `semver` always has a command, so the lockfile shows that it does not leave them out.
    const pnpm = (name: string, version: string, keys: Record<string, boolean>, folder = ".") =>
      [
        "lockfileVersion: '9.0'\n\nimporters:\n",
        `  ${folder}:\n    devDependencies:\n      ${name}:\n        specifier: x`,
        `        version: ${version}\n\npackages:\n`,
        ...Object.entries({ "semver@7.0.0": true, ...keys }).map(
          ([key, hasBin]) => `  ${key}:\n    resolution: {}\n${hasBin ? "    hasBin: true\n" : ""}`,
        ),
      ].join("\n");
    const project = (name: string, range = "1", scripts = { build: "tsc", other: "run-other" }) =>
      JSON.stringify({ scripts, dependencies: { [name]: range } });
    type Expected = { source: string | null; scripts: string[] };
    const check = (name: string, files: Record<string, string>, expected: Expected) =>
      withProject(files, (root) => {
        const { bins, scripts } = buildMap({ root, packages: [name] }).packages[0];
        const source = bins?.names ? bins.source : null;
        assert.deepEqual({ source, scripts }, expected);
      });

    for (const [title, name, files, source, scripts, range] of [
      [
        "npm's names, before the known list",
        "typescript",
        {
          "package-lock.json": npm({
            "node_modules/typescript": { version: "7.0.0", bin: { "run-other": "a" } },
          }),
        },
        "package-lock.json",
        ["other"],
      ],
      [
        "the known list, when pnpm says that there are commands",
        "typescript",
        { "pnpm-lock.yaml": pnpm("typescript", "5.9.0", { "typescript@5.9.0": true }) },
        known,
        ["build"],
      ],
      [
        "pnpm's word that there are none, before the known list",
        "tailwindcss",
        { "pnpm-lock.yaml": pnpm("tailwindcss", "4.0.0", { "tailwindcss@4.0.0": false }) },
        "pnpm-lock.yaml",
        [],
      ],
      [
        "the real name of a package from a catalog",
        "typescript",
        {
          "pnpm-lock.yaml": pnpm("typescript", "semver@7.0.0", { "typescript@5.9.0": true }),
          "package.json": project("typescript", "catalog:", { build: "tsc", other: "semver 1" }),
        },
        known,
        ["other"],
      ],
      [
        "the real name of a package under another name, in npm",
        "compiler",
        {
          "package-lock.json": npm({
            "node_modules/compiler": { name: "typescript", version: "7.0.0", bin: { tsc: "a" } },
          }),
        },
        "package-lock.json",
        ["build"],
        "npm:typescript@7",
      ],
      // The names below can be incomplete. A script that runs a likely one is still found.
      ["no lockfile", "typescript", {}, null, ["build"]],
      ["no lockfile, and another name", "compiler", {}, null, ["build"], "npm:typescript@1"],
      [
        "no lockfile, and another name with a scope",
        "compiler",
        {
          "package.json": project("compiler", "npm:@stryker-mutator/core@1", {
            build: "",
            other: "stryker run",
          }),
        },
        null,
        ["other"],
      ],
      ["a lockfile that is not read", "typescript", { "yarn.lock": "" }, null, ["build"]],
      [
        "a version that the known list was not made from",
        "typescript",
        { "pnpm-lock.yaml": pnpm("typescript", "9999.0.0", { "typescript@9999.0.0": true }) },
        null,
        ["build"],
      ],
      [
        "a package that is not in the known list",
        "a",
        { "pnpm-lock.yaml": pnpm("a", "1.0.0", { "a@1.0.0": true }) },
        null,
        [],
      ],
      [
        "a fork, when the registry's version has no commands",
        "a",
        { "pnpm-lock.yaml": pnpm("a", "https://b.c/a.tgz", { "a@1.0.0": false }) },
        null,
        [],
      ],
      [
        "two lockfiles, of which one is a leftover",
        "a",
        {
          "pnpm-lock.yaml": pnpm("a", "1.0.0", { "a@1.0.0": false }),
          "package-lock.json": npm({ "node_modules/a": { version: "2.0.0", bin: { tsc: "a" } } }),
        },
        null,
        [],
      ],
      [
        "a lockfile over the limit",
        "a",
        {
          "package-lock.json": npm({
            "node_modules/a": { version: "1.0.0", bin: { tsc: "a" } },
          }).padEnd(16 * 1024 * 1024 + 1),
        },
        null,
        [],
      ],
    ] as [string, string, Record<string, string>, string | null, string[], string?][]) {
      it(`${source ? "uses" : "is not certain with"} ${title}`, () => {
        check(name, { "package.json": project(name, range), ...files }, { source, scripts });
      });
    }

    it("does not use the version of another project", () => {
      const lock = pnpm("a", "1.0.0", { "a@1.0.0": false });
      const demo = { "demo/package.json": project("a", "2"), "pnpm-lock.yaml": lock };
      check("a", { ...demo, "package.json": "{}" }, { source: null, scripts: [] });
      const own = lock.replace("  .:", "  demo:");
      check("a", { ...demo, "pnpm-lock.yaml": own }, { source: "pnpm-lock.yaml", scripts: [] });
    });

    it("is certain only when it is for every project", () => {
      const lock = (command: string) =>
        npm({ "node_modules/a": { version: "1.0.0", bin: { [command]: "a" } } });
      const files = {
        "b/package.json": project("a"),
        "c/package.json": project("a"),
        "b/package-lock.json": lock("tsc"),
      };
      check("a", files, { source: null, scripts: ["build"] });
      check(
        "a",
        { ...files, "c/package-lock.json": lock("run-other") },
        { source: "b/package-lock.json, c/package-lock.json", scripts: ["build", "other"] },
      );
    });

    it("reads a lockfile that is larger than the limit for code", () => {
      const lock = npm({ "node_modules/a": { version: "1.0.0", bin: { tsc: "a" } } });
      const files = { "package.json": project("a"), "package-lock.json": lock.padEnd(2 ** 20 + 1) };
      check("a", files, { source: "package-lock.json", scripts: ["build"] });
    });

    it("does not follow a lockfile that is a link", () => {
      const lock = npm({ "node_modules/a": { version: "1.0.0", bin: { tsc: "a" } } });
      withProject({ "package.json": project("a"), "b/lock.json": lock }, (root) => {
        symlinkSync("b/lock.json", join(root, "package-lock.json"));
        assert.equal(buildMap({ root }).packages[0].bins?.names, null);
      });
    });
  });

  for (const [script, isFound] of [
    ["tsc -p .", true],
    ["./node_modules/.bin/tsc -p .", true],
    ["node node_modules/typescript/bin/run.js", true],
    ["node node_modules\\typescript\\bin\\run.js", true],
    ["A=$(tsc --version)", true],
    ["'tsc' -p . && \"b\"", true],
    ["npx tsc@5.9.3", true],
    ["pnpm dlx typescript@5", true],
    ["tsc-other && a-tsc", false],
    ["node node_modules/typescript-other/run.js", false],
    ["echo @tsc", false],
  ] as const) {
    it(`${isFound ? "finds" : "does not find"} the command in ${script}`, () => {
      const json = { scripts: { a: script }, dependencies: { typescript: "7" } };
      withProject({ "package.json": JSON.stringify(json) }, (root) => {
        assert.deepEqual(buildMap({ root }).packages[0].scripts, isFound ? ["a"] : []);
      });
    });
  }

  for (const [bin, names, scripts] of [
    [{ vp: "./bin/vp" }, ["vp"], ["test", "pack"]],
    ["./bin", ["vite-plus"], ["pack"]],
    [undefined, [], ["pack"]],
  ] as const) {
    it(`names the source of ${JSON.stringify(names)}`, () => {
      withProject({ ...files, [source]: JSON.stringify({ bin }) }, (root) => {
        const entry = vitePlus(root);
        assert.deepEqual(entry.bins, { source, names });
        assert.deepEqual(entry.scripts, scripts);
        assert.ok(
          entry.text.includes(`  bin names: ${names.join(", ") || "none"} (from ${source})`),
        );
      });
    });
  }

  it("reads no manifest outside node_modules, over the limit, or that is not a file", () => {
    const bin = JSON.stringify({ bin: { a: "./a" } });
    const padded = bin.padEnd(1024 * 1024 + 1);
    withProject({ "b/package.json": bin, "node_modules/c/package.json": padded }, (root) => {
      mkdirSync(join(root, "node_modules/d"));
      symlinkSync("/dev/zero", join(root, "node_modules/d/package.json"));
      mkdirSync(join(root, "node_modules/e"));
      execFileSync("mkfifo", [join(root, "node_modules/e/package.json")]);
      const { packages } = buildMap({ root, packages: ["../b", "c", "d", "e"] });
      assert.deepEqual(
        packages.map(({ bins }) => bins?.names),
        [null, null, null, null],
      );
    });
  }, 10_000);

  it("reports no bin names for @types packages, which are not commands", () => {
    withProject(files, (root) => {
      const map = buildMap({ root, packages: ["@types/node"] });
      assert.equal(map.packages[0].bins, null);
      assert.ok(!formatText(map).includes("bin names"));
    });
  });
});

describe("command line", () => {
  for (const [args, flag] of [
    [["--root"], "--root"],
    [["--packages"], "--packages"],
    [["--max-files"], "--max-files"],
    [["--root", "--json"], "--root"],
    [["--packages", "--json"], "--packages"],
    [["--root", ""], "--root"],
    [["--packages", " , "], "--packages"],
    [["--max-files", "0"], "--max-files"],
    [["--max-files", "2x"], "--max-files"],
    [["--unknown"], "--unknown"],
  ] as const) {
    it(`exits with code 2 and names ${flag} for ${JSON.stringify(args)}`, () => {
      const { status, stdout, stderr } = runScript(...args);
      assert.equal(status, 2);
      assert.equal(stdout, "");
      assert.ok(stderr.split("\n")[0].includes(flag), stderr);
    });
  }

  it("exits with code 2 when the root does not exist", () => {
    const { status, stderr } = runScript("--root", join(tmpdir(), "depmap-definitely-missing-dir"));
    assert.equal(status, 2);
    assert.match(stderr, /does not exist/);
  });

  it("prints the map as text and as JSON", () => {
    withProject(
      { "package.json": reactManifest, "a.js": `import "react";`, "b.js": `import "react";` },
      (root) => {
        const args = ["--root", root, "--packages", "react, lodash", "--max-files", "1"];
        const text = runScript(...args);
        assert.equal(text.status, 0);
        assert.match(text.stdout, /imported in 2 files: a\.js \(\+1 more\)/);
        const json = runScript(...args, "--json");
        assert.deepEqual(
          JSON.parse(json.stdout).packages.map((pkg: PackageEntry) => pkg.name),
          ["lodash", "react"],
        );
      },
    );
  });

  it("prints its usage", () => {
    const { status, stdout } = runScript("--help");
    assert.equal(status, 0);
    assert.match(stdout, /^Usage: /);
  });

  it("does not run when the file is bundled into another script", () => {
    // `vp pack` puts every module into dist/index.js, where import.meta.url is the bundle's own.
    withProject({}, (root) => {
      const bundle = join(root, "index.ts");
      cpSync(dirname(scriptPath), root, { recursive: true }); // the modules that it imports
      copyFileSync(scriptPath, bundle);
      const { status, stdout } = spawnSync(process.execPath, [bundle, "--help"], {
        encoding: "utf8",
      });
      assert.deepEqual({ status, stdout }, { status: 0, stdout: "" });
    });
  });
});
