import MailComposer from 'nodemailer/lib/mail-composer';
import { MailMcpError } from '../core/errors.js';
import { normalizeMessageIdHeader, formatAddress } from '../core/text.js';
import type { Address, InlineAttachment } from '../core/types.js';

export interface MimeEnvelope {
  from: Address;
  to: Address[];
  cc?: Address[];
  bcc?: Address[];
  subject: string;
  text: string;
  html?: string;
  attachments?: InlineAttachment[];
  messageId: string;
  inReplyTo?: string;
  references?: string[];
}

export function sumAttachmentBytes(attachments: InlineAttachment[]): number {
  return attachments.reduce((total, item) => total + item.size, 0);
}

export function assertAttachmentBudget(attachments: InlineAttachment[], maxBytes: number): void {
  if (attachments.length > 20) {
    throw new MailMcpError('VALIDATION_ERROR', 'Too many attachments (maximum 20).');
  }
  if (sumAttachmentBytes(attachments) > maxBytes) {
    throw new MailMcpError(
      'VALIDATION_ERROR',
      `Attachments exceed the ${Math.floor(maxBytes / (1024 * 1024))} MB limit for this provider.`,
      { hint: 'Send a download link or split the files into smaller messages.' },
    );
  }
}

export async function buildMime(message: MimeEnvelope, options: { keepBcc?: boolean } = {}): Promise<Buffer> {
  const references = (message.references ?? []).map((ref) => normalizeMessageIdHeader(ref)).filter((ref): ref is string => Boolean(ref));
  const mail: Record<string, unknown> = {
    from: { name: message.from.name, address: message.from.email },
    to: message.to.map((addr) => ({ name: addr.name, address: addr.email })),
    cc: (message.cc ?? []).map((addr) => ({ name: addr.name, address: addr.email })),
    bcc: (message.bcc ?? []).map((addr) => ({ name: addr.name, address: addr.email })),
    subject: message.subject,
    text: message.text,
    ...(message.html ? { html: message.html } : {}),
    messageId: normalizeMessageIdHeader(message.messageId),
    ...(message.inReplyTo ? { inReplyTo: normalizeMessageIdHeader(message.inReplyTo) } : {}),
    ...(references.length > 0 ? { references } : {}),
    attachments: (message.attachments ?? []).map((att) => ({
      filename: att.filename,
      contentType: att.contentType,
      content: Buffer.from(att.contentBase64, 'base64'),
    })),
    disableFileAccess: true,
    disableUrlAccess: true,
  };
  try {
    const compiled = new MailComposer(mail as never).compile();
    if (options.keepBcc) compiled.keepBcc = true;
    return await compiled.build();
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new MailMcpError('VALIDATION_ERROR', `Cannot build MIME message: ${detail}`);
  }
}

export function describeEnvelope(from: Address, to: Address[], cc: Address[], bcc: Address[]): string {
  const parts = [`from ${formatAddress(from)}`, `to ${to.map(formatAddress).join(', ') || '(none)'}`];
  if (cc.length) parts.push(`cc ${cc.map(formatAddress).join(', ')}`);
  if (bcc.length) parts.push(`bcc ${bcc.map(formatAddress).join(', ')}`);
  return parts.join(' | ');
}
