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

import { isConfirmedSwingCloseBreak } from './market-structure.js';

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
  hasFormingCandle?: boolean;
}

export interface OrderBlockOriginEvaluation {
  valid: boolean;
  isOppositeCandle: boolean;
  isSmallBodyCandle: boolean;
  isOriginSwing: boolean;
  isLocalPivot: boolean;
  baseInfo: { isBase: boolean; baseCount: number; baseStartTimestamp?: string | number };
  originType: 'OPPOSING_CANDLE' | 'SMALL_BODY_PIVOT' | 'CONSOLIDATION_BASE' | 'REJECTED';
  rejectionReason?: string;
}

export interface StructuralDisplacementEvaluation {
  valid: boolean;
  displacementIdx: number;
  maxDisplacement: number;
  displacementAtrRatio: number;
  bodyToRangeRatio: number;
  closePositionPct: number;
  directionalConsistency: number;
  consecutiveDirectionalBars: number;
  hasStructuralBreak: boolean;
  causedBos: boolean;
  causedChoch: boolean;
  createdFvg: boolean;
  evidence: string[];
  rejectionReason?: string;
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
 * Shared Stage 3 order-block origin validator.
 * Accepts ONLY:
 *  - a genuine opposing candle (bearish/doji for BUY demand; bullish/doji for SELL supply),
 *  - a small-body/doji pivot candle anchored at a confirmed swing or local extreme, or
 *  - a qualifying compact sideways consolidation base (2-5 overlapping bars).
 * Rejects unrelated strong same-direction trend candles even if they show a modest wick.
 */
export function evaluateOrderBlockOrigin(
  sortedCandles: Candle[],
  originIdx: number,
  direction: 'BUY' | 'SELL',
  options: {
    atr: number;
    swingHighs?: any[];
    swingLows?: any[];
    hasFormingCandle?: boolean;
  }
): OrderBlockOriginEvaluation {
  const effectiveEnd = options.hasFormingCandle
    ? Math.max(0, sortedCandles.length - 1)
    : sortedCandles.length;
  const c = sortedCandles[originIdx];
  const open = Number(c.open);
  const high = Number(c.high);
  const low = Number(c.low);
  const close = Number(c.close);
  const range = Math.max(0.00001, high - low);
  const body = Math.abs(close - open);
  const bodyToRange = body / range;
  const atr = options.atr > 0 ? options.atr : range;

  const isOppositeCandle = direction === 'BUY' ? close <= open : close >= open;
  const isSmallBodyCandle = body <= atr * 0.25 && bodyToRange <= 0.35;
  const baseInfo = detectConsolidationBase(sortedCandles, originIdx, atr);

  let isSwingAnchor = false;
  let isLocalPivot = true;

  if (direction === 'BUY') {
    isSwingAnchor = (options.swingLows || []).some(
      (sl: any) => Math.abs(sl.index - originIdx) <= 2 || (low <= Number(sl.price) && Math.abs(sl.index - originIdx) <= 5)
    );
    for (let w = Math.max(0, originIdx - 3); w <= Math.min(effectiveEnd - 1, originIdx + 3); w++) {
      if (Number(sortedCandles[w].low) < low) {
        isLocalPivot = false;
        break;
      }
    }
  } else {
    isSwingAnchor = (options.swingHighs || []).some(
      (sh: any) => Math.abs(sh.index - originIdx) <= 2 || (high >= Number(sh.price) && Math.abs(sh.index - originIdx) <= 5)
    );
    for (let w = Math.max(0, originIdx - 3); w <= Math.min(effectiveEnd - 1, originIdx + 3); w++) {
      if (Number(sortedCandles[w].high) > high) {
        isLocalPivot = false;
        break;
      }
    }
  }

  const isOriginSwing = isSwingAnchor || isLocalPivot;

  if (isOppositeCandle) {
    return {
      valid: true,
      isOppositeCandle,
      isSmallBodyCandle,
      isOriginSwing,
      isLocalPivot,
      baseInfo,
      originType: 'OPPOSING_CANDLE'
    };
  }
  if (isSmallBodyCandle && isOriginSwing) {
    return {
      valid: true,
      isOppositeCandle,
      isSmallBodyCandle,
      isOriginSwing,
      isLocalPivot,
      baseInfo,
      originType: 'SMALL_BODY_PIVOT'
    };
  }
  if (baseInfo.isBase) {
    return {
      valid: true,
      isOppositeCandle,
      isSmallBodyCandle,
      isOriginSwing,
      isLocalPivot,
      baseInfo,
      originType: 'CONSOLIDATION_BASE'
    };
  }

  return {
    valid: false,
    isOppositeCandle,
    isSmallBodyCandle,
    isOriginSwing,
    isLocalPivot,
    baseInfo,
    originType: 'REJECTED',
    rejectionReason: `Candle at index ${originIdx} is neither an opposing candle, a small-body pivot, nor part of a qualifying consolidation base for ${direction} OB.`
  };
}

/**
 * Shared Stage 3 objective OHLC structural displacement validator.
 * Evaluates body-to-range expansion, close position inside the impulse bar, directional consistency,
 * ATR-scaled expansion, and confirmed swing-close breaks (BOS/CHOCH) without any arbitrary i+1
 * fallback and without misclassifying FVG imbalance as a structural break.
 */
export function evaluateStructuralDisplacement(
  sortedCandles: Candle[],
  originIdx: number,
  obHigh: number,
  obLow: number,
  invalidation: number,
  direction: 'BUY' | 'SELL',
  options: {
    atr: number;
    buffer: number;
    swingHighs?: any[];
    swingLows?: any[];
    fairValueGaps?: any[];
    bosList?: any[];
    chochList?: any[];
    hasFormingCandle?: boolean;
    maxBarsToDisplace?: number;
  }
): StructuralDisplacementEvaluation {
  const effectiveEnd = options.hasFormingCandle
    ? Math.max(0, sortedCandles.length - 1)
    : sortedCandles.length;
  const atr = options.atr > 0 ? options.atr : Math.max(0.00001, obHigh - obLow);
  const buffer = options.buffer >= 0 ? options.buffer : atr * 0.15;
  const zoneRange = Math.max(obHigh - obLow, atr * 0.1);
  const dispLimit = Math.min(effectiveEnd, originIdx + (options.maxBarsToDisplace ?? 24));
  const swings = direction === 'BUY' ? (options.swingHighs || []) : (options.swingLows || []);
  const fvgs = options.fairValueGaps || [];
  const bosList = options.bosList || [];
  const chochList = options.chochList || [];
  const targetBosType = direction === 'BUY' ? 'BULLISH_BOS' : 'BEARISH_BOS';
  const targetChochType = direction === 'BUY' ? 'BULLISH_CHOCH' : 'BEARISH_CHOCH';
  const targetFvgType = direction === 'BUY' ? 'BULLISH_FVG' : 'BEARISH_FVG';

  let displacementIdx = -1;
  let peakBodyToRange = 0;
  let peakClosePosPct = 0;
  let hasStructuralBreak = false;
  let causedBos = false;
  let causedChoch = false;
  let createdFvg = false;
  let extremePrice = direction === 'BUY' ? obHigh : obLow;
  const evidence: string[] = [];

  for (let d = originIdx + 1; d < dispLimit; d++) {
    const dc = sortedCandles[d];
    const dcOpen = Number(dc.open);
    const dcHigh = Number(dc.high);
    const dcLow = Number(dc.low);
    const dcClose = Number(dc.close);

    // Stop if price closes past the invalidation boundary before confirming displacement
    if (direction === 'BUY' ? dcClose < invalidation : dcClose > invalidation) {
      return {
        valid: false,
        displacementIdx: -1,
        maxDisplacement: Number((direction === 'BUY' ? extremePrice - obHigh : obLow - extremePrice).toFixed(5)),
        displacementAtrRatio: 0,
        bodyToRangeRatio: Number(peakBodyToRange.toFixed(3)),
        closePositionPct: Number(peakClosePosPct.toFixed(1)),
        directionalConsistency: 0,
        consecutiveDirectionalBars: 0,
        hasStructuralBreak,
        causedBos,
        causedChoch,
        createdFvg,
        evidence: [`Invalidated prior to displacement at index ${d} (close: ${dcClose})`],
        rejectionReason: `Invalidated before confirming ${direction} displacement at index ${d}.`
      };
    }

    if (direction === 'BUY' && dcHigh > extremePrice) extremePrice = dcHigh;
    if (direction === 'SELL' && dcLow < extremePrice) extremePrice = dcLow;

    const dcRange = Math.max(0.00001, dcHigh - dcLow);
    const dcBody = Math.abs(dcClose - dcOpen);
    const bodyRatio = dcBody / dcRange;
    const isDirectional = direction === 'BUY' ? dcClose > dcOpen : dcClose < dcOpen;
    const closePos = direction === 'BUY' ? (dcClose - dcLow) / dcRange : (dcHigh - dcClose) / dcRange;
    const dispExpansion = direction === 'BUY' ? dcClose - obHigh : obLow - dcClose;

    const hasDecisiveCandle =
      isDirectional &&
      bodyRatio >= 0.45 &&
      closePos >= 0.60 &&
      (dispExpansion >= Math.max(atr * 0.55, buffer * 1.1) || dispExpansion >= atr * 0.85);

    const hasStrongExpansionCandle =
      isDirectional &&
      bodyRatio >= 0.40 &&
      closePos >= 0.55 &&
      dispExpansion >= atr * 0.85;

    const brokeConfirmedSwing = swings.some((sw: any) => {
      const confirmIdx = sw.confirmedAtIndex ?? sw.index;
      if (!(sw.index < d && confirmIdx < d && sw.index >= Math.max(0, originIdx - 30))) return false;
      return isConfirmedSwingCloseBreak(dc, Number(sw.price), direction, {
        atr,
        minBreakAtr: 0.05,
        minBreakBodyRatio: 0.25
      }).isBreak;
    });

    const matchBos = bosList.some((b: any) => b.type === targetBosType && b.candleIndex >= originIdx && b.candleIndex <= d);
    const matchChoch = chochList.some((ch: any) => ch.type === targetChochType && ch.candleIndex >= originIdx && ch.candleIndex <= d);
    const matchFvg = fvgs.some((f: any) => f.type === targetFvgType && f.candleIndex >= originIdx && f.candleIndex <= d);

    if (matchBos || brokeConfirmedSwing) causedBos = true;
    if (matchChoch) causedChoch = true;
    if (matchFvg) createdFvg = true;

    const barStructuralBreak = brokeConfirmedSwing || matchBos || matchChoch;
    if (barStructuralBreak) hasStructuralBreak = true;

    if (isDirectional && (bodyRatio > peakBodyToRange || hasDecisiveCandle || hasStrongExpansionCandle)) {
      peakBodyToRange = Math.max(peakBodyToRange, bodyRatio);
      peakClosePosPct = Math.max(peakClosePosPct, closePos * 100);
    }

    if (displacementIdx === -1 && (hasDecisiveCandle || hasStrongExpansionCandle || barStructuralBreak)) {
      displacementIdx = d;
      peakBodyToRange = Math.max(peakBodyToRange, bodyRatio);
      peakClosePosPct = Math.max(peakClosePosPct, closePos * 100);
    }
  }

  for (let d = dispLimit; d < effectiveEnd; d++) {
    const dcClose = Number(sortedCandles[d].close);
    if (direction === 'BUY' ? dcClose < invalidation : dcClose > invalidation) break;
    if (direction === 'BUY' && Number(sortedCandles[d].high) > extremePrice) extremePrice = Number(sortedCandles[d].high);
    if (direction === 'SELL' && Number(sortedCandles[d].low) < extremePrice) extremePrice = Number(sortedCandles[d].low);
  }

  const maxDisplacement = Math.max(0, direction === 'BUY' ? extremePrice - obHigh : obLow - extremePrice);
  const displacementAtrRatio = Number((maxDisplacement / Math.max(0.0001, atr)).toFixed(2));

  // Measure directional consistency across the departure leg
  let directionalBars = 0;
  let totalLegBars = 0;
  let maxConsecutive = 0;
  let currentConsecutive = 0;
  if (displacementIdx > originIdx) {
    for (let k = originIdx + 1; k <= displacementIdx; k++) {
      totalLegBars++;
      const kc = sortedCandles[k];
      const matchesDir = direction === 'BUY' ? Number(kc.close) > Number(kc.open) : Number(kc.close) < Number(kc.open);
      if (matchesDir) {
        directionalBars++;
        currentConsecutive++;
        if (currentConsecutive > maxConsecutive) maxConsecutive = currentConsecutive;
      } else {
        currentConsecutive = 0;
      }
    }
  }
  const directionalConsistency = totalLegBars > 0 ? Number((directionalBars / totalLegBars).toFixed(2)) : 0;

  if (displacementIdx === -1) {
    return {
      valid: false,
      displacementIdx: -1,
      maxDisplacement: Number(maxDisplacement.toFixed(5)),
      displacementAtrRatio,
      bodyToRangeRatio: Number(peakBodyToRange.toFixed(3)),
      closePositionPct: Number(peakClosePosPct.toFixed(1)),
      directionalConsistency,
      consecutiveDirectionalBars: maxConsecutive,
      hasStructuralBreak,
      causedBos,
      causedChoch,
      createdFvg,
      evidence: [
        `Weak departure (${displacementAtrRatio.toFixed(2)} ATR, bodyRatio: ${peakBodyToRange.toFixed(2)}, closePos: ${peakClosePosPct.toFixed(0)}%)`
      ],
      rejectionReason: `No decisive displacement bar confirmed from origin candle index ${originIdx} (no arbitrary fallback allowed).`
    };
  }

  const minRequiredDeparture = hasStructuralBreak
    ? Math.max(atr * 0.55, zoneRange * 0.9)
    : Math.max(atr * 0.95, zoneRange * 1.2);
  const hasMeaningfulDeparture = maxDisplacement >= minRequiredDeparture;
  const hasLegConviction = hasStructuralBreak || (peakBodyToRange >= 0.45 && directionalConsistency >= 0.5);

  if (!hasMeaningfulDeparture || !hasLegConviction) {
    const reason = !hasMeaningfulDeparture
      ? `Insufficient departure magnitude (${maxDisplacement.toFixed(5)} < required ${minRequiredDeparture.toFixed(5)}, ${displacementAtrRatio.toFixed(2)} ATR).`
      : `Insufficient displacement conviction (bodyRatio: ${peakBodyToRange.toFixed(2)}, directionalConsistency: ${directionalConsistency.toFixed(2)}).`;
    return {
      valid: false,
      displacementIdx,
      maxDisplacement: Number(maxDisplacement.toFixed(5)),
      displacementAtrRatio,
      bodyToRangeRatio: Number(peakBodyToRange.toFixed(3)),
      closePositionPct: Number(peakClosePosPct.toFixed(1)),
      directionalConsistency,
      consecutiveDirectionalBars: maxConsecutive,
      hasStructuralBreak,
      causedBos,
      causedChoch,
      createdFvg,
      evidence: [reason],
      rejectionReason: reason
    };
  }

  evidence.push(`Displacement ${direction === 'BUY' ? '+' : '-'}${displacementAtrRatio.toFixed(2)} ATR`);
  evidence.push(`Impulse bodyRatio=${peakBodyToRange.toFixed(2)}, closePos=${peakClosePosPct.toFixed(0)}%, dirConsistency=${Math.round(directionalConsistency * 100)}%`);
  if (causedChoch) evidence.push(`Confirmed ${direction === 'BUY' ? 'Bullish' : 'Bearish'} CHOCH Origin`);
  else if (causedBos) evidence.push(`Confirmed ${direction === 'BUY' ? 'Bullish' : 'Bearish'} BOS Origin`);
  if (createdFvg) evidence.push('FVG Imbalance Confluence');

  return {
    valid: true,
    displacementIdx,
    maxDisplacement: Number(maxDisplacement.toFixed(5)),
    displacementAtrRatio,
    bodyToRangeRatio: Number(peakBodyToRange.toFixed(3)),
    closePositionPct: Number(peakClosePosPct.toFixed(1)),
    directionalConsistency,
    consecutiveDirectionalBars: maxConsecutive,
    hasStructuralBreak,
    causedBos,
    causedChoch,
    createdFvg,
    evidence
  };
}

/**
 * Pure mathematical Supply & Demand / Order Block detector:
 * Uses the shared Stage 3 origin & objective OHLC displacement validators, excludes forming
 * candles when `hasFormingCandle` is true, and preserves exact FULL_CANDLE boundaries.
 */
export function detectOrderBlocks(
  sortedCandles: Candle[],
  options: OrderBlockDetectionOptions = {}
): DetectedOrderBlock[] {
  const effectiveEnd = options.hasFormingCandle
    ? Math.max(0, sortedCandles.length - 1)
    : (sortedCandles?.length || 0);
  if (!sortedCandles || effectiveEnd < 4) return [];

  const evalCandles = effectiveEnd === sortedCandles.length ? sortedCandles : sortedCandles.slice(0, effectiveEnd);
  const latestClosedCandle = evalCandles[evalCandles.length - 1];
  const activePrice =
    options.currentPrice && options.currentPrice > 0
      ? options.currentPrice
      : Number(latestClosedCandle.close);

  const calc = computeInstrumentBuffer(evalCandles, activePrice, options.pair);
  const atr = options.atr && options.atr > 0 ? options.atr : calc.atr;
  const buffer = options.buffer && options.buffer > 0 ? options.buffer : calc.buffer;

  let swingHighs = options.swingHighs;
  let swingLows = options.swingLows;
  if (!swingHighs || !swingLows) {
    const swings = detectFractalSwings(sortedCandles, 2, {
      hasFormingCandle: options.hasFormingCandle,
      atr
    });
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
  const startIdx = Math.max(0, effectiveEnd - lookbackBars);

  for (let i = effectiveEnd - 2; i >= startIdx; i--) {
    const c = sortedCandles[i];
    const zoneHeight = Number(c.high) - Number(c.low);
    if (zoneHeight < minZoneHeight) continue;

    // --- 1. BULLISH ORDER BLOCK (DEMAND) ---
    const demandOrigin = evaluateOrderBlockOrigin(sortedCandles, i, 'BUY', {
      atr,
      swingHighs,
      swingLows,
      hasFormingCandle: options.hasFormingCandle
    });
    if (demandOrigin.valid) {
      const { high: obHigh, low: obLow } = computeOrderBlockBounds(c, 'BUY', zoneBoundaryMode, minZoneHeight);
      const invalidation = Number((obLow - buffer).toFixed(5));
      const disp = evaluateStructuralDisplacement(sortedCandles, i, obHigh, obLow, invalidation, 'BUY', {
        atr,
        buffer,
        swingHighs,
        swingLows,
        fairValueGaps: fvgs,
        bosList,
        chochList,
        hasFormingCandle: options.hasFormingCandle
      });

      if (disp.valid) {
        let isInvalidated = false;
        let tapCount = 0;
        let maxWickPct = 0;
        let maxBodyPct = 0;
        let closedBeyondMid = false;
        const obHeight = Math.max(0.00001, obHigh - obLow);
        const midpoint = obLow + obHeight * 0.5;
        for (let k = disp.displacementIdx + 1; k < effectiveEnd; k++) {
          const kc = sortedCandles[k];
          if (Number(kc.close) < invalidation) {
            isInvalidated = true;
            break;
          }
          if (Number(kc.low) <= obHigh) {
            tapCount++;
            const bodyLow = Math.min(Number(kc.open), Number(kc.close));
            const wickPct = Math.max(0, Math.min(100, ((obHigh - Number(kc.low)) / obHeight) * 100));
            const bodyPct = Math.max(0, Math.min(100, ((obHigh - bodyLow) / obHeight) * 100));
            maxWickPct = Math.max(maxWickPct, wickPct);
            maxBodyPct = Math.max(maxBodyPct, bodyPct);
            if (Number(kc.close) < midpoint) closedBeyondMid = true;
          }
        }
        const isMitigated =
          maxBodyPct >= 85 ||
          maxWickPct >= 100 ||
          (closedBeyondMid && maxBodyPct >= 65) ||
          (tapCount >= 3 && Math.max(maxWickPct, maxBodyPct) >= 60);

        let priorLowestLow = Number(c.low);
        for (let p = Math.max(0, i - 16); p < i; p++) {
          if (Number(sortedCandles[p].low) < priorLowestLow) priorLowestLow = Number(sortedCandles[p].low);
        }
        const priorBullishLeg = Number(c.low) - priorLowestLow >= atr * 0.75;
        const hasPriorBullBos = bosList.some((b: any) => b.type === 'BULLISH_BOS' && b.candleIndex < i && b.candleIndex >= Math.max(0, i - 25));
        const isContinuation = !demandOrigin.isOriginSwing && (priorBullishLeg || hasPriorBullishLegWithBos(hasPriorBullBos, disp.causedBos));

        const zoneSubType: DetectedOrderBlock['zoneSubType'] = disp.causedChoch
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

        if (!isInvalidated && (!enforceUnmitigated || !isMitigated) && activePrice >= obLow - buffer * 0.5) {
          const isTappedNow =
            (activePrice <= obHigh && activePrice >= obLow) ||
            (Number(latestClosedCandle.low) <= obHigh && Number(latestClosedCandle.close) >= invalidation);
          const displacementScore = Math.min(35, Math.round(disp.displacementAtrRatio * 8));
          const originBonus = demandOrigin.isOriginSwing ? 30 : (isContinuation ? 22 : (demandOrigin.baseInfo.isBase ? 20 : 0));
          const structuralBonus = disp.causedChoch ? 24 : (disp.hasStructuralBreak ? 20 : 0);
          const freshnessBonus = tapCount === 0 ? 20 : (maxWickPct < 25 && maxBodyPct < 20 ? 8 : 0);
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
            displacementIndex: disp.displacementIdx,
            displacement: disp.maxDisplacement,
            displacementAtrRatio: disp.displacementAtrRatio,
            hasStructuralBreak: disp.hasStructuralBreak,
            isOriginSwing: demandOrigin.isOriginSwing,
            tapCount,
            isMitigated,
            isInvalidated,
            isTappedNow,
            strength,
            timestamp: c.timestamp,
            zoneCategory: 'SUPPLY_DEMAND',
            zoneSubType,
            causedBos: disp.causedBos,
            causedChoch: disp.causedChoch,
            isContinuation,
            isFresh: tapCount === 0,
            originBaseCount: demandOrigin.baseInfo.baseCount,
            originBaseStartTimestamp: demandOrigin.baseInfo.baseStartTimestamp,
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
              `Demand Zone [${obLow} - ${obHigh}] (${zoneSubType})`,
              ...disp.evidence,
              demandOrigin.baseInfo.isBase ? `Consolidation Base (${demandOrigin.baseInfo.baseCount} candles)` : `Origin: ${demandOrigin.originType}`,
              isMitigated ? `Mitigated (${tapCount} taps)` : `Fresh/Unmitigated (${tapCount} taps)`
            ]
          });
        }
      }
    }

    // --- 2. BEARISH ORDER BLOCK (SUPPLY) ---
    const supplyOrigin = evaluateOrderBlockOrigin(sortedCandles, i, 'SELL', {
      atr,
      swingHighs,
      swingLows,
      hasFormingCandle: options.hasFormingCandle
    });
    if (supplyOrigin.valid) {
      const { high: obHigh, low: obLow } = computeOrderBlockBounds(c, 'SELL', zoneBoundaryMode, minZoneHeight);
      const invalidation = Number((obHigh + buffer).toFixed(5));
      const disp = evaluateStructuralDisplacement(sortedCandles, i, obHigh, obLow, invalidation, 'SELL', {
        atr,
        buffer,
        swingHighs,
        swingLows,
        fairValueGaps: fvgs,
        bosList,
        chochList,
        hasFormingCandle: options.hasFormingCandle
      });

      if (disp.valid) {
        let isInvalidated = false;
        let tapCount = 0;
        let maxWickPct = 0;
        let maxBodyPct = 0;
        let closedBeyondMid = false;
        const obHeight = Math.max(0.00001, obHigh - obLow);
        const midpoint = obLow + obHeight * 0.5;
        for (let k = disp.displacementIdx + 1; k < effectiveEnd; k++) {
          const kc = sortedCandles[k];
          if (Number(kc.close) > invalidation) {
            isInvalidated = true;
            break;
          }
          if (Number(kc.high) >= obLow) {
            tapCount++;
            const bodyHigh = Math.max(Number(kc.open), Number(kc.close));
            const wickPct = Math.max(0, Math.min(100, ((Number(kc.high) - obLow) / obHeight) * 100));
            const bodyPct = Math.max(0, Math.min(100, ((bodyHigh - obLow) / obHeight) * 100));
            maxWickPct = Math.max(maxWickPct, wickPct);
            maxBodyPct = Math.max(maxBodyPct, bodyPct);
            if (Number(kc.close) > midpoint) closedBeyondMid = true;
          }
        }
        const isMitigated =
          maxBodyPct >= 85 ||
          maxWickPct >= 100 ||
          (closedBeyondMid && maxBodyPct >= 65) ||
          (tapCount >= 3 && Math.max(maxWickPct, maxBodyPct) >= 60);

        let priorHighestHigh = Number(c.high);
        for (let p = Math.max(0, i - 16); p < i; p++) {
          if (Number(sortedCandles[p].high) > priorHighestHigh) priorHighestHigh = Number(sortedCandles[p].high);
        }
        const priorBearishLeg = priorHighestHigh - Number(c.high) >= atr * 0.75;
        const hasPriorBearBos = bosList.some((b: any) => b.type === 'BEARISH_BOS' && b.candleIndex < i && b.candleIndex >= Math.max(0, i - 25));
        const isContinuation = !supplyOrigin.isOriginSwing && (priorBearishLeg || hasPriorBearBos);

        const zoneSubType: DetectedOrderBlock['zoneSubType'] = disp.causedChoch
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

        if (!isInvalidated && (!enforceUnmitigated || !isMitigated) && activePrice <= obHigh + buffer * 0.5) {
          const isTappedNow =
            (activePrice >= obLow && activePrice <= obHigh) ||
            (Number(latestClosedCandle.high) >= obLow && Number(latestClosedCandle.close) <= invalidation);
          const displacementScore = Math.min(35, Math.round(disp.displacementAtrRatio * 8));
          const originBonus = supplyOrigin.isOriginSwing ? 30 : (isContinuation ? 22 : (supplyOrigin.baseInfo.isBase ? 20 : 0));
          const structuralBonus = disp.causedChoch ? 24 : (disp.hasStructuralBreak ? 20 : 0);
          const freshnessBonus = tapCount === 0 ? 20 : (maxWickPct < 25 && maxBodyPct < 20 ? 8 : 0);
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
            displacementIndex: disp.displacementIdx,
            displacement: disp.maxDisplacement,
            displacementAtrRatio: disp.displacementAtrRatio,
            hasStructuralBreak: disp.hasStructuralBreak,
            isOriginSwing: supplyOrigin.isOriginSwing,
            tapCount,
            isMitigated,
            isInvalidated,
            isTappedNow,
            strength,
            timestamp: c.timestamp,
            zoneCategory: 'SUPPLY_DEMAND',
            zoneSubType,
            causedBos: disp.causedBos,
            causedChoch: disp.causedChoch,
            isContinuation,
            isFresh: tapCount === 0,
            originBaseCount: supplyOrigin.baseInfo.baseCount,
            originBaseStartTimestamp: supplyOrigin.baseInfo.baseStartTimestamp,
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
              `Supply Zone [${obLow} - ${obHigh}] (${zoneSubType})`,
              ...disp.evidence,
              supplyOrigin.baseInfo.isBase ? `Consolidation Base (${supplyOrigin.baseInfo.baseCount} candles)` : `Origin: ${supplyOrigin.originType}`,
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
      zoneBoundaryMode,
      hasFormingCandle: Boolean(ctx.marketStructure?.hasFormingCandle)
    });
    ctx.marketStructure._detectedOrderBlocks = allObs;
  }

  const filtered = directionFilter ? allObs.filter(ob => ob.direction === directionFilter) : allObs;
  const freshObs = enforceUnmitigated ? filtered.filter(ob => !ob.isMitigated && !ob.isInvalidated) : filtered;
  const freshOnly = freshObs.filter(ob => ob.isFresh);
  const tappedObs = freshObs.filter(ob => ob.isTappedNow);
  const bestOb = freshOnly[0] || freshObs[0] || tappedObs[0];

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
