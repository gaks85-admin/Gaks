import { redactSecretsInText, sanitizeErrorMessage } from './secret-sanitizer.js';

async function getSupabase() {
  const { supabase } = await import('../supabaseClient.js');
  return supabase;
}

export const GEMINI_API_KEY_URL = 'https://aistudio.google.com/app/apikey';

export const GEMINI_UI_MESSAGES = {
  INVALID_KEY: 'Your Gemini API key is invalid. Check the key and try again.',
  RATE_LIMIT: 'Gemini API rate limit reached. Please wait before retrying.',
  TEMPORARY_OUTAGE: 'Google Gemini is temporarily unavailable. Your key has not been marked invalid.',
  TIMEOUT: 'Gemini verification timed out. Please retry.',
  SUCCESS: 'Gemini API key verified successfully.',
} as const;

export interface UserApiKey {
  id?: string;
  user_id: string;
  provider: string;
  api_key: string;
  status?: string;
  created_at?: string;
  updated_at?: string;
}

export type CredentialType = 'standard' | 'authorization' | 'unknown';

export function classifyCredentialType(key: string | null | undefined): CredentialType {
  if (!key) return 'unknown';
  const trimmed = key.trim();
  if (trimmed.startsWith('AIza')) return 'standard';
  if (trimmed.startsWith('AQ')) return 'authorization';
  return 'unknown';
}

export type GeminiTestStatus =
  | 'connected'
  | 'pending_verification'
  | 'not_connected'
  | 'invalid'
  | 'quota_exhausted'
  | 'connection_failed'
  | 'permission_denied'
  | 'timeout'
  | 'temporary_error'
  | 'database_error'
  | 'network_error';

export interface GeminiTestResult {
  success: boolean;
  provider: 'gemini';
  credentialType: CredentialType;
  status: GeminiTestStatus;
  code?: string;
  reason?: string;
  message: string;
  model?: string;
  errorType?: string;
  httpStatus?: number;
  isTemporaryOutage?: boolean;
  canSaveAsPending?: boolean;
  maskedKey?: string;
  diagnosticDetail?: string;
}

export interface GeminiKeyStatusInfo {
  configured: boolean;
  status: GeminiTestStatus;
  verificationStatus: 'verified' | 'pending_verification' | 'invalid' | 'quota_exhausted' | 'not_connected';
  maskedKey: string | null;
  credentialType: CredentialType;
  lastTestedAt?: string | null;
  lastSuccessAt?: string | null;
  lastError?: string | null;
}

/**
 * Redacts API keys for safe logging and UI display.
 * Never logs full key content.
 */
export function redactApiKey(key: string | null | undefined): string {
  if (!key) return '[NO_KEY]';
  const trimmed = key.trim();
  if (trimmed.length <= 8) return '[REDACTED]';
  return `${trimmed.slice(0, 4)}...${trimmed.slice(-4)}`;
}

export type ClassifiedErrorType =
  | 'INVALID_REQUEST'
  | 'INVALID_CREDENTIALS'
  | 'PERMISSION_ERROR'
  | 'QUOTA_EXHAUSTED'
  | 'TEMPORARY_ERROR'
  | 'TIMEOUT'
  | 'DATABASE_ERROR'
  | 'NETWORK_ERROR'
  | 'UNKNOWN_ERROR';

export interface ParsedGeminiError {
  status: number;
  code: string;
  reason?: string;
  message: string;
  classifiedError: ClassifiedErrorType;
  testStatus: GeminiTestStatus;
}

/**
 * Maps Gemini API and backend verification errors cleanly into exact user-facing statuses and messages.
 */
export function parseGeminiError(err: any): ParsedGeminiError {
  let status = err?.status || err?.statusCode || err?.httpStatus || err?.response?.status || 0;
  let code = typeof err?.code === 'string' ? err.code : 'UNKNOWN_ERROR';
  let reason: string | undefined = undefined;
  let rawMessage = typeof err?.message === 'string' ? err.message : String(err || '');

  const trimmedMsg = rawMessage.trim();
  if (trimmedMsg.startsWith('{') && trimmedMsg.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmedMsg);
      if (parsed?.error) {
        if (parsed.error.code) status = Number(parsed.error.code);
        if (parsed.error.status) code = String(parsed.error.status);
        if (parsed.error.message) rawMessage = String(parsed.error.message);
        if (Array.isArray(parsed.error.details) && parsed.error.details.length > 0) {
          reason = parsed.error.details[0]?.reason;
        }
      }
    } catch {
      // ignore non-JSON
    }
  }

  const cleanMsg = redactSecretsInText(rawMessage);
  const lowerMsg = cleanMsg.toLowerCase();

  if (!status) {
    if (code === 'UNAUTHENTICATED' || lowerMsg.includes('unauthenticated') || lowerMsg.includes('access_token_type_unsupported') || lowerMsg.includes('invalid api key') || lowerMsg.includes('api_key_invalid')) {
      status = 401;
    } else if (code === 'PERMISSION_DENIED' || lowerMsg.includes('permission denied') || lowerMsg.includes('denied access') || lowerMsg.includes('forbidden')) {
      status = 403;
    } else if (code === 'RESOURCE_EXHAUSTED' || lowerMsg.includes('quota') || lowerMsg.includes('rate limit') || lowerMsg.includes('resource_exhausted')) {
      status = 429;
    } else if (code === 'INVALID_ARGUMENT' || lowerMsg.includes('invalid argument') || lowerMsg.includes('bad request')) {
      status = 400;
    } else if (code === 'VERIFICATION_TIMEOUT' || lowerMsg.includes('timed out') || lowerMsg.includes('timeout') || err?.name === 'TimeoutError') {
      status = 408;
    } else if (code === 'UNAVAILABLE' || lowerMsg.includes('503') || lowerMsg.includes('502') || lowerMsg.includes('500') || lowerMsg.includes('504') || lowerMsg.includes('unavailable') || lowerMsg.includes('high demand')) {
      status = 503;
    }
  }

  if (status === 408 || lowerMsg.includes('timed out') || lowerMsg.includes('timeout') || err?.name === 'TimeoutError') {
    return {
      status: 408,
      code: 'VERIFICATION_TIMEOUT',
      reason,
      message: GEMINI_UI_MESSAGES.TIMEOUT,
      classifiedError: 'TIMEOUT',
      testStatus: 'timeout',
    };
  }

  if (status === 400 || status === 401 || lowerMsg.includes('unauthenticated') || lowerMsg.includes('api_key_invalid') || lowerMsg.includes('invalid api key')) {
    return {
      status: status === 400 ? 400 : 401,
      code: 'INVALID_CREDENTIALS',
      reason,
      message: GEMINI_UI_MESSAGES.INVALID_KEY,
      classifiedError: 'INVALID_CREDENTIALS',
      testStatus: 'invalid',
    };
  }

  if (status === 403 || lowerMsg.includes('permission') || lowerMsg.includes('denied access') || lowerMsg.includes('forbidden')) {
    return {
      status: 403,
      code: 'PERMISSION_ERROR',
      reason,
      message: GEMINI_UI_MESSAGES.INVALID_KEY,
      classifiedError: 'PERMISSION_ERROR',
      testStatus: 'permission_denied',
    };
  }

  if (status === 429 || lowerMsg.includes('quota') || lowerMsg.includes('resource_exhausted') || lowerMsg.includes('rate limit')) {
    return {
      status: 429,
      code: 'RATE_LIMIT_REACHED',
      reason,
      message: GEMINI_UI_MESSAGES.RATE_LIMIT,
      classifiedError: 'QUOTA_EXHAUSTED',
      testStatus: 'quota_exhausted',
    };
  }

  if (
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    lowerMsg.includes('503') ||
    lowerMsg.includes('unavailable') ||
    lowerMsg.includes('high demand') ||
    lowerMsg.includes('bad gateway')
  ) {
    return {
      status: status || 503,
      code: 'TEMPORARY_ERROR',
      reason,
      message: GEMINI_UI_MESSAGES.TEMPORARY_OUTAGE,
      classifiedError: 'TEMPORARY_ERROR',
      testStatus: 'temporary_error',
    };
  }

  if (lowerMsg.includes('database') || lowerMsg.includes('db error') || lowerMsg.includes('persistence')) {
    return {
      status: 500,
      code: 'DATABASE_ERROR',
      reason,
      message: 'Database error: Failed to persist API key.',
      classifiedError: 'DATABASE_ERROR',
      testStatus: 'database_error',
    };
  }

  if (lowerMsg.includes('fetch') || lowerMsg.includes('network') || lowerMsg.includes('enotfound') || lowerMsg.includes('econnrefused')) {
    return {
      status: 503,
      code: 'NETWORK_ERROR',
      reason,
      message: GEMINI_UI_MESSAGES.TEMPORARY_OUTAGE,
      classifiedError: 'NETWORK_ERROR',
      testStatus: 'temporary_error',
    };
  }

  return {
    status: status || 0,
    code: code !== 'UNKNOWN_ERROR' ? code : 'CONNECTION_FAILED',
    reason,
    message: GEMINI_UI_MESSAGES.TEMPORARY_OUTAGE,
    classifiedError: 'UNKNOWN_ERROR',
    testStatus: 'connection_failed',
  };
}

function isTransientNetworkFailure(err: unknown): boolean {
  if (!err) return false;
  const msg = sanitizeErrorMessage(err, '').toLowerCase();
  const name = typeof (err as any)?.name === 'string' ? (err as any).name.toLowerCase() : '';
  return (
    name === 'abortError'.toLowerCase() ||
    msg.includes('failed to fetch') ||
    msg.includes('fetch failed') ||
    msg.includes('networkerror') ||
    msg.includes('network request failed') ||
    msg.includes('load failed') ||
    msg.includes('econnreset') ||
    msg.includes('econnrefused') ||
    msg.includes('etimedout')
  );
}

function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function getAccessToken(): Promise<string | null> {
  try {
    const supabase = await getSupabase();
    const { data: { session } } = await supabase.auth.getSession();
    return session?.access_token || null;
  } catch {
    return null;
  }
}

/**
 * Fetches masked Gemini credential status from the authenticated backend endpoint.
 * Never returns the raw stored API key to the browser.
 */
export async function getGeminiKeyStatus(): Promise<GeminiKeyStatusInfo> {
  const notConnected = (
    status: GeminiTestStatus = 'not_connected',
    lastError: string | null = null
  ): GeminiKeyStatusInfo => ({
    configured: false,
    status,
    verificationStatus: 'not_connected',
    maskedKey: null,
    credentialType: 'unknown',
    lastError,
  });

  try {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return notConnected('network_error', 'You appear to be offline.');
    }

    const token = await getAccessToken();
    if (!token) {
      return notConnected('not_connected');
    }

    const retryDelays = [0, 350, 800];
    let response: Response | null = null;
    let lastFetchErr: unknown = null;

    for (let attempt = 0; attempt < retryDelays.length; attempt++) {
      if (retryDelays[attempt] > 0) {
        await delayMs(retryDelays[attempt]);
      }
      try {
        const res = await fetch('/api/gemini/keys', {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${token}`,
          },
        });
        if (res.status >= 500 && attempt < retryDelays.length - 1) {
          response = res;
          continue;
        }
        response = res;
        lastFetchErr = null;
        break;
      } catch (err) {
        lastFetchErr = err;
        if (!isTransientNetworkFailure(err) || attempt === retryDelays.length - 1) {
          break;
        }
      }
    }

    if (lastFetchErr || !response) {
      const safeErr = sanitizeErrorMessage(lastFetchErr, 'Failed to fetch');
      if (isTransientNetworkFailure(lastFetchErr)) {
        console.warn('Transient network issue in getGeminiKeyStatus:', safeErr);
        return notConnected('network_error', 'Unable to reach Gemini key status service. Please retry.');
      }
      console.error('Exception in getGeminiKeyStatus:', safeErr);
      return notConnected('not_connected');
    }

    const data = await response.json().catch(() => null);
    if (!response.ok || !data?.success) {
      if (response.status >= 500) {
        return notConnected('temporary_error', data?.error || null);
      }
      return notConnected('not_connected');
    }

    return {
      configured: Boolean(data.configured),
      status: (data.status as GeminiTestStatus) || 'not_connected',
      verificationStatus: data.verificationStatus || 'not_connected',
      maskedKey: data.maskedKey || null,
      credentialType: (data.credentialType as CredentialType) || 'unknown',
      lastTestedAt: data.lastTestedAt || null,
      lastSuccessAt: data.lastSuccessAt || null,
      lastError: data.lastError || null,
    };
  } catch (err) {
    const safeErr = sanitizeErrorMessage(err);
    if (isTransientNetworkFailure(err)) {
      console.warn('Transient network issue in getGeminiKeyStatus:', safeErr);
      return notConnected('network_error', 'Unable to reach Gemini key status service. Please retry.');
    }
    console.error('Exception in getGeminiKeyStatus:', safeErr);
    return notConnected('not_connected');
  }
}

/**
 * Legacy helper kept for compatibility — intentionally never exposes raw API keys to browser state.
 */
export async function getGeminiKey(): Promise<string | null> {
  return null;
}

/**
 * Verifies a user-submitted Gemini credential via the server-side /api/gemini/keys endpoint.
 * Never executes Gemini calls directly from the browser or exposes full keys.
 */
export async function testGeminiKey(key: string, _userEmail?: string): Promise<GeminiTestResult> {
  const trimmedKey = key ? key.trim() : '';
  const credentialType = classifyCredentialType(trimmedKey);

  if (!trimmedKey) {
    return {
      success: false,
      provider: 'gemini',
      credentialType: 'unknown',
      status: 'invalid',
      code: 'CREDENTIAL_REQUIRED',
      message: GEMINI_UI_MESSAGES.INVALID_KEY,
      httpStatus: 400,
    };
  }

  try {
    const token = await getAccessToken();
    if (!token) {
      return {
        success: false,
        provider: 'gemini',
        credentialType,
        status: 'connection_failed',
        code: 'AUTH_REQUIRED',
        message: 'You must be logged in to verify your Gemini API key.',
        httpStatus: 401,
      };
    }

    const response = await fetch('/api/gemini/keys', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        action: 'test',
        apiKey: trimmedKey,
      }),
    });

    const data = await response.json().catch(() => null);
    if (!data || typeof data !== 'object') {
      const fallback = parseGeminiError({ status: response.status, message: response.statusText });
      return {
        success: false,
        provider: 'gemini',
        credentialType,
        status: fallback.testStatus,
        code: fallback.code,
        message: fallback.message,
        httpStatus: response.status,
      };
    }

    return {
      success: Boolean(data.success),
      provider: 'gemini',
      credentialType: (data.credentialType as CredentialType) || credentialType,
      status: (data.status as GeminiTestStatus) || (data.success ? 'connected' : 'connection_failed'),
      code: data.code,
      reason: data.reason,
      message: data.message || (data.success ? GEMINI_UI_MESSAGES.SUCCESS : GEMINI_UI_MESSAGES.TEMPORARY_OUTAGE),
      model: data.model,
      errorType: data.code,
      httpStatus: data.httpStatus ?? response.status,
      isTemporaryOutage: Boolean(data.isTemporaryOutage),
      canSaveAsPending: Boolean(data.canSaveAsPending),
      maskedKey: data.maskedKey,
      diagnosticDetail: data.diagnosticDetail,
    };
  } catch (err: any) {
    const parsed = parseGeminiError(err);
    return {
      success: false,
      provider: 'gemini',
      credentialType,
      status: parsed.testStatus,
      code: parsed.code,
      message: parsed.message,
      errorType: parsed.classifiedError,
      httpStatus: parsed.status,
      isTemporaryOutage: parsed.testStatus === 'temporary_error' || parsed.testStatus === 'timeout',
      canSaveAsPending: parsed.testStatus === 'temporary_error' || parsed.testStatus === 'timeout',
    };
  }
}

export interface SaveGeminiKeyOptions {
  isAlreadyVerified?: boolean;
  verifiedResult?: GeminiTestResult;
  forceVerify?: boolean;
}

/**
 * Persists a personal Gemini API key via the authenticated server endpoint.
 * Verified keys are saved as verified ('connected'); temporary upstream outages (503/500/502/timeout)
 * are saved securely as 'pending_verification'; invalid/unauthorized keys are rejected.
 */
export async function saveGeminiKey(
  key: string,
  options?: SaveGeminiKeyOptions
): Promise<{
  success: boolean;
  error?: string;
  message?: string;
  status?: GeminiTestStatus;
  verificationStatus?: 'verified' | 'pending_verification' | 'invalid';
  maskedKey?: string;
  credentialType?: CredentialType;
  testResult?: GeminiTestResult;
  classifiedError?: string;
}> {
  const trimmedKey = key ? key.trim() : '';
  if (!trimmedKey) {
    return { success: false, error: GEMINI_UI_MESSAGES.INVALID_KEY, status: 'invalid' };
  }

  try {
    const token = await getAccessToken();
    if (!token) {
      return { success: false, error: 'You must be logged in to save API keys.' };
    }

    const response = await fetch('/api/gemini/keys', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        action: 'save',
        apiKey: trimmedKey,
        isAlreadyVerified: Boolean(options?.isAlreadyVerified),
        forceVerify: Boolean(options?.forceVerify),
      }),
    });

    const data = await response.json().catch(() => null);
    if (!data || typeof data !== 'object') {
      return {
        success: false,
        error: GEMINI_UI_MESSAGES.TEMPORARY_OUTAGE,
        status: 'temporary_error',
      };
    }

    if (!data.success) {
      return {
        success: false,
        error: data.error || data.message || GEMINI_UI_MESSAGES.INVALID_KEY,
        status: (data.status as GeminiTestStatus) || 'invalid',
        testResult: data.testResult,
        classifiedError: data.classifiedError,
      };
    }

    return {
      success: true,
      status: (data.status as GeminiTestStatus) || 'connected',
      verificationStatus: data.verificationStatus || 'verified',
      maskedKey: data.maskedKey,
      credentialType: data.credentialType,
      message: data.message,
      testResult: data.testResult,
    };
  } catch (err: any) {
    const parsed = parseGeminiError(err);
    return {
      success: false,
      error: parsed.message,
      status: parsed.testStatus,
      classifiedError: parsed.classifiedError,
    };
  }
}

/**
 * Retries verification for an already stored (e.g., pending_verification) personal Gemini key on the server.
 */
export async function verifySavedGeminiKey(): Promise<{
  success: boolean;
  error?: string;
  message?: string;
  status?: GeminiTestStatus;
  verificationStatus?: string;
  maskedKey?: string;
  credentialType?: CredentialType;
  testResult?: GeminiTestResult;
}> {
  try {
    const token = await getAccessToken();
    if (!token) {
      return { success: false, error: 'You must be logged in to verify your saved API key.' };
    }

    const response = await fetch('/api/gemini/keys', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        action: 'verify_saved',
      }),
    });

    const data = await response.json().catch(() => null);
    if (!data || typeof data !== 'object') {
      return {
        success: false,
        error: GEMINI_UI_MESSAGES.TEMPORARY_OUTAGE,
        status: 'temporary_error',
      };
    }

    return {
      success: Boolean(data.success),
      status: (data.status as GeminiTestStatus) || (data.success ? 'connected' : 'pending_verification'),
      verificationStatus: data.verificationStatus,
      maskedKey: data.maskedKey,
      credentialType: data.credentialType,
      message: data.message,
      error: data.error,
      testResult: data.testResult,
    };
  } catch (err: any) {
    const parsed = parseGeminiError(err);
    return {
      success: false,
      error: parsed.message,
      status: parsed.testStatus,
    };
  }
}

/**
 * Updates an existing Gemini API key.
 */
export async function updateGeminiKey(key: string): Promise<{ success: boolean; error?: string }> {
  return saveGeminiKey(key);
}

/**
 * Deletes the saved Gemini API key for the authenticated user.
 */
export async function deleteGeminiKey(): Promise<{ success: boolean; error?: string }> {
  try {
    const token = await getAccessToken();
    if (!token) {
      return { success: false, error: 'You must be logged in to delete API keys.' };
    }

    const response = await fetch('/api/gemini/keys', {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });

    const data = await response.json().catch(() => null);
    if (!response.ok || !data?.success) {
      return {
        success: false,
        error: data?.error || 'Failed to delete saved API key.',
      };
    }

    return { success: true };
  } catch (err: any) {
    const safeMsg = sanitizeErrorMessage(err, 'An unexpected error occurred.');
    console.error('Exception in deleteGeminiKey:', safeMsg);
    return { success: false, error: safeMsg };
  }
}
