import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

export const MAX_FILE_CONCURRENCY = 8;
export const MAX_SCAN_FILE_BYTES = 2 * 1024 * 1024; // 2 MB cap keeps heap flat on 16 GB RAM
const MAX_SUBPROCESS_BUFFER_BYTES = 8 * 1024 * 1024;

export const EXCLUDED_DIRS: ReadonlySet<string> = new Set([
  'node_modules',
  '.git',
  'dist',
  'dist-ssr',
  '.next',
  '.next_old_trash',
  'target',
  'coverage',
  '.alchm',
  '.jest-cache',
  '.turbo',
  '.vercel',
  '.astro',
  '.claude',
  '.husky',
  'build',
  'out',
  'archive',
  '.worktrees',
  '.storybook-static',
  '.open-next',
  'dist-scripts',
]);

// ---- Runtime type guards (zero `as` casts at boundaries) ----

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function getString(obj: Record<string, unknown>, key: string): string | null {
  const value = obj[key];
  return typeof value === 'string' ? value : null;
}

export function getNumber(obj: Record<string, unknown>, key: string): number | null {
  const value = obj[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function getBoolean(obj: Record<string, unknown>, key: string): boolean | null {
  const value = obj[key];
  return typeof value === 'boolean' ? value : null;
}

export function getStringArray(obj: Record<string, unknown>, key: string): string[] {
  const value = obj[key];
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string');
}

export function parseJsonUnknown(raw: string): unknown {
  return JSON.parse(raw);
}

export function isTestFile(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/');
  return (
    /\.(?:test|spec|stories)\.[cm]?[jt]sx?$/i.test(normalized) ||
    /(?:^|\/)(?:__tests__|__mocks__|tests|test)\//.test(normalized)
  );
}

export function isNonProductionPath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/');
  return (
    isTestFile(normalized) ||
    /(?:^|\/)(?:\.storybook|scripts)\//.test(normalized)
  );
}

export async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const cappedLimit = Math.max(1, Math.min(limit, MAX_FILE_CONCURRENCY));
  const results = new Array<R>(items.length);
  let cursor = 0;

  const runWorker = async (): Promise<void> => {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      results[idx] = await worker(items[idx], idx);
    }
  };

  const workers: Promise<void>[] = [];
  for (let i = 0; i < Math.min(cappedLimit, items.length); i += 1) {
    workers.push(runWorker());
  }
  await Promise.all(workers);
  return results;
}

// ---- Subprocess runner with watchdog timeout ----

export interface SubprocessOptions {
  cwd: string;
  timeoutMs?: number;
  stdin?: string;
  env?: NodeJS.ProcessEnv;
}

export interface SubprocessResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
}

export function runSubprocess(
  command: string,
  args: string[],
  options: SubprocessOptions,
): Promise<SubprocessResult> {
  const startedAt = Date.now();
  const timeoutMs = options.timeoutMs ?? 20_000;

  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let stdoutLen = 0;
    let stderrLen = 0;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];

    const finish = (exitCode: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        exitCode,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        timedOut,
        durationMs: Date.now() - startedAt,
      });
    };

    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: [options.stdin !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      const forceTimer = setTimeout(() => {
        if (!settled) child.kill('SIGKILL');
      }, 1500);
      forceTimer.unref();
    }, timeoutMs);
    timer.unref();

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdoutLen >= MAX_SUBPROCESS_BUFFER_BYTES) return;
      const remaining = MAX_SUBPROCESS_BUFFER_BYTES - stdoutLen;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      stdoutChunks.push(slice);
      stdoutLen += slice.length;
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrLen >= MAX_SUBPROCESS_BUFFER_BYTES) return;
      const remaining = MAX_SUBPROCESS_BUFFER_BYTES - stderrLen;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      stderrChunks.push(slice);
      stderrLen += slice.length;
    });

    child.on('error', (err) => {
      stderrChunks.push(Buffer.from(err.message));
      finish(127);
    });

    child.on('close', (code) => {
      finish(code);
    });

    if (options.stdin !== undefined && child.stdin) {
      child.stdin.write(options.stdin);
      child.stdin.end();
    }
  });
}

// ---- macOS iCloud UF_DATALESS detection & bounded walker ----

export async function detectDatalessFiles(repoPath: string): Promise<Set<string>> {
  const result = new Set<string>();
  if (process.platform !== 'darwin') return result;

  const pruneArgs: string[] = [];
  for (const dir of EXCLUDED_DIRS) {
    if (pruneArgs.length > 0) pruneArgs.push('-o');
    pruneArgs.push('-name', dir);
  }

  const args = [
    repoPath,
    '(',
    ...pruneArgs,
    ')',
    '-prune',
    '-o',
    '-type',
    'f',
    '-flags',
    '+dataless',
    '-print',
  ];

  const proc = await runSubprocess('find', args, { cwd: repoPath, timeoutMs: 5000 });
  if (proc.exitCode === 0 && !proc.timedOut) {
    for (const line of proc.stdout.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      result.add(path.relative(repoPath, trimmed).replace(/\\/g, '/'));
    }
  }
  return result;
}

export interface WalkOptions {
  subDirs?: string[];
  extensions?: ReadonlySet<string>;
  datalessSet?: ReadonlySet<string>;
  maxFiles?: number;
}

const LSTAT_BATCH_SIZE = 512;

async function walkRepoFilesViaGit(
  resolvedRepo: string,
  options: WalkOptions,
  datalessSet: ReadonlySet<string>,
  maxFiles: number,
): Promise<string[] | null> {
  const subDirArgs: string[] = [];
  if (options.subDirs && options.subDirs.length > 0) {
    const existingSubDirs: string[] = [];
    let scanWholeRepo = false;
    for (const sub of options.subDirs) {
      const cleanSub = sub.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
      if (!cleanSub) {
        if (await pathExists(resolvedRepo)) {
          scanWholeRepo = true;
        }
        continue;
      }
      if (await pathExists(path.join(resolvedRepo, cleanSub))) {
        existingSubDirs.push(cleanSub);
      }
    }
    if (!scanWholeRepo) {
      if (existingSubDirs.length === 0) return [];
      subDirArgs.push('--', ...existingSubDirs);
    }
  }

  const lsRes = await runSubprocess(
    'git',
    [
      '--no-optional-locks',
      'ls-files',
      '-z',
      '--cached',
      '--others',
      '--exclude-standard',
      ...subDirArgs,
    ],
    { cwd: resolvedRepo, timeoutMs: 10_000 },
  );
  if (lsRes.exitCode !== 0 || lsRes.timedOut) {
    return null;
  }

  const seen = new Set<string>();
  const candidates: string[] = [];
  for (const rawEntry of lsRes.stdout.split('\0')) {
    const relPath = rawEntry.replace(/\\/g, '/').replace(/\/+$/, '');
    if (!relPath || seen.has(relPath)) continue;
    seen.add(relPath);

    const segments = relPath.split('/');
    if (segments.some((seg) => EXCLUDED_DIRS.has(seg))) continue;
    if (datalessSet.has(relPath)) continue;

    if (options.extensions) {
      const ext = path.extname(relPath).toLowerCase();
      if (!options.extensions.has(ext)) continue;
    }

    candidates.push(relPath);
  }

  candidates.sort((a, b) => a.localeCompare(b));

  const collected: string[] = [];
  for (let offset = 0; offset < candidates.length && collected.length < maxFiles; offset += LSTAT_BATCH_SIZE) {
    const slice = candidates.slice(offset, offset + LSTAT_BATCH_SIZE);
    const validated = await mapWithConcurrency(slice, MAX_FILE_CONCURRENCY, async (relPath) => {
      try {
        const st = await fs.lstat(path.join(resolvedRepo, relPath));
        if (st.isSymbolicLink() || !st.isFile()) return null;
        if (st.size > MAX_SCAN_FILE_BYTES) return null;
        return relPath;
      } catch {
        // Ignore unstaged deleted --cached paths, EACCES, or transient races
        return null;
      }
    });
    for (const relPath of validated) {
      if (collected.length >= maxFiles) break;
      if (relPath !== null) collected.push(relPath);
    }
  }

  return collected;
}

async function walkRepoFilesViaReaddir(
  resolvedRepo: string,
  options: WalkOptions,
  datalessSet: ReadonlySet<string>,
  maxFiles: number,
): Promise<string[]> {
  const collected: string[] = [];
  const roots =
    options.subDirs && options.subDirs.length > 0
      ? options.subDirs.map((sub) => path.join(resolvedRepo, sub))
      : [resolvedRepo];

  const stack: string[] = [];
  for (const root of roots) {
    if (await pathExists(root)) stack.push(root);
  }

  while (stack.length > 0 && collected.length < maxFiles) {
    const currentDir = stack.pop();
    if (!currentDir) continue;

    let entries: import('node:fs').Dirent[];
    try {
      entries = await fs.readdir(currentDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (collected.length >= maxFiles) break;
      if (EXCLUDED_DIRS.has(entry.name)) continue;

      const fullPath = path.join(currentDir, entry.name);
      const relPath = path.relative(resolvedRepo, fullPath).replace(/\\/g, '/');

      if (entry.isSymbolicLink()) continue;

      if (entry.isDirectory()) {
        stack.push(fullPath);
        continue;
      }

      if (!entry.isFile()) continue;
      if (datalessSet.has(relPath)) continue;

      if (options.extensions) {
        const ext = path.extname(entry.name).toLowerCase();
        if (!options.extensions.has(ext)) continue;
      }

      try {
        const stat = await fs.stat(fullPath);
        if (stat.size > MAX_SCAN_FILE_BYTES) continue;
      } catch {
        continue;
      }

      collected.push(relPath);
    }
  }

  collected.sort((a, b) => a.localeCompare(b));
  return collected;
}

export async function walkRepoFiles(repoPath: string, options: WalkOptions = {}): Promise<string[]> {
  const resolvedRepo = path.resolve(repoPath);
  const datalessSet = options.datalessSet ?? (await detectDatalessFiles(resolvedRepo));
  const maxFiles = options.maxFiles ?? 25_000;

  const gitFiles = await walkRepoFilesViaGit(resolvedRepo, options, datalessSet, maxFiles);
  if (gitFiles !== null) return gitFiles;

  return walkRepoFilesViaReaddir(resolvedRepo, options, datalessSet, maxFiles);
}

// ---- Canonical JSON & SHA-256 content sealing ----

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortValue);
  }
  if (isRecord(value)) {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      sorted[key] = sortValue(value[key]);
    }
    return sorted;
  }
  return value;
}

export function canonicalizeJson(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

export function computeSha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

// ---- Secret redaction (extends scripts/check_cli_auth.ts sanitize()) ----

const SOLANA_PUBKEY_RE = /^[1-9A-HJ-NP-Za-km-z]{43,44}$/;
const GIT_SHA_RE = /^[0-9a-f]{40}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export function sanitizeSecrets(value: string, maxLength = 4000): string {
  const scrubbed = value
    .replace(/\b(?:apikey_[A-Za-z0-9_]{16,}|sk-ant-[A-Za-z0-9_-]{8,}|sk-proj-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|whsec_[A-Za-z0-9_-]{12,})\b/g, '[REDACTED]')
    .replace(/\b(?:api[-_]?key|secret|token|bearer|password)\s*[:=]\s*["']?[A-Za-z0-9+/=._-]{8,}["']?/gi, (match) => {
      const sepIdx = match.search(/[:=]/);
      return sepIdx === -1 ? '[REDACTED]' : `${match.slice(0, sepIdx + 1)}[REDACTED]`;
    })
    .replace(/(?<![/A-Za-z0-9_-])[A-Za-z0-9+/_-]{40,}={0,2}(?![/A-Za-z0-9_-])/g, (match) => {
      if (GIT_SHA_RE.test(match) || SHA256_HEX_RE.test(match) || SOLANA_PUBKEY_RE.test(match)) {
        return match;
      }
      if (match.includes('://') || match.includes('/')) return match;
      return '[REDACTED]';
    })
    .trim();
  return scrubbed.length > maxLength ? scrubbed.slice(0, maxLength) : scrubbed;
}
