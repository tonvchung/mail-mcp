import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ConfigStore } from '../src/core/config.js';
import { MailMcpError } from '../src/core/errors.js';
import { MailService } from '../src/core/service.js';
import { MailStore } from '../src/core/store.js';
import { InMemoryCredentialStore } from '../src/auth/credentials.js';
import type { MailAdapter, BodyWindow, RawThread } from '../src/adapters/adapter.js';
import { buildPreparedOutbound, preparedMessageId } from '../src/adapters/compose.js';
import type {
  AccountConfig,
  AdapterCapabilities,
  AttachmentContent,
  ComposeInput,
  DraftInfo,
  OrganizeRequest,
  OrganizeResult,
  PreparedOutbound,
  ProviderKind,
  RawFolder,
  RawMessageDetail,
  RawSearchResult,
  SearchQuery,
  SendPolicy,
  SendReceipt,
} from '../src/core/types.js';

export function syntheticSource(account: AccountConfig, ref: string): RawMessageDetail {
  return {
    ref,
    threadRef: 'thread-1',
    date: '2026-12-01T08:00:00.000Z',
    subject: 'Original subject',
    from: [{ name: 'Alice', email: 'alice@example.org' }],
    to: [{ name: account.displayName ?? '', email: account.email }],
    cc: [{ email: 'bob@example.org' }],
    snippet: 'Original body',
    unread: true,
    flagged: false,
    hasAttachments: false,
    bodyText: 'Original body',
    attachments: [],
    rfcMessageId: '<original@example.org>',
    references: ['<root@example.org>'],
  };
}

export class FakeAdapter implements MailAdapter {
  readonly capabilities: AdapterCapabilities = {
    search: 'native',
    threads: 'native',
    labels: true,
    trash: 'move',
    archive: true,
    drafts: 'native',
    maxAttachmentBytes: 25 * 1024 * 1024,
  };

  preparedInputs: ComposeInput[] = [];
  drafts = new Map<string, PreparedOutbound>();
  draftCounter = 0;
  sendCounter = 0;
  sendCalls: Array<{ kind: 'send' | 'send_draft'; accountId: string; subject: string; to: string[]; attachments: number }> = [];
  sendDraftCalls = 0;
  organizeCalls: Array<{ accountId: string; refs: string[]; request: OrganizeRequest }> = [];
  nextSendError: Error | null = null;
  failSendErrorOnce = false;
  searchResult: RawSearchResult = { messages: [] };
  folders: RawFolder[] = [];
  attachment: AttachmentContent = {
    filename: 'file.txt',
    contentType: 'text/plain',
    size: 5,
    data: Buffer.from('hello'),
  };

  private consumeError(): Error | null {
    if (!this.nextSendError) return null;
    const error = this.nextSendError;
    if (this.failSendErrorOnce) this.nextSendError = null;
    return error;
  }

  async verify(): Promise<void> {
    return undefined;
  }

  async listFolders(): Promise<RawFolder[]> {
    return this.folders;
  }

  async search(_account: AccountConfig, _query: SearchQuery): Promise<RawSearchResult> {
    return this.searchResult;
  }

  async getMessage(account: AccountConfig, ref: string, _window?: BodyWindow): Promise<RawMessageDetail> {
    return syntheticSource(account, ref);
  }

  async getThread(account: AccountConfig, ref: string, _window?: BodyWindow): Promise<RawThread> {
    const message = syntheticSource(account, 'm1');
    return { ref, subject: message.subject, messages: [message] };
  }

  async getAttachment(): Promise<AttachmentContent> {
    return { ...this.attachment, data: Buffer.from(this.attachment.data) };
  }

  async prepareOutbound(account: AccountConfig, input: ComposeInput): Promise<PreparedOutbound> {
    this.preparedInputs.push(input);
    const source = input.mode === 'new' ? null : syntheticSource(account, input.sourceRef ?? 'm1');
    return buildPreparedOutbound({
      account,
      input,
      source,
      originalAttachments: [],
      maxAttachmentBytes: this.capabilities.maxAttachmentBytes,
      providerData: {},
    });
  }

  async createDraft(_account: AccountConfig, prepared: PreparedOutbound): Promise<DraftInfo> {
    this.draftCounter += 1;
    const ref = `draft-${this.draftCounter}`;
    this.drafts.set(ref, prepared);
    return { ref, revision: `rev-${this.draftCounter}`, prepared };
  }

  async getDraft(_account: AccountConfig, draftRef: string): Promise<DraftInfo> {
    const prepared = this.drafts.get(draftRef);
    if (!prepared) throw new MailMcpError('NOT_FOUND', 'Draft not found.');
    const revision = (prepared.providerData?.__testRevision as string | undefined) ?? this.revisionFor(draftRef);
    return { ref: draftRef, revision, prepared };
  }

  private revisionFor(draftRef: string): string {
    const index = draftRef.replace('draft-', '');
    return `rev-${index}`;
  }

  async sendDraft(account: AccountConfig, draftRef: string, expectedRevision: string): Promise<SendReceipt> {
    this.sendDraftCalls += 1;
    const prepared = this.drafts.get(draftRef);
    if (!prepared) throw new MailMcpError('NOT_FOUND', 'Draft not found.');
    if (this.revisionFor(draftRef) !== expectedRevision) {
      throw new MailMcpError('DRAFT_CHANGED', 'The draft was modified.');
    }
    const error = this.consumeError();
    if (error) throw error;
    this.sendCounter += 1;
    this.sendCalls.push({
      kind: 'send_draft',
      accountId: account.id,
      subject: prepared.subject,
      to: prepared.to.map((addr) => addr.email),
      attachments: prepared.attachments.length,
    });
    return {
      providerMessageId: `sent-${this.sendCounter}`,
      rfcMessageId: preparedMessageId(prepared),
      sentAt: new Date().toISOString(),
      sentCopySynced: true,
    };
  }

  async send(account: AccountConfig, prepared: PreparedOutbound, _idempotencyKey: string): Promise<SendReceipt> {
    const error = this.consumeError();
    if (error) throw error;
    this.sendCounter += 1;
    this.sendCalls.push({
      kind: 'send',
      accountId: account.id,
      subject: prepared.subject,
      to: prepared.to.map((addr) => addr.email),
      attachments: prepared.attachments.length,
    });
    return {
      providerMessageId: `sent-${this.sendCounter}`,
      rfcMessageId: preparedMessageId(prepared),
      sentAt: new Date().toISOString(),
      sentCopySynced: true,
    };
  }

  async organize(account: AccountConfig, refs: string[], request: OrganizeRequest): Promise<OrganizeResult> {
    this.organizeCalls.push({ accountId: account.id, refs, request });
    return { succeeded: refs, failed: [] };
  }
}

export interface TestEnv {
  dir: string;
  config: ConfigStore;
  credentials: InMemoryCredentialStore;
  store: MailStore;
  adapter: FakeAdapter;
  service: MailService;
  primary: AccountConfig;
  secondary: AccountConfig;
  cleanup: () => void;
}

export function createTestEnv(options: { policy?: SendPolicy; secondaryPolicy?: SendPolicy; profileDir?: boolean } = {}): TestEnv {
  const dir = fs.mkdtempSync(path.join(options.profileDir ? path.join(os.tmpdir(), 'mail-mcp-test-profile-') : path.join(os.tmpdir(), 'mail-mcp-test-')));
  const tempDir = path.join(dir, 'tmp');
  fs.mkdirSync(tempDir, { recursive: true });
  const config = new ConfigStore(path.join(dir, 'config.json'));
  const now = new Date().toISOString();
  const primary: AccountConfig = {
    id: 'acc_primary',
    provider: 'graph',
    preset: 'outlook',
    email: 'me@example.com',
    displayName: 'Me',
    sendPolicy: options.policy ?? 'host',
    credentialRef: 'account:acc_primary',
    createdAt: now,
  };
  const secondary: AccountConfig = {
    id: 'acc_secondary',
    provider: 'gmail',
    preset: 'gmail',
    email: 'other@example.com',
    sendPolicy: options.secondaryPolicy ?? 'host',
    credentialRef: 'account:acc_secondary',
    createdAt: now,
  };
  config.save({
    version: 1,
    defaultAccountId: primary.id,
    accounts: [primary, secondary],
    oauthClients: {},
  });
  const store = new MailStore(':memory:');
  const credentials = new InMemoryCredentialStore();
  const adapter = new FakeAdapter();
  const adapters: Record<ProviderKind, MailAdapter> = {
    gmail: adapter,
    graph: adapter,
    imap: adapter,
  };
  const service = new MailService({ config, store, credentials, adapters, tempDir });
  return {
    dir,
    config,
    credentials,
    store,
    adapter,
    service,
    primary,
    secondary,
    cleanup: () => {
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}
