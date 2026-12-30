import { expect, it, vi } from "vitest";
import * as ownership from "../src/runtime-ownership.js";

it("AC7 PID reuse is unknown without signalling the replacement", () => {
  const probe = vi.fn(() => "running" as const);
  expect(ownership.runtimeStatus(123, "first", () => ({ group: 123, start: "second" }), probe)).toBe("unknown");
  expect(probe).not.toHaveBeenCalled();
  expect(ownership.runtimeStatus(123, "first", () => "unknown", probe)).toBe("unknown");
  expect(probe).not.toHaveBeenCalled();
  expect(ownership.runtimeStatus(123, "first", () => ({ group: 123, start: "first" }), probe)).toBe("running");
});
