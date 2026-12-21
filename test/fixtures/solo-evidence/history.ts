import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type HistoricalCase = "legacy" | "task.md" | "result.md" | "reviews/r1.md" | "tampered" | "bundle";

// Git pack containing a single synthetic root commit ("Baseline") and its empty tree.
const pack = "UEFDSwAAAAIAAAAClQp4nJXLQQrCMBBG4X1Okb0gMUxjAiLioveYSf5iIGk1pqXHF8EL+Bbf7vUGaBJvhxQd2SgOEtg4g4Fk8skF6/0kAAVDitf+WJoe897XBn158Q0712fBMc8bl5yu+nQ2v/Thq4pLrbl3/PupO79R8gz1AZArMksgeJwDAAAAAAEr2FKIV+6YoPGJNRDLqOAiwx7r6Q==";
const tip = "77e9671cb69d99854ffb7ef77809e699221ffd9a";

/** Caller owns the scratch root. Expected reasons are semantic hints for replay tests, never written into the archive. */
export function historicalRun(root: string, scenario: HistoricalCase) {
  const dir = mkdtempSync(join(root, "archive-"));
  const bundle = scenario === "bundle";
  const task = bundle ? "Deliver history to intended.git refs/heads/release at " + tip : "Estimate implementation effort.";
  const report = bundle ? "History exported to history.bundle at " + tip : "Estimated effort: 30 minutes.";
  const digest = createHash("sha256").update(report).digest("hex");
  const files = {
    "state.json": JSON.stringify({
      schema_version: 4, run_id: "historical", project: "fixture", solo_agent: "author",
      end_reason: "done", outcome: "completed", review: "pass",
    }),
    "task.md": "## Acceptance criteria\n- " + task,
    "result.md": scenario === "tampered" ? report.replace("30", "90") : report,
    "done-1.md": report,
    "reviews/r1.md": "Verdict: pass\nReport SHA256: " + digest,
  };
  mkdirSync(join(dir, "reviews"));
  for (const [file, content] of Object.entries(files)) {
    if (file !== scenario) writeFileSync(join(dir, file), content);
  }
  if (bundle) {
    const header = Buffer.from("# v2 git bundle\n" + tip + " refs/heads/release\n\n");
    writeFileSync(join(dir, "history.bundle"), Buffer.concat([header, Buffer.from(pack, "base64")]));
  }
  const reason = scenario === "legacy" ? "missing manifest"
    : scenario === "tampered" ? "report digest mismatch"
    : bundle ? "missing target ref readback" : "missing " + scenario;
  return { dir, expected: { status: "BLOCKED" as const, reason } };
}
