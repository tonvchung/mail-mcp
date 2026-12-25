import { ImapFlow, type ListResponse, type MessageAddressObject, type SearchObject } from 'imapflow';
import nodemailer from 'nodemailer';
import { MailMcpError, redactSecrets } from '../../core/errors.js';
import { htmlToText, sanitizeHtml } from '../../core/html.js';
import {
  normalizeMessageIdHeader,
  parseDateOrThrow,
  sha256Hex,
  truncateText,
} from '../../core/text.js';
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
import type { CredentialStore } from '../../auth/credentials.js';
import { parseStoredCredential } from '../../auth/oauth.js';
import type { BodyWindow, MailAdapter, RawThread } from '../adapter.js';
import { buildPreparedOutbound, preparedFullAttachments, preparedMessageId } from '../compose.js';
import { buildMime } from '../mime.js';
import { parseRawMime } from '../rawMessage.js';

const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const DEFAULT_BODY_CHARS = 20_000;

interface ImapMessageRef {
  f: string;
  u: number;
  v: string;
}

function parseMessageRef(raw: string): ImapMessageRef {
  try {
    const parsed = JSON.parse(raw) as Partial<ImapMessageRef>;
    if (typeof parsed.f === 'string' && typeof parsed.u === 'number' && Number.isInteger(parsed.u) && parsed.u > 0 && typeof parsed.v === 'string' && parsed.v) {
      return { f: parsed.f, u: parsed.u, v: parsed.v };
    }
  } catch {
    // fall through
  }
  throw new MailMcpError('VALIDATION_ERROR', 'Malformed or stale IMAP message reference.');
}

function staleRefError(): MailMcpError {
  return new MailMcpError('NOT_FOUND', 'The message is no longer at this location (it was moved or deleted, or the mailbox changed).', {
    hint: 'Search again to get a fresh message id.',
  });
}

function toIsoDate(value: unknown, fallback = new Date(0).toISOString()): string {
  if (value instanceof Date && Number.isFinite(value.getTime())) return value.toISOString();
  if (typeof value === 'string' && value) {
    const ts = Date.parse(value);
    if (Number.isFinite(ts)) return new Date(ts).toISOString();
  }
  return fallback;
}

function envAddresses(list: MessageAddressObject[] | undefined): Address[] {
  const out: Address[] = [];
  for (const item of list ?? []) {
    const email = item.address?.trim().toLowerCase();
    if (!email) continue;
    out.push({ ...(item.name ? { name: item.name } : {}), email });
  }
  return out;
}

function structureHasAttachment(node: { disposition?: string; dispositionParameters?: Record<string, string>; childNodes?: unknown[] } | undefined): boolean {
  if (!node) return false;
  const disp = node.disposition?.toLowerCase();
  if (disp === 'attachment') return true;
  if (disp === 'inline' && node.dispositionParameters?.filename) return true;
  for (const child of (node.childNodes ?? []) as Array<typeof node>) {
    if (structureHasAttachment(child)) return true;
  }
  return false;
}

function threadKey(subject: string): string {
  let current = subject.trim();
  const prefix = /^(re|fwd?|回复|转发)\s*[:：]\s*/i;
  for (let i = 0; i < 10; i += 1) {
    const next = current.replace(prefix, '').trim();
    if (next === current) break;
    current = next;
  }
  return current.toLowerCase();
}

const ROLE_BY_SPECIAL_USE: Record<string, FolderRole> = {
  inbox: 'inbox',
  sent: 'sent',
  drafts: 'drafts',
  trash: 'trash',
  archive: 'archive',
  junk: 'spam',
};

function folderRole(folder: ListResponse): FolderRole {
  const special = folder.specialUse?.replace(/^\\/, '').toLowerCase();
  if (special && ROLE_BY_SPECIAL_USE[special]) return ROLE_BY_SPECIAL_USE[special]!;
  if (folder.path.toUpperCase() === 'INBOX') return 'inbox';
  const name = folder.name.trim().toLowerCase();
  if (/^(sent|sent items|sent messages|已发送)$/.test(name)) return 'sent';
  if (/^(drafts|草稿箱?)$/.test(name)) return 'drafts';
  if (/^(trash|deleted|deleted items|deleted messages|已删除)$/.test(name)) return 'trash';
  if (/^(junk|spam|junk e-?mail|垃圾邮件)$/.test(name)) return 'spam';
  if (/^(archive|archives|归档)$/.test(name)) return 'archive';
  return 'other';
}

function mapImapError(error: unknown): MailMcpError {
  if (error instanceof MailMcpError) return error;
  const err = error as { authenticationFailed?: boolean; code?: string; message?: string; responseText?: string };
  const message = redactSecrets(err?.message ?? String(error)).slice(0, 300);
  if (err?.authenticationFailed || /authenticationfailed|invalid credentials|login failed|auth/i.test(message)) {
    return new MailMcpError('AUTH_REQUIRED', `IMAP login was rejected: ${message}`, {
      hint: 'Use the mailbox authorization code / client-specific password and confirm IMAP is enabled for the account.',
    });
  }
  if (err?.code === 'NoConnection' || err?.code === 'ETIMEDOUT' || err?.code === 'ETIMEOUT' || err?.code === 'ECONNECTION' || err?.code === 'ECONNREFUSED' || err?.code === 'ENOTFOUND' || err?.code === 'ECONNRESET') {
    return new MailMcpError('PROVIDER_UNAVAILABLE', `Cannot reach the IMAP server: ${message}`, {
      hint: 'Check the host/port, network connectivity, and that IMAP is enabled.',
    });
  }
  if (/nonexistent|mailbox does not exist|mailbox not found|doesn't exist/i.test(message)) {
    return new MailMcpError('NOT_FOUND', `IMAP folder not found: ${message}`);
  }
  return new MailMcpError('PROVIDER_UNAVAILABLE', `IMAP error: ${message}`);
}

function mapSmtpError(error: unknown): MailMcpError {
  if (error instanceof MailMcpError) return error;
  const err = error as { code?: string; command?: string; responseCode?: number; response?: string; message?: string };
  const message = redactSecrets(err?.message ?? String(error)).slice(0, 300);
  if (err?.code === 'EAUTH') {
    return new MailMcpError('AUTH_REQUIRED', `SMTP login was rejected: ${message}`, {
      hint: 'Use the mailbox authorization code / client-specific password and confirm SMTP is enabled for the account.',
    });
  }
  if (err?.code === 'EENVELOPE' || err?.code === 'EMESSAGE') {
    return new MailMcpError('VALIDATION_ERROR', `SMTP rejected the message: ${message}`);
  }
  const networkCodes = ['ETIMEDOUT', 'ETIMEOUT', 'ESOCKET', 'ECONNECTION', 'ECONNRESET', 'EPIPE', 'ECONNREFUSED', 'ENOTFOUND'];
  const ambiguous = err?.command === 'DATA' || (!err?.responseCode && networkCodes.includes(err?.code ?? ''));
  if (ambiguous) {
    return new MailMcpError(
      'DELIVERY_UNKNOWN',
      'SMTP connection ended during or after message submission; the message may have been sent.',
      { hint: 'Check Sent / Drafts before retrying. Do not resend blindly.' },
    );
  }
  return new MailMcpError('PROVIDER_UNAVAILABLE', `SMTP send failed: ${message}`, {
    hint: 'Check the SMTP host/port and network connectivity.',
  });
}

export class ImapSmtpAdapter implements MailAdapter {
  readonly capabilities: AdapterCapabilities = {
    search: 'partial',
    threads: 'synthetic',
    labels: false,
    trash: 'move',
    archive: true,
    drafts: 'append',
    maxAttachmentBytes: MAX_ATTACHMENT_BYTES,
  };

  constructor(private readonly credentials: CredentialStore) {}

  private async getPassword(account: AccountConfig): Promise<string> {
    const raw = await this.credentials.get(account.credentialRef);
    const cred = parseStoredCredential(raw);
    if (!cred || cred.type !== 'password') {
      throw new MailMcpError('AUTH_REQUIRED', 'No mailbox password / authorization code is stored for this account.', {
        hint: 'Re-run `mail-mcp account add ...` or `mail-mcp account set-password <account_id>`.',
      });
    }
    return cred.password;
  }

  private createClient(account: AccountConfig, password: string): ImapFlow {
    const imap = account.imap;
    if (!imap) throw new MailMcpError('CONFIG_ERROR', `IMAP endpoint is not configured for account ${account.id}.`);
    const secure = imap.security === 'ssl';
    return new ImapFlow({
      host: imap.host,
      port: imap.port,
      secure,
      ...(secure ? {} : { doSTARTTLS: true }),
      auth: { user: account.username ?? account.email, pass: password },
      clientInfo: { name: 'mail-mcp', version: '0.1.2', vendor: 'mail-mcp' },
      logger: false,
      disableAutoIdle: true,
      tls: { rejectUnauthorized: true, minVersion: 'TLSv1.2' },
    });
  }

  private async withImap<T>(account: AccountConfig, fn: (client: ImapFlow, password: string) => Promise<T>): Promise<T> {
    const password = await this.getPassword(account);
    const client = this.createClient(account, password);
    client.on('error', () => undefined);
    try {
      await client.connect();
      return await fn(client, password);
    } catch (error) {
      throw mapImapError(error);
    } finally {
      try {
        await client.logout();
      } catch {
        try {
          client.close();
        } catch {
          // ignore close failures
        }
      }
    }
  }

  private async withMailbox<T>(
    account: AccountConfig,
    folderPath: string,
    expectedUidValidity: string | null,
    fn: (client: ImapFlow, mailbox: Exclude<ImapFlow['mailbox'], false | null | undefined>) => Promise<T>,
  ): Promise<T> {
    return this.withImap(account, async (client) => {
      const lock = await client.getMailboxLock(folderPath);
      try {
        const mailbox = client.mailbox;
        if (!mailbox) throw new MailMcpError('PROVIDER_UNAVAILABLE', 'IMAP mailbox could not be opened.');
        if (expectedUidValidity !== null && String(mailbox.uidValidity) !== expectedUidValidity) {
          throw staleRefError();
        }
        return await fn(client, mailbox);
      } finally {
        lock.release();
      }
    });
  }

  async verify(account: AccountConfig): Promise<void> {
    await this.withImap(account, async (client) => {
      const folders = await client.list();
      if (!folders.some((folder) => folderRole(folder) === 'inbox')) {
        throw new MailMcpError('PROVIDER_UNAVAILABLE', 'IMAP login succeeded but no INBOX folder was found.');
      }
    });
    const password = await this.getPassword(account);
    const transport = this.createTransport(account, password);
    try {
      await transport.verify();
    } catch (error) {
      throw mapSmtpError(error);
    } finally {
      transport.close();
    }
  }

  private createTransport(account: AccountConfig, password: string) {
    const smtp = account.smtp;
    if (!smtp) throw new MailMcpError('CONFIG_ERROR', `SMTP endpoint is not configured for account ${account.id}.`);
    const secure = smtp.security === 'ssl';
    return nodemailer.createTransport({
      host: smtp.host,
      port: smtp.port,
      secure,
      ...(secure ? {} : { requireTLS: true }),
      auth: { user: account.username ?? account.email, pass: password },
      tls: { rejectUnauthorized: true, minVersion: 'TLSv1.2', servername: smtp.host },
      connectionTimeout: 20_000,
      greetingTimeout: 15_000,
      socketTimeout: 45_000,
      logger: false,
      debug: false,
    });
  }

  private async smtpSend(account: AccountConfig, password: string, raw: Buffer, envelope: { from: string; to: string[] }): Promise<void> {
    const transport = this.createTransport(account, password);
    try {
      await transport.sendMail({ envelope, raw });
    } catch (error) {
      throw mapSmtpError(error);
    } finally {
      transport.close();
    }
  }

  async listFolders(account: AccountConfig): Promise<RawFolder[]> {
    return this.withImap(account, async (client) => {
      const folders = await client.list();
      return folders.map((folder) => ({
        ref: folder.path,
        name: folder.path.toUpperCase() === 'INBOX' ? 'INBOX' : folder.name,
        role: folderRole(folder),
        parentRef: folder.parentPath || null,
      }));
    });
  }

  private summaryFromFetched(
    fetched: {
      uid: number;
      envelope?: { date?: Date | string; subject?: string; from?: MessageAddressObject[]; to?: MessageAddressObject[]; cc?: MessageAddressObject[] };
      flags?: Set<string>;
      internalDate?: Date | string;
      bodyStructure?: { disposition?: string; dispositionParameters?: Record<string, string>; childNodes?: unknown[] };
    },
    folderPath: string,
    uidValidity: string,
  ): RawMessageSummary {
    const flags = fetched.flags ?? new Set<string>();
    const subject = fetched.envelope?.subject ?? '';
    return {
      ref: JSON.stringify({ f: folderPath, u: fetched.uid, v: uidValidity }),
      threadRef: JSON.stringify({ t: 's', s: threadKey(subject), f: folderPath }),
      folderRef: folderPath,
      subject,
      from: envAddresses(fetched.envelope?.from),
      to: envAddresses(fetched.envelope?.to),
      cc: envAddresses(fetched.envelope?.cc),
      date: toIsoDate(fetched.internalDate ?? fetched.envelope?.date),
      snippet: '',
      unread: !flags.has('\\Seen'),
      flagged: flags.has('\\Flagged'),
      draft: flags.has('\\Draft'),
      answered: flags.has('\\Answered'),
      hasAttachments: structureHasAttachment(fetched.bodyStructure),
    };
  }

  async search(account: AccountConfig, query: SearchQuery): Promise<RawSearchResult> {
    if (query.label) {
      throw new MailMcpError('CAPABILITY_UNSUPPORTED', 'IMAP accounts do not support labels; use folder_id instead.');
    }
    const folderPath = query.folderRef ?? 'INBOX';
    let beforeUid: number | undefined;
    if (query.cursor) {
      const parsed = Number(query.cursor);
      if (!Number.isInteger(parsed) || parsed <= 0) throw new MailMcpError('VALIDATION_ERROR', 'Invalid search cursor for IMAP.');
      beforeUid = parsed;
    }
    const criteria: SearchObject = {};
    if (query.query?.trim()) criteria.text = query.query.trim();
    if (query.from) criteria.from = query.from;
    if (query.to) criteria.to = query.to;
    if (query.subject) criteria.subject = query.subject;
    if (query.since) criteria.since = parseDateOrThrow(query.since, 'since');
    if (query.before) criteria.before = parseDateOrThrow(query.before, 'before');
    if (query.unread === true) criteria.seen = false;
    if (query.unread === false) criteria.seen = true;
    if (query.flagged === true) criteria.flagged = true;
    if (query.flagged === false) criteria.flagged = false;
    if (Object.keys(criteria).length === 0) criteria.all = true;

    const limit = Math.min(200, Math.max(1, query.limit));
    return this.withMailbox(account, folderPath, null, async (client, mailbox) => {
      const uidValidity = String(mailbox.uidValidity);
      const found = await client.search(criteria, { uid: true });
      const allUids = (Array.isArray(found) ? found : [])
        .filter((uid) => (beforeUid === undefined ? true : uid < beforeUid))
        .sort((a, b) => b - a);
      const pageUids = allUids.slice(0, limit);
      if (pageUids.length === 0) return { messages: [] };
      const fetched = await client.fetchAll(
        pageUids,
        { uid: true, envelope: true, flags: true, internalDate: true, size: true, bodyStructure: true },
        { uid: true },
      );
      let messages = fetched
        .map((item) => this.summaryFromFetched(item, folderPath, uidValidity))
        .sort((a, b) => parseMessageRef(b.ref).u - parseMessageRef(a.ref).u);
      if (query.hasAttachment !== undefined) {
        messages = messages.filter((item) => Boolean(item.hasAttachments) === query.hasAttachment);
      }
      const lastPageUid = pageUids[pageUids.length - 1];
      const nextCursor = allUids.length > limit && lastPageUid !== undefined ? String(lastPageUid) : undefined;
      return { messages, ...(nextCursor ? { nextCursor } : {}) };
    });
  }

  private async fetchSource(client: ImapFlow, uid: number) {
    const fetched = await client.fetchOne(
      String(uid),
      { uid: true, source: true, flags: true, envelope: true, internalDate: true, size: true },
      { uid: true },
    );
    if (!fetched || !fetched.source) throw new MailMcpError('NOT_FOUND', 'Message not found in the mailbox.');
    return { ...fetched, source: fetched.source };
  }

  private async buildDetail(
    source: Buffer,
    meta: { flags?: Set<string>; internalDate?: Date | string },
    folderPath: string,
    uid: number,
    uidValidity: string,
    window?: BodyWindow,
  ): Promise<RawMessageDetail> {
    const parsed = await parseRawMime(source);
    const flags = meta.flags ?? new Set<string>();
    const html = parsed.html ? sanitizeHtml(parsed.html) : undefined;
    const textSource = parsed.text || (parsed.html ? htmlToText(parsed.html) : '');
    const maxChars = Math.max(500, Math.min(100_000, window?.maxChars ?? DEFAULT_BODY_CHARS));
    const slice = truncateText(textSource, Math.max(0, window?.offset ?? 0), maxChars);
    const attachments: RawAttachmentMeta[] = parsed.attachments.map((att, index) => ({
      ref: JSON.stringify({ f: folderPath, u: uid, v: uidValidity, i: index, n: att.filename, t: att.contentType }),
      filename: att.filename,
      contentType: att.contentType,
      size: att.size,
    }));
    const ref: ImapMessageRef = { f: folderPath, u: uid, v: uidValidity };
    return {
      ref: JSON.stringify(ref),
      threadRef: JSON.stringify({ t: 's', s: threadKey(parsed.subject), f: folderPath }),
      folderRef: folderPath,
      subject: parsed.subject,
      from: parsed.from,
      to: parsed.to,
      cc: parsed.cc,
      date: toIsoDate(meta.internalDate ?? parsed.headers.date),
      snippet: textSource.replace(/\s+/g, ' ').trim().slice(0, 200),
      unread: !flags.has('\\Seen'),
      flagged: flags.has('\\Flagged'),
      draft: flags.has('\\Draft'),
      answered: flags.has('\\Answered'),
      hasAttachments: attachments.length > 0,
      bodyText: slice.text,
      ...(html ? { bodyHtml: html } : {}),
      ...(slice.truncated ? { bodyTruncated: true } : {}),
      ...(slice.nextOffset !== undefined ? { nextOffset: slice.nextOffset } : {}),
      attachments,
      headers: parsed.headers,
      ...(parsed.messageId ? { rfcMessageId: parsed.messageId } : {}),
      ...(parsed.references.length ? { references: parsed.references } : {}),
    };
  }

  async getMessage(account: AccountConfig, ref: string, window?: BodyWindow): Promise<RawMessageDetail> {
    const parsedRef = parseMessageRef(ref);
    return this.withMailbox(account, parsedRef.f, parsedRef.v, async (client, mailbox) => {
      const fetched = await this.fetchSource(client, parsedRef.u);
      return this.buildDetail(fetched.source, { flags: fetched.flags, internalDate: fetched.internalDate }, parsedRef.f, parsedRef.u, String(mailbox.uidValidity), window);
    });
  }

  async getThread(account: AccountConfig, ref: string, window?: BodyWindow): Promise<RawThread> {
    let parsedRef: { t?: string; s?: string; f?: string };
    try {
      parsedRef = JSON.parse(ref) as typeof parsedRef;
    } catch {
      throw new MailMcpError('VALIDATION_ERROR', 'Malformed IMAP thread reference.');
    }
    if (!parsedRef.f) throw new MailMcpError('VALIDATION_ERROR', 'Malformed IMAP thread reference.');
    const folder = parsedRef.f;
    const key = parsedRef.s ?? '';
    return this.withMailbox(account, folder, null, async (client, mailbox) => {
      const uidValidity = String(mailbox.uidValidity);
      const criteria: SearchObject = key ? { subject: key } : { all: true };
      const found = await client.search(criteria, { uid: true });
      const uids = (Array.isArray(found) ? found : []).sort((a, b) => a - b).slice(-30);
      const messages: RawMessageDetail[] = [];
      for (const uid of uids) {
        const fetched = await this.fetchSource(client, uid);
        const detail = await this.buildDetail(fetched.source, { flags: fetched.flags, internalDate: fetched.internalDate }, folder, uid, uidValidity, window);
        if (threadKey(detail.subject) === key || detail.subject.trim().toLowerCase() === key) messages.push(detail);
      }
      return { ref, subject: messages[0]?.subject ?? '', messages };
    });
  }

  async getAttachment(account: AccountConfig, ref: string): Promise<AttachmentContent> {
    let parsed: { f?: string; u?: number; v?: string; i?: number; n?: string; t?: string };
    try {
      parsed = JSON.parse(ref) as typeof parsed;
    } catch {
      throw new MailMcpError('VALIDATION_ERROR', 'Malformed IMAP attachment reference.');
    }
    if (!parsed.f || typeof parsed.u !== 'number' || !parsed.v || typeof parsed.i !== 'number') {
      throw new MailMcpError('VALIDATION_ERROR', 'Malformed IMAP attachment reference.');
    }
    const attachmentRef: ImapMessageRef = { f: parsed.f, u: parsed.u, v: parsed.v };
    const index = parsed.i;
    return this.withMailbox(account, attachmentRef.f, attachmentRef.v, async (client) => {
      const fetched = await this.fetchSource(client, attachmentRef.u);
      const raw = await parseRawMime(fetched.source);
      const attachment = raw.attachments[index];
      if (!attachment) throw new MailMcpError('NOT_FOUND', 'Attachment not found in the message.');
      return {
        filename: attachment.filename,
        contentType: attachment.contentType,
        size: attachment.size,
        data: attachment.content,
      };
    });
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
    if (source?.rfcMessageId) {
      providerData.inReplyTo = source.rfcMessageId;
      providerData.references = [...(source.references ?? []), source.rfcMessageId];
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

  private async buildRawFromPrepared(account: AccountConfig, prepared: PreparedOutbound, keepBcc: boolean): Promise<{ raw: Buffer; envelope: { from: string; to: string[] } }> {
    const from = prepared.from ?? { email: account.email.toLowerCase() };
    const data = prepared.providerData ?? {};
    const raw = await buildMime(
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
    return {
      raw,
      envelope: { from: from.email, to: [...prepared.to, ...prepared.cc, ...prepared.bcc].map((addr) => addr.email) },
    };
  }

  private async findFolderPath(account: AccountConfig, role: FolderRole): Promise<string> {
    return this.withImap(account, async (client) => {
      const folders = await client.list();
      const match = folders.find((folder) => folderRole(folder) === role);
      if (!match) throw new MailMcpError('NOT_FOUND', `No "${role}" folder was found on the IMAP server.`);
      return match.path;
    });
  }

  async createDraft(account: AccountConfig, prepared: PreparedOutbound): Promise<DraftInfo> {
    const { raw } = await this.buildRawFromPrepared(account, prepared, true);
    const draftsPath = await this.findFolderPath(account, 'drafts');
    const messageId = preparedMessageId(prepared);
    const ref = await this.withMailbox(account, draftsPath, null, async (client, mailbox) => {
      const appended = await client.append(draftsPath, raw, ['\\Draft']);
      if (appended === false) throw new MailMcpError('PROVIDER_UNAVAILABLE', 'IMAP server rejected saving the draft.');
      let uid = appended.uid;
      if (uid === undefined) {
        const found = await client.search({ header: { 'Message-ID': messageId } }, { uid: true });
        const list = Array.isArray(found) ? found : [];
        uid = list.length > 0 ? Math.max(...list) : undefined;
      }
      if (uid === undefined) throw new MailMcpError('PROVIDER_UNAVAILABLE', 'Draft was appended but its UID could not be determined.');
      return JSON.stringify({ f: draftsPath, u: uid, v: String(mailbox.uidValidity) });
    });
    return { ref, revision: sha256Hex(raw), prepared };
  }

  async getDraft(account: AccountConfig, draftRef: string): Promise<DraftInfo> {
    const parsedRef = parseMessageRef(draftRef);
    return this.withMailbox(account, parsedRef.f, parsedRef.v, async (client, mailbox) => {
      const fetched = await this.fetchSource(client, parsedRef.u);
      const parsed = await parseRawMime(fetched.source);
      const self: Address = { email: account.email.toLowerCase(), ...(account.displayName ? { name: account.displayName } : {}) };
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
      return { ref: draftRef, revision: sha256Hex(fetched.source), prepared };
    });
  }

  private async appendToSent(account: AccountConfig, password: string, raw: Buffer): Promise<{ ok: boolean; error?: string }> {
    try {
      await this.withImapWithPassword(account, password, async (client) => {
        const folders = await client.list();
        const sent = folders.find((folder) => folderRole(folder) === 'sent');
        if (!sent) throw new MailMcpError('NOT_FOUND', 'Sent folder was not found.');
        const appended = await client.append(sent.path, raw, ['\\Seen']);
        if (appended === false) throw new MailMcpError('PROVIDER_UNAVAILABLE', 'IMAP server rejected appending to Sent.');
      });
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  private async withImapWithPassword<T>(account: AccountConfig, password: string, fn: (client: ImapFlow) => Promise<T>): Promise<T> {
    const client = this.createClient(account, password);
    client.on('error', () => undefined);
    try {
      await client.connect();
      return await fn(client);
    } catch (error) {
      throw mapImapError(error);
    } finally {
      try {
        await client.logout();
      } catch {
        try {
          client.close();
        } catch {
          // ignore
        }
      }
    }
  }

  async sendDraft(account: AccountConfig, draftRef: string, expectedRevision: string): Promise<SendReceipt> {
    const ref = parseMessageRef(draftRef);
    const fetched = await this.withMailbox(account, ref.f, ref.v, async (client, mailbox) => {
      const message = await this.fetchSource(client, ref.u);
      return { source: message.source, uidValidity: String(mailbox.uidValidity) };
    });
    if (sha256Hex(fetched.source) !== expectedRevision) {
      throw new MailMcpError('DRAFT_CHANGED', 'The draft was modified after it was reviewed; no message was sent.', {
        hint: 'Re-read the draft and confirm again.',
      });
    }
    const parsed = await parseRawMime(fetched.source);
    const self: Address = { email: account.email.toLowerCase(), ...(account.displayName ? { name: account.displayName } : {}) };
    const from = parsed.from[0] ?? self;
    const html = parsed.html ? sanitizeHtml(parsed.html) : undefined;
    const rfcMessageId = parsed.messageId ?? preparedMessageId({ mode: 'new', from: null, to: [], cc: [], bcc: [], subject: '', bodyText: '', attachments: [] });
    const cleanRaw = await buildMime(
      {
        from,
        to: parsed.to,
        cc: parsed.cc,
        bcc: parsed.bcc,
        subject: parsed.subject,
        text: parsed.text || (parsed.html ? htmlToText(parsed.html) : ''),
        ...(html ? { html } : {}),
        attachments: parsed.attachments,
        messageId: rfcMessageId,
        ...(parsed.inReplyTo ? { inReplyTo: parsed.inReplyTo } : {}),
        ...(parsed.references.length ? { references: parsed.references } : {}),
      },
      { keepBcc: false },
    );
    const envelope = {
      from: from.email,
      to: [...parsed.to, ...parsed.cc, ...parsed.bcc].map((addr) => addr.email),
    };
    if (envelope.to.length === 0) {
      throw new MailMcpError('VALIDATION_ERROR', 'Draft has no recipients.');
    }
    const password = await this.getPassword(account);
    await this.smtpSend(account, password, cleanRaw, envelope);

    const warnings: string[] = [];
    let sentCopySynced = true;
    const appended = await this.appendToSent(account, password, cleanRaw);
    if (!appended.ok) {
      sentCopySynced = false;
      warnings.push(`SENT_SYNC_FAILED: message was sent, but saving a copy to Sent failed (${appended.error ?? 'unknown error'}). The draft was kept.`);
    } else {
      try {
        await this.withMailbox(account, ref.f, fetched.uidValidity, async (client) => {
          const ok = await client.messageDelete([ref.u], { uid: true });
          if (!ok) throw new MailMcpError('PROVIDER_UNAVAILABLE', 'IMAP server rejected deleting the sent draft.');
        });
      } catch (error) {
        warnings.push(`Message was sent, but the draft could not be removed from Drafts: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return {
      rfcMessageId,
      sentAt: new Date().toISOString(),
      sentCopySynced,
      ...(warnings.length ? { warnings } : {}),
    };
  }

  async send(account: AccountConfig, prepared: PreparedOutbound, _idempotencyKey: string): Promise<SendReceipt> {
    void _idempotencyKey;
    const { raw, envelope } = await this.buildRawFromPrepared(account, prepared, false);
    if (envelope.to.length === 0) throw new MailMcpError('VALIDATION_ERROR', 'Message has no recipients.');
    const password = await this.getPassword(account);
    await this.smtpSend(account, password, raw, envelope);
    const warnings: string[] = [];
    let sentCopySynced = true;
    const appended = await this.appendToSent(account, password, raw);
    if (!appended.ok) {
      sentCopySynced = false;
      warnings.push(`SENT_SYNC_FAILED: message was sent, but saving a copy to Sent failed (${appended.error ?? 'unknown error'}). Do not resend.`);
    }
    return {
      rfcMessageId: preparedMessageId(prepared),
      sentAt: new Date().toISOString(),
      sentCopySynced,
      ...(warnings.length ? { warnings } : {}),
    };
  }

  async organize(account: AccountConfig, refs: string[], request: OrganizeRequest): Promise<OrganizeResult> {
    if (refs.length === 0) return { succeeded: [], failed: [] };
    if (request.action === 'apply_label' || request.action === 'remove_label') {
      throw new MailMcpError('CAPABILITY_UNSUPPORTED', 'IMAP accounts do not support labels; use folders with the move action instead.');
    }
    if (request.action === 'move' && !request.targetFolderRef) {
      throw new MailMcpError('VALIDATION_ERROR', 'target_folder_id is required for move.');
    }
    let destination: string | undefined;
    if (request.action === 'archive') destination = await this.findFolderPath(account, 'archive');
    if (request.action === 'trash') destination = await this.findFolderPath(account, 'trash');
    if (request.action === 'move') destination = request.targetFolderRef;

    const groups = new Map<string, Array<{ raw: string; ref: ImapMessageRef }>>();
    const failed: OrganizeResult['failed'] = [];
    const succeeded: string[] = [];
    for (const raw of refs) {
      try {
        const ref = parseMessageRef(raw);
        const key = ref.f;
        const list = groups.get(key) ?? [];
        list.push({ raw, ref });
        groups.set(key, list);
      } catch (error) {
        failed.push({ ref: raw, code: error instanceof MailMcpError ? error.code : 'VALIDATION_ERROR', message: error instanceof Error ? error.message : String(error) });
      }
    }

    for (const [folderPath, items] of groups) {
      try {
        await this.withMailbox(account, folderPath, null, async (client, mailbox) => {
          const uidValidity = String(mailbox.uidValidity);
          for (const item of items) {
            try {
              if (item.ref.v !== uidValidity) throw staleRefError();
              let ok = false;
              switch (request.action) {
                case 'mark_read':
                  ok = await client.messageFlagsAdd([item.ref.u], ['\\Seen'], { uid: true });
                  break;
                case 'mark_unread':
                  ok = await client.messageFlagsRemove([item.ref.u], ['\\Seen'], { uid: true });
                  break;
                case 'star':
                  ok = await client.messageFlagsAdd([item.ref.u], ['\\Flagged'], { uid: true });
                  break;
                case 'unstar':
                  ok = await client.messageFlagsRemove([item.ref.u], ['\\Flagged'], { uid: true });
                  break;
                case 'archive':
                case 'trash':
                case 'move': {
                  const moved = await client.messageMove([item.ref.u], destination!, { uid: true });
                  ok = Boolean(moved);
                  break;
                }
                default:
                  throw new MailMcpError('CAPABILITY_UNSUPPORTED', `Unsupported action: ${String(request.action)}`);
              }
              if (!ok) throw new MailMcpError('PROVIDER_UNAVAILABLE', 'IMAP server rejected the operation.');
              succeeded.push(item.raw);
            } catch (error) {
              failed.push({
                ref: item.raw,
                code: error instanceof MailMcpError ? error.code : 'INTERNAL_ERROR',
                message: error instanceof Error ? error.message : String(error),
              });
            }
          }
        });
      } catch (error) {
        if (error instanceof MailMcpError && (error.code === 'AUTH_REQUIRED' || error.code === 'VALIDATION_ERROR')) throw error;
        for (const item of items) {
          if (!succeeded.includes(item.raw) && !failed.some((f) => f.ref === item.raw)) {
            failed.push({ ref: item.raw, code: error instanceof MailMcpError ? error.code : 'INTERNAL_ERROR', message: error instanceof Error ? error.message : String(error) });
          }
        }
      }
    }
    return { succeeded, failed };
  }
}

