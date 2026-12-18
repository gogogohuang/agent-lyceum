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
      { sources: [{ ...request.sources[0], extra: true }] },
      { sources: [new Proxy(request.sources[0]!, {})] },
    ]) {
      expect(() => contextCandidates({ ...request, query: "", scopes: [], ...change } as RequestS0)).toThrow(TypeError);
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
    if (!fs.existsSync(alias) || fs.statSync(dir).ino !== fs.statSync(alias).ino) return;
    expect(() => contextCandidates({ ...request, sources: [request.sources[0]!, { id: "alias", root: "alias", scope: "global", dir: alias }] })).toThrow(TypeError);
  });
});
