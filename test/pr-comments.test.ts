import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  checkFromPrOutcome,
  earliestCommitCutoff,
  hunkCovers,
  parseGitHubOrigin,
  prCommentsFile,
  readPrCommentState,
  selectCandidates,
  treeFingerprint,
  type PrCandidate,
} from "../src/pr-comments.js";
import { atomicWrite } from "../src/fs-util.js";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const WHEN = "2026-11-29T00:00:00Z";
const LATER = "2026-11-29T01:00:00Z";

const changed = (line = 10): string => `@@ -${line},1 +${line},1 @@\n-old\n+new\n`;
const contextOnly = `@@ -10,1 +10,1 @@\n unchanged\n`;

function comment(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 456,
    in_reply_to_id: null,
    path: "src/a.ts",
    original_line: 10,
    side: "RIGHT",
    body: "please rename this",
    html_url: "https://github.com/acme/widgets/pull/12#discussion_r456",
    created_at: WHEN,
    user: { login: "reviewer", type: "User" },
    diff_hunk: changed(),
    ...over,
  };
}

function commit(sha: string, when: string, filename: string, patch: string | null) {
  return { sha, committedAt: when, files: [{ filename, patch }] };
}

describe("parseGitHubOrigin", () => {
  it("accepts the three GitHub origin shapes, with or without .git", () => {
    expect(parseGitHubOrigin("https://github.com/acme/widgets.git")).toEqual({ owner: "acme", repo: "widgets" });
    expect(parseGitHubOrigin("https://github.com/acme/widgets/")).toEqual({ owner: "acme", repo: "widgets" });
    expect(parseGitHubOrigin("git@github.com:acme/widgets.git")).toEqual({ owner: "acme", repo: "widgets" });
    expect(parseGitHubOrigin("ssh://git@github.com/acme/widgets.git")).toEqual({ owner: "acme", repo: "widgets" });
  });

  it("rejects another host or an extra path segment", () => {
    expect(parseGitHubOrigin("https://gitlab.com/acme/widgets.git")).toBeUndefined();
    expect(parseGitHubOrigin("https://github.com/acme/widgets/extra")).toBeUndefined();
    expect(parseGitHubOrigin("")).toBeUndefined();
  });
});

describe("hunkCovers", () => {
  it("counts a deleted or added line, and not a context line", () => {
    expect(hunkCovers(changed(), 10, "RIGHT")).toBe(true);
    expect(hunkCovers(changed(), 10, "LEFT")).toBe(true);
    expect(hunkCovers(changed(), 10)).toBe(true);
    expect(hunkCovers(contextOnly, 10)).toBe(false);
    expect(hunkCovers(changed(40), 10)).toBe(false);
  });

  it("uses the new-file side for RIGHT and the old-file side for LEFT", () => {
    const patch = "@@ -3,0 +4,1 @@\n+added\n";
    expect(hunkCovers(patch, 4, "RIGHT")).toBe(true);
    expect(hunkCovers(patch, 4, "LEFT")).toBe(false);
    expect(hunkCovers("@@ -10 +10 @@\n-old\n+new\n", 10)).toBe(true);
  });
});

describe("selectCandidates", () => {
  const base = {
    prAuthor: "author",
    commits: [commit(SHA_A, LATER, "src/a.ts", changed())],
  };

  it("keeps a root comment when a later commit changes that line", () => {
    const [c] = selectCandidates({ ...base, comments: [comment()] });
    expect(c).toMatchObject({ id: 456, path: "src/a.ts", line: 10, author: "reviewer", side: "RIGHT" });
    expect(c?.commits.map((x) => x.sha)).toEqual([SHA_A]);
    expect(c?.commits[0]?.hunk).toContain("+new");
  });

  it("drops a comment with no later change, a change in another file, or a change in another hunk", () => {
    expect(selectCandidates({ prAuthor: "author", comments: [comment()], commits: [] })).toEqual([]);
    expect(selectCandidates({ prAuthor: "author", comments: [comment()], commits: [commit(SHA_A, LATER, "other.ts", changed())] })).toEqual([]);
    expect(selectCandidates({ prAuthor: "author", comments: [comment()], commits: [commit(SHA_A, LATER, "src/a.ts", changed(40))] })).toEqual([]);
    expect(selectCandidates({ prAuthor: "author", comments: [comment()], commits: [commit(SHA_A, WHEN, "src/a.ts", changed())] })).toEqual([]);
  });

  it("drops the pull request author and bots", () => {
    expect(selectCandidates({ ...base, comments: [comment({ user: { login: "Author", type: "User" } })] })).toEqual([]);
    expect(selectCandidates({ ...base, comments: [comment({ user: { login: "dependabot[bot]", type: "Bot" } })] })).toEqual([]);
    expect(selectCandidates({ ...base, comments: [comment({ user: { login: "helper[bot]", type: "User" } })] })).toEqual([]);
  });

  it("treats in_reply_to_id null as a root and attaches replies to it", () => {
    const reply = comment({ id: 457, in_reply_to_id: 456, body: "done", created_at: LATER, user: { login: "author", type: "User" } });
    const [c] = selectCandidates({ ...base, comments: [reply, comment()] });
    expect(c?.id).toBe(456);
    expect(c?.replies.map((r) => r.body)).toEqual(["done"]);
  });

  it("uses original_line when line is null, and ignores a rename or a null patch", () => {
    const outdated = comment({ line: null, original_line: 10 });
    expect(selectCandidates({ ...base, comments: [outdated] })).toHaveLength(1);
    const renamed = commit(SHA_A, LATER, "src/b.ts", changed());
    expect(selectCandidates({ prAuthor: "author", comments: [comment()], commits: [{ ...renamed, files: [{ filename: "src/b.ts", patch: changed(), previous_filename: "src/a.ts" }] }] })).toEqual([]);
    expect(selectCandidates({ prAuthor: "author", comments: [comment()], commits: [commit(SHA_A, LATER, "src/a.ts", null)] })).toEqual([]);
  });

  it("does not treat the comment's own diff_hunk as a later change", () => {
    expect(selectCandidates({ prAuthor: "author", comments: [comment()], commits: [] })).toEqual([]);
  });

  it("orders candidates by time and keeps every covering commit", () => {
    const second = comment({ id: 9, created_at: "2026-11-29T02:00:00Z", original_line: 4, path: "src/b.ts" });
    const commits = [commit(SHA_B, "2026-11-29T03:00:00Z", "src/a.ts", changed()), commit(SHA_A, LATER, "src/a.ts", changed()), commit(SHA_A, "2026-11-29T03:00:00Z", "src/b.ts", changed(4))];
    const found = selectCandidates({ prAuthor: "author", comments: [second, comment()], commits });
    expect(found.map((c) => c.id)).toEqual([456, 9]);
    expect(found[0]?.commits.map((c) => c.sha)).toEqual([SHA_A, SHA_B]);
  });
});

describe("earliestCommitCutoff", () => {
  it("is the earliest root comment that could still match, and ignores replies and the author", () => {
    const early = comment({ id: 1, created_at: WHEN });
    const late = comment({ id: 2, created_at: LATER });
    const author = comment({ id: 3, created_at: "2026-11-28T00:00:00Z", user: { login: "author", type: "User" } });
    const reply = comment({ id: 4, in_reply_to_id: 1, created_at: "2026-11-28T00:00:00Z" });
    expect(earliestCommitCutoff([late, reply, author, early], "author")).toBe(WHEN);
    expect(earliestCommitCutoff([author], "author")).toBeUndefined();
  });
});

describe("readPrCommentState", () => {
  it("treats a missing file as empty and refuses a file that is not the shape", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pr-comments-"));
    const read = readPrCommentState(root, "acme", "widgets", 12);
    expect(read.ok && read.state.comments).toEqual({});
    const file = prCommentsFile(root, "acme/widgets", 12)!;
    atomicWrite(file, JSON.stringify({ comments: { "1": { at: WHEN, outcome: "skipped" } } }));
    expect(readPrCommentState(root, "Acme", "Widgets", 12)).toMatchObject({ ok: true, state: { comments: { "1": { outcome: "skipped" } } } });
    atomicWrite(file, JSON.stringify({ comments: {} }));
    fs.writeFileSync(file, "{");
    expect(readPrCommentState(root, "acme", "widgets", 12).ok).toBe(false);
    fs.rmSync(root, { recursive: true, force: true });
  });
});

function candidate(over: Partial<PrCandidate> = {}): PrCandidate {
  return {
    id: 456,
    path: "src/a.ts",
    line: 10,
    body: "please rename this",
    url: "https://github.com/acme/widgets/pull/12#discussion_r456",
    author: "reviewer",
    createdAt: WHEN,
    commits: [{ sha: SHA_A, committedAt: LATER, hunk: changed() }],
    replies: [],
    ...over,
  };
}

function record(body: string, status = "active"): string {
  return `---\nstatus: ${status}\ndate: 2026-11-29\ntitle: Rename carefully\n---\n\n## Evidence\n${body}\n`;
}

const goodEvidence = (sha = SHA_A) => `please rename this\nhttps://github.com/acme/widgets/pull/12#discussion_r456\nreviewer\n${WHEN}\n- path: src/a.ts:10 @ ${sha}\n- pr_comment: acme/widgets#12 456\n`;

describe("checkFromPrOutcome", () => {
  it("accepts one new record that copies the comment and names the commit", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pr-outcome-"));
    const records = path.join(root, "records");
    const proposals = path.join(root, "proposals");
    fs.mkdirSync(path.join(records, "lessons"), { recursive: true });
    fs.mkdirSync(path.join(proposals, ".reviews"), { recursive: true });
    const beforeR = treeFingerprint(records);
    const beforeP = treeFingerprint(proposals);
    fs.writeFileSync(path.join(records, "lessons", "pr-12-456.md"), record(goodEvidence()));
    fs.writeFileSync(path.join(proposals, ".reviews", "stamp.md"), "- pr-12-456: recorded: records/lessons/pr-12-456.md\n");
    const problems = checkFromPrOutcome({
      fullName: "acme/widgets",
      pull: 12,
      candidates: [candidate()],
      report: fs.readFileSync(path.join(proposals, ".reviews", "stamp.md"), "utf8"),
      recordsRoot: records,
      proposalsRoot: proposals,
      beforeRecords: beforeR,
      afterRecords: treeFingerprint(records),
      beforeProposals: beforeP,
      afterProposals: treeFingerprint(proposals),
      reportRel: ".reviews/stamp.md",
    });
    expect(problems).toEqual([]);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("rejects a record without the changed path, without ## Evidence, with superseded, or an extra records file", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pr-outcome-bad-"));
    const records = path.join(root, "records");
    const proposals = path.join(root, "proposals");
    fs.mkdirSync(records, { recursive: true });
    fs.mkdirSync(proposals, { recursive: true });
    const run = (write: () => void, report: string) => {
      fs.rmSync(records, { recursive: true, force: true });
      fs.rmSync(proposals, { recursive: true, force: true });
      fs.mkdirSync(records, { recursive: true });
      fs.mkdirSync(proposals, { recursive: true });
      const beforeR = treeFingerprint(records);
      const beforeP = treeFingerprint(proposals);
      write();
      fs.writeFileSync(path.join(proposals, "report.md"), report);
      return checkFromPrOutcome({
        fullName: "acme/widgets",
        pull: 12,
        candidates: [candidate()],
        report,
        recordsRoot: records,
        proposalsRoot: proposals,
        beforeRecords: beforeR,
        afterRecords: treeFingerprint(records),
        beforeProposals: beforeP,
        afterProposals: treeFingerprint(proposals),
        reportRel: "report.md",
      }).join("\n");
    };
    expect(run(() => {
      fs.mkdirSync(path.join(records, "lessons"), { recursive: true });
      fs.writeFileSync(path.join(records, "lessons", "pr-12-456.md"), record(`please rename this\nhttps://github.com/acme/widgets/pull/12#discussion_r456\nreviewer\n${WHEN}\n- pr_comment: acme/widgets#12 456\n`));
    }, "- pr-12-456: recorded: records/lessons/pr-12-456.md\n")).toMatch(/does not name the commit/);
    expect(run(() => {
      fs.mkdirSync(path.join(records, "lessons"), { recursive: true });
      fs.writeFileSync(path.join(records, "lessons", "pr-12-456.md"), "---\nstatus: active\ndate: 2026-11-29\ntitle: T\n---\nno heading\n");
    }, "- pr-12-456: recorded: records/lessons/pr-12-456.md\n")).toMatch(/## Evidence is missing/);
    expect(run(() => {
      fs.mkdirSync(path.join(records, "lessons"), { recursive: true });
      fs.writeFileSync(path.join(records, "lessons", "pr-12-456.md"), record(goodEvidence(), "superseded"));
    }, "- pr-12-456: recorded: records/lessons/pr-12-456.md\n")).toMatch(/status must be active/);
    expect(run(() => {
      fs.mkdirSync(path.join(records, "lessons"), { recursive: true });
      fs.writeFileSync(path.join(records, "lessons", "pr-12-456.md"), record(goodEvidence()));
      fs.writeFileSync(path.join(records, "tidy-report.md"), "extra\n");
    }, "- pr-12-456: recorded: records/lessons/pr-12-456.md\n")).toMatch(/tidy-report.md was added/);
    expect(run(() => {}, "- pr-12-456: skipped: not worth keeping\n")).toEqual("");
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("counts a dash-prefixed path line and ignores a path line that does not match", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pr-outcome-dash-"));
    const records = path.join(root, "records");
    const proposals = path.join(root, "proposals");
    fs.mkdirSync(path.join(records, "lessons"), { recursive: true });
    fs.mkdirSync(proposals, { recursive: true });
    const beforeR = treeFingerprint(records);
    const beforeP = treeFingerprint(proposals);
    const body = `please rename this\nhttps://github.com/acme/widgets/pull/12#discussion_r456\nreviewer\n${WHEN}\npath: other.ts @ ${"c".repeat(40)}\n- path: src/a.ts @ ${SHA_A.slice(0, 7)}\n- pr_comment: acme/widgets#12 456\n`;
    fs.writeFileSync(path.join(records, "lessons", "pr-12-456.md"), record(body));
    fs.writeFileSync(path.join(proposals, "report.md"), "- pr-12-456: recorded: records/lessons/pr-12-456.md\n");
    expect(checkFromPrOutcome({
      fullName: "acme/widgets",
      pull: 12,
      candidates: [candidate()],
      report: fs.readFileSync(path.join(proposals, "report.md"), "utf8"),
      recordsRoot: records,
      proposalsRoot: proposals,
      beforeRecords: beforeR,
      afterRecords: treeFingerprint(records),
      beforeProposals: beforeP,
      afterProposals: treeFingerprint(proposals),
      reportRel: "report.md",
    })).toEqual([]);
    fs.rmSync(root, { recursive: true, force: true });
  });
});
