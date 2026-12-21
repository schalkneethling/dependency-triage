import { expect, test } from "vite-plus/test";
import { codeSpan } from "../src/core/text.ts";

test.each([
  ["test", "`test`"],
  ["  a\r\n\tb  ", "`a b`"],
  ["a`b``c", "`a'b''c`"],
  ["", "` `"],
  ["x".repeat(100), `\`${"x".repeat(100)}\``],
  ["x".repeat(101), `\`${"x".repeat(99)}…\``],
])("%j is shown as %s", (text, span) => {
  expect(codeSpan(text)).toBe(span);
});
