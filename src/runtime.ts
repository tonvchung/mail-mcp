import { ensureAppDirs, getAppPaths, type AppPaths } from './core/appPaths.js';
import { ConfigStore } from './core/config.js';
import { MailService } from './core/service.js';
import { MailStore } from './core/store.js';
import type { AccountConfig, ProviderKind } from './core/types.js';
import type { MailAdapter } from './adapters/adapter.js';
import { GmailAdapter } from './adapters/gmail/GmailAdapter.js';
import { GraphAdapter } from './adapters/graph/GraphAdapter.js';
import { ImapSmtpAdapter } from './adapters/imap/ImapSmtpAdapter.js';
import { KeyringCredentialStore, type CredentialStore } from './auth/credentials.js';
import { OAuthTokenRouter } from './auth/oauth.js';

export const VERSION = '0.1.2';

export interface AppRuntime {
  paths: AppPaths;
  config: ConfigStore;
  store: MailStore;
  credentials: CredentialStore;
  adapters: Record<ProviderKind, MailAdapter>;
  service: MailService;
}

export function createRuntime(paths: AppPaths = getAppPaths()): AppRuntime {
  ensureAppDirs(paths);
  const config = new ConfigStore(paths.configFile);
  const store = new MailStore(paths.dbFile);
  const credentials = new KeyringCredentialStore();
  const tokens = new OAuthTokenRouter(config, credentials);
  const adapters: Record<ProviderKind, MailAdapter> = {
    gmail: new GmailAdapter(tokens),
    graph: new GraphAdapter(tokens),
    imap: new ImapSmtpAdapter(credentials),
  };
  const service = new MailService({ config, store, credentials, adapters, tempDir: paths.tempDir });
  return { paths, config, store, credentials, adapters, service };
}

export function publicAccount(account: AccountConfig, isDefault: boolean): Record<string, unknown> {
  return {
    id: account.id,
    email: account.email,
    ...(account.displayName ? { display_name: account.displayName } : {}),
    provider: account.provider,
    ...(account.preset ? { preset: account.preset } : {}),
    send_policy: account.sendPolicy,
    default: isDefault,
    ...(account.username ? { username: account.username } : {}),
    ...(account.imap ? { imap: account.imap } : {}),
    ...(account.smtp ? { smtp: account.smtp } : {}),
  };
}
