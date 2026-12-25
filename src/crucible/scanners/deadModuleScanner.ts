import fs from 'node:fs/promises';
import path from 'node:path';
import ts from 'typescript';
import type { DeadModuleScanResult } from '../types';
import {
  getString,
  getStringArray,
  isRecord,
  isTestFile,
  mapWithConcurrency,
  MAX_FILE_CONCURRENCY,
  parseJsonUnknown,
  pathExists,
  walkRepoFiles,
} from '../fsWalk';
import { loadCrucibleRepoConfig, matchesGlobList } from '../riskPolicy';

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
  '/index.mts',
  '/index.cts',
  '/index.js',
  '/index.jsx',
  '/index.mjs',
  '/index.cjs',
];

const CORE_REFERRER_ROOTS = [
  'src/',
  'scripts/',
  'bin/',
  'tests/',
  '__tests__/',
  '.storybook/',
  'app/',
  'pages/',
];

interface AliasRule {
  prefix: string;
  suffix: string;
  targets: string[];
  scopeDir?: string;
}

export interface TsconfigGraphConfig {
  baseUrl: string;
  aliases: AliasRule[];
  excludeGlobs: string[];
  hasProjectReferences: boolean;
}

async function discoverSubprojectTsconfigs(
  repoPath: string,
  rootRefs: readonly string[],
  datalessSet: ReadonlySet<string>,
): Promise<string[]> {
  const configs = new Set<string>();
  for (const ref of rootRefs) {
    const clean = ref.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
    if (!clean) continue;
    const candidateFile = clean.endsWith('.json') ? clean : `${clean}/tsconfig.json`;
    if (await pathExists(path.join(repoPath, candidateFile))) {
      configs.add(candidateFile);
    }
  }
  const pkgsDir = path.join(repoPath, 'packages');
  if (await pathExists(pkgsDir)) {
    const pkgConfigs = await walkRepoFiles(repoPath, {
      subDirs: ['packages'],
      extensions: new Set(['.json']),
      datalessSet,
      maxFiles: 2000,
    });
    for (const rel of pkgConfigs) {
      if (/^packages\/[^/]+\/tsconfig\.json$/.test(rel)) {
        configs.add(rel);
      }
    }
  }
  return [...configs].sort((a, b) => a.localeCompare(b));
}

export async function loadTsconfigGraphConfig(
  repoPath: string,
  datalessSet: ReadonlySet<string>,
): Promise<TsconfigGraphConfig> {
  let baseUrl = '';
  const aliases: AliasRule[] = [];
  const excludeGlobs: string[] = [];
  let hasProjectReferences = false;
  const rootRefs: string[] = [];

  for (const cfgName of ['tsconfig.json', 'tsconfig.app.json']) {
    if (datalessSet.has(cfgName)) continue;
    const cfgPath = path.join(repoPath, cfgName);
    if (!(await pathExists(cfgPath))) continue;
    try {
      const rawText = await fs.readFile(cfgPath, 'utf8');
      const parsedResult = ts.parseConfigFileTextToJson(cfgName, rawText);
      const parsed: unknown = parsedResult.config;
      if (!isRecord(parsed)) continue;

      const refs = parsed['references'];
      const cfgHasRefs = Array.isArray(refs) && refs.length > 0;
      if (cfgName === 'tsconfig.json') {
        hasProjectReferences = cfgHasRefs;
        if (Array.isArray(refs)) {
          for (const ref of refs) {
            if (isRecord(ref)) {
              const refPath = getString(ref, 'path');
              if (refPath) rootRefs.push(refPath);
            }
          }
        }
        // Only apply root tsconfig exclude globs repo-wide when it is NOT a solution-style references file
        if (!cfgHasRefs) {
          for (const glob of getStringArray(parsed, 'exclude')) {
            if (glob && glob !== 'node_modules') {
              excludeGlobs.push(glob);
            }
          }
        }
      }

      const co = parsed['compilerOptions'];
      if (!isRecord(co)) continue;
      const cfgBase = getString(co, 'baseUrl');
      if (cfgBase && !baseUrl) {
        const cleanBase = cfgBase.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
        baseUrl = cleanBase === '.' ? '' : cleanBase;
      }
      const pathsObj = co['paths'];
      if (isRecord(pathsObj)) {
        for (const [pattern, targetList] of Object.entries(pathsObj)) {
          if (!Array.isArray(targetList)) continue;
          const targets = targetList
            .filter((t): t is string => typeof t === 'string')
            .map((t) => t.replace(/\\/g, '/').replace(/^\.\//, ''));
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

  // Load scoped path aliases from solution-style referenced subprojects & packages/*/tsconfig.json
  const subConfigs = await discoverSubprojectTsconfigs(repoPath, rootRefs, datalessSet);
  for (const subRel of subConfigs) {
    if (subRel === 'tsconfig.json' || subRel === 'tsconfig.app.json' || datalessSet.has(subRel)) continue;
    const subAbs = path.join(repoPath, subRel);
    const scopeDir = path.posix.dirname(subRel).replace(/^\.\//, '').replace(/\/+$/, '');
    const normalizedScope = scopeDir === '.' ? '' : scopeDir;
    try {
      const rawText = await fs.readFile(subAbs, 'utf8');
      const parsedResult = ts.parseConfigFileTextToJson(subRel, rawText);
      const parsed: unknown = parsedResult.config;
      if (!isRecord(parsed)) continue;
      const co = parsed['compilerOptions'];
      if (!isRecord(co)) continue;
      const subBaseRaw = getString(co, 'baseUrl') ?? '';
      const subBaseClean = subBaseRaw.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
      const subBase = subBaseClean === '.' ? '' : subBaseClean;
      const pathsObj = co['paths'];
      if (!isRecord(pathsObj)) continue;
      for (const [pattern, targetList] of Object.entries(pathsObj)) {
        if (!Array.isArray(targetList)) continue;
        const targets = targetList
          .filter((t): t is string => typeof t === 'string')
          .map((t) => {
            const cleanT = t.replace(/\\/g, '/').replace(/^\.\//, '');
            const withSubBase = subBase ? path.posix.join(subBase, cleanT) : cleanT;
            return normalizedScope
              ? path.posix.normalize(path.posix.join(normalizedScope, withSubBase))
              : path.posix.normalize(withSubBase);
          });
        const starIdx = pattern.indexOf('*');
        if (starIdx === -1) {
          aliases.push({ prefix: pattern, suffix: '', targets, scopeDir: normalizedScope });
        } else {
          aliases.push({
            prefix: pattern.slice(0, starIdx),
            suffix: pattern.slice(starIdx + 1),
            targets,
            scopeDir: normalizedScope,
          });
        }
      }
    } catch {
      // Ignore unparseable subproject tsconfig
    }
  }

  return { baseUrl, aliases, excludeGlobs, hasProjectReferences };
}

function extractModuleSpecifiers(
  relPath: string,
  content: string,
): { specifiers: string[]; templatePrefixes: string[] } {
  const pre = ts.preProcessFile(content, true, true);
  const specSet = new Set<string>();
  for (const imp of pre.importedFiles) {
    if (imp.fileName) specSet.add(imp.fileName);
  }
  for (const ref of pre.referencedFiles) {
    if (ref.fileName) specSet.add(ref.fileName);
  }

  const scriptKind =
    relPath.endsWith('.tsx') || relPath.endsWith('.jsx')
      ? ts.ScriptKind.TSX
      : relPath.endsWith('.ts') || relPath.endsWith('.mts') || relPath.endsWith('.cts')
        ? ts.ScriptKind.TS
        : ts.ScriptKind.JS;
  const sf = ts.createSourceFile(relPath, content, ts.ScriptTarget.Latest, true, scriptKind);
  const templatePrefixes: string[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      specSet.add(node.moduleSpecifier.text);
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      specSet.add(node.moduleSpecifier.text);
    } else if (ts.isCallExpression(node) && node.arguments.length >= 1) {
      const arg = node.arguments[0];
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) {
          specSet.add(arg.text);
        } else if (ts.isTemplateExpression(arg)) {
          const headText = arg.head.text;
          const lastSlash = headText.lastIndexOf('/');
          if (lastSlash >= 0) {
            templatePrefixes.push(headText.slice(0, lastSlash));
          }
        }
      } else if (
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'require' &&
        (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg))
      ) {
        specSet.add(arg.text);
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return { specifiers: [...specSet], templatePrefixes };
}

function resolveCandidate(
  rawCandidate: string,
  allFilesSet: ReadonlySet<string>,
): string | null {
  const clean = rawCandidate
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/+$/, '');
  if (!clean) return null;
  // Try exact + extension + directory index resolution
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

function resolveDirectoryPrefix(
  fromRel: string,
  rawPrefix: string,
  baseUrl: string,
  aliases: readonly AliasRule[],
): string[] {
  const cleaned = rawPrefix.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!cleaned) return [];
  const results: string[] = [];

  if (cleaned.startsWith('.')) {
    const joined = path.posix
      .normalize(path.posix.join(path.posix.dirname(fromRel), cleaned))
      .replace(/\/+$/, '');
    if (joined) results.push(joined);
    return results;
  }

  for (const rule of aliases) {
    if (rule.prefix && cleaned.startsWith(rule.prefix)) {
      const wildcard = cleaned.slice(rule.prefix.length);
      for (const target of rule.targets) {
        const replaced = target.includes('*') ? target.replace('*', wildcard) : target;
        const joined = (
          baseUrl
            ? path.posix.normalize(path.posix.join(baseUrl, replaced))
            : path.posix.normalize(replaced)
        ).replace(/\/+$/, '');
        if (joined) results.push(joined);
      }
    }
  }

  if (baseUrl) {
    const joined = path.posix
      .normalize(path.posix.join(baseUrl, cleaned))
      .replace(/\/+$/, '');
    if (joined) results.push(joined);
  }

  return results;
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

  const normalizedSpec = specifier.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!normalizedSpec) return null;

  if (normalizedSpec.startsWith('.')) {
    const joined = path.posix.normalize(
      path.posix.join(path.posix.dirname(fromRel), normalizedSpec),
    );
    return resolveCandidate(joined, allFilesSet);
  }

  for (const rule of aliases) {
    if (rule.scopeDir && !fromRel.startsWith(`${rule.scopeDir}/`)) continue;
    if (normalizedSpec.startsWith(rule.prefix) && normalizedSpec.endsWith(rule.suffix)) {
      const endOffset = rule.suffix.length > 0 ? normalizedSpec.length - rule.suffix.length : normalizedSpec.length;
      const wildcard = normalizedSpec.slice(rule.prefix.length, endOffset);
      for (const target of rule.targets) {
        const replaced = target.includes('*') ? target.replace('*', wildcard) : target;
        const joined = rule.scopeDir
          ? path.posix.normalize(replaced)
          : baseUrl
            ? path.posix.normalize(path.posix.join(baseUrl, replaced))
            : path.posix.normalize(replaced);
        const resolved = resolveCandidate(joined, allFilesSet);
        if (resolved) return resolved;
      }
    }
  }

  if (baseUrl) {
    const resolved = resolveCandidate(
      path.posix.normalize(path.posix.join(baseUrl, normalizedSpec)),
      allFilesSet,
    );
    if (resolved) return resolved;
  }

  // Fallback for bare repo-relative specifiers (e.g. `src/foo/bar`)
  if (normalizedSpec.startsWith('src/')) {
    return resolveCandidate(normalizedSpec, allFilesSet);
  }

  return null;
}

function isStaticEntrySeed(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, '/');
  // Ambient declaration files are loaded unconditionally by tsc; anything they import is alive
  if (norm.endsWith('.d.ts')) return true;
  if (isTestFile(norm)) return true;
  if (
    norm.startsWith('bin/') ||
    norm.startsWith('scripts/') ||
    norm.startsWith('apps/') ||
    norm.startsWith('.storybook/') ||
    norm.startsWith('tests/') ||
    norm.startsWith('__tests__/')
  ) {
    return true;
  }
  if (/^(?:vite|eslint|next|tailwind|postcss|vitest|jest|playwright)\.config\.[cm]?[jt]s$/i.test(norm)) {
    return true;
  }
  if (/^src\/(?:main|index|polyfill-entry|[^/]+-main)\.[cm]?[jt]sx?$/i.test(norm)) {
    return true;
  }
  if (/^packages\/[^/]+\/(?:src\/)?(?:main|index)\.[cm]?[jt]sx?$/i.test(norm)) {
    return true;
  }
  // Next.js root conventions: middleware, proxy (Next 16), instrumentation, pages router
  if (/^(?:packages\/[^/]+\/)?(?:src\/)?(?:middleware|proxy|instrumentation)\.[cm]?[jt]sx?$/i.test(norm)) return true;
  if (/^(?:packages\/[^/]+\/)?(?:src\/)?pages\/.*\.[cm]?[jt]sx?$/i.test(norm)) return true;
  // Next.js App Router conventions (DO NOT blindly seed "use server" action files!)
  if (
    /(?:^|\/)app\/(?:.*\/)?(?:page|layout|route|loading|error|global-error|not-found|template|default|opengraph-image|twitter-image|icon|apple-icon|sitemap|robots|manifest)\.[cm]?[jt]sx?$/i.test(
      norm,
    )
  ) {
    return true;
  }
  // CLI entrypoints
  if (/^src\/cli\//.test(norm)) return true;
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
  const datalessSet = options.datalessSet ?? new Set<string>();
  const [rawCodeFiles, tsconfig, repoConfig] = await Promise.all([
    walkRepoFiles(repoPath, {
      extensions: MODULE_EXTENSIONS,
      datalessSet,
    }),
    loadTsconfigGraphConfig(repoPath, datalessSet),
    loadCrucibleRepoConfig(repoPath),
  ]);

  const userExcludeGlobs = repoConfig.deadModules.excludeGlobs;
  const userEntryGlobs = repoConfig.deadModules.entryGlobs;

  // Keep .d.ts files as referrers/seeds (never as dead candidates).
  // Skip files matched by repo-configured excludeGlobs, or non-core files matched by root tsconfig exclude.
  const codeFiles = rawCodeFiles.filter((f) => {
    if (matchesGlobList(f, userExcludeGlobs)) return false;
    const isCoreRoot = CORE_REFERRER_ROOTS.some((prefix) => f.startsWith(prefix));
    if (!isCoreRoot && matchesGlobList(f, tsconfig.excludeGlobs)) return false;
    return true;
  });

  const allFilesSet = new Set<string>(codeFiles);
  const { baseUrl, aliases } = tsconfig;

  const seeds = new Set<string>();
  for (const file of codeFiles) {
    if (isStaticEntrySeed(file) || matchesGlobList(file, userEntryGlobs)) {
      seeds.add(file);
    }
  }

  // Seed from HTML entrypoints
  const htmlFiles = await walkRepoFiles(repoPath, {
    extensions: new Set(['.html']),
    datalessSet,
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

  const seedPackageManifest = async (pkgRelDir: string): Promise<void> => {
    const pkgAbs = pkgRelDir ? path.join(repoPath, pkgRelDir, 'package.json') : path.join(repoPath, 'package.json');
    if (!(await pathExists(pkgAbs))) return;
    try {
      const parsed = parseJsonUnknown(await fs.readFile(pkgAbs, 'utf8'));
      if (!isRecord(parsed)) return;
      const entryStrings: string[] = [];
      for (const field of ['main', 'module', 'bin', 'exports']) {
        collectPackageJsonEntryStrings(parsed[field], entryStrings);
      }
      for (const entry of entryStrings) {
        const cleanEntry = entry.replace(/^\.\//, '');
        const candidate = pkgRelDir ? path.posix.join(pkgRelDir, cleanEntry) : cleanEntry;
        const resolved = resolveCandidate(candidate, allFilesSet);
        if (resolved) seeds.add(resolved);
      }
      const scriptsObj = parsed['scripts'];
      if (isRecord(scriptsObj)) {
        const scriptPathRe = /(?:^|\s|['"])(?:\.\/)?((?:src|scripts|bin)\/[\w./-]+\.[cm]?[jt]sx?)\b/g;
        for (const cmd of Object.values(scriptsObj)) {
          if (typeof cmd !== 'string') continue;
          let sm: RegExpExecArray | null = scriptPathRe.exec(cmd);
          while (sm) {
            const candidate = pkgRelDir ? path.posix.join(pkgRelDir, sm[1]) : sm[1];
            const resolved = resolveCandidate(candidate, allFilesSet);
            if (resolved) seeds.add(resolved);
            sm = scriptPathRe.exec(cmd);
          }
          scriptPathRe.lastIndex = 0;
        }
      }
    } catch {
      // Ignore malformed package.json
    }
  };

  // Seed from root package.json AND workspace packages/*/package.json
  await seedPackageManifest('');
  const pkgsRoot = path.join(repoPath, 'packages');
  if (await pathExists(pkgsRoot)) {
    const pkgManifests = await walkRepoFiles(repoPath, {
      subDirs: ['packages'],
      extensions: new Set(['.json']),
      datalessSet,
      maxFiles: 2000,
    });
    for (const rel of pkgManifests) {
      const m = /^packages\/([^/]+)\/package\.json$/.exec(rel);
      if (m && m[1]) {
        await seedPackageManifest(`packages/${m[1]}`);
      }
    }
  }

  // Build adjacency graph with bounded concurrency
  const adjacency = new Map<string, string[]>();
  const pinnedDirPrefixes = new Set<string>();

  await mapWithConcurrency(codeFiles, MAX_FILE_CONCURRENCY, async (relPath) => {
    try {
      const content = await fs.readFile(path.join(repoPath, relPath), 'utf8');
      const { specifiers, templatePrefixes } = extractModuleSpecifiers(relPath, content);
      const deps: string[] = [];
      for (const spec of specifiers) {
        const resolved = resolveImportSpecifier(relPath, spec, allFilesSet, baseUrl, aliases);
        if (resolved) deps.push(resolved);
      }
      for (const rawPrefix of templatePrefixes) {
        const resolvedDirs = resolveDirectoryPrefix(relPath, rawPrefix, baseUrl, aliases);
        for (const dir of resolvedDirs) {
          if (dir.startsWith('src/')) pinnedDirPrefixes.add(dir);
        }
      }
      adjacency.set(relPath, deps);
    } catch {
      adjacency.set(relPath, []);
    }
  });

  // Pin candidate modules under literal directory prefixes of dynamic template imports
  if (pinnedDirPrefixes.size > 0) {
    for (const file of codeFiles) {
      if (!file.startsWith('src/') || file.endsWith('.d.ts')) continue;
      for (const dir of pinnedDirPrefixes) {
        if (file.startsWith(`${dir}/`)) {
          seeds.add(file);
          break;
        }
      }
    }
  }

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

  const isDeadCandidateRoot = (file: string): boolean =>
    file.startsWith('src/') || /^packages\/[^/]+\/src\//.test(file);

  const deadModules = codeFiles
    .filter(
      (file) =>
        isDeadCandidateRoot(file) &&
        !file.endsWith('.d.ts') &&
        !isTestFile(file) &&
        !matchesGlobList(file, tsconfig.excludeGlobs) &&
        !matchesGlobList(file, userExcludeGlobs) &&
        !seeds.has(file) &&
        !reachable.has(file),
    )
    .sort((a, b) => a.localeCompare(b));

  return {
    filesIndexed: codeFiles.length,
    entrySeedsCount: seeds.size,
    deadCount: deadModules.length,
    deadModules,
  };
}
