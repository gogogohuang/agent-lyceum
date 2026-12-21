import { type EvidenceResult, getEvidence } from "./api";
import type { EvidenceView } from "./evidence";

type Failure = Extract<EvidenceResult, { error: unknown }>["error"] | "timeout";

export type EvidenceState = {
  project: string;
  run: string;
  loading: boolean;
  error: Failure | null;
  current: EvidenceView | null;
  history: EvidenceView | null;
};

export function createEvidenceController(publish: (state: EvidenceState) => void) {
  let project = "";
  let run = "";
  let visible = true;
  let active = false;
  let flight: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let trailing = false;
  let history: EvidenceView | null = null;
  let error: Failure | null = null;

  function emit(current: EvidenceView | null = null) {
    publish({ project, run, loading: !!flight, error, current, history });
  }

  function cancel() {
    clearTimeout(timer);
    flight?.abort();
    flight = undefined;
    trailing = false;
  }

  function fail(reason: Failure) {
    cancel();
    error = reason;
    emit();
  }

  function finish(request: AbortController, result: EvidenceResult) {
    if (flight !== request) return;
    clearTimeout(timer);
    flight = undefined;
    if ("error" in result) return fail(result.error);
    if (trailing) return read();
    const view = result.view;
    history = view;
    timer = setTimeout(read, 10000);
    emit(view.kind === "matrix" && view.freshness !== "current" ? null : view);
  }

  function read() {
    if (!active || !visible || error !== null) return;
    if (flight) {
      trailing = true;
      return;
    }
    clearTimeout(timer);
    trailing = false;
    const request = new AbortController();
    flight = request;
    timer = setTimeout(() => fail("timeout"), 10000);
    void getEvidence(project, run, request.signal).then(result => finish(request, result));
    emit();
  }

  return {
    start(nextProject: string, nextRun: string, initiallyVisible = true) {
      cancel();
      active = true;
      project = nextProject;
      run = nextRun;
      visible = initiallyVisible;
      history = null;
      if (error !== 403) error = null;
      if (visible && error === null) read();
      else emit();
    },
    invalidate(changedProject?: string) {
      if (changedProject === undefined || changedProject === project) read();
    },
    refresh() {
      if (error === 403) return;
      error = null;
      read();
    },
    setVisible(next: boolean) {
      if (!active || visible === next) return;
      visible = next;
      if (visible) read();
      else {
        cancel();
        emit();
      }
    },
    dispose() {
      active = false;
      cancel();
    },
  };
}
