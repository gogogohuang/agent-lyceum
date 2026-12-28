import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ResolvedAgent } from "../src/config.js";
import {
  ENTRY_READ_LIMIT,
  extractKeywords,
  MAX_KEYWORDS,
  MEMORY_RETRIEVAL_DEFAULTS,
  memoryRetrievalRoots,
  parseMemoryFrontmatter,
  rankMemorySnapshot,
  RETRIEVED_ENTRY_LIMIT,
  retrieveMemory,
  type MemoryRetrievalSettings,
  type MemoryScope,
  type MemorySnapshot,
} from "../src/memory-retrieval.js";
import { setMemoryRetrievalFsForTest, snapshotMemoryRoots } from "../src/memory-retrieval-fs.js";

afterEach(() => {
  setMemoryRetrievalFsForTest(undefined);
});

function okRead(content: string | Buffer, mtimeMs: number, truncated = false) {
  const buf = typeof content === "string" ? Buffer.from(content, "utf8") : content;
  return { ok: true as const, buf, mtimeMs, truncated };
}

function entry(
  scope: MemoryScope,
  rel: string,
  content: string | Buffer,
  mtimeMs: number,
  truncated = false,
): MemorySnapshot["files"][number] {
  return {
    scope,
    rel,
    path: `/mem/${scope}/${rel}`,
    read: okRead(content, mtimeMs, truncated),
  };
}

function snap(partial: {
  files: MemorySnapshot["files"];
  indexes?: MemorySnapshot["indexes"];
  scanTruncated?: boolean;
  skips?: MemorySnapshot["skips"];
}): MemorySnapshot {
  return {
    indexes: partial.indexes ?? [],
    files: partial.files,
    scanTruncated: partial.scanTruncated ?? false,
    skips: partial.skips ?? {},
  };
}

const defaults: MemoryRetrievalSettings = {
  topK: MEMORY_RETRIEVAL_DEFAULTS.topK,
  weights: { ...MEMORY_RETRIEVAL_DEFAULTS.weights },
};

describe("extractKeywords", () => {
  it("normalizes NFKC and lowercases without locale dependence", () => {
    // ﬁ → fi under NFKC; İ would be locale-dependent under toLocaleLowerCase
    expect(extractKeywords("ﬁle PATH")).toEqual(["file", "path"]);
    expect(extractKeywords("Café")).toEqual(["café"]);
  });

  it("emits CJK adjacent bigrams and drops singleton CJK runs", () => {
    expect(extractKeywords("記憶")).toEqual(["記憶"]);
    expect(extractKeywords("記憶檢索")).toEqual(["記憶", "憶檢", "檢索"]);
    expect(extractKeywords("記")).toEqual([]);
  });

  it("splits non-CJK on non-letter/digit separators and drops short tokens", () => {
    expect(extractKeywords("memory-retrieval.path/ok ab xy")).toEqual(["memory", "retrieval", "path"]);
    expect(extractKeywords("memoryDirs")).toEqual(["memorydirs"]);
  });

  it("drops stopwords but keeps mail heading words used in prose", () => {
    expect(extractKeywords("the Goal and Scope for quartzsync verification")).toEqual(["goal", "scope", "quartzsync", "verification"]);
  });

  it("dedupes in first-seen order and caps at MAX_KEYWORDS", () => {
    const terms = Array.from({ length: MAX_KEYWORDS + 5 }, (_, i) => `term${String(i).padStart(3, "0")}`);
    const out = extractKeywords(terms.join(" "));
    expect(out).toHaveLength(MAX_KEYWORDS);
    expect(out[0]).toBe("term000");
    expect(out.at(-1)).toBe(`term${String(MAX_KEYWORDS - 1).padStart(3, "0")}`);
    expect(extractKeywords("alpha beta alpha gamma beta")).toEqual(["alpha", "beta", "gamma"]);
  });
});

describe("rankMemorySnapshot", () => {
  it("scores title (index + permitted frontmatter), tags/types, path, and content once per unique term", () => {
    const index = Buffer.from(
      "- [Quartz Sync Title](quartzsync.md) — path helper note about quartzsync\n",
      "utf8",
    );
    const body = `---
name: quartzsync-name
description: quartzsync description
title: Extra Quartzsync Heading
tags: [quartzsync, unused]
metadata:
  tags: [metaquartz]
  type: quartzsync-type
type: altquartz
supersedes: []
---
Body mentions quartzsync once more and again quartzsync.
`;
    const snapshot = snap({
      indexes: [{ scope: "project", buf: index }],
      files: [entry("project", "quartzsync.md", body, 1000)],
    });
    const keywords = extractKeywords("quartzsync metaquartz altquartz unused");
    const a = rankMemorySnapshot(keywords, snapshot, defaults);
    const b = rankMemorySnapshot(keywords, snapshot, defaults);
    expect(a).toEqual(b);
    expect(a.entries).toHaveLength(1);
    const hit = a.entries[0]!;
    expect(hit.id).toBe("project:quartzsync.md");
    expect(hit.reasons.filter((r) => r.startsWith("title:"))).toEqual([
      "title:quartzsync",
    ]);
    expect(hit.reasons.filter((r) => r.startsWith("tag:"))).toEqual([
      "tag:quartzsync",
      "tag:metaquartz",
      "tag:altquartz",
      "tag:unused",
    ]);
    expect(hit.reasons.filter((r) => r.startsWith("path:"))).toEqual(["path:quartzsync"]);
    expect(hit.reasons.filter((r) => r.startsWith("content:"))).toEqual(["content:quartzsync"]);
    // title 3 + tag 3*4 + path 3 + content 1
    expect(hit.score).toBe(3 + 12 + 3 + 1);
    expect(a.candidates).toBe(1);
  });

  it("matches query terms beyond the first 128 tokens against uncapped field tokens", () => {
    const filler = Array.from({ length: MAX_KEYWORDS }, (_, i) => `pad${String(i).padStart(3, "0")}`).join(" ");
    const query = `${filler} quartzsync`;
    expect(extractKeywords(query)).not.toContain("quartzsync");
    const fieldPads = Array.from({ length: MAX_KEYWORDS + 2 }, (_, i) => `fld${String(i).padStart(3, "0")}`);
    const content = `${fieldPads.join(" ")} quartzsync late`;
    const snapshot = snap({
      files: [entry("task", "late.md", content, 50)],
    });
    // Pass an explicit keyword list that includes late field tokens so ranking ignores the query cap.
    const keywords = [...extractKeywords(filler), "quartzsync", "late"];
    expect(keywords).toHaveLength(MAX_KEYWORDS + 2);
    const out = rankMemorySnapshot(keywords, snapshot, defaults);
    expect(out.entries.map((e) => e.id)).toEqual(["task:late.md"]);
    expect(out.entries[0]!.reasons).toContain("content:quartzsync");
  });

  it("applies custom weights, omits zero-weight reasons, drops zero scores, and respects Top-K", () => {
    const snapshot = snap({
      files: [
        entry("global", "a.md", "alpha beta", 30),
        entry("global", "b.md", "alpha", 20),
        entry("global", "c.md", "alpha", 10),
        entry("global", "d.md", "zzzz", 99),
      ],
    });
    const settings: MemoryRetrievalSettings = {
      topK: 2,
      weights: { title: 0, tag: 0, path: 0, content: 5 },
    };
    const out = rankMemorySnapshot(["alpha"], snapshot, settings);
    expect(out.entries.map((e) => e.id)).toEqual(["global:a.md", "global:b.md"]);
    expect(out.entries.every((e) => e.reasons.every((r) => r.startsWith("content:")))).toBe(true);
    expect(out.entries[0]!.score).toBe(5);
    expect(out.candidates).toBe(4); // a–d admitted and scored; d is zero and omitted from entries
  });

  it("orders by score desc, then mtime desc, then id asc (code units)", () => {
    // Force higher score on widget-high via path weight match: rel contains widget.
    const withPath = snap({
      files: [
        entry("project", "b.md", "sharedterm", 100),
        entry("project", "a.md", "sharedterm", 100),
        entry("project", "c.md", "sharedterm", 50),
        entry("project", "widget-high.md", "sharedterm", 1),
      ],
    });
    const out = rankMemorySnapshot(["sharedterm", "widget"], withPath, defaults);
    expect(out.entries.map((e) => e.id)).toEqual([
      "project:widget-high.md", // content + path
      "project:a.md",
      "project:b.md",
      "project:c.md",
    ]);
  });

  it("breaks score ties on sub-millisecond mtime (newer first), then id asc when equal", () => {
    const mk = (rel: string, ns: bigint) => {
      const e = entry("project", rel, "sharedterm", Number(ns / 1_000_000n));
      return { ...e, read: { ...e.read, mtimeNs: ns } };
    };
    // Same whole millisecond; "z" is newer by 500 ns, "a" would win on id alone.
    const out = rankMemorySnapshot(
      ["sharedterm"],
      snap({ files: [mk("a.md", 1_000_000_000n), mk("z.md", 1_000_000_500n)] }),
      { ...defaults, topK: 1 },
    );
    expect(out.entries.map((e) => e.id)).toEqual(["project:z.md"]);
    // The result stays JSON-serializable (no bigint on entries).
    expect(() => JSON.stringify(out.entries)).not.toThrow();
    const tied = rankMemorySnapshot(
      ["sharedterm"],
      snap({ files: [mk("z.md", 7n), mk("a.md", 7n)] }),
      defaults,
    );
    expect(tied.entries.map((e) => e.id)).toEqual(["project:a.md", "project:z.md"]);
  });

  it("returns empty entries for empty keywords and preserves snapshot skips/truncation without mutation", () => {
    const snapshot = snap({
      files: [entry("task", "x.md", "alpha", 1)],
      scanTruncated: true,
      skips: { io: 2, unsafe_path: 1 },
    });
    const bufRef = snapshot.files[0]!.read.buf;
    const frozenSkips = { ...snapshot.skips };
    const out = rankMemorySnapshot([], snapshot, defaults);
    expect(out.entries).toEqual([]);
    expect(out.candidates).toBe(0);
    expect(out.scanTruncated).toBe(true);
    expect(out.skips).toEqual({ io: 2, unsafe_path: 1 });
    expect(out.skips).not.toBe(snapshot.skips);
    expect(snapshot.scanTruncated).toBe(true);
    expect(snapshot.skips).toEqual(frozenSkips);
    expect(snapshot.files[0]!.read.buf).toBe(bufRef);
  });

  it("builds UTF-8-safe 2 KiB excerpts", () => {
    const prefix = "alpha ";
    const cafe = "cafés ";
    const pad = "x".repeat(RETRIEVED_ENTRY_LIMIT);
    const content = prefix + cafe + pad;
    const out = rankMemorySnapshot(["alpha"], snap({ files: [entry("task", "e.md", content, 1)] }), defaults);
    const excerpt = out.entries[0]!.excerpt;
    expect(Buffer.byteLength(excerpt, "utf8")).toBeLessThanOrEqual(RETRIEVED_ENTRY_LIMIT);
    expect(excerpt.includes("\uFFFD")).toBe(false);
    expect(out.entries[0]!.excerptTruncated).toBe(true);
  });

  it("uses index lines only for existing candidates and never opens files", () => {
    const indexes = [
      {
        scope: "project" as const,
        buf: Buffer.from(
          [
            "- [Present](present.md) — present note",
            "- [Ghost](ghost.md) — should not invent a candidate",
          ].join("\n"),
          "utf8",
        ),
      },
    ];
    const snapshot = snap({
      indexes,
      files: [entry("project", "present.md", "body without the title words", 9)],
    });
    const out = rankMemorySnapshot(["present"], snapshot, defaults);
    expect(out.entries.map((e) => e.id)).toEqual(["project:present.md"]);
    expect(out.entries[0]!.reasons).toContain("title:present");
    expect(out.candidates).toBe(1);
  });

  it("excludes invalidated and superseded frontmatter status before scoring", () => {
    const snapshot = snap({
      files: [
        entry(
          "project",
          "dead.md",
          "---\nstatus: invalidated\n---\nquartzsync live words\n",
          9,
        ),
        entry(
          "project",
          "old.md",
          "---\nmetadata:\n  status: superseded\n---\nquartzsync live words\n",
          8,
        ),
        entry(
          "project",
          "flag.md",
          "---\ninvalidated: true\n---\nquartzsync live words\n",
          7,
        ),
        entry(
          "project",
          "flag2.md",
          "---\nmetadata:\n  invalidated: true\n---\nquartzsync live words\n",
          6,
        ),
        entry("project", "live.md", "quartzsync live words\n", 5),
      ],
    });
    const out = rankMemorySnapshot(["quartzsync"], snapshot, defaults);
    expect(out.entries.map((e) => e.id)).toEqual(["project:live.md"]);
    expect(out.candidates).toBe(1);
  });

  it("excludes entries named in supersedes within the same root scope", () => {
    const snapshot = snap({
      files: [
        entry(
          "project",
          "newer.md",
          "---\nid: newer\nname: newer-name\nsupersedes: [older, older-name]\n---\nquartzsync\n",
          20,
        ),
        entry(
          "project",
          "older.md",
          "---\nid: older\nname: older-name\n---\nquartzsync\n",
          10,
        ),
        entry(
          "global",
          "older.md",
          "---\nid: older\n---\nquartzsync\n",
          30,
        ),
      ],
    });
    const out = rankMemorySnapshot(["quartzsync"], snapshot, defaults);
    expect(out.entries.map((e) => e.id).sort()).toEqual(["global:older.md", "project:newer.md"]);
    expect(out.candidates).toBe(2);
  });

  it("ignores self and cycle edges but applies external supersedes edges", () => {
    const snapshot = snap({
      files: [
        entry(
          "project",
          "a.md",
          "---\nname: a\nsupersedes: [a, b, outside]\n---\nquartzsync\n",
          30,
        ),
        entry(
          "project",
          "b.md",
          "---\nname: b\nsupersedes: [a]\n---\nquartzsync\n",
          20,
        ),
        entry(
          "project",
          "outside.md",
          "---\nname: outside\n---\nquartzsync\n",
          10,
        ),
      ],
    });
    const out = rankMemorySnapshot(["quartzsync"], snapshot, defaults);
    // a↔b cycle edges dropped; a→outside kept so outside is excluded; a and b remain
    expect(out.entries.map((e) => e.id).sort()).toEqual(["project:a.md", "project:b.md"]);
    expect(out.candidates).toBe(2);
  });

  it("ignores ambiguous supersedes targets and does not let an excluded source exclude further", () => {
    const snapshot = snap({
      files: [
        entry(
          "project",
          "root.md",
          "---\nname: root\nsupersedes: [dup]\n---\nquartzsync\n",
          40,
        ),
        entry(
          "project",
          "dup-one.md",
          "---\nname: dup\n---\nquartzsync\n",
          30,
        ),
        entry(
          "project",
          "dup-two.md",
          "---\nname: dup\n---\nquartzsync\n",
          20,
        ),
        entry(
          "project",
          "mid.md",
          "---\nname: mid\nsupersedes: [leaf]\n---\nquartzsync\n",
          15,
        ),
        entry(
          "project",
          "leaf.md",
          "---\nname: leaf\n---\nquartzsync\n",
          10,
        ),
        entry(
          "project",
          "top.md",
          "---\nname: top\nsupersedes: [mid]\n---\nquartzsync\n",
          50,
        ),
      ],
    });
    const out = rankMemorySnapshot(["quartzsync"], snapshot, defaults);
    const ids = out.entries.map((e) => e.id).sort();
    // ambiguous dup ignored → both dups stay; top excludes mid; excluded mid cannot exclude leaf
    expect(ids).toEqual([
      "project:dup-one.md",
      "project:dup-two.md",
      "project:leaf.md",
      "project:root.md",
      "project:top.md",
    ]);
  });

  it("skips truncated and malformed quartzsync frontmatter even when title/path would score", () => {
    const open = Buffer.from("---\nstatus: invalidated\nname: quartzsync\n", "utf8");
    const pad = Buffer.alloc(ENTRY_READ_LIMIT - open.length, 0x20);
    const truncatedInvalidated = Buffer.concat([open, pad]); // no closing --- within cap
    expect(truncatedInvalidated.length).toBe(ENTRY_READ_LIMIT);

    const malformed = `---
status: [unterminated
---
# path would still say quartzsync
`;

    const index = Buffer.from(
      [
        "- [Quartz Sync Trunc](quartzsync-trunc.md) — quartzsync",
        "- [Quartz Sync Bad](quartzsync-bad.md) — quartzsync",
        "- [Quartz Sync Ok](quartzsync-ok.md) — quartzsync",
      ].join("\n"),
      "utf8",
    );

    const snapshot = snap({
      indexes: [{ scope: "project", buf: index }],
      files: [
        entry("project", "quartzsync-trunc.md", truncatedInvalidated, 9, true),
        entry("project", "quartzsync-bad.md", malformed, 8, false),
        entry("project", "quartzsync-ok.md", "plain quartzsync body\n", 7, false),
      ],
      skips: { io: 1 },
    });

    const out = rankMemorySnapshot(["quartzsync"], snapshot, defaults);
    expect(out.entries.map((e) => e.id)).toEqual(["project:quartzsync-ok.md"]);
    expect(out.skips.invalid_frontmatter).toBe(2);
    expect(out.skips.io).toBe(1);
    expect(out.candidates).toBe(1);
    expect(snapshot.skips).toEqual({ io: 1 });
  });

  it("covers valid frontmatter boundaries: empty header, BOM, CRLF, and EOF closing without trailing newline", () => {
    const emptyHeader = "---\n---\nquartzsync body\n";
    const bom = Buffer.from(`\uFEFF---\ntitle: Hello\n---\nquartzsync body\n`, "utf8");
    const crlf = "---\r\ntitle: CRLF\r\n---\r\nquartzsync body\r\n";
    const eofClose = "---\ntitle: EOF\n---"; // closing fence is last line, no trailing newline; truncated=false

    const snapshot = snap({
      files: [
        entry("task", "empty.md", emptyHeader, 4),
        entry("task", "bom.md", bom, 3),
        entry("task", "crlf.md", crlf, 2),
        entry("task", "eof.md", eofClose, 1),
      ],
    });
    const out = rankMemorySnapshot(["quartzsync"], snapshot, defaults);
    expect(out.entries.map((e) => e.id).sort()).toEqual([
      "task:bom.md",
      "task:crlf.md",
      "task:empty.md",
    ]);
    // eof.md parses, is scored, and stays a candidate with score 0 (no quartzsync tokens).
    expect(out.skips.invalid_frontmatter ?? 0).toBe(0);
    expect(out.candidates).toBe(4);
  });

  it("excludes when either top-level or nested status is invalidated/superseded even if the other is active", () => {
    const snapshot = snap({
      files: [
        entry(
          "project",
          "quartzsync.md",
          "---\nstatus: active\nmetadata:\n  status: invalidated\n---\nquartzsync\n",
          9,
        ),
        entry(
          "project",
          "nested-active.md",
          "---\nstatus: superseded\nmetadata:\n  status: active\n---\nquartzsync\n",
          8,
        ),
        entry(
          "project",
          "top-active-nested-superseded.md",
          "---\nstatus: active\nmetadata:\n  status: superseded\n---\nquartzsync\n",
          7,
        ),
        entry(
          "project",
          "both-active.md",
          "---\nstatus: active\nmetadata:\n  status: active\n---\nquartzsync\n",
          6,
        ),
        entry(
          "project",
          "bool-only.md",
          "---\nstatus: active\nmetadata:\n  invalidated: true\n---\nquartzsync\n",
          5,
        ),
      ],
    });
    const out = rankMemorySnapshot(["quartzsync"], snapshot, defaults);
    expect(out.entries.map((e) => e.id)).toEqual(["project:both-active.md"]);
    expect(out.candidates).toBe(1);
  });

  it("rejects non-strict header UTF-8 and explicit YAML null; keeps U+FFFD header and permissive body", () => {
    const badUtf8 = Buffer.from("2d2d2d0a613a20ff0a2d2d2d0a", "hex");
    expect(parseMemoryFrontmatter(badUtf8, false).kind).toBe("invalid");

    const explicitNull = Buffer.from("---\nnull\n---\n", "utf8");
    expect(parseMemoryFrontmatter(explicitNull, false).kind).toBe("invalid");

    const emptyHeader = parseMemoryFrontmatter(Buffer.from("---\n---\nbody\n", "utf8"), false);
    expect(emptyHeader.kind).toBe("valid");
    if (emptyHeader.kind === "valid") expect(emptyHeader.data).toEqual({});

    const ufffdHeader = parseMemoryFrontmatter(
      Buffer.from("---\ntitle: \"hello\uFFFDworld\"\n---\nbody\n", "utf8"),
      false,
    );
    expect(ufffdHeader.kind).toBe("valid");

    const bodyBad = Buffer.concat([
      Buffer.from("---\ntitle: ok\n---\n", "utf8"),
      Buffer.from([0xff]),
      Buffer.from("quartzsync\n", "utf8"),
    ]);
    const bodyParsed = parseMemoryFrontmatter(bodyBad, false);
    expect(bodyParsed.kind).toBe("valid");
    if (bodyParsed.kind === "valid") {
      expect(bodyParsed.body.includes("\uFFFD")).toBe(true);
      expect(bodyParsed.body.includes("quartzsync")).toBe(true);
    }

    const index = Buffer.from("- [Quartz](quartzsync.md) — quartzsync\n", "utf8");
    const ranked = rankMemorySnapshot(
      ["quartzsync"],
      snap({
        indexes: [{ scope: "project", buf: index }],
        files: [entry("project", "quartzsync.md", badUtf8, 1)],
      }),
      defaults,
    );
    expect(ranked.candidates).toBe(0);
    expect(ranked.entries).toEqual([]);
    expect(ranked.skips).toEqual({ invalid_frontmatter: 1 });

    const nullRanked = rankMemorySnapshot(
      ["quartzsync"],
      snap({
        indexes: [{ scope: "project", buf: index }],
        files: [entry("project", "quartzsync.md", "---\nnull\n---\nquartzsync\n", 1)],
      }),
      defaults,
    );
    expect(nullRanked.candidates).toBe(0);
    expect(nullRanked.entries).toEqual([]);
    expect(nullRanked.skips).toEqual({ invalid_frontmatter: 1 });
  });

  it("dedupes repeated keywords at the rank boundary in first-seen order", () => {
    const snapshot = snap({
      files: [
        entry("project", "alpha.md", "quartzsync widget", 2),
        entry("project", "widget.md", "widget", 1),
      ],
    });
    const out = rankMemorySnapshot(
      ["quartzsync", "quartzsync", "quartzsync", "quartzsync", "widget"],
      snapshot,
      defaults,
    );
    expect(out.entries.map((e) => ({ id: e.id, score: e.score, reasons: e.reasons }))).toEqual([
      {
        id: "project:widget.md",
        score: 4,
        reasons: ["path:widget", "content:widget"],
      },
      {
        id: "project:alpha.md",
        score: 2,
        reasons: ["content:quartzsync", "content:widget"],
      },
    ]);
  });

  it("indexes supersedes aliases once and dedupes repeated edges before traversal", () => {
    const snapshot = snap({
      files: [
        entry(
          "project",
          "root.md",
          "---\nname: root\nsupersedes: [leaf, leaf, leaf, missing-a, missing-b]\n---\nquartzsync\n",
          30,
        ),
        entry(
          "project",
          "mid.md",
          "---\nname: mid\nsupersedes: [leaf, leaf]\n---\nquartzsync\n",
          20,
        ),
        entry("project", "leaf.md", "---\nname: leaf\n---\nquartzsync\n", 10),
      ],
    });
    const out = rankMemorySnapshot(["quartzsync"], snapshot, defaults);
    // root and mid both point at leaf; leaf excluded once; missing aliases ignored
    expect(out.entries.map((e) => e.id).sort()).toEqual(["project:mid.md", "project:root.md"]);
    expect(out.candidates).toBe(2);
  });

  it("ranks a 1000-note fan-out of missing supersedes aliases without asserting wall time", () => {
    const retired = Array.from({ length: 256 }, (_, i) => `archived-entry-${i}`);
    const supersedesYaml = retired.map((n) => `  - ${n}`).join("\n");
    const files: MemorySnapshot["files"] = [];
    for (let i = 0; i < 1000; i++) {
      const body = `---\nname: entry-${i}\nsupersedes:\n${supersedesYaml}\n---\nquartzsync note\n`;
      files.push(entry("project", `entry-${i}.md`, body, 1000 - i));
    }
    const indexLines = Array.from({ length: 64 }, (_, i) => `- [Note ${i}](entry-${i}.md) — quartzsync`);
    // Pad index toward ~4 KiB without inventing candidates beyond the snapshot files.
    while (Buffer.byteLength(indexLines.join("\n"), "utf8") < 4096) {
      indexLines.push(`- [Pad ${indexLines.length}](entry-0.md) — pad`);
    }
    const index = Buffer.from(indexLines.join("\n"), "utf8");
    expect(index.length).toBeGreaterThanOrEqual(4096);

    const snapshot = snap({
      indexes: [{ scope: "project", buf: index }],
      files,
    });
    const out = rankMemorySnapshot(["quartzsync"], snapshot, {
      topK: 5,
      weights: { ...defaults.weights },
    });
    expect(out.candidates).toBe(1000);
    expect(out.entries).toHaveLength(5);
    expect(out.entries.map((e) => e.id)).toEqual([
      "project:entry-0.md",
      "project:entry-1.md",
      "project:entry-2.md",
      "project:entry-3.md",
      "project:entry-4.md",
    ]);
    // First index title wins for entry-0.md (Note 0), later pad lines do not replace it.
    expect(out.entries[0]!.reasons).toContain("title:quartzsync");
  });

  it("ORs read truncation into excerptTruncated when the closing fence is inside the read bound", () => {
    const open = "---\n# ";
    const closeAndBody = "\n---\nquartzsyncx";
    const padLen = ENTRY_READ_LIMIT - Buffer.byteLength(open + closeAndBody, "utf8");
    const truncated = Buffer.from(open + "y".repeat(padLen) + closeAndBody, "utf8");
    expect(truncated.length).toBe(ENTRY_READ_LIMIT);
    // Closing fence is present inside the capped bytes; body prefix remains short.
    expect(truncated.includes(Buffer.from("\n---\n", "utf8"))).toBe(true);
    const parsed = parseMemoryFrontmatter(truncated, true);
    expect(parsed.kind).toBe("valid");
    if (parsed.kind === "valid") expect(parsed.body).toBe("quartzsyncx");

    const out = rankMemorySnapshot(
      ["quartzsyncx"],
      snap({ files: [entry("task", "big.md", truncated, 1, true)] }),
      defaults,
    );
    expect(out.entries).toHaveLength(1);
    expect(out.entries[0]!.excerpt).toBe("quartzsyncx");
    expect(out.entries[0]!.excerptTruncated).toBe(true);
  });
});

function agentOf(partial: {
  memory?: ResolvedAgent["memory"];
  sharedMemory?: ResolvedAgent["sharedMemory"];
  name?: string;
}): ResolvedAgent {
  return {
    name: partial.name ?? "dev",
    agentMd: "/tmp/AGENT.md",
    memory: partial.memory ?? {},
    resume: true,
    canMessage: "all",
    canEditAgentMd: false,
    canAskUser: false,
    fallback: [],
    fallbackShared: false,
    fallbackInvalid: [],
    sources: {},
    sharedMemory: partial.sharedMemory,
  } as ResolvedAgent;
}

describe("memoryRetrievalRoots", () => {
  it("follows shared global, shared project, then memoryDirs order and skips another agent's dir", () => {
    const a = agentOf({
      sharedMemory: { global: "/shared/g", project: "/shared/p" },
      memory: { global: "/mine/g", project: "/mine/p", task: "/mine/t" },
    });
    const roots = memoryRetrievalRoots(a);
    expect(roots.map((r) => [r.scope, r.dir])).toEqual([
      ["shared-global", "/shared/g"],
      ["shared-project", "/shared/p"],
      ["global", "/mine/g"],
      ["project", "/mine/p"],
      ["task", "/mine/t"],
    ]);
    expect(roots.every((r) => !r.dir.includes("other-agent"))).toBe(true);
  });

  it("dedupes by resolved path when the same directory appears twice (first wins)", () => {
    const shared = "/tmp/same-mem";
    const a = agentOf({
      sharedMemory: { global: shared },
      memory: { global: shared, task: "/mine/t" },
    });
    const roots = memoryRetrievalRoots(a);
    expect(roots.filter((r) => r.dir === shared)).toHaveLength(1);
    expect(roots[0]?.scope).toBe("shared-global");
  });
});

describe("retrieveMemory", () => {
  it("no-keyword query does no I/O", () => {
    const snapshot = vi.fn(() => snap({ files: [] }));
    const out = retrieveMemory("the and for", agentOf({ memory: { task: "/t" } }), defaults, { snapshot });
    expect(snapshot).not.toHaveBeenCalled();
    expect(out.entries).toEqual([]);
    expect(out.candidates).toBe(0);
  });

  it("injected snapshot + clock give deterministic durationMs", () => {
    let t = 100;
    const snapshot = vi.fn(() =>
      snap({
        files: [entry("task", "note.md", "quartzsync body\n", 50)],
        indexes: [{ scope: "task", buf: Buffer.from("- [note](note.md)\n") }],
      }),
    );
    const out = retrieveMemory("quartzsync retrieval", agentOf({ memory: { task: "/t" } }), defaults, {
      snapshot,
      now: () => {
        t += 25;
        return t;
      },
    });
    expect(snapshot).toHaveBeenCalledTimes(1);
    expect(out.durationMs).toBe(25);
    expect(out.entries).toHaveLength(1);
    expect(out.entries[0]?.id).toBe("task:note.md");
  });

  it("non-finite or negative duration becomes 0", () => {
    const snapshot = vi.fn(() => snap({ files: [entry("task", "note.md", "quartzsync\n", 1)] }));
    const out = retrieveMemory("quartzsync", agentOf({ memory: { task: "/t" } }), defaults, {
      snapshot,
      now: (() => {
        let n = 0;
        return () => {
          n++;
          return n === 1 ? 50 : Number.NaN;
        };
      })(),
    });
    expect(out.durationMs).toBe(0);
  });

  function withNote(check: (agent: ResolvedAgent) => void) {
    const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "mem-retr-default-"));
    try {
      fs.writeFileSync(path.join(dir, "MEMORY.md"), "- [note](note.md)\n");
      fs.writeFileSync(path.join(dir, "note.md"), "quartzsync retrieval note\n");
      check(agentOf({ memory: { task: dir } }));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  it.skipIf(process.platform === "linux")("retrieveMemory uses the real FS snapshot when none is injected", () => {
    withNote(agent => {
      const production = retrieveMemory("quartzsync retrieval", agent, defaults);
      if (process.platform === "darwin") {
        expect(production.entries).toHaveLength(1);
        expect(production.entries[0]?.id).toBe("task:note.md");
      } else {
        expect(production.entries).toEqual([]);
        expect(production.skips.unsupported ?? 0).toBeGreaterThanOrEqual(1);
      }
    });
  });

  it.skipIf(process.platform !== "linux")("[linux-only] retrieves the default snapshot via /proc/self/fd", () => {
    withNote(agent => {
      const production = retrieveMemory("quartzsync retrieval", agent, defaults);
      expect(production.entries).toHaveLength(1);
      expect(production.entries[0]?.id).toBe("task:note.md");
    });
  });

  it("retrieves a note via the injected nofollow walker", () => {
    withNote(agent => {
      // Test-only nofollow walker remains reachable via an injected snapshot.
      setMemoryRetrievalFsForTest({ useTestNofollowBackend: true });
      const open = retrieveMemory("quartzsync retrieval", agent, defaults, {
        snapshot: (roots) => snapshotMemoryRoots(roots),
      });
      expect(open.entries).toHaveLength(1);
      expect(open.entries[0]?.id).toBe("task:note.md");
    });
  });

  it("does not print note content in YAML warnings", () => {
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    try {
      const parsed = parseMemoryFrontmatter(Buffer.from("---\n[PRIVATE_MARKER]: value\n---\nbody\n", "utf8"), false);
      expect(parsed.kind).toBe("valid");
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});
