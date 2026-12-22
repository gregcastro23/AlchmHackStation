import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { WitnessCheckDetail, WitnessSuiteResult } from './types';
import { resolveRepoCacheDir } from './cachePaths';
import {
  computeSha256Hex,
  getBoolean,
  getNumber,
  getString,
  isRecord,
  parseJsonUnknown,
  pathExists,
  runSubprocess,
} from './fsWalk';
import { scanSourceAssertions } from './scanners/assertionsScanner';
import { scanSourceWireBoundaries } from './scanners/wireBoundaryScanner';
import { scanDeadModules } from './scanners/deadModuleScanner';
import { runDiffGuard } from './diffGuard';
import { verifyNextSessionPrompt } from './handoff';

export const WITNESS_CACHE_REL_PATH = '.alchm/cache/witness-cache.json';

export interface WitnessOptions {
  repoPath?: string;
  force?: boolean;
}

const CRUCIBLE_WITNESS_FILES = [
  'scanners/assertionsScanner.ts',
  'scanners/wireBoundaryScanner.ts',
  'scanners/deadModuleScanner.ts',
  'scanners/toolchainScanner.ts',
  'diffGuard.ts',
  'handoff.ts',
  'witness.ts',
];

async function hashFileIfExists(absPath: string): Promise<string> {
  if (!(await pathExists(absPath))) return 'ABSENT';
  try {
    return computeSha256Hex(await fs.readFile(absPath, 'utf8'));
  } catch {
    return 'UNREADABLE';
  }
}

export async function computeWitnessInputHash(targetRepoPath: string): Promise<string> {
  const parts: string[] = [];
  const currentFile = fileURLToPath(import.meta.url);
  const crucibleDir = path.dirname(currentFile);
  const crucibleRepoRoot = path.resolve(crucibleDir, '../..');

  let foundSourceFiles = 0;
  for (const rel of CRUCIBLE_WITNESS_FILES) {
    const fileHash = await hashFileIfExists(path.join(crucibleDir, rel));
    if (fileHash !== 'ABSENT') foundSourceFiles += 1;
    parts.push(`crucible:${rel}:${fileHash}`);
  }
  if (foundSourceFiles === 0) {
    // Running from bundled @alchm/crucible CLI: hash bundle itself so upgrades invalidate cache
    parts.push(`bundle:${await hashFileIfExists(currentFile)}`);
  }
  for (const rel of ['package.json', 'tsconfig.json']) {
    parts.push(`crucible-cfg:${rel}:${await hashFileIfExists(path.join(crucibleRepoRoot, rel))}`);
  }

  const resolvedTarget = path.resolve(targetRepoPath);
  const targetCfgNames = new Set<string>(['package.json', 'tsconfig.json']);
  try {
    const entries = await fs.readdir(resolvedTarget);
    for (const entry of entries) {
      if (/^tsconfig(?:\..+)?\.json$/i.test(entry)) {
        targetCfgNames.add(entry);
      }
    }
  } catch {
    // Ignore unreadable repo root
  }

  for (const cfgName of [...targetCfgNames].sort((a, b) => a.localeCompare(b))) {
    parts.push(`target:${cfgName}:${await hashFileIfExists(path.join(resolvedTarget, cfgName))}`);
  }

  return computeSha256Hex(parts.join('\n'));
}

async function readWitnessCache(
  repoPath: string,
  expectedHash: string,
): Promise<WitnessSuiteResult | null> {
  const cacheDir = await resolveRepoCacheDir(repoPath);
  const cachePath = path.join(cacheDir, 'witness-cache.json');
  if (!(await pathExists(cachePath))) return null;
  try {
    const parsed = parseJsonUnknown(await fs.readFile(cachePath, 'utf8'));
    if (!isRecord(parsed)) return null;
    if (getNumber(parsed, 'schemaVersion') !== 1) return null;
    if (getString(parsed, 'inputHash') !== expectedHash) return null;
    if (getBoolean(parsed, 'passed') !== true) return null;
    const rawChecks = parsed['checks'];
    if (!Array.isArray(rawChecks) || rawChecks.length !== 5) return null;
    const checks: WitnessCheckDetail[] = [];
    for (const item of rawChecks) {
      if (!isRecord(item)) return null;
      const scanner = getString(item, 'scanner');
      if (
        scanner !== 'assertions' &&
        scanner !== 'wireBoundary' &&
        scanner !== 'deadModule' &&
        scanner !== 'diffGuard' &&
        scanner !== 'handoffDrift'
      ) {
        return null;
      }
      checks.push({
        scanner,
        passed: getBoolean(item, 'passed') ?? false,
        negativeControlCaught: getBoolean(item, 'negativeControlCaught') ?? false,
        positiveControlClean: getBoolean(item, 'positiveControlClean') ?? false,
        detail: getString(item, 'detail') ?? 'cached',
      });
    }
    return {
      passed: true,
      durationMs: 0,
      checks,
    };
  } catch {
    return null;
  }
}

async function writeWitnessCache(
  repoPath: string,
  inputHash: string,
  result: WitnessSuiteResult,
): Promise<void> {
  const cacheDir = await resolveRepoCacheDir(repoPath);
  const cachePath = path.join(cacheDir, 'witness-cache.json');
  await fs.mkdir(path.dirname(cachePath), { recursive: true });
  await fs.writeFile(
    cachePath,
    `${JSON.stringify(
      {
        schemaVersion: 1,
        inputHash,
        passed: result.passed,
        verifiedAt: new Date().toISOString(),
        checks: result.checks,
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
}

export class WitnessFailureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WitnessFailureError';
  }
}

export async function verifyScannerWitnesses(
  options: WitnessOptions = {},
): Promise<WitnessSuiteResult> {
  const startedAt = Date.now();
  let inputHash: string | null = null;
  if (options.repoPath) {
    inputHash = await computeWitnessInputHash(options.repoPath);
    if (!options.force) {
      const cached = await readWitnessCache(options.repoPath, inputHash);
      if (cached) {
        return {
          passed: cached.passed,
          durationMs: Date.now() - startedAt,
          checks: cached.checks,
        };
      }
    }
  }
  const checks: WitnessCheckDetail[] = [];

  // 1. Assertions Scanner Control Witness
  {
    const mutant = [
      'export function bad(x: unknown, y: string | null) {',
      '  const a = x as any;',
      '  const b = x as unknown as number;',
      '  const c = x as string;',
      '  const d = y!;',
      '  const e = "ok" as const;',
      '  return { a, b, c, d, e };',
      '}',
    ].join('\n');
    const clean = [
      'export function good(x: unknown) {',
      '  return typeof x === "string" ? x : "fallback";',
      '}',
    ].join('\n');
    const badRes = scanSourceAssertions('src/mutant.ts', mutant);
    const cleanRes = scanSourceAssertions('src/clean.ts', clean);
    const negOk =
      badRes.asAny >= 1 &&
      badRes.asUnknownAs >= 1 &&
      badRes.singleAs >= 1 &&
      badRes.nonNullBang >= 1 &&
      badRes.asConst >= 1;
    const posOk =
      cleanRes.asAny === 0 &&
      cleanRes.asUnknownAs === 0 &&
      cleanRes.singleAs === 0 &&
      cleanRes.nonNullBang === 0;
    checks.push({
      scanner: 'assertions',
      passed: negOk && posOk,
      negativeControlCaught: negOk,
      positiveControlClean: posOk,
      detail: negOk && posOk
        ? `caught asAny=${badRes.asAny} chained=${badRes.asUnknownAs} single=${badRes.singleAs} bang=${badRes.nonNullBang} const=${badRes.asConst}; clean=0`
        : `failed negOk=${negOk} posOk=${posOk}`,
    });
  }

  // 2. Wire Boundary Scanner Control Witness
  {
    const mutant = [
      'export async function POST(req: Request) {',
      '  const body = await req.json();',
      '  const res = await fetch("https://example.com");',
      '  const data = (await res.json()) as { id: string };',
      '  const bypass = JSON.parse(await res.text()) as { bypass: boolean };',
      '  const parsed = JSON.parse("{\\"a\\":1}") as { a: number };',
      '  return { body, data, bypass, parsed };',
      '}',
    ].join('\n');
    const clean = [
      'export async function POST(req: Request) {',
      '  const raw: unknown = await req.json();',
      '  if (typeof raw === "object" && raw !== null) return raw;',
      '  return null;',
      '}',
    ].join('\n');
    const badRes = scanSourceWireBoundaries('src/app/api/demo/route.ts', mutant);
    const cleanRes = scanSourceWireBoundaries('src/app/api/demo/route.ts', clean);
    const wireCastCount = badRes.filter((v) => v.kind === 'bare_response_json_cast').length;
    const caughtJsonParse = badRes.some((v) => v.kind === 'json_parse_cast');
    const caughtReq = badRes.some((v) => v.kind === 'unvalidated_request_body');
    const negOk = wireCastCount >= 2 && caughtJsonParse && caughtReq;
    const posOk = cleanRes.length === 0;
    checks.push({
      scanner: 'wireBoundary',
      passed: negOk && posOk,
      negativeControlCaught: negOk,
      positiveControlClean: posOk,
      detail: negOk && posOk
        ? `caught wireJson=${wireCastCount} jsonParse=true unvalidatedReq=true; clean=0`
        : `failed wireCastCount=${wireCastCount} caughtJsonParse=${caughtJsonParse} caughtReq=${caughtReq} cleanLen=${cleanRes.length}`,
    });
  }

  // Ephemeral workspace for filesystem/git witnesses
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'alchm-crucible-witness-'));
  try {
    await fs.mkdir(path.join(tmpDir, 'src'), { recursive: true });

    // 3. Dead Module Scanner Control Witness
    await fs.writeFile(
      path.join(tmpDir, 'src', 'main.ts'),
      'import { alive } from "./alive";\nconsole.log(alive);\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(tmpDir, 'src', 'alive.ts'),
      'export const alive = 42;\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(tmpDir, 'src', 'orphan.ts'),
      'export const orphan = 99;\n',
      'utf8',
    );
    const deadRes = await scanDeadModules(tmpDir);
    const negDeadOk = deadRes.deadModules.includes('src/orphan.ts');
    const posDeadOk = !deadRes.deadModules.includes('src/alive.ts');
    checks.push({
      scanner: 'deadModule',
      passed: negDeadOk && posDeadOk,
      negativeControlCaught: negDeadOk,
      positiveControlClean: posDeadOk,
      detail: negDeadOk && posDeadOk
        ? 'caught src/orphan.ts; preserved reachable src/alive.ts'
        : `deadModules=${deadRes.deadModules.join(',')}`,
    });

    // 4. Diff Guard Control Witness (temp git repo)
    await runSubprocess('git', ['init'], { cwd: tmpDir, timeoutMs: 5000 });
    await runSubprocess('git', ['config', 'user.email', 'witness@alchm.local'], { cwd: tmpDir, timeoutMs: 5000 });
    await runSubprocess('git', ['config', 'user.name', 'Crucible Witness'], { cwd: tmpDir, timeoutMs: 5000 });
    await runSubprocess('git', ['add', '.'], { cwd: tmpDir, timeoutMs: 5000 });
    await runSubprocess('git', ['commit', '-m', 'init'], { cwd: tmpDir, timeoutMs: 5000 });

    const cleanDiff = await runDiffGuard(tmpDir, { baseRef: 'HEAD' });
    await fs.writeFile(
      path.join(tmpDir, 'src', 'alive.ts'),
      'export const alive = (42 as unknown as number);\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(tmpDir, 'src', 'ghost.ts'),
      'export const ghost = true;\n',
      'utf8',
    );
    const dirtyDiff = await runDiffGuard(tmpDir, { baseRef: 'HEAD' });
    const caughtCastSlip = dirtyDiff.violations.some((v) => v.kind === 'asUnknownAs');
    const caughtUntracked = dirtyDiff.violations.some((v) => v.kind === 'untrackedSource');
    const negDiffOk = !dirtyDiff.passed && caughtCastSlip && caughtUntracked;
    const posDiffOk = cleanDiff.passed;
    checks.push({
      scanner: 'diffGuard',
      passed: negDiffOk && posDiffOk,
      negativeControlCaught: negDiffOk,
      positiveControlClean: posDiffOk,
      detail: negDiffOk && posDiffOk
        ? 'caught +1 asUnknownAs & untracked src/ghost.ts; clean diff passed'
        : `clean=${cleanDiff.passed} castSlip=${caughtCastSlip} untracked=${caughtUntracked}`,
    });

    // 5. Handoff Drift Verifier Control Witness
    const badHandoffPath = path.join(tmpDir, 'BAD_HANDOFF.md');
    await fs.writeFile(
      badHandoffPath,
      [
        '<session_handoff version="1.0.0" date="2026-12-22">',
        '  <metadata><repository>/Users/GregCastro/nonexistent/repo</repository></metadata>',
        '  <boot_sequence mandatory="true"><step order="1">ok</step></boot_sequence>',
        '  <hard_invariants><invariant id="x">ok</invariant></hard_invariants>',
        '  <completed_state do_not_reaudit="true"><track id="1" name="t"><item>done</item></track></completed_state>',
        '  <next_horizon_backlog priority_ordered="true">',
        '    <objective id="1" priority="P0"><target_files>src/does-not-exist.ts</target_files></objective>',
        '  </next_horizon_backlog>',
        '  <verification_gates mandatory_before_commit="true"><gate>ok</gate></verification_gates>',
        '</session_handoff>',
      ].join('\n'),
      'utf8',
    );
    const goodHandoffPath = path.join(tmpDir, 'GOOD_HANDOFF.md');
    await fs.writeFile(
      goodHandoffPath,
      [
        '<session_handoff version="1.0.0" date="2026-12-22">',
        '  <metadata><repository>crucible-witness</repository></metadata>',
        '  <boot_sequence mandatory="true"><step order="1">ok</step></boot_sequence>',
        '  <hard_invariants><invariant id="x">ok</invariant></hard_invariants>',
        '  <completed_state do_not_reaudit="true"><track id="1" name="t"><item>done</item></track></completed_state>',
        '  <next_horizon_backlog priority_ordered="true">',
        '    <objective id="1" priority="P0"><target_files>src/alive.ts</target_files></objective>',
        '  </next_horizon_backlog>',
        '  <verification_gates mandatory_before_commit="true"><gate>ok</gate></verification_gates>',
        '</session_handoff>',
      ].join('\n'),
      'utf8',
    );
    const badHandoff = await verifyNextSessionPrompt(tmpDir, badHandoffPath, null);
    const goodHandoff = await verifyNextSessionPrompt(tmpDir, goodHandoffPath, null);
    const caughtLocalLeak = badHandoff.issues.some((i) => i.kind === 'STALE_PATH' && i.ref?.includes('/Users/GregCastro'));
    const caughtMissingRel = badHandoff.issues.some((i) => i.kind === 'STALE_PATH' && i.ref === 'src/does-not-exist.ts');
    const negHandoffOk = !badHandoff.passed && caughtLocalLeak && caughtMissingRel;
    const posHandoffOk = goodHandoff.passed;
    checks.push({
      scanner: 'handoffDrift',
      passed: negHandoffOk && posHandoffOk,
      negativeControlCaught: negHandoffOk,
      positiveControlClean: posHandoffOk,
      detail: negHandoffOk && posHandoffOk
        ? 'caught stale /Users/GregCastro path & missing repo-relative src/does-not-exist.ts; portable XML passed'
        : `negOk=${negHandoffOk} localLeak=${caughtLocalLeak} missingRel=${caughtMissingRel} posOk=${posHandoffOk}`,
    });
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }

  const passed = checks.every((c) => c.passed);
  const result: WitnessSuiteResult = {
    passed,
    durationMs: Date.now() - startedAt,
    checks,
  };
  if (options.repoPath && inputHash && passed) {
    try {
      await writeWitnessCache(options.repoPath, inputHash, result);
    } catch {
      // Cache write failure is non-fatal
    }
  }
  return result;
}
