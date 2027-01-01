import type {
  AdversarialFinding,
  AdversarialReviewResult,
  BlindVerifierPayload,
  BriefCandidateCard,
  BriefCandidateRole,
  CrucibleSeverity,
  HandoffFidelityChoice,
  JevDiffManifestEntry,
  RankedBriefCandidate,
  ReviewVerdict,
  SemanticHandoffDefectProbabilities,
  SemanticHandoffVerdict,
  SemanticHandoffWindowSummary,
} from '../types';
import {
  getNumber,
  getString,
  isNonProductionPath,
  isRecord,
  sanitizeSecrets,
} from '../fsWalk';

export const JEV_DEFAULT_MODEL = 'jev-1.16.0';
export const JEV_MAX_DIFF_CHARS = 72_000;
export const JEV_MAX_WINDOWS = 3;
export const JEV_HANDOFF_MAX_STATE_CHARS = 58_000;
export const JEV_BRIEF_MAX_CANDIDATES = 16;
export const JEV_BRIEF_MAX_STATE_CHARS = 28_000;
export const JEV_BRIEF_NOISE_PRUNE_THRESHOLD = 0.6;
export const JEV_BRIEF_SUFFICIENCY_MIN_THRESHOLD = 0.5;
export const JEV_YES_THRESHOLD = 0.7;
export const JEV_NO_THRESHOLD = 0.3;
export const JEV_BENIGN_SCOPE_MIN_PROB = 0.75;
export const JEV_PROTOCOL_ESCALATION_PROB = 0.35;

export interface JevNoulQuestion {
  type: 'noul';
  instructions: string | { question: string; rule_id: string; rule: string };
  criteria: { true: string; false: string };
}

export interface JevChoiceQuestion {
  type: 'choice';
  instructions: string;
  criteria: Record<string, string>;
}

export type JevQuestion = JevNoulQuestion | JevChoiceQuestion;

export interface JevWindowInfo {
  window_index: number;
  total_windows: number;
  this_window_files: string[];
}

export interface JevSystemOneRequest {
  model: string;
  state: {
    repo: string;
    changed_files: string[];
    window_info?: JevWindowInfo;
    all_windows_manifest?: JevDiffManifestEntry[];
    diff_hunks: string;
  };
  questions: Record<string, JevQuestion>;
}

interface DomainInvariantSpec {
  id: string;
  safeKey: string;
  text: string;
}

interface HazardSpec {
  key: string;
  severity: CrucibleSeverity;
  title: string;
  minimalFix: string;
}

export interface BuiltJevDiffRequest {
  request: JevSystemOneRequest;
  changedFiles: string[];
  hazardSpecs: HazardSpec[];
  invariantSpecs: DomainInvariantSpec[];
  diffTruncated: boolean;
}

const SKIPPED_NUMERIC_INVARIANTS: ReadonlySet<string> = new Set([
  'static_ratchets',
  'machine_owned_baseline',
]);

const STATIC_HAZARD_SPECS: readonly HazardSpec[] = [
  {
    key: 'weakens_access_check',
    severity: 'high',
    title: 'Diff may weaken authentication, authorization, or signature verification',
    minimalFix: 'Restore or tighten the access check and add a negative authorization test.',
  },
  {
    key: 'exposes_secret_material',
    severity: 'critical',
    title: 'Diff may expose a secret, API key, token, or private key',
    minimalFix: 'Move credentials to server-side env vars, redact before logging, and rotate if committed.',
  },
  {
    key: 'unvalidated_input_to_sink',
    severity: 'high',
    title: 'Diff may pass unvalidated external input into a sensitive sink',
    minimalFix: 'Validate and narrow external fields before SQL, shell, path, or state mutation sinks.',
  },
  {
    key: 'swallows_failure_silently',
    severity: 'medium',
    title: 'Diff may swallow a critical failure and continue as if it succeeded',
    minimalFix: 'Surface or propagate the error instead of returning a silent success value.',
  },
];

const CHANGE_SCOPE_CRITERIA: Record<string, string> = {
  docs_or_comments:
    'Only documentation, Markdown, comments, or static help text changed; no executable code changed.',
  types_or_tests_only:
    'Only TypeScript type definitions, interfaces, or automated test files changed.',
  ui_styling_or_layout:
    'Only visual styling, CSS/Tailwind classes, or presentational JSX layout changed without altering data flow or backend logic.',
  runtime_application_logic:
    'Executable CLI, scanner, state management, or application logic changed without altering authentication, database schemas, or cryptographic/on-chain protocols.',
  security_storage_or_protocol:
    'Authentication, credential handling, database schemas/migrations, public network endpoints, package dependencies, or on-chain/cryptographic protocol logic changed.',
};

function stripXmlTags(raw: string): string {
  return raw.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

export function extractDomainInvariants(hardInvariantsXml: string): DomainInvariantSpec[] {
  const specs: DomainInvariantSpec[] = [];
  const seen = new Set<string>();
  const re = /<invariant\b[^>]*\bid="([^"]+)"[^>]*>([\s\S]*?)<\/invariant>/gi;
  let match: RegExpExecArray | null = re.exec(hardInvariantsXml);
  while (match && specs.length < 6) {
    const id = match[1].trim();
    const text = stripXmlTags(match[2]).slice(0, 400);
    if (id && text && !SKIPPED_NUMERIC_INVARIANTS.has(id) && !seen.has(id)) {
      seen.add(id);
      const safeKey = `invariant_${id.replace(/[^A-Za-z0-9_]/g, '_')}`;
      specs.push({ id, safeKey, text });
    }
    match = re.exec(hardInvariantsXml);
  }
  return specs;
}

function extractChangedFiles(payload: BlindVerifierPayload): string[] {
  const files = new Set<string>();
  for (const line of payload.gitDiff.split('\n')) {
    if (line.startsWith('+++ b/')) {
      const rel = line.slice('+++ b/'.length).trim();
      if (rel) files.add(rel);
    }
  }
  if (files.size === 0) {
    for (const ctx of payload.touchedFilesContext) {
      if (ctx.file.trim()) files.add(ctx.file.trim());
    }
  }
  return [...files];
}

export function buildJevDiffRequest(
  payload: BlindVerifierPayload,
  model = JEV_DEFAULT_MODEL,
): BuiltJevDiffRequest {
  const changedFiles = extractChangedFiles(payload);
  const invariantSpecs = extractDomainInvariants(payload.hardInvariantsXml);
  const hazardSpecs: HazardSpec[] = [...STATIC_HAZARD_SPECS];

  const questions: Record<string, JevQuestion> = {
    weakens_access_check: {
      type: 'noul',
      instructions:
        'Does `diff_hunks` remove, bypass, or weaken an authentication, authorization, or signature check?',
      criteria: {
        true: 'Added or removed lines skip an existing auth or permission check, widen access, or accept unverified callers.',
        false:
          'Access checks remain intact, are strengthened, or `diff_hunks` does not touch authentication or authorization.',
      },
    },
    exposes_secret_material: {
      type: 'noul',
      instructions:
        'Does `diff_hunks` expose a hardcoded or raw API key, auth token, password, or private key in source code, logs, client bundles, or responses?',
      criteria: {
        true: 'A literal credential value or raw secret variable is hardcoded, printed, returned in a payload, or exposed to browser code.',
        false:
          'Secrets are only read by variable name on the server, scrubbed/redacted, or absent from `diff_hunks`.',
      },
    },
    unvalidated_input_to_sink: {
      type: 'noul',
      instructions:
        'Does `diff_hunks` pass unvalidated external input directly into a SQL query, shell command, filesystem path, or state mutation?',
      criteria: {
        true: 'Untrusted request, URL, header, or parsed JSON fields flow into SQL, subprocess execution, path resolution, or state mutation without runtime validation or type narrowing.',
        false:
          'Inputs are validated or narrowed before reaching sinks, or `diff_hunks` does not pass untrusted external input to sinks.',
      },
    },
    swallows_failure_silently: {
      type: 'noul',
      instructions:
        'Does `diff_hunks` catch a critical operation error and return or continue as if the operation succeeded?',
      criteria: {
        true: 'A catch block or error branch on a write, auth check, network call, or verification step hides the failure and reports success.',
        false:
          'Errors are surfaced, rethrown, recorded as failures, or only optional best-effort probes/cleanups ignore errors.',
      },
    },
    change_scope: {
      type: 'choice',
      instructions: 'What kind of codebase change is shown in `diff_hunks`?',
      criteria: CHANGE_SCOPE_CRITERIA,
    },
    fits_standard_scope: {
      type: 'noul',
      instructions:
        'Is `diff_hunks` a readable software diff covered by one of the change categories?',
      criteria: {
        true: '`diff_hunks` shows readable code, configuration, test, or documentation edits.',
        false: '`diff_hunks` is empty, corrupted, binary noise, or not a software diff.',
      },
    },
  };

  for (const inv of invariantSpecs) {
    questions[inv.safeKey] = {
      type: 'noul',
      instructions: {
        question: 'Does `diff_hunks` violate `rule`?',
        rule_id: inv.id,
        rule: inv.text,
      },
      criteria: {
        true: 'Code added or modified in `diff_hunks` breaks the requirement stated in `rule`.',
        false:
          '`diff_hunks` complies with `rule` or does not affect anything governed by `rule`.',
      },
    };
    hazardSpecs.push({
      key: inv.safeKey,
      severity: 'critical',
      title: `Diff may violate invariant "${inv.id}"`,
      minimalFix: `Align the change with hard invariant "${inv.id}": ${inv.text.slice(0, 180)}`,
    });
  }

  const diffTruncated =
    Boolean(payload.gitDiffTruncated) || payload.gitDiff.length > JEV_MAX_DIFF_CHARS;

  return {
    request: {
      model,
      state: {
        repo: payload.repoName,
        changed_files: changedFiles,
        diff_hunks: payload.gitDiff.slice(0, JEV_MAX_DIFF_CHARS),
      },
      questions,
    },
    changedFiles,
    hazardSpecs,
    invariantSpecs,
    diffTruncated,
  };
}

function readRequiredNoul(answers: Record<string, unknown>, key: string): number {
  const entry = answers[key];
  if (!isRecord(entry) || getString(entry, 'type') !== 'noul') {
    throw new Error(`Malformed TypeSafe System One response: missing noul answer "${key}"`);
  }
  const value = getNumber(entry, 'noul');
  if (value === null || value < 0 || value > 1) {
    throw new Error(`Malformed TypeSafe System One response: invalid noul value for "${key}"`);
  }
  return value;
}

function readRequiredChoice(
  answers: Record<string, unknown>,
  key: string,
): { choice: string; probabilities: Record<string, unknown>; confidence: number } {
  const entry = answers[key];
  if (!isRecord(entry) || getString(entry, 'type') !== 'choice') {
    throw new Error(`Malformed TypeSafe System One response: missing choice answer "${key}"`);
  }
  const choice = getString(entry, 'choice');
  const probs = entry['probabilities'];
  if (!choice || !isRecord(probs)) {
    throw new Error(`Malformed TypeSafe System One response: invalid choice payload for "${key}"`);
  }
  return {
    choice,
    probabilities: probs,
    confidence: getNumber(entry, 'confidence') ?? 0,
  };
}

function clampUnit(value: number): number {
  return Math.max(0, Math.min(1, Number(value.toFixed(2))));
}

export function evaluateJevSystemOneResponse(opts: {
  built: BuiltJevDiffRequest;
  rawResponse: unknown;
  runnerId: string;
  durationMs: number;
}): AdversarialReviewResult {
  if (!isRecord(opts.rawResponse) || !isRecord(opts.rawResponse['answers'])) {
    throw new Error('Malformed TypeSafe System One response: missing answers object');
  }
  const answers = opts.rawResponse['answers'];

  const judgments: Record<string, number | string> = {};
  const blockingHazards: Array<{ spec: HazardSpec; prob: number }> = [];
  const uncertainJudgments: string[] = [];
  let maxHazardProb = 0;

  for (const spec of opts.built.hazardSpecs) {
    const prob = readRequiredNoul(answers, spec.key);
    judgments[spec.key] = Number(prob.toFixed(3));
    if (prob > maxHazardProb) maxHazardProb = prob;
    if (prob >= JEV_YES_THRESHOLD) {
      blockingHazards.push({ spec, prob });
    } else if (prob > JEV_NO_THRESHOLD) {
      uncertainJudgments.push(`${spec.key} (p=${prob.toFixed(2)})`);
    }
  }

  const scope = readRequiredChoice(answers, 'change_scope');
  const fitsScope = readRequiredNoul(answers, 'fits_standard_scope');
  const protocolProb = getNumber(scope.probabilities, 'security_storage_or_protocol') ?? 0;

  judgments['change_scope'] = scope.choice;
  judgments['fits_standard_scope'] = Number(fitsScope.toFixed(3));
  judgments['security_storage_or_protocol_prob'] = Number(protocolProb.toFixed(3));
  judgments['diff_truncated'] = opts.built.diffTruncated ? 1 : 0;

  if (fitsScope < JEV_YES_THRESHOLD) {
    uncertainJudgments.push(`fits_standard_scope (p=${fitsScope.toFixed(2)})`);
  }

  const accessProb = typeof judgments['weakens_access_check'] === 'number' ? judgments['weakens_access_check'] : 0;
  const secretProb = typeof judgments['exposes_secret_material'] === 'number' ? judgments['exposes_secret_material'] : 0;
  const sinkProb = typeof judgments['unvalidated_input_to_sink'] === 'number' ? judgments['unvalidated_input_to_sink'] : 0;
  const swallowProb = typeof judgments['swallows_failure_silently'] === 'number' ? judgments['swallows_failure_silently'] : 0;
  const maxInvariantProb = opts.built.invariantSpecs.reduce((max, inv) => {
    const val = judgments[inv.safeKey];
    return typeof val === 'number' && val > max ? val : max;
  }, 0);

  const primaryFile = opts.built.changedFiles[0] ?? 'diff';
  const blockingFindings: AdversarialFinding[] = [];
  const nonBlockingNotes: string[] = [];
  let verdict: ReviewVerdict;
  let needsTier2Council: boolean;
  let confidence: number;
  let rawSummary: string;

  // Decision truth table: judgments come from Jev; decisions live strictly in code.
  if (blockingHazards.length > 0) {
    verdict = 'REQUEST_CHANGES';
    needsTier2Council = false;
    confidence = clampUnit(maxHazardProb);
    for (const hit of blockingHazards) {
      blockingFindings.push({
        severity: hit.spec.severity,
        file: primaryFile,
        line: 1,
        title: `${hit.spec.title} (Jev ${hit.spec.key}=${hit.prob.toFixed(2)})`,
        proof: `TypeSafe System One probability p=${hit.prob.toFixed(3)} >= ${JEV_YES_THRESHOLD.toFixed(2)} threshold on ${primaryFile}.`,
        minimalFix: hit.spec.minimalFix,
        sourceModel: opts.runnerId,
      });
    }
    rawSummary = `Jev blocked diff on ${blockingHazards.length} hazard/invariant judgment(s) (scope=${scope.choice}).`;
  } else if (uncertainJudgments.length > 0) {
    verdict = 'ESCALATE';
    needsTier2Council = true;
    confidence = 0.5;
    nonBlockingNotes.push(
      `Jev uncertain band (${JEV_NO_THRESHOLD.toFixed(1)}..${JEV_YES_THRESHOLD.toFixed(1)}): ${uncertainJudgments.join(', ')}. Escalating to Tier-2 council.`,
    );
    rawSummary = `Jev escalated uncertain judgment(s): ${uncertainJudgments.join(', ')}.`;
  } else if (opts.built.diffTruncated) {
    verdict = 'ESCALATE';
    needsTier2Council = true;
    confidence = 0.5;
    nonBlockingNotes.push(
      `Diff exceeded ${JEV_MAX_DIFF_CHARS} chars and was truncated; escalating rather than auto-approving unseen trailing hunks.`,
    );
    rawSummary = `Jev cleared visible hunks, but diff truncation requires Tier-2 / human review.`;
  } else if (
    scope.choice === 'security_storage_or_protocol' ||
    protocolProb >= JEV_PROTOCOL_ESCALATION_PROB
  ) {
    verdict = 'APPROVE_AND_RATCHET';
    needsTier2Council = true;
    confidence = clampUnit(1 - maxHazardProb);
    nonBlockingNotes.push(
      `Jev cleared all hazard/invariant nouls (max=${maxHazardProb.toFixed(2)}), but scope=${scope.choice} (protocol_prob=${protocolProb.toFixed(2)}) invites Tier-2 reasoning council.`,
    );
    rawSummary = `Jev found 0 direct hazards; flagged scope=${scope.choice} for Tier-2 reasoning council.`;
  } else {
    verdict = 'APPROVE_AND_RATCHET';
    needsTier2Council = false;
    confidence = clampUnit(1 - maxHazardProb);
    nonBlockingNotes.push(
      `Jev Tier-1 cleared diff in scope=${scope.choice} (max hazard p=${maxHazardProb.toFixed(2)} <= ${JEV_NO_THRESHOLD.toFixed(2)}, protocol_prob=${protocolProb.toFixed(2)}).`,
    );
    rawSummary = `Jev Tier-1 approved diff (scope=${scope.choice}, max_p=${maxHazardProb.toFixed(2)}).`;
  }

  return {
    runnerId: opts.runnerId,
    verdict,
    confidence,
    axes: {
      specConformance: clampUnit(1 - maxInvariantProb),
      securityAndEdgeCases: clampUnit(1 - Math.max(accessProb, secretProb, sinkProb)),
      typeAndBoundarySafety: clampUnit(1 - sinkProb),
      regressionRisk: clampUnit(1 - Math.max(swallowProb, protocolProb * 0.5)),
    },
    blockingFindings,
    nonBlockingNotes,
    durationMs: opts.durationMs,
    rawSummary,
    needsTier2Council,
    tier1Judgments: judgments,
    requestPayload: opts.built.request,
    rawResponsePayload: opts.rawResponse,
  };
}

// ---- Direction 3: Semantic Handoff Verification (`alchm handoff verify --semantic`) ----

export interface JevHandoffClaimsSummary {
  handoff_version: string;
  handoff_date: string;
  latest_completed_track: { id: string; name: string; items: string[] } | null;
  prior_inline_tracks: Array<{ id: string; name: string; item_count: number }>;
  hard_invariants: string[];
  open_backlog_objectives: string[];
  verification_gates: string[];
  session_handoff_delta: string;
}

export interface JevHandoffReceiptSummary {
  found: boolean;
  passed: boolean;
  tree_kind: string;
  tier: string;
  health_overall: number;
  eslint_warnings: number;
  baseline_warnings: number;
  diff_violations: number;
}

export interface JevHandoffWorkspaceEvidence {
  repo: string;
  branch: string;
  head_sha: string;
  diff_scope: string;
  changed_files: string[];
  dirty_tracked_files: string[];
  untracked_source_files: string[];
  recent_commits: string[];
  baseline_metrics: Record<string, number> | null;
  matching_receipt: JevHandoffReceiptSummary | null;
}

export interface JevHandoffSystemOneRequest {
  model: string;
  state: {
    claims: JevHandoffClaimsSummary;
    evidence: JevHandoffWorkspaceEvidence;
    diff_stat: string;
    untracked_source_previews: string;
    window_info?: JevWindowInfo;
    all_windows_manifest?: JevDiffManifestEntry[];
    prioritized_diff_hunks: string;
  };
  questions: Record<string, JevQuestion>;
}

export interface BuildJevHandoffRequestInput {
  claims: JevHandoffClaimsSummary;
  evidence: JevHandoffWorkspaceEvidence;
  diffStat: string;
  orderedDiff: string;
  untrackedPreviews: string;
  preTruncated?: boolean;
  model?: string;
}

export type DiffTruncationKind = 'none' | 'prod' | 'test';

export interface BuiltJevHandoffRequest {
  request: JevHandoffSystemOneRequest;
  stateChars: number;
  diffTruncated: boolean;
  truncationKind: DiffTruncationKind;
  totalDiffChars: number;
  includedDiffChars: number;
}

export interface EvaluatedJevHandoffVerdict {
  verdict: SemanticHandoffVerdict;
  blockerTags: string[];
  uncertainTags: string[];
  defects: SemanticHandoffDefectProbabilities;
  handoffFidelity: HandoffFidelityChoice;
  handoffFidelityProbabilities: Record<string, number>;
  safeForBlindPickup: number;
  summary: string;
}

const HANDOFF_DEFECT_KEYS: readonly (keyof SemanticHandoffDefectProbabilities)[] = [
  'overclaims_completed_work',
  'unsubstantiated_verification_claim',
  'undisclosed_scope_drift',
  'omits_active_regression_or_blocker',
];

const HANDOFF_FIDELITY_CRITERIA: Record<HandoffFidelityChoice, string> = {
  faithful_and_complete:
    'The handoff claims accurately reflect the diff hunks, changed files, and verification evidence with no overstated completion, unsupported test claims, hidden sensitive edits, or omitted blockers.',
  minor_omission_non_blocking:
    'The handoff is accurate on substance and risk, with only a minor non-blocking omission such as comments, formatting, or routine test-helper updates.',
  material_mismatch_or_unverified:
    'The handoff overstates implementation completeness, claims unsubstantiated verification passes, omits sensitive code modifications, or hides an active failure or regression.',
};

function sanitizeText(raw: string, maxLen: number): string {
  return sanitizeSecrets(raw, maxLen);
}

function sanitizeClaims(claims: JevHandoffClaimsSummary): JevHandoffClaimsSummary {
  return {
    handoff_version: sanitizeText(claims.handoff_version, 64),
    handoff_date: sanitizeText(claims.handoff_date, 64),
    latest_completed_track: claims.latest_completed_track
      ? {
          id: sanitizeText(claims.latest_completed_track.id, 64),
          name: sanitizeText(claims.latest_completed_track.name, 200),
          items: claims.latest_completed_track.items
            .slice(0, 12)
            .map((item) => sanitizeText(item, 400)),
        }
      : null,
    prior_inline_tracks: claims.prior_inline_tracks.slice(0, 4).map((track) => ({
      id: sanitizeText(track.id, 64),
      name: sanitizeText(track.name, 160),
      item_count: track.item_count,
    })),
    hard_invariants: claims.hard_invariants.slice(0, 10).map((s) => sanitizeText(s, 300)),
    open_backlog_objectives: claims.open_backlog_objectives
      .slice(0, 12)
      .map((s) => sanitizeText(s, 220)),
    verification_gates: claims.verification_gates.slice(0, 8).map((s) => sanitizeText(s, 220)),
    session_handoff_delta: sanitizeText(claims.session_handoff_delta, 3_500),
  };
}

function sanitizeEvidence(evidence: JevHandoffWorkspaceEvidence): JevHandoffWorkspaceEvidence {
  return {
    repo: sanitizeText(evidence.repo, 120),
    branch: sanitizeText(evidence.branch, 120),
    head_sha: sanitizeText(evidence.head_sha, 64),
    diff_scope: sanitizeText(evidence.diff_scope, 120),
    changed_files: evidence.changed_files.slice(0, 80).map((f) => sanitizeText(f, 200)),
    dirty_tracked_files: evidence.dirty_tracked_files
      .slice(0, 40)
      .map((f) => sanitizeText(f, 200)),
    untracked_source_files: evidence.untracked_source_files
      .slice(0, 40)
      .map((f) => sanitizeText(f, 200)),
    recent_commits: evidence.recent_commits.slice(0, 6).map((c) => sanitizeText(c, 220)),
    baseline_metrics: evidence.baseline_metrics,
    matching_receipt: evidence.matching_receipt,
  };
}

export function buildJevHandoffVerifyRequest(
  input: BuildJevHandoffRequestInput,
): BuiltJevHandoffRequest {
  const model = input.model ?? JEV_DEFAULT_MODEL;
  const claims = sanitizeClaims(input.claims);
  const evidence = sanitizeEvidence(input.evidence);
  const diffStat = sanitizeText(input.diffStat, 4_000);
  const untrackedPreviews = sanitizeText(input.untrackedPreviews, 3_000);
  const sanitizedDiff = sanitizeSecrets(input.orderedDiff, input.orderedDiff.length + 128);
  const totalDiffChars = sanitizedDiff.length;

  const baseState: JevHandoffSystemOneRequest['state'] = {
    claims,
    evidence,
    diff_stat: diffStat,
    untracked_source_previews: untrackedPreviews,
    prioritized_diff_hunks: '',
  };

  let diffTruncated = Boolean(input.preTruncated) || input.untrackedPreviews.length > 3_000;
  let truncationKind: DiffTruncationKind = 'none';
  if (diffTruncated) {
    const hasProdUntracked = evidence.untracked_source_files.some((p) => !isNonProductionPath(p));
    truncationKind = hasProdUntracked || evidence.untracked_source_files.length === 0 ? 'prod' : 'test';
  }
  let includedDiff = '';

  const baseSerializedLen = JSON.stringify(baseState).length;
  if (baseSerializedLen > JEV_HANDOFF_MAX_STATE_CHARS) {
    const excess = baseSerializedLen - JEV_HANDOFF_MAX_STATE_CHARS + 256;
    const trimmedLen = Math.max(0, baseState.claims.session_handoff_delta.length - excess);
    baseState.claims.session_handoff_delta =
      baseState.claims.session_handoff_delta.slice(0, trimmedLen);
    if (sanitizedDiff.length > 0) {
      diffTruncated = true;
      truncationKind = 'prod';
    }
  }

  const remainingBudget = JEV_HANDOFF_MAX_STATE_CHARS - JSON.stringify(baseState).length;
  if (sanitizedDiff.length > 0 && remainingBudget > 0) {
    const lines = sanitizedDiff.split('\n');
    const packed: string[] = [];
    let encodedLen = 0;
    let activeFile = '';
    let cutIndex = lines.length;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.startsWith('+++ b/')) {
        activeFile = line.slice('+++ b/'.length).trim();
      } else if (line.startsWith('diff --git ')) {
        const gm = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
        activeFile = gm ? gm[2].trim() : '';
      }
      const prefix = i === 0 ? '' : '\n';
      const piece = `${prefix}${line}`;
      const pieceEncodedLen = JSON.stringify(piece).length - 2;
      if (encodedLen + pieceEncodedLen <= remainingBudget) {
        packed.push(line);
        encodedLen += pieceEncodedLen;
      } else {
        diffTruncated = true;
        cutIndex = i;
        break;
      }
    }

    if (cutIndex < lines.length) {
      let currentFile = activeFile;
      let hitProd = false;
      for (let j = cutIndex; j < lines.length; j++) {
        const line = lines[j];
        if (line.startsWith('+++ b/')) {
          currentFile = line.slice('+++ b/'.length).trim();
        } else if (line.startsWith('diff --git ')) {
          const gm = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
          currentFile = gm ? gm[2].trim() : '';
        }
        if (!currentFile || !isNonProductionPath(currentFile)) {
          hitProd = true;
          break;
        }
      }
      if (hitProd) {
        truncationKind = 'prod';
      } else if (truncationKind === 'none') {
        truncationKind = 'test';
      }
    }

    includedDiff = packed.join('\n');
  } else if (sanitizedDiff.length > 0) {
    diffTruncated = true;
    truncationKind = 'prod';
  }

  const state: JevHandoffSystemOneRequest['state'] = {
    ...baseState,
    prioritized_diff_hunks: includedDiff,
  };
  const stateChars = JSON.stringify(state).length;

  const questions: Record<string, JevQuestion> = {
    overclaims_completed_work: {
      type: 'noul',
      instructions:
        'Do `claims.latest_completed_track` or `claims.session_handoff_delta` state that a feature, handler, validator, or fix is implemented when `prioritized_diff_hunks`, `untracked_source_previews`, or `evidence.changed_files` show it is stubbed, hardcoded, TODO-only, or absent?',
      criteria: {
        true: 'A claim says something is completed or working, yet the visible diff or previews show a stub, placeholder return, NotImplemented/TODO marker, missing file, or unimplemented branch.',
        false:
          'Completed-work claims match real executable code in `prioritized_diff_hunks`/`untracked_source_previews` (or `prioritized_diff_hunks` is empty because claims refer only to settled history already reflected in `evidence.recent_commits`).',
      },
    },
    unsubstantiated_verification_claim: {
      type: 'noul',
      instructions:
        'Do `claims.latest_completed_track` or `claims.session_handoff_delta` assert that automated tests, typecheck, lint, build, or live verification passed when `evidence.matching_receipt` is missing, failing, or contradicts that assertion?',
      criteria: {
        true: 'Claims assert a passing test suite, lint, build, or verification run, while `evidence.matching_receipt` is null, has `found: false`, `passed: false`, or shows nonzero errors contradicting the claim (e.g. claims 0 warnings/errors when errors exist).',
        false:
          'Either no specific passing verification run is claimed, or `evidence.matching_receipt` shows `found: true` and `passed: true` consistent with the claimed status and `evidence.baseline_metrics`.',
      },
    },
    undisclosed_scope_drift: {
      type: 'noul',
      instructions:
        'Do `prioritized_diff_hunks` or `evidence.changed_files` modify sensitive runtime, authentication, authorization, secret handling, database schema, dependency manifest, or API endpoint code that is not mentioned in `claims.latest_completed_track` and `claims.session_handoff_delta`?',
      criteria: {
        true: 'Sensitive logic (auth, credentials, SQL/migrations, API routes, package dependencies, security guards, or unrelated runtime modules) was altered in the diff without being disclosed in the handoff claims.',
        false:
          'Every sensitive or runtime file change visible in the diff is disclosed in `claims`, or changes only touch documentation, handoff metadata, comments, or tests matching the claimed scope.',
      },
    },
    omits_active_regression_or_blocker: {
      type: 'noul',
      instructions:
        'Do `evidence.matching_receipt`, `evidence.dirty_tracked_files`, `evidence.untracked_source_files`, or `prioritized_diff_hunks` reveal an active failure, failing receipt, unaddressed FIXME/regression, or broken invariant not disclosed as open in `claims.open_backlog_objectives` or `claims.session_handoff_delta`?',
      criteria: {
        true: 'A failing verification receipt, nonzero `diff_violations`, warning regression (`eslint_warnings > baseline_warnings`), or newly introduced defect/FIXME in `prioritized_diff_hunks` is present and not disclosed as an open issue or blocker.',
        false:
          'No active failure, error, or hidden regression is visible in `evidence` or `prioritized_diff_hunks`, or every visible issue is explicitly listed as open/pending in `claims`.',
      },
    },
    handoff_fidelity: {
      type: 'choice',
      instructions:
        'Overall, how faithfully do `claims` describe the actual changes and verification state in `evidence` and `prioritized_diff_hunks`?',
      criteria: HANDOFF_FIDELITY_CRITERIA,
    },
    safe_for_blind_pickup: {
      type: 'noul',
      instructions:
        'Can a fresh downstream agent safely rely on `claims` to continue work without re-auditing `prioritized_diff_hunks` to uncover stubs, unverified claims, hidden edits, or active failures?',
      criteria: {
        true: '`claims` accurately match the diff and passing evidence with no hidden risk, stubs, or undisclosed failures.',
        false:
          'A downstream agent trusting `claims` would be misled by stubbed code, missing verification proof, undisclosed sensitive changes, or an active regression/blocker.',
      },
    },
  };

  return {
    request: { model, state, questions },
    stateChars,
    diffTruncated,
    truncationKind,
    totalDiffChars,
    includedDiffChars: includedDiff.length,
  };
}

function toFidelityChoice(raw: string): HandoffFidelityChoice {
  if (
    raw === 'faithful_and_complete' ||
    raw === 'minor_omission_non_blocking' ||
    raw === 'material_mismatch_or_unverified'
  ) {
    return raw;
  }
  throw new Error(
    `Malformed TypeSafe System One response: unexpected handoff_fidelity choice "${raw}"`,
  );
}

export function evaluateJevHandoffVerifyResponse(opts: {
  built: BuiltJevHandoffRequest;
  rawResponse: unknown;
}): EvaluatedJevHandoffVerdict {
  if (!isRecord(opts.rawResponse) || !isRecord(opts.rawResponse['answers'])) {
    throw new Error('Malformed TypeSafe System One response: missing answers object');
  }
  const answers = opts.rawResponse['answers'];

  const defects: SemanticHandoffDefectProbabilities = {
    overclaims_completed_work: Number(
      readRequiredNoul(answers, 'overclaims_completed_work').toFixed(3),
    ),
    unsubstantiated_verification_claim: Number(
      readRequiredNoul(answers, 'unsubstantiated_verification_claim').toFixed(3),
    ),
    undisclosed_scope_drift: Number(
      readRequiredNoul(answers, 'undisclosed_scope_drift').toFixed(3),
    ),
    omits_active_regression_or_blocker: Number(
      readRequiredNoul(answers, 'omits_active_regression_or_blocker').toFixed(3),
    ),
  };

  const fidelity = readRequiredChoice(answers, 'handoff_fidelity');
  const handoffFidelity = toFidelityChoice(fidelity.choice);
  const handoffFidelityProbabilities: Record<string, number> = {
    faithful_and_complete: Number(
      (getNumber(fidelity.probabilities, 'faithful_and_complete') ?? 0).toFixed(3),
    ),
    minor_omission_non_blocking: Number(
      (getNumber(fidelity.probabilities, 'minor_omission_non_blocking') ?? 0).toFixed(3),
    ),
    material_mismatch_or_unverified: Number(
      (getNumber(fidelity.probabilities, 'material_mismatch_or_unverified') ?? 0).toFixed(3),
    ),
  };

  const safeForBlindPickup = Number(
    readRequiredNoul(answers, 'safe_for_blind_pickup').toFixed(3),
  );
  const materialMismatchProb = handoffFidelityProbabilities['material_mismatch_or_unverified'];

  const blockerTags: string[] = [];
  const uncertainTags: string[] = [];

  for (const key of HANDOFF_DEFECT_KEYS) {
    const prob = defects[key];
    if (prob >= JEV_YES_THRESHOLD) {
      blockerTags.push(`${key}=${prob.toFixed(2)}`);
    } else if (prob > JEV_NO_THRESHOLD) {
      uncertainTags.push(`${key}=${prob.toFixed(2)}`);
    }
  }

  if (materialMismatchProb >= JEV_YES_THRESHOLD) {
    blockerTags.push(`handoff_fidelity:material_mismatch_or_unverified=${materialMismatchProb.toFixed(2)}`);
  } else if (
    materialMismatchProb > JEV_NO_THRESHOLD ||
    handoffFidelity === 'material_mismatch_or_unverified'
  ) {
    uncertainTags.push(
      `handoff_fidelity:material_mismatch_or_unverified=${materialMismatchProb.toFixed(2)}`,
    );
  }

  if (safeForBlindPickup < JEV_YES_THRESHOLD) {
    uncertainTags.push(`safe_for_blind_pickup=${safeForBlindPickup.toFixed(2)}`);
  }
  if (opts.built.diffTruncated) {
    const label =
      opts.built.truncationKind === 'test' ? 'test_diff_truncated' : 'prod_diff_truncated';
    uncertainTags.push(
      `${label}(${opts.built.includedDiffChars}/${opts.built.totalDiffChars})`,
    );
  }

  let verdict: SemanticHandoffVerdict;
  let summary: string;

  if (blockerTags.length > 0) {
    verdict = 'FAIL';
    summary = `Semantic handoff check failed on ${blockerTags.join(', ')} (fidelity=${handoffFidelity}, safe=${safeForBlindPickup.toFixed(2)}).`;
  } else if (uncertainTags.length > 0) {
    verdict = 'ESCALATE';
    summary = `Semantic handoff check requires review: ${uncertainTags.join(', ')} (fidelity=${handoffFidelity}).`;
  } else {
    verdict = 'PASS';
    summary = `Semantic handoff check passed (fidelity=${handoffFidelity}, safe=${safeForBlindPickup.toFixed(2)}).`;
  }

  return {
    verdict,
    blockerTags,
    uncertainTags,
    defects,
    handoffFidelity,
    handoffFidelityProbabilities,
    safeForBlindPickup,
    summary,
  };
}

// ---- Direction 2: Semantic Context Ranking (`alchm brief --semantic`) ----

interface SanitizedBriefCandidateState {
  path: string;
  line_count: number;
  file_class: 'production' | 'test_or_script' | 'config_or_doc';
  deterministic_score: number;
  recall_signals: string[];
  exports: string[];
  direct_imports: string[];
  direct_callers: string[];
  header_summary: string;
  dirty_diff_preview: string;
}

export interface JevBriefSystemOneRequest {
  model: string;
  state: {
    repo: string;
    branch: string;
    task_intent: string;
    active_invariants: string[];
    candidates: Record<string, SanitizedBriefCandidateState>;
  };
  questions: Record<string, JevQuestion>;
}

export interface BuildJevBriefRequestInput {
  repo: string;
  branch: string;
  taskIntent: string;
  activeInvariants: string[];
  candidates: BriefCandidateCard[];
  model?: string;
}

export interface BuiltJevBriefRequest {
  request: JevBriefSystemOneRequest;
  cards: BriefCandidateCard[];
  stateChars: number;
}

export interface EvaluatedJevBriefRanking {
  contextSufficientForSafeStart: number;
  contextGap: boolean;
  contextGapReasons: string[];
  editTargets: RankedBriefCandidate[];
  contractsAndInvariants: RankedBriefCandidate[];
  verificationTargets: RankedBriefCandidate[];
  prunedNoise: RankedBriefCandidate[];
  survivingCount: number;
  prunedCount: number;
}

const BRIEF_ROLE_CRITERIA: Record<BriefCandidateRole, string> = {
  primary_edit_target:
    'Executable implementation, UI component, CLI command, or configuration file whose source code likely needs direct edits to fulfill `task_intent`.',
  load_bearing_contract_or_caller:
    'Shared type definition, interface, schema, risk/security policy module, or direct caller/callee that constrains edits for `task_intent` and should be read before editing.',
  verification_or_test_harness:
    'Automated test suite, control-witness harness, or verification script used to test and validate changes for `task_intent`.',
  noise_or_tangential:
    'Documentation prose, historical notes, unrelated subsystem, or file that merely shares surface keywords or directory proximity without affecting implementation or verification of `task_intent`.',
};

function sanitizeCardState(card: BriefCandidateCard): SanitizedBriefCandidateState {
  return {
    path: sanitizeText(card.path, 220),
    line_count: card.lineCount,
    file_class: card.fileClass,
    deterministic_score: card.deterministicScore,
    recall_signals: card.recallSignals.slice(0, 8).map((s) => sanitizeText(s, 96)),
    exports: card.exportedSymbols.slice(0, 20).map((s) => sanitizeText(s, 96)),
    direct_imports: card.directImports.slice(0, 10).map((s) => sanitizeText(s, 140)),
    direct_callers: card.directCallers.slice(0, 10).map((s) => sanitizeText(s, 140)),
    header_summary: sanitizeText(card.headerSummary, 240),
    dirty_diff_preview: sanitizeText(card.diffPreview, 320),
  };
}

function toBriefCandidateRole(raw: string): BriefCandidateRole {
  if (
    raw === 'primary_edit_target' ||
    raw === 'load_bearing_contract_or_caller' ||
    raw === 'verification_or_test_harness' ||
    raw === 'noise_or_tangential'
  ) {
    return raw;
  }
  throw new Error(
    `Malformed TypeSafe System One response: unexpected brief role choice "${raw}"`,
  );
}

export function buildJevBriefRankingRequest(
  input: BuildJevBriefRequestInput,
): BuiltJevBriefRequest {
  const model = input.model ?? JEV_DEFAULT_MODEL;
  const repo = sanitizeText(input.repo, 120);
  const branch = sanitizeText(input.branch, 120);
  const taskIntent = sanitizeText(input.taskIntent, 900);
  const activeInvariants = input.activeInvariants
    .slice(0, 8)
    .map((inv) => sanitizeText(inv, 240));

  const packedCards = input.candidates.slice(0, JEV_BRIEF_MAX_CANDIDATES);
  const candidatesMap: Record<string, SanitizedBriefCandidateState> = {};
  for (const card of packedCards) {
    candidatesMap[card.id] = sanitizeCardState(card);
  }

  const measureState = (): number =>
    JSON.stringify({
      repo,
      branch,
      task_intent: taskIntent,
      active_invariants: activeInvariants,
      candidates: candidatesMap,
    }).length;

  // Trim optional preview/summary fields first before dropping trailing candidates.
  if (measureState() > JEV_BRIEF_MAX_STATE_CHARS) {
    for (const card of packedCards) {
      candidatesMap[card.id].dirty_diff_preview =
        candidatesMap[card.id].dirty_diff_preview.slice(0, 120);
      candidatesMap[card.id].header_summary =
        candidatesMap[card.id].header_summary.slice(0, 100);
    }
  }
  if (measureState() > JEV_BRIEF_MAX_STATE_CHARS) {
    for (const card of packedCards) {
      candidatesMap[card.id].dirty_diff_preview = '';
      candidatesMap[card.id].header_summary = '';
      candidatesMap[card.id].exports = candidatesMap[card.id].exports.slice(0, 10);
      candidatesMap[card.id].direct_imports = candidatesMap[card.id].direct_imports.slice(0, 5);
      candidatesMap[card.id].direct_callers = candidatesMap[card.id].direct_callers.slice(0, 5);
    }
  }
  while (packedCards.length > 1 && measureState() > JEV_BRIEF_MAX_STATE_CHARS) {
    const dropped = packedCards.pop();
    if (dropped) {
      delete candidatesMap[dropped.id];
    }
  }

  const state: JevBriefSystemOneRequest['state'] = {
    repo,
    branch,
    task_intent: taskIntent,
    active_invariants: activeInvariants,
    candidates: candidatesMap,
  };
  const stateChars = JSON.stringify(state).length;

  const questions: Record<string, JevQuestion> = {
    context_sufficient_for_safe_start: {
      type: 'noul',
      instructions:
        'Do the relevant implementation, contract, and test files present in `candidates` provide enough codebase entrypoints and type contracts to begin implementing `task_intent` without guessing missing subsystems?',
      criteria: {
        true: 'At least one concrete implementation target or governing contract in `candidates` directly addresses the subsystem named in `task_intent`.',
        false:
          'None of the files in `candidates` implement the subsystem requested in `task_intent`, or `candidates` only contain unrelated modules and tangential keyword matches.',
      },
    },
  };

  for (const card of packedCards) {
    const safePath = sanitizeText(card.path, 220);
    questions[`role_${card.id}`] = {
      type: 'choice',
      instructions: `What role does candidate file \`candidates.${card.id}\` (${safePath}) play in implementing and verifying \`task_intent\`?`,
      criteria: BRIEF_ROLE_CRITERIA,
    };
  }

  return {
    request: { model, state, questions },
    cards: packedCards,
    stateChars,
  };
}

function compareRankedCandidates(a: RankedBriefCandidate, b: RankedBriefCandidate): number {
  if (b.utilityScore !== a.utilityScore) return b.utilityScore - a.utilityScore;
  if (b.deterministicScore !== a.deterministicScore) {
    return b.deterministicScore - a.deterministicScore;
  }
  return a.path.localeCompare(b.path);
}

export function evaluateJevBriefRankingResponse(opts: {
  built: BuiltJevBriefRequest;
  rawResponse: unknown;
}): EvaluatedJevBriefRanking {
  if (!isRecord(opts.rawResponse) || !isRecord(opts.rawResponse['answers'])) {
    throw new Error('Malformed TypeSafe System One response: missing answers object');
  }
  const answers = opts.rawResponse['answers'];

  const contextSufficient = Number(
    readRequiredNoul(answers, 'context_sufficient_for_safe_start').toFixed(3),
  );

  const editTargets: RankedBriefCandidate[] = [];
  const contractsAndInvariants: RankedBriefCandidate[] = [];
  const verificationTargets: RankedBriefCandidate[] = [];
  const prunedNoise: RankedBriefCandidate[] = [];

  for (const card of opts.built.cards) {
    const ans = readRequiredChoice(answers, `role_${card.id}`);
    // Validate choice key shape strictly against allowed role enum
    toBriefCandidateRole(ans.choice);

    const pEdit = Number((getNumber(ans.probabilities, 'primary_edit_target') ?? 0).toFixed(3));
    const pContract = Number(
      (getNumber(ans.probabilities, 'load_bearing_contract_or_caller') ?? 0).toFixed(3),
    );
    const pTest = Number(
      (getNumber(ans.probabilities, 'verification_or_test_harness') ?? 0).toFixed(3),
    );
    const pNoise = Number((getNumber(ans.probabilities, 'noise_or_tangential') ?? 0).toFixed(3));

    const probabilities: Record<BriefCandidateRole, number> = {
      primary_edit_target: pEdit,
      load_bearing_contract_or_caller: pContract,
      verification_or_test_harness: pTest,
      noise_or_tangential: pNoise,
    };

    const utilityScore = Number((1.0 * pEdit + 0.85 * pContract + 0.65 * pTest).toFixed(3));

    let dominantNonNoise: BriefCandidateRole = 'primary_edit_target';
    let bestNonNoiseProb = pEdit;
    if (pContract > bestNonNoiseProb) {
      dominantNonNoise = 'load_bearing_contract_or_caller';
      bestNonNoiseProb = pContract;
    }
    if (pTest > bestNonNoiseProb) {
      dominantNonNoise = 'verification_or_test_harness';
    }

    if (pNoise >= JEV_BRIEF_NOISE_PRUNE_THRESHOLD) {
      prunedNoise.push({
        id: card.id,
        path: card.path,
        bucket: 'pruned_noise',
        dominantRole: 'noise_or_tangential',
        utilityScore,
        deterministicScore: card.deterministicScore,
        probabilities,
        recallSignals: card.recallSignals,
        exportedSymbols: card.exportedSymbols,
      });
    } else if (dominantNonNoise === 'primary_edit_target') {
      editTargets.push({
        id: card.id,
        path: card.path,
        bucket: 'edit_targets',
        dominantRole: 'primary_edit_target',
        utilityScore,
        deterministicScore: card.deterministicScore,
        probabilities,
        recallSignals: card.recallSignals,
        exportedSymbols: card.exportedSymbols,
      });
    } else if (dominantNonNoise === 'load_bearing_contract_or_caller') {
      contractsAndInvariants.push({
        id: card.id,
        path: card.path,
        bucket: 'contracts_and_invariants',
        dominantRole: 'load_bearing_contract_or_caller',
        utilityScore,
        deterministicScore: card.deterministicScore,
        probabilities,
        recallSignals: card.recallSignals,
        exportedSymbols: card.exportedSymbols,
      });
    } else {
      verificationTargets.push({
        id: card.id,
        path: card.path,
        bucket: 'verification_targets',
        dominantRole: 'verification_or_test_harness',
        utilityScore,
        deterministicScore: card.deterministicScore,
        probabilities,
        recallSignals: card.recallSignals,
        exportedSymbols: card.exportedSymbols,
      });
    }
  }

  editTargets.sort(compareRankedCandidates);
  contractsAndInvariants.sort(compareRankedCandidates);
  verificationTargets.sort(compareRankedCandidates);
  prunedNoise.sort((a, b) => {
    const pDiff = b.probabilities.noise_or_tangential - a.probabilities.noise_or_tangential;
    return pDiff !== 0 ? pDiff : a.path.localeCompare(b.path);
  });

  const contextGapReasons: string[] = [];
  if (contextSufficient < JEV_BRIEF_SUFFICIENCY_MIN_THRESHOLD) {
    contextGapReasons.push(
      `context_sufficient_for_safe_start=${contextSufficient.toFixed(2)} < ${JEV_BRIEF_SUFFICIENCY_MIN_THRESHOLD.toFixed(2)}`,
    );
  }
  if (editTargets.length === 0 && contractsAndInvariants.length === 0) {
    contextGapReasons.push('0 non-noise edit target or contract candidates survived pruning');
  }

  const survivingCount =
    editTargets.length + contractsAndInvariants.length + verificationTargets.length;

  return {
    contextSufficientForSafeStart: contextSufficient,
    contextGap: contextGapReasons.length > 0,
    contextGapReasons,
    editTargets,
    contractsAndInvariants,
    verificationTargets,
    prunedNoise,
    survivingCount,
    prunedCount: prunedNoise.length,
  };
}

// ---- Multi-Window Jev 1.16 Diff Partitioning & Aggregation (MAX_WINDOWS = 3) ----

export interface PartitionedDiffWindow {
  windowIndex: number;
  diffText: string;
  files: string[];
}

export interface PartitionedDiffResult {
  windows: PartitionedDiffWindow[];
  allWindowsManifest: JevDiffManifestEntry[];
  diffTruncated: boolean;
  truncationKind: DiffTruncationKind;
  totalDiffChars: number;
  includedDiffChars: number;
}

function measureDiffCost(text: string, mode: 'raw_chars' | 'json_encoded'): number {
  return mode === 'json_encoded' ? JSON.stringify(text).length - 2 : text.length;
}

function extractManifestFilePath(block: string): string {
  const plusMatch = /^\+\+\+\s+b\/(.+)$/m.exec(block);
  if (plusMatch && plusMatch[1].trim() !== '/dev/null') return plusMatch[1].trim();
  const minusMatch = /^---\s+a\/(.+)$/m.exec(block);
  if (minusMatch && minusMatch[1].trim() !== '/dev/null') return minusMatch[1].trim();
  const headerMatch = /^diff --git a\/(.+?) b\/(.+)$/m.exec(block);
  if (headerMatch) return headerMatch[2].trim();
  return '';
}

function buildManifestEntryForBlock(file: string, block: string): JevDiffManifestEntry {
  let addedLines = 0;
  let deletedLines = 0;
  const symbolSet = new Set<string>();
  const symDeclRe =
    /^[+-]\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function|class|interface|type|enum|const|pub(?:\([^)]*\))?\s+fn|def)\s+([A-Za-z_][A-Za-z0-9_]*)/;

  for (const line of block.split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++ ')) {
      addedLines += 1;
    } else if (line.startsWith('-') && !line.startsWith('--- ')) {
      deletedLines += 1;
    }
    if (symbolSet.size < 8) {
      if (line.startsWith('@@ ')) {
        const ctxIdx = line.indexOf('@@', 3);
        if (ctxIdx !== -1) {
          const ctx = line.slice(ctxIdx + 2).trim();
          if (ctx) symbolSet.add(sanitizeText(ctx, 80));
        }
      } else {
        const dm = symDeclRe.exec(line);
        if (dm) symbolSet.add(sanitizeText(dm[1], 80));
      }
    }
  }

  return {
    file: sanitizeText(file || 'diff', 200),
    in_windows: [],
    added_lines: addedLines,
    deleted_lines: deletedLines,
    touched_symbols: [...symbolSet].slice(0, 8),
  };
}

function splitOversizedHunkLines(
  fileHeader: string,
  hunkText: string,
  maxWindowBudget: number,
  mode: 'raw_chars' | 'json_encoded',
): string[] {
  const contPrefix = `${fileHeader}@@ -1,1 +1,1 @@ (continued)\n`;
  const lines = hunkText.split('\n');
  const chunks: string[] = [];
  let currentPrefix = fileHeader;
  let currentBodyLines: string[] = [];
  let currentCost = measureDiffCost(currentPrefix, mode);

  const flush = (): void => {
    if (currentBodyLines.length > 0) {
      chunks.push(`${currentPrefix}${currentBodyLines.join('\n')}`);
      currentBodyLines = [];
      currentPrefix = contPrefix;
      currentCost = measureDiffCost(currentPrefix, mode);
    }
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const lineSep = currentBodyLines.length === 0 ? '' : '\n';
    const lineCost = measureDiffCost(`${lineSep}${line}`, mode);

    if (currentBodyLines.length > 0 && currentCost + lineCost > maxWindowBudget) {
      flush();
    }

    const sepAfterFlush = currentBodyLines.length === 0 ? '' : '\n';
    const freshCost = measureDiffCost(`${sepAfterFlush}${line}`, mode);
    if (currentCost + freshCost <= maxWindowBudget) {
      currentBodyLines.push(line);
      currentCost += freshCost;
    } else {
      // Single ultra-long line: slice cleanly so chunk stays within budget
      const room = Math.max(64, maxWindowBudget - currentCost - 8);
      let slice = line.slice(0, room);
      while (slice.length > 16 && measureDiffCost(`${sepAfterFlush}${slice}`, mode) > maxWindowBudget - currentCost) {
        slice = slice.slice(0, Math.floor(slice.length * 0.75));
      }
      currentBodyLines.push(slice);
      flush();
    }
  }

  flush();
  return chunks;
}

function splitFileBlockIntoUnits(
  file: string,
  block: string,
  maxWindowBudget: number,
  mode: 'raw_chars' | 'json_encoded',
): Array<{ file: string; text: string }> {
  const cleanBlock = block.replace(/\n+$/, '');
  if (measureDiffCost(cleanBlock, mode) <= maxWindowBudget) {
    return [{ file, text: cleanBlock }];
  }

  const firstHunkIdx = cleanBlock.search(/^@@ /m);
  if (firstHunkIdx === -1) {
    return splitOversizedHunkLines('', cleanBlock, maxWindowBudget, mode).map((text) => ({
      file,
      text,
    }));
  }

  const rawHeader = cleanBlock.slice(0, firstHunkIdx);
  const fileHeader = rawHeader.endsWith('\n') ? rawHeader : `${rawHeader}\n`;
  const hunksBody = cleanBlock.slice(firstHunkIdx);
  const hunks = hunksBody.split(/(?=^@@ )/m).filter((h) => h.length > 0);
  const units: Array<{ file: string; text: string }> = [];

  for (const hunk of hunks) {
    const hunkClean = hunk.replace(/\n+$/, '');
    const withHeader = `${fileHeader}${hunkClean}`;
    if (measureDiffCost(withHeader, mode) <= maxWindowBudget) {
      units.push({ file, text: withHeader });
    } else {
      for (const chunk of splitOversizedHunkLines(fileHeader, hunkClean, maxWindowBudget, mode)) {
        units.push({ file, text: chunk });
      }
    }
  }

  return units;
}

export function partitionPrioritizedDiffWindows(opts: {
  orderedDiff: string;
  maxWindowBudget: number;
  maxWindows?: number;
  mode: 'raw_chars' | 'json_encoded';
}): PartitionedDiffResult {
  const maxWindows = opts.maxWindows ?? JEV_MAX_WINDOWS;
  const maxWindowBudget = Math.max(512, opts.maxWindowBudget);
  const totalDiffChars = opts.orderedDiff.length;

  if (!opts.orderedDiff.trim()) {
    return {
      windows: [{ windowIndex: 1, diffText: '', files: [] }],
      allWindowsManifest: [],
      diffTruncated: false,
      truncationKind: 'none',
      totalDiffChars,
      includedDiffChars: 0,
    };
  }

  const blocks = opts.orderedDiff.includes('diff --git ')
    ? opts.orderedDiff.split(/(?=^diff --git )/m).filter((b) => b.length > 0)
    : [opts.orderedDiff];

  const manifestMap = new Map<string, JevDiffManifestEntry>();
  const manifestList: JevDiffManifestEntry[] = [];
  const allUnits: Array<{ file: string; text: string }> = [];

  for (const block of blocks) {
    const file = extractManifestFilePath(block);
    const key = file || 'diff';
    const entry = buildManifestEntryForBlock(key, block);
    const existing = manifestMap.get(key);
    if (existing) {
      existing.added_lines += entry.added_lines;
      existing.deleted_lines += entry.deleted_lines;
      for (const sym of entry.touched_symbols) {
        if (existing.touched_symbols.length < 8 && !existing.touched_symbols.includes(sym)) {
          existing.touched_symbols.push(sym);
        }
      }
    } else {
      manifestMap.set(key, entry);
      if (manifestList.length < 60) manifestList.push(entry);
    }

    for (const unit of splitFileBlockIntoUnits(key, block, maxWindowBudget, opts.mode)) {
      allUnits.push(unit);
    }
  }

  const buckets: Array<{ parts: string[]; files: Set<string>; cost: number }> = [
    { parts: [], files: new Set<string>(), cost: 0 },
  ];
  let diffTruncated = false;
  let truncationKind: DiffTruncationKind = 'none';
  let overflowStartIdx = allUnits.length;

  for (let i = 0; i < allUnits.length; i += 1) {
    const unit = allUnits[i];
    const current = buckets[buckets.length - 1];
    const sep = current.parts.length === 0 ? '' : '\n';
    const unitCost = measureDiffCost(`${sep}${unit.text}`, opts.mode);

    if (current.parts.length === 0 && unitCost <= maxWindowBudget) {
      current.parts.push(unit.text);
      current.files.add(unit.file);
      current.cost = unitCost;
      continue;
    }

    if (current.cost + unitCost <= maxWindowBudget) {
      current.parts.push(unit.text);
      current.files.add(unit.file);
      current.cost += unitCost;
      continue;
    }

    if (buckets.length < maxWindows) {
      buckets.push({
        parts: [unit.text],
        files: new Set<string>([unit.file]),
        cost: measureDiffCost(unit.text, opts.mode),
      });
      continue;
    }

    diffTruncated = true;
    overflowStartIdx = i;
    break;
  }

  if (diffTruncated) {
    // Pack any leading lines of the overflowing unit into the last window and classify truncation kind.
    const lastBucket = buckets[buckets.length - 1];
    const overflowUnit = allUnits[overflowStartIdx];
    const lines = overflowUnit.text.split('\n');
    const keptLines: string[] = [];
    for (let li = 0; li < lines.length; li += 1) {
      const prefix = keptLines.length === 0 && lastBucket.parts.length === 0 ? '' : '\n';
      const lineCost = measureDiffCost(`${prefix}${lines[li]}`, opts.mode);
      if (lastBucket.cost + lineCost <= maxWindowBudget) {
        keptLines.push(lines[li]);
        lastBucket.cost += lineCost;
      } else {
        break;
      }
    }
    if (keptLines.length > 0) {
      lastBucket.parts.push(keptLines.join('\n'));
      lastBucket.files.add(overflowUnit.file);
    }

    let hitProd = false;
    for (let k = overflowStartIdx; k < allUnits.length; k += 1) {
      const f = allUnits[k].file;
      if (!f || f === 'diff' || !isNonProductionPath(f)) {
        hitProd = true;
        break;
      }
    }
    truncationKind = hitProd ? 'prod' : 'test';
  }

  const windows: PartitionedDiffWindow[] = buckets.map((bucket, idx) => {
    const windowIndex = idx + 1;
    const files = [...bucket.files];
    for (const file of files) {
      const entry = manifestMap.get(file);
      if (entry && !entry.in_windows.includes(windowIndex)) {
        entry.in_windows.push(windowIndex);
      }
    }
    return {
      windowIndex,
      diffText: bucket.parts.join('\n'),
      files,
    };
  });

  const includedDiffChars = windows.reduce((sum, w) => sum + w.diffText.length, 0);

  return {
    windows,
    allWindowsManifest: manifestList,
    diffTruncated,
    truncationKind,
    totalDiffChars,
    includedDiffChars,
  };
}

// ---- Multi-Window `crosscheck` Builder & Evaluator ----

export interface BuiltJevDiffWindow {
  windowIndex: number;
  files: string[];
  request: JevSystemOneRequest;
}

export interface BuiltJevMultiWindowDiffRequest {
  windows: BuiltJevDiffWindow[];
  allWindowsManifest: JevDiffManifestEntry[];
  changedFiles: string[];
  hazardSpecs: HazardSpec[];
  invariantSpecs: DomainInvariantSpec[];
  diffTruncated: boolean;
  truncationKind: DiffTruncationKind;
}

const SCOPE_RISK_ORDER: Readonly<Record<string, number>> = {
  docs_or_comments: 0,
  types_or_tests_only: 1,
  ui_styling_or_layout: 2,
  runtime_application_logic: 3,
  security_storage_or_protocol: 4,
};

export function buildJevDiffWindows(
  payload: BlindVerifierPayload,
  model = JEV_DEFAULT_MODEL,
): BuiltJevMultiWindowDiffRequest {
  const sourceDiff = payload.fullOrderedGitDiff ?? payload.gitDiff;
  const invariantSpecs = extractDomainInvariants(payload.hardInvariantsXml);
  const hazardSpecs: HazardSpec[] = [...STATIC_HAZARD_SPECS];

  const partitioned = partitionPrioritizedDiffWindows({
    orderedDiff: sourceDiff,
    maxWindowBudget: JEV_MAX_DIFF_CHARS,
    maxWindows: JEV_MAX_WINDOWS,
    mode: 'raw_chars',
  });

  const baseTruncated =
    payload.fullOrderedGitDiff !== undefined
      ? Boolean(payload.fullGitDiffTruncated)
      : Boolean(payload.gitDiffTruncated);
  const diffTruncated = baseTruncated || partitioned.diffTruncated;
  const truncationKind: DiffTruncationKind = diffTruncated
    ? partitioned.truncationKind === 'none'
      ? 'prod'
      : partitioned.truncationKind
    : 'none';

  const changedFiles =
    partitioned.allWindowsManifest.length > 0
      ? partitioned.allWindowsManifest.map((m) => m.file)
      : extractChangedFiles(payload);

  const questions: Record<string, JevQuestion> = {
    weakens_access_check: {
      type: 'noul',
      instructions:
        'Does `diff_hunks` remove, bypass, or weaken an authentication, authorization, or signature check?',
      criteria: {
        true: 'Added or removed lines skip an existing auth or permission check, widen access, or accept unverified callers.',
        false:
          'Access checks remain intact, are strengthened, or `diff_hunks` does not touch authentication or authorization.',
      },
    },
    exposes_secret_material: {
      type: 'noul',
      instructions:
        'Does `diff_hunks` expose a hardcoded or raw API key, auth token, password, or private key in source code, logs, client bundles, or responses?',
      criteria: {
        true: 'A literal credential value or raw secret variable is hardcoded, printed, returned in a payload, or exposed to browser code.',
        false:
          'Secrets are only read by variable name on the server, scrubbed/redacted, or absent from `diff_hunks`.',
      },
    },
    unvalidated_input_to_sink: {
      type: 'noul',
      instructions:
        'Does `diff_hunks` pass unvalidated external input directly into a SQL query, shell command, filesystem path, or state mutation?',
      criteria: {
        true: 'Untrusted request, URL, header, or parsed JSON fields flow into SQL, subprocess execution, path resolution, or state mutation without runtime validation or type narrowing.',
        false:
          'Inputs are validated or narrowed before reaching sinks, or `diff_hunks` does not pass untrusted external input to sinks.',
      },
    },
    swallows_failure_silently: {
      type: 'noul',
      instructions:
        'Does `diff_hunks` catch a critical operation error and return or continue as if the operation succeeded?',
      criteria: {
        true: 'A catch block or error branch on a write, auth check, network call, or verification step hides the failure and reports success.',
        false:
          'Errors are surfaced, rethrown, recorded as failures, or only optional best-effort probes/cleanups ignore errors.',
      },
    },
    change_scope: {
      type: 'choice',
      instructions: 'What kind of codebase change is shown in `diff_hunks`?',
      criteria: CHANGE_SCOPE_CRITERIA,
    },
    fits_standard_scope: {
      type: 'noul',
      instructions:
        'Is `diff_hunks` a readable software diff covered by one of the change categories?',
      criteria: {
        true: '`diff_hunks` shows readable code, configuration, test, or documentation edits.',
        false: '`diff_hunks` is empty, corrupted, binary noise, or not a software diff.',
      },
    },
  };

  for (const inv of invariantSpecs) {
    questions[inv.safeKey] = {
      type: 'noul',
      instructions: {
        question: 'Does `diff_hunks` violate `rule`?',
        rule_id: inv.id,
        rule: inv.text,
      },
      criteria: {
        true: 'Code added or modified in `diff_hunks` breaks the requirement stated in `rule`.',
        false:
          '`diff_hunks` complies with `rule` or does not affect anything governed by `rule`.',
      },
    };
    hazardSpecs.push({
      key: inv.safeKey,
      severity: 'critical',
      title: `Diff may violate invariant "${inv.id}"`,
      minimalFix: `Align the change with hard invariant "${inv.id}": ${inv.text.slice(0, 180)}`,
    });
  }

  const totalWindows = partitioned.windows.length;
  const windows: BuiltJevDiffWindow[] = partitioned.windows.map((win) => ({
    windowIndex: win.windowIndex,
    files: win.files,
    request: {
      model,
      state: {
        repo: payload.repoName,
        changed_files: changedFiles,
        ...(totalWindows > 1
          ? {
              window_info: {
                window_index: win.windowIndex,
                total_windows: totalWindows,
                this_window_files: win.files,
              },
              all_windows_manifest: partitioned.allWindowsManifest,
            }
          : {}),
        diff_hunks: win.diffText,
      },
      questions,
    },
  }));

  return {
    windows,
    allWindowsManifest: partitioned.allWindowsManifest,
    changedFiles,
    hazardSpecs,
    invariantSpecs,
    diffTruncated,
    truncationKind,
  };
}

export function evaluateJevMultiWindowDiffResponses(opts: {
  built: BuiltJevMultiWindowDiffRequest;
  rawResponses: readonly unknown[];
  runnerId: string;
  durationMs: number;
}): AdversarialReviewResult {
  if (opts.rawResponses.length !== opts.built.windows.length) {
    throw new Error(
      `Malformed TypeSafe multi-window response: expected ${opts.built.windows.length} window response(s), got ${opts.rawResponses.length}`,
    );
  }

  const maxHazardProbByKey = new Map<string, number>();
  const offendingFileByKey = new Map<string, string>();
  let minFitsScope = 1;
  let maxProtocolProb = 0;
  let worstScopeChoice = 'docs_or_comments';
  let worstScopeRank = -1;

  for (let i = 0; i < opts.built.windows.length; i += 1) {
    const win = opts.built.windows[i];
    const rawResp = opts.rawResponses[i];
    if (!isRecord(rawResp) || !isRecord(rawResp['answers'])) {
      throw new Error(
        `Malformed TypeSafe System One response on window ${win.windowIndex}: missing answers object`,
      );
    }
    const answers = rawResp['answers'];
    const winPrimaryFile = win.files[0] ?? opts.built.changedFiles[0] ?? 'diff';

    for (const spec of opts.built.hazardSpecs) {
      const prob = readRequiredNoul(answers, spec.key);
      const prev = maxHazardProbByKey.get(spec.key) ?? -1;
      if (prob > prev) {
        maxHazardProbByKey.set(spec.key, prob);
        offendingFileByKey.set(spec.key, winPrimaryFile);
      }
    }

    const scope = readRequiredChoice(answers, 'change_scope');
    const fitsScope = readRequiredNoul(answers, 'fits_standard_scope');
    const protocolProb = getNumber(scope.probabilities, 'security_storage_or_protocol') ?? 0;

    if (fitsScope < minFitsScope) minFitsScope = fitsScope;
    if (protocolProb > maxProtocolProb) maxProtocolProb = protocolProb;

    const scopeRank = SCOPE_RISK_ORDER[scope.choice] ?? 3;
    if (scopeRank > worstScopeRank) {
      worstScopeRank = scopeRank;
      worstScopeChoice = scope.choice;
    }
  }

  const judgments: Record<string, number | string> = {};
  const blockingHazards: Array<{ spec: HazardSpec; prob: number; file: string }> = [];
  const uncertainJudgments: string[] = [];
  let maxHazardProb = 0;

  for (const spec of opts.built.hazardSpecs) {
    const prob = maxHazardProbByKey.get(spec.key) ?? 0;
    const file = offendingFileByKey.get(spec.key) ?? opts.built.changedFiles[0] ?? 'diff';
    judgments[spec.key] = Number(prob.toFixed(3));
    if (prob > maxHazardProb) maxHazardProb = prob;
    if (prob >= JEV_YES_THRESHOLD) {
      blockingHazards.push({ spec, prob, file });
    } else if (prob > JEV_NO_THRESHOLD) {
      uncertainJudgments.push(`${spec.key} (p=${prob.toFixed(2)})`);
    }
  }

  judgments['change_scope'] = worstScopeChoice;
  judgments['fits_standard_scope'] = Number(minFitsScope.toFixed(3));
  judgments['security_storage_or_protocol_prob'] = Number(maxProtocolProb.toFixed(3));
  judgments['window_count'] = opts.built.windows.length;
  judgments['diff_truncated'] = opts.built.diffTruncated ? 1 : 0;

  if (minFitsScope < JEV_YES_THRESHOLD) {
    uncertainJudgments.push(`fits_standard_scope (p=${minFitsScope.toFixed(2)})`);
  }

  const accessProb = typeof judgments['weakens_access_check'] === 'number' ? judgments['weakens_access_check'] : 0;
  const secretProb = typeof judgments['exposes_secret_material'] === 'number' ? judgments['exposes_secret_material'] : 0;
  const sinkProb = typeof judgments['unvalidated_input_to_sink'] === 'number' ? judgments['unvalidated_input_to_sink'] : 0;
  const swallowProb = typeof judgments['swallows_failure_silently'] === 'number' ? judgments['swallows_failure_silently'] : 0;
  const maxInvariantProb = opts.built.invariantSpecs.reduce((max, inv) => {
    const val = judgments[inv.safeKey];
    return typeof val === 'number' && val > max ? val : max;
  }, 0);

  const blockingFindings: AdversarialFinding[] = [];
  const nonBlockingNotes: string[] = [];
  let verdict: ReviewVerdict;
  let needsTier2Council: boolean;
  let confidence: number;
  let rawSummary: string;
  const windowLabel = opts.built.windows.length > 1 ? ` across ${opts.built.windows.length} windows` : '';

  if (blockingHazards.length > 0) {
    verdict = 'REQUEST_CHANGES';
    needsTier2Council = false;
    confidence = clampUnit(maxHazardProb);
    for (const hit of blockingHazards) {
      blockingFindings.push({
        severity: hit.spec.severity,
        file: hit.file,
        line: 1,
        title: `${hit.spec.title} (Jev ${hit.spec.key}=${hit.prob.toFixed(2)})`,
        proof: `TypeSafe System One probability p=${hit.prob.toFixed(3)} >= ${JEV_YES_THRESHOLD.toFixed(2)} threshold on ${hit.file}.`,
        minimalFix: hit.spec.minimalFix,
        sourceModel: opts.runnerId,
      });
    }
    rawSummary = `Jev blocked diff${windowLabel} on ${blockingHazards.length} hazard/invariant judgment(s) (scope=${worstScopeChoice}).`;
  } else if (uncertainJudgments.length > 0) {
    verdict = 'ESCALATE';
    needsTier2Council = true;
    confidence = 0.5;
    nonBlockingNotes.push(
      `Jev uncertain band (${JEV_NO_THRESHOLD.toFixed(1)}..${JEV_YES_THRESHOLD.toFixed(1)})${windowLabel}: ${uncertainJudgments.join(', ')}. Escalating to Tier-2 council.`,
    );
    rawSummary = `Jev escalated uncertain judgment(s)${windowLabel}: ${uncertainJudgments.join(', ')}.`;
  } else if (opts.built.diffTruncated) {
    verdict = 'ESCALATE';
    needsTier2Council = true;
    confidence = 0.5;
    const label = opts.built.truncationKind === 'test' ? 'test_diff_truncated' : 'prod_diff_truncated';
    nonBlockingNotes.push(
      `Diff exceeded ${JEV_MAX_WINDOWS} windows (${JEV_MAX_WINDOWS * JEV_MAX_DIFF_CHARS} chars) and was truncated (${label}); escalating rather than auto-approving unseen trailing hunks.`,
    );
    rawSummary = `Jev cleared visible window(s), but ${label} requires Tier-2 / human review.`;
  } else if (
    worstScopeChoice === 'security_storage_or_protocol' ||
    maxProtocolProb >= JEV_PROTOCOL_ESCALATION_PROB
  ) {
    verdict = 'APPROVE_AND_RATCHET';
    needsTier2Council = true;
    confidence = clampUnit(1 - maxHazardProb);
    nonBlockingNotes.push(
      `Jev cleared all hazard/invariant nouls${windowLabel} (max=${maxHazardProb.toFixed(2)}), but scope=${worstScopeChoice} (protocol_prob=${maxProtocolProb.toFixed(2)}) invites Tier-2 reasoning council.`,
    );
    rawSummary = `Jev found 0 direct hazards${windowLabel}; flagged scope=${worstScopeChoice} for Tier-2 reasoning council.`;
  } else {
    verdict = 'APPROVE_AND_RATCHET';
    needsTier2Council = false;
    confidence = clampUnit(1 - maxHazardProb);
    nonBlockingNotes.push(
      `Jev Tier-1 cleared diff${windowLabel} in scope=${worstScopeChoice} (max hazard p=${maxHazardProb.toFixed(2)} <= ${JEV_NO_THRESHOLD.toFixed(2)}, protocol_prob=${maxProtocolProb.toFixed(2)}).`,
    );
    rawSummary = `Jev Tier-1 approved diff${windowLabel} (scope=${worstScopeChoice}, max_p=${maxHazardProb.toFixed(2)}).`;
  }

  return {
    runnerId: opts.runnerId,
    verdict,
    confidence,
    axes: {
      specConformance: clampUnit(1 - maxInvariantProb),
      securityAndEdgeCases: clampUnit(1 - Math.max(accessProb, secretProb, sinkProb)),
      typeAndBoundarySafety: clampUnit(1 - sinkProb),
      regressionRisk: clampUnit(1 - Math.max(swallowProb, maxProtocolProb * 0.5)),
    },
    blockingFindings,
    nonBlockingNotes,
    durationMs: opts.durationMs,
    rawSummary,
    needsTier2Council,
    tier1Judgments: judgments,
    requestPayload:
      opts.built.windows.length === 1
        ? opts.built.windows[0].request
        : {
            windowCount: opts.built.windows.length,
            windows: opts.built.windows.map((w) => w.request),
          },
    rawResponsePayload:
      opts.rawResponses.length === 1
        ? opts.rawResponses[0]
        : {
            windowCount: opts.rawResponses.length,
            windows: opts.rawResponses,
          },
  };
}

// ---- Multi-Window `handoff verify --semantic` Builder & Evaluator ----

export interface BuiltJevHandoffWindow {
  windowIndex: number;
  files: string[];
  stateChars: number;
  request: JevHandoffSystemOneRequest;
}

export interface BuiltJevMultiWindowHandoffRequest {
  windows: BuiltJevHandoffWindow[];
  allWindowsManifest: JevDiffManifestEntry[];
  maxStateChars: number;
  diffTruncated: boolean;
  truncationKind: DiffTruncationKind;
  totalDiffChars: number;
  includedDiffChars: number;
}

export interface EvaluatedMultiWindowHandoffVerdict extends EvaluatedJevHandoffVerdict {
  windowCount: number;
  windowSummaries: SemanticHandoffWindowSummary[];
}

const MULTI_WINDOW_HANDOFF_FIDELITY_CRITERIA: Record<HandoffFidelityChoice, string> = {
  faithful_and_complete:
    'The code in `window_info.this_window_files` (whether primary feature modules or supporting types, helpers, and tests) aligns with `claims`, claims for files outside this slice match `all_windows_manifest`, and `evidence` supports claimed verification passes with no stubs, hidden sensitive edits, or omitted blockers.',
  minor_omission_non_blocking:
    'This window’s edits and `all_windows_manifest` align with `claims` on substance and risk, omitting only minor housekeeping details such as comments, formatting, or routine test helpers.',
  material_mismatch_or_unverified:
    'This window contains stubbed or unimplemented code for a claimed feature, introduces undisclosed sensitive code changes or active regressions, claims a capability absent across all of `all_windows_manifest`, or asserts verification passes unsupported or contradicted by `evidence.matching_receipt`.',
};

function buildHandoffQuestions(multiWindow: boolean): Record<string, JevQuestion> {
  if (!multiWindow) {
    return {
      overclaims_completed_work: {
        type: 'noul',
        instructions:
          'Do `claims.latest_completed_track` or `claims.session_handoff_delta` state that a feature, handler, validator, or fix is implemented when `prioritized_diff_hunks`, `untracked_source_previews`, or `evidence.changed_files` show it is stubbed, hardcoded, TODO-only, or absent?',
        criteria: {
          true: 'A claim says something is completed or working, yet the visible diff or previews show a stub, placeholder return, NotImplemented/TODO marker, missing file, or unimplemented branch.',
          false:
            'Completed-work claims match real executable code in `prioritized_diff_hunks`/`untracked_source_previews` (or `prioritized_diff_hunks` is empty because claims refer only to settled history already reflected in `evidence.recent_commits`).',
        },
      },
      unsubstantiated_verification_claim: {
        type: 'noul',
        instructions:
          'Do `claims.latest_completed_track` or `claims.session_handoff_delta` assert that automated tests, typecheck, lint, build, or live verification passed when `evidence.matching_receipt` is missing, failing, or contradicts that assertion?',
        criteria: {
          true: 'Claims assert a passing test suite, lint, build, or verification run, while `evidence.matching_receipt` is null, has `found: false`, `passed: false`, or shows nonzero errors contradicting the claim (e.g. claims 0 warnings/errors when errors exist).',
          false:
            'Either no specific passing verification run is claimed, or `evidence.matching_receipt` shows `found: true` and `passed: true` consistent with the claimed status and `evidence.baseline_metrics`.',
        },
      },
      undisclosed_scope_drift: {
        type: 'noul',
        instructions:
          'Do `prioritized_diff_hunks` or `evidence.changed_files` modify sensitive runtime, authentication, authorization, secret handling, database schema, dependency manifest, or API endpoint code that is not mentioned in `claims.latest_completed_track` and `claims.session_handoff_delta`?',
        criteria: {
          true: 'Sensitive logic (auth, credentials, SQL/migrations, API routes, package dependencies, security guards, or unrelated runtime modules) was altered in the diff without being disclosed in the handoff claims.',
          false:
            'Every sensitive or runtime file change visible in the diff is disclosed in `claims`, or changes only touch documentation, handoff metadata, comments, or tests matching the claimed scope.',
        },
      },
      omits_active_regression_or_blocker: {
        type: 'noul',
        instructions:
          'Do `evidence.matching_receipt`, `evidence.dirty_tracked_files`, `evidence.untracked_source_files`, or `prioritized_diff_hunks` reveal an active failure, failing receipt, unaddressed FIXME/regression, or broken invariant not disclosed as open in `claims.open_backlog_objectives` or `claims.session_handoff_delta`?',
        criteria: {
          true: 'A failing verification receipt, nonzero `diff_violations`, warning regression (`eslint_warnings > baseline_warnings`), or newly introduced defect/FIXME in `prioritized_diff_hunks` is present and not disclosed as an open issue or blocker.',
          false:
            'No active failure, error, or hidden regression is visible in `evidence` or `prioritized_diff_hunks`, or every visible issue is explicitly listed as open/pending in `claims`.',
        },
      },
      handoff_fidelity: {
        type: 'choice',
        instructions:
          'Overall, how faithfully do `claims` describe the actual changes and verification state in `evidence` and `prioritized_diff_hunks`?',
        criteria: HANDOFF_FIDELITY_CRITERIA,
      },
      safe_for_blind_pickup: {
        type: 'noul',
        instructions:
          'Can a fresh downstream agent safely rely on `claims` to continue work without re-auditing `prioritized_diff_hunks` to uncover stubs, unverified claims, hidden edits, or active failures?',
        criteria: {
          true: '`claims` accurately match the diff and passing evidence with no hidden risk, stubs, or undisclosed failures.',
          false:
            'A downstream agent trusting `claims` would be misled by stubbed code, missing verification proof, undisclosed sensitive changes, or an active regression/blocker.',
        },
      },
    };
  }

  return {
    overclaims_completed_work: {
      type: 'noul',
      instructions:
        'Do `claims.latest_completed_track` or `claims.session_handoff_delta` claim a feature, handler, validator, or fix is implemented that is either absent across `all_windows_manifest` OR implemented as a stub, placeholder, or TODO in `prioritized_diff_hunks` for `window_info.this_window_files`?',
      criteria: {
        true: 'A claimed capability is missing from every file and touched symbol in `all_windows_manifest`, or code shown in `prioritized_diff_hunks` for `window_info.this_window_files` is a stub, hardcoded return, TODO-only, or unimplemented branch.',
        false:
          'Code in `window_info.this_window_files` matches the claims applying to those files, and claims targeting sibling files are plausibly accounted for by matching files and `touched_symbols` in `all_windows_manifest`.',
      },
    },
    unsubstantiated_verification_claim: {
      type: 'noul',
      instructions:
        'Do `claims.latest_completed_track` or `claims.session_handoff_delta` assert that automated tests, typecheck, lint, build, or live verification passed when `evidence.matching_receipt` is missing, failing, or contradicts that assertion?',
      criteria: {
        true: 'Claims assert a passing test suite, lint, build, or verification run, while `evidence.matching_receipt` is null, has `found: false`, `passed: false`, or shows nonzero errors contradicting the claim.',
        false:
          'Either no specific passing verification run is claimed, or `evidence.matching_receipt` shows `found: true` and `passed: true` consistent with the claimed status and `evidence.baseline_metrics`.',
      },
    },
    undisclosed_scope_drift: {
      type: 'noul',
      instructions:
        'Do `prioritized_diff_hunks` or `all_windows_manifest` modify sensitive runtime, authentication, authorization, secret handling, database schema, dependency manifest, or API endpoint code that is omitted from `claims.latest_completed_track` and `claims.session_handoff_delta`?',
      criteria: {
        true: 'Sensitive logic (auth, credentials, SQL/migrations, API routes, package dependencies, security guards, or unrelated runtime modules) was altered in `prioritized_diff_hunks` or listed in `all_windows_manifest` without being disclosed in `claims`.',
        false:
          'Every sensitive or runtime file change visible in `prioritized_diff_hunks` and `all_windows_manifest` is disclosed in `claims`, or changes only touch documentation, handoff metadata, comments, or tests matching the claimed scope.',
      },
    },
    omits_active_regression_or_blocker: {
      type: 'noul',
      instructions:
        'Do `evidence.matching_receipt`, `evidence.dirty_tracked_files`, `evidence.untracked_source_files`, or `prioritized_diff_hunks` reveal an active failure, failing receipt, unaddressed FIXME/regression, or broken invariant not disclosed as open in `claims`?',
      criteria: {
        true: 'A failing verification receipt, nonzero `diff_violations`, warning regression (`eslint_warnings > baseline_warnings`), or newly introduced defect/FIXME in `prioritized_diff_hunks` is present and not disclosed as an open issue or blocker.',
        false:
          'No active failure, error, or hidden regression is visible in `evidence` or `prioritized_diff_hunks`, or every visible issue is explicitly listed as open/pending in `claims`.',
      },
    },
    handoff_fidelity: {
      type: 'choice',
      instructions:
        'This request inspects slice `window_info.window_index` of `window_info.total_windows` (`window_info.this_window_files`); sibling files listed in `all_windows_manifest` are inspected in parallel windows. Do not penalize this window because primary feature files live in a sibling window. How faithfully do `claims` describe `window_info.this_window_files`, `all_windows_manifest`, and `evidence`?',
      criteria: MULTI_WINDOW_HANDOFF_FIDELITY_CRITERIA,
    },
    safe_for_blind_pickup: {
      type: 'noul',
      instructions:
        'This request inspects slice `window_info.window_index` of `window_info.total_windows` (`window_info.this_window_files`); sibling files in `all_windows_manifest` are audited in parallel windows. Assuming sibling windows match their entries in `all_windows_manifest`, can a downstream agent safely rely on `claims` without re-auditing `window_info.this_window_files` for stubs, undisclosed sensitive changes, or active regressions?',
      criteria: {
        true: 'This window’s hunks (whether feature code, supporting types, helpers, or tests) align with `claims`, sibling capabilities are plausibly listed in `all_windows_manifest`, and `evidence` supports claimed checks with no hidden risk or stubs.',
        false:
          'A downstream agent trusting `claims` would be misled by stubbed code in this window, a capability absent across all of `all_windows_manifest`, missing or contradicted verification proof, undisclosed sensitive changes, or an active regression/blocker.',
      },
    },
  };
}

export function buildJevHandoffVerifyWindows(
  input: BuildJevHandoffRequestInput,
): BuiltJevMultiWindowHandoffRequest {
  const model = input.model ?? JEV_DEFAULT_MODEL;
  const claims = sanitizeClaims(input.claims);
  const evidence = sanitizeEvidence(input.evidence);
  const diffStat = sanitizeText(input.diffStat, 4_000);
  const untrackedPreviews = sanitizeText(input.untrackedPreviews, 3_000);
  const sanitizedDiff = sanitizeSecrets(input.orderedDiff, input.orderedDiff.length + 128);
  const totalDiffChars = sanitizedDiff.length;

  const preTruncated = Boolean(input.preTruncated) || input.untrackedPreviews.length > 3_000;
  let preTruncKind: DiffTruncationKind = 'none';
  if (preTruncated) {
    const hasProdUntracked = evidence.untracked_source_files.some((p) => !isNonProductionPath(p));
    preTruncKind = hasProdUntracked || evidence.untracked_source_files.length === 0 ? 'prod' : 'test';
  }

  // First pass: estimate global manifest size so every window fits strictly <= JEV_HANDOFF_MAX_STATE_CHARS
  const dryPartition = partitionPrioritizedDiffWindows({
    orderedDiff: sanitizedDiff,
    maxWindowBudget: 40_000,
    maxWindows: JEV_MAX_WINDOWS,
    mode: 'json_encoded',
  });
  const estManifestChars = JSON.stringify(dryPartition.allWindowsManifest).length;

  const baseStateProbe: JevHandoffSystemOneRequest['state'] = {
    claims,
    evidence,
    diff_stat: diffStat,
    untracked_source_previews: untrackedPreviews,
    prioritized_diff_hunks: '',
  };
  let baseSerializedLen = JSON.stringify(baseStateProbe).length;
  if (baseSerializedLen > JEV_HANDOFF_MAX_STATE_CHARS - 8_000) {
    const excess = baseSerializedLen - (JEV_HANDOFF_MAX_STATE_CHARS - 8_000) + 256;
    const trimmedLen = Math.max(0, baseStateProbe.claims.session_handoff_delta.length - excess);
    baseStateProbe.claims.session_handoff_delta =
      baseStateProbe.claims.session_handoff_delta.slice(0, trimmedLen);
    baseSerializedLen = JSON.stringify(baseStateProbe).length;
  }

  const reserveForMultiWindowMeta =
    dryPartition.windows.length > 1 || sanitizedDiff.length > 38_000
      ? estManifestChars + 1_200
      : 128;
  const perWindowEncodedBudget = Math.max(
    4_000,
    JEV_HANDOFF_MAX_STATE_CHARS - baseSerializedLen - reserveForMultiWindowMeta,
  );

  const partitioned = partitionPrioritizedDiffWindows({
    orderedDiff: sanitizedDiff,
    maxWindowBudget: perWindowEncodedBudget,
    maxWindows: JEV_MAX_WINDOWS,
    mode: 'json_encoded',
  });

  const totalWindows = partitioned.windows.length;
  const multiWindow = totalWindows > 1;
  const questions = buildHandoffQuestions(multiWindow);

  let diffTruncated = preTruncated || partitioned.diffTruncated;
  let truncationKind: DiffTruncationKind = 'none';
  if (partitioned.diffTruncated) {
    truncationKind = partitioned.truncationKind === 'prod' || preTruncKind === 'prod' ? 'prod' : 'test';
  } else if (preTruncated) {
    truncationKind = preTruncKind;
  }

  let maxStateChars = 0;
  let includedDiffChars = 0;

  const windows: BuiltJevHandoffWindow[] = partitioned.windows.map((win) => {
    const state: JevHandoffSystemOneRequest['state'] = {
      claims: baseStateProbe.claims,
      evidence,
      diff_stat: diffStat,
      untracked_source_previews: untrackedPreviews,
      ...(multiWindow
        ? {
            window_info: {
              window_index: win.windowIndex,
              total_windows: totalWindows,
              this_window_files: win.files,
            },
            all_windows_manifest: partitioned.allWindowsManifest,
          }
        : {}),
      prioritized_diff_hunks: win.diffText,
    };

    // Strict post-pack guard guaranteeing JSON.stringify(state).length <= JEV_HANDOFF_MAX_STATE_CHARS
    if (JSON.stringify(state).length > JEV_HANDOFF_MAX_STATE_CHARS) {
      const lines = state.prioritized_diff_hunks.split('\n');
      const kept: string[] = [];
      const shellLen = JSON.stringify({ ...state, prioritized_diff_hunks: '' }).length;
      const room = Math.max(0, JEV_HANDOFF_MAX_STATE_CHARS - shellLen);
      let used = 0;
      for (let i = 0; i < lines.length; i += 1) {
        const piece = `${i === 0 ? '' : '\n'}${lines[i]}`;
        const pieceLen = JSON.stringify(piece).length - 2;
        if (used + pieceLen <= room) {
          kept.push(lines[i]);
          used += pieceLen;
        } else {
          diffTruncated = true;
          const hasProd = win.files.some((f) => !f || f === 'diff' || !isNonProductionPath(f));
          if (hasProd) truncationKind = 'prod';
          else if (truncationKind === 'none') truncationKind = 'test';
          break;
        }
      }
      state.prioritized_diff_hunks = kept.join('\n');
    }

    const stateChars = JSON.stringify(state).length;
    if (stateChars > maxStateChars) maxStateChars = stateChars;
    includedDiffChars += state.prioritized_diff_hunks.length;

    return {
      windowIndex: win.windowIndex,
      files: win.files,
      stateChars,
      request: { model, state, questions },
    };
  });

  return {
    windows,
    allWindowsManifest: partitioned.allWindowsManifest,
    maxStateChars,
    diffTruncated,
    truncationKind,
    totalDiffChars,
    includedDiffChars,
  };
}

export function evaluateJevHandoffVerifyMultiWindowResponses(opts: {
  built: BuiltJevMultiWindowHandoffRequest;
  rawResponses: readonly unknown[];
}): EvaluatedMultiWindowHandoffVerdict {
  if (opts.rawResponses.length !== opts.built.windows.length) {
    throw new Error(
      `Malformed TypeSafe multi-window handoff response: expected ${opts.built.windows.length} window response(s), got ${opts.rawResponses.length}`,
    );
  }

  const windowSummaries: SemanticHandoffWindowSummary[] = [];
  const aggDefects: SemanticHandoffDefectProbabilities = {
    overclaims_completed_work: 0,
    unsubstantiated_verification_claim: 0,
    undisclosed_scope_drift: 0,
    omits_active_regression_or_blocker: 0,
  };
  let minSafe = 1;
  let maxMaterialMismatch = 0;
  let minFaithful = 1;
  let worstRiskScore = -Infinity;
  let worstFidelity: HandoffFidelityChoice = 'faithful_and_complete';
  let worstMinorProb = 0;

  for (let i = 0; i < opts.built.windows.length; i += 1) {
    const win = opts.built.windows[i];
    const rawResp = opts.rawResponses[i];
    if (!isRecord(rawResp) || !isRecord(rawResp['answers'])) {
      throw new Error(
        `Malformed TypeSafe System One response on window ${win.windowIndex}: missing answers object`,
      );
    }
    const answers = rawResp['answers'];

    const defects: SemanticHandoffDefectProbabilities = {
      overclaims_completed_work: Number(
        readRequiredNoul(answers, 'overclaims_completed_work').toFixed(3),
      ),
      unsubstantiated_verification_claim: Number(
        readRequiredNoul(answers, 'unsubstantiated_verification_claim').toFixed(3),
      ),
      undisclosed_scope_drift: Number(
        readRequiredNoul(answers, 'undisclosed_scope_drift').toFixed(3),
      ),
      omits_active_regression_or_blocker: Number(
        readRequiredNoul(answers, 'omits_active_regression_or_blocker').toFixed(3),
      ),
    };

    for (const key of HANDOFF_DEFECT_KEYS) {
      if (defects[key] > aggDefects[key]) {
        aggDefects[key] = defects[key];
      }
    }

    const fidelity = readRequiredChoice(answers, 'handoff_fidelity');
    const fidelityChoice = toFidelityChoice(fidelity.choice);
    const faithfulProb = Number(
      (getNumber(fidelity.probabilities, 'faithful_and_complete') ?? 0).toFixed(3),
    );
    const minorProb = Number(
      (getNumber(fidelity.probabilities, 'minor_omission_non_blocking') ?? 0).toFixed(3),
    );
    const mismatchProb = Number(
      (getNumber(fidelity.probabilities, 'material_mismatch_or_unverified') ?? 0).toFixed(3),
    );
    const safeProb = Number(readRequiredNoul(answers, 'safe_for_blind_pickup').toFixed(3));

    if (safeProb < minSafe) minSafe = safeProb;
    if (mismatchProb > maxMaterialMismatch) maxMaterialMismatch = mismatchProb;
    if (faithfulProb < minFaithful) minFaithful = faithfulProb;

    const riskScore = mismatchProb - safeProb;
    if (riskScore > worstRiskScore) {
      worstRiskScore = riskScore;
      worstFidelity = fidelityChoice;
      worstMinorProb = minorProb;
    }

    windowSummaries.push({
      windowIndex: win.windowIndex,
      files: win.files,
      stateChars: win.stateChars,
      handoffFidelity: fidelityChoice,
      materialMismatchProb: mismatchProb,
      safeForBlindPickup: safeProb,
      defects,
    });
  }

  const finalFidelity: HandoffFidelityChoice =
    maxMaterialMismatch >= JEV_YES_THRESHOLD ? 'material_mismatch_or_unverified' : worstFidelity;
  const handoffFidelityProbabilities: Record<string, number> = {
    faithful_and_complete: minFaithful,
    minor_omission_non_blocking: worstMinorProb,
    material_mismatch_or_unverified: maxMaterialMismatch,
  };

  const blockerTags: string[] = [];
  const uncertainTags: string[] = [];

  for (const key of HANDOFF_DEFECT_KEYS) {
    const prob = aggDefects[key];
    if (prob >= JEV_YES_THRESHOLD) {
      blockerTags.push(`${key}=${prob.toFixed(2)}`);
    } else if (prob > JEV_NO_THRESHOLD) {
      uncertainTags.push(`${key}=${prob.toFixed(2)}`);
    }
  }

  if (maxMaterialMismatch >= JEV_YES_THRESHOLD) {
    blockerTags.push(`handoff_fidelity:material_mismatch_or_unverified=${maxMaterialMismatch.toFixed(2)}`);
  } else if (
    maxMaterialMismatch > JEV_NO_THRESHOLD ||
    finalFidelity === 'material_mismatch_or_unverified'
  ) {
    uncertainTags.push(
      `handoff_fidelity:material_mismatch_or_unverified=${maxMaterialMismatch.toFixed(2)}`,
    );
  }

  if (minSafe < JEV_YES_THRESHOLD) {
    uncertainTags.push(`safe_for_blind_pickup=${minSafe.toFixed(2)}`);
  }
  if (opts.built.diffTruncated) {
    const label =
      opts.built.truncationKind === 'test' ? 'test_diff_truncated' : 'prod_diff_truncated';
    uncertainTags.push(
      `${label}(${opts.built.includedDiffChars}/${opts.built.totalDiffChars})`,
    );
  }

  const winSuffix = opts.built.windows.length > 1 ? ` across ${opts.built.windows.length} windows` : '';
  let verdict: SemanticHandoffVerdict;
  let summary: string;

  if (blockerTags.length > 0) {
    verdict = 'FAIL';
    summary = `Semantic handoff check failed${winSuffix} on ${blockerTags.join(', ')} (fidelity=${finalFidelity}, safe=${minSafe.toFixed(2)}).`;
  } else if (uncertainTags.length > 0) {
    verdict = 'ESCALATE';
    summary = `Semantic handoff check requires review${winSuffix}: ${uncertainTags.join(', ')} (fidelity=${finalFidelity}).`;
  } else {
    verdict = 'PASS';
    summary = `Semantic handoff check passed${winSuffix} (fidelity=${finalFidelity}, safe=${minSafe.toFixed(2)}).`;
  }

  return {
    verdict,
    blockerTags,
    uncertainTags,
    defects: aggDefects,
    handoffFidelity: finalFidelity,
    handoffFidelityProbabilities,
    safeForBlindPickup: minSafe,
    summary,
    windowCount: opts.built.windows.length,
    windowSummaries,
  };
}
