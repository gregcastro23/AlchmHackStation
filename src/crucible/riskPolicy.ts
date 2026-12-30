import fs from 'node:fs/promises';
import path from 'node:path';
import type { CrucibleRepoConfig, DiffRiskAssessment, RiskPolicyConfig } from './types';
import {
  getNumber,
  getStringArray,
  isRecord,
  parseJsonUnknown,
  pathExists,
} from './fsWalk';

export const CRUCIBLE_CONFIG_REL_PATH = '.alchm/config.json';

export const DEFAULT_RISK_POLICY: RiskPolicyConfig = {
  schemaVersion: 1,
  maxLowRiskLines: 150,
  highRiskGlobs: [
    '.alchm/**',
    'src/crucible/**',
    'package.json',
    '**/package.json',
    'bun.lock',
    'bun.lockb',
    'pnpm-lock.yaml',
    'package-lock.json',
    'yarn.lock',
    'Cargo.toml',
    '**/Cargo.toml',
    'Cargo.lock',
    'Anchor.toml',
    '**/Anchor.toml',
    '.env*',
    '**/.env*',
    '**/*.sql',
    'database/init/**',
    'migrations/**',
    'prisma/migrations/**',
    'supabase/migrations/**',
    '**/auth/**',
    '**/security/**',
    '**/secrets/**',
    '**/api/**',
    '**/route.{ts,tsx,js,jsx}',
    '**/middleware.{ts,tsx,js,jsx}',
    'vite.config.*',
    'eslint.config.*',
    '**/token2022*',
    '**/token-2022*',
    '**/solana/**',
    '**/programs/**',
    '**/crates/**',
    '**/amm*',
    '**/staking*',
  ],
  highRiskDiffPatterns: [
    '\\b(?:ANTHROPIC_API_KEY|OPENAI_API_KEY|GEMINI_API_KEY|OPENROUTER_API_KEY|TYPESAFE_API_KEY|JWT_SECRET|PRIVATE_KEY|SIGNING_KEY)\\b',
    '\\b(?:PermanentDelegate|NonTransferable|TransferHook|findProgramAddress|PDA|SPL_TOKEN_2022)\\b',
    '\\b(?:ALTER\\s+TABLE|DROP\\s+TABLE|CREATE\\s+INDEX|DELETE\\s+FROM|TRUNCATE)\\b',
    '\\b(?:eval\\s*\\(|new\\s+Function\\s*\\(|dangerouslySetInnerHTML)\\b',
  ],
};

function expandBracePattern(pattern: string): string[] {
  const match = /\{([^}]+)\}/.exec(pattern);
  if (!match) return [pattern];
  const prefix = pattern.slice(0, match.index);
  const suffix = pattern.slice(match.index + match[0].length);
  const options = match[1].split(',').map((s) => s.trim());
  const out: string[] = [];
  for (const opt of options) {
    out.push(...expandBracePattern(`${prefix}${opt}${suffix}`));
  }
  return out;
}

function globToRegExp(pattern: string): RegExp {
  let regexStr = '^';
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          regexStr += '(?:.*/)?';
          i += 3;
        } else {
          regexStr += '.*';
          i += 2;
        }
      } else {
        regexStr += '[^/]*';
        i += 1;
      }
    } else if (ch === '?') {
      regexStr += '[^/]';
      i += 1;
    } else if (/[.+^$()|[\]\\]/.test(ch)) {
      regexStr += `\\${ch}`;
      i += 1;
    } else {
      regexStr += ch;
      i += 1;
    }
  }
  regexStr += '$';
  return new RegExp(regexStr, 'i');
}

export function matchesRiskGlob(relPath: string, globPattern: string): boolean {
  const norm = relPath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  const cleanPattern = globPattern.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (!cleanPattern) return false;
  if (!/[*?{]/.test(cleanPattern)) {
    return norm === cleanPattern || norm.startsWith(`${cleanPattern}/`);
  }
  const expanded = expandBracePattern(cleanPattern);
  return expanded.some((p) => globToRegExp(p).test(norm));
}

export function matchesGlobList(relPath: string, globs: readonly string[]): boolean {
  return globs.some((g) => matchesRiskGlob(relPath, g));
}

export async function loadCrucibleRepoConfig(repoPath: string): Promise<CrucibleRepoConfig> {
  const defaults: CrucibleRepoConfig = {
    ...DEFAULT_RISK_POLICY,
    deadModules: { entryGlobs: [], excludeGlobs: [] },
    migrations: {
      uniquePrefixFloor: null,
      legacyAllowlist: [],
      frozenPreFloorCount: null,
    },
  };
  const cfgPath = path.join(path.resolve(repoPath), CRUCIBLE_CONFIG_REL_PATH);
  if (!(await pathExists(cfgPath))) return defaults;

  try {
    const parsed = parseJsonUnknown(await fs.readFile(cfgPath, 'utf8'));
    if (!isRecord(parsed)) return defaults;

    const extraGlobs = getStringArray(parsed, 'highRiskGlobs');
    const extraPatterns = getStringArray(parsed, 'highRiskDiffPatterns');
    const maxLowRiskLines = getNumber(parsed, 'maxLowRiskLines') ?? DEFAULT_RISK_POLICY.maxLowRiskLines;

    const dmRaw = parsed['deadModules'];
    const deadModules = isRecord(dmRaw)
      ? {
          entryGlobs: getStringArray(dmRaw, 'entryGlobs'),
          excludeGlobs: getStringArray(dmRaw, 'excludeGlobs'),
        }
      : { entryGlobs: [], excludeGlobs: [] };

    const migRaw = isRecord(parsed['migrations']) ? parsed['migrations'] : null;
    const uniquePrefixFloor =
      getNumber(parsed, 'migrationUniquePrefixFloor') ??
      (migRaw ? getNumber(migRaw, 'uniquePrefixFloor') : null);
    const topAllowlist = getStringArray(parsed, 'migrationLegacyAllowlist');
    const legacyAllowlist =
      topAllowlist.length > 0
        ? topAllowlist
        : migRaw
          ? getStringArray(migRaw, 'legacyAllowlist')
          : [];
    const frozenPreFloorCount =
      getNumber(parsed, 'migrationFrozenPreFloorCount') ??
      (migRaw ? getNumber(migRaw, 'frozenPreFloorCount') : null);

    return {
      schemaVersion: 1,
      maxLowRiskLines: Math.max(1, maxLowRiskLines),
      highRiskGlobs: [...new Set([...DEFAULT_RISK_POLICY.highRiskGlobs, ...extraGlobs])],
      highRiskDiffPatterns: [
        ...new Set([...DEFAULT_RISK_POLICY.highRiskDiffPatterns, ...extraPatterns]),
      ],
      deadModules,
      migrations: {
        uniquePrefixFloor: uniquePrefixFloor !== null ? Math.floor(uniquePrefixFloor) : null,
        legacyAllowlist,
        frozenPreFloorCount: frozenPreFloorCount !== null ? Math.floor(frozenPreFloorCount) : null,
      },
    };
  } catch {
    return defaults;
  }
}

export async function loadRiskPolicyConfig(repoPath: string): Promise<RiskPolicyConfig> {
  const cfg = await loadCrucibleRepoConfig(repoPath);
  return {
    schemaVersion: cfg.schemaVersion,
    maxLowRiskLines: cfg.maxLowRiskLines,
    highRiskGlobs: cfg.highRiskGlobs,
    highRiskDiffPatterns: cfg.highRiskDiffPatterns,
  };
}

export function countDiffChangedLines(gitDiff: string): number {
  let count = 0;
  for (const line of gitDiff.split('\n')) {
    if (
      (line.startsWith('+') && !line.startsWith('+++')) ||
      (line.startsWith('-') && !line.startsWith('---'))
    ) {
      count += 1;
    }
  }
  return count;
}

export async function evaluateDiffRisk(opts: {
  repoPath: string;
  changedFiles: readonly string[];
  gitDiff: string;
}): Promise<DiffRiskAssessment> {
  const policy = await loadRiskPolicyConfig(opts.repoPath);
  const changedLineCount = countDiffChangedLines(opts.gitDiff);
  const matchedFiles: string[] = [];
  const matchedSignals: string[] = [];
  const reasons: string[] = [];

  for (const rel of opts.changedFiles) {
    const hitGlob = policy.highRiskGlobs.find((g) => matchesRiskGlob(rel, g));
    if (hitGlob) {
      matchedFiles.push(rel);
      if (reasons.length < 6) {
        reasons.push(`High-risk path ${rel} (matched ${hitGlob})`);
      }
    }
  }

  for (const patternStr of policy.highRiskDiffPatterns) {
    try {
      const re = new RegExp(patternStr, 'i');
      if (re.test(opts.gitDiff)) {
        matchedSignals.push(patternStr);
        if (reasons.length < 8) {
          reasons.push(`High-risk diff signal matched ${patternStr}`);
        }
      }
    } catch {
      // Ignore invalid repo-configured regex
    }
  }

  if (changedLineCount > policy.maxLowRiskLines) {
    reasons.push(`Diff size ${changedLineCount} lines exceeds low-risk ceiling ${policy.maxLowRiskLines}`);
  }

  const requiresExternalCouncil =
    matchedFiles.length > 0 ||
    matchedSignals.length > 0 ||
    changedLineCount > policy.maxLowRiskLines;

  return {
    changedLineCount,
    maxLowRiskLines: policy.maxLowRiskLines,
    matchedFiles,
    matchedSignals,
    requiresExternalCouncil,
    reasons,
  };
}
