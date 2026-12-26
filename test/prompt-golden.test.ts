/**
 * Golden matrix for prompt assembly (issue #209 PR-A).
 *
 * Regenerate fixtures from the current string APIs:
 *   UPDATE_GOLDEN=1 npx vitest run test/prompt-golden.test.ts
 *
 * Default mode only compares. Fixtures must stay byte-identical across the
 * parts-API refactor. Temp roots are normalized to `<ROOT>` (and related
 * placeholders) so fixtures do not embed machine paths or the home directory name.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { Message } from "../src/mailbox.js";
import { commonFile, proposalsDir, recordsKindDir, sharedIndex } from "../src/policy.js";
import {
  buildSoloSystemPrompt,
  buildSystemPrompt,
  buildUserPrompt,
} from "../src/prompt.js";
import * as promptMod from "../src/prompt.js";
import { redoUserPrompt, retryPrompt, type PriorAttempt } from "../src/redo.js";
import * as redoMod from "../src/redo.js";
import { bindRunProject } from "../src/run-store.js";
import { soloProject } from "../src/solo.js";
import { makeEnv, makeMemoryEnv, registerReviewer, write, type TestEnv } from "./helpers.js";

/** Present after the parts refactor; fixture generation from unmodified code must still run. */
type PromptSource = "protocol" | "persona" | "project" | "memory" | "mailbox" | "redo";
type PromptSegment = { source: PromptSource; text: string };
type PartsApi = {
  buildSystemPromptParts: typeof promptMod extends { buildSystemPromptParts: infer F } ? F : never;
  buildUserPromptParts: typeof promptMod extends { buildUserPromptParts: infer F } ? F : never;
  promptSourceBytes: (parts: readonly PromptSegment[]) => { total: number; bySource: Record<PromptSource, number> };
  redoUserPromptParts: (
    base: PromptSegment[],
    o: { attempt: number; error?: string; prior: PriorAttempt[]; drafts: string; taskMemory?: string },
  ) => PromptSegment[];
};

const partsApi = promptMod as unknown as Partial<PartsApi>;
const redoPartsApi = redoMod as unknown as Partial<PartsApi>;
const HAS_PARTS =
  typeof partsApi.buildSystemPromptParts === "function" &&
  typeof partsApi.buildUserPromptParts === "function" &&
  typeof partsApi.promptSourceBytes === "function" &&
  typeof redoPartsApi.redoUserPromptParts === "function";
/** When set, fixtures are compared against pre-refactor string APIs; parts exports may be absent. */
const GOLDEN_BASELINE = process.env.GOLDEN_BASELINE === "1";

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "prompt-golden");
const RUN = "20261209T120000000Z-abcdef0123456789abcdef0123456789";
const SOURCES: readonly PromptSource[] = ["protocol", "persona", "project", "memory", "mailbox", "redo"];

let env: TestEnv;
afterEach(() => env?.cleanup());

type CaseResult = {
  name: string;
  system: string;
  user: string;
  /** Roots to replace with `<ROOT>` (longest first). */
  roots: string[];
  userRetry?: string;
  userRedo?: string;
  userRedoDrafts?: string;
  /** Present after the parts refactor; used for invariant checks. */
  systemParts?: PromptSegment[];
  userParts?: PromptSegment[];
  retryParts?: PromptSegment[];
  redoParts?: PromptSegment[];
  redoDraftsParts?: PromptSegment[];
};

function normalize(text: string, roots: string[]): string {
  let out = text;
  const ordered = [...new Set(roots.filter(Boolean))].sort((a, b) => b.length - a.length);
  for (const r of ordered) out = out.split(r).join("<ROOT>");
  out = out.replaceAll("/private<ROOT>", "<ROOT>");
  // Belt-and-braces: never leave a real home directory path in a committed fixture.
  const home = os.homedir();
  if (home) out = out.split(home).join("<HOME>");
  const envHome = process.env.HOME;
  if (envHome && envHome !== home) out = out.split(envHome).join("<HOME>");
  return out;
}

function fixture(name: string, text: string): void {
  const file = path.join(FIXTURES, name);
  if (process.env.UPDATE_GOLDEN) {
    fs.mkdirSync(FIXTURES, { recursive: true });
    fs.writeFileSync(file, text);
    return;
  }
  expect(fs.existsSync(file), `missing fixture ${name}; generate with UPDATE_GOLDEN=1`).toBe(true);
  expect(text, name).toBe(fs.readFileSync(file, "utf8"));
}

function msg(
  i: number,
  over: Partial<Message["meta"]> & { body?: string; file?: string } = {},
): Message {
  const { body, file, ...meta } = over;
  return {
    meta: {
      id: `id${i}`,
      from: "fe-member",
      to: "lead",
      thread: "t1",
      type: "reply",
      subject: `s${i}`,
      created: "2026-01-01T00:00:00Z",
      ...meta,
    },
    body: body ?? `body ${i}`,
    file: file ?? `/inbox/lead/m${i}.md`,
  };
}

function seedCommonAndMemory(p: ReturnType<TestEnv["project"]>, agentName: string): void {
  write(commonFile(p), "# shared\n目標：穩定 🚀\n中文與 emoji 測試\n");
  const agent = p.agents[agentName]!;
  for (const dir of [...Object.values(agent.sharedMemory ?? {}), agent.memory.global, agent.memory.project, agent.memory.task].filter(
    (d): d is string => !!d,
  )) {
    write(path.join(dir, "MEMORY.md"), `- lesson: 用 UTF-8 算位元組 📎\n`);
  }
}

function putProposal(p: ReturnType<TestEnv["project"]>, name: string): void {
  write(
    path.join(proposalsDir(p), "lessons", `${name}.md`),
    `---\nstatus: proposed\ndate: 2026-12-01\ntitle: Golden proposal\nproposed_by: fe-member\nrun: ${RUN}\nevidence:\n  - mail: m1\n---\nfacts\n`,
  );
}

function putRecord(p: ReturnType<TestEnv["project"]>, kind: "decisions" | "lessons", id: string, title: string): void {
  write(
    path.join(recordsKindDir(p, kind), `${id}.md`),
    `---\nstatus: active\ndate: 2026-12-01\ntitle: ${title}\n---\n## Context\nc\n## Decision\nd\n## Alternatives\na\n## Consequences\nx\n`,
  );
}

function prior(): PriorAttempt {
  return { id: "claim-a1", claimId: "claim", n: 1, error: "boom", parked: ["a.md"] };
}

function draftsBlock(): string {
  return [
    "# Drafts from your failed attempt (unverified, not delivered)",
    "These files were in your outbox when an earlier attempt at this message failed. They were set aside and never delivered; they may be incomplete or wrong. Check them against the repository before reusing any of them.",
    "",
    "## mail/attempts/claim-a1/outbox/a.md (attempt 1, boom)",
    "```",
    "draft 內容 ✨",
    "```",
  ].join("\n");
}

function withRedoVariants(c: Omit<CaseResult, "userRetry" | "userRedo" | "userRedoDrafts" | "retryParts" | "redoParts" | "redoDraftsParts"> & { taskMemory?: string }): CaseResult {
  const oBase = { prior: [] as PriorAttempt[], drafts: "", taskMemory: c.taskMemory };
  const userRetry = retryPrompt(c.user, "boom", { drafts: false, taskMemory: c.taskMemory });
  const userRedo = redoUserPrompt(c.user, { attempt: 0, prior: [prior()], drafts: "", taskMemory: c.taskMemory });
  const userRedoDrafts = redoUserPrompt(c.user, { attempt: 0, prior: [prior()], drafts: draftsBlock(), taskMemory: c.taskMemory });
  const out: CaseResult = { ...c, userRetry, userRedo, userRedoDrafts };
  if (c.userParts && redoPartsApi.redoUserPromptParts) {
    const redoParts = redoPartsApi.redoUserPromptParts;
    out.retryParts = redoParts(c.userParts, { attempt: 1, error: "boom", ...oBase });
    out.redoParts = redoParts(c.userParts, { attempt: 0, prior: [prior()], drafts: "", taskMemory: c.taskMemory });
    out.redoDraftsParts = redoParts(c.userParts, {
      attempt: 0,
      prior: [prior()],
      drafts: draftsBlock(),
      taskMemory: c.taskMemory,
    });
  }
  return out;
}

function systemParts(p: ReturnType<TestEnv["project"]>, agent: Parameters<typeof buildSystemPrompt>[1]): PromptSegment[] | undefined {
  return HAS_PARTS ? partsApi.buildSystemPromptParts!(p, agent) : undefined;
}

function userParts(
  p: ReturnType<TestEnv["project"]>,
  agent: Parameters<typeof buildUserPrompt>[1],
  unread: Message[],
  handleCount?: number,
  handoff?: boolean,
  userTask?: { text: string; file?: string },
): PromptSegment[] | undefined {
  return HAS_PARTS ? partsApi.buildUserPromptParts!(p, agent, unread, handleCount, handoff, userTask) : undefined;
}

function teamBound(opts?: { memory?: boolean; reviewer?: boolean; instances?: boolean }) {
  env = opts?.memory ? makeMemoryEnv() : makeEnv();
  if (opts?.reviewer) registerReviewer(env, "cli-reviewer");
  const base = env.project();
  const runDir = path.join(env.root, RUN);
  const table = opts?.instances ? { roles: { "fe-member": ["fe-member", "fe-member--2"] } } : undefined;
  const p = bindRunProject(base, runDir, "run", table);
  return p;
}

/** Build every golden case against a fresh temp project. */
function matrix(): CaseResult[] {
  const cases: CaseResult[] = [];

  // 1) team lead, empty mailbox
  {
    const p = teamBound();
    seedCommonAndMemory(p, p.lead);
    const agent = p.agents[p.lead]!;
    cases.push(
      withRedoVariants({
        name: "team-lead-empty",
        system: buildSystemPrompt(p, agent),
        user: buildUserPrompt(p, agent, []),
        roots: [env.root, env.home, env.repo],
        systemParts: systemParts(p, agent),
        userParts: userParts(p, agent, []),
        taskMemory: agent.memory.task,
      }),
    );
    env.cleanup();
  }

  // 2) team member, empty mailbox
  {
    const p = teamBound();
    seedCommonAndMemory(p, "fe-member");
    const agent = p.agents["fe-member"]!;
    cases.push(
      withRedoVariants({
        name: "team-member-empty",
        system: buildSystemPrompt(p, agent),
        user: buildUserPrompt(p, agent, []),
        roots: [env.root, env.home, env.repo],
        systemParts: systemParts(p, agent),
        userParts: userParts(p, agent, []),
        taskMemory: agent.memory.task,
      }),
    );
    env.cleanup();
  }

  // 3) lead with mail batch + queued
  {
    const p = teamBound();
    seedCommonAndMemory(p, p.lead);
    const agent = p.agents[p.lead]!;
    const unread = [
      msg(1, { from: "fe-member", type: "reply", subject: "first", body: "回覆一 😀" }),
      msg(2, { from: "fe-member", type: "reply", subject: "second", body: "回覆二" }),
      msg(3, { from: "qa-member", type: "reply", subject: "queued", body: "later", file: "/inbox/lead/m3.md" }),
    ];
    cases.push(
      withRedoVariants({
        name: "team-lead-mail-batch",
        system: buildSystemPrompt(p, agent),
        user: buildUserPrompt(p, agent, unread, 2),
        roots: [env.root, env.home, env.repo],
        systemParts: systemParts(p, agent),
        userParts: userParts(p, agent, unread, 2),
        taskMemory: agent.memory.task,
      }),
    );
    env.cleanup();
  }

  // 4) member with user task + mail
  {
    const p = teamBound();
    seedCommonAndMemory(p, "fe-member");
    const agent = p.agents["fe-member"]!;
    const unread = [msg(1, { from: "lead", to: "fe-member", type: "task", subject: "do it", body: "請改按鈕 🔵" })];
    const userTask = { text: "Make the button 藍色\n", file: path.join(env.root, "task.md") };
    cases.push(
      withRedoVariants({
        name: "team-member-user-task",
        system: buildSystemPrompt(p, agent),
        user: buildUserPrompt(p, agent, unread, 1, false, userTask),
        roots: [env.root, env.home, env.repo],
        systemParts: systemParts(p, agent),
        userParts: userParts(p, agent, unread, 1, false, userTask),
        taskMemory: agent.memory.task,
      }),
    );
    env.cleanup();
  }

  // 5) reviewer role
  {
    const p = teamBound({ reviewer: true });
    seedCommonAndMemory(p, "cli-reviewer");
    const agent = p.agents["cli-reviewer"]!;
    const unread = [msg(1, { from: "lead", to: "cli-reviewer", type: "task", subject: "review", body: "請審查" })];
    cases.push(
      withRedoVariants({
        name: "team-reviewer",
        system: buildSystemPrompt(p, agent),
        user: buildUserPrompt(p, agent, unread),
        roots: [env.root, env.home, env.repo],
        systemParts: systemParts(p, agent),
        userParts: userParts(p, agent, unread),
        taskMemory: agent.memory.task,
      }),
    );
    env.cleanup();
  }

  // 6) instance k>=2 with shared memory
  {
    const p = teamBound({ memory: true, instances: true });
    const agent = p.agents["fe-member--2"]!;
    seedCommonAndMemory(p, "fe-member--2");
    const unread = [msg(1, { from: "lead", to: "fe-member--2", type: "task", subject: "parallel", body: "instance work" })];
    cases.push(
      withRedoVariants({
        name: "team-instance-2",
        system: buildSystemPrompt(p, agent),
        user: buildUserPrompt(p, agent, unread),
        roots: [env.root, env.home, env.repo],
        systemParts: systemParts(p, agent),
        userParts: userParts(p, agent, unread),
        taskMemory: agent.memory.task,
      }),
    );
    env.cleanup();
  }

  // 7) handoff / reopened
  {
    const p = teamBound();
    seedCommonAndMemory(p, "fe-member");
    const idx = sharedIndex(p)!;
    write(idx, "- decided: 用 sessions，不要 JWT 🔑\n");
    const agent = p.agents["fe-member"]!;
    cases.push(
      withRedoVariants({
        name: "team-handoff",
        system: buildSystemPrompt(p, agent),
        user: buildUserPrompt(p, agent, [], 1, true),
        roots: [env.root, env.home, env.repo],
        systemParts: systemParts(p, agent),
        userParts: userParts(p, agent, [], 1, true),
        taskMemory: agent.memory.task,
      }),
    );
    env.cleanup();
  }

  // 8) pending proposals + records (lead)
  {
    const p = teamBound();
    seedCommonAndMemory(p, p.lead);
    putProposal(p, "abcdef01-a");
    putRecord(p, "decisions", "use-sessions", "Use sessions");
    putRecord(p, "lessons", "utf8-bytes", "Count UTF-8 bytes 中文");
    const agent = p.agents[p.lead]!;
    cases.push(
      withRedoVariants({
        name: "team-lead-proposals",
        system: buildSystemPrompt(p, agent),
        user: buildUserPrompt(p, agent, []),
        roots: [env.root, env.home, env.repo],
        systemParts: systemParts(p, agent),
        userParts: userParts(p, agent, []),
        taskMemory: agent.memory.task,
      }),
    );
    env.cleanup();
  }

  // 9) lead handles a user-originated task mail through the mailbox
  {
    const p = teamBound();
    write(commonFile(p), "# shared\n目標：穩定 🚀\n中文與 emoji 測試\n");
    const agent = p.agents[p.lead]!;
    for (const dir of [agent.memory.global, agent.memory.project, agent.memory.task].filter((d): d is string => !!d)) {
      write(path.join(dir, "MEMORY.md"), `- lesson: 用 UTF-8 算位元組 📎\n`);
    }
    const unread = [
      msg(1, {
        from: "user",
        to: "lead",
        type: "task",
        subject: "user asks",
        body: "請實作按鈕 🟢\n\n## Goal\nx\n## Acceptance criteria\n- `npm test`\n## Scope\nNone\n## Upstream\nNone",
      }),
    ];
    cases.push(
      withRedoVariants({
        name: "team-lead-user-task-mail",
        system: buildSystemPrompt(p, agent),
        user: buildUserPrompt(p, agent, unread),
        roots: [env.root, env.home, env.repo],
        systemParts: systemParts(p, agent),
        userParts: userParts(p, agent, unread),
        taskMemory: agent.memory.task,
      }),
    );
    env.cleanup();
  }

  // 10) solo run --agent
  {
    env = makeEnv();
    const p = bindRunProject(soloProject(env.project(), "fe-member"), path.join(env.root, RUN), "run");
    seedCommonAndMemory(p, "fe-member");
    const agent = p.agents["fe-member"]!;
    const system = buildSoloSystemPrompt(p, agent);
    const unread = [msg(1, { from: "user", type: "task", subject: "solo", body: "alone 任務" })];
    const user = buildUserPrompt(p, agent, unread);
    cases.push(
      withRedoVariants({
        name: "solo-agent",
        system,
        user,
        roots: [env.root, env.home, env.repo],
        systemParts: systemParts(p, agent),
        userParts: userParts(p, agent, unread),
        taskMemory: agent.memory.task,
      }),
    );
    env.cleanup();
  }

  // 11) empty mailbox multi-byte stress on member (CJK + emoji already in common/memory)
  {
    const p = teamBound();
    write(commonFile(p), "🔥🔥🔥 很長的中文內容用來確認 UTF-8 位元組不是字元數\n");
    const agent = p.agents["fe-member"]!;
    write(path.join(agent.memory.global!, "MEMORY.md"), "- 你好 世界 🌍\n");
    cases.push(
      withRedoVariants({
        name: "team-member-multibyte",
        system: buildSystemPrompt(p, agent),
        user: buildUserPrompt(p, agent, []),
        roots: [env.root, env.home, env.repo],
        systemParts: systemParts(p, agent),
        userParts: userParts(p, agent, []),
        taskMemory: agent.memory.task,
      }),
    );
    env.cleanup();
  }

  return cases;
}

function joinParts(parts: readonly PromptSegment[]): string {
  return parts.map((p) => p.text).join("");
}

function assertParts(parts: readonly PromptSegment[], expected: string, label: string): void {
  expect(joinParts(parts), `${label}: join(parts) === string`).toBe(expected);
  for (const p of parts) {
    expect(SOURCES, `${label}: known source ${p.source}`).toContain(p.source);
  }
  const bytes = partsApi.promptSourceBytes!(parts);
  expect(bytes.total, `${label}: total UTF-8 bytes`).toBe(Buffer.byteLength(expected, "utf8"));
  const sum = SOURCES.reduce((n, s) => n + bytes.bySource[s], 0);
  expect(sum, `${label}: per-source sum`).toBe(bytes.total);
}

describe("prompt golden fixtures (string APIs)", () => {
  it("matches committed fixtures for the matrix (system, user, retry, redo)", () => {
    const cases = matrix();
    expect(cases.map((c) => c.name).sort()).toEqual(
      [
        "solo-agent",
        "team-handoff",
        "team-instance-2",
        "team-lead-empty",
        "team-lead-mail-batch",
        "team-lead-proposals",
        "team-lead-user-task-mail",
        "team-member-empty",
        "team-member-multibyte",
        "team-member-user-task",
        "team-reviewer",
      ].sort(),
    );

    for (const c of cases) {
      const roots = c.roots;
      fixture(`${c.name}.system.txt`, normalize(c.system, roots));
      fixture(`${c.name}.user.txt`, normalize(c.user, roots));
      fixture(`${c.name}.user.retry.txt`, normalize(c.userRetry!, roots));
      fixture(`${c.name}.user.redo.txt`, normalize(c.userRedo!, roots));
      fixture(`${c.name}.user.redo-drafts.txt`, normalize(c.userRedoDrafts!, roots));

      // Fixtures must not leak the real home directory name.
      for (const kind of ["system", "user", "user.retry", "user.redo", "user.redo-drafts"] as const) {
        const file = path.join(FIXTURES, `${c.name}.${kind}.txt`);
        if (!fs.existsSync(file)) continue;
        const body = fs.readFileSync(file, "utf8");
        expect(body.includes(os.homedir()), `${c.name}.${kind} must not contain homedir`).toBe(false);
        expect(body.includes("/Users/"), `${c.name}.${kind} must not contain /Users/`).toBe(false);
      }
    }
  });
});

describe.skipIf(GOLDEN_BASELINE)("prompt parts invariants (after refactor)", () => {
  it("requires parts API exports (unless GOLDEN_BASELINE=1)", () => {
    expect(HAS_PARTS, "buildSystemPromptParts / buildUserPromptParts / promptSourceBytes / redoUserPromptParts").toBe(true);
  });

  it("join(parts) === string API; UTF-8 totals reconcile; sources are known", () => {
    expect(HAS_PARTS).toBe(true);
    const cases = matrix();
    for (const c of cases) {
      assertParts(c.systemParts!, c.system, `${c.name} system`);
      assertParts(c.userParts!, c.user, `${c.name} user`);
      assertParts(c.retryParts!, c.userRetry!, `${c.name} retry`);
      assertParts(c.redoParts!, c.userRedo!, `${c.name} redo`);
      assertParts(c.redoDraftsParts!, c.userRedoDrafts!, `${c.name} redo-drafts`);

      const sysBytes = partsApi.promptSourceBytes!(c.systemParts!);
      const userBytes = partsApi.promptSourceBytes!(c.userParts!);
      expect(sysBytes.total + userBytes.total, `${c.name}: system+user total`).toBe(
        Buffer.byteLength(c.system, "utf8") + Buffer.byteLength(c.user, "utf8"),
      );

      // Multi-byte content must be counted in UTF-8 bytes, not JS string length.
      if (c.name === "team-member-multibyte") {
        expect(c.user.includes("中文")).toBe(true);
        expect(Buffer.byteLength(c.user, "utf8")).toBeGreaterThan(c.user.length);
        expect(userBytes.total).toBe(Buffer.byteLength(c.user, "utf8"));
      }
    }
  });

  it("asserts complete independent per-source byte counts (member empty + solo)", () => {
    expect(HAS_PARTS).toBe(true);
    // Literals / hand-built strings — not taken from parts output. Scaffold fe-member persona (trimmed).
    const PERSONA_FE = [
      "# Frontend member",
      "",
      "You implement frontend work assigned by the lead: components, pages, styling, client-side logic.",
      "",
      "- Read the lead's message carefully and restate the acceptance criteria to yourself before editing.",
      "- Keep changes small and focused; run the project's own checks (lint, type-check, tests) when they exist.",
      "- When the task says `playbook: investigate` or `read_only: true`, do not edit the repo.",
      "- Fill the standard reply headings: list changed files under Changes, how you checked them under Verification, and note anything unfinished or risky.",
    ].join("\n");
    const PROJECT_NAME = "demo";
    const PROJECT_LEAD = "lead";
    const commonBody = "# shared\n目標：穩定 🚀\n中文與 emoji 測試";
    const expectedUserProject = Buffer.byteLength(
      `<shared_context source="COMMON.md">\n${commonBody}\n</shared_context>`,
      "utf8",
    );
    const expectedPersona = Buffer.byteLength(PERSONA_FE, "utf8");

    // Case 1: empty-mailbox member — project bytes = name + lead + configured dir.
    {
      const p = teamBound();
      seedCommonAndMemory(p, "fe-member");
      const agent = p.agents["fe-member"]!;
      const roots = [env.root, env.home, env.repo];
      const sysParts = partsApi.buildSystemPromptParts!(p, agent);
      const userPartsBuilt = partsApi.buildUserPromptParts!(p, agent, []);
      const sysBytes = partsApi.promptSourceBytes!(sysParts);
      const userBytes = partsApi.promptSourceBytes!(userPartsBuilt);

      const expectedProject =
        Buffer.byteLength(PROJECT_NAME, "utf8") +
        Buffer.byteLength(PROJECT_LEAD, "utf8") +
        Buffer.byteLength(p.dir, "utf8");
      const memoryLines = [
        "",
        "## Memory",
        `- global (all projects): \`${agent.memory.global}\``,
        `- project (all tasks of this project): \`${agent.memory.project}\``,
        `- task (this task only, isolated): \`${agent.memory.task}\``,
        `Keep a \`MEMORY.md\` index in each memory directory (one line per entry, pointing at a file). Its contents are shown in your prompt on every wake-up.`,
        "Put anything specific to the current task (decisions, progress, findings, branch names) in the **task** memory: it is private to this task and starts empty for every new task.",
        "Read your task index and upstream evidence before repeating work. When a check may need follow-up, save the revision, environment, commands, results, setup or fixture paths and next check in task memory. Update its `MEMORY.md` with the key finding and a pointer. Omit secrets and session data.",
        "Also record approaches you considered but rejected, with the reason, so they can be revisited or reversed later.",
        "Use the global/project memory only for durable lessons that stay true across tasks; never record task-specific details there.",
      ];
      // Join separator before the memory block belongs to the following (memory) segment.
      const expectedMemory = Buffer.byteLength(`\n${memoryLines.join("\n")}`, "utf8");

      expect(sysBytes.bySource.persona, "member persona").toBe(expectedPersona);
      expect(sysBytes.bySource.project, "member system project (name+lead+dir)").toBe(expectedProject);
      expect(sysBytes.bySource.memory, "member memory").toBe(expectedMemory);
      expect(sysBytes.bySource.mailbox).toBe(0);
      expect(sysBytes.bySource.redo).toBe(0);
      expect(userBytes.bySource.project, "member user project (COMMON only)").toBe(expectedUserProject);

      const golden = fs.readFileSync(path.join(FIXTURES, "team-member-empty.system.txt"), "utf8");
      const projectNorm =
        Buffer.byteLength(PROJECT_NAME, "utf8") +
        Buffer.byteLength(PROJECT_LEAD, "utf8") +
        Buffer.byteLength("<ROOT>", "utf8");
      const memoryNorm = Buffer.byteLength(normalize(`\n${memoryLines.join("\n")}`, roots), "utf8");
      const expectedProtocol = Buffer.byteLength(golden, "utf8") - expectedPersona - projectNorm - memoryNorm;
      const normBytes = partsApi.promptSourceBytes!(sysParts.map((s) => ({ ...s, text: normalize(s.text, roots) })));
      expect(normBytes.bySource.protocol, "member protocol from golden − others").toBe(expectedProtocol);
      expect(normBytes.bySource.project).toBe(projectNorm);
      expect(normBytes.bySource.memory).toBe(memoryNorm);
      expect(sysBytes.bySource.protocol).toBe(
        Buffer.byteLength(joinParts(sysParts), "utf8") - expectedPersona - expectedProject - expectedMemory,
      );
      env.cleanup();
    }

    // Case 2: solo — configured dir only (name/lead are not rendered in the solo intro).
    {
      env = makeEnv();
      const p = bindRunProject(soloProject(env.project(), "fe-member"), path.join(env.root, RUN), "run");
      seedCommonAndMemory(p, "fe-member");
      const agent = p.agents["fe-member"]!;
      const roots = [env.root, env.home, env.repo];
      const sysParts = partsApi.buildSystemPromptParts!(p, agent);
      const sysBytes = partsApi.promptSourceBytes!(sysParts);

      const expectedProject = Buffer.byteLength(p.dir, "utf8");
      const memoryLines = [
        "",
        "## Memory",
        `- global (all projects): \`${agent.memory.global}\``,
        `- project (all tasks of this project): \`${agent.memory.project}\``,
        `- task (this task only, isolated): \`${agent.memory.task}\``,
        `Keep a \`MEMORY.md\` index in each memory directory (one line per entry, pointing at a file). Its contents are shown in your prompt on every wake-up.`,
        "Use memory only for durable lessons that stay true across tasks; never record task-specific details there.",
      ];
      const expectedMemory = Buffer.byteLength(`\n${memoryLines.join("\n")}`, "utf8");

      expect(sysBytes.bySource.persona, "solo persona").toBe(expectedPersona);
      expect(sysBytes.bySource.project, "solo system project (configured dir)").toBe(expectedProject);
      expect(sysBytes.bySource.memory, "solo memory").toBe(expectedMemory);
      expect(sysBytes.bySource.mailbox).toBe(0);
      expect(sysBytes.bySource.redo).toBe(0);

      const golden = fs.readFileSync(path.join(FIXTURES, "solo-agent.system.txt"), "utf8");
      const projectNorm = Buffer.byteLength("<ROOT>", "utf8");
      const memoryNorm = Buffer.byteLength(normalize(`\n${memoryLines.join("\n")}`, roots), "utf8");
      const expectedProtocol = Buffer.byteLength(golden, "utf8") - expectedPersona - projectNorm - memoryNorm;
      const normBytes = partsApi.promptSourceBytes!(sysParts.map((s) => ({ ...s, text: normalize(s.text, roots) })));
      expect(normBytes.bySource.protocol, "solo protocol from golden − others").toBe(expectedProtocol);
      expect(sysBytes.bySource.protocol).toBe(
        Buffer.byteLength(joinParts(sysParts), "utf8") - expectedPersona - expectedProject - expectedMemory,
      );
      env.cleanup();
    }
  });
});
