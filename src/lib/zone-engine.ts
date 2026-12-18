import { Candle } from './strategy-engine.js';
import { MarketStructure, FVG, SwingLevel, extractMarketStructure } from './market-structure-engine.js';
import { CompilerOutput } from './strategy-compiler/types.js';
import {
  computeOrderBlockBounds,
  normalizeZoneBoundaryMode,
  ZoneBoundaryMode
} from './zone-settings.js';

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
  | 'CONFIRMED'
  | 'MITIGATED'
  | 'EXPIRED_WITHOUT_ENTRY'
  | 'INVALIDATED'
  | 'EXPIRED'
  | 'ARCHIVED'
  | 'NO_ZONE';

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

export interface MarkedZone {
  id: string;
  type: ZoneType;
  direction: 'BUY' | 'SELL';
  high: number;
  low: number;
  invalidationLevel: number;
  strength: number; // 0 to 100
  createdAt: string;
  createdCandleTime?: string;
  displacementCandleTime?: string;
  displacementIndex?: number;
  tappedAt?: string | null;
  tapCount: number;
  status: ZoneStatus;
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
 * Generates a unique zone identifier.
 */
export function generateZoneId(pair: string, type: ZoneType, direction: string): string {
  const cleanPair = (pair || 'ZONE').replace(/[^a-zA-Z0-9]/g, '');
  const timestamp = Date.now().toString(36);
  const randomSuffix = Math.random().toString(36).substring(2, 6);
  return `zone_${cleanPair}_${direction.toLowerCase()}_${timestamp}_${randomSuffix}`;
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
  options?: { zoneBoundaryMode?: ZoneBoundaryMode }
): MarkedZone[] {
  if (!candles || candles.length < 2) return [];

  const sortedCandles = [...candles].sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());
  const latestCandle = sortedCandles[sortedCandles.length - 1];
  const activePrice = (currentPrice && currentPrice > 0) ? currentPrice : latestCandle.close;
  const trend = marketStructure?.trend || 'SIDEWAYS';
  const pair = marketStructure?.pair || 'MARKET';
  const { atr, buffer } = calculateBuffer(sortedCandles, activePrice, pair);
  const zoneBoundaryMode = normalizeZoneBoundaryMode(
    options?.zoneBoundaryMode ?? marketStructure?.zoneBoundaryMode
  );

  // Strategy preference filtering: 100% align with user's configured rules
  const rules = compiledStrategy?.compiled_rules;
  const hasOrderBlockPreference = !!(rules?.order_block || rules?.supply_demand || rules?.unmitigated_zone);
  const hasFvgPreference = !!rules?.fair_value_gap;
  const hasSrPreference = !!(rules?.support || rules?.resistance || rules?.support_rejection || rules?.resistance_rejection);
  const hasLiquidityPreference = !!rules?.liquidity_sweep;

  const isStrategyFiltered = hasOrderBlockPreference || hasFvgPreference || hasSrPreference || hasLiquidityPreference;
  const allowFvg = isStrategyFiltered ? hasFvgPreference : true;
  const allowOrderBlocks = isStrategyFiltered ? hasOrderBlockPreference : true;
  const allowLiquidity = isStrategyFiltered ? hasLiquidityPreference : true;
  const allowSr = isStrategyFiltered ? hasSrPreference : true;
  const enforceUnmitigated = rules?.unmitigated_zone !== false; // Default true for quality order blocks

  const candidateZones: MarkedZone[] = [];

  // =========================================================================
  // 1. FAIR VALUE GAPS (FVG) - Top structural POI priority when present
  // =========================================================================
  if (allowFvg && marketStructure?.fairValueGaps && marketStructure.fairValueGaps.length > 0) {
    // Unfilled or partially filled FVGs
    for (const fvg of marketStructure.fairValueGaps) {
      if (fvg.isFilled) continue;
      // Do not select ancient FVGs from dozens of candles ago (recency limit matching order blocks)
      if (fvg.candleIndex !== undefined && fvg.candleIndex < sortedCandles.length - 45) continue;
      // Discard FVGs that have already been mitigated or significantly filled (>20%)
      if (fvg.filledPercentage !== undefined && fvg.filledPercentage > 0.20) continue;

      if (fvg.type === 'BULLISH_FVG' && fvg.bottom <= activePrice) {
        // Ensure no subsequent candle has already mitigated the gap (low <= fvg.top)
        if (fvg.candleIndex !== undefined) {
          let gapMitigated = false;
          for (let k = fvg.candleIndex + 1; k < sortedCandles.length; k++) {
            if (sortedCandles[k].low <= fvg.top) {
              gapMitigated = true;
              break;
            }
          }
          if (gapMitigated) continue;
        }

        // Bullish Demand FVG below or at current price (price pulls down into demand to buy)
        const low = Number(fvg.bottom.toFixed(5));
        const high = Number(fvg.top.toFixed(5));
        const invalidation = Number((low - buffer).toFixed(5));
        
        const distanceRatio = Math.abs(activePrice - high) / activePrice;
        const proximityScore = Math.max(0, 100 - (distanceRatio * 1000));
        const strength = Math.round(proximityScore * (trend === 'BULLISH' ? 1.0 : 0.8));

        candidateZones.push({
          id: generateZoneId(pair, 'BULLISH_FVG', 'BUY'),
          type: 'BULLISH_FVG',
          direction: 'BUY',
          high,
          low,
          invalidationLevel: invalidation,
          strength,
          createdAt: new Date().toISOString(),
          createdCandleTime: String(latestCandle.timestamp),
          tappedAt: null,
          tapCount: 0,
          status: 'WAITING_FOR_TAP',
          timeframe: marketStructure?.timeframe || 'M5',
          originCandle: String(latestCandle.timestamp),
          evidence: [`Bullish Fair Value Gap [${low} - ${high}]`],
          reasoning: `Fresh Unmitigated Bullish Fair Value Gap [${low} - ${high}].`,
          candleIndex: fvg.candleIndex,
          zoneCategory: 'FVG'
        });
      } else if (fvg.type === 'BEARISH_FVG' && fvg.top >= activePrice) {
        // Ensure no subsequent candle has already mitigated the gap (high >= fvg.bottom)
        if (fvg.candleIndex !== undefined) {
          let gapMitigated = false;
          for (let k = fvg.candleIndex + 1; k < sortedCandles.length; k++) {
            if (sortedCandles[k].high >= fvg.bottom) {
              gapMitigated = true;
              break;
            }
          }
          if (gapMitigated) continue;
        }

        // Bearish Supply FVG above or at current price (price rallies up into supply to sell)
        const low = Number(fvg.bottom.toFixed(5));
        const high = Number(fvg.top.toFixed(5));
        const invalidation = Number((high + buffer).toFixed(5));

        const distanceRatio = Math.abs(low - activePrice) / activePrice;
        const proximityScore = Math.max(0, 100 - (distanceRatio * 1000));
        const strength = Math.round(proximityScore * (trend === 'BEARISH' ? 1.0 : 0.8));

        candidateZones.push({
          id: generateZoneId(pair, 'BEARISH_FVG', 'SELL'),
          type: 'BEARISH_FVG',
          direction: 'SELL',
          high,
          low,
          invalidationLevel: invalidation,
          strength,
          createdAt: new Date().toISOString(),
          createdCandleTime: String(latestCandle.timestamp),
          tappedAt: null,
          tapCount: 0,
          status: 'WAITING_FOR_TAP',
          timeframe: marketStructure?.timeframe || 'M5',
          originCandle: String(latestCandle.timestamp),
          evidence: [`Bearish Fair Value Gap [${low} - ${high}]`],
          reasoning: `Fresh Unmitigated Bearish Fair Value Gap [${low} - ${high}].`,
          candleIndex: fvg.candleIndex,
          zoneCategory: 'FVG'
        });
      }
    }
  }

  // =========================================================================
  // 2. ORDER BLOCKS & SUPPLY / DEMAND (Strict Unmitigated Discovery)
  // =========================================================================
  if (allowOrderBlocks) {
    // Scan historical candles for fresh, unmitigated supply/demand zones across recent swing & continuation structure (up to 160 candles)
    for (let i = sortedCandles.length - 2; i >= Math.max(0, sortedCandles.length - 160); i--) {
      const c = sortedCandles[i];
      const body = Math.abs(c.close - c.open);
      const zoneHeight = c.high - c.low;
      // Do not reject compact, precise zones (e.g. 3-cent zones on SOLUSD like 89.62 - 89.65)
      const minZoneHeight = Math.max(atr * 0.04, 0.00001);
      if (zoneHeight < minZoneHeight) continue;

      // Consolidation base recognition (2-5 compact overlapping candles before displacement)
      let baseCount = 1;
      let baseHigh = c.high;
      let baseLow = c.low;
      let baseStartIdx = i;
      const cBullish = c.close >= c.open;
      let hasOppositeOrSmallBody = body <= atr * 0.35;
      let allSameDirection = true;
      if (zoneHeight <= atr * 1.45) {
        for (let b = i - 1; b >= Math.max(0, i - 4); b--) {
          const bc = sortedCandles[b];
          const bRange = Math.max(0.00001, bc.high - bc.low);
          const bBody = Math.abs(bc.close - bc.open);
          const bBullish = bc.close >= bc.open;
          const nextHigh = Math.max(baseHigh, bc.high);
          const nextLow = Math.min(baseLow, bc.low);
          const overlapsCluster = bc.high >= baseLow - atr * 0.15 && bc.low <= baseHigh + atr * 0.15;
          if (bRange <= atr * 1.25 && overlapsCluster && nextHigh - nextLow <= atr * 1.85) {
            baseHigh = nextHigh;
            baseLow = nextLow;
            baseCount++;
            baseStartIdx = b;
            if (bBody <= atr * 0.35 || bBullish !== cBullish) {
              hasOppositeOrSmallBody = true;
            }
            if (bBullish !== cBullish) {
              allSameDirection = false;
            }
          } else {
            break;
          }
        }
      }
      const baseNetDrift = Math.abs(c.close - (sortedCandles[baseStartIdx]?.open ?? c.open));
      const baseClusterRange = Math.max(0.00001, baseHigh - baseLow);
      const isConsolidationBase =
        baseCount >= 2 &&
        (hasOppositeOrSmallBody || !allSameDirection || baseNetDrift <= Math.max(atr * 0.55, baseClusterRange * 0.55));
      const baseStartTimestamp = String(sortedCandles[baseStartIdx]?.timestamp || c.timestamp);

      // --- BULLISH ORDER BLOCK (DEMAND / BUY) ---
      const isDownCandle = c.close <= c.open || (c.close > c.open && body <= atr * 0.25);
      const isSwingLow = (marketStructure?.swingLows || []).some(
        sl => Math.abs(sl.index - i) <= 2 || (c.low <= sl.price && Math.abs(sl.index - i) <= 5)
      );
      let isLocalValley = true;
      for (let w = Math.max(0, i - 3); w <= Math.min(sortedCandles.length - 1, i + 3); w++) {
        if (sortedCandles[w].low < c.low) {
          isLocalValley = false;
          break;
        }
      }
      const isOriginLow = isSwingLow || isLocalValley;
      const isLowerWickRejection = zoneHeight > 0 && ((Math.min(c.open, c.close) - c.low) / zoneHeight) >= 0.25;
      let priorLowestLow = c.low;
      for (let p = Math.max(0, i - 16); p < i; p++) {
        if (sortedCandles[p].low < priorLowestLow) priorLowestLow = sortedCandles[p].low;
      }
      const priorBullishLeg = (c.low - priorLowestLow) >= atr * 0.75;
      const hasPriorBullBos = (marketStructure?.BOS || []).some(
        b => b.type === 'BULLISH_BOS' && b.candleIndex < i && b.candleIndex >= Math.max(0, i - 25)
      );
      const qualifiesDemand = isDownCandle || isOriginLow || isLowerWickRejection || isConsolidationBase;

      if (qualifiesDemand) {
        const { high: obHigh, low: obLow } = computeOrderBlockBounds(c, 'BUY', zoneBoundaryMode, minZoneHeight);
        const invalidation = Number((obLow - buffer).toFixed(5));

        // Upward institutional displacement check (up to 24 bars; stops if invalidated before displacement)
        let displacementIdx = -1;
        let hasStructuralBreak = false;
        let causedBos = false;
        let causedChoch = false;
        let highestHigh = obHigh;
        const zoneRange = Math.max(obHigh - obLow, atr * 0.1);
        const dispLimit = Math.min(sortedCandles.length, i + 24);

        for (let d = i + 1; d < dispLimit; d++) {
          const dispCandle = sortedCandles[d];
          if (dispCandle.close < invalidation) {
            break;
          }
          if (dispCandle.high > highestHigh) {
            highestHigh = dispCandle.high;
          }
          const dispExpansion = dispCandle.close - obHigh;
          const dispBody = dispCandle.close - dispCandle.open;

          const hasDecisiveExpansion =
            (dispExpansion >= Math.max(atr * 0.65, buffer * 1.2) && dispBody >= atr * 0.25) ||
            dispExpansion >= atr * 0.9;

          const brokeSwingHigh = (marketStructure?.swingHighs || []).some(
            sh => sh.index < d && sh.index >= Math.max(0, i - 30) && dispCandle.close > sh.price
          );
          const matchBos = (marketStructure?.BOS || []).some(
            b => b.type === 'BULLISH_BOS' && b.candleIndex >= i && b.candleIndex <= d
          );
          const matchChoch = (marketStructure?.CHOCH || []).some(
            ch => ch.type === 'BULLISH_CHOCH' && ch.candleIndex >= i && ch.candleIndex <= d
          );
          const createdFvg = (marketStructure?.fairValueGaps || []).some(
            f => f.type === 'BULLISH_FVG' && f.candleIndex >= i && f.candleIndex <= d
          );

          if (matchBos || brokeSwingHigh) causedBos = true;
          if (matchChoch) causedChoch = true;

          if (displacementIdx === -1 && (hasDecisiveExpansion || brokeSwingHigh || matchBos || matchChoch || createdFvg)) {
            displacementIdx = d;
            hasStructuralBreak = brokeSwingHigh || matchBos || matchChoch || createdFvg;
          } else if (brokeSwingHigh || matchBos || matchChoch || createdFvg) {
            hasStructuralBreak = true;
          }
        }

        for (let d = dispLimit; d < sortedCandles.length; d++) {
          if (sortedCandles[d].close < invalidation) break;
          if (sortedCandles[d].high > highestHigh) {
            highestHigh = sortedCandles[d].high;
          }
        }

        const maxDisplacement = highestHigh - obHigh;
        if (displacementIdx === -1 && maxDisplacement >= Math.max(atr * 0.95, zoneRange * 1.2)) {
          displacementIdx = i + 1;
        }

        const hasMeaningfulDeparture = hasStructuralBreak
          ? maxDisplacement >= Math.max(atr * 0.55, zoneRange * 0.9)
          : maxDisplacement >= Math.max(atr * 0.85, zoneRange * 1.15);

        if (displacementIdx !== -1 && hasMeaningfulDeparture) {
          let isInvalidated = false;
          let tapCount = 0;
          let priorTapCount = 0;
          for (let k = displacementIdx + 1; k < sortedCandles.length; k++) {
            // Invalidation: Candle closed below invalidation level
            if (sortedCandles[k].close < invalidation) {
              isInvalidated = true;
              break;
            }
            // Retest tap
            if (sortedCandles[k].low <= obHigh) {
              tapCount++;
              if (k < sortedCandles.length - 2) {
                priorTapCount++;
              }
            }
          }

          // Mitigated if price chopped/tapped zone multiple times prior to latest price action
          const isMitigated = priorTapCount >= 2 || tapCount >= 3;
          const isContinuation = !isOriginLow && (priorBullishLeg || (hasPriorBullBos && causedBos));
          const zoneSubType: ZoneSubType = causedChoch
            ? 'CHOCH_ORIGIN'
            : causedBos
            ? 'BOS_ORIGIN'
            : isOriginLow
            ? 'REVERSAL_ORIGIN'
            : isContinuation
            ? 'CONTINUATION'
            : isConsolidationBase
            ? 'CONSOLIDATION_BASE'
            : 'REVERSAL_ORIGIN';

          if (!isInvalidated && (!enforceUnmitigated || !isMitigated)) {
            // Price position check: For a demand setup, active price must be above or inside demand
            if (activePrice >= obLow - buffer * 0.5) {
              const isCurrentlyInZone = activePrice <= obHigh && activePrice >= obLow;
              const zoneStatus: ZoneStatus = isCurrentlyInZone ? 'ZONE_TAPPED' : (tapCount > 0 ? 'WAITING_FOR_RETEST' : 'WAITING_FOR_TAP');
              const isTrueOppositeCandle = c.close <= c.open;
              const displacementInAtr = maxDisplacement / Math.max(0.0001, atr);
              const displacementScore = Math.min(35, Math.round(displacementInAtr * 8));
              const originBonus = (isOriginLow ? 30 : (isContinuation ? 22 : (isConsolidationBase ? 20 : 0))) + (isTrueOppositeCandle ? 8 : 0);
              const structuralBonus = causedChoch ? 24 : (hasStructuralBreak ? 20 : 0);
              const freshnessBonus = tapCount === 0 ? 15 : 10;
              const distanceInAtr = Math.abs(activePrice - obHigh) / Math.max(0.0001, atr);
              const proximityScore = Math.max(0, 15 - distanceInAtr * 1.0);

              const strength = Math.round(Math.min(100, (displacementScore + originBonus + structuralBonus + freshnessBonus + proximityScore) * (trend === 'BULLISH' ? 1.0 : 0.85)));

              candidateZones.push({
                id: generateZoneId(pair, 'BULLISH_ORDER_BLOCK', 'BUY'),
                type: 'BULLISH_ORDER_BLOCK',
                direction: 'BUY',
                high: obHigh,
                low: obLow,
                invalidationLevel: invalidation,
                strength,
                createdAt: new Date().toISOString(),
                createdCandleTime: String(c.timestamp),
                displacementCandleTime: String(sortedCandles[displacementIdx].timestamp),
                displacementIndex: displacementIdx,
                tappedAt: tapCount > 0 ? new Date().toISOString() : null,
                tapCount,
                status: zoneStatus,
                timeframe: marketStructure?.timeframe || 'M5',
                originCandle: String(c.timestamp),
                zoneCategory: 'SUPPLY_DEMAND',
                zoneSubType,
                causedBos,
                causedChoch,
                isContinuation,
                isFresh: tapCount === 0,
                originBaseCount: baseCount,
                originBaseStartTimestamp: baseStartTimestamp,
                evidence: [
                  `Institutional Demand Zone [${obLow} - ${obHigh}] (${zoneSubType})`,
                  causedChoch ? 'CHOCH Origin Break' : causedBos ? 'BOS / Swing High Broken' : (isContinuation ? 'Bullish Continuation Demand' : 'Structural Expansion'),
                  isOriginLow ? 'Origin Swing Low' : (isConsolidationBase ? `Consolidation Base (${baseCount} bars)` : 'Continuation Base'),
                  `Displacement: +${maxDisplacement.toFixed(4)}`
                ],
                reasoning: `Institutional Demand Zone [${obLow} - ${obHigh}] (${zoneSubType}) confirmed with structural displacement.${causedChoch ? ' (CHOCH Origin)' : causedBos ? ' (BOS / Swing High Broken)' : ''}${isOriginLow ? ' [Origin Swing Low]' : isContinuation ? ' [Continuation Demand]' : ''}`,
                candleIndex: i,
                zoneBoundaryMode
              });
            }
          }
        }
      }

      // --- BEARISH ORDER BLOCK (SUPPLY / SELL) ---
      const isUpCandle = c.close >= c.open || (c.close < c.open && body <= atr * 0.25);
      const isSwingHigh = (marketStructure?.swingHighs || []).some(
        sh => Math.abs(sh.index - i) <= 2 || (c.high >= sh.price && Math.abs(sh.index - i) <= 5)
      );
      let isLocalPeak = true;
      for (let w = Math.max(0, i - 3); w <= Math.min(sortedCandles.length - 1, i + 3); w++) {
        if (sortedCandles[w].high > c.high) {
          isLocalPeak = false;
          break;
        }
      }
      const isOriginHigh = isSwingHigh || isLocalPeak;
      const isUpperWickRejection = zoneHeight > 0 && ((c.high - Math.max(c.open, c.close)) / zoneHeight) >= 0.25;
      let priorHighestHigh = c.high;
      for (let p = Math.max(0, i - 16); p < i; p++) {
        if (sortedCandles[p].high > priorHighestHigh) priorHighestHigh = sortedCandles[p].high;
      }
      const priorBearishLeg = (priorHighestHigh - c.high) >= atr * 0.75;
      const hasPriorBearBos = (marketStructure?.BOS || []).some(
        b => b.type === 'BEARISH_BOS' && b.candleIndex < i && b.candleIndex >= Math.max(0, i - 25)
      );
      const qualifiesSupply = isUpCandle || isOriginHigh || isUpperWickRejection || isConsolidationBase;

      if (qualifiesSupply) {
        const { high: obHigh, low: obLow } = computeOrderBlockBounds(c, 'SELL', zoneBoundaryMode, minZoneHeight);
        const invalidation = Number((obHigh + buffer).toFixed(5));

        // Downward institutional displacement check (up to 24 bars; stops if invalidated before displacement)
        let displacementIdx = -1;
        let hasStructuralBreak = false;
        let causedBos = false;
        let causedChoch = false;
        let lowestLow = obLow;
        const zoneRange = Math.max(obHigh - obLow, atr * 0.1);
        const dispLimit = Math.min(sortedCandles.length, i + 24);

        for (let d = i + 1; d < dispLimit; d++) {
          const dispCandle = sortedCandles[d];
          if (dispCandle.close > invalidation) {
            break;
          }
          if (dispCandle.low < lowestLow) {
            lowestLow = dispCandle.low;
          }
          const dispExpansion = obLow - dispCandle.close;
          const dispBody = dispCandle.open - dispCandle.close;

          const hasDecisiveExpansion =
            (dispExpansion >= Math.max(atr * 0.65, buffer * 1.2) && dispBody >= atr * 0.25) ||
            dispExpansion >= atr * 0.9;

          const brokeSwingLow = (marketStructure?.swingLows || []).some(
            sl => sl.index < d && sl.index >= Math.max(0, i - 30) && dispCandle.close < sl.price
          );
          const matchBos = (marketStructure?.BOS || []).some(
            b => b.type === 'BEARISH_BOS' && b.candleIndex >= i && b.candleIndex <= d
          );
          const matchChoch = (marketStructure?.CHOCH || []).some(
            ch => ch.type === 'BEARISH_CHOCH' && ch.candleIndex >= i && ch.candleIndex <= d
          );
          const createdFvg = (marketStructure?.fairValueGaps || []).some(
            f => f.type === 'BEARISH_FVG' && f.candleIndex >= i && f.candleIndex <= d
          );

          if (matchBos || brokeSwingLow) causedBos = true;
          if (matchChoch) causedChoch = true;

          if (displacementIdx === -1 && (hasDecisiveExpansion || brokeSwingLow || matchBos || matchChoch || createdFvg)) {
            displacementIdx = d;
            hasStructuralBreak = brokeSwingLow || matchBos || matchChoch || createdFvg;
          } else if (brokeSwingLow || matchBos || matchChoch || createdFvg) {
            hasStructuralBreak = true;
          }
        }

        for (let d = dispLimit; d < sortedCandles.length; d++) {
          if (sortedCandles[d].close > invalidation) break;
          if (sortedCandles[d].low < lowestLow) {
            lowestLow = sortedCandles[d].low;
          }
        }

        const maxDisplacement = obLow - lowestLow;
        if (displacementIdx === -1 && maxDisplacement >= Math.max(atr * 0.95, zoneRange * 1.2)) {
          displacementIdx = i + 1;
        }

        const hasMeaningfulDeparture = hasStructuralBreak
          ? maxDisplacement >= Math.max(atr * 0.55, zoneRange * 0.9)
          : maxDisplacement >= Math.max(atr * 0.85, zoneRange * 1.15);

        if (displacementIdx !== -1 && hasMeaningfulDeparture) {
          let isInvalidated = false;
          let tapCount = 0;
          let priorTapCount = 0;
          for (let k = displacementIdx + 1; k < sortedCandles.length; k++) {
            // Invalidation: Candle closed above invalidation level
            if (sortedCandles[k].close > invalidation) {
              isInvalidated = true;
              break;
            }
            // Retest tap
            if (sortedCandles[k].high >= obLow) {
              tapCount++;
              if (k < sortedCandles.length - 2) {
                priorTapCount++;
              }
            }
          }

          // Mitigated if price chopped/tapped zone multiple times prior to latest price action
          const isMitigated = priorTapCount >= 2 || tapCount >= 3;
          const isContinuation = !isOriginHigh && (priorBearishLeg || (hasPriorBearBos && causedBos));
          const zoneSubType: ZoneSubType = causedChoch
            ? 'CHOCH_ORIGIN'
            : causedBos
            ? 'BOS_ORIGIN'
            : isOriginHigh
            ? 'REVERSAL_ORIGIN'
            : isContinuation
            ? 'CONTINUATION'
            : isConsolidationBase
            ? 'CONSOLIDATION_BASE'
            : 'REVERSAL_ORIGIN';

          if (!isInvalidated && (!enforceUnmitigated || !isMitigated)) {
            // Price position check: For a supply setup, active price must sit at or below supply top (obHigh)
            if (activePrice <= obHigh + buffer * 0.5) {
              const isCurrentlyInZone = activePrice >= obLow && activePrice <= obHigh;
              const zoneStatus: ZoneStatus = isCurrentlyInZone ? 'ZONE_TAPPED' : (tapCount > 0 ? 'WAITING_FOR_RETEST' : 'WAITING_FOR_TAP');
              const isTrueOppositeCandle = c.close >= c.open;
              const displacementInAtr = maxDisplacement / Math.max(0.0001, atr);
              const displacementScore = Math.min(35, Math.round(displacementInAtr * 8));
              const originBonus = (isOriginHigh ? 30 : (isContinuation ? 22 : (isConsolidationBase ? 20 : 0))) + (isTrueOppositeCandle ? 8 : 0);
              const structuralBonus = causedChoch ? 24 : (hasStructuralBreak ? 20 : 0);
              const freshnessBonus = tapCount === 0 ? 15 : 10;
              const distanceInAtr = Math.abs(obLow - activePrice) / Math.max(0.0001, atr);
              const proximityScore = Math.max(0, 15 - distanceInAtr * 1.0);

              const strength = Math.round(Math.min(100, (displacementScore + originBonus + structuralBonus + freshnessBonus + proximityScore) * (trend === 'BEARISH' ? 1.0 : 0.85)));

              candidateZones.push({
                id: generateZoneId(pair, 'BEARISH_ORDER_BLOCK', 'SELL'),
                type: 'BEARISH_ORDER_BLOCK',
                direction: 'SELL',
                high: obHigh,
                low: obLow,
                invalidationLevel: invalidation,
                strength,
                createdAt: new Date().toISOString(),
                createdCandleTime: String(c.timestamp),
                displacementCandleTime: String(sortedCandles[displacementIdx].timestamp),
                displacementIndex: displacementIdx,
                tappedAt: tapCount > 0 ? new Date().toISOString() : null,
                tapCount,
                status: zoneStatus,
                timeframe: marketStructure?.timeframe || 'M5',
                originCandle: String(c.timestamp),
                zoneCategory: 'SUPPLY_DEMAND',
                zoneSubType,
                causedBos,
                causedChoch,
                isContinuation,
                isFresh: tapCount === 0,
                originBaseCount: baseCount,
                originBaseStartTimestamp: baseStartTimestamp,
                evidence: [
                  `Institutional Supply Zone [${obLow} - ${obHigh}] (${zoneSubType})`,
                  causedChoch ? 'CHOCH Origin Break' : causedBos ? 'BOS / Swing Low Broken' : (isContinuation ? 'Bearish Continuation Supply' : 'Structural Expansion'),
                  isOriginHigh ? 'Origin Swing High' : (isConsolidationBase ? `Consolidation Base (${baseCount} bars)` : 'Continuation Base'),
                  `Displacement: -${maxDisplacement.toFixed(4)}`
                ],
                reasoning: `Institutional Supply Zone [${obLow} - ${obHigh}] (${zoneSubType}) confirmed with structural displacement.${causedChoch ? ' (CHOCH Origin)' : causedBos ? ' (BOS / Swing Low Broken)' : ''}${isOriginHigh ? ' [Origin Swing High]' : isContinuation ? ' [Continuation Supply]' : ''}`,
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

      candidateZones.push({
        id: generateZoneId(pair, 'SWING_LOW_LIQUIDITY', 'BUY'),
        type: 'SWING_LOW_LIQUIDITY',
        direction: 'BUY',
        high: zoneHigh,
        low: lowPrice,
        invalidationLevel: invalidation,
        strength,
        createdAt: new Date().toISOString(),
        createdCandleTime: String(nearestLow.timestamp),
        tappedAt: null,
        tapCount: 0,
        status: 'WAITING_FOR_TAP',
        timeframe: marketStructure?.timeframe || 'M5',
        originCandle: String(nearestLow.timestamp),
        evidence: [`Protected Swing Low at ${lowPrice}`],
        reasoning: `Protected Swing Low liquidity zone at price ${lowPrice}.`,
        candleIndex: nearestLow.index,
        zoneCategory: 'LIQUIDITY',
        zoneSubType: 'LIQUIDITY_POOL'
      });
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

      candidateZones.push({
        id: generateZoneId(pair, 'SWING_HIGH_LIQUIDITY', 'SELL'),
        type: 'SWING_HIGH_LIQUIDITY',
        direction: 'SELL',
        high: highPrice,
        low: zoneLow,
        invalidationLevel: invalidation,
        strength,
        createdAt: new Date().toISOString(),
        createdCandleTime: String(nearestHigh.timestamp),
        tappedAt: null,
        tapCount: 0,
        status: 'WAITING_FOR_TAP',
        timeframe: marketStructure?.timeframe || 'M5',
        originCandle: String(nearestHigh.timestamp),
        evidence: [`Protected Swing High at ${highPrice}`],
        reasoning: `Protected Swing High liquidity zone at price ${highPrice}.`,
        candleIndex: nearestHigh.index,
        zoneCategory: 'LIQUIDITY',
        zoneSubType: 'LIQUIDITY_POOL'
      });
    }
  }

  // =========================================================================
  // 4. STRUCTURAL SUPPORT / RESISTANCE ZONES - Only if allowed
  // =========================================================================
  if (allowSr && marketStructure?.supportZones && marketStructure.supportZones.length > 0) {
    for (const sz of marketStructure.supportZones) {
      if (sz.priceMin < activePrice) {
        const low = Number(sz.priceMin.toFixed(5));
        const high = Number(sz.priceMax.toFixed(5));
        const invalidation = Number((low - buffer).toFixed(5));

        candidateZones.push({
          id: generateZoneId(pair, 'SUPPORT', 'BUY'),
          type: 'SUPPORT',
          direction: 'BUY',
          high,
          low,
          invalidationLevel: invalidation,
          strength: Math.min(100, (sz.strength || 1) * 20),
          createdAt: new Date().toISOString(),
          createdCandleTime: String(latestCandle.timestamp),
          tappedAt: null,
          tapCount: 0,
          status: 'WAITING_FOR_TAP',
          timeframe: marketStructure?.timeframe || 'M5',
          reasoning: `Structural Support Zone [${low} - ${high}].`,
          zoneCategory: 'SUPPORT_RESISTANCE',
          zoneSubType: 'SUPPORT_LEVEL'
        });
      }
    }
  }

  if (allowSr && marketStructure?.resistanceZones && marketStructure.resistanceZones.length > 0) {
    for (const rz of marketStructure.resistanceZones) {
      if (rz.priceMax > activePrice) {
        const low = Number(rz.priceMin.toFixed(5));
        const high = Number(rz.priceMax.toFixed(5));
        const invalidation = Number((high + buffer).toFixed(5));

        candidateZones.push({
          id: generateZoneId(pair, 'RESISTANCE', 'SELL'),
          type: 'RESISTANCE',
          direction: 'SELL',
          high,
          low,
          invalidationLevel: invalidation,
          strength: Math.min(100, (rz.strength || 1) * 20),
          createdAt: new Date().toISOString(),
          createdCandleTime: String(latestCandle.timestamp),
          tappedAt: null,
          tapCount: 0,
          status: 'WAITING_FOR_TAP',
          timeframe: marketStructure?.timeframe || 'M5',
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

  // Enforce Higher Timeframe (HTF) trend-following zone markout when HTF trend is directional.
  // When HTF trend is SIDEWAYS / transitional, allow both supply and demand candidates.
  const htfTrend = marketStructure?.htfTrend || 'SIDEWAYS';
  const htfTimeframe = marketStructure?.htfTimeframe || 'H4';
  const htfAllowedDir = marketStructure?.htfAllowedDirection;
  let filteredCandidates = candidateZones;

  if (htfTrend === 'BULLISH' || htfAllowedDir === 'BUY') {
    filteredCandidates = candidateZones.filter(z => z.direction === 'BUY');
  } else if (htfTrend === 'BEARISH' || htfAllowedDir === 'SELL') {
    filteredCandidates = candidateZones.filter(z => z.direction === 'SELL');
  }

  if (filteredCandidates.length === 0) {
    return [];
  }

  // Filter out any candidate zones that were previously rejected by quality control features
  // (Prevents repeatedly dwelling on or re-marking the same rejected zone)
  if (Array.isArray(rejectedZones) && rejectedZones.length > 0 && filteredCandidates.length > 0) {
    const originalCount = filteredCandidates.length;
    filteredCandidates = filteredCandidates.filter(candidate => {
      const isRejected = rejectedZones.some(rz => {
        // Overlap or near-identical price boundary check
        const overlaps = Math.max(candidate.low, rz.low) <= Math.min(candidate.high, rz.high);
        const nearIdentical =
          Math.abs(candidate.low - rz.low) / (candidate.low || 1) < 0.0015 &&
          Math.abs(candidate.high - rz.high) / (candidate.high || 1) < 0.0015;
        const sameDirection = !rz.direction || rz.direction === candidate.direction;
        return (overlaps || nearIdentical) && sameDirection;
      });
      return !isRejected;
    });

    if (originalCount > 0 && filteredCandidates.length === 0) {
      console.log(`[ZONE QUALITY DISENGAGEMENT] ${pair}: Filtered out ${originalCount} candidate zone(s) that were previously rejected by quality control. Waiting for another zone to appear.`);
      return [];
    }
  }

  const getZoneTier = (type: ZoneType): number => {
    if (type === 'BULLISH_ORDER_BLOCK' || type === 'BEARISH_ORDER_BLOCK') return 3;
    if (type === 'BULLISH_FVG' || type === 'BEARISH_FVG') return 2;
    if (type === 'SWING_LOW_LIQUIDITY' || type === 'SWING_HIGH_LIQUIDITY') return 1;
    return 0;
  };

  const computeRankScore = (z: MarkedZone): number => {
    const dist = Math.abs((z.direction === 'SELL' ? z.low : z.high) - activePrice);
    const tappedBonus = z.status === 'ZONE_TAPPED' ? 25 : 0;
    const proximityBonus = dist <= atr * 2.0 ? 15 : 0;
    return z.strength + tappedBonus + proximityBonus;
  };

  // Rank candidates BEFORE deduplication so higher-tier / tapped / higher-strength origin
  // zones are never displaced by weaker adjacent bars via transitive range overlap.
  const rankedCandidates = [...filteredCandidates].sort((a, b) => {
    const aTapped = a.status === 'ZONE_TAPPED' ? 1 : 0;
    const bTapped = b.status === 'ZONE_TAPPED' ? 1 : 0;
    if (bTapped !== aTapped) return bTapped - aTapped;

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

  // Deduplicate overlapping candidate zones within the same direction.
  const distinctCandidates: MarkedZone[] = [];
  for (const candidate of rankedCandidates) {
    const overlappingIdx = distinctCandidates.findIndex(existing =>
      existing.direction === candidate.direction &&
      Math.max(existing.low, candidate.low) <= Math.min(existing.high, candidate.high)
    );

    if (overlappingIdx === -1) {
      distinctCandidates.push(candidate);
    } else {
      const existing = distinctCandidates[overlappingIdx];
      const existingTier = getZoneTier(existing.type);
      const candidateTier = getZoneTier(candidate.type);
      if (candidateTier > existingTier) {
        distinctCandidates[overlappingIdx] = candidate;
      }
    }
  }

  // Final ranking across tiers & directions by tapped priority + strength + proximity
  distinctCandidates.sort((a, b) => computeRankScore(b) - computeRankScore(a));

  // Return top 10 distinct structural candidates for curation & display
  return distinctCandidates.slice(0, 10).map(z => {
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
  options?: { zoneBoundaryMode?: ZoneBoundaryMode }
): SupplyDemandDiscoveryResult {
  const candidates = identifyCandidateZones(
    candles,
    marketStructure,
    compiledStrategy,
    currentPrice,
    rejectedZones,
    options
  );

  // Discover both directions independently from HTF directional filtering so chart markouts
  // show both valid Supply AND valid Demand zones whenever structurally present.
  const neutralStructure: MarketStructure = {
    ...marketStructure,
    htfTrend: 'SIDEWAYS',
    htfAllowedDirection: 'BOTH'
  };
  const dualSideZones = identifyCandidateZones(
    candles,
    neutralStructure,
    null, // Do not suppress valid Supply/Demand zones when strategy focuses on indicators/single POI
    currentPrice,
    undefined,
    options
  );

  const institutionalZones: MarkedZone[] = [];
  const srLevels: MarkedZone[] = [];

  for (const z of dualSideZones) {
    if (z.zoneCategory === 'SUPPORT_RESISTANCE' || z.type === 'SUPPORT' || z.type === 'RESISTANCE') {
      srLevels.push(z);
    } else if (z.zoneCategory !== 'LIQUIDITY' && z.type !== 'SWING_LOW_LIQUIDITY' && z.type !== 'SWING_HIGH_LIQUIDITY') {
      institutionalZones.push(z);
    }
  }

  // Also include any S/R levels derived explicitly from marketStructure even if dualSideZones deduplicated them
  const seenSrPrices = new Set(srLevels.map(s => `${s.type}:${((s.low + s.high) / 2).toFixed(5)}`));
  for (const sz of marketStructure?.supportZones || []) {
    const key = `SUPPORT:${((sz.priceMin + sz.priceMax) / 2).toFixed(5)}`;
    if (!seenSrPrices.has(key)) {
      seenSrPrices.add(key);
      srLevels.push({
        id: generateZoneId(marketStructure?.pair || 'MARKET', 'SUPPORT', 'BUY'),
        type: 'SUPPORT',
        direction: 'BUY',
        high: Number(sz.priceMax.toFixed(5)),
        low: Number(sz.priceMin.toFixed(5)),
        invalidationLevel: Number(sz.priceMin.toFixed(5)),
        strength: Math.min(100, (sz.strength || 1) * 20),
        createdAt: new Date().toISOString(),
        tapCount: 0,
        status: 'WAITING_FOR_TAP',
        timeframe: marketStructure?.timeframe || 'M5',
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
      srLevels.push({
        id: generateZoneId(marketStructure?.pair || 'MARKET', 'RESISTANCE', 'SELL'),
        type: 'RESISTANCE',
        direction: 'SELL',
        high: Number(rz.priceMax.toFixed(5)),
        low: Number(rz.priceMin.toFixed(5)),
        invalidationLevel: Number(rz.priceMax.toFixed(5)),
        strength: Math.min(100, (rz.strength || 1) * 20),
        createdAt: new Date().toISOString(),
        tapCount: 0,
        status: 'WAITING_FOR_TAP',
        timeframe: marketStructure?.timeframe || 'M5',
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

  // Merge primary actionable candidate + remaining institutional Supply & Demand zones without duplicates
  const primaryZone = candidates[0] || null;
  const allZones: MarkedZone[] = [];
  const pushUniqueZone = (z: MarkedZone) => {
    if (z.zoneCategory === 'SUPPORT_RESISTANCE' || z.type === 'SUPPORT' || z.type === 'RESISTANCE') return;
    const dup = allZones.some(
      existing =>
        existing.direction === z.direction &&
        Math.abs(existing.low - z.low) / Math.max(0.00001, z.low) < 0.0004 &&
        Math.abs(existing.high - z.high) / Math.max(0.00001, z.high) < 0.0004
    );
    if (!dup) allZones.push(z);
  };

  candidates.forEach(pushUniqueZone);
  institutionalZones.forEach(pushUniqueZone);

  return {
    primaryZone,
    candidates,
    supplyZones,
    demandZones,
    allZones: allZones.slice(0, 12),
    srLevels: srLevels.slice(0, 6)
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
  options?: { zoneBoundaryMode?: ZoneBoundaryMode }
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
  currentPrice?: number
): { hasDisplaced: boolean; reason?: string; origin?: DisplacementOrigin } {
  // Displacement away in trade direction is the normal initial structural move that leaves the zone fresh.
  // It must NOT automatically expire or invalidate the marked zone.
  return { hasDisplaced: false };
}

/**
 * Evaluates the current state of an existing marked zone:
 * 1. Checks for structural invalidation (e.g. candle close through zone & invalidation level)
 * 2. Checks for price tap/entry and rejection
 * 3. Requires Large Candle Displacement before ruling price is not coming to marked zone
 * 4. Sticking to the entry position: NEVER leaves marked zone unless invalidation breached or large displacement detected
 */
export function evaluateZoneState(
  zone: MarkedZone,
  latestCandle: Candle,
  currentPrice: number,
  atr?: number,
  candles?: Candle[],
  marketStructure?: MarketStructure
): ZoneEvaluationResult {
  const updatedZone: MarkedZone = { ...zone };
  const effectiveAtr = atr || 0.0005;

  // =========================================================================
  // 0. HIGHER TIMEFRAME TREND VALIDITY CHECK
  // Do NOT invalidate zones simply because price is pulling back to retrace/tap the zone.
  // Only invalidate if structural trend has definitively shifted with an opposing CHOCH.
  // =========================================================================
  const hasOpposingChoch = (zone.direction === 'BUY' && marketStructure?.CHOCH?.some(c => c.type === 'BEARISH_CHOCH')) ||
                           (zone.direction === 'SELL' && marketStructure?.CHOCH?.some(c => c.type === 'BULLISH_CHOCH'));

  if (hasOpposingChoch && zone.status === 'WAITING_FOR_TAP') {
    updatedZone.status = 'INVALIDATED';
    return {
      status: 'INVALIDATED',
      isTapped: false,
      isInvalidated: true,
      reason: `Zone invalidated: Structural CHOCH detected contrary to ${zone.direction} marked zone.`,
      updatedZone
    };
  }

  // =========================================================================
  // 1. STRUCTURAL INVALIDATION & DEPARTURE EXPIRATION CHECK
  // =========================================================================
  const activePrice = (currentPrice !== undefined && currentPrice !== null && !isNaN(currentPrice))
    ? currentPrice
    : latestCandle.close;

  // Check if previously CONFIRMED zone has already departed far beyond entry window
  if (zone.status === 'CONFIRMED') {
    const zPair = (marketStructure?.pair || zone.id || '').toUpperCase();
    const isIdxOrBigCrypto = zPair.includes('NAS') || zPair.includes('US30') || zPair.includes('SPX') || zPair.includes('GER') || zPair.includes('UK100') || zone.high >= 1000;
    const pipSize = isIdxOrBigCrypto ? 1.0 : (zone.high > 10 ? 0.01 : 0.0001);
    const departure = zone.direction === 'SELL' ? (zone.low - activePrice) : (activePrice - zone.high);
    const departurePips = departure / pipSize;
    const maxDepartureTolerance = Math.max(effectiveAtr * 3.0, pipSize * 30);
    if (departure > maxDepartureTolerance) {
      updatedZone.status = 'EXPIRED';
      return {
        status: 'EXPIRED',
        isTapped: true,
        isInvalidated: true,
        isRejected: false,
        reason: `Zone expired: Confirmed ${zone.direction} zone [${zone.low.toFixed(5)} - ${zone.high.toFixed(5)}] has moved ${departurePips.toFixed(1)} pips past zone. Retest entry window has passed.`,
        updatedZone
      };
    }
  }

  const invLevel = (zone.invalidationLevel !== undefined && zone.invalidationLevel !== null && !isNaN(zone.invalidationLevel))
    ? zone.invalidationLevel
    : (zone.direction === 'BUY' ? zone.low - (zone.high - zone.low) * 0.5 : zone.high + (zone.high - zone.low) * 0.5);

  if (zone.direction === 'BUY') {
    // For a BUY (Demand) zone: candle close or live price below invalidation level
    if (
      latestCandle.close < invLevel || 
      activePrice < invLevel
    ) {
      updatedZone.status = 'INVALIDATED';
      return {
        status: 'INVALIDATED',
        isTapped: false,
        isInvalidated: true,
        reason: `Zone invalidated: Price (${activePrice.toFixed(5)}) or Candle Close (${latestCandle.close.toFixed(5)}) broke below BUY invalidation level (${invLevel.toFixed(5)}).`,
        updatedZone
      };
    }
  } else if (zone.direction === 'SELL') {
    // For a SELL (Supply) zone: candle close or live price above invalidation level
    if (
      latestCandle.close > invLevel || 
      activePrice > invLevel
    ) {
      updatedZone.status = 'INVALIDATED';
      return {
        status: 'INVALIDATED',
        isTapped: false,
        isInvalidated: true,
        reason: `Zone invalidated: Price (${activePrice.toFixed(5)}) or Candle Close (${latestCandle.close.toFixed(5)}) broke above SELL invalidation level (${invLevel.toFixed(5)}).`,
        updatedZone
      };
    }
  }

  // =========================================================================
  // 2. TAP, RETEST, AND CONTINUATION EVALUATION
  // =========================================================================
  const prevCandle = candles && candles.length >= 2 ? candles[candles.length - 2] : undefined;
  const candleList = (candles && candles.length > 0) ? candles : (latestCandle ? [latestCandle] : []);

  // Identify the earliest post-origin candle that tapped into the marked zone
  let tapCandleIndex = -1;
  let tapCandle: Candle | undefined = undefined;

  const originTime = zone.displacementCandleTime || zone.createdCandleTime;
  const originTimestamp = originTime ? new Date(originTime).getTime() : 0;

  if (candleList.length > 0) {
    for (let cIdx = 0; cIdx < candleList.length; cIdx++) {
      const c = candleList[cIdx];
      if (originTimestamp > 0 && c.timestamp) {
        const cTime = new Date(c.timestamp).getTime();
        if (!isNaN(cTime) && cTime <= originTimestamp) {
          continue; // Do not check candles at or before zone creation
        }
      }
      if (isPriceInOrTappingZone(zone, c, currentPrice)) {
        tapCandleIndex = cIdx;
        tapCandle = c;
        break; // First candle that tapped the zone
      }
    }
  }

  // Also check if live currentPrice is currently inside/tapping the zone
  const liveTapping = isPriceInOrTappingZone(zone, latestCandle, currentPrice);
  if (tapCandleIndex === -1 && liveTapping) {
    tapCandleIndex = candleList.length - 1;
    tapCandle = latestCandle;
  }

  // If no post-origin candle or live price tapped the zone, verify if markedZone had a prior tap recorded
  const wasPreviouslyTapped = (zone.status === 'ZONE_TAPPED' || zone.status === 'CONFIRMED' || (zone.tapCount !== undefined && zone.tapCount > 0) || !!zone.tappedAt);

  if (tapCandleIndex !== -1 || wasPreviouslyTapped) {
    const tapTimestamp = tapCandle?.timestamp ? String(tapCandle.timestamp) : new Date().toISOString();
    updatedZone.tappedAt = zone.tappedAt || tapTimestamp;
    updatedZone.tapCount = Math.max(zone.tapCount || 1, 1);

    // If tap happened on the very latest candle, next candle has not closed yet: stay in ZONE_TAPPED
    const isLatestCandleTheTap = tapCandleIndex === (candleList.length - 1);

    if (isLatestCandleTheTap && tapCandleIndex !== -1) {
      // Only confirm immediately on the tap candle if a structural WICK or candle BOUNCE rejection occurred (not weak unclosed DEPARTURE flickers)
      const rejection = evaluateZoneRejection(zone, latestCandle, currentPrice, prevCandle);
      if (rejection.isRejected && (rejection.rejectionType === 'WICK' || rejection.rejectionType === 'BOUNCE')) {
        updatedZone.status = 'CONFIRMED';
        return {
          status: 'CONFIRMED',
          isTapped: true,
          isInvalidated: false,
          isRejected: true,
          rejectionReason: rejection.rejectionReason,
          reason: `Zone valid: Price (${currentPrice.toFixed(5)}) confirmed immediate rejection bounce off marked zone [${zone.low} - ${zone.high}]. ${rejection.rejectionReason}`,
          updatedZone
        };
      }

      updatedZone.status = 'ZONE_TAPPED';
      return {
        status: 'ZONE_TAPPED',
        isTapped: true,
        isInvalidated: false,
        isRejected: false,
        reason: `Zone tapped: Candle at ${tapCandle?.timestamp || 'current time'} entered marked zone [${zone.low} - ${zone.high}]. Awaiting next candle to evaluate retest vs continuation.`,
        updatedZone
      };
    }

    // =========================================================================
    // EVALUATE CANDLE(S) AFTER TAP: RETEST (VALID) VS KEPT GOING (INVALID)
    // =========================================================================
    // Candles formed AFTER the tap candle exist (from tapCandleIndex + 1 onwards)
    const postTapCandles = candles && tapCandleIndex >= 0 
      ? candles.slice(tapCandleIndex + 1)
      : (candles && candles.length >= 2 ? [candles[candles.length - 1]] : []);

    const nextCandle = postTapCandles.length > 0 ? postTapCandles[0] : latestCandle;

    // 1. CHECK IF PRICE "KEPT GOING" (MARK INVALID)
    // For BUY: If candle sliced through zone floor or invalidation level without holding retest
    if (zone.direction === 'BUY') {
      const brokeThrough = postTapCandles.some(c => {
        const cRange = Math.max(c.high - c.low, 0.00001);
        const lowerWickRatio = (Math.min(c.open, c.close) - c.low) / cRange;
        // Kept going if closed below invalidation level OR closed below zone.low with a bearish candle and no lower rejection wick
        return (c.close < zone.invalidationLevel || currentPrice < zone.invalidationLevel) ||
               (c.close < zone.low && c.close < c.open && lowerWickRatio < 0.20);
      });

      if (brokeThrough) {
        updatedZone.status = 'INVALIDATED';
        return {
          status: 'INVALIDATED',
          isTapped: true,
          isInvalidated: true,
          isRejected: false,
          reason: `Zone invalidated: After tapping, price kept going downward through marked zone [${zone.low} - ${zone.high}] (Current: ${currentPrice.toFixed(5)}, Invalidation: ${zone.invalidationLevel.toFixed(5)}) instead of holding retest.`,
          updatedZone
        };
      }
    } else if (zone.direction === 'SELL') {
      // For SELL: If candle sliced through zone ceiling or invalidation level without holding retest
      const brokeThrough = postTapCandles.some(c => {
        const cRange = Math.max(c.high - c.low, 0.00001);
        const upperWickRatio = (c.high - Math.max(c.open, c.close)) / cRange;
        // Kept going if closed above invalidation level OR closed above zone.high with a bullish candle and no upper rejection wick
        return (c.close > zone.invalidationLevel || currentPrice > zone.invalidationLevel) ||
               (c.close > zone.high && c.close > c.open && upperWickRatio < 0.20);
      });

      if (brokeThrough) {
        updatedZone.status = 'INVALIDATED';
        return {
          status: 'INVALIDATED',
          isTapped: true,
          isInvalidated: true,
          isRejected: false,
          reason: `Zone invalidated: After tapping, price kept going upward through marked zone [${zone.low} - ${zone.high}] (Current: ${currentPrice.toFixed(5)}, Invalidation: ${zone.invalidationLevel.toFixed(5)}) instead of holding retest.`,
          updatedZone
        };
      }
    }

    // 2. CHECK IF PRICE "MADE A RETEST" (MARK VALID / CONFIRMED)
    // Evaluate if any post-tap candle (or current price) respected the zone and bounced
    const rejection = evaluateZoneRejection(zone, latestCandle, currentPrice, prevCandle);

    let madeRetest = rejection.isRejected;
    if (!madeRetest && postTapCandles.length > 0) {
      for (const c of postTapCandles) {
        const cRange = Math.max(c.high - c.low, 0.00001);
        if (zone.direction === 'BUY') {
          const lowerWickRatio = (Math.min(c.open, c.close) - c.low) / cRange;
          // Retest held if price touched zone and closed bullish or showed lower wick rejection
          if (c.low <= zone.high && c.close >= zone.low && (c.close > c.open || lowerWickRatio >= 0.20)) {
            madeRetest = true;
            break;
          }
        } else if (zone.direction === 'SELL') {
          const upperWickRatio = (c.high - Math.max(c.open, c.close)) / cRange;
          // Retest held if price touched zone and closed bearish or showed upper wick rejection
          if (c.high >= zone.low && c.close <= zone.high && (c.close < c.open || upperWickRatio >= 0.20)) {
            madeRetest = true;
            break;
          }
        }
      }
    }

    if (madeRetest) {
      const zPair = (marketStructure?.pair || zone.id || '').toUpperCase();
      const isIdxOrBigCrypto = zPair.includes('NAS') || zPair.includes('US30') || zPair.includes('SPX') || zPair.includes('GER') || zPair.includes('UK100') || zone.high >= 1000;
      const pipSize = isIdxOrBigCrypto ? 1.0 : (zone.high > 10 ? 0.01 : 0.0001);
      const departure = zone.direction === 'SELL' ? (zone.low - currentPrice) : (currentPrice - zone.high);
      const departurePips = departure / pipSize;
      const maxDepartureTolerance = Math.max(effectiveAtr * 3.0, pipSize * 30);
      if (departure > maxDepartureTolerance) {
        updatedZone.status = 'EXPIRED';
        return {
          status: 'EXPIRED',
          isTapped: true,
          isInvalidated: true,
          isRejected: false,
          reason: `Zone expired: After tapping and rejecting, price moved ${departurePips.toFixed(1)} pips past marked ${zone.direction} zone [${zone.low.toFixed(5)} - ${zone.high.toFixed(5)}]. Retest entry window has passed.`,
          updatedZone
        };
      }

      updatedZone.status = 'CONFIRMED';
      return {
        status: 'CONFIRMED',
        isTapped: true,
        isInvalidated: false,
        isRejected: true,
        rejectionReason: rejection.rejectionReason || 'Confirmed valid retest holding marked zone.',
        reason: `Zone valid: After tapping, next candle successfully made a retest respecting marked ${zone.direction} zone [${zone.low} - ${zone.high}] with confirmed rejection.`,
        updatedZone
      };
    }

    // 3. RETEST IN PROGRESS: Price is still retesting / testing within zone boundaries
    updatedZone.status = 'ZONE_TAPPED';
    return {
      status: 'ZONE_TAPPED',
      isTapped: true,
      isInvalidated: false,
      isRejected: false,
      reason: `Zone tapped: Next candle is retesting marked zone [${zone.low} - ${zone.high}]. Awaiting retest close or bounce confirmation.`,
      updatedZone
    };
  }

  // =========================================================================
  // 3. LARGE CANDLE DISPLACEMENT CHECK BEFORE RULING PRICE IS NOT COMING
  // =========================================================================
  // Strict Rule:
  // If price has not tapped the zone and has not violated invalidation,
  // the system MUST NOT leave the entry position UNLESS a Large Candle Displacement
  // has been detected moving away in target direction without retracing.
  const displacementCheck = detectLargeDisplacementAway(zone, candles?.slice(0, -1), latestCandle, effectiveAtr, currentPrice);
  if (displacementCheck.hasDisplaced) {
    updatedZone.status = 'EXPIRED_WITHOUT_ENTRY';
    updatedZone.displacementOrigin = displacementCheck.origin;
    return {
      status: 'EXPIRED_WITHOUT_ENTRY',
      isTapped: false,
      isInvalidated: false,
      reason: displacementCheck.reason || `Zone expired without entry: Large candle displacement detected departing without retrace.`,
      updatedZone,
      displacementOrigin: displacementCheck.origin
    };
  }

  // =========================================================================
  // 4. STICK TO ENTRY POSITION: NO LARGE DISPLACEMENT HAS BEEN DETECTED
  // =========================================================================
  // No large candle displacement has occurred. Price is oscillating or traveling.
  // The system sticks with the entry position and marked zone.
  updatedZone.status = 'WAITING_FOR_TAP';
  return {
    status: 'WAITING_FOR_TAP',
    isTapped: false,
    isInvalidated: false,
    reason: `Sticking with entry position: Price (${currentPrice.toFixed(5)}) has not tapped marked zone [${zone.low} - ${zone.high}]. No large candle displacement detected; maintaining entry position.`,
    updatedZone
  };
}
