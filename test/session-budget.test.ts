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

it("never continues on malformed runtime budgets or overflowing projections", () => {
  for (const policy of [
    { rotate_percent: NaN },
    { prepare_percent: Infinity },
    { output_reserve: -50000 },
    { output_reserve: 0 },
    { output_reserve: Number.MAX_SAFE_INTEGER },
  ]) {
    expect(sessionBudget(70000, 100000, 100, policy).action).toBe("unknown");
  }
  expect(sessionBudget(null as unknown as number, 100000, 100).action).toBe("unknown");
});
