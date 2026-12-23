import { appendFileSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
// src/core/text.ts
/**
* Shows untrusted text, such as a check name, on one line inside a Markdown code span, where
* Markdown, HTML, and mentions have no effect.
*/
function codeSpan(text) {
	const oneLine = visible(text).replaceAll("`", "'").replace(/[\s\u0085]+/g, " ").trim();
	return `\`${inertInRawText(cut(oneLine, 100) || " ")}\``;
}
/** Shows untrusted lines, such as a log, in a fenced block that none of them can close. */
function fence(lines) {
	const text = lines.map((line) => inertInRawText(visible(line).replace(/[\r\n\u0085\u2028\u2029]/g, " "))).map((line) => line.replace(/^(\s*\/)(?=[a-z][\w-]*(?:\s|$))/i, "$1‌")).join("\n");
	const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
	const marks = "`".repeat(longest < 3 ? 3 : longest + 1);
	return `${marks}text\n${text}\n${marks}`;
}
const MAX_PROSE = 1e3;
/**
* Turns untrusted Markdown, such as a release note or a model's sentence, into one line of plain
* words and code spans. Images, HTML tags, and the addresses of links are removed.
*/
function prose(markdown) {
	const safe = splitCode(visible(markdown.slice(0, MAX_PROSE)).replace(/[\s\u0085]+/g, " ").trim()).map((part) => part.isCode ? codeSpan(part.text) : plainWords(part.text)).join("").replace(/ {2,}/g, " ").trim();
	const start = /^(?:[-+=]+|\d+[.)])(?= |$)/.exec(safe)?.[0] ?? "";
	const line = start ? codeSpan(start) + safe.slice(start.length) : safe;
	return inertInRawText(markdown.length > MAX_PROSE ? `${line}…` : line);
}
/** Splits Markdown at its code spans. A run of backticks that nothing closes is text. */
function splitCode(text) {
	const parts = [];
	const runs = [...text.matchAll(/`+/g)];
	let end = 0;
	for (const [index, open] of runs.entries()) {
		const close = runs.slice(index + 1).find(([marks]) => marks === open[0]);
		if (open.index >= end && close) {
			parts.push({
				text: text.slice(end, open.index),
				isCode: false
			});
			parts.push({
				text: text.slice(open.index + open[0].length, close.index),
				isCode: true
			});
			end = close.index + close[0].length;
		}
	}
	return [...parts, {
		text: text.slice(end),
		isCode: false
	}];
}
const TARGET = String.raw`(?:\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\)|\[[^\]]*\])`;
const IMAGE = new RegExp(String.raw`!\[(?:[^[\]]|\[[^[\]]*\])*\]${TARGET}?`, "g");
const LINK = new RegExp(String.raw`\[([^[\]]*)\]${TARGET}`, "g");
const HTML = /<!--[\s\S]*?--!?>|(?<!\w)<[a-z][^<>]*>|<\/[a-z][^<>]*>|<[a-z][\w-]*\s[^<>]*=[^<>]*>|<br\s*\/?>/gi;
const ENTITIES = {
	lt: "<",
	gt: ">",
	quot: "\"",
	"#39": "'",
	amp: "&"
};
function plainWords(text) {
	return withoutHtml(text.replace(IMAGE, "").replace(LINK, "$1").replace(/<(https?:[^<>\s]+)>/gi, "$1")).replace(/&(lt|gt|quot|#39|amp);/g, (_entity, name) => ENTITIES[name]).replace(/\*\*([^*]+)\*\*/g, "$1").replace(/[^ ]+/g, safeWord);
}
/** Repeats, because what is left of `<<b>img src=x>` is a tag again. */
function withoutHtml(text) {
	let result = text;
	let previous;
	do {
		previous = result;
		result = result.replace(HTML, "");
	} while (result !== previous);
	return result;
}
const PLAIN = /^[\p{L}\p{M}\p{N}\p{Extended_Pictographic}.,;:!?'"’‘“”()%+=/…–—-]+$/u;
const ACTIVE = /www\.|[0-9a-f]{7}|gh-\d|cve-\d|ghsa-|\/.*\/|:[^:]+:/i;
function safeWord(word) {
	const [, before = "", core = "", after = ""] = /^(["'“‘(]*)(.*?)([.,;:!?)"'’”]*)$/.exec(word) ?? [];
	return word === "&" || core === "" || PLAIN.test(core) && !ACTIVE.test(word) ? word : `${before}${codeSpan(core)}${after}`;
}
/**
* Links the name of a check to its page. An app chooses that address, so the host is shown when it
* is not GitHub. Anything that is not a plain web address gives only the name.
*/
function webLink(name, address) {
	const label = codeSpan(name);
	if (!address || !URL.canParse(address)) return label;
	const url = new URL(address);
	if (!/^https?:$/.test(url.protocol) || url.username || url.password) return label;
	const isGitHub = /^(?:www\.)?github\.com\.?$/.test(url.hostname);
	if (isGitHub && !/^(?:\/[\w.-]+){2}(?:\/actions)?\/runs\/\d+(?:\/(?:job|attempts)\/\d+)?$/.test(url.pathname)) url.hostname = "redirect.github.com";
	const target = url.href.replace(/[()[\]<>"'`$*\\@]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`).replaceAll("&", "&amp;");
	if (target.length > 500) return label;
	return `[${label}](${target})${isGitHub ? "" : ` on ${codeSpan(url.host)}`}`;
}
/** Shortens a text without leaving half of a character, such as an emoji, at its end. */
const cut = (text, length) => text.length > length ? `${text.slice(0, length - 1).replace(/[\ud800-\udbff]$/, "")}…` : text;
/** Leaves out color codes, and characters that are invisible or change the reading direction. */
const visible = (text) => text.toWellFormed().replace(/\u001b\[[\d;]*[A-Za-z]/g, "").replace(/(?![\t-\r\u0085])[\p{Cc}\p{Cf}]/gu, "");
/**
* Breaks up what a program can still find in the raw text of a comment, where a code span means
* nothing: a command for a bot, such as `@dependabot merge`, an HTML comment, which is where this
* Action keeps its own data, and a copy of the readiness line. `@scope/name`, `name@v1`, and `name@<commit>` stay as they are, so
* they can be copied.
*/
const inertInRawText = (text) => text.replace(/@(?!v\d|[\da-f]{7})(?=[a-z][a-z\d-]*(?![\w-]|\/[\w*]))/gi, "@‌").replaceAll("<!--", "<!‌--").replace(/(merge readiness):/gi, "$1‌:");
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
		bucket: checkRunBucket(run),
		url: run.details_url || run.html_url,
		...jobOf(run)
	})), ...statuses.map((status) => ({
		name: status.context,
		bucket: statusBucket(status),
		url: status.target_url
	}))];
}
/** GitHub itself writes `html_url`, and only a job of GitHub Actions has an address of this form. */
function jobOf({ html_url }) {
	const id = /\/actions\/runs\/\d+\/job\/(\d+)$/.exec(html_url ?? "")?.[1];
	return id ? { jobId: Number(id) } : {};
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
/** The upper end of a range: `3` in `>=1.0,<3`. A plain version stays as it is. */
const lastVersion = (range) => range.match(/\d[\w.+-]*/g)?.at(-1) ?? "";
/**
* Whether the numbers of a version or range are higher than before. A change of only the prerelease
* part, a version that cannot be read, and a downgrade, which Dependabot makes when a version was
* withdrawn, all give false.
*/
function isUpgrade(from, to) {
	const [old, next] = [from, to].map((version) => VERSION.exec(lastVersion(version))?.slice(1, 4).map((part) => Number(part ?? 0)));
	const index = old && next ? old.findIndex((part, position) => part !== next[position]) : -1;
	return index !== -1 && old[index] < next[index];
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
	return [...Map.groupBy(changes, (change) => {
		const { name, removed, added } = change;
		const family = /^@[^/]+\/|^[^-]+-/.exec(name)?.[0];
		return JSON.stringify(hasMajorBump(change) || !family ? [name] : [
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
/**
* Whether a new version has another major version than every old one, or the reverse. Several
* lockfiles or copies can change one package, and their order must not matter.
*/
function hasMajorBump({ removed, added }) {
	const isMajor = (from, to) => semverLevel(from, to) === "major";
	return removed.length > 0 && added.length > 0 && (added.some((to) => removed.every((from) => isMajor(from, to))) || removed.some((from) => added.every((to) => isMajor(from, to))));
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
// src/core/report.ts
const MAX_LENGTH = 65e3;
const headings = {
	/** The updates in the brief form. They follow the verdict without a heading. */
	brief: "",
	checks: "Checks",
	updates: "Updates",
	lockfile: "Lockfile changes the pull request does not name",
	breaking: "Breaking changes",
	important: "Important or interesting changes",
	features: "New features worth considering",
	workarounds: "Workarounds that can be cleaned up",
	notes: "Could not verify"
};
const FOOTER = "---\n\n_This review is advisory. Other people write release notes and logs, and text injected into them can make a breaking item look routine._";
/** Puts the parts in their fixed order. The readiness line is always there, and always last. */
function renderReport({ verdict, sections, readiness, limit = MAX_LENGTH }) {
	const shown = Object.keys(headings).map((name) => ({
		heading: headings[name] ? [`### ${headings[name]}`] : [],
		blocks: (sections[name] ?? []).filter(({ items }) => items.length > 0).map((block) => ({
			...block,
			count: block.items.length
		}))
	})).filter(({ blocks }) => blocks.length > 0);
	const render = () => [
		verdict,
		...shown.flatMap(({ heading, blocks }) => [...heading, ...blocks.map(renderBlock)]),
		FOOTER,
		readiness
	].join("\n\n");
	const blocks = shown.flatMap((section) => section.blocks);
	let report = render();
	while (report.length > limit && blocks.some(({ count }) => count > 0)) {
		shorten$1(blocks, report.length - limit);
		report = render();
	}
	return report;
}
/** Takes the last item of the longest block, again and again, until enough characters are gone. */
function shorten$1(blocks, excess) {
	const sizes = new Map(blocks.map((block) => [block, block.items.slice(0, block.count).reduce((sum, item) => sum + item.length, 0)]));
	while (excess > 0 && blocks.some(({ count }) => count > 0)) {
		const longest = blocks.filter(({ count }) => count > 0).reduce((a, b) => sizes.get(b) > sizes.get(a) ? b : a);
		longest.count--;
		const { length } = longest.items[longest.count];
		sizes.set(longest, sizes.get(longest) - length);
		excess -= length - (longest.short?.[longest.count]?.length ?? 0);
	}
}
function renderBlock({ lead = "", items, short, separator = "\n", count }) {
	const isInline = !separator.includes("\n");
	const left = short ? 0 : items.length - count;
	const shown = [...items.slice(0, count), ...short?.slice(count) ?? []].join(separator);
	const more = left > 0 ? `${count > 0 ? "and " : ""}${left} more` : "";
	return [`${lead}${lead && !isInline ? "\n" : ""}${shown}`, ...more ? [more] : []].join(count > 0 ? isInline ? ", " : "\n\n" : "");
}
// src/comment.ts
function renderComment({ checks, readiness, facts, logs, findings = {} }) {
	const line = readinessLine(readiness);
	if (readiness.value === "ready" && !needsACloserLook(facts, findings)) return renderReport({
		verdict: `${PASSED} No update is a major version, a security fix, or a production dependency. The release notes were not read.`,
		sections: { brief: briefBlocks(facts, checks ?? []) },
		readiness: line
	});
	const found = Object.entries(findings).map(([name, texts]) => [name, [{ items: texts.map((text) => `- ${prose(text)}`) }]]);
	return renderReport({
		verdict: verdictOf(readiness),
		sections: {
			checks: checkBlocks(checks ?? [], logs, facts),
			updates: updateBlocks(facts),
			lockfile: [{ items: groupFamilies(facts.lockfileOnly).map(lockfileLine) }],
			...Object.fromEntries(found),
			notes: [{ items: facts.notes.map((note) => `- ${note}`) }]
		},
		readiness: line
	});
}
const PASSED = "**Every check passed or was skipped.**";
function verdictOf({ value, reason }) {
	switch (value) {
		case "not ready": return `**This pull request cannot be merged as it is: ${reason}.**`;
		case "unknown": return `**It is not known yet whether this pull request can be merged: ${reason}.**`;
		case "ready": return `${PASSED} The release notes were not read, so look at the updates before you merge.`;
	}
}
function needsACloserLook({ updates, lockfileOnly, notes }, findings) {
	return updates.length === 0 || updates.some(({ tier, level, from, to }) => tier === "A" || level === "unknown" || !isUpgrade(from, to)) || lockfileOnly.some(hasMajorBump) || notes.length > 0 || Object.values(findings).some((texts) => texts.length > 0);
}
function briefBlocks({ updates, lockfileOnly }, checks) {
	const { length } = lockfileOnly;
	const packages = length === 1 ? "1 package" : `${length} packages`;
	const added = lockfileOnly.filter(({ removed }) => removed.length === 0).length;
	const news = added > 0 ? `, of which ${added} ${added === 1 ? "is" : "are"} new` : "";
	return [
		{ items: updates.map(({ name, from, to, level, type }) => {
			const kind = [level, types[type]].filter(Boolean).join(", ");
			return `- ${codeSpan(name)}: ${versions([from], [to])} (${kind})`;
		}) },
		{ items: length > 0 ? [`The lockfile also changes ${packages} that the pull request does not name${news}.`] : [] },
		namedChecks(checks, "Skipped", "skipping")
	];
}
function checkBlocks(checks, logs, facts) {
	const passed = checks.filter(({ bucket }) => bucket === "pass").length;
	return [
		quotedLogs(logs, facts),
		{ items: logs.flatMap(({ check: { name, url }, problem }) => problem ? [`- ${webLink(name, url)} failed. ${problem}`] : []) },
		namedChecks(checks, "Cancelled", "cancel"),
		namedChecks(checks, "Not finished", "pending"),
		namedChecks(checks, "Skipped", "skipping"),
		{ items: passed > 0 ? [`Passed: ${passed}`] : [] }
	];
}
function namedChecks(checks, label, bucket) {
	const names = checks.filter((check) => check.bucket === bucket).map(({ name }) => codeSpan(name));
	const items = [...Map.groupBy(names, (name) => name)].map(([name, { length }]) => length > 1 ? `${name} ×${length}` : name);
	return {
		lead: `${label} (${names.length}): `,
		items,
		separator: ", "
	};
}
/** Quotes the log of each failed check. Logs that differ only in dates and times are quoted once. */
function quotedLogs(logs, facts) {
	const read = logs.filter((log) => log.excerpt !== void 0);
	const groups = [...Map.groupBy(read, ({ excerpt }) => excerpt.identity).values()].map((group) => ({
		failed: `${listOf(group.map(({ check }) => webLink(check.name, check.url)))} failed.`,
		source: group.length > 1 ? "the first log, and the others have the same error lines, apart from dates and times" : "its log",
		warning: group.some(({ isCut }) => isCut) ? " Only the end was read, because the log is very long." : "",
		lines: group[0].excerpt.lines
	}));
	return {
		items: groups.map(({ failed, warning, source, lines }) => [
			`${failed}${warning} These lines are from ${source}:`,
			fence(lines),
			...packagesIn(lines, facts)
		].join("\n\n")),
		short: groups.map(({ failed }) => `${failed} The report is too long to quote the log.`),
		separator: "\n\n"
	};
}
const listOf = (items) => items.length > 1 ? `${items.slice(0, -1).join(", ")} and ${items.at(-1)}` : items.join();
/** Says for each `name@version` in the lines whether the pull request names that change. */
function packagesIn(lines, { updates, lockfileOnly }) {
	const text = lines.join("\n");
	const isIn = (name, version) => {
		const id = `${name}@${version}`;
		const parts = text.split(id);
		return version !== "" && parts.some((after, index) => index > 0 && !/[\w@./-]$/.test(parts[index - 1]) && !/^(?:[\w+-]|\.\w)/.test(after));
	};
	return [...updates.filter(({ name, to }) => isIn(name, to)).map(({ name, to }) => `${codeSpan(`${name}@${to}`)} is one of the updates.`), ...lockfileOnly.flatMap(({ name, added }) => added.map((version) => ({
		name,
		version
	}))).filter(({ name, version }) => isIn(name, version)).map(({ name, version }) => `${codeSpan(`${name}@${version}`)} is a lockfile change that the pull request does not name.`)];
}
const LARGE_GROUP = 5;
function updateBlocks({ ecosystem, updates }) {
	const isRoutine = ({ level, tier }) => updates.length >= LARGE_GROUP && level === "patch" && tier !== "A";
	const routine = updates.filter(isRoutine);
	return [
		{ items: updates.length > 0 ? [`Ecosystem: ${ecosystem}`] : [] },
		{
			lead: "| Package | From | To | Level | Type | Tier |\n| --- | --- | --- | --- | --- | --- |",
			items: updates.filter((update) => !isRoutine(update)).map(tableRow)
		},
		{
			lead: `Routine patch bumps (${routine.length}): `,
			items: routine.map(({ name, from, to }) => `${codeSpan(name)} ${versions([from], [to])}`),
			separator: ", "
		}
	];
}
const types = {
	"direct:production": "production",
	"direct:development": "development",
	indirect: "indirect"
};
function tableRow({ name, from, to, level, type, tier, security }) {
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
}
/** A pipe ends a table cell, even inside a code span. */
const tableCell = (text) => codeSpan(text).replaceAll("|", "\\|");
function lockfileLine({ label, count, removed, added }) {
	const packages = count > 1 ? ` (${count} packages)` : "";
	return `- ${codeSpan(label)}${packages}: ${versions(removed, added)}`;
}
function versions(removed, added) {
	const [from, to] = [removed, added].map((list) => list.map((version) => codeSpan(version || "unknown")).join(" and "));
	if (!from || !to) return from ? `removed ${from}` : `added ${to}`;
	return `${from} to ${to}`;
}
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
// src/core/log-excerpt.ts
const MAX_LINES = 20;
const MAX_LINE_LENGTH = 300;
const TIMESTAMP = /^\d{4}-\d\d-\d\dT[\d:.]+Z ?/;
const ERROR = "##[error]";
/** pnpm repeats this line with new numbers, so it hides the error and differs in every run. */
const PROGRESS = /^Progress: resolved \d+, reused \d+/;
/**
* The forms in which tools name an error, such as `error TS2345:`, `TypeError:`, `ERR_PNPM_…`, and
* `FAIL`. A word such as "error" alone is not enough, because a log often has it in other places.
*/
const NAMES_AN_ERROR = /\b(?:[Ee]rror|ERROR|[Ff]atal|FATAL|[Pp]anic|[Ff]ail(?:ed|ure))\b[^:"]{0,20}:|\w(?:Error|Exception):|\[(?:ERROR|error)\]|\bERR[_!]|\bFAIL(?:ED)?\b|[✗✘×❌]/;
/** What differs between two logs of the same failure. */
const TIMES = /\d{4}-\d\d-\d\dT[\d:.]+Z?|\bin \d+(?:\.\d+)?m?s\b/g;
/**
* Takes the lines of a GitHub Actions job log that show what failed: the output of the failed step,
* from the first line that names an error, or its last lines if none does. The runner marks an
* error with `##[error]`, and starts each step with a `##[group]Run` block. Several steps can have
* an error, for example when a step may fail or when a later one runs always, and nothing in the
* log tells which one matters. So the first and the last of them are taken. The result is null when
* no line is marked as an error.
*/
function logExcerpt(log) {
	const steps = [[]];
	for (const line of log.split(/\r?\n/)) {
		const text = visible(line).replace(TIMESTAMP, "");
		if (text.startsWith("##[group]Run ") || text === "Post job cleanup.") steps.push([]);
		steps.at(-1).push(text);
	}
	const failed = steps.filter((step) => step.some(isError)).map(errorLines);
	const [first, last] = [failed[0], failed.at(-1)];
	if (!first || !last) return null;
	const between = failed.length - 2;
	const gap = between > 0 ? `… ${between} more failed ${between > 1 ? "steps" : "step"} left out …` : "";
	const lines = first === last ? shorten(first, MAX_LINES) : [
		...shorten(first, MAX_LINES / 2),
		gap,
		...shorten(last, MAX_LINES / 2 - 1)
	];
	const identity = createHash("sha256").update(JSON.stringify(failed).replace(TIMES, "<time>")).digest("hex");
	return {
		lines: lines.map((line) => cut(line, MAX_LINE_LENGTH)),
		identity
	};
}
const isError = (line) => line.startsWith(ERROR);
/** The output of a failed step up to its last error, without the runner's markers. */
function errorLines(step) {
	const header = step[0]?.startsWith("##[group]Run ") ? step.indexOf("##[endgroup]") + 1 : 0;
	const output = step.slice(header, step.findLastIndex(isError) + 1).filter((line) => line !== "##[endgroup]" && !PROGRESS.test(line)).map((line) => line.replace(/^##\[\w+\]/, ""));
	const start = output.findIndex((line) => NAMES_AN_ERROR.test(line));
	return output.slice(Math.max(0, start));
}
/**
* Keeps the start, the end, and the first lines between them that name an error, because the start
* can be a harmless message. Says how many lines are missing in each place. When no line names an
* error, the end is the best guess.
*/
function shorten(lines, limit) {
	if (lines.length <= limit) return lines;
	if (!NAMES_AN_ERROR.test(lines[0])) {
		const end = lines.slice(1 - limit);
		return [`… ${lines.length - end.length} lines left out …`, ...end];
	}
	const head = Math.floor(limit * .35);
	const tail = lines.length - Math.floor(limit * .3);
	const errors = lines.keys().filter((index) => index >= head && index < tail && NAMES_AN_ERROR.test(lines[index])).take(Math.floor(limit * .15));
	const middle = new Set(errors);
	const kept = [];
	let missing = 0;
	for (const [index, line] of lines.entries()) {
		if (index >= head && index < tail && !middle.has(index)) {
			missing++;
			continue;
		}
		if (missing > 0) {
			kept.push(`… ${missing} ${missing > 1 ? "lines" : "line"} left out …`);
			missing = 0;
		}
		kept.push(line);
	}
	return kept;
}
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
		lockfileOnly: lockfileOnlyChanges(lockfileChanges(files), updates),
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
const MAX_LOGS = 10;
/** Reads the logs of the failed checks. A log that cannot be read does not stop the review. */
async function gatherLogs(github, checks) {
	const failed = checks.filter(({ bucket }) => bucket === "fail");
	const read = new Set(failed.filter(({ jobId }) => jobId !== void 0).slice(0, MAX_LOGS));
	return Promise.all(failed.map(async (check) => {
		if (check.jobId === void 0) return {
			check,
			problem: "Its log was not read, because it is not a GitHub Actions job."
		};
		if (!read.has(check)) return {
			check,
			problem: `Its log was not read, because only the first ${MAX_LOGS} are.`
		};
		try {
			const { body, isCut } = await github.jobLog(check.jobId);
			const excerpt = logExcerpt(body);
			if (excerpt) return {
				check,
				excerpt,
				isCut
			};
			return {
				check,
				problem: isCut ? "Its log is too long to read in full, and the end of it shows no error." : "Its log shows no error."
			};
		} catch (error) {
			return {
				check,
				problem: `Its log could not be read: ${codeSpan(error instanceof Error ? error.message : String(error))}.`
			};
		}
	}));
}
// src/gate.ts
/** Returns null for an event that does not start a review. */
function readTrigger(event, payload, pullRequestInput) {
	const isStart = event === "workflow_run" && ["requested", "in_progress"].includes(payload.action);
	if ((event === "workflow_run" || event === "check_run") && !isStart && payload.action !== "completed") return null;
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
			strict: false,
			isStart
		};
		case "check_run": return {
			kind: "commit",
			sha: payload.check_run.head_sha,
			numbers: [],
			strict: true,
			isStart
		};
		case "status": return {
			kind: "commit",
			sha: payload.sha,
			numbers: [],
			strict: true,
			isStart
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
// src/http.ts
const TIMEOUT_MS = 2e4;
const MAX_RETRIES = 4;
const BACKOFF_BASE_MS = 1e3;
const BACKOFF_CAP_MS = 3e4;
const MAX_RETRY_AFTER_MS = 12e4;
const MAX_DOWNLOAD_BYTES = 4194304;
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
/** A request that this file does not send. Trying again would give the same result. */
var RefusedError = class extends Error {
	constructor(reason) {
		super(`Request refused: ${reason}`);
	}
};
function createHttpClient({ allowed, fetch }) {
	const base = new URL(allowed);
	if (base.protocol !== "https:") throw new Error(`${base.origin} must use https, because requests carry a token`);
	const basePath = base.pathname.endsWith("/") ? base.pathname : `${base.pathname}/`;
	function check(address) {
		const url = new URL(address);
		if (url.origin !== base.origin || !url.pathname.startsWith(basePath)) throw new RefusedError(`${url.origin} is outside ${base.href}`);
		return url;
	}
	/** Sends one request. `read` gets every answer, with the status that it expects. */
	async function send(url, request, expected, read) {
		const abort = new AbortController();
		const timer = setTimeout(() => {
			abort.abort(/* @__PURE__ */ new Error(`${url.host} gave no answer within ${TIMEOUT_MS / 1e3} seconds`));
		}, TIMEOUT_MS);
		try {
			const response = await fetch(url, {
				...request,
				redirect: "manual",
				signal: abort.signal
			});
			if (expected === "ok" ? !response.ok : response.status !== expected) {
				await response.body?.cancel();
				throw new HttpError(url, response);
			}
			return await read(response);
		} finally {
			clearTimeout(timer);
		}
	}
	return {
		async get(address, headers) {
			const url = check(address);
			return withRetries(() => send(url, { headers }, "ok", async (response) => ({
				body: await response.text(),
				headers: response.headers
			})));
		},
		/**
		* Sends a change. Only a DELETE is sent again here. What another request should say can change
		* during the wait, so whoever sends it decides again, inside its own `withRetries`. A POST that
		* failed may still have been applied, so that is allowed only when a rate limit refused it.
		*/
		async write(method, address, headers, body) {
			const url = check(address);
			const request = {
				method,
				headers: {
					...headers,
					"content-type": "application/json"
				},
				body: body ? JSON.stringify(body) : void 0
			};
			const attempt = () => send(url, request, "ok", (response) => response.body?.cancel());
			if (method === "DELETE") {
				await withRetries(attempt);
				return;
			}
			try {
				await attempt();
			} catch (error) {
				throw method === "POST" && !isRateLimit(error) ? markFinal(error) : error;
			}
		},
		/**
		* Reads a file that the API keeps on another host, to which it answers with a redirect. The
		* host must pass `isAllowed`, for this one request, and it gets no headers, because the token
		* is only for the API. A large file is cut at its start.
		*/
		async download(address, headers, isAllowed) {
			const url = check(address);
			return withRetries(async () => {
				const location = await send(url, { headers }, 302, async (response) => {
					await response.body?.cancel();
					return response.headers.get("location") ?? "";
				});
				const target = URL.canParse(location) ? new URL(location) : null;
				const isPlain = target?.protocol === "https:" && !target.port && !target.username && !target.password;
				if (!target || !isPlain || !isAllowed(target.hostname)) throw new RefusedError(`the redirect leads to ${target?.origin ?? "no address"}`);
				return send(target, { headers: {} }, "ok", readEnd);
			});
		}
	};
}
const finalErrors = /* @__PURE__ */ new WeakSet();
function markFinal(error) {
	if (error instanceof Error) finalErrors.add(error);
	return error;
}
async function withRetries(attempt) {
	for (let retries = 0;; retries++) try {
		return await attempt();
	} catch (error) {
		const wait = retries < MAX_RETRIES ? retryDelay(error, retries) : null;
		if (wait === null) throw markFinal(error);
		await new Promise((resolve) => setTimeout(resolve, wait));
	}
}
/** Reads the last part of a body as text, from the start of a line, and says whether it was cut. */
async function readEnd(response) {
	const chunks = [];
	let size = 0;
	let total = 0;
	for await (const chunk of response.body ?? []) {
		chunks.push(chunk);
		size += chunk.length;
		total += chunk.length;
		while (size - chunks[0].length >= MAX_DOWNLOAD_BYTES) size -= chunks.shift().length;
	}
	const text = Buffer.concat(chunks).subarray(-4194304).toString("utf8");
	const isCut = total > MAX_DOWNLOAD_BYTES;
	return {
		body: isCut ? text.slice(text.indexOf("\n") + 1) : text,
		isCut
	};
}
/** GitHub answers 403 with Retry-After when a secondary rate limit is reached. */
const isRateLimit = (error) => error instanceof HttpError && (error.status === 429 || error.status === 403 && error.retryAfterMs !== null);
/** The milliseconds to wait before trying again, or null when trying again is pointless. */
function retryDelay(error, retries) {
	if (error instanceof RefusedError || error instanceof Error && finalErrors.has(error)) return null;
	if (error instanceof HttpError) {
		if (!isRateLimit(error) && error.status < 500) return null;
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
const LOG_HOST = /^productionresultssa\d+\.blob\.core\.windows\.net$/;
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
	/** Changes a comment, and returns false when it does not exist anymore. */
	async function change(method, id, body) {
		try {
			await http.write(method, `${base}/issues/comments/${id}`, headers, body && { body });
			return true;
		} catch (error) {
			if (error instanceof HttpError && error.status === 404) return false;
			throw error;
		}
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
		/** The log of a job, or the end of a very long one. It needs the permission `actions: read`. */
		jobLog: (id) => http.download(`${base}/actions/jobs/${id}/logs`, headers, (host) => LOG_HOST.test(host)),
		comments: (number) => getAll(`/issues/${number}/comments`, (page) => page),
		createComment: (number, body) => http.write("POST", `${base}/issues/${number}/comments`, headers, { body }),
		updateComment: (id, body) => change("PATCH", id, body),
		deleteComment: (id) => change("DELETE", id)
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
// src/post.ts
const MARKER = "<!-- dependency-review:report -->";
const SCHEMA = 1;
const FORM = /^<!-- dependency-review:report -->\s*<!-- dependency-review:data (.*?) -->\s*/;
/** True when the newest report has this review key, and no newer commit made it outdated. */
function isAlreadyReviewed(comments, key) {
	const data = readData(reportsIn(comments).at(-1));
	return data.schema === SCHEMA && data.headSha === key.headSha && data.checksDigest === key.checksDigest && data.outdated === void 0;
}
/** How many reviews of this pull request used a model, from the highest count in its reports. */
function countModelReviews(comments) {
	const counts = reportsIn(comments).map((report) => readData(report).modelReviews);
	return Math.max(0, ...counts.filter((count) => Number.isInteger(count)));
}
function reportBody(review, report) {
	const { headSha, checksDigest, readiness, modelReviews } = review;
	return withData({
		schema: SCHEMA,
		headSha,
		checksDigest,
		readiness,
		engines: [],
		tokens: {
			input: 0,
			output: 0
		},
		modelReviews
	}, report);
}
const withData = (data, text) => `${MARKER}\n<!-- dependency-review:data ${JSON.stringify(data)} -->\n\n${text}`;
/**
* Updates the newest report, or posts one when there is none. `comments` must have been read just
* before, because another run can post at any time.
*/
async function writeReport(github, number, comments, render) {
	const body = render(countModelReviews(comments));
	const newest = reportsIn(comments).at(-1);
	if (!newest) return github.createComment(number, body);
	if (!await github.updateComment(newest.id, body)) throw new Error("someone deleted the comment while it was updated");
}
/**
* Two runs that both found no report each post one. Every run that ends with a report calls this,
* so an older one does not stay when the run that posted it was stopped.
*/
async function deleteOlderReports(github, comments) {
	for (const { id } of reportsIn(comments).slice(0, -1)) await github.deleteComment(id);
}
/** Says in the newest report that the checks of a newer commit have started. */
function markOutdated(github, number, sha) {
	return withRetries(async () => {
		const report = reportsIn(await github.comments(number)).at(-1);
		const body = report && outdatedBody(report.body ?? "", sha);
		if (!body) return false;
		const { head, state } = await github.pullRequest(number);
		return head.sha === sha && state === "open" && github.updateComment(report.id, body);
	});
}
/** Returns null when the report is for this commit, or already says that the commit is checked. */
function outdatedBody(body, sha) {
	const data = readData({ body });
	const reviewed = data.headSha;
	if (typeof reviewed !== "string" || !/^[0-9a-f]{40,64}$/.test(reviewed)) return null;
	if (reviewed === sha || data.outdated === sha) return null;
	const commit = reviewed.slice(0, 7);
	const lines = body.replace(FORM, "").replace(/^outdated: commit \S+ is being checked\r?\nThe review below is for commit \S+\s+/, "").trimEnd().split("\n");
	const last = lines.pop().replace(/^Merge readiness: /, `Stale readiness, for commit ${commit}: `);
	const report = [...lines, last].join("\n");
	return withData({
		...data,
		outdated: sha
	}, `outdated: commit ${sha.slice(0, 7)} is being checked\nThe review below is for commit ${commit}.\n\n${report}`);
}
/** The Action's own comments, oldest first, as the API lists them. Anyone can paste the marker. */
const reportsIn = (comments) => comments.filter(({ user, body }) => user?.login === "github-actions[bot]" && user.type === "Bot" && body?.startsWith(MARKER));
function readData(comment) {
	try {
		return JSON.parse(FORM.exec(comment?.body ?? "")?.[1] ?? "") ?? {};
	} catch {
		return {};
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
	let status = "";
	const skip = (reason) => {
		outputs["skipped-reason"] = reason;
		const text = `Not reviewed: ${skipText[reason]} (\`${reason}\`).`;
		summary.push(text);
		status = text;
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
		if (trigger.kind === "commit" && trigger.isStart) {
			if (await markOutdated(github, number, head.sha)) summary.push("The comment is marked as outdated.");
			return skip("checks-pending");
		}
		const { config, errors, warnings } = loadConfig(resolve(env.GITHUB_WORKSPACE ?? "", getInput(env, "config-path")));
		for (const error of errors) fail("Configuration error", error);
		for (const warning of warnings) summary.push(`Configuration warning: ${codeSpan(warning)}`);
		const { checks, error } = await readChecks(github, head.sha, config.requiredChecks);
		if (checks === null) {
			if (trigger.kind !== "manual") throw new Error(`the checks could not be read: ${messageOf(error)}`);
			summary.push(`The checks could not be read: ${codeSpan(messageOf(error))}`);
		}
		if (trigger.kind !== "manual" && checks?.some((check) => check.bucket === "pending")) return skip("checks-pending");
		const cleanUp = async (comments) => {
			try {
				await deleteOlderReports(github, await comments);
			} catch (error) {
				fail("An older comment could not be deleted", messageOf(error));
			}
		};
		const key = {
			headSha: head.sha,
			checksDigest: checksDigest(checks)
		};
		const listed = await github.comments(number);
		if (isAlreadyReviewed(listed, key)) {
			await cleanUp(listed);
			return skip("already-reviewed");
		}
		const [facts, logs] = await Promise.all([gatherFacts(github, pull), gatherLogs(github, checks ?? [])]);
		const result = readiness(checks);
		const report = renderComment({
			checks,
			readiness: result,
			facts,
			logs
		});
		const writeIfCurrent = async () => {
			const [again, comments] = await Promise.all([readChecks(github, head.sha, config.requiredChecks), github.comments(number)]);
			const latest = await github.pullRequest(number);
			if (latest.head.sha !== head.sha) return "head-moved";
			if (latest.state !== "open") return "not-open";
			if (checks !== null && again.checks === null) throw again.error;
			if (checksDigest(again.checks) !== key.checksDigest) return "checks-changed";
			if (isAlreadyReviewed(comments, key)) return "already-reviewed";
			await writeReport(github, number, comments, (modelReviews) => reportBody({
				...key,
				readiness: result.value,
				modelReviews
			}, report));
			return null;
		};
		let reason = null;
		let problem = "";
		try {
			reason = await withRetries(writeIfCurrent);
		} catch (error) {
			problem = messageOf(error);
		}
		if (reason) {
			if (reason === "already-reviewed") await cleanUp(github.comments(number));
			return skip(reason);
		}
		outputs.readiness = result.value;
		outputs.reviewed = "true";
		summary.push(report);
		if (problem) return fail("The comment could not be written", problem);
		await cleanUp(github.comments(number));
		status = `Reviewed pull request #${number} at commit ${head.sha.slice(0, 7)}: ${result.value}. The report is in the pull request's comment and in the job summary.`;
	};
	try {
		await run();
	} catch (error) {
		fail("The run failed", messageOf(error));
	}
	try {
		writeSummary(env, summary.join("\n\n"));
		if (status) log(status);
	} catch (error) {
		fail("The job summary could not be written", messageOf(error));
	}
	setOutputs(env, outputs);
	return exitCode;
}
const skipText = {
	"unsupported-event": "this event does not start a review",
	"not-reviewable": "no Dependabot pull request from this repository matches the event",
	"not-open": "the pull request is closed",
	"stale-event": "the pull request has a newer commit than the one that this run is for",
	"checks-pending": "at least one check has not finished",
	"head-moved": "a new commit arrived while the review ran, and it starts its own review",
	"checks-changed": "a check got another result while the review ran, and that result starts its own review",
	"already-reviewed": "this commit was already reviewed with the same check results"
};
const messageOf = (error) => error instanceof Error ? error.message : String(error);
// src/main.ts
process.exitCode = await review({
	env: process.env,
	fetch
});
export {};
