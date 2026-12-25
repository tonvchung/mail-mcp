import { randomUUID } from 'node:crypto';
import { MailMcpError } from '../core/errors.js';
import { sanitizeHtml } from '../core/html.js';
import {
  appendQuotedReply,
  dedupeAddresses,
  emailDomain,
  ensureSubjectPrefix,
  parseUserAddressInput,
  quoteOriginalText,
} from '../core/text.js';
import type {
  AccountConfig,
  Address,
  ComposeInput,
  InlineAttachment,
  OutboundAttachment,
  PreparedOutbound,
  RawMessageDetail,
} from '../core/types.js';
import { assertAttachmentBudget } from './mime.js';

export interface PrepareContext {
  account: AccountConfig;
  input: ComposeInput;
  source: RawMessageDetail | null;
  originalAttachments: InlineAttachment[];
  maxAttachmentBytes: number;
  providerData?: Record<string, unknown>;
}

export function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function buildPreparedOutbound(ctx: PrepareContext): PreparedOutbound {
  const { account, input, source } = ctx;
  const self: Address = { email: account.email.toLowerCase(), ...(account.displayName ? { name: account.displayName } : {}) };
  const selfEmail = [self.email];

  if (input.mode !== 'new' && !source) {
    throw new MailMcpError('VALIDATION_ERROR', `source_message_id is required for mode "${input.mode}".`);
  }
  if (input.mode === 'new' && input.sourceRef) {
    throw new MailMcpError('VALIDATION_ERROR', 'source_message_id is only valid with reply, reply_all or forward.');
  }
  if (input.includeOriginalAttachments && input.mode !== 'forward') {
    throw new MailMcpError('VALIDATION_ERROR', 'include_original_attachments is only supported for mode "forward".');
  }
  if (!input.bodyText || !input.bodyText.trim()) {
    throw new MailMcpError('VALIDATION_ERROR', 'body_text is required.');
  }

  let to: Address[] = [];
  let cc: Address[] = [];
  let bcc: Address[] = [];
  let subject = '';
  let bodyText = input.bodyText;
  let bodyHtml = input.bodyHtml ? sanitizeHtml(input.bodyHtml) : undefined;

  if (input.mode === 'new') {
    to = parseUserAddressInput(input.to);
    cc = parseUserAddressInput(input.cc);
    bcc = parseUserAddressInput(input.bcc);
    subject = (input.subject ?? '').trim();
    if (to.length === 0 && cc.length === 0 && bcc.length === 0) {
      throw new MailMcpError('VALIDATION_ERROR', 'At least one recipient (to, cc or bcc) is required.');
    }
  } else {
    const src = source!;
    const quoted = quoteOriginalText({ bodyText: src.bodyText, from: src.from, date: src.date, subject: src.subject });
    bodyText = appendQuotedReply(input.bodyText, quoted);
    if (bodyHtml !== undefined) {
      bodyHtml = `${bodyHtml}<br><br><blockquote>${escapeHtml(quoted).replace(/\n/g, '<br>')}</blockquote>`;
    }
    const extraTo = parseUserAddressInput(input.to);
    const extraCc = parseUserAddressInput(input.cc);
    const extraBcc = parseUserAddressInput(input.bcc);
    if (input.mode === 'reply') {
      to = dedupeAddresses(src.from, selfEmail);
      if (to.length === 0) to = dedupeAddresses(src.to, selfEmail);
      cc = dedupeAddresses(extraCc, selfEmail);
      bcc = dedupeAddresses(extraBcc, selfEmail);
      subject = ensureSubjectPrefix(src.subject, 'Re:');
    } else if (input.mode === 'reply_all') {
      to = dedupeAddresses(src.from, selfEmail);
      if (to.length === 0) to = dedupeAddresses(src.to, selfEmail);
      const toEmails = to.map((addr) => addr.email);
      cc = dedupeAddresses([...src.to, ...(src.cc ?? []), ...extraCc], [...selfEmail, ...toEmails]);
      bcc = dedupeAddresses(extraBcc, selfEmail);
      subject = ensureSubjectPrefix(src.subject, 'Re:');
    } else {
      to = extraTo;
      if (to.length === 0 && extraCc.length === 0 && extraBcc.length === 0) {
        throw new MailMcpError('VALIDATION_ERROR', 'forward requires at least one recipient in to, cc or bcc.');
      }
      cc = dedupeAddresses(extraCc, selfEmail);
      bcc = dedupeAddresses(extraBcc, selfEmail);
      subject = ensureSubjectPrefix(src.subject, 'Fwd:');
    }
  }
  if (to.length === 0 && cc.length === 0 && bcc.length === 0) {
    throw new MailMcpError('VALIDATION_ERROR', 'At least one recipient (to, cc or bcc) is required.');
  }

  const fullAttachments: InlineAttachment[] = [...(input.inlineAttachments ?? []), ...(ctx.originalAttachments ?? [])];
  assertAttachmentBudget(fullAttachments, ctx.maxAttachmentBytes);
  const attachments: OutboundAttachment[] = fullAttachments.map((att) => ({
    filename: att.filename,
    contentType: att.contentType,
    size: att.size,
  }));

  const messageId = `<${randomUUID()}@${emailDomain(account.email) || 'mail-mcp.local'}>`;
  return {
    mode: input.mode,
    from: self,
    to,
    cc,
    bcc,
    subject,
    bodyText,
    ...(bodyHtml !== undefined ? { bodyHtml } : {}),
    attachments,
    providerData: {
      ...(ctx.providerData ?? {}),
      messageId,
      attachments: fullAttachments,
      ...(input.mode !== 'new' && source ? { sourceRef: source.ref, sourceMessageId: source.rfcMessageId, sourceReferences: source.references ?? [] } : {}),
    },
  };
}

export function preparedFullAttachments(prepared: PreparedOutbound): InlineAttachment[] {
  const raw = prepared.providerData?.attachments;
  if (!Array.isArray(raw)) return [];
  return raw as InlineAttachment[];
}

export function preparedMessageId(prepared: PreparedOutbound): string {
  const id = prepared.providerData?.messageId;
  if (typeof id === 'string' && id) return id;
  return `<${randomUUID()}@mail-mcp.local>`;
}
