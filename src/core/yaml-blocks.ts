// Reads the part of YAML that workflows and pnpm-workspace.yaml are written in. The Action has no
// package in its bundle, so it cannot use a parser from npm. Whatever this does not know makes the
// whole file unreadable, because a wrong answer is worse than none.

/** A list in brackets or an object in braces stays a string. `listOf` reads the simple ones. */
export type Yaml = string | Yaml[] | Map<string, Yaml>;

const BLOCK_SCALAR = /^([|>])(-?)(?:\s+#.*)?$/;
// Anchors, aliases, tags, other block texts, and what cannot start a value.
const IS_UNKNOWN = /^(?:[&*!%@`|>,\]}#]|[-?:](?:\s|$))/;
const MAX_DEPTH = 50;
// Each line of a value in quotes or brackets looks for its end again from the start.
const MAX_VALUE_LINES = 100;

/** Returns null for a file that has something else than plain blocks. */
export function readYaml(source: string): Yaml | null {
  const lines = source.replace(/^\uFEFF/, "").split(/\r?\n/);
  let at = 0;

  const indentOf = (line: string) => line.length - line.trimStart().length;
  const isBlank = (line: string) => /^\s*(?:#|$)/.test(line);
  /** Moves to the next line with content. */
  function peek(): string | undefined {
    while (at < lines.length && isBlank(lines[at]!)) {
      at += 1;
    }
    const line = lines[at];
    if (line !== undefined && /^ *\t/.test(line)) {
      throw new Error("a tab");
    }
    return line;
  }

  function readBlock(indent: number, depth: number): Yaml {
    if (depth > MAX_DEPTH) {
      throw new Error("too deep");
    }
    return isItem(lines[at]!) ? readList(indent, depth) : readMap(indent, depth);
  }

  function readList(indent: number, depth: number): Yaml[] {
    const list: Yaml[] = [];
    for (let line = peek(); line !== undefined && indentOf(line) >= indent; line = peek()) {
      if (indentOf(line) > indent) {
        throw new Error("a wrong indent");
      }
      if (!isItem(line)) {
        break; // the next key, when the list is not indented
      }
      const content = line.slice(indent + 1).trimStart();
      const column = line.length - content.length;
      if (content === "" || content.startsWith("#")) {
        at += 1;
        list.push(readNested(indent, depth));
      } else if (isItem(content) || splitKey(content)) {
        // The content of an item is a block of its own that starts in the same line.
        lines[at] = " ".repeat(column) + content;
        list.push(readBlock(column, depth + 1));
      } else {
        list.push(readScalar(content, indent));
      }
    }
    return list;
  }

  function readMap(indent: number, depth: number): Map<string, Yaml> {
    const map = new Map<string, Yaml>();
    for (let line = peek(); line !== undefined && indentOf(line) >= indent; line = peek()) {
      const entry = indentOf(line) === indent ? splitKey(line.trimStart()) : null;
      if (!entry || map.has(entry.key)) {
        throw new Error("not a key");
      }
      if (entry.value === "" || entry.value.startsWith("#")) {
        at += 1;
        // A list under a key can have the same indent as the key.
        const next = peek();
        const isFlatList = next !== undefined && indentOf(next) === indent && isItem(next);
        map.set(entry.key, isFlatList ? readList(indent, depth + 1) : readNested(indent, depth));
      } else {
        map.set(entry.key, readScalar(entry.value, indent));
      }
    }
    return map;
  }

  /** Reads what belongs to a key or an item without a value in its own line. */
  function readNested(indent: number, depth: number): Yaml {
    const next = peek();
    if (next === undefined || indentOf(next) <= indent) {
      return "";
    }
    if (isItem(next) || splitKey(next.trimStart())) {
      return readBlock(indentOf(next), depth + 1);
    }
    return readScalar(next.trimStart(), indent);
  }

  /** Reads a value that starts in the current line, and moves behind it. */
  function readScalar(start: string, indent: number): string {
    at += 1;
    const block = BLOCK_SCALAR.exec(start);
    if (block) {
      return readBlockScalar(block[1] === ">", block[2]!, indent);
    }
    if (IS_UNKNOWN.test(start)) {
      throw new Error("not known");
    }
    const parts = [start];
    // A value goes on in each line that is further in. A comment ends a plain one.
    const isQuoted = /^["']/.test(start);
    const isFlow = /^[[{]/.test(start);
    const isOpen = () =>
      isFlow ? flowEnd(parts.join(" ")) === -1 : !isQuoted || quotedEnd(parts.join(" ")) === -1;
    while (at < lines.length && isOpen()) {
      const line = lines[at]!;
      if (line.trim() === "" || indentOf(line) <= indent || (!isQuoted && isCommented(parts))) {
        break;
      }
      if (/^\s*#/.test(line) && !isQuoted) {
        break;
      }
      if (parts.length === MAX_VALUE_LINES) {
        throw new Error("too long");
      }
      parts.push(line.trim());
      at += 1;
    }
    const text = parts.join(" ");
    if (!isQuoted && !isFlow) {
      const value = text.replace(/\s+#.*$/, "").trimEnd();
      if (/:(?:\s|$)/.test(value)) {
        throw new Error("a key inside a value");
      }
      return value;
    }
    const end = isFlow ? flowEnd(text) : quotedEnd(text);
    if (end === -1 || !/^\s*(?:#.*)?$/.test(text.slice(end + 1))) {
      throw new Error("no end");
    }
    const value = text.slice(0, end + 1);
    return isFlow ? value : unquote(value);
  }

  function readBlockScalar(isFolded: boolean, chomping: string, indent: number): string {
    const content: string[] = [];
    let own = -1;
    for (; at < lines.length; at += 1) {
      const line = lines[at]!;
      if (line.trim() === "") {
        content.push("");
        continue;
      }
      if (indentOf(line) <= indent || (own !== -1 && indentOf(line) < own)) {
        break;
      }
      own = own === -1 ? indentOf(line) : own;
      content.push(line.slice(own));
    }
    const text = content.join("\n").replace(/\n+$/, "");
    const folded = isFolded ? fold(text) : text;
    return chomping === "-" || text === "" ? folded : `${folded}\n`;
  }

  try {
    if (/^---\s*(?:#.*)?$/.test(peek() ?? "")) {
      at += 1;
    }
    const first = peek();
    if (first === undefined) {
      return "";
    }
    const value = readBlock(indentOf(first), 0);
    return peek() === undefined ? value : null;
  } catch {
    return null;
  }
}

/** Joins lines with a space. One that is further in keeps its line break, and so does an empty one. */
function fold(text: string): string {
  let folded = "";
  let last = "";
  for (const [breaks, line] of text.matchAll(/(\n*)([^\n]+)/g).map(([, a, b]) => [a!, b!])) {
    const isKept = last === "" || /^\s/.test(line) || /^\s/.test(last);
    folded += (isKept || breaks === "" ? breaks : breaks.slice(1) || " ") + line;
    last = line;
  }
  return folded;
}

const isItem = (line: string) => /^\s*-(?:\s|$)/.test(line);
const isCommented = (parts: string[]) => /\s#/.test(parts.at(-1)!);

/** Splits `key: value`. A key in quotes can hold a colon. */
function splitKey(text: string): { key: string; value: string } | null {
  if (/^["']/.test(text)) {
    const end = quotedEnd(text);
    const rest = end === -1 ? "" : text.slice(end + 1);
    return /^\s*:(?:\s|$)/.test(rest)
      ? { key: unquote(text.slice(0, end + 1)), value: rest.replace(/^\s*:/, "").trim() }
      : null;
  }
  const colon = text.search(/:(?:\s|$)/);
  const key = text.slice(0, colon).trimEnd();
  return colon < 1 || isItem(key) || /^[[{&*!|>%@`?#]/.test(key) || /\s#/.test(key)
    ? null
    : { key, value: text.slice(colon + 1).trim() };
}

/** Finds the quote that ends a text in quotes, or -1. */
function quotedEnd(text: string): number {
  const quote = text[0]!;
  for (let index = 1; index < text.length; index += 1) {
    if (quote === '"' && text[index] === "\\") {
      index += 1;
    } else if (text[index] === quote) {
      if (quote === '"' || text[index + 1] !== "'") {
        return index;
      }
      index += 1;
    }
  }
  return -1;
}

/** Finds the bracket or brace that ends a list or an object, or -1. */
function flowEnd(text: string): number {
  let depth = 0;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index]!;
    if (/["']/.test(character)) {
      const end = quotedEnd(text.slice(index));
      if (end === -1) {
        return -1;
      }
      index += end;
    } else if (/[[{]/.test(character)) {
      depth += 1;
    } else if (/[\]}]/.test(character) && (depth -= 1) === 0) {
      return index;
    }
  }
  return -1;
}

function unquote(text: string): string {
  if (text.startsWith("'")) {
    return text.slice(1, -1).replaceAll("''", "'");
  }
  // The escapes of JSON are the common ones. JSON.parse throws for another one.
  return String(JSON.parse(text));
}

/**
 * The texts of a list, also of one such as `[main, "release/*"]`, and of a single value. There are none
 * for a list in brackets that holds something else.
 */
export function listOf(value: Yaml | undefined): string[] {
  if (Array.isArray(value)) {
    return value.filter((item) => typeof item === "string");
  }
  if (typeof value !== "string" || value === "") {
    return [];
  }
  const list = /^\[(.*)\]$/s.exec(value)?.[1];
  return list === undefined ? [value] : readItems(list);
}

function readItems(list: string): string[] {
  const items: string[] = [];
  for (let rest = list.trim(); rest !== "";) {
    const isQuoted = /^["']/.test(rest);
    const end = isQuoted ? quotedEnd(rest) + 1 : rest.search(/,|$/);
    const text = rest.slice(0, end).trimEnd();
    const after = rest.slice(end).trimStart();
    if (text === "" || (!isQuoted && /[[\]{}]/.test(text)) || !/^(?:,|$)/.test(after)) {
      return [];
    }
    try {
      items.push(isQuoted ? unquote(text) : text);
    } catch {
      return []; // an escape that JSON does not have
    }
    rest = after.slice(1).trimStart();
  }
  return items;
}
