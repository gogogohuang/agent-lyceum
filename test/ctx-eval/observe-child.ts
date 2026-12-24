// Child process entry for the ctx-tool offline eval: observes the named cases and prints JSON.
// The darwin SDK path spawns a helper per filesystem operation, so the test fans cases out over processes.
// An optional second argument varies the built-in retrieval rules for this process only (#352).
import { type MemoryRetrievalRules, setMemoryRetrievalRulesForEval } from "../../packages/lyceum-ctx-tool/src/core/memory-retrieval.js";
import { CTX_EVAL_CASES } from "./fixtures.js";
import { observeCase } from "./harness.js";
import { RELEVANCE_CASES } from "./relevance-cases.js";

const ids = new Set(JSON.parse(process.argv[2] ?? "[]") as string[]);
if (process.argv[3]) setMemoryRetrievalRulesForEval(JSON.parse(process.argv[3]) as Partial<MemoryRetrievalRules>);
process.stdout.write(JSON.stringify([...CTX_EVAL_CASES, ...RELEVANCE_CASES].filter((c) => ids.has(c.id)).map(observeCase)));
