// #346: Lyceum mail headings are handled by mail structure, and generic Chinese words are weak evidence.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolve, search } from "../packages/lyceum-ctx-tool/src/index.js";
import { assembleWake } from "../src/assemble-wake.js";
import type { Message } from "../src/mailbox.js";
import { extractKeywords, MAX_KEYWORDS, MEMORY_RETRIEVAL_DEFAULTS } from "../src/memory-retrieval.js";
import { memoryRetrievalQuery } from "../src/memory-retrieval-context.js";
import type { Plan } from "../src/plan.js";
import { followupAcceptance } from "../src/run-session.js";
import { followupMessageBody, taskMessageBody } from "../src/task.js";
import { CTX_EVAL_CASES } from "./ctx-eval/fixtures.js";
import { makeEnv, plainMemorySnapshot, write } from "./helpers.js";

const cli = fileURLToPath(new URL("../packages/lyceum-ctx-tool/src/cli.ts", import.meta.url));
const tsx = fileURLToPath(new URL("../node_modules/tsx/dist/loader.mjs", import.meta.url));

const TASK_MAIL = "## Goal\nquartz\n\n## Acceptance criteria\nNone\n\n## Scope\nNone\n\n## Upstream\nNone\n";
const REPLY_MAIL = "## Changes\nbasalt\n\n## Verification\nNone\n\n## Open items\nNone\n\n## Risks\nNone\n";
const HEADING_WORDS = ["goal", "acceptance", "criteria", "scope", "upstream", "changes", "verification", "open", "items", "risks"];

let cwd: string;
beforeEach(() => {
  cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lyceum-mail-headings-")));
});
afterEach(() => fs.rmSync(cwd, { recursive: true, force: true }));

const memory = (files: Record<string, string>) => {
  for (const [file, text] of Object.entries(files)) write(path.join(cwd, "memory", file), text);
};
const found = (query: string) => search({ cwd, query }).matches.map((m) => m.file).sort();

describe("heading words as ordinary search terms (AC1)", () => {
  it.each(["Upstream", "verification", "scope", "retry"])("finds the note by %s through CLI and SDK", (word) => {
    memory({ "upstream.md": "Upstream verification scope retry\n" });
    const run = (...args: string[]) => {
      const out = spawnSync(process.execPath, ["--import", tsx, cli, ...args], { cwd, encoding: "utf8" });
      expect(out.status, out.stderr).toBe(0);
      return JSON.parse(out.stdout);
    };
    const refs = (r: ReturnType<typeof resolve>) => r.items.filter((i) => i.origin?.kind === "memory").map((i) => i.origin?.file);
    expect(found(word)).toEqual(["upstream.md"]);
    expect(run("search", word).matches.map((m: { file: string }) => m.file)).toEqual(["upstream.md"]);
    const sdk = refs(resolve({ cwd, query: word }));
    expect(sdk).toHaveLength(1);
    expect(refs(run("brief", "--query", word))).toEqual(sdk);
  }, 30_000);
});

describe("mail structure (AC2, AC4)", () => {
  it("does not match stored mail by its headings, but does by the same words in the body", () => {
    memory({
      "a.md": TASK_MAIL,
      "b.md": REPLY_MAIL.replaceAll("\n", "\r\n"),
      "body.md": TASK_MAIL.replace("quartz", HEADING_WORDS.join(" ")),
    });
    for (const word of HEADING_WORDS) expect(found(word), word).toEqual(["body.md"]);
    expect(found("quartz")).toEqual(["a.md"]);
    expect(found("basalt")).toEqual(["b.md"]);
  }, 90_000); // macOS spawns a helper per search; 12 searches take about 20 s on CI

  it("keeps the same headings searchable in ordinary Markdown", () => {
    memory({
      "partial.md": "# Release\n\n## Scope\nweb\n\n## Verification\nsmoke\n",
      "fenced.md": "The mail format:\n\n```md\n" + TASK_MAIL + "```\n",
    });
    expect(found("scope")).toEqual(["fenced.md", "partial.md"]);
    expect(found("verification")).toEqual(["partial.md"]);
  });

  it("drops headings, not body words, from a mail used as the query", () => {
    expect(extractKeywords(TASK_MAIL)).toEqual(["quartz", "none"]);
    expect(extractKeywords(TASK_MAIL.replace("quartz", "upstream scope"))).toEqual(["upstream", "scope", "none"]);
    expect(extractKeywords(TASK_MAIL + REPLY_MAIL)).toEqual(["quartz", "none", "basalt"]);
  });

  it("uses the known message type when a delivered mail lacks some required headings", () => {
    const mail = (type: string, body: string) => ({ meta: { type, subject: "retry" }, body }) as unknown as Message;
    const body = "## Changes\nscope fix\n\n## Verification\npassed";
    expect(extractKeywords(memoryRetrievalQuery([mail("reply", body)]))).toEqual(["retry", "scope", "fix", "passed"]);
    expect(extractKeywords(memoryRetrievalQuery([mail("ask", body)]))).toContain("verification");
  });

  // A user's task as run-session delivers it: inline, or a pointer mail plus the verified original text.
  const deliver = (content: string, inline: boolean) => {
    const { subject, body } = taskMessageBody({ source: "text", copyPath: "/run/task.md", content, inline, bytes: Buffer.byteLength(content) });
    const handled = [{ meta: { from: "user", type: "task", subject }, body: body.trim() } as unknown as Message];
    return extractKeywords(memoryRetrievalQuery(handled, inline ? undefined : content));
  };

  describe.each([["inline", true], ["pointer-only", false]] as const)("%s user task", (_name, inline) => {
    it("keeps the headings of ordinary Markdown", () => {
      expect(deliver("# Release\n## Scope\nquartz\n", inline)).toEqual(["release", "scope", "quartz"]);
      expect(deliver("## Scope\nquartz\n", inline)).toEqual(["scope", "quartz"]);
    });

    it.each([["plain", ""], ["with directives", "---\npersona: alpha\n---\n"]])("drops a subject taken from a structural heading: %s", (_case, head) => {
      const keywords = deliver(head + TASK_MAIL, inline);
      expect(keywords).toContain("quartz");
      for (const word of ["goal", "acceptance", "criteria", "scope", "upstream"]) expect(keywords).not.toContain(word);
    });

    it("keeps a real title that uses a heading word", () => {
      expect(deliver(`# Scope cleanup\n\n${TASK_MAIL}`, inline)).toEqual(["scope", "cleanup", "quartz", "none"]);
    });
  });

  describe.each([["without", false], ["with", true]] as const)("user follow-up as delivered, %s earlier steps", (_name, hasSteps) => {
    const followupQuery = (text: string) => {
      const body = followupMessageBody({
        text, hasSteps, acceptance: followupAcceptance("/run/task.md"),
        taskFile: "/run/task.md", reportFile: "/run/done-1.md", handoffLine: " The handoff notes written for follow-ups are in `/shared/index.md`.",
      });
      const subject = text.split("\n").find((l) => l.trim())!.slice(0, 80);
      return memoryRetrievalQuery([{ meta: { from: "user", type: "task", subject }, body: body.trim() } as unknown as Message]);
    };

    it("keeps the user's ordinary Markdown headings and drops the wrapper", () => {
      expect(extractKeywords(followupQuery("# Release\n## Scope\nquartz"))).toEqual(["release", "scope", "quartz"]);
      expect(extractKeywords(followupQuery("## Scope\nquartz"))).toEqual(["scope", "quartz"]);
      expect(extractKeywords(followupQuery("quartz"))).toEqual(["quartz"]);
    });

    it("keeps those headings when the query also carries a fully structured original task", () => {
      expect(extractKeywords(`${TASK_MAIL}\n${followupQuery("# Release\n## Scope\nbasalt")}`)).toEqual(["quartz", "none", "release", "scope", "basalt"]);
    });

    it("drops the headings of a follow-up that is itself fully structured", () => {
      expect(extractKeywords(followupQuery(TASK_MAIL))).toEqual(["quartz", "none"]);
    });
  });

  it("drops a follow-up subject that is a heading line, but keeps a subject written by an agent", () => {
    const mail = (from: string, subject: string) => ({ meta: { from, type: "task", subject }, body: TASK_MAIL }) as unknown as Message;
    expect(extractKeywords(memoryRetrievalQuery([mail("user", "## Goal")]))).toEqual(["quartz", "none"]);
    expect(extractKeywords(memoryRetrievalQuery([mail("lead", "Goal")]))).toEqual(["goal", "quartz", "none"]);
  });
});

describe("long mail and persona scores (AC3)", () => {
  it("keeps a quarter of the keyword budget for plan hints", () => {
    const env = makeEnv();
    try {
      const project = env.project();
      const agent = project.agents["fe-member"]!;
      const quota = MAX_KEYWORDS / 4;
      const mail = MAX_KEYWORDS - quota;
      for (const n of [`hint${quota - 1}`, `hint${quota}`, `topic${mail - 1}`, `topic${mail}`]) {
        write(path.join(agent.memory.global!, `${n}.md`), n);
      }
      const list = (prefix: string) => Array.from({ length: MAX_KEYWORDS }, (_, i) => prefix + i).join(" ");
      const plan: Plan = {
        v: 1, run: "r1", at: "2026-12-17T00:00:00Z", source: "common-agent", playbook: "fix", declared_playbook: null, plan_id: "a".repeat(64),
        choice: { persona: null, skills: [], tier: null, memory: { hint: list("hint"), scopes: ["global"] } },
        baseline: { persona: null, skills: [], persona_candidates: [] },
        playbook_guideline: {}, confidence: 1, reasons: {}, fallback_reason: null,
      };
      const query = `## Goal\n## Acceptance criteria\n## Scope\n## Upstream\n${list("topic")}`;
      const a = assembleWake({ project, agent, plan, runDir: env.root, round: 1, taskText: "fix", query, settings: MEMORY_RETRIEVAL_DEFAULTS, repoDir: env.repo, deps: { snapshot: plainMemorySnapshot } });
      expect(a.retrieved.entries.map((e) => e.rel).sort()).toEqual([`hint${quota - 1}.md`, `topic${mail - 1}.md`]);
    } finally {
      env.cleanup();
    }
  });

  // Expected scores were recorded on 7d24861, before heading words left the general stopword list.
  it.each([
    ["no heading words", "Repair the quartz sync retry for the backend gardening flow", ["alpha 0.45 1 0.75", "beta 0.325 1 0.125", "gamma 0 0 0", "lead 0 0 0", "qa-member 0 0 0"]],
    ["heading words in prose", "Repair the quartz sync retry and check the open scope changes", ["alpha 0.45 1 0.75", "beta 0 0 0", "gamma 0 0 0", "lead 0 0 0", "qa-member 0 0 0"]],
    ["inferred from prose", "Repair the basalt sync retry and check the open scope changes", ["gamma 0.4 0 0", "alpha 0 0 0", "beta 0 0 0", "lead 0 0 0", "qa-member 0 0 0"]],
  ])("keeps persona candidate scores and order: %s", (_name, query, expected) => {
    const env = makeEnv();
    try {
      const project = { ...env.project(), pipeline: { enabled: true, maxReviewRounds: 2 } };
      const add = (name: string, files: Record<string, string>) => {
        for (const [f, text] of Object.entries(files)) write(f.startsWith("memory/") ? path.join(project.paths.root,"memory",name,f.slice(7)) : path.join(project.paths.agentsDir, name, f), text);
      };
      add("alpha", { "AGENT.md": "# alpha\n", "persona.yaml": 'keywords: ["quartz"]\n', "memory/quartz.md": "quartz sync retry backoff\n" });
      add("beta", { "AGENT.md": "# beta\n", "persona.yaml": 'keywords: ["gardening"]\n', "memory/other.md": "gardening notes\n" });
      add("gamma", { "AGENT.md": "Basalt sync specialist. Owns open scope changes and verification.\n" });
      const a = assembleWake({ project, agent: project.agents["fe-member"]!, runDir: env.root, round: 1, taskText: query, query, settings: MEMORY_RETRIEVAL_DEFAULTS, repoDir: env.root, deps: { snapshot: plainMemorySnapshot } });
      expect(a.manifest.persona_candidates.map((c) => [c.name, c.total, c.keywords, c.memory].join(" "))).toEqual(expected);
    } finally {
      env.cleanup();
    }
  });
});

describe("generic Chinese words (AC5)", () => {
  const query = (id: string) => CTX_EVAL_CASES.find((c) => c.id === id)!.query;
  const load = () => {
    const { files } = CTX_EVAL_CASES.find((c) => c.id === "generic-zh-deposit-1")!;
    for (const [file, text] of Object.entries(files)) write(path.join(cwd, path.relative("project", file)), text);
  };

  it.each(["generic-zh-deposit-1", "generic-zh-deposit-2"])("does not match a note on generic words alone: %s", (id) => {
    load();
    expect(found(query(id))).toEqual([]);
  });

  it("still matches on a specific word, with the generic words left in its score", () => {
    load();
    const matches = search({ cwd, query: query("generic-zh-reward-positive") }).matches;
    expect(matches.map((m) => [m.file, m.score])).toEqual([["driver-reward.md", 12]]);
  });

  it.each(["後端", "狀態", "後端狀態", "api"])("still finds notes when the topic itself is %s", (topic) => {
    load();
    expect(found(topic)).toEqual(["deposit-refund.md", "driver-reward.md"]);
  });

  it("keeps a specific compound that contains a generic word", () => {
    memory({ "machine.md": "狀態機說明\n", "other.md": "狀態說明\n" });
    expect(found("調整狀態機 shutdown")).toEqual(["machine.md"]);
  });

  it("does not treat api as generic in a query without generic Chinese words", () => {
    memory({ "api.md": "conventions for the api\n" });
    expect(found("api pagination")).toEqual(["api.md"]);
  });
});
