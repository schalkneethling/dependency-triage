import { readFileSync } from "node:fs";
import { basename, join, matchesGlob, posix } from "node:path";
import { listOf, readYaml, type Yaml } from "./yaml-blocks.ts";

// Works out which commands a check runs. A workflow often starts only `pnpm check`, and the tool that
// an update changes is many scripts further. A step that this cannot follow for certain stays as it
// is and is marked, so that a reader sees where the trail ends. It is better to miss a command than to name one
// that does not run, or whose failure nobody would see.

const MAX_COMMANDS = 60;
const MAX_LENGTH = 200;
// How many scripts are followed for one check, because scripts can start each other many times.
const MAX_SCRIPTS = 500;

interface Word {
  /** As it was written, with its quotes. */
  raw: string;
  value: string;
}

export interface Command {
  /** The folder where it runs. The root of the project is an empty text. */
  folder: string;
  text: string;
  /** The condition of its step. */
  onlyIf?: string;
  /** A file of the project that gets the name of the script, and almost certainly runs it. */
  through?: string;
  /** Set for a text of which a part may not run, or can fail without a failed check. */
  isUnclear?: boolean;
}

/** Thrown for something that this does not know, so the text of the step or script stays as it is. */
class NotFollowed extends Error {}

/** Thrown for scripts that start each other forever, so nothing behind them runs. */
class Endless extends Error {}

export interface NamedCheck {
  name: string;
  /** The path of the workflow file whose run made the check. */
  workflow: string;
}

/** Finds the commands of each check, from the job in its workflow that has its name. */
export function commandsOfChecks(
  checks: NamedCheck[],
  { root, files }: { root: string; files: string[] },
): Map<string, Command[]> {
  const project = createProject(root, files);
  const jobs = new Map<string, Job[]>();
  const found = new Map<string, Command[]>();
  for (const { name, workflow } of checks) {
    if (!jobs.has(workflow)) {
      jobs.set(workflow, jobsOf(readYaml(project.read(workflow) ?? "")));
    }
    const [job, other] = jobs.get(workflow)!.filter((candidate) => hasName(candidate, name));
    if (job && !other) {
      const commands = follow(job, project);
      if (commands.length > 0) {
        found.set(name, commands);
      }
    }
  }
  return found;
}

// ---------------------------------------------------------------------------
// Workflows
// ---------------------------------------------------------------------------

interface Job {
  /** The parts of the name between its expressions, which are known only when the job runs. */
  parts: string[];
  /** Whether GitHub adds the values of the matrix to the name. */
  hasValues: boolean;
  /** Whether a step without a `shell` runs in Bash, which stops when a command fails. */
  isUnix: boolean;
  /** Whether a value of the matrix is not known, or can join commands. */
  hasShellInMatrix: boolean;
  steps: Map<string, Yaml>[];
  /** The defaults of the job, and then those of the workflow. */
  defaults: (Yaml | undefined)[];
}

const get = (value: Yaml | null | undefined, ...keys: string[]): Yaml | undefined =>
  keys.reduce<Yaml | undefined>(
    (inner, key) => (inner instanceof Map ? inner.get(key) : undefined),
    value ?? undefined,
  );

function jobsOf(workflow: Yaml | null): Job[] {
  const jobs = get(workflow, "jobs");
  return [...(jobs instanceof Map ? jobs : [])].flatMap(([id, job]) => {
    const steps = get(job, "steps");
    // A job without steps is one of another workflow.
    if (!Array.isArray(steps) || canFail(job)) {
      return [];
    }
    const own = get(job, "name");
    const name = typeof own === "string" && own !== "" ? own : id;
    const hasValues = name === id && get(job, "strategy", "matrix") !== undefined;
    const parts = name.split(/\$\{\{.*?\}\}/);
    if (name.length > MAX_LENGTH || parts.every((part) => part.trim() === "")) {
      return []; // only an expression, which can be the name of any check
    }
    return [
      {
        parts,
        hasValues,
        isUnix: isUnix(job),
        hasShellInMatrix: /[|&;<>`"'\n]|\$[({]/.test(textOf(get(job, "strategy", "matrix"))),
        steps: steps.filter((step) => step instanceof Map),
        defaults: [get(job, "defaults", "run"), get(workflow, "defaults", "run")],
      },
    ];
  });
}

/** Whether a check stays green when the job or the step fails. */
const canFail = (from: Yaml) => (get(from, "continue-on-error") ?? "false") !== "false";

function hasName({ parts, hasValues }: Job, name: string): boolean {
  const [first, ...others] = parts as [string, ...string[]];
  if (!name.startsWith(first)) {
    return false;
  }
  const rest = name.slice(first.length);
  const last = others.pop();
  if (last === undefined) {
    return rest === "" || (hasValues && /^ \(.*\)$/.test(rest));
  }
  let from = 0;
  for (const part of others) {
    const at = rest.indexOf(part, from);
    if (at === -1) {
      return false;
    }
    from = at + part.length;
  }
  return rest.length >= from + last.length && rest.endsWith(last);
}

/** On Windows, PowerShell hides that a command failed when another one follows it. */
function isUnix(job: Yaml): boolean {
  const runsOn = textOf(get(job, "runs-on"));
  const systems = /^\$\{\{\s*matrix\.[\w-]+\s*\}\}$/.test(runsOn)
    ? textOf(get(job, "strategy", "matrix"))
    : runsOn;
  return /ubuntu|linux|macos/i.test(systems) && !/\bwin|\$\{\{/i.test(systems);
}

const textOf = (value: Yaml | undefined): string =>
  value === undefined || typeof value === "string"
    ? (value ?? "")
    : [...value.values()].map(textOf).join(" ");

function follow({ steps, defaults, isUnix, hasShellInMatrix }: Job, project: Project): Command[] {
  const follower = createFollower(project);
  const commands = steps.flatMap((step) => {
    const run = step.get("run");
    if (typeof run !== "string" || canFail(step)) {
      return [];
    }
    const setting = (key: string) =>
      [step, ...defaults].map((from) => get(from, key)).find((value) => typeof value === "string");
    const shell = setting("shell") ?? (isUnix ? "bash" : "");
    const place = setting("working-directory") ?? ".";
    const folder = enter("", place);
    const isFollowed =
      folder !== null &&
      ["bash", "sh"].includes(shell) &&
      !(hasShellInMatrix && /\$\{\{\s*matrix\./.test(run));
    const condition = step.get("if");
    const found = isFollowed
      ? follower.runLines(run, folder)
      : [{ folder: folder ?? place, text: onOneLine(run), isUnclear: true }];
    return typeof condition === "string" && condition !== ""
      ? found.map((command) => ({ ...command, onlyIf: shorten(onOneLine(condition)) }))
      : found;
  });
  const short = commands.map((command) => ({ ...command, text: shorten(command.text) }));
  return [...new Map(short.map((command) => [JSON.stringify(command), command])).values()].slice(
    0,
    MAX_COMMANDS,
  );
}

/**
 * Writes commands in a short form for a model: those with the same condition are together, and a
 * command that runs in many folders is there once.
 */
export function groupCommands(commands: Command[]) {
  const groups = Map.groupBy(commands, ({ onlyIf, through, isUnclear }) =>
    JSON.stringify([onlyIf, through, isUnclear]),
  );
  return [...groups.values()].map((group) => {
    const { onlyIf, through, isUnclear } = group[0]!;
    return {
      ...(onlyIf !== undefined && { onlyIf }),
      ...(through !== undefined && { through }),
      [isUnclear ? "notFollowed" : "commands"]: [...Map.groupBy(group, ({ text }) => text)].map(
        ([text, places]) => {
          const folders = places.map(({ folder }) => folder || ".");
          return folders.join() === "." ? text : `${text} (in ${folders.join(", ")})`;
        },
      ),
    };
  });
}

const onOneLine = (text: string) =>
  text
    .trimStart()
    .slice(0, 2 * MAX_LENGTH)
    .trim()
    .replace(/\s*\n\s*/g, " ⏎ ");
const shorten = (text: string) =>
  text.length > MAX_LENGTH ? `${text.slice(0, MAX_LENGTH - 1).toWellFormed()}…` : text;

/** The folder that a path leads to, or null when that is not a known folder of the project. */
function enter(folder: string, path: string): string | null {
  if (/^[/-]|[$~*?`\\]/.test(path)) {
    return null;
  }
  const to = posix.join(folder, path).replace(/\/$/, "");
  return to === ".." || to.startsWith("../") ? null : to === "." ? "" : to;
}

// ---------------------------------------------------------------------------
// The shell
// ---------------------------------------------------------------------------

// What decides at run time which commands run, what hides that one failed, and what changes the
// folder, the names of commands, or the shell.
const CONTROL = new Set(
  `! . : [[ { } alias builtin case command do done elif else esac eval exec exit fi for function if
  popd pushd return select shopt source then time trap unalias until while`.split(/\s+/),
);
const MAX_SHELL_LENGTH = 20_000;
// GitHub puts the value into the line before the shell reads it, so it can hold `|| true`, or a quote
// that ends a text. The values of a matrix are in the workflow. Of the others, only those are here
// that nobody can choose freely, unlike a title, the name of a branch, or a folder of a runner.
const IS_PLAIN_VALUE =
  /^\$\{\{\s*(?:matrix\.[\w.-]+|github\.(?:actor|event_name|repository|repository_owner|run_attempt|run_id|run_number|sha)|runner\.(?:arch|os))\s*\}\}$/;

/**
 * Whether the lines of a text do not stand on their own, so that nothing in it can be followed. The
 * text of a command is not looked at, only what stands outside quotes at the start of each one.
 */
function hasControl(text: string): boolean {
  if (text.length > MAX_SHELL_LENGTH) {
    return true;
  }
  return text.split("\n").some((line) => {
    if (line.trimStart().startsWith("#")) {
      return false;
    }
    const bare = line.replace(/\$\{\{.*?\}\}/g, "x").replace(/\\.|'[^']*'|"(?:\\.|[^"\\])*"/g, "x");
    const count = (character: string) => bare.split(character).length - 1;
    return (
      /["'\\]|<<|(?:&&|\|)\s*(?:#.*)?$/.test(bare) ||
      count("(") !== count(")") ||
      count("`") % 2 === 1 ||
      bare.split(/[;&|()]/).some((part) => {
        const [first = "", ...others] = part.trim().split(/\s+/);
        return (
          CONTROL.has(first) || (first === "set" && others.some((word) => word.startsWith("+")))
        );
      })
    );
  });
}

/**
 * Splits a line into the lists that a semicolon separates, and each list into the commands that `&&`
 * joins. Throws for anything else that joins commands, and for a command inside another one.
 */
function parseLine(line: string): Word[][][] {
  if ([...line.matchAll(/\$\{\{.*?\}\}/g)].some(([text]) => !IS_PLAIN_VALUE.test(text))) {
    throw new NotFollowed();
  }
  const lists: Word[][][] = [[[]]];
  let word: Word | null = null;
  const add = (raw: string, value: string) => {
    word = { raw: (word?.raw ?? "") + raw, value: (word?.value ?? "") + value };
  };
  const endWord = () => {
    if (word) {
      lists.at(-1)!.at(-1)!.push(word);
    }
    word = null;
  };
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index]!;
    if (character === "'" || character === '"') {
      let end = index + 1;
      while (end < line.length && line[end] !== character) {
        end += character === '"' && line[end] === "\\" ? 2 : 1;
      }
      const text = line.slice(index + 1, end);
      if (end >= line.length || (character === '"' && /`|\$\(/.test(text))) {
        throw new NotFollowed();
      }
      add(line.slice(index, end + 1), text);
      index = end;
    } else if (line.startsWith("${", index)) {
      // GitHub puts in the value of `${{ name }}` before the shell runs.
      const close = line.startsWith("${{", index) ? "}}" : "}";
      const end = line.indexOf(close, index);
      if (end === -1) {
        throw new NotFollowed();
      }
      const text = line.slice(index, end + close.length);
      add(text, text);
      index += text.length - 1;
    } else if (character === "\\") {
      add(line.slice(index, index + 2), line[index + 1] ?? "");
      index += 1;
    } else if (/\s/.test(character)) {
      endWord();
    } else if (character === "#" && !word) {
      break;
    } else if (character === "&" && line[index + 1] === "&") {
      endWord();
      lists.at(-1)!.push([]);
      index += 1;
    } else if (character === ";") {
      endWord();
      lists.push([[]]);
    } else if (
      /[|&(){}`]/.test(character) &&
      // Such as 2>&1.
      !(character === "&" && line[index - 1] === ">")
    ) {
      throw new NotFollowed();
    } else {
      add(character, character);
    }
  }
  endWord();
  return lists
    .map((list) => list.filter((words) => words.length > 0))
    .filter((list) => list.length > 0);
}

// ---------------------------------------------------------------------------
// The project
// ---------------------------------------------------------------------------

type Project = ReturnType<typeof createProject>;

function createProject(root: string, files: string[]) {
  const listed = new Set(files);
  const manifests = new Map<string, Record<string, unknown>>();
  const workspaces = new Map<string, { root: string; packages: string[] }>();
  const folders = files
    .filter((file) => basename(file) === "package.json")
    .map((file) => posix.dirname(file).replace(/^\.$/, ""))
    .sort();
  const read = (path: string): string | null => {
    try {
      return listed.has(path) ? readFileSync(join(root, path), "utf8") : null;
    } catch {
      return null;
    }
  };
  const inFolder = (folder: string, name: string) => (folder === "" ? name : `${folder}/${name}`);
  function manifestOf(folder: string): Record<string, unknown> {
    const known = manifests.get(folder);
    if (known) {
      return known;
    }
    let manifest: Record<string, unknown> = {};
    try {
      const json: unknown = JSON.parse(read(inFolder(folder, "package.json")) ?? "{}");
      if (typeof json === "object" && json !== null) {
        manifest = { ...json };
      }
    } catch {
      // A manifest that is no JSON has no scripts.
    }
    manifests.set(folder, manifest);
    return manifest;
  }
  const field = (value: unknown, key: string): unknown =>
    typeof value === "object" && value !== null && Object.hasOwn(value, key)
      ? (value as Record<string, unknown>)[key]
      : undefined;

  /** The patterns of a workspace in a folder, or null when the folder has none. */
  function patternsOf(folder: string, isPnpm: boolean): string[] | null {
    const source = read(inFolder(folder, "pnpm-workspace.yaml"));
    const patterns = source === null ? [] : listOf(get(readYaml(source), "packages"));
    if (isPnpm || patterns.length > 0) {
      return source === null ? null : patterns;
    }
    const own = field(manifestOf(folder), "workspaces");
    const list = Array.isArray(own) ? own : field(own, "packages");
    return Array.isArray(list) ? list.filter((item) => typeof item === "string") : null;
  }

  return {
    read,
    script(folder: string, name: string): string | undefined {
      const script = field(field(manifestOf(folder), "scripts"), name);
      return typeof script === "string" ? script : undefined;
    },
    nameOf(folder: string): string {
      const name = field(manifestOf(folder), "name");
      return typeof name === "string" ? name : "";
    },
    /** The nearest workspace: its folder, and those of its packages without the root. */
    workspace(from: string, isPnpm: boolean): { root: string; packages: string[] } {
      for (let root = from; ; root = posix.dirname(root).replace(/^\.$/, "")) {
        const key = JSON.stringify([root, isPnpm]);
        const known = workspaces.get(key);
        if (known) {
          return known;
        }
        const patterns = patternsOf(root, isPnpm);
        if (patterns) {
          const isMatch = (path: string, pattern: string) =>
            matchesGlob(path, posix.join(root, pattern));
          const packages = folders.filter(
            (path) =>
              path !== root &&
              patterns.some((pattern) => !pattern.startsWith("!") && isMatch(path, pattern)) &&
              !patterns.some(
                (pattern) => pattern.startsWith("!") && isMatch(path, pattern.slice(1)),
              ),
          );
          workspaces.set(key, { root, packages });
          return { root, packages };
        }
        if (root === "") {
          throw new NotFollowed();
        }
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Package managers
// ---------------------------------------------------------------------------

// `pnpm --help` of version 12.30.1 lists these with their aliases. pnpm runs its own command, and not
// a script with the same name.
const PNPM_COMMANDS = new Set(
  `access add adduser approve-builds audit bin bugs c cache cat-file cat-index change ci clean
  clean-install completion config create dedupe deploy deprecate dislink dist-tag dist-tags dlx docs
  doctor edit env fetch find find-hash get help home i ic ignored-builds import info init install
  install-clean install-test issues it la lane licences licenses link list ll ln login logout ls m
  multi outdated owner owners pack pack-app patch patch-commit patch-remove peers ping pipeline pkg
  pm prefix profile prune publish purge rb rebuild recursive remove repo restart rm root rt runtime s
  sbom se search self-update set set-script setup shim show ss stage star stars start stop store
  tasks team token un undeprecate uni uninstall unlink unpublish unstar up update upgrade v version
  view whoami why with xmas`.split(/\s+/),
);

// These prepare the job or move files, and say nothing about what the check tests.
const IS_PREPARATION =
  /^(?:(?:pnpm|npm|yarn|bun|vp) (?:install|i|ci)(?: |$)|yarn$|(?:sudo )?apt(?:-get)? |(?:corepack|echo|export|set|mkdir|cp|mv|rm|tar|git)(?: |$))/;

const STARTS_SCRIPTS = /["'`](?:pnpm|npm|yarn|bun|vp|vpr)[\s"'`]/;
// Without one of these, the file ends without an error when a script fails. A fixed exit code can also
// be for a wrong call of the file.
const PASSES_ON_FAILURE =
  /\bprocess\.exitCode\s*(?:\|\||\?\?)?=(?!=|\s*0\b)|\bprocess\.exit\(\s*[^\s\d)]|\bexec(?:File)?Sync\(/;

interface Selection {
  /** The words after the options. */
  rest: Word[];
  folders: string[];
}

function createFollower(project: Project) {
  let count = 0;

  /** Follows the lines of a step. The shell stops at the first one that fails. */
  function runLines(text: string, start: string): Command[] {
    const whole = text.replace(/\\\n/g, "");
    if (hasControl(whole)) {
      return [{ folder: start, text: onOneLine(text), isUnclear: true }];
    }
    const lines = whole
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "" && !line.startsWith("#"));
    const commands: Command[] = [];
    let folder: string | null = start;
    for (const [index, line] of lines.entries()) {
      const before = commands.length;
      try {
        const lists = parseLine(line);
        for (const [at, list] of lists.entries()) {
          const isLast = index === lines.length - 1 && at === lists.length - 1;
          // Bash goes on when a command before the last `&&` of a list fails.
          if (folder === null || (list.length > 1 && !isLast)) {
            throw new NotFollowed();
          }
          const ran = runList(list, folder, new Set());
          commands.push(...ran.commands);
          folder = ran.folder;
        }
      } catch (error) {
        if (!(error instanceof NotFollowed || error instanceof Endless)) {
          throw error;
        }
        commands.splice(before, Infinity, { folder: folder ?? "", text: line, isUnclear: true });
        folder = /\bcd\b/.test(line) ? null : folder;
      }
    }
    return commands;
  }

  function runList(list: Word[][], start: string, stack: Set<string>) {
    let folder = start;
    const commands: Command[] = [];
    for (const words of list) {
      if (words[0]!.value === "cd") {
        const to = words.length === 2 ? enter(folder, words[1]!.value) : null;
        if (to === null) {
          throw new NotFollowed();
        }
        folder = to;
      } else {
        commands.push(...runCommand(words, folder, stack));
      }
    }
    return { commands, folder };
  }

  function runScript(folder: string, name: string, args: Word[], stack: Set<string>): Command[] {
    const id = JSON.stringify([folder, name]);
    if (stack.has(id)) {
      throw new Endless();
    }
    count += 1;
    if (count > MAX_SCRIPTS) {
      return [];
    }
    const text = [project.script(folder, name)!, ...args.map(({ raw }) => raw)].join(" ");
    try {
      const lists = hasControl(text) || text.trim().includes("\n") ? [] : parseLine(text);
      // The shell of a script goes on after a command that fails before a semicolon or a new line.
      if (lists.length !== 1) {
        throw new NotFollowed();
      }
      return runList(lists[0]!, folder, new Set([...stack, id])).commands;
    } catch (error) {
      if (!(error instanceof NotFollowed)) {
        throw error;
      }
      return [{ folder, text: onOneLine(text), isUnclear: true }];
    }
  }

  function runCommand(all: Word[], folder: string, stack: Set<string>): Command[] {
    const isSetting = ({ value }: Word) => /^[a-z_]\w*=/i.test(value);
    const start = all[0]!.value === "cross-env" || all[0]!.value === "env" ? 1 : 0;
    const from = all.findIndex((word, index) => index >= start && !isSetting(word));
    const words = from === -1 ? [] : all.slice(from);
    const text = words.map(({ raw }) => raw).join(" ");
    if (words.length === 0 || IS_PREPARATION.test(text)) {
      return [];
    }
    try {
      return runTool(words, folder, stack);
    } catch (error) {
      if (!(error instanceof NotFollowed)) {
        throw error;
      }
      return [{ folder, text }];
    }
  }

  /** Throws when the command starts no script that is known. */
  function runTool([tool, ...words]: Word[], folder: string, stack: Set<string>): Command[] {
    const scriptIn = (folders: string[], [name, ...args]: Word[]) => {
      const own = folders.filter((path) => name && project.script(path, name.value) !== undefined);
      if (own.length === 0) {
        throw new NotFollowed();
      }
      return own.flatMap((path) => runScript(path, name!.value, args, stack));
    };
    const [first] = words;
    switch (tool!.value) {
      case "pnpm": {
        const before = select(words, folder, true);
        const [command, ...after] = before.rest;
        if (command?.value === "run") {
          // The options of pnpm can stand before and after its command.
          const isBefore = before.rest.length < words.length;
          const inner = select(after, folder, true);
          if (isBefore && inner.isSelected) {
            throw new NotFollowed();
          }
          return scriptIn(inner.isSelected ? inner.folders : before.folders, inner.rest);
        }
        if (command?.value === "exec") {
          return runIn(before.folders, after, stack);
        }
        if (command && ["t", "tst"].includes(command.value)) {
          return scriptIn(before.folders, [{ raw: "test", value: "test" }, ...after]);
        }
        if (command && PNPM_COMMANDS.has(command.value)) {
          throw new NotFollowed();
        }
        return scriptIn(before.folders, before.rest);
      }
      case "vp":
      case "vpr": {
        if (tool!.value === "vp" && first?.value === "exec") {
          return runIn([folder], words.slice(1), stack);
        }
        if (tool!.value === "vp" && first?.value !== "run") {
          throw new NotFollowed();
        }
        const { folders, rest } = select(
          tool!.value === "vp" ? words.slice(1) : words,
          folder,
          false,
        );
        return scriptIn(folders, rest);
      }
      case "npm": {
        const isRun = first?.value === "run" || first?.value === "run-script";
        if (!isRun && first?.value !== "test" && first?.value !== "t") {
          throw new NotFollowed();
        }
        const [name, ...after] = isRun
          ? words.slice(1)
          : [{ raw: "test", value: "test" }, ...words.slice(1)];
        const end = after.findIndex(({ value }) => value === "--");
        const own = end === -1 ? after : after.slice(0, end);
        const options = own.filter(({ value }) => value.startsWith("-"));
        if (options.some(({ value }) => !["--if-present", "--silent", "-s"].includes(value))) {
          throw new NotFollowed();
        }
        const args = [
          ...own.filter((word) => !options.includes(word)),
          ...(end === -1 ? [] : after.slice(end + 1)),
        ];
        return scriptIn([folder], name ? [name, ...args] : []);
      }
      case "yarn":
        if (first?.value === "run" || first?.value === "test") {
          return scriptIn([folder], first.value === "run" ? words.slice(1) : words);
        }
        throw new NotFollowed();
      case "bun":
        if (first?.value === "run") {
          return scriptIn([folder], words.slice(1));
        }
        throw new NotFollowed();
      case "node": {
        if (first?.value === "--run") {
          const [name, ...after] = words.slice(1);
          return scriptIn(
            [folder],
            name ? [name, ...after.slice(Number(after[0]?.value === "--"))] : [],
          );
        }
        return runRunner(words, folder, stack);
      }
      default:
        throw new NotFollowed();
    }
  }

  /**
   * Follows a file of the project that gets the names of scripts, as in `node each.mjs lint test`.
   * What the file does with them is almost certain when it also passes on a failure, so each command
   * names the file.
   */
  function runRunner([file, ...names]: Word[], folder: string, stack: Set<string>): Command[] {
    const path = file ? enter(folder, file.value) : null;
    const source = path === null ? "" : (project.read(path) ?? "");
    if (
      path === null ||
      names.length < 2 ||
      names.some(({ value }) => project.script(folder, value) === undefined) ||
      !STARTS_SCRIPTS.test(source) ||
      !PASSES_ON_FAILURE.test(source)
    ) {
      throw new NotFollowed();
    }
    return names
      .flatMap(({ value }) => runScript(folder, value, [], stack))
      .map((command) => ({ through: path, ...command }));
  }

  const runIn = (folders: string[], words: Word[], stack: Set<string>) => {
    if (words.length === 0 || words[0]!.value.startsWith("-")) {
      throw new NotFollowed();
    }
    return folders.flatMap((path) => runCommand(words, path, stack));
  };

  /** Reads the options before a command or a script, which say in which packages it runs. */
  function select(
    words: Word[],
    start: string,
    isPnpm: boolean,
  ): Selection & { isSelected: boolean } {
    let folder = start;
    const flags = new Set<string>();
    const filters: string[] = [];
    let at = 0;
    for (; words[at]?.value.startsWith("-"); at += 1) {
      const [option, inline] = words[at]!.value.split(/=(.*)/s) as [string, string?];
      const isFolder = isPnpm && /^(?:--dir|-C)$/.test(option);
      if (isFolder || /^(?:--filter|-F)$/.test(option)) {
        const value = inline ?? words[(at += 1)]?.value;
        const to = isFolder && value !== undefined ? enter(folder, value) : folder;
        if (value === undefined || to === null) {
          throw new NotFollowed();
        }
        folder = to;
        filters.push(...(isFolder ? [] : [value]));
      } else if (/^(?:--recursive|-r)$/.test(option)) {
        flags.add("recursive");
      } else if (/^(?:--workspace-root|-w)$/.test(option)) {
        flags.add("root");
      } else if (isPnpm && option === "--include-workspace-root") {
        flags.add("with root");
      } else if (
        !/^(?:--(?:if-present|silent|stream|parallel|no-bail|bail|sequential|aggregate-output|no-cache|cache|verbose)|-[sv])$/.test(
          words[at]!.value,
        ) &&
        !/^--(?:workspace-concurrency|concurrency-limit|reporter|log)=/.test(words[at]!.value)
      ) {
        throw new NotFollowed();
      }
    }
    const rest = words.slice(at);
    if (filters.length === 0 && flags.size === 0) {
      return { rest, folders: [folder], isSelected: folder !== start };
    }
    const { root, packages } = project.workspace(folder, isPnpm);
    if (filters.length > 0) {
      const found = filters.map((filter) => findPackages(filter, folder, root, packages));
      const folders = [root, ...packages].filter((path) =>
        found.some((paths) => paths.includes(path)),
      );
      return { rest, folders, isSelected: true };
    }
    const hasRoot = !isPnpm || flags.has("with root");
    const folders = flags.has("recursive") ? [...(hasRoot ? [root] : []), ...packages] : [root];
    return { rest, folders, isSelected: true };
  }

  /** Finds the packages of a filter. Only a name, a pattern for names, and a folder are known. */
  function findPackages(filter: string, folder: string, root: string, packages: string[]) {
    const found = /\.{3}|[!^{}[\]]/.test(filter)
      ? []
      : filter.startsWith("./")
        ? packages.filter((path) => matchesGlob(path, posix.join(folder, filter)))
        : filter.includes("*")
          ? packages.filter((path) => matchesGlob(project.nameOf(path), filter))
          : [root, ...packages].filter((path) => project.nameOf(path) === filter);
    if (found.length === 0) {
      throw new NotFollowed();
    }
    return found;
  }

  return { runLines };
}
