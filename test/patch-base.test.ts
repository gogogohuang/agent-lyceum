import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { patchBaseFor } from "../src/patch-base.js";
import { finishCheckoutBranch, finishLeadBranch, prepareAgentWorkspace, snapshotHead } from "../src/worktree.js";
import { git, initGitRepo, makeEnv, type TestEnv, write } from "./helpers.js";

let env: TestEnv;
afterEach(() => env?.cleanup());

const commit = (repo: string, file: string): void => {
  write(path.join(repo, file), `${file}\n`);
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", file);
};
const changedFiles = (repo: string, from: string, to: string): string[] => git(repo, "diff", "--name-only", from, to).split("\n").filter(Boolean).sort();

/** main has c1; the task branch adds agent.txt, main adds other.txt, and the task branch merges main. */
function mergedRepo() {
  env = makeEnv();
  initGitRepo(env.repo);
  const base = git(env.repo, "rev-parse", "HEAD");
  git(env.repo, "checkout", "-q", "-b", "task");
  commit(env.repo, "agent.txt");
  git(env.repo, "checkout", "-q", "main");
  commit(env.repo, "other.txt");
  git(env.repo, "checkout", "-q", "task");
  git(env.repo, "merge", "-q", "--no-edit", "main");
  return { repo: env.repo, base, head: git(env.repo, "rev-parse", "HEAD") };
}

describe("patchBaseFor", () => {
  it("excludes commits merged in from the base branch", () => {
    const { repo, base, head } = mergedRepo();
    expect(changedFiles(repo, base, head)).toEqual(["agent.txt", "other.txt"]);
    const pb = patchBaseFor(repo, head, base, "main");
    expect(pb).toBe(git(repo, "rev-parse", "main"));
    expect(changedFiles(repo, pb, head)).toEqual(["agent.txt"]);
  });

  it("falls back to the base sha without a base ref, or when the ref does not resolve", () => {
    const { repo, base, head } = mergedRepo();
    expect(patchBaseFor(repo, head, base)).toBe(base);
    expect(patchBaseFor(repo, head, base, "no-such-ref")).toBe(base);
  });

  it("keeps the base sha when the merge base is not a descendant of it", () => {
    env = makeEnv();
    initGitRepo(env.repo);
    git(env.repo, "checkout", "-q", "-b", "snapshot");
    commit(env.repo, "snap.txt");
    const base = git(env.repo, "rev-parse", "HEAD");
    commit(env.repo, "agent.txt");
    expect(patchBaseFor(env.repo, git(env.repo, "rev-parse", "HEAD"), base, "main")).toBe(base);
  });

  it("is the base sha when nothing was merged in", () => {
    env = makeEnv();
    initGitRepo(env.repo);
    const base = git(env.repo, "rev-parse", "HEAD");
    git(env.repo, "checkout", "-q", "-b", "task");
    commit(env.repo, "agent.txt");
    expect(patchBaseFor(env.repo, git(env.repo, "rev-parse", "HEAD"), base, "main")).toBe(base);
  });
});

describe("finishCheckoutBranch after the base branch was merged in", () => {
  it("counts and patches only the agent's own files, keeps base, and records patch_base", () => {
    const { repo, base } = mergedRepo();
    write(path.join(repo, "more.txt"), "m\n");
    const patch = path.join(env.root, "lead.patch");
    const rb = finishCheckoutBranch(repo, "task", base, "m", patch, undefined, "main");
    expect(rb).toMatchObject({ base, files: 2, patch_base: git(repo, "rev-parse", "main") });
    const text = fs.readFileSync(patch, "utf8");
    expect(text).toContain("agent.txt");
    expect(text).toContain("more.txt");
    expect(text).not.toContain("other.txt");
  });

  it("without a base ref it is as before: every file since the base sha, no patch_base", () => {
    const { repo, base } = mergedRepo();
    const rb = finishCheckoutBranch(repo, "task", base, "m", path.join(env.root, "lead.patch"));
    expect(rb?.files).toBe(2);
    expect(rb).not.toHaveProperty("patch_base");
  });
});

describe("finishLeadBranch after the base branch was merged in", () => {
  it("counts only the agent's own files; base is unchanged", () => {
    env = makeEnv();
    initGitRepo(env.repo);
    const p = env.project();
    const lead = prepareAgentWorkspace(p, "run-1", "lead", snapshotHead(p, "run-1"));
    const inLead = (...args: string[]) => git(lead.dir, "-c", "user.email=t@example.com", "-c", "user.name=t", ...args);
    write(path.join(lead.dir, "agent.txt"), "a\n");
    inLead("add", "-A");
    inLead("commit", "-q", "-m", "agent");
    commit(env.repo, "other.txt");
    inLead("merge", "-q", "--no-edit", "main");
    const rb = finishLeadBranch(lead, "m", path.join(env.root, "lead.patch"), "main");
    expect(rb).toMatchObject({ base: lead.base, files: 1, patch_base: git(env.repo, "rev-parse", "main") });
    expect(fs.readFileSync(rb.patch!, "utf8")).not.toContain("other.txt");
    const plain = finishLeadBranch(lead, "m", path.join(env.root, "plain.patch"));
    expect(plain.files).toBe(2);
    expect(plain).not.toHaveProperty("patch_base");
  });
});
