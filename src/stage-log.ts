type Log = (event: string, data: Record<string, unknown>) => void;

/**
 * Stage events of a solo pipeline run share one shape in `log.jsonl`: `stage-start` / `stage-end`, each with
 * `schema_version` and `stage` (assemble, review, fix, pipeline). `schema_version` and `stage` cannot be overridden by the data.
 */
export function stageLogger(log: Log) {
  return {
    start: (stage: string, data: Record<string, unknown> = {}) => log("stage-start", { ...data, schema_version: 1, stage }),
    end: (stage: string, data: Record<string, unknown> = {}) => log("stage-end", { ...data, schema_version: 1, stage }),
  };
}
