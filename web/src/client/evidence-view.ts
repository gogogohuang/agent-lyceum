import type { Run } from "../types";
import type { EvidenceState } from "./evidence-controller";

export function evidenceView(run: Run, project: string, state: EvidenceState | null) {
  const view = state?.project === project && state.run === run.run_id && !state.loading && state.error === null
    ? state.current : null;
  const legacy = view?.kind === "legacy";
  const matrix = view?.kind === "matrix" && view.freshness === "current" ? view : null;
  const historical = run.review === "pass" && !legacy && !matrix?.review.approved;
  const uncertain = run.outcome === "completed" && !legacy && !matrix?.delivery.eligible;
  const summary = uncertain || historical
    ? { ...run, outcome_verified: run.outcome_verified && !uncertain, review: historical ? undefined : run.review }
    : run;
  return {
    summary, historical,
    allowAnswer: legacy || !!matrix,
    allowResume: legacy || !!matrix && (matrix.canResume || (run.outcome === "completed" && matrix.taskOutcome === "completed")),
  };
}
