import { stripTypeScriptTypes } from "node:module";
import { assert, constantFrom, property, shuffledSubarray, tuple } from "fast-check";
import { describe, expect, test } from "vite-plus/test";
import { parseModuleReferences } from "../src/core/dependency-map.ts";

// `package-files.test.ts` checks examples. These tests check rules on random modules instead. Each
// part of a module says what it passes on to other files, so the expected answer does not come from
// the code under test. When one fails, fast-check prints the smallest module that breaks the rule:
// add it to the examples.
const RUNS = { numRuns: 2000 };

const read = (source: string) => {
  const references = parseModuleReferences(source, false);
  return {
    isExported: references.some(({ isExported }) => isExported),
    isTypeExported: references.some(({ isTypeExported }) => isTypeExported),
  };
};

type Name = "A" | "B";

// Which of the two names stand for a value. The other one is only a type.
const imports = constantFrom<{ code: string; values: Name[] }>(
  { code: 'import type { A, B } from "x";', values: [] },
  { code: 'import { type A, type B } from "x";', values: [] },
  { code: 'import { type A, B } from "x";', values: ["B"] },
  { code: 'import { A, type B } from "x";', values: ["A"] },
  { code: 'import { A, B } from "x";', values: ["A", "B"] },
  { code: 'import { a as A, type b as B } from "x";', values: ["A"] },
  { code: 'import type A from "x";\nimport { B } from "x";', values: ["B"] },
  { code: 'import A, { type B } from "x";', values: ["A"] },
  { code: 'import type * as A from "x";\nimport type { B } from "x";', values: [] },
  { code: 'import * as A from "x";\nimport { type B } from "x";', values: ["A"] },
);

// `isFound` is false for a type that is made from another one, which the map does not follow.
const types = constantFrom(
  { code: "A", isFound: true },
  { code: "A | null", isFound: true },
  { code: "null | B", isFound: true },
  { code: "A & { a: 1 }", isFound: true },
  { code: "{ a: A }", isFound: true },
  { code: "{ a: { b: B }; c?: A }", isFound: true },
  { code: "[A, B]", isFound: true },
  { code: "A.C", isFound: true },
  { code: "A<string>", isFound: true },
  { code: "A[]", isFound: false },
  { code: "(a: A) => B", isFound: false },
  { code: "Map<string, A>", isFound: false },
  { code: "A extends B ? A : null", isFound: false },
  { code: "typeof A", isFound: false },
);

// A name that is passed on as a value, "always" for a value that is not imported first, or nothing.
type Statement = { code: string; value?: Name | "always"; hasType?: boolean };

// Each declares its own names, so any of them can stand in one module.
const statements = tuple(types, types, types, types).map(([a, b, c, d]): Statement[] => [
  { code: `export type T1 = ${a.code};`, hasType: a.isFound },
  { code: `type T2 = ${b.code};\nexport type { T2 };`, hasType: b.isFound },
  { code: `type T3 = ${c.code};\nexport { type T3 as T4 };`, hasType: c.isFound },
  { code: `export declare type T5 =\n  ${d.code};`, hasType: d.isFound },
  { code: "export type { A as T6 };", hasType: true },
  { code: "export { type B as T7 };", hasType: true },
  { code: 'export type { C as T8 } from "x";', hasType: true },
  { code: 'export { type D as T9 } from "x";', hasType: true },
  { code: 'export type * as T10 from "x";', hasType: true },
  { code: `type T11 = ${a.code};\nexport type { T11 };\nfunction v0(a: T11 = B) {}` },
  { code: `export interface T12 { a: ${d.code} }` },
  { code: `export const v1 = (a: ${a.code}): ${b.code} | null => null;` },
  { code: `export function v2(a: ${b.code}): ${c.code} { return a; }` },
  { code: `export const v3: ${d.code} = null;` },
  { code: "export const v4 = 1 as A;" },
  { code: "export const v5 = 1 satisfies B;" },
  { code: "const v6 = A;" },
  { code: "export const v7 = A;", value: "A" },
  { code: "export const v8 = B;", value: "B" },
  { code: "const v9 = { a: B };\nexport { v9 };", value: "B" },
  { code: "let v10;\nv10 = A;\nexport { v10 };", value: "A" },
  { code: "export default [B];", value: "B" },
  { code: "export const v13 = A<string>;", value: "A" },
  { code: "export const v14 = { a: B.c<{ a: T }, null>, b: 1 };", value: "B" },
  { code: "export const v15 = A<string>(1);" },
  { code: "export const v16 = A < 1;" },
  { code: "export { A as v11 };", value: "A" },
  { code: 'export { E } from "x";', value: "always" },
  { code: 'export { type F, G } from "x";', value: "always" },
  { code: 'export * as v12 from "x";', value: "always" },
]);

const modules = tuple(imports, statements).chain(([first, all]) =>
  shuffledSubarray(all, { minLength: 1, maxLength: 4 }).map((some) => ({
    source: [first.code, ...some.map(({ code }) => code)].join("\n"),
    isExported: some.some(
      ({ value }) => value === "always" || (value !== undefined && first.values.includes(value)),
    ),
    hasType: some.some(({ hasType }) => hasType),
  })),
);

describe("what a module exports again", () => {
  test("is a value only when a value is exported", async () => {
    const seen = { values: 0, others: 0 };
    await assert(
      property(modules, ({ source, isExported }) => {
        seen[isExported ? "values" : "others"]++;
        expect(read(source).isExported, source).toBe(isExported);
      }),
      RUNS,
    );
    // Both answers occur often, so one fixed answer cannot pass.
    expect(Math.min(seen.values, seen.others)).toBeGreaterThan(RUNS.numRuns / 10);
  });

  test("has a type when one is exported", async () => {
    await assert(
      property(modules, ({ source, hasType }) => {
        if (hasType) expect(read(source).isTypeExported, source).toBe(true);
      }),
      RUNS,
    );
  });

  test("is the same value after Node.js removes the types, and no type is left", async () => {
    await assert(
      property(modules, ({ source, isExported }) => {
        expect(read(stripTypeScriptTypes(source)), source).toEqual({
          isExported,
          isTypeExported: false,
        });
      }),
      RUNS,
    );
  });
});
