import { expect, it } from "vitest";
import { reportProof } from "../src/solo-evidence-proof.js";

const common = { coverage: "all", reuse: "existing", gaps: "none", exclusions: "none" };
const effort = { ...common, dev: 3, test: 2, total: 5 };
const size = { ...common, size: "M", rationale: "two services", permissionGaps: "none", apiGaps: "none", sequence: ["dev", "test"] };
function check(value: object, kind: "effort" | "size", quote = "actual passage", key = "bound") {
  const body = "actual passage\nWORKFLOW " + JSON.stringify(value);
  const reply = "REPORT " + JSON.stringify({ key, citations: [{ id: "AC-1", line: 1, quote }] });
  return reportProof(body, kind, ["AC-1"], "bound", reply);
}

it("requires estimate-specific coverage, exact citations and snapshot identity", () => {
  expect(check(effort, "effort")).toBeUndefined();
  expect(check(size, "size")).toBeUndefined();
  expect(check({ ...effort, total: 4 }, "effort")).toBeTruthy();
  expect(check({ ...size, apiGaps: "" }, "size")).toBeTruthy();
  expect(check(effort, "effort", "invented")).toBeTruthy();
  expect(check(effort, "effort", "actual passage", "old")).toBeTruthy();
});

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { historyDelivery } from "../src/solo-evidence-proof.js";

it("reads back the exact target even when two tips share a tree", () => {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "proof-")));
  try {
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.org", ...args], { cwd: repo }).toString().trim();
    git("init", "-q");
    git("commit", "--allow-empty", "-qm", "base");
    const baseSha = git("rev-parse", "HEAD");
    git("commit", "--allow-empty", "-qm", "tip");
    const sourceSha = git("rev-parse", "HEAD");
    const read = () => historyDelivery({ repo, baseSha, sourceSha }, { originalTip: baseSha, targetRef: "refs/heads/output" });
    expect(read().observed).toBe(false);
    git("branch", "output", baseSha);
    expect(read().observed).toBe(false);
    git("branch", "-f", "output", sourceSha);
    expect(read().observed).toBe(true);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
