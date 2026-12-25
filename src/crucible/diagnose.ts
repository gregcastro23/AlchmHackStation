import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  ColdStartDiagnosticReport,
  ColdStartPrescription,
  ColdStartRiskItem,
  ContextBloatSummary,
  CrucibleMetricsPayload,
  FixTopic,
} from './types';
import { pathExists } from './fsWalk';
import { computeHealthBreakdown, runLiveScan } from './ratchet';

export const CRUCIBLE_PUBLIC_VERSION = '0.1.1';

const CONTEXT_PROMPT_CANDIDATES = [
  'NEXT_SESSION_PROMPT.md',
  'CLAUDE.md',
  'AGENTS.md',
  '.cursorrules',
];

async function inspectContextBloat(repoPath: string): Promise<ContextBloatSummary> {
  const promptFiles: string[] = [];
  let totalBytes = 0;
  let unarchivedTracks = 0;

  for (const rel of CONTEXT_PROMPT_CANDIDATES) {
    const abs = path.join(repoPath, rel);
    if (!(await pathExists(abs))) continue;
    try {
      const content = await fs.readFile(abs, 'utf8');
      const bytes = Buffer.byteLength(content, 'utf8');
      promptFiles.push(rel);
      totalBytes += bytes;
      if (rel === 'NEXT_SESSION_PROMPT.md') {
        const inlineTracks = (content.match(/<track\s+/g) ?? []).length;
        const legacyPhases = (content.match(/^###\s+Phase\s+/gim) ?? []).length;
        unarchivedTracks += Math.max(inlineTracks, legacyPhases);
      }
    } catch {
      // Ignore unreadable prompt file
    }
  }

  const hasCrucibleBaseline = await pathExists(
    path.join(repoPath, '.alchm', 'baselines', 'crucible-baseline.json'),
  );
  const estimatedTokens = Math.ceil(totalBytes / 4);
  const bloated = totalBytes > 24_000 || unarchivedTracks > 3;
  const potentialSavedTokens = bloated
    ? Math.max(1000, Math.round(estimatedTokens * 0.78))
    : Math.max(1200, Math.round(estimatedTokens * 0.35));

  return {
    promptFiles,
    totalBytes,
    estimatedTokens,
    unarchivedTracks,
    hasCrucibleBaseline,
    bloated,
    potentialSavedTokens,
  };
}

function countNoun(count: number, singular: string, plural = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

function joinClauses(parts: readonly string[], conjunction = ' & '): string {
  if (parts.length === 0) return '';
  if (parts.length === 1) return parts[0] ?? '';
  if (parts.length === 2) return `${parts[0]}${conjunction}${parts[1]}`;
  return `${parts.slice(0, -1).join(', ')}${conjunction}${parts[parts.length - 1]}`;
}

function formatLocationCount(
  sampleFile: string | null,
  sampleLine: number | null,
  total: number,
): string {
  if (!sampleFile) return '';
  const loc = sampleLine && sampleLine > 0 ? `${sampleFile}:${sampleLine}` : sampleFile;
  const extra = total > 1 ? ` (+${total - 1} more)` : '';
  return `${loc}${extra}`;
}

export async function runColdStartDiagnostic(
  rawRepoPath: string,
  options: { skipToolchain?: boolean } = {},
): Promise<ColdStartDiagnosticReport> {
  const startedAt = Date.now();
  const repoPath = path.resolve(rawRepoPath);

  const [live, contextBloat] = await Promise.all([
    runLiveScan(repoPath, { skipToolchain: options.skipToolchain }),
    inspectContextBloat(repoPath),
  ]);

  const { intake, metrics, health, assertions, wireBoundary, deadModules, toolchain } = live;
  const prodFiles = Math.max(1, assertions.productionFilesScanned);
  const dependenciesInstalled = toolchain.skipReason !== 'dependencies_not_installed';
  const linterKind = toolchain.linterKind ?? intake.stack.linterKind ?? 'none';
  const linterConfigured = toolchain.linterConfigured ?? linterKind !== 'none';

  const stackParts: string[] = [];
  if (intake.stack.frameworkLabel) stackParts.push(intake.stack.frameworkLabel);
  if (intake.stack.tsconfigFiles.length > 0 && !stackParts.includes('TypeScript')) {
    stackParts.push('TypeScript');
  }
  const totalFiles = intake.stack.totalRepoFiles ?? assertions.filesScanned;
  const stackSummary = stackParts.join(' • ') || 'JavaScript / TypeScript';

  // Build concrete risk rows citing real file:line locations
  const risks: ColdStartRiskItem[] = [];

  const unvalReqViolations = wireBoundary.violations.filter(
    (v) => !v.isTest && v.kind === 'unvalidated_request_body',
  );
  if (metrics.unvalidatedRequestBodies > 0) {
    const first = unvalReqViolations[0];
    risks.push({
      severity: 'critical',
      count: metrics.unvalidatedRequestBodies,
      label: `${metrics.unvalidatedRequestBodies} unvalidated request bod${metrics.unvalidatedRequestBodies === 1 ? 'y' : 'ies'}`,
      detail: formatLocationCount(first?.file ?? null, first?.line ?? null, metrics.unvalidatedRequestBodies),
      sampleLocation: first ? `${first.file}:${first.line}` : null,
    });
  }

  const wireCastViolations = wireBoundary.violations.filter(
    (v) => !v.isTest && v.kind === 'bare_response_json_cast',
  );
  if (metrics.wireJsonCastsProduction > 0 || metrics.jsonParseCastsProduction > 0) {
    const first = wireCastViolations[0] ?? wireBoundary.violations.find((v) => !v.isTest);
    const totalBoundaryCasts = metrics.wireJsonCastsProduction + metrics.jsonParseCastsProduction;
    const castBreakdown: string[] = [];
    if (metrics.wireJsonCastsProduction > 0) {
      castBreakdown.push(`${metrics.wireJsonCastsProduction} res.json()`);
    }
    if (metrics.jsonParseCastsProduction > 0) {
      castBreakdown.push(`${metrics.jsonParseCastsProduction} JSON.parse()`);
    }
    risks.push({
      severity: metrics.wireJsonCastsProduction > 0 ? 'critical' : 'warning',
      count: totalBoundaryCasts,
      label: countNoun(totalBoundaryCasts, 'unsafe JSON cast'),
      detail: `${castBreakdown.join(' / ')}${first ? ` · ${first.file}:${first.line}` : ''}`,
      sampleLocation: first ? `${first.file}:${first.line}` : null,
    });
  }

  if (metrics.tscErrors > 0) {
    const sample = toolchain.tsc.sampleErrors[0] ?? '';
    risks.push({
      severity: 'critical',
      count: metrics.tscErrors,
      label: `${metrics.tscErrors} TypeScript compiler error${metrics.tscErrors === 1 ? '' : 's'}`,
      detail: sample.slice(0, 72) || 'Run tsc --noEmit for full list',
      sampleLocation: sample || null,
    });
  }

  if (metrics.eslintErrors > 0 || metrics.eslintWarnings > 0) {
    const lintParts: string[] = [];
    if (metrics.eslintErrors > 0) {
      lintParts.push(countNoun(metrics.eslintErrors, 'lint error'));
    }
    if (metrics.eslintWarnings > 0) {
      lintParts.push(
        countNoun(metrics.eslintWarnings, lintParts.length > 0 ? 'warning' : 'lint warning'),
      );
    }
    risks.push({
      severity: metrics.eslintErrors > 0 ? 'critical' : 'warning',
      count: metrics.eslintErrors + metrics.eslintWarnings,
      label: lintParts.join(', '),
      detail: `Measured via ${linterKind}`,
      sampleLocation: null,
    });
  } else if (!linterConfigured && intake.stack.hasPackageJson && dependenciesInstalled) {
    risks.push({
      severity: 'warning',
      count: 1,
      label: 'Linter unconfigured',
      detail: 'Recommended: add Biome, Oxlint, or ESLint',
      sampleLocation: null,
    });
  }

  if (metrics.asAnyProduction > 0 || metrics.asUnknownAsProduction > 0) {
    const first = assertions.hotspots.find((h) => !h.isTest);
    const totalUnsafe = metrics.asAnyProduction + metrics.asUnknownAsProduction;
    const unsafeParts: string[] = [];
    if (metrics.asAnyProduction > 0) {
      unsafeParts.push(`${metrics.asAnyProduction} as any`);
    }
    if (metrics.asUnknownAsProduction > 0) {
      unsafeParts.push(`${metrics.asUnknownAsProduction} chained`);
    }
    risks.push({
      severity: 'warning',
      count: totalUnsafe,
      label: countNoun(totalUnsafe, 'unsafe type assertion'),
      detail: `${unsafeParts.join(' / ')}${first ? ` · ${first.file}:${first.sampleLine}` : ''}`,
      sampleLocation: first ? `${first.file}:${first.sampleLine}` : null,
    });
  } else if (metrics.nonNullBangProduction > 0 || metrics.singleAsProduction > 0) {
    const first = assertions.hotspots.find((h) => !h.isTest);
    const totalAssertions = metrics.nonNullBangProduction + metrics.singleAsProduction;
    const assertionParts: string[] = [];
    if (metrics.nonNullBangProduction > 0) {
      assertionParts.push(`${metrics.nonNullBangProduction} non-null !`);
    }
    if (metrics.singleAsProduction > 0) {
      assertionParts.push(`${metrics.singleAsProduction} single-as`);
    }
    risks.push({
      severity: 'warning',
      count: totalAssertions,
      label: countNoun(totalAssertions, 'type assertion'),
      detail: `${assertionParts.join(' / ')}${first ? ` · ${first.file}:${first.sampleLine}` : ''}`,
      sampleLocation: first ? `${first.file}:${first.sampleLine}` : null,
    });
  }

  if (metrics.deadModules > 0) {
    const firstDead = deadModules.deadModules[0] ?? null;
    risks.push({
      severity: 'warning',
      count: metrics.deadModules,
      label: `${metrics.deadModules} orphaned module${metrics.deadModules === 1 ? '' : 's'}`,
      detail: formatLocationCount(firstDead, null, metrics.deadModules) || 'Unreachable from routes or scripts',
      sampleLocation: firstDead,
    });
  }

  if (metrics.migrationCollisions > 0) {
    const firstCol = toolchain.migrations.duplicatePrefixes[0];
    risks.push({
      severity: 'critical',
      count: metrics.migrationCollisions,
      label: `${metrics.migrationCollisions} migration prefix collision${metrics.migrationCollisions === 1 ? '' : 's'}`,
      detail: firstCol ? `prefix ${firstCol.prefix}: ${firstCol.files.join(', ')}` : 'Check migration dir',
      sampleLocation: firstCol?.files[0] ?? null,
    });
  }

  if (metrics.untrackedSourceFiles > 0) {
    const firstUntracked = intake.untrackedSourceFiles[0] ?? null;
    risks.push({
      severity: 'warning',
      count: metrics.untrackedSourceFiles,
      label: `${metrics.untrackedSourceFiles} untracked source file${metrics.untrackedSourceFiles === 1 ? '' : 's'}`,
      detail: formatLocationCount(firstUntracked, null, metrics.untrackedSourceFiles),
      sampleLocation: firstUntracked,
    });
  }

  if (!contextBloat.hasCrucibleBaseline || contextBloat.bloated) {
    const approxK = Math.max(1, Math.round(contextBloat.estimatedTokens / 1000));
    risks.push({
      severity: 'warning',
      count: contextBloat.estimatedTokens,
      label: contextBloat.bloated
        ? `Agent context bloat (~${approxK}k tokens)`
        : 'No Crucible regression ratchet',
      detail: contextBloat.bloated
        ? `${contextBloat.promptFiles.join(', ') || 'handoff history'} unarchived; noisy build stdout`
        : 'Unratcheted repo — run `alchm init` to lock baseline & quiet loop',
      sampleLocation: contextBloat.promptFiles[0] ?? null,
    });
  }

  // Axis-bundled [+N pts] simulation (never emits +0 pts on clamped sub-scores)
  const baseOverall = health.overall;
  const simulateGain = (
    patch: (copy: CrucibleMetricsPayload) => void,
  ): number => {
    const copy: CrucibleMetricsPayload = { ...metrics };
    patch(copy);
    const simulated = computeHealthBreakdown(copy, prodFiles);
    return Math.max(1, simulated.overall - baseOverall);
  };

  const candidates: Array<{
    topic: FixTopic;
    pointsGain: number;
    summary: string;
    command: string;
  }> = [];

  if (
    metrics.unvalidatedRequestBodies > 0 ||
    metrics.wireJsonCastsProduction > 0 ||
    metrics.jsonParseCastsProduction > 0
  ) {
    const gain = simulateGain((m) => {
      m.unvalidatedRequestBodies = 0;
      m.wireJsonCastsProduction = 0;
      m.jsonParseCastsProduction = 0;
    });
    const parts: string[] = [];
    if (metrics.unvalidatedRequestBodies > 0) {
      parts.push(countNoun(metrics.unvalidatedRequestBodies, 'API entrypoint'));
    }
    const totalJsonCasts = metrics.wireJsonCastsProduction + metrics.jsonParseCastsProduction;
    if (totalJsonCasts > 0) {
      parts.push(countNoun(totalJsonCasts, 'JSON cast'));
    }
    candidates.push({
      topic: 'boundaries',
      pointsGain: gain,
      summary: `Guard ${joinClauses(parts)} with Zod/runtime parsers`,
      command: 'alchm brief --fix boundaries',
    });
  }

  if (metrics.deadModules > 0 || metrics.migrationCollisions > 0) {
    const gain = simulateGain((m) => {
      m.deadModules = 0;
      m.migrationCollisions = 0;
    });
    let summary: string;
    if (metrics.migrationCollisions > 0 && metrics.deadModules > 0) {
      summary = `Fix ${countNoun(metrics.migrationCollisions, 'migration collision')} & review ${countNoun(metrics.deadModules, 'dead module')}`;
    } else if (metrics.migrationCollisions > 0) {
      summary = `Fix ${countNoun(metrics.migrationCollisions, 'migration collision')}`;
    } else {
      summary = `Remove or wire ${countNoun(metrics.deadModules, 'dead module')} unreachable from routes or scripts`;
    }
    candidates.push({
      topic: 'dead',
      pointsGain: gain,
      summary,
      command: 'alchm brief --fix dead',
    });
  }

  if (
    metrics.tscErrors > 0 ||
    metrics.asAnyProduction > 0 ||
    metrics.asUnknownAsProduction > 0 ||
    metrics.singleAsProduction > 0 ||
    metrics.nonNullBangProduction > 0
  ) {
    const gain = simulateGain((m) => {
      m.tscErrors = 0;
      m.asAnyProduction = 0;
      m.asUnknownAsProduction = 0;
      m.singleAsProduction = 0;
      m.nonNullBangProduction = 0;
    });
    const includeSingleAs =
      metrics.asAnyProduction === 0 &&
      metrics.asUnknownAsProduction === 0 &&
      metrics.singleAsProduction > 0;
    const activeCastKinds =
      (metrics.asAnyProduction > 0 ? 1 : 0) +
      (metrics.asUnknownAsProduction > 0 ? 1 : 0) +
      (metrics.nonNullBangProduction > 0 ? 1 : 0) +
      (includeSingleAs ? 1 : 0);
    const castParts: string[] = [];
    let castTotal = 0;
    if (metrics.asAnyProduction > 0) {
      castParts.push(
        activeCastKinds === 1
          ? countNoun(metrics.asAnyProduction, 'as-any assertion')
          : `${metrics.asAnyProduction} as-any`,
      );
      castTotal += metrics.asAnyProduction;
    }
    if (metrics.asUnknownAsProduction > 0) {
      castParts.push(countNoun(metrics.asUnknownAsProduction, 'chained cast'));
      castTotal += metrics.asUnknownAsProduction;
    }
    if (metrics.nonNullBangProduction > 0) {
      castParts.push(countNoun(metrics.nonNullBangProduction, 'non-null assertion'));
      castTotal += metrics.nonNullBangProduction;
    }
    if (includeSingleAs) {
      castParts.push(countNoun(metrics.singleAsProduction, 'single-as type assertion'));
      castTotal += metrics.singleAsProduction;
    }
    const guardPhrase = castTotal === 1 ? 'with a type guard' : 'with type guards';
    let summary: string;
    if (metrics.tscErrors > 0 && castParts.length > 0) {
      summary = `Clear ${countNoun(metrics.tscErrors, 'tsc error')} & replace ${joinClauses(castParts)} ${guardPhrase}`;
    } else if (metrics.tscErrors > 0) {
      summary = `Clear ${countNoun(metrics.tscErrors, 'tsc error')}`;
    } else {
      summary = `Replace ${joinClauses(castParts)} ${guardPhrase}`;
    }
    candidates.push({
      topic: 'types',
      pointsGain: gain,
      summary,
      command: 'alchm brief --fix types',
    });
  }

  if (
    metrics.eslintErrors > 0 ||
    metrics.eslintWarnings > 0 ||
    metrics.untrackedSourceFiles > 0
  ) {
    const gain = simulateGain((m) => {
      m.eslintErrors = 0;
      m.eslintWarnings = 0;
      m.untrackedSourceFiles = 0;
    });
    const hygieneParts: string[] = [];
    if (metrics.eslintErrors > 0) {
      hygieneParts.push(countNoun(metrics.eslintErrors, 'lint error'));
    }
    if (metrics.eslintWarnings > 0) {
      hygieneParts.push(
        countNoun(metrics.eslintWarnings, hygieneParts.length > 0 ? 'warning' : 'lint warning'),
      );
    }
    if (metrics.untrackedSourceFiles > 0) {
      hygieneParts.push(countNoun(metrics.untrackedSourceFiles, 'untracked source file'));
    }
    candidates.push({
      topic: 'hygiene',
      pointsGain: gain,
      summary: `Clean ${joinClauses(hygieneParts)}`,
      command: 'alchm brief --fix hygiene',
    });
  } else if (!linterConfigured && intake.stack.hasPackageJson && dependenciesInstalled) {
    candidates.push({
      topic: 'hygiene',
      pointsGain: 3,
      summary: 'Configure a linter (Biome, Oxlint, or ESLint) for automatic hygiene gating',
      command: 'alchm brief --fix hygiene',
    });
  }

  candidates.sort((a, b) => b.pointsGain - a.pointsGain);

  const prescriptions: ColdStartPrescription[] = candidates.slice(0, 3).map((item, idx) => ({
    rank: idx + 1,
    topic: item.topic,
    pointsGain: item.pointsGain,
    impactBadge: `[+${item.pointsGain} pts]`,
    summary: item.summary,
    command: item.command,
  }));

  if (!contextBloat.hasCrucibleBaseline || contextBloat.bloated) {
    const savedK = Math.max(1, Math.round(contextBloat.potentialSavedTokens / 1000));
    prescriptions.push({
      rank: prescriptions.length + 1,
      topic: 'init',
      pointsGain: 0,
      impactBadge: contextBloat.bloated ? `[-80% stdout / ~${savedK}k tok]` : '[-80% agent stdout]',
      summary: 'Initialize `.alchm` ratchet + `--agent` compact loop',
      command: 'alchm init',
    });
  }

  const blockingCount = risks.filter((r) => r.severity === 'critical').length;

  return {
    version: CRUCIBLE_PUBLIC_VERSION,
    repoName: intake.repoName,
    stackSummary,
    totalFiles,
    dependenciesInstalled,
    linterConfigured,
    linterKind,
    health,
    contextBloat,
    risks,
    prescriptions,
    blockingCount,
    durationMs: Date.now() - startedAt,
  };
}

export function renderColdStartDiagnostic(report: ColdStartDiagnosticReport): string {
  const lines: string[] = [];
  const bold = (s: string): string => `\x1b[1m${s}\x1b[0m`;
  const dim = (s: string): string => `\x1b[2m${s}\x1b[0m`;
  const green = (s: string): string => `\x1b[32m${s}\x1b[0m`;
  const amber = (s: string): string => `\x1b[33m${s}\x1b[0m`;
  const red = (s: string): string => `\x1b[31m${s}\x1b[0m`;
  const cyan = (s: string): string => `\x1b[36m${s}\x1b[0m`;

  const hygieneLabel = report.linterConfigured
    ? `Hygiene ${report.health.lintHygiene}`
    : 'Hygiene Unconfigured';

  lines.push('');
  lines.push(
    `  ${bold(cyan(`ALCHM CRUCIBLE v${report.version}`))} • ${bold(report.repoName)} ${dim(`(${report.stackSummary} • ${report.totalFiles.toLocaleString()} files)`)}`,
  );
  const scoreColor = report.health.overall >= 80 ? green : report.health.overall >= 55 ? amber : red;
  lines.push(
    `  Health: ${bold(scoreColor(`${report.health.overall} / 100`))}   ${dim('[')}Type Safety ${report.health.typeSafety} ${dim('|')} Boundaries ${report.health.boundarySafety} ${dim('|')} Architecture ${report.health.architecture} ${dim('|')} ${hygieneLabel}${dim(']')}`,
  );
  if (!report.dependenciesInstalled) {
    lines.push(
      `  ${amber('ℹ')} ${dim('node_modules not installed — skipped subprocess tsc/lint (AST scanners ran cleanly; install deps for full type/lint gate).')}`,
    );
  }
  lines.push('');

  lines.push(`  ${bold('CURRENT RISK & ERROR STATE')}`);
  if (report.risks.length === 0) {
    lines.push(`  ${green('✓')} Zero blocking risks or unratcheted debt found.`);
  } else {
    for (const r of report.risks) {
      const icon = r.severity === 'critical' ? red('✗') : amber('⚠');
      lines.push(`  ${icon} ${r.label.padEnd(36)} ${dim(r.detail)}`);
    }
  }
  lines.push('');

  if (report.prescriptions.length > 0) {
    lines.push(`  ${bold('HIGHEST-LEVERAGE IMPROVEMENTS')}`);
    for (const p of report.prescriptions) {
      const badge = p.topic === 'init' ? cyan(p.impactBadge) : green(p.impactBadge);
      lines.push(`  ${p.rank}. ${badge} ${p.summary} ${dim(`(\`${p.command}\`)`)}`);
    }
    lines.push('');
  }

  lines.push(`  ${bold('Next:')}`);
  lines.push(`  • Run ${cyan('alchm init')} to lock a local regression baseline ${dim('(free, offline, zero repo cache clutter)')}`);
  lines.push(`  • Run ${cyan('alchm login')} to open this repo in AlchmHackStation Deck & unlock multi-model risk checks`);
  lines.push('');
  return lines.join('\n');
}
