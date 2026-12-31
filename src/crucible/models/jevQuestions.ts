import type {
  AdversarialFinding,
  AdversarialReviewResult,
  BlindVerifierPayload,
  BriefCandidateCard,
  BriefCandidateRole,
  CrucibleSeverity,
  HandoffFidelityChoice,
  RankedBriefCandidate,
  ReviewVerdict,
  SemanticHandoffDefectProbabilities,
  SemanticHandoffVerdict,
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

export interface JevSystemOneRequest {
  model: string;
  state: {
    repo: string;
    changed_files: string[];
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
