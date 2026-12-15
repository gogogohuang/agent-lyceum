import { describe, expect, it } from "vitest";
import {
  countInjections,
  type DupSource,
  findDuplicates,
  normalizeParagraph,
  splitParagraphs,
} from "../src/context-dup.js";

const P = "Always run the full test suite before you commit any change to this repository, no exceptions.";
const bytes = (s: string) => Buffer.byteLength(s, "utf8");
const src = (label: string, kind: DupSource["kind"], text: string): DupSource => ({ label, kind, text });

describe("splitParagraphs", () => {
  it("splits on blank lines and list items", () => {
    expect(splitParagraphs("a\n\nb\n- c\n* d")).toEqual(["a", "b", "- c", "* d"]);
  });
  it("starts a new paragraph at an ATX heading", () => {
    expect(splitParagraphs("## Rules\nbody line\n### Next\nmore\n#nohash")).toEqual(["## Rules", "body line", "### Next", "more\n#nohash"]);
  });
  it("finds a paragraph glued to a heading", () => {
    const r = findDuplicates([src("a", "persona", `## Rules\n${P}`), src("b", "common", P)]);
    expect(r.duplicateBytes).toBe(bytes(P));
  });
});

describe("normalizeParagraph", () => {
  it("lowercases and collapses punctuation and whitespace", () => {
    expect(normalizeParagraph("  Hello,   WORLD!!\n- ok ")).toBe("hello world ok");
  });
});

describe("findDuplicates", () => {
  it("counts a paragraph present in two labels", () => {
    const r = findDuplicates([src("a", "persona", P), src("b", "common", P)]);
    expect(r.duplicateBytes).toBe(bytes(P));
    expect(r.groups).toHaveLength(1);
    expect(r.groups[0]?.labels).toEqual(["a", "b"]);
  });
  it("ignores repeats within one label", () => {
    expect(findDuplicates([src("a", "persona", `${P}\n\n${P}`)]).duplicateBytes).toBe(0);
  });
  it("ignores short paragraphs", () => {
    const s = "Short paragraph here.";
    expect(findDuplicates([src("a", "persona", s), src("b", "common", s)]).duplicateBytes).toBe(0);
  });
  it("matches despite case, punctuation, whitespace", () => {
    const v = P.toUpperCase().replace(/ /g, "  ") + "!!!";
    expect(findDuplicates([src("a", "persona", P), src("b", "memory", v)]).groups).toHaveLength(1);
  });
  it("matches CJK with UTF-8 bytes", () => {
    const c = "每次提交變更之前都必須先執行完整的測試套件並確認全部通過，不得有任何例外情況發生，請務必遵守這項規定以維持品質，並且在每一次審查流程中重新確認。";
    const r = findDuplicates([src("a", "persona", c), src("b", "records", c)]);
    expect(r.duplicateBytes).toBe(bytes(c));
  });
});

describe("countInjections", () => {
  it("counts per id", () => {
    expect(
      countInjections([{ includedContext: [{ id: "x" }, { id: "y" }] }, { includedContext: [{ id: "x" }] }, {}]),
    ).toEqual([{ id: "x", count: 2 }, { id: "y", count: 1 }]);
  });
});
