import fs from 'node:fs/promises';
import path from 'node:path';
import ts from 'typescript';
import type {
  HotspotEntry,
  SplitCounter,
  WireBoundaryScanResult,
  WireBoundaryViolation,
} from '../types';
import {
  isNonProductionPath,
  mapWithConcurrency,
  MAX_FILE_CONCURRENCY,
  walkRepoFiles,
} from '../fsWalk';
import { matchesGlobList } from '../riskPolicy';
import { loadTsconfigGraphConfig } from './deadModuleScanner';

const JS_TS_EXTENSIONS: ReadonlySet<string> = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
]);

const PARSER_GUARD_RE =
  /(?:(?<!\bJSON)\.parse\(|\.safeParse\(|readJson\(|safeReadJson\(|parseJsonUnknown\(|parseJson\(|validate[A-Z]\w*\(|isRecord\(|typeof\s+\w+\s*===)/;

function createSplitCounter(): SplitCounter {
  return { total: 0, production: 0, test: 0 };
}

function addSplit(counter: SplitCounter, isTest: boolean, amount = 1): void {
  counter.total += amount;
  if (isTest) counter.test += amount;
  else counter.production += amount;
}

function unwrapParensAndAwait(node: ts.Expression): ts.Expression {
  let current = node;
  while (ts.isParenthesizedExpression(current) || ts.isAwaitExpression(current)) {
    current = current.expression;
  }
  return current;
}

function containsTextCall(node: ts.Node): boolean {
  let found = false;
  const visit = (n: ts.Node): void => {
    if (found) return;
    if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      n.expression.name.text === 'text'
    ) {
      found = true;
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return found;
}

function classifyJsonCastCall(
  expr: ts.Expression,
): 'bare_response_json_cast' | 'json_parse_cast' | null {
  const inner = unwrapParensAndAwait(expr);
  if (!ts.isCallExpression(inner)) return null;

  if (ts.isPropertyAccessExpression(inner.expression)) {
    const method = inner.expression.name.text;
    if (method === 'json') return 'bare_response_json_cast';
    if (
      method === 'parse' &&
      ts.isIdentifier(inner.expression.expression) &&
      inner.expression.expression.text === 'JSON'
    ) {
      // Treat `JSON.parse(await res.text()) as T` as a wire JSON cast to block res.text() bypasses
      const arg = inner.arguments[0];
      if (arg && containsTextCall(arg)) {
        return 'bare_response_json_cast';
      }
      return 'json_parse_cast';
    }
  }
  return null;
}

function isRequestJsonCall(expr: ts.Expression): boolean {
  const inner = unwrapParensAndAwait(expr);
  if (!ts.isCallExpression(inner)) return false;
  if (!ts.isPropertyAccessExpression(inner.expression)) return false;

  const prop = inner.expression;
  if (prop.name.text === 'json') {
    const receiverText = prop.expression.getText();
    return /^(?:req|request|ctx\.req|event\.req)$/i.test(receiverText);
  }
  if (
    prop.name.text === 'parse' &&
    ts.isIdentifier(prop.expression) &&
    prop.expression.text === 'JSON' &&
    inner.arguments.length >= 1
  ) {
    const argText = inner.arguments[0].getText();
    return /(?:body|payload|raw)/i.test(argText);
  }
  return false;
}

function isUnknownTypeNode(typeNode: ts.TypeNode | undefined): boolean {
  if (!typeNode) return true;
  return typeNode.kind === ts.SyntaxKind.UnknownKeyword;
}

function isRouteOrServerFile(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, '/');
  return (
    /(?:^|\/)(?:route|middleware|server)\.[cm]?[jt]sx?$/i.test(norm) ||
    /(?:^|\/)api\//.test(norm) ||
    /vite\.config\.[cm]?[jt]s$/i.test(norm)
  );
}

function isExportedFunction(fn: ts.Node): boolean {
  if (ts.canHaveModifiers(fn)) {
    const mods = ts.getModifiers(fn);
    if (mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) {
      return true;
    }
  }
  return false;
}

function returnsOrAssignsUnknown(node: ts.Node, fn: ts.FunctionLikeDeclaration): boolean {
  // Check if `const value: unknown = await req.json();`
  const parent = node.parent;
  if (
    parent &&
    ts.isVariableDeclaration(parent) &&
    parent.type &&
    parent.type.kind === ts.SyntaxKind.UnknownKeyword
  ) {
    return true;
  }
  if (fn.type && /\bunknown\b/.test(fn.type.getText())) {
    return true;
  }
  return false;
}

function enclosingFunctionHasGuard(node: ts.Node, sf: ts.SourceFile): boolean {
  let current: ts.Node | undefined = node.parent;
  while (current) {
    if (
      ts.isFunctionDeclaration(current) ||
      ts.isFunctionExpression(current) ||
      ts.isArrowFunction(current) ||
      ts.isMethodDeclaration(current)
    ) {
      const fnText = current.body ? current.body.getText(sf) : '';
      if (PARSER_GUARD_RE.test(fnText)) return true;
      // Non-exported helper that explicitly narrows req.json() to `unknown` inside a guarded route file
      if (
        !isExportedFunction(current) &&
        returnsOrAssignsUnknown(node, current) &&
        PARSER_GUARD_RE.test(sf.text)
      ) {
        return true;
      }
      return false;
    }
    current = current.parent;
  }
  return PARSER_GUARD_RE.test(sf.text);
}

function getLineInfo(sf: ts.SourceFile, pos: number): { line: number; column: number; snippet: string } {
  const lc = sf.getLineAndCharacterOfPosition(pos);
  const lines = sf.text.split('\n');
  return {
    line: lc.line + 1,
    column: lc.character + 1,
    snippet: (lines[lc.line] ?? '').trim().slice(0, 140),
  };
}

export function scanSourceWireBoundaries(
  relPath: string,
  content: string,
  excludeGlobs: readonly string[] = [],
): WireBoundaryViolation[] {
  const isTest =
    isNonProductionPath(relPath) ||
    (excludeGlobs.length > 0 && matchesGlobList(relPath, excludeGlobs));
  const isServerRoute = isRouteOrServerFile(relPath);
  const scriptKind =
    relPath.endsWith('.tsx') || relPath.endsWith('.jsx')
      ? ts.ScriptKind.TSX
      : relPath.endsWith('.ts') || relPath.endsWith('.mts') || relPath.endsWith('.cts')
        ? ts.ScriptKind.TS
        : ts.ScriptKind.JS;
  const sf = ts.createSourceFile(relPath, content, ts.ScriptTarget.Latest, true, scriptKind);
  const violations: WireBoundaryViolation[] = [];
  const reportedLines = new Set<string>();

  const record = (kind: WireBoundaryViolation['kind'], pos: number): void => {
    const info = getLineInfo(sf, pos);
    const dedupeKey = `${kind}:${info.line}`;
    if (reportedLines.has(dedupeKey)) return;
    reportedLines.add(dedupeKey);
    violations.push({
      file: relPath,
      line: info.line,
      column: info.column,
      kind,
      isTest,
      snippet: info.snippet,
    });
  };

  const visit = (node: ts.Node): void => {
    // 1. `(await res.json()) as T` (wireJson) or `JSON.parse(x) as T` (jsonParse; wireJson if wrapping .text())
    if (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) {
      const castKind = classifyJsonCastCall(node.expression);
      if (castKind && !isUnknownTypeNode(node.type)) {
        record(castKind, node.getStart(sf));
      }
    }

    // 2. `const data: Foo = await res.json();` or `const data: Foo = JSON.parse(x);`
    if (ts.isVariableDeclaration(node) && node.type && node.initializer) {
      const castKind = classifyJsonCastCall(node.initializer);
      if (castKind && !isUnknownTypeNode(node.type)) {
        record(castKind, node.getStart(sf));
      }
    }

    // 3. `res.json().then((x: Foo) => ...)`
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'then' &&
      classifyJsonCastCall(node.expression.expression) !== null &&
      node.arguments.length >= 1
    ) {
      const cb = node.arguments[0];
      if (
        (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) &&
        cb.parameters.length >= 1 &&
        cb.parameters[0].type &&
        !isUnknownTypeNode(cb.parameters[0].type)
      ) {
        record('bare_response_json_cast', cb.parameters[0].getStart(sf));
      }
    }

    // 4. Unvalidated request body reads in API routes / server middlewares
    if (isServerRoute && ts.isAwaitExpression(node) && isRequestJsonCall(node)) {
      if (!enclosingFunctionHasGuard(node, sf)) {
        record('unvalidated_request_body', node.getStart(sf));
      }
    } else if (
      isServerRoute &&
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'parse' &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === 'JSON' &&
      isRequestJsonCall(node)
    ) {
      if (!enclosingFunctionHasGuard(node, sf)) {
        record('unvalidated_request_body', node.getStart(sf));
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sf);
  return violations;
}

export interface ScanWireBoundaryOptions {
  subDirs?: string[];
  datalessSet?: ReadonlySet<string>;
}

export async function scanWireBoundaries(
  repoPath: string,
  options: ScanWireBoundaryOptions = {},
): Promise<WireBoundaryScanResult> {
  const datalessSet = options.datalessSet ?? new Set<string>();
  const [files, tsconfig] = await Promise.all([
    walkRepoFiles(repoPath, {
      subDirs: options.subDirs,
      extensions: JS_TS_EXTENSIONS,
      datalessSet,
    }),
    loadTsconfigGraphConfig(repoPath, datalessSet),
  ]);

  const targetFiles = files.filter((f) => !f.endsWith('.d.ts'));

  const perFile = await mapWithConcurrency(targetFiles, MAX_FILE_CONCURRENCY, async (relPath) => {
    try {
      const content = await fs.readFile(path.join(repoPath, relPath), 'utf8');
      return scanSourceWireBoundaries(relPath, content, tsconfig.excludeGlobs);
    } catch {
      const empty: WireBoundaryViolation[] = [];
      return empty;
    }
  });

  const wireJsonCasts = createSplitCounter();
  const jsonParseCasts = createSplitCounter();
  const bareJsonCasts = createSplitCounter();
  const unvalidatedRequestBodies = createSplitCounter();
  const allViolations: WireBoundaryViolation[] = [];
  const hotspotsByFile = new Map<string, { count: number; isTest: boolean; sampleLine: number; sampleSnippet: string }>();

  for (const list of perFile) {
    for (const v of list) {
      allViolations.push(v);
      if (v.kind === 'bare_response_json_cast') {
        addSplit(wireJsonCasts, v.isTest);
        addSplit(bareJsonCasts, v.isTest);
      } else if (v.kind === 'json_parse_cast') {
        addSplit(jsonParseCasts, v.isTest);
        addSplit(bareJsonCasts, v.isTest);
      } else {
        addSplit(unvalidatedRequestBodies, v.isTest);
      }

      const prev = hotspotsByFile.get(v.file);
      if (prev) {
        prev.count += 1;
      } else {
        hotspotsByFile.set(v.file, {
          count: 1,
          isTest: v.isTest,
          sampleLine: v.line,
          sampleSnippet: v.snippet,
        });
      }
    }
  }

  const hotspots: HotspotEntry[] = [...hotspotsByFile.entries()]
    .map(([file, data]) => ({ file, ...data }))
    .sort((a, b) => b.count - a.count || a.file.localeCompare(b.file))
    .slice(0, 25);

  return {
    filesScanned: targetFiles.length,
    wireJsonCasts,
    jsonParseCasts,
    bareJsonCasts,
    unvalidatedRequestBodies,
    violations: allViolations,
    hotspots,
  };
}
