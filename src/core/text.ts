import { createHash } from 'node:crypto';
import addressparser from 'nodemailer/lib/addressparser';
import libmime from 'libmime';
import { MailMcpError } from './errors.js';
import type { Address } from './types.js';

const EMAIL_RE = /^[^\s@<>()[\],;:"]+@[^\s@<>()[\],;:"]+\.[^\s@<>()[\],;:"]+$/;

export function decodeMimeWords(value: string | undefined | null): string {
  if (!value) return '';
  try {
    return libmime.decodeWords(String(value));
  } catch {
    return String(value);
  }
}

function flattenParsed(parsed: Array<{ name?: string; address?: string; group?: Array<{ name?: string; address?: string }> }>): Address[] {
  const out: Address[] = [];
  for (const item of parsed) {
    if (item.group) {
      for (const member of item.group) {
        if (member.address) out.push({ ...(member.name ? { name: member.name } : {}), email: member.address });
      }
    } else if (item.address) {
      out.push({ ...(item.name ? { name: item.name } : {}), email: item.address });
    }
  }
  return out;
}

export function parseAddressList(value: string | string[] | undefined): Address[] {
  if (!value) return [];
  const inputs = Array.isArray(value) ? value : [value];
  const addresses: Address[] = [];
  for (const raw of inputs) {
    if (!raw || !raw.trim()) continue;
    const parsed = addressparser(decodeMimeWords(raw), { flatten: true }) as Array<{ name?: string; address?: string }>;
    for (const item of parsed) {
      if (!item.address) continue;
      addresses.push({ ...(item.name ? { name: item.name } : {}), email: item.address.trim().toLowerCase() });
    }
  }
  return addresses;
}

export function parseUserAddressInput(values: string[] | undefined): Address[] {
  const result: Address[] = [];
  for (const value of values ?? []) {
    const parsed = parseAddressList(value);
    if (parsed.length !== 1) {
      throw new MailMcpError('VALIDATION_ERROR', `Invalid email address: ${value}`);
    }
    const addr = parsed[0]!;
    if (!EMAIL_RE.test(addr.email)) {
      throw new MailMcpError('VALIDATION_ERROR', `Invalid email address: ${value}`);
    }
    result.push(addr);
  }
  return dedupeAddresses(result);
}

export function dedupeAddresses(addresses: Address[], excludeEmails: string[] = []): Address[] {
  const exclude = new Set(excludeEmails.map((e) => e.trim().toLowerCase()));
  const seen = new Set<string>();
  const out: Address[] = [];
  for (const addr of addresses) {
    const email = addr.email.trim().toLowerCase();
    if (!email || exclude.has(email) || seen.has(email)) continue;
    seen.add(email);
    out.push({ ...(addr.name ? { name: addr.name } : {}), email });
  }
  return out;
}

export function formatAddress(address: Address): string {
  if (!address.name) return address.email;
  const name = address.name.replace(/["\\\r\n]/g, '').trim();
  return name ? `"${name}" <${address.email}>` : address.email;
}

export function formatAddressList(addresses: Address[]): string {
  return addresses.map(formatAddress).join(', ');
}

export function emailDomain(email: string): string {
  const idx = email.lastIndexOf('@');
  return idx >= 0 ? email.slice(idx + 1).trim().toLowerCase() : '';
}

export function ensureSubjectPrefix(subject: string, prefix: 'Re:' | 'Fwd:'): string {
  const base = subject.trim();
  const re = prefix === 'Re:' ? /^(re|回复)\s*[:：]/i : /^(fwd?|转发)\s*[:：]/i;
  return re.test(base) ? base : `${prefix} ${base}`.trim();
}

export function quoteOriginalText(input: { bodyText: string; from: Address[]; date: string; subject?: string }): string {
  const from = input.from[0] ? formatAddress(input.from[0]) : 'unknown sender';
  const attribution = `On ${input.date}, ${from} wrote:`;
  const lines = input.bodyText
    .slice(0, 20000)
    .split(/\r?\n/)
    .map((line) => `> ${line}`)
    .join('\n');
  return `\n\n${attribution}\n${lines}`;
}

export function appendQuotedReply(bodyText: string, quoted: string): string {
  return `${bodyText.trimEnd()}${quoted}`;
}

export function htmlToPlainTextBasic(html: string): string {
  return html
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function truncateText(text: string, offset: number, maxChars: number): { text: string; truncated: boolean; nextOffset?: number } {
  const start = Math.max(0, offset);
  const end = start + maxChars;
  const slice = text.slice(start, end);
  if (end < text.length) return { text: slice, truncated: true, nextOffset: end };
  return { text: slice, truncated: start > 0 || end < text.length };
}

export function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

export function parseDateOrThrow(value: string, field: string): Date {
  const ts = Date.parse(value);
  if (!Number.isFinite(ts)) {
    throw new MailMcpError('VALIDATION_ERROR', `${field} must be a valid date, got: ${value}`);
  }
  return new Date(ts);
}

export function sanitizeFilename(name: string): string {
  const cleaned = name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/^\.+/, '').trim();
  return (cleaned || 'attachment.bin').slice(0, 180);
}

export function normalizeMessageIdHeader(value: string | undefined | null): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.startsWith('<') ? trimmed : `<${trimmed}>`;
}

export function bodyPreview(text: string, maxChars = 400): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > maxChars ? `${clean.slice(0, maxChars)}...` : clean;
}
