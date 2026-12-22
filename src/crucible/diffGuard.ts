import fs from 'node:fs/promises';
import path from 'node:path';
import type { DiffGuardResult, DiffViolation } from './types';
import { pathExists, runSubprocess } from './fsWalk';
import { scanSourceAssertions } from './scanners/assertionsScanner';
import { scanSourceWireBoundaries } from './scanners/wireBoundaryScanner';

const SOURCE_ROOT_PREFIXES = [
  'src/',
  'scripts/',
  'app/',
  'packages/',
  'crates/',
  'backend/',
  'bin/',
];
const SOURCE_EXT_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i;

export interface DiffGuardOptions {
  baseRef?: string;
}

async function resolveBaseCommit(repoPath: string, explicitRef?: string): Promise<{ baseRef: string; baseCommit: string }> {
  if (explicitRef) {
    if (explicitRef === 'HEAD') {
      const res = await runSubprocess('git', ['rev-parse', 'HEAD'], { cwd: repoPath, timeoutMs: 3000 });
      return { baseRef: 'HEAD', baseCommit: res.exitCode === 0 ? res.stdout.trim() : 'HEAD' };
    }
    const mbRes = await runSubprocess('git', ['merge-base', 'HEAD', explicitRef], {
      cwd: repoPath,
      timeoutMs: 4000,
    });
    if (mbRes.exitCode === 0 && mbRes.stdout.trim()) {
      return { baseRef: explicitRef, baseCommit: mbRes.stdout.trim() };
    }
    const revRes = await runSubprocess('git', ['rev-parse', explicitRef], {
      cwd: repoPath,
      timeoutMs: 3000,
    });
    return { baseRef: explicitRef, baseCommit: revRes.exitCode === 0 ? revRes.stdout.trim() : explicitRef };
  }

  // Default to HEAD for working-tree diff guard
  const headRes = await runSubprocess('git', ['rev-parse', 'HEAD'], { cwd: repoPath, timeoutMs: 3000 });
  return { baseRef: 'HEAD', baseCommit: headRes.exitCode === 0 ? headRes.stdout.trim() : 'HEAD' };
}

function isTsLike(relPath: string): boolean {
  return /\.(?:ts|tsx|mts|cts)$/i.test(relPath) && !relPath.endsWith('.d.ts');
}

export async function runDiffGuard(
  rawRepoPath: string,
  options: DiffGuardOptions = {},
): Promise<DiffGuardResult> {
  const repoPath = path.resolve(rawRepoPath);
  const { baseRef, baseCommit } = await resolveBaseCommit(repoPath, options.baseRef);

  const violations: DiffViolation[] = [];
  const changedFiles = new Set<string>();

  // 1. Check untracked source files under source roots
  const statusRes = await runSubprocess(
    'git',
    ['--no-optional-locks', 'status', '--porcelain=v1', '-uall'],
    { cwd: repoPath, timeoutMs: 6000 },
  );
  if (statusRes.exitCode === 0) {
    for (const rawLine of statusRes.stdout.split('\n')) {
      if (rawLine.length < 4) continue;
      if (rawLine.slice(0, 2) !== '??') continue;
      const rel = rawLine.slice(3).trim().replace(/^"|"$/g, '');
      if (
        SOURCE_ROOT_PREFIXES.some((prefix) => rel.startsWith(prefix)) &&
        SOURCE_EXT_RE.test(rel)
      ) {
        violations.push({
          file: rel,
          kind: 'untrackedSource',
          line: 1,
          column: 1,
          delta: 1,
          snippet: `Untracked source file under ${rel.split('/')[0]}/`,
        });
      }
    }
  }

  // 2. Collect modified/added tracked files (including `git add -N` intent-to-add files)
  const diffRes = await runSubprocess(
    'git',
    ['--no-optional-locks', 'diff', '--name-status', baseCommit],
    { cwd: repoPath, timeoutMs: 8000 },
  );
  if (diffRes.exitCode === 0) {
    for (const rawLine of diffRes.stdout.split('\n')) {
      const line = rawLine.trim();
      if (!line) continue;
      const parts = line.split('\t');
      const status = parts[0] ?? '';
      if (status.startsWith('D')) continue;
      const rel = parts[parts.length - 1]?.trim();
      if (!rel) continue;
      if (SOURCE_EXT_RE.test(rel) && !rel.endsWith('.d.ts')) {
        changedFiles.add(rel);
      }
    }
  }

  // 3. Compare AST counts before vs after on every changed file
  for (const rel of [...changedFiles].sort()) {
    const absPath = path.join(repoPath, rel);
    if (!(await pathExists(absPath))) continue;

    let currentContent: string;
    try {
      currentContent = await fs.readFile(absPath, 'utf8');
    } catch {
      continue;
    }

    const showRes = await runSubprocess('git', ['show', `${baseCommit}:${rel}`], {
      cwd: repoPath,
      timeoutMs: 5000,
    });
    const baseContent = showRes.exitCode === 0 ? showRes.stdout : '';

    if (isTsLike(rel)) {
      const baseAssert = scanSourceAssertions(rel, baseContent);
      const currAssert = scanSourceAssertions(rel, currentContent);

      const checks: Array<{
        kind: DiffViolation['kind'];
        delta: number;
        siteKind: 'asAny' | 'asUnknownAs' | 'singleAs' | 'nonNullBang';
      }> = [
        { kind: 'asAny', delta: currAssert.asAny - baseAssert.asAny, siteKind: 'asAny' },
        {
          kind: 'asUnknownAs',
          delta: currAssert.asUnknownAs - baseAssert.asUnknownAs,
          siteKind: 'asUnknownAs',
        },
        { kind: 'singleAs', delta: currAssert.singleAs - baseAssert.singleAs, siteKind: 'singleAs' },
        {
          kind: 'nonNullBang',
          delta: currAssert.nonNullBang - baseAssert.nonNullBang,
          siteKind: 'nonNullBang',
        },
      ];

      for (const check of checks) {
        if (check.delta <= 0) continue;
        const baseSnippets = new Set(
          baseAssert.sites.filter((s) => s.kind === check.siteKind).map((s) => s.snippet),
        );
        const sampleSite =
          currAssert.sites.find((s) => s.kind === check.siteKind && !baseSnippets.has(s.snippet)) ??
          currAssert.sites.find((s) => s.kind === check.siteKind);
        violations.push({
          file: rel,
          kind: check.kind,
          line: sampleSite?.line ?? 1,
          column: sampleSite?.column ?? 1,
          delta: check.delta,
          snippet: sampleSite?.snippet ?? `+${check.delta} ${check.kind}`,
        });
      }
    }

    const baseAllWire = scanSourceWireBoundaries(rel, baseContent);
    const currAllWire = scanSourceWireBoundaries(rel, currentContent);

    for (const wireKind of ['bare_response_json_cast', 'json_parse_cast'] as const) {
      const baseWire = baseAllWire.filter((v) => v.kind === wireKind);
      const currWire = currAllWire.filter((v) => v.kind === wireKind);
      const wireDelta = currWire.length - baseWire.length;
      if (wireDelta > 0) {
        const baseSnippets = new Set(baseWire.map((v) => v.snippet));
        const sample = currWire.find((v) => !baseSnippets.has(v.snippet)) ?? currWire[0];
        violations.push({
          file: rel,
          kind: wireKind,
          line: sample?.line ?? 1,
          column: sample?.column ?? 1,
          delta: wireDelta,
          snippet: sample?.snippet ?? `+${wireDelta} ${wireKind}`,
        });
      }
    }
  }

  const totalAddedViolations = violations.reduce((sum, v) => sum + v.delta, 0);
  return {
    baseRef,
    baseCommit,
    filesChanged: changedFiles.size,
    passed: violations.length === 0,
    totalAddedViolations,
    violations,
  };
}
