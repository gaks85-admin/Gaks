import crypto from 'node:crypto';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { decryptGeminiKey, encryptGeminiKey } from './gemini-key-crypto.js';
import { redactSecretsInText, sanitizeErrorMessage } from './secret-sanitizer.js';

export type MonitoringCategory =
  | 'twelve_data'
  | 'gemini'
  | 'supabase'
  | 'market_watcher'
  | 'security'
  | 'app_infra';

export type MonitoringSeverity = 'CRITICAL' | 'WARNING' | 'INFO';
export type MonitoringIncidentStatus = 'OPEN' | 'ACKNOWLEDGED' | 'RESOLVED';
export type ServiceHealthState = 'HEALTHY' | 'DEGRADED' | 'UNAVAILABLE' | 'UNKNOWN';
export type OutboxEventType = 'ALERT' | 'UPDATE' | 'RECOVERY' | 'TEST';
export type OutboxStatus = 'PENDING' | 'SENT' | 'FAILED';

export interface MonitoringCategoryToggles {
  twelve_data: boolean;
  gemini: boolean;
  supabase: boolean;
  market_watcher: boolean;
  security: boolean;
  app_infra: boolean;
}

export interface MonitoringThresholds {
  twelveDataLowCreditsPct: number;
  twelveDataMinRemainingCredits: number;
  twelveDataRespectReserve: boolean;
  geminiFailureThreshold: number;
  dbFailureThreshold: number;
  watcherScanFailureThreshold: number;
  cronFailureThreshold: number;
  cronSlowThresholdMs: number;
  securityFailureThreshold: number;
  defaultCooldownMinutes: number;
  escalationCooldownMinutes: number;
}

export interface AdminMonitoringSettings {
  id: string;
  enabled: boolean;
  adminTelegramChatIdMasked: string | null;
  adminTelegramUsername: string | null;
  adminTelegramLinkedAt: string | null;
  envChatIdConfigured: boolean;
  destinationConfigured: boolean;
  destinationSource: 'ENV' | 'DB' | 'NONE';
  telegramBotConfigured: boolean;
  categories: MonitoringCategoryToggles;
  thresholds: MonitoringThresholds;
  updatedAt: string | null;
  updatedBy: string | null;
  schemaReady: boolean;
}

export interface MonitoringIncidentRecord {
  id: string;
  incident_key: string;
  category: MonitoringCategory;
  service: string;
  title: string;
  status: MonitoringIncidentStatus;
  severity: MonitoringSeverity;
  initial_severity: MonitoringSeverity;
  summary_status: string;
  impact: string | null;
  recommended_action: string | null;
  occurrence_count: number;
  first_seen_at: string;
  last_seen_at: string;
  last_notified_at: string | null;
  last_notified_severity: string | null;
  last_notified_impact: string | null;
  cooldown_minutes: number;
  resolved_at: string | null;
  resolution_note: string | null;
  acknowledged_by: string | null;
  acknowledged_at: string | null;
  metadata?: Record<string, any>;
}

export interface MonitoringOutboxRecord {
  id: string;
  incident_id: string | null;
  incident_key: string | null;
  event_type: OutboxEventType;
  severity: MonitoringSeverity | 'RECOVERED';
  service: string;
  message_text: string;
  destination_masked: string | null;
  status: OutboxStatus;
  attempt_count: number;
  max_attempts: number;
  next_retry_at: string;
  last_error: string | null;
  telegram_message_id: string | null;
  created_at: string;
  sent_at: string | null;
  updated_at: string;
}

export interface MonitoringServiceHealthRecord {
  service_key: string;
  service_name: string;
  status: ServiceHealthState;
  last_checked_at: string | null;
  last_success_at: string | null;
  last_failure_at: string | null;
  last_error: string | null;
  metrics: Record<string, any>;
  updated_at?: string;
}

export interface ReportMonitoringEventInput {
  incidentKey: string;
  category: MonitoringCategory;
  service: string;
  event: string;
  severity: MonitoringSeverity;
  status: string;
  impact?: string | null;
  action?: string | null;
  cooldownMinutes?: number;
  metadata?: Record<string, any>;
  timestamp?: string;
  supabase?: SupabaseClient | any;
}

export interface ResolveMonitoringEventInput {
  incidentKey: string;
  category: MonitoringCategory;
  service: string;
  event?: string;
  status?: string;
  impact?: string | null;
  action?: string | null;
  resolutionNote?: string;
  timestamp?: string;
  supabase?: SupabaseClient | any;
}

export interface MonitoringReportResult {
  recorded: boolean;
  suppressedByToggle?: boolean;
  incidentId?: string | null;
  notified: boolean;
  notificationKind?: 'ALERT' | 'UPDATE' | 'RECOVERY' | 'NONE';
  delivered?: boolean;
  queued?: boolean;
  error?: string;
}

export interface TelegramTransportDeps {
  fetchFn?: typeof fetch;
  botToken?: string;
  adminChatIdOverride?: string | null;
  immediateDelaysMs?: number[];
  requestTimeoutMs?: number;
}

export const DEFAULT_CATEGORY_TOGGLES: MonitoringCategoryToggles = {
  twelve_data: true,
  gemini: true,
  supabase: true,
  market_watcher: true,
  security: true,
  app_infra: true,
};

export const DEFAULT_THRESHOLDS: MonitoringThresholds = {
  twelveDataLowCreditsPct: 20,
  twelveDataMinRemainingCredits: 50,
  twelveDataRespectReserve: true,
  geminiFailureThreshold: 3,
  dbFailureThreshold: 3,
  watcherScanFailureThreshold: 3,
  cronFailureThreshold: 2,
  cronSlowThresholdMs: 42000,
  securityFailureThreshold: 5,
  defaultCooldownMinutes: 15,
  escalationCooldownMinutes: 30,
};

const SEVERITY_RANK: Record<MonitoringSeverity, number> = {
  CRITICAL: 3,
  WARNING: 2,
  INFO: 1,
};

// In-process locks and fallbacks (used when DB schema is unavailable, unmigrated, or in unit tests)
const keyLocks = new Map<string, Promise<void>>();
const memSettings: {
  enabled: boolean;
  encryptedChatId: string | null;
  plainChatIdFallback: string | null;
  maskedChatId: string | null;
  username: string | null;
  linkedAt: string | null;
  linkTokenHash: string | null;
  linkTokenExpiresAt: string | null;
  categories: MonitoringCategoryToggles;
  thresholds: MonitoringThresholds;
  updatedAt: string | null;
  updatedBy: string | null;
} = {
  enabled: true,
  encryptedChatId: null,
  plainChatIdFallback: null,
  maskedChatId: null,
  username: null,
  linkedAt: null,
  linkTokenHash: null,
  linkTokenExpiresAt: null,
  categories: { ...DEFAULT_CATEGORY_TOGGLES },
  thresholds: { ...DEFAULT_THRESHOLDS },
  updatedAt: null,
  updatedBy: null,
};

const memIncidents = new Map<string, MonitoringIncidentRecord>();
const memOutbox: MonitoringOutboxRecord[] = [];
const memCounters = new Map<
  string,
  { windowStartedAtMs: number; count: number; uniqueActors: Set<string>; lastEventAt: string; metadata: Record<string, any> }
>();
const memServiceHealth = new Map<string, MonitoringServiceHealthRecord>();
const recentIntentionalStops = new Map<string, number>();

let globalTransportOverride: TelegramTransportDeps | null = null;
let cachedSupabase: SupabaseClient | null = null;

export function setMonitoringTransportForTests(deps: TelegramTransportDeps | null): void {
  globalTransportOverride = deps;
}

export function resetMonitoringMemoryForTests(): void {
  memIncidents.clear();
  memOutbox.length = 0;
  memCounters.clear();
  memServiceHealth.clear();
  recentIntentionalStops.clear();
  memSettings.enabled = true;
  memSettings.encryptedChatId = null;
  memSettings.plainChatIdFallback = null;
  memSettings.maskedChatId = null;
  memSettings.username = null;
  memSettings.linkedAt = null;
  memSettings.linkTokenHash = null;
  memSettings.linkTokenExpiresAt = null;
  memSettings.categories = { ...DEFAULT_CATEGORY_TOGGLES };
  memSettings.thresholds = { ...DEFAULT_THRESHOLDS };
  memSettings.updatedAt = null;
  memSettings.updatedBy = null;
}

export function maskTelegramChatId(chatId: string | number | null | undefined): string | null {
  if (chatId === null || chatId === undefined) return null;
  const raw = String(chatId).trim();
  if (!raw) return null;
  const isNegative = raw.startsWith('-');
  const digits = isNegative ? raw.slice(1) : raw;
  if (digits.length <= 4) {
    return `${isNegative ? '-' : ''}****`;
  }
  return `${isNegative ? '-' : ''}****${digits.slice(-4)}`;
}

export function isValidTelegramChatId(value: string): boolean {
  return /^-?\d{5,24}$/.test(String(value || '').trim());
}

export function hashSecretToken(token: string): string {
  return crypto.createHash('sha256').update(String(token || '').trim(), 'utf8').digest('hex');
}

export function hashActorIdentifier(actor: string | null | undefined): string | null {
  const clean = String(actor || '').trim();
  if (!clean) return null;
  return crypto.createHash('sha256').update(clean, 'utf8').digest('hex').slice(0, 16);
}

export function sanitizeMonitoringText(input: unknown, maxLen = 400): string {
  const cleaned = redactSecretsInText(input ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 3)}...`;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function getServiceSupabase(provided?: SupabaseClient | any): SupabaseClient | any | null {
  if (provided) return provided;
  if (cachedSupabase) return cachedSupabase;

  const url =
    process.env.SUPABASE_URL ||
    process.env.VITE_SUPABASE_URL ||
    process.env.NEXT_PUBLIC_SUPABASE_URL ||
    '';
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  if (!url || !serviceRoleKey) {
    return null;
  }

  cachedSupabase = createClient(url, serviceRoleKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  });
  return cachedSupabase;
}

export function isMonitoringSchemaMissingError(error: any): boolean {
  if (!error) return false;
  const code = String(error.code || '');
  const msg = String(error.message || '').toLowerCase();
  return (
    code === '42P01' ||
    code === '42883' ||
    code === '42703' ||
    code === 'PGRST202' ||
    code === 'PGRST204' ||
    code === 'PGRST205' ||
    msg.includes('does not exist') ||
    msg.includes('could not find the table') ||
    msg.includes('could not find the function') ||
    msg.includes('schema cache')
  );
}

async function withKeyLock<T>(lockKey: string, fn: () => Promise<T>): Promise<T> {
  const prev = keyLocks.get(lockKey) || Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => current);
  keyLocks.set(lockKey, chained);

  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (keyLocks.get(lockKey) === chained) {
      keyLocks.delete(lockKey);
    }
  }
}

function mergeCategories(raw: any): MonitoringCategoryToggles {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    twelve_data: src.twelve_data !== undefined ? Boolean(src.twelve_data) : DEFAULT_CATEGORY_TOGGLES.twelve_data,
    gemini: src.gemini !== undefined ? Boolean(src.gemini) : DEFAULT_CATEGORY_TOGGLES.gemini,
    supabase: src.supabase !== undefined ? Boolean(src.supabase) : DEFAULT_CATEGORY_TOGGLES.supabase,
    market_watcher: src.market_watcher !== undefined ? Boolean(src.market_watcher) : DEFAULT_CATEGORY_TOGGLES.market_watcher,
    security: src.security !== undefined ? Boolean(src.security) : DEFAULT_CATEGORY_TOGGLES.security,
    app_infra: src.app_infra !== undefined ? Boolean(src.app_infra) : DEFAULT_CATEGORY_TOGGLES.app_infra,
  };
}

function clampInt(val: any, fallback: number, min: number, max: number): number {
  const parsed = Number(val);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.round(parsed)));
}

function mergeThresholds(raw: any): MonitoringThresholds {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    twelveDataLowCreditsPct: clampInt(src.twelveDataLowCreditsPct, DEFAULT_THRESHOLDS.twelveDataLowCreditsPct, 1, 90),
    twelveDataMinRemainingCredits: clampInt(src.twelveDataMinRemainingCredits, DEFAULT_THRESHOLDS.twelveDataMinRemainingCredits, 1, 5000),
    twelveDataRespectReserve:
      src.twelveDataRespectReserve !== undefined ? Boolean(src.twelveDataRespectReserve) : DEFAULT_THRESHOLDS.twelveDataRespectReserve,
    geminiFailureThreshold: clampInt(src.geminiFailureThreshold, DEFAULT_THRESHOLDS.geminiFailureThreshold, 1, 50),
    dbFailureThreshold: clampInt(src.dbFailureThreshold, DEFAULT_THRESHOLDS.dbFailureThreshold, 1, 50),
    watcherScanFailureThreshold: clampInt(src.watcherScanFailureThreshold, DEFAULT_THRESHOLDS.watcherScanFailureThreshold, 1, 50),
    cronFailureThreshold: clampInt(src.cronFailureThreshold, DEFAULT_THRESHOLDS.cronFailureThreshold, 1, 20),
    cronSlowThresholdMs: clampInt(src.cronSlowThresholdMs, DEFAULT_THRESHOLDS.cronSlowThresholdMs, 5000, 59000),
    securityFailureThreshold: clampInt(src.securityFailureThreshold, DEFAULT_THRESHOLDS.securityFailureThreshold, 2, 100),
    defaultCooldownMinutes: clampInt(src.defaultCooldownMinutes, DEFAULT_THRESHOLDS.defaultCooldownMinutes, 1, 1440),
    escalationCooldownMinutes: clampInt(src.escalationCooldownMinutes, DEFAULT_THRESHOLDS.escalationCooldownMinutes, 1, 1440),
  };
}

export async function getAdminMonitoringSettings(supabaseInput?: SupabaseClient | any): Promise<{
  settings: AdminMonitoringSettings;
  rawEncryptedChatId: string | null;
}> {
  const envChatId = String(process.env.ADMIN_TELEGRAM_CHAT_ID || '').trim();
  const envChatIdValid = isValidTelegramChatId(envChatId);
  const botConfigured = Boolean(String(globalTransportOverride?.botToken || process.env.TELEGRAM_BOT_TOKEN || '').trim());
  const supabase = getServiceSupabase(supabaseInput);

  if (supabase) {
    try {
      const { data, error } = await supabase
        .from('admin_monitoring_settings')
        .select(
          'id, enabled, admin_telegram_chat_id_encrypted, admin_telegram_chat_id_masked, admin_telegram_username, admin_telegram_linked_at, categories, thresholds, updated_at, updated_by'
        )
        .eq('id', 'global')
        .maybeSingle();

      if (!error && data) {
        const hasDbChat = Boolean(data.admin_telegram_chat_id_encrypted);
        const masked = envChatIdValid
          ? maskTelegramChatId(envChatId)
          : data.admin_telegram_chat_id_masked || null;
        return {
          settings: {
            id: data.id || 'global',
            enabled: Boolean(data.enabled),
            adminTelegramChatIdMasked: masked,
            adminTelegramUsername: data.admin_telegram_username || null,
            adminTelegramLinkedAt: data.admin_telegram_linked_at || null,
            envChatIdConfigured: envChatIdValid,
            destinationConfigured: envChatIdValid || hasDbChat,
            destinationSource: envChatIdValid ? 'ENV' : hasDbChat ? 'DB' : 'NONE',
            telegramBotConfigured: botConfigured,
            categories: mergeCategories(data.categories),
            thresholds: mergeThresholds(data.thresholds),
            updatedAt: data.updated_at || null,
            updatedBy: data.updated_by || null,
            schemaReady: true,
          },
          rawEncryptedChatId: data.admin_telegram_chat_id_encrypted || null,
        };
      }

      if (error && !isMonitoringSchemaMissingError(error)) {
        console.warn('[Admin Monitoring] Settings query warning:', sanitizeErrorMessage(error));
      }
      if (!error && !data) {
        return {
          settings: {
            id: 'global',
            enabled: memSettings.enabled,
            adminTelegramChatIdMasked: envChatIdValid ? maskTelegramChatId(envChatId) : memSettings.maskedChatId,
            adminTelegramUsername: memSettings.username,
            adminTelegramLinkedAt: memSettings.linkedAt,
            envChatIdConfigured: envChatIdValid,
            destinationConfigured: envChatIdValid || Boolean(memSettings.encryptedChatId || memSettings.plainChatIdFallback),
            destinationSource: envChatIdValid ? 'ENV' : (memSettings.encryptedChatId || memSettings.plainChatIdFallback) ? 'DB' : 'NONE',
            telegramBotConfigured: botConfigured,
            categories: memSettings.categories,
            thresholds: memSettings.thresholds,
            updatedAt: memSettings.updatedAt,
            updatedBy: memSettings.updatedBy,
            schemaReady: true,
          },
          rawEncryptedChatId: memSettings.encryptedChatId,
        };
      }
    } catch (err) {
      console.warn('[Admin Monitoring] Settings fetch fallback:', sanitizeErrorMessage(err));
    }
  }

  const hasMemChat = Boolean(memSettings.encryptedChatId || memSettings.plainChatIdFallback);
  return {
    settings: {
      id: 'global',
      enabled: memSettings.enabled,
      adminTelegramChatIdMasked: envChatIdValid ? maskTelegramChatId(envChatId) : memSettings.maskedChatId,
      adminTelegramUsername: memSettings.username,
      adminTelegramLinkedAt: memSettings.linkedAt,
      envChatIdConfigured: envChatIdValid,
      destinationConfigured: envChatIdValid || hasMemChat,
      destinationSource: envChatIdValid ? 'ENV' : hasMemChat ? 'DB' : 'NONE',
      telegramBotConfigured: botConfigured,
      categories: { ...memSettings.categories },
      thresholds: { ...memSettings.thresholds },
      updatedAt: memSettings.updatedAt,
      updatedBy: memSettings.updatedBy,
      schemaReady: false,
    },
    rawEncryptedChatId: memSettings.encryptedChatId,
  };
}

export async function resolveAdminTelegramChatId(
  supabaseInput?: SupabaseClient | any,
  deps: TelegramTransportDeps = {}
): Promise<{ chatId: string | null; masked: string | null; source: 'ENV' | 'DB' | 'NONE' }> {
  const override = String(deps.adminChatIdOverride ?? globalTransportOverride?.adminChatIdOverride ?? '').trim();
  if (override && isValidTelegramChatId(override)) {
    return { chatId: override, masked: maskTelegramChatId(override), source: 'ENV' };
  }

  const envChat = String(process.env.ADMIN_TELEGRAM_CHAT_ID || '').trim();
  if (envChat && isValidTelegramChatId(envChat)) {
    return { chatId: envChat, masked: maskTelegramChatId(envChat), source: 'ENV' };
  }

  const { rawEncryptedChatId } = await getAdminMonitoringSettings(supabaseInput);
  if (rawEncryptedChatId) {
    try {
      const decrypted = decryptGeminiKey(rawEncryptedChatId);
      if (isValidTelegramChatId(decrypted)) {
        return { chatId: decrypted, masked: maskTelegramChatId(decrypted), source: 'DB' };
      }
    } catch (err) {
      console.error('[Admin Monitoring] Failed to decrypt admin Telegram destination:', sanitizeErrorMessage(err));
    }
  }

  if (memSettings.plainChatIdFallback && isValidTelegramChatId(memSettings.plainChatIdFallback)) {
    return {
      chatId: memSettings.plainChatIdFallback,
      masked: maskTelegramChatId(memSettings.plainChatIdFallback),
      source: 'DB',
    };
  }

  return { chatId: null, masked: null, source: 'NONE' };
}

export async function updateAdminMonitoringSettings(
  patch: {
    enabled?: boolean;
    categories?: Partial<MonitoringCategoryToggles>;
    thresholds?: Partial<MonitoringThresholds>;
    adminTelegramChatId?: string | null;
    clearDestination?: boolean;
  },
  updatedBy: string,
  supabaseInput?: SupabaseClient | any
): Promise<{ success: boolean; settings: AdminMonitoringSettings; error?: string }> {
  const current = await getAdminMonitoringSettings(supabaseInput);
  const nextEnabled = patch.enabled !== undefined ? Boolean(patch.enabled) : current.settings.enabled;
  const nextCategories = mergeCategories({ ...current.settings.categories, ...(patch.categories || {}) });
  const nextThresholds = mergeThresholds({ ...current.settings.thresholds, ...(patch.thresholds || {}) });
  const nowIso = new Date().toISOString();

  let encryptedChatUpdate: string | null | undefined = undefined;
  let maskedChatUpdate: string | null | undefined = undefined;
  let usernameUpdate: string | null | undefined = undefined;
  let linkedAtUpdate: string | null | undefined = undefined;

  if (patch.clearDestination) {
    encryptedChatUpdate = null;
    maskedChatUpdate = null;
    usernameUpdate = null;
    linkedAtUpdate = null;
    memSettings.encryptedChatId = null;
    memSettings.plainChatIdFallback = null;
    memSettings.maskedChatId = null;
    memSettings.username = null;
    memSettings.linkedAt = null;
  } else if (typeof patch.adminTelegramChatId === 'string' && patch.adminTelegramChatId.trim() !== '') {
    const cleanId = patch.adminTelegramChatId.trim();
    if (!isValidTelegramChatId(cleanId)) {
      return {
        success: false,
        settings: current.settings,
        error: 'Invalid Telegram Chat ID format. Must be numeric (e.g. 123456789 or -1001234567890).',
      };
    }
    try {
      encryptedChatUpdate = encryptGeminiKey(cleanId);
    } catch (err: any) {
      return {
        success: false,
        settings: current.settings,
        error: sanitizeErrorMessage(err, 'Server encryption key missing; configure GEMINI_KEY_ENCRYPTION_SECRET or ADMIN_TELEGRAM_CHAT_ID env var.'),
      };
    }
    maskedChatUpdate = maskTelegramChatId(cleanId);
    usernameUpdate = null;
    linkedAtUpdate = nowIso;
    memSettings.encryptedChatId = encryptedChatUpdate;
    memSettings.maskedChatId = maskedChatUpdate;
    memSettings.username = null;
    memSettings.linkedAt = nowIso;
  }

  memSettings.enabled = nextEnabled;
  memSettings.categories = nextCategories;
  memSettings.thresholds = nextThresholds;
  memSettings.updatedAt = nowIso;
  memSettings.updatedBy = updatedBy;

  const supabase = getServiceSupabase(supabaseInput);
  if (supabase) {
    const upsertPayload: Record<string, any> = {
      id: 'global',
      enabled: nextEnabled,
      categories: nextCategories,
      thresholds: nextThresholds,
      updated_at: nowIso,
      updated_by: updatedBy,
    };
    if (encryptedChatUpdate !== undefined) {
      upsertPayload.admin_telegram_chat_id_encrypted = encryptedChatUpdate;
      upsertPayload.admin_telegram_chat_id_masked = maskedChatUpdate;
      upsertPayload.admin_telegram_username = usernameUpdate;
      upsertPayload.admin_telegram_linked_at = linkedAtUpdate;
    }

    const { error } = await supabase
      .from('admin_monitoring_settings')
      .upsert(upsertPayload, { onConflict: 'id' });

    if (error && !isMonitoringSchemaMissingError(error)) {
      return {
        success: false,
        settings: current.settings,
        error: sanitizeErrorMessage(error),
      };
    }
  }

  const refreshed = await getAdminMonitoringSettings(supabaseInput);
  return { success: true, settings: refreshed.settings };
}

export async function generateAdminTelegramLinkToken(
  adminEmail: string,
  supabaseInput?: SupabaseClient | any,
  deps: TelegramTransportDeps = {}
): Promise<{
  success: boolean;
  token?: string;
  startCommand?: string;
  deepLinkUrl?: string | null;
  expiresAt?: string;
  error?: string;
}> {
  const randomSuffix = crypto.randomBytes(18).toString('base64url');
  const token = `admin_${randomSuffix}`;
  const tokenHash = hashSecretToken(token);
  const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();
  const nowIso = new Date().toISOString();

  memSettings.linkTokenHash = tokenHash;
  memSettings.linkTokenExpiresAt = expiresAt;

  const supabase = getServiceSupabase(supabaseInput);
  if (supabase) {
    const { error } = await supabase
      .from('admin_monitoring_settings')
      .upsert(
        {
          id: 'global',
          admin_link_token_hash: tokenHash,
          admin_link_token_expires_at: expiresAt,
          updated_at: nowIso,
          updated_by: adminEmail,
        },
        { onConflict: 'id' }
      );

    if (error && !isMonitoringSchemaMissingError(error)) {
      return { success: false, error: sanitizeErrorMessage(error) };
    }
  }

  let botUsername = String(process.env.TELEGRAM_BOT_USERNAME || '').replace(/^@/, '').trim();
  const botToken = String(deps.botToken || globalTransportOverride?.botToken || process.env.TELEGRAM_BOT_TOKEN || '').trim();
  const fetchFn = deps.fetchFn || globalTransportOverride?.fetchFn || fetch;

  if (!botUsername && botToken) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 3500);
      const resp = await fetchFn(`https://api.telegram.org/bot${botToken}/getMe`, {
        method: 'GET',
        signal: controller.signal,
      }).finally(() => clearTimeout(timeout));
      if (resp.ok) {
        const json: any = await resp.json();
        if (json?.ok && typeof json?.result?.username === 'string') {
          botUsername = json.result.username.replace(/^@/, '').trim();
        }
      }
    } catch {
      // Non-fatal; manual /start command still works
    }
  }

  const deepLinkUrl = botUsername ? `https://t.me/${botUsername}?start=${token}` : null;

  return {
    success: true,
    token,
    startCommand: `/start ${token}`,
    deepLinkUrl,
    expiresAt,
  };
}

/**
 * Verifies a one-time /start admin_<token> command inside /api/telegram/webhook.ts
 * completely isolated from user-facing telegram_connections.
 */
export async function completeAdminTelegramLinkFromWebhook(
  params: {
    token: string;
    chatId: string | number;
    telegramUsername?: string | null;
    nowIso?: string;
  },
  supabaseInput?: SupabaseClient | any
): Promise<{ ok: boolean; reason?: string; maskedChatId?: string | null }> {
  const token = String(params.token || '').trim();
  const chatIdStr = String(params.chatId || '').trim();
  if (!token.startsWith('admin_') || token.length < 18) {
    return { ok: false, reason: 'Invalid admin token format' };
  }
  if (!isValidTelegramChatId(chatIdStr)) {
    return { ok: false, reason: 'Invalid chat ID' };
  }

  const nowIso = params.nowIso || new Date().toISOString();
  const nowMs = Date.parse(nowIso) || Date.now();
  const incomingHash = hashSecretToken(token);
  const supabase = getServiceSupabase(supabaseInput);

  if (supabase) {
    const { data, error } = await supabase
      .from('admin_monitoring_settings')
      .select('id, admin_link_token_hash, admin_link_token_expires_at')
      .eq('id', 'global')
      .maybeSingle();

    if (!error && data) {
      const storedHash = String(data.admin_link_token_hash || '');
      const expiresMs = data.admin_link_token_expires_at ? Date.parse(data.admin_link_token_expires_at) : 0;

      if (!storedHash || storedHash !== incomingHash || !expiresMs || nowMs > expiresMs) {
        return { ok: false, reason: 'Invalid or expired admin link token' };
      }

      let encrypted: string;
      try {
        encrypted = encryptGeminiKey(chatIdStr);
      } catch (encErr) {
        return { ok: false, reason: sanitizeErrorMessage(encErr, 'Server encryption key missing') };
      }

      const masked = maskTelegramChatId(chatIdStr);
      const { data: updated, error: updateErr } = await supabase
        .from('admin_monitoring_settings')
        .update({
          admin_telegram_chat_id_encrypted: encrypted,
          admin_telegram_chat_id_masked: masked,
          admin_telegram_username: params.telegramUsername || null,
          admin_telegram_linked_at: nowIso,
          admin_link_token_hash: null,
          admin_link_token_expires_at: null,
          updated_at: nowIso,
          updated_by: 'telegram_webhook',
        })
        .eq('id', 'global')
        .eq('admin_link_token_hash', storedHash)
        .select('id')
        .maybeSingle();

      if (updateErr || !updated) {
        return {
          ok: false,
          reason: updateErr ? sanitizeErrorMessage(updateErr) : 'Token already consumed',
        };
      }

      memSettings.encryptedChatId = encrypted;
      memSettings.maskedChatId = masked;
      memSettings.username = params.telegramUsername || null;
      memSettings.linkedAt = nowIso;
      memSettings.linkTokenHash = null;
      memSettings.linkTokenExpiresAt = null;
      return { ok: true, maskedChatId: masked };
    }

    if (error && !isMonitoringSchemaMissingError(error)) {
      return { ok: false, reason: sanitizeErrorMessage(error) };
    }
  }

  // In-memory fallback (unit tests or unmigrated DB)
  const memExpiresMs = memSettings.linkTokenExpiresAt ? Date.parse(memSettings.linkTokenExpiresAt) : 0;
  if (!memSettings.linkTokenHash || memSettings.linkTokenHash !== incomingHash || !memExpiresMs || nowMs > memExpiresMs) {
    return { ok: false, reason: 'Invalid or expired admin link token' };
  }

  const masked = maskTelegramChatId(chatIdStr);
  try {
    memSettings.encryptedChatId = encryptGeminiKey(chatIdStr);
    memSettings.plainChatIdFallback = null;
  } catch {
    memSettings.plainChatIdFallback = chatIdStr;
  }
  memSettings.maskedChatId = masked;
  memSettings.username = params.telegramUsername || null;
  memSettings.linkedAt = nowIso;
  memSettings.linkTokenHash = null;
  memSettings.linkTokenExpiresAt = null;
  return { ok: true, maskedChatId: masked };
}

export function formatAdminTelegramAlert(params: {
  kind: 'ALERT' | 'UPDATE' | 'RECOVERY';
  severity: MonitoringSeverity | 'RECOVERED';
  event: string;
  service: string;
  status: string;
  impact?: string | null;
  timestamp?: string;
  action?: string | null;
  occurrenceCount?: number;
}): { html: string; plainText: string } {
  const ts = params.timestamp || new Date().toISOString();
  const safeEvent = sanitizeMonitoringText(params.event, 140);
  const safeService = sanitizeMonitoringText(params.service, 80);
  const safeStatus = sanitizeMonitoringText(params.status, 240);
  const safeImpact = params.impact ? sanitizeMonitoringText(params.impact, 240) : null;
  const safeAction = params.action ? sanitizeMonitoringText(params.action, 200) : null;

  let header = 'ℹ️ GAKS AI — INFO';
  if (params.kind === 'RECOVERY' || params.severity === 'RECOVERED') {
    header = '🟢 GAKS AI — RECOVERED';
  } else if (params.severity === 'CRITICAL') {
    header = '🔴 GAKS AI — CRITICAL ALERT';
  } else if (params.severity === 'WARNING') {
    header = '⚠️ GAKS AI — WARNING';
  }

  const statusLine =
    params.kind === 'UPDATE' && params.occurrenceCount && params.occurrenceCount > 1
      ? `${safeStatus} (Occurrences: ${params.occurrenceCount})`
      : safeStatus;

  const plainLines = [
    header,
    '',
    `Event: ${safeEvent}`,
    `Service: ${safeService}`,
    `Status: ${statusLine}`,
  ];
  const htmlLines = [
    `<b>${escapeHtml(header)}</b>`,
    '',
    `<b>Event:</b> ${escapeHtml(safeEvent)}`,
    `<b>Service:</b> ${escapeHtml(safeService)}`,
    `<b>Status:</b> ${escapeHtml(statusLine)}`,
  ];

  if (safeImpact) {
    plainLines.push(`Impact: ${safeImpact}`);
    htmlLines.push(`<b>Impact:</b> ${escapeHtml(safeImpact)}`);
  }

  plainLines.push(`Time: ${ts}`);
  htmlLines.push(`<b>Time:</b> <code>${escapeHtml(ts)}</code>`);

  if (safeAction) {
    plainLines.push(`Action: ${safeAction}`);
    htmlLines.push(`<b>Action:</b> ${escapeHtml(safeAction)}`);
  }

  return {
    html: htmlLines.join('\n'),
    plainText: plainLines.join('\n'),
  };
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPermanentTelegramFailure(httpStatus: number): boolean {
  return httpStatus === 400 || httpStatus === 401 || httpStatus === 403 || httpStatus === 404;
}

async function sendTelegramMessageWithRetry(
  params: {
    chatId: string;
    htmlText: string;
    plainText: string;
  },
  deps: TelegramTransportDeps = {}
): Promise<{
  ok: boolean;
  attempts: number;
  telegramMessageId: string | null;
  error: string | null;
  permanentFailure: boolean;
}> {
  const botToken = String(deps.botToken ?? globalTransportOverride?.botToken ?? process.env.TELEGRAM_BOT_TOKEN ?? '').trim();
  if (!botToken) {
    return {
      ok: false,
      attempts: 0,
      telegramMessageId: null,
      error: 'TELEGRAM_BOT_TOKEN is not configured',
      permanentFailure: false,
    };
  }

  const fetchFn = deps.fetchFn || globalTransportOverride?.fetchFn || fetch;
  const delays = deps.immediateDelaysMs ?? globalTransportOverride?.immediateDelaysMs ?? [250, 700];
  const timeoutMs = deps.requestTimeoutMs ?? globalTransportOverride?.requestTimeoutMs ?? 7500;
  const maxAttempts = delays.length + 1;
  const endpoint = `https://api.telegram.org/bot${botToken}/sendMessage`;

  let lastError = 'Unknown Telegram transport failure';
  let permanentFailure = false;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const usePlainFallback = attempt > 1 && lastError.includes('400');
    const payload = usePlainFallback
      ? { chat_id: params.chatId, text: params.plainText, disable_web_page_preview: true }
      : { chat_id: params.chatId, text: params.htmlText, parse_mode: 'HTML', disable_web_page_preview: true };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetchFn(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal,
      }).finally(() => clearTimeout(timer));

      if (response.ok) {
        let msgId: string | null = null;
        try {
          const json: any = await response.json();
          if (json?.result?.message_id !== undefined) {
            msgId = String(json.result.message_id);
          }
        } catch {
          // Ignore body parse errors on 200 OK
        }
        return {
          ok: true,
          attempts: attempt,
          telegramMessageId: msgId,
          error: null,
          permanentFailure: false,
        };
      }

      const bodyText = sanitizeMonitoringText(await response.text().catch(() => ''), 180);
      lastError = `Telegram HTTP ${response.status}: ${bodyText || 'Request rejected'}`;

      // If HTML entity parsing failed on 400, immediately retry once with plain text
      if (response.status === 400 && !usePlainFallback && attempt < maxAttempts) {
        continue;
      }

      if (isPermanentTelegramFailure(response.status)) {
        permanentFailure = true;
        break;
      }

      if (attempt < maxAttempts) {
        const baseDelay = delays[attempt - 1] ?? 300;
        const jitter = Math.floor(Math.random() * Math.max(20, Math.round(baseDelay * 0.25)));
        await sleep(baseDelay + jitter);
      }
    } catch (err: any) {
      clearTimeout(timer);
      const safeErr = sanitizeErrorMessage(err, 'Network or timeout error');
      lastError = safeErr.replace(new RegExp(params.chatId, 'g'), maskTelegramChatId(params.chatId) || '[CHAT]');
      if (attempt < maxAttempts) {
        const baseDelay = delays[attempt - 1] ?? 300;
        await sleep(baseDelay);
      }
    }
  }

  return {
    ok: false,
    attempts: maxAttempts,
    telegramMessageId: null,
    error: redactSecretsInText(lastError).replace(new RegExp(params.chatId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'), maskTelegramChatId(params.chatId) || '[CHAT]'),
    permanentFailure,
  };
}

async function persistOutboxRecord(
  supabase: SupabaseClient | any | null,
  record: {
    incidentId: string | null;
    incidentKey: string | null;
    eventType: OutboxEventType;
    severity: MonitoringSeverity | 'RECOVERED';
    service: string;
    messageText: string;
    destinationMasked: string | null;
    status: OutboxStatus;
    attemptCount: number;
    maxAttempts?: number;
    nextRetryAt?: string;
    lastError?: string | null;
    telegramMessageId?: string | null;
    sentAt?: string | null;
  }
): Promise<void> {
  const nowIso = new Date().toISOString();
  const row: MonitoringOutboxRecord = {
    id: crypto.randomUUID(),
    incident_id: record.incidentId,
    incident_key: record.incidentKey,
    event_type: record.eventType,
    severity: record.severity,
    service: record.service,
    message_text: redactSecretsInText(record.messageText).slice(0, 3500),
    destination_masked: record.destinationMasked,
    status: record.status,
    attempt_count: record.attemptCount,
    max_attempts: record.maxAttempts ?? 4,
    next_retry_at: record.nextRetryAt || nowIso,
    last_error: record.lastError ? sanitizeMonitoringText(record.lastError, 280) : null,
    telegram_message_id: record.telegramMessageId || null,
    created_at: nowIso,
    sent_at: record.sentAt || null,
    updated_at: nowIso,
  };

  memOutbox.unshift(row);
  if (memOutbox.length > 100) memOutbox.length = 100;

  if (!supabase) return;
  try {
    const { error } = await supabase.from('monitoring_notification_outbox').insert({
      incident_id: row.incident_id,
      incident_key: row.incident_key,
      event_type: row.event_type,
      severity: row.severity,
      service: row.service,
      message_text: row.message_text,
      destination_masked: row.destination_masked,
      status: row.status,
      attempt_count: row.attempt_count,
      max_attempts: row.max_attempts,
      next_retry_at: row.next_retry_at,
      last_error: row.last_error,
      telegram_message_id: row.telegram_message_id,
      sent_at: row.sent_at,
    });
    if (error && !isMonitoringSchemaMissingError(error)) {
      console.warn('[Admin Monitoring] Outbox insert warning:', sanitizeErrorMessage(error));
    }
  } catch (err) {
    console.warn('[Admin Monitoring] Outbox insert non-fatal error:', sanitizeErrorMessage(err));
  }
}

async function deliverAndRecordAlert(
  params: {
    supabase: SupabaseClient | any | null;
    incidentId: string | null;
    incidentKey: string | null;
    eventType: OutboxEventType;
    severity: MonitoringSeverity | 'RECOVERED';
    service: string;
    htmlText: string;
    plainText: string;
    deps?: TelegramTransportDeps;
  }
): Promise<{ delivered: boolean; queued: boolean; error?: string; telegramMessageId?: string | null }> {
  const dest = await resolveAdminTelegramChatId(params.supabase, params.deps);
  if (!dest.chatId) {
    const err = 'Admin Telegram destination not configured';
    await persistOutboxRecord(params.supabase, {
      incidentId: params.incidentId,
      incidentKey: params.incidentKey,
      eventType: params.eventType,
      severity: params.severity,
      service: params.service,
      messageText: params.plainText,
      destinationMasked: null,
      status: 'FAILED',
      attemptCount: 0,
      lastError: err,
    });
    return { delivered: false, queued: true, error: err };
  }

  const result = await sendTelegramMessageWithRetry(
    {
      chatId: dest.chatId,
      htmlText: params.htmlText,
      plainText: params.plainText,
    },
    params.deps
  );

  if (result.ok) {
    const nowIso = new Date().toISOString();
    await persistOutboxRecord(params.supabase, {
      incidentId: params.incidentId,
      incidentKey: params.incidentKey,
      eventType: params.eventType,
      severity: params.severity,
      service: params.service,
      messageText: params.plainText,
      destinationMasked: dest.masked,
      status: 'SENT',
      attemptCount: result.attempts,
      lastError: null,
      telegramMessageId: result.telegramMessageId,
      sentAt: nowIso,
    });
    return { delivered: true, queued: false, telegramMessageId: result.telegramMessageId };
  }

  const nextRetry = new Date(Date.now() + 2 * 60 * 1000).toISOString();
  await persistOutboxRecord(params.supabase, {
    incidentId: params.incidentId,
    incidentKey: params.incidentKey,
    eventType: params.eventType,
    severity: params.severity,
    service: params.service,
    messageText: params.plainText,
    destinationMasked: dest.masked,
    status: result.permanentFailure ? 'FAILED' : 'PENDING',
    attemptCount: 1,
    maxAttempts: 4,
    nextRetryAt: nextRetry,
    lastError: result.error,
  });

  return {
    delivered: false,
    queued: !result.permanentFailure,
    error: result.error || 'Delivery failed',
  };
}

/**
 * Concurrency-safe rolling window counter backed by Supabase RPC with in-memory fallback.
 */
export async function recordThresholdedSignal(params: {
  counterKey: string;
  windowSeconds: number;
  actor?: string | null;
  metadata?: Record<string, any>;
  supabase?: SupabaseClient | any;
}): Promise<{ count: number; uniqueActorCount: number }> {
  const actorHash = hashActorIdentifier(params.actor);
  const supabase = getServiceSupabase(params.supabase);

  if (supabase && typeof supabase.rpc === 'function') {
    try {
      const { data, error } = await supabase.rpc('increment_monitoring_counter', {
        p_counter_key: params.counterKey,
        p_window_seconds: params.windowSeconds,
        p_actor_hash: actorHash,
        p_metadata: params.metadata || {},
      });
      if (!error && Array.isArray(data) && data[0]) {
        return {
          count: Number(data[0].count || 1),
          uniqueActorCount: Number(data[0].unique_actor_count || (actorHash ? 1 : 0)),
        };
      }
      if (error && !isMonitoringSchemaMissingError(error)) {
        console.warn('[Admin Monitoring] Counter RPC warning:', sanitizeErrorMessage(error));
      }
    } catch {
      // Fallback to in-memory counter
    }
  }

  return withKeyLock(`counter:${params.counterKey}`, async () => {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const existing = memCounters.get(params.counterKey);
    const windowMs = Math.max(10_000, params.windowSeconds * 1000);

    if (!existing || nowMs >= existing.windowStartedAtMs + windowMs) {
      const actors = new Set<string>();
      if (actorHash) actors.add(actorHash);
      memCounters.set(params.counterKey, {
        windowStartedAtMs: nowMs,
        count: 1,
        uniqueActors: actors,
        lastEventAt: nowIso,
        metadata: params.metadata || {},
      });
      return { count: 1, uniqueActorCount: actors.size };
    }

    existing.count += 1;
    if (actorHash && existing.uniqueActors.size < 50) {
      existing.uniqueActors.add(actorHash);
    }
    existing.lastEventAt = nowIso;
    existing.metadata = { ...existing.metadata, ...(params.metadata || {}) };
    return { count: existing.count, uniqueActorCount: existing.uniqueActors.size };
  });
}

export async function resetThresholdCounter(counterKey: string, supabaseInput?: SupabaseClient | any): Promise<void> {
  memCounters.delete(counterKey);
  const supabase = getServiceSupabase(supabaseInput);
  if (!supabase) return;
  try {
    await supabase.from('monitoring_event_counters').delete().eq('counter_key', counterKey);
  } catch {
    // Non-fatal
  }
}

async function upsertIncidentInMemory(input: ReportMonitoringEventInput, cooldownMinutes: number): Promise<{
  incidentId: string;
  occurrenceCount: number;
  shouldNotify: boolean;
  notificationKind: 'ALERT' | 'UPDATE' | 'NONE';
  effectiveSeverity: MonitoringSeverity;
}> {
  return withKeyLock(`incident:${input.incidentKey}`, async () => {
    const nowIso = input.timestamp || new Date().toISOString();
    const nowMs = Date.parse(nowIso) || Date.now();
    const existing = memIncidents.get(input.incidentKey);

    if (!existing || existing.status === 'RESOLVED') {
      const record: MonitoringIncidentRecord = {
        id: crypto.randomUUID(),
        incident_key: input.incidentKey,
        category: input.category,
        service: input.service,
        title: sanitizeMonitoringText(input.event, 140),
        status: 'OPEN',
        severity: input.severity,
        initial_severity: input.severity,
        summary_status: sanitizeMonitoringText(input.status, 240),
        impact: input.impact ? sanitizeMonitoringText(input.impact, 240) : null,
        recommended_action: input.action ? sanitizeMonitoringText(input.action, 200) : null,
        occurrence_count: 1,
        first_seen_at: nowIso,
        last_seen_at: nowIso,
        last_notified_at: nowIso,
        last_notified_severity: input.severity,
        last_notified_impact: input.impact ? sanitizeMonitoringText(input.impact, 240) : null,
        cooldown_minutes: cooldownMinutes,
        resolved_at: null,
        resolution_note: null,
        acknowledged_by: null,
        acknowledged_at: null,
        metadata: input.metadata || {},
      };
      memIncidents.set(input.incidentKey, record);
      return {
        incidentId: record.id,
        occurrenceCount: 1,
        shouldNotify: true,
        notificationKind: 'ALERT',
        effectiveSeverity: input.severity,
      };
    }

    const oldRank = SEVERITY_RANK[existing.severity] || 1;
    const newRank = SEVERITY_RANK[input.severity] || 1;
    const lastNotifiedRank = SEVERITY_RANK[(existing.last_notified_severity as MonitoringSeverity) || existing.severity] || 1;
    const nextSeverity: MonitoringSeverity = oldRank > newRank ? existing.severity : input.severity;

    const lastNotifiedMs = existing.last_notified_at ? Date.parse(existing.last_notified_at) : 0;
    const cooldownExpired = !lastNotifiedMs || nowMs >= lastNotifiedMs + cooldownMinutes * 60 * 1000;
    const cleanImpact = input.impact ? sanitizeMonitoringText(input.impact, 240) : '';
    const impactChanged = Boolean(cleanImpact && cleanImpact !== (existing.last_notified_impact || ''));

    let shouldNotify = false;
    let notificationKind: 'ALERT' | 'UPDATE' | 'NONE' = 'NONE';

    if (newRank > lastNotifiedRank) {
      shouldNotify = true;
      notificationKind = 'UPDATE';
    } else if (existing.status === 'OPEN' && (impactChanged || cooldownExpired)) {
      shouldNotify = true;
      notificationKind = 'UPDATE';
    } else if (existing.status === 'ACKNOWLEDGED' && newRank === 3 && cooldownExpired) {
      shouldNotify = true;
      notificationKind = 'UPDATE';
    }

    existing.severity = nextSeverity;
    existing.title = sanitizeMonitoringText(input.event, 140);
    existing.summary_status = sanitizeMonitoringText(input.status, 240);
    if (cleanImpact) existing.impact = cleanImpact;
    if (input.action) existing.recommended_action = sanitizeMonitoringText(input.action, 200);
    existing.occurrence_count += 1;
    existing.last_seen_at = nowIso;
    existing.cooldown_minutes = cooldownMinutes;
    existing.metadata = { ...(existing.metadata || {}), ...(input.metadata || {}) };
    if (shouldNotify) {
      existing.last_notified_at = nowIso;
      existing.last_notified_severity = nextSeverity;
      if (cleanImpact) existing.last_notified_impact = cleanImpact;
    }

    return {
      incidentId: existing.id,
      occurrenceCount: existing.occurrence_count,
      shouldNotify,
      notificationKind,
      effectiveSeverity: nextSeverity,
    };
  });
}

/**
 * Primary entry point for reporting an error, warning, or critical platform incident.
 * Completely non-fatal: never throws to callers.
 */
export async function reportMonitoringEvent(
  input: ReportMonitoringEventInput,
  deps: TelegramTransportDeps = {}
): Promise<MonitoringReportResult> {
  try {
    const supabase = getServiceSupabase(input.supabase);
    const { settings } = await getAdminMonitoringSettings(supabase);

    if (!settings.enabled || !settings.categories[input.category]) {
      return {
        recorded: false,
        suppressedByToggle: true,
        notified: false,
        notificationKind: 'NONE',
      };
    }

    const cooldownMinutes = Math.max(
      1,
      input.cooldownMinutes ??
        (input.severity === 'CRITICAL'
          ? settings.thresholds.defaultCooldownMinutes
          : settings.thresholds.escalationCooldownMinutes)
    );

    const safeEvent = sanitizeMonitoringText(input.event, 140);
    const safeService = sanitizeMonitoringText(input.service, 80);
    const safeStatus = sanitizeMonitoringText(input.status, 240);
    const safeImpact = input.impact ? sanitizeMonitoringText(input.impact, 240) : null;
    const safeAction = input.action ? sanitizeMonitoringText(input.action, 200) : null;

    let incidentId: string | null = null;
    let occurrenceCount = 1;
    let shouldNotify = false;
    let notificationKind: 'ALERT' | 'UPDATE' | 'NONE' = 'NONE';
    let effectiveSeverity: MonitoringSeverity = input.severity;

    if (supabase && typeof supabase.rpc === 'function') {
      const { data, error } = await supabase.rpc('upsert_monitoring_incident', {
        p_incident_key: input.incidentKey,
        p_category: input.category,
        p_service: safeService,
        p_title: safeEvent,
        p_severity: input.severity,
        p_summary_status: safeStatus,
        p_impact: safeImpact,
        p_recommended_action: safeAction,
        p_cooldown_minutes: cooldownMinutes,
        p_metadata: input.metadata || {},
      });

      if (!error && Array.isArray(data) && data[0]) {
        const row = data[0];
        incidentId = row.incident_id || null;
        occurrenceCount = Number(row.occurrence_count || 1);
        shouldNotify = Boolean(row.should_notify);
        notificationKind = (row.notification_kind as any) || 'NONE';
        effectiveSeverity = (row.effective_severity as MonitoringSeverity) || input.severity;
      } else {
        if (error && !isMonitoringSchemaMissingError(error)) {
          console.warn('[Admin Monitoring] upsert_monitoring_incident fallback:', sanitizeErrorMessage(error));
        }
        const mem = await upsertIncidentInMemory(input, cooldownMinutes);
        incidentId = mem.incidentId;
        occurrenceCount = mem.occurrenceCount;
        shouldNotify = mem.shouldNotify;
        notificationKind = mem.notificationKind;
        effectiveSeverity = mem.effectiveSeverity;
      }
    } else {
      const mem = await upsertIncidentInMemory(input, cooldownMinutes);
      incidentId = mem.incidentId;
      occurrenceCount = mem.occurrenceCount;
      shouldNotify = mem.shouldNotify;
      notificationKind = mem.notificationKind;
      effectiveSeverity = mem.effectiveSeverity;
    }

    if (!shouldNotify || notificationKind === 'NONE') {
      return {
        recorded: true,
        incidentId,
        notified: false,
        notificationKind: 'NONE',
      };
    }

    const formatted = formatAdminTelegramAlert({
      kind: notificationKind,
      severity: effectiveSeverity,
      event: safeEvent,
      service: safeService,
      status: safeStatus,
      impact: safeImpact,
      timestamp: input.timestamp || new Date().toISOString(),
      action: safeAction,
      occurrenceCount,
    });

    const delivery = await deliverAndRecordAlert({
      supabase,
      incidentId,
      incidentKey: input.incidentKey,
      eventType: notificationKind,
      severity: effectiveSeverity,
      service: safeService,
      htmlText: formatted.html,
      plainText: formatted.plainText,
      deps,
    });

    return {
      recorded: true,
      incidentId,
      notified: delivery.delivered,
      notificationKind,
      delivered: delivery.delivered,
      queued: delivery.queued,
      error: delivery.error,
    };
  } catch (err) {
    console.warn('[Admin Monitoring] reportMonitoringEvent failed safely:', sanitizeErrorMessage(err));
    return {
      recorded: false,
      notified: false,
      error: sanitizeErrorMessage(err),
    };
  }
}

/**
 * Resolves an active incident and dispatches a single RECOVERED Telegram notification if it was OPEN/ACKNOWLEDGED.
 * Completely non-fatal: never throws to callers.
 */
export async function resolveMonitoringEvent(
  input: ResolveMonitoringEventInput,
  deps: TelegramTransportDeps = {}
): Promise<MonitoringReportResult> {
  try {
    const supabase = getServiceSupabase(input.supabase);
    const { settings } = await getAdminMonitoringSettings(supabase);

    let wasActive = false;
    let incidentId: string | null = null;
    let serviceName = input.service;
    let eventName = input.event || `${input.service} Recovered`;
    let occurrenceCount = 1;

    if (supabase && typeof supabase.rpc === 'function') {
      const { data, error } = await supabase.rpc('resolve_monitoring_incident', {
        p_incident_key: input.incidentKey,
        p_resolution_note: input.resolutionNote || input.status || 'Service recovered normally',
      });

      if (!error && Array.isArray(data) && data[0]) {
        const row = data[0];
        wasActive = Boolean(row.was_active);
        incidentId = row.incident_id || null;
        if (row.service) serviceName = row.service;
        if (!input.event && row.title) eventName = `${row.title} — Recovered`;
        occurrenceCount = Number(row.occurrence_count || 1);
      } else {
        if (error && !isMonitoringSchemaMissingError(error)) {
          console.warn('[Admin Monitoring] resolve_monitoring_incident fallback:', sanitizeErrorMessage(error));
        }
        const memResolved = await withKeyLock(`incident:${input.incidentKey}`, async () => {
          const existing = memIncidents.get(input.incidentKey);
          if (!existing || existing.status === 'RESOLVED') return null;
          existing.status = 'RESOLVED';
          existing.resolved_at = input.timestamp || new Date().toISOString();
          existing.resolution_note = input.resolutionNote || input.status || 'Recovered';
          return existing;
        });
        if (memResolved) {
          wasActive = true;
          incidentId = memResolved.id;
          serviceName = memResolved.service;
          if (!input.event) eventName = `${memResolved.title} — Recovered`;
          occurrenceCount = memResolved.occurrence_count;
        }
      }
    } else {
      const memResolved = await withKeyLock(`incident:${input.incidentKey}`, async () => {
        const existing = memIncidents.get(input.incidentKey);
        if (!existing || existing.status === 'RESOLVED') return null;
        existing.status = 'RESOLVED';
        existing.resolved_at = input.timestamp || new Date().toISOString();
        existing.resolution_note = input.resolutionNote || input.status || 'Recovered';
        return existing;
      });
      if (memResolved) {
        wasActive = true;
        incidentId = memResolved.id;
        serviceName = memResolved.service;
        if (!input.event) eventName = `${memResolved.title} — Recovered`;
        occurrenceCount = memResolved.occurrence_count;
      }
    }

    if (!wasActive) {
      return { recorded: false, notified: false, notificationKind: 'NONE' };
    }

    if (!settings.enabled || !settings.categories[input.category]) {
      return {
        recorded: true,
        suppressedByToggle: true,
        incidentId,
        notified: false,
        notificationKind: 'NONE',
      };
    }

    const formatted = formatAdminTelegramAlert({
      kind: 'RECOVERY',
      severity: 'RECOVERED',
      event: eventName,
      service: serviceName,
      status: input.status || `Operational again after ${occurrenceCount} recorded event(s)`,
      impact: input.impact || null,
      timestamp: input.timestamp || new Date().toISOString(),
      action: input.action || null,
    });

    const delivery = await deliverAndRecordAlert({
      supabase,
      incidentId,
      incidentKey: input.incidentKey,
      eventType: 'RECOVERY',
      severity: 'RECOVERED',
      service: serviceName,
      htmlText: formatted.html,
      plainText: formatted.plainText,
      deps,
    });

    return {
      recorded: true,
      incidentId,
      notified: delivery.delivered,
      notificationKind: 'RECOVERY',
      delivered: delivery.delivered,
      queued: delivery.queued,
      error: delivery.error,
    };
  } catch (err) {
    console.warn('[Admin Monitoring] resolveMonitoringEvent failed safely:', sanitizeErrorMessage(err));
    return {
      recorded: false,
      notified: false,
      error: sanitizeErrorMessage(err),
    };
  }
}

export async function sendAdminTestNotification(
  triggeredByEmail: string,
  supabaseInput?: SupabaseClient | any,
  deps: TelegramTransportDeps = {}
): Promise<{
  success: boolean;
  delivered: boolean;
  destinationMasked: string | null;
  telegramMessageId?: string | null;
  error?: string;
}> {
  const supabase = getServiceSupabase(supabaseInput);
  const dest = await resolveAdminTelegramChatId(supabase, deps);

  const formatted = formatAdminTelegramAlert({
    kind: 'ALERT',
    severity: 'INFO',
    event: 'Admin Monitoring Test Notification',
    service: 'Monitoring & Alerts',
    status: `Test triggered by ${sanitizeMonitoringText(triggeredByEmail, 80)}`,
    impact: 'Verifies private admin Telegram alert delivery only (user channels unaffected).',
    timestamp: new Date().toISOString(),
    action: 'No action required — alert channel confirmed working.',
  });

  const result = await deliverAndRecordAlert({
    supabase,
    incidentId: null,
    incidentKey: null,
    eventType: 'TEST',
    severity: 'INFO',
    service: 'Monitoring & Alerts',
    htmlText: formatted.html,
    plainText: formatted.plainText,
    deps,
  });

  return {
    success: result.delivered,
    delivered: result.delivered,
    destinationMasked: dest.masked,
    telegramMessageId: result.telegramMessageId,
    error: result.error,
  };
}

/**
 * Marks a watcher/admin stop as intentional so Market Watcher monitoring
 * distinguishes normal owner/admin stops from unexpected crashes to zero active watchers.
 */
export async function recordIntentionalWatcherStop(params: {
  watcherId?: string;
  actor?: string;
  supabase?: SupabaseClient | any;
}): Promise<void> {
  try {
    const key = params.watcherId || 'global';
    recentIntentionalStops.set(key, Date.now());
    if (recentIntentionalStops.size > 200) {
      const cutoff = Date.now() - 30 * 60 * 1000;
      for (const [k, ts] of recentIntentionalStops.entries()) {
        if (ts < cutoff) recentIntentionalStops.delete(k);
      }
    }
    await recordThresholdedSignal({
      counterKey: 'watcher:intentional_stops:30m',
      windowSeconds: 1800,
      actor: params.actor || params.watcherId || 'owner',
      metadata: { lastReason: 'intentional_stop' },
      supabase: params.supabase,
    });
  } catch {
    // Non-fatal
  }
}

export async function hasRecentIntentionalWatcherStop(
  supabaseInput?: SupabaseClient | any,
  windowSeconds = 1800
): Promise<boolean> {
  const nowMs = Date.now();
  const cutoff = nowMs - windowSeconds * 1000;
  for (const ts of recentIntentionalStops.values()) {
    if (ts >= cutoff) return true;
  }

  const supabase = getServiceSupabase(supabaseInput);
  if (!supabase) return false;
  try {
    const { data, error } = await supabase
      .from('monitoring_event_counters')
      .select('last_event_at, count')
      .eq('counter_key', 'watcher:intentional_stops:30m')
      .maybeSingle();
    if (!error && data && data.count > 0 && data.last_event_at) {
      const ts = Date.parse(data.last_event_at);
      return Number.isFinite(ts) && ts >= cutoff;
    }
  } catch {
    // Non-fatal
  }
  return false;
}

export async function updateServiceHealthSnapshot(
  params: {
    serviceKey: string;
    serviceName: string;
    status: ServiceHealthState;
    lastSuccessAt?: string | null;
    lastFailureAt?: string | null;
    lastError?: string | null;
    metrics?: Record<string, any>;
    supabase?: SupabaseClient | any;
  }
): Promise<void> {
  const nowIso = new Date().toISOString();
  const existing = memServiceHealth.get(params.serviceKey);
  const record: MonitoringServiceHealthRecord = {
    service_key: params.serviceKey,
    service_name: params.serviceName,
    status: params.status,
    last_checked_at: nowIso,
    last_success_at: params.lastSuccessAt !== undefined ? params.lastSuccessAt : existing?.last_success_at || null,
    last_failure_at: params.lastFailureAt !== undefined ? params.lastFailureAt : existing?.last_failure_at || null,
    last_error: params.lastError !== undefined ? (params.lastError ? sanitizeMonitoringText(params.lastError, 240) : null) : existing?.last_error || null,
    metrics: params.metrics || existing?.metrics || {},
    updated_at: nowIso,
  };
  memServiceHealth.set(params.serviceKey, record);

  const supabase = getServiceSupabase(params.supabase);
  if (!supabase) return;

  try {
    const { error } = await supabase.from('monitoring_service_health').upsert(
      {
        service_key: record.service_key,
        service_name: record.service_name,
        status: record.status,
        last_checked_at: record.last_checked_at,
        last_success_at: record.last_success_at,
        last_failure_at: record.last_failure_at,
        last_error: record.last_error,
        metrics: record.metrics,
        updated_at: record.updated_at,
      },
      { onConflict: 'service_key' }
    );
    if (error && !isMonitoringSchemaMissingError(error)) {
      console.warn('[Admin Monitoring] Health snapshot warning:', sanitizeErrorMessage(error));
    }
  } catch {
    // Non-fatal
  }
}

export async function drainMonitoringOutbox(
  supabaseInput?: SupabaseClient | any,
  options: { includeFailed?: boolean; maxBatch?: number; deps?: TelegramTransportDeps } = {}
): Promise<{ attempted: number; delivered: number; failed: number }> {
  const supabase = getServiceSupabase(supabaseInput);
  const maxBatch = Math.max(1, Math.min(20, options.maxBatch || 5));
  const nowIso = new Date().toISOString();
  const dest = await resolveAdminTelegramChatId(supabase, options.deps);

  if (!dest.chatId) {
    return { attempted: 0, delivered: 0, failed: 0 };
  }

  let items: MonitoringOutboxRecord[] = [];
  let fromDb = false;

  if (supabase) {
    try {
      const allowedStatuses = options.includeFailed ? ['PENDING', 'FAILED'] : ['PENDING'];
      let query = supabase
        .from('monitoring_notification_outbox')
        .select('*')
        .in('status', allowedStatuses)
        .order('created_at', { ascending: true })
        .limit(maxBatch);

      if (!options.includeFailed) {
        query = query.lte('next_retry_at', nowIso);
      }

      const { data, error } = await query;
      if (!error && Array.isArray(data)) {
        items = data;
        fromDb = true;
      }
    } catch {
      // Fallback to in-memory outbox
    }
  }

  if (!fromDb) {
    const allowed = new Set<OutboxStatus>(options.includeFailed ? ['PENDING', 'FAILED'] : ['PENDING']);
    items = memOutbox
      .filter((item) => allowed.has(item.status) && (options.includeFailed || item.next_retry_at <= nowIso))
      .slice(0, maxBatch);
  }

  let attempted = 0;
  let delivered = 0;
  let failed = 0;

  for (const item of items) {
    attempted += 1;
    const htmlBody = `<pre>${escapeHtml(item.message_text)}</pre>`;
    const res = await sendTelegramMessageWithRetry(
      {
        chatId: dest.chatId,
        htmlText: item.message_text.includes('GAKS AI') ? htmlBody : item.message_text,
        plainText: item.message_text,
      },
      options.deps
    );

    const nextAttemptCount = Number(item.attempt_count || 0) + 1;
    const currentTimeIso = new Date().toISOString();

    if (res.ok) {
      delivered += 1;
      item.status = 'SENT';
      item.attempt_count = nextAttemptCount;
      item.sent_at = currentTimeIso;
      item.last_error = null;
      item.telegram_message_id = res.telegramMessageId;

      if (fromDb && supabase) {
        await supabase
          .from('monitoring_notification_outbox')
          .update({
            status: 'SENT',
            attempt_count: nextAttemptCount,
            sent_at: currentTimeIso,
            last_error: null,
            destination_masked: dest.masked,
            telegram_message_id: res.telegramMessageId,
            updated_at: currentTimeIso,
          })
          .eq('id', item.id);
      }
    } else {
      failed += 1;
      const maxAttempts = Number(item.max_attempts || 4);
      const exhausted = res.permanentFailure || nextAttemptCount >= maxAttempts;
      const backoffMin = Math.min(30, Math.pow(2, nextAttemptCount));
      const nextRetryIso = new Date(Date.now() + backoffMin * 60 * 1000).toISOString();

      item.status = exhausted ? 'FAILED' : 'PENDING';
      item.attempt_count = nextAttemptCount;
      item.next_retry_at = nextRetryIso;
      item.last_error = res.error;

      if (fromDb && supabase) {
        await supabase
          .from('monitoring_notification_outbox')
          .update({
            status: item.status,
            attempt_count: nextAttemptCount,
            next_retry_at: nextRetryIso,
            last_error: res.error ? sanitizeMonitoringText(res.error, 280) : null,
            updated_at: currentTimeIso,
          })
          .eq('id', item.id);
      }
    }
  }

  return { attempted, delivered, failed };
}

/**
 * Helper for Supabase / database error reporting with schema vs transient classification.
 */
export async function reportDatabaseMonitoringFailure(params: {
  operation: string;
  service?: string;
  error: any;
  supabase?: SupabaseClient | any;
}): Promise<MonitoringReportResult> {
  try {
    const errMsg = sanitizeErrorMessage(params.error, 'Database operation failed');
    const code = String(params.error?.code || '');
    const lower = errMsg.toLowerCase();

    const isSchema = isMonitoringSchemaMissingError(params.error);
    const isTimeout = code === '57014' || lower.includes('timeout') || lower.includes('statement timeout');
    const isConnection =
      lower.includes('fetch failed') ||
      lower.includes('econnrefused') ||
      lower.includes('enotfound') ||
      lower.includes('connection') ||
      lower.includes('503') ||
      lower.includes('502');

    const supabase = getServiceSupabase(params.supabase);
    const { settings } = await getAdminMonitoringSettings(supabase);

    await updateServiceHealthSnapshot({
      serviceKey: 'supabase',
      serviceName: 'Supabase Database',
      status: isConnection || isSchema ? 'UNAVAILABLE' : 'DEGRADED',
      lastFailureAt: new Date().toISOString(),
      lastError: errMsg,
      metrics: { lastOperation: params.operation, errorCode: code || null },
      supabase,
    });

    if (isSchema || isConnection) {
      return await reportMonitoringEvent({
        incidentKey: isSchema ? `supabase:schema:${params.operation}` : 'supabase:connection_unavailable',
        category: 'supabase',
        service: params.service || 'Supabase Database',
        event: isSchema ? 'Database Schema Error' : 'Database Connection Unavailable',
        severity: 'CRITICAL',
        status: `${params.operation}: ${errMsg}`,
        impact: isSchema
          ? 'Critical query failed due to missing table/column/schema mismatch.'
          : 'Database operations cannot reach Supabase reliably.',
        action: isSchema
          ? 'Verify required SQL migrations have been applied in Supabase.'
          : 'Check Supabase project status and service-role connectivity.',
        supabase,
      });
    }

    const counter = await recordThresholdedSignal({
      counterKey: `supabase:write_or_query_failures`,
      windowSeconds: 300,
      actor: params.operation,
      supabase,
    });

    if (counter.count >= settings.thresholds.dbFailureThreshold) {
      return await reportMonitoringEvent({
        incidentKey: isTimeout ? 'supabase:timeouts' : 'supabase:repeated_failures',
        category: 'supabase',
        service: params.service || 'Supabase Database',
        event: isTimeout ? 'Database Query Timeouts' : 'Repeated Database Operation Failures',
        severity: counter.count >= settings.thresholds.dbFailureThreshold * 2 ? 'CRITICAL' : 'WARNING',
        status: `${counter.count} failures in 5m (Latest on ${params.operation}: ${errMsg})`,
        impact: 'Critical persistence or watcher database reads/writes are failing.',
        action: 'Inspect Supabase query latency, locks, and recent error logs.',
        supabase,
      });
    }

    return { recorded: false, notified: false };
  } catch (err) {
    return { recorded: false, notified: false, error: sanitizeErrorMessage(err) };
  }
}

export async function resolveDatabaseMonitoringRecovery(
  operation: string,
  supabaseInput?: SupabaseClient | any
): Promise<void> {
  const supabase = getServiceSupabase(supabaseInput);
  await updateServiceHealthSnapshot({
    serviceKey: 'supabase',
    serviceName: 'Supabase Database',
    status: 'HEALTHY',
    lastSuccessAt: new Date().toISOString(),
    lastError: null,
    metrics: { lastOperation: operation },
    supabase,
  });

  await resetThresholdCounter('supabase:write_or_query_failures', supabase);
  await Promise.all([
    resolveMonitoringEvent({
      incidentKey: 'supabase:connection_unavailable',
      category: 'supabase',
      service: 'Supabase Database',
      event: 'Database Connection Restored',
      status: `Database operations succeeded (${operation})`,
      supabase,
    }),
    resolveMonitoringEvent({
      incidentKey: 'supabase:timeouts',
      category: 'supabase',
      service: 'Supabase Database',
      event: 'Database Query Latency Normalized',
      status: `Database operations succeeded (${operation})`,
      supabase,
    }),
    resolveMonitoringEvent({
      incidentKey: 'supabase:repeated_failures',
      category: 'supabase',
      service: 'Supabase Database',
      event: 'Database Operations Recovered',
      status: `Database operations succeeded (${operation})`,
      supabase,
    }),
  ]);
}

/**
 * Evaluates lightweight service health WITHOUT calling paid external APIs (no Twelve Data or Gemini credits consumed).
 */
export async function evaluateLightweightServiceHealth(
  supabaseInput?: SupabaseClient | any,
  options: {
    runDbPing?: boolean;
    marketDataHealth?: {
      status?: string;
      circuitOpen?: boolean;
      consecutiveFailures?: number;
      minuteCreditsUsed?: number;
      minuteCreditsLimit?: number;
      dailyCreditsUsed?: number;
      dailyCreditsLimit?: number;
      providerCreditsLeft?: number | null;
      lastSuccessTime?: string | null;
      lastFailureTime?: string | null;
      lastFailureReason?: string | null;
    } | null;
  } = {}
): Promise<MonitoringServiceHealthRecord[]> {
  const supabase = getServiceSupabase(supabaseInput);
  const nowIso = new Date().toISOString();

  // 1. Optional lightweight DB ping (SELECT id LIMIT 1)
  if (options.runDbPing !== false && supabase) {
    try {
      const { error } = await supabase.from('profiles').select('id').limit(1);
      if (error) {
        await updateServiceHealthSnapshot({
          serviceKey: 'supabase',
          serviceName: 'Supabase Database',
          status: 'UNAVAILABLE',
          lastFailureAt: nowIso,
          lastError: sanitizeErrorMessage(error),
          supabase,
        });
      } else {
        await resolveDatabaseMonitoringRecovery('lightweight_health_ping', supabase);
      }
    } catch (err) {
      await updateServiceHealthSnapshot({
        serviceKey: 'supabase',
        serviceName: 'Supabase Database',
        status: 'UNAVAILABLE',
        lastFailureAt: nowIso,
        lastError: sanitizeErrorMessage(err),
        supabase,
      });
    }
  }

  // 2. Fold in Twelve Data in-memory gateway snapshot without hitting external API
  if (options.marketDataHealth) {
    const md = options.marketDataHealth;
    let status: ServiceHealthState = 'HEALTHY';
    if (md.circuitOpen || md.status === 'UNAVAILABLE') status = 'UNAVAILABLE';
    else if (md.status === 'DEGRADED' || (md.consecutiveFailures || 0) > 0) status = 'DEGRADED';
    await updateServiceHealthSnapshot({
      serviceKey: 'twelve_data',
      serviceName: 'Twelve Data Market API',
      status,
      lastSuccessAt: md.lastSuccessTime || undefined,
      lastFailureAt: md.lastFailureTime || undefined,
      lastError: md.lastFailureReason || null,
      metrics: {
        minuteCreditsUsed: md.minuteCreditsUsed ?? 0,
        minuteCreditsLimit: md.minuteCreditsLimit ?? 8,
        dailyCreditsUsed: md.dailyCreditsUsed ?? 0,
        dailyCreditsLimit: md.dailyCreditsLimit ?? 800,
        providerCreditsLeft: md.providerCreditsLeft ?? null,
      },
      supabase,
    });
  }

  // 3. Check latest Market Watcher cron state + Telegram Bot config status
  if (supabase) {
    try {
      const { data: cronLogs } = await supabase
        .from('system_health_logs')
        .select('status, details, created_at')
        .eq('service', 'MARKET_WATCHER_CRON')
        .order('created_at', { ascending: false })
        .limit(1);

      if (Array.isArray(cronLogs) && cronLogs[0]) {
        const log = cronLogs[0];
        const ageMs = Date.now() - Date.parse(log.created_at);
        const mappedStatus: ServiceHealthState =
          log.status === 'ERROR'
            ? 'UNAVAILABLE'
            : log.status === 'WARNING' || ageMs > 15 * 60 * 1000
              ? 'DEGRADED'
              : 'HEALTHY';
        await updateServiceHealthSnapshot({
          serviceKey: 'market_watcher',
          serviceName: 'Market Watcher Cron',
          status: mappedStatus,
          lastSuccessAt: log.status === 'HEALTHY' ? log.created_at : undefined,
          lastFailureAt: log.status === 'ERROR' ? log.created_at : undefined,
          lastError: log.status === 'ERROR' ? sanitizeMonitoringText(log.details?.error || 'Cron error', 200) : null,
          metrics: {
            lastCronAt: log.created_at,
            cronAgeMinutes: Number.isFinite(ageMs) ? Math.round(ageMs / 60000) : null,
            activeWatchersProcessed: log.details?.totalWatchers ?? null,
          },
          supabase,
        });
      }
    } catch {
      // Non-fatal if system_health_logs missing
    }
  }

  const botConfigured = Boolean(String(process.env.TELEGRAM_BOT_TOKEN || '').trim());
  const dest = await resolveAdminTelegramChatId(supabase);
  await updateServiceHealthSnapshot({
    serviceKey: 'telegram_alerts',
    serviceName: 'Telegram Alert Transport',
    status: botConfigured && dest.chatId ? 'HEALTHY' : 'DEGRADED',
    lastError: !botConfigured
      ? 'TELEGRAM_BOT_TOKEN missing'
      : !dest.chatId
        ? 'Admin Telegram destination not configured'
        : null,
    metrics: {
      botConfigured,
      destinationConfigured: Boolean(dest.chatId),
      destinationMasked: dest.masked,
    },
    supabase,
  });

  // Return authoritative merged view
  const resultMap = new Map<string, MonitoringServiceHealthRecord>(memServiceHealth);
  if (supabase) {
    try {
      const { data, error } = await supabase.from('monitoring_service_health').select('*');
      if (!error && Array.isArray(data)) {
        for (const row of data) {
          resultMap.set(row.service_key, row);
        }
      }
    } catch {
      // Keep memory snapshot
    }
  }

  const defaultKeys: Array<[string, string]> = [
    ['twelve_data', 'Twelve Data Market API'],
    ['gemini', 'Gemini AI Service'],
    ['supabase', 'Supabase Database'],
    ['market_watcher', 'Market Watcher Cron'],
    ['telegram_alerts', 'Telegram Alert Transport'],
    ['security', 'Auth & Security Guard'],
  ];
  for (const [k, name] of defaultKeys) {
    if (!resultMap.has(k)) {
      resultMap.set(k, {
        service_key: k,
        service_name: name,
        status: 'UNKNOWN',
        last_checked_at: nowIso,
        last_success_at: null,
        last_failure_at: null,
        last_error: null,
        metrics: {},
      });
    }
  }

  return Array.from(resultMap.values());
}

export async function getMonitoringDashboardSnapshot(
  supabaseInput?: SupabaseClient | any,
  marketDataHealth?: any
): Promise<{
  settings: AdminMonitoringSettings;
  services: MonitoringServiceHealthRecord[];
  activeIncidents: MonitoringIncidentRecord[];
  resolvedIncidents: MonitoringIncidentRecord[];
  outboxDeliveries: MonitoringOutboxRecord[];
}> {
  const supabase = getServiceSupabase(supabaseInput);
  const { settings } = await getAdminMonitoringSettings(supabase);
  const services = await evaluateLightweightServiceHealth(supabase, {
    runDbPing: false,
    marketDataHealth,
  });

  let activeIncidents: MonitoringIncidentRecord[] = Array.from(memIncidents.values()).filter(
    (i) => i.status !== 'RESOLVED'
  );
  let resolvedIncidents: MonitoringIncidentRecord[] = Array.from(memIncidents.values()).filter(
    (i) => i.status === 'RESOLVED'
  );
  let outboxDeliveries: MonitoringOutboxRecord[] = [...memOutbox];

  if (supabase) {
    try {
      const [activeRes, resolvedRes, outboxRes] = await Promise.all([
        supabase
          .from('monitoring_incidents')
          .select('*')
          .in('status', ['OPEN', 'ACKNOWLEDGED'])
          .order('last_seen_at', { ascending: false })
          .limit(50),
        supabase
          .from('monitoring_incidents')
          .select('*')
          .eq('status', 'RESOLVED')
          .order('resolved_at', { ascending: false })
          .limit(40),
        supabase
          .from('monitoring_notification_outbox')
          .select('*')
          .order('created_at', { ascending: false })
          .limit(40),
      ]);

      if (!activeRes.error && Array.isArray(activeRes.data)) activeIncidents = activeRes.data;
      if (!resolvedRes.error && Array.isArray(resolvedRes.data)) resolvedIncidents = resolvedRes.data;
      if (!outboxRes.error && Array.isArray(outboxRes.data)) outboxDeliveries = outboxRes.data;
    } catch {
      // Fallback cleanly to memory snapshot
    }
  }

  return {
    settings,
    services,
    activeIncidents,
    resolvedIncidents,
    outboxDeliveries,
  };
}

export async function performIncidentAdminAction(
  params: {
    incidentId: string;
    action: 'ACKNOWLEDGE' | 'RESOLVE';
    adminEmail: string;
    resolutionNote?: string;
    sendRecoveryNotification?: boolean;
  },
  supabaseInput?: SupabaseClient | any
): Promise<{ success: boolean; error?: string }> {
  const supabase = getServiceSupabase(supabaseInput);
  const nowIso = new Date().toISOString();

  if (supabase) {
    try {
      const { data: existing, error: fetchErr } = await supabase
        .from('monitoring_incidents')
        .select('*')
        .eq('id', params.incidentId)
        .maybeSingle();

      if (!fetchErr && existing) {
        if (params.action === 'ACKNOWLEDGE') {
          const { error: updErr } = await supabase
            .from('monitoring_incidents')
            .update({
              status: 'ACKNOWLEDGED',
              acknowledged_by: params.adminEmail,
              acknowledged_at: nowIso,
              updated_at: nowIso,
            })
            .eq('id', params.incidentId);
          if (updErr) return { success: false, error: sanitizeErrorMessage(updErr) };
          return { success: true };
        }

        if (params.sendRecoveryNotification) {
          await resolveMonitoringEvent({
            incidentKey: existing.incident_key,
            category: existing.category,
            service: existing.service,
            event: `${existing.title} — Marked Resolved`,
            status: params.resolutionNote || `Manually resolved by ${params.adminEmail}`,
            resolutionNote: params.resolutionNote || `Resolved by ${params.adminEmail}`,
            supabase,
          });
          return { success: true };
        }

        const { error: resErr } = await supabase
          .from('monitoring_incidents')
          .update({
            status: 'RESOLVED',
            resolved_at: nowIso,
            resolution_note: params.resolutionNote || `Resolved manually by ${params.adminEmail}`,
            updated_at: nowIso,
          })
          .eq('id', params.incidentId);
        if (resErr) return { success: false, error: sanitizeErrorMessage(resErr) };
        return { success: true };
      }

      if (fetchErr && !isMonitoringSchemaMissingError(fetchErr)) {
        return { success: false, error: sanitizeErrorMessage(fetchErr) };
      }
    } catch (err) {
      return { success: false, error: sanitizeErrorMessage(err) };
    }
  }

  for (const incident of memIncidents.values()) {
    if (incident.id === params.incidentId) {
      if (params.action === 'ACKNOWLEDGE') {
        incident.status = 'ACKNOWLEDGED';
        incident.acknowledged_by = params.adminEmail;
        incident.acknowledged_at = nowIso;
      } else {
        incident.status = 'RESOLVED';
        incident.resolved_at = nowIso;
        incident.resolution_note = params.resolutionNote || `Resolved manually by ${params.adminEmail}`;
      }
      return { success: true };
    }
  }

  return { success: false, error: 'Incident not found' };
}
