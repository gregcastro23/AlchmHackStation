import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  ColdArchivePreview,
  CompileHandoffOptions,
  CompletedTrackInput,
  CrucibleBaselineArtifact,
  HandoffVerifyIssue,
  HandoffVerifyResult,
  SemanticHandoffAuditArtifact,
} from './types';
import {
  computeSha256Hex,
  getNumber,
  getString,
  isRecord,
  parseJsonUnknown,
  pathExists,
  runSubprocess,
  sanitizeSecrets,
} from './fsWalk';
import { resolveRepoCacheDir } from './cachePaths';
import { inspectCodebase } from './intake';
import {
  computeWorkspaceTreeState,
  isEphemeralCrucibleCachePath,
  readCleanReceiptForCommit,
  readMatchingReceipt,
} from './receipt';
import { hasPlausibleApiKey } from './models/registry';
import { classifyRunnerError, prioritizeProductionDiffBlocks } from './models/runners';
import {
  JEV_DEFAULT_MODEL,
  buildJevHandoffVerifyWindows,
  evaluateJevHandoffVerifyMultiWindowResponses,
  type JevHandoffClaimsSummary,
  type JevHandoffReceiptSummary,
} from './models/jevQuestions';

export const DEFAULT_HANDOFF_FILENAME = 'NEXT_SESSION_PROMPT.md';
export const DEFAULT_BASELINE_REL_PATH = '.alchm/baselines/crucible-baseline.json';
export const COMPLETED_ARCHIVE_REL_PATH = '.alchm/history/completed-tracks.xml';
export const INLINE_TRACK_LIMIT = 3;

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

function healStalePaths(text: string): string {
  const home = os.homedir();
  const userName = path.basename(home);
  return text
    .replace(/\/Users\/GregCastro\/Desktop\/AlchmHackStation\/AlchmHackStation/g, `${home}/Desktop/AlchmHackStation`)
    .replace(/\/Users\/GregCastro\/ASOL\/alchm-agents-solana/g, `${home}/Desktop/AlchmAgentsSolana`)
    .replace(/\/Users\/GregCastro\/Pentacles/g, `${home}/Pentacles`)
    .replace(/\/Users\/GregCastro\//g, `/Users/${userName}/`);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function normalizePortableRepoPaths(
  text: string,
  roots: {
    repoPath: string;
    gitRoot?: string | null;
    primaryRepoRoot?: string | null;
    realRoots?: readonly string[];
  },
): string {
  let out = healStalePaths(text);
  const home = os.homedir().replace(/\/+$/, '');
  const rootSet = new Set<string>();
  for (const candidate of [
    roots.repoPath,
    roots.gitRoot ?? '',
    roots.primaryRepoRoot ?? '',
    ...(roots.realRoots ?? []),
  ]) {
    if (!candidate) continue;
    const clean = path.resolve(candidate).replace(/\/+$/, '');
    if (clean && clean !== '/') rootSet.add(clean);
  }
  const sortedRoots = [...rootSet].sort((a, b) => b.length - a.length);

  const primaryClean = roots.primaryRepoRoot
    ? path.resolve(roots.primaryRepoRoot).replace(/\/+$/, '')
    : null;
  const primaryHomeTilde =
    primaryClean && primaryClean.startsWith(`${home}/`)
      ? `~/${primaryClean.slice(home.length + 1)}`
      : '../node_modules_parent';

  for (const root of sortedRoots) {
    const escaped = escapeRegExp(root);
    // Preserve symlink docs such as `ln -s /Users/.../repo/node_modules node_modules`
    out = out.replace(
      new RegExp(`${escaped}/node_modules(?=[\\s'"\\\`\\),;:]|$)`, 'g'),
      primaryHomeTilde === '../node_modules_parent'
        ? '../node_modules'
        : `${primaryHomeTilde}/node_modules`,
    );
    // Convert file:///Users/.../repo/path -> path
    out = out.replace(new RegExp(`file://${escaped}/`, 'g'), '');
    // Convert /Users/.../repo/path -> path
    out = out.replace(new RegExp(`${escaped}/`, 'g'), '');
    // Convert standalone /Users/.../repo (not followed by /) -> .
    out = out.replace(new RegExp(`${escaped}(?![/\\w.-])`, 'g'), '.');
  }

  // Strip any remaining machine-local /Users/<name>/ or /home/<name>/ absolute prefixes
  out = out.replace(/(?<![A-Za-z0-9_./:-])(?:file:\/\/)?\/(?:Users|home)\/[A-Za-z0-9._-]+\//g, '~/');
  return out;
}

function bumpMinorVersion(prev: string | null): string {
  if (!prev) return '2.0.0';
  const parts = prev.split('.').map((p) => Number.parseInt(p, 10));
  if (parts.length === 3 && parts.every((n) => Number.isInteger(n))) {
    return `${parts[0]}.${parts[1] + 1}.0`;
  }
  if (parts.length === 2 && parts.every((n) => Number.isInteger(n))) {
    return `${parts[0]}.${parts[1] + 1}.0`;
  }
  return '2.0.0';
}

function extractXmlTagBlock(xml: string, tagName: string): string | null {
  const re = new RegExp(`<${tagName}\\b[^>]*>([\\s\\S]*?)<\\/${tagName}>`, 'i');
  const match = re.exec(xml);
  return match ? match[0] : null;
}

function extractTagAttributes(xml: string, tagName: string): Record<string, string> | null {
  const re = new RegExp(`<${tagName}\\b([^>]*?)\\/?>`, 'i');
  const match = re.exec(xml);
  if (!match) return null;
  const attrs: Record<string, string> = {};
  const attrRe = /([a-zA-Z0-9_:-]+)\s*=\s*"([^"]*)"/g;
  let attrMatch: RegExpExecArray | null = attrRe.exec(match[1]);
  while (attrMatch) {
    attrs[attrMatch[1]] = unescapeXml(attrMatch[2]);
    attrMatch = attrRe.exec(match[1]);
  }
  return attrs;
}

function parseLegacyMarkdownTracks(markdown: string): CompletedTrackInput[] {
  const tracks: CompletedTrackInput[] = [];
  const headingRe = /^###\s+(Phase\s+[^:\n]+):\s*([^\n]+?)\s*\(COMPLETE\)\s*$/gim;
  const matches: Array<{ index: number; endIndex: number; id: string; name: string }> = [];

  let m: RegExpExecArray | null = headingRe.exec(markdown);
  while (m) {
    matches.push({
      index: m.index,
      endIndex: m.index + m[0].length,
      id: m[1].toLowerCase().replace(/\s+/g, '-'),
      name: `${m[1].trim()}: ${m[2].trim()}`,
    });
    m = headingRe.exec(markdown);
  }

  for (let i = 0; i < matches.length; i += 1) {
    const start = matches[i].endIndex;
    const nextHeadingIdx = markdown.slice(start).search(/^#{2,3}\s+/m);
    const sliceEnd = nextHeadingIdx === -1 ? markdown.length : start + nextHeadingIdx;
    const body = markdown.slice(start, sliceEnd);
    const items: string[] = [];
    for (const line of body.split('\n')) {
      const trimmed = line.trim();
      if (trimmed.startsWith('* ') || trimmed.startsWith('- ')) {
        items.push(healStalePaths(trimmed.slice(2).trim()));
      }
    }
    if (items.length > 0) {
      tracks.push({
        id: matches[i].id,
        name: healStalePaths(matches[i].name),
        items,
      });
    }
  }

  return tracks;
}

function parseLegacyMarkdownTasks(markdown: string): Array<{ id: string; name: string; items: string[] }> {
  const tasks: Array<{ id: string; name: string; items: string[] }> = [];
  const headingRe = /^###\s+(Task\s+[0-9.]+):\s*([^\n]+)$/gim;
  const matches: Array<{ endIndex: number; id: string; name: string }> = [];

  let m: RegExpExecArray | null = headingRe.exec(markdown);
  while (m) {
    matches.push({
      endIndex: m.index + m[0].length,
      id: m[1].toLowerCase().replace(/\s+/g, '-'),
      name: `${m[1].trim()}: ${healStalePaths(m[2].trim())}`,
    });
    m = headingRe.exec(markdown);
  }

  for (let i = 0; i < matches.length; i += 1) {
    const start = matches[i].endIndex;
    const nextHeadingIdx = markdown.slice(start).search(/^#{2,3}\s+/m);
    const sliceEnd = nextHeadingIdx === -1 ? markdown.length : start + nextHeadingIdx;
    const body = markdown.slice(start, sliceEnd);
    const items: string[] = [];
    for (const line of body.split('\n')) {
      const trimmed = line.trim();
      if (trimmed.startsWith('* ') || trimmed.startsWith('- ')) {
        items.push(healStalePaths(trimmed.slice(2).trim()));
      }
    }
    if (items.length > 0) {
      tasks.push({ id: matches[i].id, name: matches[i].name, items });
    }
  }

  return tasks;
}

function parseExistingXmlTracks(xml: string): CompletedTrackInput[] {
  const block = extractXmlTagBlock(xml, 'completed_state');
  if (!block) return [];
  const tracks: CompletedTrackInput[] = [];
  const trackRe = /<track\s+id="([^"]*)"\s+name="([^"]*)">([\s\S]*?)<\/track>/gi;
  let m: RegExpExecArray | null = trackRe.exec(block);
  while (m) {
    const id = unescapeXml(m[1]);
    const name = unescapeXml(m[2]);
    const body = m[3];
    const items: string[] = [];
    const itemRe = /<item>([\s\S]*?)<\/item>/gi;
    let im: RegExpExecArray | null = itemRe.exec(body);
    while (im) {
      items.push(unescapeXml(im[1].trim()));
      im = itemRe.exec(body);
    }
    tracks.push({ id, name, items });
    m = trackRe.exec(xml);
  }
  return tracks;
}

function extractExistingDomainInvariants(xml: string): string[] {
  const block = extractXmlTagBlock(xml, 'hard_invariants');
  if (!block) return [];
  const preserved: string[] = [];
  const invRe = /<invariant\b([^>]*)>([\s\S]*?)<\/invariant>/gi;
  let m: RegExpExecArray | null = invRe.exec(block);
  while (m) {
    if (!/\bid="static_ratchets"/.test(m[1])) {
      preserved.push(m[0]);
    }
    m = invRe.exec(block);
  }
  return preserved;
}

function parseExistingTracksSafe(existing: string): {
  isXml: boolean;
  prevVersion: string | null;
  tracks: CompletedTrackInput[];
  domainInvariants: string[];
  legacyTasks: Array<{ id: string; name: string; items: string[] }>;
} {
  const trimmed = existing.trim();
  if (trimmed.startsWith('<session_handoff')) {
    const rootAttrs = extractTagAttributes(trimmed, 'session_handoff');
    const block = extractXmlTagBlock(trimmed, 'completed_state') ?? '';
    const tracks: CompletedTrackInput[] = [];
    const trackRe = /<track\s+id="([^"]*)"\s+name="([^"]*)">([\s\S]*?)<\/track>/gi;
    let tm: RegExpExecArray | null = trackRe.exec(block);
    while (tm) {
      const items: string[] = [];
      const itemRe = /<item>([\s\S]*?)<\/item>/gi;
      let im: RegExpExecArray | null = itemRe.exec(tm[3]);
      while (im) {
        items.push(unescapeXml(im[1].trim()));
        im = itemRe.exec(tm[3]);
      }
      tracks.push({
        id: unescapeXml(tm[1]),
        name: unescapeXml(tm[2]),
        items,
      });
      tm = trackRe.exec(block);
    }
    // Keep unused helper reference eliminated cleanly by using inline parse
    return {
      isXml: true,
      prevVersion: rootAttrs?.['version'] ?? null,
      tracks,
      domainInvariants: extractExistingDomainInvariants(trimmed),
      legacyTasks: [],
    };
  }
  void parseExistingXmlTracks;

  return {
    isXml: false,
    prevVersion: null,
    tracks: parseLegacyMarkdownTracks(existing),
    domainInvariants: [],
    legacyTasks: parseLegacyMarkdownTasks(existing),
  };
}

function renderObjectiveXml(obj: {
  id: string;
  priority: 'P0' | 'P1' | 'P2';
  order: number;
  name: string;
  targetFiles: string[];
  workerSlice: string;
  description: string;
  acceptanceCommand: string;
}): string {
  const filesXml = obj.targetFiles.map((f) => `        ${escapeXml(f)}`).join('\n');
  return [
    `    <objective id="${escapeXml(obj.id)}" priority="${obj.priority}" order="${obj.order}" name="${escapeXml(obj.name)}">`,
    `      <target_files>`,
    filesXml || '        src/',
    `      </target_files>`,
    `      <worker_slice>${escapeXml(obj.workerSlice)}</worker_slice>`,
    `      <specification>${escapeXml(obj.description)}</specification>`,
    `      <acceptance_command>${escapeXml(obj.acceptanceCommand)}</acceptance_command>`,
    `    </objective>`,
  ].join('\n');
}

function renderTrackXml(track: CompletedTrackInput): string {
  const itemsXml = track.items
    .map((item) => `      <item>${escapeXml(item)}</item>`)
    .join('\n');
  return [
    `    <track id="${escapeXml(track.id)}" name="${escapeXml(track.name)}">`,
    itemsXml,
    `    </track>`,
  ].join('\n');
}

function parseTracksFromBlock(block: string): CompletedTrackInput[] {
  const tracks: CompletedTrackInput[] = [];
  const trackRe = /<track\s+id="([^"]*)"\s+name="([^"]*)">([\s\S]*?)<\/track>/gi;
  let tm: RegExpExecArray | null = trackRe.exec(block);
  while (tm) {
    const items: string[] = [];
    const itemRe = /<item>([\s\S]*?)<\/item>/gi;
    let im: RegExpExecArray | null = itemRe.exec(tm[3]);
    while (im) {
      items.push(unescapeXml(im[1].trim()));
      im = itemRe.exec(tm[3]);
    }
    tracks.push({
      id: unescapeXml(tm[1]),
      name: unescapeXml(tm[2]),
      items,
    });
    tm = trackRe.exec(block);
  }
  return tracks;
}

function mergeTracksChronologically(
  ...groups: ReadonlyArray<readonly CompletedTrackInput[]>
): CompletedTrackInput[] {
  const seen = new Set<string>();
  const merged: CompletedTrackInput[] = [];
  for (const group of groups) {
    for (const track of group) {
      if (seen.has(track.id)) continue;
      seen.add(track.id);
      merged.push(track);
    }
  }
  return merged;
}

function extractRawTrackEntries(block: string): Array<{ id: string; raw: string }> {
  const entries: Array<{ id: string; raw: string }> = [];
  const trackRe = /<track\b([^>]*)>([\s\S]*?)<\/track>/gi;
  let tm: RegExpExecArray | null = trackRe.exec(block);
  while (tm) {
    const idMatch = /\bid="([^"]*)"/i.exec(tm[1]);
    const id = idMatch ? unescapeXml(idMatch[1]) : `track-${entries.length + 1}`;
    entries.push({ id, raw: `    ${tm[0].trim()}` });
    tm = trackRe.exec(block);
  }
  return entries;
}

function extractCustomObjectiveBlocks(xml: string): string[] {
  const block = extractXmlTagBlock(xml, 'next_horizon_backlog');
  if (!block) return [];
  const preserved: string[] = [];
  const objRe = /<objective\b([^>]*)>[\s\S]*?<\/objective>/gi;
  let m: RegExpExecArray | null = objRe.exec(block);
  while (m) {
    const idMatch = /\bid="([^"]*)"/i.exec(m[1]);
    const id = idMatch ? idMatch[1] : '';
    if (!id.startsWith('CRUCIBLE-')) {
      preserved.push(`    ${m[0].trim()}`);
    }
    m = objRe.exec(block);
  }
  return preserved;
}

function mergeRawTrackEntries(
  ...groups: ReadonlyArray<ReadonlyArray<{ id: string; raw: string }>>
): Array<{ id: string; raw: string }> {
  const seen = new Set<string>();
  const merged: Array<{ id: string; raw: string }> = [];
  for (const group of groups) {
    for (const entry of group) {
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
      merged.push(entry);
    }
  }
  return merged;
}

function buildArchiveXml(
  repoName: string,
  olderEntries: ReadonlyArray<{ id: string; raw: string }>,
): string {
  return [
    `<completed_tracks_archive schema_version="1" repo="${escapeXml(repoName)}" track_count="${olderEntries.length}">`,
    olderEntries.map((e) => e.raw).join('\n'),
    `</completed_tracks_archive>`,
    ``,
  ].join('\n');
}

export async function compileNextSessionPrompt(options: CompileHandoffOptions): Promise<string> {
  const { repoPath, intake, baseline } = options;
  const handoffPath = options.existingHandoffPath ?? path.join(repoPath, DEFAULT_HANDOFF_FILENAME);
  const archivePath = path.join(repoPath, COMPLETED_ARCHIVE_REL_PATH);

  let existingRaw = '';
  if (await pathExists(handoffPath)) {
    try {
      existingRaw = await fs.readFile(handoffPath, 'utf8');
    } catch {
      existingRaw = '';
    }
  }

  let archivedRawEntries: Array<{ id: string; raw: string }> = [];
  if (await pathExists(archivePath)) {
    try {
      const archiveRaw = await fs.readFile(archivePath, 'utf8');
      archivedRawEntries = extractRawTrackEntries(archiveRaw);
    } catch {
      archivedRawEntries = [];
    }
  }

  const parsed = parseExistingTracksSafe(existingRaw);
  const isExistingXml = existingRaw.trim().startsWith('<session_handoff');
  const existingTrackEntries = isExistingXml
    ? extractRawTrackEntries(extractXmlTagBlock(existingRaw, 'completed_state') ?? '')
    : parsed.tracks.map((t) => ({ id: t.id, raw: renderTrackXml(t) }));
  const appendedEntries = options.completedTrackToAppend
    ? [{ id: options.completedTrackToAppend.id, raw: renderTrackXml(options.completedTrackToAppend) }]
    : [];

  const version = options.versionOverride ?? (parsed.isXml ? bumpMinorVersion(parsed.prevVersion) : '2.0.0');
  const date = options.dateOverride ?? new Date().toISOString().slice(0, 10);

  let rawTracks = mergeRawTrackEntries(
    archivedRawEntries,
    existingTrackEntries,
    appendedEntries,
  );

  if (rawTracks.length === 0) {
    const initTrack: CompletedTrackInput = {
      id: 'crucible-init',
      name: `Alchm Crucible Baseline Initialization (${date})`,
      items: [
        `Captured sealed baseline ${baseline.sealSha256.slice(0, 12)} at HEAD ${intake.headSha.slice(0, 8)} (health ${baseline.health.overall}/100).`,
      ],
    };
    rawTracks = [{ id: initTrack.id, raw: renderTrackXml(initTrack) }];
  }

  // Resolve realpaths for portable normalization
  const realRoots: string[] = [];
  for (const cand of [repoPath, intake.gitRoot ?? '', intake.primaryRepoRoot ?? '']) {
    if (!cand) continue;
    const real = await fs.realpath(cand).catch(() => path.resolve(cand));
    realRoots.push(real);
  }
  const normalizeText = (s: string): string =>
    normalizePortableRepoPaths(s, {
      repoPath,
      gitRoot: intake.gitRoot,
      primaryRepoRoot: intake.primaryRepoRoot,
      realRoots,
    });

  // Normalize raw track entries so archived tracks also remain portable
  rawTracks = rawTracks.map((entry) => ({
    id: entry.id,
    raw: normalizeText(entry.raw),
  }));

  // Cold-archive older tracks beyond INLINE_TRACK_LIMIT into .alchm/history/completed-tracks.xml
  let coldArchiveTag = '';
  let inlineRawTracks = rawTracks;
  if (rawTracks.length > INLINE_TRACK_LIMIT) {
    const olderEntries = rawTracks.slice(0, rawTracks.length - INLINE_TRACK_LIMIT);
    inlineRawTracks = rawTracks.slice(rawTracks.length - INLINE_TRACK_LIMIT);
    const archiveXml = buildArchiveXml(intake.repoName, olderEntries);
    if (!options.dryRun) {
      await fs.mkdir(path.dirname(archivePath), { recursive: true });
      await fs.writeFile(archivePath, archiveXml, 'utf8');
    }
    const archiveSha256 = computeSha256Hex(archiveXml);
    coldArchiveTag = `    <cold_archive path="${COMPLETED_ARCHIVE_REL_PATH}" track_count="${olderEntries.length}" sha256="${archiveSha256}" />\n`;
  } else if (archivedRawEntries.length > 0) {
    const refreshedArchive = buildArchiveXml(intake.repoName, archivedRawEntries.map((entry) => ({
      id: entry.id,
      raw: normalizeText(entry.raw),
    })));
    if (!options.dryRun) {
      await fs.mkdir(path.dirname(archivePath), { recursive: true });
      await fs.writeFile(archivePath, refreshedArchive, 'utf8');
    }
  }

  const preservedBootSequence = isExistingXml ? extractXmlTagBlock(existingRaw, 'boot_sequence') : null;
  const preservedVerificationGates = isExistingXml ? extractXmlTagBlock(existingRaw, 'verification_gates') : null;
  const preservedCustomObjectives = isExistingXml ? extractCustomObjectiveBlocks(existingRaw) : [];
  void parseTracksFromBlock;
  void mergeTracksChronologically;

  const m = baseline.metrics;
  const occupiedPorts = intake.ports.map((p) => p.port).join(' ');
  const portKillCmd = intake.ports.map((p) => `-ti:${p.port}`).join(' ');
  const worktreeDir = `~/alchm-work/${intake.repoName}`;

  const staticRatchetAttrs = [
    `id="static_ratchets"`,
    `mandatory="true"`,
    `tscErrors="${m.tscErrors}"`,
    `eslintErrors="${m.eslintErrors}"`,
    `eslintWarnings="${m.eslintWarnings}"`,
    `asAnyProduction="${m.asAnyProduction}"`,
    `asUnknownAsProduction="${m.asUnknownAsProduction}"`,
    `singleAsProduction="${m.singleAsProduction}"`,
    `nonNullBangProduction="${m.nonNullBangProduction}"`,
    `wireJsonCastsProduction="${m.wireJsonCastsProduction}"`,
    `jsonParseCastsProduction="${m.jsonParseCastsProduction}"`,
    `unvalidatedRequestBodies="${m.unvalidatedRequestBodies}"`,
    `deadModules="${m.deadModules}"`,
    `untrackedSourceFiles="${m.untrackedSourceFiles}"`,
  ].join(' ');

  const objectives: string[] = [];
  let order = 1;

  if (m.tscErrors > 0 || m.eslintErrors > 0) {
    const compilerTarget = (await pathExists(path.join(repoPath, 'tsconfig.json')))
      ? ['tsconfig.json']
      : ['src/'];
    objectives.push(
      renderObjectiveXml({
        id: 'CRUCIBLE-P0-COMPILER',
        priority: 'P0',
        order: order++,
        name: 'Resolve TypeScript / ESLint Error Blockers',
        targetFiles: compilerTarget,
        workerSlice: 'compiler-gate',
        description: `Reduce tscErrors (${m.tscErrors}) and eslintErrors (${m.eslintErrors}) to 0 before feature work.`,
        acceptanceCommand: 'bun ./bin/alchm.ts crucible verify',
      }),
    );
  }

  if (m.wireJsonCastsProduction > 0 || m.jsonParseCastsProduction > 0 || m.unvalidatedRequestBodies > 0) {
    const boundaryFiles =
      options.wireBoundary?.hotspots.slice(0, 5).map((h) => h.file) ?? ['src/'];
    objectives.push(
      renderObjectiveXml({
        id: 'CRUCIBLE-P0-BOUNDARIES',
        priority: 'P0',
        order: order++,
        name: 'Harden Wire Boundaries (JSON Casts & Request Body Parsing)',
        targetFiles: boundaryFiles,
        workerSlice: 'wire-boundary-parsers',
        description: `Eliminate ${m.wireJsonCastsProduction} wire res.json() cast(s), ${m.jsonParseCastsProduction} JSON.parse() cast(s), and ${m.unvalidatedRequestBodies} unvalidated request body read(s) using runtime type guards.`,
        acceptanceCommand: 'bun ./bin/alchm.ts crucible ratchet',
      }),
    );
  }

  if (options.crossCheckFindings && options.crossCheckFindings.length > 0) {
    const blocking = options.crossCheckFindings.filter(
      (f) => f.severity === 'critical' || f.severity === 'high',
    );
    if (blocking.length > 0) {
      const files = [...new Set(blocking.map((f) => f.file))].slice(0, 6);
      objectives.push(
        renderObjectiveXml({
          id: 'CRUCIBLE-P0-CROSSCHECK',
          priority: 'P0',
          order: order++,
          name: 'Resolve Blocking Cross-Model Review Findings',
          targetFiles: files,
          workerSlice: 'crosscheck-remediation',
          description: blocking
            .slice(0, 5)
            .map((f) => `[${f.severity}] ${f.file}:${f.line} ${f.title}`)
            .join(' | '),
          acceptanceCommand: 'bun ./bin/alchm.ts crucible crosscheck',
        }),
      );
    }
  }

  if (m.asAnyProduction > 0 || m.asUnknownAsProduction > 0) {
    const castFiles = options.assertions?.hotspots.slice(0, 5).map((h) => h.file) ?? ['src/'];
    objectives.push(
      renderObjectiveXml({
        id: 'CRUCIBLE-P1-CASTS',
        priority: 'P1',
        order: order++,
        name: 'Burn Down Production Unsafe Casts (as any / as unknown as)',
        targetFiles: castFiles,
        workerSlice: 'type-narrowing-ratchet',
        description: `Reduce production asAny (${m.asAnyProduction}) and asUnknownAs (${m.asUnknownAsProduction}) with zero new assertions.`,
        acceptanceCommand: 'bun ./bin/alchm.ts crucible ratchet',
      }),
    );
  }

  if (m.deadModules > 0) {
    const deadFiles = options.deadModules?.deadModules.slice(0, 6) ?? ['src/'];
    objectives.push(
      renderObjectiveXml({
        id: 'CRUCIBLE-P2-DEAD-MODULES',
        priority: 'P2',
        order: order++,
        name: 'Prune or Wire Unreachable Dead Modules',
        targetFiles: deadFiles,
        workerSlice: 'dead-module-audit',
        description: `Review ${m.deadModules} unreachable module(s) under src/ and archive or wire confirmed dead code.`,
        acceptanceCommand: 'bun ./bin/alchm.ts crucible ratchet',
      }),
    );
  }

  for (const legacyTask of parsed.legacyTasks) {
    objectives.push(
      renderObjectiveXml({
        id: legacyTask.id.toUpperCase(),
        priority: 'P2',
        order: order++,
        name: legacyTask.name,
        targetFiles: ['src/'],
        workerSlice: legacyTask.id,
        description: legacyTask.items.join(' '),
        acceptanceCommand: 'bun run lint && bun run build',
      }),
    );
  }

  if (objectives.length === 0) {
    objectives.push(
      renderObjectiveXml({
        id: 'CRUCIBLE-P2-MAINTAIN',
        priority: 'P2',
        order: 1,
        name: 'Maintain Monotonic Zero-Debt Floors',
        targetFiles: ['src/'],
        workerSlice: 'maintenance',
        description: 'All primary static gates are green. Continue shipping features with zero new debt.',
        acceptanceCommand: 'bun ./bin/alchm.ts crucible verify',
      }),
    );
  }

  const tracksXml = inlineRawTracks.map((e) => e.raw).join('\n');

  const finalObjectivesBlock =
    preservedCustomObjectives.length > 0
      ? preservedCustomObjectives.join('\n\n')
      : objectives.join('\n\n');

  const bootBlockXml = preservedBootSequence
    ? `  ${normalizeText(preservedBootSequence)}`
    : [
        `  <boot_sequence mandatory="true">`,
        `    <step order="1" name="process_hygiene">Inspect active listeners (lsof ${escapeXml(portKillCmd)}; exit 1 means clean) and check git status -sb, git branch --show-current, and git worktree list.</step>`,
        `    <step order="2" name="isolated_worktree">Place any isolated feature worktrees outside ~/Desktop under ${escapeXml(worktreeDir)}/ so iCloud Drive never evicts or resurrects files.</step>`,
        `    <step order="3" name="no_reaudit_rule">Do NOT re-audit or rewrite settled modules recorded inside completed_state unless broken by new work.</step>`,
        `    <step order="4" name="baseline_first">Run bun ./bin/alchm.ts crucible verify before editing to confirm baseline seal, witnesses, and diff-guard status.</step>`,
        `    <step order="5" name="teardown_listeners">Terminate any spawned dev server before finishing so zero background listeners remain.</step>`,
        `  </boot_sequence>`,
      ].join('\n');

  const gatesBlockXml = preservedVerificationGates
    ? `  ${normalizeText(preservedVerificationGates)}`
    : [
        `  <verification_gates mandatory_before_commit="true">`,
        `    <gate order="1" name="crucible_verify">bun ./bin/alchm.ts crucible verify</gate>`,
        `    <gate order="2" name="lint_and_build">bun run lint &amp;&amp; bun run build</gate>`,
        `    <gate order="3" name="crucible_ratchet">bun ./bin/alchm.ts crucible ratchet</gate>`,
        `  </verification_gates>`,
      ].join('\n');

  const preservedInvariantsXml =
    parsed.domainInvariants.length > 0
      ? `\n${parsed.domainInvariants.map((inv) => `    ${normalizeText(inv)}`).join('\n')}`
      : `\n    <invariant id="secret_isolation" mandatory="true">Never expose API keys, auth tokens, or signing secrets to the browser bundle or commit artifacts.</invariant>\n    <invariant id="two_witness_proof" mandatory="true">Every static zero claim requires a built-in negative control witness proving the scanner catches seeded defects.</invariant>`;

  const normalizedObjectivesBlock = normalizeText(finalObjectivesBlock);

  const existingBaseBranchMatch = isExistingXml
    ? /<base_branch\b[^>]*>([\s\S]*?)<\/base_branch>/i.exec(existingRaw)
    : null;
  const existingBaseBranch = existingBaseBranchMatch
    ? unescapeXml(existingBaseBranchMatch[1].trim())
    : '';
  const candidateCanonical = intake.canonicalBaseBranch ?? intake.branch;
  const resolvedBaseBranch =
    intake.defaultBaseRef !== 'HEAD'
      ? intake.defaultBaseRef.replace(/^origin\//, '')
      : existingBaseBranch && !existingBaseBranch.startsWith('crucible/')
        ? existingBaseBranch
        : candidateCanonical.startsWith('crucible/')
          ? 'main'
          : candidateCanonical;

  const xml = [
    `<session_handoff version="${escapeXml(version)}" date="${escapeXml(date)}" engine="alchm-crucible">`,
    ``,
    `  <metadata>`,
    `    <repository>${escapeXml(intake.repoName)}</repository>`,
    `    <base_branch commit="${escapeXml(intake.headSha)}">${escapeXml(resolvedBaseBranch)}</base_branch>`,
    `    <baseline_seal sha256="${escapeXml(baseline.sealSha256)}" health="${baseline.health.overall}" />`,
    `    <hardware_profile>Apple Silicon / 16 GB Unified Memory</hardware_profile>`,
    `    <runtime_policy>Bun-strict (bun run ..., bunx ..., bun --bun run dev). Never invoke npm or npx. Ports monitored: ${escapeXml(occupiedPorts)}.</runtime_policy>`,
    `  </metadata>`,
    ``,
    bootBlockXml,
    ``,
    `  <hard_invariants>`,
    `    <invariant ${staticRatchetAttrs}>`,
    `      Committed baseline .alchm/baselines/crucible-baseline.json is machine-owned truth (seal ${escapeXml(baseline.sealSha256.slice(0, 16))}...). Never hand-edit it; lock improvements exclusively via alchm crucible ratchet.`,
    `      Live baseline snapshot: health=${baseline.health.overall}/100, tscErrors=${m.tscErrors}, eslintErrors=${m.eslintErrors}, eslintWarnings=${m.eslintWarnings}, asAnyProd=${m.asAnyProduction}, asUnknownAsProd=${m.asUnknownAsProduction}, singleAsProd=${m.singleAsProduction}, nonNullBangProd=${m.nonNullBangProduction}, wireJsonProd=${m.wireJsonCastsProduction}, jsonParseProd=${m.jsonParseCastsProduction}, unvalidatedReqBodies=${m.unvalidatedRequestBodies}, deadModules=${m.deadModules}, untrackedSource=${m.untrackedSourceFiles}.`,
    `    </invariant>${preservedInvariantsXml}`,
    `  </hard_invariants>`,
    ``,
    `  <completed_state do_not_reaudit="true">`,
    `${coldArchiveTag}${tracksXml}`,
    `  </completed_state>`,
    ``,
    `  <next_horizon_backlog priority_ordered="true">`,
    normalizedObjectivesBlock,
    `  </next_horizon_backlog>`,
    ``,
    gatesBlockXml,
    ``,
    `</session_handoff>`,
    ``,
  ].join('\n');

  return xml;
}

export async function previewColdArchive(
  rawRepoPath: string,
  options: {
    intake: CompileHandoffOptions['intake'];
    baseline: CrucibleBaselineArtifact;
    existingHandoffPath?: string;
  },
): Promise<ColdArchivePreview> {
  const repoPath = path.resolve(rawRepoPath);
  const handoffPath = options.existingHandoffPath ?? path.join(repoPath, DEFAULT_HANDOFF_FILENAME);
  const archivePath = path.join(repoPath, COMPLETED_ARCHIVE_REL_PATH);

  const beforeRaw = (await pathExists(handoffPath)) ? await fs.readFile(handoffPath, 'utf8') : '';
  const beforeBytes = Buffer.byteLength(beforeRaw, 'utf8');

  const archivedEntries = (await pathExists(archivePath))
    ? extractRawTrackEntries(await fs.readFile(archivePath, 'utf8').catch(() => ''))
    : [];
  const isExistingXml = beforeRaw.trim().startsWith('<session_handoff');
  const existingEntries = isExistingXml
    ? extractRawTrackEntries(extractXmlTagBlock(beforeRaw, 'completed_state') ?? '')
    : parseLegacyMarkdownTracks(beforeRaw).map((t) => ({ id: t.id, raw: renderTrackXml(t) }));
  const allEntries = mergeRawTrackEntries(archivedEntries, existingEntries);
  const olderEntries =
    allEntries.length > INLINE_TRACK_LIMIT
      ? allEntries.slice(0, allEntries.length - INLINE_TRACK_LIMIT)
      : [];
  const inlineTrackCount = allEntries.length - olderEntries.length;
  const archiveXml = olderEntries.length > 0 ? buildArchiveXml(options.intake.repoName, olderEntries) : '';
  const archiveBytes = Buffer.byteLength(archiveXml, 'utf8');

  const previewXml = await compileNextSessionPrompt({
    repoPath,
    intake: options.intake,
    baseline: options.baseline,
    existingHandoffPath: handoffPath,
    dryRun: true,
  });
  const afterBytes = Buffer.byteLength(previewXml, 'utf8');
  const savedBytes = Math.max(0, beforeBytes - afterBytes);
  const savedPercent = beforeBytes > 0 ? Number(((savedBytes / beforeBytes) * 100).toFixed(1)) : 0;
  const beforeTokensApprox = Math.ceil(beforeBytes / 4);
  const afterTokensApprox = Math.ceil(afterBytes / 4);

  const baseBranchMatch = /<base_branch\b[^>]*>([\s\S]*?)<\/base_branch>/i.exec(previewXml);
  const baseBranch = baseBranchMatch
    ? unescapeXml(baseBranchMatch[1].trim())
    : (options.intake.canonicalBaseBranch ?? options.intake.branch);

  return {
    dryRun: true,
    repoName: options.intake.repoName,
    baseBranch,
    handoffPath,
    archivePath,
    beforeBytes,
    afterBytes,
    archiveBytes,
    savedBytes,
    savedPercent,
    beforeTokensApprox,
    afterTokensApprox,
    savedTokensApprox: Math.max(0, beforeTokensApprox - afterTokensApprox),
    totalTracks: allEntries.length,
    archivedTrackCount: olderEntries.length,
    inlineTrackCount,
    previewXml,
  };
}

// ---- Stack-based XML balance checker & drift verifier ----

function checkXmlBalance(xml: string): string | null {
  const tagRe = /<!--[\s\S]*?-->|<\/?([a-zA-Z_][a-zA-Z0-9_:-]*)(?:\s[^>]*)?\/?>/g;
  const stack: string[] = [];
  let match: RegExpExecArray | null = tagRe.exec(xml);
  while (match) {
    const token = match[0];
    if (token.startsWith('<!--')) {
      match = tagRe.exec(xml);
      continue;
    }
    const tagName = match[1];
    if (token.endsWith('/>')) {
      match = tagRe.exec(xml);
      continue;
    }
    if (token.startsWith('</')) {
      const top = stack.pop();
      if (top !== tagName) {
        return `Mismatched closing tag </${tagName}> (expected </${top ?? 'EOF'}>).`;
      }
    } else {
      stack.push(tagName);
    }
    match = tagRe.exec(xml);
  }
  if (stack.length > 0) {
    return `Unclosed XML tag(s): ${stack.join(', ')}.`;
  }
  return null;
}

function readBaselineJsonSyncShape(parsed: unknown): {
  sealSha256: string | null;
  headSha: string | null;
  metrics: Record<string, number>;
} | null {
  if (!isRecord(parsed)) return null;
  const sealSha256 = getString(parsed, 'sealSha256');
  const headSha = getString(parsed, 'headSha');
  const rawMetrics = parsed['metrics'];
  if (!isRecord(rawMetrics)) return null;

  const metrics: Record<string, number> = {};
  for (const key of [
    'tscErrors',
    'eslintErrors',
    'eslintWarnings',
    'asAnyProduction',
    'asUnknownAsProduction',
    'singleAsProduction',
    'nonNullBangProduction',
    'wireJsonCastsProduction',
    'jsonParseCastsProduction',
    'unvalidatedRequestBodies',
    'deadModules',
    'untrackedSourceFiles',
  ]) {
    const val = getNumber(rawMetrics, key);
    if (val !== null) metrics[key] = val;
  }

  return { sealSha256, headSha, metrics };
}

export async function verifyNextSessionPrompt(
  rawRepoPath: string,
  explicitHandoffPath?: string,
  baselineOverride?: CrucibleBaselineArtifact | null,
): Promise<HandoffVerifyResult> {
  const repoPath = path.resolve(rawRepoPath);
  const handoffPath = explicitHandoffPath
    ? path.resolve(explicitHandoffPath)
    : path.join(repoPath, DEFAULT_HANDOFF_FILENAME);
  const issues: HandoffVerifyIssue[] = [];

  if (!(await pathExists(handoffPath))) {
    return {
      passed: false,
      path: handoffPath,
      version: null,
      date: null,
      embeddedSeal: null,
      embeddedHead: null,
      issues: [
        {
          kind: 'MISSING_FILE',
          severity: 'error',
          message: `Handoff file not found at ${handoffPath}.`,
        },
      ],
    };
  }

  const content = await fs.readFile(handoffPath, 'utf8');
  const balanceError = checkXmlBalance(content);
  if (balanceError) {
    issues.push({ kind: 'MALFORMED_XML', severity: 'error', message: balanceError });
  }

  const rootAttrs = extractTagAttributes(content, 'session_handoff');
  if (!rootAttrs) {
    issues.push({
      kind: 'MISSING_SECTION',
      severity: 'error',
      message: 'Missing required <session_handoff> XML root element.',
    });
  }

  const requiredSections: Array<{ tag: string; attr?: string; expected?: string }> = [
    { tag: 'metadata' },
    { tag: 'boot_sequence', attr: 'mandatory', expected: 'true' },
    { tag: 'hard_invariants' },
    { tag: 'completed_state', attr: 'do_not_reaudit', expected: 'true' },
    { tag: 'next_horizon_backlog', attr: 'priority_ordered', expected: 'true' },
    { tag: 'verification_gates', attr: 'mandatory_before_commit', expected: 'true' },
  ];

  for (const req of requiredSections) {
    const attrs = extractTagAttributes(content, req.tag);
    if (!attrs) {
      issues.push({
        kind: 'MISSING_SECTION',
        severity: 'error',
        message: `Missing required <${req.tag}> section.`,
      });
      continue;
    }
    if (req.attr && attrs[req.attr] !== req.expected) {
      issues.push({
        kind: 'MISSING_ATTRIBUTE',
        severity: 'error',
        message: `<${req.tag}> must set ${req.attr}="${req.expected}".`,
      });
    }
  }

  // Resolve active repository top-level for portable repo-relative STALE_PATH validation
  const topRes = await runSubprocess('git', ['rev-parse', '--show-toplevel'], {
    cwd: repoPath,
    timeoutMs: 3000,
  });
  const topLevel = topRes.exitCode === 0 && topRes.stdout.trim()
    ? path.resolve(topRes.stdout.trim())
    : repoPath;

  // Check A: forbid machine-local absolute paths (/Users/... or /home/...) & absolute <repository>
  const repoTagMatch = /<repository>([\s\S]*?)<\/repository>/i.exec(content);
  const seenPaths = new Set<string>();
  if (repoTagMatch) {
    const repoTagVal = unescapeXml(repoTagMatch[1].trim());
    if (
      repoTagVal.startsWith('/') ||
      repoTagVal.startsWith('~') ||
      repoTagVal.includes('\\')
    ) {
      issues.push({
        kind: 'STALE_PATH',
        severity: 'error',
        message: `<repository> must be a portable repo slug, not a machine-local path: ${repoTagVal}`,
        ref: repoTagVal,
      });
    }
  }

  const contentWithoutCompleted = content.replace(
    /<completed_state\b[^>]*>[\s\S]*?<\/completed_state>/gi,
    '',
  );

  // Always flag stale /Users/GregCastro paths anywhere in the document
  if (/(?<![A-Za-z0-9_./:-])(?:file:\/\/)?\/Users\/GregCastro/.test(content)) {
    const gregMatch = /(?<![A-Za-z0-9_./:-])(?:file:\/\/)?\/Users\/GregCastro(?:\/[A-Za-z0-9._-]+)*/.exec(content);
    const gregRef = gregMatch ? gregMatch[0] : '/Users/GregCastro';
    if (!seenPaths.has(gregRef)) {
      seenPaths.add(gregRef);
      issues.push({
        kind: 'STALE_PATH',
        severity: 'error',
        message: `Stale /Users/GregCastro path found in handoff: ${gregRef}`,
        ref: gregRef,
      });
    }
  }

  // Flag raw machine-local /Users/ or /home/ paths in newly compiled non-historical inline sections
  const localAbsPathRe = /(?<![A-Za-z0-9_./:-])(?:file:\/\/)?\/(?:Users|home)\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*/g;
  let pm: RegExpExecArray | null = localAbsPathRe.exec(contentWithoutCompleted);
  while (pm) {
    const candidate = pm[0];
    if (!seenPaths.has(candidate)) {
      seenPaths.add(candidate);
      issues.push({
        kind: 'STALE_PATH',
        severity: 'error',
        message: `Machine-local path leaked into portable handoff: ${candidate}`,
        ref: candidate,
      });
    }
    pm = localAbsPathRe.exec(contentWithoutCompleted);
  }

  // Check B: validate repo-relative <target_files> inside <next_horizon_backlog>
  const backlogBlock = extractXmlTagBlock(content, 'next_horizon_backlog') ?? '';
  const targetFilesRe = /<target_files>([\s\S]*?)<\/target_files>/gi;
  let tfMatch: RegExpExecArray | null = targetFilesRe.exec(backlogBlock);
  while (tfMatch) {
    for (const rawLine of tfMatch[1].split('\n')) {
      const rel = unescapeXml(rawLine.trim());
      if (!rel || /[*?<>{}]/.test(rel) || seenPaths.has(`rel:${rel}`)) continue;
      seenPaths.add(`rel:${rel}`);
      const resolved = path.resolve(topLevel, rel);
      const inRepo = resolved === topLevel || resolved.startsWith(topLevel + path.sep);
      if (!inRepo || !(await pathExists(resolved))) {
        issues.push({
          kind: 'STALE_PATH',
          severity: 'error',
          message: `Referenced repo-relative target path does not exist: ${rel}`,
          ref: rel,
        });
      }
    }
    tfMatch = targetFilesRe.exec(backlogBlock);
  }

  // Also check inline markdown links outside <completed_state>
  const mdLinkRe = /\[[^\]]+\]\(([^)]+)\)/g;
  let lm: RegExpExecArray | null = mdLinkRe.exec(contentWithoutCompleted);
  while (lm) {
    const rawTarget = lm[1].trim();
    const isExternal =
      rawTarget.startsWith('http://') ||
      rawTarget.startsWith('https://') ||
      rawTarget.startsWith('mailto:') ||
      rawTarget.startsWith('#') ||
      rawTarget.startsWith('~') ||
      rawTarget.startsWith('conversation://') ||
      rawTarget.startsWith('sidecar://') ||
      rawTarget.startsWith('file://');
    if (!isExternal && !rawTarget.startsWith('/')) {
      const cleanTarget = rawTarget.split('#')[0];
      if (cleanTarget && !/[*?<>{}]/.test(cleanTarget) && !seenPaths.has(`md:${cleanTarget}`)) {
        seenPaths.add(`md:${cleanTarget}`);
        const resolved = path.resolve(topLevel, cleanTarget);
        const inRepo = resolved === topLevel || resolved.startsWith(topLevel + path.sep);
        if (!inRepo || !(await pathExists(resolved))) {
          issues.push({
            kind: 'STALE_PATH',
            severity: 'error',
            message: `Referenced repo-relative markdown link does not exist: ${cleanTarget}`,
            ref: cleanTarget,
          });
        }
      }
    }
    lm = mdLinkRe.exec(contentWithoutCompleted);
  }

  // Check baseline seal & live metric parity
  const sealAttrs = extractTagAttributes(content, 'baseline_seal');
  const embeddedSeal = sealAttrs?.['sha256'] ?? null;
  const branchAttrs = extractTagAttributes(content, 'base_branch');
  const embeddedHead = branchAttrs?.['commit'] ?? null;

  let baselineInfo: ReturnType<typeof readBaselineJsonSyncShape> = null;
  if (baselineOverride) {
    baselineInfo = readBaselineJsonSyncShape(baselineOverride);
  } else {
    const baselinePath = path.join(repoPath, DEFAULT_BASELINE_REL_PATH);
    if (await pathExists(baselinePath)) {
      try {
        baselineInfo = readBaselineJsonSyncShape(
          parseJsonUnknown(await fs.readFile(baselinePath, 'utf8')),
        );
      } catch {
        baselineInfo = null;
      }
    }
  }

  if (baselineInfo) {
    if (baselineInfo.sealSha256 && embeddedSeal !== baselineInfo.sealSha256) {
      issues.push({
        kind: 'SEAL_DRIFT',
        severity: 'error',
        message: `Embedded baseline_seal (${embeddedSeal ?? 'missing'}) does not match baseline (${baselineInfo.sealSha256}).`,
      });
    }

    const staticInvRe = /<invariant\b([^>]*\bid="static_ratchets"[^>]*)>/i;
    const invMatch = staticInvRe.exec(content);
    if (invMatch) {
      const attrMap: Record<string, string> = {};
      const aRe = /([a-zA-Z0-9_:-]+)\s*=\s*"([^"]*)"/g;
      let am: RegExpExecArray | null = aRe.exec(invMatch[1]);
      while (am) {
        attrMap[am[1]] = am[2];
        am = aRe.exec(invMatch[1]);
      }
      for (const [metric, expectedVal] of Object.entries(baselineInfo.metrics)) {
        if (metric in attrMap) {
          const embeddedNum = Number.parseInt(attrMap[metric], 10);
          if (embeddedNum !== expectedVal) {
            issues.push({
              kind: 'METRIC_DRIFT',
              severity: 'error',
              message: `static_ratchets ${metric}=${embeddedNum} drifts from baseline ${expectedVal}.`,
              ref: metric,
            });
          }
        }
      }
    }
  }

  // Cryptographically verify cold-archived completed tracks against inline SHA-256 digest
  const coldArchiveAttrs = extractTagAttributes(content, 'cold_archive');
  const defaultArchiveAbs = path.join(repoPath, COMPLETED_ARCHIVE_REL_PATH);
  if (!coldArchiveAttrs && (await pathExists(defaultArchiveAbs))) {
    issues.push({
      kind: 'ARCHIVE_TAMPERED',
      severity: 'error',
      message: `${COMPLETED_ARCHIVE_REL_PATH} exists on disk but <cold_archive> reference tag is missing from ${DEFAULT_HANDOFF_FILENAME}.`,
      ref: COMPLETED_ARCHIVE_REL_PATH,
    });
  } else if (coldArchiveAttrs) {
    const relArchive = coldArchiveAttrs['path'] ?? COMPLETED_ARCHIVE_REL_PATH;
    const expectedSha = coldArchiveAttrs['sha256'] ?? '';
    const expectedCount = Number.parseInt(coldArchiveAttrs['track_count'] ?? '-1', 10);
    const resolvedArchive = path.resolve(repoPath, relArchive);

    if (
      !resolvedArchive.startsWith(repoPath + path.sep) ||
      !(await pathExists(resolvedArchive))
    ) {
      issues.push({
        kind: 'ARCHIVE_TAMPERED',
        severity: 'error',
        message: `Cold archive missing or outside repo root: ${relArchive}`,
        ref: relArchive,
      });
    } else {
      const archiveContent = await fs.readFile(resolvedArchive, 'utf8');
      const actualSha = computeSha256Hex(archiveContent);
      const archiveBalanceErr = checkXmlBalance(archiveContent);
      const actualTrackCount = (archiveContent.match(/<track\s+/g) ?? []).length;

      if (archiveBalanceErr) {
        issues.push({
          kind: 'ARCHIVE_TAMPERED',
          severity: 'error',
          message: `Cold archive XML malformed: ${archiveBalanceErr}`,
          ref: relArchive,
        });
      }
      if (!expectedSha || actualSha !== expectedSha) {
        issues.push({
          kind: 'ARCHIVE_TAMPERED',
          severity: 'error',
          message: `Cold archive SHA-256 mismatch: expected ${expectedSha.slice(0, 12) || 'missing'}, got ${actualSha.slice(0, 12)}.`,
          ref: relArchive,
        });
      }
      if (expectedCount >= 0 && actualTrackCount !== expectedCount) {
        issues.push({
          kind: 'ARCHIVE_TAMPERED',
          severity: 'error',
          message: `Cold archive track_count mismatch: expected ${expectedCount}, found ${actualTrackCount}.`,
          ref: relArchive,
        });
      }
    }
  }

  // HEAD check (warning only if repo moved ahead cleanly)
  if (embeddedHead) {
    const headRes = await runSubprocess('git', ['rev-parse', 'HEAD'], {
      cwd: repoPath,
      timeoutMs: 3000,
    });
    if (headRes.exitCode === 0) {
      const liveHead = headRes.stdout.trim();
      if (liveHead && embeddedHead !== liveHead && !liveHead.startsWith(embeddedHead)) {
        issues.push({
          kind: 'HEAD_DRIFT',
          severity: 'warning',
          message: `Embedded base_branch commit ${embeddedHead.slice(0, 8)} differs from current HEAD ${liveHead.slice(0, 8)}.`,
        });
      }
    }
  }

  const hasError = issues.some((i) => i.severity === 'error');
  return {
    passed: !hasError,
    path: handoffPath,
    version: rootAttrs?.['version'] ?? null,
    date: rootAttrs?.['date'] ?? null,
    embeddedSeal,
    embeddedHead,
    issues,
  };
}

export function hashHandoffContent(xml: string): string {
  return computeSha256Hex(xml);
}

// ---- Direction 3: Semantic Handoff Verification (`alchm handoff verify --semantic`) ----

export interface VerifySemanticHandoffOptions {
  repoPath: string;
  explicitHandoffPath?: string;
  baselineOverride?: CrucibleBaselineArtifact | null;
  baseRef?: string;
  model?: string;
  timeoutMs?: number;
}

function stripXmlForClaim(raw: string): string {
  return unescapeXml(raw.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
}

function parseAttrMap(attrText: string): Record<string, string> {
  const map: Record<string, string> = {};
  const re = /([a-zA-Z0-9_:-]+)\s*=\s*"([^"]*)"/g;
  let m: RegExpExecArray | null = re.exec(attrText);
  while (m) {
    map[m[1]] = unescapeXml(m[2]);
    m = re.exec(attrText);
  }
  return map;
}

function extractSemanticClaims(
  xml: string,
  version: string | null,
  date: string | null,
  sessionHandoffDelta: string,
): JevHandoffClaimsSummary {
  const completedBlock = extractXmlTagBlock(xml, 'completed_state') ?? '';
  const parsedTracks: Array<{ id: string; name: string; items: string[] }> = [];
  const trackRe = /<track\b([^>]*)>([\s\S]*?)<\/track>/gi;
  let tm: RegExpExecArray | null = trackRe.exec(completedBlock);
  while (tm) {
    const attrs = parseAttrMap(tm[1]);
    const items: string[] = [];
    const itemRe = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
    let im: RegExpExecArray | null = itemRe.exec(tm[2]);
    while (im) {
      const text = stripXmlForClaim(im[1]);
      if (text) items.push(text.slice(0, 400));
      im = itemRe.exec(tm[2]);
    }
    parsedTracks.push({
      id: attrs['id'] ?? String(parsedTracks.length + 1),
      name: attrs['name'] ?? 'Completed track',
      items,
    });
    tm = trackRe.exec(completedBlock);
  }

  const latestTrack = parsedTracks.length > 0 ? parsedTracks[parsedTracks.length - 1] : null;
  const priorInlineTracks = parsedTracks
    .slice(Math.max(0, parsedTracks.length - 3), Math.max(0, parsedTracks.length - 1))
    .map((t) => ({
      id: t.id,
      name: t.name,
      item_count: t.items.length,
    }));

  const invBlock = extractXmlTagBlock(xml, 'hard_invariants') ?? '';
  const hardInvariants: string[] = [];
  const invRe = /<invariant\b([^>]*)>([\s\S]*?)<\/invariant>/gi;
  let invm: RegExpExecArray | null = invRe.exec(invBlock);
  while (invm && hardInvariants.length < 10) {
    const attrs = parseAttrMap(invm[1]);
    const id = attrs['id'] ?? 'invariant';
    const body = stripXmlForClaim(invm[2]);
    if (body) {
      hardInvariants.push(`${id}: ${body.slice(0, 220)}`);
    } else if (attrs['metrics']) {
      hardInvariants.push(`${id}: ${attrs['metrics'].slice(0, 220)}`);
    }
    invm = invRe.exec(invBlock);
  }

  const backlogBlock = extractXmlTagBlock(xml, 'next_horizon_backlog') ?? '';
  const openBacklogObjectives: string[] = [];
  const objRe = /<objective\b([^>]*)>([\s\S]*?)<\/objective>/gi;
  let om: RegExpExecArray | null = objRe.exec(backlogBlock);
  while (om && openBacklogObjectives.length < 12) {
    const attrs = parseAttrMap(om[1]);
    const id = attrs['id'] ?? 'OBJ';
    const priority = attrs['priority'] ? ` [${attrs['priority']}]` : '';
    const name = attrs['name'] ?? stripXmlForClaim(om[2]).slice(0, 120);
    openBacklogObjectives.push(`${id}${priority}: ${name}`);
    om = objRe.exec(backlogBlock);
  }

  const gatesBlock = extractXmlTagBlock(xml, 'verification_gates') ?? '';
  const verificationGates: string[] = [];
  const gateRe = /<(?:gate|step|command)\b([^>]*)>([\s\S]*?)<\/(?:gate|step|command)>/gi;
  let gm: RegExpExecArray | null = gateRe.exec(gatesBlock);
  while (gm && verificationGates.length < 8) {
    const attrs = parseAttrMap(gm[1]);
    const text = stripXmlForClaim(gm[2]);
    const label = attrs['id'] ?? attrs['name'] ?? '';
    if (text) {
      verificationGates.push(label ? `${label}: ${text.slice(0, 180)}` : text.slice(0, 180));
    }
    gm = gateRe.exec(gatesBlock);
  }

  return {
    handoff_version: version ?? 'unknown',
    handoff_date: date ?? 'unknown',
    latest_completed_track: latestTrack
      ? {
          id: latestTrack.id,
          name: latestTrack.name,
          items: latestTrack.items.slice(0, 12),
        }
      : null,
    prior_inline_tracks: priorInlineTracks,
    hard_invariants: hardInvariants,
    open_backlog_objectives: openBacklogObjectives,
    verification_gates: verificationGates,
    session_handoff_delta: sessionHandoffDelta.slice(0, 3_500),
  };
}

function extractAddedLinesFromDiffBlock(block: string): string {
  const added: string[] = [];
  for (const line of block.split('\n')) {
    if (line.startsWith('+++ ')) continue;
    if (line.startsWith('+')) {
      added.push(line.slice(1));
    }
  }
  return added.join('\n').trim();
}

function extractFileFromDiffBlock(block: string): string {
  const plusMatch = /^\+\+\+\s+b\/(.+)$/m.exec(block);
  if (plusMatch && plusMatch[1].trim() !== '/dev/null') return plusMatch[1].trim();
  const minusMatch = /^---\s+a\/(.+)$/m.exec(block);
  if (minusMatch && minusMatch[1].trim() !== '/dev/null') return minusMatch[1].trim();
  const headerMatch = /^diff --git a\/(.+?) b\/(.+)$/m.exec(block);
  if (headerMatch) return headerMatch[2].trim();
  return '';
}

function normalizeRelPath(relPath: string): string {
  return relPath.replace(/\\/g, '/').replace(/^\.\//, '');
}

function isCrucibleEphemeralOrRunPath(relPath: string): boolean {
  const norm = normalizeRelPath(relPath);
  return (
    isEphemeralCrucibleCachePath(norm) ||
    norm.startsWith('.alchm/runs/') ||
    norm.startsWith('.alchm/cache/')
  );
}

function isCrucibleNonCodeArtifactPath(relPath: string): boolean {
  const norm = normalizeRelPath(relPath);
  return (
    isCrucibleEphemeralOrRunPath(norm) ||
    norm.startsWith('.alchm/history/') ||
    norm.startsWith('.alchm/baselines/')
  );
}

function splitHandoffDiffBlocks(
  rawDiff: string,
  handoffBaseName: string,
): {
  changedFiles: string[];
  nonHandoffBlocks: string[];
  deltaParts: string[];
} {
  const changedFilesSet = new Set<string>();
  const nonHandoffBlocks: string[] = [];
  const deltaParts: string[] = [];

  if (rawDiff.trim().length > 0) {
    const blocks = rawDiff.includes('diff --git ')
      ? rawDiff.split(/(?=^diff --git )/m).filter((b) => b.length > 0)
      : [rawDiff];

    for (const block of blocks) {
      const file = extractFileFromDiffBlock(block);
      if (file && isCrucibleEphemeralOrRunPath(file)) {
        continue;
      }
      if (file) changedFilesSet.add(file);
      const isHandoffFile =
        file === DEFAULT_HANDOFF_FILENAME ||
        file === handoffBaseName ||
        file.endsWith(`/${handoffBaseName}`);

      if (isHandoffFile) {
        const added = extractAddedLinesFromDiffBlock(block);
        if (added) deltaParts.push(added);
      } else if (!isCrucibleNonCodeArtifactPath(file)) {
        nonHandoffBlocks.push(block);
      }
    }
  }

  return {
    changedFiles: [...changedFilesSet],
    nonHandoffBlocks,
    deltaParts,
  };
}

async function collectHandoffDiffEvidence(opts: {
  repoPath: string;
  handoffBaseName: string;
  baseRef?: string;
  dirtyTrackedFiles: readonly string[];
  untrackedSourceFiles: readonly string[];
}): Promise<{
  diffScope: string;
  diffStat: string;
  orderedDiff: string;
  sessionHandoffDelta: string;
  changedFiles: string[];
  untrackedPreviews: string;
  untrackedTruncated: boolean;
}> {
  const { repoPath, handoffBaseName, baseRef, dirtyTrackedFiles, untrackedSourceFiles } = opts;
  const cleanDirty = dirtyTrackedFiles.filter((f) => !isCrucibleEphemeralOrRunPath(f));
  const cleanUntracked = untrackedSourceFiles.filter(
    (f) => !isCrucibleEphemeralOrRunPath(f) && !normalizeRelPath(f).startsWith('.alchm/'),
  );
  let diffScope: string;
  let rawDiff: string;
  let diffStat: string;

  if (baseRef) {
    diffScope = `diff_vs_${baseRef}`;
    const [dRes, sRes] = await Promise.all([
      runSubprocess('git', ['--no-optional-locks', 'diff', '--unified=3', baseRef], {
        cwd: repoPath,
        timeoutMs: 10_000,
      }),
      runSubprocess('git', ['--no-optional-locks', 'diff', '--stat', baseRef], {
        cwd: repoPath,
        timeoutMs: 5_000,
      }),
    ]);
    rawDiff = dRes.exitCode === 0 ? dRes.stdout : '';
    diffStat = sRes.exitCode === 0 ? sRes.stdout.trim() : '';
  } else if (cleanDirty.length > 0 || cleanUntracked.length > 0) {
    diffScope = 'working_tree_vs_HEAD';
    const [dRes, sRes] = await Promise.all([
      runSubprocess('git', ['--no-optional-locks', 'diff', '--unified=3', 'HEAD'], {
        cwd: repoPath,
        timeoutMs: 10_000,
      }),
      runSubprocess('git', ['--no-optional-locks', 'diff', '--stat', 'HEAD'], {
        cwd: repoPath,
        timeoutMs: 5_000,
      }),
    ]);
    rawDiff = dRes.exitCode === 0 ? dRes.stdout : '';
    diffStat = sRes.exitCode === 0 ? sRes.stdout.trim() : '';
  } else {
    const prevRes = await runSubprocess(
      'git',
      ['--no-optional-locks', 'rev-parse', '--verify', '--quiet', 'HEAD~1'],
      { cwd: repoPath, timeoutMs: 3_000 },
    );
    if (prevRes.exitCode === 0 && prevRes.stdout.trim()) {
      diffScope = 'HEAD~1..HEAD';
      const [dRes, sRes] = await Promise.all([
        runSubprocess('git', ['--no-optional-locks', 'diff', '--unified=3', 'HEAD~1..HEAD'], {
          cwd: repoPath,
          timeoutMs: 10_000,
        }),
        runSubprocess('git', ['--no-optional-locks', 'diff', '--stat', 'HEAD~1..HEAD'], {
          cwd: repoPath,
          timeoutMs: 5_000,
        }),
      ]);
      rawDiff = dRes.exitCode === 0 ? dRes.stdout : '';
      diffStat = sRes.exitCode === 0 ? sRes.stdout.trim() : '';
    } else {
      diffScope = 'HEAD';
      const [dRes, sRes] = await Promise.all([
        runSubprocess(
          'git',
          ['--no-optional-locks', 'show', '--format=', '--patch', '--unified=3', 'HEAD'],
          { cwd: repoPath, timeoutMs: 10_000 },
        ),
        runSubprocess(
          'git',
          ['--no-optional-locks', 'show', '--format=', '--stat', 'HEAD'],
          { cwd: repoPath, timeoutMs: 5_000 },
        ),
      ]);
      rawDiff = dRes.exitCode === 0 ? dRes.stdout : '';
      diffStat = sRes.exitCode === 0 ? sRes.stdout.trim() : '';
    }
  }

  let split = splitHandoffDiffBlocks(rawDiff, handoffBaseName);

  // Fallback A: handoff-only dirty tree on top of committed code -> widen to working_tree_vs_HEAD~1
  if (
    !baseRef &&
    diffScope === 'working_tree_vs_HEAD' &&
    split.nonHandoffBlocks.length === 0 &&
    cleanUntracked.length === 0
  ) {
    const prevRes = await runSubprocess(
      'git',
      ['--no-optional-locks', 'rev-parse', '--verify', '--quiet', 'HEAD~1'],
      { cwd: repoPath, timeoutMs: 3_000 },
    );
    if (prevRes.exitCode === 0 && prevRes.stdout.trim()) {
      const [dRes, sRes] = await Promise.all([
        runSubprocess('git', ['--no-optional-locks', 'diff', '--unified=3', 'HEAD~1'], {
          cwd: repoPath,
          timeoutMs: 10_000,
        }),
        runSubprocess('git', ['--no-optional-locks', 'diff', '--stat', 'HEAD~1'], {
          cwd: repoPath,
          timeoutMs: 5_000,
        }),
      ]);
      if (dRes.exitCode === 0) {
        diffScope = 'working_tree_vs_HEAD~1';
        rawDiff = dRes.stdout;
        diffStat = sRes.exitCode === 0 ? sRes.stdout.trim() : diffStat;
        split = splitHandoffDiffBlocks(rawDiff, handoffBaseName);
      }
    }
  }

  // Fallback B: 2-commit code-then-seal clean tree -> widen to HEAD~2..HEAD
  if (!baseRef && diffScope === 'HEAD~1..HEAD' && split.nonHandoffBlocks.length === 0) {
    const prev2Res = await runSubprocess(
      'git',
      ['--no-optional-locks', 'rev-parse', '--verify', '--quiet', 'HEAD~2'],
      { cwd: repoPath, timeoutMs: 3_000 },
    );
    if (prev2Res.exitCode === 0 && prev2Res.stdout.trim()) {
      const [dRes, sRes] = await Promise.all([
        runSubprocess('git', ['--no-optional-locks', 'diff', '--unified=3', 'HEAD~2..HEAD'], {
          cwd: repoPath,
          timeoutMs: 10_000,
        }),
        runSubprocess('git', ['--no-optional-locks', 'diff', '--stat', 'HEAD~2..HEAD'], {
          cwd: repoPath,
          timeoutMs: 5_000,
        }),
      ]);
      if (dRes.exitCode === 0) {
        diffScope = 'HEAD~2..HEAD';
        rawDiff = dRes.stdout;
        diffStat = sRes.exitCode === 0 ? sRes.stdout.trim() : diffStat;
        split = splitHandoffDiffBlocks(rawDiff, handoffBaseName);
      }
    }
  }

  const changedFilesSet = new Set<string>(split.changedFiles);
  const orderedDiff = prioritizeProductionDiffBlocks(split.nonHandoffBlocks.join(''));
  const sessionHandoffDelta = split.deltaParts.join('\n').slice(0, 3_500);

  const previewParts: string[] = [];
  let untrackedTruncated = cleanUntracked.length > 3;
  for (const rel of cleanUntracked.slice(0, 3)) {
    changedFilesSet.add(rel);
    try {
      const fullPath = path.resolve(repoPath, rel);
      if (fullPath.startsWith(repoPath + path.sep)) {
        const raw = await fs.readFile(fullPath, 'utf8');
        if (raw.length > 800) {
          untrackedTruncated = true;
        }
        previewParts.push(`### ${rel}\n${raw.slice(0, 800)}`);
      }
    } catch {
      // Ignore unreadable untracked file during preview collection
    }
  }

  return {
    diffScope,
    diffStat,
    orderedDiff,
    sessionHandoffDelta,
    changedFiles: [...changedFilesSet],
    untrackedPreviews: previewParts.join('\n\n'),
    untrackedTruncated,
  };
}

async function resolveSemanticRunDir(repoPath: string): Promise<string> {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const baselineExists = await pathExists(path.join(repoPath, DEFAULT_BASELINE_REL_PATH));
  const root = baselineExists
    ? path.join(repoPath, '.alchm', 'runs')
    : path.join(await resolveRepoCacheDir(repoPath), 'runs');
  const runDir = path.join(root, `${stamp}-handoff`);
  await fs.mkdir(runDir, { recursive: true });
  return runDir;
}

async function writeSanitizedJsonFile(filePath: string, payload: unknown): Promise<void> {
  const serialized = JSON.stringify(payload, null, 2);
  const scrubbed = sanitizeSecrets(serialized, serialized.length + 128);
  await fs.writeFile(filePath, scrubbed, 'utf8');
}

export async function verifySemanticHandoff(
  opts: VerifySemanticHandoffOptions,
): Promise<HandoffVerifyResult> {
  const repoPath = path.resolve(opts.repoPath);
  const handoffPath = opts.explicitHandoffPath
    ? path.resolve(opts.explicitHandoffPath)
    : path.join(repoPath, DEFAULT_HANDOFF_FILENAME);
  const model = opts.model ?? JEV_DEFAULT_MODEL;
  const timeoutMs = opts.timeoutMs ?? 15_000;

  // Deterministic checks always gate semantic verification (0 HTTP calls on failure).
  const deterministic = await verifyNextSessionPrompt(
    repoPath,
    handoffPath,
    opts.baselineOverride,
  );
  if (!deterministic.passed) {
    const semantic: SemanticHandoffAuditArtifact = {
      verdict: 'SKIPPED_DETERMINISTIC_FAIL',
      model,
      executionStatus: 'skipped',
      durationMs: 0,
      diffScope: 'skipped',
      diffTruncated: false,
      stateChars: 0,
      blockerTags: [],
      uncertainTags: [],
      defects: null,
      handoffFidelity: null,
      handoffFidelityProbabilities: null,
      safeForBlindPickup: null,
      summary: 'Skipped semantic Jev check because deterministic handoff verification failed.',
      runDir: null,
    };
    return { ...deterministic, semantic };
  }

  const apiKey = process.env['TYPESAFE_API_KEY'];
  if (!hasPlausibleApiKey(apiKey) || !apiKey) {
    const semantic: SemanticHandoffAuditArtifact = {
      verdict: 'FAIL_CLOSED',
      model,
      executionStatus: 'no-credentials',
      durationMs: 0,
      diffScope: 'none',
      diffTruncated: false,
      stateChars: 0,
      blockerTags: [],
      uncertainTags: [],
      defects: null,
      handoffFidelity: null,
      handoffFidelityProbabilities: null,
      safeForBlindPickup: null,
      summary: 'TYPESAFE_API_KEY missing or invalid; semantic handoff check failed closed.',
      runDir: null,
      error: 'TYPESAFE_API_KEY not set',
    };
    return {
      ...deterministic,
      passed: false,
      issues: [
        ...deterministic.issues,
        {
          kind: 'SEMANTIC_UNAVAILABLE',
          severity: 'error',
          message: semantic.summary,
        },
      ],
      semantic,
    };
  }

  const xmlContent = await fs.readFile(handoffPath, 'utf8');
  const [intake, logRes] = await Promise.all([
    inspectCodebase(repoPath),
    runSubprocess('git', ['--no-optional-locks', 'log', '-n', '4', '--oneline'], {
      cwd: repoPath,
      timeoutMs: 4_000,
    }),
  ]);

  let baselineInfo: ReturnType<typeof readBaselineJsonSyncShape> = null;
  if (opts.baselineOverride) {
    baselineInfo = readBaselineJsonSyncShape(opts.baselineOverride);
  } else {
    const baselinePath = path.join(repoPath, DEFAULT_BASELINE_REL_PATH);
    if (await pathExists(baselinePath)) {
      try {
        baselineInfo = readBaselineJsonSyncShape(
          parseJsonUnknown(await fs.readFile(baselinePath, 'utf8')),
        );
      } catch {
        baselineInfo = null;
      }
    }
  }

  const baselineSeal = baselineInfo?.sealSha256 ?? deterministic.embeddedSeal ?? 'NO_BASELINE';
  const isCommitRange = Boolean(opts.baseRef && opts.baseRef.includes('..'));
  let targetSha = '';
  let matchingReceipt: Awaited<ReturnType<typeof readMatchingReceipt>>;

  if (isCommitRange && opts.baseRef) {
    const rawTargetRef = opts.baseRef.includes('...')
      ? opts.baseRef.split('...')[1]
      : opts.baseRef.split('..')[1];
    const targetRef = rawTargetRef?.trim() || 'HEAD';
    const revRes = await runSubprocess(
      'git',
      ['--no-optional-locks', 'rev-parse', '--verify', '--quiet', `${targetRef}^{commit}`],
      { cwd: repoPath, timeoutMs: 3_000 },
    );
    targetSha = revRes.exitCode === 0 ? revRes.stdout.trim() : '';
    matchingReceipt = targetSha
      ? await readCleanReceiptForCommit(repoPath, targetSha, baselineSeal)
      : null;
  } else {
    const treeState = await computeWorkspaceTreeState(repoPath, baselineSeal);
    matchingReceipt = await readMatchingReceipt(repoPath, treeState, {
      requireCleanHead: false,
      requireFullTier: false,
    });
  }

  const receiptSummary: JevHandoffReceiptSummary | null = matchingReceipt
    ? {
        found: true,
        passed: matchingReceipt.passed,
        tree_kind: matchingReceipt.treeKind,
        tier: matchingReceipt.tier,
        health_overall: matchingReceipt.healthOverall,
        eslint_warnings: matchingReceipt.eslintWarnings,
        baseline_warnings: matchingReceipt.baselineWarnings,
        diff_violations: matchingReceipt.diffViolations,
      }
    : null;

  const scopedDirtyTracked = isCommitRange ? [] : intake.dirtyTrackedFiles;
  const scopedUntrackedSource = isCommitRange ? [] : intake.untrackedSourceFiles;

  const diffEvidence = await collectHandoffDiffEvidence({
    repoPath,
    handoffBaseName: path.basename(handoffPath),
    baseRef: opts.baseRef,
    dirtyTrackedFiles: scopedDirtyTracked,
    untrackedSourceFiles: scopedUntrackedSource,
  });

  const recentCommits =
    logRes.exitCode === 0
      ? logRes.stdout
          .split('\n')
          .map((line) => line.trim())
          .filter(Boolean)
      : [];

  const claims = extractSemanticClaims(
    xmlContent,
    deterministic.version,
    deterministic.date,
    diffEvidence.sessionHandoffDelta,
  );

  const cleanEvidenceDirty = scopedDirtyTracked.filter(
    (f) => !isCrucibleEphemeralOrRunPath(f),
  );
  const cleanEvidenceUntracked = scopedUntrackedSource.filter(
    (f) => !isCrucibleEphemeralOrRunPath(f) && !normalizeRelPath(f).startsWith('.alchm/'),
  );

  const built = buildJevHandoffVerifyWindows({
    claims,
    evidence: {
      repo: intake.repoName,
      branch: intake.branch,
      head_sha: targetSha || intake.headSha,
      diff_scope: diffEvidence.diffScope,
      changed_files: diffEvidence.changedFiles,
      dirty_tracked_files: cleanEvidenceDirty,
      untracked_source_files: cleanEvidenceUntracked,
      recent_commits: recentCommits,
      baseline_metrics: baselineInfo ? baselineInfo.metrics : null,
      matching_receipt: receiptSummary,
    },
    diffStat: diffEvidence.diffStat,
    orderedDiff: diffEvidence.orderedDiff,
    untrackedPreviews: diffEvidence.untrackedPreviews,
    preTruncated: diffEvidence.untrackedTruncated,
    model,
  });

  const runDir = await resolveSemanticRunDir(repoPath);
  const windowCount = built.windows.length;
  await writeSanitizedJsonFile(
    path.join(runDir, 'jev-request.json'),
    windowCount === 1
      ? built.windows[0].request
      : {
          windowCount,
          windows: built.windows.map((w) => w.request),
        },
  );
  if (windowCount > 1) {
    await Promise.all(
      built.windows.map((w) =>
        writeSanitizedJsonFile(path.join(runDir, `jev-window-${w.windowIndex}-request.json`), w.request),
      ),
    );
  }

  const endpoint =
    process.env['ALCHM_TYPESAFE_API_URL'] || 'https://api.typesafe.ai/v1/systemone';
  const startedAt = Date.now();
  let rawResponses: unknown[] = [];
  let responseReceived = false;

  try {
    rawResponses = await Promise.all(
      built.windows.map(async (win) => {
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(win.request),
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) {
          throw new Error(`TypeSafe HTTP ${res.status} (window ${win.windowIndex})`);
        }
        return parseJsonUnknown(await res.text());
      }),
    );
    responseReceived = true;
    await writeSanitizedJsonFile(
      path.join(runDir, 'jev-response.json'),
      windowCount === 1 ? rawResponses[0] : { windowCount, windows: rawResponses },
    );
    if (windowCount > 1) {
      await Promise.all(
        rawResponses.map((resp, idx) =>
          writeSanitizedJsonFile(path.join(runDir, `jev-window-${idx + 1}-response.json`), resp),
        ),
      );
    }

    const evaluated = evaluateJevHandoffVerifyMultiWindowResponses({ built, rawResponses });
    const durationMs = Date.now() - startedAt;
    const semantic: SemanticHandoffAuditArtifact = {
      verdict: evaluated.verdict,
      model,
      executionStatus: 'ok',
      durationMs,
      diffScope: diffEvidence.diffScope,
      diffTruncated: built.diffTruncated,
      stateChars: built.maxStateChars,
      windowCount: evaluated.windowCount,
      windowSummaries: evaluated.windowSummaries,
      blockerTags: evaluated.blockerTags,
      uncertainTags: evaluated.uncertainTags,
      defects: evaluated.defects,
      handoffFidelity: evaluated.handoffFidelity,
      handoffFidelityProbabilities: evaluated.handoffFidelityProbabilities,
      safeForBlindPickup: evaluated.safeForBlindPickup,
      summary: evaluated.summary,
      runDir,
    };

    const issues: HandoffVerifyIssue[] = [...deterministic.issues];
    if (evaluated.verdict === 'FAIL') {
      issues.push({
        kind: 'SEMANTIC_MISMATCH',
        severity: 'error',
        message: evaluated.summary,
        ref: evaluated.blockerTags[0],
      });
    } else if (evaluated.verdict === 'ESCALATE') {
      issues.push({
        kind: 'SEMANTIC_ESCALATE',
        severity: 'error',
        message: evaluated.summary,
        ref: evaluated.uncertainTags[0],
      });
    }

    const result: HandoffVerifyResult = {
      ...deterministic,
      passed: evaluated.verdict === 'PASS',
      issues,
      semantic,
    };
    await writeSanitizedJsonFile(path.join(runDir, 'verdict.json'), result);
    return result;
  } catch (err) {
    const durationMs = Date.now() - startedAt;
    const rawMsg = err instanceof Error ? err.message : String(err);
    const cleanMsg = sanitizeSecrets(rawMsg, 260);
    const errKind = classifyRunnerError(cleanMsg);
    if (!responseReceived && rawResponses.length > 0) {
      await writeSanitizedJsonFile(
        path.join(runDir, 'jev-response.json'),
        windowCount === 1 ? rawResponses[0] : { windowCount, windows: rawResponses },
      );
    }
    const semantic: SemanticHandoffAuditArtifact = {
      verdict: 'FAIL_CLOSED',
      model,
      executionStatus: errKind === 'auth' ? 'auth-error' : 'runner-error',
      durationMs,
      diffScope: diffEvidence.diffScope,
      diffTruncated: built.diffTruncated,
      stateChars: built.maxStateChars,
      windowCount,
      blockerTags: [],
      uncertainTags: [],
      defects: null,
      handoffFidelity: null,
      handoffFidelityProbabilities: null,
      safeForBlindPickup: null,
      summary: `Semantic handoff verification failed closed (${errKind}): ${cleanMsg}`,
      runDir,
      error: cleanMsg,
    };
    const result: HandoffVerifyResult = {
      ...deterministic,
      passed: false,
      issues: [
        ...deterministic.issues,
        {
          kind: 'SEMANTIC_UNAVAILABLE',
          severity: 'error',
          message: semantic.summary,
        },
      ],
      semantic,
    };
    await writeSanitizedJsonFile(path.join(runDir, 'verdict.json'), result);
    return result;
  }
}
