// The part of JSON Schema that the Action uses. One schema tells a model which form its answer must
// have, and checks the answer. Both providers and models can break that form.

interface Text {
  type: "string";
  description?: string;
  enum?: readonly string[];
}
interface Simple {
  type: "integer" | "boolean" | "null";
  description?: string;
}
interface List {
  type: "array";
  description?: string;
  items: Schema;
}
interface Fields {
  type: "object";
  properties: Record<string, Schema>;
  required: string[];
  additionalProperties: false;
}
export type Schema = Text | Simple | List | Fields | { anyOf: readonly Schema[] };

/** The type of the values that fit a schema. */
export type Fitting<S> = S extends { enum: readonly (infer Option)[] }
  ? Option
  : S extends { type: "string" }
    ? string
    : S extends { type: "integer" }
      ? number
      : S extends { type: "boolean" }
        ? boolean
        : S extends { type: "null" }
          ? null
          : S extends { type: "array"; items: infer Item }
            ? Fitting<Item>[]
            : S extends { properties: infer Properties }
              ? { [Name in keyof Properties]: Fitting<Properties[Name]> }
              : S extends { anyOf: readonly (infer Option)[] }
                ? Fitting<Option>
                : never;

/** An object with exactly these fields. Structured output needs all of them to be required. */
export const fields = <const P extends Record<string, Schema>>(properties: P) => ({
  type: "object" as const,
  properties,
  required: Object.keys(properties),
  additionalProperties: false as const,
});

export function fits<const S extends Schema>(schema: S, value: unknown): value is Fitting<S> {
  return matches(schema, value);
}

/** The same check for a schema that is not known while the code is compiled. */
export function matches(schema: Schema, value: unknown): boolean {
  if ("anyOf" in schema) {
    return schema.anyOf.some((option) => matches(option, value));
  }
  switch (schema.type) {
    case "string":
      return typeof value === "string" && (schema.enum?.includes(value) ?? true);
    case "integer":
      return Number.isSafeInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
    case "array":
      return Array.isArray(value) && value.every((item) => matches(schema.items, item));
    case "object":
      return (
        typeof value === "object" &&
        value !== null &&
        !Array.isArray(value) &&
        Object.keys(value).every((name) => Object.hasOwn(schema.properties, name)) &&
        Object.entries(schema.properties).every(
          ([name, field]) =>
            Object.hasOwn(value, name) && matches(field, (value as Record<string, unknown>)[name]),
        )
      );
  }
}
