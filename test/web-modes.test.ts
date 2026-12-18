import { describe, expect, it } from "vitest";
import { modeFor, modeFrame, modeLink, parseRoute } from "../web/src/client/modes";
import { focusReport, openReports } from "../web/src/client/view";
import type { StatusReport, WatchFrame } from "../web/src/types";

const solo = { agents: [{ name: "dev" }], run: { run_id: "s", solo_agent: "dev", state: "running" } } as StatusReport;
const team = { agents: solo.agents, run: { run_id: "t", state: "ended" } } as StatusReport;
const mixed: WatchFrame = { schema_version: 1, report: solo, runs: { s: solo, t: team } };

describe("web run modes", () => {
  it("separates history and focus by run, even after roster changes", () => {
    expect(openReports(modeFrame(mixed, "team"))).toEqual([team]);
    expect(focusReport(modeFrame(mixed, "solo"))).toBe(solo);
    expect(modeFor(mixed, "t")).toBe("team");
    expect(modeFor(mixed)).toBe("solo");
  });

  it("keeps the roster without leaking a fallback run into an empty tab", () => {
    const frame = { ...mixed, runs: undefined };
    expect(openReports(modeFrame(frame, "solo"))).toEqual([solo]);
    const empty = modeFrame(frame, "team");
    expect(focusReport(empty)).toBeUndefined();
    expect(empty.report?.agents).toEqual(solo.agents);
    expect(modeFor(empty)).toBe("solo");
  });

  it("round trips tab links and preserves older links and tools", () => {
    expect(parseRoute(modeLink("solo", "team", "中文/2"))).toEqual({ mode: "solo", project: "team", run: "中文/2" });
    expect(parseRoute("#solo/t")).toMatchObject({ project: "solo", run: "t" });
    expect(parseRoute("#!tools")).toEqual({ view: "tools" });
    expect(parseRoute("#%")).toEqual({});
  });
});
