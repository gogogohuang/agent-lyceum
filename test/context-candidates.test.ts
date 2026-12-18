import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { contextCandidates, type RequestS0, retrieveMemoryFromRoots, MEMORY_RETRIEVAL_DEFAULTS } from "../packages/lyceum-ctx-tool/src/core.js";
import { contextCandidates as rootExport, type ContextConfig, get, search } from "../packages/lyceum-ctx-tool/src/index.js";

describe("authorized context candidates", () => {
  let scratch: string;
  let request: RequestS0;
  beforeEach(() => {
    scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "context-candidates-")));
    const sources = ["a", "b"].map((id) => {
      const dir = path.join(scratch, id);
      fs.mkdirSync(dir);
      const file = path.join(dir, "widget.md");
      fs.writeFileSync(file, `---\ntitle: widget\n---\nwidget 中文 ${id}\n`);
      fs.utimesSync(file, 1000, id === "a" ? 2000 : 1000);
      return { id, root: id, dir, scope: "project" as const };
    });
    request = { sources, query: "widget", delivery: "reference" };
  });
  afterEach(() => fs.rmSync(scratch, { recursive: true, force: true }));

  it("projects ordered real ranker results through both exports", () => {
    expect(rootExport).toBe(contextCandidates);
    const batch = contextCandidates({ ...request, delivery: "excerpt" });
    const ranked = retrieveMemoryFromRoots(request.query, request.sources, MEMORY_RETRIEVAL_DEFAULTS);
    expect(batch.items.map((item) => item.origin.id)).toEqual(["a", "b"]);
    expect(batch.items.map((item) => [item.origin.file, item.score, item.reasons])).toEqual(ranked.entries.map((entry) => [entry.rel, entry.score, entry.reasons]));
    expect(batch.skips).toEqual(ranked.skips);
    expect(batch.candidates).toBe(ranked.candidates);
    expect(batch.scanTruncated).toBe(ranked.scanTruncated);
    for (const item of batch.items) expect(item.bytes).toBe(Buffer.byteLength(item.content));
    expect(JSON.stringify(batch)).not.toContain(scratch);
  });

  it("binds tokens to a private authority and fresh eligible result", () => {
    const batch = contextCandidates(request);
    const token = batch.items[0]!.content;
    expect(batch.resolveReference(token, { sources: request.sources })).toMatchObject({ found: true, item: { origin: { id: "a" }, delivery: "excerpt" } });
    batch.items[0]!.origin.id = "b";
    expect(batch.resolveReference(token, { sources: request.sources })).toMatchObject({ found: true, item: { origin: { id: "a" } } });
    expect(contextCandidates(request).resolveReference(token, { sources: request.sources })).toEqual({ found: false, code: "invalid_reference" });
    expect(batch.resolveReference(token, { sources: [...request.sources].reverse() })).toEqual({ found: false, code: "unauthorized" });
    fs.writeFileSync(path.join(request.sources[0]!.dir, "widget.md"), "---\nstatus: superseded\n---\nwidget\n");
    expect(batch.resolveReference(token, { sources: request.sources })).toEqual({ found: false, code: "no_match" });
  });

  it("validates excluded grants and rejects replacement roots", () => {
    expect(contextCandidates({ ...request, scopes: [] }).excluded).toEqual([{ id: "a", reason: "scope" }, { id: "b", reason: "scope" }]);
    expect(() => contextCandidates({ ...request, scopes: [], sources: [...request.sources, { id: "c", root: "c", scope: "global", dir: path.join(request.sources[0]!.dir, "child") }] })).toThrow(TypeError);
    const batch = contextCandidates(request);
    const dir = request.sources[0]!.dir;
    fs.renameSync(dir, `${dir}-old`);
    fs.mkdirSync(dir);
    expect(batch.resolveReference(batch.items[0]!.content, { sources: request.sources })).toEqual({ found: false, code: "unavailable" });
  });

  it("preserves provenance across basename collisions and custom ranking", () => {
    const dir = request.sources[0]!.dir;
    fs.mkdirSync(path.join(dir, "nested"));
    fs.writeFileSync(path.join(dir, "nested/widget.md"), "---\ntitle: other\n---\nwidget 中文\n");
    fs.writeFileSync(path.join(dir, "content.md"), "---\ntitle: other\n---\nwidget 中文\n");
    for (const weights of [{ title: 100, tag: 0, path: 0, content: 1 }, { title: 0, tag: 0, path: 0, content: 100 }]) {
      const settings = { topK: 5, weights };
      const batch = contextCandidates({ ...request, settings, delivery: "excerpt" });
      const expected = retrieveMemoryFromRoots(request.query, request.sources, settings);
      expect(batch.items.map((item) => [item.origin.file, item.score, item.reasons])).toEqual(expected.entries.map((entry) => [entry.rel, entry.score, entry.reasons]));
      expect(new Set(batch.items.map((item) => item.id)).size).toBe(4);
    }
  });

  it("rejects malformed input before scope and keyword filtering", () => {
    for (const change of [
      { query: 1 }, { delivery: "raw" }, { scopes: ["project", "project"] },
      { scopes: "project" }, { settings: { topK: 0, weights: MEMORY_RETRIEVAL_DEFAULTS.weights } },
      { settings: { topK: 5, weights: { title: 0, tag: 0, path: 0, content: 0 } } },
      { sources: [{ ...request.sources[0], dir: `${scratch}/../denied` }] },
      { sources: [{ ...request.sources[0], dir: `${scratch}/./a` }] },
      { sources: [{ ...request.sources[0], dir: `${scratch}//a` }] },
      { sources: [{ ...request.sources[0], dir: `${scratch}/a/` }] },
      { sources: [{ ...request.sources[0], dir: "relative/DENIED_SENTINEL" }] },
      { sources: [{ ...request.sources[0], dir: `${scratch}/DENIED_SENTINEL\0` }] },
      { sources: [{ ...request.sources[0], extra: true }] },
      { sources: [new Proxy(request.sources[0]!, {})] },
    ]) {
      expect(() => contextCandidates({ ...request, query: "", scopes: [], ...change } as RequestS0)).toThrow(/^invalid_(query|delivery|scopes|settings(?:\.topK|\.weights)?|sources\[0\])$/);
    }
    expect(contextCandidates({ ...request, query: "" }).excluded).toEqual([{ id: "a", reason: "no_query" }, { id: "b", reason: "no_query" }]);
    expect(() => contextCandidates({ ...request, query: "", sources: [{ ...request.sources[0]!, dir: path.join(scratch, "missing") }] })).toThrow("root_unavailable[0]");
  });

  it("revokes changed authority and does not follow a substituted leaf", () => {
    const batch = contextCandidates(request);
    const token = batch.items[0]!.content;
    const current = { sources: request.sources };
    expect(batch.resolveReference(`${token}x`, current)).toEqual({ found: false, code: "invalid_reference" });
    expect(batch.resolveReference(token, { sources: request.sources.slice(0, 1) })).toEqual({ found: false, code: "unauthorized" });
    expect(batch.resolveReference(token, { ...current, scopes: [] })).toEqual({ found: false, code: "unauthorized" });
    const file = path.join(request.sources[0]!.dir, "widget.md");
    const denied = path.join(scratch, "denied.md");
    fs.writeFileSync(denied, "widget DENIED_SENTINEL");
    fs.unlinkSync(file);
    fs.symlinkSync(denied, file);
    const lookup = batch.resolveReference(token, current);
    expect(lookup).toEqual({ found: false, code: "no_match" });
    expect(JSON.stringify(lookup)).not.toContain("DENIED_SENTINEL");
    expect(JSON.stringify(lookup)).not.toContain(scratch);
  });

  it("rechecks TopK and refuses truncated rescans", () => {
    const batch = contextCandidates({ ...request, settings: { ...MEMORY_RETRIEVAL_DEFAULTS, topK: 1 } });
    const token = batch.items[0]!.content;
    const dir = request.sources[0]!.dir;
    fs.writeFileSync(path.join(dir, "widget-new.md"), "---\ntitle: widget\ntags: [widget]\n---\nwidget\n");
    expect(batch.resolveReference(token, { sources: request.sources })).toEqual({ found: false, code: "no_match" });
    let nested = dir;
    for (let i = 0; i < 18; i++) {
      nested = path.join(nested, "nested");
      fs.mkdirSync(nested);
    }
    expect(batch.resolveReference(token, { sources: request.sources })).toEqual({ found: false, code: "unavailable" });
  });

  it("keeps ambiguous supersedes aliases and removes a unique active target", () => {
    const dir = request.sources[0]!.dir;
    fs.writeFileSync(path.join(dir, "unique.md"), "---\ntitle: widget\n---\nwidget\n");
    const batch = contextCandidates(request);
    const unique = batch.items.find((item) => item.origin.file === "unique.md")!;
    fs.writeFileSync(path.join(dir, "replacement.md"), "---\ntitle: widget\nsupersedes: [unique, widget]\n---\nwidget\n");
    const fresh = contextCandidates(request);
    expect(fresh.items.filter((item) => item.origin.file === "widget.md")).toHaveLength(2);
    expect(batch.resolveReference(unique.content, { sources: request.sources })).toEqual({ found: false, code: "no_match" });
    const token = fresh.items.find((item) => item.origin.id === "b")!.content;
    fs.writeFileSync(path.join(request.sources[1]!.dir, "widget.md"), "---\ninvalidated: true\n---\nwidget\n");
    expect(fresh.resolveReference(token, { sources: request.sources })).toEqual({ found: false, code: "no_match" });
  });

  it("does not authorize a root symlink even if its target is admitted", () => {
    const batch = contextCandidates(request);
    const dir = request.sources[0]!.dir;
    fs.renameSync(dir, `${dir}-old`);
    fs.symlinkSync(request.sources[1]!.dir, dir);
    expect(batch.resolveReference(batch.items[0]!.content, { sources: request.sources })).toEqual({ found: false, code: "unavailable" });
    expect(() => contextCandidates(request)).toThrow("root_unavailable[0]");
  });

  it("keeps legacy raw get behavior while fresh references reject stale content", () => {
    const grant = request.sources[0]!;
    const config: ContextConfig = { version: 1, roots: { a: grant.dir }, sources: [{ id: "a", root: "a", kind: "memory" }] };
    const handle = search({ config, query: request.query }).matches[0]!.handle;
    const batch = contextCandidates(request);
    fs.writeFileSync(path.join(grant.dir, "widget.md"), "---\nstatus: superseded\n---\nwidget stale\n");
    expect(get({ config, handle })).toMatchObject({ found: true, content: expect.stringContaining("widget stale") });
    expect(get({ config: { ...config, roots: { a: request.sources[1]!.dir } }, handle })).toMatchObject({ found: false, diagnostics: [{ code: "unauthorized_handle" }] });
    expect(batch.resolveReference(batch.items[0]!.content, { sources: request.sources })).toEqual({ found: false, code: "no_match" });
  });

  it("rejects Darwin case aliases even when the filesystem resolves them", () => {
    if (process.platform !== "darwin") return;
    const dir = request.sources[0]!.dir;
    const alias = path.join(scratch, "A");
    const aliasesResolve = fs.existsSync(alias) && fs.statSync(dir).ino === fs.statSync(alias).ino;
    console.info(`Darwin scratch volume case aliases resolve: ${aliasesResolve}`);
    fs.mkdirSync(path.join(dir, "child"));
    expect(() => contextCandidates({ ...request, sources: [request.sources[0]!, { id: "alias", root: "alias", scope: "global", dir: path.join(alias, "child") }] })).toThrow("invalid_sources[1]");
    expect(() => contextCandidates({ ...request, sources: [request.sources[0]!, { id: "alias", root: "alias", scope: "global", dir: alias }] })).toThrow(TypeError);
  });

  it("ranks across a shared TopK with independently labelled skips and exclusions", () => {
    const [a, b] = request.sources;
    fs.writeFileSync(path.join(a!.dir, "widget.md"), "---\ntitle: widget\n---\nother\n");
    fs.writeFileSync(path.join(b!.dir, "widget.md"), "---\ntitle: other\n---\nwidget\n");
    fs.writeFileSync(path.join(a!.dir, "bad.md"), "---\ntitle: [\n---\nwidget\n");
    fs.symlinkSync(path.join(b!.dir, "widget.md"), path.join(a!.dir, "link.md"));
    const sources = [...request.sources, ...["empty", "excluded"].map((id) => {
      const dir = path.join(scratch, id);
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, "other.md"), id === "empty" ? "irrelevant" : "widget DENIED_SENTINEL");
      return { id, root: id, dir, scope: id === "empty" ? "project" as const : "global" as const };
    })];
    // Remove the shared path match so only title/content determine order.
    for (const grant of [a!, b!]) fs.renameSync(path.join(grant.dir, "widget.md"), path.join(grant.dir, "note.md"));
    for (const [weights, expected] of [[MEMORY_RETRIEVAL_DEFAULTS.weights, ["a", "b"]], [{ title: 1, tag: 0, path: 0, content: 100 }, ["b", "a"]]] as const) {
      for (const topK of [1, 2]) {
        const batch = contextCandidates({ ...request, sources, scopes: ["project"], settings: { topK, weights }, delivery: "excerpt" });
        expect(batch.items.map((item) => item.origin.id)).toEqual(expected.slice(0, topK));
        expect(batch.skips).toEqual({ unsafe_path: 1, invalid_frontmatter: 1 });
        expect(batch.candidates).toBe(3);
        expect(batch.excluded).toEqual([...(topK === 1 ? [{ id: expected[1], reason: "not_returned" }] : []), { id: "empty", reason: "not_returned" }, { id: "excluded", reason: "scope" }]);
        expect(JSON.stringify(batch)).not.toMatch(/DENIED_SENTINEL/);
        expect(JSON.stringify(batch)).not.toContain(scratch);
      }
    }
  });

  it("freezes mutable inputs and rejects each changed grant field", () => {
    const sources = request.sources.map((grant) => ({ ...grant }));
    const original = sources.map((grant) => ({ ...grant }));
    const scopes: NonNullable<RequestS0["scopes"]>[number][] = ["project"];
    const weights = { ...MEMORY_RETRIEVAL_DEFAULTS.weights };
    const settings = { topK: 2, weights };
    const batch = contextCandidates({ ...request, sources, scopes, settings });
    const token = batch.items[0]!.content;
    sources[0]!.dir = sources[1]!.dir;
    scopes.push("global");
    weights.title = 0;
    weights.path = 0;
    weights.content = 0;
    settings.topK = 1;
    expect(batch.resolveReference(token, { sources: original, scopes: ["project"] })).toMatchObject({ found: true, item: { score: batch.items[0]!.score } });
    const replacement = path.join(scratch, "replacement");
    fs.mkdirSync(replacement);
    fs.writeFileSync(path.join(replacement, "widget.md"), "widget DENIED_SENTINEL");
    for (const changed of [sources, [{ ...original[0]!, dir: replacement }, original[1]!], original.slice(0, 1), [...original].reverse(), [{ ...original[0]!, priority: 1 }, original[1]!], [{ ...original[0]!, scope: "global" as const }, original[1]!]]) {
      const denied = batch.resolveReference(token, { sources: changed, scopes: ["project"] });
      expect(denied).toEqual({ found: false, code: "unauthorized" });
      expect(JSON.stringify(denied)).not.toContain(scratch);
      expect(JSON.stringify(denied)).not.toContain("DENIED_SENTINEL");
    }
    expect(batch.resolveReference(token, { sources: original, scopes })).toEqual({ found: false, code: "unauthorized" });
    for (const invalid of ["", "../widget.md", path.join(scratch, "widget.md"), batch.items[0]!.id, token.toUpperCase() + "!"]) {
      expect(batch.resolveReference(invalid, { sources: original, scopes: ["project"] })).toEqual({ found: false, code: "invalid_reference" });
    }
  });

  it("shares the real scan cap between admitted roots", () => {
    const [a] = request.sources;
    // Exactly 1000 candidates in the first root; a second root must not get a fresh cap.
    for (let i = 0; i < 999; i++) fs.writeFileSync(path.join(a!.dir, `irrelevant-${i}.md`), "unrelated");
    const batch = contextCandidates(request);
    expect(batch.scanTruncated).toBe(true);
    expect(batch.candidates).toBe(1000);
    expect(batch.items.map((item) => item.origin.id)).toEqual(["a"]);
    expect(batch.excluded).toEqual([{ id: "b", reason: "not_returned" }]);
    expect(batch.skips).toEqual({});
  });

  it("does not issue references for unsafe relative filenames", () => {
    const dir = request.sources[0]!.dir;
    for (const file of ["bad:note.md", "bad\\note.md", "bad\nname.md", ".hidden.md"]) {
      fs.writeFileSync(path.join(dir, file), "widget DENIED_SENTINEL");
    }
    const batch = contextCandidates({ ...request, delivery: "excerpt", settings: { ...MEMORY_RETRIEVAL_DEFAULTS, topK: 50 } });
    expect(batch.items.map((item) => item.origin.file)).toEqual(["widget.md", "widget.md"]);
    expect(JSON.stringify(batch)).not.toContain("DENIED_SENTINEL");
    expect(JSON.stringify(batch)).not.toContain(scratch);
  });

  it.each(["root", "ancestor", "leaf"] as const)("denies %s symlink substitutions into admitted and external roots", (kind) => {
    const [a, b] = request.sources;
    const external = path.join(scratch, "outside");
    fs.mkdirSync(external);
    for (const dir of [b!.dir, external]) {
      fs.writeFileSync(path.join(dir, "widget.md"), "widget DENIED_SENTINEL");
      fs.mkdirSync(path.join(dir, "nested"));
      fs.writeFileSync(path.join(dir, "nested/widget.md"), "widget DENIED_SENTINEL");
    }
    const nested = path.join(a!.dir, "nested");
    fs.mkdirSync(nested);
    fs.renameSync(path.join(a!.dir, "widget.md"), path.join(nested, "widget.md"));
    const sources = [{ ...a!, dir: nested }, b!];
    const batch = contextCandidates({ ...request, sources });
    const token = batch.items.find((item) => item.origin.id === "a")!.content;
    const victim = kind === "root" ? nested : kind === "ancestor" ? a!.dir : path.join(nested, "widget.md");
    fs.renameSync(victim, `${victim}-old`);
    for (const dir of [b!.dir, external]) {
      fs.symlinkSync(kind === "leaf" ? path.join(dir, "widget.md") : dir, victim);
      const denied = batch.resolveReference(token, { sources });
      expect(denied).toEqual({ found: false, code: kind === "leaf" ? "no_match" : "unavailable" });
      expect(JSON.stringify(denied)).not.toContain(scratch);
      expect(JSON.stringify(denied)).not.toContain("DENIED_SENTINEL");
      fs.unlinkSync(victim);
    }
  });

  it("refuses a rescan with a real unreadable candidate", () => {
    const batch = contextCandidates(request);
    const blocked = path.join(request.sources[0]!.dir, "blocked.md");
    fs.writeFileSync(blocked, "widget DENIED_SENTINEL", { mode: 0 });
    try {
      const fresh = contextCandidates(request);
      expect(fresh.skips).toEqual({ io: 1 });
      expect(JSON.stringify(fresh)).not.toContain(scratch);
      expect(JSON.stringify(fresh)).not.toContain("DENIED_SENTINEL");
      expect(batch.resolveReference(batch.items[0]!.content, { sources: request.sources })).toEqual({ found: false, code: "unavailable" });
    } finally {
      fs.chmodSync(blocked, 0o600);
    }
  });
});
