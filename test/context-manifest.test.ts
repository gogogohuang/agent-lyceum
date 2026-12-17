import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildManifest, sealManifest, sha256Of, writeManifest } from "../src/context-manifest.js";

const item = (source: string, text: string) => ({ id: `memret:${source}`, kind: "memory" as const, source, sha256: sha256Of(text), reason: "retrieval", text });

describe("context manifest", () => {
  it("hashes the context independent of item order", () => {
    const a = buildManifest({ round: 1, items: [item("a.md", "x"), item("b.md", "y")], candidates: [] });
    const b = buildManifest({ round: 1, items: [item("b.md", "y"), item("a.md", "x")], candidates: [] });
    expect(a.context_sha256).toBe(b.context_sha256);
  });
  it("changes the hash when content changes", () => {
    const a = buildManifest({ round: 1, items: [item("a.md", "x")], candidates: [] });
    const b = buildManifest({ round: 1, items: [item("a.md", "z")], candidates: [] });
    expect(a.context_sha256).not.toBe(b.context_sha256);
  });
  it("records the override and an empty selection as null", () => {
    const m = buildManifest({ round: 1, items: [], candidates: [], override: "none" });
    expect(m).toMatchObject({ persona_selected: null, persona_override: "none", schema_version: 2, missing_skills: [] });
  });
  it("writes context-manifest.json", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cm-"));
    const file = writeManifest(dir, buildManifest({ round: 1, items: [], candidates: [] }));
    expect(JSON.parse(fs.readFileSync(file, "utf8")).stage).toBe("assemble");
  });
  it("keeps the content each item showed in a content-addressed snapshot, not in the manifest json", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cm-"));
    const file = writeManifest(dir, buildManifest({ round: 1, items: [item("a.md", "hello memory")], candidates: [] }));
    const raw = fs.readFileSync(file, "utf8");
    expect(raw).not.toContain("hello memory");
    expect(fs.readFileSync(path.join(dir, "content", `${sha256Of("hello memory")}.txt`), "utf8")).toBe("hello memory");
    expect(JSON.parse(raw).items[0]).toMatchObject({ id: "memret:a.md", shown: true, bytes: 12 });
  });
  it("seals the manifest with what the selector dropped, and hashes only what was shown", () => {
    const m = buildManifest({ round: 1, items: [item("a.md", "x"), item("b.md", "y")], candidates: [] });
    const sealed = sealManifest(m, new Set(["memret:b.md"]));
    expect(sealed.items.map((i) => [i.source, i.shown])).toEqual([["a.md", true], ["b.md", false]]);
    // Deterministic, and it does not hash the dropped item's content: changing b.md changes nothing.
    const again = sealManifest(buildManifest({ round: 1, items: [item("a.md", "x"), item("b.md", "CHANGED")], candidates: [] }), new Set(["memret:b.md"]));
    expect(again.context_sha256).toBe(sealed.context_sha256);
    expect(sealed.context_sha256).not.toBe(m.context_sha256);
    expect(m.items[1]!.shown).toBe(true);
  });
  it("records every id the selector dropped, manifest item or not, and the hash covers them", () => {
    const m = buildManifest({ round: 1, items: [item("a.md", "x")], candidates: [] });
    const sealed = sealManifest(m, new Set(["environment:repository"]));
    expect(sealed.dropped).toEqual(["environment:repository"]);
    expect(sealed.items[0]!.shown).toBe(true);
    expect(sealed.context_sha256).not.toBe(sealManifest(m, new Set()).context_sha256);
  });
  it("an item the runtime loads itself is neither shown nor dropped: shown is null and it stays in the hash", () => {
    const rt = { ...item("AGENTS.md", "rules"), kind: "instructions" as const, id: "instructions:AGENTS.md", viaRuntime: true };
    const m = buildManifest({ round: 1, items: [rt], candidates: [] });
    expect(m.items[0]).toMatchObject({ shown: null });
    expect(sealManifest(m, new Set(["instructions:AGENTS.md"])).items[0]!.shown).toBeNull();
    expect(m.context_sha256).not.toBe(buildManifest({ round: 1, items: [], candidates: [] }).context_sha256);
  });
  it("writes through a temporary file, so a rewrite never leaves a half-written record or a stray .tmp", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cm-"));
    const m = buildManifest({ round: 1, items: [item("a.md", "x")], candidates: [] });
    writeManifest(dir, m);
    writeManifest(dir, sealManifest(m, new Set(["memret:a.md"])));
    expect(fs.readdirSync(dir).sort()).toEqual(["content", "context-manifest.json"]);
    expect(fs.readdirSync(path.join(dir, "content"))).toEqual([`${sha256Of("x")}.txt`]);
    expect(JSON.parse(fs.readFileSync(path.join(dir, "context-manifest.json"), "utf8")).items[0].shown).toBe(false);
  });
  it("records skills that were asked for but not found", () => {
    expect(buildManifest({ round: 1, items: [], candidates: [], missingSkills: ["nope"] }).missing_skills).toEqual(["nope"]);
  });
});
