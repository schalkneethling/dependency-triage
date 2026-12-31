/**
 * dependency-map: a deterministic map of how a project uses its dependencies.
 *
 * For every declared package (or only the ones named with --packages) it reports:
 *   - where the package is declared (manifest, section, version range)
 *   - which files import it and which symbols they import
 *   - files that import it opaquely (default, namespace, or require), where member
 *     usage is NOT tracked and a targeted grep of those files is needed
 *   - config files and package.json scripts that appear to reference it, and where the
 *     bin names used to match those scripts came from: node_modules, the lockfile of npm or
 *     pnpm, or the list in known-commands.json
 *   - the local files that those config files load, and what could not be followed
 *   - WORKAROUND markers in the comments of code, stylesheets, HTML, shell
 *     scripts, YAML, TOML, Python, Ruby, Dockerfiles, and .npmrc
 *   - a usage fingerprint that changes when files or imported symbols change
 *
 * It also reports the files and folders it skipped, because usage in them is unknown.
 *
 * The script reads the current files on every run and writes nothing, so its output
 * cannot be stale. It has no dependencies and runs on Node.js 24, the version CI tests.
 *
 * Usage:
 *   node dependency-map.ts [--root <dir>] [--packages a,b,c] [--json] [--max-files <n>]
 *
 * How text is read: small lexers separate code from strings, comments, regular expressions,
 * and JSX text, so import text inside those is not usage. They are not full parsers. When one
 * cannot pair something up, such as a lone quote, it reads on as if that were code, because a
 * false "imported" costs a look at one file and a false "not imported" hides usage.
 *
 * Known limits:
 *   - Imports are found in JS/TS files, the script blocks of Vue/Svelte/Astro files, and
 *     the import, use, forward, and plugin rules of stylesheets. The markup and style
 *     blocks of Vue/Svelte/Astro files, and scripts in HTML files, are not searched for
 *     imports. Script blocks that are commented out are.
 *   - Dynamic specifiers such as import(variable), and usage that does not go through an
 *     import or require call, such as require.resolve, are not tracked. Neither are the
 *     unquoted specifiers of indented Sass.
 *   - An @types package is reported under its own name, which code does not import.
 *   - In the markup of Vue/Svelte/Astro files, text that looks like a comment counts as one.
 *     An HTML comment that mentions a script or style tag ends at that tag.
 *   - Files that use # comments are read line by line. A # line inside a shell heredoc or a
 *     string of several lines counts as a comment, a Ruby =begin block does not, and a lone
 *     quote outside a string, as in a Ruby regular expression, can hide a comment on its line.
 *   - Symlinks are skipped, so the map reads no project file through a link. The one exception
 *     is node_modules, which package managers build from links: the map follows them to read
 *     the bin names of a package.
 *   - When the root has no .git, the map walks the folders and does not read .gitignore. It does
 *     the same when Git fails, and then reports the scan as walk-git-failed and not as walk.
 *   - A workspace package that is declared as "*" is left out of the map only when the
 *     workspaces field of the root package.json includes it.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { basename, extname, join, matchesGlob, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isRunIn } from "./commands.ts";
import { isCheckedVersion, knownCommands } from "./known-commands.ts";
import { type FindLocked, readLockfile } from "./locked-commands.ts";
import { LOCKFILES, lockfilesOf } from "./lockfile.ts";

const CODE_EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".jsx", ".ts", ".mts", ".cts", ".tsx"]);
const SFC_EXTENSIONS = new Set([".vue", ".svelte", ".astro"]);
const MARKUP_EXTENSIONS = new Set([...SFC_EXTENSIONS, ".html"]);
const STYLE_EXTENSIONS = new Set([".css", ".scss", ".sass", ".less", ".pcss"]);
// Markers are also read from files that use # comments, such as shell scripts,
// CI workflows, and .npmrc, because workarounds often live there.
const MARKER_EXTENSIONS = new Set([
  ...CODE_EXTENSIONS,
  ...MARKUP_EXTENSIONS,
  ...STYLE_EXTENSIONS,
  ".sh",
  ".bash",
  ".zsh",
  ".yml",
  ".yaml",
  ".toml",
  ".py",
  ".rb",
]);
const MARKER_FILE_NAMES = new Set(["Dockerfile", ".npmrc"]);
// Dockerfile.dev and api.Dockerfile are common names for further Dockerfiles.
const DOCKERFILE_VARIANT = /^Dockerfile\.[^.]+$|^[^.]+\.Dockerfile$/;

function isMarkerFile(file: string) {
  const name = basename(file);
  return (
    MARKER_EXTENSIONS.has(extname(file)) ||
    MARKER_FILE_NAMES.has(name) ||
    DOCKERFILE_VARIANT.test(name)
  );
}

// The files that run commands.
const RUNNER_EXTENSIONS = new Set([".yml", ".yaml", ".sh", ".bash", ".zsh"]);
const RUNNER_FILE_NAMES = new Set([
  "Dockerfile",
  "Containerfile",
  "Makefile",
  "makefile",
  "GNUmakefile",
  "Justfile",
  "justfile",
]);

function isRunnerFile(file: string) {
  const name = basename(file);
  return (
    (RUNNER_EXTENSIONS.has(extname(file)) && !LOCKFILES.includes(name)) ||
    RUNNER_FILE_NAMES.has(name) ||
    DOCKERFILE_VARIANT.test(name)
  );
}

// Both git mode and walk mode skip these folders.
const SKIPPED_DIRECTORIES = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "coverage",
  ".next",
  ".nuxt",
  ".output",
  ".svelte-kit",
  ".turbo",
  ".cache",
  ".vite",
  "out",
  "target",
  "vendor",
]);
const MAX_FILE_BYTES = 1024 * 1024;
// A lockfile can have several megabytes.
const MAX_LOCKFILE_BYTES = 16 * 1024 * 1024;
const DEPENDENCY_SECTIONS = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
] as const;
// Imports that bind the whole module, so member usage is not visible in the import line.
const OPAQUE_SYMBOLS = new Set(["default", "*", "(require)", "(dynamic)"]);

// ---------------------------------------------------------------------------
// Lexers
// ---------------------------------------------------------------------------

type Token = {
  kind: "word" | "string" | "template" | "regex" | "jsx" | "comment" | "punctuation";
  value: string;
  start: number;
  end: number;
};

// What the script lexer is inside of, innermost last.
type Frame =
  | { kind: "parenthesis"; control: boolean }
  | { kind: "brace"; object: boolean }
  | { kind: "substitution" } // ${ } in a template literal
  | { kind: "expression" } // { } in JSX
  | { kind: "tag"; name: string; angles: number } // between < and > of a JSX tag
  | { kind: "text" }; // between two JSX tags

// A number such as 1.5, or a run of characters that are neither spaces nor ASCII punctuation
// other than $ and _.
const WORD = /\d[\w.]*|[^\s!"#%&'()*+,\-./:;<=>?@[\\\]^`{|}~]+/y;
const PUNCTUATION = /\.\.\.|\?\.|=>|<<|\+\+|--|[^]/y;
const LINE = /[^\n\r\u2028\u2029]*/y;
// In a file that can hold JSX, <T,> and <T extends a> are type parameters.
const JSX_TAG_START = /<(?:([A-Za-z_$][\w$.:-]*)(?![\w$.:-]|\s*,|\s+extends\s)|(?=>))/y;
const JSX_CLOSING_TAG = /<\/\s*([\w$.:-]*)/g;

// After these words comes a value, so a / starts a regular expression and a < starts JSX.
const WORDS_BEFORE_VALUE = new Set([
  "await",
  "break",
  "case",
  "continue",
  "debugger",
  "default",
  "delete",
  "do",
  "else",
  "in",
  "instanceof",
  "new",
  "of",
  "return",
  "throw",
  "typeof",
  "void",
  "yield",
]);
const WORDS_BEFORE_CONDITION = new Set(["if", "while", "for", "with"]);
// After these tokens, or at the start of the file, a { opens a block and not an object.
const TOKENS_BEFORE_BLOCK = "; { } ) => else do break continue debugger".split(" ");
const LINE_ENDING = /\r\n|[\n\r\u2028\u2029]/;

function matchAt(pattern: RegExp, source: string, index: number) {
  pattern.lastIndex = index;
  return pattern.exec(source);
}

/** Whether a token is one of these words or punctuation marks, not a string that holds one. */
function isCode(token: Token | undefined, ...values: string[]) {
  return (token?.kind === "word" || token?.kind === "punctuation") && values.includes(token.value);
}

/** Creates a function that returns the index after a comment at an index, or -1 if none starts. */
function createCommentReader(source: string, lineComments: boolean) {
  const lastClose = source.lastIndexOf("*/");
  return (index: number) => {
    const isBlock = source.startsWith("/*", index);
    if (isBlock && index + 2 <= lastClose) return source.indexOf("*/", index + 2) + 2;
    // Indented Sass can leave out the */. In other files a /* without one is a mistake.
    if (isBlock || (lineComments && source.startsWith("//", index))) {
      matchAt(LINE, source, index);
      return LINE.lastIndex;
    }
    return -1;
  };
}

type Scan = (source: string, start: number) => { end: number; closed: boolean };

// After this many quotes or slashes that nothing closes, the text up to where the last search
// ended is not code. Without a limit, 1 MiB of them would keep the map busy for minutes.
const MAX_UNCLOSED = 10;

/**
 * Creates a function that runs a scan and returns the index after what it read, or -1 if that
 * never closes.
 */
function createScanner(source: string) {
  let unclosed = 0;
  let searchedTo = 0;
  return (scan: Scan, start: number) => {
    if (start >= searchedTo) unclosed = 0;
    if (unclosed === MAX_UNCLOSED) return -1;
    const { end, closed } = scan(source, start);
    if (closed) return end;
    unclosed++;
    searchedTo = Math.max(searchedTo, end);
    return -1;
  };
}

/** Reads a string, which ends at its quote and cannot span lines without a backslash. */
const scanString: Scan = (source, start) => {
  let index = start + 1;
  for (; index < source.length; index++) {
    const character = source[index];
    if (character === source[start]) return { end: index + 1, closed: true };
    if (character === "\\") {
      index++;
      if (source.startsWith("\r\n", index)) index++;
    } else if (character === "\n" || character === "\r") {
      break;
    }
  }
  return { end: index, closed: false };
};

/** Reads a string in which a backslash is an ordinary character. */
const scanLiteralString: Scan = (source, start) => {
  let index = start + 1;
  while (index < source.length && !["\n", "\r", source[start]].includes(source[index])) index++;
  const closed = source[index] === source[start];
  return { end: closed ? index + 1 : index, closed };
};

/** Reads a regular expression and its flags. It cannot span lines. */
const scanRegex: Scan = (source, start) => {
  let inClass = false;
  let index = start + 1;
  for (; index < source.length; index++) {
    if (source[index] === "\\") index++;
    else if (source[index] === "[") inClass = true;
    else if (source[index] === "]") inClass = false;
    else if (source[index] === "/" && !inClass) {
      const flags = matchAt(WORD, source, index + 1);
      return { end: index + 1 + (flags?.[0].length ?? 0), closed: true };
    }
    if (LINE_ENDING.test(source[index] ?? "")) break;
  }
  return { end: index, closed: false };
};

const ESCAPE =
  /\\(?:u\{0*([\da-f]{1,6})\}|u([\da-f]{4})|x([\da-f]{2})|([0-3]?[0-7]{1,2})|\r\n|([^]))/gi;
const ESCAPED_CHARACTERS: Record<string, string> = {
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
  v: "\v",
  // A backslash at the end of a line continues the string on the next one.
  "\n": "",
  "\r": "",
  "\u2028": "",
  "\u2029": "",
};

/** Replaces the escapes in the text of a JavaScript string with the characters they stand for. */
function decodeEscapes(text: string) {
  return text.replace(ESCAPE, (_, braced, unicode, hex, octal, character) => {
    const digits = braced ?? unicode ?? hex;
    const code = digits ? parseInt(digits, 16) : parseInt(octal, 8);
    if (code <= 0x10ffff) return String.fromCodePoint(code);
    // Not a valid escape. Without its backslash, it can match no package name.
    if (digits) return `u{${digits}}`;
    return character === undefined ? "" : (ESCAPED_CHARACTERS[character] ?? character);
  });
}

/**
 * Whether a file, or a script block with these attributes, can hold JSX. In the others, <a>b is
 * a type assertion.
 */
function canHoldJsx(extension: string, attributes: string) {
  if (SFC_EXTENSIONS.has(extension)) return /\slang\s*=\s*["']?[jt]sx\b/.test(attributes);
  return !/^\.[cm]?ts$/.test(extension);
}

/** Splits JavaScript, TypeScript, and JSX into tokens. Text between JSX tags has no token. */
function lexScript(source: string, jsx: boolean): Token[] {
  const tokens: Token[] = [];
  const frames: Frame[] = [];
  let index = 0;
  let previous: Token | undefined; // the last token that is not a comment
  let keyword = ""; // the last token if it is a word, unless it is a property as in a.if
  // Whether the code so far ends in a value. After a value, / divides and < compares. Anywhere
  // else, / starts a regular expression and < starts a JSX tag.
  let afterValue = false;
  // The nesting level of a case or default label whose colon has not been read yet.
  let labelLevel = -1;
  const commentEnd = createCommentReader(source, true);
  const scanFrom = createScanner(source);
  // Set when a backtick has no partner, so that later ones do not search to the end again.
  let unmatchedBacktick = false;
  let closingTags: Map<string, number> | undefined;

  const push = (kind: Token["kind"], end: number, value = source.slice(index, end)) => {
    const token = { kind, value, start: index, end };
    tokens.push(token);
    index = end;
    if (kind === "comment") return;
    keyword = kind === "word" && !isCode(previous, ".", "?.", "#") ? value : "";
    previous = token;
  };

  // Whether the source has a closing tag for this name after the current index. A type parameter
  // or a type assertion, such as <T>(a: T) => a, looks like an opening tag but has none.
  const hasClosingTag = (name: string) => {
    closingTags ??= new Map(
      [...source.matchAll(JSX_CLOSING_TAG)].map((match) => [match[1], match.index]),
    );
    return (closingTags.get(name) ?? -1) >= index;
  };

  // Reads a ` or the } of a substitution, and the template literal text after it, up to the
  // closing ` or the next ${. Returns false, and reads nothing, when there is no closing `.
  const readTemplate = () => {
    if (unmatchedBacktick) return false;
    const start = index + 1;
    let end = start;
    while (end < source.length && source[end] !== "`" && !source.startsWith("${", end)) {
      end += source[end] === "\\" ? 2 : 1;
    }
    if (end >= source.length) {
      unmatchedBacktick = true;
      return false;
    }
    afterValue = source[end] === "`";
    if (!afterValue) frames.push({ kind: "substitution" });
    // A template literal without substitutions is the same as a string.
    const isString = source[index] === "`" && afterValue;
    const text = source.slice(start, end);
    if (isString) push("string", end + 1, decodeEscapes(text));
    else push("template", end + (afterValue ? 1 : 2), text);
    return true;
  };

  const isAfterLineEnding = () => LINE_ENDING.test(source.slice(previous?.end ?? 0, index));

  const readTag = (frame: Extract<Frame, { kind: "tag" }>) => {
    const character = source[index];
    const comment = commentEnd(index);
    if (comment !== -1) {
      push("comment", comment);
    } else if (character === '"' || character === "'") {
      // An attribute value can span lines, and a backslash in it escapes nothing.
      const close = source.indexOf(character, index + 1);
      index = close === -1 ? index + 1 : close + 1;
    } else if (character === "{") {
      index++;
      frames.push({ kind: "expression" });
      afterValue = false;
    } else if (source.startsWith("/>", index)) {
      index += 2;
      frames.pop();
      afterValue = true;
    } else if (source.startsWith("=>", index)) {
      index += 2;
    } else if (character === "<") {
      if (source[index - 1] === "=" && startTag()) return;
      index++;
      frame.angles++;
    } else if (character === ">") {
      index++;
      if (frame.angles > 0) {
        frame.angles--;
        return;
      }
      frames.pop();
      afterValue = false;
      if (hasClosingTag(frame.name)) frames.push({ kind: "text" });
    } else {
      // No tag holds a semicolon, so this < was a comparison or a mistake.
      if (character === ";") frames.pop();
      index++;
    }
  };

  const startTag = () => {
    const match = matchAt(JSX_TAG_START, source, index);
    if (!match) return false;
    push("jsx", index + match[0].length);
    frames.push({ kind: "tag", name: match[1] ?? "", angles: 0 });
    return true;
  };

  const readText = () => {
    if (source[index] === "{") {
      index++;
      frames.push({ kind: "expression" });
      afterValue = false;
    } else if (source.startsWith("</", index)) {
      const close = source.indexOf(">", index);
      index = close === -1 ? source.length : close + 1;
      frames.pop();
      afterValue = true;
    } else if (source[index] !== "<" || !startTag()) {
      index++;
    }
  };

  const closeBrace = () => {
    while (frames.at(-1)?.kind === "parenthesis") frames.pop();
    const frame = frames.pop();
    if (frame?.kind === "expression") {
      index++;
    } else if (frame?.kind !== "substitution" || !readTemplate()) {
      push("punctuation", index + 1);
      afterValue = frame?.kind === "brace" && frame.object;
    }
  };

  const readPunctuation = () => {
    if (source[index] === "}") {
      closeBrace();
      return;
    }
    matchAt(PUNCTUATION, source, index);
    const value = source.slice(index, PUNCTUATION.lastIndex);

    const endsLabel = value === ":" && labelLevel === frames.length;
    if (value === "{") {
      const startsBlock = !previous || isCode(previous, ...TOKENS_BEFORE_BLOCK);
      frames.push({ kind: "brace", object: !afterValue && !startsBlock });
      afterValue = false;
    } else if (value === "(") {
      frames.push({ kind: "parenthesis", control: WORDS_BEFORE_CONDITION.has(keyword) });
      afterValue = false;
    } else if (value === ")") {
      const frame = frames.at(-1);
      if (frame?.kind === "parenthesis") frames.pop();
      afterValue = !(frame?.kind === "parenthesis" && frame.control);
    } else if (value === "!") {
      // A TypeScript ! after a value, as in a!.b, leaves it a value.
      afterValue &&= !isAfterLineEnding();
    } else if (value !== "++" && value !== "--") {
      afterValue = value === "]";
    }
    push("punctuation", index + value.length);
    if (endsLabel) {
      // A { after a label opens a block, as it does after a semicolon.
      previous = undefined;
      labelLevel = -1;
    }
  };

  if (source.startsWith("#!")) {
    matchAt(LINE, source, 0);
    push("comment", LINE.lastIndex);
  }

  while (index < source.length) {
    const frame = frames.at(-1);
    if (frame?.kind === "tag") {
      readTag(frame);
      continue;
    }
    if (frame?.kind === "text") {
      readText();
      continue;
    }

    const character = source[index];
    if (/\s/.test(character)) {
      index++;
      continue;
    }

    const comment = commentEnd(index);
    if (comment !== -1) {
      push("comment", comment);
      continue;
    }

    if (character === '"' || character === "'") {
      const end = scanFrom(scanString, index);
      if (end !== -1) {
        push("string", end, decodeEscapes(source.slice(index + 1, end - 1)));
        afterValue = true;
        continue;
      }
    } else if (character === "`") {
      if (readTemplate()) continue;
    } else if (character === "/" && !afterValue) {
      const end = scanFrom(scanRegex, index);
      if (end !== -1) {
        push("regex", end);
        afterValue = true;
        continue;
      }
    } else if (jsx && character === "<" && !afterValue && startTag()) {
      continue;
    }

    const word = matchAt(WORD, source, index);
    if (word) {
      const isLabel = (keyword === "break" || keyword === "continue") && !isAfterLineEnding();
      push("word", index + word[0].length);
      afterValue = !isLabel && !WORDS_BEFORE_VALUE.has(keyword);
      if (isLabel) previous = undefined; // a { after it opens a block
      if (keyword === "case" || keyword === "default") labelLevel = frames.length;
      continue;
    }
    readPunctuation();
  }

  // A tag that never closes was not a tag, and the text after it was code.
  const isUnclosed = frames.some(({ kind }) => kind === "tag" || kind === "text");
  return isUnclosed ? lexScript(source, false) : tokens;
}

const STYLE_WORD = /@?[\w-]+/y;
const STYLE_URL = /url\(\s*(?:(?=["'])|([^\s"')]*))/iy;

/** Splits a stylesheet into tokens. Plain CSS has no // comments, but SCSS, Sass, and Less do. */
function lexStyle(source: string, lineComments: boolean) {
  const tokens: Token[] = [];
  let index = 0;
  const commentEnd = createCommentReader(source, lineComments);
  const scanFrom = createScanner(source);
  const push = (kind: Token["kind"], end: number, value = source.slice(index, end)) => {
    tokens.push({ kind, value, start: index, end });
    index = end;
  };

  while (index < source.length) {
    const comment = commentEnd(index);
    const character = source[index];
    const quoted = character === '"' || character === "'" ? scanFrom(scanString, index) : -1;
    const url = matchAt(STYLE_URL, source, index);

    if (comment !== -1) push("comment", comment);
    else if (quoted !== -1) push("string", quoted, source.slice(index + 1, quoted - 1));
    // An unquoted URL is the same as a string. For a quoted one, the string comes next.
    else if (url?.[1]) push("string", index + url[0].length, url[1]);
    else if (url) index += url[0].length;
    else if (/\s/.test(character)) index++;
    // A class name can hold an escaped quote, as in .content-\[\'a\'\].
    else if (character === "\\") index += 2;
    else {
      const word = matchAt(STYLE_WORD, source, index);
      if (word) push("word", index + word[0].length);
      else push("punctuation", index + 1);
    }
  }

  return tokens;
}

type Block = { kind: "script" | "style"; start: number; end: number; attributes: string };

/**
 * Finds the script and style blocks of an HTML, Vue, Svelte, or Astro file, including those that
 * are commented out. The start and end of a block are those of its contents.
 */
function findBlocks(source: string, extension: string) {
  const blocks: Block[] = [];
  let index = 0;

  const frontmatter = extension === ".astro" ? /^\s*---[^\S\n]*\n/.exec(source) : null;
  if (frontmatter) {
    const start = frontmatter[0].length;
    const end = source.indexOf("\n---", start - 1);
    if (end !== -1) {
      index = end + 4;
      blocks.push({ kind: "script", start, end: Math.max(start, end), attributes: "" });
    }
  }

  // A tag after a quote is a string in an expression, such as {{ "<style>" }}.
  const opening = /(?<!["'`])<(?:(script)|style)(?=[\s/>])/gi;
  let match = matchAt(opening, source, index);
  while (match) {
    const kind = match[1] ? "script" : "style";
    const start = openingTagEnd(source, opening.lastIndex);
    const attributes = source.slice(opening.lastIndex, start);
    let next = start;
    // HTML has no self-closing script or style tags, but the other formats do.
    if (extension === ".html" || !attributes.endsWith("/>")) {
      // HTML ends a script element at </script followed by a tab, line feed, form feed, space,
      // / or >. A carriage return counts too, because HTML turns it into a line feed before
      // reading tags. Without an end tag, the element runs to the end of the file.
      const closing = new RegExp(`</${kind}(?=[\\t\\n\\f\\r />])`, "gi");
      next = matchAt(closing, source, start)?.index ?? source.length;
      blocks.push({ kind, start, end: next, attributes });
    }
    match = matchAt(opening, source, next);
  }

  return blocks;
}

/** Finds the comments between the blocks of an HTML, Vue, Svelte, or Astro file. */
function markupCommentSpans(source: string, extension: string) {
  const spans: { start: number; end: number }[] = [];
  // HTML ends a comment at --> or --!>. The other formats also have expressions, which can hold
  // the comments of a script, and Vue templates can be Pug, where // starts a comment.
  const opening = extension === ".html" ? /<!--/g : /<!--|\/\*|(?<![^\s{}();,])\/\/[^\n]*/g;
  const lastClose = source.lastIndexOf("*/");

  for (let match = opening.exec(source); match; match = opening.exec(source)) {
    let end = opening.lastIndex;
    if (match[0] === "<!--") {
      // HTML reads <!--> as an empty comment.
      const close = matchAt(/--!?>/g, source, match.index + 2);
      end = close ? close.index + close[0].length : source.length;
    } else if (match[0] === "/*") {
      // Without a */, this is text, such as the attribute accept="image/*".
      if (end > lastClose) continue;
      end = source.indexOf("*/", end) + 2;
    }
    spans.push({ start: match.index, end });
    opening.lastIndex = end;
  }

  return spans;
}

/** Returns the index after the > of an opening tag, skipping any > in a quoted attribute. */
function openingTagEnd(source: string, start: number) {
  for (let index = start; index < source.length; index++) {
    const character = source[index];
    if (character === ">") return index + 1;
    if (character === '"' || character === "'") {
      const close = source.indexOf(character, index + 1);
      if (close !== -1) index = close;
    }
  }
  return source.length;
}

/**
 * Finds # comments. It knows only what separates a comment from a string on one line, and the
 * triple-quoted strings of TOML and Python.
 */
function hashCommentSpans(source: string, extension: string) {
  const spans: { start: number; end: number }[] = [];
  const scanFrom = createScanner(source);
  // In these languages a # outside a string always starts a comment. In the others, as in a#b
  // or $#, it must start a word.
  const anywhere = [".py", ".rb", ".toml"].includes(extension);
  const tripleQuotes = extension === ".py" || extension === ".toml";
  const hasEscapes = extension === ".py" || extension === ".rb"; // in a single-quoted string
  const isComment = (character: string) =>
    character === "#" || (character === ";" && extension === ".npmrc");
  let index = 0;

  while (index < source.length) {
    const character = source[index];
    const before = source[index - 1] ?? "\n";
    const triple = character.repeat(3);

    if (isComment(character) && (anywhere || /[\s;&|()]/.test(before))) {
      matchAt(LINE, source, index);
      spans.push({ start: index, end: LINE.lastIndex });
      index = LINE.lastIndex;
    } else if (character === "\\") {
      index += 2;
    } else if (tripleQuotes && /["']/.test(character) && source.startsWith(triple, index)) {
      const close = source.indexOf(triple, index + 3);
      index = close === -1 ? source.length : close + 3;
    } else if (character === '"' || (character === "'" && (anywhere || !/\w/.test(before)))) {
      // The apostrophe in a word such as don't opens no string in a shell script or YAML file.
      const scan = character === '"' || hasEscapes ? scanString : scanLiteralString;
      index = Math.max(scanFrom(scan, index), index + 1);
    } else {
      index++;
    }
  }

  return spans;
}

function commentSpans(source: string, extension: string): { start: number; end: number }[] {
  const isComment = ({ kind }: Token) => kind === "comment";
  if (CODE_EXTENSIONS.has(extension)) {
    return lexScript(source, canHoldJsx(extension, "")).filter(isComment);
  }
  if (STYLE_EXTENSIONS.has(extension)) {
    return lexStyle(source, extension !== ".css").filter(isComment);
  }
  if (!MARKUP_EXTENSIONS.has(extension)) return hashCommentSpans(source, extension);

  const spans: { start: number; end: number }[] = [];
  const add = (found: { start: number; end: number }[], offset: number) => {
    for (const { start, end } of found) spans.push({ start: offset + start, end: offset + end });
  };
  let index = 0;
  for (const { kind, start, end, attributes } of findBlocks(source, extension)) {
    add(markupCommentSpans(source.slice(index, start), extension), index);
    const block = source.slice(start, end);
    // A style block with a lang attribute holds SCSS, Sass, or Less.
    const tokens =
      kind === "script"
        ? lexScript(block, canHoldJsx(extension, attributes))
        : lexStyle(block, /\slang\s*=/i.test(attributes));
    add(tokens.filter(isComment), start);
    index = end;
  }
  add(markupCommentSpans(source.slice(index), extension), index);
  return spans;
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

/**
 * Removes // and block comments, and leaves a space in their place so that the words around
 * one stay apart. Line endings inside block comments are kept, because they count as lines and
 * can end a statement.
 */
export function stripComments(source: string, jsx = true) {
  let output = "";
  let index = 0;
  for (const { kind, value, start, end } of lexScript(source, jsx)) {
    if (kind !== "comment") continue;
    output += `${source.slice(index, start)} ${value.replace(/[^\n\r\u2028\u2029]/g, "")}`;
    index = end;
  }
  return output + source.slice(index);
}

/** Splits the tokens between a pair of braces at the commas that are not inside another pair. */
function splitAtCommas(tokens: Token[]) {
  const parts: Token[][] = [[]];
  let depth = 0;
  for (const token of tokens) {
    if (isCode(token, "{", "[", "(")) depth++;
    if (isCode(token, "}", "]", ")")) depth--;
    if (depth === 0 && isCode(token, ",")) parts.push([]);
    else parts.at(-1)!.push(token);
  }
  return parts.filter((part) => part.length > 0);
}

/** Whether { type a } has a modifier. { type } and { type as a } name something called type. */
const hasTypeModifier = (part: Token[]) =>
  isCode(part[0], "type") && part.length > 1 && !(part.length === 3 && isCode(part[1], "as"));

/**
 * Reads the tokens between import or export and the specifier, as in
 * import type a, { b as c } from "d". `isTypeOnly` says that all of it is types, which are gone when
 * the module runs. Returns null when they are not that.
 */
function parseImportClause(tokens: Token[], start: number) {
  let index = start;
  const symbols: string[] = [];
  let whole: string | null = null;
  let hasValue = false;
  let isTypeOnly = false;
  const isSpecifierNext = () =>
    isCode(tokens[index], "from") && tokens[index + 1]?.kind === "string";

  // In import type from "a", type is the name of the default import and not a modifier.
  if (
    isCode(tokens[index], "type", "typeof", "defer", "source") &&
    !isCode(tokens[index + 1], ",")
  ) {
    index++;
    if (isSpecifierNext()) index--;
    else isTypeOnly = isCode(tokens[start], "type", "typeof");
  }
  if (tokens[index]?.kind === "word") {
    whole = "default";
    index += isCode(tokens[index + 1], ",") ? 2 : 1;
  }
  if (isCode(tokens[index], "*")) {
    whole = "*";
    index += isCode(tokens[index + 1], "as") ? 3 : 1;
  } else if (isCode(tokens[index], "{")) {
    let close = index + 1;
    while (close < tokens.length && !isCode(tokens[close], "{", "}")) close++;
    if (!isCode(tokens[close], "}")) return null;
    for (const part of splitAtCommas(tokens.slice(index + 1, close))) {
      const isType = hasTypeModifier(part);
      if (!isType) hasValue = true;
      symbols.push(part[isType ? 1 : 0].value);
    }
    index = close + 1;
  }

  if (!isSpecifierNext()) return null;
  return {
    specifier: tokens[index + 1].value,
    symbols: whole ? [...symbols, whole] : symbols,
    isTypeOnly: isTypeOnly || (!whole && !hasValue),
  };
}

/**
 * Reads the names in const { a, b: c } = require("d"), given the index of require and the index
 * of the { for every }.
 */
function parseRequiredSymbols(
  tokens: Token[],
  requireIndex: number,
  openings: Map<number, number>,
) {
  const opaque = ["(require)"];
  const close = requireIndex - 2;
  const open = openings.get(close);
  if (open === undefined || !isCode(tokens[requireIndex - 1], "=")) return opaque;
  if (!isCode(tokens[open - 1], "const", "let", "var")) return opaque;
  // No one writes a pattern this long, and nested ones would each be read again.
  if (close - open > 1000) return opaque;

  const symbols = splitAtCommas(tokens.slice(open + 1, close)).map(([first]) =>
    // ...rest and [computed] names do not say which members are used.
    isCode(first, "...", "[") ? "(require)" : first.value,
  );
  return symbols.length > 0 ? symbols : opaque;
}

/**
 * Expects comment-stripped source. `isExported` says that the module exports what it imports, so
 * another file can use the package without its name. `isTypeExported` says this of its types, as in
 * export type a = b, which no longer exist when the module runs. In a component file, such as a .vue
 * file, the options of the default export that only the component uses do not count.
 */
export function parseModuleReferences(source: string, jsx = true, isComponent = false) {
  const references: {
    specifier: string;
    symbols: string[];
    isExported?: true;
    isTypeExported?: true;
  }[] = [];
  type Reference = (typeof references)[number];
  // The reference that a name stands for, or a call of require or import at an index.
  const bound = new Map<Key, { reference: Reference; isType: boolean }>();
  // What each name can stand for. A name in two scopes counts as one, which can only add a gap.
  const aliases = new Map<string, { keys: Key[]; isType: boolean }[]>();
  const exported: Key[] = [];
  const exportedTypes: Key[] = [];
  const tokens = lexScript(source, jsx);
  const open: number[] = [];
  const openings = new Map<number, number>();
  const closings = new Map<number, number>();
  tokens.forEach((token, index) => {
    if (isCode(token, "{", "[", "(")) open.push(index);
    if (isCode(token, "}", "]", ")")) {
      const start = open.pop();
      if (start === undefined) return;
      openings.set(index, start);
      closings.set(start, index);
    }
  });

  const reader = createValueReader(tokens, openings, closings);
  const assign = ({ names, isExported }: Target, passedOn: number[], isType = false) => {
    const keys = passedOn.map((at) =>
      isCode(tokens[at], "require", "import") ? at : tokens[at].value,
    );
    if (isExported) for (const key of keys) exported.push(key);
    if (keys.length === 0) return;
    // All names of one pattern share it.
    const alias = { keys, isType };
    for (const name of names) {
      const known = aliases.get(name) ?? [];
      aliases.set(name, known);
      known.push(alias);
    }
  };
  // A line that ends after type starts no type, so there it is the name of a variable.
  const isTypeAlias = (index: number) =>
    isCode(tokens[index - 2], "type") &&
    tokens[index - 1].kind === "word" &&
    !/[\n\r\u2028\u2029]/.test(source.slice(tokens[index - 2].end, tokens[index - 1].start));

  tokens.forEach((token, index) => {
    if (isCode(token, "=")) {
      const target = reader.readTarget(index);
      if (target) assign(target, reader.readValue(index + 1).passedOn, isTypeAlias(index));
      return;
    }
    if (isCode(tokens[index - 1], ".", "?.")) return;
    if (isCode(token, "const", "let", "var")) {
      const isExported = isCode(tokens[index - 1], "export");
      for (const { names, passedOn } of reader.readDeclarations(index + 1)) {
        assign({ names, isExported: false }, passedOn);
        if (isExported) for (const name of names) exported.push(name);
      }
      return;
    }
    if (!isCode(token, "import", "export", "require")) return;

    const next = tokens[index + 1];
    const argument = isCode(next, "(") && tokens[index + 2]?.kind === "string";
    if (token.value === "require") {
      if (argument && isCode(tokens[index + 3], ")", ",")) {
        const symbols = parseRequiredSymbols(tokens, index, openings);
        const reference: Reference = { specifier: tokens[index + 2].value, symbols };
        references.push(reference);
        bound.set(index, { reference, isType: false });
      }
    } else if (token.value === "import" && argument) {
      if (isCode(tokens[index + 3], ")", ",", "as")) {
        const reference: Reference = {
          specifier: tokens[index + 2].value,
          symbols: ["(dynamic)"],
        };
        references.push(reference);
        bound.set(index, { reference, isType: false });
      }
    } else if (token.value === "import" && next?.kind === "string") {
      references.push({ specifier: next.value, symbols: [] });
    } else {
      const clause = parseImportClause(tokens, index + 1);
      if (clause) {
        const { isTypeOnly, ...rest } = clause;
        const reference: Reference = rest;
        references.push(reference);
        if (token.value === "export") {
          // export {} from "a" only runs a.
          if (reference.symbols.length > 0) markExported(reference, isTypeOnly);
        } else {
          for (const { name, isType } of findLocalNames(tokens, index + 1)) {
            bound.set(name, { reference, isType: isTypeOnly || isType });
          }
        }
      } else if (token.value === "export") {
        if (isCode(next, "default")) {
          const { passedOn } = reader.readValue(index + 2, isComponent ? COMPONENT_OPTIONS : []);
          assign({ names: [], isExported: true }, passedOn);
        }
        for (const { name, isType } of reader.readExportedNames(index + 1)) {
          (isType ? exportedTypes : exported).push(name);
        }
      }
    }
  });

  // An import can stand below the code that uses it, so this needs the whole module.
  const follow = (names: Key[], isType: boolean) => {
    const seen = new Set<unknown>();
    for (let key = names.pop(); key !== undefined; key = names.pop()) {
      if (seen.has(key)) continue;
      seen.add(key);
      const found = bound.get(key);
      if (found) markExported(found.reference, isType || found.isType);
      for (const alias of (typeof key === "string" && aliases.get(key)) || []) {
        if (seen.has(alias)) continue;
        seen.add(alias);
        // What a type is made from is only used as a type.
        const others = alias.isType ? exportedTypes : names;
        for (const other of alias.keys) others.push(other);
      }
    }
  };
  follow(exported, false);
  follow(exportedTypes, true);
  // What was not read could export any of them.
  if (reader.isExhausted()) for (const reference of references) reference.isExported = true;
  return references;
}

function markExported(
  reference: { isExported?: true; isTypeExported?: true },
  isType: boolean,
): void {
  reference[isType ? "isTypeExported" : "isExported"] = true;
}

/** A name, or the index of a call of require or import. */
type Key = string | number;
/** What an assignment writes to. */
type Target = { names: string[]; isExported: boolean };

/** The names that an import declares, given the index after import: b in { a as b }. */
function findLocalNames(tokens: Token[], start: number) {
  const names: { name: string; isType: boolean }[] = [];
  let first = start;
  for (let at = start; tokens[at].kind !== "string" || !isCode(tokens[at - 1], "from"); at++) {
    if (isCode(tokens[at - 1], "{", ",")) first = at;
    const isLast =
      isCode(tokens[at + 1], ",", "}") ||
      (isCode(tokens[at + 1], "from") && tokens[at + 2]?.kind === "string");
    if (tokens[at].kind === "word" && isLast) {
      const isType = hasTypeModifier(tokens.slice(first, at + 1));
      names.push({ name: tokens[at].value, isType });
    }
  }
  return names;
}

// After one of these comes a value that the whole expression can have, or that a list can hold.
const TOKENS_BEFORE_PASSED_ON = ["{", "[", "(", ",", ":", "?", "|", "&", "..."];
// What a Vue component uses itself, by the names in ComponentOptions of @vue/runtime-core.
const COMPONENT_OPTIONS = "components directives filters mixins methods computed watch".split(" ");
// These can stand between export and a name that the module declares.
const WORDS_BEFORE_NAME = "default declare async abstract function * class type import".split(" ");
// These start another statement, also when no semicolon ends the one before it.
const STATEMENT_WORDS = ["const", "let", "var", "export", "import", "return"];

/**
 * Reads what assignments and declarations pass on as it is: a, a.b, and a<string>, but not a(),
 * a + 1, what a function or a class does with a, or a type that is made from A, such as Partial<A>.
 * It counts its steps, because the lists of a hostile file could each be read many times.
 */
function createValueReader(
  tokens: Token[],
  openings: Map<number, number>,
  closings: Map<number, number>,
) {
  let steps = 8 * tokens.length + 1000;
  const hasStep = () => steps-- > 0;
  const closeOf = (at: number) => closings.get(at) ?? tokens.length;
  const startsStatement = (at: number) =>
    isCode(tokens[at], ...STATEMENT_WORDS) &&
    // Not as const, a.return, import("a"), or import.meta
    !isCode(tokens[at - 1], "as", ".", "?.") &&
    !(isCode(tokens[at], "import") && isCode(tokens[at + 1], "(", "."));

  /** The words in a pattern: a, b, and c in { a, b: c }. */
  const wordsIn = (start: number, end: number) => {
    const names: string[] = [];
    for (let at = start + 1; at < end && hasStep(); at++) {
      if (tokens[at].kind === "word") names.push(tokens[at].value);
    }
    return names;
  };

  const pastList = (at: number) => (isCode(tokens[at], "{", "[", "(") ? closeOf(at) : at) + 1;

  /**
   * Returns the index of the > that closes a list of types, as in new Map<a, b>(), or -1 when the <
   * at this index compares two values.
   */
  const closeOfTypes = (start: number) => {
    if (!isCode(tokens[start], "<")) return -1;
    let angles = 0;
    let at = start;
    while (tokens[at] && hasStep()) {
      if (isCode(tokens[at], ";", "}", "]", ")") || startsStatement(at)) return -1;
      if (isCode(tokens[at], "<")) angles++;
      if (isCode(tokens[at], ">") && --angles === 0) return at;
      at = pastList(at);
    }
    return -1;
  };

  /** Returns the index after a token, a list in brackets, or a list of types. */
  const pastItem = (at: number) => {
    const types = closeOfTypes(at);
    return types === -1 ? pastList(at) : types + 1;
  };

  /** Returns the index after the return type of a function: that of its => or of its body. */
  const endOfType = (start: number) => {
    let at = start;
    while (tokens[at] && hasStep()) {
      if (isCode(tokens[at], "=>", "=", ";", "}", "]", ")")) break;
      const isType = isCode(tokens[at - 1], ":", "|", "&", "=>");
      if (isCode(tokens[at], "{") && !isType) break;
      at = pastItem(at);
    }
    return at;
  };

  /**
   * Returns the index of each name, or of require, that the expression passes on, and the index of
   * the token that ends it. The lists of the ignored members are not read.
   */
  const readValue = (start: number, ignored: string[] = []) => {
    const passedOn: number[] = [];
    let depth = 0;
    let at = start;
    // The conditions, as in a ? b : c, whose colon has not been read yet.
    let conditions = 0;
    let isValue = false;
    for (; tokens[at] && hasStep(); at++) {
      const token = tokens[at];
      const previous = tokens[at - 1];
      isValue =
        at === start ||
        isCode(previous, ...TOKENS_BEFORE_PASSED_ON) ||
        (isValue && isCode(previous, "await"));
      // Its commas do not end the value.
      const types = closeOfTypes(at);
      if (types !== -1) {
        at = types;
        continue;
      }
      if (isCode(token, "{", "[", "(")) {
        const close = closeOf(at);
        const next = tokens[close + 1];
        const hasColon = isCode(next, ":") && conditions === 0;
        const isIgnored =
          depth === 1 && isCode(previous, ":") && isCode(tokens[at - 2], ...ignored);
        if (hasColon && isCode(token, "(")) at = endOfType(close + 2) - 1;
        // Not the a in { [a]: b }.
        else if (isValue && !hasColon && !isCode(next, "=>") && !isIgnored) depth++;
        // The body or the parameters of a function, the arguments of a call, or a[0].
        else at = close;
      } else if (isCode(token, "}", "]", ")")) {
        if (depth === 0) break;
        depth--;
      } else if (depth === 0 && isCode(token, ";", ",", "=")) {
        break;
      } else if (depth === 0 && startsStatement(at)) {
        break;
      } else if (isCode(token, "=>")) {
        // The body ends where the next member starts.
        at++;
        while (tokens[at] && hasStep()) {
          if (isCode(tokens[at], ";", ",", "}", "]", ")") || startsStatement(at)) break;
          at = pastItem(at);
        }
        at--;
      } else if (isCode(token, "?") && !isCode(tokens[at + 1], "?", ":")) {
        if (!isCode(tokens[at - 1], "?")) conditions++;
      } else if (isCode(token, ":") && conditions > 0) {
        conditions--;
      } else if (isValue && isPassedOn(tokens, at, closeOfTypes)) {
        passedOn.push(at);
      }
    }
    return { passedOn, end: at };
  };

  return {
    readValue,
    isExhausted: () => steps < 0,

    /**
     * Reads the local names that a module exports, given the index after export: a and b in
     * export { a, b as c }, and a in export default function a, export type a, and export import a.
     */
    readExportedNames(start: number): { name: string; isType: boolean }[] {
      const isTypeList = isCode(tokens[start], "type");
      let at = isTypeList ? start + 1 : start;
      if (isCode(tokens[at], "{")) {
        const names: { name: string; isType: boolean }[] = [];
        let part: Token[] = [];
        for (const end = closeOf(at++); at <= end && hasStep(); at++) {
          if (at < end && !isCode(tokens[at], ",")) {
            part.push(tokens[at]);
            continue;
          }
          const isType = hasTypeModifier(part);
          // Not c in b as c, which is a name for other files.
          const name = part[isType ? 1 : 0];
          if (name?.kind === "word") names.push({ name: name.value, isType: isTypeList || isType });
          part = [];
        }
        return names;
      }
      at = start;
      while (isCode(tokens[at], ...WORDS_BEFORE_NAME)) at++;
      // export default a is a value, and not the declaration of a name.
      const isDeclared = at > start && !isCode(tokens[at - 1], "default");
      return isDeclared && tokens[at]?.kind === "word"
        ? [{ name: tokens[at].value, isType: isCode(tokens[at - 1], "type") }]
        : [];
    },

    /** Reads every a = b in const a = b, { c, d: e }: Type = f, given the index after const. */
    readDeclarations(start: number) {
      const declarations: { names: string[]; passedOn: number[] }[] = [];
      let at = start;
      do {
        const isPattern = isCode(tokens[at], "{", "[");
        if (!isPattern && tokens[at]?.kind !== "word") break;
        const end = isPattern ? closeOf(at) : at;
        const names = isPattern ? wordsIn(at, end) : [tokens[at].value];
        at = end + 1;
        while (isCode(tokens[end + 1], ":", "!") && tokens[at] && hasStep()) {
          if (isCode(tokens[at], ",", "=", ";", "}", ")") || startsStatement(at)) break;
          at = pastItem(at);
        }
        let passedOn: number[] = [];
        if (isCode(tokens[at], "=")) ({ passedOn, end: at } = readValue(at + 1));
        declarations.push({ names, passedOn });
      } while (isCode(tokens[at++], ",") && hasStep());
      return declarations;
    },

    /**
     * Reads what stands before the = at this index: a, a.b, a["b"], { a, b: c }, or export, and
     * exports.a, which other files can read. Returns null when that is not known.
     */
    readTarget(index: number): Target | null {
      let at = index - 1;
      while (isCode(tokens[at], "?", "|", "&")) at--; // a ??= b
      const isPattern =
        isCode(tokens[at], "}") ||
        (isCode(tokens[at], "]") && tokens[(openings.get(at) ?? 0) - 1]?.kind !== "word");
      if (isPattern) {
        const start = openings.get(at);
        return start === undefined ? null : { names: wordsIn(start, at), isExported: false };
      }
      while (hasStep()) {
        if (isCode(tokens[at], "]")) at = (openings.get(at) ?? 0) - 1;
        else if (isCode(tokens[at - 1], ".", "?.")) at -= 2;
        else break;
      }
      if (tokens[at]?.kind !== "word") return null;
      const { value } = tokens[at];
      const isDeclared = isCode(tokens[at - 1], "const", "let", "var");
      const isExports = value === "exports" || (value === "module" && at < index - 1);
      return { names: [value], isExported: value === "export" || (isExports && !isDeclared) };
    },
  };
}

/**
 * Whether the value at this index is only a name, a member of it, or a call of require or import,
 * and not a key or a condition: a in { b: a } and in a ?? b, but not in { a: b } or a ? b : c.
 */
function isPassedOn(tokens: Token[], start: number, closeOfTypes: (start: number) => number) {
  if (tokens[start]?.kind !== "word") return false;
  let end = start + 1;
  if (isCode(tokens[start], "require", "import") && isCode(tokens[end], "(")) end += 3;
  for (;;) {
    if (isCode(tokens[end], ".", "?.") && tokens[end + 1]?.kind === "word") end += 2;
    // a!.b, but not a != b
    else if (isCode(tokens[end], "!") && !isCode(tokens[end + 1], "=")) end++;
    else if (isCode(tokens[end], "[") && isCode(tokens[end + 2], "]")) end += 3;
    else break;
  }
  // a<string>, but not a<string>(b)
  const types = closeOfTypes(end);
  if (types !== -1) end = types + 1;
  const next = tokens[end];
  if (!next || next.kind === "word") return true;
  const following = tokens[end + 1];
  if (isCode(next, "?")) return isCode(following, "?");
  if (isCode(next, "=")) return !isCode(following, "=");
  if (isCode(next, ":")) return !isCode(tokens[start - 1], "{", ",");
  return isCode(next, ";", ",", "}", "]", ")", "|", "&");
}

/** Whether the call at this index is the value of `const require`, which can have a type. */
function isAssignedToRequire(tokens: Token[], index: number) {
  let start = index;
  while (isCode(tokens[start - 1], ".", "?.")) start -= 2; // module.createRequire
  if (!isCode(tokens[start - 1], "=")) return false;
  const declaration = tokens
    .slice(0, start)
    .findLastIndex((token) => isCode(token, "const", "let", "var", ","));
  return isCode(tokens[start - 2], "require") || isCode(tokens[declaration + 1], "require");
}

/**
 * Whether a module loads something that its source does not name, as in import(name),
 * require.resolve(name), and import.meta.glob("*.js"), or with a function other than require that
 * createRequire made. Expects comment-stripped source.
 */
export function hasComputedImport(source: string, jsx = true) {
  const tokens = lexScript(source, jsx);
  return tokens.some((token, index) => {
    if (isCode(token, "createRequire")) {
      return isCode(tokens[index + 1], "(") && !isAssignedToRequire(tokens, index);
    }
    if (!isCode(token, "import", "require")) return false;
    if (isCode(tokens[index - 1], ".", "?.")) return false;
    let next = index + 1;
    while (isCode(tokens[next], ".", "?.")) {
      if (isCode(tokens[next + 1], "glob")) return true;
      next += 2;
    }
    if (!isCode(tokens[next], "(")) return false;
    const isNamed = tokens[next + 1]?.kind === "string" && isCode(tokens[next + 2], ")", ",", "as");
    return !isNamed;
  });
}

const STYLE_RULES = ["@import", "@use", "@forward", "@plugin"];

export function parseStyleReferences(source: string, lineComments = true) {
  const references: { specifier: string; symbols: string[] }[] = [];
  const tokens = lexStyle(source, lineComments).filter(({ kind }) => kind !== "comment");

  tokens.forEach((token, start) => {
    if (token.kind !== "word" || !STYLE_RULES.includes(token.value.toLowerCase())) return;
    let index = start + 1;
    // Less puts options before the specifier, as in @import (reference) "a".
    if (isCode(tokens[index], "(")) {
      do index++;
      while (tokens[index]?.kind === "word" || isCode(tokens[index], ","));
      if (isCode(tokens[index], ")")) index++;
    }
    // Sass and Less accept a list, as in @import "a", "b".
    while (tokens[index]?.kind === "string") {
      references.push({ specifier: tokens[index].value.replace(/^~/, ""), symbols: [] });
      index++;
      if (isCode(tokens[index], ")")) index++; // the end of url("a")
      if (isCode(tokens[index], ",")) index++;
    }
  });

  return references;
}

/**
 * Maps a module specifier to a package name, or null when it cannot be a package
 * (relative paths, absolute paths, node: URLs, #imports, ~/ and @/ aliases, URLs).
 * Builtins such as "fs" are returned as names; they are filtered out later because
 * only declared packages are reported.
 */
export function toPackageName(specifier: string) {
  // A remote URL can hold node_modules/ in its path, but it loads nothing from the project. The
  // // is optional after schemes such as https:. Other prefixes, as in url:../a.png, can come
  // before a path.
  if (/^(?:(?:blob|data|https?|ftp|wss?):|(?:(?!file:)[a-z][a-z0-9+.-]*:)?\/\/)/i.test(specifier))
    return null;

  // A path into node_modules, a Sass pkg: URL, and a bundler query such as ?raw name a package.
  const path = specifier
    .replace(/^.*\bnode_modules\//, "")
    .replace(/^pkg:/, "")
    .replace(/\?.*$/, "");
  if (/^[./#~]/.test(path) || /^[a-z][a-z0-9+.-]*:/i.test(path)) return null;

  const parts = path.split("/");
  let name: string;
  if (path.startsWith("@")) {
    if (parts.length < 2 || parts[0].length < 2 || !parts[1]) return null;
    name = `${parts[0]}/${parts[1]}`;
  } else {
    name = parts[0];
  }

  return /^(@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i.test(name) ? name : null;
}

function findScripts(source: string, extension: string) {
  if (!SFC_EXTENSIONS.has(extension)) return [{ text: source, attributes: "" }];
  return findBlocks(source, extension)
    .filter(({ kind }) => kind === "script")
    .map(({ start, end, attributes }) => ({ text: source.slice(start, end), attributes }));
}

export function extractScriptBlocks(source: string, extension: string) {
  return findScripts(source, extension).map(({ text }) => text);
}

// The longest name npm allows has 214 characters.
const MARKER = /WORKAROUND\(([^)\s]{1,214})\)\s*:?\s*(.*)$/;

/**
 * Parses the marker lines that the workaround-markers skill defines: the marker, a package name
 * in parentheses, a description, and optional upstream and remove-when fields.
 */
export function parseMarkers(text: string) {
  const markers: {
    package: string;
    description: string;
    upstream: string | null;
    removeWhen: string | null;
    line: number;
  }[] = [];
  text.split(LINE_ENDING).forEach((lineText, index) => {
    const match = MARKER.exec(lineText);
    if (!match) return;

    const rest = match[2]
      .trimEnd()
      .replace(/(\*\/|--!?>)$/, "")
      .trim();
    const [description, ...fields] = rest.split(/\s\|\s+/);
    let upstream: string | null = null;
    let removeWhen: string | null = null;

    for (const field of fields) {
      const upstreamMatch = /^upstream:\s*(.+)$/i.exec(field.trim());
      const removeMatch = /^remove-when:\s*(.+)$/i.exec(field.trim());
      if (upstreamMatch) upstream = upstreamMatch[1].trim();
      if (removeMatch) removeWhen = removeMatch[1].trim();
    }

    markers.push({
      package: match[1],
      description: description.trim(),
      upstream,
      removeWhen,
      line: index + 1,
    });
  });

  return markers;
}

/** Parses the markers in the comments of a file. */
function parseCommentMarkers(source: string, extension: string) {
  let line = 1;
  let index = 0;
  return commentSpans(source, extension).flatMap(({ start, end }) => {
    line += source.slice(index, start).split(LINE_ENDING).length - 1;
    index = start;
    const markers = parseMarkers(source.slice(start, end));
    return markers.map((marker) => ({ ...marker, line: line + marker.line - 1 }));
  });
}

/**
 * A short hash of which files use a package and which symbols they import. Line
 * numbers and file contents are deliberately excluded so that ordinary edits do not
 * change it. Adding or removing a file or an imported symbol does.
 */
export function computeFingerprint(entries: { file: string; symbols: string[] }[]) {
  if (entries.length === 0) return "none";

  const lines = entries.flatMap(({ file, symbols }) =>
    symbols.length > 0 ? symbols.map((symbol) => `${file}\0${symbol}`) : [`${file}\0`],
  );
  const unique = [...new Set(lines)].sort();
  return createHash("sha256").update(unique.join("\n")).digest("hex").slice(0, 12);
}

// ---------------------------------------------------------------------------
// File discovery
// ---------------------------------------------------------------------------

/** Adds every file to found, and every skipped folder that can hold the project's own code. */
function walk(root: string, folder: string, found: Set<string>, skippedFolders: Set<string>) {
  for (const entry of readdirSync(join(root, folder), { withFileTypes: true })) {
    if (entry.isSymbolicLink() || entry.name === ".git") continue;
    const path = folder ? `${folder}/${entry.name}` : entry.name;
    if (entry.isFile()) {
      found.add(path);
    } else if (entry.isDirectory()) {
      if (entry.name === "node_modules") continue;
      // Git lists a submodule or a nested repository as one entry, without its files.
      if (SKIPPED_DIRECTORIES.has(entry.name) || existsSync(join(root, path, ".git"))) {
        skippedFolders.add(path);
      } else {
        walk(root, path, found, skippedFolders);
      }
    }
  }
}

/** Does the same as walk with the files that Git tracks or would add. */
function listGitFiles(
  root: string,
  found: Set<string>,
  skippedFolders: Set<string>,
  missing: Set<string>,
) {
  type Status = "read" | "ignored" | "skipped" | "link";
  const statuses = new Map<string, Status>();
  const readStatus = (folder: string): Status => {
    const name = basename(folder);
    if (name === "node_modules") return "ignored";
    if (SKIPPED_DIRECTORIES.has(name)) return "skipped";
    const entry = lstatSync(join(root, folder), { throwIfNoEntry: false });
    if (entry?.isSymbolicLink()) return "link";
    // Git still lists the files it tracked before the folder became a repository of its own.
    return existsSync(join(root, folder, ".git")) ? "skipped" : "read";
  };
  const getStatus = (folder: string) => {
    const status = statuses.get(folder) ?? readStatus(folder);
    statuses.set(folder, status);
    return status;
  };

  const output = execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    },
  );
  for (const listed of output.split("\0").filter(Boolean)) {
    const path = listed.replace(/\/$/, ""); // a nested repository that is not a submodule
    const names = path.split("/").slice(0, -1);
    const folder = names
      .map((_, depth) => names.slice(0, depth + 1).join("/"))
      .find((ancestor) => getStatus(ancestor) !== "read");
    const status = folder === undefined ? "read" : getStatus(folder);
    if (folder !== undefined && status === "skipped") skippedFolders.add(folder);
    if (status === "skipped" || status === "ignored") continue;
    // Like the directory walk, skip symlinks, so a link cannot make the map read a file
    // outside the project.
    const entry =
      status === "link" ? undefined : lstatSync(join(root, path), { throwIfNoEntry: false });
    if (entry?.isFile()) found.add(path);
    else if (entry?.isDirectory()) skippedFolders.add(path);
    // A deleted file, or one that a sparse checkout leaves out, is still in the index.
    else if (!entry) missing.add(path);
  }
}

function listFiles(root: string) {
  const found = new Set<string>();
  const skippedFolders = new Set<string>();
  const missing = new Set<string>();
  let mode = "walk";
  if (existsSync(join(root, ".git"))) {
    try {
      listGitFiles(root, found, skippedFolders, missing);
      mode = "git";
    } catch {
      // The walk also reads files that Git ignores, so the output says that Git failed.
      mode = "walk-git-failed";
    }
  }
  if (mode !== "git") walk(root, "", found, skippedFolders);
  return {
    files: [...found].sort(),
    missingFiles: [...missing].sort(),
    skippedFiles: [...missing]
      .filter(
        (file) => isMarkerFile(file) || isConfigFile(file) || basename(file) === "package.json",
      )
      .sort()
      .map((file) => ({ file, size: 0, reason: "not checked out" })),
    skippedFolders: [...skippedFolders].sort(),
    mode,
  };
}

type SkippedFile = { file: string; size: number; reason: string };

/** Reads a file. The text is null when the file is over the size limit. */
function readRegularFile(path: string, limit = MAX_FILE_BYTES) {
  // Everything uses one descriptor, so the file that is checked is the file that is read.
  // Without O_NONBLOCK, opening a named pipe would wait for a program that writes to it.
  const flags = constants.O_RDONLY | constants.O_NONBLOCK;
  // The mode is for new files, which these flags never create. It is here because CodeQL reports
  // a call without one as an insecure temporary file.
  const descriptor = openSync(path, flags, 0o600);
  try {
    const file = fstatSync(descriptor);
    if (!file.isFile()) throw new Error(`Not a regular file: ${path}`);
    const text = file.size <= limit ? readFileSync(descriptor, "utf8") : null;
    return { size: file.size, text };
  } finally {
    closeSync(descriptor);
  }
}

/** Returns the text of a file, or adds the file to skippedFiles and returns null. */
function readText(root: string, file: string, skippedFiles: SkippedFile[]) {
  let size = 0;
  let reason = `over the ${MAX_FILE_BYTES}-byte limit`;
  try {
    const content = readRegularFile(join(root, file));
    size = content.size;
    if (content.text !== null) {
      // The byte order mark of UTF-16 is not valid UTF-8, so each byte becomes this character.
      if (!content.text.startsWith("\uFFFD\uFFFD")) return content.text;
      reason = "not UTF-8 text";
    }
  } catch {
    reason = "could not be read";
  }
  skippedFiles.push({ file, size, reason });
  return null;
}

// ---------------------------------------------------------------------------
// Map building
// ---------------------------------------------------------------------------

/** Returns the entries of a value from a manifest that hold a string, as valid ones all do. */
function stringEntries(value: unknown) {
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).filter(
    (entry): entry is [string, string] => typeof entry[1] === "string",
  );
}

function parseManifest(text: string): Record<string, unknown> | null {
  try {
    const json = JSON.parse(text.replace(/^\uFEFF/, ""));
    return typeof json === "object" && !Array.isArray(json) ? json : null;
  } catch {
    return null;
  }
}

function readManifests(root: string, files: string[], skippedFiles: SkippedFile[]) {
  return files
    .filter((file) => basename(file) === "package.json")
    .flatMap((file) => {
      const text = readText(root, file, skippedFiles);
      if (text === null) return [];
      const json = parseManifest(text);
      if (json) return [{ file, json }];
      // A malformed manifest should not stop the scan.
      skippedFiles.push({ file, size: Buffer.byteLength(text), reason: "not a JSON object" });
      return [];
    });
}

/** Returns the names of the packages that the workspaces field of the root package.json includes. */
function readWorkspaceNames(manifests: ReturnType<typeof readManifests>) {
  const field = manifests.find(({ file }) => file === "package.json")?.json.workspaces;
  // Yarn also accepts an object that holds the patterns.
  const isObject = typeof field === "object" && field !== null;
  const list = isObject && "packages" in field ? field.packages : field;
  const patterns = Array.isArray(list) ? list.filter((item) => typeof item === "string") : [];
  const matches = (file: string, pattern: string) =>
    matchesGlob(file, posix.join(pattern, "package.json"));

  const members = manifests.filter(
    ({ file }) =>
      patterns.some((pattern) => !pattern.startsWith("!") && matches(file, pattern)) &&
      !patterns.some((pattern) => pattern.startsWith("!") && matches(file, pattern.slice(1))),
  );
  return new Set(members.map(({ json }) => json.name));
}

/** Reads the commands an installed package provides. The names are null when it is not installed. */
function readBins(root: string, packageName: string): { source: string; names: string[] | null } {
  const source = `node_modules/${packageName}/package.json`;
  // The names come from the project, so ../a must not leave node_modules.
  if (toPackageName(packageName) !== packageName) return { source, names: null };
  try {
    const { bin } = JSON.parse(readRegularFile(join(root, source)).text ?? "");
    if (typeof bin === "string") return { source, names: [packageName.replace(/^@[^/]+\//, "")] };
    return { source, names: Object.keys(bin ?? {}) };
  } catch {
    return { source, names: null };
  }
}

/** Returns a function that finds a package in the lockfile of a manifest. It reads each lockfile once. */
function createLockfileReader(root: string, files: Set<string>) {
  const read = new Map<string, FindLocked>();
  return (manifest: string, name: string) => {
    const [path, other] = lockfilesOf(manifest, (file) => files.has(file));
    // With two lockfiles, one is a leftover, and nothing says which.
    if (!path || other) return undefined;
    let find = read.get(path);
    if (!find) {
      find = readLockfile(path, readLockfileText(join(root, path)));
      read.set(path, find);
    }
    const locked = find(posix.relative(posix.dirname(path), posix.dirname(manifest)) || ".", name);
    return locked && { ...locked, source: path };
  };
}

function readLockfileText(path: string) {
  try {
    return readRegularFile(path, MAX_LOCKFILE_BYTES).text ?? "";
  } catch {
    return "";
  }
}

/**
 * Finds the commands of a package that is not installed: in the lockfile of each project that declares
 * it, or else in the list of known commands. That list is right only for the versions that it was made
 * from. `searched` has the likely names also when `bins` is null, because some are not known.
 */
function findCommands(
  name: string,
  declared: { manifest: string; range: string }[],
  findLocked: ReturnType<typeof createLockfileReader>,
): { bins: { source: string; names: string[] } | null; searched: string[] } {
  const found = declared.map(({ manifest, range }) => {
    const locked = findLocked(manifest, name);
    if (locked?.commands) {
      return { source: locked.source, names: locked.commands, isCertain: true };
    }
    // "npm:typescript@5" installs a package under another name.
    const target = /^npm:((?:@[^/@]+\/)?[^/@]+)/.exec(range)?.[1] ?? name;
    const known = knownCommands(locked?.name ?? target);
    return {
      source: "the list of known commands",
      names: known?.commands ?? [],
      isCertain: known !== null && locked !== undefined && isCheckedVersion(locked.version, known),
    };
  });
  const searched = [...new Set(found.flatMap(({ names }) => names))];
  const isCertain = found.length > 0 && found.every((entry) => entry.isCertain);
  const source = [...new Set(found.map((entry) => entry.source))].join(", ");
  return { bins: isCertain ? { source, names: searched } : null, searched };
}

/** Whether a script runs a command, also as `./node_modules/.bin/tsc`, `'tsc'`, or `tsc@5`. */
function runsCommand(script: string, name: string, commandNames: string[]) {
  return script.split(/[\s;&|()'"`]+/).some((token) => {
    const path = token.replaceAll("\\", "/");
    const command = path.replace(/^.*\//, "").replace(/(.)@.*$/, "$1");
    return commandNames.includes(command) || path.includes(`node_modules/${name}/`);
  });
}

/** Reads the workflows, shell scripts, Dockerfiles, and Makefiles. */
function readRunners(root: string, files: string[], skippedFiles: SkippedFile[]) {
  return files.flatMap((file) => {
    // Such as bin/deploy, whose first line names the program that runs it, and .husky/pre-push.
    const isMaybeScript = extname(file) === "" && !isRunnerFile(file);
    if (!isMaybeScript && !isRunnerFile(file)) return [];
    const failures: SkippedFile[] = [];
    const text = readText(root, file, failures) ?? "";
    const isRunner = !isMaybeScript || file.startsWith(".husky/") || text.startsWith("#!");
    // The search for markers has read the other files, and has named those that it could not read.
    if (isRunner && !isMarkerFile(file)) skippedFiles.push(...failures);
    return isRunner ? [{ file, text }] : [];
  });
}

const runsTool = (text: string, names: string[]) =>
  names.some((name) => text.includes(name)) && isRunIn(text, names);

function escapeRegExp(text: string) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const RESOLVED_EXTENSIONS = [...CODE_EXTENSIONS, ...SFC_EXTENSIONS, ".json"];

/** Finds the listed file that a path in another file leads to, as bundlers and Node.js do. */
function resolveLocal(from: string, specifier: string, files: Set<string>) {
  const path = posix.join(posix.dirname(from), specifier.replace(/[?#].*$/, "")).replace(/\/$/, "");
  const candidates = [
    path,
    path.replace(/\.([cm]?)js(x?)$/, ".$1ts$2"), // TypeScript names the file that it writes
    ...RESOLVED_EXTENSIONS.map((extension) => path + extension),
    ...RESOLVED_EXTENSIONS.map((extension) => posix.join(path, `index${extension}`)),
  ];
  return candidates.find((candidate) => files.has(candidate));
}

const FOLLOWED_EXTENSIONS = new Set([...RESOLVED_EXTENSIONS, ".yaml", ".yml"]);
// Only these are read as configuration, so a certificate or an image that a file names is not.
const isFollowed = (file: string) =>
  FOLLOWED_EXTENSIONS.has(extname(file)) || /^\.[\w-]+rc$/.test(basename(file));

/** A text such as "./rules/a.js" that can be a file which a configuration loads, or one it writes. */
const isLocalPath = (text: string) => /^\.{1,2}\/[^*{}\s]+$/.test(text);

/** A text such as "test/setup.ts", which is a path only when it leads to a file of the project. */
const isMaybePath = (text: string) =>
  /^[^*{}\s:]+$/.test(text) && (text.includes("/") || FOLLOWED_EXTENSIONS.has(extname(text)));

/** A key such as ignores, excludedFiles, or testPathIgnorePatterns. The tool does not load its value. */
const isIgnoreKey = (key: string) => /ignore|exclude/i.test(key);

/** Removes from YAML without comments what its keys such as ignorePatterns name. */
function stripIgnoredYaml(source: string) {
  // First the values on the line of the key, such as ./a.js and [./a.js, ./b.js].
  const lastBracket = source.lastIndexOf("]");
  let inline = "";
  let end = 0;
  for (const match of source.matchAll(/(?<![\w-])([\w-]+)["']?:[ \t]+(?=\S)/g)) {
    if (match.index < end || !isIgnoreKey(match[1]!)) continue;
    const start = match.index + match[0].length;
    const close = source[start] === "[" && start < lastBracket ? source.indexOf("]", start) : -1;
    inline += source.slice(end, match.index);
    end = close >= 0 ? close + 1 : start + source.slice(start, start + 1_000).search(/[\s,\]}]|$/);
  }
  inline += source.slice(end);

  let ignored = -1; // the column of the key whose lines are left out
  return inline
    .split(/\r?\n/)
    .filter((line) => {
      const column = line.search(/\S/);
      const isInside = column > ignored || (column === ignored && line[column] === "-");
      if (ignored >= 0 && (column < 0 || isInside)) return false;
      const [, before, key] = /^(\s*(?:-\s+)*)["']?(\w[\w-]*)["']?:\s*$/.exec(line) ?? [];
      ignored = key && isIgnoreKey(key) ? before!.length : -1;
      return ignored < 0;
    })
    .join("\n");
}

/** Finds the texts in a configuration that can be paths. `source` is code or JSON. */
function findPathTexts(source: string, jsx: boolean) {
  const tokens = lexScript(source, jsx);
  const closing = findClosings(tokens);
  const texts: string[] = [];
  let aliasEnd = -1;
  for (let index = 0; index < tokens.length; index++) {
    const { kind, value } = tokens[index]!;
    const open = isCode(tokens[index + 1], ":") ? index + 2 : index + 1;
    const end = isCode(tokens[open], "(", "[", "{") ? closing.get(open) : undefined;
    const isIgnored = open === index + 2 ? isIgnoreKey(value) : value === "globalIgnores";
    if (isIgnored && (end !== undefined || tokens[open]?.kind === "string")) {
      index = end ?? open;
      continue;
    }
    if (end !== undefined && value === "alias") aliasEnd = end;
    if (end !== undefined && isCode(tokens[index], "join", "resolve")) {
      // path.join(folder, "test", "setup.ts")
      const parts = tokens.slice(open, end).filter((token) => token.kind === "string");
      if (parts.length > 1) texts.push(`./${parts.map((part) => part.value).join("/")}`);
    }
    // An alias for a folder, such as "./src", loads nothing.
    if (kind === "string" && (index > aliasEnd || extname(value))) texts.push(value);
  }
  return texts;
}

// Without an extension, such a file can also hold a token, as .sentryclirc does, so only these count.
const RC_FILE =
  /^\.(?:babel|commitlint|eslint|lintstaged|mocha|nyc|oxlint|postcss|prettier|release|stylelint|swc)rc$/;

/**
 * Whether a file is the configuration of some tool, by its name: .stylelintrc.json,
 * stryker.config.json, tsconfig.build.json, .storybook/main.ts, or .changeset/config.json.
 */
const isConfigFile = (file: string) =>
  /^(?:\.[\w-]+rc|[\w.-]+\.conf(?:ig)?|[tj]sconfig(?:\.[\w.-]+)?)\.(?:jsonc?|ya?ml|toml|[cm]?[jt]s)$/.test(
    basename(file),
  ) ||
  RC_FILE.test(basename(file)) ||
  /(?:^|\/)\.(?:changeset\/config\.json|storybook\/(?:main|preview)\.[cm]?[jt]sx?)$/.test(file);

/** A key whose value a tool loads, such as plugins, testRunner, or jsxImportSource. */
const isLoadingKey = (key: string) =>
  /^(?:extends|types|framework|importSource|jsxImportSource)$|(?:plugin|preset|addon|environment|reporter|runner|parser|changelog)s?$/i.test(
    key,
  );

/**
 * Whether a text is a short name in this file. The plugin "react" of ESLint is eslint-plugin-react,
 * the type "node" is @types/node, and the parser "typescript" of Prettier is a part of Prettier.
 * PostCSS has no short names, so there "autoprefixer" is the package.
 */
function isShortName(file: string, key: string, text: string) {
  const keys = /eslint|oxlint|babel/.test(basename(file))
    ? /^(?:extends|(?:js)?plugins|presets)$/i
    : /prettier/.test(basename(file))
      ? /^parser$/
      : /^types$/;
  return keys.test(key) && /^\w+\/?$/.test(text);
}

/**
 * Finds the packages that a configuration names as a text. `loaded` are those that the tool itself
 * loads, as in plugins: ["stylelint-order"]. The others can be anything, such as an entry of
 * external, or a value that is only equal to the name of a package.
 */
function findNamedPackages(file: string, text: string) {
  const extension = extname(file);
  const named = new Set<string>();
  const loaded = new Set<string>();
  const add = (value: string, isKey: boolean, loadingKey?: string) => {
    if (loadingKey !== undefined && !isKey && isShortName(file, loadingKey, value)) return;
    const name = toPackageName(value);
    // A key counts only as a whole, because "react/jsx-key" is the name of a rule.
    if (!name || (isKey && name !== value)) return;
    named.add(name);
    if (loadingKey !== undefined) loaded.add(name);
  };

  if (/^(?:\.ya?ml)?$/.test(extension) && !/^\s*[{[]/.test(text)) {
    readYamlNames(text, add);
  } else if (CODE_EXTENSIONS.has(extension)) {
    for (const script of findScripts(text, extension)) {
      const jsx = canHoldJsx(extension, script.attributes);
      readNames(lexScript(stripComments(script.text, jsx), jsx), ":", add);
    }
  } else if (extension === ".toml") {
    readNames(lexScript(text.replace(/(^|\s)#.*$/gm, "$1"), false), "=", add);
  } else {
    readNames(lexScript(stripComments(text, false), false), ":", add);
  }
  return { named, loaded };
}

type AddName = (value: string, isKey: boolean, loadingKey?: string) => void;

/** Reads the names in code, JSON, or TOML. `separator` is what stands after a key. */
function readNames(tokens: Token[], separator: string, add: AddName) {
  const closing = findClosings(tokens);
  const loadedBy = new Map<number, string>(); // the key that loads the text at an index
  for (let index = 0; index < tokens.length; index++) {
    const { kind, value } = tokens[index]!;
    const isKey = isCode(tokens[index + 1], separator);
    if (isKey && isIgnoreKey(value)) {
      index = closing.get(index + 2) ?? index + 2; // such as ignoreDependencies: ["a"]
      continue;
    }
    if (isKey && isLoadingKey(value)) {
      for (const place of findLoadedPlaces(tokens, closing, index + 2)) loadedBy.set(place, value);
    }
    const key = loadedBy.get(index);
    // The key of a map can stand without quotation marks, as in plugins: { autoprefixer: {} }.
    if (kind === "string" || (isKey && key !== undefined)) add(value, isKey, key);
  }
}

/**
 * Finds the places in the value of a loading key that name what the tool loads: "a", ["a"],
 * [["a", {}]], { name: "a" }, [resolve("a")], and { a: {} }. A text that is deeper, as in the
 * options or the code of a plugin, can be anything.
 */
function findLoadedPlaces(
  tokens: Token[],
  closing: Map<number, number>,
  start: number,
  isNested = false,
): number[] {
  const end = closing.get(start);
  if (end === undefined) return [start];
  const places: number[] = [];
  if (isCode(tokens[start], "{")) {
    for (let index = start + 1; index < end; index = (closing.get(index) ?? index) + 1) {
      if (!isCode(tokens[index + 1], ":", "=")) continue;
      const value = tokens[index + 2];
      // In a configuration of ESLint, the key is only a prefix: { react: reactPlugin }.
      const hasOptions = isCode(value, "{", "[") || /^(?:true|false)$/.test(value?.value ?? "");
      if (tokens[index]!.value === "name") places.push(index + 2);
      else if (!isNested && hasOptions) places.push(index);
    }
  } else if (isCode(tokens[start], "[")) {
    for (let index = start + 1; index < end; index = (closing.get(index) ?? index) + 1) {
      if (isCode(tokens[index], "[", "{")) {
        if (!isNested) places.push(...findLoadedPlaces(tokens, closing, index, true));
      } else if (isCode(tokens[index], "(")) {
        if (closing.get(index) === index + 2) places.push(index + 1);
      } else places.push(index);
    }
  }
  return places;
}

/** Reads the names in YAML line by line, because the indentation says what belongs to a key. */
function readYamlNames(text: string, add: AddName) {
  const source = stripIgnoredYaml(text.replace(/(^|\s)#.*$/gm, "$1")).replace(
    /"([^"\n]*)"(?=:\s)|'([^'\n]*)'(?=:\s)/g, // a key means the same without its quotation marks
    "$1$2",
  );
  // `map` is the column of the keys in plugins: { a: {} }, and null when the value is no such map.
  let loading: { key: string; column: number; map?: number | null } | undefined;
  let option: number | undefined; // the column of a key whose lines are options of a plugin
  const isInside = (line: string, column: number, parent: number) =>
    column > parent || (column === parent && line[line.search(/\S/)] === "-");
  for (const line of source.split(/\r?\n/)) {
    // Two steps, because one regular expression for both is slow for many hyphens in a line.
    const before = /^\s*(?:-\s+)*/.exec(line)![0];
    const content = line.slice(before.length);
    const colon = /^["'[{]/.test(content) ? -1 : content.search(/:(?:\s|$)/);
    const name = colon > 0 ? content.slice(0, colon) : undefined;
    const start = line.search(/\S/);
    if (start < 0) continue;
    if (option !== undefined && !isInside(line, start, option)) option = undefined;
    if (loading && !isInside(line, start, loading.column)) loading = undefined;

    let key = option === undefined ? loading?.key : undefined;
    if (name !== undefined) {
      if (loading?.map === undefined && loading)
        loading.map = start === before.length ? start : null;
      add(name, true, loading?.map === start ? key : undefined);
      if (!loading && isLoadingKey(name)) {
        loading = { key: name, column: before.length };
        key = name;
      } else {
        // The value of another key is an option, also on the lines below.
        if (loading) option ??= before.length;
        key = undefined;
      }
    } else if (loading) loading.map ??= null;
    for (const word of content.slice(colon > 0 ? colon + 1 : 0).split(/[\s"',[\]{}]+/)) {
      const isKey = word.endsWith(":");
      add(word.replace(/:$/, ""), isKey, isKey ? undefined : key);
    }
  }
}

/** Maps the index of each opening bracket to the index of the one that closes it. */
function findClosings(tokens: Token[]) {
  const closing = new Map<number, number>();
  const open: number[] = [];
  for (const [index, token] of tokens.entries()) {
    if (isCode(token, "(", "[", "{")) open.push(index);
    else if (isCode(token, ")", "]", "}") && open.length > 0) closing.set(open.pop()!, index);
  }
  return closing;
}

/**
 * Finds what a file loads. `imports` are certain, and null stands for one that the source does not
 * name. `paths` are only texts that look like a path, as in plugins: ["./rules/a.js"].
 */
function findLocalPaths(file: string, text: string, internalNames: Set<unknown>) {
  const extension = extname(file);
  const imports: (string | null)[] = [];
  const paths: string[] = [];
  if (CODE_EXTENSIONS.has(extension) || SFC_EXTENSIONS.has(extension)) {
    for (const script of findScripts(text, extension)) {
      const jsx = canHoldJsx(extension, script.attributes);
      const source = stripComments(script.text, jsx);
      for (const { specifier } of parseModuleReferences(source, jsx)) {
        const name = toPackageName(specifier);
        const isLocal = name === null || internalNames.has(name); // also an alias such as #rules
        // node:fs, bun:sqlite, or an address
        if (isLocal && !/^(?!file:)[a-z][\w+.-]*:/i.test(specifier)) imports.push(specifier);
      }
      if (hasComputedImport(source, jsx)) imports.push(null);
      paths.push(...findPathTexts(source, jsx));
    }
  } else {
    const isJson = /^\.jsonc?$/.test(extension) || /^\s*[{[]/.test(text);
    paths.push(
      ...(isJson
        ? findPathTexts(stripComments(text, false), false)
        : stripIgnoredYaml(text.replace(/(^|\s)#.*$/gm, "$1")).split(/[\s"',[\]]+/)),
    );
  }
  return {
    imports,
    paths: paths
      .map((path) => path.replace(/^<rootDir>\//, "./")) // Jest
      .filter((path) => isLocalPath(path) || isMaybePath(path)),
  };
}

// A configuration that loads more files than this is not followed to its end.
const MAX_CONFIG_IMPORTS = 100;

const isScript = (file: string) =>
  CODE_EXTENSIONS.has(extname(file)) || SFC_EXTENSIONS.has(extname(file));

/**
 * Follows the local files that configuration files load, because a custom lint rule or a local
 * plugin often imports nothing from the package that runs it. A script that a configuration only
 * names is listed, but not followed, because it can be the entry file of the whole app. What is not
 * followed is listed, with an empty path when the source does not name it.
 */
function followConfigFiles(
  root: string,
  configFiles: string[],
  files: Set<string>,
  internalNames: Set<unknown>,
  packageNames: Set<string>,
) {
  const followed = new Set(configFiles);
  const ends = new Set<string>(); // the files that are listed, but not followed
  const unfollowed = new Map<string, { file: string; path: string }>();
  const skip = (file: string, path: string) => unfollowed.set(`${file}\n${path}`, { file, path });
  // A Set visits what is added to it during the loop.
  for (const file of followed) {
    if (ends.has(file)) continue;
    const text = readText(root, file, []);
    if (text === null) {
      skip(file, "");
      continue;
    }
    const { imports, paths } = findLocalPaths(file, text, internalNames);
    const follow = (target: string, path: string, isNamed: boolean) => {
      if (!isFollowed(target)) return;
      if (!followed.has(target) && followed.size >= MAX_CONFIG_IMPORTS) {
        skip(file, path);
        return;
      }
      // JSON and YAML have no imports, so there a name is how a configuration loads another one.
      const isEnd = isScript(target) ? isNamed : isScript(file);
      if (isEnd && !followed.has(target)) ends.add(target);
      // An end for one file can be a configuration for another. Added again, it is visited.
      if (!isEnd && ends.delete(target)) followed.delete(target);
      followed.add(target);
    };
    for (const path of imports) {
      const target = path?.startsWith(".") ? resolveLocal(file, path, files) : undefined;
      if (target) follow(target, path!, false);
      else skip(file, path ?? "");
    }
    for (const path of paths) {
      // Many tools start at the root of the project, not at the folder of the file.
      const target = resolveLocal(file, path, files) ?? resolveLocal("", path, files);
      // Without a file, the path of a script or a configuration is a gap. Another one is probably
      // an output folder. Without "./", the path can also lead into a package.
      const isOutput = path
        .split("/")
        .some((part) => part === "node_modules" || SKIPPED_DIRECTORIES.has(part));
      const isLocal =
        isLocalPath(path) || (path.includes("/") && !packageNames.has(toPackageName(path) ?? ""));
      if (target) follow(target, path, true);
      else if (isLocal && FOLLOWED_EXTENSIONS.has(extname(path)) && !isOutput) skip(file, path);
    }
  }
  for (const file of ends) {
    // JSON that code loads, such as package.json, is data, and not a configuration that loads more.
    const text = extname(file) === ".json" ? "" : readText(root, file, []);
    const { imports, paths } = findLocalPaths(file, text ?? "", internalNames);
    const isListed = (path: string | null) =>
      path !== null && followed.has(resolveLocal(file, path, files) ?? "");
    const loadsMore = isScript(file)
      ? imports.some((path) => !isListed(path))
      : paths.some((path) => resolveLocal(file, path, files) && !isListed(path));
    if (text === null || loadsMore) skip(file, "");
  }
  return {
    configImports: [...followed].filter((file) => !configFiles.includes(file)).sort(),
    unfollowedImports: [...unfollowed.values()],
  };
}

// Vite+ includes Vitest, and calls its configuration vite.config.
const VITEST_PACKAGES = new Set(["vitest", "vite-plus"]);

/**
 * Finds the configuration files of a package, which can be in any folder. `commandNames` are the
 * names of its commands. A data file such as firebase.json belongs to the tool that has the command
 * `firebase`, and not to the package `firebase`, which is a library.
 */
function findConfigFiles(name: string, commandNames: string[], files: string[]) {
  // Also the commands, because the configuration of @playwright/test is playwright.config.ts.
  const baseName = [name.replace(/^@[^/]+\//, ""), ...commandNames].map(escapeRegExp).join("|");
  const find = (names: string) =>
    files.filter((file) => new RegExp(`^(?:${names})\\.[cm]?[jt]s$`).test(basename(file)));
  const own = files.filter((file) =>
    new RegExp(`^\\.(?:${baseName})rc(?:\\..+)?$`).test(basename(file)),
  );
  // Such as wrangler.jsonc. In another folder, the name can stand for anything, as in data/a.json.
  const folders = new Set(
    files.filter((file) => basename(file) === "package.json").map(posix.dirname),
  );
  const data = files.filter(
    (file) =>
      commandNames.length > 0 &&
      folders.has(posix.dirname(file)) &&
      basename(file) !== "package.json" &&
      new RegExp(
        `^(?:${commandNames.map(escapeRegExp).join("|")})(?:\\.config)?\\.(?:jsonc?|toml|ya?ml)$`,
      ).test(basename(file)),
  );
  if (!VITEST_PACKAGES.has(name))
    return [...own, ...data, ...find(`(?:${baseName})\\.config`)].sort();
  // Vitest reads vite.config only when the folder has no vitest.config.
  const vitest = find("vitest\\.(?:config|workspace|projects)");
  const vitestFolders = new Set(
    vitest.filter((file) => basename(file).startsWith("vitest.config.")).map(posix.dirname),
  );
  const vite = find("vite\\.config").filter((file) => !vitestFolders.has(posix.dirname(file)));
  return [...own, ...data, ...vitest, ...vite].sort();
}

export function buildMap({ root, packages }: { root?: string; packages?: string[] | null } = {}) {
  const absoluteRoot = resolve(root ?? process.cwd());
  if (!existsSync(absoluteRoot) || !statSync(absoluteRoot).isDirectory()) {
    throw new Error(`Root directory does not exist: ${absoluteRoot}`);
  }
  const { files, missingFiles, skippedFiles, skippedFolders, mode } = listFiles(absoluteRoot);
  const manifests = readManifests(absoluteRoot, files, skippedFiles);

  const internalNames = new Set(manifests.map((manifest) => manifest.json.name).filter(Boolean));
  const workspaceNames = readWorkspaceNames(manifests);
  const declared = new Map<string, { manifest: string; section: string; range: string }[]>();
  for (const { file, json } of manifests) {
    for (const section of DEPENDENCY_SECTIONS) {
      for (const [name, range] of stringEntries(json[section])) {
        // A linked workspace package has no release to review. A name alone does not tell,
        // because a test fixture can have the name of a real dependency.
        if (internalNames.has(name) && /^(?:workspace|file|link|portal):/.test(range)) continue;
        if (workspaceNames.has(name) && range === "*") continue;
        const declarations = declared.get(name) ?? [];
        declarations.push({ manifest: file, section, range });
        declared.set(name, declarations);
      }
    }
  }

  const requested = packages && packages.length > 0 ? new Set(packages) : null;
  const relevant = requested ?? new Set(declared.keys());

  const usage = new Map<
    string,
    {
      files: Map<string, Set<string>>;
      unnamedFiles: Set<string>;
      reexportFiles: Set<string>;
      typeFiles: Set<string>;
      subpaths: Set<string>;
    }
  >();
  const allMarkers: (ReturnType<typeof parseMarkers>[number] & { file: string })[] = [];

  for (const file of files) {
    const extension = extname(file);
    const isCode = CODE_EXTENSIONS.has(extension) || SFC_EXTENSIONS.has(extension);
    const isStyle = STYLE_EXTENSIONS.has(extension);
    if (!isMarkerFile(file)) continue;

    const text = readText(absoluteRoot, file, skippedFiles);
    if (text === null) continue;

    for (const marker of parseCommentMarkers(text, extension || basename(file))) {
      allMarkers.push({ ...marker, file });
    }

    let references: ReturnType<typeof parseModuleReferences> = [];
    if (isCode) {
      references = findScripts(text, extension).flatMap((script) => {
        const jsx = canHoldJsx(extension, script.attributes);
        const isComponent = SFC_EXTENSIONS.has(extension);
        return parseModuleReferences(stripComments(script.text, jsx), jsx, isComponent);
      });
    } else if (isStyle) {
      references = parseStyleReferences(text, extension !== ".css");
    }

    for (const { specifier, symbols, isExported, isTypeExported } of references) {
      const name = toPackageName(specifier);
      if (!name || !relevant.has(name)) continue;

      const entry = usage.get(name) ?? {
        files: new Map(),
        unnamedFiles: new Set(),
        reexportFiles: new Set(),
        typeFiles: new Set(),
        subpaths: new Set(),
      };
      usage.set(name, entry);
      const fileSymbols = entry.files.get(file) ?? new Set();
      entry.files.set(file, fileSymbols);
      for (const symbol of symbols) fileSymbols.add(symbol);
      if (symbols.length === 0) entry.unnamedFiles.add(file);
      if (isExported) entry.reexportFiles.add(file);
      if (isTypeExported) entry.typeFiles.add(file);
      if (specifier !== name) entry.subpaths.add(specifier);
    }
  }

  const names = [...relevant].sort();
  const listed = new Set(files);
  const findLocked = createLockfileReader(absoluteRoot, listed);
  const packageNames = new Set(declared.keys());
  const runners = readRunners(absoluteRoot, files, skippedFiles);
  const configurations = files.filter(isConfigFile).map((file) => {
    // The search for markers has read the other files, and has named those that it could not read.
    const text = readText(absoluteRoot, file, isMarkerFile(file) ? [] : skippedFiles);
    return { file, ...findNamedPackages(file, text ?? "") };
  });
  const result = names.map((name) => {
    const entry = usage.get(name);
    const fileEntries = entry
      ? [...entry.files.entries()].map(([file, symbols]) => ({
          file,
          symbols: [...symbols].sort(),
        }))
      : [];

    // A Map, because an object already has members named toString and constructor.
    const symbolCounts = new Map<string, number>();
    for (const { symbols } of fileEntries) {
      for (const symbol of symbols) {
        if (OPAQUE_SYMBOLS.has(symbol)) continue;
        symbolCounts.set(symbol, (symbolCounts.get(symbol) ?? 0) + 1);
      }
    }

    const baseName = name.replace(/^@[^/]+\//, "");
    // @types packages are never run, and their base name ("node") collides with real commands.
    const isRun = !name.startsWith("@types/");
    let bins = isRun ? readBins(absoluteRoot, name) : null;
    const commandNames = isRun ? [baseName, ...(bins?.names ?? [])] : [];
    if (bins && !bins.names) {
      const other = findCommands(name, declared.get(name) ?? [], findLocked);
      bins = other.bins ?? bins;
      commandNames.push(...other.searched);
      // Without a declaration, no version says which commands are certain, but a likely one counts.
      if (!declared.has(name)) commandNames.push(...(knownCommands(name)?.commands ?? []));
    }
    const scripts: string[] = [];
    for (const { json } of manifests) {
      for (const [scriptName, command] of stringEntries(json.scripts)) {
        if (!runsCommand(command, name, commandNames)) continue;
        if (!scripts.includes(scriptName)) scripts.push(scriptName);
      }
    }

    // Without the names, the name of the package is only a guess, but a guess can find a file.
    const runNames = bins?.names ?? commandNames;
    const configFiles = findConfigFiles(name, runNames, files);
    const followed = followConfigFiles(
      absoluteRoot,
      configFiles,
      listed,
      internalNames,
      packageNames,
    );

    return {
      name,
      declared: declared.get(name) ?? [],
      files: fileEntries.map(({ file }) => file).sort(),
      symbols: Object.fromEntries(symbolCounts),
      opaqueFiles: fileEntries
        .filter(({ symbols }) => symbols.some((symbol) => OPAQUE_SYMBOLS.has(symbol)))
        .map(({ file }) => file)
        .sort(),
      // Such as import "x" and @import "x", after which any file can use what the package adds.
      unnamedFiles: entry ? [...entry.unnamedFiles].sort() : [],
      // Such as export * from "x", after which other files use the package without its name.
      reexportFiles: entry ? [...entry.reexportFiles].sort() : [],
      // Those that export only types of it.
      typeFiles: entry ? [...entry.typeFiles.difference(entry.reexportFiles)].sort() : [],
      subpaths: entry ? [...entry.subpaths].sort() : [],
      configFiles,
      ...followed,
      // The configuration of another tool, such as .stylelintrc.json for stylelint-order.
      namedFiles: isRun
        ? configurations
            // When code imports the package, a name that the tool does not load says nothing new.
            .filter(({ named, loaded }) => (entry ? loaded : named).has(name))
            .map(({ file }) => file)
            .filter((file) => !configFiles.includes(file))
        : [],
      runFiles: (runNames.length > 0 ? runners : [])
        .filter(({ text }) => runsTool(text, [name, ...runNames]))
        .map(({ file }) => file)
        .sort(),
      scripts,
      bins,
      commandNames: [...new Set(commandNames)],
      fingerprint: computeFingerprint(fileEntries),
      markers: allMarkers.filter((marker) => marker.package === name),
    };
  });

  const reported = new Set(names);
  const otherMarkers = requested
    ? []
    : allMarkers.filter((marker) => !reported.has(marker.package));

  return {
    root: absoluteRoot,
    mode,
    files,
    missingFiles,
    filesScanned: files.length,
    skippedFiles,
    skippedFolders,
    packages: result,
    otherMarkers,
  };
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

export type DependencyMap = ReturnType<typeof buildMap>;

function formatMarker(marker: DependencyMap["otherMarkers"][number]) {
  const fields = [marker.description];
  if (marker.upstream) fields.push(`upstream: ${marker.upstream}`);
  if (marker.removeWhen) fields.push(`remove-when: ${marker.removeWhen}`);
  return `${marker.file}:${marker.line}  WORKAROUND(${marker.package}): ${fields.join(" | ")}`;
}

function formatDeclared(declared: DependencyMap["packages"][number]["declared"]) {
  if (declared.length === 0)
    return "not a direct dependency (transitive, or not declared in a scanned manifest)";

  const groups = new Map<string, string[]>();
  for (const { manifest, section, range } of declared) {
    const key = `${section} ${range}`;
    groups.set(key, [...(groups.get(key) ?? []), manifest]);
  }

  return [...groups.entries()]
    .map(([key, manifests]) => {
      if (manifests.length === 1)
        return manifests[0] === "package.json" ? key : `${key} in ${manifests[0]}`;
      return `${key} (${manifests.length} manifests)`;
    })
    .join("; ");
}

export function formatText(map: DependencyMap, { maxFiles = 12 } = {}) {
  const lines = [`dependency-map  root=${map.root}  scan=${map.mode}  files=${map.filesScanned}`];

  if (map.skippedFiles.length > 0) {
    lines.push("skipped files (usage in them is unknown):");
    for (const { file, size, reason } of map.skippedFiles.slice(0, maxFiles)) {
      lines.push(`  ${file}  ${size} bytes, ${reason}`);
    }
    const more = map.skippedFiles.length - maxFiles;
    if (more > 0) lines.push(`  (+${more} more)`);
  }
  if (map.skippedFolders.length > 0) {
    lines.push(`skipped folders (usage in them is unknown): ${map.skippedFolders.join(", ")}`);
  }

  for (const pkg of map.packages) {
    lines.push("");
    lines.push(`${pkg.name}  [${formatDeclared(pkg.declared)}]  fingerprint=${pkg.fingerprint}`);

    if (pkg.files.length === 0) {
      lines.push("  imported in: 0 files");
    } else {
      const shown = pkg.files.slice(0, maxFiles).join(", ");
      const more = pkg.files.length > maxFiles ? ` (+${pkg.files.length - maxFiles} more)` : "";
      lines.push(
        `  imported in ${pkg.files.length} file${pkg.files.length === 1 ? "" : "s"}: ${shown}${more}`,
      );
    }

    const symbolEntries = Object.entries(pkg.symbols).sort(
      (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
    );
    if (symbolEntries.length > 0) {
      lines.push(
        `  named symbols: ${symbolEntries.map(([symbol, count]) => `${symbol} (${count} file${count === 1 ? "" : "s"})`).join(", ")}`,
      );
    }
    if (pkg.opaqueFiles.length > 0 && pkg.opaqueFiles.length === pkg.files.length) {
      lines.push(
        "  all imports are opaque (default, namespace, require, or dynamic): member usage is not tracked, grep the files above",
      );
    } else if (pkg.opaqueFiles.length > 0) {
      const shown = pkg.opaqueFiles.slice(0, maxFiles).join(", ");
      const more =
        pkg.opaqueFiles.length > maxFiles ? ` (+${pkg.opaqueFiles.length - maxFiles} more)` : "";
      lines.push(
        `  opaque imports (default, namespace, or require; member usage not tracked, grep these files): ${shown}${more}`,
      );
    }
    if (pkg.subpaths.length > 0) lines.push(`  subpaths: ${pkg.subpaths.join(", ")}`);
    if (pkg.configFiles.length > 0) lines.push(`  config files: ${pkg.configFiles.join(", ")}`);
    if (pkg.namedFiles.length > 0) lines.push(`  named in: ${pkg.namedFiles.join(", ")}`);
    if (pkg.scripts.length > 0) lines.push(`  package.json scripts: ${pkg.scripts.join(", ")}`);
    if (pkg.runFiles.length > 0) lines.push(`  run in: ${pkg.runFiles.join(", ")}`);
    if (pkg.bins?.names) {
      lines.push(`  bin names: ${pkg.bins.names.join(", ") || "none"} (from ${pkg.bins.source})`);
    } else if (pkg.bins) {
      const searched = pkg.commandNames.map((name) => `"${name}"`).join(", ");
      lines.push(
        `  bin names: unavailable (${pkg.bins.source} could not be read, and the lockfile and the known commands do not settle them), so scripts were searched for ${searched} only`,
      );
    }
    if (pkg.markers.length > 0) {
      lines.push("  workaround markers:");
      for (const marker of pkg.markers) lines.push(`    ${formatMarker(marker)}`);
    }
  }

  if (map.otherMarkers.length > 0) {
    lines.push("", "other workaround markers (name is not a declared package):");
    for (const marker of map.otherMarkers) lines.push(`  ${formatMarker(marker)}`);
  }

  // A file name can hold a line break. Escaped, it cannot pass for a line of this report, or
  // for a command to GitHub Actions.
  const escape = (character: string) =>
    `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`;
  return lines.map((line) => line.replace(/\p{Cc}/gu, escape)).join("\n");
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const HELP = `Usage: node dependency-map.ts [--root <dir>] [--packages a,b,c] [--json] [--max-files <n>]

  --root <dir>        Project directory to scan (default: current directory)
  --packages <list>   Comma-separated package names to report (default: all declared)
  --json              Print full JSON with no truncation
  --max-files <n>     File names to list per package in text output (default: 12)
`;

function parseArguments(argv: string[]) {
  const options = {
    root: process.cwd(),
    packages: null as string[] | null,
    json: false,
    maxFiles: 12,
    help: false,
  };
  const remaining = [...argv];
  const takeValue = (flag: string) => {
    const value = remaining.shift();
    if (!value || value.startsWith("--")) throw new Error(`${flag} needs a value`);
    return value;
  };

  for (let argument = remaining.shift(); argument !== undefined; argument = remaining.shift()) {
    if (argument === "--root") options.root = takeValue(argument);
    else if (argument === "--packages") {
      options.packages = takeValue(argument)
        .split(",")
        .map((name) => name.trim())
        .filter(Boolean);
      if (options.packages.length === 0) throw new Error("--packages needs a package name");
    } else if (argument === "--json") options.json = true;
    else if (argument === "--max-files") options.maxFiles = Number(takeValue(argument));
    else if (argument === "--help" || argument === "-h") options.help = true;
    else throw new Error(`Unknown argument: ${argument}`);
  }
  if (!Number.isInteger(options.maxFiles) || options.maxFiles < 1)
    throw new Error("--max-files must be a positive integer");
  return options;
}

/** Prints the message and sets the exit code, so that the output is written before the exit. */
function fail(error: unknown, help = "") {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n${help}`);
  process.exitCode = 2;
}

function main() {
  let options;
  try {
    options = parseArguments(process.argv.slice(2));
  } catch (error) {
    fail(error, `\n${HELP}`);
    return;
  }
  if (options.help) {
    process.stdout.write(HELP);
    return;
  }

  try {
    const map = buildMap(options);
    const output = options.json ? JSON.stringify(map, null, 2) : formatText(map, options);
    process.stdout.write(`${output}\n`);
  } catch (error) {
    fail(error);
  }
}

// `vp pack` bundles every module into dist/index.js, where import.meta.url is the URL of the
// bundle that Node.js is running. The file name check keeps the map from starting there.
const ownPath = fileURLToPath(import.meta.url);
const invokedDirectly =
  basename(ownPath) === "dependency-map.ts" &&
  process.argv[1] !== undefined &&
  existsSync(process.argv[1]) &&
  realpathSync(process.argv[1]) === ownPath;
if (invokedDirectly) main();
