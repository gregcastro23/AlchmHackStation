import fs from 'node:fs/promises';
import path from 'node:path';
import ts from 'typescript';
import type { DeadModuleScanResult } from '../types';
import {
  getString,
  isRecord,
  isTestFile,
  mapWithConcurrency,
  MAX_FILE_CONCURRENCY,
  parseJsonUnknown,
  pathExists,
  walkRepoFiles,
} from '../fsWalk';

const MODULE_EXTENSIONS: ReadonlySet<string> = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
]);

const RESOLVE_EXT_CANDIDATES = [
  '',
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '/index.ts',
  '/index.tsx',
  '/index.js',
  '/index.jsx',
];

interface AliasRule {
  prefix: string;
  suffix: string;
  targets: string[];
}

function stripJsonComments(raw: string): string {
  return raw
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1')
    .replace(/,\s*([}\]])/g, '$1');
}

async function loadTsconfigAliases(
  repoPath: string,
  datalessSet: ReadonlySet<string>,
): Promise<{ baseUrl: string; aliases: AliasRule[] }> {
  let baseUrl = '';
  const aliases: AliasRule[] = [];

  for (const cfgName of ['tsconfig.json', 'tsconfig.app.json']) {
    if (datalessSet.has(cfgName)) continue;
    const cfgPath = path.join(repoPath, cfgName);
    if (!(await pathExists(cfgPath))) continue;
    try {
      const cleaned = stripJsonComments(await fs.readFile(cfgPath, 'utf8'));
      const parsed = parseJsonUnknown(cleaned);
      if (!isRecord(parsed)) continue;
      const co = parsed['compilerOptions'];
      if (!isRecord(co)) continue;
      const cfgBase = getString(co, 'baseUrl');
      if (cfgBase) baseUrl = cfgBase;
      const pathsObj = co['paths'];
      if (isRecord(pathsObj)) {
        for (const [pattern, targetList] of Object.entries(pathsObj)) {
          if (!Array.isArray(targetList)) continue;
          const targets = targetList.filter((t): t is string => typeof t === 'string');
          const starIdx = pattern.indexOf('*');
          if (starIdx === -1) {
            aliases.push({ prefix: pattern, suffix: '', targets });
          } else {
            aliases.push({
              prefix: pattern.slice(0, starIdx),
              suffix: pattern.slice(starIdx + 1),
              targets,
            });
          }
        }
      }
    } catch {
      // Ignore unparseable tsconfig
    }
  }

  return { baseUrl, aliases };
}

function extractModuleSpecifiers(relPath: string, content: string): string[] {
  const scriptKind =
    relPath.endsWith('.tsx') || relPath.endsWith('.jsx')
      ? ts.ScriptKind.TSX
      : relPath.endsWith('.ts') || relPath.endsWith('.mts') || relPath.endsWith('.cts')
        ? ts.ScriptKind.TS
        : ts.ScriptKind.JS;
  const sf = ts.createSourceFile(relPath, content, ts.ScriptTarget.Latest, true, scriptKind);
  const specifiers: string[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (ts.isCallExpression(node) && node.arguments.length >= 1) {
      const arg = node.arguments[0];
      if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) {
        if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
          specifiers.push(arg.text);
        } else if (ts.isIdentifier(node.expression) && node.expression.text === 'require') {
          specifiers.push(arg.text);
        }
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return specifiers;
}

function resolveCandidate(
  rawCandidate: string,
  allFilesSet: ReadonlySet<string>,
): string | null {
  const clean = rawCandidate.replace(/\\/g, '/').replace(/^\.\//, '');
  // Try exact + extension swap (for TS `foo.js` -> `foo.ts`)
  for (const ext of RESOLVE_EXT_CANDIDATES) {
    const attempt = clean + ext;
    if (allFilesSet.has(attempt)) return attempt;
  }
  if (clean.endsWith('.js')) {
    const stem = clean.slice(0, -3);
    for (const ext of ['.ts', '.tsx', '.mts', '.jsx']) {
      if (allFilesSet.has(stem + ext)) return stem + ext;
    }
  }
  return null;
}

function resolveImportSpecifier(
  fromRel: string,
  specifier: string,
  allFilesSet: ReadonlySet<string>,
  baseUrl: string,
  aliases: readonly AliasRule[],
): string | null {
  if (!specifier || specifier.startsWith('http://') || specifier.startsWith('https://')) {
    return null;
  }

  if (specifier.startsWith('.')) {
    const joined = path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), specifier));
    return resolveCandidate(joined, allFilesSet);
  }

  for (const rule of aliases) {
    if (specifier.startsWith(rule.prefix) && specifier.endsWith(rule.suffix)) {
      const wildcard = specifier.slice(rule.prefix.length, specifier.length - rule.suffix.length);
      for (const target of rule.targets) {
        const replaced = target.includes('*') ? target.replace('*', wildcard) : target;
        const joined = baseUrl
          ? path.posix.normalize(path.posix.join(baseUrl, replaced))
          : path.posix.normalize(replaced);
        const resolved = resolveCandidate(joined, allFilesSet);
        if (resolved) return resolved;
      }
    }
  }

  if (baseUrl) {
    const resolved = resolveCandidate(path.posix.normalize(path.posix.join(baseUrl, specifier)), allFilesSet);
    if (resolved) return resolved;
  }

  return null;
}

function isStaticEntrySeed(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, '/');
  if (isTestFile(norm)) return true;
  if (
    norm.startsWith('bin/') ||
    norm.startsWith('scripts/') ||
    norm.startsWith('apps/')
  ) {
    return true;
  }
  if (/^(?:vite|eslint|next|tailwind|postcss|vitest|jest)\.config\.[cm]?[jt]s$/i.test(norm)) {
    return true;
  }
  if (/^src\/(?:main|index|polyfill-entry|[^/]+-main)\.[cm]?[jt]sx?$/i.test(norm)) {
    return true;
  }
  if (/^src\/middleware\.[cm]?[jt]s$/i.test(norm)) return true;
  // Next.js App Router conventions
  if (
    /(?:^|\/)app\/.*(?:page|layout|route|loading|error|global-error|not-found|template|default|instrumentation|opengraph-image|icon|sitemap|robots)\.[cm]?[jt]sx?$/i.test(
      norm,
    )
  ) {
    return true;
  }
  // Vite plugins & CLI entrypoints
  if (/^src\/cli\//.test(norm)) return true;
  if (/^src\/crucible\//.test(norm) && !norm.includes('/__tests__/')) {
    return false;
  }
  return false;
}

function extractHtmlScriptSeeds(html: string, htmlRel: string, allFilesSet: ReadonlySet<string>): string[] {
  const seeds: string[] = [];
  const scriptSrcRe = /<script[^>]+src=["']([^"']+)["']/gi;
  let match: RegExpExecArray | null = scriptSrcRe.exec(html);
  while (match) {
    const rawSrc = match[1].trim();
    if (!rawSrc.startsWith('http://') && !rawSrc.startsWith('https://')) {
      const normalized = rawSrc.startsWith('/')
        ? rawSrc.slice(1)
        : path.posix.normalize(path.posix.join(path.posix.dirname(htmlRel), rawSrc));
      const resolved = resolveCandidate(normalized, allFilesSet);
      if (resolved) seeds.push(resolved);
    }
    match = scriptSrcRe.exec(html);
  }
  return seeds;
}

function collectPackageJsonEntryStrings(value: unknown, out: string[]): void {
  if (typeof value === 'string') {
    out.push(value);
  } else if (isRecord(value)) {
    for (const v of Object.values(value)) {
      collectPackageJsonEntryStrings(v, out);
    }
  }
}

export interface ScanDeadModuleOptions {
  datalessSet?: ReadonlySet<string>;
}

export async function scanDeadModules(
  repoPath: string,
  options: ScanDeadModuleOptions = {},
): Promise<DeadModuleScanResult> {
  const allCodeFiles = await walkRepoFiles(repoPath, {
    extensions: MODULE_EXTENSIONS,
    datalessSet: options.datalessSet,
  });
  const codeFiles = allCodeFiles.filter((f) => !f.endsWith('.d.ts'));
  const allFilesSet = new Set<string>(codeFiles);
  const { baseUrl, aliases } = await loadTsconfigAliases(repoPath, options.datalessSet ?? new Set());

  const seeds = new Set<string>();
  for (const file of codeFiles) {
    if (isStaticEntrySeed(file)) seeds.add(file);
  }

  // Seed from HTML entrypoints
  const htmlFiles = await walkRepoFiles(repoPath, {
    extensions: new Set(['.html']),
    datalessSet: options.datalessSet,
    maxFiles: 100,
  });
  for (const htmlRel of htmlFiles) {
    if (htmlRel.startsWith('public/') || htmlRel.startsWith('docs/')) continue;
    try {
      const content = await fs.readFile(path.join(repoPath, htmlRel), 'utf8');
      for (const seed of extractHtmlScriptSeeds(content, htmlRel, allFilesSet)) {
        seeds.add(seed);
      }
    } catch {
      // Ignore unreadable HTML
    }
  }

  // Seed from package.json bin/main/module/exports
  const pkgPath = path.join(repoPath, 'package.json');
  if (await pathExists(pkgPath)) {
    try {
      const parsed = parseJsonUnknown(await fs.readFile(pkgPath, 'utf8'));
      if (isRecord(parsed)) {
        const entryStrings: string[] = [];
        for (const field of ['main', 'module', 'bin', 'exports']) {
          collectPackageJsonEntryStrings(parsed[field], entryStrings);
        }
        for (const entry of entryStrings) {
          const resolved = resolveCandidate(entry, allFilesSet);
          if (resolved) seeds.add(resolved);
        }
      }
    } catch {
      // Ignore malformed package.json
    }
  }

  // Build adjacency graph with bounded concurrency
  const adjacency = new Map<string, string[]>();
  await mapWithConcurrency(codeFiles, MAX_FILE_CONCURRENCY, async (relPath) => {
    try {
      const content = await fs.readFile(path.join(repoPath, relPath), 'utf8');
      const specifiers = extractModuleSpecifiers(relPath, content);
      const deps: string[] = [];
      for (const spec of specifiers) {
        const resolved = resolveImportSpecifier(relPath, spec, allFilesSet, baseUrl, aliases);
        if (resolved) deps.push(resolved);
      }
      adjacency.set(relPath, deps);
    } catch {
      adjacency.set(relPath, []);
    }
  });

  // BFS reachability from seeds
  const reachable = new Set<string>();
  const queue: string[] = [...seeds];
  for (const seed of seeds) reachable.add(seed);

  let cursor = 0;
  while (cursor < queue.length) {
    const current = queue[cursor];
    cursor += 1;
    const deps = adjacency.get(current) ?? [];
    for (const dep of deps) {
      if (!reachable.has(dep)) {
        reachable.add(dep);
        queue.push(dep);
      }
    }
  }

  const deadModules = codeFiles
    .filter((file) => file.startsWith('src/') && !isTestFile(file) && !reachable.has(file))
    .sort((a, b) => a.localeCompare(b));

  return {
    filesIndexed: codeFiles.length,
    entrySeedsCount: seeds.size,
    deadCount: deadModules.length,
    deadModules,
  };
}
