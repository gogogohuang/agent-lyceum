import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildManifest, sha256Of, writeManifest } from "../src/context-manifest.js";

const item = (source: string, text: string) => ({ kind: "memory" as const, source, sha256: sha256Of(text), reason: "retrieval" });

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
    expect(m).toMatchObject({ persona_selected: null, persona_override: "none", schema_version: 1 });
  });
  it("writes context-manifest.json", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cm-"));
    const file = writeManifest(dir, buildManifest({ round: 1, items: [], candidates: [] }));
    expect(JSON.parse(fs.readFileSync(file, "utf8")).stage).toBe("assemble");
  });
});
