import {
  PropFirmSettings,
  ResolvedAdaptivePropFirmConfig,
  resolveAdaptiveRiskConfig,
  resolvePersistedAccountType,
  computePropFirmResetBoundaryUtc,
  computeNextResetBoundaryUtc,
  formatTradingDayKey,
  calculateSingleOpenWatcherFloatingPnl
} from './prop-firm-service.js';
import { computeTradeRealizedNetPnl } from './daily-loss-guard.js';

export type PropFirmRiskMode = 'NORMAL' | 'CAUTIOUS' | 'REDUCED' | 'PAUSED';

export interface AdaptiveMarketQualityContext {
  qualityScore?: number | null;
  ruleScore?: number | null;
  htfAligned?: boolean | null;
  spreadOk?: boolean | null;
  newsClear?: boolean | null;
  hasStrongConfluence?: boolean;
  hasFreshValidSetup?: boolean;
  confidence?: number | null;
}

export interface PropFirmWatcherCircuitState {
  watcher_id: string;
  user_id: string;
  pair?: string | null;
  strategy_key?: string | null;
  consecutive_losses: number;
  pause_threshold: number;
  paused: boolean;
  pause_reason?: string | null;
  paused_at?: string | null;
  last_trade_id?: string | null;
  last_trade_outcome?: string | null;
  last_trade_closed_at?: string | null;
  last_reassessed_at?: string | null;
  reassessment_passed: boolean;
  version: number;
  updated_at: string;
}

export interface PropFirmAccountRiskSnapshot {
  userId: string;
  firmName: string;
  accountPhase: string;
  initialAccountSize: number;
  accountBalance: number;
  accountEquity: number;
  drawdownType: 'STATIC' | 'TRAILING';
  drawdownCalculationBasis: 'BALANCE' | 'EQUITY';
  dailyLossCalculationBasis: 'BALANCE' | 'EQUITY';
  highWatermarkBalance: number;
  highWatermarkEquity: number;
  maximumDailyLoss: number;
  actualDailyLoss: number;
  remainingDailyAllowance: number;
  dailyRealizedPnl: number;
  adaptiveDailyRiskBudget: number;
  adaptiveBudgetPct: number;
  usedAdaptiveRiskBudget: number;
  remainingAdaptiveBudget: number;
  maximumOverallDrawdown: number;
  currentOverallDrawdown: number;
  remainingOverallDrawdown: number;
  cumulativeRealizedPnl: number;
  liveFloatingPnl: number;
  openWorstCaseExposure: number;
  additionalDailyOpenExposure: number;
  additionalOverallOpenExposure: number;
  reservedRiskAmount: number;
  perTradeRiskLimit: number;
  permittedTradeRiskDollar: number;
  permittedRiskPct: number;
  currentRiskMode: PropFirmRiskMode;
  riskModeReason: string;
  isStrongConditionsBoost: boolean;
  permanentDrawdownLocked: boolean;
  permanentLockReason: string | null;
  permanentLockedAt: string | null;
  dailyLossLocked: boolean;
  tradingDayKey: string;
  resetBoundaryUtc: string;
  nextResetBoundaryUtc: string;
  circuitPausedWatchers: Array<{
    watcherId: string;
    pair: string | null;
    consecutiveLosses: number;
    pauseThreshold: number;
    pauseReason: string | null;
  }>;
  dataSource: 'supabase' | 'memory_fallback';
}

export interface PropFirmRiskAuthorizationParams {
  supabase: any;
  userId: string;
  rawAccountType?: string | null;
  watcherId?: string | null;
  symbol?: string;
  strategyKey?: string | null;
  proposedTradeRisk?: number;
  reserveSlot?: boolean;
  currentMarketPrice?: number;
  marketPricesBySymbol?: Record<string, number>;
  quoteTimestampMs?: number | null;
  maxQuoteAgeMs?: number;
  equityUnavailable?: boolean;
  brokerEquity?: number | null;
  brokerBalance?: number | null;
  propFirmSettings?: PropFirmSettings | null;
  propFirmFetchError?: string | null;
  marketQuality?: AdaptiveMarketQualityContext;
  runtimeOverride?: {
    now?: Date;
    settingsLoader?: () => Promise<{ settings: any; error: any }>;
    tradeHistoryLoader?: () => Promise<{ trades: any[]; error: any }>;
    openWatchersLoader?: () => Promise<{ watchers: any[]; error: any }>;
    priceQuoteLoader?: (symbol: string) => Promise<any>;
  };
}

export interface PropFirmRiskAuthorizationResult {
  allowed: boolean;
  evaluated: boolean;
  reasonCode: string;
  reason: string;
  blockCategory?:
    | 'INVALID_ACCOUNT_CONFIG'
    | 'PROP_FIRM_DATA_UNAVAILABLE'
    | 'OVERALL_DRAWDOWN_BREACHED'
    | 'MAX_DRAWDOWN_LIMIT'
    | 'DAILY_DRAWDOWN_LIMIT'
    | 'ADAPTIVE_DAILY_BUDGET_LIMIT'
    | 'CONSECUTIVE_LOSS_CIRCUIT_PAUSED'
    | 'RISK_PER_TRADE_LIMIT'
    | 'RESERVATION_CONFLICT';
  temporaryDataUnavailable?: boolean;
  reservationToken?: string | null;
  permittedTradeRiskDollar: number;
  permittedRiskPct: number;
  riskMode: PropFirmRiskMode;
  snapshot: PropFirmAccountRiskSnapshot | null;
  circuitState?: PropFirmWatcherCircuitState | null;
}

const EPSILON = 1e-6;
const DEFAULT_RESERVATION_TTL_MS = 120_000;
const VALID_DRAWDOWN_TYPES = new Set(['STATIC', 'TRAILING']);
const VALID_CALC_BASES = new Set(['BALANCE', 'EQUITY']);

interface PersistedAccountRiskRow {
  user_id: string;
  initial_account_size: number;
  drawdown_type: 'STATIC' | 'TRAILING';
  drawdown_calculation_basis: 'BALANCE' | 'EQUITY';
  max_overall_drawdown_pct: number;
  max_overall_drawdown_amount: number;
  current_overall_drawdown: number;
  remaining_overall_drawdown: number;
  high_watermark_balance: number;
  high_watermark_equity: number;
  cumulative_realized_pnl: number;
  permanent_drawdown_locked: boolean;
  permanent_lock_reason: string | null;
  permanent_locked_at: string | null;
  trading_day_key: string;
  reset_boundary_utc: string;
  next_reset_boundary_utc: string;
  daily_loss_limit_amount: number;
  actual_daily_loss: number;
  remaining_daily_allowance: number;
  adaptive_budget_pct_today: number;
  adaptive_budget_amount_today: number;
  used_adaptive_risk_today: number;
  remaining_adaptive_budget: number;
  open_worst_case_exposure: number;
  reserved_risk_amount: number;
  reservation_expires_at: string | null;
  risk_mode: PropFirmRiskMode;
  risk_mode_reason: string | null;
  last_daily_reset_at: string | null;
  version: number;
  updated_at: string;
}

interface ReservationRecord {
  token: string;
  userId: string;
  watcherId: string;
  amount: number;
  expiresAtMs: number;
}

const getMutexMap = (): Map<string, Promise<void>> => {
  if (!(globalThis as any).__propFirmAdaptiveMutexMap) {
    (globalThis as any).__propFirmAdaptiveMutexMap = new Map<string, Promise<void>>();
  }
  return (globalThis as any).__propFirmAdaptiveMutexMap;
};

const getAccountMemoryStore = (): Map<string, PersistedAccountRiskRow> => {
  if (!(globalThis as any).__propFirmAccountRiskMemory) {
    (globalThis as any).__propFirmAccountRiskMemory = new Map<string, PersistedAccountRiskRow>();
  }
  return (globalThis as any).__propFirmAccountRiskMemory;
};

const getCircuitMemoryStore = (): Map<string, PropFirmWatcherCircuitState> => {
  if (!(globalThis as any).__propFirmCircuitMemory) {
    (globalThis as any).__propFirmCircuitMemory = new Map<string, PropFirmWatcherCircuitState>();
  }
  return (globalThis as any).__propFirmCircuitMemory;
};

const getReservationStore = (): Map<string, ReservationRecord> => {
  if (!(globalThis as any).__propFirmReservationMemory) {
    (globalThis as any).__propFirmReservationMemory = new Map<string, ReservationRecord>();
  }
  return (globalThis as any).__propFirmReservationMemory;
};

export function clearPropFirmAdaptiveRiskMemory(): void {
  getAccountMemoryStore().clear();
  getCircuitMemoryStore().clear();
  getReservationStore().clear();
}

async function withAccountRiskMutex<T>(userId: string, fn: () => Promise<T>): Promise<T> {
  const mutexMap = getMutexMap();
  const key = `prop-acct:${userId}`;
  const prev = mutexMap.get(key) || Promise.resolve();
  let releaseNext!: () => void;
  const next = new Promise<void>(resolve => {
    releaseNext = resolve;
  });
  mutexMap.set(key, next);
  try {
    await prev.catch(() => undefined);
    return await fn();
  } finally {
    releaseNext();
    if (mutexMap.get(key) === next) {
      mutexMap.delete(key);
    }
  }
}

function isMissingTableError(err: any): boolean {
  if (!err) return false;
  const code = String(err.code || '').toUpperCase();
  const msg = String(err.message || err || '').toLowerCase();
  return (
    code === '42P01' ||
    code === 'PGRST205' ||
    msg.includes('does not exist') ||
    msg.includes('schema cache') ||
    msg.includes('could not find the table')
  );
}

function activeMemoryReservedAmount(userId: string, nowMs: number): number {
  const store = getReservationStore();
  let total = 0;
  for (const [token, rec] of store.entries()) {
    if (rec.expiresAtMs <= nowMs) {
      store.delete(token);
      continue;
    }
    if (rec.userId === userId) {
      total += rec.amount;
    }
  }
  return total;
}

function normalizeOutcome(outcomeRaw?: string | null): 'WIN' | 'LOSS' | 'BREAKEVEN' | 'UNKNOWN' {
  const upper = String(outcomeRaw || '').toUpperCase().trim();
  if (upper === 'WIN' || upper === 'TP_HIT' || upper === 'BROKER_REALIZED_WIN') return 'WIN';
  if (upper === 'LOSS' || upper === 'SL_HIT' || upper === 'STOP_LOSS' || upper === 'BROKER_REALIZED_LOSS') return 'LOSS';
  if (upper === 'BREAKEVEN' || upper === 'BROKER_REALIZED_BREAKEVEN') return 'BREAKEVEN';
  return 'UNKNOWN';
}

function deriveTradeNetPnl(trade: any): number {
  if (trade?.net_pnl !== null && trade?.net_pnl !== undefined && Number.isFinite(Number(trade.net_pnl))) {
    return Number(trade.net_pnl);
  }
  if (trade?.gross_pnl !== null && trade?.gross_pnl !== undefined && Number.isFinite(Number(trade.gross_pnl))) {
    const gross = Number(trade.gross_pnl);
    const costs =
      Math.abs(Number(trade.commission) || 0) +
      Math.abs(Number(trade.fees) || 0) +
      (Number(trade.swap) < 0 ? Math.abs(Number(trade.swap)) : -(Number(trade.swap) || 0));
    return gross - costs;
  }
  const computed = computeTradeRealizedNetPnl({
    pair: trade.pair || trade.symbol || 'EURUSD',
    direction: trade.direction || 'BUY',
    entryPrice: Number(trade.entry_price) || 0,
    exitPrice: Number(trade.exit_price) || Number(trade.entry_price) || 0,
    stopLoss: Number(trade.stop_loss) || null,
    outcome: trade.outcome,
    lotSize: trade.lot_size,
    contractSize: trade.contract_size,
    riskAmount: trade.risk_amount ?? trade.expected_loss ?? trade.decision_snapshot?.riskAmount,
    commission: trade.commission,
    swap: trade.swap,
    fees: trade.fees,
    realizedR: trade.realized_r
  });
  return Number.isFinite(computed.netPnl) ? computed.netPnl : 0;
}

function deduplicateTrades(trades: any[]): any[] {
  const map = new Map<string, any>();
  for (const t of trades || []) {
    if (!t) continue;
    const key = t.trade_id
      ? `tid:${t.trade_id}`
      : (t.id ? `id:${t.id}` : `sig:${t.watcher_id || ''}:${t.pair || ''}:${t.closed_at || t.created_at || ''}:${t.entry_price || ''}`);
    if (!map.has(key)) {
      map.set(key, t);
    }
  }
  return Array.from(map.values());
}

function deduplicateOpenWatchers(watchers: any[]): any[] {
  const map = new Map<string, any>();
  for (const w of watchers || []) {
    if (!w) continue;
    if (w.trade_status && String(w.trade_status).toUpperCase() !== 'ACTIVE') continue;
    const key = w.active_trade_id ? `tid:${w.active_trade_id}` : `wid:${w.id}`;
    if (!map.has(key)) {
      map.set(key, w);
    }
  }
  return Array.from(map.values());
}

export interface OpenExposureCalculation {
  success: boolean;
  reason?: string;
  liveFloatingPnl: number;
  openWorstCaseSlRisk: number;
  currentOverallDrawdown: number;
  additionalOverallOpenExposure: number;
  worstCaseOverallDrawdown: number;
  actualDailyLoss: number;
  additionalDailyOpenExposure: number;
  worstCaseDailyLoss: number;
}

/**
 * Computes live floating P&L, closed P&L, open SL worst-case exposure, and remaining headroom
 * WITHOUT double-counting realized losses, floating losses, or open SL exposure.
 */
export function computePropFirmOpenExposureWithoutDoubleCounting(params: {
  initialAccountSize: number;
  cumulativeRealizedPnl: number;
  dailyRealizedPnl: number;
  liveFloatingPnl: number;
  openPlannedSlRisk: number;
  drawdownType: 'STATIC' | 'TRAILING';
  drawdownBasis: 'BALANCE' | 'EQUITY';
  dailyLossBasis: 'BALANCE' | 'EQUITY';
  highWatermarkBalance: number;
  highWatermarkEquity: number;
  dailyStartBalance?: number | null;
  dailyStartEquity?: number | null;
}): OpenExposureCalculation {
  const initialSize = params.initialAccountSize;
  const accountBalance = initialSize + params.cumulativeRealizedPnl;
  const accountEquity = accountBalance + params.liveFloatingPnl;
  const openSl = Math.max(0, params.openPlannedSlRisk);

  // 1. Overall Drawdown (non-double-counting)
  const ddRef =
    params.drawdownType === 'STATIC'
      ? initialSize
      : (params.drawdownBasis === 'EQUITY'
          ? Math.max(initialSize, params.highWatermarkEquity, accountEquity)
          : Math.max(initialSize, params.highWatermarkBalance, accountBalance));

  const currentBasisVal = params.drawdownBasis === 'EQUITY' ? accountEquity : accountBalance;
  const currentOverallDrawdown = Math.max(0, ddRef - currentBasisVal);

  // Worst-case value if all open positions hit their SL:
  // If EQUITY basis: floating P&L is ALREADY included in accountEquity, so worst-case SL equity is min(accountEquity, accountBalance - openSl).
  // If BALANCE basis: worst-case balance after open SLs fill is min(accountBalance - openSl, accountBalance + min(0, liveFloatingPnl)) — never double counting negative float + SL.
  const worstCaseOverallValue =
    params.drawdownBasis === 'EQUITY'
      ? Math.min(accountEquity, accountBalance - openSl)
      : Math.min(accountBalance - openSl, accountBalance + Math.min(0, params.liveFloatingPnl));

  const worstCaseOverallDrawdown = Math.max(0, ddRef - worstCaseOverallValue);
  const additionalOverallOpenExposure = Math.max(0, worstCaseOverallDrawdown - currentOverallDrawdown);

  // 2. Daily Loss (non-double-counting)
  let actualDailyLoss = 0;
  let worstCaseDailyLoss = 0;
  if (params.dailyLossBasis === 'BALANCE') {
    const realizedLoss = params.dailyRealizedPnl < 0 ? Math.abs(params.dailyRealizedPnl) : 0;
    const fromStartBal =
      params.dailyStartBalance != null && Number.isFinite(params.dailyStartBalance)
        ? Math.max(0, params.dailyStartBalance - accountBalance)
        : 0;
    actualDailyLoss = Math.max(realizedLoss, fromStartBal);
    const worstCaseNetDaily = Math.min(params.dailyRealizedPnl - openSl, params.dailyRealizedPnl + Math.min(0, params.liveFloatingPnl));
    const worstFromStartBal =
      params.dailyStartBalance != null && Number.isFinite(params.dailyStartBalance)
        ? Math.max(0, params.dailyStartBalance - (accountBalance - openSl))
        : 0;
    worstCaseDailyLoss = Math.max(worstCaseNetDaily < 0 ? Math.abs(worstCaseNetDaily) : 0, worstFromStartBal, actualDailyLoss);
  } else {
    const netDailyEquityPnl = params.dailyRealizedPnl + params.liveFloatingPnl;
    const lossFromComponents = netDailyEquityPnl < 0 ? Math.abs(netDailyEquityPnl) : 0;
    const lossFromStartEq =
      params.dailyStartEquity != null && Number.isFinite(params.dailyStartEquity)
        ? Math.max(0, params.dailyStartEquity - accountEquity)
        : 0;
    actualDailyLoss = Math.max(lossFromComponents, lossFromStartEq);

    // If open positions already have negative floating P&L, remaining additional loss to SL is only the gap up to openSl.
    const worstCaseDailyEquityPnl = Math.min(netDailyEquityPnl, params.dailyRealizedPnl - openSl);
    const worstFromComponents = worstCaseDailyEquityPnl < 0 ? Math.abs(worstCaseDailyEquityPnl) : 0;
    const worstFromStartEq =
      params.dailyStartEquity != null && Number.isFinite(params.dailyStartEquity)
        ? Math.max(0, params.dailyStartEquity - Math.min(accountEquity, accountBalance - openSl))
        : 0;
    worstCaseDailyLoss = Math.max(worstFromComponents, worstFromStartEq, actualDailyLoss);
  }

  const additionalDailyOpenExposure = Math.max(0, worstCaseDailyLoss - actualDailyLoss);

  return {
    success: true,
    liveFloatingPnl: params.liveFloatingPnl,
    openWorstCaseSlRisk: openSl,
    currentOverallDrawdown,
    additionalOverallOpenExposure,
    worstCaseOverallDrawdown,
    actualDailyLoss,
    additionalDailyOpenExposure,
    worstCaseDailyLoss
  };
}

async function fetchAccountRiskRow(supabase: any, userId: string): Promise<{ row: PersistedAccountRiskRow | null; tableMissing: boolean; error: string | null }> {
  const mem = getAccountMemoryStore().get(userId) || null;
  if (!supabase) {
    return { row: mem, tableMissing: true, error: null };
  }
  try {
    const { data, error } = await supabase
      .from('prop_firm_account_risk_states')
      .select('*')
      .eq('user_id', userId)
      .maybeSingle();
    if (error) {
      if (isMissingTableError(error)) {
        return { row: mem, tableMissing: true, error: null };
      }
      return { row: mem, tableMissing: false, error: error.message || String(error) };
    }
    if (data) {
      getAccountMemoryStore().set(userId, data as PersistedAccountRiskRow);
      return { row: data as PersistedAccountRiskRow, tableMissing: false, error: null };
    }
    return { row: mem, tableMissing: false, error: null };
  } catch (err: any) {
    if (isMissingTableError(err)) {
      return { row: mem, tableMissing: true, error: null };
    }
    return { row: mem, tableMissing: false, error: err?.message || 'Failed to load prop_firm_account_risk_states' };
  }
}

async function persistAccountRiskRowCAS(
  supabase: any,
  row: PersistedAccountRiskRow,
  expectedVersion: number | null,
  tableMissingKnown: boolean
): Promise<{ success: boolean; conflict?: boolean; error?: string; dataSource: 'supabase' | 'memory_fallback' }> {
  getAccountMemoryStore().set(row.user_id, row);
  if (!supabase || tableMissingKnown) {
    return { success: true, dataSource: 'memory_fallback' };
  }

  try {
    if (expectedVersion === null) {
      const { data, error } = await supabase
        .from('prop_firm_account_risk_states')
        .insert({ ...row, version: 1 })
        .select()
        .maybeSingle();
      if (error) {
        if (isMissingTableError(error)) {
          return { success: true, dataSource: 'memory_fallback' };
        }
        if (String(error.code) === '23505') {
          return { success: false, conflict: true, error: 'Concurrent state initialization conflict', dataSource: 'supabase' };
        }
        return { success: false, error: error.message || String(error), dataSource: 'supabase' };
      }
      if (data) getAccountMemoryStore().set(row.user_id, data as PersistedAccountRiskRow);
      return { success: true, dataSource: 'supabase' };
    }

    const nextRow = { ...row, version: expectedVersion + 1 };
    const { data, error } = await supabase
      .from('prop_firm_account_risk_states')
      .update(nextRow)
      .eq('user_id', row.user_id)
      .eq('version', expectedVersion)
      .select()
      .maybeSingle();

    if (error) {
      if (isMissingTableError(error)) {
        return { success: true, dataSource: 'memory_fallback' };
      }
      return { success: false, error: error.message || String(error), dataSource: 'supabase' };
    }
    if (!data) {
      return { success: false, conflict: true, error: 'Account risk state CAS version conflict', dataSource: 'supabase' };
    }
    getAccountMemoryStore().set(row.user_id, data as PersistedAccountRiskRow);
    return { success: true, dataSource: 'supabase' };
  } catch (err: any) {
    if (isMissingTableError(err)) {
      return { success: true, dataSource: 'memory_fallback' };
    }
    return { success: false, error: err?.message || 'Account risk state persistence failed', dataSource: 'supabase' };
  }
}

async function fetchWatcherCircuitState(
  supabase: any,
  userId: string,
  watcherId: string,
  defaultThreshold: number
): Promise<{ state: PropFirmWatcherCircuitState; tableMissing: boolean }> {
  const mem = getCircuitMemoryStore().get(watcherId);
  const blank: PropFirmWatcherCircuitState = mem || {
    watcher_id: watcherId,
    user_id: userId,
    pair: null,
    strategy_key: null,
    consecutive_losses: 0,
    pause_threshold: defaultThreshold,
    paused: false,
    pause_reason: null,
    paused_at: null,
    last_trade_id: null,
    last_trade_outcome: null,
    last_trade_closed_at: null,
    last_reassessed_at: null,
    reassessment_passed: false,
    version: 0,
    updated_at: new Date().toISOString()
  };
  if (!supabase) return { state: blank, tableMissing: true };
  try {
    const { data, error } = await supabase
      .from('prop_firm_watcher_circuit_states')
      .select('*')
      .eq('watcher_id', watcherId)
      .maybeSingle();
    if (error) {
      if (isMissingTableError(error)) return { state: blank, tableMissing: true };
      return { state: blank, tableMissing: false };
    }
    if (data) {
      getCircuitMemoryStore().set(watcherId, data as PropFirmWatcherCircuitState);
      return { state: data as PropFirmWatcherCircuitState, tableMissing: false };
    }
    return { state: blank, tableMissing: false };
  } catch {
    return { state: blank, tableMissing: true };
  }
}

async function fetchUserPausedCircuits(supabase: any, userId: string): Promise<PropFirmWatcherCircuitState[]> {
  const memList = Array.from(getCircuitMemoryStore().values()).filter(
    c => c.user_id === userId && c.paused
  );
  if (!supabase) return memList;
  try {
    const { data, error } = await supabase
      .from('prop_firm_watcher_circuit_states')
      .select('*')
      .eq('user_id', userId)
      .eq('paused', true);
    if (error || !Array.isArray(data)) return memList;
    for (const row of data) {
      getCircuitMemoryStore().set(row.watcher_id, row as PropFirmWatcherCircuitState);
    }
    return data as PropFirmWatcherCircuitState[];
  } catch {
    return memList;
  }
}

async function upsertWatcherCircuitState(
  supabase: any,
  state: PropFirmWatcherCircuitState,
  tableMissingKnown: boolean
): Promise<void> {
  getCircuitMemoryStore().set(state.watcher_id, state);
  if (!supabase || tableMissingKnown) return;
  try {
    const next = { ...state, version: (state.version || 0) + 1, updated_at: new Date().toISOString() };
    const { data, error } = await supabase
      .from('prop_firm_watcher_circuit_states')
      .upsert(next, { onConflict: 'watcher_id' })
      .select()
      .maybeSingle();
    if (!error && data) {
      getCircuitMemoryStore().set(state.watcher_id, data as PropFirmWatcherCircuitState);
    }
  } catch {
    // non-fatal circuit persistence fallback stays in memory
  }
}

function hadPriorLossesOnLastActiveDay(trades: any[], resetMs: number): boolean {
  let latestPrevDayMs = -1;
  for (const t of trades) {
    const raw = t.closed_at || t.created_at;
    const ms = raw ? new Date(raw).getTime() : NaN;
    if (Number.isFinite(ms) && ms < resetMs && ms > latestPrevDayMs) {
      latestPrevDayMs = ms;
    }
  }
  if (latestPrevDayMs < 0) return false;
  const lastDayStart = latestPrevDayMs - 24 * 60 * 60 * 1000;
  let lastDayNet = 0;
  for (const t of trades) {
    const raw = t.closed_at || t.created_at;
    const ms = raw ? new Date(raw).getTime() : NaN;
    if (Number.isFinite(ms) && ms >= lastDayStart && ms < resetMs) {
      lastDayNet += deriveTradeNetPnl(t);
    }
  }
  return lastDayNet < -EPSILON;
}

function resolveAdaptiveBudgetSelection(params: {
  adaptiveConfig: ResolvedAdaptivePropFirmConfig;
  hardDailyLimitPct: number;
  dailyLossToday: number;
  dailyLossLimitAmount: number;
  currentOverallDrawdown: number;
  maxOverallDrawdownAmount: number;
  consecutiveLosses: number;
  circuitPaused: boolean;
  permanentDrawdownLocked: boolean;
  dailyLossLocked: boolean;
  yesterdayClosedNegative: boolean;
  marketQuality?: AdaptiveMarketQualityContext;
}): {
  nominalMode: PropFirmRiskMode;
  targetBudgetPct: number;
  isStrongConditionsBoost: boolean;
  modeReason: string;
} {
  const cfg = params.adaptiveConfig;
  const mq = params.marketQuality;

  if (params.permanentDrawdownLocked || params.currentOverallDrawdown >= params.maxOverallDrawdownAmount - EPSILON) {
    return {
      nominalMode: 'PAUSED',
      targetBudgetPct: 0,
      isStrongConditionsBoost: false,
      modeReason: 'Account permanently paused: overall Prop Firm maximum drawdown limit breached.'
    };
  }

  if (params.dailyLossLocked || params.dailyLossToday >= params.dailyLossLimitAmount - EPSILON) {
    return {
      nominalMode: 'PAUSED',
      targetBudgetPct: 0,
      isStrongConditionsBoost: false,
      modeReason: 'Trading paused for today: Prop Firm maximum daily loss ceiling reached.'
    };
  }

  if (params.circuitPaused) {
    return {
      nominalMode: 'PAUSED',
      targetBudgetPct: 0,
      isStrongConditionsBoost: false,
      modeReason: `Watcher paused by consecutive-loss circuit breaker (${params.consecutiveLosses}/${cfg.consecutiveLossPauseThreshold} losses). Awaiting fresh setup and passing risk reassessment.`
    };
  }

  if (mq) {
    if (mq.spreadOk === false) {
      return {
        nominalMode: 'PAUSED',
        targetBudgetPct: 0,
        isStrongConditionsBoost: false,
        modeReason: 'Trading paused on high market spread; valid zones are preserved.'
      };
    }
    if (mq.newsClear === false) {
      return {
        nominalMode: 'PAUSED',
        targetBudgetPct: 0,
        isStrongConditionsBoost: false,
        modeReason: 'Trading paused during restricted economic news window.'
      };
    }
    if (typeof mq.qualityScore === 'number' && Number.isFinite(mq.qualityScore) && mq.qualityScore < 75) {
      return {
        nominalMode: 'PAUSED',
        targetBudgetPct: 0,
        isStrongConditionsBoost: false,
        modeReason: `Paused under poor setup conditions (quality score ${Math.round(mq.qualityScore)}% < 75% threshold).`
      };
    }
  }

  if (!cfg.adaptiveRiskEnabled) {
    const capped = Math.min(cfg.normalDailyBudgetPct, params.hardDailyLimitPct);
    return {
      nominalMode: 'NORMAL',
      targetBudgetPct: capped,
      isStrongConditionsBoost: false,
      modeReason: `Adaptive scaling disabled; capped at baseline ${capped.toFixed(2)}% daily budget.`
    };
  }

  const overallDdRatio =
    params.maxOverallDrawdownAmount > 0 ? params.currentOverallDrawdown / params.maxOverallDrawdownAmount : 1;
  const dailyLossRatio =
    params.dailyLossLimitAmount > 0 ? params.dailyLossToday / params.dailyLossLimitAmount : 1;

  // Trigger CAUTIOUS earlier than hard daily limit whenever losses or drawdown pressure appear
  const hasLossPressure =
    params.dailyLossToday > EPSILON ||
    params.consecutiveLosses >= 1 ||
    overallDdRatio >= 0.2 ||
    dailyLossRatio >= 0.2 ||
    params.yesterdayClosedNegative ||
    (mq && mq.htfAligned === false) ||
    (mq && typeof mq.qualityScore === 'number' && mq.qualityScore < 80);

  if (hasLossPressure) {
    const cautiousPct = Math.min(cfg.cautiousDailyBudgetPct, params.hardDailyLimitPct);
    const reasons: string[] = [];
    if (params.dailyLossToday > EPSILON) reasons.push(`daily loss $${params.dailyLossToday.toFixed(2)}`);
    if (params.consecutiveLosses >= 1) reasons.push(`${params.consecutiveLosses} consecutive loss`);
    if (overallDdRatio >= 0.2) reasons.push(`${(overallDdRatio * 100).toFixed(0)}% of max overall drawdown used`);
    if (params.yesterdayClosedNegative) reasons.push('prior losing day');
    if (mq && mq.htfAligned === false) reasons.push('HTF alignment caution');
    if (mq && typeof mq.qualityScore === 'number' && mq.qualityScore < 80) reasons.push(`moderate setup quality (${Math.round(mq.qualityScore)}%)`);

    return {
      nominalMode: 'CAUTIOUS',
      targetBudgetPct: cautiousPct,
      isStrongConditionsBoost: false,
      modeReason: `Cautious mode (${cautiousPct.toFixed(2)}% daily AI budget) due to ${reasons.join(', ')}. Hard daily ceiling remains untouched.`
    };
  }

  // STRONG: only when explicitly verified independently AND zero drawdown/loss pressure
  const hasStrongVerification = Boolean(
    mq &&
      (mq.hasStrongConfluence === true ||
        (typeof mq.qualityScore === 'number' &&
          mq.qualityScore >= 88 &&
          mq.htfAligned === true &&
          mq.spreadOk !== false &&
          mq.newsClear !== false))
  );

  if (hasStrongVerification && params.currentOverallDrawdown <= EPSILON && params.dailyLossToday <= EPSILON) {
    const strongPct = Math.min(cfg.strongDailyBudgetPct, params.hardDailyLimitPct);
    return {
      nominalMode: 'NORMAL',
      targetBudgetPct: strongPct,
      isStrongConditionsBoost: strongPct > cfg.normalDailyBudgetPct,
      modeReason: `Strong independently verified setup conditions allow up to ${strongPct.toFixed(2)}% adaptive daily AI budget (below ${params.hardDailyLimitPct.toFixed(2)}% hard daily loss ceiling).`
    };
  }

  const normalPct = Math.min(cfg.normalDailyBudgetPct, params.hardDailyLimitPct);
  return {
    nominalMode: 'NORMAL',
    targetBudgetPct: normalPct,
    isStrongConditionsBoost: false,
    modeReason: `Normal conditions: AI daily trading budget capped at ${normalPct.toFixed(2)}% (never targeting the ${params.hardDailyLimitPct.toFixed(2)}% maximum daily loss ceiling).`
  };
}

export async function releasePropFirmRiskSlot(params: {
  supabase: any;
  userId: string;
  reservationToken?: string | null;
}): Promise<void> {
  if (!params.userId || !params.reservationToken) return;
  await withAccountRiskMutex(params.userId, async () => {
    const store = getReservationStore();
    const removed = store.get(params.reservationToken!);
    store.delete(params.reservationToken!);
    if (!removed) return;

    const nowMs = Date.now();
    const remainingReserved = activeMemoryReservedAmount(params.userId, nowMs);
    const { row, tableMissing } = await fetchAccountRiskRow(params.supabase, params.userId);
    if (row) {
      const nextRow: PersistedAccountRiskRow = {
        ...row,
        reserved_risk_amount: Math.max(0, remainingReserved),
        reservation_expires_at: remainingReserved > 0 ? row.reservation_expires_at : null,
        updated_at: new Date().toISOString()
      };
      await persistAccountRiskRowCAS(params.supabase, nextRow, row.version ?? 0, tableMissing);
    }
  });
}

async function loadPropFirmEvaluationInputs(params: {
  supabase: any;
  userId: string;
  symbol?: string;
  currentMarketPrice?: number;
  marketPricesBySymbol?: Record<string, number>;
  quoteTimestampMs?: number | null;
  maxQuoteAgeMs?: number;
  equityUnavailable?: boolean;
  brokerEquity?: number | null;
  brokerBalance?: number | null;
  propFirmSettings?: PropFirmSettings | null;
  propFirmFetchError?: string | null;
  runtimeOverride?: PropFirmRiskAuthorizationParams['runtimeOverride'];
}) {
  const now = params.runtimeOverride?.now ?? new Date();

  let settings: PropFirmSettings | null = params.propFirmSettings ?? null;
  let settingsError: string | null = params.propFirmFetchError || null;

  if (params.runtimeOverride?.settingsLoader) {
    try {
      const res = await params.runtimeOverride.settingsLoader();
      settings = res?.settings ?? null;
      settingsError = res?.error || null;
    } catch (e: any) {
      settingsError = e?.message || 'Failed to load prop_firm_settings';
    }
  } else if (!settings && !settingsError && params.supabase && params.userId) {
    try {
      const { data, error } = await params.supabase
        .from('prop_firm_settings')
        .select('*')
        .eq('user_id', params.userId)
        .maybeSingle();
      if (error) settingsError = error.message || String(error);
      else settings = (data as PropFirmSettings) || null;
    } catch (e: any) {
      settingsError = e?.message || 'Failed to query prop_firm_settings';
    }
  }

  if (settingsError || !settings) {
    return {
      ok: false as const,
      reasonCode: settingsError ? 'PROP_FIRM_SETTINGS_FETCH_ERROR' : 'PROP_FIRM_SETTINGS_UNAVAILABLE',
      reason: settingsError
        ? `Failed to load Prop Firm settings: ${settingsError}`
        : 'Prop firm account active but no prop_firm_settings record found (fail closed; never falling back to Personal settings).',
      blockCategory: 'INVALID_ACCOUNT_CONFIG' as const,
      temporaryDataUnavailable: Boolean(settingsError)
    };
  }

  const initialAccountSize = Number(settings.account_size);
  if (!Number.isFinite(initialAccountSize) || initialAccountSize <= 0) {
    return {
      ok: false as const,
      reasonCode: 'INVALID_PROP_FIRM_ACCOUNT_SIZE',
      reason: `Invalid prop_firm_settings account_size: ${String(settings.account_size)}`,
      blockCategory: 'INVALID_ACCOUNT_CONFIG' as const
    };
  }

  const rawDdType = String(settings.drawdown_type || '').toUpperCase().trim();
  if (!VALID_DRAWDOWN_TYPES.has(rawDdType)) {
    return {
      ok: false as const,
      reasonCode: 'INVALID_DRAWDOWN_TYPE',
      reason: `Unknown or unsupported Prop Firm drawdown_type '${String(settings.drawdown_type)}'. Expected STATIC or TRAILING (fail closed).`,
      blockCategory: 'INVALID_ACCOUNT_CONFIG' as const
    };
  }
  const drawdownType = rawDdType as 'STATIC' | 'TRAILING';

  const rawDdBasis = String(settings.drawdown_calculation_basis || '').toUpperCase().trim();
  if (!VALID_CALC_BASES.has(rawDdBasis)) {
    return {
      ok: false as const,
      reasonCode: 'INVALID_DRAWDOWN_BASIS',
      reason: `Invalid Prop Firm drawdown_calculation_basis '${String(settings.drawdown_calculation_basis)}'. Expected BALANCE or EQUITY.`,
      blockCategory: 'INVALID_ACCOUNT_CONFIG' as const
    };
  }
  const drawdownBasis = rawDdBasis as 'BALANCE' | 'EQUITY';

  const rawDailyBasis = String(settings.daily_loss_calculation_basis || '').toUpperCase().trim();
  const dailyLossBasis: 'BALANCE' | 'EQUITY' = VALID_CALC_BASES.has(rawDailyBasis)
    ? (rawDailyBasis as 'BALANCE' | 'EQUITY')
    : 'BALANCE';

  const maxOverallDrawdownPct = Number(settings.maximum_drawdown);
  if (!Number.isFinite(maxOverallDrawdownPct) || maxOverallDrawdownPct <= 0 || maxOverallDrawdownPct > 100) {
    return {
      ok: false as const,
      reasonCode: 'INVALID_MAX_DRAWDOWN_PCT',
      reason: `Invalid Prop Firm maximum_drawdown percentage: ${String(settings.maximum_drawdown)}`,
      blockCategory: 'INVALID_ACCOUNT_CONFIG' as const
    };
  }
  const maxOverallDrawdownAmount = initialAccountSize * (maxOverallDrawdownPct / 100);

  const rawDailyLimit = Number(settings.daily_loss_limit);
  if (!Number.isFinite(rawDailyLimit) || rawDailyLimit <= 0) {
    return {
      ok: false as const,
      reasonCode: 'INVALID_DAILY_LOSS_LIMIT',
      reason: `Invalid Prop Firm daily_loss_limit: ${String(settings.daily_loss_limit)}`,
      blockCategory: 'INVALID_ACCOUNT_CONFIG' as const
    };
  }
  const dailyLossLimitAmount =
    settings.daily_loss_limit_type === 'PERCENTAGE'
      ? initialAccountSize * (rawDailyLimit / 100)
      : rawDailyLimit;
  const hardDailyLimitPct = (dailyLossLimitAmount / initialAccountSize) * 100;

  const rawRiskPerTrade = Number(settings.risk_per_trade);
  if (!Number.isFinite(rawRiskPerTrade) || rawRiskPerTrade <= 0) {
    return {
      ok: false as const,
      reasonCode: 'INVALID_RISK_PER_TRADE',
      reason: `Invalid Prop Firm risk_per_trade: ${String(settings.risk_per_trade)}`,
      blockCategory: 'INVALID_ACCOUNT_CONFIG' as const
    };
  }
  const perTradeRiskLimit =
    settings.risk_per_trade_type === 'PERCENTAGE'
      ? initialAccountSize * (rawRiskPerTrade / 100)
      : rawRiskPerTrade;

  const adaptiveConfig = resolveAdaptiveRiskConfig(settings);
  if (!adaptiveConfig.valid) {
    return {
      ok: false as const,
      reasonCode: 'INVALID_ADAPTIVE_RISK_CONFIG',
      reason: adaptiveConfig.error || 'Invalid adaptive Prop Firm risk configuration.',
      blockCategory: 'INVALID_ACCOUNT_CONFIG' as const
    };
  }

  // Validate explicit stale quote or explicit unavailable equity
  if (params.equityUnavailable) {
    return {
      ok: false as const,
      reasonCode: 'PROP_FIRM_EQUITY_DATA_UNAVAILABLE',
      reason: 'Live Prop Firm equity / quote feed is unavailable (fail closed).',
      blockCategory: 'PROP_FIRM_DATA_UNAVAILABLE' as const,
      temporaryDataUnavailable: true
    };
  }
  if (params.quoteTimestampMs !== undefined && params.quoteTimestampMs !== null) {
    const maxAge = Number.isFinite(params.maxQuoteAgeMs) ? Number(params.maxQuoteAgeMs) : 120_000;
    const ageMs = now.getTime() - params.quoteTimestampMs;
    if (!Number.isFinite(ageMs) || ageMs > maxAge) {
      return {
        ok: false as const,
        reasonCode: 'PROP_FIRM_STALE_QUOTE_UNAVAILABLE',
        reason: `Market quote timestamp is stale (${Math.round(ageMs / 1000)}s old > ${Math.round(maxAge / 1000)}s max). Failing closed.`,
        blockCategory: 'PROP_FIRM_DATA_UNAVAILABLE' as const,
        temporaryDataUnavailable: true
      };
    }
  }

  // Load trade history
  let rawTrades: any[] = [];
  let tradeHistoryError: string | null = null;
  if (params.runtimeOverride?.tradeHistoryLoader) {
    try {
      const tRes = await params.runtimeOverride.tradeHistoryLoader();
      rawTrades = tRes?.trades || [];
      tradeHistoryError = tRes?.error || (tRes?.trades == null ? 'Missing trades data' : null);
    } catch (e: any) {
      tradeHistoryError = e?.message || 'Trade history loader failed';
    }
  } else if (params.supabase && params.userId) {
    try {
      const { data, error } = await params.supabase
        .from('trade_learning')
        .select('*')
        .eq('user_id', params.userId);
      if (error) tradeHistoryError = error.message || String(error);
      else rawTrades = data || [];
    } catch (e: any) {
      tradeHistoryError = e?.message || 'Trade history query failed';
    }
  }
  if (tradeHistoryError) {
    return {
      ok: false as const,
      reasonCode: 'PROP_FIRM_TRADE_HISTORY_UNAVAILABLE',
      reason: `Trade history unavailable for Prop Firm risk evaluation: ${tradeHistoryError}`,
      blockCategory: 'PROP_FIRM_DATA_UNAVAILABLE' as const,
      temporaryDataUnavailable: true
    };
  }
  const trades = deduplicateTrades(rawTrades);

  // Load active open watchers
  let rawOpenWatchers: any[] = [];
  let openWatchersError: string | null = null;
  if (params.runtimeOverride?.openWatchersLoader) {
    try {
      const owRes = await params.runtimeOverride.openWatchersLoader();
      rawOpenWatchers = owRes?.watchers || [];
      openWatchersError = owRes?.error || null;
    } catch (e: any) {
      openWatchersError = e?.message || 'Open watchers loader failed';
    }
  } else if (params.supabase && params.userId) {
    try {
      const { data, error } = await params.supabase
        .from('watchers')
        .select('*')
        .eq('user_id', params.userId)
        .eq('trade_status', 'ACTIVE');
      if (error) openWatchersError = error.message || String(error);
      else rawOpenWatchers = data || [];
    } catch (e: any) {
      openWatchersError = e?.message || 'Open watchers query failed';
    }
  }
  if (openWatchersError) {
    return {
      ok: false as const,
      reasonCode: 'PROP_FIRM_OPEN_WATCHERS_UNAVAILABLE',
      reason: `Active watchers unavailable for Prop Firm exposure check: ${openWatchersError}`,
      blockCategory: 'PROP_FIRM_DATA_UNAVAILABLE' as const,
      temporaryDataUnavailable: true
    };
  }
  const openWatchers = deduplicateOpenWatchers(rawOpenWatchers);

  // Compute P&Ls
  const resetBoundaryUtc = computePropFirmResetBoundaryUtc(
    settings.daily_reset_time || '00:00',
    now,
    settings.daily_reset_timezone || 'UTC'
  );
  const nextResetBoundaryUtc = computeNextResetBoundaryUtc(
    settings.daily_reset_time || '00:00',
    now,
    settings.daily_reset_timezone || 'UTC'
  );
  const tradingDayKey = formatTradingDayKey(resetBoundaryUtc, settings.daily_reset_timezone || 'UTC');
  const resetMs = resetBoundaryUtc.getTime();

  const sortedTradesForPeak = [...trades].sort((a, b) => {
    const tA = new Date(a.closed_at || a.created_at || a.opened_at || 0).getTime() || 0;
    const tB = new Date(b.closed_at || b.created_at || b.opened_at || 0).getTime() || 0;
    return tA - tB;
  });

  let cumulativeRealizedPnl = 0;
  let dailyRealizedPnl = 0;
  let historicalPeakBalance = initialAccountSize;
  for (const t of sortedTradesForPeak) {
    const net = deriveTradeNetPnl(t);
    cumulativeRealizedPnl += net;
    historicalPeakBalance = Math.max(historicalPeakBalance, initialAccountSize + cumulativeRealizedPnl);
    const closedAtRaw = t.closed_at || t.created_at;
    const closedMs = closedAtRaw ? new Date(closedAtRaw).getTime() : NaN;
    if (Number.isFinite(closedMs) && closedMs >= resetMs) {
      dailyRealizedPnl += net;
    }
  }

  // Compute floating P&L & open worst-case SL exposure for open active watchers
  let liveFloatingPnl = 0;
  let openPlannedSlRisk = 0;
  const pricesMap: Record<string, number> = { ...(params.marketPricesBySymbol || {}) };
  if (params.symbol && params.currentMarketPrice && !pricesMap[params.symbol]) {
    pricesMap[params.symbol] = params.currentMarketPrice;
  }

  for (const w of openWatchers) {
    const plannedSl = Number(w.expected_loss ?? w.risk_amount ?? 0);
    if (Number.isFinite(plannedSl) && plannedSl > 0) {
      openPlannedSlRisk += plannedSl;
    }

    if (params.brokerEquity != null && params.brokerBalance != null && Number.isFinite(params.brokerEquity) && Number.isFinite(params.brokerBalance)) {
      continue;
    }

    const sym = String(w.selected_pair || w.symbol || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    let price = pricesMap[sym] ?? pricesMap[w.selected_pair];
    if (!price && params.runtimeOverride?.priceQuoteLoader) {
      const loaded = await params.runtimeOverride.priceQuoteLoader(sym);
      if (typeof loaded === 'number') price = loaded;
      else if (loaded && typeof loaded.price === 'number') price = loaded.price;
    }
    if (!price || !Number.isFinite(price) || price <= 0) {
      return {
        ok: false as const,
        reasonCode: 'PROP_FIRM_FLOATING_PNL_UNAVAILABLE',
        reason: `Live price/equity unavailable for open active Prop Firm position ${sym || w.id} (fail closed).`,
        blockCategory: 'PROP_FIRM_DATA_UNAVAILABLE' as const,
        temporaryDataUnavailable: true
      };
    }
    const fp = calculateSingleOpenWatcherFloatingPnl(w, { bid: price, ask: price }, pricesMap);
    if (!fp.success) {
      return {
        ok: false as const,
        reasonCode: 'PROP_FIRM_FLOATING_PNL_UNAVAILABLE',
        reason: fp.reason || `Could not compute live floating P&L for ${sym} (fail closed).`,
        blockCategory: 'PROP_FIRM_DATA_UNAVAILABLE' as const,
        temporaryDataUnavailable: true
      };
    }
    liveFloatingPnl += fp.pnl;
  }

  if (params.brokerEquity != null && params.brokerBalance != null && Number.isFinite(params.brokerEquity) && Number.isFinite(params.brokerBalance)) {
    liveFloatingPnl = params.brokerEquity - params.brokerBalance;
  }

  const { row: existingRiskRow, tableMissing: accountTableMissing, error: riskRowErr } =
    await fetchAccountRiskRow(params.supabase, params.userId);
  if (riskRowErr) {
    return {
      ok: false as const,
      reasonCode: 'PROP_FIRM_STATE_QUERY_ERROR',
      reason: `Could not load authoritative Prop Firm account risk state: ${riskRowErr}`,
      blockCategory: 'PROP_FIRM_DATA_UNAVAILABLE' as const,
      temporaryDataUnavailable: true
    };
  }

  const accountBalance = initialAccountSize + cumulativeRealizedPnl;
  const accountEquity = accountBalance + liveFloatingPnl;

  // Trailing drawdown requires authoritative monotonic high watermarks
  const storedHwmBal = Number(existingRiskRow?.high_watermark_balance ?? settings.high_watermark_balance ?? initialAccountSize);
  const storedHwmEq = Number(existingRiskRow?.high_watermark_equity ?? settings.high_watermark_equity ?? initialAccountSize);

  const highWatermarkBalance = Math.max(
    initialAccountSize,
    Number.isFinite(storedHwmBal) ? storedHwmBal : initialAccountSize,
    accountBalance,
    historicalPeakBalance
  );
  const highWatermarkEquity = Math.max(
    initialAccountSize,
    Number.isFinite(storedHwmEq) ? storedHwmEq : initialAccountSize,
    accountEquity,
    historicalPeakBalance
  );

  // Check if daily rollover occurred
  const dayRolledOver = Boolean(existingRiskRow && existingRiskRow.trading_day_key !== tradingDayKey);

  // Permanent overall drawdown lock NEVER clears on rollover or restart!
  const exposure = computePropFirmOpenExposureWithoutDoubleCounting({
    initialAccountSize,
    cumulativeRealizedPnl,
    dailyRealizedPnl,
    liveFloatingPnl,
    openPlannedSlRisk,
    drawdownType,
    drawdownBasis,
    dailyLossBasis,
    highWatermarkBalance,
    highWatermarkEquity
  });

  const breachedNow = exposure.currentOverallDrawdown >= maxOverallDrawdownAmount - EPSILON;
  const permanentDrawdownLocked = Boolean(existingRiskRow?.permanent_drawdown_locked || breachedNow);
  const permanentLockReason = existingRiskRow?.permanent_drawdown_locked
    ? (existingRiskRow.permanent_lock_reason || 'Maximum overall Prop Firm drawdown breached previously (permanent account lock).')
    : (breachedNow
        ? `Maximum overall ${drawdownType} ${drawdownBasis} drawdown breached ($${exposure.currentOverallDrawdown.toFixed(2)} >= $${maxOverallDrawdownAmount.toFixed(2)}). Account permanently locked.`
        : null);
  const permanentLockedAt = existingRiskRow?.permanent_locked_at || (breachedNow ? now.toISOString() : null);

  return {
    ok: true as const,
    now,
    settings,
    adaptiveConfig,
    initialAccountSize,
    accountBalance,
    accountEquity,
    drawdownType,
    drawdownBasis,
    dailyLossBasis,
    maxOverallDrawdownPct,
    maxOverallDrawdownAmount,
    dailyLossLimitAmount,
    hardDailyLimitPct,
    perTradeRiskLimit,
    highWatermarkBalance,
    highWatermarkEquity,
    cumulativeRealizedPnl,
    dailyRealizedPnl,
    liveFloatingPnl,
    openPlannedSlRisk,
    exposure,
    trades,
    openWatchers,
    tradingDayKey,
    resetBoundaryUtc,
    nextResetBoundaryUtc,
    resetMs,
    dayRolledOver,
    existingRiskRow,
    accountTableMissing,
    permanentDrawdownLocked,
    permanentLockReason,
    permanentLockedAt
  };
}

function buildSnapshotFromLoaded(params: {
  loaded: Extract<Awaited<ReturnType<typeof loadPropFirmEvaluationInputs>>, { ok: true }>;
  nominalMode: PropFirmRiskMode;
  targetBudgetPct: number;
  isStrongConditionsBoost: boolean;
  modeReason: string;
  reservedRiskAmount: number;
  dailyLossLocked: boolean;
  pausedCircuits: PropFirmWatcherCircuitState[];
  dataSource: 'supabase' | 'memory_fallback';
}): PropFirmAccountRiskSnapshot {
  const { loaded } = params;
  const { exposure } = loaded;
  const reserved = Math.max(0, params.reservedRiskAmount);

  const remainingDailyAllowance = Math.max(
    0,
    loaded.dailyLossLimitAmount - exposure.actualDailyLoss - exposure.additionalDailyOpenExposure - reserved
  );
  const remainingOverallDrawdown = Math.max(
    0,
    loaded.maxOverallDrawdownAmount - exposure.currentOverallDrawdown - exposure.additionalOverallOpenExposure - reserved
  );

  const adaptiveDailyRiskBudget = loaded.initialAccountSize * (params.targetBudgetPct / 100);
  const dailyRealizedLoss = loaded.dailyRealizedPnl < 0 ? Math.abs(loaded.dailyRealizedPnl) : 0;
  const usedAdaptiveRiskBudget = dailyRealizedLoss + exposure.openWorstCaseSlRisk + reserved;
  const remainingAdaptiveBudget = Math.max(0, adaptiveDailyRiskBudget - usedAdaptiveRiskBudget);

  const permittedTradeRiskDollar = loaded.permanentDrawdownLocked || params.dailyLossLocked || params.nominalMode === 'PAUSED'
    ? 0
    : Math.max(
        0,
        Math.min(
          loaded.perTradeRiskLimit,
          remainingDailyAllowance,
          remainingOverallDrawdown,
          remainingAdaptiveBudget
        )
      );

  const permittedRiskPct = (permittedTradeRiskDollar / loaded.initialAccountSize) * 100;

  let currentRiskMode: PropFirmRiskMode = params.nominalMode;
  let riskModeReason = params.modeReason;

  if (loaded.permanentDrawdownLocked) {
    currentRiskMode = 'PAUSED';
    riskModeReason = loaded.permanentLockReason || 'Permanent overall drawdown breach lock active.';
  } else if (params.dailyLossLocked || remainingDailyAllowance <= EPSILON) {
    currentRiskMode = 'PAUSED';
    riskModeReason = 'Trading paused: remaining daily loss allowance exhausted.';
  } else if (remainingOverallDrawdown <= EPSILON) {
    currentRiskMode = 'PAUSED';
    riskModeReason = 'Trading paused: remaining overall drawdown protection reached.';
  } else if (currentRiskMode !== 'PAUSED' && remainingAdaptiveBudget <= EPSILON) {
    currentRiskMode = 'PAUSED';
    riskModeReason = `Daily adaptive AI budget ($${adaptiveDailyRiskBudget.toFixed(2)}) fully utilized; trading paused until next session reset while staying below hard daily ceiling ($${loaded.dailyLossLimitAmount.toFixed(2)}).`;
  } else if (
    currentRiskMode === 'NORMAL' &&
    permittedTradeRiskDollar < adaptiveDailyRiskBudget - EPSILON
  ) {
    currentRiskMode = 'REDUCED';
    riskModeReason = `Permitted trade risk reduced to $${permittedTradeRiskDollar.toFixed(2)} due to remaining ${remainingOverallDrawdown < remainingDailyAllowance ? 'overall drawdown / prior usage' : 'daily / adaptive'} headroom.`;
  }

  return {
    userId: loaded.settings.user_id,
    firmName: loaded.settings.firm_name,
    accountPhase: loaded.settings.account_phase,
    initialAccountSize: Number(loaded.initialAccountSize.toFixed(2)),
    accountBalance: Number(loaded.accountBalance.toFixed(2)),
    accountEquity: Number(loaded.accountEquity.toFixed(2)),
    drawdownType: loaded.drawdownType,
    drawdownCalculationBasis: loaded.drawdownBasis,
    dailyLossCalculationBasis: loaded.dailyLossBasis,
    highWatermarkBalance: Number(loaded.highWatermarkBalance.toFixed(2)),
    highWatermarkEquity: Number(loaded.highWatermarkEquity.toFixed(2)),
    maximumDailyLoss: Number(loaded.dailyLossLimitAmount.toFixed(2)),
    actualDailyLoss: Number(exposure.actualDailyLoss.toFixed(2)),
    remainingDailyAllowance: Number(remainingDailyAllowance.toFixed(2)),
    dailyRealizedPnl: Number(loaded.dailyRealizedPnl.toFixed(2)),
    adaptiveDailyRiskBudget: Number(adaptiveDailyRiskBudget.toFixed(2)),
    adaptiveBudgetPct: Number(params.targetBudgetPct.toFixed(4)),
    usedAdaptiveRiskBudget: Number(usedAdaptiveRiskBudget.toFixed(2)),
    remainingAdaptiveBudget: Number(remainingAdaptiveBudget.toFixed(2)),
    maximumOverallDrawdown: Number(loaded.maxOverallDrawdownAmount.toFixed(2)),
    currentOverallDrawdown: Number(exposure.currentOverallDrawdown.toFixed(2)),
    remainingOverallDrawdown: Number(remainingOverallDrawdown.toFixed(2)),
    cumulativeRealizedPnl: Number(loaded.cumulativeRealizedPnl.toFixed(2)),
    liveFloatingPnl: Number(exposure.liveFloatingPnl.toFixed(2)),
    openWorstCaseExposure: Number(exposure.openWorstCaseSlRisk.toFixed(2)),
    additionalDailyOpenExposure: Number(exposure.additionalDailyOpenExposure.toFixed(2)),
    additionalOverallOpenExposure: Number(exposure.additionalOverallOpenExposure.toFixed(2)),
    reservedRiskAmount: Number(reserved.toFixed(2)),
    perTradeRiskLimit: Number(loaded.perTradeRiskLimit.toFixed(2)),
    permittedTradeRiskDollar: Number(permittedTradeRiskDollar.toFixed(4)),
    permittedRiskPct: Number(permittedRiskPct.toFixed(4)),
    currentRiskMode,
    riskModeReason,
    isStrongConditionsBoost: params.isStrongConditionsBoost,
    permanentDrawdownLocked: loaded.permanentDrawdownLocked,
    permanentLockReason: loaded.permanentLockReason,
    permanentLockedAt: loaded.permanentLockedAt,
    dailyLossLocked: params.dailyLossLocked || exposure.actualDailyLoss >= loaded.dailyLossLimitAmount - EPSILON,
    tradingDayKey: loaded.tradingDayKey,
    resetBoundaryUtc: loaded.resetBoundaryUtc.toISOString(),
    nextResetBoundaryUtc: loaded.nextResetBoundaryUtc.toISOString(),
    circuitPausedWatchers: (params.pausedCircuits || []).map(c => ({
      watcherId: c.watcher_id,
      pair: c.pair || null,
      consecutiveLosses: c.consecutive_losses,
      pauseThreshold: c.pause_threshold,
      pauseReason: c.pause_reason || null
    })),
    dataSource: params.dataSource
  };
}

/**
 * Authoritative account-wide Prop Firm risk allocator & gate.
 * Coordinates atomically across all watchers of a user account, enforces
 * overall drawdown (STATIC/TRAILING), daily loss ceiling, adaptive daily budgets,
 * and per-watcher consecutive-loss circuit breakers.
 */
export async function authorizePropFirmTradeRisk(
  params: PropFirmRiskAuthorizationParams
): Promise<PropFirmRiskAuthorizationResult> {
  const accountType = params.rawAccountType ? resolvePersistedAccountType(params.rawAccountType) : 'prop';
  if (accountType === 'personal') {
    return {
      allowed: true,
      evaluated: false,
      reasonCode: 'PERSONAL_ACCOUNT_BYPASS',
      reason: 'Personal account active.',
      permittedTradeRiskDollar: Number.POSITIVE_INFINITY,
      permittedRiskPct: 100,
      riskMode: 'NORMAL',
      snapshot: null
    };
  }

  return await withAccountRiskMutex(params.userId, async () => {
    const loaded = await loadPropFirmEvaluationInputs(params);
    if (!loaded.ok) {
      return {
        allowed: false,
        evaluated: true,
        reasonCode: loaded.reasonCode,
        reason: loaded.reason,
        blockCategory: loaded.blockCategory,
        temporaryDataUnavailable: loaded.temporaryDataUnavailable,
        permittedTradeRiskDollar: 0,
        permittedRiskPct: 0,
        riskMode: 'PAUSED',
        snapshot: null
      };
    }

    const nowMs = loaded.now.getTime();
    const activeReservationsTotal = activeMemoryReservedAmount(params.userId, nowMs);
    const dbReserved =
      loaded.existingRiskRow?.reservation_expires_at &&
      new Date(loaded.existingRiskRow.reservation_expires_at).getTime() > nowMs
        ? Number(loaded.existingRiskRow.reserved_risk_amount || 0)
        : 0;
    const effectiveReserved = Math.max(activeReservationsTotal, loaded.dayRolledOver ? 0 : dbReserved);

    let circuitState: PropFirmWatcherCircuitState | null = null;
    let circuitTableMissing = loaded.accountTableMissing;
    if (params.watcherId) {
      const cRes = await fetchWatcherCircuitState(
        params.supabase,
        params.userId,
        params.watcherId,
        loaded.adaptiveConfig.consecutiveLossPauseThreshold
      );
      circuitState = cRes.state;
      circuitTableMissing = circuitTableMissing || cRes.tableMissing;
    }

    const dailyLossLocked = loaded.exposure.actualDailyLoss >= loaded.dailyLossLimitAmount - EPSILON;
    const yesterdayClosedNegative = hadPriorLossesOnLastActiveDay(loaded.trades, loaded.resetMs);

    // Check if circuit breaker is paused and whether BOTH fresh valid setup AND healthy risk reassessment allow resume
    let effectiveCircuitPaused = Boolean(circuitState?.paused);
    let resumedCircuitThisScan = false;
    if (effectiveCircuitPaused && circuitState) {
      const hasFreshValidSetup = Boolean(params.marketQuality?.hasFreshValidSetup);
      const marketAllows =
        params.marketQuality?.spreadOk !== false &&
        params.marketQuality?.newsClear !== false &&
        !(typeof params.marketQuality?.qualityScore === 'number' && params.marketQuality.qualityScore < 75);
      const riskAllows =
        !loaded.permanentDrawdownLocked &&
        !dailyLossLocked &&
        loaded.maxOverallDrawdownAmount - loaded.exposure.currentOverallDrawdown - loaded.exposure.additionalOverallOpenExposure - effectiveReserved > EPSILON &&
        loaded.dailyLossLimitAmount - loaded.exposure.actualDailyLoss - loaded.exposure.additionalDailyOpenExposure - effectiveReserved > EPSILON;

      if (hasFreshValidSetup && marketAllows && riskAllows) {
        effectiveCircuitPaused = false;
        resumedCircuitThisScan = true;
      }
    }

    const budgetSelection = resolveAdaptiveBudgetSelection({
      adaptiveConfig: loaded.adaptiveConfig,
      hardDailyLimitPct: loaded.hardDailyLimitPct,
      dailyLossToday: loaded.exposure.actualDailyLoss,
      dailyLossLimitAmount: loaded.dailyLossLimitAmount,
      currentOverallDrawdown: loaded.exposure.currentOverallDrawdown,
      maxOverallDrawdownAmount: loaded.maxOverallDrawdownAmount,
      consecutiveLosses: circuitState?.consecutive_losses ?? 0,
      circuitPaused: effectiveCircuitPaused,
      permanentDrawdownLocked: loaded.permanentDrawdownLocked,
      dailyLossLocked,
      yesterdayClosedNegative,
      marketQuality: params.marketQuality
    });

    const pausedCircuits = await fetchUserPausedCircuits(params.supabase, params.userId);
    let snapshot = buildSnapshotFromLoaded({
      loaded,
      nominalMode: budgetSelection.nominalMode,
      targetBudgetPct: budgetSelection.targetBudgetPct,
      isStrongConditionsBoost: budgetSelection.isStrongConditionsBoost,
      modeReason: budgetSelection.modeReason,
      reservedRiskAmount: effectiveReserved,
      dailyLossLocked,
      pausedCircuits,
      dataSource: loaded.accountTableMissing ? 'memory_fallback' : 'supabase'
    });

    // Persist HWM / permanent overall drawdown lock / daily reset transition atomically
    const proposedRisk = Number.isFinite(params.proposedTradeRisk) ? Math.max(0, Number(params.proposedTradeRisk)) : 0;

    // Persist state before checking trade rejection so permanent locks and rollovers survive
    const basePersistRow: PersistedAccountRiskRow = {
      user_id: params.userId,
      initial_account_size: loaded.initialAccountSize,
      drawdown_type: loaded.drawdownType,
      drawdown_calculation_basis: loaded.drawdownBasis,
      max_overall_drawdown_pct: loaded.maxOverallDrawdownPct,
      max_overall_drawdown_amount: loaded.maxOverallDrawdownAmount,
      current_overall_drawdown: snapshot.currentOverallDrawdown,
      remaining_overall_drawdown: snapshot.remainingOverallDrawdown,
      high_watermark_balance: loaded.highWatermarkBalance,
      high_watermark_equity: loaded.highWatermarkEquity,
      cumulative_realized_pnl: loaded.cumulativeRealizedPnl,
      permanent_drawdown_locked: loaded.permanentDrawdownLocked,
      permanent_lock_reason: loaded.permanentLockReason,
      permanent_locked_at: loaded.permanentLockedAt,
      trading_day_key: loaded.tradingDayKey,
      reset_boundary_utc: loaded.resetBoundaryUtc.toISOString(),
      next_reset_boundary_utc: loaded.nextResetBoundaryUtc.toISOString(),
      daily_loss_limit_amount: loaded.dailyLossLimitAmount,
      actual_daily_loss: snapshot.actualDailyLoss,
      remaining_daily_allowance: snapshot.remainingDailyAllowance,
      adaptive_budget_pct_today: snapshot.adaptiveBudgetPct,
      adaptive_budget_amount_today: snapshot.adaptiveDailyRiskBudget,
      used_adaptive_risk_today: snapshot.usedAdaptiveRiskBudget,
      remaining_adaptive_budget: snapshot.remainingAdaptiveBudget,
      open_worst_case_exposure: snapshot.openWorstCaseExposure,
      reserved_risk_amount: effectiveReserved,
      reservation_expires_at: effectiveReserved > 0 ? (loaded.existingRiskRow?.reservation_expires_at || new Date(nowMs + DEFAULT_RESERVATION_TTL_MS).toISOString()) : null,
      risk_mode: snapshot.currentRiskMode,
      risk_mode_reason: snapshot.riskModeReason,
      last_daily_reset_at: loaded.dayRolledOver ? loaded.now.toISOString() : (loaded.existingRiskRow?.last_daily_reset_at || loaded.now.toISOString()),
      version: loaded.existingRiskRow?.version ?? 0,
      updated_at: loaded.now.toISOString()
    };

    const syncRes = await persistAccountRiskRowCAS(
      params.supabase,
      basePersistRow,
      loaded.existingRiskRow ? (loaded.existingRiskRow.version ?? 0) : null,
      loaded.accountTableMissing
    );
    if (!syncRes.success && syncRes.conflict) {
      return {
        allowed: false,
        evaluated: true,
        reasonCode: 'RESERVATION_CONFLICT',
        reason: 'Concurrent Prop Firm account risk allocation detected (fail closed). Retry on next scan.',
        blockCategory: 'RESERVATION_CONFLICT',
        temporaryDataUnavailable: true,
        permittedTradeRiskDollar: 0,
        permittedRiskPct: 0,
        riskMode: 'PAUSED',
        snapshot
      };
    }

    // Also update settings HWM when trailing HWM climbed
    if (
      params.supabase &&
      (loaded.highWatermarkBalance > Number(loaded.settings.high_watermark_balance ?? 0) ||
        loaded.highWatermarkEquity > Number(loaded.settings.high_watermark_equity ?? 0))
    ) {
      try {
        await params.supabase
          .from('prop_firm_settings')
          .update({
            high_watermark_balance: loaded.highWatermarkBalance,
            high_watermark_equity: loaded.highWatermarkEquity,
            updated_at: loaded.now.toISOString()
          })
          .eq('user_id', params.userId);
      } catch {
        // non-fatal mirror update
      }
    }

    // Evaluate blocking conditions
    if (loaded.permanentDrawdownLocked) {
      return {
        allowed: false,
        evaluated: true,
        reasonCode: 'OVERALL_DRAWDOWN_BREACHED',
        reason: loaded.permanentLockReason || 'Prop Firm overall maximum drawdown breached. Account is permanently locked.',
        blockCategory: 'OVERALL_DRAWDOWN_BREACHED',
        permittedTradeRiskDollar: 0,
        permittedRiskPct: 0,
        riskMode: 'PAUSED',
        snapshot,
        circuitState
      };
    }

    if (effectiveCircuitPaused) {
      return {
        allowed: false,
        evaluated: true,
        reasonCode: 'CONSECUTIVE_LOSS_CIRCUIT_PAUSED',
        reason: circuitState?.pause_reason || `Watcher paused after ${circuitState?.consecutive_losses ?? loaded.adaptiveConfig.consecutiveLossPauseThreshold} consecutive losses. Requires a fresh valid setup and passing risk reassessment.`,
        blockCategory: 'CONSECUTIVE_LOSS_CIRCUIT_PAUSED',
        permittedTradeRiskDollar: 0,
        permittedRiskPct: 0,
        riskMode: 'PAUSED',
        snapshot,
        circuitState
      };
    }

    if (dailyLossLocked) {
      return {
        allowed: false,
        evaluated: true,
        reasonCode: 'DAILY_LOSS_LIMIT_REACHED',
        reason: `Prop Firm maximum daily loss ceiling ($${loaded.dailyLossLimitAmount.toFixed(2)}) reached.`,
        blockCategory: 'DAILY_DRAWDOWN_LIMIT',
        permittedTradeRiskDollar: 0,
        permittedRiskPct: 0,
        riskMode: 'PAUSED',
        snapshot,
        circuitState
      };
    }

    if (snapshot.permittedTradeRiskDollar <= EPSILON) {
      const zeroCode =
        snapshot.remainingOverallDrawdown <= EPSILON
          ? 'OVERALL_DRAWDOWN_HEADROOM_EXHAUSTED'
          : snapshot.remainingDailyAllowance <= EPSILON
          ? 'DAILY_LOSS_ALLOWANCE_EXHAUSTED'
          : 'ADAPTIVE_DAILY_BUDGET_EXHAUSTED';
      const zeroCat =
        snapshot.remainingOverallDrawdown <= EPSILON
          ? 'MAX_DRAWDOWN_LIMIT'
          : snapshot.remainingDailyAllowance <= EPSILON
          ? 'DAILY_DRAWDOWN_LIMIT'
          : 'ADAPTIVE_DAILY_BUDGET_LIMIT';
      return {
        allowed: false,
        evaluated: true,
        reasonCode: zeroCode,
        reason: snapshot.riskModeReason,
        blockCategory: zeroCat,
        permittedTradeRiskDollar: 0,
        permittedRiskPct: 0,
        riskMode: 'PAUSED',
        snapshot,
        circuitState
      };
    }

    if (proposedRisk > snapshot.permittedTradeRiskDollar + EPSILON) {
      // Determine specific limiting ceiling
      let reasonCode = 'ADAPTIVE_DAILY_BUDGET_EXCEEDED';
      let blockCategory: PropFirmRiskAuthorizationResult['blockCategory'] = 'ADAPTIVE_DAILY_BUDGET_LIMIT';
      let reason = `Proposed trade risk ($${proposedRisk.toFixed(2)}) exceeds remaining adaptive daily AI budget ($${snapshot.remainingAdaptiveBudget.toFixed(2)} of $${snapshot.adaptiveDailyRiskBudget.toFixed(2)}).`;

      if (proposedRisk > snapshot.remainingOverallDrawdown + EPSILON && snapshot.remainingOverallDrawdown <= snapshot.remainingDailyAllowance + EPSILON && snapshot.remainingOverallDrawdown <= snapshot.remainingAdaptiveBudget + EPSILON) {
        reasonCode = 'MAX_DRAWDOWN_HEADROOM_EXCEEDED';
        blockCategory = 'MAX_DRAWDOWN_LIMIT';
        reason = `Proposed trade risk ($${proposedRisk.toFixed(2)}) would breach remaining overall ${loaded.drawdownType} drawdown allowance ($${snapshot.remainingOverallDrawdown.toFixed(2)}).`;
      } else if (proposedRisk > snapshot.remainingDailyAllowance + EPSILON && snapshot.remainingDailyAllowance <= snapshot.remainingAdaptiveBudget + EPSILON) {
        reasonCode = 'DAILY_LOSS_ALLOWANCE_EXCEEDED';
        blockCategory = 'DAILY_DRAWDOWN_LIMIT';
        reason = `Proposed trade risk ($${proposedRisk.toFixed(2)}) exceeds remaining daily loss allowance ($${snapshot.remainingDailyAllowance.toFixed(2)}).`;
      } else if (proposedRisk > loaded.perTradeRiskLimit + EPSILON && loaded.perTradeRiskLimit <= snapshot.permittedTradeRiskDollar + EPSILON) {
        reasonCode = 'RISK_PER_TRADE_EXCEEDED';
        blockCategory = 'RISK_PER_TRADE_LIMIT';
        reason = `Proposed trade risk ($${proposedRisk.toFixed(2)}) exceeds configured risk per trade ($${loaded.perTradeRiskLimit.toFixed(2)}).`;
      }

      return {
        allowed: false,
        evaluated: true,
        reasonCode,
        reason,
        blockCategory,
        permittedTradeRiskDollar: snapshot.permittedTradeRiskDollar,
        permittedRiskPct: snapshot.permittedRiskPct,
        riskMode: snapshot.currentRiskMode,
        snapshot,
        circuitState
      };
    }

    // Reserve slot atomically if requested and proposedRisk > 0
    let reservationToken: string | null = null;
    if (params.reserveSlot && proposedRisk > 0) {
      reservationToken = `pf-res-${params.userId}-${params.watcherId || 'acct'}-${nowMs}-${Math.random().toString(36).slice(2, 8)}`;
      const expiresAtIso = new Date(nowMs + DEFAULT_RESERVATION_TTL_MS).toISOString();
      getReservationStore().set(reservationToken, {
        token: reservationToken,
        userId: params.userId,
        watcherId: params.watcherId || 'acct',
        amount: proposedRisk,
        expiresAtMs: nowMs + DEFAULT_RESERVATION_TTL_MS
      });

      const nextReserved = effectiveReserved + proposedRisk;
      const latestRow = getAccountMemoryStore().get(params.userId) || basePersistRow;
      const reserveRes = await persistAccountRiskRowCAS(
        params.supabase,
        {
          ...latestRow,
          reserved_risk_amount: nextReserved,
          reservation_expires_at: expiresAtIso,
          updated_at: new Date(nowMs).toISOString()
        },
        latestRow.version ?? 0,
        loaded.accountTableMissing
      );
      if (!reserveRes.success) {
        getReservationStore().delete(reservationToken);
        return {
          allowed: false,
          evaluated: true,
          reasonCode: 'RESERVATION_CONFLICT',
          reason: reserveRes.error || 'Failed to acquire atomic Prop Firm risk reservation slot.',
          blockCategory: 'RESERVATION_CONFLICT',
          temporaryDataUnavailable: true,
          permittedTradeRiskDollar: snapshot.permittedTradeRiskDollar,
          permittedRiskPct: snapshot.permittedRiskPct,
          riskMode: snapshot.currentRiskMode,
          snapshot,
          circuitState
        };
      }

      snapshot = buildSnapshotFromLoaded({
        loaded,
        nominalMode: budgetSelection.nominalMode,
        targetBudgetPct: budgetSelection.targetBudgetPct,
        isStrongConditionsBoost: budgetSelection.isStrongConditionsBoost,
        modeReason: budgetSelection.modeReason,
        reservedRiskAmount: nextReserved,
        dailyLossLocked,
        pausedCircuits,
        dataSource: reserveRes.dataSource
      });
    }

    // If paused watcher passed both fresh valid setup & healthy risk reassessment, unpause into CAUTIOUS mode
    if (resumedCircuitThisScan && circuitState) {
      const updatedCircuit: PropFirmWatcherCircuitState = {
        ...circuitState,
        paused: false,
        pause_reason: null,
        last_reassessed_at: loaded.now.toISOString(),
        reassessment_passed: true,
        updated_at: loaded.now.toISOString()
      };
      await upsertWatcherCircuitState(params.supabase, updatedCircuit, circuitTableMissing);
      circuitState = updatedCircuit;
    }

    return {
      allowed: true,
      evaluated: true,
      reasonCode: 'PROP_FIRM_RISK_AUTHORIZED',
      reason: snapshot.riskModeReason,
      reservationToken,
      permittedTradeRiskDollar: snapshot.permittedTradeRiskDollar,
      permittedRiskPct: snapshot.permittedRiskPct,
      riskMode: snapshot.currentRiskMode,
      snapshot,
      circuitState
    };
  });
}

/**
 * Updates cumulative Prop Firm account drawdown, high watermarks, permanent lockouts,
 * and per-watcher consecutive-loss circuit breaker when a trade closes.
 */
export async function recordPropFirmTradeClosure(params: {
  supabase: any;
  userId: string;
  watcherId: string;
  pair?: string | null;
  strategyKey?: string | null;
  tradeId?: string | null;
  outcome: string;
  netPnl?: number | null;
  rawAccountType?: string | null;
  closedAt?: string | null;
  propFirmSettings?: PropFirmSettings | null;
  runtimeOverride?: PropFirmRiskAuthorizationParams['runtimeOverride'];
}): Promise<{
  evaluated: boolean;
  permanentDrawdownLocked: boolean;
  circuitPaused: boolean;
  consecutiveLosses: number;
  snapshot: PropFirmAccountRiskSnapshot | null;
}> {
  const accountType = params.rawAccountType ? resolvePersistedAccountType(params.rawAccountType) : 'prop';
  if (accountType === 'personal') {
    return {
      evaluated: false,
      permanentDrawdownLocked: false,
      circuitPaused: false,
      consecutiveLosses: 0,
      snapshot: null
    };
  }

  return await withAccountRiskMutex(params.userId, async () => {
    const loaded = await loadPropFirmEvaluationInputs({
      supabase: params.supabase,
      userId: params.userId,
      propFirmSettings: params.propFirmSettings,
      runtimeOverride: params.runtimeOverride
    });

    const defaultThreshold = loaded.ok ? loaded.adaptiveConfig.consecutiveLossPauseThreshold : 2;
    const { state: currentCircuit, tableMissing: circuitTableMissing } = await fetchWatcherCircuitState(
      params.supabase,
      params.userId,
      params.watcherId,
      defaultThreshold
    );

    const normOutcome = normalizeOutcome(params.outcome);
    let nextLosses = currentCircuit.consecutive_losses || 0;
    let nextPaused = Boolean(currentCircuit.paused);
    let nextPauseReason = currentCircuit.pause_reason || null;
    let nextPausedAt = currentCircuit.paused_at || null;
    let reassessmentPassed = currentCircuit.reassessment_passed;

    if (params.tradeId && currentCircuit.last_trade_id === params.tradeId) {
      // Idempotent guard: already processed this trade closure
    } else if (normOutcome === 'LOSS') {
      nextLosses += 1;
      reassessmentPassed = false;
      if (nextLosses >= defaultThreshold) {
        nextPaused = true;
        nextPauseReason = `Paused by consecutive-loss circuit breaker (${nextLosses} consecutive losses >= threshold ${defaultThreshold}). Requires a fresh valid setup and passing risk reassessment.`;
        nextPausedAt = params.closedAt || new Date().toISOString();
      }
    } else if (normOutcome === 'WIN' || normOutcome === 'BREAKEVEN') {
      nextLosses = 0;
      nextPaused = false;
      nextPauseReason = null;
      nextPausedAt = null;
      reassessmentPassed = true;
    }

    const updatedCircuit: PropFirmWatcherCircuitState = {
      ...currentCircuit,
      user_id: params.userId,
      watcher_id: params.watcherId,
      pair: params.pair || currentCircuit.pair || null,
      strategy_key: params.strategyKey || currentCircuit.strategy_key || null,
      consecutive_losses: nextLosses,
      pause_threshold: defaultThreshold,
      paused: nextPaused,
      pause_reason: nextPauseReason,
      paused_at: nextPausedAt,
      last_trade_id: params.tradeId || currentCircuit.last_trade_id || null,
      last_trade_outcome: normOutcome,
      last_trade_closed_at: params.closedAt || new Date().toISOString(),
      reassessment_passed: reassessmentPassed,
      updated_at: new Date().toISOString()
    };
    await upsertWatcherCircuitState(params.supabase, updatedCircuit, circuitTableMissing);

    if (!loaded.ok) {
      return {
        evaluated: true,
        permanentDrawdownLocked: false,
        circuitPaused: nextPaused,
        consecutiveLosses: nextLosses,
        snapshot: null
      };
    }

    const dailyLossLocked = loaded.exposure.actualDailyLoss >= loaded.dailyLossLimitAmount - EPSILON;
    const yesterdayClosedNegative = hadPriorLossesOnLastActiveDay(loaded.trades, loaded.resetMs);
    const budgetSelection = resolveAdaptiveBudgetSelection({
      adaptiveConfig: loaded.adaptiveConfig,
      hardDailyLimitPct: loaded.hardDailyLimitPct,
      dailyLossToday: loaded.exposure.actualDailyLoss,
      dailyLossLimitAmount: loaded.dailyLossLimitAmount,
      currentOverallDrawdown: loaded.exposure.currentOverallDrawdown,
      maxOverallDrawdownAmount: loaded.maxOverallDrawdownAmount,
      consecutiveLosses: nextLosses,
      circuitPaused: nextPaused,
      permanentDrawdownLocked: loaded.permanentDrawdownLocked,
      dailyLossLocked,
      yesterdayClosedNegative
    });

    const pausedCircuits = await fetchUserPausedCircuits(params.supabase, params.userId);
    const snapshot = buildSnapshotFromLoaded({
      loaded,
      nominalMode: budgetSelection.nominalMode,
      targetBudgetPct: budgetSelection.targetBudgetPct,
      isStrongConditionsBoost: budgetSelection.isStrongConditionsBoost,
      modeReason: budgetSelection.modeReason,
      reservedRiskAmount: activeMemoryReservedAmount(params.userId, loaded.now.getTime()),
      dailyLossLocked,
      pausedCircuits,
      dataSource: loaded.accountTableMissing ? 'memory_fallback' : 'supabase'
    });

    const row: PersistedAccountRiskRow = {
      user_id: params.userId,
      initial_account_size: loaded.initialAccountSize,
      drawdown_type: loaded.drawdownType,
      drawdown_calculation_basis: loaded.drawdownBasis,
      max_overall_drawdown_pct: loaded.maxOverallDrawdownPct,
      max_overall_drawdown_amount: loaded.maxOverallDrawdownAmount,
      current_overall_drawdown: snapshot.currentOverallDrawdown,
      remaining_overall_drawdown: snapshot.remainingOverallDrawdown,
      high_watermark_balance: loaded.highWatermarkBalance,
      high_watermark_equity: loaded.highWatermarkEquity,
      cumulative_realized_pnl: loaded.cumulativeRealizedPnl,
      permanent_drawdown_locked: loaded.permanentDrawdownLocked,
      permanent_lock_reason: loaded.permanentLockReason,
      permanent_locked_at: loaded.permanentLockedAt,
      trading_day_key: loaded.tradingDayKey,
      reset_boundary_utc: loaded.resetBoundaryUtc.toISOString(),
      next_reset_boundary_utc: loaded.nextResetBoundaryUtc.toISOString(),
      daily_loss_limit_amount: loaded.dailyLossLimitAmount,
      actual_daily_loss: snapshot.actualDailyLoss,
      remaining_daily_allowance: snapshot.remainingDailyAllowance,
      adaptive_budget_pct_today: snapshot.adaptiveBudgetPct,
      adaptive_budget_amount_today: snapshot.adaptiveDailyRiskBudget,
      used_adaptive_risk_today: snapshot.usedAdaptiveRiskBudget,
      remaining_adaptive_budget: snapshot.remainingAdaptiveBudget,
      open_worst_case_exposure: snapshot.openWorstCaseExposure,
      reserved_risk_amount: snapshot.reservedRiskAmount,
      reservation_expires_at: loaded.existingRiskRow?.reservation_expires_at || null,
      risk_mode: snapshot.currentRiskMode,
      risk_mode_reason: snapshot.riskModeReason,
      last_daily_reset_at: loaded.existingRiskRow?.last_daily_reset_at || loaded.now.toISOString(),
      version: loaded.existingRiskRow?.version ?? 0,
      updated_at: loaded.now.toISOString()
    };

    await persistAccountRiskRowCAS(
      params.supabase,
      row,
      loaded.existingRiskRow ? (loaded.existingRiskRow.version ?? 0) : null,
      loaded.accountTableMissing
    );

    if (
      params.supabase &&
      (loaded.highWatermarkBalance > Number(loaded.settings.high_watermark_balance ?? 0) ||
        loaded.highWatermarkEquity > Number(loaded.settings.high_watermark_equity ?? 0))
    ) {
      try {
        await params.supabase
          .from('prop_firm_settings')
          .update({
            high_watermark_balance: loaded.highWatermarkBalance,
            high_watermark_equity: loaded.highWatermarkEquity,
            updated_at: loaded.now.toISOString()
          })
          .eq('user_id', params.userId);
      } catch {
        // non-fatal mirror update
      }
    }

    return {
      evaluated: true,
      permanentDrawdownLocked: loaded.permanentDrawdownLocked,
      circuitPaused: nextPaused,
      consecutiveLosses: nextLosses,
      snapshot
    };
  });
}

/**
 * Read-safe Prop Firm live risk dashboard snapshot returning all required risk,
 * adaptive budget, overall drawdown, and mode/reason metrics without side-effects.
 */
export async function getPropFirmRiskDashboardSnapshot(params: {
  supabase: any;
  userId: string;
  marketPricesBySymbol?: Record<string, number>;
  propFirmSettings?: PropFirmSettings | null;
  marketQuality?: AdaptiveMarketQualityContext;
  runtimeOverride?: PropFirmRiskAuthorizationParams['runtimeOverride'];
}): Promise<{ success: boolean; error?: string; snapshot: PropFirmAccountRiskSnapshot | null }> {
  const loaded = await loadPropFirmEvaluationInputs({
    supabase: params.supabase,
    userId: params.userId,
    marketPricesBySymbol: params.marketPricesBySymbol,
    propFirmSettings: params.propFirmSettings,
    runtimeOverride: params.runtimeOverride
  });

  if (!loaded.ok) {
    return {
      success: false,
      error: loaded.reason,
      snapshot: null
    };
  }

  const nowMs = loaded.now.getTime();
  const reserved = Math.max(
    activeMemoryReservedAmount(params.userId, nowMs),
    loaded.existingRiskRow?.reservation_expires_at &&
      new Date(loaded.existingRiskRow.reservation_expires_at).getTime() > nowMs &&
      !loaded.dayRolledOver
      ? Number(loaded.existingRiskRow.reserved_risk_amount || 0)
      : 0
  );

  const pausedCircuits = await fetchUserPausedCircuits(params.supabase, params.userId);
  const dailyLossLocked = loaded.exposure.actualDailyLoss >= loaded.dailyLossLimitAmount - EPSILON;
  const yesterdayClosedNegative = hadPriorLossesOnLastActiveDay(loaded.trades, loaded.resetMs);

  const maxCircuitStreak = pausedCircuits.reduce((max, c) => Math.max(max, c.consecutive_losses || 0), 0);
  const anyAccountWatcherPaused = pausedCircuits.length > 0 && loaded.openWatchers.length === 0 && maxCircuitStreak > 0;

  const budgetSelection = resolveAdaptiveBudgetSelection({
    adaptiveConfig: loaded.adaptiveConfig,
    hardDailyLimitPct: loaded.hardDailyLimitPct,
    dailyLossToday: loaded.exposure.actualDailyLoss,
    dailyLossLimitAmount: loaded.dailyLossLimitAmount,
    currentOverallDrawdown: loaded.exposure.currentOverallDrawdown,
    maxOverallDrawdownAmount: loaded.maxOverallDrawdownAmount,
    consecutiveLosses: maxCircuitStreak,
    circuitPaused: anyAccountWatcherPaused,
    permanentDrawdownLocked: loaded.permanentDrawdownLocked,
    dailyLossLocked,
    yesterdayClosedNegative,
    marketQuality: params.marketQuality
  });

  const snapshot = buildSnapshotFromLoaded({
    loaded,
    nominalMode: budgetSelection.nominalMode,
    targetBudgetPct: budgetSelection.targetBudgetPct,
    isStrongConditionsBoost: budgetSelection.isStrongConditionsBoost,
    modeReason: budgetSelection.modeReason,
    reservedRiskAmount: reserved,
    dailyLossLocked,
    pausedCircuits,
    dataSource: loaded.accountTableMissing ? 'memory_fallback' : 'supabase'
  });

  return {
    success: true,
    snapshot
  };
}
