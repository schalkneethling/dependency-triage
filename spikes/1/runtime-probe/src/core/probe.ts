import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// The marker the owner searches for in the Actions log.
export const PROBE_LINE = "dependency-triage runtime probe: core/probe.ts loaded";

export function describeRuntime(bundleUrl: string) {
  const actionRoot = dirname(dirname(fileURLToPath(bundleUrl)));
  return {
    node: process.version,
    actionRoot,
    nodeModulesPresent: existsSync(join(actionRoot, "node_modules")),
  };
}
