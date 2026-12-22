import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { computeSha256Hex } from './fsWalk';

export function resolveCrucibleCacheRoot(): string {
  const override = process.env['ALCHM_CACHE_DIR'];
  if (override && override.trim()) {
    return path.resolve(override.trim());
  }
  const xdgCache = process.env['XDG_CACHE_HOME'];
  if (xdgCache && xdgCache.trim()) {
    return path.join(path.resolve(xdgCache.trim()), 'alchm', 'crucible');
  }
  return path.join(os.homedir(), '.cache', 'alchm', 'crucible');
}

export function resolveCrucibleConfigDir(): string {
  const override = process.env['ALCHM_CONFIG_DIR'];
  if (override && override.trim()) {
    return path.resolve(override.trim());
  }
  const xdgConfig = process.env['XDG_CONFIG_HOME'];
  if (xdgConfig && xdgConfig.trim()) {
    return path.join(path.resolve(xdgConfig.trim()), 'alchm');
  }
  return path.join(os.homedir(), '.config', 'alchm');
}

export async function resolveRepoCacheDir(rawRepoPath: string): Promise<string> {
  const absRepo = path.resolve(rawRepoPath);
  const realRepo = await fs.realpath(absRepo).catch(() => absRepo);
  const rawSlug = path.basename(realRepo).replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 32) || 'repo';
  const hash = computeSha256Hex(realRepo).slice(0, 20);
  const folderName = `${rawSlug}-${hash}`;

  const primaryDir = path.join(resolveCrucibleCacheRoot(), folderName);
  try {
    await fs.mkdir(primaryDir, { recursive: true });
    return primaryDir;
  } catch {
    const fallbackDir = path.join(os.tmpdir(), 'alchm-crucible-cache', folderName);
    await fs.mkdir(fallbackDir, { recursive: true });
    return fallbackDir;
  }
}
