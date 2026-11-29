import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Invoker, WakeInput, WakeResult } from "../src/adapters/index.js";
import { commonFile, proposalsDir, recordsDir } from "../src/policy.js";
import { fromPr, type FromPrOptions } from "../src/proposals-from-pr.js";
import { makeEnv, write, type TestEnv } from "./helpers.js";

let env: TestEnv;
afterEach(() => env?.cleanup());

const SHA = "a".repeat(40);
const WHEN = "2026-11-29T00:00:00Z";
const LATER = "2026-11-29T01:00:00Z";
const PATCH = "@@ -10,1 +10,1 @@\n-old\n+new\n";
const ok: WakeResult = { ok: true, text: "", exitCode: 0, timedOut: false };
const lead = (act: (i: WakeInput) => void): Invoker => async (i) => {
  act(i);
  return ok;
};
const now = () => new Date("2026-11-23T10:00:00Z");
const ORIGIN = "https://github.com/acme/widgets.git";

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
    ...over,
  };
}

function routes(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    "/repos/acme/widgets/pulls/12": [{ user: { login: "author" }, base: { repo: { full_name: "acme/widgets" } } }],
    "/repos/acme/widgets/pulls/12/comments": [[comment()]],
    "/repos/acme/widgets/pulls/12/commits": [[{ sha: SHA, commit: { committer: { date: LATER } } }]],
    [`/repos/acme/widgets/commits/${SHA}`]: [{ files: [{ filename: "src/a.ts", patch: PATCH }] }],
    ...over,
  };
}

function ghOf(pages: Record<string, unknown>, seen: string[] = []): NonNullable<FromPrOptions["gh"]> {
  return async (args) => {
    const api = args.at(-1) ?? "";
    seen.push(args.join(" "));
    const body = pages[api];
    if (body === "fail") return { ok: false, stdout: "", stderr: "bad credentials\n" };
    if (body === undefined) return { ok: false, stdout: "", stderr: `missing ${api}\n` };
    return { ok: true, stdout: JSON.stringify(body), stderr: "" };
  };
}

function base(p: ReturnType<TestEnv["project"]>, extra: Partial<FromPrOptions> = {}): FromPrOptions {
  return { project: p, pull: 12, originUrl: ORIGIN, now, say: () => {}, gh: ghOf(routes()), ...extra };
}

function kept(): string {
  return [
    "---",
    "status: active",
    "date: 2026-11-29",
    "title: Rename carefully",
    "---",
    "",
    "## Evidence",
    "please rename this",
    "https://github.com/acme/widgets/pull/12#discussion_r456",
    "reviewer",
    WHEN,
    `- path: src/a.ts:10 @ ${SHA}`,
    "- pr_comment: acme/widgets#12 456",
    "",
  ].join("\n");
}

describe("proposals from-pr", () => {
  it("lists candidates on a dry run and wakes nobody", async () => {
    env = makeEnv();
    const p = env.project();
    let woken = false;
    const lines: string[] = [];
    const r = await fromPr(base(p, { dryRun: true, say: (s) => lines.push(s), invoker: lead(() => (woken = true)) }));
    expect(r.status).toBe("listed");
    expect(woken).toBe(false);
    expect(lines.join("\n")).toContain("pr-12-456");
    expect(fs.existsSync(path.join(p.paths.root, "pr-comments"))).toBe(false);
    expect(fs.existsSync(recordsDir(p))).toBe(false);
  });

  it("writes the record, the report and the state, and does not present the same comment again", async () => {
    env = makeEnv();
    const p = env.project();
    let seen: WakeInput | undefined;
    const r = await fromPr(base(p, {
      invoker: lead((i) => {
        seen = i;
        write(path.join(recordsDir(p), "lessons", "pr-12-456.md"), kept());
        write(path.join(proposalsDir(p), ".reviews", "20261123T100000Z.md"), "- pr-12-456: recorded: records/lessons/pr-12-456.md\n");
      }),
    }));
    expect(r).toMatchObject({ status: "done", recorded: 1, skipped: 0 });
    expect(seen!.policy!.allowDirs.sort()).toEqual([recordsDir(p), proposalsDir(p)].sort());
    expect(seen!.policy!.deny).toContain(commonFile(p));
    expect(seen!.policy!.readDirs).not.toContain(path.dirname(commonFile(p)));
    expect(seen!.policy!.readDirs.some((d) => path.relative(d, recordsDir(p)).startsWith("..") === false && path.relative(d, recordsDir(p)) !== "")).toBe(false);
    expect(seen!.policy!.readDirs.some((d) => path.relative(d, proposalsDir(p)).startsWith("..") === false && path.relative(d, proposalsDir(p)) !== "")).toBe(false);
    expect(seen!.userPrompt).toContain("please rename this");
    expect(seen!.userPrompt).toContain(SHA);
    const state = JSON.parse(fs.readFileSync(path.join(p.paths.root, "pr-comments", "acme", "widgets", "12.json"), "utf8")) as { comments: Record<string, { outcome: string }> };
    expect(state.comments["456"]?.outcome).toBe("recorded");
    let again = false;
    const second = await fromPr(base(p, { invoker: lead(() => (again = true)) }));
    expect(second.status).toBe("nothing");
    expect(again).toBe(false);
  });

  it("accepts a wake that skips every comment and records that outcome", async () => {
    env = makeEnv();
    const p = env.project();
    const r = await fromPr(base(p, {
      invoker: lead(() => {
        write(path.join(proposalsDir(p), ".reviews", "20261123T100000Z.md"), "- pr-12-456: skipped: not worth keeping\n");
      }),
    }));
    expect(r).toMatchObject({ status: "done", recorded: 0, skipped: 1 });
    expect(fs.existsSync(path.join(recordsDir(p), "lessons", "pr-12-456.md"))).toBe(false);
    const state = JSON.parse(fs.readFileSync(path.join(p.paths.root, "pr-comments", "acme", "widgets", "12.json"), "utf8")) as { comments: Record<string, { outcome: string }> };
    expect(state.comments["456"]?.outcome).toBe("skipped");
  });

  it("rolls the records and proposals back when the record does not name the commit", async () => {
    env = makeEnv();
    const p = env.project();
    write(path.join(proposalsDir(p), "lessons", "keep.md"), "stay\n");
    const r = await fromPr(base(p, {
      invoker: lead(() => {
        write(path.join(recordsDir(p), "lessons", "pr-12-456.md"), "---\nstatus: active\ndate: 2026-11-29\ntitle: T\n---\n\n## Evidence\nplease rename this\n");
        write(path.join(proposalsDir(p), ".reviews", "20261123T100000Z.md"), "- pr-12-456: recorded: records/lessons/pr-12-456.md\n");
      }),
    }));
    expect(r.status).toBe("failed");
    expect(r.problems.join("\n")).toMatch(/does not name the commit|## Evidence|pr_comment/);
    expect(fs.existsSync(path.join(recordsDir(p), "lessons", "pr-12-456.md"))).toBe(false);
    expect(fs.readFileSync(path.join(proposalsDir(p), "lessons", "keep.md"), "utf8")).toBe("stay\n");
    expect(fs.existsSync(path.join(p.paths.root, "pr-comments"))).toBe(false);
  });

  it("changes nothing when GitHub cannot be read", async () => {
    env = makeEnv();
    const p = env.project();
    const before = fs.readdirSync(p.paths.root);
    const r = await fromPr(base(p, { gh: ghOf({ "/repos/acme/widgets/pulls/12": "fail" }) }));
    expect(r.status).toBe("failed");
    expect(r.problems.join("\n")).toMatch(/bad credentials/);
    expect(fs.readdirSync(p.paths.root)).toEqual(before);
  });

  it("does not present a comment that already lives in the archive", async () => {
    env = makeEnv();
    const p = env.project();
    write(path.join(recordsDir(p), ".archive", "20261101T000000Z", "lessons", "pr-12-456.md"), "old\n");
    let woken = false;
    const r = await fromPr(base(p, { invoker: lead(() => (woken = true)) }));
    expect(r.status).toBe("nothing");
    expect(woken).toBe(false);
  });

  it("keeps earlier comment ids when it writes the state", async () => {
    env = makeEnv();
    const p = env.project();
    const file = path.join(p.paths.root, "pr-comments", "acme", "widgets", "12.json");
    write(file, JSON.stringify({ comments: { "1": { at: WHEN, outcome: "skipped" } } }));
    const r = await fromPr(base(p, {
      invoker: lead(() => {
        write(path.join(recordsDir(p), "lessons", "pr-12-456.md"), kept());
        write(path.join(proposalsDir(p), ".reviews", "20261123T100000Z.md"), "- pr-12-456: recorded: records/lessons/pr-12-456.md\n");
      }),
    }));
    expect(r.status).toBe("done");
    const state = JSON.parse(fs.readFileSync(file, "utf8")) as { comments: Record<string, { outcome: string }> };
    expect(state.comments["1"]?.outcome).toBe("skipped");
    expect(state.comments["456"]?.outcome).toBe("recorded");
  });

  it("fetches nothing when the lead is missing, and nothing when the pull request is in another repository", async () => {
    env = makeEnv();
    const p = env.project();
    const seen: string[] = [];
    const missing = await fromPr(base({ ...p, lead: "nobody" }, { gh: ghOf(routes(), seen) }));
    expect(missing.status).toBe("failed");
    expect(missing.problems.join("\n")).toMatch(/nobody/);
    expect(seen).toEqual([]);
    const mismatch = await fromPr(base(p, {
      gh: ghOf(routes({ "/repos/acme/widgets/pulls/12": [{ user: { login: "author" }, base: { repo: { full_name: "other/widgets" } } }] })),
    }));
    expect(mismatch.status).toBe("failed");
    expect(mismatch.problems.join("\n")).toMatch(/other\/widgets/);
    expect(fs.existsSync(path.join(p.paths.root, "pr-comments"))).toBe(false);
  });

  it("refuses a state file that is not in the right shape, before fetching", async () => {
    env = makeEnv();
    const p = env.project();
    const file = path.join(p.paths.root, "pr-comments", "acme", "widgets", "12.json");
    write(file, "{");
    const seen: string[] = [];
    const r = await fromPr(base(p, { gh: ghOf(routes(), seen) }));
    expect(r.status).toBe("failed");
    expect(seen).toEqual([]);
    expect(fs.readFileSync(file, "utf8")).toBe("{");
  });
});
