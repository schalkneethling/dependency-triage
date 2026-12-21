import { expect, test } from "vite-plus/test";
import { startMessage } from "../src/main.ts";

test("the stub names the Action", () => {
  expect(startMessage()).toContain("dependency-triage");
});
