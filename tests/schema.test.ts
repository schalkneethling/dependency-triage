import { describe, expect, test } from "vite-plus/test";
import { fields, fits, matches, type Schema } from "../src/core/schema.ts";

const person = fields({
  name: { type: "string" },
  size: { type: "string", enum: ["small", "large"] },
  age: { type: "integer" },
  isHere: { type: "boolean" },
  pets: { type: "array", items: { type: "string" } },
  boss: { anyOf: [fields({ name: { type: "string" } }), { type: "null" }] },
});
const ada = { name: "Ada", size: "small", age: 36, isHere: true, pets: ["cat"], boss: null };

describe("a schema", () => {
  test("accepts a value that fits", () => {
    expect(fits(person, ada)).toBe(true);
    expect(fits(person, { ...ada, pets: [], boss: { name: "Charles" } })).toBe(true);
  });

  test("is what a provider needs for structured output: every field required, and no other", () => {
    expect(person.required).toEqual(["name", "size", "age", "isHere", "pets", "boss"]);
    expect(person.additionalProperties).toBe(false);
  });

  const { name: _name, ...nameless } = ada;
  test.each<[string, unknown]>([
    ["no object", "Ada"],
    ["null", null],
    ["nothing", undefined],
    ["a list", [ada]],
    ["a missing field", nameless],
    ["a field that is not known", { ...ada, more: 1 }],
    ["a field that every object inherits", { ...nameless, toString: "Ada" }],
    ["a number for a text", { ...ada, name: 1 }],
    ["a text that is not an option", { ...ada, size: "medium" }],
    ["a fraction", { ...ada, age: 1.5 }],
    ["a number that is too large to be exact", { ...ada, age: 2 ** 53 }],
    ["a number as a text", { ...ada, age: "36" }],
    ["a text for a boolean", { ...ada, isHere: "true" }],
    ["a text for a list", { ...ada, pets: "cat" }],
    ["one wrong item", { ...ada, pets: ["cat", null] }],
    ["none of two options", { ...ada, boss: { name: null } }],
    ["undefined for null", { ...ada, boss: undefined }],
  ])("rejects %s", (_case, value) => {
    expect(fits(person, value)).toBe(false);
  });

  test("does not take an inherited field for a real one", () => {
    const schema: Schema = fields({ constructor: { type: "string" } });
    expect(matches(schema, {})).toBe(false);
    expect(matches(schema, { constructor: "x" })).toBe(true);
  });
});
