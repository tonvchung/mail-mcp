import { simpleParser, type AddressObject, type ParsedMail } from 'mailparser';
import { MailMcpError } from '../core/errors.js';
import { normalizeMessageIdHeader, parseAddressList } from '../core/text.js';
import type { Address, InlineAttachment } from '../core/types.js';

export interface ParsedRawMime {
  subject: string;
  from: Address[];
  to: Address[];
  cc: Address[];
  bcc: Address[];
  text: string;
  html?: string;
  attachments: Array<InlineAttachment & { content: Buffer }>;
  messageId?: string;
  inReplyTo?: string;
  references: string[];
  headers: Record<string, string>;
}

function addressObjectToList(input: unknown): Address[] {
  const list = Array.isArray(input) ? input : [input];
  const out: Address[] = [];
  for (const item of list) {
    if (!item) continue;
    if (typeof item === 'string') {
      out.push(...parseAddressList(item));
      continue;
    }
    const obj = item as AddressObject;
    if (Array.isArray(obj.value)) {
      for (const entry of obj.value) {
        if (entry.address) {
          out.push({ ...(entry.name ? { name: entry.name } : {}), email: entry.address.trim().toLowerCase() });
        }
      }
    } else if (obj.text) {
      out.push(...parseAddressList(obj.text));
    }
  }
  return out;
}

function headerString(parsed: ParsedMail, name: string): string | undefined {
  const value = parsed.headers.get(name);
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') return value;
  if (typeof value === 'object' && 'text' in (value as object)) {
    const text = (value as { text?: string }).text;
    if (typeof text === 'string') return text;
  }
  return String(value);
}

export async function parseRawMime(raw: Buffer): Promise<ParsedRawMime> {
  let parsed: ParsedMail;
  try {
    parsed = await simpleParser(raw, { skipTextToHtml: true, skipImageLinks: true });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new MailMcpError('PROVIDER_UNAVAILABLE', `Cannot parse raw MIME message: ${detail}`);
  }
  const headers: Record<string, string> = {};
  for (const key of ['message-id', 'in-reply-to', 'references', 'date', 'subject', 'from', 'to', 'cc', 'bcc']) {
    const value = headerString(parsed, key);
    if (value) headers[key] = value;
  }
  const referencesHeader = headerString(parsed, 'references') ?? '';
  const references = (referencesHeader.match(/<[^>]+>/g) ?? []).map((item) => item.trim()).filter(Boolean);
  const attachments = parsed.attachments.map((att) => ({
    filename: att.filename || 'attachment.bin',
    contentType: att.contentType || 'application/octet-stream',
    size: att.size,
    content: att.content,
    contentBase64: att.content.toString('base64'),
  }));
  return {
    subject: parsed.subject ?? '',
    from: addressObjectToList(parsed.from),
    to: addressObjectToList(parsed.to),
    cc: addressObjectToList(parsed.cc),
    bcc: addressObjectToList(parsed.headers.get('bcc')),
    text: typeof parsed.text === 'string' ? parsed.text : '',
    ...(typeof parsed.html === 'string' && parsed.html ? { html: parsed.html } : {}),
    attachments,
    ...(normalizeMessageIdHeader(parsed.messageId) ? { messageId: normalizeMessageIdHeader(parsed.messageId)! } : {}),
    ...(normalizeMessageIdHeader(parsed.inReplyTo) ? { inReplyTo: normalizeMessageIdHeader(parsed.inReplyTo)! } : {}),
    references,
    headers,
  };
}
