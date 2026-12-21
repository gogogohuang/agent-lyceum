import * as React from "react";
import { type EvidenceView, selectRows } from "./evidence";
import type { EvidenceState } from "./evidence-controller";

type Matrix = Extract<EvidenceView, { kind: "matrix" }>;
type Props = { state: EvidenceState; refresh: () => void };

export function Snapshot({ view, seq, select }: {
  view: Matrix;
  seq: number | null;
  select: (seq: number | null) => void;
}) {
  const event = view.timeline.find(e => e.seq === seq);
  const rows = selectRows(view, seq);
  return <>
    <details>
      <summary className="cursor-pointer">快照與驗證範圍</summary>
      <div>快照 {view.snapshotId}（第 {view.epoch} 版）</div>
      <div>綁定 {view.bindingId}</div>
      <div>來源 {view.sourceSha}</div>
      <div>範圍 {view.scope.join("、")}</div>
      <div>任務與追加需求 {view.requirementsDigest}</div>
      <div>相依項目 {view.dependenciesDigest}</div>
      <div>環境 {view.environmentDigest}</div>
      <div>測試資料 {view.fixturesDigest}</div>
    </details>
    <div role="group" aria-label="驗證時間軸" className="flex flex-wrap gap-2">
      <button type="button" className="action px-3 py-2" aria-pressed={seq === null}
        onClick={() => select(null)}>全部</button>
      {view.timeline.map(e => <button key={e.seq} type="button" aria-pressed={seq === e.seq}
        className="action px-3 py-2 max-w-full whitespace-normal break-all"
        onClick={() => select(e.seq)}>{e.seq} · {e.stage}（{e.status}）</button>)}
    </div>
    <p role="status">{event && <>{event.stage} {event.status} {event.reason} </>}
      {rows.length ? `共 ${rows.length} 項` : event ? "無關聯項目" : "尚無證據"}</p>
    <table className="w-full table-fixed text-left">
      <caption className="sr-only">驗收條件與檢查證據</caption>
      <thead><tr><th>驗收條件與檢查</th><th className="w-24">狀態</th></tr></thead>
      <tbody>{rows.map(r => <tr key={r.id} className="border-t border-line align-top">
        <td><details>
          <summary className="cursor-pointer py-2">{r.id} · {r.label}（{r.required ? "必要" : "選用"}）</summary>
          <div>{r.kind === "ac" ? "驗收條件" : "檢查"} · {r.method === "command" ? "指令" : "觀察"} {r.checkId}</div>
          <div>預期 {r.expected ?? "未知"}</div>
          <div>實際 {r.actual ?? "未知"}</div>
          <div>證據位置 {r.ref ?? "未知"}</div>
          {r.reason && <div>原因 {r.reason}</div>}
        </details></td>
        <td className="py-2">{r.status}</td>
      </tr>)}</tbody>
    </table>
  </>;
}

function MatrixBody({ view, current }: { view: Matrix; current: boolean }) {
  const [seq, select] = React.useState<number | null>(null);
  const { review, delivery } = view;
  const outcome = { completed: "已完成", partial: "部分完成", failed: "失敗", blocked: "受阻" };
  return <>
    <dl>
      <dt>任務結果</dt><dd>{view.taskOutcome ? outcome[view.taskOutcome] : "未知"}</dd>
      <dt>必要檢查</dt><dd>{view.mandatory}</dd>
      <dt>審查</dt><dd>{review.completed ? "審查完成" : review.required ? "待審查" : "免審"}
        {review.verdict && ` · ${review.verdict === "changes_requested" ? "要求修改" : review.verdict}`}{current && review.approved && " · 已核准"}</dd>
      <dt>交付位置</dt><dd>{delivery.observed ? "已觀察" : "未確認"} · {delivery.repo} {delivery.ref} {delivery.sha}
        {current && (delivery.eligible ? " · 符合交付條件" : " · 未達交付條件")}</dd>
    </dl>
    <Snapshot view={view} seq={seq} select={select} />
  </>;
}

// Capture focus before React removes the old snapshot, including during polling.
export class EvidencePanel extends React.Component<Props> {
  private root = React.createRef<HTMLElement>();

  getSnapshotBeforeUpdate() {
    const active = document.activeElement;
    return this.root.current?.contains(active) ? active : null;
  }

  componentDidUpdate(_prev: Props, _state: unknown, focused?: Element | null) {
    if (focused && !focused.isConnected && document.activeElement === document.body) this.root.current?.focus();
  }

  render() {
    const { state, refresh } = this.props;
    const { loading, error } = state;
    const view = state.current ?? state.history;
    if (state.current?.kind === "legacy" && !loading && error === null) return null;
    const current = !loading && error === null && state.current?.kind === "matrix" && state.current.freshness === "current";
    const retry = error !== null && error !== 403;
    return <section ref={this.root} tabIndex={-1} aria-label="驗收證據"
      className="panel min-w-0 space-y-3 wrap-anywhere p-3 text-ink">
      <h3 className="font-semibold">驗收證據</h3>
      <p role="status">
        {loading ? "讀取中…" : error === 403 ? "授權失效，請重新載入頁面" :
          retry ? `讀取失敗（${error}）` : view?.kind === "blocked" ? "驗證受阻" : current ? "目前快照" : "無有效快照"}
      </p>
      {error !== 403 && (retry || (view && view.kind !== "legacy" && view.canReverify)) &&
        <button type="button" className="action px-3 py-2 max-w-full whitespace-normal" disabled={loading} onClick={() => refresh()}>
          {retry ? "重試" : "重新驗證證據（不重跑測試）"}
        </button>}
      {view && view.kind !== "legacy" && <>
        {!current && view.kind === "matrix" && <strong className="text-warn">歷史資料，無法確認目前結果</strong>}
        {view.blockers.length > 0 && <div className="text-failed">阻塞原因
          <ul>{view.blockers.map((reason, i) => <li key={i}>{reason}</li>)}</ul>
        </div>}
        {view.kind === "matrix" && <MatrixBody key={JSON.stringify([state.project, state.run, view.snapshotId])}
          view={view} current={current} />}
      </>}
    </section>;
  }
}
