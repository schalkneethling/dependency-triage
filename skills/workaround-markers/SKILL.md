---
name: workaround-markers
description: Use when writing, changing, or removing code that works around a bug or limitation in a dependency, browser, or runtime. Defines the one-line WORKAROUND marker comment that the dependency-triage Action reads.
---

# Workaround markers

When code exists only because a dependency, browser, or runtime misbehaves, add one comment line next to it. When an update meets the condition in the marker, the dependency-triage Action lists the code as a workaround that can be removed.

```js
// WORKAROUND(package-name): what it compensates for | upstream: https://github.com/owner/repo/issues/123 | remove-when: >=2.0.0
```

- **`package-name`:** the name exactly as `package.json` has it. For an action, use `owner/repo` as in `uses:`. For a browser or runtime, use its name, such as `safari` or `node`. The Action reports only packages that an update changes, so search for those markers yourself.
- **What it compensates for:** one short sentence that names the problem, not the code.
- **`upstream`:** the address of the issue or pull request. Optional, but add it when you know it.
- **`remove-when`:** the version range that has the fix, such as `>=2.0.0`. Optional, but without a range the Action cannot tell that the workaround is removable. Never guess a version: leave the field out when no release has the fix yet.

Follow these rules:

- Keep the marker on one line, and separate the fields with a pipe that has one space on each side.
- Use the comment syntax of the file: `//`, `#`, `/* */`, or `<!-- -->`.
- Put the marker in the file that holds the workaround. The Action reads JavaScript, TypeScript, Vue, Svelte, Astro, HTML, stylesheet, shell, YAML, TOML, Python, and Ruby files, Dockerfiles, and `.npmrc`. When the workaround is in another file, such as JSON, put the marker in the nearest file that can hold it, and name the other file in the description.
- When you remove the workaround, remove its marker in the same change.
- Do not add a marker to ordinary code that uses a dependency.
