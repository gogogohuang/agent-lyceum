import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { deliver, deliverOnce, markRead, serialize } from "../src/mailbox.js";
import { RouteJournal } from "../src/message-store.js";
import { buildUserPrompt } from "../src/prompt.js";
import { bindRunProject } from "../src/run-store.js";
import { makeEnv, type TestEnv } from "./helpers.js";

let env: TestEnv;
afterEach(() => env?.cleanup());

function setup() {
  env = makeEnv();
  const base = env.project();
  const p = bindRunProject(base, path.join(base.paths.runs, "run-a"), "run");
  const journal = new RouteJournal(p.run!.dir);
  const to = "fe-member";
  const reply = (body: string, from = to) =>
    deliverOnce(p, journal, body, { from, to: "lead", type: "reply", subject: "evidence", body }).msg;
  const prompt = (refs: string, goal = "check") => {
    const mail = deliver(p, { from: "lead", to, type: "task", subject: "follow-up", body: `## Goal\n${goal}\n## Upstream\n${refs}` });
    return buildUserPrompt(p, p.agents[to]!, [mail], 1);
  };
  return { reply, prompt, p, journal };
}

it("shows a member's archived reply once as evidence and never recursively expands it", () => {
  const { reply, prompt } = setup();
  const hidden = reply("older history");
  const prior = reply(`## Verification\nbutton test passed\n## Upstream\n${hidden.meta.id}`);
  markRead([prior.file]);
  const result = prompt(`- mail \`${prior.meta.id}\` and ${prior.meta.id}`, hidden.meta.id);
  expect(result.match(/button test passed/g)).toHaveLength(1);
  expect(result).toContain(`</messages>\n<upstream_mail id="${prior.meta.id}" from="fe-member"`);
  expect(result).not.toContain("older history");
});

it("rejects other senders, mismatched run stamps, missing files and links", () => {
  const { reply, prompt } = setup();
  const other = reply("private evidence", "qa-member");
  const stale = reply("stale evidence");
  fs.writeFileSync(stale.file, serialize({ ...stale.meta, run_id: "run-b" }, stale.body));
  const linked = reply("linked evidence");
  fs.renameSync(linked.file, linked.file + ".target");
  fs.symlinkSync(linked.file + ".target", linked.file);
  for (const id of [other.meta.id, stale.meta.id, linked.meta.id, "0d2ef60b"]) {
    const out = prompt(id);
    expect(out).toContain(`[upstream mail ${id} unavailable]`);
    expect(out).not.toMatch(/private evidence|stale evidence|linked evidence/);
  }
});

it("bounds evidence while the lead is still processing mail and preserves UTF-8", () => {
  const { reply, prompt } = setup();
  const refs = [reply("好".repeat(5000)), reply("two"), reply("three"), reply("fourth omitted")];
  const out = prompt(refs.map(m => m.meta.id).join(", "));
  expect(out.match(/<upstream_mail /g)).toHaveLength(3);
  expect(out).toContain("好\n[upstream mail truncated]");
  expect(out).not.toMatch(/�|fourth omitted/);
});

it("does not reveal queued incoming tasks until they have been handled", () => {
  const { p, journal, prompt } = setup();
  const prior = deliverOnce(p, journal, "earlier", {
    from: "lead", to: "fe-member", type: "task", subject: "previous", body: "earlier instructions",
  }).msg;
  expect(prompt(prior.meta.id)).not.toContain("earlier instructions");
  markRead([prior.file]);
  expect(prompt(prior.meta.id)).toContain("earlier instructions");
});

it("keeps all three evidence slots when prose mixes commit hashes and missing mail", () => {
  const { reply, prompt } = setup();
  const [a, b, c] = ["first", "second", "third"].map(body => reply(body).meta.id);
  const out = prompt(`${a} (re-review of cdf4e7f4: major), 12345678, 00000000, 87654321, 98765432, ${b} (integration PASS on cdf4e7f4), commit \`abcdef12\`, ${c}`);
  expect(out.match(/<upstream_mail /g)).toHaveLength(3);
  expect(out.match(/ unavailable\]/g)).toHaveLength(3);
  expect(out).not.toMatch(/(?:cdf4e7f4|abcdef12|98765432) unavailable/);
});
