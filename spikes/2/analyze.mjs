#!/usr/bin/env node
// Turns one recorded run into the numbers issue #2 asks for. It reads only the
// recordings, so the owner can rerun it without sending anything:
//
//   node spikes/2/analyze.mjs tests/fixtures/recorded/snap/<run-id> [--charge-usd <amount>]
//
// Answer shapes come from the Decisions API reference, "Response": a noul
// answer is { type, noul }; a choice answer is { type, choice, probabilities,
// confidence }; usage is { input_tokens, output_tokens }.

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { CHOICE_NAMES, NOUL_NAMES, loadItems } from "./questions.mjs";

const EPSILON = 1e-6;
const COUNTED_PHASES = new Set(["labelled", "repeat", "granularity"]);

export function stats(values) {
  const n = values.length;
  if (n === 0) return { n, min: null, max: null, mean: null, sd: null, range: null };
  const mean = values.reduce((a, b) => a + b, 0) / n;
  // Sample standard deviation (divides by n - 1); 0 for a single value.
  const sd = n > 1 ? Math.sqrt(values.reduce((a, v) => a + (v - mean) ** 2, 0) / (n - 1)) : 0;
  const min = Math.min(...values);
  const max = Math.max(...values);
  return { n, min, max, mean, sd, range: max - min };
}

export function readRecordings(runDir) {
  return readdirSync(runDir)
    .filter((name) => /^\d{3}-.*\.json$/.test(name))
    .sort()
    .map((name) => JSON.parse(readFileSync(path.join(runDir, name), "utf8")));
}

// One row per (recording, item, question), with batched keys `i<n>_<name>`
// mapped back to the item at position n.
function answerRows(recording) {
  const answers = recording.response.body?.answers;
  if (recording.response.status !== 200 || !answers) return [];
  return Object.entries(answers).flatMap(([key, answer]) => {
    const batched = /^i(\d+)_(.+)$/.exec(key);
    const itemId = batched ? recording.itemIds[Number(batched[1]) - 1] : recording.itemIds[0];
    const question = batched ? batched[2] : key;
    return [{ recording, itemId, question, answer }];
  });
}

const topProbability = (answer) => Math.max(...Object.values(answer.probabilities ?? { none: Number.NaN }));

export function analyze(runDir, { data = loadItems(), chargeUsd = null } = {}) {
  const recordings = readRecordings(runDir);
  const rows = recordings.flatMap(answerRows);
  const itemsById = new Map(data.items.map((item) => [item.id, item]));

  // Requests, statuses, and tokens.
  const statuses = {};
  for (const r of recordings) statuses[r.response.status ?? "network"] = (statuses[r.response.status ?? "network"] ?? 0) + 1;
  const ok = recordings.filter((r) => r.response.status === 200);
  const countedOk = ok.filter((r) => COUNTED_PHASES.has(r.phase));
  const tokensOf = (list) => list.reduce((a, r) => a + (r.response.body?.usage?.input_tokens ?? 0), 0);
  const countedTokens = tokensOf(countedOk);
  const allTokens = tokensOf(ok);
  const tokens = {
    attempts: recordings.length,
    statuses,
    successfulCountedRequests: countedOk.length,
    countedInputTokens: countedTokens,
    allSuccessfulInputTokens: allTokens,
    outputTokens: ok.reduce((a, r) => a + (r.response.body?.usage?.output_tokens ?? 0), 0),
    perRequest: stats(countedOk.map((r) => r.response.body?.usage?.input_tokens ?? 0)),
    costIfFree: 0,
    costAt004: (allTokens / 1_000_000) * 0.04,
    observedUsdPerMillion: chargeUsd === null || allTokens === 0 ? null : (chargeUsd / allTokens) * 1_000_000,
  };

  // Repeat spread: every noul and choice answer for each repeat item.
  const repeatRows = rows.filter((row) => row.recording.phase === "repeat");
  const repeat = {};
  for (const itemId of new Set(repeatRows.map((row) => row.itemId))) {
    const mine = repeatRows.filter((row) => row.itemId === itemId);
    const entry = { noul: {}, choice: {} };
    for (const name of NOUL_NAMES) entry.noul[name] = stats(mine.filter((row) => row.question === name).map((row) => row.answer.noul));
    for (const name of CHOICE_NAMES) {
      const answers = mine.filter((row) => row.question === name).map((row) => row.answer);
      const picks = {};
      for (const a of answers) picks[a.choice] = (picks[a.choice] ?? 0) + 1;
      entry.choice[name] = { picks, confidence: stats(answers.map((a) => a.confidence)), topProbability: stats(answers.map(topProbability)) };
    }
    repeat[itemId] = entry;
  }
  const nouls = Object.values(repeat).flatMap((entry) => Object.values(entry.noul)).filter((s) => s.n > 0);
  const maxRange = nouls.length ? Math.max(...nouls.map((s) => s.range)) : null;
  const maxSd = nouls.length ? Math.max(...nouls.map((s) => s.sd)) : null;
  // The band must hold the widest spread seen, and at least plus or minus two
  // standard deviations of the noisiest question.
  const band = nouls.length ? { maxRange, maxSd, minimumWidth: Math.max(maxRange, 4 * maxSd) } : null;

  // Granularity: `breaking` for the same item alone, with the other four
  // questions, and inside the batch of five.
  const granularityRows = rows.filter((row) => row.recording.phase === "granularity" && row.question === "breaking");
  const granularity = {};
  for (const itemId of new Set(granularityRows.map((row) => row.itemId))) {
    const byMode = {};
    for (const mode of ["alone", "full", "batch"]) {
      byMode[mode] = stats(granularityRows.filter((row) => row.itemId === itemId && row.recording.mode === mode).map((row) => row.answer.noul));
    }
    const withinRanges = Object.values(byMode).map((s) => s.range ?? 0);
    const repeatRange = repeat[itemId]?.noul.breaking.range ?? 0;
    const spread = Math.max(repeatRange, ...withinRanges);
    const diff = (a, b) => (byMode[a].mean === null || byMode[b].mean === null ? null : Math.abs(byMode[a].mean - byMode[b].mean));
    const differences = { fullVsAlone: diff("full", "alone"), batchVsFull: diff("batch", "full"), batchVsAlone: diff("batch", "alone") };
    const moved = Object.fromEntries(Object.entries(differences).map(([k, v]) => [k, v !== null && v > spread]));
    granularity[itemId] = { byMode, spread, differences, moved };
  }
  const items = Object.values(granularity);
  const batchingMoves = items.some((g) => g.moved.batchVsFull || g.moved.batchVsAlone);
  const extraQuestionsMove = items.some((g) => g.moved.fullVsAlone);
  const recommendation = items.length === 0
    ? null
    : batchingMoves
      ? "per-item requests: batching moved `breaking` by more than the repeat spread"
      : "batched requests are safe for `breaking`: batching did not move it by more than the repeat spread";

  // Confidence against the top probability, on every choice answer.
  const confidence = {};
  for (const name of CHOICE_NAMES) {
    const answers = rows.filter((row) => row.question === name).map((row) => row.answer);
    const pairs = answers.map((a) => ({ confidence: a.confidence, top: topProbability(a), choiceIsTop: a.probabilities?.[a.choice] === topProbability(a) }));
    const delta = pairs.map((p) => p.confidence - p.top);
    confidence[name] = {
      answers: pairs.length,
      equal: delta.filter((d) => Math.abs(d) <= EPSILON).length,
      confidenceAbove: delta.filter((d) => d > EPSILON).length,
      confidenceBelow: delta.filter((d) => d < -EPSILON).length,
      delta: stats(delta),
      choiceIsTopProbability: pairs.filter((p) => p.choiceIsTop).length,
      correlation: pearson(pairs.map((p) => p.confidence), pairs.map((p) => p.top)),
    };
  }
  const noulRows = rows.filter((row) => row.answer?.type === "noul");
  const noulKeys = [...new Set(noulRows.flatMap((row) => Object.keys(row.answer)))].sort();
  const noulConfidence = { answers: noulRows.length, withConfidence: noulRows.filter((row) => "confidence" in row.answer).length, keysSeen: noulKeys };

  // Items labelled with two kinds: how `kind` splits.
  const twoKind = {};
  for (const item of data.items.filter((i) => i.labels.kind.length > 1)) {
    twoKind[item.id] = {
      labels: item.labels.kind,
      answers: rows
        .filter((row) => row.itemId === item.id && row.question === "kind")
        .map((row) => ({ phase: row.recording.phase, choice: row.answer.choice, probabilities: row.answer.probabilities, confidence: row.answer.confidence })),
    };
  }

  // Invalid requests: status and error body shape.
  const invalid = {};
  for (const r of recordings.filter((rec) => rec.phase === "invalid")) {
    const body = r.response.body;
    invalid[r.label] = {
      status: r.response.status,
      contentType: r.response.headers?.["content-type"] ?? null,
      topLevelKeys: body ? Object.keys(body).sort() : [],
      detailKeys: body?.detail && typeof body.detail === "object" ? Object.keys(body.detail).sort() : [],
      errorType: body?.detail?.error_type ?? null,
      message: body?.detail?.message ?? null,
      inputTokens: body?.usage?.input_tokens ?? null,
    };
  }

  // Agreement with the hand labels at 0.5. A reading aid, not a threshold.
  const labelledRows = rows.filter((row) => row.recording.phase === "labelled");
  const agreement = {};
  for (const name of [...CHOICE_NAMES, ...NOUL_NAMES]) {
    const mine = labelledRows.filter((row) => row.question === name);
    const misses = [];
    for (const row of mine) {
      const label = itemsById.get(row.itemId)?.labels[name];
      const predicted = row.answer.type === "noul" ? row.answer.noul >= 0.5 : row.answer.choice;
      const hit = Array.isArray(label) ? label.includes(predicted) : label === predicted;
      if (!hit) misses.push({ itemId: row.itemId, label, predicted, value: row.answer.noul ?? row.answer.confidence });
    }
    agreement[name] = { answers: mine.length, agree: mine.length - misses.length, misses };
  }

  return { runDir, tokens, repeat, band, granularity, batchingMoves, extraQuestionsMove, recommendation, confidence, noulConfidence, twoKind, invalid, agreement };
}

function pearson(xs, ys) {
  const n = xs.length;
  if (n < 2) return null;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    sxy += (xs[i] - mx) * (ys[i] - my);
    sxx += (xs[i] - mx) ** 2;
    syy += (ys[i] - my) ** 2;
  }
  return sxx === 0 || syy === 0 ? null : sxy / Math.sqrt(sxx * syy);
}

const f = (n, digits = 3) => (n === null || n === undefined || Number.isNaN(n) ? "n/a" : n.toFixed(digits));

export function formatReport(s) {
  const lines = [];
  lines.push("## Tokens and cost");
  lines.push(`HTTP attempts: ${s.tokens.attempts}; statuses: ${JSON.stringify(s.tokens.statuses)}`);
  lines.push(`Successful counted requests: ${s.tokens.successfulCountedRequests}; their input tokens: ${s.tokens.countedInputTokens}; all successful input tokens: ${s.tokens.allSuccessfulInputTokens}; output tokens: ${s.tokens.outputTokens}`);
  lines.push(`Input tokens per counted request: min ${s.tokens.perRequest.min}, mean ${f(s.tokens.perRequest.mean, 1)}, max ${s.tokens.perRequest.max}`);
  lines.push(`Cost if free: $0. Cost at $0.04 per 1M: $${f(s.tokens.costAt004, 6)}. Observed per 1M: ${s.tokens.observedUsdPerMillion === null ? "not given (pass --charge-usd after reading the bill)" : `$${f(s.tokens.observedUsdPerMillion, 4)}`}`);
  lines.push("");
  lines.push("## Repeat spread (noul)");
  for (const [itemId, entry] of Object.entries(s.repeat)) {
    for (const [name, st] of Object.entries(entry.noul)) {
      lines.push(`${itemId} ${name}: n ${st.n}, min ${f(st.min)}, max ${f(st.max)}, mean ${f(st.mean)}, sd ${f(st.sd, 4)}, range ${f(st.range)}`);
    }
    for (const [name, c] of Object.entries(entry.choice)) {
      lines.push(`${itemId} ${name}: picks ${JSON.stringify(c.picks)}, confidence ${f(c.confidence.min)} to ${f(c.confidence.max)} (sd ${f(c.confidence.sd, 4)})`);
    }
  }
  lines.push(s.band ? `Uncertain band: widest range ${f(s.band.maxRange)}, largest sd ${f(s.band.maxSd, 4)}, minimum band width ${f(s.band.minimumWidth)}` : "Uncertain band: no repeat data");
  lines.push("");
  lines.push("## Granularity (`breaking`)");
  for (const [itemId, g] of Object.entries(s.granularity)) {
    const m = g.byMode;
    lines.push(`${itemId}: alone ${f(m.alone.mean)} (n ${m.alone.n}), full ${f(m.full.mean)} (n ${m.full.n}), batch ${f(m.batch.mean)} (n ${m.batch.n}); spread ${f(g.spread)}; moved ${JSON.stringify(g.moved)}`);
  }
  lines.push(`Recommendation: ${s.recommendation ?? "no granularity data"}${s.extraQuestionsMove ? "; note that adding the other four questions also moved `breaking`" : ""}`);
  lines.push("");
  lines.push("## Confidence against the top probability (choice answers)");
  for (const [name, c] of Object.entries(s.confidence)) {
    lines.push(`${name}: ${c.answers} answers; equal ${c.equal}, confidence above ${c.confidenceAbove}, below ${c.confidenceBelow}; delta mean ${f(c.delta.mean, 4)} (min ${f(c.delta.min, 4)}, max ${f(c.delta.max, 4)}); choice is the top probability in ${c.choiceIsTopProbability}; correlation ${f(c.correlation)}`);
  }
  lines.push(`noul answers: ${s.noulConfidence.answers}; with a confidence field: ${s.noulConfidence.withConfidence}; keys seen: ${s.noulConfidence.keysSeen.join(", ")}`);
  lines.push("");
  lines.push("## Items labelled with two kinds");
  for (const [itemId, t] of Object.entries(s.twoKind)) {
    for (const a of t.answers) lines.push(`${itemId} (${t.labels.join(" + ")}) ${a.phase}: ${a.choice}, confidence ${f(a.confidence)}, ${JSON.stringify(a.probabilities)}`);
  }
  lines.push("");
  lines.push("## Invalid requests");
  for (const [label, v] of Object.entries(s.invalid)) {
    lines.push(`${label}: status ${v.status}; keys ${JSON.stringify(v.topLevelKeys)}; detail keys ${JSON.stringify(v.detailKeys)}; error_type ${v.errorType}; message ${JSON.stringify(v.message)}`);
  }
  lines.push("");
  lines.push("## Agreement with the hand labels at 0.5 (reading aid, not a threshold)");
  for (const [name, a] of Object.entries(s.agreement)) lines.push(`${name}: ${a.agree} of ${a.answers}`);
  return lines.join("\n");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { "charge-usd": { type: "string" } } });
  if (positionals.length !== 1) {
    console.error("Usage: node spikes/2/analyze.mjs <run-dir> [--charge-usd <amount>]");
    process.exit(1);
  }
  const chargeUsd = values["charge-usd"] === undefined ? null : Number(values["charge-usd"]);
  if (chargeUsd !== null && !Number.isFinite(chargeUsd)) {
    console.error(`--charge-usd must be a number, got "${values["charge-usd"]}"`);
    process.exit(1);
  }
  console.log(formatReport(analyze(path.resolve(positionals[0]), { chargeUsd })));
}
