import { resolveInstrumentSpec } from './risk-engine.js';
import {
  PropFirmSettings,
  computePropFirmResetBoundaryUtc,
  computeNextResetBoundaryUtc,
  formatTradingDayKey
} from './prop-firm-service.js';
import { ResolvedAccountConfig } from './account-config-resolver.js';
import type { BrokerExecutionProvider } from './broker-execution-provider.js';
import type { BrokerAccount } from './broker-types.js';
import { recordCompletedTrade } from './learning-engine.js';

export type DailyRiskStatus = 'NORMAL' | 'DAILY_LOSS_LOCKED' | 'RECOVERED';
export type AlertDeliveryStatus = 'NONE' | 'PENDING' | 'SENT' | 'FAILED';

export interface DailyLossPolicyConfig {
  accountScope: 'personal' | 'prop';
  configuredLimitAmount: number;
  limitConfiguredExplicitly: boolean;
  startingAccountSize: number;
  resetTime: string;
  resetTimezone: string;
  resetBoundaryUtc: Date;
  nextResetBoundaryUtc: Date;
  tradingDayKey: string;
}

export interface PersistedDailyRiskState {
  id?: string;
  user_id: string;
  account_scope: 'personal' | 'prop';
  trading_day_key: string;
  reset_boundary_utc: string;
  next_reset_boundary_utc: string;
  configured_limit_amount: number;
  start_of_day_equity: number;
  current_equity: number;
  realized_pnl_today: number;
  floating_pnl: number;
  trading_costs_today: number;
  daily_pnl: number;
  daily_loss: number;
  status: DailyRiskStatus;
  locked_at?: string | null;
  lock_reason?: string | null;
  breach_equity?: number | null;
  breach_daily_loss?: number | null;
  alert_delivery_status: AlertDeliveryStatus;
  alert_sent_at?: string | null;
  recovery_sent_at?: string | null;
  reserved_risk_amount: number;
  reservation_expires_at?: string | null;
  version: number;
  last_snapshot_at: string;
  updated_at: string;
}

export interface AuthoritativeDailyLossSnapshot {
  valid: boolean;
  errorCode?: string;
  errorMessage?: string;
  accountScope: 'personal' | 'prop';
  configuredLimitAmount: number;
  startOfDayEquity: number;
  currentEquity: number;
  realizedPnlToday: number;
  priorRealizedPnl: number;
  floatingPnl: number;
  tradingCostsToday: number;
  dailyPnl: number;
  dailyLoss: number;
  openPositionCount: number;
  closedTradeCountToday: number;
  usedBrokerEquity: boolean;
  resetBoundaryUtc: Date;
  nextResetBoundaryUtc: Date;
  tradingDayKey: string;
  snapshotAt: string;
}

export interface EmergencyProtectionReport {
  triggered: boolean;
  cancelledOrderIds: string[];
  closedWatcherIds: string[];
  unverifiedWatcherIds: string[];
  errors: string[];
}

export interface DailyLossGateOutcome {
  allowed: boolean;
  locked: boolean;
  status: DailyRiskStatus;
  reasonCode:
    | 'ALLOWED'
    | 'DAILY_LOSS_LOCKED'
    | 'DAILY_LOSS_LIMIT_BREACHED'
    | 'PROPOSED_RISK_EXCEEDS_REMAINING_DAILY_BUDGET'
    | 'DAILY_LOSS_CONFIG_INVALID'
    | 'DAILY_LOSS_DATA_UNAVAILABLE'
    | 'STALE_MARKET_DATA';
  reason: string;
  configuredLimitAmount: number;
  currentDailyLoss: number;
  dailyPnl: number;
  remainingDailyLossBudget: number;
  startOfDayEquity: number;
  currentEquity: number;
  realizedPnlToday: number;
  floatingPnl: number;
  tradingCostsToday: number;
  reservationToken?: string;
  breachAlertSent?: boolean;
  recoveryAlertSent?: boolean;
  emergencyProtection?: EmergencyProtectionReport;
  snapshot?: AuthoritativeDailyLossSnapshot;
  state?: PersistedDailyRiskState | null;
}

export interface EvaluateDailyLossGateParams {
  supabase: any;
  userId: string;
  accountConfig: ResolvedAccountConfig;
  proposedTradeRisk?: number;
  reserveSlot?: boolean;
  now?: Date;
  telegramChatId?: string | number | null;
  sendTelegramFn?: (chatId: string | number, text: string) => Promise<boolean>;
  brokerProvider?: BrokerExecutionProvider | null;
  brokerAccount?: BrokerAccount | null;
  executionMode?: string;
  currentMarketPriceBySymbol?: Record<string, number>;
  liveQuotesBySymbol?: Record<string, { bid: number; ask: number; timestamp?: number }>;
  priceQuoteLoader?: (symbol: string) => Promise<{ bid: number; ask: number; timestamp?: number } | null>;
  maxQuoteAgeMs?: number;
  enforceOpenPositionProtectionOnBreach?: boolean;
}

const DEFAULT_MAX_QUOTE_AGE_MS = Number(process.env.DAILY_LOSS_MAX_QUOTE_AGE_MS || 180_000);
const RESERVATION_TTL_MS = 120_000;

// Process-wide mutex queues keyed by `${userId}:${accountScope}` so concurrent watchers
// cannot race past the daily loss cap within a single cron run or Node worker.
const accountMutexQueues: Map<string, Promise<void>> =
  (globalThis as any).__gaksDailyLossMutexQueues || new Map<string, Promise<void>>();
(globalThis as any).__gaksDailyLossMutexQueues = accountMutexQueues;

// Fallback in-memory store ONLY used when the remote `account_daily_risk_states`
// table has not been created yet (PGRST205 / missing table), or in pure unit mocks
// without that table.
const memoryDailyRiskStates: Map<string, PersistedDailyRiskState> =
  (globalThis as any).__gaksMemoryDailyRiskStates || new Map<string, PersistedDailyRiskState>();
(globalThis as any).__gaksMemoryDailyRiskStates = memoryDailyRiskStates;

const activeReservationsByToken: Map<string, { key: string; amount: number; expiresAt: number }> =
  (globalThis as any).__gaksDailyLossReservations || new Map();
(globalThis as any).__gaksDailyLossReservations = activeReservationsByToken;

export function clearInMemoryDailyLossTestState() {
  memoryDailyRiskStates.clear();
  activeReservationsByToken.clear();
}

async function withAccountDailyMutex<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = accountMutexQueues.get(key) || Promise.resolve();
  let releaseCurrent!: () => void;
  const current = new Promise<void>((resolve) => {
    releaseCurrent = resolve;
  });
  const chained = previous.then(() => current, () => current);
  accountMutexQueues.set(key, chained);

  await previous.catch(() => {});
  try {
    return await fn();
  } finally {
    releaseCurrent();
    if (accountMutexQueues.get(key) === chained) {
      accountMutexQueues.delete(key);
    }
  }
}

export function isMissingDailyRiskTableError(err: any): boolean {
  if (!err) return false;
  const code = String(err?.code || '').trim().toUpperCase();
  const msg = String(err?.message || err || '').toLowerCase();
  return (
    code === 'PGRST205' ||
    code === '42P01' ||
    (msg.includes('account_daily_risk_states') &&
      (msg.includes('does not exist') || msg.includes('schema cache') || msg.includes('could not find')))
  );
}

/**
 * Authoritatively computes net realized USD P&L for a closed trade,
 * including commissions, swaps, and fees. Never returns NaN.
 */
export function computeTradeRealizedNetPnl(params: {
  pair: string;
  direction?: string | null;
  entryPrice?: number | null;
  exitPrice?: number | null;
  stopLoss?: number | null;
  outcome?: string | null;
  lotSize?: number | null;
  contractSize?: number | null;
  riskAmount?: number | null;
  grossPnl?: number | null;
  netPnl?: number | null;
  commission?: number | null;
  swap?: number | null;
  fees?: number | null;
  realizedR?: number | null;
  lastSignalData?: any;
}): { netPnl: number; grossPnl: number; realizedR: number | null; costs: number; computed: boolean } {
  const commission = Number.isFinite(Number(params.commission)) ? Math.abs(Number(params.commission)) : 0;
  const swap = Number.isFinite(Number(params.swap)) ? Number(params.swap) : 0; // swap can be positive or negative cost
  const fees = Number.isFinite(Number(params.fees)) ? Math.abs(Number(params.fees)) : 0;
  // Standard convention: commission & fees reduce PnL; negative swap reduces PnL, positive swap adds PnL
  const totalCosts = commission + fees + (swap < 0 ? Math.abs(swap) : -swap);

  const explicitNet = Number(params.netPnl);
  const explicitGross = Number(params.grossPnl);
  const entry = Number(params.entryPrice);
  const exit = Number(params.exitPrice);
  const sl = Number(params.stopLoss);

  let computedR: number | null =
    Number.isFinite(Number(params.realizedR)) ? Number(params.realizedR) : null;
  if (computedR === null && Number.isFinite(entry) && Number.isFinite(exit) && Number.isFinite(sl) && sl !== entry) {
    const slDist = Math.abs(entry - sl);
    const isShort = String(params.direction || '').toUpperCase().includes('SELL') ||
      String(params.direction || '').toUpperCase().includes('SHORT');
    const move = isShort ? (entry - exit) : (exit - entry);
    if (slDist > 0) {
      computedR = Number((move / slDist).toFixed(4));
    }
  }

  if (Number.isFinite(explicitNet)) {
    const gross = Number.isFinite(explicitGross) ? explicitGross : explicitNet + totalCosts;
    return {
      netPnl: Number(explicitNet.toFixed(4)),
      grossPnl: Number(gross.toFixed(4)),
      realizedR: computedR,
      costs: Number(totalCosts.toFixed(4)),
      computed: true
    };
  }

  if (Number.isFinite(explicitGross)) {
    return {
      netPnl: Number((explicitGross - totalCosts).toFixed(4)),
      grossPnl: Number(explicitGross.toFixed(4)),
      realizedR: computedR,
      costs: Number(totalCosts.toFixed(4)),
      computed: true
    };
  }

  const lotSize = Number(params.lotSize ?? params.lastSignalData?.lotSize ?? params.lastSignalData?.lot_size);
  if (Number.isFinite(entry) && Number.isFinite(exit) && Number.isFinite(lotSize) && lotSize > 0) {
    const spec = resolveInstrumentSpec(params.pair || 'EURUSD', entry);
    const contractSize = Number(params.contractSize || spec.contractSize || 100000);
    const isShort = String(params.direction || '').toUpperCase().includes('SELL') ||
      String(params.direction || '').toUpperCase().includes('SHORT');
    const diff = isShort ? (entry - exit) : (exit - entry);
    let rawQuotePnl = diff * contractSize * lotSize;

    // Convert quote currency PnL to USD when quote currency is not USD
    const normSymbol = String(params.pair || 'EURUSD').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (spec.quoteCurrency && spec.quoteCurrency !== 'USD') {
      if (normSymbol.startsWith('USD') && exit > 0) {
        rawQuotePnl = rawQuotePnl / exit;
      }
    }

    const net = rawQuotePnl - totalCosts;
    return {
      netPnl: Number(net.toFixed(4)),
      grossPnl: Number(rawQuotePnl.toFixed(4)),
      realizedR: computedR,
      costs: Number(totalCosts.toFixed(4)),
      computed: true
    };
  }

  const riskAmt = Number(
    params.riskAmount ??
    params.lastSignalData?.expectedLoss ??
    params.lastSignalData?.expected_loss ??
    params.lastSignalData?.riskAmount ??
    params.lastSignalData?.risk_amount
  );

  if (Number.isFinite(riskAmt) && riskAmt > 0) {
    if (computedR !== null) {
      const gross = riskAmt * computedR;
      return {
        netPnl: Number((gross - totalCosts).toFixed(4)),
        grossPnl: Number(gross.toFixed(4)),
        realizedR: computedR,
        costs: Number(totalCosts.toFixed(4)),
        computed: true
      };
    }
    const outcomeUpper = String(params.outcome || '').toUpperCase();
    if (outcomeUpper.includes('LOSS') || outcomeUpper === 'SL_HIT') {
      const gross = -riskAmt;
      return {
        netPnl: Number((gross - totalCosts).toFixed(4)),
        grossPnl: Number(gross.toFixed(4)),
        realizedR: -1,
        costs: Number(totalCosts.toFixed(4)),
        computed: true
      };
    }
    if (outcomeUpper === 'BREAKEVEN') {
      return {
        netPnl: Number((-totalCosts).toFixed(4)),
        grossPnl: 0,
        realizedR: 0,
        costs: Number(totalCosts.toFixed(4)),
        computed: true
      };
    }
  }

  return {
    netPnl: Number((-totalCosts).toFixed(4)),
    grossPnl: 0,
    realizedR: computedR,
    costs: Number(totalCosts.toFixed(4)),
    computed: false
  };
}

export function resolveConfiguredDailyLossPolicy(
  accountConfig: ResolvedAccountConfig,
  now: Date = new Date()
): { valid: boolean; policy?: DailyLossPolicyConfig; errorCode?: string; errorMessage?: string } {
  if (!accountConfig || !accountConfig.valid) {
    return {
      valid: false,
      errorCode: 'DAILY_LOSS_CONFIG_INVALID',
      errorMessage: accountConfig?.errorMessage || 'Account configuration is invalid or incomplete.'
    };
  }

  const accountScope: 'personal' | 'prop' = accountConfig.accountType === 'prop' ? 'prop' : 'personal';
  const startingAccountSize = Number(accountConfig.accountSize);
  if (!Number.isFinite(startingAccountSize) || startingAccountSize <= 0) {
    return {
      valid: false,
      errorCode: 'DAILY_LOSS_CONFIG_INVALID',
      errorMessage: 'Account balance/size must be positive to enforce daily loss limit.'
    };
  }

  let configuredLimitAmount = Number(accountConfig.maxDailyLossAmount);
  let limitConfiguredExplicitly = accountConfig.maxDailyLossConfiguredExplicitly !== false;
  let resetTime = String(accountConfig.dailyResetTime || '00:00').trim() || '00:00';
  let resetTimezone = String(accountConfig.dailyResetTimezone || 'UTC').trim() || 'UTC';

  if (accountScope === 'prop' && accountConfig.propFirmSettings) {
    const pf: PropFirmSettings = accountConfig.propFirmSettings;
    const rawLimit = Number(pf.daily_loss_limit);
    if (!Number.isFinite(rawLimit) || rawLimit <= 0) {
      return {
        valid: false,
        errorCode: 'DAILY_LOSS_CONFIG_INVALID',
        errorMessage: `Configured Prop Firm daily_loss_limit (${String(pf.daily_loss_limit)}) must be > 0.`
      };
    }
    configuredLimitAmount =
      pf.daily_loss_limit_type === 'AMOUNT' ? rawLimit : (startingAccountSize * rawLimit) / 100;
    limitConfiguredExplicitly = true;
    resetTime = pf.daily_reset_time || resetTime;
    resetTimezone = pf.daily_reset_timezone || resetTimezone;
  } else {
    if (accountConfig.maxDailyLossExplicitInvalid) {
      return {
        valid: false,
        errorCode: 'DAILY_LOSS_CONFIG_INVALID',
        errorMessage: 'Configured Personal maximum daily loss limit is invalid (<= 0, percentage, or malformed).'
      };
    }
    if (!Number.isFinite(configuredLimitAmount) || configuredLimitAmount <= 0) {
      return {
        valid: false,
        errorCode: 'DAILY_LOSS_CONFIG_INVALID',
        errorMessage: `Configured Personal max daily loss (${String(accountConfig.maxDailyLossAmount)}) must be > 0.`
      };
    }
  }

  const resetBoundaryUtc = computePropFirmResetBoundaryUtc(resetTime, now, resetTimezone);
  const nextResetBoundaryUtc = computeNextResetBoundaryUtc(resetTime, now, resetTimezone);
  const tradingDayKey = formatTradingDayKey(resetBoundaryUtc, resetTimezone);

  return {
    valid: true,
    policy: {
      accountScope,
      configuredLimitAmount: Number(configuredLimitAmount.toFixed(4)),
      limitConfiguredExplicitly,
      startingAccountSize,
      resetTime,
      resetTimezone,
      resetBoundaryUtc,
      nextResetBoundaryUtc,
      tradingDayKey
    }
  };
}

function getTradeDedupKey(t: any): string {
  if (t?.trade_id) return `tid:${String(t.trade_id)}`;
  if (t?.id) return `id:${String(t.id)}`;
  return `w:${String(t?.watcher_id || '')}:${String(t?.opened_at || t?.closed_at || '')}`;
}

function resolveFloatingPnlForOpenWatcher(
  watcher: any,
  quote: { bid: number; ask: number; timestamp?: number },
  fallbackCapital: number,
  now: Date,
  maxQuoteAgeMs: number
): { valid: boolean; floatingPnl: number; costs: number; reason?: string; isStale?: boolean } {
  if (!quote || !Number.isFinite(quote.bid) || !Number.isFinite(quote.ask) || quote.bid <= 0 || quote.ask <= 0) {
    return { valid: false, floatingPnl: 0, costs: 0, reason: `Missing live bid/ask quote for ${watcher?.selected_pair || 'open trade'}` };
  }

  if (typeof quote.timestamp === 'number' && Number.isFinite(quote.timestamp)) {
    const ageMs = now.getTime() - quote.timestamp;
    if (ageMs > maxQuoteAgeMs) {
      return {
        valid: false,
        floatingPnl: 0,
        costs: 0,
        isStale: true,
        reason: `Stale market quote for ${watcher?.selected_pair || 'open trade'} (${Math.round(ageMs / 1000)}s old > ${Math.round(maxQuoteAgeMs / 1000)}s limit)`
      };
    }
  }

  const entryPrice = Number(watcher?.entry_price);
  const stopLoss = Number(watcher?.stop_loss);
  const symbol = String(watcher?.selected_pair || watcher?.symbol || 'EURUSD').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const directionUpper = String(watcher?.direction || '').toUpperCase();
  const isBuy = directionUpper === 'BUY' || directionUpper === 'LONG';
  const isSell = directionUpper === 'SELL' || directionUpper === 'SHORT';

  if (!Number.isFinite(entryPrice) || entryPrice <= 0 || (!isBuy && !isSell)) {
    return { valid: false, floatingPnl: 0, costs: 0, reason: `Open trade ${watcher?.id || symbol} has invalid entry price or direction.` };
  }

  const exitQuotePrice = isBuy ? quote.bid : quote.ask;
  const priceDiff = isBuy ? (exitQuotePrice - entryPrice) : (entryPrice - exitQuotePrice);

  const commission = Number.isFinite(Number(watcher?.commission)) ? Math.abs(Number(watcher.commission)) : 0;
  const fees = Number.isFinite(Number(watcher?.fees)) ? Math.abs(Number(watcher.fees)) : 0;
  const swapRaw = Number.isFinite(Number(watcher?.swap)) ? Number(watcher.swap) : 0;
  const costs = commission + fees + (swapRaw < 0 ? Math.abs(swapRaw) : -swapRaw);

  const lotSize = Number(
    watcher?.lot_size ??
    watcher?.last_signal_data?.lotSize ??
    watcher?.last_signal_data?.lot_size
  );

  if (Number.isFinite(lotSize) && lotSize > 0) {
    const spec = resolveInstrumentSpec(symbol, entryPrice);
    const contractSize = Number(watcher?.contract_size || spec.contractSize || 100000);
    let rawPnl = priceDiff * contractSize * lotSize;
    if (spec.quoteCurrency && spec.quoteCurrency !== 'USD' && symbol.startsWith('USD') && exitQuotePrice > 0) {
      rawPnl = rawPnl / exitQuotePrice;
    }
    return {
      valid: true,
      floatingPnl: Number(rawPnl.toFixed(4)),
      costs: Number(costs.toFixed(4))
    };
  }

  const riskAmt = Number(
    watcher?.expected_loss ??
    watcher?.risk_amount ??
    watcher?.last_signal_data?.expectedLoss ??
    watcher?.last_signal_data?.expected_loss ??
    watcher?.last_signal_data?.riskAmount ??
    watcher?.last_signal_data?.risk_amount
  );

  if (Number.isFinite(riskAmt) && riskAmt > 0 && Number.isFinite(stopLoss) && stopLoss > 0 && stopLoss !== entryPrice) {
    const stopDistance = Math.abs(entryPrice - stopLoss);
    const rawPnl = riskAmt * (priceDiff / stopDistance);
    return {
      valid: true,
      floatingPnl: Number(rawPnl.toFixed(4)),
      costs: Number(costs.toFixed(4))
    };
  }

  // Fallback ONLY if fallbackCapital + watcher risk_percentage exist alongside SL
  const wRiskPct = Number(watcher?.risk_percentage);
  if (
    Number.isFinite(fallbackCapital) &&
    fallbackCapital > 0 &&
    Number.isFinite(wRiskPct) &&
    wRiskPct > 0 &&
    Number.isFinite(stopLoss) &&
    stopLoss > 0 &&
    stopLoss !== entryPrice
  ) {
    const estRisk = (fallbackCapital * wRiskPct) / 100;
    const stopDistance = Math.abs(entryPrice - stopLoss);
    const rawPnl = estRisk * (priceDiff / stopDistance);
    return {
      valid: true,
      floatingPnl: Number(rawPnl.toFixed(4)),
      costs: Number(costs.toFixed(4))
    };
  }

  return {
    valid: false,
    floatingPnl: 0,
    costs: 0,
    reason: `Open trade ${watcher?.id || symbol} lacks position sizing (lot_size/risk_amount) for live floating P&L verification.`
  };
}

/**
 * Computes authoritative Daily P&L from equity delta:
 *   Daily P&L = Current Equity - Start-of-Day Equity
 * Includes realized P&L from today's closed trades (wins & losses),
 * live floating P&L on open positions, and trading costs (commissions/swaps/fees).
 * Fails closed when open position quotes, P&L, or equity are missing/stale.
 */
export async function computeAuthoritativeDailyLossSnapshot(params: {
  supabase: any;
  userId: string;
  policy: DailyLossPolicyConfig;
  existingState?: PersistedDailyRiskState | null;
  now?: Date;
  brokerAccount?: BrokerAccount | null;
  hasBrokerProvider?: boolean;
  executionMode?: string;
  currentMarketPriceBySymbol?: Record<string, number>;
  liveQuotesBySymbol?: Record<string, { bid: number; ask: number; timestamp?: number }>;
  priceQuoteLoader?: (symbol: string) => Promise<{ bid: number; ask: number; timestamp?: number } | null>;
  maxQuoteAgeMs?: number;
}): Promise<AuthoritativeDailyLossSnapshot> {
  const now = params.now ?? new Date();
  const { policy, supabase, userId } = params;
  const maxQuoteAgeMs = params.maxQuoteAgeMs ?? DEFAULT_MAX_QUOTE_AGE_MS;

  // 1. Load closed trades for user
  let trades: any[] = [];
  if (supabase && userId) {
    const { data, error } = await supabase
      .from('trade_learning')
      .select('*')
      .eq('user_id', userId);
    if (error) {
      return {
        valid: false,
        errorCode: 'DAILY_LOSS_DATA_UNAVAILABLE',
        errorMessage: `Failed to load closed trade history: ${error.message || String(error)}`,
        accountScope: policy.accountScope,
        configuredLimitAmount: policy.configuredLimitAmount,
        startOfDayEquity: policy.startingAccountSize,
        currentEquity: policy.startingAccountSize,
        realizedPnlToday: 0,
        priorRealizedPnl: 0,
        floatingPnl: 0,
        tradingCostsToday: 0,
        dailyPnl: 0,
        dailyLoss: 0,
        openPositionCount: 0,
        closedTradeCountToday: 0,
        usedBrokerEquity: false,
        resetBoundaryUtc: policy.resetBoundaryUtc,
        nextResetBoundaryUtc: policy.nextResetBoundaryUtc,
        tradingDayKey: policy.tradingDayKey,
        snapshotAt: now.toISOString()
      };
    }
    trades = data || [];
  }

  // 2. Load open ACTIVE watchers for user (bot-managed positions)
  let openWatchers: any[] = [];
  if (supabase && userId) {
    const { data, error } = await supabase
      .from('watchers')
      .select('*')
      .eq('user_id', userId)
      .eq('status', 'active')
      .eq('trade_status', 'ACTIVE');
    if (error) {
      return {
        valid: false,
        errorCode: 'DAILY_LOSS_DATA_UNAVAILABLE',
        errorMessage: `Failed to load active positions: ${error.message || String(error)}`,
        accountScope: policy.accountScope,
        configuredLimitAmount: policy.configuredLimitAmount,
        startOfDayEquity: policy.startingAccountSize,
        currentEquity: policy.startingAccountSize,
        realizedPnlToday: 0,
        priorRealizedPnl: 0,
        floatingPnl: 0,
        tradingCostsToday: 0,
        dailyPnl: 0,
        dailyLoss: 0,
        openPositionCount: 0,
        closedTradeCountToday: 0,
        usedBrokerEquity: false,
        resetBoundaryUtc: policy.resetBoundaryUtc,
        nextResetBoundaryUtc: policy.nextResetBoundaryUtc,
        tradingDayKey: policy.tradingDayKey,
        snapshotAt: now.toISOString()
      };
    }
    openWatchers = data || [];
  }

  // 3. Partition closed trades cleanly by configured resetBoundaryUtc and deduplicate
  const resetMs = policy.resetBoundaryUtc.getTime();
  const closedTradeIds = new Set<string>();
  let priorRealizedPnl = 0;
  let realizedPnlToday = 0;
  let closedCostsToday = 0;
  let closedTradeCountToday = 0;

  for (const t of trades) {
    const dedupKey = getTradeDedupKey(t);
    if (closedTradeIds.has(dedupKey)) continue;
    closedTradeIds.add(dedupKey);
    if (t.watcher_id && t.opened_at) {
      closedTradeIds.add(`w:${String(t.watcher_id)}:${String(t.opened_at)}`);
    }

    const pnlInfo = computeTradeRealizedNetPnl({
      pair: t.pair || t.symbol || 'EURUSD',
      direction: t.direction,
      entryPrice: t.entry_price ?? t.actual_entry_price,
      exitPrice: t.exit_price,
      stopLoss: t.stop_loss,
      outcome: t.outcome,
      lotSize: t.lot_size,
      contractSize: t.contract_size,
      riskAmount: t.risk_amount,
      grossPnl: t.gross_pnl,
      netPnl: t.net_pnl,
      commission: t.commission,
      swap: t.swap,
      fees: t.fees,
      realizedR: t.realized_r
    });

    const closedTsRaw = t.closed_at || t.created_at;
    const closedMs = closedTsRaw ? new Date(closedTsRaw).getTime() : NaN;
    if (Number.isFinite(closedMs) && closedMs >= resetMs) {
      realizedPnlToday += pnlInfo.netPnl;
      closedCostsToday += pnlInfo.costs;
      closedTradeCountToday++;
    } else {
      priorRealizedPnl += pnlInfo.netPnl;
    }
  }

  // 4. Filter out any ACTIVE watcher whose trade_id was already recorded closed (zero double-counting!)
  const dedupedOpenWatchers = openWatchers.filter((w) => {
    const tid = w.active_trade_id || w.last_signal_data?.trade_id || w.last_signal_data?.tradeId;
    if (tid && closedTradeIds.has(`tid:${String(tid)}`)) return false;
    if (w.id && w.opened_at && closedTradeIds.has(`w:${String(w.id)}:${String(w.opened_at)}`)) return false;
    return true;
  });

  // 5. Compute live floating P&L & open costs on every open position
  let floatingPnl = 0;
  let openCosts = 0;
  for (const w of dedupedOpenWatchers) {
    const sym = String(w.selected_pair || w.symbol || '').toUpperCase().trim();
    const cleanSym = sym.replace('/', '');
    let quote: { bid: number; ask: number; timestamp?: number } | null =
      params.liveQuotesBySymbol?.[sym] ||
      params.liveQuotesBySymbol?.[cleanSym] ||
      null;

    if (!quote && params.priceQuoteLoader) {
      try {
        quote = await params.priceQuoteLoader(sym);
      } catch {
        quote = null;
      }
    }

    if (!quote) {
      const hint =
        params.currentMarketPriceBySymbol?.[sym] ??
        params.currentMarketPriceBySymbol?.[cleanSym];
      if (typeof hint === 'number' && Number.isFinite(hint) && hint > 0) {
        quote = { bid: hint, ask: hint, timestamp: now.getTime() };
      }
    }

    if (!quote) {
      return {
        valid: false,
        errorCode: 'DAILY_LOSS_DATA_UNAVAILABLE',
        errorMessage: `Live market quote unavailable to value open position on ${sym || w.id}.`,
        accountScope: policy.accountScope,
        configuredLimitAmount: policy.configuredLimitAmount,
        startOfDayEquity: policy.startingAccountSize,
        currentEquity: policy.startingAccountSize,
        realizedPnlToday: Number(realizedPnlToday.toFixed(4)),
        priorRealizedPnl: Number(priorRealizedPnl.toFixed(4)),
        floatingPnl: 0,
        tradingCostsToday: Number(closedCostsToday.toFixed(4)),
        dailyPnl: 0,
        dailyLoss: 0,
        openPositionCount: dedupedOpenWatchers.length,
        closedTradeCountToday,
        usedBrokerEquity: false,
        resetBoundaryUtc: policy.resetBoundaryUtc,
        nextResetBoundaryUtc: policy.nextResetBoundaryUtc,
        tradingDayKey: policy.tradingDayKey,
        snapshotAt: now.toISOString()
      };
    }

    const fp = resolveFloatingPnlForOpenWatcher(w, quote, policy.startingAccountSize, now, maxQuoteAgeMs);
    if (!fp.valid) {
      return {
        valid: false,
        errorCode: fp.isStale ? 'STALE_MARKET_DATA' : 'DAILY_LOSS_DATA_UNAVAILABLE',
        errorMessage: fp.reason || `Cannot verify open position P&L for ${sym}.`,
        accountScope: policy.accountScope,
        configuredLimitAmount: policy.configuredLimitAmount,
        startOfDayEquity: policy.startingAccountSize,
        currentEquity: policy.startingAccountSize,
        realizedPnlToday: Number(realizedPnlToday.toFixed(4)),
        priorRealizedPnl: Number(priorRealizedPnl.toFixed(4)),
        floatingPnl: 0,
        tradingCostsToday: Number(closedCostsToday.toFixed(4)),
        dailyPnl: 0,
        dailyLoss: 0,
        openPositionCount: dedupedOpenWatchers.length,
        closedTradeCountToday,
        usedBrokerEquity: false,
        resetBoundaryUtc: policy.resetBoundaryUtc,
        nextResetBoundaryUtc: policy.nextResetBoundaryUtc,
        tradingDayKey: policy.tradingDayKey,
        snapshotAt: now.toISOString()
      };
    }

    floatingPnl += fp.floatingPnl;
    openCosts += fp.costs;
  }

  // 6. Determine authoritative Start-of-Day Equity and Current Equity
  // Only trust brokerAccount.equity when connected to a real LIVE or explicitly tracked PAPER broker account
  // (never use TheoreticalBrokerProvider's hardcoded dummy $10,000 balance).
  const modeUpper = String(params.executionMode || process.env.EXECUTION_MODE || 'THEORETICAL').toUpperCase();
  const brokerEquityRaw = params.brokerAccount?.equity;
  const brokerAccountInvalidOrMissing =
    (modeUpper === 'LIVE' || modeUpper === 'PAPER') &&
    params.brokerAccount?.accountId !== 'theo-account' &&
    (
      (params.brokerAccount !== undefined && (
        params.brokerAccount === null ||
        typeof brokerEquityRaw !== 'number' ||
        !Number.isFinite(brokerEquityRaw)
      )) ||
      (Boolean(params.hasBrokerProvider) && !params.brokerAccount)
    );

  if (brokerAccountInvalidOrMissing) {
    return {
      valid: false,
      errorCode: 'DAILY_LOSS_DATA_UNAVAILABLE',
      errorMessage: `${modeUpper} broker account equity is missing or invalid; failing closed.`,
      accountScope: policy.accountScope,
      configuredLimitAmount: policy.configuredLimitAmount,
      startOfDayEquity: 0,
      currentEquity: 0,
      realizedPnlToday: 0,
      priorRealizedPnl: 0,
      floatingPnl: 0,
      tradingCostsToday: 0,
      dailyPnl: 0,
      dailyLoss: 0,
      openPositionCount: dedupedOpenWatchers.length,
      closedTradeCountToday,
      usedBrokerEquity: false,
      resetBoundaryUtc: policy.resetBoundaryUtc,
      nextResetBoundaryUtc: policy.nextResetBoundaryUtc,
      tradingDayKey: policy.tradingDayKey,
      snapshotAt: now.toISOString()
    };
  }

  const hasRealBrokerEquity =
    Boolean(params.brokerAccount) &&
    params.brokerAccount?.accountId !== 'theo-account' &&
    (modeUpper === 'LIVE' || modeUpper === 'PAPER') &&
    typeof brokerEquityRaw === 'number' &&
    Number.isFinite(brokerEquityRaw);

  const sameDayBaselineExists =
    Boolean(params.existingState) &&
    params.existingState?.trading_day_key === policy.tradingDayKey &&
    Number.isFinite(Number(params.existingState?.start_of_day_equity));

  let startOfDayEquity: number;
  let currentEquity: number;

  if (hasRealBrokerEquity) {
    currentEquity = Number(params.brokerAccount!.equity);
    if (sameDayBaselineExists) {
      startOfDayEquity = Number(params.existingState!.start_of_day_equity);
    } else {
      // Derive start-of-day equity from current broker equity back out today's realized + floating + open costs
      const netTodayFromLedger = realizedPnlToday + floatingPnl - openCosts;
      startOfDayEquity = Number((currentEquity - netTodayFromLedger).toFixed(4));
    }
  } else {
    if (sameDayBaselineExists) {
      startOfDayEquity = Number(params.existingState!.start_of_day_equity);
    } else {
      startOfDayEquity = Number((policy.startingAccountSize + priorRealizedPnl).toFixed(4));
    }
    const netToday = realizedPnlToday + floatingPnl - openCosts;
    currentEquity = Number((startOfDayEquity + netToday).toFixed(4));
  }

  if (!Number.isFinite(startOfDayEquity) || !Number.isFinite(currentEquity)) {
    return {
      valid: false,
      errorCode: 'DAILY_LOSS_DATA_UNAVAILABLE',
      errorMessage: 'Account start-of-day equity or current equity is unavailable.',
      accountScope: policy.accountScope,
      configuredLimitAmount: policy.configuredLimitAmount,
      startOfDayEquity: 0,
      currentEquity: 0,
      realizedPnlToday: 0,
      priorRealizedPnl: 0,
      floatingPnl: 0,
      tradingCostsToday: 0,
      dailyPnl: 0,
      dailyLoss: 0,
      openPositionCount: dedupedOpenWatchers.length,
      closedTradeCountToday,
      usedBrokerEquity: hasRealBrokerEquity,
      resetBoundaryUtc: policy.resetBoundaryUtc,
      nextResetBoundaryUtc: policy.nextResetBoundaryUtc,
      tradingDayKey: policy.tradingDayKey,
      snapshotAt: now.toISOString()
    };
  }

  // AUTHORITATIVE FORMULA: Daily P&L = Current Equity - Start-of-Day Equity
  const dailyPnl = Number((currentEquity - startOfDayEquity).toFixed(4));
  const dailyLoss = dailyPnl < 0 ? Number(Math.abs(dailyPnl).toFixed(4)) : 0;

  return {
    valid: true,
    accountScope: policy.accountScope,
    configuredLimitAmount: policy.configuredLimitAmount,
    startOfDayEquity,
    currentEquity,
    realizedPnlToday: Number(realizedPnlToday.toFixed(4)),
    priorRealizedPnl: Number(priorRealizedPnl.toFixed(4)),
    floatingPnl: Number((floatingPnl - openCosts).toFixed(4)),
    tradingCostsToday: Number((closedCostsToday + openCosts).toFixed(4)),
    dailyPnl,
    dailyLoss,
    openPositionCount: dedupedOpenWatchers.length,
    closedTradeCountToday,
    usedBrokerEquity: hasRealBrokerEquity,
    resetBoundaryUtc: policy.resetBoundaryUtc,
    nextResetBoundaryUtc: policy.nextResetBoundaryUtc,
    tradingDayKey: policy.tradingDayKey,
    snapshotAt: now.toISOString()
  };
}

async function loadPersistedDailyRiskState(
  supabase: any,
  userId: string,
  accountScope: 'personal' | 'prop'
): Promise<{ state: PersistedDailyRiskState | null; tableMissing: boolean; error: string | null }> {
  const memKey = `${userId}:${accountScope}`;
  if (!supabase || !userId) {
    return { state: memoryDailyRiskStates.get(memKey) || null, tableMissing: true, error: null };
  }
  try {
    const { data, error } = await supabase
      .from('account_daily_risk_states')
      .select('*')
      .eq('user_id', userId)
      .eq('account_scope', accountScope)
      .maybeSingle();

    if (error) {
      if (isMissingDailyRiskTableError(error)) {
        return { state: memoryDailyRiskStates.get(memKey) || null, tableMissing: true, error: null };
      }
      return { state: null, tableMissing: false, error: error.message || String(error) };
    }
    return { state: (data as PersistedDailyRiskState) || null, tableMissing: false, error: null };
  } catch (err: any) {
    if (isMissingDailyRiskTableError(err)) {
      return { state: memoryDailyRiskStates.get(memKey) || null, tableMissing: true, error: null };
    }
    return { state: null, tableMissing: false, error: err?.message || String(err) };
  }
}

async function upsertPersistedDailyRiskStateCAS(
  supabase: any,
  nextState: PersistedDailyRiskState,
  expectedVersion: number | null,
  tableMissing: boolean
): Promise<{ saved: PersistedDailyRiskState | null; conflict: boolean; error: string | null }> {
  const memKey = `${nextState.user_id}:${nextState.account_scope}`;
  if (tableMissing || !supabase) {
    const current = memoryDailyRiskStates.get(memKey);
    if (expectedVersion !== null && current && current.version !== expectedVersion) {
      return { saved: null, conflict: true, error: 'In-memory CAS version conflict' };
    }
    const stored: PersistedDailyRiskState = {
      ...nextState,
      version: expectedVersion !== null ? expectedVersion + 1 : (current ? current.version + 1 : 1)
    };
    memoryDailyRiskStates.set(memKey, stored);
    return { saved: stored, conflict: false, error: null };
  }

  try {
    if (expectedVersion === null) {
      const insertRow = { ...nextState, version: 1 };
      const { data, error } = await supabase
        .from('account_daily_risk_states')
        .insert(insertRow)
        .select()
        .maybeSingle();

      if (error) {
        if (error.code === '23505') {
          return { saved: null, conflict: true, error: 'Concurrent insert conflict' };
        }
        if (isMissingDailyRiskTableError(error)) {
          const fallback: PersistedDailyRiskState = { ...nextState, version: 1 };
          memoryDailyRiskStates.set(memKey, fallback);
          return { saved: fallback, conflict: false, error: null };
        }
        return { saved: null, conflict: false, error: error.message || String(error) };
      }
      return { saved: (data as PersistedDailyRiskState) || insertRow, conflict: false, error: null };
    }

    const updatedPayload = {
      ...nextState,
      version: expectedVersion + 1
    };
    const { data, error } = await supabase
      .from('account_daily_risk_states')
      .update(updatedPayload)
      .eq('user_id', nextState.user_id)
      .eq('account_scope', nextState.account_scope)
      .eq('version', expectedVersion)
      .select()
      .maybeSingle();

    if (error) {
      if (isMissingDailyRiskTableError(error)) {
        memoryDailyRiskStates.set(memKey, updatedPayload);
        return { saved: updatedPayload, conflict: false, error: null };
      }
      return { saved: null, conflict: false, error: error.message || String(error) };
    }

    if (!data) {
      return { saved: null, conflict: true, error: 'CAS version conflict on account_daily_risk_states' };
    }

    return { saved: data as PersistedDailyRiskState, conflict: false, error: null };
  } catch (err: any) {
    return { saved: null, conflict: false, error: err?.message || String(err) };
  }
}

export function buildDailyLossBreachTelegramMessage(params: {
  maxDailyLoss: number;
  actualDailyLoss: number;
}): string {
  return [
    '🔴 DAILY LOSS LIMIT REACHED',
    '',
    `Maximum daily loss: $${Number(params.maxDailyLoss).toFixed(2)}`,
    `Actual daily loss: $${Number(params.actualDailyLoss).toFixed(2)}`,
    '',
    'Trading has been locked for this account until the next configured trading day.'
  ].join('\n');
}

export function buildDailyLossRecoveryTelegramMessage(params: {
  maxDailyLoss: number;
  startOfDayEquity: number;
  tradingDayKey: string;
  resetTimezone: string;
}): string {
  return [
    '🟢 DAILY LOSS LOCKOUT RESET',
    '',
    `Trading day: ${params.tradingDayKey} (${params.resetTimezone})`,
    `Maximum daily loss: $${Number(params.maxDailyLoss).toFixed(2)}`,
    `Fresh start-of-day equity: $${Number(params.startOfDayEquity).toFixed(2)}`,
    '',
    'Daily loss lockout has reset for the new trading day. Normal monitoring and trade authorization have resumed.'
  ].join('\n');
}

async function resolveTelegramChatId(supabase: any, userId: string, provided?: string | number | null): Promise<string | number | null> {
  if (provided) return provided;
  if (!supabase || !userId) return null;
  try {
    const { data } = await supabase
      .from('telegram_connections')
      .select('telegram_chat_id, connected')
      .eq('user_id', userId)
      .maybeSingle();
    if (data?.connected && data?.telegram_chat_id) {
      return data.telegram_chat_id;
    }
  } catch {
    // ignore
  }
  return null;
}

/**
 * Protects open bot-managed positions and cancels pending risk-increasing orders
 * immediately when daily loss limit is breached.
 * Never touches non-bot manual positions and never marks positions closed until
 * broker confirms closure.
 */
export async function protectAccountOnDailyLossBreach(params: {
  supabase: any;
  userId: string;
  brokerProvider?: BrokerExecutionProvider | null;
  executionMode?: string;
  liveQuotesBySymbol?: Record<string, { bid: number; ask: number; timestamp?: number }>;
  allowAutoLiquidation?: boolean;
  now?: Date;
}): Promise<EmergencyProtectionReport> {
  const report: EmergencyProtectionReport = {
    triggered: true,
    cancelledOrderIds: [],
    closedWatcherIds: [],
    unverifiedWatcherIds: [],
    errors: []
  };
  const now = params.now ?? new Date();
  const modeUpper = String(params.executionMode || process.env.EXECUTION_MODE || 'THEORETICAL').toUpperCase();
  const isBrokerManaged = Boolean(params.brokerProvider) && (modeUpper === 'LIVE' || modeUpper === 'PAPER');
  const allowAutoLiquidation = params.allowAutoLiquidation === true;

  // 1. Cancel pending risk-increasing entry orders when broker provider supports active orders
  if (isBrokerManaged && params.brokerProvider) {
    try {
      const recentOrders = await params.brokerProvider.getRecentOrders(50);
      const pendingOrders = (recentOrders || []).filter((o) =>
        ['PENDING', 'SUBMITTED', 'ACCEPTED'].includes(String(o.status || '').toUpperCase())
      );
      for (const order of pendingOrders) {
        try {
          const cancelled = await params.brokerProvider.cancelOrder(order.orderId);
          if (cancelled) {
            report.cancelledOrderIds.push(order.orderId);
          } else {
            report.errors.push(`Broker declined cancelling pending order ${order.orderId}`);
          }
        } catch (cancelErr: any) {
          report.errors.push(`Error cancelling order ${order.orderId}: ${cancelErr?.message || String(cancelErr)}`);
        }
      }
    } catch (ordErr: any) {
      report.errors.push(`Failed inspecting pending broker orders: ${ordErr?.message || String(ordErr)}`);
    }
  }

  // 2. Inspect bot-managed watchers for this user ONLY
  if (!params.supabase || !params.userId) return report;

  const { data: userWatchers, error: wErr } = await params.supabase
    .from('watchers')
    .select('*')
    .eq('user_id', params.userId)
    .eq('status', 'active');

  if (wErr || !userWatchers) {
    if (wErr) report.errors.push(`Failed loading user watchers: ${wErr.message}`);
    return report;
  }

  // Clear pending unconfirmed zones on WAITING watchers so they cannot dwell/enter during lockout
  for (const w of userWatchers) {
    if (String(w.trade_status || 'WAITING').toUpperCase() === 'WAITING' && w.zone_data) {
      try {
        await params.supabase
          .from('watchers')
          .update({
            zone_data: null,
            zone_status: 'NO_ZONE',
            zone_high: null,
            zone_low: null,
            zone_type: null,
            zone_tapped_at: null,
            updated_at: now.toISOString()
          })
          .eq('id', w.id);
      } catch {
        // non-fatal
      }
    }
  }

  // Only liquidate bot-managed ACTIVE positions when explicitly authorized by user emergency-risk policy
  const botManagedActive = allowAutoLiquidation
    ? userWatchers.filter((w: any) => String(w.trade_status || '').toUpperCase() === 'ACTIVE')
    : [];

  for (const w of botManagedActive) {
    const symbol = String(w.selected_pair || w.symbol || '').toUpperCase().trim();
    const watcherExecSource = String(w.execution_source || modeUpper).toUpperCase();
    const usesLiveOrPaperBroker =
      Boolean(params.brokerProvider) &&
      (modeUpper === 'LIVE' || modeUpper === 'PAPER' || watcherExecSource === 'LIVE' || watcherExecSource === 'PAPER');

    if (!usesLiveOrPaperBroker || !params.brokerProvider) {
      // Theoretical / signal-only mode: there is no automated broker order to close, so record
      // honestly as unclosed/alert-only and prevent new entries without faking a fill.
      report.unverifiedWatcherIds.push(w.id);
      continue;
    }

    try {
      const closedConfirmed = await params.brokerProvider.closePosition(symbol);
      if (!closedConfirmed) {
        report.unverifiedWatcherIds.push(w.id);
        report.errors.push(`Broker closePosition returned false for ${symbol} (watcher ${w.id})`);
        continue;
      }

      const verifyPos = await params.brokerProvider.getPosition(symbol);
      if (verifyPos) {
        report.unverifiedWatcherIds.push(w.id);
        report.errors.push(`Broker still shows open position on ${symbol} after close request (watcher ${w.id})`);
        continue;
      }

      // Only mark closed AFTER broker confirms position is closed!
      const tradeId = w.active_trade_id || w.last_signal_data?.trade_id || `TR-LOCK-${w.id}-${Date.now()}`;
      const brokerPnl = await params.brokerProvider.getTradePnL(tradeId).catch(() => null);
      const quote = params.liveQuotesBySymbol?.[symbol];
      const isBuy = String(w.direction || 'BUY').toUpperCase() === 'BUY';
      const resolvedExit = quote ? (isBuy ? quote.bid : quote.ask) : Number(w.entry_price);
      const computed = computeTradeRealizedNetPnl({
        pair: symbol,
        direction: w.direction,
        entryPrice: Number(w.entry_price),
        exitPrice: resolvedExit,
        stopLoss: Number(w.stop_loss),
        outcome: 'LOSS',
        lotSize: w.lot_size,
        contractSize: w.contract_size,
        riskAmount: w.risk_amount ?? w.expected_loss,
        grossPnl: brokerPnl?.grossPnL,
        netPnl: brokerPnl?.netPnL,
        commission: brokerPnl?.commission ?? w.commission,
        swap: brokerPnl?.swap ?? w.swap,
        fees: brokerPnl?.fees,
        lastSignalData: w.last_signal_data
      });

      await recordCompletedTrade(params.supabase, {
        user_id: params.userId,
        watcher_id: w.id,
        trade_id: tradeId,
        pair: symbol,
        timeframe: w.selected_timeframe || 'H1',
        strategy_mode: w.strategy_mode || 'HYBRID',
        entry_price: Number(w.entry_price) || 0,
        stop_loss: w.stop_loss ? Number(w.stop_loss) : null,
        take_profit: w.take_profit ? Number(w.take_profit) : null,
        exit_price: resolvedExit,
        direction: w.direction,
        outcome: computed.netPnl > 0 ? 'WIN' : (computed.netPnl < 0 ? 'LOSS' : 'BREAKEVEN'),
        opened_at: w.opened_at || now.toISOString(),
        closed_at: now.toISOString(),
        gross_pnl: computed.grossPnl,
        net_pnl: computed.netPnl,
        commission: brokerPnl?.commission ?? w.commission ?? 0,
        swap: brokerPnl?.swap ?? w.swap ?? 0,
        fees: brokerPnl?.fees ?? 0,
        realized_r: computed.realizedR,
        outcome_source: 'DAILY_LOSS_EMERGENCY_CLOSE',
        notes: 'Closed following verified DAILY_LOSS_LOCKED emergency protection and broker confirmation.'
      });

      await params.supabase
        .from('watchers')
        .update({
          trade_status: 'COOLDOWN',
          active_trade_id: null,
          zone_data: null,
          zone_status: 'NO_ZONE',
          zone_high: null,
          zone_low: null,
          closed_at: now.toISOString(),
          cooldown_until: new Date(now.getTime() + 4 * 60 * 60 * 1000).toISOString(),
          updated_at: now.toISOString()
        })
        .eq('id', w.id);

      report.closedWatcherIds.push(w.id);
    } catch (closeErr: any) {
      report.unverifiedWatcherIds.push(w.id);
      report.errors.push(`Emergency close failed for watcher ${w.id} (${symbol}): ${closeErr?.message || String(closeErr)}`);
    }
  }

  return report;
}

/**
 * Releases an in-flight daily-loss trade reservation once order placement & watcher update finish or abort.
 */
export async function releaseDailyLossTradeSlot(params: {
  supabase: any;
  userId: string;
  accountScope: 'personal' | 'prop';
  reservationToken?: string;
}): Promise<void> {
  if (!params.reservationToken) return;
  const entry = activeReservationsByToken.get(params.reservationToken);
  activeReservationsByToken.delete(params.reservationToken);
  if (!entry) return;

  const mutexKey = `${params.userId}:${params.accountScope}`;
  await withAccountDailyMutex(mutexKey, async () => {
    const loaded = await loadPersistedDailyRiskState(params.supabase, params.userId, params.accountScope);
    if (!loaded.state) return;

    const currentReserved = Number(loaded.state.reserved_risk_amount || 0);
    const updatedReserved = Math.max(0, Number((currentReserved - entry.amount).toFixed(4)));
    await upsertPersistedDailyRiskStateCAS(
      params.supabase,
      {
        ...loaded.state,
        reserved_risk_amount: updatedReserved,
        reservation_expires_at: updatedReserved > 0 ? loaded.state.reservation_expires_at : null,
        updated_at: new Date().toISOString()
      },
      loaded.state.version,
      loaded.tableMissing
    );
  });
}

function getEffectiveReservedRisk(state: PersistedDailyRiskState | null, now: Date): number {
  if (!state) return 0;
  const raw = Number(state.reserved_risk_amount || 0);
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  if (state.reservation_expires_at) {
    const expMs = new Date(state.reservation_expires_at).getTime();
    if (Number.isFinite(expMs) && now.getTime() > expMs) {
      return 0;
    }
  }
  return raw;
}

/**
 * Authoritative Daily-Loss Enforcement & Lockout Gate.
 * Must be invoked:
 *  - Before authorizing any new trade
 *  - Immediately before placing any broker order or sending a trade signal
 *  - On broker position/execution reconciliation
 *  - During active/scheduled monitoring
 *  - After any trade closure or P&L update
 */
export async function evaluateAndEnforceDailyLossGate(
  params: EvaluateDailyLossGateParams
): Promise<DailyLossGateOutcome> {
  const now = params.now ?? new Date();
  const policyRes = resolveConfiguredDailyLossPolicy(params.accountConfig, now);

  if (!policyRes.valid || !policyRes.policy) {
    return {
      allowed: false,
      locked: false,
      status: 'NORMAL',
      reasonCode: 'DAILY_LOSS_CONFIG_INVALID',
      reason: policyRes.errorMessage || 'Daily loss limit configuration is invalid.',
      configuredLimitAmount: 0,
      currentDailyLoss: 0,
      dailyPnl: 0,
      remainingDailyLossBudget: 0,
      startOfDayEquity: 0,
      currentEquity: 0,
      realizedPnlToday: 0,
      floatingPnl: 0,
      tradingCostsToday: 0
    };
  }

  const policy = policyRes.policy;
  const mutexKey = `${params.userId}:${policy.accountScope}`;

  return withAccountDailyMutex(mutexKey, async () => {
    const loaded = await loadPersistedDailyRiskState(params.supabase, params.userId, policy.accountScope);
    if (loaded.error) {
      return {
        allowed: false,
        locked: false,
        status: 'NORMAL',
        reasonCode: 'DAILY_LOSS_DATA_UNAVAILABLE',
        reason: `Failed to verify persistent daily loss lockout state: ${loaded.error}`,
        configuredLimitAmount: policy.configuredLimitAmount,
        currentDailyLoss: 0,
        dailyPnl: 0,
        remainingDailyLossBudget: 0,
        startOfDayEquity: policy.startingAccountSize,
        currentEquity: policy.startingAccountSize,
        realizedPnlToday: 0,
        floatingPnl: 0,
        tradingCostsToday: 0
      };
    }

    let existing = loaded.state;
    let recoveryAlertSent = false;
    let breachAlertSent = false;
    let emergencyProtection: EmergencyProtectionReport | undefined;

    // 1. Check whether existing persisted lockout belongs to a PREVIOUS trading day
    if (existing && existing.status === 'DAILY_LOSS_LOCKED') {
      const nextResetMs = new Date(existing.next_reset_boundary_utc).getTime();
      const canAttemptReset =
        Number.isFinite(nextResetMs) &&
        now.getTime() >= nextResetMs &&
        existing.trading_day_key !== policy.tradingDayKey;

      if (!canAttemptReset) {
        // Still inside locked trading day! Never unlock early on restart/cron/config reload.
        return {
          allowed: false,
          locked: true,
          status: 'DAILY_LOSS_LOCKED',
          reasonCode: 'DAILY_LOSS_LOCKED',
          reason: existing.lock_reason || `Account is DAILY_LOSS_LOCKED until ${existing.next_reset_boundary_utc}.`,
          configuredLimitAmount: policy.configuredLimitAmount,
          currentDailyLoss: Number(existing.breach_daily_loss ?? existing.daily_loss ?? policy.configuredLimitAmount),
          dailyPnl: Number(existing.daily_pnl ?? -(existing.breach_daily_loss ?? policy.configuredLimitAmount)),
          remainingDailyLossBudget: 0,
          startOfDayEquity: Number(existing.start_of_day_equity ?? policy.startingAccountSize),
          currentEquity: Number(existing.breach_equity ?? existing.current_equity ?? policy.startingAccountSize),
          realizedPnlToday: Number(existing.realized_pnl_today ?? 0),
          floatingPnl: Number(existing.floating_pnl ?? 0),
          tradingCostsToday: Number(existing.trading_costs_today ?? 0),
          state: existing
        };
      }
    }

    let resolvedBrokerAccount = params.brokerAccount;
    const modeUpperGate = String(params.executionMode || process.env.EXECUTION_MODE || 'THEORETICAL').toUpperCase();
    if (resolvedBrokerAccount === undefined && params.brokerProvider && (modeUpperGate === 'LIVE' || modeUpperGate === 'PAPER')) {
      resolvedBrokerAccount = await params.brokerProvider.getAccount().catch(() => null);
    }

    // 2. Compute authoritative Equity & Daily P&L snapshot (realized + floating + costs)
    // Pass existingState ONLY if it belongs to the same trading_day_key (so a legitimate new day
    // computes a fresh start_of_day_equity from current verified equity!).
    const isSameTradingDay = existing?.trading_day_key === policy.tradingDayKey;
    const snapshot = await computeAuthoritativeDailyLossSnapshot({
      supabase: params.supabase,
      userId: params.userId,
      policy,
      existingState: isSameTradingDay ? existing : null,
      now,
      brokerAccount: resolvedBrokerAccount,
      hasBrokerProvider: Boolean(params.brokerProvider),
      executionMode: params.executionMode,
      currentMarketPriceBySymbol: params.currentMarketPriceBySymbol,
      liveQuotesBySymbol: params.liveQuotesBySymbol,
      priceQuoteLoader: params.priceQuoteLoader,
      maxQuoteAgeMs: params.maxQuoteAgeMs
    });

    if (!snapshot.valid) {
      // Fail closed if snapshot is unavailable/stale — AND NEVER unlock an expired lockout without a valid snapshot!
      return {
        allowed: false,
        locked: existing?.status === 'DAILY_LOSS_LOCKED',
        status: existing?.status === 'DAILY_LOSS_LOCKED' ? 'DAILY_LOSS_LOCKED' : 'NORMAL',
        reasonCode: snapshot.errorCode === 'STALE_MARKET_DATA' ? 'STALE_MARKET_DATA' : 'DAILY_LOSS_DATA_UNAVAILABLE',
        reason: snapshot.errorMessage || 'Daily loss verification failed closed due to missing equity or market data.',
        configuredLimitAmount: policy.configuredLimitAmount,
        currentDailyLoss: Number(existing?.daily_loss ?? 0),
        dailyPnl: Number(existing?.daily_pnl ?? 0),
        remainingDailyLossBudget: 0,
        startOfDayEquity: Number(existing?.start_of_day_equity ?? policy.startingAccountSize),
        currentEquity: Number(existing?.current_equity ?? policy.startingAccountSize),
        realizedPnlToday: snapshot.realizedPnlToday,
        floatingPnl: snapshot.floatingPnl,
        tradingCostsToday: snapshot.tradingCostsToday,
        snapshot,
        state: existing
      };
    }

    // 3. Handle legitimate day-boundary reset with valid fresh snapshot
    const wasLockedYesterday =
      existing &&
      existing.status === 'DAILY_LOSS_LOCKED' &&
      existing.trading_day_key !== policy.tradingDayKey;

    if (wasLockedYesterday && existing) {
      const recoveredState: PersistedDailyRiskState = {
        user_id: params.userId,
        account_scope: policy.accountScope,
        trading_day_key: policy.tradingDayKey,
        reset_boundary_utc: policy.resetBoundaryUtc.toISOString(),
        next_reset_boundary_utc: policy.nextResetBoundaryUtc.toISOString(),
        configured_limit_amount: policy.configuredLimitAmount,
        start_of_day_equity: snapshot.startOfDayEquity,
        current_equity: snapshot.currentEquity,
        realized_pnl_today: snapshot.realizedPnlToday,
        floating_pnl: snapshot.floatingPnl,
        trading_costs_today: snapshot.tradingCostsToday,
        daily_pnl: snapshot.dailyPnl,
        daily_loss: snapshot.dailyLoss,
        status: 'NORMAL',
        locked_at: null,
        lock_reason: null,
        breach_equity: null,
        breach_daily_loss: null,
        alert_delivery_status: 'NONE',
        alert_sent_at: null,
        recovery_sent_at: existing.recovery_sent_at || null,
        reserved_risk_amount: 0,
        reservation_expires_at: null,
        version: existing.version,
        last_snapshot_at: now.toISOString(),
        updated_at: now.toISOString()
      };

      const savedRecovery = await upsertPersistedDailyRiskStateCAS(
        params.supabase,
        recoveredState,
        existing.version,
        loaded.tableMissing
      );

      if (savedRecovery.saved) {
        existing = savedRecovery.saved;
        if (params.sendTelegramFn) {
          const chatId = await resolveTelegramChatId(params.supabase, params.userId, params.telegramChatId);
          if (chatId) {
            const msg = buildDailyLossRecoveryTelegramMessage({
              maxDailyLoss: policy.configuredLimitAmount,
              startOfDayEquity: snapshot.startOfDayEquity,
              tradingDayKey: policy.tradingDayKey,
              resetTimezone: policy.resetTimezone
            });
            const sent = await params.sendTelegramFn(chatId, msg).catch(() => false);
            if (sent) {
              recoveryAlertSent = true;
              const stamped = await upsertPersistedDailyRiskStateCAS(
                params.supabase,
                { ...existing, recovery_sent_at: now.toISOString(), updated_at: now.toISOString() },
                existing.version,
                loaded.tableMissing
              );
              if (stamped.saved) existing = stamped.saved;
            }
          }
        }
      }
    }

    // 4. Check for Daily Loss Limit Breach (inclusive: loss >= limit)
    const BREACH_EPSILON = 1e-6;
    if (snapshot.dailyLoss >= policy.configuredLimitAmount - BREACH_EPSILON) {
      const lockReason = `Daily loss limit ($${policy.configuredLimitAmount.toFixed(2)}) reached: actual daily loss $${snapshot.dailyLoss.toFixed(2)} (Daily P&L $${snapshot.dailyPnl.toFixed(2)}, equity $${snapshot.currentEquity.toFixed(2)} vs start-of-day $${snapshot.startOfDayEquity.toFixed(2)}).`;
      const prevAlertStatus = isSameTradingDay && existing ? existing.alert_delivery_status : 'NONE';
      const shouldClaimAlert = prevAlertStatus === 'NONE' || prevAlertStatus === 'FAILED';

      const lockedDraft: PersistedDailyRiskState = {
        user_id: params.userId,
        account_scope: policy.accountScope,
        trading_day_key: policy.tradingDayKey,
        reset_boundary_utc: policy.resetBoundaryUtc.toISOString(),
        next_reset_boundary_utc: policy.nextResetBoundaryUtc.toISOString(),
        configured_limit_amount: policy.configuredLimitAmount,
        start_of_day_equity: snapshot.startOfDayEquity,
        current_equity: snapshot.currentEquity,
        realized_pnl_today: snapshot.realizedPnlToday,
        floating_pnl: snapshot.floatingPnl,
        trading_costs_today: snapshot.tradingCostsToday,
        daily_pnl: snapshot.dailyPnl,
        daily_loss: snapshot.dailyLoss,
        status: 'DAILY_LOSS_LOCKED',
        locked_at: (isSameTradingDay && existing?.locked_at) ? existing.locked_at : now.toISOString(),
        lock_reason: lockReason,
        breach_equity: snapshot.currentEquity,
        breach_daily_loss: snapshot.dailyLoss,
        alert_delivery_status: shouldClaimAlert ? 'PENDING' : prevAlertStatus,
        alert_sent_at: isSameTradingDay ? (existing?.alert_sent_at || null) : null,
        recovery_sent_at: null,
        reserved_risk_amount: 0,
        reservation_expires_at: null,
        version: existing?.version ?? 0,
        last_snapshot_at: now.toISOString(),
        updated_at: now.toISOString()
      };

      const savedLock = await upsertPersistedDailyRiskStateCAS(
        params.supabase,
        lockedDraft,
        existing ? existing.version : null,
        loaded.tableMissing
      );

      let activeLockedState = savedLock.saved || lockedDraft;

      // Apply pending-order & unconfirmed-zone protection immediately on breach;
      // liquidate existing open positions ONLY when explicitly authorized by user emergency-risk policy.
      if (params.enforceOpenPositionProtectionOnBreach !== false) {
        const allowAutoLiquidation =
          params.enforceOpenPositionProtectionOnBreach === true ||
          params.accountConfig.emergencyLiquidationOnDailyLoss === true;
        emergencyProtection = await protectAccountOnDailyLossBreach({
          supabase: params.supabase,
          userId: params.userId,
          brokerProvider: params.brokerProvider,
          executionMode: params.executionMode,
          liveQuotesBySymbol: params.liveQuotesBySymbol,
          allowAutoLiquidation,
          now
        });
      }

      // Send ONE breach notification via CAS claim
      if (shouldClaimAlert && params.sendTelegramFn && savedLock.saved) {
        const chatId = await resolveTelegramChatId(params.supabase, params.userId, params.telegramChatId);
        if (chatId) {
          const msg = buildDailyLossBreachTelegramMessage({
            maxDailyLoss: policy.configuredLimitAmount,
            actualDailyLoss: snapshot.dailyLoss
          });
          const delivered = await params.sendTelegramFn(chatId, msg).catch(() => false);
          breachAlertSent = delivered;
          const stamped = await upsertPersistedDailyRiskStateCAS(
            params.supabase,
            {
              ...activeLockedState,
              alert_delivery_status: delivered ? 'SENT' : 'FAILED',
              alert_sent_at: delivered ? now.toISOString() : null,
              updated_at: now.toISOString()
            },
            activeLockedState.version,
            loaded.tableMissing
          );
          if (stamped.saved) activeLockedState = stamped.saved;
        } else {
          // No chat connected yet; mark FAILED instead of falsely claiming SENT
          const stamped = await upsertPersistedDailyRiskStateCAS(
            params.supabase,
            { ...activeLockedState, alert_delivery_status: 'FAILED', updated_at: now.toISOString() },
            activeLockedState.version,
            loaded.tableMissing
          );
          if (stamped.saved) activeLockedState = stamped.saved;
        }
      }

      return {
        allowed: false,
        locked: true,
        status: 'DAILY_LOSS_LOCKED',
        reasonCode: 'DAILY_LOSS_LIMIT_BREACHED',
        reason: lockReason,
        configuredLimitAmount: policy.configuredLimitAmount,
        currentDailyLoss: snapshot.dailyLoss,
        dailyPnl: snapshot.dailyPnl,
        remainingDailyLossBudget: 0,
        startOfDayEquity: snapshot.startOfDayEquity,
        currentEquity: snapshot.currentEquity,
        realizedPnlToday: snapshot.realizedPnlToday,
        floatingPnl: snapshot.floatingPnl,
        tradingCostsToday: snapshot.tradingCostsToday,
        breachAlertSent,
        recoveryAlertSent,
        emergencyProtection,
        snapshot,
        state: activeLockedState
      };
    }

    // 5. Evaluate Remaining Daily Loss Budget for candidate trade
    const activeReserved = isSameTradingDay ? getEffectiveReservedRisk(existing, now) : 0;
    const remainingBudget = Math.max(
      0,
      Number((policy.configuredLimitAmount - snapshot.dailyLoss - activeReserved).toFixed(4))
    );

    const proposed = typeof params.proposedTradeRisk === 'number' && Number.isFinite(params.proposedTradeRisk)
      ? Math.max(0, params.proposedTradeRisk)
      : 0;

    if (proposed > remainingBudget + BREACH_EPSILON) {
      const budgetReason =
        `Proposed trade risk ($${proposed.toFixed(2)}) exceeds remaining daily loss budget ` +
        `($${remainingBudget.toFixed(2)} remaining of $${policy.configuredLimitAmount.toFixed(2)} limit; ` +
        `current daily loss $${snapshot.dailyLoss.toFixed(2)}${activeReserved > 0 ? `, in-flight reserved $${activeReserved.toFixed(2)}` : ''}).`;

      // Persist clean NORMAL snapshot without reserving
      const snapshotState: PersistedDailyRiskState = {
        user_id: params.userId,
        account_scope: policy.accountScope,
        trading_day_key: policy.tradingDayKey,
        reset_boundary_utc: policy.resetBoundaryUtc.toISOString(),
        next_reset_boundary_utc: policy.nextResetBoundaryUtc.toISOString(),
        configured_limit_amount: policy.configuredLimitAmount,
        start_of_day_equity: snapshot.startOfDayEquity,
        current_equity: snapshot.currentEquity,
        realized_pnl_today: snapshot.realizedPnlToday,
        floating_pnl: snapshot.floatingPnl,
        trading_costs_today: snapshot.tradingCostsToday,
        daily_pnl: snapshot.dailyPnl,
        daily_loss: snapshot.dailyLoss,
        status: 'NORMAL',
        locked_at: null,
        lock_reason: null,
        breach_equity: null,
        breach_daily_loss: null,
        alert_delivery_status: isSameTradingDay ? (existing?.alert_delivery_status || 'NONE') : 'NONE',
        alert_sent_at: isSameTradingDay ? (existing?.alert_sent_at || null) : null,
        recovery_sent_at: existing?.recovery_sent_at || null,
        reserved_risk_amount: activeReserved,
        reservation_expires_at: activeReserved > 0 ? existing?.reservation_expires_at || null : null,
        version: existing?.version ?? 0,
        last_snapshot_at: now.toISOString(),
        updated_at: now.toISOString()
      };
      const savedSnap = await upsertPersistedDailyRiskStateCAS(
        params.supabase,
        snapshotState,
        existing ? existing.version : null,
        loaded.tableMissing
      );

      return {
        allowed: false,
        locked: false,
        status: 'NORMAL',
        reasonCode: 'PROPOSED_RISK_EXCEEDS_REMAINING_DAILY_BUDGET',
        reason: budgetReason,
        configuredLimitAmount: policy.configuredLimitAmount,
        currentDailyLoss: snapshot.dailyLoss,
        dailyPnl: snapshot.dailyPnl,
        remainingDailyLossBudget: remainingBudget,
        startOfDayEquity: snapshot.startOfDayEquity,
        currentEquity: snapshot.currentEquity,
        realizedPnlToday: snapshot.realizedPnlToday,
        floatingPnl: snapshot.floatingPnl,
        tradingCostsToday: snapshot.tradingCostsToday,
        recoveryAlertSent,
        snapshot,
        state: savedSnap.saved || existing
      };
    }

    // 6. Approved! Optionally atomically reserve proposed risk for concurrent watcher protection
    let reservationToken: string | undefined;
    let nextReserved = activeReserved;
    let nextResExpires = activeReserved > 0 ? (existing?.reservation_expires_at || null) : null;

    if (params.reserveSlot && proposed > 0) {
      reservationToken = `dlr-${params.userId}-${now.getTime()}-${Math.random().toString(36).slice(2, 8)}`;
      const expIso = new Date(now.getTime() + RESERVATION_TTL_MS).toISOString();
      nextReserved = Number((activeReserved + proposed).toFixed(4));
      nextResExpires = expIso;
      activeReservationsByToken.set(reservationToken, {
        key: mutexKey,
        amount: proposed,
        expiresAt: now.getTime() + RESERVATION_TTL_MS
      });
    }

    const normalState: PersistedDailyRiskState = {
      user_id: params.userId,
      account_scope: policy.accountScope,
      trading_day_key: policy.tradingDayKey,
      reset_boundary_utc: policy.resetBoundaryUtc.toISOString(),
      next_reset_boundary_utc: policy.nextResetBoundaryUtc.toISOString(),
      configured_limit_amount: policy.configuredLimitAmount,
      start_of_day_equity: snapshot.startOfDayEquity,
      current_equity: snapshot.currentEquity,
      realized_pnl_today: snapshot.realizedPnlToday,
      floating_pnl: snapshot.floatingPnl,
      trading_costs_today: snapshot.tradingCostsToday,
      daily_pnl: snapshot.dailyPnl,
      daily_loss: snapshot.dailyLoss,
      status: 'NORMAL',
      locked_at: null,
      lock_reason: null,
      breach_equity: null,
      breach_daily_loss: null,
      alert_delivery_status: isSameTradingDay ? (existing?.alert_delivery_status || 'NONE') : 'NONE',
      alert_sent_at: isSameTradingDay ? (existing?.alert_sent_at || null) : null,
      recovery_sent_at: existing?.recovery_sent_at || null,
      reserved_risk_amount: nextReserved,
      reservation_expires_at: nextResExpires,
      version: existing?.version ?? 0,
      last_snapshot_at: now.toISOString(),
      updated_at: now.toISOString()
    };

    const saved = await upsertPersistedDailyRiskStateCAS(
      params.supabase,
      normalState,
      existing ? existing.version : null,
      loaded.tableMissing
    );

    if (saved.conflict && reservationToken) {
      activeReservationsByToken.delete(reservationToken);
      return {
        allowed: false,
        locked: false,
        status: 'NORMAL',
        reasonCode: 'DAILY_LOSS_DATA_UNAVAILABLE',
        reason: 'Concurrent daily loss state update detected; fail-closed retry required.',
        configuredLimitAmount: policy.configuredLimitAmount,
        currentDailyLoss: snapshot.dailyLoss,
        dailyPnl: snapshot.dailyPnl,
        remainingDailyLossBudget: remainingBudget,
        startOfDayEquity: snapshot.startOfDayEquity,
        currentEquity: snapshot.currentEquity,
        realizedPnlToday: snapshot.realizedPnlToday,
        floatingPnl: snapshot.floatingPnl,
        tradingCostsToday: snapshot.tradingCostsToday,
        snapshot,
        state: existing
      };
    }

    return {
      allowed: true,
      locked: false,
      status: 'NORMAL',
      reasonCode: 'ALLOWED',
      reason: `Within daily loss limit ($${snapshot.dailyLoss.toFixed(2)} / $${policy.configuredLimitAmount.toFixed(2)} used; $${remainingBudget.toFixed(2)} remaining).`,
      configuredLimitAmount: policy.configuredLimitAmount,
      currentDailyLoss: snapshot.dailyLoss,
      dailyPnl: snapshot.dailyPnl,
      remainingDailyLossBudget: Math.max(0, Number((remainingBudget - (params.reserveSlot ? proposed : 0)).toFixed(4))),
      startOfDayEquity: snapshot.startOfDayEquity,
      currentEquity: snapshot.currentEquity,
      realizedPnlToday: snapshot.realizedPnlToday,
      floatingPnl: snapshot.floatingPnl,
      tradingCostsToday: snapshot.tradingCostsToday,
      reservationToken,
      recoveryAlertSent,
      snapshot,
      state: saved.saved || normalState
    };
  });
}

/**
 * Invoked immediately after any position update, active floating-PnL check, or trade closure
 * to detect and lock any breach right away without waiting for a new entry setup.
 */
export async function handleDailyLossPostEventCheck(params: {
  supabase: any;
  userId: string;
  accountConfig: ResolvedAccountConfig;
  now?: Date;
  telegramChatId?: string | number | null;
  sendTelegramFn?: (chatId: string | number, text: string) => Promise<boolean>;
  brokerProvider?: BrokerExecutionProvider | null;
  brokerAccount?: BrokerAccount | null;
  executionMode?: string;
  currentMarketPriceBySymbol?: Record<string, number>;
  liveQuotesBySymbol?: Record<string, { bid: number; ask: number; timestamp?: number }>;
  priceQuoteLoader?: (symbol: string) => Promise<{ bid: number; ask: number; timestamp?: number } | null>;
  enforceOpenPositionProtectionOnBreach?: boolean;
}): Promise<DailyLossGateOutcome> {
  return evaluateAndEnforceDailyLossGate({
    ...params,
    proposedTradeRisk: 0,
    reserveSlot: false,
    enforceOpenPositionProtectionOnBreach:
      params.enforceOpenPositionProtectionOnBreach ??
      Boolean(params.accountConfig?.emergencyLiquidationOnDailyLoss)
  });
}
