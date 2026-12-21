import { review } from "./review.ts";

// The Action's entry point, bundled into dist/index.js.
process.exitCode = await review({ env: process.env, fetch });
