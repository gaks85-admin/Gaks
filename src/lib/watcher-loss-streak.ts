import {
  PropFirmSettings,
  computePropFirmResetBoundaryUtc,
  computeNextResetBoundaryUtc,
  formatTradingDayKey
} from './prop-firm-service.js';
import {
  ResolvedAccountConfig,
  resolveAuthoritativeAccountConfig
} from './account-config-resolver.js';

export type NormalizedStreakOutcome = 'WIN' | 'LOSS' | 'BREAKEVEN' | 'IGNORE';

export interface WatcherTradingDayWindow {
  resetTimezone: string;
  resetTime: string;
  resetBoundaryUtc: Date;
  nextResetBoundaryUtc: Date;
  tradingDayKey: string;
  now: Date;
}

export interface PersistedWatcherLossStreakState {
  id?: string;
  watcher_id: string;
  user_id: string;
  trading_day_key: string;
  reset_timezone: string;
  reset_time: string;
  reset_boundary_utc: string;
  next_reset_boundary_utc: string;
  consecutive_losses: number;
  lockout_active: boolean;
  lockout_reason: string | null;
  last_trade_id: string | null;
  last_trade_outcome: string | null;
  last_trade_closed_at: string | null;
  last_reset_at: string | null;
  version: number;
  created_at?: string;
  updated_at: string;
}

export interface AuthoritativeLossStreakResult {
  consecutiveLosses: number;
  lockoutActive: boolean;
  lockoutReason: string | null;
  tradingDayKey: string;
  resetTimezone: string;
  resetTime: string;
  resetBoundaryUtc: Date;
  nextResetBoundaryUtc: Date;
  resetOccurred: boolean;
  source: 'DB_PERSISTED' | 'DB_RESET_ROLLOVER' | 'DB_RECONCILED' | 'MEMORY_FALLBACK';
  state: PersistedWatcherLossStreakState;
}

export interface DailyStreakCalculationResult {
  consecutiveLosses: number;
  lastTradeId: string | null;
  lastTradeOutcome: 'WIN' | 'LOSS' | 'BREAKEVEN' | null;
  lastTradeClosedAt: string | null;
  countedTradeCountToday: number;
}

export const WATCHER_LOSS_LOCKOUT_THRESHOLD = 4;
export const WATCHER_LOSS_LOCKOUT_REASON = 'Trade rejected due to 4 consecutive losses on watcher';

// Process-wide per-watcher async mutex queues so concurrent cron scans / manual scans / trade closures
// cannot race or corrupt the watcher's consecutive-loss counter.
const watcherStreakMutexQueues: Map<string, Promise<void>> =
  (globalThis as any).__gaksWatcherStreakMutexQueues || new Map<string, Promise<void>>();
(globalThis as any).__gaksWatcherStreakMutexQueues = watcherStreakMutexQueues;

// Fallback in-memory store ONLY used when the remote `watcher_loss_streak_states` table
// does not exist yet (PGRST205 / 42P01) or when running pure unit mocks without a DB client.
const memoryWatcherStreakStates: Map<string, PersistedWatcherLossStreakState> =
  (globalThis as any).__gaksMemoryWatcherStreakStates || new Map<string, PersistedWatcherLossStreakState>();
(globalThis as any).__gaksMemoryWatcherStreakStates = memoryWatcherStreakStates;

export function clearInMemoryWatcherLossStreakTestState(): void {
  memoryWatcherStreakStates.clear();
}

async function withWatcherStreakMutex<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = watcherStreakMutexQueues.get(key) || Promise.resolve();
  let releaseCurrent!: () => void;
  const current = new Promise<void>((resolve) => {
    releaseCurrent = resolve;
  });
  const chained = previous.then(() => current, () => current);
  watcherStreakMutexQueues.set(key, chained);

  await previous.catch(() => {});
  try {
    return await fn();
  } finally {
    releaseCurrent();
    if (watcherStreakMutexQueues.get(key) === chained) {
      watcherStreakMutexQueues.delete(key);
    }
  }
}

export function isMissingWatcherLossStreakTableError(err: any): boolean {
  if (!err) return false;
  const code = String(err?.code || '').trim().toUpperCase();
  const msg = String(err?.message || err || '').toLowerCase();
  return (
    code === 'PGRST205' ||
    code === '42P01' ||
    (msg.includes('watcher_loss_streak_states') &&
      (msg.includes('does not exist') || msg.includes('schema cache') || msg.includes('could not find')))
  );
}

export function normalizeCompletedTradeOutcome(outcome?: string | null): NormalizedStreakOutcome {
  const upper = String(outcome || '').trim().toUpperCase();
  if (!upper) return 'IGNORE';

  if (
    upper === 'WIN' ||
    upper === 'BROKER_REALIZED_WIN' ||
    upper === 'TP_HIT'
  ) {
    return 'WIN';
  }

  if (
    upper === 'BREAKEVEN' ||
    upper === 'BROKER_REALIZED_BREAKEVEN'
  ) {
    return 'BREAKEVEN';
  }

  if (
    upper === 'LOSS' ||
    upper === 'STOP_LOSS' ||
    upper === 'SL_HIT' ||
    upper === 'BROKER_REALIZED_LOSS'
  ) {
    return 'LOSS';
  }

  return 'IGNORE';
}

export function resolveWatcherTradingDayWindow(params?: {
  accountConfig?: ResolvedAccountConfig | null;
  prefsRecord?: any;
  propFirmSettings?: PropFirmSettings | null;
  now?: Date;
}): WatcherTradingDayWindow {
  const now = params?.now instanceof Date && Number.isFinite(params.now.getTime())
    ? params.now
    : new Date();

  const acct = params?.accountConfig || null;
  const pf = acct?.propFirmSettings || params?.propFirmSettings || null;
  const prefs = params?.prefsRecord || null;

  let resetTimezone = 'UTC';
  let resetTime = '00:00';

  if (acct?.accountType === 'prop' || pf) {
    if (typeof pf?.daily_reset_timezone === 'string' && pf.daily_reset_timezone.trim()) {
      resetTimezone = pf.daily_reset_timezone.trim();
    }
    if (typeof pf?.daily_reset_time === 'string' && pf.daily_reset_time.trim()) {
      resetTime = pf.daily_reset_time.trim();
    }
  }

  if (acct?.accountType !== 'prop') {
    const prefTz = prefs?.daily_reset_timezone || prefs?.reset_timezone || prefs?.timezone;
    const prefResetTime = prefs?.daily_reset_time || prefs?.reset_time;
    if (typeof prefTz === 'string' && prefTz.trim()) {
      resetTimezone = prefTz.trim();
    }
    if (typeof prefResetTime === 'string' && prefResetTime.trim()) {
      resetTime = prefResetTime.trim();
    }
  }

  const resetBoundaryUtc = computePropFirmResetBoundaryUtc(resetTime, now, resetTimezone);
  const nextResetBoundaryUtc = computeNextResetBoundaryUtc(resetTime, now, resetTimezone);
  const tradingDayKey = formatTradingDayKey(resetBoundaryUtc, resetTimezone);

  return {
    resetTimezone,
    resetTime,
    resetBoundaryUtc,
    nextResetBoundaryUtc,
    tradingDayKey,
    now
  };
}

function resolveTradeTimestampMs(t: any): number {
  const raw = t?.closed_at || t?.created_at || t?.opened_at;
  if (!raw) return NaN;
  const ms = new Date(raw).getTime();
  return Number.isFinite(ms) ? ms : NaN;
}

function resolveTradeDedupKey(t: any, fallbackIndex: number): string {
  if (t?.trade_id) return `tid:${String(t.trade_id)}`;
  if (t?.id) return `id:${String(t.id)}`;
  const wid = String(t?.watcher_id || t?.watcherId || '');
  const ts = String(t?.closed_at || t?.created_at || t?.opened_at || fallbackIndex);
  return `w:${wid}:${ts}:${String(t?.outcome || '')}:${fallbackIndex}`;
}

/**
 * Computes consecutive losses strictly from completed terminal trades belonging to the current trading day.
 * Historical losses from previous trading days never carry forward into today's count.
 */
export function calculateConsecutiveLossesWithinWindow(
  trades: any[],
  options?: {
    watcherId?: string;
    userId?: string;
    resetBoundaryUtc?: Date | string;
    resetTime?: string;
    resetTimezone?: string;
    now?: Date;
    filterByTradingDay?: boolean;
  }
): DailyStreakCalculationResult {
  if (!Array.isArray(trades) || trades.length === 0) {
    return {
      consecutiveLosses: 0,
      lastTradeId: null,
      lastTradeOutcome: null,
      lastTradeClosedAt: null,
      countedTradeCountToday: 0
    };
  }

  const now = options?.now instanceof Date && Number.isFinite(options.now.getTime())
    ? options.now
    : new Date();

  const filterByTradingDay = options?.filterByTradingDay !== false;
  let boundaryMs = -Infinity;
  if (filterByTradingDay) {
    if (options?.resetBoundaryUtc instanceof Date) {
      boundaryMs = options.resetBoundaryUtc.getTime();
    } else if (typeof options?.resetBoundaryUtc === 'string') {
      const parsed = new Date(options.resetBoundaryUtc).getTime();
      boundaryMs = Number.isFinite(parsed)
        ? parsed
        : computePropFirmResetBoundaryUtc(options?.resetTime || '00:00', now, options?.resetTimezone || 'UTC').getTime();
    } else {
      boundaryMs = computePropFirmResetBoundaryUtc(
        options?.resetTime || '00:00',
        now,
        options?.resetTimezone || 'UTC'
      ).getTime();
    }
  }

  const seenKeys = new Set<string>();
  const eligible: Array<{ trade: any; normalizedOutcome: 'WIN' | 'LOSS' | 'BREAKEVEN'; tsMs: number }> = [];

  for (let i = 0; i < trades.length; i++) {
    const t = trades[i];
    if (!t || t.is_active === true) continue;

    if (options?.watcherId) {
      const tWatcherId = t.watcher_id || t.watcherId;
      if (tWatcherId !== options.watcherId) continue;
    }

    if (options?.userId && t.user_id && t.user_id !== options.userId) {
      continue;
    }

    const normalized = normalizeCompletedTradeOutcome(t.outcome);
    if (normalized === 'IGNORE') continue;

    const tsMs = resolveTradeTimestampMs(t);
    if (filterByTradingDay) {
      if (!Number.isFinite(tsMs) || tsMs < boundaryMs) {
        continue;
      }
    }

    const dedupKey = resolveTradeDedupKey(t, i);
    if (seenKeys.has(dedupKey)) continue;
    seenKeys.add(dedupKey);

    eligible.push({
      trade: t,
      normalizedOutcome: normalized,
      tsMs: Number.isFinite(tsMs) ? tsMs : 0
    });
  }

  if (eligible.length === 0) {
    return {
      consecutiveLosses: 0,
      lastTradeId: null,
      lastTradeOutcome: null,
      lastTradeClosedAt: null,
      countedTradeCountToday: 0
    };
  }

  // Sort newest-first; equal timestamps keep array order stability
  eligible.sort((a, b) => b.tsMs - a.tsMs);

  let consecutiveLosses = 0;
  for (const item of eligible) {
    if (item.normalizedOutcome === 'LOSS') {
      consecutiveLosses++;
    } else {
      break;
    }
  }

  const newest = eligible[0];
  const rawId = newest.trade.trade_id || newest.trade.id || null;
  const closedIso = newest.tsMs > 0 ? new Date(newest.tsMs).toISOString() : null;

  return {
    consecutiveLosses,
    lastTradeId: rawId ? String(rawId) : null,
    lastTradeOutcome: newest.normalizedOutcome,
    lastTradeClosedAt: closedIso,
    countedTradeCountToday: eligible.length
  };
}

async function fetchCompletedTradesForWatcherToday(
  supabase: any,
  userId: string,
  watcherId: string
): Promise<{ trades: any[]; querySucceeded: boolean }> {
  if (!supabase || typeof supabase.from !== 'function' || !userId || !watcherId) {
    return { trades: [], querySucceeded: false };
  }

  const collected: any[] = [];
  let anySucceeded = false;

  try {
    const { data, error } = await supabase
      .from('trade_learning')
      .select('*')
      .eq('user_id', userId)
      .eq('watcher_id', watcherId)
      .order('created_at', { ascending: false })
      .limit(100);

    if (!error) {
      anySucceeded = true;
      if (Array.isArray(data) && data.length > 0) {
        collected.push(...data);
      }
    }
  } catch {
    // non-fatal, fallback below
  }

  if (collected.length === 0) {
    try {
      const { data: evalData, error: evalErr } = await supabase
        .from('watcher_evaluations')
        .select('*')
        .eq('user_id', userId)
        .eq('watcher_id', watcherId)
        .order('created_at', { ascending: false })
        .limit(100);

      if (!evalErr) {
        anySucceeded = true;
        if (Array.isArray(evalData) && evalData.length > 0) {
          collected.push(...evalData);
        }
      }
    } catch {
      // ignore fallback errors
    }
  }

  return { trades: collected, querySucceeded: anySucceeded };
}

async function loadPersistedWatcherLossStreakState(
  supabase: any,
  watcherId: string,
  userId: string
): Promise<{ state: PersistedWatcherLossStreakState | null; tableMissing: boolean; error: string | null }> {
  if (!supabase || typeof supabase.from !== 'function' || !watcherId) {
    return { state: memoryWatcherStreakStates.get(watcherId) || null, tableMissing: true, error: null };
  }

  try {
    let query = supabase
      .from('watcher_loss_streak_states')
      .select('*')
      .eq('watcher_id', watcherId);

    if (userId) {
      query = query.eq('user_id', userId);
    }

    const { data, error } = await query.maybeSingle();

    if (error) {
      if (isMissingWatcherLossStreakTableError(error)) {
        return { state: memoryWatcherStreakStates.get(watcherId) || null, tableMissing: true, error: null };
      }
      return { state: null, tableMissing: false, error: error.message || String(error) };
    }

    return { state: (data as PersistedWatcherLossStreakState) || null, tableMissing: false, error: null };
  } catch (err: any) {
    if (isMissingWatcherLossStreakTableError(err)) {
      return { state: memoryWatcherStreakStates.get(watcherId) || null, tableMissing: true, error: null };
    }
    return { state: null, tableMissing: false, error: err?.message || String(err) };
  }
}

async function upsertPersistedWatcherLossStreakStateCAS(
  supabase: any,
  nextState: PersistedWatcherLossStreakState,
  expectedVersion: number | null,
  tableMissing: boolean
): Promise<{ saved: PersistedWatcherLossStreakState | null; conflict: boolean; usedMemoryFallback: boolean; error: string | null }> {
  const key = nextState.watcher_id;

  if (tableMissing || !supabase || typeof supabase.from !== 'function') {
    const current = memoryWatcherStreakStates.get(key);
    if (expectedVersion !== null && current && current.version !== expectedVersion) {
      return { saved: null, conflict: true, usedMemoryFallback: true, error: 'In-memory CAS version conflict' };
    }
    const stored: PersistedWatcherLossStreakState = {
      ...nextState,
      version: expectedVersion !== null ? expectedVersion + 1 : (current ? current.version + 1 : 1)
    };
    memoryWatcherStreakStates.set(key, stored);
    return { saved: stored, conflict: false, usedMemoryFallback: true, error: null };
  }

  try {
    if (expectedVersion === null) {
      const insertRow: PersistedWatcherLossStreakState = {
        ...nextState,
        version: 1
      };
      const { data, error } = await supabase
        .from('watcher_loss_streak_states')
        .insert(insertRow)
        .select()
        .maybeSingle();

      if (error) {
        if (error.code === '23505') {
          return { saved: null, conflict: true, usedMemoryFallback: false, error: 'Concurrent insert conflict' };
        }
        if (isMissingWatcherLossStreakTableError(error)) {
          const fallback: PersistedWatcherLossStreakState = { ...nextState, version: 1 };
          memoryWatcherStreakStates.set(key, fallback);
          return { saved: fallback, conflict: false, usedMemoryFallback: true, error: null };
        }
        return { saved: null, conflict: false, usedMemoryFallback: false, error: error.message || String(error) };
      }

      return { saved: (data as PersistedWatcherLossStreakState) || insertRow, conflict: false, usedMemoryFallback: false, error: null };
    }

    const updatedPayload: PersistedWatcherLossStreakState = {
      ...nextState,
      version: expectedVersion + 1
    };

    const { data, error } = await supabase
      .from('watcher_loss_streak_states')
      .update(updatedPayload)
      .eq('watcher_id', nextState.watcher_id)
      .eq('version', expectedVersion)
      .select()
      .maybeSingle();

    if (error) {
      if (isMissingWatcherLossStreakTableError(error)) {
        memoryWatcherStreakStates.set(key, updatedPayload);
        return { saved: updatedPayload, conflict: false, usedMemoryFallback: true, error: null };
      }
      return { saved: null, conflict: false, usedMemoryFallback: false, error: error.message || String(error) };
    }

    if (!data) {
      return { saved: null, conflict: true, usedMemoryFallback: false, error: 'CAS version conflict on watcher_loss_streak_states' };
    }

    return { saved: data as PersistedWatcherLossStreakState, conflict: false, usedMemoryFallback: false, error: null };
  } catch (err: any) {
    return { saved: null, conflict: false, usedMemoryFallback: false, error: err?.message || String(err) };
  }
}

function isPersistedStreakExpired(
  persisted: PersistedWatcherLossStreakState | null,
  window: WatcherTradingDayWindow
): boolean {
  if (!persisted) return false;
  if (persisted.trading_day_key !== window.tradingDayKey) {
    return true;
  }
  const nextResetMs = persisted.next_reset_boundary_utc
    ? new Date(persisted.next_reset_boundary_utc).getTime()
    : NaN;
  if (Number.isFinite(nextResetMs) && window.now.getTime() >= nextResetMs) {
    return true;
  }
  return false;
}

/**
 * Resolves the authoritative daily consecutive-loss count and lockout status for a watcher.
 * - Uses persisted atomic state in `watcher_loss_streak_states` + `trade_learning` within the current account trading day.
 * - Automatically resets expired streaks from prior trading days via CAS without deleting or mutating historical trades.
 * - Never resets valid losses from earlier in the SAME trading day.
 */
export async function resolveAuthoritativeWatcherLossStreak(params: {
  supabase: any;
  watcherId: string;
  userId: string;
  accountConfig?: ResolvedAccountConfig | null;
  prefsRecord?: any;
  propFirmSettings?: PropFirmSettings | null;
  now?: Date;
}): Promise<AuthoritativeLossStreakResult> {
  const { supabase, watcherId, userId } = params;
  const window = resolveWatcherTradingDayWindow({
    accountConfig: params.accountConfig,
    prefsRecord: params.prefsRecord,
    propFirmSettings: params.propFirmSettings,
    now: params.now
  });

  if (!watcherId || !userId) {
    const emptyState: PersistedWatcherLossStreakState = {
      watcher_id: watcherId || '',
      user_id: userId || '',
      trading_day_key: window.tradingDayKey,
      reset_timezone: window.resetTimezone,
      reset_time: window.resetTime,
      reset_boundary_utc: window.resetBoundaryUtc.toISOString(),
      next_reset_boundary_utc: window.nextResetBoundaryUtc.toISOString(),
      consecutive_losses: 0,
      lockout_active: false,
      lockout_reason: null,
      last_trade_id: null,
      last_trade_outcome: null,
      last_trade_closed_at: null,
      last_reset_at: window.now.toISOString(),
      version: 0,
      updated_at: window.now.toISOString()
    };
    return {
      consecutiveLosses: 0,
      lockoutActive: false,
      lockoutReason: null,
      tradingDayKey: window.tradingDayKey,
      resetTimezone: window.resetTimezone,
      resetTime: window.resetTime,
      resetBoundaryUtc: window.resetBoundaryUtc,
      nextResetBoundaryUtc: window.nextResetBoundaryUtc,
      resetOccurred: false,
      source: 'MEMORY_FALLBACK',
      state: emptyState
    };
  }

  return await withWatcherStreakMutex(watcherId, async () => {
    const maxAttempts = 4;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const [{ state: existing, tableMissing }, { trades, querySucceeded }] = await Promise.all([
        loadPersistedWatcherLossStreakState(supabase, watcherId, userId),
        fetchCompletedTradesForWatcherToday(supabase, userId, watcherId)
      ]);

      const dbToday = calculateConsecutiveLossesWithinWindow(trades, {
        watcherId,
        userId,
        resetBoundaryUtc: window.resetBoundaryUtc,
        now: window.now,
        filterByTradingDay: true
      });

      const expired = isPersistedStreakExpired(existing, window);
      let resolvedCount = 0;
      let lastTradeId: string | null = dbToday.lastTradeId;
      let lastTradeOutcome: string | null = dbToday.lastTradeOutcome;
      let lastTradeClosedAt: string | null = dbToday.lastTradeClosedAt;
      let lastResetAt: string | null = existing?.last_reset_at || null;
      let resetOccurred = false;
      let source: AuthoritativeLossStreakResult['source'] = 'DB_RECONCILED';

      if (expired) {
        // Trading day rolled over -> clear expired prior-day streak/lockout cleanly.
        resetOccurred = true;
        resolvedCount = querySucceeded ? dbToday.consecutiveLosses : 0;
        if (resolvedCount === 0 && dbToday.countedTradeCountToday === 0) {
          lastTradeId = null;
          lastTradeOutcome = null;
          lastTradeClosedAt = null;
        }
        lastResetAt = window.now.toISOString();
        source = 'DB_RESET_ROLLOVER';
      } else if (existing && existing.trading_day_key === window.tradingDayKey) {
        const persistedTs = existing.last_trade_closed_at ? new Date(existing.last_trade_closed_at).getTime() : 0;
        const dbTs = dbToday.lastTradeClosedAt ? new Date(dbToday.lastTradeClosedAt).getTime() : 0;

        const isDbFresherOrMatch =
          dbTs > persistedTs ||
          (dbTs === persistedTs && (!existing.last_trade_id || dbToday.lastTradeId === existing.last_trade_id));

        if (querySucceeded && dbToday.countedTradeCountToday > 0 && isDbFresherOrMatch) {
          resolvedCount = dbToday.consecutiveLosses;
          lastTradeId = dbToday.lastTradeId;
          lastTradeOutcome = dbToday.lastTradeOutcome;
          lastTradeClosedAt = dbToday.lastTradeClosedAt;
          source = existing.consecutive_losses === resolvedCount ? 'DB_PERSISTED' : 'DB_RECONCILED';
        } else {
          // Persisted same-day state is already up to date (or recorded a closure newer than query snapshot)
          resolvedCount = Math.max(0, Number(existing.consecutive_losses) || 0);
          lastTradeId = existing.last_trade_id;
          lastTradeOutcome = existing.last_trade_outcome;
          lastTradeClosedAt = existing.last_trade_closed_at;
          source = 'DB_PERSISTED';
        }
      } else {
        // No persisted row yet -> initialize strictly from current trading day's closed trades
        resolvedCount = querySucceeded ? dbToday.consecutiveLosses : 0;
        if (resolvedCount === 0 && !lastResetAt) {
          lastResetAt = window.now.toISOString();
        }
        source = 'DB_RECONCILED';
      }

      const lockoutActive = resolvedCount >= WATCHER_LOSS_LOCKOUT_THRESHOLD;
      const lockoutReason = lockoutActive ? WATCHER_LOSS_LOCKOUT_REASON : null;

      const needsPersist =
        !existing ||
        expired ||
        existing.trading_day_key !== window.tradingDayKey ||
        existing.consecutive_losses !== resolvedCount ||
        existing.lockout_active !== lockoutActive ||
        existing.last_trade_id !== lastTradeId;

      const nextPayload: PersistedWatcherLossStreakState = {
        watcher_id: watcherId,
        user_id: userId,
        trading_day_key: window.tradingDayKey,
        reset_timezone: window.resetTimezone,
        reset_time: window.resetTime,
        reset_boundary_utc: window.resetBoundaryUtc.toISOString(),
        next_reset_boundary_utc: window.nextResetBoundaryUtc.toISOString(),
        consecutive_losses: resolvedCount,
        lockout_active: lockoutActive,
        lockout_reason: lockoutReason,
        last_trade_id: lastTradeId,
        last_trade_outcome: lastTradeOutcome,
        last_trade_closed_at: lastTradeClosedAt,
        last_reset_at: lastResetAt,
        version: existing?.version ?? 0,
        updated_at: window.now.toISOString()
      };

      if (!needsPersist && existing) {
        return {
          consecutiveLosses: resolvedCount,
          lockoutActive,
          lockoutReason,
          tradingDayKey: window.tradingDayKey,
          resetTimezone: window.resetTimezone,
          resetTime: window.resetTime,
          resetBoundaryUtc: window.resetBoundaryUtc,
          nextResetBoundaryUtc: window.nextResetBoundaryUtc,
          resetOccurred: false,
          source: tableMissing ? 'MEMORY_FALLBACK' : source,
          state: existing
        };
      }

      const cas = await upsertPersistedWatcherLossStreakStateCAS(
        supabase,
        nextPayload,
        existing ? existing.version : null,
        tableMissing
      );

      if (cas.conflict) {
        continue;
      }

      const finalState = cas.saved || nextPayload;
      if (resetOccurred) {
        console.log(
          `[Loss-Streak Daily Reset] Watcher ID: ${watcherId} reset expired streak for trading day ${window.tradingDayKey} (${window.resetTimezone} @ ${window.resetTime}). New streak: ${resolvedCount}`
        );
      }

      return {
        consecutiveLosses: resolvedCount,
        lockoutActive,
        lockoutReason,
        tradingDayKey: window.tradingDayKey,
        resetTimezone: window.resetTimezone,
        resetTime: window.resetTime,
        resetBoundaryUtc: window.resetBoundaryUtc,
        nextResetBoundaryUtc: window.nextResetBoundaryUtc,
        resetOccurred,
        source: cas.usedMemoryFallback ? 'MEMORY_FALLBACK' : source,
        state: finalState
      };
    }

    // Extreme CAS contention fallback: return deterministic calculation from current window
    const { trades } = await fetchCompletedTradesForWatcherToday(supabase, userId, watcherId);
    const fallbackCalc = calculateConsecutiveLossesWithinWindow(trades, {
      watcherId,
      userId,
      resetBoundaryUtc: window.resetBoundaryUtc,
      now: window.now,
      filterByTradingDay: true
    });
    const lockoutActive = fallbackCalc.consecutiveLosses >= WATCHER_LOSS_LOCKOUT_THRESHOLD;
    const fallbackState: PersistedWatcherLossStreakState = {
      watcher_id: watcherId,
      user_id: userId,
      trading_day_key: window.tradingDayKey,
      reset_timezone: window.resetTimezone,
      reset_time: window.resetTime,
      reset_boundary_utc: window.resetBoundaryUtc.toISOString(),
      next_reset_boundary_utc: window.nextResetBoundaryUtc.toISOString(),
      consecutive_losses: fallbackCalc.consecutiveLosses,
      lockout_active: lockoutActive,
      lockout_reason: lockoutActive ? WATCHER_LOSS_LOCKOUT_REASON : null,
      last_trade_id: fallbackCalc.lastTradeId,
      last_trade_outcome: fallbackCalc.lastTradeOutcome,
      last_trade_closed_at: fallbackCalc.lastTradeClosedAt,
      last_reset_at: null,
      version: 0,
      updated_at: window.now.toISOString()
    };

    return {
      consecutiveLosses: fallbackCalc.consecutiveLosses,
      lockoutActive,
      lockoutReason: fallbackState.lockout_reason,
      tradingDayKey: window.tradingDayKey,
      resetTimezone: window.resetTimezone,
      resetTime: window.resetTime,
      resetBoundaryUtc: window.resetBoundaryUtc,
      nextResetBoundaryUtc: window.nextResetBoundaryUtc,
      resetOccurred: false,
      source: 'DB_RECONCILED',
      state: fallbackState
    };
  });
}

/**
 * Atomically updates a watcher's daily consecutive-loss streak when a completed trade resolves.
 * - WIN or BREAKEVEN immediately resets consecutive_losses to 0 and clears loss lockout.
 * - LOSS increments consecutive_losses within the current trading day; 4+ sets lockout_active = true.
 * - Prior-day / backfilled trades closed before the current trading day boundary do not increment today's streak.
 */
export async function recordWatcherTradeOutcomeForLossStreak(params: {
  supabase: any;
  watcherId: string;
  userId: string;
  outcome?: string | null;
  tradeId?: string | null;
  closedAt?: string | Date | null;
  accountConfig?: ResolvedAccountConfig | null;
  prefsRecord?: any;
  propFirmSettings?: PropFirmSettings | null;
  now?: Date;
}): Promise<AuthoritativeLossStreakResult | null> {
  const { supabase, watcherId, userId } = params;
  if (!watcherId || !userId) return null;

  const normalized = normalizeCompletedTradeOutcome(params.outcome);
  if (normalized === 'IGNORE') return null;

  const now = params.now instanceof Date && Number.isFinite(params.now.getTime())
    ? params.now
    : new Date();
  const closedDate = params.closedAt ? new Date(params.closedAt) : now;
  const closedAtMs = Number.isFinite(closedDate.getTime()) ? closedDate.getTime() : now.getTime();
  const closedAtIso = new Date(closedAtMs).toISOString();

  let resolvedAccountConfig = params.accountConfig || null;
  if (!resolvedAccountConfig && supabase && typeof supabase.from === 'function') {
    try {
      const cfg = await resolveAuthoritativeAccountConfig({
        userId,
        prefsRecord: params.prefsRecord,
        propFirmSettings: params.propFirmSettings,
        supabase
      });
      if (cfg && cfg.valid) {
        resolvedAccountConfig = cfg;
      }
    } catch {
      // Non-fatal fallback to default UTC 00:00 window
    }
  }

  const window = resolveWatcherTradingDayWindow({
    accountConfig: resolvedAccountConfig,
    prefsRecord: params.prefsRecord,
    propFirmSettings: params.propFirmSettings,
    now
  });

  // Never let backfilled/historical closes from prior trading days corrupt today's streak
  if (closedAtMs < window.resetBoundaryUtc.getTime()) {
    return null;
  }

  return await withWatcherStreakMutex(watcherId, async () => {
    const maxAttempts = 4;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const { state: existing, tableMissing } = await loadPersistedWatcherLossStreakState(supabase, watcherId, userId);
      const expired = isPersistedStreakExpired(existing, window);

      // Idempotent duplicate check on same trade_id within same trading day
      if (
        !expired &&
        existing &&
        existing.trading_day_key === window.tradingDayKey &&
        params.tradeId &&
        existing.last_trade_id === params.tradeId
      ) {
        return {
          consecutiveLosses: existing.consecutive_losses,
          lockoutActive: existing.lockout_active,
          lockoutReason: existing.lockout_reason,
          tradingDayKey: window.tradingDayKey,
          resetTimezone: window.resetTimezone,
          resetTime: window.resetTime,
          resetBoundaryUtc: window.resetBoundaryUtc,
          nextResetBoundaryUtc: window.nextResetBoundaryUtc,
          resetOccurred: false,
          source: tableMissing ? 'MEMORY_FALLBACK' : 'DB_PERSISTED',
          state: existing
        };
      }

      const baseCount =
        !existing || expired || existing.trading_day_key !== window.tradingDayKey
          ? 0
          : Math.max(0, Number(existing.consecutive_losses) || 0);

      let nextCount = 0;
      if (normalized === 'LOSS') {
        nextCount = baseCount + 1;
      } else {
        // WIN or BREAKEVEN breaks/resets consecutive loss streak immediately
        nextCount = 0;
      }

      const lockoutActive = nextCount >= WATCHER_LOSS_LOCKOUT_THRESHOLD;
      const lockoutReason = lockoutActive ? WATCHER_LOSS_LOCKOUT_REASON : null;
      const lastResetAt =
        normalized === 'WIN' || normalized === 'BREAKEVEN' || expired || !existing
          ? now.toISOString()
          : existing?.last_reset_at || null;

      const nextPayload: PersistedWatcherLossStreakState = {
        watcher_id: watcherId,
        user_id: userId,
        trading_day_key: window.tradingDayKey,
        reset_timezone: window.resetTimezone,
        reset_time: window.resetTime,
        reset_boundary_utc: window.resetBoundaryUtc.toISOString(),
        next_reset_boundary_utc: window.nextResetBoundaryUtc.toISOString(),
        consecutive_losses: nextCount,
        lockout_active: lockoutActive,
        lockout_reason: lockoutReason,
        last_trade_id: params.tradeId ? String(params.tradeId) : null,
        last_trade_outcome: normalized,
        last_trade_closed_at: closedAtIso,
        last_reset_at: lastResetAt,
        version: existing?.version ?? 0,
        updated_at: now.toISOString()
      };

      const cas = await upsertPersistedWatcherLossStreakStateCAS(
        supabase,
        nextPayload,
        existing ? existing.version : null,
        tableMissing
      );

      if (cas.conflict) {
        continue;
      }

      return {
        consecutiveLosses: nextCount,
        lockoutActive,
        lockoutReason,
        tradingDayKey: window.tradingDayKey,
        resetTimezone: window.resetTimezone,
        resetTime: window.resetTime,
        resetBoundaryUtc: window.resetBoundaryUtc,
        nextResetBoundaryUtc: window.nextResetBoundaryUtc,
        resetOccurred: Boolean(expired || normalized === 'WIN' || normalized === 'BREAKEVEN'),
        source: cas.usedMemoryFallback ? 'MEMORY_FALLBACK' : 'DB_PERSISTED',
        state: cas.saved || nextPayload
      };
    }

    return null;
  });
}
