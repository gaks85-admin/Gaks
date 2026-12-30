import { Candle } from '../strategy-engine.js';
import { FractalSwing } from './primitives.js';
import { ConceptExecutionContext, ConceptLogicModule, ConceptModuleResult } from './types.js';

export interface BosEvent {
  type: 'BULLISH_BOS' | 'BEARISH_BOS' | 'NONE';
  price: number;
  candleIndex: number;
  evidence: string;
  levelIndex: number;
  eventKey: string;
  brokenSwingLevel: number;
  brokenSwingIndex: number;
  brokenSwingTimestamp: string | number;
  breakCandleTimestamp: string | number;
  breakDirection: 'BUY' | 'SELL';
  closePrice: number;
  breakMarginAtr: number;
  breakBodyRatio: number;
}

export interface ChochEvent {
  type: 'BULLISH_CHOCH' | 'BEARISH_CHOCH' | 'NONE';
  price: number;
  candleIndex: number;
  evidence: string;
  levelIndex: number;
  eventKey: string;
  brokenSwingLevel: number;
  brokenSwingIndex: number;
  brokenSwingTimestamp: string | number;
  breakCandleTimestamp: string | number;
  breakDirection: 'BUY' | 'SELL';
  closePrice: number;
  breakMarginAtr: number;
  breakBodyRatio: number;
}

export interface WickSweepEvent {
  type: 'BULLISH_SWEEP' | 'BEARISH_SWEEP';
  eventKey: string;
  brokenSwingLevel: number;
  brokenSwingIndex: number;
  brokenSwingTimestamp: string | number;
  sweepCandleIndex: number;
  sweepCandleTimestamp: string | number;
  wickPrice: number;
  closePrice: number;
  evidence: string;
}

export interface StructureBreakAnalysis {
  BOS: BosEvent[];
  CHOCH: ChochEvent[];
  wickSweeps: WickSweepEvent[];
  trend: 'BULLISH' | 'BEARISH' | 'SIDEWAYS';
  preBreakTrend: 'BULLISH' | 'BEARISH' | 'SIDEWAYS';
}

export interface AnalyzeStructureBreaksOptions {
  detectBos?: boolean;
  detectChoch?: boolean;
  atr?: number;
  hasFormingCandle?: boolean;
  /** Minimum close margin beyond swing level expressed as a fraction of ATR (default 0.05). */
  minBreakAtr?: number;
  /** Minimum candle body-to-range conviction ratio (default 0.25). */
  minBreakBodyRatio?: number;
}

export interface SwingCloseBreakCheck {
  isBreak: boolean;
  isWickOnlySweep: boolean;
  margin: number;
  marginAtr: number;
  bodyRatio: number;
  closePrice: number;
  wickPrice: number;
}

/**
 * Shared confirmed swing-break evaluator reused by BOS, CHOCH, and Order Block displacement checks.
 * Distinguishes genuine candle-close breaks (with ATR margin & body conviction) from wick-only sweeps
 * and insignificant sub-threshold drift.
 */
export function isConfirmedSwingCloseBreak(
  candle: Candle,
  swingLevel: number,
  direction: 'BUY' | 'SELL',
  options: { atr?: number; minBreakAtr?: number; minBreakBodyRatio?: number } = {}
): SwingCloseBreakCheck {
  const open = Number(candle.open);
  const high = Number(candle.high);
  const low = Number(candle.low);
  const close = Number(candle.close);
  const range = Math.max(0.00001, high - low);
  const body = Math.abs(close - open);
  const bodyRatio = Number((body / range).toFixed(3));
  const atr = options.atr && options.atr > 0 ? options.atr : 0;
  const minBreakAtr = options.minBreakAtr !== undefined ? options.minBreakAtr : 0.05;
  const minBreakBodyRatio = options.minBreakBodyRatio !== undefined ? options.minBreakBodyRatio : 0.25;
  const minMargin = atr > 0 ? atr * minBreakAtr : 0;

  if (direction === 'BUY') {
    const margin = close - swingLevel;
    const marginAtr = atr > 0 ? Number((margin / atr).toFixed(3)) : 0;
    const wickExceeded = high > swingLevel;
    const closeClearedMargin = margin > minMargin;
    const hasConviction =
      (close >= open && bodyRatio >= minBreakBodyRatio) ||
      (atr > 0 && margin >= atr * 0.25);

    const isBreak = closeClearedMargin && hasConviction;
    const isWickOnlySweep = !isBreak && wickExceeded;
    return { isBreak, isWickOnlySweep, margin, marginAtr, bodyRatio, closePrice: close, wickPrice: high };
  }

  const margin = swingLevel - close;
  const marginAtr = atr > 0 ? Number((margin / atr).toFixed(3)) : 0;
  const wickExceeded = low < swingLevel;
  const closeClearedMargin = margin > minMargin;
  const hasConviction =
    (close <= open && bodyRatio >= minBreakBodyRatio) ||
    (atr > 0 && margin >= atr * 0.25);

  const isBreak = closeClearedMargin && hasConviction;
  const isWickOnlySweep = !isBreak && wickExceeded;
  return { isBreak, isWickOnlySweep, margin, marginAtr, bodyRatio, closePrice: close, wickPrice: low };
}

function buildStructureEventKey(
  eventType: string,
  brokenSwingIndex: number,
  candleIndex: number,
  brokenSwingLevel: number
): string {
  return `${eventType}|${brokenSwingIndex}|${candleIndex}|${Number(brokenSwingLevel).toFixed(5)}`;
}

/**
 * Deterministic Break of Structure (BOS), Change of Character (CHOCH), wick-only sweep separation,
 * and trend reconciliation using confirmed closed candles and confirmed swing points.
 */
export function analyzeBosAndChoch(
  sortedCandles: Candle[],
  swingHighs: FractalSwing[],
  swingLows: FractalSwing[],
  options: AnalyzeStructureBreaksOptions = {}
): StructureBreakAnalysis {
  const detectBos = options.detectBos !== false;
  const detectChoch = options.detectChoch !== false;
  const effectiveEnd = options.hasFormingCandle
    ? Math.max(0, sortedCandles.length - 1)
    : (sortedCandles?.length || 0);
  const atr = options.atr && options.atr > 0 ? options.atr : 0;
  const minBreakAtr = options.minBreakAtr !== undefined ? options.minBreakAtr : 0.05;
  const minBreakBodyRatio = options.minBreakBodyRatio !== undefined ? options.minBreakBodyRatio : 0.25;

  const bosList: BosEvent[] = [];
  const chochList: ChochEvent[] = [];
  const wickSweeps: WickSweepEvent[] = [];
  const seenKeys = new Set<string>();

  if (effectiveEnd < 2 || (!swingHighs?.length && !swingLows?.length)) {
    return { BOS: bosList, CHOCH: chochList, wickSweeps, trend: 'SIDEWAYS', preBreakTrend: 'SIDEWAYS' };
  }

  // Filter strictly to confirmed swings whose confirmation candle is within effectiveEnd
  const confirmedHighs = (swingHighs || []).filter(sh => {
    const confirmIdx = sh.confirmedAtIndex ?? sh.index;
    return sh.index < effectiveEnd && confirmIdx < effectiveEnd;
  });
  const confirmedLows = (swingLows || []).filter(sl => {
    const confirmIdx = sl.confirmedAtIndex ?? sl.index;
    return sl.index < effectiveEnd && confirmIdx < effectiveEnd;
  });

  if (detectBos || detectChoch) {
    confirmedHighs.forEach((sh, shIdx) => {
      sh.isBroken = false;
      sh.brokenByIndex = undefined;
      for (let j = sh.index + 1; j < effectiveEnd; j++) {
        const candle = sortedCandles[j];
        const check = isConfirmedSwingCloseBreak(candle, sh.price, 'BUY', {
          atr,
          minBreakAtr,
          minBreakBodyRatio
        });

        if (check.isBreak) {
          sh.isBroken = true;
          sh.brokenByIndex = j;
          if (detectBos) {
            const eventKey = buildStructureEventKey('BULLISH_BOS', sh.index, j, sh.price);
            if (!seenKeys.has(eventKey)) {
              seenKeys.add(eventKey);
              bosList.push({
                type: 'BULLISH_BOS',
                price: sh.price,
                candleIndex: j,
                evidence: `Candle at index ${j} (close: ${check.closePrice}, bodyRatio: ${check.bodyRatio}, marginAtr: ${check.marginAtr}) closed above confirmed swing high at index ${sh.index} (price: ${sh.price})`,
                levelIndex: shIdx,
                eventKey,
                brokenSwingLevel: sh.price,
                brokenSwingIndex: sh.index,
                brokenSwingTimestamp: sh.timestamp,
                breakCandleTimestamp: candle.timestamp,
                breakDirection: 'BUY',
                closePrice: check.closePrice,
                breakMarginAtr: check.marginAtr,
                breakBodyRatio: check.bodyRatio
              });
            }
          }
          break;
        } else if (check.isWickOnlySweep) {
          const eventKey = buildStructureEventKey('BEARISH_SWEEP', sh.index, j, sh.price);
          if (!seenKeys.has(eventKey)) {
            seenKeys.add(eventKey);
            wickSweeps.push({
              type: 'BEARISH_SWEEP',
              eventKey,
              brokenSwingLevel: sh.price,
              brokenSwingIndex: sh.index,
              brokenSwingTimestamp: sh.timestamp,
              sweepCandleIndex: j,
              sweepCandleTimestamp: candle.timestamp,
              wickPrice: check.wickPrice,
              closePrice: check.closePrice,
              evidence: `Wick-only sweep above swing high ${sh.price} at index ${j} (high: ${check.wickPrice}, close: ${check.closePrice}); no confirmed close break.`
            });
          }
        }
      }
    });

    confirmedLows.forEach((sl, slIdx) => {
      sl.isBroken = false;
      sl.brokenByIndex = undefined;
      for (let j = sl.index + 1; j < effectiveEnd; j++) {
        const candle = sortedCandles[j];
        const check = isConfirmedSwingCloseBreak(candle, sl.price, 'SELL', {
          atr,
          minBreakAtr,
          minBreakBodyRatio
        });

        if (check.isBreak) {
          sl.isBroken = true;
          sl.brokenByIndex = j;
          if (detectBos) {
            const eventKey = buildStructureEventKey('BEARISH_BOS', sl.index, j, sl.price);
            if (!seenKeys.has(eventKey)) {
              seenKeys.add(eventKey);
              bosList.push({
                type: 'BEARISH_BOS',
                price: sl.price,
                candleIndex: j,
                evidence: `Candle at index ${j} (close: ${check.closePrice}, bodyRatio: ${check.bodyRatio}, marginAtr: ${check.marginAtr}) closed below confirmed swing low at index ${sl.index} (price: ${sl.price})`,
                levelIndex: slIdx,
                eventKey,
                brokenSwingLevel: sl.price,
                brokenSwingIndex: sl.index,
                brokenSwingTimestamp: sl.timestamp,
                breakCandleTimestamp: candle.timestamp,
                breakDirection: 'SELL',
                closePrice: check.closePrice,
                breakMarginAtr: check.marginAtr,
                breakBodyRatio: check.bodyRatio
              });
            }
          }
          break;
        } else if (check.isWickOnlySweep) {
          const eventKey = buildStructureEventKey('BULLISH_SWEEP', sl.index, j, sl.price);
          if (!seenKeys.has(eventKey)) {
            seenKeys.add(eventKey);
            wickSweeps.push({
              type: 'BULLISH_SWEEP',
              eventKey,
              brokenSwingLevel: sl.price,
              brokenSwingIndex: sl.index,
              brokenSwingTimestamp: sl.timestamp,
              sweepCandleIndex: j,
              sweepCandleTimestamp: candle.timestamp,
              wickPrice: check.wickPrice,
              closePrice: check.closePrice,
              evidence: `Wick-only sweep below swing low ${sl.price} at index ${j} (low: ${check.wickPrice}, close: ${check.closePrice}); no confirmed close break.`
            });
          }
        }
      }
    });
  }

  let preBreakTrend: 'BULLISH' | 'BEARISH' | 'SIDEWAYS' = 'SIDEWAYS';
  if (confirmedHighs.length >= 2 && confirmedLows.length >= 2) {
    const lastH = confirmedHighs[confirmedHighs.length - 1].price;
    const prevH = confirmedHighs[confirmedHighs.length - 2].price;
    const lastL = confirmedLows[confirmedLows.length - 1].price;
    const prevL = confirmedLows[confirmedLows.length - 2].price;
    if (lastH > prevH && lastL > prevL) preBreakTrend = 'BULLISH';
    else if (lastH < prevH && lastL < prevL) preBreakTrend = 'BEARISH';
  }

  if (detectChoch && preBreakTrend !== 'SIDEWAYS') {
    if (preBreakTrend === 'BULLISH') {
      const protectedIdx = confirmedLows.length - 1;
      const protectedLow = confirmedLows[protectedIdx];
      for (let j = protectedLow.index + 1; j < effectiveEnd; j++) {
        const candle = sortedCandles[j];
        const check = isConfirmedSwingCloseBreak(candle, protectedLow.price, 'SELL', {
          atr,
          minBreakAtr,
          minBreakBodyRatio
        });
        if (check.isBreak) {
          const eventKey = buildStructureEventKey('BEARISH_CHOCH', protectedLow.index, j, protectedLow.price);
          if (!seenKeys.has(eventKey)) {
            seenKeys.add(eventKey);
            chochList.push({
              type: 'BEARISH_CHOCH',
              price: protectedLow.price,
              candleIndex: j,
              evidence: `Bullish trend protected low at index ${protectedLow.index} (price: ${protectedLow.price}) broken by close at index ${j} (close: ${check.closePrice}, marginAtr: ${check.marginAtr})`,
              levelIndex: protectedIdx,
              eventKey,
              brokenSwingLevel: protectedLow.price,
              brokenSwingIndex: protectedLow.index,
              brokenSwingTimestamp: protectedLow.timestamp,
              breakCandleTimestamp: candle.timestamp,
              breakDirection: 'SELL',
              closePrice: check.closePrice,
              breakMarginAtr: check.marginAtr,
              breakBodyRatio: check.bodyRatio
            });
          }
          break;
        }
      }
    } else {
      const protectedIdx = confirmedHighs.length - 1;
      const protectedHigh = confirmedHighs[protectedIdx];
      for (let j = protectedHigh.index + 1; j < effectiveEnd; j++) {
        const candle = sortedCandles[j];
        const check = isConfirmedSwingCloseBreak(candle, protectedHigh.price, 'BUY', {
          atr,
          minBreakAtr,
          minBreakBodyRatio
        });
        if (check.isBreak) {
          const eventKey = buildStructureEventKey('BULLISH_CHOCH', protectedHigh.index, j, protectedHigh.price);
          if (!seenKeys.has(eventKey)) {
            seenKeys.add(eventKey);
            chochList.push({
              type: 'BULLISH_CHOCH',
              price: protectedHigh.price,
              candleIndex: j,
              evidence: `Bearish trend protected high at index ${protectedHigh.index} (price: ${protectedHigh.price}) broken by close at index ${j} (close: ${check.closePrice}, marginAtr: ${check.marginAtr})`,
              levelIndex: protectedIdx,
              eventKey,
              brokenSwingLevel: protectedHigh.price,
              brokenSwingIndex: protectedHigh.index,
              brokenSwingTimestamp: protectedHigh.timestamp,
              breakCandleTimestamp: candle.timestamp,
              breakDirection: 'BUY',
              closePrice: check.closePrice,
              breakMarginAtr: check.marginAtr,
              breakBodyRatio: check.bodyRatio
            });
          }
          break;
        }
      }
    }
  }

  // Chronological deterministic sorting
  bosList.sort((a, b) => a.candleIndex - b.candleIndex || a.brokenSwingIndex - b.brokenSwingIndex);
  chochList.sort((a, b) => a.candleIndex - b.candleIndex || a.brokenSwingIndex - b.brokenSwingIndex);
  wickSweeps.sort((a, b) => a.sweepCandleIndex - b.sweepCandleIndex || a.brokenSwingIndex - b.brokenSwingIndex);

  let currentTrend: 'BULLISH' | 'BEARISH' | 'SIDEWAYS' = preBreakTrend;
  if (confirmedHighs.length >= 2 && confirmedLows.length >= 2 && effectiveEnd > 0) {
    const lastHighObj = confirmedHighs[confirmedHighs.length - 1];
    const lastLowObj = confirmedLows[confirmedLows.length - 1];
    const prevLowObj = confirmedLows[confirmedLows.length - 2];
    const prevHighObj = confirmedHighs[confirmedHighs.length - 2];
    const latestClose = Number(sortedCandles[effectiveEnd - 1].close);

    const bearishBreakAfterSwings =
      bosList.some(b => b.type === 'BEARISH_BOS' && b.candleIndex > Math.max(lastHighObj.index, lastLowObj.index)) ||
      chochList.some(c => c.type === 'BEARISH_CHOCH');
    const bullishBreakAfterSwings =
      bosList.some(b => b.type === 'BULLISH_BOS' && b.candleIndex > Math.max(lastHighObj.index, lastLowObj.index)) ||
      chochList.some(c => c.type === 'BULLISH_CHOCH');

    if (preBreakTrend === 'BULLISH') {
      const lowBroken = lastLowObj.isBroken || latestClose < lastLowObj.price || bearishBreakAfterSwings;
      if (lowBroken) {
        const brokeBothLows = prevLowObj.isBroken || latestClose < prevLowObj.price;
        currentTrend = brokeBothLows ? 'BEARISH' : 'SIDEWAYS';
      }
    } else if (preBreakTrend === 'BEARISH') {
      const highBroken = lastHighObj.isBroken || latestClose > lastHighObj.price || bullishBreakAfterSwings;
      if (highBroken) {
        const brokeBothHighs = prevHighObj.isBroken || latestClose > prevHighObj.price;
        currentTrend = brokeBothHighs ? 'BULLISH' : 'SIDEWAYS';
      }
    }
  }

  return { BOS: bosList, CHOCH: chochList, wickSweeps, trend: currentTrend, preBreakTrend };
}

function getOrComputeStructureBreaks(ctx: ConceptExecutionContext, needBos: boolean, needChoch: boolean): StructureBreakAnalysis {
  const existing: StructureBreakAnalysis | undefined = ctx.marketStructure._structureBreakAnalysis;
  if (existing && (!needBos || ctx.marketStructure._bosComputed) && (!needChoch || ctx.marketStructure._chochComputed)) {
    return existing;
  }
  const analysis = analyzeBosAndChoch(ctx.sortedCandles, ctx.swingHighs, ctx.swingLows, {
    detectBos: needBos || Boolean(ctx.marketStructure._bosComputed),
    detectChoch: needChoch || Boolean(ctx.marketStructure._chochComputed),
    atr: ctx.atr,
    hasFormingCandle: Boolean(ctx.marketStructure?.hasFormingCandle)
  });
  ctx.marketStructure._structureBreakAnalysis = analysis;
  if (needBos) ctx.marketStructure._bosComputed = true;
  if (needChoch) ctx.marketStructure._chochComputed = true;
  return analysis;
}

export const BosModule: ConceptLogicModule = {
  id: 'bos',
  name: 'BOS',
  category: 'STRUCTURE',
  aliases: ['bos', 'break_of_structure'],
  requiresSwings: true,
  requiresAtr: true,
  execute: (ctx: ConceptExecutionContext): ConceptModuleResult => {
    const analysis = getOrComputeStructureBreaks(ctx, true, Boolean(ctx.compiledRules.choch));
    const latestBos = analysis.BOS[analysis.BOS.length - 1];
    const matched = analysis.BOS.length > 0;
    const direction = latestBos
      ? (latestBos.type === 'BULLISH_BOS' ? 'BULLISH' : 'BEARISH')
      : analysis.trend === 'SIDEWAYS' ? 'NEUTRAL' : analysis.trend;

    return {
      moduleId: 'bos',
      moduleName: 'BOS',
      category: 'STRUCTURE',
      activated: true,
      executed: true,
      matched,
      scoreOutOf10: matched ? 10 : 0,
      direction,
      reason: latestBos
        ? `Confirmed ${analysis.BOS.length} Break(s) of Structure; latest: ${latestBos.evidence}`
        : 'No Break of Structure (BOS) detected in swing sequence.',
      evidence: analysis.BOS.slice(-3).map(b => b.evidence),
      metrics: {
        bosCount: analysis.BOS.length,
        wickSweepCount: analysis.wickSweeps.length,
        latestType: latestBos?.type || 'NONE',
        structuralTrend: analysis.trend
      },
      structurePatch: {
        BOS: analysis.BOS,
        wickSweeps: analysis.wickSweeps,
        trend: analysis.trend,
        bos: matched
      }
    };
  }
};

export const ChochModule: ConceptLogicModule = {
  id: 'choch',
  name: 'CHOCH',
  category: 'STRUCTURE',
  aliases: ['choch', 'change_of_character'],
  requiresSwings: true,
  requiresAtr: true,
  execute: (ctx: ConceptExecutionContext): ConceptModuleResult => {
    const analysis = getOrComputeStructureBreaks(ctx, Boolean(ctx.compiledRules.bos), true);
    const latestChoch = analysis.CHOCH[analysis.CHOCH.length - 1];
    const matched = analysis.CHOCH.length > 0;
    const direction = latestChoch
      ? (latestChoch.type === 'BULLISH_CHOCH' ? 'BULLISH' : 'BEARISH')
      : 'NEUTRAL';

    return {
      moduleId: 'choch',
      moduleName: 'CHOCH',
      category: 'STRUCTURE',
      activated: true,
      executed: true,
      matched,
      scoreOutOf10: matched ? 10 : 0,
      direction,
      reason: latestChoch
        ? `Confirmed Change of Character (${latestChoch.type}): ${latestChoch.evidence}`
        : 'No Change of Character (CHOCH) reversal break detected.',
      evidence: analysis.CHOCH.map(c => c.evidence),
      metrics: {
        chochCount: analysis.CHOCH.length,
        wickSweepCount: analysis.wickSweeps.length,
        latestType: latestChoch?.type || 'NONE',
        preBreakTrend: analysis.preBreakTrend,
        structuralTrend: analysis.trend
      },
      structurePatch: {
        CHOCH: analysis.CHOCH,
        wickSweeps: analysis.wickSweeps,
        trend: analysis.trend,
        choch: matched
      }
    };
  }
};
