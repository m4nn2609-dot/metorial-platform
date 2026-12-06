import { isServiceError } from '@lowerdeck/error';
import { isEgressPolicyError } from '@mtsrc/mcp-runtime-network';

export type OAuthRequestErrorDetails = {
  status: number | null;
  oauthCode: string | null;
  isTransient: boolean;
  isEgressPolicyBlocked: boolean;
  retryAfterMs: number | null;
};

let asRecord = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

let getStatus = (error: unknown) => {
  let record = asRecord(error);
  let response = asRecord(record?.response);
  let status = response?.status ?? record?.status ?? record?.statusCode;

  if (isServiceError(error)) status = error.data.status;

  return typeof status === 'number' && Number.isInteger(status) ? status : null;
};

let getOAuthCode = (error: unknown) => {
  let record = asRecord(error);
  let response = asRecord(record?.response);
  let data = asRecord(response?.data);
  let code = data?.error;

  return typeof code === 'string' && /^[a-z0-9._-]{1,100}$/i.test(code) ? code : null;
};

let getRetryAfterMs = (error: unknown) => {
  let record = asRecord(error);
  let response = asRecord(record?.response);
  let headers = asRecord(response?.headers);
  let retryAfter = headers?.['retry-after'];

  if (typeof retryAfter !== 'string' && typeof retryAfter !== 'number') return null;

  let seconds = Number(retryAfter);
  if (Number.isFinite(seconds)) return Math.max(0, Math.min(seconds * 1000, 5000));

  let retryAt = new Date(String(retryAfter)).getTime();
  if (!Number.isFinite(retryAt)) return null;

  return Math.max(0, Math.min(retryAt - Date.now(), 5000));
};

export let isTransientOAuthStatus = (status: number | null) =>
  status === null || status === 408 || status === 425 || status === 429 || status >= 500;

// Connect-time denials arrive wrapped by axios and follow-redirects
let isEgressPolicyBlocked = (error: unknown) => {
  for (let current = error, depth = 0; current && depth < 5; depth++) {
    if (isEgressPolicyError(current)) return true;
    current = asRecord(current)?.cause;
  }

  return false;
};

export let getOAuthRequestErrorDetails = (error: unknown): OAuthRequestErrorDetails => {
  if (isEgressPolicyBlocked(error)) {
    return {
      status: null,
      oauthCode: null,
      isTransient: false,
      isEgressPolicyBlocked: true,
      retryAfterMs: null
    };
  }

  let status = getStatus(error);

  return {
    status,
    oauthCode: getOAuthCode(error),
    isTransient: isTransientOAuthStatus(status),
    isEgressPolicyBlocked: false,
    retryAfterMs: getRetryAfterMs(error)
  };
};

export let formatOAuthRequestError = (
  message: string,
  details: Pick<OAuthRequestErrorDetails, 'status' | 'oauthCode'> &
    Partial<Pick<OAuthRequestErrorDetails, 'isEgressPolicyBlocked'>>
) => {
  if (details.isEgressPolicyBlocked) {
    return `${message} because the connection's egress policy does not allow the OAuth provider`;
  }

  let diagnostics: string[] = [];
  if (details.status !== null) diagnostics.push(`HTTP ${details.status}`);
  if (details.oauthCode) diagnostics.push(`OAuth error ${details.oauthCode}`);

  if (!diagnostics.length) return `${message} because the OAuth provider could not be reached`;
  return `${message} (${diagnostics.join(', ')})`;
};
