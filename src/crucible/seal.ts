import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  CrucibleSealReport,
  FormattedViolation,
} from './types';
import { inspectCodebase } from './intake';
import {
  DEFAULT_HANDOFF_FILENAME,
  compileNextSessionPrompt,
  verifyNextSessionPrompt,
} from './handoff';
import {
  captureBaseline,
  ratchetBaseline,
  readBaselineArtifact,
  verifyAgainstBaseline,
} from './ratchet';
import {
  computeWorkspaceTreeState,
  readMatchingReceipt,
  writeVerifyReceipt,
} from './receipt';

export interface CrucibleSealOptions {
  baseRef?: string;
  skipToolchain?: boolean;
  noCache?: boolean;
  init?: boolean;
  compileHandoff?: boolean;
}

export async function runCrucibleSeal(
  rawRepoPath: string,
  options: CrucibleSealOptions = {},
): Promise<CrucibleSealReport> {
  const startedAt = Date.now();
  const repoPath = path.resolve(rawRepoPath);
  const handoffPath = path.join(repoPath, DEFAULT_HANDOFF_FILENAME);

  let baseline = await readBaselineArtifact(repoPath);
  if (!baseline || options.init) {
    if (!baseline && !options.init) {
      return {
        passed: false,
        usedCleanReceipt: false,
        ratchetWritten: false,
        handoffCompiled: false,
        receiptKind: 'dirty_worktree',
        durationMs: Date.now() - startedAt,
        healthOverall: 0,
        sealSha256: null,
        eslintWarnings: 0,
        baselineWarnings: 0,
        diffViolations: 0,
        regressions: [],
        improvements: [],
        graduatedZeroGates: [],
        violations: [
          {
            file: '.alchm/baselines/crucible-baseline.json',
            line: 1,
            kind: 'MISSING_BASELINE',
            message: 'No baseline found. Pass --init to initialize.',
          },
        ],
      };
    }
    const captured = await captureBaseline(repoPath, {
      baseRef: options.baseRef,
      skipToolchain: options.skipToolchain,
      force: true,
    });
    baseline = captured.artifact;
  }

  const preTreeState = await computeWorkspaceTreeState(repoPath, baseline.sealSha256);

  // Clean-tree HEAD receipt fast path (NEVER accepts dirty_worktree receipts!)
  if (!options.noCache && !options.compileHandoff) {
    const cleanReceipt = await readMatchingReceipt(repoPath, preTreeState, {
      requireCleanHead: true,
      requireFullTier: true,
    });
    if (cleanReceipt) {
      return {
        passed: true,
        usedCleanReceipt: true,
        ratchetWritten: false,
        handoffCompiled: false,
        receiptKind: 'clean_head',
        durationMs: Date.now() - startedAt,
        healthOverall: cleanReceipt.healthOverall,
        sealSha256: baseline.sealSha256,
        eslintWarnings: cleanReceipt.eslintWarnings,
        baselineWarnings: cleanReceipt.baselineWarnings,
        diffViolations: cleanReceipt.diffViolations,
        regressions: [],
        improvements: [],
        graduatedZeroGates: [],
        violations: [],
      };
    }
  }

  // Full-graph verification (always ignores dirty receipts)
  const report = await verifyAgainstBaseline(repoPath, {
    baseRef: options.baseRef,
    skipToolchain: options.skipToolchain,
    useCache: false,
    checkHandoff: false,
  });

  const violations: FormattedViolation[] = [];

  if (!report.sealValid) {
    violations.push({
      file: '.alchm/baselines/crucible-baseline.json',
      line: 1,
      kind: 'SEAL_MISMATCH',
      message: 'Baseline SHA-256 seal mismatch (hand-edited or corrupted).',
    });
  }

  if (!report.live.witnesses.passed) {
    for (const check of report.live.witnesses.checks) {
      if (!check.passed) {
        violations.push({
          file: `src/crucible/${check.scanner}`,
          line: 1,
          kind: 'WITNESS_FAILURE',
          message: check.detail,
        });
      }
    }
  }

  for (const dv of report.live.diffGuard.violations) {
    violations.push({
      file: dv.file,
      line: dv.line,
      kind: dv.kind,
      message: `+${dv.delta} ${dv.snippet}`,
    });
  }

  if (violations.length > 0 || report.regressions.length > 0) {
    return {
      passed: false,
      usedCleanReceipt: false,
      ratchetWritten: false,
      handoffCompiled: false,
      receiptKind: preTreeState.treeKind,
      durationMs: Date.now() - startedAt,
      healthOverall: report.live.health.overall,
      sealSha256: baseline.sealSha256,
      eslintWarnings: report.live.metrics.eslintWarnings,
      baselineWarnings: baseline.metrics.eslintWarnings,
      diffViolations: report.live.diffGuard.totalAddedViolations,
      regressions: report.regressions,
      improvements: report.improvements,
      graduatedZeroGates: report.graduatedZeroGates,
      violations,
    };
  }

  let activeBaseline = baseline;
  let ratchetWritten = false;
  let graduatedZeroGates = report.graduatedZeroGates;

  if (report.improvements.length > 0) {
    const lock = await ratchetBaseline(repoPath, {
      baseRef: options.baseRef,
      skipToolchain: options.skipToolchain,
    });
    if (lock.written && lock.baseline) {
      activeBaseline = lock.baseline;
      ratchetWritten = true;
      graduatedZeroGates = lock.graduatedZeroGates;
    }
  }

  // Compile/verify NEXT_SESSION_PROMPT.md only when needed
  let handoffCompiled = false;
  const existingHandoffVerify = await verifyNextSessionPrompt(repoPath, handoffPath, activeBaseline);
  const needsCompile =
    ratchetWritten ||
    Boolean(options.compileHandoff) ||
    !existingHandoffVerify.passed &&
      existingHandoffVerify.issues.every((i) =>
        i.kind === 'MISSING_FILE' ||
        i.kind === 'SEAL_DRIFT' ||
        i.kind === 'METRIC_DRIFT' ||
        i.kind === 'HEAD_DRIFT',
      );

  let finalHandoffVerify = existingHandoffVerify;
  if (needsCompile) {
    const intake = await inspectCodebase(repoPath);
    const xml = await compileNextSessionPrompt({
      repoPath,
      intake,
      baseline: activeBaseline,
      assertions: report.live.assertions,
      wireBoundary: report.live.wireBoundary,
      deadModules: report.live.deadModules,
      existingHandoffPath: handoffPath,
    });
    await fs.writeFile(handoffPath, xml, 'utf8');
    handoffCompiled = true;
    finalHandoffVerify = await verifyNextSessionPrompt(repoPath, handoffPath, activeBaseline);
  }

  if (!finalHandoffVerify.passed) {
    for (const issue of finalHandoffVerify.issues) {
      if (issue.severity !== 'error') continue;
      violations.push({
        file: DEFAULT_HANDOFF_FILENAME,
        line: 1,
        kind: issue.kind,
        message: issue.message,
      });
    }
  }

  const passed = violations.length === 0;
  const liveHealthOverall = ratchetWritten ? activeBaseline.health.overall : report.live.health.overall;
  const postTreeState = await computeWorkspaceTreeState(repoPath, activeBaseline.sealSha256);

  if (passed) {
    await writeVerifyReceipt(repoPath, {
      schemaVersion: 1,
      treeKind: postTreeState.treeKind,
      tier: 'full',
      treeHash: postTreeState.treeHash,
      headSha: postTreeState.headSha,
      baselineSeal: postTreeState.baselineSeal,
      passed: true,
      healthOverall: liveHealthOverall,
      eslintWarnings: report.live.metrics.eslintWarnings,
      baselineWarnings: activeBaseline.metrics.eslintWarnings,
      diffViolations: 0,
      verifiedAt: new Date().toISOString(),
    });
  }

  return {
    passed,
    usedCleanReceipt: false,
    ratchetWritten,
    handoffCompiled,
    receiptKind: postTreeState.treeKind,
    durationMs: Date.now() - startedAt,
    healthOverall: liveHealthOverall,
    sealSha256: activeBaseline.sealSha256,
    eslintWarnings: report.live.metrics.eslintWarnings,
    baselineWarnings: activeBaseline.metrics.eslintWarnings,
    diffViolations: 0,
    regressions: [],
    improvements: report.improvements,
    graduatedZeroGates,
    violations,
  };
}
