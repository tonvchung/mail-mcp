#!/usr/bin/env node
import process from 'node:process';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ensureAppDirs, getAppPaths } from './core/appPaths.js';
import { ConfigStore, generateAccountId } from './core/config.js';
import { MailMcpError, normalizeError } from './core/errors.js';
import { MailStore } from './core/store.js';
import type { AccountConfig, EndpointConfig, SendPolicy, TransportSecurity } from './core/types.js';
import { discoverMailbox } from './adapters/discovery.js';
import { ImapSmtpAdapter } from './adapters/imap/ImapSmtpAdapter.js';
import { PROVIDER_PRESETS } from './adapters/presets.js';
import {
  accountCredentialKey,
  KeyringCredentialStore,
  oauthClientSecretKey,
} from './auth/credentials.js';
import {
  buildStoredOAuthCredential,
  defaultRedirectUri,
  fetchOAuthIdentity,
  loopbackLogin,
  resolveOAuthSettings,
  type OAuthProvider,
} from './auth/oauth.js';
import { createMailMcpServer } from './mcp/server.js';
import { createRuntime, publicAccount, VERSION } from './runtime.js';
import { startUiServer } from './ui/server.js';

const HELP = `mail-mcp ${VERSION} - local mailbox MCP connector

Usage:
  mail-mcp mcp                                  Start the MCP server on stdio (configure this as the MCP command)
  mail-mcp ui [--port <n>] [--no-browser]       Start the local graphical configuration page on 127.0.0.1
  mail-mcp presets [--json]                     List built-in provider presets
  mail-mcp discover <email> [--preset <id>] [--no-mx] [--json]
                                                Show how a mailbox address would be detected
  mail-mcp oauth configure google --client-id <id> [--client-secret-stdin]
  mail-mcp oauth configure microsoft --client-id <id> [--tenant <tenant>] [--redirect-uri <loopback-url>] [--client-secret-stdin]
                                                Configure an OAuth app (client secret is read from stdin and stored only in the OS keychain)
  mail-mcp account add <email> [--preset <id>] [--policy host|confirm] [--display-name <name>]
                        [--username <login>] [--password-stdin]
                        [--imap-host <host>] [--imap-port <port>] [--imap-security ssl|starttls]
                        [--smtp-host <host>] [--smtp-port <port>] [--smtp-security ssl|starttls]
                                                Add a mailbox. Passwords/authorization codes are prompted hidden or read from stdin, never argv
  mail-mcp account login <account_id> [--no-browser]
                                                Run the local OAuth browser login for a Gmail/Outlook account and store tokens in the OS keychain
  mail-mcp account list [--json]                List configured accounts
  mail-mcp account test <account_id>            Test connectivity/credentials
  mail-mcp account policy <account_id> <host|confirm>
                                                Change the send policy (config plane only; MCP tools cannot change it)
  mail-mcp account default <account_id>         Set the default account
  mail-mcp account remove <account_id>          Remove an account and delete its stored credential
  mail-mcp attachment stage <file>              Copy a file into the sandbox and print an opaque attachment_id for mail_send/mail_save_draft
  mail-mcp audit [--limit <n>]                  Show the local audit log
  mail-mcp --version | --help

Environment:
  MAIL_MCP_HOME   Override the data directory (default: ~/.mail-mcp)
`;

interface Args {
  positionals: string[];
  flags: Record<string, string | boolean>;
}

const BOOLEAN_FLAGS = new Set([
  'json',
  'no-mx',
  'no-browser',
  'password-stdin',
  'client-secret-stdin',
  'yes',
  'help',
]);

function parseArgs(argv: string[]): Args {
  const out: Args = { positionals: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--') {
      out.positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg === '-h') {
      out.flags.help = true;
      continue;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const name = (eq >= 0 ? arg.slice(2, eq) : arg.slice(2)).toLowerCase();
      if (eq >= 0) {
        out.flags[name] = arg.slice(eq + 1);
        continue;
      }
      if (BOOLEAN_FLAGS.has(name)) {
        out.flags[name] = true;
        continue;
      }
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        out.flags[name] = true;
        continue;
      }
      out.flags[name] = next;
      i++;
      continue;
    }
    out.positionals.push(arg);
  }
  return out;
}

function flagString(args: Args, name: string): string | undefined {
  const value = args.flags[name];
  if (typeof value === 'string') return value;
  return undefined;
}

function hasFlag(args: Args, name: string): boolean {
  const value = args.flags[name];
  return value !== undefined && value !== false;
}

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function firstLine(text: string): string {
  const index = text.search(/\r?\n/);
  return index >= 0 ? text.slice(0, index) : text;
}

async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : (chunk as Buffer));
  }
  return Buffer.concat(chunks).toString('utf8');
}

function promptHidden(promptText: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    process.stderr.write(promptText);
    stdin.setRawMode?.(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let value = '';
    const cleanup = () => {
      stdin.removeListener('data', onData);
      stdin.setRawMode?.(false);
      stdin.pause();
    };
    const onData = (chunk: string) => {
      const clean = chunk.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '');
      for (const ch of clean) {
        if (ch === '\r' || ch === '\n') {
          cleanup();
          process.stderr.write('\n');
          resolve(value);
          return;
        }
        if (ch === '\u0003') {
          cleanup();
          process.stderr.write('\n');
          reject(new MailMcpError('VALIDATION_ERROR', 'Cancelled.'));
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          if (value.length > 0) {
            value = value.slice(0, -1);
            process.stderr.write('\b \b');
          }
          continue;
        }
        value += ch;
        process.stderr.write('*');
      }
    };
    stdin.on('data', onData);
  });
}

async function readSecret(promptText: string, fromStdinFlag: boolean): Promise<string> {
  let value: string;
  if (fromStdinFlag || !process.stdin.isTTY) {
    value = firstLine(await readAllStdin());
  } else {
    value = await promptHidden(promptText);
  }
  if (!value) {
    throw new MailMcpError('VALIDATION_ERROR', 'No secret was provided on stdin.');
  }
  return value;
}

function parsePolicy(value: string | undefined): SendPolicy {
  const policy = value ?? 'host';
  if (policy !== 'host' && policy !== 'confirm') {
    throw new MailMcpError('VALIDATION_ERROR', `Invalid --policy value: ${policy}`, {
      hint: 'Use host or confirm.',
    });
  }
  return policy;
}

function endpointFromFlags(
  args: Args,
  kind: 'imap' | 'smtp',
  discovered: EndpointConfig | undefined,
  defaultSecurity: TransportSecurity,
): EndpointConfig | undefined {
  const hostFlag = flagString(args, `${kind}-host`);
  const portFlag = flagString(args, `${kind}-port`);
  const securityFlag = flagString(args, `${kind}-security`);
  if (!hostFlag && !portFlag && !securityFlag) return discovered;
  const host = hostFlag ?? discovered?.host;
  if (!host) {
    throw new MailMcpError('VALIDATION_ERROR', `--${kind}-host is required when endpoint fields are overridden.`);
  }
  const securityRaw = securityFlag ?? discovered?.security ?? defaultSecurity;
  if (securityRaw !== 'ssl' && securityRaw !== 'starttls') {
    throw new MailMcpError('VALIDATION_ERROR', `Invalid --${kind}-security value: ${String(securityRaw)}`, {
      hint: 'Use ssl or starttls.',
    });
  }
  const security: TransportSecurity = securityRaw;
  let port: number;
  if (portFlag !== undefined) {
    port = Number(portFlag);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new MailMcpError('VALIDATION_ERROR', `Invalid --${kind}-port value: ${portFlag}`);
    }
  } else if (discovered && discovered.host === host && discovered.security === security) {
    port = discovered.port;
  } else {
    port = kind === 'imap' ? (security === 'ssl' ? 993 : 143) : security === 'ssl' ? 465 : 587;
  }
  return { host, port, security };
}

async function cmdMcp(): Promise<void> {
  const runtime = createRuntime();
  const server = createMailMcpServer(runtime.service);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  const shutdown = async () => {
    try {
      await server.close();
    } catch {
      // best-effort shutdown
    }
    runtime.store.close();
    process.exit(0);
  };
  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
}

async function cmdUi(args: Args): Promise<void> {
  const portRaw = flagString(args, 'port');
  let port: number | undefined;
  if (portRaw !== undefined) {
    const parsed = Number(portRaw);
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
      throw new MailMcpError('VALIDATION_ERROR', `Invalid --port value: ${portRaw}`, {
        hint: 'Use a port between 0 and 65535, or 0 for an OS-assigned port.',
      });
    }
    port = parsed;
  }
  const runtime = createRuntime();
  let handle: Awaited<ReturnType<typeof startUiServer>>;
  try {
    handle = await startUiServer({
      runtime,
      ...(port !== undefined ? { port } : {}),
      openBrowser: !hasFlag(args, 'no-browser'),
      onReady: (url) => {
        process.stdout.write(`Mail MCP configuration UI is running:\n${url}\n`);
        process.stdout.write('Only reachable from this machine (127.0.0.1). Do not share the link: it grants local configuration access.\n');
        process.stdout.write('Press Ctrl+C to stop.\n');
      },
    });
  } catch (error) {
    runtime.store.close();
    throw error;
  }
  const shutdown = async () => {
    try {
      await handle.close();
    } catch {
      // best-effort shutdown
    }
    try {
      runtime.store.close();
    } catch {
      // best-effort shutdown
    }
    process.exit(0);
  };
  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
}

function cmdPresets(args: Args): void {
  if (hasFlag(args, 'json')) {
    printJson(PROVIDER_PRESETS);
    return;
  }
  for (const preset of PROVIDER_PRESETS) {
    const endpoints =
      preset.imap && preset.smtp
        ? `IMAP ${preset.imap.host}:${preset.imap.port} (${preset.imap.security}) | SMTP ${preset.smtp.host}:${preset.smtp.port} (${preset.smtp.security})`
        : preset.deriveHostsFromDomain
          ? 'IMAP/SMTP hostnames derived from the email domain (candidates are probed manually)'
          : preset.provider === 'imap'
            ? 'manual IMAP/SMTP hosts required'
            : 'hosts discovered from the mailbox domain';
    process.stdout.write(`${preset.id.padEnd(16)} ${preset.auth.padEnd(8)} ${preset.provider.toUpperCase()}  ${preset.label}\n`);
    process.stdout.write(`  ${endpoints}\n`);
    process.stdout.write(`  ${preset.notes}\n`);
  }
}

async function cmdDiscover(args: Args): Promise<void> {
  const email = args.positionals[0];
  if (!email) throw new MailMcpError('VALIDATION_ERROR', 'Usage: mail-mcp discover <email> [--preset <id>] [--no-mx]');
  const presetId = flagString(args, 'preset');
  const result = await discoverMailbox(email, {
    ...(presetId ? { presetId } : {}),
    skipMx: hasFlag(args, 'no-mx'),
  });
  printJson(result);
}

async function cmdOauth(argv: string[]): Promise<void> {
  const sub = argv[0];
  if (sub !== 'configure') {
    throw new MailMcpError('VALIDATION_ERROR', 'Usage: mail-mcp oauth configure google|microsoft --client-id <id>', {
      hint: 'Run `mail-mcp --help` for details.',
    });
  }
  const args = parseArgs(argv.slice(1));
  const provider = args.positionals[0];
  if (provider !== 'google' && provider !== 'microsoft') {
    throw new MailMcpError('VALIDATION_ERROR', 'Specify google or microsoft.');
  }
  const clientId = flagString(args, 'client-id');
  if (!clientId) throw new MailMcpError('VALIDATION_ERROR', '--client-id is required.');
  const paths = getAppPaths();
  ensureAppDirs(paths);
  const config = new ConfigStore(paths.configFile);
  const credentials = new KeyringCredentialStore();
  const secretFromStdin = hasFlag(args, 'client-secret-stdin');

  if (provider === 'google') {
    if (secretFromStdin) {
      const secret = await readSecret('', true);
      await credentials.set(oauthClientSecretKey('google'), secret);
    }
    config.setOAuthClient('google', { clientId });
    printJson({
      status: 'configured',
      provider: 'google',
      client_id: clientId,
      redirect_uri: defaultRedirectUri('google'),
      client_secret_saved: secretFromStdin ? true : (await credentials.get(oauthClientSecretKey('google'))) !== null,
    });
    return;
  }

  const tenantFlag = flagString(args, 'tenant');
  const redirectFlag = flagString(args, 'redirect-uri');
  if (redirectFlag !== undefined) {
    let parsed: URL;
    try {
      parsed = new URL(redirectFlag);
    } catch {
      throw new MailMcpError('VALIDATION_ERROR', `Invalid --redirect-uri: ${redirectFlag}`);
    }
    if (parsed.hostname !== 'localhost' && parsed.hostname !== '127.0.0.1') {
      throw new MailMcpError('VALIDATION_ERROR', '--redirect-uri must be a loopback URL (localhost or 127.0.0.1).');
    }
  }
  const existing = config.load().oauthClients.microsoft;
  const tenant = tenantFlag ?? existing?.tenant;
  const redirectUri = redirectFlag ?? existing?.redirectUri;
  config.setOAuthClient('microsoft', {
    clientId,
    ...(tenant ? { tenant } : {}),
    ...(redirectUri ? { redirectUri } : {}),
  });
  if (secretFromStdin) {
    const secret = await readSecret('', true);
    await credentials.set(oauthClientSecretKey('microsoft'), secret);
  }
  printJson({
    status: 'configured',
    provider: 'microsoft',
    client_id: clientId,
    tenant: tenant ?? 'common',
    redirect_uri: redirectUri ?? defaultRedirectUri('microsoft'),
    client_secret_saved: secretFromStdin ? true : (await credentials.get(oauthClientSecretKey('microsoft'))) !== null,
  });
}

async function accountAdd(args: Args): Promise<void> {
  const email = args.positionals[0];
  if (!email || !email.includes('@')) {
    throw new MailMcpError('VALIDATION_ERROR', 'Usage: mail-mcp account add <email> [options]');
  }
  const policy = parsePolicy(flagString(args, 'policy'));
  const presetId = flagString(args, 'preset');
  const discovery = await discoverMailbox(email, presetId ? { presetId } : {});
  const paths = getAppPaths();
  ensureAppDirs(paths);
  const config = new ConfigStore(paths.configFile);
  const credentials = new KeyringCredentialStore();
  const displayName = flagString(args, 'display-name');
  const id = generateAccountId();
  const now = new Date().toISOString();

  if (discovery.auth === 'oauth') {
    const appConfig = config.load();
    if (discovery.provider === 'gmail' && !appConfig.oauthClients.google?.clientId) {
      throw new MailMcpError('CONFIG_ERROR', 'Google OAuth client is not configured yet.', {
        hint: 'Run `mail-mcp oauth configure google --client-id <id> [--client-secret-stdin]` first.',
      });
    }
    if (discovery.provider === 'graph' && !appConfig.oauthClients.microsoft?.clientId) {
      throw new MailMcpError('CONFIG_ERROR', 'Microsoft OAuth client is not configured yet.', {
        hint: 'Run `mail-mcp oauth configure microsoft --client-id <id> [--tenant <tenant>] [--client-secret-stdin]` first.',
      });
    }
    const tenant = discovery.provider === 'graph' ? appConfig.oauthClients.microsoft?.tenant ?? 'common' : undefined;
    const account: AccountConfig = {
      id,
      provider: discovery.provider,
      preset: discovery.presetId,
      email: discovery.email,
      ...(displayName ? { displayName } : {}),
      sendPolicy: policy,
      ...(tenant ? { tenant } : {}),
      credentialRef: accountCredentialKey(id),
      createdAt: now,
    };
    config.addAccount(account);
    printJson({
      status: 'account_added',
      account: publicAccount(account, account.id === config.load().defaultAccountId),
      next_step: `mail-mcp account login ${id}`,
    });
    return;
  }

  const imap = endpointFromFlags(args, 'imap', discovery.imap, 'ssl');
  const smtp = endpointFromFlags(args, 'smtp', discovery.smtp, 'ssl');
  if (!imap || !smtp) {
    const candidateHint = discovery.candidates
      ? ` Candidate hosts: IMAP ${discovery.candidates.imap.map((e) => e.host).join(', ')}; SMTP ${discovery.candidates.smtp.map((e) => e.host).join(', ')}.`
      : '';
    throw new MailMcpError('CONFIG_ERROR', `IMAP/SMTP servers could not be determined automatically for ${discovery.email}.`, {
      hint: `Re-run with --preset <id> or pass --imap-host/--smtp-host (and optional ports/security).${candidateHint}`,
    });
  }
  const username = flagString(args, 'username') ?? discovery.email;
  const password = await readSecret('Password / authorization code (input hidden): ', hasFlag(args, 'password-stdin'));
  const account: AccountConfig = {
    id,
    provider: 'imap',
    preset: discovery.presetId,
    email: discovery.email,
    ...(displayName ? { displayName } : {}),
    sendPolicy: policy,
    username,
    imap,
    smtp,
    credentialRef: accountCredentialKey(id),
    createdAt: now,
  };
  await credentials.set(account.credentialRef, JSON.stringify({ type: 'password', password }));
  try {
    await new ImapSmtpAdapter(credentials).verify(account);
  } catch (error) {
    await credentials.delete(account.credentialRef).catch(() => undefined);
    throw error;
  }
  config.addAccount(account);
  printJson({ status: 'connected', account: publicAccount(account, account.id === config.load().defaultAccountId) });
}

async function accountLogin(args: Args): Promise<void> {
  const id = args.positionals[0];
  if (!id) throw new MailMcpError('VALIDATION_ERROR', 'Usage: mail-mcp account login <account_id>');
  const paths = getAppPaths();
  ensureAppDirs(paths);
  const config = new ConfigStore(paths.configFile);
  const credentials = new KeyringCredentialStore();
  const account = config.getAccount(id);
  if (account.provider === 'imap') {
    throw new MailMcpError('CONFIG_ERROR', 'account login is only for OAuth mailboxes (Gmail / Outlook).', {
      hint: `To change the password/authorization code for an IMAP account, remove it and add it again.`,
    });
  }
  const provider: OAuthProvider = account.provider === 'gmail' ? 'google' : 'microsoft';
  const clientSecret = await credentials.get(oauthClientSecretKey(provider));
  const settings = resolveOAuthSettings(config.load(), provider, {
    clientSecret,
    ...(account.tenant ? { tenantOverride: account.tenant } : {}),
  });
  process.stderr.write('Complete the authorization in your browser on this machine. Do not paste authorization codes into chat.\n');
  const login = await loopbackLogin(provider, settings, {
    openBrowser: !hasFlag(args, 'no-browser'),
    onAuthUrl: (url) => {
      process.stderr.write(`If the browser does not open automatically, open this URL locally:\n${url}\n`);
    },
  });
  const identity = await fetchOAuthIdentity(provider, login.tokens.access_token);
  if (identity.email.toLowerCase() !== account.email.toLowerCase()) {
    throw new MailMcpError(
      'VALIDATION_ERROR',
      `Authorized mailbox (${identity.email}) does not match the configured account (${account.email}). The credential was not saved.`,
    );
  }
  const stored = buildStoredOAuthCredential(provider, login.tokens);
  await credentials.set(account.credentialRef, JSON.stringify(stored));
  config.upsertAccount({
    ...account,
    ...(identity.displayName ? { displayName: identity.displayName } : {}),
    updatedAt: new Date().toISOString(),
  });
  const runtime = createRuntime(paths);
  try {
    await runtime.service.verifyAccount(account.id);
  } finally {
    runtime.store.close();
  }
  printJson({
    status: 'authorized',
    account_id: account.id,
    email: account.email,
    provider: account.provider,
    ...(identity.displayName ? { display_name: identity.displayName } : {}),
  });
}

function accountList(args: Args): void {
  const config = new ConfigStore(getAppPaths().configFile);
  const cfg = config.load();
  const accounts = cfg.accounts.map((account) => publicAccount(account, account.id === cfg.defaultAccountId));
  if (hasFlag(args, 'json')) {
    printJson({ default_account_id: cfg.defaultAccountId ?? null, accounts });
    return;
  }
  if (accounts.length === 0) {
    process.stdout.write('No accounts configured. Run `mail-mcp account add <email>`.\n');
    return;
  }
  const header = ['ID', 'EMAIL', 'PROVIDER', 'POLICY', 'DEFAULT', 'PRESET'];
  const rows = cfg.accounts.map((account) => [
    account.id,
    account.email,
    account.provider,
    account.sendPolicy,
    account.id === cfg.defaultAccountId ? '*' : '',
    account.preset ?? '',
  ]);
  const widths = header.map((title, index) => Math.max(title.length, ...rows.map((row) => (row[index] ?? '').length)));
  const render = (cells: string[]) => cells.map((cell, index) => cell.padEnd(widths[index]!)).join('  ').trimEnd();
  process.stdout.write(`${render(header)}\n`);
  for (const row of rows) process.stdout.write(`${render(row)}\n`);
}

async function accountRemove(args: Args): Promise<void> {
  const id = args.positionals[0];
  if (!id) throw new MailMcpError('VALIDATION_ERROR', 'Usage: mail-mcp account remove <account_id>');
  const paths = getAppPaths();
  ensureAppDirs(paths);
  const config = new ConfigStore(paths.configFile);
  const credentials = new KeyringCredentialStore();
  const { account, config: next } = config.removeAccount(id);
  let credentialDeleted = false;
  try {
    credentialDeleted = await credentials.delete(account.credentialRef);
  } catch {
    credentialDeleted = false;
  }
  printJson({
    status: 'removed',
    account_id: account.id,
    email: account.email,
    credential_deleted: credentialDeleted,
    default_account_id: next.defaultAccountId ?? null,
  });
}

async function accountDefault(args: Args): Promise<void> {
  const id = args.positionals[0];
  if (!id) throw new MailMcpError('VALIDATION_ERROR', 'Usage: mail-mcp account default <account_id>');
  const config = new ConfigStore(getAppPaths().configFile);
  config.setDefault(id);
  printJson({ status: 'ok', default_account_id: id });
}

async function accountPolicy(args: Args): Promise<void> {
  const id = args.positionals[0];
  const policy = args.positionals[1];
  if (!id || (policy !== 'host' && policy !== 'confirm')) {
    throw new MailMcpError('VALIDATION_ERROR', 'Usage: mail-mcp account policy <account_id> host|confirm');
  }
  const config = new ConfigStore(getAppPaths().configFile);
  config.setPolicy(id, policy);
  printJson({ status: 'ok', account_id: id, send_policy: policy });
}

async function accountTest(args: Args): Promise<void> {
  const id = args.positionals[0];
  if (!id) throw new MailMcpError('VALIDATION_ERROR', 'Usage: mail-mcp account test <account_id>');
  const runtime = createRuntime();
  try {
    await runtime.service.verifyAccount(id);
    printJson({ status: 'ok', account_id: id });
  } finally {
    runtime.store.close();
  }
}

async function cmdAccount(argv: string[]): Promise<void> {
  const sub = argv[0];
  const rest = parseArgs(argv.slice(1));
  switch (sub) {
    case 'add':
      return accountAdd(rest);
    case 'login':
      return accountLogin(rest);
    case 'list':
      return accountList(rest);
    case 'remove':
      return accountRemove(rest);
    case 'default':
      return accountDefault(rest);
    case 'policy':
      return accountPolicy(rest);
    case 'test':
      return accountTest(rest);
    default:
      throw new MailMcpError('VALIDATION_ERROR', `Unknown account subcommand: ${String(sub)}`, {
        hint: 'Run `mail-mcp --help` for usage.',
      });
  }
}

async function cmdAttachment(argv: string[]): Promise<void> {
  const sub = argv[0];
  if (sub !== 'stage') {
    throw new MailMcpError('VALIDATION_ERROR', 'Usage: mail-mcp attachment stage <file>');
  }
  const args = parseArgs(argv.slice(1));
  const file = args.positionals[0];
  if (!file) throw new MailMcpError('VALIDATION_ERROR', 'Usage: mail-mcp attachment stage <file>');
  const runtime = createRuntime();
  try {
    const staged = await runtime.service.stageAttachment(file);
    printJson(staged);
  } finally {
    runtime.store.close();
  }
}

function cmdAudit(args: Args): void {
  const paths = getAppPaths();
  ensureAppDirs(paths);
  const limitRaw = flagString(args, 'limit');
  const limit = limitRaw === undefined ? 50 : Number(limitRaw);
  if (!Number.isInteger(limit) || limit < 1) {
    throw new MailMcpError('VALIDATION_ERROR', `Invalid --limit value: ${String(limitRaw)}`);
  }
  const store = new MailStore(paths.dbFile);
  try {
    printJson(store.listAudit(limit));
  } finally {
    store.close();
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const command = argv[0];
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    process.stdout.write(HELP);
    return;
  }
  if (command === '--version' || command === '-v') {
    process.stdout.write(`${VERSION}\n`);
    return;
  }
  const rest = argv.slice(1);
  if (rest.includes('--help') || rest.includes('-h')) {
    process.stdout.write(HELP);
    return;
  }
  const args = parseArgs(rest);
  switch (command) {
    case 'mcp':
      return cmdMcp();
    case 'ui':
      return cmdUi(args);
    case 'presets':
      return cmdPresets(args);
    case 'discover':
      return cmdDiscover(args);
    case 'oauth':
      return cmdOauth(rest);
    case 'account':
      return cmdAccount(rest);
    case 'attachment':
      return cmdAttachment(rest);
    case 'audit':
      return cmdAudit(args);
    default:
      throw new MailMcpError('VALIDATION_ERROR', `Unknown command: ${command}`, {
        hint: 'Run `mail-mcp --help`.',
      });
  }
}

main().catch((error) => {
  const shape = normalizeError(error);
  const text = shape.code === 'INTERNAL_ERROR' ? shape.message : `${shape.code}: ${shape.message}`;
  process.stderr.write(`Error: ${text}${shape.hint ? `\nHint: ${shape.hint}` : ''}\n`);
  process.exitCode = 1;
});
