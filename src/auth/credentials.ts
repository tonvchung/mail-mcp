import { Entry } from '@napi-rs/keyring';
import { MailMcpError } from '../core/errors.js';

export interface CredentialStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<boolean>;
}

export class InMemoryCredentialStore implements CredentialStore {
  private readonly values = new Map<string, string>();

  async get(key: string): Promise<string | null> {
    return this.values.get(key) ?? null;
  }

  async set(key: string, value: string): Promise<void> {
    this.values.set(key, value);
  }

  async delete(key: string): Promise<boolean> {
    return this.values.delete(key);
  }
}

/**
 * Stores every secret as its own OS keychain entry (Windows Credential Manager,
 * macOS Keychain, Linux Secret Service). There is deliberately no plaintext fallback.
 */
export class KeyringCredentialStore implements CredentialStore {
  constructor(private readonly service = 'mail-mcp') {}

  private entry(key: string): Entry {
    return new Entry(this.service, key);
  }

  async get(key: string): Promise<string | null> {
    try {
      return this.entry(key).getPassword();
    } catch (error) {
      const code = (error as { code?: string }).code;
      throw new MailMcpError('CREDENTIAL_ERROR', `Cannot read credential "${key}" from the OS keychain${code ? ` (${code})` : ''}.`, {
        hint: 'Unlock the OS keychain / Credential Manager and retry.',
      });
    }
  }

  async set(key: string, value: string): Promise<void> {
    try {
      this.entry(key).setPassword(value);
    } catch (error) {
      const code = (error as { code?: string }).code;
      throw new MailMcpError('CREDENTIAL_ERROR', `Cannot store credential "${key}" in the OS keychain${code ? ` (${code})` : ''}.`, {
        hint: 'Unlock the OS keychain / Credential Manager and retry.',
      });
    }
  }

  async delete(key: string): Promise<boolean> {
    try {
      return this.entry(key).deletePassword();
    } catch (error) {
      const code = (error as { code?: string }).code;
      throw new MailMcpError('CREDENTIAL_ERROR', `Cannot delete credential "${key}" from the OS keychain${code ? ` (${code})` : ''}.`);
    }
  }
}

export const accountCredentialKey = (accountId: string): string => `account:${accountId}`;
export const oauthClientSecretKey = (provider: 'google' | 'microsoft'): string => `oauth-client:${provider}`;
