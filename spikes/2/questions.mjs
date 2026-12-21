// The question set for one release-note item, and the request plan that the
// probe sends. Field names and types follow the saved Decisions API reference
// (raw-subq/endpoints_decisions-api.md, "Request"): `model`, `state`, and
// `questions`, where each question has `type` ("noul" or "choice"),
// `instructions`, and `criteria`. A choice option's description may be null.

import { readFileSync } from "node:fs";

export const MODEL = "subq-snap-1.3";
export const QUESTION_NAMES = ["kind", "breaking", "security", "touches_usage", "fixed_workaround"];
export const NOUL_NAMES = ["breaking", "security", "touches_usage"];
export const CHOICE_NAMES = ["kind", "fixed_workaround"];

export function loadItems(url = new URL("./items.json", import.meta.url)) {
  return JSON.parse(readFileSync(url, "utf8"));
}

// `subject` names the field the question is about, as the docs advise ("name
// the field an instruction is about"). For a single item it is `item`; in a
// batch it is the item's position in `items`.
export function questionsFor(subject, workarounds) {
  return {
    kind: {
      type: "choice",
      instructions: `Which kind of change does ${subject} describe?`,
      criteria: {
        new_feature: "Adds a new function, option, or capability",
        bug_fix: "Corrects behavior that was wrong",
        deprecation: "Marks an existing function, option, or behavior as deprecated or removes it",
        other: null,
      },
    },
    breaking: {
      type: "noul",
      instructions: `Does ${subject} require a project that uses this package to change its code, configuration, or runtime for the project to keep working after the upgrade?`,
      criteria: {
        true: "The upgrade breaks a project that does not change",
        false: "A project keeps working without changes",
      },
    },
    security: {
      type: "noul",
      instructions: `Does ${subject} fix or mitigate a security weakness, such as prototype pollution, denial of service, code injection, or disclosure of data?`,
    },
    touches_usage: {
      type: "noul",
      instructions: `Does ${subject} change the behavior of a function, option, or value type that \`project_usage\` says the project uses?`,
    },
    fixed_workaround: {
      type: "choice",
      instructions: `Which of the project's workarounds does ${subject} make unnecessary, because it fixes the problem the workaround avoids?`,
      criteria: {
        none: "It makes none of these workarounds unnecessary",
        w1: workarounds.w1,
        w2: workarounds.w2,
      },
    },
  };
}

export function singleState(data, item) {
  return { package: data.package, project_usage: data.projectUsage.text, item: item.text };
}

export function batchState(data, items) {
  return {
    package: data.package,
    project_usage: data.projectUsage.text,
    items: items.map((item, index) => ({ position: index + 1, text: item.text })),
  };
}

// Batched question keys are `i<position>_<question>`, for example `i3_breaking`.
// Keys may be up to 100 characters (Decisions API reference, "Request").
export function batchQuestions(data, items) {
  const questions = {};
  items.forEach((_item, index) => {
    const position = index + 1;
    const set = questionsFor(`the entry at position ${position} in \`items\``, data.workarounds);
    for (const [name, question] of Object.entries(set)) questions[`i${position}_${name}`] = question;
  });
  return questions;
}

// One more than the 256-question limit in the Decisions API reference.
export function tooManyQuestions(count = 257) {
  const questions = {};
  for (let n = 1; n <= count; n++) {
    questions[`q${String(n).padStart(3, "0")}`] = {
      type: "noul",
      instructions: `Is statement ${n} about \`item\` true?`,
    };
  }
  return questions;
}

const ROUNDS = 10;
const REPEATS = 20;

// The full plan, in sending order. Each step is one request:
// { phase, label, itemIds, body, keyOverride? }.
//   labelled     every item once, all five questions           30
//   repeat       each repeat item 20 times, all five questions  60
//   granularity  10 rounds of: each granularity item with only
//                `breaking` (alone), with all five (full), and
//                the five items in one batch                    110
//   invalid      257 questions, empty state, invalid key          3
// The first three phases are the counted run of 200 requests.
export function buildPlan(data) {
  const byId = new Map(data.items.map((item) => [item.id, item]));
  const pick = (id) => {
    const item = byId.get(id);
    if (!item) throw new Error(`items.json names "${id}", which is not in its items list`);
    return item;
  };
  const single = (item, questions) => ({ model: MODEL, state: singleState(data, item), questions });
  const all = () => questionsFor("`item`", data.workarounds);
  const plan = [];

  for (const item of data.items) {
    plan.push({ phase: "labelled", label: item.id, itemIds: [item.id], body: single(item, all()) });
  }
  for (const id of data.repeatItems) {
    const item = pick(id);
    for (let n = 1; n <= REPEATS; n++) {
      plan.push({ phase: "repeat", label: `${id}-r${n}`, itemIds: [id], body: single(item, all()) });
    }
  }
  const group = data.granularityItems.map(pick);
  for (let round = 1; round <= ROUNDS; round++) {
    for (const item of group) {
      const { breaking } = all();
      plan.push({ phase: "granularity", mode: "alone", round, label: `${item.id}-alone-${round}`, itemIds: [item.id], body: single(item, { breaking }) });
      plan.push({ phase: "granularity", mode: "full", round, label: `${item.id}-full-${round}`, itemIds: [item.id], body: single(item, all()) });
    }
    plan.push({
      phase: "granularity",
      mode: "batch",
      round,
      label: `batch-${round}`,
      itemIds: group.map((item) => item.id),
      body: { model: MODEL, state: batchState(data, group), questions: batchQuestions(data, group) },
    });
  }

  const first = data.items[0];
  plan.push({ phase: "invalid", label: "257-questions", itemIds: [first.id], body: single(first, tooManyQuestions()) });
  plan.push({ phase: "invalid", label: "empty-state", itemIds: [], body: { model: MODEL, state: "", questions: all() } });
  plan.push({ phase: "invalid", label: "invalid-key", itemIds: [first.id], body: single(first, all()), keyOverride: "invalid-key-for-spike-2" });
  return plan;
}
