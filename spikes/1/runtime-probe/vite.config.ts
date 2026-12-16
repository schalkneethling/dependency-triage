import { defineConfig } from "vite-plus";

export default defineConfig({
  pack: {
    // No src/index.ts exists, so the entry is required. The key names the output file.
    entry: { index: "src/main.ts" },
    // With "type": "module" in package.json, this emits index.js instead of index.mjs.
    fixedExtension: false,
    // An action ships no type declarations. The scaffolded dts block fails under TypeScript 7.
    dts: false,
    // The runner provides Node.js 24 for runs.using: node24.
    target: "node24",
    deps: {
      // Fail the build if the bundle would import any package. Node built-ins stay allowed.
      onlyImport: [],
    },
  },
});
