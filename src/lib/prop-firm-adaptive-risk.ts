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

export type PropFirmRiskMode = 'NORMAL' | 'CAUTIOUS' | 'SURVIVAL' | 'REDUCED' | 'PAUSED';

export interface DailyPnlHistoryEntry {
  dayKey: string;
  realizedPnl: number;
  dayEndUtc: string;
  tradeCount: number;
}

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
  dailyStartBalance: number;
  dailyStartEquity: number;
  aiHardDailyCeilingPct: number;
  aiHardDailyCeilingAmount: number;
  remainingAiDailyCeiling: number;
  adaptiveDailyRiskBudget: number;
  adaptiveBudgetPct: number;
  usedAdaptiveRiskBudget: number;
  remainingAdaptiveBudget: number;
  rollingFiveDayLossCapPct: number;
  rollingFiveDayLossCapAmount: number;
  rollingFiveDayPnl: number;
  rollingFiveDayLoss: number;
  remainingRollingFiveDayAllowance: number;
  rollingFiveDayPaused: boolean;
  dailyPnlHistory: DailyPnlHistoryEntry[];
  overallDrawdownPausePct: number;
  overallDrawdownPauseAmount: number;
  remainingDrawdownSafetyBuffer: number;
  drawdownSafetyPaused: boolean;
  drawdownSafetyPauseReason: string | null;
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
  accountConsecutiveLosses: number;
  accountConsecutiveLossThreshold: number;
  accountStreakPaused: boolean;
  accountStreakPauseReason: string | null;
  consecutiveRedDays: number;
  cooldownUntil: string | null;
  cooldownActive: boolean;
  recoveryAuthorizedAt: string | null;
  recoveryAuthorizedBy: string | null;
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
    | 'OVERALL_DRAWDOWN_SAFETY_PAUSE'
    | 'MAX_DRAWDOWN_LIMIT'
    | 'DAILY_DRAWDOWN_LIMIT'
    | 'AI_DAILY_CEILING_LIMIT'
    | 'ADAPTIVE_DAILY_BUDGET_LIMIT'
    | 'ROLLING_FIVE_DAY_LIMIT'
    | 'ACCOUNT_CONSECUTIVE_LOSS_PAUSE'
    | 'CONSECUTIVE_RED_DAY_COOLDOWN'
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
  // Extended four-layer protection fields (gracefully stripped if SQL migration not yet run)
  daily_start_balance?: number | null;
  daily_start_equity?: number | null;
  rolling_five_day_pnl?: number | null;
  rolling_five_day_loss?: number | null;
  daily_pnl_history?: DailyPnlHistoryEntry[] | null;
  account_consecutive_losses?: number | null;
  account_streak_paused?: boolean | null;
  account_streak_pause_reason?: string | null;
  account_streak_paused_at?: string | null;
  consecutive_red_days?: number | null;
  cooldown_until?: string | null;
  drawdown_safety_paused?: boolean | null;
  drawdown_safety_pause_reason?: string | null;
  drawdown_safety_paused_at?: string | null;
  drawdown_pause_authorized_dd_pct?: number | null;
  account_recovery_reset_at?: string | null;
  recovery_authorized_at?: string | null;
  recovery_authorized_by?: string | null;
  recovery_authorization_note?: string | null;
}

const EXTENDED_ACCOUNT_RISK_COLUMNS = [
  'daily_start_balance',
  'daily_start_equity',
  'rolling_five_day_pnl',
  'rolling_five_day_loss',
  'daily_pnl_history',
  'account_consecutive_losses',
  'account_streak_paused',
  'account_streak_pause_reason',
  'account_streak_paused_at',
  'consecutive_red_days',
  'cooldown_until',
  'drawdown_safety_paused',
  'drawdown_safety_pause_reason',
  'drawdown_safety_paused_at',
  'drawdown_pause_authorized_dd_pct',
  'account_recovery_reset_at',
  'recovery_authorized_at',
  'recovery_authorized_by',
  'recovery_authorization_note'
] as const;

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

function isMissingExtendedColumnError(err: any): boolean {
  if (!err) return false;
  const code = String(err.code || '').toUpperCase();
  const msg = String(err.message || err || '').toLowerCase();
  if (code === '42703' || code === 'PGRST204' || msg.includes('could not find the') || msg.includes('column')) {
    return EXTENDED_ACCOUNT_RISK_COLUMNS.some(col => msg.includes(col)) || msg.includes('risk_mode');
  }
  return false;
}

function stripExtendedAccountRiskColumns(row: PersistedAccountRiskRow): Record<string, any> {
  const copy: Record<string, any> = { ...row };
  for (const col of EXTENDED_ACCOUNT_RISK_COLUMNS) {
    delete copy[col];
  }
  // If database constraint hasn't been widened to 'SURVIVAL' yet, map safely to 'CAUTIOUS'
  if (copy.risk_mode === 'SURVIVAL') {
    copy.risk_mode = 'CAUTIOUS';
  }
  return copy;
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
  const rawGross =
    trade?.gross_pnl !== null && trade?.gross_pnl !== undefined && Number.isFinite(Number(trade.gross_pnl))
      ? Number(trade.gross_pnl)
      : trade?.pnl !== null && trade?.pnl !== undefined && Number.isFinite(Number(trade.pnl))
        ? Number(trade.pnl)
        : null;
  if (rawGross !== null) {
    const costs =
      Math.abs(Number(trade.commission) || 0) +
      Math.abs(Number(trade.fees) || 0) +
      (Number(trade.swap) < 0 ? Math.abs(Number(trade.swap)) : -(Number(trade.swap) || 0));
    return rawGross - costs;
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

interface RecoveryAuditFallbackRecord {
  accountRecoveryResetAt: string;
  authorizedAt: string;
  authorizedBy: string | null;
  note: string | null;
  drawdownPauseAuthorizedDdPct: number | null;
}

async function fetchRecoveryAuditFallback(
  supabase: any,
  userId: string
): Promise<RecoveryAuditFallbackRecord | null> {
  if (!supabase || !userId) return null;
  try {
    const { data, error } = await supabase
      .from('system_health_logs')
      .select('status, message, created_at')
      .in('status', ['ADMIN_PROP_FIRM_RECOVERY', 'PROP_FIRM_RECOVERY_STATE'])
      .order('created_at', { ascending: false })
      .limit(50);

    if (error || !Array.isArray(data)) return null;

    let newest: RecoveryAuditFallbackRecord | null = null;
    let newestMs = -1;

    for (const row of data) {
      if (typeof row?.message !== 'string') continue;
      let parsed: any = null;
      try {
        parsed = JSON.parse(row.message);
      } catch {
        continue;
      }
      if (!parsed || parsed.userId !== userId) continue;
      const resetTs = String(
        parsed.accountRecoveryResetAt || parsed.authorizedAt || row.created_at || ''
      ).trim();
      const ms = resetTs ? Date.parse(resetTs) : NaN;
      if (!Number.isFinite(ms)) continue;
      if (ms > newestMs) {
        newestMs = ms;
        newest = {
          accountRecoveryResetAt: resetTs,
          authorizedAt: String(parsed.authorizedAt || resetTs),
          authorizedBy: typeof parsed.authorizedBy === 'string' ? parsed.authorizedBy : null,
          note: typeof parsed.note === 'string' ? parsed.note : null,
          drawdownPauseAuthorizedDdPct:
            typeof parsed.drawdownPauseAuthorizedDdPct === 'number' &&
            Number.isFinite(parsed.drawdownPauseAuthorizedDdPct)
              ? parsed.drawdownPauseAuthorizedDdPct
              : null,
        };
      }
    }

    return newest;
  } catch {
    return null;
  }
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
        const auditFallback = await fetchRecoveryAuditFallback(supabase, userId);
        if (auditFallback && (!mem?.account_recovery_reset_at || Date.parse(auditFallback.accountRecoveryResetAt) > Date.parse(mem.account_recovery_reset_at))) {
          const hydratedMem = {
            ...(mem || ({ user_id: userId } as any)),
            account_recovery_reset_at: auditFallback.accountRecoveryResetAt,
            recovery_authorized_at: auditFallback.authorizedAt,
            recovery_authorized_by: auditFallback.authorizedBy,
            recovery_authorization_note: auditFallback.note,
          } as PersistedAccountRiskRow;
          getAccountMemoryStore().set(userId, hydratedMem);
          return { row: hydratedMem, tableMissing: true, error: null };
        }
        return { row: mem, tableMissing: true, error: null };
      }
      return { row: mem, tableMissing: false, error: error.message || String(error) };
    }
    if (data) {
      // Preserve in-memory extended fields only when the DB schema omits those extended columns
      const merged: PersistedAccountRiskRow = {
        ...(mem || ({} as any)),
        ...(data as PersistedAccountRiskRow),
      };
      for (const col of EXTENDED_ACCOUNT_RISK_COLUMNS) {
        if ((data as any)[col] !== undefined) {
          (merged as any)[col] = (data as any)[col];
        } else if (mem && (mem as any)[col] !== undefined) {
          (merged as any)[col] = (mem as any)[col];
        }
      }

      const hasExtendedRecoveryCol = (data as any).account_recovery_reset_at !== undefined;
      if (!hasExtendedRecoveryCol || !merged.account_recovery_reset_at) {
        const auditFallback = await fetchRecoveryAuditFallback(supabase, userId);
        if (auditFallback) {
          const currentResetMs = merged.account_recovery_reset_at ? Date.parse(merged.account_recovery_reset_at) : NaN;
          const fallbackMs = Date.parse(auditFallback.accountRecoveryResetAt);
          if (!Number.isFinite(currentResetMs) || fallbackMs > currentResetMs) {
            merged.account_recovery_reset_at = auditFallback.accountRecoveryResetAt;
            merged.recovery_authorized_at = auditFallback.authorizedAt;
            merged.recovery_authorized_by = auditFallback.authorizedBy;
            merged.recovery_authorization_note = auditFallback.note;
            if (!hasExtendedRecoveryCol && auditFallback.drawdownPauseAuthorizedDdPct !== null) {
              merged.drawdown_pause_authorized_dd_pct = auditFallback.drawdownPauseAuthorizedDdPct;
            }
          }
        }
      }

      getAccountMemoryStore().set(userId, merged);
      return { row: merged, tableMissing: false, error: null };
    }

    const auditFallback = await fetchRecoveryAuditFallback(supabase, userId);
    if (auditFallback) {
      const currentResetMs = mem?.account_recovery_reset_at ? Date.parse(mem.account_recovery_reset_at) : NaN;
      const fallbackMs = Date.parse(auditFallback.accountRecoveryResetAt);
      if (!Number.isFinite(currentResetMs) || fallbackMs > currentResetMs) {
        const hydrated = {
          ...(mem || ({ user_id: userId } as any)),
          account_recovery_reset_at: auditFallback.accountRecoveryResetAt,
          recovery_authorized_at: auditFallback.authorizedAt,
          recovery_authorized_by: auditFallback.authorizedBy,
          recovery_authorization_note: auditFallback.note,
        } as PersistedAccountRiskRow;
        getAccountMemoryStore().set(userId, hydrated);
        return { row: hydrated, tableMissing: false, error: null };
      }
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
): Promise<{ success: boolean; conflict?: boolean; error?: string; dataSource: 'supabase' | 'memory_fallback'; extendedColumnsStripped?: boolean }> {
  getAccountMemoryStore().set(row.user_id, row);
  if (!supabase || tableMissingKnown) {
    return { success: true, dataSource: 'memory_fallback', extendedColumnsStripped: true };
  }

  const executeWrite = async (payloadToWrite: Record<string, any>) => {
    if (expectedVersion === null) {
      return await supabase
        .from('prop_firm_account_risk_states')
        .insert({ ...payloadToWrite, version: 1 })
        .select()
        .maybeSingle();
    }
    const nextRow = { ...payloadToWrite, version: expectedVersion + 1 };
    return await supabase
      .from('prop_firm_account_risk_states')
      .update(nextRow)
      .eq('user_id', row.user_id)
      .eq('version', expectedVersion)
      .select()
      .maybeSingle();
  };

  try {
    let extendedColumnsStripped = false;
    let writeRes = await executeWrite(row);
    if (writeRes.error && isMissingExtendedColumnError(writeRes.error)) {
      // Migration for extended columns not applied yet: persist core row cleanly
      // while preserving full extended fields in memory + recovery audit fallback.
      extendedColumnsStripped = true;
      writeRes = await executeWrite(stripExtendedAccountRiskColumns(row));
    }

    const { data, error } = writeRes;
    if (error) {
      if (isMissingTableError(error)) {
        return { success: true, dataSource: 'memory_fallback', extendedColumnsStripped: true };
      }
      if (expectedVersion === null && String(error.code) === '23505') {
        return { success: false, conflict: true, error: 'Concurrent state initialization conflict', dataSource: 'supabase' };
      }
      return { success: false, error: error.message || String(error), dataSource: 'supabase' };
    }

    if (expectedVersion !== null && !data) {
      return { success: false, conflict: true, error: 'Account risk state CAS version conflict', dataSource: 'supabase' };
    }

    if (data) {
      // Keep any in-memory extended fields if DB returned core-only row
      const merged: PersistedAccountRiskRow = {
        ...row,
        ...(data as PersistedAccountRiskRow),
        daily_start_balance:
          (data as any).daily_start_balance !== undefined ? (data as any).daily_start_balance : row.daily_start_balance,
        daily_start_equity:
          (data as any).daily_start_equity !== undefined ? (data as any).daily_start_equity : row.daily_start_equity,
        daily_pnl_history:
          Array.isArray((data as any).daily_pnl_history) ? (data as any).daily_pnl_history : row.daily_pnl_history,
        account_consecutive_losses:
          (data as any).account_consecutive_losses !== undefined
            ? (data as any).account_consecutive_losses
            : row.account_consecutive_losses,
        account_streak_paused:
          (data as any).account_streak_paused !== undefined ? (data as any).account_streak_paused : row.account_streak_paused,
        account_streak_pause_reason:
          (data as any).account_streak_pause_reason !== undefined
            ? (data as any).account_streak_pause_reason
            : row.account_streak_pause_reason,
        account_streak_paused_at:
          (data as any).account_streak_paused_at !== undefined
            ? (data as any).account_streak_paused_at
            : row.account_streak_paused_at,
        rolling_five_day_pnl:
          (data as any).rolling_five_day_pnl !== undefined
            ? (data as any).rolling_five_day_pnl
            : row.rolling_five_day_pnl,
        rolling_five_day_loss:
          (data as any).rolling_five_day_loss !== undefined
            ? (data as any).rolling_five_day_loss
            : row.rolling_five_day_loss,
        consecutive_red_days:
          (data as any).consecutive_red_days !== undefined ? (data as any).consecutive_red_days : row.consecutive_red_days,
        cooldown_until:
          (data as any).cooldown_until !== undefined ? (data as any).cooldown_until : row.cooldown_until,
        drawdown_safety_paused:
          (data as any).drawdown_safety_paused !== undefined
            ? (data as any).drawdown_safety_paused
            : row.drawdown_safety_paused,
        drawdown_safety_pause_reason:
          (data as any).drawdown_safety_pause_reason !== undefined
            ? (data as any).drawdown_safety_pause_reason
            : row.drawdown_safety_pause_reason,
        drawdown_safety_paused_at:
          (data as any).drawdown_safety_paused_at !== undefined
            ? (data as any).drawdown_safety_paused_at
            : row.drawdown_safety_paused_at,
        drawdown_pause_authorized_dd_pct:
          (data as any).drawdown_pause_authorized_dd_pct !== undefined
            ? (data as any).drawdown_pause_authorized_dd_pct
            : row.drawdown_pause_authorized_dd_pct,
        account_recovery_reset_at:
          (data as any).account_recovery_reset_at !== undefined
            ? (data as any).account_recovery_reset_at
            : row.account_recovery_reset_at,
        recovery_authorized_at:
          (data as any).recovery_authorized_at !== undefined
            ? (data as any).recovery_authorized_at
            : row.recovery_authorized_at,
        recovery_authorized_by:
          (data as any).recovery_authorized_by !== undefined
            ? (data as any).recovery_authorized_by
            : row.recovery_authorized_by,
        recovery_authorization_note:
          (data as any).recovery_authorization_note !== undefined
            ? (data as any).recovery_authorization_note
            : row.recovery_authorization_note
      };
      getAccountMemoryStore().set(row.user_id, merged);
    }
    return { success: true, dataSource: 'supabase', extendedColumnsStripped };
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

function addCalendarDaysToKey(dayKey: string, deltaDays: number): string {
  const [y, m, d] = dayKey.split('-').map(Number);
  const dt = new Date(Date.UTC(y, (m || 1) - 1, (d || 1) + deltaDays));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

function isWeekendDayKey(dayKey: string): boolean {
  const [y, m, d] = dayKey.split('-').map(Number);
  const dt = new Date(Date.UTC(y, (m || 1) - 1, d || 1));
  const dow = dt.getUTCDay();
  return dow === 0 || dow === 6;
}

function buildRollingFiveTradingDayKeys(todayKey: string, activeKeys: Set<string>): string[] {
  const keys: string[] = [];
  let cursor = todayKey;
  let guard = 0;
  while (keys.length < 5 && guard < 30) {
    if (cursor === todayKey || !isWeekendDayKey(cursor) || activeKeys.has(cursor)) {
      keys.push(cursor);
    }
    cursor = addCalendarDaysToKey(cursor, -1);
    guard++;
  }
  return keys;
}

interface RollingMetricsResult {
  dailyPnlHistory: DailyPnlHistoryEntry[];
  rollingFiveDayPnl: number;
  rollingFiveDayLoss: number;
  additionalRollingOpenExposure: number;
  consecutiveRedDays: number;
  cooldownUntil: string | null;
  cooldownActive: boolean;
  accountConsecutiveLosses: number;
}

function computeFourLayerRollingMetrics(params: {
  trades: any[];
  resetTime: string;
  resetTimezone: string;
  todayKey: string;
  resetBoundaryUtc: Date;
  nowMs: number;
  liveFloatingPnl: number;
  openPlannedSlRisk: number;
  persistedHistory?: DailyPnlHistoryEntry[] | null;
  persistedCooldownUntil?: string | null;
  accountRecoveryResetAt?: string | null;
  consecutiveRedDaysThreshold: number;
  cooldownHours: number;
}): RollingMetricsResult {
  // Bucket all live trades into their firm-configured trading day keys
  const liveByDay = new Map<string, { pnl: number; count: number; maxClosedMs: number }>();
  for (const t of params.trades) {
    const raw = t.closed_at || t.created_at;
    if (!raw) continue;
    const ms = new Date(raw).getTime();
    if (!Number.isFinite(ms)) continue;
    const tBoundary = computePropFirmResetBoundaryUtc(params.resetTime, new Date(ms), params.resetTimezone);
    const key = formatTradingDayKey(tBoundary, params.resetTimezone);
    const net = deriveTradeNetPnl(t);
    const prev = liveByDay.get(key) || { pnl: 0, count: 0, maxClosedMs: ms };
    prev.pnl += net;
    prev.count += 1;
    prev.maxClosedMs = Math.max(prev.maxClosedMs, ms);
    liveByDay.set(key, prev);
  }

  // Merge persisted history for any day keys not present in live trade rows (restart/prune safety)
  const mergedMap = new Map<string, DailyPnlHistoryEntry>();
  for (const h of params.persistedHistory || []) {
    if (h && h.dayKey && Number.isFinite(Number(h.realizedPnl))) {
      mergedMap.set(h.dayKey, {
        dayKey: h.dayKey,
        realizedPnl: Number(h.realizedPnl),
        dayEndUtc: h.dayEndUtc,
        tradeCount: Number(h.tradeCount) || 0
      });
    }
  }
  for (const [key, info] of liveByDay.entries()) {
    const dayStartBoundary = computePropFirmResetBoundaryUtc(params.resetTime, new Date(info.maxClosedMs), params.resetTimezone);
    const dayEndUtc = computeNextResetBoundaryUtc(params.resetTime, dayStartBoundary, params.resetTimezone).toISOString();
    mergedMap.set(key, {
      dayKey: key,
      realizedPnl: Number(info.pnl.toFixed(6)),
      dayEndUtc,
      tradeCount: info.count
    });
  }

  const sortedHistoryDesc = Array.from(mergedMap.values()).sort((a, b) => b.dayKey.localeCompare(a.dayKey));
  // Keep up to 30 most recent trading days in persisted history
  const prunedHistory = sortedHistoryDesc.slice(0, 30);

  // Rolling 5 trading days including today
  const activeKeySet = new Set(mergedMap.keys());
  const fiveDayKeys = buildRollingFiveTradingDayKeys(params.todayKey, activeKeySet);
  let rollingFiveDayRealizedPnl = 0;
  for (const key of fiveDayKeys) {
    const entry = mergedMap.get(key);
    if (entry) rollingFiveDayRealizedPnl += entry.realizedPnl;
  }

  // Include negative live floating P&L (non-double-counted with open SL risk)
  const floatingLossContribution = Math.min(0, params.liveFloatingPnl);
  const rollingFiveDayEffectivePnl = rollingFiveDayRealizedPnl + floatingLossContribution;
  const rollingFiveDayLoss = rollingFiveDayEffectivePnl < 0 ? Math.abs(rollingFiveDayEffectivePnl) : 0;
  const remainingSlBeyondCurrentFloat = Math.max(0, Math.max(0, params.openPlannedSlRisk) - Math.max(0, -params.liveFloatingPnl));
  const additionalRollingOpenExposure = rollingFiveDayEffectivePnl - remainingSlBeyondCurrentFloat < 0
    ? Math.max(0, Math.abs(rollingFiveDayEffectivePnl - remainingSlBeyondCurrentFloat) - rollingFiveDayLoss)
    : 0;

  // Count consecutive completed red days strictly before today
  const completedDaysDesc = sortedHistoryDesc.filter(h => h.dayKey < params.todayKey);
  let consecutiveRedDays = 0;
  let latestRedDayEndMs: number | null = null;
  for (const day of completedDaysDesc) {
    if (day.realizedPnl < -EPSILON) {
      consecutiveRedDays += 1;
      if (latestRedDayEndMs === null) {
        const parsedEnd = Date.parse(day.dayEndUtc);
        latestRedDayEndMs = Number.isFinite(parsedEnd) ? parsedEnd : params.resetBoundaryUtc.getTime();
      }
    } else {
      break;
    }
  }

  // Determine cooldown window (persists across restarts and daily rollovers)
  const computedCooldownMs =
    consecutiveRedDays >= params.consecutiveRedDaysThreshold && latestRedDayEndMs !== null
      ? latestRedDayEndMs + params.cooldownHours * 60 * 60 * 1000
      : null;
  const persistedCooldownMs = params.persistedCooldownUntil ? Date.parse(params.persistedCooldownUntil) : NaN;

  let activeCooldownEndMs: number | null = null;
  if (Number.isFinite(persistedCooldownMs) && persistedCooldownMs > params.nowMs) {
    activeCooldownEndMs = persistedCooldownMs;
  }
  if (computedCooldownMs !== null && computedCooldownMs > params.nowMs) {
    activeCooldownEndMs = activeCooldownEndMs !== null ? Math.max(activeCooldownEndMs, computedCooldownMs) : computedCooldownMs;
  }
  const cooldownActive = activeCooldownEndMs !== null && activeCooldownEndMs > params.nowMs;
  const cooldownUntil = cooldownActive && activeCooldownEndMs !== null
    ? new Date(activeCooldownEndMs).toISOString()
    : (computedCooldownMs !== null ? new Date(computedCooldownMs).toISOString() : null);

  // Account-wide consecutive losses across ALL watchers since recovery reset timestamp
  const recoveryResetMs = params.accountRecoveryResetAt ? Date.parse(params.accountRecoveryResetAt) : NaN;
  const sortedTradesAsc = [...params.trades].sort((a, b) => {
    const tA = new Date(a.closed_at || a.created_at || a.opened_at || 0).getTime() || 0;
    const tB = new Date(b.closed_at || b.created_at || b.opened_at || 0).getTime() || 0;
    return tA - tB;
  });

  let accountConsecutiveLosses = 0;
  for (const t of sortedTradesAsc) {
    const raw = t.closed_at || t.created_at || t.opened_at;
    const ms = raw ? new Date(raw).getTime() : NaN;
    if (Number.isFinite(recoveryResetMs) && Number.isFinite(ms) && ms <= recoveryResetMs) {
      continue;
    }
    const outcome = normalizeOutcome(t.outcome);
    if (outcome === 'LOSS') {
      accountConsecutiveLosses += 1;
    } else if (outcome === 'WIN' || outcome === 'BREAKEVEN') {
      accountConsecutiveLosses = 0;
    }
  }

  return {
    dailyPnlHistory: prunedHistory,
    rollingFiveDayPnl: Number(rollingFiveDayEffectivePnl.toFixed(6)),
    rollingFiveDayLoss: Number(rollingFiveDayLoss.toFixed(6)),
    additionalRollingOpenExposure: Number(additionalRollingOpenExposure.toFixed(6)),
    consecutiveRedDays,
    cooldownUntil,
    cooldownActive,
    accountConsecutiveLosses
  };
}

function resolveAdaptiveBudgetSelection(params: {
  adaptiveConfig: ResolvedAdaptivePropFirmConfig;
  hardDailyLimitPct: number;
  aiHardDailyCeilingPct: number;
  dailyLossToday: number;
  dailyLossLimitAmount: number;
  currentOverallDrawdown: number;
  currentOverallDrawdownPct: number;
  maxOverallDrawdownAmount: number;
  rollingFiveDayLossPct: number;
  rollingFiveDayLossCapPct: number;
  consecutiveLosses: number;
  accountConsecutiveLosses: number;
  circuitPaused: boolean;
  accountStreakPaused: boolean;
  cooldownActive: boolean;
  cooldownUntil: string | null;
  rollingFiveDayPaused: boolean;
  drawdownSafetyPaused: boolean;
  drawdownSafetyPauseReason: string | null;
  drawdownRecoverySurvivalForced: boolean;
  permanentDrawdownLocked: boolean;
  dailyLossLocked: boolean;
  aiDailyCeilingLocked: boolean;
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
  const effectiveCeilingPct = Math.min(params.hardDailyLimitPct, params.aiHardDailyCeilingPct);

  if (params.permanentDrawdownLocked || params.currentOverallDrawdown >= params.maxOverallDrawdownAmount - EPSILON) {
    return {
      nominalMode: 'PAUSED',
      targetBudgetPct: 0,
      isStrongConditionsBoost: false,
      modeReason: 'Account permanently paused: overall Prop Firm maximum drawdown limit breached.'
    };
  }

  if (params.drawdownSafetyPaused) {
    return {
      nominalMode: 'PAUSED',
      targetBudgetPct: 0,
      isStrongConditionsBoost: false,
      modeReason:
        params.drawdownSafetyPauseReason ||
        `Account-wide pause active at ${params.currentOverallDrawdownPct.toFixed(2)}% overall drawdown (threshold ${cfg.overallDrawdownPausePct.toFixed(2)}%). Recovery authorization required before opening new trades.`
    };
  }

  if (params.accountStreakPaused) {
    return {
      nominalMode: 'PAUSED',
      targetBudgetPct: 0,
      isStrongConditionsBoost: false,
      modeReason: `Account-wide pause: ${params.accountConsecutiveLosses}/${cfg.accountConsecutiveLossPauseThreshold} consecutive losses across account watchers. Recovery authorization required.`
    };
  }

  if (params.cooldownActive) {
    return {
      nominalMode: 'PAUSED',
      targetBudgetPct: 0,
      isStrongConditionsBoost: false,
      modeReason: `Account-wide 24-hour cooldown active after ${cfg.consecutiveRedDaysCooldownThreshold} consecutive red days (resumes after ${params.cooldownUntil || 'cooldown expiry'}).`
    };
  }

  if (params.rollingFiveDayPaused) {
    return {
      nominalMode: 'PAUSED',
      targetBudgetPct: 0,
      isStrongConditionsBoost: false,
      modeReason: `Account-wide pause: rolling 5-trading-day loss cap (${params.rollingFiveDayLossCapPct.toFixed(2)}%) reached.`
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

  if (params.aiDailyCeilingLocked) {
    return {
      nominalMode: 'PAUSED',
      targetBudgetPct: 0,
      isStrongConditionsBoost: false,
      modeReason: `Trading paused for today: hard AI daily loss ceiling (${effectiveCeilingPct.toFixed(2)}%) reached.`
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

  // Survival mode is ALWAYS enforced at >= 4% drawdown or during authorized post-pause recovery,
  // even when adaptive_risk_enabled is toggled off.
  const overallDdRatio =
    params.maxOverallDrawdownAmount > 0 ? params.currentOverallDrawdown / params.maxOverallDrawdownAmount : 1;
  const dailyLossRatio =
    params.dailyLossLimitAmount > 0 ? params.dailyLossToday / params.dailyLossLimitAmount : 1;
  const rollingRatio =
    params.rollingFiveDayLossCapPct > 0 ? params.rollingFiveDayLossPct / params.rollingFiveDayLossCapPct : 1;

  if (
    params.drawdownRecoverySurvivalForced ||
    params.currentOverallDrawdownPct >= 4.0 - EPSILON ||
    (cfg.adaptiveRiskEnabled && rollingRatio >= 0.7)
  ) {
    const survivalPct = Math.min(cfg.survivalDailyBudgetPct, effectiveCeilingPct);
    const reasons: string[] = [];
    if (params.drawdownRecoverySurvivalForced) reasons.push('authorized recovery after drawdown pause');
    if (params.currentOverallDrawdownPct >= 4.0 - EPSILON) reasons.push(`${params.currentOverallDrawdownPct.toFixed(2)}% overall drawdown`);
    if (rollingRatio >= 0.7) reasons.push(`${params.rollingFiveDayLossPct.toFixed(2)}%/${params.rollingFiveDayLossCapPct.toFixed(2)}% rolling 5-day loss used`);
    return {
      nominalMode: 'SURVIVAL',
      targetBudgetPct: survivalPct,
      isStrongConditionsBoost: false,
      modeReason: `Survival mode (${survivalPct.toFixed(2)}% daily AI budget) due to ${reasons.join(', ')}. Hard AI daily ceiling (${effectiveCeilingPct.toFixed(2)}%) remains active.`
    };
  }

  // Even if adaptive scaling is disabled, NEVER allow bypassing the 1.5% hard AI daily ceiling
  if (!cfg.adaptiveRiskEnabled) {
    const capped = Math.min(cfg.normalDailyBudgetPct, effectiveCeilingPct);
    return {
      nominalMode: 'NORMAL',
      targetBudgetPct: capped,
      isStrongConditionsBoost: false,
      modeReason: `Adaptive scaling disabled; still enforcing ${capped.toFixed(2)}% daily AI budget and ${effectiveCeilingPct.toFixed(2)}% hard AI daily ceiling.`
    };
  }

  // Trigger CAUTIOUS earlier than hard daily limit whenever losses or drawdown pressure appear
  const hasLossPressure =
    params.dailyLossToday > EPSILON ||
    params.consecutiveLosses >= 1 ||
    params.accountConsecutiveLosses >= 1 ||
    params.currentOverallDrawdownPct >= 2.0 - EPSILON ||
    overallDdRatio >= 0.2 ||
    dailyLossRatio >= 0.2 ||
    params.yesterdayClosedNegative ||
    (mq && mq.htfAligned === false) ||
    (mq && typeof mq.qualityScore === 'number' && mq.qualityScore < 80);

  if (hasLossPressure) {
    const cautiousPct = Math.min(cfg.cautiousDailyBudgetPct, effectiveCeilingPct);
    const reasons: string[] = [];
    if (params.dailyLossToday > EPSILON) reasons.push(`daily loss $${params.dailyLossToday.toFixed(2)}`);
    if (params.accountConsecutiveLosses >= 1) reasons.push(`${params.accountConsecutiveLosses} consecutive account loss`);
    else if (params.consecutiveLosses >= 1) reasons.push(`${params.consecutiveLosses} consecutive loss`);
    if (params.currentOverallDrawdownPct >= 2.0 - EPSILON || overallDdRatio >= 0.2) {
      reasons.push(`${params.currentOverallDrawdownPct.toFixed(2)}% overall drawdown`);
    }
    if (params.yesterdayClosedNegative) reasons.push('prior losing day');
    if (mq && mq.htfAligned === false) reasons.push('HTF alignment caution');
    if (mq && typeof mq.qualityScore === 'number' && mq.qualityScore < 80) reasons.push(`moderate setup quality (${Math.round(mq.qualityScore)}%)`);

    return {
      nominalMode: 'CAUTIOUS',
      targetBudgetPct: cautiousPct,
      isStrongConditionsBoost: false,
      modeReason: `Cautious mode (${cautiousPct.toFixed(2)}% daily AI budget) due to ${reasons.join(', ')}. Hard AI ceiling (${effectiveCeilingPct.toFixed(2)}%) remains untouched.`
    };
  }

  // STRONG: independently verified setup, zero drawdown/loss pressure, STILL capped by 1.5% hard AI ceiling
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
    const strongPct = Math.min(cfg.strongDailyBudgetPct, effectiveCeilingPct);
    return {
      nominalMode: 'NORMAL',
      targetBudgetPct: strongPct,
      isStrongConditionsBoost: strongPct > cfg.normalDailyBudgetPct,
      modeReason: `Strong independently verified setup conditions allow up to ${strongPct.toFixed(2)}% adaptive daily AI budget (capped by ${effectiveCeilingPct.toFixed(2)}% hard AI daily ceiling).`
    };
  }

  const normalPct = Math.min(cfg.normalDailyBudgetPct, effectiveCeilingPct);
  return {
    nominalMode: 'NORMAL',
    targetBudgetPct: normalPct,
    isStrongConditionsBoost: false,
    modeReason: `Normal conditions: AI daily trading budget capped at ${normalPct.toFixed(2)}% (hard AI ceiling ${effectiveCeilingPct.toFixed(2)}%, firm daily limit ${params.hardDailyLimitPct.toFixed(2)}%).`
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

  // Preserve daily loss baselines across restarts within the SAME trading day.
  // Only refresh baselines when initializing or rolling into a brand-new trading day.
  const sameDayStoredStartBal =
    !dayRolledOver && existingRiskRow?.daily_start_balance != null && Number.isFinite(Number(existingRiskRow.daily_start_balance))
      ? Number(existingRiskRow.daily_start_balance)
      : null;
  const sameDayStoredStartEq =
    !dayRolledOver && existingRiskRow?.daily_start_equity != null && Number.isFinite(Number(existingRiskRow.daily_start_equity))
      ? Number(existingRiskRow.daily_start_equity)
      : null;

  const dailyStartBalance = sameDayStoredStartBal !== null ? sameDayStoredStartBal : (accountBalance - dailyRealizedPnl);
  const dailyStartEquity = sameDayStoredStartEq !== null ? sameDayStoredStartEq : (accountEquity - dailyRealizedPnl);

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
    highWatermarkEquity,
    dailyStartBalance,
    dailyStartEquity
  });

  const breachedNow = exposure.currentOverallDrawdown >= maxOverallDrawdownAmount - EPSILON;
  const permanentDrawdownLocked = Boolean(existingRiskRow?.permanent_drawdown_locked || breachedNow);
  const permanentLockReason = existingRiskRow?.permanent_drawdown_locked
    ? (existingRiskRow.permanent_lock_reason || 'Maximum overall Prop Firm drawdown breached previously (permanent account lock).')
    : (breachedNow
        ? `Maximum overall ${drawdownType} ${drawdownBasis} drawdown breached ($${exposure.currentOverallDrawdown.toFixed(2)} >= $${maxOverallDrawdownAmount.toFixed(2)}). Account permanently locked.`
        : null);
  const permanentLockedAt = existingRiskRow?.permanent_locked_at || (breachedNow ? now.toISOString() : null);

  // Four-layer rolling metrics (firm-configured reset time/timezone, commissions/swaps via deriveTradeNetPnl, floating P&L non-double-counted)
  const rolling = computeFourLayerRollingMetrics({
    trades,
    resetTime: settings.daily_reset_time || '00:00',
    resetTimezone: settings.daily_reset_timezone || 'UTC',
    todayKey: tradingDayKey,
    resetBoundaryUtc,
    nowMs: now.getTime(),
    liveFloatingPnl,
    openPlannedSlRisk,
    persistedHistory: existingRiskRow?.daily_pnl_history || null,
    persistedCooldownUntil: existingRiskRow?.cooldown_until || null,
    accountRecoveryResetAt: existingRiskRow?.account_recovery_reset_at || null,
    consecutiveRedDaysThreshold: adaptiveConfig.consecutiveRedDaysCooldownThreshold,
    cooldownHours: adaptiveConfig.redDayCooldownHours
  });

  const aiHardDailyCeilingPct = Math.min(hardDailyLimitPct, adaptiveConfig.aiHardDailyCeilingPct);
  const aiHardDailyCeilingAmount = initialAccountSize * (aiHardDailyCeilingPct / 100);
  const rollingFiveDayLossCapPct = adaptiveConfig.rollingFiveDayLossCapPct;
  const rollingFiveDayLossCapAmount = initialAccountSize * (rollingFiveDayLossCapPct / 100);
  const rollingFiveDayLossPct = initialAccountSize > 0 ? (rolling.rollingFiveDayLoss / initialAccountSize) * 100 : 100;
  const rollingFiveDayPaused = rolling.rollingFiveDayLoss >= rollingFiveDayLossCapAmount - EPSILON;

  // 7% overall drawdown account-wide safety pause (capped below firm max DD)
  const effectiveSafetyPausePct = Math.min(adaptiveConfig.overallDrawdownPausePct, maxOverallDrawdownPct);
  const overallDrawdownPauseAmount = initialAccountSize * (effectiveSafetyPausePct / 100);
  const currentOverallDrawdownPct = initialAccountSize > 0 ? (exposure.currentOverallDrawdown / initialAccountSize) * 100 : 100;

  let storedAuthorizedDdPct =
    existingRiskRow?.drawdown_pause_authorized_dd_pct != null && Number.isFinite(Number(existingRiskRow.drawdown_pause_authorized_dd_pct))
      ? Number(existingRiskRow.drawdown_pause_authorized_dd_pct)
      : null;

  // If account recovered back below the 7% threshold, clear the prior override so 7% pauses anew in the future
  if (storedAuthorizedDdPct !== null && currentOverallDrawdownPct < effectiveSafetyPausePct - EPSILON) {
    storedAuthorizedDdPct = null;
  }

  const drawdownRecoverySurvivalForced =
    storedAuthorizedDdPct !== null &&
    currentOverallDrawdownPct >= effectiveSafetyPausePct - EPSILON &&
    currentOverallDrawdownPct < storedAuthorizedDdPct + 0.5 - EPSILON;

  const drawdownSafetyPausedNow =
    !permanentDrawdownLocked &&
    currentOverallDrawdownPct >= effectiveSafetyPausePct - EPSILON &&
    (storedAuthorizedDdPct === null || currentOverallDrawdownPct >= storedAuthorizedDdPct + 0.5 - EPSILON);

  const drawdownSafetyPaused =
    !permanentDrawdownLocked &&
    (drawdownSafetyPausedNow ||
      (Boolean(existingRiskRow?.drawdown_safety_paused) &&
        currentOverallDrawdownPct >= effectiveSafetyPausePct - EPSILON &&
        storedAuthorizedDdPct === null));

  const drawdownSafetyPauseReason = drawdownSafetyPaused
    ? (existingRiskRow?.drawdown_safety_pause_reason && !drawdownSafetyPausedNow
        ? existingRiskRow.drawdown_safety_pause_reason
        : `Account-wide safety pause triggered at ${currentOverallDrawdownPct.toFixed(2)}% overall ${drawdownType} ${drawdownBasis} drawdown (pause threshold ${effectiveSafetyPausePct.toFixed(2)}%, firm max ${maxOverallDrawdownPct.toFixed(2)}%). Recovery authorization required before opening new trades. Existing positions are NOT auto-liquidated.`)
    : null;
  const drawdownSafetyPausedAt = drawdownSafetyPaused
    ? (existingRiskRow?.drawdown_safety_paused_at || now.toISOString())
    : null;

  // Account-wide consecutive losses pause (3 losses across ALL watchers on this account)
  const effectiveAccountConsecutiveLosses = Math.max(
    rolling.accountConsecutiveLosses,
    0
  );
  const storedAcctStreakPaused = Boolean(existingRiskRow?.account_streak_paused);
  const accountStreakPaused =
    storedAcctStreakPaused ||
    effectiveAccountConsecutiveLosses >= adaptiveConfig.accountConsecutiveLossPauseThreshold;
  const accountStreakPauseReason = accountStreakPaused
    ? (existingRiskRow?.account_streak_pause_reason && storedAcctStreakPaused
        ? existingRiskRow.account_streak_pause_reason
        : `Account-wide pause: ${effectiveAccountConsecutiveLosses}/${adaptiveConfig.accountConsecutiveLossPauseThreshold} consecutive losses across account watchers. Explicit recovery authorization required to resume.`)
    : null;
  const accountStreakPausedAt = accountStreakPaused
    ? (existingRiskRow?.account_streak_paused_at || now.toISOString())
    : null;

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
    aiHardDailyCeilingPct,
    aiHardDailyCeilingAmount,
    rollingFiveDayLossCapPct,
    rollingFiveDayLossCapAmount,
    rollingFiveDayLossPct,
    rollingFiveDayPaused,
    effectiveSafetyPausePct,
    overallDrawdownPauseAmount,
    currentOverallDrawdownPct,
    storedAuthorizedDdPct,
    drawdownRecoverySurvivalForced,
    drawdownSafetyPaused,
    drawdownSafetyPauseReason,
    drawdownSafetyPausedAt,
    accountConsecutiveLosses: effectiveAccountConsecutiveLosses,
    accountStreakPaused,
    accountStreakPauseReason,
    accountStreakPausedAt,
    rolling,
    dailyStartBalance,
    dailyStartEquity,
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
  const { exposure, rolling } = loaded;
  const reserved = Math.max(0, params.reservedRiskAmount);

  const remainingDailyAllowance = Math.max(
    0,
    loaded.dailyLossLimitAmount - exposure.actualDailyLoss - exposure.additionalDailyOpenExposure - reserved
  );
  const remainingAiDailyCeiling = Math.max(
    0,
    loaded.aiHardDailyCeilingAmount - exposure.actualDailyLoss - exposure.additionalDailyOpenExposure - reserved
  );
  const remainingOverallDrawdown = Math.max(
    0,
    loaded.maxOverallDrawdownAmount - exposure.currentOverallDrawdown - exposure.additionalOverallOpenExposure - reserved
  );
  const safetyCapAmount =
    loaded.drawdownRecoverySurvivalForced && loaded.storedAuthorizedDdPct !== null
      ? Math.min(
          loaded.maxOverallDrawdownAmount,
          loaded.initialAccountSize * ((loaded.storedAuthorizedDdPct + 0.5) / 100)
        )
      : loaded.overallDrawdownPauseAmount;
  const remainingDrawdownSafetyBuffer = Math.max(
    0,
    safetyCapAmount - exposure.currentOverallDrawdown - exposure.additionalOverallOpenExposure - reserved
  );
  const remainingRollingFiveDayAllowance = Math.max(
    0,
    loaded.rollingFiveDayLossCapAmount - rolling.rollingFiveDayLoss - rolling.additionalRollingOpenExposure - reserved
  );

  const effectiveCeilingPct = Math.min(loaded.hardDailyLimitPct, loaded.aiHardDailyCeilingPct);
  const cappedTargetBudgetPct = Math.min(params.targetBudgetPct, effectiveCeilingPct);
  const adaptiveDailyRiskBudget = loaded.initialAccountSize * (cappedTargetBudgetPct / 100);
  const dailyRealizedLoss = loaded.dailyRealizedPnl < 0 ? Math.abs(loaded.dailyRealizedPnl) : 0;
  const usedAdaptiveRiskBudget =
    Math.max(dailyRealizedLoss, exposure.actualDailyLoss) +
    Math.max(exposure.additionalDailyOpenExposure, 0) +
    reserved;
  const remainingAdaptiveBudget = Math.max(0, adaptiveDailyRiskBudget - usedAdaptiveRiskBudget);

  const aiDailyCeilingLocked = exposure.actualDailyLoss >= loaded.aiHardDailyCeilingAmount - EPSILON;

  const accountWidePaused =
    loaded.permanentDrawdownLocked ||
    loaded.drawdownSafetyPaused ||
    loaded.accountStreakPaused ||
    rolling.cooldownActive ||
    loaded.rollingFiveDayPaused ||
    params.dailyLossLocked ||
    aiDailyCeilingLocked ||
    params.nominalMode === 'PAUSED';

  const permittedTradeRiskDollar = accountWidePaused
    ? 0
    : Math.max(
        0,
        Math.min(
          loaded.perTradeRiskLimit,
          remainingDailyAllowance,
          remainingAiDailyCeiling,
          remainingOverallDrawdown,
          remainingDrawdownSafetyBuffer,
          remainingRollingFiveDayAllowance,
          remainingAdaptiveBudget
        )
      );

  const permittedRiskPct = (permittedTradeRiskDollar / loaded.initialAccountSize) * 100;

  let currentRiskMode: PropFirmRiskMode = params.nominalMode;
  let riskModeReason = params.modeReason;

  if (loaded.permanentDrawdownLocked) {
    currentRiskMode = 'PAUSED';
    riskModeReason = loaded.permanentLockReason || 'Permanent overall drawdown breach lock active.';
  } else if (loaded.drawdownSafetyPaused) {
    currentRiskMode = 'PAUSED';
    riskModeReason = loaded.drawdownSafetyPauseReason || 'Account-wide safety drawdown pause active.';
  } else if (loaded.accountStreakPaused) {
    currentRiskMode = 'PAUSED';
    riskModeReason = loaded.accountStreakPauseReason || 'Account-wide consecutive loss pause active.';
  } else if (rolling.cooldownActive) {
    currentRiskMode = 'PAUSED';
    riskModeReason = `Account-wide 24-hour cooldown active after ${loaded.adaptiveConfig.consecutiveRedDaysCooldownThreshold} consecutive red days (resumes after ${rolling.cooldownUntil || 'cooldown expiry'}).`;
  } else if (loaded.rollingFiveDayPaused || remainingRollingFiveDayAllowance <= EPSILON) {
    currentRiskMode = 'PAUSED';
    riskModeReason = `Account-wide pause: rolling 5-trading-day loss cap ($${loaded.rollingFiveDayLossCapAmount.toFixed(2)} / ${loaded.rollingFiveDayLossCapPct.toFixed(2)}%) reached.`;
  } else if (params.dailyLossLocked || remainingDailyAllowance <= EPSILON) {
    currentRiskMode = 'PAUSED';
    riskModeReason = 'Trading paused: remaining firm daily loss allowance exhausted.';
  } else if (aiDailyCeilingLocked || remainingAiDailyCeiling <= EPSILON) {
    currentRiskMode = 'PAUSED';
    riskModeReason = `Trading paused: hard AI daily loss ceiling ($${loaded.aiHardDailyCeilingAmount.toFixed(2)} / ${loaded.aiHardDailyCeilingPct.toFixed(2)}%) reached.`;
  } else if (remainingOverallDrawdown <= EPSILON) {
    currentRiskMode = 'PAUSED';
    riskModeReason = 'Trading paused: remaining overall drawdown protection reached.';
  } else if (remainingDrawdownSafetyBuffer <= EPSILON) {
    currentRiskMode = 'PAUSED';
    riskModeReason = `Account-wide pause: ${loaded.effectiveSafetyPausePct.toFixed(2)}% overall drawdown safety buffer exhausted.`;
  } else if (currentRiskMode !== 'PAUSED' && remainingAdaptiveBudget <= EPSILON) {
    currentRiskMode = 'PAUSED';
    riskModeReason = `Daily adaptive AI budget ($${adaptiveDailyRiskBudget.toFixed(2)}) fully utilized; trading paused until next session reset while staying below hard AI daily ceiling ($${loaded.aiHardDailyCeilingAmount.toFixed(2)}) and firm ceiling ($${loaded.dailyLossLimitAmount.toFixed(2)}).`;
  } else if (
    currentRiskMode === 'NORMAL' &&
    permittedTradeRiskDollar < adaptiveDailyRiskBudget - EPSILON
  ) {
    currentRiskMode = 'REDUCED';
    riskModeReason = `Permitted trade risk reduced to $${permittedTradeRiskDollar.toFixed(2)} due to remaining ${remainingRollingFiveDayAllowance < remainingDrawdownSafetyBuffer && remainingRollingFiveDayAllowance < remainingDailyAllowance ? 'rolling 5-day' : (remainingDrawdownSafetyBuffer < remainingDailyAllowance ? 'overall drawdown safety' : 'daily / adaptive')} headroom.`;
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
    dailyStartBalance: Number(loaded.dailyStartBalance.toFixed(2)),
    dailyStartEquity: Number(loaded.dailyStartEquity.toFixed(2)),
    aiHardDailyCeilingPct: Number(loaded.aiHardDailyCeilingPct.toFixed(4)),
    aiHardDailyCeilingAmount: Number(loaded.aiHardDailyCeilingAmount.toFixed(2)),
    remainingAiDailyCeiling: Number(remainingAiDailyCeiling.toFixed(2)),
    adaptiveDailyRiskBudget: Number(adaptiveDailyRiskBudget.toFixed(2)),
    adaptiveBudgetPct: Number(cappedTargetBudgetPct.toFixed(4)),
    usedAdaptiveRiskBudget: Number(usedAdaptiveRiskBudget.toFixed(2)),
    remainingAdaptiveBudget: Number(remainingAdaptiveBudget.toFixed(2)),
    rollingFiveDayLossCapPct: Number(loaded.rollingFiveDayLossCapPct.toFixed(4)),
    rollingFiveDayLossCapAmount: Number(loaded.rollingFiveDayLossCapAmount.toFixed(2)),
    rollingFiveDayPnl: Number(rolling.rollingFiveDayPnl.toFixed(2)),
    rollingFiveDayLoss: Number(rolling.rollingFiveDayLoss.toFixed(2)),
    remainingRollingFiveDayAllowance: Number(remainingRollingFiveDayAllowance.toFixed(2)),
    rollingFiveDayPaused: loaded.rollingFiveDayPaused,
    dailyPnlHistory: rolling.dailyPnlHistory,
    overallDrawdownPausePct: Number(loaded.effectiveSafetyPausePct.toFixed(4)),
    overallDrawdownPauseAmount: Number(loaded.overallDrawdownPauseAmount.toFixed(2)),
    remainingDrawdownSafetyBuffer: Number(remainingDrawdownSafetyBuffer.toFixed(2)),
    drawdownSafetyPaused: loaded.drawdownSafetyPaused,
    drawdownSafetyPauseReason: loaded.drawdownSafetyPauseReason,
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
    accountConsecutiveLosses: loaded.accountConsecutiveLosses,
    accountConsecutiveLossThreshold: loaded.adaptiveConfig.accountConsecutiveLossPauseThreshold,
    accountStreakPaused: loaded.accountStreakPaused,
    accountStreakPauseReason: loaded.accountStreakPauseReason,
    consecutiveRedDays: rolling.consecutiveRedDays,
    cooldownUntil: rolling.cooldownUntil,
    cooldownActive: rolling.cooldownActive,
    recoveryAuthorizedAt: loaded.existingRiskRow?.recovery_authorized_at || null,
    recoveryAuthorizedBy: loaded.existingRiskRow?.recovery_authorized_by || null,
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

function buildPersistRowFromLoaded(params: {
  userId: string;
  loaded: Extract<Awaited<ReturnType<typeof loadPropFirmEvaluationInputs>>, { ok: true }>;
  snapshot: PropFirmAccountRiskSnapshot;
  effectiveReserved: number;
  reservationExpiresAt: string | null;
}): PersistedAccountRiskRow {
  const { loaded, snapshot } = params;
  return {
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
    reserved_risk_amount: params.effectiveReserved,
    reservation_expires_at: params.reservationExpiresAt,
    risk_mode: snapshot.currentRiskMode,
    risk_mode_reason: snapshot.riskModeReason,
    last_daily_reset_at: loaded.dayRolledOver ? loaded.now.toISOString() : (loaded.existingRiskRow?.last_daily_reset_at || loaded.now.toISOString()),
    version: loaded.existingRiskRow?.version ?? 0,
    updated_at: loaded.now.toISOString(),
    daily_start_balance: loaded.dailyStartBalance,
    daily_start_equity: loaded.dailyStartEquity,
    rolling_five_day_pnl: loaded.rolling.rollingFiveDayPnl,
    rolling_five_day_loss: loaded.rolling.rollingFiveDayLoss,
    daily_pnl_history: loaded.rolling.dailyPnlHistory,
    account_consecutive_losses: loaded.accountConsecutiveLosses,
    account_streak_paused: loaded.accountStreakPaused,
    account_streak_pause_reason: loaded.accountStreakPauseReason,
    account_streak_paused_at: loaded.accountStreakPausedAt,
    consecutive_red_days: loaded.rolling.consecutiveRedDays,
    cooldown_until: loaded.rolling.cooldownUntil,
    drawdown_safety_paused: loaded.drawdownSafetyPaused,
    drawdown_safety_pause_reason: loaded.drawdownSafetyPauseReason,
    drawdown_safety_paused_at: loaded.drawdownSafetyPausedAt,
    drawdown_pause_authorized_dd_pct: loaded.storedAuthorizedDdPct,
    account_recovery_reset_at: loaded.existingRiskRow?.account_recovery_reset_at || null,
    recovery_authorized_at: loaded.existingRiskRow?.recovery_authorized_at || null,
    recovery_authorized_by: loaded.existingRiskRow?.recovery_authorized_by || null,
    recovery_authorization_note: loaded.existingRiskRow?.recovery_authorization_note || null
  };
}

/**
 * Authoritative account-wide Prop Firm risk allocator & gate.
 * Coordinates atomically across all watchers of a user account, enforces
 * all four protection layers (1.5% hard AI daily ceiling, tiered 1.0%/0.5%/0.25% budgets,
 * 3.5% rolling 5-day cap, 7% drawdown safety pause, 3-loss account pause,
 * 24h red-day cooldown), firm drawdown rules (STATIC/TRAILING, BALANCE/EQUITY),
 * and per-watcher consecutive-loss circuit breakers.
 *
 * Pauses block new risk-increasing trades ONLY — existing positions are never auto-liquidated here.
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
    const aiDailyCeilingLocked = loaded.exposure.actualDailyLoss >= loaded.aiHardDailyCeilingAmount - EPSILON;
    const yesterdayClosedNegative = hadPriorLossesOnLastActiveDay(loaded.trades, loaded.resetMs);

    // Check if per-watcher circuit breaker is paused and whether BOTH fresh valid setup AND healthy risk reassessment allow resume
    // (Account-wide pauses like 7% DD, 3-loss account streak, 24h cooldown, or 5-day cap can NEVER be bypassed here.)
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
        !loaded.drawdownSafetyPaused &&
        !loaded.accountStreakPaused &&
        !loaded.rolling.cooldownActive &&
        !loaded.rollingFiveDayPaused &&
        !dailyLossLocked &&
        !aiDailyCeilingLocked &&
        loaded.maxOverallDrawdownAmount - loaded.exposure.currentOverallDrawdown - loaded.exposure.additionalOverallOpenExposure - effectiveReserved > EPSILON &&
        loaded.dailyLossLimitAmount - loaded.exposure.actualDailyLoss - loaded.exposure.additionalDailyOpenExposure - effectiveReserved > EPSILON &&
        loaded.aiHardDailyCeilingAmount - loaded.exposure.actualDailyLoss - loaded.exposure.additionalDailyOpenExposure - effectiveReserved > EPSILON;

      if (hasFreshValidSetup && marketAllows && riskAllows) {
        effectiveCircuitPaused = false;
        resumedCircuitThisScan = true;
      }
    }

    const budgetSelection = resolveAdaptiveBudgetSelection({
      adaptiveConfig: loaded.adaptiveConfig,
      hardDailyLimitPct: loaded.hardDailyLimitPct,
      aiHardDailyCeilingPct: loaded.aiHardDailyCeilingPct,
      dailyLossToday: loaded.exposure.actualDailyLoss,
      dailyLossLimitAmount: loaded.dailyLossLimitAmount,
      currentOverallDrawdown: loaded.exposure.currentOverallDrawdown,
      currentOverallDrawdownPct: loaded.currentOverallDrawdownPct,
      maxOverallDrawdownAmount: loaded.maxOverallDrawdownAmount,
      rollingFiveDayLossPct: loaded.rollingFiveDayLossPct,
      rollingFiveDayLossCapPct: loaded.rollingFiveDayLossCapPct,
      consecutiveLosses: circuitState?.consecutive_losses ?? 0,
      accountConsecutiveLosses: loaded.accountConsecutiveLosses,
      circuitPaused: effectiveCircuitPaused,
      accountStreakPaused: loaded.accountStreakPaused,
      cooldownActive: loaded.rolling.cooldownActive,
      cooldownUntil: loaded.rolling.cooldownUntil,
      rollingFiveDayPaused: loaded.rollingFiveDayPaused,
      drawdownSafetyPaused: loaded.drawdownSafetyPaused,
      drawdownSafetyPauseReason: loaded.drawdownSafetyPauseReason,
      drawdownRecoverySurvivalForced: loaded.drawdownRecoverySurvivalForced,
      permanentDrawdownLocked: loaded.permanentDrawdownLocked,
      dailyLossLocked,
      aiDailyCeilingLocked,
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

    const proposedRisk = Number.isFinite(params.proposedTradeRisk) ? Math.max(0, Number(params.proposedTradeRisk)) : 0;

    // Persist state before checking trade rejection so permanent locks, safety pauses, cooldowns, baselines, and rollovers survive restarts
    const basePersistRow = buildPersistRowFromLoaded({
      userId: params.userId,
      loaded,
      snapshot,
      effectiveReserved,
      reservationExpiresAt: effectiveReserved > 0
        ? (loaded.existingRiskRow?.reservation_expires_at || new Date(nowMs + DEFAULT_RESERVATION_TTL_MS).toISOString())
        : null
    });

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

    // Evaluate blocking conditions in strict precedence order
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

    if (loaded.drawdownSafetyPaused) {
      return {
        allowed: false,
        evaluated: true,
        reasonCode: 'OVERALL_DRAWDOWN_SAFETY_PAUSE',
        reason: loaded.drawdownSafetyPauseReason || `Account-wide pause active at ${loaded.currentOverallDrawdownPct.toFixed(2)}% overall drawdown.`,
        blockCategory: 'OVERALL_DRAWDOWN_SAFETY_PAUSE',
        permittedTradeRiskDollar: 0,
        permittedRiskPct: 0,
        riskMode: 'PAUSED',
        snapshot,
        circuitState
      };
    }

    if (loaded.accountStreakPaused) {
      return {
        allowed: false,
        evaluated: true,
        reasonCode: 'ACCOUNT_CONSECUTIVE_LOSS_PAUSE',
        reason: loaded.accountStreakPauseReason || `Account-wide pause after ${loaded.accountConsecutiveLosses} consecutive losses.`,
        blockCategory: 'ACCOUNT_CONSECUTIVE_LOSS_PAUSE',
        permittedTradeRiskDollar: 0,
        permittedRiskPct: 0,
        riskMode: 'PAUSED',
        snapshot,
        circuitState
      };
    }

    if (loaded.rolling.cooldownActive) {
      return {
        allowed: false,
        evaluated: true,
        reasonCode: 'CONSECUTIVE_RED_DAY_COOLDOWN',
        reason: `Account-wide 24-hour cooldown active after ${loaded.adaptiveConfig.consecutiveRedDaysCooldownThreshold} consecutive red days (resumes after ${loaded.rolling.cooldownUntil}).`,
        blockCategory: 'CONSECUTIVE_RED_DAY_COOLDOWN',
        permittedTradeRiskDollar: 0,
        permittedRiskPct: 0,
        riskMode: 'PAUSED',
        snapshot,
        circuitState
      };
    }

    if (loaded.rollingFiveDayPaused) {
      return {
        allowed: false,
        evaluated: true,
        reasonCode: 'ROLLING_FIVE_DAY_LOSS_CAP_REACHED',
        reason: `Account-wide pause: rolling 5-trading-day loss ($${loaded.rolling.rollingFiveDayLoss.toFixed(2)}) reached cap ($${loaded.rollingFiveDayLossCapAmount.toFixed(2)} / ${loaded.rollingFiveDayLossCapPct.toFixed(2)}%).`,
        blockCategory: 'ROLLING_FIVE_DAY_LIMIT',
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

    if (aiDailyCeilingLocked) {
      return {
        allowed: false,
        evaluated: true,
        reasonCode: 'AI_DAILY_CEILING_REACHED',
        reason: `Hard AI daily loss ceiling ($${loaded.aiHardDailyCeilingAmount.toFixed(2)} / ${loaded.aiHardDailyCeilingPct.toFixed(2)}%) reached.`,
        blockCategory: 'AI_DAILY_CEILING_LIMIT',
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

    if (snapshot.permittedTradeRiskDollar <= EPSILON) {
      let zeroCode = 'ADAPTIVE_DAILY_BUDGET_EXHAUSTED';
      let zeroCat: PropFirmRiskAuthorizationResult['blockCategory'] = 'ADAPTIVE_DAILY_BUDGET_LIMIT';
      if (snapshot.remainingOverallDrawdown <= EPSILON) {
        zeroCode = 'OVERALL_DRAWDOWN_HEADROOM_EXHAUSTED';
        zeroCat = 'MAX_DRAWDOWN_LIMIT';
      } else if (snapshot.remainingDrawdownSafetyBuffer <= EPSILON) {
        zeroCode = 'OVERALL_DRAWDOWN_SAFETY_BUFFER_EXHAUSTED';
        zeroCat = 'OVERALL_DRAWDOWN_SAFETY_PAUSE';
      } else if (snapshot.remainingRollingFiveDayAllowance <= EPSILON) {
        zeroCode = 'ROLLING_FIVE_DAY_ALLOWANCE_EXHAUSTED';
        zeroCat = 'ROLLING_FIVE_DAY_LIMIT';
      } else if (snapshot.remainingDailyAllowance <= EPSILON) {
        zeroCode = 'DAILY_LOSS_ALLOWANCE_EXHAUSTED';
        zeroCat = 'DAILY_DRAWDOWN_LIMIT';
      } else if (snapshot.remainingAiDailyCeiling <= EPSILON) {
        zeroCode = 'AI_DAILY_CEILING_EXHAUSTED';
        zeroCat = 'AI_DAILY_CEILING_LIMIT';
      }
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
      let reasonCode = 'ADAPTIVE_DAILY_BUDGET_EXCEEDED';
      let blockCategory: PropFirmRiskAuthorizationResult['blockCategory'] = 'ADAPTIVE_DAILY_BUDGET_LIMIT';
      let reason = `Proposed trade risk ($${proposedRisk.toFixed(2)}) exceeds remaining adaptive daily AI budget ($${snapshot.remainingAdaptiveBudget.toFixed(2)} of $${snapshot.adaptiveDailyRiskBudget.toFixed(2)}).`;

      const minCap = snapshot.permittedTradeRiskDollar;
      if (proposedRisk > snapshot.remainingOverallDrawdown + EPSILON && Math.abs(snapshot.remainingOverallDrawdown - minCap) <= EPSILON) {
        reasonCode = 'MAX_DRAWDOWN_HEADROOM_EXCEEDED';
        blockCategory = 'MAX_DRAWDOWN_LIMIT';
        reason = `Proposed trade risk ($${proposedRisk.toFixed(2)}) would breach remaining overall ${loaded.drawdownType} drawdown allowance ($${snapshot.remainingOverallDrawdown.toFixed(2)}).`;
      } else if (proposedRisk > snapshot.remainingDrawdownSafetyBuffer + EPSILON && Math.abs(snapshot.remainingDrawdownSafetyBuffer - minCap) <= EPSILON) {
        reasonCode = 'OVERALL_DRAWDOWN_SAFETY_BUFFER_EXCEEDED';
        blockCategory = 'OVERALL_DRAWDOWN_SAFETY_PAUSE';
        reason = `Proposed trade risk ($${proposedRisk.toFixed(2)}) exceeds remaining ${loaded.effectiveSafetyPausePct.toFixed(2)}% overall drawdown safety buffer ($${snapshot.remainingDrawdownSafetyBuffer.toFixed(2)}).`;
      } else if (proposedRisk > snapshot.remainingRollingFiveDayAllowance + EPSILON && Math.abs(snapshot.remainingRollingFiveDayAllowance - minCap) <= EPSILON) {
        reasonCode = 'ROLLING_FIVE_DAY_LIMIT_EXCEEDED';
        blockCategory = 'ROLLING_FIVE_DAY_LIMIT';
        reason = `Proposed trade risk ($${proposedRisk.toFixed(2)}) exceeds remaining rolling 5-trading-day allowance ($${snapshot.remainingRollingFiveDayAllowance.toFixed(2)} of $${snapshot.rollingFiveDayLossCapAmount.toFixed(2)}).`;
      } else if (proposedRisk > snapshot.remainingDailyAllowance + EPSILON && Math.abs(snapshot.remainingDailyAllowance - minCap) <= EPSILON) {
        reasonCode = 'DAILY_LOSS_ALLOWANCE_EXCEEDED';
        blockCategory = 'DAILY_DRAWDOWN_LIMIT';
        reason = `Proposed trade risk ($${proposedRisk.toFixed(2)}) exceeds remaining firm daily loss allowance ($${snapshot.remainingDailyAllowance.toFixed(2)}).`;
      } else if (proposedRisk > snapshot.remainingAiDailyCeiling + EPSILON && Math.abs(snapshot.remainingAiDailyCeiling - minCap) <= EPSILON) {
        reasonCode = 'AI_DAILY_CEILING_EXCEEDED';
        blockCategory = 'AI_DAILY_CEILING_LIMIT';
        reason = `Proposed trade risk ($${proposedRisk.toFixed(2)}) exceeds remaining hard AI daily ceiling ($${snapshot.remainingAiDailyCeiling.toFixed(2)} of $${snapshot.aiHardDailyCeilingAmount.toFixed(2)}).`;
      } else if (proposedRisk > loaded.perTradeRiskLimit + EPSILON && Math.abs(loaded.perTradeRiskLimit - minCap) <= EPSILON) {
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

    // If paused watcher passed both fresh valid setup & healthy risk reassessment, unpause into CAUTIOUS/SURVIVAL mode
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
 * account-wide consecutive loss pause (3 losses), rolling 5-day history, 24h red-day cooldown,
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
  drawdownSafetyPaused: boolean;
  accountStreakPaused: boolean;
  accountConsecutiveLosses: number;
  circuitPaused: boolean;
  consecutiveLosses: number;
  snapshot: PropFirmAccountRiskSnapshot | null;
}> {
  const accountType = params.rawAccountType ? resolvePersistedAccountType(params.rawAccountType) : 'prop';
  if (accountType === 'personal') {
    return {
      evaluated: false,
      permanentDrawdownLocked: false,
      drawdownSafetyPaused: false,
      accountStreakPaused: false,
      accountConsecutiveLosses: 0,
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
    const acctThreshold = loaded.ok ? loaded.adaptiveConfig.accountConsecutiveLossPauseThreshold : 3;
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

    const isDuplicateClosure = Boolean(params.tradeId && currentCircuit.last_trade_id === params.tradeId);

    if (!isDuplicateClosure) {
      if (normOutcome === 'LOSS') {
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
        drawdownSafetyPaused: false,
        accountStreakPaused: false,
        accountConsecutiveLosses: nextLosses,
        circuitPaused: nextPaused,
        consecutiveLosses: nextLosses,
        snapshot: null
      };
    }

    // Track account-wide consecutive loss streak even if trade_learning hasn't yet received this trade row
    const tradePresentInHistory = Boolean(
      params.tradeId && loaded.trades.some(t => t.trade_id === params.tradeId || t.id === params.tradeId)
    );
    let nextAcctLosses = loaded.accountConsecutiveLosses;
    if (!isDuplicateClosure && !tradePresentInHistory) {
      if (normOutcome === 'LOSS') {
        nextAcctLosses += 1;
      } else if (normOutcome === 'WIN' || normOutcome === 'BREAKEVEN') {
        nextAcctLosses = 0;
      }
    }
    const nextAcctStreakPaused =
      Boolean(loaded.accountStreakPaused) || nextAcctLosses >= acctThreshold;
    const nextAcctStreakPauseReason = nextAcctStreakPaused
      ? (loaded.accountStreakPauseReason ||
          `Account-wide pause: ${nextAcctLosses}/${acctThreshold} consecutive losses across account watchers. Explicit recovery authorization required to resume.`)
      : null;

    const dailyLossLocked = loaded.exposure.actualDailyLoss >= loaded.dailyLossLimitAmount - EPSILON;
    const aiDailyCeilingLocked = loaded.exposure.actualDailyLoss >= loaded.aiHardDailyCeilingAmount - EPSILON;
    const yesterdayClosedNegative = hadPriorLossesOnLastActiveDay(loaded.trades, loaded.resetMs);

    const budgetSelection = resolveAdaptiveBudgetSelection({
      adaptiveConfig: loaded.adaptiveConfig,
      hardDailyLimitPct: loaded.hardDailyLimitPct,
      aiHardDailyCeilingPct: loaded.aiHardDailyCeilingPct,
      dailyLossToday: loaded.exposure.actualDailyLoss,
      dailyLossLimitAmount: loaded.dailyLossLimitAmount,
      currentOverallDrawdown: loaded.exposure.currentOverallDrawdown,
      currentOverallDrawdownPct: loaded.currentOverallDrawdownPct,
      maxOverallDrawdownAmount: loaded.maxOverallDrawdownAmount,
      rollingFiveDayLossPct: loaded.rollingFiveDayLossPct,
      rollingFiveDayLossCapPct: loaded.rollingFiveDayLossCapPct,
      consecutiveLosses: nextLosses,
      accountConsecutiveLosses: nextAcctLosses,
      circuitPaused: nextPaused,
      accountStreakPaused: nextAcctStreakPaused,
      cooldownActive: loaded.rolling.cooldownActive,
      cooldownUntil: loaded.rolling.cooldownUntil,
      rollingFiveDayPaused: loaded.rollingFiveDayPaused,
      drawdownSafetyPaused: loaded.drawdownSafetyPaused,
      drawdownSafetyPauseReason: loaded.drawdownSafetyPauseReason,
      drawdownRecoverySurvivalForced: loaded.drawdownRecoverySurvivalForced,
      permanentDrawdownLocked: loaded.permanentDrawdownLocked,
      dailyLossLocked,
      aiDailyCeilingLocked,
      yesterdayClosedNegative
    });

    const pausedCircuits = await fetchUserPausedCircuits(params.supabase, params.userId);
    const loadedAdjusted = {
      ...loaded,
      accountConsecutiveLosses: nextAcctLosses,
      accountStreakPaused: nextAcctStreakPaused,
      accountStreakPauseReason: nextAcctStreakPauseReason,
      accountStreakPausedAt: nextAcctStreakPaused ? (loaded.accountStreakPausedAt || loaded.now.toISOString()) : null
    };

    const snapshot = buildSnapshotFromLoaded({
      loaded: loadedAdjusted,
      nominalMode: budgetSelection.nominalMode,
      targetBudgetPct: budgetSelection.targetBudgetPct,
      isStrongConditionsBoost: budgetSelection.isStrongConditionsBoost,
      modeReason: budgetSelection.modeReason,
      reservedRiskAmount: activeMemoryReservedAmount(params.userId, loaded.now.getTime()),
      dailyLossLocked,
      pausedCircuits,
      dataSource: loaded.accountTableMissing ? 'memory_fallback' : 'supabase'
    });

    const row = buildPersistRowFromLoaded({
      userId: params.userId,
      loaded: loadedAdjusted,
      snapshot,
      effectiveReserved: snapshot.reservedRiskAmount,
      reservationExpiresAt: loaded.existingRiskRow?.reservation_expires_at || null
    });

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
      drawdownSafetyPaused: loaded.drawdownSafetyPaused,
      accountStreakPaused: nextAcctStreakPaused,
      accountConsecutiveLosses: nextAcctLosses,
      circuitPaused: nextPaused,
      consecutiveLosses: nextLosses,
      snapshot
    };
  });
}

/**
 * Explicit recovery authorization for an account paused by either the 7% overall
 * drawdown safety pause OR the 3-consecutive-loss account-wide pause.
 *
 * Refuses to override:
 * - Permanent firm max-drawdown breach locks
 * - Active 24-hour red-day cooldowns
 * - Exhausted daily loss ceiling or rolling 5-day loss cap
 * - Requests missing confirmAcknowledged=true or authorizedBy
 *
 * Resuming from a 7% drawdown safety pause forces SURVIVAL mode (0.25% daily budget)
 * and automatically re-pauses if drawdown worsens by an additional 0.5%.
 */
export async function authorizePropFirmAccountRecovery(params: {
  supabase: any;
  userId: string;
  authorizedBy: string;
  note?: string;
  confirmAcknowledged: boolean;
  propFirmSettings?: PropFirmSettings | null;
  runtimeOverride?: PropFirmRiskAuthorizationParams['runtimeOverride'];
}): Promise<{
  allowed: boolean;
  reasonCode: string;
  reason: string;
  snapshot: PropFirmAccountRiskSnapshot | null;
}> {
  if (!params.confirmAcknowledged || !params.authorizedBy || !params.authorizedBy.trim()) {
    return {
      allowed: false,
      reasonCode: 'RECOVERY_AUTHORIZATION_INCOMPLETE',
      reason: 'Explicit confirmation (confirmAcknowledged=true) and authorizedBy identifier are required to authorize recovery.',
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

    if (!loaded.ok) {
      return {
        allowed: false,
        reasonCode: loaded.reasonCode,
        reason: loaded.reason,
        snapshot: null
      };
    }

    if (loaded.permanentDrawdownLocked) {
      return {
        allowed: false,
        reasonCode: 'PERMANENT_DRAWDOWN_LOCK_CANNOT_BE_OVERRIDDEN',
        reason: 'Overall Prop Firm maximum drawdown has been breached. Recovery authorization cannot override a permanent breach lock.',
        snapshot: null
      };
    }

    if (loaded.rolling.cooldownActive) {
      return {
        allowed: false,
        reasonCode: 'COOLDOWN_STILL_ACTIVE',
        reason: `24-hour red-day cooldown is still active until ${loaded.rolling.cooldownUntil}. Wait for cooldown expiry before resuming.`,
        snapshot: null
      };
    }

    if (loaded.rollingFiveDayPaused) {
      return {
        allowed: false,
        reasonCode: 'ROLLING_FIVE_DAY_CAP_ACTIVE',
        reason: `Rolling 5-trading-day loss cap ($${loaded.rollingFiveDayLossCapAmount.toFixed(2)}) is still reached. Wait for window rollover before resuming.`,
        snapshot: null
      };
    }

    if (loaded.exposure.actualDailyLoss >= loaded.dailyLossLimitAmount - EPSILON || loaded.exposure.actualDailyLoss >= loaded.aiHardDailyCeilingAmount - EPSILON) {
      return {
        allowed: false,
        reasonCode: 'DAILY_LIMIT_ACTIVE',
        reason: 'Daily loss ceiling is currently exhausted. Recovery can resume after the next daily session reset.',
        snapshot: null
      };
    }

    const nowIso = loaded.now.toISOString();
    const nextAuthorizedDdPct =
      loaded.currentOverallDrawdownPct >= loaded.effectiveSafetyPausePct - EPSILON
        ? loaded.currentOverallDrawdownPct
        : null;

    const loadedRecovered = {
      ...loaded,
      storedAuthorizedDdPct: nextAuthorizedDdPct,
      drawdownRecoverySurvivalForced: nextAuthorizedDdPct !== null,
      drawdownSafetyPaused: false,
      drawdownSafetyPauseReason: null,
      drawdownSafetyPausedAt: null,
      accountConsecutiveLosses: 0,
      accountStreakPaused: false,
      accountStreakPauseReason: null,
      accountStreakPausedAt: null,
      existingRiskRow: {
        ...(loaded.existingRiskRow || ({} as any)),
        account_recovery_reset_at: nowIso,
        recovery_authorized_at: nowIso,
        recovery_authorized_by: params.authorizedBy.trim(),
        recovery_authorization_note: params.note?.trim() || null
      }
    };

    const budgetSelection = resolveAdaptiveBudgetSelection({
      adaptiveConfig: loadedRecovered.adaptiveConfig,
      hardDailyLimitPct: loadedRecovered.hardDailyLimitPct,
      aiHardDailyCeilingPct: loadedRecovered.aiHardDailyCeilingPct,
      dailyLossToday: loadedRecovered.exposure.actualDailyLoss,
      dailyLossLimitAmount: loadedRecovered.dailyLossLimitAmount,
      currentOverallDrawdown: loadedRecovered.exposure.currentOverallDrawdown,
      currentOverallDrawdownPct: loadedRecovered.currentOverallDrawdownPct,
      maxOverallDrawdownAmount: loadedRecovered.maxOverallDrawdownAmount,
      rollingFiveDayLossPct: loadedRecovered.rollingFiveDayLossPct,
      rollingFiveDayLossCapPct: loadedRecovered.rollingFiveDayLossCapPct,
      consecutiveLosses: 0,
      accountConsecutiveLosses: 0,
      circuitPaused: false,
      accountStreakPaused: false,
      cooldownActive: false,
      cooldownUntil: loadedRecovered.rolling.cooldownUntil,
      rollingFiveDayPaused: false,
      drawdownSafetyPaused: false,
      drawdownSafetyPauseReason: null,
      drawdownRecoverySurvivalForced: loadedRecovered.drawdownRecoverySurvivalForced,
      permanentDrawdownLocked: false,
      dailyLossLocked: false,
      aiDailyCeilingLocked: false,
      yesterdayClosedNegative: hadPriorLossesOnLastActiveDay(loadedRecovered.trades, loadedRecovered.resetMs)
    });

    const existingCircuits = await fetchUserPausedCircuits(params.supabase, params.userId);
    for (const circuit of existingCircuits) {
      const resetCircuit: PropFirmWatcherCircuitState = {
        ...circuit,
        consecutive_losses: 0,
        paused: false,
        pause_reason: null,
        paused_at: null,
        updated_at: nowIso,
      };
      getCircuitMemoryStore().set(circuit.watcher_id, resetCircuit);
    }
    if (params.supabase && existingCircuits.length > 0) {
      try {
        await params.supabase
          .from('prop_firm_watcher_circuit_states')
          .update({
            consecutive_losses: 0,
            paused: false,
            pause_reason: null,
            paused_at: null,
            updated_at: nowIso,
          })
          .eq('user_id', params.userId)
          .eq('paused', true);
      } catch {
        // non-fatal if circuit table absent
      }
    }

    const snapshot = buildSnapshotFromLoaded({
      loaded: loadedRecovered,
      nominalMode: budgetSelection.nominalMode,
      targetBudgetPct: budgetSelection.targetBudgetPct,
      isStrongConditionsBoost: false,
      modeReason: budgetSelection.modeReason,
      reservedRiskAmount: activeMemoryReservedAmount(params.userId, loaded.now.getTime()),
      dailyLossLocked: false,
      pausedCircuits: [],
      dataSource: loaded.accountTableMissing ? 'memory_fallback' : 'supabase'
    });

    const row = buildPersistRowFromLoaded({
      userId: params.userId,
      loaded: loadedRecovered,
      snapshot,
      effectiveReserved: snapshot.reservedRiskAmount,
      reservationExpiresAt: loaded.existingRiskRow?.reservation_expires_at || null
    });
    row.account_recovery_reset_at = nowIso;
    row.recovery_authorized_at = nowIso;
    row.recovery_authorized_by = params.authorizedBy.trim();
    row.recovery_authorization_note = params.note?.trim() || null;

    const persistRes = await persistAccountRiskRowCAS(
      params.supabase,
      row,
      loaded.existingRiskRow ? (loaded.existingRiskRow.version ?? 0) : null,
      loaded.accountTableMissing
    );
    if (!persistRes.success) {
      return {
        allowed: false,
        reasonCode: 'RECOVERY_PERSIST_FAILED',
        reason: persistRes.error || 'Failed to persist recovery authorization.',
        snapshot
      };
    }

    if (persistRes.extendedColumnsStripped && params.supabase) {
      try {
        await params.supabase.from('system_health_logs').insert({
          service: 'prop-firm-adaptive-risk',
          status: 'PROP_FIRM_RECOVERY_STATE',
          response_time_ms: 0,
          message: JSON.stringify({
            userId: params.userId,
            accountRecoveryResetAt: nowIso,
            authorizedAt: nowIso,
            authorizedBy: params.authorizedBy.trim(),
            note: params.note?.trim() || null,
            drawdownPauseAuthorizedDdPct: nextAuthorizedDdPct,
          }),
          error: null,
        });
      } catch {
        // non-fatal audit log fallback
      }
    }

    return {
      allowed: true,
      reasonCode: 'RECOVERY_AUTHORIZED',
      reason: nextAuthorizedDdPct !== null
        ? `Recovery authorized by ${params.authorizedBy.trim()}. Account resumed strictly in SURVIVAL mode (${loadedRecovered.adaptiveConfig.survivalDailyBudgetPct.toFixed(2)}% daily budget) and will re-pause if drawdown increases by 0.50% or reaches firm max drawdown.`
        : `Recovery authorized by ${params.authorizedBy.trim()}. Account-wide loss streak pause cleared.`,
      snapshot
    };
  });
}

/**
 * Read-safe Prop Firm live risk dashboard snapshot returning all required risk,
 * adaptive budget, four-layer protection state, overall drawdown, and mode/reason metrics without side-effects.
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
  const aiDailyCeilingLocked = loaded.exposure.actualDailyLoss >= loaded.aiHardDailyCeilingAmount - EPSILON;
  const yesterdayClosedNegative = hadPriorLossesOnLastActiveDay(loaded.trades, loaded.resetMs);

  const maxCircuitStreak = pausedCircuits.reduce((max, c) => Math.max(max, c.consecutive_losses || 0), 0);
  const anyAccountWatcherPaused = pausedCircuits.length > 0 && loaded.openWatchers.length === 0 && maxCircuitStreak > 0;

  const budgetSelection = resolveAdaptiveBudgetSelection({
    adaptiveConfig: loaded.adaptiveConfig,
    hardDailyLimitPct: loaded.hardDailyLimitPct,
    aiHardDailyCeilingPct: loaded.aiHardDailyCeilingPct,
    dailyLossToday: loaded.exposure.actualDailyLoss,
    dailyLossLimitAmount: loaded.dailyLossLimitAmount,
    currentOverallDrawdown: loaded.exposure.currentOverallDrawdown,
    currentOverallDrawdownPct: loaded.currentOverallDrawdownPct,
    maxOverallDrawdownAmount: loaded.maxOverallDrawdownAmount,
    rollingFiveDayLossPct: loaded.rollingFiveDayLossPct,
    rollingFiveDayLossCapPct: loaded.rollingFiveDayLossCapPct,
    consecutiveLosses: maxCircuitStreak,
    accountConsecutiveLosses: loaded.accountConsecutiveLosses,
    circuitPaused: anyAccountWatcherPaused,
    accountStreakPaused: loaded.accountStreakPaused,
    cooldownActive: loaded.rolling.cooldownActive,
    cooldownUntil: loaded.rolling.cooldownUntil,
    rollingFiveDayPaused: loaded.rollingFiveDayPaused,
    drawdownSafetyPaused: loaded.drawdownSafetyPaused,
    drawdownSafetyPauseReason: loaded.drawdownSafetyPauseReason,
    drawdownRecoverySurvivalForced: loaded.drawdownRecoverySurvivalForced,
    permanentDrawdownLocked: loaded.permanentDrawdownLocked,
    dailyLossLocked,
    aiDailyCeilingLocked,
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
