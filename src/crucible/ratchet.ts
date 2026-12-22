import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  CrucibleBaselineArtifact,
  CrucibleMetricsPayload,
  HealthBreakdown,
  LiveScanReport,
  MetricDelta,
  RatchetLockResult,
  RatchetVerifyReport,
} from './types';
import {
  canonicalizeJson,
  computeSha256Hex,
  getNumber,
  getString,
  getStringArray,
  isRecord,
  parseJsonUnknown,
  pathExists,
} from './fsWalk';
import { inspectCodebase } from './intake';
import { scanAssertions } from './scanners/assertionsScanner';
import { scanWireBoundaries } from './scanners/wireBoundaryScanner';
import { scanDeadModules } from './scanners/deadModuleScanner';
import { scanToolchain } from './scanners/toolchainScanner';
import { runDiffGuard } from './diffGuard';
import { verifyScannerWitnesses, WitnessFailureError } from './witness';
import { DEFAULT_BASELINE_REL_PATH, verifyNextSessionPrompt } from './handoff';
import {
  computeWorkspaceTreeState,
  readMatchingReceipt,
  writeVerifyReceipt,
} from './receipt';

export const RATCHETED_NUMERIC_KEYS: ReadonlyArray<keyof Omit<CrucibleMetricsPayload, 'tscErrorsByCode' | 'eslintByRule' | 'asConstInfo'>> = [
  'asAnyProduction',
  'asAnyTest',
  'asUnknownAsProduction',
  'asUnknownAsTest',
  'singleAsProduction',
  'singleAsTest',
  'nonNullBangProduction',
  'nonNullBangTest',
  'wireJsonCastsProduction',
  'wireJsonCastsTest',
  'jsonParseCastsProduction',
  'jsonParseCastsTest',
  'unvalidatedRequestBodies',
  'deadModules',
  'untrackedSourceFiles',
  'migrationCollisions',
  'tscErrors',
  'eslintErrors',
  'eslintWarnings',
];

export function computeBaselineSeal(metrics: CrucibleMetricsPayload): string {
  return computeSha256Hex(canonicalizeJson(metrics));
}

export function computeHealthBreakdown(
  metrics: CrucibleMetricsPayload,
  productionFilesCount = 100,
): HealthBreakdown {
  const clamp = (n: number): number => Math.max(0, Math.min(100, Math.round(n)));
  const normDenom = Math.max(100, productionFilesCount) / 100;

  const typeSafety = clamp(
    100 -
      metrics.tscErrors * 10 -
      (metrics.asAnyProduction / normDenom) * 2 -
      (metrics.asUnknownAsProduction / normDenom) * 2.5 -
      (metrics.singleAsProduction / normDenom) * 0.15 -
      (metrics.nonNullBangProduction / normDenom) * 0.4,
  );
  const lintHygiene = clamp(
    100 - metrics.eslintErrors * 8 - metrics.eslintWarnings * 0.35,
  );
  const boundarySafety = clamp(
    100 -
      (metrics.wireJsonCastsProduction / normDenom) * 6 -
      (metrics.jsonParseCastsProduction / normDenom) * 1.5 -
      metrics.unvalidatedRequestBodies * 8,
  );
  const architecture = clamp(
    100 - metrics.deadModules * 4 - metrics.migrationCollisions * 15,
  );
  const gitReadiness = clamp(
    100 - metrics.untrackedSourceFiles * 12,
  );

  const overall = clamp(
    typeSafety * 0.28 +
      lintHygiene * 0.22 +
      boundarySafety * 0.22 +
      architecture * 0.16 +
      gitReadiness * 0.12,
  );

  return { overall, typeSafety, lintHygiene, boundarySafety, architecture, gitReadiness };
}

export function computeZeroGates(metrics: CrucibleMetricsPayload): string[] {
  const zeros: string[] = [];
  for (const key of RATCHETED_NUMERIC_KEYS) {
    if (metrics[key] === 0) zeros.push(key);
  }
  return zeros.sort();
}

export function getBaselineFilePath(repoPath: string): string {
  return path.join(path.resolve(repoPath), DEFAULT_BASELINE_REL_PATH);
}

function parseNumberRecord(value: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!isRecord(value)) return out;
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === 'number' && Number.isFinite(v)) {
      out[k] = v;
    }
  }
  return out;
}

export function parseBaselineArtifact(raw: unknown): CrucibleBaselineArtifact | null {
  if (!isRecord(raw)) return null;
  if (getNumber(raw, 'schemaVersion') !== 1) return null;
  if (getString(raw, 'engine') !== 'alchm-crucible') return null;

  const metricsObj = raw['metrics'];
  const healthObj = raw['health'];
  if (!isRecord(metricsObj) || !isRecord(healthObj)) return null;

  const reqNum = (obj: Record<string, unknown>, key: string): number => getNumber(obj, key) ?? -1;

  const metrics: CrucibleMetricsPayload = {
    asAnyProduction: reqNum(metricsObj, 'asAnyProduction'),
    asAnyTest: reqNum(metricsObj, 'asAnyTest'),
    asUnknownAsProduction: reqNum(metricsObj, 'asUnknownAsProduction'),
    asUnknownAsTest: reqNum(metricsObj, 'asUnknownAsTest'),
    singleAsProduction: reqNum(metricsObj, 'singleAsProduction'),
    singleAsTest: reqNum(metricsObj, 'singleAsTest'),
    asConstInfo: reqNum(metricsObj, 'asConstInfo'),
    nonNullBangProduction: reqNum(metricsObj, 'nonNullBangProduction'),
    nonNullBangTest: reqNum(metricsObj, 'nonNullBangTest'),
    wireJsonCastsProduction:
      getNumber(metricsObj, 'wireJsonCastsProduction') ??
      reqNum(metricsObj, 'bareJsonCastsProduction'),
    wireJsonCastsTest:
      getNumber(metricsObj, 'wireJsonCastsTest') ??
      reqNum(metricsObj, 'bareJsonCastsTest'),
    jsonParseCastsProduction:
      getNumber(metricsObj, 'jsonParseCastsProduction') ??
      (getNumber(metricsObj, 'bareJsonCastsProduction') !== null ? 0 : -1),
    jsonParseCastsTest:
      getNumber(metricsObj, 'jsonParseCastsTest') ??
      (getNumber(metricsObj, 'bareJsonCastsTest') !== null ? 0 : -1),
    unvalidatedRequestBodies: reqNum(metricsObj, 'unvalidatedRequestBodies'),
    deadModules: reqNum(metricsObj, 'deadModules'),
    untrackedSourceFiles: reqNum(metricsObj, 'untrackedSourceFiles'),
    migrationCollisions: reqNum(metricsObj, 'migrationCollisions'),
    tscErrors: reqNum(metricsObj, 'tscErrors'),
    tscErrorsByCode: parseNumberRecord(metricsObj['tscErrorsByCode']),
    eslintErrors: reqNum(metricsObj, 'eslintErrors'),
    eslintWarnings: reqNum(metricsObj, 'eslintWarnings'),
    eslintByRule: parseNumberRecord(metricsObj['eslintByRule']),
  };

  for (const key of RATCHETED_NUMERIC_KEYS) {
    if (metrics[key] < 0) return null;
  }

  const repoName = getString(raw, 'repoName');
  const headSha = getString(raw, 'headSha');
  const branch = getString(raw, 'branch');
  const updatedAt = getString(raw, 'updatedAt');
  const sealSha256 = getString(raw, 'sealSha256');
  if (!repoName || !headSha || !branch || !updatedAt || !sealSha256) return null;

  return {
    schemaVersion: 1,
    engine: 'alchm-crucible',
    repoName,
    headSha,
    branch,
    updatedAt,
    sealSha256,
    health: {
      overall: getNumber(healthObj, 'overall') ?? 0,
      typeSafety: getNumber(healthObj, 'typeSafety') ?? 0,
      lintHygiene: getNumber(healthObj, 'lintHygiene') ?? 0,
      boundarySafety: getNumber(healthObj, 'boundarySafety') ?? 0,
      architecture: getNumber(healthObj, 'architecture') ?? 0,
      gitReadiness: getNumber(healthObj, 'gitReadiness') ?? 0,
    },
    metrics,
    zeroGates: getStringArray(raw, 'zeroGates'),
  };
}

export async function readBaselineArtifact(
  repoPath: string,
): Promise<CrucibleBaselineArtifact | null> {
  const filePath = getBaselineFilePath(repoPath);
  if (!(await pathExists(filePath))) return null;
  try {
    const parsed = parseJsonUnknown(await fs.readFile(filePath, 'utf8'));
    return parseBaselineArtifact(parsed);
  } catch {
    return null;
  }
}

export interface LiveScanOptions {
  baseRef?: string;
  skipToolchain?: boolean;
  withBuild?: boolean;
  cleanPorts?: boolean;
}

export async function runLiveScan(
  rawRepoPath: string,
  options: LiveScanOptions = {},
): Promise<LiveScanReport> {
  const startedAt = Date.now();
  const repoPath = path.resolve(rawRepoPath);

  const intake = await inspectCodebase(repoPath, { cleanPorts: options.cleanPorts });
  const datalessSet = new Set<string>(intake.datalessFiles);

  const [witnesses, assertions, wireBoundary, deadModules, toolchain, diffGuard] = await Promise.all([
    verifyScannerWitnesses({ repoPath }),
    scanAssertions(repoPath, { datalessSet }),
    scanWireBoundaries(repoPath, { datalessSet }),
    scanDeadModules(repoPath, { datalessSet }),
    scanToolchain(repoPath, intake, {
      skipToolchain: options.skipToolchain,
      withBuild: options.withBuild,
    }),
    runDiffGuard(repoPath, { baseRef: options.baseRef }),
  ]);

  if (!witnesses.passed) {
    const failed = witnesses.checks.filter((c) => !c.passed).map((c) => `${c.scanner}: ${c.detail}`);
    throw new WitnessFailureError(`Control witness check failed: ${failed.join('; ')}`);
  }

  const metrics: CrucibleMetricsPayload = {
    asAnyProduction: assertions.asAny.production,
    asAnyTest: assertions.asAny.test,
    asUnknownAsProduction: assertions.asUnknownAs.production,
    asUnknownAsTest: assertions.asUnknownAs.test,
    singleAsProduction: assertions.singleAs.production,
    singleAsTest: assertions.singleAs.test,
    asConstInfo: assertions.asConst.total,
    nonNullBangProduction: assertions.nonNullBang.production,
    nonNullBangTest: assertions.nonNullBang.test,
    wireJsonCastsProduction: wireBoundary.wireJsonCasts.production,
    wireJsonCastsTest: wireBoundary.wireJsonCasts.test,
    jsonParseCastsProduction: wireBoundary.jsonParseCasts.production,
    jsonParseCastsTest: wireBoundary.jsonParseCasts.test,
    unvalidatedRequestBodies: wireBoundary.unvalidatedRequestBodies.production,
    deadModules: deadModules.deadCount,
    untrackedSourceFiles: intake.untrackedSourceFiles.length,
    migrationCollisions: toolchain.migrations.duplicatePrefixes.length,
    tscErrors: toolchain.tsc.totalErrors,
    tscErrorsByCode: toolchain.tsc.byCode,
    eslintErrors: toolchain.eslint.totalErrors,
    eslintWarnings: toolchain.eslint.totalWarnings,
    eslintByRule: toolchain.eslint.byRule,
  };

  const health = computeHealthBreakdown(metrics, assertions.productionFilesScanned);

  return {
    intake,
    assertions,
    wireBoundary,
    deadModules,
    toolchain,
    diffGuard,
    witnesses,
    metrics,
    health,
    durationMs: Date.now() - startedAt,
  };
}

export function buildBaselineArtifact(live: LiveScanReport): CrucibleBaselineArtifact {
  const normalizedMetrics: CrucibleMetricsPayload = {
    ...live.metrics,
    tscErrorsByCode: Object.fromEntries(
      Object.entries(live.metrics.tscErrorsByCode).sort(([a], [b]) => a.localeCompare(b)),
    ),
    eslintByRule: Object.fromEntries(
      Object.entries(live.metrics.eslintByRule).sort(([a], [b]) => a.localeCompare(b)),
    ),
  };

  return {
    schemaVersion: 1,
    engine: 'alchm-crucible',
    repoName: live.intake.repoName,
    headSha: live.intake.headSha,
    branch: live.intake.canonicalBaseBranch ?? live.intake.branch,
    updatedAt: new Date().toISOString(),
    sealSha256: computeBaselineSeal(normalizedMetrics),
    health: live.health,
    metrics: normalizedMetrics,
    zeroGates: computeZeroGates(normalizedMetrics),
  };
}

export function compareMetrics(
  baseline: CrucibleMetricsPayload,
  current: CrucibleMetricsPayload,
  skipToolchain: boolean,
): {
  regressions: MetricDelta[];
  improvements: MetricDelta[];
  unchanged: MetricDelta[];
  graduatedZeroGates: string[];
} {
  const regressions: MetricDelta[] = [];
  const improvements: MetricDelta[] = [];
  const unchanged: MetricDelta[] = [];
  const graduatedZeroGates: string[] = [];

  for (const key of RATCHETED_NUMERIC_KEYS) {
    if (
      skipToolchain &&
      (key === 'tscErrors' || key === 'eslintErrors' || key === 'eslintWarnings')
    ) {
      continue;
    }
    const baseVal = baseline[key];
    const currVal = current[key];
    const delta = currVal - baseVal;
    const entry: MetricDelta = {
      metric: key,
      baseline: baseVal,
      current: currVal,
      delta,
      status: delta > 0 ? 'regressed' : delta < 0 ? 'improved' : 'unchanged',
    };
    if (delta > 0) regressions.push(entry);
    else if (delta < 0) {
      improvements.push(entry);
      if (currVal === 0 && baseVal > 0) graduatedZeroGates.push(key);
    } else unchanged.push(entry);
  }

  if (!skipToolchain) {
    for (const [rule, currVal] of Object.entries(current.eslintByRule)) {
      const baseVal = baseline.eslintByRule[rule] ?? 0;
      if (currVal > baseVal) {
        regressions.push({
          metric: `eslint:${rule}`,
          baseline: baseVal,
          current: currVal,
          delta: currVal - baseVal,
          status: 'regressed',
        });
      }
    }
    for (const [code, currVal] of Object.entries(current.tscErrorsByCode)) {
      const baseVal = baseline.tscErrorsByCode[code] ?? 0;
      if (currVal > baseVal) {
        regressions.push({
          metric: `tsc:${code}`,
          baseline: baseVal,
          current: currVal,
          delta: currVal - baseVal,
          status: 'regressed',
        });
      }
    }
  }

  return { regressions, improvements, unchanged, graduatedZeroGates };
}

async function writeBaselineArtifact(
  repoPath: string,
  artifact: CrucibleBaselineArtifact,
): Promise<string> {
  const filePath = getBaselineFilePath(repoPath);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const json = `${JSON.stringify(artifact, null, 2)}\n`;
  await fs.writeFile(filePath, json, 'utf8');
  return filePath;
}

export async function captureBaseline(
  rawRepoPath: string,
  options: LiveScanOptions & { force?: boolean } = {},
): Promise<{ artifact: CrucibleBaselineArtifact; baselinePath: string; live: LiveScanReport }> {
  const repoPath = path.resolve(rawRepoPath);
  const existing = await readBaselineArtifact(repoPath);
  if (existing && !options.force) {
    throw new Error(
      `Baseline already exists at ${getBaselineFilePath(repoPath)}. Use ratchetBaseline() to lock improvements or pass force: true.`,
    );
  }

  const live = await runLiveScan(repoPath, options);
  const artifact = buildBaselineArtifact(live);
  const baselinePath = await writeBaselineArtifact(repoPath, artifact);
  return { artifact, baselinePath, live };
}

export async function verifyAgainstBaseline(
  rawRepoPath: string,
  options: LiveScanOptions & {
    checkHandoff?: boolean;
    skipDiffGuard?: boolean;
    useCache?: boolean;
    prePush?: boolean;
  } = {},
): Promise<RatchetVerifyReport> {
  const repoPath = path.resolve(rawRepoPath);
  const baselinePath = getBaselineFilePath(repoPath);
  const baseline = await readBaselineArtifact(repoPath);

  if (baseline) {
    const preTree = await computeWorkspaceTreeState(repoPath, baseline.sealSha256);
    if (options.prePush && !preTree.isCleanHead) {
      const live = await runLiveScan(repoPath, options);
      return {
        passed: false,
        baselinePath,
        baselineExists: true,
        sealValid: baseline.sealSha256 === computeBaselineSeal(baseline.metrics),
        expectedSeal: computeBaselineSeal(baseline.metrics),
        actualSeal: baseline.sealSha256,
        regressions: [
          {
            metric: 'cleanHeadRequired',
            baseline: 0,
            current: 1,
            delta: 1,
            status: 'regressed',
          },
        ],
        improvements: [],
        unchanged: [],
        graduatedZeroGates: [],
        handoffDrift: null,
        live,
      };
    }

    if (options.useCache !== false) {
      const cached = await readMatchingReceipt(repoPath, preTree, {
        requireCleanHead: Boolean(options.prePush),
        requireFullTier: true,
      });
      if (cached) {
        const intake: LiveScanReport['intake'] = {
          repoPath,
          repoName: baseline.repoName,
          gitRoot: repoPath,
          branch: baseline.branch,
          defaultBaseRef: 'HEAD',
          headSha: preTree.headSha,
          isOnDesktop: repoPath.includes('/Desktop/'),
          dirtyTrackedFiles: [],
          untrackedSourceFiles: [],
          ghostCandidates: [],
          datalessFiles: [],
          worktrees: [],
          ports: [],
          stack: {
            packageManager: 'bun',
            hasPackageJson: true,
            packageName: baseline.repoName,
            lockfiles: [],
            tsconfigFiles: [],
            tsconfigReferences: [],
            eslintConfigs: [],
            hasCargoToml: false,
            hasPyprojectToml: false,
            migrationDirs: [],
            nextRouteCount: 0,
            nextPageCount: 0,
            viteHtmlEntries: [],
            verificationScripts: {},
          },
          scannedAt: cached.verifiedAt,
        };
        const zeroSplit = { total: 0, production: 0, test: 0 };
        const cachedLive: LiveScanReport = {
          intake,
          assertions: {
            filesScanned: 0,
            productionFilesScanned: 0,
            asAny: zeroSplit,
            asUnknownAs: zeroSplit,
            singleAs: zeroSplit,
            asConst: zeroSplit,
            nonNullBang: zeroSplit,
            totalAssertionSites: zeroSplit,
            hotspots: [],
          },
          wireBoundary: {
            filesScanned: 0,
            wireJsonCasts: zeroSplit,
            jsonParseCasts: zeroSplit,
            bareJsonCasts: zeroSplit,
            unvalidatedRequestBodies: zeroSplit,
            violations: [],
            hotspots: [],
          },
          deadModules: {
            filesIndexed: 0,
            entrySeedsCount: 0,
            deadCount: baseline.metrics.deadModules,
            deadModules: [],
          },
          toolchain: {
            skipped: true,
            tsc: { ran: false, timedOut: false, projectsChecked: [], totalErrors: 0, byCode: {}, sampleErrors: [] },
            eslint: { ran: false, timedOut: false, totalErrors: 0, totalWarnings: cached.eslintWarnings, byRule: {} },
            migrations: { migrationDir: null, totalFiles: 0, duplicatePrefixes: [] },
            bundle: { distPresent: false, buildRan: false, buildPassed: null, totalBytes: 0, largestChunks: [] },
          },
          diffGuard: {
            baseRef: options.baseRef ?? 'HEAD',
            baseCommit: preTree.headSha,
            filesChanged: 0,
            passed: true,
            totalAddedViolations: 0,
            violations: [],
          },
          witnesses: {
            passed: true,
            durationMs: 0,
            checks: [],
          },
          metrics: baseline.metrics,
          health: { ...baseline.health, overall: cached.healthOverall },
          durationMs: 0,
        };
        return {
          passed: true,
          baselinePath,
          baselineExists: true,
          sealValid: true,
          expectedSeal: baseline.sealSha256,
          actualSeal: baseline.sealSha256,
          regressions: [],
          improvements: [],
          unchanged: [],
          graduatedZeroGates: [],
          handoffDrift: options.checkHandoff !== false
            ? {
                passed: true,
                path: path.join(repoPath, 'NEXT_SESSION_PROMPT.md'),
                version: null,
                date: null,
                embeddedSeal: baseline.sealSha256,
                embeddedHead: preTree.headSha,
                issues: [],
              }
            : null,
          live: cachedLive,
        };
      }
    }
  }

  const live = await runLiveScan(repoPath, options);

  if (!baseline) {
    return {
      passed: false,
      baselinePath,
      baselineExists: false,
      sealValid: false,
      expectedSeal: null,
      actualSeal: null,
      regressions: [],
      improvements: [],
      unchanged: [],
      graduatedZeroGates: [],
      handoffDrift: null,
      live,
    };
  }

  const expectedSeal = computeBaselineSeal(baseline.metrics);
  const sealValid = baseline.sealSha256 === expectedSeal;
  const cmp = compareMetrics(baseline.metrics, live.metrics, Boolean(options.skipToolchain));

  const handoffDrift =
    options.checkHandoff !== false
      ? await verifyNextSessionPrompt(repoPath, undefined, baseline)
      : null;

  const diffOk = options.skipDiffGuard ? true : live.diffGuard.passed;
  const handoffOk = handoffDrift ? handoffDrift.passed : true;
  const passed =
    sealValid &&
    live.witnesses.passed &&
    cmp.regressions.length === 0 &&
    diffOk &&
    handoffOk;

  if (passed) {
    const postTree = await computeWorkspaceTreeState(repoPath, baseline.sealSha256);
    await writeVerifyReceipt(repoPath, {
      schemaVersion: 1,
      treeKind: postTree.treeKind,
      tier: 'full',
      treeHash: postTree.treeHash,
      headSha: postTree.headSha,
      baselineSeal: postTree.baselineSeal,
      passed: true,
      healthOverall: live.health.overall,
      eslintWarnings: live.metrics.eslintWarnings,
      baselineWarnings: baseline.metrics.eslintWarnings,
      diffViolations: live.diffGuard.totalAddedViolations,
      verifiedAt: new Date().toISOString(),
    });
  }

  return {
    passed,
    baselinePath,
    baselineExists: true,
    sealValid,
    expectedSeal,
    actualSeal: baseline.sealSha256,
    regressions: cmp.regressions,
    improvements: cmp.improvements,
    unchanged: cmp.unchanged,
    graduatedZeroGates: cmp.graduatedZeroGates,
    handoffDrift,
    live,
  };
}

export async function ratchetBaseline(
  rawRepoPath: string,
  options: LiveScanOptions & { init?: boolean } = {},
): Promise<RatchetLockResult> {
  const repoPath = path.resolve(rawRepoPath);
  const baselinePath = getBaselineFilePath(repoPath);
  const existing = await readBaselineArtifact(repoPath);

  if (!existing) {
    if (!options.init) {
      return {
        written: false,
        reason: 'No existing baseline found. Pass --init to create the initial sealed baseline.',
        baselinePath,
        previousSeal: null,
        newSeal: null,
        improvements: [],
        regressions: [],
        graduatedZeroGates: [],
        baseline: null,
      };
    }
    const { artifact } = await captureBaseline(repoPath, options);
    return {
      written: true,
      reason: 'Initialized sealed baseline.',
      baselinePath,
      previousSeal: null,
      newSeal: artifact.sealSha256,
      improvements: [],
      regressions: [],
      graduatedZeroGates: artifact.zeroGates,
      baseline: artifact,
    };
  }

  const expectedSeal = computeBaselineSeal(existing.metrics);
  if (existing.sealSha256 !== expectedSeal) {
    return {
      written: false,
      reason: `Baseline seal mismatch (tampered): expected ${expectedSeal.slice(0, 12)}, got ${existing.sealSha256.slice(0, 12)}. Refusing to overwrite.`,
      baselinePath,
      previousSeal: existing.sealSha256,
      newSeal: null,
      improvements: [],
      regressions: [],
      graduatedZeroGates: [],
      baseline: null,
    };
  }

  const live = await runLiveScan(repoPath, options);
  const cmp = compareMetrics(existing.metrics, live.metrics, Boolean(options.skipToolchain));

  if (cmp.regressions.length > 0) {
    return {
      written: false,
      reason: `Ratchet refused: ${cmp.regressions.length} metric(s) regressed upward.`,
      baselinePath,
      previousSeal: existing.sealSha256,
      newSeal: null,
      improvements: cmp.improvements,
      regressions: cmp.regressions,
      graduatedZeroGates: [],
      baseline: null,
    };
  }

  if (cmp.improvements.length === 0) {
    return {
      written: false,
      reason: 'No tracked debt metric decreased; baseline left untouched.',
      baselinePath,
      previousSeal: existing.sealSha256,
      newSeal: existing.sealSha256,
      improvements: [],
      regressions: [],
      graduatedZeroGates: [],
      baseline: existing,
    };
  }

  const updated = buildBaselineArtifact(live);
  await writeBaselineArtifact(repoPath, updated);

  return {
    written: true,
    reason: `Locked ${cmp.improvements.length} improvement(s) with new SHA-256 seal.`,
    baselinePath,
    previousSeal: existing.sealSha256,
    newSeal: updated.sealSha256,
    improvements: cmp.improvements,
    regressions: [],
    graduatedZeroGates: cmp.graduatedZeroGates,
    baseline: updated,
  };
}
