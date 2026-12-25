import { expect, it } from "vitest";
import { sessionBudget } from "../src/session-budget.js";

it("reserves input and output before the stricter existing boundary", () => {
  const plan = (start: number) => sessionBudget(start, 100000, 904, { rotate_percent: 70 });
  expect(plan(44999).action).toBe("continue");
  expect(plan(45000).action).toBe("prepare");
  expect(plan(55000)).toMatchObject({ action: "rotate", projected: 60000, tokens: 55000 });
  expect(sessionBudget(34000, 100000, 1000, { rotate_percent: 40, output_reserve: 5000 }).action).toBe("rotate");
});
it("keeps missing and invalid measurements unknown", () => {
  for (const value of [undefined, -1, Infinity, 100001, NaN])
    expect(sessionBudget(value, 100000, 1).action).toBe("unknown");
  expect(sessionBudget(0, 0, 1).action).toBe("unknown");
});
