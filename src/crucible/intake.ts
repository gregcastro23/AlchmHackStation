import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import type {
  GhostFileCandidate,
  IntakeSnapshot,
  PortListenerInfo,
  StackDiscovery,
  WorktreeEntry,
} from './types';
import {
  detectDatalessFiles,
  getString,
  isRecord,
  parseJsonUnknown,
  pathExists,
  runSubprocess,
  walkRepoFiles,
} from './fsWalk';

export const DEFAULT_PROBE_PORTS = [3000, 5173, 5175, 8080, 8899];

const SOURCE_ROOT_PREFIXES = [
  'src/',
  'scripts/',
  'app/',
  'packages/',
  'crates/',
  'backend/',
  'bin/',
];

const SOURCE_EXT_RE = /\.(?:ts|tsx|js|jsx|mjs|cjs|rs|py)$/i;

export interface IntakeOptions {
  cleanPorts?: boolean;
  ports?: number[];
}

function isInsideDesktop(targetPath: string): boolean {
  const desktopRoot = path.join(os.homedir(), 'Desktop');
  const resolved = path.resolve(targetPath);
  return resolved === desktopRoot || resolved.startsWith(desktopRoot + path.sep);
}

async function probePort(port: number, clean: boolean): Promise<PortListenerInfo> {
  const proc = await runSubprocess('lsof', ['-ti', `:${port}`], {
    cwd: os.tmpdir(),
    timeoutMs: 4000,
  });

  const pids =
    proc.exitCode === 0
      ? proc.stdout
          .split('\n')
          .map((line) => Number.parseInt(line.trim(), 10))
          .filter((num) => Number.isInteger(num) && num > 0)
      : [];

  let killed = false;
  if (clean && pids.length > 0) {
    for (const pid of pids) {
      try {
        process.kill(pid, 'SIGKILL');
        killed = true;
      } catch {
        // Process already exited
      }
    }
  }

  return {
    port,
    pids,
    occupied: pids.length > 0 && !killed,
    killed,
  };
}

function parseWorktreeList(porcelain: string): WorktreeEntry[] {
  const entries: WorktreeEntry[] = [];
  const blocks = porcelain
    .split(/\n\s*\n/)
    .map((b) => b.trim())
    .filter(Boolean);

  for (let i = 0; i < blocks.length; i += 1) {
    const lines = blocks[i].split('\n');
    let wtPath = '';
    let head = '';
    let branch = 'detached';
    for (const line of lines) {
      if (line.startsWith('worktree ')) wtPath = line.slice('worktree '.length).trim();
      else if (line.startsWith('HEAD ')) head = line.slice('HEAD '.length).trim();
      else if (line.startsWith('branch ')) {
        branch = line.slice('branch '.length).trim().replace(/^refs\/heads\//, '');
      }
    }
    if (!wtPath) continue;
    entries.push({
      path: wtPath,
      head,
      branch,
      isMain: i === 0,
      isOutsideDesktop: !isInsideDesktop(wtPath),
    });
  }
  return entries;
}

async function resolveDefaultBaseRef(gitRoot: string): Promise<string> {
  // Prefer remote default branch symlink (refs/remotes/origin/HEAD) first
  const symRes = await runSubprocess(
    'git',
    ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'],
    { cwd: gitRoot, timeoutMs: 3000 },
  );
  if (symRes.exitCode === 0) {
    const symRef = symRes.stdout.trim();
    if (symRef) {
      const checkRes = await runSubprocess('git', ['rev-parse', '--verify', '--quiet', symRef], {
        cwd: gitRoot,
        timeoutMs: 3000,
      });
      if (checkRes.exitCode === 0) return symRef;
    }
  }

  const candidates = ['origin/main', 'origin/master', 'main', 'master', 'HEAD'];
  for (const ref of candidates) {
    const res = await runSubprocess('git', ['rev-parse', '--verify', '--quiet', ref], {
      cwd: gitRoot,
      timeoutMs: 3000,
    });
    if (res.exitCode === 0) return ref;
  }
  return 'HEAD';
}

export interface RepoIdentity {
  repoPath: string;
  gitRoot: string | null;
  primaryRepoRoot: string | null;
  repoName: string;
  branch: string;
  defaultBaseRef: string;
  canonicalBaseBranch: string;
  headSha: string;
  isLinkedWorktree: boolean;
}

export async function resolveRepoIdentity(rawRepoPath: string): Promise<RepoIdentity> {
  const repoPath = path.resolve(rawRepoPath);
  const gitRootRes = await runSubprocess('git', ['rev-parse', '--show-toplevel'], {
    cwd: repoPath,
    timeoutMs: 4000,
  });
  const gitRoot = gitRootRes.exitCode === 0 ? path.resolve(gitRootRes.stdout.trim()) : null;

  if (!gitRoot) {
    return {
      repoPath,
      gitRoot: null,
      primaryRepoRoot: null,
      repoName: path.basename(repoPath),
      branch: 'no-git',
      defaultBaseRef: 'HEAD',
      canonicalBaseBranch: 'no-git',
      headSha: '0000000000000000000000000000000000000000',
      isLinkedWorktree: false,
    };
  }

  const [branchRes, headRes, baseRef, remoteUrlRes, absCommonRes] = await Promise.all([
    runSubprocess('git', ['branch', '--show-current'], { cwd: gitRoot, timeoutMs: 3000 }),
    runSubprocess('git', ['rev-parse', 'HEAD'], { cwd: gitRoot, timeoutMs: 3000 }),
    resolveDefaultBaseRef(gitRoot),
    runSubprocess('git', ['config', '--get', 'remote.origin.url'], { cwd: gitRoot, timeoutMs: 3000 }),
    runSubprocess('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: gitRoot,
      timeoutMs: 3000,
    }),
  ]);

  let rawCommonDir = absCommonRes.exitCode === 0 ? absCommonRes.stdout.trim() : '';
  if (!rawCommonDir) {
    const fallbackRes = await runSubprocess('git', ['rev-parse', '--git-common-dir'], {
      cwd: gitRoot,
      timeoutMs: 3000,
    });
    if (fallbackRes.exitCode === 0) rawCommonDir = fallbackRes.stdout.trim();
  }

  let primaryRepoRoot: string | null = gitRoot;
  let fallbackCommonRepoName: string | null = null;
  let isLinkedWorktree = false;

  if (rawCommonDir) {
    const absCommon = path.resolve(gitRoot, rawCommonDir);
    const realCommon = await fs.realpath(absCommon).catch(() => absCommon);
    const realGitRoot = await fs.realpath(gitRoot).catch(() => gitRoot);
    if (path.basename(realCommon) === '.git') {
      primaryRepoRoot = path.dirname(realCommon);
      fallbackCommonRepoName = path.basename(primaryRepoRoot);
    } else {
      primaryRepoRoot = gitRoot;
      fallbackCommonRepoName = path.basename(realCommon).replace(/\.git$/i, '');
    }
    isLinkedWorktree = primaryRepoRoot !== null && realGitRoot !== primaryRepoRoot;
  }

  const branch = branchRes.exitCode === 0 ? branchRes.stdout.trim() || 'HEAD' : 'detached';
  const headSha =
    headRes.exitCode === 0
      ? headRes.stdout.trim()
      : '0000000000000000000000000000000000000000';
  const canonicalBaseBranch =
    baseRef !== 'HEAD' ? baseRef.replace(/^origin\//, '') : branch;
  const remoteSlug =
    remoteUrlRes.exitCode === 0 ? extractRemoteRepoSlug(remoteUrlRes.stdout) : null;
  const repoName = remoteSlug ?? fallbackCommonRepoName ?? path.basename(repoPath);

  return {
    repoPath,
    gitRoot,
    primaryRepoRoot,
    repoName,
    branch,
    defaultBaseRef: baseRef,
    canonicalBaseBranch,
    headSha,
    isLinkedWorktree,
  };
}

async function detectGhostCandidates(
  gitRoot: string,
  untrackedFiles: readonly string[],
  onDesktop: boolean,
): Promise<GhostFileCandidate[]> {
  const candidates: GhostFileCandidate[] = [];
  const seen = new Set<string>();

  for (const rel of untrackedFiles) {
    if (/\s2(?:\.[^./]+)?$/.test(rel)) {
      candidates.push({ file: rel, reason: 'finder_duplicate_suffix' });
      seen.add(rel);
    }
  }

  // Only probe git history for untracked files on Desktop (capped to 40 for speed).
  if (!onDesktop) return candidates;
  const toCheck = untrackedFiles.filter((f) => !seen.has(f)).slice(0, 40);

  for (const rel of toCheck) {
    const absPath = path.join(gitRoot, rel);
    const logRes = await runSubprocess(
      'git',
      ['--no-optional-locks', 'log', '-n', '5', '--all', '--raw', '--format=%H', '--', rel],
      { cwd: gitRoot, timeoutMs: 4000 },
    );
    if (logRes.exitCode !== 0 || !logRes.stdout.trim()) continue;

    let deletedCommit: string | undefined;
    let deletedBlob: string | undefined;
    let currentCommit = '';
    const historyBlobs = new Map<string, string>();

    for (const line of logRes.stdout.split('\n')) {
      const trimmed = line.trim();
      if (/^[0-9a-f]{40}$/.test(trimmed)) {
        currentCommit = trimmed;
        continue;
      }
      if (trimmed.startsWith(':')) {
        const parts = trimmed.split(/\s+/);
        if (parts.length >= 5) {
          const oldBlob = parts[2];
          const status = parts[4];
          if (status.startsWith('D') && oldBlob && !/^0+$/.test(oldBlob)) {
            deletedCommit = currentCommit;
            deletedBlob = oldBlob;
            historyBlobs.set(oldBlob, currentCommit);
          } else if (oldBlob && !/^0+$/.test(oldBlob)) {
            historyBlobs.set(oldBlob, currentCommit);
          }
          const newBlob = parts[3];
          if (newBlob && !/^0+$/.test(newBlob)) {
            historyBlobs.set(newBlob, currentCommit);
          }
        }
      }
    }

    if (!deletedCommit) continue;

    const hashRes = await runSubprocess('git', ['hash-object', absPath], {
      cwd: gitRoot,
      timeoutMs: 3000,
    });
    const localBlob = hashRes.exitCode === 0 ? hashRes.stdout.trim() : '';

    let matchedExactBlob: string | undefined;
    let matchedExactCommit: string | undefined;
    if (localBlob) {
      for (const [blob, commit] of historyBlobs.entries()) {
        if (localBlob.startsWith(blob) || blob.startsWith(localBlob.slice(0, 7))) {
          matchedExactBlob = blob;
          matchedExactCommit = commit;
          break;
        }
      }
    }

    if (matchedExactBlob && matchedExactCommit) {
      candidates.push({
        file: rel,
        reason: 'deleted_git_history_exact_blob',
        matchedCommit: matchedExactCommit,
        matchedBlob: matchedExactBlob,
        localBlob,
      });
    } else {
      candidates.push({
        file: rel,
        reason: 'deleted_git_history_path',
        matchedCommit: deletedCommit,
        matchedBlob: deletedBlob,
        localBlob: localBlob || undefined,
      });
    }
  }

  return candidates;
}

async function discoverStack(repoPath: string, datalessSet: ReadonlySet<string>): Promise<StackDiscovery> {
  const pkgPath = path.join(repoPath, 'package.json');
  const hasPackageJson = await pathExists(pkgPath);
  const hasNodeModules =
    (await pathExists(path.join(repoPath, 'node_modules'))) ||
    (await pathExists(path.join(repoPath, '.pnp.cjs')));
  let hasDeclaredDependencies = false;
  let packageHasEslintConfig = false;
  let packageName: string | null = null;
  const depNames = new Set<string>();
  const verificationScripts: Record<string, string> = {};

  if (hasPackageJson && !datalessSet.has('package.json')) {
    try {
      const parsed = parseJsonUnknown(await fs.readFile(pkgPath, 'utf8'));
      if (isRecord(parsed)) {
        packageName = getString(parsed, 'name');
        packageHasEslintConfig = isRecord(parsed['eslintConfig']);
        for (const section of ['dependencies', 'devDependencies']) {
          const sec = parsed[section];
          if (isRecord(sec)) {
            for (const key of Object.keys(sec)) {
              depNames.add(key);
            }
          }
        }
        hasDeclaredDependencies = depNames.size > 0;
        const scripts = parsed['scripts'];
        if (isRecord(scripts)) {
          for (const [key, val] of Object.entries(scripts)) {
            if (
              typeof val === 'string' &&
              /(?:test|lint|build|typecheck|check|verify|audit|crucible|preflight)/i.test(key)
            ) {
              verificationScripts[key] = val;
            }
          }
        }
      }
    } catch {
      // Ignore malformed package.json
    }
  }

  const lockfiles: string[] = [];
  for (const lf of ['bun.lock', 'bun.lockb', 'pnpm-lock.yaml', 'package-lock.json', 'yarn.lock']) {
    if (await pathExists(path.join(repoPath, lf))) lockfiles.push(lf);
  }
  const packageManager: StackDiscovery['packageManager'] =
    lockfiles.includes('bun.lock') || lockfiles.includes('bun.lockb')
      ? 'bun'
      : lockfiles.includes('pnpm-lock.yaml')
        ? 'pnpm'
        : lockfiles.includes('yarn.lock')
          ? 'yarn'
          : lockfiles.includes('package-lock.json')
            ? 'npm'
            : 'unknown';

  const tsconfigFiles: string[] = [];
  const tsconfigReferences: string[] = [];
  for (const name of ['tsconfig.json', 'tsconfig.app.json', 'tsconfig.node.json']) {
    const full = path.join(repoPath, name);
    if (!(await pathExists(full))) continue;
    tsconfigFiles.push(name);
    if (name === 'tsconfig.json' && !datalessSet.has(name)) {
      try {
        const rawText = await fs.readFile(full, 'utf8');
        const parsedResult = ts.parseConfigFileTextToJson(name, rawText);
        const parsed: unknown = parsedResult.config;
        if (isRecord(parsed) && Array.isArray(parsed['references'])) {
          for (const ref of parsed['references']) {
            if (!isRecord(ref)) continue;
            const refPath = getString(ref, 'path');
            if (!refPath) continue;
            const cleanRef = refPath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
            const absRef = path.join(repoPath, cleanRef);
            const nestedCfg = path.join(absRef, 'tsconfig.json');
            let isDir = false;
            try {
              isDir = (await fs.stat(absRef)).isDirectory();
            } catch {
              isDir = false;
            }
            if (isDir && (await pathExists(nestedCfg))) {
              tsconfigReferences.push(`${cleanRef}/tsconfig.json`);
            } else {
              tsconfigReferences.push(refPath);
            }
          }
        }
      } catch {
        // Ignore unparseable tsconfig.json
      }
    }
  }

  const eslintConfigs: string[] = [];
  for (const name of [
    'eslint.config.js',
    'eslint.config.mjs',
    'eslint.config.cjs',
    'eslint.config.ts',
    '.eslintrc',
    '.eslintrc.js',
    '.eslintrc.cjs',
    '.eslintrc.json',
    '.eslintrc.yml',
    '.eslintrc.yaml',
  ]) {
    if (await pathExists(path.join(repoPath, name))) eslintConfigs.push(name);
  }
  if (packageHasEslintConfig) eslintConfigs.push('package.json#eslintConfig');

  const biomeConfigs: string[] = [];
  for (const name of ['biome.json', 'biome.jsonc']) {
    if (await pathExists(path.join(repoPath, name))) biomeConfigs.push(name);
  }
  const oxlintConfigs: string[] = [];
  for (const name of ['.oxlintrc.json', 'oxlint.json']) {
    if (await pathExists(path.join(repoPath, name))) oxlintConfigs.push(name);
  }

  const linterKind: StackDiscovery['linterKind'] =
    eslintConfigs.length > 0
      ? 'eslint'
      : biomeConfigs.length > 0 || depNames.has('@biomejs/biome')
        ? 'biome'
        : oxlintConfigs.length > 0 || depNames.has('oxlint')
          ? 'oxlint'
          : 'none';
  const linterConfigs = [...eslintConfigs, ...biomeConfigs, ...oxlintConfigs];

  const hasCargoToml = await pathExists(path.join(repoPath, 'Cargo.toml'));
  const hasPyprojectToml = await pathExists(path.join(repoPath, 'pyproject.toml'));

  const frameworkLabel = depNames.has('next')
    ? 'Next.js'
    : depNames.has('astro')
      ? 'Astro'
      : depNames.has('vite')
        ? 'Vite'
        : depNames.has('hono')
          ? 'Hono'
          : depNames.has('fastify')
            ? 'Fastify'
            : depNames.has('express')
              ? 'Express'
              : hasCargoToml
                ? 'Rust / Cargo'
                : hasPyprojectToml
                  ? 'Python'
                  : hasPackageJson
                    ? 'Node.js'
                    : 'Polyglot';

  const allRepoFiles = await walkRepoFiles(repoPath, { datalessSet, maxFiles: 15_000 });
  const totalRepoFiles = allRepoFiles.length;

  const migrationDirs: string[] = [];
  for (const candidate of ['database/init', 'migrations', 'prisma/migrations', 'supabase/migrations']) {
    if (await pathExists(path.join(repoPath, candidate))) migrationDirs.push(candidate);
  }

  const htmlFiles = await walkRepoFiles(repoPath, {
    extensions: new Set(['.html']),
    datalessSet,
    maxFiles: 200,
  });
  const viteHtmlEntries = htmlFiles.filter(
    (f) => !f.startsWith('public/') && !f.startsWith('docs/'),
  );

  let nextRouteCount = 0;
  let nextPageCount = 0;
  for (const appRoot of ['src/app', 'app']) {
    if (!(await pathExists(path.join(repoPath, appRoot)))) continue;
    const files = await walkRepoFiles(repoPath, {
      subDirs: [appRoot],
      extensions: new Set(['.ts', '.tsx', '.js', '.jsx']),
      datalessSet,
      maxFiles: 5000,
    });
    for (const file of files) {
      const base = path.basename(file);
      if (/^route\.(?:ts|tsx|js|jsx)$/.test(base)) nextRouteCount += 1;
      if (/^page\.(?:ts|tsx|js|jsx)$/.test(base)) nextPageCount += 1;
    }
  }

  return {
    packageManager,
    hasPackageJson,
    hasNodeModules,
    hasDeclaredDependencies,
    packageName,
    lockfiles,
    tsconfigFiles,
    tsconfigReferences,
    eslintConfigs,
    linterKind,
    linterConfigs,
    frameworkLabel,
    totalRepoFiles,
    hasCargoToml,
    hasPyprojectToml,
    migrationDirs,
    nextRouteCount,
    nextPageCount,
    viteHtmlEntries,
    verificationScripts,
  };
}

export function extractRemoteRepoSlug(remoteUrl: string): string | null {
  const trimmed = remoteUrl.trim().replace(/\/+$/, '');
  if (!trimmed) return null;
  const withoutGit = trimmed.replace(/\.git$/i, '').replace(/\/+$/, '');
  const parts = withoutGit.split(/[/:]/).filter(Boolean);
  const slug = parts[parts.length - 1];
  return slug && slug.length > 0 ? slug : null;
}

export async function inspectCodebase(
  rawRepoPath: string,
  options: IntakeOptions = {},
): Promise<IntakeSnapshot> {
  const repoPath = path.resolve(rawRepoPath);
  const onDesktop = isInsideDesktop(repoPath);

  const [datalessSet, ports, identity] = await Promise.all([
    detectDatalessFiles(repoPath),
    Promise.all((options.ports ?? DEFAULT_PROBE_PORTS).map((p) => probePort(p, Boolean(options.cleanPorts)))),
    resolveRepoIdentity(repoPath),
  ]);

  const {
    gitRoot,
    primaryRepoRoot,
    repoName,
    branch,
    canonicalBaseBranch,
    defaultBaseRef,
    headSha,
    isLinkedWorktree,
  } = identity;
  const stack = await discoverStack(repoPath, datalessSet);

  let worktrees: WorktreeEntry[] = [];
  const dirtyTrackedFiles: string[] = [];
  const allUntracked: string[] = [];

  if (gitRoot) {
    const [wtRes, statusRes] = await Promise.all([
      runSubprocess('git', ['worktree', 'list', '--porcelain'], { cwd: gitRoot, timeoutMs: 4000 }),
      runSubprocess('git', ['--no-optional-locks', 'status', '--porcelain=v1', '-uall'], {
        cwd: gitRoot,
        timeoutMs: 8000,
      }),
    ]);

    if (wtRes.exitCode === 0) {
      worktrees = parseWorktreeList(wtRes.stdout);
    }

    if (statusRes.exitCode === 0) {
      for (const rawLine of statusRes.stdout.split('\n')) {
        if (rawLine.length < 4) continue;
        const code = rawLine.slice(0, 2);
        const filePart = rawLine.slice(3).trim();
        const filePath = filePart.includes(' -> ') ? filePart.split(' -> ')[1].trim() : filePart;
        const unquoted = filePath.replace(/^"|"$/g, '');
        if (code === '??') {
          allUntracked.push(unquoted);
        } else {
          dirtyTrackedFiles.push(unquoted);
        }
      }
    }
  }

  const untrackedSourceFiles = allUntracked.filter(
    (file) =>
      SOURCE_ROOT_PREFIXES.some((prefix) => file.startsWith(prefix)) && SOURCE_EXT_RE.test(file),
  );

  const ghostCandidates = gitRoot
    ? await detectGhostCandidates(gitRoot, allUntracked, onDesktop)
    : [];

  return {
    repoPath,
    repoName,
    gitRoot,
    primaryRepoRoot,
    canonicalBaseBranch,
    isLinkedWorktree,
    branch,
    defaultBaseRef,
    headSha,
    isOnDesktop: onDesktop,
    dirtyTrackedFiles: dirtyTrackedFiles.sort(),
    untrackedSourceFiles: untrackedSourceFiles.sort(),
    ghostCandidates,
    datalessFiles: [...datalessSet].sort(),
    worktrees,
    ports,
    stack,
    scannedAt: new Date().toISOString(),
  };
}
