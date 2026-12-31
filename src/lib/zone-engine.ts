import { Candle } from './strategy-engine.js';
import { MarketStructure, FVG, SwingLevel, extractMarketStructure } from './market-structure-engine.js';
import { CompilerOutput } from './strategy-compiler/types.js';
import {
  computeOrderBlockBounds,
  normalizeZoneBoundaryMode,
  ZoneBoundaryMode
} from './zone-settings.js';
import { computeFvgFillPercentage } from './strategy-modules/fair-value-gap.js';
import {
  evaluateOrderBlockOrigin,
  evaluateStructuralDisplacement
} from './strategy-modules/order-block.js';
import { getMaxDeparturePips } from './structural-stop-loss.js';

export type ZoneType =
  | 'SUPPORT'
  | 'RESISTANCE'
  | 'DEMAND'
  | 'SUPPLY'
  | 'BULLISH_FVG'
  | 'BEARISH_FVG'
  | 'BULLISH_ORDER_BLOCK'
  | 'BEARISH_ORDER_BLOCK'
  | 'SWING_LOW_LIQUIDITY'
  | 'SWING_HIGH_LIQUIDITY'
  | 'KEY_LEVEL';

export type ZoneStatus =
  | 'ACTIVE'
  | 'FRESH'
  | 'WAITING_FOR_RETEST'
  | 'WAITING_FOR_TAP'
  | 'ZONE_TAPPED'
  | 'AWAITING_REJECTION'
  | 'PARTIALLY_MITIGATED'
  | 'FULLY_MITIGATED'
  | 'CONFIRMED'
  | 'MITIGATED'
  | 'EXPIRED_WITHOUT_ENTRY'
  | 'INVALIDATED'
  | 'EXPIRED'
  | 'ARCHIVED'
  | 'NO_ZONE';

export type MitigationStatus =
  | 'FRESH'
  | 'TOUCHED_MINIMAL'
  | 'PARTIALLY_MITIGATED'
  | 'FULLY_MITIGATED'
  | 'INVALIDATED';

export type ZoneCategory = 'SUPPLY_DEMAND' | 'SUPPORT_RESISTANCE' | 'LIQUIDITY' | 'FVG';

export type ZoneSubType =
  | 'REVERSAL_ORIGIN'
  | 'BOS_ORIGIN'
  | 'CHOCH_ORIGIN'
  | 'CONTINUATION'
  | 'CONSOLIDATION_BASE'
  | 'SUPPORT_LEVEL'
  | 'RESISTANCE_LEVEL'
  | 'LIQUIDITY_POOL';

export interface ZoneMitigationMetrics {
  mitigationStatus: MitigationStatus;
  mitigationPct: number; // 0..100
  maxWickPenetrationPct: number; // 0..100
  maxBodyPenetrationPct: number; // 0..100
  filledPercentage?: number; // 0..1 (FVGs)
  firstTapTime: string | null;
  lastTapTime: string | null;
  tapCount: number;
  firstTapIndex: number;
  barsSinceTap: number;
  barsSinceOrigin: number;
  closedBeyondMidpoint: boolean;
  closedBeyondInvalidation: boolean;
  invalidationTime: string | null;
  invalidationPrice: number | null;
  isMitigated: boolean;
  isInvalidated: boolean;
}

export interface ZoneEvaluationOptions {
  maxDepartureAtrMultiplier?: number;
  maxDepartureMinPips?: number;
  maxWaitingBarsAfterTap?: number;
  timeframe?: string;
  pair?: string;
  hasFormingCandle?: boolean;
}

export const ZONE_LIFECYCLE_DEFAULTS = {
  maxDepartureAtrMultiplier: 3.0,
  maxDepartureMinPips: 30,
  defaultMaxWaitingBarsAfterTap: 12,
  obPartialWickPct: 25,
  obPartialBodyPct: 20,
  obFullBodyPct: 85,
  obFullWickPct: 100,
  obFullMidpointBodyPct: 65,
  obFullTapCountThreshold: 3,
  obFullTapMitigationPct: 60,
  fvgPartialFillRatio: 0.25,
  fvgFullFillRatio: 0.85,
  liquidityPartialWickPct: 35,
  liquidityFullWickPct: 100,
  liquidityFullBodyPct: 75,
  srPartialTapCount: 2,
  srPartialBodyPct: 40,
  srFullTapCount: 4,
  srFullBodyPct: 90
} as const;

export interface MarkedZone {
  id: string;
  zoneKey?: string;
  symbol?: string;
  type: ZoneType;
  direction: 'BUY' | 'SELL';
  high: number;
  low: number;
  invalidationLevel: number;
  strength: number; // 0 to 100
  createdAt: string;
  createdCandleTime?: string;
  originCandleTime?: string;
  displacementCandleTime?: string;
  displacementIndex?: number;
  tappedAt?: string | null;
  firstTapTime?: string | null;
  lastTapTime?: string | null;
  tapCount: number;
  status: ZoneStatus;
  mitigationStatus?: MitigationStatus;
  mitigationPct?: number;
  maxWickPenetrationPct?: number;
  maxBodyPenetrationPct?: number;
  filledPercentage?: number;
  closedBeyondMidpoint?: boolean;
  closedBeyondInvalidation?: boolean;
  barsSinceTap?: number;
  barsSinceOrigin?: number;
  isMitigated?: boolean;
  isInvalidated?: boolean;
  expiredAt?: string | null;
  expirationReason?: string | null;
  invalidatedAt?: string | null;
  invalidationReason?: string | null;
  reasoning: string;
  candleIndex?: number;
  timeframe?: string;
  evidence?: string[];
  originCandle?: string;
  htfTrend?: 'BULLISH' | 'BEARISH' | 'SIDEWAYS';
  htfTimeframe?: string;
  htfReason?: string;
  zoneBoundaryMode?: ZoneBoundaryMode;
  displacementOrigin?: DisplacementOrigin;
  zoneCategory?: ZoneCategory;
  zoneSubType?: ZoneSubType;
  causedBos?: boolean;
  causedChoch?: boolean;
  isContinuation?: boolean;
  isFresh?: boolean;
  originBaseCount?: number;
  originBaseStartTimestamp?: string;
  tradeQualified?: boolean;
  tradeQualityScore?: number;
  tradeBlockReason?: string | null;
  htfAligned?: boolean;
  strategyEligible?: boolean;
  isTerminal?: boolean;
  terminalAt?: string | null;
  terminalReason?: string | null;
  lastSeenAt?: string;
  lifecycleVersion?: number;
  originType?: 'OPPOSING_CANDLE' | 'SMALL_BODY_PIVOT' | 'CONSOLIDATION_BASE' | 'REJECTED';
  createdFvg?: boolean;
  displacementQuality?: {
    bodyToRangeRatio: number;
    closePositionPct: number;
    directionalConsistency: number;
    consecutiveDirectionalBars: number;
    displacementAtrRatio: number;
    hasStructuralBreak: boolean;
    causedBos: boolean;
    causedChoch: boolean;
    createdFvg: boolean;
  };
  geminiValidation?: {
    valid: boolean;
    qualityAssessment: 'STRONG' | 'MODERATE' | 'WEAK' | 'INVALID' | 'UNAVAILABLE';
    confidenceDelta: number;
    reasoning: string;
    redFlags: string[];
    evidenceHash: string;
    usedCache: boolean;
    validatedAt: string;
  };
  markedZones?: MarkedZone[];
  srLevels?: MarkedZone[];
}

export interface SupplyDemandDiscoveryResult {
  primaryZone: MarkedZone | null;
  candidates: MarkedZone[];
  supplyZones: MarkedZone[];
  demandZones: MarkedZone[];
  allZones: MarkedZone[];
  srLevels: MarkedZone[];
}

export interface DisplacementOrigin {
  timestamp: string;
  direction: 'BULLISH' | 'BEARISH';
  high: number;
  low: number;
  atr: number;
  magnitude: number;
  bodyRatio: number;
  priorZoneId: string;
  invalidationReason: string;
}

export interface ZoneEvaluationResult {
  status: ZoneStatus;
  isTapped: boolean;
  isInvalidated: boolean;
  isRejected?: boolean;
  rejectionReason?: string;
  reason: string;
  updatedZone: MarkedZone;
  displacementOrigin?: DisplacementOrigin;
}

export interface RejectedZoneRecord {
  id?: string;
  low: number;
  high: number;
  direction?: 'BUY' | 'SELL';
  rejectedAt: number; // timestamp ms
  reason: string;
}

// In-memory registry of recently rejected zones per watcher
const watcherRejectedZonesMap: Map<string, RejectedZoneRecord[]> = 
  (globalThis as any).__watcherRejectedZonesMap || new Map();
(globalThis as any).__watcherRejectedZonesMap = watcherRejectedZonesMap;

/**
 * Records a zone as rejected by quality control features so the watcher
 * will not re-select or dwell on this level again.
 */
export function recordRejectedZone(watcherId: string, zone: MarkedZone, reason: string): void {
  if (!watcherId || !zone) return;
  const existing = watcherRejectedZonesMap.get(watcherId) || [];
  const now = Date.now();
  // Keep records for 4 hours
  const pruned = existing.filter(r => now - r.rejectedAt < 4 * 60 * 60 * 1000);
  pruned.push({
    low: zone.low,
    high: zone.high,
    direction: zone.direction,
    rejectedAt: now,
    reason
  });
  watcherRejectedZonesMap.set(watcherId, pruned);
  console.log(`[ZONE REJECTION REGISTRY] Watcher ${watcherId}: Registered rejected zone [${zone.low} - ${zone.high}] (${zone.direction}). Total active rejected levels: ${pruned.length}. Reason: ${reason}`);
}

/**
 * Returns active rejected zone records for a watcher.
 */
export function getRejectedZones(watcherId: string): RejectedZoneRecord[] {
  if (!watcherId) return [];
  const existing = watcherRejectedZonesMap.get(watcherId) || [];
  const now = Date.now();
  const pruned = existing.filter(r => now - r.rejectedAt < 4 * 60 * 60 * 1000);
  if (pruned.length !== existing.length) {
    watcherRejectedZonesMap.set(watcherId, pruned);
  }
  return pruned;
}

/**
 * Clears the rejected zone history for a watcher.
 */
export function clearRejectedZones(watcherId: string): void {
  if (watcherId) watcherRejectedZonesMap.delete(watcherId);
}

/**
 * Normalizes a market candle timestamp into canonical UTC ISO-8601 format.
 * Returns null if missing or unparseable (never substitutes server scan time).
 */
export function normalizeCandleTimestamp(raw?: string | number | Date | null): string | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (raw instanceof Date) {
    return Number.isNaN(raw.getTime()) ? null : raw.toISOString();
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const ms = raw < 1e12 ? raw * 1000 : raw;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  const str = String(raw).trim();
  if (!str) return null;
  // Twelve Data returns "YYYY-MM-DD HH:mm:ss" in UTC without 'T' or 'Z'
  const twelveDataMatch = str.match(/^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})$/);
  const candidate = twelveDataMatch ? `${twelveDataMatch[1]}T${twelveDataMatch[2]}Z` : str;
  const parsed = new Date(candidate);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function getTimestampMs(raw?: string | number | Date | null): number {
  const iso = normalizeCandleTimestamp(raw);
  if (!iso) return NaN;
  return new Date(iso).getTime();
}

/**
 * Returns timeframe-aware maximum number of fully closed candles a tapped zone may wait
 * for valid price-action rejection before expiring.
 */
export function getMaxWaitingBarsAfterTap(timeframe?: string): number {
  const tf = normalizeZoneTimeframe(timeframe);
  switch (tf) {
    case 'M1':
      return 20;
    case 'M5':
      return 12;
    case 'M15':
      return 10;
    case 'M30':
      return 8;
    case 'H1':
      return 8;
    case 'H4':
      return 6;
    case 'D1':
      return 5;
    case 'W1':
      return 4;
    default:
      return ZONE_LIFECYCLE_DEFAULTS.defaultMaxWaitingBarsAfterTap;
  }
}

export function isTerminalZoneStatus(status?: ZoneStatus | string | null): boolean {
  if (!status) return false;
  return (
    status === 'INVALIDATED' ||
    status === 'EXPIRED' ||
    status === 'EXPIRED_WITHOUT_ENTRY' ||
    status === 'FULLY_MITIGATED' ||
    status === 'MITIGATED' ||
    status === 'ARCHIVED'
  );
}

function resolveZonePipSize(pairOrId: string, refPrice: number): number {
  const zPair = (pairOrId || '').toUpperCase();
  const isIdxOrBigCrypto =
    zPair.includes('NAS') ||
    zPair.includes('US30') ||
    zPair.includes('SPX') ||
    zPair.includes('GER') ||
    zPair.includes('UK100') ||
    zPair.includes('BTC') ||
    refPrice >= 1000;
  if (isIdxOrBigCrypto) return 1.0;
  if (zPair.includes('JPY') || zPair.includes('XAU') || zPair.includes('GOLD') || zPair.includes('XAG') || zPair.includes('SILVER')) {
    return 0.01;
  }
  return refPrice > 10 ? 0.01 : 0.0001;
}

/**
 * Checks whether a single historical closed candle touches/overlaps the zone strictly
 * using that candle's own OHLC values (never live currentPrice).
 */
export function isCandleTouchingZone(
  zone: Pick<MarkedZone, 'low' | 'high' | 'direction' | 'invalidationLevel'>,
  candle: Candle
): boolean {
  if (!zone || !candle) return false;
  const upper = Math.max(Number(zone.high), Number(zone.low));
  const lower = Math.min(Number(zone.high), Number(zone.low));
  const cHigh = Number(candle.high);
  const cLow = Number(candle.low);
  if (!Number.isFinite(cHigh) || !Number.isFinite(cLow)) return false;

  if (zone.direction === 'SELL') {
    return cHigh >= lower;
  }
  if (zone.direction === 'BUY') {
    return cLow <= upper;
  }
  return cLow <= upper && cHigh >= lower;
}

/**
 * Builds a deterministic canonical zone identity key from symbol, timeframe, direction,
 * zone type, and actual origin candle timestamp.
 */
export function buildDeterministicZoneKey(
  symbol: string,
  timeframe: string,
  direction: string,
  type: ZoneType,
  originCandleTime?: string | number | null
): string {
  const cleanSym = (symbol || 'MARKET').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const cleanTf = normalizeZoneTimeframe(timeframe) || 'M5';
  const cleanDir = (direction || 'BUY').toUpperCase().trim();
  const cleanType = (type || 'KEY_LEVEL').toUpperCase().trim();
  const originIso = normalizeCandleTimestamp(originCandleTime) || 'UNKNOWN_ORIGIN';
  return `${cleanSym}|${cleanTf}|${cleanDir}|${cleanType}|${originIso}`;
}

/**
 * Generates a deterministic zone identifier (no Date.now() or Math.random()).
 */
export function generateZoneId(
  pair: string,
  type: ZoneType,
  direction: string,
  timeframe?: string,
  originCandleTime?: string | number | null
): string {
  const cleanPair = (pair || 'MARKET').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const cleanTf = normalizeZoneTimeframe(timeframe) || 'M5';
  const cleanDir = (direction || 'BUY').toLowerCase().replace(/[^a-z]/g, '');
  const cleanType = (type || 'zone').toLowerCase().replace(/[^a-z0-9]+/g, '_');
  const originIso = normalizeCandleTimestamp(originCandleTime);
  const originSlug = originIso
    ? originIso.replace(/[-:.]/g, '').replace('T', '_').replace('Z', 'Z')
    : 'origin_unknown';
  return `zone_${cleanPair}_${cleanTf}_${cleanDir}_${cleanType}_${originSlug}`;
}

/**
 * Computes 1D price-interval Intersection-over-Union (IoU) between two zones.
 * Returns 0 when disjoint and 1 when boundaries are identical.
 */
export function computeZoneIoU(
  a: Pick<MarkedZone, 'low' | 'high'>,
  b: Pick<MarkedZone, 'low' | 'high'>
): number {
  const aLow = Math.min(Number(a.low), Number(a.high));
  const aHigh = Math.max(Number(a.low), Number(a.high));
  const bLow = Math.min(Number(b.low), Number(b.high));
  const bHigh = Math.max(Number(b.low), Number(b.high));

  const intersection = Math.max(0, Math.min(aHigh, bHigh) - Math.max(aLow, bLow));
  if (intersection <= 0) return 0;
  const union = Math.max(aHigh, bHigh) - Math.min(aLow, bLow);
  if (union <= 0) return 0;
  return Number((intersection / union).toFixed(4));
}

/**
 * Strict zone duplicate detection:
 * 1. Exact deterministic zoneKey match is always a duplicate.
 * 2. Never merges bullish and bearish zones, different zone types, different timeframes,
 *    or different origin candles.
 * 3. Geometric overlap requires high IoU (>= 0.70) AND compatible identity so nearby
 *    distinct M5 zones (even a few pips apart) remain independently preserved.
 */
export function areZonesDuplicates(
  a: MarkedZone,
  b: MarkedZone,
  iouThreshold: number = 0.70
): boolean {
  if (!a || !b) return false;
  if (a.zoneKey && b.zoneKey && a.zoneKey === b.zoneKey) return true;
  if (a.direction !== b.direction) return false;
  if (a.type !== b.type) return false;

  const tfA = normalizeZoneTimeframe(a.timeframe);
  const tfB = normalizeZoneTimeframe(b.timeframe);
  if (tfA && tfB && tfA !== tfB) return false;

  const originA = normalizeCandleTimestamp(a.originCandleTime || a.createdCandleTime || a.originCandle);
  const originB = normalizeCandleTimestamp(b.originCandleTime || b.createdCandleTime || b.originCandle);
  if (originA && originB && originA !== originB) {
    // Distinct origin candles represent separate institutional zones even when close together
    return false;
  }

  return computeZoneIoU(a, b) >= iouThreshold;
}

/**
 * Computes zone-type-specific mitigation metrics strictly from chronologically ordered
 * closed post-origin candles using each candle's own OHLC values.
 */
export function computeZoneMitigation(
  zone: Pick<
    MarkedZone,
    | 'type'
    | 'direction'
    | 'high'
    | 'low'
    | 'invalidationLevel'
    | 'originCandleTime'
    | 'createdCandleTime'
    | 'originCandle'
    | 'displacementCandleTime'
    | 'firstTapTime'
    | 'lastTapTime'
    | 'tappedAt'
    | 'tapCount'
    | 'maxWickPenetrationPct'
    | 'maxBodyPenetrationPct'
    | 'mitigationPct'
    | 'filledPercentage'
    | 'closedBeyondMidpoint'
    | 'closedBeyondInvalidation'
    | 'mitigationStatus'
    | 'invalidatedAt'
  >,
  closedCandles: Candle[]
): ZoneMitigationMetrics {
  const upper = Math.max(Number(zone.high), Number(zone.low));
  const lower = Math.min(Number(zone.high), Number(zone.low));
  const zoneHeight = Math.max(0.000001, upper - lower);
  const midpoint = lower + zoneHeight * 0.5;
  const invLevel =
    zone.invalidationLevel !== undefined &&
    zone.invalidationLevel !== null &&
    Number.isFinite(Number(zone.invalidationLevel))
      ? Number(zone.invalidationLevel)
      : zone.direction === 'BUY'
      ? lower - zoneHeight * 0.5
      : upper + zoneHeight * 0.5;

  const sortedClosed = [...(closedCandles || [])].sort(
    (a, b) => getTimestampMs(a.timestamp) - getTimestampMs(b.timestamp)
  );

  // Use displacementCandleTime (when available) so the origin & displacement bars do not self-tap;
  // otherwise use originCandleTime / createdCandleTime.
  const refOriginIso = normalizeCandleTimestamp(
    zone.displacementCandleTime || zone.originCandleTime || zone.createdCandleTime || zone.originCandle
  );
  const refOriginMs = refOriginIso ? new Date(refOriginIso).getTime() : NaN;

  const originStartIso = normalizeCandleTimestamp(
    zone.originCandleTime || zone.createdCandleTime || zone.originCandle || zone.displacementCandleTime
  );
  const originStartMs = originStartIso ? new Date(originStartIso).getTime() : NaN;

  const postCandles: Candle[] = [];
  let barsSinceOrigin = 0;

  for (const c of sortedClosed) {
    const cMs = getTimestampMs(c.timestamp);
    if (!Number.isNaN(originStartMs) && !Number.isNaN(cMs) && cMs > originStartMs) {
      barsSinceOrigin++;
    }
    if (!Number.isNaN(refOriginMs) && !Number.isNaN(cMs) && cMs <= refOriginMs) {
      continue;
    }
    postCandles.push(c);
  }

  // Carry forward previously persisted maxima monotonically (a consumed zone never resets to FRESH)
  let maxWickPenetrationPct = Math.max(0, Math.min(100, Number(zone.maxWickPenetrationPct ?? 0)));
  let maxBodyPenetrationPct = Math.max(0, Math.min(100, Number(zone.maxBodyPenetrationPct ?? 0)));
  let closedBeyondMidpoint = Boolean(zone.closedBeyondMidpoint);
  let closedBeyondInvalidation = Boolean(zone.closedBeyondInvalidation);
  let invalidationTime: string | null = normalizeCandleTimestamp(zone.invalidatedAt);
  let invalidationPrice: number | null = null;
  let firstTapTime: string | null = normalizeCandleTimestamp(zone.firstTapTime || zone.tappedAt);
  let lastTapTime: string | null = normalizeCandleTimestamp(zone.lastTapTime || zone.tappedAt);
  let tapCount = 0;
  let firstTapIndex = -1;
  let lastTapIndex = -1;
  let filledPercentage: number | undefined =
    typeof zone.filledPercentage === 'number' ? Math.max(0, Math.min(1, zone.filledPercentage)) : undefined;

  const isFvg = zone.type === 'BULLISH_FVG' || zone.type === 'BEARISH_FVG';
  const isLiquidity = zone.type === 'SWING_LOW_LIQUIDITY' || zone.type === 'SWING_HIGH_LIQUIDITY';
  const isSr = zone.type === 'SUPPORT' || zone.type === 'RESISTANCE' || zone.type === 'KEY_LEVEL';

  if (isFvg) {
    const fvgFill = computeFvgFillPercentage(
      zone.type === 'BULLISH_FVG' ? 'BULLISH_FVG' : 'BEARISH_FVG',
      upper,
      lower,
      postCandles
    );
    filledPercentage = Math.max(filledPercentage ?? 0, fvgFill.filledPercentage);
    maxWickPenetrationPct = Math.max(maxWickPenetrationPct, filledPercentage * 100);
    if (fvgFill.tapCount > 0) {
      tapCount = fvgFill.tapCount;
      firstTapIndex = fvgFill.firstTapIndex;
      const fvgFirstIso = normalizeCandleTimestamp(fvgFill.firstTapTime);
      const fvgLastIso = normalizeCandleTimestamp(fvgFill.lastTapTime);
      if (fvgFirstIso && (!firstTapTime || getTimestampMs(fvgFirstIso) < getTimestampMs(firstTapTime))) {
        firstTapTime = fvgFirstIso;
      }
      if (fvgLastIso && (!lastTapTime || getTimestampMs(fvgLastIso) > getTimestampMs(lastTapTime))) {
        lastTapTime = fvgLastIso;
      }
    }
  }

  for (let i = 0; i < postCandles.length; i++) {
    const c = postCandles[i];
    const cOpen = Number(c.open);
    const cHigh = Number(c.high);
    const cLow = Number(c.low);
    const cClose = Number(c.close);
    const cIso = normalizeCandleTimestamp(c.timestamp);

    if (zone.direction === 'BUY') {
      if (cClose < invLevel && !closedBeyondInvalidation) {
        closedBeyondInvalidation = true;
        invalidationTime = cIso;
        invalidationPrice = cClose;
      }
      if (cLow <= upper) {
        if (!isFvg) {
          tapCount++;
          if (firstTapIndex === -1) firstTapIndex = i;
          lastTapIndex = i;
          if (cIso && (!firstTapTime || getTimestampMs(cIso) < getTimestampMs(firstTapTime))) {
            firstTapTime = cIso;
          }
          if (cIso && (!lastTapTime || getTimestampMs(cIso) > getTimestampMs(lastTapTime))) {
            lastTapTime = cIso;
          }
        } else {
          lastTapIndex = i;
        }
        const bodyLow = Math.min(cOpen, cClose);
        const wickPct = Math.max(0, Math.min(100, ((upper - cLow) / zoneHeight) * 100));
        const bodyPct = Math.max(0, Math.min(100, ((upper - bodyLow) / zoneHeight) * 100));
        maxWickPenetrationPct = Math.max(maxWickPenetrationPct, wickPct);
        maxBodyPenetrationPct = Math.max(maxBodyPenetrationPct, bodyPct);
        if (cClose < midpoint) closedBeyondMidpoint = true;
      }
    } else {
      if (cClose > invLevel && !closedBeyondInvalidation) {
        closedBeyondInvalidation = true;
        invalidationTime = cIso;
        invalidationPrice = cClose;
      }
      if (cHigh >= lower) {
        if (!isFvg) {
          tapCount++;
          if (firstTapIndex === -1) firstTapIndex = i;
          lastTapIndex = i;
          if (cIso && (!firstTapTime || getTimestampMs(cIso) < getTimestampMs(firstTapTime))) {
            firstTapTime = cIso;
          }
          if (cIso && (!lastTapTime || getTimestampMs(cIso) > getTimestampMs(lastTapTime))) {
            lastTapTime = cIso;
          }
        } else {
          lastTapIndex = i;
        }
        const bodyHigh = Math.max(cOpen, cClose);
        const wickPct = Math.max(0, Math.min(100, ((cHigh - lower) / zoneHeight) * 100));
        const bodyPct = Math.max(0, Math.min(100, ((bodyHigh - lower) / zoneHeight) * 100));
        maxWickPenetrationPct = Math.max(maxWickPenetrationPct, wickPct);
        maxBodyPenetrationPct = Math.max(maxBodyPenetrationPct, bodyPct);
        if (cClose > midpoint) closedBeyondMidpoint = true;
      }
    }
  }

  // Ensure historical tapCount from persisted record never shrinks if older bars scroll out
  tapCount = Math.max(tapCount, Number(zone.tapCount || 0));

  let barsSinceTap = 0;
  if (firstTapTime) {
    const firstTapMs = getTimestampMs(firstTapTime);
    if (!Number.isNaN(firstTapMs)) {
      barsSinceTap = postCandles.filter(c => {
        const cm = getTimestampMs(c.timestamp);
        return !Number.isNaN(cm) && cm > firstTapMs;
      }).length;
    } else if (firstTapIndex >= 0) {
      barsSinceTap = Math.max(0, postCandles.length - 1 - firstTapIndex);
    }
  } else if (firstTapIndex >= 0) {
    barsSinceTap = Math.max(0, postCandles.length - 1 - firstTapIndex);
  }

  // Also ensure barsSinceOrigin fallback when origin timestamp is absent
  if (Number.isNaN(originStartMs)) {
    barsSinceOrigin = postCandles.length;
  }

  const prevMitigationPct = Math.max(0, Math.min(100, Number(zone.mitigationPct ?? 0)));
  const mitigationPct = Number(
    Math.max(
      prevMitigationPct,
      isFvg ? (filledPercentage ?? 0) * 100 : Math.max(maxWickPenetrationPct, maxBodyPenetrationPct)
    ).toFixed(2)
  );

  // Per-zone-type mitigation classification (no universal threshold)
  let mitigationStatus: MitigationStatus = 'FRESH';

  if (closedBeyondInvalidation || zone.mitigationStatus === 'INVALIDATED') {
    mitigationStatus = 'INVALIDATED';
  } else if (isFvg) {
    const fillRatio = filledPercentage ?? mitigationPct / 100;
    if (fillRatio >= ZONE_LIFECYCLE_DEFAULTS.fvgFullFillRatio || zone.mitigationStatus === 'FULLY_MITIGATED') {
      mitigationStatus = 'FULLY_MITIGATED';
    } else if (fillRatio >= ZONE_LIFECYCLE_DEFAULTS.fvgPartialFillRatio || zone.mitigationStatus === 'PARTIALLY_MITIGATED') {
      mitigationStatus = 'PARTIALLY_MITIGATED';
    } else if (fillRatio > 0 || tapCount > 0 || zone.mitigationStatus === 'TOUCHED_MINIMAL') {
      mitigationStatus = 'TOUCHED_MINIMAL';
    }
  } else if (isLiquidity) {
    if (
      maxWickPenetrationPct >= ZONE_LIFECYCLE_DEFAULTS.liquidityFullWickPct ||
      maxBodyPenetrationPct >= ZONE_LIFECYCLE_DEFAULTS.liquidityFullBodyPct ||
      zone.mitigationStatus === 'FULLY_MITIGATED'
    ) {
      mitigationStatus = 'FULLY_MITIGATED';
    } else if (
      maxWickPenetrationPct >= ZONE_LIFECYCLE_DEFAULTS.liquidityPartialWickPct ||
      tapCount >= 2 ||
      zone.mitigationStatus === 'PARTIALLY_MITIGATED'
    ) {
      mitigationStatus = 'PARTIALLY_MITIGATED';
    } else if (tapCount > 0 || zone.mitigationStatus === 'TOUCHED_MINIMAL') {
      mitigationStatus = 'TOUCHED_MINIMAL';
    }
  } else if (isSr) {
    if (
      tapCount >= ZONE_LIFECYCLE_DEFAULTS.srFullTapCount ||
      maxBodyPenetrationPct >= ZONE_LIFECYCLE_DEFAULTS.srFullBodyPct ||
      zone.mitigationStatus === 'FULLY_MITIGATED'
    ) {
      mitigationStatus = 'FULLY_MITIGATED';
    } else if (
      tapCount >= ZONE_LIFECYCLE_DEFAULTS.srPartialTapCount ||
      maxBodyPenetrationPct >= ZONE_LIFECYCLE_DEFAULTS.srPartialBodyPct ||
      zone.mitigationStatus === 'PARTIALLY_MITIGATED'
    ) {
      mitigationStatus = 'PARTIALLY_MITIGATED';
    } else if (tapCount > 0 || zone.mitigationStatus === 'TOUCHED_MINIMAL') {
      mitigationStatus = 'TOUCHED_MINIMAL';
    }
  } else {
    // Order Blocks / Supply / Demand
    if (
      maxBodyPenetrationPct >= ZONE_LIFECYCLE_DEFAULTS.obFullBodyPct ||
      maxWickPenetrationPct >= ZONE_LIFECYCLE_DEFAULTS.obFullWickPct ||
      (closedBeyondMidpoint && maxBodyPenetrationPct >= ZONE_LIFECYCLE_DEFAULTS.obFullMidpointBodyPct) ||
      (tapCount >= ZONE_LIFECYCLE_DEFAULTS.obFullTapCountThreshold && mitigationPct >= ZONE_LIFECYCLE_DEFAULTS.obFullTapMitigationPct) ||
      zone.mitigationStatus === 'FULLY_MITIGATED'
    ) {
      mitigationStatus = 'FULLY_MITIGATED';
    } else if (
      maxWickPenetrationPct >= ZONE_LIFECYCLE_DEFAULTS.obPartialWickPct ||
      maxBodyPenetrationPct >= ZONE_LIFECYCLE_DEFAULTS.obPartialBodyPct ||
      closedBeyondMidpoint ||
      tapCount >= 2 ||
      zone.mitigationStatus === 'PARTIALLY_MITIGATED'
    ) {
      mitigationStatus = 'PARTIALLY_MITIGATED';
    } else if (tapCount > 0 || zone.mitigationStatus === 'TOUCHED_MINIMAL') {
      mitigationStatus = 'TOUCHED_MINIMAL';
    }
  }

  return {
    mitigationStatus,
    mitigationPct,
    maxWickPenetrationPct: Number(maxWickPenetrationPct.toFixed(2)),
    maxBodyPenetrationPct: Number(maxBodyPenetrationPct.toFixed(2)),
    filledPercentage: filledPercentage !== undefined ? Number(filledPercentage.toFixed(4)) : undefined,
    firstTapTime,
    lastTapTime,
    tapCount,
    firstTapIndex,
    barsSinceTap,
    barsSinceOrigin,
    closedBeyondMidpoint,
    closedBeyondInvalidation,
    invalidationTime,
    invalidationPrice,
    isMitigated: mitigationStatus === 'FULLY_MITIGATED',
    isInvalidated: mitigationStatus === 'INVALIDATED'
  };
}

/**
 * Calculates ATR and price buffer for zone boundary and invalidation cushioning.
 */
function calculateBuffer(candles: Candle[], currentPrice: number, pair?: string): { atr: number; buffer: number } {
  const sym = (pair || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const isGold = sym.includes('XAU') || sym.includes('GOLD');
  const isSilver = sym.includes('XAG') || sym.includes('SILVER');
  const isJpy = sym.includes('JPY');
  const isIndex =
    sym.includes('NAS') || sym.includes('NDX') || sym.includes('US100') ||
    sym.includes('US30') || sym.includes('DOW') || sym.includes('SPX') ||
    sym.includes('SP500') || sym.includes('US500') || sym.includes('US2000') ||
    sym.includes('GER') || sym.includes('DE30') || sym.includes('DE40') ||
    sym.includes('UK100') || sym.includes('JP225') || sym.includes('HK50') ||
    sym.includes('INDEX');
  const isCrypto =
    sym.includes('BTC') || sym.includes('ETH') || sym.includes('SOL') ||
    sym.includes('XRP') || sym.includes('LTC') || sym.includes('ADA') ||
    sym.includes('DOGE') || sym.includes('BNB') || sym.includes('AVAX') ||
    sym.includes('DOT') || sym.includes('LINK') || sym.includes('MATIC') ||
    sym.includes('UNI') || sym.includes('ATOM') || sym.includes('TON') ||
    sym.includes('SUI') || sym.includes('NEAR') || sym.includes('TRX') ||
    sym.endsWith('USDT') || sym.endsWith('USDC') || sym.endsWith('BUSD') ||
    sym.includes('CRYPTO');
  const isForex = !isGold && !isSilver && !isIndex && !isCrypto && !isJpy && currentPrice < 50;

  let atr = currentPrice * (isForex ? 0.002 : 0.003);
  if (candles && candles.length >= 2) {
    let totalTr = 0;
    for (let i = 1; i < candles.length; i++) {
      const high = candles[i].high;
      const low = candles[i].low;
      const prevClose = candles[i - 1].close;
      const tr = Math.max(high - low, Math.abs(high - prevClose), Math.abs(low - prevClose));
      totalTr += tr;
    }
    atr = totalTr / (candles.length - 1);
  }

  let buffer: number;
  if (isGold) {
    buffer = Math.min(Math.max(atr * 0.15, 0.40), 2.50);
  } else if (isSilver) {
    buffer = Math.min(Math.max(atr * 0.15, 0.03), 0.25);
  } else if (isIndex) {
    buffer = Math.min(Math.max(atr * 0.15, 2.0), 15.0);
  } else if (isJpy) {
    buffer = Math.min(Math.max(atr * 0.15, 0.02), 0.06);
  } else if (isForex) {
    buffer = Math.min(Math.max(atr * 0.15, 0.00015), 0.00030);
  } else {
    // Crypto (works cleanly for $0.15 DOGE, $0.55 XRP, $76 SOL, $3000 ETH, $80k BTC)
    buffer = Math.min(Math.max(atr * 0.15, currentPrice * 0.0005), currentPrice * 0.003);
  }

  return { atr, buffer };
}

/**
 * Normalizes timeframe strings (e.g. '5', '5M', 'M5' -> 'M5'; '240', '4H', 'H4' -> 'H4').
 */
export function normalizeZoneTimeframe(tf?: string): string {
  if (!tf) return '';
  const clean = tf.toUpperCase().trim();
  if (clean === '1' || clean === '1M' || clean === 'M1') return 'M1';
  if (clean === '5' || clean === '5M' || clean === 'M5') return 'M5';
  if (clean === '15' || clean === '15M' || clean === 'M15') return 'M15';
  if (clean === '30' || clean === '30M' || clean === 'M30') return 'M30';
  if (clean === '60' || clean === '1H' || clean === 'H1') return 'H1';
  if (clean === '240' || clean === '4H' || clean === 'H4') return 'H4';
  if (clean === 'D' || clean === '1D' || clean === 'D1') return 'D1';
  if (clean === 'W' || clean === '1W' || clean === 'W1') return 'W1';
  return clean;
}

/**
 * Validates whether an existing marked zone belongs to and is viewable/reachable
 * within the watcher's chosen timeframe candle window.
 * Prevents stale off-chart higher-timeframe zones from trapping lower-timeframe watchers.
 */
export function isZoneOutOfTimeframeScope(
  zone: MarkedZone,
  candles: Candle[],
  currentPrice?: number,
  selectedTimeframe?: string,
  pair?: string
): { outOfScope: boolean; reason?: string } {
  if (!zone) return { outOfScope: false };

  const normSelectedTf = normalizeZoneTimeframe(selectedTimeframe);
  const normZoneTf = normalizeZoneTimeframe(zone.timeframe);
  if (normSelectedTf && normZoneTf && normZoneTf !== normSelectedTf) {
    return {
      outOfScope: true,
      reason: `Zone timeframe (${zone.timeframe}) does not match watcher selected timeframe (${selectedTimeframe}).`
    };
  }

  if (!candles || candles.length < 5) {
    return { outOfScope: false };
  }

  const sortedCandles = [...candles].sort(
    (a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime()
  );
  const latestCandle = sortedCandles[sortedCandles.length - 1];
  const activePrice = (currentPrice && currentPrice > 0) ? currentPrice : latestCandle.close;
  const { atr } = calculateBuffer(sortedCandles, activePrice, pair);

  let tfLow = Infinity;
  let tfHigh = -Infinity;
  for (const c of sortedCandles) {
    if (c.low < tfLow) tfLow = c.low;
    if (c.high > tfHigh) tfHigh = c.high;
  }

  if (zone.low > tfHigh + atr * 1.5 || zone.high < tfLow - atr * 1.5) {
    return {
      outOfScope: true,
      reason: `Marked zone [${zone.low} - ${zone.high}] lies outside ${selectedTimeframe || 'chosen'} timeframe price range [${tfLow.toFixed(5)} - ${tfHigh.toFixed(5)}].`
    };
  }

  if (sortedCandles.length >= 20) {
    const earliestMs = new Date(sortedCandles[0].timestamp).getTime();
    const originStr = zone.createdCandleTime || zone.originCandle;
    const originMs = originStr ? new Date(originStr).getTime() : NaN;
    const distToZone =
      zone.direction === 'SELL'
        ? Math.max(0, zone.low - activePrice)
        : Math.max(0, activePrice - zone.high);

    if (!isNaN(earliestMs) && !isNaN(originMs) && originMs < earliestMs && distToZone > atr * 4.0) {
      return {
        outOfScope: true,
        reason: `Marked zone origin (${originStr}) predates the visible ${selectedTimeframe || 'chosen'} timeframe window and sits ${(distToZone / Math.max(0.00001, atr)).toFixed(1)} ATR away.`
      };
    }
  }

  return { outOfScope: false };
}

/**
 * Identifies all valid candidate Point of Interest (POI) / Marked Zones from market structure.
 * 
 * Evaluates in priority:
 * 1. Fresh Fair Value Gaps (Bullish/Bearish FVGs)
 * 2. Order Blocks / Demand / Supply structure
 * 3. Protected Swing Highs / Swing Lows (Liquidity Levels)
 * 4. Structural Support & Resistance Zones
 */
export function identifyCandidateZones(
  candles: Candle[],
  marketStructure: MarketStructure,
  compiledStrategy?: CompilerOutput | null,
  currentPrice?: number,
  rejectedZones?: RejectedZoneRecord[],
  options?: { zoneBoundaryMode?: ZoneBoundaryMode; includeIneligible?: boolean; hasFormingCandle?: boolean }
): MarkedZone[] {
  if (!candles || candles.length < 2) return [];

  const sortedCandles = [...candles].sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());
  const hasFormingCandle = Boolean(options?.hasFormingCandle ?? marketStructure?.hasFormingCandle);
  const effectiveEnd = hasFormingCandle && sortedCandles.length > 1 ? sortedCandles.length - 1 : sortedCandles.length;
  const closedCandlesView = effectiveEnd === sortedCandles.length ? sortedCandles : sortedCandles.slice(0, effectiveEnd);
  const latestCandle = closedCandlesView[closedCandlesView.length - 1] || sortedCandles[sortedCandles.length - 1];
  const activePrice = (currentPrice && currentPrice > 0) ? currentPrice : latestCandle.close;
  const trend = marketStructure?.trend || 'SIDEWAYS';
  const pair = marketStructure?.pair || 'MARKET';
  const { atr, buffer } = calculateBuffer(closedCandlesView, activePrice, pair);
  const zoneBoundaryMode = normalizeZoneBoundaryMode(
    options?.zoneBoundaryMode ?? marketStructure?.zoneBoundaryMode
  );
  const includeIneligible = options?.includeIneligible === true;

  // Strategy preference classification: preserve ineligible zones when includeIneligible is true
  const rules = compiledStrategy?.compiled_rules;
  const hasOrderBlockPreference = !!(rules?.order_block || rules?.supply_demand || rules?.unmitigated_zone);
  const hasFvgPreference = !!rules?.fair_value_gap;
  const hasSrPreference = !!(rules?.support || rules?.resistance || rules?.support_rejection || rules?.resistance_rejection);
  const hasLiquidityPreference = !!rules?.liquidity_sweep;

  const isStrategyFiltered = hasOrderBlockPreference || hasFvgPreference || hasSrPreference || hasLiquidityPreference;
  const strategyAllowsFvg = isStrategyFiltered ? hasFvgPreference : true;
  const strategyAllowsOrderBlocks = isStrategyFiltered ? hasOrderBlockPreference : true;
  const strategyAllowsLiquidity = isStrategyFiltered ? hasLiquidityPreference : true;
  const strategyAllowsSr = isStrategyFiltered ? hasSrPreference : true;
  const allowFvg = includeIneligible ? true : strategyAllowsFvg;
  const allowOrderBlocks = includeIneligible ? true : strategyAllowsOrderBlocks;
  const allowLiquidity = includeIneligible ? true : strategyAllowsLiquidity;
  const allowSr = includeIneligible ? true : strategyAllowsSr;
  const enforceUnmitigated = includeIneligible ? false : rules?.unmitigated_zone !== false; // Default true for execution candidates

  const candidateZones: MarkedZone[] = [];

  const zoneTimeframe = normalizeZoneTimeframe(marketStructure?.timeframe) || 'M5';

  // =========================================================================
  // 1. FAIR VALUE GAPS (FVG) - Uses actual filledPercentage from FVG module
  // =========================================================================
  if (allowFvg && marketStructure?.fairValueGaps && marketStructure.fairValueGaps.length > 0) {
    for (const fvg of marketStructure.fairValueGaps) {
      // Do not select ancient FVGs from dozens of candles ago (recency limit matching order blocks)
      if (fvg.candleIndex !== undefined && fvg.candleIndex < sortedCandles.length - 45) continue;

      const fvgOriginCandle =
        fvg.candleIndex !== undefined && sortedCandles[fvg.candleIndex]
          ? sortedCandles[fvg.candleIndex]
          : latestCandle;
      const fvgOriginIso =
        normalizeCandleTimestamp(fvgOriginCandle?.timestamp) ||
        normalizeCandleTimestamp(latestCandle?.timestamp) ||
        '';
      const postGapCandles =
        fvg.candleIndex !== undefined ? sortedCandles.slice(fvg.candleIndex + 1) : [];

      const low = Number(Math.min(fvg.bottom, fvg.top).toFixed(5));
      const high = Number(Math.max(fvg.bottom, fvg.top).toFixed(5));
      const isBullishFvg = fvg.type === 'BULLISH_FVG';
      const dir: 'BUY' | 'SELL' = isBullishFvg ? 'BUY' : 'SELL';
      const invalidation = Number((isBullishFvg ? low - buffer : high + buffer).toFixed(5));

      if (isBullishFvg && low > activePrice) continue;
      if (!isBullishFvg && high < activePrice) continue;

      // Reuse shared FVG fill calculation & combine with detector's filledPercentage
      const fillMetrics = computeFvgFillPercentage(fvg.type, high, low, postGapCandles);
      const effectiveFilledPct = Math.max(
        typeof fvg.filledPercentage === 'number' ? fvg.filledPercentage : 0,
        fillMetrics.filledPercentage
      );
      const fvgMit = computeZoneMitigation(
        {
          type: fvg.type,
          direction: dir,
          high,
          low,
          invalidationLevel: invalidation,
          originCandleTime: fvgOriginIso,
          createdCandleTime: fvgOriginIso,
          filledPercentage: effectiveFilledPct,
          tapCount: 0
        },
        sortedCandles
      );

      // Exclude fully mitigated or structurally invalidated FVGs from active candidates
      if (fvg.isFilled || fvgMit.isInvalidated || fvgMit.mitigationStatus === 'FULLY_MITIGATED') continue;

      const distanceRatio = isBullishFvg
        ? Math.abs(activePrice - high) / Math.max(0.00001, activePrice)
        : Math.abs(low - activePrice) / Math.max(0.00001, activePrice);
      const proximityScore = Math.max(0, 80 - distanceRatio * 1000);
      const freshnessBonus =
        fvgMit.mitigationStatus === 'FRESH'
          ? 20
          : fvgMit.mitigationStatus === 'TOUCHED_MINIMAL'
          ? 8
          : 0;
      const trendAligned = (isBullishFvg && trend === 'BULLISH') || (!isBullishFvg && trend === 'BEARISH');
      const strength = Math.round(
        Math.min(100, (proximityScore + freshnessBonus) * (trendAligned ? 1.0 : 0.85))
      );

      const zoneKey = buildDeterministicZoneKey(pair, zoneTimeframe, dir, fvg.type, fvgOriginIso);
      const fvgStatus: ZoneStatus =
        fvgMit.mitigationStatus === 'PARTIALLY_MITIGATED'
          ? 'PARTIALLY_MITIGATED'
          : fvgMit.tapCount > 0
          ? 'ZONE_TAPPED'
          : 'WAITING_FOR_TAP';

      candidateZones.push({
        id: generateZoneId(pair, fvg.type, dir, zoneTimeframe, fvgOriginIso),
        zoneKey,
        symbol: pair,
        type: fvg.type,
        direction: dir,
        high,
        low,
        invalidationLevel: invalidation,
        strength,
        createdAt: fvgOriginIso || new Date().toISOString(),
        createdCandleTime: fvgOriginIso || undefined,
        originCandleTime: fvgOriginIso || undefined,
        originCandle: fvgOriginIso || undefined,
        tappedAt: fvgMit.firstTapTime,
        firstTapTime: fvgMit.firstTapTime,
        lastTapTime: fvgMit.lastTapTime,
        tapCount: fvgMit.tapCount,
        status: fvgStatus,
        mitigationStatus: fvgMit.mitigationStatus,
        mitigationPct: fvgMit.mitigationPct,
        maxWickPenetrationPct: fvgMit.maxWickPenetrationPct,
        maxBodyPenetrationPct: fvgMit.maxBodyPenetrationPct,
        filledPercentage: fvgMit.filledPercentage ?? Number(effectiveFilledPct.toFixed(4)),
        closedBeyondMidpoint: fvgMit.closedBeyondMidpoint,
        closedBeyondInvalidation: fvgMit.closedBeyondInvalidation,
        barsSinceTap: fvgMit.barsSinceTap,
        barsSinceOrigin: fvgMit.barsSinceOrigin,
        isFresh: fvgMit.mitigationStatus === 'FRESH',
        isMitigated: false,
        isInvalidated: false,
        timeframe: zoneTimeframe,
        evidence: [
          `${isBullishFvg ? 'Bullish' : 'Bearish'} Fair Value Gap [${low} - ${high}] (${Math.round(effectiveFilledPct * 100)}% filled)`
        ],
        reasoning: `${fvgMit.mitigationStatus === 'FRESH' ? 'Fresh Unmitigated' : fvgMit.mitigationStatus === 'PARTIALLY_MITIGATED' ? 'Partially Mitigated' : 'Touched'} ${isBullishFvg ? 'Bullish' : 'Bearish'} Fair Value Gap [${low} - ${high}] (${Math.round(effectiveFilledPct * 100)}% filled).`,
        candleIndex: fvg.candleIndex,
        zoneCategory: 'FVG'
      });
    }
  }

  // =========================================================================
  // 2. ORDER BLOCKS & SUPPLY / DEMAND (Shared Stage 3 Origin & Displacement Engine)
  // =========================================================================
  if (allowOrderBlocks) {
    const minZoneHeight = Math.max(atr * 0.04, 0.00001);
    const startIdx = Math.max(0, effectiveEnd - 160);

    for (let i = effectiveEnd - 2; i >= startIdx; i--) {
      const c = sortedCandles[i];
      const zoneHeight = c.high - c.low;
      // Do not reject compact, precise zones (e.g. 3-cent zones on SOLUSD like 89.62 - 89.65)
      if (zoneHeight < minZoneHeight) continue;

      // --- BULLISH ORDER BLOCK (DEMAND / BUY) ---
      const demandOrigin = evaluateOrderBlockOrigin(sortedCandles, i, 'BUY', {
        atr,
        swingHighs: marketStructure?.swingHighs || [],
        swingLows: marketStructure?.swingLows || [],
        hasFormingCandle
      });

      if (demandOrigin.valid) {
        const { high: obHigh, low: obLow } = computeOrderBlockBounds(c, 'BUY', zoneBoundaryMode, minZoneHeight);
        const invalidation = Number((obLow - buffer).toFixed(5));
        const disp = evaluateStructuralDisplacement(sortedCandles, i, obHigh, obLow, invalidation, 'BUY', {
          atr,
          buffer,
          swingHighs: marketStructure?.swingHighs || [],
          swingLows: marketStructure?.swingLows || [],
          fairValueGaps: marketStructure?.fairValueGaps || [],
          bosList: marketStructure?.BOS || [],
          chochList: marketStructure?.CHOCH || [],
          hasFormingCandle
        });

        if (disp.valid) {
          const originIso = normalizeCandleTimestamp(c.timestamp) || String(c.timestamp);
          const dispIso = normalizeCandleTimestamp(sortedCandles[disp.displacementIdx].timestamp) || String(sortedCandles[disp.displacementIdx].timestamp);
          const mit = computeZoneMitigation(
            {
              type: 'BULLISH_ORDER_BLOCK',
              direction: 'BUY',
              high: obHigh,
              low: obLow,
              invalidationLevel: invalidation,
              originCandleTime: originIso,
              createdCandleTime: originIso,
              displacementCandleTime: dispIso,
              tapCount: 0
            },
            closedCandlesView
          );

          let priorLowestLow = c.low;
          for (let p = Math.max(0, i - 16); p < i; p++) {
            if (sortedCandles[p].low < priorLowestLow) priorLowestLow = sortedCandles[p].low;
          }
          const priorBullishLeg = (c.low - priorLowestLow) >= atr * 0.75;
          const hasPriorBullBos = (marketStructure?.BOS || []).some(
            b => b.type === 'BULLISH_BOS' && b.candleIndex < i && b.candleIndex >= Math.max(0, i - 25)
          );
          const isContinuation = !demandOrigin.isOriginSwing && (priorBullishLeg || (hasPriorBullBos && disp.causedBos));
          const zoneSubType: ZoneSubType = disp.causedChoch
            ? 'CHOCH_ORIGIN'
            : disp.causedBos
            ? 'BOS_ORIGIN'
            : demandOrigin.isOriginSwing
            ? 'REVERSAL_ORIGIN'
            : isContinuation
            ? 'CONTINUATION'
            : demandOrigin.baseInfo.isBase
            ? 'CONSOLIDATION_BASE'
            : 'REVERSAL_ORIGIN';

          if (!mit.isInvalidated && (!enforceUnmitigated || !mit.isMitigated)) {
            if (activePrice >= obLow - buffer * 0.5) {
              const isCurrentlyInZone = activePrice <= obHigh && activePrice >= obLow;
              const zoneStatus: ZoneStatus =
                mit.mitigationStatus === 'PARTIALLY_MITIGATED'
                  ? 'PARTIALLY_MITIGATED'
                  : isCurrentlyInZone || mit.tapCount > 0
                  ? 'ZONE_TAPPED'
                  : 'WAITING_FOR_TAP';
              const displacementScore = Math.min(35, Math.round(displacementAtrRatioClamp(disp.displacementAtrRatio) * 8));
              const originBonus = (demandOrigin.isOriginSwing ? 30 : (isContinuation ? 22 : (demandOrigin.baseInfo.isBase ? 20 : 0))) + (demandOrigin.isOppositeCandle ? 8 : 0);
              const structuralBonus = disp.causedChoch ? 24 : (disp.hasStructuralBreak ? 20 : 0);
              const freshnessBonus =
                mit.mitigationStatus === 'FRESH'
                  ? 20
                  : mit.mitigationStatus === 'TOUCHED_MINIMAL'
                  ? 8
                  : 0;
              const distanceInAtr = Math.abs(activePrice - obHigh) / Math.max(0.0001, atr);
              const proximityScore = Math.max(0, 15 - distanceInAtr * 1.0);

              const strength = Math.round(
                Math.min(
                  100,
                  (displacementScore + originBonus + structuralBonus + freshnessBonus + proximityScore) *
                    (trend === 'BULLISH' ? 1.0 : 0.85)
                )
              );

              const zoneKey = buildDeterministicZoneKey(pair, zoneTimeframe, 'BUY', 'BULLISH_ORDER_BLOCK', originIso);
              candidateZones.push({
                id: generateZoneId(pair, 'BULLISH_ORDER_BLOCK', 'BUY', zoneTimeframe, originIso),
                zoneKey,
                symbol: pair,
                type: 'BULLISH_ORDER_BLOCK',
                direction: 'BUY',
                high: obHigh,
                low: obLow,
                invalidationLevel: invalidation,
                strength,
                createdAt: originIso,
                createdCandleTime: originIso,
                originCandleTime: originIso,
                displacementCandleTime: dispIso,
                displacementIndex: disp.displacementIdx,
                tappedAt: mit.firstTapTime,
                firstTapTime: mit.firstTapTime,
                lastTapTime: mit.lastTapTime,
                tapCount: mit.tapCount,
                status: zoneStatus,
                mitigationStatus: mit.mitigationStatus,
                mitigationPct: mit.mitigationPct,
                maxWickPenetrationPct: mit.maxWickPenetrationPct,
                maxBodyPenetrationPct: mit.maxBodyPenetrationPct,
                closedBeyondMidpoint: mit.closedBeyondMidpoint,
                closedBeyondInvalidation: mit.closedBeyondInvalidation,
                barsSinceTap: mit.barsSinceTap,
                barsSinceOrigin: mit.barsSinceOrigin,
                isMitigated: mit.isMitigated,
                isInvalidated: mit.isInvalidated,
                timeframe: zoneTimeframe,
                originCandle: originIso,
                zoneCategory: 'SUPPLY_DEMAND',
                zoneSubType,
                causedBos: disp.causedBos,
                causedChoch: disp.causedChoch,
                isContinuation,
                isFresh: mit.mitigationStatus === 'FRESH',
                originBaseCount: demandOrigin.baseInfo.baseCount,
                originBaseStartTimestamp: demandOrigin.baseInfo.baseStartTimestamp
                  ? normalizeCandleTimestamp(String(demandOrigin.baseInfo.baseStartTimestamp)) || String(demandOrigin.baseInfo.baseStartTimestamp)
                  : originIso,
                originType: demandOrigin.originType,
                createdFvg: disp.createdFvg,
                displacementQuality: {
                  bodyToRangeRatio: disp.bodyToRangeRatio,
                  closePositionPct: disp.closePositionPct,
                  directionalConsistency: disp.directionalConsistency,
                  consecutiveDirectionalBars: disp.consecutiveDirectionalBars,
                  displacementAtrRatio: disp.displacementAtrRatio,
                  hasStructuralBreak: disp.hasStructuralBreak,
                  causedBos: disp.causedBos,
                  causedChoch: disp.causedChoch,
                  createdFvg: disp.createdFvg
                },
                evidence: [
                  `Institutional Demand Zone [${obLow} - ${obHigh}] (${zoneSubType})`,
                  ...disp.evidence,
                  demandOrigin.isOriginSwing ? 'Origin Swing Low' : (demandOrigin.baseInfo.isBase ? `Consolidation Base (${demandOrigin.baseInfo.baseCount} bars)` : `Origin: ${demandOrigin.originType}`),
                  `Mitigation: ${mit.mitigationStatus} (${mit.mitigationPct}% max, ${mit.tapCount} tap(s))`
                ],
                reasoning: `Institutional Demand Zone [${obLow} - ${obHigh}] (${zoneSubType}) confirmed with objective OHLC displacement.${disp.causedChoch ? ' (CHOCH Origin)' : disp.causedBos ? ' (BOS / Swing High Broken)' : ''}${demandOrigin.isOriginSwing ? ' [Origin Swing Low]' : isContinuation ? ' [Continuation Demand]' : ''} [${mit.mitigationStatus}]`,
                candleIndex: i,
                zoneBoundaryMode
              });
            }
          }
        }
      }

      // --- BEARISH ORDER BLOCK (SUPPLY / SELL) ---
      const supplyOrigin = evaluateOrderBlockOrigin(sortedCandles, i, 'SELL', {
        atr,
        swingHighs: marketStructure?.swingHighs || [],
        swingLows: marketStructure?.swingLows || [],
        hasFormingCandle
      });

      if (supplyOrigin.valid) {
        const { high: obHigh, low: obLow } = computeOrderBlockBounds(c, 'SELL', zoneBoundaryMode, minZoneHeight);
        const invalidation = Number((obHigh + buffer).toFixed(5));
        const disp = evaluateStructuralDisplacement(sortedCandles, i, obHigh, obLow, invalidation, 'SELL', {
          atr,
          buffer,
          swingHighs: marketStructure?.swingHighs || [],
          swingLows: marketStructure?.swingLows || [],
          fairValueGaps: marketStructure?.fairValueGaps || [],
          bosList: marketStructure?.BOS || [],
          chochList: marketStructure?.CHOCH || [],
          hasFormingCandle
        });

        if (disp.valid) {
          const originIso = normalizeCandleTimestamp(c.timestamp) || String(c.timestamp);
          const dispIso = normalizeCandleTimestamp(sortedCandles[disp.displacementIdx].timestamp) || String(sortedCandles[disp.displacementIdx].timestamp);
          const mit = computeZoneMitigation(
            {
              type: 'BEARISH_ORDER_BLOCK',
              direction: 'SELL',
              high: obHigh,
              low: obLow,
              invalidationLevel: invalidation,
              originCandleTime: originIso,
              createdCandleTime: originIso,
              displacementCandleTime: dispIso,
              tapCount: 0
            },
            closedCandlesView
          );

          let priorHighestHigh = c.high;
          for (let p = Math.max(0, i - 16); p < i; p++) {
            if (sortedCandles[p].high > priorHighestHigh) priorHighestHigh = sortedCandles[p].high;
          }
          const priorBearishLeg = (priorHighestHigh - c.high) >= atr * 0.75;
          const hasPriorBearBos = (marketStructure?.BOS || []).some(
            b => b.type === 'BEARISH_BOS' && b.candleIndex < i && b.candleIndex >= Math.max(0, i - 25)
          );
          const isContinuation = !supplyOrigin.isOriginSwing && (priorBearishLeg || (hasPriorBearBos && disp.causedBos));
          const zoneSubType: ZoneSubType = disp.causedChoch
            ? 'CHOCH_ORIGIN'
            : disp.causedBos
            ? 'BOS_ORIGIN'
            : supplyOrigin.isOriginSwing
            ? 'REVERSAL_ORIGIN'
            : isContinuation
            ? 'CONTINUATION'
            : supplyOrigin.baseInfo.isBase
            ? 'CONSOLIDATION_BASE'
            : 'REVERSAL_ORIGIN';

          if (!mit.isInvalidated && (!enforceUnmitigated || !mit.isMitigated)) {
            if (activePrice <= obHigh + buffer * 0.5) {
              const isCurrentlyInZone = activePrice >= obLow && activePrice <= obHigh;
              const zoneStatus: ZoneStatus =
                mit.mitigationStatus === 'PARTIALLY_MITIGATED'
                  ? 'PARTIALLY_MITIGATED'
                  : isCurrentlyInZone || mit.tapCount > 0
                  ? 'ZONE_TAPPED'
                  : 'WAITING_FOR_TAP';
              const displacementScore = Math.min(35, Math.round(displacementAtrRatioClamp(disp.displacementAtrRatio) * 8));
              const originBonus = (supplyOrigin.isOriginSwing ? 30 : (isContinuation ? 22 : (supplyOrigin.baseInfo.isBase ? 20 : 0))) + (supplyOrigin.isOppositeCandle ? 8 : 0);
              const structuralBonus = disp.causedChoch ? 24 : (disp.hasStructuralBreak ? 20 : 0);
              const freshnessBonus =
                mit.mitigationStatus === 'FRESH'
                  ? 20
                  : mit.mitigationStatus === 'TOUCHED_MINIMAL'
                  ? 8
                  : 0;
              const distanceInAtr = Math.abs(obLow - activePrice) / Math.max(0.0001, atr);
              const proximityScore = Math.max(0, 15 - distanceInAtr * 1.0);

              const strength = Math.round(
                Math.min(
                  100,
                  (displacementScore + originBonus + structuralBonus + freshnessBonus + proximityScore) *
                    (trend === 'BEARISH' ? 1.0 : 0.85)
                )
              );

              const zoneKey = buildDeterministicZoneKey(pair, zoneTimeframe, 'SELL', 'BEARISH_ORDER_BLOCK', originIso);
              candidateZones.push({
                id: generateZoneId(pair, 'BEARISH_ORDER_BLOCK', 'SELL', zoneTimeframe, originIso),
                zoneKey,
                symbol: pair,
                type: 'BEARISH_ORDER_BLOCK',
                direction: 'SELL',
                high: obHigh,
                low: obLow,
                invalidationLevel: invalidation,
                strength,
                createdAt: originIso,
                createdCandleTime: originIso,
                originCandleTime: originIso,
                displacementCandleTime: dispIso,
                displacementIndex: disp.displacementIdx,
                tappedAt: mit.firstTapTime,
                firstTapTime: mit.firstTapTime,
                lastTapTime: mit.lastTapTime,
                tapCount: mit.tapCount,
                status: zoneStatus,
                mitigationStatus: mit.mitigationStatus,
                mitigationPct: mit.mitigationPct,
                maxWickPenetrationPct: mit.maxWickPenetrationPct,
                maxBodyPenetrationPct: mit.maxBodyPenetrationPct,
                closedBeyondMidpoint: mit.closedBeyondMidpoint,
                closedBeyondInvalidation: mit.closedBeyondInvalidation,
                barsSinceTap: mit.barsSinceTap,
                barsSinceOrigin: mit.barsSinceOrigin,
                isMitigated: mit.isMitigated,
                isInvalidated: mit.isInvalidated,
                timeframe: zoneTimeframe,
                originCandle: originIso,
                zoneCategory: 'SUPPLY_DEMAND',
                zoneSubType,
                causedBos: disp.causedBos,
                causedChoch: disp.causedChoch,
                isContinuation,
                isFresh: mit.mitigationStatus === 'FRESH',
                originBaseCount: supplyOrigin.baseInfo.baseCount,
                originBaseStartTimestamp: supplyOrigin.baseInfo.baseStartTimestamp
                  ? normalizeCandleTimestamp(String(supplyOrigin.baseInfo.baseStartTimestamp)) || String(supplyOrigin.baseInfo.baseStartTimestamp)
                  : originIso,
                originType: supplyOrigin.originType,
                createdFvg: disp.createdFvg,
                displacementQuality: {
                  bodyToRangeRatio: disp.bodyToRangeRatio,
                  closePositionPct: disp.closePositionPct,
                  directionalConsistency: disp.directionalConsistency,
                  consecutiveDirectionalBars: disp.consecutiveDirectionalBars,
                  displacementAtrRatio: disp.displacementAtrRatio,
                  hasStructuralBreak: disp.hasStructuralBreak,
                  causedBos: disp.causedBos,
                  causedChoch: disp.causedChoch,
                  createdFvg: disp.createdFvg
                },
                evidence: [
                  `Institutional Supply Zone [${obLow} - ${obHigh}] (${zoneSubType})`,
                  ...disp.evidence,
                  supplyOrigin.isOriginSwing ? 'Origin Swing High' : (supplyOrigin.baseInfo.isBase ? `Consolidation Base (${supplyOrigin.baseInfo.baseCount} bars)` : `Origin: ${supplyOrigin.originType}`),
                  `Mitigation: ${mit.mitigationStatus} (${mit.mitigationPct}% max, ${mit.tapCount} tap(s))`
                ],
                reasoning: `Institutional Supply Zone [${obLow} - ${obHigh}] (${zoneSubType}) confirmed with objective OHLC displacement.${disp.causedChoch ? ' (CHOCH Origin)' : disp.causedBos ? ' (BOS / Swing Low Broken)' : ''}${supplyOrigin.isOriginSwing ? ' [Origin Swing High]' : isContinuation ? ' [Continuation Supply]' : ''} [${mit.mitigationStatus}]`,
                candleIndex: i,
                zoneBoundaryMode
              });
            }
          }
        }
      }
    }
  }

  // =========================================================================
  // 3. KEY SWING LEVELS & LIQUIDITY POOLS - Only if allowed
  // =========================================================================
  if (allowLiquidity && marketStructure?.swingLows && marketStructure.swingLows.length > 0) {
    const validSwingLows = marketStructure.swingLows.filter(s => !s.isBroken && s.price < activePrice);
    if (validSwingLows.length > 0) {
      const nearestLow = validSwingLows[validSwingLows.length - 1];
      const lowPrice = Number(nearestLow.price.toFixed(5));
      const zoneHigh = Number((lowPrice + buffer * 0.8).toFixed(5));
      const invalidation = Number((lowPrice - buffer).toFixed(5));

      const distanceRatio = Math.abs(activePrice - zoneHigh) / activePrice;
      const strength = Math.round(Math.max(0, 85 - (distanceRatio * 1000)));

      const originIso = normalizeCandleTimestamp(nearestLow.timestamp) || String(nearestLow.timestamp);
      const liqMit = computeZoneMitigation(
        {
          type: 'SWING_LOW_LIQUIDITY',
          direction: 'BUY',
          high: zoneHigh,
          low: lowPrice,
          invalidationLevel: invalidation,
          originCandleTime: originIso,
          createdCandleTime: originIso,
          tapCount: 0
        },
        sortedCandles
      );
      if (!liqMit.isInvalidated && !liqMit.isMitigated) {
        candidateZones.push({
          id: generateZoneId(pair, 'SWING_LOW_LIQUIDITY', 'BUY', zoneTimeframe, originIso),
          zoneKey: buildDeterministicZoneKey(pair, zoneTimeframe, 'BUY', 'SWING_LOW_LIQUIDITY', originIso),
          symbol: pair,
          type: 'SWING_LOW_LIQUIDITY',
          direction: 'BUY',
          high: zoneHigh,
          low: lowPrice,
          invalidationLevel: invalidation,
          strength,
          createdAt: originIso,
          createdCandleTime: originIso,
          originCandleTime: originIso,
          tappedAt: liqMit.firstTapTime,
          firstTapTime: liqMit.firstTapTime,
          lastTapTime: liqMit.lastTapTime,
          tapCount: liqMit.tapCount,
          status: liqMit.mitigationStatus === 'PARTIALLY_MITIGATED' ? 'PARTIALLY_MITIGATED' : (liqMit.tapCount > 0 ? 'ZONE_TAPPED' : 'WAITING_FOR_TAP'),
          mitigationStatus: liqMit.mitigationStatus,
          mitigationPct: liqMit.mitigationPct,
          maxWickPenetrationPct: liqMit.maxWickPenetrationPct,
          maxBodyPenetrationPct: liqMit.maxBodyPenetrationPct,
          isFresh: liqMit.mitigationStatus === 'FRESH',
          isMitigated: false,
          isInvalidated: false,
          timeframe: zoneTimeframe,
          originCandle: originIso,
          evidence: [`Protected Swing Low at ${lowPrice}`],
          reasoning: `Protected Swing Low liquidity zone at price ${lowPrice}.`,
          candleIndex: nearestLow.index,
          zoneCategory: 'LIQUIDITY',
          zoneSubType: 'LIQUIDITY_POOL'
        });
      }
    }
  }

  if (allowLiquidity && marketStructure?.swingHighs && marketStructure.swingHighs.length > 0) {
    const validSwingHighs = marketStructure.swingHighs.filter(s => !s.isBroken && s.price > activePrice);
    if (validSwingHighs.length > 0) {
      const nearestHigh = validSwingHighs[validSwingHighs.length - 1];
      const highPrice = Number(nearestHigh.price.toFixed(5));
      const zoneLow = Number((highPrice - buffer * 0.8).toFixed(5));
      const invalidation = Number((highPrice + buffer).toFixed(5));

      const distanceRatio = Math.abs(zoneLow - activePrice) / activePrice;
      const strength = Math.round(Math.max(0, 85 - (distanceRatio * 1000)));
      const originIso = normalizeCandleTimestamp(nearestHigh.timestamp) || String(nearestHigh.timestamp);
      const liqMit = computeZoneMitigation(
        {
          type: 'SWING_HIGH_LIQUIDITY',
          direction: 'SELL',
          high: highPrice,
          low: zoneLow,
          invalidationLevel: invalidation,
          originCandleTime: originIso,
          createdCandleTime: originIso,
          tapCount: 0
        },
        sortedCandles
      );
      if (!liqMit.isInvalidated && !liqMit.isMitigated) {
        candidateZones.push({
          id: generateZoneId(pair, 'SWING_HIGH_LIQUIDITY', 'SELL', zoneTimeframe, originIso),
          zoneKey: buildDeterministicZoneKey(pair, zoneTimeframe, 'SELL', 'SWING_HIGH_LIQUIDITY', originIso),
          symbol: pair,
          type: 'SWING_HIGH_LIQUIDITY',
          direction: 'SELL',
          high: highPrice,
          low: zoneLow,
          invalidationLevel: invalidation,
          strength,
          createdAt: originIso,
          createdCandleTime: originIso,
          originCandleTime: originIso,
          tappedAt: liqMit.firstTapTime,
          firstTapTime: liqMit.firstTapTime,
          lastTapTime: liqMit.lastTapTime,
          tapCount: liqMit.tapCount,
          status: liqMit.mitigationStatus === 'PARTIALLY_MITIGATED' ? 'PARTIALLY_MITIGATED' : (liqMit.tapCount > 0 ? 'ZONE_TAPPED' : 'WAITING_FOR_TAP'),
          mitigationStatus: liqMit.mitigationStatus,
          mitigationPct: liqMit.mitigationPct,
          maxWickPenetrationPct: liqMit.maxWickPenetrationPct,
          maxBodyPenetrationPct: liqMit.maxBodyPenetrationPct,
          isFresh: liqMit.mitigationStatus === 'FRESH',
          isMitigated: false,
          isInvalidated: false,
          timeframe: zoneTimeframe,
          originCandle: originIso,
          evidence: [`Protected Swing High at ${highPrice}`],
          reasoning: `Protected Swing High liquidity zone at price ${highPrice}.`,
          candleIndex: nearestHigh.index,
          zoneCategory: 'LIQUIDITY',
          zoneSubType: 'LIQUIDITY_POOL'
        });
      }
    }
  }

  // =========================================================================
  // 4. STRUCTURAL SUPPORT / RESISTANCE ZONES - Only if allowed
  // =========================================================================
  if (allowSr && marketStructure?.supportZones && marketStructure.supportZones.length > 0) {
    const latestIso = normalizeCandleTimestamp(latestCandle.timestamp) || String(latestCandle.timestamp);
    for (const sz of marketStructure.supportZones) {
      if (sz.priceMin < activePrice) {
        const low = Number(sz.priceMin.toFixed(5));
        const high = Number(sz.priceMax.toFixed(5));
        const invalidation = Number((low - buffer).toFixed(5));
        const srKeyId = `sr_${low.toFixed(5)}_${high.toFixed(5)}`;

        candidateZones.push({
          id: generateZoneId(pair, 'SUPPORT', 'BUY', zoneTimeframe, srKeyId),
          zoneKey: buildDeterministicZoneKey(pair, zoneTimeframe, 'BUY', 'SUPPORT', srKeyId),
          symbol: pair,
          type: 'SUPPORT',
          direction: 'BUY',
          high,
          low,
          invalidationLevel: invalidation,
          strength: Math.min(100, (sz.strength || 1) * 20),
          createdAt: latestIso,
          createdCandleTime: latestIso,
          originCandleTime: latestIso,
          tappedAt: null,
          firstTapTime: null,
          lastTapTime: null,
          tapCount: 0,
          status: 'WAITING_FOR_TAP',
          mitigationStatus: 'FRESH',
          mitigationPct: 0,
          isFresh: true,
          isMitigated: false,
          isInvalidated: false,
          timeframe: zoneTimeframe,
          reasoning: `Structural Support Zone [${low} - ${high}].`,
          zoneCategory: 'SUPPORT_RESISTANCE',
          zoneSubType: 'SUPPORT_LEVEL'
        });
      }
    }
  }

  if (allowSr && marketStructure?.resistanceZones && marketStructure.resistanceZones.length > 0) {
    const latestIso = normalizeCandleTimestamp(latestCandle.timestamp) || String(latestCandle.timestamp);
    for (const rz of marketStructure.resistanceZones) {
      if (rz.priceMax > activePrice) {
        const low = Number(rz.priceMin.toFixed(5));
        const high = Number(rz.priceMax.toFixed(5));
        const invalidation = Number((high + buffer).toFixed(5));
        const srKeyId = `sr_${low.toFixed(5)}_${high.toFixed(5)}`;

        candidateZones.push({
          id: generateZoneId(pair, 'RESISTANCE', 'SELL', zoneTimeframe, srKeyId),
          zoneKey: buildDeterministicZoneKey(pair, zoneTimeframe, 'SELL', 'RESISTANCE', srKeyId),
          symbol: pair,
          type: 'RESISTANCE',
          direction: 'SELL',
          high,
          low,
          invalidationLevel: invalidation,
          strength: Math.min(100, (rz.strength || 1) * 20),
          createdAt: latestIso,
          createdCandleTime: latestIso,
          originCandleTime: latestIso,
          tappedAt: null,
          firstTapTime: null,
          lastTapTime: null,
          tapCount: 0,
          status: 'WAITING_FOR_TAP',
          mitigationStatus: 'FRESH',
          mitigationPct: 0,
          isFresh: true,
          isMitigated: false,
          isInvalidated: false,
          timeframe: zoneTimeframe,
          reasoning: `Structural Resistance Zone [${low} - ${high}].`,
          zoneCategory: 'SUPPORT_RESISTANCE',
          zoneSubType: 'RESISTANCE_LEVEL'
        });
      }
    }
  }

  // =========================================================================
  // 4b. HIGHER TIMEFRAME (HTF) SCOPE GUARD
  // Higher Timeframe (htfCandles / htfTrend) governs directional bias only.
  // Zones must ALWAYS originate strictly from the watcher's selected timeframe
  // candles so every marked zone is directly visible and reachable on chart.
  // =========================================================================

  if (candidateZones.length === 0) {
    return [];
  }

  // Classify HTF alignment & strategy eligibility non-destructively on every candidate
  const htfTrend = marketStructure?.htfTrend || 'SIDEWAYS';
  const htfTimeframe = marketStructure?.htfTimeframe || 'H4';
  const htfAllowedDir = marketStructure?.htfAllowedDirection;

  for (const z of candidateZones) {
    const isHtfAligned =
      htfTrend === 'SIDEWAYS' ||
      htfAllowedDir === 'BOTH' ||
      (htfTrend === 'BULLISH' && z.direction === 'BUY') ||
      (htfTrend === 'BEARISH' && z.direction === 'SELL') ||
      (htfAllowedDir === 'BUY' && z.direction === 'BUY') ||
      (htfAllowedDir === 'SELL' && z.direction === 'SELL');

    const isStrategyMatch =
      z.zoneCategory === 'FVG' || z.type === 'BULLISH_FVG' || z.type === 'BEARISH_FVG'
        ? strategyAllowsFvg
        : z.zoneCategory === 'LIQUIDITY' || z.type === 'SWING_LOW_LIQUIDITY' || z.type === 'SWING_HIGH_LIQUIDITY'
        ? strategyAllowsLiquidity
        : z.zoneCategory === 'SUPPORT_RESISTANCE' || z.type === 'SUPPORT' || z.type === 'RESISTANCE'
        ? strategyAllowsSr
        : strategyAllowsOrderBlocks;

    z.htfAligned = isHtfAligned;
    z.strategyEligible = isStrategyMatch;
    z.htfTrend = htfTrend || 'SIDEWAYS';
    z.htfTimeframe = htfTimeframe;
    z.htfReason = marketStructure?.htfReason;
    if (!isHtfAligned) {
      z.tradeQualified = false;
      if (!z.tradeBlockReason) {
        z.tradeBlockReason = `Counter-HTF (${htfTimeframe} ${htfTrend} vs ${z.direction}); preserved for chart display.`;
      }
    } else if (!isStrategyMatch) {
      z.tradeQualified = false;
      if (!z.tradeBlockReason) {
        z.tradeBlockReason = `Zone type ${z.type} is outside active strategy rules; preserved for chart display.`;
      }
    }
  }

  let filteredCandidates = candidateZones;

  // For active execution candidates, keep HTF and strategy execution restrictions intact.
  // When includeIneligible is true (multi-zone persistence/display), retain all valid zones.
  if (!includeIneligible) {
    if (htfTrend === 'BULLISH' || htfAllowedDir === 'BUY') {
      filteredCandidates = filteredCandidates.filter(z => z.direction === 'BUY');
    } else if (htfTrend === 'BEARISH' || htfAllowedDir === 'SELL') {
      filteredCandidates = filteredCandidates.filter(z => z.direction === 'SELL');
    }
    filteredCandidates = filteredCandidates.filter(z => z.strategyEligible !== false);
  }

  if (filteredCandidates.length === 0) {
    return [];
  }

  // Filter out previously rejected candidate zones ONLY for active trade candidate selection.
  // Never erase them from multi-zone display/persistence when includeIneligible is true.
  if (!includeIneligible && Array.isArray(rejectedZones) && rejectedZones.length > 0 && filteredCandidates.length > 0) {
    const originalCount = filteredCandidates.length;
    filteredCandidates = filteredCandidates.filter(candidate => {
      const isRejected = rejectedZones.some(rz => {
        if (rz.id && candidate.zoneKey && rz.id === candidate.zoneKey) return true;
        if (rz.id && candidate.id && rz.id === candidate.id) return true;
        if (rz.direction && rz.direction !== candidate.direction) return false;
        return computeZoneIoU(candidate, rz) >= 0.70;
      });
      return !isRejected;
    });

    if (originalCount > 0 && filteredCandidates.length === 0) {
      console.log(`[ZONE QUALITY DISENGAGEMENT] ${pair}: Filtered out ${originalCount} candidate zone(s) that were previously rejected by quality control. Waiting for another zone to appear.`);
      return [];
    }
  }

  // Exclude fully mitigated, invalidated, and expired zones from active trade candidates
  if (!includeIneligible) {
    filteredCandidates = filteredCandidates.filter(z => {
      if (isTerminalZoneStatus(z.status)) return false;
      if (z.mitigationStatus === 'FULLY_MITIGATED' || z.mitigationStatus === 'INVALIDATED') return false;
      if (z.isMitigated === true || z.isInvalidated === true) return false;
      return true;
    });
  }

  if (filteredCandidates.length === 0) {
    return [];
  }

  const getZoneTier = (type: ZoneType): number => {
    if (type === 'BULLISH_ORDER_BLOCK' || type === 'BEARISH_ORDER_BLOCK') return 3;
    if (type === 'BULLISH_FVG' || type === 'BEARISH_FVG') return 2;
    if (type === 'SWING_LOW_LIQUIDITY' || type === 'SWING_HIGH_LIQUIDITY') return 1;
    return 0;
  };

  const getFreshnessTier = (z: MarkedZone): number => {
    if (
      z.mitigationStatus === 'FRESH' ||
      (z.isFresh === true && (z.tapCount || 0) === 0 && (z.mitigationPct || 0) === 0)
    ) {
      return 2; // Fresh & untouched always ranks highest
    }
    if (
      z.mitigationStatus === 'TOUCHED_MINIMAL' ||
      ((z.mitigationPct || 0) < 25 && z.status !== 'PARTIALLY_MITIGATED')
    ) {
      return 1; // Touched minimally
    }
    return 0; // Partially mitigated
  };

  const computeRankScore = (z: MarkedZone): number => {
    const dist = Math.abs((z.direction === 'SELL' ? z.low : z.high) - activePrice);
    const freshnessTier = getFreshnessTier(z);
    const freshnessRankBonus = freshnessTier === 2 ? 20 : freshnessTier === 1 ? 0 : -10;
    const proximityBonus = dist <= atr * 2.0 ? 15 : 0;
    return z.strength + freshnessRankBonus + proximityBonus;
  };

  // Rank candidates BEFORE deduplication: fresh unmitigated zones strictly outrank tapped/partially mitigated ones.
  const rankedCandidates = [...filteredCandidates].sort((a, b) => {
    const freshDiff = getFreshnessTier(b) - getFreshnessTier(a);
    if (freshDiff !== 0) return freshDiff;

    const tierDiff = getZoneTier(b.type) - getZoneTier(a.type);
    if (tierDiff !== 0) return tierDiff;

    const scoreDiff = computeRankScore(b) - computeRankScore(a);
    if (scoreDiff !== 0) return scoreDiff;

    if (a.direction === b.direction) {
      if (a.direction === 'SELL' && b.high !== a.high) return b.high - a.high;
      if (a.direction === 'BUY' && a.low !== b.low) return a.low - b.low;
    }
    return (b.candleIndex ?? 0) - (a.candleIndex ?? 0);
  });

  // Deduplicate using deterministic zoneKey first, then strict compatible IoU >= 0.70.
  // Distinct nearby M5 zones and opposite-direction zones are never collapsed together.
  const distinctCandidates: MarkedZone[] = [];
  for (const candidate of rankedCandidates) {
    const dupIdx = distinctCandidates.findIndex(existing => areZonesDuplicates(existing, candidate, 0.70));

    if (dupIdx === -1) {
      distinctCandidates.push(candidate);
    } else {
      const existing = distinctCandidates[dupIdx];
      const existingFresh = getFreshnessTier(existing);
      const candidateFresh = getFreshnessTier(candidate);
      const existingTier = getZoneTier(existing.type);
      const candidateTier = getZoneTier(candidate.type);
      if (candidateFresh > existingFresh || (candidateFresh === existingFresh && candidateTier > existingTier)) {
        distinctCandidates[dupIdx] = candidate;
      }
    }
  }

  // Final ranking across tiers & directions preserving fresh-first priority
  distinctCandidates.sort((a, b) => {
    const freshDiff = getFreshnessTier(b) - getFreshnessTier(a);
    if (freshDiff !== 0) return freshDiff;
    return computeRankScore(b) - computeRankScore(a);
  });

  const maxResults = includeIneligible ? 24 : 10;
  return distinctCandidates.slice(0, maxResults).map(z => {
    z.timeframe = marketStructure?.timeframe || z.timeframe || 'M5';
    z.htfTrend = htfTrend || 'SIDEWAYS';
    z.htfTimeframe = htfTimeframe;
    z.htfReason = marketStructure?.htfReason;
    const isHtfDirAligned =
      (htfTrend === 'BULLISH' && z.direction === 'BUY') ||
      (htfTrend === 'BEARISH' && z.direction === 'SELL');
    if (isHtfDirAligned) {
      z.reasoning = `[${htfTimeframe} ${htfTrend} Trend Aligned] ` + z.reasoning;
    }
    return z;
  });
}

/**
 * Multi-zone Supply & Demand discovery engine.
 * Preserves ALL valid distinct institutional Supply and Demand zones (including secondary
 * zones and opposite-side zones when structurally valid), while strictly separating
 * horizontal Support/Resistance levels from full-candle Supply/Demand rectangles.
 */
export function identifySupplyAndDemandZones(
  candles: Candle[],
  marketStructure: MarketStructure,
  compiledStrategy?: CompilerOutput | null,
  currentPrice?: number,
  rejectedZones?: RejectedZoneRecord[],
  options?: { zoneBoundaryMode?: ZoneBoundaryMode; includeIneligible?: boolean; hasFormingCandle?: boolean }
): SupplyDemandDiscoveryResult {
  // Trade-execution candidates ALWAYS remain strictly filtered (HTF, strategy, rejected, non-terminal).
  const candidates = identifyCandidateZones(
    candles,
    marketStructure,
    compiledStrategy,
    currentPrice,
    rejectedZones,
    { ...options, includeIneligible: false }
  );

  // Discover ALL valid zones (including counter-HTF and strategy-ineligible zones) so
  // persistent multi-zone storage and chart display never lose legitimate structure.
  const allDiscoveredZones = identifyCandidateZones(
    candles,
    marketStructure,
    compiledStrategy,
    currentPrice,
    undefined,
    { ...options, includeIneligible: true }
  );

  const institutionalZones: MarkedZone[] = [];
  const srLevels: MarkedZone[] = [];

  for (const z of allDiscoveredZones) {
    if (z.zoneCategory === 'SUPPORT_RESISTANCE' || z.type === 'SUPPORT' || z.type === 'RESISTANCE') {
      srLevels.push(z);
    } else if (z.zoneCategory !== 'LIQUIDITY' && z.type !== 'SWING_LOW_LIQUIDITY' && z.type !== 'SWING_HIGH_LIQUIDITY') {
      institutionalZones.push(z);
    }
  }

  // Also include any S/R levels derived explicitly from marketStructure even if dualSideZones deduplicated them
  const srTimeframe = normalizeZoneTimeframe(marketStructure?.timeframe) || 'M5';
  const srPair = marketStructure?.pair || 'MARKET';
  const seenSrPrices = new Set(srLevels.map(s => `${s.type}:${((s.low + s.high) / 2).toFixed(5)}`));
  for (const sz of marketStructure?.supportZones || []) {
    const key = `SUPPORT:${((sz.priceMin + sz.priceMax) / 2).toFixed(5)}`;
    if (!seenSrPrices.has(key)) {
      seenSrPrices.add(key);
      const srKeyId = `sr_${sz.priceMin.toFixed(5)}_${sz.priceMax.toFixed(5)}`;
      srLevels.push({
        id: generateZoneId(srPair, 'SUPPORT', 'BUY', srTimeframe, srKeyId),
        zoneKey: buildDeterministicZoneKey(srPair, srTimeframe, 'BUY', 'SUPPORT', srKeyId),
        symbol: srPair,
        type: 'SUPPORT',
        direction: 'BUY',
        high: Number(sz.priceMax.toFixed(5)),
        low: Number(sz.priceMin.toFixed(5)),
        invalidationLevel: Number(sz.priceMin.toFixed(5)),
        strength: Math.min(100, (sz.strength || 1) * 20),
        createdAt: new Date().toISOString(),
        tapCount: 0,
        status: 'WAITING_FOR_TAP',
        mitigationStatus: 'FRESH',
        mitigationPct: 0,
        isFresh: true,
        timeframe: srTimeframe,
        zoneCategory: 'SUPPORT_RESISTANCE',
        zoneSubType: 'SUPPORT_LEVEL',
        reasoning: `Horizontal Support Level [${sz.priceMin.toFixed(5)} - ${sz.priceMax.toFixed(5)}]`
      });
    }
  }
  for (const rz of marketStructure?.resistanceZones || []) {
    const key = `RESISTANCE:${((rz.priceMin + rz.priceMax) / 2).toFixed(5)}`;
    if (!seenSrPrices.has(key)) {
      seenSrPrices.add(key);
      const srKeyId = `sr_${rz.priceMin.toFixed(5)}_${rz.priceMax.toFixed(5)}`;
      srLevels.push({
        id: generateZoneId(srPair, 'RESISTANCE', 'SELL', srTimeframe, srKeyId),
        zoneKey: buildDeterministicZoneKey(srPair, srTimeframe, 'SELL', 'RESISTANCE', srKeyId),
        symbol: srPair,
        type: 'RESISTANCE',
        direction: 'SELL',
        high: Number(rz.priceMax.toFixed(5)),
        low: Number(rz.priceMin.toFixed(5)),
        invalidationLevel: Number(rz.priceMax.toFixed(5)),
        strength: Math.min(100, (rz.strength || 1) * 20),
        createdAt: new Date().toISOString(),
        tapCount: 0,
        status: 'WAITING_FOR_TAP',
        mitigationStatus: 'FRESH',
        mitigationPct: 0,
        isFresh: true,
        timeframe: srTimeframe,
        zoneCategory: 'SUPPORT_RESISTANCE',
        zoneSubType: 'RESISTANCE_LEVEL',
        reasoning: `Horizontal Resistance Level [${rz.priceMin.toFixed(5)} - ${rz.priceMax.toFixed(5)}]`
      });
    }
  }

  const supplyZones = institutionalZones
    .filter(z => z.direction === 'SELL')
    .sort((a, b) => b.strength - a.strength);
  const demandZones = institutionalZones
    .filter(z => z.direction === 'BUY')
    .sort((a, b) => b.strength - a.strength);

  // Merge primary actionable candidate + ALL discovered institutional Supply & Demand zones
  // using strict deterministic zoneKey + IoU dedup (never broad percentage collapsing).
  const primaryZone = candidates[0] || null;
  const allZones: MarkedZone[] = [];
  const pushUniqueZone = (z: MarkedZone) => {
    if (z.zoneCategory === 'SUPPORT_RESISTANCE' || z.type === 'SUPPORT' || z.type === 'RESISTANCE') return;
    const dup = allZones.some(existing => areZonesDuplicates(existing, z, 0.70));
    if (!dup) allZones.push(z);
  };

  candidates.forEach(pushUniqueZone);
  institutionalZones.forEach(pushUniqueZone);

  return {
    primaryZone,
    candidates,
    supplyZones,
    demandZones,
    allZones: allZones.slice(0, 24),
    srLevels: srLevels.slice(0, 8)
  };
}

/**
 * Attaches discovered Supply/Demand zones and horizontal Support/Resistance levels
 * onto the primary persisted zone_data record without circular nesting, optionally
 * recording trade-gate qualification status separately from zone existence.
 */
export function attachZoneDiscoveryContext(
  zone: MarkedZone,
  discovery: Pick<SupplyDemandDiscoveryResult, 'allZones' | 'srLevels'>,
  tradeGateState?: {
    qualified: boolean;
    qualityScore?: number;
    blockReason?: string | null;
  }
): MarkedZone {
  const stripNested = (z: MarkedZone): MarkedZone => {
    const { markedZones: _mz, srLevels: _sr, ...rest } = z;
    return rest;
  };
  const updatedSelf: MarkedZone = {
    ...zone,
    ...(tradeGateState !== undefined
      ? {
          tradeQualified: tradeGateState.qualified,
          tradeQualityScore: tradeGateState.qualityScore ?? zone.tradeQualityScore,
          tradeBlockReason: tradeGateState.blockReason ?? null
        }
      : {})
  };
  const normalizedAll = (discovery.allZones || []).map(z =>
    z.id === updatedSelf.id ? stripNested(updatedSelf) : stripNested(z)
  );
  if (!normalizedAll.some(z => z.id === updatedSelf.id)) {
    normalizedAll.unshift(stripNested(updatedSelf));
  }
  return {
    ...updatedSelf,
    markedZones: normalizedAll,
    srLevels: (discovery.srLevels || []).map(stripNested)
  };
}

/**
 * Identifies high-quality Point of Interest (POI) / Marked Zone from market structure.
 * Legacy wrapper for identifyCandidateZones that returns only the single best candidate.
 */
export function identifyMarkedZone(
  candles: Candle[],
  marketStructure: MarketStructure,
  compiledStrategy?: CompilerOutput | null,
  currentPrice?: number,
  rejectedZones?: RejectedZoneRecord[],
  options?: { zoneBoundaryMode?: ZoneBoundaryMode; hasFormingCandle?: boolean }
): MarkedZone | null {
  const candidates = identifyCandidateZones(candles, marketStructure, compiledStrategy, currentPrice, rejectedZones, options);
  return candidates[0] || null;
}

/**
 * Checks whether price or incoming candle has tapped/entered the zone.
 * 
 * Strict SMC Retrace & Mitigation Rules:
 * 1. Temporal Check:
 *    A candle cannot tap a zone if it occurred at or before the zone's origin/displacement candle.
 * 
 * 2. Retrace Direction Check:
 *    - SELL Zone (Bearish Order Block, Supply, Resistance):
 *      The zone sits above price. A tap requires price to RETRACE UPWARDS into the zone:
 *      * Live currentPrice inside zone: currentPrice >= zone.low && currentPrice <= zone.invalidationLevel
 *      * OR incoming post-displacement candle wicked into zone: candle.high >= zone.low && candle.close <= zone.invalidationLevel
 *      * If currentPrice < zone.low AND candle.high < zone.low, price has NOT reached the zone. Return false.
 * 
 *    - BUY Zone (Bullish Order Block, Demand, Support):
 *      The zone sits below price. A tap requires price to RETRACE DOWNWARDS into the zone:
 *      * Live currentPrice inside zone: currentPrice <= zone.high && currentPrice >= zone.invalidationLevel
 *      * OR incoming post-displacement candle dipped into zone: candle.low <= zone.high && candle.close >= zone.invalidationLevel
 *      * If currentPrice > zone.high AND candle.low > zone.high, price has NOT reached the zone. Return false.
 */
export function isPriceInOrTappingZone(
  zone: MarkedZone,
  candle: Candle,
  currentPrice?: number
): boolean {
  if (!zone || !candle) return false;

  // 1. Temporal validation: Reject candles from at or before zone creation / displacement
  const refTime = zone.displacementCandleTime || zone.createdCandleTime;
  if (refTime && candle.timestamp) {
    const candleTime = new Date(candle.timestamp).getTime();
    const zoneOriginTime = new Date(refTime).getTime();
    if (!isNaN(candleTime) && !isNaN(zoneOriginTime) && candleTime <= zoneOriginTime) {
      return false;
    }
  }

  const activePrice = (currentPrice !== undefined && currentPrice !== null && !isNaN(currentPrice))
    ? currentPrice
    : candle.close;

  // 2. Retrace and tap evaluation based on zone direction
  if (zone.direction === 'SELL') {
    // For SELL, zone sits ABOVE. Market must retrace UP into [zone.low, zone.invalidationLevel]
    const livePriceInZone = activePrice >= zone.low && activePrice <= zone.invalidationLevel;
    const candleHighInZone = candle.high >= zone.low && candle.close <= zone.invalidationLevel;

    // Strict boundary: If neither live price nor candle high touched zone.low, it's NOT a tap
    return livePriceInZone || candleHighInZone;
  } else if (zone.direction === 'BUY') {
    // For BUY, zone sits BELOW. Market must retrace DOWN into [zone.invalidationLevel, zone.high]
    const livePriceInZone = activePrice <= zone.high && activePrice >= zone.invalidationLevel;
    const candleLowInZone = candle.low <= zone.high && candle.close >= zone.invalidationLevel;

    // Strict boundary: If neither live price nor candle low touched zone.high, it's NOT a tap
    return livePriceInZone || candleLowInZone;
  }

  // Fallback for neutral zones
  const livePriceInZone = activePrice >= zone.low && activePrice <= zone.high;
  const candleOverlaps = candle.low <= zone.high && candle.high >= zone.low;
  return livePriceInZone || candleOverlaps;
}

/**
 * Evaluates whether price action has confirmed a rejection of the marked zone.
 * 
 * Rejection criteria:
 * 1. Wick rejection: Lower shadow (BUY) or Upper shadow (SELL) testing the zone and springing back.
 * 2. Candle rejection bounce: Green candle (BUY) or Red candle (SELL) closing off the zone.
 * 3. Directional departure: Price advancing in trade direction away from the zone while holding invalidation.
 */
export interface ZoneRejectionResult {
  isRejected: boolean;
  rejectionType?: 'WICK' | 'BOUNCE' | 'DEPARTURE';
  rejectionReason: string;
}

export function evaluateZoneRejection(
  zone: MarkedZone,
  latestCandle: Candle,
  currentPrice: number,
  prevCandle?: Candle
): ZoneRejectionResult {
  const candleRange = Math.max(0.00001, latestCandle.high - latestCandle.low);

  if (zone.direction === 'BUY') {
    // Check if price broke invalidation
    if (latestCandle.close < zone.invalidationLevel || currentPrice < zone.invalidationLevel) {
      return { isRejected: false, rejectionReason: 'Price broke below BUY invalidation level.' };
    }

    // Did latest candle or previous candle actually reach into the zone?
    const candleReachedZone = latestCandle.low <= zone.high || (prevCandle && prevCandle.low <= zone.high);
    if (!candleReachedZone && currentPrice > zone.high) {
      return { isRejected: false, rejectionReason: 'Price has not tested the marked BUY zone.' };
    }

    // 1. Lower wick rejection (candle dipped into zone and sprang back up)
    const lowerWick = Math.min(latestCandle.open, latestCandle.close) - latestCandle.low;
    const lowerWickRatio = lowerWick / candleRange;
    if (lowerWickRatio >= 0.20 && latestCandle.low <= zone.high && latestCandle.close >= zone.low) {
      return {
        isRejected: true,
        rejectionType: 'WICK',
        rejectionReason: `Bullish wick rejection: Lower shadow ${(lowerWickRatio * 100).toFixed(0)}% tested zone [${zone.low} - ${zone.high}] and rejected upward.`
      };
    }

    // 2. Bullish candle close after tapping zone
    const isBullishCandle = latestCandle.close > latestCandle.open;
    if (isBullishCandle && candleReachedZone && latestCandle.close >= zone.low) {
      return {
        isRejected: true,
        rejectionType: 'BOUNCE',
        rejectionReason: `Bullish candle rejection: Closed green (${latestCandle.close.toFixed(5)} > ${latestCandle.open.toFixed(5)}) off marked zone.`
      };
    }

    // 3. Rejection bounce away from zone in trade direction (must have meaningful displacement off open & clear zone floor)
    const minBuyDepartureMove = Math.max(candleRange * 0.35, (zone.high - zone.low) * 0.3);
    if (candleReachedZone && (currentPrice - latestCandle.open) >= minBuyDepartureMove && currentPrice >= zone.high - (zone.high - zone.low) * 0.5) {
      return {
        isRejected: true,
        rejectionType: 'DEPARTURE',
        rejectionReason: `Bullish rejection bounce: Price (${currentPrice.toFixed(5)}) tested zone [${zone.low} - ${zone.high}] and displaced upward holding invalidation (${zone.invalidationLevel.toFixed(5)}).`
      };
    }
  } else if (zone.direction === 'SELL') {
    // Check if price broke invalidation
    if (latestCandle.close > zone.invalidationLevel || currentPrice > zone.invalidationLevel) {
      return { isRejected: false, rejectionReason: 'Price broke above SELL invalidation level.' };
    }

    // Did latest candle or previous candle actually reach into the zone?
    const candleReachedZone = latestCandle.high >= zone.low || (prevCandle && prevCandle.high >= zone.low);
    if (!candleReachedZone && currentPrice < zone.low) {
      return { isRejected: false, rejectionReason: 'Price has not tested the marked SELL zone.' };
    }

    // 1. Upper wick rejection (candle pushed into zone and rejected back down)
    const upperWick = latestCandle.high - Math.max(latestCandle.open, latestCandle.close);
    const upperWickRatio = upperWick / candleRange;
    if (upperWickRatio >= 0.20 && latestCandle.high >= zone.low && latestCandle.close <= zone.high) {
      return {
        isRejected: true,
        rejectionType: 'WICK',
        rejectionReason: `Bearish wick rejection: Upper shadow ${(upperWickRatio * 100).toFixed(0)}% tested zone [${zone.low} - ${zone.high}] and rejected downward.`
      };
    }

    // 2. Bearish candle close after tapping zone
    const isBearishCandle = latestCandle.close < latestCandle.open;
    if (isBearishCandle && candleReachedZone && latestCandle.close <= zone.high) {
      return {
        isRejected: true,
        rejectionType: 'BOUNCE',
        rejectionReason: `Bearish candle rejection: Closed red (${latestCandle.close.toFixed(5)} < ${latestCandle.open.toFixed(5)}) off marked zone.`
      };
    }

    // 3. Rejection bounce away from zone in trade direction (must have meaningful displacement off open & clear zone ceiling)
    const minSellDepartureMove = Math.max(candleRange * 0.35, (zone.high - zone.low) * 0.3);
    if (candleReachedZone && (latestCandle.open - currentPrice) >= minSellDepartureMove && currentPrice <= zone.low + (zone.high - zone.low) * 0.5) {
      return {
        isRejected: true,
        rejectionType: 'DEPARTURE',
        rejectionReason: `Bearish rejection bounce: Price (${currentPrice.toFixed(5)}) tested zone [${zone.low} - ${zone.high}] and displaced downward holding invalidation (${zone.invalidationLevel.toFixed(5)}).`
      };
    }
  }

  return { isRejected: false, rejectionReason: 'Awaiting clean price action rejection from marked zone.' };
}

/**
 * Detects if a large candle displacement has occurred departing from or contrary to the marked zone.
 * 
 * Strict SMC Rule:
 * If price has not tapped the zone and has not violated the invalidation level,
 * the system MUST stick with the entry position and marked zone UNLESS a large institutional
 * displacement candle is detected that indicates price is not coming to the zone.
 * 
 * A candle qualifies as a Large Candle Displacement if:
 * 1. It is a closed candle (either in candles history or latestCandle).
 * 2. Range expansion: range >= 1.6 * effectiveAtr.
 * 3. Dominant momentum body: body / range >= 0.55 (strong directional expansion).
 * 4. Directional departure:
 *    - For BUY zone: Bullish displacement candle expanding far above zone (> 3.5 * ATR away) without retrace.
 *    - For SELL zone: Bearish displacement candle expanding far below zone (> 3.5 * ATR away) without retrace.
 */
export function detectLargeDisplacementAway(
  zone: MarkedZone,
  candles?: Candle[],
  latestCandle?: Candle,
  effectiveAtr: number = 0.0005,
  _currentPrice?: number,
  options?: { maxDepartureAtrMultiplier?: number; maxDepartureMinPips?: number; pair?: string }
): { hasDisplaced: boolean; reason?: string; origin?: DisplacementOrigin } {
  if (!zone) return { hasDisplaced: false };

  const atr = effectiveAtr > 0 ? effectiveAtr : 0.0005;
  const maxAtrMult = options?.maxDepartureAtrMultiplier ?? ZONE_LIFECYCLE_DEFAULTS.maxDepartureAtrMultiplier;
  const maxMinPips = options?.maxDepartureMinPips ?? ZONE_LIFECYCLE_DEFAULTS.maxDepartureMinPips;
  const pipSize = resolveZonePipSize(options?.pair || zone.symbol || zone.id || '', zone.high);
  const departureLimit = Math.max(atr * maxAtrMult, pipSize * maxMinPips);

  const originIso = normalizeCandleTimestamp(
    zone.displacementCandleTime || zone.originCandleTime || zone.createdCandleTime || zone.originCandle
  );
  const originMs = originIso ? new Date(originIso).getTime() : NaN;

  const closedSeries = [...(candles || [])];
  if (latestCandle) {
    const latestIso = normalizeCandleTimestamp(latestCandle.timestamp);
    const alreadyIncluded =
      latestIso && closedSeries.some(c => normalizeCandleTimestamp(c.timestamp) === latestIso);
    if (!alreadyIncluded) {
      closedSeries.push(latestCandle);
    }
  }

  const sortedClosed = closedSeries
    .filter(c => c && Number.isFinite(Number(c.close)) && Number.isFinite(Number(c.high)) && Number.isFinite(Number(c.low)))
    .sort((a, b) => getTimestampMs(a.timestamp) - getTimestampMs(b.timestamp));

  // Only inspect closed candles strictly after zone origin/displacement
  for (let i = sortedClosed.length - 1; i >= 0; i--) {
    const c = sortedClosed[i];
    const cMs = getTimestampMs(c.timestamp);
    if (!Number.isNaN(originMs) && !Number.isNaN(cMs) && cMs <= originMs) {
      continue;
    }

    const cOpen = Number(c.open);
    const cHigh = Number(c.high);
    const cLow = Number(c.low);
    const cClose = Number(c.close);
    const range = Math.max(0.000001, cHigh - cLow);
    const body = Math.abs(cClose - cOpen);
    const bodyRatio = body / range;

    const isLargeCandle = range >= atr * 1.6 && bodyRatio >= 0.55;
    if (!isLargeCandle) continue;

    if (zone.direction === 'BUY') {
      const isBullish = cClose > cOpen;
      const departure = cClose - zone.high;
      if (isBullish && departure >= departureLimit) {
        const cIso = normalizeCandleTimestamp(c.timestamp) || String(c.timestamp);
        const departurePips = departure / pipSize;
        const reason = `Large bullish displacement candle (${(range / atr).toFixed(2)}x ATR, ${(bodyRatio * 100).toFixed(0)}% body) departed ${departurePips.toFixed(1)} pips above BUY zone [${zone.low} - ${zone.high}].`;
        return {
          hasDisplaced: true,
          reason,
          origin: {
            timestamp: cIso,
            direction: 'BULLISH',
            high: cHigh,
            low: cLow,
            atr,
            magnitude: Number(range.toFixed(5)),
            bodyRatio: Number(bodyRatio.toFixed(3)),
            priorZoneId: zone.id,
            invalidationReason: reason
          }
        };
      }
    } else if (zone.direction === 'SELL') {
      const isBearish = cClose < cOpen;
      const departure = zone.low - cClose;
      if (isBearish && departure >= departureLimit) {
        const cIso = normalizeCandleTimestamp(c.timestamp) || String(c.timestamp);
        const departurePips = departure / pipSize;
        const reason = `Large bearish displacement candle (${(range / atr).toFixed(2)}x ATR, ${(bodyRatio * 100).toFixed(0)}% body) departed ${departurePips.toFixed(1)} pips below SELL zone [${zone.low} - ${zone.high}].`;
        return {
          hasDisplaced: true,
          reason,
          origin: {
            timestamp: cIso,
            direction: 'BEARISH',
            high: cHigh,
            low: cLow,
            atr,
            magnitude: Number(range.toFixed(5)),
            bodyRatio: Number(bodyRatio.toFixed(3)),
            priorZoneId: zone.id,
            invalidationReason: reason
          }
        };
      }
    }
  }

  return { hasDisplaced: false };
}

/**
 * Evaluates the lifecycle state of a marked zone strictly using chronologically ordered
 * FULLY CLOSED candles (never allowing live currentPrice or forming candles to trigger
 * taps, mitigation, or invalidation).
 */
export function evaluateZoneState(
  zone: MarkedZone,
  latestClosedCandle: Candle,
  _currentPrice: number,
  atr?: number,
  candles?: Candle[],
  marketStructure?: MarketStructure,
  options?: ZoneEvaluationOptions
): ZoneEvaluationResult {
  const updatedZone: MarkedZone = { ...zone };
  const effectiveAtr = atr && atr > 0 ? atr : 0.0005;
  const pair = options?.pair || marketStructure?.pair || zone.symbol || zone.id || '';
  const timeframe = normalizeZoneTimeframe(options?.timeframe || marketStructure?.timeframe || zone.timeframe) || 'M5';
  const pipSize = resolveZonePipSize(pair, zone.high);
  const maxDepartureAtrMult = options?.maxDepartureAtrMultiplier ?? ZONE_LIFECYCLE_DEFAULTS.maxDepartureAtrMultiplier;
  const maxDepartureMinPips = options?.maxDepartureMinPips ?? ZONE_LIFECYCLE_DEFAULTS.maxDepartureMinPips;
  const maxDepartureTolerance = Math.max(effectiveAtr * maxDepartureAtrMult, pipSize * maxDepartureMinPips);
  const maxWaitingBarsAfterTap = options?.maxWaitingBarsAfterTap ?? getMaxWaitingBarsAfterTap(timeframe);

  // Normalize canonical deterministic identity fields when missing on legacy records
  const originIso = normalizeCandleTimestamp(zone.originCandleTime || zone.createdCandleTime || zone.originCandle);
  if (originIso) {
    updatedZone.originCandleTime = originIso;
    updatedZone.createdCandleTime = updatedZone.createdCandleTime ? (normalizeCandleTimestamp(updatedZone.createdCandleTime) || originIso) : originIso;
    updatedZone.originCandle = originIso;
  }
  if (!updatedZone.zoneKey && originIso) {
    updatedZone.zoneKey = buildDeterministicZoneKey(pair, timeframe, zone.direction, zone.type, originIso);
  }
  updatedZone.timeframe = timeframe;
  if (pair && !updatedZone.symbol) updatedZone.symbol = pair;

  // =========================================================================
  // 0. TERMINAL STATE IMMUTABILITY GUARD
  // Once invalidated, expired, or fully mitigated, a zone can NEVER revert to FRESH/active.
  // =========================================================================
  if (isTerminalZoneStatus(zone.status) || zone.mitigationStatus === 'FULLY_MITIGATED' || zone.mitigationStatus === 'INVALIDATED') {
    const terminalStatus: ZoneStatus =
      zone.mitigationStatus === 'INVALIDATED' || zone.status === 'INVALIDATED'
        ? 'INVALIDATED'
        : zone.mitigationStatus === 'FULLY_MITIGATED' || zone.status === 'FULLY_MITIGATED' || zone.status === 'MITIGATED'
        ? 'FULLY_MITIGATED'
        : zone.status;
    updatedZone.status = terminalStatus;
    updatedZone.isFresh = false;
    updatedZone.isMitigated = terminalStatus === 'FULLY_MITIGATED';
    updatedZone.isInvalidated = true;
    updatedZone.isTerminal = true;
    updatedZone.tradeQualified = false;
    return {
      status: terminalStatus,
      isTapped: false,
      isInvalidated: true,
      isRejected: false,
      reason: `Zone remains in terminal state ${terminalStatus}.`,
      updatedZone
    };
  }

  // =========================================================================
  // 1. BUILD CHRONOLOGICAL CLOSED-CANDLE SERIES (NO LIVE currentPrice LEAK)
  // =========================================================================
  let rawClosed = Array.isArray(candles) && candles.length > 0 ? [...candles] : [];
  if (options?.hasFormingCandle && rawClosed.length >= 2) {
    rawClosed = rawClosed.slice(0, -1);
  }

  rawClosed = rawClosed
    .filter(c => c && Number.isFinite(Number(c.open)) && Number.isFinite(Number(c.high)) && Number.isFinite(Number(c.low)) && Number.isFinite(Number(c.close)))
    .sort((a, b) => getTimestampMs(a.timestamp) - getTimestampMs(b.timestamp));

  // If latestClosedCandle is provided and not already the tail of rawClosed, append it ONLY if not older
  if (latestClosedCandle && Number.isFinite(Number(latestClosedCandle.close))) {
    const lIso = normalizeCandleTimestamp(latestClosedCandle.timestamp);
    const lMs = lIso ? new Date(lIso).getTime() : NaN;
    if (rawClosed.length === 0) {
      rawClosed.push(latestClosedCandle);
    } else {
      const tailMs = getTimestampMs(rawClosed[rawClosed.length - 1].timestamp);
      const alreadyPresent = lIso && rawClosed.some(c => normalizeCandleTimestamp(c.timestamp) === lIso);
      if (!alreadyPresent && (Number.isNaN(lMs) || Number.isNaN(tailMs) || lMs > tailMs)) {
        rawClosed.push(latestClosedCandle);
      }
    }
  }

  const effectiveLatestClosed = rawClosed[rawClosed.length - 1] || latestClosedCandle;
  const lastClosedClose = Number(effectiveLatestClosed.close);
  const lastClosedIso = normalizeCandleTimestamp(effectiveLatestClosed.timestamp);

  // =========================================================================
  // 2. COMPUTE GENUINE PER-TYPE MITIGATION METRICS (HISTORICAL OHLC ONLY)
  // =========================================================================
  const mitigation = computeZoneMitigation(updatedZone, rawClosed);

  updatedZone.mitigationStatus = mitigation.mitigationStatus;
  updatedZone.mitigationPct = mitigation.mitigationPct;
  updatedZone.maxWickPenetrationPct = mitigation.maxWickPenetrationPct;
  updatedZone.maxBodyPenetrationPct = mitigation.maxBodyPenetrationPct;
  if (mitigation.filledPercentage !== undefined) {
    updatedZone.filledPercentage = mitigation.filledPercentage;
  }
  updatedZone.closedBeyondMidpoint = mitigation.closedBeyondMidpoint;
  updatedZone.closedBeyondInvalidation = mitigation.closedBeyondInvalidation;
  updatedZone.tapCount = mitigation.tapCount;
  updatedZone.firstTapTime = mitigation.firstTapTime;
  updatedZone.lastTapTime = mitigation.lastTapTime;
  updatedZone.tappedAt = mitigation.firstTapTime; // Always actual candle timestamp, never scan time
  updatedZone.barsSinceTap = mitigation.barsSinceTap;
  updatedZone.barsSinceOrigin = mitigation.barsSinceOrigin;
  updatedZone.isFresh = mitigation.mitigationStatus === 'FRESH' && mitigation.tapCount === 0;
  updatedZone.isMitigated = mitigation.isMitigated;
  updatedZone.isInvalidated = mitigation.isInvalidated;

  // =========================================================================
  // 3. STRUCTURAL INVALIDATION CHECK (CLOSED CANDLE OHLC & OPPOSING CHOCH)
  // =========================================================================
  const hasOpposingChoch =
    (zone.direction === 'BUY' && Boolean(marketStructure?.CHOCH?.some(c => c.type === 'BEARISH_CHOCH'))) ||
    (zone.direction === 'SELL' && Boolean(marketStructure?.CHOCH?.some(c => c.type === 'BULLISH_CHOCH')));

  if (hasOpposingChoch && (zone.status === 'WAITING_FOR_TAP' || zone.status === 'ZONE_TAPPED' || zone.status === 'AWAITING_REJECTION' || zone.status === 'PARTIALLY_MITIGATED')) {
    updatedZone.status = 'INVALIDATED';
    updatedZone.mitigationStatus = 'INVALIDATED';
    updatedZone.isFresh = false;
    updatedZone.isInvalidated = true;
    updatedZone.invalidatedAt = lastClosedIso;
    updatedZone.invalidationReason = `Structural CHOCH detected contrary to ${zone.direction} marked zone.`;
    return {
      status: 'INVALIDATED',
      isTapped: false,
      isInvalidated: true,
      isRejected: false,
      reason: `Zone invalidated: ${updatedZone.invalidationReason}`,
      updatedZone
    };
  }

  const invLevel =
    zone.invalidationLevel !== undefined && zone.invalidationLevel !== null && Number.isFinite(Number(zone.invalidationLevel))
      ? Number(zone.invalidationLevel)
      : zone.direction === 'BUY'
      ? zone.low - (zone.high - zone.low) * 0.5
      : zone.high + (zone.high - zone.low) * 0.5;

  if (mitigation.closedBeyondInvalidation) {
    updatedZone.status = 'INVALIDATED';
    updatedZone.mitigationStatus = 'INVALIDATED';
    updatedZone.isFresh = false;
    updatedZone.isInvalidated = true;
    updatedZone.invalidatedAt = mitigation.invalidationTime || lastClosedIso;
    updatedZone.invalidationReason =
      zone.direction === 'BUY'
        ? `Closed candle (${(mitigation.invalidationPrice ?? lastClosedClose).toFixed(5)}) broke below BUY invalidation level (${invLevel.toFixed(5)}).`
        : `Closed candle (${(mitigation.invalidationPrice ?? lastClosedClose).toFixed(5)}) broke above SELL invalidation level (${invLevel.toFixed(5)}).`;
    return {
      status: 'INVALIDATED',
      isTapped: false,
      isInvalidated: true,
      isRejected: false,
      reason: `Zone invalidated: ${updatedZone.invalidationReason}`,
      updatedZone
    };
  }

  // =========================================================================
  // 4. FULL MITIGATION CHECK (PERMANENTLY BLOCKS FRESH ELIGIBILITY)
  // =========================================================================
  if (mitigation.mitigationStatus === 'FULLY_MITIGATED') {
    updatedZone.status = 'FULLY_MITIGATED';
    updatedZone.isFresh = false;
    updatedZone.isMitigated = true;
    updatedZone.isInvalidated = true;
    updatedZone.invalidationReason = `Zone fully mitigated (${mitigation.mitigationPct}% penetration, body ${mitigation.maxBodyPenetrationPct}%, wick ${mitigation.maxWickPenetrationPct}%, ${mitigation.tapCount} tap(s)).`;
    return {
      status: 'FULLY_MITIGATED',
      isTapped: false,
      isInvalidated: true,
      isRejected: false,
      reason: updatedZone.invalidationReason,
      updatedZone
    };
  }

  // =========================================================================
  // 5. DEPARTURE EXPIRY CHECK
  // Untouched WAITING_FOR_TAP zones hold within maxDepartureTolerance (default 30 pips / 3x ATR).
  // CONFIRMED zones expire strictly at getMaxDeparturePips() to match the execution gate
  // and prevent confirmed zones from remaining active long after the entry window closes.
  // =========================================================================
  const departure = zone.direction === 'SELL' ? zone.low - lastClosedClose : lastClosedClose - zone.high;
  const departurePips = departure / pipSize;
  const execMaxDeparturePips = getMaxDeparturePips(timeframe, pair, effectiveAtr, lastClosedClose);
  const execMaxDeparture = execMaxDeparturePips * pipSize;
  const isAlreadyConfirmed = zone.status === 'CONFIRMED';
  const effectiveDepartureLimit = isAlreadyConfirmed
    ? Math.min(maxDepartureTolerance, execMaxDeparture)
    : maxDepartureTolerance;

  if (departure > effectiveDepartureLimit) {
    updatedZone.status = 'EXPIRED';
    updatedZone.isFresh = false;
    updatedZone.isInvalidated = true;
    updatedZone.isTerminal = true;
    updatedZone.tradeQualified = false;
    updatedZone.expiredAt = lastClosedIso;
    updatedZone.terminalAt = lastClosedIso;
    updatedZone.expirationReason = isAlreadyConfirmed
      ? `Confirmed entry window closed: Closed price (${lastClosedClose.toFixed(5)}) departed ${departurePips.toFixed(1)} pips past ${zone.direction} zone [${zone.low.toFixed(5)} - ${zone.high.toFixed(5)}] (max allowable departure: ${execMaxDeparturePips.toFixed(1)} pips).`
      : `Closed price (${lastClosedClose.toFixed(5)}) departed ${departurePips.toFixed(1)} pips past ${zone.direction} zone [${zone.low.toFixed(5)} - ${zone.high.toFixed(5)}] (limit: ${(maxDepartureTolerance / pipSize).toFixed(1)} pips / ${maxDepartureAtrMult}x ATR).`;
    updatedZone.terminalReason = updatedZone.expirationReason;
    return {
      status: 'EXPIRED',
      isTapped: false,
      isInvalidated: true,
      isRejected: false,
      reason: `Zone expired: ${updatedZone.expirationReason}`,
      updatedZone
    };
  }

  // =========================================================================
  // 6. TAPPED / PARTIALLY MITIGATED / AWAITING REJECTION EVALUATION
  // =========================================================================
  const wasPreviouslyTapped =
    zone.status === 'ZONE_TAPPED' ||
    zone.status === 'AWAITING_REJECTION' ||
    zone.status === 'PARTIALLY_MITIGATED' ||
    zone.status === 'CONFIRMED' ||
    (zone.tapCount !== undefined && zone.tapCount > 0) ||
    Boolean(zone.firstTapTime || zone.tappedAt);

  if (mitigation.tapCount > 0 || wasPreviouslyTapped) {
    // Isolate closed candles strictly after zone origin/displacement for tap/retest analysis
    const refOriginMs = getTimestampMs(
      zone.displacementCandleTime || zone.originCandleTime || zone.createdCandleTime || zone.originCandle
    );
    const closedPostOrigin = rawClosed.filter(c => {
      const cMs = getTimestampMs(c.timestamp);
      return Number.isNaN(refOriginMs) || Number.isNaN(cMs) || cMs > refOriginMs;
    });

    const firstTapMs = getTimestampMs(mitigation.firstTapTime);
    const postTapCandles = !Number.isNaN(firstTapMs)
      ? closedPostOrigin.filter(c => {
          const cMs = getTimestampMs(c.timestamp);
          return !Number.isNaN(cMs) && cMs > firstTapMs;
        })
      : mitigation.firstTapIndex >= 0
      ? closedPostOrigin.slice(mitigation.firstTapIndex + 1)
      : [];

    const prevClosed = rawClosed.length >= 2 ? rawClosed[rawClosed.length - 2] : undefined;

    // 6a. Check clean close-through breakdown after tap (no rejection wick)
    const brokeThrough = postTapCandles.some(c => {
      const cRange = Math.max(Number(c.high) - Number(c.low), 0.00001);
      if (zone.direction === 'BUY') {
        const lowerWickRatio = (Math.min(Number(c.open), Number(c.close)) - Number(c.low)) / cRange;
        return Number(c.close) < zone.low && Number(c.close) < Number(c.open) && lowerWickRatio < 0.2;
      } else {
        const upperWickRatio = (Number(c.high) - Math.max(Number(c.open), Number(c.close))) / cRange;
        return Number(c.close) > zone.high && Number(c.close) > Number(c.open) && upperWickRatio < 0.2;
      }
    });

    if (brokeThrough) {
      updatedZone.status = 'INVALIDATED';
      updatedZone.mitigationStatus = 'INVALIDATED';
      updatedZone.isFresh = false;
      updatedZone.isInvalidated = true;
      updatedZone.invalidatedAt = lastClosedIso;
      updatedZone.invalidationReason = `After tapping, a closed candle sliced through ${zone.direction} zone [${zone.low} - ${zone.high}] without rejection wick.`;
      return {
        status: 'INVALIDATED',
        isTapped: false,
        isInvalidated: true,
        isRejected: false,
        reason: `Zone invalidated: ${updatedZone.invalidationReason}`,
        updatedZone
      };
    }

    // 6b. Check tap-waiting age expiry BEFORE returning any awaiting-rejection state
    const waitExpired = mitigation.barsSinceTap >= maxWaitingBarsAfterTap;
    const isLatestClosedTheFirstTap =
      mitigation.firstTapTime !== null && lastClosedIso !== null && mitigation.firstTapTime === lastClosedIso;

    // Evaluate rejection strictly on closed candle OHLC
    const rejection = evaluateZoneRejection(zone, effectiveLatestClosed, lastClosedClose, prevClosed);

    if (isLatestClosedTheFirstTap) {
      if (rejection.isRejected && (rejection.rejectionType === 'WICK' || rejection.rejectionType === 'BOUNCE')) {
        if (departure > execMaxDeparture) {
          updatedZone.status = 'EXPIRED';
          updatedZone.isFresh = false;
          updatedZone.isInvalidated = true;
          updatedZone.isTerminal = true;
          updatedZone.tradeQualified = false;
          updatedZone.expiredAt = lastClosedIso;
          updatedZone.terminalAt = lastClosedIso;
          updatedZone.expirationReason = `Confirmed entry window already closed on rejection candle: Closed price (${lastClosedClose.toFixed(5)}) departed ${departurePips.toFixed(1)} pips past ${zone.direction} zone [${zone.low.toFixed(5)} - ${zone.high.toFixed(5)}] (max allowable departure: ${execMaxDeparturePips.toFixed(1)} pips).`;
          updatedZone.terminalReason = updatedZone.expirationReason;
          return {
            status: 'EXPIRED',
            isTapped: false,
            isInvalidated: true,
            isRejected: false,
            reason: `Zone expired: ${updatedZone.expirationReason}`,
            updatedZone
          };
        }
        updatedZone.status = 'CONFIRMED';
        updatedZone.isFresh = false;
        return {
          status: 'CONFIRMED',
          isTapped: true,
          isInvalidated: false,
          isRejected: true,
          rejectionReason: rejection.rejectionReason,
          reason: `Zone valid: Closed candle (${lastClosedClose.toFixed(5)}) confirmed immediate rejection bounce off marked zone [${zone.low} - ${zone.high}]. ${rejection.rejectionReason}`,
          updatedZone
        };
      }

      updatedZone.status =
        mitigation.mitigationStatus === 'PARTIALLY_MITIGATED' ? 'PARTIALLY_MITIGATED' : 'ZONE_TAPPED';
      updatedZone.isFresh = false;
      return {
        status: updatedZone.status,
        isTapped: true,
        isInvalidated: false,
        isRejected: false,
        reason: `Zone tapped at ${mitigation.firstTapTime || 'closed candle'} (${mitigation.mitigationStatus}, ${mitigation.mitigationPct}% penetration). Awaiting next closed candle for rejection confirmation.`,
        updatedZone
      };
    }

    // Check confirmation on the latest closed post-tap candle(s)
    let madeRetest = rejection.isRejected && (rejection.rejectionType === 'WICK' || rejection.rejectionType === 'BOUNCE');
    if (!madeRetest && postTapCandles.length > 0 && !waitExpired) {
      const latestPostTap = postTapCandles[postTapCandles.length - 1];
      const cRange = Math.max(Number(latestPostTap.high) - Number(latestPostTap.low), 0.00001);
      if (zone.direction === 'BUY') {
        const lowerWickRatio = (Math.min(Number(latestPostTap.open), Number(latestPostTap.close)) - Number(latestPostTap.low)) / cRange;
        if (Number(latestPostTap.low) <= zone.high && Number(latestPostTap.close) >= zone.low && (Number(latestPostTap.close) > Number(latestPostTap.open) || lowerWickRatio >= 0.2)) {
          madeRetest = true;
        }
      } else {
        const upperWickRatio = (Number(latestPostTap.high) - Math.max(Number(latestPostTap.open), Number(latestPostTap.close))) / cRange;
        if (Number(latestPostTap.high) >= zone.low && Number(latestPostTap.close) <= zone.high && (Number(latestPostTap.close) < Number(latestPostTap.open) || upperWickRatio >= 0.2)) {
          madeRetest = true;
        }
      }
    }

    if (madeRetest && !waitExpired) {
      if (departure > execMaxDeparture) {
        updatedZone.status = 'EXPIRED';
        updatedZone.isFresh = false;
        updatedZone.isInvalidated = true;
        updatedZone.isTerminal = true;
        updatedZone.tradeQualified = false;
        updatedZone.expiredAt = lastClosedIso;
        updatedZone.terminalAt = lastClosedIso;
        updatedZone.expirationReason = `Confirmed entry window already closed on retest candle: Closed price (${lastClosedClose.toFixed(5)}) departed ${departurePips.toFixed(1)} pips past ${zone.direction} zone [${zone.low.toFixed(5)} - ${zone.high.toFixed(5)}] (max allowable departure: ${execMaxDeparturePips.toFixed(1)} pips).`;
        updatedZone.terminalReason = updatedZone.expirationReason;
        return {
          status: 'EXPIRED',
          isTapped: false,
          isInvalidated: true,
          isRejected: false,
          reason: `Zone expired: ${updatedZone.expirationReason}`,
          updatedZone
        };
      }
      updatedZone.status = 'CONFIRMED';
      updatedZone.isFresh = false;
      return {
        status: 'CONFIRMED',
        isTapped: true,
        isInvalidated: false,
        isRejected: true,
        rejectionReason: rejection.rejectionReason || 'Confirmed valid retest holding marked zone.',
        reason: `Zone valid: Closed candle confirmed retest respecting marked ${zone.direction} zone [${zone.low} - ${zone.high}] (${mitigation.mitigationStatus}, ${mitigation.mitigationPct}% penetration).`,
        updatedZone
      };
    }

    // 6c. Expire unconfirmed tapped / awaiting-rejection / partially-mitigated zones past maxWaitingBarsAfterTap
    if (waitExpired && zone.status !== 'CONFIRMED') {
      updatedZone.status = 'EXPIRED';
      updatedZone.isFresh = false;
      updatedZone.isInvalidated = true;
      updatedZone.isTerminal = true;
      updatedZone.tradeQualified = false;
      updatedZone.expiredAt = lastClosedIso;
      updatedZone.terminalAt = lastClosedIso;
      updatedZone.expirationReason = `Tapped zone waited ${mitigation.barsSinceTap} closed ${timeframe} candles without confirmed rejection (max: ${maxWaitingBarsAfterTap}).`;
      updatedZone.terminalReason = updatedZone.expirationReason;
      return {
        status: 'EXPIRED',
        isTapped: false,
        isInvalidated: true,
        isRejected: false,
        reason: `Zone expired: ${updatedZone.expirationReason}`,
        updatedZone
      };
    }

    // Previously confirmed zone stays confirmed until expired by departure or invalidated
    if (zone.status === 'CONFIRMED') {
      updatedZone.status = 'CONFIRMED';
      updatedZone.isFresh = false;
      return {
        status: 'CONFIRMED',
        isTapped: true,
        isInvalidated: false,
        isRejected: true,
        reason: `Confirmed ${zone.direction} zone [${zone.low} - ${zone.high}] remains valid (${departurePips.toFixed(1)} pips from edge).`,
        updatedZone
      };
    }

    // Still within wait window without confirmed rejection
    updatedZone.status =
      mitigation.mitigationStatus === 'PARTIALLY_MITIGATED' ? 'PARTIALLY_MITIGATED' : 'AWAITING_REJECTION';
    updatedZone.isFresh = false;
    return {
      status: updatedZone.status,
      isTapped: true,
      isInvalidated: false,
      isRejected: false,
      reason: `Zone [${zone.low} - ${zone.high}] tapped at ${mitigation.firstTapTime || 'prior closed candle'} (${mitigation.mitigationStatus}, ${mitigation.mitigationPct}% penetration, bar ${mitigation.barsSinceTap}/${maxWaitingBarsAfterTap}); awaiting closed-candle rejection confirmation.`,
      updatedZone
    };
  }

  // =========================================================================
  // 7. LARGE CANDLE DISPLACEMENT CHECK FOR UNTOUCHED ZONES (CLOSED CANDLES ONLY)
  // =========================================================================
  const displacementCheck = detectLargeDisplacementAway(
    zone,
    rawClosed.slice(0, -1),
    effectiveLatestClosed,
    effectiveAtr,
    lastClosedClose,
    { maxDepartureAtrMultiplier: maxDepartureAtrMult, maxDepartureMinPips: maxDepartureMinPips, pair }
  );
  if (displacementCheck.hasDisplaced) {
    updatedZone.status = 'EXPIRED';
    updatedZone.isFresh = false;
    updatedZone.isInvalidated = true;
    updatedZone.expiredAt = displacementCheck.origin?.timestamp || lastClosedIso;
    updatedZone.expirationReason = displacementCheck.reason || 'Large candle displacement departed without retrace.';
    updatedZone.displacementOrigin = displacementCheck.origin;
    return {
      status: 'EXPIRED',
      isTapped: false,
      isInvalidated: true,
      reason: displacementCheck.reason || 'Zone expired: Large candle displacement detected departing without retrace.',
      updatedZone,
      displacementOrigin: displacementCheck.origin
    };
  }

  // =========================================================================
  // 8. FRESH & UNTOUCHED: STICK TO ENTRY POSITION
  // =========================================================================
  updatedZone.status = 'WAITING_FOR_TAP';
  updatedZone.mitigationStatus = 'FRESH';
  updatedZone.isFresh = true;
  return {
    status: 'WAITING_FOR_TAP',
    isTapped: false,
    isInvalidated: false,
    reason: `Sticking with entry position: Closed price (${lastClosedClose.toFixed(5)}) has not tapped fresh marked zone [${zone.low} - ${zone.high}]. No large displacement or expiry detected.`,
    updatedZone
  };
}

function displacementAtrRatioClamp(ratio: number): number {
  return Math.max(0, Math.min(10, Number.isFinite(ratio) ? ratio : 0));
}
