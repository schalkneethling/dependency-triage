import { PROBE_LINE, describeRuntime } from "./core/probe.ts";

const runtime = describeRuntime(import.meta.url);

console.log(PROBE_LINE);
console.log(`node=${runtime.node}`);
console.log(`action root=${runtime.actionRoot}`);
console.log(`node_modules next to the action=${runtime.nodeModulesPresent}`);
