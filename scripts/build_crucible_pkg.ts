#!/usr/bin/env bun
/**
 * Builds the standalone Node 22+ & Bun publishable `@alchm/crucible` bundle.
 *
 * Output: packages/crucible/dist/cli.mjs
 * Single external dependency: `typescript` (zero React, Vite, Solana, or @anthropic-ai/sdk).
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { runSubprocess } from '../src/crucible/fsWalk';

const repoRoot = path.resolve(import.meta.dirname, '..');
const entryPoint = path.join(repoRoot, 'src', 'cli', 'crucible-bin.ts');
const outFile = path.join(repoRoot, 'packages', 'crucible', 'dist', 'cli.mjs');

await fs.mkdir(path.dirname(outFile), { recursive: true });

const res = await runSubprocess(
  'bun',
  [
    'build',
    entryPoint,
    '--target=node',
    '--format=esm',
    '--external',
    'typescript',
    '--outfile',
    outFile,
  ],
  { cwd: repoRoot, timeoutMs: 30_000 },
);

if (res.exitCode !== 0) {
  console.error('Failed to bundle @alchm/crucible:', res.stderr || res.stdout);
  process.exit(1);
}

let bundled = await fs.readFile(outFile, 'utf8');
// Normalize leading shebang to exactly one `#!/usr/bin/env node`
bundled = bundled.replace(/^(?:#![^\n]*\n)+/, '');
bundled = `#!/usr/bin/env node\n${bundled}`;
await fs.writeFile(outFile, bundled, 'utf8');
await fs.chmod(outFile, 0o755);

// Static Node-compatibility & lean-dependency assertions
const forbiddenChecks: Array<{ label: string; pattern: RegExp }> = [
  { label: 'Bun.* global reference', pattern: /\bBun\.(?:spawn|spawnSync|file|write|hash|env)\b/ },
  { label: 'import.meta.dirname / import.meta.dir', pattern: /\bimport\.meta\.dir(?:name)?\b/ },
  { label: '@anthropic-ai/sdk import', pattern: /@anthropic-ai\/sdk/ },
  { label: '@solana import', pattern: /@solana\// },
  { label: 'react import', pattern: /from\s+["']react["']/ },
];

for (const check of forbiddenChecks) {
  if (check.pattern.test(bundled)) {
    console.error(`Bundle purity check FAILED: found ${check.label} in ${outFile}`);
    process.exit(1);
  }
}

const stat = await fs.stat(outFile);
console.log(
  `Built @alchm/crucible -> ${path.relative(repoRoot, outFile)} (${Math.round(stat.size / 1024)} KB, Node 22+ & Bun clean)`,
);
