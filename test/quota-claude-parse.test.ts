import { expect, it as test } from "vitest";
import { parseClaudeUsage } from "../src/quota.js";

test("parseClaudeUsage handles the elapsed-time segment in newer /usage output", () => {
  const text = [
    "Current session: 40% used · 3h 8m of 5h · resets Dec 15 at 11:10am (Asia/Taipei)",
    "Current week (all models): 25% used · day 2 of 7 · resets Dec 20 at 8pm (Asia/Taipei)",
  ].join("\n");
  const w = parseClaudeUsage(text);
  expect(w.length).toBe(2);
  expect(w[0]?.used_percent).toBe(40);
  expect(w[0]?.resets).toBe("Dec 15 at 11:10am (Asia/Taipei)");
  expect(w[1]?.resets).toBe("Dec 20 at 8pm (Asia/Taipei)");
});

test("parseClaudeUsage still handles the older format", () => {
  const w = parseClaudeUsage("Current session: 12% used · resets 4pm (Asia/Taipei)");
  expect(w[0]?.resets).toBe("4pm (Asia/Taipei)");
});
