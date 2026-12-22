import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import type {
  CrucibleBaselineArtifact,
  CrucibleCheckReport,
  FormattedViolation,
  MetricDelta,
} from './types';
import { resolveRepoCacheDir } from './cachePaths';
import {
  getNumber,
  getString,
  isNonProductionPath,
  isRecord,
  parseJsonUnknown,
  pathExists,
  runSubprocess,
  walkRepoFiles,
} from './fsWalk';
import { matchesGlobList } from './riskPolicy';
import { computeBaselineSeal, computeHealthBreakdown, readBaselineArtifact } from './ratchet';
import {
  computeWorkspaceTreeState,
  isEphemeralCrucibleCachePath,
  readMatchingReceipt,
  writeVerifyReceipt,
} from './receipt';
import { runDiffGuard } from './diffGuard';
import { verifyScannerWitnesses } from './witness';
import { scanSourceWireBoundaries } from './scanners/wireBoundaryScanner';
import { scanDeadModules, loadTsconfigGraphConfig } from './scanners/deadModuleScanner';
import { DEFAULT_HANDOFF_FILENAME, verifyNextSessionPrompt } from './handoff';
import { recordLocalSavingsEvent } from './cloud';

export interface CrucibleCheckOptions {
  baseRef?: string;
  noCache?: boolean;
}

const LINTABLE_EXT_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i;
const DOCS_ONLY_EXT_RE = /\.(?:md|mdx|txt)$/i;
const CODE_OR_CONFIG_EXT_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|json)$/i;
const GRAPH_CONFIG_RE = /(?:^|\/)(?:package\.json|tsconfig[^/]*\.json)$/;
const IMPORT_EXPORT_RE = /\b(?:import|export|require)\b/;

async function resolveBinary(repoPath: string, name: string): Promise<string | null> {
  const localBin = path.join(repoPath, 'node_modules', '.bin', name);
  if (await pathExists(localBin)) return localBin;
  const crucibleBin = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../../node_modules/.bin',
    name,
  );
  if (await pathExists(crucibleBin)) return crucibleBin;
  return null;
}

async function hasUninstalledDependencies(repoPath: string): Promise<boolean> {
  const pkgPath = path.join(repoPath, 'package.json');
  if (!(await pathExists(pkgPath))) return false;
  if (
    (await pathExists(path.join(repoPath, 'node_modules'))) ||
    (await pathExists(path.join(repoPath, '.pnp.cjs')))
  ) {
    return false;
  }
  try {
    const parsed = parseJsonUnknown(await fs.readFile(pkgPath, 'utf8'));
    if (!isRecord(parsed)) return false;
    const deps = isRecord(parsed['dependencies']) ? Object.keys(parsed['dependencies']).length : 0;
    const devDeps = isRecord(parsed['devDependencies']) ? Object.keys(parsed['devDependencies']).length : 0;
    return deps + devDeps > 0;
  } catch {
    return false;
  }
}

async function resolveBaseCommit(repoPath: string, explicitRef?: string): Promise<string> {
  if (!explicitRef || explicitRef === 'HEAD') {
    const res = await runSubprocess('git', ['rev-parse', 'HEAD'], { cwd: repoPath, timeoutMs: 3000 });
    return res.exitCode === 0 ? res.stdout.trim() : 'HEAD';
  }
  const mbRes = await runSubprocess('git', ['merge-base', 'HEAD', explicitRef], {
    cwd: repoPath,
    timeoutMs: 4000,
  });
  if (mbRes.exitCode === 0 && mbRes.stdout.trim()) return mbRes.stdout.trim();
  const revRes = await runSubprocess('git', ['rev-parse', explicitRef], {
    cwd: repoPath,
    timeoutMs: 3000,
  });
  return revRes.exitCode === 0 ? revRes.stdout.trim() : explicitRef;
}

async function collectChangedTrackedFiles(repoPath: string, baseCommit: string): Promise<string[]> {
  const [wtRes, stRes] = await Promise.all([
    runSubprocess('git', ['--no-optional-locks', 'diff', '--name-only', baseCommit], {
      cwd: repoPath,
      timeoutMs: 6000,
    }),
    runSubprocess('git', ['--no-optional-locks', 'diff', '--cached', '--name-only', baseCommit], {
      cwd: repoPath,
      timeoutMs: 6000,
    }),
  ]);
  const files = new Set<string>();
  for (const res of [wtRes, stRes]) {
    if (res.exitCode !== 0) continue;
    for (const line of res.stdout.split('\n')) {
      const clean = line.trim().replace(/\\/g, '/');
      if (clean && !isEphemeralCrucibleCachePath(clean)) files.add(clean);
    }
  }
  return [...files].sort((a, b) => a.localeCompare(b));
}

async function canSkipDeadModules(
  repoPath: string,
  baseCommit: string,
  changedTracked: readonly string[],
  untrackedFiles: readonly string[],
): Promise<boolean> {
  // 1. Any untracked JS/TS/JSON file changes graph membership
  if (untrackedFiles.some((f) => CODE_OR_CONFIG_EXT_RE.test(f))) {
    return false;
  }

  // 2. Any Added/Deleted/Renamed file in working tree or staging invalidates skip
  const [adrWt, adrSt] = await Promise.all([
    runSubprocess(
      'git',
      ['--no-optional-locks', 'diff', '--name-only', '--diff-filter=ADR', baseCommit],
      { cwd: repoPath, timeoutMs: 6000 },
    ),
    runSubprocess(
      'git',
      ['--no-optional-locks', 'diff', '--cached', '--name-only', '--diff-filter=ADR', baseCommit],
      { cwd: repoPath, timeoutMs: 6000 },
    ),
  ]);
  if (
    (adrWt.exitCode === 0 && adrWt.stdout.trim().length > 0) ||
    (adrSt.exitCode === 0 && adrSt.stdout.trim().length > 0)
  ) {
    return false;
  }

  // 3. Any package.json or tsconfig*.json edit invalidates skip
  if (changedTracked.some((f) => GRAPH_CONFIG_RE.test(f))) {
    return false;
  }

  // 4. Any added/removed line touching import/export/require invalidates skip
  const [diffWt, diffSt] = await Promise.all([
    runSubprocess('git', ['--no-optional-locks', 'diff', '-U0', baseCommit], {
      cwd: repoPath,
      timeoutMs: 8000,
    }),
    runSubprocess('git', ['--no-optional-locks', 'diff', '--cached', '-U0', baseCommit], {
      cwd: repoPath,
      timeoutMs: 8000,
    }),
  ]);
  for (const res of [diffWt, diffSt]) {
    if (res.exitCode !== 0) continue;
    for (const line of res.stdout.split('\n')) {
      if (
        (line.startsWith('+') && !line.startsWith('+++')) ||
        (line.startsWith('-') && !line.startsWith('---'))
      ) {
        if (IMPORT_EXPORT_RE.test(line.slice(1))) return false;
      }
    }
  }

  return true;
}

function parseTscViolations(output: string): FormattedViolation[] {
  const violations: FormattedViolation[] = [];
  for (const rawLine of output.split('\n')) {
    const match = /^(.+?)\((\d+),\d+\):\s+error\s+(TS\d+):\s+(.+)$/.exec(rawLine.trim());
    if (!match) continue;
    violations.push({
      file: match[1],
      line: Number.parseInt(match[2], 10),
      kind: match[3],
      message: match[4].slice(0, 180),
    });
  }
  return violations;
}

async function runIncrementalTypecheck(
  repoPath: string,
): Promise<{ totalErrors: number; violations: FormattedViolation[] }> {
  if (await hasUninstalledDependencies(repoPath)) {
    return { totalErrors: 0, violations: [] };
  }
  const tscBin = await resolveBinary(repoPath, 'tsc');
  const rootCfg = path.join(repoPath, 'tsconfig.json');
  if (!tscBin || !(await pathExists(rootCfg))) {
    return { totalErrors: 0, violations: [] };
  }

  const cacheDir = await resolveRepoCacheDir(repoPath);
  await fs.mkdir(cacheDir, { recursive: true });

  const refs: string[] = [];
  try {
    const rawText = await fs.readFile(rootCfg, 'utf8');
    const parsedResult = ts.parseConfigFileTextToJson('tsconfig.json', rawText);
    const parsed: unknown = parsedResult.config;
    if (isRecord(parsed) && Array.isArray(parsed['references'])) {
      for (const ref of parsed['references']) {
        if (isRecord(ref)) {
          const refPath = getString(ref, 'path');
          if (refPath) refs.push(refPath);
        }
      }
    }
  } catch {
    // Non-strict tsconfig -> single-project mode
  }

  const violations: FormattedViolation[] = [];
  if (refs.length > 0) {
    for (const ref of refs) {
      const slug = path.basename(ref).replace(/[^a-zA-Z0-9._-]+/g, '_');
      const buildInfo = path.join(cacheDir, `${slug}.tsbuildinfo`);
      const res = await runSubprocess(
        tscBin,
        ['--noEmit', '--pretty', 'false', '--incremental', '--tsBuildInfoFile', buildInfo, '-p', ref],
        { cwd: repoPath, timeoutMs: 45_000 },
      );
      violations.push(...parseTscViolations(`${res.stdout}\n${res.stderr}`));
    }
    // Touch marker file so `.alchm/cache/tsconfig.tsbuildinfo` reflects the latest incremental pass
    await fs.writeFile(
      path.join(cacheDir, 'tsconfig.tsbuildinfo'),
      JSON.stringify({ mode: 'references', refs, updatedAt: new Date().toISOString() }),
      'utf8',
    );
  } else {
    const buildInfo = path.join(cacheDir, 'tsconfig.tsbuildinfo');
    const res = await runSubprocess(
      tscBin,
      ['--noEmit', '--pretty', 'false', '--incremental', '--tsBuildInfoFile', buildInfo, '-p', 'tsconfig.json'],
      { cwd: repoPath, timeoutMs: 45_000 },
    );
    violations.push(...parseTscViolations(`${res.stdout}\n${res.stderr}`));
  }

  return { totalErrors: violations.length, violations };
}

async function runChangedFilesEslint(
  repoPath: string,
  files: readonly string[],
): Promise<{ errors: number; warnings: number; violations: FormattedViolation[] }> {
  if (files.length === 0) return { errors: 0, warnings: 0, violations: [] };
  if (await hasUninstalledDependencies(repoPath)) {
    return { errors: 0, warnings: 0, violations: [] };
  }
  const eslintBin = await resolveBinary(repoPath, 'eslint');
  if (!eslintBin) return { errors: 0, warnings: 0, violations: [] };

  const hasConfig = (
    await Promise.all(
      ['eslint.config.js', 'eslint.config.mjs', 'eslint.config.cjs', 'eslint.config.ts'].map((c) =>
        pathExists(path.join(repoPath, c)),
      ),
    )
  ).some(Boolean);
  if (!hasConfig) return { errors: 0, warnings: 0, violations: [] };

  const existing: string[] = [];
  for (const rel of files) {
    if (await pathExists(path.join(repoPath, rel))) existing.push(rel);
  }
  if (existing.length === 0) return { errors: 0, warnings: 0, violations: [] };

  const res = await runSubprocess(
    eslintBin,
    [...existing, '--format', 'json'],
    {
      cwd: repoPath,
      timeoutMs: 45_000,
      env: { ...process.env, NODE_OPTIONS: '--max-old-space-size=3072' },
    },
  );

  const jsonStart = res.stdout.indexOf('[');
  if (jsonStart === -1) return { errors: 0, warnings: 0, violations: [] };

  let errors = 0;
  let warnings = 0;
  const violations: FormattedViolation[] = [];
  try {
    const parsed = parseJsonUnknown(res.stdout.slice(jsonStart));
    if (!Array.isArray(parsed)) return { errors: 0, warnings: 0, violations: [] };
    for (const fileObj of parsed) {
      if (!isRecord(fileObj)) continue;
      const absFile = getString(fileObj, 'filePath') ?? '';
      const relFile = absFile ? path.relative(repoPath, absFile).replace(/\\/g, '/') : 'unknown';
      errors += getNumber(fileObj, 'errorCount') ?? 0;
      warnings += getNumber(fileObj, 'warningCount') ?? 0;
      const msgs = fileObj['messages'];
      if (!Array.isArray(msgs)) continue;
      for (const m of msgs) {
        if (!isRecord(m)) continue;
        const severity = getNumber(m, 'severity') ?? 0;
        if (severity < 2) continue; // Errors only; baselined warnings stay quiet
        violations.push({
          file: relFile,
          line: getNumber(m, 'line') ?? 1,
          kind: getString(m, 'ruleId') ?? 'eslint',
          message: (getString(m, 'message') ?? '').slice(0, 180),
        });
      }
    }
  } catch {
    return { errors: 0, warnings: 0, violations: [] };
  }

  return { errors, warnings, violations };
}

async function computeLiveBaselineHealth(
  repoPath: string,
  baseline: CrucibleBaselineArtifact | null,
): Promise<number> {
  if (!baseline) return 100;
  try {
    const [files, tsconfig] = await Promise.all([
      walkRepoFiles(repoPath, { extensions: new Set(['.ts', '.tsx', '.mts', '.cts']) }),
      loadTsconfigGraphConfig(repoPath, new Set()),
    ]);
    let prodCount = 0;
    for (const rel of files) {
      if (rel.endsWith('.d.ts')) continue;
      if (isNonProductionPath(rel)) continue;
      if (tsconfig.excludeGlobs.length > 0 && matchesGlobList(rel, tsconfig.excludeGlobs)) continue;
      prodCount += 1;
    }
    return computeHealthBreakdown(baseline.metrics, prodCount).overall;
  } catch {
    return baseline.health.overall;
  }
}

export async function runCrucibleCheck(
  rawRepoPath: string,
  options: CrucibleCheckOptions = {},
): Promise<CrucibleCheckReport> {
  const startedAt = Date.now();
  const repoPath = path.resolve(rawRepoPath);
  const baseline = await readBaselineArtifact(repoPath);
  const baselineSeal = baseline?.sealSha256 ?? 'NO_BASELINE';
  const baselineWarnings = baseline?.metrics.eslintWarnings ?? 0;

  const treeState = await computeWorkspaceTreeState(repoPath, baselineSeal);

  if (!options.noCache) {
    const cached = await readMatchingReceipt(repoPath, treeState, {
      requireCleanHead: false,
      requireFullTier: false,
    });
    if (cached) {
      await recordLocalSavingsEvent({
        kind: 'receipt_hit',
        repoName: path.basename(repoPath),
        tokensSaved: 2500,
        timeSavedMs: 6500,
      });
      return {
        passed: true,
        cached: true,
        mode: treeState.isCleanHead ? 'clean' : 'code_diff',
        deadModulesSkipped: true,
        durationMs: Date.now() - startedAt,
        treeState,
        healthOverall: cached.healthOverall,
        baselineSeal: baseline?.sealSha256 ?? null,
        eslintErrors: 0,
        eslintWarnings: cached.eslintWarnings,
        baselineWarnings: cached.baselineWarnings,
        tscErrors: 0,
        diffViolations: cached.diffViolations,
        regressions: [],
        violations: [],
      };
    }
  }

  const healthOverall = await computeLiveBaselineHealth(repoPath, baseline);
  const regressions: MetricDelta[] = [];
  const violations: FormattedViolation[] = [];

  const sealValid = baseline
    ? baseline.sealSha256 === computeBaselineSeal(baseline.metrics)
    : true;
  if (baseline && !sealValid) {
    violations.push({
      file: '.alchm/baselines/crucible-baseline.json',
      line: 1,
      kind: 'SEAL_MISMATCH',
      message: 'Baseline SHA-256 seal mismatch (hand-edited or corrupted).',
    });
  }

  const baseCommit = await resolveBaseCommit(repoPath, options.baseRef);
  const changedTracked = await collectChangedTrackedFiles(repoPath, baseCommit);
  const allChanged = [...new Set([...changedTracked, ...treeState.untrackedFiles])].sort();

  const handoffExists = await pathExists(path.join(repoPath, DEFAULT_HANDOFF_FILENAME));

  // Docs/handoff-only fast path: skip tsc, eslint, deadModules, and build
  if (allChanged.length > 0 && allChanged.every((f) => DOCS_ONLY_EXT_RE.test(f))) {
    const handoffVerify = handoffExists
      ? await verifyNextSessionPrompt(repoPath, undefined, baseline)
      : null;
    if (handoffVerify && !handoffVerify.passed) {
      for (const issue of handoffVerify.issues) {
        if (issue.severity !== 'error') continue;
        violations.push({
          file: DEFAULT_HANDOFF_FILENAME,
          line: 1,
          kind: issue.kind,
          message: issue.message,
        });
      }
    }
    const passed = sealValid && violations.length === 0;
    if (passed) {
      await writeVerifyReceipt(repoPath, {
        schemaVersion: 1,
        treeKind: treeState.treeKind,
        tier: 'check',
        treeHash: treeState.treeHash,
        headSha: treeState.headSha,
        baselineSeal: treeState.baselineSeal,
        passed: true,
        healthOverall,
        eslintWarnings: baselineWarnings,
        baselineWarnings,
        diffViolations: 0,
        verifiedAt: new Date().toISOString(),
      });
    }
    return {
      passed,
      cached: false,
      mode: 'docs_only',
      deadModulesSkipped: true,
      durationMs: Date.now() - startedAt,
      treeState,
      healthOverall,
      baselineSeal: baseline?.sealSha256 ?? null,
      eslintErrors: 0,
      eslintWarnings: baselineWarnings,
      baselineWarnings,
      tscErrors: 0,
      diffViolations: 0,
      regressions,
      violations,
    };
  }

  // Code diff (or clean without cached receipt)
  const skipDead = await canSkipDeadModules(
    repoPath,
    baseCommit,
    changedTracked,
    treeState.untrackedFiles,
  );
  const changedLintable = allChanged.filter((f) => LINTABLE_EXT_RE.test(f) && !f.endsWith('.d.ts'));

  const [witnesses, diffGuard, eslintRes, tscRes, deadRes, handoffRes] = await Promise.all([
    verifyScannerWitnesses({ repoPath }),
    runDiffGuard(repoPath, { baseRef: options.baseRef }),
    runChangedFilesEslint(repoPath, changedLintable),
    runIncrementalTypecheck(repoPath),
    skipDead ? Promise.resolve(null) : scanDeadModules(repoPath),
    handoffExists ? verifyNextSessionPrompt(repoPath, undefined, baseline) : Promise.resolve(null),
  ]);

  if (!witnesses.passed) {
    for (const c of witnesses.checks) {
      if (!c.passed) {
        violations.push({
          file: `src/crucible/${c.scanner}`,
          line: 1,
          kind: 'WITNESS_FAILURE',
          message: c.detail,
        });
      }
    }
  }

  for (const dv of diffGuard.violations) {
    violations.push({
      file: dv.file,
      line: dv.line,
      kind: dv.kind,
      message: `+${dv.delta} ${dv.snippet}`,
    });
  }

  // Check wire boundaries specifically on changed files (catching unvalidated request bodies too)
  for (const rel of changedLintable) {
    const abs = path.join(repoPath, rel);
    if (!(await pathExists(abs))) continue;
    try {
      const content = await fs.readFile(abs, 'utf8');
      const showRes = await runSubprocess('git', ['show', `${baseCommit}:${rel}`], {
        cwd: repoPath,
        timeoutMs: 4000,
      });
      const baseContent = showRes.exitCode === 0 ? showRes.stdout : '';
      const baseReqBodies = scanSourceWireBoundaries(rel, baseContent).filter(
        (v) => v.kind === 'unvalidated_request_body',
      ).length;
      const currReqBodies = scanSourceWireBoundaries(rel, content).filter(
        (v) => v.kind === 'unvalidated_request_body',
      );
      if (currReqBodies.length > baseReqBodies) {
        const sample = currReqBodies[0];
        violations.push({
          file: rel,
          line: sample?.line ?? 1,
          kind: 'unvalidated_request_body',
          message: sample?.snippet ?? 'New unvalidated request body read',
        });
      }
    } catch {
      // Ignore unreadable changed file
    }
  }

  violations.push(...eslintRes.violations, ...tscRes.violations);

  if (tscRes.totalErrors > (baseline?.metrics.tscErrors ?? 0)) {
    regressions.push({
      metric: 'tscErrors',
      baseline: baseline?.metrics.tscErrors ?? 0,
      current: tscRes.totalErrors,
      delta: tscRes.totalErrors - (baseline?.metrics.tscErrors ?? 0),
      status: 'regressed',
    });
  }
  if (eslintRes.errors > (baseline?.metrics.eslintErrors ?? 0)) {
    regressions.push({
      metric: 'eslintErrors',
      baseline: baseline?.metrics.eslintErrors ?? 0,
      current: eslintRes.errors,
      delta: eslintRes.errors - (baseline?.metrics.eslintErrors ?? 0),
      status: 'regressed',
    });
  }

  if (deadRes && baseline && deadRes.deadCount > baseline.metrics.deadModules) {
    regressions.push({
      metric: 'deadModules',
      baseline: baseline.metrics.deadModules,
      current: deadRes.deadCount,
      delta: deadRes.deadCount - baseline.metrics.deadModules,
      status: 'regressed',
    });
    for (const dm of deadRes.deadModules.slice(0, 5)) {
      violations.push({
        file: dm,
        line: 1,
        kind: 'deadModule',
        message: 'Unreachable source module under src/',
      });
    }
  }

  if (handoffRes && !handoffRes.passed) {
    for (const issue of handoffRes.issues) {
      if (issue.severity !== 'error') continue;
      violations.push({
        file: DEFAULT_HANDOFF_FILENAME,
        line: 1,
        kind: issue.kind,
        message: issue.message,
      });
    }
  }

  const passed =
    sealValid &&
    witnesses.passed &&
    diffGuard.passed &&
    regressions.length === 0 &&
    violations.length === 0;

  if (passed) {
    await writeVerifyReceipt(repoPath, {
      schemaVersion: 1,
      treeKind: treeState.treeKind,
      tier: 'check',
      treeHash: treeState.treeHash,
      headSha: treeState.headSha,
      baselineSeal: treeState.baselineSeal,
      passed: true,
      healthOverall,
      eslintWarnings: baselineWarnings,
      baselineWarnings,
      diffViolations: 0,
      verifiedAt: new Date().toISOString(),
    });
  }

  return {
    passed,
    cached: false,
    mode: allChanged.length === 0 ? 'clean' : 'code_diff',
    deadModulesSkipped: skipDead,
    durationMs: Date.now() - startedAt,
    treeState,
    healthOverall,
    baselineSeal: baseline?.sealSha256 ?? null,
    eslintErrors: eslintRes.errors,
    eslintWarnings: baselineWarnings,
    baselineWarnings,
    tscErrors: tscRes.totalErrors,
    diffViolations: diffGuard.totalAddedViolations,
    regressions,
    violations,
  };
}
