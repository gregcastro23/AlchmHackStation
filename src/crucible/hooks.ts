import fs from 'node:fs/promises';
import path from 'node:path';
import { pathExists, runSubprocess } from './fsWalk';

export const CRUCIBLE_HOOK_MARKER = '# managed-by: alchm-crucible';

export function renderPrePushHookScript(): string {
  return `#!/usr/bin/env sh
${CRUCIBLE_HOOK_MARKER}
# Ensure non-interactive git clients (IDE UI, Codex, Antigravity, Husky) find bun & global alchm.
export PATH="$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

REPO_ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
HOOK_DIR="$(dirname "$0")"

if [ -x "$HOOK_DIR/pre-push.legacy" ]; then
  "$HOOK_DIR/pre-push.legacy" "$@" || exit $?
fi

if command -v alchm >/dev/null 2>&1; then
  ALCHM_AGENT=1 alchm verify --pre-push --agent --repo "$REPO_ROOT"
  exit $?
fi

if [ -f "$REPO_ROOT/bin/alchm.ts" ] && command -v bun >/dev/null 2>&1; then
  ALCHM_AGENT=1 bun "$REPO_ROOT/bin/alchm.ts" verify --pre-push --agent --repo "$REPO_ROOT"
  exit $?
fi

echo "alchm CLI not found on PATH ($PATH); run 'bun link' in AlchmHackStation." >&2
exit 1
`;
}

export interface HookInstallResult {
  hookPath: string;
  legacyBackupPath: string | null;
  installed: boolean;
  pathExportPresent: boolean;
}

export interface HookStatusResult {
  hookPath: string;
  exists: boolean;
  managedByCrucible: boolean;
  executable: boolean;
  pathExportPresent: boolean;
  legacyBackupExists: boolean;
}

async function resolveGitHooksDir(repoPath: string): Promise<string> {
  const res = await runSubprocess(
    'git',
    ['rev-parse', '--git-path', 'hooks'],
    { cwd: repoPath, timeoutMs: 4000 },
  );
  if (res.exitCode === 0 && res.stdout.trim()) {
    const raw = res.stdout.trim();
    return path.isAbsolute(raw) ? raw : path.resolve(repoPath, raw);
  }
  return path.join(path.resolve(repoPath), '.git', 'hooks');
}

export async function inspectCrucibleHooks(rawRepoPath: string): Promise<HookStatusResult> {
  const repoPath = path.resolve(rawRepoPath);
  const hooksDir = await resolveGitHooksDir(repoPath);
  const hookPath = path.join(hooksDir, 'pre-push');
  const legacyBackupPath = path.join(hooksDir, 'pre-push.legacy');
  const legacyBackupExists = await pathExists(legacyBackupPath);

  if (!(await pathExists(hookPath))) {
    return {
      hookPath,
      exists: false,
      managedByCrucible: false,
      executable: false,
      pathExportPresent: false,
      legacyBackupExists,
    };
  }

  let content = '';
  let executable = false;
  try {
    content = await fs.readFile(hookPath, 'utf8');
    const stat = await fs.stat(hookPath);
    executable = (stat.mode & 0o111) !== 0;
  } catch {
    // Unreadable hook
  }

  return {
    hookPath,
    exists: true,
    managedByCrucible: content.includes(CRUCIBLE_HOOK_MARKER),
    executable,
    pathExportPresent: content.includes('$HOME/.bun/bin'),
    legacyBackupExists,
  };
}

export async function installCrucibleHooks(rawRepoPath: string): Promise<HookInstallResult> {
  const repoPath = path.resolve(rawRepoPath);
  const hooksDir = await resolveGitHooksDir(repoPath);
  const hookPath = path.join(hooksDir, 'pre-push');
  const legacyBackupPath = path.join(hooksDir, 'pre-push.legacy');

  await fs.mkdir(hooksDir, { recursive: true });

  let backedUp: string | null = null;
  if (await pathExists(hookPath)) {
    const existing = await fs.readFile(hookPath, 'utf8').catch(() => '');
    if (!existing.includes(CRUCIBLE_HOOK_MARKER) && !(await pathExists(legacyBackupPath))) {
      await fs.copyFile(hookPath, legacyBackupPath);
      await fs.chmod(legacyBackupPath, 0o755);
      backedUp = legacyBackupPath;
    }
  }

  const script = renderPrePushHookScript();
  await fs.writeFile(hookPath, script, 'utf8');
  await fs.chmod(hookPath, 0o755);

  return {
    hookPath,
    legacyBackupPath: backedUp,
    installed: true,
    pathExportPresent: script.includes('$HOME/.bun/bin'),
  };
}
