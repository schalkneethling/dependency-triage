import type { Level } from "./semver.ts";

/** How much attention an update gets: A the most, C only its release notes. */
export type Tier = "A" | "B" | "C";

/** The rules of the `dependency-review` plugin. A type that is not known gets tier A. */
export function tier(update: { type: string; level: Level | "removed"; security: boolean }): Tier {
  if (update.level === "major" || update.security) {
    return "A";
  }
  if (update.type === "indirect") {
    return "C";
  }
  return update.type === "direct:development" ? "B" : "A";
}
