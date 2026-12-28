import { describe, expect, test } from "vite-plus/test";
import { isRunIn } from "../src/core/commands.ts";
import { filesOf } from "../src/package-files.ts";
import { gatherUse } from "../src/use.ts";
import { projectFolder } from "./support/project.ts";

const names = ["wrangler", "wrangler2", "@a/tool"];

describe("a workflow or a shell script", () => {
  test.each([
    "        run: pnpm exec wrangler deploy",
    "wrangler deploy",
    "      - wrangler deploy",
    "cd app && wrangler deploy",
    "out=$(wrangler whoami)",
    "CI=1 npx wrangler@4.1.0 deploy",
    "TOKEN=x wrangler deploy",
    "node_modules/.bin/wrangler",
    "RUN wrangler types",
    "\t@wrangler types",
    "\t-wrangler types",
    "\t- wrangler",
    "\t+wrangler types",
    "\t@-wrangler types",
    "\t-+@ wrangler types",
    "logs := $(shell wrangler tail)",
    "sudo -E wrangler deploy",
    "sudo -u me wrangler deploy",
    "RUN --network=none wrangler deploy",
    "RUN --mount=type=cache,target=/x wrangler deploy",
    "timeout -s KILL 60 wrangler deploy",
    "timeout --signal=KILL 1.5m wrangler deploy",
    "env -i A=1 B=2 wrangler deploy",
    "sh -c 'wrangler deploy'",
    'bash -lc "wrangler deploy"',
    "npx @a/tool deploy",
    "npx wrangler d1 remove x",
    "npx @a/tool@1.0.0 deploy",
    "nohup wrangler dev &",
    'CMD ["wrangler", "dev"]',
    'ENTRYPOINT ["npx", "wrangler", "dev"]',
    "command: [wrangler, dev]",
    "doppler run -- wrangler deploy",
    "bunx wrangler dev",
    "npm exec wrangler dev",
    "bun x wrangler dev",
    "yarn exec wrangler dev",
    "pnpm --filter web wrangler deploy",
    "yarn workspace web wrangler deploy",
    "if ! wrangler whoami; then",
    "if wrangler whoami; then",
    "timeout 60 wrangler deploy",
    "cat ids | xargs wrangler d1 delete",
    "      - uses: cloudflare/wrangler-action@v3",
  ])("runs the tool with %j", (text) => {
    expect(isRunIn(`name: x\n${text}\n`, names)).toBe(true);
  });

  test.each([
    "# wrangler deploy",
    "run: vp test # npx wrangler dev",
    "name: Install wrangler",
    "run: echo use wrangler deploy",
    "run: my-wrangler deploy",
    "run: wrangler-lint deploy",
    "run: vp test; echo wrangler",
    "echo wrangler; npx vp",
    "Rerun: wrangler deploy",
    "running wrangler deploy",
    "--x=A=b wrangler deploy",
    "- see - wrangler deploy",
    "echo wrangler npx",
    "# npx wrangler",
    "- uses: actions/checkout@v4",
    "- uses: a/wranglers@v1",
    "onlyBuiltDependencies:\n  - wrangler",
    "\t--wrangler",
    "branches: [main, wrangler]",
    "@wrangler/types",
    "npx @other/wrangler",
    "pnpm add wrangler",
    "npm install -D wrangler",
    "npm i -g @a/tool",
    "vp preview \\\n  --wrangler",
    "sudo -E echo use wrangler",
    "run my-app wrangler",
    "run my-app x wrangler",
    "run v2 wrangler",
    "run 2nd wrangler",
    "RUN --network=none echo wrangler",
  ])("does not run it with %j", (text) => {
    expect(isRunIn(text, names)).toBe(false);
  });
});

function list(files: Record<string, string>, name = "wrangler") {
  const root = projectFolder({
    "package.json": JSON.stringify({ devDependencies: { [name]: "4" } }),
    [`node_modules/${name}/package.json`]: JSON.stringify({
      bin: { wr: "x.js", wrangler: "x.js" },
    }),
    ...files,
  });
  const update = { name, from: "4.1.0", to: "4.2.0", level: "minor" } as const;
  const updates = [{ ...update, type: "direct:development", security: false, tier: "B" as const }];
  return filesOf(name, gatherUse({ root, ecosystem: "npm", updates, files: [] }));
}

describe("the files of a tool", () => {
  test("are its configuration, and the workflows and shell scripts that run it", () => {
    expect(
      list({
        "wrangler.jsonc": '// The Worker.\n{ "main": "src/index.ts" }',
        "src/index.ts": "export default {};",
        ".github/workflows/deploy.yml": "run: pnpm exec wrangler deploy",
        ".github/workflows/ci.yml": "# wrangler dev\nrun: vp test",
        ".husky/pre-push": "wrangler types",
        "bin/tail": "#!/bin/sh\nwrangler tail",
        LICENSE: "wrangler tail",
        "pnpm-lock.yaml": "x:\n  - wrangler",
        "scripts/tail.sh": "wrangler tail",
        "app/Dockerfile": "RUN wrangler types",
        "Dockerfile.dev": "RUN wrangler types",
        "app/Justfile": "logs:\n  wrangler tail",
        Makefile: "logs:\n\twrangler tail",
        "docs/runbook.md": "Run `wrangler secret put KEY`.",
        "other/wrangler.json": "{}",
      }).files,
    ).toEqual([
      ".github/workflows/deploy.yml",
      ".husky/pre-push",
      "Dockerfile.dev",
      "Makefile",
      "app/Dockerfile",
      "app/Justfile",
      "bin/tail",
      "package.json",
      "scripts/tail.sh",
      "src/index.ts",
      "wrangler.jsonc",
    ]);
  });

  test.each([
    "wrangler.json",
    "wrangler.toml",
    "wrangler.yaml",
    "wrangler.yml",
    "wrangler.config.json",
    "wrangler.config.ts",
    ".wranglerrc",
  ])("include %s", (file) => {
    expect(list({ [file]: "" }).files).toContain(file);
  });

  test.each(["Containerfile", "GNUmakefile", "makefile", "justfile", "a.bash", "a.zsh", "a.yaml"])(
    "include %s when it runs the tool",
    (file) => {
      expect(list({ [file]: "x:\n\twrangler tail" }).files).toContain(file);
      expect(list({ [file]: "x:\n\techo wrangler" }).files).not.toContain(file);
    },
  );

  test("include a workflow that runs the tool under the name of its package", () => {
    expect(list({ "a.yml": "run: npx @a/tool types" }, "@a/tool").files).toContain("a.yml");
    const noCommand = { "node_modules/tool/package.json": "{}", "a.yml": "run: npx tool" };
    expect(list(noCommand, "tool").files).not.toContain("a.yml");
  });

  test("are not complete when a file that can run it was not read", () => {
    const large = "x".repeat(1024 * 1024 + 1);
    const gap = "`Makefile` could not be searched.";
    expect(list({ Makefile: large }).gaps.filter((text) => text === gap)).toHaveLength(1);
    expect(list({ "a.yml": large }).gaps.filter((text) => text.includes("a.yml"))).toHaveLength(1);
    expect(list({ program: large }).gaps.filter((text) => text.includes("program"))).toEqual([]);
  });

  test("include the code that configures a package under the name of its command", () => {
    const files = { "wrangler.config.ts": "", ".wranglerrc.json": "", "other.config.ts": "" };
    expect(list(files, "@a/tool").files).toEqual([
      ".wranglerrc.json",
      "package.json",
      "wrangler.config.ts",
    ]);
  });

  test("include a data file with the name of its command, and not one with the name of a library", () => {
    const files = { "wrangler.json": "{}", "tool.json": "{}" };
    expect(list(files, "tool").files).toEqual(["package.json", "wrangler.json"]);
    const library = { "node_modules/tool/package.json": "{}", "tool.json": "{}" };
    expect(list(library, "tool").files).toEqual(["package.json"]);
  });
});

test("a tool that a workflow runs can work on files that do not name it, and a name in a list cannot", () => {
  const gapsWith = (text: string) =>
    list({ "a.ts": 'import { x } from "wrangler";', "a.yml": text }).gaps;
  expect(gapsWith("run: wrangler types")).toEqual([
    expect.stringContaining("runs in a script or a workflow"),
  ]);
  expect(gapsWith("onlyBuiltDependencies:\n  - wrangler")).toEqual([]);
});

test("a hostile text takes no long time", () => {
  const start = performance.now();
  for (const part of [
    "-x wrangler ",
    "sudo -x ",
    "npm add ",
    "npm ",
    "wrangler ",
    "a_",
    "aB",
    "`",
    "`wrangler a",
    "x= ",
    "[ ",
    "timeout ",
  ]) {
    const text = part.repeat(100_000 / part.length);
    isRunIn(text, names);
  }
  expect(performance.now() - start).toBeLessThan(2_000);
});
