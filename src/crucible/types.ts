// Pure TypeScript domain types for Alchm Crucible.
// Intentionally free of node:* imports so both browser UI (tsconfig.app.json)
// and CLI / Vite server runtime (tsconfig.node.json) can import type cleanly.

export type CrucibleSeverity = 'critical' | 'high' | 'medium' | 'low' | 'info';

export interface PortListenerInfo {
  port: number;
  pids: number[];
  occupied: boolean;
  killed: boolean;
}

export type GhostFileReason =
  | 'finder_duplicate_suffix'
  | 'deleted_git_history_exact_blob'
  | 'deleted_git_history_path';

export interface GhostFileCandidate {
  file: string;
  reason: GhostFileReason;
  matchedCommit?: string;
  matchedBlob?: string;
  localBlob?: string;
}

export interface WorktreeEntry {
  path: string;
  head: string;
  branch: string;
  isMain: boolean;
  isOutsideDesktop: boolean;
}

export interface StackDiscovery {
  packageManager: 'bun' | 'pnpm' | 'npm' | 'yarn' | 'unknown';
  hasPackageJson: boolean;
  hasNodeModules?: boolean;
  hasDeclaredDependencies?: boolean;
  packageName: string | null;
  lockfiles: string[];
  tsconfigFiles: string[];
  tsconfigReferences: string[];
  eslintConfigs: string[];
  linterKind?: 'eslint' | 'biome' | 'oxlint' | 'none';
  linterConfigs?: string[];
  frameworkLabel?: string;
  totalRepoFiles?: number;
  hasCargoToml: boolean;
  hasPyprojectToml: boolean;
  migrationDirs: string[];
  nextRouteCount: number;
  nextPageCount: number;
  viteHtmlEntries: string[];
  verificationScripts: Record<string, string>;
}

export interface IntakeSnapshot {
  repoPath: string;
  repoName: string;
  gitRoot: string | null;
  primaryRepoRoot?: string | null;
  canonicalBaseBranch?: string;
  isLinkedWorktree?: boolean;
  branch: string;
  defaultBaseRef: string;
  headSha: string;
  isOnDesktop: boolean;
  dirtyTrackedFiles: string[];
  untrackedSourceFiles: string[];
  ghostCandidates: GhostFileCandidate[];
  datalessFiles: string[];
  worktrees: WorktreeEntry[];
  ports: PortListenerInfo[];
  stack: StackDiscovery;
  scannedAt: string;
}

export interface SplitCounter {
  total: number;
  production: number;
  test: number;
}

export interface HotspotEntry {
  file: string;
  count: number;
  isTest: boolean;
  sampleLine: number;
  sampleSnippet: string;
}

export interface AssertionSite {
  file: string;
  line: number;
  column: number;
  kind: 'asAny' | 'asUnknownAs' | 'singleAs' | 'asConst' | 'nonNullBang';
  isTest: boolean;
  snippet: string;
}

export interface FileAssertionsSummary {
  file: string;
  isTest: boolean;
  asAny: number;
  asUnknownAs: number;
  singleAs: number;
  asConst: number;
  nonNullBang: number;
  sites: AssertionSite[];
}

export interface AssertionsScanResult {
  filesScanned: number;
  productionFilesScanned: number;
  asAny: SplitCounter;
  asUnknownAs: SplitCounter;
  singleAs: SplitCounter;
  asConst: SplitCounter;
  nonNullBang: SplitCounter;
  totalAssertionSites: SplitCounter;
  hotspots: HotspotEntry[];
}

export type WireBoundaryViolationKind =
  | 'bare_response_json_cast'
  | 'json_parse_cast'
  | 'unvalidated_request_body';

export interface WireBoundaryViolation {
  file: string;
  line: number;
  column: number;
  kind: WireBoundaryViolationKind;
  isTest: boolean;
  snippet: string;
}

export interface WireBoundaryScanResult {
  filesScanned: number;
  wireJsonCasts: SplitCounter;
  jsonParseCasts: SplitCounter;
  bareJsonCasts: SplitCounter;
  unvalidatedRequestBodies: SplitCounter;
  violations: WireBoundaryViolation[];
  hotspots: HotspotEntry[];
}

export interface DeadModuleScanResult {
  filesIndexed: number;
  entrySeedsCount: number;
  deadCount: number;
  deadModules: string[];
}

export interface MigrationCollisionResult {
  migrationDir: string | null;
  totalFiles: number;
  duplicatePrefixes: Array<{ prefix: string; files: string[] }>;
}

export interface BundleChunkStat {
  file: string;
  bytes: number;
}

export interface ToolchainScanResult {
  skipped: boolean;
  skipReason?: 'flag' | 'dependencies_not_installed' | null;
  linterKind?: 'eslint' | 'biome' | 'oxlint' | 'none';
  linterConfigured?: boolean;
  tsc: {
    ran: boolean;
    timedOut: boolean;
    projectsChecked: string[];
    totalErrors: number;
    byCode: Record<string, number>;
    sampleErrors: string[];
  };
  eslint: {
    ran: boolean;
    timedOut: boolean;
    totalErrors: number;
    totalWarnings: number;
    byRule: Record<string, number>;
  };
  migrations: MigrationCollisionResult;
  bundle: {
    distPresent: boolean;
    buildRan: boolean;
    buildPassed: boolean | null;
    totalBytes: number;
    largestChunks: BundleChunkStat[];
  };
}

export type DiffViolationKind =
  | 'asAny'
  | 'asUnknownAs'
  | 'singleAs'
  | 'nonNullBang'
  | 'bare_response_json_cast'
  | 'json_parse_cast'
  | 'untrackedSource';

export interface DiffViolation {
  file: string;
  kind: DiffViolationKind;
  line: number;
  column: number;
  delta: number;
  snippet: string;
}

export interface DiffGuardResult {
  baseRef: string;
  baseCommit: string;
  filesChanged: number;
  passed: boolean;
  totalAddedViolations: number;
  violations: DiffViolation[];
}

export interface WitnessCheckDetail {
  scanner: 'assertions' | 'wireBoundary' | 'deadModule' | 'diffGuard' | 'handoffDrift';
  passed: boolean;
  negativeControlCaught: boolean;
  positiveControlClean: boolean;
  detail: string;
}

export interface WitnessSuiteResult {
  passed: boolean;
  durationMs: number;
  checks: WitnessCheckDetail[];
}

export interface CrucibleMetricsPayload {
  asAnyProduction: number;
  asAnyTest: number;
  asUnknownAsProduction: number;
  asUnknownAsTest: number;
  singleAsProduction: number;
  singleAsTest: number;
  asConstInfo: number;
  nonNullBangProduction: number;
  nonNullBangTest: number;
  wireJsonCastsProduction: number;
  wireJsonCastsTest: number;
  jsonParseCastsProduction: number;
  jsonParseCastsTest: number;
  unvalidatedRequestBodies: number;
  deadModules: number;
  untrackedSourceFiles: number;
  migrationCollisions: number;
  tscErrors: number;
  tscErrorsByCode: Record<string, number>;
  eslintErrors: number;
  eslintWarnings: number;
  eslintByRule: Record<string, number>;
}

export interface HealthBreakdown {
  overall: number;
  typeSafety: number;
  lintHygiene: number;
  boundarySafety: number;
  architecture: number;
  gitReadiness: number;
}

export interface CrucibleBaselineArtifact {
  schemaVersion: 1;
  engine: 'alchm-crucible';
  repoName: string;
  headSha: string;
  branch: string;
  updatedAt: string;
  sealSha256: string;
  health: HealthBreakdown;
  metrics: CrucibleMetricsPayload;
  zeroGates: string[];
}

export interface MetricDelta {
  metric: string;
  baseline: number;
  current: number;
  delta: number;
  status: 'improved' | 'unchanged' | 'regressed';
}

export interface LiveScanReport {
  intake: IntakeSnapshot;
  assertions: AssertionsScanResult;
  wireBoundary: WireBoundaryScanResult;
  deadModules: DeadModuleScanResult;
  toolchain: ToolchainScanResult;
  diffGuard: DiffGuardResult;
  witnesses: WitnessSuiteResult;
  metrics: CrucibleMetricsPayload;
  health: HealthBreakdown;
  durationMs: number;
}

export interface RatchetVerifyReport {
  passed: boolean;
  baselinePath: string;
  baselineExists: boolean;
  sealValid: boolean;
  expectedSeal: string | null;
  actualSeal: string | null;
  regressions: MetricDelta[];
  improvements: MetricDelta[];
  unchanged: MetricDelta[];
  graduatedZeroGates: string[];
  handoffDrift: HandoffVerifyResult | null;
  live: LiveScanReport;
}

export interface RatchetLockResult {
  written: boolean;
  reason: string;
  baselinePath: string;
  previousSeal: string | null;
  newSeal: string | null;
  improvements: MetricDelta[];
  regressions: MetricDelta[];
  graduatedZeroGates: string[];
  baseline: CrucibleBaselineArtifact | null;
}

export type HandoffIssueKind =
  | 'MISSING_FILE'
  | 'MALFORMED_XML'
  | 'MISSING_ATTRIBUTE'
  | 'MISSING_SECTION'
  | 'STALE_PATH'
  | 'SEAL_DRIFT'
  | 'METRIC_DRIFT'
  | 'HEAD_DRIFT'
  | 'ARCHIVE_TAMPERED'
  | 'SEMANTIC_MISMATCH'
  | 'SEMANTIC_ESCALATE'
  | 'SEMANTIC_UNAVAILABLE';

export type SemanticHandoffVerdict =
  | 'PASS'
  | 'FAIL'
  | 'ESCALATE'
  | 'FAIL_CLOSED'
  | 'SKIPPED_DETERMINISTIC_FAIL';

export type HandoffFidelityChoice =
  | 'faithful_and_complete'
  | 'minor_omission_non_blocking'
  | 'material_mismatch_or_unverified';

export interface SemanticHandoffDefectProbabilities {
  overclaims_completed_work: number;
  unsubstantiated_verification_claim: number;
  undisclosed_scope_drift: number;
  omits_active_regression_or_blocker: number;
}

export interface JevDiffManifestEntry {
  file: string;
  in_windows: number[];
  added_lines: number;
  deleted_lines: number;
  touched_symbols: string[];
}

export interface SemanticHandoffWindowSummary {
  windowIndex: number;
  files: string[];
  stateChars: number;
  handoffFidelity: HandoffFidelityChoice;
  materialMismatchProb: number;
  safeForBlindPickup: number;
  defects: SemanticHandoffDefectProbabilities;
}

export interface SemanticHandoffAuditArtifact {
  verdict: SemanticHandoffVerdict;
  model: string;
  executionStatus: 'ok' | 'skipped' | 'no-credentials' | 'auth-error' | 'runner-error';
  durationMs: number;
  diffScope: string;
  diffTruncated: boolean;
  stateChars: number;
  windowCount?: number;
  windowSummaries?: SemanticHandoffWindowSummary[];
  blockerTags: string[];
  uncertainTags: string[];
  defects: SemanticHandoffDefectProbabilities | null;
  handoffFidelity: HandoffFidelityChoice | null;
  handoffFidelityProbabilities: Record<string, number> | null;
  safeForBlindPickup: number | null;
  summary: string;
  runDir: string | null;
  error?: string;
}

export interface HandoffVerifyIssue {
  kind: HandoffIssueKind;
  severity: 'error' | 'warning';
  message: string;
  ref?: string;
}

export interface HandoffVerifyResult {
  passed: boolean;
  path: string;
  version: string | null;
  date: string | null;
  embeddedSeal: string | null;
  embeddedHead: string | null;
  issues: HandoffVerifyIssue[];
  semantic?: SemanticHandoffAuditArtifact;
}

export interface CompletedTrackInput {
  id: string;
  name: string;
  items: string[];
}

export interface CompileHandoffOptions {
  repoPath: string;
  intake: IntakeSnapshot;
  baseline: CrucibleBaselineArtifact;
  assertions?: AssertionsScanResult;
  wireBoundary?: WireBoundaryScanResult;
  deadModules?: DeadModuleScanResult;
  existingHandoffPath?: string;
  completedTrackToAppend?: CompletedTrackInput;
  crossCheckFindings?: AdversarialFinding[];
  versionOverride?: string;
  dateOverride?: string;
  dryRun?: boolean;
}

export interface ColdArchivePreview {
  dryRun: true;
  repoName: string;
  baseBranch: string;
  handoffPath: string;
  archivePath: string;
  beforeBytes: number;
  afterBytes: number;
  archiveBytes: number;
  savedBytes: number;
  savedPercent: number;
  beforeTokensApprox: number;
  afterTokensApprox: number;
  savedTokensApprox: number;
  totalTracks: number;
  archivedTrackCount: number;
  inlineTrackCount: number;
  previewXml: string;
}

export type RunnerKind = 'cli' | 'http' | 'local';
export type RunnerProvider =
  | 'anthropic'
  | 'openai'
  | 'google'
  | 'openrouter'
  | 'typesafe'
  | 'codex'
  | 'local';

export interface DiscoveredModelRunner {
  id: string; // provider:model canonical identity
  provider: RunnerProvider;
  model: string;
  kind: RunnerKind;
  label: string;
  available: boolean;
  authenticated: boolean;
  reason: string;
  estimatedCostUsdPerRun: number;
  timeoutMs: number;
  circuitState: 'closed' | 'half_open' | 'open';
}

export type ReviewVerdict = 'APPROVE_AND_RATCHET' | 'REQUEST_CHANGES' | 'ESCALATE';

export type CrossCheckExecutionStatus =
  | 'ok'
  | 'local-only'
  | 'no-credentials'
  | 'auth-error'
  | 'runner-error';

export interface AdversarialFinding {
  severity: CrucibleSeverity;
  file: string;
  line: number;
  title: string;
  proof: string;
  minimalFix: string;
  sourceModel?: string;
}

export interface ReviewAxesScores {
  specConformance: number;
  securityAndEdgeCases: number;
  typeAndBoundarySafety: number;
  regressionRisk: number;
}

export interface AdversarialReviewResult {
  runnerId: string;
  verdict: ReviewVerdict;
  confidence: number;
  axes: ReviewAxesScores;
  blockingFindings: AdversarialFinding[];
  nonBlockingNotes: string[];
  durationMs: number;
  rawSummary: string;
  error?: string;
  errorKind?: 'auth' | 'execution' | 'parse';
  needsTier2Council?: boolean;
  tier1Judgments?: Record<string, number | string>;
  requestPayload?: unknown;
  rawResponsePayload?: unknown;
}

export interface BlindVerifierPayload {
  repoName: string;
  baseRef: string;
  baseCommit: string;
  gitDiff: string;
  gitDiffTruncated?: boolean;
  fullOrderedGitDiff?: string;
  fullGitDiffTruncated?: boolean;
  touchedFilesContext: Array<{ file: string; snippet: string }>;
  hardInvariantsXml: string;
  rawGateOutputs: Array<{ gate: string; exitCode: number; stdout: string; stderr: string }>;
}

export interface PlanCrossCheckResult {
  drafterId: string;
  criticId: string;
  targetObjective: string;
  draftXml: string;
  critiqueFindings: AdversarialFinding[];
  reconciledPromptXml: string;
}

export interface CrossCheckConsensusArtifact {
  runId: string;
  mode: 'review' | 'plan';
  repoPath: string;
  createdAt: string;
  builderModelId: string;
  verifierModelIds: string[];
  blindPayloadVerified: boolean;
  selfReviewAllowed: boolean;
  executionStatus?: CrossCheckExecutionStatus;
  consensusVerdict: ReviewVerdict;
  confidence: number;
  gatesPassed: boolean;
  blockingFindings: AdversarialFinding[];
  nonBlockingNotes: string[];
  reviews: AdversarialReviewResult[];
  planCheck?: PlanCrossCheckResult;
  riskAssessment?: DiffRiskAssessment;
  ratchetApplied: boolean;
  verdictPath: string;
  reportPath: string;
}

export interface RegisteredWorkspace {
  name: string;
  path: string;
  exists: boolean;
  source: 'builtin' | 'registered';
}

export interface RiskPolicyConfig {
  schemaVersion: 1;
  maxLowRiskLines: number;
  highRiskGlobs: string[];
  highRiskDiffPatterns: string[];
}

export interface DeadModulesConfig {
  entryGlobs: string[];
  excludeGlobs: string[];
}

export interface MigrationsConfig {
  uniquePrefixFloor: number | null;
  legacyAllowlist: string[];
  frozenPreFloorCount: number | null;
}

export interface CrucibleRepoConfig extends RiskPolicyConfig {
  deadModules: DeadModulesConfig;
  migrations: MigrationsConfig;
}

export interface DiffRiskAssessment {
  changedLineCount: number;
  maxLowRiskLines: number;
  matchedFiles: string[];
  matchedSignals: string[];
  requiresExternalCouncil: boolean;
  reasons: string[];
}

export type BriefCandidateRole =
  | 'primary_edit_target'
  | 'load_bearing_contract_or_caller'
  | 'verification_or_test_harness'
  | 'noise_or_tangential';

export type SemanticBriefBucket =
  | 'edit_targets'
  | 'contracts_and_invariants'
  | 'verification_targets'
  | 'pruned_noise';

export type SemanticBriefExecutionStatus =
  | 'ok'
  | 'no-task-intent'
  | 'no-candidates'
  | 'no-credentials'
  | 'auth-error'
  | 'runner-error';

export type BriefTaskIntentSource =
  | 'explicit_flag'
  | 'handoff_objective'
  | 'working_tree';

export interface BriefCandidateCard {
  id: string;
  path: string;
  lineCount: number;
  fileClass: 'production' | 'test_or_script' | 'config_or_doc';
  deterministicScore: number;
  recallSignals: string[];
  exportedSymbols: string[];
  directImports: string[];
  directCallers: string[];
  headerSummary: string;
  diffPreview: string;
}

export interface RankedBriefCandidate {
  id: string;
  path: string;
  bucket: SemanticBriefBucket;
  dominantRole: BriefCandidateRole;
  utilityScore: number;
  deterministicScore: number;
  probabilities: Record<BriefCandidateRole, number>;
  recallSignals: string[];
  exportedSymbols: string[];
}

export interface SemanticBriefRankingArtifact {
  passed: boolean;
  executionStatus: SemanticBriefExecutionStatus;
  model: string;
  durationMs: number;
  taskIntent: string;
  taskIntentSource: BriefTaskIntentSource;
  stateChars: number;
  shortlistedCount: number;
  survivingCount: number;
  prunedCount: number;
  contextSufficientForSafeStart: number | null;
  contextGap: boolean;
  contextGapReasons: string[];
  editTargets: RankedBriefCandidate[];
  contractsAndInvariants: RankedBriefCandidate[];
  verificationTargets: RankedBriefCandidate[];
  prunedNoise: RankedBriefCandidate[];
  runDir: string | null;
  error?: string;
}

export interface TaskBriefResult {
  taskId: string | null;
  objectiveName: string | null;
  estimatedTokens: number;
  maxTokens: number;
  hotspotFiles: string[];
  xml: string;
  semantic?: SemanticBriefRankingArtifact;
}

// ---- Crucible v1.1: Tree-Hash Receipts, Agent Output, Check & Seal ----

export type TreeKind = 'clean_head' | 'dirty_worktree';

export interface WorkspaceTreeState {
  headSha: string;
  worktreeDiffSha256: string;
  stagedDiffSha256: string;
  untrackedContentSha256: string;
  untrackedFiles: string[];
  baselineSeal: string;
  treeKind: TreeKind;
  isCleanHead: boolean;
  treeHash: string;
}

export interface VerifyReceiptRecord {
  schemaVersion: 1;
  treeKind: TreeKind;
  tier: 'check' | 'full';
  treeHash: string;
  headSha: string;
  baselineSeal: string;
  passed: true;
  healthOverall: number;
  eslintWarnings: number;
  baselineWarnings: number;
  diffViolations: number;
  verifiedAt: string;
}

export interface VerifyReceiptStore {
  schemaVersion: 1;
  cleanHead?: VerifyReceiptRecord;
  dirtyWorktree?: VerifyReceiptRecord;
}

export interface FormattedViolation {
  file: string;
  line: number;
  kind: string;
  message: string;
}

export interface CrucibleCheckReport {
  passed: boolean;
  cached: boolean;
  mode: 'docs_only' | 'code_diff' | 'clean';
  deadModulesSkipped: boolean;
  durationMs: number;
  treeState: WorkspaceTreeState;
  healthOverall: number;
  baselineSeal: string | null;
  eslintErrors: number;
  eslintWarnings: number;
  baselineWarnings: number;
  tscErrors: number;
  diffViolations: number;
  regressions: MetricDelta[];
  violations: FormattedViolation[];
}

export interface CrucibleSealReport {
  passed: boolean;
  usedCleanReceipt: boolean;
  ratchetWritten: boolean;
  handoffCompiled: boolean;
  receiptKind: TreeKind;
  durationMs: number;
  healthOverall: number;
  sealSha256: string | null;
  eslintWarnings: number;
  baselineWarnings: number;
  diffViolations: number;
  regressions: MetricDelta[];
  improvements: MetricDelta[];
  graduatedZeroGates: string[];
  violations: FormattedViolation[];
}

// ---- Crucible Public v0.1.0: Cold-Start Diagnostics, Prescriptions & Ecosystem Sync ----

export type FixTopic = 'boundaries' | 'dead' | 'types' | 'hygiene' | 'init';

export interface ColdStartRiskItem {
  severity: 'critical' | 'warning' | 'ok';
  count: number;
  label: string;
  detail: string;
  sampleLocation: string | null;
}

export interface ColdStartPrescription {
  rank: number;
  topic: FixTopic;
  pointsGain: number;
  impactBadge: string;
  summary: string;
  command: string;
}

export interface ContextBloatSummary {
  promptFiles: string[];
  totalBytes: number;
  estimatedTokens: number;
  unarchivedTracks: number;
  hasCrucibleBaseline: boolean;
  bloated: boolean;
  potentialSavedTokens: number;
}

export interface ColdStartDiagnosticReport {
  version: string;
  repoName: string;
  stackSummary: string;
  totalFiles: number;
  dependenciesInstalled: boolean;
  linterConfigured: boolean;
  linterKind: string;
  health: HealthBreakdown;
  contextBloat: ContextBloatSummary;
  risks: ColdStartRiskItem[];
  prescriptions: ColdStartPrescription[];
  blockingCount: number;
  durationMs: number;
}

export interface LocalSavingsSummary {
  totalSessions: number;
  receiptHits: number;
  estimatedTokensSaved: number;
  wallTimeSavedMs: number;
}

export interface CloudCredentials {
  schemaVersion: 1;
  hubUrl: string;
  token: string;
  operatorLabel: string;
  deviceCode: string;
  linkedAt: string;
}

export interface TelemetryMetadataSnapshot {
  repoName: string;
  branch: string;
  headSha: string;
  sealSha256: string;
  health: HealthBreakdown;
  metrics: CrucibleMetricsPayload;
  zeroGates: string[];
  savings: LocalSavingsSummary;
  syncedAt: string;
}
