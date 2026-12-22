export interface Hunk {
  /** The text after the second `@@`: for YAML, the top-level key that the hunk starts in. */
  heading: string;
  lines: string[];
}

export interface FileDiff {
  path: string;
  hunks: Hunk[];
}

const HUNK = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@ ?(.*)$/;

/** Reads a unified diff as Git writes it. A file without a text change is left out. */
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
      oldPath = line.slice("--- a/".length);
    } else if (line.startsWith("+++ ")) {
      const deleted = line === "+++ /dev/null";
      files.push({ path: deleted ? oldPath : line.slice("+++ b/".length), hunks: [] });
    } else {
      const match = HUNK.exec(line);
      if (match) {
        oldLines = Number(match[1] ?? 1);
        newLines = Number(match[2] ?? 1);
        hunk = { heading: match[3] ?? "", lines: [] };
        files.at(-1)?.hunks.push(hunk);
      }
    }
  }
  return files;
}
