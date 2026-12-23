export interface Hunk {
  /** The number of the first line in the old file. */
  start: number;
  /** The text after the second `@@`: for YAML, the top-level key that the hunk starts in. */
  heading: string;
  lines: string[];
}

export interface FileDiff {
  path: string;
  hunks: Hunk[];
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,(\d+))? @@ ?(.*)$/;

/**
 * Reads a unified diff as Git writes it. A binary file has no hunks, and a file that is only moved
 * or gets another mode is left out.
 */
export function parseDiff(diff: string): FileDiff[] {
  const files: FileDiff[] = [];
  let oldPath = "";
  let hunk: Hunk | undefined;
  // The lines that the hunk still has. Counting them is the only way to tell a removed line that
  // starts with `-- ` from the header of the next file.
  let oldLines = 0;
  let newLines = 0;

  for (const line of diff.split("\n")) {
    if (hunk && (oldLines > 0 || newLines > 0)) {
      if (!line.startsWith("\\")) {
        hunk.lines.push(line);
        oldLines -= line.startsWith("+") ? 0 : 1;
        newLines -= line.startsWith("-") ? 0 : 1;
      }
    } else if (line.startsWith("--- ")) {
      oldPath = filePath(line.slice("--- ".length));
    } else if (line.startsWith("+++ ")) {
      files.push({ path: filePath(line.slice("+++ ".length)) || oldPath, hunks: [] });
    } else if (line.startsWith("Binary files ")) {
      files.push({ path: binaryPath(line), hunks: [] });
    } else {
      const match = HUNK.exec(line);
      if (match) {
        oldLines = Number(match[2] ?? 1);
        newLines = Number(match[3] ?? 1);
        hunk = { start: Number(match[1]), heading: match[4] ?? "", lines: [] };
        files.at(-1)?.hunks.push(hunk);
      }
    }
  }
  return files;
}

/**
 * Gives the text of a file after a change. The file can have moved on since the pull request was
 * opened, so a hunk also fits at another line when its old lines are at only one place. The result is
 * undefined when a hunk does not fit.
 */
export function applyHunks(text: string, hunks: Hunk[]): string | undefined {
  let lines = text.split("\n");
  let end = lines.length;
  for (const { start, lines: changed } of hunks.toReversed()) {
    const without = (sign: string) =>
      changed.filter((line) => !line.startsWith(sign)).map((line) => line.slice(1));
    const before = without("+");
    const fits = (index: number) =>
      index + before.length <= end &&
      before.every((line, offset) => lines[index + offset] === line);
    const places = fits(start - 1) ? [start - 1] : [...lines.keys()].filter(fits);
    const [index] = places;
    if (before.length === 0 || index === undefined || places.length > 1) {
      return undefined;
    }
    lines = [...lines.slice(0, index), ...without("-"), ...lines.slice(index + before.length)];
    end = index;
  }
  return lines.join("\n");
}

/**
 * Reads the path from `Binary files a/x and b/x differ`. A path can hold ` and b/` itself, so the
 * right place to split is where both sides are the same path, or where one side is missing.
 */
function binaryPath(line: string): string {
  const sides = line.slice("Binary files ".length, -" differ".length);
  const splits = [...sides.matchAll(/ and (?="?b\/|\/dev\/null$)/g)].map(({ index }) => ({
    from: filePath(sides.slice(0, index)),
    to: filePath(sides.slice(index + " and ".length)),
  }));
  const split = splits.find(({ from, to }) => !from || !to || from === to) ?? splits[0];
  return split?.to || split?.from || "";
}

/**
 * Reads the path from a file header, without its `a/` or `b/`. Git puts a tab after a path that has
 * a space, and writes a path with special characters in quotes, with escapes as in C. The result is
 * empty for `/dev/null`, the missing side of a new or deleted file.
 */
function filePath(header: string): string {
  const name = header.replace(/\t$/, "");
  if (name === "/dev/null") {
    return "";
  }
  return (name.startsWith('"') ? unquote(name.slice(1, -1)) : name).slice("a/".length);
}

const ESCAPES: Record<string, string> = {
  a: "\x07",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
  v: "\v",
};

/** An octal escape stands for one byte of UTF-8, so the bytes are decoded together. */
function unquote(quoted: string): string {
  const parts = quoted.matchAll(/\\([0-7]{3})|\\(.)|[^\\]+/g);
  const bytes = [...parts].map(([text, octal, letter]) =>
    octal
      ? Buffer.from([Number.parseInt(octal, 8)])
      : Buffer.from(letter ? (ESCAPES[letter] ?? letter) : text),
  );
  return Buffer.concat(bytes).toString("utf8");
}
