import { expect, test } from "vite-plus/test";
import { defaultConfig, loadConfig, parseConfig } from "../src/config.ts";

test("every key is optional", () => {
  expect(parseConfig("{}")).toEqual({ config: defaultConfig, errors: [], warnings: [] });
});

test("valid keys replace the defaults", () => {
  const numbers = Object.keys(defaultConfig).filter((key) => key !== "requiredChecks");
  const valid = {
    requiredChecks: ["build", "e2e"],
    ...Object.fromEntries(numbers.map((key, index) => [key, index])),
  };
  const { config, errors } = parseConfig(JSON.stringify(valid));
  expect(errors).toEqual([]);
  expect(config).toEqual(valid);
});

test.each([
  ['{"maxModelReviews":"five"}', "maxModelReviews"],
  ['{"maxModelReviews":-1}', "maxModelReviews"],
  ['{"maxModelReviews":1.5}', "maxModelReviews"],
  ['{"maxItems":-1}', "maxItems"],
  ['{"requiredChecks":"build"}', "requiredChecks"],
  ['{"requiredChecks":["build",3]}', "requiredChecks"],
  ['{"requiredChecks":[""]}', "requiredChecks"],
  ["[]", "object"],
  ["null", "object"],
  ["{", "JSON"],
])("%s uses the default and names the problem", (text, named) => {
  const { config, errors } = parseConfig(text);
  expect(config).toEqual(defaultConfig);
  expect(errors).toHaveLength(1);
  expect(errors[0]).toContain(named);
});

test("an invalid key does not discard the valid ones", () => {
  const { config, errors } = parseConfig('{"requiredChecks":["e2e"],"maxModelReviews":"five"}');
  expect(errors).toHaveLength(1);
  expect(config).toEqual({ ...defaultConfig, requiredChecks: ["e2e"] });
});

test("an unknown key is a warning, not an error", () => {
  const { errors, warnings } = parseConfig('{"requiredCheck":["e2e"]}');
  expect(errors).toEqual([]);
  expect(warnings).toEqual([expect.stringContaining("requiredCheck")]);
});

test("a missing file is a warning, because it also means that no check is required", () => {
  const { config, errors, warnings } = loadConfig("/does/not/exist.json");
  expect(config).toEqual(defaultConfig);
  expect(errors).toEqual([]);
  expect(warnings).toEqual([expect.stringContaining("does not exist")]);
});

test("a file that exists but cannot be read is an error", () => {
  expect(() => loadConfig(import.meta.dirname)).toThrow();
});
