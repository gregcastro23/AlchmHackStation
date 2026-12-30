import React, { useCallback, useEffect, useState } from 'react';
import {
  CheckCircle2,
  ClipboardCopy,
  FileCode2,
  GitBranch,
  Loader2,
  Lock,
  Play,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import type {
  CrossCheckConsensusArtifact,
  CrucibleBaselineArtifact,
  DiscoveredModelRunner,
  HandoffVerifyResult,
  IntakeSnapshot,
  RatchetLockResult,
  RatchetVerifyReport,
  RegisteredWorkspace,
} from '../crucible/types';

interface AlchmCrucibleDeckProps {
  onCommitLog?: (text: string, type?: 'default' | 'info' | 'success' | 'warning' | 'error') => void;
}

type DeckPanel = 'ratchet' | 'handoff' | 'crosscheck';

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function asStr(obj: Record<string, unknown>, key: string): string | null {
  const val = obj[key];
  return typeof val === 'string' ? val : null;
}

function asNum(obj: Record<string, unknown>, key: string): number | null {
  const val = obj[key];
  return typeof val === 'number' && Number.isFinite(val) ? val : null;
}

function asBool(obj: Record<string, unknown>, key: string): boolean | null {
  const val = obj[key];
  return typeof val === 'boolean' ? val : null;
}

function parseWorkspacesPayload(raw: unknown): {
  workspaces: RegisteredWorkspace[];
  runners: DiscoveredModelRunner[];
} {
  if (!isObj(raw)) return { workspaces: [], runners: [] };
  const rawWs = Array.isArray(raw['workspaces']) ? raw['workspaces'] : [];
  const workspaces: RegisteredWorkspace[] = [];
  for (const item of rawWs) {
    if (!isObj(item)) continue;
    const name = asStr(item, 'name');
    const wsPath = asStr(item, 'path');
    if (!name || !wsPath) continue;
    workspaces.push({
      name,
      path: wsPath,
      exists: asBool(item, 'exists') ?? false,
      source: asStr(item, 'source') === 'registered' ? 'registered' : 'builtin',
    });
  }

  const rawRunners = Array.isArray(raw['runners']) ? raw['runners'] : [];
  const runners: DiscoveredModelRunner[] = [];
  for (const item of rawRunners) {
    if (!isObj(item)) continue;
    const id = asStr(item, 'id');
    const model = asStr(item, 'model');
    const label = asStr(item, 'label');
    if (!id || !model || !label) continue;
    const providerRaw = asStr(item, 'provider');
    const provider: DiscoveredModelRunner['provider'] =
      providerRaw === 'anthropic' ||
      providerRaw === 'openai' ||
      providerRaw === 'google' ||
      providerRaw === 'openrouter' ||
      providerRaw === 'typesafe' ||
      providerRaw === 'codex'
        ? providerRaw
        : 'local';
    const kindRaw = asStr(item, 'kind');
    const kind: DiscoveredModelRunner['kind'] =
      kindRaw === 'cli' || kindRaw === 'http' ? kindRaw : 'local';
    const csRaw = asStr(item, 'circuitState');
    const circuitState: DiscoveredModelRunner['circuitState'] =
      csRaw === 'open' || csRaw === 'half_open' ? csRaw : 'closed';
    runners.push({
      id,
      provider,
      model,
      kind,
      label,
      available: asBool(item, 'available') ?? false,
      authenticated: asBool(item, 'authenticated') ?? false,
      reason: asStr(item, 'reason') ?? '',
      estimatedCostUsdPerRun: asNum(item, 'estimatedCostUsdPerRun') ?? 0,
      timeoutMs: asNum(item, 'timeoutMs') ?? 30_000,
      circuitState,
    });
  }

  return { workspaces, runners };
}

function parseBaselineObj(raw: unknown): CrucibleBaselineArtifact | null {
  if (!isObj(raw)) return null;
  const m = raw['metrics'];
  const h = raw['health'];
  if (!isObj(m) || !isObj(h)) return null;
  const repoName = asStr(raw, 'repoName');
  const headSha = asStr(raw, 'headSha');
  const branch = asStr(raw, 'branch');
  const updatedAt = asStr(raw, 'updatedAt');
  const sealSha256 = asStr(raw, 'sealSha256');
  if (!repoName || !headSha || !branch || !updatedAt || !sealSha256) return null;

  const zeroRaw = Array.isArray(raw['zeroGates']) ? raw['zeroGates'] : [];
  const zeroGates = zeroRaw.filter((z): z is string => typeof z === 'string');

  return {
    schemaVersion: 1,
    engine: 'alchm-crucible',
    repoName,
    headSha,
    branch,
    updatedAt,
    sealSha256,
    health: {
      overall: asNum(h, 'overall') ?? 0,
      typeSafety: asNum(h, 'typeSafety') ?? 0,
      lintHygiene: asNum(h, 'lintHygiene') ?? 0,
      boundarySafety: asNum(h, 'boundarySafety') ?? 0,
      architecture: asNum(h, 'architecture') ?? 0,
      gitReadiness: asNum(h, 'gitReadiness') ?? 0,
    },
    metrics: {
      asAnyProduction: asNum(m, 'asAnyProduction') ?? 0,
      asAnyTest: asNum(m, 'asAnyTest') ?? 0,
      asUnknownAsProduction: asNum(m, 'asUnknownAsProduction') ?? 0,
      asUnknownAsTest: asNum(m, 'asUnknownAsTest') ?? 0,
      singleAsProduction: asNum(m, 'singleAsProduction') ?? 0,
      singleAsTest: asNum(m, 'singleAsTest') ?? 0,
      asConstInfo: asNum(m, 'asConstInfo') ?? 0,
      nonNullBangProduction: asNum(m, 'nonNullBangProduction') ?? 0,
      nonNullBangTest: asNum(m, 'nonNullBangTest') ?? 0,
      wireJsonCastsProduction: asNum(m, 'wireJsonCastsProduction') ?? asNum(m, 'bareJsonCastsProduction') ?? 0,
      wireJsonCastsTest: asNum(m, 'wireJsonCastsTest') ?? asNum(m, 'bareJsonCastsTest') ?? 0,
      jsonParseCastsProduction: asNum(m, 'jsonParseCastsProduction') ?? 0,
      jsonParseCastsTest: asNum(m, 'jsonParseCastsTest') ?? 0,
      unvalidatedRequestBodies: asNum(m, 'unvalidatedRequestBodies') ?? 0,
      deadModules: asNum(m, 'deadModules') ?? 0,
      untrackedSourceFiles: asNum(m, 'untrackedSourceFiles') ?? 0,
      migrationCollisions: asNum(m, 'migrationCollisions') ?? 0,
      tscErrors: asNum(m, 'tscErrors') ?? 0,
      tscErrorsByCode: {},
      eslintErrors: asNum(m, 'eslintErrors') ?? 0,
      eslintWarnings: asNum(m, 'eslintWarnings') ?? 0,
      eslintByRule: {},
    },
    zeroGates,
  };
}

function parseHandoffVerifyObj(raw: unknown): HandoffVerifyResult | null {
  if (!isObj(raw)) return null;
  const filePath = asStr(raw, 'path');
  if (!filePath) return null;
  const rawIssues = Array.isArray(raw['issues']) ? raw['issues'] : [];
  const issues: HandoffVerifyResult['issues'] = [];
  for (const item of rawIssues) {
    if (!isObj(item)) continue;
    const message = asStr(item, 'message');
    if (!message) continue;
    const kindRaw = asStr(item, 'kind');
    const kind: HandoffVerifyResult['issues'][number]['kind'] =
      kindRaw === 'MISSING_FILE' ||
      kindRaw === 'MALFORMED_XML' ||
      kindRaw === 'MISSING_ATTRIBUTE' ||
      kindRaw === 'MISSING_SECTION' ||
      kindRaw === 'STALE_PATH' ||
      kindRaw === 'SEAL_DRIFT' ||
      kindRaw === 'METRIC_DRIFT' ||
      kindRaw === 'ARCHIVE_TAMPERED'
        ? kindRaw
        : 'HEAD_DRIFT';
    issues.push({
      kind,
      severity: asStr(item, 'severity') === 'warning' ? 'warning' : 'error',
      message,
      ref: asStr(item, 'ref') ?? undefined,
    });
  }
  return {
    passed: asBool(raw, 'passed') ?? false,
    path: filePath,
    version: asStr(raw, 'version'),
    date: asStr(raw, 'date'),
    embeddedSeal: asStr(raw, 'embeddedSeal'),
    embeddedHead: asStr(raw, 'embeddedHead'),
    issues,
  };
}

function parseIntakeObj(raw: unknown): IntakeSnapshot | null {
  if (!isObj(raw)) return null;
  const repoPath = asStr(raw, 'repoPath');
  const repoName = asStr(raw, 'repoName');
  if (!repoPath || !repoName) return null;
  const rawPorts = Array.isArray(raw['ports']) ? raw['ports'] : [];
  const ports: IntakeSnapshot['ports'] = [];
  for (const p of rawPorts) {
    if (!isObj(p)) continue;
    const portNum = asNum(p, 'port');
    if (portNum === null) continue;
    ports.push({
      port: portNum,
      pids: Array.isArray(p['pids']) ? p['pids'].filter((x): x is number => typeof x === 'number') : [],
      occupied: asBool(p, 'occupied') ?? false,
      killed: asBool(p, 'killed') ?? false,
    });
  }
  const stackRaw = isObj(raw['stack']) ? raw['stack'] : {};
  const pmRaw = asStr(stackRaw, 'packageManager');
  const packageManager: IntakeSnapshot['stack']['packageManager'] =
    pmRaw === 'bun' || pmRaw === 'pnpm' || pmRaw === 'npm' || pmRaw === 'yarn' ? pmRaw : 'unknown';

  return {
    repoPath,
    repoName,
    gitRoot: asStr(raw, 'gitRoot'),
    branch: asStr(raw, 'branch') ?? 'unknown',
    defaultBaseRef: asStr(raw, 'defaultBaseRef') ?? 'HEAD',
    headSha: asStr(raw, 'headSha') ?? '00000000',
    isOnDesktop: asBool(raw, 'isOnDesktop') ?? false,
    dirtyTrackedFiles: Array.isArray(raw['dirtyTrackedFiles'])
      ? raw['dirtyTrackedFiles'].filter((x): x is string => typeof x === 'string')
      : [],
    untrackedSourceFiles: Array.isArray(raw['untrackedSourceFiles'])
      ? raw['untrackedSourceFiles'].filter((x): x is string => typeof x === 'string')
      : [],
    ghostCandidates: [],
    datalessFiles: Array.isArray(raw['datalessFiles'])
      ? raw['datalessFiles'].filter((x): x is string => typeof x === 'string')
      : [],
    worktrees: [],
    ports,
    stack: {
      packageManager,
      hasPackageJson: asBool(stackRaw, 'hasPackageJson') ?? false,
      packageName: asStr(stackRaw, 'packageName'),
      lockfiles: Array.isArray(stackRaw['lockfiles'])
        ? stackRaw['lockfiles'].filter((x): x is string => typeof x === 'string')
        : [],
      tsconfigFiles: Array.isArray(stackRaw['tsconfigFiles'])
        ? stackRaw['tsconfigFiles'].filter((x): x is string => typeof x === 'string')
        : [],
      tsconfigReferences: [],
      eslintConfigs: Array.isArray(stackRaw['eslintConfigs'])
        ? stackRaw['eslintConfigs'].filter((x): x is string => typeof x === 'string')
        : [],
      hasCargoToml: asBool(stackRaw, 'hasCargoToml') ?? false,
      hasPyprojectToml: asBool(stackRaw, 'hasPyprojectToml') ?? false,
      migrationDirs: Array.isArray(stackRaw['migrationDirs'])
        ? stackRaw['migrationDirs'].filter((x): x is string => typeof x === 'string')
        : [],
      nextRouteCount: asNum(stackRaw, 'nextRouteCount') ?? 0,
      nextPageCount: asNum(stackRaw, 'nextPageCount') ?? 0,
      viteHtmlEntries: Array.isArray(stackRaw['viteHtmlEntries'])
        ? stackRaw['viteHtmlEntries'].filter((x): x is string => typeof x === 'string')
        : [],
      verificationScripts: {},
    },
    scannedAt: asStr(raw, 'scannedAt') ?? '',
  };
}

function parseVerifyDeltaList(raw: unknown): RatchetVerifyReport['regressions'] {
  if (!Array.isArray(raw)) return [];
  const list: RatchetVerifyReport['regressions'] = [];
  for (const item of raw) {
    if (!isObj(item)) continue;
    const metric = asStr(item, 'metric');
    if (!metric) continue;
    const statusRaw = asStr(item, 'status');
    const status: 'improved' | 'unchanged' | 'regressed' =
      statusRaw === 'improved' || statusRaw === 'regressed' ? statusRaw : 'unchanged';
    list.push({
      metric,
      baseline: asNum(item, 'baseline') ?? 0,
      current: asNum(item, 'current') ?? 0,
      delta: asNum(item, 'delta') ?? 0,
      status,
    });
  }
  return list;
}

function parseCrossCheckObj(raw: unknown): CrossCheckConsensusArtifact | null {
  if (!isObj(raw)) return null;
  const runId = asStr(raw, 'runId');
  const repoPath = asStr(raw, 'repoPath');
  if (!runId || !repoPath) return null;
  const verdictRaw = asStr(raw, 'consensusVerdict');
  const consensusVerdict: CrossCheckConsensusArtifact['consensusVerdict'] =
    verdictRaw === 'APPROVE_AND_RATCHET' || verdictRaw === 'REQUEST_CHANGES'
      ? verdictRaw
      : 'ESCALATE';
  const rawFindings = Array.isArray(raw['blockingFindings']) ? raw['blockingFindings'] : [];
  const blockingFindings: CrossCheckConsensusArtifact['blockingFindings'] = [];
  for (const f of rawFindings) {
    if (!isObj(f)) continue;
    const sevRaw = asStr(f, 'severity');
    const severity: CrossCheckConsensusArtifact['blockingFindings'][number]['severity'] =
      sevRaw === 'critical' || sevRaw === 'high' || sevRaw === 'medium' || sevRaw === 'low'
        ? sevRaw
        : 'info';
    blockingFindings.push({
      severity,
      file: asStr(f, 'file') ?? 'unknown',
      line: asNum(f, 'line') ?? 1,
      title: asStr(f, 'title') ?? '',
      proof: asStr(f, 'proof') ?? '',
      minimalFix: asStr(f, 'minimalFix') ?? '',
      sourceModel: asStr(f, 'sourceModel') ?? undefined,
    });
  }
  const rawNotes = Array.isArray(raw['nonBlockingNotes']) ? raw['nonBlockingNotes'] : [];
  return {
    runId,
    mode: asStr(raw, 'mode') === 'plan' ? 'plan' : 'review',
    repoPath,
    createdAt: asStr(raw, 'createdAt') ?? '',
    builderModelId: asStr(raw, 'builderModelId') ?? 'anthropic:claude-cli',
    verifierModelIds: Array.isArray(raw['verifierModelIds'])
      ? raw['verifierModelIds'].filter((x): x is string => typeof x === 'string')
      : [],
    blindPayloadVerified: asBool(raw, 'blindPayloadVerified') ?? false,
    selfReviewAllowed: asBool(raw, 'selfReviewAllowed') ?? false,
    consensusVerdict,
    confidence: asNum(raw, 'confidence') ?? 0,
    gatesPassed: asBool(raw, 'gatesPassed') ?? false,
    blockingFindings,
    nonBlockingNotes: rawNotes.filter((n): n is string => typeof n === 'string'),
    reviews: [],
    ratchetApplied: asBool(raw, 'ratchetApplied') ?? false,
    verdictPath: asStr(raw, 'verdictPath') ?? '',
    reportPath: asStr(raw, 'reportPath') ?? '',
  };
}

interface HealthRingProps {
  value: number;
  label: string;
}

const HealthRing: React.FC<HealthRingProps> = ({ value, label }) => {
  const clamped = Math.max(0, Math.min(100, Math.round(value)));
  const fillColor = clamped >= 85 ? '#9ddf2e' : clamped >= 65 ? '#38bdf8' : '#fbbf24';
  const ringStyle: React.CSSProperties & { '--crucible-value'?: string; '--crucible-fill'?: string } = {
    '--crucible-value': String(clamped),
    '--crucible-fill': fillColor,
  };

  return (
    <div className="crucible-progress-ring-wrapper">
      <progress
        value={clamped}
        max={100}
        aria-label={`${label}: ${clamped} out of 100`}
        aria-valuetext={`${clamped} of 100`}
        className="crucible-progress-ring"
        style={ringStyle}
      />
      <div className="crucible-progress-ring-content" aria-hidden="true">
        <span className="font-mono text-2xl font-bold text-[#e3e3d8]">{clamped}</span>
        <span className="block text-center font-mono text-[9px] uppercase tracking-widest text-[#8f9282]">
          /100
        </span>
      </div>
    </div>
  );
};

export const AlchmCrucibleDeck: React.FC<AlchmCrucibleDeckProps> = ({ onCommitLog }) => {
  const [workspaces, setWorkspaces] = useState<RegisteredWorkspace[]>([]);
  const [selectedRepo, setSelectedRepo] = useState<string>('');
  const [runners, setRunners] = useState<DiscoveredModelRunner[]>([]);
  const [intake, setIntake] = useState<IntakeSnapshot | null>(null);
  const [baseline, setBaseline] = useState<CrucibleBaselineArtifact | null>(null);
  const [verifySummary, setVerifySummary] = useState<{
    passed: boolean;
    sealValid: boolean;
    witnessesPassed: boolean;
    diffPassed: boolean;
    diffViolations: number;
    regressions: RatchetVerifyReport['regressions'];
    improvements: RatchetVerifyReport['improvements'];
  } | null>(null);
  const [ratchetMsg, setRatchetMsg] = useState<string | null>(null);
  const [handoffContent, setHandoffContent] = useState<string>('');
  const [handoffVerify, setHandoffVerify] = useState<HandoffVerifyResult | null>(null);
  const [crossCheckMode, setCrossCheckMode] = useState<'review' | 'plan'>('review');
  const [builderModel, setBuilderModel] = useState<string>('anthropic:claude-cli');
  const [allowSelfReview, setAllowSelfReview] = useState<boolean>(true);
  const [crossCheckResult, setCrossCheckResult] = useState<CrossCheckConsensusArtifact | null>(null);
  const [activePanel, setActivePanel] = useState<DeckPanel>('ratchet');
  const [busy, setBusy] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [telemetry, setTelemetry] = useState<{
    linkedDevices: number;
    reposSynced: number;
    estimatedTokensSaved: number;
    receiptHits: number;
    pendingCodes: string[];
  }>({ linkedDevices: 0, reposSynced: 0, estimatedTokensSaved: 0, receiptHits: 0, pendingCodes: [] });

  const loadWorkspaceData = useCallback(
    async (repoPath: string) => {
      setErrorMsg(null);
      setBusy('loading');
      try {
        const q = encodeURIComponent(repoPath);
        const [intakeRes, baseRes, handoffRes] = await Promise.all([
          fetch(`/api/crucible/intake?repo=${q}`),
          fetch(`/api/crucible/baseline?repo=${q}`),
          fetch(`/api/crucible/handoff?repo=${q}`),
        ]);
        const intakeJson: unknown = JSON.parse(await intakeRes.text());
        if (isObj(intakeJson)) setIntake(parseIntakeObj(intakeJson['intake']));

        const baseJson: unknown = JSON.parse(await baseRes.text());
        if (isObj(baseJson)) setBaseline(parseBaselineObj(baseJson['baseline']));

        const handoffJson: unknown = JSON.parse(await handoffRes.text());
        if (isObj(handoffJson)) {
          setHandoffContent(asStr(handoffJson, 'content') ?? '');
          setHandoffVerify(parseHandoffVerifyObj(handoffJson['verify']));
        }
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : 'Failed to load Crucible telemetry.');
      } finally {
        setBusy(null);
      }
    },
    [],
  );

  const loadTelemetry = useCallback(async () => {
    try {
      const res = await fetch('/api/crucible/telemetry');
      if (!res.ok) return;
      const parsed: unknown = JSON.parse(await res.text());
      if (!isObj(parsed)) return;
      const totals = isObj(parsed['totals']) ? parsed['totals'] : {};
      const pendingRaw = Array.isArray(parsed['pendingDevices']) ? parsed['pendingDevices'] : [];
      const pendingCodes: string[] = [];
      for (const p of pendingRaw) {
        if (!isObj(p)) continue;
        const code = asStr(p, 'userCode');
        if (code) pendingCodes.push(code);
      }
      setTelemetry({
        linkedDevices: asNum(parsed, 'linkedDevices') ?? 0,
        reposSynced: asNum(totals, 'reposSynced') ?? 0,
        estimatedTokensSaved: asNum(totals, 'estimatedTokensSaved') ?? 0,
        receiptHits: asNum(totals, 'receiptHits') ?? 0,
        pendingCodes,
      });
    } catch {
      // Telemetry endpoint is optional when running offline
    }
  }, []);

  const handleApproveDevice = async (userCode: string) => {
    setErrorMsg(null);
    try {
      const res = await fetch('/api/crucible/auth/device/approve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userCode }),
      });
      if (!res.ok) {
        const errData: unknown = JSON.parse(await res.text());
        throw new Error(isObj(errData) ? (asStr(errData, 'error') ?? 'Approval failed') : 'Approval failed');
      }
      onCommitLog?.(`[CRUCIBLE] Approved CLI device code ${userCode}.`, 'success');
      await loadTelemetry();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Device approval failed.');
    }
  };

  useEffect(() => {
    let active = true;
    const bootstrap = async () => {
      try {
        const [res] = await Promise.all([
          fetch('/api/crucible/workspaces'),
          loadTelemetry(),
        ]);
        const parsed: unknown = JSON.parse(await res.text());
        if (!active) return;
        const data = parseWorkspacesPayload(parsed);
        setWorkspaces(data.workspaces);
        setRunners(data.runners);
        const initialRepo = data.workspaces.find((w) => w.exists)?.path ?? '';
        if (initialRepo) {
          setSelectedRepo(initialRepo);
          await loadWorkspaceData(initialRepo);
        }
      } catch (err) {
        if (active) setErrorMsg(err instanceof Error ? err.message : 'Unable to reach /api/crucible/workspaces');
      }
    };
    bootstrap().catch(() => undefined);
    return () => {
      active = false;
    };
  }, [loadTelemetry, loadWorkspaceData]);

  const handleSelectRepo = async (repoPath: string) => {
    setSelectedRepo(repoPath);
    setVerifySummary(null);
    setRatchetMsg(null);
    setCrossCheckResult(null);
    await loadWorkspaceData(repoPath);
  };

  const handleRunVerify = async () => {
    if (!selectedRepo || busy) return;
    setBusy('verify');
    setErrorMsg(null);
    try {
      const res = await fetch('/api/crucible/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ repoPath: selectedRepo }),
      });
      const data: unknown = JSON.parse(await res.text());
      if (!res.ok || !isObj(data)) {
        throw new Error(isObj(data) ? (asStr(data, 'error') ?? 'Verify failed') : 'Verify failed');
      }
      const liveObj = isObj(data['live']) ? data['live'] : {};
      const witnessesObj = isObj(liveObj['witnesses']) ? liveObj['witnesses'] : {};
      const diffObj = isObj(liveObj['diffGuard']) ? liveObj['diffGuard'] : {};
      const passed = asBool(data, 'passed') ?? false;
      setVerifySummary({
        passed,
        sealValid: asBool(data, 'sealValid') ?? false,
        witnessesPassed: asBool(witnessesObj, 'passed') ?? false,
        diffPassed: asBool(diffObj, 'passed') ?? false,
        diffViolations: asNum(diffObj, 'totalAddedViolations') ?? 0,
        regressions: parseVerifyDeltaList(data['regressions']),
        improvements: parseVerifyDeltaList(data['improvements']),
      });
      if (isObj(data['handoffDrift'])) {
        setHandoffVerify(parseHandoffVerifyObj(data['handoffDrift']));
      }
      onCommitLog?.(
        `[CRUCIBLE] Verify ${passed ? 'PASSED' : 'FAILED'} on ${intake?.repoName ?? selectedRepo}.`,
        passed ? 'success' : 'warning',
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Verify request failed.');
    } finally {
      setBusy(null);
    }
  };

  const handleLockRatchet = async () => {
    if (!selectedRepo || busy) return;
    setBusy('ratchet');
    setErrorMsg(null);
    try {
      const res = await fetch('/api/crucible/ratchet', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ repoPath: selectedRepo }),
      });
      const data: unknown = JSON.parse(await res.text());
      if (!isObj(data)) throw new Error('Invalid ratchet response');
      const result: RatchetLockResult = {
        written: asBool(data, 'written') ?? false,
        reason: asStr(data, 'reason') ?? '',
        baselinePath: asStr(data, 'baselinePath') ?? '',
        previousSeal: asStr(data, 'previousSeal'),
        newSeal: asStr(data, 'newSeal'),
        improvements: parseVerifyDeltaList(data['improvements']),
        regressions: parseVerifyDeltaList(data['regressions']),
        graduatedZeroGates: Array.isArray(data['graduatedZeroGates'])
          ? data['graduatedZeroGates'].filter((g): g is string => typeof g === 'string')
          : [],
        baseline: parseBaselineObj(data['baseline']),
      };
      setRatchetMsg(result.reason);
      if (result.baseline) setBaseline(result.baseline);
      onCommitLog?.(`[CRUCIBLE] Ratchet: ${result.reason}`, result.written ? 'success' : 'info');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Ratchet request failed.');
    } finally {
      setBusy(null);
    }
  };

  const handleCompileHandoff = async () => {
    if (!selectedRepo || busy) return;
    setBusy('handoff');
    setErrorMsg(null);
    try {
      const res = await fetch('/api/crucible/handoff', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ repoPath: selectedRepo }),
      });
      const data: unknown = JSON.parse(await res.text());
      if (!res.ok || !isObj(data)) {
        throw new Error(isObj(data) ? (asStr(data, 'error') ?? 'Compile failed') : 'Compile failed');
      }
      setHandoffContent(asStr(data, 'content') ?? '');
      setHandoffVerify(parseHandoffVerifyObj(data['verify']));
      onCommitLog?.('[CRUCIBLE] Compiled and verified XML NEXT_SESSION_PROMPT.md.', 'success');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Handoff compile failed.');
    } finally {
      setBusy(null);
    }
  };

  const handleRunCrossCheck = async () => {
    if (!selectedRepo || busy) return;
    setBusy('crosscheck');
    setErrorMsg(null);
    try {
      const res = await fetch('/api/crucible/crosscheck', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          repoPath: selectedRepo,
          mode: crossCheckMode,
          builderModelId: builderModel,
          allowSelfReview,
        }),
      });
      const data: unknown = JSON.parse(await res.text());
      if (!res.ok || !isObj(data)) {
        throw new Error(isObj(data) ? (asStr(data, 'error') ?? 'Cross-check failed') : 'Cross-check failed');
      }
      const artifact = parseCrossCheckObj(data['artifact']);
      setCrossCheckResult(artifact);
      if (artifact) {
        onCommitLog?.(
          `[CRUCIBLE] Cross-check (${artifact.mode}): ${artifact.consensusVerdict} (${artifact.verifierModelIds.length} verifier(s)).`,
          artifact.consensusVerdict === 'APPROVE_AND_RATCHET' ? 'success' : 'warning',
        );
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Cross-check request failed.');
    } finally {
      setBusy(null);
    }
  };

  const handleCopyPrompt = async () => {
    if (!handoffContent) return;
    try {
      await navigator.clipboard.writeText(handoffContent);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      setErrorMsg('Clipboard write denied by browser.');
    }
  };

  const metricCards = baseline
    ? [
        { label: 'Typecheck', value: baseline.metrics.tscErrors, sub: 'tsc errors', accent: '#9ddf2e' },
        { label: 'Lint Debt', value: baseline.metrics.eslintWarnings, sub: `${baseline.metrics.eslintErrors} errors`, accent: '#38bdf8' },
        { label: 'Prod Casts', value: baseline.metrics.asAnyProduction + baseline.metrics.asUnknownAsProduction, sub: `${baseline.metrics.asAnyProduction} any / ${baseline.metrics.asUnknownAsProduction} chain`, accent: '#fbbf24' },
        { label: 'Boundaries', value: baseline.metrics.wireJsonCastsProduction + baseline.metrics.jsonParseCastsProduction + baseline.metrics.unvalidatedRequestBodies, sub: `${baseline.metrics.wireJsonCastsProduction} wire / ${baseline.metrics.jsonParseCastsProduction} parse / ${baseline.metrics.unvalidatedRequestBodies} req`, accent: '#f97316' },
        { label: 'Dead Modules', value: baseline.metrics.deadModules, sub: 'unreachable src/', accent: '#c4b5fd' },
        { label: 'Untracked', value: baseline.metrics.untrackedSourceFiles, sub: 'source roots', accent: '#9ddf2e' },
      ]
    : [];

  return (
    <div className="flex flex-col gap-4 min-h-0">
      {/* Panel 1: Workspace Selector & Forensic Intake Bar */}
      <header className="border border-[#44483a] bg-[#0f1410] p-4 flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="font-mono text-sm font-bold uppercase tracking-[0.22em] text-[#9ddf2e] flex items-center gap-2">
              <Sparkles className="h-4 w-4" />
              Alchm Crucible
            </h1>
            <p className="font-mono text-[10px] uppercase tracking-[0.14em] text-[#8f9282] mt-0.5">
              Monotonic Ratchet · Two-Witness Verification · XML State Compiler · Blind Cross-Model Council
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <label htmlFor="crucible-workspace" className="sr-only">Target workspace</label>
            <select
              id="crucible-workspace"
              value={selectedRepo}
              onChange={(e) => handleSelectRepo(e.target.value)}
              className="border border-[#44483a] bg-[#090d0a] px-3 py-1.5 font-mono text-[11px] text-[#e3e3d8] focus:border-[#9ddf2e] focus:outline-none"
            >
              {workspaces.map((ws) => (
                <option key={ws.path} value={ws.path} disabled={!ws.exists}>
                  {ws.name} {ws.exists ? '' : '(missing)'}
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={() => selectedRepo && loadWorkspaceData(selectedRepo)}
              disabled={busy !== null}
              className="border border-[#44483a] bg-[#161c17] px-2.5 py-1.5 font-mono text-[10px] uppercase text-[#c2cab0] hover:border-[#38bdf8] hover:text-[#38bdf8] flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              <RefreshCw className={`h-3 w-3 ${busy === 'loading' ? 'animate-spin' : ''}`} />
              Refresh
            </button>
          </div>
        </div>

        {/* Intake telemetry strip */}
        {intake && (
          <div className="grid grid-cols-2 md:grid-cols-5 gap-2 pt-2 border-t border-[#44483a]/50 font-mono text-[10px]">
            <div className="flex items-center gap-1.5 text-[#c2cab0]">
              <GitBranch className="h-3.5 w-3.5 text-[#38bdf8]" />
              <span className="truncate">{intake.branch}@{intake.headSha.slice(0, 7)}</span>
            </div>
            <div className="text-[#c2cab0]">
              Ports:{' '}
              <span className={intake.ports.some((p) => p.occupied) ? 'text-[#fbbf24]' : 'text-[#9ddf2e]'}>
                {intake.ports.filter((p) => p.occupied).map((p) => p.port).join(', ') || 'all clean'}
              </span>
            </div>
            <div className="text-[#c2cab0]">
              Untracked:{' '}
              <span className={intake.untrackedSourceFiles.length > 0 ? 'text-[#fbbf24]' : 'text-[#9ddf2e]'}>
                {intake.untrackedSourceFiles.length} src
              </span>
            </div>
            <div className="text-[#c2cab0]">
              Stack:{' '}
              <span className="text-[#38bdf8]">
                {intake.stack.packageManager}
                {intake.stack.hasCargoToml ? '+rust' : ''}
                {intake.stack.hasPyprojectToml ? '+py' : ''}
              </span>
            </div>
            <div className="flex items-center justify-end gap-1.5">
              {verifySummary ? (
                <span className={verifySummary.witnessesPassed ? 'text-[#9ddf2e]' : 'text-[#ffb4ab]'}>
                  WITNESSES: {verifySummary.witnessesPassed ? 'PASSED' : 'FAILED'}
                </span>
              ) : (
                <span className="text-[#8f9282]">WITNESSES: READY</span>
              )}
            </div>
          </div>
        )}

        {telemetry.pendingCodes.length > 0 && (
          <div className="border border-[#9ddf2e]/50 bg-[#9ddf2e]/10 px-3 py-2 font-mono text-[11px] text-[#e3e3d8] flex flex-wrap items-center justify-between gap-2">
            <span>
              Pending CLI device login: <strong className="text-[#9ddf2e]">{telemetry.pendingCodes[0]}</strong>
            </span>
            <button
              type="button"
              onClick={() => handleApproveDevice(telemetry.pendingCodes[0])}
              className="border border-[#9ddf2e] bg-[#9ddf2e]/20 px-2.5 py-1 text-[10px] font-bold uppercase text-[#9ddf2e] hover:bg-[#9ddf2e]/30 cursor-pointer"
            >
              Approve CLI Login
            </button>
          </div>
        )}

        {(telemetry.reposSynced > 0 || telemetry.linkedDevices > 0) && (
          <div className="border border-[#38bdf8]/30 bg-[#38bdf8]/5 px-3 py-1.5 font-mono text-[10px] text-[#c2cab0] flex flex-wrap items-center justify-between gap-2">
            <span>
              CLI Sync: <span className="text-[#38bdf8]">{telemetry.linkedDevices} device(s)</span> ·{' '}
              <span className="text-[#38bdf8]">{telemetry.reposSynced} repo(s)</span>
            </span>
            <span className="text-[#9ddf2e]">
              Saved ~{Math.round(telemetry.estimatedTokensSaved / 1000)}k tokens · {telemetry.receiptHits} receipt hit(s)
            </span>
          </div>
        )}

        {errorMsg && (
          <div className="border border-[#ffb4ab]/40 bg-[#ffb4ab]/10 px-3 py-2 font-mono text-[11px] text-[#ffb4ab] flex items-center gap-2">
            <ShieldAlert className="h-4 w-4 shrink-0" />
            <span>{errorMsg}</span>
          </div>
        )}
      </header>

      {/* Accessible tablist (Modern Web Guidance aria-selected + 3px bottom border) */}
      <div
        role="tablist"
        aria-label="Alchm Crucible cockpit views"
        className="flex gap-1 border-b border-[#44483a] overflow-x-auto"
      >
        {(
          [
            { id: 'ratchet', label: 'Monotonic Ratchet Matrix' },
            { id: 'handoff', label: 'XML NEXT_SESSION_PROMPT' },
            { id: 'crosscheck', label: 'Cross-Model Council Arena' },
          ] as const
        ).map((tab) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            id={`crucible-tab-${tab.id}`}
            aria-selected={activePanel === tab.id}
            onClick={() => setActivePanel(tab.id)}
            className={`crucible-tab font-mono text-[11px] uppercase tracking-[0.14em] px-4 py-2.5 whitespace-nowrap cursor-pointer ${
              activePanel === tab.id ? 'text-[#9ddf2e]' : 'text-[#8f9282] hover:text-[#e3e3d8]'
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {/* Panel 2: Monotonic Ratchet Matrix */}
      <section
        role="tabpanel"
        aria-labelledby="crucible-tab-ratchet"
        hidden={activePanel !== 'ratchet'}
      >
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
          <div className="lg:col-span-4 border border-[#44483a] bg-[#0f1410] p-4 flex flex-col items-center justify-between gap-4">
            <div className="w-full flex items-center justify-between">
              <span className="font-mono text-[10px] uppercase tracking-[0.16em] text-[#8f9282]">
                Crucible Health
              </span>
              <span className="font-mono text-[10px] text-[#9ddf2e] flex items-center gap-1">
                <Lock className="h-3 w-3" />
                {baseline ? `${baseline.sealSha256.slice(0, 10)}…` : 'unsealed'}
              </span>
            </div>

            <HealthRing value={baseline?.health.overall ?? 0} label="Crucible health score" />

            <div className="w-full flex gap-2">
              <button
                type="button"
                onClick={handleRunVerify}
                disabled={busy !== null}
                className="flex-1 border border-[#38bdf8]/60 bg-[#38bdf8]/10 py-2 font-mono text-[10px] font-bold uppercase text-[#38bdf8] hover:bg-[#38bdf8]/20 flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                {busy === 'verify' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ShieldCheck className="h-3.5 w-3.5" />}
                Run Verify
              </button>
              <button
                type="button"
                onClick={handleLockRatchet}
                disabled={busy !== null}
                className="flex-1 border border-[#9ddf2e]/60 bg-[#9ddf2e]/10 py-2 font-mono text-[10px] font-bold uppercase text-[#9ddf2e] hover:bg-[#9ddf2e]/20 flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                {busy === 'ratchet' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Lock className="h-3.5 w-3.5" />}
                Lock Ratchet
              </button>
            </div>

            {ratchetMsg && (
              <p className="w-full border border-[#44483a] bg-[#090d0a] px-2.5 py-2 font-mono text-[10px] text-[#c2cab0]">
                {ratchetMsg}
              </p>
            )}
          </div>

          <div className="lg:col-span-8 flex flex-col gap-3">
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
              {metricCards.map((card) => (
                <div key={card.label} className="border border-[#44483a] bg-[#0f1410] p-3">
                  <div className="font-mono text-[9px] uppercase tracking-[0.16em] text-[#8f9282]">
                    {card.label}
                  </div>
                  <div className="mt-1 font-mono text-2xl font-bold" style={{ color: card.accent }}>
                    {card.value}
                  </div>
                  <div className="font-mono text-[10px] text-[#c2cab0] mt-0.5">{card.sub}</div>
                </div>
              ))}
            </div>

            {verifySummary && (
              <div className="border border-[#44483a] bg-[#090d0a] p-3 font-mono text-[11px] flex flex-col gap-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className={verifySummary.passed ? 'text-[#9ddf2e] font-bold' : 'text-[#ffb4ab] font-bold'}>
                    {verifySummary.passed ? '✓ VERIFY PASSED' : '✕ VERIFY FAILED'}
                  </span>
                  <span className="text-[#c2cab0] text-[10px]">
                    Seal: {verifySummary.sealValid ? 'VALID' : 'TAMPERED'} · Diff-Guard:{' '}
                    {verifySummary.diffPassed ? '0 new debt' : `+${verifySummary.diffViolations} violations`}
                  </span>
                </div>
                {verifySummary.improvements.length > 0 && (
                  <div className="text-[#9ddf2e] text-[10px]">
                    Improvements:{' '}
                    {verifySummary.improvements.map((i) => `${i.metric} (${i.delta})`).join(', ')}
                  </div>
                )}
                {verifySummary.regressions.length > 0 && (
                  <div className="text-[#ffb4ab] text-[10px]">
                    Regressions:{' '}
                    {verifySummary.regressions.map((r) => `${r.metric} (+${r.delta})`).join(', ')}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </section>

      {/* Panel 3: XML NEXT_SESSION_PROMPT.md State Compiler */}
      <section
        role="tabpanel"
        aria-labelledby="crucible-tab-handoff"
        hidden={activePanel !== 'handoff'}
      >
        <div className="border border-[#44483a] bg-[#0f1410] p-4 flex flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 font-mono text-[11px]">
              <FileCode2 className="h-4 w-4 text-[#38bdf8]" />
              <span className="text-[#e3e3d8] font-bold">NEXT_SESSION_PROMPT.md</span>
              {handoffVerify && (
                <span
                  className={`px-2 py-0.5 text-[9px] uppercase border ${
                    handoffVerify.passed
                      ? 'border-[#9ddf2e]/50 bg-[#9ddf2e]/10 text-[#9ddf2e]'
                      : 'border-[#fbbf24]/50 bg-[#fbbf24]/10 text-[#fbbf24]'
                  }`}
                >
                  {handoffVerify.passed ? `v${handoffVerify.version ?? '?'} CLEAN` : `${handoffVerify.issues.length} DRIFT ISSUE(S)`}
                </span>
              )}
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handleCompileHandoff}
                disabled={busy !== null}
                className="border border-[#38bdf8]/60 bg-[#38bdf8]/10 px-3 py-1.5 font-mono text-[10px] font-bold uppercase text-[#38bdf8] hover:bg-[#38bdf8]/20 flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                {busy === 'handoff' ? <Loader2 className="h-3 w-3 animate-spin" /> : <RefreshCw className="h-3 w-3" />}
                Compile / Bump Version
              </button>
              <button
                type="button"
                onClick={handleCopyPrompt}
                disabled={!handoffContent}
                className="border border-[#9ddf2e]/60 bg-[#9ddf2e]/10 px-3 py-1.5 font-mono text-[10px] font-bold uppercase text-[#9ddf2e] hover:bg-[#9ddf2e]/20 flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                {copied ? <CheckCircle2 className="h-3 w-3" /> : <ClipboardCopy className="h-3 w-3" />}
                {copied ? 'Copied' : 'Copy Session Prompt'}
              </button>
            </div>
          </div>

          {handoffVerify && handoffVerify.issues.length > 0 && (
            <ul className="border border-[#fbbf24]/40 bg-[#fbbf24]/5 p-2.5 font-mono text-[10px] text-[#fbbf24] space-y-1">
              {handoffVerify.issues.map((issue, idx) => (
                <li key={`${issue.kind}-${idx}`}>
                  [{issue.kind}] {issue.message}
                </li>
              ))}
            </ul>
          )}

          <pre className="border border-[#44483a] bg-[#070a08] p-3 font-mono text-[11px] leading-5 text-[#c2cab0] overflow-auto max-h-[420px] whitespace-pre-wrap">
            {handoffContent || 'No NEXT_SESSION_PROMPT.md found. Click "Compile / Bump Version" to generate.'}
          </pre>
        </div>
      </section>

      {/* Panel 4: Cross-Model Council Arena */}
      <section
        role="tabpanel"
        aria-labelledby="crucible-tab-crosscheck"
        hidden={activePanel !== 'crosscheck'}
      >
        <div className="border border-[#44483a] bg-[#0f1410] p-4 flex flex-col gap-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap gap-1.5">
              {runners.map((r) => (
                <span
                  key={r.id}
                  title={r.reason}
                  className={`px-2 py-1 border font-mono text-[9px] uppercase ${
                    r.available && r.authenticated
                      ? 'border-[#9ddf2e]/50 bg-[#9ddf2e]/10 text-[#9ddf2e]'
                      : 'border-[#44483a] bg-[#090d0a] text-[#8f9282]'
                  }`}
                >
                  {r.id} · {r.available && r.authenticated ? 'ready' : 'offline'}
                </span>
              ))}
            </div>
            <span className="font-mono text-[9px] uppercase px-2 py-1 border border-[#38bdf8]/40 text-[#38bdf8]">
              Builder != Verifier Enforced
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-3 border-t border-[#44483a]/60 pt-3">
            <select
              aria-label="Cross-check mode"
              value={crossCheckMode}
              onChange={(e) => setCrossCheckMode(e.target.value === 'plan' ? 'plan' : 'review')}
              className="border border-[#44483a] bg-[#090d0a] px-2.5 py-1.5 font-mono text-[11px] text-[#e3e3d8]"
            >
              <option value="review">Adversarial Diff Review</option>
              <option value="plan">Plan Cross-Check</option>
            </select>
            <select
              aria-label="Builder model identity"
              value={builderModel}
              onChange={(e) => setBuilderModel(e.target.value)}
              className="border border-[#44483a] bg-[#090d0a] px-2.5 py-1.5 font-mono text-[11px] text-[#e3e3d8]"
            >
              {runners.map((r) => (
                <option key={r.id} value={r.id}>
                  Builder: {r.id}
                </option>
              ))}
            </select>
            <label className="flex items-center gap-1.5 font-mono text-[10px] text-[#c2cab0] cursor-pointer">
              <input
                type="checkbox"
                checked={allowSelfReview}
                onChange={(e) => setAllowSelfReview(e.target.checked)}
              />
              Allow offline self-review
            </label>
            <button
              type="button"
              onClick={handleRunCrossCheck}
              disabled={busy !== null}
              className="ml-auto border border-[#fbbf24]/60 bg-[#fbbf24]/10 px-3.5 py-1.5 font-mono text-[10px] font-bold uppercase text-[#fbbf24] hover:bg-[#fbbf24]/20 flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              {busy === 'crosscheck' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
              Run Cross-Check
            </button>
          </div>

          {crossCheckResult && (
            <div className="flex flex-col gap-3">
              <div
                className={`border px-3 py-2 font-mono text-[11px] flex flex-wrap items-center justify-between gap-2 ${
                  crossCheckResult.consensusVerdict === 'APPROVE_AND_RATCHET'
                    ? 'border-[#9ddf2e]/60 bg-[#9ddf2e]/10 text-[#9ddf2e]'
                    : 'border-[#fbbf24]/60 bg-[#fbbf24]/10 text-[#fbbf24]'
                }`}
              >
                <span className="font-bold">
                  VERDICT: {crossCheckResult.consensusVerdict} (confidence {crossCheckResult.confidence})
                </span>
                <span className="text-[10px]">
                  Verifiers: {crossCheckResult.verifierModelIds.join(', ')} · Blind:{' '}
                  {crossCheckResult.blindPayloadVerified ? 'YES' : 'NO'}
                </span>
              </div>

              <div
                tabIndex={0}
                role="region"
                aria-labelledby="crucible-findings-caption"
                className="crucible-table-wrapper border border-[#44483a] bg-[#090d0a]"
              >
                <table className="crucible-findings-table w-full font-mono text-[11px] text-left">
                  <caption id="crucible-findings-caption" className="sr-only">
                    Cross-model adversarial review findings
                  </caption>
                  <thead className="bg-[#161c17] text-[#8f9282] uppercase text-[9px]">
                    <tr>
                      <th className="px-3 py-2">Location</th>
                      <th className="px-3 py-2">Severity</th>
                      <th className="px-3 py-2">Finding</th>
                      <th className="px-3 py-2">Minimal Fix</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#44483a]/40 text-[#c2cab0]">
                    {crossCheckResult.blockingFindings.length === 0 ? (
                      <tr>
                        <th className="px-3 py-2 text-[#9ddf2e]">0 blockers</th>
                        <td className="px-3 py-2">—</td>
                        <td className="px-3 py-2">All blind verification checks passed cleanly.</td>
                        <td className="px-3 py-2">Ready to ratchet.</td>
                      </tr>
                    ) : (
                      crossCheckResult.blockingFindings.map((f, idx) => (
                        <tr key={`${f.file}-${f.line}-${idx}`}>
                          <th className="px-3 py-2 text-[#38bdf8] whitespace-nowrap">
                            {f.file}:{f.line}
                          </th>
                          <td className="px-3 py-2 uppercase text-[#fbbf24]">{f.severity}</td>
                          <td className="px-3 py-2">{f.title}</td>
                          <td className="px-3 py-2">{f.minimalFix}</td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      </section>
    </div>
  );
};
