// A local stand-in for the Messages API, so the probe's loop logic is proven
// before anyone spends money. Response shapes follow the saved docs:
// - message: prompt-caching doc's pre-warm example (id, type, role, content,
//   model, stop_reason, stop_sequence, usage with cache fields);
// - refusal: `stop_details` with `type`, `category`, `explanation` (claude-api
//   skill, python/claude-api/README.md "Structured Stop Details");
// - errors: `{ type: "error", error: { type, message }, request_id }`
//   (skill, shared/error-codes.md);
// - the forced `tool_choice` 400 message, quoted from the same file;
// - model lookup: `max_input_tokens`, `max_tokens` (skill, shared/models.md).
// Response bodies here are illustrative; only a live run shows the real ones.

import { createServer } from "node:http";

let counter = 0;
const nextId = (prefix) => `${prefix}_stub${String(++counter).padStart(4, "0")}`;

export function usage({ input = 50, output = 40, creation = 0, read = 0 } = {}) {
  return {
    input_tokens: input,
    cache_creation_input_tokens: creation,
    cache_read_input_tokens: read,
    output_tokens: output,
  };
}

export function message({ model, content, stopReason, usage: tokens = usage(), stopDetails = null }) {
  return {
    status: 200,
    body: {
      id: nextId("msg"),
      type: "message",
      role: "assistant",
      model,
      content,
      stop_reason: stopReason,
      stop_sequence: null,
      stop_details: stopDetails,
      usage: tokens,
    },
  };
}

export function errorResponse(status, type, text, headers = {}) {
  return { status, headers, body: { type: "error", error: { type, message: text }, request_id: nextId("req") } };
}

export const FORCED_CHOICE_MESSAGE = 'tool_choice: type "tool" and "any" are not supported for this model.';

/**
 * @param {{
 *   scripts?: Record<string, Array<object | ((request: object) => object)>>,
 *   forcedChoiceRejected?: string[],
 *   invalidKey?: string,
 * }} options
 *   `scripts` maps a model ID to the responses its Messages requests get, in order.
 */
export async function startStub({ scripts = {}, forcedChoiceRejected = [], invalidKey = "sk-invalid" } = {}) {
  const queues = Object.fromEntries(Object.entries(scripts).map(([model, list]) => [model, [...list]]));
  const received = [];

  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : null;
    const entry = { method: req.method, url: req.url, headers: req.headers, body };
    received.push(entry);

    const reply = ({ status, headers = {}, body: payload }) => {
      res.writeHead(status, { "content-type": "application/json", "request-id": nextId("req"), ...headers });
      res.end(JSON.stringify(payload));
    };

    if (req.headers["x-api-key"] === invalidKey) {
      return reply(errorResponse(401, "authentication_error", "invalid x-api-key"));
    }
    const modelMatch = req.method === "GET" && req.url.match(/^\/v1\/models\/([^/]+)$/);
    if (modelMatch) {
      return reply({
        status: 200,
        body: { type: "model", id: modelMatch[1], display_name: modelMatch[1], created_at: "2026-01-01T00:00:00Z", max_input_tokens: 1_000_000, max_tokens: 128_000 },
      });
    }
    if (req.method !== "POST" || req.url !== "/v1/messages") {
      return reply(errorResponse(404, "not_found_error", `no route ${req.method} ${req.url}`));
    }
    if (["any", "tool"].includes(body.tool_choice?.type) && forcedChoiceRejected.includes(body.model)) {
      return reply(errorResponse(400, "invalid_request_error", FORCED_CHOICE_MESSAGE));
    }
    const queue = queues[body.model];
    if (!queue || queue.length === 0) {
      return reply(errorResponse(500, "api_error", `stub has no scripted response left for ${body.model}`));
    }
    const next = queue.shift();
    return reply(typeof next === "function" ? next(entry) : next);
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = /** @type {import("node:net").AddressInfo} */ (server.address());
  return {
    url: `http://127.0.0.1:${port}`,
    received,
    remaining: (model) => queues[model]?.length ?? 0,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
