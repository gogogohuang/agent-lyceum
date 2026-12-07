import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { deliver, listUnread, routeOutboxes } from "../src/mailbox.js";
import { outboxDir } from "../src/policy.js";
import { buildSystemPrompt } from "../src/prompt.js";
import { bindRunProject } from "../src/run-store.js";
import { soloProject, soloReviewProject } from "../src/solo.js";
import { FULL_DONE, makeEnv, withSections, write, type TestEnv } from "./helpers.js";

let env: TestEnv;
afterEach(() => env?.cleanup());

function projectOf() {
  env = makeEnv();
  const base = soloReviewProject(env.project(), "fe-member", "qa-member");
  const runDir = path.join(base.paths.runs, "run-1");
  return bindRunProject(base, runDir, "run");
}

function drop(project: ReturnType<typeof projectOf>, from: string, name: string, text: string) {
  write(path.join(outboxDir(project, from), name), text);
}

function reply(to: string, body: string, verdict?: string): string {
  const line = verdict ? `verdict: ${verdict}\n` : "";
  return `---\nto: ${to}\ntype: reply\nsubject: review\n${line}---\n\n${body}\n`;
}

describe("solo reviewer mail", () => {
  it("delivers one pass reply", () => {
    const project = projectOf();
    drop(project, "qa-member", "a.md", reply("fe-member", withSections("reply", "looks good"), "pass"));
    const route = routeOutboxes(project);
    expect(route.delivered).toEqual([expect.objectContaining({ from: "qa-member", to: "fe-member", verdict: "pass" })]);
    expect(route.rejected).toEqual([]);
  });

  it("rejects a reply that has no verdict", () => {
    const project = projectOf();
    drop(project, "qa-member", "a.md", reply("fe-member", withSections("reply", "looks good")));
    const route = routeOutboxes(project);
    expect(route.delivered).toEqual([]);
    expect(route.rejected.map((r) => r.reason).join("\n")).toContain("only one reply with a verdict");
  });

  it("rejects a done from the reviewer", () => {
    const project = projectOf();
    drop(project, "qa-member", "a.md", `---\nto: fe-member\ntype: done\nsubject: finished\noutcome: completed\n---\n\n${FULL_DONE}`);
    const route = routeOutboxes(project);
    expect(route.delivered).toEqual([]);
    expect(route.done).toBeUndefined();
    expect(route.rejected.map((r) => r.reason).join("\n")).toContain("only one reply with a verdict");
  });

  it("rejects a reply addressed to someone else", () => {
    const project = projectOf();
    drop(project, "qa-member", "a.md", reply("lead", withSections("reply", "looks good"), "pass"));
    const route = routeOutboxes(project);
    expect(route.delivered).toEqual([]);
    expect(route.rejected.map((r) => r.reason).join("\n")).toContain("only one reply with a verdict");
  });

  it("rejects a verdict that is not one of the three", () => {
    const project = projectOf();
    drop(project, "qa-member", "a.md", reply("fe-member", withSections("reply", "looks good"), "ship"));
    const route = routeOutboxes(project);
    expect(route.delivered).toEqual([]);
    expect(route.rejected.map((r) => r.reason).join("\n")).toContain("only one reply with a verdict");
  });

  it("delivers the first verdict in a batch and rejects the second", () => {
    const project = projectOf();
    drop(project, "qa-member", "a.md", reply("fe-member", withSections("reply", "first"), "pass"));
    drop(project, "qa-member", "b.md", reply("fe-member", withSections("reply", "second"), "fail"));
    const route = routeOutboxes(project);
    expect(route.delivered).toEqual([expect.objectContaining({ verdict: "pass" })]);
    expect(route.rejected).toHaveLength(1);
    expect(route.rejected[0]?.reason).toContain("only one reply with a verdict");
  });

  it("still delivers the implementer's done", () => {
    const project = projectOf();
    drop(project, "fe-member", "a.md", `---\ntype: done\nsubject: finished\noutcome: completed\n---\n\n${FULL_DONE}`);
    const route = routeOutboxes(project);
    expect(route.done?.from).toBe("fe-member");
    expect(route.rejected).toEqual([]);
  });

  it("rejects a verdict reply that is missing a section and does not send a failure", () => {
    const project = projectOf();
    const body = "## Changes\nx\n## Verification\nx\n## Risks\nx\n";
    drop(project, "qa-member", "a.md", reply("fe-member", body, "pass"));
    const route = routeOutboxes(project);
    expect(route.delivered).toEqual([]);
    expect(route.rejected.map((r) => r.reason).join("\n")).toContain("only one reply with a verdict");
    expect(listUnread(project, "qa-member").filter((m) => m.meta.type === "failure")).toEqual([]);
  });

  it("does not mail a failure when the reviewer's outbox cannot be parsed", () => {
    const project = projectOf();
    drop(project, "qa-member", "a.md", "not frontmatter\n");
    const route = routeOutboxes(project);
    expect(route.delivered).toEqual([]);
    expect(route.rejected).toHaveLength(1);
    expect(listUnread(project, "qa-member").filter((m) => m.meta.type === "failure")).toEqual([]);
  });

  it("does not mail a failure when the reviewer's mail names another run", () => {
    const project = projectOf();
    drop(
      project,
      "qa-member",
      "a.md",
      `---\nto: fe-member\ntype: reply\nsubject: review\nverdict: pass\nrun_id: other-run\n---\n\n${withSections("reply", "x")}\n`,
    );
    const route = routeOutboxes(project);
    expect(route.delivered).toEqual([]);
    expect(route.rejected[0]?.reason).toContain("other-run");
    expect(listUnread(project, "qa-member").filter((m) => m.meta.type === "failure")).toEqual([]);
  });

  it("delivers a later verdict whose body repeats an earlier one", () => {
    const project = projectOf();
    const body = withSections("reply", "same text");
    drop(project, "qa-member", "a.md", reply("fe-member", body, "changes_requested"));
    const first = routeOutboxes(project);
    expect(first.delivered).toEqual([expect.objectContaining({ verdict: "changes_requested" })]);
    drop(project, "qa-member", "b.md", reply("fe-member", body, "pass"));
    const second = routeOutboxes(project);
    expect(second.delivered).toEqual([expect.objectContaining({ verdict: "pass" })]);
  });

  it("writes verdict on a solo-review inbox copy and not on a team inbox copy", () => {
    const reviewed = projectOf();
    drop(reviewed, "qa-member", "a.md", reply("fe-member", withSections("reply", "x"), "pass"));
    const reviewedRoute = routeOutboxes(reviewed);
    expect(fs.readFileSync(reviewedRoute.delivered[0]!.file, "utf8")).toContain("verdict: pass");

    env.cleanup();
    env = makeEnv();
    const plain = bindRunProject(soloProject(env.project(), "fe-member"), path.join(env.project().paths.runs, "run-1"), "run");
    const sent = deliver(plain, { from: "fe-member", to: "fe-member", type: "reply", subject: "note", body: "body\n", verdict: "pass" });
    expect(fs.readFileSync(sent.file, "utf8")).not.toContain("verdict:");
  });

  it("adds the review sentence only when a reviewer is configured", () => {
    env = makeEnv();
    const plain = soloProject(env.project(), "fe-member");
    const author = plain.agents["fe-member"]!;
    expect(buildSystemPrompt(plain, author)).not.toContain("If a review sends the work back");
    const reviewed = soloReviewProject(env.project(), "fe-member", "qa-member");
    expect(buildSystemPrompt(reviewed, reviewed.agents["fe-member"]!)).toContain("If a review sends the work back");
  });
});
