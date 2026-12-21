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
		const { number, head } = found.pull;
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
		const result = readiness(checks);
		outputs.readiness = result.value;
		outputs.reviewed = "true";
		summary.push(readinessLine(result), ...checkLists(checks ?? []));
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
	"stale-event": "the event is for an older commit than the pull request's head",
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
