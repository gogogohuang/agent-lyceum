import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as authorized from "../packages/lyceum-ctx-tool/src/core/memory-retrieval-darwin.js";
import { audit, type AuditReport, type ContextConfig, resolve } from "../packages/lyceum-ctx-tool/src/index.js";

const cli = fileURLToPath(new URL("../packages/lyceum-ctx-tool/src/cli.ts", import.meta.url));
const tsx = fileURLToPath(new URL("../node_modules/tsx/dist/loader.mjs", import.meta.url));

const paragraph = "Always run the full verification suite before you report that a change is finished.";
const tasks = ["harbor retry jitter seed", "release checklist"];

describe("context audit", { timeout: 60_000 }, () => {
  let scratch: string;
  let cwd: string;

  const write = (file: string, content: string) => {
    fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    fs.writeFileSync(path.join(cwd, file), content);
  };
  const run = (...args: string[]) => spawnSync(process.execPath, ["--import", tsx, cli, ...args], { cwd, encoding: "utf8" });
  const withoutTimings = ({ durationMs: _, ...report }: AuditReport) => report;
  const find = (report: AuditReport, code: string) => report.findings.filter((finding) => finding.code === code);
  const one = (request: Partial<Parameters<typeof audit>[0]> = {}) => audit({ cwd, tasks: ["harbor retry"], ...request });
  function snapshot(dir = cwd): string[] {
    return fs.readdirSync(dir).sort().flatMap((name) => {
      const file = path.join(dir, name);
      const stat = fs.lstatSync(file);
      const body = stat.isSymbolicLink() ? fs.readlinkSync(file)
        : stat.isFile() ? createHash("sha256").update(fs.readFileSync(file)).digest("hex") : "";
      const line = `${path.relative(cwd, file)} ${stat.mode} ${body}`;
      return stat.isDirectory() ? [line, ...snapshot(file)] : [line];
    });
  }

  beforeEach(() => {
    scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lyceum-ctx-audit-")));
    cwd = path.join(scratch, "project");
    write("AGENTS.md", "# Rules\n\n- Keep the change small.\n");
    write("memory/retry.md", "# Harbor\n\nharbor retry jitter seed comes from the workspace id.\n");
    write("memory/release.md", "# Release\n\nrelease checklist: tag, then publish.\n");
  });

  afterEach(() => fs.rmSync(scratch, { recursive: true, force: true }));

  it("AC1: SDK and CLI agree on two tasks and a second run is identical", () => {
    const report = audit({ cwd, tasks });
    expect(report.schemaVersion).toBe(1);
    expect(report.tasks.map((task) => task.task)).toEqual(tasks);
    expect(report.tasks[0]!.direct).toContainEqual({
      source: "agents", kind: "rules", location: "AGENTS.md", bytes: fs.statSync(path.join(cwd, "AGENTS.md")).size,
    });
    expect(report.tasks[0]!.onDemand.map((ref) => ref.file)).toEqual(["retry.md"]);
    expect(report.tasks[1]!.onDemand.map((ref) => ref.file)).toEqual(["release.md"]);
    for (const [index, task] of tasks.entries()) {
      const brief = resolve({ cwd, query: task, explain: true });
      expect(report.tasks[index]!.budget).toEqual(brief.budget);
      expect(report.tasks[index]!.excluded.map((item) => [item.reason, item.bytes]))
        .toEqual(brief.excluded!.map((item) => [item.reason, item.bytes]));
    }
    const output = run("audit", "--task", tasks[0]!, "--task", tasks[1]!);
    expect(output.status, output.stderr).toBe(0);
    expect(withoutTimings(JSON.parse(output.stdout))).toEqual(withoutTimings(report));
    expect(JSON.stringify(withoutTimings(report))).not.toContain(scratch);
    const markdown = run("--format", "markdown", "audit", "--task", tasks[0]!);
    expect(markdown.status, markdown.stderr).toBe(0);
    expect(markdown.stdout).toContain("## Task 1");
    expect(markdown.stdout).toContain("retry.md");
  });

  it("AC2: reports a duplicate block with every location", () => {
    write("AGENTS.md", `# Rules\n\n${paragraph}\n`);
    write("memory/release.md", `---\nname: release\n---\n# Release\n\n${paragraph.replace(" before ", "\n  before ")}\n`);
    const [finding, ...rest] = find(one(), "duplicate_block");
    expect(rest).toEqual([]);
    expect(finding).toMatchObject({ certainty: "confirmed", sources: ["agents", "memory"] });
    expect(finding!.evidence).toMatchObject([
      { source: "agents", file: "AGENTS.md", startLine: 3, endLine: 3 },
      { source: "memory", file: "release.md", startLine: 6, endLine: 7 },
    ]);
    expect(finding!.evidence[0]!.snippet).toContain("full verification suite");
    write("memory/release.md", "# Release\n\nNothing shared here.\n");
    expect(find(one(), "duplicate_block")).toEqual([]);
  });

  it("AC2: reports a suspected conflict with both sides, and not equal content", () => {
    write("AGENTS.md", "# Rules\n\n- Package manager: pnpm\n\n## Deploy\n\nDeploy from main.\n");
    write("memory/release.md", "- package manager: npm\n\n## Deploy\n\nDeploy from a tag.\n");
    const report = one();
    const conflicts = find(report, "suspected_conflict");
    expect(conflicts).toHaveLength(2);
    const heading = conflicts.find((finding) => finding.reason.includes("heading"))!;
    expect(heading.evidence.map((item) => [item.file, item.startLine, item.endLine]))
      .toEqual([["AGENTS.md", 5, 7], ["release.md", 3, 5]]);
    for (const finding of conflicts) {
      expect(finding.certainty).toBe("needs_review");
      expect(finding.sources).toEqual(["agents", "memory"]);
      expect(finding.evidence.map((item) => item.file)).toEqual(["AGENTS.md", "release.md"]);
    }
    expect(JSON.stringify(conflicts)).toContain("pnpm");
    expect(JSON.stringify(conflicts)).toContain("Deploy from a tag.");
    write("memory/release.md", "- Package manager: pnpm\n\n## Deploy\n\nDeploy  from main.\n");
    expect(find(one(), "suspected_conflict")).toEqual([]);
  });

  it("AC2: reports a missing path and nothing for URLs, anchors, globs, commands or existing paths", () => {
    write("src/present.ts", "export {};\n");
    write("AGENTS.md", [
      "# Rules", "",
      "See `src/gone.ts:12` and [guide](docs/guide.md#top).",
      "Fine: `src/present.ts`, `src/present.ts:1`, [present](./src/present.ts), [memory](memory/retry.md).",
      "Skip: [web](https://example.com/a.md) `https://example.com/b.ts` [anchor](#part) `src/*.ts` `npm run test/x.ts`",
      "`/etc/passwd.conf` `<dir>/file.ts` `path/to/file.ts` `src/{a,b}.ts` `!docs/skip.md` `$HOME/x.json` `e.g.` `Node.js` `~/x.md`",
      "", "```sh", "cat src/fenced-gone.ts", "`src/fenced-gone.ts`", "```", "",
    ].join("\n"));
    expect(find(one(), "stale_path").map((finding) => [finding.certainty, finding.path, finding.evidence[0]!.startLine]))
      .toEqual([["confirmed", "docs/guide.md", 3], ["needs_review", "src/gone.ts", 3]]);
    write("src/gone.ts", "export {};\n");
    write("docs/guide.md", "guide\n");
    expect(find(one(), "stale_path")).toEqual([]);
  });

  it("says unknown, not stale, when a path cannot be checked", () => {
    fs.mkdirSync(path.join(scratch, "outside"));
    fs.symlinkSync(path.join(scratch, "outside"), path.join(cwd, "linked"));
    write("AGENTS.md", "See `linked/a.ts` and [up](../elsewhere.md).\n");
    const report = one();
    expect(find(report, "stale_path")).toEqual([]);
    expect(find(report, "path_unknown").map((finding) => [finding.certainty, finding.path]))
      .toEqual([["needs_review", "../elsewhere.md"], ["needs_review", "linked/a.ts"]]);
  });

  it("AC2: reports a required rule that is missing or excluded by scope", () => {
    const config: ContextConfig = {
      version: 1, roots: { repo: "." },
      sources: [{ id: "team", kind: "rules", root: "repo", file: "TEAM.md", required: true, scope: "task" }],
    };
    const missing = one({ config });
    expect(find(missing, "required_rule_missing")).toMatchObject([
      { certainty: "confirmed", sources: ["team"], path: "TEAM.md", evidence: [] },
    ]);
    expect(missing.diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({ severity: "error", source: "team" })]));
    write(".ctx/config.json", JSON.stringify({ ...config, roots: { repo: ".." } }));
    const failed = run("audit", "--task", "x");
    expect(failed.status, failed.stderr).toBe(3);
    write("TEAM.md", "Team rule.\n");
    expect(find(one({ config }), "required_rule_missing")).toEqual([]);
    const excluded = one({ config, scopes: ["project"] });
    expect(find(excluded, "required_rule_missing")).toMatchObject([{ sources: ["team"] }]);
    expect(JSON.stringify(excluded)).not.toContain("TEAM.md");
    expect(find(one({ config, scopes: ["task"] }), "required_rule_missing")).toEqual([]);
  });

  it("reports a truncated required rule as not completely readable", () => {
    write("AGENTS.md", "x".repeat(1024 * 1024 + 1));
    expect(find(one(), "required_rule_missing")).toMatchObject([{ sources: ["agents"], reason: expect.stringContaining("file_truncated") }]);
  });

  it("AC2: reports required content over budget and optional items excluded by it", () => {
    write("package.json", "{}");
    write("AGENTS.md", `# Rules\n\n${"Keep the change small. ".repeat(100)}\n`);
    const over = one({ maxBytes: 0 });
    const size = fs.statSync(path.join(cwd, "AGENTS.md")).size;
    expect(find(over, "required_over_budget")).toMatchObject([
      { certainty: "confirmed", taskIndex: 0, sources: ["agents"], bytes: { limit: 0, required: size } },
    ]);
    const [excluded] = find(over, "optional_over_budget");
    expect(excluded).toMatchObject({ certainty: "confirmed", taskIndex: 0 });
    expect(excluded!.sources).toEqual(["checks", "memory"]);
    expect(excluded!.bytes!.excluded).toBeGreaterThan(0);
    // Optional content that still fits the budget is not part of the required overflow.
    const partly = one({ maxBytes: size - 1 });
    expect(partly.tasks[0]!.direct.map((item) => item.source)).toContain("checks");
    expect(find(partly, "required_over_budget")[0]!.sources).toEqual(["agents"]);
    const fits = one({ maxBytes: 100_000 });
    expect(find(fits, "required_over_budget")).toEqual([]);
    expect(find(fits, "optional_over_budget")).toEqual([]);
  });

  it("AC3: keeps rules at zero budget, never leaks unadmitted markers and never writes", () => {
    const marker = "UNADMITTED_MARKER_7319";
    const body = `# ${marker}\n\n${marker}: value\n\n\`${marker}/gone.ts\`\n\n${paragraph} ${marker}\n`;
    fs.writeFileSync(path.join(scratch, `${marker}.md`), body);
    write(`private/${marker}.md`, body);
    write(`memory/.${marker}.md`, body);
    fs.symlinkSync(path.join(scratch, `${marker}.md`), path.join(cwd, "memory", "linked.md"));
    fs.symlinkSync(scratch, path.join(cwd, "memory", "outside"));
    // The excluded rules file also sits inside an admitted memory root.
    // Its header makes the YAML parser warn with the key.
    write(`memory/${marker}-rules.md`, `---\n[${marker}]: value\n---\nharbor retry\n${body}`);
    const config: ContextConfig = {
      version: 1, roots: { repo: ".", memory: "memory", private: "private" },
      sources: [
        { id: "agents", kind: "rules", root: "repo", file: "AGENTS.md", required: true },
        { id: "notes", kind: "memory", root: "memory", scope: "project" },
        { id: "hidden", kind: "memory", root: "private", scope: "task" },
        { id: "secret", kind: "rules", root: "memory", file: `${marker}-rules.md`, scope: "task" },
      ],
    };
    write("config.json", JSON.stringify({ ...config, roots: { repo: ".", memory: "memory", private: "private" } }));
    const before = snapshot();
    const report = audit({ cwd, config, scopes: ["project"], tasks: [marker.toLowerCase()], maxBytes: 0 });
    expect(report.tasks[0]!.direct.map((item) => item.source)).toEqual(["agents"]);
    expect(report.tasks[0]!.budget.requiredBytes).toBe(fs.statSync(path.join(cwd, "AGENTS.md")).size);
    // The task text is the caller's own input.
    const { tasks: [task], ...rest } = report;
    const { task: _, ...selected } = task!;
    expect(JSON.stringify([rest, selected])).not.toContain(marker);
    for (const format of ["json", "markdown"]) {
      const output = run("--config", "config.json", "--scope", "project", "--format", format,
        "audit", "--task", "harbor retry", "--max-bytes", "0");
      expect(output.status, output.stderr).toBe(0);
      expect(output.stdout + output.stderr).not.toContain(marker);
    }
    expect(snapshot()).toEqual(before);
    expect(run("--config", "config.json", "audit").status).toBe(2);
    expect(run("audit", "--task", " ").status).toBe(2);
    expect(() => audit({ cwd, tasks: [] })).toThrow("task");
    fs.unlinkSync(path.join(cwd, "AGENTS.md"));
    const broken = snapshot();
    expect(run("--config", "config.json", "audit", "--task", "harbor").status).toBe(3);
    expect(snapshot()).toEqual(broken);
  });

  it("AC4: finds problems in an unlabeled repo without asking for classification", () => {
    fs.rmSync(path.join(cwd, "AGENTS.md"));
    write("memory/retry.md", `${paragraph}\n\nOwner: alice\n\nRead \`src/gone.ts\`.\n`);
    write("memory/release.md", `${paragraph}\n\nOwner: bob\n`);
    write("src/index.ts", "export {};\n");
    const report = one({ maxBytes: 0 });
    expect(report.findings.map((finding) => [finding.code, finding.certainty])).toEqual([
      ["required_rules_unknown", "needs_review"],
      ["optional_over_budget", "confirmed"],
      ["duplicate_block", "confirmed"],
      ["stale_path", "needs_review"],
      ["suspected_conflict", "needs_review"],
    ]);
    expect(find(report, "required_rules_unknown")[0]!.reason).toMatch(/no required rules/i);
    expect(find(report, "suspected_conflict")[0]!.evidence.map((item) => item.snippet)).toEqual(["Owner: bob", "Owner: alice"]);
    // A memory root alone does not stand for the repository, so the same path cannot be checked.
    const alone = one({ config: { version: 1, roots: { notes: "memory" }, sources: [{ id: "notes", kind: "memory", root: "notes" }] } });
    expect(find(alone, "stale_path")).toEqual([]);
    expect(find(alone, "path_unknown")).toMatchObject([{ certainty: "needs_review", path: "src/gone.ts" }]);
  });

  it("bounds findings and snippets and says so", () => {
    write("AGENTS.md", Array.from({ length: 150 }, (_, i) => `See \`gone/file${i}.ts\`.`).join("\n\n")
      + `\n\n${"長".repeat(400)}\n`);
    write("memory/release.md", `${"長".repeat(400)}\n`);
    const report = one();
    expect(report.findings).toHaveLength(100);
    expect(report.diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({ code: "audit_truncated" })]));
    const snippet = find(report, "duplicate_block")[0]!.evidence[0]!.snippet!;
    expect(Buffer.byteLength(snippet)).toBeLessThanOrEqual(200);
    expect(snippet).not.toContain("\uFFFD");
  });

  it("ignores superseded notes, like selection does", () => {
    write("memory/retry.md", `---\nstatus: superseded\n---\n${paragraph}\n`);
    write("memory/release.md", `${paragraph}\n`);
    expect(find(one(), "duplicate_block")).toEqual([]);
  });

  it("AC3: names a rejected symlinked rules source by id only", () => {
    const marker = "REJECTED_RULES_4821";
    fs.writeFileSync(path.join(scratch, "target.md"), "text\n");
    fs.symlinkSync(path.join(scratch, "target.md"), path.join(cwd, `${marker}.md`));
    const config: ContextConfig = {
      version: 1, roots: { repo: "." }, sources: [{ id: "linked", kind: "rules", root: "repo", file: `${marker}.md` }],
    };
    const report = one({ config });
    expect(report.tasks[0]!.excluded).toEqual([{ source: "linked", reason: "unsafe_path", bytes: 0 }]);
    expect(JSON.stringify(report)).not.toContain(marker);
  });

  it("AC3: does not report an admitted rules file that lies in an excluded memory root", () => {
    const marker = "OVERLAP_MARKER_5530";
    write(`docs/${marker}.md`, `${marker}: value\n\nSee \`${marker}/gone.ts\`.\n`);
    write("AGENTS.md", `${marker.toLowerCase()}: other\n`);
    const config: ContextConfig = {
      version: 1, roots: { repo: ".", docs: "docs" },
      sources: [
        { id: "overlap", kind: "rules", root: "repo", file: `docs/${marker}.md` },
        { id: "hidden", kind: "memory", root: "docs", scope: "task" },
      ],
    };
    for (const maxBytes of [0, 8000]) {
      const report = one({ config, scopes: ["project"], maxBytes });
      expect(JSON.stringify(report)).not.toContain(marker);
      expect(report.findings.filter((finding) => finding.evidence.length)).toEqual([]);
      expect(report.tasks[0]!.direct).toEqual([]);
      expect(report.diagnostics).toContainEqual(expect.objectContaining({ code: "scope_overlap", source: "overlap" }));
    }
  });

  it("handles more findings and repeated labels than fit in one call's arguments", () => {
    const labels = (prefix: string, value: string) =>
      Array.from({ length: 90_000 }, (_, i) => `${prefix}${i.toString(36)}: ${value}`).join("\n");
    write("A.md", labels("a", "1"));
    write("B.md", labels("a", "2"));
    write("C.md", labels("c", "1"));
    write("D.md", labels("c", "2"));
    write("E.md", "k: 1\n".repeat(60_000));
    const config: ContextConfig = {
      version: 1, roots: { repo: "." },
      sources: ["A", "B", "C", "D", "E"].map((id) => ({ id, kind: "rules" as const, root: "repo", file: `${id}.md` })),
    };
    const report = one({ config });
    expect(report.findings).toHaveLength(100);
    expect(report.diagnostics).toContainEqual(expect.objectContaining({ code: "audit_truncated" }));
  });

  it("keeps a snippet with a lone CR inside its literal Markdown block", () => {
    write("AGENTS.md", "See `src/gone.ts`.\rESCAPED <b>x</b>\n");
    const output = run("--format", "markdown", "audit", "--task", "x");
    expect(output.status, output.stderr).toBe(0);
    const lines = output.stdout.split(/\r\n|\r|\n/).filter((line) => line.includes("ESCAPED"));
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(line).toMatch(/^ {4}/);
  });

  it("reports a path as unknown when the reader cannot confirm the file's identity", () => {
    write("AGENTS.md", "See `src/gone.ts`.\n");
    expect(find(one(), "stale_path")).toHaveLength(1);
    const real = authorized.runAuthorizedOperations;
    const spy = vi.spyOn(authorized, "runAuthorizedOperations").mockImplementation((requests) =>
      requests[0]?.kind === "read" ? requests.map(() => ({ ok: false, reason: "identity_changed" })) : real(requests));
    try {
      const report = one();
      expect(find(report, "stale_path")).toEqual([]);
      expect(find(report, "path_unknown")).toMatchObject([{ certainty: "needs_review", path: "src/gone.ts" }]);
    } finally {
      spy.mockRestore();
    }
  });

  it("applies supersession before the snapshot size limit", () => {
    write("AGENTS.md", `# Rules\n\n${paragraph}\n`);
    write("memory/a-old.md", `${paragraph}\n`);
    for (let i = 0; i < 40; i++) write(`memory/m${i}.md`, `${`filler ${i} `.repeat(8000).slice(0, 60_000)}\n`);
    write("memory/z-new.md", "---\nsupersedes: [a-old]\n---\nThe current rule.\n");
    const report = one();
    expect(find(report, "duplicate_block")).toEqual([]);
    expect(report.diagnostics).toContainEqual(expect.objectContaining({ code: "audit_truncated" }));
  });

  it("keeps a note whose name is ambiguous, like selection does", () => {
    write("AGENTS.md", `# Rules\n\n${paragraph}\n`);
    write("memory/one.md", `---\naliases: [shared]\nname: shared\n---\n${paragraph}\n`);
    write("memory/two.md", "---\naliases: [shared]\nname: shared\n---\nOther text.\n");
    write("memory/x.md", "---\nsupersedes: [shared]\n---\nX.\n");
    write("memory/y.md", "---\nsupersedes: [two]\n---\nY.\n");
    expect(find(one(), "duplicate_block")).toHaveLength(1);
  });

  it("AC3: an excluded file system root covers every admitted rules file", () => {
    const config: ContextConfig = {
      version: 1, roots: { repo: ".", all: path.parse(cwd).root },
      sources: [
        { id: "agents", kind: "rules", root: "repo", file: "AGENTS.md" },
        { id: "hidden", kind: "memory", root: "all", scope: "task" },
      ],
    };
    const report = one({ config, scopes: ["project"] });
    expect(JSON.stringify(report)).not.toContain("AGENTS.md");
    expect(report.diagnostics).toContainEqual(expect.objectContaining({ code: "scope_overlap", source: "agents" }));
  });

  it("copies no more than a snippet for each reference on a long line", () => {
    write("AGENTS.md", `${Array.from({ length: 4000 }, (_, i) => `\`g/${i}.ts\``).join(" ")}\n`);
    const from = vi.spyOn(Buffer, "from");
    let copied: number;
    try {
      one();
      copied = from.mock.calls.reduce((sum, [value]) => sum + (typeof value === "string" ? value.length : 0), 0);
    } finally {
      from.mockRestore();
    }
    expect(copied).toBeLessThan(5_000_000);
  });

  it("accepts more task diagnostics than fit in one call's arguments", () => {
    const config: ContextConfig = {
      version: 1, roots: { repo: "." },
      sources: Array.from({ length: 64 }, (_, i) => ({
        id: `r${i}`, kind: "rules" as const, root: "repo", file: "AGENTS.md", required: true, scope: "task" as const,
      })),
    };
    const report = one({ config, scopes: ["project"], tasks: Array.from({ length: 2100 }, (_, i) => `task ${i}`) });
    expect(report.tasks).toHaveLength(2100);
  });

  it.runIf(process.platform === "darwin")("AC3: recognizes an excluded root under another path of the same directory", () => {
    const marker = "ALIAS_MARKER_6642";
    write(`docs/${marker}.md`, `${marker} text\n`);
    const config: ContextConfig = {
      version: 1, roots: { repo: ".", docs: `/System/Volumes/Data${cwd}/docs` },
      sources: [
        { id: "alias", kind: "rules", root: "repo", file: `docs/${marker}.md` },
        { id: "hidden", kind: "memory", root: "docs", scope: "task" },
      ],
    };
    expect(fs.statSync(config.roots.docs!).ino).toBe(fs.statSync(path.join(cwd, "docs")).ino);
    const report = one({ config, scopes: ["project"] });
    expect(JSON.stringify(report)).not.toContain(marker);
    expect(report.diagnostics).toContainEqual(expect.objectContaining({ code: "scope_overlap", source: "alias" }));
  });

  it("does not let an excluded rules file supersede an admitted note", () => {
    write("AGENTS.md", `# Rules\n\n${paragraph}\n`);
    write("memory/a.md", `${paragraph}\n`);
    write("memory/b.md", "---\nsupersedes: [a]\n---\nExcluded.\n");
    const config: ContextConfig = {
      version: 1, roots: { repo: ".", memory: "memory" },
      sources: [
        { id: "agents", kind: "rules", root: "repo", file: "AGENTS.md" },
        { id: "notes", kind: "memory", root: "memory" },
        { id: "secret", kind: "rules", root: "memory", file: "b.md", scope: "task" },
      ],
    };
    expect(find(one({ config }), "duplicate_block")).toEqual([]);
    expect(find(one({ config, scopes: ["project"] }), "duplicate_block")).toHaveLength(1);
  });

  it("says unknown when a path goes back through a directory that may be a symlink", () => {
    fs.mkdirSync(path.join(scratch, "outside"));
    fs.symlinkSync(path.join(scratch, "outside"), path.join(cwd, "linked"));
    write("AGENTS.md", "See `linked/../gone.ts`, [up](linked/../gone.md) and [fine](./gone2.md).\n");
    const report = one();
    expect(find(report, "stale_path").map((finding) => finding.path)).toEqual(["./gone2.md"]);
    expect(find(report, "path_unknown").map((finding) => finding.path)).toEqual(["linked/../gone.md", "linked/../gone.ts"]);
  });

  it("keeps both sides of a conflict when the locations are cut", () => {
    write("AGENTS.md", "Owner: alice\n".repeat(30));
    write("memory/release.md", "Owner: bob\n");
    const [finding] = find(one(), "suspected_conflict");
    expect(finding!.evidence).toHaveLength(20);
    expect(new Set(finding!.evidence.map((item) => item.snippet))).toEqual(new Set(["Owner: alice", "Owner: bob"]));
    expect(finding!.evidence.map((item) => item.file)).toContain("release.md");
    expect(one().diagnostics).toContainEqual(expect.objectContaining({ code: "audit_truncated" }));
  });

  it("reports a missing required rule inside an excluded source by id only", () => {
    const marker = "MISSING_MARKER_8812";
    write("docs/note.md", "note\n");
    const config: ContextConfig = {
      version: 1, roots: { repo: ".", docs: "docs" },
      sources: [
        { id: "team", kind: "rules", root: "repo", file: `docs/${marker}.md`, required: true },
        { id: "hidden", kind: "memory", root: "docs", scope: "task" },
      ],
    };
    const report = one({ config, scopes: ["project"] });
    expect(find(report, "required_rule_missing")).toMatchObject([{ certainty: "confirmed", sources: ["team"] }]);
    expect(JSON.stringify(report)).not.toContain(marker);
  });

  it.runIf(process.platform === "darwin")("AC3: recognizes missing files and directories of an excluded source under another path", () => {
    const marker = "GONE_MARKER_2207";
    const alias = `/System/Volumes/Data${cwd}`;
    write("docs/note.md", "note\n");
    const rule = (id: string, root: string, file: string, scope: "project" | "task") =>
      ({ id, kind: "rules" as const, root, file, scope, required: scope === "project" });
    const config: ContextConfig = {
      version: 1, roots: { repo: ".", alias, gone: `${alias}/nowhere` },
      sources: [
        rule("file", "repo", `docs/${marker}.md`, "project"), rule("same", "alias", `docs/${marker}.md`, "task"),
        rule("deep", "repo", `nowhere/${marker}.md`, "project"), { id: "hidden", kind: "memory", root: "gone", scope: "task" },
      ],
    };
    const report = one({ config, scopes: ["project"] });
    expect(JSON.stringify(report)).not.toContain(marker);
    expect(find(report, "required_rule_missing").flatMap((finding) => finding.sources).sort()).toEqual(["deep", "file"]);
  });

  it("keeps budget findings right when a source overlaps an excluded one", () => {
    write("docs/rule.md", "rule text\n");
    const config = (required: boolean): ContextConfig => ({
      version: 1, roots: { repo: ".", docs: "docs" },
      sources: [
        { id: "overlap", kind: "rules", root: "repo", file: "docs/rule.md", required },
        { id: "hidden", kind: "memory", root: "docs", scope: "task" },
      ],
    });
    const optional = one({ config: config(false), scopes: ["project"], maxBytes: 0 });
    expect(find(optional, "optional_over_budget")).toEqual([]);
    expect(optional.tasks[0]!.excluded).toContainEqual({ source: "overlap", reason: "scope_overlap", bytes: 0 });
    const over = one({ config: config(true), scopes: ["project"], maxBytes: 0 });
    expect(find(over, "required_over_budget")).toMatchObject([{ sources: ["overlap"], bytes: { limit: 0, required: 10 } }]);
  });

  it("leaves out code blocks inside quotes and lists", () => {
    write("AGENTS.md", [
      "> Example:", ">", "> ```md", "> [guide](quoted/example.md)", "> ```", "> See [real](quoted/real.md).", "",
      "> ~~~", "> [open](quoted/open.md)", "", "After the quote: [after](after/real.md).", "",
      "- ```md", "  [item](list/example.md)", "  ```", "", "1. > ```", "   > [nested](nested/example.md)", "   > ```", "",
      ">     [indented](quoted/indented.md)", "", "```inline``` then [text](text/real.md).", "",
    ].join("\n"));
    expect(find(one(), "stale_path").map((finding) => finding.path)).toEqual(["after/real.md", "quoted/real.md", "text/real.md"]);
  });

  it("reads long runs of markers in linear time", () => {
    write("AGENTS.md", ["-  ", "1.  ", ">  ", "`` ` ", "](", "# ", "a: "].map((part) => part.repeat(20_000)).join("\n\n"));
    const start = performance.now();
    one();
    expect(performance.now() - start).toBeLessThan(15_000);
  });

  it("follows indentation, lists and nested fences to tell code from text", () => {
    write("AGENTS.md", [
      "Text.", "", "    - [guide](code/indented-item.md)", "", "Text with [a](real/a.md).", "",
      "~~~md", "> ```", "> [x](code/x.md)", "> ```", "[y](code/y.md)", "    ~~~", "[z](code/z.md)", "~~~", "[b](real/b.md)", "",
      "- item", "", "    - nested [c](real/c.md)", "", "      still nested [d](real/d.md)", "", "          [w](code/w.md)", "",
      "- ```", "  [v](code/v.md)", "", "After an unclosed fence in a list: [e](real/e.md).", "",
      "\t[tab](code/tab.md)", "",
    ].join("\n"));
    expect(find(one(), "stale_path").map((finding) => finding.path))
      .toEqual(["real/a.md", "real/b.md", "real/c.md", "real/d.md", "real/e.md"]);
  });

  it("shows the text that differs in a conflict", () => {
    const same = "Run the following command. ";
    write("AGENTS.md", `# Deployment\n\n${same}\n\nUse npm publish.\n\n## Long\n\n${same.repeat(20)}Then alpha.\n\nHost: ${"h".repeat(300)}1\n`);
    write("memory/release.md", `# Deployment\n\n${same}\n\nUse pnpm publish.\n\n## Long\n\n${same.repeat(20)}Then beta.\n\nHost: ${"h".repeat(300)}2\n`);
    const conflicts = find(one(), "suspected_conflict");
    expect(conflicts).toHaveLength(3);
    for (const finding of conflicts) expect(new Set(finding.evidence.map((item) => item.snippet)).size).toBe(2);
    const deployment = conflicts.find((finding) => finding.reason.includes("deployment"))!;
    expect(deployment.evidence).toMatchObject([
      { file: "AGENTS.md", startLine: 5, endLine: 5, snippet: "Use npm publish." },
      { file: "release.md", startLine: 5, endLine: 5, snippet: "Use pnpm publish." },
    ]);
  });

  it("shows the difference when the same text is split into other paragraphs", () => {
    write("AGENTS.md", "## Deploy\n\n* Check changelog.\nVerify staging.\nUse npm publish.\n\nDone.\n");
    write("memory/release.md", "## Deploy\n\n- Check changelog.\n\nVerify\nstaging.\n\nUse pnpm publish.\n\nDone.\n");
    write("memory/retry.md", "## Deploy\n\n- Check changelog.\n");
    const [finding] = find(one(), "suspected_conflict");
    expect(finding!.evidence.map((item) => [item.file, item.startLine, item.endLine, item.snippet])).toEqual([
      ["AGENTS.md", 4, 5, "Verify staging.\nUse npm publish."],
      ["release.md", 5, 6, "Verify\nstaging."],
      ["retry.md", 3, 3, "- Check changelog."],
    ]);
    fs.rmSync(path.join(cwd, "memory/retry.md"));
    expect(find(one(), "suspected_conflict")[0]!.evidence.map((item) => item.snippet)).toEqual(["Use npm publish.", "Use pnpm publish."]);
  });

  it("shows the difference after a long heading and multi-byte text", () => {
    const heading = "## 正式環境發布流程與部署前檢查清單（所有服務皆適用）";
    const body = "部署前務必確認所有單元測試和整合測試都已通過，並請值班工程師再次確認正式環境版本號，最後使用";
    for (const repeat of [0, 1, 2, 3, 4]) {
      const text = (tool: string) => `${heading}\n\n${"先備份。".repeat(repeat * 3)}${body} ${tool} publish。\n\nHost: ${"😀".repeat(repeat * 15)}${tool}\n`;
      write("AGENTS.md", text("npm"));
      write("memory/release.md", text("pnpm"));
      const conflicts = find(one(), "suspected_conflict");
      expect(conflicts).toHaveLength(2);
      for (const { evidence } of conflicts) {
        expect(evidence.map((item) => /p?npm/.exec(item.snippet!)?.[0])).toEqual(["npm", "pnpm"]);
        expect(evidence.map((item) => item.snippet).join()).not.toContain("\uFFFD");
      }
    }
  });

  it("judges a link by its target, not by a path in its label", () => {
    write("packages/tool/src/index.ts", "export {};\n");
    write("AGENTS.md", [
      "Edit [`src/index.ts`](packages/tool/src/index.ts) or [the `src/a.ts` file][ref].",
      "Gone: [`src/b.ts`](packages/tool/src/b.ts), `src/c.ts`.", "",
    ].join("\n"));
    expect(find(one(), "stale_path").map((finding) => finding.path)).toEqual(["packages/tool/src/b.ts", "src/c.ts"]);
  });

  it("keeps a broken link apart from inline code with the same path", () => {
    write("AGENTS.md", "From packages/tool, edit `src/index.ts`.\n\n".repeat(25));
    write("memory/release.md", "See [entry point](src/index.ts).\n");
    const findings = find(one(), "stale_path").sort((a, b) => a.certainty.localeCompare(b.certainty));
    expect(findings.map((finding) => [finding.certainty, finding.path, [...new Set(finding.evidence.map((item) => item.file))]]))
      .toEqual([["confirmed", "src/index.ts", ["release.md"]], ["needs_review", "src/index.ts", ["AGENTS.md"]]]);
  });

  it("judges a link by its own place, not by the same path under another root", () => {
    write("package.json", "{}\n");
    write("src/AGENTS.md", "See [manifest](../package.json), [up](../b.ts), [a](a.ts), `a.ts`, `deep/a.ts`, [own](own.ts), [back](core/../own.ts) and [gone](gone.md).\n");
    for (const file of ["src/core/a.ts", "src/core/deep/a.ts", "src/b.ts", "src/own.ts"]) write(file, "export {};\n");
    const config: ContextConfig = {
      version: 1, roots: { src: "src", core: "src/core" },
      sources: [
        { id: "agents", kind: "rules", root: "src", file: "AGENTS.md" },
        { id: "env", kind: "environment", root: "core" },
      ],
    };
    const report = one({ config });
    expect(find(report, "stale_path").map((finding) => [finding.path, finding.certainty])).toEqual([
      ["a.ts", "needs_review"], ["gone.md", "confirmed"],
    ]);
    expect(find(report, "path_unknown").map((finding) => finding.path)).toEqual(["../b.ts", "../package.json"]);
  });
});
