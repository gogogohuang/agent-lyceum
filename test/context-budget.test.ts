import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Invoker, WakeResult } from "../src/adapters/index.js";
import { ConfigError } from "../src/config.js";
import { runTeam } from "../src/dispatcher.js";
import { outboxDir } from "../src/policy.js";
import {
  buildSystemPromptParts,
  buildUserPrompt,
  buildUserPromptParts,
  buildUserPromptWithSelection,
  promptSourceBytes,
} from "../src/prompt.js";
import { soloProject } from "../src/solo.js";
import { prepareTask } from "../src/task.js";
import { WAKE_METRICS_FILE, type WakeMetricRow } from "../src/wake-metrics.js";
import { FULL_DONE, makeEnv, makeMemoryEnv, withSections, write, type TestEnv } from "./helpers.js";
import type { Message } from "../src/mailbox.js";

let env: TestEnv;
afterEach(() => env?.cleanup());

const OK: WakeResult = { ok: true, text: "", exitCode: 0, timedOut: false };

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

describe("null-budget byte identity", () => {
  it("solo and team user prompts match the legacy assembly when budget is null", () => {
    env = makeMemoryEnv();
    const team = env.project();
    const lead = team.agents[team.lead]!;
    const member = team.agents["fe-member"]!;
    const unread: Message[] = [
      msg({ id: "m1", from: "user", type: "task", subject: "do" }, withSections("task", "please"), path.join(env.root, "m1.md")),
      msg({ id: "m2", from: "fe-member", type: "reply", subject: "later" }, withSections("reply", "queued"), path.join(env.root, "m2.md")),
    ];

    const teamNull = buildUserPromptWithSelection(team, lead, unread, 1, false, undefined, { maxOptionalBytes: null });
    const teamDefault = buildUserPromptParts(team, lead, unread, 1, false);
    expect(join(teamNull.parts)).toBe(join(teamDefault));
    expect(join(teamNull.partsBeforeSelection)).toBe(join(teamNull.parts));
    expect(teamNull.selection.excluded).toEqual([]);

    const solo = soloProject(team, "fe-member");
    const soloAgent = solo.agents["fe-member"]!;
    const soloNull = buildUserPromptWithSelection(solo, soloAgent, unread.slice(0, 1), 1, false, undefined, {
      maxOptionalBytes: null,
    });
    expect(join(soloNull.parts)).toBe(buildUserPrompt(solo, soloAgent, unread.slice(0, 1), 1, false));
    expect(soloNull.selection.excluded).toEqual([]);

    const withBudget = buildUserPromptWithSelection(team, member, unread, 1, false, { text: "user ask" }, { maxOptionalBytes: 0 });
    expect(withBudget.selection.excluded.length).toBeGreaterThan(0);
    expect(withBudget.selection.excluded.every((i) => !i.required)).toBe(true);
    expect(join(withBudget.parts).length).toBeLessThan(join(withBudget.partsBeforeSelection).length);
    expect(join(withBudget.parts)).toContain("<shared_context");
    expect(join(withBudget.parts)).toContain("<messages");
    expect(join(withBudget.parts)).not.toContain('"later"');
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
