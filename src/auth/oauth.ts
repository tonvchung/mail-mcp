import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { MailMcpError } from '../core/errors.js';
import type { ConfigStore } from '../core/config.js';
import type { AccountConfig, AppConfig } from '../core/types.js';
import { oauthClientSecretKey, type CredentialStore } from './credentials.js';

export type OAuthProvider = 'google' | 'microsoft';

export interface OAuthSettings {
  clientId: string;
  clientSecret?: string;
  tenant?: string;
  redirectUri?: string;
}

export interface StoredOAuthCredential {
  type: 'oauth';
  provider: OAuthProvider;
  refreshToken: string;
  accessToken?: string;
  expiresAt?: number;
  scope?: string;
}

export interface StoredPasswordCredential {
  type: 'password';
  password: string;
}

export type StoredCredential = StoredOAuthCredential | StoredPasswordCredential;

export interface OAuthIdentity {
  email: string;
  displayName?: string;
}

interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  token_type?: string;
  scope?: string;
}

const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GOOGLE_SCOPES = ['https://www.googleapis.com/auth/gmail.modify', 'openid', 'email'];
const MICROSOFT_SCOPES = ['offline_access', 'Mail.ReadWrite', 'Mail.Send', 'User.Read'];
const MICROSOFT_TENANT_DEFAULT = 'common';
const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_LOOPBACK_PORT = 53682;
const EXPIRY_SKEW_MS = 60_000;

export function parseStoredCredential(raw: string | null): StoredCredential | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<StoredCredential>;
    if (parsed.type === 'password' && typeof (parsed as StoredPasswordCredential).password === 'string') {
      return parsed as StoredPasswordCredential;
    }
    if (
      parsed.type === 'oauth' &&
      ((parsed as StoredOAuthCredential).provider === 'google' || (parsed as StoredOAuthCredential).provider === 'microsoft') &&
      typeof (parsed as StoredOAuthCredential).refreshToken === 'string'
    ) {
      return parsed as StoredOAuthCredential;
    }
  } catch {
    // fall through
  }
  throw new MailMcpError('CREDENTIAL_ERROR', 'Stored credential is malformed.', {
    hint: 'Remove the account and authorize it again.',
  });
}

export function microsoftAuthority(tenant?: string): string {
  return `https://login.microsoftonline.com/${encodeURIComponent(tenant || MICROSOFT_TENANT_DEFAULT)}/oauth2/v2.0`;
}

export function defaultRedirectUri(provider: OAuthProvider): string {
  const host = provider === 'microsoft' ? 'localhost' : '127.0.0.1';
  return `http://${host}:${DEFAULT_LOOPBACK_PORT}/callback`;
}

export function oauthScopes(provider: OAuthProvider): string[] {
  return provider === 'google' ? [...GOOGLE_SCOPES] : [...MICROSOFT_SCOPES];
}

export function generatePkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(48).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

export function generateState(): string {
  return randomBytes(24).toString('base64url');
}

export function buildAuthorizationUrl(
  provider: OAuthProvider,
  settings: OAuthSettings,
  input: { redirectUri: string; state: string; codeChallenge: string },
): string {
  const params = new URLSearchParams({
    client_id: settings.clientId,
    response_type: 'code',
    redirect_uri: input.redirectUri,
    scope: oauthScopes(provider).join(' '),
    state: input.state,
    code_challenge: input.codeChallenge,
    code_challenge_method: 'S256',
  });
  if (provider === 'google') {
    params.set('access_type', 'offline');
    params.set('prompt', 'consent');
    return `${GOOGLE_AUTH_URL}?${params.toString()}`;
  }
  params.set('response_mode', 'query');
  return `${microsoftAuthority(settings.tenant)}/authorize?${params.toString()}`;
}

function tokenEndpoint(provider: OAuthProvider, settings: OAuthSettings): string {
  return provider === 'google' ? GOOGLE_TOKEN_URL : `${microsoftAuthority(settings.tenant)}/token`;
}

async function postTokenForm(url: string, form: Record<string, string>, action: string): Promise<TokenResponse> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams(form).toString(),
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new MailMcpError('PROVIDER_UNAVAILABLE', `OAuth ${action} request failed: identity provider unreachable.`);
  }
  const text = await response.text();
  let payload: Record<string, unknown> = {};
  try {
    payload = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // non-JSON response
  }
  if (!response.ok) {
    const oauthError = typeof payload.error === 'string' ? payload.error : `http_${response.status}`;
    const description = typeof payload.error_description === 'string' ? payload.error_description.slice(0, 300) : '';
    if (oauthError === 'invalid_grant' || response.status === 401) {
      throw new MailMcpError('AUTH_EXPIRED', `Authorization is no longer valid (${oauthError}).`, {
        hint: 'Re-run `mail-mcp account login <account_id>` to authorize again.',
      });
    }
    throw new MailMcpError('AUTH_REQUIRED', `OAuth ${action} failed (${oauthError})${description ? `: ${description}` : ''}.`);
  }
  const accessToken = payload.access_token;
  if (typeof accessToken !== 'string' || !accessToken) {
    throw new MailMcpError('AUTH_REQUIRED', `OAuth ${action} returned no access token.`);
  }
  return {
    access_token: accessToken,
    ...(typeof payload.refresh_token === 'string' ? { refresh_token: payload.refresh_token } : {}),
    ...(typeof payload.expires_in === 'number' ? { expires_in: payload.expires_in } : {}),
    ...(typeof payload.token_type === 'string' ? { token_type: payload.token_type } : {}),
    ...(typeof payload.scope === 'string' ? { scope: payload.scope } : {}),
  };
}

export async function exchangeAuthorizationCode(
  provider: OAuthProvider,
  settings: OAuthSettings,
  input: { code: string; verifier: string; redirectUri: string },
): Promise<TokenResponse> {
  const form: Record<string, string> = {
    grant_type: 'authorization_code',
    code: input.code,
    redirect_uri: input.redirectUri,
    client_id: settings.clientId,
    code_verifier: input.verifier,
  };
  if (settings.clientSecret) form.client_secret = settings.clientSecret;
  return postTokenForm(tokenEndpoint(provider, settings), form, 'code exchange');
}

export async function refreshAccessToken(
  provider: OAuthProvider,
  settings: OAuthSettings,
  refreshToken: string,
): Promise<TokenResponse> {
  const form: Record<string, string> = {
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: settings.clientId,
    scope: oauthScopes(provider).join(' '),
  };
  if (settings.clientSecret) form.client_secret = settings.clientSecret;
  return postTokenForm(tokenEndpoint(provider, settings), form, 'token refresh');
}

export async function fetchOAuthIdentity(provider: OAuthProvider, accessToken: string): Promise<OAuthIdentity> {
  const url =
    provider === 'google'
      ? 'https://gmail.googleapis.com/gmail/v1/users/me/profile'
      : 'https://graph.microsoft.com/v1.0/me?$select=mail,userPrincipalName,displayName';
  let response: Response;
  try {
    response = await fetch(url, {
      headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' },
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new MailMcpError('PROVIDER_UNAVAILABLE', 'Cannot reach the identity endpoint to read the mailbox address.');
  }
  if (!response.ok) {
    throw new MailMcpError('INSUFFICIENT_SCOPE', `Identity lookup failed with HTTP ${response.status}.`, {
      hint: 'Make sure the OAuth client has the required scopes and admin consent (Microsoft 365).',
    });
  }
  const data = (await response.json()) as Record<string, unknown>;
  const email = provider === 'google' ? data.emailAddress : data.mail ?? data.userPrincipalName;
  if (typeof email !== 'string' || !email.includes('@')) {
    throw new MailMcpError('AUTH_REQUIRED', 'OAuth identity response did not include a mailbox address.');
  }
  const displayName = typeof data.displayName === 'string' ? data.displayName : undefined;
  return { email: email.toLowerCase(), ...(displayName ? { displayName } : {}) };
}

export class OAuthTokenManager {
  private readonly inflight = new Map<string, Promise<string>>();

  constructor(
    private readonly input: {
      provider: OAuthProvider;
      settings: OAuthSettings;
      credentialStore: CredentialStore;
      credentialKey: string;
    },
  ) {}

  async getAccessToken(forceRefresh = false): Promise<string> {
    const existingKey = this.input.credentialKey;
    const pending = this.inflight.get(existingKey);
    if (pending && !forceRefresh) return pending;
    const promise = this.resolveToken(forceRefresh).finally(() => {
      this.inflight.delete(existingKey);
    });
    this.inflight.set(existingKey, promise);
    return promise;
  }

  private async resolveToken(forceRefresh: boolean): Promise<string> {
    const raw = await this.input.credentialStore.get(this.input.credentialKey);
    const cred = parseStoredCredential(raw);
    if (!cred) {
      throw new MailMcpError('AUTH_REQUIRED', 'No OAuth credential is stored for this account.', {
        hint: 'Run `mail-mcp account login <account_id>` to authorize.',
      });
    }
    if (cred.type !== 'oauth' || cred.provider !== this.input.provider) {
      throw new MailMcpError('CONFIG_ERROR', `Stored credential type does not match OAuth provider ${this.input.provider}.`);
    }
    if (!forceRefresh && cred.accessToken && cred.expiresAt && cred.expiresAt - EXPIRY_SKEW_MS > Date.now()) {
      return cred.accessToken;
    }
    try {
      const refreshed = await refreshAccessToken(this.input.provider, this.input.settings, cred.refreshToken);
      const next: StoredOAuthCredential = {
        type: 'oauth',
        provider: this.input.provider,
        refreshToken: refreshed.refresh_token || cred.refreshToken,
        accessToken: refreshed.access_token,
        expiresAt: Date.now() + (refreshed.expires_in ?? 3600) * 1000,
        ...(refreshed.scope ? { scope: refreshed.scope } : cred.scope ? { scope: cred.scope } : {}),
      };
      await this.input.credentialStore.set(this.input.credentialKey, JSON.stringify(next));
      return next.accessToken!;
    } catch (error) {
      if (error instanceof MailMcpError && error.code === 'AUTH_EXPIRED' && cred.accessToken && !forceRefresh) {
        delete cred.accessToken;
        delete cred.expiresAt;
        await this.input.credentialStore.set(this.input.credentialKey, JSON.stringify(cred));
      }
      throw error;
    }
  }
}

export function openBrowser(url: string): void {
  try {
    const command = process.platform === 'win32' ? 'cmd' : process.platform === 'darwin' ? 'open' : 'xdg-open';
    const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
    const child = spawn(command, args, { detached: true, stdio: 'ignore' });
    child.on('error', () => undefined);
    child.unref();
  } catch {
    // opening the browser is best-effort; the URL is also returned/printed
  }
}

export interface LoopbackLoginOptions {
  openBrowser?: boolean;
  onAuthUrl?: (url: string) => void;
  timeoutMs?: number;
}

export interface LoopbackLoginResult {
  tokens: TokenResponse;
  redirectUri: string;
}

export interface LoopbackLoginHandle {
  authUrl: string;
  redirectUri: string;
  completion: Promise<LoopbackLoginResult>;
  cancel: () => void;
}

export async function beginLoopbackLogin(
  provider: OAuthProvider,
  settings: OAuthSettings,
  options: LoopbackLoginOptions = {},
): Promise<LoopbackLoginHandle> {
  const redirectUri = settings.redirectUri || defaultRedirectUri(provider);
  let redirect: URL;
  try {
    redirect = new URL(redirectUri);
  } catch {
    throw new MailMcpError('CONFIG_ERROR', `Invalid OAuth redirect URI: ${redirectUri}`);
  }
  if (redirect.hostname !== '127.0.0.1' && redirect.hostname !== 'localhost') {
    throw new MailMcpError('CONFIG_ERROR', 'Loopback OAuth redirect URI must use 127.0.0.1 or localhost.');
  }
  const port = Number(redirect.port || (redirect.protocol === 'https:' ? 443 : 80));
  const callbackPath = redirect.pathname || '/callback';

  const { verifier, challenge } = generatePkce();
  const state = generateState();
  const authUrl = buildAuthorizationUrl(provider, settings, { redirectUri, state, codeChallenge: challenge });

  let settled = false;
  let listening = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let resolveCode!: (value: { code: string }) => void;
  let rejectCode!: (reason: unknown) => void;
  const codePromise = new Promise<{ code: string }>((resolve, reject) => {
    resolveCode = resolve;
    rejectCode = reject;
  });
  // The handle may be cancelled before anyone awaits completion; keep that from
  // surfacing as an unhandled rejection while still rejecting real consumers.
  codePromise.catch(() => undefined);

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
    if (reqUrl.pathname !== callbackPath) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('Not found');
      return;
    }
    const error = reqUrl.searchParams.get('error');
    const code = reqUrl.searchParams.get('code');
    const returnedState = reqUrl.searchParams.get('state');
    const sendPage = (status: number, message: string) => {
      res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' }).end(
        `<!doctype html><meta charset="utf-8"><title>mail-mcp</title><body style="font-family:system-ui;padding:2rem"><h2>${message}</h2><p>You can close this window and return to the terminal.</p></body>`,
      );
    };
    if (error) {
      sendPage(400, 'Authorization was not completed.');
      settle();
      rejectCode(new MailMcpError('AUTH_REQUIRED', `OAuth authorization failed: ${error}`));
      return;
    }
    if (!code || !returnedState || returnedState !== state) {
      sendPage(400, 'Invalid authorization response.');
      settle();
      rejectCode(new MailMcpError('AUTH_REQUIRED', 'OAuth callback state mismatch or missing code.'));
      return;
    }
    sendPage(200, 'mail-mcp authorization received.');
    settle();
    resolveCode({ code });
  });

  function settle(): void {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    if (listening) {
      listening = false;
      try {
        server.close();
      } catch {
        // already closed
      }
    }
  }

  const handlePromise = new Promise<LoopbackLoginHandle>((resolveHandle, rejectHandle) => {
    const fail = (error: MailMcpError) => {
      if (settled) return;
      const wasListening = listening;
      settle();
      if (wasListening) rejectCode(error);
      else rejectHandle(error);
    };

    timer = setTimeout(() => {
      fail(new MailMcpError('CONFIRM_TIMEOUT', 'OAuth login timed out waiting for the browser callback.'));
    }, options.timeoutMs ?? LOGIN_TIMEOUT_MS);

    server.on('error', (err) => {
      fail(
        new MailMcpError('CONFIG_ERROR', `Cannot start local OAuth callback server on 127.0.0.1:${port}: ${err.message}`, {
          hint: 'Close the process using that port or set a custom redirectUri (loopback only).',
        }),
      );
    });

    server.listen(port, '127.0.0.1', () => {
      if (settled) {
        try {
          server.close();
        } catch {
          // already closed
        }
        return;
      }
      listening = true;
      options.onAuthUrl?.(authUrl);
      if (options.openBrowser !== false) openBrowser(authUrl);
      const completion = codePromise.then(async ({ code }) => {
        const tokens = await exchangeAuthorizationCode(provider, settings, { code, verifier, redirectUri });
        return { tokens, redirectUri };
      });
      resolveHandle({
        authUrl,
        redirectUri,
        completion,
        cancel: () => {
          fail(new MailMcpError('AUTH_REQUIRED', 'OAuth login was cancelled.'));
        },
      });
    });
  });

  return handlePromise;
}

export async function loopbackLogin(
  provider: OAuthProvider,
  settings: OAuthSettings,
  options: LoopbackLoginOptions = {},
): Promise<LoopbackLoginResult> {
  const handle = await beginLoopbackLogin(provider, settings, options);
  return handle.completion;
}

export function buildStoredOAuthCredential(
  provider: OAuthProvider,
  tokens: TokenResponse,
  previousRefreshToken?: string,
): StoredOAuthCredential {
  const refreshToken = tokens.refresh_token || previousRefreshToken;
  if (!refreshToken) {
    throw new MailMcpError('AUTH_REQUIRED', 'Identity provider returned no refresh token.', {
      hint: 'Revoke the app grant in your account settings and authorize again.',
    });
  }
  return {
    type: 'oauth',
    provider,
    refreshToken,
    accessToken: tokens.access_token,
    expiresAt: Date.now() + (tokens.expires_in ?? 3600) * 1000,
    ...(tokens.scope ? { scope: tokens.scope } : {}),
  };
}

export function resolveOAuthSettings(
  config: AppConfig,
  provider: OAuthProvider,
  options: { clientSecret?: string | null; tenantOverride?: string } = {},
): OAuthSettings {
  const clientSecret = options.clientSecret || undefined;
  if (provider === 'google') {
    const client = config.oauthClients.google;
    if (!client?.clientId) {
      throw new MailMcpError('CONFIG_ERROR', 'Google OAuth client is not configured.', {
        hint: 'Run `mail-mcp oauth configure google --client-id <id> [--client-secret-stdin]`.',
      });
    }
    return { clientId: client.clientId, ...(clientSecret ? { clientSecret } : {}) };
  }
  const client = config.oauthClients.microsoft;
  if (!client?.clientId) {
    throw new MailMcpError('CONFIG_ERROR', 'Microsoft OAuth client is not configured.', {
      hint: 'Run `mail-mcp oauth configure microsoft --client-id <id> [--tenant <tenant>] [--client-secret-stdin]`.',
    });
  }
  const tenant = options.tenantOverride || client.tenant || MICROSOFT_TENANT_DEFAULT;
  return {
    clientId: client.clientId,
    ...(clientSecret ? { clientSecret } : {}),
    tenant,
    ...(client.redirectUri ? { redirectUri: client.redirectUri } : {}),
  };
}

export interface OAuthTokenSource {
  getAccessToken(account: AccountConfig, forceRefresh?: boolean): Promise<string>;
}

export class OAuthTokenRouter implements OAuthTokenSource {
  private readonly managers = new Map<string, OAuthTokenManager>();

  constructor(
    private readonly config: ConfigStore,
    private readonly credentials: CredentialStore,
  ) {}

  async getAccessToken(account: AccountConfig, forceRefresh = false): Promise<string> {
    const manager = await this.managerFor(account);
    return manager.getAccessToken(forceRefresh);
  }

  private async managerFor(account: AccountConfig): Promise<OAuthTokenManager> {
    const provider: OAuthProvider | null =
      account.provider === 'gmail' ? 'google' : account.provider === 'graph' ? 'microsoft' : null;
    if (!provider) {
      throw new MailMcpError('CONFIG_ERROR', `Account ${account.id} is not an OAuth mailbox.`);
    }
    const key = `${account.id}:${account.credentialRef}:${provider}:${account.tenant ?? ''}`;
    const cached = this.managers.get(key);
    if (cached) return cached;
    const clientSecret = await this.credentials.get(oauthClientSecretKey(provider));
    const settings = resolveOAuthSettings(this.config.load(), provider, {
      clientSecret,
      ...(account.tenant ? { tenantOverride: account.tenant } : {}),
    });
    const manager = new OAuthTokenManager({
      provider,
      settings,
      credentialStore: this.credentials,
      credentialKey: account.credentialRef,
    });
    this.managers.set(key, manager);
    return manager;
  }
}
