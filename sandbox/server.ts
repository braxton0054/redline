import express from 'express';
import type { Request, Response, NextFunction } from 'express';
import { execFile, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const PORT = Number(process.env.SANDBOX_PORT || 4100);
const SANDBOX_SECRET = process.env.SANDBOX_SECRET || '';
const OPENCODE_PORT = Number(process.env.OPENCODE_PORT || 4096);
const OPENCODE_HOSTNAME = process.env.OPENCODE_HOSTNAME || '127.0.0.1';
const OPENCODE_BASE_URL = `http://${OPENCODE_HOSTNAME}:${OPENCODE_PORT}`;
const OPENCODE_SERVER_USERNAME = process.env.OPENCODE_SERVER_USERNAME || 'opencode';
const OPENCODE_SERVER_PASSWORD = process.env.OPENCODE_SERVER_PASSWORD || '';
const WORKSPACE_DIR = path.resolve(process.env.WORKSPACE_DIR || '/workspace');
const XDG_CONFIG_HOME = path.resolve(
  process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config')
);
const XDG_DATA_HOME = path.resolve(
  process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share')
);
const OPENCODE_CONFIG_DIR = path.resolve(
  process.env.OPENCODE_CONFIG_DIR || path.join(XDG_CONFIG_HOME, 'opencode')
);
const OPENCODE_DATA_DIR = path.join(XDG_DATA_HOME, 'opencode');
const OPENCODE_CONFIG_FILE = path.join(OPENCODE_CONFIG_DIR, 'opencode.json');
const OPENCODE_INSTRUCTIONS_FILE = path.join(OPENCODE_CONFIG_DIR, 'AGENTS.md');
const OPENCODE_SKILLS_DIR = path.join(OPENCODE_CONFIG_DIR, 'skills');
const OPENCODE_PLUGINS_DIR = path.join(OPENCODE_CONFIG_DIR, 'plugins');
const OPENCODE_BACKUPS_DIR = path.join(OPENCODE_CONFIG_DIR, '.redline-backups');

const GEMINI_HOME_DIR = path.resolve(path.join(os.homedir(), '.gemini'));
const AGY_CONFIG_DIR = path.resolve(
  process.env.AGY_CONFIG_DIR || path.join(GEMINI_HOME_DIR, 'antigravity-cli')
);
const AGY_SETTINGS_FILE = path.join(AGY_CONFIG_DIR, 'settings.json');
const AGY_INSTRUCTIONS_FILE = path.join(GEMINI_HOME_DIR, 'GEMINI.md');
const AGY_SKILLS_DIR = path.join(GEMINI_HOME_DIR, 'config', 'skills');
const AGY_PLUGINS_DIR = path.join(GEMINI_HOME_DIR, 'config', 'plugins');
const AGY_BACKUPS_DIR = path.join(GEMINI_HOME_DIR, '.redline-backups');

const AGY_TIMEOUT_SECONDS = Math.max(30, Math.min(900, Number(process.env.AGY_TIMEOUT_SECONDS || 300)));
const PTY_RUNNER = path.resolve('/opt/redline-sandbox/pty_run.py');
const GH_CONFIG_DIR = path.resolve(path.join(XDG_CONFIG_HOME, 'gh'));
const WORKTREES_ROOT = path.resolve(path.join(WORKSPACE_DIR, '.redline-worktrees'));

const DEV_SERVER_PORT_START = Math.max(1025, Number(process.env.DEV_SERVER_PORT_START || 5173));
const DEV_SERVER_PORT_END = Math.max(
  DEV_SERVER_PORT_START + 1,
  Math.min(65530, Number(process.env.DEV_SERVER_PORT_END || 5273))
);
const DEV_SERVER_LOG_MAX_LINES = 500;
const DEV_SERVER_LOG_MAX_BYTES = 256 * 1024;
const PREVIEW_COOKIE_NAMES = new Set(['redline_session', 'redline_preview_session']);

const PROJECT_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,62}$/;
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

const PROVIDER_ENV_VARS: Record<string, string> = {
  anthropic: 'ANTHROPIC_API_KEY',
  openai: 'OPENAI_API_KEY',
  google: 'GEMINI_API_KEY',
  gemini: 'GEMINI_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
  groq: 'GROQ_API_KEY',
  mistral: 'MISTRAL_API_KEY',
  xai: 'XAI_API_KEY',
  deepseek: 'DEEPSEEK_API_KEY',
};

if (SANDBOX_SECRET.length < 16) {
  console.error('[redline-sandbox] SANDBOX_SECRET must be set and at least 16 characters long.');
  process.exit(1);
}

// Runtime provider keys pushed from redline-app (kept in memory only; never logged).
const runtimeProviderEnv: Record<string, string> = {};

let opencodeProc: ChildProcess | null = null;
let opencodeRunning = false;
let opencodeLastError: string | null = null;
let opencodeStartedAt: string | null = null;
let opencodeRestartCount = 0;
let shuttingDown = false;
let restartTimer: NodeJS.Timeout | null = null;

// Active agy print-mode runs (keyed by runId for abort/Stop support).
const activeAgyRuns = new Map<string, ChildProcess>();

// Active interactive agy login PTY session.
interface AgyLoginState {
  proc: ChildProcess | null;
  status: 'idle' | 'starting' | 'waiting_for_code' | 'verifying' | 'succeeded' | 'error';
  authUrl: string | null;
  outputBuffer: string;
  error: string | null;
  startedAt: string | null;
}

const agyLogin: AgyLoginState = {
  proc: null,
  status: 'idle',
  authUrl: null,
  outputBuffer: '',
  error: null,
  startedAt: null,
};

type DevServerStatus = 'starting' | 'running' | 'stopped' | 'error';

interface DevServerLogEntry {
  seq: number;
  stream: 'stdout' | 'stderr' | 'system';
  text: string;
  timestamp: string;
}

interface DevServerRecord {
  project: string;
  status: DevServerStatus;
  port: number;
  pid: number | null;
  command: string;
  detectedFramework: string;
  allowedHosts: string[];
  startedAt: string;
  stoppedAt: string | null;
  exitCode: number | null;
  error: string | null;
  logs: DevServerLogEntry[];
  logBytes: number;
  nextSeq: number;
  proc: ChildProcess | null;
  probeTimer: NodeJS.Timeout | null;
  stdoutRemainder: string;
  stderrRemainder: string;
}

const devServers = new Map<string, DevServerRecord>();

function normalizeHostName(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  try {
    if (trimmed.includes('://')) {
      return new URL(trimmed).hostname.toLowerCase();
    }
    return trimmed.replace(/\/.*$/, '').replace(/:\d+$/, '').trim() || null;
  } catch {
    return null;
  }
}

const PREVIEW_DOMAIN_HOST = normalizeHostName(process.env.PREVIEW_DOMAIN);

function getDevServerAllowedHosts(): string[] {
  const hosts = new Set<string>(['localhost', '127.0.0.1']);
  if (PREVIEW_DOMAIN_HOST) {
    hosts.add(PREVIEW_DOMAIN_HOST);
  }
  const extra = process.env.DEV_SERVER_ALLOWED_HOSTS || '';
  for (const part of extra.split(',')) {
    const normalized = normalizeHostName(part);
    if (normalized) hosts.add(normalized);
  }
  return Array.from(hosts);
}

function summarizeDevServer(record: DevServerRecord) {
  return {
    project: record.project,
    status: record.status,
    port: record.port,
    pid: record.pid,
    command: record.command,
    detectedFramework: record.detectedFramework,
    allowedHosts: record.allowedHosts,
    startedAt: record.startedAt,
    stoppedAt: record.stoppedAt,
    exitCode: record.exitCode,
    error: record.error,
    logCount: record.logs.length,
  };
}

function appendDevServerLog(
  record: DevServerRecord,
  stream: 'stdout' | 'stderr' | 'system',
  text: string
): void {
  const clean = text.replace(/\r/g, '').slice(0, 4000);
  if (!clean) return;
  const entry: DevServerLogEntry = {
    seq: record.nextSeq++,
    stream,
    text: clean,
    timestamp: new Date().toISOString(),
  };
  record.logs.push(entry);
  record.logBytes += Buffer.byteLength(clean, 'utf8');
  while (
    record.logs.length > DEV_SERVER_LOG_MAX_LINES ||
    (record.logBytes > DEV_SERVER_LOG_MAX_BYTES && record.logs.length > 1)
  ) {
    const removed = record.logs.shift();
    if (removed) {
      record.logBytes -= Buffer.byteLength(removed.text, 'utf8');
    }
  }
}

function consumeChunkIntoLogs(
  record: DevServerRecord,
  stream: 'stdout' | 'stderr',
  chunk: Buffer | string
): void {
  const text = (stream === 'stdout' ? record.stdoutRemainder : record.stderrRemainder) + chunk.toString('utf8');
  const lines = text.split(/\r?\n/);
  const remainder = lines.pop() ?? '';
  if (stream === 'stdout') record.stdoutRemainder = remainder.slice(0, 4000);
  else record.stderrRemainder = remainder.slice(0, 4000);
  for (const line of lines) {
    appendDevServerLog(record, stream, line);
  }
}

function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const tester = net.createServer();
    tester.once('error', () => resolve(false));
    tester.once('listening', () => {
      tester.close(() => resolve(true));
    });
    tester.listen(port, '0.0.0.0');
  });
}

function probeLocalPort(port: number, timeoutMs = 450): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

async function allocateDevServerPort(preferredPort?: number): Promise<number> {
  const inUse = new Set<number>();
  for (const rec of devServers.values()) {
    if (rec.status === 'starting' || rec.status === 'running') {
      inUse.add(rec.port);
    }
  }
  if (
    preferredPort &&
    preferredPort >= DEV_SERVER_PORT_START &&
    preferredPort <= DEV_SERVER_PORT_END &&
    !inUse.has(preferredPort) &&
    (await isPortFree(preferredPort))
  ) {
    return preferredPort;
  }
  for (let port = DEV_SERVER_PORT_START; port <= DEV_SERVER_PORT_END; port++) {
    if (inUse.has(port)) continue;
    if (await isPortFree(port)) return port;
  }
  throw new Error(
    `No free dev server port available in range ${DEV_SERVER_PORT_START}-${DEV_SERVER_PORT_END}.`
  );
}

async function fileExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath, fsConstants.R_OK);
    return true;
  } catch {
    return false;
  }
}

async function detectDevServerCommand(
  projectDir: string,
  port: number
): Promise<{ command: string | null; framework: string }> {
  const pkgPath = path.join(projectDir, 'package.json');
  if (await fileExists(pkgPath)) {
    try {
      const raw = await fs.readFile(pkgPath, 'utf8');
      const pkg = JSON.parse(raw) as {
        scripts?: Record<string, string>;
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      const scripts = pkg.scripts || {};
      const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
      const hasPnpm = await fileExists(path.join(projectDir, 'pnpm-lock.yaml'));
      const hasYarn = await fileExists(path.join(projectDir, 'yarn.lock'));
      const hasBun =
        (await fileExists(path.join(projectDir, 'bun.lockb'))) ||
        (await fileExists(path.join(projectDir, 'bun.lock')));

      const runner = hasPnpm ? 'pnpm' : hasYarn ? 'yarn' : hasBun ? 'bun' : 'npm';
      const runScript = (scriptName: string, extraArgs: string): string => {
        if (!extraArgs) return `${runner} run ${scriptName}`;
        if (runner === 'npm' || runner === 'bun') {
          return `${runner} run ${scriptName} -- ${extraArgs}`;
        }
        return `${runner} run ${scriptName} ${extraArgs}`;
      };

      const devScript = typeof scripts.dev === 'string' ? scripts.dev : '';
      const startScript = typeof scripts.start === 'string' ? scripts.start : '';

      if (devScript) {
        if (/\bvite\b/.test(devScript) || ('vite' in deps && !/\b(next|astro|nuxt|webpack)\b/.test(devScript))) {
          const args: string[] = [];
          if (!/--host\b|-H\b/.test(devScript)) args.push('--host', '0.0.0.0');
          if (!/--port\b|-p\b/.test(devScript)) args.push('--port', String(port), '--strictPort');
          return { command: runScript('dev', args.join(' ')), framework: 'vite' };
        }
        if (/\bnext\s+dev\b/.test(devScript) || 'next' in deps) {
          const args: string[] = [];
          if (!/--hostname\b|-H\b/.test(devScript)) args.push('-H', '0.0.0.0');
          if (!/--port\b|-p\b/.test(devScript)) args.push('-p', String(port));
          return { command: runScript('dev', args.join(' ')), framework: 'nextjs' };
        }
        if (/\bastro\s+dev\b/.test(devScript) || 'astro' in deps) {
          const args: string[] = [];
          if (!/--host\b/.test(devScript)) args.push('--host', '0.0.0.0');
          if (!/--port\b/.test(devScript)) args.push('--port', String(port));
          return { command: runScript('dev', args.join(' ')), framework: 'astro' };
        }
        if (/\bnuxt\s+dev\b/.test(devScript) || 'nuxt' in deps) {
          const args: string[] = [];
          if (!/--host\b/.test(devScript)) args.push('--host', '0.0.0.0');
          if (!/--port\b|-p\b/.test(devScript)) args.push('--port', String(port));
          return { command: runScript('dev', args.join(' ')), framework: 'nuxt' };
        }
        return { command: runScript('dev', ''), framework: 'node' };
      }

      if (startScript) {
        return { command: runScript('start', ''), framework: 'node' };
      }
    } catch {
      // Fall through to static check
    }
  }

  if (await fileExists(path.join(projectDir, 'index.html'))) {
    return {
      command: `python3 -m http.server ${port} --bind 0.0.0.0`,
      framework: 'static-html',
    };
  }

  return { command: null, framework: 'unknown' };
}

function buildDevServerEnv(port: number, allowedHosts: string[]): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  // Never leak Redline secrets or coding agent provider API keys to untrusted project code.
  const stripped = [
    'SANDBOX_SECRET',
    'OPENCODE_SERVER_PASSWORD',
    'OPENCODE_SERVER_USERNAME',
    'SETTINGS_ENCRYPTION_KEY',
    'REDLINE_ADMIN_PASSWORD',
    'ANTHROPIC_API_KEY',
    'OPENAI_API_KEY',
    'GEMINI_API_KEY',
    'OPENROUTER_API_KEY',
    'GROQ_API_KEY',
    'MISTRAL_API_KEY',
    'XAI_API_KEY',
    'DEEPSEEK_API_KEY',
    'GH_TOKEN',
    'GITHUB_TOKEN',
  ];
  for (const key of stripped) {
    delete env[key];
  }
  const hostsCsv = allowedHosts.join(',');
  env.HOST = '0.0.0.0';
  env.HOSTNAME = '0.0.0.0';
  env.BIND_HOST = '0.0.0.0';
  env.PORT = String(port);
  env.BROWSER = 'none';
  env.NO_COLOR = '1';
  env.FORCE_COLOR = '0';
  env.__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS = hostsCsv;
  env.VITE_ALLOWED_HOSTS = hostsCsv;
  env.DANGEROUSLY_DISABLE_HOST_CHECK = 'true';
  return env;
}

function sanitizeUpstreamCookieHeader(rawCookie: string | undefined): string | undefined {
  if (!rawCookie) return undefined;
  const kept: string[] = [];
  for (const pair of rawCookie.split(';')) {
    const idx = pair.indexOf('=');
    const name = (idx === -1 ? pair : pair.slice(0, idx)).trim();
    if (!name || PREVIEW_COOKIE_NAMES.has(name)) continue;
    kept.push(pair.trim());
  }
  return kept.length > 0 ? kept.join('; ') : undefined;
}

function buildProxiedHeaders(
  incoming: http.IncomingHttpHeaders,
  options: { isUpgrade?: boolean } = {}
): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(incoming)) {
    const lower = key.toLowerCase();
    if (
      lower === 'x-sandbox-secret' ||
      lower === 'x-preview-project' ||
      lower === 'cookie' ||
      lower === 'proxy-authorization' ||
      lower === 'keep-alive' ||
      lower === 'transfer-encoding' ||
      lower === 'te' ||
      lower === 'trailer'
    ) {
      continue;
    }
    if (!options.isUpgrade && (lower === 'connection' || lower === 'upgrade')) {
      continue;
    }
    if (value !== undefined) {
      out[key] = value;
    }
  }
  const cleanedCookie = sanitizeUpstreamCookieHeader(
    typeof incoming.cookie === 'string' ? incoming.cookie : undefined
  );
  if (cleanedCookie) {
    out.cookie = cleanedCookie;
  }
  if (options.isUpgrade) {
    out.connection = 'Upgrade';
    if (incoming.upgrade) {
      out.upgrade = incoming.upgrade;
    }
  }
  return out;
}

async function stopDevServer(project: string): Promise<DevServerRecord | null> {
  const record = devServers.get(project);
  if (!record) return null;
  if (record.probeTimer) {
    clearInterval(record.probeTimer);
    record.probeTimer = null;
  }
  const proc = record.proc;
  if (proc && proc.pid && proc.exitCode === null && !proc.killed) {
    appendDevServerLog(record, 'system', `Stopping dev server (PID ${proc.pid})...`);
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const killTimer = setTimeout(() => {
        try {
          process.kill(-proc.pid!, 'SIGKILL');
        } catch {
          try {
            proc.kill('SIGKILL');
          } catch {
            // already gone
          }
        }
        done();
      }, 4000);
      proc.once('exit', () => {
        clearTimeout(killTimer);
        done();
      });
      try {
        process.kill(-proc.pid!, 'SIGTERM');
      } catch {
        try {
          proc.kill('SIGTERM');
        } catch {
          clearTimeout(killTimer);
          done();
        }
      }
    });
  }
  record.proc = null;
  record.status = 'stopped';
  record.stoppedAt = new Date().toISOString();
  return record;
}

async function startDevServer(
  project: string,
  projectDir: string,
  customCommand?: string
): Promise<DevServerRecord> {
  const existing = devServers.get(project);
  if (existing && (existing.status === 'starting' || existing.status === 'running')) {
    await stopDevServer(project);
  }

  const port = await allocateDevServerPort(existing?.port);
  const detected = await detectDevServerCommand(projectDir, port);
  const command = customCommand?.trim() || detected.command;
  if (!command) {
    throw new Error(
      'Could not auto-detect a dev server command for this project. Add a "dev" script in package.json or provide a custom start command.'
    );
  }
  if (command.length > 512) {
    throw new Error('Start command is too long (max 512 characters).');
  }

  const allowedHosts = getDevServerAllowedHosts();
  const record: DevServerRecord = {
    project,
    status: 'starting',
    port,
    pid: null,
    command,
    detectedFramework: customCommand?.trim() ? 'custom' : detected.framework,
    allowedHosts,
    startedAt: new Date().toISOString(),
    stoppedAt: null,
    exitCode: null,
    error: null,
    logs: [],
    logBytes: 0,
    nextSeq: 1,
    proc: null,
    probeTimer: null,
    stdoutRemainder: '',
    stderrRemainder: '',
  };

  devServers.set(project, record);
  appendDevServerLog(
    record,
    'system',
    `Starting "${command}" on 0.0.0.0:${port} (allowedHosts: ${allowedHosts.join(', ')})`
  );

  const proc = spawn('sh', ['-c', command], {
    cwd: projectDir,
    env: buildDevServerEnv(port, allowedHosts),
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  record.proc = proc;
  record.pid = proc.pid ?? null;

  proc.stdout?.on('data', (chunk: Buffer) => consumeChunkIntoLogs(record, 'stdout', chunk));
  proc.stderr?.on('data', (chunk: Buffer) => consumeChunkIntoLogs(record, 'stderr', chunk));

  proc.once('error', (err) => {
    if (record.probeTimer) {
      clearInterval(record.probeTimer);
      record.probeTimer = null;
    }
    record.status = 'error';
    record.error = err.message.slice(0, 240);
    record.stoppedAt = new Date().toISOString();
    appendDevServerLog(record, 'system', `Process error: ${record.error}`);
  });

  proc.once('exit', (code, signal) => {
    if (record.stdoutRemainder) {
      appendDevServerLog(record, 'stdout', record.stdoutRemainder);
      record.stdoutRemainder = '';
    }
    if (record.stderrRemainder) {
      appendDevServerLog(record, 'stderr', record.stderrRemainder);
      record.stderrRemainder = '';
    }
    if (record.probeTimer) {
      clearInterval(record.probeTimer);
      record.probeTimer = null;
    }
    record.proc = null;
    record.exitCode = code;
    record.stoppedAt = new Date().toISOString();
    if (record.status !== 'stopped') {
      record.status = code === 0 ? 'stopped' : 'error';
      if (code !== 0 && !record.error) {
        record.error = signal ? `Exited due to signal ${signal}.` : `Exited with code ${code ?? 'unknown'}.`;
      }
    }
    appendDevServerLog(
      record,
      'system',
      `Dev server exited (code=${code ?? 'null'}${signal ? `, signal=${signal}` : ''}).`
    );
  });

  // Poll TCP port until ready so status flips from starting -> running promptly.
  record.probeTimer = setInterval(() => {
    if (record.status !== 'starting' || !record.proc) {
      if (record.probeTimer) {
        clearInterval(record.probeTimer);
        record.probeTimer = null;
      }
      return;
    }
    void probeLocalPort(record.port).then((open) => {
      if (open && record.status === 'starting') {
        record.status = 'running';
        appendDevServerLog(record, 'system', `Listening on 0.0.0.0:${record.port} (ready for preview).`);
        if (record.probeTimer) {
          clearInterval(record.probeTimer);
          record.probeTimer = null;
        }
      }
    });
  }, 400);

  // Quick initial readiness check (up to ~1.2s) before responding.
  for (let i = 0; i < 3; i++) {
    await new Promise((resolve) => setTimeout(resolve, 350));
    if (record.status !== 'starting') break;
    if (await probeLocalPort(record.port)) {
      record.status = 'running';
      appendDevServerLog(record, 'system', `Listening on 0.0.0.0:${record.port} (ready for preview).`);
      if (record.probeTimer) {
        clearInterval(record.probeTimer);
        record.probeTimer = null;
      }
      break;
    }
  }

  return record;
}

function handleSandboxPreviewHttpProxy(req: Request, res: Response): void {
  const project = typeof req.headers['x-preview-project'] === 'string' ? req.headers['x-preview-project'].trim() : '';
  if (!project || !PROJECT_NAME_PATTERN.test(project)) {
    res.status(400).json({ code: 'INVALID_PROJECT', error: 'Missing or invalid preview project header.' });
    return;
  }
  const entry = devServers.get(project);
  if (!entry || (entry.status !== 'running' && entry.status !== 'starting')) {
    res.status(502).send(
      `<!doctype html><html><head><meta charset="utf-8"><title>Dev server not running</title></head><body style="font-family:system-ui,sans-serif;padding:40px;color:#1F2937"><h1>Dev server not running</h1><p>Start the dev server for <code>${project.replace(/[^a-z0-9._-]/g, '')}</code> from Redline Projects or Preview.</p></body></html>`
    );
    return;
  }

  // Express strips the mount path from req.url so "/" or "/@vite/client" stays exact.
  const targetPath = req.url && req.url.startsWith('/') ? req.url : `/${req.url || ''}`;
  const upstreamReq = http.request(
    {
      hostname: '127.0.0.1',
      port: entry.port,
      path: targetPath,
      method: req.method,
      headers: buildProxiedHeaders(req.headers),
    },
    (upstreamRes) => {
      const responseHeaders: http.OutgoingHttpHeaders = {};
      for (const [k, v] of Object.entries(upstreamRes.headers)) {
        const lower = k.toLowerCase();
        // Never allow project code to overwrite Redline auth cookies or alter framing policy.
        if (
          lower === 'x-frame-options' ||
          lower === 'content-security-policy' ||
          lower === 'strict-transport-security'
        ) {
          continue;
        }
        if (lower === 'set-cookie' && Array.isArray(v)) {
          const filtered = v.filter(
            (c) =>
              !c.trim().toLowerCase().startsWith('redline_session=') &&
              !c.trim().toLowerCase().startsWith('redline_preview_session=')
          );
          if (filtered.length > 0) responseHeaders[k] = filtered;
          continue;
        }
        if (v !== undefined) responseHeaders[k] = v;
      }
      res.writeHead(upstreamRes.statusCode || 502, responseHeaders);
      upstreamRes.pipe(res);
    }
  );

  upstreamReq.setTimeout(60000, () => {
    upstreamReq.destroy(new Error('Upstream preview request timed out'));
  });

  upstreamReq.on('error', () => {
    if (!res.headersSent) {
      res.status(502).send(
        `<!doctype html><html><head><meta charset="utf-8"><title>Preview unavailable</title></head><body style="font-family:system-ui,sans-serif;padding:40px;color:#1F2937"><h1>Preview unavailable</h1><p>Could not reach the dev server on port ${entry.port}.</p></body></html>`
      );
    } else if (!res.writableEnded) {
      res.end();
    }
  });

  req.pipe(upstreamReq);
}

interface OpenApiSummary {
  reachable: boolean;
  checkedAt: string;
  openapiVersion: string | null;
  title: string | null;
  pathCount: number;
  endpoints: {
    listSessions: boolean;
    createSession: boolean;
    getMessages: boolean;
    promptAsync: boolean;
    promptSync: boolean;
    abortSession: boolean;
    eventStream: boolean;
    globalEventStream: boolean;
    setAuth: boolean;
    listProviders: boolean;
  };
  samplePaths: string[];
  error: string | null;
}

interface AgyPermissionsConfig {
  mode: 'plan' | 'accept-edits' | 'auto';
  allowShellInWorkspace: boolean;
  workspaceAllowRules: string[];
}

let cachedDocSummary: OpenApiSummary | null = null;

function timingSafeSecretMatch(provided: string, expected: string): boolean {
  const providedDigest = crypto.createHash('sha256').update(provided, 'utf8').digest();
  const expectedDigest = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(providedDigest, expectedDigest);
}

function requireSandboxSecret(req: Request, res: Response, next: NextFunction): void {
  if (!SANDBOX_SECRET || SANDBOX_SECRET.length < 16) {
    res.status(503).json({ code: 'SANDBOX_MISCONFIGURED', error: 'SANDBOX_SECRET must be at least 16 characters.' });
    return;
  }
  const provided = req.header('X-Sandbox-Secret') || '';
  if (!provided || !timingSafeSecretMatch(provided, SANDBOX_SECRET)) {
    res.status(401).json({ code: 'UNAUTHORIZED', error: 'Invalid or missing sandbox secret.' });
    return;
  }
  next();
}

function stripAnsi(input: string): string {
  return input
    .replace(/\u001B\][^\u0007]*(?:\u0007|\u001B\\)/g, '')
    .replace(/\u001B\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\r/g, '');
}

function opencodeAuthHeaders(extra: Record<string, string> = {}): Record<string, string> {
  const headers: Record<string, string> = { ...extra };
  if (OPENCODE_SERVER_PASSWORD) {
    const encoded = Buffer.from(
      `${OPENCODE_SERVER_USERNAME}:${OPENCODE_SERVER_PASSWORD}`,
      'utf8'
    ).toString('base64');
    headers.Authorization = `Basic ${encoded}`;
  }
  return headers;
}

function resolveSafeProjectDir(name: string): string | null {
  if (!PROJECT_NAME_PATTERN.test(name)) {
    return null;
  }
  if (name.includes('..') || name.includes('/') || name.includes('\\')) {
    return null;
  }
  const resolved = path.resolve(WORKSPACE_DIR, name);
  const boundary = WORKSPACE_DIR.endsWith(path.sep) ? WORKSPACE_DIR : `${WORKSPACE_DIR}${path.sep}`;
  if (!resolved.startsWith(boundary)) {
    return null;
  }
  return resolved;
}

function runCommand(
  binary: string,
  args: string[],
  timeoutOrOptions:
    | number
    | { cwd?: string; timeoutMs?: number; input?: string; env?: NodeJS.ProcessEnv } = 5000
): Promise<{ ok: boolean; code: number | null; stdout: string; stderr: string; notFound: boolean }> {
  const opts = typeof timeoutOrOptions === 'number' ? { timeoutMs: timeoutOrOptions } : timeoutOrOptions;
  const env =
    opts.env ??
    (typeof timeoutOrOptions === 'number'
      ? { ...process.env, ...runtimeProviderEnv }
      : {
          ...process.env,
          HOME: os.homedir(),
          XDG_CONFIG_HOME,
          GIT_TERMINAL_PROMPT: '0',
          NO_COLOR: '1',
        });

  return new Promise((resolve) => {
    const child = execFile(
      binary,
      args,
      {
        cwd: opts.cwd,
        timeout: opts.timeoutMs ?? 20000,
        maxBuffer: 4 * 1024 * 1024,
        env,
      },
      (err, stdout, stderr) => {
        if (err) {
          const errnoCode = (err as NodeJS.ErrnoException).code;
          const exitCode = typeof err.code === 'number' ? err.code : null;
          resolve({
            ok: false,
            code: exitCode,
            stdout: String(stdout || ''),
            stderr: String(stderr || err.message || ''),
            notFound: errnoCode === 'ENOENT',
          });
          return;
        }
        resolve({
          ok: true,
          code: 0,
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
          notFound: false,
        });
      }
    );
    if (opts.input !== undefined && child.stdin) {
      child.stdin.write(opts.input);
      child.stdin.end();
    }
  });
}

async function detectBinaryVersion(
  binary: string,
  args: string[] = ['--version']
): Promise<{ installed: boolean; version: string | null; error: string | null }> {
  const result = await runCommand(binary, args, 4000);
  if (result.notFound) {
    return { installed: false, version: null, error: 'Binary not found in PATH.' };
  }
  if (!result.ok) {
    return {
      installed: true,
      version: null,
      error: (result.stderr || 'Version check exited with error.').trim().slice(0, 160),
    };
  }
  const firstLine = (result.stdout || result.stderr).trim().split('\n')[0]?.trim() || null;
  return {
    installed: true,
    version: firstLine ? firstLine.slice(0, 120) : null,
    error: null,
  };
}

async function checkDirectory(dirPath: string): Promise<{
  path: string;
  exists: boolean;
  writable: boolean;
  entries: number | null;
}> {
  try {
    const stat = await fs.stat(dirPath);
    if (!stat.isDirectory()) {
      return { path: dirPath, exists: false, writable: false, entries: null };
    }
    let writable = false;
    try {
      await fs.access(dirPath, fsConstants.R_OK | fsConstants.W_OK);
      writable = true;
    } catch {
      writable = false;
    }
    const items = await fs.readdir(dirPath);
    return { path: dirPath, exists: true, writable, entries: items.length };
  } catch {
    return { path: dirPath, exists: false, writable: false, entries: null };
  }
}

async function listGeminiFiles(): Promise<Array<{ path: string; size: number; modifiedAt: string }>> {
  const found: Array<{ path: string; size: number; modifiedAt: string }> = [];
  const walk = async (dir: string, depth: number) => {
    if (depth > 2) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (found.length >= 40) break;
      const fullPath = path.join(dir, entry.name);
      const rel = path.relative(GEMINI_HOME_DIR, fullPath);
      try {
        const stat = await fs.lstat(fullPath);
        if (stat.isSymbolicLink()) continue;
        if (stat.isDirectory()) {
          await walk(fullPath, depth + 1);
        } else if (stat.isFile()) {
          found.push({
            path: rel,
            size: stat.size,
            modifiedAt: stat.mtime.toISOString(),
          });
        }
      } catch {
        continue;
      }
    }
  };
  await walk(GEMINI_HOME_DIR, 0);
  found.sort((a, b) => a.path.localeCompare(b.path));
  return found;
}

async function readAgyHelpFlags(): Promise<{
  checked: boolean;
  hasPrintFlag: boolean;
  hasStreamJson: boolean;
  hasConversationFlag: boolean;
  hasContinueFlag: boolean;
  hasModeFlag: boolean;
  hasNoBrowserFlag: boolean;
  hasLogoutSubcommand: boolean;
  excerpt: string;
}> {
  const helpRes = await runCommand('agy', ['--help'], 5000);
  const text = stripAnsi(`${helpRes.stdout}\n${helpRes.stderr}`);
  if (helpRes.notFound || !text.trim()) {
    return {
      checked: false,
      hasPrintFlag: false,
      hasStreamJson: false,
      hasConversationFlag: false,
      hasContinueFlag: false,
      hasModeFlag: false,
      hasNoBrowserFlag: false,
      hasLogoutSubcommand: false,
      excerpt: '',
    };
  }
  return {
    checked: true,
    hasPrintFlag: /(?:^|\s)(?:-p|--print)(?:\s|,|=|$)/m.test(text),
    hasStreamJson: /stream-json/.test(text),
    hasConversationFlag: /--conversation\b/.test(text),
    hasContinueFlag: /(?:^|\s)(?:-c|--continue)(?:\s|,|=|$)/m.test(text),
    hasModeFlag: /--mode\b/.test(text),
    hasNoBrowserFlag: /--no-browser\b/.test(text),
    hasLogoutSubcommand: /\blogout\b/.test(text),
    excerpt: text.slice(0, 1200),
  };
}

async function readAgyPermissions(): Promise<AgyPermissionsConfig> {
  try {
    const raw = await fs.readFile(AGY_SETTINGS_FILE, 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const perms =
      parsed.permissions && typeof parsed.permissions === 'object'
        ? (parsed.permissions as { allow?: unknown })
        : {};
    const allow = Array.isArray(perms.allow)
      ? perms.allow.filter((item): item is string => typeof item === 'string')
      : [];
    const modeRaw = parsed.mode;
    const mode: AgyPermissionsConfig['mode'] =
      modeRaw === 'plan' || modeRaw === 'accept-edits' || modeRaw === 'auto'
        ? modeRaw
        : 'accept-edits';
    return {
      mode,
      allowShellInWorkspace: allow.some((rule) => rule.startsWith('shell_command(')),
      workspaceAllowRules: allow,
    };
  } catch {
    return {
      mode: 'accept-edits',
      allowShellInWorkspace: false,
      workspaceAllowRules: ['read_file(/workspace/)', 'write_file(/workspace/)'],
    };
  }
}

async function writeAgyPermissions(
  mode: 'plan' | 'accept-edits' | 'auto',
  allowShellInWorkspace: boolean
): Promise<AgyPermissionsConfig> {
  await fs.mkdir(AGY_CONFIG_DIR, { recursive: true });
  let existing: Record<string, unknown> = {};
  try {
    const raw = await fs.readFile(AGY_SETTINGS_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      existing = parsed as Record<string, unknown>;
    }
  } catch {
    existing = {};
  }

  const workspaceAllowRules = ['read_file(/workspace/)', 'write_file(/workspace/)'];
  if (allowShellInWorkspace) {
    workspaceAllowRules.push('shell_command(*)');
  }

  const nextSettings: Record<string, unknown> = {
    ...existing,
    mode,
    permissions: {
      ...(existing.permissions && typeof existing.permissions === 'object'
        ? (existing.permissions as Record<string, unknown>)
        : {}),
      allow: workspaceAllowRules,
    },
  };

  await backupFileIfExists(AGY_SETTINGS_FILE, AGY_BACKUPS_DIR);
  await atomicWriteFile(AGY_SETTINGS_FILE, JSON.stringify(nextSettings, null, 2));

  return {
    mode,
    allowShellInWorkspace,
    workspaceAllowRules,
  };
}

async function getAgyStatus() {
  const [cli, loginStatus, geminiDir, configDir, files, helpFlags, permissions] = await Promise.all([
    detectBinaryVersion('agy'),
    runCommand('agy', ['login', '--status'], 5000),
    checkDirectory(GEMINI_HOME_DIR),
    checkDirectory(AGY_CONFIG_DIR),
    listGeminiFiles(),
    readAgyHelpFlags(),
    readAgyPermissions(),
  ]);

  const hasDbusSession = Boolean(process.env.DBUS_SESSION_BUS_ADDRESS);
  const tokenCandidates = files.filter((f) => /token|auth|cred|oauth/i.test(f.path));

  return {
    installed: cli.installed,
    version: cli.version,
    checkError: cli.error,
    signedIn: cli.installed && loginStatus.ok,
    statusExitCode: loginStatus.code,
    statusNote: cli.installed
      ? (stripAnsi(`${loginStatus.stdout} ${loginStatus.stderr}`).trim().slice(0, 220) || null)
      : 'agy binary is not installed in this container.',
    geminiDir,
    configDir,
    persistedFiles: files,
    tokenCandidates: tokenCandidates.map((f) => f.path),
    hasDbusSession,
    keyringWarning:
      !hasDbusSession && tokenCandidates.length === 0
        ? 'No system keyring (D-Bus) is present in this container. After signing in, verify a token file appears under ~/.gemini so login persists across restarts.'
        : null,
    helpFlags,
    permissions,
    loginFlow: {
      status: agyLogin.status,
      authUrl: agyLogin.authUrl,
      error: agyLogin.error,
      startedAt: agyLogin.startedAt,
    },
  };
}

function stopAgyLoginProcess(): void {
  const proc = agyLogin.proc;
  agyLogin.proc = null;
  if (proc) {
    try {
      proc.kill('SIGTERM');
    } catch {
      // Ignore
    }
  }
}

function extractAuthUrl(text: string): string | null {
  const clean = stripAnsi(text);
  const matches = clean.match(/https:\/\/[^\s"'<>]+/g);
  if (!matches) return null;
  for (const candidate of matches) {
    const trimmed = candidate.replace(/[.,);]+$/, '');
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'https:' && parsed.hostname.includes('google')) {
        return trimmed;
      }
    } catch {
      continue;
    }
  }
  for (const candidate of matches) {
    const trimmed = candidate.replace(/[.,);]+$/, '');
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'https:') {
        return trimmed;
      }
    } catch {
      continue;
    }
  }
  return null;
}

// --- GitHub CLI (gh) & Git Worktree Helpers ---
type WorktreeTarget = 'main' | 'opencode' | 'agy';

const AGENT_DEFAULT_BRANCHES: Record<'opencode' | 'agy', string> = {
  opencode: 'agent/opencode',
  agy: 'agent/agy',
};

interface GhLoginState {
  proc: ChildProcess | null;
  status: 'idle' | 'starting' | 'waiting_for_device' | 'succeeded' | 'error';
  userCode: string | null;
  verificationUrl: string | null;
  outputBuffer: string;
  sentEnter: boolean;
  error: string | null;
  startedAt: string | null;
}

const ghLogin: GhLoginState = {
  proc: null,
  status: 'idle',
  userCode: null,
  verificationUrl: null,
  outputBuffer: '',
  sentEnter: false,
  error: null,
  startedAt: null,
};

function stopGhLoginProcess(): void {
  if (ghLogin.proc) {
    try {
      ghLogin.proc.kill('SIGTERM');
    } catch {
      // Ignore
    }
    ghLogin.proc = null;
  }
}

async function getGitHubStatus() {
  const cli = await detectBinaryVersion('gh');
  const hasEnvToken = Boolean((process.env.GH_TOKEN || process.env.GITHUB_TOKEN || '').trim());
  let connected = false;
  let username: string | null = null;
  let scopes: string[] = [];
  let error: string | null = null;
  let gitHelperConfigured = false;
  let authSource: 'env_token' | 'hosts_file' | 'none' = 'none';

  if (cli.installed) {
    const statusRes = await runCommand('gh', ['auth', 'status', '--hostname', 'github.com'], {
      timeoutMs: 10000,
    });
    const combined = stripAnsi(`${statusRes.stdout}\n${statusRes.stderr}`);
    if (statusRes.ok || /Logged in to github\.com/i.test(combined)) {
      connected = true;
      const userMatch =
        combined.match(/account\s+([A-Za-z0-9-]+)\b/i) ||
        combined.match(/as\s+([A-Za-z0-9-]+)\b/i);
      username = userMatch ? userMatch[1] : null;
      const scopesMatch = combined.match(/Token scopes:\s*(.+)/i);
      if (scopesMatch) {
        scopes = scopesMatch[1]
          .split(',')
          .map((s) => s.replace(/['"`]/g, '').trim())
          .filter(Boolean);
      }
      authSource = hasEnvToken && /GH_TOKEN|GITHUB_TOKEN/i.test(combined) ? 'env_token' : 'hosts_file';
    } else if (/not logged into|no github/i.test(combined)) {
      connected = false;
      authSource = 'none';
    } else if (combined.trim()) {
      error = combined.trim().slice(0, 240);
    }

    const gitCredRes = await runCommand('git', ['config', '--global', '--get-all', 'credential.https://github.com.helper'], {
      timeoutMs: 5000,
    });
    gitHelperConfigured = gitCredRes.ok && gitCredRes.stdout.includes('gh');
  }

  return {
    installed: cli.installed,
    version: cli.version,
    connected,
    username,
    authSource,
    scopes,
    gitHelperConfigured,
    configPath: GH_CONFIG_DIR,
    error: cli.error || error,
    deviceFlow: {
      status: ghLogin.status,
      userCode: ghLogin.userCode,
      verificationUrl: ghLogin.verificationUrl,
      error: ghLogin.error,
      startedAt: ghLogin.startedAt,
    },
  };
}

function validateBranchName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 100) return null;
  if (
    trimmed.startsWith('-') ||
    trimmed.startsWith('/') ||
    trimmed.endsWith('/') ||
    trimmed.endsWith('.lock') ||
    trimmed.includes('..') ||
    trimmed.includes('//') ||
    trimmed.includes('@{') ||
    /[\s~^:?*[\\\x00-\x1f\x7f]/.test(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

function normalizeCloneUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 300 || trimmed.startsWith('-')) return null;

  // Support owner/repo shorthand cleanly.
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(trimmed)) {
    const repoPart = trimmed.endsWith('.git') ? trimmed : `${trimmed}.git`;
    return `https://github.com/${repoPart}`;
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    if (!parsed.pathname || parsed.pathname === '/') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function resolveProjectWorktreePath(project: string, target: WorktreeTarget): string | null {
  const mainDir = resolveSafeProjectDir(project);
  if (!mainDir) return null;
  if (target === 'main') return mainDir;
  const wtDir = path.resolve(path.join(WORKTREES_ROOT, project, target));
  const prefix = `${WORKTREES_ROOT}${path.sep}`;
  if (!wtDir.startsWith(prefix)) return null;
  return wtDir;
}

async function isGitRepo(dir: string): Promise<boolean> {
  const res = await runCommand('git', ['rev-parse', '--is-inside-work-tree'], { cwd: dir, timeoutMs: 5000 });
  return res.ok && res.stdout.trim() === 'true';
}

async function repoHasCommits(dir: string): Promise<boolean> {
  const res = await runCommand('git', ['rev-parse', '--verify', 'HEAD'], { cwd: dir, timeoutMs: 5000 });
  return res.ok;
}

async function ensureLocalGitIdentity(dir: string): Promise<void> {
  const nameRes = await runCommand('git', ['config', 'user.name'], { cwd: dir, timeoutMs: 4000 });
  if (!nameRes.ok || !nameRes.stdout.trim()) {
    await runCommand('git', ['config', 'user.name', 'Redline'], { cwd: dir, timeoutMs: 4000 });
  }
  const emailRes = await runCommand('git', ['config', 'user.email'], { cwd: dir, timeoutMs: 4000 });
  if (!emailRes.ok || !emailRes.stdout.trim()) {
    await runCommand('git', ['config', 'user.email', 'redline@localhost'], { cwd: dir, timeoutMs: 4000 });
  }
}

// Make a project git-ready for isolated agent worktrees. Existing files are captured in an
// initial snapshot commit when needed so Group editing works without a manual git setup step.
async function ensureProjectGitSnapshot(project: string): Promise<{ ok: boolean; error?: string }> {
  const mainDir = resolveSafeProjectDir(project);
  if (!mainDir) return { ok: false, error: 'Invalid project name.' };

  if (!(await isGitRepo(mainDir))) {
    const initRes = await runCommand('git', ['init', '-b', 'main'], { cwd: mainDir, timeoutMs: 8000 });
    if (!initRes.ok) {
      const fallback = await runCommand('git', ['init'], { cwd: mainDir, timeoutMs: 8000 });
      if (!fallback.ok) {
        return {
          ok: false,
          error: (fallback.stderr || fallback.stdout || 'git init failed.').trim().slice(0, 260),
        };
      }
    }
  }

  if (!(await repoHasCommits(mainDir))) {
    await ensureLocalGitIdentity(mainDir);
    const addRes = await runCommand('git', ['add', '-A'], { cwd: mainDir, timeoutMs: 15000 });
    if (!addRes.ok) {
      return {
        ok: false,
        error: (addRes.stderr || addRes.stdout || 'Could not stage initial project files.').trim().slice(0, 260),
      };
    }
    const commitRes = await runCommand('git', ['commit', '--allow-empty', '-m', 'Initial snapshot'], {
      cwd: mainDir,
      timeoutMs: 15000,
    });
    if (!commitRes.ok) {
      return {
        ok: false,
        error: (commitRes.stderr || commitRes.stdout || 'Could not create initial project commit.').trim().slice(0, 260),
      };
    }
  }

  return { ok: true };
}

async function ensureAgentWorktree(
  project: string,
  agent: 'opencode' | 'agy',
  requestedBranch?: string
): Promise<{ ok: boolean; path: string; branch: string; created: boolean; error?: string }> {
  const mainDir = resolveSafeProjectDir(project);
  const wtDir = resolveProjectWorktreePath(project, agent);
  const branch = validateBranchName(requestedBranch) || AGENT_DEFAULT_BRANCHES[agent];

  if (!mainDir || !wtDir) {
    return { ok: false, path: '', branch, created: false, error: 'Invalid project name.' };
  }
  if (!(await isGitRepo(mainDir))) {
    return { ok: false, path: mainDir, branch, created: false, error: 'Project is not a git repository yet.' };
  }
  if (!(await repoHasCommits(mainDir))) {
    return {
      ok: false,
      path: mainDir,
      branch,
      created: false,
      error: 'Repository needs an initial commit before agent worktrees can be created.',
    };
  }

  // If worktree directory already exists and is a valid git worktree, reuse it.
  if ((await fileExists(wtDir)) && (await isGitRepo(wtDir))) {
    const curBranch = await runCommand('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: wtDir,
      timeoutMs: 5000,
    });
    return {
      ok: true,
      path: wtDir,
      branch: curBranch.ok ? curBranch.stdout.trim() : branch,
      created: false,
    };
  }

  await fs.mkdir(path.dirname(wtDir), { recursive: true });
  await runCommand('git', ['worktree', 'prune'], { cwd: mainDir, timeoutMs: 8000 });

  // Check if branch already exists.
  const refCheck = await runCommand('git', ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], {
    cwd: mainDir,
    timeoutMs: 5000,
  });

  const args = refCheck.ok
    ? ['worktree', 'add', wtDir, branch]
    : ['worktree', 'add', '-b', branch, wtDir, 'HEAD'];

  const addRes = await runCommand('git', args, { cwd: mainDir, timeoutMs: 20000 });
  if (!addRes.ok) {
    return {
      ok: false,
      path: mainDir,
      branch,
      created: false,
      error: (addRes.stderr || addRes.stdout || 'Failed to create git worktree.').trim().slice(0, 300),
    };
  }

  return { ok: true, path: wtDir, branch, created: true };
}

async function resolveAgentWorkingDir(project: string, agent: 'opencode' | 'agy'): Promise<{
  cwd: string;
  branch: string | null;
  isWorktree: boolean;
}> {
  const mainDir = resolveSafeProjectDir(project);
  if (!mainDir) {
    throw new Error('Invalid project name.');
  }
  const ensured = await ensureAgentWorktree(project, agent);
  if (ensured.ok && ensured.path !== mainDir) {
    return { cwd: ensured.path, branch: ensured.branch, isWorktree: true };
  }
  return { cwd: mainDir, branch: null, isWorktree: false };
}

function parsePorcelainStatus(output: string): Array<{
  path: string;
  indexStatus: string;
  workTreeStatus: string;
  isConflict: boolean;
  isUntracked: boolean;
  isStaged: boolean;
}> {
  const files: Array<{
    path: string;
    indexStatus: string;
    workTreeStatus: string;
    isConflict: boolean;
    isUntracked: boolean;
    isStaged: boolean;
  }> = [];
  for (const line of output.split(/\r?\n/)) {
    if (line.length < 3) continue;
    const x = line[0];
    const y = line[1];
    const filePath = line.slice(3).trim();
    if (!filePath) continue;
    const isConflict =
      x === 'U' ||
      y === 'U' ||
      (x === 'A' && y === 'A') ||
      (x === 'D' && y === 'D');
    const isUntracked = x === '?' && y === '?';
    const isStaged = !isUntracked && x !== ' ' && !isConflict;
    files.push({
      path: filePath,
      indexStatus: x,
      workTreeStatus: y,
      isConflict,
      isUntracked,
      isStaged,
    });
  }
  return files;
}

async function getGitProjectStatus(project: string, activeWorktree: WorktreeTarget = 'main') {
  const mainDir = resolveSafeProjectDir(project);
  if (!mainDir) {
    throw new Error('Invalid project name.');
  }
  const repo = await isGitRepo(mainDir);
  if (!repo) {
    return {
      project,
      isRepo: false,
      hasCommits: false,
      branch: null,
      branches: [],
      worktrees: [],
      files: [],
      hasConflicts: false,
      conflicts: [],
      mergeInProgress: false,
      remotes: [],
      activeWorktree: 'main' as WorktreeTarget,
    };
  }

  const hasCommits = await repoHasCommits(mainDir);
  const workDir = resolveProjectWorktreePath(project, activeWorktree) || mainDir;
  const effectiveWorktree: WorktreeTarget = (await isGitRepo(workDir)) ? activeWorktree : 'main';
  const effectiveDir = effectiveWorktree === 'main' ? mainDir : workDir;

  const [branchRes, branchesRes, statusRes, remotesRes, mergeHeadExists] = await Promise.all([
    runCommand('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: mainDir, timeoutMs: 5000 }),
    runCommand(
      'git',
      ['for-each-ref', '--format=%(refname:short)|%(HEAD)|%(upstream:short)|%(upstream:track)', 'refs/heads'],
      { cwd: mainDir, timeoutMs: 8000 }
    ),
    runCommand('git', ['status', '--porcelain=v1'], { cwd: effectiveDir, timeoutMs: 8000 }),
    runCommand('git', ['remote', '-v'], { cwd: mainDir, timeoutMs: 5000 }),
    fileExists(path.join(effectiveDir, '.git', 'MERGE_HEAD')).then(async (yes) => {
      if (yes) return true;
      const mg = await runCommand('git', ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], {
        cwd: effectiveDir,
        timeoutMs: 4000,
      });
      return mg.ok && Boolean(mg.stdout.trim());
    }),
  ]);

  const branches = branchesRes.ok
    ? branchesRes.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => {
          const [name, headFlag, upstream, track] = line.split('|');
          const aheadMatch = track?.match(/ahead\s+(\d+)/);
          const behindMatch = track?.match(/behind\s+(\d+)/);
          return {
            name,
            isCurrent: headFlag === '*',
            upstream: upstream || null,
            ahead: aheadMatch ? Number(aheadMatch[1]) : 0,
            behind: behindMatch ? Number(behindMatch[1]) : 0,
          };
        })
    : [];

  const remoteMap = new Map<string, string>();
  if (remotesRes.ok) {
    for (const line of remotesRes.stdout.split(/\r?\n/)) {
      const m = line.match(/^(\S+)\s+(\S+)\s+\(fetch\)/);
      if (m) remoteMap.set(m[1], m[2]);
    }
  }

  const worktrees: Array<{
    target: WorktreeTarget;
    label: string;
    path: string;
    branch: string;
    exists: boolean;
    dirtyCount: number;
    conflictCount: number;
    headShort: string | null;
  }> = [];

  const targets: Array<{ target: WorktreeTarget; label: string; defaultBranch: string }> = [
    { target: 'main', label: 'Main repository', defaultBranch: branchRes.ok ? branchRes.stdout.trim() : 'main' },
    { target: 'opencode', label: 'OpenCode worktree', defaultBranch: AGENT_DEFAULT_BRANCHES.opencode },
    { target: 'agy', label: 'Antigravity worktree', defaultBranch: AGENT_DEFAULT_BRANCHES.agy },
  ];

  for (const t of targets) {
    const dir = resolveProjectWorktreePath(project, t.target)!;
    const exists = t.target === 'main' ? true : (await fileExists(dir)) && (await isGitRepo(dir));
    if (!exists) {
      worktrees.push({
        target: t.target,
        label: t.label,
        path: dir,
        branch: t.defaultBranch,
        exists: false,
        dirtyCount: 0,
        conflictCount: 0,
        headShort: null,
      });
      continue;
    }
    const [wtBranch, wtStatus, wtHead] = await Promise.all([
      runCommand('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: dir, timeoutMs: 4000 }),
      runCommand('git', ['status', '--porcelain=v1'], { cwd: dir, timeoutMs: 5000 }),
      runCommand('git', ['rev-parse', '--short', 'HEAD'], { cwd: dir, timeoutMs: 4000 }),
    ]);
    const wtFiles = wtStatus.ok ? parsePorcelainStatus(wtStatus.stdout) : [];
    worktrees.push({
      target: t.target,
      label: t.label,
      path: dir,
      branch: wtBranch.ok ? wtBranch.stdout.trim() : t.defaultBranch,
      exists: true,
      dirtyCount: wtFiles.length,
      conflictCount: wtFiles.filter((f) => f.isConflict).length,
      headShort: wtHead.ok ? wtHead.stdout.trim() : null,
    });
  }

  const files = statusRes.ok ? parsePorcelainStatus(statusRes.stdout) : [];
  const conflicts = files.filter((f) => f.isConflict).map((f) => f.path);

  return {
    project,
    isRepo: true,
    hasCommits,
    branch: branchRes.ok ? branchRes.stdout.trim() : null,
    branches,
    worktrees,
    files,
    hasConflicts: conflicts.length > 0,
    conflicts,
    mergeInProgress: mergeHeadExists,
    remotes: Array.from(remoteMap.entries()).map(([name, url]) => ({ name, url })),
    activeWorktree: effectiveWorktree,
  };
}

async function listProjects(): Promise<
  Array<{ name: string; path: string; modifiedAt: string; entryCount: number }>
> {
  await fs.mkdir(WORKSPACE_DIR, { recursive: true });
  const dirents = await fs.readdir(WORKSPACE_DIR, { withFileTypes: true });
  const projects: Array<{ name: string; path: string; modifiedAt: string; entryCount: number }> = [];

  for (const dirent of dirents) {
    if (!dirent.isDirectory() || dirent.name.startsWith('.')) {
      continue;
    }
    const dirPath = resolveSafeProjectDir(dirent.name);
    if (!dirPath) {
      continue;
    }
    try {
      const [stat, contents] = await Promise.all([fs.stat(dirPath), fs.readdir(dirPath)]);
      projects.push({
        name: dirent.name,
        path: dirPath,
        modifiedAt: stat.mtime.toISOString(),
        entryCount: contents.length,
      });
    } catch {
      continue;
    }
  }

  projects.sort((a, b) => a.name.localeCompare(b.name));
  return projects;
}

async function listProjectFiles(
  dirPath: string,
  baseDir: string,
  depth = 0,
  maxDepth = 2,
  maxEntries = 100
): Promise<Array<{ path: string; type: 'file' | 'dir'; size: number; modifiedAt: string }>> {
  const results: Array<{ path: string; type: 'file' | 'dir'; size: number; modifiedAt: string }> = [];
  if (depth > maxDepth) {
    return results;
  }

  let dirents;
  try {
    dirents = await fs.readdir(dirPath, { withFileTypes: true });
  } catch {
    return results;
  }

  dirents.sort((a, b) => {
    if (a.isDirectory() && !b.isDirectory()) return -1;
    if (!a.isDirectory() && b.isDirectory()) return 1;
    return a.name.localeCompare(b.name);
  });

  for (const entry of dirents) {
    if (results.length >= maxEntries) break;
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === '.venv') continue;
    const fullPath = path.join(dirPath, entry.name);
    const relativePath = path.relative(baseDir, fullPath);
    try {
      const stat = await fs.lstat(fullPath);
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        results.push({
          path: relativePath,
          type: 'dir',
          size: 0,
          modifiedAt: stat.mtime.toISOString(),
        });
        if (depth < maxDepth && results.length < maxEntries) {
          const children = await listProjectFiles(fullPath, baseDir, depth + 1, maxDepth, maxEntries - results.length);
          results.push(...children);
        }
      } else if (stat.isFile()) {
        results.push({
          path: relativePath,
          type: 'file',
          size: stat.size,
          modifiedAt: stat.mtime.toISOString(),
        });
      }
    } catch {
      continue;
    }
  }

  return results;
}

function summarizeOpenApiDoc(spec: Record<string, unknown>): OpenApiSummary {
  const rawPaths =
    spec.paths && typeof spec.paths === 'object' ? (spec.paths as Record<string, Record<string, unknown>>) : {};
  const pathKeys = Object.keys(rawPaths);

  const hasMethod = (candidates: string[], method: string): boolean => {
    return candidates.some((candidate) => {
      const entry = rawPaths[candidate];
      return Boolean(entry && typeof entry === 'object' && method in entry);
    });
  };

  const info = spec.info && typeof spec.info === 'object' ? (spec.info as Record<string, unknown>) : {};

  return {
    reachable: true,
    checkedAt: new Date().toISOString(),
    openapiVersion: typeof spec.openapi === 'string' ? spec.openapi : null,
    title: typeof info.title === 'string' ? info.title : null,
    pathCount: pathKeys.length,
    endpoints: {
      listSessions: hasMethod(['/session'], 'get'),
      createSession: hasMethod(['/session'], 'post'),
      getMessages: hasMethod(['/session/{id}/message', '/session/{sessionID}/message'], 'get'),
      promptAsync: hasMethod(['/session/{id}/prompt_async', '/session/{sessionID}/prompt_async'], 'post'),
      promptSync: hasMethod(['/session/{id}/message', '/session/{sessionID}/message'], 'post'),
      abortSession: hasMethod(['/session/{id}/abort', '/session/{sessionID}/abort'], 'post'),
      eventStream: hasMethod(['/event'], 'get'),
      globalEventStream: hasMethod(['/global/event'], 'get'),
      setAuth: hasMethod(['/auth/{id}', '/auth/{providerID}'], 'put'),
      listProviders: hasMethod(['/provider', '/config/providers'], 'get'),
    },
    samplePaths: pathKeys.slice(0, 24),
    error: null,
  };
}

async function fetchOpenApiDoc(): Promise<OpenApiSummary> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  try {
    const res = await fetch(`${OPENCODE_BASE_URL}/doc`, {
      headers: opencodeAuthHeaders({ Accept: 'application/json' }),
      signal: controller.signal,
    });
    if (!res.ok) {
      return {
        reachable: false,
        checkedAt: new Date().toISOString(),
        openapiVersion: null,
        title: null,
        pathCount: 0,
        endpoints: {
          listSessions: false,
          createSession: false,
          getMessages: false,
          promptAsync: false,
          promptSync: false,
          abortSession: false,
          eventStream: false,
          globalEventStream: false,
          setAuth: false,
          listProviders: false,
        },
        samplePaths: [],
        error: `GET /doc returned HTTP ${res.status}.`,
      };
    }
    const text = await res.text();
    try {
      const json = JSON.parse(text) as Record<string, unknown>;
      const summary = summarizeOpenApiDoc(json);
      cachedDocSummary = summary;
      return summary;
    } catch {
      return {
        reachable: true,
        checkedAt: new Date().toISOString(),
        openapiVersion: null,
        title: 'OpenCode /doc (non-JSON response)',
        pathCount: 0,
        endpoints: {
          listSessions: false,
          createSession: false,
          getMessages: false,
          promptAsync: false,
          promptSync: false,
          abortSession: false,
          eventStream: false,
          globalEventStream: false,
          setAuth: false,
          listProviders: false,
        },
        samplePaths: [],
        error: 'GET /doc did not return JSON OpenAPI schema.',
      };
    }
  } catch (error) {
    return {
      reachable: false,
      checkedAt: new Date().toISOString(),
      openapiVersion: null,
      title: null,
      pathCount: 0,
      endpoints: {
        listSessions: false,
        createSession: false,
        getMessages: false,
        promptAsync: false,
        promptSync: false,
        abortSession: false,
        eventStream: false,
        globalEventStream: false,
        setAuth: false,
        listProviders: false,
      },
      samplePaths: [],
      error: error instanceof Error ? error.message.slice(0, 180) : 'Could not reach opencode serve.',
    };
  } finally {
    clearTimeout(timer);
  }
}

async function waitForOpenCodeReady(maxWaitMs = 15000): Promise<boolean> {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${OPENCODE_BASE_URL}/doc`, {
        headers: opencodeAuthHeaders({ Accept: 'application/json' }),
        signal: AbortSignal.timeout(1500),
      });
      if (res.ok || res.status === 404) {
        return true;
      }
    } catch {
      // Wait and retry
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  return false;
}

function stopOpenCodeServer(): Promise<void> {
  if (restartTimer) {
    clearTimeout(restartTimer);
    restartTimer = null;
  }
  const proc = opencodeProc;
  if (!proc) {
    opencodeRunning = false;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const forceTimer = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {
        // Ignore
      }
      resolve();
    }, 4000);
    proc.once('exit', () => {
      clearTimeout(forceTimer);
      resolve();
    });
    try {
      proc.kill('SIGTERM');
    } catch {
      clearTimeout(forceTimer);
      resolve();
    }
  });
}

async function startOpenCodeServer(): Promise<void> {
  if (shuttingDown) return;
  if (!OPENCODE_SERVER_PASSWORD) {
    opencodeLastError = 'OPENCODE_SERVER_PASSWORD is not set.';
    opencodeRunning = false;
    return;
  }

  const check = await detectBinaryVersion('opencode');
  if (!check.installed) {
    opencodeLastError = 'opencode binary not found in PATH.';
    opencodeRunning = false;
    return;
  }

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...runtimeProviderEnv,
    OPENCODE_SERVER_PASSWORD,
    OPENCODE_SERVER_USERNAME,
    HOME: os.homedir(),
    XDG_CONFIG_HOME,
    XDG_DATA_HOME,
  };

  opencodeLastError = null;
  const proc = spawn(
    'opencode',
    ['serve', '--hostname', OPENCODE_HOSTNAME, '--port', String(OPENCODE_PORT)],
    {
      cwd: WORKSPACE_DIR,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  opencodeProc = proc;
  opencodeRunning = true;
  opencodeStartedAt = new Date().toISOString();

  proc.stdout?.on('data', (chunk: Buffer) => {
    const text = chunk.toString('utf8').trim();
    if (text) console.log(`[opencode] ${text.slice(0, 300)}`);
  });
  proc.stderr?.on('data', (chunk: Buffer) => {
    const text = chunk.toString('utf8').trim();
    if (text) console.error(`[opencode] ${text.slice(0, 300)}`);
  });
  proc.on('error', (err) => {
    opencodeRunning = false;
    opencodeLastError = err.message.slice(0, 180);
  });
  proc.on('exit', (code, signal) => {
    if (opencodeProc === proc) opencodeProc = null;
    opencodeRunning = false;
    if (!shuttingDown) {
      opencodeLastError = `opencode serve exited (code=${code ?? 'null'}, signal=${signal ?? 'null'}).`;
      opencodeRestartCount += 1;
      const delay = Math.min(30000, 1500 * Math.pow(1.5, Math.min(opencodeRestartCount, 6)));
      restartTimer = setTimeout(() => {
        void startOpenCodeServer();
      }, delay);
    }
  });

  const ready = await waitForOpenCodeReady(12000);
  if (ready) {
    opencodeRestartCount = 0;
    await fetchOpenApiDoc();
  }
}

async function restartOpenCodeServer(): Promise<void> {
  const prevShuttingDown = shuttingDown;
  shuttingDown = true;
  await stopOpenCodeServer();
  shuttingDown = prevShuttingDown;
  await startOpenCodeServer();
}

function writeSseEvent(res: Response, event: string, data: unknown): void {
  if (!res.writableEnded) {
    res.write(`event: ${event}\n`);
    res.write(`data: ${JSON.stringify(data)}\n\n`);
  }
}

function unwrapOpenCodeEvent(raw: Record<string, unknown>): {
  type: string;
  properties: Record<string, unknown>;
} | null {
  if (typeof raw.type === 'string') {
    return {
      type: raw.type,
      properties:
        raw.properties && typeof raw.properties === 'object'
          ? (raw.properties as Record<string, unknown>)
          : {},
    };
  }
  if (raw.payload && typeof raw.payload === 'object') {
    const payload = raw.payload as Record<string, unknown>;
    if (typeof payload.type === 'string') {
      return {
        type: payload.type,
        properties:
          payload.properties && typeof payload.properties === 'object'
            ? (payload.properties as Record<string, unknown>)
            : {},
      };
    }
  }
  return null;
}

const app = express();
app.disable('x-powered-by');
// Mount raw streaming preview HTTP proxy BEFORE express.json so POST/upload bodies stay intact.
app.use('/internal/preview-proxy', requireSandboxSecret, handleSandboxPreviewHttpProxy);
app.use(express.json({ limit: '256kb' }));

app.get('/internal/ping', (_req: Request, res: Response) => {
  res.json({ ok: true });
});

app.use('/internal', (_req: Request, res: Response, next: NextFunction) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  next();
});

app.use('/internal', requireSandboxSecret);

app.get('/internal/health', async (_req: Request, res: Response) => {
  const [
    workspaceCheck,
    opencodeConfigDir,
    opencodeDataDir,
    opencodeCli,
    agyCli,
    gitCli,
    ghCli,
    nodeCli,
    pythonCli,
    projects,
  ] = await Promise.all([
    checkDirectory(WORKSPACE_DIR),
    checkDirectory(OPENCODE_CONFIG_DIR),
    checkDirectory(OPENCODE_DATA_DIR),
    detectBinaryVersion('opencode'),
    detectBinaryVersion('agy'),
    detectBinaryVersion('git'),
    detectBinaryVersion('gh'),
    detectBinaryVersion('node'),
    detectBinaryVersion('python3'),
    listProjects().catch(() => []),
  ]);

  const doc = opencodeRunning ? await fetchOpenApiDoc() : cachedDocSummary;
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  const gid = typeof process.getgid === 'function' ? process.getgid() : null;

  res.json({
    status: 'ok',
    service: 'redline-sandbox',
    checkedAt: new Date().toISOString(),
    uptimeSeconds: Math.floor(process.uptime()),
    runtime: {
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      uid,
      gid,
      nonRoot: uid !== null ? uid !== 0 : null,
      memoryRssMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
      cpuCount: os.cpus().length,
    },
    workspace: {
      ...workspaceCheck,
      projectCount: projects.length,
    },
    tools: {
      opencode: opencodeCli,
      agy: agyCli,
      git: gitCli,
      gh: ghCli,
      node: nodeCli,
      python3: pythonCli,
    },
    opencodeServer: {
      running: opencodeRunning,
      passwordConfigured: Boolean(OPENCODE_SERVER_PASSWORD),
      startedAt: opencodeStartedAt,
      restartCount: opencodeRestartCount,
      lastError: opencodeLastError,
      configDir: opencodeConfigDir,
      dataDir: opencodeDataDir,
      docReachable: Boolean(doc?.reachable),
      openapiVersion: doc?.openapiVersion || null,
      pathCount: doc?.pathCount || 0,
    },
  });
});

// --- Google Antigravity CLI (agy) Endpoints ---
app.get('/internal/agy/status', async (_req: Request, res: Response) => {
  const status = await getAgyStatus();
  res.json(status);
});

app.get('/internal/agy/permissions', async (_req: Request, res: Response) => {
  const perms = await readAgyPermissions();
  res.json(perms);
});

app.put('/internal/agy/permissions', async (req: Request, res: Response) => {
  const modeRaw = req.body?.mode;
  const mode: AgyPermissionsConfig['mode'] =
    modeRaw === 'plan' || modeRaw === 'accept-edits' || modeRaw === 'auto'
      ? modeRaw
      : 'accept-edits';
  const allowShellInWorkspace = Boolean(req.body?.allowShellInWorkspace);

  try {
    const saved = await writeAgyPermissions(mode, allowShellInWorkspace);
    res.json(saved);
  } catch {
    res.status(500).json({ code: 'PERMISSIONS_WRITE_FAILED', error: 'Could not write agy settings.json.' });
  }
});

app.post('/internal/agy/login/start', async (_req: Request, res: Response) => {
  const cli = await detectBinaryVersion('agy');
  if (!cli.installed) {
    res.status(503).json({
      code: 'AGY_NOT_INSTALLED',
      error: 'Google Antigravity CLI (agy) is not installed in redline-sandbox.',
    });
    return;
  }

  stopAgyLoginProcess();
  agyLogin.status = 'starting';
  agyLogin.authUrl = null;
  agyLogin.outputBuffer = '';
  agyLogin.error = null;
  agyLogin.startedAt = new Date().toISOString();

  const proc = spawn(
    'python3',
    [PTY_RUNNER, '--timeout', '300', '--no-echo', '--', 'agy', 'login', '--no-browser'],
    {
      cwd: WORKSPACE_DIR,
      env: { ...process.env, HOME: os.homedir(), TERM: 'xterm-256color' },
      stdio: ['pipe', 'pipe', 'pipe'],
    }
  );
  agyLogin.proc = proc;

  const onChunk = (chunk: Buffer) => {
    if (agyLogin.proc !== proc) return;
    const text = stripAnsi(chunk.toString('utf8'));
    agyLogin.outputBuffer = (agyLogin.outputBuffer + text).slice(-8000);
    if (!agyLogin.authUrl) {
      const url = extractAuthUrl(agyLogin.outputBuffer);
      if (url) {
        agyLogin.authUrl = url;
        if (agyLogin.status === 'starting') {
          agyLogin.status = 'waiting_for_code';
        }
      }
    }
  };

  proc.stdout?.on('data', onChunk);
  proc.stderr?.on('data', onChunk);

  proc.on('error', (err) => {
    // Ignore errors from a previous login process that was already replaced or cancelled.
    if (agyLogin.proc !== proc) return;
    agyLogin.proc = null;
    agyLogin.status = 'error';
    agyLogin.error = err.message.slice(0, 200);
  });

  proc.on('exit', async (code) => {
    // Ignore exits from a stale process so cancelling/restarting login never corrupts the active flow.
    if (agyLogin.proc !== proc) return;
    agyLogin.proc = null;
    if (agyLogin.status === 'verifying' || code === 0) {
      const check = await runCommand('agy', ['login', '--status'], 5000);
      if (check.ok) {
        agyLogin.status = 'succeeded';
        agyLogin.error = null;
        agyLogin.authUrl = null;
      } else {
        agyLogin.status = 'error';
        agyLogin.error =
          stripAnsi(agyLogin.outputBuffer).trim().split('\n').slice(-2).join(' ').slice(0, 220) ||
          'Login exited before verifying Google credentials.';
      }
    } else if (agyLogin.status !== 'idle') {
      agyLogin.status = 'error';
      agyLogin.error =
        stripAnsi(agyLogin.outputBuffer).trim().split('\n').slice(-2).join(' ').slice(0, 220) ||
        `Login exited with code ${code ?? 'unknown'}.`;
    }
  });

  // Wait up to 8s for agy login --no-browser to print the OAuth URL.
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline && !agyLogin.authUrl && agyLogin.proc === proc) {
    await new Promise((r) => setTimeout(r, 200));
  }

  res.json({
    status: agyLogin.status,
    authUrl: agyLogin.authUrl,
    error: agyLogin.error,
    outputTail: agyLogin.outputBuffer.trim().slice(-500),
  });
});

app.post('/internal/agy/login/code', async (req: Request, res: Response) => {
  const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
  // Accept either the short code or the full antigravity.google callback URL (which can be long).
  if (!code || code.length > 4096 || /[\r\n\0]/.test(code)) {
    res.status(400).json({
      code: 'INVALID_AUTH_CODE',
      error: 'Paste the single-line authorization code or callback URL from Google.',
    });
    return;
  }
  const activeProc = agyLogin.proc;
  const activeStdin = activeProc?.stdin;
  if (!activeProc || !activeStdin) {
    res.status(409).json({
      code: 'NO_ACTIVE_LOGIN',
      error: 'No active Google login session. Select Connect Google to start again.',
    });
    return;
  }

  agyLogin.status = 'verifying';
  agyLogin.error = null;

  try {
    activeStdin.write(`${code}\n`);
  } catch {
    res.status(409).json({ code: 'LOGIN_STDIN_CLOSED', error: 'Login prompt closed before code was sent.' });
    return;
  }

  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 15000);
    activeProc.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });

  const status = await getAgyStatus();
  res.json({
    ok: status.signedIn,
    status,
  });
});

app.post('/internal/agy/login/cancel', (_req: Request, res: Response) => {
  agyLogin.status = 'idle';
  agyLogin.authUrl = null;
  agyLogin.error = null;
  stopAgyLoginProcess();
  res.json({ ok: true });
});

app.post('/internal/agy/logout', async (_req: Request, res: Response) => {
  stopAgyLoginProcess();
  agyLogin.status = 'idle';
  agyLogin.authUrl = null;
  agyLogin.error = null;

  await runCommand('agy', ['logout'], 8000);
  const status = await getAgyStatus();
  res.json({ ok: !status.signedIn, status });
});

app.post('/internal/agy/abort', (req: Request, res: Response) => {
  const runId = typeof req.body?.runId === 'string' ? req.body.runId.trim() : '';
  const proc = activeAgyRuns.get(runId);
  if (!proc) {
    res.json({ ok: true, aborted: false });
    return;
  }
  try {
    proc.kill('SIGTERM');
  } catch {
    // Ignore
  }
  activeAgyRuns.delete(runId);
  res.json({ ok: true, aborted: true });
});

app.post('/internal/agy/prompt', async (req: Request, res: Response) => {
  const runId = typeof req.body?.runId === 'string' ? req.body.runId.trim() : '';
  const project = typeof req.body?.project === 'string' ? req.body.project.trim() : '';
  const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
  const conversationIdRaw =
    typeof req.body?.conversationId === 'string' ? req.body.conversationId.trim() : '';
  const modelRaw = typeof req.body?.model === 'string' ? req.body.model.trim() : '';
  const projectDir = resolveSafeProjectDir(project);

  if (!projectDir || !text || !SESSION_ID_PATTERN.test(runId)) {
    res.status(400).json({
      code: 'INVALID_PROMPT_REQUEST',
      error: 'Valid runId, project, and non-empty message text are required.',
    });
    return;
  }

  try {
    await fs.access(projectDir, fsConstants.R_OK | fsConstants.W_OK);
  } catch {
    res.status(404).json({ code: 'PROJECT_NOT_FOUND', error: 'Project directory does not exist in /workspace.' });
    return;
  }

  const cli = await detectBinaryVersion('agy');
  if (!cli.installed) {
    res.status(503).json({ code: 'AGY_NOT_INSTALLED', error: 'agy binary is not installed in redline-sandbox.' });
    return;
  }

  const agyAuth = await getAgyStatus();
  if (!agyAuth.signedIn) {
    res.status(401).json({
      code: 'AGY_SIGNED_OUT',
      error: 'Antigravity is not signed in. Open Settings and connect your Google account first.',
    });
    return;
  }

  const perms = await readAgyPermissions();
  const agyArgs: string[] = ['-p', text, '--output-format', 'stream-json', '--mode', perms.mode];
  if (conversationIdRaw && SESSION_ID_PATTERN.test(conversationIdRaw)) {
    agyArgs.push('--conversation', conversationIdRaw);
  }
  if (modelRaw && /^[A-Za-z0-9._:/-]{1,120}$/.test(modelRaw)) {
    agyArgs.push('--model', modelRaw);
  }

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  let clientClosed = false;
  let finished = false;
  let capturedConversationId = conversationIdRaw || '';
  let emittedAnyDelta = false;
  let lastToolSeq = 0;

  const workInfo = await resolveAgentWorkingDir(project, 'agy');
  const agyCwd = workInfo.cwd;

  writeSseEvent(res, 'status', {
    state: 'streaming',
    agent: 'agy',
    worktreeBranch: workInfo.branch,
  });

  const proc = spawn(
    'python3',
    [PTY_RUNNER, '--timeout', String(AGY_TIMEOUT_SECONDS), '--cwd', agyCwd, '--', 'agy', ...agyArgs],
    {
      cwd: agyCwd,
      env: { ...process.env, ...runtimeProviderEnv, HOME: os.homedir(), TERM: 'xterm-256color' },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  activeAgyRuns.set(runId, proc);

  const finish = () => {
    activeAgyRuns.delete(runId);
    if (!finished) {
      finished = true;
      if (!clientClosed) {
        res.end();
      }
    }
  };

  req.on('close', () => {
    clientClosed = true;
    const running = activeAgyRuns.get(runId);
    if (running) {
      try {
        running.kill('SIGTERM');
      } catch {
        // Ignore
      }
      activeAgyRuns.delete(runId);
    }
  });

  let stdoutBuffer = '';
  let stderrTail = '';

  const processLine = (rawLine: string) => {
    const line = stripAnsi(rawLine).trim();
    if (!line) return;

    if (!line.startsWith('{')) {
      return;
    }

    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    const convId =
      (typeof obj.conversation_id === 'string' && obj.conversation_id) ||
      (typeof obj.conversationId === 'string' && obj.conversationId) ||
      (obj.step_update &&
      typeof obj.step_update === 'object' &&
      typeof (obj.step_update as Record<string, unknown>).conversation_id === 'string'
        ? ((obj.step_update as Record<string, unknown>).conversation_id as string)
        : '');

    if (convId && convId !== capturedConversationId) {
      capturedConversationId = convId;
      writeSseEvent(res, 'conversation', { conversationId: convId });
    }

    // Handle structured tool info payloads.
    const nestedStepObj =
      obj.step_update && typeof obj.step_update === 'object'
        ? (obj.step_update as Record<string, unknown>)
        : null;
    const toolInfo: Record<string, unknown> | null =
      obj.tool_info && typeof obj.tool_info === 'object'
        ? (obj.tool_info as Record<string, unknown>)
        : nestedStepObj && nestedStepObj.tool_info && typeof nestedStepObj.tool_info === 'object'
          ? (nestedStepObj.tool_info as Record<string, unknown>)
          : null;

    if (toolInfo) {
      const toolName =
        (typeof toolInfo.name === 'string' && toolInfo.name) ||
        (typeof toolInfo.tool === 'string' && toolInfo.tool) ||
        'tool';
      lastToolSeq += 1;
      writeSseEvent(res, 'tool', {
        id: (typeof toolInfo.id === 'string' && toolInfo.id) || `agy_tool_${lastToolSeq}`,
        tool: toolName,
        status: typeof toolInfo.status === 'string' ? toolInfo.status : 'completed',
        title: typeof toolInfo.summary === 'string' ? toolInfo.summary : undefined,
      });
    }

    // Extract incremental text deltas across agy stream-json event variants.
    const directDelta =
      (typeof obj.delta === 'string' && obj.delta) ||
      (typeof obj.text === 'string' && obj.text) ||
      '';
    const nestedStep =
      obj.step_update && typeof obj.step_update === 'object'
        ? (obj.step_update as Record<string, unknown>)
        : null;
    const stepDelta =
      nestedStep && typeof nestedStep.delta === 'string'
        ? nestedStep.delta
        : nestedStep && typeof nestedStep.text === 'string'
          ? nestedStep.text
          : '';

    const eventType = typeof obj.event === 'string' ? obj.event : typeof obj.type === 'string' ? obj.type : '';
    if (eventType === 'result' || obj.result !== undefined) {
      const statusStr = typeof obj.status === 'string' ? obj.status.toUpperCase() : '';
      const resultText =
        typeof obj.result === 'string'
          ? obj.result
          : typeof obj.response === 'string'
            ? obj.response
            : '';
      if (!emittedAnyDelta && resultText) {
        emittedAnyDelta = true;
        writeSseEvent(res, 'delta', { text: resultText });
      }
      if (statusStr === 'ERROR' || obj.error) {
        const errMsg =
          typeof obj.error === 'string'
            ? obj.error
            : obj.error && typeof (obj.error as Record<string, unknown>).message === 'string'
              ? ((obj.error as Record<string, unknown>).message as string)
              : 'Antigravity CLI returned an error.';
        writeSseEvent(res, 'error', { message: errMsg });
      }
      return;
    }

    const emitText = directDelta || stepDelta;
    if (emitText) {
      emittedAnyDelta = true;
      writeSseEvent(res, 'delta', { text: emitText });
    }
  };

  proc.stdout?.on('data', (chunk: Buffer) => {
    stdoutBuffer += chunk.toString('utf8');
    let nlIdx = stdoutBuffer.indexOf('\n');
    while (nlIdx !== -1) {
      const line = stdoutBuffer.slice(0, nlIdx);
      stdoutBuffer = stdoutBuffer.slice(nlIdx + 1);
      processLine(line);
      nlIdx = stdoutBuffer.indexOf('\n');
    }
  });

  proc.stderr?.on('data', (chunk: Buffer) => {
    stderrTail = (stderrTail + stripAnsi(chunk.toString('utf8'))).slice(-1200);
  });

  proc.on('error', (err) => {
    if (!finished && !clientClosed) {
      writeSseEvent(res, 'error', { message: err.message.slice(0, 200) });
      finish();
    }
  });

  proc.on('exit', (code) => {
    if (stdoutBuffer.trim()) {
      processLine(stdoutBuffer);
      stdoutBuffer = '';
    }
    if (!finished && !clientClosed) {
      if (code === 124) {
        writeSseEvent(res, 'error', {
          message: `agy timed out after ${AGY_TIMEOUT_SECONDS}s.`,
        });
      } else if (code !== 0 && code !== 130 && !emittedAnyDelta) {
        const cleanedErr = stderrTail.trim();
        writeSseEvent(res, 'error', {
          message: cleanedErr || `agy exited with code ${code ?? 'unknown'}.`,
        });
      } else {
        writeSseEvent(res, 'done', {
          conversationId: capturedConversationId || undefined,
          reason: code === 130 ? 'aborted' : 'exit',
        });
      }
      finish();
    }
  });
});

// --- OpenCode Endpoints ---
app.get('/internal/opencode/doc', async (_req: Request, res: Response) => {
  const doc = await fetchOpenApiDoc();
  res.status(doc.reachable ? 200 : 503).json(doc);
});

app.get('/internal/config/agents', async (_req: Request, res: Response) => {
  const [opencodeConfigDir, opencodeDataDir, opencodeJsonExists, opencodeJsoncExists, authJsonExists, opencodeCli, agyStatus] =
    await Promise.all([
      checkDirectory(OPENCODE_CONFIG_DIR),
      checkDirectory(OPENCODE_DATA_DIR),
      checkDirectory(path.join(OPENCODE_CONFIG_DIR, 'opencode.json')).then((d) => d.exists),
      checkDirectory(path.join(OPENCODE_CONFIG_DIR, 'opencode.jsonc')).then((d) => d.exists),
      checkDirectory(path.join(OPENCODE_DATA_DIR, 'auth.json')).then((d) => d.exists),
      detectBinaryVersion('opencode'),
      getAgyStatus(),
    ]);

  const envKeysPresent: Record<string, boolean> = {};
  for (const envName of new Set(Object.values(PROVIDER_ENV_VARS))) {
    envKeysPresent[envName] = Boolean(runtimeProviderEnv[envName] || process.env[envName]);
  }

  res.json({
    checkedAt: new Date().toISOString(),
    opencode: {
      installed: opencodeCli.installed,
      version: opencodeCli.version,
      checkError: opencodeCli.error,
      configDir: opencodeConfigDir,
      dataDir: opencodeDataDir,
      files: [
        { name: 'opencode.json', present: opencodeJsonExists },
        { name: 'opencode.jsonc', present: opencodeJsoncExists },
        { name: 'auth.json (data)', present: authJsonExists },
      ],
      envKeysPresent,
    },
    agy: agyStatus,
  });
});

app.post('/internal/opencode/auth', async (req: Request, res: Response) => {
  const providerId = typeof req.body?.providerId === 'string' ? req.body.providerId.trim().toLowerCase() : '';
  const apiKey = typeof req.body?.apiKey === 'string' ? req.body.apiKey.trim() : '';

  if (!/^[a-z0-9][a-z0-9_-]{0,62}$/.test(providerId)) {
    res.status(400).json({ code: 'INVALID_PROVIDER', error: 'Invalid provider ID.' });
    return;
  }

  const envVarName = PROVIDER_ENV_VARS[providerId];
  let authEndpointUpdated = false;
  let envUpdated = false;

  if (!apiKey) {
    if (envVarName) {
      delete runtimeProviderEnv[envVarName];
      envUpdated = true;
    }
    try {
      await fetch(`${OPENCODE_BASE_URL}/auth/${encodeURIComponent(providerId)}`, {
        method: 'DELETE',
        headers: opencodeAuthHeaders(),
        signal: AbortSignal.timeout(4000),
      });
    } catch {
      // Ignore if absent
    }
    if (envUpdated && opencodeRunning) {
      await restartOpenCodeServer();
    }
    res.json({ ok: true, providerId, removed: true });
    return;
  }

  try {
    const authRes = await fetch(`${OPENCODE_BASE_URL}/auth/${encodeURIComponent(providerId)}`, {
      method: 'PUT',
      headers: opencodeAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ type: 'api', key: apiKey }),
      signal: AbortSignal.timeout(5000),
    });
    if (authRes.ok) {
      authEndpointUpdated = true;
    }
  } catch {
    authEndpointUpdated = false;
  }

  if (envVarName) {
    runtimeProviderEnv[envVarName] = apiKey;
    envUpdated = true;
    await restartOpenCodeServer();
  }

  res.json({
    ok: true,
    providerId,
    authEndpointUpdated,
    envUpdated,
    restarted: envUpdated,
  });
});

// --- Projects ---
app.get('/internal/projects', async (_req: Request, res: Response) => {
  try {
    const projects = await listProjects();
    res.json({ workspacePath: WORKSPACE_DIR, projects });
  } catch {
    res.status(500).json({ code: 'WORKSPACE_READ_FAILED', error: 'Could not read /workspace directory.' });
  }
});

app.post('/internal/projects', async (req: Request, res: Response) => {
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
  const projectDir = resolveSafeProjectDir(name);
  if (!projectDir) {
    res.status(400).json({
      code: 'INVALID_PROJECT_NAME',
      error: 'Invalid project name. Use lowercase letters, numbers, dots, underscores, or hyphens.',
    });
    return;
  }

  try {
    await fs.mkdir(WORKSPACE_DIR, { recursive: true });
    await fs.mkdir(projectDir, { recursive: false });
    const stat = await fs.stat(projectDir);
    res.status(201).json({
      project: {
        name,
        path: projectDir,
        modifiedAt: stat.mtime.toISOString(),
        entryCount: 0,
      },
    });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') {
      res.status(409).json({ code: 'PROJECT_EXISTS', error: 'A project folder with that name already exists.' });
      return;
    }
    res.status(500).json({ code: 'PROJECT_CREATE_FAILED', error: 'Could not create project folder.' });
  }
});

app.delete('/internal/projects/:name', async (req: Request, res: Response) => {
  const name = typeof req.params.name === 'string' ? req.params.name.trim() : '';
  const projectDir = resolveSafeProjectDir(name);
  if (!projectDir) {
    res.status(400).json({ code: 'INVALID_PROJECT_NAME', error: 'Invalid project name.' });
    return;
  }

  try {
    const stat = await fs.lstat(projectDir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      res.status(400).json({ code: 'NOT_A_DIRECTORY', error: 'Target is not a regular project directory.' });
      return;
    }
    await stopDevServer(name);
    devServers.delete(name);
    await fs.rm(path.join(WORKTREES_ROOT, name), { recursive: true, force: true }).catch(() => undefined);
    await fs.rm(projectDir, { recursive: true, force: false });
    res.json({ ok: true, deleted: name });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      res.status(404).json({ code: 'PROJECT_NOT_FOUND', error: 'Project folder does not exist.' });
      return;
    }
    res.status(500).json({ code: 'PROJECT_DELETE_FAILED', error: 'Could not delete project folder.' });
  }
});

app.get('/internal/projects/:name/files', async (req: Request, res: Response) => {
  const name = typeof req.params.name === 'string' ? req.params.name.trim() : '';
  const projectDir = resolveSafeProjectDir(name);
  if (!projectDir) {
    res.status(400).json({ code: 'INVALID_PROJECT_NAME', error: 'Invalid project name.' });
    return;
  }
  try {
    const stat = await fs.stat(projectDir);
    if (!stat.isDirectory()) {
      res.status(404).json({ code: 'PROJECT_NOT_FOUND', error: 'Project folder not found.' });
      return;
    }
    const files = await listProjectFiles(projectDir, projectDir);
    res.json({ project: name, path: projectDir, files });
  } catch {
    res.status(404).json({ code: 'PROJECT_NOT_FOUND', error: 'Project folder not found.' });
  }
});

// --- Dev Server Management ---
app.get('/internal/dev-servers', (_req: Request, res: Response) => {
  const servers = Array.from(devServers.values()).map(summarizeDevServer);
  res.json({
    servers,
    allowedHosts: getDevServerAllowedHosts(),
    previewDomain: PREVIEW_DOMAIN_HOST,
  });
});

app.get('/internal/dev-servers/:project/logs', async (req: Request, res: Response) => {
  const project = typeof req.params.project === 'string' ? req.params.project.trim() : '';
  const projectDir = resolveSafeProjectDir(project);
  if (!projectDir) {
    res.status(400).json({ code: 'INVALID_PROJECT_NAME', error: 'Invalid project name.' });
    return;
  }
  const sinceRaw = Number(req.query.since || 0);
  const since = Number.isFinite(sinceRaw) && sinceRaw > 0 ? sinceRaw : 0;
  const entry = devServers.get(project) || null;
  let suggestedCommand: string | null = null;
  let detectedFramework = 'unknown';
  try {
    const previewPort = entry?.port ?? DEV_SERVER_PORT_START;
    const detected = await detectDevServerCommand(projectDir, previewPort);
    suggestedCommand = detected.command;
    detectedFramework = detected.framework;
  } catch {
    // non-fatal
  }

  res.json({
    project,
    server: entry ? summarizeDevServer(entry) : null,
    suggestedCommand,
    detectedFramework,
    logs: entry ? entry.logs.filter((line) => line.seq > since) : [],
  });
});

app.post('/internal/dev-servers/:project/start', async (req: Request, res: Response) => {
  const project = typeof req.params.project === 'string' ? req.params.project.trim() : '';
  const projectDir = resolveSafeProjectDir(project);
  if (!projectDir) {
    res.status(400).json({ code: 'INVALID_PROJECT_NAME', error: 'Invalid project name.' });
    return;
  }
  try {
    const stat = await fs.stat(projectDir);
    if (!stat.isDirectory()) {
      res.status(404).json({ code: 'PROJECT_NOT_FOUND', error: 'Project folder not found.' });
      return;
    }
  } catch {
    res.status(404).json({ code: 'PROJECT_NOT_FOUND', error: 'Project folder not found.' });
    return;
  }

  const customCommand = typeof req.body?.command === 'string' ? req.body.command.trim() : '';
  try {
    const record = await startDevServer(project, projectDir, customCommand || undefined);
    res.status(201).json({ server: summarizeDevServer(record) });
  } catch (err) {
    res.status(400).json({
      code: 'DEV_SERVER_START_FAILED',
      error: err instanceof Error ? err.message : 'Could not start dev server.',
    });
  }
});

app.post('/internal/dev-servers/:project/stop', async (req: Request, res: Response) => {
  const project = typeof req.params.project === 'string' ? req.params.project.trim() : '';
  if (!PROJECT_NAME_PATTERN.test(project)) {
    res.status(400).json({ code: 'INVALID_PROJECT_NAME', error: 'Invalid project name.' });
    return;
  }
  const stopped = await stopDevServer(project);
  if (!stopped) {
    res.json({ ok: true, server: null });
    return;
  }
  res.json({ ok: true, server: summarizeDevServer(stopped) });
});

// --- GitHub Auth (gh device flow & fine-grained PAT) ---
app.get('/internal/github/status', async (_req: Request, res: Response) => {
  res.json(await getGitHubStatus());
});

app.post('/internal/github/login/start', async (_req: Request, res: Response) => {
  const cli = await detectBinaryVersion('gh');
  if (!cli.installed) {
    res.status(503).json({ code: 'GH_NOT_INSTALLED', error: 'GitHub CLI (gh) is not installed in redline-sandbox.' });
    return;
  }

  stopGhLoginProcess();
  ghLogin.status = 'starting';
  ghLogin.userCode = null;
  ghLogin.verificationUrl = null;
  ghLogin.outputBuffer = '';
  ghLogin.sentEnter = false;
  ghLogin.error = null;
  ghLogin.startedAt = new Date().toISOString();

  await fs.mkdir(GH_CONFIG_DIR, { recursive: true });

  const proc = spawn(
    'python3',
    [
      PTY_RUNNER,
      '--timeout',
      '600',
      '--',
      'gh',
      'auth',
      'login',
      '--hostname',
      'github.com',
      '--git-protocol',
      'https',
      '--scopes',
      'repo',
    ],
    {
      env: {
        ...process.env,
        HOME: os.homedir(),
        XDG_CONFIG_HOME,
        BROWSER: 'false',
        GH_PROMPT_DISABLED: '0',
        TERM: 'xterm-256color',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    }
  );
  ghLogin.proc = proc;

  const inspectOutput = (chunk: Buffer) => {
    const clean = stripAnsi(chunk.toString('utf8'));
    ghLogin.outputBuffer = `${ghLogin.outputBuffer}${clean}`.slice(-8000);

    const codeMatch = ghLogin.outputBuffer.match(/\b([A-Z0-9]{4}-[A-Z0-9]{4})\b/);
    if (codeMatch && !ghLogin.userCode) {
      ghLogin.userCode = codeMatch[1];
      ghLogin.status = 'waiting_for_device';
    }
    const urlMatch = ghLogin.outputBuffer.match(/https:\/\/github\.com\/login\/device\b/i);
    if (urlMatch) {
      ghLogin.verificationUrl = 'https://github.com/login/device';
    }
    if (!ghLogin.sentEnter && /press enter/i.test(ghLogin.outputBuffer) && proc.stdin) {
      ghLogin.sentEnter = true;
      try {
        proc.stdin.write('\n');
      } catch {
        // Ignore
      }
    }
  };

  proc.stdout?.on('data', inspectOutput);
  proc.stderr?.on('data', inspectOutput);

  proc.once('exit', (code) => {
    ghLogin.proc = null;
    if (code === 0) {
      ghLogin.status = 'succeeded';
      ghLogin.error = null;
      void runCommand('gh', ['auth', 'setup-git'], { timeoutMs: 8000 });
    } else if (ghLogin.status !== 'idle') {
      ghLogin.status = 'error';
      ghLogin.error = `gh auth login exited with code ${code ?? 'unknown'}.`;
    }
  });

  // Wait briefly for the one-time device code and URL to appear.
  const deadline = Date.now() + 9000;
  while (Date.now() < deadline && !ghLogin.userCode && ghLogin.proc) {
    await new Promise((resolve) => setTimeout(resolve, 250));
  }

  res.json({
    status: ghLogin.status,
    userCode: ghLogin.userCode,
    verificationUrl: ghLogin.verificationUrl || (ghLogin.userCode ? 'https://github.com/login/device' : null),
    error: ghLogin.error,
  });
});

app.post('/internal/github/login/cancel', (_req: Request, res: Response) => {
  stopGhLoginProcess();
  ghLogin.status = 'idle';
  ghLogin.userCode = null;
  ghLogin.verificationUrl = null;
  ghLogin.error = null;
  res.json({ ok: true });
});

app.post('/internal/github/token', async (req: Request, res: Response) => {
  const token = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
  if (!token || token.length < 20 || token.length > 512 || /[\r\n\s\0]/.test(token)) {
    res.status(400).json({ code: 'INVALID_GH_TOKEN', error: 'Paste a valid fine-grained GitHub personal access token.' });
    return;
  }
  stopGhLoginProcess();
  await fs.mkdir(GH_CONFIG_DIR, { recursive: true });
  const result = await runCommand(
    'gh',
    ['auth', 'login', '--hostname', 'github.com', '--git-protocol', 'https', '--with-token'],
    { input: `${token}\n`, timeoutMs: 15000 }
  );
  if (!result.ok) {
    res.status(400).json({
      code: 'GH_TOKEN_FAILED',
      error: (result.stderr || result.stdout || 'GitHub rejected the token.').trim().slice(0, 260),
    });
    return;
  }
  await runCommand('gh', ['auth', 'setup-git'], { timeoutMs: 8000 });
  ghLogin.status = 'succeeded';
  ghLogin.error = null;
  res.json({ ok: true, status: await getGitHubStatus() });
});

app.post('/internal/github/logout', async (_req: Request, res: Response) => {
  stopGhLoginProcess();
  ghLogin.status = 'idle';
  ghLogin.userCode = null;
  ghLogin.verificationUrl = null;
  ghLogin.error = null;
  await runCommand('gh', ['auth', 'logout', '--hostname', 'github.com'], {
    input: 'Y\n',
    timeoutMs: 10000,
  });
  res.json({ ok: true, status: await getGitHubStatus() });
});

// --- Git & Agent Worktree Endpoints ---
app.post('/internal/git/clone', async (req: Request, res: Response) => {
  const repoUrl = normalizeCloneUrl(req.body?.repoUrl);
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
  const projectDir = resolveSafeProjectDir(name);

  if (!repoUrl) {
    res.status(400).json({
      code: 'INVALID_REPO_URL',
      error: 'Enter an https:// repository URL or owner/repo shorthand.',
    });
    return;
  }
  if (!projectDir) {
    res.status(400).json({
      code: 'INVALID_PROJECT_NAME',
      error: 'Enter a valid project folder name (lowercase letters, numbers, dots, underscores, hyphens).',
    });
    return;
  }
  if (await fileExists(projectDir)) {
    res.status(409).json({
      code: 'PROJECT_EXISTS',
      error: 'A project folder with that name already exists in /workspace.',
    });
    return;
  }

  // Ensure gh git credential helper is configured if logged in.
  await runCommand('gh', ['auth', 'setup-git'], { timeoutMs: 6000 });
  const cloneRes = await runCommand('git', ['clone', '--', repoUrl, projectDir], { timeoutMs: 120000 });
  if (!cloneRes.ok) {
    await fs.rm(projectDir, { recursive: true, force: true }).catch(() => undefined);
    res.status(400).json({
      code: 'GIT_CLONE_FAILED',
      error: (cloneRes.stderr || cloneRes.stdout || 'git clone failed.').trim().slice(0, 400),
    });
    return;
  }
  res.status(201).json({ ok: true, project: name, repoUrl });
});

app.get('/internal/git/:project/status', async (req: Request, res: Response) => {
  const project = typeof req.params.project === 'string' ? req.params.project.trim() : '';
  if (!PROJECT_NAME_PATTERN.test(project)) {
    res.status(400).json({ code: 'INVALID_PROJECT_NAME', error: 'Invalid project name.' });
    return;
  }
  const rawWt = typeof req.query.worktree === 'string' ? req.query.worktree : 'main';
  const worktree: WorktreeTarget = rawWt === 'opencode' || rawWt === 'agy' ? rawWt : 'main';
  try {
    res.json(await getGitProjectStatus(project, worktree));
  } catch (err) {
    res.status(400).json({
      code: 'GIT_STATUS_FAILED',
      error: err instanceof Error ? err.message : 'Failed to read git status.',
    });
  }
});

app.post('/internal/git/:project/init', async (req: Request, res: Response) => {
  const project = typeof req.params.project === 'string' ? req.params.project.trim() : '';
  const mainDir = resolveSafeProjectDir(project);
  if (!mainDir || !(await fileExists(mainDir))) {
    res.status(404).json({ code: 'PROJECT_NOT_FOUND', error: 'Project folder not found.' });
    return;
  }
  const initRes = await runCommand('git', ['init', '-b', 'main'], { cwd: mainDir, timeoutMs: 8000 });
  if (!initRes.ok) {
    // Fallback for older git versions without -b
    const fallback = await runCommand('git', ['init'], { cwd: mainDir, timeoutMs: 8000 });
    if (!fallback.ok) {
      res.status(400).json({ code: 'GIT_INIT_FAILED', error: (fallback.stderr || 'git init failed.').slice(0, 260) });
      return;
    }
  }
  await ensureLocalGitIdentity(mainDir);
  res.json(await getGitProjectStatus(project, 'main'));
});

app.post('/internal/git/:project/worktree/ensure', async (req: Request, res: Response) => {
  const project = typeof req.params.project === 'string' ? req.params.project.trim() : '';
  const agent = req.body?.agent === 'agy' ? 'agy' : req.body?.agent === 'opencode' ? 'opencode' : null;
  const branch = typeof req.body?.branch === 'string' ? req.body.branch.trim() : undefined;
  if (!PROJECT_NAME_PATTERN.test(project) || !agent) {
    res.status(400).json({ code: 'INVALID_REQUEST', error: 'Valid project and agent (opencode or agy) are required.' });
    return;
  }
  const ensured = await ensureAgentWorktree(project, agent, branch);
  if (!ensured.ok) {
    res.status(400).json({ code: 'WORKTREE_FAILED', error: ensured.error || 'Could not create worktree.' });
    return;
  }
  res.json({ ok: true, worktree: ensured });
});

app.get('/internal/git/:project/diff', async (req: Request, res: Response) => {
  const project = typeof req.params.project === 'string' ? req.params.project.trim() : '';
  if (!PROJECT_NAME_PATTERN.test(project)) {
    res.status(400).json({ code: 'INVALID_PROJECT_NAME', error: 'Invalid project name.' });
    return;
  }
  const mainDir = resolveSafeProjectDir(project)!;
  if (!(await isGitRepo(mainDir))) {
    res.status(400).json({ code: 'NOT_A_REPO', error: 'Project is not a git repository.' });
    return;
  }

  const rawWt = typeof req.query.worktree === 'string' ? req.query.worktree : 'main';
  const worktree: WorktreeTarget = rawWt === 'opencode' || rawWt === 'agy' ? rawWt : 'main';
  const targetBranch = validateBranchName(req.query.target);
  const baseBranch = validateBranchName(req.query.base);
  const maxBytes = 120 * 1024;

  if (targetBranch) {
    const resolvedBase =
      baseBranch ||
      (await runCommand('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: mainDir, timeoutMs: 5000 })).stdout.trim() ||
      'main';
    const [statRes, diffRes] = await Promise.all([
      runCommand('git', ['diff', '--stat', `${resolvedBase}...${targetBranch}`], { cwd: mainDir, timeoutMs: 12000 }),
      runCommand('git', ['diff', '--no-color', `${resolvedBase}...${targetBranch}`], { cwd: mainDir, timeoutMs: 15000 }),
    ]);
    const rawDiff = diffRes.ok ? diffRes.stdout : '';
    const truncated = rawDiff.length > maxBytes;
    res.json({
      project,
      mode: 'branch',
      worktree,
      base: resolvedBase,
      target: targetBranch,
      stat: statRes.ok ? statRes.stdout.trim() : '',
      diff: truncated ? `${rawDiff.slice(0, maxBytes)}\n... [diff truncated at 120 KB]` : rawDiff,
      truncated,
    });
    return;
  }

  const workDir = resolveProjectWorktreePath(project, worktree) || mainDir;
  const effectiveDir = (await isGitRepo(workDir)) ? workDir : mainDir;
  const [statRes, diffRes] = await Promise.all([
    runCommand('git', ['diff', '--stat', 'HEAD'], { cwd: effectiveDir, timeoutMs: 10000 }),
    runCommand('git', ['diff', '--no-color', 'HEAD'], { cwd: effectiveDir, timeoutMs: 15000 }),
  ]);
  // If repo has no commits yet, diff index/working tree directly.
  const fallbackDiff =
    !diffRes.ok ? await runCommand('git', ['diff', '--no-color'], { cwd: effectiveDir, timeoutMs: 10000 }) : null;
  const rawDiff = diffRes.ok ? diffRes.stdout : fallbackDiff?.stdout || '';
  const truncated = rawDiff.length > maxBytes;
  res.json({
    project,
    mode: 'working',
    worktree,
    base: null,
    target: null,
    stat: statRes.ok ? statRes.stdout.trim() : '',
    diff: truncated ? `${rawDiff.slice(0, maxBytes)}\n... [diff truncated at 120 KB]` : rawDiff,
    truncated,
  });
});

app.post('/internal/git/:project/branch', async (req: Request, res: Response) => {
  const project = typeof req.params.project === 'string' ? req.params.project.trim() : '';
  const mainDir = resolveSafeProjectDir(project);
  const action = req.body?.action === 'checkout' ? 'checkout' : 'create';
  const branch = validateBranchName(req.body?.branch);
  const fromRef = validateBranchName(req.body?.from);
  if (!mainDir || !branch) {
    res.status(400).json({ code: 'INVALID_BRANCH', error: 'Valid project and branch name are required.' });
    return;
  }
  const args =
    action === 'checkout'
      ? ['checkout', branch]
      : fromRef
        ? ['checkout', '-b', branch, fromRef]
        : ['checkout', '-b', branch];
  const result = await runCommand('git', args, { cwd: mainDir, timeoutMs: 12000 });
  if (!result.ok) {
    res.status(400).json({
      code: 'GIT_BRANCH_FAILED',
      error: (result.stderr || result.stdout || 'Branch operation failed.').trim().slice(0, 300),
    });
    return;
  }
  res.json({ ok: true, branch, status: await getGitProjectStatus(project, 'main') });
});

app.post('/internal/git/:project/commit', async (req: Request, res: Response) => {
  const project = typeof req.params.project === 'string' ? req.params.project.trim() : '';
  const message = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
  const rawWt = typeof req.body?.worktree === 'string' ? req.body.worktree : 'main';
  const worktree: WorktreeTarget = rawWt === 'opencode' || rawWt === 'agy' ? rawWt : 'main';
  const workDir = resolveProjectWorktreePath(project, worktree);

  if (!workDir || !message || message.length > 500) {
    res.status(400).json({ code: 'INVALID_COMMIT', error: 'Valid project and commit message are required.' });
    return;
  }
  if (!(await isGitRepo(workDir))) {
    res.status(400).json({ code: 'NOT_A_REPO', error: 'Selected worktree is not initialized yet.' });
    return;
  }
  await ensureLocalGitIdentity(workDir);
  const stageRes = await runCommand('git', ['add', '-A'], { cwd: workDir, timeoutMs: 15000 });
  if (!stageRes.ok) {
    res.status(400).json({ code: 'GIT_ADD_FAILED', error: (stageRes.stderr || 'git add failed.').slice(0, 260) });
    return;
  }
  const commitRes = await runCommand('git', ['commit', '-m', message], { cwd: workDir, timeoutMs: 15000 });
  if (!commitRes.ok) {
    res.status(400).json({
      code: 'GIT_COMMIT_FAILED',
      error: (commitRes.stderr || commitRes.stdout || 'Nothing to commit or commit failed.').trim().slice(0, 300),
    });
    return;
  }
  res.json({
    ok: true,
    output: commitRes.stdout.trim().slice(0, 400),
    status: await getGitProjectStatus(project, worktree),
  });
});

app.post('/internal/git/:project/pull', async (req: Request, res: Response) => {
  const project = typeof req.params.project === 'string' ? req.params.project.trim() : '';
  const rawWt = typeof req.body?.worktree === 'string' ? req.body.worktree : 'main';
  const worktree: WorktreeTarget = rawWt === 'opencode' || rawWt === 'agy' ? rawWt : 'main';
  const workDir = resolveProjectWorktreePath(project, worktree);
  if (!workDir || !(await isGitRepo(workDir))) {
    res.status(400).json({ code: 'NOT_A_REPO', error: 'Project is not a git repository.' });
    return;
  }
  await runCommand('gh', ['auth', 'setup-git'], { timeoutMs: 6000 });
  const pullRes = await runCommand('git', ['pull', '--no-rebase'], { cwd: workDir, timeoutMs: 60000 });
  const status = await getGitProjectStatus(project, worktree);
  if (!pullRes.ok) {
    res.status(status.hasConflicts ? 409 : 400).json({
      ok: false,
      hasConflicts: status.hasConflicts,
      conflicts: status.conflicts,
      error: (pullRes.stderr || pullRes.stdout || 'git pull failed.').trim().slice(0, 400),
      status,
    });
    return;
  }
  res.json({ ok: true, output: pullRes.stdout.trim().slice(0, 400), status });
});

app.post('/internal/git/:project/push', async (req: Request, res: Response) => {
  const project = typeof req.params.project === 'string' ? req.params.project.trim() : '';
  const rawWt = typeof req.body?.worktree === 'string' ? req.body.worktree : 'main';
  const worktree: WorktreeTarget = rawWt === 'opencode' || rawWt === 'agy' ? rawWt : 'main';
  const workDir = resolveProjectWorktreePath(project, worktree);
  if (!workDir || !(await isGitRepo(workDir))) {
    res.status(400).json({ code: 'NOT_A_REPO', error: 'Project is not a git repository.' });
    return;
  }
  const branchRes = await runCommand('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: workDir, timeoutMs: 5000 });
  const branch = validateBranchName(req.body?.branch) || (branchRes.ok ? branchRes.stdout.trim() : '');
  if (!branch || branch === 'HEAD') {
    res.status(400).json({ code: 'INVALID_BRANCH', error: 'Cannot push a detached HEAD.' });
    return;
  }
  await runCommand('gh', ['auth', 'setup-git'], { timeoutMs: 6000 });
  const pushRes = await runCommand('git', ['push', '-u', 'origin', branch], { cwd: workDir, timeoutMs: 60000 });
  if (!pushRes.ok) {
    res.status(400).json({
      code: 'GIT_PUSH_FAILED',
      error: (pushRes.stderr || pushRes.stdout || 'git push failed.').trim().slice(0, 400),
    });
    return;
  }
  res.json({
    ok: true,
    branch,
    output: (pushRes.stderr || pushRes.stdout || 'Pushed successfully.').trim().slice(0, 400),
    status: await getGitProjectStatus(project, worktree),
  });
});

app.post('/internal/git/:project/merge', async (req: Request, res: Response) => {
  const project = typeof req.params.project === 'string' ? req.params.project.trim() : '';
  const mainDir = resolveSafeProjectDir(project);
  const sourceBranch = validateBranchName(req.body?.sourceBranch);
  if (!mainDir || !sourceBranch) {
    res.status(400).json({ code: 'INVALID_MERGE', error: 'Valid project and sourceBranch are required.' });
    return;
  }
  const mergeRes = await runCommand('git', ['merge', '--no-ff', sourceBranch], { cwd: mainDir, timeoutMs: 30000 });
  const status = await getGitProjectStatus(project, 'main');
  if (!mergeRes.ok) {
    res.status(status.hasConflicts ? 409 : 400).json({
      ok: false,
      hasConflicts: status.hasConflicts,
      conflicts: status.conflicts,
      error: (mergeRes.stderr || mergeRes.stdout || 'Merge failed.').trim().slice(0, 400),
      status,
    });
    return;
  }
  res.json({
    ok: true,
    output: (mergeRes.stdout || 'Merged cleanly.').trim().slice(0, 400),
    status,
  });
});

app.post('/internal/git/:project/merge/abort', async (req: Request, res: Response) => {
  const project = typeof req.params.project === 'string' ? req.params.project.trim() : '';
  const mainDir = resolveSafeProjectDir(project);
  if (!mainDir || !(await isGitRepo(mainDir))) {
    res.status(400).json({ code: 'NOT_A_REPO', error: 'Project is not a git repository.' });
    return;
  }
  const abortRes = await runCommand('git', ['merge', '--abort'], { cwd: mainDir, timeoutMs: 10000 });
  if (!abortRes.ok) {
    res.status(400).json({
      code: 'MERGE_ABORT_FAILED',
      error: (abortRes.stderr || abortRes.stdout || 'No merge to abort.').trim().slice(0, 260),
    });
    return;
  }
  res.json({ ok: true, status: await getGitProjectStatus(project, 'main') });
});

app.post('/internal/git/:project/review', async (req: Request, res: Response) => {
  const project = typeof req.params.project === 'string' ? req.params.project.trim() : '';
  const mainDir = resolveSafeProjectDir(project);
  const targetBranch = validateBranchName(req.body?.targetBranch);
  const baseBranchRaw = validateBranchName(req.body?.baseBranch);
  const requestedReviewer = req.body?.reviewerAgent === 'opencode' || req.body?.reviewerAgent === 'agy'
    ? (req.body.reviewerAgent as 'opencode' | 'agy')
    : null;

  if (!mainDir || !targetBranch || !(await isGitRepo(mainDir))) {
    res.status(400).json({ code: 'INVALID_REVIEW', error: 'Valid project repository and target branch are required.' });
    return;
  }

  const headBranchRes = await runCommand('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: mainDir, timeoutMs: 5000 });
  const baseBranch = baseBranchRaw || (headBranchRes.ok ? headBranchRes.stdout.trim() : 'main') || 'main';
  const reviewerAgent: 'opencode' | 'agy' =
    requestedReviewer ||
    (targetBranch.includes('agy') ? 'opencode' : targetBranch.includes('opencode') ? 'agy' : 'agy');

  const [statRes, diffRes] = await Promise.all([
    runCommand('git', ['diff', '--stat', `${baseBranch}...${targetBranch}`], { cwd: mainDir, timeoutMs: 12000 }),
    runCommand('git', ['diff', '--no-color', `${baseBranch}...${targetBranch}`], { cwd: mainDir, timeoutMs: 15000 }),
  ]);
  const diffText = (diffRes.ok ? diffRes.stdout : '').slice(0, 48000);
  if (!diffText.trim()) {
    res.status(400).json({
      code: 'EMPTY_DIFF',
      error: `No committed diff found between ${baseBranch} and ${targetBranch}. Commit changes on ${targetBranch} first.`,
    });
    return;
  }

  const reviewPrompt = [
    `You are performing a STRICT READ-ONLY code review of git branch "${targetBranch}" compared against "${baseBranch}".`,
    'DO NOT modify, create, or delete any files. DO NOT run git commit, checkout, merge, or shell write commands.',
    'Review the diff below and output:',
    '1. Brief summary of the changes',
    '2. Bugs, security issues, or edge cases (with file paths and line references)',
    '3. Concrete suggestions or approval verdict',
    '',
    'Diff summary:',
    statRes.ok ? statRes.stdout.trim() : '(unavailable)',
    '',
    'Unified diff:',
    '```diff',
    diffText,
    '```',
  ].join('\n');

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  writeSseEvent(res, 'status', {
    reviewerAgent,
    baseBranch,
    targetBranch,
    state: 'streaming',
  });

  if (reviewerAgent === 'agy') {
    const cli = await detectBinaryVersion('agy');
    if (!cli.installed) {
      writeSseEvent(res, 'error', { message: 'agy is not installed in redline-sandbox.' });
      res.end();
      return;
    }
    const runId = `rev_${crypto.randomBytes(6).toString('hex')}`;
    const proc = spawn(
      'python3',
      [
        PTY_RUNNER,
        '--timeout',
        String(AGY_TIMEOUT_SECONDS),
        '--cwd',
        mainDir,
        '--',
        'agy',
        '-p',
        reviewPrompt,
        '--output-format',
        'stream-json',
        '--mode',
        'plan',
      ],
      {
        cwd: mainDir,
        env: { ...process.env, ...runtimeProviderEnv, HOME: os.homedir(), TERM: 'xterm-256color' },
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );
    activeAgyRuns.set(runId, proc);

    let closed = false;
    let remainder = '';
    let emitted = false;
    req.on('close', () => {
      closed = true;
      proc.kill('SIGTERM');
    });

    const handleLine = (line: string) => {
      const cleaned = stripAnsi(line).trim();
      if (!cleaned) return;
      try {
        const obj = JSON.parse(cleaned) as Record<string, unknown>;
        const nested = obj.step_update && typeof obj.step_update === 'object' ? (obj.step_update as Record<string, unknown>) : null;
        const delta =
          (typeof obj.delta === 'string' && obj.delta) ||
          (typeof obj.text === 'string' && obj.text) ||
          (nested && typeof nested.delta === 'string' && nested.delta) ||
          (nested && typeof nested.text === 'string' && nested.text) ||
          (typeof obj.result === 'string' && !emitted ? obj.result : '');
        if (delta) {
          emitted = true;
          writeSseEvent(res, 'delta', { text: delta });
        }
      } catch {
        // Fallback plain text output if CLI emits raw lines.
        if (!cleaned.startsWith('pty_run.py:')) {
          emitted = true;
          writeSseEvent(res, 'delta', { text: `${cleaned}\n` });
        }
      }
    };

    proc.stdout?.on('data', (chunk: Buffer) => {
      remainder += chunk.toString('utf8');
      const lines = remainder.split(/\r?\n/);
      remainder = lines.pop() ?? '';
      for (const l of lines) handleLine(l);
    });
    proc.once('exit', (code) => {
      activeAgyRuns.delete(runId);
      if (remainder.trim()) handleLine(remainder);
      if (!closed) {
        if (code !== 0 && !emitted) {
          writeSseEvent(res, 'error', { message: `agy review exited with code ${code ?? 'unknown'}.` });
        } else {
          writeSseEvent(res, 'done', { reviewerAgent, readOnly: true });
        }
        res.end();
      }
    });
    return;
  }

  // OpenCode read-only review via temporary session inside mainDir.
  if (!opencodeRunning) {
    await startOpenCodeServer();
  }
  if (!opencodeRunning) {
    writeSseEvent(res, 'error', { message: opencodeLastError || 'opencode serve is not running.' });
    res.end();
    return;
  }

  try {
    const query = `?directory=${encodeURIComponent(mainDir)}`;
    const createRes = await fetch(`${OPENCODE_BASE_URL}/session${query}`, {
      method: 'POST',
      headers: opencodeAuthHeaders({ 'Content-Type': 'application/json', Accept: 'application/json' }),
      body: JSON.stringify({
        title: `Review ${targetBranch}`,
        location: { directory: mainDir },
      }),
      signal: AbortSignal.timeout(10000),
    });
    const sessionJson = (await createRes.json().catch(() => ({}))) as { id?: string; error?: string };
    if (!createRes.ok || !sessionJson.id) {
      writeSseEvent(res, 'error', { message: sessionJson.error || 'Could not create OpenCode review session.' });
      res.end();
      return;
    }
    const reviewSessionId = sessionJson.id;
    const msgRes = await fetch(`${OPENCODE_BASE_URL}/session/${encodeURIComponent(reviewSessionId)}/message${query}`, {
      method: 'POST',
      headers: opencodeAuthHeaders({ 'Content-Type': 'application/json', Accept: 'application/json' }),
      body: JSON.stringify({ parts: [{ type: 'text', text: reviewPrompt }] }),
      signal: AbortSignal.timeout(120000),
    });
    const msgJson = (await msgRes.json().catch(() => null)) as { parts?: Array<{ type?: string; text?: string }> } | null;
    if (!msgRes.ok) {
      writeSseEvent(res, 'error', { message: `OpenCode review failed (HTTP ${msgRes.status}).` });
      res.end();
      return;
    }
    const parts = Array.isArray(msgJson?.parts) ? msgJson.parts : [];
    for (const part of parts) {
      if (part.type === 'text' && typeof part.text === 'string' && part.text) {
        writeSseEvent(res, 'delta', { text: part.text });
      }
    }
    writeSseEvent(res, 'done', { reviewerAgent, readOnly: true });
    res.end();
  } catch (err) {
    writeSseEvent(res, 'error', {
      message: err instanceof Error ? err.message.slice(0, 200) : 'OpenCode review failed.',
    });
    res.end();
  }
});

app.post('/internal/opencode/sessions', async (req: Request, res: Response) => {
  const project = typeof req.body?.project === 'string' ? req.body.project.trim() : '';
  const title = typeof req.body?.title === 'string' ? req.body.title.trim().slice(0, 120) : '';
  const projectDir = resolveSafeProjectDir(project);

  if (!projectDir) {
    res.status(400).json({ code: 'INVALID_PROJECT_NAME', error: 'Valid project name is required.' });
    return;
  }

  try {
    await fs.access(projectDir, fsConstants.R_OK | fsConstants.W_OK);
  } catch {
    res.status(404).json({ code: 'PROJECT_NOT_FOUND', error: 'Project directory does not exist in /workspace.' });
    return;
  }

  if (!opencodeRunning) {
    await startOpenCodeServer();
    if (!opencodeRunning) {
      res.status(503).json({
        code: 'OPENCODE_NOT_RUNNING',
        error: opencodeLastError || 'opencode serve is not running in the sandbox.',
      });
      return;
    }
  }

  const workInfo = await resolveAgentWorkingDir(project, 'opencode');
  const activeDir = workInfo.cwd;
  const query = `?directory=${encodeURIComponent(activeDir)}`;
  try {
    const upstream = await fetch(`${OPENCODE_BASE_URL}/session${query}`, {
      method: 'POST',
      headers: opencodeAuthHeaders({ 'Content-Type': 'application/json', Accept: 'application/json' }),
      body: JSON.stringify({
        title: title || project,
        location: { directory: activeDir },
      }),
      signal: AbortSignal.timeout(10000),
    });
    const text = await upstream.text();
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      res.status(502).json({
        code: 'OPENCODE_BAD_RESPONSE',
        error: `Unexpected response from opencode serve (HTTP ${upstream.status}).`,
      });
      return;
    }
    if (!upstream.ok) {
      res.status(upstream.status).json({
        code: 'OPENCODE_SESSION_FAILED',
        error: (typeof json.error === 'string' && json.error) || `OpenCode returned HTTP ${upstream.status}.`,
      });
      return;
    }
    res.status(201).json({
      sessionId: typeof json.id === 'string' ? json.id : '',
      title: typeof json.title === 'string' ? json.title : title || project,
      directory: projectDir,
      raw: json,
    });
  } catch (error) {
    res.status(502).json({
      code: 'OPENCODE_UNREACHABLE',
      error: error instanceof Error ? error.message.slice(0, 180) : 'Failed to create OpenCode session.',
    });
  }
});

app.post('/internal/opencode/sessions/:sessionId/abort', async (req: Request, res: Response) => {
  const sessionId = typeof req.params.sessionId === 'string' ? req.params.sessionId.trim() : '';
  const project = typeof req.body?.project === 'string' ? req.body.project.trim() : '';
  const projectDir = resolveSafeProjectDir(project);

  if (!SESSION_ID_PATTERN.test(sessionId)) {
    res.status(400).json({ code: 'INVALID_SESSION_ID', error: 'Invalid OpenCode session ID.' });
    return;
  }

  const query = projectDir ? `?directory=${encodeURIComponent(projectDir)}` : '';
  try {
    const upstream = await fetch(
      `${OPENCODE_BASE_URL}/session/${encodeURIComponent(sessionId)}/abort${query}`,
      {
        method: 'POST',
        headers: opencodeAuthHeaders({ Accept: 'application/json' }),
        signal: AbortSignal.timeout(8000),
      }
    );
    res.status(upstream.ok ? 200 : upstream.status).json({
      ok: upstream.ok,
      status: upstream.status,
    });
  } catch (error) {
    res.status(502).json({
      code: 'OPENCODE_ABORT_FAILED',
      error: error instanceof Error ? error.message.slice(0, 180) : 'Failed to abort session.',
    });
  }
});

app.post('/internal/opencode/sessions/:sessionId/prompt', async (req: Request, res: Response) => {
  const sessionId = typeof req.params.sessionId === 'string' ? req.params.sessionId.trim() : '';
  const project = typeof req.body?.project === 'string' ? req.body.project.trim() : '';
  const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
  const providerID = typeof req.body?.providerID === 'string' ? req.body.providerID.trim() : '';
  const modelID = typeof req.body?.modelID === 'string' ? req.body.modelID.trim() : '';
  const projectDir = resolveSafeProjectDir(project);

  if (!SESSION_ID_PATTERN.test(sessionId) || !projectDir || !text) {
    res.status(400).json({
      code: 'INVALID_PROMPT_REQUEST',
      error: 'Valid sessionId, project, and non-empty message text are required.',
    });
    return;
  }

  if (!opencodeRunning) {
    res.status(503).json({
      code: 'OPENCODE_NOT_RUNNING',
      error: opencodeLastError || 'opencode serve is not running.',
    });
    return;
  }

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  const streamAbort = new AbortController();
  let clientClosed = false;
  let finished = false;

  const finish = () => {
    if (!finished) {
      finished = true;
      streamAbort.abort();
      if (!clientClosed) res.end();
    }
  };

  req.on('close', () => {
    clientClosed = true;
    streamAbort.abort();
  });

  const workInfo = await resolveAgentWorkingDir(project, 'opencode');
  const query = `?directory=${encodeURIComponent(workInfo.cwd)}`;
  const doc = cachedDocSummary || (await fetchOpenApiDoc());
  const eventPath = doc.endpoints.eventStream ? `/event${query}` : `/global/event`;
  const promptBody: Record<string, unknown> = {
    parts: [{ type: 'text', text }],
  };
  if (providerID && modelID) {
    promptBody.model = { providerID, modelID };
  }

  const partTextById = new Map<string, string>();
  const seenToolIds = new Set<string>();
  let assistantMessageId: string | null = null;
  let totalDeltaEmitted = '';

  try {
    writeSseEvent(res, 'status', { state: 'connecting', eventPath });

    const eventRes = await fetch(`${OPENCODE_BASE_URL}${eventPath}`, {
      headers: opencodeAuthHeaders({ Accept: 'text/event-stream' }),
      signal: streamAbort.signal,
    });

    if (!eventRes.ok || !eventRes.body) {
      writeSseEvent(res, 'error', {
        message: `Could not open OpenCode event stream (${eventPath} returned HTTP ${eventRes.status}).`,
      });
      finish();
      return;
    }

    const promptEndpoint = doc.endpoints.promptAsync
      ? `/session/${encodeURIComponent(sessionId)}/prompt_async${query}`
      : `/session/${encodeURIComponent(sessionId)}/message${query}`;

    const promptPromise = fetch(`${OPENCODE_BASE_URL}${promptEndpoint}`, {
      method: 'POST',
      headers: opencodeAuthHeaders({ 'Content-Type': 'application/json', Accept: 'application/json' }),
      body: JSON.stringify(promptBody),
      signal: streamAbort.signal,
    }).then(async (pRes) => {
      if (!pRes.ok) {
        const errBody = await pRes.text().catch(() => '');
        throw new Error(`OpenCode prompt failed (HTTP ${pRes.status}): ${errBody.slice(0, 240)}`);
      }
      writeSseEvent(res, 'status', { state: 'streaming', promptEndpoint });
      if (!doc.endpoints.promptAsync) {
        const msgJson = await pRes.json().catch(() => null);
        if (msgJson && typeof msgJson === 'object' && Array.isArray((msgJson as { parts?: unknown[] }).parts)) {
          for (const part of (msgJson as { parts: Array<Record<string, unknown>> }).parts) {
            if (part.type === 'text' && typeof part.text === 'string' && !totalDeltaEmitted) {
              totalDeltaEmitted = part.text;
              writeSseEvent(res, 'delta', { text: part.text });
            }
          }
        }
        writeSseEvent(res, 'done', { sessionId, reason: 'sync_complete' });
        finish();
      }
    });

    promptPromise.catch((err) => {
      if (!finished && !clientClosed) {
        writeSseEvent(res, 'error', {
          message: err instanceof Error ? err.message : 'Prompt dispatch failed.',
        });
        finish();
      }
    });

    const reader = eventRes.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    while (!finished && !clientClosed) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let sepIndex = buffer.indexOf('\n\n');
      while (sepIndex !== -1) {
        const rawBlock = buffer.slice(0, sepIndex);
        buffer = buffer.slice(sepIndex + 2);
        sepIndex = buffer.indexOf('\n\n');

        const dataLines = rawBlock
          .split('\n')
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trim());
        if (dataLines.length === 0) continue;

        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(dataLines.join('\n')) as Record<string, unknown>;
        } catch {
          continue;
        }

        const event = unwrapOpenCodeEvent(parsed);
        if (!event) continue;

        const props = event.properties;
        const eventSessionId =
          (typeof props.sessionID === 'string' && props.sessionID) ||
          (props.info && typeof (props.info as Record<string, unknown>).sessionID === 'string'
            ? ((props.info as Record<string, unknown>).sessionID as string)
            : '') ||
          (props.part && typeof (props.part as Record<string, unknown>).sessionID === 'string'
            ? ((props.part as Record<string, unknown>).sessionID as string)
            : '');

        if (eventSessionId && eventSessionId !== sessionId) continue;

        if (event.type === 'message.updated' && props.info && typeof props.info === 'object') {
          const info = props.info as Record<string, unknown>;
          if (info.role === 'assistant' && typeof info.id === 'string') {
            assistantMessageId = info.id;
          }
          if (info.error && typeof info.error === 'object') {
            const errObj = info.error as Record<string, unknown>;
            const dataObj = errObj.data as Record<string, unknown> | undefined;
            const message =
              (dataObj && typeof dataObj.message === 'string' && dataObj.message) ||
              (typeof errObj.name === 'string' && errObj.name) ||
              'Agent reported an error.';
            writeSseEvent(res, 'error', { message });
            finish();
            return;
          }
        } else if (event.type === 'message.part.delta') {
          const field = typeof props.field === 'string' ? props.field : 'text';
          const delta = typeof props.delta === 'string' ? props.delta : '';
          const msgId = typeof props.messageID === 'string' ? props.messageID : '';
          if (field === 'text' && delta && (!assistantMessageId || !msgId || msgId === assistantMessageId)) {
            totalDeltaEmitted += delta;
            writeSseEvent(res, 'delta', { text: delta });
          }
        } else if (event.type === 'message.part.updated' && props.part && typeof props.part === 'object') {
          const part = props.part as Record<string, unknown>;
          const partId = typeof part.id === 'string' ? part.id : '';
          const msgId = typeof part.messageID === 'string' ? part.messageID : '';
          const isAssistant = assistantMessageId ? msgId === assistantMessageId : true;

          if (part.type === 'text' && typeof part.text === 'string' && isAssistant) {
            const prevText = partTextById.get(partId) || '';
            const nextText = part.text;
            if (nextText.startsWith(prevText) && nextText.length > prevText.length) {
              const diff = nextText.slice(prevText.length);
              partTextById.set(partId, nextText);
              if (!totalDeltaEmitted.endsWith(diff)) {
                totalDeltaEmitted += diff;
                writeSseEvent(res, 'delta', { text: diff });
              }
            } else if (!prevText && nextText) {
              partTextById.set(partId, nextText);
            }
          } else if (part.type === 'tool' && typeof part.tool === 'string') {
            const state = (part.state && typeof part.state === 'object'
              ? (part.state as Record<string, unknown>)
              : {}) as Record<string, unknown>;
            const status = typeof state.status === 'string' ? state.status : 'running';
            const key = `${partId}:${status}`;
            if (!seenToolIds.has(key)) {
              seenToolIds.add(key);
              writeSseEvent(res, 'tool', {
                id: partId || key,
                tool: part.tool,
                status,
                title: typeof state.title === 'string' ? state.title : undefined,
              });
            }
          }
        } else if (event.type === 'session.error') {
          const errObj = (props.error && typeof props.error === 'object'
            ? (props.error as Record<string, unknown>)
            : {}) as Record<string, unknown>;
          const dataObj = errObj.data as Record<string, unknown> | undefined;
          writeSseEvent(res, 'error', {
            message:
              (dataObj && typeof dataObj.message === 'string' && dataObj.message) ||
              (typeof errObj.message === 'string' && errObj.message) ||
              'OpenCode session error.',
          });
          finish();
          return;
        } else if (event.type === 'session.idle') {
          writeSseEvent(res, 'done', { sessionId, reason: 'idle' });
          finish();
          return;
        } else if (event.type === 'session.status' && props.status && typeof props.status === 'object') {
          const st = props.status as Record<string, unknown>;
          if (st.type === 'idle') {
            writeSseEvent(res, 'done', { sessionId, reason: 'idle' });
            finish();
            return;
          }
        }
      }
    }

    if (!finished && !clientClosed) {
      writeSseEvent(res, 'done', { sessionId, reason: 'stream_closed' });
      finish();
    }
  } catch (error) {
    if (!finished && !clientClosed) {
      const isAbort = error instanceof Error && error.name === 'AbortError';
      if (!isAbort) {
        writeSseEvent(res, 'error', {
          message: error instanceof Error ? error.message.slice(0, 200) : 'Event stream interrupted.',
        });
      }
      finish();
    }
  }
});

// --- Phase 5: Separated Agent Config, Backups, Instructions, Permissions, Skills, Plugins & Resource Usage ---

type ManagedAgent = 'opencode' | 'agy';

const EXT_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,62}$/;
const PLUGIN_FILENAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}\.(js|mjs|cjs|ts)$/;
const BACKUP_NAME_PATTERN = /^[A-Za-z0-9._-]{1,128}\.bak$/;
const PERMISSION_VALUES = new Set(['allow', 'ask', 'deny']);
const ALLOWED_OPENCODE_PERM_KEYS = ['*', 'read', 'edit', 'glob', 'grep', 'bash', 'skill', 'webfetch'] as const;

function getAgentPaths(agent: ManagedAgent) {
  if (agent === 'agy') {
    return {
      agent,
      configDir: AGY_CONFIG_DIR,
      configFile: AGY_SETTINGS_FILE,
      instructionsFile: AGY_INSTRUCTIONS_FILE,
      skillsDir: AGY_SKILLS_DIR,
      pluginsDir: AGY_PLUGINS_DIR,
      backupsDir: AGY_BACKUPS_DIR,
    };
  }
  return {
    agent,
    configDir: OPENCODE_CONFIG_DIR,
    configFile: OPENCODE_CONFIG_FILE,
    instructionsFile: OPENCODE_INSTRUCTIONS_FILE,
    skillsDir: OPENCODE_SKILLS_DIR,
    pluginsDir: OPENCODE_PLUGINS_DIR,
    backupsDir: OPENCODE_BACKUPS_DIR,
  };
}

function parseManagedAgent(value: unknown): ManagedAgent | null {
  if (value === 'opencode' || value === 'agy') return value;
  return null;
}

function safeResolveChild(baseDir: string, entryName: string): string | null {
  if (!entryName || entryName.includes('..') || entryName.includes('/') || entryName.includes('\\')) {
    return null;
  }
  const resolved = path.resolve(baseDir, entryName);
  const boundary = baseDir.endsWith(path.sep) ? baseDir : `${baseDir}${path.sep}`;
  if (!resolved.startsWith(boundary)) return null;
  return resolved;
}

async function atomicWriteFile(filePath: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmpFile = `${filePath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  await fs.writeFile(tmpFile, content, { encoding: 'utf8', mode: 0o600 });
  await fs.rename(tmpFile, filePath);
}

async function backupFileIfExists(filePath: string, backupsDir: string): Promise<string | null> {
  try {
    await fs.access(filePath, fsConstants.R_OK);
  } catch {
    return null;
  }
  await fs.mkdir(backupsDir, { recursive: true });
  const baseName = path.basename(filePath);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupName = `${baseName}.${stamp}.bak`;
  const backupPath = path.join(backupsDir, backupName);
  await fs.copyFile(filePath, backupPath);

  // Retain up to 20 backups per agent directory.
  const entries = await fs.readdir(backupsDir).catch(() => [] as string[]);
  const matching = entries.filter((name) => name.endsWith('.bak')).sort();
  while (matching.length > 20) {
    const oldest = matching.shift();
    if (oldest) {
      await fs.rm(path.join(backupsDir, oldest), { force: true }).catch(() => undefined);
    }
  }
  return backupName;
}

async function listBackups(backupsDir: string) {
  try {
    const entries = await fs.readdir(backupsDir, { withFileTypes: true });
    const items: Array<{ name: string; size: number; createdAt: string }> = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.bak')) continue;
      const fullPath = path.join(backupsDir, entry.name);
      const stat = await fs.stat(fullPath).catch(() => null);
      if (!stat) continue;
      items.push({
        name: entry.name,
        size: stat.size,
        createdAt: stat.mtime.toISOString(),
      });
    }
    return items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  } catch {
    return [];
  }
}

function validateAgentConfigJson(
  agent: ManagedAgent,
  rawText: string
): { valid: boolean; error: string | null; parsed: Record<string, unknown> | null } {
  if (rawText.includes('\0')) {
    return { valid: false, error: 'Config content contains invalid NUL bytes.', parsed: null };
  }
  if (Buffer.byteLength(rawText, 'utf8') > 128 * 1024) {
    return { valid: false, error: 'Config file exceeds 128 KB limit.', parsed: null };
  }
  let parsedUnknown: unknown;
  try {
    parsedUnknown = JSON.parse(rawText);
  } catch (err) {
    return {
      valid: false,
      error: `Invalid JSON syntax: ${err instanceof Error ? err.message : 'parse error'}`,
      parsed: null,
    };
  }
  if (!parsedUnknown || typeof parsedUnknown !== 'object' || Array.isArray(parsedUnknown)) {
    return { valid: false, error: 'Top-level config must be a JSON object ({ ... }).', parsed: null };
  }
  const obj = parsedUnknown as Record<string, unknown>;

  if (agent === 'opencode') {
    if (obj.plugins !== undefined) {
      if (!Array.isArray(obj.plugins)) {
        return { valid: false, error: '"plugins" must be an array of package names, paths, or { package } objects.', parsed: null };
      }
      for (const item of obj.plugins) {
        if (typeof item === 'string') {
          if (!item.trim() || item.length > 260) {
            return { valid: false, error: 'Each string entry in "plugins" must be non-empty and under 260 characters.', parsed: null };
          }
        } else if (item && typeof item === 'object' && !Array.isArray(item)) {
          const pkg = (item as Record<string, unknown>).package;
          if (typeof pkg !== 'string' || !pkg.trim()) {
            return { valid: false, error: 'Object entries in "plugins" must contain a non-empty "package" string.', parsed: null };
          }
        } else {
          return { valid: false, error: 'Invalid entry type inside "plugins".', parsed: null };
        }
      }
    }
    if (obj.permission !== undefined) {
      if (!obj.permission || typeof obj.permission !== 'object' || Array.isArray(obj.permission)) {
        return { valid: false, error: '"permission" must be a JSON object.', parsed: null };
      }
      for (const [k, v] of Object.entries(obj.permission as Record<string, unknown>)) {
        if (typeof v === 'string') {
          if (!PERMISSION_VALUES.has(v)) {
            return { valid: false, error: `Invalid permission "${v}" for "${k}". Use "allow", "ask", or "deny".`, parsed: null };
          }
        } else if (v && typeof v === 'object' && !Array.isArray(v)) {
          for (const [subKey, subVal] of Object.entries(v as Record<string, unknown>)) {
            if (typeof subVal !== 'string' || !PERMISSION_VALUES.has(subVal)) {
              return {
                valid: false,
                error: `Invalid permission "${String(subVal)}" for "${k}.${subKey}". Use "allow", "ask", or "deny".`,
                parsed: null,
              };
            }
          }
        } else {
          return { valid: false, error: `Permission "${k}" must be "allow", "ask", "deny", or a pattern object.`, parsed: null };
        }
      }
    }
    if (obj.instructions !== undefined) {
      if (!Array.isArray(obj.instructions) || !obj.instructions.every((i) => typeof i === 'string')) {
        return { valid: false, error: '"instructions" must be an array of file paths/globs.', parsed: null };
      }
    }
  } else {
    if (obj.mode !== undefined && obj.mode !== 'plan' && obj.mode !== 'accept-edits' && obj.mode !== 'auto') {
      return { valid: false, error: '"mode" must be "plan", "accept-edits", or "auto".', parsed: null };
    }
    if (obj.permissions !== undefined) {
      if (!obj.permissions || typeof obj.permissions !== 'object' || Array.isArray(obj.permissions)) {
        return { valid: false, error: '"permissions" must be a JSON object with allow/ask/deny arrays.', parsed: null };
      }
      const pObj = obj.permissions as Record<string, unknown>;
      for (const bucket of ['allow', 'ask', 'deny']) {
        if (pObj[bucket] !== undefined) {
          if (!Array.isArray(pObj[bucket]) || !(pObj[bucket] as unknown[]).every((r) => typeof r === 'string')) {
            return { valid: false, error: `"permissions.${bucket}" must be an array of rule strings.`, parsed: null };
          }
        }
      }
    }
  }

  return { valid: true, error: null, parsed: obj };
}

function parseSkillFrontmatter(content: string): { name: string; description: string; hasFrontmatter: boolean } {
  const normalized = content.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) {
    return { name: '', description: '', hasFrontmatter: false };
  }
  const endIdx = normalized.indexOf('\n---', 4);
  if (endIdx === -1) {
    return { name: '', description: '', hasFrontmatter: false };
  }
  const frontmatter = normalized.slice(4, endIdx);
  let name = '';
  let description = '';
  for (const line of frontmatter.split('\n')) {
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim().replace(/^["']|["']$/g, '');
    if (key === 'name') name = val;
    if (key === 'description') description = val;
  }
  return { name, description, hasFrontmatter: true };
}

async function listAgentSkills(agent: ManagedAgent) {
  const paths = getAgentPaths(agent);
  const skills: Array<{
    id: string;
    agent: ManagedAgent;
    name: string;
    description: string;
    path: string;
    hasScripts: boolean;
    extraFiles: string[];
    size: number;
    modifiedAt: string;
  }> = [];

  try {
    const entries = await fs.readdir(paths.skillsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const skillDir = path.join(paths.skillsDir, entry.name);
      const skillFile = path.join(skillDir, 'SKILL.md');
      try {
        const [stat, content, inner] = await Promise.all([
          fs.stat(skillFile),
          fs.readFile(skillFile, 'utf8'),
          fs.readdir(skillDir).catch(() => [] as string[]),
        ]);
        const fm = parseSkillFrontmatter(content);
        const extraFiles = inner.filter((f) => f !== 'SKILL.md').sort();
        const hasScripts = extraFiles.some((f) =>
          f === 'scripts' || /\.(sh|py|js|mjs|cjs|ts)$/i.test(f)
        );
        skills.push({
          id: entry.name,
          agent,
          name: fm.name || entry.name,
          description: fm.description || 'No description in SKILL.md frontmatter.',
          path: skillFile,
          hasScripts,
          extraFiles,
          size: stat.size,
          modifiedAt: stat.mtime.toISOString(),
        });
      } catch {
        // Ignore directories missing SKILL.md
      }
    }
  } catch {
    // Directory not created yet
  }
  return skills.sort((a, b) => a.id.localeCompare(b.id));
}

async function listAgentPlugins(agent: ManagedAgent) {
  const paths = getAgentPaths(agent);
  const plugins: Array<{
    id: string;
    agent: ManagedAgent;
    name: string;
    source: 'local_file' | 'config_package' | 'plugin_dir';
    pathOrSpec: string;
    description: string;
    hasExecutableCode: boolean;
    size: number | null;
    modifiedAt: string | null;
  }> = [];

  if (agent === 'opencode') {
    // Local JS/TS plugin files under ~/.config/opencode/plugins/
    try {
      const entries = await fs.readdir(paths.pluginsDir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue;
        const fullPath = path.join(paths.pluginsDir, entry.name);
        const stat = await fs.stat(fullPath).catch(() => null);
        if (!stat || !entry.isFile()) continue;
        plugins.push({
          id: `file:${entry.name}`,
          agent,
          name: entry.name,
          source: 'local_file',
          pathOrSpec: fullPath,
          description: 'Local OpenCode JS/TS plugin module (executes code inside OpenCode).',
          hasExecutableCode: true,
          size: stat.size,
          modifiedAt: stat.mtime.toISOString(),
        });
      }
    } catch {
      // Ignore
    }

    // Package/path entries declared in ~/.config/opencode/opencode.json "plugins"
    try {
      const raw = await fs.readFile(paths.configFile, 'utf8');
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (Array.isArray(parsed.plugins)) {
        for (const item of parsed.plugins) {
          const spec =
            typeof item === 'string'
              ? item.trim()
              : item && typeof item === 'object' && typeof (item as Record<string, unknown>).package === 'string'
                ? String((item as Record<string, unknown>).package).trim()
                : '';
          if (!spec) continue;
          plugins.push({
            id: `pkg:${encodeURIComponent(spec)}`,
            agent,
            name: spec,
            source: 'config_package',
            pathOrSpec: spec,
            description: 'Configured in opencode.json "plugins" array (executes plugin code).',
            hasExecutableCode: true,
            size: null,
            modifiedAt: null,
          });
        }
      }
    } catch {
      // Ignore missing/invalid config
    }
  } else {
    // Antigravity plugin bundles under ~/.gemini/config/plugins/<plugin-id>/plugin.json
    try {
      const entries = await fs.readdir(paths.pluginsDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
        const dirPath = path.join(paths.pluginsDir, entry.name);
        const manifestPath = path.join(dirPath, 'plugin.json');
        const stat = await fs.stat(manifestPath).catch(() => null);
        if (!stat) continue;
        let name = entry.name;
        let description = 'Antigravity plugin bundle (may configure MCP servers or hooks).';
        try {
          const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8')) as Record<string, unknown>;
          if (typeof manifest.name === 'string' && manifest.name.trim()) name = manifest.name.trim();
          if (typeof manifest.description === 'string' && manifest.description.trim()) {
            description = manifest.description.trim();
          }
        } catch {
          description = 'Invalid plugin.json manifest.';
        }
        const inner = await fs.readdir(dirPath).catch(() => [] as string[]);
        const hasExecutableCode = inner.some((f) => f === 'mcp.json' || f === 'hooks.json' || f === 'scripts');
        plugins.push({
          id: entry.name,
          agent,
          name,
          source: 'plugin_dir',
          pathOrSpec: dirPath,
          description,
          hasExecutableCode,
          size: stat.size,
          modifiedAt: stat.mtime.toISOString(),
        });
      }
    } catch {
      // Ignore
    }
  }

  return plugins;
}

async function readCgroupMemory(): Promise<{ usedMb: number | null; limitMb: number | null }> {
  // cgroup v2
  try {
    const [curRaw, maxRaw] = await Promise.all([
      fs.readFile('/sys/fs/cgroup/memory.current', 'utf8'),
      fs.readFile('/sys/fs/cgroup/memory.max', 'utf8'),
    ]);
    const used = Number(curRaw.trim());
    const maxStr = maxRaw.trim();
    const limit = maxStr === 'max' ? null : Number(maxStr);
    return {
      usedMb: Number.isFinite(used) ? Math.round(used / (1024 * 1024)) : null,
      limitMb: limit !== null && Number.isFinite(limit) && limit > 0 ? Math.round(limit / (1024 * 1024)) : null,
    };
  } catch {
    // Fallback to cgroup v1
  }
  try {
    const [curRaw, maxRaw] = await Promise.all([
      fs.readFile('/sys/fs/cgroup/memory/memory.usage_in_bytes', 'utf8'),
      fs.readFile('/sys/fs/cgroup/memory/memory.limit_in_bytes', 'utf8'),
    ]);
    const used = Number(curRaw.trim());
    const limit = Number(maxRaw.trim());
    return {
      usedMb: Number.isFinite(used) ? Math.round(used / (1024 * 1024)) : null,
      limitMb: Number.isFinite(limit) && limit > 0 && limit < 1e15 ? Math.round(limit / (1024 * 1024)) : null,
    };
  } catch {
    return { usedMb: null, limitMb: null };
  }
}

app.get('/internal/resources', async (_req: Request, res: Response) => {
  const mem = process.memoryUsage();
  const [load1, load5, load15] = os.loadavg();
  const cgroup = await readCgroupMemory();
  let diskTotalMb: number | null = null;
  let diskUsedMb: number | null = null;
  let diskFreeMb: number | null = null;

  try {
    const stat = await fs.statfs(WORKSPACE_DIR);
    const totalBytes = Number(stat.blocks) * Number(stat.bsize);
    const availBytes = Number(stat.bavail) * Number(stat.bsize);
    diskTotalMb = Math.round(totalBytes / (1024 * 1024));
    diskFreeMb = Math.round(availBytes / (1024 * 1024));
    diskUsedMb = Math.max(0, diskTotalMb - diskFreeMb);
  } catch {
    // Ignore if statfs unsupported
  }

  let runningDevServers = 0;
  for (const s of devServers.values()) {
    if (s.status === 'running' || s.status === 'starting') runningDevServers += 1;
  }

  res.json({
    checkedAt: new Date().toISOString(),
    uptimeSeconds: Math.floor(process.uptime()),
    cpu: {
      count: os.cpus().length,
      loadAvg1m: Number(load1.toFixed(2)),
      loadAvg5m: Number(load5.toFixed(2)),
      loadAvg15m: Number(load15.toFixed(2)),
    },
    memory: {
      sandboxRssMb: Math.round(mem.rss / (1024 * 1024)),
      sandboxHeapUsedMb: Math.round(mem.heapUsed / (1024 * 1024)),
      containerUsedMb: cgroup.usedMb,
      containerLimitMb: cgroup.limitMb,
      hostTotalMb: Math.round(os.totalmem() / (1024 * 1024)),
      hostFreeMb: Math.round(os.freemem() / (1024 * 1024)),
    },
    disk: {
      workspacePath: WORKSPACE_DIR,
      totalMb: diskTotalMb,
      usedMb: diskUsedMb,
      freeMb: diskFreeMb,
    },
    processes: {
      opencodeRunning,
      activeAgyRuns: activeAgyRuns.size,
      runningDevServers,
    },
  });
});

// Agent global instructions (OpenCode AGENTS.md vs Antigravity GEMINI.md)
app.get('/internal/agents/:agent/instructions', async (req: Request, res: Response) => {
  const agent = parseManagedAgent(req.params.agent);
  if (!agent) {
    res.status(400).json({ code: 'INVALID_AGENT', error: 'Agent must be opencode or agy.' });
    return;
  }
  const paths = getAgentPaths(agent);
  const backups = await listBackups(paths.backupsDir);
  try {
    const [stat, content] = await Promise.all([
      fs.stat(paths.instructionsFile),
      fs.readFile(paths.instructionsFile, 'utf8'),
    ]);
    res.json({
      agent,
      path: paths.instructionsFile,
      exists: true,
      content,
      size: stat.size,
      modifiedAt: stat.mtime.toISOString(),
      backups,
    });
  } catch {
    res.json({
      agent,
      path: paths.instructionsFile,
      exists: false,
      content: '',
      size: 0,
      modifiedAt: null,
      backups,
    });
  }
});

app.put('/internal/agents/:agent/instructions', async (req: Request, res: Response) => {
  const agent = parseManagedAgent(req.params.agent);
  if (!agent) {
    res.status(400).json({ code: 'INVALID_AGENT', error: 'Agent must be opencode or agy.' });
    return;
  }
  const content = typeof req.body?.content === 'string' ? req.body.content : null;
  if (content === null) {
    res.status(400).json({ code: 'INVALID_CONTENT', error: 'Instructions content must be a string.' });
    return;
  }
  if (content.includes('\0')) {
    res.status(400).json({ code: 'INVALID_CONTENT', error: 'Instructions cannot contain NUL bytes.' });
    return;
  }
  if (Buffer.byteLength(content, 'utf8') > 64 * 1024) {
    res.status(400).json({ code: 'CONTENT_TOO_LARGE', error: 'Instructions file must be 64 KB or smaller.' });
    return;
  }
  const paths = getAgentPaths(agent);
  const backupName = await backupFileIfExists(paths.instructionsFile, paths.backupsDir);
  await atomicWriteFile(paths.instructionsFile, content);
  const stat = await fs.stat(paths.instructionsFile);
  res.json({
    agent,
    path: paths.instructionsFile,
    exists: true,
    content,
    size: stat.size,
    modifiedAt: stat.mtime.toISOString(),
    backupCreated: backupName,
    backups: await listBackups(paths.backupsDir),
  });
});

// Agent raw config JSON (opencode.json vs antigravity-cli/settings.json) with backup & validation
app.get('/internal/agents/:agent/config', async (req: Request, res: Response) => {
  const agent = parseManagedAgent(req.params.agent);
  if (!agent) {
    res.status(400).json({ code: 'INVALID_AGENT', error: 'Agent must be opencode or agy.' });
    return;
  }
  const paths = getAgentPaths(agent);
  const backups = await listBackups(paths.backupsDir);
  try {
    const content = await fs.readFile(paths.configFile, 'utf8');
    const check = validateAgentConfigJson(agent, content);
    res.json({
      agent,
      path: paths.configFile,
      exists: true,
      content,
      validJson: check.valid,
      validationError: check.error,
      backups,
    });
  } catch {
    const starter =
      agent === 'opencode'
        ? JSON.stringify({ $schema: 'https://opencode.ai/config.json', permission: {}, plugins: [] }, null, 2)
        : JSON.stringify({ mode: 'accept-edits', permissions: { allow: ['read_file(/workspace/)', 'write_file(/workspace/)'] } }, null, 2);
    res.json({
      agent,
      path: paths.configFile,
      exists: false,
      content: starter,
      validJson: true,
      validationError: null,
      backups,
    });
  }
});

app.put('/internal/agents/:agent/config', async (req: Request, res: Response) => {
  const agent = parseManagedAgent(req.params.agent);
  if (!agent) {
    res.status(400).json({ code: 'INVALID_AGENT', error: 'Agent must be opencode or agy.' });
    return;
  }
  const content = typeof req.body?.content === 'string' ? req.body.content : '';
  const check = validateAgentConfigJson(agent, content);
  if (!check.valid || !check.parsed) {
    res.status(400).json({
      code: 'INVALID_CONFIG',
      error: check.error || 'Configuration failed validation.',
    });
    return;
  }
  const paths = getAgentPaths(agent);
  const backupName = await backupFileIfExists(paths.configFile, paths.backupsDir);
  const formatted = `${JSON.stringify(check.parsed, null, 2)}\n`;
  await atomicWriteFile(paths.configFile, formatted);
  res.json({
    agent,
    path: paths.configFile,
    exists: true,
    content: formatted,
    validJson: true,
    validationError: null,
    backupCreated: backupName,
    backups: await listBackups(paths.backupsDir),
  });
});

app.post('/internal/agents/:agent/config/restore', async (req: Request, res: Response) => {
  const agent = parseManagedAgent(req.params.agent);
  const backupName = typeof req.body?.backupName === 'string' ? req.body.backupName.trim() : '';
  if (!agent || !BACKUP_NAME_PATTERN.test(backupName)) {
    res.status(400).json({ code: 'INVALID_BACKUP', error: 'Valid agent and backup filename are required.' });
    return;
  }
  const paths = getAgentPaths(agent);
  const backupPath = safeResolveChild(paths.backupsDir, backupName);
  if (!backupPath) {
    res.status(400).json({ code: 'INVALID_BACKUP', error: 'Invalid backup path.' });
    return;
  }
  try {
    const content = await fs.readFile(backupPath, 'utf8');
    const isInstructions = backupName.startsWith('AGENTS.md.') || backupName.startsWith('GEMINI.md.');
    if (isInstructions) {
      await backupFileIfExists(paths.instructionsFile, paths.backupsDir);
      await atomicWriteFile(paths.instructionsFile, content);
      res.json({ ok: true, restored: backupName, target: paths.instructionsFile, content });
      return;
    }
    const check = validateAgentConfigJson(agent, content);
    if (!check.valid) {
      res.status(400).json({ code: 'INVALID_BACKUP_CONFIG', error: `Backup failed validation: ${check.error}` });
      return;
    }
    await backupFileIfExists(paths.configFile, paths.backupsDir);
    await atomicWriteFile(paths.configFile, content);
    res.json({ ok: true, restored: backupName, target: paths.configFile, content });
  } catch {
    res.status(404).json({ code: 'BACKUP_NOT_FOUND', error: 'Backup file not found.' });
  }
});

// OpenCode permissions stored in ~/.config/opencode/opencode.json
app.get('/internal/opencode/permissions', async (_req: Request, res: Response) => {
  const permissions: Record<string, 'allow' | 'ask' | 'deny'> = {};
  try {
    const raw = await fs.readFile(OPENCODE_CONFIG_FILE, 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed.permission && typeof parsed.permission === 'object' && !Array.isArray(parsed.permission)) {
      for (const key of ALLOWED_OPENCODE_PERM_KEYS) {
        const val = (parsed.permission as Record<string, unknown>)[key];
        if (typeof val === 'string' && PERMISSION_VALUES.has(val)) {
          permissions[key] = val as 'allow' | 'ask' | 'deny';
        }
      }
    }
  } catch {
    // Missing or unreadable config
  }
  res.json({
    path: OPENCODE_CONFIG_FILE,
    permissions,
    backups: await listBackups(OPENCODE_BACKUPS_DIR),
  });
});

app.put('/internal/opencode/permissions', async (req: Request, res: Response) => {
  const incoming = req.body?.permissions;
  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) {
    res.status(400).json({ code: 'INVALID_PERMISSIONS', error: 'Permissions must be an object.' });
    return;
  }

  let existing: Record<string, unknown> = { $schema: 'https://opencode.ai/config.json' };
  try {
    const raw = await fs.readFile(OPENCODE_CONFIG_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      existing = parsed as Record<string, unknown>;
    }
  } catch {
    // Start fresh
  }

  const nextPermissionObj: Record<string, unknown> =
    existing.permission && typeof existing.permission === 'object' && !Array.isArray(existing.permission)
      ? { ...(existing.permission as Record<string, unknown>) }
      : {};

  for (const key of ALLOWED_OPENCODE_PERM_KEYS) {
    const val = (incoming as Record<string, unknown>)[key];
    if (val === undefined || val === '' || val === null) {
      delete nextPermissionObj[key];
    } else if (typeof val === 'string' && PERMISSION_VALUES.has(val)) {
      nextPermissionObj[key] = val;
    } else {
      res.status(400).json({
        code: 'INVALID_PERMISSION_VALUE',
        error: `Permission "${key}" must be "allow", "ask", "deny", or empty.`,
      });
      return;
    }
  }

  const nextConfig: Record<string, unknown> = {
    ...existing,
    permission: nextPermissionObj,
  };
  const formatted = `${JSON.stringify(nextConfig, null, 2)}\n`;
  const check = validateAgentConfigJson('opencode', formatted);
  if (!check.valid) {
    res.status(400).json({ code: 'INVALID_CONFIG', error: check.error || 'Validation failed.' });
    return;
  }

  const backupName = await backupFileIfExists(OPENCODE_CONFIG_FILE, OPENCODE_BACKUPS_DIR);
  await atomicWriteFile(OPENCODE_CONFIG_FILE, formatted);
  res.json({
    path: OPENCODE_CONFIG_FILE,
    permissions: nextPermissionObj,
    backupCreated: backupName,
    backups: await listBackups(OPENCODE_BACKUPS_DIR),
  });
});

// Separate Skills & Plugins endpoints per agent
app.get('/internal/agents/:agent/extensions', async (req: Request, res: Response) => {
  const agent = parseManagedAgent(req.params.agent);
  if (!agent) {
    res.status(400).json({ code: 'INVALID_AGENT', error: 'Agent must be opencode or agy.' });
    return;
  }
  const paths = getAgentPaths(agent);
  const [skills, plugins, backups] = await Promise.all([
    listAgentSkills(agent),
    listAgentPlugins(agent),
    listBackups(paths.backupsDir),
  ]);
  res.json({
    agent,
    configDir: paths.configDir,
    configFile: paths.configFile,
    instructionsFile: paths.instructionsFile,
    skillsDir: paths.skillsDir,
    pluginsDir: paths.pluginsDir,
    skills,
    plugins,
    backups,
  });
});

app.get('/internal/agents/:agent/skills/:id', async (req: Request, res: Response) => {
  const agent = parseManagedAgent(req.params.agent);
  const id = typeof req.params.id === 'string' ? req.params.id.trim() : '';
  if (!agent || !EXT_ID_PATTERN.test(id)) {
    res.status(400).json({ code: 'INVALID_SKILL', error: 'Invalid agent or skill ID.' });
    return;
  }
  const paths = getAgentPaths(agent);
  const skillDir = safeResolveChild(paths.skillsDir, id);
  if (!skillDir) {
    res.status(400).json({ code: 'INVALID_SKILL', error: 'Invalid skill path.' });
    return;
  }
  const skillFile = path.join(skillDir, 'SKILL.md');
  try {
    const [stat, content, inner] = await Promise.all([
      fs.stat(skillFile),
      fs.readFile(skillFile, 'utf8'),
      fs.readdir(skillDir).catch(() => [] as string[]),
    ]);
    const fm = parseSkillFrontmatter(content);
    const extraFiles = inner.filter((f) => f !== 'SKILL.md').sort();
    res.json({
      id,
      agent,
      name: fm.name || id,
      description: fm.description || '',
      path: skillFile,
      hasScripts: extraFiles.some((f) => f === 'scripts' || /\.(sh|py|js|mjs|cjs|ts)$/i.test(f)),
      extraFiles,
      size: stat.size,
      modifiedAt: stat.mtime.toISOString(),
      content,
    });
  } catch {
    res.status(404).json({ code: 'SKILL_NOT_FOUND', error: 'Skill not found.' });
  }
});

app.post('/internal/agents/:agent/skills', async (req: Request, res: Response) => {
  const agent = parseManagedAgent(req.params.agent);
  const id = typeof req.body?.id === 'string' ? req.body.id.trim().toLowerCase() : '';
  const content = typeof req.body?.content === 'string' ? req.body.content : '';
  if (!agent) {
    res.status(400).json({ code: 'INVALID_AGENT', error: 'Agent must be opencode or agy.' });
    return;
  }
  if (!EXT_ID_PATTERN.test(id)) {
    res.status(400).json({
      code: 'INVALID_SKILL_ID',
      error: 'Skill ID must start with a lowercase letter or number and contain only lowercase letters, numbers, dots, underscores, or hyphens.',
    });
    return;
  }
  if (!content.trim() || content.includes('\0') || Buffer.byteLength(content, 'utf8') > 64 * 1024) {
    res.status(400).json({ code: 'INVALID_SKILL_CONTENT', error: 'SKILL.md content must be non-empty UTF-8 up to 64 KB.' });
    return;
  }
  const fm = parseSkillFrontmatter(content);
  if (!fm.hasFrontmatter || !fm.name || !fm.description) {
    res.status(400).json({
      code: 'INVALID_FRONTMATTER',
      error: 'SKILL.md must begin with YAML frontmatter (---) containing both "name" and "description".',
    });
    return;
  }

  const paths = getAgentPaths(agent);
  const skillDir = safeResolveChild(paths.skillsDir, id);
  if (!skillDir) {
    res.status(400).json({ code: 'INVALID_SKILL_ID', error: 'Invalid skill directory.' });
    return;
  }
  const skillFile = path.join(skillDir, 'SKILL.md');
  await backupFileIfExists(skillFile, paths.backupsDir);
  await atomicWriteFile(skillFile, content);
  const stat = await fs.stat(skillFile);
  res.status(201).json({
    ok: true,
    skill: {
      id,
      agent,
      name: fm.name,
      description: fm.description,
      path: skillFile,
      hasScripts: false,
      extraFiles: [],
      size: stat.size,
      modifiedAt: stat.mtime.toISOString(),
    },
  });
});

app.delete('/internal/agents/:agent/skills/:id', async (req: Request, res: Response) => {
  const agent = parseManagedAgent(req.params.agent);
  const id = typeof req.params.id === 'string' ? req.params.id.trim() : '';
  if (!agent || !EXT_ID_PATTERN.test(id)) {
    res.status(400).json({ code: 'INVALID_SKILL', error: 'Invalid agent or skill ID.' });
    return;
  }
  const paths = getAgentPaths(agent);
  const skillDir = safeResolveChild(paths.skillsDir, id);
  if (!skillDir) {
    res.status(400).json({ code: 'INVALID_SKILL', error: 'Invalid skill path.' });
    return;
  }
  await backupFileIfExists(path.join(skillDir, 'SKILL.md'), paths.backupsDir);
  await fs.rm(skillDir, { recursive: true, force: true });
  res.json({ ok: true, removed: id });
});

app.get('/internal/agents/:agent/plugins/:id', async (req: Request, res: Response) => {
  const agent = parseManagedAgent(req.params.agent);
  const rawId = typeof req.params.id === 'string' ? req.params.id.trim() : '';
  if (!agent || !rawId) {
    res.status(400).json({ code: 'INVALID_PLUGIN', error: 'Invalid agent or plugin ID.' });
    return;
  }
  const paths = getAgentPaths(agent);

  if (agent === 'opencode' && rawId.startsWith('file:')) {
    const fileName = rawId.slice(5);
    if (!PLUGIN_FILENAME_PATTERN.test(fileName)) {
      res.status(400).json({ code: 'INVALID_PLUGIN', error: 'Invalid plugin filename.' });
      return;
    }
    const fullPath = safeResolveChild(paths.pluginsDir, fileName);
    if (!fullPath) {
      res.status(400).json({ code: 'INVALID_PLUGIN', error: 'Invalid plugin path.' });
      return;
    }
    try {
      const [stat, content] = await Promise.all([fs.stat(fullPath), fs.readFile(fullPath, 'utf8')]);
      res.json({
        id: rawId,
        agent,
        name: fileName,
        source: 'local_file',
        pathOrSpec: fullPath,
        description: 'Local OpenCode JS/TS plugin module (executes code inside OpenCode).',
        hasExecutableCode: true,
        size: stat.size,
        modifiedAt: stat.mtime.toISOString(),
        content,
      });
    } catch {
      res.status(404).json({ code: 'PLUGIN_NOT_FOUND', error: 'Plugin file not found.' });
    }
    return;
  }

  if (agent === 'opencode' && rawId.startsWith('pkg:')) {
    const spec = decodeURIComponent(rawId.slice(4));
    res.json({
      id: rawId,
      agent,
      name: spec,
      source: 'config_package',
      pathOrSpec: spec,
      description: 'Declared in opencode.json "plugins" array.',
      hasExecutableCode: true,
      size: null,
      modifiedAt: null,
      content: JSON.stringify({ package: spec }, null, 2),
    });
    return;
  }

  if (agent === 'agy' && EXT_ID_PATTERN.test(rawId)) {
    const dirPath = safeResolveChild(paths.pluginsDir, rawId);
    if (!dirPath) {
      res.status(400).json({ code: 'INVALID_PLUGIN', error: 'Invalid plugin path.' });
      return;
    }
    const manifestPath = path.join(dirPath, 'plugin.json');
    try {
      const [stat, content] = await Promise.all([fs.stat(manifestPath), fs.readFile(manifestPath, 'utf8')]);
      res.json({
        id: rawId,
        agent,
        name: rawId,
        source: 'plugin_dir',
        pathOrSpec: dirPath,
        description: 'Antigravity plugin bundle manifest (plugin.json).',
        hasExecutableCode: true,
        size: stat.size,
        modifiedAt: stat.mtime.toISOString(),
        content,
      });
    } catch {
      res.status(404).json({ code: 'PLUGIN_NOT_FOUND', error: 'Antigravity plugin manifest not found.' });
    }
    return;
  }

  res.status(400).json({ code: 'INVALID_PLUGIN', error: 'Unsupported plugin ID.' });
});

app.post('/internal/agents/:agent/plugins', async (req: Request, res: Response) => {
  const agent = parseManagedAgent(req.params.agent);
  if (!agent) {
    res.status(400).json({ code: 'INVALID_AGENT', error: 'Agent must be opencode or agy.' });
    return;
  }
  if (req.body?.confirmCodeExecution !== true) {
    res.status(400).json({
      code: 'CODE_EXECUTION_WARNING_REQUIRED',
      error: 'You must explicitly confirm that plugins can execute code before installing or adding one.',
    });
    return;
  }

  const paths = getAgentPaths(agent);

  if (agent === 'opencode') {
    const kind = req.body?.kind === 'package' ? 'package' : 'local_file';
    if (kind === 'package') {
      const spec = typeof req.body?.packageSpec === 'string' ? req.body.packageSpec.trim() : '';
      if (!spec || spec.length > 260 || /[\s\0]/.test(spec)) {
        res.status(400).json({
          code: 'INVALID_PLUGIN_SPEC',
          error: 'Enter a valid npm package name or path with no whitespace.',
        });
        return;
      }
      let existing: Record<string, unknown> = { $schema: 'https://opencode.ai/config.json' };
      try {
        const parsed = JSON.parse(await fs.readFile(OPENCODE_CONFIG_FILE, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          existing = parsed as Record<string, unknown>;
        }
      } catch {
        // Start fresh
      }
      const list = Array.isArray(existing.plugins) ? [...existing.plugins] : [];
      if (!list.includes(spec)) list.push(spec);
      const formatted = `${JSON.stringify({ ...existing, plugins: list }, null, 2)}\n`;
      const check = validateAgentConfigJson('opencode', formatted);
      if (!check.valid) {
        res.status(400).json({ code: 'INVALID_CONFIG', error: check.error || 'Invalid opencode.json.' });
        return;
      }
      await backupFileIfExists(OPENCODE_CONFIG_FILE, OPENCODE_BACKUPS_DIR);
      await atomicWriteFile(OPENCODE_CONFIG_FILE, formatted);
      res.status(201).json({ ok: true, id: `pkg:${encodeURIComponent(spec)}` });
      return;
    }

    const fileName = typeof req.body?.fileName === 'string' ? req.body.fileName.trim() : '';
    const content = typeof req.body?.content === 'string' ? req.body.content : '';
    if (!PLUGIN_FILENAME_PATTERN.test(fileName)) {
      res.status(400).json({
        code: 'INVALID_PLUGIN_FILE',
        error: 'Plugin filename must end with .js, .mjs, .cjs, or .ts and contain no paths.',
      });
      return;
    }
    if (!content.trim() || content.includes('\0') || Buffer.byteLength(content, 'utf8') > 64 * 1024) {
      res.status(400).json({ code: 'INVALID_PLUGIN_CONTENT', error: 'Plugin code must be non-empty UTF-8 up to 64 KB.' });
      return;
    }
    const target = safeResolveChild(paths.pluginsDir, fileName);
    if (!target) {
      res.status(400).json({ code: 'INVALID_PLUGIN_FILE', error: 'Invalid plugin path.' });
      return;
    }
    await backupFileIfExists(target, paths.backupsDir);
    await atomicWriteFile(target, content);
    res.status(201).json({ ok: true, id: `file:${fileName}` });
    return;
  }

  // Antigravity plugin bundle (<plugin-id>/plugin.json)
  const id = typeof req.body?.id === 'string' ? req.body.id.trim().toLowerCase() : '';
  const manifestText = typeof req.body?.content === 'string' ? req.body.content : '';
  if (!EXT_ID_PATTERN.test(id)) {
    res.status(400).json({
      code: 'INVALID_PLUGIN_ID',
      error: 'Plugin ID must start with a lowercase letter or number (letters, numbers, dots, hyphens, underscores).',
    });
    return;
  }
  let parsedManifest: unknown;
  try {
    parsedManifest = JSON.parse(manifestText);
  } catch (err) {
    res.status(400).json({
      code: 'INVALID_PLUGIN_MANIFEST',
      error: `plugin.json is invalid JSON: ${err instanceof Error ? err.message : 'parse error'}`,
    });
    return;
  }
  if (!parsedManifest || typeof parsedManifest !== 'object' || Array.isArray(parsedManifest)) {
    res.status(400).json({ code: 'INVALID_PLUGIN_MANIFEST', error: 'plugin.json must be a JSON object.' });
    return;
  }
  const dirPath = safeResolveChild(paths.pluginsDir, id);
  if (!dirPath) {
    res.status(400).json({ code: 'INVALID_PLUGIN_ID', error: 'Invalid plugin directory.' });
    return;
  }
  const manifestPath = path.join(dirPath, 'plugin.json');
  await backupFileIfExists(manifestPath, paths.backupsDir);
  await atomicWriteFile(manifestPath, `${JSON.stringify(parsedManifest, null, 2)}\n`);
  res.status(201).json({ ok: true, id });
});

app.delete('/internal/agents/:agent/plugins/:id', async (req: Request, res: Response) => {
  const agent = parseManagedAgent(req.params.agent);
  const rawId = typeof req.params.id === 'string' ? req.params.id.trim() : '';
  if (!agent || !rawId) {
    res.status(400).json({ code: 'INVALID_PLUGIN', error: 'Invalid agent or plugin ID.' });
    return;
  }
  const paths = getAgentPaths(agent);

  if (agent === 'opencode' && rawId.startsWith('file:')) {
    const fileName = rawId.slice(5);
    if (!PLUGIN_FILENAME_PATTERN.test(fileName)) {
      res.status(400).json({ code: 'INVALID_PLUGIN', error: 'Invalid plugin filename.' });
      return;
    }
    const target = safeResolveChild(paths.pluginsDir, fileName);
    if (!target) {
      res.status(400).json({ code: 'INVALID_PLUGIN', error: 'Invalid plugin path.' });
      return;
    }
    await backupFileIfExists(target, paths.backupsDir);
    await fs.rm(target, { force: true });
    res.json({ ok: true, removed: rawId });
    return;
  }

  if (agent === 'opencode' && rawId.startsWith('pkg:')) {
    const spec = decodeURIComponent(rawId.slice(4));
    try {
      const parsed = JSON.parse(await fs.readFile(OPENCODE_CONFIG_FILE, 'utf8')) as Record<string, unknown>;
      if (Array.isArray(parsed.plugins)) {
        const filtered = parsed.plugins.filter((item) => {
          if (typeof item === 'string') return item.trim() !== spec;
          if (item && typeof item === 'object' && typeof (item as Record<string, unknown>).package === 'string') {
            return String((item as Record<string, unknown>).package).trim() !== spec;
          }
          return true;
        });
        await backupFileIfExists(OPENCODE_CONFIG_FILE, OPENCODE_BACKUPS_DIR);
        await atomicWriteFile(OPENCODE_CONFIG_FILE, `${JSON.stringify({ ...parsed, plugins: filtered }, null, 2)}\n`);
      }
      res.json({ ok: true, removed: rawId });
    } catch {
      res.status(404).json({ code: 'CONFIG_NOT_FOUND', error: 'opencode.json not found.' });
    }
    return;
  }

  if (agent === 'agy' && EXT_ID_PATTERN.test(rawId)) {
    const dirPath = safeResolveChild(paths.pluginsDir, rawId);
    if (!dirPath) {
      res.status(400).json({ code: 'INVALID_PLUGIN', error: 'Invalid plugin path.' });
      return;
    }
    await backupFileIfExists(path.join(dirPath, 'plugin.json'), paths.backupsDir);
    await fs.rm(dirPath, { recursive: true, force: true });
    res.json({ ok: true, removed: rawId });
    return;
  }

  res.status(400).json({ code: 'INVALID_PLUGIN', error: 'Unsupported plugin ID.' });
});

// --- Phase 6: Group Discussion Turn Runner ---
// Executes a single agent turn (OpenCode or Antigravity) via SSE.
// - Read-only by default (allowEditing === false): agy uses --mode plan, both receive strict read-only instructions.
// - Editing enabled (allowEditing === true): requires a git repo with >= 1 commit and forces each agent into its own worktree.
app.post('/internal/group/turn', async (req: Request, res: Response) => {
  const runId = typeof req.body?.runId === 'string' ? req.body.runId.trim() : '';
  const project = typeof req.body?.project === 'string' ? req.body.project.trim() : '';
  const agentRaw = typeof req.body?.agent === 'string' ? req.body.agent.trim() : '';
  const prompt = typeof req.body?.prompt === 'string' ? req.body.prompt.trim() : '';
  const allowEditing = req.body?.allowEditing === true;
  const modelRaw = typeof req.body?.model === 'string' ? req.body.model.trim() : '';
  const providerID = typeof req.body?.providerID === 'string' ? req.body.providerID.trim() : '';
  const modelID = typeof req.body?.modelID === 'string' ? req.body.modelID.trim() : '';
  const timeoutSecRaw = Number(req.body?.timeoutSeconds);
  const timeoutSec =
    Number.isFinite(timeoutSecRaw) && timeoutSecRaw > 0
      ? Math.max(15, Math.min(300, Math.floor(timeoutSecRaw)))
      : AGY_TIMEOUT_SECONDS;

  const mainDir = resolveSafeProjectDir(project);
  if (!mainDir || (agentRaw !== 'opencode' && agentRaw !== 'agy') || !SESSION_ID_PATTERN.test(runId) || !prompt) {
    res.status(400).json({
      code: 'INVALID_GROUP_TURN',
      error: 'Valid runId, project, agent (opencode or agy), and non-empty prompt are required.',
    });
    return;
  }
  if (prompt.length > 65536) {
    res.status(400).json({
      code: 'PROMPT_TOO_LARGE',
      error: 'Group turn prompt exceeds maximum allowed length (64 KB).',
    });
    return;
  }

  const agent = agentRaw as 'opencode' | 'agy';
  try {
    await fs.access(mainDir, fsConstants.R_OK | fsConstants.W_OK);
  } catch {
    res.status(404).json({ code: 'PROJECT_NOT_FOUND', error: 'Project directory does not exist in /workspace.' });
    return;
  }

  let turnCwd = mainDir;
  let worktreeBranch: string | null = null;
  if (allowEditing) {
    const snapshot = await ensureProjectGitSnapshot(project);
    if (!snapshot.ok) {
      res.status(400).json({
        code: 'WORKTREE_REQUIRED',
        error: snapshot.error || 'Could not prepare git worktrees for editing.',
      });
      return;
    }
    const ensured = await ensureAgentWorktree(project, agent);
    if (!ensured.ok) {
      res.status(400).json({
        code: 'WORKTREE_REQUIRED',
        error: ensured.error || 'Could not create isolated agent worktrees.',
      });
      return;
    }
    turnCwd = ensured.path;
    worktreeBranch = ensured.branch;
  }

  // Pre-flight check so logged-out / unavailable agents fail fast with a clear message.
  if (agent === 'agy') {
    const cli = await detectBinaryVersion('agy');
    if (!cli.installed) {
      res.status(503).json({
        code: 'AGY_NOT_INSTALLED',
        error: 'Antigravity CLI (agy) is not installed in redline-sandbox.',
      });
      return;
    }
    const agyStatus = await getAgyStatus();
    if (!agyStatus.signedIn) {
      res.status(401).json({
        code: 'AGY_SIGNED_OUT',
        error: 'Antigravity is not signed in. Open Settings → Google Antigravity and click Connect Google.',
      });
      return;
    }
  } else {
    if (!opencodeRunning) {
      await startOpenCodeServer();
    }
    if (!opencodeRunning) {
      res.status(503).json({
        code: 'OPENCODE_NOT_RUNNING',
        error: opencodeLastError || 'OpenCode server is not running in the sandbox.',
      });
      return;
    }
  }

  const modeDirective = allowEditing
    ? `File editing is ENABLED on your isolated git worktree branch "${worktreeBranch}". Only modify files in this directory (${turnCwd}). Never touch the other agent's worktree or branch.`
    : 'Discussion is strictly READ-ONLY. DO NOT create, edit, delete, or overwrite any files, and DO NOT run shell commands that modify repository state.';

  const effectivePrompt = `${modeDirective}\n\n${prompt}`;

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  writeSseEvent(res, 'status', {
    state: 'streaming',
    agent,
    allowEditing,
    worktreeBranch,
  });

  if (agent === 'agy') {
    const perms = await readAgyPermissions();
    const effectiveMode = allowEditing
      ? perms.mode === 'plan'
        ? 'accept-edits'
        : perms.mode
      : 'plan';
    const agyArgs: string[] = [
      '-p',
      effectivePrompt,
      '--output-format',
      'stream-json',
      '--mode',
      effectiveMode,
    ];
    if (modelRaw && /^[A-Za-z0-9._:/-]{1,120}$/.test(modelRaw)) {
      agyArgs.push('--model', modelRaw);
    }

    const proc = spawn(
      'python3',
      [PTY_RUNNER, '--timeout', String(timeoutSec), '--cwd', turnCwd, '--', 'agy', ...agyArgs],
      {
        cwd: turnCwd,
        env: { ...process.env, ...runtimeProviderEnv, HOME: os.homedir(), TERM: 'xterm-256color' },
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );
    activeAgyRuns.set(runId, proc);

    let clientClosed = false;
    let finished = false;
    let emitted = false;
    let sawErrorEvent = false;
    let stdoutBuffer = '';
    let stderrTail = '';

    const finish = () => {
      activeAgyRuns.delete(runId);
      if (!finished) {
        finished = true;
        if (!clientClosed && !res.writableEnded) {
          res.end();
        }
      }
    };

    req.on('close', () => {
      clientClosed = true;
      const running = activeAgyRuns.get(runId);
      if (running) {
        try {
          running.kill('SIGTERM');
        } catch {
          // Ignore
        }
        activeAgyRuns.delete(runId);
      }
    });

    const handleLine = (rawLine: string) => {
      const line = stripAnsi(rawLine).trim();
      if (!line || !line.startsWith('{')) return;
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return;
      }

      const nested =
        obj.step_update && typeof obj.step_update === 'object'
          ? (obj.step_update as Record<string, unknown>)
          : null;
      const eventType =
        typeof obj.event === 'string' ? obj.event : typeof obj.type === 'string' ? obj.type : '';

      if (eventType === 'result' || obj.result !== undefined) {
        const statusStr = typeof obj.status === 'string' ? obj.status.toUpperCase() : '';
        const resultText =
          typeof obj.result === 'string'
            ? obj.result
            : typeof obj.response === 'string'
              ? obj.response
              : '';
        if (!emitted && resultText) {
          emitted = true;
          writeSseEvent(res, 'delta', { text: resultText });
        }
        if (statusStr === 'ERROR' || obj.error) {
          sawErrorEvent = true;
          const errMsg =
            typeof obj.error === 'string'
              ? obj.error
              : obj.error && typeof (obj.error as Record<string, unknown>).message === 'string'
                ? ((obj.error as Record<string, unknown>).message as string)
                : 'Antigravity CLI returned an error.';
          writeSseEvent(res, 'error', { message: errMsg });
        }
        return;
      }

      const delta =
        (typeof obj.delta === 'string' && obj.delta) ||
        (typeof obj.text === 'string' && obj.text) ||
        (nested && typeof nested.delta === 'string' && nested.delta) ||
        (nested && typeof nested.text === 'string' && nested.text) ||
        '';
      if (delta) {
        emitted = true;
        writeSseEvent(res, 'delta', { text: delta });
      }
    };

    proc.stdout?.on('data', (chunk: Buffer) => {
      stdoutBuffer += chunk.toString('utf8');
      let nlIdx = stdoutBuffer.indexOf('\n');
      while (nlIdx !== -1) {
        const line = stdoutBuffer.slice(0, nlIdx);
        stdoutBuffer = stdoutBuffer.slice(nlIdx + 1);
        handleLine(line);
        nlIdx = stdoutBuffer.indexOf('\n');
      }
    });

    proc.stderr?.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + stripAnsi(chunk.toString('utf8'))).slice(-1200);
    });

    proc.on('error', (err) => {
      if (!finished && !clientClosed) {
        writeSseEvent(res, 'error', { message: `Antigravity failed to start: ${err.message.slice(0, 200)}` });
        finish();
      }
    });

    proc.on('exit', (code) => {
      if (stdoutBuffer.trim()) {
        handleLine(stdoutBuffer);
        stdoutBuffer = '';
      }
      if (!finished && !clientClosed) {
        if (sawErrorEvent) {
          finish();
          return;
        }
        if (code === 124) {
          writeSseEvent(res, 'error', {
            message: `Antigravity timed out after ${timeoutSec}s.`,
          });
        } else if (code !== 0 && code !== 130 && !emitted) {
          const cleanedErr = stderrTail.trim();
          const looksSignedOut = /not (logged|signed) in|unauthenticated|login required|401/i.test(cleanedErr);
          writeSseEvent(res, 'error', {
            message: looksSignedOut
              ? 'Antigravity is not signed in. Open Settings → Google Antigravity and click Connect Google.'
              : cleanedErr || `Antigravity exited with code ${code ?? 'unknown'}.`,
          });
        } else if (!emitted && code !== 130) {
          writeSseEvent(res, 'error', {
            message: 'Antigravity returned an empty reply.',
          });
        } else {
          writeSseEvent(res, 'done', {
            agent: 'agy',
            worktreeBranch,
            reason: code === 130 ? 'aborted' : 'exit',
          });
        }
        finish();
      }
    });
    return;
  }

  // OpenCode turn via fresh session in turnCwd (separate worktree when allowEditing === true).
  const streamAbort = new AbortController();
  let clientClosed = false;
  let finished = false;
  let opencodeSessionId = '';
  let timedOut = false;

  const timeoutTimer = setTimeout(() => {
    timedOut = true;
    if (opencodeSessionId) {
      const q = `?directory=${encodeURIComponent(turnCwd)}`;
      void fetch(`${OPENCODE_BASE_URL}/session/${encodeURIComponent(opencodeSessionId)}/abort${q}`, {
        method: 'POST',
        headers: opencodeAuthHeaders({ Accept: 'application/json' }),
      }).catch(() => undefined);
    }
    streamAbort.abort();
  }, timeoutSec * 1000);

  const finish = () => {
    clearTimeout(timeoutTimer);
    if (!finished) {
      finished = true;
      streamAbort.abort();
      if (!clientClosed && !res.writableEnded) {
        res.end();
      }
    }
  };

  req.on('close', () => {
    clientClosed = true;
    clearTimeout(timeoutTimer);
    if (opencodeSessionId && !finished) {
      const q = `?directory=${encodeURIComponent(turnCwd)}`;
      void fetch(`${OPENCODE_BASE_URL}/session/${encodeURIComponent(opencodeSessionId)}/abort${q}`, {
        method: 'POST',
        headers: opencodeAuthHeaders({ Accept: 'application/json' }),
      }).catch(() => undefined);
    }
    streamAbort.abort();
  });

  try {
    const query = `?directory=${encodeURIComponent(turnCwd)}`;
    const createRes = await fetch(`${OPENCODE_BASE_URL}/session${query}`, {
      method: 'POST',
      headers: opencodeAuthHeaders({ 'Content-Type': 'application/json', Accept: 'application/json' }),
      body: JSON.stringify({
        title: `Group turn (${project})`,
        location: { directory: turnCwd },
      }),
      signal: streamAbort.signal,
    });
    const sessionJson = (await createRes.json().catch(() => ({}))) as { id?: string; error?: string };
    if (!createRes.ok || !sessionJson.id) {
      const errMsg =
        createRes.status === 401 || createRes.status === 403
          ? 'OpenCode rejected authentication. Check your provider API key in Settings.'
          : sessionJson.error || `Could not create OpenCode session (HTTP ${createRes.status}).`;
      writeSseEvent(res, 'error', { message: errMsg });
      finish();
      return;
    }

    opencodeSessionId = sessionJson.id;
    writeSseEvent(res, 'status', {
      state: 'streaming',
      agent: 'opencode',
      opencodeSessionId,
      allowEditing,
      worktreeBranch,
    });

    const msgBody: Record<string, unknown> = {
      parts: [{ type: 'text', text: effectivePrompt }],
    };
    if (providerID && modelID) {
      msgBody.model = { providerID, modelID };
    }

    const msgRes = await fetch(`${OPENCODE_BASE_URL}/session/${encodeURIComponent(opencodeSessionId)}/message${query}`, {
      method: 'POST',
      headers: opencodeAuthHeaders({ 'Content-Type': 'application/json', Accept: 'application/json' }),
      body: JSON.stringify(msgBody),
      signal: streamAbort.signal,
    });

    if (!msgRes.ok) {
      const errText = await msgRes.text().catch(() => '');
      const authHint =
        msgRes.status === 401 || msgRes.status === 403 || /api[_ ]?key|unauthorized|auth/i.test(errText)
          ? ' Check your model provider API key in Settings.'
          : '';
      writeSseEvent(res, 'error', {
        message: `OpenCode turn failed (HTTP ${msgRes.status}).${authHint} ${errText.slice(0, 180)}`.trim(),
      });
      finish();
      return;
    }

    const msgJson = (await msgRes.json().catch(() => null)) as {
      parts?: Array<{ type?: string; text?: string }>;
      info?: { error?: { data?: { message?: string }; name?: string } };
      error?: string;
    } | null;

    if (msgJson?.info?.error) {
      const infoErr =
        msgJson.info.error.data?.message || msgJson.info.error.name || 'OpenCode returned an error.';
      writeSseEvent(res, 'error', { message: infoErr });
      finish();
      return;
    }
    if (typeof msgJson?.error === 'string' && msgJson.error) {
      writeSseEvent(res, 'error', { message: msgJson.error });
      finish();
      return;
    }

    const parts = Array.isArray(msgJson?.parts) ? msgJson.parts : [];
    let emitted = false;
    for (const part of parts) {
      if (part.type === 'text' && typeof part.text === 'string' && part.text) {
        emitted = true;
        writeSseEvent(res, 'delta', { text: part.text });
      }
    }
    if (!emitted) {
      writeSseEvent(res, 'error', {
        message: 'OpenCode returned an empty reply. Check that a provider API key and valid model are configured in Settings.',
      });
      finish();
      return;
    }

    writeSseEvent(res, 'done', {
      agent: 'opencode',
      opencodeSessionId,
      worktreeBranch,
      reason: 'sync_complete',
    });
    finish();
  } catch (err) {
    if (!finished && !clientClosed) {
      if (timedOut) {
        writeSseEvent(res, 'error', {
          message: `OpenCode timed out after ${timeoutSec}s.`,
        });
      } else {
        writeSseEvent(res, 'error', {
          message: err instanceof Error ? err.message.slice(0, 220) : 'OpenCode turn failed.',
        });
      }
      finish();
    }
  }
});

app.use('/internal', (_req: Request, res: Response) => {
  res.status(404).json({ code: 'NOT_FOUND', error: 'Internal sandbox endpoint not found.' });
});

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`[redline-sandbox] internal API listening on 0.0.0.0:${PORT}`);
  void startOpenCodeServer();
  // Make git use the gh credential helper automatically when a GitHub token is provided via env.
  if ((process.env.GH_TOKEN || process.env.GITHUB_TOKEN || '').trim()) {
    void runCommand('gh', ['auth', 'setup-git'], { timeoutMs: 6000 });
  }
});

// WebSocket / Upgrade proxy for project dev server HMR (protected by X-Sandbox-Secret).
server.on('upgrade', (req, clientSocket, head) => {
  const secretHeader = typeof req.headers['x-sandbox-secret'] === 'string' ? req.headers['x-sandbox-secret'] : '';
  if (!timingSafeSecretMatch(secretHeader, SANDBOX_SECRET)) {
    clientSocket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
    clientSocket.destroy();
    return;
  }

  const project =
    typeof req.headers['x-preview-project'] === 'string' ? req.headers['x-preview-project'].trim() : '';
  const entry = project ? devServers.get(project) : undefined;
  if (!entry || (entry.status !== 'running' && entry.status !== 'starting')) {
    clientSocket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
    clientSocket.destroy();
    return;
  }

  const rawUrl = req.url || '/';
  const targetPath = rawUrl.startsWith('/internal/preview-proxy')
    ? rawUrl.slice('/internal/preview-proxy'.length) || '/'
    : rawUrl.startsWith('/')
      ? rawUrl
      : `/${rawUrl}`;

  const upstreamReq = http.request({
    hostname: '127.0.0.1',
    port: entry.port,
    path: targetPath,
    method: 'GET',
    headers: buildProxiedHeaders(req.headers, { isUpgrade: true }),
  });

  upstreamReq.on('upgrade', (upstreamRes, upstreamSocket, upstreamHead) => {
    const headerLines: string[] = [`HTTP/1.1 ${upstreamRes.statusCode || 101} ${upstreamRes.statusMessage || 'Switching Protocols'}`];
    for (let i = 0; i < upstreamRes.rawHeaders.length; i += 2) {
      const name = upstreamRes.rawHeaders[i];
      const val = upstreamRes.rawHeaders[i + 1];
      headerLines.push(`${name}: ${val}`);
    }
    clientSocket.write(`${headerLines.join('\r\n')}\r\n\r\n`);
    if (upstreamHead && upstreamHead.length > 0) {
      clientSocket.write(upstreamHead);
    }
    if (head && head.length > 0) {
      upstreamSocket.write(head);
    }
    upstreamSocket.pipe(clientSocket);
    clientSocket.pipe(upstreamSocket);

    const teardown = () => {
      upstreamSocket.destroy();
      clientSocket.destroy();
    };
    upstreamSocket.on('error', teardown);
    clientSocket.on('error', teardown);
    upstreamSocket.on('close', () => clientSocket.end());
    clientSocket.on('close', () => upstreamSocket.end());
  });

  upstreamReq.on('response', (upstreamRes) => {
    clientSocket.write(`HTTP/1.1 ${upstreamRes.statusCode || 502} ${upstreamRes.statusMessage || 'Bad Gateway'}\r\nConnection: close\r\n\r\n`);
    clientSocket.destroy();
  });

  upstreamReq.on('error', () => {
    clientSocket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
    clientSocket.destroy();
  });

  upstreamReq.end();
});

async function shutdown(): Promise<void> {
  shuttingDown = true;
  stopAgyLoginProcess();
  stopGhLoginProcess();
  for (const proc of activeAgyRuns.values()) {
    try {
      proc.kill('SIGTERM');
    } catch {
      // Ignore
    }
  }
  activeAgyRuns.clear();
  for (const project of Array.from(devServers.keys())) {
    await stopDevServer(project);
  }
  await stopOpenCodeServer();
  server.close(() => process.exit(0));
}

process.on('SIGTERM', () => {
  void shutdown();
});
process.on('SIGINT', () => {
  void shutdown();
});
