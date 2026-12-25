import { MailMcpError } from '../core/errors.js';
import type {
  AccountConfig,
  AdapterCapabilities,
  AttachmentContent,
  ComposeInput,
  DraftInfo,
  OrganizeRequest,
  OrganizeResult,
  PreparedOutbound,
  RawFolder,
  RawMessageDetail,
  RawMessageSummary,
  RawSearchResult,
  SearchQuery,
  SendReceipt,
} from '../core/types.js';

export interface BodyWindow {
  offset?: number;
  maxChars?: number;
}

export interface RawThread {
  ref: string;
  subject: string;
  messages: RawMessageDetail[];
}

export interface MailAdapter {
  readonly capabilities: AdapterCapabilities;
  verify(account: AccountConfig): Promise<void>;
  listFolders(account: AccountConfig): Promise<RawFolder[]>;
  search(account: AccountConfig, query: SearchQuery): Promise<RawSearchResult>;
  getMessage(account: AccountConfig, ref: string, window?: BodyWindow): Promise<RawMessageDetail>;
  getThread(account: AccountConfig, ref: string, window?: BodyWindow): Promise<RawThread>;
  getAttachment(account: AccountConfig, ref: string): Promise<AttachmentContent>;
  prepareOutbound(account: AccountConfig, input: ComposeInput): Promise<PreparedOutbound>;
  createDraft(account: AccountConfig, prepared: PreparedOutbound): Promise<DraftInfo>;
  getDraft(account: AccountConfig, draftRef: string): Promise<DraftInfo>;
  sendDraft(account: AccountConfig, draftRef: string, expectedRevision: string): Promise<SendReceipt>;
  send(account: AccountConfig, prepared: PreparedOutbound, idempotencyKey: string): Promise<SendReceipt>;
  organize(account: AccountConfig, refs: string[], request: OrganizeRequest): Promise<OrganizeResult>;
}

export function assertNever(value: never): never {
  throw new MailMcpError('INTERNAL_ERROR', `Unhandled variant: ${String(value)}`);
}

export type { RawMessageSummary };
