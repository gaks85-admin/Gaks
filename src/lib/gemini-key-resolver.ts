import { decryptGeminiKey } from './gemini-key-crypto.js';
import { redactSecretsInText, sanitizeErrorMessage } from './secret-sanitizer.js';

function redactApiKey(key: string | null | undefined): string {
  if (!key) return '[NO_KEY]';
  const trimmed = key.trim();
  if (trimmed.length <= 8) return '[REDACTED]';
  return `${trimmed.slice(0, 4)}...${trimmed.slice(-4)}`;
}

export interface GeminiKeyResolutionResult {
  userId: string;
  watcherId: string;
  keySource: 'user_api_keys' | 'NONE';
  keyPresent: boolean;
  keyRedacted: string;
  keyFingerprint: string;
  apiKey: string | null;
  status: 'RESOLVED' | 'MISSING_KEY' | 'PENDING_VERIFICATION' | 'INVALID_KEY';
  verificationStatus?: string;
}

/**
 * Computes a safe 8-character FNV-1a fingerprint of an API key for safe diagnostics.
 * Never exposes any characters of the actual key.
 */
export function computeKeyFingerprint(key: string | null | undefined): string {
  if (!key) return 'NONE';
  const trimmed = key.trim();
  if (!trimmed) return 'NONE';
  let hash = 0x811c9dc5;
  for (let i = 0; i < trimmed.length; i++) {
    hash ^= trimmed.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0').substring(0, 8);
}

/**
 * Redacts any embedded API keys, tokens, JWTs, or secret query parameters inside arbitrary text or error messages.
 */
export function redactApiKeyInText(text: string | null | undefined): string {
  return redactSecretsInText(text);
}

function isMissingStatusColumnError(err: any): boolean {
  const msg = String(err?.message || '').toLowerCase();
  const code = String(err?.code || '');
  return code === '42703' || code === 'PGRST204' || (msg.includes('status') && msg.includes('does not exist'));
}

/**
 * Resolves the Gemini API key authoritatively for a specific user from Supabase user_api_keys table.
 * Transparently decrypts encrypted keys and respects verification status.
 * Strictly NEVER falls back to process.env.GEMINI_API_KEY for user execution.
 * Prints structured diagnostics safely without exposing full keys.
 */
export async function resolveUserGeminiKey(
  supabase: any,
  userId: string,
  watcherId: string = 'manual-scan',
  context?: { userEmail?: string; pair?: string; timeframe?: string; includePendingVerification?: boolean }
): Promise<GeminiKeyResolutionResult> {
  let rawKey: string | null = null;
  let rowStatus: string | undefined = undefined;

  if (supabase && userId) {
    try {
      let queryRes = await supabase
        .from('user_api_keys')
        .select('api_key, status')
        .eq('user_id', userId)
        .eq('provider', 'gemini')
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (queryRes?.error && isMissingStatusColumnError(queryRes.error)) {
        queryRes = await supabase
          .from('user_api_keys')
          .select('api_key')
          .eq('user_id', userId)
          .eq('provider', 'gemini')
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle();
      }

      const keyRecord = queryRes?.data;
      if (!queryRes?.error && keyRecord && keyRecord.api_key) {
        rowStatus = keyRecord.status ? String(keyRecord.status).trim().toLowerCase() : undefined;
        rawKey = decryptGeminiKey(String(keyRecord.api_key).trim());
      }
    } catch (err) {
      console.error(`[Gemini Key Resolution] DB/decryption exception for user ${userId}:`, sanitizeErrorMessage(err));
    }
  }

  const isInvalidStatus = rowStatus === 'invalid';
  const isPendingStatus = rowStatus === 'pending_verification';
  const allowKeyUse = Boolean(rawKey) && !isInvalidStatus && (!isPendingStatus || Boolean(context?.includePendingVerification));

  const resolvedApiKey = allowKeyUse ? rawKey : null;
  const keyPresent = !!resolvedApiKey;
  const keySource = keyPresent ? 'user_api_keys' : 'NONE';
  const keyRedacted = redactApiKey(resolvedApiKey || rawKey);
  const keyFingerprint = computeKeyFingerprint(resolvedApiKey || rawKey);
  const status: GeminiKeyResolutionResult['status'] = keyPresent
    ? 'RESOLVED'
    : isPendingStatus
    ? 'PENDING_VERIFICATION'
    : isInvalidStatus
    ? 'INVALID_KEY'
    : 'MISSING_KEY';

  const userEmail = context?.userEmail || 'unknown';
  const pair = context?.pair || 'unknown';
  const timeframe = context?.timeframe || 'unknown';

  if (process.env.LOG_LEVEL === 'debug' || process.env.DEBUG === 'true') {
    console.log(`[Gemini Key Resolution]
User ID: ${userId}
User Email: ${userEmail}
Watcher: ${watcherId}
Pair: ${pair}
Timeframe: ${timeframe}
Key Source: ${keySource}
Key Fingerprint: ${keyFingerprint}
Key Present: ${keyPresent ? 'YES' : 'NO'}
Key Redacted: ${keyRedacted}
Status: ${status}`);
  }

  return {
    userId,
    watcherId,
    keySource,
    keyPresent,
    keyRedacted,
    keyFingerprint,
    apiKey: resolvedApiKey,
    status,
    verificationStatus: rowStatus || (keyPresent ? 'active' : undefined)
  };
}

export interface GeminiQuotaDetails {
  quotaType: 'QUOTA_RPM' | 'QUOTA_TPM' | 'QUOTA_RPD' | 'QUOTA_UNKNOWN';
  quotaMetric?: string;
  quotaId?: string;
  retryDelaySeconds?: number;
}

export interface GeminiErrorClassification {
  profileStatus: 'INVALID_KEY' | 'QUOTA_EXHAUSTED' | 'TEMP_ERROR' | 'NEEDS_ATTENTION';
  diagnosticStatus: 'INVALID_KEY' | 'QUOTA_RPM' | 'QUOTA_TPM' | 'QUOTA_RPD' | 'QUOTA_UNKNOWN' | 'TIMEOUT' | 'TEMPORARY_ERROR' | 'INVALID_REQUEST' | 'PERMISSION_ERROR' | 'CANCELLED' | 'API_ERROR';
  cleanErrorMessage: string;
  is503: boolean;
  is504: boolean;
  isTimeout: boolean;
  isCancelled: boolean;
  isQuota: boolean;
  quotaDetails?: GeminiQuotaDetails;
}

/**
 * Extracts structured quota violation details (metric, quotaId, retryDelay, quotaType) from error objects or raw message text.
 */
export function parseQuotaDetails(error: any, lowerMsg: string): GeminiQuotaDetails {
  let quotaMetric: string | undefined;
  let quotaId: string | undefined;
  let retryDelaySeconds: number | undefined;

  const metricMatch = lowerMsg.match(/quota metric ['"]?([a-z0-9_./-]+)['"]?/i) || lowerMsg.match(/metric:?\s*['"]?([a-z0-9_./-]+)['"]?/i);
  if (metricMatch) {
    quotaMetric = metricMatch[1];
  }

  const idMatch = lowerMsg.match(/quota id ['"]?([a-z0-9_./-]+)['"]?/i) || lowerMsg.match(/quotaid:?\s*['"]?([a-z0-9_./-]+)['"]?/i);
  if (idMatch) {
    quotaId = idMatch[1];
  }

  const retryMatch = lowerMsg.match(/retry after\s*(\d+)/i) || lowerMsg.match(/retrydelay:?\s*(\d+)/i) || lowerMsg.match(/retryin:?\s*(\d+)/i);
  if (retryMatch) {
    retryDelaySeconds = parseInt(retryMatch[1], 10);
  }

  const isPerDay = lowerMsg.includes('perday') || lowerMsg.includes('per_day') || lowerMsg.includes('daily') || (quotaId && quotaId.toLowerCase().includes('perday')) || (quotaMetric && quotaMetric.toLowerCase().includes('daily'));
  const isTpm = lowerMsg.includes('token') || lowerMsg.includes('tpm') || (quotaMetric && quotaMetric.toLowerCase().includes('token'));
  const isRpm = lowerMsg.includes('request') || lowerMsg.includes('rpm') || lowerMsg.includes('minute') || (quotaId && quotaId.toLowerCase().includes('minute')) || (quotaMetric && quotaMetric.toLowerCase().includes('request'));

  let quotaType: 'QUOTA_RPM' | 'QUOTA_TPM' | 'QUOTA_RPD' | 'QUOTA_UNKNOWN' = 'QUOTA_UNKNOWN';
  if (isPerDay) {
    quotaType = 'QUOTA_RPD';
  } else if (isTpm) {
    quotaType = 'QUOTA_TPM';
  } else if (isRpm) {
    quotaType = 'QUOTA_RPM';
  }

  return {
    quotaType,
    quotaMetric,
    quotaId,
    retryDelaySeconds
  };
}

/**
 * Classifies Gemini API error responses into user profile status and diagnostic status,
 * ensuring all API keys in error strings are redacted.
 */
export function classifyAndRedactGeminiError(error: any): GeminiErrorClassification {
  const rawMsg = error?.message || String(error);
  
  // Safely unwrap JSON if error.message is an encoded JSON response from Google API
  let extractedMessage = rawMsg;
  let jsonStatus = 0;
  let jsonRpcStatus = '';
  const trimmed = rawMsg.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed?.error) {
        if (parsed.error.code) jsonStatus = Number(parsed.error.code);
        if (parsed.error.status) jsonRpcStatus = String(parsed.error.status);
        if (parsed.error.message) extractedMessage = String(parsed.error.message);
      }
    } catch {
      // ignore JSON parse failure
    }
  }

  const cleanMsg = redactApiKeyInText(extractedMessage);
  const errStatus = error?.status || error?.statusCode || (error?.code ? Number(error.code) : 0) || jsonStatus;
  const lowerMsg = cleanMsg.toLowerCase();
  const rpcLower = jsonRpcStatus.toLowerCase();

  let profileStatus: 'INVALID_KEY' | 'QUOTA_EXHAUSTED' | 'TEMP_ERROR' | 'NEEDS_ATTENTION' = 'NEEDS_ATTENTION';
  let diagnosticStatus: 'INVALID_KEY' | 'QUOTA_RPM' | 'QUOTA_TPM' | 'QUOTA_RPD' | 'QUOTA_UNKNOWN' | 'TIMEOUT' | 'TEMPORARY_ERROR' | 'INVALID_REQUEST' | 'PERMISSION_ERROR' | 'CANCELLED' | 'API_ERROR' = 'API_ERROR';

  const isInvalidDeadline = lowerMsg.includes('manually set deadline') || lowerMsg.includes('minimum allowed deadline');
  const is400 = errStatus === 400 || lowerMsg.includes('invalid argument') || lowerMsg.includes('invalid_argument') || lowerMsg.includes('bad request') || isInvalidDeadline;
  const is401 = errStatus === 401 || lowerMsg.includes('invalid api key') || lowerMsg.includes('access_token_type_unsupported') || lowerMsg.includes('unauthenticated') || lowerMsg.includes('api_key_invalid');
  const is403 = errStatus === 403 || rpcLower === 'permission_denied' || lowerMsg.includes('permission denied') || lowerMsg.includes('forbidden') || lowerMsg.includes('denied access');

  const isTimeout = !is400 && !is401 && !is403 && (lowerMsg.includes('timeout') || lowerMsg.includes('timed out') || lowerMsg.includes('etimedout') || error?.name === 'TimeoutError');
  const isCancelled = !is400 && !is401 && !is403 && !isTimeout && (
    errStatus === 499 ||
    rpcLower === 'cancelled' ||
    rpcLower === 'canceled' ||
    lowerMsg.includes('operation was cancelled') ||
    lowerMsg.includes('operation was canceled') ||
    lowerMsg.includes('request was cancelled') ||
    lowerMsg.includes('request was canceled') ||
    lowerMsg.includes('context canceled') ||
    lowerMsg.includes('context cancelled') ||
    error?.name === 'AbortError' ||
    error?.name === 'CanceledError'
  );
  const is504 = !is400 && !is401 && !is403 && !isTimeout && !isCancelled && (errStatus === 504 || lowerMsg.includes('504') || lowerMsg.includes('deadline_exceeded') || lowerMsg.includes('deadline expired'));
  const is503 = !is400 && !is401 && !is403 && !isTimeout && !isCancelled && !is504 && (errStatus === 503 || lowerMsg.includes('503') || lowerMsg.includes('unavailable') || lowerMsg.includes('high demand') || lowerMsg.includes('spikes in demand'));
  const isQuota = !is400 && !is401 && !is403 && !isTimeout && !isCancelled && !is504 && !is503 && (errStatus === 429 || lowerMsg.includes('429') || lowerMsg.includes('resource_exhausted') || lowerMsg.includes('quota exceeded') || lowerMsg.includes('rate limit') || lowerMsg.includes('retryinfo') || lowerMsg.includes('retrydelay'));

  let quotaDetails: GeminiQuotaDetails | undefined;

  let finalCleanMessage = cleanMsg;

  if (is401) {
    profileStatus = 'INVALID_KEY';
    diagnosticStatus = 'INVALID_KEY';
  } else if (is403) {
    profileStatus = 'INVALID_KEY';
    diagnosticStatus = 'PERMISSION_ERROR';
    if (lowerMsg.includes('denied access') || lowerMsg.includes('project has been denied')) {
      finalCleanMessage = 'Google project denied access: The Google Cloud project associated with this API key has been restricted or lacks Generative Language API access. Please generate a new key in Google AI Studio.';
    } else {
      finalCleanMessage = 'Gemini API permission denied (403). Please verify API key permissions or generate a new key in Google AI Studio.';
    }
  } else if (is400) {
    profileStatus = 'NEEDS_ATTENTION';
    diagnosticStatus = 'INVALID_REQUEST';
  } else if (isQuota) {
    profileStatus = 'QUOTA_EXHAUSTED';
    quotaDetails = parseQuotaDetails(error, lowerMsg);
    diagnosticStatus = quotaDetails.quotaType;
  } else if (is504) {
    profileStatus = 'TEMP_ERROR';
    diagnosticStatus = 'TEMPORARY_ERROR';
  } else if (isTimeout) {
    profileStatus = 'TEMP_ERROR';
    diagnosticStatus = 'TIMEOUT';
  } else if (isCancelled) {
    profileStatus = 'TEMP_ERROR';
    diagnosticStatus = 'CANCELLED';
    finalCleanMessage = 'The operation was cancelled';
  } else if (is503 || errStatus >= 500 || lowerMsg.includes('gateway') || lowerMsg.includes('network')) {
    profileStatus = 'TEMP_ERROR';
    diagnosticStatus = 'TEMPORARY_ERROR';
  } else {
    profileStatus = 'NEEDS_ATTENTION';
    diagnosticStatus = 'API_ERROR';
  }

  return {
    profileStatus,
    diagnosticStatus,
    cleanErrorMessage: finalCleanMessage,
    is503,
    is504,
    isTimeout,
    isCancelled,
    isQuota,
    quotaDetails
  };
}
