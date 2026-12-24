import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { collect, select, type ContextProvider } from "../packages/lyceum-ctx-tool/src/core.js";
import { type ContextConfig, get, inspect, type LoadedRules, resolve, search } from "../packages/lyceum-ctx-tool/src/index.js";

const example = fileURLToPath(new URL("../examples/native-context/", import.meta.url));
const cli = fileURLToPath(new URL("../packages/lyceum-ctx-tool/src/cli.ts", import.meta.url));
const tsx = fileURLToPath(new URL("../node_modules/tsx/dist/loader.mjs", import.meta.url));

describe("standalone context", () => {
  let scratch: string;
  let cwd: string;

  beforeEach(() => {
    scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lyceum-ctx-test-")));
    cwd = path.join(scratch, "project");
    fs.cpSync(path.join(example, "project"), cwd, { recursive: true });
    fs.copyFileSync(path.join(example, "AGENTS.md"), path.join(cwd, "AGENTS.md"));
  });

  afterEach(() => fs.rmSync(scratch, { recursive: true, force: true }));

  const query = "Harbor retry jitter seed";
  const command = (cwd: string, ...args: string[]) =>
    spawnSync(process.execPath, ["--import", tsx, cli, ...args], { cwd, encoding: "utf8" });

  it("runs brief → search → get and admits only relevant, current entries", () => {
    const brief = resolve({ cwd, query, explain: true });
    expect(brief.items.map((item) => item.origin?.kind)).toEqual(["rules", "environment", "memory"]);
    const match = search({ cwd, query }).matches[0]!;
    expect(match.file).toBe("retry-current.md");
    expect(brief.items[2]?.reference?.handle).toBe(match.handle);
    expect(search({ cwd, query }).matches).toHaveLength(1);
    expect(search({ cwd, query: "quartzmanifold" }).matches).toEqual([]);
    const ime = search({ cwd, query: "keyboard IME" }).matches[0];
    expect(ime).toMatchObject({ file: "ime-shortcuts.md", source: { scope: "global" } });
    expect(get({ cwd, handle: ime!.handle, scopes: ["global"] }).content).toContain("event.isComposing");
    const dates = search({ cwd, query: "timezone", scopes: ["global"] }).matches[0];
    expect(dates).toMatchObject({ file: "dates.md", source: { scope: "global" } });
    expect(get({ cwd, handle: dates!.handle }).content).toContain("UTC");
    expect(get({ cwd, handle: match.handle })).toMatchObject({
      found: true, classification: "data", content: expect.stringContaining("workspaceId"),
    });
    expect(get({ cwd, handle: match.handle, scopes: ["global"] })).toMatchObject({
      found: false, diagnostics: [{ code: "unauthorized_handle" }],
    });
    expect(search({ cwd, query, scopes: ["global"] }).matches).toEqual([]);
    const global = resolve({ cwd, scopes: ["global"], explain: true });
    expect(global.items).toEqual([]);
    expect(global.diagnostics).toMatchObject([{ code: "required_scope_excluded", source: "project-rules" }]);
    expect(global.excluded?.filter((excluded) => excluded.id === "project-rules")).toMatchObject([{ reason: "scope" }]);
    fs.unlinkSync(path.join(cwd, "memory/project/retry-current.md"));
    const previous = search({ cwd, query }).matches[0];
    expect(previous?.file).toBe("retry-obsolete.md");
    expect(get({ cwd, handle: previous!.handle }).content).toContain("requestId");
  });

  it("loads the standalone README's JSON configuration through the default config path", () => {
    const readme = fs.readFileSync(new URL("../packages/lyceum-ctx-tool/README.md", import.meta.url), "utf8");
    const json = /```json\r?\n([\s\S]+?)\r?\n```/.exec(readme)?.[1];
    expect(json).toBeDefined();
    fs.writeFileSync(path.join(cwd, ".ctx/config.json"), json!);
    expect(inspect({ cwd }).sources).toMatchObject([
      { id: "project", required: true, status: "available" },
      { id: "checks", kind: "environment", status: "available" },
      { id: "decisions", scope: "project", status: "available" },
    ]);
    expect(search({ cwd, query }).matches.map(({ file }) => file)).toEqual(["project/retry-current.md"]);
  });

  it("gives identical results through the CLI and SDK, with structured stderr and exit codes", () => {
    const run = (...args: string[]) => command(cwd, ...args);
    const output = run("brief", "--query", query, "--max-bytes", "0", "--explain");
    expect(output.status, output.stderr).toBe(0);
    const actual = JSON.parse(output.stdout);
    const sdk = resolve({ cwd, query, maxBytes: 0, explain: true });
    expect(actual.items).toEqual(sdk.items);
    expect(actual.budget).toEqual(sdk.budget);
    expect(actual.excluded).toEqual(sdk.excluded);
    expect(actual.items).toHaveLength(1);
    expect(actual.items[0].content).toBe(fs.readFileSync(path.join(cwd, "AGENTS.md"), "utf8"));
    expect(output.stderr).toContain("required_over_budget");
    expect(output.stderr).toContain("optional_excluded");
    expect(run("get", "invalid").status).toBe(4);
    expect(run("brief", "--max-bytes=-1").status).toBe(2);
    expect(run("search", "--format", "markdown", query).stdout).toContain("Memory (data)");
    fs.unlinkSync(path.join(cwd, "AGENTS.md"));
    const missing = run("brief");
    expect(missing.status).toBe(3);
    expect(missing.stderr).toContain("missing_or_changed");
    expect(JSON.parse(missing.stdout).items.some((item: { id: string }) => item.id === "verification")).toBe(true);
  });

  it("supports explicit CLI roots, source flags and inspect without a project config", () => {
    const options = [
      "--root", "repo=.", "--rules", "rules=repo:AGENTS.md", "--environment", "check=repo",
      "--root", "memory=memory/project", "--memory", "notes=memory:project",
    ];
    const examined = command(cwd, "inspect", ...options);
    expect(examined.status, examined.stderr).toBe(0);
    expect(JSON.parse(examined.stdout).sources).toMatchObject([
      { id: "rules", required: true, status: "available" },
      { id: "notes", scope: "project", status: "available" },
      { id: "check", kind: "environment", status: "available" },
    ]);
    const narrowed = command(cwd, "search", query, ...options, "--scope", "global");
    expect(narrowed.status, narrowed.stderr).toBe(0);
    expect(JSON.parse(narrowed.stdout).matches).toEqual([]);
    const invalid = command(cwd, "inspect", ...options, "--config", ".ctx/config.json");
    expect(invalid).toMatchObject({ status: 2, stdout: "", stderr: expect.stringContaining("Use --config or explicit source flags") });
  });

  it("reports verification facts and ignores symlinked dependencies and source commands", () => {
    const pnpmLock = path.join(cwd, "pnpm-lock.yaml");
    const modules = path.join(cwd, "node_modules");
    fs.writeFileSync(pnpmLock, "test lock");
    fs.mkdirSync(path.join(modules, ".pnpm"), { recursive: true });
    fs.writeFileSync(path.join(modules, ".pnpm/lock.yaml"), "test lock");
    const marker = path.join(cwd, "script-executed");
    fs.writeFileSync(path.join(cwd, "package.json"), JSON.stringify({ scripts: { test: `touch "${marker}"` } }));
    const config: ContextConfig = {
      version: 1, roots: { repo: "." },
      sources: [{ id: "facts", root: "repo", kind: "environment", required: true }],
    };
    expect(resolve({ cwd, config }).items[0]?.content).toMatch(/node_modules present \(lockfile match\)/);
    fs.renameSync(modules, path.join(scratch, "outside-modules"));
    fs.symlinkSync(path.join(scratch, "outside-modules"), modules);
    const safe = resolve({ cwd, config });
    expect(safe.items[0]?.content).toContain("local node_modules missing");
    expect(safe.diagnostics).toMatchObject([{ source: "facts", code: "unsafe_path" }]);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it("maintains distinct handles for same-scope files from different roots", () => {
    const one = path.join(cwd, "memory/project/evidence.md");
    const two = path.join(cwd, "memory/global/evidence.md");
    fs.writeFileSync(one, "quartzmanifold from the project");
    fs.writeFileSync(two, "quartzmanifold from the other root");
    const config: ContextConfig = {
      version: 1, roots: { first: "memory/project", second: "memory/global" },
      sources: [
        { id: "first", kind: "memory", root: "first", scope: "project" },
        { id: "second", kind: "memory", root: "second", scope: "project" },
      ],
    };
    const { matches } = search({ cwd, config, query: "quartzmanifold" });
    expect(new Set(matches.map((match) => match.handle)).size).toBe(2);
    for (const match of matches) {
      expect(get({ cwd, config, handle: match.handle })).toMatchObject({
        found: true, delivery: "on-demand",
        content: match.source.id === "first" ? "quartzmanifold from the project" : "quartzmanifold from the other root",
      });
    }
  });

  it("refuses path traversal, external default roots, symlinks and stale handles", () => {
    const match = search({ cwd, query }).matches[0]!;
    const forged = match.handle.replace(/[^:]+$/, Buffer.from("../AGENTS.md").toString("base64url"));
    expect(get({ cwd, handle: forged })).toMatchObject({ found: false, diagnostics: [{ code: "invalid_handle" }] });
    const target = path.join(cwd, "memory/project/retry-current.md");
    fs.unlinkSync(target);
    expect(get({ cwd, handle: match.handle })).toMatchObject({
      found: false, diagnostics: [{ code: "missing_or_changed" }],
    });
    const external = path.join(scratch, "secret.md");
    fs.writeFileSync(external, "OUTSIDE_SECRET");
    fs.symlinkSync(external, target);
    const escaped = get({ cwd, handle: match.handle });
    expect(escaped).toMatchObject({ found: false, diagnostics: [{ code: "unsafe_path" }] });
    expect(JSON.stringify(search({ cwd, query }))).not.toContain("OUTSIDE_SECRET");
    fs.unlinkSync(target);
    fs.symlinkSync(scratch, path.join(cwd, "memory/project/nested"));
    expect(search({ cwd, query }).diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({ code: "unsafe_path" })]));
    const configPath = path.join(cwd, ".ctx/config.json");
    const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
    config.roots.decisions = scratch;
    fs.writeFileSync(configPath, JSON.stringify(config));
    expect(() => inspect({ cwd })).toThrow("leaves the working directory");
    expect(inspect({ cwd, config: configPath }).config.roots.decisions).toBe(scratch);
    fs.unlinkSync(configPath);
    fs.symlinkSync(external, configPath);
    expect(() => inspect({ cwd })).toThrow("unsafe_path");
  });

  it("auto-discovers rules, memory and environment with no config", () => {
    const bare = path.join(scratch, "bare");
    fs.mkdirSync(path.join(bare, "memory"), { recursive: true });
    fs.writeFileSync(path.join(bare, "CLAUDE.md"), "# Rules\n- run tests\n");
    fs.writeFileSync(path.join(bare, "memory", "retry-note.md"), "Harbor retry jitter seed is fixed.\n");
    expect(resolve({ cwd: bare }).items.map((item) => item.origin?.kind)).toEqual(["rules"]);
    expect(search({ cwd: bare, query }).matches[0]?.file).toBe("retry-note.md");
    const nested = path.join(bare, "docs", "notes");
    fs.mkdirSync(nested, { recursive: true });
    for (const name of ["a.md", "b.md"]) fs.writeFileSync(path.join(nested, name), "---\nname: x\n---\nquartzmanifold detail\n");
    fs.mkdirSync(path.join(bare, "node_modules", "p"), { recursive: true });
    fs.writeFileSync(path.join(bare, "node_modules", "p", "MEMORY.md"), "x");
    expect(search({ cwd: bare, query: "quartzmanifold" }).matches.map((m) => m.file).sort()).toEqual(["a.md", "b.md"]);
    expect(resolve({ cwd: bare, config: false }).items).toEqual([]);
    expect(fs.readdirSync(bare).sort()).toEqual(["CLAUDE.md", "docs", "memory", "node_modules"]);
  });

  it("discovery honors limits, symlinks, copilot rules, stable ids and config opt-out", () => {
    const bare = path.join(scratch, "limits");
    const note = (dir: string, count = 2, eol = "\n") => {
      fs.mkdirSync(path.join(bare, dir), { recursive: true });
      for (let i = 0; i < count; i++) fs.writeFileSync(path.join(bare, dir, `n${i}.md`), `---${eol}name: x${eol}---${eol}body${eol}`);
    };
    fs.mkdirSync(path.join(bare, ".github"), { recursive: true });
    fs.writeFileSync(path.join(bare, ".github", "copilot-instructions.md"), "# copilot\n");
    note("zeta/notes", 2, "\r\n"); // CRLF frontmatter
    note("a/b/c/d"); // depth 4: beyond the limit
    note("docs/one", 1); // a single note is not memory
    const ids = () => inspect({ cwd: bare }).sources.map((s) => s.id);
    expect(ids()).toEqual(["copilot", "memory-zeta-notes", "checks"]);
    note("alpha/notes"); // sorts earlier; must not renumber existing ids
    expect(ids()).toEqual(["copilot", "memory-alpha-notes", "memory-zeta-notes", "checks"]);
    const outside = path.join(scratch, "outside");
    fs.mkdirSync(outside);
    for (let i = 0; i < 2; i++) fs.writeFileSync(path.join(outside, `n${i}.md`), "---\nname: x\n---\n");
    fs.symlinkSync(outside, path.join(bare, "linked"));
    expect(ids()).not.toContain("memory-linked");
    for (let i = 0; i < 12; i++) note(`m${String(i).padStart(2, "0")}`);
    const capped = inspect({ cwd: bare });
    expect(capped.sources.filter((s) => s.id.startsWith("memory-"))).toHaveLength(8);
    expect(capped.diagnostics.map((d) => d.code)).toContain("discovery_incomplete");
    expect(inspect({ cwd: bare, config: { version: 1, roots: {}, sources: [] } }).sources).toEqual([]);
    fs.mkdirSync(path.join(bare, ".ctx"));
    fs.writeFileSync(path.join(bare, ".ctx", "config.json"), JSON.stringify({ version: 1, roots: {}, sources: [] }));
    expect(ids()).toEqual([]);
  }, 90_000); // macOS CI spawns a helper per filesystem operation

  it("scans breadth-first so a huge or hidden directory cannot hide a shallow memory directory", () => {
    const root = path.join(scratch, "wide");
    fs.mkdirSync(path.join(root, "aaa"), { recursive: true });
    for (let i = 0; i < 700; i++) fs.writeFileSync(path.join(root, "aaa", `f${i}.txt`), "");
    fs.mkdirSync(path.join(root, ".cache", "memory"), { recursive: true });
    fs.writeFileSync(path.join(root, ".cache", "memory", "x.md"), "x");
    fs.mkdirSync(path.join(root, "Library", "memory"), { recursive: true });
    fs.writeFileSync(path.join(root, "Library", "memory", "x.md"), "x");
    fs.mkdirSync(path.join(root, "zzz", "memory"), { recursive: true });
    fs.writeFileSync(path.join(root, "zzz", "memory", "x.md"), "x");
    const result = inspect({ cwd: root });
    expect(result.sources.map((s) => s.id)).toEqual(["memory-zzz-memory", "checks"]);
    expect(result.diagnostics.map((d) => d.code)).toEqual(["discovery_incomplete"]);
    expect(result).not.toHaveProperty("discoveryDiagnostics");
  });

  it("tells the user to pick a project root when the scan finds nothing", () => {
    const root = path.join(scratch, "home");
    for (let d = 0; d < 6; d++) {
      fs.mkdirSync(path.join(root, `d${d}`), { recursive: true });
      for (let i = 0; i < 450; i++) fs.writeFileSync(path.join(root, `d${d}`, `f${i}.txt`), "");
    }
    const result = inspect({ cwd: root });
    expect(result.sources).toEqual([]);
    expect(result.diagnostics[0]?.message).toContain("--cwd");
  }, 90_000);

  it("checks duplicates, reads UTF-8 prefixes and leaves unconfigured directories untouched", () => {
    const empty = path.join(scratch, "empty");
    fs.mkdirSync(empty);
    expect(resolve({ cwd: empty }).items).toEqual([]);
    expect(fs.readdirSync(empty)).toEqual([]);
    const match = search({ cwd, query }).matches[0]!;
    fs.writeFileSync(path.join(cwd, "memory/project/retry-current.md"), "é🧪");
    expect(get({ cwd, handle: match.handle, maxBytes: 3 })).toMatchObject({
      content: "é", bytes: 2, truncated: true, diagnostics: [{ code: "file_truncated" }],
    });
    expect(get({ cwd, handle: match.handle, maxBytes: 6 })).toMatchObject({ content: "é🧪", truncated: false });
    const source = { id: "rules", root: "root", kind: "rules", file: "AGENTS.md" } as const;
    expect(() => inspect({ cwd, config: { version: 1, roots: { root: "." }, sources: [source, source] } }))
      .toThrow("Duplicate source id");
  });

  it("validates config versions, regular files and source-relative paths", () => {
    const configPath = path.join(cwd, ".ctx/config.json");
    fs.writeFileSync(configPath, "{");
    expect(() => inspect({ cwd })).toThrow("valid UTF-8 JSON");
    fs.writeFileSync(configPath, JSON.stringify({ version: 2, roots: {}, sources: [] }));
    expect(() => inspect({ cwd })).toThrow("version");
    const config: ContextConfig = {
      version: 1, roots: { repo: "." },
      sources: [{ id: "rules", kind: "rules", root: "repo", file: "../AGENTS.md", required: true }],
    };
    expect(() => inspect({ cwd, config })).toThrow("relative path inside the root");
    config.sources = [{ id: "rules", kind: "rules", root: "repo", file: "memory", required: true }];
    expect(resolve({ cwd, config }).diagnostics).toMatchObject([{ code: "not_regular", severity: "error" }]);
    expect(() => inspect({ cwd, config, scopes: ["unknown" as "project"] })).toThrow("Unknown context scope");
  });

  it("composes standalone providers and selectors while preserving required items", () => {
    const provider: ContextProvider = { id: "custom", collect: () => ({
      items: [
        { id: "required", source: "project", content: "必須", required: true, priority: 0 },
        { id: "optional", source: "project", content: "extra", required: false, priority: 100 },
      ],
    }) };
    const { items } = collect([provider]);
    expect(select(items, 0)).toMatchObject({ requiredBytes: 6, optionalBytes: 0 });
    const selector = () => select([], 0);
    const actual = resolve({ config: false, providers: [provider], selector, maxBytes: 0, explain: true });
    expect(actual.items).toMatchObject([{ id: "required", provider: "custom", bytes: 6 }]);
    expect(() => resolve({
      config: false, providers: [provider], maxBytes: 0, selector: (items) => select(items, 100),
    })).toThrow("Custom selector exceeded");
    expect(() => resolve({ config: false, providers: [provider, provider] })).toThrow("Conflicting context item id");
    expect(actual.excluded).toMatchObject([{ id: "optional", reason: "selector" }]);
  });

  describe("search --compact (#389)", () => {
    const compactOf = (full: ReturnType<typeof search>) => ({
      matches: full.matches.map(({ file, score, handle }) => ({ file, score, handle })), diagnostics: full.diagnostics,
    });

    it("prints only path, score and handle, and tells same-named files from two sources apart", () => {
      fs.writeFileSync(path.join(cwd, "memory/project/evidence.md"), "quartzmanifold from the project");
      fs.writeFileSync(path.join(cwd, "memory/global/evidence.md"), "quartzmanifold from the other root");
      const full = command(cwd, "search", "quartzmanifold");
      const compact = command(cwd, "search", "--compact", "quartzmanifold");
      expect(compact.status, compact.stderr).toBe(0);
      const result = JSON.parse(compact.stdout);
      expect(result).toEqual(compactOf(JSON.parse(full.stdout)));
      expect(result.matches.map((m: { file: string }) => m.file)).toEqual(["evidence.md", "evidence.md"]);
      expect(compact.stdout).not.toContain("from the");
      const read = result.matches.map((m: { handle: string }) => JSON.parse(command(cwd, "get", m.handle).stdout).content);
      expect(read.sort()).toEqual(["quartzmanifold from the other root", "quartzmanifold from the project"]);
      // Without the flag the result keeps every field, pretty-printed.
      expect(full.stdout).toBe(`${JSON.stringify(JSON.parse(full.stdout), null, 2)}\n`);
      expect(Object.keys(JSON.parse(full.stdout))).toEqual(["matches", "diagnostics", "candidates", "durationMs"]);
      expect(Object.keys(JSON.parse(full.stdout).matches[0])).toEqual([
        "source", "file", "handle", "score", "reasons", "excerpt", "excerptTruncated", "bytes", "classification",
      ]);
    });

    it("reports zero hits as an empty, successful result", () => {
      const none = command(cwd, "search", "zebrafinch", "--compact");
      expect(none).toMatchObject({ status: 0, stderr: "", stdout: '{"matches":[],"diagnostics":[]}\n' });
    });

    it("keeps scope limits, and get still checks authorization when it runs", () => {
      expect(JSON.parse(command(cwd, "search", "--compact", query, "--scope", "global").stdout).matches).toEqual([]);
      const { handle } = JSON.parse(command(cwd, "search", "--compact", query).stdout).matches[0];
      const denied = command(cwd, "get", handle, "--scope", "global");
      expect(denied.status).toBe(4);
      expect(JSON.parse(denied.stdout)).toMatchObject({ found: false, diagnostics: [{ code: "unauthorized_handle" }] });
    });

    it("keeps diagnostics and exit codes for unreadable sources and invalid options", () => {
      fs.rmSync(path.join(cwd, "memory/global"), { recursive: true });
      const full = command(cwd, "search", query);
      const compact = command(cwd, "search", "--compact", query);
      expect(compact.status).toBe(full.status);
      expect(compact.stderr).toBe(full.stderr);
      expect(compact.stderr).not.toBe("");
      expect(JSON.parse(compact.stdout)).toEqual(compactOf(JSON.parse(full.stdout)));
      expect(command(cwd, "search", "--compact", "--format", "markdown", query)).toMatchObject({
        status: 2, stdout: "", stderr: expect.stringContaining("--compact"),
      });
    });
  });

  describe("brief --loaded (#389)", () => {
    const sha256 = (file: string) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
    const rules = () => path.join(cwd, "AGENTS.md");
    const stable = (result: ReturnType<typeof resolve>) => ({ ...result, durationMs: 0 });

    it("omits a rules body only when the file and its content hash both match", () => {
      const before = resolve({ cwd, query });
      const hash = sha256(rules());
      const after = resolve({ cwd, query, loaded: [{ file: "AGENTS.md", sha256: hash }] });
      expect(after.items).toEqual(before.items.slice(1));
      expect(after.omitted).toEqual([{
        id: "project-rules", origin: before.items[0]!.origin,
        bytes: before.items[0]!.bytes, sha256: hash, reason: "already_loaded",
      }]);
      expect(after.budget.requiredBytes).toBe(0);
      expect(after.diagnostics).toEqual(before.diagnostics);
      expect(before).not.toHaveProperty("omitted");
    });

    it.each([
      ["no hash", () => [{ file: "AGENTS.md", sha256: "" }], "loaded_mismatch"],
      ["another version's hash", () => [{ file: "AGENTS.md", sha256: "0".repeat(64) }], "loaded_mismatch"],
      ["two contradicting hashes", () => [{ file: "AGENTS.md", sha256: sha256(rules()) }, { file: "AGENTS.md", sha256: "0".repeat(64) }], "loaded_mismatch"],
      ["the right hash for another file", () => [{ file: "docs/AGENTS.md", sha256: sha256(rules()) }], "loaded_unmatched"],
    ])("delivers the full rules for %s", (_name, loaded, code) => {
      const before = resolve({ cwd });
      const after = resolve({ cwd, loaded: loaded() });
      expect(after.items).toEqual(before.items);
      expect(after.omitted).toEqual([]);
      expect(after.diagnostics.filter((d) => !before.diagnostics.some((b) => b.code === d.code)))
        .toMatchObject([{ code, severity: "warning" }]);
    });

    // Plain JavaScript callers get no help from the types.
    it.each<[string, () => unknown, number]>([
      ["a record without sha256", () => [{ file: "AGENTS.md" }], 1],
      ["a record without file", () => [{ sha256: sha256(rules()) }], 1],
      ["fields of the wrong type", () => [{ file: 1, sha256: sha256(rules()) }, { file: "AGENTS.md", sha256: null }], 2],
      ["entries that are not records", () => [null, undefined, "AGENTS.md"], 3],
      ["a value that is not a list", () => ({ file: "AGENTS.md", sha256: sha256(rules()) }), 1],
    ])("warns and delivers the full rules for %s", (_name, loaded, warnings) => {
      const before = resolve({ cwd });
      const after = resolve({ cwd, loaded: loaded() as LoadedRules[] });
      expect(after.items).toEqual(before.items);
      expect(after.omitted).toEqual([]);
      expect(after.diagnostics.slice(before.diagnostics.length).map(({ code, severity }) => ({ code, severity })))
        .toEqual(Array.from({ length: warnings }, () => ({ code: "loaded_invalid", severity: "warning" })));
    });

    it("skips an invalid record without dropping a valid one", () => {
      const loaded = [{ file: "AGENTS.md" }, { file: "AGENTS.md", sha256: sha256(rules()) }] as LoadedRules[];
      const result = resolve({ cwd, loaded });
      expect(result.omitted).toMatchObject([{ id: "project-rules", reason: "already_loaded" }]);
      expect(result.diagnostics.map((d) => d.code)).toContain("loaded_invalid");
    });

    it("delivers the full rules again once the file changes", () => {
      const loaded = [{ file: rules(), sha256: sha256(rules()) }];
      expect(resolve({ cwd, loaded }).omitted).toHaveLength(1);
      fs.appendFileSync(rules(), "\nNew rule.\n");
      const after = resolve({ cwd, loaded });
      expect(after.omitted).toEqual([]);
      expect(after.items[0]!.content).toContain("New rule.");
    });

    it("keeps the original errors when the rules cannot be read completely", () => {
      const loaded = [{ file: "AGENTS.md", sha256: sha256(rules()) }];
      fs.unlinkSync(rules());
      expect(stable(resolve({ cwd, loaded }))).toEqual({ ...stable(resolve({ cwd })), omitted: [] });
      // A confirmed prefix is not the whole file.
      fs.writeFileSync(rules(), "x".repeat(1024 * 1024 + 1));
      const prefix = createHash("sha256").update("x".repeat(1024 * 1024)).digest("hex");
      expect(stable(resolve({ cwd, loaded: [{ file: "AGENTS.md", sha256: prefix }] }))).toEqual({ ...stable(resolve({ cwd })), omitted: [] });
    });

    it("still rejects a provider item that reuses an omitted rule's id", () => {
      const provider: ContextProvider = { id: "custom", collect: () => ({
        items: [{ id: "project-rules", source: "project", content: "x", required: true, priority: 0 }],
      }) };
      expect(() => resolve({ cwd, providers: [provider], loaded: [{ file: "AGENTS.md", sha256: sha256(rules()) }] }))
        .toThrow("Conflicting context item id");
    });

    it("works through the CLI in JSON and Markdown, and never for run", () => {
      const flag = ["--loaded", `AGENTS.md=${sha256(rules())}`];
      const json = command(cwd, "brief", ...flag);
      expect(json.status, json.stderr).toBe(0);
      const sdk = resolve({ cwd, loaded: [{ file: "AGENTS.md", sha256: sha256(rules()) }] });
      expect(JSON.parse(json.stdout)).toMatchObject(JSON.parse(JSON.stringify({ items: sdk.items, omitted: sdk.omitted })));
      const body = fs.readFileSync(rules(), "utf8").trim().split("\n").at(-1)!;
      const md = command(cwd, "brief", "--format", "markdown", ...flag).stdout;
      expect(md).toContain("### Already loaded — project-rules");
      expect(md).toContain(sha256(rules()));
      expect(md).not.toContain(body);
      const unproven = command(cwd, "brief", "--loaded", "AGENTS.md");
      expect(unproven.status).toBe(0);
      expect(unproven.stderr).toContain("loaded_mismatch");
      expect(JSON.parse(unproven.stdout).items[0].content).toContain(body);
      expect(command(cwd, "run", "x", ...flag).status).toBe(2);
    });
  });
});
