import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathExists, runSubprocess } from './fsWalk';

export interface PrepareWorktreeOptions {
  repoPath: string;
  taskSlug: string;
  baseRef?: string;
  symlinkNodeModules?: boolean;
  workRoot?: string;
}

export interface PreparedWorktree {
  worktreePath: string;
  branchName: string;
  baseRef: string;
  nodeModulesSymlinked: boolean;
  huskyCopied: boolean;
}

export async function prepareIsolatedWorktree(
  options: PrepareWorktreeOptions,
): Promise<PreparedWorktree> {
  const repoPath = path.resolve(options.repoPath);
  const repoName = path.basename(repoPath);
  const safeSlug = options.taskSlug.replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  if (!safeSlug) {
    throw new Error('taskSlug must contain at least one alphanumeric character.');
  }

  const baseRoot = options.workRoot ?? path.join(os.homedir(), 'alchm-work');
  const worktreePath = path.join(baseRoot, repoName, safeSlug);
  const branchName = `crucible/${safeSlug}`;
  const baseRef = options.baseRef ?? 'HEAD';

  await fs.mkdir(path.dirname(worktreePath), { recursive: true });

  const addRes = await runSubprocess(
    'git',
    ['worktree', 'add', worktreePath, '-b', branchName, baseRef],
    { cwd: repoPath, timeoutMs: 20_000 },
  );
  if (addRes.exitCode !== 0) {
    throw new Error(`git worktree add failed: ${addRes.stderr.trim() || addRes.stdout.trim()}`);
  }

  let nodeModulesSymlinked = false;
  if (options.symlinkNodeModules !== false) {
    const srcNodeModules = path.join(repoPath, 'node_modules');
    const dstNodeModules = path.join(worktreePath, 'node_modules');
    if ((await pathExists(srcNodeModules)) && !(await pathExists(dstNodeModules))) {
      await fs.symlink(srcNodeModules, dstNodeModules, 'dir');
      nodeModulesSymlinked = true;
    }
  }

  let huskyCopied = false;
  const srcHusky = path.join(repoPath, '.husky', '_');
  const dstHusky = path.join(worktreePath, '.husky', '_');
  if (await pathExists(srcHusky)) {
    await fs.mkdir(dstHusky, { recursive: true });
    for (const file of ['h', '.gitignore', 'pre-commit']) {
      const from = path.join(srcHusky, file);
      if (await pathExists(from)) {
        await fs.copyFile(from, path.join(dstHusky, file));
        huskyCopied = true;
      }
    }
  }

  return {
    worktreePath,
    branchName,
    baseRef,
    nodeModulesSymlinked,
    huskyCopied,
  };
}

export interface TeardownWorktreeOptions {
  repoPath: string;
  worktreePath: string;
  deleteBranch?: boolean;
  branchName?: string;
}

export async function teardownIsolatedWorktree(
  options: TeardownWorktreeOptions,
): Promise<{ removed: boolean; unlinkedNodeModules: boolean; branchDeleted: boolean }> {
  const repoPath = path.resolve(options.repoPath);
  const worktreePath = path.resolve(options.worktreePath);

  let unlinkedNodeModules = false;
  // IMPORTANT: never include a trailing slash when unlinking a symlinked directory!
  const nmPath = path.join(worktreePath, 'node_modules');
  try {
    const stat = await fs.lstat(nmPath);
    if (stat.isSymbolicLink()) {
      await fs.unlink(nmPath);
      unlinkedNodeModules = true;
    }
  } catch {
    // node_modules not present
  }

  const removeRes = await runSubprocess(
    'git',
    ['worktree', 'remove', '--force', worktreePath],
    { cwd: repoPath, timeoutMs: 20_000 },
  );

  let branchDeleted = false;
  if (options.deleteBranch && options.branchName) {
    const brRes = await runSubprocess('git', ['branch', '-D', options.branchName], {
      cwd: repoPath,
      timeoutMs: 10_000,
    });
    branchDeleted = brRes.exitCode === 0;
  }

  return {
    removed: removeRes.exitCode === 0,
    unlinkedNodeModules,
    branchDeleted,
  };
}
