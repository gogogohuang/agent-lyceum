// #352: built-in sign-in aliases, minimum relevance for body-only matches, and the excerpt length switch.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { assembleWake } from "../src/assemble-wake.js";
import {
  distinctNames,
  extractKeywords,
  MAX_KEYWORDS,
  MEMORY_RETRIEVAL_DEFAULTS,
  type MemoryRetrievalRules,
  type MemoryRetrievalSettings,
  type MemorySnapshot,
  rankMemorySnapshot,
  RETRIEVED_ENTRY_LIMIT,
  retrieveMemoryFromRoots,
  setMemoryRetrievalRulesForEval,
} from "../src/memory-retrieval.js";
import * as sdkCore from "../packages/lyceum-ctx-tool/src/core.js";
import * as sdk from "../packages/lyceum-ctx-tool/src/index.js";
import { contextCandidates } from "../packages/lyceum-ctx-tool/src/index.js";
import { makeEnv, plainMemorySnapshot, write, type TestEnv } from "./helpers.js";

const note = (name: string, body: string, extra = "") => `---\nname: ${name}\n${extra}---\n${body}\n`;
const snapshot = (files: Record<string, string>): MemorySnapshot => ({
  indexes: [],
  files: Object.entries(files).map(([rel, text]) => ({
    scope: "project" as const, rel, path: `/mem/${rel}`,
    read: { ok: true as const, buf: Buffer.from(text), mtimeMs: 1, truncated: false },
  })),
  scanTruncated: false,
  skips: {},
});
const find = (query: string, files: Record<string, string>, settings: MemoryRetrievalSettings = MEMORY_RETRIEVAL_DEFAULTS) =>
  retrieveMemoryFromRoots(query, [], settings, { snapshot: () => snapshot(files) }).entries;
const names = (query: string, files: Record<string, string>, settings?: MemoryRetrievalSettings) =>
  find(query, files, settings).map((e) => e.rel);

/** Runs `fn` with some built-in rules varied, as the offline eval does. */
function withRules<T>(rules: Partial<MemoryRetrievalRules> | undefined, fn: () => T): T {
  setMemoryRetrievalRulesForEval(rules);
  try {
    return fn();
  } finally {
    setMemoryRetrievalRulesForEval(undefined);
  }
}

describe("sign-in aliases", () => {
  const AUTH = { "session.md": note("authentication flow", "Users return to the original page.") };

  it.each(["Fix the sign-in redirect loop", "Fix the login redirect", "log-in fails", "修正登入後的跳轉"])("finds an authentication note for: %s", (query) => {
    expect(names(query, AUTH)).toEqual(["session.md"]);
  });

  it("works in both directions and names the term that is really in the note", () => {
    const [hit] = find("authentication timeout", { "a.md": note("sign-in page", "Shows a form.") });
    expect(hit).toMatchObject({ rel: "a.md", score: 3, reasons: ["title:signin"] });
  });

  it("counts a concept once per field, and never on top of the word the task used", () => {
    const [aliases] = find("login", { "a.md": note("authentication and sign-in", "None.") });
    expect(aliases!.score).toBe(3);
    const [direct] = find("login", { "a.md": note("login authentication", "None.") });
    expect(direct).toMatchObject({ score: 3, reasons: ["title:login"] });
  });

  it("counts sign-in as one word, the same as login", () => {
    for (const title of ["sign-in", "Sign\u2011In", "sign-ins"]) {
      expect(find("sign-in", { "a.md": note(title, "None.") })[0], title).toMatchObject({ score: 3, reasons: ["title:signin"] });
    }
    expect(find("log-in", { "a.md": note("log-in", "None.") })[0]).toMatchObject({ score: 3, reasons: ["title:login"] });
    // Two query words, so one body word is enough, whichever spelling each side uses.
    for (const [query, body] of [["sign-in fails", "The login form."], ["login fails", "The sign-in form."], ["sign-in fails", "The sign-in form."]] as const) {
      expect(find(query, { "a.md": note("a", body) }), `${query} / ${body}`).toMatchObject([{ rel: "a.md", score: 1 }]);
    }
    // Three query words need two body words, again in either spelling.
    expect(names("sign-in fails today", { "a.md": note("a", "The sign-in form opens inside a separate browser window.") })).toEqual([]);
    expect(names("login fails today", { "a.md": note("a", "The login form opens inside a separate browser window.") })).toEqual([]);
  });

  it("does not treat signing keys, a plain 'sign' or 'log in' prose as sign-in", () => {
    for (const query of ["Rotate the signing key", "Sign the release", "Write the log in JSON"]) expect(names(query, AUTH), query).toEqual([]);
  });

  it("keeps the alias when the query already fills the keyword limit", () => {
    const filler = Array.from({ length: MAX_KEYWORDS + 5 }, (_, i) => `pad${i}x`).join(" ");
    expect(names(`${filler} sign-in`, AUTH)).toEqual(["session.md"]);
  });

  it("leaves extractKeywords alone, so persona description scoring does not move", () => {
    expect(extractKeywords("Fix the sign-in loop")).toEqual(["fix", "sign", "loop"]);
  });
});

describe("minimum relevance for body-only matches", () => {
  it("drops a note that shares a minority of a short task's words, in the body only", () => {
    expect(names("Update the onboarding illustration colours", { "db.md": note("migrations", "Every schema update is reversible.") })).toEqual([]);
  });

  it("keeps any title, tag or path match", () => {
    const query = "Update the onboarding illustration colours";
    expect(names(query, { "a.md": note("onboarding", "None.") })).toEqual(["a.md"]);
    expect(names(query, { "b.md": note("b", "None.", "tags: [colours]\n") })).toEqual(["b.md"]);
    expect(names(query, { "illustration.md": note("c", "None.") })).toEqual(["illustration.md"]);
  });

  it("needs one body word for a task of one or two words, and two for any longer task", () => {
    const files = { "a.md": note("a", "The quartz worker drains hourly.") };
    const padding = Array.from({ length: 40 }, (_, i) => `pad${i}x`).join(" ");
    expect(names("quartz", files)).toEqual(["a.md"]);
    expect(names("quartz cadence", files)).toEqual(["a.md"]);
    expect(names("quartz cadence limits", files)).toEqual([]);
    expect(names(`quartz ${padding}`, files)).toEqual([]);
    expect(names(`quartz worker ${padding}`, files)).toEqual(["a.md"]);
  });

  it("lets one word do for a short note when it covers a third of the note's specific words", () => {
    const query = "change src/Button.tsx to use the rsuite Button";
    expect(names(query, { "a.md": note("a", "rsuite lint rule") })).toEqual(["a.md"]);
    expect(names(query, { "a.md": note("a", "rsuite lint rule config") })).toEqual([]);
    expect(names("修復後端 API 測試", { "a.md": note("a", "後端 API 測試 task-marker") })).toEqual(["a.md"]); // generic words are left out of the share
  });

  it.each([
    ["Update the onboarding illustration colours", "Every update."],
    ["修改會員頁面的排版", "修改 changelog"],
    ["Assess member page backend API status", "backend status"],
    ["評估會員頁：後端 api 狀態", "後端狀態"],
  ])("gives no short-note credit for task verbs or generic words: %s / %s", (query, body) => {
    expect(names(query, { "a.md": note("a", body) })).toEqual([]);
  });

  it("counts a compound that contains a generic word as more than one word", () => {
    const files = { "a.md": note("a", "狀態機說明"), "b.md": note("b", "狀態說明，記錄 shutdown") };
    expect(names("調整狀態機 shutdown", { "a.md": files["a.md"] })).toEqual(["a.md"]);
    expect(names("調整狀態機 shutdown", { "b.md": files["b.md"] })).toEqual([]); // 狀態 is not joined to shutdown
  });

  it("needs the compound itself in the body, not its two halves apart", () => {
    const query = "調整前端點擊 shutdown";
    expect(names(query, { "a.md": note("a", "前端點說明") })).toEqual(["a.md"]);
    expect(names(query, { "a.md": note("a", "前端說明。端點說明。") })).toEqual([]);
    expect(names(query, { "a.md": note("a", "端點說明，前端說明。") })).toEqual([]);
    const reversed = "調整新狀態 shutdown"; // 新狀 + 狀態
    expect(names(reversed, { "a.md": note("a", "新狀態說明") })).toEqual(["a.md"]);
    expect(names(reversed, { "a.md": note("a", "狀態說明。新狀說明。") })).toEqual([]);
  });

  it.each(["會員頁 backend status API", "Assess member page backend API status"])("does not count generic English words without a generic Chinese one: %s", (query) => {
    const generic = { "deposit.md": note("deposit", "Read the backend status API first.") };
    expect(names(query, generic)).toEqual([]);
    expect(names(query, { "x.md": note("backend status API", "None.") })).toEqual([]);
    // The scorer before #352 is the eval control and must keep matching.
    expect(withRules({ minRelevance: false }, () => names(query, generic))).toEqual(["deposit.md"]);
    expect(names(query, { "x.md": note("member 會員", "Read the backend status API first.") })).toEqual(["x.md"]);
  });

  it("still answers a query of nothing but generic English words", () => {
    expect(names("backend status API", { "a.md": note("a", "Read the backend status API first.") })).toEqual(["a.md"]);
    expect(names("API", { "a.md": note("a", "Read the API first.") })).toEqual(["a.md"]);
  });

  it("treats api as generic only alongside another generic word", () => {
    const files = { "a.md": note("a", "Conventions for the api.") };
    expect(names("api pagination", files)).toEqual(["a.md"]);
    expect(names("api status pagination", files)).toEqual([]);
  });

  it("does not count the generic words from the real runs, Chinese or English", () => {
    const deposit = { "deposit.md": note("保證金退款", "實作前確認後端 backend 契約與 api 狀態 status，再評估。", "tags: [保證金]\n") };
    expect(names("評估後端 backend api 狀態 status", deposit)).toEqual(["deposit.md"]); // nothing but generic words: the query is about them
    expect(names("評估會員頁：後端 backend api 狀態 status 契約 實作", deposit)).toEqual([]);
    expect(names("評估保證金頁的實作", deposit)).toEqual(["deposit.md"]);
  });

  it("does not depend on the content weight", () => {
    const settings = { topK: 5, weights: { title: 3, tag: 3, path: 3, content: 50 } };
    expect(names("Update the onboarding illustration colours", { "db.md": note("migrations", "Every update.") }, settings)).toEqual([]);
  });
});

describe("a proper name as the only body match", () => {
  const QUERY = "Investigate why Falcon payout reports arrive late every Monday";
  const FALCON = note("assorted facts", "Falcon pauses its queue over the weekend.");
  const others = (n: number, body = "The quartz worker drains its backlog hourly.") =>
    Object.fromEntries(Array.from({ length: n }, (_, i) => [`other-${i}.md`, note(`other ${i}`, body)]));

  it("finds the note on the first query, with the score unchanged", () => {
    expect(find(QUERY, { "misc.md": FALCON })).toMatchObject([{ rel: "misc.md", score: 1, reasons: ["content:falcon"] }]);
    expect(withRules({ distinctNames: false }, () => names(QUERY, { "misc.md": FALCON }))).toEqual([]);
  });

  it.each([
    "Fix Falcon payout reports before Friday",
    "Payout reports, Falcon included, arrive late",
    "調查 Falcon 為什麼每週延遲付款",
    "調查付款延遲，Falcon的報表也受影響",
    "Find out why the `Falcon` payout reports arrive late",
    "## Goal\n\n- Payout reports from Falcon arrive late",
  ])("recognizes the name in: %s", (query) => {
    expect(names(query, { "misc.md": FALCON })).toEqual(["misc.md"]);
  });

  it.each([
    ["an ordinary word that starts both sentences", "Update the onboarding illustration colours", "Update every schema through a reversible migration."],
    ["a name that only starts the task's sentence", "Falcon payout reports arrive late", "Falcon pauses its queue over the weekend."],
    ["a lowercase word in the task", "Investigate why falcon payout reports arrive late", "Falcon pauses its queue over the weekend."],
    ["a task that writes the word both ways", "Tell whether Falcon or another falcon delays payout reports", "Falcon pauses its queue over the weekend."],
    ["a lowercase word in the note", "Investigate why Falcon payout reports arrive late", "The falcon pauses its queue over the weekend."],
    ["a note that writes the word both ways", "Click the Export button beside payout reports", "Export rules: every export needs a second reviewer."],
    ["another spelling", "Investigate why FalCon payout reports arrive late", "Falcon pauses its queue over the weekend."],
    ["a title-case line", "Improve The Settings Page Layout", "Settings live beside the deployment manifest files."],
    ["the start of a list item or label", "Improve onboarding illustrations\n- Settings colours\nGoal: Settings contrast", "Settings live beside the deployment manifest files."],
    ["a task verb", "Improve the page behind the Update button", "Update every schema through a reversible migration."],
    ["a generic word", "Improve the member page while Backend stays unchanged", "Backend deploys happen from the release branch."],
    ["an acronym", "Improve how the YAML importer handles colours", "YAML anchors stay disabled inside deployment manifests."],
    ["a weekday", QUERY, "Monday deploys need a second reviewer present."],
    ["a month", "Improve the illustration colours before October arrives", "October deploys need a second reviewer present."],
  ])("ignores %s", (_, query, body) => {
    expect(names(query, { "a.md": note("a", body) })).toEqual([]);
  });

  it("ignores names in a task that lists many of them", () => {
    const query = "Compare how Falcon handles payouts against Osprey, Merlin and Harrier in the weekly reports";
    expect(names(query, { "misc.md": FALCON })).toEqual([]);
  });

  it("reads a long query in one pass", () => {
    const query = Array.from({ length: 14_000 }, (_, i) => `rename Item${i}`).join("\n"); // about 200 KB
    const start = performance.now();
    expect(distinctNames(query)).toEqual([]);
    // Linear work takes tens of milliseconds; rescanning the query for every name takes over ten seconds.
    expect(performance.now() - start).toBeLessThan(2000);
  });

  it.each([
    ["a lowercase line", "check the falcon", []],
    ["a title-case line", "The FALCON Payout Page", []],
    ["the start of a line", "FalCon", []],
    ["the same spelling at the start of a line", "Falcon", ["Falcon"]],
  ])("compares spellings across a long query, wherever the other one is: %s", (_, line, expected) => {
    const filler = Array.from({ length: 500 }, (_, i) => `- keep row ${i} unchanged`).join("\n");
    const name = "Find out why Falcon payout reports arrive late";
    expect(distinctNames(`${name}\n${filler}\n${line}`)).toEqual(expected);
    expect(distinctNames(`${line}\n${filler}\n${name}`)).toEqual(expected);
  });

  it("keeps the order of notes that tie on everything, whichever rule admitted them", () => {
    const shared = snapshot({ "a.md": FALCON }).files[0]!;
    const short = snapshot({ "a.md": note("a", "Falcon pauses.") }).files[0]!;
    // Two roots of one scope can hold the same relative path; 60 other notes make two mentions rare enough.
    const files = [{ ...shared, path: "/one/a.md" }, { ...short, path: "/two/a.md" }, ...snapshot(others(60)).files];
    const { entries } = retrieveMemoryFromRoots(QUERY, [], MEMORY_RETRIEVAL_DEFAULTS, { snapshot: () => ({ ...snapshot({}), files }) });
    expect(entries.map((e) => e.path)).toEqual(["/one/a.md", "/two/a.md"]);
  });

  it("works in a large corpus while the name stays rare", () => {
    expect(names(QUERY, { "misc.md": FALCON, ...others(200) })).toEqual(["misc.md"]);
    // One note in twenty, and never more than three.
    const mentions = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`f${i}.md`, FALCON]));
    expect(names(QUERY, { ...mentions(2), ...others(37) })).toEqual([]);
    expect(names(QUERY, { ...mentions(2), ...others(38) })).toHaveLength(2);
    expect(names(QUERY, { ...mentions(3), ...others(200) })).toHaveLength(3);
    expect(names(QUERY, { ...mentions(4), ...others(200) })).toEqual([]);
  });

  it("counts every kind of mention, and an ordinary use elsewhere rules the word out", () => {
    // Two notes of three mention it, one in the title only: the word is not rare, and only the title match stays.
    expect(names(QUERY, { "misc.md": FALCON, "t.md": note("Falcon", "None."), ...others(1) })).toEqual(["t.md"]);
    const lower = { "bird.md": note("bird", "A falcon nests high above the river each spring.") };
    expect(names(QUERY, { "misc.md": FALCON, ...lower, ...others(60) })).toEqual([]);
  });

  it("ignores superseded notes when counting", () => {
    const old = note("old", "Falcon pauses its queue at noon every weekend.", "status: superseded\n");
    expect(names(QUERY, { "misc.md": FALCON, "old.md": old })).toEqual(["misc.md"]);
  });

  it("does not guess how rare a name is when the scan was cut short", () => {
    const cut = { ...snapshot({ "misc.md": FALCON }), scanTruncated: true };
    expect(retrieveMemoryFromRoots(QUERY, [], MEMORY_RETRIEVAL_DEFAULTS, { snapshot: () => cut }).entries).toEqual([]);
  });

  it("judges each scope on its own, so one scope never changes what another returns", () => {
    const project = snapshot({ "misc.md": FALCON });
    const global = snapshot({ "a.md": FALCON, "b.md": note("b", "A falcon nests high above the river each spring.") });
    const both = { ...project, files: [...project.files, ...global.files.map((f) => ({ ...f, scope: "global" as const }))] };
    const ids = retrieveMemoryFromRoots(QUERY, [], MEMORY_RETRIEVAL_DEFAULTS, { snapshot: () => both }).entries.map((e) => e.id);
    expect(ids).toEqual(["project:misc.md"]);
  });

  it("ranks below a title match, and needs a content weight", () => {
    expect(names(QUERY, { "misc.md": FALCON, "p.md": note("payout reports", "None.") })).toEqual(["p.md", "misc.md"]);
    const settings = { topK: 5, weights: { title: 3, tag: 3, path: 3, content: 0 } };
    expect(names(QUERY, { "misc.md": FALCON }, settings)).toEqual([]);
  });

  it("stays off for a caller that passes the ranker keywords alone", () => {
    expect(rankMemorySnapshot(extractKeywords(QUERY), snapshot({ "misc.md": FALCON }), MEMORY_RETRIEVAL_DEFAULTS).entries).toEqual([]);
  });
});

describe("offline-eval switches", () => {
  const off = { aliases: false, minRelevance: false };

  it("turns each rule off on its own", () => {
    const auth = { "s.md": note("authentication", "None.") };
    const weak = { "db.md": note("migrations", "Every update.") };
    const query = "Update the onboarding login colours";
    const run = (rules: Partial<MemoryRetrievalRules>) => withRules(rules, () => names(query, { ...auth, ...weak }));
    expect(run(off)).toEqual(["db.md"]);
    expect(run({ minRelevance: false })).toEqual(["s.md", "db.md"]);
    expect(run({ aliases: false })).toEqual([]);
  });

  it("are not part of the public settings or entry points", () => {
    const settings: MemoryRetrievalSettings = { ...MEMORY_RETRIEVAL_DEFAULTS };
    Object.assign(settings, { rules: off });
    expect(() => contextCandidates({ query: "quartz", sources: [], delivery: "excerpt", settings })).toThrow("invalid_settings");
    for (const entry of [sdk, sdkCore]) expect(Object.keys(entry).filter((k) => /rules/i.test(k))).toEqual([]);
  });

  it("ignores rules that an untyped caller adds to the settings, in process and through the platform reader", () => {
    const text = note("quartz", "x".repeat(5000));
    const settings: MemoryRetrievalSettings = { ...MEMORY_RETRIEVAL_DEFAULTS };
    Object.assign(settings, { rules: { excerptBytes: -1 } });
    expect(find("quartz", { "a.md": text }, settings).map((e) => Buffer.byteLength(e.excerpt))).toEqual([RETRIEVED_ENTRY_LIMIT]);
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ctx-rules-")));
    try {
      write(path.join(dir, "a.md"), text);
      const real = retrieveMemoryFromRoots("quartz", [{ scope: "project", dir }], settings);
      expect(real.skips).toEqual({});
      expect(real.entries.map((e) => Buffer.byteLength(e.excerpt))).toEqual([RETRIEVED_ENTRY_LIMIT]);
      // The eval seam does reach the platform reader.
      const short = withRules({ excerptBytes: 100 }, () => retrieveMemoryFromRoots("quartz", [{ scope: "project", dir }], MEMORY_RETRIEVAL_DEFAULTS));
      expect(short.entries.map((e) => Buffer.byteLength(e.excerpt))).toEqual([100]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([-1, 0, 1.5, Number.NaN, Number.POSITIVE_INFINITY, RETRIEVED_ENTRY_LIMIT + 1, "1024", null])("rejects an excerpt length of %s", (excerptBytes) => {
    expect(() => setMemoryRetrievalRulesForEval({ excerptBytes: excerptBytes as number })).toThrow(RangeError);
    expect(Buffer.byteLength(find("quartz", { "a.md": note("quartz", "x".repeat(5000)) })[0]!.excerpt)).toBe(RETRIEVED_ENTRY_LIMIT);
  });

  it.each([1, RETRIEVED_ENTRY_LIMIT])("accepts an excerpt length of %s", (excerptBytes) => {
    const [hit] = withRules({ excerptBytes }, () => find("quartz", { "a.md": note("quartz", "x".repeat(5000)) }));
    expect(Buffer.byteLength(hit!.excerpt)).toBe(excerptBytes);
  });

  it("shortens excerpts without changing the ranking, and defaults to 2 KiB", () => {
    const files = { "a.md": note("quartz", "定".repeat(2000)) };
    const [full] = find("quartz", files);
    const [short] = withRules({ excerptBytes: 1000 }, () => find("quartz", files));
    expect(Buffer.byteLength(full!.excerpt)).toBeGreaterThan(RETRIEVED_ENTRY_LIMIT - 3);
    expect(Buffer.byteLength(short!.excerpt)).toBe(999);
    expect(short).toMatchObject({ score: full!.score, reasons: full!.reasons, excerptTruncated: true });
  });
});

describe("both retrieval paths", () => {
  let env: TestEnv | undefined;
  let dir: string | undefined;
  afterEach(() => {
    env?.cleanup();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    env = dir = undefined;
  });

  it("gives the same hits through the platform reader as through the in-process ranker", () => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ctx-relevance-")));
    const files = {
      "session.md": note("authentication flow", "None."),
      "page.md": note("sign-in", "None."),
      "db.md": note("migrations", "Every redirect keeps the original query string."),
      "lint.md": note("components", "rsuite lint rule"),
      "deposit.md": note("deposit", "Read the backend status API first."),
      "split.md": note("split", "前端說明。端點說明。"),
      "misc.md": note("assorted facts", "Falcon pauses its queue over the weekend."),
    };
    for (const [rel, text] of Object.entries(files)) write(path.join(dir, rel), text);
    const view = (entries: ReturnType<typeof find>) => Object.fromEntries(entries.map((e) => [e.rel, [e.score, ...e.reasons]]));
    for (const [query, expected] of [
      ["Fix the sign-in redirect loop", { "page.md": [3, "title:signin"], "session.md": [3, "title:authentication"] }],
      ["會員頁 backend status API", {}],
      ["Assess member backend API status today", {}],
      ["backend status API", { "deposit.md": [3, "content:backend", "content:status", "content:api"] }],
      ["調整前端點擊 shutdown", {}],
      ["change src/Button.tsx to use the rsuite Button", { "lint.md": [1, "content:rsuite"] }],
      ["Investigate why Falcon payout reports arrive late every Monday", { "misc.md": [1, "content:falcon"] }],
      ["Investigate why falcon payout reports arrive late every Monday", {}],
    ] as const) {
      const real = retrieveMemoryFromRoots(query, [{ scope: "project", dir }], MEMORY_RETRIEVAL_DEFAULTS);
      expect(real.skips, query).toEqual({});
      expect(view(real.entries), query).toEqual(expected);
      expect(view(find(query, files)), query).toEqual(expected);
    }
  });

  // AC10: one scorer serves memory retrieval and persona selection. The order and the choice must match the rules-off run.
  const PERSONAS: Record<string, { yaml: string; memory: Record<string, string> }> = {
    payments: { yaml: 'keywords: ["保證金", "refund"]\n', memory: { "deposit.md": note("保證金退款流程", "實作前先確認後端 api 狀態。", "tags: [保證金]\n") } },
    rewards: { yaml: 'keywords: ["獎勵"]\n', memory: { "reward.md": note("司機獎勵活動規則", "前端顯示 api 狀態。", "tags: [獎勵]\n") } },
    identity: { yaml: 'keywords: ["login", "sign-in"]\n', memory: { "auth.md": note("authentication flow", "Tokens expire hourly.") } },
    platform: { yaml: 'keywords: ["queue"]\n', memory: { "queue.md": note("queue drain", "Every update drains the queue.") } },
    ledger: { yaml: 'keywords: ["payout", "reports"]\n', memory: { "misc.md": note("assorted facts", "Falcon pauses its nightly batch over the weekend.") } },
  };
  const wake = (query: string, rules?: Partial<MemoryRetrievalRules>) => withRules(rules, () => {
    env = makeEnv();
    try {
      const project = { ...env.project(), pipeline: { enabled: true, maxReviewRounds: 2 } };
      for (const [name, p] of Object.entries(PERSONAS)) {
        const home = path.join(project.paths.agentsDir, name);
        write(path.join(home, "AGENT.md"), `# ${name}\n`);
        write(path.join(home, "persona.yaml"), p.yaml);
        for (const [f, t] of Object.entries(p.memory)) write(path.join(project.paths.root,"memory",name,f), t);
      }
      const a = assembleWake({ project, agent: project.agents["fe-member"]!, runDir: path.join(project.paths.runs, "r1"), round: 1,
        taskText: query, query, settings: MEMORY_RETRIEVAL_DEFAULTS, repoDir: env.root, deps: { snapshot: plainMemorySnapshot } });
      return { order: a.manifest.persona_candidates.map((c) => c.name), chosen: a.persona?.name,
        memory: Object.fromEntries(a.manifest.persona_candidates.map((c) => [c.name, c.memory])) };
    } finally {
      env.cleanup();
      env = undefined;
    }
  });

  it.each([
    ["前端只讀：評估獎勵進度頁的實作人日，確認 api 狀態", "rewards"],
    ["評估保證金頁的實作人日", "payments"],
    ["Update the queue retry limits", "platform"],
    ["Update the onboarding illustration colours", undefined],
  ])("keeps persona candidate order and choice for: %s", (query, chosen) => {
    const [after, before] = [wake(query), wake(query, { aliases: false, minRelevance: false })];
    expect([after.order, after.chosen]).toEqual([before.order, before.chosen]);
    expect(after.chosen).toBe(chosen);
  });

  it("gives a persona the same memory signal for a rare name as before the minimum existed", () => {
    const query = "Investigate why Falcon payout reports arrive late every Monday";
    const after = wake(query);
    expect(after).toEqual(wake(query, { aliases: false, minRelevance: false }));
    expect(after.memory.ledger).toBeGreaterThan(0);
    expect(wake(query, { distinctNames: false }).memory.ledger).toBe(0);
  });

  it("keeps the order, but an alias hit can lift a persona over the selection threshold", () => {
    const query = "Fix the login and sign-in redirect";
    const before = wake(query, { aliases: false, minRelevance: false });
    const after = wake(query);
    expect(after.order).toEqual(before.order);
    expect([before.chosen, after.chosen]).toEqual([undefined, "identity"]);
  });

  it("applies the threshold to a persona's memory as well", () => {
    const body = snapshot({ "queue.md": note("q", "Every update drains."), "generic.md": note("g", "Read the backend status API first.") });
    expect(rankMemorySnapshot(extractKeywords("Assess member page backend API status"), body, MEMORY_RETRIEVAL_DEFAULTS).entries).toEqual([]);
    expect(rankMemorySnapshot(extractKeywords("Update the onboarding illustration colours"), body, MEMORY_RETRIEVAL_DEFAULTS).entries).toEqual([]);
  });
});
