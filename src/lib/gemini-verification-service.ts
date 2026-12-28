import { GoogleGenAI } from '@google/genai';
import { redactSecretsInText } from './secret-sanitizer.js';
import { recordGeminiVerificationOutcome } from './gemini-monitoring.js';

export const GEMINI_KEY_VERIFICATION_MODEL = 'gemini-helium';
export const DEFAULT_VERIFICATION_TIMEOUT_MS = 8_000;
export const DEFAULT_VERIFICATION_MAX_RETRIES = 2;
export const DEFAULT_BACKOFF_BASE_MS = 400;
export const DEFAULT_BACKOFF_MAX_MS = 3_000;
export const DEFAULT_MAX_CONCURRENT_VERIFICATIONS = 8;
export const DEFAULT_USER_TEST_RPM_LIMIT = 12;

export const GEMINI_VERIFICATION_MESSAGES = {
  INVALID_KEY: 'Your Gemini API key is invalid. Check the key and try again.',
  RATE_LIMIT: 'Gemini API rate limit reached. Please wait before retrying.',
  TEMPORARY_OUTAGE: 'Google Gemini is temporarily unavailable. Your key has not been marked invalid.',
  TIMEOUT: 'Gemini verification timed out. Please retry.',
  SUCCESS: 'Gemini API key verified successfully.',
} as const;

export type VerificationUiStatus =
  | 'connected'
  | 'pending_verification'
  | 'invalid'
  | 'permission_denied'
  | 'quota_exhausted'
  | 'temporary_error'
  | 'timeout'
  | 'network_error'
  | 'connection_failed';

export type VerificationCredentialType = 'standard' | 'authorization' | 'unknown';

export interface GeminiVerificationResponse {
  success: boolean;
  provider: 'gemini';
  credentialType: VerificationCredentialType;
  status: VerificationUiStatus;
  httpStatus: number;
  code: string;
  message: string;
  model: string;
  attempts: number;
  retried: boolean;
  isTemporaryOutage: boolean;
  canSaveAsPending: boolean;
  durationMs: number;
  diagnosticDetail?: string;
}

export interface GeminiVerificationDeps {
  createClient?: (apiKey: string) => {
    interactions?: {
      create: (params: Record<string, any>, options?: Record<string, any>) => Promise<any>;
    };
    models?: {
      generateContent: (params: Record<string, any>) => Promise<any>;
    };
  };
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  random?: () => number;
  model?: string;
  timeoutMs?: number;
  maxRetries?: number;
  backoffBaseMs?: number;
  totalBudgetMs?: number;
}

export function classifyCredentialFormat(key: string | null | undefined): VerificationCredentialType {
  if (!key) return 'unknown';
  const trimmed = key.trim();
  if (trimmed.startsWith('AIza')) return 'standard';
  if (trimmed.startsWith('AQ')) return 'authorization';
  return 'unknown';
}

export function maskGeminiApiKey(key: string | null | undefined): string {
  if (!key) return '[NO_KEY]';
  const trimmed = key.trim();
  if (trimmed.length <= 8) return '[REDACTED]';
  return `${trimmed.slice(0, 4)}...${trimmed.slice(-4)}`;
}

export function isHeaderSafeCredential(key: string): boolean {
  if (!key || key.length < 10 || key.length > 512) return false;
  // Printable ASCII only (prevents Fetch Headers.set TypeError on whitespace/newlines/Unicode)
  return /^[\x21-\x7E]+$/.test(key);
}

export interface ClassifiedUpstreamError {
  httpStatus: number;
  status: VerificationUiStatus;
  code: string;
  message: string;
  retryable: boolean;
  isTemporaryOutage: boolean;
  diagnosticDetail?: string;
}

export function classifyVerificationError(err: any, isLocalTimeout: boolean = false): ClassifiedUpstreamError {
  let httpStatus = Number(err?.status || err?.statusCode || err?.response?.status || 0);
  let rpcCode = typeof err?.code === 'string' ? err.code : '';
  let rawMessage = typeof err?.message === 'string' ? err.message : String(err || '');

  // Unwrap JSON error body if present
  const trimmed = rawMessage.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed?.error) {
        if (parsed.error.code) httpStatus = Number(parsed.error.code);
        if (parsed.error.status) rpcCode = String(parsed.error.status);
        if (parsed.error.message) rawMessage = String(parsed.error.message);
      }
    } catch {
      // ignore non-JSON message
    }
  }

  const cleanMsg = redactSecretsInText(rawMessage);
  const lower = cleanMsg.toLowerCase();
  const rpcUpper = rpcCode.toUpperCase();

  // Local Abort/Timeout
  if (
    isLocalTimeout ||
    err?.name === 'TimeoutError' ||
    httpStatus === 408 ||
    lower.includes('timed out') ||
    lower.includes('timeout') ||
    lower.includes('etimedout') ||
    lower.includes('econnaborted')
  ) {
    return {
      httpStatus: 408,
      status: 'timeout',
      code: 'VERIFICATION_TIMEOUT',
      message: GEMINI_VERIFICATION_MESSAGES.TIMEOUT,
      retryable: true,
      isTemporaryOutage: true,
      diagnosticDetail: cleanMsg || 'Request timed out',
    };
  }

  // 401 Unauthorized / Invalid API Key
  if (
    httpStatus === 401 ||
    rpcUpper === 'UNAUTHENTICATED' ||
    lower.includes('api_key_invalid') ||
    lower.includes('api key not valid') ||
    lower.includes('invalid api key') ||
    lower.includes('access_token_type_unsupported') ||
    lower.includes('unauthenticated')
  ) {
    return {
      httpStatus: httpStatus === 400 ? 400 : 401,
      status: 'invalid',
      code: 'INVALID_CREDENTIALS',
      message: GEMINI_VERIFICATION_MESSAGES.INVALID_KEY,
      retryable: false,
      isTemporaryOutage: false,
      diagnosticDetail: cleanMsg,
    };
  }

  // 403 Forbidden / Permission Denied
  if (
    httpStatus === 403 ||
    rpcUpper === 'PERMISSION_DENIED' ||
    lower.includes('permission denied') ||
    lower.includes('permission_denied') ||
    lower.includes('denied access') ||
    lower.includes('forbidden')
  ) {
    return {
      httpStatus: 403,
      status: 'permission_denied',
      code: 'PERMISSION_ERROR',
      message: GEMINI_VERIFICATION_MESSAGES.INVALID_KEY,
      retryable: false,
      isTemporaryOutage: false,
      diagnosticDetail: cleanMsg,
    };
  }

  // 404 Not Found / Invalid Model or Endpoint
  if (
    httpStatus === 404 ||
    rpcUpper === 'NOT_FOUND' ||
    (lower.includes('model') && lower.includes('not found')) ||
    lower.includes('is not found for api version')
  ) {
    return {
      httpStatus: 404,
      status: 'temporary_error',
      code: 'INVALID_MODEL_OR_ENDPOINT',
      message: GEMINI_VERIFICATION_MESSAGES.TEMPORARY_OUTAGE,
      retryable: false,
      isTemporaryOutage: true,
      diagnosticDetail: cleanMsg,
    };
  }

  // 400 Bad Request / Invalid Credential Format
  if (
    httpStatus === 400 ||
    rpcUpper === 'INVALID_ARGUMENT' ||
    lower.includes('invalid argument') ||
    lower.includes('invalid_argument') ||
    lower.includes('bad request')
  ) {
    return {
      httpStatus: 400,
      status: 'invalid',
      code: 'INVALID_CREDENTIALS',
      message: GEMINI_VERIFICATION_MESSAGES.INVALID_KEY,
      retryable: false,
      isTemporaryOutage: false,
      diagnosticDetail: cleanMsg,
    };
  }

  // 429 Rate Limit / Quota Exhausted
  if (
    httpStatus === 429 ||
    rpcUpper === 'RESOURCE_EXHAUSTED' ||
    lower.includes('429') ||
    lower.includes('resource_exhausted') ||
    lower.includes('quota') ||
    lower.includes('rate limit')
  ) {
    return {
      httpStatus: 429,
      status: 'quota_exhausted',
      code: 'RATE_LIMIT_REACHED',
      message: GEMINI_VERIFICATION_MESSAGES.RATE_LIMIT,
      retryable: false,
      isTemporaryOutage: false,
      diagnosticDetail: cleanMsg,
    };
  }

  // 500 / 502 / 503 / 504 Upstream Outages (preserve distinct HTTP status codes)
  if (httpStatus === 500 || rpcUpper === 'INTERNAL') {
    return {
      httpStatus: 500,
      status: 'temporary_error',
      code: 'UPSTREAM_500',
      message: GEMINI_VERIFICATION_MESSAGES.TEMPORARY_OUTAGE,
      retryable: true,
      isTemporaryOutage: true,
      diagnosticDetail: cleanMsg,
    };
  }

  if (httpStatus === 502 || lower.includes('502') || lower.includes('bad gateway')) {
    return {
      httpStatus: 502,
      status: 'temporary_error',
      code: 'UPSTREAM_502',
      message: GEMINI_VERIFICATION_MESSAGES.TEMPORARY_OUTAGE,
      retryable: true,
      isTemporaryOutage: true,
      diagnosticDetail: cleanMsg,
    };
  }

  if (httpStatus === 504 || rpcUpper === 'DEADLINE_EXCEEDED' || lower.includes('504') || lower.includes('deadline_exceeded')) {
    return {
      httpStatus: 504,
      status: 'temporary_error',
      code: 'UPSTREAM_504',
      message: GEMINI_VERIFICATION_MESSAGES.TEMPORARY_OUTAGE,
      retryable: true,
      isTemporaryOutage: true,
      diagnosticDetail: cleanMsg,
    };
  }

  if (
    httpStatus === 503 ||
    rpcUpper === 'UNAVAILABLE' ||
    lower.includes('503') ||
    lower.includes('unavailable') ||
    lower.includes('high demand') ||
    lower.includes('spikes in demand')
  ) {
    return {
      httpStatus: 503,
      status: 'temporary_error',
      code: 'UPSTREAM_503',
      message: GEMINI_VERIFICATION_MESSAGES.TEMPORARY_OUTAGE,
      retryable: true,
      isTemporaryOutage: true,
      diagnosticDetail: cleanMsg,
    };
  }

  // Other 5xx
  if (httpStatus >= 500 && httpStatus < 600) {
    return {
      httpStatus,
      status: 'temporary_error',
      code: `UPSTREAM_${httpStatus}`,
      message: GEMINI_VERIFICATION_MESSAGES.TEMPORARY_OUTAGE,
      retryable: true,
      isTemporaryOutage: true,
      diagnosticDetail: cleanMsg,
    };
  }

  // Network transport errors
  if (
    lower.includes('enotfound') ||
    lower.includes('econnrefused') ||
    lower.includes('econnreset') ||
    lower.includes('fetch failed') ||
    lower.includes('network')
  ) {
    return {
      httpStatus: 503,
      status: 'temporary_error',
      code: 'NETWORK_ERROR',
      message: GEMINI_VERIFICATION_MESSAGES.TEMPORARY_OUTAGE,
      retryable: true,
      isTemporaryOutage: true,
      diagnosticDetail: cleanMsg,
    };
  }

  return {
    httpStatus: httpStatus || 502,
    status: 'connection_failed',
    code: rpcCode || 'VERIFICATION_FAILED',
    message: GEMINI_VERIFICATION_MESSAGES.TEMPORARY_OUTAGE,
    retryable: false,
    isTemporaryOutage: true,
    diagnosticDetail: cleanMsg,
  };
}

/**
 * Bounded async semaphore so simultaneous user verifications do not stampede Gemini.
 */
class AsyncSemaphore {
  private active = 0;
  private queue: Array<() => void> = [];

  constructor(private readonly maxConcurrent: number) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.maxConcurrent) {
      await new Promise<void>((resolve) => this.queue.push(resolve));
    }
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      const next = this.queue.shift();
      if (next) next();
    }
  }
}

export class PerUserVerificationRateLimiter {
  private readonly windows = new Map<string, number[]>();

  constructor(
    private readonly maxPerMinute: number = DEFAULT_USER_TEST_RPM_LIMIT,
    private readonly nowFn: () => number = () => Date.now()
  ) {}

  public checkAndRecord(userId: string): boolean {
    if (!userId) return true;
    const now = this.nowFn();
    const cutoff = now - 60_000;
    const timestamps = (this.windows.get(userId) || []).filter((ts) => ts > cutoff);
    if (timestamps.length >= this.maxPerMinute) {
      this.windows.set(userId, timestamps);
      return false;
    }
    timestamps.push(now);
    this.windows.set(userId, timestamps);
    return true;
  }
}

const verificationSemaphore = new AsyncSemaphore(DEFAULT_MAX_CONCURRENT_VERIFICATIONS);
const userVerificationRateLimiter = new PerUserVerificationRateLimiter();
const inFlightVerifications = new Map<string, Promise<GeminiVerificationResponse>>();

function computeFingerprint(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export function createServerGeminiClient(apiKey: string) {
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

/**
 * Verifies a user's personal Gemini credential independently on the server.
 * Never falls back to any shared server-side Gemini API key.
 * Never logs full credentials.
 */
export async function verifyGeminiCredential(
  rawApiKey: string,
  context: { userId?: string; userEmail?: string; bypassDeduplication?: boolean } = {},
  deps: GeminiVerificationDeps = {}
): Promise<GeminiVerificationResponse> {
  const nowFn = deps.now || (() => Date.now());
  const startTime = nowFn();
  const trimmedKey = typeof rawApiKey === 'string' ? rawApiKey.trim() : '';
  const credentialType = classifyCredentialFormat(trimmedKey);
  const model = deps.model || GEMINI_KEY_VERIFICATION_MODEL;

  if (!trimmedKey || !isHeaderSafeCredential(trimmedKey)) {
    return {
      success: false,
      provider: 'gemini',
      credentialType,
      status: 'invalid',
      httpStatus: 400,
      code: 'INVALID_CREDENTIALS',
      message: GEMINI_VERIFICATION_MESSAGES.INVALID_KEY,
      model,
      attempts: 0,
      retried: false,
      isTemporaryOutage: false,
      canSaveAsPending: false,
      durationMs: nowFn() - startTime,
    };
  }

  if (context.userId && !context.bypassDeduplication && !deps.createClient) {
    if (!userVerificationRateLimiter.checkAndRecord(context.userId)) {
      return {
        success: false,
        provider: 'gemini',
        credentialType,
        status: 'quota_exhausted',
        httpStatus: 429,
        code: 'RATE_LIMIT_REACHED',
        message: GEMINI_VERIFICATION_MESSAGES.RATE_LIMIT,
        model,
        attempts: 0,
        retried: false,
        isTemporaryOutage: false,
        canSaveAsPending: false,
        durationMs: nowFn() - startTime,
      };
    }
  }

  const dedupeKey = context.userId
    ? `${context.userId}:${computeFingerprint(trimmedKey)}:${model}`
    : null;

  if (dedupeKey && !context.bypassDeduplication && !deps.createClient) {
    const existing = inFlightVerifications.get(dedupeKey);
    if (existing) {
      return existing;
    }
  }

  const runPromise = verificationSemaphore.run(async (): Promise<GeminiVerificationResponse> => {
    const timeoutMs = Math.max(500, deps.timeoutMs ?? DEFAULT_VERIFICATION_TIMEOUT_MS);
    const maxRetries = Math.max(0, deps.maxRetries ?? DEFAULT_VERIFICATION_MAX_RETRIES);
    const backoffBaseMs = Math.max(10, deps.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS);
    const totalBudgetMs = Math.max(timeoutMs, deps.totalBudgetMs ?? 20_000);
    const sleepFn = deps.sleep || ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const randomFn = deps.random || Math.random;
    const clientFactory = deps.createClient || createServerGeminiClient;

    // Instantiate a completely isolated client for THIS user's submitted credential only
    const ai = clientFactory(trimmedKey);

    let attempts = 0;
    let lastClassification: ClassifiedUpstreamError | null = null;

    while (attempts <= maxRetries) {
      attempts++;
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | null = null;
      let didTimeout = false;

      try {
        const callPromise = ai.interactions?.create
          ? ai.interactions.create(
              {
                model,
                input: 'Reply with OK.',
                store: false,
              },
              {
                timeout: timeoutMs,
                maxRetries: 0,
                signal: controller.signal,
              }
            )
          : ai.models!.generateContent({
              model,
              contents: 'Reply with OK.',
              config: {
                httpOptions: { timeout: timeoutMs },
                abortSignal: controller.signal,
              },
            });

        // Prevent unhandled late rejection if timeout wins race
        callPromise.catch(() => {});

        const timeoutPromise = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            didTimeout = true;
            controller.abort();
            const timeoutErr = new Error(`Gemini verification timed out after ${timeoutMs}ms`);
            timeoutErr.name = 'TimeoutError';
            reject(timeoutErr);
          }, timeoutMs);
        });

        await Promise.race([callPromise, timeoutPromise]);
        if (timer) clearTimeout(timer);

        const durationMs = nowFn() - startTime;
        console.log(
          `[Gemini Key Verification] user=${context.userId || 'anon'} type=${credentialType} masked=${maskGeminiApiKey(trimmedKey)} model=${model} status=200 attempts=${attempts} durationMs=${durationMs}`
        );

        await recordGeminiVerificationOutcome({
          userId: context.userId,
          model,
          success: true,
          httpStatus: 200,
          code: 'VERIFIED',
        });

        return {
          success: true,
          provider: 'gemini',
          credentialType,
          status: 'connected',
          httpStatus: 200,
          code: 'VERIFIED',
          message: GEMINI_VERIFICATION_MESSAGES.SUCCESS,
          model,
          attempts,
          retried: attempts > 1,
          isTemporaryOutage: false,
          canSaveAsPending: false,
          durationMs,
        };
      } catch (err: any) {
        if (timer) clearTimeout(timer);

        const classified = classifyVerificationError(err, didTimeout);
        lastClassification = classified;

        const elapsed = nowFn() - startTime;
        const canRetry = classified.retryable && attempts <= maxRetries;

        if (canRetry) {
          const expDelay = Math.min(DEFAULT_BACKOFF_MAX_MS, backoffBaseMs * Math.pow(2, attempts - 1));
          const jitter = Math.floor(randomFn() * Math.max(1, Math.floor(backoffBaseMs * 0.5)));
          const delayMs = expDelay + jitter;

          if (elapsed + delayMs + 250 < totalBudgetMs) {
            console.warn(
              `[Gemini Key Verification] Retryable upstream status=${classified.httpStatus} (${classified.code}) attempt=${attempts}/${maxRetries + 1}; backing off ${delayMs}ms`
            );
            await sleepFn(delayMs);
            continue;
          }
        }

        const durationMs = nowFn() - startTime;
        console.warn(
          `[Gemini Key Verification] Failed user=${context.userId || 'anon'} type=${credentialType} masked=${maskGeminiApiKey(trimmedKey)} model=${model} httpStatus=${classified.httpStatus} code=${classified.code} attempts=${attempts} durationMs=${durationMs}`
        );

        await recordGeminiVerificationOutcome({
          userId: context.userId,
          model,
          success: false,
          httpStatus: classified.httpStatus,
          code: classified.code,
          errorMessage: classified.diagnosticDetail || classified.message,
        });

        return {
          success: false,
          provider: 'gemini',
          credentialType,
          status: classified.status,
          httpStatus: classified.httpStatus,
          code: classified.code,
          message: classified.message,
          model,
          attempts,
          retried: attempts > 1,
          isTemporaryOutage: classified.isTemporaryOutage,
          canSaveAsPending: classified.isTemporaryOutage,
          durationMs,
          diagnosticDetail: classified.diagnosticDetail,
        };
      }
    }

    const durationMs = nowFn() - startTime;
    return {
      success: false,
      provider: 'gemini',
      credentialType,
      status: lastClassification?.status || 'temporary_error',
      httpStatus: lastClassification?.httpStatus || 503,
      code: lastClassification?.code || 'UPSTREAM_503',
      message: lastClassification?.message || GEMINI_VERIFICATION_MESSAGES.TEMPORARY_OUTAGE,
      model,
      attempts,
      retried: attempts > 1,
      isTemporaryOutage: lastClassification?.isTemporaryOutage ?? true,
      canSaveAsPending: lastClassification?.isTemporaryOutage ?? true,
      durationMs,
      diagnosticDetail: lastClassification?.diagnosticDetail,
    };
  });

  if (dedupeKey && !context.bypassDeduplication && !deps.createClient) {
    inFlightVerifications.set(dedupeKey, runPromise);
    runPromise.finally(() => {
      if (inFlightVerifications.get(dedupeKey) === runPromise) {
        inFlightVerifications.delete(dedupeKey);
      }
    });
  }

  return runPromise;
}
