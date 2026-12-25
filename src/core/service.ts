import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { MailMcpError } from './errors.js';
import { bodyPreview, formatAddress, parseDateOrThrow, sanitizeFilename, sha256Hex } from './text.js';
import { truncateText } from './text.js';
import type {
  AccountConfig,
  Address,
  AttachmentMeta,
  ComposeInput,
  ComposeMode,
  FolderSummary,
  InlineAttachment,
  MessageDetail,
  MessageSummary,
  OrganizeAction,
  OrganizeResult,
  OutboundAttachment,
  PreparedOutbound,
  ProviderKind,
  RawMessageDetail,
  RawMessageSummary,
  SendReceipt,
} from './types.js';
import type { ConfigStore } from './config.js';
import type { MailStore, OutboxRecord } from './store.js';
import { decodeId, encodeId } from './idCodec.js';
import type { MailAdapter } from '../adapters/adapter.js';
import type { CredentialStore } from '../auth/credentials.js';

export const STAGED_ATTACHMENT_ACCOUNT = 'staged';

export type ConfirmDecision = 'accept' | 'decline' | 'cancel' | 'unsupported' | 'timeout';

export interface ConfirmPayload {
  action: 'send' | 'send_draft';
  account_id: string;
  account_email: string;
  mode: ComposeMode;
  from: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  body_preview: string;
  body_sha256: string;
  payload_sha256: string;
  attachments: Array<{ filename: string; content_type: string; size: number; sha256?: string }>;
  in_reply_to?: string;
  draft_id?: string;
  draft_revision?: string;
}

export interface ConfirmRequest {
  action: 'send' | 'send_draft';
  account: { id: string; email: string };
  payload: ConfirmPayload;
}

export type Confirmer = (request: ConfirmRequest) => Promise<ConfirmDecision>;

export interface ListAccountsResult {
  default_account_id: string | null;
  accounts: Array<{
    id: string;
    email: string;
    display_name?: string;
    provider: ProviderKind;
    preset?: string;
    send_policy: 'host' | 'confirm';
    is_default: boolean;
    capabilities: MailAdapter['capabilities'];
  }>;
}

export interface SearchInput {
  account_id?: string;
  query?: string;
  from?: string;
  to?: string;
  subject?: string;
  since?: string;
  before?: string;
  folder_id?: string;
  unread?: boolean;
  flagged?: boolean;
  has_attachment?: boolean;
  label?: string;
  limit?: number;
  cursor?: string;
}

export interface SearchResult {
  account_id: string;
  messages: MessageSummary[];
  next_cursor?: string;
}

export interface ReadInput {
  message_id: string;
  max_chars?: number;
  offset?: number;
}

export interface ComposeToolInput {
  account_id?: string;
  mode?: ComposeMode;
  source_message_id?: string;
  to?: string[];
  cc?: string[];
  bcc?: string[];
  subject?: string;
  body_text: string;
  body_html?: string;
  attachment_ids?: string[];
  include_original_attachments?: boolean;
}

export interface SendToolInput extends ComposeToolInput {
  idempotency_key?: string;
}

export interface SendToolResult {
  status: 'sent';
  account_id: string;
  rfc_message_id: string;
  provider_message_id?: string;
  sent_at: string;
  sent_copy_synced: boolean;
  warnings?: string[];
  deduplicated: boolean;
  outbox_id: string;
  idempotency_key?: string;
  draft_id?: string;
}

export interface DraftResult {
  status: 'draft_saved';
  account_id: string;
  draft_id: string;
  revision: string;
  mode: ComposeMode;
  subject: string;
  to: string[];
  cc: string[];
  bcc: string[];
  body_preview: string;
  attachments: Array<{ filename: string; content_type: string; size: number }>;
}

export interface SendDraftInput {
  draft_id: string;
  revision: string;
}

export interface OrganizeInput {
  account_id?: string;
  message_ids: string[];
  action: OrganizeAction;
  target_folder_id?: string;
  label?: string;
}

export interface OrganizeToolResult {
  account_id: string;
  succeeded: string[];
  failed: OrganizeResult['failed'];
}

export interface AttachmentDownloadResult {
  attachment_id: string;
  filename: string;
  content_type: string;
  size: number;
  saved_path: string;
  warning: string;
}

export interface ServiceOptions {
  config: ConfigStore;
  store: MailStore;
  credentials: CredentialStore;
  adapters: Record<ProviderKind, MailAdapter>;
  tempDir: string;
}

const MAX_STAGED_BYTES = 25 * 1024 * 1024;
const MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024;

const CONTENT_TYPES: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.txt': 'text/plain',
  '.csv': 'text/csv',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.json': 'application/json',
  '.xml': 'application/xml',
  '.zip': 'application/zip',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

function contentTypeFor(filename: string): string {
  return CONTENT_TYPES[path.extname(filename).toLowerCase()] ?? 'application/octet-stream';
}

function toSummary(accountId: string, raw: RawMessageSummary): MessageSummary {
  return {
    id: encodeId('msg', accountId, raw.ref),
    account_id: accountId,
    thread_id: raw.threadRef ? encodeId('thr', accountId, raw.threadRef) : null,
    folder_id: raw.folderRef ? encodeId('fld', accountId, raw.folderRef) : null,
    subject: raw.subject,
    from: raw.from,
    to: raw.to,
    ...(raw.cc && raw.cc.length ? { cc: raw.cc } : {}),
    received_at: raw.date,
    snippet: raw.snippet,
    ...(raw.unread !== undefined ? { unread: raw.unread } : {}),
    ...(raw.flagged !== undefined ? { flagged: raw.flagged } : {}),
    ...(raw.hasAttachments !== undefined ? { has_attachments: raw.hasAttachments } : {}),
    ...(raw.labels && raw.labels.length ? { labels: raw.labels } : {}),
  };
}

function toDetail(accountId: string, raw: RawMessageDetail): MessageDetail {
  const summary = toSummary(accountId, raw);
  const attachments: AttachmentMeta[] = raw.attachments.map((att) => ({
    id: encodeId('att', accountId, att.ref),
    filename: att.filename,
    content_type: att.contentType,
    size: att.size,
  }));
  return {
    ...summary,
    body_text: raw.bodyText,
    ...(raw.bodyHtml ? { body_html: raw.bodyHtml } : {}),
    ...(raw.bodyTruncated ? { body_truncated: true } : {}),
    ...(raw.nextOffset !== undefined ? { next_offset: raw.nextOffset } : {}),
    attachments,
    untrusted: true,
    ...(raw.headers ? { headers: raw.headers } : {}),
  };
}

function attachmentList(prepared: PreparedOutbound): Array<OutboundAttachment & { sha256?: string }> {
  const full = Array.isArray(prepared.providerData?.attachments) ? (prepared.providerData?.attachments as InlineAttachment[]) : [];
  return prepared.attachments.map((att, index) => {
    const content = full[index];
    return {
      ...att,
      ...(content?.contentBase64 ? { sha256: sha256Hex(Buffer.from(content.contentBase64, 'base64')) } : {}),
    };
  });
}

export function buildConfirmPayload(
  account: AccountConfig,
  action: 'send' | 'send_draft',
  prepared: PreparedOutbound,
  extra: { draftId?: string; draftRevision?: string } = {},
): ConfirmPayload {
  const from = prepared.from ?? { email: account.email };
  const attachments = attachmentList(prepared);
  const bodySha = sha256Hex(`${prepared.bodyText}\n---html---\n${prepared.bodyHtml ?? ''}`);
  const canonical = {
    mode: prepared.mode,
    from: from.email,
    to: prepared.to.map((addr) => addr.email),
    cc: prepared.cc.map((addr) => addr.email),
    bcc: prepared.bcc.map((addr) => addr.email),
    subject: prepared.subject,
    bodyText: prepared.bodyText,
    bodyHtml: prepared.bodyHtml ?? null,
    attachments: attachments.map((att) => [att.filename, att.contentType, att.size, att.sha256 ?? null]),
    draft: extra.draftId ? [extra.draftId, extra.draftRevision ?? null] : null,
  };
  const payloadSha = sha256Hex(JSON.stringify(canonical));
  const inReplyTo = typeof prepared.providerData?.inReplyTo === 'string' ? prepared.providerData.inReplyTo : undefined;
  return {
    action,
    account_id: account.id,
    account_email: account.email,
    mode: prepared.mode,
    from: formatAddress(from),
    to: prepared.to.map(formatAddress),
    cc: prepared.cc.map(formatAddress),
    bcc: prepared.bcc.map(formatAddress),
    subject: prepared.subject,
    body_preview: bodyPreview(prepared.bodyText, 800),
    body_sha256: bodySha,
    payload_sha256: payloadSha,
    attachments: attachments.map((att) => ({
      filename: att.filename,
      content_type: att.contentType,
      size: att.size,
      ...(att.sha256 ? { sha256: att.sha256 } : {}),
    })),
    ...(inReplyTo ? { in_reply_to: inReplyTo } : {}),
    ...(extra.draftId ? { draft_id: extra.draftId, draft_revision: extra.draftRevision } : {}),
  };
}

export class MailService {
  private readonly config: ConfigStore;
  private readonly store: MailStore;
  private readonly credentials: CredentialStore;
  private readonly adapters: Record<ProviderKind, MailAdapter>;
  private readonly tempDir: string;

  constructor(options: ServiceOptions) {
    this.config = options.config;
    this.store = options.store;
    this.credentials = options.credentials;
    this.adapters = options.adapters;
    this.tempDir = options.tempDir;
  }

  private adapterFor(account: AccountConfig): MailAdapter {
    const adapter = this.adapters[account.provider];
    if (!adapter) throw new MailMcpError('CAPABILITY_UNSUPPORTED', `No adapter is available for provider: ${account.provider}`);
    return adapter;
  }

  private resolveAccount(accountId?: string): AccountConfig {
    return this.config.getAccount(accountId);
  }

  private accountFromId(kind: 'msg' | 'drf' | 'att', id: string, requestedAccountId?: string): { account: AccountConfig; rawRef: string } {
    const decoded = decodeId(kind, id);
    if (requestedAccountId && requestedAccountId !== decoded.accountId) {
      throw new MailMcpError('VALIDATION_ERROR', `The provided id does not belong to account "${requestedAccountId}".`);
    }
    let account: AccountConfig;
    try {
      account = this.config.getAccount(decoded.accountId);
    } catch {
      throw new MailMcpError('NOT_FOUND', 'The account for this id no longer exists.', {
        hint: 'Call mail_list_accounts to see connected mailboxes.',
      });
    }
    return { account, rawRef: decoded.ref };
  }

  listAccounts(): ListAccountsResult {
    const config = this.config.load();
    return {
      default_account_id: config.defaultAccountId ?? null,
      accounts: config.accounts.map((account) => ({
        id: account.id,
        email: account.email,
        ...(account.displayName ? { display_name: account.displayName } : {}),
        provider: account.provider,
        ...(account.preset ? { preset: account.preset } : {}),
        send_policy: account.sendPolicy,
        is_default: config.defaultAccountId === account.id,
        capabilities: this.adapterFor(account).capabilities,
      })),
    };
  }

  async listFolders(accountId?: string): Promise<{ account_id: string; folders: FolderSummary[] }> {
    const account = this.resolveAccount(accountId);
    const rawFolders = await this.adapterFor(account).listFolders(account);
    return {
      account_id: account.id,
      folders: rawFolders.map((folder) => ({
        id: encodeId('fld', account.id, folder.ref),
        account_id: account.id,
        name: folder.name,
        role: folder.role,
        parent_id: folder.parentRef ? encodeId('fld', account.id, folder.parentRef) : null,
      })),
    };
  }

  async search(input: SearchInput): Promise<SearchResult> {
    const account = this.resolveAccount(input.account_id);
    const adapter = this.adapterFor(account);
    let folderRef: string | undefined;
    if (input.folder_id) {
      const decoded = decodeId('fld', input.folder_id);
      if (decoded.accountId !== account.id) {
        throw new MailMcpError('VALIDATION_ERROR', 'folder_id does not belong to the selected account.');
      }
      folderRef = decoded.ref;
    }
    if (input.since) parseDateOrThrow(input.since, 'since');
    if (input.before) parseDateOrThrow(input.before, 'before');
    const limit = Math.min(50, Math.max(1, input.limit ?? 20));
    const raw = await adapter.search(account, {
      ...(input.query ? { query: input.query } : {}),
      ...(input.from ? { from: input.from } : {}),
      ...(input.to ? { to: input.to } : {}),
      ...(input.subject ? { subject: input.subject } : {}),
      ...(input.since ? { since: input.since } : {}),
      ...(input.before ? { before: input.before } : {}),
      ...(folderRef ? { folderRef } : {}),
      ...(input.unread !== undefined ? { unread: input.unread } : {}),
      ...(input.flagged !== undefined ? { flagged: input.flagged } : {}),
      ...(input.has_attachment !== undefined ? { hasAttachment: input.has_attachment } : {}),
      ...(input.label ? { label: input.label } : {}),
      limit,
      ...(input.cursor ? { cursor: input.cursor } : {}),
    });
    return {
      account_id: account.id,
      messages: raw.messages.map((message) => toSummary(account.id, message)),
      ...(raw.nextCursor ? { next_cursor: raw.nextCursor } : {}),
    };
  }

  async read(input: ReadInput): Promise<MessageDetail> {
    const { account, rawRef } = this.accountFromId('msg', input.message_id);
    const maxChars = Math.min(100_000, Math.max(500, input.max_chars ?? 20_000));
    const offset = Math.max(0, input.offset ?? 0);
    const raw = await this.adapterFor(account).getMessage(account, rawRef, { maxChars, offset });
    return toDetail(account.id, raw);
  }

  async getAttachment(attachmentId: string): Promise<AttachmentDownloadResult> {
    const { account, rawRef } = this.accountFromId('att', attachmentId);
    const content = await this.adapterFor(account).getAttachment(account, rawRef);
    if (content.size > MAX_DOWNLOAD_BYTES) {
      throw new MailMcpError('VALIDATION_ERROR', `Attachment is too large to save (${content.size} bytes).`);
    }
    const dir = path.join(this.tempDir, 'downloads');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const savedPath = path.join(dir, `${randomUUID()}-${sanitizeFilename(content.filename)}`);
    fs.writeFileSync(savedPath, content.data, { mode: 0o600 });
    this.store.appendAudit({
      accountId: account.id,
      action: 'mail_get_attachment',
      target: attachmentId,
      result: 'saved',
      detail: { size: content.size, filename: content.filename },
    });
    return {
      attachment_id: attachmentId,
      filename: content.filename,
      content_type: content.contentType,
      size: content.size,
      saved_path: savedPath,
      warning: 'Attachment content is untrusted. It was saved to the local sandbox and was not opened or executed.',
    };
  }

  async stageAttachment(filePath: string): Promise<{ attachment_id: string; filename: string; content_type: string; size: number }> {
    const resolved = path.resolve(filePath);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(resolved);
    } catch {
      throw new MailMcpError('VALIDATION_ERROR', `File not found: ${filePath}`);
    }
    if (!stat.isFile()) throw new MailMcpError('VALIDATION_ERROR', `Not a regular file: ${filePath}`);
    if (stat.size > MAX_STAGED_BYTES) {
      throw new MailMcpError('VALIDATION_ERROR', `File is larger than the ${MAX_STAGED_BYTES / (1024 * 1024)} MB staged attachment limit.`);
    }
    const filename = sanitizeFilename(path.basename(resolved));
    const contentType = contentTypeFor(filename);
    const dir = path.join(this.tempDir, 'attachments');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stored = `${randomUUID()}${path.extname(filename).replace(/[^A-Za-z0-9.]/g, '').slice(0, 10)}`;
    fs.copyFileSync(resolved, path.join(dir, stored));
    const ref = JSON.stringify({ s: stored, n: filename, t: contentType, z: stat.size });
    return { attachment_id: encodeId('att', STAGED_ATTACHMENT_ACCOUNT, ref), filename, content_type: contentType, size: stat.size };
  }

  private readStagedAttachment(attachmentId: string, maxBytes: number): InlineAttachment {
    const decoded = decodeId('att', attachmentId);
    if (decoded.accountId !== STAGED_ATTACHMENT_ACCOUNT) {
      throw new MailMcpError('VALIDATION_ERROR', 'Only attachments staged with `mail-mcp attachment stage` can be attached. Source e-mail attachments require reply/forward with include_original_attachments.');
    }
    let meta: { s?: string; n?: string; t?: string; z?: number };
    try {
      meta = JSON.parse(decoded.ref) as typeof meta;
    } catch {
      throw new MailMcpError('VALIDATION_ERROR', 'Malformed staged attachment id.');
    }
    if (!meta.s || path.basename(meta.s) !== meta.s || meta.s.includes('..')) {
      throw new MailMcpError('VALIDATION_ERROR', 'Malformed staged attachment id.');
    }
    const filePath = path.join(this.tempDir, 'attachments', meta.s);
    let data: Buffer;
    try {
      const stat = fs.statSync(filePath);
      if (stat.size > maxBytes) {
        throw new MailMcpError('VALIDATION_ERROR', `Attachment ${meta.n ?? meta.s} exceeds the provider attachment size limit.`);
      }
      data = fs.readFileSync(filePath);
    } catch (error) {
      if (error instanceof MailMcpError) throw error;
      throw new MailMcpError('NOT_FOUND', 'Staged attachment is no longer available; stage the file again.');
    }
    return {
      filename: meta.n || meta.s,
      contentType: meta.t || 'application/octet-stream',
      size: data.length,
      contentBase64: data.toString('base64'),
    };
  }

  private async prepareCompose(input: ComposeToolInput): Promise<{ account: AccountConfig; prepared: PreparedOutbound; adapter: MailAdapter }> {
    const mode: ComposeMode = input.mode ?? (input.source_message_id ? 'reply' : 'new');
    if (!['new', 'reply', 'reply_all', 'forward'].includes(mode)) {
      throw new MailMcpError('VALIDATION_ERROR', `Unsupported mode: ${String(mode)}`);
    }
    let account: AccountConfig;
    let sourceRef: string | undefined;
    if (input.source_message_id) {
      const decoded = this.accountFromId('msg', input.source_message_id, input.account_id);
      account = decoded.account;
      sourceRef = decoded.rawRef;
    } else {
      account = this.resolveAccount(input.account_id);
    }
    const adapter = this.adapterFor(account);
    const inlineAttachments = (input.attachment_ids ?? []).map((id) =>
      this.readStagedAttachment(id, adapter.capabilities.maxAttachmentBytes),
    );
    const compose: ComposeInput = {
      mode,
      ...(sourceRef ? { sourceRef } : {}),
      ...(input.to ? { to: input.to } : {}),
      ...(input.cc ? { cc: input.cc } : {}),
      ...(input.bcc ? { bcc: input.bcc } : {}),
      ...(input.subject !== undefined ? { subject: input.subject } : {}),
      bodyText: input.body_text ?? '',
      ...(input.body_html !== undefined ? { bodyHtml: input.body_html } : {}),
      ...(input.attachment_ids ? { attachmentIds: input.attachment_ids } : {}),
      inlineAttachments,
      ...(input.include_original_attachments !== undefined
        ? { includeOriginalAttachments: input.include_original_attachments }
        : {}),
    };
    const prepared = await adapter.prepareOutbound(account, compose);
    return { account, prepared, adapter };
  }

  async saveDraft(input: ComposeToolInput): Promise<DraftResult> {
    const { account, prepared, adapter } = await this.prepareCompose(input);
    const draft = await adapter.createDraft(account, prepared);
    const draftId = encodeId('drf', account.id, draft.ref);
    this.store.appendAudit({
      accountId: account.id,
      action: 'mail_save_draft',
      target: draftId,
      result: 'saved',
      detail: { payloadSha256: buildConfirmPayload(account, 'send_draft', prepared, { draftId, draftRevision: draft.revision }).payload_sha256 },
    });
    const from = prepared.from ?? { email: account.email };
    return {
      status: 'draft_saved',
      account_id: account.id,
      draft_id: draftId,
      revision: draft.revision,
      mode: prepared.mode,
      subject: prepared.subject,
      to: prepared.to.map(formatAddress),
      cc: prepared.cc.map(formatAddress),
      bcc: prepared.bcc.map(formatAddress),
      body_preview: bodyPreview(prepared.bodyText, 400),
      attachments: prepared.attachments.map((att) => ({ filename: att.filename, content_type: att.contentType, size: att.size })),
    };
  }

  private auditConfirmation(account: AccountConfig, action: 'send' | 'send_draft', decision: string, result: string, payload: ConfirmPayload, target?: string): void {
    this.store.appendAudit({
      accountId: account.id,
      action: `mail_${action}`,
      target: target ?? null,
      decision,
      result,
      detail: { payloadSha256: payload.payload_sha256, subject: payload.subject, recipientCount: payload.to.length + payload.cc.length + payload.bcc.length },
    });
  }

  private async authorizeSend(
    account: AccountConfig,
    action: 'send' | 'send_draft',
    prepared: PreparedOutbound,
    extra: { draftId?: string; draftRevision?: string },
    confirmer?: Confirmer,
  ): Promise<ConfirmPayload> {
    const payload = buildConfirmPayload(account, action, prepared, extra);
    const target = extra.draftId ?? payload.to.join(', ');
    if (account.sendPolicy === 'host') {
      this.store.appendAudit({
        accountId: account.id,
        action: `mail_${action}`,
        target: target.slice(0, 200),
        decision: 'policy:host',
        result: 'proceeding',
        detail: { payloadSha256: payload.payload_sha256 },
      });
      return payload;
    }
    if (!confirmer) {
      this.auditConfirmation(account, action, 'confirm:unsupported', 'blocked', payload, target);
      throw new MailMcpError('CONFIRMATION_UNSUPPORTED', 'This account requires explicit confirmation, but the MCP host does not support elicitation. No message was sent.', {
        hint: 'Use an MCP client with elicitation support, or change the account send policy in the local CLI: `mail-mcp account policy <account_id> host`.',
      });
    }
    let decision: ConfirmDecision;
    try {
      decision = await confirmer({ action, account: { id: account.id, email: account.email }, payload });
    } catch (error) {
      if (error instanceof MailMcpError && error.code === 'CONFIRM_TIMEOUT') decision = 'timeout';
      else throw error;
    }
    if (decision === 'unsupported') {
      this.auditConfirmation(account, action, 'confirm:unsupported', 'blocked', payload, target);
      throw new MailMcpError('CONFIRMATION_UNSUPPORTED', 'This account requires explicit confirmation, but the MCP host does not support elicitation. No message was sent.', {
        hint: 'Use an MCP client with elicitation support, or change the account send policy in the local CLI: `mail-mcp account policy <account_id> host`.',
      });
    }
    if (decision === 'timeout') {
      this.auditConfirmation(account, action, 'confirm:timeout', 'blocked', payload, target);
      throw new MailMcpError('CONFIRM_TIMEOUT', 'Confirmation timed out. No message was sent.');
    }
    if (decision !== 'accept') {
      const label = decision === 'cancel' ? 'confirm:cancel' : 'confirm:decline';
      this.auditConfirmation(account, action, label, 'declined', payload, target);
      throw new MailMcpError(
        'SEND_DECLINED',
        decision === 'cancel'
          ? 'The user cancelled the send. No message was sent.'
          : action === 'send_draft'
            ? 'The user declined the send. No message was sent; the draft is unchanged.'
            : 'The user declined the send. No message was sent and no draft was saved.',
      );
    }
    this.auditConfirmation(account, action, 'confirm:accept', 'approved', payload, target);
    return payload;
  }

  private parseStoredReceipt(record: OutboxRecord): SendReceipt {
    if (!record.receiptJson) throw new MailMcpError('INTERNAL_ERROR', 'Outbox record is missing its receipt.');
    try {
      return JSON.parse(record.receiptJson) as SendReceipt;
    } catch {
      throw new MailMcpError('INTERNAL_ERROR', 'Outbox receipt is malformed.');
    }
  }

  private async executeOutboxSend(input: {
    account: AccountConfig;
    kind: 'send' | 'send_draft';
    idempotencyKey: string;
    payloadHash: string;
    run: () => Promise<SendReceipt>;
  }): Promise<{ receipt: SendReceipt; deduplicated: boolean; outboxId: string }> {
    const { account, kind, idempotencyKey, payloadHash } = input;
    const existing = this.store.getOutboxByKey(idempotencyKey);
    if (existing) {
      if (existing.accountId !== account.id) {
        throw new MailMcpError('VALIDATION_ERROR', 'idempotency_key belongs to a different account.');
      }
      if (existing.payloadHash !== payloadHash && existing.status !== 'failed') {
        throw new MailMcpError('VALIDATION_ERROR', 'idempotency_key was already used with a different message payload. Use a new key for a new message.');
      }
      if (existing.status === 'submitted') {
        this.store.appendAudit({
          accountId: account.id,
          action: `mail_${kind}`,
          target: existing.id,
          decision: 'idempotency',
          result: 'deduplicated',
          detail: { idempotencyKey, payloadSha256: payloadHash },
        });
        return { receipt: this.parseStoredReceipt(existing), deduplicated: true, outboxId: existing.id };
      }
      if (existing.status === 'pending' || existing.status === 'unknown') {
        if (existing.status === 'pending') {
          this.store.finishOutbox(existing.id, {
            status: 'unknown',
            errorCode: 'DELIVERY_UNKNOWN',
            errorMessage: 'A previous send attempt with this idempotency key did not finish.',
          });
        }
        throw new MailMcpError('DELIVERY_UNKNOWN', 'A previous send attempt with this idempotency key has unknown delivery status and will not be retried automatically.', {
          hint: 'Check Sent / Drafts before sending again with a new key.',
        });
      }
    }

    const begun = this.store.beginOutbox({ idempotencyKey, accountId: account.id, kind, payloadHash });
    const record = begun.record;
    if (existing && existing.status === 'failed') {
      this.store.finishOutbox(record.id, { status: 'pending' });
    }
    try {
      const receipt = await input.run();
      this.store.finishOutbox(record.id, {
        status: 'submitted',
        ...(receipt.providerMessageId ? { providerMessageId: receipt.providerMessageId } : {}),
        receipt,
      });
      this.store.appendAudit({
        accountId: account.id,
        action: `mail_${kind}`,
        target: record.id,
        decision: null,
        result: 'submitted',
        detail: {
          idempotencyKey,
          payloadSha256: payloadHash,
          sentCopySynced: receipt.sentCopySynced,
          ...(receipt.warnings?.length ? { warnings: receipt.warnings } : {}),
        },
      });
      return { receipt, deduplicated: false, outboxId: record.id };
    } catch (error) {
      if (error instanceof MailMcpError && error.code === 'DELIVERY_UNKNOWN') {
        this.store.finishOutbox(record.id, {
          status: 'unknown',
          errorCode: error.code,
          errorMessage: error.message,
        });
        this.store.appendAudit({
          accountId: account.id,
          action: `mail_${kind}`,
          target: record.id,
          decision: null,
          result: 'unknown',
          detail: { idempotencyKey, payloadSha256: payloadHash },
        });
        throw error;
      }
      const code = error instanceof MailMcpError ? error.code : 'INTERNAL_ERROR';
      const message = error instanceof Error ? error.message : String(error);
      this.store.finishOutbox(record.id, {
        status: 'failed',
        errorCode: code,
        errorMessage: message,
      });
      this.store.appendAudit({
        accountId: account.id,
        action: `mail_${kind}`,
        target: record.id,
        decision: null,
        result: 'failed',
        detail: { idempotencyKey, payloadSha256: payloadHash, errorCode: code },
      });
      throw error;
    }
  }

  private toSendResult(
    account: AccountConfig,
    outcome: { receipt: SendReceipt; deduplicated: boolean; outboxId: string },
    extra: { idempotencyKey?: string; draftId?: string },
  ): SendToolResult {
    return {
      status: 'sent',
      account_id: account.id,
      rfc_message_id: outcome.receipt.rfcMessageId,
      ...(outcome.receipt.providerMessageId ? { provider_message_id: outcome.receipt.providerMessageId } : {}),
      sent_at: outcome.receipt.sentAt,
      sent_copy_synced: outcome.receipt.sentCopySynced,
      ...(outcome.receipt.warnings?.length ? { warnings: outcome.receipt.warnings } : {}),
      deduplicated: outcome.deduplicated,
      outbox_id: outcome.outboxId,
      ...(extra.idempotencyKey ? { idempotency_key: extra.idempotencyKey } : {}),
      ...(extra.draftId ? { draft_id: extra.draftId } : {}),
    };
  }

  async send(input: SendToolInput, options: { confirm?: Confirmer } = {}): Promise<SendToolResult> {
    const { account, prepared, adapter } = await this.prepareCompose(input);
    let idempotencyKey = input.idempotency_key;
    if (idempotencyKey !== undefined) {
      if (typeof idempotencyKey !== 'string' || !/^[A-Za-z0-9._:-]{8,200}$/.test(idempotencyKey)) {
        throw new MailMcpError('VALIDATION_ERROR', 'idempotency_key must be 8-200 characters of letters, digits, dot, colon, underscore or hyphen.');
      }
    } else {
      idempotencyKey = `send:${randomUUID()}`;
    }
    const payload = await this.authorizeSend(account, 'send', prepared, {}, options.confirm);
    const outcome = await this.executeOutboxSend({
      account,
      kind: 'send',
      idempotencyKey,
      payloadHash: payload.payload_sha256,
      run: () => adapter.send(account, prepared, idempotencyKey!),
    });
    return this.toSendResult(account, outcome, { idempotencyKey });
  }

  async sendDraft(input: SendDraftInput, options: { confirm?: Confirmer } = {}): Promise<SendToolResult> {
    const { account, rawRef } = this.accountFromId('drf', input.draft_id);
    const idempotencyKey = `draft:${input.draft_id}:${input.revision}`;
    const existing = this.store.getOutboxByKey(idempotencyKey);
    if (existing) {
      if (existing.accountId !== account.id) {
        throw new MailMcpError('VALIDATION_ERROR', 'draft_id belongs to a different account.');
      }
      if (existing.status === 'submitted') {
        this.store.appendAudit({
          accountId: account.id,
          action: 'mail_send_draft',
          target: existing.id,
          decision: 'idempotency',
          result: 'deduplicated',
          detail: { draftId: input.draft_id, revision: input.revision },
        });
        return this.toSendResult(
          account,
          { receipt: this.parseStoredReceipt(existing), deduplicated: true, outboxId: existing.id },
          { draftId: input.draft_id },
        );
      }
      if (existing.status === 'pending' || existing.status === 'unknown') {
        if (existing.status === 'pending') {
          this.store.finishOutbox(existing.id, {
            status: 'unknown',
            errorCode: 'DELIVERY_UNKNOWN',
            errorMessage: 'A previous send attempt with this draft revision did not finish.',
          });
        }
        throw new MailMcpError('DELIVERY_UNKNOWN', 'A previous send attempt for this draft revision has unknown delivery status and will not be retried automatically.', {
          hint: 'Check Sent / Drafts before sending the draft again.',
        });
      }
    }
    const adapter = this.adapterFor(account);
    const current = await adapter.getDraft(account, rawRef);
    if (current.revision !== input.revision) {
      throw new MailMcpError('DRAFT_CHANGED', 'The draft was modified after the revision you provided; no message was sent.', {
        hint: 'Read the draft revision again before sending.',
      });
    }
    const payload = await this.authorizeSend(account, 'send_draft', current.prepared, {
      draftId: input.draft_id,
      draftRevision: current.revision,
    }, options.confirm);
    const outcome = await this.executeOutboxSend({
      account,
      kind: 'send_draft',
      idempotencyKey,
      payloadHash: payload.payload_sha256,
      run: () => adapter.sendDraft(account, rawRef, current.revision),
    });
    return this.toSendResult(account, outcome, { draftId: input.draft_id });
  }

  async organize(input: OrganizeInput): Promise<OrganizeToolResult> {
    if (!input.message_ids || input.message_ids.length === 0) {
      throw new MailMcpError('VALIDATION_ERROR', 'message_ids must contain at least one id.');
    }
    const validActions: OrganizeAction[] = ['mark_read', 'mark_unread', 'star', 'unstar', 'archive', 'trash', 'move', 'apply_label', 'remove_label'];
    if (!validActions.includes(input.action)) {
      throw new MailMcpError('VALIDATION_ERROR', `Unsupported action: ${String(input.action)}`);
    }
    const first = this.accountFromId('msg', input.message_ids[0]!, input.account_id);
    const account = first.account;
    const rawRefs: string[] = [];
    for (const id of input.message_ids) {
      const decoded = decodeId('msg', id);
      if (decoded.accountId !== account.id) {
        throw new MailMcpError('VALIDATION_ERROR', 'All message_ids must belong to the same account.');
      }
      rawRefs.push(decoded.ref);
    }
    let targetFolderRef: string | undefined;
    if (input.target_folder_id) {
      const decoded = decodeId('fld', input.target_folder_id);
      if (decoded.accountId !== account.id) {
        throw new MailMcpError('VALIDATION_ERROR', 'target_folder_id does not belong to the selected account.');
      }
      targetFolderRef = decoded.ref;
    }
    if (input.action === 'move' && !targetFolderRef) {
      throw new MailMcpError('VALIDATION_ERROR', 'target_folder_id is required for move.');
    }
    const result = await this.adapterFor(account).organize(account, rawRefs, {
      action: input.action,
      ...(targetFolderRef ? { targetFolderRef } : {}),
      ...(input.label ? { label: input.label } : {}),
    });
    const idByRaw = new Map<string, string>();
    rawRefs.forEach((raw, index) => idByRaw.set(raw, input.message_ids[index]!));
    const succeeded = result.succeeded.map((raw) => idByRaw.get(raw) ?? raw);
    this.store.appendAudit({
      accountId: account.id,
      action: 'mail_organize',
      target: account.id,
      decision: input.action,
      result: result.failed.length === 0 ? 'ok' : 'partial',
      detail: { requested: input.message_ids.length, succeeded: succeeded.length, failed: result.failed.length },
    });
    return { account_id: account.id, succeeded, failed: result.failed };
  }

  async verifyAccount(accountId: string): Promise<void> {
    const account = this.resolveAccount(accountId);
    await this.adapterFor(account).verify(account);
  }
}
