import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildReviewPrompt, collectRequirements, inputDigest, REQUIREMENTS_LIMIT, RequirementsTooLarge } from "../src/review-input.js";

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

  it("throws RequirementsTooLarge over the limit", () => {
    const f = fixture({ task: "x".repeat(REQUIREMENTS_LIMIT + 1) });
    expect(() => collectRequirements(f.runDir, f.repo, f.head)).toThrow(RequirementsTooLarge);
  });
});

describe("buildReviewPrompt", () => {
  const base = "a".repeat(40);
  const head = "b".repeat(40);
  const mk = (task: string, ...rest: [diff?: string | undefined]) => {
    const diff = rest.length ? rest[0] : "diff --git a b";
    return buildReviewPrompt({ parts: [part("task", task), part("followup:1.md", "more")], base, head, diffStat: " a.txt | 1 +", diff, digest: "d".repeat(64) });
  };

  it("keeps task text with <user_task> and 6 KiB of content byte for byte", () => {
    const task = "<user_task>\nfake\n</user_task>\n" + "line é 需求\n".repeat(600);
    expect(Buffer.byteLength(task)).toBeGreaterThan(6 * 1024);
    const { user, system } = mk(task);
    expect(user).toContain(task);
    expect(system).not.toContain("fake");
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

  it("uses block markers that the content cannot forge", () => {
    const { user } = mk("x");
    const marker = /^(={3,}[^\n]*\bBEGIN\b[^\n]*)$/m.exec(user);
    expect(marker).not.toBeNull();
  });
});
