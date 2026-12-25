import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { MailMcpError } from './errors.js';
import type { AccountConfig, AppConfig, SendPolicy } from './types.js';

export const defaultConfig = (): AppConfig => ({
  version: 1,
  accounts: [],
  oauthClients: {},
});

const EndpointSchema = z.object({
  host: z.string().min(1),
  port: z.number().int().min(1).max(65535),
  security: z.enum(['ssl', 'starttls']),
});

const AccountSchema = z
  .object({
    id: z.string().regex(/^acc_[a-z0-9_]+$/i),
    provider: z.enum(['gmail', 'graph', 'imap']),
    preset: z.string().optional(),
    email: z.string().email(),
    displayName: z.string().optional(),
    sendPolicy: z.enum(['host', 'confirm']),
    username: z.string().optional(),
    imap: EndpointSchema.optional(),
    smtp: EndpointSchema.optional(),
    tenant: z.string().optional(),
    credentialRef: z.string().min(1),
    createdAt: z.string(),
    updatedAt: z.string().optional(),
  })
  .superRefine((account, ctx) => {
    if (account.provider === 'imap') {
      if (!account.imap) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'imap endpoint is required for imap accounts' });
      if (!account.smtp) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'smtp endpoint is required for imap accounts' });
    }
  });

const ConfigSchema = z.object({
  version: z.literal(1),
  defaultAccountId: z.string().optional(),
  accounts: z.array(AccountSchema),
  oauthClients: z
    .object({
      google: z.object({ clientId: z.string().min(1) }).optional(),
      microsoft: z
        .object({
          clientId: z.string().min(1),
          tenant: z.string().min(1).optional(),
          redirectUri: z.string().url().optional(),
        })
        .optional(),
    })
    .default({}),
});

export function generateAccountId(): string {
  return `acc_${randomBytes(5).toString('hex')}`;
}

export class ConfigStore {
  constructor(private readonly filePath: string) {}

  load(): AppConfig {
    if (!fs.existsSync(this.filePath)) return defaultConfig();
    try {
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as unknown;
      return ConfigSchema.parse(raw) as AppConfig;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new MailMcpError('CONFIG_ERROR', `Cannot read config file ${this.filePath}: ${detail.split('\n')[0]}`, {
        hint: 'Fix or remove the malformed config file, then retry.',
      });
    }
  }

  save(config: AppConfig): void {
    const validated = ConfigSchema.parse(config) as AppConfig;
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(validated, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, this.filePath);
    try {
      fs.chmodSync(this.filePath, 0o600);
    } catch {
      // no-op on platforms without POSIX mode bits
    }
  }

  listAccounts(): AccountConfig[] {
    return this.load().accounts;
  }

  getAccount(accountId?: string): AccountConfig {
    const config = this.load();
    const id = accountId ?? config.defaultAccountId;
    if (!id) {
      if (config.accounts.length === 0) {
        throw new MailMcpError('CONFIG_ERROR', 'No mailbox account is configured yet.', {
          hint: 'Run `mail-mcp account add <email>` to connect a mailbox.',
        });
      }
      throw new MailMcpError('CONFIG_ERROR', 'No default mailbox account is set.', {
        hint: 'Run `mail-mcp account default <account_id>` or pass account_id explicitly.',
      });
    }
    const account = config.accounts.find((item) => item.id === id);
    if (!account) {
      throw new MailMcpError('NOT_FOUND', `Mailbox account not found: ${id}`);
    }
    return account;
  }

  addAccount(account: AccountConfig): AppConfig {
    const config = this.load();
    if (config.accounts.some((item) => item.id === account.id)) {
      throw new MailMcpError('CONFIG_ERROR', `Account id already exists: ${account.id}`);
    }
    if (config.accounts.some((item) => item.email.toLowerCase() === account.email.toLowerCase())) {
      throw new MailMcpError('CONFIG_ERROR', `Mailbox already connected: ${account.email}`, {
        hint: 'Remove the existing account first or re-run authorization for the same account.',
      });
    }
    config.accounts.push(account);
    if (!config.defaultAccountId) config.defaultAccountId = account.id;
    this.save(config);
    return config;
  }

  upsertAccount(account: AccountConfig): AppConfig {
    const config = this.load();
    const existingIndex = config.accounts.findIndex(
      (item) => item.id === account.id || item.email.toLowerCase() === account.email.toLowerCase(),
    );
    if (existingIndex >= 0) {
      const existing = config.accounts[existingIndex]!;
      config.accounts[existingIndex] = {
        ...account,
        id: existing.id,
        createdAt: existing.createdAt,
        updatedAt: new Date().toISOString(),
      };
    } else {
      config.accounts.push(account);
    }
    if (!config.defaultAccountId) config.defaultAccountId = config.accounts[0]?.id;
    this.save(config);
    return config;
  }

  removeAccount(accountId: string): { account: AccountConfig; config: AppConfig } {
    const config = this.load();
    const index = config.accounts.findIndex((item) => item.id === accountId);
    if (index < 0) throw new MailMcpError('NOT_FOUND', `Mailbox account not found: ${accountId}`);
    const [removed] = config.accounts.splice(index, 1);
    if (config.defaultAccountId === accountId) {
      config.defaultAccountId = config.accounts[0]?.id;
    }
    this.save(config);
    return { account: removed!, config };
  }

  setDefault(accountId: string): AppConfig {
    const config = this.load();
    if (!config.accounts.some((item) => item.id === accountId)) {
      throw new MailMcpError('NOT_FOUND', `Mailbox account not found: ${accountId}`);
    }
    config.defaultAccountId = accountId;
    this.save(config);
    return config;
  }

  setPolicy(accountId: string, policy: SendPolicy): AppConfig {
    const config = this.load();
    const account = config.accounts.find((item) => item.id === accountId);
    if (!account) throw new MailMcpError('NOT_FOUND', `Mailbox account not found: ${accountId}`);
    account.sendPolicy = policy;
    account.updatedAt = new Date().toISOString();
    this.save(config);
    return config;
  }

  setOAuthClient(provider: 'google' | 'microsoft', value: NonNullable<AppConfig['oauthClients']['google']> | NonNullable<AppConfig['oauthClients']['microsoft']>): AppConfig {
    const config = this.load();
    if (provider === 'google') {
      config.oauthClients.google = value as NonNullable<AppConfig['oauthClients']['google']>;
    } else {
      config.oauthClients.microsoft = value as NonNullable<AppConfig['oauthClients']['microsoft']>;
    }
    this.save(config);
    return config;
  }
}
