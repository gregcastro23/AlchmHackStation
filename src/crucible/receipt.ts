import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  TreeKind,
  VerifyReceiptRecord,
  VerifyReceiptStore,
  WorkspaceTreeState,
} from './types';
import { resolveRepoCacheDir } from './cachePaths';
import {
  canonicalizeJson,
  computeSha256Hex,
  detectDatalessFiles,
  getBoolean,
  getNumber,
  getString,
  isRecord,
  parseJsonUnknown,
  pathExists,
  runSubprocess,
} from './fsWalk';

export const RECEIPT_REL_PATH = '.alchm/cache/verify-receipt.json';

export function isEphemeralCrucibleCachePath(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
  return (
    norm.startsWith('.alchm/cache/') ||
    norm === '.alchm/cache' ||
    norm.startsWith('.alchm/runs/') ||
    norm === '.alchm/runs' ||
    norm === '.alchm/workspaces.json'
  );
}

export async function computeWorkspaceTreeState(
  rawRepoPath: string,
  baselineSeal: string,
): Promise<WorkspaceTreeState> {
  const repoPath = path.resolve(rawRepoPath);

  const [headRes, worktreeDiffRes, stagedDiffRes, untrackedRes, datalessSet] =
    await Promise.all([
      runSubprocess('git', ['rev-parse', 'HEAD'], { cwd: repoPath, timeoutMs: 4000 }),
      runSubprocess(
        'git',
        ['--no-optional-locks', 'diff', '--binary', 'HEAD'],
        { cwd: repoPath, timeoutMs: 8000 },
      ),
      runSubprocess(
        'git',
        ['--no-optional-locks', 'diff', '--cached', '--binary', 'HEAD'],
        { cwd: repoPath, timeoutMs: 8000 },
      ),
      runSubprocess(
        'git',
        ['--no-optional-locks', 'ls-files', '--others', '--exclude-standard', '-z'],
        { cwd: repoPath, timeoutMs: 8000 },
      ),
      detectDatalessFiles(repoPath),
    ]);

  const headSha = headRes.exitCode === 0 ? headRes.stdout.trim() || 'NO_HEAD' : 'NO_HEAD';
  const worktreeDiffText = worktreeDiffRes.exitCode === 0 ? worktreeDiffRes.stdout : '';
  const stagedDiffText = stagedDiffRes.exitCode === 0 ? stagedDiffRes.stdout : '';
  const worktreeDiffSha256 = computeSha256Hex(worktreeDiffText);
  const stagedDiffSha256 = computeSha256Hex(stagedDiffText);

  const untrackedFiles =
    untrackedRes.exitCode === 0
      ? untrackedRes.stdout
          .split('\0')
          .map((p) => p.replace(/\\/g, '/').trim())
          .filter(
            (p) =>
              p.length > 0 &&
              !isEphemeralCrucibleCachePath(p) &&
              !datalessSet.has(p),
          )
          .sort((a, b) => a.localeCompare(b))
      : [];

  let untrackedContentSha256 = computeSha256Hex('');
  if (untrackedFiles.length > 0) {
    const hashRes = await runSubprocess('git', ['hash-object', '--stdin-paths'], {
      cwd: repoPath,
      timeoutMs: 8000,
      stdin: `${untrackedFiles.join('\n')}\n`,
    });
    if (hashRes.exitCode === 0) {
      const hashes = hashRes.stdout
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);
      const pairs = untrackedFiles.map((file, idx) => `${file}:${hashes[idx] ?? 'MISSING'}`);
      untrackedContentSha256 = computeSha256Hex(pairs.join('\n'));
    } else {
      // Fallback: hash file contents directly in sorted order
      const pairs: string[] = [];
      for (const rel of untrackedFiles) {
        try {
          const raw = await fs.readFile(path.join(repoPath, rel));
          pairs.push(`${rel}:${computeSha256Hex(raw.toString('base64'))}`);
        } catch {
          pairs.push(`${rel}:UNREADABLE`);
        }
      }
      untrackedContentSha256 = computeSha256Hex(pairs.join('\n'));
    }
  }

  const isCleanHead =
    worktreeDiffText.length === 0 &&
    stagedDiffText.length === 0 &&
    untrackedFiles.length === 0;
  const treeKind: TreeKind = isCleanHead ? 'clean_head' : 'dirty_worktree';

  const treeHash = computeSha256Hex(
    canonicalizeJson({
      headSha,
      worktreeDiffSha256,
      stagedDiffSha256,
      untrackedContentSha256,
      baselineSeal,
      treeKind,
    }),
  );

  return {
    headSha,
    worktreeDiffSha256,
    stagedDiffSha256,
    untrackedContentSha256,
    untrackedFiles,
    baselineSeal,
    treeKind,
    isCleanHead,
    treeHash,
  };
}

function parseReceiptRecord(raw: unknown): VerifyReceiptRecord | null {
  if (!isRecord(raw)) return null;
  if (getNumber(raw, 'schemaVersion') !== 1) return null;
  if (getBoolean(raw, 'passed') !== true) return null;

  const treeKindRaw = getString(raw, 'treeKind');
  if (treeKindRaw !== 'clean_head' && treeKindRaw !== 'dirty_worktree') return null;

  const tierRaw = getString(raw, 'tier');
  if (tierRaw !== 'check' && tierRaw !== 'full') return null;

  const treeHash = getString(raw, 'treeHash');
  const headSha = getString(raw, 'headSha');
  const baselineSeal = getString(raw, 'baselineSeal');
  const verifiedAt = getString(raw, 'verifiedAt');
  if (!treeHash || !headSha || !baselineSeal || !verifiedAt) return null;

  return {
    schemaVersion: 1,
    treeKind: treeKindRaw,
    tier: tierRaw,
    treeHash,
    headSha,
    baselineSeal,
    passed: true,
    healthOverall: getNumber(raw, 'healthOverall') ?? 0,
    eslintWarnings: getNumber(raw, 'eslintWarnings') ?? 0,
    baselineWarnings: getNumber(raw, 'baselineWarnings') ?? 0,
    diffViolations: getNumber(raw, 'diffViolations') ?? 0,
    verifiedAt,
  };
}

async function readReceiptStore(repoPath: string): Promise<VerifyReceiptStore> {
  const cacheDir = await resolveRepoCacheDir(repoPath);
  const filePath = path.join(cacheDir, 'verify-receipt.json');
  if (!(await pathExists(filePath))) return { schemaVersion: 1 };
  try {
    const parsed = parseJsonUnknown(await fs.readFile(filePath, 'utf8'));
    if (!isRecord(parsed) || getNumber(parsed, 'schemaVersion') !== 1) {
      return { schemaVersion: 1 };
    }
    const cleanHead = parseReceiptRecord(parsed['cleanHead']) ?? undefined;
    const dirtyWorktree = parseReceiptRecord(parsed['dirtyWorktree']) ?? undefined;
    return {
      schemaVersion: 1,
      ...(cleanHead ? { cleanHead } : {}),
      ...(dirtyWorktree ? { dirtyWorktree } : {}),
    };
  } catch {
    return { schemaVersion: 1 };
  }
}

export async function readMatchingReceipt(
  repoPath: string,
  treeState: WorkspaceTreeState,
  opts: { requireCleanHead: boolean; requireFullTier: boolean },
): Promise<VerifyReceiptRecord | null> {
  if (opts.requireCleanHead && !treeState.isCleanHead) {
    return null;
  }
  const store = await readReceiptStore(repoPath);
  const candidate = opts.requireCleanHead
    ? store.cleanHead
    : treeState.isCleanHead
      ? store.cleanHead
      : store.dirtyWorktree;
  if (!candidate) return null;
  if (candidate.treeHash !== treeState.treeHash) return null;
  if (candidate.baselineSeal !== treeState.baselineSeal) return null;
  if (opts.requireFullTier && candidate.tier !== 'full') return null;
  if (opts.requireCleanHead && candidate.treeKind !== 'clean_head') return null;
  return candidate;
}

export async function readCleanReceiptForCommit(
  rawRepoPath: string,
  commitSha: string,
  baselineSeal: string,
): Promise<VerifyReceiptRecord | null> {
  const cleanSha = commitSha.trim();
  if (!cleanSha) return null;
  const store = await readReceiptStore(path.resolve(rawRepoPath));
  const candidate = store.cleanHead;
  if (!candidate) return null;
  if (candidate.treeKind !== 'clean_head') return null;
  if (candidate.headSha !== cleanSha) return null;
  if (candidate.baselineSeal !== baselineSeal) return null;

  const emptySha = computeSha256Hex('');
  const expectedTreeHash = computeSha256Hex(
    canonicalizeJson({
      headSha: cleanSha,
      worktreeDiffSha256: emptySha,
      stagedDiffSha256: emptySha,
      untrackedContentSha256: emptySha,
      baselineSeal,
      treeKind: 'clean_head',
    }),
  );
  if (candidate.treeHash !== expectedTreeHash) return null;
  return candidate;
}

export async function writeVerifyReceipt(
  repoPath: string,
  record: VerifyReceiptRecord,
): Promise<string> {
  const store = await readReceiptStore(repoPath);
  const updated: VerifyReceiptStore = {
    schemaVersion: 1,
    ...(store.cleanHead ? { cleanHead: store.cleanHead } : {}),
    ...(store.dirtyWorktree ? { dirtyWorktree: store.dirtyWorktree } : {}),
  };
  const cacheDir = await resolveRepoCacheDir(repoPath);
  const filePath = path.join(cacheDir, 'verify-receipt.json');
  if (record.treeKind === 'clean_head') {
    const existing = updated.cleanHead;
    if (
      existing &&
      existing.tier === 'full' &&
      record.tier === 'check' &&
      existing.treeHash === record.treeHash &&
      existing.baselineSeal === record.baselineSeal
    ) {
      return filePath;
    }
    updated.cleanHead = record;
  } else {
    const existing = updated.dirtyWorktree;
    if (
      existing &&
      existing.tier === 'full' &&
      record.tier === 'check' &&
      existing.treeHash === record.treeHash &&
      existing.baselineSeal === record.baselineSeal
    ) {
      return filePath;
    }
    updated.dirtyWorktree = record;
  }

  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, `${JSON.stringify(updated, null, 2)}\n`, 'utf8');
  return filePath;
}
