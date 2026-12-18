import { expect, it } from "vitest";
import { quotaDue, resetTime } from "../src/quota-resume.js";

it("uses provider time zones, midnight rollover and the one minute reset margin", () => {
  const now = Date.parse("2026-12-17T15:30:00+08:00");
  const attempt = { runtime: "claude-code", kind: "quota", error: "resets 4pm (Asia/Taipei)" } as const;
  expect(quotaDue([attempt], now)).toBe(now + 31 * 60000);
  expect(resetTime("try again at 12:14 AM (Asia/Taipei)", now + 8 * 3600000)).toBe(now + 524 * 60000);
  expect(quotaDue([attempt, { ...attempt, kind: "network" }], now)).toBeUndefined();
  for (const error of ["weekly limit resets 4pm", "resets 4pm (Invalid)", "resets 10pm (Asia/Taipei)", "HTTP 429"]) {
    expect(quotaDue([{ ...attempt, error }], now)).toBeUndefined();
  }
});
