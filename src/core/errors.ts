export type MailErrorCode =
  | 'AUTH_REQUIRED'
  | 'AUTH_EXPIRED'
  | 'INSUFFICIENT_SCOPE'
  | 'NOT_FOUND'
  | 'VALIDATION_ERROR'
  | 'CAPABILITY_UNSUPPORTED'
  | 'POLICY_DENIED'
  | 'CONFIRMATION_UNSUPPORTED'
  | 'SEND_DECLINED'
  | 'CONFIRM_TIMEOUT'
  | 'DRAFT_CHANGED'
  | 'DELIVERY_UNKNOWN'
  | 'SENT_SYNC_FAILED'
  | 'RATE_LIMITED'
  | 'PROVIDER_UNAVAILABLE'
  | 'CONFIG_ERROR'
  | 'CREDENTIAL_ERROR'
  | 'INTERNAL_ERROR';

export interface ErrorShape {
  code: MailErrorCode;
  message: string;
  hint?: string;
  retryAfterSeconds?: number;
}

export class MailMcpError extends Error {
  readonly code: MailErrorCode;
  readonly hint?: string;
  readonly retryAfterSeconds?: number;

  constructor(code: MailErrorCode, message: string, options: { hint?: string; retryAfterSeconds?: number; cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'MailMcpError';
    this.code = code;
    this.hint = options.hint;
    this.retryAfterSeconds = options.retryAfterSeconds;
  }

  toShape(): ErrorShape {
    return {
      code: this.code,
      message: this.message,
      ...(this.hint ? { hint: this.hint } : {}),
      ...(this.retryAfterSeconds !== undefined ? { retryAfterSeconds: this.retryAfterSeconds } : {}),
    };
  }
}

const SECRET_PATTERNS: RegExp[] = [
  /(bearer\s+)[A-Za-z0-9._~+/=-]+/gi,
  /(access_token|refresh_token|id_token|client_secret|password|passwd|authorization)(["'\s:=]+)[^\s"',}&]+/gi,
];

export function redactSecrets(input: string): string {
  let out = input;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, (_m, key: string, sep: string) => `${key}${sep}[REDACTED]`);
  }
  return out;
}

export function normalizeError(error: unknown): ErrorShape {
  if (error instanceof MailMcpError) return error.toShape();
  const message = error instanceof Error ? error.message : String(error);
  return {
    code: 'INTERNAL_ERROR',
    message: redactSecrets(message).slice(0, 500) || 'Unexpected internal error',
  };
}

export function errorMessage(error: unknown): string {
  return normalizeError(error).message;
}
