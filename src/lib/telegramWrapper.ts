import { validateFinalTelegramTradePayload, computeTradeFingerprint } from './final-telegram-gate.js';
import { buildTelegramAlertMessage } from './telegram-formatter.js';
import { redactSecretsInText, sanitizeErrorMessage } from './secret-sanitizer.js';
import {
  isMissingSchemaObjectError,
  maskChatId,
  recordTelegramDiagnostic,
} from './telegram-diagnostics.js';

export interface TelegramSendOptions {
  parseMode?: 'Markdown' | 'MarkdownV2' | 'HTML' | null;
  timeoutMs?: number;
  maxAttempts?: number;
  botToken?: string;
  fetchImpl?: typeof fetch;
  sleepFn?: (ms: number) => Promise<void>;
}

export interface TelegramSendResult {
  ok: boolean;
  messageId: number | null;
  statusCode: number | null;
  attempts: number;
  usedPlainTextFallback: boolean;
  errorCode: string | null;
  errorDescription: string | null;
}

export interface DispatchTradeAlertOptions {
  supabase?: any;
  userId?: string | null;
  watcherId?: string | null;
  signalId?: string | null;
  tradeId?: string | null;
  botToken?: string;
  fetchImpl?: typeof fetch;
  sleepFn?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  maxAttempts?: number;
  sendMessageFn?: (
    chatId: string | number,
    text: string,
    options?: TelegramSendOptions
  ) => Promise<TelegramSendResult>;
}

export interface DispatchTradeAlertResult {
  sent: boolean;
  reason: string;
  messageId?: number | null;
  attempts?: number;
  errorCode?: string | null;
  errorDescription?: string | null;
  duplicate?: boolean;
}

const VALID_CHAT_ID_REGEX = /^-?\d{1,24}$/;
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_ATTEMPTS = 3;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isMarkdownParseError(statusCode: number, description: string): boolean {
  if (statusCode !== 400) return false;
  const lower = description.toLowerCase();
  return (
    lower.includes("can't parse entities") ||
    lower.includes('parse entities') ||
    lower.includes('find end of the entity')
  );
}

function isRetryableStatus(statusCode: number): boolean {
  return statusCode === 429 || (statusCode >= 500 && statusCode <= 599);
}

function isTransientNetworkError(error: any): boolean {
  const combined = `${error?.name || ''} ${error?.message || ''}`.toLowerCase();
  return (
    combined.includes('abort') ||
    combined.includes('timeout') ||
    combined.includes('timed out') ||
    combined.includes('fetch failed') ||
    combined.includes('network') ||
    combined.includes('econnreset') ||
    combined.includes('econnrefused') ||
    combined.includes('etimedout')
  );
}

function stripMarkdownFormatting(text: string): string {
  return text.replace(/[*_`]/g, '');
}

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Sends a message via the Telegram Bot API with:
 * - chat_id validation
 * - AbortController timeout
 * - automatic retry on HTTP 429 (honoring retry_after up to 5s), 5xx, and transient network errors
 * - Markdown -> plain-text fallback on HTTP 400 entity parse errors
 * - strict verification of Telegram JSON `{ ok: true, result: { message_id } }`
 * - secret-redacted error reporting
 */
export async function sendTelegramMessageWithResult(
  chatId: string | number,
  text: string,
  options: TelegramSendOptions = {}
): Promise<TelegramSendResult> {
  const chatIdStr = chatId === null || chatId === undefined ? '' : String(chatId).trim();
  if (!VALID_CHAT_ID_REGEX.test(chatIdStr)) {
    return {
      ok: false,
      messageId: null,
      statusCode: null,
      attempts: 0,
      usedPlainTextFallback: false,
      errorCode: 'INVALID_CHAT_ID',
      errorDescription: 'Missing or invalid Telegram chat_id.',
    };
  }

  const token = (options.botToken ?? process.env.TELEGRAM_BOT_TOKEN ?? '').trim();
  if (!token) {
    console.warn('TELEGRAM_BOT_TOKEN is not defined in environment variables.');
    return {
      ok: false,
      messageId: null,
      statusCode: null,
      attempts: 0,
      usedPlainTextFallback: false,
      errorCode: 'BOT_TOKEN_MISSING',
      errorDescription: 'TELEGRAM_BOT_TOKEN is not configured.',
    };
  }

  const messageText = String(text || '').slice(0, 4096);
  if (!messageText) {
    return {
      ok: false,
      messageId: null,
      statusCode: null,
      attempts: 0,
      usedPlainTextFallback: false,
      errorCode: 'EMPTY_MESSAGE',
      errorDescription: 'Cannot send an empty Telegram message.',
    };
  }

  const fetchImpl = options.fetchImpl || fetch;
  const sleepFn = options.sleepFn || defaultSleep;
  const timeoutMs = Math.max(500, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const maxAttempts = Math.max(1, Math.min(5, options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS));
  const url = `https://api.telegram.org/bot${token}/sendMessage`;

  let parseMode: 'Markdown' | 'MarkdownV2' | 'HTML' | null =
    options.parseMode === undefined ? 'Markdown' : options.parseMode;
  let usedPlainTextFallback = false;
  let attempts = 0;
  let lastStatus: number | null = null;
  let lastErrorCode: string | null = null;
  let lastErrorDescription: string | null = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    attempts = attempt;
    const bodyPayload: Record<string, any> = {
      chat_id: chatIdStr,
      text: usedPlainTextFallback ? stripMarkdownFormatting(messageText) : messageText,
    };
    if (parseMode) {
      bodyPayload.parse_mode = parseMode;
    }

    try {
      const response = await fetchWithTimeout(
        fetchImpl,
        url,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(bodyPayload),
        },
        timeoutMs
      );

      lastStatus = response.status;
      const rawText = await response.text();
      let parsed: any = null;
      try {
        parsed = rawText ? JSON.parse(rawText) : null;
      } catch {
        parsed = null;
      }

      if (response.ok && parsed?.ok === true && typeof parsed?.result?.message_id === 'number') {
        return {
          ok: true,
          messageId: parsed.result.message_id,
          statusCode: response.status,
          attempts,
          usedPlainTextFallback,
          errorCode: null,
          errorDescription: null,
        };
      }

      const description = redactSecretsInText(
        String(parsed?.description || rawText || `HTTP ${response.status}`)
      ).slice(0, 300);
      lastErrorDescription = description;
      lastErrorCode = String(parsed?.error_code || response.status || 'TELEGRAM_API_ERROR');

      // Telegram occasionally returns HTTP 200 with ok:false or malformed payload
      if (response.ok && (!parsed || parsed.ok !== true)) {
        return {
          ok: false,
          messageId: null,
          statusCode: response.status,
          attempts,
          usedPlainTextFallback,
          errorCode: parsed?.ok === false ? lastErrorCode : 'INVALID_TELEGRAM_RESPONSE',
          errorDescription: parsed?.ok === false ? description : 'Telegram API response missing message_id.',
        };
      }

      // If Markdown entity parsing failed, retry immediately once as plain text
      if (parseMode && !usedPlainTextFallback && isMarkdownParseError(response.status, description)) {
        parseMode = null;
        usedPlainTextFallback = true;
        // Do not penalize retry budget for a Markdown -> plain-text fallback
        attempt -= 1;
        continue;
      }

      // Retry only on transient rate-limit / 5xx errors
      if (attempt < maxAttempts && isRetryableStatus(response.status)) {
        const retryAfterSec = Number(parsed?.parameters?.retry_after);
        const backoffMs =
          response.status === 429 && Number.isFinite(retryAfterSec) && retryAfterSec > 0
            ? Math.min(5000, retryAfterSec * 1000)
            : Math.min(3000, 350 * Math.pow(2, attempt - 1));
        await sleepFn(backoffMs);
        continue;
      }

      console.error(
        `Telegram API Error: ${response.status} - ${description} (chat: ${maskChatId(chatIdStr)})`
      );
      return {
        ok: false,
        messageId: null,
        statusCode: lastStatus,
        attempts,
        usedPlainTextFallback,
        errorCode: lastErrorCode,
        errorDescription: lastErrorDescription,
      };
    } catch (error: any) {
      const safeMsg = sanitizeErrorMessage(error);
      lastErrorCode = error?.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK_ERROR';
      lastErrorDescription = safeMsg.slice(0, 300);

      if (attempt < maxAttempts && isTransientNetworkError(error)) {
        const backoffMs = Math.min(3000, 350 * Math.pow(2, attempt - 1));
        await sleepFn(backoffMs);
        continue;
      }

      console.error(
        `Error sending Telegram message (chat: ${maskChatId(chatIdStr)}):`,
        safeMsg
      );
      return {
        ok: false,
        messageId: null,
        statusCode: lastStatus,
        attempts,
        usedPlainTextFallback,
        errorCode: lastErrorCode,
        errorDescription: lastErrorDescription,
      };
    }
  }

  return {
    ok: false,
    messageId: null,
    statusCode: lastStatus,
    attempts,
    usedPlainTextFallback,
    errorCode: lastErrorCode || 'TELEGRAM_API_ERROR',
    errorDescription: lastErrorDescription || 'Unknown Telegram delivery error.',
  };
}

export async function sendTelegramMessage(chatId: string | number, text: string): Promise<boolean> {
  const result = await sendTelegramMessageWithResult(chatId, text);
  return result.ok;
}

async function checkDuplicateDelivery(
  supabase: any,
  userId: string | null | undefined,
  fingerprint: string
): Promise<{ duplicate: boolean; messageId: number | null }> {
  if (!supabase || !userId || !fingerprint) {
    return { duplicate: false, messageId: null };
  }
  try {
    const { data, error } = await supabase
      .from('telegram_delivery_logs')
      .select('id, status, telegram_message_id')
      .eq('user_id', userId)
      .eq('signal_fingerprint', fingerprint)
      .eq('status', 'DELIVERED')
      .limit(1);

    if (error) {
      if (!isMissingSchemaObjectError(error)) {
        console.warn('[Telegram Delivery] Dedup lookup warning:', sanitizeErrorMessage(error));
      }
      return { duplicate: false, messageId: null };
    }
    if (Array.isArray(data) && data.length > 0) {
      return {
        duplicate: true,
        messageId: data[0].telegram_message_id ? Number(data[0].telegram_message_id) : null,
      };
    }
  } catch {
    // Non-fatal: never block delivery if optional log table is unavailable
  }
  return { duplicate: false, messageId: null };
}

async function recordDeliveryLog(
  supabase: any,
  row: {
    userId?: string | null;
    watcherId?: string | null;
    signalId?: string | null;
    tradeId?: string | null;
    fingerprint: string;
    chatId: string | null;
    status: 'DELIVERED' | 'FAILED';
    telegramMessageId?: number | null;
    attempts: number;
    errorCode?: string | null;
    errorDescription?: string | null;
  }
): Promise<void> {
  if (!supabase) return;
  const nowIso = new Date().toISOString();
  try {
    const { error } = await supabase.from('telegram_delivery_logs').insert({
      user_id: row.userId || null,
      watcher_id: row.watcherId || null,
      signal_id: row.signalId || null,
      trade_id: row.tradeId || null,
      signal_fingerprint: row.fingerprint,
      chat_id_masked: maskChatId(row.chatId),
      status: row.status,
      telegram_message_id: row.telegramMessageId ? String(row.telegramMessageId) : null,
      attempts: row.attempts,
      error_code: row.errorCode || null,
      error_description: row.errorDescription ? redactSecretsInText(row.errorDescription).slice(0, 300) : null,
      delivered_at: row.status === 'DELIVERED' ? nowIso : null,
      created_at: nowIso,
    });
    if (error && !isMissingSchemaObjectError(error)) {
      console.warn('[Telegram Delivery] Log insert warning:', sanitizeErrorMessage(error));
    }
  } catch {
    // Non-fatal
  }
}

export async function dispatchTradeAlert(
  chatId: string | number | null | undefined,
  payload: any,
  options: DispatchTradeAlertOptions = {}
): Promise<DispatchTradeAlertResult> {
  const chatIdStr = chatId === null || chatId === undefined ? '' : String(chatId).trim();
  const initialFp = computeTradeFingerprint(payload);

  const gateResult = validateFinalTelegramTradePayload(payload);

  console.log(`[TELEGRAM OBJECT FINGERPRINT]
Direction: ${payload.direction}
Entry: ${payload.entryPrice}
SL: ${payload.stopLoss}
TP: ${payload.takeProfit}
RR: ${payload.riskRewardRatio || 'N/A'}
Fingerprint: ${initialFp}`);

  const postFp = computeTradeFingerprint(payload);
  if (initialFp !== postFp) {
    console.error(`[TELEGRAM GATE BLOCKED] REASON: TRADE_OBJECT_MUTATED_AFTER_VALIDATION`);
    return { sent: false, reason: 'TRADE_OBJECT_MUTATED_AFTER_VALIDATION' };
  }

  if (!gateResult.valid) {
    console.error(`[TELEGRAM GATE BLOCKED] REASON: ${gateResult.reason}`);
    return { sent: false, reason: gateResult.reason };
  }

  if (!chatIdStr || !VALID_CHAT_ID_REGEX.test(chatIdStr)) {
    await recordTelegramDiagnostic({
      eventType: 'DELIVERY_FAILED',
      userId: options.userId || null,
      status: 'WARNING',
      reason: 'NO_TELEGRAM_CHAT_ID',
      metadata: {
        watcherId: options.watcherId || null,
        signalId: options.signalId || null,
        fingerprint: initialFp,
      },
      supabase: options.supabase,
    });
    await recordDeliveryLog(options.supabase, {
      userId: options.userId || null,
      watcherId: options.watcherId || null,
      signalId: options.signalId || null,
      tradeId: options.tradeId || null,
      fingerprint: initialFp,
      chatId: null,
      status: 'FAILED',
      attempts: 0,
      errorCode: 'NO_TELEGRAM_CHAT_ID',
      errorDescription: 'User does not have a connected Telegram chat ID.',
    });
    return {
      sent: false,
      reason: 'NO_TELEGRAM_CHAT_ID',
      attempts: 0,
      errorCode: 'NO_TELEGRAM_CHAT_ID',
      errorDescription: 'User does not have a connected Telegram chat ID.',
    };
  }

  // Prevent duplicate delivery of the same signal fingerprint to the same user
  const dup = await checkDuplicateDelivery(options.supabase, options.userId, initialFp);
  if (dup.duplicate) {
    return {
      sent: false,
      reason: 'DUPLICATE_DELIVERY_SUPPRESSED',
      duplicate: true,
      messageId: dup.messageId,
      attempts: 0,
    };
  }

  await recordTelegramDiagnostic({
    eventType: 'SIGNAL_QUEUED',
    userId: options.userId || null,
    chatId: chatIdStr,
    status: 'INFO',
    reason: 'DISPATCH_START',
    metadata: {
      watcherId: options.watcherId || null,
      signalId: options.signalId || null,
      tradeId: options.tradeId || null,
      pair: payload?.symbol || payload?.pair || null,
      direction: payload?.direction || null,
      fingerprint: initialFp,
    },
    supabase: options.supabase,
  });

  const message = buildTelegramAlertMessage(payload);
  const sendFn = options.sendMessageFn || sendTelegramMessageWithResult;
  const result = await sendFn(chatIdStr, message, {
    parseMode: 'Markdown',
    botToken: options.botToken,
    fetchImpl: options.fetchImpl,
    sleepFn: options.sleepFn,
    timeoutMs: options.timeoutMs,
    maxAttempts: options.maxAttempts,
  });

  if (result.ok) {
    await recordDeliveryLog(options.supabase, {
      userId: options.userId || null,
      watcherId: options.watcherId || null,
      signalId: options.signalId || null,
      tradeId: options.tradeId || null,
      fingerprint: initialFp,
      chatId: chatIdStr,
      status: 'DELIVERED',
      telegramMessageId: result.messageId,
      attempts: result.attempts,
    });
    await recordTelegramDiagnostic({
      eventType: 'MESSAGE_DELIVERED',
      userId: options.userId || null,
      chatId: chatIdStr,
      status: 'SUCCESS',
      reason: 'TELEGRAM_CONFIRMED',
      metadata: {
        messageId: result.messageId,
        attempts: result.attempts,
        usedPlainTextFallback: result.usedPlainTextFallback,
        watcherId: options.watcherId || null,
        signalId: options.signalId || null,
        fingerprint: initialFp,
      },
      supabase: options.supabase,
    });
    return {
      sent: true,
      reason: 'SUCCESS',
      messageId: result.messageId,
      attempts: result.attempts,
    };
  }

  await recordDeliveryLog(options.supabase, {
    userId: options.userId || null,
    watcherId: options.watcherId || null,
    signalId: options.signalId || null,
    tradeId: options.tradeId || null,
    fingerprint: initialFp,
    chatId: chatIdStr,
    status: 'FAILED',
    attempts: result.attempts,
    errorCode: result.errorCode,
    errorDescription: result.errorDescription,
  });
  await recordTelegramDiagnostic({
    eventType: 'DELIVERY_FAILED',
    userId: options.userId || null,
    chatId: chatIdStr,
    status: 'ERROR',
    reason: result.errorCode || 'TELEGRAM_API_ERROR',
    metadata: {
      statusCode: result.statusCode,
      attempts: result.attempts,
      errorDescription: result.errorDescription,
      watcherId: options.watcherId || null,
      signalId: options.signalId || null,
      fingerprint: initialFp,
    },
    supabase: options.supabase,
  });

  return {
    sent: false,
    reason: result.errorCode === 'BOT_TOKEN_MISSING' ? 'BOT_TOKEN_MISSING' : 'TELEGRAM_API_ERROR',
    attempts: result.attempts,
    errorCode: result.errorCode,
    errorDescription: result.errorDescription,
  };
}
