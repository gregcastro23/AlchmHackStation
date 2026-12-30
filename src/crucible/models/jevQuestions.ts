import type {
  AdversarialFinding,
  AdversarialReviewResult,
  BlindVerifierPayload,
  CrucibleSeverity,
  ReviewVerdict,
} from '../types';
import { getNumber, getString, isRecord } from '../fsWalk';

export const JEV_DEFAULT_MODEL = 'jev-1.16.0';
export const JEV_MAX_DIFF_CHARS = 72_000;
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
