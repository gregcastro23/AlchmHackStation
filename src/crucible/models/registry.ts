import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { DiscoveredModelRunner } from '../types';
import type { ProviderCircuitHealth, RouteLanePolicy } from '../../lib/modelOps';
import { runSubprocess } from '../fsWalk';

export function hasPlausibleApiKey(raw: string | undefined): boolean {
  if (!raw) return false;
  const trimmed = raw.trim();
  if (trimmed.length < 16) return false;
  if (/^(?:your[-_]|replace[-_]|placeholder|changeme|<|xxx|todo)/i.test(trimmed)) {
    return false;
  }
  return true;
}

async function hasNonEmptyFile(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(filePath);
    return stat.isFile() && stat.size > 10;
  } catch {
    return false;
  }
}

export const DEFAULT_CROSSCHECK_LANE: RouteLanePolicy = {
  id: 'crucible-adversarial-review',
  label: 'Crucible Blind Adversarial Verification',
  primaryAlias: 'claude-cli',
  fallbackAliases: ['codex-cli', 'gemini-cli', 'typesafe-jev', 'anthropic-http', 'openai-http', 'google-http', 'heuristic-static'],
  maxRunCostUsd: 0.5,
  timeoutMs: 60_000,
  maxRetries: 1,
  requireApproval: false,
  localOnly: false,
};

const circuitHealthMap = new Map<string, ProviderCircuitHealth>();

export function getProviderCircuitState(provider: ProviderCircuitHealth['provider']): ProviderCircuitHealth['state'] {
  return circuitHealthMap.get(provider)?.state ?? 'closed';
}

export function recordProviderOutcome(
  provider: ProviderCircuitHealth['provider'],
  success: boolean,
  latencyMs: number,
): void {
  const prev = circuitHealthMap.get(provider);
  const consecutiveFailures = success ? 0 : (prev?.consecutiveFailures ?? 0) + 1;
  const state: ProviderCircuitHealth['state'] =
    consecutiveFailures >= 3 ? 'open' : consecutiveFailures >= 1 ? 'half_open' : 'closed';

  circuitHealthMap.set(provider, {
    provider,
    state,
    successRate: prev ? prev.successRate * 0.8 + (success ? 0.2 : 0) : success ? 1 : 0,
    p95LatencyMs: Math.max(prev?.p95LatencyMs ?? 0, latencyMs),
    consecutiveFailures,
    lastFailureAt: success ? (prev?.lastFailureAt ?? null) : new Date().toISOString(),
    retryAfter: state === 'open' ? new Date(Date.now() + 60_000).toISOString() : null,
  });
}

async function whichCommand(bin: string): Promise<string | null> {
  const res = await runSubprocess('which', [bin], { cwd: os.tmpdir(), timeoutMs: 2500 });
  if (res.exitCode === 0 && res.stdout.trim()) return res.stdout.trim();
  return null;
}

async function probeLocalCli(
  bin: string,
  authArgs: string[],
): Promise<{ installed: boolean; authenticated: boolean; detail: string }> {
  const found = await whichCommand(bin);
  if (!found) {
    return { installed: false, authenticated: false, detail: `${bin} not found on PATH` };
  }
  const authRes = await runSubprocess(bin, authArgs, { cwd: os.tmpdir(), timeoutMs: 5000 });
  if (authRes.exitCode === 0 && !authRes.timedOut) {
    return { installed: true, authenticated: true, detail: `${found} (ready)` };
  }
  return {
    installed: true,
    authenticated: false,
    detail: authRes.timedOut ? `${bin} probe timed out` : `${found} (installed, auth check exit ${authRes.exitCode})`,
  };
}

export async function discoverModelRunners(): Promise<DiscoveredModelRunner[]> {
  const [claudeCli, codexCli, geminiCli] = await Promise.all([
    probeLocalCli('claude', ['auth', 'status']),
    probeLocalCli('codex', ['--version']),
    probeLocalCli('gemini', ['--version']),
  ]);

  const hasAnthropicKey = hasPlausibleApiKey(process.env['ANTHROPIC_API_KEY']);
  const hasOpenAiKey = hasPlausibleApiKey(process.env['OPENAI_API_KEY']);
  const hasGeminiKey = hasPlausibleApiKey(process.env['GEMINI_API_KEY']);
  const hasGoogleKey = hasPlausibleApiKey(process.env['GOOGLE_API_KEY']);
  const hasOpenRouterKey = hasPlausibleApiKey(process.env['OPENROUTER_API_KEY']);
  const hasTypeSafeKey = hasPlausibleApiKey(process.env['TYPESAFE_API_KEY']);

  const [hasCodexAuthFile, hasGeminiOauthFile] = await Promise.all([
    hasNonEmptyFile(path.join(os.homedir(), '.codex', 'auth.json')),
    hasNonEmptyFile(path.join(os.homedir(), '.gemini', 'oauth_creds.json')),
  ]);

  const codexAuthenticated = codexCli.authenticated && (hasOpenAiKey || hasCodexAuthFile);
  const codexReason = !codexCli.installed
    ? codexCli.detail
    : codexAuthenticated
      ? codexCli.detail
      : 'codex installed, but no ~/.codex/auth.json or OPENAI_API_KEY found';

  const geminiAuthenticated =
    geminiCli.authenticated && (hasGeminiKey || hasGoogleKey || hasGeminiOauthFile);
  const geminiReason = !geminiCli.installed
    ? geminiCli.detail
    : geminiAuthenticated
      ? geminiCli.detail
      : 'gemini installed, but no ~/.gemini/oauth_creds.json or GEMINI_API_KEY found';

  const runners: DiscoveredModelRunner[] = [
    {
      id: 'anthropic:claude-cli',
      provider: 'anthropic',
      model: 'claude-cli',
      kind: 'cli',
      label: 'Claude Code CLI',
      available: claudeCli.installed,
      authenticated: claudeCli.authenticated,
      reason: claudeCli.detail,
      estimatedCostUsdPerRun: 0.08,
      timeoutMs: DEFAULT_CROSSCHECK_LANE.timeoutMs,
      circuitState: getProviderCircuitState('anthropic'),
    },
    {
      id: 'codex:codex-cli',
      provider: 'codex',
      model: 'codex-cli',
      kind: 'cli',
      label: 'OpenAI Codex CLI',
      available: codexCli.installed,
      authenticated: codexAuthenticated,
      reason: codexReason,
      estimatedCostUsdPerRun: 0.06,
      timeoutMs: DEFAULT_CROSSCHECK_LANE.timeoutMs,
      circuitState: getProviderCircuitState('openai'),
    },
    {
      id: 'google:gemini-cli',
      provider: 'google',
      model: 'gemini-cli',
      kind: 'cli',
      label: 'Gemini CLI',
      available: geminiCli.installed,
      authenticated: geminiAuthenticated,
      reason: geminiReason,
      estimatedCostUsdPerRun: 0.04,
      timeoutMs: DEFAULT_CROSSCHECK_LANE.timeoutMs,
      circuitState: getProviderCircuitState('google'),
    },
    {
      id: 'anthropic:claude-sonnet-4-6',
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      kind: 'http',
      label: 'Anthropic API (Sonnet 4.6)',
      available: hasAnthropicKey,
      authenticated: hasAnthropicKey,
      reason: hasAnthropicKey ? 'ANTHROPIC_API_KEY present (server-side)' : 'ANTHROPIC_API_KEY unset',
      estimatedCostUsdPerRun: 0.05,
      timeoutMs: 45_000,
      circuitState: getProviderCircuitState('anthropic'),
    },
    {
      id: 'openai:gpt-4.1',
      provider: 'openai',
      model: 'gpt-4.1',
      kind: 'http',
      label: 'OpenAI API (GPT-4.1)',
      available: hasOpenAiKey,
      authenticated: hasOpenAiKey,
      reason: hasOpenAiKey ? 'OPENAI_API_KEY present (server-side)' : 'OPENAI_API_KEY unset',
      estimatedCostUsdPerRun: 0.04,
      timeoutMs: 45_000,
      circuitState: getProviderCircuitState('openai'),
    },
    {
      id: 'google:gemini-2.5-pro',
      provider: 'google',
      model: 'gemini-2.5-pro',
      kind: 'http',
      label: 'Google Gemini API (2.5 Pro)',
      available: hasGeminiKey,
      authenticated: hasGeminiKey,
      reason: hasGeminiKey ? 'GEMINI_API_KEY present (server-side)' : 'GEMINI_API_KEY unset',
      estimatedCostUsdPerRun: 0.03,
      timeoutMs: 45_000,
      circuitState: getProviderCircuitState('google'),
    },
    {
      id: 'openrouter:auto',
      provider: 'openrouter',
      model: 'auto',
      kind: 'http',
      label: 'OpenRouter Gateway',
      available: hasOpenRouterKey,
      authenticated: hasOpenRouterKey,
      reason: hasOpenRouterKey ? 'OPENROUTER_API_KEY present (server-side)' : 'OPENROUTER_API_KEY unset',
      estimatedCostUsdPerRun: 0.05,
      timeoutMs: 45_000,
      circuitState: getProviderCircuitState('openrouter'),
    },
    {
      id: 'typesafe:jev-1.16.0',
      provider: 'typesafe',
      model: 'jev-1.16.0',
      kind: 'http',
      label: 'TypeSafe System One (Jev 1.16 LTSafe)',
      available: hasTypeSafeKey,
      authenticated: hasTypeSafeKey,
      reason: hasTypeSafeKey ? 'TYPESAFE_API_KEY present (server-side)' : 'TYPESAFE_API_KEY unset',
      estimatedCostUsdPerRun: 0.0002,
      timeoutMs: 15_000,
      circuitState: getProviderCircuitState('typesafe'),
    },
    {
      id: 'local:heuristic-static',
      provider: 'local',
      model: 'heuristic-static',
      kind: 'local',
      label: 'Local Heuristic Static Verifier',
      available: true,
      authenticated: true,
      reason: 'Deterministic offline AST + gate + secret-leakage verifier',
      estimatedCostUsdPerRun: 0,
      timeoutMs: 5_000,
      circuitState: 'closed',
    },
  ];

  return runners;
}
