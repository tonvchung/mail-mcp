import { randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { discoverMailbox, type DiscoveryResult } from '../adapters/discovery.js';
import { getPreset, PROVIDER_PRESETS } from '../adapters/presets.js';
import { accountCredentialKey, oauthClientSecretKey } from '../auth/credentials.js';
import {
  beginLoopbackLogin,
  buildStoredOAuthCredential,
  defaultRedirectUri,
  fetchOAuthIdentity,
  openBrowser,
  resolveOAuthSettings,
  type LoopbackLoginHandle,
  type LoopbackLoginOptions,
  type OAuthIdentity,
  type OAuthProvider,
  type OAuthSettings,
} from '../auth/oauth.js';
import { generateAccountId } from '../core/config.js';
import { MailMcpError, normalizeError, redactSecrets, type ErrorShape } from '../core/errors.js';
import type {
  AccountConfig,
  AppConfig,
  EndpointConfig,
  SendPolicy,
} from '../core/types.js';
import { createRuntime, publicAccount, VERSION, type AppRuntime } from '../runtime.js';

const DEFAULT_UI_PORT = 17321;
const COOKIE_NAME = 'mail_mcp_ui';
const MAX_BODY_BYTES = 1024 * 1024;
const SESSION_MAX_AGE_SECONDS = 12 * 60 * 60;
const CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

export interface UiServerDeps {
  discover?: (email: string, options: { presetId?: string }) => Promise<DiscoveryResult>;
  beginLogin?: (
    provider: OAuthProvider,
    settings: OAuthSettings,
    options: LoopbackLoginOptions,
  ) => Promise<LoopbackLoginHandle>;
  fetchIdentity?: (provider: OAuthProvider, accessToken: string) => Promise<OAuthIdentity>;
}

export interface UiRuntimeInfo {
  nodePath?: string;
  cliEntry?: string;
  env?: Record<string, string>;
}

export interface UiServerOptions {
  runtime?: AppRuntime;
  port?: number;
  webDir?: string;
  openBrowser?: boolean;
  onReady?: (url: string) => void;
  runtimeInfo?: UiRuntimeInfo;
  deps?: UiServerDeps;
}

export interface UiServerHandle {
  server: http.Server;
  port: number;
  url: string;
  close: () => Promise<void>;
}

type JobStatus = 'waiting' | 'completing' | 'succeeded' | 'failed' | 'cancelled';

interface OAuthJob {
  id: string;
  mode: 'add' | 'relogin';
  provider: OAuthProvider;
  accountId: string;
  email: string;
  status: JobStatus;
  authUrl: string;
  redirectUri: string;
  error?: ErrorShape;
  displayName?: string;
  createdAt: string;
  updatedAt: string;
}

class RequestError extends Error {
  constructor(
    readonly status: number,
    readonly payload: ErrorShape,
  ) {
    super(payload.message);
  }
}

const STATIC_FILES: Record<string, { file: string; type: string }> = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/app.css': { file: 'app.css', type: 'text/css; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
};

function safeErrorShape(error: unknown): ErrorShape {
  const shape = normalizeError(error);
  return {
    ...shape,
    message: redactSecrets(shape.message),
    ...(shape.hint ? { hint: redactSecrets(shape.hint) } : {}),
  };
}

function statusForCode(code: string): number {
  switch (code) {
    case 'NOT_FOUND':
      return 404;
    case 'VALIDATION_ERROR':
    case 'CONFIG_ERROR':
      return 400;
    case 'AUTH_REQUIRED':
    case 'AUTH_EXPIRED':
      // 401 is reserved for the local UI session gate; mailbox/provider auth failures surface as 400.
      return 400;
    case 'INSUFFICIENT_SCOPE':
    case 'POLICY_DENIED':
      return 403;
    case 'CONFIRM_TIMEOUT':
      return 408;
    case 'RATE_LIMITED':
      return 429;
    case 'PROVIDER_UNAVAILABLE':
      return 502;
    default:
      return 500;
  }
}

function applySecurityHeaders(res: ServerResponse): void {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Content-Security-Policy', CSP);
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.writeHead(status);
  res.end(JSON.stringify(payload));
}

function sendText(res: ServerResponse, status: number, text: string): void {
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.writeHead(status);
  res.end(text);
}

function sendError(res: ServerResponse, error: unknown): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  if (error instanceof RequestError) {
    sendJson(res, error.status, { error: error.payload });
    return;
  }
  const shape = safeErrorShape(error);
  sendJson(res, statusForCode(shape.code), { error: shape });
}

function requestError(status: number, code: ErrorShape['code'], message: string, hint?: string): RequestError {
  return new RequestError(status, new MailMcpError(code, message, hint ? { hint } : {}).toShape());
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function readCookie(header: string | undefined, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}

function decodeSegment(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new MailMcpError('VALIDATION_ERROR', '请求路径格式无效。');
  }
}

function asObject(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new MailMcpError('VALIDATION_ERROR', '请求体必须是 JSON 对象。');
  }
  return body as Record<string, unknown>;
}

function normalizeEmail(raw: unknown): string {
  if (typeof raw !== 'string') throw new MailMcpError('VALIDATION_ERROR', '请输入邮箱地址。');
  const email = raw.trim().toLowerCase();
  const at = email.lastIndexOf('@');
  if (at <= 0 || at === email.length - 1 || /\s/.test(email) || email.length > 320) {
    throw new MailMcpError('VALIDATION_ERROR', '邮箱地址格式无效。');
  }
  return email;
}

function optionalTrimmedString(value: unknown, field: string, maxLength: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new MailMcpError('VALIDATION_ERROR', `${field} 必须是字符串。`);
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > maxLength) throw new MailMcpError('VALIDATION_ERROR', `${field} 长度超出限制。`);
  return trimmed;
}

function parseSendPolicy(raw: unknown, fallback: SendPolicy = 'host'): SendPolicy {
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (raw !== 'host' && raw !== 'confirm') {
    throw new MailMcpError('VALIDATION_ERROR', '发送策略只能是 host 或 confirm。');
  }
  return raw;
}

function parseEndpoint(raw: unknown, kind: 'imap' | 'smtp'): EndpointConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new MailMcpError('VALIDATION_ERROR', `请填写 ${kind.toUpperCase()} 服务器信息。`);
  }
  const record = raw as Record<string, unknown>;
  if (typeof record.host !== 'string' || !record.host.trim()) {
    throw new MailMcpError('VALIDATION_ERROR', `${kind.toUpperCase()} 主机不能为空。`);
  }
  const host = record.host.trim().toLowerCase();
  if (host.length > 253 || !/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(host)) {
    throw new MailMcpError('VALIDATION_ERROR', `${kind.toUpperCase()} 主机名格式无效。`);
  }
  const port = typeof record.port === 'number' ? record.port : Number(record.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new MailMcpError('VALIDATION_ERROR', `${kind.toUpperCase()} 端口必须是 1-65535 的整数。`);
  }
  if (record.security !== 'ssl' && record.security !== 'starttls') {
    throw new MailMcpError('VALIDATION_ERROR', `${kind.toUpperCase()} 加密方式只能是 ssl 或 starttls。`);
  }
  return { host, port, security: record.security };
}

function normalizeClientId(raw: unknown): string {
  if (typeof raw !== 'string') throw new MailMcpError('VALIDATION_ERROR', 'Client ID 不能为空。');
  const id = raw.trim();
  if (!id) throw new MailMcpError('VALIDATION_ERROR', 'Client ID 不能为空。');
  if (id.length > 512 || /[\s\u0000-\u001f\u007f]/.test(id)) {
    throw new MailMcpError('VALIDATION_ERROR', 'Client ID 格式无效。');
  }
  return id;
}

function validateLoopbackRedirectUri(raw: string): string {
  if (raw.length > 512) throw new MailMcpError('VALIDATION_ERROR', '重定向 URI 过长。');
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new MailMcpError('VALIDATION_ERROR', '重定向 URI 格式无效。');
  }
  if (parsed.protocol !== 'http:') {
    throw new MailMcpError('VALIDATION_ERROR', '重定向 URI 必须使用 http:// 且指向本机回环地址。');
  }
  if (parsed.hostname !== 'localhost' && parsed.hostname !== '127.0.0.1') {
    throw new MailMcpError('VALIDATION_ERROR', '重定向 URI 只允许 localhost 或 127.0.0.1。');
  }
  if (parsed.username || parsed.password || parsed.hash) {
    throw new MailMcpError('VALIDATION_ERROR', '重定向 URI 不能包含用户信息或片段。');
  }
  return raw;
}

function parseOptionalBoolean(raw: unknown, field: string): boolean {
  if (raw === undefined || raw === null) return false;
  if (typeof raw !== 'boolean') throw new MailMcpError('VALIDATION_ERROR', `${field} 必须是布尔值。`);
  return raw;
}

function isActiveStatus(status: JobStatus): boolean {
  return status === 'waiting' || status === 'completing';
}

function defaultWebDir(): string {
  const base = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [path.resolve(base, '../web'), path.resolve(base, '../../web')];
  return candidates.find((candidate) => fs.existsSync(path.join(candidate, 'index.html'))) ?? candidates[0]!;
}

function defaultCliEntry(): string {
  const base = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(base, 'index.js'),
    path.resolve(base, '../index.js'),
    path.resolve(base, '../../dist/index.js'),
  ];
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? candidates[1]!;
}

export async function startUiServer(options: UiServerOptions = {}): Promise<UiServerHandle> {
  const ownsRuntime = !options.runtime;
  const runtime = options.runtime ?? createRuntime();
  const webDir = options.webDir ?? defaultWebDir();
  const requestedPort = options.port ?? DEFAULT_UI_PORT;
  if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
    if (ownsRuntime) runtime.store.close();
    throw new MailMcpError('VALIDATION_ERROR', `Invalid UI port: ${String(options.port)}`);
  }
  const deps = options.deps ?? {};
  const discover =
    deps.discover ??
    ((email: string, discoverOptions: { presetId?: string }) => discoverMailbox(email, discoverOptions));
  const beginLogin =
    deps.beginLogin ??
    ((provider: OAuthProvider, settings: OAuthSettings, loginOptions: LoopbackLoginOptions) =>
      beginLoopbackLogin(provider, settings, loginOptions));
  const fetchIdentity =
    deps.fetchIdentity ??
    ((provider: OAuthProvider, accessToken: string) => fetchOAuthIdentity(provider, accessToken));

  const startupToken = randomBytes(32).toString('base64url');
  const sessions = new Set<string>();
  const jobs = new Map<string, OAuthJob>();
  const jobHandles = new Map<string, LoopbackLoginHandle>();
  let actualPort = requestedPort;

  const allowedHosts = (): Set<string> =>
    new Set([`127.0.0.1:${actualPort}`, `localhost:${actualPort}`]);
  const allowedOrigins = (): Set<string> =>
    new Set([`http://127.0.0.1:${actualPort}`, `http://localhost:${actualPort}`]);

  function isAuthenticated(req: IncomingMessage): boolean {
    const value = readCookie(req.headers.cookie, COOKIE_NAME);
    if (!value) return false;
    for (const session of sessions) {
      if (safeEqual(value, session)) return true;
    }
    return false;
  }

  async function readJsonBody(req: IncomingMessage): Promise<unknown> {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      req.resume();
      throw requestError(413, 'VALIDATION_ERROR', '请求体过大。');
    }
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let total = 0;
      let done = false;
      const fail = (error: unknown) => {
        if (done) return;
        done = true;
        req.resume();
        reject(error);
      };
      req.on('data', (chunk: Buffer) => {
        if (done) return;
        total += chunk.length;
        if (total > MAX_BODY_BYTES) {
          fail(requestError(413, 'VALIDATION_ERROR', '请求体过大。'));
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (done) return;
        done = true;
        const text = Buffer.concat(chunks).toString('utf8');
        if (!text.trim()) {
          resolve({});
          return;
        }
        try {
          resolve(JSON.parse(text) as unknown);
        } catch {
          reject(new MailMcpError('VALIDATION_ERROR', '请求体不是合法的 JSON。'));
        }
      });
      req.on('error', (error) => fail(error));
    });
  }

  function touch(job: OAuthJob): void {
    job.updatedAt = new Date().toISOString();
  }

  function pruneJobs(): void {
    const cutoff = Date.now() - 60 * 60 * 1000;
    for (const [id, job] of jobs) {
      if (!isActiveStatus(job.status) && Date.parse(job.updatedAt) < cutoff) {
        jobs.delete(id);
        jobHandles.delete(id);
      }
    }
  }

  function activeJob(): OAuthJob | undefined {
    for (const job of jobs.values()) {
      if (isActiveStatus(job.status)) return job;
    }
    return undefined;
  }

  function publicJob(job: OAuthJob): Record<string, unknown> {
    return {
      id: job.id,
      mode: job.mode,
      account_id: job.accountId,
      email: job.email,
      provider: job.provider,
      status: job.status,
      created_at: job.createdAt,
      updated_at: job.updatedAt,
      ...(job.status === 'waiting' ? { auth_url: job.authUrl } : {}),
      ...(isActiveStatus(job.status) ? { redirect_uri: job.redirectUri } : {}),
      ...(job.displayName ? { display_name: job.displayName } : {}),
      ...(job.error ? { error: job.error } : {}),
    };
  }

  function createJob(input: Omit<OAuthJob, 'id' | 'status' | 'createdAt' | 'updatedAt'>): OAuthJob {
    pruneJobs();
    const now = new Date().toISOString();
    return {
      ...input,
      id: `job_${randomBytes(12).toString('hex')}`,
      status: 'waiting',
      createdAt: now,
      updatedAt: now,
    };
  }

  function attachJob(job: OAuthJob, handle: LoopbackLoginHandle): void {
    jobs.set(job.id, job);
    jobHandles.set(job.id, handle);
    handle.completion.then(
      async ({ tokens }) => {
        if (job.status !== 'waiting') return;
        job.status = 'completing';
        touch(job);
        try {
          const identity = await fetchIdentity(job.provider, tokens.access_token);
          if (job.status !== 'completing') return;
          if (typeof identity.email !== 'string' || identity.email.toLowerCase() !== job.email.toLowerCase()) {
            throw new MailMcpError(
              'VALIDATION_ERROR',
              `授权邮箱（${String(identity.email)}）与账户邮箱（${job.email}）不一致，凭证未保存。`,
            );
          }
          if (!runtime.config.load().accounts.some((item) => item.id === job.accountId)) {
            throw new MailMcpError('NOT_FOUND', '账户已被移除，授权结果已丢弃。');
          }
          const account = runtime.config.getAccount(job.accountId);
          const stored = buildStoredOAuthCredential(job.provider, tokens);
          await runtime.credentials.set(account.credentialRef, JSON.stringify(stored));
          if (job.status !== 'completing' || !runtime.config.load().accounts.some((item) => item.id === job.accountId)) {
            await runtime.credentials.delete(account.credentialRef).catch(() => false);
            return;
          }
          runtime.config.upsertAccount({
            ...account,
            ...(identity.displayName ? { displayName: identity.displayName } : {}),
            updatedAt: new Date().toISOString(),
          });
          await runtime.service.verifyAccount(job.accountId);
          if (job.status !== 'completing') return;
          job.status = 'succeeded';
          job.displayName = identity.displayName;
          job.error = undefined;
          touch(job);
        } catch (error) {
          if (job.status !== 'completing') return;
          job.status = 'failed';
          job.error = safeErrorShape(error);
          touch(job);
        }
      },
      (error: unknown) => {
        if (!isActiveStatus(job.status)) return;
        job.status = 'failed';
        job.error = safeErrorShape(error);
        touch(job);
      },
    );
  }

  async function publicOAuthClients(cfg: AppConfig): Promise<Record<string, unknown>> {
    let googleSecretSaved = false;
    let microsoftSecretSaved = false;
    try {
      googleSecretSaved = (await runtime.credentials.get(oauthClientSecretKey('google'))) !== null;
    } catch {
      googleSecretSaved = false;
    }
    try {
      microsoftSecretSaved = (await runtime.credentials.get(oauthClientSecretKey('microsoft'))) !== null;
    } catch {
      microsoftSecretSaved = false;
    }
    return {
      google: {
        configured: Boolean(cfg.oauthClients.google?.clientId),
        client_id: cfg.oauthClients.google?.clientId ?? '',
        client_secret_saved: googleSecretSaved,
        redirect_uri: defaultRedirectUri('google'),
        editable_redirect_uri: false,
      },
      microsoft: {
        configured: Boolean(cfg.oauthClients.microsoft?.clientId),
        client_id: cfg.oauthClients.microsoft?.clientId ?? '',
        tenant: cfg.oauthClients.microsoft?.tenant ?? 'common',
        redirect_uri: cfg.oauthClients.microsoft?.redirectUri ?? '',
        default_redirect_uri: defaultRedirectUri('microsoft'),
        client_secret_saved: microsoftSecretSaved,
        editable_redirect_uri: true,
      },
    };
  }

  async function buildState(): Promise<Record<string, unknown>> {
    const cfg = runtime.config.load();
    const accounts: Array<Record<string, unknown>> = [];
    for (const account of cfg.accounts) {
      const raw = await runtime.credentials.get(account.credentialRef);
      let credentialType: 'oauth' | 'password' | null = null;
      if (raw) {
        try {
          const parsed = JSON.parse(raw) as { type?: unknown };
          credentialType = parsed.type === 'oauth' ? 'oauth' : parsed.type === 'password' ? 'password' : null;
        } catch {
          credentialType = null;
        }
      }
      accounts.push({
        ...publicAccount(account, account.id === cfg.defaultAccountId),
        has_credential: raw !== null,
        credential_type: credentialType,
        ...(account.provider === 'imap'
          ? {}
          : { oauth_provider: account.provider === 'gmail' ? 'google' : 'microsoft' }),
      });
    }
    const current = activeJob();
    return {
      version: VERSION,
      default_account_id: cfg.defaultAccountId ?? null,
      accounts,
      oauth_clients: await publicOAuthClients(cfg),
      presets: PROVIDER_PRESETS.map((preset) => ({
        id: preset.id,
        label: preset.label,
        provider: preset.provider,
        auth: preset.auth,
        domains: preset.domains ?? [],
        notes: preset.notes,
      })),
      active_oauth_job: current ? publicJob(current) : null,
      recent_audit: runtime.store.listAudit(8).map((row) => ({
        id: row.id,
        ts: row.ts,
        action: row.action,
        decision: row.decision,
        result: row.result,
      })),
    };
  }

  function buildIntegrations(): Record<string, unknown> {
    const nodePath = options.runtimeInfo?.nodePath ?? process.execPath;
    const cliEntry = options.runtimeInfo?.cliEntry ?? defaultCliEntry();
    const env: Record<string, string> = { ...(options.runtimeInfo?.env ?? {}) };
    if (!options.runtimeInfo?.env && process.env.MAIL_MCP_HOME) {
      env.MAIL_MCP_HOME = runtime.paths.home;
    }
    const stdio = {
      command: nodePath,
      args: [cliEntry, 'mcp'],
      ...(Object.keys(env).length > 0 ? { env } : {}),
    };
    const qoderSnippet = { mcpServers: { 'mail-mcp': stdio } };
    return {
      launch: { command: nodePath, args: [cliEntry, 'mcp'], env },
      clients: [
        {
          id: 'qoder',
          label: 'Qoder',
          config_hint: '粘贴到 Qoder 的 MCP 服务配置（或合并到 ~/.qoder/settings.json 的 mcpServers）',
          snippet: JSON.stringify(qoderSnippet, null, 2),
        },
        {
          id: 'generic',
          label: '通用 MCP 客户端',
          config_hint: '任意支持 stdio MCP 的客户端（顶层 mcpServers）',
          snippet: JSON.stringify(qoderSnippet, null, 2),
        },
      ],
    };
  }

  async function discoverSafe(email: string, discoverOptions: { presetId?: string }): Promise<DiscoveryResult> {
    try {
      return await discover(email, discoverOptions);
    } catch (error) {
      if (error instanceof MailMcpError) throw error;
      throw new MailMcpError('VALIDATION_ERROR', error instanceof Error ? error.message : '邮箱服务探测失败。');
    }
  }

  async function addImapAccount(body: unknown): Promise<Record<string, unknown>> {
    const input = asObject(body);
    const email = normalizeEmail(input.email);
    const presetIdRaw = optionalTrimmedString(input.preset_id, 'preset_id', 64);
    let preset = presetIdRaw ? getPreset(presetIdRaw) : undefined;
    if (presetIdRaw && !preset) throw new MailMcpError('VALIDATION_ERROR', `未知的邮箱预设：${presetIdRaw}`);
    if (preset?.auth === 'oauth') {
      throw new MailMcpError('VALIDATION_ERROR', '该邮箱需要 OAuth 授权，请使用 OAuth 授权方式添加。');
    }
    let imapRaw: unknown = input.imap;
    let smtpRaw: unknown = input.smtp;
    if (imapRaw === undefined || smtpRaw === undefined) {
      const discovered = await discoverSafe(email, presetIdRaw ? { presetId: presetIdRaw } : {});
      if (discovered.auth !== 'password') {
        throw new MailMcpError('VALIDATION_ERROR', '该邮箱需要 OAuth 授权，请使用 OAuth 授权方式添加。');
      }
      preset = preset ?? getPreset(discovered.presetId);
      if (imapRaw === undefined) imapRaw = discovered.imap;
      if (smtpRaw === undefined) smtpRaw = discovered.smtp;
    }
    if (!imapRaw || !smtpRaw) {
      throw new MailMcpError('CONFIG_ERROR', '无法自动确定 IMAP/SMTP 服务器，请手动填写主机和端口。');
    }
    const imap = parseEndpoint(imapRaw, 'imap');
    const smtp = parseEndpoint(smtpRaw, 'smtp');
    if (typeof input.password !== 'string' || input.password.length === 0) {
      throw new MailMcpError('VALIDATION_ERROR', '请输入邮箱密码或授权码。');
    }
    if (input.password.length > 4096) {
      throw new MailMcpError('VALIDATION_ERROR', '密码或授权码过长。');
    }
    const username = optionalTrimmedString(input.username, 'username', 320) ?? email;
    const displayName = optionalTrimmedString(input.display_name, 'display_name', 120);
    const sendPolicy = parseSendPolicy(input.send_policy, 'host');
    const cfg = runtime.config.load();
    if (cfg.accounts.some((item) => item.email.toLowerCase() === email)) {
      throw new MailMcpError('VALIDATION_ERROR', `邮箱 ${email} 已添加。`, {
        hint: '可先移除已有账户，或直接重新授权该账户。',
      });
    }
    const id = generateAccountId();
    const now = new Date().toISOString();
    const resolvedPresetId = preset?.id ?? presetIdRaw;
    const account: AccountConfig = {
      id,
      provider: 'imap',
      ...(resolvedPresetId ? { preset: resolvedPresetId } : {}),
      email,
      ...(displayName ? { displayName } : {}),
      sendPolicy,
      username,
      imap,
      smtp,
      credentialRef: accountCredentialKey(id),
      createdAt: now,
    };
    await runtime.credentials.set(account.credentialRef, JSON.stringify({ type: 'password', password: input.password }));
    try {
      await runtime.adapters.imap.verify(account);
      runtime.config.addAccount(account);
    } catch (error) {
      await runtime.credentials.delete(account.credentialRef).catch(() => false);
      throw error;
    }
    return {
      status: 'connected',
      account: publicAccount(account, runtime.config.load().defaultAccountId === id),
    };
  }

  async function startOAuthAdd(body: unknown): Promise<Record<string, unknown>> {
    const input = asObject(body);
    const email = normalizeEmail(input.email);
    const presetIdRaw = optionalTrimmedString(input.preset_id, 'preset_id', 64);
    const displayName = optionalTrimmedString(input.display_name, 'display_name', 120);
    const sendPolicy = parseSendPolicy(input.send_policy, 'host');
    let preset = presetIdRaw ? getPreset(presetIdRaw) : undefined;
    if (presetIdRaw && !preset) throw new MailMcpError('VALIDATION_ERROR', `未知的邮箱预设：${presetIdRaw}`);
    if (!preset) {
      const discovered = await discoverSafe(email, {});
      if (discovered.auth !== 'oauth') {
        throw new MailMcpError('VALIDATION_ERROR', '该邮箱使用 IMAP/SMTP 授权码登录，请使用密码方式添加。');
      }
      preset = getPreset(discovered.presetId);
    }
    if (!preset || preset.auth !== 'oauth') {
      throw new MailMcpError('VALIDATION_ERROR', '该邮箱预设不支持 OAuth 授权登录。');
    }
    const providerKind = preset.provider;
    const provider: OAuthProvider = providerKind === 'gmail' ? 'google' : 'microsoft';
    const cfg = runtime.config.load();
    if (cfg.accounts.some((item) => item.email.toLowerCase() === email)) {
      throw new MailMcpError('VALIDATION_ERROR', `邮箱 ${email} 已添加。`, {
        hint: '请在账户列表中对该账户重新授权，或先移除已有账户。',
      });
    }
    const client = provider === 'google' ? cfg.oauthClients.google : cfg.oauthClients.microsoft;
    if (!client?.clientId) {
      throw new MailMcpError('CONFIG_ERROR', `尚未配置 ${provider === 'google' ? 'Google' : 'Microsoft'} OAuth 应用。`, {
        hint: '请先在“OAuth 应用”页填写 Client ID。',
      });
    }
    const existing = activeJob();
    if (existing) {
      throw new MailMcpError('CONFIG_ERROR', '已有进行中的邮箱授权，请先完成或取消。', {
        hint: `正在授权：${existing.email}`,
      });
    }
    const clientSecret = await runtime.credentials.get(oauthClientSecretKey(provider));
    const settings = resolveOAuthSettings(cfg, provider, {
      clientSecret,
      ...(providerKind === 'graph' && cfg.oauthClients.microsoft?.tenant
        ? { tenantOverride: cfg.oauthClients.microsoft.tenant }
        : {}),
    });
    const handle = await beginLogin(provider, settings, { openBrowser: options.openBrowser === true });
    handle.completion.catch(() => undefined);
    const id = generateAccountId();
    const now = new Date().toISOString();
    const tenant = providerKind === 'graph' ? (cfg.oauthClients.microsoft?.tenant ?? 'common') : undefined;
    const account: AccountConfig = {
      id,
      provider: providerKind,
      preset: preset.id,
      email,
      ...(displayName ? { displayName } : {}),
      sendPolicy,
      ...(tenant ? { tenant } : {}),
      credentialRef: accountCredentialKey(id),
      createdAt: now,
    };
    try {
      runtime.config.addAccount(account);
    } catch (error) {
      handle.cancel();
      throw error;
    }
    const job = createJob({
      mode: 'add',
      provider,
      accountId: id,
      email,
      authUrl: handle.authUrl,
      redirectUri: handle.redirectUri,
    });
    attachJob(job, handle);
    return {
      status: 'pending',
      job: publicJob(job),
      account: publicAccount(account, runtime.config.load().defaultAccountId === id),
    };
  }

  async function startRelogin(accountId: string): Promise<Record<string, unknown>> {
    const account = runtime.config.getAccount(accountId);
    if (account.provider === 'imap') {
      throw new MailMcpError('VALIDATION_ERROR', 'IMAP 账户使用密码或授权码登录，如需更换请移除后重新添加。');
    }
    const existing = activeJob();
    if (existing) {
      if (existing.accountId === accountId) {
        return { status: 'pending', job: publicJob(existing) };
      }
      throw new MailMcpError('CONFIG_ERROR', '已有进行中的邮箱授权，请先完成或取消。', {
        hint: `正在授权：${existing.email}`,
      });
    }
    const provider: OAuthProvider = account.provider === 'gmail' ? 'google' : 'microsoft';
    const cfg = runtime.config.load();
    const client = provider === 'google' ? cfg.oauthClients.google : cfg.oauthClients.microsoft;
    if (!client?.clientId) {
      throw new MailMcpError('CONFIG_ERROR', `尚未配置 ${provider === 'google' ? 'Google' : 'Microsoft'} OAuth 应用。`, {
        hint: '请先在“OAuth 应用”页填写 Client ID。',
      });
    }
    const clientSecret = await runtime.credentials.get(oauthClientSecretKey(provider));
    const settings = resolveOAuthSettings(cfg, provider, {
      clientSecret,
      ...(provider === 'microsoft' && account.tenant ? { tenantOverride: account.tenant } : {}),
    });
    const handle = await beginLogin(provider, settings, { openBrowser: options.openBrowser === true });
    handle.completion.catch(() => undefined);
    const job = createJob({
      mode: 'relogin',
      provider,
      accountId,
      email: account.email,
      authUrl: handle.authUrl,
      redirectUri: handle.redirectUri,
    });
    attachJob(job, handle);
    return { status: 'pending', job: publicJob(job) };
  }

  function cancelJob(jobId: string): Record<string, unknown> {
    const job = jobs.get(jobId);
    if (!job) throw new MailMcpError('NOT_FOUND', '授权任务不存在或已过期。');
    if (job.status === 'waiting') {
      const handle = jobHandles.get(jobId);
      job.status = 'cancelled';
      job.error = undefined;
      touch(job);
      handle?.cancel();
    } else if (job.status === 'completing') {
      throw new MailMcpError('VALIDATION_ERROR', '授权回调已收到，正在校验账户，暂时无法取消。');
    }
    return { job: publicJob(job) };
  }

  async function removeAccount(accountId: string): Promise<Record<string, unknown>> {
    for (const job of jobs.values()) {
      if (job.accountId === accountId && isActiveStatus(job.status)) {
        job.status = 'cancelled';
        job.error = undefined;
        touch(job);
        jobHandles.get(job.id)?.cancel();
      }
    }
    const { account, config: next } = runtime.config.removeAccount(accountId);
    let credentialDeleted = false;
    try {
      credentialDeleted = await runtime.credentials.delete(account.credentialRef);
    } catch {
      credentialDeleted = false;
    }
    return {
      status: 'removed',
      account_id: account.id,
      email: account.email,
      credential_deleted: credentialDeleted,
      default_account_id: next.defaultAccountId ?? null,
    };
  }

  async function configureOAuthClient(body: unknown): Promise<Record<string, unknown>> {
    const input = asObject(body);
    const provider = input.provider;
    if (provider !== 'google' && provider !== 'microsoft') {
      throw new MailMcpError('VALIDATION_ERROR', 'provider 必须是 google 或 microsoft。');
    }
    const clientId = normalizeClientId(input.client_id);
    let clientSecret: string | undefined;
    if (input.client_secret !== undefined && input.client_secret !== null && input.client_secret !== '') {
      if (typeof input.client_secret !== 'string') {
        throw new MailMcpError('VALIDATION_ERROR', 'Client Secret 必须是字符串。');
      }
      if (input.client_secret.length > 4096) {
        throw new MailMcpError('VALIDATION_ERROR', 'Client Secret 过长。');
      }
      clientSecret = input.client_secret;
    }
    const clearSecret = parseOptionalBoolean(input.clear_client_secret, 'clear_client_secret');
    if (clearSecret && clientSecret !== undefined) {
      throw new MailMcpError('VALIDATION_ERROR', '不能同时保存和清除 Client Secret。');
    }
    const cfg = runtime.config.load();
    if (provider === 'google') {
      if (input.tenant !== undefined && input.tenant !== null && String(input.tenant).trim() !== '') {
        throw new MailMcpError('VALIDATION_ERROR', 'Google OAuth 不需要配置 tenant。');
      }
      if (
        input.redirect_uri !== undefined &&
        input.redirect_uri !== null &&
        String(input.redirect_uri).trim() !== ''
      ) {
        throw new MailMcpError('VALIDATION_ERROR', 'Google OAuth 使用固定的本地回环回调地址。');
      }
      if (clientSecret !== undefined) {
        await runtime.credentials.set(oauthClientSecretKey('google'), clientSecret);
      } else if (clearSecret) {
        await runtime.credentials.delete(oauthClientSecretKey('google'));
      }
      runtime.config.setOAuthClient('google', { clientId });
    } else {
      const existing = cfg.oauthClients.microsoft;
      let tenant: string | undefined = existing?.tenant;
      if (input.tenant !== undefined && input.tenant !== null) {
        if (typeof input.tenant !== 'string') throw new MailMcpError('VALIDATION_ERROR', 'tenant 必须是字符串。');
        const trimmed = input.tenant.trim();
        if (trimmed) {
          if (trimmed.length > 253 || !/^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(trimmed)) {
            throw new MailMcpError('VALIDATION_ERROR', 'tenant 格式无效（可填 common、organizations、租户 ID 或域名）。');
          }
          tenant = trimmed;
        } else {
          tenant = undefined;
        }
      }
      let redirectUri: string | undefined = existing?.redirectUri;
      if (input.redirect_uri !== undefined && input.redirect_uri !== null) {
        if (typeof input.redirect_uri !== 'string') {
          throw new MailMcpError('VALIDATION_ERROR', 'redirect_uri 必须是字符串。');
        }
        const trimmed = input.redirect_uri.trim();
        redirectUri = trimmed ? validateLoopbackRedirectUri(trimmed) : undefined;
      }
      if (clientSecret !== undefined) {
        await runtime.credentials.set(oauthClientSecretKey('microsoft'), clientSecret);
      } else if (clearSecret) {
        await runtime.credentials.delete(oauthClientSecretKey('microsoft'));
      }
      runtime.config.setOAuthClient('microsoft', {
        clientId,
        ...(tenant ? { tenant } : {}),
        ...(redirectUri ? { redirectUri } : {}),
      });
    }
    return {
      status: 'configured',
      provider,
      oauth_clients: await publicOAuthClients(runtime.config.load()),
    };
  }

  function checkMutationGuard(req: IncomingMessage, method: string): void {
    const origin = req.headers.origin;
    if (origin !== undefined && !allowedOrigins().has(String(origin).toLowerCase())) {
      throw requestError(403, 'POLICY_DENIED', '请求来源不被允许。');
    }
    if (req.headers['x-mail-mcp-ui'] !== '1') {
      throw requestError(403, 'POLICY_DENIED', '缺少本页面请求标识。');
    }
    if (method === 'POST') {
      const contentType = String(req.headers['content-type'] ?? '')
        .split(';')[0]
        ?.trim()
        .toLowerCase();
      if (contentType !== 'application/json') {
        throw requestError(415, 'VALIDATION_ERROR', 'Content-Type 必须是 application/json。');
      }
    }
  }

  async function handleGet(url: URL, res: ServerResponse): Promise<void> {
    const pathname = url.pathname;
    if (pathname === '/api/state') {
      sendJson(res, 200, await buildState());
      return;
    }
    if (pathname === '/api/integrations') {
      sendJson(res, 200, buildIntegrations());
      return;
    }
    const jobMatch = /^\/api\/oauth\/jobs\/([^/]+)$/.exec(pathname);
    if (jobMatch) {
      const job = jobs.get(decodeSegment(jobMatch[1]!));
      if (!job) throw new MailMcpError('NOT_FOUND', '授权任务不存在或已过期。');
      sendJson(res, 200, { job: publicJob(job) });
      return;
    }
    const staticEntry = STATIC_FILES[pathname];
    if (staticEntry) {
      let content: Buffer;
      try {
        content = await fs.promises.readFile(path.join(webDir, staticEntry.file));
      } catch {
        throw new MailMcpError('CONFIG_ERROR', `配置页面文件缺失：${staticEntry.file}`);
      }
      res.setHeader('Content-Type', staticEntry.type);
      res.writeHead(200);
      res.end(content);
      return;
    }
    throw new MailMcpError('NOT_FOUND', '未找到该资源。');
  }

  async function handlePost(pathname: string, body: unknown): Promise<Record<string, unknown>> {
    if (pathname === '/api/discover') {
      const input = asObject(body);
      const email = normalizeEmail(input.email);
      const presetId = optionalTrimmedString(input.preset_id, 'preset_id', 64);
      return { ...(await discoverSafe(email, presetId ? { presetId } : {})) };
    }
    if (pathname === '/api/accounts') {
      return addImapAccount(body);
    }
    if (pathname === '/api/accounts/oauth/start') {
      return startOAuthAdd(body);
    }
    if (pathname === '/api/oauth-clients') {
      return configureOAuthClient(body);
    }

    const policyId = /^\/api\/accounts\/([^/]+)\/policy$/.exec(pathname)?.[1];
    if (policyId !== undefined) {
      const accountId = decodeSegment(policyId);
      const policyRaw = asObject(body).policy;
      if (policyRaw !== 'host' && policyRaw !== 'confirm') {
        throw new MailMcpError('VALIDATION_ERROR', 'policy 必须是 host 或 confirm。');
      }
      runtime.config.setPolicy(accountId, policyRaw);
      return { status: 'ok', account_id: accountId, send_policy: policyRaw };
    }
    const defaultId = /^\/api\/accounts\/([^/]+)\/default$/.exec(pathname)?.[1];
    if (defaultId !== undefined) {
      const accountId = decodeSegment(defaultId);
      runtime.config.setDefault(accountId);
      return { status: 'ok', default_account_id: accountId };
    }
    const testId = /^\/api\/accounts\/([^/]+)\/test$/.exec(pathname)?.[1];
    if (testId !== undefined) {
      const accountId = decodeSegment(testId);
      await runtime.service.verifyAccount(accountId);
      return { status: 'ok', account_id: accountId };
    }
    const reloginId = /^\/api\/accounts\/([^/]+)\/relogin$/.exec(pathname)?.[1];
    if (reloginId !== undefined) {
      return startRelogin(decodeSegment(reloginId));
    }
    const cancelId = /^\/api\/oauth\/jobs\/([^/]+)\/cancel$/.exec(pathname)?.[1];
    if (cancelId !== undefined) {
      return cancelJob(decodeSegment(cancelId));
    }
    throw new MailMcpError('NOT_FOUND', '接口不存在。');
  }

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    applySecurityHeaders(res);
    const method = req.method ?? 'GET';
    const host = String(req.headers.host ?? '').toLowerCase();
    if (!allowedHosts().has(host)) {
      sendText(res, 403, 'Forbidden host.');
      return;
    }
    let url: URL;
    try {
      url = new URL(req.url ?? '/', `http://127.0.0.1:${actualPort}`);
    } catch {
      sendText(res, 400, 'Bad request.');
      return;
    }
    if (method === 'GET' && url.pathname === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (method === 'GET' && url.pathname === '/' && url.searchParams.has('token')) {
      const token = url.searchParams.get('token') ?? '';
      if (!safeEqual(token, startupToken)) {
        sendText(res, 403, 'Invalid launch token.');
        return;
      }
      const session = randomBytes(32).toString('base64url');
      sessions.add(session);
      res.setHeader(
        'Set-Cookie',
        `${COOKIE_NAME}=${session}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MAX_AGE_SECONDS}`,
      );
      res.writeHead(302, { Location: '/' });
      res.end();
      return;
    }
    if (!isAuthenticated(req)) {
      if (url.pathname.startsWith('/api/')) {
        sendJson(res, 401, {
          error: {
            code: 'AUTH_REQUIRED',
            message: '会话未建立或已失效，请重新打开终端中打印的配置页面链接。',
          },
        });
      } else {
        sendText(res, 401, 'Authentication required. Open the configuration URL printed in the terminal.\n');
      }
      return;
    }
    if (method === 'GET') {
      await handleGet(url, res);
      return;
    }
    if (method === 'POST' || method === 'DELETE') {
      checkMutationGuard(req, method);
      if (method === 'DELETE') {
        const deleteMatch = /^\/api\/accounts\/([^/]+)$/.exec(url.pathname);
        if (!deleteMatch) throw new MailMcpError('NOT_FOUND', '接口不存在。');
        sendJson(res, 200, await removeAccount(decodeSegment(deleteMatch[1]!)));
        return;
      }
      const body = await readJsonBody(req);
      sendJson(res, 200, await handlePost(url.pathname, body));
      return;
    }
    throw requestError(405, 'VALIDATION_ERROR', '不支持的请求方法。');
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((error) => {
      if (res.headersSent) {
        res.end();
        return;
      }
      sendError(res, error);
    });
  });

  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        server.removeListener('listening', onListening);
        reject(
          new MailMcpError('CONFIG_ERROR', `无法启动配置页服务：${error.message}`, {
            hint: '端口可能被占用，请换用 --port <n>，或使用 --port 0 让系统选择空闲端口。',
          }),
        );
      };
      const onListening = () => {
        server.removeListener('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(requestedPort, '127.0.0.1');
    });
  } catch (error) {
    if (ownsRuntime) runtime.store.close();
    throw error;
  }
  const address = server.address();
  actualPort = typeof address === 'object' && address ? address.port : requestedPort;
  const url = `http://127.0.0.1:${actualPort}/?token=${encodeURIComponent(startupToken)}`;

  options.onReady?.(url);
  if (options.openBrowser) openBrowser(url);

  return {
    server,
    port: actualPort,
    url,
    close: async () => {
      for (const job of jobs.values()) {
        if (isActiveStatus(job.status)) {
          job.status = 'cancelled';
          touch(job);
          jobHandles.get(job.id)?.cancel();
        }
      }
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
      if (ownsRuntime) runtime.store.close();
    },
  };
}
