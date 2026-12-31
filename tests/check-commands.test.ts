import { describe, expect, test } from "vite-plus/test";
import { type Command, commandsOfChecks, groupCommands } from "../src/core/check-commands.ts";
import { projectFolder } from "./support/project.ts";

type Scripts = Record<string, string>;
const manifest = (scripts: Scripts, more: object = {}) => JSON.stringify({ ...more, scripts });
/** A workflow with one job, whose steps are lines of YAML. */
const workflow = (steps: string, { job = "", runsOn = "ubuntu-latest" } = {}) =>
  `on: push\njobs:\n  check:\n    runs-on: ${runsOn}\n${job}    steps:\n${steps.replace(/^(?=.)/gm, "      ")}`;

/** A text that was not followed starts with a question mark. */
const write = ({ folder, text, through, onlyIf, isUnclear }: Command) =>
  [
    ...(folder ? [`${folder}:`] : []),
    `${isUnclear ? "? " : ""}${text}`,
    ...(through ? [`(through ${through})`] : []),
    ...(onlyIf ? [`(only if: ${onlyIf})`] : []),
  ].join(" ");

/** The commands of each check, such as `apps/web: vitest run`. */
function commands(
  files: Record<string, string>,
  names = ["check"],
  workflow = ".github/workflows/ci.yml",
) {
  const root = projectFolder(files);
  const checks = names.map((name) => ({ name, workflow }));
  const found = commandsOfChecks(checks, { root, files: Object.keys(files) });
  return Object.fromEntries([...found].map(([name, list]) => [name, list.map(write)]));
}
/** The commands of a check that runs one line. */
const run = (line: string, scripts: Scripts = {}, files: Record<string, string> = {}) =>
  commands({
    ".github/workflows/ci.yml": workflow(`- run: ${JSON.stringify(line)}`),
    "package.json": manifest(scripts),
    ...files,
  }).check ?? [];

test("follows a check through the scripts of every package", () => {
  const files = {
    ".github/workflows/ci.yml": workflow(
      "- uses: actions/checkout@v5\n- run: pnpm install --frozen-lockfile\n- name: Check\n  run: pnpm check",
    ),
    "package.json": manifest({
      check: "pnpm quality",
      quality: "node scripts/each.mjs lint test",
      lint: 'oxlint . && stylelint "**/*.css"',
      test: "pnpm --recursive --if-present test",
    }),
    "scripts/each.mjs": 'spawn("pnpm", ["run", script]); process.exitCode = code;',
    "pnpm-workspace.yaml": 'packages:\n  - "apps/*"\n  - "!apps/old"',
    "apps/web/package.json": manifest({ test: "node --test && playwright test" }),
    "apps/api/package.json": manifest({ start: "node ." }),
    "apps/old/package.json": manifest({ test: "jest" }),
    "fixtures/a/package.json": manifest({ test: "mocha" }),
  };
  expect(commands(files)).toEqual({
    check: [
      "oxlint . (through scripts/each.mjs)",
      'stylelint "**/*.css" (through scripts/each.mjs)',
      "apps/web: node --test (through scripts/each.mjs)",
      "apps/web: playwright test (through scripts/each.mjs)",
    ],
  });
});

describe("a check", () => {
  const steps = "- run: vitest";
  const files = (text: string, path = "ci.yml") => ({ [`.github/workflows/${path}`]: text });

  test.each([
    ["the ID of its job", "", "check"],
    ["the name of its job", "    name: Unit tests\n", "Unit tests"],
    ["a name with a value", "    name: Test (${{ matrix.os }})\n", "Test (ubuntu)"],
    [
      "the values of its matrix",
      "    strategy:\n      matrix:\n        os: [a]\n",
      "check (a, 1.0)",
    ],
  ])("is found by %s", (_case, job, name) => {
    expect(commands(files(workflow(steps, { job })), [name])).toEqual({ [name]: ["vitest"] });
  });

  test.each([
    ["another name", "", "Check"],
    ["values without a matrix", "", "check (a)"],
    ["a name that is only a value", "    name: ${{ matrix.os }}\n", "check"],
    ["the ID of a job that has a name", "    name: Test\n", "check"],
  ])("is not found by %s", (_case, job, name) => {
    expect(commands(files(workflow(steps, { job })), [name])).toEqual({});
  });

  test("belongs to the workflow that made it, and to the job with its name", () => {
    const text = workflow("- run: a", { job: "    name: Test (${{ matrix.os }})\n" });
    const both = {
      ...files(
        `${text}\n${workflow("- run: b", { job: "    name: Test (all)\n" }).replace(/^[^]*?check/, "  all")}`,
      ),
      ...files(workflow("- run: c", { job: "    name: Test (all)\n" }), "all.yml"),
    };
    // The first job has this name too when a value of its matrix is "all".
    expect(commands(both, ["Test (all)", "Test (mac)"])).toEqual({ "Test (mac)": ["a"] });
    expect(commands(both, ["Test (all)"], ".github/workflows/all.yml")).toEqual({
      "Test (all)": ["c"],
    });
    expect(commands(both, ["Test (all)"], ".github/workflows/none.yml")).toEqual({});
  });

  test("that two jobs can have the name of is not known", () => {
    const job = "    name: Test (${{ matrix.os }})\n";
    const text = workflow(steps, { job });
    expect(
      commands(files(`${text}\n${workflow(steps, { job }).replace(/^[^]*?check/, "  all")}`), [
        "Test (a)",
      ]),
    ).toEqual({});
  });

  test.each([
    ["a-b", true],
    ["a-1-b", true],
    ["a1-x-2-b", true],
    ["a-", false],
    ["-b", false],
    ["ab", false],
    ["a1-b2", false],
  ])("with the parts a, -, and b in its name: %s is found: %s", (name, isFound) => {
    const job = "    name: a${{ x }}-${{ y }}b\n";
    expect(name in commands(files(workflow(steps, { job })), [name])).toBe(isFound);
  });

  test("of a job that can fail without a failed check is not known", () => {
    const job = "    continue-on-error: ${{ matrix.next }}\n";
    expect(commands(files(workflow(steps, { job })))).toEqual({});
  });

  test("with an empty name has the ID of its job", () => {
    expect(commands(files(workflow(steps, { job: '    name: ""\n' })))).toEqual({
      check: ["vitest"],
    });
  });

  test("with a name and a matrix has no values behind its name", () => {
    const job = "    name: Test\n    strategy:\n      matrix:\n        os: [a]\n";
    expect(commands(files(workflow(steps, { job })), ["Test (a)"])).toEqual({});
  });

  test("is not known when the workflow cannot be read or runs nothing", () => {
    expect(commands(files("a: &b c"))).toEqual({});
    expect(commands(files(""))).toEqual({});
    expect(commands(files("on: push\njobs: a"))).toEqual({});
    expect(commands(files("on: push\njobs:\n  check: a"))).toEqual({});
    const other = "on: push\njobs:\n  check:\n    uses: ./.github/workflows/x.yml";
    expect(commands(files(other), ["check", "check / test"])).toEqual({});
    expect(commands(files(workflow("- uses: actions/checkout@v5")))).toEqual({});
  });
});

describe("a step", () => {
  const step = (steps: string, job = "", files: Record<string, string> = {}) =>
    commands({
      ".github/workflows/ci.yml": workflow(steps, { job }),
      "package.json": manifest({ test: "root" }),
      "a/package.json": manifest({ test: "in-a" }),
      "b/package.json": manifest({ test: "in-b" }),
      ...files,
    }).check;

  test("runs in its folder, or in the one of the job or the workflow", () => {
    const job = "    defaults:\n      run:\n        working-directory: ./a/\n";
    expect(step("- run: pnpm test\n  working-directory: b", job)).toEqual(["b: in-b"]);
    expect(step("- run: pnpm test", job)).toEqual(["a: in-a"]);
    expect(step("- run: pnpm test\n  working-directory: ${{ matrix.x }}")).toEqual([
      "${{ matrix.x }}: ? pnpm test",
    ]);
    const all = `defaults:\n  run:\n    working-directory: b\n${workflow("- run: pnpm test")}`;
    expect(step("", "", { ".github/workflows/ci.yml": all })).toEqual(["b: in-b"]);
  });

  test("has its condition in the text", () => {
    expect(step("- run: pnpm test\n  if: github.ref == 'x'")).toEqual([
      "root (only if: github.ref == 'x')",
    ]);
  });

  test("that can fail without a failed check is left out", () => {
    expect(step("- run: a\n  continue-on-error: true\n- run: b")).toEqual(["b"]);
    expect(step("- run: a\n  continue-on-error: ${{ matrix.x }}\n- run: b")).toEqual(["b"]);
    expect(step("- run: a\n  continue-on-error: false")).toEqual(["a"]);
  });

  test.each([
    ["[a, b]", true],
    ["\n          - a || true", false],
    ["${{ fromJSON(needs.a.outputs.b) }}", false],
  ])("with a value of the matrix %j is followed: %s", (values, isFollowed) => {
    const job = `    name: check\n    strategy:\n      matrix:\n        x: ${values}\n`;
    expect(step("- run: a ${{ matrix.x }}\n- run: b", job)).toEqual([
      `${isFollowed ? "" : "? "}a \${{ matrix.x }}`,
      "b",
    ]);
  });

  test("for another shell is not followed", () => {
    expect(step("- run: pnpm test\n  shell: pwsh")).toEqual(["? pnpm test"]);
    expect(step("- run: pnpm test\n  shell: bash {0}")).toEqual(["? pnpm test"]);
    expect(step("- run: pnpm test\n  shell: bash")).toEqual(["root"]);
  });

  test.each([
    ["windows-latest", "", false],
    ["macos-15", "", true],
    ["[self-hosted, linux]", "", true],
    ["\n      group: big\n      labels: ubuntu-24", "", true],
    ["self-hosted", "", false],
    ["${{ vars.RUNNER }}", "", false],
    ["${{ matrix.os }}", "[ubuntu-latest, macos-latest]", true],
    ["${{ matrix.os }}", "\n          - ubuntu-latest\n          - windows-latest", false],
    ["${{ matrix.os }}", "${{ fromJSON(vars.LINUX) }}", false],
  ])("on %s with the matrix %j is followed: %s", (runsOn, os, isFollowed) => {
    const matrix = os && `    strategy:\n      matrix:\n        os: ${os}\n`;
    const text = (more = "") =>
      workflow(`- run: pnpm test${more}`, { runsOn, job: `    name: check\n${matrix}` });
    const files = { "package.json": manifest({ test: "root" }) };
    const ci = ".github/workflows/ci.yml";
    expect(commands({ ...files, [ci]: text() }).check).toEqual([
      isFollowed ? "root" : "? pnpm test",
    ]);
    // Only the default shell depends on the system.
    expect(commands({ ...files, [ci]: text("\n  shell: bash") }).check).toEqual(["root"]);
  });

  test("can have many lines", () => {
    const lines = [
      "- run: |",
      "    set -euo pipefail",
      "    # a comment",
      "    pnpm test \\",
      "      --watch=false",
      "",
      "    cd a",
      "    pnpm test",
      "    cd ../b && pnpm test",
    ];
    expect(step(lines.join("\n"))).toEqual(["root --watch=false", "a: in-a", "b: in-b"]);
  });

  test.each([
    ["an if", "if [ -f x ]; then\n  pnpm test\nfi"],
    ["a loop", "for x in a b; do pnpm test; done"],
    ["a function", "go() {\n  pnpm test\n}"],
    ["a text for a program", "cat <<END\npnpm test\nEND"],
    ["errors that it ignores", "set +e\npnpm test"],
    ["errors that it ignores later", "a; set -u +e\npnpm test"],
    ["another folder", "pushd a\npnpm test"],
    ["another program", "a && exec b\npnpm test"],
    ["a list that goes on in the next line", "pnpm test &&\na\nb"],
    ["a pipe that goes on in the next line", "pnpm test | # c\na"],
    ["a quote of two lines", 'gh comment "run\npnpm test\nnow"'],
    ["a quote after another command", "a || echo 'run\npnpm test\n'"],
    ["a command inside another one", "echo $(\npnpm test\n)"],
    ["a command inside another one, in the old way", "echo `\npnpm test\n`"],
    ["a group", "{\npnpm test\n} || true"],
  ])("with %s is not followed", (_case, lines) => {
    const text = `- run: |\n${lines.replace(/^/gm, "    ")}`;
    expect(step(text)).toEqual([`? ${lines.replace(/\s*\n\s*/g, " ⏎ ")}`]);
  });

  test("goes on when a command before && fails, so only the last list is followed", () => {
    const text = "- run: |\n    pnpm test && a\n    b\n    pnpm test && c";
    expect(step(text)).toEqual(["? pnpm test && a", "b", "root", "c"]);
  });

  test("is not followed after a change to a folder that is not known", () => {
    expect(step("- run: |\n    cd $X\n    pnpm test")).toEqual(["? cd $X", "? pnpm test"]);
    expect(step("- run: |\n    cd a b\n    pnpm test")).toEqual(["? cd a b", "? pnpm test"]);
    expect(step("- run: |\n    cd a\n    a || b\n    pnpm test")).toEqual([
      "a: ? a || b",
      "a: in-a",
    ]);
    expect(step("- run: |\n    cd -\n    pnpm test")).toEqual(["? cd -", "? pnpm test"]);
  });

  test("can join lines and hold comments", () => {
    expect(step("- run: |\n    # first\n    pnpm \\\n        test\n    b #")).toEqual([
      "root",
      "b",
    ]);
  });

  test("with something else than an object is left out", () => {
    expect(step("- a\n- run: b\n- run:\n    c: d")).toEqual(["b"]);
  });

  test("does not leave the project", () => {
    expect(step("- run: cd ../.. && pnpm test")).toEqual(["? cd ../.. && pnpm test"]);
    expect(step("- run: cd $HOME && pnpm test")).toEqual(["? cd $HOME && pnpm test"]);
    expect(step("- run: pnpm test\n  working-directory: /tmp")).toEqual(["/tmp: ? pnpm test"]);
  });
});

describe("a command", () => {
  const scripts = { test: "vitest run", "test:e2e": "playwright test", audit: "never" };

  test.each([
    ["pnpm test", "vitest run"],
    ["pnpm run test", "vitest run"],
    ["pnpm t", "vitest run"],
    ["pnpm tst", "vitest run"],
    ["env CI=1 pnpm test", "vitest run"],
    ["pnpm --reporter=silent test", "vitest run"],
    ["npm t", "vitest run"],
    ["npm run-script test", "vitest run"],
    ["npm run test --silent -s src", "vitest run src"],
    ["vp run -v test", "vitest run"],
    ["pnpm test # as before", "vitest run"],
    ["pnpm test 2>&1", "vitest run 2>&1"],
    ["pnpm test ${ARGS}", "vitest run ${ARGS}"],
    ["pnpm test --os=${{ matrix.os }}", "vitest run --os=${{ matrix.os }}"],
    ["pnpm test --run=${{ github.run_id }}", "vitest run --run=${{ github.run_id }}"],
    ['pnpm test "${{ runner.os }}"', 'vitest run "${{ runner.os }}"'],
    ['pnpm test "a \\" && b"', 'vitest run "a \\" && b"'],
    ["pnpm test '`x`'", "vitest run '`x`'"],
    ["pnpm test a=b", "vitest run a=b"],
    ["pnpm test:e2e", "playwright test"],
    ["pnpm --silent run --if-present test:e2e", "playwright test"],
    ["pnpm test --coverage 'a b'", "vitest run --coverage 'a b'"],
    ["pnpm exec playwright test", "playwright test"],
    ["CI=1 pnpm test", "vitest run"],
    ["cross-env CI=1 pnpm test", "vitest run"],
    ["npm test", "vitest run"],
    ["npm run test:e2e -- --ui", "playwright test --ui"],
    ["npm run test --if-present", "vitest run"],
    ["yarn run test", "vitest run"],
    ["yarn test", "vitest run"],
    ["bun run test", "vitest run"],
    ["vp run test", "vitest run"],
    ["vpr test", "vitest run"],
    ["vp exec playwright test", "playwright test"],
    ["node --run test", "vitest run"],
    ["node --run test -- --ui", "vitest run --ui"],
  ])("%s runs %s", (line, expected) => {
    expect(run(line, scripts)).toEqual([expected]);
  });

  test.each([
    ["pnpm audit"], // a command of pnpm goes before a script
    ["pnpm run missing"],
    ["pnpm playwright test"],
    ["pnpm --unknown test"],
    ["pnpm run /test/"],
    ["npm --prefix a test"],
    ["npm run test --workspace a"],
    ["npm exec test"],
    ["yarn e2e"],
    ["bun test"],
    ["vp test"],
    ["vp run a#test"],
    ["npx playwright test"],
    ["node --test"],
    ["pnpm"],
    ["pnpm exec"],
    ["pnpm exec --reporter=x vitest"],
    ["pnpm --silent run -r test"],
    ["pnpm --filter"],
    ["pnpm -r test"], // without a workspace
    ["npm"],
    ["npm run"],
    ["bun"],
    ["vp"],
    ["node"],
    ["node --run"],
    ["deno run test"],
  ])("%s stays as it is", (line) => {
    expect(run(line, { ...scripts, e2e: "never", missing2: "x" })).toEqual([line]);
  });

  test.each([
    ["pnpm test || true"],
    ["pnpm test ${{ matrix.next && '|| true' || '' }}"],
    ["pnpm test ${{ inputs.more }}"],
    ["pnpm test ${{ github.event.pull_request.title }}"],
    ["pnpm test --branch=${{ github.head_ref }}"],
    // A quote in the value ends the text.
    ['pnpm test "${{ github.event.pull_request.title }}"'],
    ["pnpm test '${{ inputs.a }}'"],
    // Whoever sets up a runner chooses its folders.
    ["pnpm test ${{ github.workspace }}"],
    ["pnpm test ${{ runner.temp }}"],
    ["pnpm test | tee x"],
    ["pnpm test & wait"],
    ["(pnpm test)"],
    ["echo $(pnpm test)"],
    ["pnpm test --x=${A} | tee ${B}"],
    ["pnpm test ${A} && (b)"],
    ["pnpm test ${A && b"],
    ['a "$(b)"'],
    ['a "`b`"'],
    ["a > b & c"],
  ])("%s is not followed, because a part may not run or can fail unnoticed", (line) => {
    expect(run(line, scripts)).toEqual([`? ${line}`]);
  });

  test.each([
    ["pnpm install"],
    ["pnpm i --frozen-lockfile"],
    ["npm ci"],
    ["yarn"],
    ["yarn install"],
    ["bun install"],
    ["vp install"],
    ["corepack enable"],
    ["sudo apt-get install zsh"],
    ["echo test"],
    ["export A=1"],
    ["A=1"],
  ])("%s is left out", (line) => {
    expect(run(`${line} && vitest`)).toEqual(["vitest"]);
  });

  test("in a script ends at a semicolon, because the shell ignores what fails before it", () => {
    expect(run("pnpm a", { a: "pnpm test; true", test: "vitest" })).toEqual(["? pnpm test; true"]);
    expect(run("pnpm test; pnpm b", { test: "vitest", b: "tsc" })).toEqual(["vitest", "tsc"]);
  });

  test("can be empty between two signs", () => {
    expect(run("a; ; b")).toEqual(["a", "b"]);
    expect(run("a &&b; c&& d")).toEqual(["? a &&b; c&& d"]);
    expect(run("a; b &&c")).toEqual(["a", "b", "c"]);
  });

  test("keeps a sign that is in quotes", () => {
    expect(run("a \"x && y\" 'p | q' && b \\; c")).toEqual(["a \"x && y\" 'p | q'", "b \\; c"]);
    expect(run("a 'b")).toEqual(["? a 'b"]);
  });

  test("that never ends is not followed, because nothing behind it runs", () => {
    const scripts = { a: "pnpm b && x", b: "pnpm a && y" };
    expect(run("pnpm a", scripts)).toEqual(["? pnpm a"]);
    expect(run("z && pnpm a", scripts)).toEqual(["? z && pnpm a"]);
  });

  test("is not followed when it has more than one line, because only the last one counts", () => {
    expect(run("pnpm a", { a: "vitest run\ntrue" })).toEqual(["? vitest run ⏎ true"]);
    expect(run("pnpm a", { a: "vitest run\n" })).toEqual(["vitest run"]);
  });

  test("is named once", () => {
    expect(run("pnpm test && pnpm test", scripts)).toEqual(["vitest run"]);
  });

  test("is shortened, and at most 60 are named", () => {
    expect(run(`x ${"y".repeat(400)}`)[0]).toHaveLength(200);
    const many = Array.from({ length: 70 }, (_, index) => `c${index}`).join(" && ");
    expect(run(many)).toHaveLength(60);
  });

  test.each([
    ["a script with many lines", () => void run(`${"\n".repeat(100_000)}pnpm test`)],
    ["a script with many quotes", () => void run(`${"'\"\\".repeat(6_000)} pnpm test`)],
    [
      "a name with many expressions",
      () => {
        const job = `    name: ${"a${{ matrix.x }}".repeat(11)}!\n`;
        const files = { ".github/workflows/ci.yml": workflow("- run: a", { job }) };
        commands(files, ["a".repeat(190)]);
      },
    ],
    [
      "many packages and many filters",
      () => {
        const chain = Array.from({ length: 400 }, (_, index) => [
          `s${index}`,
          `pnpm --filter root s${index + 1}`,
        ]);
        const scripts = Object.fromEntries(chain) as Scripts;
        const files = Object.fromEntries(
          Array.from({ length: 1_000 }, (_, index) => [`p/${index}/package.json`, "{}"]),
        );
        run("pnpm s0", scripts, {
          "package.json": manifest(scripts, { name: "root" }),
          "pnpm-workspace.yaml": "packages: ['p/*']",
          ...files,
        });
      },
    ],
  ])("is found quickly in %s", (_case, find) => {
    const start = performance.now();
    find();
    expect(performance.now() - start).toBeLessThan(2_000);
  });

  test("cannot make the review slow", () => {
    const slow = Object.fromEntries(
      Array.from({ length: 40 }, (_, index) => [
        `s${index}`,
        Array.from({ length: 10 }, () => `pnpm s${index + 1}`).join(" && "),
      ]),
    );
    const start = performance.now();
    run("pnpm s0", slow);
    expect(performance.now() - start).toBeLessThan(500);
  });
});

describe("a script that runs other scripts", () => {
  const scripts = { lint: "oxlint", test: "vitest" };
  const start = "spawnSync(`npm`, ['run', name])";
  const runner = { "each.mjs": `process.exitCode ||= ${start}.status` };

  test("is followed when all it gets are names of scripts", () => {
    expect(run("node ./each.mjs lint test", scripts, runner)).toEqual([
      "oxlint (through each.mjs)",
      "vitest (through each.mjs)",
    ]);
  });

  test.each([
    `process.exit(${start}.status)`,
    "if (failed) process.exitCode = 1; spawn('npm')",
    "execFileSync('npm', ['run', name])",
  ])("is followed when it passes on a failure: %s", (text) => {
    expect(run("node each.mjs lint test", scripts, { "each.mjs": text })).toHaveLength(2);
  });

  test.each([
    ["it hides a failure", "node each.mjs lint test", { "each.mjs": start }],
    [
      "it always ends without an error",
      "node each.mjs lint test",
      { "each.mjs": `${start}; process.exitCode = 0;` },
    ],
    [
      "it only remembers a failure",
      "node each.mjs lint test",
      { "each.mjs": `const exitCode = ${start}.status;` },
    ],
    [
      "it stops only for a wrong call",
      "node each.mjs lint test",
      { "each.mjs": `if (!name) process.exit(1); ${start}` },
    ],
    ["one name is no pattern", "node each.mjs test", runner],
    ["a word is no script", "node each.mjs lint other", runner],
    [
      "it starts no package manager",
      "node each.mjs lint test",
      { "each.mjs": "process.exitCode = pnpmfile()" },
    ],
    ["it is not in the project", "node each.mjs lint test", {}],
    ["node gets an option", "node --test each.mjs lint test", runner],
  ])("stays as it is when %s", (_case, line, files: Record<string, string>) => {
    expect(run(line, scripts, files)).toEqual([line]);
  });
});

describe("the packages of a workspace", () => {
  const files = {
    "package.json": manifest({ test: "root" }, { name: "root" }),
    "pnpm-workspace.yaml": "packages: ['apps/*', libs/**]",
    "apps/a/package.json": manifest({ test: "in-a" }, { name: "@x/a" }),
    "apps/b/package.json": manifest({ test: "in-b" }, { name: "b" }),
    "libs/c/d/package.json": manifest({ test: "in-d" }, { name: "@x/d" }),
    "libs/e/package.json": manifest({ build: "tsc" }, { name: "e" }),
    "other/package.json": manifest({ test: "other" }),
  };
  const inWorkspace = (line: string, more = {}) =>
    commands({
      ".github/workflows/ci.yml": workflow(`- run: ${JSON.stringify(line)}`),
      ...files,
      ...more,
    }).check;
  const A = "apps/a: in-a";
  const B = "apps/b: in-b";
  const D = "libs/c/d: in-d";

  test.each([
    ["pnpm -r test", [A, B, D]],
    ["pnpm --recursive run test", [A, B, D]],
    ["pnpm -r --include-workspace-root test", ["root", A, B, D]],
    ["pnpm --filter @x/a test", [A]],
    ["pnpm --filter=@x/a --filter b test", [A, B]],
    ["pnpm -F '@x/*' test", [A, D]],
    ["pnpm --filter ./apps/b test", [B]],
    ["pnpm --filter './apps/*' test", [A, B]],
    ["pnpm --filter @x/a exec vitest run", ["apps/a: vitest run"]],
    ["pnpm -C apps/a test", [A]],
    ["cd apps/a && pnpm -w test", ["root"]],
    ["cd apps/a && pnpm -r test", [A, B, D]],
    ["vp run -r test", ["root", A, B, D]],
    ["vp run -F @x/a test", [A]],
    ["cd apps/a && vp run -w test", ["root"]],
  ])("%s", (line, expected) => {
    expect(inWorkspace(line)).toEqual(expected);
  });

  test.each([
    ["pnpm --filter a test"], // pnpm can find @x/a, but not when two packages end so
    ["pnpm --filter @x/a... test"],
    ["pnpm --filter '...[origin/main]' test"],
    ["pnpm --filter '!b' test"],
    ["pnpm --filter '{apps/a}' test"],
    ["pnpm -C ../x test"],
    ["pnpm -r"],
    ["pnpm -r --if-present none"],
  ])("%s stays as it is", (line) => {
    expect(inWorkspace(line)).toEqual([line]);
  });

  test("are those of the workspaces field for another package manager", () => {
    const more = {
      "pnpm-workspace.yaml": "",
      "package.json": manifest({}, { workspaces: { packages: ["apps/*"] } }),
    };
    expect(inWorkspace("vp run -r test", more)).toEqual([A, B]);
    expect(inWorkspace("pnpm -r test", more)).toEqual(["pnpm -r test"]);
  });

  test("are those of the nearest workspace", () => {
    const more = {
      "apps/a/pnpm-workspace.yaml": "packages:\n  - x",
      "apps/a/x/package.json": manifest({ test: "in-x" }),
    };
    expect(inWorkspace("cd apps/a && pnpm -r test", more)).toEqual(["apps/a/x: in-x"]);
  });

  test("have no scripts when their manifest is no object", () => {
    const broken = { "apps/a/package.json": "{", "apps/b/package.json": "null" };
    expect(inWorkspace("pnpm -r test", broken)).toEqual([D]);
    const wrong = { "apps/a/package.json": '{"scripts":{"test":1}}', "apps/b/package.json": '"x"' };
    expect(inWorkspace("pnpm -r test", wrong)).toEqual([D]);
  });

  test("do not have the root twice", () => {
    const more = { "pnpm-workspace.yaml": "packages: ['.', '**']" };
    expect(inWorkspace("pnpm --filter root test", more)).toEqual(["root"]);
    expect(inWorkspace("pnpm -r --include-workspace-root test", more)).toEqual([
      "root",
      A,
      B,
      D,
      "other: other",
    ]);
  });

  test("are not known when the file cannot be read", () => {
    expect(inWorkspace("pnpm -r test", { "pnpm-workspace.yaml": "a: &b c" })).toEqual([
      "pnpm -r test",
    ]);
  });
});

test("commands with the same condition are together, and each has its folders once", () => {
  const command = (folder: string, text: string, more = {}) => ({ folder, text, ...more });
  expect(
    groupCommands([
      command("", "tsc"),
      command("", "vitest", { onlyIf: "a" }),
      command("apps/a", "tsc"),
      command("apps/b", "vitest", { onlyIf: "a", through: "x.mjs" }),
      command("", "knip"),
    ]),
  ).toEqual([
    { commands: ["tsc (in ., apps/a)", "knip"] },
    { onlyIf: "a", commands: ["vitest"] },
    { onlyIf: "a", through: "x.mjs", commands: ["vitest (in apps/b)"] },
  ]);
});
