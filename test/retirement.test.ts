import { expect, it } from "vitest";
import { confirmRetirement } from "../src/retirement.js";

it("requires a completed route and the exact saved verification text before retirement", () => {
  const expected = { source: "local-timeout:example", to: "editor", id: "item", file: "item.md",
    created: "2026-12-27T00:00:00Z", body: "Verify book order.\n核對書單排序。" };
  const { source, to, id, file, created, body } = expected;
  const planned = JSON.stringify({ t: "intent", source, to, msg_id: id, file, created });
  const complete = JSON.stringify({ t: "delivered", source, to });
  const unrelated = JSON.stringify({ t: "delivered", source: "other", to });
  const actual = Buffer.from(body);
  expect(() => confirmRetirement(expected, [planned, unrelated, complete], actual)).not.toThrow();
  expect(() => confirmRetirement(expected, [planned], actual)).toThrow(/inconsistent/);
  expect(() => confirmRetirement(expected, [planned, complete], Buffer.from("Earlier draft"))).toThrow(/inconsistent/);
});
