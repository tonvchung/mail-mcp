import { MailMcpError, redactSecrets } from '../core/errors.js';

export interface HttpOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  token?: string;
  headers?: Record<string, string>;
  body?: string | Buffer | URLSearchParams;
  timeoutMs?: number;
  /** Marks a non-idempotent send request: network/5xx failures become DELIVERY_UNKNOWN. */
  deliverySensitive?: boolean;
  providerLabel: string;
}

export interface HttpResponse {
  status: number;
  headers: Headers;
  text: string;
  json<T>(): T;
}

function authHeaders(token?: string, extra?: Record<string, string>): Record<string, string> {
  return {
    ...(token ? { authorization: `Bearer ${token}` } : {}),
    ...extra,
  };
}

export async function httpRequest(url: string, options: HttpOptions): Promise<HttpResponse> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  let response: Response;
  try {
    response = await fetch(url, {
      method: options.method ?? 'GET',
      headers: authHeaders(options.token, options.headers),
      ...(options.body !== undefined ? { body: options.body } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    if (options.deliverySensitive) {
      throw new MailMcpError(
        'DELIVERY_UNKNOWN',
        `${options.providerLabel} send request ended without a definitive response; the message may have been sent.`,
        { hint: 'Check Sent / Drafts before retrying. Do not resend blindly.' },
      );
    }
    const cause = error instanceof Error ? (error.name === 'TimeoutError' ? 'timeout' : error.message) : 'network error';
    throw new MailMcpError('PROVIDER_UNAVAILABLE', `${options.providerLabel} request failed: ${redactSecrets(cause)}.`, {
      hint: 'Check network connectivity and retry.',
    });
  }

  let text = '';
  try {
    text = await response.text();
  } catch {
    if (options.deliverySensitive && response.ok) {
      throw new MailMcpError('DELIVERY_UNKNOWN', `${options.providerLabel} send response was interrupted after the request was accepted.`, {
        hint: 'Check Sent before retrying.',
      });
    }
  }

  if (!response.ok) throw mapHttpError(response, text, options);

  return {
    status: response.status,
    headers: response.headers,
    text,
    json<T>(): T {
      if (!text) return undefined as T;
      try {
        return JSON.parse(text) as T;
      } catch {
        throw new MailMcpError('PROVIDER_UNAVAILABLE', `${options.providerLabel} returned a malformed JSON response.`);
      }
    },
  };
}

function extractErrorMessage(text: string): string {
  if (!text) return '';
  try {
    const data = JSON.parse(text) as {
      error?: { message?: string; status?: string } | string;
      error_description?: string;
      message?: string;
    };
    if (typeof data.error === 'object' && data.error?.message) return data.error.message;
    if (typeof data.error === 'string') return data.error;
    if (typeof data.message === 'string') return data.message;
    if (typeof data.error_description === 'string') return data.error_description;
  } catch {
    // plain text
  }
  return text.replace(/\s+/g, ' ').trim().slice(0, 200);
}

function mapHttpError(response: Response, text: string, options: HttpOptions): MailMcpError {
  const detail = redactSecrets(extractErrorMessage(text)).slice(0, 300);
  const label = options.providerLabel;
  const suffix = detail ? `: ${detail}` : '';
  switch (response.status) {
    case 400:
    case 422:
      return new MailMcpError('VALIDATION_ERROR', `${label} rejected the request (HTTP ${response.status})${suffix}`);
    case 401:
      return new MailMcpError('AUTH_EXPIRED', `${label} authorization expired or was revoked (HTTP 401)${suffix}.`, {
        hint: 'Re-run `mail-mcp account login <account_id>` to authorize again.',
      });
    case 403:
      return new MailMcpError('INSUFFICIENT_SCOPE', `${label} denied access (HTTP 403)${suffix}.`, {
        hint: 'Check OAuth scopes / tenant policy or admin consent.',
      });
    case 404:
      return new MailMcpError('NOT_FOUND', `${label} resource not found${suffix}.`);
    case 429: {
      const retryAfter = Number(response.headers.get('retry-after'));
      const retryAfterSeconds = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.ceil(retryAfter) : undefined;
      return new MailMcpError('RATE_LIMITED', `${label} rate limit exceeded${suffix}.`, {
        hint: 'Wait before retrying; do not retry sends blindly.',
        ...(retryAfterSeconds ? { retryAfterSeconds } : {}),
      });
    }
    default:
      if (options.deliverySensitive && response.status >= 500) {
        return new MailMcpError('DELIVERY_UNKNOWN', `${label} returned HTTP ${response.status} during send; the message may have been sent.`, {
          hint: 'Check Sent / Drafts before retrying. Do not resend blindly.',
        });
      }
      if (response.status >= 500) {
        return new MailMcpError('PROVIDER_UNAVAILABLE', `${label} is temporarily unavailable (HTTP ${response.status})${suffix}.`);
      }
      return new MailMcpError('PROVIDER_UNAVAILABLE', `${label} request failed (HTTP ${response.status})${suffix}.`);
  }
}

export async function withForcedRefreshRetry<T>(
  getToken: (forceRefresh: boolean) => Promise<string>,
  run: (token: string) => Promise<T>,
): Promise<T> {
  const token = await getToken(false);
  try {
    return await run(token);
  } catch (error) {
    if (error instanceof MailMcpError && error.code === 'AUTH_EXPIRED') {
      const fresh = await getToken(true);
      try {
        return await run(fresh);
      } catch (retryError) {
        if (retryError instanceof MailMcpError && retryError.code === 'AUTH_EXPIRED') {
          throw new MailMcpError('AUTH_EXPIRED', retryError.message, {
            hint: 'Re-run `mail-mcp account login <account_id>` to authorize again.',
          });
        }
        throw retryError;
      }
    }
    throw error;
  }
}
