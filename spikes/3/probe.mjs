#!/usr/bin/env node
// Issue 3 probe: a plain-`fetch` Messages API tool loop with structured
// findings on Claude Haiku 5.5 and Claude Sonnet 5.5.
//
// Usage (see docs/spikes/3-messages-tool-loop.md, "Owner steps"):
//   node spikes/3/probe.mjs                      print the plan and worst-case cost, send nothing
//   node spikes/3/probe.mjs --live               send to api.anthropic.com (reads ANTHROPIC_API_KEY)
//   node spikes/3/probe.mjs --base-url http://127.0.0.1:PORT   send to a local stub
// Options:
//   --only <steps>     comma-separated subset of: models, invalid-key, haiku-loop, sonnet-loop, sonnet-forced-tool-choice
//   --record-dir <dir> where request and response pairs go (default tests/fixtures/recorded/anthropic)
//   --show-body        print the first request body of each loop in full

import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { mkdir, writeFile } from "node:fs/promises";

import { createBudget } from "./budget.mjs";
import { createClient } from "./client.mjs";
import {
  DEFAULT_BASE_URL,
  EFFORT,
  FORCED_CHOICE_CAPS,
  INVALID_KEY,
  INVALID_KEY_CAPS,
  LOOP_CAPS,
  MODELS,
  PRICES,
} from "./config.mjs";
import { formatDollars, worstCaseCost } from "./cost.mjs";
import { FINDINGS_FORMAT } from "./findings.mjs";
import { buildRequestBody, runToolLoop } from "./loop.mjs";
import { createRecorder } from "./recorder.mjs";
import { buildUserMessage, FILE_LIST, FIXTURE_ROOT, ITEMS, RELEASE_NOTES, SYSTEM_PROMPT } from "./scenario.mjs";
import { createTools } from "./tools.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const DEFAULT_RECORD_DIR = path.join(REPO_ROOT, "tests", "fixtures", "recorded", "anthropic");

const LOOKUP_CAPS = {
  maxRequests: 1,
  maxTokensPerRequest: 0,
  inputCeilingPerRequest: 0,
  inputOverheadReserve: 0,
  maxInputTokens: 0,
  maxOutputTokens: 0,
  maxRetries: 0,
};

/** Every step the probe can run, in the order it runs them. */
export const STEPS = [
  { name: "models", models: [MODELS.haiku, MODELS.sonnet], caps: LOOKUP_CAPS, billable: false },
  { name: "invalid-key", models: [MODELS.haiku], caps: INVALID_KEY_CAPS, billable: true },
  { name: "haiku-loop", models: [MODELS.haiku], caps: LOOP_CAPS, billable: true },
  { name: "sonnet-loop", models: [MODELS.sonnet], caps: LOOP_CAPS, billable: true },
  { name: "sonnet-forced-tool-choice", models: [MODELS.sonnet], caps: FORCED_CHOICE_CAPS, billable: true },
];

/** @param {typeof STEPS} steps */
export function planCost(steps) {
  const perModel = {};
  let total = 0;
  const rows = [];
  for (const step of steps) {
    for (const model of step.models) {
      const cost = step.billable ? worstCaseCost({ model, caps: step.caps }, PRICES).dollars : 0;
      total += cost;
      perModel[model] ??= { requests: 0, billableRequests: 0, dollars: 0 };
      perModel[model].requests += step.caps.maxRequests;
      if (step.billable) perModel[model].billableRequests += step.caps.maxRequests;
      perModel[model].dollars += cost;
      rows.push({ step: step.name, model, maxRequests: step.caps.maxRequests, dollars: cost });
    }
  }
  return { rows, perModel, total };
}

function firstLoopBody(model) {
  return buildRequestBody({
    model,
    maxTokens: LOOP_CAPS.maxTokensPerRequest,
    effort: EFFORT[model],
    system: SYSTEM_PROMPT,
    tools: createTools({ root: FIXTURE_ROOT, fileList: FILE_LIST, releaseNotes: RELEASE_NOTES }).definitions,
    messages: [{ role: "user", content: buildUserMessage() }],
    outputFormat: FINDINGS_FORMAT,
  });
}

function printPlan(steps, { baseUrl, recordDir, showBody, log }) {
  const { rows, perModel, total } = planCost(steps);
  log(`Issue 3 probe. Target: ${baseUrl}. Recordings: ${recordDir}`);
  log(`Caps per loop: ${LOOP_CAPS.maxRequests} requests (retries included), max_tokens ${LOOP_CAPS.maxTokensPerRequest}, ` +
    `input ceiling ${LOOP_CAPS.inputCeilingPerRequest} tokens per request, ${LOOP_CAPS.maxInputTokens} input and ${LOOP_CAPS.maxOutputTokens} output tokens per loop.`);
  log("Steps:");
  for (const row of rows) {
    log(`  ${row.step.padEnd(26)} ${row.model.padEnd(18)} at most ${row.maxRequests} request(s)  worst case ${formatDollars(row.dollars)}`);
  }
  for (const [model, entry] of Object.entries(perModel)) {
    log(`  ${model}: at most ${entry.requests} requests (${entry.billableRequests} Messages requests), worst case ${formatDollars(entry.dollars)}`);
  }
  log(`Worst-case cost for the whole run: ${formatDollars(total)} (every input token priced as a 5-minute cache write).`);
  for (const step of steps.filter((entry) => entry.name.endsWith("-loop"))) {
    const body = firstLoopBody(step.models[0]);
    const json = JSON.stringify(body);
    log(`First ${step.name} request: ${Buffer.byteLength(json)} bytes; fields ${Object.keys(body).join(", ")}; ` +
      `output_config ${JSON.stringify({ effort: body.output_config.effort, format: "<findings json_schema>" })}`);
    if (showBody) log(JSON.stringify(body, null, 2));
  }
  return total;
}

function isLoopback(url) {
  const { hostname } = new URL(url);
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]";
}

/**
 * @param {string[]} argv
 * @param {{ env?: NodeJS.ProcessEnv, log?: (line: string) => void, clientOptions?: object }} [io]
 */
export async function main(argv, { env = process.env, log = console.log, clientOptions = {} } = {}) {
  const { values } = parseArgs({
    args: argv,
    options: {
      live: { type: "boolean", default: false },
      "base-url": { type: "string" },
      "record-dir": { type: "string" },
      only: { type: "string" },
      "show-body": { type: "boolean", default: false },
    },
  });
  const baseUrl = values["base-url"] ?? DEFAULT_BASE_URL;
  const recordDir = path.resolve(values["record-dir"] ?? DEFAULT_RECORD_DIR);
  const wanted = values.only ? new Set(values.only.split(",").map((name) => name.trim())) : null;
  if (wanted) {
    const unknown = [...wanted].filter((name) => !STEPS.some((step) => step.name === name));
    if (unknown.length) {
      log(`Unknown step(s): ${unknown.join(", ")}`);
      return 2;
    }
  }
  const steps = STEPS.filter((step) => !wanted || wanted.has(step.name));

  printPlan(steps, { baseUrl, recordDir, showBody: values["show-body"], log });

  if (!isLoopback(baseUrl) && !values.live) {
    log("Dry run: nothing was sent. Add --live to send these requests.");
    return 0;
  }
  const apiKey = env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    log("ANTHROPIC_API_KEY is not set. Nothing was sent.");
    return 2;
  }

  const recorder = createRecorder({ dir: recordDir, secrets: [apiKey, INVALID_KEY] });
  const client = createClient({ baseUrl, apiKey, recorder, ...clientOptions });
  const summary = { ranAt: new Date().toISOString(), baseUrl, steps: {} };

  for (const step of steps) {
    log(`Running ${step.name}...`);
    if (step.name === "models") {
      summary.steps.models = {};
      for (const model of step.models) {
        const result = await client.send({
          label: `models-${model}`,
          method: "GET",
          path: `/v1/models/${model}`,
          budget: createBudget(step.caps, { billable: false }),
        });
        summary.steps.models[model] = {
          status: result.status ?? null,
          max_input_tokens: result.body?.max_input_tokens ?? null,
          max_tokens: result.body?.max_tokens ?? null,
          error: result.ok ? null : (result.body?.error ?? result.networkError ?? result.blocked),
        };
      }
      const refused = Object.entries(summary.steps.models).filter(([, entry]) => [401, 403, 404].includes(entry.status));
      if (refused.length) {
        summary.stoppedEarly = `model lookup refused: ${refused.map(([model, entry]) => `${model} ${entry.status}`).join(", ")}`;
        log(`Stopping before any billable request: ${summary.stoppedEarly}`);
        break;
      }
      continue;
    }

    if (step.name === "invalid-key") {
      const model = step.models[0];
      const result = await client.send({
        label: "invalid-key",
        path: "/v1/messages",
        body: { model, max_tokens: INVALID_KEY_CAPS.maxTokensPerRequest, messages: [{ role: "user", content: "ping" }] },
        budget: createBudget(step.caps),
        apiKeyOverride: INVALID_KEY,
      });
      summary.steps["invalid-key"] = {
        status: result.status ?? null,
        body: result.body ?? null,
        retryAfterPresent: result.attempts?.[0]?.retryAfter !== null && result.attempts?.[0]?.retryAfter !== undefined,
        retryAfter: result.attempts?.[0]?.retryAfter ?? null,
        requestId: result.headers?.["request-id"] ?? null,
      };
      continue;
    }

    if (step.name.endsWith("-loop")) {
      const model = step.models[0];
      const tools = createTools({ root: FIXTURE_ROOT, fileList: FILE_LIST, releaseNotes: RELEASE_NOTES });
      summary.steps[step.name] = await runToolLoop({
        client,
        budget: createBudget(step.caps),
        label: `loop-${model}`,
        model,
        effort: EFFORT[model],
        system: SYSTEM_PROMPT,
        tools,
        userText: buildUserMessage(),
        itemIds: ITEMS.map((item) => item.id),
        outputFormat: FINDINGS_FORMAT,
      });
      continue;
    }

    if (step.name === "sonnet-forced-tool-choice") {
      const model = step.models[0];
      const tools = createTools({ root: FIXTURE_ROOT, fileList: FILE_LIST, releaseNotes: RELEASE_NOTES });
      // The loop's first request without `output_config.format`, plus a
      // forced `tool_choice`, so a 400 can only come from `tool_choice`.
      const body = {
        ...buildRequestBody({
          model,
          maxTokens: FORCED_CHOICE_CAPS.maxTokensPerRequest,
          effort: EFFORT[model],
          system: SYSTEM_PROMPT,
          tools: tools.definitions,
          messages: [{ role: "user", content: buildUserMessage() }],
        }),
        tool_choice: { type: "tool", name: "read_release_notes" },
      };
      const result = await client.send({ label: `forced-tool-choice-${model}`, path: "/v1/messages", body, budget: createBudget(step.caps) });
      summary.steps[step.name] = {
        status: result.status ?? null,
        body: result.ok ? { stop_reason: result.body.stop_reason, content: result.body.content } : (result.body ?? result.blocked ?? result.networkError),
      };
    }
  }

  await mkdir(recordDir, { recursive: true });
  const summaryFile = path.join(recordDir, "summary.json");
  let summaryText = JSON.stringify(summary, null, 2);
  for (const secret of [apiKey, INVALID_KEY]) {
    summaryText = summaryText.split(secret).join("[REDACTED]");
  }
  await writeFile(summaryFile, `${summaryText}\n`);
  log(`Wrote ${recorder.written.length} recorded exchange(s) and ${summaryFile}.`);
  log(summaryText);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
