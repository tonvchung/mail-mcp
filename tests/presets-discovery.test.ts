import { describe, expect, it } from 'vitest';
import { detectPresetByDomain, getPreset, matchPresetByMx } from '../src/adapters/presets.js';
import { discoverMailbox } from '../src/adapters/discovery.js';

describe('provider presets', () => {
  it('detects common consumer domains', () => {
    expect(detectPresetByDomain('user@gmail.com')?.id).toBe('gmail');
    expect(detectPresetByDomain('user@outlook.com')?.id).toBe('outlook');
    expect(detectPresetByDomain('user@qq.com')?.id).toBe('qq');
    expect(detectPresetByDomain('user@163.com')?.id).toBe('163');
    expect(detectPresetByDomain('user@unknown-domain.example')).toBeUndefined();
  });

  it('matches MX records to enterprise presets', () => {
    expect(matchPresetByMx(['mxbiz1.qq.com', 'mxbiz2.qq.com'])?.id).toBe('tencent-exmail');
    expect(matchPresetByMx(['aspmx.l.google.com'])?.id).toBe('gmail');
    expect(matchPresetByMx(['corp-com.mail.protection.outlook.com'])?.id).toBe('outlook');
    expect(matchPresetByMx(['mx.qiye.aliyun.com'])?.id).toBe('aliyun-exmail');
  });
});

describe('discoverMailbox', () => {
  it('uses a preset directly for known consumer domains', async () => {
    const result = await discoverMailbox('User@QQ.com', { skipMx: true });
    expect(result.email).toBe('user@qq.com');
    expect(result.presetId).toBe('qq');
    expect(result.provider).toBe('imap');
    expect(result.auth).toBe('password');
    expect(result.method).toBe('domain');
    expect(result.imap).toEqual({ host: 'imap.qq.com', port: 993, security: 'ssl' });
    expect(result.smtp).toEqual({ host: 'smtp.qq.com', port: 465, security: 'ssl' });
  });

  it('detects enterprise mailboxes by MX lookup', async () => {
    const result = await discoverMailbox('employee@corp.example', {
      resolveMx: async () => ['mxbiz1.qq.com', 'mxbiz2.qq.com'],
    });
    expect(result.presetId).toBe('tencent-exmail');
    expect(result.method).toBe('mx');
    expect(result.mxHosts).toEqual(['mxbiz1.qq.com', 'mxbiz2.qq.com']);
    expect(result.imap?.host).toBe('imap.exmail.qq.com');
    expect(result.smtp?.host).toBe('smtp.exmail.qq.com');
  });

  it('honours an explicit preset override', async () => {
    const result = await discoverMailbox('someone@gmail.com', { presetId: 'gmail', skipMx: true });
    expect(result.provider).toBe('gmail');
    expect(result.auth).toBe('oauth');
    expect(result.presetId).toBe('gmail');
  });

  it('falls back to manual custom IMAP/SMTP when nothing matches', async () => {
    const result = await discoverMailbox('user@unknown-domain.example', {
      resolveMx: async () => ['mx.unknown-domain.example'],
    });
    expect(result.presetId).toBe('custom');
    expect(result.requiresManualHost).toBe(true);
    expect(result.imap).toBeUndefined();
    expect(result.smtp).toBeUndefined();
  });

  it('survives MX lookup failures', async () => {
    const result = await discoverMailbox('user@unknown-domain.example', {
      resolveMx: async () => {
        throw new Error('ENOTFOUND');
      },
    });
    expect(result.presetId).toBe('custom');
    expect(result.requiresManualHost).toBe(true);
  });

  it('provides candidate hosts for Coremail-style deployments', async () => {
    const result = await discoverMailbox('user@coremail-customer.example', { presetId: 'coremail', skipMx: true });
    expect(result.presetId).toBe('coremail');
    expect(result.requiresManualHost).toBe(false);
    expect(result.candidates?.imap.map((endpoint) => endpoint.host)).toEqual([
      'imap.coremail-customer.example',
      'mail.coremail-customer.example',
    ]);
    expect(getPreset('coremail')?.deriveHostsFromDomain).toBe(true);
  });

  it('rejects invalid email addresses', async () => {
    await expect(discoverMailbox('not-an-email')).rejects.toThrow(/Invalid email/);
  });
});
