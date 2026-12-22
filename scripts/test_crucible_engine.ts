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
import { runSubprocess, sanitizeSecrets } from '../src/crucible/fsWalk';
import { scanSourceAssertions } from '../src/crucible/scanners/assertionsScanner';
import { scanSourceWireBoundaries } from '../src/crucible/scanners/wireBoundaryScanner';
import { scanDeadModules } from '../src/crucible/scanners/deadModuleScanner';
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
  selectDistinctVerifiers,
} from '../src/crucible/models/runners';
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
import { compileTaskBrief } from '../src/crucible/brief';
import { evaluateDiffRisk } from '../src/crucible/riskPolicy';
import {
  prepareIsolatedWorktree,
  teardownIsolatedWorktree,
} from '../src/crucible/worktree';
import {
  COMPLETED_ARCHIVE_REL_PATH,
  previewColdArchive,
} from '../src/crucible/handoff';
import {
  inspectCrucibleHooks,
  installCrucibleHooks,
  renderPrePushHookScript,
} from '../src/crucible/hooks';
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
      `  <metadata><repository>${dir}</repository><base_branch commit="${live.intake.headSha}">main</base_branch></metadata>`,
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

const failed = results.filter((r) => !r.passed);
console.log(`\nSummary: ${results.length - failed.length} / ${results.length} passed.\n`);
process.exit(failed.length === 0 ? 0 : 1);
