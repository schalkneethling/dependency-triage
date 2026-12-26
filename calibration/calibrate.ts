import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { findProvider, readItems, readRecordings, replay, reportFile } from "./items.ts";
import { renderReport } from "./report.ts";
import { chooseThresholds, measure } from "./thresholds.ts";

// Chooses the thresholds of a model from its recorded answers, and reports how they do on the
// held-out notes. It sends nothing:
//
//   node calibration/calibrate.ts <provider> <model> --write
//
// Without --write, it only prints the report.

const [id, model, flag] = process.argv.slice(2);
const provider = findProvider(id, model);
const items = readItems();
const recordings = readRecordings(provider.id, provider.model);

const { thresholds, unreached } = chooseThresholds(await replay(items, { provider, recordings }));
const outcomes = await replay(items, { provider, recordings, thresholds });
const date = new Date().toISOString().slice(0, 10);
const report = renderReport({
  provider: provider.id,
  model: provider.model,
  date,
  items: items.length,
  thresholds,
  unreached,
  measurements: measure(outcomes, thresholds),
});
console.log(report);

if (flag === "--write") {
  const file = new URL("../src/thresholds.json", import.meta.url);
  const all = JSON.parse(readFileSync(file, "utf8"));
  all[provider.id] = {
    ...all[provider.id],
    [provider.model]: { date, items: items.length, ...thresholds },
  };
  writeFileSync(file, `${JSON.stringify(all, null, 2)}\n`);
  const page = new URL(reportFile(provider.id, provider.model), import.meta.url);
  mkdirSync(new URL(".", page), { recursive: true });
  writeFileSync(page, report);
}
