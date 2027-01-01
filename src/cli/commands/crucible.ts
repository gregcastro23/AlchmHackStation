import fs from 'node:fs/promises';
import path from 'node:path';
import { badges, c, printBox, printTable } from '../ui';
import { inspectCodebase } from '../../crucible/intake';
import {
  DEFAULT_HANDOFF_FILENAME,
  compileNextSessionPrompt,
  previewColdArchive,
  verifyNextSessionPrompt,
  verifySemanticHandoff,
} from '../../crucible/handoff';
import {
  inspectCrucibleHooks,
  installCrucibleHooks,
  renderPrePushHookScript,
} from '../../crucible/hooks';
import {
  buildBaselineArtifact,
  captureBaseline,
  ratchetBaseline,
  readBaselineArtifact,
  runLiveScan,
  verifyAgainstBaseline,
} from '../../crucible/ratchet';
import { runCrossCheck } from '../../crucible/crosscheck';
import { discoverModelRunners } from '../../crucible/models/registry';
import { runCrucibleCheck } from '../../crucible/check';
import { runCrucibleSeal } from '../../crucible/seal';
import { compileSemanticTaskBrief, compileTaskBrief } from '../../crucible/brief';
import {
  renderColdStartDiagnostic,
  runColdStartDiagnostic,
} from '../../crucible/diagnose';
import {
  clearCloudCredentials,
  openInHackStation,
  readCloudCredentials,
  readLocalSavingsSummary,
  startAndPollDeviceLogin,
  syncMetadataSnapshot,
} from '../../crucible/cloud';
import {
  prepareIsolatedWorktree,
  teardownIsolatedWorktree,
} from '../../crucible/worktree';
import {
  formatAgentFailOutput,
  formatAgentPassLine,
  isAgentOutputMode,
  isVerboseMode,
} from '../../crucible/agentOutput';
import type { FormattedViolation } from '../../crucible/types';

function getFlagValue(args: readonly string[], flag: string): string | undefined {
  const eqPrefix = `${flag}=`;
  for (const a of args) {
    if (a.startsWith(eqPrefix)) {
      const val = a.slice(eqPrefix.length);
      return val.length > 0 ? val : undefined;
    }
  }
  const idx = args.indexOf(flag);
  if (idx === -1) return undefined;
  const next = args[idx + 1];
  return next && !next.startsWith('-') ? next : undefined;
}

function hasFlag(args: readonly string[], flag: string, shortFlag?: string): boolean {
  return args.includes(flag) || (shortFlag ? args.includes(shortFlag) : false);
}

export async function runCrucibleCommand(rawArgs: string[]): Promise<void> {
  const sub = (rawArgs[0] && !rawArgs[0].startsWith('-') ? rawArgs[0] : 'scan').toLowerCase();
  const args = rawArgs[0] && !rawArgs[0].startsWith('-') ? rawArgs.slice(1) : rawArgs;

  const isJson = hasFlag(args, '--json', '-j');
  const isAgent = isAgentOutputMode(args);
  const isVerbose = isVerboseMode(args);
  const repoPath = path.resolve(getFlagValue(args, '--repo') ?? process.cwd());
  const baseRef = getFlagValue(args, '--base');
  const skipToolchain = hasFlag(args, '--skip-toolchain');
  const withBuild = hasFlag(args, '--with-build');
  const cleanPorts = hasFlag(args, '--clean-ports');
  const force = hasFlag(args, '--force');
  const noCache = hasFlag(args, '--no-cache');
  const prePush = hasFlag(args, '--pre-push');

  if (sub === 'help' || hasFlag(args, '--help', '-h')) {
    console.log(`${c.bold('Alchm Crucible CLI')} — Codebase Transmutation, Monotonic Ratchet & Cross-Model Consensus

${c.bold('Usage:')} alchm crucible <subcommand> [options]

  ${c.emerald('scan')}          Read-only 60s diagnostic + ranked [+N pts] fixes (default when bare)
  ${c.emerald('init')}          Initialize sealed baseline & compile XML NEXT_SESSION_PROMPT.md
  ${c.emerald('check')}         Fast change-aware inner loop (diff, wire, lint, inc-tsc, smart dead-module)
  ${c.emerald('seal')}          Atomic outer loop (clean verify + ratchet + handoff + receipt)
  ${c.brightCyan('baseline')}      Run live intake + AST + witness scan and show scorecard
  ${c.azure('verify')}        Verify SHA-256 seal, witnesses, diff-guard, ratchet, and handoff drift
  ${c.gold('ratchet')}       Lock monotonic debt improvements into .alchm/baselines/crucible-baseline.json
  ${c.violet('handoff')}       [compile|verify] [--semantic] Compile or verify XML NEXT_SESSION_PROMPT.md
  ${c.azure('brief')}         [--semantic] [--task "<intent>"] [--fix ...] Compact <1,200-token brief
  ${c.emerald('worktree')}      [create|remove|list] Manage isolated ~/alchm-work/ git worktrees
  ${c.azure('hooks')}         [install|status|print] Install pre-push hook with $HOME/.bun/bin PATH
  ${c.amber('crosscheck')}    [--mode review|plan] [--models a,b] [--apply-ratchet] Blind adversarial review
  ${c.brightCyan('login')}         Optional device-code login to AlchmHackStation Deck (metadata-only sync)
  ${c.dim('logout|whoami')} Manage optional local CLI credentials (~/.config/alchm/credentials.json)
  ${c.brightCyan('open|sync')}     Sync metadata snapshot & open repo in AlchmHackStation Deck
  ${c.dim('models')}        List discovered local CLIs and server-side HTTP model runners

${c.bold('Options:')}
  --repo <path>          Target local repository path (default: cwd)
  --base <ref>           Git base ref for diff-guard / crosscheck (default: HEAD)
  --json, -j             Emit deterministic JSON output
  --agent                Ultra-compact 1-line PASS / capped FAIL output (or ALCHM_AGENT=1)
  --verbose, -V          Show all violations without 15-item cap
  --no-cache             Bypass tree-hash verification receipts
  --pre-push             Require clean HEAD receipt (reject dirty working trees)
  --skip-toolchain       Skip tsc/eslint external passes for fast AST-only scan
  --semantic             Verify handoff claims vs diff/evidence via TypeSafe Jev 1.16
  --with-build           Run production build during bundle inspection
  --clean-ports          Kill occupied dev ports discovered during intake
  --allow-self-review    Permit single-model offline verification in crosscheck
  --apply-ratchet        Auto-ratchet & recompile handoff on APPROVE_AND_RATCHET
`);
    return;
  }

  if (sub === 'scan' || sub === 'diagnose') {
    const ciMode = hasFlag(args, '--ci');
    const wantSync = hasFlag(args, '--sync');
    const report = await runColdStartDiagnostic(repoPath, { skipToolchain });
    if (wantSync) {
      await syncMetadataSnapshot(repoPath).catch(() => undefined);
    }
    if (isJson) {
      console.log(JSON.stringify(report, null, 2));
    } else if (isAgent) {
      console.log(
        `SCAN health=${report.health.overall} files=${report.totalFiles} blockers=${report.blockingCount} deps=${report.dependenciesInstalled ? 'ok' : 'missing'} ${report.durationMs}ms`,
      );
    } else {
      console.log(renderColdStartDiagnostic(report));
    }
    if (ciMode && report.blockingCount > 0) process.exit(1);
    return;
  }

  if (sub === 'login') {
    const hubUrl = getFlagValue(args, '--hub');
    const noBrowser = hasFlag(args, '--no-browser');
    const timeoutRaw = getFlagValue(args, '--timeout');
    const timeoutMs = timeoutRaw ? Number.parseInt(timeoutRaw, 10) : undefined;
    const res = await startAndPollDeviceLogin({
      hubUrl,
      noBrowser,
      timeoutMs: Number.isFinite(timeoutMs) ? timeoutMs : undefined,
      onPrompt: ({ userCode, verificationUrl }) => {
        if (!isJson) {
          console.log(c.bold('\nAlchm Crucible Device Login (Optional)'));
          console.log(`  Code: ${c.emerald(userCode)}`);
          console.log(`  Open: ${c.brightCyan(verificationUrl)}`);
          console.log(c.dim('  Waiting for approval in AlchmHackStation Deck (metadata-only sync)...\n'));
        }
      },
    });
    if (isJson) {
      console.log(JSON.stringify(res.ok ? { ok: true, hubUrl: res.credentials.hubUrl, operatorLabel: res.credentials.operatorLabel, credentialsPath: res.credentialsPath } : res, null, 2));
      process.exit(res.ok ? 0 : 1);
    }
    if (!res.ok) {
      console.error(c.amber(`LOGIN_DEFERRED: ${res.reason}`));
      process.exit(1);
    }
    console.log(c.green(`✓ Linked as ${res.credentials.operatorLabel} (${res.credentials.hubUrl})`));
    return;
  }

  if (sub === 'logout') {
    const removed = await clearCloudCredentials();
    if (isJson) {
      console.log(JSON.stringify({ ok: true, removed }, null, 2));
      return;
    }
    console.log(removed ? 'Logged out (removed local credentials).' : 'No local credentials found.');
    return;
  }

  if (sub === 'whoami') {
    const [creds, savings] = await Promise.all([readCloudCredentials(), readLocalSavingsSummary()]);
    if (isJson) {
      console.log(
        JSON.stringify(
          {
            authenticated: Boolean(creds),
            hubUrl: creds?.hubUrl ?? null,
            operatorLabel: creds?.operatorLabel ?? null,
            linkedAt: creds?.linkedAt ?? null,
            savings,
          },
          null,
          2,
        ),
      );
      return;
    }
    if (!creds) {
      console.log(`Offline / unlinked (all local commands active). Savings: ~${Math.round(savings.estimatedTokensSaved / 1000)}k tokens across ${savings.receiptHits} receipt hits.`);
      return;
    }
    console.log(`Linked: ${creds.operatorLabel} @ ${creds.hubUrl} (since ${creds.linkedAt})`);
    return;
  }

  if (sub === 'sync') {
    const res = await syncMetadataSnapshot(repoPath);
    if (isJson) {
      console.log(JSON.stringify(res, null, 2));
      process.exit(res.synced ? 0 : 1);
    }
    console.log(res.synced ? `SYNCED metadata snapshot to ${res.hubUrl}` : `SYNC_SKIPPED (${res.reason})`);
    return;
  }

  if (sub === 'open') {
    const res = await openInHackStation(repoPath, { noBrowser: hasFlag(args, '--no-browser') });
    if (isJson) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    console.log(`OPEN ${res.url} (sync=${res.synced ? 'ok' : res.syncReason})`);
    return;
  }

  if (sub === 'models') {
    const runners = await discoverModelRunners();
    if (isJson) {
      console.log(JSON.stringify({ runners }, null, 2));
      return;
    }
    printTable(
      ['Runner ID', 'Kind', 'Ready', 'Cost/Run', 'Status'],
      runners.map((r) => [
        c.bold(r.id),
        r.kind,
        r.available && r.authenticated ? c.green('Yes') : c.gray('No'),
        `$${r.estimatedCostUsdPerRun.toFixed(2)}`,
        r.reason,
      ]),
    );
    return;
  }

  if (sub === 'intake') {
    const snap = await inspectCodebase(repoPath, { cleanPorts });
    if (isJson) {
      console.log(JSON.stringify(snap, null, 2));
      return;
    }
    printBox('Alchm Crucible Forensic Intake', [
      `Repository:        ${snap.repoPath}`,
      `Branch / HEAD:     ${snap.branch} @ ${snap.headSha.slice(0, 8)}`,
      `Dirty Tracked:     ${snap.dirtyTrackedFiles.length}`,
      `Untracked Source:  ${snap.untrackedSourceFiles.length}`,
      `Ghost Candidates:  ${snap.ghostCandidates.length}`,
      `Dataless Stubs:    ${snap.datalessFiles.length}`,
      `Active Worktrees:  ${snap.worktrees.length}`,
    ]);
    return;
  }

  if (sub === 'init') {
    const captured = await captureBaseline(repoPath, {
      baseRef,
      skipToolchain,
      withBuild,
      cleanPorts,
      force: true,
    });
    const handoffPath = path.join(repoPath, DEFAULT_HANDOFF_FILENAME);
    const xml = await compileNextSessionPrompt({
      repoPath,
      intake: captured.live.intake,
      baseline: captured.artifact,
      assertions: captured.live.assertions,
      wireBoundary: captured.live.wireBoundary,
      deadModules: captured.live.deadModules,
      existingHandoffPath: handoffPath,
    });
    await fs.writeFile(handoffPath, xml, 'utf8');
    const handoffVerify = await verifyNextSessionPrompt(repoPath, handoffPath, captured.artifact);

    if (isJson) {
      console.log(
        JSON.stringify(
          {
            baselinePath: captured.baselinePath,
            baseline: captured.artifact,
            handoffPath,
            handoffVerify,
            witnesses: captured.live.witnesses,
          },
          null,
          2,
        ),
      );
      return;
    }

    printBox('Alchm Crucible Initialized', [
      `Baseline Path:     ${captured.baselinePath}`,
      `SHA-256 Seal:      ${captured.artifact.sealSha256.slice(0, 24)}...`,
      `Health Score:      ${c.emerald(`${captured.artifact.health.overall}/100`)}`,
      `Witnesses:         ${captured.live.witnesses.passed ? badges.pass : badges.fail}`,
      `Handoff XML:       ${handoffPath} (${handoffVerify.passed ? 'VALID' : `${handoffVerify.issues.length} issue(s)`})`,
      `Zero Gates:        ${captured.artifact.zeroGates.length} metrics at 0`,
    ]);
    return;
  }

  if (sub === 'baseline') {
    const live = await runLiveScan(repoPath, { baseRef, skipToolchain, withBuild, cleanPorts });
    const artifact = buildBaselineArtifact(live);
    if (isJson) {
      console.log(JSON.stringify({ live, baselineCandidate: artifact }, null, 2));
      return;
    }

    printBox(`Crucible Baseline Scorecard — ${live.intake.repoName}`, [
      `Branch / HEAD:       ${live.intake.branch} @ ${live.intake.headSha.slice(0, 8)}`,
      `Overall Health:      ${live.health.overall >= 80 ? c.emerald(`${live.health.overall}/100`) : c.amber(`${live.health.overall}/100`)}`,
      `Witness Self-Test:   ${live.witnesses.passed ? badges.pass : badges.fail} (${live.witnesses.checks.length} scanners)`,
      `Duration:            ${live.durationMs}ms`,
    ]);
    console.log('');
    printTable(
      ['Axis', 'Production', 'Test', 'Info'],
      [
        ['tsc errors', String(live.metrics.tscErrors), '—', live.toolchain.skipped ? 'skipped' : 'checked'],
        ['ESLint errors / warnings', `${live.metrics.eslintErrors} / ${live.metrics.eslintWarnings}`, '—', live.toolchain.skipped ? 'skipped' : 'checked'],
        ['as any', String(live.metrics.asAnyProduction), String(live.metrics.asAnyTest), 'AST'],
        ['as unknown as', String(live.metrics.asUnknownAsProduction), String(live.metrics.asUnknownAsTest), 'AST'],
        ['single as', String(live.metrics.singleAsProduction), String(live.metrics.singleAsTest), `${live.metrics.asConstInfo} as const`],
        ['non-null !', String(live.metrics.nonNullBangProduction), String(live.metrics.nonNullBangTest), 'AST'],
        ['wire res.json() cast', String(live.metrics.wireJsonCastsProduction), String(live.metrics.wireJsonCastsTest), 'wire'],
        ['JSON.parse() cast', String(live.metrics.jsonParseCastsProduction), String(live.metrics.jsonParseCastsTest), 'parse'],
        ['unvalidated req.json()', String(live.metrics.unvalidatedRequestBodies), '—', 'route'],
        ['dead modules (src/)', String(live.metrics.deadModules), '—', `${live.deadModules.filesIndexed} indexed`],
        ['untracked source', String(live.metrics.untrackedSourceFiles), '—', `${live.intake.ghostCandidates.length} ghosts`],
      ],
    );
    return;
  }

  if (sub === 'check') {
    const report = await runCrucibleCheck(repoPath, { baseRef, noCache });
    if (report.passed && !hasFlag(args, '--no-sync')) {
      const wantSync = hasFlag(args, '--sync');
      if (wantSync || (await readCloudCredentials()) !== null) {
        await syncMetadataSnapshot(repoPath, { timeoutMs: 1500 }).catch(() => undefined);
      }
    }
    if (isJson) {
      console.log(JSON.stringify(report, null, 2));
      process.exit(report.passed ? 0 : 1);
    }
    if (isAgent) {
      console.log(
        report.passed
          ? formatAgentPassLine({
              health: report.healthOverall,
              seal: report.baselineSeal,
              diffViolations: report.diffViolations,
              warnings: report.eslintWarnings,
              baselineWarnings: report.baselineWarnings,
              durationMs: report.durationMs,
            })
          : formatAgentFailOutput({
              health: report.healthOverall,
              seal: report.baselineSeal,
              diffViolations: report.diffViolations,
              regressions: report.regressions,
              violations: report.violations,
              durationMs: report.durationMs,
              verbose: isVerbose,
            }),
      );
      process.exit(report.passed ? 0 : 1);
    }
    printBox(`Crucible Check (${report.mode})`, [
      `Verdict:          ${report.passed ? badges.pass : badges.fail}`,
      `Cached Receipt:   ${report.cached ? 'HIT' : 'MISS'} (${report.treeState.treeKind})`,
      `Dead Modules:     ${report.deadModulesSkipped ? 'skipped (graph unchanged)' : 'scanned'}`,
      `Diff Violations:  ${report.diffViolations}`,
      `Regressions:      ${report.regressions.length}`,
      `Duration:         ${report.durationMs}ms`,
    ]);
    if (!report.passed) {
      console.error(
        formatAgentFailOutput({
          health: report.healthOverall,
          seal: report.baselineSeal,
          diffViolations: report.diffViolations,
          regressions: report.regressions,
          violations: report.violations,
          durationMs: report.durationMs,
          verbose: isVerbose,
        }),
      );
    }
    process.exit(report.passed ? 0 : 1);
  }

  if (sub === 'seal') {
    const report = await runCrucibleSeal(repoPath, {
      baseRef,
      skipToolchain,
      noCache,
      init: hasFlag(args, '--init') || force,
      compileHandoff: hasFlag(args, '--compile-handoff'),
    });
    if (report.passed && !hasFlag(args, '--no-sync')) {
      const wantSync = hasFlag(args, '--sync');
      if (wantSync || (await readCloudCredentials()) !== null) {
        await syncMetadataSnapshot(repoPath, { timeoutMs: 1500 }).catch(() => undefined);
      }
    }
    if (isJson) {
      console.log(JSON.stringify(report, null, 2));
      process.exit(report.passed ? 0 : 1);
    }
    if (isAgent) {
      console.log(
        report.passed
          ? formatAgentPassLine({
              health: report.healthOverall,
              seal: report.sealSha256,
              diffViolations: report.diffViolations,
              warnings: report.eslintWarnings,
              baselineWarnings: report.baselineWarnings,
              durationMs: report.durationMs,
            })
          : formatAgentFailOutput({
              health: report.healthOverall,
              seal: report.sealSha256,
              diffViolations: report.diffViolations,
              regressions: report.regressions,
              violations: report.violations,
              durationMs: report.durationMs,
              verbose: isVerbose,
            }),
      );
      process.exit(report.passed ? 0 : 1);
    }
    printBox('Crucible Seal', [
      `Verdict:          ${report.passed ? badges.pass : badges.fail}`,
      `Clean Receipt:    ${report.usedCleanReceipt ? 'HIT' : 'RECOMPUTED'} (${report.receiptKind})`,
      `Ratchet Written:  ${report.ratchetWritten ? c.emerald('YES') : 'NO'}`,
      `Handoff Compiled: ${report.handoffCompiled ? c.emerald('YES') : 'NO'}`,
      `Health Score:     ${report.healthOverall}/100`,
      `SHA-256 Seal:     ${report.sealSha256 ? report.sealSha256.slice(0, 16) : 'none'}`,
      `Duration:         ${report.durationMs}ms`,
    ]);
    if (!report.passed) {
      console.error(
        formatAgentFailOutput({
          health: report.healthOverall,
          seal: report.sealSha256,
          diffViolations: report.diffViolations,
          regressions: report.regressions,
          violations: report.violations,
          durationMs: report.durationMs,
          verbose: isVerbose,
        }),
      );
    }
    process.exit(report.passed ? 0 : 1);
  }

  if (sub === 'verify') {
    const startedAt = Date.now();
    const report = await verifyAgainstBaseline(repoPath, {
      baseRef,
      skipToolchain,
      withBuild,
      cleanPorts,
      checkHandoff: !hasFlag(args, '--skip-handoff'),
      useCache: !noCache,
      prePush,
    });
    if (report.passed && !hasFlag(args, '--no-sync')) {
      const wantSync = hasFlag(args, '--sync');
      if (wantSync || (await readCloudCredentials()) !== null) {
        await syncMetadataSnapshot(repoPath, { timeoutMs: 1500 }).catch(() => undefined);
      }
    }
    if (isJson) {
      console.log(JSON.stringify(report, null, 2));
      process.exit(report.passed ? 0 : 1);
    }
    if (isAgent) {
      const baselineObj = await readBaselineArtifact(repoPath);
      const violations: FormattedViolation[] = [];
      if (!report.sealValid) {
        violations.push({
          file: '.alchm/baselines/crucible-baseline.json',
          line: 1,
          kind: 'SEAL_MISMATCH',
          message: 'Baseline missing or SHA-256 seal mismatch',
        });
      }
      for (const dv of report.live.diffGuard.violations) {
        violations.push({ file: dv.file, line: dv.line, kind: dv.kind, message: `+${dv.delta} ${dv.snippet}` });
      }
      if (report.handoffDrift && !report.handoffDrift.passed) {
        for (const issue of report.handoffDrift.issues) {
          if (issue.severity === 'error') {
            violations.push({ file: DEFAULT_HANDOFF_FILENAME, line: 1, kind: issue.kind, message: issue.message });
          }
        }
      }
      console.log(
        report.passed
          ? formatAgentPassLine({
              health: report.live.health.overall,
              seal: report.actualSeal,
              diffViolations: report.live.diffGuard.totalAddedViolations,
              warnings: report.live.metrics.eslintWarnings,
              baselineWarnings: baselineObj?.metrics.eslintWarnings ?? 0,
              durationMs: Date.now() - startedAt,
            })
          : formatAgentFailOutput({
              health: report.live.health.overall,
              seal: report.actualSeal,
              diffViolations: report.live.diffGuard.totalAddedViolations,
              regressions: report.regressions,
              violations,
              durationMs: Date.now() - startedAt,
              verbose: isVerbose,
            }),
      );
      process.exit(report.passed ? 0 : 1);
    }

    printBox(`Crucible Verify — ${report.live.intake.repoName}`, [
      `Verdict:           ${report.passed ? badges.pass : badges.fail}`,
      `Baseline Exists:   ${report.baselineExists ? 'YES' : 'NO'}`,
      `SHA-256 Seal:      ${report.sealValid ? c.green('VALID') : c.red('MISMATCH')}`,
      `Witnesses:         ${report.live.witnesses.passed ? c.green('PASSED') : c.red('FAILED')}`,
      `Diff Guard:        ${report.live.diffGuard.passed ? c.green('0 new violations') : c.red(`${report.live.diffGuard.totalAddedViolations} new violation(s)`)}`,
      `Handoff Drift:     ${report.handoffDrift ? (report.handoffDrift.passed ? c.green('CLEAN') : c.red(`${report.handoffDrift.issues.length} issue(s)`)) : 'skipped'}`,
      `Regressions:       ${report.regressions.length > 0 ? c.red(String(report.regressions.length)) : c.green('0')}`,
      `Improvements:      ${report.improvements.length > 0 ? c.emerald(String(report.improvements.length)) : c.dim('0')}`,
      `Health Score:      ${report.live.health.overall}/100`,
    ]);

    if (report.regressions.length > 0) {
      console.error(c.red('\nRegressed metrics:'));
      for (const r of report.regressions) {
        console.error(`  - ${r.metric}: ${r.baseline} -> ${r.current} (+${r.delta})`);
      }
    }
    if (!report.live.diffGuard.passed) {
      console.error(c.red('\nDiff-guard violations:'));
      for (const v of report.live.diffGuard.violations) {
        console.error(`  - ${v.file}:${v.line} [${v.kind}] +${v.delta} (${v.snippet})`);
      }
    }
    if (report.handoffDrift && !report.handoffDrift.passed) {
      console.error(c.red('\nHandoff drift issues:'));
      for (const issue of report.handoffDrift.issues) {
        console.error(`  - [${issue.kind}] ${issue.message}`);
      }
    }

    process.exit(report.passed ? 0 : 1);
  }

  if (sub === 'ratchet') {
    const result = await ratchetBaseline(repoPath, {
      baseRef,
      skipToolchain,
      withBuild,
      init: hasFlag(args, '--init') || force,
    });
    if (isJson) {
      console.log(JSON.stringify(result, null, 2));
      process.exit(result.regressions.length > 0 ? 1 : 0);
    }

    printBox('Crucible Monotonic Ratchet', [
      `Written:           ${result.written ? c.emerald('YES') : c.amber('NO')}`,
      `Reason:            ${result.reason}`,
      `Previous Seal:     ${result.previousSeal ? result.previousSeal.slice(0, 16) : 'none'}`,
      `New Seal:          ${result.newSeal ? result.newSeal.slice(0, 16) : 'none'}`,
      `Graduated 0-Gates: ${result.graduatedZeroGates.length > 0 ? result.graduatedZeroGates.join(', ') : 'none'}`,
    ]);
    if (result.regressions.length > 0) process.exit(1);
    return;
  }

  if (sub === 'handoff') {
    const action = (args[0] && !args[0].startsWith('-') ? args[0] : 'verify').toLowerCase();
    const handoffPath = path.join(repoPath, DEFAULT_HANDOFF_FILENAME);

    if (action === 'compile' || action === 'bump') {
      const dryRun = hasFlag(args, '--dry-run');
      const intake = await inspectCodebase(repoPath);
      const existingBaseline = await readBaselineArtifact(repoPath);
      const baseline =
        existingBaseline ??
        buildBaselineArtifact(
          dryRun
            ? await runLiveScan(repoPath, { skipToolchain: true })
            : await runLiveScan(repoPath, { skipToolchain }),
        );

      if (dryRun) {
        const preview = await previewColdArchive(repoPath, {
          intake,
          baseline,
          existingHandoffPath: handoffPath,
        });
        if (isJson) {
          console.log(JSON.stringify({ ...preview, previewXml: undefined }, null, 2));
          return;
        }
        printBox('Handoff Cold-Archive Dry Run', [
          `Repo:      ${preview.repoName} (base: ${preview.baseBranch})`,
          `Before:    ${preview.beforeBytes} bytes (~${preview.beforeTokensApprox} tokens)`,
          `After:     ${preview.afterBytes} bytes (~${preview.afterTokensApprox} tokens)`,
          `Saved:     ${preview.savedBytes} bytes (${preview.savedPercent}%, ~${preview.savedTokensApprox} tokens)`,
          `Archive:   ${preview.archiveBytes} bytes (${preview.archivedTrackCount} archived / ${preview.inlineTrackCount} inline of ${preview.totalTracks})`,
        ]);
        return;
      }

      const xml = await compileNextSessionPrompt({
        repoPath,
        intake,
        baseline,
        existingHandoffPath: handoffPath,
      });
      await fs.writeFile(handoffPath, xml, 'utf8');
      const verify = await verifyNextSessionPrompt(repoPath, handoffPath, baseline);
      if (isJson) {
        console.log(JSON.stringify({ compiled: true, path: handoffPath, verify }, null, 2));
        return;
      }
      printBox('Handoff XML Compiled', [
        `Path:    ${handoffPath}`,
        `Version: ${verify.version ?? 'unknown'}`,
        `Verify:  ${verify.passed ? badges.pass : badges.fail}`,
      ]);
      return;
    }

    const semantic = hasFlag(args, '--semantic');
    const verify = semantic
      ? await verifySemanticHandoff({
          repoPath,
          explicitHandoffPath: handoffPath,
          baseRef,
        })
      : await verifyNextSessionPrompt(repoPath, handoffPath);

    if (isJson) {
      console.log(JSON.stringify(verify, null, 2));
      process.exit(verify.passed ? 0 : 1);
    }

    if (isAgent) {
      if (verify.semantic) {
        const s = verify.semantic;
        const tags = [...s.blockerTags, ...s.uncertainTags].join(',');
        if (verify.passed) {
          console.log(
            `PASS handoff=${verify.version ?? 'unknown'} semantic=PASS windows=${s.windowCount ?? 1} fidelity=${s.handoffFidelity ?? 'n/a'} safe=${s.safeForBlindPickup?.toFixed(2) ?? 'n/a'} ${s.durationMs}ms`,
          );
        } else {
          console.log(
            `${s.verdict} handoff=${verify.version ?? 'unknown'} status=${s.executionStatus} windows=${s.windowCount ?? 1}${tags ? ` tags=${tags}` : ''}${s.diffTruncated ? ' truncated=true' : ''} ${s.durationMs}ms`,
          );
          for (const issue of verify.issues.slice(0, 5)) {
            console.log(`  - [${issue.kind}] ${issue.message}`);
          }
        }
      } else {
        console.log(
          `${verify.passed ? 'PASS' : 'FAIL'} handoff=${verify.version ?? 'missing'} issues=${verify.issues.length}`,
        );
        for (const issue of verify.issues.slice(0, 5)) {
          console.log(`  - [${issue.kind}] ${issue.message}`);
        }
      }
      process.exit(verify.passed ? 0 : 1);
    }

    const boxLines = [
      `Verdict: ${verify.passed ? badges.pass : badges.fail}`,
      `Version: ${verify.version ?? 'missing'}`,
      `Issues:  ${verify.issues.length}`,
    ];
    if (verify.semantic) {
      const s = verify.semantic;
      boxLines.push(
        `Semantic: ${s.verdict} (${s.model}, ${s.executionStatus}, windows=${s.windowCount ?? 1}, ${s.durationMs}ms)`,
        `Scope:    ${s.diffScope} (${s.stateChars} chars${s.diffTruncated ? ', TRUNCATED' : ''})`,
      );
      if (s.handoffFidelity) {
        boxLines.push(
          `Fidelity: ${s.handoffFidelity} (safe=${s.safeForBlindPickup?.toFixed(2) ?? 'n/a'})`,
        );
      }
      if (s.runDir) {
        boxLines.push(`Artifact: ${s.runDir}`);
      }
    }
    printBox('Handoff Drift Verification', boxLines);
    for (const issue of verify.issues) {
      console.log(`  - [${issue.severity.toUpperCase()} / ${issue.kind}] ${issue.message}`);
    }
    process.exit(verify.passed ? 0 : 1);
  }

  if (sub === 'brief') {
    const semantic = hasFlag(args, '--semantic');
    const taskFlag = getFlagValue(args, '--task');
    const positionalTask = args[0] && !args[0].startsWith('-') ? args[0] : undefined;
    const taskId = taskFlag;
    const fixRaw = getFlagValue(args, '--fix')?.toLowerCase();
    const fixTopic: 'boundaries' | 'dead' | 'types' | 'hygiene' | undefined =
      fixRaw === 'boundaries' || fixRaw === 'dead' || fixRaw === 'types' || fixRaw === 'hygiene'
        ? fixRaw
        : undefined;
    const maxTokensRaw = getFlagValue(args, '--max-tokens');
    const maxTokens = maxTokensRaw ? Number.parseInt(maxTokensRaw, 10) : undefined;

    if (semantic) {
      const result = await compileSemanticTaskBrief(repoPath, {
        taskQuery: taskFlag ?? positionalTask,
        maxTokens: Number.isFinite(maxTokens) ? maxTokens : undefined,
      });
      const sem = result.semantic;
      if (isJson) {
        console.log(JSON.stringify(result, null, 2));
        process.exit(sem?.passed ? 0 : 1);
      }
      if (!sem?.passed) {
        if (isAgent) {
          console.log(
            `FAIL brief=semantic status=${sem?.executionStatus ?? 'runner-error'} err="${sem?.error ?? 'unknown'}" ${sem?.durationMs ?? 0}ms`,
          );
        } else {
          printBox('Semantic Context Ranking (Failed Closed)', [
            `Status: ${sem?.executionStatus ?? 'runner-error'}`,
            `Error:  ${sem?.error ?? 'Semantic brief ranking unavailable'}`,
          ]);
        }
        process.exit(1);
      }
      if (isAgent) {
        console.log(
          `PASS brief=semantic edit=${sem.editTargets.length} contract=${sem.contractsAndInvariants.length} verify=${sem.verificationTargets.length} pruned=${sem.prunedCount} sufficient=${sem.contextSufficientForSafeStart?.toFixed(2) ?? 'n/a'} gap=${sem.contextGap ? 'true' : 'false'} ${sem.durationMs}ms`,
        );
        if (sem.contextGap) {
          console.log(`  - [CONTEXT_GAP] ${sem.contextGapReasons.join('; ')}`);
        }
        return;
      }
      printBox('Semantic Context Ranking (Jev 1.16)', [
        `Intent:    ${sem.taskIntentSource} (${sem.shortlistedCount} shortlisted, ${sem.stateChars} chars, ${sem.durationMs}ms)`,
        `Buckets:   edit=${sem.editTargets.length} | contract=${sem.contractsAndInvariants.length} | verify=${sem.verificationTargets.length} | pruned=${sem.prunedCount}`,
        `Adequacy:  sufficient=${sem.contextSufficientForSafeStart?.toFixed(2) ?? 'n/a'}${sem.contextGap ? ' (CONTEXT GAP)' : ''}`,
        `Artifact:  ${sem.runDir ?? 'none'}`,
      ]);
      console.log(result.xml);
      return;
    }

    const result = await compileTaskBrief(repoPath, {
      taskId,
      fixTopic,
      maxTokens: Number.isFinite(maxTokens) ? maxTokens : undefined,
    });
    if (isJson) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    console.log(result.xml);
    return;
  }

  if (sub === 'worktree') {
    const action = (args[0] && !args[0].startsWith('-') ? args[0] : 'list').toLowerCase();
    const target = args[1] && !args[1].startsWith('-') ? args[1] : undefined;

    if (action === 'list') {
      const snap = await inspectCodebase(repoPath);
      if (isJson) {
        console.log(JSON.stringify({ worktrees: snap.worktrees }, null, 2));
        return;
      }
      printTable(
        ['Path', 'Branch', 'HEAD', 'Outside Desktop'],
        snap.worktrees.map((w) => [
          w.path,
          w.branch,
          w.head.slice(0, 8),
          w.isOutsideDesktop ? c.green('Yes') : c.amber('No'),
        ]),
      );
      return;
    }

    if (action === 'create') {
      if (!target) {
        console.error(c.red('Usage: alchm worktree create <task-slug> [--repo <path>] [--base <ref>]'));
        process.exit(1);
      }
      const created = await prepareIsolatedWorktree({
        repoPath,
        taskSlug: target,
        baseRef,
        symlinkNodeModules: !hasFlag(args, '--no-symlink'),
      });
      if (isJson) {
        console.log(JSON.stringify(created, null, 2));
        return;
      }
      console.log(`WORKTREE_CREATED ${created.worktreePath} branch=${created.branchName} symlink=${created.nodeModulesSymlinked}`);
      return;
    }

    if (action === 'remove') {
      if (!target) {
        console.error(c.red('Usage: alchm worktree remove <path-or-slug> [--repo <path>] [--delete-branch]'));
        process.exit(1);
      }
      const snap = await inspectCodebase(repoPath);
      const matched = snap.worktrees.find(
        (w) => w.path === path.resolve(target) || path.basename(w.path) === target,
      );
      const wtPath = matched?.path ?? path.resolve(target);
      const removed = await teardownIsolatedWorktree({
        repoPath,
        worktreePath: wtPath,
        deleteBranch: hasFlag(args, '--delete-branch'),
        branchName: matched?.branch,
      });
      if (isJson) {
        console.log(JSON.stringify(removed, null, 2));
        process.exit(removed.removed ? 0 : 1);
      }
      console.log(`WORKTREE_REMOVED ${wtPath} ok=${removed.removed} unlinked=${removed.unlinkedNodeModules}`);
      process.exit(removed.removed ? 0 : 1);
    }

    console.error(c.red(`Unknown worktree action: "${action}"`));
    process.exit(1);
  }

  if (sub === 'hooks') {
    const action = (args[0] && !args[0].startsWith('-') ? args[0] : 'status').toLowerCase();
    if (action === 'print') {
      process.stdout.write(renderPrePushHookScript());
      return;
    }
    if (action === 'install') {
      const res = await installCrucibleHooks(repoPath);
      if (isJson) {
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      console.log(`HOOK_INSTALLED ${res.hookPath} pathExport=${res.pathExportPresent} legacyBackup=${res.legacyBackupPath ?? 'none'}`);
      return;
    }
    const status = await inspectCrucibleHooks(repoPath);
    if (isJson) {
      console.log(JSON.stringify(status, null, 2));
      return;
    }
    console.log(`HOOK_STATUS ${status.hookPath} exists=${status.exists} managed=${status.managedByCrucible} exec=${status.executable} pathExport=${status.pathExportPresent}`);
    return;
  }

  if (sub === 'crosscheck') {
    const modeRaw = getFlagValue(args, '--mode') ?? 'review';
    const mode: 'review' | 'plan' = modeRaw === 'plan' ? 'plan' : 'review';
    const modelsRaw = getFlagValue(args, '--models');
    const requestedModels = modelsRaw
      ? modelsRaw
          .split(',')
          .map((m) => m.trim())
          .filter(Boolean)
      : undefined;
    const artifact = await runCrossCheck({
      repoPath,
      mode,
      baseRef,
      builderModelId: getFlagValue(args, '--builder'),
      requestedModels,
      allowSelfReview: hasFlag(args, '--allow-self-review'),
      applyRatchet: hasFlag(args, '--apply-ratchet'),
      skipToolchain,
    });
    if (isJson) {
      console.log(JSON.stringify(artifact, null, 2));
      process.exit(artifact.consensusVerdict === 'REQUEST_CHANGES' ? 1 : 0);
    }
    if (isAgent) {
      const riskLabel = artifact.riskAssessment?.requiresExternalCouncil ? 'high' : 'low';
      const statusLabel = artifact.executionStatus ?? 'ok';
      const prefix = artifact.consensusVerdict === 'APPROVE_AND_RATCHET' ? 'PASS' : artifact.consensusVerdict;
      console.log(
        `${prefix} mode=${artifact.mode} status=${statusLabel} risk=${riskLabel} verifiers=${artifact.verifierModelIds.join(',')} blockers=${artifact.blockingFindings.length} conf=${artifact.confidence}`,
      );
      if (artifact.consensusVerdict === 'REQUEST_CHANGES') process.exit(1);
      return;
    }
    printBox(`Crucible Cross-Check (${artifact.mode.toUpperCase()})`, [
      `Verdict:           ${artifact.consensusVerdict === 'APPROVE_AND_RATCHET' ? c.emerald(artifact.consensusVerdict) : c.red(artifact.consensusVerdict)}`,
      `Status:            ${artifact.executionStatus ?? 'ok'}`,
      `Confidence:        ${artifact.confidence}`,
      `Builder:           ${artifact.builderModelId}`,
      `Verifiers:         ${artifact.verifierModelIds.join(', ')}`,
      `Blind Verified:    ${artifact.blindPayloadVerified ? 'YES' : 'NO'}`,
      `Gates Passed:      ${artifact.gatesPassed ? 'YES' : 'NO'}`,
      `Blocking Findings: ${artifact.blockingFindings.length}`,
      `Report:            ${artifact.reportPath}`,
    ]);
    if (artifact.consensusVerdict === 'REQUEST_CHANGES') process.exit(1);
    return;
  }

  console.error(c.red(`Unknown crucible subcommand: "${sub}"`));
  process.exit(1);
}
