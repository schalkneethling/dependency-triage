// Writes every request and response pair to disk as JSON, with credentials
// removed. The probe never holds a reference to the unredacted headers after
// sending, so the recorder is the only place that decides what is kept.

import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

// Request headers that carry a credential. Response headers whose name holds
// "organization" are also dropped, because they identify the owner's account.
const SECRET_HEADERS = new Set(["x-api-key", "authorization", "cookie", "set-cookie"]);
export const REDACTED = "[REDACTED]";

/** @param {Record<string, string>} headers */
export function redactHeaders(headers) {
  /** @type {Record<string, string>} */
  const kept = {};
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (SECRET_HEADERS.has(lower) || lower.includes("organization")) {
      kept[lower] = REDACTED;
    } else {
      kept[lower] = value;
    }
  }
  return kept;
}

/**
 * @param {{ dir: string, secrets: string[] }} options
 *   `secrets` are strings that must never reach disk (the API keys in use).
 *   Any occurrence left after header redaction is replaced, and counted, so a
 *   test can prove that a key echoed back in a body is still removed.
 */
export function createRecorder({ dir, secrets }) {
  const counters = new Map();
  const written = [];
  let scrubbed = 0;

  return {
    dir,
    written,
    get scrubbed() {
      return scrubbed;
    },
    /**
     * @param {string} label  folder name, for example `loop-claude-haiku-5-5`
     * @param {{ request: object, response: object, meta?: object }} exchange
     */
    async record(label, exchange) {
      const sequence = (counters.get(label) ?? 0) + 1;
      counters.set(label, sequence);
      let text = JSON.stringify(
        { label, sequence, recordedAt: new Date().toISOString(), ...exchange },
        null,
        2,
      );
      for (const secret of secrets) {
        if (secret && text.includes(secret)) {
          scrubbed += text.split(secret).length - 1;
          text = text.split(secret).join(REDACTED);
        }
      }
      const folder = path.join(dir, label);
      await mkdir(folder, { recursive: true });
      const file = path.join(folder, `${String(sequence).padStart(2, "0")}.json`);
      await writeFile(file, `${text}\n`);
      written.push(file);
      return file;
    },
  };
}
