import { useEffect, useState } from "react";
import type { Run } from "../types";
import { fingerprint, milestone } from "../progress";
import { headers } from "./api";
import { summaries } from "./summary-store";

type Target = { project: string; runId: string };

async function request(target: Target, options: { revision: string; question?: string }, signal: AbortSignal) {
  const response = await fetch("/summary", {
    method: "POST",
    headers: headers(),
    signal,
    redirect: "error",
    body: JSON.stringify({ ...target, ...options }),
  });
  const data = await response.json();
  if (!response.ok) throw Error(data.error || "請重新整理頁面。");
  if (typeof data.text !== "string" || !data.text.trim() || options.revision !== data.revision) {
    throw Error("回應無效或已過期。");
  }
  return data.text as string;
}

function failure(error: unknown) {
  return error instanceof Error && /[一-鿿]/.test(error.message) ? error.message : "連線失敗，請稍後重試。";
}

type SummaryProps = { project: string; run: Run; available: boolean };

function useSummary({ project, run, available }: SummaryProps) {
  const runId = run.run_id;
  const snapshot = milestone(run);
  const [expired, setExpired] = useState(false);
  const [retry, setRetry] = useState(0);
  const [summary, setSummary] = useState<{ snapshot: string; text?: string; error?: string }>();
  useEffect(() => {
    if (!available) return;
    const controller = new AbortController();
    const { signal } = controller;
    const load = async () => {
      const revision = await fingerprint(snapshot);
      if (signal.aborted) return;
      const saved = summaries.load(project, runId);
      if (saved?.revision === revision) return setSummary({ snapshot, text: saved.text });
      setExpired(!!saved);
      const text = await request(
        { project, runId },
        { revision },
        AbortSignal.any([signal, AbortSignal.timeout(95000)]),
      );
      if (signal.aborted) return;
      summaries.save(project, runId, { text, revision, generatedAt: Date.now() });
      setSummary({ snapshot, text });
    };
    const timer = window.setTimeout(
      () =>
        void load().catch((error) => {
          if (!signal.aborted) setSummary({ snapshot, error: failure(error) });
        }),
      1200,
    );
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [project, runId, snapshot, available, retry]);

  const current = summary?.snapshot === snapshot ? summary : undefined;
  return {
    snapshot,
    current,
    stale: (!!summary || expired) && !current,
    retry: () => {
      setSummary(undefined);
      setRetry((n) => n + 1);
    },
  };
}

// The overview watches transitions. Its initial snapshot may contain years
// of archived tasks, so never generate on mount there.
export function OverviewSummary({ project, run, available, initial }: SummaryProps & { initial?: string }) {
  const changed = initial !== milestone(run);
  const { current } = useSummary({ project, run, available: available && changed });
  if (!available || !changed) return null;
  return (
    <span className="mt-1 line-clamp-2 text-xs text-ink/70 [overflow-wrap:anywhere]">
      Runtime　{current?.error ? "摘要失敗，請進入任務重試" : (current?.text ?? "摘要更新中…")}
    </span>
  );
}

export function ProgressSummary({ project, run, available }: SummaryProps) {
  const runId = run.run_id;
  const { snapshot, current, stale, retry } = useSummary({ project, run, available });
  const [question, setQuestion] = useState("");
  const [answer, setAnswer] = useState<{ snapshot: string; question: string; text?: string; error?: string }>();
  const [pending, setPending] = useState(false);

  async function ask() {
    setPending(true);
    setAnswer(undefined);
    try {
      const revision = await fingerprint(snapshot);
      const text = await request({ project, runId }, { revision, question }, AbortSignal.timeout(95000));
      setAnswer({ snapshot, question, text });
    } catch (error) {
      setAnswer({ snapshot, question, error: failure(error) });
    } finally {
      setPending(false);
    }
  }

  return (
    <section className="panel space-y-3 p-4 text-sm sm:p-5">
      <h2 className="text-lg font-semibold">詢問 Runtime</h2>
      <p className="text-ink/70">
        唯讀分析會使用本機 Runtime 額度。可輸入具體需求，逐項比對成果。原文留在本機，Runtime
        只收到狀態與比對線索。驗收以紀錄為準。
      </p>
      <div aria-live="polite" className="border-l-3 border-signal bg-signal-soft p-3 leading-relaxed">
        {!available ? (
          "分析已停用，摘要可能過期。"
        ) : !current ? (
          stale ? (
            "進度已變更，舊摘要已過期。更新中…"
          ) : (
            "正在產生進度摘要…"
          )
        ) : current.error ? (
          <>
            <span>摘要失敗。{current.error}</span>
            <button className="action ml-2 min-h-10 px-3" onClick={retry}>
              重試摘要
            </button>
          </>
        ) : (
          current.text
        )}
      </div>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (question.trim() && !pending && available) void ask();
        }}
      >
        <div className="mb-2 flex flex-wrap gap-x-4">
          {["哪一輪最耗時？", "有偏離需求嗎？", "交付卡在哪裡？"].map((label) => (
            <button
              key={label}
              type="button"
              className="min-h-10 text-signal underline underline-offset-4"
              onClick={() => setQuestion(label)}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="flex flex-wrap gap-2">
          <input
            className="min-h-11 min-w-0 flex-1 border border-field bg-paper px-3"
            aria-label="詢問 Runtime"
            placeholder="例如「待回答置頂」有做到嗎？"
            maxLength={240}
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
          />
          <button disabled={pending || !available || !question.trim()} className="action action-primary min-h-11 px-4">
            {pending ? "分析中…" : "提問"}
          </button>
        </div>
      </form>
      {answer && (
        <div role="status" className="whitespace-pre-wrap leading-relaxed [overflow-wrap:anywhere]">
          <strong>{answer.question}</strong>
          <p>
            {!available || answer.snapshot !== snapshot ? "回答已過期，請重新提問。" : (answer.error ?? answer.text)}
          </p>
        </div>
      )}
    </section>
  );
}
