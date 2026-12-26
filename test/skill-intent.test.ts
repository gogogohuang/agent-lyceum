import { describe, expect, it } from "vitest";
import { intentFit } from "../src/skill-intent.js";

describe("intentFit slow-query evidence", () => {
  const description = "SQL 慢查詢診斷";

  it.each([
    ["Slow page without slow queries", "Slow page with slow queries", ". Later we found slow queries."],
    ["頁面很慢，沒有發現慢查詢", "頁面很慢，發現慢查詢", "。後來發現慢查詢。"],
  ])("defers until there is evidence for %s", (negative, positive, update) => {
    expect(intentFit(negative, description)).toBe("defer");
    expect(intentFit(positive, description)).toBe("evidence");
    expect(intentFit(negative + update, description)).toBe("evidence");
  });

  it.each(["Slow page, no slow queries", "頁面很慢，無慢查詢", "頁面很慢，未發現慢速查詢", "Slow page without any slow queries", "頁面很慢，沒有慢查詢"])(
    "accepts a later SQL trace after %s",
    (task) => {
      expect(intentFit(task, description)).toBe("defer");
      expect(intentFit(task + " SQL trace", description)).toBe("evidence");
    },
  );
});
