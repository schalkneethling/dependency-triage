import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type { Release } from "./core/release-notes.ts";
import { fields, type Fitting, matches, type Schema } from "./core/schema.ts";

// The three tools that a text model can call. A model that read an injected instruction can call
// them with anything, so each one checks its input itself. They only read, and only what they were
// created with. A test fails when this file or one that it imports can reach the network, a program,
// or the environment.

const MAX_LINES = 80;
const MAX_MATCHES = 40;
// A minified line or a very long release note would use up the budget.
const MAX_LINE_LENGTH = 300;
const MAX_SEARCH_LENGTH = 300;
const MAX_NOTES_LENGTH = 20_000;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_PROJECT_BYTES = 64 * 1024 * 1024;
const MAX_OTHER_FILES = 20;
const MIN_NAME_LENGTH = 3;
// One conversation is about at most 8 release notes, so this is about 5 names for each.
const MAX_NAMES = 40;

const define = <const P extends Record<string, Schema>>(
  name: string,
  description: string,
  properties: P,
) => ({ name, description, parameters: fields(properties) });

const readFile = define(
  "read_file",
  `Read a range of lines from one file of the project. Call this to confirm how the updated package is used at a line that search_code found. Only paths in the file list are allowed, and at most ${MAX_LINES} lines in each call.`,
  {
    path: { type: "string", description: "A path from the file list, such as src/app.js" },
    start_line: { type: "integer", description: "The first line to read, counting from 1" },
    end_line: {
      type: "integer",
      description: `The last line to read, at most start_line + ${MAX_LINES - 1}`,
    },
  },
);
const searchCode = define(
  "search_code",
  `Search the listed files for a fixed text, which is never a regular expression. Call this to find where a name from a release note is used. Returns at most ${MAX_MATCHES} matches as path:line: text. A search of every listed file also names the other files of the project that have the text.`,
  {
    text: {
      type: "string",
      description: `The exact text to find, in one line of at most ${MAX_SEARCH_LENGTH} characters`,
    },
    paths: {
      type: "array",
      items: { type: "string" },
      description: "Paths from the file list. An empty array searches every listed file",
    },
    ignore_case: { type: "boolean", description: "Whether A and a are the same" },
  },
);
const readReleaseNotes = define(
  "read_release_notes",
  "Return the release notes of one version of a package, which were already fetched. Call this to read a whole release note and those around it.",
  {
    package: { type: "string", description: "The name of the package, such as @scope/name" },
    version: { type: "string", description: "The version, such as 3.0.0" },
  },
);

/** The same for every package, so that a provider can cache them. */
export const toolDefinitions = [readFile, searchCode, readReleaseNotes];

/** A problem that the model can do something about, so its text goes back to the model. */
class Refusal extends Error {}

type Input<Definition extends { parameters: Schema }> = Fitting<Definition["parameters"]>;

/** Which files have a text, and which files and folders were not searched. */
interface Places {
  found: string[];
  unread: string[];
  folders?: string[];
}

/**
 * Creates a search of whole files that gives only their paths. It reads each file once, so all the
 * conversations of a review can share it.
 */
export function createProjectSearch(root: string, maxBytes = MAX_PROJECT_BYTES) {
  const texts = new Map<string, string | null>();
  let bytes = 0;
  const read = (path: string) => {
    try {
      const text = readText(resolve(root), path, Math.min(MAX_FILE_BYTES, maxBytes - bytes));
      bytes += Buffer.byteLength(text);
      return text;
    } catch {
      return null;
    }
  };
  return (files: string[], text: string, ignoreCase: boolean): Places => {
    const fold = (value: string) => (ignoreCase ? value.toLowerCase() : value);
    const wanted = fold(text);
    const places: Places = { found: [], unread: [] };
    for (const path of files) {
      if (!texts.has(path)) {
        texts.set(path, read(path));
      }
      const content = texts.get(path) ?? null;
      if (content === null) {
        places.unread.push(path);
      } else if (fold(content).includes(wanted)) {
        places.found.push(path);
      }
    }
    return places;
  };
}

/**
 * Creates the tools for one package. `files` are the only ones that they can read. `searchOthers`
 * says which other files of the project have a text, and the model gets only their paths.
 */
export function createTools({
  root,
  files,
  releases,
  searchOthers,
}: {
  root: string;
  files: string[];
  releases: Release[];
  searchOthers?: (text: string, ignoreCase: boolean) => Places;
}) {
  const listed = new Set(files);
  const texts = new Map<string, string[]>();
  const shown = new Map<string, Set<number>>();
  const searched = new Map<string, Set<string>>();
  /** What the rest of the project was searched for. */
  const names = new Set<string>();

  /** Reads the lines of a listed file. Each file is read once, so all results fit together. */
  function linesOf(path: string): string[] {
    if (!listed.has(path)) {
      throw new Refusal(`${JSON.stringify(path)} is not in the file list`);
    }
    const lines = texts.get(path) ?? readText(resolve(root), path).split(/\r?\n/);
    texts.set(path, lines);
    return lines;
  }

  /**
   * Whether the rest of the project may be searched for a text. Without a limit, a model that follows
   * an injected instruction could find out what is in a file, one character after the other.
   */
  function maySearchOthers(text: string): boolean {
    const name = text.toLowerCase();
    if (name.length < MIN_NAME_LENGTH || (names.size === MAX_NAMES && !names.has(name))) {
      return false;
    }
    names.add(name);
    return true;
  }

  function isReadable(path: string): boolean {
    try {
      linesOf(path);
      return true;
    } catch {
      return false;
    }
  }

  function show(path: string, number: number, text: string): string {
    shown.set(path, (shown.get(path) ?? new Set()).add(number));
    return `${number}: ${text}`;
  }

  const handlers = {
    [readFile.name](input: Input<typeof readFile>) {
      const { path, start_line: start, end_line: end } = input;
      if (start < 1 || end < start) {
        throw new Refusal("start_line must be 1 or higher, and end_line not lower than start_line");
      }
      if (end - start + 1 > MAX_LINES) {
        throw new Refusal(`at most ${MAX_LINES} lines can be read in one call`);
      }
      const lines = linesOf(path);
      return (
        lines
          .slice(start - 1, end)
          .map((line, index) => show(path, start + index, cut(line)))
          .join("\n") || `the file has only ${lines.length} lines`
      );
    },

    [searchCode.name]({ text, paths, ignore_case: ignoreCase }: Input<typeof searchCode>) {
      if (text === "" || text.length > MAX_SEARCH_LENGTH || /[\r\n]/.test(text)) {
        throw new Refusal(
          `text must be a part of one line, with at most ${MAX_SEARCH_LENGTH} characters`,
        );
      }
      const targets = new Set(paths.length > 0 ? paths : files);
      const foreign = [...targets].find((path) => !listed.has(path));
      if (foreign !== undefined) {
        throw new Refusal(`${JSON.stringify(foreign)} is not in the file list`);
      }
      const fold = (value: string) => (ignoreCase ? value.toLowerCase() : value);
      const wanted = fold(text);
      const matches: string[] = [];
      const unread: string[] = [];
      let isCut = false;
      for (const path of targets) {
        let lines: string[];
        try {
          lines = linesOf(path);
        } catch (error) {
          unread.push(`not searched: ${messageOf(error)}`);
          continue;
        }
        let isWhole = true;
        for (const [index, line] of lines.entries()) {
          const at = fold(line).indexOf(wanted);
          if (at === -1) {
            continue;
          }
          if (matches.length === MAX_MATCHES) {
            isCut = true;
            isWhole = false;
            break;
          }
          const start = ignoreCase ? unfoldedIndex(line, at) : at;
          matches.push(`${path}:${show(path, index + 1, cut(line, start))}`);
        }
        if (isWhole) {
          searched.set(text, (searched.get(text) ?? new Set()).add(path));
        }
      }
      return [
        ...(matches.length > 0 ? matches : ["no matches"]),
        ...(isCut ? [`there are more matches than these ${MAX_MATCHES}`] : []),
        ...unread,
        ...(searchOthers && files.every((path) => targets.has(path))
          ? maySearchOthers(text)
            ? describePlaces(searchOthers(text, ignoreCase))
            : [
                `the other files of the project were not searched, because the text has fewer than ${MIN_NAME_LENGTH} characters, or you already searched them for ${MAX_NAMES} texts`,
              ]
          : []),
      ].join("\n");
    },

    [readReleaseNotes.name](input: Input<typeof readReleaseNotes>) {
      const release = releases.find(
        (entry) => entry.package === input.package && entry.version === input.version,
      );
      if (!release) {
        throw new Refusal("no release notes were fetched for this package and version");
      }
      const notes = release.items.map(({ heading, text }, index) => {
        const isNew = heading !== "" && heading !== release.items[index - 1]?.heading;
        return `${isNew ? `\n## ${heading}\n\n` : ""}- ${text}`;
      });
      const text = [`# ${release.package} ${release.version}\n`, ...notes].join("\n");
      return text.length > MAX_NOTES_LENGTH
        ? `${text.slice(0, MAX_NOTES_LENGTH).toWellFormed()}\n(the rest is too long to show)`
        : text;
    },
  };

  return {
    definitions: toolDefinitions,
    /** Whether a tool showed this line to the model. */
    hasShown: (path: string, line: number) => shown.get(path)?.has(line) ?? false,
    /**
     * Whether the model searched every file of the list for this text, in one call or in more. A
     * model that looks for code often leaves out the manifest, so a manifest without the text counts
     * as searched.
     */
    hasSearched(text: string): boolean {
      const isWithout = (file: string) =>
        isReadable(file) &&
        !linesOf(file).some((line) => line.toLowerCase().includes(text.toLowerCase()));
      return (
        searched.has(text) &&
        files.every(
          (file) =>
            searched.get(text)!.has(file) || (basename(file) === "package.json" && isWithout(file)),
        )
      );
    },
    /** The files of the list that the tools refuse to read, such as one with a private key. */
    findUnreadable: () => files.filter((path) => !isReadable(path)),
    /** Runs a tool. It never throws, because the model needs a result for each call. */
    run(name: string, input: unknown): { text: string; isError: boolean } {
      const definition = toolDefinitions.find((tool) => tool.name === name);
      if (!definition) {
        return { text: "there is no tool with this name", isError: true };
      }
      if (!matches(definition.parameters, input)) {
        return { text: "the input does not fit the parameters of the tool", isError: true };
      }
      try {
        return { text: handlers[name]!(input as never), isError: false };
      } catch (error) {
        return { text: messageOf(error), isError: true };
      }
    },
  };
}

export type Tools = ReturnType<typeof createTools>;

/** Another error can quote a path outside the project, so the model gets only our own. */
const messageOf = (error: unknown) =>
  error instanceof Refusal ? error.message : "the tool failed";

// Text for people, which can name an option and never uses it.
const IS_TEXT = /\.(?:mdx?|txt|rst|adoc)$|(?:^|\/)(?:changelog|licen[cs]e|readme)[^/]*$/i;
const lastTexts = (paths: string[]) => [
  ...paths.filter((path) => !IS_TEXT.test(path)),
  ...paths.filter((path) => IS_TEXT.test(path)),
];

/** Says where else a text is, first the files that can use it. */
const describePlaces = ({ found, unread, folders = [] }: Places) => [
  found.length > 0
    ? `other files of the project have this text, and you cannot read them: ${listPaths(lastTexts(found))}`
    : unread.length + folders.length > 0
      ? "no other file that was searched has this text"
      : "no other file of the project has this text",
  ...(folders.length > 0 ? [`these folders were not searched: ${listPaths(folders)}`] : []),
  ...(unread.length > 0
    ? [
        `${unread.length} other ${unread.length === 1 ? "file was" : "files were"} not searched: ${listPaths(lastTexts(unread))}`,
      ]
    : []),
];

const listPaths = (paths: string[]) =>
  [
    ...paths.slice(0, MAX_OTHER_FILES),
    ...(paths.length > MAX_OTHER_FILES ? [`and ${paths.length - MAX_OTHER_FILES} more`] : []),
  ].join(", ");

/** Reads UTF-8, and also UTF-16 with a byte order mark, which some editors on Windows write. */
function decode(bytes: Buffer): string {
  const mark = bytes.subarray(0, 2).toString("hex");
  const encoding = { fffe: "utf-16le", feff: "utf-16be" }[mark];
  return encoding ? new TextDecoder(encoding).decode(bytes) : bytes.toString("utf8");
}

function readText(root: string, path: string, maxBytes = MAX_FILE_BYTES): string {
  const name = JSON.stringify(path);
  const address = join(root, path);
  // The list has no symlink. This looks again at each part of the path, because a link would lead
  // out of the project.
  if (path.split(/[\\/]/).some((part) => ["", ".", ".."].includes(part))) {
    throw new Refusal(`${name} is not a path inside the project`);
  }
  let text: string;
  try {
    if (realpathSync(address) !== join(realpathSync(root), path)) {
      throw new Refusal(`${name} is a symbolic link`);
    }
    // One descriptor, so the file that is checked is the file that is read. Without O_NONBLOCK,
    // opening a named pipe would wait for a program that writes to it.
    const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
    const descriptor = openSync(address, flags);
    try {
      const file = fstatSync(descriptor);
      if (!file.isFile() || file.size > maxBytes) {
        throw new Refusal(`${name} is not a file, or it is too large`);
      }
      text = decode(readFileSync(descriptor));
    } finally {
      closeSync(descriptor);
    }
  } catch (error) {
    throw error instanceof Refusal ? error : new Refusal(`${name} could not be read`);
  }
  if (/-----BEGIN [A-Z ]*PRIVATE KEY/.test(text)) {
    throw new Refusal(`${name} holds a private key`);
  }
  return text;
}

/** Finds the index in a line for one in its lowercase form, which is longer for a letter such as İ. */
function unfoldedIndex(line: string, index: number): number {
  let folded = 0;
  let unfolded = 0;
  for (const character of line) {
    if (folded >= index) {
      break;
    }
    folded += character.toLowerCase().length;
    unfolded += character.length;
  }
  return unfolded;
}

/** Shortens a long line to the part around an index. */
function cut(line: string, index = 0): string {
  if (line.length <= MAX_LINE_LENGTH) {
    return line;
  }
  const start = Math.max(0, Math.min(index - 100, line.length - MAX_LINE_LENGTH));
  const end = start + MAX_LINE_LENGTH;
  const part = line.slice(start, end).toWellFormed();
  return `${start > 0 ? "… " : ""}${part}${end < line.length ? " …" : ""}`;
}
