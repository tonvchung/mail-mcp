import type { EndpointConfig, ProviderKind } from '../core/types.js';

export type AuthKind = 'oauth' | 'password';

export interface ProviderPreset {
  id: string;
  label: string;
  provider: ProviderKind;
  auth: AuthKind;
  domains?: string[];
  mxPatterns?: string[];
  imap?: EndpointConfig;
  smtp?: EndpointConfig;
  deriveHostsFromDomain?: boolean;
  sendImapId?: boolean;
  notes: string;
}

const SSL = (host: string, port = 993): EndpointConfig => ({ host, port, security: 'ssl' });
const SMTP_SSL = (host: string, port = 465): EndpointConfig => ({ host, port, security: 'ssl' });

export const PROVIDER_PRESETS: ProviderPreset[] = [
  {
    id: 'gmail',
    label: 'Gmail / Google Workspace',
    provider: 'gmail',
    auth: 'oauth',
    domains: ['gmail.com', 'googlemail.com'],
    mxPatterns: ['google.com', 'googlemail.com'],
    notes: 'Gmail API + OAuth 2.0. Workspace custom domains are recognized by MX; select gmail manually if detection misses.',
  },
  {
    id: 'outlook',
    label: 'Outlook.com / Microsoft 365',
    provider: 'graph',
    auth: 'oauth',
    domains: ['outlook.com', 'hotmail.com', 'live.com', 'msn.com'],
    mxPatterns: ['mail.protection.outlook.com'],
    notes: 'Microsoft Graph + OAuth 2.0. Microsoft 365 tenants may require admin consent.',
  },
  {
    id: 'qq',
    label: 'QQ 邮箱',
    provider: 'imap',
    auth: 'password',
    domains: ['qq.com', 'foxmail.com'],
    imap: SSL('imap.qq.com'),
    smtp: SMTP_SSL('smtp.qq.com'),
    sendImapId: true,
    notes: 'Use a QQ Mail authorization code (授权码), not the account password.',
  },
  {
    id: '163',
    label: '网易 163 邮箱',
    provider: 'imap',
    auth: 'password',
    domains: ['163.com'],
    imap: SSL('imap.163.com'),
    smtp: SMTP_SSL('smtp.163.com'),
    sendImapId: true,
    notes: 'Use the client authorization code (授权码). IMAP ID is sent after login (required by 163/126).',
  },
  {
    id: '126',
    label: '网易 126 邮箱',
    provider: 'imap',
    auth: 'password',
    domains: ['126.com'],
    imap: SSL('imap.126.com'),
    smtp: SMTP_SSL('smtp.126.com'),
    sendImapId: true,
    notes: 'Use the client authorization code (授权码). IMAP ID is sent after login.',
  },
  {
    id: 'yeah',
    label: '网易 yeah.net 邮箱',
    provider: 'imap',
    auth: 'password',
    domains: ['yeah.net'],
    imap: SSL('imap.yeah.net'),
    smtp: SMTP_SSL('smtp.yeah.net'),
    sendImapId: true,
    notes: 'Use the client authorization code (授权码). IMAP ID is sent after login.',
  },
  {
    id: 'tencent-exmail',
    label: '腾讯企业邮',
    provider: 'imap',
    auth: 'password',
    mxPatterns: ['exmail.qq.com', 'mxbiz1.qq.com', 'mxbiz2.qq.com', 'mxbiz.qq.com'],
    imap: SSL('imap.exmail.qq.com'),
    smtp: SMTP_SSL('smtp.exmail.qq.com'),
    sendImapId: true,
    notes: 'Use the client-specific password (客户端专用密码). IMAP/SMTP must be enabled by the tenant.',
  },
  {
    id: 'aliyun-exmail',
    label: '阿里企业邮',
    provider: 'imap',
    auth: 'password',
    mxPatterns: ['qiye.aliyun.com', 'aliyun.com'],
    imap: SSL('imap.qiye.aliyun.com'),
    smtp: SMTP_SSL('smtp.qiye.aliyun.com'),
    sendImapId: true,
    notes: 'Use the client-specific password according to your tenant policy.',
  },
  {
    id: 'netease-exmail',
    label: '网易企业邮',
    provider: 'imap',
    auth: 'password',
    mxPatterns: ['qiye.163.com', 'mxmail.netease.com', 'netease.com'],
    imap: SSL('imap.qiye.163.com'),
    smtp: SMTP_SSL('smtp.qiye.163.com'),
    sendImapId: true,
    notes: 'Use the client-specific password (客户端专用密码).',
  },
  {
    id: 'coremail',
    label: 'Coremail 企业邮',
    provider: 'imap',
    auth: 'password',
    mxPatterns: ['coremail.cn', 'coremail.com'],
    deriveHostsFromDomain: true,
    sendImapId: true,
    notes: 'Hostnames depend on deployment; imap.<domain>/smtp.<domain> and mail.<domain> are probed and must pass TLS verification.',
  },
  {
    id: 'custom',
    label: '自定义 IMAP/SMTP',
    provider: 'imap',
    auth: 'password',
    notes: 'Manually enter IMAP/SMTP hosts. TLS is mandatory.',
  },
];

export function getPreset(id: string): ProviderPreset | undefined {
  return PROVIDER_PRESETS.find((preset) => preset.id === id);
}

export function detectPresetByDomain(email: string): ProviderPreset | undefined {
  const domain = email.split('@')[1]?.trim().toLowerCase();
  if (!domain) return undefined;
  return PROVIDER_PRESETS.find((preset) => preset.domains?.includes(domain));
}

export function matchPresetByMx(mxHosts: string[]): ProviderPreset | undefined {
  const hosts = mxHosts.map((host) => host.trim().toLowerCase().replace(/\.$/, ''));
  let best: { preset: ProviderPreset; score: number } | undefined;
  for (const preset of PROVIDER_PRESETS) {
    for (const pattern of preset.mxPatterns ?? []) {
      const normalized = pattern.toLowerCase();
      for (const host of hosts) {
        const matched = host === normalized || host.endsWith(`.${normalized}`);
        if (matched) {
          const score = normalized.length;
          if (!best || score > best.score) best = { preset, score };
        }
      }
    }
  }
  return best?.preset;
}

export function deriveEndpointCandidates(email: string): { imap: EndpointConfig[]; smtp: EndpointConfig[] } {
  const domain = email.split('@')[1]?.trim().toLowerCase() ?? '';
  const base = domain.replace(/^mail\./, '').replace(/^www\./, '');
  return {
    imap: [SSL(`imap.${base}`), SSL(`mail.${base}`)],
    smtp: [SMTP_SSL(`smtp.${base}`), SMTP_SSL(`mail.${base}`)],
  };
}
