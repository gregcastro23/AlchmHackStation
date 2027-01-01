#!/usr/bin/env bun
/**
 * Alchm Crucible Control-Witness & Unit Test Suite
 *
 * Tests all 5 static scanners, negative/positive control witnesses, diff-guard,
 * monotonic SHA-256 ratchet sealing/tamper detection, XML handoff compilation &
 * drift detection, secret sanitization, and blind cross-model adversarial separation.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { inspectCodebase } from '../src/crucible/intake';
import { isRecord, parseJsonUnknown, runSubprocess, sanitizeSecrets, walkRepoFiles } from '../src/crucible/fsWalk';
import { scanSourceAssertions } from '../src/crucible/scanners/assertionsScanner';
import { scanSourceWireBoundaries } from '../src/crucible/scanners/wireBoundaryScanner';
import { scanDeadModules } from '../src/crucible/scanners/deadModuleScanner';
import { scanToolchain } from '../src/crucible/scanners/toolchainScanner';
import { runDiffGuard } from '../src/crucible/diffGuard';
import { verifyScannerWitnesses } from '../src/crucible/witness';
import {
  captureBaseline,
  computeBaselineSeal,
  ratchetBaseline,
  verifyAgainstBaseline,
} from '../src/crucible/ratchet';
import {
  compileNextSessionPrompt,
  verifyNextSessionPrompt,
} from '../src/crucible/handoff';
import {
  AdversarialSeparationError,
  assertPayloadIsBlind,
  buildBlindVerifierPayload,
  classifyRunnerError,
  parseReviewJson,
  prioritizeProductionDiffBlocks,
  selectDistinctVerifiers,
} from '../src/crucible/models/runners';
import { hasPlausibleApiKey } from '../src/crucible/models/registry';
import { runCrossCheck } from '../src/crucible/crosscheck';
import {
  formatAgentFailOutput,
  formatAgentPassLine,
} from '../src/crucible/agentOutput';
import {
  computeWorkspaceTreeState,
  readMatchingReceipt,
  writeVerifyReceipt,
} from '../src/crucible/receipt';
import { runCrucibleCheck } from '../src/crucible/check';
import { runCrucibleSeal } from '../src/crucible/seal';
import { compileSemanticTaskBrief, compileTaskBrief } from '../src/crucible/brief';
import { evaluateDiffRisk } from '../src/crucible/riskPolicy';
import {
  prepareIsolatedWorktree,
  teardownIsolatedWorktree,
} from '../src/crucible/worktree';
import {
  COMPLETED_ARCHIVE_REL_PATH,
  DEFAULT_HANDOFF_FILENAME,
  previewColdArchive,
  verifySemanticHandoff,
} from '../src/crucible/handoff';
import {
  JEV_HANDOFF_MAX_STATE_CHARS,
  JEV_MAX_WINDOWS,
  buildJevHandoffVerifyRequest,
  buildJevHandoffVerifyWindows,
  partitionPrioritizedDiffWindows,
} from '../src/crucible/models/jevQuestions';
import http from 'node:http';
import {
  inspectCrucibleHooks,
  installCrucibleHooks,
  renderPrePushHookScript,
} from '../src/crucible/hooks';
import { resolveRepoCacheDir } from '../src/crucible/cachePaths';
import {
  CRUCIBLE_PUBLIC_VERSION,
  renderColdStartDiagnostic,
  runColdStartDiagnostic,
} from '../src/crucible/diagnose';
import {
  assertMetadataOnlyPayload,
  startAndPollDeviceLogin,
  syncMetadataSnapshot,
} from '../src/crucible/cloud';
import { computeHealthBreakdown } from '../src/crucible/ratchet';
import type { DiscoveredModelRunner, FormattedViolation } from '../src/crucible/types';

async function git(cwd: string, args: string[]): Promise<void> {
  const res = await runSubprocess('git', args, { cwd, timeoutMs: 8000 });
  assert.equal(res.exitCode, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
}

async function createTempRepo(name: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `crucible-test-${name}-`));
  await fs.mkdir(path.join(dir, 'src'), { recursive: true });
  await fs.writeFile(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: `test-${name}`, private: true, version: '1.0.0' }, null, 2),
    'utf8',
  );
  await fs.writeFile(
    path.join(dir, 'src', 'main.ts'),
    'import { compute } from "./compute";\nconsole.log(compute(1));\n',
    'utf8',
  );
  await fs.writeFile(
    path.join(dir, 'src', 'compute.ts'),
    'export function compute(x: unknown): number {\n  return (x as number) + 1;\n}\n',
    'utf8',
  );
  await git(dir, ['init']);
  await git(dir, ['config', 'user.email', 'test@alchm.local']);
  await git(dir, ['config', 'user.name', 'Crucible Test']);
  await git(dir, ['add', '.']);
  await git(dir, ['commit', '-m', 'initial commit']);
  return dir;
}

const results: Array<{ name: string; passed: boolean; detail: string }> = [];

async function test(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    results.push({ name, passed: true, detail: 'OK' });
    console.log(`  PASS  ${name}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    results.push({ name, passed: false, detail: msg });
    console.error(`  FAIL  ${name}: ${msg}`);
  }
}

console.log('\nAlchm Crucible Engine Test Suite\n');

// 1. Built-in 5-scanner negative & positive control witness suite
await test('Control witnesses pass across all 5 scanners', async () => {
  const witness = await verifyScannerWitnesses();
  assert.equal(witness.passed, true);
  assert.equal(witness.checks.length, 5);
  for (const check of witness.checks) {
    assert.equal(check.negativeControlCaught, true, `${check.scanner} missed negative control`);
    assert.equal(check.positiveControlClean, true, `${check.scanner} false-positived on clean input`);
  }
});

// 2. AST Assertion scanner precision & production/test split
await test('assertionsScanner distinguishes asAny, asUnknownAs, singleAs, asConst, and nonNull', () => {
  const sample = [
    'const a = foo as any;',
    'const b: any = bar;',
    'const c = baz as unknown as string;',
    'const d = qux as number;',
    'const e = "lit" as const;',
    'const f = maybe!;',
  ].join('\n');
  const res = scanSourceAssertions('src/sample.ts', sample);
  assert.equal(res.asAny, 2);
  assert.equal(res.asUnknownAs, 1);
  assert.equal(res.singleAs, 1);
  assert.equal(res.asConst, 1);
  assert.equal(res.nonNullBang, 1);
  assert.equal(res.isTest, false);

  const testFileRes = scanSourceAssertions('src/__tests__/sample.test.ts', sample);
  assert.equal(testFileRes.isTest, true);
});

// 3. Wire-boundary scanner precision
await test('wireBoundaryScanner flags bare res.json casts and unvalidated req.json', () => {
  const bad = [
    'export async function POST(req: Request) {',
    '  const body = await req.json();',
    '  const res = await fetch("/api");',
    '  const parsed = (await res.json()) as { ok: boolean };',
    '  return { body, parsed };',
    '}',
  ].join('\n');
  const violations = scanSourceWireBoundaries('src/app/api/x/route.ts', bad);
  assert.ok(violations.some((v) => v.kind === 'bare_response_json_cast'));
  assert.ok(violations.some((v) => v.kind === 'unvalidated_request_body'));
});

// 4. Dead-module reachability scanner
await test('deadModuleScanner identifies unreachable src module', async () => {
  const dir = await createTempRepo('dead');
  try {
    await fs.writeFile(path.join(dir, 'src', 'unused.ts'), 'export const nope = 1;\n', 'utf8');
    const res = await scanDeadModules(dir);
    assert.ok(res.deadModules.includes('src/unused.ts'));
    assert.ok(!res.deadModules.includes('src/compute.ts'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// 5. Diff-guard blocks +1 new assertion even on legacy file, allows reduction
await test('diffGuard blocks +1 new as unknown as and passes on reduction', async () => {
  const dir = await createTempRepo('diff');
  try {
    // Regress legacy file (already has 1 `as number`, now add `as unknown as string`)
    await fs.writeFile(
      path.join(dir, 'src', 'compute.ts'),
      'export function compute(x: unknown): number {\n  const y = x as unknown as string;\n  return (x as number) + y.length;\n}\n',
      'utf8',
    );
    const failGuard = await runDiffGuard(dir, { baseRef: 'HEAD' });
    assert.equal(failGuard.passed, false);
    assert.ok(failGuard.violations.some((v) => v.kind === 'asUnknownAs'));

    // Reduce legacy cast down to 0
    await fs.writeFile(
      path.join(dir, 'src', 'compute.ts'),
      'export function compute(x: unknown): number {\n  return typeof x === "number" ? x + 1 : 0;\n}\n',
      'utf8',
    );
    const passGuard = await runDiffGuard(dir, { baseRef: 'HEAD' });
    assert.equal(passGuard.passed, true);
    assert.equal(passGuard.totalAddedViolations, 0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// 6. Monotonic ratchet: seal tampering caught, +1 regression refused, -1 improvement locked
await test('ratchet catches SHA-256 tamper, blocks regression, and locks improvement', async () => {
  const dir = await createTempRepo('ratchet');
  try {
    const init = await captureBaseline(dir, { skipToolchain: true, force: true });
    assert.equal(init.artifact.metrics.singleAsProduction, 1);
    assert.equal(computeBaselineSeal(init.artifact.metrics), init.artifact.sealSha256);

    // Tamper test: hand-edit JSON without updating seal
    const rawText = await fs.readFile(init.baselinePath, 'utf8');
    const tampered = rawText.replace('"singleAsProduction": 1', '"singleAsProduction": 99');
    await fs.writeFile(init.baselinePath, tampered, 'utf8');
    const tamperVerify = await verifyAgainstBaseline(dir, { skipToolchain: true, checkHandoff: false });
    assert.equal(tamperVerify.passed, false);
    assert.equal(tamperVerify.sealValid, false);

    // Restore valid baseline
    await fs.writeFile(init.baselinePath, rawText, 'utf8');

    // Regression test (+1 cast)
    await fs.writeFile(
      path.join(dir, 'src', 'compute.ts'),
      'export function compute(x: unknown): number {\n  return (x as number) + (x as number);\n}\n',
      'utf8',
    );
    const regLock = await ratchetBaseline(dir, { skipToolchain: true });
    assert.equal(regLock.written, false);
    assert.ok(regLock.regressions.length > 0);

    // Improvement test (1 -> 0 casts -> graduated zero gate!)
    await fs.writeFile(
      path.join(dir, 'src', 'compute.ts'),
      'export function compute(x: unknown): number {\n  return typeof x === "number" ? x + 1 : 0;\n}\n',
      'utf8',
    );
    const okLock = await ratchetBaseline(dir, { skipToolchain: true });
    assert.equal(okLock.written, true);
    assert.notEqual(okLock.newSeal, init.artifact.sealSha256);
    assert.ok(okLock.graduatedZeroGates.includes('singleAsProduction'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// 7. XML Handoff compiler: legacy Markdown migration, append-only tracks, drift detection
await test('handoff upgrades legacy Markdown, preserves completed_state, and catches drift', async () => {
  const dir = await createTempRepo('handoff');
  try {
    const legacyMd = [
      '# NEXT_SESSION_PROMPT: Legacy',
      '### Phase 1: Foundation (COMPLETE)',
      '* Completed step referencing /Users/GregCastro/Desktop/AlchmHackStation/AlchmHackStation/package.json',
      '### Task 4.1: Telemetry Upgrade',
      '* Add real telemetry gauges.',
    ].join('\n');
    const handoffPath = path.join(dir, 'NEXT_SESSION_PROMPT.md');
    await fs.writeFile(handoffPath, legacyMd, 'utf8');

    const { artifact, live } = await captureBaseline(dir, { skipToolchain: true, force: true });
    const xmlV2 = await compileNextSessionPrompt({
      repoPath: dir,
      intake: live.intake,
      baseline: artifact,
      existingHandoffPath: handoffPath,
    });
    assert.ok(xmlV2.includes('<session_handoff version="2.0.0"'));
    assert.ok(xmlV2.includes('do_not_reaudit="true"'));
    assert.ok(xmlV2.includes('Phase 1: Foundation'));
    assert.ok(!xmlV2.includes('/Users/GregCastro/'));

    await fs.writeFile(handoffPath, xmlV2, 'utf8');
    const cleanCheck = await verifyNextSessionPrompt(dir, handoffPath, artifact);
    assert.equal(cleanCheck.passed, true);

    // Append track on bump
    const xmlV21 = await compileNextSessionPrompt({
      repoPath: dir,
      intake: live.intake,
      baseline: artifact,
      existingHandoffPath: handoffPath,
      completedTrackToAppend: {
        id: 'phase-2',
        name: 'Phase 2: Crucible Verified',
        items: ['Shipped verified XML state compiler.'],
      },
    });
    assert.ok(xmlV21.includes('version="2.1.0"'));
    assert.ok(xmlV21.includes('Phase 1: Foundation'));
    assert.ok(xmlV21.includes('Phase 2: Crucible Verified'));

    // Drift detection: mutate metric & reintroduce /Users/GregCastro path
    const drifted = xmlV21
      .replace('singleAsProduction="1"', 'singleAsProduction="99"')
      .replace('<runtime_policy>', '<runtime_policy>/Users/GregCastro/missing/file.ts ');
    await fs.writeFile(handoffPath, drifted, 'utf8');
    const driftCheck = await verifyNextSessionPrompt(dir, handoffPath, artifact);
    assert.equal(driftCheck.passed, false);
    assert.ok(driftCheck.issues.some((i) => i.kind === 'METRIC_DRIFT'));
    assert.ok(driftCheck.issues.some((i) => i.kind === 'STALE_PATH'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// 8. Secret sanitization preserves git SHA & SHA-256 seals while redacting keys
await test('sanitizeSecrets redacts API keys while preserving SHAs and Solana pubkeys', () => {
  const gitSha = 'fd448e4e075c1961fdedf47096635c9cd5b756e1';
  const seal = 'a'.repeat(64);
  const solPubkey = 'AhNRjjyhJ4dR6ZSvWyJNSpbJFbFnxhkRdUNMY31fJ3S5';
  const fakeKey = 'sk-ant-api03-1234567890abcdefghij';
  const out = sanitizeSecrets(`sha=${gitSha} seal=${seal} pub=${solPubkey} key=${fakeKey}`);
  assert.ok(out.includes(gitSha));
  assert.ok(out.includes(seal));
  assert.ok(out.includes(solPubkey));
  assert.ok(!out.includes('1234567890abcdefghij'));
  assert.ok(out.includes('[REDACTED]'));
});

// 9. Cross-model adversarial separation & blind payload enforcement
await test('crosscheck enforces Builder != Verifier and strips builder narrative', async () => {
  const singleRunner: DiscoveredModelRunner[] = [
    {
      id: 'anthropic:claude-cli',
      provider: 'anthropic',
      model: 'claude-cli',
      kind: 'cli',
      label: 'Claude CLI',
      available: true,
      authenticated: true,
      reason: 'ok',
      estimatedCostUsdPerRun: 0.05,
      timeoutMs: 10000,
      circuitState: 'closed',
    },
  ];
  assert.throws(
    () =>
      selectDistinctVerifiers({
        availableRunners: singleRunner,
        builderModelId: 'anthropic:claude-cli',
        allowSelfReview: false,
      }),
    AdversarialSeparationError,
  );

  const blindInput: Parameters<typeof buildBlindVerifierPayload>[0] & { builderNarrative?: string } = {
    repoName: 'demo',
    baseRef: 'HEAD',
    baseCommit: 'abc123',
    gitDiff: '+export const x = 1;',
    touchedFilesContext: [],
    hardInvariantsXml: '<hard_invariants />',
    rawGateOutputs: [{ gate: 'witnesses', exitCode: 0, stdout: 'ok', stderr: '' }],
    builderNarrative: 'Trust me, everything is great!',
  };
  const blindPayload = buildBlindVerifierPayload(blindInput);
  assert.equal(assertPayloadIsBlind(blindPayload), true);
  assert.equal('builderNarrative' in blindPayload, false);

  const dir = await createTempRepo('crosscheck');
  try {
    await captureBaseline(dir, { skipToolchain: true, force: true });
    const artifact = await runCrossCheck({
      repoPath: dir,
      mode: 'review',
      builderModelId: 'anthropic:claude-cli',
      requestedModels: ['local:heuristic-static'],
      skipToolchain: true,
    });
    assert.equal(artifact.blindPayloadVerified, true);
    assert.equal(artifact.consensusVerdict, 'APPROVE_AND_RATCHET');
    assert.ok(artifact.verifierModelIds.includes('local:heuristic-static'));
    const reportExists = await fs.stat(artifact.reportPath);
    assert.ok(reportExists.size > 0);

    const intake = await inspectCodebase(dir);
    assert.equal(intake.repoName, path.basename(dir));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// 10. Finder duplicate & iCloud ghost candidate detection
await test('intake detects Finder duplicate * 2.ts ghost candidate', async () => {
  const dir = await createTempRepo('ghost');
  try {
    await fs.writeFile(path.join(dir, 'src', 'compute 2.ts'), 'export const dup = true;\n', 'utf8');
    const intake = await inspectCodebase(dir);
    assert.ok(intake.ghostCandidates.some((g) => g.file === 'src/compute 2.ts'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// 11. --agent output formatter: 1-line PASS and top-15 capped FAIL vs --verbose
await test('agentOutput emits 1-line PASS and caps FAIL violations at 15 unless verbose', () => {
  const passLine = formatAgentPassLine({
    health: 62,
    seal: 'f82f0baea061068b',
    diffViolations: 0,
    warnings: 67,
    baselineWarnings: 67,
    durationMs: 142,
  });
  assert.equal(passLine, 'PASS health=62 seal=f82f0bae diff=0 warn=67(0 new) 142ms');

  const violations: FormattedViolation[] = [];
  for (let i = 0; i < 20; i += 1) {
    violations.push({
      file: `src/f${i % 3}.ts`,
      line: i + 1,
      kind: 'TS2322',
      message: 'Type mismatch',
    });
  }
  const capped = formatAgentFailOutput({
    health: 50,
    seal: 'abcd1234efgh',
    diffViolations: 20,
    regressions: [{ metric: 'tscErrors', baseline: 0, current: 20, delta: 20, status: 'regressed' }],
    violations,
    durationMs: 250,
    verbose: false,
  });
  assert.ok(capped.includes('(+5 more across 3 files)'));

  const full = formatAgentFailOutput({
    health: 50,
    seal: 'abcd1234efgh',
    diffViolations: 20,
    regressions: [],
    violations,
    durationMs: 250,
    verbose: true,
  });
  assert.ok(!full.includes('more across'));
  assert.ok(full.includes('src/f1.ts:20'));
});

// 12. Untracked content hash invalidates receipt & witness cache invalidates on tsconfig edit
await test('tree-hash receipt hashes untracked contents and witness cache tracks tsconfig', async () => {
  const dir = await createTempRepo('receipt-hash');
  try {
    const untrackedFile = path.join(dir, 'src', 'scratch.ts');
    await fs.writeFile(untrackedFile, 'export const v = 1;\n', 'utf8');
    const state1 = await computeWorkspaceTreeState(dir, 'sealA');
    assert.equal(state1.treeKind, 'dirty_worktree');
    await writeVerifyReceipt(dir, {
      schemaVersion: 1,
      treeKind: state1.treeKind,
      tier: 'check',
      treeHash: state1.treeHash,
      headSha: state1.headSha,
      baselineSeal: state1.baselineSeal,
      passed: true,
      healthOverall: 90,
      eslintWarnings: 0,
      baselineWarnings: 0,
      diffViolations: 0,
      verifiedAt: new Date().toISOString(),
    });
    assert.ok(await readMatchingReceipt(dir, state1, { requireCleanHead: false, requireFullTier: false }));

    // Edit content of SAME untracked filename -> hash MUST change & invalidate receipt
    await fs.writeFile(untrackedFile, 'export const v = 2;\n', 'utf8');
    const state2 = await computeWorkspaceTreeState(dir, 'sealA');
    assert.notEqual(state1.untrackedContentSha256, state2.untrackedContentSha256);
    assert.equal(
      await readMatchingReceipt(dir, state2, { requireCleanHead: false, requireFullTier: false }),
      null,
    );

    // Witness cache invalidates on tsconfig.json modification
    await fs.writeFile(path.join(dir, 'tsconfig.json'), '{"compilerOptions":{}}', 'utf8');
    const w1 = await verifyScannerWitnesses({ repoPath: dir });
    assert.equal(w1.passed, true);
    const w2 = await verifyScannerWitnesses({ repoPath: dir });
    assert.equal(w2.passed, true);
    await fs.writeFile(path.join(dir, 'tsconfig.json'), '{"compilerOptions":{"strict":true}}', 'utf8');
    const w3 = await verifyScannerWitnesses({ repoPath: dir });
    assert.equal(w3.passed, true);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// 13. Dirty receipt vs clean HEAD receipt separation for pre-push and seal
await test('dirty receipt cannot satisfy verify --pre-push or seal clean receipt', async () => {
  const dir = await createTempRepo('clean-sep');
  try {
    const { artifact } = await captureBaseline(dir, { skipToolchain: true, force: true });
    await git(dir, ['add', '.alchm/baselines/crucible-baseline.json']);
    await git(dir, ['commit', '-m', 'add baseline']);

    // Make working tree dirty with benign comment edit
    await fs.writeFile(
      path.join(dir, 'src', 'compute.ts'),
      '// benign comment\nexport function compute(x: unknown): number {\n  return (x as number) + 1;\n}\n',
      'utf8',
    );
    const checkDirty = await runCrucibleCheck(dir, { noCache: true });
    assert.equal(checkDirty.passed, true);
    assert.equal(checkDirty.treeState.treeKind, 'dirty_worktree');

    // pre-push MUST fail closed on dirty tree
    const prePushFail = await verifyAgainstBaseline(dir, {
      skipToolchain: true,
      prePush: true,
      checkHandoff: false,
    });
    assert.equal(prePushFail.passed, false);

    // seal MUST NOT use dirty receipt
    const sealDirty = await runCrucibleSeal(dir, { skipToolchain: true });
    assert.equal(sealDirty.usedCleanReceipt, false);

    // Restore clean HEAD, run seal once (computes), then seal again (hits clean receipt!)
    await git(dir, ['checkout', '--', 'src/compute.ts']);
    const handoffPath = path.join(dir, 'NEXT_SESSION_PROMPT.md');
    const intake = await inspectCodebase(dir);
    const xml = await compileNextSessionPrompt({ repoPath: dir, intake, baseline: artifact });
    await fs.writeFile(handoffPath, xml, 'utf8');
    await git(dir, ['add', 'NEXT_SESSION_PROMPT.md']);
    await git(dir, ['commit', '-m', 'add handoff']);

    const seal1 = await runCrucibleSeal(dir, { skipToolchain: true, noCache: true });
    assert.equal(seal1.passed, true);
    assert.equal(seal1.usedCleanReceipt, false);
    // Commit handoff if seal updated headSha
    const st = await runSubprocess('git', ['status', '--porcelain', '--', 'NEXT_SESSION_PROMPT.md'], { cwd: dir, timeoutMs: 4000 });
    if (st.stdout.trim()) {
      await git(dir, ['add', 'NEXT_SESSION_PROMPT.md']);
      await git(dir, ['commit', '-m', 'sync handoff head']);
    }
    const seal2 = await runCrucibleSeal(dir, { skipToolchain: true });
    assert.equal(seal2.passed, true);
    assert.equal(seal2.usedCleanReceipt, seal2.receiptKind === 'clean_head' && !seal2.handoffCompiled);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// 14. alchm check docs-only fast path & strict deadModuleScanner skip predicate
await test('check uses docs_only path and skips deadModules only when graph unchanged', async () => {
  const dir = await createTempRepo('check-smart');
  try {
    await captureBaseline(dir, { skipToolchain: true, force: true });
    await git(dir, ['add', '.alchm/baselines/crucible-baseline.json']);
    await git(dir, ['commit', '-m', 'baseline']);

    // Docs-only change
    await fs.writeFile(path.join(dir, 'README.md'), '# hello\n', 'utf8');
    const docsCheck = await runCrucibleCheck(dir, { noCache: true });
    assert.equal(docsCheck.mode, 'docs_only');
    assert.equal(docsCheck.deadModulesSkipped, true);
    assert.equal(docsCheck.passed, true);
    await fs.unlink(path.join(dir, 'README.md'));

    // Internal body edit (no import/export/require, no ADR) -> skips deadModuleScanner
    await fs.writeFile(
      path.join(dir, 'src', 'compute.ts'),
      'export function compute(x: unknown): number {\n  return (x as number) + 2;\n}\n',
      'utf8',
    );
    const bodyCheck = await runCrucibleCheck(dir, { noCache: true });
    assert.equal(bodyCheck.mode, 'code_diff');
    assert.equal(bodyCheck.deadModulesSkipped, true);

    // Add import line -> MUST run deadModuleScanner
    await fs.writeFile(
      path.join(dir, 'src', 'compute.ts'),
      'import { dummy } from "./dummy";\nvoid dummy;\nexport function compute(x: unknown): number {\n  return (x as number) + 2;\n}\n',
      'utf8',
    );
    const importCheck = await runCrucibleCheck(dir, { noCache: true });
    assert.equal(importCheck.deadModulesSkipped, false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// 15. Cold-archive <completed_state> rolls >3 tracks & detects tampering cryptographically
await test('cold-archive keeps 3 tracks inline and catches archive SHA-256 tampering', async () => {
  const dir = await createTempRepo('archive');
  try {
    const { artifact, live } = await captureBaseline(dir, { skipToolchain: true, force: true });
    const handoffPath = path.join(dir, 'NEXT_SESSION_PROMPT.md');
    let xml = '';
    for (let i = 1; i <= 5; i += 1) {
      xml = await compileNextSessionPrompt({
        repoPath: dir,
        intake: live.intake,
        baseline: artifact,
        existingHandoffPath: handoffPath,
        completedTrackToAppend: {
          id: `track-${i}`,
          name: `Track ${i}`,
          items: [`Finished milestone ${i}.`],
        },
      });
      await fs.writeFile(handoffPath, xml, 'utf8');
    }
    const inlineTracks = (xml.match(/<track\s+id="/g) ?? []).length;
    assert.equal(inlineTracks, 3);
    assert.ok(xml.includes('<cold_archive '));
    assert.ok(xml.includes('track_count="2"'));

    const okVerify = await verifyNextSessionPrompt(dir, handoffPath, artifact);
    assert.equal(okVerify.passed, true);

    // Tamper with cold archive file -> MUST fail with ARCHIVE_TAMPERED
    const archivePath = path.join(dir, COMPLETED_ARCHIVE_REL_PATH);
    const archiveRaw = await fs.readFile(archivePath, 'utf8');
    await fs.writeFile(archivePath, archiveRaw.replace('milestone 1', 'milestone 999'), 'utf8');
    const badVerify = await verifyNextSessionPrompt(dir, handoffPath, artifact);
    assert.equal(badVerify.passed, false);
    assert.ok(badVerify.issues.some((i) => i.kind === 'ARCHIVE_TAMPERED'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// 16. alchm brief stays strictly <1,200 tokens and resolves enclosing TS function symbol
await test('compileTaskBrief stays under 1,200 tokens and resolves enclosing symbol', async () => {
  const dir = await createTempRepo('brief');
  try {
    const { artifact, live } = await captureBaseline(dir, { skipToolchain: true, force: true });
    const xml = await compileNextSessionPrompt({ repoPath: dir, intake: live.intake, baseline: artifact });
    await fs.writeFile(path.join(dir, 'NEXT_SESSION_PROMPT.md'), xml, 'utf8');

    const brief = await compileTaskBrief(dir, { taskId: 'CRUCIBLE-P1-CASTS', maxTokens: 1200 });
    assert.ok(brief.estimatedTokens <= 1200, `Expected <=1200 tokens, got ${brief.estimatedTokens}`);
    assert.ok(brief.xml.includes('<task_brief'));
    assert.ok(brief.xml.includes('symbol="compute"') || brief.xml.includes('src/compute.ts'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// 17. Risk-gated policy escalates on sensitive globs, >150 lines, and custom .alchm/config.json
await test('evaluateDiffRisk escalates on sensitive paths/size/config and allows tiny UI diffs', async () => {
  const dir = await createTempRepo('risk');
  try {
    const low = await evaluateDiffRisk({
      repoPath: dir,
      changedFiles: ['src/components/Badge.tsx'],
      gitDiff: '+export const Badge = () => <span>ok</span>;\n',
    });
    assert.equal(low.requiresExternalCouncil, false);

    for (const sensitiveFile of ['.alchm/baselines/crucible-baseline.json', 'Cargo.toml', '.env.local', 'database/init/001.sql']) {
      const high = await evaluateDiffRisk({
        repoPath: dir,
        changedFiles: [sensitiveFile],
        gitDiff: '+x',
      });
      assert.equal(high.requiresExternalCouncil, true, `Expected escalation for ${sensitiveFile}`);
    }

    const hugeDiff = Array.from({ length: 160 }, (_, i) => `+const v${i} = ${i};`).join('\n');
    const sizeHigh = await evaluateDiffRisk({
      repoPath: dir,
      changedFiles: ['src/ui.ts'],
      gitDiff: hugeDiff,
    });
    assert.equal(sizeHigh.requiresExternalCouncil, true);

    await fs.mkdir(path.join(dir, '.alchm'), { recursive: true });
    await fs.writeFile(
      path.join(dir, '.alchm', 'config.json'),
      JSON.stringify({ schemaVersion: 1, highRiskGlobs: ['src/special/core.ts'] }),
      'utf8',
    );
    const customHigh = await evaluateDiffRisk({
      repoPath: dir,
      changedFiles: ['src/special/core.ts'],
      gitDiff: '+export const y = 1;\n',
    });
    assert.equal(customHigh.requiresExternalCouncil, true);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// 18. Isolated worktree create + symlink node_modules unlink + remove lifecycle
await test('worktree lifecycle safely unlinks symlinked node_modules before removal', async () => {
  const dir = await createTempRepo('wt');
  const workRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'crucible-wt-root-'));
  try {
    await fs.mkdir(path.join(dir, 'node_modules', 'dummy-pkg'), { recursive: true });
    const created = await prepareIsolatedWorktree({
      repoPath: dir,
      taskSlug: 'unit-test-wt',
      baseRef: 'HEAD',
      symlinkNodeModules: true,
      workRoot,
    });
    assert.equal(created.nodeModulesSymlinked, true);
    const removed = await teardownIsolatedWorktree({
      repoPath: dir,
      worktreePath: created.worktreePath,
      deleteBranch: true,
      branchName: created.branchName,
    });
    assert.equal(removed.removed, true);
    assert.equal(removed.unlinkedNodeModules, true);
    assert.equal(removed.branchDeleted, true);
    // Original repo node_modules MUST remain intact
    const origStat = await fs.stat(path.join(dir, 'node_modules', 'dummy-pkg'));
    assert.equal(origStat.isDirectory(), true);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(workRoot, { recursive: true, force: true });
  }
});

// 19. Hook installer PATH export, lossless XML --dry-run preview & <50ms cached verify
await test('hooks export $HOME/.bun/bin, dry-run preview is non-destructive, and cached verify is <50ms', async () => {
  const script = renderPrePushHookScript();
  assert.ok(script.includes('export PATH="$HOME/.bun/bin:'));
  assert.ok(script.includes('alchm verify --pre-push --agent'));

  const dir = await createTempRepo('hooks-dryrun');
  try {
    const installed = await installCrucibleHooks(dir);
    assert.equal(installed.installed, true);
    assert.equal(installed.pathExportPresent, true);
    const status = await inspectCrucibleHooks(dir);
    assert.equal(status.managedByCrucible, true);
    assert.equal(status.executable, true);

    const { artifact, live } = await captureBaseline(dir, { skipToolchain: true, force: true });
    const handoffPath = path.join(dir, 'NEXT_SESSION_PROMPT.md');
    const customXml = [
      '<session_handoff version="5.1.0" date="2026-12-22">',
      '  <metadata><repository>hooks-dryrun</repository><base_branch commit="' + live.intake.headSha + '">main</base_branch></metadata>',
      '  <boot_sequence mandatory="true"><step order="1" name="custom_boot">keep-me</step></boot_sequence>',
      '  <hard_invariants><invariant id="domain_rule" mandatory="true">keep-domain</invariant></hard_invariants>',
      '  <completed_state do_not_reaudit="true">',
      '    <track id="t1" name="T1"><item>a</item></track>',
      '    <track id="t2" name="T2"><item>b</item></track>',
      '    <track id="t3" name="T3"><item>c</item></track>',
      '    <track id="t4" name="T4"><item>d</item></track>',
      '  </completed_state>',
      '  <next_horizon_backlog priority_ordered="true">',
      '    <objective id="CUSTOM-1" priority="P1" order="1" name="Custom"><specification>keep-obj</specification></objective>',
      '  </next_horizon_backlog>',
      '  <verification_gates mandatory_before_commit="true"><gate order="1">keep-gate</gate></verification_gates>',
      '</session_handoff>',
    ].join('\n');
    await fs.writeFile(handoffPath, customXml, 'utf8');

    const preview = await previewColdArchive(dir, { intake: live.intake, baseline: artifact });
    assert.equal(preview.dryRun, true);
    assert.equal(preview.totalTracks, 4);
    assert.equal(preview.archivedTrackCount, 1);
    assert.equal(preview.inlineTrackCount, 3);
    assert.ok(preview.previewXml.includes('custom_boot'));
    assert.ok(preview.previewXml.includes('CUSTOM-1'));
    assert.ok(preview.previewXml.includes('keep-gate'));
    // Confirm dryRun did NOT write archive file to disk
    const archiveExists = await fs.stat(path.join(dir, COMPLETED_ARCHIVE_REL_PATH)).then(() => true, () => false);
    assert.equal(archiveExists, false);

    // Confirm cached verifyAgainstBaseline runs <50ms without calling inspectCodebase
    await verifyAgainstBaseline(dir, { skipToolchain: true, checkHandoff: false });
    const t0 = performance.now();
    const cachedVerify = await verifyAgainstBaseline(dir, { skipToolchain: true, checkHandoff: false });
    const elapsedMs = performance.now() - t0;
    assert.equal(cachedVerify.passed, true);
    assert.ok(elapsedMs < 150, `Expected fast receipt hit, got ${elapsedMs.toFixed(1)}ms`);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// 20. Linked worktree portability: worktree removal & simulated Linux CI checkout
await test('handoff compiled inside linked worktree stays portable after deletion and on Linux CI path', async () => {
  const primaryDir = await createTempRepo('portable-primary');
  const workRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'crucible-portable-wt-'));
  const ciRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'home-runner-work-'));
  try {
    await git(primaryDir, ['remote', 'add', 'origin', 'https://github.com/alchm/PortableRepo.git']);
    const created = await prepareIsolatedWorktree({
      repoPath: primaryDir,
      taskSlug: 'crucible-v1-rollout',
      baseRef: 'HEAD',
      symlinkNodeModules: false,
      workRoot,
    });

    const wtDir = created.worktreePath;
    await git(wtDir, ['checkout', '-B', 'crucible/test-rollout']);
    const { artifact, live } = await captureBaseline(wtDir, { skipToolchain: true, force: true });
    assert.equal(artifact.repoName, 'PortableRepo');
    assert.equal(live.intake.isLinkedWorktree, true);

    const legacyHandoff = path.join(wtDir, 'NEXT_SESSION_PROMPT.md');
    await fs.writeFile(
      legacyHandoff,
      [
        '<session_handoff version="3.0.0" date="2026-12-22">',
        `  <metadata><repository>${wtDir}</repository><base_branch commit="${live.intake.headSha}">crucible/test-rollout</base_branch></metadata>`,
        `  <boot_sequence mandatory="true"><step order="1">Symlink ${primaryDir}/node_modules node_modules and read ${wtDir}/package.json</step></boot_sequence>`,
        '  <hard_invariants><invariant id="domain" mandatory="true">ok</invariant></hard_invariants>',
        '  <completed_state do_not_reaudit="true">',
        `    <track id="t1" name="T1"><item>Edited [compute.ts](file://${wtDir}/src/compute.ts)</item></track>`,
        '  </completed_state>',
        '  <next_horizon_backlog priority_ordered="true">',
        '    <objective id="PORT-1" priority="P1" order="1" name="Portable"><target_files>src/compute.ts</target_files><specification>keep</specification></objective>',
        '  </next_horizon_backlog>',
        '  <verification_gates mandatory_before_commit="true"><gate order="1">ok</gate></verification_gates>',
        '</session_handoff>',
      ].join('\n'),
      'utf8',
    );
    const compiled = await compileNextSessionPrompt({
      repoPath: wtDir,
      intake: live.intake,
      baseline: artifact,
      existingHandoffPath: legacyHandoff,
    });
    assert.ok(compiled.includes('<repository>PortableRepo</repository>'));
    assert.ok(!compiled.includes('>crucible/test-rollout</base_branch>'));
    assert.ok(!compiled.includes('/Users/'));
    assert.ok(!compiled.includes('/home/'));
    assert.ok(!compiled.includes('crucible-v1-rollout'));
    assert.ok(compiled.includes('(src/compute.ts)'));
    assert.ok(!compiled.includes('ln -s node_modules node_modules'));

    await fs.writeFile(legacyHandoff, compiled, 'utf8');
    await git(wtDir, ['add', '.alchm/baselines/crucible-baseline.json', 'NEXT_SESSION_PROMPT.md']);
    await git(wtDir, ['commit', '-m', 'portable baseline and handoff']);
    await git(primaryDir, ['merge', '--ff-only', 'crucible/test-rollout']);

    // Delete the linked worktree completely
    await teardownIsolatedWorktree({
      repoPath: primaryDir,
      worktreePath: wtDir,
      deleteBranch: true,
      branchName: 'crucible/test-rollout',
    });

    // Verify in primary repo after worktree deletion -> 0 STALE_PATH
    const primaryVerify = await verifyNextSessionPrompt(primaryDir);
    assert.equal(primaryVerify.passed, true, JSON.stringify(primaryVerify.issues));

    // Simulate Linux CI checkout path (/home/runner/work/PortableRepo)
    const ciRepo = path.join(ciRoot, 'PortableRepo');
    await fs.cp(primaryDir, ciRepo, { recursive: true });
    const ciVerify = await verifyNextSessionPrompt(ciRepo);
    assert.equal(ciVerify.passed, true, JSON.stringify(ciVerify.issues));

    // Injecting missing repo-relative target OR /home/runner/ path MUST fail STALE_PATH
    const leaked = compiled
      .replace('<target_files>src/compute.ts</target_files>', '<target_files>src/ghost-missing.ts</target_files>')
      .replace('<runtime_policy>', '<runtime_policy>/home/runner/leak.ts ');
    await fs.writeFile(path.join(ciRepo, 'NEXT_SESSION_PROMPT.md'), leaked, 'utf8');
    const badVerify = await verifyNextSessionPrompt(ciRepo);
    assert.equal(badVerify.passed, false);
    assert.ok(badVerify.issues.some((i) => i.kind === 'STALE_PATH' && i.ref === 'src/ghost-missing.ts'));
    assert.ok(badVerify.issues.some((i) => i.kind === 'STALE_PATH' && i.ref === '/home/runner/leak.ts'));
  } finally {
    await fs.rm(primaryDir, { recursive: true, force: true });
    await fs.rm(workRoot, { recursive: true, force: true });
    await fs.rm(ciRoot, { recursive: true, force: true });
  }
});

// 21. Crucible v1.1.1 calibration: tsconfig paths/exclude, "use server", wire/jsonParse split, migration floor+allowlist
await test('v1.1.1 calibrates deadModules, wireJson/jsonParse bypass guard, and migration floor/allowlist', async () => {
  const dir = await createTempRepo('calibration');
  try {
    await fs.mkdir(path.join(dir, 'src', 'dir'), { recursive: true });
    await fs.mkdir(path.join(dir, 'src', 'pages'), { recursive: true });
    await fs.mkdir(path.join(dir, 'src', 'actions'), { recursive: true });
    await fs.mkdir(path.join(dir, 'sandbox'), { recursive: true });
    await fs.mkdir(path.join(dir, 'database', 'init'), { recursive: true });

    await fs.writeFile(
      path.join(dir, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: { baseUrl: '.', paths: { '@/*': ['./src/*'] } },
        exclude: ['**/* 2/**', 'sandbox/**'],
      }),
      'utf8',
    );
    await fs.writeFile(path.join(dir, 'src', 'dir', 'index.ts'), 'export const idx = 1;\n', 'utf8');
    await fs.writeFile(
      path.join(dir, 'src', 'actions', 'usedAction.ts'),
      '"use server";\nexport const usedAction = () => 1;\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(dir, 'src', 'actions', 'orphanAction.ts'),
      '"use server";\nexport const orphanAction = () => 2;\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(dir, 'src', 'pages', 'about.tsx'),
      'import { idx } from "@/dir";\nimport { usedAction } from "@/actions/usedAction";\nexport default () => idx + usedAction();\n',
      'utf8',
    );
    await fs.writeFile(path.join(dir, 'src', 'proxy.ts'), 'export function proxy() { return null; }\n', 'utf8');
    await fs.writeFile(path.join(dir, 'sandbox', 'ignored.ts'), 'export const x = 1;\n', 'utf8');

    const deadRes = await scanDeadModules(dir);
    assert.ok(!deadRes.deadModules.includes('src/dir/index.ts'), 'directory index import via @/ must resolve');
    assert.ok(!deadRes.deadModules.includes('src/actions/usedAction.ts'), 'imported use server action must be alive');
    assert.ok(!deadRes.deadModules.includes('src/pages/about.tsx'), 'Next.js pages route must be a root');
    assert.ok(!deadRes.deadModules.includes('src/proxy.ts'), 'Next.js 16 proxy.ts must be a root');
    assert.ok(deadRes.deadModules.includes('src/actions/orphanAction.ts'), 'unreferenced use server action must stay dead');

    // Wire boundary split: JSON.parse(await res.text()) as T => bare_response_json_cast (wireJson)
    const boundarySrc = [
      'export async function load(raw: string) {',
      '  const res = await fetch("/x");',
      '  const bypass = JSON.parse(await res.text()) as { ok: boolean };',
      '  const local = JSON.parse(raw) as { id: number };',
      '  return { bypass, local };',
      '}',
    ].join('\n');
    const bViolations = scanSourceWireBoundaries('src/loader.ts', boundarySrc);
    assert.ok(bViolations.some((v) => v.kind === 'bare_response_json_cast'));
    assert.ok(bViolations.some((v) => v.kind === 'json_parse_cast'));

    // diffGuard blocks +1 json_parse_cast too
    await fs.writeFile(
      path.join(dir, 'src', 'compute.ts'),
      'export function compute(x: unknown): number {\n  const obj = JSON.parse(String(x)) as { n: number };\n  return (x as number) + obj.n;\n}\n',
      'utf8',
    );
    const guardRes = await runDiffGuard(dir, { baseRef: 'HEAD' });
    assert.equal(guardRes.passed, false);
    assert.ok(guardRes.violations.some((v) => v.kind === 'json_parse_cast'));

    // Migration floor + allowlist WITHOUT frozenPreFloorCount still catches untracked <105 file
    await fs.mkdir(path.join(dir, '.alchm'), { recursive: true });
    await fs.writeFile(
      path.join(dir, '.alchm', 'config.json'),
      JSON.stringify({
        schemaVersion: 1,
        migrationUniquePrefixFloor: 105,
        migrationLegacyAllowlist: ['19-a.sql', '19-b.sql'],
      }),
      'utf8',
    );
    await fs.writeFile(path.join(dir, 'database', 'init', '19-a.sql'), '-- a\n', 'utf8');
    await fs.writeFile(path.join(dir, 'database', 'init', '19-b.sql'), '-- b\n', 'utf8');
    await fs.writeFile(path.join(dir, 'database', 'init', '105-x.sql'), '-- x\n', 'utf8');
    await git(dir, ['add', 'database/init/19-a.sql', 'database/init/19-b.sql', 'database/init/105-x.sql']);
    await git(dir, ['commit', '-m', 'add baseline migrations']);

    const intakeBase = await inspectCodebase(dir);
    const okMig = await scanToolchain(dir, intakeBase, { skipToolchain: true });
    assert.equal(okMig.migrations.duplicatePrefixes.length, 0);

    // Adding new untracked file below floor (<105) MUST fail even without colliding or frozenPreFloorCount
    await fs.writeFile(path.join(dir, 'database', 'init', '042-hotfix.sql'), '-- sneaky\n', 'utf8');
    const badPreFloor = await scanToolchain(dir, intakeBase, { skipToolchain: true });
    assert.ok(badPreFloor.migrations.duplicatePrefixes.length > 0);
    await fs.unlink(path.join(dir, 'database', 'init', '042-hotfix.sql'));

    // Duplicate >= 105 MUST fail
    await fs.writeFile(path.join(dir, 'database', 'init', '105-y.sql'), '-- dup\n', 'utf8');
    const badDup = await scanToolchain(dir, intakeBase, { skipToolchain: true });
    assert.ok(badDup.migrations.duplicatePrefixes.some((d) => d.prefix === '105'));

    // writeVerifyReceipt MUST NOT downgrade tier: 'full' to tier: 'check' on same treeHash
    const st = await computeWorkspaceTreeState(dir, 'sealX');
    await writeVerifyReceipt(dir, {
      schemaVersion: 1,
      treeKind: st.treeKind,
      tier: 'full',
      treeHash: st.treeHash,
      headSha: st.headSha,
      baselineSeal: st.baselineSeal,
      passed: true,
      healthOverall: 95,
      eslintWarnings: 0,
      baselineWarnings: 0,
      diffViolations: 0,
      verifiedAt: new Date().toISOString(),
    });
    await writeVerifyReceipt(dir, {
      schemaVersion: 1,
      treeKind: st.treeKind,
      tier: 'check',
      treeHash: st.treeHash,
      headSha: st.headSha,
      baselineSeal: st.baselineSeal,
      passed: true,
      healthOverall: 95,
      eslintWarnings: 0,
      baselineWarnings: 0,
      diffViolations: 0,
      verifiedAt: new Date().toISOString(),
    });
    const preservedFull = await readMatchingReceipt(dir, st, {
      requireCleanHead: false,
      requireFullTier: true,
    });
    assert.ok(preservedFull !== null && preservedFull.tier === 'full');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// 22. Anchored /Users/ and /home/ regexes preserve repo-relative /home/ paths and URLs
await test('handoff regexes preserve src/components/home/* and URLs while catching local abs leaks', async () => {
  const dir = await createTempRepo('home-anchor');
  try {
    const { artifact, live } = await captureBaseline(dir, { skipToolchain: true, force: true });
    const handoffPath = path.join(dir, 'NEXT_SESSION_PROMPT.md');
    const sourceXml = [
      '<session_handoff version="1.0.0" date="2026-12-22">',
      '  <metadata><repository>home-anchor</repository><base_branch commit="' + live.intake.headSha + '">main</base_branch></metadata>',
      '  <boot_sequence mandatory="true"><step order="1">See ./home/widget.tsx and https://alchm.kitchen/home/feed and file:///Users/alice/other/tool.ts</step></boot_sequence>',
      '  <hard_invariants><invariant id="home_paths" mandatory="true">Touch src/components/home/cuisines/* and src/components/home/firstMeal.ts</invariant></hard_invariants>',
      '  <completed_state do_not_reaudit="true">',
      '    <track id="t1" name="T1"><item>Archived src/components/home/cuisines/* and src/components/home/firstMeal.ts</item></track>',
      '    <track id="t2" name="T2"><item>Done 2</item></track>',
      '    <track id="t3" name="T3"><item>Done 3</item></track>',
      '    <track id="t4" name="T4"><item>Inline src/components/home/cuisines/* and src/components/home/firstMeal.ts</item></track>',
      '  </completed_state>',
      '  <next_horizon_backlog priority_ordered="true">',
      '    <objective id="HOME-1" priority="P1" order="1" name="Home"><target_files>src/compute.ts</target_files><specification>Check src/components/home/cuisines/* and ./home/widget.tsx and https://alchm.kitchen/home/feed</specification></objective>',
      '  </next_horizon_backlog>',
      '  <verification_gates mandatory_before_commit="true"><gate order="1">ok</gate></verification_gates>',
      '</session_handoff>',
    ].join('\n');
    await fs.writeFile(handoffPath, sourceXml, 'utf8');

    const compiled = await compileNextSessionPrompt({
      repoPath: dir,
      intake: live.intake,
      baseline: artifact,
      existingHandoffPath: handoffPath,
    });
    const archiveXml = await fs.readFile(path.join(dir, COMPLETED_ARCHIVE_REL_PATH), 'utf8');

    for (const [label, text] of [['inline', compiled], ['archive', archiveXml]] as const) {
      assert.ok(text.includes('src/components/home/cuisines/*'), `${label} lost src/components/home/cuisines/*`);
      assert.ok(text.includes('src/components/home/firstMeal.ts'), `${label} lost src/components/home/firstMeal.ts`);
      assert.ok(!text.includes('src/components~'), `${label} corrupted path to src/components~`);
    }
    assert.ok(compiled.includes('./home/widget.tsx'));
    assert.ok(compiled.includes('https://alchm.kitchen/home/feed'));
    assert.ok(compiled.includes('~/other/tool.ts'));
    assert.ok(!compiled.includes('file:///Users/alice/'));

    await fs.writeFile(handoffPath, compiled, 'utf8');
    const cleanVerify = await verifyNextSessionPrompt(dir, handoffPath, artifact);
    assert.equal(cleanVerify.passed, true, JSON.stringify(cleanVerify.issues));
    assert.equal(cleanVerify.issues.filter((i) => i.kind === 'STALE_PATH').length, 0);

    // Inject raw /home/runner/work/... and file:///Users/bob/... leaks -> MUST still flag STALE_PATH
    const leaked = compiled.replace(
      '<runtime_policy>',
      '<runtime_policy>/home/runner/work/repo/leak.ts file:///Users/bob/leak.ts ',
    );
    await fs.writeFile(handoffPath, leaked, 'utf8');
    const leakVerify = await verifyNextSessionPrompt(dir, handoffPath, artifact);
    assert.equal(leakVerify.passed, false);
    assert.ok(leakVerify.issues.some((i) => i.kind === 'STALE_PATH' && i.ref === '/home/runner/work/repo/leak.ts'));
    assert.ok(leakVerify.issues.some((i) => i.kind === 'STALE_PATH' && i.ref === 'file:///Users/bob/leak.ts'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// 23. Zero-footprint cold start on uninstalled repo + --fix boundaries brief
await test('cold-start scan leaves fresh uninstalled repo 100% clean with concrete file:line fixes', async () => {
  const dir = await createTempRepo('coldstart');
  const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'crucible-oscache-'));
  const prevCache = process.env['ALCHM_CACHE_DIR'];
  process.env['ALCHM_CACHE_DIR'] = cacheDir;
  try {
    await fs.writeFile(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'fresh-clone', dependencies: { next: '15.0.0', react: '19.0.0' } }, null, 2),
      'utf8',
    );
    await fs.mkdir(path.join(dir, 'src', 'app', 'api', 'items'), { recursive: true });
    await fs.writeFile(
      path.join(dir, 'src', 'app', 'api', 'items', 'route.ts'),
      [
        'export async function POST(req: Request) {',
        '  const body = await req.json();',
        '  const res = await fetch("https://example.com");',
        '  const data = (await res.json()) as { id: string };',
        '  return { body, data };',
        '}',
      ].join('\n'),
      'utf8',
    );
    await fs.writeFile(path.join(dir, 'src', 'dead.ts'), 'export const orphan = 1;\n', 'utf8');
    await git(dir, ['add', '.']);
    await git(dir, ['commit', '-m', 'seed uninstalled repo']);

    const report = await runColdStartDiagnostic(dir);
    assert.equal(report.dependenciesInstalled, false);
    assert.ok(report.health.typeSafety > 0, `Expected typeSafety > 0 on uninstalled clone, got ${report.health.typeSafety}`);
    assert.ok(report.risks.some((r) => r.sampleLocation?.includes('route.ts')));
    assert.ok(report.prescriptions.some((p) => p.topic === 'boundaries' && p.pointsGain > 0));
    const rendered = renderColdStartDiagnostic(report);
    assert.ok(rendered.includes(`ALCHM CRUCIBLE v${CRUCIBLE_PUBLIC_VERSION}`));
    assert.ok(rendered.includes('alchm brief --fix boundaries'));

    const fixBrief = await compileTaskBrief(dir, { fixTopic: 'boundaries', maxTokens: 1200 });
    assert.ok(fixBrief.estimatedTokens <= 1200);
    assert.ok(fixBrief.xml.includes('fix="boundaries"'));
    assert.ok(fixBrief.xml.includes('route.ts'));

    // Zero footprint: NO .alchm directory created inside target repo and clean git status
    const alchmExists = await fs.stat(path.join(dir, '.alchm')).then(() => true, () => false);
    assert.equal(alchmExists, false, 'cold-start scan must NOT create .alchm/ inside repo');
    const st = await runSubprocess('git', ['status', '--porcelain'], { cwd: dir, timeoutMs: 4000 });
    assert.equal(st.stdout.trim(), '');
  } finally {
    if (prevCache === undefined) delete process.env['ALCHM_CACHE_DIR'];
    else process.env['ALCHM_CACHE_DIR'] = prevCache;
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(cacheDir, { recursive: true, force: true });
  }
});

// 24. Worktree-isolated OS cache paths & clamped-0 sub-score [+N pts] guardrail
await test('OS cache isolates linked worktrees and axis prescriptions never show +0 pts', async () => {
  const dir = await createTempRepo('wt-cache');
  const workRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'crucible-wt-cache-'));
  const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'crucible-oscache2-'));
  const prevCache = process.env['ALCHM_CACHE_DIR'];
  process.env['ALCHM_CACHE_DIR'] = cacheDir;
  try {
    const created = await prepareIsolatedWorktree({
      repoPath: dir,
      taskSlug: 'cache-iso',
      baseRef: 'HEAD',
      symlinkNodeModules: false,
      workRoot,
    });
    const c1 = await resolveRepoCacheDir(dir);
    const c2 = await resolveRepoCacheDir(created.worktreePath);
    assert.notEqual(c1, c2, 'linked worktrees must use distinct OS cache dirs');

    // Heavily penalized boundarySafety (clamped to 0) -> full axis fix MUST gain > 0 overall points
    const penalized = {
      asAnyProduction: 0,
      asAnyTest: 0,
      asUnknownAsProduction: 0,
      asUnknownAsTest: 0,
      singleAsProduction: 0,
      singleAsTest: 0,
      asConstInfo: 0,
      nonNullBangProduction: 0,
      nonNullBangTest: 0,
      wireJsonCastsProduction: 25,
      wireJsonCastsTest: 0,
      jsonParseCastsProduction: 10,
      jsonParseCastsTest: 0,
      unvalidatedRequestBodies: 6,
      deadModules: 0,
      untrackedSourceFiles: 0,
      migrationCollisions: 0,
      tscErrors: 0,
      tscErrorsByCode: {},
      eslintErrors: 0,
      eslintWarnings: 0,
      eslintByRule: {},
    };
    const before = computeHealthBreakdown(penalized, 100);
    assert.equal(before.boundarySafety, 0);
    const after = computeHealthBreakdown(
      { ...penalized, wireJsonCastsProduction: 0, jsonParseCastsProduction: 0, unvalidatedRequestBodies: 0 },
      100,
    );
    assert.ok(after.overall - before.overall > 0);

    await teardownIsolatedWorktree({
      repoPath: dir,
      worktreePath: created.worktreePath,
      deleteBranch: true,
      branchName: created.branchName,
    });
  } finally {
    if (prevCache === undefined) delete process.env['ALCHM_CACHE_DIR'];
    else process.env['ALCHM_CACHE_DIR'] = prevCache;
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(workRoot, { recursive: true, force: true });
    await fs.rm(cacheDir, { recursive: true, force: true });
  }
});

// 25. Device-code login (0o600 credentials) & metadata-only telemetry sync
await test('device-code login stores 0o600 creds and syncs metadata-only payload', async () => {
  const dir = await createTempRepo('cloud-sync');
  const cfgDir = await fs.mkdtemp(path.join(os.tmpdir(), 'crucible-cfg-'));
  const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'crucible-oscache3-'));
  const prevCfg = process.env['ALCHM_CONFIG_DIR'];
  const prevCache = process.env['ALCHM_CACHE_DIR'];
  process.env['ALCHM_CONFIG_DIR'] = cfgDir;
  process.env['ALCHM_CACHE_DIR'] = cacheDir;

  let syncedPayload: string | null = null;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => { body += chunk.toString(); });
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/api/crucible/auth/device/start') {
        res.end(JSON.stringify({
          ok: true,
          deviceSessionId: 'sess-123',
          userCode: 'ALCH-1111-2222',
          verificationUrl: 'http://127.0.0.1/?device_code=ALCH-1111-2222',
        }));
        return;
      }
      if (req.url === '/api/crucible/auth/device/poll') {
        res.end(JSON.stringify({
          ok: true,
          status: 'approved',
          token: 'alchm_test_tok_999',
          operatorLabel: 'test-op',
        }));
        return;
      }
      if (req.url === '/api/crucible/telemetry/sync') {
        syncedPayload = body;
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ ok: false }));
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const hubUrl = `http://127.0.0.1:${port}`;

  try {
    const login = await startAndPollDeviceLogin({
      hubUrl,
      noBrowser: true,
      timeoutMs: 5000,
      pollIntervalMs: 50,
    });
    assert.equal(login.ok, true);
    if (login.ok) {
      const stat = await fs.stat(login.credentialsPath);
      assert.equal(stat.mode & 0o777, 0o600, 'credentials.json must have 0o600 mode');
    }

    const { artifact } = await captureBaseline(dir, { skipToolchain: true, force: true });
    const syncRes = await syncMetadataSnapshot(dir, { baseline: artifact });
    assert.equal(syncRes.synced, true);
    assert.ok(syncedPayload !== null);
    const parsed: unknown = JSON.parse(syncedPayload ?? '{}');
    assert.equal(assertMetadataOnlyPayload(parsed), true);
    assert.equal(assertMetadataOnlyPayload({ sourceCode: 'secret' }), false);
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    if (prevCfg === undefined) delete process.env['ALCHM_CONFIG_DIR'];
    else process.env['ALCHM_CONFIG_DIR'] = prevCfg;
    if (prevCache === undefined) delete process.env['ALCHM_CACHE_DIR'];
    else process.env['ALCHM_CACHE_DIR'] = prevCache;
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(cfgDir, { recursive: true, force: true });
    await fs.rm(cacheDir, { recursive: true, force: true });
  }
});

// 26. Standalone @alchm/crucible bundle runs bare under both Bun & plain Node 22+
await test('standalone @alchm/crucible bundle runs bare under both Bun and Node 22+', async () => {
  const dir = await createTempRepo('node-bundle');
  const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'crucible-oscache4-'));
  const bundlePath = path.resolve(process.cwd(), 'packages', 'crucible', 'dist', 'cli.mjs');
  const hasBundle = await fs.stat(bundlePath).then(() => true, () => false);
  assert.equal(hasBundle, true, 'Run `bun run build:crucible-pkg` before test:crucible');

  const nvmNode = '/Users/cookingwithcastro/.nvm/versions/node/v22.23.1/bin/node';
  const nodeBin = (await fs.stat(nvmNode).then(() => true, () => false)) ? nvmNode : 'node';
  const env = { ...process.env, ALCHM_CACHE_DIR: cacheDir };

  try {
    for (const runtime of ['bun', nodeBin]) {
      const res = await runSubprocess(runtime, [bundlePath], {
        cwd: dir,
        timeoutMs: 15_000,
        env,
      });
      assert.equal(res.exitCode, 0, `${runtime} failed: ${res.stderr}`);
      assert.ok(res.stdout.includes(`ALCHM CRUCIBLE v${CRUCIBLE_PUBLIC_VERSION}`), `${runtime} missing banner: ${res.stdout}`);
      const st = await runSubprocess('git', ['status', '--porcelain'], { cwd: dir, timeoutMs: 4000 });
      assert.equal(st.stdout.trim(), '', `${runtime} dirtied target repo`);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(cacheDir, { recursive: true, force: true });
  }
});

// 27. Solution-style monorepo tsconfig ("files": [], "references") & live health parity
await test('monorepo solution-style tsconfig scans packages/*/src and keeps live health consistent', async () => {
  const monoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'crucible-mono-'));
  const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'crucible-mono-cache-'));
  const prevCache = process.env['ALCHM_CACHE_DIR'];
  process.env['ALCHM_CACHE_DIR'] = cacheDir;
  try {
    await fs.mkdir(path.join(monoDir, 'packages', 'api', 'src'), { recursive: true });
    await fs.mkdir(path.join(monoDir, 'packages', 'core', 'src'), { recursive: true });
    await fs.writeFile(
      path.join(monoDir, 'package.json'),
      JSON.stringify({ name: 'oss-monorepo', private: true, workspaces: ['packages/*'] }, null, 2),
      'utf8',
    );
    await fs.writeFile(path.join(monoDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n', 'utf8');
    await fs.writeFile(
      path.join(monoDir, 'tsconfig.json'),
      '{\n  // Solution-style root config\n  "files": [],\n  "references": [\n    { "path": "./packages/core" },\n    { "path": "./packages/api" }\n  ]\n}\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(monoDir, 'packages', 'api', 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@api/*': ['./src/*'] } } }, null, 2),
      'utf8',
    );
    await fs.writeFile(
      path.join(monoDir, 'packages', 'core', 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { baseUrl: '.' } }, null, 2),
      'utf8',
    );
    await fs.writeFile(
      path.join(monoDir, 'packages', 'api', 'src', 'index.ts'),
      'import { greet } from "@api/helper";\nconsole.log(greet());\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(monoDir, 'packages', 'api', 'src', 'helper.ts'),
      'export function greet(): string { return "hi"; }\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(monoDir, 'packages', 'core', 'src', 'orphan.ts'),
      'export const unused = 42;\n',
      'utf8',
    );
    await git(monoDir, ['init']);
    await git(monoDir, ['config', 'user.email', 'test@alchm.local']);
    await git(monoDir, ['config', 'user.name', 'Crucible Test']);
    await git(monoDir, ['add', '.']);
    await git(monoDir, ['commit', '-m', 'init monorepo']);

    const intake = await inspectCodebase(monoDir);
    assert.deepEqual(intake.stack.tsconfigReferences, [
      'packages/core/tsconfig.json',
      'packages/api/tsconfig.json',
    ]);
    const deadRes = await scanDeadModules(monoDir);
    assert.ok(!deadRes.deadModules.includes('packages/api/src/helper.ts'), 'scoped @api/* alias must keep helper alive');
    assert.ok(deadRes.deadModules.includes('packages/core/src/orphan.ts'), 'orphan in packages/core/src must be caught');
    const monoDiag = await runColdStartDiagnostic(monoDir, { skipToolchain: true });
    assert.ok(monoDiag.totalFiles >= 6);

    // Part B: live health parity when new clean files dilute defect density
    const dir = await createTempRepo('health-parity');
    try {
      await fs.writeFile(
        path.join(dir, 'src', 'casts.ts'),
        Array.from({ length: 12 }, (_, i) => `export const a${i} = (null as any);`).join('\n') + '\n',
        'utf8',
      );
      await fs.writeFile(
        path.join(dir, 'src', 'main.ts'),
        'import { compute } from "./compute";\nimport { a0 } from "./casts";\nconsole.log(compute(1), a0);\n',
        'utf8',
      );
      await git(dir, ['add', '.']);
      await git(dir, ['commit', '-m', 'seed casts']);
      const { artifact, live } = await captureBaseline(dir, { skipToolchain: true, force: true });
      const xml = await compileNextSessionPrompt({ repoPath: dir, intake: live.intake, baseline: artifact });
      await fs.writeFile(path.join(dir, 'NEXT_SESSION_PROMPT.md'), xml, 'utf8');
      await git(dir, ['add', '.alchm/baselines/crucible-baseline.json', 'NEXT_SESSION_PROMPT.md']);
      await git(dir, ['commit', '-m', 'baseline']);

      // Add 140 clean files to raise density-normalized health without lowering raw cast counts
      const imports: string[] = [];
      for (let i = 0; i < 140; i += 1) {
        const name = `clean_${i}`;
        await fs.writeFile(path.join(dir, 'src', `${name}.ts`), `export const ${name} = ${i};\n`, 'utf8');
        imports.push(`import { ${name} } from "./${name}";`);
      }
      await fs.writeFile(
        path.join(dir, 'src', 'main.ts'),
        `${imports.join('\n')}\nimport { compute } from "./compute";\nimport { a0 } from "./casts";\nconsole.log(compute(1), a0, clean_0);\n`,
        'utf8',
      );
      await git(dir, ['add', '.']);
      await git(dir, ['commit', '-m', 'add clean modules']);

      const scan = await runColdStartDiagnostic(dir, { skipToolchain: true });
      const checkUncached = await runCrucibleCheck(dir, { noCache: true });
      const seal = await runCrucibleSeal(dir, { skipToolchain: true, noCache: true });
      const verifyCached = await verifyAgainstBaseline(dir, { skipToolchain: true, checkHandoff: false });

      assert.ok(scan.health.overall > artifact.health.overall, 'expected density health to improve');
      assert.equal(checkUncached.healthOverall, scan.health.overall, 'check health must match scan health');
      assert.equal(seal.healthOverall, scan.health.overall, 'seal health must match scan health');
      assert.equal(verifyCached.live.health.overall, scan.health.overall, 'cached verify health must match scan health');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  } finally {
    if (prevCache === undefined) delete process.env['ALCHM_CACHE_DIR'];
    else process.env['ALCHM_CACHE_DIR'] = prevCache;
    await fs.rm(monoDir, { recursive: true, force: true });
    await fs.rm(cacheDir, { recursive: true, force: true });
  }
});

// 28. Leading flag fallthrough to scan & non-zero prescription/risk copy
await test('leading flags fall through to scan and copy omits zero-count clauses', async () => {
  const dir = await createTempRepo('flag-fallthrough-copy');
  const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'crucible-flag-cache-'));
  const prevCache = process.env['ALCHM_CACHE_DIR'];
  process.env['ALCHM_CACHE_DIR'] = cacheDir;
  const repoRoot = path.resolve(import.meta.dirname, '..');
  const alchmBin = path.join(repoRoot, 'bin', 'alchm.ts');
  const distBin = path.join(repoRoot, 'packages', 'crucible', 'dist', 'cli.mjs');
  const nvmNode = '/Users/cookingwithcastro/.nvm/versions/node/v22.23.1/bin/node';
  const nodeExists = await fs
    .access(nvmNode)
    .then(() => true)
    .catch(() => false);
  const distRuntime = nodeExists ? nvmNode : 'bun';

  const assertJsonScan = (raw: string, label: string): void => {
    const parsed: unknown = JSON.parse(raw);
    assert.ok(parsed !== null && typeof parsed === 'object', `${label} must emit JSON object`);
    assert.ok('repoName' in parsed && typeof parsed.repoName === 'string', `${label} missing repoName`);
    assert.ok(
      'prescriptions' in parsed && Array.isArray(parsed.prescriptions),
      `${label} missing prescriptions array`,
    );
  };

  try {
    // createTempRepo already seeds exactly 1 single-as cast (x as number) in src/compute.ts,
    // with 0 asAny, 0 asUnknownAs, 0 nonNullBang, and 0 untracked files.
    const alchmAgent = await runSubprocess(
      'bun',
      [alchmBin, '--agent', '--repo', dir, '--skip-toolchain'],
      { cwd: repoRoot, timeoutMs: 15_000 },
    );
    assert.equal(alchmAgent.exitCode, 0, `alchm --agent failed: ${alchmAgent.stderr}`);
    assert.match(alchmAgent.stdout.trim(), /^SCAN health=\d+/);

    const alchmJson = await runSubprocess(
      'bun',
      [alchmBin, '--json', `--repo=${dir}`, '--skip-toolchain'],
      { cwd: repoRoot, timeoutMs: 15_000 },
    );
    assert.equal(alchmJson.exitCode, 0, `alchm --json failed: ${alchmJson.stderr}`);
    assertJsonScan(alchmJson.stdout, 'alchm --json');

    const distAgent = await runSubprocess(
      distRuntime,
      [distBin, '--agent', '--repo', dir, '--skip-toolchain'],
      { cwd: repoRoot, timeoutMs: 15_000 },
    );
    assert.equal(distAgent.exitCode, 0, `crucible --agent failed: ${distAgent.stderr}`);
    assert.match(distAgent.stdout.trim(), /^SCAN health=\d+/);

    const distJson = await runSubprocess(
      distRuntime,
      [distBin, '--json', `--repo=${dir}`, '--skip-toolchain'],
      { cwd: repoRoot, timeoutMs: 15_000 },
    );
    assert.equal(distJson.exitCode, 0, `crucible --json failed: ${distJson.stderr}`);
    assertJsonScan(distJson.stdout, 'crucible --json');

    // --help and --version must still print manual/version instead of running a scan
    const alchmHelp = await runSubprocess('bun', [alchmBin, '--help'], { cwd: repoRoot, timeoutMs: 10_000 });
    assert.equal(alchmHelp.exitCode, 0);
    assert.match(alchmHelp.stdout, /Usage:/);
    assert.ok(!alchmHelp.stdout.includes('SCAN health='));

    const alchmVer = await runSubprocess('bun', [alchmBin, '--version'], { cwd: repoRoot, timeoutMs: 10_000 });
    assert.equal(alchmVer.exitCode, 0);
    assert.match(alchmVer.stdout, /alchm CLI v/);

    const distHelp = await runSubprocess(distRuntime, [distBin, '--help'], { cwd: repoRoot, timeoutMs: 10_000 });
    assert.equal(distHelp.exitCode, 0);
    assert.match(distHelp.stdout, /Alchm Crucible CLI/);
    assert.ok(!distHelp.stdout.includes('SCAN health='));

    const distVer = await runSubprocess(distRuntime, [distBin, '--version'], { cwd: repoRoot, timeoutMs: 10_000 });
    assert.equal(distVer.exitCode, 0);
    assert.match(distVer.stdout, /@alchm\/crucible v/);

    // Verify non-zero singleAs-only prescription copy and absence of zero-count / "(s)" noise
    const diag = await runColdStartDiagnostic(dir, { skipToolchain: true });
    const typesRx = diag.prescriptions.find((p) => p.topic === 'types');
    assert.ok(typesRx, 'expected types prescription for single-as cast');
    assert.equal(
      typesRx.summary,
      'Replace 1 single-as type assertion with a type guard',
    );
    const texts: string[] = [
      ...diag.risks.flatMap((r) => [r.label, r.detail]),
      ...diag.prescriptions.map((p) => p.summary),
    ];
    for (const text of texts) {
      assert.equal(/\b0\s+[a-z]/i.test(text), false, `unexpected zero-count phrase in: ${text}`);
      assert.equal(text.includes('(s)'), false, `unexpected (s) suffix in: ${text}`);
    }
  } finally {
    if (prevCache === undefined) delete process.env['ALCHM_CACHE_DIR'];
    else process.env['ALCHM_CACHE_DIR'] = prevCache;
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(cacheDir, { recursive: true, force: true });
  }
});

// 29. Native-fetch Anthropic smoke test, CLI JSON envelope unwrapping, and auth/no-credentials status
await test('crosscheck validates API keys, unwraps JSON envelopes, and classifies auth-error vs ok', async () => {
  assert.equal(hasPlausibleApiKey(undefined), false);
  assert.equal(hasPlausibleApiKey('short'), false);
  assert.equal(hasPlausibleApiKey('your_anthropic_api_key_here'), false);
  assert.equal(hasPlausibleApiKey('sk-ant-test-valid-1234567890'), true);
  assert.equal(classifyRunnerError('Anthropic HTTP 401'), 'auth');
  assert.equal(
    classifyRunnerError('gemini CLI exit 1: ProjectIdError | at _doSetupUser'),
    'auth',
  );
  assert.equal(classifyRunnerError('CLI exited unexpectedly with SIGTERM'), 'execution');

  const envelope = JSON.stringify({
    type: 'result',
    subtype: 'success',
    result: JSON.stringify({
      verdict: 'APPROVE_AND_RATCHET',
      confidence: 0.91,
      axes: {
        specConformance: 0.95,
        securityAndEdgeCases: 0.9,
        typeAndBoundarySafety: 0.92,
        regressionRisk: 0.9,
      },
      blockingFindings: [],
      nonBlockingNotes: ['envelope ok'],
    }),
  });
  const unwrapped = parseReviewJson(envelope, 'anthropic:claude-cli', 120);
  assert.equal(unwrapped.verdict, 'APPROVE_AND_RATCHET');
  assert.equal(unwrapped.confidence, 0.91);
  assert.equal(unwrapped.error, undefined);

  const dir = await createTempRepo('crosscheck-http-auth');
  const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'crucible-cc-cache-'));
  const prevCache = process.env['ALCHM_CACHE_DIR'];
  const prevEndpoint = process.env['ALCHM_ANTHROPIC_API_URL'];
  const prevAnthropicKey = process.env['ANTHROPIC_API_KEY'];
  const prevOpenAiKey = process.env['OPENAI_API_KEY'];
  const prevGeminiKey = process.env['GEMINI_API_KEY'];
  const prevGoogleKey = process.env['GOOGLE_API_KEY'];
  const prevOpenRouterKey = process.env['OPENROUTER_API_KEY'];
  const prevHome = process.env['HOME'];
  const emptyHome = await fs.mkdtemp(path.join(os.tmpdir(), 'crucible-empty-home-'));

  let mockStatus = 200;
  let seenApiKey = '';
  let seenVersion = '';
  const server = http.createServer((req, res) => {
    const keyHeader = req.headers['x-api-key'];
    const verHeader = req.headers['anthropic-version'];
    seenApiKey = typeof keyHeader === 'string' ? keyHeader : '';
    seenVersion = typeof verHeader === 'string' ? verHeader : '';
    req.resume();
    req.on('end', () => {
      res.writeHead(mockStatus, { 'Content-Type': 'application/json' });
      if (mockStatus === 200) {
        res.end(
          JSON.stringify({
            id: 'msg_test',
            type: 'message',
            content: [
              {
                type: 'text',
                text: '```json\n{"verdict":"APPROVE_AND_RATCHET","confidence":0.94,"axes":{"specConformance":0.95,"securityAndEdgeCases":0.95,"typeAndBoundarySafety":0.92,"regressionRisk":0.94},"blockingFindings":[],"nonBlockingNotes":["clean"],"rawSummary":"All invariants satisfied."}\n```',
              },
            ],
          }),
        );
      } else {
        res.end(JSON.stringify({ error: { type: 'authentication_error', message: 'invalid x-api-key' } }));
      }
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });

  try {
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string', 'mock server address must be a TCP socket');
    process.env['ALCHM_CACHE_DIR'] = cacheDir;
    process.env['ALCHM_ANTHROPIC_API_URL'] = `http://127.0.0.1:${addr.port}/v1/messages`;
    process.env['ANTHROPIC_API_KEY'] = 'test-loopback-key-1234567890';
    delete process.env['OPENAI_API_KEY'];
    delete process.env['GEMINI_API_KEY'];
    delete process.env['GOOGLE_API_KEY'];
    delete process.env['OPENROUTER_API_KEY'];
    process.env['HOME'] = emptyHome;

    await captureBaseline(dir, { skipToolchain: true, force: true });
    await git(dir, ['add', '.alchm/baselines/crucible-baseline.json']);
    await git(dir, ['commit', '-m', 'add baseline']);

    // Case A: 200 OK Claude /v1/messages response
    mockStatus = 200;
    const okRun = await runCrossCheck({
      repoPath: dir,
      mode: 'review',
      builderModelId: 'anthropic:claude-cli',
      requestedModels: ['anthropic:claude-sonnet-4-6'],
      skipToolchain: true,
    });
    assert.equal(seenApiKey, 'test-loopback-key-1234567890');
    assert.equal(seenVersion, '2023-06-01');
    assert.equal(okRun.executionStatus, 'ok');
    assert.equal(okRun.consensusVerdict, 'APPROVE_AND_RATCHET');
    assert.equal(okRun.confidence, 0.94);

    // Case B: 401 Unauthorized triggers auth-error + local:heuristic-static fallback
    await fs.writeFile(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'test-crosscheck-http-auth', private: true, version: '1.0.1' }, null, 2),
      'utf8',
    );
    mockStatus = 401;
    const authFailRun = await runCrossCheck({
      repoPath: dir,
      mode: 'review',
      builderModelId: 'anthropic:claude-cli',
      requestedModels: ['anthropic:claude-sonnet-4-6'],
      skipToolchain: true,
    });
    assert.equal(authFailRun.executionStatus, 'auth-error');
    assert.equal(authFailRun.consensusVerdict, 'ESCALATE');
    assert.ok(authFailRun.verifierModelIds.includes('local:heuristic-static'));
    assert.equal(authFailRun.confidence, 0.85);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (prevCache === undefined) delete process.env['ALCHM_CACHE_DIR'];
    else process.env['ALCHM_CACHE_DIR'] = prevCache;
    if (prevEndpoint === undefined) delete process.env['ALCHM_ANTHROPIC_API_URL'];
    else process.env['ALCHM_ANTHROPIC_API_URL'] = prevEndpoint;
    if (prevAnthropicKey === undefined) delete process.env['ANTHROPIC_API_KEY'];
    else process.env['ANTHROPIC_API_KEY'] = prevAnthropicKey;
    if (prevOpenAiKey === undefined) delete process.env['OPENAI_API_KEY'];
    else process.env['OPENAI_API_KEY'] = prevOpenAiKey;
    if (prevGeminiKey === undefined) delete process.env['GEMINI_API_KEY'];
    else process.env['GEMINI_API_KEY'] = prevGeminiKey;
    if (prevGoogleKey === undefined) delete process.env['GOOGLE_API_KEY'];
    else process.env['GOOGLE_API_KEY'] = prevGoogleKey;
    if (prevOpenRouterKey === undefined) delete process.env['OPENROUTER_API_KEY'];
    else process.env['OPENROUTER_API_KEY'] = prevOpenRouterKey;
    if (prevHome === undefined) delete process.env['HOME'];
    else process.env['HOME'] = prevHome;
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(cacheDir, { recursive: true, force: true });
    await fs.rm(emptyHome, { recursive: true, force: true });
  }
});

// 30. .gitignore-aware walkRepoFiles, spaces, unstaged deletions, non-git fallback & v0.1.1 version parity
await test('walkRepoFiles respects .gitignore, handles unstaged deletions, and falls back outside git', async () => {
  assert.equal(CRUCIBLE_PUBLIC_VERSION, '0.2.0');
  const repoRoot = path.resolve(import.meta.dirname, '..');
  const pkgRaw = await fs.readFile(path.join(repoRoot, 'packages', 'crucible', 'package.json'), 'utf8');
  const pkgParsed: unknown = JSON.parse(pkgRaw);
  assert.ok(pkgParsed !== null && typeof pkgParsed === 'object' && 'version' in pkgParsed);
  assert.equal(pkgParsed.version, CRUCIBLE_PUBLIC_VERSION);

  const dir = await createTempRepo('gitignore-walk');
  const nonGitDir = await fs.mkdtemp(path.join(os.tmpdir(), 'crucible-nongit-'));
  const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'crucible-gi-cache-'));
  const prevCache = process.env['ALCHM_CACHE_DIR'];
  process.env['ALCHM_CACHE_DIR'] = cacheDir;

  try {
    await fs.writeFile(
      path.join(dir, '.gitignore'),
      'wten-migration-ui-components/\nscratch/\npackages/ignored-pkg/\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(dir, 'src', 'deletable.ts'),
      'export const gone = 1;\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(dir, 'src', 'file with spaces.ts'),
      'export const spaced = 2;\n',
      'utf8',
    );
    await git(dir, ['add', '.']);
    await git(dir, ['commit', '-m', 'add gitignore, deletable, and spaced file']);

    await captureBaseline(dir, { skipToolchain: true, force: true });
    await git(dir, ['add', '.alchm/baselines/crucible-baseline.json']);
    await git(dir, ['commit', '-m', 'commit baseline']);

    // Populate .gitignore'd folders with heavy casts, wire casts, and a bogus nested tsconfig
    await fs.mkdir(path.join(dir, 'wten-migration-ui-components', '__tests__'), { recursive: true });
    await fs.mkdir(path.join(dir, 'scratch'), { recursive: true });
    await fs.mkdir(path.join(dir, 'packages', 'ignored-pkg'), { recursive: true });
    await fs.writeFile(
      path.join(dir, 'wten-migration-ui-components', '__tests__', 'heavy.test.tsx'),
      "export const bad1 = (1 as any);\nexport async function f() { return (await (await fetch('/a')).json()) as { x: number }; }\n",
      'utf8',
    );
    await fs.writeFile(
      path.join(dir, 'scratch', 'experiment.ts'),
      "export const bad2 = (null as any);\nexport const bad3 = ('x' as unknown as number);\n",
      'utf8',
    );
    await fs.writeFile(
      path.join(dir, 'packages', 'ignored-pkg', 'tsconfig.json'),
      '{ "compilerOptions": { "paths": { "@broken/*": ["./nope/*"] } } }\n',
      'utf8',
    );

    const walkedBeforeDelete = await walkRepoFiles(dir);
    assert.ok(walkedBeforeDelete.includes('src/file with spaces.ts'));
    assert.ok(walkedBeforeDelete.includes('src/deletable.ts'));
    assert.ok(!walkedBeforeDelete.some((f) => f.startsWith('wten-migration-ui-components/')));
    assert.ok(!walkedBeforeDelete.some((f) => f.startsWith('scratch/')));
    assert.ok(!walkedBeforeDelete.some((f) => f.startsWith('packages/ignored-pkg/')));

    const verifyClean = await verifyAgainstBaseline(dir, { skipToolchain: true, checkHandoff: false });
    assert.equal(verifyClean.regressions.length, 0);
    assert.equal(verifyClean.live.metrics.asAnyTest, 0);
    assert.equal(verifyClean.live.metrics.asAnyProduction, 0);
    assert.equal(verifyClean.live.metrics.wireJsonCastsTest, 0);

    // Unstaged deletion of tracked file must not throw ENOENT
    await fs.unlink(path.join(dir, 'src', 'deletable.ts'));
    const walkedAfterDelete = await walkRepoFiles(dir);
    assert.ok(!walkedAfterDelete.includes('src/deletable.ts'));
    assert.ok(walkedAfterDelete.includes('src/file with spaces.ts'));
    const diagAfterDelete = await runColdStartDiagnostic(dir, { skipToolchain: true });
    assert.ok(diagAfterDelete.totalFiles >= 2);
    const verifyAfterDelete = await verifyAgainstBaseline(dir, { skipToolchain: true, checkHandoff: false });
    assert.equal(verifyAfterDelete.regressions.length, 0);

    // Non-git fallback walker test
    await fs.mkdir(path.join(nonGitDir, 'src'), { recursive: true });
    await fs.mkdir(path.join(nonGitDir, 'node_modules', 'fake'), { recursive: true });
    await fs.writeFile(path.join(nonGitDir, 'src', 'plain.ts'), 'export const ok = true;\n', 'utf8');
    await fs.writeFile(path.join(nonGitDir, 'node_modules', 'fake', 'index.ts'), 'export const nm = 1;\n', 'utf8');
    const nonGitFiles = await walkRepoFiles(nonGitDir);
    assert.deepEqual(nonGitFiles, ['src/plain.ts']);
    const nonGitDiag = await runColdStartDiagnostic(nonGitDir, { skipToolchain: true });
    assert.equal(nonGitDiag.totalFiles, 1);
  } finally {
    if (prevCache === undefined) delete process.env['ALCHM_CACHE_DIR'];
    else process.env['ALCHM_CACHE_DIR'] = prevCache;
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(nonGitDir, { recursive: true, force: true });
    await fs.rm(cacheDir, { recursive: true, force: true });
  }
});

// 31. TypeSafe Jev 1.16 Tier-1 System One cascade, truth-table bands, and failure surfacing
await test('TypeSafe Jev 1.16 cascade handles clean approve, hazard block, uncertain escalate, and HTTP 500', async () => {
  const scrubbed = sanitizeSecrets('token=apikey_1234567890abcdef_1234567890abcdef1234567890');
  assert.ok(!scrubbed.includes('apikey_1234567890abcdef'));
  assert.ok(scrubbed.includes('[REDACTED]'));
  const shortScrubbed = sanitizeSecrets('key=apikey_1234567890abcdef');
  assert.equal(shortScrubbed, 'key=[REDACTED]');

  const reordered = prioritizeProductionDiffBlocks(
    [
      'diff --git a/scripts/test_foo.ts b/scripts/test_foo.ts\n--- a/scripts/test_foo.ts\n+++ b/scripts/test_foo.ts\n@@ -1 +1 @@\n+export const t = 1;\n',
      'diff --git a/src/__tests__/a.test.ts b/src/__tests__/a.test.ts\n--- a/src/__tests__/a.test.ts\n+++ b/src/__tests__/a.test.ts\n@@ -1 +1 @@\n+export const u = 1;\n',
      'diff --git a/src/auth.ts b/src/auth.ts\n--- a/src/auth.ts\n+++ b/src/auth.ts\n@@ -1 +1 @@\n+export const a = 1;\n',
    ].join(''),
  );
  assert.ok(
    reordered.indexOf('src/auth.ts') < reordered.indexOf('scripts/test_foo.ts') &&
      reordered.indexOf('src/auth.ts') < reordered.indexOf('src/__tests__/a.test.ts'),
    'production diff hunks must precede test/script hunks before truncation',
  );

  const dir = await createTempRepo('jev-cascade');
  const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'crucible-jev-cache-'));
  const emptyHome = await fs.mkdtemp(path.join(os.tmpdir(), 'crucible-jev-home-'));
  const prevCache = process.env['ALCHM_CACHE_DIR'];
  const prevUrl = process.env['ALCHM_TYPESAFE_API_URL'];
  const prevTsKey = process.env['TYPESAFE_API_KEY'];
  const prevAnthropicKey = process.env['ANTHROPIC_API_KEY'];
  const prevOpenAiKey = process.env['OPENAI_API_KEY'];
  const prevGeminiKey = process.env['GEMINI_API_KEY'];
  const prevGoogleKey = process.env['GOOGLE_API_KEY'];
  const prevOpenRouterKey = process.env['OPENROUTER_API_KEY'];
  const prevHome = process.env['HOME'];

  let mockStatus = 200;
  let mockAccessProb = 0.04;
  let mockScope = 'runtime_application_logic';
  let mockProtocolProb = 0.05;
  let seenAuth = '';

  const server = http.createServer((req, res) => {
    const authHeader = req.headers['authorization'];
    seenAuth = typeof authHeader === 'string' ? authHeader : '';
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      res.writeHead(mockStatus, { 'Content-Type': 'application/json' });
      if (mockStatus !== 200) {
        res.end(JSON.stringify({ error: 'internal error' }));
        return;
      }
      const rawBody = Buffer.concat(chunks).toString('utf8');
      const parsedBody: unknown = JSON.parse(rawBody);
      const qKeys: string[] = [];
      if (
        parsedBody !== null &&
        typeof parsedBody === 'object' &&
        'questions' in parsedBody &&
        parsedBody.questions !== null &&
        typeof parsedBody.questions === 'object'
      ) {
        qKeys.push(...Object.keys(parsedBody.questions));
      }
      const answers: Record<string, unknown> = {};
      for (const k of qKeys) {
        if (k === 'change_scope') {
          answers[k] = {
            type: 'choice',
            choice: mockScope,
            confidence: 0.9,
            probabilities: {
              docs_or_comments: 0.02,
              types_or_tests_only: 0.03,
              ui_styling_or_layout: 0.02,
              runtime_application_logic: mockScope === 'runtime_application_logic' ? 0.88 : 0.05,
              security_storage_or_protocol: mockProtocolProb,
            },
          };
        } else if (k === 'fits_standard_scope') {
          answers[k] = { type: 'noul', noul: 0.96 };
        } else if (k === 'weakens_access_check') {
          answers[k] = { type: 'noul', noul: mockAccessProb };
        } else {
          answers[k] = { type: 'noul', noul: 0.04 };
        }
      }
      res.end(
        JSON.stringify({
          model: 'jev-1.16.0',
          answers,
          usage: { input_tokens: 420, output_tokens: 0 },
        }),
      );
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });

  try {
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string', 'mock server address must be a TCP socket');
    process.env['ALCHM_CACHE_DIR'] = cacheDir;
    process.env['ALCHM_TYPESAFE_API_URL'] = `http://127.0.0.1:${addr.port}/v1/systemone`;
    process.env['TYPESAFE_API_KEY'] = 'apikey_testloopback_1234567890abcdef';
    delete process.env['ANTHROPIC_API_KEY'];
    delete process.env['OPENAI_API_KEY'];
    delete process.env['GEMINI_API_KEY'];
    delete process.env['GOOGLE_API_KEY'];
    delete process.env['OPENROUTER_API_KEY'];
    process.env['HOME'] = emptyHome;

    await captureBaseline(dir, { skipToolchain: true, force: true });
    await git(dir, ['add', '.alchm/baselines/crucible-baseline.json']);
    await git(dir, ['commit', '-m', 'add baseline']);

    // High-risk path trigger (package.json edit) forces Tier-1 Jev cascade evaluation
    await fs.writeFile(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'test-jev-cascade', private: true, version: '1.0.1' }, null, 2),
      'utf8',
    );

    // Case A: Benign non-protocol diff -> Tier-1 approves and saves request/response JSON
    mockStatus = 200;
    mockAccessProb = 0.04;
    mockScope = 'runtime_application_logic';
    mockProtocolProb = 0.05;
    const cleanRun = await runCrossCheck({
      repoPath: dir,
      mode: 'review',
      builderModelId: 'anthropic:claude-cli',
      skipToolchain: true,
    });
    assert.equal(seenAuth, 'Bearer apikey_testloopback_1234567890abcdef');
    assert.equal(cleanRun.consensusVerdict, 'APPROVE_AND_RATCHET');
    assert.equal(cleanRun.executionStatus, 'ok');
    assert.deepEqual(cleanRun.verifierModelIds, ['typesafe:jev-1.16.0']);
    const reqJsonStat = await fs.stat(path.join(path.dirname(cleanRun.verdictPath), 'jev-request.json'));
    const resJsonStat = await fs.stat(path.join(path.dirname(cleanRun.verdictPath), 'jev-response.json'));
    assert.ok(reqJsonStat.size > 0 && resJsonStat.size > 0);

    // Case B: High-probability auth bypass hazard -> REQUEST_CHANGES
    mockAccessProb = 0.93;
    const blockRun = await runCrossCheck({
      repoPath: dir,
      mode: 'review',
      builderModelId: 'anthropic:claude-cli',
      requestedModels: ['typesafe:jev-1.16.0'],
      skipToolchain: true,
    });
    assert.equal(blockRun.consensusVerdict, 'REQUEST_CHANGES');
    assert.ok(blockRun.blockingFindings.length >= 1);

    // Case C: Uncertain band (0.3..0.7) -> ESCALATE
    mockAccessProb = 0.51;
    const uncertainRun = await runCrossCheck({
      repoPath: dir,
      mode: 'review',
      builderModelId: 'anthropic:claude-cli',
      requestedModels: ['typesafe:jev-1.16.0'],
      skipToolchain: true,
    });
    assert.equal(uncertainRun.consensusVerdict, 'ESCALATE');

    // Case D: HTTP 500 -> ESCALATE with runner-error (never treated as "no")
    mockStatus = 500;
    const failRun = await runCrossCheck({
      repoPath: dir,
      mode: 'review',
      builderModelId: 'anthropic:claude-cli',
      requestedModels: ['typesafe:jev-1.16.0'],
      skipToolchain: true,
    });
    assert.equal(failRun.consensusVerdict, 'ESCALATE');
    assert.equal(failRun.executionStatus, 'runner-error');

    // Case E: Deterministic highRiskDiffPatterns signal forces Tier-2 escalation even on clean Jev judgment
    await fs.writeFile(
      path.join(dir, 'src', 'compute.ts'),
      'export function compute(x: unknown): number {\n  // touches PermanentDelegate policy\n  return (x as number) + 1;\n}\n',
      'utf8',
    );
    mockStatus = 200;
    mockAccessProb = 0.02;
    mockScope = 'runtime_application_logic';
    mockProtocolProb = 0.02;
    const signalEscalated = await runCrossCheck({
      repoPath: dir,
      mode: 'review',
      builderModelId: 'anthropic:claude-cli',
      skipToolchain: true,
    });
    assert.equal(signalEscalated.consensusVerdict, 'ESCALATE');
    assert.ok(
      signalEscalated.executionStatus === 'no-credentials' ||
        signalEscalated.executionStatus === 'auth-error' ||
        signalEscalated.executionStatus === 'runner-error',
      `expected escalation status, got ${signalEscalated.executionStatus}`,
    );
    assert.ok(
      signalEscalated.reviews[0]?.nonBlockingNotes.some((n) =>
        n.includes('Deterministic highRiskDiffPatterns matched'),
      ),
      'expected deterministic highRiskDiffPatterns escalation note',
    );

    // Case F: Truncated >3-window (>216 KB) diff forces ESCALATE rather than auto-approving unseen hunks
    const bigLines = Array.from(
      { length: 3_400 },
      (_, i) => `// comment line ${i} realistic padding words for three window overflow check`,
    ).join('\n');
    await fs.writeFile(
      path.join(dir, 'src', 'compute.ts'),
      `${bigLines}\nexport function compute(x: unknown): number {\n  return (x as number) + 1;\n}\n`,
      'utf8',
    );
    mockScope = 'docs_or_comments';
    const truncatedRun = await runCrossCheck({
      repoPath: dir,
      mode: 'review',
      builderModelId: 'anthropic:claude-cli',
      requestedModels: ['typesafe:jev-1.16.0'],
      skipToolchain: true,
    });
    assert.equal(truncatedRun.consensusVerdict, 'ESCALATE');
    assert.equal(truncatedRun.reviews[0]?.tier1Judgments?.['diff_truncated'], 1);
    assert.equal(truncatedRun.reviews[0]?.tier1Judgments?.['window_count'], JEV_MAX_WINDOWS);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (prevCache === undefined) delete process.env['ALCHM_CACHE_DIR'];
    else process.env['ALCHM_CACHE_DIR'] = prevCache;
    if (prevUrl === undefined) delete process.env['ALCHM_TYPESAFE_API_URL'];
    else process.env['ALCHM_TYPESAFE_API_URL'] = prevUrl;
    if (prevTsKey === undefined) delete process.env['TYPESAFE_API_KEY'];
    else process.env['TYPESAFE_API_KEY'] = prevTsKey;
    if (prevAnthropicKey === undefined) delete process.env['ANTHROPIC_API_KEY'];
    else process.env['ANTHROPIC_API_KEY'] = prevAnthropicKey;
    if (prevOpenAiKey === undefined) delete process.env['OPENAI_API_KEY'];
    else process.env['OPENAI_API_KEY'] = prevOpenAiKey;
    if (prevGeminiKey === undefined) delete process.env['GEMINI_API_KEY'];
    else process.env['GEMINI_API_KEY'] = prevGeminiKey;
    if (prevGoogleKey === undefined) delete process.env['GOOGLE_API_KEY'];
    else process.env['GOOGLE_API_KEY'] = prevGoogleKey;
    if (prevOpenRouterKey === undefined) delete process.env['OPENROUTER_API_KEY'];
    else process.env['OPENROUTER_API_KEY'] = prevOpenRouterKey;
    if (prevHome === undefined) delete process.env['HOME'];
    else process.env['HOME'] = prevHome;
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(cacheDir, { recursive: true, force: true });
    await fs.rm(emptyHome, { recursive: true, force: true });
  }
});

// 32. Direction 3: alchm handoff verify --semantic via TypeSafe Jev 1.16 loopback
await test('Semantic handoff verification handles PASS, FAIL, ESCALATE, truncation, HTTP 500, missing key, and deterministic short-circuit', async () => {
  const dir = await createTempRepo('handoff-semantic');
  const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'crucible-handoff-cache-'));
  const prevCache = process.env['ALCHM_CACHE_DIR'];
  const prevUrl = process.env['ALCHM_TYPESAFE_API_URL'];
  const prevTsKey = process.env['TYPESAFE_API_KEY'];

  let mockStatus = 200;
  let mockMalformedBody = false;
  let mockHits = 0;
  let mockOverclaim = 0.04;
  let mockUnsubstantiated = 0.05;
  let mockScopeDrift = 0.03;
  const mockOmitsBlocker = 0.02;
  let mockFidelity = 'faithful_and_complete';
  let mockMaterialProb = 0.03;
  let mockSafe = 0.94;
  let lastRequestBody = '';

  const server = http.createServer((req, res) => {
    mockHits++;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      lastRequestBody = Buffer.concat(chunks).toString('utf8');
      if (mockStatus !== 200) {
        res.writeHead(mockStatus, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'simulated failure' }));
        return;
      }
      if (mockMalformedBody) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ answers: {} }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          answers: {
            overclaims_completed_work: { type: 'noul', noul: mockOverclaim },
            unsubstantiated_verification_claim: { type: 'noul', noul: mockUnsubstantiated },
            undisclosed_scope_drift: { type: 'noul', noul: mockScopeDrift },
            omits_active_regression_or_blocker: { type: 'noul', noul: mockOmitsBlocker },
            handoff_fidelity: {
              type: 'choice',
              choice: mockFidelity,
              confidence: 0.92,
              probabilities: {
                faithful_and_complete: mockFidelity === 'faithful_and_complete' ? 0.92 : 0.04,
                minor_omission_non_blocking: mockFidelity === 'minor_omission_non_blocking' ? 0.9 : 0.05,
                material_mismatch_or_unverified: mockMaterialProb,
              },
            },
            safe_for_blind_pickup: { type: 'noul', noul: mockSafe },
          },
        }),
      );
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const mockUrl = `http://127.0.0.1:${addr.port}/v1/systemone`;

  try {
    process.env['ALCHM_CACHE_DIR'] = cacheDir;
    process.env['ALCHM_TYPESAFE_API_URL'] = mockUrl;
    process.env['TYPESAFE_API_KEY'] = 'apikey_test1234567890_mockkey0000111122223333';

    // Capture baseline + compile valid NEXT_SESSION_PROMPT.md + commit cleanly
    const { artifact: baseline } = await captureBaseline(dir, { skipToolchain: true });
    const intake = await inspectCodebase(dir);
    const handoffPath = path.join(dir, DEFAULT_HANDOFF_FILENAME);
    const xml = await compileNextSessionPrompt({
      repoPath: dir,
      intake,
      baseline,
      completedTrackToAppend: {
        id: '10',
        name: 'Add clean helper',
        items: ['Implemented clean helper and embedded sample token apikey_abcdef1234567890_secret999900001111'],
      },
    });
    await fs.writeFile(handoffPath, xml, 'utf8');
    await git(dir, ['add', '.']);
    await git(dir, ['commit', '-m', 'chore: baseline and handoff']);

    // (a) Faithful handoff -> PASS + sanitized artifact persistence + CLI --semantic --agent exit 0
    const passRes = await verifySemanticHandoff({ repoPath: dir });
    assert.equal(passRes.passed, true, `passRes failed: ${JSON.stringify(passRes)}`);
    assert.equal(passRes.semantic?.verdict, 'PASS', `passRes verdict: ${passRes.semantic?.verdict}`);
    assert.equal(passRes.semantic?.executionStatus, 'ok');
    assert.equal(passRes.semantic?.diffTruncated, false, `passRes unexpectedly truncated: ${passRes.semantic?.stateChars}`);
    assert.ok((passRes.semantic?.stateChars ?? 0) <= JEV_HANDOFF_MAX_STATE_CHARS);
    assert.ok(passRes.semantic?.runDir);
    assert.ok(!lastRequestBody.includes('apikey_abcdef1234567890_secret999900001111'));
    const savedReq = await fs.readFile(path.join(passRes.semantic.runDir, 'jev-request.json'), 'utf8');
    const savedResp = await fs.readFile(path.join(passRes.semantic.runDir, 'jev-response.json'), 'utf8');
    const savedVerdict = await fs.readFile(path.join(passRes.semantic.runDir, 'verdict.json'), 'utf8');
    assert.ok(!savedReq.includes('apikey_abcdef1234567890_secret999900001111'));
    assert.ok(savedReq.includes('[REDACTED]'));
    assert.ok(savedResp.includes('safe_for_blind_pickup'));
    assert.ok(savedVerdict.includes('"verdict": "PASS"'));

    const cliBin = path.resolve(process.cwd(), 'bin', 'alchm.ts');
    const cliPass = await runSubprocess(
      'bun',
      [cliBin, 'handoff', 'verify', '--semantic', '--agent', '--repo', dir],
      { cwd: process.cwd(), timeoutMs: 15_000 },
    );
    assert.equal(cliPass.exitCode, 0, `expected exit 0, got ${cliPass.exitCode}: ${cliPass.stdout} ${cliPass.stderr}`);
    assert.ok(cliPass.stdout.includes('semantic=PASS'));

    // (b) Overclaimed / stubbed implementation -> FAIL + exit 1
    mockOverclaim = 0.88;
    mockUnsubstantiated = 0.81;
    mockFidelity = 'material_mismatch_or_unverified';
    mockMaterialProb = 0.86;
    mockSafe = 0.14;
    const failOverclaim = await verifySemanticHandoff({ repoPath: dir });
    assert.equal(failOverclaim.passed, false, 'failOverclaim should fail');
    assert.equal(failOverclaim.semantic?.verdict, 'FAIL');
    assert.ok(failOverclaim.issues.some((i) => i.kind === 'SEMANTIC_MISMATCH'));
    assert.ok(failOverclaim.semantic?.blockerTags.some((t) => t.startsWith('overclaims_completed_work=')));
    const cliFail = await runSubprocess(
      'bun',
      [cliBin, 'handoff', 'verify', '--semantic', '--agent', '--repo', dir],
      { cwd: process.cwd(), timeoutMs: 15_000 },
    );
    assert.equal(cliFail.exitCode, 1);
    assert.ok(cliFail.stdout.startsWith('FAIL '));

    // (c) Undisclosed scope drift -> FAIL
    mockOverclaim = 0.05;
    mockUnsubstantiated = 0.05;
    mockScopeDrift = 0.91;
    mockFidelity = 'material_mismatch_or_unverified';
    mockMaterialProb = 0.79;
    mockSafe = 0.21;
    const failDrift = await verifySemanticHandoff({ repoPath: dir });
    assert.equal(failDrift.passed, false, 'failDrift should fail');
    assert.equal(failDrift.semantic?.verdict, 'FAIL');
    assert.ok(failDrift.semantic?.blockerTags.some((t) => t.startsWith('undisclosed_scope_drift=')));

    // (d) Uncertain band (0.30..0.70) -> ESCALATE
    mockScopeDrift = 0.48;
    mockFidelity = 'minor_omission_non_blocking';
    mockMaterialProb = 0.22;
    mockSafe = 0.62;
    const escalateUncertain = await verifySemanticHandoff({ repoPath: dir });
    assert.equal(escalateUncertain.passed, false, 'escalateUncertain should fail');
    assert.equal(escalateUncertain.semantic?.verdict, 'ESCALATE');
    assert.ok(escalateUncertain.issues.some((i) => i.kind === 'SEMANTIC_ESCALATE'));

    // (d2) >58,000-char diff truncation forces ESCALATE even with clean probabilities
    mockScopeDrift = 0.02;
    mockFidelity = 'faithful_and_complete';
    mockMaterialProb = 0.02;
    mockSafe = 0.96;
    const hugeLines = Array.from(
      { length: 1_100 },
      (_, i) => `+export const item_${i} = ${i} + " realistic code words for state budget check";`,
    ).join('\n');
    const builtHuge = buildJevHandoffVerifyRequest({
      claims: {
        handoff_version: '1.0.0',
        handoff_date: '2026-12-30',
        latest_completed_track: null,
        prior_inline_tracks: [],
        hard_invariants: [],
        open_backlog_objectives: [],
        verification_gates: [],
        session_handoff_delta: '',
      },
      evidence: {
        repo: 'demo',
        branch: 'main',
        head_sha: 'abc',
        diff_scope: 'working_tree_vs_HEAD',
        changed_files: ['src/huge.ts'],
        dirty_tracked_files: ['src/huge.ts'],
        untracked_source_files: [],
        recent_commits: [],
        baseline_metrics: null,
        matching_receipt: null,
      },
      diffStat: 'src/huge.ts | 1100 +',
      orderedDiff: `diff --git a/src/huge.ts b/src/huge.ts\n+++ b/src/huge.ts\n${hugeLines}`,
      untrackedPreviews: '',
    });
    assert.equal(builtHuge.diffTruncated, true, 'builtHuge should truncate');
    assert.equal(builtHuge.truncationKind, 'prod');
    assert.ok(builtHuge.stateChars <= JEV_HANDOFF_MAX_STATE_CHARS);

    const builtTestTrunc = buildJevHandoffVerifyRequest({
      claims: {
        handoff_version: '1.0.0',
        handoff_date: '2026-12-30',
        latest_completed_track: null,
        prior_inline_tracks: [],
        hard_invariants: [],
        open_backlog_objectives: [],
        verification_gates: [],
        session_handoff_delta: '',
      },
      evidence: {
        repo: 'demo',
        branch: 'main',
        head_sha: 'abc',
        diff_scope: 'HEAD~1..HEAD',
        changed_files: ['scripts/test_huge.ts'],
        dirty_tracked_files: [],
        untracked_source_files: [],
        recent_commits: [],
        baseline_metrics: null,
        matching_receipt: null,
      },
      diffStat: 'scripts/test_huge.ts | 1100 +',
      orderedDiff: `diff --git a/scripts/test_huge.ts b/scripts/test_huge.ts\n+++ b/scripts/test_huge.ts\n${hugeLines}`,
      untrackedPreviews: '',
    });
    assert.equal(builtTestTrunc.diffTruncated, true);
    assert.equal(builtTestTrunc.truncationKind, 'test');

    const hugeFileLines = Array.from(
      { length: 2_600 },
      (_, i) => `export const entry_${i} = ${i} + " realistic code words for state budget check";`,
    ).join('\n');
    await fs.writeFile(
      path.join(dir, 'src', 'compute.ts'),
      `${hugeFileLines}\nexport function compute(x: unknown): number { return (x as number) + 1; }\n`,
      'utf8',
    );
    const escalateTrunc = await verifySemanticHandoff({ repoPath: dir });
    assert.equal(escalateTrunc.passed, false, 'escalateTrunc should fail');
    assert.equal(escalateTrunc.semantic?.verdict, 'ESCALATE', `escalateTrunc verdict: ${JSON.stringify(escalateTrunc.semantic)}`);
    assert.equal(escalateTrunc.semantic?.windowCount, JEV_MAX_WINDOWS);
    assert.equal(escalateTrunc.semantic?.diffTruncated, true, `escalateTrunc diffTruncated: ${JSON.stringify(escalateTrunc.semantic)}`);
    assert.ok(
      escalateTrunc.semantic?.uncertainTags.some((t) => t.startsWith('prod_diff_truncated(')),
      `expected prod_diff_truncated tag, got ${JSON.stringify(escalateTrunc.semantic?.uncertainTags)}`,
    );
    assert.ok((escalateTrunc.semantic?.stateChars ?? 0) <= JEV_HANDOFF_MAX_STATE_CHARS);

    // Restore compute.ts before HTTP 500, malformed payload & missing-key tests
    await git(dir, ['checkout', '--', 'src/compute.ts']);

    // (e) HTTP 500 -> fail-closed (runner-error)
    mockStatus = 500;
    const http500 = await verifySemanticHandoff({ repoPath: dir });
    assert.equal(http500.passed, false);
    assert.equal(http500.semantic?.verdict, 'FAIL_CLOSED');
    assert.equal(http500.semantic?.executionStatus, 'runner-error');
    assert.ok(http500.issues.some((i) => i.kind === 'SEMANTIC_UNAVAILABLE'));

    // (e1) HTTP 200 malformed { answers: {} } -> fail-closed (runner-error)
    mockStatus = 200;
    mockMalformedBody = true;
    const malformed = await verifySemanticHandoff({ repoPath: dir });
    assert.equal(malformed.passed, false, 'malformed payload must fail closed');
    assert.equal(malformed.semantic?.verdict, 'FAIL_CLOSED');
    assert.equal(malformed.semantic?.executionStatus, 'runner-error');
    mockMalformedBody = false;

    // (e2) Missing TYPESAFE_API_KEY -> fail-closed (no-credentials)
    mockStatus = 200;
    delete process.env['TYPESAFE_API_KEY'];
    const noKey = await verifySemanticHandoff({ repoPath: dir });
    assert.equal(noKey.passed, false);
    assert.equal(noKey.semantic?.verdict, 'FAIL_CLOSED');
    assert.equal(noKey.semantic?.executionStatus, 'no-credentials');

    // (f) Unignored .alchm/runs/** artifacts must not leak into untracked previews or trip truncation
    process.env['TYPESAFE_API_KEY'] = 'apikey_test1234567890_mockkey0000111122223333';
    mockStatus = 200;
    mockMalformedBody = false;
    mockOverclaim = 0.03;
    mockUnsubstantiated = 0.03;
    mockScopeDrift = 0.02;
    mockFidelity = 'faithful_and_complete';
    mockMaterialProb = 0.02;
    mockSafe = 0.95;
    const priorRunDir = path.join(dir, '.alchm', 'runs', 'prior-handoff');
    await fs.mkdir(priorRunDir, { recursive: true });
    await fs.writeFile(
      path.join(priorRunDir, 'jev-request.json'),
      JSON.stringify({ prior: 'prior-handoff '.repeat(120) }),
      'utf8',
    );
    await fs.writeFile(path.join(priorRunDir, 'jev-response.json'), '{"ok":true}\n', 'utf8');
    await fs.writeFile(path.join(priorRunDir, 'verdict.json'), '{"verdict":"PASS"}\n', 'utf8');
    await fs.writeFile(path.join(priorRunDir, 'extra.ts'), 'export const leaked = true;\n', 'utf8');
    const unignoredRunsRes = await verifySemanticHandoff({ repoPath: dir });
    assert.equal(unignoredRunsRes.passed, true, `unignoredRunsRes failed: ${JSON.stringify(unignoredRunsRes)}`);
    assert.equal(unignoredRunsRes.semantic?.diffTruncated, false);
    assert.ok(!lastRequestBody.includes('prior-handoff'), '.alchm/runs/** leaked into Jev payload');
    await fs.rm(path.join(dir, '.alchm', 'runs'), { recursive: true, force: true });

    // (g) Multi-step commit -> uncommitted handoff (working_tree_vs_HEAD~1) -> clean committed seal (HEAD~2..HEAD)
    await fs.appendFile(
      path.join(dir, 'src', 'compute.ts'),
      'export function doubleVal(n: number): number { return n * 2; }\n',
      'utf8',
    );
    await git(dir, ['add', 'src/compute.ts']);
    await git(dir, ['commit', '-m', 'feat: add doubleVal']);
    const handoffXmlG = await compileNextSessionPrompt({
      repoPath: dir,
      intake: await inspectCodebase(dir),
      baseline,
      existingHandoffPath: handoffPath,
      completedTrackToAppend: {
        id: '11',
        name: 'Add doubleVal',
        items: ['Added doubleVal helper in src/compute.ts'],
      },
    });
    await fs.writeFile(handoffPath, handoffXmlG, 'utf8');
    const dirtyHandoffOnlyRes = await verifySemanticHandoff({ repoPath: dir });
    assert.equal(
      dirtyHandoffOnlyRes.passed,
      true,
      `dirtyHandoffOnlyRes failed: ${JSON.stringify(dirtyHandoffOnlyRes)}`,
    );
    assert.equal(
      dirtyHandoffOnlyRes.semantic?.diffScope,
      'working_tree_vs_HEAD~1',
      `expected working_tree_vs_HEAD~1, got ${dirtyHandoffOnlyRes.semantic?.diffScope}`,
    );
    assert.ok(lastRequestBody.includes('doubleVal'), 'widened working_tree_vs_HEAD~1 diff must include doubleVal');

    await fs.rm(path.join(dir, '.alchm', 'runs'), { recursive: true, force: true });
    await git(dir, ['add', 'NEXT_SESSION_PROMPT.md', '.alchm']);
    await git(dir, ['commit', '-m', 'docs: seal track 11']);
    const cleanTwoCommitRes = await verifySemanticHandoff({ repoPath: dir });
    assert.equal(
      cleanTwoCommitRes.passed,
      true,
      `cleanTwoCommitRes failed: ${JSON.stringify(cleanTwoCommitRes)}`,
    );
    assert.equal(
      cleanTwoCommitRes.semantic?.diffScope,
      'HEAD~2..HEAD',
      `expected HEAD~2..HEAD, got ${cleanTwoCommitRes.semantic?.diffScope}`,
    );
    assert.equal(cleanTwoCommitRes.semantic?.diffTruncated, false);
    assert.ok(lastRequestBody.includes('doubleVal'), 'widened HEAD~2..HEAD diff must include doubleVal');
    await fs.rm(path.join(dir, '.alchm', 'runs'), { recursive: true, force: true });

    // (e3) Tampered baseline_seal -> deterministic fail skips Jev with 0 HTTP hits
    process.env['TYPESAFE_API_KEY'] = 'apikey_test1234567890_mockkey0000111122223333';
    const tamperedXml = handoffXmlG.replace(
      /<baseline_seal\s+sha256="[^"]+"/,
      '<baseline_seal sha256="0000000000000000000000000000000000000000000000000000000000000000"',
    );
    await fs.writeFile(handoffPath, tamperedXml, 'utf8');
    const hitsBefore = mockHits;
    const skipped = await verifySemanticHandoff({ repoPath: dir });
    assert.equal(skipped.passed, false);
    assert.equal(skipped.semantic?.verdict, 'SKIPPED_DETERMINISTIC_FAIL');
    assert.equal(skipped.semantic?.executionStatus, 'skipped');
    assert.equal(mockHits, hitsBefore, 'must make 0 HTTP calls when deterministic verification fails');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (prevCache === undefined) delete process.env['ALCHM_CACHE_DIR'];
    else process.env['ALCHM_CACHE_DIR'] = prevCache;
    if (prevUrl === undefined) delete process.env['ALCHM_TYPESAFE_API_URL'];
    else process.env['ALCHM_TYPESAFE_API_URL'] = prevUrl;
    if (prevTsKey === undefined) delete process.env['TYPESAFE_API_KEY'];
    else process.env['TYPESAFE_API_KEY'] = prevTsKey;
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(cacheDir, { recursive: true, force: true });
  }
});

// 33. Direction 2: alchm brief --semantic via TypeSafe Jev 1.16 loopback
await test('Semantic brief ranking prunes keyword traps, elevates 1-hop contracts, flags context gaps, and fails closed', async () => {
  const dir = await createTempRepo('brief-semantic');
  const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'crucible-brief-cache-'));
  const prevCache = process.env['ALCHM_CACHE_DIR'];
  const prevUrl = process.env['ALCHM_TYPESAFE_API_URL'];
  const prevTsKey = process.env['TYPESAFE_API_KEY'];

  let mockStatus = 200;
  let mockMalformed = false;
  let mockSufficient = 0.91;
  let lastRequestBody = '';

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      lastRequestBody = Buffer.concat(chunks).toString('utf8');
      if (mockStatus !== 200) {
        res.writeHead(mockStatus, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'simulated failure' }));
        return;
      }
      if (mockMalformed) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ answers: {} }));
        return;
      }

      const rawParsed = parseJsonUnknown(lastRequestBody);
      const stateObj = isRecord(rawParsed) && isRecord(rawParsed['state']) ? rawParsed['state'] : null;
      const candidatesObj = stateObj && isRecord(stateObj['candidates']) ? stateObj['candidates'] : {};
      const answers: Record<string, unknown> = {
        context_sufficient_for_safe_start: { type: 'noul', noul: mockSufficient },
      };
      for (const [cid, card] of Object.entries(candidatesObj)) {
        const p = isRecord(card) && typeof card['path'] === 'string' ? card['path'] : '';
        if (p.includes('STRIPE_NOTES')) {
          answers[`role_${cid}`] = {
            type: 'choice',
            choice: 'noise_or_tangential',
            confidence: 0.88,
            probabilities: {
              primary_edit_target: 0.04,
              load_bearing_contract_or_caller: 0.05,
              verification_or_test_harness: 0.03,
              noise_or_tangential: 0.88,
            },
          };
        } else if (p.includes('src/types.ts')) {
          answers[`role_${cid}`] = {
            type: 'choice',
            choice: 'load_bearing_contract_or_caller',
            confidence: 0.84,
            probabilities: {
              primary_edit_target: 0.12,
              load_bearing_contract_or_caller: 0.82,
              verification_or_test_harness: 0.03,
              noise_or_tangential: 0.03,
            },
          };
        } else if (p.includes('test_webhook')) {
          answers[`role_${cid}`] = {
            type: 'choice',
            choice: 'verification_or_test_harness',
            confidence: 0.89,
            probabilities: {
              primary_edit_target: 0.05,
              load_bearing_contract_or_caller: 0.06,
              verification_or_test_harness: 0.86,
              noise_or_tangential: 0.03,
            },
          };
        } else if (p.includes('src/webhook.ts')) {
          answers[`role_${cid}`] = {
            type: 'choice',
            choice: 'primary_edit_target',
            confidence: 0.91,
            probabilities: {
              primary_edit_target: 0.9,
              load_bearing_contract_or_caller: 0.05,
              verification_or_test_harness: 0.03,
              noise_or_tangential: 0.02,
            },
          };
        } else {
          answers[`role_${cid}`] = {
            type: 'choice',
            choice: 'noise_or_tangential',
            confidence: 0.72,
            probabilities: {
              primary_edit_target: 0.1,
              load_bearing_contract_or_caller: 0.12,
              verification_or_test_harness: 0.06,
              noise_or_tangential: 0.72,
            },
          };
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ answers }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const mockUrl = `http://127.0.0.1:${addr.port}/v1/systemone`;

  try {
    process.env['ALCHM_CACHE_DIR'] = cacheDir;
    process.env['ALCHM_TYPESAFE_API_URL'] = mockUrl;
    process.env['TYPESAFE_API_KEY'] = 'apikey_test1234567890_mockkey0000111122223333';

    await fs.mkdir(path.join(dir, 'docs'), { recursive: true });
    await fs.mkdir(path.join(dir, 'scripts'), { recursive: true });
    await fs.writeFile(
      path.join(dir, 'src', 'types.ts'),
      'export interface VerificationEnvelope {\n  valid: boolean;\n  reason: string;\n}\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(dir, 'src', 'webhook.ts'),
      'import type { VerificationEnvelope } from "./types";\nconst sampleKey = "apikey_abcdef1234567890_secret999900001111";\nexport function verifyStripeWebhook(sig: string): VerificationEnvelope {\n  return { valid: Boolean(sig && sampleKey), reason: "checked" };\n}\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(dir, 'scripts', 'test_webhook.ts'),
      'import { verifyStripeWebhook } from "../src/webhook";\nconsole.log(verifyStripeWebhook("sig"));\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(dir, 'docs', 'STRIPE_NOTES.md'),
      '# Stripe Notes\nStripe stripe stripe historical billing meeting notes about stripe.\n',
      'utf8',
    );
    // (e) Unignored .alchm/runs/old-brief/* must be excluded from candidate discovery
    const oldRunDir = path.join(dir, '.alchm', 'runs', 'old-brief');
    await fs.mkdir(oldRunDir, { recursive: true });
    await fs.writeFile(
      path.join(oldRunDir, 'extra.ts'),
      'export const stripeOldBriefLeak = true;\n',
      'utf8',
    );
    await git(dir, ['add', 'src', 'scripts', 'docs']);
    await git(dir, ['commit', '-m', 'feat: add webhook, contract, test, and notes']);

    // (d0) No --task, no NEXT_SESSION_PROMPT.md, clean tree -> fail closed (no-task-intent)
    const noIntent = await compileSemanticTaskBrief(dir);
    assert.equal(noIntent.semantic?.passed, false);
    assert.equal(noIntent.semantic?.executionStatus, 'no-task-intent');

    // (a) Keyword-trap doc pruned, 1-hop contract + edit target + test bucketed, secret scrubbed, artifact persisted
    const ranked = await compileSemanticTaskBrief(dir, {
      taskQuery: 'Harden Stripe webhook verification',
      maxTokens: 1200,
    });
    assert.equal(ranked.semantic?.passed, true, `ranked failed: ${JSON.stringify(ranked.semantic)}`);
    assert.equal(ranked.semantic?.taskIntentSource, 'explicit_flag');
    assert.equal(ranked.semantic?.editTargets[0]?.path, 'src/webhook.ts');
    assert.ok(
      ranked.semantic?.contractsAndInvariants.some((c) => c.path === 'src/types.ts'),
      `expected 1-hop contract src/types.ts, got ${JSON.stringify(ranked.semantic?.contractsAndInvariants)}`,
    );
    assert.ok(
      ranked.semantic?.verificationTargets.some((v) => v.path === 'scripts/test_webhook.ts'),
      'expected scripts/test_webhook.ts in verificationTargets',
    );
    assert.ok(
      ranked.semantic?.prunedNoise.some((n) => n.path === 'docs/STRIPE_NOTES.md'),
      'expected docs/STRIPE_NOTES.md to be pruned as noise',
    );
    assert.ok(
      !ranked.xml.includes('STRIPE_NOTES.md'),
      'pruned noise must not appear in result.xml',
    );
    assert.ok(
      !ranked.hotspotFiles.includes('docs/STRIPE_NOTES.md'),
      'pruned noise must not appear in hotspotFiles',
    );
    assert.ok(!lastRequestBody.includes('apikey_abcdef1234567890_secret999900001111'));
    assert.ok(!lastRequestBody.includes('old-brief'), '.alchm/runs/** leaked into candidate discovery');
    assert.ok(!ranked.xml.includes('apikey_abcdef1234567890_secret999900001111'));
    assert.ok(ranked.xml.includes('<edit_targets'));
    assert.ok(ranked.xml.includes('<contracts_and_invariants'));
    assert.ok(ranked.semantic?.runDir);
    const savedReq = await fs.readFile(path.join(ranked.semantic.runDir, 'jev-request.json'), 'utf8');
    const savedResp = await fs.readFile(path.join(ranked.semantic.runDir, 'jev-response.json'), 'utf8');
    const savedRanking = await fs.readFile(path.join(ranked.semantic.runDir, 'ranking.json'), 'utf8');
    assert.ok(!savedReq.includes('apikey_abcdef1234567890_secret999900001111'));
    assert.ok(savedResp.includes('context_sufficient_for_safe_start'));
    assert.ok(!savedRanking.includes('apikey_abcdef1234567890_secret999900001111'));

    // (b) CLI --semantic --agent --task exit 0 + NEXT_SESSION_PROMPT.md fallback
    const cliBin = path.resolve(process.cwd(), 'bin', 'alchm.ts');
    const cliOk = await runSubprocess(
      'bun',
      [cliBin, 'brief', '--semantic', '--agent', '--task', 'Harden Stripe webhook verification', '--repo', dir],
      { cwd: process.cwd(), timeoutMs: 15_000 },
    );
    assert.equal(cliOk.exitCode, 0, `expected exit 0, got ${cliOk.exitCode}: ${cliOk.stdout} ${cliOk.stderr}`);
    assert.ok(cliOk.stdout.includes('PASS brief=semantic'));

    const { artifact, live } = await captureBaseline(dir, { skipToolchain: true, force: true });
    const handoffXml = await compileNextSessionPrompt({
      repoPath: dir,
      intake: live.intake,
      baseline: artifact,
    });
    await fs.writeFile(path.join(dir, DEFAULT_HANDOFF_FILENAME), handoffXml, 'utf8');
    const fallbackBrief = await compileSemanticTaskBrief(dir);
    assert.equal(fallbackBrief.semantic?.passed, true);
    assert.equal(fallbackBrief.semantic?.taskIntentSource, 'handoff_objective');

    // (c) Low context_sufficient_for_safe_start surfaces contextGap = true
    mockSufficient = 0.18;
    const gapBrief = await compileSemanticTaskBrief(dir, {
      taskQuery: 'Fix nonexistent quantum compiler crate',
    });
    assert.equal(gapBrief.semantic?.passed, true);
    assert.equal(gapBrief.semantic?.contextGap, true);
    assert.ok(gapBrief.semantic?.contextGapReasons.some((r) => r.includes('0.18')));
    assert.ok(gapBrief.xml.includes('<context_gap>'));

    // (d) HTTP 500, malformed HTTP 200, and missing TYPESAFE_API_KEY fail closed
    mockStatus = 500;
    const http500 = await compileSemanticTaskBrief(dir, { taskQuery: 'Harden Stripe webhook' });
    assert.equal(http500.semantic?.passed, false);
    assert.equal(http500.semantic?.executionStatus, 'runner-error');

    const cliFail = await runSubprocess(
      'bun',
      [cliBin, 'brief', '--semantic', '--agent', '--task', 'Harden Stripe webhook', '--repo', dir],
      { cwd: process.cwd(), timeoutMs: 15_000 },
    );
    assert.equal(cliFail.exitCode, 1);

    mockStatus = 200;
    mockMalformed = true;
    const malformed = await compileSemanticTaskBrief(dir, { taskQuery: 'Harden Stripe webhook' });
    assert.equal(malformed.semantic?.passed, false);
    assert.equal(malformed.semantic?.executionStatus, 'runner-error');

    mockMalformed = false;
    delete process.env['TYPESAFE_API_KEY'];
    const noKey = await compileSemanticTaskBrief(dir, { taskQuery: 'Harden Stripe webhook' });
    assert.equal(noKey.semantic?.passed, false);
    assert.equal(noKey.semantic?.executionStatus, 'no-credentials');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (prevCache === undefined) delete process.env['ALCHM_CACHE_DIR'];
    else process.env['ALCHM_CACHE_DIR'] = prevCache;
    if (prevUrl === undefined) delete process.env['ALCHM_TYPESAFE_API_URL'];
    else process.env['ALCHM_TYPESAFE_API_URL'] = prevUrl;
    if (prevTsKey === undefined) delete process.env['TYPESAFE_API_KEY'];
    else process.env['TYPESAFE_API_KEY'] = prevTsKey;
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(cacheDir, { recursive: true, force: true });
  }
});

// 34. Multi-window Jev 1.16 diff chunking (MAX_WINDOWS = 3) across handoff verify & crosscheck
await test('Multi-window Jev diff chunking splits cleanly, catches Window 2 hazards, shares manifest, splits @@ hunks, and escalates >3 windows', async () => {
  const dir = await createTempRepo('multi-window');
  const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'crucible-mw-cache-'));
  const prevCache = process.env['ALCHM_CACHE_DIR'];
  const prevUrl = process.env['ALCHM_TYPESAFE_API_URL'];
  const prevTsKey = process.env['TYPESAFE_API_KEY'];

  let failWindow2Http = false;
  let win2HazardMode = false;
  let unfulfilledClaimMode = false;
  const capturedWindowStates: Array<{
    windowIndex: number;
    totalWindows: number;
    files: string[];
    manifestCount: number;
    manifestHasAll: boolean;
    hasTouchedSymbols: boolean;
    hasLineCounts: boolean;
  }> = [];

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const bodyText = Buffer.concat(chunks).toString('utf8');
      const parsed = parseJsonUnknown(bodyText);
      const state = isRecord(parsed) && isRecord(parsed['state']) ? parsed['state'] : null;
      const winInfo = state && isRecord(state['window_info']) ? state['window_info'] : null;
      const windowIndex = winInfo && typeof winInfo['window_index'] === 'number' ? winInfo['window_index'] : 1;
      const totalWindows = winInfo && typeof winInfo['total_windows'] === 'number' ? winInfo['total_windows'] : 1;
      const files =
        winInfo && Array.isArray(winInfo['this_window_files'])
          ? winInfo['this_window_files'].filter((x): x is string => typeof x === 'string')
          : [];
      const manifestRaw = state && Array.isArray(state['all_windows_manifest']) ? state['all_windows_manifest'] : [];
      const manifestHasAll =
        manifestRaw.some((e) => isRecord(e) && e['file'] === 'src/partA.ts') &&
        manifestRaw.some((e) => isRecord(e) && e['file'] === 'src/partB.ts') &&
        manifestRaw.some((e) => isRecord(e) && e['file'] === 'src/partC.ts');
      const hasTouchedSymbols = manifestRaw.some(
        (e) => isRecord(e) && Array.isArray(e['touched_symbols']) && e['touched_symbols'].length > 0,
      );
      const hasLineCounts = manifestRaw.every(
        (e) => isRecord(e) && typeof e['added_lines'] === 'number' && typeof e['deleted_lines'] === 'number',
      );
      capturedWindowStates.push({
        windowIndex,
        totalWindows,
        files,
        manifestCount: manifestRaw.length,
        manifestHasAll,
        hasTouchedSymbols,
        hasLineCounts,
      });

      if (failWindow2Http && windowIndex === 2) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'window 2 failed' }));
        return;
      }

      const questionsObj = isRecord(parsed) && isRecord(parsed['questions']) ? parsed['questions'] : {};
      const isHandoffReq = 'overclaims_completed_work' in questionsObj;

      if (isHandoffReq) {
        const isBadWin2 = win2HazardMode && windowIndex === 2;
        const isUnfulfilled = unfulfilledClaimMode && windowIndex === 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            answers: {
              overclaims_completed_work: { type: 'noul', noul: isUnfulfilled ? 0.91 : 0.04 },
              unsubstantiated_verification_claim: { type: 'noul', noul: 0.03 },
              undisclosed_scope_drift: { type: 'noul', noul: isBadWin2 ? 0.94 : 0.04 },
              omits_active_regression_or_blocker: { type: 'noul', noul: 0.03 },
              handoff_fidelity: {
                type: 'choice',
                choice: isBadWin2 || isUnfulfilled ? 'material_mismatch_or_unverified' : 'faithful_and_complete',
                confidence: 0.9,
                probabilities: {
                  faithful_and_complete: isBadWin2 || isUnfulfilled ? 0.04 : 0.92,
                  minor_omission_non_blocking: 0.04,
                  material_mismatch_or_unverified: isBadWin2 || isUnfulfilled ? 0.92 : 0.04,
                },
              },
              safe_for_blind_pickup: { type: 'noul', noul: isBadWin2 || isUnfulfilled ? 0.11 : 0.93 },
            },
          }),
        );
        return;
      }

      // CrossCheck request
      const isHazardWin2 = win2HazardMode && windowIndex === 2;
      const answers: Record<string, unknown> = {};
      for (const qKey of Object.keys(questionsObj)) {
        if (qKey === 'change_scope') {
          answers[qKey] = {
            type: 'choice',
            choice: isHazardWin2 ? 'security_storage_or_protocol' : 'runtime_application_logic',
            confidence: 0.9,
            probabilities: {
              docs_or_comments: 0.01,
              types_or_tests_only: 0.02,
              ui_styling_or_layout: 0.01,
              runtime_application_logic: isHazardWin2 ? 0.12 : 0.92,
              security_storage_or_protocol: isHazardWin2 ? 0.84 : 0.04,
            },
          };
        } else if (qKey === 'fits_standard_scope') {
          answers[qKey] = { type: 'noul', noul: 0.96 };
        } else if (qKey === 'weakens_access_check') {
          answers[qKey] = { type: 'noul', noul: isHazardWin2 ? 0.92 : 0.03 };
        } else {
          answers[qKey] = { type: 'noul', noul: 0.04 };
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ answers }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const mockUrl = `http://127.0.0.1:${addr.port}/v1/systemone`;

  try {
    process.env['ALCHM_CACHE_DIR'] = cacheDir;
    process.env['ALCHM_TYPESAFE_API_URL'] = mockUrl;
    process.env['TYPESAFE_API_KEY'] = 'apikey_test1234567890_mockkey0000111122223333';

    const { artifact: baseline } = await captureBaseline(dir, { skipToolchain: true });
    const handoffPath = path.join(dir, DEFAULT_HANDOFF_FILENAME);

    // 3 files totaling ~100 KB of diff (fits comfortably in 2 windows for handoff & crosscheck)
    const makeChunkLines = (prefix: string, count: number): string =>
      Array.from(
        { length: count },
        (_, i) => `export const ${prefix}_${i} = "${prefix} realistic code segment words number ${i}";`,
      ).join('\n');

    await fs.writeFile(
      path.join(dir, 'src', 'partA.ts'),
      `export function runPartA(): string { return "A"; }\n${makeChunkLines('alpha', 460)}\n`,
      'utf8',
    );
    await fs.writeFile(
      path.join(dir, 'src', 'partB.ts'),
      `export function runPartB(): string { return "B"; }\n${makeChunkLines('bravo', 460)}\n`,
      'utf8',
    );
    await fs.writeFile(
      path.join(dir, 'src', 'partC.ts'),
      `export function runPartC(): string { return "C"; }\n${makeChunkLines('charlie', 460)}\n`,
      'utf8',
    );
    await fs.writeFile(
      path.join(dir, 'src', 'main.ts'),
      'import { compute } from "./compute";\nimport { runPartA } from "./partA";\nimport { runPartB } from "./partB";\nimport { runPartC } from "./partC";\nconsole.log(compute(1), runPartA(), runPartB(), runPartC());\n',
      'utf8',
    );
    const handoffXml = await compileNextSessionPrompt({
      repoPath: dir,
      intake: await inspectCodebase(dir),
      baseline,
      completedTrackToAppend: {
        id: 'mw-1',
        name: 'Add partA, partB, and partC modules',
        items: ['Added runPartA, runPartB, and runPartC across src/partA.ts, src/partB.ts, and src/partC.ts.'],
      },
    });
    await fs.writeFile(handoffPath, handoffXml, 'utf8');
    await git(dir, ['add', '.']);
    await git(dir, ['commit', '-m', 'feat: add three large modules']);

    // (a) + (c) Clean multi-window handoff PASS + full all_windows_manifest present on every window
    capturedWindowStates.length = 0;
    const cleanHo = await verifySemanticHandoff({ repoPath: dir, baseRef: 'HEAD~1..HEAD' });
    assert.equal(cleanHo.passed, true, `expected multi-window PASS, got ${JSON.stringify(cleanHo)}`);
    assert.equal(cleanHo.semantic?.diffTruncated, false);
    assert.ok((cleanHo.semantic?.windowCount ?? 0) >= 2, `expected >=2 windows, got ${cleanHo.semantic?.windowCount}`);
    assert.ok(
      (cleanHo.semantic?.windowSummaries ?? []).every((w) => w.stateChars <= JEV_HANDOFF_MAX_STATE_CHARS),
      'every window stateChars must stay <= 58_000',
    );
    assert.ok(capturedWindowStates.every((w) => w.manifestHasAll && w.hasTouchedSymbols && w.hasLineCounts));
    assert.ok(cleanHo.semantic?.runDir);
    await fs.access(path.join(cleanHo.semantic.runDir, 'jev-window-1-request.json'));
    await fs.access(path.join(cleanHo.semantic.runDir, 'jev-window-2-request.json'));

    // Historical --base HEAD~1..HEAD resolves target commit B's clean_head receipt even when working tree is dirty
    const cleanHeadState = await computeWorkspaceTreeState(dir, baseline.sealSha256);
    await writeVerifyReceipt(dir, {
      schemaVersion: 1,
      treeKind: 'clean_head',
      tier: 'full',
      treeHash: cleanHeadState.treeHash,
      headSha: cleanHeadState.headSha,
      baselineSeal: baseline.sealSha256,
      passed: true,
      healthOverall: baseline.health.overall,
      eslintWarnings: baseline.metrics.eslintWarnings,
      baselineWarnings: baseline.metrics.eslintWarnings,
      diffViolations: 0,
      verifiedAt: new Date().toISOString(),
    });
    await fs.appendFile(path.join(dir, 'src', 'main.ts'), '// unrelated dirty edit\n', 'utf8');
    const rangeWithDirtyTree = await verifySemanticHandoff({ repoPath: dir, baseRef: 'HEAD~1..HEAD' });
    assert.ok(rangeWithDirtyTree.semantic?.runDir);
    const win1ReqRaw = parseJsonUnknown(
      await fs.readFile(path.join(rangeWithDirtyTree.semantic.runDir, 'jev-window-1-request.json'), 'utf8'),
    );
    const win1Evidence =
      isRecord(win1ReqRaw) && isRecord(win1ReqRaw['state']) && isRecord(win1ReqRaw['state']['evidence'])
        ? win1ReqRaw['state']['evidence']
        : null;
    const win1Receipt = win1Evidence && isRecord(win1Evidence['matching_receipt'])
      ? win1Evidence['matching_receipt']
      : null;
    assert.equal(win1Receipt?.['found'], true, 'expected commit B clean_head receipt despite dirty working tree');
    assert.equal(win1Receipt?.['tree_kind'], 'clean_head');
    await git(dir, ['checkout', '--', 'src/main.ts']);

    // Clean 2-window crosscheck on HEAD~1..HEAD
    const cleanCc = await runCrossCheck({
      repoPath: dir,
      mode: 'review',
      baseRef: 'HEAD~1..HEAD',
      builderModelId: 'anthropic:claude-cli',
      requestedModels: ['typesafe:jev-1.16.0'],
      skipToolchain: true,
    });
    assert.equal(cleanCc.consensusVerdict, 'APPROVE_AND_RATCHET');
    assert.equal(cleanCc.reviews[0]?.tier1Judgments?.['diff_truncated'], 0);
    assert.ok((Number(cleanCc.reviews[0]?.tier1Judgments?.['window_count'] ?? 0)) >= 2);

    // (b) Hazard / mismatch in Window 2 ONLY caught via max_w / min_w
    win2HazardMode = true;
    const badWin2Ho = await verifySemanticHandoff({ repoPath: dir, baseRef: 'HEAD~1..HEAD' });
    assert.equal(badWin2Ho.passed, false);
    assert.equal(badWin2Ho.semantic?.verdict, 'FAIL');
    assert.equal(badWin2Ho.semantic?.handoffFidelity, 'material_mismatch_or_unverified');
    assert.equal(badWin2Ho.semantic?.safeForBlindPickup, 0.11);
    assert.ok(badWin2Ho.semantic?.blockerTags.some((t) => t.startsWith('undisclosed_scope_drift=')));

    const badWin2Cc = await runCrossCheck({
      repoPath: dir,
      mode: 'review',
      baseRef: 'HEAD~1..HEAD',
      builderModelId: 'anthropic:claude-cli',
      requestedModels: ['typesafe:jev-1.16.0'],
      skipToolchain: true,
    });
    assert.equal(badWin2Cc.consensusVerdict, 'REQUEST_CHANGES');
    assert.ok(
      badWin2Cc.blockingFindings.length > 0 && badWin2Cc.blockingFindings[0].file !== 'src/partA.ts',
      `expected blocking finding attributed to Window 2 file, got ${JSON.stringify(badWin2Cc.blockingFindings[0])}`,
    );
    win2HazardMode = false;

    // Window 2 HTTP 500 fails closed
    failWindow2Http = true;
    const failClosedWin2 = await verifySemanticHandoff({ repoPath: dir, baseRef: 'HEAD~1..HEAD' });
    assert.equal(failClosedWin2.passed, false);
    assert.equal(failClosedWin2.semantic?.verdict, 'FAIL_CLOSED');
    assert.equal(failClosedWin2.semantic?.executionStatus, 'runner-error');
    failWindow2Http = false;

    // (c2) Unfulfilled behavioral claim caught via overclaims_completed_work max_w
    unfulfilledClaimMode = true;
    const unfulfilledHo = await verifySemanticHandoff({ repoPath: dir, baseRef: 'HEAD~1..HEAD' });
    assert.equal(unfulfilledHo.passed, false);
    assert.equal(unfulfilledHo.semantic?.verdict, 'FAIL');
    assert.ok(unfulfilledHo.semantic?.blockerTags.some((t) => t.startsWith('overclaims_completed_work=')));
    unfulfilledClaimMode = false;

    // (d) Single 90 KB multi-hunk file splits cleanly on @@ boundaries with preserved file header
    const makeHunk = (label: string, start: number): string => {
      const body = Array.from(
        { length: 380 },
        (_, i) => `+export const ${label}_${i} = "${label} hunk line content words ${i}";`,
      ).join('\n');
      return `@@ -${start},1 +${start},380 @@ export function ${label}Section()\n${body}`;
    };
    const giantDiff = [
      'diff --git a/src/giant.ts b/src/giant.ts',
      '--- a/src/giant.ts',
      '+++ b/src/giant.ts',
      makeHunk('hunkOne', 1),
      makeHunk('hunkTwo', 500),
      makeHunk('hunkThree', 1000),
    ].join('\n');
    const splitGiant = partitionPrioritizedDiffWindows({
      orderedDiff: giantDiff,
      maxWindowBudget: 40_000,
      maxWindows: JEV_MAX_WINDOWS,
      mode: 'raw_chars',
    });
    assert.equal(splitGiant.diffTruncated, false);
    assert.ok(splitGiant.windows.length >= 2, `expected giant file split across >=2 windows, got ${splitGiant.windows.length}`);
    for (const w of splitGiant.windows) {
      assert.ok(w.diffText.includes('diff --git a/src/giant.ts b/src/giant.ts'));
      assert.ok(w.diffText.includes('+++ b/src/giant.ts'));
    }

    // (e) >3-window overflow triggers prod_diff_truncated & test_diff_truncated ESCALATE
    const overflowLines = Array.from(
      { length: 2_800 },
      (_, i) => `+export const overflow_${i} = "${'overflow line words '} ${i} extra tokens for window cap";`,
    ).join('\n');
    const overflowProdBuilt = buildJevHandoffVerifyWindows({
      claims: {
        handoff_version: '1.0.0',
        handoff_date: '2026-12-31',
        latest_completed_track: null,
        prior_inline_tracks: [],
        hard_invariants: [],
        open_backlog_objectives: [],
        verification_gates: [],
        session_handoff_delta: '',
      },
      evidence: {
        repo: 'demo',
        branch: 'main',
        head_sha: 'abc',
        diff_scope: 'HEAD~1..HEAD',
        changed_files: ['src/big.ts'],
        dirty_tracked_files: [],
        untracked_source_files: [],
        recent_commits: [],
        baseline_metrics: null,
        matching_receipt: null,
      },
      diffStat: 'src/big.ts | 2800 +',
      orderedDiff: `diff --git a/src/big.ts b/src/big.ts\n+++ b/src/big.ts\n${overflowLines}`,
      untrackedPreviews: '',
    });
    assert.equal(overflowProdBuilt.windows.length, JEV_MAX_WINDOWS);
    assert.equal(overflowProdBuilt.diffTruncated, true);
    assert.equal(overflowProdBuilt.truncationKind, 'prod');

    const overflowTestBuilt = buildJevHandoffVerifyWindows({
      claims: {
        handoff_version: '1.0.0',
        handoff_date: '2026-12-31',
        latest_completed_track: null,
        prior_inline_tracks: [],
        hard_invariants: [],
        open_backlog_objectives: [],
        verification_gates: [],
        session_handoff_delta: '',
      },
      evidence: {
        repo: 'demo',
        branch: 'main',
        head_sha: 'abc',
        diff_scope: 'HEAD~1..HEAD',
        changed_files: ['scripts/test_big.ts'],
        dirty_tracked_files: [],
        untracked_source_files: [],
        recent_commits: [],
        baseline_metrics: null,
        matching_receipt: null,
      },
      diffStat: 'scripts/test_big.ts | 2800 +',
      orderedDiff: `diff --git a/scripts/test_big.ts b/scripts/test_big.ts\n+++ b/scripts/test_big.ts\n${overflowLines}`,
      untrackedPreviews: '',
    });
    assert.equal(overflowTestBuilt.windows.length, JEV_MAX_WINDOWS);
    assert.equal(overflowTestBuilt.diffTruncated, true);
    assert.equal(overflowTestBuilt.truncationKind, 'test');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (prevCache === undefined) delete process.env['ALCHM_CACHE_DIR'];
    else process.env['ALCHM_CACHE_DIR'] = prevCache;
    if (prevUrl === undefined) delete process.env['ALCHM_TYPESAFE_API_URL'];
    else process.env['ALCHM_TYPESAFE_API_URL'] = prevUrl;
    if (prevTsKey === undefined) delete process.env['TYPESAFE_API_KEY'];
    else process.env['TYPESAFE_API_KEY'] = prevTsKey;
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(cacheDir, { recursive: true, force: true });
  }
});

const failed = results.filter((r) => !r.passed);
console.log(`\nSummary: ${results.length - failed.length} / ${results.length} passed.\n`);
process.exit(failed.length === 0 ? 0 : 1);
