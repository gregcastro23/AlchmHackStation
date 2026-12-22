import fs from 'node:fs/promises';
import path from 'node:path';
import ts from 'typescript';
import type {
  AssertionSite,
  AssertionsScanResult,
  FileAssertionsSummary,
  HotspotEntry,
  SplitCounter,
} from '../types';
import {
  isNonProductionPath,
  mapWithConcurrency,
  MAX_FILE_CONCURRENCY,
  walkRepoFiles,
} from '../fsWalk';
import { matchesGlobList } from '../riskPolicy';
import { loadTsconfigGraphConfig } from './deadModuleScanner';

const TS_EXTENSIONS: ReadonlySet<string> = new Set(['.ts', '.tsx', '.mts', '.cts']);

function createSplitCounter(): SplitCounter {
  return { total: 0, production: 0, test: 0 };
}

function addSplit(counter: SplitCounter, isTest: boolean, amount = 1): void {
  counter.total += amount;
  if (isTest) counter.test += amount;
  else counter.production += amount;
}

function unwrapParens(node: ts.Expression): ts.Expression {
  let current = node;
  while (ts.isParenthesizedExpression(current)) {
    current = current.expression;
  }
  return current;
}

function isAssertionNode(node: ts.Node): node is ts.AsExpression | ts.TypeAssertion {
  return ts.isAsExpression(node) || ts.isTypeAssertionExpression(node);
}

function isNestedInsideAssertion(node: ts.Node): boolean {
  let parent: ts.Node | undefined = node.parent;
  while (parent && ts.isParenthesizedExpression(parent)) {
    parent = parent.parent;
  }
  return Boolean(parent && isAssertionNode(parent));
}

function isConstTypeReference(typeNode: ts.TypeNode): boolean {
  return (
    ts.isTypeReferenceNode(typeNode) &&
    ts.isIdentifier(typeNode.typeName) &&
    typeNode.typeName.text === 'const'
  );
}

function containsAnyKeyword(typeNode: ts.TypeNode): boolean {
  return typeNode.kind === ts.SyntaxKind.AnyKeyword;
}

function getLineAndCol(sf: ts.SourceFile, pos: number): { line: number; column: number; snippet: string } {
  const lc = sf.getLineAndCharacterOfPosition(pos);
  const lines = sf.text.split('\n');
  const rawLine = lines[lc.line] ?? '';
  return {
    line: lc.line + 1,
    column: lc.character + 1,
    snippet: rawLine.trim().slice(0, 140),
  };
}

export function scanSourceAssertions(
  relPath: string,
  content: string,
  excludeGlobs: readonly string[] = [],
): FileAssertionsSummary {
  const isTest =
    isNonProductionPath(relPath) ||
    (excludeGlobs.length > 0 && matchesGlobList(relPath, excludeGlobs));
  const scriptKind = relPath.endsWith('.tsx') || relPath.endsWith('.jsx')
    ? ts.ScriptKind.TSX
    : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(relPath, content, ts.ScriptTarget.Latest, true, scriptKind);

  let asAny = 0;
  let asUnknownAs = 0;
  let singleAs = 0;
  let asConst = 0;
  let nonNullBang = 0;
  const sites: AssertionSite[] = [];

  const visit = (node: ts.Node): void => {
    if (isAssertionNode(node)) {
      if (!isNestedInsideAssertion(node)) {
        const inner = unwrapParens(node.expression);
        const pos = getLineAndCol(sf, node.getStart(sf));
        if (isConstTypeReference(node.type)) {
          asConst += 1;
          sites.push({ file: relPath, line: pos.line, column: pos.column, kind: 'asConst', isTest, snippet: pos.snippet });
        } else if (isAssertionNode(inner)) {
          if (containsAnyKeyword(node.type)) {
            asAny += 1;
            sites.push({ file: relPath, line: pos.line, column: pos.column, kind: 'asAny', isTest, snippet: pos.snippet });
          } else {
            asUnknownAs += 1;
            sites.push({ file: relPath, line: pos.line, column: pos.column, kind: 'asUnknownAs', isTest, snippet: pos.snippet });
          }
        } else if (containsAnyKeyword(node.type)) {
          asAny += 1;
          sites.push({ file: relPath, line: pos.line, column: pos.column, kind: 'asAny', isTest, snippet: pos.snippet });
        } else {
          singleAs += 1;
          sites.push({ file: relPath, line: pos.line, column: pos.column, kind: 'singleAs', isTest, snippet: pos.snippet });
        }
      }
    } else if (node.kind === ts.SyntaxKind.AnyKeyword) {
      const parent = node.parent;
      // Avoid double-counting `x as any` / `<any>x` already counted above.
      if (!parent || !isAssertionNode(parent)) {
        const pos = getLineAndCol(sf, node.getStart(sf));
        asAny += 1;
        sites.push({ file: relPath, line: pos.line, column: pos.column, kind: 'asAny', isTest, snippet: pos.snippet });
      }
    } else if (ts.isNonNullExpression(node)) {
      const pos = getLineAndCol(sf, node.getStart(sf));
      nonNullBang += 1;
      sites.push({ file: relPath, line: pos.line, column: pos.column, kind: 'nonNullBang', isTest, snippet: pos.snippet });
    }

    ts.forEachChild(node, visit);
  };

  visit(sf);

  return { file: relPath, isTest, asAny, asUnknownAs, singleAs, asConst, nonNullBang, sites };
}

export interface ScanAssertionsOptions {
  subDirs?: string[];
  datalessSet?: ReadonlySet<string>;
}

export async function scanAssertions(
  repoPath: string,
  options: ScanAssertionsOptions = {},
): Promise<AssertionsScanResult> {
  const datalessSet = options.datalessSet ?? new Set<string>();
  const [files, tsconfig] = await Promise.all([
    walkRepoFiles(repoPath, {
      subDirs: options.subDirs,
      extensions: TS_EXTENSIONS,
      datalessSet,
    }),
    loadTsconfigGraphConfig(repoPath, datalessSet),
  ]);

  const targetFiles = files.filter((f) => !f.endsWith('.d.ts'));

  const summaries = await mapWithConcurrency(targetFiles, MAX_FILE_CONCURRENCY, async (relPath) => {
    try {
      const content = await fs.readFile(path.join(repoPath, relPath), 'utf8');
      return scanSourceAssertions(relPath, content, tsconfig.excludeGlobs);
    } catch {
      return null;
    }
  });

  const asAny = createSplitCounter();
  const asUnknownAs = createSplitCounter();
  const singleAs = createSplitCounter();
  const asConst = createSplitCounter();
  const nonNullBang = createSplitCounter();
  const totalAssertionSites = createSplitCounter();
  const hotspots: HotspotEntry[] = [];

  let filesScanned = 0;
  let productionFilesScanned = 0;
  for (const summary of summaries) {
    if (!summary) continue;
    filesScanned += 1;
    if (!summary.isTest) productionFilesScanned += 1;
    addSplit(asAny, summary.isTest, summary.asAny);
    addSplit(asUnknownAs, summary.isTest, summary.asUnknownAs);
    addSplit(singleAs, summary.isTest, summary.singleAs);
    addSplit(asConst, summary.isTest, summary.asConst);
    addSplit(nonNullBang, summary.isTest, summary.nonNullBang);

    const fileTotal = summary.asAny + summary.asUnknownAs + summary.singleAs + summary.nonNullBang;
    addSplit(totalAssertionSites, summary.isTest, fileTotal);

    if (fileTotal > 0) {
      const firstActionable = summary.sites.find((s) => s.kind !== 'asConst') ?? summary.sites[0];
      hotspots.push({
        file: summary.file,
        count: fileTotal,
        isTest: summary.isTest,
        sampleLine: firstActionable?.line ?? 1,
        sampleSnippet: firstActionable?.snippet ?? '',
      });
    }
  }

  hotspots.sort((a, b) => b.count - a.count || a.file.localeCompare(b.file));

  return {
    filesScanned,
    productionFilesScanned,
    asAny,
    asUnknownAs,
    singleAs,
    asConst,
    nonNullBang,
    totalAssertionSites,
    hotspots: hotspots.slice(0, 25),
  };
}
