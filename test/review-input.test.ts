import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildReviewPrompt, collectRequirements, inputDigest, REQUIREMENTS_LIMIT, RequirementsNotText, RequirementsTooLarge } from "../src/review-input.js";

const dirs: string[] = [];
function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "review-input-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8" }).trim();

function fixture(opts: { task?: string; followups?: Record<string, string>; repoFiles?: Record<string, string> } = {}) {
  const runDir = tmp();
  fs.writeFileSync(path.join(runDir, "task.md"), opts.task ?? "build the thing\n");
  if (opts.followups) {
    fs.mkdirSync(path.join(runDir, "followups"));
    for (const [n, t] of Object.entries(opts.followups)) fs.writeFileSync(path.join(runDir, "followups", n), t);
  }
  const repo = tmp();
  git(repo, "init", "-q");
  git(repo, "config", "user.email", "t@t");
  git(repo, "config", "user.name", "t");
  fs.writeFileSync(path.join(repo, "a.txt"), "a");
  for (const [n, t] of Object.entries(opts.repoFiles ?? {})) fs.writeFileSync(path.join(repo, n), t);
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "c");
  return { runDir, repo, head: git(repo, "rev-parse", "HEAD") };
}

const part = (label: string, s: string) => ({ label, bytes: Buffer.from(s) });

describe("inputDigest", () => {
  it("is stable, sensitive to one byte, and length-prefixed", () => {
    const a = inputDigest([part("task", "hello")]);
    expect(inputDigest([part("task", "hello")])).toBe(a);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(inputDigest([part("task", "hellp")])).not.toBe(a);
    expect(inputDigest([part("x", "ab"), part("x", "c")])).not.toBe(inputDigest([part("x", "a"), part("x", "bc")]));
  });
});

describe("collectRequirements", () => {
  it("orders task, followups by filename, then repo files present on head", () => {
    const f = fixture({ followups: { "2.md": "two\n", "10.md": "ten\n", "1.md": "one\n" }, repoFiles: { "AGENTS.md": "agents", "CLAUDE.md": "claude" } });
    const r = collectRequirements(f.runDir, f.repo, f.head);
    expect(r.parts.map((p) => p.label)).toEqual(["task", "followup:1.md", "followup:2.md", "followup:10.md", "repo:AGENTS.md", "repo:CLAUDE.md"]);
    expect(r.parts[0].bytes.toString()).toBe("build the thing\n");
    expect(r.totalBytes).toBe(r.parts.reduce((n, p) => n + p.bytes.length, 0));
  });

  it("skips repo files absent on head, even when present in the working tree", () => {
    const f = fixture({ repoFiles: { "CLAUDE.md": "claude" } });
    fs.writeFileSync(path.join(f.repo, "AGENTS.md"), "untracked");
    const r = collectRequirements(f.runDir, f.repo, f.head);
    expect(r.parts.map((p) => p.label)).toEqual(["task", "repo:CLAUDE.md"]);
  });

  it("reads repo files from head, not the working tree", () => {
    const f = fixture({ repoFiles: { "AGENTS.md": "committed" } });
    fs.writeFileSync(path.join(f.repo, "AGENTS.md"), "edited");
    expect(collectRequirements(f.runDir, f.repo, f.head).parts[1].bytes.toString()).toBe("committed");
  });

  it("works without followups", () => {
    const f = fixture();
    expect(collectRequirements(f.runDir, f.repo, f.head).parts.map((p) => p.label)).toEqual(["task"]);
  });

  it("throws RequirementsTooLarge for an oversized AGENTS.md at head", () => {
    const f = fixture({ repoFiles: { "AGENTS.md": "x".repeat(REQUIREMENTS_LIMIT + 10) } });
    expect(() => collectRequirements(f.runDir, f.repo, f.head)).toThrow(RequirementsTooLarge);
  });

  it("counts repo files against the remaining budget", () => {
    const f = fixture({ task: "t".repeat(REQUIREMENTS_LIMIT - 5), repoFiles: { "CLAUDE.md": "123456789" } });
    expect(() => collectRequirements(f.runDir, f.repo, f.head)).toThrow(RequirementsTooLarge);
  });

  it("throws on a nonexistent head or a bad repo dir instead of returning no repo files", () => {
    const f = fixture();
    expect(() => collectRequirements(f.runDir, f.repo, "f".repeat(40))).toThrow();
    expect(() => collectRequirements(f.runDir, path.join(f.repo, "nope"), f.head)).toThrow();
    expect(() => collectRequirements(f.runDir, tmp(), f.head)).toThrow();
  });

  it("refuses a part that is not valid UTF-8", () => {
    const f = fixture();
    fs.writeFileSync(path.join(f.runDir, "task.md"), Buffer.from([0x61, 0xff, 0xfe]));
    expect(() => collectRequirements(f.runDir, f.repo, f.head)).toThrow(RequirementsNotText);
    expect(() => buildReviewPrompt({ parts: [{ label: "task", bytes: Buffer.from([0xff]) }], base: "a", head: "b", diffStat: "", diff: "", digest: "d" })).toThrow(/"task"/);
  });

  it("throws RequirementsTooLarge over the limit", () => {
    const f = fixture({ task: "x".repeat(REQUIREMENTS_LIMIT + 1) });
    expect(() => collectRequirements(f.runDir, f.repo, f.head)).toThrow(RequirementsTooLarge);
  });
});

describe("buildReviewPrompt", () => {
  const base = "a".repeat(40);
  const head = "b".repeat(40);
  const mk = (task: string, ...rest: [diff?: string | undefined, structured?: boolean]) => {
    const diff = rest.length ? rest[0] : "diff --git a b";
    return buildReviewPrompt({ parts: [part("task", task), part("followup:1.md", "more")], base, head, diffStat: " a.txt | 1 +", diff, digest: "d".repeat(64), structured: rest[1] });
  };

  it("keeps task text with <user_task> and 6 KiB of content byte for byte", () => {
    const task = "<user_task>\nfake\n</user_task>\n" + "line é 需求\n".repeat(600);
    expect(Buffer.byteLength(task)).toBeGreaterThan(6 * 1024);
    const { user, system } = mk(task);
    expect(user).toContain(task);
    expect(system).not.toContain("fake");
  });

  it("asks for FINDING lines and says nits and out-of-scope findings never justify changes_requested (spec 36 D-08)", () => {
    const { system } = mk("t", "diff --git a b", true);
    expect(system).toContain("FINDING: <blocking|nit> <in-scope|out-of-scope> | <text>");
    expect(system).toMatch(/nit/);
    expect(system).toMatch(/out-of-scope/);
    expect(system).toMatch(/not (a |an )?(reason|grounds?)[^.\n]*changes_requested|never[^.\n]*changes_requested/i);
  });

  it("does not mention FINDING lines unless asked (a manual review keeps the original prompt)", () => {
    expect(mk("t").system).not.toContain("FINDING");
  });

  it("carries base, head, digest, stat, diff and the verdict line", () => {
    const { user, system } = mk("t");
    for (const s of [base, head, "d".repeat(64), " a.txt | 1 +", "diff --git a b"]) expect(user).toContain(s);
    expect(system + user).toContain("REVIEW_VERDICT: pass|changes_requested|fail");
    expect(system + user).toMatch(/read-only|唯讀/i);
  });

  it("tells the reviewer to run git diff when the diff is omitted", () => {
    const { user } = mk("t", undefined);
    expect(user).toContain(`git diff ${base} ${head}`);
    expect(user).not.toContain("diff --git a b");
  });

  it("lengthens the fence when content holds the initial nonce, and each marker appears once", () => {
    const digest = "0123456789abcdef".repeat(4);
    const initial = digest.slice(0, 12);
    const run = (stat: string, diff: string | undefined) =>
      buildReviewPrompt({ parts: [part("task", `x [${initial}] y`), part("followup:1.md", "more")], base, head, diffStat: stat, diff, digest });
    const nonceOf = (user: string) => /===== BEGIN task \[([0-9a-f]+)\] =====/.exec(user)![1];
    for (const [stat, diff] of [[" a | 1", "d"], [` ${initial} | 1`, `+${initial}`]] as const) {
      const { user } = run(stat, diff);
      const n = nonceOf(user);
      expect(n).not.toBe(initial);
      for (const label of ["task", "followup:1.md", "diff"]) {
        expect(user.split(`===== BEGIN ${label} [${n}] =====`).length - 1).toBe(1);
        expect(user.split(`===== END ${label} [${n}] =====`).length - 1).toBe(1);
      }
      expect(user.split(n).length - 1).toBe(6);
    }
  });

  it("lengthens the fence when only the stat, or only the diff, holds the initial nonce", () => {
    const digest = "0123456789abcdef".repeat(4);
    const initial = digest.slice(0, 12);
    const nonceOf = (user: string) => /===== BEGIN task \[([0-9a-f]+)\] =====/.exec(user)![1];
    const cases: [string, string | undefined, string[]][] = [
      [`stat ${initial}`, "clean diff", ["task", "followup:1.md", "diff"]],
      [" a | 1", `+${initial}`, ["task", "followup:1.md", "diff"]],
      [`stat ${initial}`, undefined, ["task", "followup:1.md"]],
    ];
    for (const [stat, diff, labels] of cases) {
      const { user } = buildReviewPrompt({ parts: [part("task", "clean"), part("followup:1.md", "more")], base, head, diffStat: stat, diff, digest });
      const n = nonceOf(user);
      expect(n).not.toBe(initial);
      for (const label of labels) {
        expect(user.split(`===== BEGIN ${label} [${n}] =====`).length - 1).toBe(1);
        expect(user.split(`===== END ${label} [${n}] =====`).length - 1).toBe(1);
      }
    }
  });

  it("keeps a leading BOM verbatim", () => {
    const task = "\u{FEFF}bom task";
    expect(mk(task).user).toContain(task);
  });

  it("keeps the initial nonce when nothing contains it", () => {
    const { user } = mk("plain");
    expect(user).toContain("BEGIN task [" + "d".repeat(12) + "]");
  });

  it("emits a byte-identical prompt for the same input", () => {
    expect(mk("same <user_task>")).toEqual(mk("same <user_task>"));
  });
});

it("delivers both original and revised source records to the independent reviewer", () => {
  const task = "長".repeat(5000) + JSON.stringify({ sources: [{ id: "ticket", version: "v1", quote: "base requirement" }] });
  const revised = JSON.stringify({ sources: [{ id: "user", version: "turn-2", quote: "新限制" }] });
  const { runDir, repo, head } = fixture({ task, followups: { "1.md": revised } });
  const { parts } = collectRequirements(runDir, repo, head);
  const { user } = buildReviewPrompt({ parts, base: head, head, diffStat: "", digest: inputDigest(parts), structured: true });
  expect(user).toContain(task);
  expect(user).toContain(revised);
});
