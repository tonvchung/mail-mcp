export type ProviderKind = 'gmail' | 'graph' | 'imap';
export type SendPolicy = 'host' | 'confirm';
export type TransportSecurity = 'ssl' | 'starttls';

export interface EndpointConfig {
  host: string;
  port: number;
  security: TransportSecurity;
}

export interface AccountConfig {
  id: string;
  provider: ProviderKind;
  preset?: string;
  email: string;
  displayName?: string;
  sendPolicy: SendPolicy;
  username?: string;
  imap?: EndpointConfig;
  smtp?: EndpointConfig;
  tenant?: string;
  credentialRef: string;
  createdAt: string;
  updatedAt?: string;
}

export interface OAuthClientConfig {
  google?: { clientId: string };
  microsoft?: { clientId: string; tenant?: string; redirectUri?: string };
}

export interface AppConfig {
  version: 1;
  defaultAccountId?: string;
  accounts: AccountConfig[];
  oauthClients: OAuthClientConfig;
}

export interface Address {
  name?: string;
  email: string;
}

export type FolderRole = 'inbox' | 'sent' | 'drafts' | 'trash' | 'archive' | 'spam' | 'other';

export interface FolderSummary {
  id: string;
  account_id: string;
  name: string;
  role: FolderRole;
  parent_id?: string | null;
}

export interface RawFolder {
  ref: string;
  name: string;
  role: FolderRole;
  parentRef?: string | null;
}

export interface MessageFlags {
  unread?: boolean;
  flagged?: boolean;
  answered?: boolean;
  draft?: boolean;
}

export interface AttachmentMeta {
  id: string;
  filename: string;
  content_type: string;
  size: number;
}

export interface MessageSummary {
  id: string;
  account_id: string;
  thread_id: string | null;
  folder_id?: string | null;
  subject: string;
  from: Address[];
  to: Address[];
  cc?: Address[];
  received_at: string;
  snippet: string;
  unread?: boolean;
  flagged?: boolean;
  has_attachments?: boolean;
  labels?: string[];
}

export interface RawAttachmentMeta {
  ref: string;
  filename: string;
  contentType: string;
  size: number;
}

export interface RawMessageSummary {
  ref: string;
  threadRef?: string | null;
  folderRef?: string | null;
  subject: string;
  from: Address[];
  to: Address[];
  cc?: Address[];
  date: string;
  snippet: string;
  unread?: boolean;
  flagged?: boolean;
  draft?: boolean;
  answered?: boolean;
  hasAttachments?: boolean;
  labels?: string[];
}

export interface RawMessageDetail extends RawMessageSummary {
  bodyText: string;
  bodyHtml?: string;
  bodyTruncated?: boolean;
  nextOffset?: number;
  attachments: RawAttachmentMeta[];
  headers?: Record<string, string>;
  rfcMessageId?: string;
  references?: string[];
}

export interface MessageDetail extends MessageSummary {
  body_text: string;
  body_html?: string;
  body_truncated?: boolean;
  next_offset?: number;
  attachments: AttachmentMeta[];
  untrusted: true;
  headers?: Record<string, string>;
}

export interface ThreadDetail {
  id: string;
  account_id: string;
  subject: string;
  messages: MessageDetail[];
  untrusted: true;
}

export interface SearchQuery {
  query?: string;
  from?: string;
  to?: string;
  subject?: string;
  since?: string;
  before?: string;
  folderRef?: string;
  unread?: boolean;
  flagged?: boolean;
  hasAttachment?: boolean;
  label?: string;
  limit: number;
  cursor?: string;
}

export interface RawSearchResult {
  messages: RawMessageSummary[];
  nextCursor?: string;
}

export type ComposeMode = 'new' | 'reply' | 'reply_all' | 'forward';

export interface InlineAttachment {
  filename: string;
  contentType: string;
  size: number;
  contentBase64: string;
}

export interface ComposeInput {
  mode: ComposeMode;
  sourceRef?: string;
  to?: string[];
  cc?: string[];
  bcc?: string[];
  subject?: string;
  bodyText: string;
  bodyHtml?: string;
  attachmentIds?: string[];
  inlineAttachments?: InlineAttachment[];
  includeOriginalAttachments?: boolean;
}

export interface OutboundAttachment {
  filename: string;
  contentType: string;
  size: number;
  providerRef?: string;
}

export interface PreparedOutbound {
  mode: ComposeMode;
  from: Address | null;
  to: Address[];
  cc: Address[];
  bcc: Address[];
  subject: string;
  bodyText: string;
  bodyHtml?: string;
  attachments: OutboundAttachment[];
  providerData?: Record<string, unknown>;
}

export interface DraftInfo {
  ref: string;
  revision: string;
  prepared: PreparedOutbound;
}

export interface SendReceipt {
  providerMessageId?: string;
  rfcMessageId: string;
  sentAt: string;
  sentCopySynced: boolean;
  warnings?: string[];
}

export type OrganizeAction =
  | 'mark_read'
  | 'mark_unread'
  | 'star'
  | 'unstar'
  | 'archive'
  | 'trash'
  | 'move'
  | 'apply_label'
  | 'remove_label';

export interface OrganizeRequest {
  action: OrganizeAction;
  targetFolderRef?: string;
  label?: string;
}

export interface OrganizeResult {
  succeeded: string[];
  failed: Array<{ ref: string; code: string; message: string }>;
}

export interface AdapterCapabilities {
  search: 'native' | 'partial' | 'local';
  threads: 'native' | 'synthetic';
  labels: boolean;
  trash: 'move' | 'native';
  archive: boolean;
  drafts: 'native' | 'append';
  maxAttachmentBytes: number;
}

export interface AttachmentContent {
  filename: string;
  contentType: string;
  size: number;
  data: Buffer;
}
