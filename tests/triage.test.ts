import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import type { Update } from "../src/core/updates.ts";
import type { Facts } from "../src/facts.ts";
import { subq } from "../src/providers/triage/subq.ts";
import type { TriageProvider } from "../src/providers/triage/types.ts";
import { ProviderError } from "../src/providers/types.ts";
import calibrated from "../src/thresholds.json" with { type: "json" };
import { type Thresholds, triage } from "../src/triage.ts";
import { recordedSnap, type Said, snapBody, type SnapRequest } from "./support/snap.ts";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

type Package = Facts["use"]["packages"][number];
const used = (more: Partial<Package> = {}): Package => ({
  name: "devalue",
  declared: [],
  files: [],
  symbols: {},
  opaqueFiles: [],
  subpaths: [],
  configFiles: [],
  namedFiles: [],
  configImports: [],
  unfollowedImports: [],
  unnamedFiles: [],
  reexportFiles: [],
  typeFiles: [],
  scripts: [],
  bins: null,
  commandNames: [],
  runFiles: [],
  fingerprint: "",
  markers: [],
  ...more,
});
const marker = (description: string, more = {}) => ({
  package: "devalue",
  description,
  upstream: null,
  removeWhen: null,
  file: "x.ts",
  line: 1,
  isRemovable: false,
  versions: [],
  ...more,
});
const update = (name: string, tier: Update["tier"]) => ({ name, tier }) as Update;
const release = (name: string, texts: string[], version = "1.0.1", heading = "") => ({
  package: name,
  version,
  items: texts.map((text) => ({ id: text, heading, text })),
  isElsewhere: false,
});
const factsOf = (more: Partial<Facts>): Facts => ({
  ecosystem: "npm",
  updates: [],
  lockfileOnly: [],
  releases: [],
  sources: new Map([["devalue", "https://github.com/sveltejs/devalue"]]),
  use: { packages: [used()], actions: [], workarounds: [] },
  sharedBy: new Map(),
  warnings: [],
  notes: [],
  limits: [],
  ...more,
});

/** Triages through the SubQ adapter. `respond` gives a body, or a whole response. */
async function run(
  facts: Partial<Facts>,
  respond: (request: SnapRequest, index: number) => unknown = (request) => snapBody(request),
  {
    config = {},
    ...more
  }: Partial<Omit<Parameters<typeof triage>[0], "config">> & {
    config?: { maxItems?: number; maxModelReviews?: number };
  } = {},
) {
  const requests: SnapRequest[] = [];
  const fetch = async (_url: unknown, init?: RequestInit) => {
    const request: SnapRequest = JSON.parse(init!.body as string);
    requests.push(request);
    // Like the real fetch, it rejects as soon as the signal aborts.
    const { signal } = init!;
    signal!.throwIfAborted();
    const aborted = new Promise<never>((_resolve, reject) => {
      signal!.addEventListener("abort", () => reject(signal!.reason));
    });
    const answer = await Promise.race([respond(request, requests.length - 1), aborted]);
    return answer instanceof Response ? answer : Response.json(answer);
  };
  const readKey = vi.fn(() => "key");
  const running = triage({
    facts: factsOf(facts),
    provider: subq,
    readKey,
    fetch,
    config: { maxItems: 300, maxModelReviews: 5, ...config },
    modelReviews: 0,
    ...more,
  });
  await vi.runAllTimersAsync();
  return { ...(await running), requests, readKey };
}
const one = { releases: [release("devalue", ["fix: x"])] };
/** The tests of the rules have thresholds of their own, so a calibration does not change them. */
const thresholds: Thresholds = {
  noul: {
    breaking: { low: 0.2, high: 0.8 },
    security: { low: 0.2, high: 0.8 },
    touches_usage: { low: 0.2, high: 0.8 },
  },
  choice: { kind: { minConfidence: 0.6 }, fixed_workaround: { minConfidence: 0.6 } },
};
/** The result for one release note with these answers. */
const decided = async (said: Said, facts: Partial<Facts> = one) =>
  (await run(facts, (request) => snapBody(request, said), { thresholds })).items[0]!;

const recordedNotes = {
  "v5.9.3-1": "uncertain", // security 0.376
  "v5.9.3-2": "candidate", // security
  "v5.9.3-3": "routine",
  "v5.9.3-4": "candidate", // security
  "v5.9.3-5": "uncertain", // security 0.522
  "v5.9.3-6": "candidate", // security
  "v5.9.3-7": "candidate", // security
  "v5.9.2-1": "candidate", // security, and w2
  "v5.9.1-1": "uncertain", // security 0.206
  "v5.9.1-2": "candidate", // w1
  "v5.9.1-3": "routine",
};
const labels = Object.keys(recordedNotes);
const { w1, w2 } = recordedSnap(labels[0]!).request.questions.fixed_workaround!.criteria!;
const recordedFacts = {
  releases: labels.map((label) =>
    release("devalue", [recordedSnap(label).request.state.item], label.slice(1, 6)),
  ),
  use: {
    packages: [used({ symbols: { parse: 1, uneval: 1 } })],
    actions: [],
    workarounds: [marker(w1!), marker("done", { isRemovable: true }), marker(w2!)],
  },
};
const recordedBody = ({ state }: SnapRequest) =>
  labels.map(recordedSnap).find(({ request }) => request.state.item === state.item)!.body;

describe("the recorded answers", () => {
  test("give routine, candidate, and uncertain items", async () => {
    const { items, total, tokens, notes, limits, model, provider } = await run(
      recordedFacts,
      recordedBody,
      { thresholds },
    );
    expect(Object.fromEntries(items.map(({ result }, index) => [labels[index], result]))).toEqual(
      recordedNotes,
    );
    expect(items.map(({ workaround }) => workaround?.description).filter(Boolean)).toEqual([
      w2,
      w1,
    ]);
    expect(items[7]).toMatchObject({
      package: "devalue",
      version: "5.9.2",
      breaking: "uncertain",
      security: "yes",
      touchesUsage: "yes",
      kind: "bug_fix",
      isCut: false,
    });
    expect(total).toBe(11);
    expect(tokens.input).toBeGreaterThan(5000);
    expect([notes, limits]).toEqual([[], []]);
    expect([provider, model]).toEqual(["SubQ", "subq-snap-1.3"]);
  });

  test("were given to the questions that are asked now", async () => {
    const { requests } = await run(recordedFacts, recordedBody);
    const { request } = recordedSnap(labels[0]!);
    expect(requests[0]!.questions).toEqual(request.questions);
    expect(Object.keys(requests[0]!.state)).toEqual(Object.keys(request.state));
  });

  test("give the same results through another provider", async () => {
    const fake: TriageProvider = {
      id: "fake",
      name: "Fake",
      model: "fake-1",
      keyInput: "fake-key",
      connect: () => async (state) => ({
        answers: recordedBody({ state } as SnapRequest).answers,
        tokens: { input: 1, output: 2 },
      }),
    };
    const viaFake = await run(recordedFacts, undefined, { provider: fake, thresholds });
    const viaSubq = await run(recordedFacts, recordedBody, { thresholds });
    expect(viaFake.items).toEqual(viaSubq.items);
    expect(viaFake.requests).toEqual([]);
    expect(viaFake.tokens).toEqual({ input: 11, output: 22 });

    const uncalibrated = await run(recordedFacts, undefined, { provider: fake });
    expect(uncalibrated.items).toEqual([]);
    expect(uncalibrated.limits).toEqual([
      "The release notes were not analyzed, because triage is not calibrated for `fake` with the model `fake-1`.",
    ]);
    expect(uncalibrated.readKey).not.toHaveBeenCalled();
  });
});

describe("the thresholds", () => {
  test.each(["breaking", "security", "touches_usage"] as const)("of %s", async (name) => {
    const verdicts = await Promise.all(
      [0.19, 0.2, 0.5, 0.79, 0.8].map((value) => decided({ [name]: value })),
    );
    const field = name === "touches_usage" ? "touchesUsage" : name;
    expect(verdicts.map((item) => item[field])).toEqual([
      "no",
      "uncertain",
      "uncertain",
      "uncertain",
      "yes",
    ]);
  });

  test.each<[string, Said, string]>([
    ["a bug fix", {}, "routine"],
    ["another change", { kind: "other" }, "routine"],
    ["a routine change to something in use", { touches_usage: 0.9 }, "routine"],
    ["the least confidence that is enough", { kind: ["other", 0.6] }, "routine"],
    ["too little confidence", { kind: ["other", 0.59] }, "uncertain"],
    ["too little confidence for a feature", { kind: ["new_feature", 0.59] }, "uncertain"],
    ["perhaps breaking", { breaking: 0.5 }, "uncertain"],
    ["perhaps a security fix", { security: 0.5 }, "uncertain"],
    ["a new feature", { kind: "new_feature" }, "candidate"],
    ["a deprecation", { kind: "deprecation" }, "candidate"],
    ["breaking", { breaking: 0.93 }, "candidate"],
    ["a security fix of an unclear kind", { security: 0.93, kind: ["other", 0.1] }, "candidate"],
  ])("%s", async (_case, said, result) => {
    expect((await decided(said)).result).toBe(result);
  });

  test("a workaround counts only with enough confidence", async () => {
    const facts = { ...one, use: { packages: [], actions: [], workarounds: [marker("a")] } };
    const matched = await decided({ fixed_workaround: ["w1", 0.6] }, facts);
    expect(matched).toMatchObject({ result: "candidate", workaround: { description: "a" } });
    const others = { ...facts.use, workarounds: [marker("a", { package: "other" })] };
    const shared = { ...facts, use: others, sharedBy: new Map([["devalue", ["other"]]]) };
    expect(await decided({ fixed_workaround: ["w1", 0.6] }, shared)).toMatchObject({
      workaround: { package: "other" },
    });
    const unsure = await decided({ fixed_workaround: ["w1", 0.59] }, facts);
    expect(unsure).toMatchObject({ result: "routine", workaround: undefined });
    expect(await decided({}, facts)).toMatchObject({ result: "routine", workaround: undefined });
  });

  test("the calibrated ones of the model are used in a review", async () => {
    const { low, high } = calibrated.subq["subq-snap-1.3"].noul.breaking;
    const verdicts = [low - 0.01, low, high - 0.01, high].map(async (breaking) => {
      const { items } = await run(one, (request) => snapBody(request, { breaking }));
      return items[0]!.breaking;
    });
    expect(await Promise.all(verdicts)).toEqual(["no", "uncertain", "uncertain", "yes"]);
  });

  test("the calibrated ones reject the wrong match of a workaround from spike #2", async () => {
    const facts = { ...one, use: { packages: [], actions: [], workarounds: [marker("a")] } };
    const { items } = await run(facts, (request) =>
      snapBody(request, { fixed_workaround: ["w1", 0.26] }),
    );
    expect(items[0]).toMatchObject({ result: "routine", workaround: undefined });
  });

  test("a text that is too long to send whole is never routine", async () => {
    const texts = ["x".repeat(2000), "x".repeat(2001)];
    const { items, requests } = await run({ releases: [release("devalue", texts)] });
    expect(items.map(({ result, isCut }) => [result, isCut])).toEqual([
      ["routine", false],
      ["uncertain", true],
    ]);
    expect(requests.map(({ state }) => state.item)).toEqual([texts[0], texts[0]]);
  });
});

describe("what is sent", () => {
  const stateOf = async (facts: Partial<Facts>) => (await run({ ...one, ...facts })).requests[0]!;

  test("no question about workarounds without one that is open for this package", async () => {
    const workarounds = [marker("a", { package: "other" }), marker("b", { isRemovable: true })];
    const { questions } = await stateOf({ use: { packages: [], actions: [], workarounds } });
    expect(Object.keys(questions)).toEqual(["kind", "breaking", "security", "touches_usage"]);
  });

  test("the heading above the release note, when it has one", async () => {
    const releases = [release("devalue", ["Drops Node 18"], "2.0.0", "Breaking changes")];
    expect((await stateOf({ releases })).state).toEqual({
      package: "devalue",
      project_usage: "No code or configuration that uses this package was found.",
      release_notes_heading: "Breaking changes",
      item: "Drops Node 18",
    });
  });

  test("a package that has only types", async () => {
    const { state } = await stateOf({
      releases: [release("@types/node", ["x"])],
      use: { packages: [used({ name: "@types/node" })], actions: [], workarounds: [] },
    });
    expect(state.project_usage).toBe(
      "The package has only types, which code uses without an import.",
    );
  });

  test("half of a character at the cut is replaced", async () => {
    const releases = [
      release("devalue", [`${"x".repeat(1999)}😀`], "2.0.0", `${"x".repeat(199)}😀`),
    ];
    const { state } = await stateOf({ releases });
    expect(state.item.slice(-2)).toBe("x\ufffd");
    expect(state.release_notes_heading!.slice(-2)).toBe("x\ufffd");
  });

  test("only the use of its own package, and at most 100 imported names", async () => {
    const symbols = Object.fromEntries(Array.from({ length: 101 }, (_, n) => [`n${n}`, 1]));
    const use = {
      packages: [used({ name: "other", scripts: ["x"] }), used({ symbols, files: ["x.ts"] })],
      actions: [{ name: "other/action", files: ["ci.yml"] }],
      workarounds: [],
    };
    const { project_usage } = (await stateOf({ use })).state;
    expect(project_usage).toMatch(/^The project imports `n0`, .*, `n99` from this package\.$/);
  });

  test.each<[string, Partial<Facts>, string]>([
    [
      "imports, a configuration file, and scripts",
      {
        use: {
          packages: [
            used({
              files: ["secret.ts"],
              symbols: { parse: 2, uneval: 1 },
              opaqueFiles: ["secret.ts"],
              configFiles: ["secret.ts"],
              scripts: ["secret"],
            }),
          ],
          actions: [],
          workarounds: [],
        },
      },
      "The project imports `parse`, `uneval` from this package. The project imports the package as a whole. The project has a configuration file for this package. The project runs this package in its package scripts.",
    ],
    [
      "a configuration of another tool",
      {
        use: {
          packages: [used({ namedFiles: ["private.config.json"] })],
          actions: [],
          workarounds: [],
        },
      },
      "The configuration of another tool in the project names this package.",
    ],
    [
      "a workflow that runs the package",
      {
        use: {
          packages: [used({ scripts: ["go"], runFiles: ["ci.yml"] })],
          actions: [],
          workarounds: [],
        },
      },
      "The project runs this package in its package scripts. The project runs this package in its workflows or shell scripts.",
    ],
    [
      "an import of everything",
      {
        use: {
          packages: [used({ files: ["x.ts"], opaqueFiles: ["x.ts"] })],
          actions: [],
          workarounds: [],
        },
      },
      "The project imports the package as a whole.",
    ],
    [
      "an import without a name",
      {
        use: { packages: [used({ files: ["secret.css"] })], actions: [], workarounds: [] },
      },
      "The project imports this package without naming a part of it.",
    ],
    [
      "an action",
      {
        use: { packages: [], actions: [{ name: "devalue", files: ["ci.yml"] }], workarounds: [] },
      },
      "The project uses this action in its GitHub Actions workflows.",
    ],
    [
      "a package that no manifest declares",
      { ecosystem: "cargo", use: { packages: [], actions: [], workarounds: [] } },
      "How the project uses this package is not known. Its ecosystem is cargo.",
    ],
  ])("the use of %s", async (_case, facts, text) => {
    expect((await stateOf(facts)).state.project_usage).toBe(text);
  });
});

describe("the limits", () => {
  const texts = (count: number, name = "x") => Array.from({ length: count }, (_, n) => name + n);

  test("400 items and a limit of 300, with tier A first", async () => {
    const { requests, notes, items, total } = await run({
      updates: [update("b", "B"), update("a", "B"), update("a", "A")],
      releases: [
        release("devalue", texts(100)),
        release("b", texts(200)),
        release("a", texts(100)),
      ],
      sources: new Map([
        ["devalue", "https://github.com/sveltejs/devalue"],
        ["b", "https://gitlab.com/b/b"],
      ]),
    });
    expect(requests).toHaveLength(300);
    expect(
      [requests[0], requests[99], requests[100], requests[299]].map((r) => r!.state.package),
    ).toEqual(["a", "a", "b", "b"]);
    expect([items.length, total]).toEqual([300, 400]);
    expect(notes).toEqual([
      "[`devalue`](https://redirect.github.com/sveltejs/devalue/releases): 100 items could not be triaged, because a review sends at most 300 (`maxItems`).",
    ]);
  });

  test("a note about items that were left out names every package that has them", async () => {
    const { notes } = await run(
      {
        releases: [release("devalue", ["1", "2"])],
        sharedBy: new Map([["devalue", ["other"]]]),
      },
      undefined,
      { config: { maxItems: 1 } },
    );
    expect(notes).toEqual([
      expect.stringMatching(/^\[`devalue`\]\(\S+\), \[`other`\]\(\S+\): one item could/),
    ]);
  });

  test("a note about items that were left out names at most five packages", async () => {
    const noteFor = async (others: string[]) => {
      const facts = {
        releases: [release("devalue", ["1", "2"])],
        sharedBy: new Map([["devalue", others]]),
      };
      return (await run(facts, undefined, { config: { maxItems: 1 } })).notes.join();
    };
    const five = await noteFor(["b", "c", "d", "e"]);
    expect(five).toMatch(/\[`e`\]\(\S+\): one item could/);
    const six = await noteFor(["b", "c", "d", "e", "f"]);
    expect(six).toMatch(/\[`e`\]\(\S+\) and 1 more: one item could/);
    expect(six).not.toContain("`f`");
  });

  test("release notes about packages that are not installed are the first to be left out", async () => {
    const { items: own, ...rest } = release("a", ["other", "own"]);
    const releases = [
      { ...rest, items: [{ ...own[0]!, otherPackages: ["client-ec2"] }, own[1]!] },
      release("b", ["b"]),
    ];
    const updates = [update("a", "A"), update("b", "B")];
    const cut = await run({ releases, updates }, undefined, { config: { maxItems: 2 } });
    expect(cut.items.map(({ text }) => text)).toEqual(["own", "b"]);
    // The next step compares the packages in this order, so it stays that of the tiers.
    const { items } = await run({ releases, updates });
    expect(items.map(({ text, otherPackages }) => [text, otherPackages])).toEqual([
      ["other", ["client-ec2"]],
      ["own", undefined],
      ["b", undefined],
    ]);
  });

  test("no more than 5 requests are in flight, and all 5 are used", async () => {
    let inFlight = 0;
    let most = 0;
    const { items } = await run({ releases: [release("devalue", texts(50))] }, async (request) => {
      most = Math.max(most, ++inFlight);
      await new Promise((resolve) => setTimeout(resolve, 100));
      inFlight--;
      return snapBody(request);
    });
    expect(most).toBe(5);
    expect(items.map(({ text }) => text)).toEqual(texts(50));
  });

  test("the limit of reviews with a model", async () => {
    const last = await run(one, undefined, { modelReviews: 4 });
    expect(last.items).toHaveLength(1);
    const reached = await run(one, undefined, { modelReviews: 5 });
    expect(reached.requests).toEqual([]);
    expect([last.isAllowed, reached.isAllowed]).toEqual([true, false]);
    expect(reached.readKey).not.toHaveBeenCalled();
    expect(reached.notes).toEqual([
      "The release notes were not analyzed, because this pull request reached its limit of 5 reviews with a model (`maxModelReviews`).",
    ]);
    const single = await run(one, undefined, { modelReviews: 1, config: { maxModelReviews: 1 } });
    expect(single.notes[0]).toContain("limit of 1 review with a model");
  });

  test.each([{ maxItems: 0 }, { maxModelReviews: 0 }])("%j turns triage off", async (config) => {
    const off = await run(one, undefined, { config });
    expect([off.requests, off.notes, off.total, off.isAllowed]).toEqual([[], [], 1, false]);
    expect(off.limits).toEqual([
      "The release notes were not analyzed, because the configuration allows no use of a model.",
    ]);
  });

  test("without release notes there is nothing to say", async () => {
    const { readKey, requests, ...result } = await run({}, undefined, { modelReviews: 9 });
    expect(result).toMatchObject({ total: 0, items: [], notes: [], limits: [] });
    expect(readKey).not.toHaveBeenCalled();
    expect(requests).toEqual([]);
  });
});

describe("failures", () => {
  const three = { releases: [release("devalue", ["a", "b", "c"])] };
  const failing = (text: string, status: number) => (request: SnapRequest) =>
    request.state.item === text
      ? Response.json({ detail: { error_type: "validation_error" } }, { status })
      : snapBody(request);
  const link = "[`devalue`](https://redirect.github.com/sveltejs/devalue/releases)";

  test.each([400, 413, 422])("%i for one item skips only that one", async (status) => {
    const { items, notes, requests } = await run(three, failing("b", status));
    expect(items.map(({ text }) => text)).toEqual(["a", "c"]);
    expect(requests).toHaveLength(3);
    expect(notes).toEqual([
      `${link}: one item could not be triaged, because SubQ refused the request (${status}, \`validation_error\`).`,
    ]);
  });

  test.each([[null], ["0.9"]])("an answer of %j is not a routine item", async (value) => {
    const { items, notes, tokens } = await run(three, (request) =>
      snapBody(request, request.state.item === "a" ? { breaking: value } : {}),
    );
    expect(items.map(({ text }) => text)).toEqual(["b", "c"]);
    expect(notes).toEqual([
      `${link}: one item could not be triaged, because the answer of SubQ was not valid (breaking).`,
    ]);
    expect(tokens.input).toBe(300);
  });

  test("only an answer counts as use of the model", async () => {
    const used = async (respond: Parameters<typeof run>[1]) => (await run(one, respond)).isUsed;
    expect(await used(undefined)).toBe(true);
    expect(await used(() => ({}))).toBe(true);
    expect(await used(() => new Response("", { status: 401 }))).toBe(false);
    expect(await used(() => new Response("", { status: 422 }))).toBe(false);
  });

  test("a slow provider does not use up the time of the job", async () => {
    const many = {
      releases: [
        release(
          "devalue",
          Array.from({ length: 300 }, (_, n) => `${n}`),
        ),
      ],
    };
    const { items, notes, requests } = await run(many, async (request) => {
      await new Promise((resolve) => setTimeout(resolve, 19_000));
      return snapBody(request);
    });
    // One alone, and then 5 at a time. The last 5 are stopped.
    expect([items.length, requests.length]).toEqual([1 + 30 * 5, 1 + 31 * 5]);
    expect(notes).toEqual([
      `${link}: ${300 - items.length} items could not be triaged, because a review spends at most 10 minutes on them.`,
    ]);
  });

  test("no timer is left that would keep the job running", async () => {
    const running = triage({
      facts: factsOf(one),
      provider: subq,
      readKey: () => "key",
      fetch: async (_url, init) => Response.json(snapBody(JSON.parse(init!.body as string))),
      config: { maxItems: 300, maxModelReviews: 5 },
      modelReviews: 0,
    });
    expect((await running).items).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  test("the time also ends a wait between two tries, and keeps what is done", async () => {
    const start = Date.now();
    const headers = { "retry-after": "120" };
    let tries = 0;
    const waiting = triage({
      facts: factsOf(three),
      provider: subq,
      readKey: () => "key",
      fetch: async (_url, init) => {
        const request: SnapRequest = JSON.parse(init!.body as string);
        await new Promise((resolve) => setTimeout(resolve, 19_000));
        return request.state.item === "a" && ++tries === 2
          ? Response.json(snapBody(request))
          : new Response("", { status: 429, headers });
      },
      config: { maxItems: 300, maxModelReviews: 5 },
      modelReviews: 0,
    }).then((result) => ({ ...result, minutes: (Date.now() - start) / 60_000 }));
    await vi.runAllTimersAsync();
    const { items, notes, minutes } = await waiting;
    expect(items.map(({ text }) => text)).toEqual(["a"]);
    expect(notes).toEqual([
      `${link}: 2 items could not be triaged, because a review spends at most 10 minutes on them.`,
    ]);
    expect(minutes).toBe(10);
  });

  test("an outage in the middle keeps what is known, and sends nothing more", async () => {
    const many = {
      releases: [
        release(
          "devalue",
          Array.from({ length: 50 }, (_, n) => `${n}`),
        ),
      ],
    };
    const { items, notes, requests } = await run(many, (request, index) =>
      index < 1 ? snapBody(request) : new Response("", { status: 503 }),
    );
    expect(items).toHaveLength(1);
    expect(requests).toHaveLength(1 + 5 * 5);
    expect(notes).toEqual([
      `${link}: 49 items could not be triaged, because SubQ did not answer (503).`,
    ]);
  });

  test("each package and each reason has its own line, with a link when there is one", async () => {
    const { notes } = await run(
      {
        updates: [update("a", "A"), update("b", "B")],
        releases: [release("a", ["1", "2", "3"]), release("b", ["1"]), release("c", ["1"])],
        sources: new Map([
          ["a", "https://gitlab.com/a/a"],
          ["b", "https://github.com/b/b"],
        ]),
      },
      (request) => {
        const { package: name, item } = request.state;
        return name === "a" && item === "3" ? {} : Response.json({}, { status: 422 });
      },
    );
    const refused = "one item could not be triaged, because SubQ refused the request (422)";
    expect(notes.toSorted()).toEqual([
      `[\`a\`](https://gitlab.com/a/a) on \`gitlab.com\`: 2 items could not be triaged, because SubQ refused the request (422).`,
      `[\`a\`](https://gitlab.com/a/a) on \`gitlab.com\`: one item could not be triaged, because the answer of SubQ was not valid (kind).`,
      `[\`b\`](https://redirect.github.com/b/b/releases): ${refused}.`,
      `\`c\`: ${refused}.`,
    ]);
  });

  test("an error that is not the provider's is not hidden", async () => {
    const broken: TriageProvider = {
      ...subq,
      connect: () => () => Promise.reject(new RangeError("a bug")),
    };
    const settled = triage({
      facts: factsOf(one),
      provider: broken,
      readKey: () => "key",
      fetch,
      config: { maxItems: 1, maxModelReviews: 1 },
      modelReviews: 0,
    });
    await expect(settled).rejects.toThrow("a bug");
  });

  test("the message of an error is made safe", async () => {
    const hostile: TriageProvider = {
      ...subq,
      connect: () => () => Promise.reject(new ProviderError("retryable", "@someone <img src=x>")),
    };
    const { notes } = await run(one, undefined, { provider: hostile });
    expect(notes[0]).toContain("did not answer (`@\u200csomeone`)");
  });
});
