import fs from 'node:fs/promises';
import path from 'node:path';
import ts from 'typescript';
import type { TaskBriefResult } from './types';
import { pathExists } from './fsWalk';
import { inspectCodebase } from './intake';
import { DEFAULT_HANDOFF_FILENAME } from './handoff';
import { readBaselineArtifact } from './ratchet';
import { recordLocalSavingsEvent } from './cloud';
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
