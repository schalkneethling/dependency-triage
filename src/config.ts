import { readFileSync } from "node:fs";

export const defaultConfig = {
  /** Checks that must have reported before a review runs. */
  requiredChecks: [] as string[],
  /** How many reviews of one pull request may use a model. */
  maxModelReviews: 5,
  /** How many release-note items one review sends to the triage provider. */
  maxItems: 300,
  /** How many packages one review compares with the code of the project. */
  maxPackages: 6,
  /** How many release notes of one package it compares. */
  maxCandidates: 40,
  /** How many of the packages can use the stronger model. */
  maxEscalations: 2,
  /** How many requests one conversation about a package can take. */
  maxTurns: 10,
  /** The tokens of all requests to the text models in one review. */
  maxInputTokens: 400_000,
  maxOutputTokens: 30_000,
};

const wholeNumber = {
  valid: (value: unknown) => Number.isInteger(value) && (value as number) >= 0,
  expected: "a whole number, 0 or higher",
};

const rules = {
  requiredChecks: {
    valid: (value: unknown) =>
      Array.isArray(value) && value.every((name) => typeof name === "string" && name !== ""),
    expected: "a list of check names",
  },
  maxModelReviews: wholeNumber,
  maxItems: wholeNumber,
  maxPackages: wholeNumber,
  maxCandidates: wholeNumber,
  maxEscalations: wholeNumber,
  maxTurns: wholeNumber,
  maxInputTokens: wholeNumber,
  maxOutputTokens: wholeNumber,
};

/** An invalid key falls back to its default and is reported; the valid keys still apply. */
export function parseConfig(text: string) {
  const config = { ...defaultConfig };
  const errors: string[] = [];
  const warnings: string[] = [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    errors.push("the file is not valid JSON; the defaults were used");
    return { config, errors, warnings };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    errors.push("the file must hold a JSON object; the defaults were used");
    return { config, errors, warnings };
  }

  for (const [key, value] of Object.entries(parsed)) {
    if (!Object.hasOwn(rules, key)) {
      warnings.push(`unknown key ${JSON.stringify(key)}`);
      continue;
    }
    const { valid, expected } = rules[key as keyof typeof rules];
    if (valid(value)) {
      Object.assign(config, { [key]: value });
    } else {
      errors.push(`${key} must be ${expected}; the default was used`);
    }
  }
  return { config, errors, warnings };
}

/** The file is optional. It is read from the checkout, which is the default branch. */
export function loadConfig(path: string) {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      const result = parseConfig("{}");
      result.warnings.push("the file does not exist; the defaults were used");
      return result;
    }
    throw error;
  }
  return parseConfig(text);
}
