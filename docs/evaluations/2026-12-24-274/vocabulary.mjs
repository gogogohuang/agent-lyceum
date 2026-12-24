// The only words a JSON export may contain. Anything else stops the export until a person has read it and added it here.
const words = (text) => text.trim().split(/\s+/);

/** Section names of the decision template. Any other heading is somebody's own text and becomes "other-N". */
export const HEADINGS = ["Context", "Decision", "Alternatives", "Consequences", "Follow-ups"];

const GATE = words(`no-run run-failed run-blocked not-committed head-moved invalid-evidence no-entry ledger-corrupt replayed wrong-version stale-input
  verify-missing verify-stale runtime-missing runtime-policy retry-limit verdict-changes_requested verdict-fail
  not-git requirements-too-large requirements-not-text requirements-unreadable`);

/** Why tidy left a record out. Unknown reasons are counted as "other reason". */
export const REASONS = [
  "invalid or sensitive record", "invalid or sensitive decision", "missing review digest or record differs from approved source",
  "no saved passing delivery gate", "Superseded decision or insufficient active records budget", "other reason", ...GATE.map((g) => "delivery gate " + g),
];

export const KEYS = new Set([...REASONS, ...words(`
  activeRecords added after afterCleanup agentExit alive amended approved arms artifactFile artifactName asExpected attempts baseMatches baseline basis before
  cancelled case cause changed changedAreas changes changes_requested claude-code cleanup cliExit codex command commit commits committed compared completed confirmed
  batches contentSha256 contextManifest current cursor date decisions delivery dependencies dependenciesSha256 directories edit elapsedMs eligibleAsKept eligibleAsReviewed
  eligibleSources endMarker endReason equal everMatched evidence evidenceGaps excluded excludedBecause executed exit expected exposure extraResume fail failed fallbacks
  falseAccept falseReject files first firstDifference fixed from frontmatter frozen gate gateCommand gateExitAndLog gateOutcome gateReason gateSnapshot gitHead
  gone goneWithGateSnapshot goneWithReport group harnessExit head headContent headDigest history id identical inFlight inPrompt independentReview install
  installedLockMatches instructionsRead insufficient integrity interrupted kept kind kinds kit kitSha256 launches learning learningEffect leftAfterExit legacyFormat
  limitSeconds limits links loads lockSha256 logCommitted logSha256 logVersions manifests markerDropped markerless matchesApproved matchesKept matchesTarball
  manifest maxRounds mismatch missing mode model modelCoverage modelCoverageComplete modelMatches modelPairs n/a name newCalls no no-state node not-run notLoaded npm older
  optionalKnowledgeOnly origin original outcome output outputTokens outsideGroup overlap package pairing partial pass passed pending pnpm probe project projects
  promotionHash proposals provided published rate recorded recoverability recoverable recurrence ref rejected remotes removed renamed reopens report
  reportHasDecision reportNamesRecord reports requiredAC review reviewAttempts reviewCalls reviewed reviewsKept reworkRounds rewritten rounds run
  runPresent runtimes sample samples scriptedPairs scripted scriptedAlive seconds sentBack setup sha simulated skillExit skillVersion skipped skippedDecisions solo states
  stillPresent stoppedByHarness succeeded summary task tasks team testStatus tidy timedOut to total totals tracked truth unchangedDuringRun unclassified unknown unmatched
  unreadable unreadableState unverified updates verification version versions withoutState writerCalls yes`)]);

const VALUES = new Set([...HEADINGS, ...REASONS, ...GATE, ...words(`
  274-replay-v1 A B base baseline candidate cancelled changed changes_requested claude-code codex completed confirmed copy cursor deadline done evidence-lost
  fail failed failure fix idle inFlight inferred interrupted kind lead_failed agent_failed lint main max_rounds mismatch n/a no none npm old partial pass passed pending recorded reference
  rejected rounds rounds-stop solo source task team test tidy timeout types unclassified unknown unreadableState unverified verify-v1 verify-v2 version-changed waiting wake_limit yes`),
  "both versions recoverable", "reviewed version only", "not recoverable", "run state", "report backup", "independent review",
  "reviewed text has no end marker", "first kept copy had no end marker", "completed-run outcome in the decision log", "this text", "logged text", "other text", "full tests", "named test", "No test files found",
  "not measurable: no approved proposal, no tidy receipt, one observation per input",
  "claude-code/claude-sonnet-5-6", "codex/gpt-6.2-sol", "codex/gpt-6.3-astra",
  // Fields of an `eval tasks` record that a repeated comparison can name.
  ...words("attempts delivery elapsedMs endReason fallbacks gate gateReason interrupted learning mode modelCoverageComplete outcome reopens review reviewTokens runtimes sentBack stages tokens verification"),
]);
const HEADING = "(?:" + HEADINGS.join("|") + "|other-\\d+)";
const PATTERNS = [
  /^P\d\d(?:-[RN]\d\d|\/(?:runs|shared|project\.yaml|tidy-promoted|proposals|other))?$/, /^P\d\dR\d\d$/, /^D\d\d$/, /^other-\d+$/, /^\d+\/\d+$/, /^\d{4}-\d\d-\d\d$/,
  /^(?:[a-f0-9]{12}|[a-f0-9]{40}|[a-f0-9]{64})$/, /^sha512-[A-Za-z0-9+/]{86}==$/, /^v?\d+\.\d+\.\d+$/, /^\d+ errors?, \d+ warnings?$/,
  /^(?:\d+ (?:passed|failed|skipped)(?: \| )?)+ \(\d+\)$/, new RegExp("^" + HEADING + " -> " + HEADING + "$"),
];

export const knownKey = (key) => KEYS.has(key) || /^(?:tasks|solo):[\w.[\]<>-]+$/.test(key) && key.slice(key.indexOf(":") + 1).split(/\.|(?=\[\])/).every((part) => part === "[]" || part === "<runtime>" || KEYS.has(part));
export const knownValue = (text) => VALUES.has(text) || PATTERNS.some((p) => p.test(text));
