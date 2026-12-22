import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  CloudCredentials,
  CrucibleBaselineArtifact,
  LocalSavingsSummary,
  TelemetryMetadataSnapshot,
} from './types';
import {
  getNumber,
  getString,
  isRecord,
  parseJsonUnknown,
  pathExists,
  runSubprocess,
} from './fsWalk';
import { resolveCrucibleCacheRoot, resolveCrucibleConfigDir } from './cachePaths';
import { inspectCodebase } from './intake';
import { readBaselineArtifact } from './ratchet';

export const DEFAULT_HUB_URL = 'http://localhost:5173';
const CREDENTIALS_FILE = 'credentials.json';
const LEDGER_FILE = 'telemetry-ledger.json';

function getCredentialsPath(): string {
  return path.join(resolveCrucibleConfigDir(), CREDENTIALS_FILE);
}

function getLedgerPath(): string {
  return path.join(resolveCrucibleCacheRoot(), LEDGER_FILE);
}

export async function readLocalSavingsSummary(): Promise<LocalSavingsSummary> {
  const ledgerPath = getLedgerPath();
  if (!(await pathExists(ledgerPath))) {
    return { totalSessions: 0, receiptHits: 0, estimatedTokensSaved: 0, wallTimeSavedMs: 0 };
  }
  try {
    const parsed = parseJsonUnknown(await fs.readFile(ledgerPath, 'utf8'));
    if (!isRecord(parsed)) {
      return { totalSessions: 0, receiptHits: 0, estimatedTokensSaved: 0, wallTimeSavedMs: 0 };
    }
    return {
      totalSessions: getNumber(parsed, 'totalSessions') ?? 0,
      receiptHits: getNumber(parsed, 'receiptHits') ?? 0,
      estimatedTokensSaved: getNumber(parsed, 'estimatedTokensSaved') ?? 0,
      wallTimeSavedMs: getNumber(parsed, 'wallTimeSavedMs') ?? 0,
    };
  } catch {
    return { totalSessions: 0, receiptHits: 0, estimatedTokensSaved: 0, wallTimeSavedMs: 0 };
  }
}

export async function recordLocalSavingsEvent(event: {
  kind: 'receipt_hit' | 'cold_archive' | 'brief';
  repoName: string;
  tokensSaved: number;
  timeSavedMs: number;
}): Promise<void> {
  try {
    const current = await readLocalSavingsSummary();
    const updated: LocalSavingsSummary = {
      totalSessions: current.totalSessions + (event.kind === 'brief' || event.kind === 'cold_archive' ? 1 : 0),
      receiptHits: current.receiptHits + (event.kind === 'receipt_hit' ? 1 : 0),
      estimatedTokensSaved: current.estimatedTokensSaved + Math.max(0, Math.round(event.tokensSaved)),
      wallTimeSavedMs: current.wallTimeSavedMs + Math.max(0, Math.round(event.timeSavedMs)),
    };
    const ledgerPath = getLedgerPath();
    await fs.mkdir(path.dirname(ledgerPath), { recursive: true });
    await fs.writeFile(
      ledgerPath,
      `${JSON.stringify({ schemaVersion: 1, ...updated, lastRepo: event.repoName, updatedAt: new Date().toISOString() }, null, 2)}\n`,
      'utf8',
    );
  } catch {
    // Telemetry ledger recording is strictly best-effort and never blocks local flows.
  }
}

export async function readCloudCredentials(): Promise<CloudCredentials | null> {
  const credsPath = getCredentialsPath();
  if (!(await pathExists(credsPath))) return null;
  try {
    const parsed = parseJsonUnknown(await fs.readFile(credsPath, 'utf8'));
    if (!isRecord(parsed)) return null;
    if (getNumber(parsed, 'schemaVersion') !== 1) return null;
    const hubUrl = getString(parsed, 'hubUrl');
    const token = getString(parsed, 'token');
    const operatorLabel = getString(parsed, 'operatorLabel');
    const deviceCode = getString(parsed, 'deviceCode');
    const linkedAt = getString(parsed, 'linkedAt');
    if (!hubUrl || !token || !operatorLabel || !deviceCode || !linkedAt) return null;
    return {
      schemaVersion: 1,
      hubUrl: hubUrl.replace(/\/+$/, ''),
      token,
      operatorLabel,
      deviceCode,
      linkedAt,
    };
  } catch {
    return null;
  }
}

export async function saveCloudCredentials(creds: CloudCredentials): Promise<string> {
  const configDir = resolveCrucibleConfigDir();
  await fs.mkdir(configDir, { recursive: true, mode: 0o700 });
  const credsPath = path.join(configDir, CREDENTIALS_FILE);
  await fs.writeFile(credsPath, `${JSON.stringify(creds, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  await fs.chmod(credsPath, 0o600).catch(() => undefined);
  return credsPath;
}

export async function clearCloudCredentials(): Promise<boolean> {
  const credsPath = getCredentialsPath();
  if (!(await pathExists(credsPath))) return false;
  await fs.unlink(credsPath);
  return true;
}

export function assertMetadataOnlyPayload(payload: unknown): boolean {
  if (!isRecord(payload)) return false;
  const forbidden = new Set([
    'source',
    'sourceCode',
    'content',
    'fileContents',
    'gitDiff',
    'diff',
    'patch',
    'env',
    'secrets',
    'apiKey',
  ]);
  for (const key of Object.keys(payload)) {
    if (forbidden.has(key)) return false;
  }
  return true;
}

async function openBrowserUrl(url: string): Promise<boolean> {
  if (process.env['CI'] === 'true' || process.env['CI'] === '1') return false;
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start' : 'xdg-open';
  const res = await runSubprocess(cmd, [url], { cwd: process.cwd(), timeoutMs: 3000 });
  return res.exitCode === 0;
}

export async function startAndPollDeviceLogin(opts: {
  hubUrl?: string;
  noBrowser?: boolean;
  timeoutMs?: number;
  pollIntervalMs?: number;
  onPrompt?: (info: { userCode: string; verificationUrl: string }) => void;
}): Promise<
  | { ok: true; credentials: CloudCredentials; credentialsPath: string }
  | { ok: false; reason: string; hubUrl: string }
> {
  const hubUrl = (opts.hubUrl ?? process.env['ALCHM_HUB_URL'] ?? DEFAULT_HUB_URL).replace(/\/+$/, '');
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const pollIntervalMs = opts.pollIntervalMs ?? 1200;

  let startJson: unknown;
  try {
    const startRes = await fetch(`${hubUrl}/api/crucible/auth/device/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientLabel: 'alchm-crucible-cli' }),
      signal: AbortSignal.timeout(4000),
    });
    if (!startRes.ok) {
      return {
        ok: false,
        reason: `Hub returned HTTP ${startRes.status}. Local Crucible commands continue working offline.`,
        hubUrl,
      };
    }
    startJson = parseJsonUnknown(await startRes.text());
  } catch {
    return {
      ok: false,
      reason: `Could not reach AlchmHackStation at ${hubUrl}. Start it with \`alchm station dev\` or pass --hub <url>. All local Crucible commands remain free and offline.`,
      hubUrl,
    };
  }

  if (!isRecord(startJson)) {
    return { ok: false, reason: 'Invalid device auth response from hub.', hubUrl };
  }
  const deviceSessionId = getString(startJson, 'deviceSessionId');
  const userCode = getString(startJson, 'userCode');
  const verificationUrl = getString(startJson, 'verificationUrl');
  if (!deviceSessionId || !userCode || !verificationUrl) {
    return { ok: false, reason: 'Incomplete device auth payload from hub.', hubUrl };
  }

  opts.onPrompt?.({ userCode, verificationUrl });
  if (!opts.noBrowser) {
    await openBrowserUrl(verificationUrl);
  }

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const pollRes = await fetch(`${hubUrl}/api/crucible/auth/device/poll`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceSessionId }),
        signal: AbortSignal.timeout(4000),
      });
      if (pollRes.ok) {
        const pollJson = parseJsonUnknown(await pollRes.text());
        if (isRecord(pollJson)) {
          const status = getString(pollJson, 'status');
          if (status === 'approved') {
            const token = getString(pollJson, 'token');
            const operatorLabel = getString(pollJson, 'operatorLabel') ?? 'local-operator';
            if (token) {
              const credentials: CloudCredentials = {
                schemaVersion: 1,
                hubUrl,
                token,
                operatorLabel,
                deviceCode: userCode,
                linkedAt: new Date().toISOString(),
              };
              const credentialsPath = await saveCloudCredentials(credentials);
              return { ok: true, credentials, credentialsPath };
            }
          } else if (status === 'expired' || status === 'denied') {
            return { ok: false, reason: `Device login ${status}.`, hubUrl };
          }
        }
      }
    } catch {
      // Transient poll failure; keep retrying until deadline
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, pollIntervalMs);
    });
  }

  return {
    ok: false,
    reason: `Device login timed out waiting for approval of code ${userCode}.`,
    hubUrl,
  };
}

export async function syncMetadataSnapshot(
  rawRepoPath: string,
  opts: { baseline?: CrucibleBaselineArtifact | null; timeoutMs?: number } = {},
): Promise<{ synced: boolean; reason: string; hubUrl: string; snapshot?: TelemetryMetadataSnapshot }> {
  const creds = await readCloudCredentials();
  if (!creds) {
    return {
      synced: false,
      reason: 'not_logged_in',
      hubUrl: process.env['ALCHM_HUB_URL'] ?? DEFAULT_HUB_URL,
    };
  }

  const repoPath = path.resolve(rawRepoPath);
  const baseline = opts.baseline ?? (await readBaselineArtifact(repoPath));
  if (!baseline) {
    return {
      synced: false,
      reason: 'no_baseline',
      hubUrl: creds.hubUrl,
    };
  }

  const savings = await readLocalSavingsSummary();
  const snapshot: TelemetryMetadataSnapshot = {
    repoName: baseline.repoName,
    branch: baseline.branch,
    headSha: baseline.headSha,
    sealSha256: baseline.sealSha256,
    health: baseline.health,
    metrics: baseline.metrics,
    zeroGates: baseline.zeroGates,
    savings,
    syncedAt: new Date().toISOString(),
  };

  if (!assertMetadataOnlyPayload(snapshot)) {
    return {
      synced: false,
      reason: 'metadata_guard_failed',
      hubUrl: creds.hubUrl,
    };
  }

  try {
    const res = await fetch(`${creds.hubUrl}/api/crucible/telemetry/sync`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${creds.token}`,
      },
      body: JSON.stringify(snapshot),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 2500),
    });
    if (!res.ok) {
      return {
        synced: false,
        reason: `hub_http_${res.status}`,
        hubUrl: creds.hubUrl,
      };
    }
    return { synced: true, reason: 'ok', hubUrl: creds.hubUrl, snapshot };
  } catch {
    return { synced: false, reason: 'hub_unreachable', hubUrl: creds.hubUrl };
  }
}

export async function openInHackStation(
  rawRepoPath: string,
  opts: { noBrowser?: boolean } = {},
): Promise<{ url: string; synced: boolean; syncReason: string }> {
  const creds = await readCloudCredentials();
  const hubUrl = creds?.hubUrl ?? (process.env['ALCHM_HUB_URL'] ?? DEFAULT_HUB_URL).replace(/\/+$/, '');
  const intake = await inspectCodebase(rawRepoPath);
  const sync = await syncMetadataSnapshot(rawRepoPath);
  const url = `${hubUrl}/?deck=alchm-crucible&repo=${encodeURIComponent(intake.repoName)}`;
  if (!opts.noBrowser) {
    await openBrowserUrl(url);
  }
  return { url, synced: sync.synced, syncReason: sync.reason };
}
