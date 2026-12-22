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
  isTestFile,
  mapWithConcurrency,
  MAX_FILE_CONCURRENCY,
  walkRepoFiles,
} from '../fsWalk';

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
  /(?:\.parse\(|\.safeParse\(|readJson\(|safeReadJson\(|parseJsonUnknown\(|parseJson\(|validate[A-Z]\w*\(|isRecord\(|typeof\s+\w+\s*===)/;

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

function isJsonCall(expr: ts.Expression): boolean {
  const inner = unwrapParensAndAwait(expr);
  if (!ts.isCallExpression(inner)) return false;

  if (ts.isPropertyAccessExpression(inner.expression)) {
    const method = inner.expression.name.text;
    if (method === 'json') return true;
    if (
      method === 'parse' &&
      ts.isIdentifier(inner.expression.expression) &&
      inner.expression.expression.text === 'JSON'
    ) {
      return true;
    }
  }
  return false;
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
      return PARSER_GUARD_RE.test(fnText);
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

export function scanSourceWireBoundaries(relPath: string, content: string): WireBoundaryViolation[] {
  const isTest = isTestFile(relPath);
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
    // 1. `(await res.json()) as T` or `JSON.parse(x) as T`
    if (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) {
      if (isJsonCall(node.expression) && !isUnknownTypeNode(node.type)) {
        record('bare_response_json_cast', node.getStart(sf));
      }
    }

    // 2. `const data: Foo = await res.json();` or `const data: Foo = JSON.parse(x);`
    if (ts.isVariableDeclaration(node) && node.type && node.initializer) {
      if (isJsonCall(node.initializer) && !isUnknownTypeNode(node.type)) {
        record('bare_response_json_cast', node.getStart(sf));
      }
    }

    // 3. `res.json().then((x: Foo) => ...)`
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'then' &&
      isJsonCall(node.expression.expression) &&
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
  const files = await walkRepoFiles(repoPath, {
    subDirs: options.subDirs,
    extensions: JS_TS_EXTENSIONS,
    datalessSet: options.datalessSet,
  });

  const targetFiles = files.filter((f) => !f.endsWith('.d.ts'));

  const perFile = await mapWithConcurrency(targetFiles, MAX_FILE_CONCURRENCY, async (relPath) => {
    try {
      const content = await fs.readFile(path.join(repoPath, relPath), 'utf8');
      return scanSourceWireBoundaries(relPath, content);
    } catch {
      const empty: WireBoundaryViolation[] = [];
      return empty;
    }
  });

  const bareJsonCasts = createSplitCounter();
  const unvalidatedRequestBodies = createSplitCounter();
  const allViolations: WireBoundaryViolation[] = [];
  const hotspotsByFile = new Map<string, { count: number; isTest: boolean; sampleLine: number; sampleSnippet: string }>();

  for (const list of perFile) {
    for (const v of list) {
      allViolations.push(v);
      if (v.kind === 'bare_response_json_cast') {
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
    bareJsonCasts,
    unvalidatedRequestBodies,
    violations: allViolations,
    hotspots,
  };
}
