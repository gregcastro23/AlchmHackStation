import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  BundleChunkStat,
  IntakeSnapshot,
  MigrationCollisionResult,
  ToolchainScanResult,
} from '../types';
import {
  getNumber,
  getString,
  isRecord,
  parseJsonUnknown,
  pathExists,
  runSubprocess,
  walkRepoFiles,
} from '../fsWalk';
import { loadCrucibleRepoConfig } from '../riskPolicy';

export interface ToolchainScanOptions {
  skipToolchain?: boolean;
  withBuild?: boolean;
  tscTimeoutMs?: number;
  eslintTimeoutMs?: number;
}

const DEFAULT_TSC_TIMEOUT_MS = 45_000;
const DEFAULT_ESLINT_TIMEOUT_MS = 60_000;

async function resolveBinary(repoPath: string, name: string): Promise<string | null> {
  const localBin = path.join(repoPath, 'node_modules', '.bin', name);
  if (await pathExists(localBin)) return localBin;
  const crucibleBin = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../../../node_modules/.bin',
    name,
  );
  if (await pathExists(crucibleBin)) return crucibleBin;
  const selfBin = path.join(process.cwd(), 'node_modules', '.bin', name);
  if (await pathExists(selfBin)) return selfBin;
  return null;
}

async function scanMigrations(
  repoPath: string,
  migrationDirs: readonly string[],
  datalessSet: ReadonlySet<string>,
): Promise<MigrationCollisionResult> {
  if (migrationDirs.length === 0) {
    return { migrationDir: null, totalFiles: 0, duplicatePrefixes: [] };
  }

  const migrationDir = migrationDirs[0];
  const cleanMigDir = migrationDir.replace(/\\/g, '/').replace(/\/+$/, '');
  const walkedSql = await walkRepoFiles(repoPath, {
    subDirs: [cleanMigDir],
    extensions: new Set(['.sql']),
    datalessSet,
    maxFiles: 5000,
  });
  const entries = walkedSql
    .filter((rel) => path.posix.dirname(rel) === cleanMigDir)
    .map((rel) => path.posix.basename(rel))
    .filter((f) => !/\s\d+\.sql$/.test(f))
    .sort((a, b) => a.localeCompare(b));

  const repoConfig = await loadCrucibleRepoConfig(repoPath);
  const floor = repoConfig.migrations.uniquePrefixFloor;
  const allowSet = new Set(repoConfig.migrations.legacyAllowlist);
  const frozenCount = repoConfig.migrations.frozenPreFloorCount;

  const byPrefix = new Map<string, { numPrefix: number; files: string[] }>();
  const preFloorFiles: string[] = [];

  for (const file of entries) {
    const match = /^(\d+)[-_]/.exec(file);
    if (!match) continue;
    const numPrefix = Number.parseInt(match[1], 10);
    const key = String(numPrefix);
    const group = byPrefix.get(key) ?? { numPrefix, files: [] };
    group.files.push(file);
    byPrefix.set(key, group);
    if (floor !== null && numPrefix < floor) {
      preFloorFiles.push(file);
    }
  }

  const duplicatePrefixes: Array<{ prefix: string; files: string[] }> = [];
  for (const [prefix, group] of byPrefix.entries()) {
    if (group.files.length <= 1) continue;
    const isLegacyAllowed =
      floor !== null &&
      group.numPrefix < floor &&
      allowSet.size > 0 &&
      group.files.every((f) => allowSet.has(f));
    if (!isLegacyAllowed) {
      duplicatePrefixes.push({ prefix, files: group.files });
    }
  }

  if (floor !== null) {
    const unexpectedFromFrozen =
      frozenCount !== null && preFloorFiles.length > frozenCount
        ? preFloorFiles.filter((f) => !allowSet.has(f))
        : [];
    const newlyAddedPreFloor: string[] = [];
    const gitStatus = await runSubprocess(
      'git',
      ['--no-optional-locks', 'status', '--porcelain=v1', '-uall', '--', migrationDir],
      { cwd: repoPath, timeoutMs: 4000 },
    );
    if (gitStatus.exitCode === 0) {
      for (const rawLine of gitStatus.stdout.split('\n')) {
        if (rawLine.length < 4) continue;
        const code = rawLine.slice(0, 2);
        if (code !== '??' && !code.startsWith('A')) continue;
        const rel = rawLine.slice(3).trim().replace(/^"|"$/g, '');
        const fileName = path.basename(rel);
        if (!fileName.endsWith('.sql') || /\s\d+\.sql$/.test(fileName)) continue;
        const m = /^(\d+)[-_]/.exec(fileName);
        if (!m) continue;
        const num = Number.parseInt(m[1], 10);
        if (num < floor && !allowSet.has(fileName)) {
          newlyAddedPreFloor.push(fileName);
        }
      }
    }

    const flagged = [...new Set([...unexpectedFromFrozen, ...newlyAddedPreFloor])];
    if (flagged.length > 0 || (frozenCount !== null && preFloorFiles.length > frozenCount)) {
      duplicatePrefixes.push({
        prefix: `<${floor}`,
        files: (flagged.length > 0 ? flagged : preFloorFiles).slice(0, 5),
      });
    }
  }

  duplicatePrefixes.sort((a, b) => a.prefix.localeCompare(b.prefix));
  return { migrationDir, totalFiles: entries.length, duplicatePrefixes };
}

async function inspectBundle(
  repoPath: string,
  withBuild: boolean,
  packageManager: IntakeSnapshot['stack']['packageManager'],
): Promise<ToolchainScanResult['bundle']> {
  let buildRan = false;
  let buildPassed: boolean | null = null;

  if (withBuild) {
    buildRan = true;
    const cmd = packageManager === 'pnpm' ? 'pnpm' : packageManager === 'yarn' ? 'yarn' : 'bun';
    const res = await runSubprocess(cmd, ['run', 'build'], {
      cwd: repoPath,
      timeoutMs: 120_000,
    });
    buildPassed = res.exitCode === 0 && !res.timedOut;
  }

  const candidateDirs = ['dist/assets', 'dist', '.next/static/chunks'];
  let chunkDir: string | null = null;
  for (const candidate of candidateDirs) {
    if (await pathExists(path.join(repoPath, candidate))) {
      chunkDir = candidate;
      break;
    }
  }

  if (!chunkDir) {
    return {
      distPresent: false,
      buildRan,
      buildPassed,
      totalBytes: 0,
      largestChunks: [],
    };
  }

  const chunks: BundleChunkStat[] = [];
  let totalBytes = 0;

  try {
    const entries = await fs.readdir(path.join(repoPath, chunkDir), { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (!/\.(?:js|mjs|css)$/.test(entry.name)) continue;
      const stat = await fs.stat(path.join(repoPath, chunkDir, entry.name));
      totalBytes += stat.size;
      chunks.push({ file: `${chunkDir}/${entry.name}`, bytes: stat.size });
    }
  } catch {
    // Ignore unreadable bundle directory
  }

  chunks.sort((a, b) => b.bytes - a.bytes);
  return {
    distPresent: true,
    buildRan,
    buildPassed,
    totalBytes,
    largestChunks: chunks.slice(0, 10),
  };
}

function parseTscOutput(output: string): {
  totalErrors: number;
  byCode: Record<string, number>;
  sampleErrors: string[];
} {
  const byCode: Record<string, number> = {};
  const sampleErrors: string[] = [];
  let totalErrors = 0;

  for (const rawLine of output.split('\n')) {
    const match = /\berror\s+(TS\d+):/.exec(rawLine);
    if (!match) continue;
    totalErrors += 1;
    const code = match[1];
    byCode[code] = (byCode[code] ?? 0) + 1;
    if (sampleErrors.length < 10) {
      sampleErrors.push(rawLine.trim().slice(0, 200));
    }
  }

  return { totalErrors, byCode, sampleErrors };
}

function parseEslintJson(raw: string): {
  totalErrors: number;
  totalWarnings: number;
  byRule: Record<string, number>;
} {
  let totalErrors = 0;
  let totalWarnings = 0;
  const byRule: Record<string, number> = {};

  const jsonStart = raw.indexOf('[');
  if (jsonStart === -1) return { totalErrors: 0, totalWarnings: 0, byRule };

  try {
    const parsed = parseJsonUnknown(raw.slice(jsonStart));
    if (!Array.isArray(parsed)) return { totalErrors: 0, totalWarnings: 0, byRule };
    for (const fileEntry of parsed) {
      if (typeof fileEntry !== 'object' || fileEntry === null || Array.isArray(fileEntry)) continue;
      const entryObj = fileEntry;
      if ('errorCount' in entryObj) {
        const ec = getNumber(entryObj, 'errorCount');
        if (ec !== null) totalErrors += ec;
      }
      if ('warningCount' in entryObj) {
        const wc = getNumber(entryObj, 'warningCount');
        if (wc !== null) totalWarnings += wc;
      }
      if ('messages' in entryObj && Array.isArray(entryObj.messages)) {
        for (const msg of entryObj.messages) {
          if (typeof msg !== 'object' || msg === null || Array.isArray(msg)) continue;
          const ruleId = 'ruleId' in msg ? getString(msg, 'ruleId') : null;
          if (!ruleId) continue;
          byRule[ruleId] = (byRule[ruleId] ?? 0) + 1;
        }
      }
    }
  } catch {
    // Ignore malformed ESLint JSON
  }

  return { totalErrors, totalWarnings, byRule };
}

export async function scanToolchain(
  repoPath: string,
  intake: IntakeSnapshot,
  options: ToolchainScanOptions = {},
): Promise<ToolchainScanResult> {
  const migrations = await scanMigrations(
    repoPath,
    intake.stack.migrationDirs,
    new Set<string>(intake.datalessFiles),
  );
  const bundle = await inspectBundle(repoPath, Boolean(options.withBuild), intake.stack.packageManager);

  const linterKind = intake.stack.linterKind ?? (intake.stack.eslintConfigs.length > 0 ? 'eslint' : 'none');
  const linterConfigured = linterKind !== 'none';
  const missingNodeModules = Boolean(
    intake.stack.hasPackageJson &&
      intake.stack.hasDeclaredDependencies &&
      intake.stack.hasNodeModules === false,
  );

  if (options.skipToolchain || missingNodeModules) {
    return {
      skipped: true,
      skipReason: options.skipToolchain ? 'flag' : 'dependencies_not_installed',
      linterKind,
      linterConfigured,
      tsc: {
        ran: false,
        timedOut: false,
        projectsChecked: [],
        totalErrors: 0,
        byCode: {},
        sampleErrors: [],
      },
      eslint: {
        ran: false,
        timedOut: false,
        totalErrors: 0,
        totalWarnings: 0,
        byRule: {},
      },
      migrations,
      bundle,
    };
  }

  // ---- TypeScript compiler pass (handles solution-style references!) ----
  const tscBin = await resolveBinary(repoPath, 'tsc');
  const tscProjects: string[] =
    intake.stack.tsconfigReferences.length > 0
      ? intake.stack.tsconfigReferences
      : intake.stack.tsconfigFiles.includes('tsconfig.json')
        ? ['tsconfig.json']
        : [];

  let tscRan = false;
  let tscTimedOut = false;
  let tscTotalErrors = 0;
  const tscByCode: Record<string, number> = {};
  const tscSampleErrors: string[] = [];

  if (tscBin && tscProjects.length > 0) {
    tscRan = true;
    for (const proj of tscProjects) {
      const res = await runSubprocess(tscBin, ['--noEmit', '--pretty', 'false', '-p', proj], {
        cwd: repoPath,
        timeoutMs: options.tscTimeoutMs ?? DEFAULT_TSC_TIMEOUT_MS,
      });
      if (res.timedOut) {
        tscTimedOut = true;
        continue;
      }
      const parsed = parseTscOutput(`${res.stdout}\n${res.stderr}`);
      tscTotalErrors += parsed.totalErrors;
      for (const [code, count] of Object.entries(parsed.byCode)) {
        tscByCode[code] = (tscByCode[code] ?? 0) + count;
      }
      for (const sample of parsed.sampleErrors) {
        if (tscSampleErrors.length < 10) tscSampleErrors.push(sample);
      }
    }
  }

  // ---- Polyglot Linter Pass (ESLint -> Biome -> Oxlint -> Unconfigured) ----
  const eslintBin = await resolveBinary(repoPath, 'eslint');
  let eslintRan = false;
  let eslintTimedOut = false;
  let eslintErrors = 0;
  let eslintWarnings = 0;
  let eslintByRule: Record<string, number> = {};

  if (linterKind === 'eslint' && eslintBin) {
    eslintRan = true;
    const allSrcFiles = await walkRepoFiles(repoPath, {
      extensions: new Set(['.ts', '.tsx', '.js', '.jsx']),
      maxFiles: 1200,
    });
    const targets = allSrcFiles.length >= 1000 && (await pathExists(path.join(repoPath, 'src')))
      ? ['src']
      : ['.'];

    const res = await runSubprocess(eslintBin, [...targets, '--format', 'json'], {
      cwd: repoPath,
      timeoutMs: options.eslintTimeoutMs ?? DEFAULT_ESLINT_TIMEOUT_MS,
      env: { ...process.env, NODE_OPTIONS: '--max-old-space-size=3072' },
    });
    if (res.timedOut) {
      eslintTimedOut = true;
    } else {
      const parsed = parseEslintJson(res.stdout);
      eslintErrors = parsed.totalErrors;
      eslintWarnings = parsed.totalWarnings;
      eslintByRule = parsed.byRule;
    }
  } else if (linterKind === 'biome') {
    const biomeBin = path.join(repoPath, 'node_modules', '.bin', 'biome');
    if (await pathExists(biomeBin)) {
      eslintRan = true;
      const res = await runSubprocess(biomeBin, ['check', '--reporter=json', '.'], {
        cwd: repoPath,
        timeoutMs: options.eslintTimeoutMs ?? DEFAULT_ESLINT_TIMEOUT_MS,
      });
      if (res.timedOut) {
        eslintTimedOut = true;
      } else {
        const jsonStart = res.stdout.indexOf('{');
        if (jsonStart !== -1) {
          try {
            const parsed = parseJsonUnknown(res.stdout.slice(jsonStart));
            if (isRecord(parsed)) {
              const summary = parsed['summary'];
              if (isRecord(summary)) {
                eslintErrors = getNumber(summary, 'errors') ?? 0;
                eslintWarnings = getNumber(summary, 'warnings') ?? 0;
              }
            }
          } catch {
            // Safe fallback on unrecognized biome output
          }
        }
      }
    }
  } else if (linterKind === 'oxlint') {
    const oxlintBin = path.join(repoPath, 'node_modules', '.bin', 'oxlint');
    if (await pathExists(oxlintBin)) {
      eslintRan = true;
      const res = await runSubprocess(oxlintBin, ['--format', 'json', '.'], {
        cwd: repoPath,
        timeoutMs: options.eslintTimeoutMs ?? DEFAULT_ESLINT_TIMEOUT_MS,
      });
      if (res.timedOut) {
        eslintTimedOut = true;
      } else {
        const jsonStart = res.stdout.indexOf('{');
        if (jsonStart !== -1) {
          try {
            const parsed = parseJsonUnknown(res.stdout.slice(jsonStart));
            if (isRecord(parsed)) {
              const diags = parsed['diagnostics'];
              if (Array.isArray(diags)) {
                for (const d of diags) {
                  if (isRecord(d)) {
                    const sev = getString(d, 'severity');
                    if (sev === 'error') eslintErrors += 1;
                    else eslintWarnings += 1;
                  }
                }
              }
            }
          } catch {
            // Safe fallback on unrecognized oxlint output
          }
        }
      }
    }
  }

  return {
    skipped: false,
    skipReason: null,
    linterKind,
    linterConfigured,
    tsc: {
      ran: tscRan,
      timedOut: tscTimedOut,
      projectsChecked: tscProjects,
      totalErrors: tscTotalErrors,
      byCode: tscByCode,
      sampleErrors: tscSampleErrors,
    },
    eslint: {
      ran: eslintRan,
      timedOut: eslintTimedOut,
      totalErrors: eslintErrors,
      totalWarnings: eslintWarnings,
      byRule: eslintByRule,
    },
    migrations,
    bundle,
  };
}
