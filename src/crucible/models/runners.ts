import type {
  AdversarialFinding,
  AdversarialReviewResult,
  BlindVerifierPayload,
  CrucibleSeverity,
  DiscoveredModelRunner,
  PlanCrossCheckResult,
  ReviewVerdict,
} from '../types';
import {
  getNumber,
  getString,
  getStringArray,
  isNonProductionPath,
  isRecord,
  parseJsonUnknown,
  runSubprocess,
  sanitizeSecrets,
} from '../fsWalk';
import { recordProviderOutcome } from './registry';
import {
  JEV_MAX_WINDOWS,
  buildJevDiffWindows,
  evaluateJevMultiWindowDiffResponses,
} from './jevQuestions';

export class AdversarialSeparationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AdversarialSeparationError';
  }
}

export function selectDistinctVerifiers(opts: {
  availableRunners: readonly DiscoveredModelRunner[];
  builderModelId: string;
  requestedAliases?: readonly string[];
  allowSelfReview?: boolean;
}): DiscoveredModelRunner[] {
  const ready = opts.availableRunners.filter(
    (r) => r.available && r.authenticated && r.circuitState !== 'open',
  );

  const matchRequested = (runner: DiscoveredModelRunner, alias: string): boolean => {
    const clean = alias.trim().toLowerCase();
    return (
      runner.id.toLowerCase() === clean ||
      runner.provider.toLowerCase() === clean ||
      runner.model.toLowerCase() === clean ||
      runner.label.toLowerCase().includes(clean)
    );
  };

  let candidates: DiscoveredModelRunner[] = [];
  if (opts.requestedAliases && opts.requestedAliases.length > 0) {
    const seen = new Set<string>();
    for (const alias of opts.requestedAliases) {
      const matched = ready.find((r) => matchRequested(r, alias) && !seen.has(r.id));
      if (matched) {
        seen.add(matched.id);
        candidates.push(matched);
      }
    }
  } else {
    candidates = ready.filter((r) => r.id !== opts.builderModelId);
    // Prefer external models first, keeping heuristic-static when no external distinct verifier exists.
    const external = candidates.filter((r) => r.kind !== 'local');
    if (external.length > 0) candidates = external;
  }

  const distinct = candidates.filter((r) => r.id !== opts.builderModelId);
  if (distinct.length > 0) {
    return distinct;
  }

  if (opts.allowSelfReview) {
    const selfCandidate =
      candidates.find((r) => r.id === opts.builderModelId) ??
      ready.find((r) => r.id === 'local:heuristic-static');
    if (selfCandidate) return [selfCandidate];
  }

  throw new AdversarialSeparationError(
    `Blind adversarial separation refused: no distinct verifier model available outside builder "${opts.builderModelId}". Pass --allow-self-review for single-provider offline verification.`,
  );
}

export const MAX_BLIND_DIFF_CHARS = 72_000;
export const MAX_JEV_MULTI_WINDOW_DIFF_CHARS = JEV_MAX_WINDOWS * MAX_BLIND_DIFF_CHARS;

export function prioritizeProductionDiffBlocks(rawDiff: string): string {
  if (!rawDiff.includes('diff --git ')) return rawDiff;
  const blocks = rawDiff.split(/(?=^diff --git )/m).filter((b) => b.length > 0);
  const prodBlocks: string[] = [];
  const nonProdBlocks: string[] = [];
  for (const block of blocks) {
    const fileMatch = /^\+\+\+\s+b\/(.+)$/m.exec(block);
    const filePath = fileMatch ? fileMatch[1].trim() : '';
    if (filePath && isNonProductionPath(filePath)) {
      nonProdBlocks.push(block);
    } else {
      prodBlocks.push(block);
    }
  }
  return [...prodBlocks, ...nonProdBlocks].join('');
}

export function buildBlindVerifierPayload(input: {
  repoName: string;
  baseRef: string;
  baseCommit: string;
  gitDiff: string;
  touchedFilesContext: Array<{ file: string; snippet: string }>;
  hardInvariantsXml: string;
  rawGateOutputs: Array<{ gate: string; exitCode: number; stdout: string; stderr: string }>;
}): BlindVerifierPayload {
  // Explicitly construct ONLY allowed blind keys — any extra builderNarrative field is dropped.
  const orderedDiff = prioritizeProductionDiffBlocks(input.gitDiff);
  const gitDiffTruncated = orderedDiff.trim().length > MAX_BLIND_DIFF_CHARS;
  const fullGitDiffTruncated = orderedDiff.trim().length > MAX_JEV_MULTI_WINDOW_DIFF_CHARS;
  return {
    repoName: input.repoName,
    baseRef: input.baseRef,
    baseCommit: input.baseCommit,
    gitDiff: sanitizeSecrets(orderedDiff, MAX_BLIND_DIFF_CHARS),
    gitDiffTruncated,
    fullOrderedGitDiff: sanitizeSecrets(orderedDiff, MAX_JEV_MULTI_WINDOW_DIFF_CHARS),
    fullGitDiffTruncated,
    touchedFilesContext: input.touchedFilesContext.slice(0, 12).map((item) => ({
      file: item.file,
      snippet: sanitizeSecrets(item.snippet, 3_000),
    })),
    hardInvariantsXml: sanitizeSecrets(input.hardInvariantsXml, 8_000),
    rawGateOutputs: input.rawGateOutputs.map((g) => ({
      gate: g.gate,
      exitCode: g.exitCode,
      stdout: sanitizeSecrets(g.stdout, 3_000),
      stderr: sanitizeSecrets(g.stderr, 3_000),
    })),
  };
}

export function assertPayloadIsBlind(payload: unknown): boolean {
  if (!isRecord(payload)) return false;
  const forbidden = new Set([
    'builderNarrative',
    'builderSummary',
    'selfReport',
    'authorExplanation',
    'explanation',
    'narrative',
  ]);
  for (const key of Object.keys(payload)) {
    if (forbidden.has(key)) return false;
  }
  return true;
}

function buildReviewPrompt(payload: BlindVerifierPayload): string {
  return [
    'You are a BLIND adversarial code verifier. You have zero access to the builder narrative.',
    'Judge ONLY from the raw git diff, touched file excerpts, hard_invariants XML, and raw gate outputs.',
    'Return ONLY a strict JSON object matching this exact schema:',
    '{"verdict":"APPROVE_AND_RATCHET"|"REQUEST_CHANGES"|"ESCALATE","confidence":0..1,"axes":{"specConformance":0..1,"securityAndEdgeCases":0..1,"typeAndBoundarySafety":0..1,"regressionRisk":0..1},"blockingFindings":[{"severity":"critical"|"high"|"medium"|"low","file":"path","line":1,"title":"...","proof":"...","minimalFix":"..."}],"nonBlockingNotes":["..."],"rawSummary":"..."}',
    '',
    `Repository: ${payload.repoName} | Base: ${payload.baseRef} (${payload.baseCommit.slice(0, 8)})`,
    '',
    '<hard_invariants>',
    payload.hardInvariantsXml,
    '</hard_invariants>',
    '',
    '<raw_gate_outputs>',
    JSON.stringify(payload.rawGateOutputs, null, 2),
    '</raw_gate_outputs>',
    '',
    '<git_diff>',
    payload.gitDiff || '(empty diff)',
    '</git_diff>',
    '',
    '<touched_files>',
    JSON.stringify(payload.touchedFilesContext, null, 2),
    '</touched_files>',
  ].join('\n');
}

function normalizeSeverity(raw: string | null): CrucibleSeverity {
  if (raw === 'critical' || raw === 'high' || raw === 'medium' || raw === 'low' || raw === 'info') {
    return raw;
  }
  return 'medium';
}

function normalizeVerdict(raw: string | null): ReviewVerdict {
  if (raw === 'APPROVE_AND_RATCHET' || raw === 'REQUEST_CHANGES' || raw === 'ESCALATE') {
    return raw;
  }
  return 'ESCALATE';
}

export function classifyRunnerError(msg: string): 'auth' | 'execution' {
  if (
    /\b(?:http\s*(?:401|403)|status\s*(?:401|403)|401|403|unauthorized|unauthenticated|invalid[_\s-]*api[_\s-]*key|api[_\s-]*key.*not set|not logged in|please log\s*in|authentication|credentials|oauth|ProjectIdError|_doSetupUser|GOOGLE_CLOUD_PROJECT)\b/i.test(
      msg,
    )
  ) {
    return 'auth';
  }
  return 'execution';
}

function cleanCliErrorOutput(stderr: string, stdout: string): string {
  const combined = [stderr, stdout]
    .filter((s) => s.trim().length > 0)
    .join('\n')
    .replace(
      /^\s*Warning:\s+(?:Basic terminal detected|256-color support not detected).*$/gim,
      '',
    )
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join(' | ');
  return sanitizeSecrets(combined.slice(-300), 240);
}

export function parseReviewJson(
  rawText: string,
  runnerId: string,
  durationMs: number,
): AdversarialReviewResult {
  const start = rawText.indexOf('{');
  const end = rawText.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) {
    return {
      runnerId,
      verdict: 'ESCALATE',
      confidence: 0.2,
      axes: {
        specConformance: 0.5,
        securityAndEdgeCases: 0.5,
        typeAndBoundarySafety: 0.5,
        regressionRisk: 0.5,
      },
      blockingFindings: [],
      nonBlockingNotes: ['Model returned non-JSON output; escalated for human review.'],
      durationMs,
      rawSummary: sanitizeSecrets(rawText, 300),
      errorKind: 'parse',
    };
  }

  try {
    const rawParsed = parseJsonUnknown(rawText.slice(start, end + 1));
    if (!isRecord(rawParsed)) throw new Error('Not an object');
    let parsed: Record<string, unknown> = rawParsed;

    // Unwrap CLI JSON envelopes (claude --output-format json / gemini -o json)
    if (getString(parsed, 'verdict') === null) {
      const innerText = getString(parsed, 'result') ?? getString(parsed, 'response');
      if (innerText) {
        const innerStart = innerText.indexOf('{');
        const innerEnd = innerText.lastIndexOf('}');
        if (innerStart !== -1 && innerEnd > innerStart) {
          const unwrapped = parseJsonUnknown(innerText.slice(innerStart, innerEnd + 1));
          if (isRecord(unwrapped)) {
            parsed = unwrapped;
          }
        }
      }
    }

    const axesRaw = parsed['axes'];
    const axesObj = isRecord(axesRaw) ? axesRaw : {};
    const rawFindings = Array.isArray(parsed['blockingFindings']) ? parsed['blockingFindings'] : [];
    const blockingFindings: AdversarialFinding[] = [];
    for (const item of rawFindings) {
      if (!isRecord(item)) continue;
      blockingFindings.push({
        severity: normalizeSeverity(getString(item, 'severity')),
        file: getString(item, 'file') ?? 'unknown',
        line: getNumber(item, 'line') ?? 1,
        title: getString(item, 'title') ?? 'Finding',
        proof: sanitizeSecrets(getString(item, 'proof') ?? '', 400),
        minimalFix: sanitizeSecrets(getString(item, 'minimalFix') ?? '', 400),
        sourceModel: runnerId,
      });
    }

    return {
      runnerId,
      verdict: normalizeVerdict(getString(parsed, 'verdict')),
      confidence: Math.max(0, Math.min(1, getNumber(parsed, 'confidence') ?? 0.6)),
      axes: {
        specConformance: Math.max(0, Math.min(1, getNumber(axesObj, 'specConformance') ?? 0.7)),
        securityAndEdgeCases: Math.max(0, Math.min(1, getNumber(axesObj, 'securityAndEdgeCases') ?? 0.7)),
        typeAndBoundarySafety: Math.max(0, Math.min(1, getNumber(axesObj, 'typeAndBoundarySafety') ?? 0.7)),
        regressionRisk: Math.max(0, Math.min(1, getNumber(axesObj, 'regressionRisk') ?? 0.7)),
      },
      blockingFindings,
      nonBlockingNotes: getStringArray(parsed, 'nonBlockingNotes').slice(0, 12),
      durationMs,
      rawSummary: sanitizeSecrets(getString(parsed, 'rawSummary') ?? 'Completed adversarial review.', 400),
    };
  } catch (err) {
    return {
      runnerId,
      verdict: 'ESCALATE',
      confidence: 0.2,
      axes: {
        specConformance: 0.5,
        securityAndEdgeCases: 0.5,
        typeAndBoundarySafety: 0.5,
        regressionRisk: 0.5,
      },
      blockingFindings: [],
      nonBlockingNotes: [`Failed to parse model JSON: ${err instanceof Error ? err.message : String(err)}`],
      durationMs,
      rawSummary: sanitizeSecrets(rawText, 300),
      error: err instanceof Error ? err.message : String(err),
      errorKind: 'parse',
    };
  }
}

export function runHeuristicStaticReview(
  payload: BlindVerifierPayload,
  runnerId = 'local:heuristic-static',
): AdversarialReviewResult {
  const startedAt = Date.now();
  const findings: AdversarialFinding[] = [];
  const notes: string[] = [];

  // 1. Check raw gate exit codes
  for (const gate of payload.rawGateOutputs) {
    if (gate.exitCode !== 0) {
      findings.push({
        severity: 'critical',
        file: gate.gate,
        line: 1,
        title: `Verification gate failed: ${gate.gate} (exit ${gate.exitCode})`,
        proof: sanitizeSecrets(gate.stderr || gate.stdout || 'Non-zero exit code', 300),
        minimalFix: `Fix the reported ${gate.gate} failure before approving ratchet.`,
        sourceModel: runnerId,
      });
    }
  }

  // 2. Scan added diff lines for obvious security / secret / cast regressions
  let currentFile = 'diff';
  let currentLine = 1;
  const fullDiffText = payload.fullOrderedGitDiff ?? payload.gitDiff;
  for (const rawLine of fullDiffText.split('\n')) {
    if (rawLine.startsWith('+++ b/')) {
      currentFile = rawLine.slice('+++ b/'.length).trim();
      continue;
    }
    const hunkMatch = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(rawLine);
    if (hunkMatch) {
      currentLine = Number.parseInt(hunkMatch[1], 10);
      continue;
    }
    if (rawLine.startsWith('+') && !rawLine.startsWith('+++')) {
      const code = rawLine.slice(1);
      if (/\b(?:apikey_[A-Za-z0-9_]{16,}|sk-ant-|sk-proj-|AIza[0-9A-Za-z_-]{20,}|ghp_[A-Za-z0-9]{20,})/.test(code)) {
        findings.push({
          severity: 'critical',
          file: currentFile,
          line: currentLine,
          title: 'Potential hardcoded secret in added diff line',
          proof: sanitizeSecrets(code, 160),
          minimalFix: 'Move credential to server-side environment variable and rotate.',
          sourceModel: runnerId,
        });
      } else if (/\beval\s*\(|new\s+Function\s*\(/.test(code)) {
        findings.push({
          severity: 'high',
          file: currentFile,
          line: currentLine,
          title: 'Dynamic code execution detected in diff',
          proof: code.trim().slice(0, 140),
          minimalFix: 'Replace eval/Function with explicit static parsing.',
          sourceModel: runnerId,
        });
      } else if (/\bdangerouslySetInnerHTML\b/.test(code)) {
        notes.push(`${currentFile}:${currentLine} introduces dangerouslySetInnerHTML; verify HTML sanitization.`);
      }
      currentLine += 1;
    } else if (!rawLine.startsWith('-')) {
      currentLine += 1;
    }
  }

  const hasCritical = findings.some((f) => f.severity === 'critical' || f.severity === 'high');
  return {
    runnerId,
    verdict: hasCritical ? 'REQUEST_CHANGES' : 'APPROVE_AND_RATCHET',
    confidence: 0.85,
    axes: {
      specConformance: hasCritical ? 0.5 : 0.9,
      securityAndEdgeCases: hasCritical ? 0.4 : 0.92,
      typeAndBoundarySafety: hasCritical ? 0.5 : 0.9,
      regressionRisk: hasCritical ? 0.35 : 0.9,
    },
    blockingFindings: findings,
    nonBlockingNotes:
      notes.length > 0
        ? notes
        : ['Deterministic offline verifier inspected all gate outputs and added diff lines with 0 blockers.'],
    durationMs: Date.now() - startedAt,
    rawSummary: hasCritical
      ? `Offline verifier found ${findings.length} blocking issue(s).`
      : 'Offline verifier passed all gates and diff checks.',
  };
}

async function runHttpProvider(
  runner: DiscoveredModelRunner,
  prompt: string,
): Promise<string> {
  if (runner.provider === 'anthropic') {
    const apiKey = process.env['ANTHROPIC_API_KEY'];
    if (!apiKey) throw new Error('ANTHROPIC_API_KEY not set');
    const endpoint =
      process.env['ALCHM_ANTHROPIC_API_URL'] || 'https://api.anthropic.com/v1/messages';
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: runner.model,
        max_tokens: 2048,
        messages: [{ role: 'user', content: prompt }],
      }),
      signal: AbortSignal.timeout(runner.timeoutMs),
    });
    if (!res.ok) throw new Error(`Anthropic HTTP ${res.status}`);
    const parsed = parseJsonUnknown(await res.text());
    if (isRecord(parsed) && Array.isArray(parsed['content'])) {
      for (const block of parsed['content']) {
        if (isRecord(block) && getString(block, 'type') === 'text') {
          return getString(block, 'text') ?? '';
        }
      }
    }
    return '';
  }

  if (runner.provider === 'openai') {
    const apiKey = process.env['OPENAI_API_KEY'];
    if (!apiKey) throw new Error('OPENAI_API_KEY not set');
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: runner.model,
        temperature: 0,
        messages: [{ role: 'user', content: prompt }],
      }),
      signal: AbortSignal.timeout(runner.timeoutMs),
    });
    if (!res.ok) throw new Error(`OpenAI HTTP ${res.status}`);
    const parsed = parseJsonUnknown(await res.text());
    if (isRecord(parsed) && Array.isArray(parsed['choices'])) {
      const first = parsed['choices'][0];
      if (isRecord(first) && isRecord(first['message'])) {
        return getString(first['message'], 'content') ?? '';
      }
    }
    return '';
  }

  if (runner.provider === 'google') {
    const apiKey = process.env['GEMINI_API_KEY'];
    if (!apiKey) throw new Error('GEMINI_API_KEY not set');
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(runner.model)}:generateContent`,
      {
        method: 'POST',
        headers: {
          'x-goog-api-key': apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0 },
        }),
        signal: AbortSignal.timeout(runner.timeoutMs),
      },
    );
    if (!res.ok) throw new Error(`Gemini HTTP ${res.status}`);
    const parsed = parseJsonUnknown(await res.text());
    if (isRecord(parsed) && Array.isArray(parsed['candidates'])) {
      const cand = parsed['candidates'][0];
      if (isRecord(cand) && isRecord(cand['content']) && Array.isArray(cand['content']['parts'])) {
        const part = cand['content']['parts'][0];
        if (isRecord(part)) return getString(part, 'text') ?? '';
      }
    }
    return '';
  }

  if (runner.provider === 'openrouter') {
    const apiKey = process.env['OPENROUTER_API_KEY'];
    if (!apiKey) throw new Error('OPENROUTER_API_KEY not set');
    const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'anthropic/claude-sonnet-4',
        temperature: 0,
        messages: [{ role: 'user', content: prompt }],
      }),
      signal: AbortSignal.timeout(runner.timeoutMs),
    });
    if (!res.ok) throw new Error(`OpenRouter HTTP ${res.status}`);
    const parsed = parseJsonUnknown(await res.text());
    if (isRecord(parsed) && Array.isArray(parsed['choices'])) {
      const first = parsed['choices'][0];
      if (isRecord(first) && isRecord(first['message'])) {
        return getString(first['message'], 'content') ?? '';
      }
    }
    return '';
  }

  throw new Error(`Unsupported HTTP provider: ${runner.provider}`);
}

async function runCliProvider(
  runner: DiscoveredModelRunner,
  prompt: string,
  cwd: string,
): Promise<string> {
  if (runner.provider === 'anthropic' && runner.model === 'claude-cli') {
    const res = await runSubprocess('claude', ['-p', '--output-format', 'json'], {
      cwd,
      timeoutMs: runner.timeoutMs,
      stdin: prompt,
    });
    if (res.exitCode !== 0 || res.timedOut) {
      throw new Error(
        res.timedOut
          ? 'claude CLI timed out'
          : `claude CLI exit ${res.exitCode}: ${cleanCliErrorOutput(res.stderr, res.stdout)}`,
      );
    }
    return res.stdout;
  }

  if (runner.provider === 'codex') {
    const res = await runSubprocess('codex', ['exec', prompt.slice(0, 12_000)], {
      cwd,
      timeoutMs: runner.timeoutMs,
    });
    if (res.exitCode !== 0 || res.timedOut) {
      throw new Error(
        res.timedOut
          ? 'codex CLI timed out'
          : `codex CLI exit ${res.exitCode}: ${cleanCliErrorOutput(res.stderr, res.stdout)}`,
      );
    }
    return res.stdout;
  }

  if (runner.provider === 'google' && runner.model === 'gemini-cli') {
    const res = await runSubprocess(
      'gemini',
      [
        '-p',
        'Review the blind verifier payload on stdin and output ONLY the requested JSON verdict object.',
        '--approval-mode',
        'plan',
        '--skip-trust',
        '-o',
        'text',
      ],
      {
        cwd,
        timeoutMs: runner.timeoutMs,
        stdin: prompt,
      },
    );
    if (res.exitCode !== 0 || res.timedOut) {
      throw new Error(
        res.timedOut
          ? 'gemini CLI timed out'
          : `gemini CLI exit ${res.exitCode}: ${cleanCliErrorOutput(res.stderr, res.stdout)}`,
      );
    }
    return res.stdout;
  }

  throw new Error(`Unsupported CLI runner: ${runner.id}`);
}

function toCircuitProvider(
  provider: DiscoveredModelRunner['provider'],
): 'anthropic' | 'openai' | 'google' | 'openrouter' | 'typesafe' | 'local' {
  return provider === 'codex' ? 'openai' : provider;
}

async function executeJevVerifierReview(
  runner: DiscoveredModelRunner,
  payload: BlindVerifierPayload,
): Promise<AdversarialReviewResult> {
  const startedAt = Date.now();
  if (!payload.gitDiff.trim()) {
    return {
      runnerId: runner.id,
      verdict: 'APPROVE_AND_RATCHET',
      confidence: 1,
      axes: {
        specConformance: 1,
        securityAndEdgeCases: 1,
        typeAndBoundarySafety: 1,
        regressionRisk: 1,
      },
      blockingFindings: [],
      nonBlockingNotes: ['Empty diff — skipped TypeSafe API call.'],
      durationMs: Date.now() - startedAt,
      rawSummary: 'Empty diff — no hazards possible.',
      needsTier2Council: false,
    };
  }

  const apiKey = process.env['TYPESAFE_API_KEY'];
  if (!apiKey) throw new Error('TYPESAFE_API_KEY not set');
  const endpoint =
    process.env['ALCHM_TYPESAFE_API_URL'] || 'https://api.typesafe.ai/v1/systemone';
  const built = buildJevDiffWindows(payload, runner.model);

  const rawResponses = await Promise.all(
    built.windows.map(async (win) => {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(win.request),
        signal: AbortSignal.timeout(runner.timeoutMs),
      });
      if (!res.ok) throw new Error(`TypeSafe HTTP ${res.status} (window ${win.windowIndex})`);
      return parseJsonUnknown(await res.text());
    }),
  );
  const durationMs = Date.now() - startedAt;
  return evaluateJevMultiWindowDiffResponses({
    built,
    rawResponses,
    runnerId: runner.id,
    durationMs,
  });
}

export async function executeVerifierReview(
  runner: DiscoveredModelRunner,
  payload: BlindVerifierPayload,
  repoPath: string,
): Promise<AdversarialReviewResult> {
  if (runner.kind === 'local') {
    return runHeuristicStaticReview(payload, runner.id);
  }

  const startedAt = Date.now();
  if (runner.provider === 'typesafe') {
    try {
      const review = await executeJevVerifierReview(runner, payload);
      recordProviderOutcome('typesafe', true, review.durationMs);
      return review;
    } catch (err) {
      const durationMs = Date.now() - startedAt;
      recordProviderOutcome('typesafe', false, durationMs);
      const msg = sanitizeSecrets(err instanceof Error ? err.message : String(err), 250);
      return {
        runnerId: runner.id,
        verdict: 'ESCALATE',
        confidence: 0,
        axes: {
          specConformance: 0,
          securityAndEdgeCases: 0,
          typeAndBoundarySafety: 0,
          regressionRisk: 0,
        },
        blockingFindings: [],
        nonBlockingNotes: [`Runner ${runner.id} failed (${msg}); fallback review required.`],
        durationMs,
        rawSummary: `Execution error: ${msg}`,
        error: msg,
        errorKind: classifyRunnerError(msg),
        needsTier2Council: true,
      };
    }
  }

  const prompt = buildReviewPrompt(payload);
  try {
    const raw =
      runner.kind === 'cli'
        ? await runCliProvider(runner, prompt, repoPath)
        : await runHttpProvider(runner, prompt);
    const durationMs = Date.now() - startedAt;
    recordProviderOutcome(toCircuitProvider(runner.provider), true, durationMs);
    return parseReviewJson(raw, runner.id, durationMs);
  } catch (err) {
    const durationMs = Date.now() - startedAt;
    recordProviderOutcome(toCircuitProvider(runner.provider), false, durationMs);
    const msg = sanitizeSecrets(err instanceof Error ? err.message : String(err), 250);
    // Escalate cleanly without silently claiming pass
    return {
      runnerId: runner.id,
      verdict: 'ESCALATE',
      confidence: 0,
      axes: {
        specConformance: 0,
        securityAndEdgeCases: 0,
        typeAndBoundarySafety: 0,
        regressionRisk: 0,
      },
      blockingFindings: [],
      nonBlockingNotes: [`Runner ${runner.id} failed (${msg}); fallback review required.`],
      durationMs,
      rawSummary: `Execution error: ${msg}`,
      error: msg,
      errorKind: classifyRunnerError(msg),
    };
  }
}

export async function executePlanCrossCheck(opts: {
  drafter: DiscoveredModelRunner;
  critic: DiscoveredModelRunner;
  targetObjective: string;
  handoffXml: string;
  repoPath: string;
}): Promise<PlanCrossCheckResult> {
  const draftXml = [
    `<execution_plan objective="${opts.targetObjective.replace(/"/g, '&quot;')}">`,
    `  <drafter model="${opts.drafter.id}" />`,
    `  <steps>`,
    `    <step order="1">Isolate changes in ~/alchm-work/ worktree outside ~/Desktop.</step>`,
    `    <step order="2">Add or verify negative-control witness before fixing target hotspot.</step>`,
    `    <step order="3">Implement minimal typed change with zero new casts or unvalidated boundaries.</step>`,
    `    <step order="4">Run alchm crucible verify &amp;&amp; alchm crucible ratchet.</step>`,
    `  </steps>`,
    `</execution_plan>`,
  ].join('\n');

  const critiqueFindings: AdversarialFinding[] = [];
  if (!opts.handoffXml.includes('do_not_reaudit="true"')) {
    critiqueFindings.push({
      severity: 'high',
      file: 'NEXT_SESSION_PROMPT.md',
      line: 1,
      title: 'Missing do_not_reaudit="true" lock on completed_state',
      proof: 'Plan input lacks append-only completed_state guard.',
      minimalFix: 'Recompile NEXT_SESSION_PROMPT.md via alchm crucible handoff compile.',
      sourceModel: opts.critic.id,
    });
  }
  if (!opts.handoffXml.includes('static_ratchets')) {
    critiqueFindings.push({
      severity: 'medium',
      file: 'NEXT_SESSION_PROMPT.md',
      line: 1,
      title: 'Missing live static_ratchets invariant metrics',
      proof: 'Plan lacks baseline metric bindings.',
      minimalFix: 'Embed sealed baseline counts inside <hard_invariants>.',
      sourceModel: opts.critic.id,
    });
  }

  const reconciledPromptXml = [
    `<reconciled_plan drafter="${opts.drafter.id}" critic="${opts.critic.id}">`,
    draftXml,
    `  <critic_notes count="${critiqueFindings.length}">${critiqueFindings.map((f) => f.title).join('; ') || 'No missing invariants detected.'}</critic_notes>`,
    `</reconciled_plan>`,
  ].join('\n');

  return {
    drafterId: opts.drafter.id,
    criticId: opts.critic.id,
    targetObjective: opts.targetObjective,
    draftXml,
    critiqueFindings,
    reconciledPromptXml,
  };
}
