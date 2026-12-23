import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { onTestFinished } from "vite-plus/test";

/** Writes the files of a checkout to a new folder, which is gone after the test. */
export function projectFolder(files: Record<string, string> = {}): string {
  const folder = mkdtempSync(join(tmpdir(), "dependency-triage-project-"));
  onTestFinished(() => rmSync(folder, { recursive: true }));
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(folder, name)), { recursive: true });
    writeFileSync(join(folder, name), content);
  }
  return folder;
}
