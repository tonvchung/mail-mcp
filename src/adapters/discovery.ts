import { promises as dns } from 'node:dns';
import type { EndpointConfig, ProviderKind } from '../core/types.js';
import {
  deriveEndpointCandidates,
  detectPresetByDomain,
  getPreset,
  matchPresetByMx,
  type AuthKind,
  type ProviderPreset,
} from './presets.js';

export type MxResolver = (domain: string) => Promise<string[]>;

const defaultMxResolver: MxResolver = async (domain) => {
  const records = await dns.resolveMx(domain);
  return records.sort((a, b) => a.priority - b.priority).map((record) => record.exchange);
};

export interface DiscoveryResult {
  email: string;
  domain: string;
  presetId: string;
  provider: ProviderKind;
  auth: AuthKind;
  method: 'domain' | 'mx' | 'manual';
  mxHosts: string[];
  imap?: EndpointConfig;
  smtp?: EndpointConfig;
  candidates?: { imap: EndpointConfig[]; smtp: EndpointConfig[] };
  requiresManualHost: boolean;
  notes: string;
}

export interface DiscoverOptions {
  presetId?: string;
  resolveMx?: MxResolver;
  skipMx?: boolean;
}

export function resolveEndpoints(email: string, preset: ProviderPreset): Pick<DiscoveryResult, 'imap' | 'smtp' | 'candidates' | 'requiresManualHost'> {
  if (preset.imap && preset.smtp) {
    return { imap: preset.imap, smtp: preset.smtp, requiresManualHost: false };
  }
  if (preset.deriveHostsFromDomain) {
    const candidates = deriveEndpointCandidates(email);
    return {
      imap: candidates.imap[0],
      smtp: candidates.smtp[0],
      candidates,
      requiresManualHost: false,
    };
  }
  return { requiresManualHost: true };
}

export async function discoverMailbox(email: string, options: DiscoverOptions = {}): Promise<DiscoveryResult> {
  const normalized = email.trim().toLowerCase();
  const at = normalized.lastIndexOf('@');
  if (at <= 0 || at === normalized.length - 1) {
    throw new Error(`Invalid email address: ${email}`);
  }
  const domain = normalized.slice(at + 1);
  const requested = options.presetId ? getPreset(options.presetId) : undefined;
  if (options.presetId && !requested) {
    throw new Error(`Unknown preset: ${options.presetId}`);
  }

  let preset = requested ?? detectPresetByDomain(normalized);
  let method: DiscoveryResult['method'] = preset ? 'domain' : 'manual';
  let mxHosts: string[] = [];

  const shouldResolveMx = !preset && !options.skipMx;
  if (shouldResolveMx) {
    try {
      mxHosts = await (options.resolveMx ?? defaultMxResolver)(domain);
    } catch {
      mxHosts = [];
    }
    const byMx = matchPresetByMx(mxHosts);
    if (byMx) {
      preset = byMx;
      method = 'mx';
    }
  }

  const chosen = preset ?? getPreset('custom')!;
  return {
    email: normalized,
    domain,
    presetId: chosen.id,
    provider: chosen.provider,
    auth: chosen.auth,
    method: preset ? method : 'manual',
    mxHosts,
    ...resolveEndpoints(normalized, chosen),
    notes: chosen.notes,
  };
}
