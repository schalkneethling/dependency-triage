import { appendFileSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
// src/config.ts
const defaultConfig = {
	/** Checks that must have reported before a review runs. */
	requiredChecks: [],
	/** How many reviews of one pull request may use a model. */
	maxModelReviews: 5
};
const rules = {
	requiredChecks: {
		valid: (value) => Array.isArray(value) && value.every((name) => typeof name === "string" && name !== ""),
		expected: "a list of check names"
	},
	maxModelReviews: {
		valid: (value) => Number.isInteger(value) && value >= 0,
		expected: "a whole number, 0 or higher"
	}
};
/** An invalid key falls back to its default and is reported; the valid keys still apply. */
function parseConfig(text) {
	const config = { ...defaultConfig };
	const errors = [];
	const warnings = [];
	let parsed;
	try {
		parsed = JSON.parse(text);
	} catch {
		errors.push("the file is not valid JSON; the defaults were used");
		return {
			config,
			errors,
			warnings
		};
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		errors.push("the file must hold a JSON object; the defaults were used");
		return {
			config,
			errors,
			warnings
		};
	}
	for (const [key, value] of Object.entries(parsed)) {
		if (!Object.hasOwn(rules, key)) {
			warnings.push(`unknown key ${JSON.stringify(key)}`);
			continue;
		}
		const { valid, expected } = rules[key];
		if (valid(value)) Object.assign(config, { [key]: value });
		else errors.push(`${key} must be ${expected}; the default was used`);
	}
	return {
		config,
		errors,
		warnings
	};
}
/** The file is optional. It is read from the checkout, which is the default branch. */
function loadConfig(path) {
	let text;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		if (error.code === "ENOENT") {
			const result = parseConfig("{}");
			result.warnings.push("the file does not exist; the defaults were used");
			return result;
		}
		throw error;
	}
	return parseConfig(text);
}
// src/core/text.ts
/**
* Shows untrusted text, such as a check name, on one line inside a Markdown code span, where
* Markdown, HTML, and mentions have no effect.
*/
function codeSpan(text) {
	const oneLine = text.replaceAll("`", "'").replace(/[\s\u0085]+/g, " ").trim();
	return `\`${oneLine.length > 100 ? `${oneLine.slice(0, 99)}…` : oneLine || " "}\``;
}
// src/core/checks.ts
const conclusionBuckets = /* @__PURE__ */ new Map([
	["success", "pass"],
	["skipped", "skipping"],
	["neutral", "skipping"],
	["failure", "fail"],
	["timed_out", "fail"],
	["action_required", "fail"],
	["cancelled", "cancel"]
]);
const stateBuckets = /* @__PURE__ */ new Map([
	["success", "pass"],
	["failure", "fail"],
	["error", "fail"],
	["pending", "pending"]
]);
function checkRunBucket(run) {
	return run.status === "completed" && conclusionBuckets.get(run.conclusion) || "pending";
}
function statusBucket(status) {
	return stateBuckets.get(status.state) ?? "pending";
}
/**
* Leaves out the checks of a cancelled workflow run when the same workflow ran again for the same
* event on the same commit. That happens when Dependabot opens a pull request and labels it: both
* events start each workflow, and `cancel-in-progress` cancels the first run. A cancelled check
* whose workflow did not run again stays, because nothing replaced it. So does one whose newer run
* has no check in the list yet, because nothing is known about that run.
*/
function dropSuperseded(checkRuns, workflowRuns) {
	const suites = new Set(checkRuns.map((run) => run.check_suite?.id));
	const superseded = new Set(workflowRuns.filter((run) => workflowRuns.some((other) => other.workflow_id === run.workflow_id && other.event === run.event && other.id > run.id && suites.has(other.check_suite_id))).map((run) => run.check_suite_id));
	return checkRuns.filter((run) => run.conclusion !== "cancelled" || !superseded.has(run.check_suite?.id ?? 0));
}
function toChecks(checkRuns, statuses) {
	return [...checkRuns.map((run) => ({
		name: run.name,
		bucket: checkRunBucket(run)
	})), ...statuses.map((status) => ({
		name: status.context,
		bucket: statusBucket(status)
	}))];
}
/** Adds each required name that no check has reported yet, as a pending check. */
function addMissingRequired(checks, requiredChecks) {
	const reported = new Set(checks.map((check) => check.name));
	const missing = requiredChecks.filter((name) => !reported.has(name));
	return [...checks, ...missing.map((name) => ({
		name,
		bucket: "pending"
	}))];
}
/** `null` stands for a check list that could not be read. */
function readiness(checks) {
	if (checks === null) return {
		value: "unknown",
		reason: "checks could not be read"
	};
	if (checks.length === 0) return {
		value: "unknown",
		reason: "no checks have reported"
	};
	const count = (bucket) => checks.filter((check) => check.bucket === bucket).length;
	if (count("fail") + count("cancel") > 0) return {
		value: "not ready",
		reason: countList([
			[count("fail"), "failed"],
			[count("cancel"), "cancelled"],
			[count("pending"), "still running"]
		])
	};
	const pending = checks.filter((check) => check.bucket === "pending");
	if (pending.length > 0) return {
		value: "unknown",
		reason: `waiting for ${nameList(pending)}`
	};
	const passed = count("pass");
	const skipped = count("skipping");
	return {
		value: "ready",
		reason: passed > 0 && skipped > 0 ? `${checksText(passed)} passed, ${skipped} skipped` : countList([[passed, "passed"], [skipped, "skipped"]])
	};
}
function readinessLine({ value, reason }) {
	return `Merge readiness: ${value} — ${reason}`;
}
/**
* Identifies the state of every check, so a review can tell whether anything changed since the
* last one. It does not depend on the order in which the API lists the checks.
*/
function checksDigest(checks) {
	const states = checks?.map((check) => JSON.stringify([check.name, check.bucket])).toSorted();
	return createHash("sha256").update(JSON.stringify(states ?? null)).digest("hex").slice(0, 16);
}
const checksText = (count) => `${count} ${count === 1 ? "check" : "checks"}`;
/** "7 checks failed" for one kind, or "1 failed, 1 still running" for several. */
function countList(counts) {
	const present = counts.filter(([count]) => count > 0);
	return present.length === 1 ? `${checksText(present[0][0])} ${present[0][1]}` : present.map(([count, word]) => `${count} ${word}`).join(", ");
}
/** Names the first three checks, and counts the rest. */
function nameList(checks) {
	const names = checks.slice(0, 3).map((check) => codeSpan(check.name));
	const rest = checks.length - names.length;
	return rest > 0 ? `${names.join(", ")}, and ${rest} more` : names.join(", ");
}
// src/core/diff.ts
const HUNK = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@ ?(.*)$/;
/**
* Reads a unified diff as Git writes it. A binary file has no hunks, and a file that is only moved
* or gets another mode is left out.
*/
function parseDiff(diff) {
	const files = [];
	let oldPath = "";
	let hunk;
	let oldLines = 0;
	let newLines = 0;
	for (const line of diff.split("\n")) if (hunk && (oldLines > 0 || newLines > 0)) {
		if (!line.startsWith("\\")) {
			hunk.lines.push(line);
			oldLines -= line.startsWith("+") ? 0 : 1;
			newLines -= line.startsWith("-") ? 0 : 1;
		}
	} else if (line.startsWith("--- ")) oldPath = filePath(line.slice(4));
	else if (line.startsWith("+++ ")) files.push({
		path: filePath(line.slice(4)) || oldPath,
		hunks: []
	});
	else if (line.startsWith("Binary files ")) files.push({
		path: binaryPath(line),
		hunks: []
	});
	else {
		const match = HUNK.exec(line);
		if (match) {
			oldLines = Number(match[1] ?? 1);
			newLines = Number(match[2] ?? 1);
			hunk = {
				heading: match[3] ?? "",
				lines: []
			};
			files.at(-1)?.hunks.push(hunk);
		}
	}
	return files;
}
/**
* Reads the path from `Binary files a/x and b/x differ`. A path can hold ` and b/` itself, so the
* right place to split is where both sides are the same path, or where one side is missing.
*/
function binaryPath(line) {
	const sides = line.slice(13, -7);
	const splits = [...sides.matchAll(/ and (?="?b\/|\/dev\/null$)/g)].map(({ index }) => ({
		from: filePath(sides.slice(0, index)),
		to: filePath(sides.slice(index + 5))
	}));
	const split = splits.find(({ from, to }) => !from || !to || from === to) ?? splits[0];
	return split?.to || split?.from || "";
}
/**
* Reads the path from a file header, without its `a/` or `b/`. Git puts a tab after a path that has
* a space, and writes a path with special characters in quotes, with escapes as in C. The result is
* empty for `/dev/null`, the missing side of a new or deleted file.
*/
function filePath(header) {
	const name = header.replace(/\t$/, "");
	if (name === "/dev/null") return "";
	return (name.startsWith("\"") ? unquote(name.slice(1, -1)) : name).slice(2);
}
const ESCAPES = {
	a: "\x07",
	b: "\b",
	f: "\f",
	n: "\n",
	r: "\r",
	t: "	",
	v: "\v"
};
/** An octal escape stands for one byte of UTF-8, so the bytes are decoded together. */
function unquote(quoted) {
	const bytes = [...quoted.matchAll(/\\([0-7]{3})|\\(.)|[^\\]+/g)].map(([text, octal, letter]) => octal ? Buffer.from([Number.parseInt(octal, 8)]) : Buffer.from(letter ? ESCAPES[letter] ?? letter : text));
	return Buffer.concat(bytes).toString("utf8");
}
// src/core/semver.ts
const VERSION = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(-[\w.-]+)?(?:\+[\w.-]+)?$/;
/**
* Names the first part that differs between two versions. A part that only one of them has counts
* as different, so `4` to `4.1` is `minor`. Equal or unreadable versions give `unknown`.
*/
function semverLevel(from, to) {
	const old = VERSION.exec(from);
	const next = VERSION.exec(to);
	if (!old || !next) return "unknown";
	return [
		"major",
		"minor",
		"patch",
		"prerelease"
	].find((_part, index) => old[index + 1] !== next[index + 1]) ?? "unknown";
}
// src/core/lockfile.ts
const PACKAGE_KEY = /^([-+]) {2}'?\/?((?:@[^@'\s/]+\/)?[^@'\s/]+)@([^('\s]+)(?:\(.*\))?'?:$/;
const isLockfile = ({ path }) => /(^|\/)pnpm-lock\.yaml$/.test(path);
/**
* Reads every pnpm lockfile in a diff. The versions are copied from the `-` and `+` lines, and a
* package that several lockfiles change has one entry.
*/
function lockfileChanges(files) {
	return [...Map.groupBy(files.filter(isLockfile).flatMap(changesInFile), ({ name }) => name)].map(([name, changes]) => ({
		name,
		removed: [...new Set(changes.flatMap(({ removed }) => removed))],
		added: [...new Set(changes.flatMap(({ added }) => added))]
	})).toSorted(byName);
}
function changesInFile({ hunks }) {
	const packages = /* @__PURE__ */ new Map();
	for (const { heading, lines } of hunks) {
		let section = heading;
		for (const line of lines) {
			section = /^[-+ ]([a-zA-Z]+:)/.exec(line)?.[1] ?? section;
			const [, sign, name, version] = PACKAGE_KEY.exec(line) ?? [];
			if (section === "packages:" && name && version) {
				const change = packages.get(name) ?? {
					removed: /* @__PURE__ */ new Set(),
					added: /* @__PURE__ */ new Set()
				};
				packages.set(name, change);
				change[sign === "-" ? "removed" : "added"].add(version);
			}
		}
	}
	return [...packages].map(([name, { removed, added }]) => ({
		name,
		removed: [...removed.difference(added)],
		added: [...added.difference(removed)]
	})).filter(hasVersions);
}
/**
* Lists the new versions of a package that the projects depend on directly. Each project has an
* entry with the package's name, and one level deeper its `specifier` and `version`, which can end
* in peer dependencies: `version: 1.2.3(peer@2.0.0)`.
*/
function projectVersions(files, name) {
	const added = /* @__PURE__ */ new Set();
	for (const { lines } of files.filter(isLockfile).flatMap(({ hunks }) => hunks)) {
		let entryIndent;
		let removed = "";
		for (const line of lines) {
			const [, sign, { length: indent } = "", key, value = ""] = /^([-+ ])( *)'?([^'\s:]+)'?:(?: (.*))?$/.exec(line) ?? [];
			if (key === name && !value) {
				entryIndent = indent;
				removed = "";
			} else if (key && entryIndent !== void 0 && indent <= entryIndent) entryIndent = void 0;
			else if (key === "version" && entryIndent !== void 0 && indent === entryIndent + 2) {
				const version = /^\d[^\s(]*/.exec(value)?.[0] ?? "";
				if (sign === "-") removed = version;
				else if (sign === "+" && version && version !== removed) added.add(version);
			}
		}
	}
	return added;
}
/** Leaves out the versions of the updates that the pull request names. */
function lockfileOnlyChanges(changes, updates) {
	return changes.map(({ name, removed, added }) => {
		const named = updates.filter((update) => update.name === name);
		return {
			name,
			removed: removed.filter((version) => !named.some(({ from }) => from === version)),
			added: added.filter((version) => !named.some(({ to }) => to === version))
		};
	}).filter(hasVersions);
}
/**
* Puts packages with the same change and the same scope, or the same first word, on one line, such
* as `@rolldown/binding-*`. A major bump always gets its own line.
*/
function groupFamilies(changes) {
	return [...Map.groupBy(changes, ({ name, removed, added }) => {
		const major = removed.length > 0 && added.some((to) => semverLevel(removed[0], to) === "major");
		const family = /^@[^/]+\/|^[^-]+-/.exec(name)?.[0];
		return JSON.stringify(major || !family ? [name] : [
			family,
			removed,
			added
		]);
	}).values()].map((group) => ({
		label: group.length > 1 ? `${commonPrefix(group.map(({ name }) => name))}*` : group[0].name,
		count: group.length,
		removed: group[0].removed,
		added: group[0].added
	}));
}
/** The start that all names share, up to the last `/` or `-` in it. */
function commonPrefix(names) {
	const [first = "", ...others] = names;
	let length = 0;
	while (length < first.length && others.every((name) => name[length] === first[length])) length++;
	return /^.*[/-]/.exec(first.slice(0, length))?.[0] ?? "";
}
const hasVersions = ({ removed, added }) => removed.length + added.length > 0;
/** Compares character codes, so the order does not depend on the runner's locale. */
const byName = (a, b) => a.name < b.name ? -1 : Number(a.name > b.name);
// src/core/tiers.ts
/** The rules of the `dependency-review` plugin. A type that is not known gets tier A. */
function tier(update) {
	if (update.level === "major" || update.security) return "A";
	if (update.type === "indirect") return "C";
	return update.type === "direct:development" ? "B" : "A";
}
// src/core/updates.ts
/**
* Lists the updates in Dependabot's commit message. When the message and the diff disagree about a
* new version, the diff decides, and a note says so.
*/
function parseUpdates({ message, body, files }) {
	const entries = parseBlock(message);
	if (entries.length === 0) return {
		updates: [],
		notes: ["The commit message has no list of updated dependencies."]
	};
	const notes = /* @__PURE__ */ new Set();
	const updates = [...Map.groupBy(entries, ({ name }) => name)].flatMap(([name, listed]) => {
		const security = hasSecuritySentence(body, name, entries.length === 1);
		if (listed.every(({ version }) => !version) && isRemoved(message, name)) {
			const { type } = listed[0];
			const locked = lockfileChanges(files).find((change) => change.name === name)?.removed ?? [];
			const from = locked.length === 1 ? locked[0] : "";
			const level = "removed";
			return [{
				name,
				from,
				to: "",
				level,
				type,
				security,
				tier: tier({
					type,
					level,
					security
				})
			}];
		}
		const pairs = matchVersions(listed, describedVersions(message, name, entries.length === 1));
		const targets = new Set(pairs.map(({ entry, told }) => told?.to || entry.version));
		return pairs.map(({ entry, told }) => {
			const added = versionsAddedByDiff(files, name, {
				from: told?.from ?? "",
				to: told?.to || entry.version
			});
			const { to, note } = told?.isRange ? { to: told.to } : decideNewVersion(entry, told?.to, added, targets.size === 1);
			if (note) notes.add(note);
			const from = told?.from ?? "";
			const { type } = entry;
			const compared = told?.isRange ? semverLevel(lastVersion(from), lastVersion(to)) : semverLevel(from, to);
			const level = compared === "unknown" ? statedLevel(entry.updateType) : compared;
			return {
				name,
				from,
				to,
				level,
				type,
				security,
				tier: tier({
					type,
					level,
					security
				})
			};
		});
	});
	return {
		updates: [...new Map(updates.map((update) => [JSON.stringify(update), update])).values()],
		notes: [...notes]
	};
}
/** Reads the package ecosystem from Dependabot's branch name. */
function ecosystem(branch) {
	const name = /^dependabot([/_-])(npm_and_yarn|github_actions|[a-z]+)\1/.exec(branch)?.[2] ?? /^[^/]+\/([a-z_]+)\/./.exec(branch)?.[1] ?? "unknown";
	return {
		npm_and_yarn: "npm",
		github_actions: "github-actions"
	}[name] ?? name;
}
/** Reads the `updated-dependencies` block, a list of flat entries in YAML. */
function parseBlock(message) {
	const block = /^---\nupdated-dependencies:\n([\s\S]*?)\n\.\.\.$/m.exec(message)?.[1] ?? "";
	const entries = [];
	for (const line of block.split("\n")) {
		const [, dash, key, value] = /^(- | {2})([a-z-]+): (.*)$/.exec(line) ?? [];
		if (dash === "- ") entries.push({});
		const entry = entries.at(-1);
		if (entry && key && value) entry[key] = value.replace(/^(["'])(.*)\1$/, "$2");
	}
	return entries.map((entry) => ({
		name: entry["dependency-name"] ?? "",
		version: clean(entry["dependency-version"] ?? ""),
		type: entry["dependency-type"] ?? "",
		updateType: entry["update-type"] ?? ""
	}));
}
/**
* Reads the versions of one package from the sentences: `Updates` in a message with several
* updates, and otherwise `Bumps`, or the title of a change to a version range.
*/
function describedVersions(message, name, single) {
	const updates = [...message.matchAll(/^Updates `(\S+)` (?:from (\S+) )?to (\S+)$/gm)].filter((match) => match[1] === name).map((match) => ({
		from: clean(match[2] ?? ""),
		to: clean(match[3])
	}));
	if (updates.length > 0 || !single) return updates;
	const match = /^Bumps .*?(?: from (\S+))? to (\S+?)\.(?: .*)?$/m.exec(message);
	return match ? [{
		from: clean(match[1] ?? ""),
		to: clean(match[2])
	}] : requirement(message);
}
/** Reads the title `Update x requirement from <2 to <3 in /folder`. */
function requirement(message) {
	const title = message.slice(0, message.indexOf("\n"));
	const start = title.lastIndexOf(" requirement ");
	if (start === -1) return [];
	const [range = ""] = title.slice(start + 13).split(" in /");
	const [from, to] = range.startsWith("from ") ? range.slice(5).split(" to ") : ["", range.replace(/^to /, "")];
	return from !== void 0 && to ? [{
		from,
		to,
		isRange: true
	}] : [];
}
/** The upper end of a range: `3` in `>=1.0,<3`. */
const lastVersion = (range) => range.match(/\d[\w.+-]*/g)?.at(-1) ?? "";
const isRemoved = (message, name) => message.split("\n").includes(`Removes \`${name}\``);
/**
* Pairs the block's entries for one package with its sentences. A pull request for several folders
* repeats both, in different orders and numbers, so equal versions are paired first and the rest in
* order.
*/
function matchVersions(listed, told) {
	const left = [...new Map(told.map((versions) => [JSON.stringify(versions), versions])).values()];
	const pairs = [];
	const unmatched = [];
	const unique = new Map(listed.map((entry) => [JSON.stringify(entry), entry])).values();
	const isTold = ({ version }, { to }) => to === version || isShortHashOf(to, version);
	for (const entry of unique) {
		const same = left.filter((versions) => isTold(entry, versions));
		pairs.push(...same.map((versions) => ({
			entry,
			told: versions
		})));
		if (same.length === 0) unmatched.push(entry);
	}
	const rest = left.filter((versions) => !pairs.some((pair) => pair.told === versions));
	pairs.push(...unmatched.map((entry, index) => ({
		entry,
		told: rest[index]
	})));
	return pairs;
}
/** Leaves out the backticks around a commit hash and the `v` before a number. */
const clean = (version) => version.replaceAll("`", "").replace(/^v(?=\d)/, "");
function decideNewVersion({ name, version: listed }, told, added, onlyTarget) {
	const agree = !told || !listed || told === listed || isShortHashOf(told, listed);
	const stated = told || listed;
	const [inDiff, ...others] = [...added];
	const confirms = (version) => added.has(version) || [...added].some((part) => version.startsWith(`${part}.`));
	if (agree) {
		if (!inDiff || confirms(stated) || !onlyTarget) return { to: stated };
		return {
			to: others.length === 0 ? inDiff : stated,
			note: `The commit message lists ${codeSpan(name)} as ${codeSpan(stated)}, but the diff sets ${[...added].map(codeSpan).join(" and ")}.`
		};
	}
	if (added.has(listed) && !added.has(told)) return {
		to: listed,
		note: `The commit message describes ${codeSpan(name)} as ${codeSpan(told)}, but the diff sets ${codeSpan(listed)}.`
	};
	if (added.has(told)) return {
		to: told,
		note: `The commit message lists ${codeSpan(name)} as ${codeSpan(listed)}, but the diff sets ${codeSpan(told)}.`
	};
	if (inDiff && others.length === 0 && onlyTarget && !confirms(told) && !confirms(listed)) return {
		to: inDiff,
		note: `The commit message gives ${codeSpan(name)} as ${codeSpan(listed)} and ${codeSpan(told)}, but the diff sets ${codeSpan(inDiff)}.`
	};
	return {
		to: told,
		note: `The commit message gives two new versions of ${codeSpan(name)}, ${codeSpan(listed)} and ${codeSpan(told)}. The second one is shown, and the diff does not confirm it.`
	};
}
const isShortHashOf = (short, hash) => /^[0-9a-f]{40,}$/i.test(hash) && short.length >= 7 && hash.startsWith(short);
/**
* The lockfile holds the version that is installed, so it goes before the manifests. The projects'
* own entries in it say most, because another copy of the package can be there for some other
* dependency. An indirect dependency has no such entry. For it, a version with another major number
* than the message gives is taken for another copy, unless the only version that the lockfile
* removes is the old one.
*/
function versionsAddedByDiff(files, name, { from, to }) {
	const direct = projectVersions(files, name);
	if (direct.size > 0) return direct;
	const { removed: replaced = [], added: installed = [] } = lockfileChanges(files).find((change) => change.name === name) ?? {};
	const replacesOld = replaced.length === 1 && replaced[0] === from;
	const locked = installed.filter((version) => replacesOld || semverLevel(to, version) !== "major");
	if (locked.length > 0) return new Set(locked);
	const removed = /* @__PURE__ */ new Set();
	const added = /* @__PURE__ */ new Set();
	for (const { path, hunks } of files) {
		const read = /(^|\/)package\.json$/.test(path) ? manifestVersion : /\.ya?ml$/.test(path) ? actionVersion : void 0;
		for (const line of read ? hunks.flatMap(({ lines }) => lines) : []) {
			const version = /^[-+]/.test(line) && read?.(line.slice(1), name);
			if (version) (line.startsWith("-") ? removed : added).add(version);
		}
	}
	return added.difference(removed);
}
/** Reads `"name": "^1.2.3"`. A range that is not based on one version is left out. */
function manifestVersion(line, name) {
	const [, key, version] = /^\s*"([^"]+)":\s*"[~^=]?v?(\d[^\s|"]*)",?$/.exec(line) ?? [];
	return key === name ? version : void 0;
}
/** Reads `uses: owner/repo/path@<ref> # v1.2.3`. A pinned commit has its version in the comment. */
function actionVersion(line, name) {
	const [, action, ref, comment] = /^\s*(?:- )?uses:\s*["']?([^\s"'@]+)@([^\s"'#]+)["']?(?:\s+#\s*(.*))?$/.exec(line) ?? [];
	if (!action || !ref || action !== name && !action.startsWith(`${name}/`)) return;
	const isHash = /^[0-9a-f]{40,}$/i.test(ref);
	return /^(?:tag=)?v?(\d\S*)/.exec(comment ?? "")?.[1] ?? (isHash ? void 0 : /^v?(\d\S*)$/.exec(ref)?.[1]);
}
/**
* Dependabot ends its own sentence with this flag. The rest of the body is release-note text, so
* only lines in the exact form count. A copy in that text could only raise the tier.
*/
function hasSecuritySentence(body, name, single) {
	return body.split("\n").some((line, index, lines) => {
		if (!/\*\*This update includes (?:a security fix|security fixes)\.\*\*$/.test(line.trimEnd())) return false;
		return line.startsWith(`Updates \`${name}\` `) || single && line.startsWith("Bumps ") || line.startsWith(" **") && lines[index - 1]?.trimEnd() === `Removes \`${name}\``;
	});
}
function statedLevel(updateType = "") {
	return /^version-update:semver-(major|minor|patch)$/.exec(updateType)?.[1] ?? "unknown";
}
// src/facts.ts
/** Reads the commit message and the diff, and lists what they change. */
async function gatherFacts(github, pull) {
	const [commits, diff] = await Promise.all([github.commits(pull.number), github.diff(pull.number)]);
	const message = commits.filter(({ author }) => author?.login === "dependabot[bot]" && author.type === "Bot").findLast(({ commit }) => commit.message.includes("\nupdated-dependencies:\n"))?.commit.message ?? "";
	const files = parseDiff(diff ?? "");
	const { updates, notes } = parseUpdates({
		message,
		body: pull.body ?? "",
		files
	});
	return {
		ecosystem: ecosystem(pull.head.ref),
		updates,
		lockfileOnly: groupFamilies(lockfileOnlyChanges(lockfileChanges(files), updates)),
		notes: [
			...notes,
			...diff === null ? ["The diff is too large for GitHub to send, so the versions come from the commit message."] : [],
			...unreadLockfiles(files)
		]
	};
}
function unreadLockfiles(files) {
	const other = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|bun\.lockb?)$/;
	const oldKey = /^[-+ ] {2}\/(?:@[^/\s]+\/)?[^/@\s]+\/\d/;
	return files.flatMap(({ path, hunks }) => {
		const notListed = `The changes in ${codeSpan(path)} are not listed:`;
		if (other.test(path)) return [`${notListed} only pnpm lockfiles are read.`];
		return /(^|\/)pnpm-lock\.yaml$/.test(path) && hunks.some(({ lines }) => lines.some((line) => oldKey.test(line))) ? [`${notListed} its lockfile version is older than 6.`] : [];
	});
}
const LARGE_GROUP = 5;
/** The Markdown sections of the report. A section without content is left out. */
function updateSections({ ecosystem, updates, lockfileOnly, notes }) {
	const isRoutine = ({ level, tier }) => updates.length >= LARGE_GROUP && level === "patch" && tier !== "A";
	const routine = updates.filter(isRoutine);
	const listed = updates.filter((update) => !isRoutine(update));
	const table = [
		"| Package | From | To | Level | Type | Tier |",
		"| --- | --- | --- | --- | --- | --- |",
		...listed.map(({ name, from, to, level, type, tier, security }) => {
			const newVersion = level === "removed" ? "none" : tableCell(to || "unknown");
			const cells = [
				tableCell(name),
				tableCell(from || "unknown"),
				newVersion
			];
			const kind = security ? `${level}, security fix` : level;
			return `| ${[
				...cells,
				kind,
				types[type] ?? "unknown",
				tier
			].join(" | ")} |`;
		})
	].join("\n");
	const routineLine = `Routine patch bumps (${routine.length}): ${routine.map(({ name, from, to }) => `${codeSpan(name)} ${versions([from], [to])}`).join(", ")}`;
	const lockfileList = lockfileOnly.map(({ label, count, removed, added }) => {
		const packages = count > 1 ? ` (${count} packages)` : "";
		return `- ${codeSpan(label)}${packages}: ${versions(removed, added)}`;
	});
	return [
		...updates.length > 0 ? [`### Updates (${ecosystem})`] : [],
		...listed.length > 0 ? [table] : [],
		...routine.length > 0 ? [routineLine] : [],
		...lockfileList.length > 0 ? ["### Lockfile changes the pull request does not name", lockfileList.join("\n")] : [],
		...notes.length > 0 ? ["### Could not verify", notes.map((note) => `- ${note}`).join("\n")] : []
	];
}
const types = {
	"direct:production": "production",
	"direct:development": "development",
	indirect: "indirect"
};
/** A pipe ends a table cell, even inside a code span. */
const tableCell = (text) => codeSpan(text).replaceAll("|", "\\|");
function versions(removed, added) {
	const [from, to] = [removed, added].map((list) => list.map(codeSpan).join(" and "));
	if (!from || !to) return from ? `removed ${from}` : `added ${to}`;
	return `${from} to ${to}`;
}
// src/gate.ts
/** Returns null for an event that does not start a review. */
function readTrigger(event, payload, pullRequestInput) {
	if ((event === "workflow_run" || event === "check_run") && payload.action !== "completed") return null;
	switch (event) {
		case "workflow_dispatch":
			if (!/^[1-9]\d*$/.test(pullRequestInput)) throw new Error("A manual run needs the pull-request input: a pull request number.");
			return {
				kind: "manual",
				number: Number(pullRequestInput)
			};
		case "workflow_run": return {
			kind: "commit",
			sha: payload.workflow_run.head_sha,
			numbers: payload.workflow_run.pull_requests.filter((pull) => pull.base.repo.id === payload.repository.id).map((pull) => pull.number),
			strict: false
		};
		case "check_run": return {
			kind: "commit",
			sha: payload.check_run.head_sha,
			numbers: [],
			strict: true
		};
		case "status": return {
			kind: "commit",
			sha: payload.sha,
			numbers: [],
			strict: true
		};
		default: return null;
	}
}
/** Finds the pull request and says why it is not reviewed, before any check or key is read. */
async function findPullRequest(github, trigger) {
	let candidates;
	if (trigger.kind === "manual") candidates = [await github.pullRequest(trigger.number)];
	else if (trigger.numbers.length > 0) candidates = await Promise.all(trigger.numbers.map((number) => github.pullRequest(number)));
	else candidates = await github.pullRequestsForCommit(trigger.sha);
	const isCurrent = (pull) => trigger.kind === "manual" || pull.head.sha === trigger.sha;
	if (trigger.kind === "commit" && trigger.strict) candidates = candidates.filter((pull) => pull.state === "open" && isCurrent(pull));
	const fromDependabot = candidates.filter((pull) => pull.base.repo.full_name === github.repository && isFromDependabot(pull));
	const pull = fromDependabot.find(isCurrent) ?? fromDependabot[0];
	if (!pull) return { skip: "not-reviewable" };
	if (pull.state !== "open") return { skip: "not-open" };
	return isCurrent(pull) ? { pull } : { skip: "stale-event" };
}
/** True when Dependabot itself opened the pull request, from a branch of the same repository. */
function isFromDependabot({ user, head, base }) {
	return user?.login === "dependabot[bot]" && user.type === "Bot" && head.repo?.full_name === base.repo.full_name;
}
/** Reads every check on the head commit, or null when the list cannot be read. */
async function readChecks(github, sha, requiredChecks) {
	try {
		const [checkRuns, statuses] = await Promise.all([github.checkRuns(sha), github.statuses(sha)]);
		return { checks: addMissingRequired(toChecks(checkRuns.some((run) => run.conclusion === "cancelled") ? dropSuperseded(checkRuns, await github.workflowRuns(sha).catch(() => [])) : checkRuns, statuses), requiredChecks) };
	} catch (error) {
		return {
			checks: null,
			error
		};
	}
}
const DATA_BLOCK = /<!-- dependency-review:data (.*?) -->/;
/** The review key is the head commit plus the state of every check on it. */
function isAlreadyReviewed(comments, headSha, checks) {
	const report = comments.findLast(({ user, body }) => user?.login === "github-actions[bot]" && user.type === "Bot" && body?.startsWith("<!-- dependency-review:report -->"));
	const data = parseJson(DATA_BLOCK.exec(report?.body ?? "")?.[1] ?? "null");
	return data?.headSha === headSha && data?.checksDigest === checksDigest(checks);
}
function parseJson(text) {
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
}
// src/http.ts
const TIMEOUT_MS = 2e4;
const MAX_RETRIES = 4;
const BACKOFF_BASE_MS = 1e3;
const BACKOFF_CAP_MS = 3e4;
const MAX_RETRY_AFTER_MS = 12e4;
var HttpError = class extends Error {
	status;
	retryAfterMs;
	constructor(url, response) {
		super(`${url.host} answered ${response.status} for ${url.pathname}`);
		this.name = "HttpError";
		this.status = response.status;
		this.retryAfterMs = parseRetryAfter(response.headers.get("retry-after"));
	}
};
function createHttpClient({ allowed, fetch }) {
	const base = new URL(allowed);
	if (base.protocol !== "https:") throw new Error(`${base.origin} must use https, because requests carry a token`);
	const basePath = base.pathname.endsWith("/") ? base.pathname : `${base.pathname}/`;
	async function send(url, headers) {
		const abort = new AbortController();
		const timer = setTimeout(() => {
			abort.abort(/* @__PURE__ */ new Error(`${url.host} gave no answer within ${TIMEOUT_MS / 1e3} seconds`));
		}, TIMEOUT_MS);
		try {
			const response = await fetch(url, {
				headers,
				redirect: "manual",
				signal: abort.signal
			});
			if (!response.ok) {
				await response.body?.cancel();
				throw new HttpError(url, response);
			}
			return {
				body: await response.text(),
				headers: response.headers
			};
		} finally {
			clearTimeout(timer);
		}
	}
	return { async get(address, headers) {
		const url = new URL(address);
		if (url.origin !== base.origin || !url.pathname.startsWith(basePath)) throw new Error(`Request refused: ${url.origin} is outside ${base.href}`);
		for (let retries = 0;; retries++) try {
			return await send(url, headers);
		} catch (error) {
			const wait = retries < MAX_RETRIES ? retryDelay(error, retries) : null;
			if (wait === null) throw error;
			await new Promise((resolve) => setTimeout(resolve, wait));
		}
	} };
}
/** The milliseconds to wait before trying again, or null when trying again is pointless. */
function retryDelay(error, retries) {
	if (error instanceof HttpError) {
		if (!(error.status === 429 || error.status === 403 && error.retryAfterMs !== null) && error.status < 500) return null;
		if (error.retryAfterMs !== null) return error.retryAfterMs <= MAX_RETRY_AFTER_MS ? error.retryAfterMs : null;
	}
	return Math.random() * Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** retries);
}
/** Retry-After is a number of seconds or an HTTP date. */
function parseRetryAfter(value) {
	if (value === null) return null;
	const milliseconds = /^\d+$/.test(value) ? Number(value) * 1e3 : Date.parse(value) - Date.now();
	return Number.isNaN(milliseconds) ? null : Math.max(0, milliseconds);
}
// src/github.ts
function createGitHub({ apiUrl, repository, token, fetch }) {
	if (!/^[\x21-\x7e]+$/.test(token)) throw new Error("The github-token input is empty or holds a character that no token has.");
	const http = createHttpClient({
		allowed: apiUrl,
		fetch
	});
	const headers = {
		accept: "application/vnd.github+json",
		authorization: `Bearer ${token}`,
		"x-github-api-version": "2022-11-28",
		"user-agent": "dependency-triage"
	};
	const base = `${apiUrl}/repos/${repository}`;
	async function getJson(url) {
		const response = await http.get(url, headers);
		return {
			data: parse(response.body),
			link: response.headers.get("link") ?? ""
		};
	}
	/** Follows the `next` link as GitHub gives it, because it names the repository by its ID. */
	async function getAll(path, items) {
		const all = [];
		let url = `${base}${path}${path.includes("?") ? "&" : "?"}per_page=100`;
		while (url) {
			const { data, link } = await getJson(url);
			all.push(...items(data));
			url = /<([^>]+)>;\s*rel="next"/.exec(link)?.[1];
		}
		return all;
	}
	return {
		repository,
		async pullRequest(number) {
			return (await getJson(`${base}/pulls/${number}`)).data;
		},
		commits: (number) => getAll(`/pulls/${number}/commits`, (page) => page),
		/** The unified diff, or null when it has more files or lines than GitHub sends. */
		async diff(number) {
			try {
				const accept = "application/vnd.github.diff";
				return (await http.get(`${base}/pulls/${number}`, {
					...headers,
					accept
				})).body;
			} catch (error) {
				if (error instanceof HttpError && error.status === 406) return null;
				throw error;
			}
		},
		pullRequestsForCommit: (sha) => getAll(`/commits/${sha}/pulls`, (page) => page),
		checkRuns: (sha) => getAll(`/commits/${sha}/check-runs`, (page) => page.check_runs),
		workflowRuns: (sha) => getAll(`/actions/runs?head_sha=${sha}`, (page) => page.workflow_runs),
		statuses: (sha) => getAll(`/commits/${sha}/status`, (page) => page.statuses),
		comments: (number) => getAll(`/issues/${number}/comments`, (page) => page)
	};
}
/** JSON.parse puts a part of the text in its message, and errors are printed. */
function parse(text) {
	try {
		return JSON.parse(text);
	} catch {
		throw new Error("GitHub's answer is not valid JSON");
	}
}
// src/runtime.ts
/** Reads an input of action.yml. GitHub passes `config-path` as `INPUT_CONFIG-PATH`. */
function getInput(env, name) {
	return (env[`INPUT_${name.toUpperCase()}`] ?? "").trim();
}
/**
* Prints text that may hold untrusted parts. The runner treats a line as a command when it starts
* with "::", after any white space, or when it contains "##[" anywhere
* (https://github.com/actions/runner/blob/main/src/Runner.Common/ActionCommand.cs), so both forms
* are broken up here. Nothing else in the Action writes to stdout.
*/
function log(text) {
	const lines = text.split(/\r\n|\r|\n/).map((line) => line.replace(/^(?=[\s\u0085]*::)/, "| ").replaceAll("##[", "## ["));
	console.log(lines.join("\n"));
}
/** Shows an error on the run's page. The text is escaped, so it cannot end the command. */
function logError(text) {
	const data = text.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
	console.log(`::error::${data}`);
}
function setOutputs(env, outputs) {
	for (const [name, value] of Object.entries(outputs)) {
		const delimiter = randomUUID();
		append(env.GITHUB_OUTPUT, `${name}<<${delimiter}\n${value}\n${delimiter}\n`);
	}
}
function writeSummary(env, markdown) {
	append(env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
}
function append(file, text) {
	if (file) appendFileSync(file, text);
}
// src/review.ts
/** Runs the Action once and returns its exit code. The outputs are set on every path. */
async function review({ env, fetch }) {
	const outputs = {
		readiness: "",
		reviewed: "false",
		"skipped-reason": ""
	};
	const summary = ["## Dependency triage"];
	let exitCode = 0;
	const skip = (reason) => {
		outputs["skipped-reason"] = reason;
		summary.push(`Not reviewed: ${skipText[reason]} (\`${reason}\`).`);
	};
	const fail = (label, message) => {
		exitCode = 1;
		logError(`${label}: ${message}`);
		summary.push(`${label}: ${codeSpan(message)}`);
	};
	const run = async () => {
		const trigger = readTrigger(env.GITHUB_EVENT_NAME ?? "", JSON.parse(readFileSync(env.GITHUB_EVENT_PATH ?? "", "utf8")), getInput(env, "pull-request"));
		if (!trigger) return skip("unsupported-event");
		const github = createGitHub({
			apiUrl: env.GITHUB_API_URL ?? "https://api.github.com",
			repository: env.GITHUB_REPOSITORY ?? "",
			token: getInput(env, "github-token"),
			fetch
		});
		const found = await findPullRequest(github, trigger);
		if ("skip" in found) return skip(found.skip);
		const { pull } = found;
		const { number, head } = pull;
		summary.push(`Pull request #${number} at commit \`${head.sha.slice(0, 7)}\`.`);
		const { config, errors, warnings } = loadConfig(resolve(env.GITHUB_WORKSPACE ?? "", getInput(env, "config-path")));
		for (const error of errors) fail("Configuration error", error);
		for (const warning of warnings) summary.push(`Configuration warning: ${codeSpan(warning)}`);
		const { checks, error } = await readChecks(github, head.sha, config.requiredChecks);
		if (checks === null) {
			if (trigger.kind !== "manual") throw new Error(`the checks could not be read: ${messageOf(error)}`);
			summary.push(`The checks could not be read: ${codeSpan(messageOf(error))}`);
		}
		if (trigger.kind !== "manual" && checks?.some((check) => check.bucket === "pending")) return skip("checks-pending");
		if (isAlreadyReviewed(await github.comments(number), head.sha, checks)) return skip("already-reviewed");
		const facts = await gatherFacts(github, pull);
		if ((await github.pullRequest(number)).head.sha !== head.sha) return skip("stale-event");
		const result = readiness(checks);
		outputs.readiness = result.value;
		outputs.reviewed = "true";
		summary.push(readinessLine(result), ...checkLists(checks ?? []), ...updateSections(facts));
	};
	try {
		await run();
	} catch (error) {
		fail("The run failed", messageOf(error));
	}
	setOutputs(env, outputs);
	log(summary.join("\n"));
	try {
		writeSummary(env, summary.join("\n\n"));
	} catch (error) {
		fail("The job summary could not be written", messageOf(error));
	}
	return exitCode;
}
const skipText = {
	"unsupported-event": "this event does not start a review",
	"not-reviewable": "no Dependabot pull request from this repository matches the event",
	"not-open": "the pull request is closed",
	"stale-event": "the pull request has a newer commit than the one that this run is for",
	"checks-pending": "at least one check has not finished",
	"already-reviewed": "this commit was already reviewed with the same check results"
};
const labels = {
	fail: "Failed",
	cancel: "Cancelled",
	pending: "Not finished",
	skipping: "Skipped",
	pass: "Passed"
};
/** One line for each kind of result, with the failures first. */
function checkLists(checks) {
	return Object.entries(labels).flatMap(([bucket, label]) => {
		const names = checks.filter((check) => check.bucket === bucket).map(({ name }) => name);
		return names.length > 0 ? [`${label} (${names.length}): ${names.map(codeSpan).join(", ")}`] : [];
	});
}
const messageOf = (error) => error instanceof Error ? error.message : String(error);
// src/main.ts
process.exitCode = await review({
	env: process.env,
	fetch
});
export {};
