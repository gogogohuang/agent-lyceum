import fs from "node:fs";
import path from "node:path";
import { expect, it, vi } from "vitest";
import type { ResolvedProject } from "../src/config.js";
import { runTeam } from "../src/dispatcher.js";
import { setFaultHook } from "../src/message-store.js";
import { outboxDir } from "../src/policy.js";
import { loadRunState } from "../src/run-store.js";
import { prepareTask } from "../src/task.js";
import { FULL_DONE, initGitRepo, makeEnv, withSections, write } from "./helpers.js";

vi.setConfig({ testTimeout: 30_000 });

const ok = { ok: true, text: "", exitCode: 0, timedOut: false } as const;
const done = (subject: string) => `---\ntype: done\nsubject: ${subject}\noutcome: completed\n---\n\n${FULL_DONE}`;
const reply = (verdict: string, token: string) =>
  `---\nto: fe-member\ntype: reply\nsubject: ${token}\nverdict: ${verdict}\n---\n\n${withSections("reply", token)}`;

function setup() {
  const env = makeEnv();
  initGitRepo(env.repo);
  const project = env.project();
  const runDir = path.join(project.paths.runs, "run-provenance");
  const task = prepareTask({ text: "original request token", cwd: env.root, runDir });
  const opts = { project, runDir, task, soloAgent: "fe-member", soloReviewer: "qa-member", log: () => {} };
  const state = () => loadRunState(runDir);
  const read = (name: string) => fs.readFileSync(path.join(runDir, name), "utf8");
  const root = (bound: ResolvedProject) => outboxDir(bound, "qa-member");
  const wakeDir = (bound: ResolvedProject) => path.join(root(bound), state().solo_review?.record?.wake ?? "missing-wake");
  return { env, project, runDir, opts, state, read, root, wakeDir };
}

it("reviews a revision from its own wake and does not admit an earlier pass that arrives during that wake", async () => {
  const f = setup();
  let author = 0;
  let qa = 0;
  let firstWake = "";
  let prompt = "";
  let allowDirs: string[] = [];
  let currentDir = "";
  let shared = "";
  try {
    const result = await runTeam({
      ...f.opts,
      invoker: async (i) => {
        if (i.agent.name === "fe-member") {
          write(path.join(outboxDir(i.project, "fe-member"), `done-${++author}.md`), done(`revision ${author}`));
          return ok;
        }
        const dir = f.wakeDir(i.project);
        qa += 1;
        if (qa === 1) {
          firstWake = f.state().solo_review?.record?.wake ?? "";
          const text = reply("changes_requested", "revise");
          write(path.join(dir, "change.md"), text);
          write(path.join(f.root(i.project), "change.md"), text);
          return ok;
        }
        currentDir = dir;
        shared = f.root(i.project);
        prompt = i.systemPrompt;
        allowDirs = i.policy?.allowDirs ?? [];
        write(path.join(f.root(i.project), "00-previous.md"), reply("pass", "delayed-earlier-pass"));
        if (firstWake) write(path.join(f.root(i.project), firstWake, "late.md"), reply("pass", "delayed-earlier-pass"));
        write(path.join(dir, "99-current.md"), reply("fail", "actual-revised-fail"));
        return ok;
      },
    });
    expect(result.outcome).toBe("partial");
    expect(prompt).toContain(currentDir);
    expect(allowDirs).toContain(currentDir);
    expect(allowDirs).not.toContain(shared);
    expect(f.read("result.md")).toContain("actual-revised-fail");
    expect(f.read("result.md")).not.toContain("delayed-earlier-pass");
    expect(f.state().reviews?.some((r) => r.subject === "delayed-earlier-pass")).toBe(false);
    expect(qa).toBe(2);
  } finally {
    f.env.cleanup();
  }
});

it("keeps a pass written before the claim is marked ready, and does not keep an unfinished attempt", async () => {
  const f = setup();
  const rename = fs.renameSync;
  let gap: { claim: string; attempt: string } | undefined;
  const spy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
    rename(from, to);
    if (gap || !String(to).includes(`${path.sep}mail${path.sep}attempts${path.sep}`) || !String(to).endsWith(".json")) return;
    const attempt = JSON.parse(fs.readFileSync(to, "utf8")) as { agent?: string; status?: string; claim_id?: string };
    if (attempt.agent !== "qa-member" || attempt.status !== "output_ready" || !attempt.claim_id) return;
    gap = { claim: JSON.parse(f.read(`mail/claims/${attempt.claim_id}.json`)).status as string, attempt: attempt.status };
    throw new Error("between ready writes");
  });
  try {
    await expect(
      runTeam({
        ...f.opts,
        invoker: async (i) => {
          if (i.agent.name === "fe-member") write(path.join(outboxDir(i.project, "fe-member"), "author.md"), done("initial"));
          else write(path.join(f.wakeDir(i.project), "pass.md"), reply("pass", "durable-first-pass"));
          return ok;
        },
      }),
    ).rejects.toThrow("between ready writes");
    spy.mockRestore();
    expect(gap).toEqual({ claim: "claimed", attempt: "output_ready" });
    const woken: string[] = [];
    const result = await runTeam({
      project: f.project,
      runDir: f.runDir,
      resume: f.state(),
      log: () => {},
      invoker: async (i) => {
        woken.push(i.agent.name);
        return ok;
      },
    });
    expect(woken).toEqual([]);
    expect(result.outcome).toBe("completed");
    expect(f.read("result.md")).toContain("durable-first-pass");
    expect(f.state().reviews).toHaveLength(1);
  } finally {
    spy.mockRestore();
    f.env.cleanup();
  }
});

it("does not admit a reply from an attempt that never finished", async () => {
  const f = setup();
  try {
    await runTeam({
      ...f.opts,
      invoker: async (i) => {
        if (i.agent.name === "fe-member") {
          write(path.join(outboxDir(i.project, "fe-member"), "author.md"), done("initial"));
          return ok;
        }
        write(path.join(f.wakeDir(i.project), "pass.md"), reply("pass", "unfinished-pass"));
        throw new Error("attempt still running");
      },
    });
    const attempts = path.join(f.runDir, "mail", "attempts");
    const name = fs.readdirSync(attempts).find((n) => n.endsWith(".json") && fs.readFileSync(path.join(attempts, n), "utf8").includes("qa-member"));
    expect(name).toBeTruthy();
    const file = path.join(attempts, name ?? "");
    const attempt = JSON.parse(fs.readFileSync(file, "utf8")) as { status: string; claim_id: string };
    attempt.status = "started";
    delete (attempt as { finished_at?: string }).finished_at;
    write(file, JSON.stringify(attempt));
    const claimFile = path.join(f.runDir, "mail", "claims", `${attempt.claim_id}.json`);
    const claim = JSON.parse(fs.readFileSync(claimFile, "utf8")) as { status: string };
    claim.status = "claimed";
    write(claimFile, JSON.stringify(claim));
    const woken: string[] = [];
    const result = await runTeam({
      project: f.project,
      runDir: f.runDir,
      resume: f.state(),
      log: () => {},
      invoker: async (i) => {
        woken.push(i.agent.name);
        if (i.agent.name === "qa-member") write(path.join(f.wakeDir(i.project), "fail.md"), reply("fail", "after-unfinished"));
        return ok;
      },
    });
    expect(woken).toContain("qa-member");
    expect(f.read("result.md")).not.toContain("unfinished-pass");
    expect(f.read("result.md")).toContain("after-unfinished");
    expect(result.outcome).toBe("partial");
  } finally {
    f.env.cleanup();
  }
});

it("appends a fresh row when a bare legacy row has the same reviewer, subject, verdict and timestamp", async () => {
  const f = setup();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-07T00:00:00.000Z"));
  try {
    const first = await runTeam({
      ...f.opts,
      invoker: async (i) => {
        if (i.agent.name === "fe-member") write(path.join(outboxDir(i.project, "fe-member"), "first.md"), done("first"));
        else {
          const text = reply("pass", "same-subject");
          write(path.join(f.wakeDir(i.project), "first.md"), text);
          write(path.join(f.root(i.project), "first.md"), text);
        }
        return ok;
      },
    });
    expect(first.outcome, first.outcomeNote).toBe("completed");
    const raw = JSON.parse(f.read("state.json")) as { solo_review?: { record?: unknown }; reviews?: { id?: string; consumed?: boolean }[] };
    delete raw.solo_review?.record;
    for (const row of raw.reviews ?? []) {
      delete row.id;
      delete row.consumed;
    }
    write(path.join(f.runDir, "state.json"), JSON.stringify(raw));
    const result = await runTeam({
      project: f.project,
      runDir: f.runDir,
      resume: loadRunState(f.runDir),
      followup: { text: "second segment" },
      log: () => {},
      invoker: async (i) => {
        if (i.agent.name === "fe-member") write(path.join(outboxDir(i.project, "fe-member"), "second.md"), done("second"));
        else {
          const text = reply("pass", "same-subject");
          write(path.join(f.wakeDir(i.project), "second.md"), text);
          write(path.join(f.root(i.project), "second.md"), text);
        }
        return ok;
      },
    });
    const reviews = f.state().reviews ?? [];
    expect(result.outcome).toBe("completed");
    expect(reviews).toHaveLength(2);
    expect(reviews.filter((r) => r.id === undefined)).toHaveLength(1);
    expect(reviews.filter((r) => r.id !== undefined)).toHaveLength(1);
  } finally {
    vi.useRealTimers();
    f.env.cleanup();
  }
});

it("resumes a v5 judged exhaustion that was saved without terminal", async () => {
  const f = setup();
  let armed = false;
  setFaultHook((step) => {
    if (armed && step === "review:settled") throw new Error("legacy exhaustion");
  });
  try {
    await expect(
      runTeam({
        ...f.opts,
        invoker: async (i) => {
          if (i.agent.name === "fe-member") write(path.join(outboxDir(i.project, "fe-member"), "author.md"), done("initial"));
          else armed = true;
          return ok;
        },
      }),
    ).rejects.toThrow("legacy exhaustion");
    setFaultHook(undefined);
    const raw = JSON.parse(f.read("state.json")) as {
      schema_version: number;
      solo_review: { record: { phase: string; bound?: boolean; floor?: number; terminal?: string; wake: string; reply?: string; verdict?: string; note?: string } };
    };
    expect(raw.schema_version).toBe(5);
    expect(raw.solo_review.record.phase).toBe("judged");
    expect(raw.solo_review.record.reply).toBeUndefined();
    expect(raw.solo_review.record.verdict).toBeUndefined();
    expect(raw.solo_review.record.note).toBeTruthy();
    delete raw.solo_review.record.bound;
    delete raw.solo_review.record.floor;
    delete raw.solo_review.record.terminal;
    raw.solo_review.record.wake = "legacy-random-id";
    write(path.join(f.runDir, "state.json"), JSON.stringify(raw));
    const woken: string[] = [];
    const result = await runTeam({
      project: f.project,
      runDir: f.runDir,
      resume: loadRunState(f.runDir),
      log: () => {},
      invoker: async (i) => {
        woken.push(i.agent.name);
        return ok;
      },
    });
    expect(woken).toEqual([]);
    expect(result.endReason).toBe("done");
    expect(result.outcome).toBe("partial");
    expect(f.state().solo_review?.pending_source).toBeUndefined();
  } finally {
    setFaultHook(undefined);
    f.env.cleanup();
  }
});
