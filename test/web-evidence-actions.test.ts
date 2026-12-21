import { expect, it, vi } from "vitest";
import { createGate, permitted } from "../web/src/client/evidence-actions";
import { postAnswers, postCommand } from "../web/src/client/api";

const target = { project: "p", run: "r" };
it("binds project and run and separates followup, answer and legacy", () => {
  const follow = { ...target, followup: "more" };
  expect(permitted("followup", target, target)).toBe(false);
  expect(permitted("followup", target, { ...target, followup: "  " })).toBe(false);
  expect(permitted("followup", target, follow)).toBe(true);
  expect(permitted("resume", target, follow)).toBe(false);
  expect(permitted("resume", target, target)).toBe(true);
  expect(permitted("legacy", target, follow)).toBe(true);
  expect(permitted("legacy", target, target)).toBe(true);
  expect(permitted("answer", target, target)).toBe(false);
  expect(permitted("answer", target, { ...target, answer: true })).toBe(true);
  expect(permitted("blocked", target, follow)).toBe(false);
  for (const key of ["project", "run"]) {
    expect(permitted("legacy", target, { ...target, [key]: "other" })).toBe(false);
  }
});

it("checks live permission between answer posts and drops switched responses", () => {
  const reconcile = vi.fn();
  const gate = createGate(target, reconcile);
  const body = { ...target, answer: true };
  gate.update("answer");
  expect(gate.begin(body)).toBe(true);
  expect(gate.begin(body)).toBe(false);
  gate.update("blocked");
  expect(gate.allowed(body)).toBe(false);
  gate.update(null);
  gate.finish("error");
  expect(reconcile).not.toHaveBeenCalled();
});

it("reconciles unknown and conflict once, denies until reload", async () => {
  const reconcile = vi.fn();
  const gate = createGate(target, reconcile);
  vi.stubGlobal("document", { querySelector: () => null });
  const fetch = vi.fn().mockResolvedValueOnce(new Response("{}", { status: 409 }))
    .mockRejectedValueOnce(new Error()).mockResolvedValueOnce(new Response("{}", { status: 403 }));
  vi.stubGlobal("fetch", fetch);
  try {
    for (const status of ["error", "error", "stale"]) {
      gate.update("resume");
      expect(gate.begin(target)).toBe(true);
      const result = status === "stale" ? (await postAnswers("p", "r", {}, false))?.failure
        : (await postCommand("resume", target)).kind;
      expect(result).toBe(status);
      gate.finish(result);
    }
    gate.update("resume");
    expect(gate.begin(target)).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(reconcile.mock.calls).toEqual([[false], [false], [true]]);
  } finally {
    vi.unstubAllGlobals();
  }
});

import { createElement } from "../web/node_modules/react/index.js";
import { renderToStaticMarkup } from "../web/node_modules/react-dom/server.node.js";
import { CommandDialog } from "../web/src/client/CommandDialog.js";

it("keeps conflict details and renders fixed target, editable draft and cancel", async () => {
  vi.stubGlobal("document", { querySelector: () => null });
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ problems: ["busy"] }), { status: 409 }));
  try {
    expect(await postAnswers("p", "r", {}, false)).toEqual({ complete: false, problems: ["busy"] });
  } finally {
    vi.unstubAllGlobals();
  }
  const html = renderToStaticMarkup(createElement(CommandDialog, {
    id: "resume", open: true, fixed: target, initial: { followup: "draft" }, onClose: vi.fn(),
    guarded: { gate: createGate(target, vi.fn()), permission: "blocked" },
  }));
  expect(html).not.toContain("任務 id");
  expect(html).toContain("draft");
  expect(html).toMatch(/type="submit" disabled/);
  expect(html).toMatch(/type="button" class="[^"]+">取消/);
});
