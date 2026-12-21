import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { assertDoneMail, ensureProjectDirs, parseRaw, routeOutboxes } from "../src/mailbox.js";
import { outboxDir } from "../src/policy.js";
import { advanceJournal, readJournal } from "../src/solo-evidence-journal.js";
import { makeEnv, write } from "./helpers.js";

it("binds done to the original bytes even after equivalent YAML replacement", () => {
  const env = makeEnv();
  try {
    const project = env.project();
    ensureProjectDirs(project);
    const file = path.join(outboxDir(project, "lead"), "final.md");
    const raw = "---\ntype: done\nsubject: shipped\n---\n\nsummary\n";
    write(file, raw);
    const done = routeOutboxes(project).done!;
    assertDoneMail(done);
    expect(() => assertDoneMail(done, "0".repeat(64))).toThrow(/Changed/);
    const replacement = raw.replace("type:", "# replaced\ntype:");
    write(file, replacement);
    expect(() => assertDoneMail(done)).toThrow(/Changed/);
    expect(parseRaw(raw)).toEqual(parseRaw(replacement));
    expect(done.mailDigest).toBe(createHash("sha256").update(raw).digest("hex"));
  } finally {
    env.cleanup();
  }
});

it("reserves space for later receipts before persisting an intent", () => {
  const env = makeEnv();
  try {
    const digest = "a".repeat(64);
    const dir = fs.realpathSync(env.root);
    const key = { epoch: 1, nonce: "n", stageDigest: digest, mailDigest: digest };
    const report = "x".repeat(16 * 1024 * 1024 - 1024);
    expect(() =>
      advanceJournal(dir, 1, key, { phase: "intent", report, verify: null, inputsDigest: digest, tree: digest }),
    ).toThrow(/reserve/);
    expect(readJournal(dir, 1, key)).toBeUndefined();
  } finally {
    env.cleanup();
  }
});
