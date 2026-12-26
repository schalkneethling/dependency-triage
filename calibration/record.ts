import { mkdirSync, writeFileSync } from "node:fs";
import {
  anyThresholds,
  findProvider,
  hashOf,
  readItems,
  type Recording,
  recordingFile,
  triageItem,
} from "./items.ts";

// Asks a triage provider about every labelled release note, and records the answers. This is the
// live run of the calibration, and it never runs in CI:
//
//   varlock run -- node calibration/record.ts <provider> <model> --send
//
// Without --send, it only counts the requests.

const [id, model, flag] = process.argv.slice(2);
const provider = findProvider(id, model);
const items = readItems();

// A retry is a request too, so a provider that fails cannot make this run send more than this.
const MAX_REQUESTS = Math.ceil(items.length * 1.1);
const MAX_IN_FLIGHT = 5;
const isLive = flag === "--send";
const key = isLive ? process.env[`${id!.toUpperCase()}_API_KEY`] : "dry-run";
if (!key) {
  throw new Error(`${id!.toUpperCase()}_API_KEY is empty.`);
}

const recordings: Recording[] = [];
let requests = 0;
let characters = 0;
let tokens = 0;

async function record(item: (typeof items)[number]) {
  const send: typeof fetch = async (url, init) => {
    const body = init!.body as string;
    if (requests >= MAX_REQUESTS) {
      throw new Error(`the run reached its limit of ${MAX_REQUESTS} requests`);
    }
    requests++;
    characters += body.length;
    if (!isLive) {
      return new Response("", { status: 422 });
    }
    const response = await fetch(url, init);
    if (response.ok) {
      const request = hashOf(body);
      recordings.push({ id: item.id, request, response: await response.clone().json() });
    }
    return response;
  };
  const {
    items: triaged,
    notes,
    tokens: used,
  } = await triageItem(item, {
    provider,
    key: key!,
    fetch: send,
    thresholds: anyThresholds,
  });
  tokens += used.input;
  if (isLive && triaged.length === 0) {
    throw new Error(`${item.id}: ${notes.join(" ")}`);
  }
}

const queue = [...items];
// The first item goes alone, so a key that does not work costs one request.
await record(queue.shift()!);
await Promise.all(
  Array.from({ length: MAX_IN_FLIGHT }, async () => {
    for (let item = queue.shift(); item; item = queue.shift()) {
      await record(item);
    }
  }),
);

console.log(`${items.length} items, ${requests} requests, ${characters} characters`);
if (isLive) {
  const byId = new Map(recordings.map((recording) => [recording.id, recording]));
  const lines = items.map((item) => `${JSON.stringify(byId.get(item.id))}\n`);
  const file = new URL(recordingFile(provider.id, provider.model), import.meta.url);
  mkdirSync(new URL(".", file), { recursive: true });
  writeFileSync(file, lines.join(""));
  console.log(`${tokens} input tokens, recorded in ${recordingFile(provider.id, provider.model)}`);
}
