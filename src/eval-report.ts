import type { ChangePoint, WindowStat } from "./eval-metrics.js";

export const CAVEAT = "注意：以上為相關，非因果；視窗內的難度與其他條件並未受控。";

function describeWindow(w: WindowStat): string {
  if (w.n === 0) return "無資料";
  const overridden = w.maxRoundsOverridden ? `  ${w.maxRoundsOverridden} 個 run 覆寫輪數上限` : "";
  if (w.insufficient) return `${w.from}..${w.to}  n=${w.n}  樣本不足${overridden}`;
  const rate = `${Math.round((w.cleanRate ?? 0) * 100)}%`;
  return `${w.from}..${w.to}  n=${w.n}  乾淨完成 ${rate}  中位 rounds ${w.medianRounds}  中位 output_tokens ${w.medianTokens}${overridden}`;
}

function skippedLine(skipped: number): string[] {
  return skipped > 0 ? [`略過 ${skipped} 個無法讀取的 run`] : [];
}

function missingLine(snapshotMissing: number): string[] {
  return snapshotMissing > 0 ? [`${snapshotMissing} 個 run 沒有快照（snapshot missing），無法歸屬到設定變動`] : [];
}

function inFlightLine(inFlight: number): string[] {
  return inFlight > 0 ? [`${inFlight} 個進行中，未計入`] : [];
}

export function formatTrend(stats: WindowStat[], skipped: number, snapshotMissing = 0, inFlight = 0): string {
  const lines = stats.length === 0 ? ["無資料"] : stats.map((w, i) => `#${i + 1}  ${describeWindow(w)}`);
  return [...lines, ...missingLine(snapshotMissing), ...skippedLine(skipped), ...inFlightLine(inFlight), CAVEAT].join("\n");
}

/** `runCount` is the number of runs considered; when omitted the snapshot-count checks are skipped. */
export function formatChanges(points: ChangePoint[], skipped: number, snapshotMissing = 0, runCount?: number, inFlight = 0): string {
  const lines: string[] = [];
  if (runCount === 0) lines.push("無資料");
  else if (points.length === 0) {
    lines.push(runCount !== undefined && runCount - snapshotMissing < 2 ? "快照不足，無法判斷設定變動" : "沒有設定變動");
  }
  for (const p of points) {
    lines.push(`@ ${p.atRunId}  變動：${p.changed.join(", ")}`);
    lines.push(`  前：${describeWindow(p.before)}`);
    lines.push(`  後：${describeWindow(p.after)}`);
  }
  return [...lines, ...missingLine(snapshotMissing), ...skippedLine(skipped), ...inFlightLine(inFlight), CAVEAT].join("\n");
}
