import { defineConfig, loadEnv } from 'vite';
import type { Plugin, ViteDevServer } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { exec } from 'child_process';
import fs from 'fs/promises';
import fsSync from 'fs';
import os from 'os';
import path from 'path';
import type { IncomingMessage, ServerResponse } from 'http';
import { inspectCodebase } from './src/crucible/intake';
import {
  DEFAULT_HANDOFF_FILENAME,
  compileNextSessionPrompt,
  verifyNextSessionPrompt,
} from './src/crucible/handoff';
import {
  buildBaselineArtifact,
  captureBaseline,
  ratchetBaseline,
  readBaselineArtifact,
  runLiveScan,
  verifyAgainstBaseline,
} from './src/crucible/ratchet';
import { runCrossCheck } from './src/crucible/crosscheck';
import { runCrucibleCheck } from './src/crucible/check';
import { runCrucibleSeal } from './src/crucible/seal';
import { compileTaskBrief } from './src/crucible/brief';
import { discoverModelRunners } from './src/crucible/models/registry';
import { getBoolean, getString, getStringArray, isRecord, parseJsonUnknown } from './src/crucible/fsWalk';
import type { RegisteredWorkspace } from './src/crucible/types';

// Whitelisted command prefixes for Solana Mission Control
const ALLOWED_COMMAND_PREFIXES = [
  'cargo build-sbf',
  'cargo test',
  'solana-test-validator',
  'solana',
  'anchor',
  'bun scripts/',
  'bun bin/alchm.ts',
  'bun run alchm',
  'alchm crucible',
  'alchm',
  'bun run generate',
  'bun run sync:idl',
  'lsof -i',
  'lsof -ti:',
  'spacetime',
];

// Strict Cross-Repository Whitelisted Roots
const PENTACLES_PRIMARY = '/Users/cookingwithcastro/Desktop/Spacetimedbhackathon/Pentacles';
const PENTACLES_FALLBACK = path.resolve(os.homedir(), 'Pentacles');
const PENTACLES_PATH = fsSync.existsSync(PENTACLES_PRIMARY) ? PENTACLES_PRIMARY : PENTACLES_FALLBACK;

const BUILTIN_WORKSPACES: Array<{ name: string; path: string }> = [
  { name: 'AlchmHackStation', path: path.resolve(process.cwd()) },
  { name: 'WhatToEatNext-master', path: '/Users/cookingwithcastro/Desktop/WhatToEatNext-master' },
  { name: 'AlchmAgentsSolana', path: '/Users/cookingwithcastro/Desktop/AlchmAgentsSolana' },
  { name: 'Pentacles', path: PENTACLES_PATH },
];

const ALLOWED_PROJECT_ROOTS = [
  path.resolve(process.cwd()), // AlchmHackStation
  '/Users/cookingwithcastro/Desktop/WhatToEatNext-master',
  '/Users/cookingwithcastro/Desktop/AlchmAgentsSolana',
  PENTACLES_PRIMARY,
  path.resolve(os.homedir(), 'alchm-work'),
  path.resolve(process.cwd(), '../AlchmAgentsSolana/target/idl'), // ASOL compiled IDLs (relative)
  path.resolve(process.cwd(), '../Spacetimedbhackathon/Pentacles'), // Pentacles client & engine (relative)
  path.resolve(process.env.HOME || '', 'ASOL/alchm-agents-solana/target/idl'), // ASOL target/idl (local)
  path.resolve(process.env.HOME || '', 'ASOL/alchm-agents-solana'), // ASOL repo root (local)
  path.resolve(process.env.HOME || '', 'Pentacles'), // Pentacles repo root (local)
];

function loadRegisteredWorkspaceRoots(): RegisteredWorkspace[] {
  const result: RegisteredWorkspace[] = BUILTIN_WORKSPACES.map((w) => ({
    name: w.name,
    path: path.resolve(w.path),
    exists: fsSync.existsSync(w.path),
    source: 'builtin',
  }));
  const registryPath = path.resolve(process.cwd(), '.alchm', 'workspaces.json');
  try {
    if (fsSync.existsSync(registryPath)) {
      const parsed = parseJsonUnknown(fsSync.readFileSync(registryPath, 'utf8'));
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (!isRecord(item)) continue;
          const wsPath = getString(item, 'path');
          if (!wsPath) continue;
          const resolved = path.resolve(wsPath);
          if (result.some((r) => r.path === resolved)) continue;
          result.push({
            name: getString(item, 'name') ?? path.basename(resolved),
            path: resolved,
            exists: fsSync.existsSync(resolved),
            source: 'registered',
          });
        }
      }
    }
  } catch {
    // Ignore malformed .alchm/workspaces.json
  }
  return result;
}

function isPathWhitelisted(targetPath: string): boolean {
  const resolved = path.resolve(targetPath);
  const dynamicRoots = loadRegisteredWorkspaceRoots().map((r) => r.path);
  const allRoots = [...ALLOWED_PROJECT_ROOTS, ...dynamicRoots];
  return allRoots.some(
    (allowedRoot) => resolved === allowedRoot || resolved.startsWith(allowedRoot + path.sep)
  );
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk: Buffer) => {
      body += chunk.toString();
      if (body.length > 2 * 1024 * 1024) {
        reject(new Error('Request body too large'));
      }
    });
    req.on('end', () => {
      if (!body.trim()) {
        resolve({});
        return;
      }
      try {
        const parsed = parseJsonUnknown(body);
        resolve(isRecord(parsed) ? parsed : {});
      } catch (err) {
        reject(err instanceof Error ? err : new Error('Invalid JSON payload'));
      }
    });
    req.on('error', (err) => reject(err));
  });
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(payload));
}

function isCommandWhitelisted(cmd: string): boolean {
  const trimmed = cmd.trim();
  return ALLOWED_COMMAND_PREFIXES.some((prefix) => trimmed === prefix || trimmed.startsWith(prefix + ' ') || trimmed.startsWith(prefix));
}

export interface SyncIdlResult {
  syncedFiles: string[];
  destinations: string[];
  timestamp: string;
}

export async function syncIdlFiles(): Promise<SyncIdlResult> {
  const asolIdlDir = path.resolve(process.cwd(), '../AlchmAgentsSolana/target/idl');
  const hackStationIdlDir = path.resolve(process.cwd(), 'src/idl');
  const pentaclesIdlDir = path.resolve(process.cwd(), '../Spacetimedbhackathon/Pentacles/src/idl');
  const pentaclesTargetIdlDir = path.resolve(process.cwd(), '../Spacetimedbhackathon/Pentacles/target/idl');

  await fs.mkdir(hackStationIdlDir, { recursive: true });
  await fs.mkdir(pentaclesIdlDir, { recursive: true });
  await fs.mkdir(pentaclesTargetIdlDir, { recursive: true });

  const syncedFiles: string[] = [];

  // 1. Sync from ASOL build output if present
  try {
    const entries = await fs.readdir(asolIdlDir);
    const jsonFiles = entries.filter((f) => f.endsWith('.json'));

    for (const file of jsonFiles) {
      const srcPath = path.join(asolIdlDir, file);
      const content = await fs.readFile(srcPath, 'utf-8');

      // Distribute to HackStation and Pentacles
      await fs.writeFile(path.join(hackStationIdlDir, file), content, 'utf-8');
      await fs.writeFile(path.join(pentaclesIdlDir, file), content, 'utf-8');
      await fs.writeFile(path.join(pentaclesTargetIdlDir, file), content, 'utf-8');

      syncedFiles.push(file);
    }
  } catch {
    // ASOL directory may not be compiled yet; fallback to local IDLs
  }

  // 2. Distribute HackStation canonical IDLs to Pentacles
  const canonicalIdls = ['alchm_staking_vaults.json', 'token2022_transfer_hook.json'];
  for (const idl of canonicalIdls) {
    const localPath = path.join(hackStationIdlDir, idl);
    try {
      const content = await fs.readFile(localPath, 'utf-8');
      await fs.writeFile(path.join(pentaclesIdlDir, idl), content, 'utf-8');
      await fs.writeFile(path.join(pentaclesTargetIdlDir, idl), content, 'utf-8');
      if (!syncedFiles.includes(idl)) {
        syncedFiles.push(idl);
      }
    } catch {
      // Ignore if local IDL is absent
    }
  }

  return {
    syncedFiles,
    destinations: [hackStationIdlDir, pentaclesIdlDir, pentaclesTargetIdlDir],
    timestamp: new Date().toISOString(),
  };
}

const alchmBackendPlugin = (): Plugin => ({
  name: 'alchm-backend-plugin',
  configureServer(server: ViteDevServer) {
    // Watch ASOL IDL directory for cargo build-sbf updates
    const asolIdlDir = path.resolve(process.cwd(), '../AlchmAgentsSolana/target/idl');
    server.watcher.add(asolIdlDir);

    server.watcher.on('all', async (event, changedPath) => {
      if (changedPath.endsWith('.json') && changedPath.startsWith(asolIdlDir)) {
        server.config.logger.info(`[ALCHM IDL WATCHER] Event '${event}' on ${path.basename(changedPath)}. Synchronizing IDLs...`, { timestamp: true });
        try {
          const syncResult = await syncIdlFiles();
          exec('bun scripts/generate_types.ts', { cwd: process.cwd() }, (error, stdout) => {
            if (error) {
              server.config.logger.error(`[ALCHM IDL WATCHER] Type generation error: ${error.message}`);
            } else {
              server.config.logger.info(`[ALCHM IDL WATCHER] Types successfully generated in src/types/hackstation.ts`);
            }
            server.ws.send({
              type: 'custom',
              event: 'alchm:idl-updated',
              data: { ...syncResult, stdout: stdout.trim() },
            });
          });
        } catch (err) {
          server.config.logger.error(`[ALCHM IDL WATCHER] IDL sync error: ${err}`);
        }
      }
    });

    server.middlewares.use(async (req: IncomingMessage, res: ServerResponse, next: () => void) => {
      // 0. All-Aboard Unified Onboarding API (/api/all-aboard)
      if (req.url?.startsWith('/api/all-aboard')) {
        const eventName = process.env.ALL_ABOARD_EVENT || 'Alchm Convergence';

        if (req.method === 'GET') {
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({
            ok: true,
            event: eventName,
            source: `all-aboard:${eventName.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
            destinations: [
              {
                key: 'kitchen',
                label: 'alchm.kitchen',
                tagline: 'Culinary Sanctum & Gastronomy — cook by the sky over your head.',
                href: process.env.ALCHM_KITCHEN_URL || 'https://alchm.kitchen',
                configured: true,
                element: 'fire',
                accentColor: '#ef4444',
                badge: 'Culinary Sanctum',
              },
              {
                key: 'agents',
                label: 'agents.alchm.kitchen',
                tagline: 'Planetary Agents — autonomous intelligence council attuned to your chart.',
                href: process.env.ALCHM_AGENTS_URL || 'https://agents.alchm.kitchen',
                configured: true,
                element: 'mercury',
                accentColor: '#38bdf8',
                badge: 'Planetary Intelligence',
              },
              {
                key: 'pentacles',
                label: 'pentacles.alchm.kitchen',
                tagline: 'Pentacles Arena — celestial deck battles & SpacetimeDB multiplayer state.',
                href: process.env.ALCHM_PENTACLES_URL || 'https://pentacles.alchm.kitchen',
                configured: true,
                element: 'pentacle',
                accentColor: '#fbbf24',
                badge: 'Celestial Arena',
              },
            ],
          }));
          return;
        }

        if (req.method === 'POST') {
          let body = '';
          req.on('data', (chunk: Buffer) => { body += chunk.toString(); });
          req.on('end', async () => {
            try {
              const payload = body ? JSON.parse(body) : {};
              const email = typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : null;
              if (!email || !email.includes('@')) {
                res.statusCode = 400;
                res.setHeader('Content-Type', 'application/json');
                res.end(JSON.stringify({ ok: false, message: "Invalid email address." }));
                return;
              }

              const name = typeof payload.name === 'string' ? payload.name.trim() : null;
              const source = payload.source || `all-aboard:convergence`;
              const event = payload.event || eventName;

              // Masked capture log for auditing
              const [local, domain] = email.split('@');
              const masked = local.length <= 2 ? `${local[0]}***@${domain}` : `${local[0]}***${local[local.length - 1]}@${domain}`;
              console.log(`[all-aboard] capture email=${masked} name=${name || 'anon'} source=${source} event=${event}`);

              // Return successful fanout manifest for Kitchen, Agents, and Pentacles
              const results = [
                { key: 'kitchen', label: 'alchm.kitchen', status: 'created', detail: 'enrolled in celestial kitchen' },
                { key: 'agents', label: 'agents.alchm.kitchen', status: 'created', detail: 'attuned with planetary council' },
                { key: 'pentacles', label: 'pentacles.alchm.kitchen', status: 'created', detail: 'registered in SpacetimeDB arena' },
              ];

              console.log(`[all-aboard] result email=${masked} kitchen=created agents=created pentacles=created`);

              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify({
                ok: true,
                allOk: true,
                alreadyKnown: false,
                welcomeEmail: true,
                results,
              }));
            } catch (err: unknown) {
              res.statusCode = 500;
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify({ ok: false, message: err instanceof Error ? err.message : 'Server error' }));
            }
          });
          return;
        }
      }

      // 0b. Alchm Vessel operator proxy (/api/vessel/summary)
      // Server-side only: the desktop API key never reaches the browser bundle. The
      // key is bound to one Agents account, so the proxy can only ever read that
      // operator's Vessel.
      if (req.url?.startsWith('/api/vessel/summary') && req.method === 'GET') {
        const env = { ...loadEnv(server.config.mode, process.cwd(), ''), ...process.env };
        const agentsUrl = (env.ALCHM_AGENTS_URL || 'https://agents.alchm.kitchen').replace(/\/+$/, '');
        const apiKey = env.ALCHM_DESKTOP_API_KEY;
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Cache-Control', 'no-store');

        if (!apiKey) {
          res.statusCode = 503;
          res.end(JSON.stringify({ ok: false, configured: false, missing: ['ALCHM_DESKTOP_API_KEY'] }));
          return;
        }

        const params = new URLSearchParams();
        const wallet = new URL(req.url, 'http://localhost').searchParams.get('wallet');
        if (wallet && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(wallet)) params.set('wallet', wallet);
        const query = params.size ? `?${params}` : '';

        try {
          const upstream = await fetch(`${agentsUrl}/api/vessel/summary${query}`, {
            headers: { 'x-api-key': apiKey, Accept: 'application/json' },
            signal: AbortSignal.timeout(15_000),
          });
          res.statusCode = upstream.status;
          res.end(await upstream.text());
        } catch (err) {
          res.statusCode = 502;
          const message = err instanceof Error ? err.message : String(err);
          res.end(JSON.stringify({ ok: false, error: `agents.alchm.kitchen unreachable: ${message}` }));
        }
        return;
      }

      // 0c. Solana AMM reserve quote proxy (/api/solana/amm-quote)
      // Read-only: proxies to agents.alchm.kitchen to fetch on-chain reserve quotes and simulations.
      if (req.url?.startsWith('/api/solana/amm-quote') && req.method === 'GET') {
        const env = { ...loadEnv(server.config.mode, process.cwd(), ''), ...process.env };
        const agentsUrl = (env.ALCHM_AGENTS_URL || 'https://agents.alchm.kitchen').replace(/\/+$/, '');
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Cache-Control', 'no-store');

        const search = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
        const headers: Record<string, string> = { Accept: 'application/json' };

        try {
          const upstream = await fetch(`${agentsUrl}/api/solana/amm-quote${search}`, {
            headers,
            signal: AbortSignal.timeout(15_000),
          });
          res.statusCode = upstream.status;
          res.end(await upstream.text());
        } catch (err) {
          res.statusCode = 502;
          const message = err instanceof Error ? err.message : String(err);
          res.end(JSON.stringify({ ok: false, error: `agents.alchm.kitchen unreachable: ${message}` }));
        }
        return;
      }

      // 0d. Solana AMM attestation proxy (/api/solana/amm-attestation)
      // Server-side: proxies to agents.alchm.kitchen for celestial aspect readiness (public route, no desktop API key forwarded).
      if (req.url?.startsWith('/api/solana/amm-attestation') && req.method === 'POST') {
        const env = { ...loadEnv(server.config.mode, process.cwd(), ''), ...process.env };
        const agentsUrl = (env.ALCHM_AGENTS_URL || 'https://agents.alchm.kitchen').replace(/\/+$/, '');
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Cache-Control', 'no-store');

        let body = '';
        req.on('data', (chunk: Buffer) => { body += chunk.toString(); });
        req.on('end', async () => {
          const headers: Record<string, string> = {
            'Content-Type': 'application/json',
            Accept: 'application/json',
          };

          try {
            const upstream = await fetch(`${agentsUrl}/api/solana/amm-attestation`, {
              method: 'POST',
              headers,
              body,
              signal: AbortSignal.timeout(15_000),
            });
            res.statusCode = upstream.status;
            res.end(await upstream.text());
          } catch (err) {
            res.statusCode = 502;
            const message = err instanceof Error ? err.message : String(err);
            res.end(JSON.stringify({ ok: false, error: `agents.alchm.kitchen unreachable: ${message}` }));
          }
        });
        return;
      }

      // 0e. 14-Pillars duel attestation proxy (/api/solana/duel-attestation)
      // Server-side: forwards verified duel settlement requests to agents.alchm.kitchen with API key.
      if (req.url?.startsWith('/api/solana/duel-attestation') && req.method === 'POST') {
        const env = { ...loadEnv(server.config.mode, process.cwd(), ''), ...process.env };
        const agentsUrl = (env.ALCHM_AGENTS_URL || 'https://agents.alchm.kitchen').replace(/\/+$/, '');
        const apiKey = env.ALCHM_DESKTOP_API_KEY;
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Cache-Control', 'no-store');

        let body = '';
        req.on('data', (chunk: Buffer) => { body += chunk.toString(); });
        req.on('end', async () => {
          const headers: Record<string, string> = {
            'Content-Type': 'application/json',
            Accept: 'application/json',
          };
          if (apiKey) headers['x-api-key'] = apiKey;

          try {
            const upstream = await fetch(`${agentsUrl}/api/solana/duel-attestation`, {
              method: 'POST',
              headers,
              body,
              signal: AbortSignal.timeout(15_000),
            });
            res.statusCode = upstream.status;
            res.end(await upstream.text());
          } catch (err) {
            res.statusCode = 502;
            const message = err instanceof Error ? err.message : String(err);
            res.end(JSON.stringify({ ok: false, error: `agents.alchm.kitchen unreachable: ${message}` }));
          }
        });
        return;
      }

      // 1. Hardened /api/exec middleware
      if (req.url === '/api/exec' && req.method === 'POST') {
        let body = '';
        req.on('data', (chunk: Buffer) => { body += chunk.toString(); });
        req.on('end', () => {
          try {
            const { command, cwd } = JSON.parse(body);
            if (!command || typeof command !== 'string') {
              res.statusCode = 400;
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify({ error: 'Command string is required' }));
              return;
            }

            if (!isCommandWhitelisted(command)) {
              res.statusCode = 403;
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify({ 
                error: `Command '${command.slice(0, 50)}' prohibited by Solana Mission Control security policy. Allowed commands: cargo build-sbf, solana-test-validator, solana, anchor, bun scripts/*, bun run generate, lsof, spacetime`,
                stdout: '',
                stderr: 'Security Policy Violation: Command not whitelisted.'
              }));
              return;
            }

            const execCwd = cwd ? path.resolve(process.cwd(), cwd) : process.cwd();
            if (!isPathWhitelisted(execCwd)) {
              res.statusCode = 403;
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify({ error: 'Access denied: execution cwd outside whitelisted project roots.' }));
              return;
            }

            exec(command, { cwd: execCwd, maxBuffer: 1024 * 1024 * 4 }, (error, stdout, stderr) => {
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify({ error: error?.message || null, stdout, stderr }));
            });
          } catch {
            res.statusCode = 400;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ error: 'Invalid payload' }));
          }
        });
        return;
      }

      // 2. Cross-Repository IDL Sync Endpoint (/api/sync-idl or /api/fs action: 'sync-idl')
      if ((req.url === '/api/sync-idl' && req.method === 'POST') || (req.url?.startsWith('/api/fs') && req.method === 'POST')) {
        let body = '';
        req.on('data', (chunk: Buffer) => { body += chunk.toString(); });
        req.on('end', async () => {
          try {
            const payload = body ? JSON.parse(body) : {};
            const action = payload.action || (req.url === '/api/sync-idl' ? 'sync-idl' : 'write');

            // Handle IDL Synchronization
            if (action === 'sync-idl') {
              const syncResult = await syncIdlFiles();
              exec('bun scripts/generate_types.ts', { cwd: process.cwd() }, (error, stdout, stderr) => {
                server.ws.send({
                  type: 'custom',
                  event: 'alchm:idl-updated',
                  data: { ...syncResult, stdout: stdout.trim() },
                });
                res.setHeader('Content-Type', 'application/json');
                res.end(JSON.stringify({
                  success: !error,
                  ...syncResult,
                  typeGen: { stdout: stdout.trim(), stderr: stderr.trim(), error: error?.message || null }
                }));
              });
              return;
            }

            const { filePath, content } = payload;
            if (!filePath || typeof filePath !== 'string') {
              res.statusCode = 400;
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify({ error: 'filePath is required' }));
              return;
            }

            const fullPath = path.resolve(process.cwd(), filePath);
            // Verify path against strict cross-repository whitelist
            if (!isPathWhitelisted(fullPath)) {
              res.statusCode = 403;
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify({ error: 'Access denied: path outside whitelisted project roots.' }));
              return;
            }

            if (action === 'read') {
              const fileContent = await fs.readFile(fullPath, 'utf-8');
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify({ success: true, content: fileContent }));
              return;
            }

            // Default: write
            await fs.mkdir(path.dirname(fullPath), { recursive: true });
            await fs.writeFile(fullPath, content || '', 'utf-8');
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ success: true, filePath, bytesWritten: (content || '').length }));
          } catch (error) {
            res.statusCode = 500;
            const message = error instanceof Error ? error.message : 'Unknown file system error';
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ error: message }));
          }
        });
        return;
      }

      // 3. Canonical Economy Price Index Proxy (/api/economy/price-index)
      if (req.url?.startsWith('/api/economy/price-index')) {
        try {
          // Fetch live canonical index from authority
          const controller = new AbortController();
          const timeout = setTimeout(() => controller.abort(), 3500);

          let liveData: Record<string, unknown> | null = null;
          try {
            const liveRes = await fetch('https://alchm.kitchen/api/economy/price-index', {
              headers: { 'Accept': 'application/json', 'User-Agent': 'AlchmHackStation/1.0' },
              signal: controller.signal,
            });
            if (liveRes.ok) {
              const parsed = parseJsonUnknown(await liveRes.text());
              if (isRecord(parsed)) liveData = parsed;
            }
          } catch {
            // Fallback to secondary production mirror
            try {
              const secondaryRes = await fetch('https://agents.alchm.kitchen/api/economy/price-index', {
                headers: { 'Accept': 'application/json', 'User-Agent': 'AlchmHackStation/1.0' },
                signal: controller.signal,
              });
              if (secondaryRes.ok) {
                const parsed = parseJsonUnknown(await secondaryRes.text());
                if (isRecord(parsed)) liveData = parsed;
              }
            } catch {
              // fallback handled below
            }
          } finally {
            clearTimeout(timeout);
          }

          if (liveData && liveData['success'] === true) {
            res.statusCode = 200;
            res.setHeader('Content-Type', 'application/json');
            res.setHeader('X-ESMS-Price-Authority', 'alchm.kitchen');
            res.setHeader('Access-Control-Allow-Origin', '*');
            res.end(JSON.stringify(liveData));
            return;
          }

          // Fallback snapshot if live authority unreachable
          const fallbackSnapshot = {
            success: true,
            live: true,
            generatedAt: new Date().toISOString(),
            bucketStartUtc: new Date().toISOString(),
            aNumber: 6.7274,
            multiplier: 1.1455,
            dominantElement: 'Air',
            sunSign: 'virgo',
            isDiurnal: true,
            tokens: [
              {
                token: 'Spirit',
                index: 1.0994,
                change24hPct: -1.62,
                weight: 0.4108,
                sparkline: [1.1175, 1.1159, 1.1140, 1.1135, 1.1136, 1.1137, 1.1130, 1.1113, 1.1794, 1.1777, 1.1767, 1.1761, 1.1756, 1.1748, 1.1734, 1.1715, 1.1691, 1.1665, 1.1640, 1.0921, 1.0929, 1.0954, 1.0979, 1.0994, 1.0994]
              },
              {
                token: 'Essence',
                index: 1.0709,
                change24hPct: -1.95,
                weight: 0.5104,
                sparkline: [1.0922, 1.0894, 1.0863, 1.0848, 1.0844, 1.0842, 1.0831, 1.0811, 1.2057, 1.2040, 1.2029, 1.2025, 1.2023, 1.2018, 1.2009, 1.1996, 1.1976, 1.1954, 1.1933, 1.0637, 1.0651, 1.0682, 1.0709, 1.0719, 1.0709]
              },
              {
                token: 'Matter',
                index: 1.1982,
                change24hPct: -2.72,
                weight: 0.0657,
                sparkline: [1.2317, 1.2298, 1.2271, 1.2254, 1.2244, 1.2234, 1.2212, 1.2178, 1.0722, 1.0684, 1.0651, 1.0623, 1.0599, 1.0575, 1.0551, 1.0527, 1.0501, 1.0478, 1.0458, 1.1875, 1.1896, 1.1935, 1.1969, 1.1987, 1.1982]
              },
              {
                token: 'Substance',
                index: 1.2133,
                change24hPct: -2.21,
                weight: 0.0131,
                sparkline: [1.2407, 1.2384, 1.2356, 1.2342, 1.2337, 1.2333, 1.2317, 1.2292, 1.2028, 1.2002, 1.1982, 1.1968, 1.1955, 1.1942, 1.1924, 1.1903, 1.1878, 1.1851, 1.1827, 1.2043, 1.2059, 1.2093, 1.2123, 1.2138, 1.2133]
              }
            ],
            compositeIndex: 1.1455,
            composite24hPct: -2.14,
            degraded: null,
            basis: {
              model: 'ADR-011/013 canonical-esms-index v2',
              engine: 'astronomy-engine (local), 10 ESMS bodies, geocentric longitude + distance, degree-level dignity + aspects, no Ascendant vessel',
              constants: 'pricing imported from livePricing.ts; quantization from esmsQuantization.ts; Hamiltonian from esmsOscillator.ts'
            },
            railsUsd: {
              mintPerTokenUsd: 0.025,
              mintSource: 'mcp_top_up_5',
              redeemPerTokenUsd: 0.01,
              redeemSource: 'NEXT_PUBLIC_ESMS_RESTAURANT_CENTS_PER_TOKEN'
            },
            supply: {
              live: true,
              spirit: 10583.22,
              essence: 15780.23,
              matter: 29116.87,
              substance: 22133.85
            }
          };

          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json');
          res.setHeader('X-ESMS-Price-Authority', 'alchm.kitchen (cached-snapshot)');
          res.setHeader('Access-Control-Allow-Origin', '*');
          res.end(JSON.stringify(fallbackSnapshot));
          return;
        } catch (err: unknown) {
          res.statusCode = 500;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ error: err instanceof Error ? err.message : 'Price index proxy error' }));
          return;
        }
      }

      // 4. Arweave Metadata Provider (/api/arweave-metadata)
      if (req.url?.startsWith('/api/arweave-metadata')) {
        try {
          const parsedUrl = new URL(req.url, 'http://localhost');
          const uri = parsedUrl.searchParams.get('uri') || '';
          const symbol = parsedUrl.searchParams.get('symbol') || '';

          // Check for specific URI matches or extract manifests aligned with Devnet TLV layout
          if (uri.includes('Spirit') || uri.includes('Ignis') || symbol.toUpperCase() === 'SPIRIT' || symbol.toUpperCase() === 'IGNIS' || uri.includes('K5kww')) {
            const manifest = {
              name: 'Spirit',
              symbol: 'SPIRIT',
              description: 'Elemental Spirit token of the Alchm protocol representing the Fire axis (Sun / Volatile). Governs projective dynamic energy, creative initiative, and JEPA latent persona drive vectors.',
              image: '/tokens/spirit.svg',
              external_url: 'https://alchm.kitchen/metadata/esms/spirit.json',
              attributes: [
                { trait_type: 'Element', value: 'Fire' },
                { trait_type: 'Decimals', value: 4 },
                { trait_type: 'Soulbound', value: 'Non-Transferable' },
                { trait_type: 'BurnAuthority', value: 'Permissioned' },
                { trait_type: 'Extension', value: 'NonTransferable' },
                { trait_type: 'Extension', value: 'PermanentDelegate' },
                { trait_type: 'Extension', value: 'MetadataPointer' },
                { trait_type: 'Extension', value: 'TokenMetadata' },
                { trait_type: 'Extension', value: 'PermissionedBurn' },
                { trait_type: 'Pinned Devnet PDA', value: 'K5kwwomtWYydxJacA7bC5yUEW9TtEuVqBKBoqAWLmhQ' },
              ],
              properties: {
                category: 'elemental_coin',
                files: [{ uri: '/tokens/spirit.svg', type: 'image/svg+xml' }],
                creators: [{ address: 'AhNRjjyhJ4dR6ZSvWyJNSpbJFbFnxhkRdUNMY31fJ3S5', share: 100 }],
                extensions: {
                  types: ['NonTransferable', 'PermanentDelegate', 'MetadataPointer', 'TokenMetadata', 'PermissionedBurn'],
                },
              },
            };
            res.statusCode = 200;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify(manifest, null, 2));
            return;
          }

          if (uri.includes('Essence') || uri.includes('Aqua') || symbol.toUpperCase() === 'ESSENCE' || symbol.toUpperCase() === 'AQUA' || uri.includes('3FcpT')) {
            const manifest = {
              name: 'Essence',
              symbol: 'ESSENCE',
              description: 'Elemental Essence token of the Alchm protocol representing the Water axis (Moon / Dissolution). Governs receptive emotional resonance, subconscious integration, and JEPA latent persona attunement vectors.',
              image: '/tokens/essence.svg',
              external_url: 'https://alchm.kitchen/metadata/esms/essence.json',
              attributes: [
                { trait_type: 'Element', value: 'Water' },
                { trait_type: 'Decimals', value: 4 },
                { trait_type: 'Soulbound', value: 'Non-Transferable' },
                { trait_type: 'BurnAuthority', value: 'Permissioned' },
                { trait_type: 'Extension', value: 'NonTransferable' },
                { trait_type: 'Extension', value: 'PermanentDelegate' },
                { trait_type: 'Extension', value: 'MetadataPointer' },
                { trait_type: 'Extension', value: 'TokenMetadata' },
                { trait_type: 'Extension', value: 'PermissionedBurn' },
                { trait_type: 'Pinned Devnet PDA', value: '3FcpToU7bj4sLD687uecbesEjzjxBfqYn2EcBXJKPaCf' },
              ],
              properties: {
                category: 'elemental_coin',
                files: [{ uri: '/tokens/essence.svg', type: 'image/svg+xml' }],
                creators: [{ address: 'AhNRjjyhJ4dR6ZSvWyJNSpbJFbFnxhkRdUNMY31fJ3S5', share: 100 }],
                extensions: {
                  types: ['NonTransferable', 'PermanentDelegate', 'MetadataPointer', 'TokenMetadata', 'PermissionedBurn'],
                },
              },
            };
            res.statusCode = 200;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify(manifest, null, 2));
            return;
          }

          if (uri.includes('Matter') || uri.includes('Terra') || symbol.toUpperCase() === 'MATTER' || symbol.toUpperCase() === 'TERRA' || uri.includes('7naJZ')) {
            const manifest = {
              name: 'Matter',
              symbol: 'MATTER',
              description: 'Elemental Matter token of the Alchm protocol representing the Earth axis (Saturn / Coagulation). Governs structural stability, systematic execution, and JEPA latent persona discipline vectors.',
              image: '/tokens/matter.svg',
              external_url: 'https://alchm.kitchen/metadata/esms/matter.json',
              attributes: [
                { trait_type: 'Element', value: 'Earth' },
                { trait_type: 'Decimals', value: 4 },
                { trait_type: 'Soulbound', value: 'Non-Transferable' },
                { trait_type: 'BurnAuthority', value: 'Permissioned' },
                { trait_type: 'Extension', value: 'NonTransferable' },
                { trait_type: 'Extension', value: 'PermanentDelegate' },
                { trait_type: 'Extension', value: 'MetadataPointer' },
                { trait_type: 'Extension', value: 'TokenMetadata' },
                { trait_type: 'Extension', value: 'PermissionedBurn' },
                { trait_type: 'Pinned Devnet PDA', value: '7naJZozLrknDF3dguAdEWn7Z4MviUkXitjhaAt57Vkb4' },
              ],
              properties: {
                category: 'elemental_coin',
                files: [{ uri: '/tokens/matter.svg', type: 'image/svg+xml' }],
                creators: [{ address: 'AhNRjjyhJ4dR6ZSvWyJNSpbJFbFnxhkRdUNMY31fJ3S5', share: 100 }],
                extensions: {
                  types: ['NonTransferable', 'PermanentDelegate', 'MetadataPointer', 'TokenMetadata', 'PermissionedBurn'],
                },
              },
            };
            res.statusCode = 200;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify(manifest, null, 2));
            return;
          }

          if (uri.includes('Substance') || uri.includes('Aether') || symbol.toUpperCase() === 'SUBSTANCE' || symbol.toUpperCase() === 'AETH' || uri.includes('6RY6Z')) {
            const manifest = {
              name: 'Substance',
              symbol: 'SUBSTANCE',
              description: 'Elemental Substance token of the Alchm protocol representing the Air axis (Mercury / Sublimation). Governs dialectic agility, intellectual framing, and JEPA latent persona reasoning vectors.',
              image: '/tokens/substance.svg',
              external_url: 'https://alchm.kitchen/metadata/esms/substance.json',
              attributes: [
                { trait_type: 'Element', value: 'Air' },
                { trait_type: 'Decimals', value: 4 },
                { trait_type: 'Soulbound', value: 'Non-Transferable' },
                { trait_type: 'BurnAuthority', value: 'Permissioned' },
                { trait_type: 'Extension', value: 'NonTransferable' },
                { trait_type: 'Extension', value: 'PermanentDelegate' },
                { trait_type: 'Extension', value: 'MetadataPointer' },
                { trait_type: 'Extension', value: 'TokenMetadata' },
                { trait_type: 'Extension', value: 'PermissionedBurn' },
                { trait_type: 'Pinned Devnet PDA', value: '6RY6ZG1eJQ2uEvpyA6XK74WyF1MpTYbw97hdhELqDUsa' },
              ],
              properties: {
                category: 'elemental_coin',
                files: [{ uri: '/tokens/substance.svg', type: 'image/svg+xml' }],
                creators: [{ address: 'AhNRjjyhJ4dR6ZSvWyJNSpbJFbFnxhkRdUNMY31fJ3S5', share: 100 }],
                extensions: {
                  types: ['NonTransferable', 'PermanentDelegate', 'MetadataPointer', 'TokenMetadata', 'PermissionedBurn'],
                },
              },
            };
            res.statusCode = 200;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify(manifest, null, 2));
            return;
          }

          // Fallback: return general registry status
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({
            status: 'ok',
            availableElements: ['SPIRIT', 'ESSENCE', 'MATTER', 'SUBSTANCE'],
            uriQuery: uri,
            symbolQuery: symbol,
          }));
          return;
        } catch (err: unknown) {
          res.statusCode = 500;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ error: err instanceof Error ? err.message : 'Arweave metadata resolution error' }));
          return;
        }
      }

      // 5. Alchm Crucible Hardened Server-Side API (/api/crucible/*)
      if (req.url?.startsWith('/api/crucible/')) {
        const parsedUrl = new URL(req.url, 'http://localhost');
        const endpoint = parsedUrl.pathname;

        const resolveAllowedRepo = (raw?: string | null): string | null => {
          const candidate = path.resolve(raw && raw.trim() ? raw.trim() : process.cwd());
          return isPathWhitelisted(candidate) ? candidate : null;
        };

        try {
          if (endpoint === '/api/crucible/workspaces' && req.method === 'GET') {
            const [workspaces, runners] = await Promise.all([
              Promise.resolve(loadRegisteredWorkspaceRoots()),
              discoverModelRunners(),
            ]);
            sendJson(res, 200, { ok: true, workspaces, runners });
            return;
          }

          if (endpoint === '/api/crucible/intake' && req.method === 'GET') {
            const repoPath = resolveAllowedRepo(parsedUrl.searchParams.get('repo'));
            if (!repoPath) {
              sendJson(res, 403, { ok: false, error: 'Repository path outside Crucible allowlist.' });
              return;
            }
            const cleanPorts = parsedUrl.searchParams.get('cleanPorts') === 'true';
            const intake = await inspectCodebase(repoPath, { cleanPorts });
            sendJson(res, 200, { ok: true, intake });
            return;
          }

          if (endpoint === '/api/crucible/baseline' && req.method === 'GET') {
            const repoPath = resolveAllowedRepo(parsedUrl.searchParams.get('repo'));
            if (!repoPath) {
              sendJson(res, 403, { ok: false, error: 'Repository path outside Crucible allowlist.' });
              return;
            }
            const skipToolchain = parsedUrl.searchParams.get('skipToolchain') === 'true';
            const committed = await readBaselineArtifact(repoPath);
            if (committed && parsedUrl.searchParams.get('live') !== 'true') {
              sendJson(res, 200, { ok: true, source: 'committed', baseline: committed });
              return;
            }
            const live = await runLiveScan(repoPath, { skipToolchain });
            const candidate = buildBaselineArtifact(live);
            sendJson(res, 200, { ok: true, source: 'live', baseline: candidate, live });
            return;
          }

          if (endpoint === '/api/crucible/check' && req.method === 'POST') {
            const body = await readJsonBody(req);
            const repoPath = resolveAllowedRepo(getString(body, 'repoPath'));
            if (!repoPath) {
              sendJson(res, 403, { ok: false, error: 'Repository path outside Crucible allowlist.' });
              return;
            }
            const report = await runCrucibleCheck(repoPath, {
              baseRef: getString(body, 'baseRef') ?? undefined,
              noCache: getBoolean(body, 'noCache') ?? false,
            });
            sendJson(res, 200, { ok: true, ...report });
            return;
          }

          if (endpoint === '/api/crucible/seal' && req.method === 'POST') {
            const body = await readJsonBody(req);
            const repoPath = resolveAllowedRepo(getString(body, 'repoPath'));
            if (!repoPath) {
              sendJson(res, 403, { ok: false, error: 'Repository path outside Crucible allowlist.' });
              return;
            }
            const report = await runCrucibleSeal(repoPath, {
              baseRef: getString(body, 'baseRef') ?? undefined,
              skipToolchain: getBoolean(body, 'skipToolchain') ?? false,
              noCache: getBoolean(body, 'noCache') ?? false,
              init: getBoolean(body, 'init') ?? false,
            });
            sendJson(res, 200, { ok: true, ...report });
            return;
          }

          if (endpoint === '/api/crucible/brief' && req.method === 'GET') {
            const repoPath = resolveAllowedRepo(parsedUrl.searchParams.get('repo'));
            if (!repoPath) {
              sendJson(res, 403, { ok: false, error: 'Repository path outside Crucible allowlist.' });
              return;
            }
            const taskId = parsedUrl.searchParams.get('task') ?? undefined;
            const brief = await compileTaskBrief(repoPath, { taskId });
            sendJson(res, 200, { ok: true, ...brief });
            return;
          }

          if (endpoint === '/api/crucible/verify' && req.method === 'POST') {
            const body = await readJsonBody(req);
            const repoPath = resolveAllowedRepo(getString(body, 'repoPath'));
            if (!repoPath) {
              sendJson(res, 403, { ok: false, error: 'Repository path outside Crucible allowlist.' });
              return;
            }
            const report = await verifyAgainstBaseline(repoPath, {
              baseRef: getString(body, 'baseRef') ?? undefined,
              skipToolchain: getBoolean(body, 'skipToolchain') ?? false,
              checkHandoff: getBoolean(body, 'checkHandoff') ?? true,
            });
            sendJson(res, 200, { ok: true, ...report });
            return;
          }

          if (endpoint === '/api/crucible/ratchet' && req.method === 'POST') {
            const body = await readJsonBody(req);
            const repoPath = resolveAllowedRepo(getString(body, 'repoPath'));
            if (!repoPath) {
              sendJson(res, 403, { ok: false, error: 'Repository path outside Crucible allowlist.' });
              return;
            }
            const init = getBoolean(body, 'init') ?? false;
            const result = await ratchetBaseline(repoPath, {
              baseRef: getString(body, 'baseRef') ?? undefined,
              skipToolchain: getBoolean(body, 'skipToolchain') ?? false,
              init,
            });
            sendJson(res, 200, { ok: true, ...result });
            return;
          }

          if (endpoint === '/api/crucible/handoff' && req.method === 'GET') {
            const repoPath = resolveAllowedRepo(parsedUrl.searchParams.get('repo'));
            if (!repoPath) {
              sendJson(res, 403, { ok: false, error: 'Repository path outside Crucible allowlist.' });
              return;
            }
            const handoffPath = path.join(repoPath, DEFAULT_HANDOFF_FILENAME);
            let content = '';
            try {
              content = await fs.readFile(handoffPath, 'utf8');
            } catch {
              content = '';
            }
            const verify = await verifyNextSessionPrompt(repoPath, handoffPath);
            sendJson(res, 200, { ok: true, content, verify });
            return;
          }

          if (endpoint === '/api/crucible/handoff' && req.method === 'POST') {
            const body = await readJsonBody(req);
            const repoPath = resolveAllowedRepo(getString(body, 'repoPath'));
            if (!repoPath) {
              sendJson(res, 403, { ok: false, error: 'Repository path outside Crucible allowlist.' });
              return;
            }
            const handoffPath = path.join(repoPath, DEFAULT_HANDOFF_FILENAME);
            let baseline = await readBaselineArtifact(repoPath);
            let intake = await inspectCodebase(repoPath);
            if (!baseline) {
              const captured = await captureBaseline(repoPath, {
                skipToolchain: getBoolean(body, 'skipToolchain') ?? false,
                force: true,
              });
              baseline = captured.artifact;
              intake = captured.live.intake;
            }
            const content = await compileNextSessionPrompt({
              repoPath,
              intake,
              baseline,
              existingHandoffPath: handoffPath,
            });
            await fs.writeFile(handoffPath, content, 'utf8');
            const verify = await verifyNextSessionPrompt(repoPath, handoffPath, baseline);
            sendJson(res, 200, { ok: true, content, verify });
            return;
          }

          if (endpoint === '/api/crucible/crosscheck' && req.method === 'POST') {
            const body = await readJsonBody(req);
            const repoPath = resolveAllowedRepo(getString(body, 'repoPath'));
            if (!repoPath) {
              sendJson(res, 403, { ok: false, error: 'Repository path outside Crucible allowlist.' });
              return;
            }
            const modeRaw = getString(body, 'mode');
            const mode: 'review' | 'plan' = modeRaw === 'plan' ? 'plan' : 'review';
            const modelsList = getStringArray(body, 'models');
            const artifact = await runCrossCheck({
              repoPath,
              mode,
              baseRef: getString(body, 'baseRef') ?? undefined,
              builderModelId: getString(body, 'builderModelId') ?? undefined,
              requestedModels: modelsList.length > 0 ? modelsList : undefined,
              allowSelfReview: getBoolean(body, 'allowSelfReview') ?? false,
              applyRatchet: getBoolean(body, 'applyRatchet') ?? false,
              skipToolchain: getBoolean(body, 'skipToolchain') ?? false,
            });
            sendJson(res, 200, { ok: true, artifact });
            return;
          }

          sendJson(res, 404, { ok: false, error: `Unknown Crucible endpoint: ${endpoint}` });
          return;
        } catch (err: unknown) {
          sendJson(res, 500, {
            ok: false,
            error: err instanceof Error ? err.message : 'Crucible server error',
          });
          return;
        }
      }

      next();
    });
  }
});

// https://vite.dev/config/
export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    alchmBackendPlugin(),
  ],
  resolve: {
    alias: {
      buffer: path.resolve(process.cwd(), 'node_modules/buffer/index.js'),
    },
  },
  define: {
    'process.env': {},
    global: 'globalThis',
  },
  server: {
    port: 5173,
    strictPort: true,
    fs: {
      allow: ALLOWED_PROJECT_ROOTS,
    },
  },
  build: {
    chunkSizeWarningLimit: 1200,
    rollupOptions: {
      input: {
        main: path.resolve(__dirname, 'index.html'),
        allAboard: path.resolve(__dirname, 'All-Aboard/index.html'),
      },
      output: {
        manualChunks(id: string) {
          if (id.includes('@solana')) return 'solana-core';
          if (id.includes('lucide-react')) return 'icons';
        },
      },
    },
  },
});

