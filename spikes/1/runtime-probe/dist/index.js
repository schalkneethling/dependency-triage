import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
//#region src/core/probe.ts
const PROBE_LINE = "dependency-triage runtime probe: core/probe.ts loaded";
function describeRuntime(bundleUrl) {
	const actionRoot = dirname(dirname(fileURLToPath(bundleUrl)));
	return {
		node: process.version,
		actionRoot,
		nodeModulesPresent: existsSync(join(actionRoot, "node_modules"))
	};
}
//#endregion
//#region src/main.ts
const runtime = describeRuntime(import.meta.url);
console.log(PROBE_LINE);
console.log(`node=${runtime.node}`);
console.log(`action root=${runtime.actionRoot}`);
console.log(`node_modules next to the action=${runtime.nodeModulesPresent}`);
//#endregion
export {};
