import { expect, it } from "vitest";
import { createElement } from "../web/node_modules/react/index.js";
import { renderToStaticMarkup } from "../web/node_modules/react-dom/server.node.js";
import { Dashboard } from "../web/src/client/Dashboard.js";
import type { Run } from "../web/src/types.js";

it("offers one preview and tidy per registered project, including projects without runs", () => {
  const rows = ["first", "second"].map((id) => ({
    project: "busy",
    run: { run_id: id, task_summary: "task-" + id, state: "ended", outcome: "completed" } as Run,
  }));
  const html = renderToStaticMarkup(createElement(Dashboard, {
    page: "tidy", live: "up", rows, names: ["busy", "empty"], now: 0, allowance: null, quota: [],
  }));
  expect(html).toContain(">busy</h2>");
  expect(html).toContain(">empty</h2>");
  expect(html.match(/>預覽變更<\/button>/g)).toHaveLength(2);
  expect(html.match(/>整理記憶<\/button>/g)).toHaveLength(2);
  expect(html).not.toContain("task-first");
});
