import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { DiscoveryResult } from '../src/adapters/discovery.js';
import { getPreset } from '../src/adapters/presets.js';
import type {
  LoopbackLoginHandle,
  LoopbackLoginOptions,
  OAuthIdentity,
  OAuthProvider,
  OAuthSettings,
} from '../src/auth/oauth.js';
import { MailMcpError } from '../src/core/errors.js';
import type { AppRuntime } from '../src/runtime.js';
import { startUiServer, type UiServerDeps, type UiServerHandle, type UiRuntimeInfo } from '../src/ui/server.js';
import { createTestEnv, type TestEnv } from './helpers.js';

interface RawResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  text: string;
}

interface FakeLoginCall {
  provider: OAuthProvider;
  settings: OAuthSettings;
  options: LoopbackLoginOptions;
  handle: LoopbackLoginHandle;
  cancelled: boolean;
  resolveTokens: (overrides?: Record<string, unknown>) => void;
  rejectWith: (error: unknown) => void;
}

interface Harness {
  env: TestEnv;
  runtime: AppRuntime;
  server: UiServerHandle;
  port: number;
  cookie: string;
  origin: string;
  logins: { calls: FakeLoginCall[] };
  setIdentity: (identity: OAuthIdentity) => void;
  setIdentityHandler: (handler: (provider: OAuthProvider, accessToken: string) => Promise<OAuthIdentity>) => void;
  get: (pathname: string, headers?: Record<string, string>) => Promise<RawResponse>;
  post: (pathname: string, body?: unknown) => Promise<RawResponse>;
  del: (pathname: string) => Promise<RawResponse>;
  state: () => Promise<any>;
  close: () => Promise<void>;
}

const openHarnesses: Harness[] = [];

afterEach(async () => {
  while (openHarnesses.length > 0) {
    const harness = openHarnesses.pop()!;
    await harness.close();
  }
});

function parseJson<T = any>(response: RawResponse): T {
  return JSON.parse(response.text) as T;
}

function rawRequest(
  port: number,
  method: string,
  pathname: string,
  options: { headers?: Record<string, string>; body?: string } = {},
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string | number> = { Host: `127.0.0.1:${port}`, ...(options.headers ?? {}) };
    if (options.body !== undefined) {
      headers['Content-Length'] = Buffer.byteLength(options.body);
    }
    const req = http.request({ host: '127.0.0.1', port, method, path: pathname, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        resolve({ status: res.statusCode ?? 0, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') });
      });
    });
    req.on('error', reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

const defaultDiscover: NonNullable<UiServerDeps['discover']> = async (email, options) => {
  const at = email.lastIndexOf('@');
  const domain = at >= 0 ? email.slice(at + 1) : '';
  let presetId = options.presetId;
  if (presetId) {
    if (!getPreset(presetId)) throw new Error(`Unknown preset: ${presetId}`);
  } else if (domain === 'gmail.com') {
    presetId = 'gmail';
  } else if (domain === 'qq.com') {
    presetId = 'qq';
  } else {
    presetId = 'custom';
  }
  if (presetId === 'gmail') {
    return {
      email,
      domain,
      presetId: 'gmail',
      provider: 'gmail',
      auth: 'oauth',
      method: options.presetId ? 'manual' : 'domain',
      mxHosts: [],
      requiresManualHost: false,
      notes: 'Gmail uses OAuth',
    } satisfies DiscoveryResult;
  }
  if (presetId === 'qq') {
    return {
      email,
      domain,
      presetId: 'qq',
      provider: 'imap',
      auth: 'password',
      method: options.presetId ? 'manual' : 'domain',
      mxHosts: [],
      imap: { host: 'imap.qq.com', port: 993, security: 'ssl' },
      smtp: { host: 'smtp.qq.com', port: 465, security: 'ssl' },
      requiresManualHost: false,
      notes: 'QQ Mail requires an authorization code',
    } satisfies DiscoveryResult;
  }
  return {
    email,
    domain,
    presetId: 'custom',
    provider: 'imap',
    auth: 'password',
    method: 'manual',
    mxHosts: [],
    requiresManualHost: true,
    notes: 'Custom IMAP/SMTP',
  } satisfies DiscoveryResult;
};

function createLoginHarness(): { calls: FakeLoginCall[]; beginLogin: NonNullable<UiServerDeps['beginLogin']> } {
  const calls: FakeLoginCall[] = [];
  const beginLogin: NonNullable<UiServerDeps['beginLogin']> = async (provider, settings, options) => {
    let resolvePromise!: (value: unknown) => void;
    let rejectPromise!: (reason?: unknown) => void;
    const completion = new Promise((resolve, reject) => {
      resolvePromise = resolve;
      rejectPromise = reject;
    });
    completion.catch(() => undefined);
    const index = calls.length + 1;
    const redirectUri =
      settings.redirectUri ?? (provider === 'google' ? 'http://127.0.0.1:53682/callback' : 'http://localhost:53682/callback');
    const call: FakeLoginCall = {
      provider,
      settings,
      options,
      cancelled: false,
      resolveTokens: (overrides = {}) => {
        resolvePromise({
          tokens: {
            access_token: `access-token-value-${index}`,
            refresh_token: `refresh-token-value-${index}`,
            expires_in: 3600,
            ...overrides,
          },
          redirectUri,
        });
      },
      rejectWith: (error) => rejectPromise(error),
      handle: {
        authUrl: `https://auth.example.test/${provider}/authorize?state=state-${index}`,
        redirectUri,
        completion: completion as LoopbackLoginHandle['completion'],
        cancel: () => {
          call.cancelled = true;
          rejectPromise(new MailMcpError('AUTH_REQUIRED', 'OAuth login was cancelled.'));
        },
      },
    };
    calls.push(call);
    return call.handle;
  };
  return { calls, beginLogin };
}

async function createHarness(
  options: { fetchIdentity?: UiServerDeps['fetchIdentity']; runtimeInfo?: UiRuntimeInfo } = {},
): Promise<Harness> {
  const env = createTestEnv();
  const runtime: AppRuntime = {
    paths: {
      home: env.dir,
      configFile: path.join(env.dir, 'config.json'),
      dbFile: ':memory:',
      tempDir: path.join(env.dir, 'tmp'),
    },
    config: env.config,
    store: env.store,
    credentials: env.credentials,
    adapters: { gmail: env.adapter, graph: env.adapter, imap: env.adapter },
    service: env.service,
  };
  const loginHarness = createLoginHarness();
  let currentIdentity: OAuthIdentity = { email: 'oauth.user@gmail.com', displayName: 'OAuth User' };
  let identityHandler: (provider: OAuthProvider, accessToken: string) => Promise<OAuthIdentity> =
    options.fetchIdentity ??
    (async () => currentIdentity);

  const server = await startUiServer({
    runtime,
    port: 0,
    openBrowser: false,
    ...(options.runtimeInfo ? { runtimeInfo: options.runtimeInfo } : {}),
    deps: {
      discover: defaultDiscover,
      beginLogin: loginHarness.beginLogin,
      fetchIdentity: (provider, accessToken) => identityHandler(provider, accessToken),
    },
  });

  const loginUrl = new URL(server.url);
  const login = await rawRequest(server.port, 'GET', `${loginUrl.pathname}${loginUrl.search}`);
  if (login.status !== 302) {
    await server.close();
    env.cleanup();
    throw new Error(`UI login failed: ${login.status} ${login.text}`);
  }
  const setCookie = Array.isArray(login.headers['set-cookie'])
    ? login.headers['set-cookie'][0]
    : login.headers['set-cookie'];
  const cookie = String(setCookie).split(';')[0]!;
  const origin = `http://127.0.0.1:${server.port}`;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await server.close();
    env.cleanup();
  };

  const mutationHeaders = (): Record<string, string> => ({
    Cookie: cookie,
    Origin: origin,
    'X-Mail-MCP-UI': '1',
    'Content-Type': 'application/json',
  });
  const harness: Harness = {
    env,
    runtime,
    server,
    port: server.port,
    cookie,
    origin,
    logins: loginHarness,
    setIdentity: (identity) => {
      currentIdentity = identity;
    },
    setIdentityHandler: (handler) => {
      identityHandler = handler;
    },
    get: (pathname, headers = {}) => rawRequest(server.port, 'GET', pathname, { headers: { Cookie: cookie, ...headers } }),
    post: (pathname, body = {}) =>
      rawRequest(server.port, 'POST', pathname, { headers: mutationHeaders(), body: JSON.stringify(body) }),
    del: (pathname) => rawRequest(server.port, 'DELETE', pathname, { headers: mutationHeaders() }),
    state: async () => parseJson(await harness.get('/api/state')),
    close,
  };
  openHarnesses.push(harness);
  return harness;
}

async function waitForJob(
  harness: Harness,
  jobId: string,
  until: (job: any) => boolean,
  timeoutMs = 2500,
): Promise<any> {
  const startedAt = Date.now();
  let last: any = null;
  while (Date.now() - startedAt < timeoutMs) {
    const response = await harness.get(`/api/oauth/jobs/${encodeURIComponent(jobId)}`);
    expect(response.status).toBe(200);
    last = parseJson(response).job;
    if (until(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for job ${jobId}: ${JSON.stringify(last)}`);
}

async function configureGoogle(harness: Harness): Promise<void> {
  const response = await harness.post('/api/oauth-clients', {
    provider: 'google',
    client_id: 'google-client-id.apps.googleusercontent.com',
    client_secret: 'google-client-secret-for-login',
  });
  expect(response.status).toBe(200);
}

function readConfigFile(harness: Harness): string {
  return fs.readFileSync(path.join(harness.env.dir, 'config.json'), 'utf8');
}

describe('UI server session and static assets', () => {
  it('requires session cookie, checks launch token and serves CSP-protected assets', async () => {
    const h = await createHarness();

    let res = await rawRequest(h.port, 'GET', '/api/state');
    expect(res.status).toBe(401);
    expect(parseJson(res).error.code).toBe('AUTH_REQUIRED');

    res = await rawRequest(h.port, 'GET', '/');
    expect(res.status).toBe(401);

    res = await rawRequest(h.port, 'GET', '/?token=wrong-token');
    expect(res.status).toBe(403);
    expect(res.text).toContain('Invalid launch token');

    const loginUrl = new URL(h.server.url);
    res = await rawRequest(h.port, 'GET', `${loginUrl.pathname}${loginUrl.search}`);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/');
    const setCookie = String(res.headers['set-cookie']);
    expect(setCookie).toContain('mail_mcp_ui=');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Strict');
    expect(setCookie).toContain('Path=/');
    expect(setCookie).toContain('Max-Age=43200');

    res = await h.get('/');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/html');
    const csp = String(res.headers['content-security-policy']);
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("style-src 'self'");
    expect(csp).toContain("connect-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-frame-options']).toBe('DENY');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.text).toContain('<div id="app"');
    expect(res.text).not.toMatch(/<script(?![^>]*\bsrc=)/i);

    res = await h.get('/app.css');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/css');

    res = await h.get('/app.js');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/javascript');
    expect(res.text).not.toContain('innerHTML');
    expect(res.text).not.toContain('eval(');

    res = await h.get('/package.json');
    expect(res.status).toBe(404);
    expect(parseJson(res).error.code).toBe('NOT_FOUND');

    res = await rawRequest(h.port, 'GET', '/favicon.ico', { headers: { Cookie: h.cookie } });
    expect(res.status).toBe(204);

    res = await rawRequest(h.port, 'GET', '/api/state', { headers: { Cookie: h.cookie, Host: 'evil.example' } });
    expect(res.status).toBe(403);
    expect(res.text).toContain('Forbidden host');

    res = await rawRequest(h.port, 'GET', '/api/state', { headers: { Cookie: `${h.cookie}-tampered` } });
    expect(res.status).toBe(401);
  });
});

describe('UI server mutation guard', () => {
  it('rejects missing UI header, foreign origin, wrong content-type, invalid or oversized bodies', async () => {
    const h = await createHarness();
    const policyBody = JSON.stringify({ policy: 'confirm' });
    const goodHeaders = {
      Cookie: h.cookie,
      Origin: h.origin,
      'X-Mail-MCP-UI': '1',
      'Content-Type': 'application/json',
    };

    let res = await rawRequest(h.port, 'POST', '/api/accounts/acc_primary/policy', {
      headers: { Cookie: h.cookie, Origin: h.origin, 'Content-Type': 'application/json' },
      body: policyBody,
    });
    expect(res.status).toBe(403);
    expect(parseJson(res).error.code).toBe('POLICY_DENIED');

    res = await rawRequest(h.port, 'POST', '/api/accounts/acc_primary/policy', {
      headers: { ...goodHeaders, Origin: 'http://evil.example' },
      body: policyBody,
    });
    expect(res.status).toBe(403);
    expect(parseJson(res).error.code).toBe('POLICY_DENIED');

    res = await rawRequest(h.port, 'POST', '/api/accounts/acc_primary/policy', {
      headers: { Cookie: h.cookie, Origin: h.origin, 'X-Mail-MCP-UI': '1', 'Content-Type': 'text/plain' },
      body: policyBody,
    });
    expect(res.status).toBe(415);
    expect(parseJson(res).error.code).toBe('VALIDATION_ERROR');

    res = await rawRequest(h.port, 'POST', '/api/accounts/acc_primary/policy', {
      headers: goodHeaders,
      body: '{not-json',
    });
    expect(res.status).toBe(400);
    expect(parseJson(res).error.code).toBe('VALIDATION_ERROR');

    res = await rawRequest(h.port, 'POST', '/api/accounts/acc_primary/policy', {
      headers: goodHeaders,
      body: JSON.stringify({ policy: 'host', padding: 'x'.repeat(1024 * 1024 + 16) }),
    });
    expect(res.status).toBe(413);
    expect(parseJson(res).error.code).toBe('VALIDATION_ERROR');

    res = await rawRequest(h.port, 'PUT', '/api/accounts/acc_primary/policy', {
      headers: { Cookie: h.cookie },
      body: policyBody,
    });
    expect(res.status).toBe(405);

    res = await rawRequest(h.port, 'DELETE', '/api/accounts/acc_secondary', {
      headers: { Cookie: h.cookie, Origin: h.origin },
    });
    expect(res.status).toBe(403);
    expect(h.env.config.load().accounts.some((a) => a.id === 'acc_secondary')).toBe(true);

    res = await rawRequest(h.port, 'POST', '/api/accounts/acc_primary/policy', {
      headers: { Origin: h.origin, 'X-Mail-MCP-UI': '1', 'Content-Type': 'application/json' },
      body: policyBody,
    });
    expect(res.status).toBe(401);
    expect(parseJson(res).error.code).toBe('AUTH_REQUIRED');

    expect(h.env.config.getAccount('acc_primary').sendPolicy).toBe('host');
  });
});

describe('UI server state and account management', () => {
  it('redacts credentials and reports account status without leaking secrets', async () => {
    const h = await createHarness();
    await h.env.credentials.set(
      'account:acc_primary',
      JSON.stringify({
        type: 'oauth',
        provider: 'microsoft',
        refreshToken: 'seed-refresh-secret',
        accessToken: 'seed-access-secret',
        expiresAt: Date.now() + 3600_000,
      }),
    );
    await h.env.credentials.set('oauth-client:google', 'seed-google-secret');
    h.env.config.setOAuthClient('google', { clientId: 'seed-client-id' });

    const response = await h.get('/api/state');
    expect(response.status).toBe(200);
    expect(response.text).not.toContain('seed-refresh-secret');
    expect(response.text).not.toContain('seed-access-secret');
    expect(response.text).not.toContain('seed-google-secret');
    expect(response.text).not.toContain('credentialRef');
    expect(response.text).not.toContain('credential_ref');
    expect(response.text).not.toContain('account:acc_primary');

    const state = parseJson(response);
    expect(state.version).toBe('0.1.2');
    expect(state.default_account_id).toBe('acc_primary');
    expect(state.accounts).toHaveLength(2);
    expect(state.accounts.find((a: any) => a.id === 'acc_primary')).toMatchObject({
      email: 'me@example.com',
      has_credential: true,
      credential_type: 'oauth',
      oauth_provider: 'microsoft',
      default: true,
    });
    expect(state.accounts.find((a: any) => a.id === 'acc_secondary')).toMatchObject({
      has_credential: false,
      credential_type: null,
      oauth_provider: 'google',
    });
    expect(state.oauth_clients.google).toMatchObject({
      configured: true,
      client_id: 'seed-client-id',
      client_secret_saved: true,
      redirect_uri: 'http://127.0.0.1:53682/callback',
    });
    expect(state.oauth_clients.microsoft).toMatchObject({
      configured: false,
      tenant: 'common',
      redirect_uri: '',
      default_redirect_uri: 'http://localhost:53682/callback',
    });
    expect(state.active_oauth_job).toBeNull();
    expect(Array.isArray(state.recent_audit)).toBe(true);
    expect(Array.isArray(state.presets)).toBe(true);

    const configText = readConfigFile(h);
    expect(configText).not.toContain('seed-refresh-secret');
    expect(configText).not.toContain('seed-access-secret');
    expect(configText).not.toContain('seed-google-secret');
  });

  it('updates policy, default account, verifies accounts and removes credentials', async () => {
    const h = await createHarness();

    let res = await h.post('/api/accounts/acc_primary/policy', { policy: 'confirm' });
    expect(res.status).toBe(200);
    expect(parseJson(res)).toEqual({ status: 'ok', account_id: 'acc_primary', send_policy: 'confirm' });
    expect(h.env.config.getAccount('acc_primary').sendPolicy).toBe('confirm');

    res = await h.post('/api/accounts/acc_primary/policy', { policy: 'auto' });
    expect(res.status).toBe(400);
    expect(parseJson(res).error.code).toBe('VALIDATION_ERROR');

    res = await h.post('/api/accounts/acc_primary/policy', {});
    expect(res.status).toBe(400);

    res = await h.post('/api/accounts/acc_missing/policy', { policy: 'host' });
    expect(res.status).toBe(404);
    expect(parseJson(res).error.code).toBe('NOT_FOUND');

    res = await h.post('/api/accounts/acc_secondary/default', {});
    expect(res.status).toBe(200);
    expect(parseJson(res)).toEqual({ status: 'ok', default_account_id: 'acc_secondary' });
    let state = await h.state();
    expect(state.default_account_id).toBe('acc_secondary');
    expect(state.accounts.find((a: any) => a.id === 'acc_secondary').default).toBe(true);
    expect(state.accounts.find((a: any) => a.id === 'acc_primary').default).toBe(false);

    res = await h.post('/api/accounts/acc_primary/test', {});
    expect(res.status).toBe(200);
    expect(parseJson(res)).toEqual({ status: 'ok', account_id: 'acc_primary' });

    const originalVerify = h.env.adapter.verify.bind(h.env.adapter);
    h.env.adapter.verify = async () => {
      throw new MailMcpError('AUTH_EXPIRED', 'Mailbox token expired');
    };
    res = await h.post('/api/accounts/acc_primary/test', {});
    h.env.adapter.verify = originalVerify;
    expect(res.status).toBe(400);
    expect(parseJson(res).error).toMatchObject({ code: 'AUTH_EXPIRED', message: 'Mailbox token expired' });

    await h.env.credentials.set(
      'account:acc_secondary',
      JSON.stringify({
        type: 'oauth',
        provider: 'google',
        refreshToken: 'x',
        accessToken: 'y',
        expiresAt: Date.now() + 3600_000,
      }),
    );
    res = await h.del('/api/accounts/acc_secondary');
    expect(res.status).toBe(200);
    expect(parseJson(res)).toEqual({
      status: 'removed',
      account_id: 'acc_secondary',
      email: 'other@example.com',
      credential_deleted: true,
      default_account_id: 'acc_primary',
    });
    expect(await h.env.credentials.get('account:acc_secondary')).toBeNull();
    state = await h.state();
    expect(state.accounts.map((a: any) => a.id)).toEqual(['acc_primary']);
    expect(state.default_account_id).toBe('acc_primary');
    expect(h.env.config.getAccount('acc_primary').sendPolicy).toBe('confirm');

    res = await h.del('/api/accounts/acc_missing');
    expect(res.status).toBe(404);
  });
});

describe('UI server discovery and IMAP accounts', () => {
  it('discovers mailboxes and rejects invalid discovery input', async () => {
    const h = await createHarness();

    let res = await h.post('/api/discover', { email: 'User@QQ.com' });
    expect(res.status).toBe(200);
    expect(parseJson(res)).toMatchObject({
      email: 'user@qq.com',
      presetId: 'qq',
      auth: 'password',
      provider: 'imap',
      method: 'domain',
    });
    expect(parseJson(res).imap).toEqual({ host: 'imap.qq.com', port: 993, security: 'ssl' });

    res = await h.post('/api/discover', { email: 'unknown@nowhere.test' });
    expect(res.status).toBe(200);
    expect(parseJson(res)).toMatchObject({
      presetId: 'custom',
      auth: 'password',
      method: 'manual',
      requiresManualHost: true,
    });

    res = await h.post('/api/discover', { email: 'user@gmail.com' });
    expect(res.status).toBe(200);
    expect(parseJson(res)).toMatchObject({ presetId: 'gmail', auth: 'oauth', provider: 'gmail' });

    res = await h.post('/api/discover', { email: 'bad-email' });
    expect(res.status).toBe(400);
    expect(parseJson(res).error.code).toBe('VALIDATION_ERROR');

    res = await h.post('/api/discover', { email: 'user@qq.com', preset_id: 'nonexistent-preset' });
    expect(res.status).toBe(400);
    expect(parseJson(res).error.code).toBe('VALIDATION_ERROR');
  });

  it('adds IMAP accounts with keychain-only credentials and rolls back on verify failure', async () => {
    const h = await createHarness();

    let res = await h.post('/api/accounts', {
      email: 'imap.user@qq.com',
      preset_id: 'qq',
      display_name: 'Personal QQ',
      username: 'imap.user@qq.com',
      password: 'imap-password-secret',
      send_policy: 'confirm',
      imap: { host: 'imap.qq.com', port: 993, security: 'ssl' },
      smtp: { host: 'smtp.qq.com', port: 465, security: 'ssl' },
    });
    expect(res.status).toBe(200);
    const connected = parseJson(res);
    expect(connected.status).toBe('connected');
    expect(connected.account).toMatchObject({
      email: 'imap.user@qq.com',
      display_name: 'Personal QQ',
      provider: 'imap',
      preset: 'qq',
      send_policy: 'confirm',
      default: false,
    });
    expect(res.text).not.toContain('imap-password-secret');
    expect(res.text).not.toContain('credentialRef');
    const accountId = connected.account.id as string;
    expect(JSON.parse((await h.env.credentials.get(`account:${accountId}`))!)).toEqual({
      type: 'password',
      password: 'imap-password-secret',
    });
    expect(readConfigFile(h)).not.toContain('imap-password-secret');
    let state = await h.state();
    expect(JSON.stringify(state)).not.toContain('imap-password-secret');
    expect(state.accounts.find((a: any) => a.id === accountId)).toMatchObject({
      has_credential: true,
      credential_type: 'password',
    });

    res = await h.post('/api/accounts', {
      email: 'imap.user@qq.com',
      preset_id: 'qq',
      password: 'another-password',
      imap: { host: 'imap.qq.com', port: 993, security: 'ssl' },
      smtp: { host: 'smtp.qq.com', port: 465, security: 'ssl' },
    });
    expect(res.status).toBe(400);
    expect(parseJson(res).error.code).toBe('VALIDATION_ERROR');
    expect(parseJson(res).error.message).toContain('已添加');
    expect(JSON.parse((await h.env.credentials.get(`account:${accountId}`))!).password).toBe('imap-password-secret');

    res = await h.post('/api/accounts', {
      email: 'oauth.route@gmail.com',
      preset_id: 'gmail',
      password: 'x',
      imap: { host: 'imap.gmail.com', port: 993, security: 'ssl' },
      smtp: { host: 'smtp.gmail.com', port: 465, security: 'ssl' },
    });
    expect(res.status).toBe(400);
    expect(parseJson(res).error.message).toContain('OAuth');

    res = await h.post('/api/accounts', {
      email: 'bad.host@qq.com',
      preset_id: 'qq',
      password: 'pw',
      imap: { host: 'bad host', port: 993, security: 'ssl' },
      smtp: { host: 'smtp.qq.com', port: 465, security: 'ssl' },
    });
    expect(res.status).toBe(400);
    res = await h.post('/api/accounts', {
      email: 'bad.port@qq.com',
      preset_id: 'qq',
      password: 'pw',
      imap: { host: 'imap.qq.com', port: 0, security: 'ssl' },
      smtp: { host: 'smtp.qq.com', port: 465, security: 'ssl' },
    });
    expect(res.status).toBe(400);
    res = await h.post('/api/accounts', {
      email: 'empty.pass@qq.com',
      preset_id: 'qq',
      password: '',
      imap: { host: 'imap.qq.com', port: 993, security: 'ssl' },
      smtp: { host: 'smtp.qq.com', port: 465, security: 'ssl' },
    });
    expect(res.status).toBe(400);
    res = await h.post('/api/accounts', {
      email: 'bad.security@qq.com',
      preset_id: 'qq',
      password: 'pw',
      imap: { host: 'imap.qq.com', port: 993, security: 'none' },
      smtp: { host: 'smtp.qq.com', port: 465, security: 'ssl' },
    });
    expect(res.status).toBe(400);

    res = await h.post('/api/accounts', {
      email: 'auto.user@qq.com',
      password: 'auto-password',
      send_policy: 'host',
    });
    expect(res.status).toBe(200);
    expect(parseJson(res).account).toMatchObject({
      email: 'auto.user@qq.com',
      provider: 'imap',
      preset: 'qq',
      send_policy: 'host',
    });
    expect(readConfigFile(h)).not.toContain('auto-password');

    const originalVerify = h.env.adapter.verify.bind(h.env.adapter);
    const deletedKeys: string[] = [];
    const originalDelete = h.env.credentials.delete.bind(h.env.credentials);
    h.env.credentials.delete = async (key: string) => {
      deletedKeys.push(key);
      return originalDelete(key);
    };
    h.env.adapter.verify = async () => {
      throw new MailMcpError('AUTH_REQUIRED', '登录失败：授权码无效');
    };
    res = await h.post('/api/accounts', {
      email: 'bad.auth@163.com',
      preset_id: '163',
      password: 'bad-password-secret',
      imap: { host: 'imap.163.com', port: 993, security: 'ssl' },
      smtp: { host: 'smtp.163.com', port: 465, security: 'ssl' },
    });
    h.env.adapter.verify = originalVerify;
    h.env.credentials.delete = originalDelete;
    expect(res.status).toBe(400);
    expect(parseJson(res).error.code).toBe('AUTH_REQUIRED');
    expect(res.text).not.toContain('bad-password-secret');
    expect(deletedKeys.length).toBeGreaterThanOrEqual(1);
    for (const key of deletedKeys) {
      expect(key.startsWith('account:')).toBe(true);
      expect(await h.env.credentials.get(key)).toBeNull();
    }
    state = await h.state();
    expect(state.accounts.some((a: any) => a.email === 'bad.auth@163.com')).toBe(false);
    expect(state.accounts.some((a: any) => a.email === 'auto.user@qq.com')).toBe(true);
    expect(readConfigFile(h)).not.toContain('bad-password-secret');
  });
});

describe('UI server OAuth client configuration', () => {
  it('stores secrets only in keychain, preserves on omission and validates redirect/tenant fields', async () => {
    const h = await createHarness();

    let res = await h.post('/api/oauth-clients', {
      provider: 'google',
      client_id: 'google-id-1.apps.googleusercontent.com',
      client_secret: 'GOCSPX-secret-one',
    });
    expect(res.status).toBe(200);
    const saved = parseJson(res);
    expect(saved.status).toBe('configured');
    expect(saved.oauth_clients.google).toMatchObject({
      configured: true,
      client_id: 'google-id-1.apps.googleusercontent.com',
      client_secret_saved: true,
      editable_redirect_uri: false,
    });
    expect(res.text).not.toContain('GOCSPX-secret-one');
    expect(await h.env.credentials.get('oauth-client:google')).toBe('GOCSPX-secret-one');
    let configText = readConfigFile(h);
    expect(configText).toContain('google-id-1.apps.googleusercontent.com');
    expect(configText).not.toContain('GOCSPX-secret-one');

    res = await h.post('/api/oauth-clients', { provider: 'google', client_id: 'google-id-2' });
    expect(res.status).toBe(200);
    expect(parseJson(res).oauth_clients.google.client_secret_saved).toBe(true);
    expect(await h.env.credentials.get('oauth-client:google')).toBe('GOCSPX-secret-one');

    res = await h.post('/api/oauth-clients', {
      provider: 'google',
      client_id: 'google-id-2',
      client_secret: 'new-secret',
      clear_client_secret: true,
    });
    expect(res.status).toBe(400);
    expect(parseJson(res).error.code).toBe('VALIDATION_ERROR');
    expect(await h.env.credentials.get('oauth-client:google')).toBe('GOCSPX-secret-one');

    res = await h.post('/api/oauth-clients', { provider: 'google', client_id: 'google-id-2', clear_client_secret: true });
    expect(res.status).toBe(200);
    expect(parseJson(res).oauth_clients.google.client_secret_saved).toBe(false);
    expect(await h.env.credentials.get('oauth-client:google')).toBeNull();

    res = await h.post('/api/oauth-clients', { provider: 'google', client_id: 'gid', tenant: 'common' });
    expect(res.status).toBe(400);
    res = await h.post('/api/oauth-clients', {
      provider: 'google',
      client_id: 'gid',
      redirect_uri: 'http://127.0.0.1:53682/callback',
    });
    expect(res.status).toBe(400);
    res = await h.post('/api/oauth-clients', { provider: 'google', client_id: '   ' });
    expect(res.status).toBe(400);
    res = await h.post('/api/oauth-clients', { provider: 'google', client_id: 'bad id with space' });
    expect(res.status).toBe(400);

    res = await h.post('/api/oauth-clients', {
      provider: 'microsoft',
      client_id: 'ms-client-id',
      tenant: 'organizations',
      redirect_uri: 'http://localhost:53700/callback',
      client_secret: 'ms-secret-one',
    });
    expect(res.status).toBe(200);
    let ms = parseJson(res).oauth_clients.microsoft;
    expect(ms).toMatchObject({
      configured: true,
      client_id: 'ms-client-id',
      tenant: 'organizations',
      redirect_uri: 'http://localhost:53700/callback',
      default_redirect_uri: 'http://localhost:53682/callback',
      client_secret_saved: true,
      editable_redirect_uri: true,
    });
    expect(res.text).not.toContain('ms-secret-one');
    expect(await h.env.credentials.get('oauth-client:microsoft')).toBe('ms-secret-one');

    res = await h.post('/api/oauth-clients', { provider: 'microsoft', client_id: 'ms-client-id', tenant: '' });
    expect(res.status).toBe(200);
    ms = parseJson(res).oauth_clients.microsoft;
    expect(ms.tenant).toBe('common');
    expect(ms.redirect_uri).toBe('http://localhost:53700/callback');
    expect(ms.client_secret_saved).toBe(true);

    for (const badRedirect of [
      'https://localhost:53682/callback',
      'http://evil.example/callback',
      'http://localhost.evil.com:53682/callback',
      'http://user:pass@localhost:53682/callback',
      'http://localhost:53682/callback#fragment',
      'not-a-url',
    ]) {
      res = await h.post('/api/oauth-clients', {
        provider: 'microsoft',
        client_id: 'ms-client-id',
        redirect_uri: badRedirect,
      });
      expect(res.status).toBe(400);
      expect(parseJson(res).error.code).toBe('VALIDATION_ERROR');
    }
    res = await h.post('/api/oauth-clients', { provider: 'microsoft', client_id: 'ms-client-id', tenant: 'bad tenant' });
    expect(res.status).toBe(400);

    res = await h.post('/api/oauth-clients', {
      provider: 'microsoft',
      client_id: 'ms-client-id',
      tenant: '',
      redirect_uri: '',
      clear_client_secret: true,
    });
    expect(res.status).toBe(200);
    ms = parseJson(res).oauth_clients.microsoft;
    expect(ms.tenant).toBe('common');
    expect(ms.redirect_uri).toBe('');
    expect(ms.client_secret_saved).toBe(false);
    expect(await h.env.credentials.get('oauth-client:microsoft')).toBeNull();
    configText = readConfigFile(h);
    expect(configText).not.toContain('ms-secret-one');
    expect(configText).not.toContain('GOCSPX-secret-one');
  });
});

describe('UI server OAuth login jobs', () => {
  it('adds a Gmail account via OAuth job and keeps tokens out of responses and config', async () => {
    const h = await createHarness();

    let res = await h.post('/api/accounts/oauth/start', { email: 'new.user@gmail.com', preset_id: 'gmail' });
    expect(res.status).toBe(400);
    expect(parseJson(res).error.code).toBe('CONFIG_ERROR');
    expect(h.logins.calls).toHaveLength(0);

    await configureGoogle(h);
    h.setIdentity({ email: 'New.User@gmail.com', displayName: 'New User' });

    res = await h.post('/api/accounts/oauth/start', {
      email: 'New.User@gmail.com',
      preset_id: 'gmail',
      display_name: 'Work',
      send_policy: 'confirm',
    });
    expect(res.status).toBe(200);
    const started = parseJson(res);
    expect(started.status).toBe('pending');
    expect(started.job).toMatchObject({
      mode: 'add',
      email: 'new.user@gmail.com',
      provider: 'google',
      status: 'waiting',
      auth_url: 'https://auth.example.test/google/authorize?state=state-1',
      redirect_uri: 'http://127.0.0.1:53682/callback',
    });
    expect(started.account).toMatchObject({
      email: 'new.user@gmail.com',
      display_name: 'Work',
      provider: 'gmail',
      send_policy: 'confirm',
      default: false,
    });
    expect(res.text).not.toContain('google-client-secret-for-login');
    const jobId = started.job.id as string;
    const accountId = started.job.account_id as string;

    expect(h.logins.calls).toHaveLength(1);
    const login = h.logins.calls[0]!;
    expect(login.provider).toBe('google');
    expect(login.settings.clientId).toBe('google-client-id.apps.googleusercontent.com');
    expect(login.settings.clientSecret).toBe('google-client-secret-for-login');
    expect(login.options.openBrowser).toBe(false);

    let state = await h.state();
    expect(state.active_oauth_job.id).toBe(jobId);
    expect(state.accounts.find((a: any) => a.id === accountId)).toMatchObject({
      email: 'new.user@gmail.com',
      display_name: 'Work',
      provider: 'gmail',
      preset: 'gmail',
      oauth_provider: 'google',
      send_policy: 'confirm',
      has_credential: false,
      credential_type: null,
    });

    res = await h.post('/api/accounts/oauth/start', { email: 'other.user@gmail.com', preset_id: 'gmail' });
    expect(res.status).toBe(400);
    expect(parseJson(res).error.code).toBe('CONFIG_ERROR');
    expect(parseJson(res).error.hint).toContain('new.user@gmail.com');
    expect(h.logins.calls).toHaveLength(1);

    res = await h.get(`/api/oauth/jobs/${jobId}`);
    expect(res.status).toBe(200);
    expect(parseJson(res).job.status).toBe('waiting');
    expect(parseJson(res).job.auth_url).toContain('auth.example.test');

    login.resolveTokens({
      refresh_token: 'refresh-token-value-oauth-1',
      access_token: 'access-token-value-oauth-1',
      scope: 'https://mail.google.com/',
    });
    const finished = await waitForJob(h, jobId, (job) => job.status !== 'waiting' && job.status !== 'completing');
    expect(finished.status).toBe('succeeded');
    expect(finished.display_name).toBe('New User');
    expect(finished.auth_url).toBeUndefined();
    expect(JSON.stringify(finished)).not.toContain('refresh-token-value-oauth-1');
    expect(JSON.stringify(finished)).not.toContain('access-token-value-oauth-1');

    state = await h.state();
    expect(state.active_oauth_job).toBeNull();
    expect(state.accounts.find((a: any) => a.id === accountId)).toMatchObject({
      has_credential: true,
      credential_type: 'oauth',
      display_name: 'New User',
      oauth_provider: 'google',
      default: false,
    });
    const stateText = JSON.stringify(state);
    expect(stateText).not.toContain('refresh-token-value-oauth-1');
    expect(stateText).not.toContain('access-token-value-oauth-1');
    expect(stateText).not.toContain('google-client-secret-for-login');

    const storedRaw = await h.env.credentials.get(`account:${accountId}`);
    expect(storedRaw).not.toBeNull();
    expect(JSON.parse(storedRaw!)).toMatchObject({
      type: 'oauth',
      provider: 'google',
      refreshToken: 'refresh-token-value-oauth-1',
      accessToken: 'access-token-value-oauth-1',
    });
    const configText = readConfigFile(h);
    expect(configText).not.toContain('refresh-token-value-oauth-1');
    expect(configText).not.toContain('access-token-value-oauth-1');
    expect(configText).not.toContain('google-client-secret-for-login');

    h.setIdentity({ email: 'second.user@gmail.com', displayName: 'Second User' });
    res = await h.post('/api/accounts/oauth/start', { email: 'second.user@gmail.com' });
    expect(res.status).toBe(200);
    expect(h.logins.calls).toHaveLength(2);
    const secondJob = parseJson(res).job;
    h.logins.calls[1]!.resolveTokens();
    const secondDone = await waitForJob(h, secondJob.id, (job) => job.status === 'succeeded' || job.status === 'failed');
    expect(secondDone.status).toBe('succeeded');
  });

  it('fails without storing credentials on identity mismatch and redacts provider errors', async () => {
    const h = await createHarness();
    await configureGoogle(h);

    h.setIdentity({ email: 'intruder@example.com', displayName: 'Wrong User' });
    let res = await h.post('/api/accounts/oauth/start', { email: 'target.user@gmail.com', preset_id: 'gmail' });
    expect(res.status).toBe(200);
    const mismatchJob = parseJson(res).job;
    h.logins.calls[0]!.resolveTokens({
      refresh_token: 'refresh-mismatch-secret',
      access_token: 'access-mismatch-secret',
    });
    const mismatch = await waitForJob(h, mismatchJob.id, (job) => job.status === 'failed' || job.status === 'succeeded');
    expect(mismatch.status).toBe('failed');
    expect(mismatch.error.code).toBe('VALIDATION_ERROR');
    expect(mismatch.error.message).toContain('不一致');
    expect(await h.env.credentials.get(`account:${mismatchJob.account_id}`)).toBeNull();
    let state = await h.state();
    expect(state.accounts.find((a: any) => a.id === mismatchJob.account_id)).toMatchObject({
      has_credential: false,
      credential_type: null,
    });
    expect(JSON.stringify(state)).not.toContain('refresh-mismatch-secret');

    h.setIdentity({ email: 'fail.user@gmail.com' });
    res = await h.post('/api/accounts/oauth/start', { email: 'fail.user@gmail.com', preset_id: 'gmail' });
    expect(res.status).toBe(200);
    const failJob = parseJson(res).job;
    h.logins.calls[1]!.rejectWith(
      new MailMcpError(
        'PROVIDER_UNAVAILABLE',
        'token exchange failed refresh_token=leaky-refresh-value client_secret=leaky-client-value',
      ),
    );
    const failed = await waitForJob(h, failJob.id, (job) => job.status === 'failed' || job.status === 'succeeded');
    expect(failed.status).toBe('failed');
    expect(failed.error.code).toBe('PROVIDER_UNAVAILABLE');
    expect(failed.error.message).toContain('[REDACTED]');
    expect(failed.error.message).not.toContain('leaky-refresh-value');
    expect(failed.error.message).not.toContain('leaky-client-value');
    state = await h.state();
    expect(state.accounts.find((a: any) => a.id === failJob.account_id)).toMatchObject({
      has_credential: false,
      credential_type: null,
    });
    expect(await h.env.credentials.get(`account:${failJob.account_id}`)).toBeNull();
  });

  it('cancels jobs, keeps unauthorized account on cancel and cancels active job on account removal', async () => {
    const h = await createHarness();
    await configureGoogle(h);

    let res = await h.post('/api/accounts/oauth/start', { email: 'cancel.user@gmail.com', preset_id: 'gmail' });
    expect(res.status).toBe(200);
    const first = parseJson(res);
    const firstLogin = h.logins.calls[0]!;

    res = await h.post(`/api/oauth/jobs/${first.job.id}/cancel`, {});
    expect(res.status).toBe(200);
    expect(parseJson(res).job.status).toBe('cancelled');
    expect(parseJson(res).job.auth_url).toBeUndefined();
    expect(firstLogin.cancelled).toBe(true);
    let state = await h.state();
    expect(state.active_oauth_job).toBeNull();
    expect(state.accounts.find((a: any) => a.id === first.job.account_id)).toMatchObject({
      has_credential: false,
      credential_type: null,
    });
    expect(await h.env.credentials.get(`account:${first.job.account_id}`)).toBeNull();
    res = await h.get(`/api/oauth/jobs/${first.job.id}`);
    expect(parseJson(res).job.status).toBe('cancelled');

    res = await h.post(`/api/oauth/jobs/${first.job.id}/cancel`, {});
    expect(res.status).toBe(200);
    expect(parseJson(res).job.status).toBe('cancelled');

    res = await h.post('/api/oauth/jobs/job_missing/cancel', {});
    expect(res.status).toBe(404);

    res = await h.post('/api/accounts/oauth/start', { email: 'removed.user@gmail.com', preset_id: 'gmail' });
    expect(res.status).toBe(200);
    const second = parseJson(res);
    const secondLogin = h.logins.calls[1]!;
    res = await h.del(`/api/accounts/${second.job.account_id}`);
    expect(res.status).toBe(200);
    expect(parseJson(res)).toMatchObject({
      status: 'removed',
      account_id: second.job.account_id,
      email: 'removed.user@gmail.com',
    });
    expect(secondLogin.cancelled).toBe(true);
    state = await h.state();
    expect(state.active_oauth_job).toBeNull();
    res = await h.get(`/api/oauth/jobs/${second.job.id}`);
    expect(parseJson(res).job.status).toBe('cancelled');

    secondLogin.resolveTokens({ refresh_token: 'late-refresh-secret', access_token: 'late-access-secret' });
    await new Promise((resolve) => setTimeout(resolve, 30));
    res = await h.get(`/api/oauth/jobs/${second.job.id}`);
    expect(parseJson(res).job.status).toBe('cancelled');
    expect(await h.env.credentials.get(`account:${second.job.account_id}`)).toBeNull();
  });

  it('rejects cancellation while completing and finishes once identity resolves', async () => {
    let resolveIdentity!: (identity: OAuthIdentity) => void;
    const identityPromise = new Promise<OAuthIdentity>((resolve) => {
      resolveIdentity = resolve;
    });
    const h = await createHarness({ fetchIdentity: async () => identityPromise });
    await configureGoogle(h);

    let res = await h.post('/api/accounts/oauth/start', { email: 'slow.user@gmail.com', preset_id: 'gmail' });
    expect(res.status).toBe(200);
    const started = parseJson(res);
    const login = h.logins.calls[0]!;
    login.resolveTokens({ refresh_token: 'slow-refresh-secret', access_token: 'slow-access-secret' });

    const completing = await waitForJob(h, started.job.id, (job) => job.status === 'completing');
    expect(completing.status).toBe('completing');
    expect(completing.auth_url).toBeUndefined();

    res = await h.post(`/api/oauth/jobs/${started.job.id}/cancel`, {});
    expect(res.status).toBe(400);
    expect(parseJson(res).error.code).toBe('VALIDATION_ERROR');
    expect(login.cancelled).toBe(false);

    resolveIdentity({ email: 'slow.user@gmail.com', displayName: 'Slow User' });
    const done = await waitForJob(h, started.job.id, (job) => job.status === 'succeeded' || job.status === 'failed');
    expect(done.status).toBe('succeeded');
    expect(done.display_name).toBe('Slow User');
    const stored = await h.env.credentials.get(`account:${started.job.account_id}`);
    expect(stored).toContain('slow-refresh-secret');
  });

  it('relogins an OAuth account, reuses active job and rejects concurrent or IMAP relogin', async () => {
    const h = await createHarness();
    await h.env.credentials.set(
      'account:acc_primary',
      JSON.stringify({
        type: 'oauth',
        provider: 'microsoft',
        refreshToken: 'old-refresh-secret',
        accessToken: 'old-access-secret',
        expiresAt: Date.now() + 3600_000,
      }),
    );

    let res = await h.post('/api/accounts/acc_primary/relogin', {});
    expect(res.status).toBe(400);
    expect(parseJson(res).error.code).toBe('CONFIG_ERROR');

    res = await h.post('/api/oauth-clients', {
      provider: 'microsoft',
      client_id: 'ms-client-id',
      tenant: 'organizations',
      redirect_uri: 'http://localhost:53700/callback',
      client_secret: 'ms-client-secret',
    });
    expect(res.status).toBe(200);

    h.setIdentity({ email: 'me@example.com', displayName: 'Me Updated' });
    res = await h.post('/api/accounts/acc_primary/relogin', {});
    expect(res.status).toBe(200);
    const started = parseJson(res);
    expect(started.status).toBe('pending');
    expect(started.job).toMatchObject({
      mode: 'relogin',
      account_id: 'acc_primary',
      email: 'me@example.com',
      provider: 'microsoft',
      status: 'waiting',
    });
    expect(h.logins.calls).toHaveLength(1);
    const login = h.logins.calls[0]!;
    expect(login.provider).toBe('microsoft');
    expect(login.settings.clientId).toBe('ms-client-id');
    expect(login.settings.tenant).toBe('organizations');
    expect(login.settings.redirectUri).toBe('http://localhost:53700/callback');
    expect(login.settings.clientSecret).toBe('ms-client-secret');

    res = await h.post('/api/accounts/acc_primary/relogin', {});
    expect(res.status).toBe(200);
    expect(parseJson(res).job.id).toBe(started.job.id);
    expect(h.logins.calls).toHaveLength(1);

    res = await h.post('/api/accounts/acc_secondary/relogin', {});
    expect(res.status).toBe(400);
    expect(parseJson(res).error.code).toBe('CONFIG_ERROR');
    expect(parseJson(res).error.hint).toContain('me@example.com');

    login.resolveTokens({ refresh_token: 'new-refresh-token', access_token: 'new-access-token' });
    const done = await waitForJob(h, started.job.id, (job) => job.status === 'succeeded' || job.status === 'failed');
    expect(done.status).toBe('succeeded');
    expect(done.display_name).toBe('Me Updated');
    const stored = JSON.parse((await h.env.credentials.get('account:acc_primary'))!);
    expect(stored).toMatchObject({ provider: 'microsoft', refreshToken: 'new-refresh-token' });
    const state = await h.state();
    expect(state.accounts.find((a: any) => a.id === 'acc_primary')).toMatchObject({
      has_credential: true,
      display_name: 'Me Updated',
    });
    expect(JSON.stringify(state)).not.toContain('new-refresh-token');
    expect(readConfigFile(h)).not.toContain('new-refresh-token');

    res = await h.post('/api/accounts', {
      email: 'imap.relogin@qq.com',
      preset_id: 'qq',
      password: 'imap-password',
      imap: { host: 'imap.qq.com', port: 993, security: 'ssl' },
      smtp: { host: 'smtp.qq.com', port: 465, security: 'ssl' },
    });
    expect(res.status).toBe(200);
    const imapId = parseJson(res).account.id as string;
    res = await h.post(`/api/accounts/${imapId}/relogin`, {});
    expect(res.status).toBe(400);
    expect(parseJson(res).error.code).toBe('VALIDATION_ERROR');
    expect(h.logins.calls).toHaveLength(1);
  });
});

describe('UI server integrations', () => {
  it('returns copyable snippets for Qoder and generic MCP clients without secrets', async () => {
    const h = await createHarness({
      runtimeInfo: {
        nodePath: 'C:/node/node.exe',
        cliEntry: 'C:/mail-mcp/dist/index.js',
        env: { MAIL_MCP_HOME: 'C:/Users/test/.mail-mcp' },
      },
    });
    await h.env.credentials.set('oauth-client:google', 'integration-secret-value');

    const response = await h.get('/api/integrations');
    expect(response.status).toBe(200);
    expect(response.text).not.toContain('integration-secret-value');
    expect(response.text).not.toMatch(/workbuddy|kimi|\.workbuddy|\.kimi-code/i);
    const data = parseJson(response);
    expect(data.launch).toEqual({
      command: 'C:/node/node.exe',
      args: ['C:/mail-mcp/dist/index.js', 'mcp'],
      env: { MAIL_MCP_HOME: 'C:/Users/test/.mail-mcp' },
    });
    expect(data.clients.map((c: any) => c.id)).toEqual(['qoder', 'generic']);
    const byId: Record<string, any> = Object.fromEntries(data.clients.map((c: any) => [c.id, c]));
    for (const client of data.clients) {
      expect(typeof client.label).toBe('string');
      expect(typeof client.config_hint).toBe('string');
      expect(() => JSON.parse(client.snippet)).not.toThrow();
    }
    const qoder = JSON.parse(byId.qoder.snippet);
    expect(qoder.mcpServers['mail-mcp']).toEqual({
      command: 'C:/node/node.exe',
      args: ['C:/mail-mcp/dist/index.js', 'mcp'],
      env: { MAIL_MCP_HOME: 'C:/Users/test/.mail-mcp' },
    });
    expect(byId.qoder.config_hint).toContain('Qoder');
    expect(byId.generic.label).toBe('通用 MCP 客户端');
    expect(JSON.parse(byId.generic.snippet)).toEqual(qoder);

    const noAuth = await rawRequest(h.port, 'GET', '/api/integrations');
    expect(noAuth.status).toBe(401);
    expect(parseJson(noAuth).error.code).toBe('AUTH_REQUIRED');
  });
});
