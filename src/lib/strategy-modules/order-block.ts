import { Candle } from '../strategy-engine.js';
import {
  computeOrderBlockBounds,
  normalizeZoneBoundaryMode,
  ZoneBoundaryMode
} from '../zone-settings.js';
import { computeInstrumentBuffer, detectFractalSwings } from './primitives.js';
import {
  ConceptExecutionContext,
  ConceptLogicModule,
  ConceptModuleId,
  ConceptModuleResult,
  DetectedOrderBlock
} from './types.js';

export interface OrderBlockDetectionOptions {
  atr?: number;
  buffer?: number;
  pair?: string;
  currentPrice?: number;
  swingHighs?: any[];
  swingLows?: any[];
  fairValueGaps?: any[];
  bosList?: any[];
  chochList?: any[];
  enforceUnmitigated?: boolean;
  lookbackBars?: number;
  zoneBoundaryMode?: ZoneBoundaryMode;
}

function detectConsolidationBase(
  sortedCandles: Candle[],
  originIdx: number,
  atr: number
): { isBase: boolean; baseCount: number; baseStartTimestamp?: string | number } {
  if (originIdx <= 0) return { isBase: false, baseCount: 1 };
  const originCandle = sortedCandles[originIdx];
  const originRange = Math.max(0.00001, Number(originCandle.high) - Number(originCandle.low));
  if (originRange > atr * 1.45) {
    return { isBase: false, baseCount: 1 };
  }

  let baseCount = 1;
  let baseHigh = Number(originCandle.high);
  let baseLow = Number(originCandle.low);
  let startIdx = originIdx;

  let hasOppositeOrSmallBody = Math.abs(Number(originCandle.close) - Number(originCandle.open)) <= atr * 0.35;
  let allSameDirection = true;
  const originBullish = Number(originCandle.close) >= Number(originCandle.open);

  for (let b = originIdx - 1; b >= Math.max(0, originIdx - 4); b--) {
    const bc = sortedCandles[b];
    const bRange = Math.max(0.00001, Number(bc.high) - Number(bc.low));
    const bBody = Math.abs(Number(bc.close) - Number(bc.open));
    const bBullish = Number(bc.close) >= Number(bc.open);
    const nextHigh = Math.max(baseHigh, Number(bc.high));
    const nextLow = Math.min(baseLow, Number(bc.low));
    const overlapsCluster = Number(bc.high) >= baseLow - atr * 0.15 && Number(bc.low) <= baseHigh + atr * 0.15;
    if (bRange <= atr * 1.25 && overlapsCluster && nextHigh - nextLow <= atr * 1.85) {
      baseHigh = nextHigh;
      baseLow = nextLow;
      baseCount++;
      startIdx = b;
      if (bBody <= atr * 0.35 || bBullish !== originBullish) {
        hasOppositeOrSmallBody = true;
      }
      if (bBullish !== originBullish) {
        allSameDirection = false;
      }
    } else {
      break;
    }
  }

  const netDrift = Math.abs(Number(originCandle.close) - Number(sortedCandles[startIdx].open));
  const clusterRange = Math.max(0.00001, baseHigh - baseLow);
  const isGenuineSidewaysBase =
    baseCount >= 2 &&
    (hasOppositeOrSmallBody || !allSameDirection || netDrift <= Math.max(atr * 0.55, clusterRange * 0.55));

  return {
    isBase: isGenuineSidewaysBase,
    baseCount,
    baseStartTimestamp: sortedCandles[startIdx]?.timestamp
  };
}

/**
 * Pure mathematical Supply & Demand / Order Block detector:
 * Scans recent institutional origin candles & consolidation bases that triggered decisive
 * ATR-scaled displacement, BOS/CHOCH structural breaks, or trend continuation legs,
 * checks invalidation and mitigation taps, and ranks surviving unmitigated supply/demand zones.
 */
export function detectOrderBlocks(
  sortedCandles: Candle[],
  options: OrderBlockDetectionOptions = {}
): DetectedOrderBlock[] {
  if (!sortedCandles || sortedCandles.length < 4) return [];

  const latestCandle = sortedCandles[sortedCandles.length - 1];
  const activePrice =
    options.currentPrice && options.currentPrice > 0
      ? options.currentPrice
      : Number(latestCandle.close);

  const calc = computeInstrumentBuffer(sortedCandles, activePrice, options.pair);
  const atr = options.atr && options.atr > 0 ? options.atr : calc.atr;
  const buffer = options.buffer && options.buffer > 0 ? options.buffer : calc.buffer;

  let swingHighs = options.swingHighs;
  let swingLows = options.swingLows;
  if (!swingHighs || !swingLows) {
    const swings = detectFractalSwings(sortedCandles, 2);
    swingHighs = swingHighs || swings.swingHighs;
    swingLows = swingLows || swings.swingLows;
  }

  const fvgs = options.fairValueGaps || [];
  const bosList = options.bosList || [];
  const chochList = options.chochList || [];
  const enforceUnmitigated = options.enforceUnmitigated !== false;
  const lookbackBars = options.lookbackBars || 160;
  const zoneBoundaryMode = normalizeZoneBoundaryMode(options.zoneBoundaryMode);

  const minZoneHeight = Math.max(atr * 0.04, 0.00001);
  const detected: DetectedOrderBlock[] = [];
  const startIdx = Math.max(0, sortedCandles.length - lookbackBars);

  for (let i = sortedCandles.length - 2; i >= startIdx; i--) {
    const c = sortedCandles[i];
    const body = Math.abs(Number(c.close) - Number(c.open));
    const zoneHeight = Number(c.high) - Number(c.low);
    if (zoneHeight < minZoneHeight) continue;

    // --- 1. BULLISH ORDER BLOCK (DEMAND) ---
    const isDownCandle = Number(c.close) <= Number(c.open) || (Number(c.close) > Number(c.open) && body <= atr * 0.25);
    const isSwingLow = swingLows.some(
      (sl: any) => Math.abs(sl.index - i) <= 2 || (c.low <= sl.price && Math.abs(sl.index - i) <= 5)
    );
    let isLocalValley = true;
    for (let w = Math.max(0, i - 3); w <= Math.min(sortedCandles.length - 1, i + 3); w++) {
      if (sortedCandles[w].low < c.low) {
        isLocalValley = false;
        break;
      }
    }
    const isOriginLow = isSwingLow || isLocalValley;
    const isLowerWickRejection = zoneHeight > 0 && (Math.min(c.open, c.close) - c.low) / zoneHeight >= 0.25;
    const baseInfo = detectConsolidationBase(sortedCandles, i, atr);

    // Continuation context: prior bullish impulse / higher structure before candle i pullback
    let priorLowestLow = Number(c.low);
    for (let p = Math.max(0, i - 16); p < i; p++) {
      if (Number(sortedCandles[p].low) < priorLowestLow) priorLowestLow = Number(sortedCandles[p].low);
    }
    const priorBullishLeg = Number(c.low) - priorLowestLow >= atr * 0.75;
    const hasPriorBullBos = bosList.some((b: any) => b.type === 'BULLISH_BOS' && b.candleIndex < i && b.candleIndex >= Math.max(0, i - 25));

    if (isDownCandle || isOriginLow || isLowerWickRejection || baseInfo.isBase) {
      const { high: obHigh, low: obLow } = computeOrderBlockBounds(c, 'BUY', zoneBoundaryMode, minZoneHeight);
      const invalidation = Number((obLow - buffer).toFixed(5));

      let displacementIdx = -1;
      let hasStructuralBreak = false;
      let causedBos = false;
      let causedChoch = false;
      let highestHigh = obHigh;
      const zoneRange = Math.max(obHigh - obLow, atr * 0.1);
      const dispLimit = Math.min(sortedCandles.length, i + 24);

      for (let d = i + 1; d < dispLimit; d++) {
        const dc = sortedCandles[d];
        if (dc.close < invalidation) {
          break;
        }
        if (dc.high > highestHigh) highestHigh = dc.high;
        const dispExpansion = dc.close - obHigh;
        const dispBody = dc.close - dc.open;

        const hasDecisiveExpansion =
          (dispExpansion >= Math.max(atr * 0.65, buffer * 1.2) && dispBody >= atr * 0.25) ||
          dispExpansion >= atr * 0.9;
        const brokeSwingHigh = swingHighs.some(
          (sh: any) => sh.index < d && sh.index >= Math.max(0, i - 30) && dc.close > sh.price
        );
        const matchBos = bosList.some((b: any) => b.type === 'BULLISH_BOS' && b.candleIndex >= i && b.candleIndex <= d);
        const matchChoch = chochList.some((ch: any) => ch.type === 'BULLISH_CHOCH' && ch.candleIndex >= i && ch.candleIndex <= d);
        const createdFvg = fvgs.some(
          (f: any) => f.type === 'BULLISH_FVG' && f.candleIndex >= i && f.candleIndex <= d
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
        if (sortedCandles[d].high > highestHigh) highestHigh = sortedCandles[d].high;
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
          if (sortedCandles[k].close < invalidation) {
            isInvalidated = true;
            break;
          }
          if (sortedCandles[k].low <= obHigh) {
            tapCount++;
            if (k < sortedCandles.length - 2) priorTapCount++;
          }
        }
        const isMitigated = priorTapCount >= 2 || tapCount >= 3;
        const isContinuation = !isOriginLow && (priorBullishLeg || hasPriorBullishLegWithBos(hasPriorBullBos, causedBos));
        const zoneSubType: DetectedOrderBlock['zoneSubType'] = causedChoch
          ? 'CHOCH_ORIGIN'
          : causedBos
          ? 'BOS_ORIGIN'
          : isOriginLow
          ? 'REVERSAL_ORIGIN'
          : isContinuation
          ? 'CONTINUATION'
          : baseInfo.isBase
          ? 'CONSOLIDATION_BASE'
          : 'REVERSAL_ORIGIN';

        if (!isInvalidated && (!enforceUnmitigated || !isMitigated) && activePrice >= obLow - buffer * 0.5) {
          const isTappedNow =
            (activePrice <= obHigh && activePrice >= obLow) ||
            (latestCandle.low <= obHigh && latestCandle.close >= invalidation);
          const displacementAtrRatio = maxDisplacement / Math.max(0.0001, atr);
          const displacementScore = Math.min(35, Math.round(displacementAtrRatio * 8));
          const originBonus = isOriginLow ? 30 : (isContinuation ? 22 : (baseInfo.isBase ? 20 : 0));
          const structuralBonus = causedChoch ? 24 : (hasStructuralBreak ? 20 : 0);
          const freshnessBonus = tapCount === 0 ? 15 : 10;
          const distanceInAtr = Math.abs(activePrice - obHigh) / Math.max(0.0001, atr);
          const proximityScore = Math.max(0, 15 - distanceInAtr);
          const strength = Math.round(Math.min(100, displacementScore + originBonus + structuralBonus + freshnessBonus + proximityScore));

          detected.push({
            type: 'BULLISH_ORDER_BLOCK',
            direction: 'BUY',
            high: obHigh,
            low: obLow,
            invalidationLevel: invalidation,
            candleIndex: i,
            displacementIndex: displacementIdx,
            displacement: Number(maxDisplacement.toFixed(5)),
            displacementAtrRatio: Number(displacementAtrRatio.toFixed(2)),
            hasStructuralBreak,
            isOriginSwing: isOriginLow,
            tapCount,
            isMitigated,
            isInvalidated,
            isTappedNow,
            strength,
            timestamp: c.timestamp,
            zoneCategory: 'SUPPLY_DEMAND',
            zoneSubType,
            causedBos,
            causedChoch,
            isContinuation,
            isFresh: tapCount === 0,
            originBaseCount: baseInfo.baseCount,
            originBaseStartTimestamp: baseInfo.baseStartTimestamp,
            evidence: [
              `Demand Zone [${obLow} - ${obHigh}] (${zoneSubType})`,
              `Displacement +${displacementAtrRatio.toFixed(2)} ATR`,
              causedChoch ? 'Confirmed Bullish CHOCH Origin' : causedBos ? 'Confirmed Bullish BOS Origin' : (isContinuation ? 'Bullish Trend Continuation Demand' : 'Impulsive Departure'),
              baseInfo.isBase ? `Consolidation Base (${baseInfo.baseCount} candles)` : 'Single Origin Candle',
              isMitigated ? `Mitigated (${tapCount} taps)` : `Fresh/Unmitigated (${tapCount} taps)`
            ]
          });
        }
      }
    }

    // --- 2. BEARISH ORDER BLOCK (SUPPLY) ---
    const isUpCandle = Number(c.close) >= Number(c.open) || (Number(c.close) < Number(c.open) && body <= atr * 0.25);
    const isSwingHigh = swingHighs.some(
      (sh: any) => Math.abs(sh.index - i) <= 2 || (c.high >= sh.price && Math.abs(sh.index - i) <= 5)
    );
    let isLocalPeak = true;
    for (let w = Math.max(0, i - 3); w <= Math.min(sortedCandles.length - 1, i + 3); w++) {
      if (sortedCandles[w].high > c.high) {
        isLocalPeak = false;
        break;
      }
    }
    const isOriginHigh = isSwingHigh || isLocalPeak;
    const isUpperWickRejection = zoneHeight > 0 && (c.high - Math.max(c.open, c.close)) / zoneHeight >= 0.25;

    let priorHighestHigh = Number(c.high);
    for (let p = Math.max(0, i - 16); p < i; p++) {
      if (Number(sortedCandles[p].high) > priorHighestHigh) priorHighestHigh = Number(sortedCandles[p].high);
    }
    const priorBearishLeg = priorHighestHigh - Number(c.high) >= atr * 0.75;
    const hasPriorBearBos = bosList.some((b: any) => b.type === 'BEARISH_BOS' && b.candleIndex < i && b.candleIndex >= Math.max(0, i - 25));

    if (isUpCandle || isOriginHigh || isUpperWickRejection || baseInfo.isBase) {
      const { high: obHigh, low: obLow } = computeOrderBlockBounds(c, 'SELL', zoneBoundaryMode, minZoneHeight);
      const invalidation = Number((obHigh + buffer).toFixed(5));

      let displacementIdx = -1;
      let hasStructuralBreak = false;
      let causedBos = false;
      let causedChoch = false;
      let lowestLow = obLow;
      const zoneRange = Math.max(obHigh - obLow, atr * 0.1);
      const dispLimit = Math.min(sortedCandles.length, i + 24);

      for (let d = i + 1; d < dispLimit; d++) {
        const dc = sortedCandles[d];
        if (dc.close > invalidation) {
          break;
        }
        if (dc.low < lowestLow) lowestLow = dc.low;
        const dispExpansion = obLow - dc.close;
        const dispBody = dc.open - dc.close;

        const hasDecisiveExpansion =
          (dispExpansion >= Math.max(atr * 0.65, buffer * 1.2) && dispBody >= atr * 0.25) ||
          dispExpansion >= atr * 0.9;
        const brokeSwingLow = swingLows.some(
          (sl: any) => sl.index < d && sl.index >= Math.max(0, i - 30) && dc.close < sl.price
        );
        const matchBos = bosList.some((b: any) => b.type === 'BEARISH_BOS' && b.candleIndex >= i && b.candleIndex <= d);
        const matchChoch = chochList.some((ch: any) => ch.type === 'BEARISH_CHOCH' && ch.candleIndex >= i && ch.candleIndex <= d);
        const createdFvg = fvgs.some(
          (f: any) => f.type === 'BEARISH_FVG' && f.candleIndex >= i && f.candleIndex <= d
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
        if (sortedCandles[d].low < lowestLow) lowestLow = sortedCandles[d].low;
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
          if (sortedCandles[k].close > invalidation) {
            isInvalidated = true;
            break;
          }
          if (sortedCandles[k].high >= obLow) {
            tapCount++;
            if (k < sortedCandles.length - 2) priorTapCount++;
          }
        }
        const isMitigated = priorTapCount >= 2 || tapCount >= 3;
        const isContinuation = !isOriginHigh && (priorBearishLeg || hasPriorBearBos);
        const zoneSubType: DetectedOrderBlock['zoneSubType'] = causedChoch
          ? 'CHOCH_ORIGIN'
          : causedBos
          ? 'BOS_ORIGIN'
          : isOriginHigh
          ? 'REVERSAL_ORIGIN'
          : isContinuation
          ? 'CONTINUATION'
          : baseInfo.isBase
          ? 'CONSOLIDATION_BASE'
          : 'REVERSAL_ORIGIN';

        if (!isInvalidated && (!enforceUnmitigated || !isMitigated) && activePrice <= obHigh + buffer * 0.5) {
          const isTappedNow =
            (activePrice >= obLow && activePrice <= obHigh) ||
            (latestCandle.high >= obLow && latestCandle.close <= invalidation);
          const displacementAtrRatio = maxDisplacement / Math.max(0.0001, atr);
          const displacementScore = Math.min(35, Math.round(displacementAtrRatio * 8));
          const originBonus = isOriginHigh ? 30 : (isContinuation ? 22 : (baseInfo.isBase ? 20 : 0));
          const structuralBonus = causedChoch ? 24 : (hasStructuralBreak ? 20 : 0);
          const freshnessBonus = tapCount === 0 ? 15 : 10;
          const distanceInAtr = Math.abs(obLow - activePrice) / Math.max(0.0001, atr);
          const proximityScore = Math.max(0, 15 - distanceInAtr);
          const strength = Math.round(Math.min(100, displacementScore + originBonus + structuralBonus + freshnessBonus + proximityScore));

          detected.push({
            type: 'BEARISH_ORDER_BLOCK',
            direction: 'SELL',
            high: obHigh,
            low: obLow,
            invalidationLevel: invalidation,
            candleIndex: i,
            displacementIndex: displacementIdx,
            displacement: Number(maxDisplacement.toFixed(5)),
            displacementAtrRatio: Number(displacementAtrRatio.toFixed(2)),
            hasStructuralBreak,
            isOriginSwing: isOriginHigh,
            tapCount,
            isMitigated,
            isInvalidated,
            isTappedNow,
            strength,
            timestamp: c.timestamp,
            zoneCategory: 'SUPPLY_DEMAND',
            zoneSubType,
            causedBos,
            causedChoch,
            isContinuation,
            isFresh: tapCount === 0,
            originBaseCount: baseInfo.baseCount,
            originBaseStartTimestamp: baseInfo.baseStartTimestamp,
            evidence: [
              `Supply Zone [${obLow} - ${obHigh}] (${zoneSubType})`,
              `Displacement -${displacementAtrRatio.toFixed(2)} ATR`,
              causedChoch ? 'Confirmed Bearish CHOCH Origin' : causedBos ? 'Confirmed Bearish BOS Origin' : (isContinuation ? 'Bearish Trend Continuation Supply' : 'Impulsive Departure'),
              baseInfo.isBase ? `Consolidation Base (${baseInfo.baseCount} candles)` : 'Single Origin Candle',
              isMitigated ? `Mitigated (${tapCount} taps)` : `Fresh/Unmitigated (${tapCount} taps)`
            ]
          });
        }
      }
    }
  }

  return detected.sort((a, b) => b.strength - a.strength);
}

function hasPriorBullishLegWithBos(hasPriorBullBos: boolean, causedBos: boolean): boolean {
  return hasPriorBullBos && causedBos;
}

function runOrderBlockConcept(
  moduleId: ConceptModuleId,
  moduleName: string,
  ctx: ConceptExecutionContext,
  directionFilter?: 'BUY' | 'SELL'
): ConceptModuleResult {
  const enforceUnmitigated =
    moduleId === 'unmitigated_zone' || ctx.compiledRules.unmitigated_zone !== false;

  const zoneBoundaryMode = normalizeZoneBoundaryMode(
    ctx.marketStructure?.zoneBoundaryMode ?? ctx.moduleSpec?.params?.zoneBoundaryMode
  );

  // Reuse already detected OBs in the same blueprint execution pass when sibling OB-family modules run
  let allObs: DetectedOrderBlock[] = ctx.marketStructure._detectedOrderBlocks;
  if (!Array.isArray(allObs)) {
    allObs = detectOrderBlocks(ctx.sortedCandles, {
      atr: ctx.atr,
      pair: ctx.pair,
      currentPrice: ctx.currentPrice,
      swingHighs: ctx.swingHighs,
      swingLows: ctx.swingLows,
      fairValueGaps: ctx.marketStructure.fairValueGaps || [],
      bosList: ctx.marketStructure.BOS || [],
      chochList: ctx.marketStructure.CHOCH || [],
      enforceUnmitigated,
      zoneBoundaryMode
    });
    ctx.marketStructure._detectedOrderBlocks = allObs;
  }

  const filtered = directionFilter ? allObs.filter(ob => ob.direction === directionFilter) : allObs;
  const freshObs = enforceUnmitigated ? filtered.filter(ob => !ob.isMitigated && !ob.isInvalidated) : filtered;
  const tappedObs = freshObs.filter(ob => ob.isTappedNow);
  const bestOb = tappedObs[0] || freshObs[0];

  const zoneTapped = Boolean(
    tappedObs.length > 0 ||
    ctx.marketStructure.zone_tapped === true ||
    ctx.marketStructure.zone_status === 'ZONE_TAPPED' ||
    ctx.marketStructure.zone_status === 'CONFIRMED'
  );

  const matched = freshObs.length > 0 || zoneTapped;
  let scoreOutOf10 = 0;
  if (zoneTapped) scoreOutOf10 = 10;
  else if (freshObs.length > 0) scoreOutOf10 = bestOb.strength >= 60 ? 8 : 7;

  const direction: 'BULLISH' | 'BEARISH' | 'NEUTRAL' = bestOb
    ? (bestOb.direction === 'BUY' ? 'BULLISH' : 'BEARISH')
    : 'NEUTRAL';

  return {
    moduleId,
    moduleName,
    category: 'ZONE',
    activated: true,
    executed: true,
    matched,
    scoreOutOf10,
    direction,
    reason: bestOb
      ? `${moduleName}: Detected ${freshObs.length} unmitigated order block(s); top zone ${bestOb.type} [${bestOb.low} - ${bestOb.high}] (${bestOb.isTappedNow ? 'TAPPED' : 'WAITING_FOR_TAP'}).`
      : `${moduleName}: No qualifying unmitigated order block with displacement found in current price structure.`,
    evidence: bestOb ? bestOb.evidence : [],
    metrics: {
      totalDetected: filtered.length,
      unmitigatedCount: freshObs.length,
      tappedCount: tappedObs.length,
      topZoneStrength: bestOb?.strength ?? 0,
      topZoneDisplacementAtr: bestOb?.displacementAtrRatio ?? 0
    },
    structurePatch: {
      orderBlocks: freshObs,
      order_block: matched
    }
  };
}

export const OrderBlockModule: ConceptLogicModule = {
  id: 'order_block',
  name: 'Order Block',
  category: 'ZONE',
  aliases: ['order_block', 'ob', 'orderblock'],
  requiresSwings: true,
  requiresAtr: true,
  execute: ctx => runOrderBlockConcept('order_block', 'Order Block', ctx)
};

export const SupplyDemandModule: ConceptLogicModule = {
  id: 'supply_demand',
  name: 'Supply and Demand',
  category: 'ZONE',
  aliases: ['supply_demand', 'supply_and_demand'],
  requiresSwings: true,
  requiresAtr: true,
  execute: ctx => runOrderBlockConcept('supply_demand', 'Supply and Demand', ctx)
};

export const UnmitigatedZoneModule: ConceptLogicModule = {
  id: 'unmitigated_zone',
  name: 'Unmitigated Zone',
  category: 'ZONE',
  aliases: ['unmitigated_zone', 'unmitigated'],
  requiresSwings: true,
  requiresAtr: true,
  execute: ctx => runOrderBlockConcept('unmitigated_zone', 'Unmitigated Zone', ctx)
};

export const DemandZoneModule: ConceptLogicModule = {
  id: 'demand_zone',
  name: 'Demand Zone',
  category: 'ZONE',
  aliases: ['demand_zone', 'demand'],
  requiresSwings: true,
  requiresAtr: true,
  execute: ctx => runOrderBlockConcept('demand_zone', 'Demand Zone', ctx, 'BUY')
};

export const SupplyZoneModule: ConceptLogicModule = {
  id: 'supply_zone',
  name: 'Supply Zone',
  category: 'ZONE',
  aliases: ['supply_zone', 'supply'],
  requiresSwings: true,
  requiresAtr: true,
  execute: ctx => runOrderBlockConcept('supply_zone', 'Supply Zone', ctx, 'SELL')
};
