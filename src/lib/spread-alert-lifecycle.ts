import { LiveQuoteErrorType } from './market-data-gateway.js';
import {
  DEFAULT_MAX_QUOTE_AGE_MS,
  DEFAULT_MAX_FUTURE_SKEW_MS,
  formatSpreadNumber
} from './spread-units.js';

export type SpreadAlertState = 'NORMAL' | 'BLOCKED' | 'RECOVERED';
export type SpreadAlertDeliveryStatus = 'NONE' | 'PENDING' | 'SENT' | 'FAILED';

export type SpreadAlertReason =
  | 'BID_ASK_UNAVAILABLE'
  | 'SPREAD_DATA_UNAVAILABLE'
  | 'STALE_SPREAD_DATA'
  | 'MARKET_DATA_QUOTA_EXHAUSTED'
  | 'BLOCKED_HIGH_SPREAD';

export interface SpreadAlertLifecycleRecord {
  state: SpreadAlertState;
  reason: SpreadAlertReason | null;
  blockedAt: string | null;
  lastSentAt: string | null;
  recoveredAt: string | null;
  deliveryStatus: SpreadAlertDeliveryStatus;
  version: number;
  updatedAt: string | null;
}

export interface SpreadGateAuditLike {
  status: 'DISABLED' | 'ALLOWED' | 'BLOCKED_HIGH_SPREAD' | 'SPREAD_DATA_UNAVAILABLE';
  symbol: string;
  canonicalSymbol: string;
  bid: number | null;
  ask: number | null;
  spread: number | null;
  spreadUnit: 'pips' | 'pts';
  rawSpread: number | null;
  maxAllowedSpread: number;
  usedSymbolSpecificLimit: boolean;
  timestamp: string;
  quoteTimestamp: string | null;
  watcherId: string;
  userId: string;
  reason: string;
  quoteSource: string | null;
  reasonCode?: SpreadAlertReason;
  quoteErrorType?: LiveQuoteErrorType | null;
}

export interface SpreadGateOutcomeLike {
  status: 'DISABLED' | 'ALLOWED' | 'BLOCKED_HIGH_SPREAD' | 'SPREAD_DATA_UNAVAILABLE';
  allowed: boolean;
  userMessage: string | null;
  auditRecord: SpreadGateAuditLike | null;
  reasonCode?: SpreadAlertReason;
  quoteErrorType?: LiveQuoteErrorType | null;
}

export interface SpreadAlertLifecycleResult {
  sent: boolean;
  lifecycleEvent: 'UNCHANGED' | 'BLOCKED' | 'HELD' | 'RECOVERED' | 'RESET';
  transition:
    | 'NONE'
    | 'NORMAL_TO_BLOCKED'
    | 'RECOVERED_TO_BLOCKED'
    | 'BLOCKED_TO_NORMAL'
    | 'BLOCKED_TO_RECOVERED'
    | 'RECOVERED_TO_NORMAL';
  state: SpreadAlertState;
  deliveryStatus: SpreadAlertDeliveryStatus;
  reason: SpreadAlertReason | null;
  blockedAt: string | null;
  lastSentAt: string | null;
  recoveredAt: string | null;
  version: number;
  duplicateSuppressed: boolean;
  deliveryFailed: boolean;
  recoveryRejectedReason?: string | null;
  degradedMemoryFallback?: boolean;
  message?: string | null;
}

export interface ProcessSpreadAlertLifecycleParams {
  supabase: any;
  watcher: any;
  outcome: SpreadGateOutcomeLike;
  quoteErrorType?: LiveQuoteErrorType | null;
  chatId: string | number | null | undefined;
  sendFn: (chatId: string | number, text: string) => Promise<boolean>;
  nowMs?: number;
  maxQuoteAgeMs?: number;
  pendingLeaseMs?: number;
  allowRecoveryMessage?: boolean;
}

const DEFAULT_PENDING_LEASE_MS = 60 * 1000;

const SPREAD_ALERT_SELECT_COLUMNS = [
  'id',
  'spread_alert_state',
  'spread_alert_reason',
  'spread_alert_blocked_at',
  'spread_alert_last_sent_at',
  'spread_alert_recovered_at',
  'spread_alert_delivery_status',
  'spread_alert_version',
  'spread_alert_updated_at'
].join(', ');

const fallbackMemoryLifecycleMap: Map<string, SpreadAlertLifecycleRecord> =
  (globalThis as any).__gaksSpreadAlertFallbackMap || new Map<string, SpreadAlertLifecycleRecord>();
(globalThis as any).__gaksSpreadAlertFallbackMap = fallbackMemoryLifecycleMap;

const loggedSchemaMissingWarnings = new Set<string>();

export function isMissingSpreadAlertSchemaError(err: any): boolean {
  if (!err) return false;
  const code = String(err.code || '');
  const msg = String(err.message || err.details || '');
  return (
    code === '42703' ||
    code === 'PGRST204' ||
    msg.includes('spread_alert_')
  );
}

export function normalizeSpreadAlertState(raw: unknown): SpreadAlertState {
  const val = String(raw || '').toUpperCase().trim();
  if (val === 'BLOCKED') return 'BLOCKED';
  if (val === 'RECOVERED') return 'RECOVERED';
  return 'NORMAL';
}

export function normalizeSpreadAlertDeliveryStatus(raw: unknown): SpreadAlertDeliveryStatus {
  const val = String(raw || '').toUpperCase().trim();
  if (val === 'PENDING') return 'PENDING';
  if (val === 'SENT') return 'SENT';
  if (val === 'FAILED') return 'FAILED';
  return 'NONE';
}

export function normalizeSpreadAlertReason(raw: unknown): SpreadAlertReason | null {
  const val = String(raw || '').toUpperCase().trim();
  if (
    val === 'BID_ASK_UNAVAILABLE' ||
    val === 'SPREAD_DATA_UNAVAILABLE' ||
    val === 'STALE_SPREAD_DATA' ||
    val === 'MARKET_DATA_QUOTA_EXHAUSTED' ||
    val === 'BLOCKED_HIGH_SPREAD'
  ) {
    return val;
  }
  return null;
}

export function readSpreadAlertStateFromRow(row: any): SpreadAlertLifecycleRecord {
  return {
    state: normalizeSpreadAlertState(row?.spread_alert_state),
    reason: normalizeSpreadAlertReason(row?.spread_alert_reason),
    blockedAt: row?.spread_alert_blocked_at ? String(row.spread_alert_blocked_at) : null,
    lastSentAt: row?.spread_alert_last_sent_at ? String(row.spread_alert_last_sent_at) : null,
    recoveredAt: row?.spread_alert_recovered_at ? String(row.spread_alert_recovered_at) : null,
    deliveryStatus: normalizeSpreadAlertDeliveryStatus(row?.spread_alert_delivery_status),
    version:
      typeof row?.spread_alert_version === 'number' && Number.isFinite(row.spread_alert_version) && row.spread_alert_version >= 0
        ? Math.trunc(row.spread_alert_version)
        : 0,
    updatedAt: row?.spread_alert_updated_at ? String(row.spread_alert_updated_at) : null
  };
}

export function applyLifecycleRecordToWatcherRow(
  watcher: any,
  record: SpreadAlertLifecycleRecord
): void {
  if (!watcher || typeof watcher !== 'object') return;
  watcher.spread_alert_state = record.state;
  watcher.spread_alert_reason = record.reason;
  watcher.spread_alert_blocked_at = record.blockedAt;
  watcher.spread_alert_last_sent_at = record.lastSentAt;
  watcher.spread_alert_recovered_at = record.recoveredAt;
  watcher.spread_alert_delivery_status = record.deliveryStatus;
  watcher.spread_alert_version = record.version;
  watcher.spread_alert_updated_at = record.updatedAt;
}

/**
 * Returns true if the watcher is currently in a spread-blocked state (or has an
 * unfinished/failed recovery delivery) and should proactively verify spread health
 * on scheduled 5-minute scans.
 */
export function needsSpreadRecoveryProbe(watcher: any): boolean {
  if (!watcher) return false;
  const state = normalizeSpreadAlertState(watcher.spread_alert_state);
  const delivery = normalizeSpreadAlertDeliveryStatus(watcher.spread_alert_delivery_status);
  if (state === 'BLOCKED') return true;
  if (state === 'RECOVERED' && delivery !== 'SENT') return true;
  return false;
}

/**
 * Maps provider/calculation failure types deterministically onto persistent alert reasons.
 */
export function classifySpreadAlertReason(
  outcome: Pick<SpreadGateOutcomeLike, 'status' | 'reasonCode' | 'quoteErrorType' | 'auditRecord'>,
  explicitErrorType?: LiveQuoteErrorType | 'UNSUPPORTED_INSTRUMENT' | null
): SpreadAlertReason {
  if (outcome.status === 'BLOCKED_HIGH_SPREAD') {
    return 'BLOCKED_HIGH_SPREAD';
  }
  if (outcome.reasonCode) {
    return outcome.reasonCode;
  }

  const errType = explicitErrorType || outcome.quoteErrorType || outcome.auditRecord?.quoteErrorType || null;
  if (errType === 'QUOTA_EXHAUSTED' || errType === 'RATE_LIMITED') {
    return 'MARKET_DATA_QUOTA_EXHAUSTED';
  }
  if (errType === 'STALE_QUOTE') {
    return 'STALE_SPREAD_DATA';
  }
  if (errType === 'BID_ASK_UNAVAILABLE' || errType === 'INVALID_QUOTE') {
    return 'BID_ASK_UNAVAILABLE';
  }

  const auditReason = String(outcome.auditRecord?.reason || '').toLowerCase();
  if (auditReason.includes('quota') || auditReason.includes('rate limit')) {
    return 'MARKET_DATA_QUOTA_EXHAUSTED';
  }
  if (auditReason.includes('stale')) {
    return 'STALE_SPREAD_DATA';
  }
  if (auditReason.includes('bid/ask') || auditReason.includes('bid > 0') || auditReason.includes('missing live bid')) {
    return 'BID_ASK_UNAVAILABLE';
  }
  return 'SPREAD_DATA_UNAVAILABLE';
}

/**
 * Strict recovery verification guard.
 * Ensures trading and alerts ONLY recover when genuinely valid, fresh, live bid/ask data
 * has returned (bid > 0, ask > 0, ask > bid, verified fresh timestamp, non-candle source).
 */
export function hasVerifiedLiveQuoteForRecovery(
  outcome: SpreadGateOutcomeLike,
  nowMs: number = Date.now(),
  maxQuoteAgeMs: number = DEFAULT_MAX_QUOTE_AGE_MS
): { verified: boolean; reason: string | null } {
  if (outcome.status !== 'ALLOWED' || !outcome.allowed) {
    return { verified: false, reason: `Gate status is ${outcome.status} (allowed=${outcome.allowed}).` };
  }

  const audit = outcome.auditRecord;
  if (!audit || audit.status !== 'ALLOWED') {
    return { verified: false, reason: 'Missing authoritative ALLOWED spread audit record.' };
  }

  const sourceLower = String(audit.quoteSource || '').toLowerCase();
  if (!sourceLower || sourceLower.includes('candle') || sourceLower.includes('ohlc')) {
    return { verified: false, reason: 'Quote source is missing or derived from candle/OHLC fallback.' };
  }

  if (
    audit.bid === null ||
    audit.ask === null ||
    !Number.isFinite(audit.bid) ||
    !Number.isFinite(audit.ask) ||
    audit.bid <= 0 ||
    audit.ask <= 0 ||
    audit.ask <= audit.bid
  ) {
    return { verified: false, reason: 'Live quote failed positive bid/ask ordering (bid > 0, ask > 0, ask > bid).' };
  }

  if (
    audit.rawSpread === null ||
    !Number.isFinite(audit.rawSpread) ||
    audit.rawSpread <= 0 ||
    audit.spread === null ||
    !Number.isFinite(audit.spread) ||
    audit.spread < 0
  ) {
    return { verified: false, reason: 'Computed live spread value is invalid.' };
  }

  if (!audit.quoteTimestamp) {
    return { verified: false, reason: 'Quote timestamp is missing.' };
  }

  const quoteTsMs = Date.parse(audit.quoteTimestamp);
  if (!Number.isFinite(quoteTsMs) || quoteTsMs <= 0) {
    return { verified: false, reason: 'Quote timestamp is invalid.' };
  }

  const ageMs = nowMs - quoteTsMs;
  if (ageMs < -DEFAULT_MAX_FUTURE_SKEW_MS) {
    return { verified: false, reason: 'Quote timestamp is future-dated.' };
  }
  if (ageMs > maxQuoteAgeMs) {
    return {
      verified: false,
      reason: `Quote timestamp is stale (${Math.round(ageMs / 1000)}s > ${Math.round(maxQuoteAgeMs / 1000)}s).`
    };
  }

  return { verified: true, reason: null };
}

export function buildSpreadPauseAlertMessage(
  outcome: SpreadGateOutcomeLike,
  reasonCode: SpreadAlertReason
): string {
  const symbol = outcome.auditRecord?.canonicalSymbol || outcome.auditRecord?.symbol || '';
  const prefix = symbol ? `${symbol}: ` : '';

  if (reasonCode === 'BLOCKED_HIGH_SPREAD' && outcome.userMessage) {
    return symbol ? `${symbol} — ${outcome.userMessage}` : outcome.userMessage;
  }

  if (reasonCode === 'STALE_SPREAD_DATA') {
    return `Trade paused (${symbol || 'Market'}): Live spread data is stale. Continuing market monitoring.`;
  }

  if (reasonCode === 'MARKET_DATA_QUOTA_EXHAUSTED') {
    return `Trade paused (${symbol || 'Market'}): Market data provider quota temporarily exhausted. Continuing market monitoring.`;
  }

  if (reasonCode === 'BID_ASK_UNAVAILABLE') {
    return `${prefix}Trade paused: Live spread data is temporarily unavailable. Continuing market monitoring.`;
  }

  if (outcome.userMessage) {
    return symbol ? `${symbol} — ${outcome.userMessage}` : outcome.userMessage;
  }

  return `${prefix}Trade paused: Live spread data is temporarily unavailable. Continuing market monitoring.`;
}

export function buildSpreadRecoveryAlertMessage(
  outcome: SpreadGateOutcomeLike,
  previousReason: SpreadAlertReason | null
): string {
  const audit = outcome.auditRecord;
  const symbol = audit?.canonicalSymbol || audit?.symbol || 'Market';
  const spreadText =
    audit && audit.spread !== null
      ? `${formatSpreadNumber(audit.spread)} ${audit.spreadUnit}`
      : 'within limit';
  const limitUnit = audit?.spreadUnit === 'pts' ? 'pt' : 'pip';
  const limitText =
    audit && Number.isFinite(audit.maxAllowedSpread)
      ? `${formatSpreadNumber(audit.maxAllowedSpread)}-${limitUnit}`
      : 'configured';

  if (previousReason === 'BLOCKED_HIGH_SPREAD') {
    return `Spread normalized (${symbol}): Live spread (${spreadText}) is back within your ${limitText} limit. Trading monitoring resumed.`;
  }

  return `Spread data recovered (${symbol}): Valid live bid/ask spread (${spreadText}) is back online. Trading resumed under High Spread Protection.`;
}

async function safeSendTelegram(
  sendFn: (chatId: string | number, text: string) => Promise<boolean>,
  chatId: string | number | null | undefined,
  message: string
): Promise<boolean> {
  if (!chatId || !message) return false;
  try {
    const res = await sendFn(chatId, message);
    return res === true;
  } catch (err: any) {
    console.error('[SpreadAlertLifecycle] Telegram delivery error:', err?.message || 'Send failure');
    return false;
  }
}

async function loadCurrentLifecycleRecord(
  supabase: any,
  watcher: any
): Promise<{ record: SpreadAlertLifecycleRecord; schemaMissing: boolean }> {
  const localFallback = readSpreadAlertStateFromRow(watcher);
  if (!supabase || !watcher?.id) {
    return { record: localFallback, schemaMissing: true };
  }

  try {
    const { data, error } = await supabase
      .from('watchers')
      .select(SPREAD_ALERT_SELECT_COLUMNS)
      .eq('id', watcher.id)
      .maybeSingle();

    if (error) {
      if (isMissingSpreadAlertSchemaError(error)) {
        if (!loggedSchemaMissingWarnings.has('missing_cols')) {
          loggedSchemaMissingWarnings.add('missing_cols');
          console.warn(
            '[SpreadAlertLifecycle] Missing spread_alert_* columns on public.watchers; apply supabase/migration_spread_alert_lifecycle.sql for persistent multi-worker state.'
          );
        }
        return {
          record: fallbackMemoryLifecycleMap.get(String(watcher.id)) || localFallback,
          schemaMissing: true
        };
      }
      return { record: localFallback, schemaMissing: false };
    }

    if (!data) {
      return { record: localFallback, schemaMissing: false };
    }

    return { record: readSpreadAlertStateFromRow(data), schemaMissing: false };
  } catch {
    return { record: localFallback, schemaMissing: false };
  }
}

async function atomicCasUpdateWatcherLifecycle(params: {
  supabase: any;
  watcherId: string;
  expectedVersion: number;
  expectedState?: SpreadAlertState;
  patch: {
    spread_alert_state: SpreadAlertState;
    spread_alert_reason: SpreadAlertReason | null;
    spread_alert_blocked_at: string | null;
    spread_alert_last_sent_at: string | null;
    spread_alert_recovered_at: string | null;
    spread_alert_delivery_status: SpreadAlertDeliveryStatus;
    spread_alert_version: number;
    spread_alert_updated_at: string;
  };
}): Promise<{ won: boolean; row: SpreadAlertLifecycleRecord | null; schemaMissing: boolean }> {
  if (!params.supabase || !params.watcherId) {
    return { won: false, row: null, schemaMissing: true };
  }

  try {
    let query = params.supabase
      .from('watchers')
      .update(params.patch)
      .eq('id', params.watcherId)
      .eq('spread_alert_version', params.expectedVersion);

    if (params.expectedState) {
      query = query.eq('spread_alert_state', params.expectedState);
    }

    const { data, error } = await query.select(SPREAD_ALERT_SELECT_COLUMNS);

    if (error) {
      if (isMissingSpreadAlertSchemaError(error)) {
        return { won: false, row: null, schemaMissing: true };
      }
      return { won: false, row: null, schemaMissing: false };
    }

    const rows = Array.isArray(data) ? data : (data ? [data] : []);
    if (rows.length === 0) {
      return { won: false, row: null, schemaMissing: false };
    }

    return { won: true, row: readSpreadAlertStateFromRow(rows[0]), schemaMissing: false };
  } catch {
    return { won: false, row: null, schemaMissing: false };
  }
}

function isStalePendingLease(record: SpreadAlertLifecycleRecord, nowMs: number, pendingLeaseMs: number): boolean {
  if (record.deliveryStatus !== 'PENDING') return false;
  if (!record.updatedAt) return true;
  const updatedMs = Date.parse(record.updatedAt);
  if (!Number.isFinite(updatedMs)) return true;
  return nowMs - updatedMs >= pendingLeaseMs;
}

/**
 * Persistent, atomic spread-alert notification state machine per watcher.
 *
 * - NORMAL -> BLOCKED on first spread failure (sends 1 Telegram alert).
 * - While BLOCKED: suppresses duplicate Telegram alerts on subsequent cron scans;
 *   tracks distinct alert reasons without spamming every 5 minutes.
 * - BLOCKED -> RECOVERED -> NORMAL ONLY after strict live quote recovery verification
 *   (bid > 0, ask > 0, ask > bid, fresh quote timestamp, non-candle source),
 *   sending 1 recovery notification and recording recovery timestamp.
 * - Atomic optimistic-concurrency CAS via `spread_alert_version` guarantees concurrent
 *   cron workers cannot emit duplicate transition notifications.
 * - If Telegram delivery returns false or throws, marks `deliveryStatus = 'FAILED'`
 *   without updating `lastSentAt`, allowing retry instead of false completion.
 */
export async function processSpreadAlertLifecycle(
  params: ProcessSpreadAlertLifecycleParams
): Promise<SpreadAlertLifecycleResult> {
  const watcherId = String(params.watcher?.id || '');
  const nowMs =
    typeof params.nowMs === 'number' && Number.isFinite(params.nowMs) ? params.nowMs : Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const maxQuoteAgeMs =
    typeof params.maxQuoteAgeMs === 'number' && Number.isFinite(params.maxQuoteAgeMs) && params.maxQuoteAgeMs > 0
      ? params.maxQuoteAgeMs
      : DEFAULT_MAX_QUOTE_AGE_MS;
  const pendingLeaseMs =
    typeof params.pendingLeaseMs === 'number' && Number.isFinite(params.pendingLeaseMs) && params.pendingLeaseMs > 0
      ? params.pendingLeaseMs
      : DEFAULT_PENDING_LEASE_MS;

  const { record: current, schemaMissing } = await loadCurrentLifecycleRecord(params.supabase, params.watcher);

  // Degraded in-memory fallback ONLY if database migration hasn't been executed yet
  if (schemaMissing && watcherId) {
    return await processDegradedFallbackLifecycle(watcherId, current, params, nowMs, nowIso, maxQuoteAgeMs);
  }

  // 1. Feature disabled -> silently reset if previously blocked/recovered
  if (params.outcome.status === 'DISABLED') {
    if (current.state === 'NORMAL') {
      return {
        sent: false,
        lifecycleEvent: 'UNCHANGED',
        transition: 'NONE',
        state: current.state,
        deliveryStatus: current.deliveryStatus,
        reason: current.reason,
        blockedAt: current.blockedAt,
        lastSentAt: current.lastSentAt,
        recoveredAt: current.recoveredAt,
        version: current.version,
        duplicateSuppressed: false,
        deliveryFailed: false
      };
    }

    const resetPatch = {
      spread_alert_state: 'NORMAL' as SpreadAlertState,
      spread_alert_reason: null,
      spread_alert_blocked_at: current.blockedAt,
      spread_alert_last_sent_at: current.lastSentAt,
      spread_alert_recovered_at: current.recoveredAt,
      spread_alert_delivery_status: 'NONE' as SpreadAlertDeliveryStatus,
      spread_alert_version: current.version + 1,
      spread_alert_updated_at: nowIso
    };
    const cas = await atomicCasUpdateWatcherLifecycle({
      supabase: params.supabase,
      watcherId,
      expectedVersion: current.version,
      expectedState: current.state,
      patch: resetPatch
    });
    const finalRec = cas.row || readSpreadAlertStateFromRow(resetPatch);
    applyLifecycleRecordToWatcherRow(params.watcher, finalRec);
    return {
      sent: false,
      lifecycleEvent: 'RESET',
      transition: 'NONE',
      state: finalRec.state,
      deliveryStatus: finalRec.deliveryStatus,
      reason: finalRec.reason,
      blockedAt: finalRec.blockedAt,
      lastSentAt: finalRec.lastSentAt,
      recoveredAt: finalRec.recoveredAt,
      version: finalRec.version,
      duplicateSuppressed: false,
      deliveryFailed: false
    };
  }

  // 2. Weekend/exchange closed quote check -> hold existing state untouched, never emit pause/recovery spam
  const quoteErr = params.quoteErrorType || params.outcome.quoteErrorType || params.outcome.auditRecord?.quoteErrorType;
  if (params.outcome.status === 'SPREAD_DATA_UNAVAILABLE' && quoteErr === 'MARKET_CLOSED') {
    return {
      sent: false,
      lifecycleEvent: 'HELD',
      transition: 'NONE',
      state: current.state,
      deliveryStatus: current.deliveryStatus,
      reason: current.reason,
      blockedAt: current.blockedAt,
      lastSentAt: current.lastSentAt,
      recoveredAt: current.recoveredAt,
      version: current.version,
      duplicateSuppressed: false,
      deliveryFailed: false
    };
  }

  // 3. BLOCKED / SPREAD FAILURE PATH
  if (!params.outcome.allowed) {
    const newReason = classifySpreadAlertReason(params.outcome, params.quoteErrorType);
    const shouldTransitionIntoBlocked =
      current.state === 'NORMAL' ||
      (current.state === 'RECOVERED' && current.deliveryStatus !== 'PENDING');

    const isRetryAfterDeliveryFailure =
      current.state === 'BLOCKED' &&
      (current.deliveryStatus === 'FAILED' ||
        current.deliveryStatus === 'NONE' ||
        isStalePendingLease(current, nowMs, pendingLeaseMs));

    if (shouldTransitionIntoBlocked || isRetryAfterDeliveryFailure) {
      const blockedAt = current.state === 'BLOCKED' && current.blockedAt ? current.blockedAt : nowIso;
      const claimVersion = current.version + 1;
      const claimPatch = {
        spread_alert_state: 'BLOCKED' as SpreadAlertState,
        spread_alert_reason: newReason,
        spread_alert_blocked_at: blockedAt,
        spread_alert_last_sent_at: current.lastSentAt,
        spread_alert_recovered_at: current.recoveredAt,
        spread_alert_delivery_status: 'PENDING' as SpreadAlertDeliveryStatus,
        spread_alert_version: claimVersion,
        spread_alert_updated_at: nowIso
      };

      const claimCas = await atomicCasUpdateWatcherLifecycle({
        supabase: params.supabase,
        watcherId,
        expectedVersion: current.version,
        expectedState: current.state,
        patch: claimPatch
      });

      if (!claimCas.won) {
        return {
          sent: false,
          lifecycleEvent: 'HELD',
          transition: 'NONE',
          state: 'BLOCKED',
          deliveryStatus: current.deliveryStatus,
          reason: newReason,
          blockedAt,
          lastSentAt: current.lastSentAt,
          recoveredAt: current.recoveredAt,
          version: current.version,
          duplicateSuppressed: true,
          deliveryFailed: false
        };
      }

      const pauseMsg = buildSpreadPauseAlertMessage(params.outcome, newReason);
      const delivered = await safeSendTelegram(params.sendFn, params.chatId, pauseMsg);

      const finalizeVersion = claimVersion + 1;
      const finalizePatch = {
        spread_alert_state: 'BLOCKED' as SpreadAlertState,
        spread_alert_reason: newReason,
        spread_alert_blocked_at: blockedAt,
        spread_alert_last_sent_at: delivered ? nowIso : current.lastSentAt,
        spread_alert_recovered_at: current.recoveredAt,
        spread_alert_delivery_status: (delivered ? 'SENT' : 'FAILED') as SpreadAlertDeliveryStatus,
        spread_alert_version: finalizeVersion,
        spread_alert_updated_at: nowIso
      };

      await atomicCasUpdateWatcherLifecycle({
        supabase: params.supabase,
        watcherId,
        expectedVersion: claimVersion,
        expectedState: 'BLOCKED',
        patch: finalizePatch
      });

      const finalRec = readSpreadAlertStateFromRow(finalizePatch);
      applyLifecycleRecordToWatcherRow(params.watcher, finalRec);

      const transition: SpreadAlertLifecycleResult['transition'] =
        current.state === 'RECOVERED'
          ? 'RECOVERED_TO_BLOCKED'
          : current.state === 'NORMAL'
            ? 'NORMAL_TO_BLOCKED'
            : 'NONE';

      return {
        sent: delivered,
        lifecycleEvent: 'BLOCKED',
        transition,
        state: 'BLOCKED',
        deliveryStatus: finalRec.deliveryStatus,
        reason: newReason,
        blockedAt,
        lastSentAt: finalRec.lastSentAt,
        recoveredAt: finalRec.recoveredAt,
        version: finalizeVersion,
        duplicateSuppressed: false,
        deliveryFailed: !delivered,
        message: pauseMsg
      };
    }

    // Already BLOCKED with SENT (or active non-expired PENDING lease by concurrent worker):
    // Never resend duplicate pause notifications!
    if (current.deliveryStatus === 'SENT' && current.reason !== newReason) {
      // Update tracked reason intelligently in DB without flooding Telegram every 5 minutes
      const reasonPatch = {
        spread_alert_state: 'BLOCKED' as SpreadAlertState,
        spread_alert_reason: newReason,
        spread_alert_blocked_at: current.blockedAt || nowIso,
        spread_alert_last_sent_at: current.lastSentAt,
        spread_alert_recovered_at: current.recoveredAt,
        spread_alert_delivery_status: 'SENT' as SpreadAlertDeliveryStatus,
        spread_alert_version: current.version + 1,
        spread_alert_updated_at: nowIso
      };
      const reasonCas = await atomicCasUpdateWatcherLifecycle({
        supabase: params.supabase,
        watcherId,
        expectedVersion: current.version,
        expectedState: 'BLOCKED',
        patch: reasonPatch
      });
      if (reasonCas.won && reasonCas.row) {
        applyLifecycleRecordToWatcherRow(params.watcher, reasonCas.row);
        return {
          sent: false,
          lifecycleEvent: 'HELD',
          transition: 'NONE',
          state: 'BLOCKED',
          deliveryStatus: 'SENT',
          reason: newReason,
          blockedAt: reasonCas.row.blockedAt,
          lastSentAt: reasonCas.row.lastSentAt,
          recoveredAt: reasonCas.row.recoveredAt,
          version: reasonCas.row.version,
          duplicateSuppressed: true,
          deliveryFailed: false
        };
      }
    }

    return {
      sent: false,
      lifecycleEvent: 'HELD',
      transition: 'NONE',
      state: current.state,
      deliveryStatus: current.deliveryStatus,
      reason: current.reason,
      blockedAt: current.blockedAt,
      lastSentAt: current.lastSentAt,
      recoveredAt: current.recoveredAt,
      version: current.version,
      duplicateSuppressed: true,
      deliveryFailed: false
    };
  }

  // 4. ALLOWED / RECOVERY PATH
  if (current.state === 'NORMAL') {
    return {
      sent: false,
      lifecycleEvent: 'UNCHANGED',
      transition: 'NONE',
      state: 'NORMAL',
      deliveryStatus: current.deliveryStatus,
      reason: null,
      blockedAt: current.blockedAt,
      lastSentAt: current.lastSentAt,
      recoveredAt: current.recoveredAt,
      version: current.version,
      duplicateSuppressed: false,
      deliveryFailed: false
    };
  }

  // If recovery notification was already delivered cleanly while state stayed RECOVERED, settle silently to NORMAL
  if (current.state === 'RECOVERED' && (current.deliveryStatus === 'SENT' || current.deliveryStatus === 'NONE')) {
    const settlePatch = {
      spread_alert_state: 'NORMAL' as SpreadAlertState,
      spread_alert_reason: null,
      spread_alert_blocked_at: current.blockedAt,
      spread_alert_last_sent_at: current.lastSentAt,
      spread_alert_recovered_at: current.recoveredAt || nowIso,
      spread_alert_delivery_status: current.deliveryStatus,
      spread_alert_version: current.version + 1,
      spread_alert_updated_at: nowIso
    };
    const settleCas = await atomicCasUpdateWatcherLifecycle({
      supabase: params.supabase,
      watcherId,
      expectedVersion: current.version,
      expectedState: 'RECOVERED',
      patch: settlePatch
    });
    const settled = settleCas.row || readSpreadAlertStateFromRow(settlePatch);
    applyLifecycleRecordToWatcherRow(params.watcher, settled);
    return {
      sent: false,
      lifecycleEvent: 'UNCHANGED',
      transition: 'RECOVERED_TO_NORMAL',
      state: 'NORMAL',
      deliveryStatus: settled.deliveryStatus,
      reason: null,
      blockedAt: settled.blockedAt,
      lastSentAt: settled.lastSentAt,
      recoveredAt: settled.recoveredAt,
      version: settled.version,
      duplicateSuppressed: true,
      deliveryFailed: false
    };
  }

  // Active recovery candidate: either BLOCKED -> RECOVERED -> NORMAL, or RECOVERED retry after FAILED delivery
  const isRecoveryRetry =
    current.state === 'RECOVERED' &&
    (current.deliveryStatus === 'FAILED' || isStalePendingLease(current, nowMs, pendingLeaseMs));
  const canAttemptRecovery = current.state === 'BLOCKED' || isRecoveryRetry;

  if (!canAttemptRecovery) {
    return {
      sent: false,
      lifecycleEvent: 'HELD',
      transition: 'NONE',
      state: current.state,
      deliveryStatus: current.deliveryStatus,
      reason: current.reason,
      blockedAt: current.blockedAt,
      lastSentAt: current.lastSentAt,
      recoveredAt: current.recoveredAt,
      version: current.version,
      duplicateSuppressed: true,
      deliveryFailed: false
    };
  }

  // Concurrent check: if another worker is actively sending recovery right now
  if (current.state === 'RECOVERED' && current.deliveryStatus === 'PENDING' && !isStalePendingLease(current, nowMs, pendingLeaseMs)) {
    return {
      sent: false,
      lifecycleEvent: 'HELD',
      transition: 'NONE',
      state: 'RECOVERED',
      deliveryStatus: 'PENDING',
      reason: current.reason,
      blockedAt: current.blockedAt,
      lastSentAt: current.lastSentAt,
      recoveredAt: current.recoveredAt,
      version: current.version,
      duplicateSuppressed: true,
      deliveryFailed: false
    };
  }

  // STRICT RECOVERY VERIFICATION GUARD:
  // Never recover on partial HTTP 200s, candle fallbacks, stale timestamps, or invalid/crossed bid/ask!
  const verification = hasVerifiedLiveQuoteForRecovery(params.outcome, nowMs, maxQuoteAgeMs);
  if (!verification.verified) {
    return {
      sent: false,
      lifecycleEvent: 'HELD',
      transition: 'NONE',
      state: current.state,
      deliveryStatus: current.deliveryStatus,
      reason: current.reason,
      blockedAt: current.blockedAt,
      lastSentAt: current.lastSentAt,
      recoveredAt: current.recoveredAt,
      version: current.version,
      duplicateSuppressed: false,
      deliveryFailed: false,
      recoveryRejectedReason: verification.reason
    };
  }

  const claimVersion = current.version + 1;
  const recoveredAt = current.state === 'RECOVERED' && current.recoveredAt ? current.recoveredAt : nowIso;
  const claimRecoveryPatch = {
    spread_alert_state: 'RECOVERED' as SpreadAlertState,
    spread_alert_reason: current.reason,
    spread_alert_blocked_at: current.blockedAt,
    spread_alert_last_sent_at: current.lastSentAt,
    spread_alert_recovered_at: recoveredAt,
    spread_alert_delivery_status: 'PENDING' as SpreadAlertDeliveryStatus,
    spread_alert_version: claimVersion,
    spread_alert_updated_at: nowIso
  };

  const recoveryCas = await atomicCasUpdateWatcherLifecycle({
    supabase: params.supabase,
    watcherId,
    expectedVersion: current.version,
    expectedState: current.state,
    patch: claimRecoveryPatch
  });

  if (!recoveryCas.won) {
    return {
      sent: false,
      lifecycleEvent: 'HELD',
      transition: 'NONE',
      state: current.state,
      deliveryStatus: current.deliveryStatus,
      reason: current.reason,
      blockedAt: current.blockedAt,
      lastSentAt: current.lastSentAt,
      recoveredAt: current.recoveredAt,
      version: current.version,
      duplicateSuppressed: true,
      deliveryFailed: false
    };
  }

  const shouldSendRecovery = params.allowRecoveryMessage !== false;
  const recoveryMsg = buildSpreadRecoveryAlertMessage(params.outcome, current.reason);
  const delivered = shouldSendRecovery
    ? await safeSendTelegram(params.sendFn, params.chatId, recoveryMsg)
    : true;

  const finalizeVersion = claimVersion + 1;
  if (delivered) {
    const normalizePatch = {
      spread_alert_state: 'NORMAL' as SpreadAlertState,
      spread_alert_reason: null,
      spread_alert_blocked_at: current.blockedAt,
      spread_alert_last_sent_at: shouldSendRecovery ? nowIso : current.lastSentAt,
      spread_alert_recovered_at: recoveredAt,
      spread_alert_delivery_status: (shouldSendRecovery ? 'SENT' : current.deliveryStatus) as SpreadAlertDeliveryStatus,
      spread_alert_version: finalizeVersion,
      spread_alert_updated_at: nowIso
    };
    await atomicCasUpdateWatcherLifecycle({
      supabase: params.supabase,
      watcherId,
      expectedVersion: claimVersion,
      expectedState: 'RECOVERED',
      patch: normalizePatch
    });
    const finalRec = readSpreadAlertStateFromRow(normalizePatch);
    applyLifecycleRecordToWatcherRow(params.watcher, finalRec);

    return {
      sent: shouldSendRecovery,
      lifecycleEvent: 'RECOVERED',
      transition: 'BLOCKED_TO_NORMAL',
      state: 'NORMAL',
      deliveryStatus: finalRec.deliveryStatus,
      reason: null,
      blockedAt: finalRec.blockedAt,
      lastSentAt: finalRec.lastSentAt,
      recoveredAt,
      version: finalizeVersion,
      duplicateSuppressed: false,
      deliveryFailed: false,
      message: shouldSendRecovery ? recoveryMsg : null
    };
  }

  // Delivery failed: keep RECOVERED + FAILED without updating last_sent_at so recovery notice retries on next healthy scan
  const failedRecoveryPatch = {
    spread_alert_state: 'RECOVERED' as SpreadAlertState,
    spread_alert_reason: current.reason,
    spread_alert_blocked_at: current.blockedAt,
    spread_alert_last_sent_at: current.lastSentAt,
    spread_alert_recovered_at: recoveredAt,
    spread_alert_delivery_status: 'FAILED' as SpreadAlertDeliveryStatus,
    spread_alert_version: finalizeVersion,
    spread_alert_updated_at: nowIso
  };
  await atomicCasUpdateWatcherLifecycle({
    supabase: params.supabase,
    watcherId,
    expectedVersion: claimVersion,
    expectedState: 'RECOVERED',
    patch: failedRecoveryPatch
  });
  const failedRec = readSpreadAlertStateFromRow(failedRecoveryPatch);
  applyLifecycleRecordToWatcherRow(params.watcher, failedRec);

  return {
    sent: false,
    lifecycleEvent: 'RECOVERED',
    transition: 'BLOCKED_TO_RECOVERED',
    state: 'RECOVERED',
    deliveryStatus: 'FAILED',
    reason: current.reason,
    blockedAt: current.blockedAt,
    lastSentAt: current.lastSentAt,
    recoveredAt,
    version: finalizeVersion,
    duplicateSuppressed: false,
    deliveryFailed: true,
    message: recoveryMsg
  };
}

/**
 * Fallback used strictly when `migration_spread_alert_lifecycle.sql` has not yet been applied
 * on a live database (`42703` / `PGRST204`), so single-instance runtime still suppresses alert spam.
 */
async function processDegradedFallbackLifecycle(
  watcherId: string,
  current: SpreadAlertLifecycleRecord,
  params: ProcessSpreadAlertLifecycleParams,
  nowMs: number,
  nowIso: string,
  maxQuoteAgeMs: number
): Promise<SpreadAlertLifecycleResult> {
  const rec = fallbackMemoryLifecycleMap.get(watcherId) || { ...current };

  if (params.outcome.status === 'DISABLED') {
    const next: SpreadAlertLifecycleRecord = {
      ...rec,
      state: 'NORMAL',
      reason: null,
      deliveryStatus: 'NONE',
      version: rec.version + 1,
      updatedAt: nowIso
    };
    fallbackMemoryLifecycleMap.set(watcherId, next);
    applyLifecycleRecordToWatcherRow(params.watcher, next);
    return {
      sent: false,
      lifecycleEvent: rec.state === 'NORMAL' ? 'UNCHANGED' : 'RESET',
      transition: 'NONE',
      state: 'NORMAL',
      deliveryStatus: next.deliveryStatus,
      reason: null,
      blockedAt: next.blockedAt,
      lastSentAt: next.lastSentAt,
      recoveredAt: next.recoveredAt,
      version: next.version,
      duplicateSuppressed: false,
      deliveryFailed: false,
      degradedMemoryFallback: true
    };
  }

  if (!params.outcome.allowed) {
    const newReason = classifySpreadAlertReason(params.outcome, params.quoteErrorType);
    if (rec.state === 'BLOCKED' && rec.deliveryStatus === 'SENT') {
      const next: SpreadAlertLifecycleRecord = {
        ...rec,
        reason: newReason,
        updatedAt: nowIso
      };
      fallbackMemoryLifecycleMap.set(watcherId, next);
      applyLifecycleRecordToWatcherRow(params.watcher, next);
      return {
        sent: false,
        lifecycleEvent: 'HELD',
        transition: 'NONE',
        state: 'BLOCKED',
        deliveryStatus: 'SENT',
        reason: newReason,
        blockedAt: rec.blockedAt,
        lastSentAt: rec.lastSentAt,
        recoveredAt: rec.recoveredAt,
        version: rec.version,
        duplicateSuppressed: true,
        deliveryFailed: false,
        degradedMemoryFallback: true
      };
    }

    const msg = buildSpreadPauseAlertMessage(params.outcome, newReason);
    const delivered = await safeSendTelegram(params.sendFn, params.chatId, msg);
    const blockedAt = rec.blockedAt || nowIso;
    const next: SpreadAlertLifecycleRecord = {
      state: 'BLOCKED',
      reason: newReason,
      blockedAt,
      lastSentAt: delivered ? nowIso : rec.lastSentAt,
      recoveredAt: rec.recoveredAt,
      deliveryStatus: delivered ? 'SENT' : 'FAILED',
      version: rec.version + 1,
      updatedAt: nowIso
    };
    fallbackMemoryLifecycleMap.set(watcherId, next);
    applyLifecycleRecordToWatcherRow(params.watcher, next);
    return {
      sent: delivered,
      lifecycleEvent: 'BLOCKED',
      transition: rec.state === 'NORMAL' ? 'NORMAL_TO_BLOCKED' : 'NONE',
      state: 'BLOCKED',
      deliveryStatus: next.deliveryStatus,
      reason: newReason,
      blockedAt,
      lastSentAt: next.lastSentAt,
      recoveredAt: next.recoveredAt,
      version: next.version,
      duplicateSuppressed: false,
      deliveryFailed: !delivered,
      degradedMemoryFallback: true,
      message: msg
    };
  }

  if (rec.state === 'BLOCKED' || (rec.state === 'RECOVERED' && rec.deliveryStatus === 'FAILED')) {
    const verification = hasVerifiedLiveQuoteForRecovery(params.outcome, nowMs, maxQuoteAgeMs);
    if (!verification.verified) {
      return {
        sent: false,
        lifecycleEvent: 'HELD',
        transition: 'NONE',
        state: rec.state,
        deliveryStatus: rec.deliveryStatus,
        reason: rec.reason,
        blockedAt: rec.blockedAt,
        lastSentAt: rec.lastSentAt,
        recoveredAt: rec.recoveredAt,
        version: rec.version,
        duplicateSuppressed: false,
        deliveryFailed: false,
        recoveryRejectedReason: verification.reason,
        degradedMemoryFallback: true
      };
    }

    const msg = buildSpreadRecoveryAlertMessage(params.outcome, rec.reason);
    const delivered = params.allowRecoveryMessage !== false
      ? await safeSendTelegram(params.sendFn, params.chatId, msg)
      : true;
    const recoveredAt = rec.recoveredAt || nowIso;
    const next: SpreadAlertLifecycleRecord = {
      state: delivered ? 'NORMAL' : 'RECOVERED',
      reason: delivered ? null : rec.reason,
      blockedAt: rec.blockedAt,
      lastSentAt: delivered && params.allowRecoveryMessage !== false ? nowIso : rec.lastSentAt,
      recoveredAt,
      deliveryStatus: delivered ? 'SENT' : 'FAILED',
      version: rec.version + 1,
      updatedAt: nowIso
    };
    fallbackMemoryLifecycleMap.set(watcherId, next);
    applyLifecycleRecordToWatcherRow(params.watcher, next);
    return {
      sent: delivered && params.allowRecoveryMessage !== false,
      lifecycleEvent: 'RECOVERED',
      transition: delivered ? 'BLOCKED_TO_NORMAL' : 'BLOCKED_TO_RECOVERED',
      state: next.state,
      deliveryStatus: next.deliveryStatus,
      reason: next.reason,
      blockedAt: next.blockedAt,
      lastSentAt: next.lastSentAt,
      recoveredAt,
      version: next.version,
      duplicateSuppressed: false,
      deliveryFailed: !delivered,
      degradedMemoryFallback: true,
      message: msg
    };
  }

  return {
    sent: false,
    lifecycleEvent: 'UNCHANGED',
    transition: 'NONE',
    state: 'NORMAL',
    deliveryStatus: rec.deliveryStatus,
    reason: null,
    blockedAt: rec.blockedAt,
    lastSentAt: rec.lastSentAt,
    recoveredAt: rec.recoveredAt,
    version: rec.version,
    duplicateSuppressed: false,
    deliveryFailed: false,
    degradedMemoryFallback: true
  };
}
