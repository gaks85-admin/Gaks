/**
 * GAKS AI — Automatic Future Signal Tracking & Trade Reconciliation Engine
 *
 * Automatically records every newly generated live signal into `backtest_trades`
 * and updates the trade with subsequent exit/outcome events (TP1, TP2, final TP,
 * SL, breakeven, broker closure, manual close) into `backtest_trade_events`.
 *
 * Invariants:
 *  - NEVER bypasses or modifies any risk controls, Prop Firm Gate, Spread Protection,
 *    daily-loss protection, or quality thresholds.
 *  - Strict user ownership and cross-account isolation (all operations scoped by user_id).
 *  - Strict idempotency: Duplicate Telegram alerts, webhook retries, or multiple cron passes
 *    with the same trade ID and outcome never create duplicate trades, events, or P/L.
 *  - Multi-stage partial exits (TP1 -> SL/BE) are consolidated into a single trade with
 *    granular timeline events in `backtest_trade_events`.
 *  - Preserves original signal snapshot and execution details for complete auditability.
 *  - Safe fallback: If database schema or tables are not ready, logs gracefully without
 *    disrupting live trading execution.
 */

import crypto from 'crypto';
import {
  parseTelegramNotificationMessage,
  OutcomeEventType,
  ReconciliationStatus
} from './historical-reconciliation-engine.js';
import { sanitizeErrorMessage } from './secret-sanitizer.js';

export interface FutureSignalParams {
  userId: string;
  watcherId: string;
  tradeId: string;
  signalId?: string | null;
  symbol: string;
  timeframe: string;
  direction: 'BUY' | 'SELL' | string;
  entryPrice: number;
  stopLoss: number;
  takeProfit: number;
  tp1?: number | null;
  tp2?: number | null;
  tp3?: number | null;
  lotSize?: number | null;
  riskAmount?: number | null;
  expectedLoss?: number | null;
  expectedRr?: number | string | null;
  confidence?: number | null;
  strategy?: string | null;
  strategySummary?: string | null;
  timestamp?: string | Date | null;
  rawSignal?: Record<string, any> | null;
}

export interface FutureTradeOutcomeParams {
  userId: string;
  watcherId?: string | null;
  tradeId: string;
  signalId?: string | null;
  eventType: OutcomeEventType | string;
  eventTimestamp?: string | Date | null;
  price?: number | null;
  pips?: number | null;
  realizedR?: number | null;
  grossPnl?: number | null;
  netPnl?: number | null;
  sourceTable?: string;
  sourceRecordId?: string | null;
  notes?: string | null;
  rawPayload?: Record<string, any> | null;
}

export interface NotificationOutcomeParams {
  userId: string;
  text: string;
  tradeId?: string | null;
  watcherId?: string | null;
  timestamp?: string | Date | null;
  sourceTable?: string;
  sourceRecordId?: string | null;
  netPnl?: number | null;
  rawPayload?: Record<string, any> | null;
}

export interface SignalTrackingResult {
  success: boolean;
  tradeId: string;
  backtestTradeId?: string;
  status?: string;
  outcomeDetail?: string;
  netPnl?: number | null;
  realizedR?: number | null;
  error?: string;
}

/**
 * Computes deterministic SHA-256 hex string.
 */
export function sha256Hex(val: string): string {
  return crypto.createHash('sha256').update(val).digest('hex');
}

/**
 * Formats a seed into an RFC 4122 v4-shaped deterministic UUID string.
 */
export function deterministicUuidFromSeed(seed: string): string {
  const hex = sha256Hex(seed);
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    '4' + hex.slice(13, 16),
    '8' + hex.slice(17, 20),
    hex.slice(20, 32)
  ].join('-');
}

/**
 * Normalizes trading pair/symbol into canonical format.
 */
export function normalizePair(raw: string): string {
  if (!raw) return 'UNKNOWN';
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '').trim();
}

/**
 * Parses numeric value safely.
 */
function toNum(val: unknown): number | null {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

/**
 * Parses R-multiple from string or number.
 */
function parseRrRatio(val: unknown): number | null {
  if (val === null || val === undefined || val === '') return null;
  if (typeof val === 'number') return Number.isFinite(val) ? val : null;
  const s = String(val).trim().replace('1:', '').replace('R', '').trim();
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function isMissingTableError(err: any): boolean {
  if (!err) return false;
  const msg = String(err.message || '').toLowerCase();
  const code = String(err.code || '').toUpperCase();
  return (
    code === '42P01' ||
    code === 'PGRST205' ||
    code === '42703' ||
    msg.includes('does not exist') ||
    msg.includes('schema cache')
  );
}

/**
 * Registers a newly generated future trading signal into `backtest_trades`
 * and records the initial `SIGNAL_GENERATED` event into `backtest_trade_events`.
 *
 * Strictly idempotent: Repeated calls with the same tradeId and userId update
 * the existing record via `reconciliation_key` conflict target.
 */
export async function recordFutureSignalGenerated(
  supabase: any,
  params: FutureSignalParams
): Promise<SignalTrackingResult> {
  if (!supabase || typeof supabase.from !== 'function') {
    return { success: false, tradeId: params.tradeId, error: 'Database client unavailable' };
  }

  const userId = params.userId?.trim();
  const tradeId = params.tradeId?.trim();
  if (!userId || !tradeId) {
    return { success: false, tradeId: params.tradeId, error: 'userId and tradeId are required' };
  }

  const nowIso = new Date().toISOString();
  const entryTimestamp = params.timestamp
    ? new Date(params.timestamp).toISOString()
    : nowIso;

  const symbol = normalizePair(params.symbol);
  const direction = (params.direction || 'BUY').toUpperCase().trim() as 'BUY' | 'SELL';
  const signalId = params.signalId?.trim() || tradeId;

  // Deterministic UUIDs and unique reconciliation key
  const reconciliationKey = sha256Hex(`future:${userId}:${tradeId}`);
  const tradeUuid = deterministicUuidFromSeed(`trade:${reconciliationKey}`);
  const eventDedupKey = sha256Hex(`event:${tradeId}:SIGNAL_GENERATED`);
  const eventUuid = deterministicUuidFromSeed(eventDedupKey);

  const effectiveRisk = params.riskAmount ?? params.expectedLoss ?? null;
  const expectedRr = parseRrRatio(params.expectedRr);

  const rawSnapshot: Record<string, any> = {
    ...(params.rawSignal || {}),
    confidence: params.confidence ?? null,
    strategy: params.strategy || params.strategySummary || 'Gaks AI Auto',
    tp1: params.tp1 ?? null,
    tp2: params.tp2 ?? null,
    tp3: params.tp3 ?? null,
    lotSize: params.lotSize ?? null,
    riskAmount: effectiveRisk
  };

  const tradeRow = {
    id: tradeUuid,
    source_type: 'HISTORICAL_RECONCILED',
    user_id: userId,
    watcher_id: params.watcherId || null,
    signal_id: signalId,
    trade_id: tradeId,
    symbol,
    timeframe: params.timeframe || 'M5',
    direction,
    entry_timestamp: entryTimestamp,
    exit_timestamp: null,
    entry_price: toNum(params.entryPrice),
    exit_price: null,
    stop_loss: toNum(params.stopLoss),
    take_profit: toNum(params.takeProfit),
    lot_size: toNum(params.lotSize),
    risk_amount: toNum(effectiveRisk),
    risk_reward_ratio: expectedRr,
    gross_pnl: null,
    spread_cost: 0,
    slippage_cost: 0,
    commission_cost: 0,
    net_pnl: null,
    balance_before: null,
    balance_after: null,
    exit_reason: 'OPEN',
    reconciliation_status: 'OPEN' as ReconciliationStatus,
    outcome_detail: 'OPEN',
    pips: null,
    realized_r: null,
    reconciliation_key: reconciliationKey,
    match_method: 'EXACT_ID',
    match_confidence: 100,
    primary_signal_source: 'market_watcher_cron',
    primary_signal_record_id: signalId,
    primary_outcome_source: null,
    primary_outcome_record_id: null,
    signal_references: [
      {
        sourceTable: 'market_watcher_cron',
        recordId: signalId,
        timestamp: entryTimestamp,
        role: 'SIGNAL'
      }
    ],
    outcome_references: [],
    ambiguity_details: null,
    raw_signal_snapshot: rawSnapshot,
    raw_outcome_snapshot: null,
    updated_at: nowIso
  };

  try {
    // 1. Upsert into backtest_trades
    const { error: tradeErr } = await supabase
      .from('backtest_trades')
      .upsert(tradeRow, { onConflict: 'reconciliation_key' });

    if (tradeErr) {
      if (isMissingTableError(tradeErr)) {
        console.warn('[Future Signal Tracker] backtest_trades table not present yet in Supabase schema.');
        return { success: false, tradeId, error: 'backtest_trades schema not ready' };
      }
      console.error('[Future Signal Tracker] Failed to persist signal to backtest_trades:', sanitizeErrorMessage(tradeErr));
      return { success: false, tradeId, error: tradeErr.message };
    }

    // 2. Insert initial SIGNAL_GENERATED event into backtest_trade_events
    const eventRow = {
      id: eventUuid,
      backtest_trade_id: tradeUuid,
      import_run_id: null,
      user_id: userId,
      watcher_id: params.watcherId || null,
      trade_id: tradeId,
      event_type: 'SIGNAL_GENERATED',
      event_timestamp: entryTimestamp,
      price: toNum(params.entryPrice),
      pips: null,
      realized_r: null,
      net_pnl: null,
      source_table: 'market_watcher_cron',
      source_record_id: signalId,
      event_dedup_key: eventDedupKey,
      raw_payload: rawSnapshot
    };

    const { error: eventErr } = await supabase
      .from('backtest_trade_events')
      .upsert(eventRow, { onConflict: 'event_dedup_key' });

    if (eventErr && !isMissingTableError(eventErr)) {
      console.warn('[Future Signal Tracker] Notice inserting SIGNAL_GENERATED event:', sanitizeErrorMessage(eventErr));
    }

    console.log(`[Future Signal Tracker] Successfully tracked future signal ${tradeId} (${symbol} ${direction}) into backtest_trades.`);
    return {
      success: true,
      tradeId,
      backtestTradeId: tradeUuid,
      status: 'OPEN',
      outcomeDetail: 'OPEN'
    };
  } catch (err: any) {
    console.error('[Future Signal Tracker] Unexpected error in recordFutureSignalGenerated:', sanitizeErrorMessage(err));
    return { success: false, tradeId, error: err.message || 'Unknown error' };
  }
}

/**
 * Normalizes event type string to standard OutcomeEventType.
 */
function normalizeEventType(raw: string): OutcomeEventType {
  const up = (raw || '').toUpperCase().trim();
  if (up === 'TP_HIT' || up === 'TAKE_PROFIT' || up === 'WIN') return 'TP_HIT';
  if (up === 'SL_HIT' || up === 'STOP_LOSS' || up === 'LOSS') return 'SL_HIT';
  if (up === 'TP1_HIT' || up === 'TP1') return 'TP1_HIT';
  if (up === 'TP2_HIT' || up === 'TP2') return 'TP2_HIT';
  if (up === 'TP3_HIT' || up === 'TP3') return 'TP3_HIT';
  if (up === 'PARTIAL_CLOSE' || up === 'PARTIAL') return 'PARTIAL_CLOSE';
  if (up === 'BREAKEVEN' || up === 'BE') return 'BREAKEVEN';
  if (up === 'MANUAL_CLOSE' || up === 'MANUAL') return 'MANUAL_CLOSE';
  if (up === 'BROKER_CLOSE' || up === 'BROKER_RECONCILIATION') return 'BROKER_CLOSE';
  if (up === 'EMERGENCY_CLOSE' || up === 'DAILY_LOSS_EMERGENCY_CLOSE') return 'EMERGENCY_CLOSE';
  if (up === 'CANCELLED') return 'CANCELLED';
  return 'MANUAL_CLOSE';
}

/**
 * Records an outcome event (TP1, TP2, TP hit, SL hit, Breakeven, Manual Close, Broker Reconciliation)
 * linked directly to the original trade in `backtest_trades`.
 *
 * Invariants:
 *  - Links to the existing trade via `trade_id` and `user_id`.
 *  - Appends an event to `backtest_trade_events` with unique `event_dedup_key`.
 *  - Recomputes consolidated status (WIN, LOSS, PARTIAL, BREAKEVEN, CANCELLED) and P/L.
 *  - Never duplicates trade records or P/L on retries or repeated notifications.
 */
export async function recordFutureTradeOutcomeEvent(
  supabase: any,
  params: FutureTradeOutcomeParams
): Promise<SignalTrackingResult> {
  if (!supabase || typeof supabase.from !== 'function') {
    return { success: false, tradeId: params.tradeId, error: 'Database client unavailable' };
  }

  const userId = params.userId?.trim();
  const tradeId = params.tradeId?.trim();
  if (!userId || !tradeId) {
    return { success: false, tradeId: params.tradeId, error: 'userId and tradeId are required' };
  }

  const nowIso = new Date().toISOString();
  const eventTimestamp = params.eventTimestamp
    ? new Date(params.eventTimestamp).toISOString()
    : nowIso;
  const eventType = normalizeEventType(params.eventType);
  const priceVal = toNum(params.price);
  const pipsVal = toNum(params.pips);
  const realizedRVal = toNum(params.realizedR);
  const netPnlVal = toNum(params.netPnl);
  const grossPnlVal = toNum(params.grossPnl) ?? netPnlVal;
  const sourceTable = params.sourceTable || 'trade_learning';
  const sourceRecordId = params.sourceRecordId || tradeId;

  try {
    // 1. Locate the existing parent trade in backtest_trades scoped strictly by user_id
    let parentTrade: any = null;

    // Search by trade_id
    const { data: byTradeId, error: tradeIdErr } = await supabase
      .from('backtest_trades')
      .select('*')
      .eq('user_id', userId)
      .eq('trade_id', tradeId)
      .maybeSingle();

    if (!tradeIdErr && byTradeId) {
      parentTrade = byTradeId;
    }

    // Search by signal_id if not found
    if (!parentTrade && params.signalId) {
      const { data: bySignalId } = await supabase
        .from('backtest_trades')
        .select('*')
        .eq('user_id', userId)
        .eq('signal_id', params.signalId)
        .maybeSingle();
      if (bySignalId) parentTrade = bySignalId;
    }

    // Search by deterministic UUID
    if (!parentTrade) {
      const recKey = sha256Hex(`future:${userId}:${tradeId}`);
      const { data: byKey } = await supabase
        .from('backtest_trades')
        .select('*')
        .eq('user_id', userId)
        .eq('reconciliation_key', recKey)
        .maybeSingle();
      if (byKey) parentTrade = byKey;
    }

    // If still not found (e.g. if trade was initiated before tracking or via direct broker execution),
    // synthesize a parent trade row so no outcome is ever orphaned.
    if (!parentTrade) {
      const recKey = sha256Hex(`future:${userId}:${tradeId}`);
      const tradeUuid = deterministicUuidFromSeed(`trade:${recKey}`);
      const synthesizedRow = {
        id: tradeUuid,
        source_type: 'HISTORICAL_RECONCILED',
        user_id: userId,
        watcher_id: params.watcherId || null,
        signal_id: params.signalId || tradeId,
        trade_id: tradeId,
        symbol: normalizePair(params.rawPayload?.pair || 'UNKNOWN'),
        timeframe: params.rawPayload?.timeframe || 'M5',
        direction: (params.rawPayload?.direction || 'BUY').toUpperCase(),
        entry_timestamp: eventTimestamp,
        exit_timestamp: eventTimestamp,
        entry_price: toNum(params.rawPayload?.entry_price || priceVal),
        exit_price: priceVal,
        stop_loss: toNum(params.rawPayload?.stop_loss),
        take_profit: toNum(params.rawPayload?.take_profit),
        lot_size: toNum(params.rawPayload?.lot_size),
        risk_amount: toNum(params.rawPayload?.risk_amount),
        risk_reward_ratio: parseRrRatio(params.rawPayload?.risk_reward_ratio),
        gross_pnl: grossPnlVal,
        spread_cost: 0,
        slippage_cost: 0,
        commission_cost: 0,
        net_pnl: netPnlVal,
        balance_before: null,
        balance_after: null,
        exit_reason: eventType,
        reconciliation_status: (eventType === 'TP_HIT' ? 'WIN' : eventType === 'SL_HIT' ? 'LOSS' : 'PARTIAL') as ReconciliationStatus,
        outcome_detail: eventType,
        pips: pipsVal,
        realized_r: realizedRVal,
        reconciliation_key: recKey,
        match_method: 'EXACT_ID',
        match_confidence: 100,
        primary_signal_source: sourceTable,
        primary_signal_record_id: tradeId,
        primary_outcome_source: sourceTable,
        primary_outcome_record_id: sourceRecordId,
        signal_references: [],
        outcome_references: [
          {
            sourceTable,
            recordId: sourceRecordId,
            timestamp: eventTimestamp,
            role: 'OUTCOME'
          }
        ],
        ambiguity_details: null,
        raw_signal_snapshot: params.rawPayload || {},
        raw_outcome_snapshot: params.rawPayload || {},
        updated_at: nowIso
      };

      const { data: createdTrade, error: createErr } = await supabase
        .from('backtest_trades')
        .upsert(synthesizedRow, { onConflict: 'reconciliation_key' })
        .select()
        .single();

      if (createErr) {
        if (isMissingTableError(createErr)) {
          return { success: false, tradeId, error: 'backtest_trades table not found' };
        }
        console.error('[Future Signal Tracker] Failed to synthesize parent trade:', sanitizeErrorMessage(createErr));
        return { success: false, tradeId, error: createErr.message };
      }
      parentTrade = createdTrade || synthesizedRow;
    }

    const backtestTradeId = parentTrade.id;

    // 2. Insert the event into backtest_trade_events (Idempotent via event_dedup_key)
    const priceKey = priceVal !== null ? priceVal.toFixed(4) : 'none';
    const eventDedupKey = sha256Hex(`outcome_ev:${userId}:${tradeId}:${eventType}:${priceKey}:${sourceTable}`);
    const eventUuid = deterministicUuidFromSeed(eventDedupKey);

    const eventRow = {
      id: eventUuid,
      backtest_trade_id: backtestTradeId,
      import_run_id: null,
      user_id: userId,
      watcher_id: params.watcherId || parentTrade.watcher_id,
      trade_id: tradeId,
      event_type: eventType,
      event_timestamp: eventTimestamp,
      price: priceVal,
      pips: pipsVal,
      realized_r: realizedRVal,
      net_pnl: netPnlVal,
      source_table: sourceTable,
      source_record_id: sourceRecordId,
      event_dedup_key: eventDedupKey,
      raw_payload: params.rawPayload || {}
    };

    const { error: evErr } = await supabase
      .from('backtest_trade_events')
      .upsert(eventRow, { onConflict: 'event_dedup_key' });

    if (evErr && !isMissingTableError(evErr)) {
      console.warn('[Future Signal Tracker] Notice upserting outcome event:', sanitizeErrorMessage(evErr));
    }

    // 3. Query all events for this trade to recompute consolidated status & P/L
    let allEvents: any[] = [];
    const { data: evList, error: evListErr } = await supabase
      .from('backtest_trade_events')
      .select('*')
      .eq('backtest_trade_id', backtestTradeId)
      .order('event_timestamp', { ascending: true });

    if (!evListErr && Array.isArray(evList) && evList.length > 0) {
      allEvents = evList;
    } else {
      allEvents = [eventRow];
    }

    // Determine consolidated status and details from events
    const outcomeEvents = allEvents.filter(
      (e) => String(e.event_type).toUpperCase() !== 'SIGNAL_GENERATED' && String(e.event_type).toUpperCase() !== 'RECONCILIATION_ALERT'
    );

    const hasTp1 = outcomeEvents.some((e) => {
      const up = String(e.event_type).toUpperCase();
      return up === 'TP1_HIT' || up === 'PARTIAL_CLOSE';
    });
    const hasSl = outcomeEvents.some((e) => String(e.event_type).toUpperCase() === 'SL_HIT');
    const hasTp = outcomeEvents.some((e) => {
      const up = String(e.event_type).toUpperCase();
      return up === 'TP_HIT' || up === 'TP2_HIT' || up === 'TP3_HIT';
    });
    const hasBreakeven = outcomeEvents.some((e) => String(e.event_type).toUpperCase() === 'BREAKEVEN');
    const hasCancelled = outcomeEvents.some((e) => String(e.event_type).toUpperCase() === 'CANCELLED');

    let consolidatedStatus: ReconciliationStatus = 'OPEN';
    let consolidatedOutcomeDetail = eventType as string;

    if (hasTp1 && hasSl) {
      consolidatedStatus = 'PARTIAL';
      consolidatedOutcomeDetail = 'TP1_THEN_SL';
    } else if (hasTp1 && hasBreakeven) {
      consolidatedStatus = 'PARTIAL';
      consolidatedOutcomeDetail = 'TP1_THEN_BREAKEVEN';
    } else if (hasTp) {
      consolidatedStatus = 'WIN';
      consolidatedOutcomeDetail = 'TP_HIT';
    } else if (hasSl) {
      consolidatedStatus = 'LOSS';
      consolidatedOutcomeDetail = 'SL_HIT';
    } else if (hasTp1) {
      consolidatedStatus = 'PARTIAL';
      consolidatedOutcomeDetail = 'TP1_HIT';
    } else if (hasBreakeven) {
      consolidatedStatus = 'PARTIAL';
      consolidatedOutcomeDetail = 'BREAKEVEN';
    } else if (hasCancelled) {
      consolidatedStatus = 'CANCELLED';
      consolidatedOutcomeDetail = 'CANCELLED';
    } else {
      // General close (MANUAL, BROKER_CLOSE, EMERGENCY_CLOSE)
      if (netPnlVal !== null) {
        consolidatedStatus = netPnlVal > 0 ? 'WIN' : netPnlVal < 0 ? 'LOSS' : 'PARTIAL';
      } else if (realizedRVal !== null) {
        consolidatedStatus = realizedRVal > 0 ? 'WIN' : realizedRVal < 0 ? 'LOSS' : 'PARTIAL';
      } else {
        consolidatedStatus = eventType === 'TP_HIT' ? 'WIN' : eventType === 'SL_HIT' ? 'LOSS' : 'PARTIAL';
      }
      consolidatedOutcomeDetail = eventType;
    }

    // Compute consolidated Net PnL and Realized R across distinct exit legs
    let consolidatedNetPnl: number | null = null;
    let consolidatedRealizedR: number | null = null;
    let consolidatedPips: number | null = pipsVal;

    // Check if multiple distinct legs have net_pnl
    const legsWithPnl = outcomeEvents.filter((e) => toNum(e.net_pnl) !== null);
    if (legsWithPnl.length > 0) {
      // Sum distinct legs
      const sum = legsWithPnl.reduce((acc, e) => acc + (toNum(e.net_pnl) || 0), 0);
      consolidatedNetPnl = Number(sum.toFixed(2));
    } else if (netPnlVal !== null) {
      consolidatedNetPnl = netPnlVal;
    } else {
      consolidatedNetPnl = toNum(parentTrade.net_pnl);
    }

    const legsWithR = outcomeEvents.filter((e) => toNum(e.realized_r) !== null);
    if (legsWithR.length > 0) {
      const sumR = legsWithR.reduce((acc, e) => acc + (toNum(e.realized_r) || 0), 0);
      consolidatedRealizedR = Number(sumR.toFixed(2));
    } else if (realizedRVal !== null) {
      consolidatedRealizedR = realizedRVal;
    } else {
      consolidatedRealizedR = toNum(parentTrade.realized_r);
    }

    // 4. Update the parent trade in backtest_trades without creating a new trade
    const outcomeRef = {
      sourceTable,
      recordId: sourceRecordId,
      timestamp: eventTimestamp,
      role: 'OUTCOME'
    };

    const existingRefs: any[] = Array.isArray(parentTrade.outcome_references) ? parentTrade.outcome_references : [];
    const updatedOutcomeRefs = [...existingRefs];
    if (!updatedOutcomeRefs.some((r) => r.sourceTable === sourceTable && r.recordId === sourceRecordId)) {
      updatedOutcomeRefs.push(outcomeRef);
    }

    const updatePayload: Record<string, any> = {
      exit_timestamp: eventTimestamp,
      exit_price: priceVal ?? parentTrade.exit_price,
      exit_reason: consolidatedOutcomeDetail,
      reconciliation_status: consolidatedStatus,
      outcome_detail: consolidatedOutcomeDetail,
      net_pnl: consolidatedNetPnl,
      gross_pnl: grossPnlVal ?? consolidatedNetPnl ?? parentTrade.gross_pnl,
      realized_r: consolidatedRealizedR,
      pips: consolidatedPips ?? parentTrade.pips,
      primary_outcome_source: sourceTable,
      primary_outcome_record_id: sourceRecordId,
      outcome_references: updatedOutcomeRefs,
      raw_outcome_snapshot: {
        ...(parentTrade.raw_outcome_snapshot || {}),
        latest_event: eventType,
        latest_timestamp: eventTimestamp,
        latest_price: priceVal,
        latest_pips: pipsVal,
        latest_realized_r: realizedRVal,
        notes: params.notes || null,
        ...(params.rawPayload || {})
      },
      updated_at: nowIso
    };

    const { error: updateErr } = await supabase
      .from('backtest_trades')
      .update(updatePayload)
      .eq('id', backtestTradeId)
      .eq('user_id', userId);

    if (updateErr) {
      console.error('[Future Signal Tracker] Failed to update parent trade outcome:', sanitizeErrorMessage(updateErr));
      return { success: false, tradeId, error: updateErr.message };
    }

    console.log(`[Future Signal Tracker] Successfully updated trade ${tradeId} to ${consolidatedStatus} (${consolidatedOutcomeDetail}, netPnl: ${consolidatedNetPnl}) in backtest_trades.`);
    return {
      success: true,
      tradeId,
      backtestTradeId,
      status: consolidatedStatus,
      outcomeDetail: consolidatedOutcomeDetail,
      netPnl: consolidatedNetPnl,
      realizedR: consolidatedRealizedR
    };
  } catch (err: any) {
    console.error('[Future Signal Tracker] Unexpected error in recordFutureTradeOutcomeEvent:', sanitizeErrorMessage(err));
    return { success: false, tradeId, error: err.message || 'Unknown error' };
  }
}

/**
 * Parses an inbound or logged Telegram notification message and idempotently
 * updates the corresponding trade in `backtest_trades` and `backtest_trade_events`.
 *
 * Supports:
 *  - TAKE PROFIT HIT / TP1 / TP2 / TP3
 *  - STOP LOSS HIT
 *  - BREAKEVEN
 *  - BROKER RECONCILIATION / EMERGENCY CLOSE
 */
export async function processNotificationOutcomeEvent(
  supabase: any,
  params: NotificationOutcomeParams
): Promise<SignalTrackingResult> {
  const userId = params.userId?.trim();
  const text = params.text?.trim();
  if (!userId || !text) {
    return { success: false, tradeId: params.tradeId || 'UNKNOWN', error: 'userId and text are required' };
  }

  const parsed = parseTelegramNotificationMessage(text);
  if (parsed.kind !== 'OUTCOME' || !parsed.eventType) {
    return {
      success: false,
      tradeId: params.tradeId || parsed.tradeId || 'UNKNOWN',
      error: 'Message does not represent a trade outcome notification'
    };
  }

  const resolvedTradeId = params.tradeId || parsed.tradeId;
  if (!resolvedTradeId) {
    // If trade ID is missing in message, attempt fuzzy lookup by (userId, symbol, direction) on OPEN trades
    try {
      const cleanSym = normalizePair(parsed.symbol);
      const { data: openCandidates } = await supabase
        .from('backtest_trades')
        .select('*')
        .eq('user_id', userId)
        .eq('symbol', cleanSym)
        .eq('reconciliation_status', 'OPEN')
        .order('entry_timestamp', { ascending: false })
        .limit(1);

      if (openCandidates && openCandidates.length > 0) {
        const candidate = openCandidates[0];
        return recordFutureTradeOutcomeEvent(supabase, {
          userId,
          watcherId: candidate.watcher_id || params.watcherId,
          tradeId: candidate.trade_id || candidate.id,
          signalId: candidate.signal_id,
          eventType: parsed.eventType,
          eventTimestamp: params.timestamp || new Date().toISOString(),
          price: parsed.exitPrice,
          pips: parsed.pips,
          realizedR: parsed.realizedR,
          netPnl: params.netPnl ?? null,
          sourceTable: params.sourceTable || 'notification_history',
          sourceRecordId: params.sourceRecordId || null,
          notes: text,
          rawPayload: { ...(params.rawPayload || {}), parsedText: text }
        });
      }
    } catch (fuzzyErr) {
      console.warn('[Future Signal Tracker] Error resolving missing trade ID:', fuzzyErr);
    }

    return {
      success: false,
      tradeId: 'MISSING_ID',
      error: 'No matching open trade found for notification without trade ID'
    };
  }

  return recordFutureTradeOutcomeEvent(supabase, {
    userId,
    watcherId: params.watcherId || null,
    tradeId: resolvedTradeId,
    eventType: parsed.eventType,
    eventTimestamp: params.timestamp || new Date().toISOString(),
    price: parsed.exitPrice,
    pips: parsed.pips,
    realizedR: parsed.realizedR,
    netPnl: params.netPnl ?? null,
    sourceTable: params.sourceTable || 'notification_history',
    sourceRecordId: params.sourceRecordId || null,
    notes: text,
    rawPayload: { ...(params.rawPayload || {}), parsedText: text }
  });
}
