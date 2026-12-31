import {
  getMaxDeparturePips,
  validateZoneProximityAndStopLoss,
  ZoneProximityAndSlResult
} from './structural-stop-loss.js';
import { MARKET_DATA_PROVIDER_LIMITS } from './market-data-gateway.js';
import { MarkedZone, normalizeCandleTimestamp } from './zone-engine.js';

export type ExecutionWindowStatus = 'OPEN' | 'EXPIRED_LATE_ENTRY' | 'SL_TOO_WIDE' | 'STALE_FEED';

export interface ExecutionWindowAssessment {
  status: ExecutionWindowStatus;
  canExecute: boolean;
  shouldExpireZone: boolean;
  reason?: string;
  departurePips: number;
  maxDeparturePips: number;
  feedAgeMs?: number;
  cacheAgeMs?: number;
  proximity?: ZoneProximityAndSlResult;
}

export function timeframeToMs(timeframe?: string): number {
  const tf = String(timeframe || 'M5').toUpperCase().trim();
  switch (tf) {
    case 'M1':
    case '1M':
      return 60 * 1000;
    case 'M5':
    case '5M':
      return 5 * 60 * 1000;
    case 'M15':
    case '15M':
      return 15 * 60 * 1000;
    case 'M30':
    case '30M':
      return 30 * 60 * 1000;
    case 'H1':
    case '1H':
      return 60 * 60 * 1000;
    case 'H2':
    case '2H':
      return 2 * 60 * 60 * 1000;
    case 'H4':
    case '4H':
      return 4 * 60 * 60 * 1000;
    case 'D1':
    case '1D':
      return 24 * 60 * 60 * 1000;
    case 'W1':
    case '1W':
      return 7 * 24 * 60 * 60 * 1000;
    default:
      return 5 * 60 * 1000;
  }
}

function resolvePipSize(symbol?: string, price?: number): number {
  const sym = String(symbol || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (sym.includes('NAS') || sym.includes('NDX') || sym.includes('US100') || sym.includes('US30') || sym.includes('SPX') || sym.includes('SP500') || sym.includes('US500')) {
    return 1.0;
  }
  if (sym.includes('XAU') || sym.includes('GOLD') || sym.includes('XAG') || sym.includes('SILVER') || sym.includes('JPY')) {
    return 0.01;
  }
  if (typeof price === 'number' && price > 50) return 0.01;
  return 0.0001;
}

/**
 * Evaluates whether a confirmed zone's execution window is currently open using:
 *  1. Feed/cache freshness guard (prevents stale/delayed prices from triggering entries
 *     without falsely expiring a valid zone).
 *  2. Exact existing proximity & stop-loss validation (preserves max allowable departure
 *     such as 8.8 pips on EURUSD M5 and rejects chasing / wide SL).
 */
export function assessExecutionWindow(params: {
  direction: 'BUY' | 'SELL';
  currentPrice: number;
  zone: { low: number; high: number; invalidationLevel: number; type?: string; direction?: string };
  timeframe?: string;
  symbol?: string;
  atr?: number;
  candleTimestamp?: string | number | null;
  cacheAgeMs?: number;
  nowMs?: number;
  maxCacheAgeMs?: number;
  maxCandleAgeMs?: number;
}): ExecutionWindowAssessment {
  const tf = String(params.timeframe || 'M5').toUpperCase().trim();
  const sym = String(params.symbol || '').toUpperCase();
  const nowMs = typeof params.nowMs === 'number' && Number.isFinite(params.nowMs) ? params.nowMs : Date.now();
  const tfMs = timeframeToMs(tf);
  const pipSize = resolvePipSize(sym, params.currentPrice);
  const effectiveAtr = params.atr && params.atr > 0 ? params.atr : params.currentPrice * (sym.includes('JPY') ? 0.0005 : 0.0005);
  const maxDeparturePips = getMaxDeparturePips(tf, sym, effectiveAtr, params.currentPrice);

  const rawDeparture =
    params.direction === 'SELL'
      ? Math.max(0, params.zone.low - params.currentPrice)
      : Math.max(0, params.currentPrice - params.zone.high);
  const departurePips = rawDeparture / pipSize;

  // 1. Validate cache freshness when supplied
  const defaultMaxCacheAgeMs = MARKET_DATA_PROVIDER_LIMITS.timeframeTtlMs[tf] ?? 90 * 1000;
  const maxCacheAgeMs = typeof params.maxCacheAgeMs === 'number' ? params.maxCacheAgeMs : defaultMaxCacheAgeMs;
  if (typeof params.cacheAgeMs === 'number' && Number.isFinite(params.cacheAgeMs) && params.cacheAgeMs > maxCacheAgeMs) {
    return {
      status: 'STALE_FEED',
      canExecute: false,
      shouldExpireZone: false,
      reason: `Delayed price feed rejected: cached ${tf} market data is ${Math.round(params.cacheAgeMs / 1000)}s old (max: ${Math.round(maxCacheAgeMs / 1000)}s). Deferring entry evaluation until fresh data arrives.`,
      departurePips,
      maxDeparturePips,
      cacheAgeMs: params.cacheAgeMs
    };
  }

  // 2. Validate latest candle timestamp freshness when supplied
  if (params.candleTimestamp !== undefined && params.candleTimestamp !== null && params.candleTimestamp !== '') {
    const normalizedIso = normalizeCandleTimestamp(params.candleTimestamp);
    const candleMs = normalizedIso ? Date.parse(normalizedIso) : NaN;
    if (Number.isFinite(candleMs)) {
      const feedAgeMs = Math.max(0, nowMs - candleMs);
      const defaultGraceMs = Math.min(Math.max(120 * 1000, tfMs * 0.5), 600 * 1000);
      const maxCandleAgeMs = typeof params.maxCandleAgeMs === 'number' ? params.maxCandleAgeMs : tfMs + defaultGraceMs;
      if (feedAgeMs > maxCandleAgeMs) {
        return {
          status: 'STALE_FEED',
          canExecute: false,
          shouldExpireZone: false,
          reason: `Delayed price feed rejected: latest ${tf} candle (${normalizedIso}) is ${Math.round(feedAgeMs / 1000)}s old (max: ${Math.round(maxCandleAgeMs / 1000)}s). Preventing stale entry.`,
          departurePips,
          maxDeparturePips,
          feedAgeMs,
          cacheAgeMs: params.cacheAgeMs
        };
      }
    }
  }

  // 3. Enforce exact existing proximity & structural SL protection (zero widening)
  const proximity = validateZoneProximityAndStopLoss(
    params.direction,
    params.currentPrice,
    params.zone,
    tf,
    sym,
    params.atr
  );

  if (proximity.isLateEntry) {
    return {
      status: 'EXPIRED_LATE_ENTRY',
      canExecute: false,
      shouldExpireZone: true,
      reason: proximity.lateReason || `Late entry rejected: Price moved ${departurePips.toFixed(1)} pips past marked zone (max: ${maxDeparturePips.toFixed(1)} pips).`,
      departurePips,
      maxDeparturePips,
      cacheAgeMs: params.cacheAgeMs,
      proximity
    };
  }

  if (proximity.isSlTooWide) {
    return {
      status: 'SL_TOO_WIDE',
      canExecute: false,
      shouldExpireZone: false,
      reason: `Stop loss distance (${proximity.slDistancePips?.toFixed(1) || '0.0'} pips) is too wide for ${tf}. Setup rejected.`,
      departurePips,
      maxDeparturePips,
      cacheAgeMs: params.cacheAgeMs,
      proximity
    };
  }

  return {
    status: 'OPEN',
    canExecute: true,
    shouldExpireZone: false,
    departurePips,
    maxDeparturePips,
    cacheAgeMs: params.cacheAgeMs,
    proximity
  };
}

/**
 * Transitions a zone whose execution window permanently closed (late entry departure)
 * into terminal EXPIRED state while preserving all historical tap/mitigation telemetry.
 */
export function expireZoneOnClosedEntryWindow(
  zone: MarkedZone,
  reason: string,
  expiredAtIso?: string | null
): MarkedZone {
  const closedAt = normalizeCandleTimestamp(expiredAtIso) || new Date().toISOString();
  return {
    ...zone,
    status: 'EXPIRED',
    isFresh: false,
    isInvalidated: true,
    isTerminal: true,
    tradeQualified: false,
    tradeBlockReason: reason,
    expiredAt: closedAt,
    expirationReason: reason,
    terminalAt: closedAt,
    terminalReason: reason
  };
}
