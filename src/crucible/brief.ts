import fs from 'node:fs/promises';
import path from 'node:path';
import ts from 'typescript';
import type {
  BriefCandidateCard,
  BriefTaskIntentSource,
  RankedBriefCandidate,
  SemanticBriefExecutionStatus,
  SemanticBriefRankingArtifact,
  TaskBriefResult,
} from './types';
import {
  MAX_FILE_CONCURRENCY,
  isNonProductionPath,
  isTestFile,
  mapWithConcurrency,
  parseJsonUnknown,
  pathExists,
  runSubprocess,
  sanitizeSecrets,
  walkRepoFiles,
} from './fsWalk';
import { resolveRepoCacheDir } from './cachePaths';
import { inspectCodebase } from './intake';
import { DEFAULT_BASELINE_REL_PATH, DEFAULT_HANDOFF_FILENAME } from './handoff';
import { isEphemeralCrucibleCachePath } from './receipt';
import { loadCrucibleRepoConfig, matchesGlobList } from './riskPolicy';
import { readBaselineArtifact } from './ratchet';
import { recordLocalSavingsEvent } from './cloud';
import { hasPlausibleApiKey } from './models/registry';
import { classifyRunnerError } from './models/runners';
import {
  JEV_BRIEF_MAX_CANDIDATES,
  JEV_DEFAULT_MODEL,
  buildJevBriefRankingRequest,
  evaluateJevBriefRankingResponse,
} from './models/jevQuestions';
import { scanAssertions } from './scanners/assertionsScanner';
import { scanWireBoundaries } from './scanners/wireBoundaryScanner';
import { scanDeadModules } from './scanners/deadModuleScanner';

export const DEFAULT_BRIEF_MAX_TOKENS = 1200;

export interface CompileTaskBriefOptions {
  taskId?: string;
  fixTopic?: 'boundaries' | 'dead' | 'types' | 'hygiene';
  maxTokens?: number;
}

interface ParsedObjective {
  id: string;
  priority: string;
  order: number;
  name: string;
  targetFiles: string[];
  specification: string;
  acceptanceCommand: string;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function unescapeXml(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function parseObjectives(handoffXml: string): ParsedObjective[] {
  const objectives: ParsedObjective[] = [];
  const objRe = /<objective\b([^>]*)>([\s\S]*?)<\/objective>/gi;
  let m: RegExpExecArray | null = objRe.exec(handoffXml);
  while (m) {
    const attrStr = m[1];
    const body = m[2];
    const attr = (key: string): string => {
      const am = new RegExp(`${key}="([^"]*)"`, 'i').exec(attrStr);
      return am ? unescapeXml(am[1]) : '';
    };
    const tagText = (tag: string): string => {
      const tm = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i').exec(body);
      return tm ? unescapeXml(tm[1].trim()) : '';
    };
    const filesRaw = tagText('target_files');
    const targetFiles = filesRaw
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);

    objectives.push({
      id: attr('id'),
      priority: attr('priority') || 'P2',
      order: Number.parseInt(attr('order') || '99', 10) || 99,
      name: attr('name'),
      targetFiles,
      specification: tagText('specification'),
      acceptanceCommand: tagText('acceptance_command'),
    });
    m = objRe.exec(handoffXml);
  }
  return objectives.sort((a, b) => a.order - b.order);
}

function extractSymbolSnippet(
  relPath: string,
  content: string,
  targetLine: number,
  specHints: readonly string[],
): { symbol: string | null; startLine: number; endLine: number; snippet: string } {
  const lines = content.split('\n');
  const isTsLike = /\.(?:ts|tsx|mts|cts|js|jsx)$/i.test(relPath);

  if (isTsLike) {
    const scriptKind = relPath.endsWith('.tsx') || relPath.endsWith('.jsx')
      ? ts.ScriptKind.TSX
      : ts.ScriptKind.TS;
    const sf = ts.createSourceFile(relPath, content, ts.ScriptTarget.Latest, true, scriptKind);

    interface SymNode {
      name: string;
      startLine: number;
      endLine: number;
    }
    const candidates: SymNode[] = [];

    const visit = (node: ts.Node): void => {
      let name: string | null = null;
      if (ts.isFunctionDeclaration(node) && node.name) {
        name = node.name.text;
      } else if (ts.isClassDeclaration(node) && node.name) {
        name = node.name.text;
      } else if (ts.isInterfaceDeclaration(node)) {
        name = node.name.text;
      } else if (ts.isMethodDeclaration(node) && ts.isIdentifier(node.name)) {
        name = node.name.text;
      } else if (ts.isVariableStatement(node)) {
        const decl = node.declarationList.declarations[0];
        if (
          decl &&
          ts.isIdentifier(decl.name) &&
          decl.initializer &&
          (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))
        ) {
          name = decl.name.text;
        }
      }

      if (name) {
        const startLine = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        const endLine = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
        candidates.push({ name, startLine, endLine });
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);

    // Prefer symbol named in spec, else tightest enclosing symbol around targetLine
    const specMatch = candidates.find((c) => specHints.includes(c.name.toLowerCase()));
    const enclosing = candidates
      .filter((c) => c.startLine <= targetLine && targetLine <= c.endLine)
      .sort((a, b) => (a.endLine - a.startLine) - (b.endLine - b.startLine))[0];
    const picked = specMatch ?? enclosing;
    if (picked) {
      const start = Math.max(1, picked.startLine);
      const end = Math.min(lines.length, start + 14, picked.endLine);
      return {
        symbol: picked.name,
        startLine: start,
        endLine: end,
        snippet: lines.slice(start - 1, end).join('\n').slice(0, 650),
      };
    }
  }

  // Fallback to line-number window
  const start = Math.max(1, targetLine - 2);
  const end = Math.min(lines.length, start + 12);
  return {
    symbol: null,
    startLine: start,
    endLine: end,
    snippet: lines.slice(start - 1, end).join('\n').slice(0, 650),
  };
}

export async function compileTaskBrief(
  rawRepoPath: string,
  options: CompileTaskBriefOptions = {},
): Promise<TaskBriefResult> {
  const repoPath = path.resolve(rawRepoPath);
  const maxTokens = options.maxTokens ?? DEFAULT_BRIEF_MAX_TOKENS;
  const maxChars = maxTokens * 4 - 80; // safety margin under budget

  const handoffPath = path.join(repoPath, DEFAULT_HANDOFF_FILENAME);
  const [intake, baseline, handoffRaw] = await Promise.all([
    inspectCodebase(repoPath),
    readBaselineArtifact(repoPath),
    (await pathExists(handoffPath))
      ? fs.readFile(handoffPath, 'utf8').catch(() => '')
      : Promise.resolve(''),
  ]);

  // Zero-footprint prescription brief mode (--fix boundaries|dead|types|hygiene)
  if (options.fixTopic) {
    const topic = options.fixTopic;
    const resolveRoot = intake.gitRoot ?? repoPath;
    const occupiedPorts = intake.ports.filter((p) => p.occupied).map((p) => p.port);
    const snippetBlocks: string[] = [];
    const hotspotFiles: string[] = [];
    let specText: string;
    let acceptCmd: string;

    if (topic === 'boundaries') {
      const wireScan = await scanWireBoundaries(repoPath);
      const priority = wireScan.violations.filter((v) => !v.isTest).slice(0, 4);
      specText = `Fix ${wireScan.unvalidatedRequestBodies.production} unvalidated req.json(), ${wireScan.wireJsonCasts.production} bare res.json() cast(s), and ${wireScan.jsonParseCasts.production} JSON.parse() cast(s) using runtime Zod/type-guard parsers. Never use \`as\` casts at wire boundaries.`;
      for (const v of priority) {
        if (hotspotFiles.length >= 4) break;
        const abs = path.resolve(resolveRoot, v.file);
        if (!hotspotFiles.includes(v.file)) hotspotFiles.push(v.file);
        try {
          const content = await fs.readFile(abs, 'utf8');
          const extracted = extractSymbolSnippet(v.file, content, v.line, []);
          const symAttr = extracted.symbol ? ` symbol="${escapeXml(extracted.symbol)}"` : '';
          snippetBlocks.push(
            `    <snippet file="${escapeXml(v.file)}" kind="${escapeXml(v.kind)}"${symAttr} lines="L${extracted.startLine}-L${extracted.endLine}">\n${escapeXml(extracted.snippet)}\n    </snippet>`,
          );
        } catch {
          // Skip unreadable file
        }
      }
      acceptCmd = 'alchm check --agent';
    } else if (topic === 'dead') {
      const deadScan = await scanDeadModules(repoPath);
      specText = `Audit ${deadScan.deadCount} module(s) unreachable from routes, tests, HTML entries, or package.json scripts. Remove confirmed dead files or wire missing exports cleanly.`;
      for (const dm of deadScan.deadModules.slice(0, 4)) {
        hotspotFiles.push(dm);
        const abs = path.resolve(resolveRoot, dm);
        try {
          const content = await fs.readFile(abs, 'utf8');
          const preview = content.split('\n').slice(0, 12).join('\n').slice(0, 450);
          snippetBlocks.push(
            `    <snippet file="${escapeXml(dm)}" lines="L1-L12">\n${escapeXml(preview)}\n    </snippet>`,
          );
        } catch {
          // Skip unreadable file
        }
      }
      acceptCmd = 'alchm scan --ci';
    } else if (topic === 'types') {
      const assertScan = await scanAssertions(repoPath);
      const typeCounts: string[] = [];
      if (assertScan.asAny.production > 0) typeCounts.push(`asAny (${assertScan.asAny.production})`);
      if (assertScan.asUnknownAs.production > 0) {
        typeCounts.push(`asUnknownAs (${assertScan.asUnknownAs.production})`);
      }
      if (assertScan.nonNullBang.production > 0) {
        typeCounts.push(`nonNullBang (${assertScan.nonNullBang.production})`);
      }
      if (assertScan.singleAs.production > 0) {
        typeCounts.push(`singleAs (${assertScan.singleAs.production})`);
      }
      specText =
        typeCounts.length > 0
          ? `Reduce production ${typeCounts.join(', ')} assertions using explicit runtime narrowing.`
          : 'Reduce production unsafe type assertions using explicit runtime narrowing.';
      for (const h of assertScan.hotspots.filter((x) => !x.isTest).slice(0, 4)) {
        hotspotFiles.push(h.file);
        const abs = path.resolve(resolveRoot, h.file);
        try {
          const content = await fs.readFile(abs, 'utf8');
          const extracted = extractSymbolSnippet(h.file, content, h.sampleLine, []);
          const symAttr = extracted.symbol ? ` symbol="${escapeXml(extracted.symbol)}"` : '';
          snippetBlocks.push(
            `    <snippet file="${escapeXml(h.file)}"${symAttr} lines="L${extracted.startLine}-L${extracted.endLine}">\n${escapeXml(extracted.snippet)}\n    </snippet>`,
          );
        } catch {
          // Skip unreadable file
        }
      }
      acceptCmd = 'alchm check --agent';
    } else {
      const linterLabel = intake.stack.linterKind ?? 'linter';
      const untrackedCount = intake.untrackedSourceFiles.length;
      if (intake.stack.linterKind === 'none') {
        specText =
          untrackedCount > 0
            ? `No linter is configured. Add Biome, Oxlint, or ESLint config and resolve ${untrackedCount} untracked source file${untrackedCount === 1 ? '' : 's'}.`
            : 'No linter is configured. Add Biome, Oxlint, or ESLint config.';
      } else {
        specText =
          untrackedCount > 0
            ? `Resolve ${untrackedCount} untracked source file${untrackedCount === 1 ? '' : 's'} and existing ${linterLabel} warnings with zero new errors.`
            : `Resolve existing ${linterLabel} warnings with zero new errors.`;
      }
      for (const u of intake.untrackedSourceFiles.slice(0, 4)) {
        hotspotFiles.push(u);
        snippetBlocks.push(
          `    <untracked file="${escapeXml(u)}" />`,
        );
      }
      acceptCmd = 'alchm scan';
    }

    const headerLines = [
      `<task_brief repo="${escapeXml(intake.repoName)}" branch="${escapeXml(intake.canonicalBaseBranch ?? intake.branch)}" head="${escapeXml(intake.headSha.slice(0, 8))}" fix="${escapeXml(topic)}">`,
      `  <hygiene dirty="${intake.dirtyTrackedFiles.length}" untracked_src="${intake.untrackedSourceFiles.length}" occupied_ports="${occupiedPorts.join(',') || 'none'}" seal="${baseline ? baseline.sealSha256.slice(0, 12) : 'uninitialized'}" health="${baseline?.health.overall ?? 0}" />`,
      `  <objective id="FIX-${escapeXml(topic.toUpperCase())}" priority="P0" name="Fix ${escapeXml(topic)} risks">`,
      `    <spec>${escapeXml(specText)}</spec>`,
      `    <accept>${escapeXml(acceptCmd)}</accept>`,
      `  </objective>`,
    ];
    const closing = `</task_brief>`;
    let xml = `${headerLines.join('\n')}\n  <hotspots>\n${snippetBlocks.join('\n')}\n  </hotspots>\n${closing}`;
    while (xml.length > maxChars && snippetBlocks.length > 0) {
      snippetBlocks.pop();
      xml = `${headerLines.join('\n')}\n  <hotspots>\n${snippetBlocks.join('\n')}\n  </hotspots>\n${closing}`;
    }
    if (xml.length > maxChars) {
      xml = `${xml.slice(0, maxChars - closing.length - 12)}\n${closing}`;
    }
    const estimatedTokens = Math.ceil(xml.length / 4);
    await recordLocalSavingsEvent({
      kind: 'brief',
      repoName: intake.repoName,
      tokensSaved: Math.max(0, 4500 - estimatedTokens),
      timeSavedMs: 1200,
    });
    return {
      taskId: `FIX-${topic.toUpperCase()}`,
      objectiveName: `Fix ${topic} risks`,
      estimatedTokens,
      maxTokens,
      hotspotFiles,
      xml,
    };
  }

  const objectives = parseObjectives(handoffRaw);
  const reqId = options.taskId?.trim().toLowerCase();
  const chosen =
    (reqId
      ? objectives.find((o) => o.id.toLowerCase() === reqId) ??
        objectives.find((o) => o.id.toLowerCase().includes(reqId)) ??
        objectives.find((o) => o.name.toLowerCase().includes(reqId))
      : undefined) ?? objectives[0] ?? null;

  const invMatch = /<hard_invariants>[\s\S]*?<\/hard_invariants>/i.exec(handoffRaw);
  const hardInvariants = invMatch ? invMatch[0] : '<hard_invariants />';

  const occupiedPorts = intake.ports.filter((p) => p.occupied).map((p) => p.port);
  const specHints = chosen
    ? [...new Set((chosen.specification.match(/\b[A-Za-z_][A-Za-z0-9_]{3,}\b/g) ?? []).map((w) => w.toLowerCase()))]
    : [];

  // Resolve up to 4 hotspot files relative to gitRoot (fallback repoPath)
  const resolveRoot = intake.gitRoot ?? repoPath;
  const hotspotCandidates: Array<{ file: string; line: number }> = [];
  if (chosen) {
    for (const target of chosen.targetFiles) {
      if (hotspotCandidates.length >= 4) break;
      if (target.startsWith('/') || target.startsWith('~')) continue;
      const abs = path.resolve(resolveRoot, target);
      if (!(abs === resolveRoot || abs.startsWith(resolveRoot + path.sep))) continue;
      if (!(await pathExists(abs))) continue;
      try {
        const stat = await fs.stat(abs);
        if (stat.isFile()) {
          hotspotCandidates.push({
            file: path.relative(resolveRoot, abs).replace(/\\/g, '/'),
            line: 1,
          });
        }
      } catch {
        // Ignore unreadable target
      }
    }
  }

  if (hotspotCandidates.length < 3) {
    const [assertScan, wireScan] = await Promise.all([
      scanAssertions(repoPath),
      scanWireBoundaries(repoPath),
    ]);
    const combined = [...wireScan.hotspots, ...assertScan.hotspots];
    for (const h of combined) {
      if (hotspotCandidates.length >= 4) break;
      if (hotspotCandidates.some((c) => c.file === h.file)) continue;
      hotspotCandidates.push({ file: h.file, line: h.sampleLine });
    }
  }

  const snippetBlocks: string[] = [];
  for (const hc of hotspotCandidates) {
    const abs = path.resolve(resolveRoot, hc.file);
    try {
      const content = await fs.readFile(abs, 'utf8');
      const extracted = extractSymbolSnippet(hc.file, content, hc.line, specHints);
      const symAttr = extracted.symbol ? ` symbol="${escapeXml(extracted.symbol)}"` : '';
      snippetBlocks.push(
        `    <snippet file="${escapeXml(hc.file)}"${symAttr} lines="L${extracted.startLine}-L${extracted.endLine}">\n${escapeXml(extracted.snippet)}\n    </snippet>`,
      );
    } catch {
      // Skip unreadable file
    }
  }

  const headerLines = [
    `<task_brief repo="${escapeXml(intake.repoName)}" branch="${escapeXml(intake.canonicalBaseBranch ?? intake.branch)}" head="${escapeXml(intake.headSha.slice(0, 8))}">`,
    `  <hygiene dirty="${intake.dirtyTrackedFiles.length}" untracked_src="${intake.untrackedSourceFiles.length}" occupied_ports="${occupiedPorts.join(',') || 'none'}" seal="${baseline ? baseline.sealSha256.slice(0, 12) : 'none'}" health="${baseline?.health.overall ?? 0}" />`,
    `  ${hardInvariants.replace(/\n\s*/g, ' ').slice(0, 1100)}`,
  ];

  if (chosen) {
    headerLines.push(
      `  <objective id="${escapeXml(chosen.id)}" priority="${escapeXml(chosen.priority)}" name="${escapeXml(chosen.name)}">`,
      `    <spec>${escapeXml(chosen.specification.slice(0, 420))}</spec>`,
      `    <accept>${escapeXml(chosen.acceptanceCommand)}</accept>`,
      `  </objective>`,
    );
  }

  const closing = `</task_brief>`;
  let xml = `${headerLines.join('\n')}\n  <hotspots>\n${snippetBlocks.join('\n')}\n  </hotspots>\n${closing}`;

  // Enforce strict <maxTokens budget by trimming trailing snippets if needed
  while (xml.length > maxChars && snippetBlocks.length > 0) {
    snippetBlocks.pop();
    xml = `${headerLines.join('\n')}\n  <hotspots>\n${snippetBlocks.join('\n')}\n  </hotspots>\n${closing}`;
  }
  if (xml.length > maxChars) {
    xml = `${xml.slice(0, maxChars - closing.length - 12)}\n${closing}`;
  }

  return {
    taskId: chosen?.id ?? options.taskId ?? null,
    objectiveName: chosen?.name ?? null,
    estimatedTokens: Math.ceil(xml.length / 4),
    maxTokens,
    hotspotFiles: hotspotCandidates.map((h) => h.file),
    xml,
  };
}

// ---- Direction 2: Semantic Context Ranking (`alchm brief --semantic`) ----

export interface CompileSemanticTaskBriefOptions {
  taskQuery?: string;
  maxTokens?: number;
  model?: string;
  timeoutMs?: number;
}

const BRIEF_ALLOWED_EXTENSIONS: ReadonlySet<string> = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.rs',
  '.py',
  '.sql',
  '.toml',
  '.json',
  '.md',
  '.css',
  '.html',
]);

const BRIEF_LOCKFILES: ReadonlySet<string> = new Set([
  'bun.lock',
  'bun.lockb',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'cargo.lock',
  'poetry.lock',
  'uv.lock',
]);

const BRIEF_STOPWORDS: ReadonlySet<string> = new Set([
  'the',
  'and',
  'for',
  'with',
  'that',
  'this',
  'from',
  'into',
  'when',
  'where',
  'what',
  'which',
  'your',
  'our',
  'all',
  'any',
  'add',
  'fix',
  'update',
  'use',
  'run',
  'via',
  'new',
  'old',
  'are',
  'was',
  'were',
  'not',
  'but',
  'can',
  'will',
  'should',
  'must',
  'only',
  'also',
  'more',
  'than',
  'then',
  'them',
  'they',
  'have',
  'has',
  'had',
  'been',
  'being',
  'make',
  'keep',
  'need',
  'needs',
  'file',
  'files',
  'code',
  'work',
  'task',
  'mode',
  'step',
  'steps',
  'check',
  'checks',
]);

const BRIEF_RESOLVE_EXTS = [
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

function isBriefCandidatePathAllowed(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!norm || norm.startsWith('.alchm/') || isEphemeralCrucibleCachePath(norm)) return false;
  if (norm === DEFAULT_HANDOFF_FILENAME) return false;
  if (
    norm.startsWith('dist/') ||
    norm.startsWith('build/') ||
    /^packages\/[^/]+\/dist\//.test(norm) ||
    norm.includes('/dist/') ||
    norm.includes('/build/') ||
    norm.includes('.min.') ||
    norm.endsWith('.map')
  ) {
    return false;
  }
  const base = path.posix.basename(norm).toLowerCase();
  if (BRIEF_LOCKFILES.has(base)) return false;
  const ext = path.posix.extname(norm).toLowerCase();
  return BRIEF_ALLOWED_EXTENSIONS.has(ext);
}

function classifyBriefFile(relPath: string): 'production' | 'test_or_script' | 'config_or_doc' {
  const lower = relPath.toLowerCase();
  const ext = path.posix.extname(lower);
  if (ext === '.md' || ext === '.json' || ext === '.toml' || ext === '.css' || ext === '.html') {
    return 'config_or_doc';
  }
  if (isTestFile(relPath) || isNonProductionPath(relPath)) {
    return 'test_or_script';
  }
  return 'production';
}

function splitIdentifierTokens(raw: string): string[] {
  return raw
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[^A-Za-z0-9]+/g, ' ')
    .toLowerCase()
    .split(/\s+/)
    .filter((tok) => tok.length >= 3 && !BRIEF_STOPWORDS.has(tok));
}

function tokenizeTaskIntent(taskIntent: string): {
  keywords: string[];
  exactIdentifiers: string[];
} {
  const exactSet = new Set<string>();
  const rawIdents = taskIntent.match(/\b[A-Za-z_][A-Za-z0-9_.-]{2,}\b/g) ?? [];
  for (const ident of rawIdents) {
    const clean = ident.replace(/\.(?:ts|tsx|js|jsx|mts|cts|rs|py|sql|md|json)$/i, '').toLowerCase();
    if (clean.length >= 3 && !BRIEF_STOPWORDS.has(clean)) {
      exactSet.add(clean);
    }
  }
  const keywordSet = new Set<string>();
  for (const tok of splitIdentifierTokens(taskIntent)) {
    keywordSet.add(tok);
  }
  return {
    keywords: [...keywordSet],
    exactIdentifiers: [...exactSet],
  };
}

function isContractOrPolicyFile(relPath: string, exportedSymbols: readonly string[]): boolean {
  const base = path.posix.basename(relPath).toLowerCase();
  if (
    base === 'types.ts' ||
    base === 'types.tsx' ||
    base === 'schema.ts' ||
    base === 'schemas.ts' ||
    base === 'riskpolicy.ts' ||
    base === 'config.ts' ||
    base === 'constants.ts' ||
    base.endsWith('.types.ts') ||
    base.endsWith('.d.ts') ||
    relPath.toLowerCase().includes('/types/')
  ) {
    return true;
  }
  return exportedSymbols.some((s) => s.startsWith('type:') || s.startsWith('interface:'));
}

function extractFileStructure(
  relPath: string,
  content: string,
): {
  lineCount: number;
  exportedSymbols: string[];
  importSpecifiers: string[];
  headerSummary: string;
  hasContractExports: boolean;
} {
  const lines = content.split('\n');
  const lineCount = lines.length;
  const headerLines = lines
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .slice(0, 3)
    .join(' | ')
    .slice(0, 220);

  const exportedSymbols: string[] = [];
  const importSpecifiers = new Set<string>();
  let hasContractExports = false;

  const isTsLike = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i.test(relPath);
  if (isTsLike) {
    const kind =
      relPath.endsWith('.tsx') || relPath.endsWith('.jsx')
        ? ts.ScriptKind.TSX
        : ts.ScriptKind.TS;
    const sf = ts.createSourceFile(relPath, content, ts.ScriptTarget.Latest, true, kind);

    const hasExportModifier = (node: ts.Node): boolean => {
      if (!ts.canHaveModifiers(node)) return false;
      const mods = ts.getModifiers(node);
      return Boolean(mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
    };

    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        importSpecifiers.add(node.moduleSpecifier.text);
      } else if (
        ts.isExportDeclaration(node) &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier)
      ) {
        importSpecifiers.add(node.moduleSpecifier.text);
      } else if (ts.isFunctionDeclaration(node) && node.name && hasExportModifier(node)) {
        exportedSymbols.push(`fn:${node.name.text}`);
      } else if (ts.isClassDeclaration(node) && node.name && hasExportModifier(node)) {
        exportedSymbols.push(`class:${node.name.text}`);
      } else if (ts.isInterfaceDeclaration(node) && hasExportModifier(node)) {
        exportedSymbols.push(`interface:${node.name.text}`);
        hasContractExports = true;
      } else if (ts.isTypeAliasDeclaration(node) && hasExportModifier(node)) {
        exportedSymbols.push(`type:${node.name.text}`);
        hasContractExports = true;
      } else if (ts.isEnumDeclaration(node) && hasExportModifier(node)) {
        exportedSymbols.push(`enum:${node.name.text}`);
        hasContractExports = true;
      } else if (ts.isVariableStatement(node) && hasExportModifier(node)) {
        const first = node.declarationList.declarations[0];
        if (first && ts.isIdentifier(first.name)) {
          exportedSymbols.push(`const:${first.name.text}`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  } else if (relPath.endsWith('.rs')) {
    const rsRe = /^\s*pub(?:\([^)]*\))?\s+(?:async\s+)?(fn|struct|enum|trait|type|const)\s+([A-Za-z_][A-Za-z0-9_]*)/gm;
    let m: RegExpExecArray | null = rsRe.exec(content);
    while (m && exportedSymbols.length < 20) {
      exportedSymbols.push(`${m[1]}:${m[2]}`);
      if (m[1] === 'struct' || m[1] === 'enum' || m[1] === 'trait' || m[1] === 'type') {
        hasContractExports = true;
      }
      m = rsRe.exec(content);
    }
  } else if (relPath.endsWith('.py')) {
    const pyRe = /^(def|class)\s+([A-Za-z_][A-Za-z0-9_]*)/gm;
    let m: RegExpExecArray | null = pyRe.exec(content);
    while (m && exportedSymbols.length < 20) {
      exportedSymbols.push(`${m[1]}:${m[2]}`);
      m = pyRe.exec(content);
    }
  } else if (relPath.endsWith('.sql')) {
    const sqlRe = /^\s*CREATE\s+(?:OR\s+REPLACE\s+)?(?:TABLE|VIEW|FUNCTION|INDEX)\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z0-9_."]+)/gim;
    let m: RegExpExecArray | null = sqlRe.exec(content);
    while (m && exportedSymbols.length < 20) {
      exportedSymbols.push(`sql:${m[1]}`);
      m = sqlRe.exec(content);
    }
  }

  return {
    lineCount,
    exportedSymbols: exportedSymbols.slice(0, 20),
    importSpecifiers: [...importSpecifiers],
    headerSummary: headerLines,
    hasContractExports,
  };
}

function resolveBriefImport(
  fromRel: string,
  specifier: string,
  candidateSet: ReadonlySet<string>,
): string | null {
  let base: string | null = null;
  if (specifier.startsWith('.')) {
    base = path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), specifier));
  } else if (specifier.startsWith('@/')) {
    base = path.posix.normalize(path.posix.join('src', specifier.slice(2)));
  }
  if (!base) return null;
  for (const ext of BRIEF_RESOLVE_EXTS) {
    const attempt = `${base}${ext}`;
    if (candidateSet.has(attempt)) return attempt;
  }
  if (base.endsWith('.js')) {
    const stem = base.slice(0, -3);
    for (const ext of ['.ts', '.tsx', '.mts', '.jsx']) {
      if (candidateSet.has(`${stem}${ext}`)) return `${stem}${ext}`;
    }
  }
  return null;
}

async function resolveBriefRunDir(repoPath: string): Promise<string> {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const baselineExists = await pathExists(path.join(repoPath, DEFAULT_BASELINE_REL_PATH));
  const root = baselineExists
    ? path.join(repoPath, '.alchm', 'runs')
    : path.join(await resolveRepoCacheDir(repoPath), 'runs');
  const runDir = path.join(root, `${stamp}-brief`);
  await fs.mkdir(runDir, { recursive: true });
  return runDir;
}

async function writeSanitizedBriefJson(filePath: string, payload: unknown): Promise<void> {
  const serialized = JSON.stringify(payload, null, 2);
  const scrubbed = sanitizeSecrets(serialized, serialized.length + 128);
  await fs.writeFile(filePath, scrubbed, 'utf8');
}

function resolveSemanticTaskIntent(opts: {
  taskQuery?: string;
  objectives: readonly ParsedObjective[];
  dirtyFiles: readonly string[];
}): {
  taskIntent: string;
  taskIntentSource: BriefTaskIntentSource;
  matchedObjective: ParsedObjective | null;
} | null {
  const trimmedQuery = opts.taskQuery?.trim() ?? '';
  if (trimmedQuery.length > 0) {
    const lower = trimmedQuery.toLowerCase();
    const matched =
      opts.objectives.find((o) => o.id.toLowerCase() === lower) ?? null;
    if (matched) {
      return {
        taskIntent: `${matched.id} (${matched.priority}): ${matched.name} — ${matched.specification}`.trim(),
        taskIntentSource: 'explicit_flag',
        matchedObjective: matched,
      };
    }
    return {
      taskIntent: trimmedQuery,
      taskIntentSource: 'explicit_flag',
      matchedObjective: null,
    };
  }

  if (opts.objectives.length > 0) {
    const first = opts.objectives[0];
    const dirtySuffix =
      opts.dirtyFiles.length > 0
        ? ` | Active dirty files: ${opts.dirtyFiles.slice(0, 6).join(', ')}`
        : '';
    return {
      taskIntent: `${first.id} (${first.priority}): ${first.name} — ${first.specification}${dirtySuffix}`.trim(),
      taskIntentSource: 'handoff_objective',
      matchedObjective: first,
    };
  }

  if (opts.dirtyFiles.length > 0) {
    return {
      taskIntent: `Complete and verify active working-tree changes in: ${opts.dirtyFiles.slice(0, 8).join(', ')}`,
      taskIntentSource: 'working_tree',
      matchedObjective: null,
    };
  }

  return null;
}

function buildFailClosedSemanticBrief(opts: {
  executionStatus: SemanticBriefExecutionStatus;
  model: string;
  taskIntent: string;
  taskIntentSource: BriefTaskIntentSource;
  maxTokens: number;
  error: string;
  runDir: string | null;
  durationMs: number;
  stateChars?: number;
  shortlistedCount?: number;
}): TaskBriefResult {
  const semantic: SemanticBriefRankingArtifact = {
    passed: false,
    executionStatus: opts.executionStatus,
    model: opts.model,
    durationMs: opts.durationMs,
    taskIntent: opts.taskIntent,
    taskIntentSource: opts.taskIntentSource,
    stateChars: opts.stateChars ?? 0,
    shortlistedCount: opts.shortlistedCount ?? 0,
    survivingCount: 0,
    prunedCount: 0,
    contextSufficientForSafeStart: null,
    contextGap: true,
    contextGapReasons: [opts.error],
    editTargets: [],
    contractsAndInvariants: [],
    verificationTargets: [],
    prunedNoise: [],
    runDir: opts.runDir,
    error: opts.error,
  };
  return {
    taskId: null,
    objectiveName: null,
    estimatedTokens: 0,
    maxTokens: opts.maxTokens,
    hotspotFiles: [],
    xml: '',
    semantic,
  };
}

function renderRankedEntryXml(item: RankedBriefCandidate): string {
  const p = item.probabilities;
  return `    <file id="${escapeXml(item.id)}" path="${escapeXml(item.path)}" utility="${item.utilityScore.toFixed(2)}" p_edit="${p.primary_edit_target.toFixed(2)}" p_contract="${p.load_bearing_contract_or_caller.toFixed(2)}" p_test="${p.verification_or_test_harness.toFixed(2)}" p_noise="${p.noise_or_tangential.toFixed(2)}" />`;
}

export async function compileSemanticTaskBrief(
  rawRepoPath: string,
  options: CompileSemanticTaskBriefOptions = {},
): Promise<TaskBriefResult> {
  const startedAt = Date.now();
  const repoPath = path.resolve(rawRepoPath);
  const maxTokens = options.maxTokens ?? DEFAULT_BRIEF_MAX_TOKENS;
  const maxChars = maxTokens * 4 - 80;
  const model = options.model ?? JEV_DEFAULT_MODEL;
  const timeoutMs = options.timeoutMs ?? 15_000;

  const handoffPath = path.join(repoPath, DEFAULT_HANDOFF_FILENAME);
  const [intake, baseline, handoffRaw, repoConfig, recentRes] = await Promise.all([
    inspectCodebase(repoPath),
    readBaselineArtifact(repoPath),
    (await pathExists(handoffPath))
      ? fs.readFile(handoffPath, 'utf8').catch(() => '')
      : Promise.resolve(''),
    loadCrucibleRepoConfig(repoPath),
    runSubprocess(
      'git',
      ['--no-optional-locks', 'diff', '--name-only', 'HEAD~1..HEAD'],
      { cwd: repoPath, timeoutMs: 4_000 },
    ),
  ]);

  const resolveRoot = intake.gitRoot ?? repoPath;
  const cleanDirty = [
    ...intake.dirtyTrackedFiles,
    ...intake.untrackedSourceFiles,
  ].filter((f) => {
    const norm = f.replace(/\\/g, '/').replace(/^\.\//, '');
    return !norm.startsWith('.alchm/') && !isEphemeralCrucibleCachePath(norm);
  });

  const objectives = parseObjectives(handoffRaw);
  const resolvedIntent = resolveSemanticTaskIntent({
    taskQuery: options.taskQuery,
    objectives,
    dirtyFiles: cleanDirty,
  });

  if (!resolvedIntent) {
    return buildFailClosedSemanticBrief({
      executionStatus: 'no-task-intent',
      model,
      taskIntent: '',
      taskIntentSource: 'explicit_flag',
      maxTokens,
      error:
        'No task intent found. Pass --task "<query>" or add an active objective to NEXT_SESSION_PROMPT.md.',
      runDir: null,
      durationMs: Date.now() - startedAt,
    });
  }

  const apiKey = process.env['TYPESAFE_API_KEY'];
  if (!hasPlausibleApiKey(apiKey) || !apiKey) {
    return buildFailClosedSemanticBrief({
      executionStatus: 'no-credentials',
      model,
      taskIntent: resolvedIntent.taskIntent,
      taskIntentSource: resolvedIntent.taskIntentSource,
      maxTokens,
      error: 'TYPESAFE_API_KEY missing or invalid; semantic brief failed closed.',
      runDir: null,
      durationMs: Date.now() - startedAt,
    });
  }

  const allFiles = (await walkRepoFiles(resolveRoot)).filter(isBriefCandidatePathAllowed);
  if (allFiles.length === 0) {
    return buildFailClosedSemanticBrief({
      executionStatus: 'no-candidates',
      model,
      taskIntent: resolvedIntent.taskIntent,
      taskIntentSource: resolvedIntent.taskIntentSource,
      maxTokens,
      error: 'No eligible source, config, or doc files found for semantic ranking.',
      runDir: null,
      durationMs: Date.now() - startedAt,
    });
  }

  const candidateSet = new Set<string>(allFiles);
  const dirtySet = new Set<string>(cleanDirty.map((f) => f.replace(/\\/g, '/')));
  const recentSet = new Set<string>(
    recentRes.exitCode === 0
      ? recentRes.stdout
          .split('\n')
          .map((l) => l.trim().replace(/\\/g, '/'))
          .filter(Boolean)
      : [],
  );
  const handoffTargetSet = new Set<string>(
    resolvedIntent.matchedObjective
      ? resolvedIntent.matchedObjective.targetFiles.map((t) =>
          t.replace(/\\/g, '/').replace(/^\.\//, ''),
        )
      : [],
  );

  const { keywords, exactIdentifiers } = tokenizeTaskIntent(resolvedIntent.taskIntent);

  const cheapScore = (rel: string): number => {
    const lower = rel.toLowerCase();
    const base = path.posix.basename(lower);
    const stem = path.posix.basename(lower, path.posix.extname(lower));
    const pathTokens = new Set(splitIdentifierTokens(rel));
    let score = 0;
    if (handoffTargetSet.has(rel)) score += 10;
    if (dirtySet.has(rel)) score += 6;
    if (recentSet.has(rel)) score += 2;
    if (matchesGlobList(rel, repoConfig.highRiskGlobs)) score += 1.5;
    for (const id of exactIdentifiers) {
      if (stem === id || base === id) score += 12;
      else if (lower.includes(id)) score += 5;
    }
    for (const kw of keywords) {
      if (stem.includes(kw)) score += 4;
      else if (pathTokens.has(kw)) score += 2.5;
    }
    return score;
  };

  let filesToRead = allFiles;
  if (allFiles.length > 450) {
    filesToRead = [...allFiles]
      .sort((a, b) => {
        const diff = cheapScore(b) - cheapScore(a);
        return diff !== 0 ? diff : a.localeCompare(b);
      })
      .slice(0, 450);
  }

  interface IndexedFile {
    path: string;
    fileClass: 'production' | 'test_or_script' | 'config_or_doc';
    content: string;
    lineCount: number;
    exportedSymbols: string[];
    hasContractExports: boolean;
    directImports: string[];
    headerSummary: string;
    diffPreview: string;
    score: number;
    signals: string[];
  }

  const indexed = await mapWithConcurrency(
    filesToRead,
    MAX_FILE_CONCURRENCY,
    async (rel): Promise<IndexedFile | null> => {
      try {
        const fullPath = path.resolve(resolveRoot, rel);
        if (!fullPath.startsWith(resolveRoot + path.sep)) return null;
        const raw = await fs.readFile(fullPath, 'utf8');
        const sliced = raw.length > 24_000 ? raw.slice(0, 24_000) : raw;
        const structure = extractFileStructure(rel, sliced);
        const directImports: string[] = [];
        for (const spec of structure.importSpecifiers) {
          const resolved = resolveBriefImport(rel, spec, candidateSet);
          if (resolved && resolved !== rel && !directImports.includes(resolved)) {
            directImports.push(resolved);
          }
        }

        let diffPreview = '';
        if (dirtySet.has(rel)) {
          const dRes = await runSubprocess(
            'git',
            ['--no-optional-locks', 'diff', '--unified=1', 'HEAD', '--', rel],
            { cwd: resolveRoot, timeoutMs: 3_000 },
          );
          if (dRes.exitCode === 0 && dRes.stdout.trim()) {
            const changedLines = dRes.stdout
              .split('\n')
              .filter(
                (l) =>
                  (l.startsWith('+') && !l.startsWith('+++')) ||
                  (l.startsWith('-') && !l.startsWith('---')),
              )
              .slice(0, 12)
              .join('\n');
            diffPreview = sanitizeSecrets(changedLines, 260);
          }
        }

        const lowerPath = rel.toLowerCase();
        const stem = path.posix.basename(lowerPath, path.posix.extname(lowerPath));
        const lowerBody = sliced.toLowerCase();
        const signals: string[] = [];
        let score = 0;

        if (handoffTargetSet.has(rel)) {
          score += 10;
          signals.push('handoff_target');
        }
        if (dirtySet.has(rel)) {
          score += 6;
          signals.push('dirty_working_tree');
        }
        if (recentSet.has(rel)) {
          score += 2;
          signals.push('recent_commit');
        }
        if (matchesGlobList(rel, repoConfig.highRiskGlobs)) {
          score += 1.5;
          signals.push('high_risk_policy');
        }

        const matchedIdents: string[] = [];
        for (const id of exactIdentifiers) {
          if (stem === id) {
            score += 14;
            matchedIdents.push(id);
          } else if (lowerPath.includes(id)) {
            score += 6;
            matchedIdents.push(id);
          }
        }
        if (matchedIdents.length > 0) {
          signals.push(`path_match:${matchedIdents.slice(0, 3).join(',')}`);
        }

        const matchedExports: string[] = [];
        for (const sym of structure.exportedSymbols) {
          const symName = sym.includes(':') ? sym.split(':')[1] : sym;
          const lowerSym = symName.toLowerCase();
          if (exactIdentifiers.includes(lowerSym)) {
            score += 6;
            matchedExports.push(symName);
          } else if (keywords.some((kw) => lowerSym.includes(kw))) {
            score += 3;
            matchedExports.push(symName);
          }
        }
        if (matchedExports.length > 0) {
          signals.push(`export_match:${matchedExports.slice(0, 3).join(',')}`);
        }

        let bodyHits = 0;
        for (const kw of keywords) {
          if (lowerBody.includes(kw)) {
            bodyHits += 1;
          }
        }
        if (bodyHits > 0) {
          score += Math.min(8, bodyHits * 1.5);
          signals.push(`body_kw:${bodyHits}/${keywords.length}`);
        }

        return {
          path: rel,
          fileClass: classifyBriefFile(rel),
          content: sliced,
          lineCount: structure.lineCount,
          exportedSymbols: structure.exportedSymbols,
          hasContractExports:
            structure.hasContractExports || isContractOrPolicyFile(rel, structure.exportedSymbols),
          directImports,
          headerSummary: structure.headerSummary,
          diffPreview,
          score: Number(score.toFixed(2)),
          signals,
        };
      } catch {
        return null;
      }
    },
  );

  const validFiles: IndexedFile[] = [];
  const byPath = new Map<string, IndexedFile>();
  const callersByFile = new Map<string, string[]>();

  for (const item of indexed) {
    if (!item) continue;
    validFiles.push(item);
    byPath.set(item.path, item);
  }

  for (const item of validFiles) {
    for (const imp of item.directImports) {
      const existing = callersByFile.get(imp);
      if (existing) {
        if (!existing.includes(item.path)) existing.push(item.path);
      } else {
        callersByFile.set(imp, [item.path]);
      }
    }
  }

  // Stage 1 1-hop import/caller expansion from top non-doc code seeds
  const seeds = [...validFiles]
    .filter((f) => f.fileClass !== 'config_or_doc' && f.score > 0)
    .sort((a, b) => {
      const diff = b.score - a.score;
      return diff !== 0 ? diff : a.path.localeCompare(b.path);
    })
    .slice(0, 6);

  for (const seed of seeds) {
    const seedBase = path.posix.basename(seed.path);
    for (const impPath of seed.directImports) {
      const target = byPath.get(impPath);
      if (!target) continue;
      const bonus = target.hasContractExports ? 7 : 4;
      target.score = Number((target.score + bonus).toFixed(2));
      const tag = `1hop_import_of:${seedBase}`;
      if (!target.signals.includes(tag)) target.signals.push(tag);
    }
    const callers = callersByFile.get(seed.path) ?? [];
    for (const callerPath of callers) {
      const caller = byPath.get(callerPath);
      if (!caller) continue;
      const isTestOrHarness = caller.fileClass === 'test_or_script';
      const bonus = isTestOrHarness ? 5.5 : 3.5;
      caller.score = Number((caller.score + bonus).toFixed(2));
      const tag = isTestOrHarness ? `1hop_test_of:${seedBase}` : `1hop_caller_of:${seedBase}`;
      if (!caller.signals.includes(tag)) caller.signals.push(tag);
    }
  }

  const positiveMatches = validFiles.filter((f) => f.score > 0);
  const sortedCandidates = [...validFiles].sort((a, b) => {
    const diff = b.score - a.score;
    return diff !== 0 ? diff : a.path.localeCompare(b.path);
  });

  let shortlisted = sortedCandidates.slice(0, JEV_BRIEF_MAX_CANDIDATES);
  // On obscure/unmatched queries with <5 positive hits, pad with landmarks up to 6 so Jev can judge sufficiency
  if (positiveMatches.length < 5) {
    const chosenPaths = new Set<string>(positiveMatches.map((f) => f.path));
    const padded = [...positiveMatches].sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
    const landmarkPriority = (rel: string): number => {
      const lower = rel.toLowerCase();
      if (lower.endsWith('types.ts')) return 0;
      if (lower.includes('riskpolicy')) return 1;
      if (lower.endsWith('package.json')) return 2;
      if (lower.startsWith('src/cli/')) return 3;
      if (classifyBriefFile(rel) === 'production') return 4;
      return 5;
    };
    const landmarks = validFiles
      .filter((f) => !chosenPaths.has(f.path))
      .sort((a, b) => landmarkPriority(a.path) - landmarkPriority(b.path) || a.path.localeCompare(b.path));
    for (const lm of landmarks) {
      if (padded.length >= 6) break;
      if (!lm.signals.includes('fallback_landmark')) lm.signals.push('fallback_landmark');
      padded.push(lm);
      chosenPaths.add(lm.path);
    }
    shortlisted = padded;
  }

  const cards: BriefCandidateCard[] = shortlisted.map((f, idx) => ({
    id: `c${String(idx + 1).padStart(2, '0')}`,
    path: f.path,
    lineCount: f.lineCount,
    fileClass: f.fileClass,
    deterministicScore: f.score,
    recallSignals: f.signals,
    exportedSymbols: f.exportedSymbols,
    directImports: f.directImports.slice(0, 10),
    directCallers: (callersByFile.get(f.path) ?? []).slice(0, 10),
    headerSummary: f.headerSummary,
    diffPreview: f.diffPreview,
  }));

  const invMatch = /<hard_invariants>([\s\S]*?)<\/hard_invariants>/i.exec(handoffRaw);
  const activeInvariants: string[] = [];
  if (invMatch) {
    const invRe = /<invariant\b[^>]*\bid="([^"]+)"[^>]*>([\s\S]*?)<\/invariant>/gi;
    let im: RegExpExecArray | null = invRe.exec(invMatch[1]);
    while (im && activeInvariants.length < 6) {
      const cleanBody = im[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      if (cleanBody) {
        activeInvariants.push(`${im[1]}: ${cleanBody.slice(0, 180)}`);
      }
      im = invRe.exec(invMatch[1]);
    }
  }

  const built = buildJevBriefRankingRequest({
    repo: intake.repoName,
    branch: intake.canonicalBaseBranch ?? intake.branch,
    taskIntent: resolvedIntent.taskIntent,
    activeInvariants,
    candidates: cards,
    model,
  });

  const runDir = await resolveBriefRunDir(repoPath);
  await writeSanitizedBriefJson(path.join(runDir, 'jev-request.json'), built.request);

  const endpoint =
    process.env['ALCHM_TYPESAFE_API_URL'] || 'https://api.typesafe.ai/v1/systemone';
  const fetchStarted = Date.now();
  let rawResponse: unknown;

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(built.request),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      throw new Error(`TypeSafe HTTP ${res.status}`);
    }
    rawResponse = parseJsonUnknown(await res.text());
    await writeSanitizedBriefJson(path.join(runDir, 'jev-response.json'), rawResponse);

    const evaluated = evaluateJevBriefRankingResponse({ built, rawResponse });
    const durationMs = Date.now() - fetchStarted;

    const semantic: SemanticBriefRankingArtifact = {
      passed: true,
      executionStatus: 'ok',
      model,
      durationMs,
      taskIntent: resolvedIntent.taskIntent,
      taskIntentSource: resolvedIntent.taskIntentSource,
      stateChars: built.stateChars,
      shortlistedCount: built.cards.length,
      survivingCount: evaluated.survivingCount,
      prunedCount: evaluated.prunedCount,
      contextSufficientForSafeStart: evaluated.contextSufficientForSafeStart,
      contextGap: evaluated.contextGap,
      contextGapReasons: evaluated.contextGapReasons,
      editTargets: evaluated.editTargets,
      contractsAndInvariants: evaluated.contractsAndInvariants,
      verificationTargets: evaluated.verificationTargets,
      prunedNoise: evaluated.prunedNoise,
      runDir,
    };

    await writeSanitizedBriefJson(path.join(runDir, 'ranking.json'), semantic);

    // Build compact <task_brief mode="semantic"> XML with top surviving symbol snippets
    const specHints = [...new Set(keywords)];
    const snippetSources = [
      ...evaluated.editTargets.slice(0, 2),
      ...evaluated.contractsAndInvariants.slice(0, 2),
    ];
    const snippetBlocks: string[] = [];
    for (const src of snippetSources) {
      const indexedMatch = byPath.get(src.path);
      if (!indexedMatch) continue;
      const extracted = extractSymbolSnippet(src.path, indexedMatch.content, 1, specHints);
      const symAttr = extracted.symbol ? ` symbol="${escapeXml(extracted.symbol)}"` : '';
      const cleanSnippet = sanitizeSecrets(extracted.snippet, 650);
      snippetBlocks.push(
        `    <snippet file="${escapeXml(src.path)}" role="${escapeXml(src.dominantRole)}"${symAttr} lines="L${extracted.startLine}-L${extracted.endLine}">\n${escapeXml(cleanSnippet)}\n    </snippet>`,
      );
    }

    const occupiedPorts = intake.ports.filter((p) => p.occupied).map((p) => p.port);
    const headerLines = [
      `<task_brief repo="${escapeXml(intake.repoName)}" branch="${escapeXml(intake.canonicalBaseBranch ?? intake.branch)}" head="${escapeXml(intake.headSha.slice(0, 8))}" mode="semantic">`,
      `  <hygiene dirty="${cleanDirty.length}" occupied_ports="${occupiedPorts.join(',') || 'none'}" seal="${baseline ? baseline.sealSha256.slice(0, 12) : 'none'}" health="${baseline?.health.overall ?? 0}" />`,
      `  <semantic_ranking model="${escapeXml(model)}" shortlisted="${built.cards.length}" surviving="${evaluated.survivingCount}" pruned="${evaluated.prunedCount}" sufficient="${evaluated.contextSufficientForSafeStart.toFixed(2)}" context_gap="${evaluated.contextGap ? 'true' : 'false'}" duration_ms="${durationMs}" />`,
      `  <intent source="${escapeXml(resolvedIntent.taskIntentSource)}">${escapeXml(sanitizeSecrets(resolvedIntent.taskIntent, 360))}</intent>`,
    ];
    if (evaluated.contextGap) {
      headerLines.push(
        `  <context_gap>${escapeXml(evaluated.contextGapReasons.join('; '))}</context_gap>`,
      );
    }
    headerLines.push(
      `  <edit_targets count="${evaluated.editTargets.length}">`,
      ...evaluated.editTargets.slice(0, 6).map(renderRankedEntryXml),
      `  </edit_targets>`,
      `  <contracts_and_invariants count="${evaluated.contractsAndInvariants.length}">`,
      ...evaluated.contractsAndInvariants.slice(0, 6).map(renderRankedEntryXml),
      `  </contracts_and_invariants>`,
      `  <verification_targets count="${evaluated.verificationTargets.length}">`,
      ...evaluated.verificationTargets.slice(0, 5).map(renderRankedEntryXml),
      `  </verification_targets>`,
    );

    const closing = `</task_brief>`;
    let xml =
      snippetBlocks.length > 0
        ? `${headerLines.join('\n')}\n  <hotspots>\n${snippetBlocks.join('\n')}\n  </hotspots>\n${closing}`
        : `${headerLines.join('\n')}\n${closing}`;

    while (xml.length > maxChars && snippetBlocks.length > 0) {
      snippetBlocks.pop();
      xml =
        snippetBlocks.length > 0
          ? `${headerLines.join('\n')}\n  <hotspots>\n${snippetBlocks.join('\n')}\n  </hotspots>\n${closing}`
          : `${headerLines.join('\n')}\n${closing}`;
    }
    if (xml.length > maxChars) {
      xml = `${xml.slice(0, maxChars - closing.length - 12)}\n${closing}`;
    }
    xml = sanitizeSecrets(xml, xml.length + 128);

    const estimatedTokens = Math.ceil(xml.length / 4);
    await recordLocalSavingsEvent({
      kind: 'brief',
      repoName: intake.repoName,
      tokensSaved: Math.max(0, 4500 - estimatedTokens),
      timeSavedMs: 1200,
    });

    const hotspotFiles = [
      ...evaluated.editTargets.map((x) => x.path),
      ...evaluated.contractsAndInvariants.map((x) => x.path),
      ...evaluated.verificationTargets.map((x) => x.path),
    ].slice(0, 8);

    return {
      taskId: resolvedIntent.matchedObjective?.id ?? null,
      objectiveName:
        resolvedIntent.matchedObjective?.name ?? resolvedIntent.taskIntent.slice(0, 80),
      estimatedTokens,
      maxTokens,
      hotspotFiles,
      xml,
      semantic,
    };
  } catch (err) {
    const durationMs = Date.now() - fetchStarted;
    const rawMsg = err instanceof Error ? err.message : String(err);
    const cleanMsg = sanitizeSecrets(rawMsg, 260);
    const errKind = classifyRunnerError(cleanMsg);
    const failedResult = buildFailClosedSemanticBrief({
      executionStatus: errKind === 'auth' ? 'auth-error' : 'runner-error',
      model,
      taskIntent: resolvedIntent.taskIntent,
      taskIntentSource: resolvedIntent.taskIntentSource,
      maxTokens,
      error: cleanMsg,
      runDir,
      durationMs,
      stateChars: built.stateChars,
      shortlistedCount: built.cards.length,
    });
    if (failedResult.semantic) {
      await writeSanitizedBriefJson(path.join(runDir, 'ranking.json'), failedResult.semantic);
    }
    return failedResult;
  }
}
