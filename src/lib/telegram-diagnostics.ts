import { maskTokenPrefix, redactSecretsInText, sanitizeErrorMessage, sanitizeObjectForLog } from './secret-sanitizer.js';

export type TelegramDiagnosticEventType =
  | 'CONNECTION_INITIATED'
  | 'START_RECEIVED'
  | 'TOKEN_VALIDATED'
  | 'CONNECTION_REJECTED'
  | 'CHAT_ID_PERSISTED'
  | 'STATUS_RETRIEVED'
  | 'SIGNAL_QUEUED'
  | 'MESSAGE_DELIVERED'
  | 'DELIVERY_FAILED'
  | 'ACCOUNT_DISCONNECTED';

export interface TelegramDiagnosticRecord {
  eventType: TelegramDiagnosticEventType;
  userId?: string | null;
  chatId?: string | number | null;
  token?: string | null;
  status?: 'INFO' | 'SUCCESS' | 'WARNING' | 'ERROR';
  reason?: string | null;
  metadata?: Record<string, unknown>;
  supabase?: any;
}

export function maskChatId(chatId: string | number | null | undefined): string | null {
  if (chatId === null || chatId === undefined) return null;
  const s = String(chatId).trim();
  if (!s) return null;
  if (s.length <= 4) return '****';
  return `${'*'.repeat(Math.min(6, Math.max(2, s.length - 4)))}${s.slice(-4)}`;
}

export function isMissingSchemaObjectError(error: any): boolean {
  const code = String(error?.code || '');
  const msg = String(error?.message || '').toLowerCase();
  return (
    code === '42P01' ||
    code === '42703' ||
    code === 'PGRST204' ||
    code === 'PGRST205' ||
    (msg.includes('relation') && msg.includes('does not exist')) ||
    (msg.includes('column') && msg.includes('does not exist')) ||
    msg.includes('could not find the')
  );
}

/**
 * Records a structured, secret-redacted Telegram diagnostic event to server logs
 * and best-effort to public.telegram_diagnostic_events when available.
 * Never logs full connection tokens, bot tokens, or credentials.
 */
export async function recordTelegramDiagnostic(record: TelegramDiagnosticRecord): Promise<void> {
  const safeChatId = maskChatId(record.chatId);
  const safeTokenPrefix = record.token ? maskTokenPrefix(record.token, 4) : null;
  const safeReason = record.reason ? redactSecretsInText(record.reason).slice(0, 300) : null;
  const safeMetadata = record.metadata ? sanitizeObjectForLog(record.metadata) : {};
  const status = record.status || 'INFO';

  const logEntry = {
    event: `telegram.${record.eventType.toLowerCase()}`,
    status,
    userId: record.userId || null,
    chatIdMasked: safeChatId,
    tokenPrefix: safeTokenPrefix,
    reason: safeReason,
    metadata: safeMetadata,
    timestamp: new Date().toISOString(),
  };

  if (status === 'ERROR') {
    console.error('[Telegram Diagnostics]', JSON.stringify(logEntry));
  } else if (status === 'WARNING') {
    console.warn('[Telegram Diagnostics]', JSON.stringify(logEntry));
  } else {
    console.log('[Telegram Diagnostics]', JSON.stringify(logEntry));
  }

  if (!record.supabase) return;

  try {
    const { error } = await record.supabase
      .from('telegram_diagnostic_events')
      .insert({
        event_type: record.eventType,
        user_id: record.userId || null,
        chat_id_masked: safeChatId,
        token_prefix: safeTokenPrefix,
        status,
        reason: safeReason,
        metadata: safeMetadata,
        created_at: logEntry.timestamp,
      });

    if (error && !isMissingSchemaObjectError(error)) {
      console.warn('[Telegram Diagnostics] DB insert warning:', sanitizeErrorMessage(error));
    }
  } catch {
    // Non-fatal: diagnostics must never break the primary user flow
  }
}
