import { MailMcpError } from '../../core/errors.js';
import { decodeHtmlEntities, htmlToText, sanitizeHtml } from '../../core/html.js';
import { sha256Hex, normalizeMessageIdHeader, parseAddressList, truncateText } from '../../core/text.js';
import type {
  AccountConfig,
  AdapterCapabilities,
  AttachmentContent,
  ComposeInput,
  DraftInfo,
  FolderRole,
  InlineAttachment,
  OrganizeRequest,
  OrganizeResult,
  PreparedOutbound,
  RawAttachmentMeta,
  RawFolder,
  RawMessageDetail,
  RawMessageSummary,
  RawSearchResult,
  SearchQuery,
  SendReceipt,
} from '../../core/types.js';
import type { OAuthTokenSource } from '../../auth/oauth.js';
import type { BodyWindow, MailAdapter, RawThread } from '../adapter.js';
import { buildPreparedOutbound, preparedFullAttachments, preparedMessageId } from '../compose.js';
import { httpRequest, withForcedRefreshRetry, type HttpOptions } from '../http.js';
import { buildMime } from '../mime.js';
import { parseRawMime } from '../rawMessage.js';

const GMAIL_BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const DEFAULT_BODY_CHARS = 20_000;

interface GmailHeader {
  name?: string;
  value?: string;
}

interface GmailPart {
  partId?: string;
  mimeType?: string;
  filename?: string;
  headers?: GmailHeader[];
  body?: { attachmentId?: string; size?: number; data?: string };
  parts?: GmailPart[];
}

interface GmailMessage {
  id: string;
  threadId?: string;
  labelIds?: string[];
  snippet?: string;
  internalDate?: string;
  payload?: GmailPart;
}

interface GmailLabel {
  id: string;
  name: string;
  type?: string;
}

interface GmailDraft {
  id: string;
  message?: GmailMessage & { raw?: string };
}

interface GmailListResponse {
  messages?: Array<{ id: string; threadId?: string }>;
  nextPageToken?: string;
}

function headerOf(payload: GmailPart | undefined, name: string): string {
  const found = payload?.headers?.find((h) => h.name?.toLowerCase() === name.toLowerCase());
  return found?.value ?? '';
}

function collectBodies(part: GmailPart | undefined, acc: { text: string[]; html: string[] }): void {
  if (!part) return;
  if (part.body?.data) {
    const decoded = Buffer.from(part.body.data, 'base64url').toString('utf8');
    if (part.mimeType === 'text/plain') acc.text.push(decoded);
    else if (part.mimeType === 'text/html') acc.html.push(decoded);
  }
  for (const child of part.parts ?? []) collectBodies(child, acc);
}

function collectAttachments(part: GmailPart | undefined, messageId: string, acc: RawAttachmentMeta[]): void {
  if (!part) return;
  if (part.filename && part.body?.attachmentId) {
    acc.push({
      ref: JSON.stringify({ m: messageId, a: part.body.attachmentId, n: part.filename, t: part.mimeType ?? 'application/octet-stream' }),
      filename: part.filename,
      contentType: part.mimeType ?? 'application/octet-stream',
      size: part.body.size ?? 0,
    });
  }
  for (const child of part.parts ?? []) collectAttachments(child, messageId, acc);
}

function gmailDate(message: GmailMessage): string {
  if (message.internalDate && /^\d+$/.test(message.internalDate)) {
    const date = new Date(Number(message.internalDate));
    if (Number.isFinite(date.getTime())) return date.toISOString();
  }
  const dateHeader = headerOf(message.payload, 'Date');
  const parsed = Date.parse(dateHeader);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : new Date(0).toISOString();
}

function toSummary(message: GmailMessage): RawMessageSummary {
  const attachments: RawAttachmentMeta[] = [];
  collectAttachments(message.payload, message.id, attachments);
  const labelIds = message.labelIds ?? [];
  return {
    ref: message.id,
    threadRef: message.threadId ?? null,
    folderRef: labelIds.includes('INBOX') ? 'INBOX' : null,
    subject: headerOf(message.payload, 'Subject'),
    from: parseAddressHeader(headerOf(message.payload, 'From')),
    to: parseAddressHeader(headerOf(message.payload, 'To')),
    cc: parseAddressHeader(headerOf(message.payload, 'Cc')),
    date: gmailDate(message),
    snippet: decodeHtmlEntities(message.snippet ?? ''),
    unread: labelIds.includes('UNREAD'),
    flagged: labelIds.includes('STARRED'),
    draft: labelIds.includes('DRAFT'),
    answered: false,
    hasAttachments: attachments.length > 0,
    labels: labelIds,
  };
}

function parseAddressHeader(value: string) {
  return parseAddressList(value);
}

function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let index = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      const current = index++;
      results[current] = await fn(items[current]!);
    }
  });
  return Promise.all(workers).then(() => results);
}

const GMAIL_ROLE: Record<string, FolderRole> = {
  INBOX: 'inbox',
  SENT: 'sent',
  DRAFT: 'drafts',
  TRASH: 'trash',
  SPAM: 'spam',
};

export class GmailAdapter implements MailAdapter {
  readonly capabilities: AdapterCapabilities = {
    search: 'native',
    threads: 'native',
    labels: true,
    trash: 'native',
    archive: true,
    drafts: 'native',
    maxAttachmentBytes: MAX_ATTACHMENT_BYTES,
  };

  constructor(private readonly tokens: OAuthTokenSource) {}

  private async request<T>(
    account: AccountConfig,
    path: string,
    options: { method?: HttpOptions['method']; body?: unknown; deliverySensitive?: boolean } = {},
  ): Promise<T> {
    return withForcedRefreshRetry(
      (force) => this.tokens.getAccessToken(account, force),
      async (token) => {
        const response = await httpRequest(`${GMAIL_BASE}${path}`, {
          method: options.method ?? 'GET',
          token,
          providerLabel: 'Gmail',
          ...(options.deliverySensitive ? { deliverySensitive: true } : {}),
          ...(options.body !== undefined
            ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(options.body) }
            : {}),
        });
        return response.json<T>();
      },
    );
  }

  async verify(account: AccountConfig): Promise<void> {
    const profile = await this.request<{ emailAddress?: string }>(account, '/profile');
    if (!profile.emailAddress || profile.emailAddress.toLowerCase() !== account.email.toLowerCase()) {
      throw new MailMcpError('CONFIG_ERROR', 'Authorized Gmail account does not match the configured mailbox address.', {
        hint: 'Re-run `mail-mcp account login <account_id>`.',
      });
    }
  }

  async listFolders(account: AccountConfig): Promise<RawFolder[]> {
    const response = await this.request<{ labels?: GmailLabel[] }>(account, '/labels');
    return (response.labels ?? []).map((label) => ({
      ref: label.id,
      name: label.name,
      role: GMAIL_ROLE[label.id] ?? 'other',
    }));
  }

  private async fetchMessage(account: AccountConfig, id: string): Promise<GmailMessage> {
    return this.request<GmailMessage>(account, `/messages/${encodeURIComponent(id)}?format=full`);
  }

  async search(account: AccountConfig, query: SearchQuery): Promise<RawSearchResult> {
    const parts: string[] = [];
    const quote = (value: string) => `"${value.replace(/(["\\])/g, '\\$1')}"`;
    if (query.query?.trim()) parts.push(query.query.trim());
    if (query.from) parts.push(`from:${quote(query.from)}`);
    if (query.to) parts.push(`to:${quote(query.to)}`);
    if (query.subject) parts.push(`subject:${quote(query.subject)}`);
    const fmt = (iso: string) => {
      const date = new Date(iso);
      if (!Number.isFinite(date.getTime())) throw new MailMcpError('VALIDATION_ERROR', `Invalid date: ${iso}`);
      return `${date.getUTCFullYear()}/${String(date.getUTCMonth() + 1).padStart(2, '0')}/${String(date.getUTCDate()).padStart(2, '0')}`;
    };
    if (query.since) parts.push(`after:${fmt(query.since)}`);
    if (query.before) parts.push(`before:${fmt(query.before)}`);
    if (query.unread === true) parts.push('is:unread');
    if (query.unread === false) parts.push('is:read');
    if (query.flagged === true) parts.push('is:starred');
    if (query.hasAttachment === true) parts.push('has:attachment');
    if (query.label) parts.push(`label:${quote(query.label)}`);

    const params = new URLSearchParams();
    params.set('maxResults', String(Math.min(100, Math.max(1, query.limit))));
    if (parts.length) params.set('q', parts.join(' '));
    if (query.folderRef) params.set('labelIds', query.folderRef);
    if (query.cursor) params.set('pageToken', query.cursor);

    const listed = await this.request<GmailListResponse>(account, `/messages?${params.toString()}`);
    const ids = (listed.messages ?? []).map((item) => item.id);
    const full = await mapLimit(ids, 5, (id) => this.fetchMessage(account, id));
    let summaries = full.map(toSummary);
    if (query.hasAttachment === false) summaries = summaries.filter((item) => !item.hasAttachments);
    return {
      messages: summaries,
      ...(listed.nextPageToken ? { nextCursor: listed.nextPageToken } : {}),
    };
  }

  private toDetail(message: GmailMessage, window?: BodyWindow): RawMessageDetail {
    const summary = toSummary(message);
    const bodies = { text: [] as string[], html: [] as string[] };
    collectBodies(message.payload, bodies);
    const rawHtml = bodies.html.join('\n');
    const textSource = bodies.text.join('\n') || (rawHtml ? htmlToText(rawHtml) : '');
    const maxChars = Math.max(500, Math.min(100_000, window?.maxChars ?? DEFAULT_BODY_CHARS));
    const offset = Math.max(0, window?.offset ?? 0);
    const slice = truncateText(textSource, offset, maxChars);
    const attachments: RawAttachmentMeta[] = [];
    collectAttachments(message.payload, message.id, attachments);
    const referencesHeader = headerOf(message.payload, 'References');
    const references = (referencesHeader.match(/<[^>]+>/g) ?? []).map((item) => item.trim());
    const headers: Record<string, string> = {};
    for (const key of ['Subject', 'From', 'To', 'Cc', 'Date', 'Message-ID', 'In-Reply-To', 'References']) {
      const value = headerOf(message.payload, key);
      if (value) headers[key.toLowerCase()] = value;
    }
    const rfcMessageId = normalizeMessageIdHeader(headerOf(message.payload, 'Message-ID'));
    return {
      ...summary,
      bodyText: slice.text,
      ...(rawHtml ? { bodyHtml: sanitizeHtml(rawHtml) } : {}),
      ...(slice.truncated ? { bodyTruncated: true } : {}),
      ...(slice.nextOffset !== undefined ? { nextOffset: slice.nextOffset } : {}),
      attachments,
      headers,
      ...(rfcMessageId ? { rfcMessageId } : {}),
      ...(references.length ? { references } : {}),
    };
  }

  async getMessage(account: AccountConfig, ref: string, window?: BodyWindow): Promise<RawMessageDetail> {
    const message = await this.fetchMessage(account, ref);
    return this.toDetail(message, window);
  }

  async getThread(account: AccountConfig, ref: string, window?: BodyWindow): Promise<RawThread> {
    const thread = await this.request<{ id: string; messages?: GmailMessage[] }>(account, `/threads/${encodeURIComponent(ref)}?format=full`);
    const messages = (thread.messages ?? []).map((message) => this.toDetail(message, window));
    return {
      ref: thread.id,
      subject: messages[0]?.subject ?? '',
      messages,
    };
  }

  async getAttachment(account: AccountConfig, ref: string): Promise<AttachmentContent> {
    let parsed: { m?: string; a?: string; n?: string; t?: string };
    try {
      parsed = JSON.parse(ref) as typeof parsed;
    } catch {
      throw new MailMcpError('VALIDATION_ERROR', 'Malformed Gmail attachment reference.');
    }
    if (!parsed.m || !parsed.a) throw new MailMcpError('VALIDATION_ERROR', 'Malformed Gmail attachment reference.');
    const data = await this.request<{ size?: number; data?: string }>(
      account,
      `/messages/${encodeURIComponent(parsed.m)}/attachments/${encodeURIComponent(parsed.a)}`,
    );
    if (!data.data) throw new MailMcpError('NOT_FOUND', 'Attachment has no content.');
    const buffer = Buffer.from(data.data, 'base64url');
    return {
      filename: parsed.n || 'attachment.bin',
      contentType: parsed.t || 'application/octet-stream',
      size: buffer.length,
      data: buffer,
    };
  }

  async prepareOutbound(account: AccountConfig, input: ComposeInput): Promise<PreparedOutbound> {
    let source: RawMessageDetail | null = null;
    if (input.mode !== 'new') {
      if (!input.sourceRef) throw new MailMcpError('VALIDATION_ERROR', `source_message_id is required for mode "${input.mode}".`);
      source = await this.getMessage(account, input.sourceRef, { maxChars: 100_000 });
    }
    const originalAttachments: InlineAttachment[] = [];
    if (input.mode === 'forward' && input.includeOriginalAttachments && source) {
      for (const att of source.attachments) {
        const content = await this.getAttachment(account, att.ref);
        originalAttachments.push({
          filename: content.filename,
          contentType: content.contentType,
          size: content.size,
          contentBase64: content.data.toString('base64'),
        });
      }
    }
    const providerData: Record<string, unknown> = {};
    if (source) {
      if (source.threadRef) providerData.threadId = source.threadRef;
      if (source.rfcMessageId) {
        providerData.inReplyTo = source.rfcMessageId;
        providerData.references = [...(source.references ?? []), source.rfcMessageId];
      }
    }
    return buildPreparedOutbound({
      account,
      input,
      source,
      originalAttachments,
      maxAttachmentBytes: MAX_ATTACHMENT_BYTES,
      providerData,
    });
  }

  private async buildRawDraft(prepared: PreparedOutbound, keepBcc: boolean): Promise<{ raw: string; bytes: Buffer }> {
    const from = prepared.from ?? { email: '' };
    if (!from.email) throw new MailMcpError('INTERNAL_ERROR', 'Prepared outbound message has no sender.');
    const data = prepared.providerData ?? {};
    const bytes = await buildMime(
      {
        from,
        to: prepared.to,
        cc: prepared.cc,
        bcc: prepared.bcc,
        subject: prepared.subject,
        text: prepared.bodyText,
        ...(prepared.bodyHtml ? { html: prepared.bodyHtml } : {}),
        attachments: preparedFullAttachments(prepared),
        messageId: preparedMessageId(prepared),
        ...(typeof data.inReplyTo === 'string' ? { inReplyTo: data.inReplyTo } : {}),
        ...(Array.isArray(data.references) ? { references: data.references as string[] } : {}),
      },
      { keepBcc },
    );
    return { raw: bytes.toString('base64url'), bytes };
  }

  async createDraft(account: AccountConfig, prepared: PreparedOutbound): Promise<DraftInfo> {
    const { raw, bytes } = await this.buildRawDraft(prepared, true);
    const threadId = prepared.providerData?.threadId;
    const created = await this.request<GmailDraft>(account, '/drafts', {
      method: 'POST',
      body: { message: { raw, ...(typeof threadId === 'string' ? { threadId } : {}) } },
    });
    if (!created.id) throw new MailMcpError('PROVIDER_UNAVAILABLE', 'Gmail did not return a draft id.');
    return { ref: created.id, revision: sha256Hex(bytes), prepared };
  }

  private async fetchDraftRaw(account: AccountConfig, draftRef: string): Promise<{ rawBase64: string; bytes: Buffer }> {
    const draft = await this.request<GmailDraft>(account, `/drafts/${encodeURIComponent(draftRef)}?format=raw`);
    const rawBase64 = draft.message?.raw;
    if (!rawBase64) throw new MailMcpError('PROVIDER_UNAVAILABLE', 'Gmail draft has no raw MIME content.');
    return { rawBase64, bytes: Buffer.from(rawBase64, 'base64url') };
  }

  async getDraft(account: AccountConfig, draftRef: string): Promise<DraftInfo> {
    const { bytes } = await this.fetchDraftRaw(account, draftRef);
    const parsed = await parseRawMime(bytes);
    const self = { email: account.email.toLowerCase(), ...(account.displayName ? { name: account.displayName } : {}) };
    const html = parsed.html ? sanitizeHtml(parsed.html) : undefined;
    const prepared: PreparedOutbound = {
      mode: 'new',
      from: parsed.from[0] ?? self,
      to: parsed.to,
      cc: parsed.cc,
      bcc: parsed.bcc,
      subject: parsed.subject,
      bodyText: parsed.text || (parsed.html ? htmlToText(parsed.html) : ''),
      ...(html ? { bodyHtml: html } : {}),
      attachments: parsed.attachments.map((att) => ({ filename: att.filename, contentType: att.contentType, size: att.size })),
      providerData: {
        ...(parsed.messageId ? { messageId: parsed.messageId } : {}),
        attachments: [],
      },
    };
    return { ref: draftRef, revision: sha256Hex(bytes), prepared };
  }

  async sendDraft(account: AccountConfig, draftRef: string, expectedRevision: string): Promise<SendReceipt> {
    const { bytes } = await this.fetchDraftRaw(account, draftRef);
    if (sha256Hex(bytes) !== expectedRevision) {
      throw new MailMcpError('DRAFT_CHANGED', 'The draft was modified after it was reviewed; no message was sent.', {
        hint: 'Re-read the draft and confirm again.',
      });
    }
    const parsed = await parseRawMime(bytes);
    const sent = await this.request<GmailMessage>(account, '/drafts/send', {
      method: 'POST',
      body: { id: draftRef },
      deliverySensitive: true,
    });
    return {
      providerMessageId: sent.id,
      rfcMessageId: parsed.messageId ?? `<${sha256Hex(bytes).slice(0, 32)}@mail-mcp.local>`,
      sentAt: new Date().toISOString(),
      sentCopySynced: true,
    };
  }

  async send(account: AccountConfig, prepared: PreparedOutbound, _idempotencyKey: string): Promise<SendReceipt> {
    void _idempotencyKey;
    const { raw } = await this.buildRawDraft(prepared, true);
    const threadId = prepared.providerData?.threadId;
    const sent = await this.request<GmailMessage>(account, '/messages/send', {
      method: 'POST',
      body: { raw, ...(typeof threadId === 'string' ? { threadId } : {}) },
      deliverySensitive: true,
    });
    return {
      ...(sent.id ? { providerMessageId: sent.id } : {}),
      rfcMessageId: preparedMessageId(prepared),
      sentAt: new Date().toISOString(),
      sentCopySynced: true,
    };
  }

  private async resolveLabelId(account: AccountConfig, nameOrId: string): Promise<string> {
    const labels = await this.request<{ labels?: GmailLabel[] }>(account, '/labels');
    const lower = nameOrId.toLowerCase();
    const found = (labels.labels ?? []).find((label) => label.id.toLowerCase() === lower || label.name.toLowerCase() === lower);
    if (!found) throw new MailMcpError('NOT_FOUND', `Gmail label not found: ${nameOrId}`);
    return found.id;
  }

  private async batchModify(account: AccountConfig, refs: string[], addLabelIds: string[], removeLabelIds: string[]): Promise<void> {
    for (let i = 0; i < refs.length; i += 1000) {
      const ids = refs.slice(i, i + 1000);
      await this.request(account, '/messages/batchModify', {
        method: 'POST',
        body: { ids, addLabelIds, removeLabelIds },
      });
    }
  }

  async organize(account: AccountConfig, refs: string[], request: OrganizeRequest): Promise<OrganizeResult> {
    if (refs.length === 0) return { succeeded: [], failed: [] };
    try {
      switch (request.action) {
        case 'mark_read':
          await this.batchModify(account, refs, [], ['UNREAD']);
          break;
        case 'mark_unread':
          await this.batchModify(account, refs, ['UNREAD'], []);
          break;
        case 'star':
          await this.batchModify(account, refs, ['STARRED'], []);
          break;
        case 'unstar':
          await this.batchModify(account, refs, [], ['STARRED']);
          break;
        case 'archive':
          await this.batchModify(account, refs, [], ['INBOX']);
          break;
        case 'move': {
          if (!request.targetFolderRef) throw new MailMcpError('VALIDATION_ERROR', 'target_folder_id is required for move.');
          await this.batchModify(account, refs, [request.targetFolderRef], ['INBOX']);
          break;
        }
        case 'apply_label': {
          if (!request.label) throw new MailMcpError('VALIDATION_ERROR', 'label is required for apply_label.');
          const labelId = await this.resolveLabelId(account, request.label);
          await this.batchModify(account, refs, [labelId], []);
          break;
        }
        case 'remove_label': {
          if (!request.label) throw new MailMcpError('VALIDATION_ERROR', 'label is required for remove_label.');
          const labelId = await this.resolveLabelId(account, request.label);
          await this.batchModify(account, refs, [], [labelId]);
          break;
        }
        case 'trash': {
          const failed: OrganizeResult['failed'] = [];
          const succeeded: string[] = [];
          for (const ref of refs) {
            try {
              await this.request(account, `/messages/${encodeURIComponent(ref)}/trash`, { method: 'POST' });
              succeeded.push(ref);
            } catch (error) {
              failed.push({
                ref,
                code: error instanceof MailMcpError ? error.code : 'INTERNAL_ERROR',
                message: error instanceof Error ? error.message : String(error),
              });
            }
          }
          return { succeeded, failed };
        }
        default:
          throw new MailMcpError('CAPABILITY_UNSUPPORTED', `Unsupported action: ${String(request.action)}`);
      }
      return { succeeded: refs, failed: [] };
    } catch (error) {
      if (error instanceof MailMcpError && (error.code === 'VALIDATION_ERROR' || error.code === 'NOT_FOUND' || error.code === 'CAPABILITY_UNSUPPORTED')) {
        throw error;
      }
      return {
        succeeded: [],
        failed: refs.map((ref) => ({
          ref,
          code: error instanceof MailMcpError ? error.code : 'INTERNAL_ERROR',
          message: error instanceof Error ? error.message : String(error),
        })),
      };
    }
  }
}
