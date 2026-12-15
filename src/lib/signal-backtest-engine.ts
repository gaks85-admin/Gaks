/**
 * GAKS AI — Signal Backtesting Engine
 *
 * Evaluates actual historical performance of Gaks AI generated signals using
 * verified reconciled records from `backtest_trades` (source_type = 'HISTORICAL_RECONCILED')
 * and `backtest_trade_events`.
 *
 * Strict invariants:
 *  - Completely separated from Candle Backtest (`source_type = 'SIMULATED'` / `backtest_runs`).
 *  - Never invents or fabricates missing execution results (P/L, risk_amount, or R-multiple).
 *  - Consolidates multi-exit / partial TP events so one signal is counted once.
 *  - Excludes OPEN, CANCELLED, UNRESOLVED, and NEEDS_REVIEW from closed-trade win-rate & P/L metrics.
 */

export type SignalReconciliationStatus =
  | 'WIN'
  | 'LOSS'
  | 'PARTIAL'
  | 'OPEN'
  | 'CANCELLED'
  | 'UNRESOLVED'
  | 'NEEDS_REVIEW';

export type SignalBacktestRiskMode = 'RECORDED' | 'FIXED_DOLLAR' | 'PERCENT_COMPOUNDING';

export interface SignalBacktestFilters {
  dateFrom?: string | null;
  dateTo?: string | null;
  pair?: string | null;
  timeframe?: string | null;
  strategy?: string | null;
  userId?: string | null;
}

export interface SignalBacktestSimulationConfig {
  startingBalance: number;
  riskMode: SignalBacktestRiskMode;
  fixedRiskAmount?: number;
  riskPercent?: number;
}

export interface RawBacktestTradeEventRow {
  id: string;
  backtest_trade_id: string;
  import_run_id?: string | null;
  user_id?: string | null;
  watcher_id?: string | null;
  trade_id?: string | null;
  event_type: string;
  event_timestamp: string;
  price?: number | string | null;
  pips?: number | string | null;
  realized_r?: number | string | null;
  net_pnl?: number | string | null;
  source_table?: string | null;
  source_record_id?: string | null;
  event_dedup_key?: string | null;
  raw_payload?: Record<string, any> | null;
}

export interface RawBacktestTradeRow {
  id: string;
  backtest_run_id?: string | null;
  import_run_id?: string | null;
  source_type?: string | null;
  user_id?: string | null;
  watcher_id?: string | null;
  signal_id?: string | null;
  trade_id?: string | null;
  symbol: string;
  timeframe: string;
  direction: string;
  entry_timestamp: string;
  exit_timestamp?: string | null;
  entry_price?: number | string | null;
  exit_price?: number | string | null;
  stop_loss?: number | string | null;
  take_profit?: number | string | null;
  lot_size?: number | string | null;
  risk_amount?: number | string | null;
  risk_reward_ratio?: number | string | null;
  gross_pnl?: number | string | null;
  net_pnl?: number | string | null;
  pips?: number | string | null;
  realized_r?: number | string | null;
  reconciliation_status?: SignalReconciliationStatus | null;
  outcome_detail?: string | null;
  reconciliation_key?: string | null;
  match_method?: string | null;
  match_confidence?: number | string | null;
  primary_signal_source?: string | null;
  primary_signal_record_id?: string | null;
  primary_outcome_source?: string | null;
  primary_outcome_record_id?: string | null;
  raw_signal_snapshot?: Record<string, any> | null;
  raw_outcome_snapshot?: Record<string, any> | null;
  ambiguity_details?: Record<string, any> | null;
}

export interface EvaluatedExitLeg {
  eventType: string;
  eventTimestamp: string;
  price: number | null;
  pips: number | null;
  realizedR: number | null;
  netPnl: number | null;
  sourceTable: string | null;
}

export interface EvaluatedSignalTrade {
  id: string;
  userId: string | null;
  watcherId: string | null;
  tradeId: string | null;
  signalId: string | null;
  symbol: string;
  timeframe: string;
  direction: string;
  strategy: string;
  entryTimestamp: string;
  exitTimestamp: string | null;
  entryPrice: number | null;
  stopLoss: number | null;
  takeProfit: number | null;
  exitPrice: number | null;
  lotSize: number | null;
  pips: number | null;
  reconciliationStatus: SignalReconciliationStatus;
  outcomeDetail: string;
  includedInClosedMetrics: boolean;
  classifiedOutcome: 'WIN' | 'LOSS' | 'BREAKEVEN' | 'PARTIAL_UNPRICED' | 'EXCLUDED';
  // Recorded execution figures (null when genuinely unrecorded)
  recordedRiskAmount: number | null;
  recordedGrossPnl: number | null;
  recordedNetPnl: number | null;
  recordedRealizedR: number | null;
  // Active simulation figures for the selected balance & risk mode
  simulatedRiskAmount: number | null;
  simulatedPnl: number | null;
  balanceBefore: number | null;
  balanceAfter: number | null;
  includedInFinancialSimulation: boolean;
  incompleteDataReasons: string[];
  exitCount: number;
  exitLegs: EvaluatedExitLeg[];
  primarySignalSource: string | null;
  primaryOutcomeSource: string | null;
  matchMethod: string | null;
}

export interface SignalPerformanceBreakdownRow {
  key: string;
  totalSignals: number;
  closedTrades: number;
  wins: number;
  losses: number;
  breakevens: number;
  partialUnpriced: number;
  winRate: number | null;
  financialTradesCount: number;
  incompletePnlCount: number;
  grossProfit: number;
  grossLoss: number;
  netProfit: number;
  profitFactor: number | null;
  averageRealizedR: number | null;
}

export interface SignalEquityPoint {
  index: number;
  timestamp: string;
  tradeId: string | null;
  symbol: string;
  balance: number;
  drawdownCurrency: number;
  drawdownPercent: number;
  tradePnl: number;
}

export interface SignalDataCompletenessSummary {
  totalMatchedSignals: number;
  closedSampleSize: number;
  decidedOutcomeSampleSize: number;
  financialSimulationSampleSize: number;
  rMultipleSampleSize: number;
  excludedCounts: {
    open: number;
    cancelled: number;
    unresolved: number;
    needsReview: number;
    totalExcluded: number;
  };
  incompleteCounts: {
    missingRecordedPnl: number;
    missingRiskAmount: number;
    missingRealizedR: number;
    missingPrices: number;
    partialMissingRemainderExecution: number;
    accountDepletedSkipped: number;
    totalClosedWithIncompleteMetrics: number;
  };
  hasIncompleteHistoricalData: boolean;
  warnings: string[];
}

export interface SignalBacktestMetrics {
  startingBalance: number;
  endingBalance: number;
  riskMode: SignalBacktestRiskMode;
  fixedRiskAmount: number | null;
  riskPercent: number | null;
  totalSignalsMatched: number;
  totalClosedTrades: number;
  wins: number;
  losses: number;
  breakevens: number;
  partialTradesCount: number;
  partialUnpricedCount: number;
  winRate: number | null;
  lossRate: number | null;
  grossProfit: number;
  grossLoss: number;
  netProfit: number;
  returnPercent: number;
  profitFactor: number | null;
  averageRealizedR: number | null;
  totalRealizedR: number | null;
  averageWin: number | null;
  averageLoss: number | null;
  expectancyCurrency: number | null;
  maxDrawdownCurrency: number;
  maxDrawdownPercent: number;
  peakBalanceAtMaxDrawdown: number;
  troughBalanceAtMaxDrawdown: number;
  maxConsecutiveWins: number;
  maxConsecutiveLosses: number;
  currentConsecutiveWins: number;
  currentConsecutiveLosses: number;
}

export interface SignalBacktestResult {
  metrics: SignalBacktestMetrics;
  completeness: SignalDataCompletenessSummary;
  equityCurve: SignalEquityPoint[];
  breakdowns: {
    byPair: SignalPerformanceBreakdownRow[];
    byTimeframe: SignalPerformanceBreakdownRow[];
    byStrategy: SignalPerformanceBreakdownRow[];
    byMonth: SignalPerformanceBreakdownRow[];
  };
  trades: EvaluatedSignalTrade[];
  availableFilters: {
    pairs: string[];
    timeframes: string[];
    strategies: string[];
    userIds: string[];
  };
  formulas: Record<string, string>;
}

const EXCLUDED_STATUSES = new Set<SignalReconciliationStatus>([
  'OPEN',
  'CANCELLED',
  'UNRESOLVED',
  'NEEDS_REVIEW'
]);

const SOURCE_PRIORITY: Record<string, number> = {
  trade_learning: 4,
  execution_logs: 3,
  notification_history: 2,
  reconciliation_alerts: 1
};

function toNum(val: unknown): number | null {
  if (val === null || val === undefined || val === '') return null;
  const n = typeof val === 'number' ? val : Number(val);
  return Number.isFinite(n) ? n : null;
}

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function round4(n: number): number {
  return Math.round((n + Number.EPSILON) * 10000) / 10000;
}

export function normalizePairSymbol(raw: string | null | undefined): string {
  return String(raw || 'UNKNOWN')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '') || 'UNKNOWN';
}

export function extractStrategyLabel(trade: RawBacktestTradeRow): string {
  const sigSnap = trade.raw_signal_snapshot || {};
  const outSnap = trade.raw_outcome_snapshot || {};

  const candidates = [
    sigSnap.strategyName,
    sigSnap.strategy_name,
    sigSnap.setupType,
    sigSnap.setup_type,
    sigSnap.strategyMode,
    sigSnap.strategy_mode,
    outSnap.strategy_mode,
    outSnap.strategyMode
  ];

  for (const c of candidates) {
    if (typeof c === 'string' && c.trim() && c.trim().toUpperCase() !== 'UNKNOWN') {
      return c.trim().toUpperCase();
    }
  }
  return 'UNSPECIFIED';
}

function normalizeStatus(raw: string | null | undefined): SignalReconciliationStatus {
  const s = String(raw || 'UNRESOLVED').trim().toUpperCase();
  if (
    s === 'WIN' ||
    s === 'LOSS' ||
    s === 'PARTIAL' ||
    s === 'OPEN' ||
    s === 'CANCELLED' ||
    s === 'UNRESOLVED' ||
    s === 'NEEDS_REVIEW'
  ) {
    return s;
  }
  return 'UNRESOLVED';
}

function toTimestampMs(iso: string | null | undefined): number {
  if (!iso) return 0;
  const t = new Date(iso).getTime();
  return Number.isFinite(t) ? t : 0;
}

function parseDateBoundStart(dateStr?: string | null): number | null {
  if (!dateStr || !dateStr.trim()) return null;
  const clean = dateStr.trim();
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(clean)
    ? new Date(`${clean}T00:00:00.000Z`).getTime()
    : new Date(clean).getTime();
  return Number.isFinite(parsed) ? parsed : null;
}

function parseDateBoundEnd(dateStr?: string | null): number | null {
  if (!dateStr || !dateStr.trim()) return null;
  const clean = dateStr.trim();
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(clean)
    ? new Date(`${clean}T23:59:59.999Z`).getTime()
    : new Date(clean).getTime();
  return Number.isFinite(parsed) ? parsed : null;
}

function isPartialLegEvent(eventType: string): boolean {
  const up = eventType.toUpperCase();
  return up === 'TP1_HIT' || up === 'PARTIAL_CLOSE';
}

function isTerminalLegEvent(eventType: string): boolean {
  const up = eventType.toUpperCase();
  return (
    up === 'TP_HIT' ||
    up === 'TP2_HIT' ||
    up === 'TP3_HIT' ||
    up === 'SL_HIT' ||
    up === 'BREAKEVEN' ||
    up === 'MANUAL_CLOSE' ||
    up === 'BROKER_CLOSE' ||
    up === 'EMERGENCY_CLOSE' ||
    up === 'CANCELLED'
  );
}

/**
 * Deduplicates cross-table duplicate notifications for the same exit event
 * (e.g. `TP1_HIT` recorded in both `execution_logs` and `notification_history` within 5 mins)
 * while preserving genuine multiple exit legs (`TP1_HIT` followed by `SL_HIT` / `TP2_HIT` / `BREAKEVEN`).
 */
function deduplicateExitEvents(events: RawBacktestTradeEventRow[]): EvaluatedExitLeg[] {
  const sorted = [...events]
    .filter((ev) => {
      const et = String(ev.event_type || '').toUpperCase();
      return et !== 'SIGNAL_GENERATED' && et !== 'RECONCILIATION_ALERT';
    })
    .sort((a, b) => toTimestampMs(a.event_timestamp) - toTimestampMs(b.event_timestamp));

  const legs: EvaluatedExitLeg[] = [];

  for (const ev of sorted) {
    const et = String(ev.event_type || '').toUpperCase();
    const tsMs = toTimestampMs(ev.event_timestamp);
    const priority = SOURCE_PRIORITY[String(ev.source_table || '')] || 0;
    const candidate: EvaluatedExitLeg = {
      eventType: et,
      eventTimestamp: ev.event_timestamp,
      price: toNum(ev.price),
      pips: toNum(ev.pips),
      realizedR: toNum(ev.realized_r),
      netPnl: toNum(ev.net_pnl),
      sourceTable: ev.source_table || null
    };

    // Find if the exact same phase was logged across two different tables within 5 minutes
    const dupIdx = legs.findIndex((existing) => {
      const sameType = existing.eventType === et;
      const closeInTime = Math.abs(toTimestampMs(existing.eventTimestamp) - tsMs) <= 5 * 60 * 1000;
      const differentTable = existing.sourceTable && candidate.sourceTable && existing.sourceTable !== candidate.sourceTable;
      return sameType && closeInTime && differentTable;
    });

    if (dupIdx >= 0) {
      const existing = legs[dupIdx];
      const existingPriority = SOURCE_PRIORITY[String(existing.sourceTable || '')] || 0;
      if (priority > existingPriority) {
        legs[dupIdx] = {
          ...candidate,
          netPnl: candidate.netPnl ?? existing.netPnl,
          realizedR: candidate.realizedR ?? existing.realizedR,
          pips: candidate.pips ?? existing.pips,
          price: candidate.price ?? existing.price
        };
      } else {
        legs[dupIdx] = {
          ...existing,
          netPnl: existing.netPnl ?? candidate.netPnl,
          realizedR: existing.realizedR ?? candidate.realizedR,
          pips: existing.pips ?? candidate.pips,
          price: existing.price ?? candidate.price
        };
      }
      continue;
    }

    legs.push(candidate);
  }

  return legs;
}

/**
 * Resolves recorded execution metrics (risk_amount, gross_pnl, net_pnl, realized_r)
 * for ONE unique signal trade, combining multiple exit legs without fabricating missing numbers.
 */
function resolveRecordedExecution(
  trade: RawBacktestTradeRow,
  exitLegs: EvaluatedExitLeg[]
): {
  recordedRiskAmount: number | null;
  recordedGrossPnl: number | null;
  recordedNetPnl: number | null;
  recordedRealizedR: number | null;
  partialMissingRemainderExecution: boolean;
} {
  const rawRisk = toNum(trade.risk_amount);
  const recordedRiskAmount = rawRisk !== null && rawRisk > 0 ? rawRisk : null;
  const baseGrossPnl = toNum(trade.gross_pnl);
  const baseNetPnl = toNum(trade.net_pnl);
  const baseRealizedR = toNum(trade.realized_r);

  const hasPartialLeg = exitLegs.some((l) => isPartialLegEvent(l.eventType));
  const hasTerminalLeg = exitLegs.some((l) => isTerminalLegEvent(l.eventType));
  const isMultiExit = exitLegs.length >= 2 && (hasPartialLeg || hasTerminalLeg);

  let resolvedNetPnl: number | null = baseNetPnl;
  let resolvedGrossPnl: number | null = baseGrossPnl;
  let resolvedRealizedR: number | null = baseRealizedR;
  let partialMissingRemainderExecution = false;

  if (isMultiExit) {
    // Separate non-trade_learning legs vs trade_learning summary
    const tradeLearningLeg = exitLegs.find((l) => l.sourceTable === 'trade_learning');
    const partialLegs = exitLegs.filter((l) => isPartialLegEvent(l.eventType));
    const terminalNonLearningLegs = exitLegs.filter(
      (l) => isTerminalLegEvent(l.eventType) && l.sourceTable !== 'trade_learning'
    );

    if (tradeLearningLeg && partialLegs.length === 0) {
      resolvedNetPnl = tradeLearningLeg.netPnl ?? baseNetPnl;
      resolvedRealizedR = tradeLearningLeg.realizedR ?? baseRealizedR;
    } else if (partialLegs.length > 0 && terminalNonLearningLegs.length > 0 && !tradeLearningLeg) {
      // Multi-leg trade recorded across partial + terminal execution events: sum distinct legs ONLY if every leg has recorded value.
      const distinctLegs = [...partialLegs, ...terminalNonLearningLegs];

      // For a BREAKEVEN terminal leg on the remaining position, 0 is explicitly recorded if price moved to BE and no P/L field was populated
      const legPnls = distinctLegs.map((leg) =>
        leg.netPnl !== null ? leg.netPnl : leg.eventType === 'BREAKEVEN' ? 0 : null
      );
      const legRs = distinctLegs.map((leg) =>
        leg.realizedR !== null ? leg.realizedR : leg.eventType === 'BREAKEVEN' ? 0 : null
      );

      if (legPnls.every((v) => v !== null)) {
        resolvedNetPnl = round2((legPnls as number[]).reduce((acc, v) => acc + v, 0));
      } else {
        resolvedNetPnl = null;
      }

      if (legRs.every((v) => v !== null)) {
        resolvedRealizedR = round4((legRs as number[]).reduce((acc, v) => acc + v, 0));
      } else {
        resolvedRealizedR = null;
      }

      if (resolvedNetPnl === null && resolvedRealizedR === null) {
        partialMissingRemainderExecution = true;
      }
    } else if (partialLegs.length > 0 && terminalNonLearningLegs.length === 0 && tradeLearningLeg) {
      // Partial leg logged alongside final trade_learning summary
      if (tradeLearningLeg.netPnl !== null || tradeLearningLeg.realizedR !== null) {
        resolvedNetPnl = tradeLearningLeg.netPnl ?? baseNetPnl;
        resolvedRealizedR = tradeLearningLeg.realizedR ?? baseRealizedR;
      } else {
        partialMissingRemainderExecution = true;
        resolvedNetPnl = null;
        resolvedRealizedR = null;
      }
    } else if (partialLegs.length > 0 && !hasTerminalLeg) {
      // Multiple partial closes without terminal close yet, or single TP1_HIT only
      const legPnls = partialLegs.map((l) => l.netPnl);
      const legRs = partialLegs.map((l) => l.realizedR);
      resolvedNetPnl = legPnls.every((v) => v !== null)
        ? round2((legPnls as number[]).reduce((acc, v) => acc + v, 0))
        : baseNetPnl;
      resolvedRealizedR = legRs.every((v) => v !== null)
        ? round4((legRs as number[]).reduce((acc, v) => acc + v, 0))
        : baseRealizedR;
    }
  } else if (exitLegs.length === 1) {
    if (resolvedNetPnl === null) resolvedNetPnl = exitLegs[0].netPnl;
    if (resolvedRealizedR === null) resolvedRealizedR = exitLegs[0].realizedR;
  }

  // Never invent missing realizedR from SL/TP geometry; only derive from recorded net_pnl / recorded risk_amount
  if (
    resolvedRealizedR === null &&
    resolvedNetPnl !== null &&
    recordedRiskAmount !== null &&
    recordedRiskAmount > 0
  ) {
    resolvedRealizedR = round4(resolvedNetPnl / recordedRiskAmount);
  }

  if (resolvedGrossPnl === null && resolvedNetPnl !== null) {
    resolvedGrossPnl = resolvedNetPnl;
  }

  if (
    normalizeStatus(trade.reconciliation_status) === 'PARTIAL' &&
    resolvedNetPnl === null &&
    resolvedRealizedR === null
  ) {
    partialMissingRemainderExecution = true;
  }

  return {
    recordedRiskAmount,
    recordedGrossPnl: resolvedGrossPnl,
    recordedNetPnl: resolvedNetPnl,
    recordedRealizedR: resolvedRealizedR,
    partialMissingRemainderExecution
  };
}

function buildBreakdownMap(): Map<
  string,
  {
    key: string;
    totalSignals: number;
    closedTrades: number;
    wins: number;
    losses: number;
    breakevens: number;
    partialUnpriced: number;
    financialTradesCount: number;
    incompletePnlCount: number;
    grossProfit: number;
    grossLoss: number;
    netProfit: number;
    realizedRSum: number;
    realizedRCount: number;
  }
> {
  return new Map();
}

function accumulateBreakdown(
  map: ReturnType<typeof buildBreakdownMap>,
  key: string,
  trade: EvaluatedSignalTrade
) {
  let row = map.get(key);
  if (!row) {
    row = {
      key,
      totalSignals: 0,
      closedTrades: 0,
      wins: 0,
      losses: 0,
      breakevens: 0,
      partialUnpriced: 0,
      financialTradesCount: 0,
      incompletePnlCount: 0,
      grossProfit: 0,
      grossLoss: 0,
      netProfit: 0,
      realizedRSum: 0,
      realizedRCount: 0
    };
    map.set(key, row);
  }

  row.totalSignals += 1;
  if (!trade.includedInClosedMetrics) return;

  row.closedTrades += 1;
  if (trade.classifiedOutcome === 'WIN') row.wins += 1;
  else if (trade.classifiedOutcome === 'LOSS') row.losses += 1;
  else if (trade.classifiedOutcome === 'BREAKEVEN') row.breakevens += 1;
  else if (trade.classifiedOutcome === 'PARTIAL_UNPRICED') row.partialUnpriced += 1;

  if (trade.recordedRealizedR !== null) {
    row.realizedRSum += trade.recordedRealizedR;
    row.realizedRCount += 1;
  }

  if (trade.includedInFinancialSimulation && trade.simulatedPnl !== null) {
    row.financialTradesCount += 1;
    if (trade.simulatedPnl > 0) {
      row.grossProfit += trade.simulatedPnl;
    } else if (trade.simulatedPnl < 0) {
      row.grossLoss += Math.abs(trade.simulatedPnl);
    }
    row.netProfit += trade.simulatedPnl;
  } else {
    row.incompletePnlCount += 1;
  }
}

function finalizeBreakdowns(
  map: ReturnType<typeof buildBreakdownMap>,
  sortMode: 'BY_TRADES_DESC' | 'BY_KEY_ASC'
): SignalPerformanceBreakdownRow[] {
  const rows: SignalPerformanceBreakdownRow[] = Array.from(map.values()).map((r) => {
    const decided = r.wins + r.losses + r.breakevens;
    const gp = round2(r.grossProfit);
    const gl = round2(r.grossLoss);
    const np = round2(r.netProfit);
    return {
      key: r.key,
      totalSignals: r.totalSignals,
      closedTrades: r.closedTrades,
      wins: r.wins,
      losses: r.losses,
      breakevens: r.breakevens,
      partialUnpriced: r.partialUnpriced,
      winRate: decided > 0 ? round2((r.wins / decided) * 100) : null,
      financialTradesCount: r.financialTradesCount,
      incompletePnlCount: r.incompletePnlCount,
      grossProfit: gp,
      grossLoss: gl,
      netProfit: np,
      profitFactor: gl > 0 ? round2(gp / gl) : null,
      averageRealizedR: r.realizedRCount > 0 ? round2(r.realizedRSum / r.realizedRCount) : null
    };
  });

  if (sortMode === 'BY_KEY_ASC') {
    return rows.sort((a, b) => a.key.localeCompare(b.key));
  }
  return rows.sort((a, b) => b.closedTrades - a.closedTrades || b.totalSignals - a.totalSignals || a.key.localeCompare(b.key));
}

export function runSignalBacktest(params: {
  rawTrades: RawBacktestTradeRow[];
  rawEvents: RawBacktestTradeEventRow[];
  filters?: SignalBacktestFilters;
  simulation: SignalBacktestSimulationConfig;
}): SignalBacktestResult {
  const filters = params.filters || {};
  const startingBalance =
    Number.isFinite(params.simulation.startingBalance) && params.simulation.startingBalance > 0
      ? round2(params.simulation.startingBalance)
      : 10;
  const riskMode: SignalBacktestRiskMode = params.simulation.riskMode || 'RECORDED';
  const fixedRiskAmount =
    params.simulation.fixedRiskAmount !== undefined &&
    Number.isFinite(params.simulation.fixedRiskAmount) &&
    params.simulation.fixedRiskAmount > 0
      ? round2(params.simulation.fixedRiskAmount)
      : null;
  const riskPercent =
    params.simulation.riskPercent !== undefined &&
    Number.isFinite(params.simulation.riskPercent) &&
    params.simulation.riskPercent > 0
      ? round2(params.simulation.riskPercent)
      : null;

  // 1. Separate out any accidental SIMULATED candle backtest rows and deduplicate signals
  const uniqueTradesMap = new Map<string, RawBacktestTradeRow>();
  for (const row of params.rawTrades || []) {
    if (!row) continue;
    if (String(row.source_type || '').toUpperCase() === 'SIMULATED') continue;
    if (row.backtest_run_id) continue;
    const dedupKey = row.reconciliation_key || row.id;
    if (!uniqueTradesMap.has(dedupKey)) {
      uniqueTradesMap.set(dedupKey, row);
    }
  }
  const allHistoricalTrades = Array.from(uniqueTradesMap.values());

  // 2. Group all events by backtest_trade_id (never double-counting a signal)
  const eventsByTradeId = new Map<string, RawBacktestTradeEventRow[]>();
  for (const ev of params.rawEvents || []) {
    if (!ev || !ev.backtest_trade_id) continue;
    const list = eventsByTradeId.get(ev.backtest_trade_id) || [];
    list.push(ev);
    eventsByTradeId.set(ev.backtest_trade_id, list);
  }

  // Collect global filter metadata across authorized rows before filtering
  const pairSet = new Set<string>();
  const timeframeSet = new Set<string>();
  const strategySet = new Set<string>();
  const userIdSet = new Set<string>();

  for (const t of allHistoricalTrades) {
    pairSet.add(normalizePairSymbol(t.symbol));
    timeframeSet.add(String(t.timeframe || 'H1').trim().toUpperCase());
    strategySet.add(extractStrategyLabel(t));
    if (t.user_id) userIdSet.add(t.user_id);
  }

  // 3. Apply user filters (Date range, Trading pair, Timeframe, Strategy, User/Account)
  const dateFromMs = parseDateBoundStart(filters.dateFrom);
  const dateToMs = parseDateBoundEnd(filters.dateTo);
  const filterPair = filters.pair && filters.pair !== 'ALL' ? normalizePairSymbol(filters.pair) : null;
  const filterTf = filters.timeframe && filters.timeframe !== 'ALL' ? filters.timeframe.trim().toUpperCase() : null;
  const filterStrat = filters.strategy && filters.strategy !== 'ALL' ? filters.strategy.trim().toUpperCase() : null;
  const filterUser = filters.userId && filters.userId !== 'ALL' ? filters.userId.trim() : null;

  const filteredRawTrades = allHistoricalTrades.filter((t) => {
    if (filterUser && t.user_id !== filterUser) return false;
    if (filterPair && normalizePairSymbol(t.symbol) !== filterPair) return false;
    if (filterTf && String(t.timeframe || 'H1').trim().toUpperCase() !== filterTf) return false;
    if (filterStrat && extractStrategyLabel(t) !== filterStrat) return false;

    const refTs = toTimestampMs(t.exit_timestamp || t.entry_timestamp);
    if (dateFromMs !== null && refTs < dateFromMs) return false;
    if (dateToMs !== null && refTs > dateToMs) return false;
    return true;
  });

  // Sort chronologically by exit timestamp (falling back to entry timestamp)
  const orderedTrades = [...filteredRawTrades].sort((a, b) => {
    const aMs = toTimestampMs(a.exit_timestamp || a.entry_timestamp);
    const bMs = toTimestampMs(b.exit_timestamp || b.entry_timestamp);
    if (aMs !== bMs) return aMs - bMs;
    const aEntry = toTimestampMs(a.entry_timestamp);
    const bEntry = toTimestampMs(b.entry_timestamp);
    if (aEntry !== bEntry) return aEntry - bEntry;
    return String(a.id).localeCompare(String(b.id));
  });

  // 4. Simulation & Aggregation state
  let currentBalance = startingBalance;
  let runningPeak = startingBalance;
  let maxDrawdownCurrency = 0;
  let maxDrawdownPercent = 0;
  let peakAtMaxDd = startingBalance;
  let troughAtMaxDd = startingBalance;

  let wins = 0;
  let losses = 0;
  let breakevens = 0;
  let partialTradesCount = 0;
  let partialUnpricedCount = 0;

  let grossProfit = 0;
  let grossLoss = 0;
  let winPnlCount = 0;
  let lossPnlCount = 0;

  let realizedRSum = 0;
  let realizedRCount = 0;

  let maxConsecutiveWins = 0;
  let maxConsecutiveLosses = 0;
  let currentConsecutiveWins = 0;
  let currentConsecutiveLosses = 0;

  const excludedCounts = {
    open: 0,
    cancelled: 0,
    unresolved: 0,
    needsReview: 0,
    totalExcluded: 0
  };

  const incompleteCounts = {
    missingRecordedPnl: 0,
    missingRiskAmount: 0,
    missingRealizedR: 0,
    missingPrices: 0,
    partialMissingRemainderExecution: 0,
    accountDepletedSkipped: 0,
    totalClosedWithIncompleteMetrics: 0
  };

  const equityCurve: SignalEquityPoint[] = [
    {
      index: 0,
      timestamp: orderedTrades[0]?.entry_timestamp || new Date().toISOString(),
      tradeId: null,
      symbol: 'START',
      balance: startingBalance,
      drawdownCurrency: 0,
      drawdownPercent: 0,
      tradePnl: 0
    }
  ];

  const byPairMap = buildBreakdownMap();
  const byTimeframeMap = buildBreakdownMap();
  const byStrategyMap = buildBreakdownMap();
  const byMonthMap = buildBreakdownMap();

  const evaluatedTrades: EvaluatedSignalTrade[] = [];

  for (const raw of orderedTrades) {
    const status = normalizeStatus(raw.reconciliation_status);
    const symbol = normalizePairSymbol(raw.symbol);
    const timeframe = String(raw.timeframe || 'H1').trim().toUpperCase();
    const strategy = extractStrategyLabel(raw);
    const exitLegs = deduplicateExitEvents(eventsByTradeId.get(raw.id) || []);

    const entryPrice = toNum(raw.entry_price);
    const stopLoss = toNum(raw.stop_loss);
    const takeProfit = toNum(raw.take_profit);
    const exitPrice = toNum(raw.exit_price);
    const lotSize = toNum(raw.lot_size);
    const pips = toNum(raw.pips);

    const isExcluded = EXCLUDED_STATUSES.has(status);
    if (isExcluded) {
      excludedCounts.totalExcluded += 1;
      if (status === 'OPEN') excludedCounts.open += 1;
      else if (status === 'CANCELLED') excludedCounts.cancelled += 1;
      else if (status === 'UNRESOLVED') excludedCounts.unresolved += 1;
      else if (status === 'NEEDS_REVIEW') excludedCounts.needsReview += 1;

      const excludedEval: EvaluatedSignalTrade = {
        id: raw.id,
        userId: raw.user_id || null,
        watcherId: raw.watcher_id || null,
        tradeId: raw.trade_id || null,
        signalId: raw.signal_id || null,
        symbol,
        timeframe,
        direction: String(raw.direction || 'UNKNOWN').toUpperCase(),
        strategy,
        entryTimestamp: raw.entry_timestamp,
        exitTimestamp: raw.exit_timestamp || null,
        entryPrice,
        stopLoss,
        takeProfit,
        exitPrice,
        lotSize,
        pips,
        reconciliationStatus: status,
        outcomeDetail: raw.outcome_detail || status,
        includedInClosedMetrics: false,
        classifiedOutcome: 'EXCLUDED',
        recordedRiskAmount: toNum(raw.risk_amount),
        recordedGrossPnl: toNum(raw.gross_pnl),
        recordedNetPnl: toNum(raw.net_pnl),
        recordedRealizedR: toNum(raw.realized_r),
        simulatedRiskAmount: null,
        simulatedPnl: null,
        balanceBefore: null,
        balanceAfter: null,
        includedInFinancialSimulation: false,
        incompleteDataReasons: [],
        exitCount: exitLegs.length,
        exitLegs,
        primarySignalSource: raw.primary_signal_source || null,
        primaryOutcomeSource: raw.primary_outcome_source || null,
        matchMethod: raw.match_method || null
      };

      evaluatedTrades.push(excludedEval);
      accumulateBreakdown(byPairMap, symbol, excludedEval);
      accumulateBreakdown(byTimeframeMap, timeframe, excludedEval);
      accumulateBreakdown(byStrategyMap, strategy, excludedEval);
      const monthKey = (raw.exit_timestamp || raw.entry_timestamp || '').slice(0, 7) || 'UNKNOWN';
      accumulateBreakdown(byMonthMap, monthKey, excludedEval);
      continue;
    }

    // Closed or Partial trade eligible for Signal Backtest evaluation
    const exec = resolveRecordedExecution(raw, exitLegs);
    const incompleteReasons: string[] = [];

    if (entryPrice === null || stopLoss === null || exitPrice === null) {
      incompleteCounts.missingPrices += 1;
      incompleteReasons.push('MISSING_PRICE_LEVELS');
    }
    if (exec.recordedRiskAmount === null) {
      incompleteCounts.missingRiskAmount += 1;
      incompleteReasons.push('MISSING_RISK_AMOUNT');
    }
    if (exec.recordedNetPnl === null) {
      incompleteCounts.missingRecordedPnl += 1;
      incompleteReasons.push('MISSING_RECORDED_PNL');
    }
    if (exec.recordedRealizedR === null) {
      incompleteCounts.missingRealizedR += 1;
      incompleteReasons.push('MISSING_REALIZED_R');
    }
    if (exec.partialMissingRemainderExecution) {
      incompleteCounts.partialMissingRemainderExecution += 1;
      incompleteReasons.push('MISSING_PARTIAL_REMAINDER_PNL');
    }

    // Outcome classification (strictly from recorded status & consolidated P/L/R)
    let classifiedOutcome: EvaluatedSignalTrade['classifiedOutcome'] = 'PARTIAL_UNPRICED';
    if (status === 'WIN') {
      classifiedOutcome = 'WIN';
      wins += 1;
      currentConsecutiveWins += 1;
      currentConsecutiveLosses = 0;
      if (currentConsecutiveWins > maxConsecutiveWins) maxConsecutiveWins = currentConsecutiveWins;
    } else if (status === 'LOSS') {
      classifiedOutcome = 'LOSS';
      losses += 1;
      currentConsecutiveLosses += 1;
      currentConsecutiveWins = 0;
      if (currentConsecutiveLosses > maxConsecutiveLosses) maxConsecutiveLosses = currentConsecutiveLosses;
    } else if (status === 'PARTIAL') {
      partialTradesCount += 1;
      if (
        (exec.recordedNetPnl !== null && exec.recordedNetPnl > 0) ||
        (exec.recordedNetPnl === null && exec.recordedRealizedR !== null && exec.recordedRealizedR > 0)
      ) {
        classifiedOutcome = 'WIN';
        wins += 1;
        currentConsecutiveWins += 1;
        currentConsecutiveLosses = 0;
        if (currentConsecutiveWins > maxConsecutiveWins) maxConsecutiveWins = currentConsecutiveWins;
      } else if (
        (exec.recordedNetPnl !== null && exec.recordedNetPnl < 0) ||
        (exec.recordedNetPnl === null && exec.recordedRealizedR !== null && exec.recordedRealizedR < 0)
      ) {
        classifiedOutcome = 'LOSS';
        losses += 1;
        currentConsecutiveLosses += 1;
        currentConsecutiveWins = 0;
        if (currentConsecutiveLosses > maxConsecutiveLosses) maxConsecutiveLosses = currentConsecutiveLosses;
      } else if (exec.recordedNetPnl === 0 || exec.recordedRealizedR === 0) {
        classifiedOutcome = 'BREAKEVEN';
        breakevens += 1;
        currentConsecutiveWins = 0;
        currentConsecutiveLosses = 0;
      } else {
        classifiedOutcome = 'PARTIAL_UNPRICED';
        partialUnpricedCount += 1;
        currentConsecutiveWins = 0;
        currentConsecutiveLosses = 0;
      }
    }

    if (exec.recordedRealizedR !== null) {
      realizedRSum += exec.recordedRealizedR;
      realizedRCount += 1;
    }

    // Financial Simulation (Strictly no invented execution metrics)
    let simulatedRiskAmount: number | null = null;
    let simulatedPnl: number | null = null;
    let balanceBefore: number | null = null;
    let balanceAfter: number | null = null;
    let includedInFinancialSimulation = false;

    if (riskMode === 'RECORDED') {
      if (exec.recordedNetPnl !== null) {
        simulatedRiskAmount = exec.recordedRiskAmount;
        simulatedPnl = round2(exec.recordedNetPnl);
        balanceBefore = currentBalance;
        currentBalance = round2(Math.max(0, currentBalance + simulatedPnl));
        balanceAfter = currentBalance;
        includedInFinancialSimulation = true;
      }
    } else if (riskMode === 'FIXED_DOLLAR') {
      if (exec.recordedRealizedR !== null && fixedRiskAmount !== null && fixedRiskAmount > 0) {
        if (currentBalance <= 0) {
          incompleteCounts.accountDepletedSkipped += 1;
          incompleteReasons.push('ACCOUNT_DEPLETED');
        } else {
          const effRisk = Math.min(fixedRiskAmount, currentBalance);
          const rawSimPnl = effRisk * exec.recordedRealizedR;
          const boundedPnl = Math.max(-currentBalance, rawSimPnl);
          simulatedRiskAmount = round2(effRisk);
          simulatedPnl = round2(boundedPnl);
          balanceBefore = currentBalance;
          currentBalance = round2(Math.max(0, currentBalance + simulatedPnl));
          balanceAfter = currentBalance;
          includedInFinancialSimulation = true;
        }
      }
    } else if (riskMode === 'PERCENT_COMPOUNDING') {
      if (exec.recordedRealizedR !== null && riskPercent !== null && riskPercent > 0) {
        if (currentBalance <= 0) {
          incompleteCounts.accountDepletedSkipped += 1;
          incompleteReasons.push('ACCOUNT_DEPLETED');
        } else {
          const effRisk = (currentBalance * riskPercent) / 100;
          const rawSimPnl = effRisk * exec.recordedRealizedR;
          const boundedPnl = Math.max(-currentBalance, rawSimPnl);
          simulatedRiskAmount = round2(effRisk);
          simulatedPnl = round2(boundedPnl);
          balanceBefore = currentBalance;
          currentBalance = round2(Math.max(0, currentBalance + simulatedPnl));
          balanceAfter = currentBalance;
          includedInFinancialSimulation = true;
        }
      }
    }

    if (!includedInFinancialSimulation) {
      incompleteCounts.totalClosedWithIncompleteMetrics += 1;
    } else if (simulatedPnl !== null && balanceAfter !== null) {
      if (simulatedPnl > 0) {
        grossProfit += simulatedPnl;
        winPnlCount += 1;
      } else if (simulatedPnl < 0) {
        grossLoss += Math.abs(simulatedPnl);
        lossPnlCount += 1;
      }

      if (balanceAfter > runningPeak) {
        runningPeak = balanceAfter;
      }
      const dd = Math.max(0, runningPeak - balanceAfter);
      const ddPct = runningPeak > 0 ? (dd / runningPeak) * 100 : 0;
      if (dd > maxDrawdownCurrency) {
        maxDrawdownCurrency = dd;
        maxDrawdownPercent = ddPct;
        peakAtMaxDd = runningPeak;
        troughAtMaxDd = balanceAfter;
      }

      equityCurve.push({
        index: equityCurve.length,
        timestamp: raw.exit_timestamp || raw.entry_timestamp,
        tradeId: raw.trade_id || raw.id,
        symbol,
        balance: balanceAfter,
        drawdownCurrency: round2(dd),
        drawdownPercent: round2(ddPct),
        tradePnl: simulatedPnl
      });
    }

    const evalTrade: EvaluatedSignalTrade = {
      id: raw.id,
      userId: raw.user_id || null,
      watcherId: raw.watcher_id || null,
      tradeId: raw.trade_id || null,
      signalId: raw.signal_id || null,
      symbol,
      timeframe,
      direction: String(raw.direction || 'UNKNOWN').toUpperCase(),
      strategy,
      entryTimestamp: raw.entry_timestamp,
      exitTimestamp: raw.exit_timestamp || null,
      entryPrice,
      stopLoss,
      takeProfit,
      exitPrice,
      lotSize,
      pips,
      reconciliationStatus: status,
      outcomeDetail: raw.outcome_detail || status,
      includedInClosedMetrics: true,
      classifiedOutcome,
      recordedRiskAmount: exec.recordedRiskAmount,
      recordedGrossPnl: exec.recordedGrossPnl,
      recordedNetPnl: exec.recordedNetPnl,
      recordedRealizedR: exec.recordedRealizedR,
      simulatedRiskAmount,
      simulatedPnl,
      balanceBefore,
      balanceAfter,
      includedInFinancialSimulation,
      incompleteDataReasons: incompleteReasons,
      exitCount: exitLegs.length,
      exitLegs,
      primarySignalSource: raw.primary_signal_source || null,
      primaryOutcomeSource: raw.primary_outcome_source || null,
      matchMethod: raw.match_method || null
    };

    evaluatedTrades.push(evalTrade);
    accumulateBreakdown(byPairMap, symbol, evalTrade);
    accumulateBreakdown(byTimeframeMap, timeframe, evalTrade);
    accumulateBreakdown(byStrategyMap, strategy, evalTrade);
    const monthKey = (raw.exit_timestamp || raw.entry_timestamp || '').slice(0, 7) || 'UNKNOWN';
    accumulateBreakdown(byMonthMap, monthKey, evalTrade);
  }

  const totalClosedTrades = evaluatedTrades.filter((t) => t.includedInClosedMetrics).length;
  const decidedOutcomeSampleSize = wins + losses + breakevens;
  const financialSimulationSampleSize = evaluatedTrades.filter((t) => t.includedInFinancialSimulation).length;

  const roundedGrossProfit = round2(grossProfit);
  const roundedGrossLoss = round2(grossLoss);
  const netProfit = round2(currentBalance - startingBalance);
  const returnPercent = startingBalance > 0 ? round2((netProfit / startingBalance) * 100) : 0;

  const winRate = decidedOutcomeSampleSize > 0 ? round2((wins / decidedOutcomeSampleSize) * 100) : null;
  const lossRate = decidedOutcomeSampleSize > 0 ? round2((losses / decidedOutcomeSampleSize) * 100) : null;
  const profitFactor = roundedGrossLoss > 0 ? round2(roundedGrossProfit / roundedGrossLoss) : null;
  const averageRealizedR = realizedRCount > 0 ? round2(realizedRSum / realizedRCount) : null;
  const totalRealizedR = realizedRCount > 0 ? round2(realizedRSum) : null;

  const averageWin = winPnlCount > 0 ? round2(roundedGrossProfit / winPnlCount) : null;
  const averageLoss = lossPnlCount > 0 ? round2(roundedGrossLoss / lossPnlCount) : null;
  const expectancyCurrency =
    financialSimulationSampleSize > 0 ? round2(netProfit / financialSimulationSampleSize) : null;

  // Build explicit incomplete-data warnings (Requirement 9)
  const warnings: string[] = [];
  if (totalClosedTrades === 0) {
    warnings.push('No closed historical signal trades match the selected filters yet.');
  } else if (totalClosedTrades < 20) {
    warnings.push(
      `Small sample size (${totalClosedTrades} closed trade${totalClosedTrades === 1 ? '' : 's'}). Results carry high statistical variance.`
    );
  }
  if (incompleteCounts.totalClosedWithIncompleteMetrics > 0) {
    warnings.push(
      `${incompleteCounts.totalClosedWithIncompleteMetrics} closed trade${incompleteCounts.totalClosedWithIncompleteMetrics === 1 ? '' : 's'} lacked recorded ${riskMode === 'RECORDED' ? 'net P/L' : 'realized R-multiple'} and were excluded from dollar P/L and equity calculations rather than fabricated.`
    );
  }
  if (incompleteCounts.missingRiskAmount > 0) {
    warnings.push(
      `${incompleteCounts.missingRiskAmount} closed trade${incompleteCounts.missingRiskAmount === 1 ? '' : 's'} have no recorded risk_amount.`
    );
  }
  if (incompleteCounts.partialMissingRemainderExecution > 0) {
    warnings.push(
      `${incompleteCounts.partialMissingRemainderExecution} partial-TP trade${incompleteCounts.partialMissingRemainderExecution === 1 ? '' : 's'} are missing leg execution P/L/R for the remaining position.`
    );
  }
  if (excludedCounts.totalExcluded > 0) {
    warnings.push(
      `${excludedCounts.totalExcluded} non-closed signal${excludedCounts.totalExcluded === 1 ? '' : 's'} (Open: ${excludedCounts.open}, Cancelled: ${excludedCounts.cancelled}, Unresolved: ${excludedCounts.unresolved}, Needs Review: ${excludedCounts.needsReview}) are excluded from closed-trade win rate and performance metrics.`
    );
  }

  return {
    metrics: {
      startingBalance,
      endingBalance: currentBalance,
      riskMode,
      fixedRiskAmount: riskMode === 'FIXED_DOLLAR' ? fixedRiskAmount : null,
      riskPercent: riskMode === 'PERCENT_COMPOUNDING' ? riskPercent : null,
      totalSignalsMatched: evaluatedTrades.length,
      totalClosedTrades,
      wins,
      losses,
      breakevens,
      partialTradesCount,
      partialUnpricedCount,
      winRate,
      lossRate,
      grossProfit: roundedGrossProfit,
      grossLoss: roundedGrossLoss,
      netProfit,
      returnPercent,
      profitFactor,
      averageRealizedR,
      totalRealizedR,
      averageWin,
      averageLoss,
      expectancyCurrency,
      maxDrawdownCurrency: round2(maxDrawdownCurrency),
      maxDrawdownPercent: round2(maxDrawdownPercent),
      peakBalanceAtMaxDrawdown: round2(peakAtMaxDd),
      troughBalanceAtMaxDrawdown: round2(troughAtMaxDd),
      maxConsecutiveWins,
      maxConsecutiveLosses,
      currentConsecutiveWins,
      currentConsecutiveLosses
    },
    completeness: {
      totalMatchedSignals: evaluatedTrades.length,
      closedSampleSize: totalClosedTrades,
      decidedOutcomeSampleSize,
      financialSimulationSampleSize,
      rMultipleSampleSize: realizedRCount,
      excludedCounts,
      incompleteCounts,
      hasIncompleteHistoricalData:
        incompleteCounts.totalClosedWithIncompleteMetrics > 0 ||
        incompleteCounts.missingPrices > 0 ||
        incompleteCounts.missingRiskAmount > 0 ||
        excludedCounts.unresolved > 0 ||
        excludedCounts.needsReview > 0,
      warnings
    },
    equityCurve,
    breakdowns: {
      byPair: finalizeBreakdowns(byPairMap, 'BY_TRADES_DESC'),
      byTimeframe: finalizeBreakdowns(byTimeframeMap, 'BY_TRADES_DESC'),
      byStrategy: finalizeBreakdowns(byStrategyMap, 'BY_TRADES_DESC'),
      byMonth: finalizeBreakdowns(byMonthMap, 'BY_KEY_ASC')
    },
    trades: evaluatedTrades,
    availableFilters: {
      pairs: Array.from(pairSet).sort(),
      timeframes: Array.from(timeframeSet).sort(),
      strategies: Array.from(strategySet).sort(),
      userIds: Array.from(userIdSet).sort()
    },
    formulas: {
      winRate: 'Wins / (Wins + Losses + Breakevens) × 100 (excludes OPEN, CANCELLED, UNRESOLVED, NEEDS_REVIEW and unpriced partial remainders)',
      grossProfit: 'Sum of positive realized or simulated trade P/L',
      grossLoss: 'Absolute sum of negative realized or simulated trade P/L',
      netProfit: 'Gross Profit − Gross Loss = Ending Balance − Starting Balance',
      profitFactor: 'Gross Profit / Gross Loss (null when Gross Loss = 0)',
      averageRealizedR: 'Mean of recorded (or consolidated multi-exit) realized_r across closed trades with verified R',
      fixedDollarSimulation: 'Trade P/L = min(FixedRisk$, CurrentBalance) × RecordedRealizedR',
      percentCompoundingSimulation: 'Trade P/L = (CurrentBalance × Risk% / 100) × RecordedRealizedR',
      maxDrawdown: 'max(RunningPeakBalance − EquityAfterTrade) and (Peak − Trough) / Peak × 100'
    }
  };
}
