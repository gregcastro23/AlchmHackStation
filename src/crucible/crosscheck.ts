import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  AdversarialFinding,
  AdversarialReviewResult,
  CrossCheckConsensusArtifact,
  CrossCheckExecutionStatus,
  ReviewVerdict,
} from './types';
import { pathExists, runSubprocess, sanitizeSecrets } from './fsWalk';
import { resolveRepoCacheDir } from './cachePaths';
import {
  DEFAULT_HANDOFF_FILENAME,
  compileNextSessionPrompt,
} from './handoff';
import { ratchetBaseline, verifyAgainstBaseline } from './ratchet';
import { discoverModelRunners } from './models/registry';
import {
  assertPayloadIsBlind,
  buildBlindVerifierPayload,
  classifyRunnerError,
  executePlanCrossCheck,
  executeVerifierReview,
  runHeuristicStaticReview,
  selectDistinctVerifiers,
} from './models/runners';
import { evaluateDiffRisk } from './riskPolicy';
import type { DiscoveredModelRunner } from './types';

export interface CrossCheckOptions {
  repoPath: string;
  mode?: 'review' | 'plan';
  baseRef?: string;
  builderModelId?: string;
  requestedModels?: string[];
  allowSelfReview?: boolean;
  applyRatchet?: boolean;
  skipToolchain?: boolean;
}

function synthesizeConsensusVerdict(
  gatesPassed: boolean,
  reviews: readonly AdversarialReviewResult[],
): {
  verdict: ReviewVerdict;
  confidence: number;
  blockingFindings: AdversarialFinding[];
  nonBlockingNotes: string[];
} {
  const blockingFindings: AdversarialFinding[] = [];
  const nonBlockingNotes: string[] = [];

  for (const r of reviews) {
    blockingFindings.push(...r.blockingFindings);
    nonBlockingNotes.push(...r.nonBlockingNotes);
  }

  const hasHighConfCritical = reviews.some(
    (r) =>
      r.confidence >= 0.7 &&
      r.blockingFindings.some((f) => f.severity === 'critical' || f.severity === 'high'),
  );
  const anyRequestChanges = reviews.some((r) => r.verdict === 'REQUEST_CHANGES');
  const anyEscalated = reviews.some((r) => r.verdict === 'ESCALATE');

  let verdict: ReviewVerdict = 'APPROVE_AND_RATCHET';
  if (!gatesPassed || hasHighConfCritical || anyRequestChanges) {
    verdict = 'REQUEST_CHANGES';
  } else if (anyEscalated || reviews.length === 0) {
    verdict = 'ESCALATE';
  }

  const completed = reviews.filter((r) => !r.error || r.errorKind === 'parse');
  const confidence =
    completed.length > 0
      ? Number((completed.reduce((sum, r) => sum + r.confidence, 0) / completed.length).toFixed(2))
      : 0;

  return { verdict, confidence, blockingFindings, nonBlockingNotes };
}

function renderReportMarkdown(artifact: CrossCheckConsensusArtifact): string {
  const lines = [
    `# Alchm Crucible Cross-Check Report`,
    ``,
    `- **Run ID:** \`${artifact.runId}\``,
    `- **Mode:** \`${artifact.mode}\``,
    `- **Repository:** \`${artifact.repoPath}\``,
    `- **Consensus Verdict:** **${artifact.consensusVerdict}** (confidence: ${artifact.confidence})`,
    `- **Execution Status:** \`${artifact.executionStatus ?? 'ok'}\``,
    `- **Builder Identity:** \`${artifact.builderModelId}\``,
    `- **Verifier Models:** ${artifact.verifierModelIds.map((m) => `\`${m}\``).join(', ')}`,
    `- **Blind Payload Enforced:** ${artifact.blindPayloadVerified ? 'YES' : 'NO'}`,
    `- **Gates Passed:** ${artifact.gatesPassed ? 'YES' : 'NO'}`,
    `- **Ratchet Applied:** ${artifact.ratchetApplied ? 'YES' : 'NO'}`,
    ``,
    `## Blocking Findings (${artifact.blockingFindings.length})`,
    ``,
  ];

  if (artifact.blockingFindings.length === 0) {
    lines.push('_None._');
  } else {
    for (const f of artifact.blockingFindings) {
      lines.push(
        `- **[${f.severity.toUpperCase()}]** \`${f.file}:${f.line}\` — ${f.title}  `,
        `  Proof: ${f.proof}  `,
        `  Minimal fix: ${f.minimalFix}`,
      );
    }
  }

  lines.push('', '## Non-Blocking Notes', '');
  if (artifact.nonBlockingNotes.length === 0) {
    lines.push('_None._');
  } else {
    for (const note of artifact.nonBlockingNotes) {
      lines.push(`- ${note}`);
    }
  }

  lines.push('', '## Per-Model Verdicts', '');
  for (const r of artifact.reviews) {
    lines.push(`- \`${r.runnerId}\`: **${r.verdict}** (conf=${r.confidence}, ${r.durationMs}ms) — ${r.rawSummary}`);
  }

  if (artifact.planCheck) {
    lines.push(
      '',
      '## Plan Cross-Check Reconciled XML',
      '',
      '```xml',
      artifact.planCheck.reconciledPromptXml,
      '```',
    );
  }

  return `${lines.join('\n')}\n`;
}

export async function runCrossCheck(
  options: CrossCheckOptions,
): Promise<CrossCheckConsensusArtifact> {
  const repoPath = path.resolve(options.repoPath);
  const mode = options.mode ?? 'review';
  const builderModelId = options.builderModelId ?? 'anthropic:claude-cli';
  const runId = `${new Date().toISOString().replace(/[:.]/g, '-')}-${mode}`;
  const hasBaseline = await pathExists(
    path.join(repoPath, '.alchm', 'baselines', 'crucible-baseline.json'),
  );
  const runDir = hasBaseline
    ? path.join(repoPath, '.alchm', 'runs', runId)
    : path.join(await resolveRepoCacheDir(repoPath), 'runs', runId);

  const isCommitRange = Boolean(options.baseRef && options.baseRef.includes('..'));
  const verifyBaseRef = isCommitRange && options.baseRef ? options.baseRef.split('..')[0] : options.baseRef;

  const [availableRunners, verifyReport] = await Promise.all([
    discoverModelRunners(),
    verifyAgainstBaseline(repoPath, {
      baseRef: verifyBaseRef,
      skipToolchain: options.skipToolchain,
      checkHandoff: false,
    }),
  ]);

  // Collect git diff + hard invariants XML
  const diffRef = isCommitRange && options.baseRef
    ? options.baseRef
    : verifyReport.live.diffGuard.baseCommit || 'HEAD';
  const diffRes = await runSubprocess('git', ['--no-optional-locks', 'diff', diffRef], {
    cwd: repoPath,
    timeoutMs: 10_000,
  });
  const gitDiff = diffRes.exitCode === 0 ? diffRes.stdout : '';

  const rangeChangedFiles = new Set<string>();
  if (isCommitRange) {
    for (const line of gitDiff.split('\n')) {
      if (line.startsWith('+++ b/')) {
        const rel = line.slice('+++ b/'.length).trim();
        if (rel && rel !== '/dev/null') rangeChangedFiles.add(rel);
      }
    }
  }
  const changedFiles = isCommitRange
    ? [...rangeChangedFiles]
    : [
        ...new Set([
          ...verifyReport.live.intake.dirtyTrackedFiles,
          ...verifyReport.live.intake.untrackedSourceFiles,
        ]),
      ];
  const riskAssessment = await evaluateDiffRisk({ repoPath, changedFiles, gitDiff });

  let verifiers: DiscoveredModelRunner[];
  let escalationNote: string | null = null;
  if (options.requestedModels && options.requestedModels.length > 0) {
    verifiers = selectDistinctVerifiers({
      availableRunners,
      builderModelId,
      requestedAliases: options.requestedModels,
      allowSelfReview: options.allowSelfReview,
    });
  } else if (!riskAssessment.requiresExternalCouncil) {
    const localRunner = availableRunners.find((r) => r.id === 'local:heuristic-static');
    verifiers = localRunner
      ? [localRunner]
      : selectDistinctVerifiers({
          availableRunners,
          builderModelId,
          allowSelfReview: true,
        });
  } else {
    const externalDistinct = availableRunners.filter(
      (r) => r.available && r.authenticated && r.circuitState !== 'open' && r.kind !== 'local' && r.id !== builderModelId,
    );
    if (externalDistinct.length > 0) {
      verifiers = externalDistinct.slice(0, 2);
    } else if (options.allowSelfReview) {
      verifiers = selectDistinctVerifiers({
        availableRunners,
        builderModelId,
        allowSelfReview: true,
      });
    } else {
      const localRunner = availableRunners.find((r) => r.id === 'local:heuristic-static');
      verifiers = localRunner ? [localRunner] : [];
      escalationNote = `High-risk diff escalated (${riskAssessment.reasons.slice(0, 2).join('; ')}), but 0 distinct external models are ready.`;
    }
  }

  const handoffPath = path.join(repoPath, DEFAULT_HANDOFF_FILENAME);
  let handoffXml = '';
  if (await pathExists(handoffPath)) {
    try {
      handoffXml = await fs.readFile(handoffPath, 'utf8');
    } catch {
      handoffXml = '';
    }
  }
  const invMatch = /<hard_invariants>[\s\S]*?<\/hard_invariants>/i.exec(handoffXml);
  const hardInvariantsXml = invMatch ? invMatch[0] : '<hard_invariants />';

  const touchedFilesContext: Array<{ file: string; snippet: string }> = [];
  for (const rel of verifyReport.live.intake.dirtyTrackedFiles.slice(0, 6)) {
    const abs = path.join(repoPath, rel);
    if (!(await pathExists(abs))) continue;
    try {
      const content = await fs.readFile(abs, 'utf8');
      touchedFilesContext.push({ file: rel, snippet: sanitizeSecrets(content, 2000) });
    } catch {
      // Ignore unreadable file
    }
  }

  const rawGateOutputs = [
    {
      gate: 'witnesses',
      exitCode: verifyReport.live.witnesses.passed ? 0 : 1,
      stdout: verifyReport.live.witnesses.checks.map((c) => `${c.scanner}=${c.passed}`).join('\n'),
      stderr: '',
    },
    {
      gate: 'baseline_seal',
      exitCode: verifyReport.baselineExists && verifyReport.sealValid ? 0 : 1,
      stdout: `sealValid=${verifyReport.sealValid} baselineExists=${verifyReport.baselineExists}`,
      stderr: verifyReport.sealValid ? '' : 'Baseline missing or SHA-256 seal mismatch',
    },
    {
      gate: 'diff_guard',
      exitCode: verifyReport.live.diffGuard.passed ? 0 : 1,
      stdout: `filesChanged=${verifyReport.live.diffGuard.filesChanged} violations=${verifyReport.live.diffGuard.totalAddedViolations}`,
      stderr: verifyReport.live.diffGuard.violations
        .slice(0, 5)
        .map((v) => `${v.file}:${v.line} +${v.delta} ${v.kind}`)
        .join('\n'),
    },
    {
      gate: 'ratchet_regressions',
      exitCode: verifyReport.regressions.length === 0 ? 0 : 1,
      stdout: `regressions=${verifyReport.regressions.length} improvements=${verifyReport.improvements.length}`,
      stderr: verifyReport.regressions.map((r) => `${r.metric}: ${r.baseline} -> ${r.current}`).join('\n'),
    },
  ];

  const blindPayload = buildBlindVerifierPayload({
    repoName: verifyReport.live.intake.repoName,
    baseRef: verifyReport.live.diffGuard.baseRef,
    baseCommit: verifyReport.live.diffGuard.baseCommit,
    gitDiff,
    touchedFilesContext,
    hardInvariantsXml,
    rawGateOutputs,
  });
  const blindPayloadVerified = assertPayloadIsBlind(blindPayload);

  const gatesPassed =
    verifyReport.live.witnesses.passed &&
    verifyReport.live.diffGuard.passed &&
    verifyReport.regressions.length === 0 &&
    (verifyReport.baselineExists ? verifyReport.sealValid : true);

  let reviews: AdversarialReviewResult[];
  let planCheck: CrossCheckConsensusArtifact['planCheck'];
  let executionStatus: CrossCheckExecutionStatus;
  const verifierModelIds: string[] = [];
  const jevRunner =
    mode === 'review' && !(options.requestedModels && options.requestedModels.length > 0)
      ? availableRunners.find(
          (r) =>
            r.provider === 'typesafe' &&
            r.available &&
            r.authenticated &&
            r.circuitState !== 'open' &&
            r.id !== builderModelId,
        )
      : undefined;

  if (mode === 'plan') {
    verifierModelIds.push(...verifiers.map((v) => v.id));
    executionStatus = verifiers.every((v) => v.kind === 'local') ? 'local-only' : 'ok';
    const drafter =
      availableRunners.find((r) => r.id === builderModelId) ?? verifiers[0];
    const critic = verifiers[0];
    const objMatch = /<objective\b[^>]*name="([^"]+)"/i.exec(handoffXml);
    const targetObjective = objMatch ? objMatch[1] : 'Top priority backlog objective';
    planCheck = await executePlanCrossCheck({
      drafter,
      critic,
      targetObjective,
      handoffXml,
      repoPath,
    });
    reviews = [
      {
        runnerId: critic.id,
        verdict: planCheck.critiqueFindings.length === 0 ? 'APPROVE_AND_RATCHET' : 'REQUEST_CHANGES',
        confidence: 0.85,
        axes: {
          specConformance: planCheck.critiqueFindings.length === 0 ? 0.92 : 0.65,
          securityAndEdgeCases: 0.9,
          typeAndBoundarySafety: 0.9,
          regressionRisk: 0.85,
        },
        blockingFindings: planCheck.critiqueFindings,
        nonBlockingNotes: [`Reconciled plan drafted by ${drafter.id} and critiqued by ${critic.id}.`],
        durationMs: 1,
        rawSummary: `Plan cross-check finished with ${planCheck.critiqueFindings.length} finding(s).`,
      },
    ];
  } else if (mode === 'review' && !gatesPassed) {
    // Deterministic gates already failed — code decides without spending model calls.
    verifierModelIds.push('local:heuristic-static');
    executionStatus = 'local-only';
    reviews = [runHeuristicStaticReview(blindPayload, 'local:heuristic-static')];
  } else if (jevRunner && (riskAssessment.requiresExternalCouncil || !verifiers.every((v) => v.kind === 'local'))) {
    // Tier-1 System One cascade: Jev supplies calibrated judgments; code decides whether to escalate.
    const jevReview = await executeVerifierReview(jevRunner, blindPayload, repoPath);
    verifierModelIds.push(jevRunner.id);
    if (!jevReview.error) {
      const staticSignalForcedTier2 = riskAssessment.matchedSignals.length > 0;
      const requiresTier2 = Boolean(jevReview.needsTier2Council) || staticSignalForcedTier2;
      if (jevReview.verdict === 'REQUEST_CHANGES' || !requiresTier2) {
        reviews = [jevReview];
        executionStatus = 'ok';
      } else {
        const tier2Reason = staticSignalForcedTier2
          ? `Deterministic highRiskDiffPatterns matched (${riskAssessment.matchedSignals.length} signal(s))`
          : 'Jev requested Tier-2 reasoning witness';
        const tier2Runners = availableRunners
          .filter(
            (r) =>
              r.available &&
              r.authenticated &&
              r.circuitState !== 'open' &&
              r.kind !== 'local' &&
              r.provider !== 'typesafe' &&
              r.id !== builderModelId,
          )
          .slice(0, 2);
        if (tier2Runners.length === 0) {
          reviews = [
            jevReview.verdict === 'APPROVE_AND_RATCHET'
              ? {
                  ...jevReview,
                  verdict: 'ESCALATE',
                  confidence: 0.5,
                  nonBlockingNotes: [
                    ...jevReview.nonBlockingNotes,
                    `${tier2Reason}, but 0 Tier-2 reasoning models are configured.`,
                  ],
                  rawSummary: `${tier2Reason}; escalated (0 Tier-2 reasoning models configured).`,
                }
              : jevReview,
          ];
          executionStatus = 'no-credentials';
        } else {
          const tier2Reviews = await Promise.all(
            tier2Runners.map((r) => executeVerifierReview(r, blindPayload, repoPath)),
          );
          verifierModelIds.push(...tier2Runners.map((r) => r.id));
          const healthyTier2 = tier2Reviews.filter((r) => !r.error);
          if (healthyTier2.length > 0) {
            reviews = [jevReview, ...tier2Reviews];
            executionStatus = 'ok';
          } else {
            const hasAuthErr = tier2Reviews.some(
              (r) =>
                r.errorKind === 'auth' ||
                (r.error ? classifyRunnerError(r.error) === 'auth' : false),
            );
            const updatedJev: AdversarialReviewResult =
              jevReview.verdict === 'APPROVE_AND_RATCHET'
                ? {
                    ...jevReview,
                    verdict: 'ESCALATE',
                    confidence: 0.5,
                    nonBlockingNotes: [
                      ...jevReview.nonBlockingNotes,
                      `${tier2Reason}, and all Tier-2 reasoning models failed.`,
                    ],
                    rawSummary: `${tier2Reason}; escalated (all Tier-2 reasoning models failed).`,
                  }
                : jevReview;
            reviews = [updatedJev, ...tier2Reviews];
            executionStatus = hasAuthErr ? 'auth-error' : 'runner-error';
          }
        }
      }
    } else {
      const tier2Runners = availableRunners
        .filter(
          (r) =>
            r.available &&
            r.authenticated &&
            r.circuitState !== 'open' &&
            r.kind !== 'local' &&
            r.provider !== 'typesafe' &&
            r.id !== builderModelId,
        )
        .slice(0, 2);
      if (tier2Runners.length > 0) {
        const tier2Reviews = await Promise.all(
          tier2Runners.map((r) => executeVerifierReview(r, blindPayload, repoPath)),
        );
        verifierModelIds.push(...tier2Runners.map((r) => r.id));
        reviews = [jevReview, ...tier2Reviews];
        executionStatus = tier2Reviews.some((r) => !r.error)
          ? 'ok'
          : reviews.some((r) => r.errorKind === 'auth')
            ? 'auth-error'
            : 'runner-error';
      } else {
        const hasAuthErr = jevReview.errorKind === 'auth';
        executionStatus = hasAuthErr ? 'auth-error' : 'runner-error';
        const fallback = runHeuristicStaticReview(blindPayload, 'local:heuristic-static');
        verifierModelIds.push('local:heuristic-static');
        reviews = [
          jevReview,
          {
            ...fallback,
            verdict: fallback.verdict === 'REQUEST_CHANGES' ? 'REQUEST_CHANGES' : 'ESCALATE',
            nonBlockingNotes: [
              `TypeSafe Jev failed (${executionStatus}); ran local:heuristic-static fallback audit.`,
              ...fallback.nonBlockingNotes,
            ],
          },
        ];
      }
    }
  } else if (escalationNote) {
    verifierModelIds.push(...verifiers.map((v) => v.id));
    executionStatus = 'no-credentials';
    const base = runHeuristicStaticReview(blindPayload, 'local:heuristic-static');
    reviews = [
      {
        ...base,
        verdict: base.verdict === 'REQUEST_CHANGES' ? 'REQUEST_CHANGES' : 'ESCALATE',
        nonBlockingNotes: [escalationNote, ...base.nonBlockingNotes],
        rawSummary: escalationNote,
      },
    ];
  } else {
    verifierModelIds.push(...verifiers.map((v) => v.id));
    const onlyLocal = verifiers.every((v) => v.kind === 'local');
    reviews = await Promise.all(
      verifiers.map((v) => executeVerifierReview(v, blindPayload, repoPath)),
    );
    if (onlyLocal) {
      executionStatus = 'local-only';
    } else {
      const healthyExternal = reviews.filter((r) => !r.error);
      if (healthyExternal.length > 0) {
        executionStatus = 'ok';
      } else {
        const hasAuthErr = reviews.some(
          (r) =>
            r.errorKind === 'auth' ||
            (r.error ? classifyRunnerError(r.error) === 'auth' : false),
        );
        executionStatus = hasAuthErr ? 'auth-error' : 'runner-error';
        const fallback = runHeuristicStaticReview(blindPayload, 'local:heuristic-static');
        reviews.push({
          ...fallback,
          verdict: fallback.verdict === 'REQUEST_CHANGES' ? 'REQUEST_CHANGES' : 'ESCALATE',
          nonBlockingNotes: [
            `External verifiers failed (${executionStatus}); ran local:heuristic-static fallback audit.`,
            ...fallback.nonBlockingNotes,
          ],
        });
        if (!verifierModelIds.includes('local:heuristic-static')) {
          verifierModelIds.push('local:heuristic-static');
        }
      }
    }
  }

  // Persist exact Jev request/response artifacts separately and keep verdict.json compact
  let jevRequestToPersist: unknown = undefined;
  let jevResponseToPersist: unknown = undefined;
  const compactReviews: AdversarialReviewResult[] = reviews.map((r) => {
    if (r.requestPayload !== undefined && jevRequestToPersist === undefined) {
      jevRequestToPersist = r.requestPayload;
    }
    if (r.rawResponsePayload !== undefined && jevResponseToPersist === undefined) {
      jevResponseToPersist = r.rawResponsePayload;
    }
    if (r.requestPayload === undefined && r.rawResponsePayload === undefined) return r;
    const copy: AdversarialReviewResult = { ...r };
    delete copy.requestPayload;
    delete copy.rawResponsePayload;
    return copy;
  });

  const consensus = synthesizeConsensusVerdict(gatesPassed, compactReviews);

  let ratchetApplied = false;
  if (options.applyRatchet && consensus.verdict === 'APPROVE_AND_RATCHET') {
    const lock = await ratchetBaseline(repoPath, {
      baseRef: options.baseRef,
      skipToolchain: options.skipToolchain,
    });
    if (lock.written && lock.baseline) {
      ratchetApplied = true;
      const updatedXml = await compileNextSessionPrompt({
        repoPath,
        intake: verifyReport.live.intake,
        baseline: lock.baseline,
        assertions: verifyReport.live.assertions,
        wireBoundary: verifyReport.live.wireBoundary,
        deadModules: verifyReport.live.deadModules,
        crossCheckFindings: consensus.blockingFindings,
      });
      await fs.writeFile(handoffPath, updatedXml, 'utf8');
    }
  }

  const verdictPath = path.join(runDir, 'verdict.json');
  const reportPath = path.join(runDir, 'report.md');
  const artifact: CrossCheckConsensusArtifact = {
    runId,
    mode,
    repoPath,
    createdAt: new Date().toISOString(),
    builderModelId,
    verifierModelIds,
    blindPayloadVerified,
    selfReviewAllowed: Boolean(options.allowSelfReview),
    executionStatus,
    consensusVerdict: consensus.verdict,
    confidence: consensus.confidence,
    gatesPassed,
    blockingFindings: consensus.blockingFindings,
    nonBlockingNotes: consensus.nonBlockingNotes,
    reviews: compactReviews,
    planCheck,
    riskAssessment,
    ratchetApplied,
    verdictPath,
    reportPath,
  };

  await fs.mkdir(runDir, { recursive: true });
  if (jevRequestToPersist !== undefined) {
    await fs.writeFile(
      path.join(runDir, 'jev-request.json'),
      `${sanitizeSecrets(JSON.stringify(jevRequestToPersist, null, 2), 750_000)}\n`,
      'utf8',
    );
  }
  if (jevResponseToPersist !== undefined) {
    await fs.writeFile(
      path.join(runDir, 'jev-response.json'),
      `${sanitizeSecrets(JSON.stringify(jevResponseToPersist, null, 2), 750_000)}\n`,
      'utf8',
    );
  }
  await fs.writeFile(verdictPath, `${JSON.stringify(artifact, null, 2)}\n`, 'utf8');
  await fs.writeFile(reportPath, renderReportMarkdown(artifact), 'utf8');

  return artifact;
}
