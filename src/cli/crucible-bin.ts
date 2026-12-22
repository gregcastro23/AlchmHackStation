#!/usr/bin/env node
/**
 * @alchm/crucible — Standalone Node 22+ & Bun CLI Entrypoint
 *
 * Bare `crucible` / `npx @alchm/crucible` runs a zero-footprint read-only
 * diagnostic scan leaving `git status` untouched (exit 0).
 */

import { runCrucibleCommand } from './commands/crucible';
import { CRUCIBLE_PUBLIC_VERSION } from '../crucible/diagnose';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const first = args[0]?.toLowerCase();

  if (first === '--version' || first === '-v' || first === 'version') {
    console.log(`@alchm/crucible v${CRUCIBLE_PUBLIC_VERSION}`);
    return;
  }

  if (first === '--help' || first === '-h' || first === 'help') {
    await runCrucibleCommand(['help']);
    return;
  }

  if (!first || first.startsWith('-')) {
    await runCrucibleCommand(['scan', ...args]);
    return;
  }

  await runCrucibleCommand(args);
}

main().catch((err: unknown) => {
  const msg = err instanceof Error ? err.message : String(err);
  console.error(`[ALCHM CRUCIBLE ERROR] ${msg}`);
  process.exit(1);
});
