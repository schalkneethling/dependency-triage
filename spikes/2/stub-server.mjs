// A local stand-in for POST /v1/systemone, used only by probe.test.mjs.
//
// It answers with the shapes the saved Decisions API reference shows
// (raw-subq/endpoints_decisions-api.md, "Response" and "Errors"): a success
// body { model, answers, usage }, and an error body { detail: { error_type,
// message } }. The docs do not show the body for 401 or for an empty `state`,
// so those `error_type` values start with "stub_" to mark them as invented.
// The probabilities are made up and vary per request; they say nothing about
// Snap.

import { createServer } from "node:http";
import { createHash } from "node:crypto";

const MAX_QUESTIONS = 256;

// A repeatable number in [0, 1) from a string.
function unit(seed) {
  return createHash("sha256").update(seed).digest().readUInt32BE(0) / 2 ** 32;
}

function answer(name, question, seed) {
  if (question.type === "noul") return { type: "noul", noul: Math.round(unit(`${seed}:${name}`) * 1000) / 1000 };
  const options = Object.keys(question.criteria);
  const weights = options.map((option) => 0.05 + unit(`${seed}:${name}:${option}`));
  const total = weights.reduce((a, b) => a + b, 0);
  const probabilities = Object.fromEntries(options.map((option, i) => [option, Math.round((weights[i] / total) * 1000) / 1000]));
  const choice = options.reduce((best, option) => (probabilities[option] > probabilities[best] ? option : best));
  // Stub only: confidence slightly below the top probability.
  return { type: "choice", choice, probabilities, confidence: Math.round(probabilities[choice] * 900) / 1000 };
}

const error = (status, error_type, message) => ({ status, body: { detail: { error_type, message } } });

function decide(request, { apiKey, count }) {
  if (request.headers.authorization !== `Bearer ${apiKey}`) return error(401, "stub_unauthorized", "stub: invalid API key");
  const body = request.body;
  const questions = body?.questions ?? {};
  const names = Object.keys(questions);
  if (names.length < 1 || names.length > MAX_QUESTIONS) {
    return error(422, "validation_error", `stub: questions must hold 1 to ${MAX_QUESTIONS} entries, got ${names.length}`);
  }
  if (body.state === "") return error(422, "stub_empty_state", "stub: empty state (the real answer is not documented)");
  const seed = `${JSON.stringify(body)}#${count}`;
  return {
    status: 200,
    body: {
      model: body.model,
      answers: Object.fromEntries(names.map((name) => [name, answer(name, questions[name], seed)])),
      usage: { input_tokens: Math.ceil(request.raw.length / 4), output_tokens: 0 },
    },
  };
}

// `faults` maps a 1-based request number to { status, body } and overrides
// the normal answer for that request.
export async function startStub({ apiKey, faults = new Map() } = {}) {
  const received = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      let body = null;
      try {
        body = JSON.parse(raw);
      } catch {}
      const request = { method: req.method, url: req.url, headers: req.headers, body, raw };
      received.push(request);
      const count = received.length;
      let result;
      if (req.method !== "POST" || req.url !== "/v1/systemone") result = error(404, "stub_not_found", `stub: no route for ${req.method} ${req.url}`);
      else result = faults.get(count) ?? decide(request, { apiKey, count });
      res.writeHead(result.status, { "content-type": "application/json", "x-request-id": `stub-${count}` });
      res.end(JSON.stringify(result.body));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    received,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
