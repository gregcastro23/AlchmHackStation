import type { FormattedViolation, MetricDelta } from './types';

export const MAX_AGENT_VIOLATIONS = 15;

export function isAgentOutputMode(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (args.includes('--json') || args.includes('-j')) return false;
  return (
    args.includes('--agent') ||
    env['ALCHM_AGENT'] === '1' ||
    env['ALCHM_AGENT'] === 'true'
  );
}

export function isVerboseMode(args: readonly string[]): boolean {
  return args.includes('--verbose') || args.includes('-V');
}

export function formatAgentPassLine(params: {
  health: number;
  seal: string | null;
  diffViolations: number;
  warnings: number;
  baselineWarnings: number;
  durationMs: number;
}): string {
  const sealShort = params.seal ? params.seal.slice(0, 8) : 'none';
  const newWarnings = Math.max(0, params.warnings - params.baselineWarnings);
  return `PASS health=${params.health} seal=${sealShort} diff=${params.diffViolations} warn=${params.warnings}(${newWarnings} new) ${params.durationMs}ms`;
}

export function formatAgentFailOutput(params: {
  health: number;
  seal: string | null;
  diffViolations: number;
  regressions: readonly MetricDelta[];
  violations: readonly FormattedViolation[];
  durationMs: number;
  verbose?: boolean;
}): string {
  const sealShort = params.seal ? params.seal.slice(0, 8) : 'invalid';
  const lines: string[] = [
    `FAIL health=${params.health} seal=${sealShort} diff=${params.diffViolations} regressed=${params.regressions.length} ${params.durationMs}ms`,
  ];

  for (const r of params.regressions) {
    lines.push(`  regressed ${r.metric}: ${r.baseline} -> ${r.current} (+${r.delta})`);
  }

  const limit = params.verbose ? params.violations.length : MAX_AGENT_VIOLATIONS;
  const shown = params.violations.slice(0, limit);
  for (const v of shown) {
    lines.push(`  ${v.file}:${v.line} [${v.kind}] ${v.message}`);
  }

  if (!params.verbose && params.violations.length > MAX_AGENT_VIOLATIONS) {
    const remaining = params.violations.slice(MAX_AGENT_VIOLATIONS);
    const distinctRemainingFiles = new Set(remaining.map((v) => v.file)).size;
    lines.push(
      `  (+${remaining.length} more across ${distinctRemainingFiles} files)`,
    );
  }

  return lines.join('\n');
}
