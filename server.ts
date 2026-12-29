import 'dotenv/config';
import express from 'express';
import type { Request, Response, NextFunction } from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { GoogleGenAI, Modality, Type } from '@google/genai';

type AgentKind = 'opencode' | 'agy';

interface StoredAuthState {
  passwordHash: string | null;
  updatedAt: string | null;
}

interface StoredSession {
  tokenHash: string;
  createdAt: string;
  expiresAt: string;
}

interface StoredPreviewSession {
  tokenHash: string;
  adminSessionHash: string;
  project: string;
  createdAt: string;
  expiresAt: string;
}

interface StoredPreviewTicket {
  ticketHash: string;
  adminSessionHash: string;
  project: string;
  createdAt: string;
  expiresAt: string;
}

interface EncryptedValue {
  iv: string;
  tag: string;
  ciphertext: string;
}

interface StoredProviderKey {
  providerId: string;
  encrypted: EncryptedValue;
  hint: string;
  updatedAt: string;
}

interface StoredModelPreference {
  providerID: string;
  modelID: string;
}

interface StoredToolEvent {
  id: string;
  tool: string;
  status: string;
  title?: string;
}

interface StoredChatMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  tools: StoredToolEvent[];
  status: 'streaming' | 'done' | 'stopped' | 'error';
  error?: string | null;
  createdAt: string;
}

interface StoredChatSession {
  id: string;
  agent: AgentKind;
  opencodeSessionId: string;
  agentSessionId: string;
  project: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messages: StoredChatMessage[];
}

interface StoredAgentModels {
  opencode: {
    providerID: string;
    modelID: string;
  };
  agy: {
    modelID: string;
  };
}

type GroupSpeaker = 'user' | 'opencode' | 'agy';

interface StoredGroupMessage {
  id: string;
  speaker: GroupSpeaker;
  role: 'topic' | 'moderator' | 'reply';
  text: string;
  turnNumber: number | null;
  worktreeBranch: string | null;
  status: 'streaming' | 'done' | 'stopped' | 'error';
  error: string | null;
  createdAt: string;
}

interface StoredGroupSession {
  id: string;
  project: string;
  topic: string;
  turnLimit: number;
  turnsCompleted: number;
  moderatorMode: boolean;
  allowEditing: boolean;
  status: 'idle' | 'running' | 'paused' | 'stopped' | 'completed' | 'error';
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
  messages: StoredGroupMessage[];
}

interface ActiveGroupRun {
  aborted: boolean;
  abortController: AbortController;
  currentAgent: AgentKind | null;
  currentRunId: string | null;
  currentOpencodeSessionId: string | null;
  project: string;
}

interface StoredAppData {
  version: 2;
  auth: StoredAuthState;
  sessions: StoredSession[];
  previewSessions: StoredPreviewSession[];
  previewTickets: StoredPreviewTicket[];
  providerKeys: StoredProviderKey[];
  defaultAgent: 'opencode' | 'agy';
  agentModels: StoredAgentModels;
  defaultModel: StoredModelPreference;
  liveModel: string;
  chatSessions: StoredChatSession[];
  groupSessions: StoredGroupSession[];
}

interface SandboxErrorResponse {
  error: string;
  code: string;
}

const PORT = Number(process.env.PORT || 3000);
const NODE_ENV = process.env.NODE_ENV || 'development';
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(process.cwd(), 'data'));
const DATA_FILE = path.join(DATA_DIR, 'redline-data.json');
const KEY_FILE = path.join(DATA_DIR, '.encryption-key');
const SANDBOX_URL = (process.env.SANDBOX_URL || '').trim().replace(/\/+$/, '');
const SANDBOX_SECRET = process.env.SANDBOX_SECRET || '';
const ENV_ADMIN_PASSWORD = process.env.REDLINE_ADMIN_PASSWORD || '';
const SETTINGS_ENCRYPTION_KEY = process.env.SETTINGS_ENCRYPTION_KEY || '';

const SESSION_COOKIE_NAME = 'redline_session';
const PREVIEW_COOKIE_NAME = 'redline_preview_session';
const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 7; // 7 days
const SESSION_TTL_SECONDS = Math.floor(SESSION_TTL_MS / 1000);
const PREVIEW_SESSION_TTL_MS = 1000 * 60 * 60 * 12; // 12 hours
const PREVIEW_SESSION_TTL_SECONDS = Math.floor(PREVIEW_SESSION_TTL_MS / 1000);
const PREVIEW_TICKET_TTL_MS = 1000 * 60; // 60 seconds single-use
const PROJECT_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,62}$/;
const PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const MIN_PASSWORD_LENGTH = 10;
const MAX_PASSWORD_LENGTH = 256;

const AUTH_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const AUTH_RATE_LIMIT_MAX_ATTEMPTS = 12;
const authAttempts = new Map<string, number[]>();

// Track active agy runId per chat session for clean abort.
const activeAgyRunByChatId = new Map<string, string>();

// Phase 6: Group discussion guardrails and active run tracking.
const DEFAULT_GROUP_TURNS = 6;
const MAX_GROUP_TURNS = 20;
const GROUP_TURN_TIMEOUT_SECONDS = 120;
const activeGroupRuns = new Map<string, ActiveGroupRun>();

// Phase 7: Gemini Live API defaults and ephemeral token client.
const DEFAULT_LIVE_MODEL = 'gemini-4-live';
const LIVE_MODEL_PATTERN = /^[a-z0-9][a-z0-9._-]{1,95}$/i;
const LIVE_TOKEN_EXPIRE_MS = 15 * 60 * 1000;
const LIVE_NEW_SESSION_EXPIRE_MS = 60 * 1000;
const ENV_GEMINI_API_KEY = (process.env.GEMINI_API_KEY || '').trim();
const envLiveAi = ENV_GEMINI_API_KEY
  ? new GoogleGenAI({
      apiKey: ENV_GEMINI_API_KEY,
      apiVersion: 'v1beta',
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    })
  : null;

let writeQueue: Promise<void> = Promise.resolve();
let cachedEncryptionKey: Buffer | null = null;

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function hashPassword(password: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const salt = crypto.randomBytes(16).toString('hex');
    crypto.scrypt(password, salt, 64, { N: 16384, r: 8, p: 1 }, (err, derivedKey) => {
      if (err) {
        reject(err);
        return;
      }
      resolve(`scrypt$${salt}$${derivedKey.toString('hex')}`);
    });
  });
}

function verifyPasswordHash(password: string, stored: string): Promise<boolean> {
  return new Promise((resolve) => {
    const parts = stored.split('$');
    if (parts.length !== 3 || parts[0] !== 'scrypt') {
      resolve(false);
      return;
    }
    const [, salt, expectedHex] = parts;
    if (!salt || !expectedHex) {
      resolve(false);
      return;
    }
    const expectedBuf = Buffer.from(expectedHex, 'hex');
    crypto.scrypt(password, salt, expectedBuf.length, { N: 16384, r: 8, p: 1 }, (err, derivedKey) => {
      if (err || derivedKey.length !== expectedBuf.length) {
        resolve(false);
        return;
      }
      resolve(crypto.timingSafeEqual(derivedKey, expectedBuf));
    });
  });
}

function verifyPlainSecret(input: string, expected: string): boolean {
  const inputDigest = crypto.createHash('sha256').update(input, 'utf8').digest();
  const expectedDigest = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(inputDigest, expectedDigest);
}

async function getEncryptionKey(): Promise<Buffer> {
  if (cachedEncryptionKey) return cachedEncryptionKey;
  const sourceSecret = SETTINGS_ENCRYPTION_KEY || SANDBOX_SECRET;
  if (sourceSecret.length >= 16) {
    const derived = crypto.hkdfSync(
      'sha256',
      Buffer.from(sourceSecret, 'utf8'),
      Buffer.from('redline-provider-keys-v1', 'utf8'),
      Buffer.from('aes-256-gcm', 'utf8'),
      32
    );
    cachedEncryptionKey = Buffer.from(derived);
    return cachedEncryptionKey;
  }

  await ensureDataDir();
  try {
    const raw = (await fs.readFile(KEY_FILE, 'utf8')).trim();
    const buf = Buffer.from(raw, 'hex');
    if (buf.length === 32) {
      cachedEncryptionKey = buf;
      return buf;
    }
  } catch {
    // Generate new persistent key in DATA_DIR for local dev when no env secret is set.
  }
  const generated = crypto.randomBytes(32);
  await fs.writeFile(KEY_FILE, generated.toString('hex'), { encoding: 'utf8', mode: 0o600 });
  cachedEncryptionKey = generated;
  return generated;
}

async function encryptSecret(plaintext: string): Promise<EncryptedValue> {
  const key = await getEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: encrypted.toString('base64'),
  };
}

async function decryptSecret(value: EncryptedValue): Promise<string | null> {
  try {
    const key = await getEncryptionKey();
    const iv = Buffer.from(value.iv, 'base64');
    const tag = Buffer.from(value.tag, 'base64');
    const ciphertext = Buffer.from(value.ciphertext, 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return decrypted.toString('utf8');
  } catch {
    return null;
  }
}

function maskKeyHint(apiKey: string): string {
  return `••••${apiKey.slice(-4)}`;
}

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

const REDLINE_DOMAIN_HOST =
  normalizeHostName(process.env.REDLINE_DOMAIN) || normalizeHostName(process.env.APP_URL);
const PREVIEW_DOMAIN_HOST = normalizeHostName(process.env.PREVIEW_DOMAIN);

function isIsolatedPreviewConfigured(): boolean {
  return Boolean(
    PREVIEW_DOMAIN_HOST &&
      (!REDLINE_DOMAIN_HOST || PREVIEW_DOMAIN_HOST !== REDLINE_DOMAIN_HOST)
  );
}

function getRequestHostName(req: Pick<http.IncomingMessage, 'headers'>): string {
  const forwarded = req.headers['x-forwarded-host'];
  const raw =
    (typeof forwarded === 'string' && forwarded.split(',')[0]) ||
    (Array.isArray(forwarded) && forwarded[0]) ||
    req.headers.host ||
    '';
  return normalizeHostName(raw) || '';
}

function isPreviewHostRequest(req: Pick<http.IncomingMessage, 'headers'>): boolean {
  if (!isIsolatedPreviewConfigured() || !PREVIEW_DOMAIN_HOST) return false;
  return getRequestHostName(req) === PREVIEW_DOMAIN_HOST;
}

function createEmptyData(): StoredAppData {
  return {
    version: 2,
    auth: { passwordHash: null, updatedAt: null },
    sessions: [],
    previewSessions: [],
    previewTickets: [],
    providerKeys: [],
    defaultAgent: 'opencode',
    agentModels: {
      opencode: { providerID: '', modelID: '' },
      agy: { modelID: '' },
    },
    defaultModel: { providerID: '', modelID: '' },
    liveModel: DEFAULT_LIVE_MODEL,
    chatSessions: [],
    groupSessions: [],
  };
}

async function ensureDataDir(): Promise<void> {
  await fs.mkdir(DATA_DIR, { recursive: true, mode: 0o700 });
}

async function readAppData(): Promise<StoredAppData> {
  await ensureDataDir();
  try {
    const raw = await fs.readFile(DATA_FILE, 'utf8');
    const parsed = JSON.parse(raw) as Partial<StoredAppData>;
    const now = Date.now();
    const validSessions = Array.isArray(parsed.sessions)
      ? parsed.sessions.filter(
          (s): s is StoredSession =>
            Boolean(s) &&
            typeof s.tokenHash === 'string' &&
            typeof s.createdAt === 'string' &&
            typeof s.expiresAt === 'string' &&
            new Date(s.expiresAt).getTime() > now
        )
      : [];

    const validKeys = Array.isArray(parsed.providerKeys)
      ? parsed.providerKeys.filter(
          (k): k is StoredProviderKey =>
            Boolean(k) &&
            typeof k.providerId === 'string' &&
            Boolean(k.encrypted) &&
            typeof k.hint === 'string' &&
            typeof k.updatedAt === 'string'
        )
      : [];

    const validChats: StoredChatSession[] = Array.isArray(parsed.chatSessions)
      ? (parsed.chatSessions as Array<Partial<StoredChatSession>>)
          .filter(
            (c): c is Partial<StoredChatSession> & { id: string; project: string; messages: StoredChatMessage[] } =>
              Boolean(c) &&
              typeof c.id === 'string' &&
              typeof c.project === 'string' &&
              Array.isArray(c.messages)
          )
          .map((c) => {
            const agent: AgentKind = c.agent === 'agy' ? 'agy' : 'opencode';
            const opencodeId = typeof c.opencodeSessionId === 'string' ? c.opencodeSessionId : '';
            const agentSessionId =
              typeof c.agentSessionId === 'string' ? c.agentSessionId : opencodeId;
            return {
              id: c.id,
              agent,
              opencodeSessionId: opencodeId,
              agentSessionId,
              project: c.project,
              title: typeof c.title === 'string' ? c.title : 'New chat',
              createdAt: typeof c.createdAt === 'string' ? c.createdAt : new Date().toISOString(),
              updatedAt: typeof c.updatedAt === 'string' ? c.updatedAt : new Date().toISOString(),
              messages: c.messages,
            };
          })
      : [];

    const validPreviewSessions: StoredPreviewSession[] = Array.isArray(parsed.previewSessions)
      ? parsed.previewSessions.filter(
          (s): s is StoredPreviewSession =>
            Boolean(s) &&
            typeof s.tokenHash === 'string' &&
            typeof s.adminSessionHash === 'string' &&
            typeof s.project === 'string' &&
            typeof s.expiresAt === 'string' &&
            new Date(s.expiresAt).getTime() > now &&
            validSessions.some((admin) => admin.tokenHash === s.adminSessionHash)
        )
      : [];

    const validPreviewTickets: StoredPreviewTicket[] = Array.isArray(parsed.previewTickets)
      ? parsed.previewTickets.filter(
          (t): t is StoredPreviewTicket =>
            Boolean(t) &&
            typeof t.ticketHash === 'string' &&
            typeof t.adminSessionHash === 'string' &&
            typeof t.project === 'string' &&
            typeof t.expiresAt === 'string' &&
            new Date(t.expiresAt).getTime() > now &&
            validSessions.some((admin) => admin.tokenHash === t.adminSessionHash)
        )
      : [];

    return {
      version: 2,
      auth: {
        passwordHash:
          parsed.auth && typeof parsed.auth.passwordHash === 'string'
            ? parsed.auth.passwordHash
            : null,
        updatedAt:
          parsed.auth && typeof parsed.auth.updatedAt === 'string'
            ? parsed.auth.updatedAt
            : null,
      },
      sessions: validSessions,
      previewSessions: validPreviewSessions,
      previewTickets: validPreviewTickets,
      providerKeys: validKeys,
      defaultAgent: parsed.defaultAgent === 'agy' ? 'agy' : 'opencode',
      agentModels: {
        opencode: {
          providerID:
            parsed.agentModels?.opencode && typeof parsed.agentModels.opencode.providerID === 'string'
              ? parsed.agentModels.opencode.providerID
              : parsed.defaultModel && typeof parsed.defaultModel.providerID === 'string'
                ? parsed.defaultModel.providerID
                : '',
          modelID:
            parsed.agentModels?.opencode && typeof parsed.agentModels.opencode.modelID === 'string'
              ? parsed.agentModels.opencode.modelID
              : parsed.defaultModel && typeof parsed.defaultModel.modelID === 'string'
                ? parsed.defaultModel.modelID
                : '',
        },
        agy: {
          modelID:
            parsed.agentModels?.agy && typeof parsed.agentModels.agy.modelID === 'string'
              ? parsed.agentModels.agy.modelID
              : '',
        },
      },
      defaultModel: {
        providerID:
          parsed.defaultModel && typeof parsed.defaultModel.providerID === 'string'
            ? parsed.defaultModel.providerID
            : '',
        modelID:
          parsed.defaultModel && typeof parsed.defaultModel.modelID === 'string'
            ? parsed.defaultModel.modelID
            : '',
      },
      liveModel:
        typeof parsed.liveModel === 'string' && LIVE_MODEL_PATTERN.test(parsed.liveModel.trim().replace(/^models\//, ''))
          ? parsed.liveModel.trim().replace(/^models\//, '')
          : DEFAULT_LIVE_MODEL,
      chatSessions: validChats,
      groupSessions: Array.isArray(parsed.groupSessions)
        ? (parsed.groupSessions as Array<Partial<StoredGroupSession>>)
            .filter(
              (g): g is Partial<StoredGroupSession> & { id: string; project: string; topic: string; messages: StoredGroupMessage[] } =>
                Boolean(g) &&
                typeof g.id === 'string' &&
                typeof g.project === 'string' &&
                typeof g.topic === 'string' &&
                Array.isArray(g.messages)
            )
            .map((g) => {
              const rawLimit = Number(g.turnLimit);
              const turnLimit = Number.isFinite(rawLimit)
                ? Math.max(1, Math.min(MAX_GROUP_TURNS, Math.floor(rawLimit)))
                : DEFAULT_GROUP_TURNS;
              const rawTurns = Number(g.turnsCompleted);
              const turnsCompleted = Number.isFinite(rawTurns) && rawTurns >= 0 ? Math.floor(rawTurns) : 0;
              const allowedStatuses = new Set(['idle', 'running', 'paused', 'stopped', 'completed', 'error']);
              const status =
                typeof g.status === 'string' && allowedStatuses.has(g.status)
                  ? (g.status as StoredGroupSession['status'])
                  : 'idle';
              // Recover any dangling "running" state after a server restart.
              const safeStatus = status === 'running' ? 'stopped' : status;
              return {
                id: g.id,
                project: g.project,
                topic: g.topic,
                turnLimit,
                turnsCompleted,
                moderatorMode: g.moderatorMode === true,
                allowEditing: g.allowEditing === true,
                status: safeStatus,
                lastError: typeof g.lastError === 'string' ? g.lastError : null,
                createdAt: typeof g.createdAt === 'string' ? g.createdAt : new Date().toISOString(),
                updatedAt: typeof g.updatedAt === 'string' ? g.updatedAt : new Date().toISOString(),
                messages: g.messages.map((m) => ({
                  ...m,
                  status: m.status === 'streaming' ? 'stopped' : m.status,
                })),
              };
            })
        : [],
    };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return createEmptyData();
    throw error;
  }
}

async function writeAppData(data: StoredAppData): Promise<void> {
  await ensureDataDir();
  const tmpFile = `${DATA_FILE}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  await fs.writeFile(tmpFile, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
  await fs.rename(tmpFile, DATA_FILE);
}

function mutateAppData<T>(mutator: (data: StoredAppData) => Promise<T> | T): Promise<T> {
  const result = writeQueue.then(async () => {
    const current = await readAppData();
    const output = await mutator(current);
    await writeAppData(current);
    return output;
  });
  writeQueue = result.then(
    () => undefined,
    () => undefined
  );
  return result;
}

const AUTH_RATE_LIMIT_MAX_ENTRIES = 1000;

function pruneAuthAttempts(now: number): void {
  for (const [key, timestamps] of authAttempts.entries()) {
    const active = timestamps.filter((ts) => now - ts < AUTH_RATE_LIMIT_WINDOW_MS);
    if (active.length === 0) authAttempts.delete(key);
    else authAttempts.set(key, active);
  }
  while (authAttempts.size > AUTH_RATE_LIMIT_MAX_ENTRIES) {
    const oldestKey = authAttempts.keys().next().value;
    if (oldestKey === undefined) break;
    authAttempts.delete(oldestKey);
  }
}

function getClientIp(req: Request): string {
  return req.ip || req.socket.remoteAddress || 'unknown';
}

function isRateLimited(ip: string): boolean {
  const now = Date.now();
  const recent = (authAttempts.get(ip) || []).filter((ts) => now - ts < AUTH_RATE_LIMIT_WINDOW_MS);
  if (recent.length === 0) authAttempts.delete(ip);
  else authAttempts.set(ip, recent);
  return recent.length >= AUTH_RATE_LIMIT_MAX_ATTEMPTS;
}

function recordAuthAttempt(ip: string): void {
  const now = Date.now();
  if (authAttempts.size >= AUTH_RATE_LIMIT_MAX_ENTRIES) {
    pruneAuthAttempts(now);
  }
  const recent = (authAttempts.get(ip) || []).filter((ts) => now - ts < AUTH_RATE_LIMIT_WINDOW_MS);
  recent.push(now);
  authAttempts.set(ip, recent);
}

function clearAuthAttempts(ip: string): void {
  authAttempts.delete(ip);
}

function isSecureRequest(req: Request): boolean {
  if (req.secure) return true;
  const forwardedProto = req.header('x-forwarded-proto');
  if (forwardedProto) return forwardedProto.split(',')[0].trim() === 'https';
  return false;
}

function parseCookies(headerValue: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headerValue) return out;
  for (const pair of headerValue.split(';')) {
    const idx = pair.indexOf('=');
    if (idx === -1) continue;
    const key = pair.slice(0, idx).trim();
    const rawVal = pair.slice(idx + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(rawVal);
    } catch {
      out[key] = rawVal;
    }
  }
  return out;
}

function extractSessionToken(req: Request): string | null {
  const cookies = parseCookies(req.headers.cookie);
  const fromCookie = cookies[SESSION_COOKIE_NAME];
  return fromCookie && fromCookie.length > 0 ? fromCookie : null;
}

function setSessionCookie(req: Request, res: Response, token: string): void {
  const secure = isSecureRequest(req);
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    `Max-Age=${SESSION_TTL_SECONDS}`,
  ];
  if (secure) parts.push('Secure', 'SameSite=None', 'Partitioned');
  else parts.push('SameSite=Lax');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearSessionCookie(req: Request, res: Response): void {
  const secure = isSecureRequest(req);
  const parts = [`${SESSION_COOKIE_NAME}=`, 'Path=/', 'HttpOnly', 'Max-Age=0'];
  if (secure) parts.push('Secure', 'SameSite=None', 'Partitioned');
  else parts.push('SameSite=Lax');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function setPreviewSessionCookie(req: Request, res: Response, token: string): void {
  const secure = isSecureRequest(req);
  const parts = [
    `${PREVIEW_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    `Max-Age=${PREVIEW_SESSION_TTL_SECONDS}`,
  ];
  // Host-only (no Domain attribute) and Partitioned so preview works inside Redline's iframe without sharing Redline's cookie.
  if (secure) parts.push('Secure', 'SameSite=None', 'Partitioned');
  else parts.push('SameSite=Lax');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearPreviewSessionCookie(req: Request, res: Response): void {
  const secure = isSecureRequest(req);
  const parts = [`${PREVIEW_COOKIE_NAME}=`, 'Path=/', 'HttpOnly', 'Max-Age=0'];
  if (secure) parts.push('Secure', 'SameSite=None', 'Partitioned');
  else parts.push('SameSite=Lax');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function extractPreviewCookieToken(req: Pick<http.IncomingMessage, 'headers'>): string | null {
  const cookies = parseCookies(
    typeof req.headers.cookie === 'string' ? req.headers.cookie : undefined
  );
  const val = cookies[PREVIEW_COOKIE_NAME];
  return val && val.length > 0 ? val : null;
}

function sanitizeCookieForPreviewUpstream(rawCookie: string | undefined): string | undefined {
  if (!rawCookie) return undefined;
  const kept: string[] = [];
  for (const pair of rawCookie.split(';')) {
    const idx = pair.indexOf('=');
    const name = (idx === -1 ? pair : pair.slice(0, idx)).trim();
    if (!name || name === SESSION_COOKIE_NAME || name === PREVIEW_COOKIE_NAME) continue;
    kept.push(pair.trim());
  }
  return kept.length > 0 ? kept.join('; ') : undefined;
}

function safeRelativePreviewPath(rawNext: unknown): string {
  if (typeof rawNext !== 'string') return '/';
  const trimmed = rawNext.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.includes('\\')) {
    return '/';
  }
  return trimmed;
}

function buildPreviewLockedHtml(title: string, message: string): string {
  const redlineUrl = REDLINE_DOMAIN_HOST ? `https://${REDLINE_DOMAIN_HOST}` : null;
  const esc = (s: string) =>
    s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${esc(title)}</title>
  <style>
    body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: #FFFFFF; color: #1F2937; display: flex; min-height: 100vh; align-items: center; justify-content: center; padding: 24px; }
    .box { max-width: 420px; width: 100%; border: 1px solid #E5E7EB; padding: 28px; }
    .mark { display: block; width: 32px; height: 3px; background: #D91E2A; margin-bottom: 20px; }
    h1 { font-size: 20px; font-weight: 600; margin: 0 0 8px; }
    p { font-size: 14px; line-height: 1.6; color: #4B5563; margin: 0; }
    a { display: inline-block; margin-top: 20px; padding: 12px 18px; background: #D91E2A; color: #FFFFFF; text-decoration: none; font-size: 14px; font-weight: 500; }
  </style>
</head>
<body>
  <div class="box">
    <span class="mark" aria-hidden="true"></span>
    <h1>${esc(title)}</h1>
    <p>${esc(message)}</p>
    ${redlineUrl ? `<a href="${esc(redlineUrl)}" target="_top" rel="noopener noreferrer">Open Redline</a>` : ''}
  </div>
</body>
</html>`;
}

async function resolveActivePreviewSession(
  req: Pick<http.IncomingMessage, 'headers'>
): Promise<StoredPreviewSession | null> {
  const token = extractPreviewCookieToken(req);
  if (!token) return null;
  const tokenHash = sha256Hex(token);
  const data = await readAppData();
  const session = data.previewSessions.find((s) => s.tokenHash === tokenHash);
  if (!session) return null;
  // Require the linked Redline admin session to remain active too.
  if (!data.sessions.some((s) => s.tokenHash === session.adminSessionHash)) {
    return null;
  }
  return session;
}

function buildPreviewUpstreamHeaders(
  incoming: http.IncomingHttpHeaders,
  project: string,
  options: { isUpgrade?: boolean } = {}
): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(incoming)) {
    const lower = key.toLowerCase();
    if (
      lower === 'cookie' ||
      lower === 'x-sandbox-secret' ||
      lower === 'x-preview-project' ||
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
    if (value !== undefined) out[key] = value;
  }
  const cleanedCookie = sanitizeCookieForPreviewUpstream(
    typeof incoming.cookie === 'string' ? incoming.cookie : undefined
  );
  if (cleanedCookie) out.cookie = cleanedCookie;
  out['X-Sandbox-Secret'] = SANDBOX_SECRET;
  out['X-Preview-Project'] = project;
  out['X-Forwarded-Proto'] =
    typeof incoming['x-forwarded-proto'] === 'string'
      ? incoming['x-forwarded-proto'].split(',')[0].trim()
      : 'https';
  if (incoming.host) {
    out['X-Forwarded-Host'] = incoming.host;
  }
  if (options.isUpgrade) {
    out.connection = 'Upgrade';
    if (incoming.upgrade) out.upgrade = incoming.upgrade;
  }
  return out;
}

function proxyPreviewHttpToSandbox(req: Request, res: Response, project: string): void {
  if (!isSandboxConfigured()) {
    res
      .status(503)
      .setHeader('Content-Type', 'text/html; charset=utf-8')
      .send(buildPreviewLockedHtml('Sandbox not configured', 'Set SANDBOX_URL and SANDBOX_SECRET to enable previews.'));
    return;
  }
  const sandboxUrl = new URL(SANDBOX_URL);
  const client = sandboxUrl.protocol === 'https:' ? https : http;
  const targetPort = sandboxUrl.port ? Number(sandboxUrl.port) : sandboxUrl.protocol === 'https:' ? 443 : 80;
  const rawPath = req.originalUrl && req.originalUrl.startsWith('/') ? req.originalUrl : `/${req.originalUrl || ''}`;
  const upstreamPath = `/internal/preview-proxy${rawPath}`;

  const upstreamReq = client.request(
    {
      hostname: sandboxUrl.hostname,
      port: targetPort,
      path: upstreamPath,
      method: req.method,
      headers: buildPreviewUpstreamHeaders(req.headers, project),
    },
    (upstreamRes) => {
      const responseHeaders: http.OutgoingHttpHeaders = {};
      for (const [k, v] of Object.entries(upstreamRes.headers)) {
        const lower = k.toLowerCase();
        // Keep framing, CORS, HSTS, and device permissions controlled by Redline/Caddy and block preview from touching auth cookies.
        if (
          lower === 'x-frame-options' ||
          lower === 'content-security-policy' ||
          lower === 'permissions-policy' ||
          lower === 'strict-transport-security' ||
          lower === 'access-control-allow-origin' ||
          lower === 'access-control-allow-credentials'
        ) {
          continue;
        }
        if (lower === 'set-cookie') {
          const list = Array.isArray(v) ? v : typeof v === 'string' ? [v] : [];
          const filtered = list.filter((c) => {
            const trimmedLower = c.trim().toLowerCase();
            return (
              !trimmedLower.startsWith(`${SESSION_COOKIE_NAME}=`) &&
              !trimmedLower.startsWith(`${PREVIEW_COOKIE_NAME}=`)
            );
          });
          if (filtered.length > 0) responseHeaders[k] = filtered;
          continue;
        }
        if (v !== undefined) responseHeaders[k] = v;
      }
      if (REDLINE_DOMAIN_HOST) {
        responseHeaders['Content-Security-Policy'] = `frame-ancestors https://${REDLINE_DOMAIN_HOST}`;
      }
      responseHeaders['X-Content-Type-Options'] = 'nosniff';
      responseHeaders['Permissions-Policy'] = 'camera=(), microphone=(), geolocation=()';
      res.writeHead(upstreamRes.statusCode || 502, responseHeaders);
      upstreamRes.pipe(res);
    }
  );

  upstreamReq.setTimeout(60000, () => {
    upstreamReq.destroy(new Error('Preview proxy timeout'));
  });

  upstreamReq.on('error', () => {
    if (!res.headersSent) {
      res
        .status(502)
        .setHeader('Content-Type', 'text/html; charset=utf-8')
        .send(buildPreviewLockedHtml('Preview unavailable', 'Could not reach redline-sandbox or the project dev server.'));
    } else if (!res.writableEnded) {
      res.end();
    }
  });

  req.pipe(upstreamReq);
}

function isOriginAllowedForRequest(req: Request): boolean {
  const origin = req.header('origin');
  if (!origin) return true;
  // Prefer the request Host header (overwritten by Caddy) rather than spoofable X-Forwarded-Host.
  const hostHeader = (req.header('host') || '').split(',')[0].trim().toLowerCase();
  if (!hostHeader) return false;
  try {
    const parsedOrigin = new URL(origin);
    const originHost = parsedOrigin.host.toLowerCase();
    const originHostname = parsedOrigin.hostname.toLowerCase();
    // Explicitly block requests originating from the untrusted preview host.
    if (PREVIEW_DOMAIN_HOST && originHostname === PREVIEW_DOMAIN_HOST) {
      return false;
    }
    if (NODE_ENV === 'production' && REDLINE_DOMAIN_HOST) {
      return originHostname === REDLINE_DOMAIN_HOST && parsedOrigin.protocol === 'https:';
    }
    return originHost === hostHeader;
  } catch {
    return false;
  }
}

function verifyCsrfProtection(req: Request, res: Response, next: NextFunction): void {
  // Always reject cross-origin requests from foreign origins (including preview.MYDOMAIN), even on GET.
  const origin = req.header('origin');
  if (origin && !isOriginAllowedForRequest(req)) {
    res.status(403).json({ code: 'FORBIDDEN_ORIGIN', error: 'Request origin is not allowed to access the Redline API.' });
    return;
  }
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
    next();
    return;
  }
  if (req.header('x-requested-with') === 'Redline') {
    next();
    return;
  }
  if (origin && isOriginAllowedForRequest(req)) {
    next();
    return;
  }
  res.status(403).json({ code: 'CSRF_REJECTED', error: 'Request rejected by cross-site protection.' });
}

function isValidSandboxUrl(rawUrl: string): boolean {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function isSandboxConfigured(): boolean {
  return isValidSandboxUrl(SANDBOX_URL) && SANDBOX_SECRET.length >= 16;
}

async function callSandbox(
  endpoint: string,
  options: { method?: 'GET' | 'POST' | 'PUT' | 'DELETE'; body?: unknown; timeoutMs?: number } = {}
): Promise<{ status: number; data: unknown }> {
  if (!isSandboxConfigured()) {
    const payload: SandboxErrorResponse = {
      code: 'SANDBOX_NOT_CONFIGURED',
      error: 'Sandbox connection is not configured. Set SANDBOX_URL and SANDBOX_SECRET (16+ characters).',
    };
    return { status: 503, data: payload };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 12000);

  try {
    const headers: Record<string, string> = {
      'X-Sandbox-Secret': SANDBOX_SECRET,
      Accept: 'application/json',
    };
    const fetchOptions: RequestInit = {
      method: options.method || 'GET',
      headers,
      signal: controller.signal,
    };
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      fetchOptions.body = JSON.stringify(options.body);
    }

    const upstream = await fetch(`${SANDBOX_URL}${endpoint}`, fetchOptions);
    const contentType = upstream.headers.get('content-type') || '';
    const data = contentType.includes('application/json')
      ? await upstream.json()
      : { error: (await upstream.text()).slice(0, 300) || 'Unexpected response from sandbox.', code: 'SANDBOX_BAD_RESPONSE' };
    return { status: upstream.status, data };
  } catch (error) {
    const isTimeout = error instanceof Error && error.name === 'AbortError';
    const payload: SandboxErrorResponse = {
      code: isTimeout ? 'SANDBOX_TIMEOUT' : 'SANDBOX_UNREACHABLE',
      error: isTimeout
        ? 'Timed out waiting for redline-sandbox to respond.'
        : 'Could not reach redline-sandbox on the internal network.',
    };
    return { status: 502, data: payload };
  } finally {
    clearTimeout(timeout);
  }
}

async function syncAllProviderKeysToSandbox(): Promise<void> {
  if (!isSandboxConfigured()) return;
  try {
    const data = await readAppData();
    for (const entry of data.providerKeys) {
      const apiKey = await decryptSecret(entry.encrypted);
      if (!apiKey) continue;
      await callSandbox('/internal/opencode/auth', {
        method: 'POST',
        body: { providerId: entry.providerId, apiKey },
        timeoutMs: 12000,
      });
    }
  } catch {
    // Non-fatal at boot
  }
}

function validateProjectName(name: unknown): string | null {
  if (typeof name !== 'string') return null;
  const trimmed = name.trim();
  if (!PROJECT_NAME_PATTERN.test(trimmed)) return null;
  if (trimmed.includes('..') || trimmed.includes('/') || trimmed.includes('\\')) return null;
  return trimmed;
}

function issueSession(data: StoredAppData): { token: string; expiresAt: string } {
  const token = crypto.randomBytes(32).toString('base64url');
  const createdAt = new Date().toISOString();
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();
  data.sessions.push({
    tokenHash: sha256Hex(token),
    createdAt,
    expiresAt,
  });
  return { token, expiresAt };
}

async function startServer(): Promise<void> {
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  // Strict host isolation: requests to PREVIEW_DOMAIN NEVER reach express.json(), /api/*, or Redline UI.
  app.use(async (req: Request, res: Response, next: NextFunction) => {
    if (!isPreviewHostRequest(req)) {
      next();
      return;
    }

    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (REDLINE_DOMAIN_HOST) {
      res.setHeader('Content-Security-Policy', `frame-ancestors https://${REDLINE_DOMAIN_HOST}`);
    }

    if (req.path === '/_redline/auth' && req.method === 'GET') {
      const ticket = typeof req.query.ticket === 'string' ? req.query.ticket.trim() : '';
      const nextPath = safeRelativePreviewPath(req.query.next);
      if (!ticket || ticket.length > 256) {
        res
          .status(401)
          .setHeader('Content-Type', 'text/html; charset=utf-8')
          .send(buildPreviewLockedHtml('Invalid preview link', 'Open Preview from Redline to generate a new preview session.'));
        return;
      }

      try {
        const ticketHash = sha256Hex(ticket);
        const exchanged = await mutateAppData((data) => {
          const idx = data.previewTickets.findIndex((t) => t.ticketHash === ticketHash);
          if (idx === -1) return null;
          const record = data.previewTickets[idx];
          // Single-use ticket: consume immediately.
          data.previewTickets.splice(idx, 1);
          if (new Date(record.expiresAt).getTime() <= Date.now()) return null;
          if (!data.sessions.some((s) => s.tokenHash === record.adminSessionHash)) return null;

          const previewToken = crypto.randomBytes(32).toString('base64url');
          data.previewSessions.push({
            tokenHash: sha256Hex(previewToken),
            adminSessionHash: record.adminSessionHash,
            project: record.project,
            createdAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + PREVIEW_SESSION_TTL_MS).toISOString(),
          });
          return { previewToken, project: record.project };
        });

        if (!exchanged) {
          clearPreviewSessionCookie(req, res);
          res
            .status(401)
            .setHeader('Content-Type', 'text/html; charset=utf-8')
            .send(buildPreviewLockedHtml('Preview link expired', 'This one-time preview link is expired or already used. Reopen Preview from Redline.'));
          return;
        }

        setPreviewSessionCookie(req, res, exchanged.previewToken);
        res.setHeader('Cache-Control', 'no-store');
        res.redirect(302, nextPath);
      } catch {
        res
          .status(500)
          .setHeader('Content-Type', 'text/html; charset=utf-8')
          .send(buildPreviewLockedHtml('Preview error', 'Could not establish a preview session.'));
      }
      return;
    }

    if (req.path === '/_redline/logout') {
      const token = extractPreviewCookieToken(req);
      if (token) {
        const tokenHash = sha256Hex(token);
        await mutateAppData((data) => {
          data.previewSessions = data.previewSessions.filter((s) => s.tokenHash !== tokenHash);
        }).catch(() => undefined);
      }
      clearPreviewSessionCookie(req, res);
      res
        .status(200)
        .setHeader('Content-Type', 'text/html; charset=utf-8')
        .send(buildPreviewLockedHtml('Preview locked', 'Your preview session has been cleared. Open Preview from Redline to unlock it again.'));
      return;
    }

    try {
      const previewSession = await resolveActivePreviewSession(req);
      if (!previewSession) {
        clearPreviewSessionCookie(req, res);
        res
          .status(401)
          .setHeader('Cache-Control', 'no-store')
          .setHeader('Content-Type', 'text/html; charset=utf-8')
          .send(buildPreviewLockedHtml('Preview locked', 'Sign in to Redline and open the Preview tab to authenticate this browser for project previews.'));
        return;
      }
      proxyPreviewHttpToSandbox(req, res, previewSession.project);
    } catch {
      res
        .status(500)
        .setHeader('Content-Type', 'text/html; charset=utf-8')
        .send(buildPreviewLockedHtml('Preview error', 'Failed to verify preview authentication.'));
    }
  });

  app.use(express.json({ limit: '256kb' }));

  app.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  app.use('/api', (_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  app.use('/api', verifyCsrfProtection);

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({
      status: 'ok',
      service: 'redline-app',
      sandboxConfigured: isSandboxConfigured(),
    });
  });

  app.get('/api/auth/status', async (req: Request, res: Response) => {
    try {
      const data = await readAppData();
      const usingEnvPassword = ENV_ADMIN_PASSWORD.length > 0;
      const initialized = usingEnvPassword || Boolean(data.auth.passwordHash);
      const token = extractSessionToken(req);
      let authenticated = false;
      let expiresAt: string | null = null;

      if (token) {
        const tokenHash = sha256Hex(token);
        const session = data.sessions.find((s) => s.tokenHash === tokenHash);
        if (session) {
          authenticated = true;
          expiresAt = session.expiresAt;
        }
      }

      res.json({
        initialized,
        authenticated,
        passwordSource: usingEnvPassword ? 'env' : data.auth.passwordHash ? 'local' : 'none',
        activeSessionCount: authenticated ? data.sessions.length : undefined,
        passwordUpdatedAt: authenticated ? data.auth.updatedAt : undefined,
        sessionExpiresAt: expiresAt,
        sandboxConfigured: isSandboxConfigured(),
      });
    } catch {
      res.status(500).json({ error: 'Failed to read server authentication state.' });
    }
  });

  app.post('/api/auth/setup', async (req: Request, res: Response) => {
    const ip = getClientIp(req);
    if (isRateLimited(ip)) {
      res.status(429).json({ error: 'Too many attempts. Wait 15 minutes and try again.' });
      return;
    }
    if (ENV_ADMIN_PASSWORD.length > 0) {
      res.status(409).json({ error: 'Admin password is already managed by REDLINE_ADMIN_PASSWORD.' });
      return;
    }
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const confirmPassword = typeof req.body?.confirmPassword === 'string' ? req.body.confirmPassword : '';
    if (password.length < MIN_PASSWORD_LENGTH || password.length > MAX_PASSWORD_LENGTH) {
      res.status(400).json({
        error: `Password must be between ${MIN_PASSWORD_LENGTH} and ${MAX_PASSWORD_LENGTH} characters.`,
      });
      return;
    }
    if (password !== confirmPassword) {
      res.status(400).json({ error: 'Passwords do not match.' });
      return;
    }

    try {
      const outcome = await mutateAppData(async (data) => {
        if (data.auth.passwordHash) return { conflict: true as const };
        data.auth.passwordHash = await hashPassword(password);
        data.auth.updatedAt = new Date().toISOString();
        data.sessions = [];
        const session = issueSession(data);
        return { conflict: false as const, session, updatedAt: data.auth.updatedAt };
      });
      if (outcome.conflict) {
        res.status(409).json({ error: 'Redline has already been initialized. Please sign in.' });
        return;
      }
      clearAuthAttempts(ip);
      setSessionCookie(req, res, outcome.session.token);
      res.status(201).json({
        authenticated: true,
        expiresAt: outcome.session.expiresAt,
        passwordSource: 'local',
        passwordUpdatedAt: outcome.updatedAt,
      });
    } catch {
      res.status(500).json({ error: 'Failed to save admin password.' });
    }
  });

  app.post('/api/auth/login', async (req: Request, res: Response) => {
    const ip = getClientIp(req);
    if (isRateLimited(ip)) {
      res.status(429).json({ error: 'Too many sign-in attempts. Wait 15 minutes and try again.' });
      return;
    }
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!password) {
      res.status(400).json({ error: 'Enter your password.' });
      return;
    }
    try {
      const data = await readAppData();
      const usingEnvPassword = ENV_ADMIN_PASSWORD.length > 0;
      if (!usingEnvPassword && !data.auth.passwordHash) {
        res.status(409).json({ error: 'Redline is not initialized yet. Create your password first.' });
        return;
      }
      const valid = usingEnvPassword
        ? verifyPlainSecret(password, ENV_ADMIN_PASSWORD)
        : await verifyPasswordHash(password, data.auth.passwordHash as string);
      if (!valid) {
        recordAuthAttempt(ip);
        res.status(401).json({ error: 'Incorrect password.' });
        return;
      }
      const session = await mutateAppData((latest) => issueSession(latest));
      clearAuthAttempts(ip);
      setSessionCookie(req, res, session.token);
      res.json({
        authenticated: true,
        expiresAt: session.expiresAt,
        passwordSource: usingEnvPassword ? 'env' : 'local',
      });
    } catch {
      res.status(500).json({ error: 'Sign-in failed due to a server error.' });
    }
  });

  async function requireAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
    const token = extractSessionToken(req);
    if (!token) {
      res.status(401).json({ error: 'Sign in required.' });
      return;
    }
    try {
      const data = await readAppData();
      const tokenHash = sha256Hex(token);
      const session = data.sessions.find((s) => s.tokenHash === tokenHash);
      if (!session) {
        clearSessionCookie(req, res);
        res.status(401).json({ error: 'Session expired or revoked. Sign in again.' });
        return;
      }
      res.locals.sessionTokenHash = tokenHash;
      next();
    } catch {
      res.status(500).json({ error: 'Failed to verify session.' });
    }
  }

  app.post('/api/auth/logout', requireAuth, async (req: Request, res: Response) => {
    const tokenHash = res.locals.sessionTokenHash as string;
    try {
      await mutateAppData((data) => {
        data.sessions = data.sessions.filter((s) => s.tokenHash !== tokenHash);
        data.previewSessions = data.previewSessions.filter((s) => s.adminSessionHash !== tokenHash);
        data.previewTickets = data.previewTickets.filter((t) => t.adminSessionHash !== tokenHash);
      });
      clearSessionCookie(req, res);
      res.json({ ok: true });
    } catch {
      res.status(500).json({ error: 'Failed to sign out cleanly.' });
    }
  });

  app.post('/api/auth/revoke-all', requireAuth, async (req: Request, res: Response) => {
    try {
      await mutateAppData((data) => {
        data.sessions = [];
        data.previewSessions = [];
        data.previewTickets = [];
      });
      clearSessionCookie(req, res);
      res.json({ ok: true });
    } catch {
      res.status(500).json({ error: 'Failed to revoke sessions.' });
    }
  });

  app.post('/api/auth/change-password', requireAuth, async (req: Request, res: Response) => {
    const ip = getClientIp(req);
    if (isRateLimited(ip)) {
      res.status(429).json({ error: 'Too many attempts. Wait 15 minutes and try again.' });
      return;
    }
    if (ENV_ADMIN_PASSWORD.length > 0) {
      res.status(409).json({
        error: 'Password is controlled by REDLINE_ADMIN_PASSWORD in your server environment.',
      });
      return;
    }
    const currentPassword = typeof req.body?.currentPassword === 'string' ? req.body.currentPassword : '';
    const newPassword = typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';
    const confirmPassword = typeof req.body?.confirmPassword === 'string' ? req.body.confirmPassword : '';
    if (!currentPassword) {
      res.status(400).json({ error: 'Enter your current password.' });
      return;
    }
    if (newPassword.length < MIN_PASSWORD_LENGTH || newPassword.length > MAX_PASSWORD_LENGTH) {
      res.status(400).json({
        error: `New password must be between ${MIN_PASSWORD_LENGTH} and ${MAX_PASSWORD_LENGTH} characters.`,
      });
      return;
    }
    if (newPassword !== confirmPassword) {
      res.status(400).json({ error: 'New passwords do not match.' });
      return;
    }
    try {
      const outcome = await mutateAppData(async (data) => {
        if (!data.auth.passwordHash) {
          return { ok: false as const, status: 409, error: 'No local password is configured.' };
        }
        const valid = await verifyPasswordHash(currentPassword, data.auth.passwordHash);
        if (!valid) {
          recordAuthAttempt(ip);
          return { ok: false as const, status: 401, error: 'Current password is incorrect.' };
        }
        data.auth.passwordHash = await hashPassword(newPassword);
        data.auth.updatedAt = new Date().toISOString();
        data.sessions = [];
        data.previewSessions = [];
        data.previewTickets = [];
        const session = issueSession(data);
        return { ok: true as const, session, updatedAt: data.auth.updatedAt };
      });
      if (!outcome.ok) {
        res.status(outcome.status).json({ error: outcome.error });
        return;
      }
      clearAuthAttempts(ip);
      setSessionCookie(req, res, outcome.session.token);
      res.json({
        authenticated: true,
        expiresAt: outcome.session.expiresAt,
        passwordUpdatedAt: outcome.updatedAt,
      });
    } catch {
      res.status(500).json({ error: 'Failed to update password.' });
    }
  });

  // --- Sandbox & Diagnostics ---
  app.get('/api/sandbox/health', requireAuth, async (_req: Request, res: Response) => {
    const result = await callSandbox('/internal/health');
    res.status(result.status).json(result.data);
  });

  app.get('/api/sandbox/agents', requireAuth, async (_req: Request, res: Response) => {
    const result = await callSandbox('/internal/config/agents');
    res.status(result.status).json(result.data);
  });

  app.get('/api/opencode/doc', requireAuth, async (_req: Request, res: Response) => {
    const result = await callSandbox('/internal/opencode/doc');
    res.status(result.status).json(result.data);
  });

  // --- Google Antigravity CLI (agy) Proxy Routes ---
  app.get('/api/agy/status', requireAuth, async (_req: Request, res: Response) => {
    const result = await callSandbox('/internal/agy/status');
    res.status(result.status).json(result.data);
  });

  app.post('/api/agy/login/start', requireAuth, async (_req: Request, res: Response) => {
    const result = await callSandbox('/internal/agy/login/start', {
      method: 'POST',
      timeoutMs: 15000,
    });
    res.status(result.status).json(result.data);
  });

  app.post('/api/agy/login/code', requireAuth, async (req: Request, res: Response) => {
    const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
    if (!code || code.length > 4096 || /[\r\n\0]/.test(code)) {
      res.status(400).json({
        error: 'Paste the single-line authorization code or callback URL from Google.',
      });
      return;
    }
    const result = await callSandbox('/internal/agy/login/code', {
      method: 'POST',
      body: { code },
      timeoutMs: 25000,
    });
    res.status(result.status).json(result.data);
  });

  app.post('/api/agy/login/cancel', requireAuth, async (_req: Request, res: Response) => {
    const result = await callSandbox('/internal/agy/login/cancel', { method: 'POST' });
    res.status(result.status).json(result.data);
  });

  app.post('/api/agy/logout', requireAuth, async (_req: Request, res: Response) => {
    const result = await callSandbox('/internal/agy/logout', {
      method: 'POST',
      timeoutMs: 15000,
    });
    res.status(result.status).json(result.data);
  });

  app.get('/api/agy/permissions', requireAuth, async (_req: Request, res: Response) => {
    const result = await callSandbox('/internal/agy/permissions');
    res.status(result.status).json(result.data);
  });

  app.put('/api/agy/permissions', requireAuth, async (req: Request, res: Response) => {
    const mode = req.body?.mode;
    const allowShellInWorkspace = Boolean(req.body?.allowShellInWorkspace);
    const result = await callSandbox('/internal/agy/permissions', {
      method: 'PUT',
      body: { mode, allowShellInWorkspace },
    });
    res.status(result.status).json(result.data);
  });

  // --- Projects ---
  app.get('/api/projects', requireAuth, async (_req: Request, res: Response) => {
    const result = await callSandbox('/internal/projects');
    res.status(result.status).json(result.data);
  });

  app.post('/api/projects', requireAuth, async (req: Request, res: Response) => {
    const projectName = validateProjectName(req.body?.name);
    if (!projectName) {
      res.status(400).json({
        error:
          'Project name must start with a lowercase letter or number, use only lowercase letters, numbers, dots, underscores, or hyphens, and be 63 characters or fewer.',
      });
      return;
    }
    const result = await callSandbox('/internal/projects', {
      method: 'POST',
      body: { name: projectName },
    });
    res.status(result.status).json(result.data);
  });

  app.delete('/api/projects/:name', requireAuth, async (req: Request, res: Response) => {
    const projectName = validateProjectName(req.params.name);
    if (!projectName) {
      res.status(400).json({ error: 'Invalid project folder name.' });
      return;
    }
    const confirmName = typeof req.body?.confirmName === 'string' ? req.body.confirmName.trim() : '';
    if (confirmName !== projectName) {
      res.status(400).json({ error: 'Confirmation name must match the project folder name exactly.' });
      return;
    }
    const result = await callSandbox(`/internal/projects/${encodeURIComponent(projectName)}`, {
      method: 'DELETE',
    });
    if (result.status >= 200 && result.status < 300) {
      await mutateAppData((data) => {
        data.chatSessions = data.chatSessions.filter((c) => c.project !== projectName);
        data.previewSessions = data.previewSessions.filter((p) => p.project !== projectName);
        data.previewTickets = data.previewTickets.filter((t) => t.project !== projectName);
      });
    }
    res.status(result.status).json(result.data);
  });

  app.get('/api/projects/:name/files', requireAuth, async (req: Request, res: Response) => {
    const projectName = validateProjectName(req.params.name);
    if (!projectName) {
      res.status(400).json({ error: 'Invalid project folder name.' });
      return;
    }
    const result = await callSandbox(`/internal/projects/${encodeURIComponent(projectName)}/files`);
    res.status(result.status).json(result.data);
  });

  // --- Dev Servers & Isolated Preview Auth ---
  app.get('/api/dev-servers', requireAuth, async (_req: Request, res: Response) => {
    const result = await callSandbox('/internal/dev-servers');
    res.status(result.status).json(result.data);
  });

  app.get('/api/dev-servers/:project/logs', requireAuth, async (req: Request, res: Response) => {
    const projectName = validateProjectName(req.params.project);
    if (!projectName) {
      res.status(400).json({ error: 'Invalid project folder name.' });
      return;
    }
    const sinceRaw = Number(req.query.since || 0);
    const since = Number.isFinite(sinceRaw) && sinceRaw > 0 ? Math.floor(sinceRaw) : 0;
    const result = await callSandbox(
      `/internal/dev-servers/${encodeURIComponent(projectName)}/logs?since=${since}`
    );
    res.status(result.status).json(result.data);
  });

  app.post('/api/dev-servers/:project/start', requireAuth, async (req: Request, res: Response) => {
    const projectName = validateProjectName(req.params.project);
    if (!projectName) {
      res.status(400).json({ error: 'Invalid project folder name.' });
      return;
    }
    const command = typeof req.body?.command === 'string' ? req.body.command.trim() : '';
    const result = await callSandbox(`/internal/dev-servers/${encodeURIComponent(projectName)}/start`, {
      method: 'POST',
      body: command ? { command } : {},
      timeoutMs: 15000,
    });
    res.status(result.status).json(result.data);
  });

  app.post('/api/dev-servers/:project/stop', requireAuth, async (req: Request, res: Response) => {
    const projectName = validateProjectName(req.params.project);
    if (!projectName) {
      res.status(400).json({ error: 'Invalid project folder name.' });
      return;
    }
    const result = await callSandbox(`/internal/dev-servers/${encodeURIComponent(projectName)}/stop`, {
      method: 'POST',
      timeoutMs: 15000,
    });
    res.status(result.status).json(result.data);
  });

  app.get('/api/preview/config', requireAuth, async (_req: Request, res: Response) => {
    try {
      const data = await readAppData();
      const configured = isIsolatedPreviewConfigured();
      let reason: string | null = null;
      if (!PREVIEW_DOMAIN_HOST) {
        reason = 'Set PREVIEW_DOMAIN (for example preview.yourdomain.com) in .env and point its DNS record to your VPS so previews stay isolated from Redline cookies and API.';
      } else if (REDLINE_DOMAIN_HOST && PREVIEW_DOMAIN_HOST === REDLINE_DOMAIN_HOST) {
        reason = 'PREVIEW_DOMAIN must be a different hostname from REDLINE_DOMAIN to prevent project code from accessing Redline cookies or API.';
      }
      res.json({
        configured,
        previewHost: PREVIEW_DOMAIN_HOST,
        previewOrigin: configured && PREVIEW_DOMAIN_HOST ? `https://${PREVIEW_DOMAIN_HOST}` : null,
        redlineHost: REDLINE_DOMAIN_HOST,
        isolatedOrigin: configured,
        activePreviewSessionCount: data.previewSessions.length,
        reason,
      });
    } catch {
      res.status(500).json({ error: 'Failed to load preview configuration.' });
    }
  });

  app.post('/api/preview/ticket', requireAuth, async (req: Request, res: Response) => {
    if (!isIsolatedPreviewConfigured() || !PREVIEW_DOMAIN_HOST) {
      res.status(503).json({
        code: 'PREVIEW_NOT_CONFIGURED',
        error: 'Configure a separate PREVIEW_DOMAIN in .env before opening project previews.',
      });
      return;
    }
    const projectName = validateProjectName(req.body?.project);
    if (!projectName) {
      res.status(400).json({ error: 'Select a valid project folder.' });
      return;
    }
    const adminSessionHash = res.locals.sessionTokenHash as string;
    const rawTicket = crypto.randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + PREVIEW_TICKET_TTL_MS).toISOString();

    try {
      await mutateAppData((data) => {
        // Keep ticket table clean and bounded.
        data.previewTickets = data.previewTickets.filter(
          (t) => new Date(t.expiresAt).getTime() > Date.now()
        );
        data.previewTickets.push({
          ticketHash: sha256Hex(rawTicket),
          adminSessionHash,
          project: projectName,
          createdAt: new Date().toISOString(),
          expiresAt,
        });
      });

      const previewOrigin = `https://${PREVIEW_DOMAIN_HOST}`;
      const authUrl = `${previewOrigin}/_redline/auth?ticket=${encodeURIComponent(rawTicket)}&next=%2F`;
      res.status(201).json({
        authUrl,
        previewOrigin,
        project: projectName,
        expiresAt,
      });
    } catch {
      res.status(500).json({ error: 'Failed to issue preview authentication ticket.' });
    }
  });

  app.post('/api/preview/revoke', requireAuth, async (_req: Request, res: Response) => {
    try {
      await mutateAppData((data) => {
        data.previewSessions = [];
        data.previewTickets = [];
      });
      res.json({ ok: true });
    } catch {
      res.status(500).json({ error: 'Failed to revoke preview sessions.' });
    }
  });

  // --- GitHub CLI Auth Proxy Routes ---
  app.get('/api/github/status', requireAuth, async (_req: Request, res: Response) => {
    const result = await callSandbox('/internal/github/status');
    res.status(result.status).json(result.data);
  });

  app.post('/api/github/login/start', requireAuth, async (_req: Request, res: Response) => {
    const result = await callSandbox('/internal/github/login/start', {
      method: 'POST',
      timeoutMs: 15000,
    });
    res.status(result.status).json(result.data);
  });

  app.post('/api/github/login/cancel', requireAuth, async (_req: Request, res: Response) => {
    const result = await callSandbox('/internal/github/login/cancel', { method: 'POST' });
    res.status(result.status).json(result.data);
  });

  app.post('/api/github/token', requireAuth, async (req: Request, res: Response) => {
    const token = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
    if (!token) {
      res.status(400).json({ error: 'Paste a fine-grained GitHub personal access token.' });
      return;
    }
    const result = await callSandbox('/internal/github/token', {
      method: 'POST',
      body: { token },
      timeoutMs: 20000,
    });
    res.status(result.status).json(result.data);
  });

  app.post('/api/github/logout', requireAuth, async (_req: Request, res: Response) => {
    const result = await callSandbox('/internal/github/logout', {
      method: 'POST',
      timeoutMs: 15000,
    });
    res.status(result.status).json(result.data);
  });

  // --- Git & Agent Worktree Proxy Routes ---
  app.post('/api/git/clone', requireAuth, async (req: Request, res: Response) => {
    const repoUrl = typeof req.body?.repoUrl === 'string' ? req.body.repoUrl.trim() : '';
    const projectName = validateProjectName(req.body?.name);
    if (!repoUrl) {
      res.status(400).json({ error: 'Enter a GitHub repository URL or owner/repo shorthand.' });
      return;
    }
    if (!projectName) {
      res.status(400).json({
        error:
          'Folder name must start with a lowercase letter or number, use only lowercase letters, numbers, dots, underscores, or hyphens, and be 63 characters or fewer.',
      });
      return;
    }
    const result = await callSandbox('/internal/git/clone', {
      method: 'POST',
      body: { repoUrl, name: projectName },
      timeoutMs: 130000,
    });
    res.status(result.status).json(result.data);
  });

  app.get('/api/git/:project/status', requireAuth, async (req: Request, res: Response) => {
    const projectName = validateProjectName(req.params.project);
    if (!projectName) {
      res.status(400).json({ error: 'Invalid project folder name.' });
      return;
    }
    const wt = typeof req.query.worktree === 'string' ? req.query.worktree : 'main';
    const result = await callSandbox(
      `/internal/git/${encodeURIComponent(projectName)}/status?worktree=${encodeURIComponent(wt)}`
    );
    res.status(result.status).json(result.data);
  });

  app.post('/api/git/:project/init', requireAuth, async (req: Request, res: Response) => {
    const projectName = validateProjectName(req.params.project);
    if (!projectName) {
      res.status(400).json({ error: 'Invalid project folder name.' });
      return;
    }
    const result = await callSandbox(`/internal/git/${encodeURIComponent(projectName)}/init`, {
      method: 'POST',
    });
    res.status(result.status).json(result.data);
  });

  app.post('/api/git/:project/worktree/ensure', requireAuth, async (req: Request, res: Response) => {
    const projectName = validateProjectName(req.params.project);
    if (!projectName) {
      res.status(400).json({ error: 'Invalid project folder name.' });
      return;
    }
    const result = await callSandbox(`/internal/git/${encodeURIComponent(projectName)}/worktree/ensure`, {
      method: 'POST',
      body: {
        agent: req.body?.agent,
        branch: req.body?.branch,
      },
      timeoutMs: 25000,
    });
    res.status(result.status).json(result.data);
  });

  app.get('/api/git/:project/diff', requireAuth, async (req: Request, res: Response) => {
    const projectName = validateProjectName(req.params.project);
    if (!projectName) {
      res.status(400).json({ error: 'Invalid project folder name.' });
      return;
    }
    const params = new URLSearchParams();
    if (typeof req.query.worktree === 'string') params.set('worktree', req.query.worktree);
    if (typeof req.query.target === 'string' && req.query.target.trim()) {
      params.set('target', req.query.target.trim());
    }
    if (typeof req.query.base === 'string' && req.query.base.trim()) {
      params.set('base', req.query.base.trim());
    }
    const result = await callSandbox(
      `/internal/git/${encodeURIComponent(projectName)}/diff?${params.toString()}`,
      { timeoutMs: 20000 }
    );
    res.status(result.status).json(result.data);
  });

  app.post('/api/git/:project/branch', requireAuth, async (req: Request, res: Response) => {
    const projectName = validateProjectName(req.params.project);
    if (!projectName) {
      res.status(400).json({ error: 'Invalid project folder name.' });
      return;
    }
    const result = await callSandbox(`/internal/git/${encodeURIComponent(projectName)}/branch`, {
      method: 'POST',
      body: {
        action: req.body?.action,
        branch: req.body?.branch,
        from: req.body?.from,
      },
    });
    res.status(result.status).json(result.data);
  });

  app.post('/api/git/:project/commit', requireAuth, async (req: Request, res: Response) => {
    const projectName = validateProjectName(req.params.project);
    if (!projectName) {
      res.status(400).json({ error: 'Invalid project folder name.' });
      return;
    }
    const result = await callSandbox(`/internal/git/${encodeURIComponent(projectName)}/commit`, {
      method: 'POST',
      body: {
        worktree: req.body?.worktree,
        message: req.body?.message,
      },
      timeoutMs: 20000,
    });
    res.status(result.status).json(result.data);
  });

  app.post('/api/git/:project/pull', requireAuth, async (req: Request, res: Response) => {
    const projectName = validateProjectName(req.params.project);
    if (!projectName) {
      res.status(400).json({ error: 'Invalid project folder name.' });
      return;
    }
    const result = await callSandbox(`/internal/git/${encodeURIComponent(projectName)}/pull`, {
      method: 'POST',
      body: { worktree: req.body?.worktree },
      timeoutMs: 70000,
    });
    res.status(result.status).json(result.data);
  });

  app.post('/api/git/:project/push', requireAuth, async (req: Request, res: Response) => {
    const projectName = validateProjectName(req.params.project);
    if (!projectName) {
      res.status(400).json({ error: 'Invalid project folder name.' });
      return;
    }
    const result = await callSandbox(`/internal/git/${encodeURIComponent(projectName)}/push`, {
      method: 'POST',
      body: { worktree: req.body?.worktree, branch: req.body?.branch },
      timeoutMs: 70000,
    });
    res.status(result.status).json(result.data);
  });

  app.post('/api/git/:project/merge', requireAuth, async (req: Request, res: Response) => {
    const projectName = validateProjectName(req.params.project);
    if (!projectName) {
      res.status(400).json({ error: 'Invalid project folder name.' });
      return;
    }
    const result = await callSandbox(`/internal/git/${encodeURIComponent(projectName)}/merge`, {
      method: 'POST',
      body: { sourceBranch: req.body?.sourceBranch },
      timeoutMs: 35000,
    });
    res.status(result.status).json(result.data);
  });

  app.post('/api/git/:project/merge/abort', requireAuth, async (req: Request, res: Response) => {
    const projectName = validateProjectName(req.params.project);
    if (!projectName) {
      res.status(400).json({ error: 'Invalid project folder name.' });
      return;
    }
    const result = await callSandbox(`/internal/git/${encodeURIComponent(projectName)}/merge/abort`, {
      method: 'POST',
      timeoutMs: 15000,
    });
    res.status(result.status).json(result.data);
  });

  app.post('/api/git/:project/review', requireAuth, async (req: Request, res: Response) => {
    const projectName = validateProjectName(req.params.project);
    if (!projectName) {
      res.status(400).json({ error: 'Invalid project folder name.' });
      return;
    }
    if (!isSandboxConfigured()) {
      res.status(503).json({ error: 'Sandbox connection is not configured.' });
      return;
    }

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const controller = new AbortController();
    req.on('close', () => controller.abort());

    try {
      const upstream = await fetch(
        `${SANDBOX_URL}/internal/git/${encodeURIComponent(projectName)}/review`,
        {
          method: 'POST',
          headers: {
            'X-Sandbox-Secret': SANDBOX_SECRET,
            'Content-Type': 'application/json',
            Accept: 'text/event-stream',
          },
          body: JSON.stringify({
            targetBranch: req.body?.targetBranch,
            baseBranch: req.body?.baseBranch,
            reviewerAgent: req.body?.reviewerAgent,
          }),
          signal: controller.signal,
        }
      );

      if (!upstream.ok || !upstream.body) {
        const text = await upstream.text().catch(() => '');
        let msg = `Review failed (HTTP ${upstream.status}).`;
        try {
          const parsed = JSON.parse(text) as { error?: string };
          if (parsed.error) msg = parsed.error;
        } catch {
          // keep default
        }
        res.write(`event: error\ndata: ${JSON.stringify({ message: msg })}\n\n`);
        res.end();
        return;
      }

      const reader = upstream.body.getReader();
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        res.write(Buffer.from(value));
      }
      if (!res.writableEnded) res.end();
    } catch (error) {
      if (!res.writableEnded) {
        const msg = error instanceof Error ? error.message.slice(0, 200) : 'Review stream interrupted.';
        res.write(`event: error\ndata: ${JSON.stringify({ message: msg })}\n\n`);
        res.end();
      }
    }
  });

  // --- Settings (Encrypted Provider API Keys & Default Model) ---
  app.get('/api/settings', requireAuth, async (_req: Request, res: Response) => {
    try {
      const data = await readAppData();
      const hasVaultGeminiKey = data.providerKeys.some(
        (k) => k.providerId === 'google' || k.providerId === 'gemini'
      );
      res.json({
        providerKeys: data.providerKeys.map((k) => ({
          providerId: k.providerId,
          configured: true,
          hint: k.hint,
          updatedAt: k.updatedAt,
        })),
        defaultAgent: data.defaultAgent,
        agentModels: data.agentModels,
        defaultModel: data.defaultModel,
        liveModel: data.liveModel,
        liveConfigured: Boolean(ENV_GEMINI_API_KEY) || hasVaultGeminiKey,
        encryptionKeySource: SETTINGS_ENCRYPTION_KEY
          ? 'SETTINGS_ENCRYPTION_KEY'
          : SANDBOX_SECRET.length >= 16
            ? 'SANDBOX_SECRET'
            : 'local_keyfile',
      });
    } catch {
      res.status(500).json({ error: 'Failed to load settings.' });
    }
  });

  app.put('/api/settings/provider-key', requireAuth, async (req: Request, res: Response) => {
    const providerId = typeof req.body?.providerId === 'string' ? req.body.providerId.trim().toLowerCase() : '';
    const apiKey = typeof req.body?.apiKey === 'string' ? req.body.apiKey.trim() : '';
    if (!PROVIDER_ID_PATTERN.test(providerId)) {
      res.status(400).json({
        error: 'Provider ID must use lowercase letters, numbers, hyphens, or underscores.',
      });
      return;
    }
    if (apiKey.length < 8 || apiKey.length > 512) {
      res.status(400).json({ error: 'Enter a valid API key (8 to 512 characters).' });
      return;
    }

    try {
      const encrypted = await encryptSecret(apiKey);
      const hint = maskKeyHint(apiKey);
      const updatedAt = new Date().toISOString();

      await mutateAppData((data) => {
        const idx = data.providerKeys.findIndex((k) => k.providerId === providerId);
        const record: StoredProviderKey = { providerId, encrypted, hint, updatedAt };
        if (idx >= 0) data.providerKeys[idx] = record;
        else data.providerKeys.push(record);
        data.providerKeys.sort((a, b) => a.providerId.localeCompare(b.providerId));
      });

      const syncResult = await callSandbox('/internal/opencode/auth', {
        method: 'POST',
        body: { providerId, apiKey },
        timeoutMs: 15000,
      });

      res.json({
        providerKey: { providerId, configured: true, hint, updatedAt },
        sandboxSynced: syncResult.status >= 200 && syncResult.status < 300,
        sandboxSyncNote:
          syncResult.status >= 200 && syncResult.status < 300
            ? 'Synced to OpenCode inside redline-sandbox.'
            : 'Saved encrypted in /data. Will sync once redline-sandbox is reachable.',
      });
    } catch {
      res.status(500).json({ error: 'Failed to save provider API key.' });
    }
  });

  app.delete('/api/settings/provider-key/:providerId', requireAuth, async (req: Request, res: Response) => {
    const providerId =
      typeof req.params.providerId === 'string' ? req.params.providerId.trim().toLowerCase() : '';
    if (!PROVIDER_ID_PATTERN.test(providerId)) {
      res.status(400).json({ error: 'Invalid provider ID.' });
      return;
    }
    try {
      await mutateAppData((data) => {
        data.providerKeys = data.providerKeys.filter((k) => k.providerId !== providerId);
      });
      await callSandbox('/internal/opencode/auth', {
        method: 'POST',
        body: { providerId, apiKey: '' },
        timeoutMs: 12000,
      });
      res.json({ ok: true, removed: providerId });
    } catch {
      res.status(500).json({ error: 'Failed to remove provider API key.' });
    }
  });

  app.put('/api/settings/defaults', requireAuth, async (req: Request, res: Response) => {
    const rawAgent = req.body?.defaultAgent;
    if (rawAgent !== 'opencode' && rawAgent !== 'agy') {
      res.status(400).json({ error: 'Default agent must be "opencode" or "agy".' });
      return;
    }
    try {
      await mutateAppData((data) => {
        data.defaultAgent = rawAgent;
      });
      res.json({ defaultAgent: rawAgent });
    } catch {
      res.status(500).json({ error: 'Failed to save default agent.' });
    }
  });

  app.put('/api/settings/model', requireAuth, async (req: Request, res: Response) => {
    const agentRaw = req.body?.agent;
    const providerID = typeof req.body?.providerID === 'string' ? req.body.providerID.trim().slice(0, 80) : '';
    const modelID = typeof req.body?.modelID === 'string' ? req.body.modelID.trim().slice(0, 120) : '';

    if (agentRaw !== undefined && agentRaw !== 'opencode' && agentRaw !== 'agy') {
      res.status(400).json({ error: 'Agent must be "opencode" or "agy".' });
      return;
    }
    if (modelID && !/^[A-Za-z0-9._:/-]+$/.test(modelID)) {
      res.status(400).json({ error: 'Model ID contains invalid characters.' });
      return;
    }
    if (providerID && !/^[A-Za-z0-9._-]+$/.test(providerID)) {
      res.status(400).json({ error: 'Provider ID contains invalid characters.' });
      return;
    }

    try {
      const updated = await mutateAppData((data) => {
        if (agentRaw === 'agy') {
          data.agentModels.agy = { modelID };
        } else {
          data.agentModels.opencode = { providerID, modelID };
          data.defaultModel = { providerID, modelID };
        }
        return {
          agentModels: data.agentModels,
          defaultModel: data.defaultModel,
        };
      });
      res.json(updated);
    } catch {
      res.status(500).json({ error: 'Failed to save model preference.' });
    }
  });

  app.put('/api/settings/live-model', requireAuth, async (req: Request, res: Response) => {
    const rawModel = typeof req.body?.liveModel === 'string' ? req.body.liveModel.trim() : '';
    const cleaned = rawModel.replace(/^models\//, '') || DEFAULT_LIVE_MODEL;
    if (!LIVE_MODEL_PATTERN.test(cleaned)) {
      res.status(400).json({ error: 'Enter a valid Gemini Live model ID (e.g. gemini-4-live).' });
      return;
    }
    try {
      await mutateAppData((data) => {
        data.liveModel = cleaned;
      });
      res.json({ liveModel: cleaned });
    } catch {
      res.status(500).json({ error: 'Failed to save Gemini Live model.' });
    }
  });

  // --- Phase 7: Gemini Live Ephemeral Token Endpoint ---
  // Mints a short-lived, single-use token locked to the configured Live model, system prompt, and single run_task tool.
  // The real GEMINI_API_KEY never leaves the server.
  app.post('/api/live/token', requireAuth, async (req: Request, res: Response) => {
    const project = typeof req.body?.project === 'string' ? req.body.project.trim() : '';
    const agentRaw = typeof req.body?.agent === 'string' ? req.body.agent.trim() : '';
    const agent: AgentKind = agentRaw === 'agy' ? 'agy' : 'opencode';
    const agentLabel = agent === 'agy' ? 'Antigravity' : 'OpenCode';

    if (project && !PROJECT_NAME_PATTERN.test(project)) {
      res.status(400).json({ error: 'Invalid project name.' });
      return;
    }

    try {
      const data = await readAppData();
      let liveClient = envLiveAi;

      if (!liveClient) {
        const storedGoogleKey = data.providerKeys.find(
          (k) => k.providerId === 'google' || k.providerId === 'gemini'
        );
        if (storedGoogleKey) {
          const decrypted = await decryptSecret(storedGoogleKey.encrypted);
          if (decrypted) {
            liveClient = new GoogleGenAI({
              apiKey: decrypted,
              apiVersion: 'v1beta',
              httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
            });
          }
        }
      }

      if (!liveClient) {
        res.status(503).json({
          code: 'GEMINI_KEY_MISSING',
          error:
            'Gemini API key is not configured on the server. Set GEMINI_API_KEY in .env (or add a Google Gemini key under Settings → Provider API keys) to enable voice mode.',
        });
        return;
      }

      const bareModel = (data.liveModel || DEFAULT_LIVE_MODEL).replace(/^models\//, '');
      const fullModel = `models/${bareModel}`;
      const projectClause = project ? ` on project "${project}"` : '';

      const systemInstruction = [
        `You are the concise voice interface for Redline, controlling the ${agentLabel} coding agent${projectClause}.`,
        'You have exactly one tool: run_task. Call run_task whenever the user asks to inspect, create, edit, debug, test, run, or explain code in the project.',
        'For any task dispatched via run_task: immediately after the tool returns status "started", briefly tell the user you have started it and will give a short summary when it finishes.',
        'When the app later delivers a completed task summary message, speak a concise plain-language summary in 1 to 3 short sentences.',
        'Never read code, diffs, JSON, stack traces, or long file paths aloud.',
        'Keep every spoken reply natural, direct, and brief.',
      ].join(' ');

      const runTaskDeclaration = {
        name: 'run_task',
        description:
          `Dispatches a coding or project task to ${agentLabel}${projectClause} using the main Redline chat pipeline and history.`,
        parameters: {
          type: Type.OBJECT,
          properties: {
            task: {
              type: Type.STRING,
              description: 'Clear, complete instruction describing what the coding agent should do.',
            },
          },
          required: ['task'],
        },
      };

      const nowMs = Date.now();
      const expireTime = new Date(nowMs + LIVE_TOKEN_EXPIRE_MS).toISOString();
      const newSessionExpireTime = new Date(nowMs + LIVE_NEW_SESSION_EXPIRE_MS).toISOString();

      const authToken = await liveClient.authTokens.create({
        config: {
          uses: 1,
          expireTime,
          newSessionExpireTime,
          liveConnectConstraints: {
            model: fullModel,
            config: {
              responseModalities: [Modality.AUDIO],
              inputAudioTranscription: {},
              outputAudioTranscription: {},
              systemInstruction: {
                parts: [{ text: systemInstruction }],
              },
              tools: [{ functionDeclarations: [runTaskDeclaration] }],
            },
          },
        },
      });

      const tokenName = authToken?.name;
      if (!tokenName || typeof tokenName !== 'string') {
        res.status(502).json({ error: 'Gemini Live did not return an ephemeral token.' });
        return;
      }

      const wsUrl =
        `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained?access_token=${encodeURIComponent(tokenName)}`;

      res.json({
        token: tokenName,
        model: fullModel,
        wsUrl,
        expiresAt: expireTime,
        project,
        agent,
      });
    } catch (err) {
      const rawMessage = err instanceof Error ? err.message : 'Failed to create Gemini Live ephemeral token.';
      // Never echo credentials if an upstream error includes query params or headers.
      const safeMessage = rawMessage
        .replace(/AIza[0-9A-Za-z_-]{10,}/g, '[redacted]')
        .replace(/key=[^&\s]+/gi, 'key=[redacted]')
        .slice(0, 260);
      res.status(502).json({ error: safeMessage });
    }
  });

  // --- Phase 5: Resource Usage, Separated Agent Configs, Instructions, Backups, Permissions, Skills & Plugins ---
  app.get('/api/resources', requireAuth, async (_req: Request, res: Response) => {
    const result = await callSandbox('/internal/resources');
    res.status(result.status).json(result.data);
  });

  app.get('/api/agents/:agent/instructions', requireAuth, async (req: Request, res: Response) => {
    const agent = req.params.agent === 'agy' ? 'agy' : req.params.agent === 'opencode' ? 'opencode' : null;
    if (!agent) {
      res.status(400).json({ error: 'Agent must be opencode or agy.' });
      return;
    }
    const result = await callSandbox(`/internal/agents/${agent}/instructions`);
    res.status(result.status).json(result.data);
  });

  app.put('/api/agents/:agent/instructions', requireAuth, async (req: Request, res: Response) => {
    const agent = req.params.agent === 'agy' ? 'agy' : req.params.agent === 'opencode' ? 'opencode' : null;
    if (!agent) {
      res.status(400).json({ error: 'Agent must be opencode or agy.' });
      return;
    }
    const result = await callSandbox(`/internal/agents/${agent}/instructions`, {
      method: 'PUT',
      body: { content: typeof req.body?.content === 'string' ? req.body.content : '' },
    });
    res.status(result.status).json(result.data);
  });

  app.get('/api/agents/:agent/config', requireAuth, async (req: Request, res: Response) => {
    const agent = req.params.agent === 'agy' ? 'agy' : req.params.agent === 'opencode' ? 'opencode' : null;
    if (!agent) {
      res.status(400).json({ error: 'Agent must be opencode or agy.' });
      return;
    }
    const result = await callSandbox(`/internal/agents/${agent}/config`);
    res.status(result.status).json(result.data);
  });

  app.put('/api/agents/:agent/config', requireAuth, async (req: Request, res: Response) => {
    const agent = req.params.agent === 'agy' ? 'agy' : req.params.agent === 'opencode' ? 'opencode' : null;
    if (!agent) {
      res.status(400).json({ error: 'Agent must be opencode or agy.' });
      return;
    }
    const result = await callSandbox(`/internal/agents/${agent}/config`, {
      method: 'PUT',
      body: { content: typeof req.body?.content === 'string' ? req.body.content : '' },
    });
    res.status(result.status).json(result.data);
  });

  app.post('/api/agents/:agent/config/restore', requireAuth, async (req: Request, res: Response) => {
    const agent = req.params.agent === 'agy' ? 'agy' : req.params.agent === 'opencode' ? 'opencode' : null;
    if (!agent) {
      res.status(400).json({ error: 'Agent must be opencode or agy.' });
      return;
    }
    const result = await callSandbox(`/internal/agents/${agent}/config/restore`, {
      method: 'POST',
      body: { backupName: typeof req.body?.backupName === 'string' ? req.body.backupName : '' },
    });
    res.status(result.status).json(result.data);
  });

  app.get('/api/opencode/permissions', requireAuth, async (_req: Request, res: Response) => {
    const result = await callSandbox('/internal/opencode/permissions');
    res.status(result.status).json(result.data);
  });

  app.put('/api/opencode/permissions', requireAuth, async (req: Request, res: Response) => {
    const result = await callSandbox('/internal/opencode/permissions', {
      method: 'PUT',
      body: { permissions: req.body?.permissions || {} },
    });
    res.status(result.status).json(result.data);
  });

  app.get('/api/agents/:agent/extensions', requireAuth, async (req: Request, res: Response) => {
    const agent = req.params.agent === 'agy' ? 'agy' : req.params.agent === 'opencode' ? 'opencode' : null;
    if (!agent) {
      res.status(400).json({ error: 'Agent must be opencode or agy.' });
      return;
    }
    const result = await callSandbox(`/internal/agents/${agent}/extensions`);
    res.status(result.status).json(result.data);
  });

  app.get('/api/agents/:agent/skills/:id', requireAuth, async (req: Request, res: Response) => {
    const agent = req.params.agent === 'agy' ? 'agy' : req.params.agent === 'opencode' ? 'opencode' : null;
    const id = typeof req.params.id === 'string' ? req.params.id : '';
    if (!agent || !id) {
      res.status(400).json({ error: 'Valid agent and skill ID are required.' });
      return;
    }
    const result = await callSandbox(`/internal/agents/${agent}/skills/${encodeURIComponent(id)}`);
    res.status(result.status).json(result.data);
  });

  app.post('/api/agents/:agent/skills', requireAuth, async (req: Request, res: Response) => {
    const agent = req.params.agent === 'agy' ? 'agy' : req.params.agent === 'opencode' ? 'opencode' : null;
    if (!agent) {
      res.status(400).json({ error: 'Agent must be opencode or agy.' });
      return;
    }
    const result = await callSandbox(`/internal/agents/${agent}/skills`, {
      method: 'POST',
      body: {
        id: req.body?.id,
        content: req.body?.content,
      },
    });
    res.status(result.status).json(result.data);
  });

  app.delete('/api/agents/:agent/skills/:id', requireAuth, async (req: Request, res: Response) => {
    const agent = req.params.agent === 'agy' ? 'agy' : req.params.agent === 'opencode' ? 'opencode' : null;
    const id = typeof req.params.id === 'string' ? req.params.id : '';
    if (!agent || !id) {
      res.status(400).json({ error: 'Valid agent and skill ID are required.' });
      return;
    }
    const result = await callSandbox(`/internal/agents/${agent}/skills/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
    res.status(result.status).json(result.data);
  });

  app.get('/api/agents/:agent/plugins/:id', requireAuth, async (req: Request, res: Response) => {
    const agent = req.params.agent === 'agy' ? 'agy' : req.params.agent === 'opencode' ? 'opencode' : null;
    const id = typeof req.params.id === 'string' ? req.params.id : '';
    if (!agent || !id) {
      res.status(400).json({ error: 'Valid agent and plugin ID are required.' });
      return;
    }
    const result = await callSandbox(`/internal/agents/${agent}/plugins/${encodeURIComponent(id)}`);
    res.status(result.status).json(result.data);
  });

  app.post('/api/agents/:agent/plugins', requireAuth, async (req: Request, res: Response) => {
    const agent = req.params.agent === 'agy' ? 'agy' : req.params.agent === 'opencode' ? 'opencode' : null;
    if (!agent) {
      res.status(400).json({ error: 'Agent must be opencode or agy.' });
      return;
    }
    const result = await callSandbox(`/internal/agents/${agent}/plugins`, {
      method: 'POST',
      body: {
        kind: req.body?.kind,
        id: req.body?.id,
        fileName: req.body?.fileName,
        packageSpec: req.body?.packageSpec,
        content: req.body?.content,
        confirmCodeExecution: req.body?.confirmCodeExecution === true,
      },
    });
    res.status(result.status).json(result.data);
  });

  app.delete('/api/agents/:agent/plugins/:id', requireAuth, async (req: Request, res: Response) => {
    const agent = req.params.agent === 'agy' ? 'agy' : req.params.agent === 'opencode' ? 'opencode' : null;
    const id = typeof req.params.id === 'string' ? req.params.id : '';
    if (!agent || !id) {
      res.status(400).json({ error: 'Valid agent and plugin ID are required.' });
      return;
    }
    const result = await callSandbox(`/internal/agents/${agent}/plugins/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
    res.status(result.status).json(result.data);
  });

  // --- Dual-Agent Chat Sessions & Streaming History ---
  app.get('/api/chat/sessions', requireAuth, async (req: Request, res: Response) => {
    const projectFilter = typeof req.query.project === 'string' ? req.query.project.trim() : '';
    const agentFilter = typeof req.query.agent === 'string' ? req.query.agent.trim() : '';
    try {
      const data = await readAppData();
      const sessions = data.chatSessions
        .filter((s) => (!projectFilter ? true : s.project === projectFilter))
        .filter((s) =>
          agentFilter === 'opencode' || agentFilter === 'agy' ? s.agent === agentFilter : true
        )
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .map((s) => ({
          id: s.id,
          agent: s.agent,
          opencodeSessionId: s.opencodeSessionId,
          agentSessionId: s.agentSessionId,
          project: s.project,
          title: s.title,
          messageCount: s.messages.length,
          createdAt: s.createdAt,
          updatedAt: s.updatedAt,
        }));
      res.json({ sessions });
    } catch {
      res.status(500).json({ error: 'Failed to load chat sessions.' });
    }
  });

  app.get('/api/chat/sessions/:id', requireAuth, async (req: Request, res: Response) => {
    const id = String(req.params.id || '').trim();
    try {
      const data = await readAppData();
      const session = data.chatSessions.find((s) => s.id === id);
      if (!session) {
        res.status(404).json({ error: 'Chat session not found.' });
        return;
      }
      res.json({ session });
    } catch {
      res.status(500).json({ error: 'Failed to load chat session.' });
    }
  });

  app.post('/api/chat/sessions', requireAuth, async (req: Request, res: Response) => {
    const project = validateProjectName(req.body?.project);
    const agent: AgentKind = req.body?.agent === 'agy' ? 'agy' : 'opencode';
    const title = typeof req.body?.title === 'string' ? req.body.title.trim().slice(0, 80) : '';

    if (!project) {
      res.status(400).json({ error: 'Select a valid project folder first.' });
      return;
    }

    let opencodeSessionId = '';
    if (agent === 'opencode') {
      const upstream = await callSandbox('/internal/opencode/sessions', {
        method: 'POST',
        body: { project, title: title || project },
        timeoutMs: 15000,
      });
      if (upstream.status < 200 || upstream.status >= 300) {
        res.status(upstream.status).json(upstream.data);
        return;
      }
      const payload = upstream.data as { sessionId?: string };
      opencodeSessionId = typeof payload.sessionId === 'string' ? payload.sessionId : '';
      if (!opencodeSessionId) {
        res.status(502).json({ error: 'OpenCode did not return a session ID.' });
        return;
      }
    }

    const now = new Date().toISOString();
    const record: StoredChatSession = {
      id: `chat_${crypto.randomBytes(8).toString('hex')}`,
      agent,
      opencodeSessionId,
      agentSessionId: opencodeSessionId,
      project,
      title: title || 'New chat',
      createdAt: now,
      updatedAt: now,
      messages: [],
    };

    await mutateAppData((data) => {
      data.chatSessions.unshift(record);
    });

    res.status(201).json({ session: record });
  });

  app.delete('/api/chat/sessions/:id', requireAuth, async (req: Request, res: Response) => {
    const id = String(req.params.id || '').trim();
    try {
      const removed = await mutateAppData((data) => {
        const idx = data.chatSessions.findIndex((s) => s.id === id);
        if (idx === -1) return null;
        const [entry] = data.chatSessions.splice(idx, 1);
        return entry;
      });
      if (!removed) {
        res.status(404).json({ error: 'Chat session not found.' });
        return;
      }
      res.json({ ok: true, deleted: id });
    } catch {
      res.status(500).json({ error: 'Failed to delete chat session.' });
    }
  });

  app.post('/api/chat/sessions/:id/abort', requireAuth, async (req: Request, res: Response) => {
    const id = String(req.params.id || '').trim();
    try {
      const data = await readAppData();
      const session = data.chatSessions.find((s) => s.id === id);
      if (!session) {
        res.status(404).json({ error: 'Chat session not found.' });
        return;
      }

      if (session.agent === 'agy') {
        const runId = activeAgyRunByChatId.get(id);
        if (!runId) {
          res.json({ ok: true, aborted: false });
          return;
        }
        const result = await callSandbox('/internal/agy/abort', {
          method: 'POST',
          body: { runId },
          timeoutMs: 8000,
        });
        activeAgyRunByChatId.delete(id);
        res.status(result.status).json(result.data);
        return;
      }

      const result = await callSandbox(
        `/internal/opencode/sessions/${encodeURIComponent(session.opencodeSessionId)}/abort`,
        {
          method: 'POST',
          body: { project: session.project },
          timeoutMs: 8000,
        }
      );
      res.status(result.status).json(result.data);
    } catch {
      res.status(500).json({ error: 'Failed to stop generation.' });
    }
  });

  app.post('/api/chat/sessions/:id/messages', requireAuth, async (req: Request, res: Response) => {
    const id = String(req.params.id || '').trim();
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';

    if (!text) {
      res.status(400).json({ error: 'Enter a message.' });
      return;
    }
    if (!isSandboxConfigured()) {
      res.status(503).json({
        code: 'SANDBOX_NOT_CONFIGURED',
        error: 'Sandbox connection is not configured. Set SANDBOX_URL and SANDBOX_SECRET.',
      });
      return;
    }

    const data = await readAppData();
    const session = data.chatSessions.find((s) => s.id === id);
    if (!session) {
      res.status(404).json({ error: 'Chat session not found.' });
      return;
    }

    const userMessage: StoredChatMessage = {
      id: `msg_${crypto.randomBytes(6).toString('hex')}`,
      role: 'user',
      text,
      tools: [],
      status: 'done',
      createdAt: new Date().toISOString(),
    };
    const assistantMessageId = `msg_${crypto.randomBytes(6).toString('hex')}`;
    const assistantStartedAt = new Date().toISOString();
    const runId = `run_${crypto.randomBytes(8).toString('hex')}`;

    await mutateAppData((latest) => {
      const target = latest.chatSessions.find((s) => s.id === id);
      if (!target) return;
      target.messages.push(userMessage);
      if (target.title === 'New chat' || target.title === target.project) {
        target.title = text.replace(/\s+/g, ' ').slice(0, 64);
      }
      target.messages.push({
        id: assistantMessageId,
        role: 'assistant',
        text: '',
        tools: [],
        status: 'streaming',
        createdAt: assistantStartedAt,
      });
      target.updatedAt = assistantStartedAt;
    });

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const sendEvent = (event: string, payload: unknown) => {
      if (!res.writableEnded) {
        res.write(`event: ${event}\n`);
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      }
    };

    sendEvent('meta', { userMessage, assistantMessageId, agent: session.agent });

    const upstreamAbort = new AbortController();
    let clientDisconnected = false;
    req.on('close', () => {
      clientDisconnected = true;
      upstreamAbort.abort();
    });

    let accumulatedText = '';
    const tools: StoredToolEvent[] = [];
    let finalStatus: StoredChatMessage['status'] = 'done';
    let finalError: string | null = null;
    let capturedConversationId = session.agentSessionId;

    const isAgy = session.agent === 'agy';
    const upstreamUrl = isAgy
      ? `${SANDBOX_URL}/internal/agy/prompt`
      : `${SANDBOX_URL}/internal/opencode/sessions/${encodeURIComponent(session.opencodeSessionId)}/prompt`;
    const upstreamBody = isAgy
      ? {
          runId,
          project: session.project,
          text,
          conversationId: session.agentSessionId || undefined,
          model: data.agentModels.agy.modelID || undefined,
        }
      : {
          project: session.project,
          text,
          providerID: data.agentModels.opencode.providerID || undefined,
          modelID: data.agentModels.opencode.modelID || undefined,
        };

    if (isAgy) {
      activeAgyRunByChatId.set(id, runId);
    }

    try {
      const upstreamRes = await fetch(upstreamUrl, {
        method: 'POST',
        headers: {
          'X-Sandbox-Secret': SANDBOX_SECRET,
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
        },
        body: JSON.stringify(upstreamBody),
        signal: upstreamAbort.signal,
      });

      if (!upstreamRes.ok || !upstreamRes.body) {
        const errText = await upstreamRes.text().catch(() => '');
        let message = `Sandbox error (HTTP ${upstreamRes.status}).`;
        try {
          const parsedErr = JSON.parse(errText) as { error?: string };
          if (parsedErr.error) message = parsedErr.error;
        } catch {
          // keep default
        }
        finalStatus = 'error';
        finalError = message;
        sendEvent('error', { message });
      } else {
        const reader = upstreamRes.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        while (!clientDisconnected) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });

          let sep = buffer.indexOf('\n\n');
          while (sep !== -1) {
            const block = buffer.slice(0, sep);
            buffer = buffer.slice(sep + 2);
            sep = buffer.indexOf('\n\n');

            let eventName = 'message';
            const dataLines: string[] = [];
            for (const line of block.split('\n')) {
              if (line.startsWith('event:')) eventName = line.slice(6).trim();
              else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
            }
            if (dataLines.length === 0) continue;

            let payload: Record<string, unknown>;
            try {
              payload = JSON.parse(dataLines.join('\n')) as Record<string, unknown>;
            } catch {
              continue;
            }

            if (eventName === 'conversation' && typeof payload.conversationId === 'string') {
              capturedConversationId = payload.conversationId;
              sendEvent('conversation', { conversationId: capturedConversationId });
            } else if (eventName === 'delta' && typeof payload.text === 'string') {
              accumulatedText += payload.text;
              sendEvent('delta', { text: payload.text });
            } else if (eventName === 'tool' && typeof payload.tool === 'string') {
              const toolEvent: StoredToolEvent = {
                id: typeof payload.id === 'string' ? payload.id : `${payload.tool}_${tools.length}`,
                tool: payload.tool,
                status: typeof payload.status === 'string' ? payload.status : 'running',
                title: typeof payload.title === 'string' ? payload.title : undefined,
              };
              const existingIdx = tools.findIndex((t) => t.id === toolEvent.id);
              if (existingIdx >= 0) tools[existingIdx] = toolEvent;
              else tools.push(toolEvent);
              sendEvent('tool', toolEvent);
            } else if (eventName === 'status') {
              sendEvent('status', payload);
            } else if (eventName === 'error') {
              finalStatus = 'error';
              finalError = typeof payload.message === 'string' ? payload.message : 'Agent error.';
              sendEvent('error', { message: finalError });
            } else if (eventName === 'done') {
              if (typeof payload.conversationId === 'string' && payload.conversationId) {
                capturedConversationId = payload.conversationId;
              }
              if (finalStatus === 'done') {
                sendEvent('done', payload);
              }
            }
          }
        }

        if (clientDisconnected && finalStatus === 'done') {
          finalStatus = 'stopped';
        }
      }
    } catch (error) {
      if (clientDisconnected) {
        finalStatus = 'stopped';
      } else {
        finalStatus = 'error';
        finalError = error instanceof Error ? error.message.slice(0, 220) : 'Streaming failed.';
        sendEvent('error', { message: finalError });
      }
    } finally {
      if (isAgy && activeAgyRunByChatId.get(id) === runId) {
        activeAgyRunByChatId.delete(id);
      }
      await mutateAppData((latest) => {
        const target = latest.chatSessions.find((s) => s.id === id);
        if (!target) return;
        if (isAgy && capturedConversationId) {
          target.agentSessionId = capturedConversationId;
        }
        const msg = target.messages.find((m) => m.id === assistantMessageId);
        if (msg) {
          msg.text = accumulatedText;
          msg.tools = tools;
          msg.status = finalStatus;
          msg.error = finalError;
        }
        target.updatedAt = new Date().toISOString();
      }).catch(() => undefined);

      if (!res.writableEnded) {
        res.end();
      }
    }
  });

  // --- Phase 6: Group Discussion API ---
  function clampGroupTurns(raw: unknown): number {
    const num = Number(raw);
    if (!Number.isFinite(num)) return DEFAULT_GROUP_TURNS;
    return Math.max(1, Math.min(MAX_GROUP_TURNS, Math.floor(num)));
  }

  function buildGroupTurnPrompt(session: StoredGroupSession, nextAgent: AgentKind, nextTurnNumber: number): string {
    const otherAgentLabel = nextAgent === 'opencode' ? 'Antigravity' : 'OpenCode';
    const selfLabel = nextAgent === 'opencode' ? 'OpenCode' : 'Antigravity';
    const header = [
      `You are ${selfLabel} participating in a structured engineering group discussion with ${otherAgentLabel} and the user (moderator).`,
      `Project: ${session.project}`,
      `Turn: ${nextTurnNumber} of ${session.turnLimit}`,
      `Topic: ${session.topic}`,
      '',
      'Respond directly to the latest points from the other agent and any moderator notes. Be concise, specific, and practical.',
      'Do not impersonate the other agent or the moderator.',
      '',
      'Conversation transcript so far:',
    ].join('\n');

    const lines: string[] = [];
    for (const msg of session.messages) {
      if (msg.status === 'error' || !msg.text.trim()) continue;
      const label =
        msg.speaker === 'user'
          ? msg.role === 'topic'
            ? 'User (topic)'
            : 'User (moderator)'
          : msg.speaker === 'opencode'
            ? `OpenCode${msg.turnNumber ? ` [Turn ${msg.turnNumber}]` : ''}`
            : `Antigravity${msg.turnNumber ? ` [Turn ${msg.turnNumber}]` : ''}`;
      lines.push(`### ${label}\n${msg.text.trim()}`);
    }

    const joined = lines.join('\n\n');
    const maxTranscriptChars = 46000;
    const transcript =
      joined.length > maxTranscriptChars
        ? `...(earlier messages trimmed)...\n\n${joined.slice(-maxTranscriptChars)}`
        : joined;

    return `${header}\n\n${transcript}\n\nNow write your reply as ${selfLabel}:`;
  }

  async function abortSandboxGroupTurn(runState: ActiveGroupRun): Promise<void> {
    if (!SANDBOX_URL || !SANDBOX_SECRET) return;
    if (runState.currentAgent === 'agy' && runState.currentRunId) {
      await fetch(`${SANDBOX_URL}/internal/agy/abort`, {
        method: 'POST',
        headers: {
          'X-Sandbox-Secret': SANDBOX_SECRET,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ runId: runState.currentRunId }),
        signal: AbortSignal.timeout(4000),
      }).catch(() => undefined);
    } else if (runState.currentAgent === 'opencode' && runState.currentOpencodeSessionId) {
      await fetch(
        `${SANDBOX_URL}/internal/opencode/sessions/${encodeURIComponent(runState.currentOpencodeSessionId)}/abort`,
        {
          method: 'POST',
          headers: {
            'X-Sandbox-Secret': SANDBOX_SECRET,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ project: runState.project }),
          signal: AbortSignal.timeout(4000),
        }
      ).catch(() => undefined);
    }
  }

  app.get('/api/group/sessions', requireAuth, async (req: Request, res: Response) => {
    try {
      const projectFilter = typeof req.query.project === 'string' ? req.query.project.trim() : '';
      const data = await readAppData();
      const sessions = data.groupSessions
        .filter((s) => !projectFilter || s.project === projectFilter)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .map((s) => ({
          id: s.id,
          project: s.project,
          topic: s.topic,
          turnLimit: s.turnLimit,
          turnsCompleted: s.turnsCompleted,
          moderatorMode: s.moderatorMode,
          allowEditing: s.allowEditing,
          status: activeGroupRuns.has(s.id) ? 'running' : s.status,
          lastError: s.lastError,
          messageCount: s.messages.length,
          createdAt: s.createdAt,
          updatedAt: s.updatedAt,
        }));
      res.json({
        sessions,
        defaults: {
          turnLimit: DEFAULT_GROUP_TURNS,
          maxTurns: MAX_GROUP_TURNS,
        },
      });
    } catch {
      res.status(500).json({ error: 'Could not load group discussions.' });
    }
  });

  app.post('/api/group/sessions', requireAuth, async (req: Request, res: Response) => {
    const project = typeof req.body?.project === 'string' ? req.body.project.trim() : '';
    const topic = typeof req.body?.topic === 'string' ? req.body.topic.trim() : '';
    const moderatorMode = req.body?.moderatorMode === true;
    const allowEditing = req.body?.allowEditing === true;
    const turnLimit = clampGroupTurns(req.body?.turnLimit);

    if (!PROJECT_NAME_PATTERN.test(project)) {
      res.status(400).json({ error: 'Select a valid project first.' });
      return;
    }
    if (!topic) {
      res.status(400).json({ error: 'Enter a topic for the agents to discuss.' });
      return;
    }
    if (topic.length > 4000) {
      res.status(400).json({ error: 'Topic must be 4000 characters or fewer.' });
      return;
    }

    const now = new Date().toISOString();
    const session: StoredGroupSession = {
      id: `grp_${crypto.randomBytes(8).toString('hex')}`,
      project,
      topic,
      turnLimit,
      turnsCompleted: 0,
      moderatorMode,
      allowEditing,
      status: 'idle',
      lastError: null,
      createdAt: now,
      updatedAt: now,
      messages: [
        {
          id: `gmsg_${crypto.randomBytes(6).toString('hex')}`,
          speaker: 'user',
          role: 'topic',
          text: topic,
          turnNumber: null,
          worktreeBranch: null,
          status: 'done',
          error: null,
          createdAt: now,
        },
      ],
    };

    try {
      await mutateAppData((data) => {
        data.groupSessions.push(session);
      });
      res.status(201).json({ session });
    } catch {
      res.status(500).json({ error: 'Could not create group discussion.' });
    }
  });

  app.get('/api/group/sessions/:id', requireAuth, async (req: Request, res: Response) => {
    try {
      const data = await readAppData();
      const session = data.groupSessions.find((s) => s.id === req.params.id);
      if (!session) {
        res.status(404).json({ error: 'Group discussion not found.' });
        return;
      }
      res.json({
        session: {
          ...session,
          status: activeGroupRuns.has(session.id) ? 'running' : session.status,
        },
      });
    } catch {
      res.status(500).json({ error: 'Could not load group discussion.' });
    }
  });

  app.delete('/api/group/sessions/:id', requireAuth, async (req: Request, res: Response) => {
    const id = req.params.id;
    const active = activeGroupRuns.get(id);
    if (active) {
      active.aborted = true;
      active.abortController.abort();
      await abortSandboxGroupTurn(active);
      activeGroupRuns.delete(id);
    }
    try {
      let deleted = false;
      await mutateAppData((data) => {
        const before = data.groupSessions.length;
        data.groupSessions = data.groupSessions.filter((s) => s.id !== id);
        deleted = data.groupSessions.length !== before;
      });
      if (!deleted) {
        res.status(404).json({ error: 'Group discussion not found.' });
        return;
      }
      res.json({ ok: true });
    } catch {
      res.status(500).json({ error: 'Could not delete group discussion.' });
    }
  });

  app.post('/api/group/sessions/:id/stop', requireAuth, async (req: Request, res: Response) => {
    const id = req.params.id;
    const active = activeGroupRuns.get(id);
    if (active) {
      active.aborted = true;
      active.abortController.abort();
      await abortSandboxGroupTurn(active);
    }
    try {
      await mutateAppData((data) => {
        const target = data.groupSessions.find((s) => s.id === id);
        if (!target) return;
        if (target.status === 'running' || target.status === 'paused' || target.status === 'idle') {
          target.status = 'stopped';
        }
        for (const msg of target.messages) {
          if (msg.status === 'streaming') msg.status = 'stopped';
        }
        target.updatedAt = new Date().toISOString();
      });
      res.json({ ok: true, stopped: Boolean(active) });
    } catch {
      res.status(500).json({ error: 'Could not stop group discussion.' });
    }
  });

  app.post('/api/group/sessions/:id/step', requireAuth, async (req: Request, res: Response) => {
    const id = req.params.id;
    const moderatorText =
      typeof req.body?.moderatorMessage === 'string' ? req.body.moderatorMessage.trim() : '';

    if (moderatorText.length > 4000) {
      res.status(400).json({ error: 'Moderator message must be 4000 characters or fewer.' });
      return;
    }

    if (activeGroupRuns.has(id)) {
      res.status(409).json({ error: 'This group discussion is already running.' });
      return;
    }

    if (!SANDBOX_URL || !SANDBOX_SECRET) {
      res.status(503).json({
        error: 'Sandbox is not configured. Set SANDBOX_URL and SANDBOX_SECRET in your deployment environment.',
      });
      return;
    }

    const data = await readAppData();
    const session = data.groupSessions.find((s) => s.id === id);
    if (!session) {
      res.status(404).json({ error: 'Group discussion not found.' });
      return;
    }
    if (session.turnsCompleted >= session.turnLimit) {
      res.status(400).json({ error: `Turn limit (${session.turnLimit}) has already been reached.` });
      return;
    }

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const sendEvent = (event: string, payload: unknown) => {
      if (!res.writableEnded) {
        res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
      }
    };

    const runState: ActiveGroupRun = {
      aborted: false,
      abortController: new AbortController(),
      currentAgent: null,
      currentRunId: null,
      currentOpencodeSessionId: null,
      project: session.project,
    };
    activeGroupRuns.set(id, runState);

    let clientDisconnected = false;
    req.on('close', () => {
      clientDisconnected = true;
      runState.aborted = true;
      runState.abortController.abort();
      void abortSandboxGroupTurn(runState);
    });

    try {
      // Append optional moderator message before resuming.
      if (moderatorText) {
        const modMsg: StoredGroupMessage = {
          id: `gmsg_${crypto.randomBytes(6).toString('hex')}`,
          speaker: 'user',
          role: 'moderator',
          text: moderatorText,
          turnNumber: null,
          worktreeBranch: null,
          status: 'done',
          error: null,
          createdAt: new Date().toISOString(),
        };
        session.messages.push(modMsg);
        sendEvent('message', { message: modMsg });
      }

      session.status = 'running';
      session.lastError = null;
      session.updatedAt = new Date().toISOString();
      await mutateAppData((latest) => {
        const target = latest.groupSessions.find((s) => s.id === id);
        if (!target) return;
        target.messages = session.messages.slice();
        target.status = 'running';
        target.lastError = null;
        target.updatedAt = session.updatedAt;
      });
      sendEvent('status', { status: 'running', turnsCompleted: session.turnsCompleted, turnLimit: session.turnLimit });

      while (session.turnsCompleted < session.turnLimit) {
        if (runState.aborted || clientDisconnected) {
          session.status = 'stopped';
          await mutateAppData((latest) => {
            const target = latest.groupSessions.find((s) => s.id === id);
            if (!target) return;
            target.status = 'stopped';
            target.updatedAt = new Date().toISOString();
          });
          sendEvent('stopped', { turnsCompleted: session.turnsCompleted, turnLimit: session.turnLimit });
          break;
        }

        const nextAgent: AgentKind = session.turnsCompleted % 2 === 0 ? 'opencode' : 'agy';
        const turnNumber = session.turnsCompleted + 1;
        const turnRunId = `grp_${crypto.randomBytes(6).toString('hex')}`;
        const prompt = buildGroupTurnPrompt(session, nextAgent, turnNumber);

        runState.currentAgent = nextAgent;
        runState.currentRunId = turnRunId;
        runState.currentOpencodeSessionId = null;

        const replyMsg: StoredGroupMessage = {
          id: `gmsg_${crypto.randomBytes(6).toString('hex')}`,
          speaker: nextAgent,
          role: 'reply',
          text: '',
          turnNumber,
          worktreeBranch: null,
          status: 'streaming',
          error: null,
          createdAt: new Date().toISOString(),
        };
        session.messages.push(replyMsg);
        sendEvent('turn_start', { message: replyMsg });

        let turnStatus: StoredGroupMessage['status'] = 'done';
        let turnError: string | null = null;

        const turnAbort = new AbortController();
        const onRunAbort = () => turnAbort.abort();
        runState.abortController.signal.addEventListener('abort', onRunAbort, { once: true });

        try {
          const upstreamRes = await fetch(`${SANDBOX_URL}/internal/group/turn`, {
            method: 'POST',
            headers: {
              'X-Sandbox-Secret': SANDBOX_SECRET,
              'Content-Type': 'application/json',
              Accept: 'text/event-stream',
            },
            body: JSON.stringify({
              runId: turnRunId,
              project: session.project,
              agent: nextAgent,
              prompt,
              allowEditing: session.allowEditing,
              model: nextAgent === 'agy' ? data.agentModels.agy.modelID || undefined : undefined,
              providerID: nextAgent === 'opencode' ? data.agentModels.opencode.providerID || undefined : undefined,
              modelID: nextAgent === 'opencode' ? data.agentModels.opencode.modelID || undefined : undefined,
              timeoutSeconds: GROUP_TURN_TIMEOUT_SECONDS,
            }),
            signal: turnAbort.signal,
          });

          if (!upstreamRes.ok || !upstreamRes.body) {
            const errBody = await upstreamRes.text().catch(() => '');
            let errMsg = `${nextAgent === 'opencode' ? 'OpenCode' : 'Antigravity'} failed (HTTP ${upstreamRes.status}).`;
            try {
              const parsedErr = JSON.parse(errBody) as { error?: string };
              if (parsedErr.error) errMsg = parsedErr.error;
            } catch {
              // keep default
            }
            turnStatus = 'error';
            turnError = errMsg;
          } else {
            const reader = upstreamRes.body.getReader();
            const decoder = new TextDecoder();
            let buffer = '';

            while (!runState.aborted && !clientDisconnected) {
              const { value, done } = await reader.read();
              if (done) break;
              buffer += decoder.decode(value, { stream: true });

              let sep = buffer.indexOf('\n\n');
              while (sep !== -1) {
                const block = buffer.slice(0, sep);
                buffer = buffer.slice(sep + 2);
                sep = buffer.indexOf('\n\n');

                let eventName = 'message';
                const dataLines: string[] = [];
                for (const line of block.split('\n')) {
                  if (line.startsWith('event:')) eventName = line.slice(6).trim();
                  else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
                }
                if (dataLines.length === 0) continue;

                let payload: Record<string, unknown>;
                try {
                  payload = JSON.parse(dataLines.join('\n')) as Record<string, unknown>;
                } catch {
                  continue;
                }

                if (eventName === 'status') {
                  if (typeof payload.opencodeSessionId === 'string' && payload.opencodeSessionId) {
                    runState.currentOpencodeSessionId = payload.opencodeSessionId;
                  }
                  if (typeof payload.worktreeBranch === 'string' && payload.worktreeBranch) {
                    replyMsg.worktreeBranch = payload.worktreeBranch;
                    sendEvent('turn_meta', {
                      messageId: replyMsg.id,
                      worktreeBranch: replyMsg.worktreeBranch,
                    });
                  }
                } else if (eventName === 'delta' && typeof payload.text === 'string') {
                  replyMsg.text += payload.text;
                  sendEvent('delta', { messageId: replyMsg.id, text: payload.text });
                } else if (eventName === 'error') {
                  turnStatus = 'error';
                  turnError =
                    typeof payload.message === 'string' && payload.message
                      ? payload.message
                      : `${nextAgent === 'opencode' ? 'OpenCode' : 'Antigravity'} returned an error.`;
                } else if (eventName === 'done') {
                  if (typeof payload.worktreeBranch === 'string' && payload.worktreeBranch) {
                    replyMsg.worktreeBranch = payload.worktreeBranch;
                  }
                }
              }
            }
          }
        } catch (err) {
          if (runState.aborted || clientDisconnected) {
            turnStatus = 'stopped';
          } else {
            turnStatus = 'error';
            turnError =
              err instanceof Error
                ? err.message.slice(0, 220)
                : `${nextAgent === 'opencode' ? 'OpenCode' : 'Antigravity'} turn failed.`;
          }
        } finally {
          runState.abortController.signal.removeEventListener('abort', onRunAbort);
        }

        if (runState.aborted || clientDisconnected) {
          turnStatus = 'stopped';
        } else if (turnStatus === 'done' && !replyMsg.text.trim()) {
          turnStatus = 'error';
          turnError = `${nextAgent === 'opencode' ? 'OpenCode' : 'Antigravity'} returned an empty reply.`;
        }

        replyMsg.status = turnStatus;
        replyMsg.error = turnError;
        sendEvent('turn_end', { message: replyMsg });

        if (turnStatus === 'error') {
          session.status = 'error';
          session.lastError = turnError;
          session.updatedAt = new Date().toISOString();
          await mutateAppData((latest) => {
            const target = latest.groupSessions.find((s) => s.id === id);
            if (!target) return;
            target.messages = session.messages.slice();
            target.status = 'error';
            target.lastError = turnError;
            target.updatedAt = session.updatedAt;
          });
          sendEvent('error', {
            agent: nextAgent,
            message: turnError || 'Agent turn failed.',
            turnsCompleted: session.turnsCompleted,
            turnLimit: session.turnLimit,
          });
          break;
        }

        if (turnStatus === 'stopped') {
          session.status = 'stopped';
          session.updatedAt = new Date().toISOString();
          await mutateAppData((latest) => {
            const target = latest.groupSessions.find((s) => s.id === id);
            if (!target) return;
            target.messages = session.messages.slice();
            target.status = 'stopped';
            target.updatedAt = session.updatedAt;
          });
          sendEvent('stopped', {
            turnsCompleted: session.turnsCompleted,
            turnLimit: session.turnLimit,
          });
          break;
        }

        session.turnsCompleted += 1;
        session.updatedAt = new Date().toISOString();

        if (session.turnsCompleted >= session.turnLimit) {
          session.status = 'completed';
          await mutateAppData((latest) => {
            const target = latest.groupSessions.find((s) => s.id === id);
            if (!target) return;
            target.messages = session.messages.slice();
            target.turnsCompleted = session.turnsCompleted;
            target.status = 'completed';
            target.updatedAt = session.updatedAt;
          });
          sendEvent('completed', {
            turnsCompleted: session.turnsCompleted,
            turnLimit: session.turnLimit,
          });
          break;
        }

        if (session.moderatorMode && session.turnsCompleted % 2 === 0) {
          session.status = 'paused';
          await mutateAppData((latest) => {
            const target = latest.groupSessions.find((s) => s.id === id);
            if (!target) return;
            target.messages = session.messages.slice();
            target.turnsCompleted = session.turnsCompleted;
            target.status = 'paused';
            target.updatedAt = session.updatedAt;
          });
          sendEvent('paused', {
            turnsCompleted: session.turnsCompleted,
            turnLimit: session.turnLimit,
          });
          break;
        }

        await mutateAppData((latest) => {
          const target = latest.groupSessions.find((s) => s.id === id);
          if (!target) return;
          target.messages = session.messages.slice();
          target.turnsCompleted = session.turnsCompleted;
          target.status = 'running';
          target.updatedAt = session.updatedAt;
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message.slice(0, 220) : 'Group discussion failed.';
      sendEvent('error', { message: msg });
      await mutateAppData((latest) => {
        const target = latest.groupSessions.find((s) => s.id === id);
        if (!target) return;
        target.status = 'error';
        target.lastError = msg;
        target.updatedAt = new Date().toISOString();
      }).catch(() => undefined);
    } finally {
      activeGroupRuns.delete(id);
      if (!res.writableEnded) {
        res.end();
      }
    }
  });

  app.use('/api', (_req: Request, res: Response) => {
    res.status(404).json({ error: 'API route not found.' });
  });

  if (NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const httpServer = http.createServer(app);

  // WebSocket Upgrade proxy strictly scoped to PREVIEW_DOMAIN with preview session auth + Origin check.
  httpServer.on('upgrade', (req, clientSocket, head) => {
    if (!isPreviewHostRequest(req)) {
      // Let Vite middleware HMR handle upgrades in local dev on non-preview hosts.
      return;
    }

    const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin : '';
    if (originHeader && PREVIEW_DOMAIN_HOST) {
      try {
        if (new URL(originHeader).hostname.toLowerCase() !== PREVIEW_DOMAIN_HOST) {
          clientSocket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
          clientSocket.destroy();
          return;
        }
      } catch {
        clientSocket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        clientSocket.destroy();
        return;
      }
    }

    void resolveActivePreviewSession(req)
      .then((previewSession) => {
        if (!previewSession || !isSandboxConfigured()) {
          clientSocket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
          clientSocket.destroy();
          return;
        }

        const sandboxUrl = new URL(SANDBOX_URL);
        const client = sandboxUrl.protocol === 'https:' ? https : http;
        const targetPort = sandboxUrl.port
          ? Number(sandboxUrl.port)
          : sandboxUrl.protocol === 'https:'
            ? 443
            : 80;
        const rawPath = req.url && req.url.startsWith('/') ? req.url : `/${req.url || ''}`;
        const upstreamPath = `/internal/preview-proxy${rawPath}`;

        const upstreamReq = client.request({
          hostname: sandboxUrl.hostname,
          port: targetPort,
          path: upstreamPath,
          method: 'GET',
          headers: buildPreviewUpstreamHeaders(req.headers, previewSession.project, { isUpgrade: true }),
        });

        upstreamReq.on('upgrade', (upstreamRes, upstreamSocket, upstreamHead) => {
          const headerLines: string[] = [
            `HTTP/1.1 ${upstreamRes.statusCode || 101} ${upstreamRes.statusMessage || 'Switching Protocols'}`,
          ];
          for (let i = 0; i < upstreamRes.rawHeaders.length; i += 2) {
            headerLines.push(`${upstreamRes.rawHeaders[i]}: ${upstreamRes.rawHeaders[i + 1]}`);
          }
          clientSocket.write(`${headerLines.join('\r\n')}\r\n\r\n`);
          if (upstreamHead && upstreamHead.length > 0) clientSocket.write(upstreamHead);
          if (head && head.length > 0) upstreamSocket.write(head);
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
          clientSocket.write(
            `HTTP/1.1 ${upstreamRes.statusCode || 502} ${upstreamRes.statusMessage || 'Bad Gateway'}\r\nConnection: close\r\n\r\n`
          );
          clientSocket.destroy();
        });

        upstreamReq.on('error', () => {
          clientSocket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
          clientSocket.destroy();
        });

        upstreamReq.end();
      })
      .catch(() => {
        clientSocket.write('HTTP/1.1 500 Internal Server Error\r\nConnection: close\r\n\r\n');
        clientSocket.destroy();
      });
  });

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(
      `[redline-app] listening on 0.0.0.0:${PORT} (env=${NODE_ENV}, sandboxConfigured=${isSandboxConfigured()}, previewHost=${PREVIEW_DOMAIN_HOST || 'unset'})`
    );
    void syncAllProviderKeysToSandbox();
  });
}

startServer().catch((error) => {
  console.error('[redline-app] failed to start:', error instanceof Error ? error.message : error);
  process.exit(1);
});
