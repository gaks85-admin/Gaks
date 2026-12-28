import { createClient } from '@supabase/supabase-js';
import { GoogleGenAI } from '@google/genai';
import { sendTelegramMessage } from './telegramWrapper.js';
import { resolveUserGeminiKey, classifyAndRedactGeminiError, GeminiQuotaDetails, redactApiKeyInText } from './gemini-key-resolver.js';
import { checkAndIncrementGeminiBudget, STRICT_MAX_GEMINI_CALLS_PER_USER_PER_DAY } from './gemini-budget-tracker.js';
import { recordGeminiRuntimeOutcome } from './gemini-monitoring.js';

export const GEMINI_API_DEADLINE_MS = 14_000;
export const GEMINI_APPLICATION_TIMEOUT_MS = 12_000;
export const GEMINI_MARKET_WATCHER_MODEL = 'gemini-3.6-flash';

// Simplified Error Classification
export type GeminiErrorType = 'invalid_key' | 'quota_exceeded' | 'rate_limited' | 'temporary_failure' | 'unknown_error';

export class UserGeminiRateLimiter {
  private requestsMap = new Map<string, number[]>();
  private maxRpm: number;
  private maxRpd: number;

  constructor(
    maxRpm: number = Number(process.env.MAX_GEMINI_RPM_PER_USER) || 10,
    maxRpd: number = Number(process.env.MAX_GEMINI_RPD_PER_USER) || STRICT_MAX_GEMINI_CALLS_PER_USER_PER_DAY
  ) {
    this.maxRpm = Math.max(1, maxRpm);
    this.maxRpd = Math.min(STRICT_MAX_GEMINI_CALLS_PER_USER_PER_DAY, Math.max(1, maxRpd));
  }

  public canMakeRequest(userId: string): { allowed: boolean; currentRpm: number; maxRpm: number; currentRpd: number; maxRpd: number } {
    if (!userId) return { allowed: true, currentRpm: 0, maxRpm: this.maxRpm, currentRpd: 0, maxRpd: this.maxRpd };
    const now = Date.now();
    const oneMinuteAgo = now - 60000;
    const oneDayAgo = now - 86400000; // 24 hours rolling window

    const userTimestamps = (this.requestsMap.get(userId) || []).filter(ts => ts > oneDayAgo);
    this.requestsMap.set(userId, userTimestamps);

    const currentRpm = userTimestamps.filter(ts => ts > oneMinuteAgo).length;
    const currentRpd = userTimestamps.length;

    if (currentRpm >= this.maxRpm) {
      return { allowed: false, currentRpm, maxRpm: this.maxRpm, currentRpd, maxRpd: this.maxRpd };
    }
    if (currentRpd >= this.maxRpd) {
      return { allowed: false, currentRpm, maxRpm: this.maxRpm, currentRpd, maxRpd: this.maxRpd };
    }
    return { allowed: true, currentRpm, maxRpm: this.maxRpm, currentRpd, maxRpd: this.maxRpd };
  }

  public recordRequest(userId: string): void {
    if (!userId) return;
    const now = Date.now();
    const oneDayAgo = now - 86400000;
    const userTimestamps = (this.requestsMap.get(userId) || []).filter(ts => ts > oneDayAgo);
    userTimestamps.push(now);
    this.requestsMap.set(userId, userTimestamps);
  }
}

export const globalUserGeminiRateLimiter = new UserGeminiRateLimiter();

export function classifyGeminiError(error: any): GeminiErrorType {
    const { diagnosticStatus } = classifyAndRedactGeminiError(error);
    if (diagnosticStatus === 'INVALID_KEY' || diagnosticStatus === 'PERMISSION_ERROR') return 'invalid_key';
    if (diagnosticStatus.startsWith('QUOTA_')) return 'quota_exceeded';
    if (diagnosticStatus === 'TIMEOUT' || diagnosticStatus === 'TEMPORARY_ERROR' || diagnosticStatus === 'CANCELLED') return 'temporary_failure';
    return 'unknown_error';
}

export interface BoundedGeminiOptions {
  model?: string;
  contents: string;
  config?: any;
  timeoutMs?: number; // Application-level timeout (default 8000ms)
  apiDeadlineMs?: number; // Gemini API deadline (default 10000ms, MUST be >= 10000ms)
  maxRetriesFor503?: number; // default 1 (max 2 attempts total)
  backoffMsFor503?: number; // default 500ms
  remainingGlobalBudgetMs?: number; // remaining ms in global cron deadline
}

export interface BoundedGeminiResult {
  success: boolean;
  text?: string;
  errorType?: 'TIMEOUT' | 'TEMPORARY_ERROR' | 'QUOTA_EXHAUSTED' | 'INVALID_CREDENTIALS' | 'PERMISSION_ERROR' | 'INVALID_REQUEST' | 'CANCELLED' | 'UNKNOWN_ERROR';
  diagnosticStatus?: string;
  quotaDetails?: GeminiQuotaDetails;
  cleanErrorMessage?: string;
  attemptsExecuted: number;
  durationMs: number;
  retried: boolean;
}

/**
 * Bounded execution layer for Gemini AI requests.
 * Enforces per-user rate limiting, hard timeouts (10,000ms API deadline / 10,500ms app timeout),
 * 503 single retry with backoff and global deadline check,
 * 429 quota handling without retry, fail closed, and structured logging.
 */
export interface BoundedGeminiContext {
  userId?: string;
  userEmail?: string;
  watcherId?: string;
  pair?: string;
  timeframe?: string;
  keySource?: string;
  requestId?: string;
}

function extractQuotaModelFromError(err: any): string {
  const msg = err?.message || String(err);
  const match = msg.match(/(?:models\/|model\s+)?(gemini-[a-zA-Z0-9_.-]+)/i);
  return match ? match[1] : 'NOT_SPECIFIED_IN_ERROR_RESPONSE';
}

/**
 * Bounded execution layer for Gemini AI requests.
 * Enforces per-user rate limiting,
 * 503 single retry with backoff and global deadline check,
 * 429 quota handling without retry, fail closed, and structured logging.
 */
export async function executeBoundedGeminiCall(
  ai: GoogleGenAI,
  options: BoundedGeminiOptions,
  context: BoundedGeminiContext
): Promise<BoundedGeminiResult> {
  const model = options.model || GEMINI_MARKET_WATCHER_MODEL;
  const apiDeadlineMs = Math.max(10_000, options.apiDeadlineMs ?? GEMINI_API_DEADLINE_MS);
  const appTimeoutMs = options.timeoutMs ?? GEMINI_APPLICATION_TIMEOUT_MS;
  const maxRetriesFor503 = options.maxRetriesFor503 ?? 1;
  const backoffMs = options.backoffMsFor503 ?? 500;

  const userStr = context.userEmail || context.userId || 'unknown';
  const watcherStr = context.watcherId || 'unknown';
  const pairStr = context.pair || 'unknown';
  const timeframeStr = context.timeframe || 'unknown';
  const keySourceStr = context.keySource || 'user_api_keys';

  // Check per-user rate limiter before executing
  const isDebug = process.env.LOG_LEVEL === 'debug' || process.env.DEBUG === 'true';

  if (context.userId) {
    const limitCheck = globalUserGeminiRateLimiter.canMakeRequest(context.userId);
    if (!limitCheck.allowed) {
      const isDaily = limitCheck.currentRpd >= limitCheck.maxRpd;
      const metricStr = isDaily ? `${limitCheck.currentRpd}/${limitCheck.maxRpd} RPD (daily budget)` : `${limitCheck.currentRpm}/${limitCheck.maxRpm} RPM`;
      console.log(`[GEMINI] SKIP | reason=${isDaily ? 'daily_budget_reached' : 'rate_limit_exceeded'} | current=${metricStr}`);
      if (isDebug) {
        console.log(`[GEMINI RATE LIMIT SKIPPED] User: ${userStr} | Watcher: ${watcherStr} | Pair: ${pairStr} | TF: ${timeframeStr} | Model: ${model}`);
      }

      return {
        success: false,
        errorType: 'QUOTA_EXHAUSTED',
        diagnosticStatus: isDaily ? 'QUOTA_RPD' : 'QUOTA_RPM',
        cleanErrorMessage: `Application per-user Gemini rate limit safety threshold reached (${metricStr})`,
        attemptsExecuted: 0,
        durationMs: 0,
        retried: false
      };
    }
  }

  let attempt = 0;
  let retried = false;
  const startTime = Date.now();

  while (attempt <= maxRetriesFor503) {
    if (context.userId) {
      const retryLimitCheck = globalUserGeminiRateLimiter.canMakeRequest(context.userId);
      if (!retryLimitCheck.allowed) {
        const isDaily = retryLimitCheck.currentRpd >= retryLimitCheck.maxRpd;
        const metricStr = isDaily ? `${retryLimitCheck.currentRpd}/${retryLimitCheck.maxRpd} RPD (daily budget)` : `${retryLimitCheck.currentRpm}/${retryLimitCheck.maxRpm} RPM`;
        return {
          success: false,
          errorType: 'QUOTA_EXHAUSTED',
          diagnosticStatus: isDaily ? 'QUOTA_RPD' : 'QUOTA_RPM',
          cleanErrorMessage: `Application per-user Gemini rate limit safety threshold reached (${metricStr})`,
          attemptsExecuted: attempt,
          durationMs: Date.now() - startTime,
          retried
        };
      }
      globalUserGeminiRateLimiter.recordRequest(context.userId);
    }

    attempt++;
    if (attempt > 1) {
      retried = true;
    }
    const attemptStart = Date.now();

    // Pre-flight check: ensure remaining global cron budget allows execution
    const elapsedSoFar = Date.now() - startTime;
    const remainingGlobalBudget = options.remainingGlobalBudgetMs !== undefined
      ? options.remainingGlobalBudgetMs - elapsedSoFar
      : 25000;

    if (options.remainingGlobalBudgetMs !== undefined && remainingGlobalBudget < appTimeoutMs) {
      console.log(`[GEMINI] SKIP | reason=insufficient_cron_budget | remaining=${remainingGlobalBudget}ms`);
      if (isDebug) {
        console.log(`[GEMINI SKIP] User: ${userStr} | Watcher: ${watcherStr} | Pair: ${pairStr} | TF: ${timeframeStr} | Remaining: ${remainingGlobalBudget}ms`);
      }

      return {
        success: false,
        errorType: 'TIMEOUT',
        diagnosticStatus: 'CRON_DEADLINE',
        cleanErrorMessage: `Insufficient remaining global cron budget (${remainingGlobalBudget}ms) to safely execute Gemini request (${appTimeoutMs}ms required)`,
        attemptsExecuted: Math.max(0, attempt - 1),
        durationMs: Date.now() - startTime,
        retried
      };
    }

    const effectiveApiDeadlineMs = apiDeadlineMs;
    const effectiveAppTimeoutMs = appTimeoutMs;
    const thinkingLevel = options.config?.thinkingConfig?.thinkingLevel || 'minimal';

    if (isDebug) {
      console.log(`[GEMINI REQUEST START] User: ${userStr} | Watcher: ${watcherStr} | Pair: ${pairStr} | TF: ${timeframeStr} | Model: ${model} | Timeout: ${effectiveAppTimeoutMs}ms`);
    }

    const controller = new AbortController();
    let timeoutTimer: NodeJS.Timeout | null = null;
    let didTimeout = false;

    try {
      const mergedConfig = {
        ...(options.config || {}),
        httpOptions: {
          timeout: effectiveApiDeadlineMs,
          ...(options.config?.httpOptions || {})
        },
        thinkingConfig: {
          thinkingLevel: thinkingLevel,
          ...(options.config?.thinkingConfig || {})
        },
        abortSignal: controller.signal,
        signal: controller.signal
      };

      const fetchPromise = ai.models.generateContent({
        model: model,
        contents: options.contents,
        config: mergedConfig
      });

      // Safely catch late rejections on the fetch promise to prevent unhandled promise rejections
      fetchPromise.catch(() => {
        // Handled silently to avoid polluting late rejection logs after timeout or cancellation
      });

      const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutTimer = setTimeout(() => {
          didTimeout = true;
          controller.abort();
          const err = new Error(`Gemini request timed out after ${effectiveAppTimeoutMs}ms`);
          err.name = 'TimeoutError';
          reject(err);
        }, effectiveAppTimeoutMs);
      });

      const aiResponse = await Promise.race([fetchPromise, timeoutPromise]);
      if (timeoutTimer) clearTimeout(timeoutTimer);

      const attemptDuration = Date.now() - attemptStart;
      const totalDuration = Date.now() - startTime;

      let rawText = '';
      if (typeof (aiResponse as any)?.text === 'function') {
        rawText = await (aiResponse as any).text();
      } else if (typeof aiResponse?.text === 'string') {
        rawText = aiResponse.text;
      } else {
        rawText = (aiResponse as any)?.candidates?.[0]?.content?.parts?.[0]?.text ?? '';
      }

      console.log(`[GEMINI] CALL | model=${model} | duration=${attemptDuration}ms | status=OK`);

      void recordGeminiRuntimeOutcome({
        userId: context.userId,
        watcherId: context.watcherId,
        model,
        success: true,
      });

      return {
        success: true,
        text: rawText,
        diagnosticStatus: 'SUCCESS',
        attemptsExecuted: attempt,
        durationMs: totalDuration,
        retried
      };

    } catch (err: any) {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      const attemptDuration = Date.now() - attemptStart;
      const totalDuration = Date.now() - startTime;
      const classification = classifyAndRedactGeminiError(err);
      let { diagnosticStatus, cleanErrorMessage, is503, is504, isTimeout, isCancelled, isQuota, quotaDetails } = classification;

      // If the cancellation was caused by our own timeout mechanism
      if (didTimeout) {
        isTimeout = true;
        isCancelled = false;
        diagnosticStatus = 'TIMEOUT';
        cleanErrorMessage = `Gemini request timed out after ${effectiveAppTimeoutMs}ms`;
      }

      if (isDebug) {
        console.log(`[GEMINI REQUEST END] User: ${userStr} | Watcher: ${watcherStr} | Pair: ${pairStr} | Status: ${diagnosticStatus} | Duration: ${attemptDuration}ms`);
      }

      // 1. LOCAL APPLICATION TIMEOUT (Our timeout mechanism fired or TimeoutError)
      if (isTimeout || err?.name === 'TimeoutError' || diagnosticStatus === 'TIMEOUT') {
        const timeoutMsg = `Gemini request timed out after ${effectiveAppTimeoutMs}ms`;
        console.log(`[GEMINI] TIMEOUT | duration=${effectiveAppTimeoutMs}ms`);
        void recordGeminiRuntimeOutcome({
          userId: context.userId,
          watcherId: context.watcherId,
          model,
          success: false,
          errorType: 'TIMEOUT',
          diagnosticStatus: 'TIMEOUT',
          cleanErrorMessage: timeoutMsg,
        });

        return {
          success: false,
          errorType: 'TIMEOUT',
          diagnosticStatus: 'TIMEOUT',
          cleanErrorMessage: timeoutMsg,
          attemptsExecuted: attempt,
          durationMs: totalDuration,
          retried
        };
      }

      // 2. GENUINE EXTERNAL / CALLER / NETWORK CANCELLATION (didTimeout === false)
      if (isCancelled || diagnosticStatus === 'CANCELLED') {
        const cancelMsg = cleanErrorMessage || 'The operation was cancelled by caller or network';
        console.log(`[GEMINI] CANCELLED | reason=caller_or_network`);

        return {
          success: false,
          errorType: 'CANCELLED',
          diagnosticStatus: 'CANCELLED',
          cleanErrorMessage: cancelMsg,
          attemptsExecuted: attempt,
          durationMs: totalDuration,
          retried
        };
      }

      // 2. 400 / INVALID_REQUEST (including minimum deadline errors)
      if (diagnosticStatus === 'INVALID_REQUEST') {
        console.log(`[GEMINI] ERROR | status=INVALID_REQUEST | retry=0 | duration=${totalDuration}ms`);
        if (isDebug) {
          console.log(`[GEMINI INVALID REQUEST] User: ${userStr} | Watcher: ${watcherStr} | Redacted Msg: ${cleanErrorMessage}`);
        }

        return {
          success: false,
          errorType: 'INVALID_REQUEST',
          diagnosticStatus: 'INVALID_REQUEST',
          cleanErrorMessage: cleanErrorMessage || 'Invalid request configuration (400)',
          attemptsExecuted: attempt,
          durationMs: totalDuration,
          retried: false
        };
      }

      // 2. 504 / DEADLINE_EXCEEDED: Fail fast, DO NOT RETRY
      if (is504) {
        console.log(`[GEMINI] ERROR | status=TEMPORARY_504 | retry=0 | duration=${totalDuration}ms`);

        return {
          success: false,
          errorType: 'TEMPORARY_ERROR',
          diagnosticStatus: 'TEMPORARY_504',
          cleanErrorMessage: cleanErrorMessage || 'Deadline expired before operation could complete (504)',
          attemptsExecuted: attempt,
          durationMs: totalDuration,
          retried: false
        };
      }

      // 3. 429 / QUOTA_EXHAUSTED: DO NOT RETRY
      if (isQuota || diagnosticStatus.startsWith('QUOTA_')) {
        console.log(`[GEMINI] ERROR | status=${diagnosticStatus} | retry=0 | duration=${totalDuration}ms`);
        if (isDebug) {
          console.log(`[GEMINI QUOTA] User: ${userStr} | Watcher: ${watcherStr} | Clean Msg: ${cleanErrorMessage}`);
        }

        return {
          success: false,
          errorType: 'QUOTA_EXHAUSTED',
          diagnosticStatus,
          quotaDetails,
          cleanErrorMessage: cleanErrorMessage || 'Quota exceeded or rate limit reached (429)',
          attemptsExecuted: attempt,
          durationMs: totalDuration,
          retried
        };
      }

      // 4. 503 / UNAVAILABLE: At most 1 retry if global deadline permits
      if (is503) {
        if (attempt <= maxRetriesFor503) {
          const elapsedSoFar = Date.now() - startTime;
          const remainingBudget = (options.remainingGlobalBudgetMs ?? 25000) - elapsedSoFar;
          if (remainingBudget < (backoffMs + effectiveAppTimeoutMs + 500)) {
            console.log(`[GEMINI] ERROR | status=TEMPORARY_503 | retry=0 | duration=${totalDuration}ms`);

            return {
              success: false,
              errorType: 'TEMPORARY_ERROR',
              diagnosticStatus: 'TEMPORARY_503',
              cleanErrorMessage: 'Gemini 503 retry skipped due to insufficient remaining global deadline budget',
              attemptsExecuted: attempt,
              durationMs: totalDuration,
              retried
            };
          }

          console.log(`[GEMINI] ERROR | status=TEMPORARY_503 | retry=1 | duration=${totalDuration}ms`);
          await new Promise(resolve => setTimeout(resolve, backoffMs));
          continue;
        } else {
          console.log(`[GEMINI] ERROR | status=TEMPORARY_503 | retry=1 | duration=${totalDuration}ms`);
          void recordGeminiRuntimeOutcome({
            userId: context.userId,
            watcherId: context.watcherId,
            model,
            success: false,
            errorType: 'TEMPORARY_ERROR',
            diagnosticStatus: 'TEMPORARY_503',
            cleanErrorMessage: cleanErrorMessage || 'Gemini service 503 unavailable after retry',
          });
          return {
            success: false,
            errorType: 'TEMPORARY_ERROR',
            diagnosticStatus: 'TEMPORARY_503',
            cleanErrorMessage: cleanErrorMessage || 'Gemini service 503 unavailable after retry',
            attemptsExecuted: attempt,
            durationMs: totalDuration,
            retried
          };
        }
      }

      // 5. Other non-retryable errors (400, 401, 403, etc.)
      console.log(`[GEMINI] ERROR | status=${diagnosticStatus} | retry=0 | duration=${totalDuration}ms`);
      if (isDebug) {
        console.log(`[GEMINI FAILURE] User: ${userStr} | Watcher: ${watcherStr} | Status: ${diagnosticStatus} | Clean Msg: ${cleanErrorMessage}`);
      }

      const finalErrorType = (diagnosticStatus as string) === 'INVALID_KEY' ? 'INVALID_CREDENTIALS' :
                             (diagnosticStatus as string) === 'PERMISSION_ERROR' ? 'PERMISSION_ERROR' :
                             (diagnosticStatus as string) === 'INVALID_REQUEST' ? 'INVALID_REQUEST' : 'UNKNOWN_ERROR';

      void recordGeminiRuntimeOutcome({
        userId: context.userId,
        watcherId: context.watcherId,
        model,
        success: false,
        errorType: finalErrorType,
        diagnosticStatus,
        cleanErrorMessage,
      });

      return {
        success: false,
        errorType: finalErrorType,
        diagnosticStatus,
        cleanErrorMessage,
        attemptsExecuted: attempt,
        durationMs: totalDuration,
        retried
      };
    }
  }

  return {
    success: false,
    errorType: 'UNKNOWN_ERROR',
    diagnosticStatus: 'UNKNOWN_ERROR',
    cleanErrorMessage: 'Unexpected execution loop exit in Gemini execution layer',
    attemptsExecuted: attempt,
    durationMs: Date.now() - startTime,
    retried
  };
}

export async function runGeminiRequest(
    supabase: any,
    userId: string,
    prompt: string,
    model: string = GEMINI_MARKET_WATCHER_MODEL,
    config?: any
) {
    const keyRes = await resolveUserGeminiKey(supabase, userId, 'gemini-wrapper');
    if (!keyRes.keyPresent || !keyRes.apiKey) {
        throw new Error(`Gemini API key not found in user_api_keys for user ${userId}`);
    }
    const finalApiKey = keyRes.apiKey;

    // Load watcher status
    const { data: watcher, error: watcherError } = await supabase
        .from('watchers')
        .select('status')
        .eq('user_id', userId)
        .eq('status', 'active')
        .limit(1)
        .maybeSingle();

    if (!watcher) {
        throw new Error('Watcher skipped because no active watcher found.');
    }

    const budgetCheck = await checkAndIncrementGeminiBudget(supabase, userId);
    if (!budgetCheck.allowed) {
        throw new Error(`Daily Gemini API limit reached (${budgetCheck.currentCount}/${budgetCheck.maxLimit} calls per user per day).`);
    }

    // Initialize GoogleGenAI with user-provided API key
    const ai = new GoogleGenAI({
      apiKey: finalApiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build'
        }
      }
    });

    const res = await executeBoundedGeminiCall(
      ai,
      { model, contents: prompt, config, timeoutMs: GEMINI_APPLICATION_TIMEOUT_MS, apiDeadlineMs: GEMINI_API_DEADLINE_MS, maxRetriesFor503: 1 },
      { userId, watcherId: 'gemini-wrapper', keySource: keyRes.keySource }
    );

    if (!res.success || !res.text) {
      throw new Error(res.cleanErrorMessage || 'Gemini execution failed in bounded wrapper');
    }

    return res.text;
}
