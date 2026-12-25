import { MailMcpError } from './errors.js';

export type IdKind = 'msg' | 'thr' | 'fld' | 'drf' | 'att';

const PREFIXES: Record<IdKind, string> = {
  msg: 'msg_',
  thr: 'thr_',
  fld: 'fld_',
  drf: 'drf_',
  att: 'att_',
};

export interface DecodedId {
  kind: IdKind;
  accountId: string;
  ref: string;
}

/**
 * Connector-level opaque ids keep provider-specific locators out of model context.
 * They are not capability tokens; the service still verifies the encoded account
 * matches the resolved account and the adapter enforces provider-side access.
 */
export function encodeId(kind: IdKind, accountId: string, ref: string): string {
  const payload = Buffer.from(JSON.stringify({ v: 1, k: kind, a: accountId, r: ref }), 'utf8').toString('base64url');
  return `${PREFIXES[kind]}${payload}`;
}

export function decodeId(kind: IdKind, id: string): DecodedId {
  const prefix = PREFIXES[kind];
  if (!id || !id.startsWith(prefix)) {
    throw new MailMcpError('VALIDATION_ERROR', `Invalid ${labelFor(kind)}: expected ${prefix}... opaque id`);
  }
  try {
    const json = JSON.parse(Buffer.from(id.slice(prefix.length), 'base64url').toString('utf8')) as {
      v?: number;
      k?: string;
      a?: string;
      r?: string;
    };
    if (json.v !== 1 || json.k !== kind || typeof json.a !== 'string' || typeof json.r !== 'string') {
      throw new Error('bad payload');
    }
    return { kind, accountId: json.a, ref: json.r };
  } catch {
    throw new MailMcpError('VALIDATION_ERROR', `Invalid ${labelFor(kind)}: malformed opaque id`);
  }
}

function labelFor(kind: IdKind): string {
  switch (kind) {
    case 'msg':
      return 'message_id';
    case 'thr':
      return 'thread_id';
    case 'fld':
      return 'folder_id';
    case 'drf':
      return 'draft_id';
    case 'att':
      return 'attachment_id';
  }
}
