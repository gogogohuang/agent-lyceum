import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { Invoker, WakeResult } from "../src/adapters/index.js";
import { ConfigError } from "../src/config.js";
import { runTeam } from "../src/dispatcher.js";
import type { Message } from "../src/mailbox.js";
import { outboxDir } from "../src/policy.js";
import {
  buildSystemPromptParts,
  buildUserPrompt,
  buildUserPromptParts,
  buildUserPromptWithSelection,
  promptSourceBytes,
} from "../src/prompt.js";
import { bindRunProject } from "../src/run-store.js";
import { soloProject } from "../src/solo.js";
import { prepareTask } from "../src/task.js";
import { WAKE_METRICS_FILE, type WakeMetricRow } from "../src/wake-metrics.js";
import { FULL_DONE, makeEnv, makeMemoryEnv, withSections, write, type TestEnv } from "./helpers.js";

let env: TestEnv;
afterEach(() => env?.cleanup());

const OK: WakeResult = { ok: true, text: "", exitCode: 0, timedOut: false };

/** Same run id as the origin/main capture script (test/fixtures/context-budget-main/META.json). */
const GOLDEN_RUN = "20261209T120000000Z-abcdef0123456789abcdef0123456789";
const GOLDEN_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "context-budget-main");

function msg(
  partial: Partial<Message["meta"]> & Pick<Message["meta"], "id" | "from" | "type" | "subject">,
  body: string,
  file: string,
): Message {
  return {
    file,
    body,
    meta: {
      to: "lead",
      thread: partial.thread ?? partial.id,
      created: partial.created ?? "2026-01-01T00:00:00.000Z",
      ...partial,
    },
  };
}

function join(parts: { text: string }[]): string {
  return parts.map((p) => p.text).join("");
}

function normalize(text: string, roots: string[]): string {
  let out = text;
  const ordered = [...new Set(roots.filter(Boolean))].sort((a, b) => b.length - a.length);
  for (const r of ordered) out = out.split(r).join("<ROOT>");
  const home = os.homedir();
  if (home) out = out.split(home).join("<HOME>");
  const envHome = process.env.HOME;
  if (envHome && envHome !== home) out = out.split(envHome).join("<HOME>");
  return out;
}

/** Fixture matching the origin/main capture: global + project + task MEMORY.md present. */
function seedBudgetGolden(env: TestEnv) {
  const runDir = path.join(env.root, GOLDEN_RUN);
  fs.mkdirSync(runDir, { recursive: true });
  const team = bindRunProject(env.project(), runDir, "run");
  const lead = team.agents[team.lead]!;
  for (const [dir, text] of [
    [lead.memory.global!, "- [g](g.md) — global lesson\n"],
    [lead.memory.project!, "- [p](p.md) — project lesson\n"],
    [lead.memory.task!, "- [t](t.md) — task lesson\n"],
  ] as const) {
    write(path.join(dir, "MEMORY.md"), text);
  }
  write(path.join(team.paths.shared, "common", "COMMON.md"), "shared common for budget golden\n");

  const solo = soloProject(team, "fe-member");
  const soloAgent = solo.agents["fe-member"]!;
  for (const [dir, text] of [
    [soloAgent.memory.global!, "- [g](g.md) — global lesson\n"],
    [soloAgent.memory.project!, "- [p](p.md) — project lesson\n"],
    [soloAgent.memory.task!, "- [t](t.md) — task lesson\n"],
  ] as const) {
    write(path.join(dir, "MEMORY.md"), text);
  }

  const one: Message[] = [
    msg({ id: "m1", from: "user", type: "task", subject: "do" }, withSections("task", "please"), path.join(env.root, "m1.md")),
  ];
  const two: Message[] = [
    ...one,
    msg({ id: "m2", from: "fe-member", type: "reply", subject: "later" }, withSections("reply", "queued"), path.join(env.root, "m2.md")),
  ];
  return { team, lead, solo, soloAgent, one, two, roots: [env.root, env.home, env.repo] };
}

describe("max_optional_bytes config", () => {
  it("defaults to unset (legacy) and accepts null or a non-negative integer", () => {
    env = makeEnv();
    expect(env.project().dispatcher.max_optional_bytes).toBeUndefined();

    env.editProjectYaml((t) => t.replace("wake_timeout_sec: 600", "wake_timeout_sec: 600\n  max_optional_bytes: null"));
    expect(env.project().dispatcher.max_optional_bytes).toBeNull();

    env.editProjectYaml((t) => t.replace("max_optional_bytes: null", "max_optional_bytes: 0"));
    expect(env.project().dispatcher.max_optional_bytes).toBe(0);

    env.editProjectYaml((t) => t.replace("max_optional_bytes: 0", "max_optional_bytes: 4096"));
    expect(env.project().dispatcher.max_optional_bytes).toBe(4096);
  });

  it("rejects negative, non-integer, and string values with the usual ConfigError path", () => {
    env = makeEnv();
    for (const bad of ["-1", "1.5", '"big"']) {
      env.editProjectYaml((t) =>
        t.includes("max_optional_bytes:")
          ? t.replace(/max_optional_bytes: .*/, `max_optional_bytes: ${bad}`)
          : t.replace("wake_timeout_sec: 600", `wake_timeout_sec: 600\n  max_optional_bytes: ${bad}`),
      );
      expect(() => env.project()).toThrow(ConfigError);
      env.editProjectYaml((t) => t.replace(/max_optional_bytes: .*\n/, ""));
    }
  });
});

describe("origin/main byte identity (pinned goldens)", () => {
  it("null/unset and a large budget reproduce origin/main prompts for team and solo", () => {
    env = makeMemoryEnv("budget-golden");
    const { team, lead, solo, soloAgent, one, two, roots } = seedBudgetGolden(env);

    const cases = [
      { name: "team-no-queue.user.txt", project: team, agent: lead, unread: one },
      { name: "team-queued.user.txt", project: team, agent: lead, unread: two },
      { name: "solo-no-queue.user.txt", project: solo, agent: soloAgent, unread: one },
      { name: "solo-queued.user.txt", project: solo, agent: soloAgent, unread: two },
    ] as const;

    for (const c of cases) {
      const golden = fs.readFileSync(path.join(GOLDEN_DIR, c.name), "utf8");
      const unset = normalize(buildUserPrompt(c.project, c.agent, c.unread, 1, false), roots);
      const withNull = normalize(
        join(buildUserPromptWithSelection(c.project, c.agent, c.unread, 1, false, undefined, { maxOptionalBytes: null }).parts),
        roots,
      );
      const large = normalize(
        join(
          buildUserPromptWithSelection(c.project, c.agent, c.unread, 1, false, undefined, {
            maxOptionalBytes: 1_000_000,
          }).parts,
        ),
        roots,
      );
      expect(unset, `${c.name} unset`).toBe(golden);
      expect(withNull, `${c.name} null`).toBe(golden);
      expect(large, `${c.name} large budget`).toBe(golden);
    }
  });
});

describe("required memory vs optional queued titles", () => {
  it("keeps every memory block under budget 0 and only drops queued titles", () => {
    env = makeMemoryEnv("budget-golden");
    const { team, lead, two } = seedBudgetGolden(env);

    const sel = buildUserPromptWithSelection(team, lead, two, 1, false, undefined, { maxOptionalBytes: 0 });
    expect(sel.selection.excluded.length).toBeGreaterThan(0);
    expect(sel.selection.excluded.every((i) => !i.required && i.source === "mailbox")).toBe(true);
    expect(sel.selection.excluded.every((i) => i.id.startsWith("queued:"))).toBe(true);

    const text = join(sel.parts);
    expect(text).toContain('scope="global"');
    expect(text).toContain('scope="project"');
    expect(text).toContain('scope="task"');
    expect(text).toContain("<queued_messages");
    expect(text).toContain("</queued_messages>");
    expect(text).not.toContain('"later"');

    // No queued mail → nothing optional → excluded empty even at budget 0.
    const noQueue = buildUserPromptWithSelection(team, lead, two.slice(0, 1), 1, false, undefined, {
      maxOptionalBytes: 0,
    });
    expect(noQueue.selection.excluded).toEqual([]);
  });
});

describe("wake metrics selection fields (fake invoker)", () => {
  it("records before/after bytes and context item refs on each wake row", async () => {
    env = makeMemoryEnv();
    env.editProjectYaml((t) => t.replace("wake_timeout_sec: 600", "wake_timeout_sec: 600\n  max_optional_bytes: 0"));
    const project = env.project();
    expect(project.dispatcher.max_optional_bytes).toBe(0);

    const runDir = path.join(project.paths.runs, "run-budget");
    const invoker: Invoker = async (i) => {
      write(
        path.join(outboxDir(i.project, i.agent.name), "done.md"),
        `---\ntype: done\nsubject: done\noutcome: completed\n---\n\n${FULL_DONE}\n`,
      );
      return OK;
    };

    const task = prepareTask({ text: "go", cwd: env.root, runDir });
    await runTeam({ project, task, runDir, invoker, log: () => {}, sleep: async () => {} });

    const rows = fs
      .readFileSync(path.join(runDir, WAKE_METRICS_FILE), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as WakeMetricRow);
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.contextBytesBeforeSelection).toBeTypeOf("number");
      expect(row.contextBytes).toBeTypeOf("number");
      expect(row.contextBytesBeforeSelection!).toBeGreaterThanOrEqual(row.contextBytes!);
      expect(Array.isArray(row.includedContext)).toBe(true);
      expect(Array.isArray(row.excludedContext)).toBe(true);
      for (const ex of row.excludedContext ?? []) {
        expect(ex.id.length).toBeGreaterThan(0);
        expect(["protocol", "persona", "project", "memory", "mailbox", "redo"]).toContain(ex.source);
      }
    }

    const lead = project.agents[project.lead]!;
    const sys = buildSystemPromptParts(project, lead);
    const a = buildUserPromptParts(project, lead, [], 1, false);
    const b = buildUserPromptWithSelection(project, lead, [], 1, false, undefined, { maxOptionalBytes: null }).parts;
    expect(promptSourceBytes([...sys, ...a])).toEqual(promptSourceBytes([...sys, ...b]));
  });
});
