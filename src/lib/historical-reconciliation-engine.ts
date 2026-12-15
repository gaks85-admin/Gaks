/**
 * GAKS AI — Historical Signal Discovery & Trade Reconciliation Engine
 *
 * Read-only discovery across existing Supabase tables (`watchers`, `watcher_evaluations`,
 * `signal_fingerprints`, `signals`, `trade_learning`, `execution_logs`,
 * `notification_history`, `notification_logs`, `reconciliation_alerts`, `profiles`,
 * `telegram_connections`) to reconstruct historical trades and events into
 * `backtest_import_runs`, `backtest_trades`, and `backtest_trade_events`.
 *
 * Safety invariants:
 *  - NEVER modifies or deletes any original signal, trade, log, or notification record.
 *  - NEVER attaches one user's outcome to another user's signal.
 *  - NEVER guesses on ambiguous matches (preserves as NEEDS_REVIEW with candidate details).
 *  - Idempotent reruns via deterministic reconciliation_key / event_dedup_key upserts.
 */

import crypto from 'crypto';
import { getPipSize } from './active-trade-monitor.js';

export type ReconciliationStatus =
  | 'WIN'
  | 'LOSS'
  | 'PARTIAL'
  | 'OPEN'
  | 'CANCELLED'
  | 'UNRESOLVED'
  | 'NEEDS_REVIEW';

export type OutcomeEventType =
  | 'SIGNAL_GENERATED'
  | 'TP_HIT'
  | 'SL_HIT'
  | 'TP1_HIT'
  | 'TP2_HIT'
  | 'TP3_HIT'
  | 'PARTIAL_CLOSE'
  | 'BREAKEVEN'
  | 'MANUAL_CLOSE'
  | 'BROKER_CLOSE'
  | 'EMERGENCY_CLOSE'
  | 'CANCELLED'
  | 'RECONCILIATION_ALERT';

export type MatchMethod =
  | 'EXACT_ID'
  | 'COMPOSITE_MATCH'
  | 'ACTIVE_WATCHER'
  | 'NONE'
  | 'AMBIGUOUS';

export interface SourceReference {
  sourceTable: string;
  recordId: string;
  timestamp: string | null;
  role: 'SIGNAL' | 'OUTCOME' | 'CONTEXT';
}

export interface TableSchemaAudit {
  table: string;
  exists: boolean;
  rowCount: number;
  columns: string[];
  error?: string;
}

export interface DiscoveredSignal {
  discoveryKey: string;
  sourceTable: string;
  recordId: string;
  userId: string | null;
  watcherId: string | null;
  tradeId: string | null;
  evaluationId: string | null;
  signalMessageId: string | null;
  brokerOrderId: string | null;
  fingerprint: string | null;
  symbol: string;
  rawPair: string;
  timeframe: string;
  direction: 'BUY' | 'SELL' | null;
  entryPrice: number | null;
  stopLoss: number | null;
  takeProfit: number | null;
  tp1: number | null;
  tp2: number | null;
  tp3: number | null;
  lotSize: number | null;
  riskAmount: number | null;
  expectedRr: number | null;
  confidence: number | null;
  strategyMode: string | null;
  timestamp: string;
  isExplicitOpenWatcher?: boolean;
  sourceRefs: SourceReference[];
  rawRecord: Record<string, any>;
}

export interface DiscoveredOutcome {
  discoveryKey: string;
  sourceTable: string;
  recordId: string;
  userId: string | null;
  watcherId: string | null;
  tradeId: string | null;
  evaluationId: string | null;
  signalMessageId: string | null;
  brokerOrderId: string | null;
  symbol: string;
  rawPair: string;
  timeframe: string | null;
  direction: 'BUY' | 'SELL' | null;
  eventType: OutcomeEventType;
  impliedOutcome: 'WIN' | 'LOSS' | 'PARTIAL' | 'CANCELLED' | 'BREAKEVEN' | 'UNKNOWN';
  entryPrice: number | null;
  stopLoss: number | null;
  takeProfit: number | null;
  exitPrice: number | null;
  pips: number | null;
  realizedR: number | null;
  grossPnl: number | null;
  netPnl: number | null;
  timestamp: string;
  notes: string | null;
  rawRecord: Record<string, any>;
}

export interface AmbiguityCandidate {
  recordId: string;
  sourceTable: string;
  symbol: string;
  direction: string | null;
  timestamp: string;
  entryPrice: number | null;
  exitPrice: number | null;
  eventType?: string;
  score: number;
  reason: string;
}

export interface ReconciledTradeRecord {
  id: string;
  reconciliationKey: string;
  userId: string | null;
  watcherId: string | null;
  tradeId: string | null;
  symbol: string;
  timeframe: string;
  direction: 'BUY' | 'SELL' | 'UNKNOWN';
  entryTimestamp: string;
  exitTimestamp: string | null;
  entryPrice: number | null;
  exitPrice: number | null;
  stopLoss: number | null;
  takeProfit: number | null;
  lotSize: number | null;
  riskAmount: number | null;
  riskRewardRatio: number | null;
  grossPnl: number | null;
  netPnl: number | null;
  pips: number | null;
  realizedR: number | null;
  reconciliationStatus: ReconciliationStatus;
  outcomeDetail: string;
  matchMethod: MatchMethod;
  matchConfidence: number;
  primarySignalSource: string;
  primarySignalRecordId: string;
  primaryOutcomeSource: string | null;
  primaryOutcomeRecordId: string | null;
  signalReferences: SourceReference[];
  outcomeReferences: SourceReference[];
  ambiguityDetails: {
    reason: string;
    candidates: AmbiguityCandidate[];
  } | null;
  rawSignalSnapshot: Record<string, any>;
  rawOutcomeSnapshot: Record<string, any> | null;
  events: ReconciledTradeEventRecord[];
}

export interface ReconciledTradeEventRecord {
  id: string;
  backtestTradeId: string;
  userId: string | null;
  watcherId: string | null;
  tradeId: string | null;
  eventType: OutcomeEventType;
  eventTimestamp: string;
  price: number | null;
  pips: number | null;
  realizedR: number | null;
  netPnl: number | null;
  sourceTable: string;
  sourceRecordId: string;
  eventDedupKey: string;
  rawPayload: Record<string, any>;
}

export interface UnmatchedOutcomeReportItem {
  sourceTable: string;
  recordId: string;
  userId: string | null;
  watcherId: string | null;
  tradeId: string | null;
  symbol: string;
  direction: string | null;
  eventType: OutcomeEventType;
  impliedOutcome: string;
  entryPrice: number | null;
  exitPrice: number | null;
  timestamp: string;
  reason: string;
}

export interface UnrecoverableGapReportItem {
  code: string;
  title: string;
  description: string;
  affectedTables: string[];
  recoverableFromCurrentDb: boolean;
  detectedCount?: number;
}

export interface HistoricalReconciliationReport {
  runId: string;
  runMode: 'RECONCILIATION' | 'DRY_RUN';
  startedAt: string;
  completedAt: string;
  persistenceStatus: {
    persisted: boolean;
    schemaReady: boolean;
    tablesMissing: string[];
    error?: string;
  };
  sourceTablesAudit: TableSchemaAudit[];
  summary: {
    discoveredSignalsCount: number;
    rawSignalRowsCount: number;
    discoveredOutcomesCount: number;
    matchedTradesCount: number;
    unmatchedOutcomesCount: number;
    ambiguousMatchesCount: number;
    unresolvedTradesCount: number;
    openTradesCount: number;
    cancelledTradesCount: number;
    partialTradesCount: number;
    winCount: number;
    lossCount: number;
  };
  perUserBreakdown: Array<{
    userId: string;
    discoveredSignals: number;
    matchedTrades: number;
    wins: number;
    losses: number;
    partials: number;
    open: number;
    cancelled: number;
    unresolved: number;
    needsReview: number;
    unmatchedOutcomes: number;
  }>;
  discoveredSignals: ReconciledTradeRecord[];
  matchedTrades: ReconciledTradeRecord[];
  unmatchedOutcomes: UnmatchedOutcomeReportItem[];
  ambiguousMatches: ReconciledTradeRecord[];
  unresolvedTrades: ReconciledTradeRecord[];
  unrecoverableGaps: UnrecoverableGapReportItem[];
}

export interface RunHistoricalReconciliationOptions {
  supabase: any;
  triggeredByUserId?: string | null;
  triggeredByEmail?: string | null;
  dryRun?: boolean;
  userIdFilter?: string | null;
  maxRowsPerTable?: number;
}

// ============================================================================
// Normalization & Parsing Helpers
// ============================================================================

export function normalizeSymbol(raw: unknown): string {
  if (!raw || typeof raw !== 'string') return 'UNKNOWN';
  const cleaned = raw.toUpperCase().replace(/[^A-Z0-9]/g, '').trim();
  if (!cleaned) return 'UNKNOWN';
  if (cleaned === 'GOLD') return 'XAUUSD';
  if (cleaned === 'SILVER') return 'XAGUSD';
  return cleaned;
}

export function normalizeDirection(raw: unknown): 'BUY' | 'SELL' | null {
  if (!raw || typeof raw !== 'string') return null;
  const upper = raw.toUpperCase().trim();
  if (upper === 'BUY' || upper === 'LONG' || upper === 'BULLISH') return 'BUY';
  if (upper === 'SELL' || upper === 'SHORT' || upper === 'BEARISH') return 'SELL';
  return null;
}

function toFiniteNumber(val: unknown): number | null {
  if (val === null || val === undefined || val === '') return null;
  if (typeof val === 'number') return Number.isFinite(val) ? val : null;
  const parsed = parseFloat(String(val).replace(/,/g, '').trim());
  return Number.isFinite(parsed) ? parsed : null;
}

function toIsoTimestamp(val: unknown, fallback?: string): string {
  if (val) {
    const ms = new Date(String(val)).getTime();
    if (!Number.isNaN(ms)) return new Date(ms).toISOString();
  }
  return fallback || new Date(0).toISOString();
}

function toMs(iso: string | null | undefined): number {
  if (!iso) return 0;
  const ms = new Date(iso).getTime();
  return Number.isNaN(ms) ? 0 : ms;
}

function isMissingTableError(err: any): boolean {
  if (!err) return false;
  const code = String(err.code || '');
  const msg = String(err.message || '').toLowerCase();
  return (
    code === '42P01' ||
    code === 'PGRST205' ||
    msg.includes('does not exist') ||
    msg.includes('could not find the table') ||
    msg.includes('schema cache')
  );
}

function safeJsonParse(raw: unknown): any {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function computePipDistance(symbol: string, a: number | null, b: number | null): number | null {
  if (a === null || b === null || !Number.isFinite(a) || !Number.isFinite(b)) return null;
  const pipSize = getPipSize(symbol);
  if (pipSize <= 0) return null;
  return Math.abs(a - b) / pipSize;
}

function computeRelativeDiff(a: number | null, b: number | null): number | null {
  if (a === null || b === null || a === 0) return null;
  return Math.abs(a - b) / Math.abs(a);
}

function isPriceClose(symbol: string, a: number | null, b: number | null, maxPips: number, maxRel = 0.0025): boolean {
  if (a === null || b === null) return false;
  const pips = computePipDistance(symbol, a, b);
  if (pips !== null && pips <= maxPips) return true;
  const rel = computeRelativeDiff(a, b);
  return rel !== null && rel <= maxRel;
}

function sha256Hex(input: string): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

function deterministicUuidFromSeed(seed: string): string {
  const hex = sha256Hex(seed);
  // Format as RFC 4122 v4-shaped UUID so both UUID and TEXT columns accept it cleanly
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    '4' + hex.slice(13, 16),
    '8' + hex.slice(17, 20),
    hex.slice(20, 32)
  ].join('-');
}

// ============================================================================
// Telegram Message Parsers (Signal & Closure Notifications)
// ============================================================================

export interface ParsedTelegramNotification {
  kind: 'SIGNAL' | 'OUTCOME' | 'IGNORED';
  symbol: string;
  rawPair: string;
  direction: 'BUY' | 'SELL' | null;
  tradeId: string | null;
  entryPrice: number | null;
  stopLoss: number | null;
  takeProfit: number | null;
  tp1: number | null;
  tp2: number | null;
  tp3: number | null;
  exitPrice: number | null;
  pips: number | null;
  realizedR: number | null;
  confidence: number | null;
  eventType?: OutcomeEventType;
  impliedOutcome?: 'WIN' | 'LOSS' | 'PARTIAL' | 'CANCELLED' | 'BREAKEVEN' | 'UNKNOWN';
}

export function parseTelegramNotificationMessage(message: unknown): ParsedTelegramNotification {
  const empty: ParsedTelegramNotification = {
    kind: 'IGNORED',
    symbol: 'UNKNOWN',
    rawPair: 'UNKNOWN',
    direction: null,
    tradeId: null,
    entryPrice: null,
    stopLoss: null,
    takeProfit: null,
    tp1: null,
    tp2: null,
    tp3: null,
    exitPrice: null,
    pips: null,
    realizedR: null,
    confidence: null
  };

  if (typeof message !== 'string' || !message.trim()) return empty;
  const text = message;
  const upper = text.toUpperCase();

  const tradeIdMatch = text.match(/(?:Trade\s*ID|trade_id)\s*[:#—\-=]\s*([A-Za-z0-9_-]{4,})/i);
  const tradeId = tradeIdMatch?.[1] || null;

  const entryMatch = text.match(/ENTRY\s*[—:-]\s*([0-9]+(?:\.[0-9]+)?)/i);
  const entryZoneMatch = text.match(/ENTRY\s*ZONE\s*[—:-]\s*([0-9]+(?:\.[0-9]+)?)\s*[–\-]\s*([0-9]+(?:\.[0-9]+)?)/i);
  const entryPrice = entryMatch
    ? toFiniteNumber(entryMatch[1])
    : entryZoneMatch
      ? ((Number(entryZoneMatch[1]) + Number(entryZoneMatch[2])) / 2)
      : null;

  const slMatch = text.match(/SL\s*[—:-]\s*([0-9]+(?:\.[0-9]+)?)/i);
  const stopLoss = slMatch ? toFiniteNumber(slMatch[1]) : null;

  const tp1Match = text.match(/TP1\s*[—:-]\s*([0-9]+(?:\.[0-9]+)?)/i);
  const tp2Match = text.match(/TP2\s*[—:-]\s*([0-9]+(?:\.[0-9]+)?)/i);
  const tp3Match = text.match(/TP3\s*[—:-]\s*([0-9]+(?:\.[0-9]+)?)/i);
  const tpGenericMatch = text.match(/(?:TP|TAKE\s*PROFIT)\s*[—:-]\s*([0-9]+(?:\.[0-9]+)?)/i);

  const tp1 = tp1Match ? toFiniteNumber(tp1Match[1]) : null;
  const tp2 = tp2Match ? toFiniteNumber(tp2Match[1]) : null;
  const tp3 = tp3Match ? toFiniteNumber(tp3Match[1]) : null;
  const takeProfit = tp2 ?? tp1 ?? (tpGenericMatch ? toFiniteNumber(tpGenericMatch[1]) : null);

  const exitMatch = text.match(/EXIT\s*[—:-]\s*([0-9]+(?:\.[0-9]+)?)/i);
  const exitPrice = exitMatch ? toFiniteNumber(exitMatch[1]) : null;

  const pipsMatch = text.match(/([+-]?[0-9]+(?:\.[0-9]+)?)\s*pips/i);
  const pips = pipsMatch ? toFiniteNumber(pipsMatch[1]) : null;

  const rMatch = text.match(/\(([+-]?[0-9]+(?:\.[0-9]+)?)R\)/i) || text.match(/([+-][0-9]+(?:\.[0-9]+)?)R\b/i);
  const realizedR = rMatch ? toFiniteNumber(rMatch[1]) : null;

  const confMatch = text.match(/Confidence\s*[—:-]\s*([0-9]+(?:\.[0-9]+)?)%/i);
  const confidence = confMatch ? toFiniteNumber(confMatch[1]) : null;

  // Outcome patterns
  const isTpHit =
    upper.includes('TAKE PROFIT HIT') ||
    upper.includes('HIT TAKE PROFIT') ||
    upper.includes('TARGET REACHED');
  const isSlHit =
    upper.includes('STOP LOSS HIT') ||
    upper.includes('HIT STOP LOSS');
  const isTp1Hit = /\bTP\s*1\s*(HIT|REACHED|SMASHED)\b|\bHIT\s*TP\s*1\b|\bPARTIAL\s*(TP|PROFIT|CLOSE)\b/i.test(text);
  const isTp2Hit = /\bTP\s*2\s*(HIT|REACHED|SMASHED)\b|\bHIT\s*TP\s*2\b/i.test(text);
  const isTp3Hit = /\bTP\s*3\s*(HIT|REACHED|SMASHED)\b|\bHIT\s*TP\s*3\b/i.test(text);
  const isBreakeven = /\bBREAKEVEN\b|\bBREAK\s*EVEN\b|\bBE\s*HIT\b/i.test(text);
  const isBrokerClose = upper.includes('CLOSED AT BROKER') || upper.includes('BROKER RECONCILIATION');
  const isEmergencyClose = upper.includes('EMERGENCY CLOSE') || upper.includes('DAILY LOSS LOCK');
  const isManualClose = upper.includes('MANUAL CLOSE') || upper.includes('MANUALLY CLOSED');
  const isCancelled = /\b(CANCELLED|CANCELED|INVALIDATED|SETUP EXPIRED)\b/i.test(text);

  if (
    isTpHit ||
    isSlHit ||
    isTp1Hit ||
    isTp2Hit ||
    isTp3Hit ||
    isBreakeven ||
    isBrokerClose ||
    isEmergencyClose ||
    isManualClose ||
    isCancelled
  ) {
    // Extract pair & direction from outcome body, e.g. "🟢 XAUUSD BUY hit Take Profit", "USDCAD SELL setup invalidated", or "Trade for EURUSD was closed"
    const NON_SYMBOL_WORDS = new Set([
      'SETUP',
      'SIGNAL',
      'TRADE',
      'TRADES',
      'ORDER',
      'ORDERS',
      'ZONE',
      'ZONES',
      'ENTRY',
      'EXIT',
      'STOP',
      'LOSS',
      'TAKE',
      'PROFIT',
      'TARGET',
      'BEFORE',
      'AFTER',
      'HIT',
      'SMASHED',
      'REACHED',
      'CLOSED',
      'CLOSE',
      'OPEN',
      'CANCELLED',
      'CANCELED',
      'INVALIDATED',
      'EXPIRED',
      'MANUAL',
      'MANUALLY',
      'BROKER',
      'EMERGENCY',
      'BREAKEVEN',
      'EVEN',
      'PARTIAL',
      'DAILY',
      'LOCK',
      'WAS',
      'FOR',
      'NOW',
      'WITH',
      'FROM',
      'AT'
    ]);

    let rawPair = 'UNKNOWN';
    let direction: 'BUY' | 'SELL' | null = null;

    for (const match of text.matchAll(/\b([A-Z0-9]{4,12}(?:\/[A-Z0-9]{3,6})?)\s+(BUY|SELL|LONG|SHORT)\b/gi)) {
      const candidatePair = match[1].toUpperCase();
      if (!NON_SYMBOL_WORDS.has(candidatePair)) {
        rawPair = candidatePair;
        direction = normalizeDirection(match[2]);
        break;
      }
    }

    if (rawPair === 'UNKNOWN') {
      for (const match of text.matchAll(/\b(BUY|SELL|LONG|SHORT)\s+([A-Z0-9]{4,12}(?:\/[A-Z0-9]{3,6})?)\b/gi)) {
        const candidatePair = match[2].toUpperCase();
        direction = direction ?? normalizeDirection(match[1]);
        if (!NON_SYMBOL_WORDS.has(candidatePair)) {
          rawPair = candidatePair;
          break;
        }
      }
    }

    if (rawPair === 'UNKNOWN') {
      const fallbackPairMatch = text.match(/\b(?:Trade\s+for|Pair\s*[—:-]?)\s+([A-Z0-9]{4,12}(?:\/[A-Z0-9]{3,6})?)\b/i);
      if (fallbackPairMatch && !NON_SYMBOL_WORDS.has(fallbackPairMatch[1].toUpperCase())) {
        rawPair = fallbackPairMatch[1].toUpperCase();
      }
    }

    let eventType: OutcomeEventType = 'MANUAL_CLOSE';
    let impliedOutcome: ParsedTelegramNotification['impliedOutcome'] = 'UNKNOWN';

    if (isSlHit) {
      eventType = 'SL_HIT';
      impliedOutcome = 'LOSS';
    } else if (isTp3Hit) {
      eventType = 'TP3_HIT';
      impliedOutcome = 'WIN';
    } else if (isTp2Hit) {
      eventType = 'TP2_HIT';
      impliedOutcome = 'WIN';
    } else if (isTp1Hit) {
      eventType = 'TP1_HIT';
      impliedOutcome = 'PARTIAL';
    } else if (isTpHit) {
      eventType = 'TP_HIT';
      impliedOutcome = 'WIN';
    } else if (isCancelled) {
      eventType = 'CANCELLED';
      impliedOutcome = 'CANCELLED';
    } else if (isBreakeven) {
      eventType = 'BREAKEVEN';
      impliedOutcome = 'BREAKEVEN';
    } else if (isEmergencyClose) {
      eventType = 'EMERGENCY_CLOSE';
      impliedOutcome = realizedR !== null ? (realizedR > 0 ? 'WIN' : realizedR < 0 ? 'LOSS' : 'BREAKEVEN') : 'LOSS';
    } else if (isBrokerClose) {
      eventType = 'BROKER_CLOSE';
      impliedOutcome =
        text.match(/OUTCOME\s*[—:-]\s*WIN/i) || (realizedR !== null && realizedR > 0)
          ? 'WIN'
          : text.match(/OUTCOME\s*[—:-]\s*LOSS/i) || (realizedR !== null && realizedR < 0)
            ? 'LOSS'
            : 'UNKNOWN';
    } else if (isManualClose) {
      eventType = 'MANUAL_CLOSE';
      impliedOutcome =
        text.match(/OUTCOME\s*[—:-]\s*WIN/i) || (realizedR !== null && realizedR > 0.05) || (pips !== null && pips > 0)
          ? 'WIN'
          : text.match(/OUTCOME\s*[—:-]\s*LOSS/i) || (realizedR !== null && realizedR < -0.05) || (pips !== null && pips < 0)
            ? 'LOSS'
            : text.match(/OUTCOME\s*[—:-]\s*BREAKEVEN/i)
              ? 'BREAKEVEN'
              : 'UNKNOWN';
    }

    return {
      kind: 'OUTCOME',
      symbol: normalizeSymbol(rawPair),
      rawPair,
      direction,
      tradeId,
      entryPrice,
      stopLoss,
      takeProfit,
      tp1,
      tp2,
      tp3,
      exitPrice,
      pips,
      realizedR,
      confidence,
      eventType,
      impliedOutcome
    };
  }

  // Signal alert pattern: "🟢 BUY XAUUSD NOW 🚨" or "🔴 SELL EURUSD NOW 🚨"
  const signalMatch = text.match(/\b(BUY|SELL)\s+([A-Z0-9]{4,12}(?:\/[A-Z0-9]{3,6})?)\s+NOW\b/i);
  if (signalMatch) {
    const direction = normalizeDirection(signalMatch[1]);
    const rawPair = signalMatch[2];
    return {
      kind: 'SIGNAL',
      symbol: normalizeSymbol(rawPair),
      rawPair,
      direction,
      tradeId,
      entryPrice,
      stopLoss,
      takeProfit: tp1 ?? takeProfit,
      tp1,
      tp2,
      tp3,
      exitPrice: null,
      pips: null,
      realizedR: null,
      confidence
    };
  }

  return empty;
}

// ============================================================================
// Safe Read-Only Table Probe & Fetch
// ============================================================================

async function probeAndFetchTable(
  supabase: any,
  table: string,
  maxRows = 25000
): Promise<{ audit: TableSchemaAudit; rows: any[] }> {
  if (!supabase || typeof supabase.from !== 'function') {
    return {
      audit: { table, exists: false, rowCount: 0, columns: [], error: 'Supabase client unavailable' },
      rows: []
    };
  }

  const pageSize = 1000;
  const allRows: any[] = [];
  let offset = 0;

  try {
    while (offset < maxRows) {
      const { data, error, count } = await supabase
        .from(table)
        .select('*', { count: offset === 0 ? 'exact' : undefined })
        .range(offset, offset + pageSize - 1);

      if (error) {
        if (isMissingTableError(error)) {
          return {
            audit: { table, exists: false, rowCount: 0, columns: [], error: error.message },
            rows: []
          };
        }
        return {
          audit: { table, exists: true, rowCount: allRows.length, columns: [], error: error.message },
          rows: allRows
        };
      }

      const batch = Array.isArray(data) ? data : [];
      allRows.push(...batch);

      if (batch.length < pageSize || (typeof count === 'number' && allRows.length >= count)) {
        const columns = allRows.length > 0 ? Object.keys(allRows[0]) : [];
        return {
          audit: {
            table,
            exists: true,
            rowCount: typeof count === 'number' ? count : allRows.length,
            columns
          },
          rows: allRows
        };
      }
      offset += pageSize;
    }

    const columns = allRows.length > 0 ? Object.keys(allRows[0]) : [];
    return {
      audit: { table, exists: true, rowCount: allRows.length, columns },
      rows: allRows
    };
  } catch (err: any) {
    return {
      audit: {
        table,
        exists: false,
        rowCount: 0,
        columns: [],
        error: err?.message || String(err)
      },
      rows: []
    };
  }
}

// ============================================================================
// Discovery Collectors
// ============================================================================

function inferDirectionFromPrices(
  entryPrice: number | null,
  stopLoss: number | null,
  takeProfit: number | null,
  exitPrice: number | null,
  outcome: string | null
): 'BUY' | 'SELL' | null {
  if (entryPrice !== null && stopLoss !== null && stopLoss !== entryPrice) {
    return stopLoss < entryPrice ? 'BUY' : 'SELL';
  }
  if (entryPrice !== null && takeProfit !== null && takeProfit !== entryPrice) {
    return takeProfit > entryPrice ? 'BUY' : 'SELL';
  }
  if (entryPrice !== null && exitPrice !== null && exitPrice !== entryPrice && outcome) {
    const upper = outcome.toUpperCase();
    if (upper.includes('WIN')) return exitPrice > entryPrice ? 'BUY' : 'SELL';
    if (upper.includes('LOSS')) return exitPrice < entryPrice ? 'BUY' : 'SELL';
  }
  return null;
}

export function discoverSignalsAndOutcomesFromSnapshot(input: {
  watchers: any[];
  watcherEvaluations: any[];
  signalFingerprints: any[];
  signals: any[];
  tradeLearning: any[];
  executionLogs: any[];
  notificationHistory: any[];
  notificationLogs: any[];
  reconciliationAlerts: any[];
  profiles: any[];
  telegramConnections: any[];
  userIdFilter?: string | null;
}): {
  rawSignals: DiscoveredSignal[];
  rawOutcomes: DiscoveredOutcome[];
  unattributedNotificationSignals: number;
  unattributedNotificationOutcomes: number;
} {
  const userIdFilter = input.userIdFilter ? String(input.userIdFilter).trim() : null;

  // Lookup maps for deterministic user attribution
  const watcherUserMap = new Map<string, string>();
  const watcherPairMap = new Map<string, string>();
  const watcherTfMap = new Map<string, string>();
  for (const w of input.watchers || []) {
    if (w?.id && w?.user_id) {
      watcherUserMap.set(String(w.id), String(w.user_id));
    }
    if (w?.id && (w?.selected_pair || w?.pair)) {
      watcherPairMap.set(String(w.id), normalizeSymbol(w.selected_pair || w.pair));
    }
    if (w?.id && (w?.selected_timeframe || w?.timeframe)) {
      watcherTfMap.set(String(w.id), String(w.selected_timeframe || w.timeframe));
    }
  }

  // Unique email -> userId and telegram -> userId maps (ambiguous values map to null)
  const emailToUserIds = new Map<string, Set<string>>();
  for (const p of input.profiles || []) {
    if (p?.id && p?.email) {
      const key = String(p.email).toLowerCase().trim();
      if (!emailToUserIds.has(key)) emailToUserIds.set(key, new Set());
      emailToUserIds.get(key)!.add(String(p.id));
    }
  }
  const tgHandleToUserIds = new Map<string, Set<string>>();
  const tgChatToUserIds = new Map<string, Set<string>>();
  for (const tc of input.telegramConnections || []) {
    if (tc?.user_id && tc?.telegram_username) {
      const key = String(tc.telegram_username).toLowerCase().replace(/^@/, '').trim();
      if (!tgHandleToUserIds.has(key)) tgHandleToUserIds.set(key, new Set());
      tgHandleToUserIds.get(key)!.add(String(tc.user_id));
    }
    if (tc?.user_id && tc?.telegram_chat_id) {
      const key = String(tc.telegram_chat_id).trim();
      if (!tgChatToUserIds.has(key)) tgChatToUserIds.set(key, new Set());
      tgChatToUserIds.get(key)!.add(String(tc.user_id));
    }
  }

  const resolveRecipientUserId = (row: any): string | null => {
    if (row?.user_id) return String(row.user_id);
    if (row?.watcher_id && watcherUserMap.has(String(row.watcher_id))) {
      return watcherUserMap.get(String(row.watcher_id))!;
    }
    const recipient = typeof row?.recipient === 'string' ? row.recipient.trim() : '';
    if (!recipient || recipient.toUpperCase() === 'ALL_USERS' || recipient.toUpperCase() === 'BROADCAST') {
      return null;
    }
    // Direct UUID match against known profiles
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(recipient)) {
      return recipient;
    }
    const emailSet = emailToUserIds.get(recipient.toLowerCase());
    if (emailSet && emailSet.size === 1) {
      return Array.from(emailSet)[0];
    }
    const handleSet = tgHandleToUserIds.get(recipient.toLowerCase().replace(/^@/, ''));
    if (handleSet && handleSet.size === 1) {
      return Array.from(handleSet)[0];
    }
    const chatSet = tgChatToUserIds.get(recipient);
    if (chatSet && chatSet.size === 1) {
      return Array.from(chatSet)[0];
    }
    return null;
  };

  const rawSignals: DiscoveredSignal[] = [];
  const rawOutcomes: DiscoveredOutcome[] = [];
  let unattributedNotificationSignals = 0;
  let unattributedNotificationOutcomes = 0;

  // 1. Collect from watchers (active trades & last_signal_data snapshots)
  for (const w of input.watchers || []) {
    if (!w?.id) continue;
    const uid = w.user_id ? String(w.user_id) : null;
    if (userIdFilter && uid !== userIdFilter) continue;

    const lsd = safeJsonParse(w.last_signal_data) || {};
    const statusUpper = String(w.trade_status || '').toUpperCase().trim();
    const isExplicitOpen = statusUpper === 'ACTIVE';
    const rawPair = w.selected_pair || w.pair || lsd.pair || 'UNKNOWN';
    const symbol = normalizeSymbol(rawPair);
    const direction = normalizeDirection(w.direction || lsd.direction);
    const entryPrice = toFiniteNumber(w.entry_price ?? lsd.entryPrice ?? lsd.entry_price);
    const stopLoss = toFiniteNumber(w.stop_loss ?? lsd.stopLoss ?? lsd.stop_loss);
    const takeProfit = toFiniteNumber(w.take_profit ?? lsd.takeProfit ?? lsd.take_profit ?? lsd.tp1);
    const tradeId = w.active_trade_id || lsd.trade_id || lsd.tradeId || null;

    if ((isExplicitOpen || Object.keys(lsd).length > 0) && direction && entryPrice !== null && symbol !== 'UNKNOWN') {
      const ts = toIsoTimestamp(w.opened_at || lsd.timestamp || w.updated_at || w.created_at);
      const recordId = String(w.id);
      rawSignals.push({
        discoveryKey: `watchers:${recordId}:${tradeId || ts}`,
        sourceTable: 'watchers',
        recordId,
        userId: uid,
        watcherId: String(w.id),
        tradeId: tradeId ? String(tradeId) : null,
        evaluationId: null,
        signalMessageId: w.signal_message_id ? String(w.signal_message_id) : null,
        brokerOrderId: null,
        fingerprint: null,
        symbol,
        rawPair: String(rawPair),
        timeframe: String(w.selected_timeframe || lsd.timeframe || 'H1'),
        direction,
        entryPrice,
        stopLoss,
        takeProfit,
        tp1: toFiniteNumber(lsd.tp1) ?? takeProfit,
        tp2: toFiniteNumber(lsd.tp2),
        tp3: toFiniteNumber(lsd.tp3),
        lotSize: toFiniteNumber(w.lot_size ?? lsd.lotSize),
        riskAmount: toFiniteNumber(w.expected_loss ?? w.risk_amount ?? lsd.expectedLoss ?? lsd.riskAmount),
        expectedRr: toFiniteNumber(
          typeof lsd.riskRewardRatio === 'string'
            ? lsd.riskRewardRatio.replace('1:', '')
            : lsd.riskRewardRatio
        ),
        confidence: toFiniteNumber(lsd.confidenceScore),
        strategyMode: w.strategy_mode ? String(w.strategy_mode) : null,
        timestamp: ts,
        isExplicitOpenWatcher: isExplicitOpen,
        sourceRefs: [{ sourceTable: 'watchers', recordId, timestamp: ts, role: 'SIGNAL' }],
        rawRecord: w
      });
    }
  }

  // 2. Collect from watcher_evaluations
  for (const ev of input.watcherEvaluations || []) {
    if (!ev?.id) continue;
    const uid = ev.user_id ? String(ev.user_id) : (ev.watcher_id ? (watcherUserMap.get(String(ev.watcher_id)) ?? null) : null);
    if (userIdFilter && uid !== userIdFilter) continue;

    const snapshot = safeJsonParse(ev.decision_snapshot) || {};
    const attribution = snapshot.attribution || {};
    const geminiParsed = safeJsonParse(ev.gemini_result) || {};

    const direction = normalizeDirection(
      attribution.direction ||
      snapshot.direction ||
      snapshot.signal ||
      geminiParsed.direction
    );
    const rawPair = ev.pair || attribution.pair || (ev.watcher_id ? watcherPairMap.get(String(ev.watcher_id)) : null) || 'UNKNOWN';
    const symbol = normalizeSymbol(rawPair);
    const finalDecision = String(attribution.finalDecision || '').toUpperCase();
    const tradeReason = String(ev.trade_reason || '');
    const isSignalSent =
      ev.trade_sent === true ||
      finalDecision === 'EXECUTE' ||
      /alert sent|signal registered|trade alert sent/i.test(tradeReason);

    const entryPrice = toFiniteNumber(attribution.entryPrice ?? geminiParsed.entryPrice ?? snapshot.entryPrice);
    const stopLoss = toFiniteNumber(attribution.stopLoss ?? geminiParsed.stopLoss ?? snapshot.stopLoss);
    const takeProfit = toFiniteNumber(attribution.takeProfit ?? geminiParsed.takeProfit ?? geminiParsed.tp1 ?? snapshot.takeProfit);
    const tradeId = attribution.tradeId || snapshot.tradeId || snapshot.trade_id || null;
    const ts = toIsoTimestamp(attribution.generatedAt || ev.created_at);

    if (isSignalSent && direction && symbol !== 'UNKNOWN') {
      const recordId = String(ev.id);
      rawSignals.push({
        discoveryKey: `watcher_evaluations:${recordId}`,
        sourceTable: 'watcher_evaluations',
        recordId,
        userId: uid,
        watcherId: ev.watcher_id ? String(ev.watcher_id) : null,
        tradeId: tradeId ? String(tradeId) : null,
        evaluationId: recordId,
        signalMessageId: null,
        brokerOrderId: null,
        fingerprint: null,
        symbol,
        rawPair: String(rawPair),
        timeframe: String(ev.timeframe || attribution.timeframe || 'H1'),
        direction,
        entryPrice,
        stopLoss,
        takeProfit,
        tp1: toFiniteNumber(geminiParsed.tp1) ?? takeProfit,
        tp2: toFiniteNumber(geminiParsed.tp2),
        tp3: toFiniteNumber(geminiParsed.tp3),
        lotSize: toFiniteNumber(attribution.positionSize),
        riskAmount: toFiniteNumber(attribution.riskAmount ?? snapshot.accountContext?.riskBudgetDollar),
        expectedRr: toFiniteNumber(attribution.expectedRR),
        confidence: toFiniteNumber(attribution.confidence ?? ev.decision_score),
        strategyMode: ev.strategy_mode ? String(ev.strategy_mode) : null,
        timestamp: ts,
        sourceRefs: [{ sourceTable: 'watcher_evaluations', recordId, timestamp: ts, role: 'SIGNAL' }],
        rawRecord: ev
      });
    }

    // Check if evaluation also recorded a cancellation or post-mortem outcome
    if (
      /cancelled|canceled|zone invalidated|setup expired/i.test(tradeReason) &&
      symbol !== 'UNKNOWN' &&
      direction
    ) {
      rawOutcomes.push({
        discoveryKey: `watcher_evaluations_outcome:${ev.id}`,
        sourceTable: 'watcher_evaluations',
        recordId: String(ev.id),
        userId: uid,
        watcherId: ev.watcher_id ? String(ev.watcher_id) : null,
        tradeId: tradeId ? String(tradeId) : null,
        evaluationId: String(ev.id),
        signalMessageId: null,
        brokerOrderId: null,
        symbol,
        rawPair: String(rawPair),
        timeframe: ev.timeframe ? String(ev.timeframe) : null,
        direction,
        eventType: 'CANCELLED',
        impliedOutcome: 'CANCELLED',
        entryPrice,
        stopLoss,
        takeProfit,
        exitPrice: null,
        pips: null,
        realizedR: null,
        grossPnl: null,
        netPnl: null,
        timestamp: ts,
        notes: tradeReason,
        rawRecord: ev
      });
    }
  }

  // 3. Collect from signal_fingerprints
  for (const fp of input.signalFingerprints || []) {
    if (!fp?.id) continue;
    const wid = fp.watcher_id ? String(fp.watcher_id) : null;
    const uid = wid ? (watcherUserMap.get(wid) ?? null) : null;
    if (userIdFilter && uid !== userIdFilter) continue;

    const rawPair = fp.pair || 'UNKNOWN';
    const symbol = normalizeSymbol(rawPair);
    const direction = normalizeDirection(fp.direction);
    if (symbol === 'UNKNOWN' || !direction) continue;

    const ts = toIsoTimestamp(fp.created_at);
    const recordId = String(fp.id);
    rawSignals.push({
      discoveryKey: `signal_fingerprints:${recordId}`,
      sourceTable: 'signal_fingerprints',
      recordId,
      userId: uid,
      watcherId: wid,
      tradeId: null,
      evaluationId: null,
      signalMessageId: null,
      brokerOrderId: null,
      fingerprint: fp.fingerprint ? String(fp.fingerprint) : null,
      symbol,
      rawPair: String(rawPair),
      timeframe: wid ? (watcherTfMap.get(wid) || 'H1') : 'H1',
      direction,
      entryPrice: toFiniteNumber(fp.entry_price),
      stopLoss: toFiniteNumber(fp.stop_loss),
      takeProfit: toFiniteNumber(fp.take_profit),
      tp1: toFiniteNumber(fp.take_profit),
      tp2: null,
      tp3: null,
      lotSize: null,
      riskAmount: null,
      expectedRr: null,
      confidence: null,
      strategyMode: null,
      timestamp: ts,
      sourceRefs: [{ sourceTable: 'signal_fingerprints', recordId, timestamp: ts, role: 'SIGNAL' }],
      rawRecord: fp
    });
  }

  // 4. Collect from legacy signals table
  for (const sig of input.signals || []) {
    if (!sig?.id) continue;
    const uid = sig.user_id ? String(sig.user_id) : null;
    if (userIdFilter && uid !== userIdFilter) continue;

    const rawPair = sig.pair || sig.symbol || 'UNKNOWN';
    const symbol = normalizeSymbol(rawPair);
    const direction = normalizeDirection(sig.direction || sig.signal_type);
    if (symbol === 'UNKNOWN' || !direction) continue;

    const ts = toIsoTimestamp(sig.timestamp || sig.created_at);
    const recordId = String(sig.id);
    rawSignals.push({
      discoveryKey: `signals:${recordId}`,
      sourceTable: 'signals',
      recordId,
      userId: uid,
      watcherId: sig.watcher_id ? String(sig.watcher_id) : null,
      tradeId: sig.trade_id ? String(sig.trade_id) : null,
      evaluationId: sig.evaluation_id ? String(sig.evaluation_id) : null,
      signalMessageId: sig.signal_message_id ? String(sig.signal_message_id) : null,
      brokerOrderId: null,
      fingerprint: null,
      symbol,
      rawPair: String(rawPair),
      timeframe: String(sig.timeframe || 'H1'),
      direction,
      entryPrice: toFiniteNumber(sig.entry_price),
      stopLoss: toFiniteNumber(sig.stop_loss),
      takeProfit: toFiniteNumber(sig.take_profit),
      tp1: toFiniteNumber(sig.take_profit),
      tp2: null,
      tp3: null,
      lotSize: null,
      riskAmount: null,
      expectedRr: null,
      confidence: toFiniteNumber(sig.confidence),
      strategyMode: null,
      timestamp: ts,
      sourceRefs: [{ sourceTable: 'signals', recordId, timestamp: ts, role: 'SIGNAL' }],
      rawRecord: sig
    });
  }

  // 5. Collect from execution_logs (both signal generation traces & TP/SL closure traces)
  for (const logRow of input.executionLogs || []) {
    if (!logRow?.id) continue;
    const wid = logRow.watcher_id ? String(logRow.watcher_id) : null;
    const uid = logRow.user_id ? String(logRow.user_id) : (wid ? (watcherUserMap.get(wid) ?? null) : null);
    if (userIdFilter && uid !== userIdFilter) continue;

    const rawPair = logRow.pair || logRow.symbol || (wid ? watcherPairMap.get(wid) : null) || 'UNKNOWN';
    const symbol = normalizeSymbol(rawPair);
    const ts = toIsoTimestamp(logRow.run_time || logRow.created_at);
    const branch = String(logRow.branch || '').toUpperCase().trim();
    const result = String(logRow.result || '').toUpperCase().trim();
    const finalSig = normalizeDirection(logRow.final_signal);
    const logsArr = Array.isArray(safeJsonParse(logRow.logs)) ? safeJsonParse(logRow.logs) : [];
    const logsText = logsArr.map((l: any) => String(l?.message || '')).join('\n');
    const combinedText = `${branch} ${result} ${logRow.error_message || ''} ${logsText}`;

    // Check closure branches first
    if (
      branch === 'ACTIVE_SL_HIT' ||
      result === 'SL_HIT' ||
      result === 'CLOSED SL' ||
      /stop loss hit|closed via sl/i.test(combinedText)
    ) {
      if (symbol !== 'UNKNOWN') {
        rawOutcomes.push({
          discoveryKey: `execution_logs_outcome:${logRow.id}`,
          sourceTable: 'execution_logs',
          recordId: String(logRow.id),
          userId: uid,
          watcherId: wid,
          tradeId: null,
          evaluationId: null,
          signalMessageId: null,
          brokerOrderId: null,
          symbol,
          rawPair: String(rawPair),
          timeframe: logRow.timeframe ? String(logRow.timeframe) : null,
          direction: null,
          eventType: 'SL_HIT',
          impliedOutcome: 'LOSS',
          entryPrice: null,
          stopLoss: null,
          takeProfit: null,
          exitPrice: null,
          pips: null,
          realizedR: -1.0,
          grossPnl: null,
          netPnl: null,
          timestamp: ts,
          notes: combinedText.slice(0, 500),
          rawRecord: logRow
        });
      }
    } else if (
      branch === 'ACTIVE_TP_HIT' ||
      result === 'TP_HIT' ||
      result === 'CLOSED TP' ||
      /take profit hit|target reached|closed via tp/i.test(combinedText)
    ) {
      if (symbol !== 'UNKNOWN') {
        rawOutcomes.push({
          discoveryKey: `execution_logs_outcome:${logRow.id}`,
          sourceTable: 'execution_logs',
          recordId: String(logRow.id),
          userId: uid,
          watcherId: wid,
          tradeId: null,
          evaluationId: null,
          signalMessageId: null,
          brokerOrderId: null,
          symbol,
          rawPair: String(rawPair),
          timeframe: logRow.timeframe ? String(logRow.timeframe) : null,
          direction: null,
          eventType: 'TP_HIT',
          impliedOutcome: 'WIN',
          entryPrice: null,
          stopLoss: null,
          takeProfit: null,
          exitPrice: null,
          pips: null,
          realizedR: null,
          grossPnl: null,
          netPnl: null,
          timestamp: ts,
          notes: combinedText.slice(0, 500),
          rawRecord: logRow
        });
      }
    } else if (
      finalSig &&
      (branch === 'SIGNAL_SENT' || branch === 'EXECUTE' || logsArr.some((l: any) => /telegram sent/i.test(String(l?.message || ''))))
    ) {
      if (symbol !== 'UNKNOWN') {
        rawSignals.push({
          discoveryKey: `execution_logs_signal:${logRow.id}`,
          sourceTable: 'execution_logs',
          recordId: String(logRow.id),
          userId: uid,
          watcherId: wid,
          tradeId: null,
          evaluationId: null,
          signalMessageId: null,
          brokerOrderId: null,
          fingerprint: null,
          symbol,
          rawPair: String(rawPair),
          timeframe: String(logRow.timeframe || 'H1'),
          direction: finalSig,
          entryPrice: null,
          stopLoss: null,
          takeProfit: null,
          tp1: null,
          tp2: null,
          tp3: null,
          lotSize: null,
          riskAmount: null,
          expectedRr: null,
          confidence: toFiniteNumber(logRow.decision_score),
          strategyMode: null,
          timestamp: ts,
          sourceRefs: [{ sourceTable: 'execution_logs', recordId: String(logRow.id), timestamp: ts, role: 'SIGNAL' }],
          rawRecord: logRow
        });
      }
    }
  }

  // 6. Collect from notification_history (Telegram signal & closure messages if logged)
  for (const nh of input.notificationHistory || []) {
    if (!nh?.id) continue;
    const uid = resolveRecipientUserId(nh);
    if (userIdFilter && uid !== userIdFilter) continue;

    const parsed = parseTelegramNotificationMessage(nh.message);
    if (parsed.kind === 'IGNORED' || parsed.symbol === 'UNKNOWN') continue;
    const ts = toIsoTimestamp(nh.sent_at || nh.created_at);
    const recordId = String(nh.id);

    if (parsed.kind === 'SIGNAL' && parsed.direction) {
      if (!uid) unattributedNotificationSignals++;
      rawSignals.push({
        discoveryKey: `notification_history_signal:${recordId}`,
        sourceTable: 'notification_history',
        recordId,
        userId: uid,
        watcherId: nh.watcher_id ? String(nh.watcher_id) : null,
        tradeId: parsed.tradeId,
        evaluationId: null,
        signalMessageId: null,
        brokerOrderId: null,
        fingerprint: null,
        symbol: parsed.symbol,
        rawPair: parsed.rawPair,
        timeframe: 'H1',
        direction: parsed.direction,
        entryPrice: parsed.entryPrice,
        stopLoss: parsed.stopLoss,
        takeProfit: parsed.takeProfit,
        tp1: parsed.tp1,
        tp2: parsed.tp2,
        tp3: parsed.tp3,
        lotSize: null,
        riskAmount: null,
        expectedRr: null,
        confidence: parsed.confidence,
        strategyMode: null,
        timestamp: ts,
        sourceRefs: [{ sourceTable: 'notification_history', recordId, timestamp: ts, role: 'SIGNAL' }],
        rawRecord: nh
      });
    } else if (parsed.kind === 'OUTCOME' && parsed.eventType) {
      if (!uid) unattributedNotificationOutcomes++;
      rawOutcomes.push({
        discoveryKey: `notification_history_outcome:${recordId}`,
        sourceTable: 'notification_history',
        recordId,
        userId: uid,
        watcherId: nh.watcher_id ? String(nh.watcher_id) : null,
        tradeId: parsed.tradeId,
        evaluationId: null,
        signalMessageId: null,
        brokerOrderId: null,
        symbol: parsed.symbol,
        rawPair: parsed.rawPair,
        timeframe: null,
        direction: parsed.direction,
        eventType: parsed.eventType,
        impliedOutcome: parsed.impliedOutcome || 'UNKNOWN',
        entryPrice: parsed.entryPrice,
        stopLoss: parsed.stopLoss,
        takeProfit: parsed.takeProfit,
        exitPrice: parsed.exitPrice,
        pips: parsed.pips,
        realizedR: parsed.realizedR,
        grossPnl: null,
        netPnl: null,
        timestamp: ts,
        notes: typeof nh.message === 'string' ? nh.message.slice(0, 500) : null,
        rawRecord: nh
      });
    }
  }

  // 7. Collect from trade_learning (authoritative closed-trade outcomes)
  for (const tl of input.tradeLearning || []) {
    if (!tl?.id) continue;
    const uid = tl.user_id ? String(tl.user_id) : (tl.watcher_id ? (watcherUserMap.get(String(tl.watcher_id)) ?? null) : null);
    if (userIdFilter && uid !== userIdFilter) continue;

    const snapshot = safeJsonParse(tl.decision_snapshot) || {};
    const attribution = snapshot.attribution || {};
    const rawPair = tl.pair || 'UNKNOWN';
    const symbol = normalizeSymbol(rawPair);
    if (symbol === 'UNKNOWN') continue;

    const entryPrice = toFiniteNumber(tl.actual_entry_price ?? tl.entry_price);
    const stopLoss = toFiniteNumber(tl.stop_loss);
    const takeProfit = toFiniteNumber(tl.take_profit);
    const exitPrice = toFiniteNumber(tl.exit_price);
    const outcomeUpper = String(tl.outcome || '').toUpperCase().trim();
    const outcomeSourceUpper = String(tl.outcome_source || '').toUpperCase().trim();
    const notesStr = String(tl.notes || '');

    const direction =
      normalizeDirection(tl.direction || attribution.direction || snapshot.direction) ||
      inferDirectionFromPrices(entryPrice, stopLoss, takeProfit, exitPrice, outcomeUpper);

    let eventType: OutcomeEventType = 'MANUAL_CLOSE';
    let impliedOutcome: DiscoveredOutcome['impliedOutcome'] = 'UNKNOWN';

    if (outcomeSourceUpper === 'DAILY_LOSS_EMERGENCY_CLOSE') {
      eventType = 'EMERGENCY_CLOSE';
      impliedOutcome = outcomeUpper.includes('WIN') ? 'WIN' : outcomeUpper.includes('LOSS') ? 'LOSS' : 'BREAKEVEN';
    } else if (outcomeSourceUpper === 'BROKER_RECONCILIATION') {
      eventType = 'BROKER_CLOSE';
      impliedOutcome = outcomeUpper.includes('WIN') ? 'WIN' : outcomeUpper.includes('LOSS') ? 'LOSS' : 'BREAKEVEN';
    } else if (/tp1|partial/i.test(notesStr)) {
      eventType = 'TP1_HIT';
      impliedOutcome = 'PARTIAL';
    } else if (/tp2/i.test(notesStr)) {
      eventType = 'TP2_HIT';
      impliedOutcome = 'WIN';
    } else if (outcomeUpper === 'WIN' || outcomeUpper === 'BROKER_REALIZED_WIN') {
      eventType = 'TP_HIT';
      impliedOutcome = 'WIN';
    } else if (outcomeUpper === 'LOSS' || outcomeUpper === 'BROKER_REALIZED_LOSS') {
      eventType = 'SL_HIT';
      impliedOutcome = 'LOSS';
    } else if (outcomeUpper === 'BREAKEVEN' || outcomeUpper === 'BROKER_REALIZED_BREAKEVEN') {
      eventType = 'BREAKEVEN';
      impliedOutcome = 'BREAKEVEN';
    }

    const ts = toIsoTimestamp(tl.closed_at || tl.created_at);
    rawOutcomes.push({
      discoveryKey: `trade_learning:${tl.id}`,
      sourceTable: 'trade_learning',
      recordId: String(tl.id),
      userId: uid,
      watcherId: tl.watcher_id ? String(tl.watcher_id) : null,
      tradeId: tl.trade_id ? String(tl.trade_id) : null,
      evaluationId: tl.evaluation_id ? String(tl.evaluation_id) : null,
      signalMessageId: null,
      brokerOrderId: tl.broker_order_id ? String(tl.broker_order_id) : null,
      symbol,
      rawPair: String(rawPair),
      timeframe: tl.timeframe ? String(tl.timeframe) : null,
      direction,
      eventType,
      impliedOutcome,
      entryPrice,
      stopLoss,
      takeProfit,
      exitPrice,
      pips: toFiniteNumber(tl.pips),
      realizedR: toFiniteNumber(tl.realized_r ?? tl.rr_achieved),
      grossPnl: toFiniteNumber(tl.gross_pnl),
      netPnl: toFiniteNumber(tl.net_pnl),
      timestamp: ts,
      notes: tl.notes ? String(tl.notes) : null,
      rawRecord: tl
    });
  }

  // 8. Collect from reconciliation_alerts (broker closure evidence)
  for (const ra of input.reconciliationAlerts || []) {
    if (!ra?.id) continue;
    const uid = ra.user_id ? String(ra.user_id) : null;
    if (userIdFilter && uid !== userIdFilter) continue;
    const typeUpper = String(ra.alert_type || '').toUpperCase();
    if (!typeUpper.includes('CLOSED') && !typeUpper.includes('MISSING')) continue;

    const rawPair = ra.symbol || 'UNKNOWN';
    const symbol = normalizeSymbol(rawPair);
    if (symbol === 'UNKNOWN') continue;

    const ts = toIsoTimestamp(ra.created_at);
    rawOutcomes.push({
      discoveryKey: `reconciliation_alerts:${ra.id}`,
      sourceTable: 'reconciliation_alerts',
      recordId: String(ra.id),
      userId: uid,
      watcherId: ra.watcher_id ? String(ra.watcher_id) : null,
      tradeId: null,
      evaluationId: null,
      signalMessageId: null,
      brokerOrderId: null,
      symbol,
      rawPair: String(rawPair),
      timeframe: null,
      direction: null,
      eventType: 'RECONCILIATION_ALERT',
      impliedOutcome: 'UNKNOWN',
      entryPrice: null,
      stopLoss: null,
      takeProfit: null,
      exitPrice: null,
      pips: null,
      realizedR: null,
      grossPnl: null,
      netPnl: null,
      timestamp: ts,
      notes: ra.details ? String(ra.details) : null,
      rawRecord: ra
    });
  }

  return {
    rawSignals,
    rawOutcomes,
    unattributedNotificationSignals,
    unattributedNotificationOutcomes
  };
}

// ============================================================================
// Canonical Signal Deduplication Across Tables
// ============================================================================

export function consolidateDuplicateSignals(rawSignals: DiscoveredSignal[]): DiscoveredSignal[] {
  const sorted = [...rawSignals].sort((a, b) => toMs(a.timestamp) - toMs(b.timestamp));
  const consolidated: DiscoveredSignal[] = [];

  for (const sig of sorted) {
    // Only merge signals that belong to the same known userId
    const match = consolidated.find((existing) => {
      if (!sig.userId || !existing.userId || sig.userId !== existing.userId) return false;
      if (sig.symbol !== existing.symbol) return false;

      // Never merge two signals with explicitly different trade IDs
      if (sig.tradeId && existing.tradeId && sig.tradeId !== existing.tradeId) return false;

      // Exact shared ID match
      if (sig.tradeId && existing.tradeId && sig.tradeId === existing.tradeId) return true;
      if (sig.evaluationId && existing.evaluationId && sig.evaluationId === existing.evaluationId) return true;
      if (sig.signalMessageId && existing.signalMessageId && sig.signalMessageId === existing.signalMessageId) return true;

      // Same watcher + direction + close timestamp & entry price (e.g. watcher_evaluations + signal_fingerprints + watchers)
      if (sig.direction && existing.direction && sig.direction !== existing.direction) return false;
      if (sig.watcherId && existing.watcherId && sig.watcherId !== existing.watcherId) return false;

      const timeDiff = Math.abs(toMs(sig.timestamp) - toMs(existing.timestamp));
      if (timeDiff > 10 * 60 * 1000) return false; // 10 min window for duplicate multi-table logging of the same signal

      if (sig.entryPrice !== null && existing.entryPrice !== null) {
        return isPriceClose(sig.symbol, sig.entryPrice, existing.entryPrice, 3, 0.0015);
      }

      // If one lacks entryPrice (e.g. execution_logs or legacy signals), merge only within 3 min on same watcher
      return Boolean(sig.watcherId && existing.watcherId && sig.watcherId === existing.watcherId && timeDiff <= 3 * 60 * 1000);
    });

    if (!match) {
      consolidated.push({
        ...sig,
        sourceRefs: [...sig.sourceRefs]
      });
    } else {
      // Merge source refs without duplicating
      for (const ref of sig.sourceRefs) {
        if (!match.sourceRefs.some((r) => r.sourceTable === ref.sourceTable && r.recordId === ref.recordId)) {
          match.sourceRefs.push(ref);
        }
      }
      // Enrich missing metadata from richer record while preserving earliest timestamp
      if (toMs(sig.timestamp) < toMs(match.timestamp)) {
        match.timestamp = sig.timestamp;
      }
      match.tradeId = match.tradeId || sig.tradeId;
      match.evaluationId = match.evaluationId || sig.evaluationId;
      match.watcherId = match.watcherId || sig.watcherId;
      match.signalMessageId = match.signalMessageId || sig.signalMessageId;
      match.brokerOrderId = match.brokerOrderId || sig.brokerOrderId;
      match.fingerprint = match.fingerprint || sig.fingerprint;
      match.direction = match.direction || sig.direction;
      match.entryPrice = match.entryPrice ?? sig.entryPrice;
      match.stopLoss = match.stopLoss ?? sig.stopLoss;
      match.takeProfit = match.takeProfit ?? sig.takeProfit;
      match.tp1 = match.tp1 ?? sig.tp1;
      match.tp2 = match.tp2 ?? sig.tp2;
      match.tp3 = match.tp3 ?? sig.tp3;
      match.lotSize = match.lotSize ?? sig.lotSize;
      match.riskAmount = match.riskAmount ?? sig.riskAmount;
      match.expectedRr = match.expectedRr ?? sig.expectedRr;
      match.confidence = match.confidence ?? sig.confidence;
      match.strategyMode = match.strategyMode || sig.strategyMode;
      match.isExplicitOpenWatcher = Boolean(match.isExplicitOpenWatcher || sig.isExplicitOpenWatcher);
      // Prefer watcher_evaluations or watchers as primary source over execution_logs/fingerprints
      const priority = (t: string) =>
        t === 'watcher_evaluations' ? 5 : t === 'watchers' ? 4 : t === 'signal_fingerprints' ? 3 : t === 'signals' ? 2 : 1;
      if (priority(sig.sourceTable) > priority(match.sourceTable)) {
        match.sourceTable = sig.sourceTable;
        match.recordId = sig.recordId;
        match.rawRecord = sig.rawRecord;
      }
    }
  }

  return consolidated;
}

// ============================================================================
// Matching & Conflict Classification Engine
// ============================================================================

function areOutcomesCompatibleForSameTrade(a: DiscoveredOutcome, b: DiscoveredOutcome): boolean {
  // Multi-stage partial TP progression (TP1 -> TP2 / TP3 / SL / BE) is compatible for the same trade
  const aPartial = a.eventType === 'TP1_HIT' || a.eventType === 'PARTIAL_CLOSE';
  const bPartial = b.eventType === 'TP1_HIT' || b.eventType === 'PARTIAL_CLOSE';
  if (aPartial !== bPartial) return true;
  if (a.eventType === 'RECONCILIATION_ALERT' || b.eventType === 'RECONCILIATION_ALERT') return true;

  // Same terminal outcome across different tables (e.g. notification_history TP_HIT + trade_learning TP_HIT, or execution_logs SL_HIT + trade_learning SL_HIT)
  if (a.impliedOutcome === b.impliedOutcome) {
    if (a.exitPrice !== null && b.exitPrice !== null && !isPriceClose(a.symbol, a.exitPrice, b.exitPrice, 10, 0.005)) {
      return false;
    }
    return true;
  }

  // Incompatible terminal outcomes (e.g., WIN vs LOSS on same trade without partial progression)
  if (
    (a.impliedOutcome === 'WIN' && b.impliedOutcome === 'LOSS') ||
    (a.impliedOutcome === 'LOSS' && b.impliedOutcome === 'WIN')
  ) {
    return false;
  }
  return true;
}

function scoreCompositeCandidate(
  signal: DiscoveredSignal,
  outcome: DiscoveredOutcome
): { eligible: boolean; score: number; reason: string } {
  // ABSOLUTE RULE: NEVER attach one user's outcome to another user's signal
  if (!signal.userId || !outcome.userId || signal.userId !== outcome.userId) {
    return { eligible: false, score: 0, reason: 'USER_MISMATCH' };
  }

  // Symbol must match
  if (signal.symbol === 'UNKNOWN' || outcome.symbol === 'UNKNOWN' || signal.symbol !== outcome.symbol) {
    return { eligible: false, score: 0, reason: 'SYMBOL_MISMATCH' };
  }

  // Explicit watcher mismatch check
  if (signal.watcherId && outcome.watcherId && signal.watcherId !== outcome.watcherId) {
    return { eligible: false, score: 0, reason: 'WATCHER_MISMATCH' };
  }

  // Direction compatibility
  if (signal.direction && outcome.direction && signal.direction !== outcome.direction) {
    return { eligible: false, score: 0, reason: 'DIRECTION_MISMATCH' };
  }

  // Chronological constraint (allow 60s skew, reject outcomes significantly earlier than signal, cap at 30 days)
  const sigMs = toMs(signal.timestamp);
  const outMs = toMs(outcome.timestamp);
  const deltaMs = outMs - sigMs;
  if (deltaMs < -60_000 || deltaMs > 30 * 24 * 60 * 60 * 1000) {
    return { eligible: false, score: 0, reason: 'TIMESTAMP_OUT_OF_WINDOW' };
  }

  let score = 30; // base for same user + symbol + valid window
  const reasons: string[] = ['same_user', 'same_symbol'];

  if (signal.watcherId && outcome.watcherId && signal.watcherId === outcome.watcherId) {
    score += 15;
    reasons.push('same_watcher');
  }

  if (signal.direction && outcome.direction && signal.direction === outcome.direction) {
    score += 10;
    reasons.push('same_direction');
  }

  // Entry price verification
  if (signal.entryPrice !== null && outcome.entryPrice !== null) {
    const entryPips = computePipDistance(signal.symbol, signal.entryPrice, outcome.entryPrice);
    if (entryPips !== null) {
      if (entryPips <= 1.0) {
        score += 25;
        reasons.push('exact_entry_price');
      } else if (entryPips <= 5.0 || isPriceClose(signal.symbol, signal.entryPrice, outcome.entryPrice, 5, 0.002)) {
        score += 18;
        reasons.push(`close_entry_${entryPips.toFixed(1)}pips`);
      } else {
        return { eligible: false, score: 0, reason: `ENTRY_PRICE_MISMATCH_${entryPips.toFixed(1)}_PIPS` };
      }
    }
  }

  // SL verification
  if (signal.stopLoss !== null && outcome.stopLoss !== null) {
    const slPips = computePipDistance(signal.symbol, signal.stopLoss, outcome.stopLoss);
    if (slPips !== null) {
      if (slPips <= 2.0) {
        score += 10;
        reasons.push('sl_match');
      } else if (slPips <= 10.0 || isPriceClose(signal.symbol, signal.stopLoss, outcome.stopLoss, 10, 0.003)) {
        score += 6;
        reasons.push('sl_close');
      } else {
        return { eligible: false, score: 0, reason: `SL_MISMATCH_${slPips.toFixed(1)}_PIPS` };
      }
    }
  }

  // TP verification
  if (signal.takeProfit !== null && outcome.takeProfit !== null) {
    const tpPips = computePipDistance(signal.symbol, signal.takeProfit, outcome.takeProfit);
    if (tpPips !== null) {
      if (tpPips <= 2.0) {
        score += 10;
        reasons.push('tp_match');
      } else if (tpPips <= 10.0 || isPriceClose(signal.symbol, signal.takeProfit, outcome.takeProfit, 10, 0.003)) {
        score += 6;
        reasons.push('tp_close');
      } else {
        return { eligible: false, score: 0, reason: `TP_MISMATCH_${tpPips.toFixed(1)}_PIPS` };
      }
    }
  }

  // Exit price vs signal targets/SL consistency check
  if (outcome.exitPrice !== null) {
    const matchesTp =
      isPriceClose(signal.symbol, outcome.exitPrice, signal.takeProfit, 10, 0.004) ||
      isPriceClose(signal.symbol, outcome.exitPrice, signal.tp1, 10, 0.004) ||
      isPriceClose(signal.symbol, outcome.exitPrice, signal.tp2, 10, 0.004) ||
      isPriceClose(signal.symbol, outcome.exitPrice, signal.tp3, 10, 0.004);
    const matchesSl = isPriceClose(signal.symbol, outcome.exitPrice, signal.stopLoss, 10, 0.004);
    const matchesEntry = isPriceClose(signal.symbol, outcome.exitPrice, signal.entryPrice, 5, 0.002);

    if (
      (outcome.impliedOutcome === 'WIN' || outcome.eventType === 'TP1_HIT' || outcome.eventType === 'TP2_HIT') &&
      (signal.takeProfit !== null || signal.tp1 !== null || signal.tp2 !== null)
    ) {
      if (matchesTp) {
        score += 10;
        reasons.push('exit_matches_tp');
      } else if (matchesSl && !matchesTp) {
        return { eligible: false, score: 0, reason: 'WIN_EXIT_MATCHES_SL' };
      }
    }
    if (outcome.impliedOutcome === 'LOSS' && signal.stopLoss !== null) {
      if (matchesSl) {
        score += 10;
        reasons.push('exit_matches_sl');
      } else if (matchesTp && !matchesSl) {
        return { eligible: false, score: 0, reason: 'LOSS_EXIT_MATCHES_TP' };
      }
    }
    if (outcome.impliedOutcome === 'BREAKEVEN' && signal.entryPrice !== null && matchesEntry) {
      score += 8;
      reasons.push('exit_matches_be');
    }
  }

  // Prefer closer chronological matches (0..72h gets small tie-break boost)
  const hours = Math.max(0, deltaMs / (1000 * 60 * 60));
  if (hours <= 4) score += 5;
  else if (hours <= 24) score += 3;
  else if (hours <= 72) score += 1;

  return { eligible: true, score: Math.min(100, score), reason: reasons.join('+') };
}

function classifyOutcomeSet(
  signal: DiscoveredSignal,
  outcomes: DiscoveredOutcome[]
): {
  status: ReconciliationStatus;
  outcomeDetail: string;
  exitPrice: number | null;
  exitTimestamp: string | null;
  pips: number | null;
  realizedR: number | null;
  grossPnl: number | null;
  netPnl: number | null;
} {
  if (outcomes.length === 0) {
    if (signal.isExplicitOpenWatcher) {
      return {
        status: 'OPEN',
        outcomeDetail: 'OPEN',
        exitPrice: null,
        exitTimestamp: null,
        pips: null,
        realizedR: null,
        grossPnl: null,
        netPnl: null
      };
    }
    return {
      status: 'UNRESOLVED',
      outcomeDetail: 'UNRESOLVED',
      exitPrice: null,
      exitTimestamp: null,
      pips: null,
      realizedR: null,
      grossPnl: null,
      netPnl: null
    };
  }

  const ordered = [...outcomes].sort((a, b) => toMs(a.timestamp) - toMs(b.timestamp));
  const latest = ordered[ordered.length - 1];
  const hasTp1 = ordered.some((o) => o.eventType === 'TP1_HIT' || o.eventType === 'PARTIAL_CLOSE');
  const hasTp2OrTp3 = ordered.some((o) => o.eventType === 'TP2_HIT' || o.eventType === 'TP3_HIT');
  const hasFullTp = ordered.some((o) => o.eventType === 'TP_HIT' || o.impliedOutcome === 'WIN');
  const hasSl = ordered.some((o) => o.eventType === 'SL_HIT' || o.impliedOutcome === 'LOSS');
  const hasCancelled = ordered.some((o) => o.eventType === 'CANCELLED' || o.impliedOutcome === 'CANCELLED');
  const hasBreakeven = ordered.some((o) => o.eventType === 'BREAKEVEN' || o.impliedOutcome === 'BREAKEVEN');

  const pickNum = (fn: (o: DiscoveredOutcome) => number | null): number | null => {
    for (let i = ordered.length - 1; i >= 0; i--) {
      const val = fn(ordered[i]);
      if (val !== null) return val;
    }
    return null;
  };

  const exitPrice = pickNum((o) => o.exitPrice);
  const realizedR = pickNum((o) => o.realizedR);
  const grossPnl = pickNum((o) => o.grossPnl);
  const netPnl = pickNum((o) => o.netPnl);
  let pips = pickNum((o) => o.pips);
  if (pips === null && signal.entryPrice !== null && exitPrice !== null) {
    const rawDist = computePipDistance(signal.symbol, signal.entryPrice, exitPrice);
    if (rawDist !== null) {
      const isBuy = signal.direction === 'BUY';
      const signed = isBuy ? exitPrice - signal.entryPrice : signal.entryPrice - exitPrice;
      pips = Number(((signed >= 0 ? 1 : -1) * rawDist).toFixed(2));
    }
  }

  let status: ReconciliationStatus = 'NEEDS_REVIEW';
  let outcomeDetail: string = latest.eventType;

  if (hasCancelled && !hasFullTp && !hasSl && !hasTp1) {
    status = 'CANCELLED';
    outcomeDetail = 'CANCELLED';
  } else if (hasTp2OrTp3 || (hasFullTp && !hasSl)) {
    status = 'WIN';
    outcomeDetail = hasTp2OrTp3 ? (ordered.some((o) => o.eventType === 'TP3_HIT') ? 'TP3_HIT' : 'TP2_HIT') : latest.eventType;
  } else if (hasTp1 && hasSl) {
    status = 'PARTIAL';
    outcomeDetail = 'TP1_THEN_SL';
  } else if (hasTp1 && hasBreakeven) {
    status = 'PARTIAL';
    outcomeDetail = 'TP1_THEN_BREAKEVEN';
  } else if (hasTp1) {
    status = 'PARTIAL';
    outcomeDetail = 'TP1_HIT';
  } else if (hasSl && !hasFullTp) {
    status = 'LOSS';
    outcomeDetail = latest.eventType;
  } else if (hasBreakeven) {
    if ((netPnl !== null && netPnl > 0) || (realizedR !== null && realizedR > 0.05)) {
      status = 'WIN';
    } else if ((netPnl !== null && netPnl < 0) || (realizedR !== null && realizedR < -0.05)) {
      status = 'LOSS';
    } else {
      status = 'PARTIAL';
    }
    outcomeDetail = 'BREAKEVEN';
  } else if (
    latest.eventType === 'MANUAL_CLOSE' ||
    latest.eventType === 'BROKER_CLOSE' ||
    latest.eventType === 'EMERGENCY_CLOSE'
  ) {
    if ((netPnl !== null && netPnl > 0) || (realizedR !== null && realizedR > 0.05) || (pips !== null && pips > 1)) {
      status = 'WIN';
    } else if ((netPnl !== null && netPnl < 0) || (realizedR !== null && realizedR < -0.05) || (pips !== null && pips < -1)) {
      status = 'LOSS';
    } else if (netPnl === 0 || realizedR === 0) {
      status = 'PARTIAL';
      outcomeDetail = `${latest.eventType}_BREAKEVEN`;
    } else {
      status = 'NEEDS_REVIEW';
      outcomeDetail = `${latest.eventType}_UNKNOWN_PNL`;
    }
  } else {
    status = 'NEEDS_REVIEW';
  }

  return {
    status,
    outcomeDetail,
    exitPrice,
    exitTimestamp: latest.timestamp,
    pips,
    realizedR,
    grossPnl,
    netPnl
  };
}

function buildReconciliationKey(signal: DiscoveredSignal): string {
  if (signal.userId && signal.tradeId) {
    return sha256Hex(`uid:${signal.userId}|trade:${signal.tradeId}`);
  }
  return sha256Hex(`uid:${signal.userId || 'ORPHAN'}|src:${signal.sourceTable}|rec:${signal.recordId}`);
}

function buildTradeEventsForReconciled(
  tradeUuid: string,
  reconciliationKey: string,
  signal: DiscoveredSignal,
  outcomes: DiscoveredOutcome[]
): ReconciledTradeEventRecord[] {
  const events: ReconciledTradeEventRecord[] = [];
  const sigDedupKey = sha256Hex(`${reconciliationKey}|SIGNAL_GENERATED|${signal.sourceTable}|${signal.recordId}`);
  events.push({
    id: deterministicUuidFromSeed(sigDedupKey),
    backtestTradeId: tradeUuid,
    userId: signal.userId,
    watcherId: signal.watcherId,
    tradeId: signal.tradeId,
    eventType: 'SIGNAL_GENERATED',
    eventTimestamp: signal.timestamp,
    price: signal.entryPrice,
    pips: null,
    realizedR: null,
    netPnl: null,
    sourceTable: signal.sourceTable,
    sourceRecordId: signal.recordId,
    eventDedupKey: sigDedupKey,
    rawPayload: {
      symbol: signal.symbol,
      direction: signal.direction,
      entryPrice: signal.entryPrice,
      stopLoss: signal.stopLoss,
      takeProfit: signal.takeProfit,
      tp1: signal.tp1,
      tp2: signal.tp2,
      tp3: signal.tp3
    }
  });

  for (const out of outcomes) {
    const outDedupKey = sha256Hex(`${reconciliationKey}|${out.eventType}|${out.sourceTable}|${out.recordId}`);
    events.push({
      id: deterministicUuidFromSeed(outDedupKey),
      backtestTradeId: tradeUuid,
      userId: signal.userId,
      watcherId: signal.watcherId || out.watcherId,
      tradeId: signal.tradeId || out.tradeId,
      eventType: out.eventType,
      eventTimestamp: out.timestamp,
      price: out.exitPrice,
      pips: out.pips,
      realizedR: out.realizedR,
      netPnl: out.netPnl,
      sourceTable: out.sourceTable,
      sourceRecordId: out.recordId,
      eventDedupKey: outDedupKey,
      rawPayload: {
        symbol: out.symbol,
        direction: out.direction,
        impliedOutcome: out.impliedOutcome,
        notes: out.notes
      }
    });
  }

  return events.sort((a, b) => toMs(a.eventTimestamp) - toMs(b.eventTimestamp));
}

export function reconcileHistoricalSignalsAndOutcomes(
  rawSignals: DiscoveredSignal[],
  rawOutcomes: DiscoveredOutcome[]
): {
  reconciledTrades: ReconciledTradeRecord[];
  matchedTrades: ReconciledTradeRecord[];
  unmatchedOutcomes: UnmatchedOutcomeReportItem[];
  ambiguousMatches: ReconciledTradeRecord[];
  unresolvedTrades: ReconciledTradeRecord[];
} {
  const canonicalSignals = consolidateDuplicateSignals(rawSignals);
  const usedOutcomeKeys = new Set<string>();
  const matchedOutcomesBySignalKey = new Map<string, DiscoveredOutcome[]>();
  const ambiguityBySignalKey = new Map<string, { reason: string; candidates: AmbiguityCandidate[] }>();
  const matchMetaBySignalKey = new Map<string, { method: MatchMethod; confidence: number }>();

  // Separate orphaned signals (no userId) immediately -> NEEDS_REVIEW (never match cross-user!)
  const signalsByUser = new Map<string, DiscoveredSignal[]>();
  const orphanedSignals: DiscoveredSignal[] = [];

  for (const sig of canonicalSignals) {
    if (!sig.userId) {
      orphanedSignals.push(sig);
    } else {
      if (!signalsByUser.has(sig.userId)) signalsByUser.set(sig.userId, []);
      signalsByUser.get(sig.userId)!.push(sig);
    }
  }

  const outcomesByUser = new Map<string, DiscoveredOutcome[]>();
  const orphanedOutcomes: DiscoveredOutcome[] = [];

  for (const out of rawOutcomes) {
    if (!out.userId) {
      orphanedOutcomes.push(out);
    } else {
      if (!outcomesByUser.has(out.userId)) outcomesByUser.set(out.userId, []);
      outcomesByUser.get(out.userId)!.push(out);
    }
  }

  // Process each user strictly in isolation (zero possibility of cross-user leak)
  for (const [userId, userSignals] of signalsByUser.entries()) {
    const userOutcomes = outcomesByUser.get(userId) || [];

    // ---- PASS 1: Exact ID Matching (tradeId, evaluationId, signalMessageId, brokerOrderId) ----
    for (const sig of userSignals) {
      const idMatches = userOutcomes.filter((out) => {
        if (usedOutcomeKeys.has(out.discoveryKey)) return false;
        if (out.userId !== userId) return false;
        // Symbol sanity check if both known
        if (sig.symbol !== 'UNKNOWN' && out.symbol !== 'UNKNOWN' && sig.symbol !== out.symbol) return false;

        if (sig.tradeId && out.tradeId && sig.tradeId.toUpperCase() === out.tradeId.toUpperCase()) return true;
        if (sig.evaluationId && out.evaluationId && sig.evaluationId === out.evaluationId) return true;
        if (sig.signalMessageId && out.signalMessageId && sig.signalMessageId === out.signalMessageId) return true;
        if (sig.brokerOrderId && out.brokerOrderId && sig.brokerOrderId === out.brokerOrderId) return true;
        return false;
      });

      if (idMatches.length > 0) {
        // Verify whether all ID-matched outcomes are mutually compatible
        let allCompatible = true;
        for (let i = 0; i < idMatches.length; i++) {
          for (let j = i + 1; j < idMatches.length; j++) {
            if (!areOutcomesCompatibleForSameTrade(idMatches[i], idMatches[j])) {
              allCompatible = false;
              break;
            }
          }
          if (!allCompatible) break;
        }

        if (allCompatible) {
          matchedOutcomesBySignalKey.set(sig.discoveryKey, idMatches);
          matchMetaBySignalKey.set(sig.discoveryKey, { method: 'EXACT_ID', confidence: 100 });
          idMatches.forEach((m) => usedOutcomeKeys.add(m.discoveryKey));
        } else {
          ambiguityBySignalKey.set(sig.discoveryKey, {
            reason: 'Conflicting terminal outcomes share the same trade/evaluation identifier.',
            candidates: idMatches.map((m) => ({
              recordId: m.recordId,
              sourceTable: m.sourceTable,
              symbol: m.symbol,
              direction: m.direction,
              timestamp: m.timestamp,
              entryPrice: m.entryPrice,
              exitPrice: m.exitPrice,
              eventType: m.eventType,
              score: 100,
              reason: 'Shared ID with conflicting outcome'
            }))
          });
          matchMetaBySignalKey.set(sig.discoveryKey, { method: 'AMBIGUOUS', confidence: 50 });
          idMatches.forEach((m) => usedOutcomeKeys.add(m.discoveryKey));
        }
      }
    }

    // ---- PASS 2: Composite Fallback Matching (User + Symbol + Direction + Prices + Timestamps) ----
    const remainingSignals = userSignals
      .filter((s) => !matchedOutcomesBySignalKey.has(s.discoveryKey) && !ambiguityBySignalKey.has(s.discoveryKey))
      .sort((a, b) => toMs(a.timestamp) - toMs(b.timestamp));

    const remainingOutcomes = userOutcomes.filter((o) => !usedOutcomeKeys.has(o.discoveryKey));

    // Build bipartite compatibility graph
    type Edge = { sig: DiscoveredSignal; out: DiscoveredOutcome; score: number; reason: string };
    const edgesBySignal = new Map<string, Edge[]>();
    const edgesByOutcome = new Map<string, Edge[]>();

    for (const sig of remainingSignals) {
      for (const out of remainingOutcomes) {
        const evalRes = scoreCompositeCandidate(sig, out);
        if (!evalRes.eligible || evalRes.score < 55) continue;
        const edge: Edge = { sig, out, score: evalRes.score, reason: evalRes.reason };
        if (!edgesBySignal.has(sig.discoveryKey)) edgesBySignal.set(sig.discoveryKey, []);
        edgesBySignal.get(sig.discoveryKey)!.push(edge);
        if (!edgesByOutcome.has(out.discoveryKey)) edgesByOutcome.set(out.discoveryKey, []);
        edgesByOutcome.get(out.discoveryKey)!.push(edge);
      }
    }

    // Detect outcome->multiple signals ambiguity first (never guess which signal owns an outcome)
    const ambiguousSignals = new Set<string>();
    for (const [outKey, outEdges] of edgesByOutcome.entries()) {
      if (outEdges.length <= 1) continue;
      const sortedEdges = [...outEdges].sort((a, b) => b.score - a.score);
      const topScore = sortedEdges[0].score;
      const closeCompetitors = sortedEdges.filter((e) => topScore - e.score <= 15);
      // If 2+ distinct signals compete closely for the same outcome, mark ambiguous
      if (closeCompetitors.length > 1) {
        for (const comp of closeCompetitors) {
          ambiguousSignals.add(comp.sig.discoveryKey);
          const existing = ambiguityBySignalKey.get(comp.sig.discoveryKey) || {
            reason: 'Multiple historical signals compete closely for the same outcome event.',
            candidates: []
          };
          existing.candidates.push({
            recordId: comp.out.recordId,
            sourceTable: comp.out.sourceTable,
            symbol: comp.out.symbol,
            direction: comp.out.direction,
            timestamp: comp.out.timestamp,
            entryPrice: comp.out.entryPrice,
            exitPrice: comp.out.exitPrice,
            eventType: comp.out.eventType,
            score: comp.score,
            reason: `Contested by ${closeCompetitors.length} signals (${comp.reason})`
          });
          ambiguityBySignalKey.set(comp.sig.discoveryKey, existing);
          matchMetaBySignalKey.set(comp.sig.discoveryKey, { method: 'AMBIGUOUS', confidence: comp.score });
          usedOutcomeKeys.add(outKey);
        }
      }
    }

    // Process remaining signals chronologically
    for (const sig of remainingSignals) {
      if (ambiguousSignals.has(sig.discoveryKey)) continue;

      const candidates = (edgesBySignal.get(sig.discoveryKey) || [])
        .filter((e) => !usedOutcomeKeys.has(e.out.discoveryKey))
        .sort((a, b) => b.score - a.score || toMs(a.out.timestamp) - toMs(b.out.timestamp));

      if (candidates.length === 0) continue;

      // Group candidates that are mutually compatible (e.g. TP1 + TP2 or execution_log + trade_learning of same trade)
      const topScore = candidates[0].score;
      const strongCandidates = candidates.filter((e) => topScore - e.score <= 15);

      if (strongCandidates.length > 1) {
        // Check if strong candidates represent the same/compatible trade progression or competing distinct outcomes
        const allMutuallyCompatible = strongCandidates.every((c, idx) =>
          strongCandidates.slice(idx + 1).every((other) => areOutcomesCompatibleForSameTrade(c.out, other.out))
        );

        // Also check if two separate trade_learning rows or two separate full closures exist for one signal -> AMBIGUOUS!
        const tradeLearningCount = strongCandidates.filter((c) => c.out.sourceTable === 'trade_learning').length;
        const distinctTerminalEvents = strongCandidates.filter(
          (c) =>
            c.out.eventType === 'TP_HIT' ||
            c.out.eventType === 'SL_HIT' ||
            c.out.eventType === 'TP2_HIT' ||
            c.out.eventType === 'TP3_HIT'
        );
        const sameSourceDup =
          distinctTerminalEvents.length > 1 &&
          new Set(distinctTerminalEvents.map((d) => `${d.out.sourceTable}|${d.out.impliedOutcome}`)).size <
            distinctTerminalEvents.length;

        if (!allMutuallyCompatible || tradeLearningCount > 1 || sameSourceDup) {
          ambiguityBySignalKey.set(sig.discoveryKey, {
            reason: 'Multiple competing outcome records could match this signal.',
            candidates: strongCandidates.map((c) => ({
              recordId: c.out.recordId,
              sourceTable: c.out.sourceTable,
              symbol: c.out.symbol,
              direction: c.out.direction,
              timestamp: c.out.timestamp,
              entryPrice: c.out.entryPrice,
              exitPrice: c.out.exitPrice,
              eventType: c.out.eventType,
              score: c.score,
              reason: c.reason
            }))
          });
          matchMetaBySignalKey.set(sig.discoveryKey, { method: 'AMBIGUOUS', confidence: topScore });
          strongCandidates.forEach((c) => usedOutcomeKeys.add(c.out.discoveryKey));
          continue;
        }

        // All strong candidates are compatible multi-table / multi-stage events for this single trade!
        const matched = strongCandidates.map((c) => c.out);
        matchedOutcomesBySignalKey.set(sig.discoveryKey, matched);
        matchMetaBySignalKey.set(sig.discoveryKey, { method: 'COMPOSITE_MATCH', confidence: topScore });
        matched.forEach((m) => usedOutcomeKeys.add(m.discoveryKey));
      } else {
        // Single clear winner (and also pull in any strictly compatible multi-stage event like TP2 after TP1 if unambiguous)
        const primary = candidates[0];
        const compatibleGroup = [primary.out];
        for (const extra of candidates.slice(1)) {
          if (
            extra.out.eventType !== primary.out.eventType &&
            areOutcomesCompatibleForSameTrade(primary.out, extra.out)
          ) {
            compatibleGroup.push(extra.out);
          }
        }
        matchedOutcomesBySignalKey.set(sig.discoveryKey, compatibleGroup);
        matchMetaBySignalKey.set(sig.discoveryKey, { method: 'COMPOSITE_MATCH', confidence: primary.score });
        compatibleGroup.forEach((m) => usedOutcomeKeys.add(m.discoveryKey));
      }
    }
  }

  // ---- Build Final Reconciled Trade Records ----
  const reconciledTrades: ReconciledTradeRecord[] = [];
  const allSignalsToMaterialize = [...canonicalSignals];

  for (const sig of allSignalsToMaterialize) {
    const reconciliationKey = buildReconciliationKey(sig);
    const tradeUuid = deterministicUuidFromSeed(`trade:${reconciliationKey}`);
    const matchedOutcomes = matchedOutcomesBySignalKey.get(sig.discoveryKey) || [];
    const ambiguity = ambiguityBySignalKey.get(sig.discoveryKey) || null;
    const matchMeta = matchMetaBySignalKey.get(sig.discoveryKey);

    let status: ReconciliationStatus;
    let outcomeDetail: string;
    let exitPrice: number | null = null;
    let exitTimestamp: string | null = null;
    let pips: number | null = null;
    let realizedR: number | null = null;
    let grossPnl: number | null = null;
    let netPnl: number | null = null;
    let matchMethod: MatchMethod = matchMeta?.method || 'NONE';
    let matchConfidence = matchMeta?.confidence || 0;

    if (!sig.userId) {
      status = 'NEEDS_REVIEW';
      outcomeDetail = 'ORPHANED_USER_ATTRIBUTION';
      matchMethod = 'AMBIGUOUS';
      matchConfidence = 0;
    } else if (ambiguity) {
      status = 'NEEDS_REVIEW';
      outcomeDetail = 'AMBIGUOUS_OUTCOME_MATCH';
      matchMethod = 'AMBIGUOUS';
    } else {
      const classified = classifyOutcomeSet(sig, matchedOutcomes);
      status = classified.status;
      outcomeDetail = classified.outcomeDetail;
      exitPrice = classified.exitPrice;
      exitTimestamp = classified.exitTimestamp;
      pips = classified.pips;
      realizedR = classified.realizedR;
      grossPnl = classified.grossPnl;
      netPnl = classified.netPnl;
      if (status === 'OPEN' && matchedOutcomes.length === 0) {
        matchMethod = 'ACTIVE_WATCHER';
        matchConfidence = 100;
      }
    }

    const sortedOutcomes = [...matchedOutcomes].sort((a, b) => toMs(a.timestamp) - toMs(b.timestamp));
    const primaryOutcome =
      sortedOutcomes.find((o) => o.sourceTable === 'trade_learning') ||
      sortedOutcomes[sortedOutcomes.length - 1] ||
      null;

    const outcomeReferences: SourceReference[] = sortedOutcomes.map((o) => ({
      sourceTable: o.sourceTable,
      recordId: o.recordId,
      timestamp: o.timestamp,
      role: 'OUTCOME'
    }));

    const events = buildTradeEventsForReconciled(tradeUuid, reconciliationKey, sig, sortedOutcomes);

    const effectiveAmbiguity = !sig.userId
      ? {
          reason: 'Signal lacks an unambiguous user_id attribution and cannot be matched cross-user.',
          candidates: []
        }
      : ambiguity;

    const record: ReconciledTradeRecord = {
      id: tradeUuid,
      reconciliationKey,
      userId: sig.userId,
      watcherId: sig.watcherId || primaryOutcome?.watcherId || null,
      tradeId: sig.tradeId || primaryOutcome?.tradeId || null,
      symbol: sig.symbol,
      timeframe: sig.timeframe || primaryOutcome?.timeframe || 'H1',
      direction: sig.direction || primaryOutcome?.direction || 'UNKNOWN',
      entryTimestamp: sig.timestamp,
      exitTimestamp,
      entryPrice: sig.entryPrice ?? primaryOutcome?.entryPrice ?? null,
      exitPrice,
      stopLoss: sig.stopLoss ?? primaryOutcome?.stopLoss ?? null,
      takeProfit: sig.takeProfit ?? primaryOutcome?.takeProfit ?? null,
      lotSize: sig.lotSize,
      riskAmount: sig.riskAmount,
      riskRewardRatio: sig.expectedRr,
      grossPnl,
      netPnl,
      pips,
      realizedR,
      reconciliationStatus: status,
      outcomeDetail,
      matchMethod,
      matchConfidence,
      primarySignalSource: sig.sourceTable,
      primarySignalRecordId: sig.recordId,
      primaryOutcomeSource: primaryOutcome?.sourceTable || null,
      primaryOutcomeRecordId: primaryOutcome?.recordId || null,
      signalReferences: sig.sourceRefs,
      outcomeReferences,
      ambiguityDetails: effectiveAmbiguity,
      rawSignalSnapshot: {
        sourceTable: sig.sourceTable,
        recordId: sig.recordId,
        pair: sig.rawPair,
        direction: sig.direction,
        entryPrice: sig.entryPrice,
        stopLoss: sig.stopLoss,
        takeProfit: sig.takeProfit,
        tp1: sig.tp1,
        tp2: sig.tp2,
        tp3: sig.tp3,
        confidence: sig.confidence,
        strategyMode: sig.strategyMode
      },
      rawOutcomeSnapshot: primaryOutcome
        ? {
            sourceTable: primaryOutcome.sourceTable,
            recordId: primaryOutcome.recordId,
            eventType: primaryOutcome.eventType,
            impliedOutcome: primaryOutcome.impliedOutcome,
            exitPrice: primaryOutcome.exitPrice,
            pips: primaryOutcome.pips,
            realizedR: primaryOutcome.realizedR,
            netPnl: primaryOutcome.netPnl,
            notes: primaryOutcome.notes
          }
        : null,
      events
    };

    reconciledTrades.push(record);
  }

  // ---- Build Unmatched Outcomes List ----
  const unmatchedOutcomes: UnmatchedOutcomeReportItem[] = [];
  for (const out of [...rawOutcomes]) {
    if (usedOutcomeKeys.has(out.discoveryKey)) continue;
    // Skip context-only reconciliation alerts unless they stand alone
    unmatchedOutcomes.push({
      sourceTable: out.sourceTable,
      recordId: out.recordId,
      userId: out.userId,
      watcherId: out.watcherId,
      tradeId: out.tradeId,
      symbol: out.symbol,
      direction: out.direction,
      eventType: out.eventType,
      impliedOutcome: out.impliedOutcome,
      entryPrice: out.entryPrice,
      exitPrice: out.exitPrice,
      timestamp: out.timestamp,
      reason: !out.userId
        ? 'Missing unambiguous user_id attribution on outcome/notification record.'
        : 'No matching historical signal record found for this user within symbol/price/time tolerance.'
    });
  }

  const matchedTrades = reconciledTrades.filter((t) =>
    t.reconciliationStatus === 'WIN' ||
    t.reconciliationStatus === 'LOSS' ||
    t.reconciliationStatus === 'PARTIAL' ||
    t.reconciliationStatus === 'CANCELLED'
  );
  const ambiguousMatches = reconciledTrades.filter((t) => t.reconciliationStatus === 'NEEDS_REVIEW');
  const unresolvedTrades = reconciledTrades.filter((t) => t.reconciliationStatus === 'UNRESOLVED');

  return {
    reconciledTrades,
    matchedTrades,
    unmatchedOutcomes,
    ambiguousMatches,
    unresolvedTrades
  };
}

// ============================================================================
// Database Persistence (Idempotent Upsert into Reconciliation Tables Only)
// ============================================================================

async function persistReconciliationResults(params: {
  supabase: any;
  runId: string;
  runMode: 'RECONCILIATION' | 'DRY_RUN';
  startedAt: string;
  completedAt: string;
  triggeredByUserId?: string | null;
  triggeredByEmail?: string | null;
  reconciledTrades: ReconciledTradeRecord[];
  reportWithoutPersistence: Omit<HistoricalReconciliationReport, 'persistenceStatus'>;
}): Promise<HistoricalReconciliationReport['persistenceStatus']> {
  const { supabase, runId, runMode, startedAt, completedAt, reconciledTrades, reportWithoutPersistence } = params;
  if (runMode === 'DRY_RUN' || !supabase || typeof supabase.from !== 'function') {
    return {
      persisted: false,
      schemaReady: true,
      tablesMissing: [],
      error: runMode === 'DRY_RUN' ? 'Dry run mode — database writes skipped.' : 'Supabase client unavailable.'
    };
  }

  const tablesMissing: string[] = [];

  try {
    // 1. Insert / Upsert backtest_import_runs
    const { error: runErr } = await supabase.from('backtest_import_runs').upsert(
      {
        id: runId,
        triggered_by: params.triggeredByUserId || null,
        triggered_by_email: params.triggeredByEmail || null,
        run_mode: runMode,
        status: 'completed',
        started_at: startedAt,
        completed_at: completedAt,
        discovered_signals_count: reportWithoutPersistence.summary.discoveredSignalsCount,
        matched_trades_count: reportWithoutPersistence.summary.matchedTradesCount,
        unmatched_outcomes_count: reportWithoutPersistence.summary.unmatchedOutcomesCount,
        ambiguous_matches_count: reportWithoutPersistence.summary.ambiguousMatchesCount,
        unresolved_trades_count: reportWithoutPersistence.summary.unresolvedTradesCount,
        open_trades_count: reportWithoutPersistence.summary.openTradesCount,
        cancelled_trades_count: reportWithoutPersistence.summary.cancelledTradesCount,
        partial_trades_count: reportWithoutPersistence.summary.partialTradesCount,
        source_tables_checked: reportWithoutPersistence.sourceTablesAudit,
        unrecoverable_gaps: reportWithoutPersistence.unrecoverableGaps,
        report_snapshot: {
          summary: reportWithoutPersistence.summary,
          perUserBreakdown: reportWithoutPersistence.perUserBreakdown,
          unmatchedOutcomes: reportWithoutPersistence.unmatchedOutcomes.slice(0, 200),
          ambiguousMatches: reportWithoutPersistence.ambiguousMatches.map((a) => ({
            id: a.id,
            userId: a.userId,
            symbol: a.symbol,
            tradeId: a.tradeId,
            reason: a.ambiguityDetails?.reason
          }))
        }
      },
      { onConflict: 'id' }
    );

    if (runErr) {
      if (isMissingTableError(runErr)) {
        tablesMissing.push('backtest_import_runs');
      }
      return {
        persisted: false,
        schemaReady: false,
        tablesMissing,
        error: runErr.message
      };
    }

    // 2. Upsert backtest_trades in chunks (keyed by unique reconciliation_key for safe idempotent reruns)
    const nowIso = new Date().toISOString();
    const tradeRows = reconciledTrades.map((t) => ({
      id: t.id,
      backtest_run_id: null,
      import_run_id: runId,
      source_type: 'HISTORICAL_RECONCILED',
      user_id: t.userId,
      watcher_id: t.watcherId,
      signal_id: t.primarySignalRecordId,
      trade_id: t.tradeId,
      symbol: t.symbol,
      timeframe: t.timeframe,
      direction: t.direction,
      entry_timestamp: t.entryTimestamp,
      exit_timestamp: t.exitTimestamp,
      entry_price: t.entryPrice,
      exit_price: t.exitPrice,
      stop_loss: t.stopLoss,
      take_profit: t.takeProfit,
      lot_size: t.lotSize,
      risk_amount: t.riskAmount,
      risk_reward_ratio: t.riskRewardRatio,
      gross_pnl: t.grossPnl,
      spread_cost: 0,
      slippage_cost: 0,
      commission_cost: 0,
      net_pnl: t.netPnl,
      balance_before: null,
      balance_after: null,
      exit_reason: t.outcomeDetail,
      reconciliation_status: t.reconciliationStatus,
      outcome_detail: t.outcomeDetail,
      pips: t.pips,
      realized_r: t.realizedR,
      reconciliation_key: t.reconciliationKey,
      match_method: t.matchMethod,
      match_confidence: t.matchConfidence,
      primary_signal_source: t.primarySignalSource,
      primary_signal_record_id: t.primarySignalRecordId,
      primary_outcome_source: t.primaryOutcomeSource,
      primary_outcome_record_id: t.primaryOutcomeRecordId,
      signal_references: t.signalReferences,
      outcome_references: t.outcomeReferences,
      ambiguity_details: t.ambiguityDetails,
      raw_signal_snapshot: t.rawSignalSnapshot,
      raw_outcome_snapshot: t.rawOutcomeSnapshot,
      updated_at: nowIso
    }));

    const chunkSize = 200;
    for (let i = 0; i < tradeRows.length; i += chunkSize) {
      const chunk = tradeRows.slice(i, i + chunkSize);
      const { error: tradeErr } = await supabase
        .from('backtest_trades')
        .upsert(chunk, { onConflict: 'reconciliation_key' });

      if (tradeErr) {
        if (isMissingTableError(tradeErr)) tablesMissing.push('backtest_trades');
        return {
          persisted: false,
          schemaReady: false,
          tablesMissing,
          error: `backtest_trades upsert failed: ${tradeErr.message}`
        };
      }
    }

    // 3. Upsert backtest_trade_events in chunks (keyed by unique event_dedup_key)
    const eventRows: any[] = [];
    for (const t of reconciledTrades) {
      for (const ev of t.events) {
        eventRows.push({
          id: ev.id,
          backtest_trade_id: t.id,
          import_run_id: runId,
          user_id: ev.userId,
          watcher_id: ev.watcherId,
          trade_id: ev.tradeId,
          event_type: ev.eventType,
          event_timestamp: ev.eventTimestamp,
          price: ev.price,
          pips: ev.pips,
          realized_r: ev.realizedR,
          net_pnl: ev.netPnl,
          source_table: ev.sourceTable,
          source_record_id: ev.sourceRecordId,
          event_dedup_key: ev.eventDedupKey,
          raw_payload: ev.rawPayload
        });
      }
    }

    for (let i = 0; i < eventRows.length; i += chunkSize) {
      const chunk = eventRows.slice(i, i + chunkSize);
      const { error: evErr } = await supabase
        .from('backtest_trade_events')
        .upsert(chunk, { onConflict: 'event_dedup_key' });

      if (evErr) {
        if (isMissingTableError(evErr)) tablesMissing.push('backtest_trade_events');
        return {
          persisted: false,
          schemaReady: false,
          tablesMissing,
          error: `backtest_trade_events upsert failed: ${evErr.message}`
        };
      }
    }

    return {
      persisted: true,
      schemaReady: true,
      tablesMissing: []
    };
  } catch (err: any) {
    return {
      persisted: false,
      schemaReady: false,
      tablesMissing,
      error: err?.message || String(err)
    };
  }
}

// ============================================================================
// Gap Analysis & Per-User Report Builders
// ============================================================================

function buildUnrecoverableGapsReport(params: {
  sourceTablesAudit: TableSchemaAudit[];
  notificationHistoryRows: any[];
  unmatchedOutcomes: UnmatchedOutcomeReportItem[];
  unresolvedTrades: ReconciledTradeRecord[];
  unattributedNotificationSignals: number;
  unattributedNotificationOutcomes: number;
}): UnrecoverableGapReportItem[] {
  const gaps: UnrecoverableGapReportItem[] = [];
  const auditMap = new Map(params.sourceTablesAudit.map((a) => [a.table, a]));

  const nhAudit = auditMap.get('notification_history');
  const parsedTradeNotifications = (params.notificationHistoryRows || []).filter((r) => {
    const p = parseTelegramNotificationMessage(r?.message);
    return p.kind === 'SIGNAL' || p.kind === 'OUTCOME';
  });

  if (!nhAudit?.exists || parsedTradeNotifications.length === 0) {
    gaps.push({
      code: 'TELEGRAM_DIRECT_DISPATCH_NOT_ARCHIVED',
      title: 'Historical Telegram signal & TP/SL closure alerts sent without DB archival',
      description:
        'Live watcher signal alerts (dispatchTradeAlert) and outcome alerts (TAKE PROFIT HIT / STOP LOSS HIT / TP1 / TP2) are sent directly to api.telegram.org/bot.../sendMessage without writing rows to notification_history. Telegram Bot API has no outbound message history endpoint, so Telegram-only historical messages absent from watcher_evaluations, trade_learning, signal_fingerprints, signals, or execution_logs cannot be recovered from existing database tables.',
      affectedTables: ['notification_history', 'notification_logs'],
      recoverableFromCurrentDb: false,
      detectedCount: parsedTradeNotifications.length
    });
  }

  gaps.push({
    code: 'NOTIFICATION_LOGS_NO_PAYLOAD_OR_USER',
    title: 'notification_logs lacks user_id, symbol, and message text',
    description:
      'public.notification_logs only records (id, type, status, reason, timestamp) for pipeline telemetry and cannot reconstruct individual user trade signals or TP/SL messages.',
    affectedTables: ['notification_logs'],
    recoverableFromCurrentDb: false,
    detectedCount: auditMap.get('notification_logs')?.rowCount || 0
  });

  gaps.push({
    code: 'WATCHERS_OVERWRITTEN_HISTORICAL_STATE',
    title: 'watchers table stores only the latest active/last signal per watcher',
    description:
      'watchers.active_trade_id, entry_price, stop_loss, take_profit, opened_at, closed_at, and last_signal_data are overwritten on each subsequent trade; older signals lacking watcher_evaluations, signal_fingerprints, or trade_learning rows cannot be reconstructed from watchers alone.',
    affectedTables: ['watchers', 'signal_fingerprints'],
    recoverableFromCurrentDb: false
  });

  if (params.unresolvedTrades.length > 0) {
    gaps.push({
      code: 'SIGNALS_WITHOUT_DATABASE_OUTCOME',
      title: 'Discovered historical signals with no matching outcome record in DB',
      description:
        'These signals exist in signal tables (e.g., watcher_evaluations, signal_fingerprints, signals, or execution_logs) but have no matching closure record in trade_learning, notification_history, or execution_logs. Any closure sent exclusively on Telegram cannot be recovered without Telegram chat export import.',
      affectedTables: ['watcher_evaluations', 'signal_fingerprints', 'trade_learning', 'notification_history'],
      recoverableFromCurrentDb: false,
      detectedCount: params.unresolvedTrades.length
    });
  }

  if (params.unmatchedOutcomes.length > 0) {
    gaps.push({
      code: 'OUTCOMES_WITHOUT_SIGNAL_LINEAGE',
      title: 'Completed outcomes or closure notifications with no matching signal row',
      description:
        'Outcome records exist in trade_learning, notification_history, or execution_logs without a matching signal record in signal tables.',
      affectedTables: ['trade_learning', 'notification_history', 'execution_logs'],
      recoverableFromCurrentDb: false,
      detectedCount: params.unmatchedOutcomes.length
    });
  }

  if (params.unattributedNotificationSignals > 0 || params.unattributedNotificationOutcomes > 0) {
    gaps.push({
      code: 'ORPHANED_OR_BROADCAST_NOTIFICATIONS',
      title: 'Notifications without unique user attribution',
      description:
        'Some notification_history rows target broadcast/unlinked recipients that cannot be mapped unambiguously to a single auth user without guessing.',
      affectedTables: ['notification_history'],
      recoverableFromCurrentDb: false,
      detectedCount: params.unattributedNotificationSignals + params.unattributedNotificationOutcomes
    });
  }

  return gaps;
}

function buildPerUserBreakdown(
  reconciledTrades: ReconciledTradeRecord[],
  unmatchedOutcomes: UnmatchedOutcomeReportItem[]
) {
  const map = new Map<
    string,
    {
      userId: string;
      discoveredSignals: number;
      matchedTrades: number;
      wins: number;
      losses: number;
      partials: number;
      open: number;
      cancelled: number;
      unresolved: number;
      needsReview: number;
      unmatchedOutcomes: number;
    }
  >();

  const ensure = (uid: string) => {
    if (!map.has(uid)) {
      map.set(uid, {
        userId: uid,
        discoveredSignals: 0,
        matchedTrades: 0,
        wins: 0,
        losses: 0,
        partials: 0,
        open: 0,
        cancelled: 0,
        unresolved: 0,
        needsReview: 0,
        unmatchedOutcomes: 0
      });
    }
    return map.get(uid)!;
  };

  for (const t of reconciledTrades) {
    const bucket = ensure(t.userId || 'UNATTRIBUTED');
    bucket.discoveredSignals++;
    switch (t.reconciliationStatus) {
      case 'WIN':
        bucket.wins++;
        bucket.matchedTrades++;
        break;
      case 'LOSS':
        bucket.losses++;
        bucket.matchedTrades++;
        break;
      case 'PARTIAL':
        bucket.partials++;
        bucket.matchedTrades++;
        break;
      case 'CANCELLED':
        bucket.cancelled++;
        bucket.matchedTrades++;
        break;
      case 'OPEN':
        bucket.open++;
        break;
      case 'UNRESOLVED':
        bucket.unresolved++;
        break;
      case 'NEEDS_REVIEW':
        bucket.needsReview++;
        break;
    }
  }

  for (const u of unmatchedOutcomes) {
    const bucket = ensure(u.userId || 'UNATTRIBUTED');
    bucket.unmatchedOutcomes++;
  }

  return Array.from(map.values()).sort((a, b) => b.discoveredSignals - a.discoveredSignals);
}

// ============================================================================
// Public Orchestrator & Report Retrieval
// ============================================================================

export async function runHistoricalReconciliation(
  options: RunHistoricalReconciliationOptions
): Promise<HistoricalReconciliationReport> {
  const startedAt = new Date().toISOString();
  const runId = crypto.randomUUID();
  const runMode: 'RECONCILIATION' | 'DRY_RUN' = options.dryRun ? 'DRY_RUN' : 'RECONCILIATION';
  const maxRows = options.maxRowsPerTable || 25000;

  const [
    watchersProbe,
    evaluationsProbe,
    fingerprintsProbe,
    signalsProbe,
    tradeLearningProbe,
    executionLogsProbe,
    notificationHistoryProbe,
    notificationLogsProbe,
    reconciliationAlertsProbe,
    profilesProbe,
    telegramConnProbe
  ] = await Promise.all([
    probeAndFetchTable(options.supabase, 'watchers', maxRows),
    probeAndFetchTable(options.supabase, 'watcher_evaluations', maxRows),
    probeAndFetchTable(options.supabase, 'signal_fingerprints', maxRows),
    probeAndFetchTable(options.supabase, 'signals', maxRows),
    probeAndFetchTable(options.supabase, 'trade_learning', maxRows),
    probeAndFetchTable(options.supabase, 'execution_logs', maxRows),
    probeAndFetchTable(options.supabase, 'notification_history', maxRows),
    probeAndFetchTable(options.supabase, 'notification_logs', maxRows),
    probeAndFetchTable(options.supabase, 'reconciliation_alerts', maxRows),
    probeAndFetchTable(options.supabase, 'profiles', maxRows),
    probeAndFetchTable(options.supabase, 'telegram_connections', maxRows)
  ]);

  const sourceTablesAudit: TableSchemaAudit[] = [
    watchersProbe.audit,
    evaluationsProbe.audit,
    fingerprintsProbe.audit,
    signalsProbe.audit,
    tradeLearningProbe.audit,
    executionLogsProbe.audit,
    notificationHistoryProbe.audit,
    notificationLogsProbe.audit,
    reconciliationAlertsProbe.audit,
    profilesProbe.audit,
    telegramConnProbe.audit
  ];

  const discovery = discoverSignalsAndOutcomesFromSnapshot({
    watchers: watchersProbe.rows,
    watcherEvaluations: evaluationsProbe.rows,
    signalFingerprints: fingerprintsProbe.rows,
    signals: signalsProbe.rows,
    tradeLearning: tradeLearningProbe.rows,
    executionLogs: executionLogsProbe.rows,
    notificationHistory: notificationHistoryProbe.rows,
    notificationLogs: notificationLogsProbe.rows,
    reconciliationAlerts: reconciliationAlertsProbe.rows,
    profiles: profilesProbe.rows,
    telegramConnections: telegramConnProbe.rows,
    userIdFilter: options.userIdFilter || null
  });

  const reconciled = reconcileHistoricalSignalsAndOutcomes(discovery.rawSignals, discovery.rawOutcomes);
  const completedAt = new Date().toISOString();

  const winCount = reconciled.reconciledTrades.filter((t) => t.reconciliationStatus === 'WIN').length;
  const lossCount = reconciled.reconciledTrades.filter((t) => t.reconciliationStatus === 'LOSS').length;
  const partialTradesCount = reconciled.reconciledTrades.filter((t) => t.reconciliationStatus === 'PARTIAL').length;
  const openTradesCount = reconciled.reconciledTrades.filter((t) => t.reconciliationStatus === 'OPEN').length;
  const cancelledTradesCount = reconciled.reconciledTrades.filter((t) => t.reconciliationStatus === 'CANCELLED').length;

  const summary = {
    discoveredSignalsCount: reconciled.reconciledTrades.length,
    rawSignalRowsCount: discovery.rawSignals.length,
    discoveredOutcomesCount: discovery.rawOutcomes.length,
    matchedTradesCount: reconciled.matchedTrades.length,
    unmatchedOutcomesCount: reconciled.unmatchedOutcomes.length,
    ambiguousMatchesCount: reconciled.ambiguousMatches.length,
    unresolvedTradesCount: reconciled.unresolvedTrades.length,
    openTradesCount,
    cancelledTradesCount,
    partialTradesCount,
    winCount,
    lossCount
  };

  const perUserBreakdown = buildPerUserBreakdown(reconciled.reconciledTrades, reconciled.unmatchedOutcomes);
  const unrecoverableGaps = buildUnrecoverableGapsReport({
    sourceTablesAudit,
    notificationHistoryRows: notificationHistoryProbe.rows,
    unmatchedOutcomes: reconciled.unmatchedOutcomes,
    unresolvedTrades: reconciled.unresolvedTrades,
    unattributedNotificationSignals: discovery.unattributedNotificationSignals,
    unattributedNotificationOutcomes: discovery.unattributedNotificationOutcomes
  });

  const reportWithoutPersistence: Omit<HistoricalReconciliationReport, 'persistenceStatus'> = {
    runId,
    runMode,
    startedAt,
    completedAt,
    sourceTablesAudit,
    summary,
    perUserBreakdown,
    discoveredSignals: reconciled.reconciledTrades,
    matchedTrades: reconciled.matchedTrades,
    unmatchedOutcomes: reconciled.unmatchedOutcomes,
    ambiguousMatches: reconciled.ambiguousMatches,
    unresolvedTrades: reconciled.unresolvedTrades,
    unrecoverableGaps
  };

  const persistenceStatus = await persistReconciliationResults({
    supabase: options.supabase,
    runId,
    runMode,
    startedAt,
    completedAt,
    triggeredByUserId: options.triggeredByUserId,
    triggeredByEmail: options.triggeredByEmail,
    reconciledTrades: reconciled.reconciledTrades,
    reportWithoutPersistence
  });

  return {
    ...reportWithoutPersistence,
    persistenceStatus
  };
}

export async function getStoredReconciliationReport(
  supabase: any,
  options?: { runId?: string | null; userIdFilter?: string | null }
): Promise<{
  schemaReady: boolean;
  latestRun: any | null;
  recentRuns: any[];
  trades: any[];
  eventsCount: number;
  error?: string;
}> {
  if (!supabase || typeof supabase.from !== 'function') {
    return { schemaReady: false, latestRun: null, recentRuns: [], trades: [], eventsCount: 0, error: 'Supabase unavailable' };
  }

  try {
    const { data: runs, error: runsErr } = await supabase
      .from('backtest_import_runs')
      .select('*')
      .order('started_at', { ascending: false })
      .limit(10);

    if (runsErr) {
      return {
        schemaReady: !isMissingTableError(runsErr),
        latestRun: null,
        recentRuns: [],
        trades: [],
        eventsCount: 0,
        error: runsErr.message
      };
    }

    const recentRuns = runs || [];
    const targetRun = options?.runId
      ? recentRuns.find((r: any) => r.id === options.runId) || recentRuns[0] || null
      : recentRuns[0] || null;

    let tradesQuery = supabase
      .from('backtest_trades')
      .select('*')
      .eq('source_type', 'HISTORICAL_RECONCILED')
      .order('entry_timestamp', { ascending: false })
      .limit(1000);

    if (options?.userIdFilter) {
      tradesQuery = tradesQuery.eq('user_id', options.userIdFilter);
    }

    const { data: trades, error: tradesErr } = await tradesQuery;
    if (tradesErr) {
      return {
        schemaReady: false,
        latestRun: targetRun,
        recentRuns,
        trades: [],
        eventsCount: 0,
        error: tradesErr.message
      };
    }

    const { count: eventsCount } = await supabase
      .from('backtest_trade_events')
      .select('*', { count: 'exact', head: true });

    return {
      schemaReady: true,
      latestRun: targetRun,
      recentRuns,
      trades: trades || [],
      eventsCount: eventsCount || 0
    };
  } catch (err: any) {
    return {
      schemaReady: false,
      latestRun: null,
      recentRuns: [],
      trades: [],
      eventsCount: 0,
      error: err?.message || String(err)
    };
  }
}
