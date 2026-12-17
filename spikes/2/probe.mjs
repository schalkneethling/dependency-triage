#!/usr/bin/env node
// Spike #2 probe: sends the release-note question set to SubQ Snap, records
// every request and response without the key, and analyzes the recordings.
//
// Without --send it is a dry run: it prints the plan and the worst-case cost
// and sends nothing. Run `node spikes/2/probe.mjs --help` for the flags.
//
// Sources for every wire detail (saved under raw-subq/ in the research):
//   endpoint, auth header, body fields, limits, errors  endpoints_decisions-api.md
//   "retry 429 and 5xx with backoff; fix 400 or 422"     using-the-api_make-a-decision.md
//   no Retry-After on model-level 429                    using-the-api_rate-limits.md
//   529 is "overloaded"; retryable set                   decisions-api.md, pr-triage src/providers/subq.ts
//   3 characters per token as a conservative estimate    pr-triage src/limits.ts

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { analyze, formatReport } from "./analyze.mjs";
import { buildPlan, loadItems } from "./questions.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_RECORD_DIR = path.resolve(HERE, "../../tests/fixtures/recorded/snap");
export const DEFAULT_BASE_URL = "https://api.subq.ai/v1";
const RETRYABLE = new Set([429, 500, 502, 503, 504, 529]);
const CHARS_PER_TOKEN = 3;
// Spare attempts so a few 429 or 5xx retries do not push the last planned
// requests past the default cap.
const RETRY_HEADROOM = 10;

// The saved docs disagree on Snap 1.3's price, so the probe prints every reading.
export const PRICE_READINGS = [
  { name: "free", usdPerMillionInput: 0, source: "Models page (Snap 1.3: text input Free) and subq.ai/pricing (free for a limited time)" },
  { name: "$0.04 per 1M", usdPerMillionInput: 0.04, source: "Release notes, Dec 7 2026, and the Snap 1.3 blog post (text input stays at $0.04 per 1M)" },
];

const HELP = `Usage: node spikes/2/probe.mjs [--send] [options]

Without --send the probe prints the plan and the worst-case cost and sends nothing.

  --send                   Send the requests. Needs SUBQ_API_KEY in the environment.
  --phases <list>          Comma-separated phases: labelled,repeat,granularity,invalid (default: all)
  --max-requests <n>       Hard cap on HTTP attempts, retries included (default: plan size + 10)
  --max-input-tokens <n>   Stop before an attempt whose estimate would pass this total (default: 2x the plan estimate)
  --attempts <n>           Attempts per request for 429 and 5xx answers (default: 3)
  --backoff-ms <n>         Base backoff delay in milliseconds (default: 1000)
  --base-url <url>         API base URL (default: ${DEFAULT_BASE_URL})
  --record-dir <path>      Folder for recordings (default: tests/fixtures/recorded/snap)
  --help                   Show this help
`;

export const estimateTokens = (body) => Math.ceil(JSON.stringify(body).length / CHARS_PER_TOKEN);
const usd = (tokens, perMillion) => (tokens / 1_000_000) * perMillion;

function parseCli(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      send: { type: "boolean", default: false },
      phases: { type: "string" },
      "max-requests": { type: "string" },
      "max-input-tokens": { type: "string" },
      attempts: { type: "string", default: "3" },
      "backoff-ms": { type: "string", default: "1000" },
      "base-url": { type: "string", default: DEFAULT_BASE_URL },
      "record-dir": { type: "string", default: DEFAULT_RECORD_DIR },
      help: { type: "boolean", default: false },
    },
  });
  const int = (name, fallback) => {
    const raw = values[name];
    if (raw === undefined) return fallback;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 0) throw new Error(`--${name} must be a whole number, got "${raw}"`);
    return n;
  };
  return { values, int };
}

function scrub(text, secrets) {
  let out = text;
  for (const secret of secrets) if (secret) out = out.split(secret).join("[removed]");
  return out;
}

export async function run(argv, { env = process.env, log = console.log, sleep } = {}) {
  const { values, int } = parseCli(argv);
  if (values.help) {
    log(HELP);
    return 0;
  }
  const wait = sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const data = loadItems();
  const fullPlan = buildPlan(data);
  const phases = values.phases ? values.phases.split(",").map((p) => p.trim()) : null;
  const known = new Set(fullPlan.map((step) => step.phase));
  for (const phase of phases ?? []) if (!known.has(phase)) throw new Error(`Unknown phase "${phase}". Known: ${[...known].join(", ")}`);
  const plan = phases ? fullPlan.filter((step) => phases.includes(step.phase)) : fullPlan;

  const estimates = plan.map((step) => estimateTokens(step.body));
  const planTokens = estimates.reduce((a, b) => a + b, 0);
  const largest = Math.max(...estimates);
  const maxRequests = int("max-requests", plan.length + RETRY_HEADROOM);
  const maxInputTokens = int("max-input-tokens", planTokens * 2);
  const attempts = Math.max(1, int("attempts", 3));
  const backoffMs = int("backoff-ms", 1000);
  const worstTokens = Math.min(maxRequests * largest, maxInputTokens + largest);

  const counts = {};
  for (const step of plan) counts[step.phase] = (counts[step.phase] ?? 0) + 1;
  log("Spike #2 probe: SubQ Snap on release-note items");
  log(`Endpoint: POST ${values["base-url"]}/systemone  model ${plan[0]?.body.model}`);
  log(`Planned requests: ${plan.length} (${Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(", ")})`);
  log(`Request cap: ${maxRequests} HTTP attempts, retries included (up to ${attempts} attempts per request on 429 and 5xx)`);
  log(`Estimated input tokens for the plan: ${planTokens} (largest request ${largest}; estimate is characters / ${CHARS_PER_TOKEN})`);
  log(`Input-token cap: ${maxInputTokens}. Worst case at the caps: ${worstTokens} input tokens.`);
  for (const price of PRICE_READINGS) {
    log(`Cost if the price is ${price.name}: plan $${usd(planTokens, price.usdPerMillionInput).toFixed(6)}, worst case $${usd(worstTokens, price.usdPerMillionInput).toFixed(6)}  [${price.source}]`);
  }
  log("Output tokens are free under every reading (Decisions API reference: output_tokens is always 0).");

  if (!values.send) {
    log("Dry run: nothing was sent. Add --send to send.");
    return 0;
  }
  const apiKey = env.SUBQ_API_KEY ?? "";
  if (!apiKey) {
    log("SUBQ_API_KEY is empty. Run the probe through `varlock run` (see docs/spikes/2-snap.md, Owner steps).");
    return 1;
  }

  const runId = new Date().toISOString().replace(/[:.]/g, "-");
  const runDir = path.resolve(values["record-dir"], runId);
  mkdirSync(runDir, { recursive: true });
  const secrets = [apiKey, ...plan.map((step) => step.keyOverride).filter(Boolean)];
  const write = (name, value) => writeFileSync(path.join(runDir, name), `${scrub(JSON.stringify(value, null, 2), secrets)}\n`);
  log(`Recording to ${runDir}`);
  log("Sending now.");

  let sent = 0;
  let reportedTokens = 0;
  let estimatedSpent = 0;
  let stop = null;
  const url = `${values["base-url"]}/systemone`;

  outer: for (const [index, step] of plan.entries()) {
    for (let attempt = 1; attempt <= attempts; attempt++) {
      if (sent >= maxRequests) {
        stop = { reason: "request-cap", message: `Stopped at the request cap of ${maxRequests} before ${step.label}.` };
        break outer;
      }
      if (Math.max(reportedTokens, estimatedSpent) + estimates[index] > maxInputTokens) {
        stop = { reason: "token-cap", message: `Stopped at the input-token cap of ${maxInputTokens} before ${step.label}.` };
        break outer;
      }
      sent++;
      estimatedSpent += estimates[index];
      const key = step.keyOverride ?? apiKey;
      const started = Date.now();
      let status = null;
      let responseBody = null;
      let responseHeaders = {};
      let networkError = null;
      try {
        const response = await fetch(url, {
          method: "POST",
          headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
          body: JSON.stringify(step.body),
        });
        status = response.status;
        for (const name of ["content-type", "x-request-id", "retry-after"]) {
          const value = response.headers.get(name);
          if (value !== null) responseHeaders[name] = value;
        }
        const text = await response.text();
        try {
          responseBody = JSON.parse(text);
        } catch {
          responseBody = { unparsedText: text };
        }
      } catch (error) {
        networkError = String(error?.cause?.message ?? error?.message ?? error);
      }
      const tokens = responseBody?.usage?.input_tokens;
      if (status === 200 && Number.isFinite(tokens)) reportedTokens += tokens;

      const file = `${String(sent).padStart(3, "0")}-${step.phase}-${step.label}-a${attempt}.json`;
      write(file, {
        sequence: sent,
        phase: step.phase,
        mode: step.mode ?? null,
        round: step.round ?? null,
        label: step.label,
        itemIds: step.itemIds,
        attempt,
        request: {
          method: "POST",
          url,
          headers: { authorization: "[removed]", "content-type": "application/json" },
          keyKind: step.keyOverride ? "deliberately invalid key" : "owner key",
          estimatedInputTokens: estimates[index],
          body: step.body,
        },
        response: { status, headers: responseHeaders, body: responseBody, networkError },
        durationMs: Date.now() - started,
      });
      log(`sent ${sent}: ${step.phase} ${step.label} attempt ${attempt} -> ${status ?? networkError}`);

      if (status !== null && status >= 200 && status < 300) continue outer;
      const retryable = status === null || RETRYABLE.has(status);
      if (retryable && attempt < attempts) {
        await wait(Math.random() * Math.min(60_000, backoffMs * 2 ** (attempt - 1)));
        continue;
      }
      if (step.phase === "invalid") continue outer;
      stop = {
        reason: "error",
        message: `Stopped: ${step.label} answered ${status ?? networkError}${retryable ? " after every attempt" : ", which a retry cannot fix"}.`,
      };
      break outer;
    }
  }

  const summary = analyze(runDir, { data });
  const meta = {
    runId,
    model: plan[0]?.body.model,
    baseUrl: values["base-url"],
    phases: phases ?? [...known],
    planned: plan.length,
    sent,
    maxRequests,
    maxInputTokens,
    estimatedPlanTokens: planTokens,
    reportedInputTokens: reportedTokens,
    stop,
  };
  write("run.json", meta);
  write("summary.json", summary);
  log("");
  log(formatReport(summary));
  if (stop) {
    log(stop.message);
    return stop.reason === "error" ? 1 : 2;
  }
  log(`Done: ${sent} HTTP attempts, ${reportedTokens} reported input tokens.`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      console.error(error.message);
      process.exit(1);
    },
  );
}
