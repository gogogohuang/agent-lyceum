import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { contextCandidates, type ContextItem, selectDelivery } from "../packages/lyceum-ctx-tool/src/core.js";
import { falseRetrievals, recallAtK, setRecall, violations } from "./context-quality/metrics.js";
import { originLabel, PRIVATE_MARKERS, QUALITY_CASES, type QualityObservation, writeQualityCorpus } from "./context-quality/s0-quality.js";

const required: ContextItem = {
  id: "required-task",
  source: "protocol",
  required: true,
  priority: 100,
  content: "<task>必須保留原始要求🙂</task>\n",
};
const settings = { topK: 5, weights: { title: 3, tag: 3, path: 3, content: 1 } };

describe("Context Core S0 real filesystem quality", () => {
  it.each(QUALITY_CASES)("$id: preserves ranking and final delivery budgets", (fixture) => {
    const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "s0-quality-")));
    try {
      const sources = writeQualityCorpus(scratch);
      const observations: QualityObservation[] = [];
      for (const mode of ["reference", "excerpt"] as const) {
        const batch = contextCandidates({ sources, scopes: ["global", "project"], query: fixture.query, settings, delivery: mode });
        const ranked = batch.items.map((item) => originLabel(item.origin));
        expect(ranked).toEqual(fixture.expectedRank);
        expect(new Set(batch.items.map((item) => item.id)).size).toBe(ranked.length);
        expect(batch.items.filter((item) => item.excerptTruncated).map((item) => originLabel(item.origin))).toEqual(fixture.truncated);
        expect(batch.scanTruncated).toBe(false);
        // Eleven regular files in admitted roots, less the two superseded notes.
        expect(batch.candidates).toBe(9);
        for (const item of batch.items) {
          expect(item.bytes).toBe(Buffer.byteLength(item.content));
          if (mode === "excerpt" && item.excerptTruncated) {
            expect(item.content.startsWith("queue CURRENT_BODY 中文🙂")).toBe(true);
            expect(item.bytes).toBeGreaterThanOrEqual(2044);
            expect(item.bytes).toBeLessThanOrEqual(2048);
            expect(item.content).not.toContain("�");
          }
        }
        expect(batch.excluded).toContainEqual({ id: "filtered", reason: "scope" });
        expect(violations(ranked, fixture.forbidden)).toEqual([]);
        for (const marker of PRIVATE_MARKERS) expect(JSON.stringify(batch)).not.toContain(marker);
        expect(JSON.stringify(batch)).not.toContain(scratch);
        expect(batch.durationMs).toBeGreaterThanOrEqual(0);
        const unrelated = falseRetrievals(ranked, fixture.relevant, settings.topK);
        const rankedRecall = recallAtK(ranked, fixture.relevant, settings.topK);

        // This is a caller's final document format, independent of selector byte accounting.
        const payloads = batch.items.map((item) => JSON.stringify({ origin: item.origin, mode, payload: item.content, truncated: item.excerptTruncated }));
        const open = "\n<資料>";
        const close = "</資料>\n";
        const renderer = (ids: readonly string[]) => required.content + payloads.map((payload, i) =>
          ids.includes(ranked[i]!) ? open + payload + close : "").join("");
        const requiredBytes = Buffer.byteLength(renderer([]));
        const fullBudget = Buffer.byteLength(renderer(ranked)) - requiredBytes;
        expect(fullBudget).toBeGreaterThan(0);
        const items = [required, ...batch.items.map((item, i) => ({
          ...item,
          content: payloads[i]!,
          framingBytes: Buffer.byteLength(open + close),
        }))];
        const labelsById = new Map(batch.items.map((item) => [item.id, originLabel(item.origin)]));

        const budgets: readonly [QualityObservation["budget"], number, readonly string[]][] = [
          ["B", fullBudget, ranked],
          ["B-1", fullBudget - 1, ranked.slice(0, -1)],
          ["0", 0, []],
        ];
        for (const [budget, cap, expected] of budgets) {
          const selection = selectDelivery(items, cap);
          const selected = selection.included.filter((item) => !item.required).map((item) => labelsById.get(item.id)!);
          expect(selected).toEqual(expected);
          expect(selection.included.filter((item) => item.required)).toEqual([required]);
          const actualDocument = selection.included.map((item) => item.required ? item.content : open + item.content + close).join("");
          expect(actualDocument).toBe(renderer(expected));
          const renderedBytes = Buffer.byteLength(actualDocument);
          expect(selection.requiredBytes).toBe(requiredBytes);
          expect(selection.totalBytes).toBe(renderedBytes);
          expect(selection.optionalBytes).toBe(renderedBytes - requiredBytes);
          expect(selection.optionalBytes).toBeLessThanOrEqual(cap);
          expect(selection.excluded).toEqual(batch.items.filter((item) => !expected.includes(originLabel(item.origin))).map((item) => ({
            id: item.id,
            reason: "budget",
            bytes: Buffer.byteLength(renderer([originLabel(item.origin)])) - requiredBytes,
          })));
          const forbiddenDelivery = violations(selected, fixture.forbidden);
          expect(forbiddenDelivery).toEqual([]);
          for (const marker of PRIVATE_MARKERS) expect(actualDocument).not.toContain(marker);

          observations.push({
            case: fixture.id, mode, budget, cap, rankedRecall, unrelated, unrelatedCount: unrelated.length,
            optionalRecall: setRecall(selected, fixture.relevant),
            allRelevantRecall: setRecall([required.id, ...selected], [required.id, ...fixture.relevant]),
            violations: forbiddenDelivery, scanRankMs: batch.durationMs, renderedBytes,
          });
        }
      }
      console.log(JSON.stringify(observations));
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });
});
