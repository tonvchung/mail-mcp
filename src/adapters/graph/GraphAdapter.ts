import { MailMcpError } from '../../core/errors.js';
import { htmlToText, sanitizeHtml } from '../../core/html.js';
import { normalizeMessageIdHeader, sha256Hex, truncateText } from '../../core/text.js';
import type {
  AccountConfig,
  AdapterCapabilities,
  Address,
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
import { buildPreparedOutbound, preparedFullAttachments } from '../compose.js';
import { httpRequest, withForcedRefreshRetry, type HttpOptions } from '../http.js';

const GRAPH_BASE = 'https://graph.microsoft.com/v1.0';
const GRAPH_HOST_PREFIX = 'https://graph.microsoft.com/';
const MAX_ATTACHMENT_BYTES = 3 * 1024 * 1024;
const DEFAULT_BODY_CHARS = 20_000;

const LIST_SELECT =
  'id,conversationId,subject,from,toRecipients,ccRecipients,receivedDateTime,bodyPreview,isRead,flag,hasAttachments,parentFolderId,categories,internetMessageId';
const MESSAGE_SELECT = `${LIST_SELECT},bccRecipients,body,internetMessageHeaders,changeKey,isDraft`;

interface GraphEmailAddress {
  name?: string;
  address?: string;
}

interface GraphRecipient {
  emailAddress?: GraphEmailAddress;
}

interface GraphMessage {
  id: string;
  changeKey?: string;
  conversationId?: string;
  subject?: string;
  from?: GraphRecipient;
  toRecipients?: GraphRecipient[];
  ccRecipients?: GraphRecipient[];
  bccRecipients?: GraphRecipient[];
  receivedDateTime?: string;
  createdDateTime?: string;
  bodyPreview?: string;
  body?: { contentType?: string; content?: string };
  isRead?: boolean;
  flag?: { flagStatus?: string };
  hasAttachments?: boolean;
  internetMessageId?: string;
  internetMessageHeaders?: Array<{ name?: string; value?: string }>;
  parentFolderId?: string;
  categories?: string[];
  isDraft?: boolean;
}

interface GraphAttachmentMeta {
  id: string;
  name?: string;
  contentType?: string;
  size?: number;
}

interface GraphFolder {
  id: string;
  displayName?: string;
  wellKnownName?: string | null;
  parentFolderId?: string | null;
  childFolderCount?: number;
}

const WELL_KNOWN_ROLE: Record<string, FolderRole> = {
  inbox: 'inbox',
  sentitems: 'sent',
  drafts: 'drafts',
  deleteditems: 'trash',
  archive: 'archive',
  junkemail: 'spam',
};

function toAddress(recipient: GraphRecipient | undefined): Address | null {
  const email = recipient?.emailAddress?.address?.trim().toLowerCase();
  if (!email) return null;
  return { ...(recipient?.emailAddress?.name ? { name: recipient.emailAddress.name } : {}), email };
}

function recipientList(list: GraphRecipient[] | undefined): Address[] {
  const out: Address[] = [];
  for (const item of list ?? []) {
    const addr = toAddress(item);
    if (addr) out.push(addr);
  }
  return out;
}

function toGraphRecipients(list: Address[]): GraphRecipient[] {
  return list.map((addr) => ({ emailAddress: { address: addr.email, ...(addr.name ? { name: addr.name } : {}) } }));
}

function messageDate(message: GraphMessage): string {
  const raw = message.receivedDateTime ?? message.createdDateTime;
  const ts = raw ? Date.parse(raw) : NaN;
  return Number.isFinite(ts) ? new Date(ts).toISOString() : new Date(0).toISOString();
}

function headerValue(message: GraphMessage, name: string): string | undefined {
  const lower = name.toLowerCase();
  return message.internetMessageHeaders?.find((h) => h.name?.toLowerCase() === lower)?.value;
}

function extractMessageId(message: GraphMessage): string | undefined {
  return normalizeMessageIdHeader(headerValue(message, 'Message-ID') ?? message.internetMessageId);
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

function escapeODataString(value: string): string {
  return value.replace(/'/g, "''");
}

function graphKqlValue(value: string): string {
  return `"${value.replace(/(["\\])/g, '\\$1')}"`;
}

export class GraphAdapter implements MailAdapter {
  readonly capabilities: AdapterCapabilities = {
    search: 'native',
    threads: 'native',
    labels: true,
    trash: 'move',
    archive: true,
    drafts: 'native',
    maxAttachmentBytes: MAX_ATTACHMENT_BYTES,
  };

  constructor(private readonly tokens: OAuthTokenSource) {}

  private async request<T>(
    account: AccountConfig,
    pathOrUrl: string,
    options: { method?: HttpOptions['method']; body?: unknown; deliverySensitive?: boolean; headers?: Record<string, string> } = {},
  ): Promise<T> {
    let url: string;
    if (pathOrUrl.startsWith('http')) {
      if (!pathOrUrl.startsWith(GRAPH_HOST_PREFIX)) {
        throw new MailMcpError('INTERNAL_ERROR', 'Refusing to follow a non-Graph pagination URL.');
      }
      url = pathOrUrl;
    } else {
      url = `${GRAPH_BASE}${pathOrUrl}`;
    }
    return withForcedRefreshRetry(
      (force) => this.tokens.getAccessToken(account, force),
      async (token) => {
        const response = await httpRequest(url, {
          method: options.method ?? 'GET',
          token,
          providerLabel: 'Microsoft Graph',
          ...(options.deliverySensitive ? { deliverySensitive: true } : {}),
          ...(options.headers || options.body !== undefined
            ? {
                headers: {
                  ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
                  ...(options.headers ?? {}),
                },
              }
            : {}),
          ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
        });
        return response.json<T>();
      },
    );
  }

  async verify(account: AccountConfig): Promise<void> {
    const me = await this.request<{ mail?: string; userPrincipalName?: string }>(account, '/me?$select=mail,userPrincipalName');
    const email = (me.mail ?? me.userPrincipalName ?? '').toLowerCase();
    if (!email || email !== account.email.toLowerCase()) {
      throw new MailMcpError('CONFIG_ERROR', 'Authorized Microsoft account does not match the configured mailbox address.', {
        hint: 'Re-run `mail-mcp account login <account_id>`.',
      });
    }
  }

  async listFolders(account: AccountConfig): Promise<RawFolder[]> {
    const result: RawFolder[] = [];
    const seen = new Set<string>();
    const walk = async (parentId: string | null, depth: number): Promise<void> => {
      if (depth > 6) return;
      const path = parentId
        ? `/me/mailFolders/${encodeURIComponent(parentId)}/childFolders?$top=100&$select=id,displayName,wellKnownName,parentFolderId,childFolderCount`
        : '/me/mailFolders?$top=100&$select=id,displayName,wellKnownName,parentFolderId,childFolderCount';
      const response = await this.request<{ value?: GraphFolder[] }>(account, path);
      for (const folder of response.value ?? []) {
        if (seen.has(folder.id)) continue;
        seen.add(folder.id);
        result.push({
          ref: folder.id,
          name: folder.displayName ?? '(unnamed folder)',
          role: (folder.wellKnownName && WELL_KNOWN_ROLE[folder.wellKnownName]) || 'other',
          parentRef: folder.parentFolderId ?? null,
        });
        if (folder.childFolderCount && folder.childFolderCount > 0) await walk(folder.id, depth + 1);
      }
    };
    await walk(null, 0);
    return result;
  }

  private toSummary(message: GraphMessage): RawMessageSummary {
    const from = toAddress(message.from);
    return {
      ref: message.id,
      threadRef: message.conversationId ?? null,
      folderRef: message.parentFolderId ?? null,
      subject: message.subject ?? '',
      from: from ? [from] : [],
      to: recipientList(message.toRecipients),
      cc: recipientList(message.ccRecipients),
      date: messageDate(message),
      snippet: (message.bodyPreview ?? '').slice(0, 400),
      unread: message.isRead === false,
      flagged: message.flag?.flagStatus === 'flagged',
      ...(message.isDraft !== undefined ? { draft: message.isDraft } : {}),
      hasAttachments: Boolean(message.hasAttachments),
      ...(message.categories?.length ? { labels: message.categories } : {}),
    };
  }

  async search(account: AccountConfig, query: SearchQuery): Promise<RawSearchResult> {
    const params = new URLSearchParams();
    params.set('$top', String(Math.min(100, Math.max(1, query.limit))));
    params.set('$select', LIST_SELECT);
    const search: string[] = [];
    if (query.query?.trim()) search.push(query.query.trim());
    if (query.from) search.push(`from:${graphKqlValue(query.from)}`);
    if (query.to) search.push(`to:${graphKqlValue(query.to)}`);
    if (query.subject) search.push(`subject:${graphKqlValue(query.subject)}`);
    const filters: string[] = [];
    if (query.unread === true) filters.push('isRead eq false');
    if (query.unread === false) filters.push('isRead eq true');
    if (query.flagged === true) filters.push("flag/flagStatus eq 'flagged'");
    if (query.flagged === false) filters.push("flag/flagStatus eq 'notFlagged'");
    if (query.hasAttachment === true) filters.push('hasAttachments eq true');
    if (query.hasAttachment === false) filters.push('hasAttachments eq false');
    if (query.since) filters.push(`receivedDateTime ge ${new Date(query.since).toISOString()}`);
    if (query.before) filters.push(`receivedDateTime lt ${new Date(query.before).toISOString()}`);
    if (query.label) filters.push(`categories/any(c:c eq '${escapeODataString(query.label)}')`);
    if (search.length > 0) params.set('$search', search.join(' '));
    else params.set('$orderby', 'receivedDateTime desc');
    if (filters.length > 0) params.set('$filter', filters.join(' and '));

    const usedAdvanced = search.length > 0 || Boolean(query.label);
    let url: string;
    if (query.cursor) {
      url = query.cursor;
    } else {
      const base = query.folderRef
        ? `/me/mailFolders/${encodeURIComponent(query.folderRef)}/messages`
        : '/me/messages';
      url = `${base}?${params.toString()}`;
    }
    const response = await this.request<{ value?: GraphMessage[]; '@odata.nextLink'?: string }>(account, url, {
      ...(usedAdvanced ? { headers: { ConsistencyLevel: 'eventual' } } : {}),
    });
    return {
      messages: (response.value ?? []).map((message) => this.toSummary(message)),
      ...(response['@odata.nextLink'] ? { nextCursor: response['@odata.nextLink'] } : {}),
    };
  }

  private async fetchAttachmentsMeta(account: AccountConfig, messageId: string): Promise<GraphAttachmentMeta[]> {
    const response = await this.request<{ value?: GraphAttachmentMeta[] }>(
      account,
      `/me/messages/${encodeURIComponent(messageId)}/attachments?$select=id,name,contentType,size&$top=100`,
    );
    return response.value ?? [];
  }

  private async toDetail(account: AccountConfig, message: GraphMessage, window?: BodyWindow): Promise<RawMessageDetail> {
    const summary = this.toSummary(message);
    const contentType = message.body?.contentType?.toLowerCase();
    const rawBody = message.body?.content ?? '';
    const rawHtml = contentType === 'html' ? rawBody : '';
    const textSource = contentType === 'text' ? rawBody : rawHtml ? htmlToText(rawHtml) : '';
    const maxChars = Math.max(500, Math.min(100_000, window?.maxChars ?? DEFAULT_BODY_CHARS));
    const slice = truncateText(textSource, Math.max(0, window?.offset ?? 0), maxChars);
    const attachments: GraphAttachmentMeta[] = message.hasAttachments ? await this.fetchAttachmentsMeta(account, message.id) : [];
    const rawAttachments: RawAttachmentMeta[] = attachments.map((att) => ({
      ref: JSON.stringify({ m: message.id, a: att.id, n: att.name ?? 'attachment.bin', t: att.contentType ?? 'application/octet-stream' }),
      filename: att.name ?? 'attachment.bin',
      contentType: att.contentType ?? 'application/octet-stream',
      size: att.size ?? 0,
    }));
    const referencesHeader = headerValue(message, 'References') ?? '';
    const references = (referencesHeader.match(/<[^>]+>/g) ?? []).map((item) => item.trim());
    const headers: Record<string, string> = {};
    for (const header of message.internetMessageHeaders ?? []) {
      const key = header.name?.toLowerCase();
      if (key && header.value && ['subject', 'from', 'to', 'cc', 'date', 'message-id', 'in-reply-to', 'references'].includes(key)) {
        headers[key] = header.value;
      }
    }
    const rfcMessageId = extractMessageId(message);
    return {
      ...summary,
      bodyText: slice.text,
      ...(rawHtml ? { bodyHtml: sanitizeHtml(rawHtml) } : {}),
      ...(slice.truncated ? { bodyTruncated: true } : {}),
      ...(slice.nextOffset !== undefined ? { nextOffset: slice.nextOffset } : {}),
      attachments: rawAttachments,
      ...(Object.keys(headers).length ? { headers } : {}),
      ...(rfcMessageId ? { rfcMessageId } : {}),
      ...(references.length ? { references } : {}),
    };
  }

  private async fetchDetail(account: AccountConfig, id: string, window?: BodyWindow): Promise<RawMessageDetail> {
    const message = await this.request<GraphMessage>(
      account,
      `/me/messages/${encodeURIComponent(id)}?$select=${MESSAGE_SELECT}`,
    );
    return this.toDetail(account, message, window);
  }

  async getMessage(account: AccountConfig, ref: string, window?: BodyWindow): Promise<RawMessageDetail> {
    return this.fetchDetail(account, ref, window);
  }

  async getThread(account: AccountConfig, ref: string, window?: BodyWindow): Promise<RawThread> {
    const params = new URLSearchParams();
    params.set('$filter', `conversationId eq '${escapeODataString(ref)}'`);
    params.set('$top', '50');
    params.set('$select', LIST_SELECT);
    params.set('$orderby', 'receivedDateTime asc');
    const listed = await this.request<{ value?: GraphMessage[] }>(account, `/me/messages?${params.toString()}`, {
      headers: { ConsistencyLevel: 'eventual' },
    });
    const ids = (listed.value ?? []).map((message) => message.id);
    const details = await mapLimit(ids, 5, (id) => this.fetchDetail(account, id, window));
    return { ref, subject: details[0]?.subject ?? '', messages: details };
  }

  async getAttachment(account: AccountConfig, ref: string): Promise<AttachmentContent> {
    let parsed: { m?: string; a?: string; n?: string; t?: string };
    try {
      parsed = JSON.parse(ref) as typeof parsed;
    } catch {
      throw new MailMcpError('VALIDATION_ERROR', 'Malformed Graph attachment reference.');
    }
    if (!parsed.m || !parsed.a) throw new MailMcpError('VALIDATION_ERROR', 'Malformed Graph attachment reference.');
    const attachment = await this.request<{ contentBytes?: string; name?: string; contentType?: string; size?: number }>(
      account,
      `/me/messages/${encodeURIComponent(parsed.m)}/attachments/${encodeURIComponent(parsed.a)}`,
    );
    if (!attachment.contentBytes) throw new MailMcpError('NOT_FOUND', 'Attachment has no file content.');
    const data = Buffer.from(attachment.contentBytes, 'base64');
    return {
      filename: attachment.name ?? parsed.n ?? 'attachment.bin',
      contentType: attachment.contentType ?? parsed.t ?? 'application/octet-stream',
      size: data.length,
      data,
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
    return buildPreparedOutbound({
      account,
      input,
      source,
      originalAttachments,
      maxAttachmentBytes: MAX_ATTACHMENT_BYTES,
      providerData: {
        uploadAttachments: input.inlineAttachments ?? [],
        includeOriginalAttachments: Boolean(input.includeOriginalAttachments),
        ...(source ? { sourceConversationId: source.threadRef } : {}),
      },
    });
  }

  private graphPayload(prepared: PreparedOutbound): Record<string, unknown> {
    return {
      subject: prepared.subject,
      body: prepared.bodyHtml
        ? { contentType: 'html', content: prepared.bodyHtml }
        : { contentType: 'text', content: prepared.bodyText },
      toRecipients: toGraphRecipients(prepared.to),
      ccRecipients: toGraphRecipients(prepared.cc),
      bccRecipients: toGraphRecipients(prepared.bcc),
    };
  }

  private async createGraphDraft(account: AccountConfig, prepared: PreparedOutbound): Promise<{ id: string }> {
    const data = prepared.providerData ?? {};
    const sourceRef = typeof data.sourceRef === 'string' && data.sourceRef ? data.sourceRef : undefined;
    let draft: { id: string };
    if (prepared.mode !== 'new' && sourceRef) {
      const action = prepared.mode === 'reply' ? 'createReply' : prepared.mode === 'reply_all' ? 'createReplyAll' : 'createForward';
      draft = await this.request<{ id: string }>(account, `/me/messages/${encodeURIComponent(sourceRef)}/${action}`, {
        method: 'POST',
        body: {},
      });
      if (!draft.id) throw new MailMcpError('PROVIDER_UNAVAILABLE', 'Microsoft Graph did not return a draft id.');
      if (prepared.mode === 'forward' && data.includeOriginalAttachments === false) {
        const copied = await this.request<{ value?: Array<{ id: string }> }>(
          account,
          `/me/messages/${encodeURIComponent(draft.id)}/attachments?$select=id&$top=100`,
        );
        for (const attachment of copied.value ?? []) {
          await this.request(account, `/me/messages/${encodeURIComponent(draft.id)}/attachments/${encodeURIComponent(attachment.id)}`, {
            method: 'DELETE',
          });
        }
      }
      await this.request(account, `/me/messages/${encodeURIComponent(draft.id)}`, { method: 'PATCH', body: this.graphPayload(prepared) });
    } else {
      draft = await this.request<{ id: string }>(account, '/me/messages', { method: 'POST', body: this.graphPayload(prepared) });
      if (!draft.id) throw new MailMcpError('PROVIDER_UNAVAILABLE', 'Microsoft Graph did not return a draft id.');
    }

    const uploads = Array.isArray(data.uploadAttachments)
      ? (data.uploadAttachments as InlineAttachment[])
      : preparedFullAttachments(prepared);
    for (const attachment of uploads) {
      await this.request(account, `/me/messages/${encodeURIComponent(draft.id)}/attachments`, {
        method: 'POST',
        body: {
          '@odata.type': '#microsoft.graph.fileAttachment',
          name: attachment.filename,
          contentType: attachment.contentType,
          contentBytes: attachment.contentBase64,
        },
      });
    }
    return draft;
  }

  private async fetchChangeKey(account: AccountConfig, id: string): Promise<string> {
    const meta = await this.request<{ id: string; changeKey?: string }>(account, `/me/messages/${encodeURIComponent(id)}?$select=id,changeKey`);
    if (!meta.changeKey) throw new MailMcpError('PROVIDER_UNAVAILABLE', 'Microsoft Graph did not return a draft changeKey.');
    return meta.changeKey;
  }

  async createDraft(account: AccountConfig, prepared: PreparedOutbound): Promise<DraftInfo> {
    const draft = await this.createGraphDraft(account, prepared);
    const revision = await this.fetchChangeKey(account, draft.id);
    return { ref: draft.id, revision, prepared };
  }

  async getDraft(account: AccountConfig, draftRef: string): Promise<DraftInfo> {
    const message = await this.request<
      GraphMessage & { attachments?: Array<{ id: string; name?: string; contentType?: string; size?: number }> }
    >(
      account,
      `/me/messages/${encodeURIComponent(draftRef)}?$select=id,changeKey,subject,from,toRecipients,ccRecipients,bccRecipients,body,internetMessageId,internetMessageHeaders,isDraft&$expand=attachments($select=id,name,contentType,size)`,
    );
    if (!message.changeKey) throw new MailMcpError('PROVIDER_UNAVAILABLE', 'Microsoft Graph did not return a draft changeKey.');
    const contentType = message.body?.contentType?.toLowerCase();
    const content = message.body?.content ?? '';
    const html = contentType === 'html' && content ? sanitizeHtml(content) : undefined;
    const self: Address = { email: account.email.toLowerCase(), ...(account.displayName ? { name: account.displayName } : {}) };
    const from = toAddress(message.from) ?? self;
    const prepared: PreparedOutbound = {
      mode: 'new',
      from,
      to: recipientList(message.toRecipients),
      cc: recipientList(message.ccRecipients),
      bcc: recipientList(message.bccRecipients),
      subject: message.subject ?? '',
      bodyText: contentType === 'text' ? content : html ? htmlToText(html) : '',
      ...(html ? { bodyHtml: html } : {}),
      attachments: (message.attachments ?? []).map((att) => ({
        filename: att.name ?? 'attachment.bin',
        contentType: att.contentType ?? 'application/octet-stream',
        size: att.size ?? 0,
      })),
      providerData: {
        ...(extractMessageId(message) ? { messageId: extractMessageId(message) } : {}),
        attachments: [],
      },
    };
    return { ref: draftRef, revision: message.changeKey, prepared };
  }

  async sendDraft(account: AccountConfig, draftRef: string, expectedRevision: string): Promise<SendReceipt> {
    const meta = await this.request<GraphMessage>(
      account,
      `/me/messages/${encodeURIComponent(draftRef)}?$select=id,changeKey,internetMessageId,internetMessageHeaders,isDraft`,
    );
    if (meta.isDraft === false) {
      throw new MailMcpError('NOT_FOUND', 'Draft no longer exists or was already sent.');
    }
    if (meta.changeKey !== expectedRevision) {
      throw new MailMcpError('DRAFT_CHANGED', 'The draft was modified after it was reviewed; no message was sent.', {
        hint: 'Re-read the draft and confirm again.',
      });
    }
    await this.request(account, `/me/messages/${encodeURIComponent(draftRef)}/send`, {
      method: 'POST',
      body: {},
      deliverySensitive: true,
    });
    return {
      providerMessageId: draftRef,
      rfcMessageId: extractMessageId(meta) ?? `<${sha256Hex(draftRef).slice(0, 32)}@mail-mcp.local>`,
      sentAt: new Date().toISOString(),
      sentCopySynced: true,
    };
  }

  async send(account: AccountConfig, prepared: PreparedOutbound, _idempotencyKey: string): Promise<SendReceipt> {
    void _idempotencyKey;
    const draft = await this.createGraphDraft(account, prepared);
    const revision = await this.fetchChangeKey(account, draft.id);
    try {
      return await this.sendDraft(account, draft.id, revision);
    } catch (error) {
      if (error instanceof MailMcpError && error.code !== 'DELIVERY_UNKNOWN') {
        try {
          await this.request(account, `/me/messages/${encodeURIComponent(draft.id)}`, { method: 'DELETE' });
        } catch {
          // cleanup is best-effort; original error is more relevant
        }
      }
      throw error;
    }
  }

  private async findWellKnownFolder(account: AccountConfig, name: string): Promise<string> {
    const response = await this.request<{ value?: GraphFolder[] }>(
      account,
      '/me/mailFolders?$top=100&$select=id,displayName,wellKnownName',
    );
    const folder = (response.value ?? []).find((item) => item.wellKnownName === name);
    if (!folder) throw new MailMcpError('NOT_FOUND', `Default "${name}" folder was not found.`);
    return folder.id;
  }

  async organize(account: AccountConfig, refs: string[], request: OrganizeRequest): Promise<OrganizeResult> {
    if (refs.length === 0) return { succeeded: [], failed: [] };
    const succeeded: string[] = [];
    const failed: OrganizeResult['failed'] = [];
    const perMessage = async (ref: string, fn: () => Promise<void>): Promise<void> => {
      try {
        await fn();
        succeeded.push(ref);
      } catch (error) {
        failed.push({
          ref,
          code: error instanceof MailMcpError ? error.code : 'INTERNAL_ERROR',
          message: error instanceof Error ? error.message : String(error),
        });
      }
    };

    switch (request.action) {
      case 'mark_read':
      case 'mark_unread': {
        const isRead = request.action === 'mark_read';
        for (const ref of refs) {
          await perMessage(ref, () =>
            this.request(account, `/me/messages/${encodeURIComponent(ref)}`, { method: 'PATCH', body: { isRead } }).then(() => undefined),
          );
        }
        break;
      }
      case 'star':
      case 'unstar': {
        const flagStatus = request.action === 'star' ? 'flagged' : 'notFlagged';
        for (const ref of refs) {
          await perMessage(ref, () =>
            this.request(account, `/me/messages/${encodeURIComponent(ref)}`, { method: 'PATCH', body: { flag: { flagStatus } } }).then(() => undefined),
          );
        }
        break;
      }
      case 'archive': {
        const archiveId = await this.findWellKnownFolder(account, 'archive');
        for (const ref of refs) {
          await perMessage(ref, () =>
            this.request(account, `/me/messages/${encodeURIComponent(ref)}/move`, { method: 'POST', body: { destinationId: archiveId } }).then(() => undefined),
          );
        }
        break;
      }
      case 'trash': {
        const deletedId = await this.findWellKnownFolder(account, 'deleteditems');
        for (const ref of refs) {
          await perMessage(ref, () =>
            this.request(account, `/me/messages/${encodeURIComponent(ref)}/move`, { method: 'POST', body: { destinationId: deletedId } }).then(() => undefined),
          );
        }
        break;
      }
      case 'move': {
        if (!request.targetFolderRef) throw new MailMcpError('VALIDATION_ERROR', 'target_folder_id is required for move.');
        const destinationId = request.targetFolderRef;
        for (const ref of refs) {
          await perMessage(ref, () =>
            this.request(account, `/me/messages/${encodeURIComponent(ref)}/move`, { method: 'POST', body: { destinationId } }).then(() => undefined),
          );
        }
        break;
      }
      case 'apply_label':
      case 'remove_label': {
        if (!request.label) throw new MailMcpError('VALIDATION_ERROR', `label is required for ${request.action}.`);
        const label = request.label;
        for (const ref of refs) {
          await perMessage(ref, async () => {
            const current = await this.request<{ categories?: string[] }>(account, `/me/messages/${encodeURIComponent(ref)}?$select=id,categories`);
            const existing = current.categories ?? [];
            const next =
              request.action === 'apply_label'
                ? existing.some((item) => item.toLowerCase() === label.toLowerCase())
                  ? existing
                  : [...existing, label]
                : existing.filter((item) => item.toLowerCase() !== label.toLowerCase());
            await this.request(account, `/me/messages/${encodeURIComponent(ref)}`, { method: 'PATCH', body: { categories: next } });
          });
        }
        break;
      }
      default:
        throw new MailMcpError('CAPABILITY_UNSUPPORTED', `Unsupported action: ${String(request.action)}`);
    }
    return { succeeded, failed };
  }
}
