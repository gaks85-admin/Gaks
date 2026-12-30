import assert from 'node:assert/strict';
import type { Candle } from './strategy-engine.js';
import { detectFractalSwings } from './strategy-modules/primitives.js';
import { analyzeBosAndChoch, isConfirmedSwingCloseBreak } from './strategy-modules/market-structure.js';
import {
  detectOrderBlocks,
  evaluateOrderBlockOrigin,
  evaluateStructuralDisplacement
} from './strategy-modules/order-block.js';
import { extractMarketStructure } from './market-structure-engine.js';
import {
  identifySupplyAndDemandZones,
  MarkedZone
} from './zone-engine.js';
import {
  validateZoneWithGemini,
  applyGeminiValidationNonDestructively,
  resetGeminiZoneValidationState
} from './zone-gemini-validator.js';

function makeCandle(
  idx: number,
  open: number,
  high: number,
  low: number,
  close: number,
  volume = 100
): Candle {
  const baseMs = Date.UTC(2026, 0, 1, 0, 0, 0);
  return {
    timestamp: new Date(baseMs + idx * 5 * 60 * 1000).toISOString(),
    open,
    high,
    low,
    close,
    volume
  };
}

interface TestResult {
  name: string;
  passed: boolean;
  error?: string;
}

const results: TestResult[] = [];

async function runTest(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    results.push({ name, passed: true });
    console.log(`PASS: ${name}`);
  } catch (err: any) {
    results.push({ name, passed: false, error: err?.message || String(err) });
    console.error(`FAIL: ${name} -> ${err?.message || err}`);
  }
}

function buildBullishBosCandles(): Candle[] {
  // Creates clear swing low, swing high at idx 4 (1.1020), pullback, then decisive bullish close above 1.1020 at idx 8
  return [
    makeCandle(0, 1.1000, 1.1006, 1.0998, 1.1004),
    makeCandle(1, 1.1004, 1.1010, 1.1002, 1.1008),
    makeCandle(2, 1.1008, 1.1015, 1.1006, 1.1013),
    makeCandle(3, 1.1013, 1.1020, 1.1011, 1.1018),
    makeCandle(4, 1.1018, 1.1024, 1.1014, 1.1015), // swing high 1.1024
    makeCandle(5, 1.1015, 1.1017, 1.1008, 1.1009),
    makeCandle(6, 1.1009, 1.1011, 1.1003, 1.1005), // pullback / swing low 1.1003
    makeCandle(7, 1.1005, 1.1018, 1.1004, 1.1017),
    makeCandle(8, 1.1017, 1.1032, 1.1016, 1.1030), // decisive bullish BOS close > 1.1024
    makeCandle(9, 1.1030, 1.1036, 1.1028, 1.1034)
  ];
}

function buildBearishBosCandles(): Candle[] {
  // Creates swing low at idx 4 (1.0976), bounce, then decisive bearish close below 1.0976 at idx 8
  return [
    makeCandle(0, 1.1000, 1.1002, 1.0994, 1.0996),
    makeCandle(1, 1.0996, 1.0998, 1.0990, 1.0992),
    makeCandle(2, 1.0992, 1.0994, 1.0985, 1.0987),
    makeCandle(3, 1.0987, 1.0989, 1.0980, 1.0982),
    makeCandle(4, 1.0982, 1.0986, 1.0976, 1.0985), // swing low 1.0976
    makeCandle(5, 1.0985, 1.0992, 1.0983, 1.0991),
    makeCandle(6, 1.0991, 1.0997, 1.0989, 1.0995), // bounce / swing high 1.0997
    makeCandle(7, 1.0995, 1.0996, 1.0982, 1.0983),
    makeCandle(8, 1.0983, 1.0984, 1.0968, 1.0970), // decisive bearish BOS close < 1.0976
    makeCandle(9, 1.0970, 1.0972, 1.0964, 1.0966)
  ];
}

function buildBearishTrendBullishChochCandles(): Candle[] {
  // Lower high 1 (idx 2: 1.1050), lower low 1 (idx 5: 1.1010), lower high 2 (idx 8: 1.1035), lower low 2 (idx 11: 1.0990)
  // Then decisive break ABOVE protected lower high 2 (1.1035) => BULLISH_CHOCH
  return [
    makeCandle(0, 1.1030, 1.1036, 1.1028, 1.1035),
    makeCandle(1, 1.1035, 1.1044, 1.1034, 1.1042),
    makeCandle(2, 1.1042, 1.1050, 1.1039, 1.1040), // SH1: 1.1050
    makeCandle(3, 1.1040, 1.1041, 1.1026, 1.1027),
    makeCandle(4, 1.1027, 1.1028, 1.1016, 1.1018),
    makeCandle(5, 1.1018, 1.1020, 1.1010, 1.1019), // SL1: 1.1010
    makeCandle(6, 1.1019, 1.1027, 1.1018, 1.1026),
    makeCandle(7, 1.1026, 1.1031, 1.1024, 1.1030),
    makeCandle(8, 1.1030, 1.1035, 1.1024, 1.1025), // SH2: 1.1035 (LH, protected)
    makeCandle(9, 1.1025, 1.1026, 1.1008, 1.1010),
    makeCandle(10, 1.1010, 1.1012, 1.0998, 1.1000),
    makeCandle(11, 1.1000, 1.1005, 1.0990, 1.1003), // SL2: 1.0990 (LL)
    makeCandle(12, 1.1003, 1.1016, 1.1002, 1.1015),
    makeCandle(13, 1.1015, 1.1026, 1.1014, 1.1025),
    makeCandle(14, 1.1025, 1.1046, 1.1024, 1.1044), // decisive close > 1.1035 => BULLISH_CHOCH
    makeCandle(15, 1.1044, 1.1052, 1.1042, 1.1050)
  ];
}

function buildBullishTrendBearishChochCandles(): Candle[] {
  // Higher low 1 (idx 2: 1.0950), higher high 1 (idx 5: 1.0990), higher low 2 (idx 8: 1.0965), higher high 2 (idx 11: 1.1010)
  // Then decisive break BELOW protected higher low 2 (1.0965) => BEARISH_CHOCH
  return [
    makeCandle(0, 1.0970, 1.0972, 1.0964, 1.0965),
    makeCandle(1, 1.0965, 1.0966, 1.0956, 1.0958),
    makeCandle(2, 1.0958, 1.0961, 1.0950, 1.0960), // SL1: 1.0950
    makeCandle(3, 1.0960, 1.0974, 1.0959, 1.0973),
    makeCandle(4, 1.0973, 1.0984, 1.0972, 1.0982),
    makeCandle(5, 1.0982, 1.0990, 1.0980, 1.0981), // SH1: 1.0990
    makeCandle(6, 1.0981, 1.0982, 1.0973, 1.0974),
    makeCandle(7, 1.0974, 1.0976, 1.0969, 1.0970),
    makeCandle(8, 1.0970, 1.0976, 1.0965, 1.0975), // SL2: 1.0965 (HL, protected)
    makeCandle(9, 1.0975, 1.0992, 1.0974, 1.0990),
    makeCandle(10, 1.0990, 1.1002, 1.0988, 1.1000),
    makeCandle(11, 1.1000, 1.1010, 1.0995, 1.0997), // SH2: 1.1010 (HH)
    makeCandle(12, 1.0997, 1.0998, 1.0984, 1.0985),
    makeCandle(13, 1.0985, 1.0986, 1.0974, 1.0975),
    makeCandle(14, 1.0975, 1.0976, 1.0954, 1.0956), // decisive close < 1.0965 => BEARISH_CHOCH
    makeCandle(15, 1.0956, 1.0958, 1.0948, 1.0950)
  ];
}

function buildValidDemandObCandles(): Candle[] {
  return [
    makeCandle(0, 1.1030, 1.1034, 1.1024, 1.1026),
    makeCandle(1, 1.1026, 1.1029, 1.1018, 1.1020),
    makeCandle(2, 1.1020, 1.1022, 1.1012, 1.1014),
    makeCandle(3, 1.1014, 1.1016, 1.1005, 1.1008),
    makeCandle(4, 1.1008, 1.1012, 1.1000, 1.1002), // bearish origin OB candle: [1.1000 - 1.1012]
    makeCandle(5, 1.1002, 1.1024, 1.1001, 1.1023), // strong bullish displacement (bodyRatio > 0.9, close near high)
    makeCandle(6, 1.1023, 1.1045, 1.1022, 1.1042), // continuation leg
    makeCandle(7, 1.1042, 1.1052, 1.1040, 1.1048),
    makeCandle(8, 1.1048, 1.1050, 1.1038, 1.1041),
    makeCandle(9, 1.1041, 1.1044, 1.1034, 1.1036)
  ];
}

async function main() {
  // 1. Genuine bullish BOS
  await runTest('1. Genuine bullish BOS with close margin and body conviction', () => {
    const candles = buildBullishBosCandles();
    const { swingHighs, swingLows } = detectFractalSwings(candles, 2, { atr: 0.0008 });
    assert.ok(swingHighs.some(s => Math.abs(s.price - 1.1024) < 1e-6), 'Expected swing high at 1.1024');
    const analysis = analyzeBosAndChoch(candles, swingHighs, swingLows, { atr: 0.0008 });
    const bos = analysis.BOS.find(b => b.type === 'BULLISH_BOS' && Math.abs(b.brokenSwingLevel - 1.1024) < 1e-6);
    assert.ok(bos, 'Expected confirmed BULLISH_BOS');
    assert.equal(bos!.candleIndex, 8);
    assert.equal(bos!.breakDirection, 'BUY');
    assert.ok(bos!.breakBodyRatio >= 0.25);
    assert.ok(bos!.breakMarginAtr > 0.05);
    assert.ok(bos!.eventKey.startsWith('BULLISH_BOS|'));
  });

  // 2. Genuine bearish BOS
  await runTest('2. Genuine bearish BOS with close margin and body conviction', () => {
    const candles = buildBearishBosCandles();
    const { swingHighs, swingLows } = detectFractalSwings(candles, 2, { atr: 0.0008 });
    assert.ok(swingLows.some(s => Math.abs(s.price - 1.0976) < 1e-6), 'Expected swing low at 1.0976');
    const analysis = analyzeBosAndChoch(candles, swingHighs, swingLows, { atr: 0.0008 });
    const bos = analysis.BOS.find(b => b.type === 'BEARISH_BOS' && Math.abs(b.brokenSwingLevel - 1.0976) < 1e-6);
    assert.ok(bos, 'Expected confirmed BEARISH_BOS');
    assert.equal(bos!.candleIndex, 8);
    assert.equal(bos!.breakDirection, 'SELL');
    assert.ok(bos!.breakBodyRatio >= 0.25);
    assert.ok(bos!.breakMarginAtr > 0.05);
    assert.ok(bos!.eventKey.startsWith('BEARISH_BOS|'));
  });

  // 3. Genuine bullish CHOCH
  await runTest('3. Genuine bullish CHOCH after established bearish LH+LL trend', () => {
    const candles = buildBearishTrendBullishChochCandles();
    const { swingHighs, swingLows } = detectFractalSwings(candles, 2, { atr: 0.0010 });
    const analysis = analyzeBosAndChoch(candles, swingHighs, swingLows, { atr: 0.0010 });
    assert.equal(analysis.preBreakTrend, 'BEARISH');
    const choch = analysis.CHOCH.find(c => c.type === 'BULLISH_CHOCH');
    assert.ok(choch, 'Expected confirmed BULLISH_CHOCH');
    assert.equal(choch!.brokenSwingLevel, 1.1035);
    assert.equal(choch!.candleIndex, 14);
    assert.equal(typeof choch!.levelIndex, 'number');
    assert.ok(choch!.eventKey.startsWith('BULLISH_CHOCH|'));
  });

  // 4. Genuine bearish CHOCH
  await runTest('4. Genuine bearish CHOCH after established bullish HH+HL trend', () => {
    const candles = buildBullishTrendBearishChochCandles();
    const { swingHighs, swingLows } = detectFractalSwings(candles, 2, { atr: 0.0010 });
    const analysis = analyzeBosAndChoch(candles, swingHighs, swingLows, { atr: 0.0010 });
    assert.equal(analysis.preBreakTrend, 'BULLISH');
    const choch = analysis.CHOCH.find(c => c.type === 'BEARISH_CHOCH');
    assert.ok(choch, 'Expected confirmed BEARISH_CHOCH');
    assert.equal(choch!.brokenSwingLevel, 1.0965);
    assert.equal(choch!.candleIndex, 14);
    assert.equal(typeof choch!.levelIndex, 'number');
    assert.ok(choch!.eventKey.startsWith('BEARISH_CHOCH|'));
  });

  // 5. Wick-only sweep does NOT count as confirmed BOS/CHOCH
  await runTest('5. Wick-only sweep is classified in wickSweeps, NOT BOS/CHOCH', () => {
    const candles = buildBullishBosCandles();
    // Replace bar 8 with a wick-only sweep above 1.1024 that closes back below at 1.1020
    candles[8] = makeCandle(8, 1.1017, 1.1031, 1.1015, 1.1020);
    candles[9] = makeCandle(9, 1.1020, 1.1022, 1.1010, 1.1012);
    const { swingHighs, swingLows } = detectFractalSwings(candles, 2, { atr: 0.0008 });
    const analysis = analyzeBosAndChoch(candles, swingHighs, swingLows, { atr: 0.0008 });
    assert.equal(analysis.BOS.filter(b => b.type === 'BULLISH_BOS').length, 0, 'Wick-only sweep must not produce BOS');
    assert.ok(
      analysis.wickSweeps.some(w => w.type === 'BEARISH_SWEEP' && Math.abs(w.brokenSwingLevel - 1.1024) < 1e-6 && w.sweepCandleIndex === 8),
      'Expected wick-only sweep to be recorded in wickSweeps'
    );
    const directCheck = isConfirmedSwingCloseBreak(candles[8], 1.1024, 'BUY', { atr: 0.0008 });
    assert.equal(directCheck.isBreak, false);
    assert.equal(directCheck.isWickOnlySweep, true);
  });

  // 6. Forming candle exclusion
  await runTest('6. Forming candle cannot confirm swing, BOS, CHOCH, or OB displacement', () => {
    const candles = buildBullishBosCandles().slice(0, 9); // idx 8 is the breakout bar
    const swingsClosed = detectFractalSwings(candles, 2, { atr: 0.0008, hasFormingCandle: true });
    // Bar 6 low would need bar 8 as right wing -> excluded when bar 8 is forming
    assert.ok(
      swingsClosed.swingLows.every(s => (s.confirmedAtIndex ?? s.index) < candles.length - 1),
      'No swing may use the forming candle as its confirmation wing'
    );
    const analysis = analyzeBosAndChoch(candles, swingsClosed.swingHighs, swingsClosed.swingLows, {
      atr: 0.0008,
      hasFormingCandle: true
    });
    assert.equal(analysis.BOS.filter(b => b.candleIndex === 8).length, 0, 'Forming candle must not trigger BOS');

    // OB displacement check must ignore forming final candle
    const obCandles = buildValidDemandObCandles().slice(0, 6); // idx 5 is the ONLY displacement bar
    const disp = evaluateStructuralDisplacement(obCandles, 4, 1.1012, 1.1000, 1.0998, 'BUY', {
      atr: 0.0009,
      buffer: 0.0002,
      hasFormingCandle: true
    });
    assert.equal(disp.valid, false, 'Forming candle must not validate OB displacement');
  });

  // 7. Swing identification filters noise ticks & is deterministic
  await runTest('7. Swing detection filters tiny flat noise ticks and is deterministic', () => {
    const candles = [
      makeCandle(0, 1.1000, 1.10005, 1.09995, 1.1000),
      makeCandle(1, 1.1000, 1.10008, 1.09996, 1.10002),
      makeCandle(2, 1.10002, 1.10010, 1.09997, 1.10001), // tiny micro-tick relative to ATR=0.0020
      makeCandle(3, 1.10001, 1.10006, 1.09995, 1.1000),
      makeCandle(4, 1.1000, 1.10005, 1.09994, 1.09999),
      makeCandle(5, 1.1000, 1.1015, 1.0998, 1.1014),
      makeCandle(6, 1.1014, 1.1030, 1.1012, 1.1028),
      makeCandle(7, 1.1028, 1.1045, 1.1025, 1.1032), // genuine swing high 1.1045
      makeCandle(8, 1.1032, 1.1033, 1.1016, 1.1018),
      makeCandle(9, 1.1018, 1.1020, 1.1005, 1.1007)
    ];
    const run1 = detectFractalSwings(candles, 2, { atr: 0.0020, minProminenceAtr: 0.15 });
    const run2 = detectFractalSwings(candles, 2, { atr: 0.0020, minProminenceAtr: 0.15 });
    assert.deepEqual(run1, run2, 'Swing detection must be deterministic');
    assert.ok(!run1.swingHighs.some(s => s.index === 2), 'Tiny noise tick at idx 2 must be filtered out');
    assert.ok(run1.swingHighs.some(s => s.index === 7 && Math.abs(s.price - 1.1045) < 1e-6), 'Genuine swing high at idx 7 must be kept');
    const sh7 = run1.swingHighs.find(s => s.index === 7)!;
    assert.equal(sh7.confirmedAtIndex, 9);
    assert.ok((sh7.prominenceAtr ?? 0) >= 0.15);
  });

  // 8. Order-block origin validation
  await runTest('8. OB origin accepts opposing/base candles and rejects unrelated strong trend candles', () => {
    const candles = [
      makeCandle(0, 1.1000, 1.1002, 1.0998, 1.1001),
      makeCandle(1, 1.1001, 1.1008, 1.1000, 1.1007),
      makeCandle(2, 1.1007, 1.1018, 1.1006, 1.1016),
      makeCandle(3, 1.1016, 1.1030, 1.1012, 1.1029), // strong bullish candle with small wick -> NOT valid BUY OB origin
      makeCandle(4, 1.1029, 1.1031, 1.1018, 1.1020), // bearish candle -> valid BUY OB origin
      makeCandle(5, 1.1020, 1.1042, 1.1019, 1.1040)
    ];
    const strongBullEval = evaluateOrderBlockOrigin(candles, 3, 'BUY', { atr: 0.0009 });
    assert.equal(strongBullEval.valid, false, 'Strong bullish trend candle must be rejected as BUY OB origin');
    assert.equal(strongBullEval.originType, 'REJECTED');

    const oppEval = evaluateOrderBlockOrigin(candles, 4, 'BUY', { atr: 0.0009 });
    assert.equal(oppEval.valid, true, 'Bearish opposing candle must qualify as BUY OB origin');
    assert.equal(oppEval.originType, 'OPPOSING_CANDLE');
  });

  // 9. Exact full-candle boundaries preserved
  await runTest('9. FULL_CANDLE mode preserves exact origin candle high and low bounds', () => {
    const candles = buildValidDemandObCandles();
    const obs = detectOrderBlocks(candles, {
      pair: 'EURUSD',
      zoneBoundaryMode: 'FULL_CANDLE',
      hasFormingCandle: false
    });
    const ob4 = obs.find(o => o.candleIndex === 4 && o.direction === 'BUY');
    assert.ok(ob4, 'Expected bullish OB at origin candle index 4');
    assert.equal(ob4!.high, candles[4].high, 'FULL_CANDLE high must match origin candle high exactly');
    assert.equal(ob4!.low, candles[4].low, 'FULL_CANDLE low must match origin candle low exactly');
  });

  // 10. Weak displacement is rejected (no arbitrary i+1 fallback)
  await runTest('10. Weak displacement is rejected with no arbitrary i+1 fallback', () => {
    const candles = [
      makeCandle(0, 1.1015, 1.1018, 1.1010, 1.1012),
      makeCandle(1, 1.1012, 1.1014, 1.1004, 1.1006), // OB candidate [1.1004 - 1.1014]
      makeCandle(2, 1.1006, 1.1022, 1.1005, 1.1010), // tall upper wick, weak bodyRatio (~0.23), poor closePos
      makeCandle(3, 1.1010, 1.1024, 1.1009, 1.1012), // weak bodyRatio (~0.13), poor closePos
      makeCandle(4, 1.1012, 1.1025, 1.1011, 1.1013), // drift without decisive body displacement
      makeCandle(5, 1.1013, 1.1026, 1.1012, 1.1014)
    ];
    const disp = evaluateStructuralDisplacement(candles, 1, 1.1014, 1.1004, 1.1002, 'BUY', {
      atr: 0.0010,
      buffer: 0.0002,
      hasFormingCandle: false
    });
    assert.equal(disp.valid, false, 'Weak wick-heavy drift must NOT qualify via i+1 fallback');
    assert.equal(disp.displacementIdx, -1);
    assert.ok(disp.rejectionReason && disp.rejectionReason.length > 0);
  });

  // 11. Valid displacement produces objective OHLC metrics
  await runTest('11. Valid displacement records objective OHLC metrics', () => {
    const candles = buildValidDemandObCandles();
    const disp = evaluateStructuralDisplacement(candles, 4, 1.1012, 1.1000, 1.0998, 'BUY', {
      atr: 0.0009,
      buffer: 0.0002,
      hasFormingCandle: false
    });
    assert.equal(disp.valid, true);
    assert.equal(disp.displacementIdx, 5);
    assert.ok(disp.bodyToRangeRatio >= 0.45);
    assert.ok(disp.closePositionPct >= 60);
    assert.ok(disp.displacementAtrRatio >= 0.95);
    assert.ok(disp.directionalConsistency >= 0.5);
    assert.ok(disp.consecutiveDirectionalBars >= 1);
  });

  // 12. Repeated scans do not duplicate BOS/CHOCH events
  await runTest('12. Repeated scans produce unique, identical BOS/CHOCH eventKeys', () => {
    const candles = buildBearishTrendBullishChochCandles();
    const ms1 = extractMarketStructure(candles, undefined, { pair: 'EURUSD', timeframe: 'M5', hasFormingCandle: false });
    const ms2 = extractMarketStructure(candles, undefined, { pair: 'EURUSD', timeframe: 'M5', hasFormingCandle: false });

    const bosKeys1 = ms1.BOS.map(b => b.eventKey);
    const bosKeys2 = ms2.BOS.map(b => b.eventKey);
    const chochKeys1 = ms1.CHOCH.map(c => c.eventKey);
    const chochKeys2 = ms2.CHOCH.map(c => c.eventKey);

    assert.equal(new Set(bosKeys1).size, bosKeys1.length, 'BOS eventKeys must be unique');
    assert.equal(new Set(chochKeys1).size, chochKeys1.length, 'CHOCH eventKeys must be unique');
    assert.deepEqual(bosKeys1, bosKeys2);
    assert.deepEqual(chochKeys1, chochKeys2);
  });

  // 13. Nearby distinct zones remain separate
  await runTest('13. Nearby distinct demand zones remain separate and are never merged', () => {
    const candles = [
      makeCandle(0, 1.1040, 1.1044, 1.1035, 1.1036),
      makeCandle(1, 1.1036, 1.1038, 1.1028, 1.1030), // OB1 bearish candle [1.1028 - 1.1038]
      makeCandle(2, 1.1030, 1.1052, 1.1029, 1.1050), // strong displacement up
      makeCandle(3, 1.1050, 1.1054, 1.1046, 1.1047), // pullback
      makeCandle(4, 1.1047, 1.1050, 1.1042, 1.1043), // OB2 bearish candle [1.1042 - 1.1050]
      makeCandle(5, 1.1043, 1.1066, 1.1042, 1.1064), // strong displacement up
      makeCandle(6, 1.1064, 1.1074, 1.1062, 1.1072),
      makeCandle(7, 1.1072, 1.1076, 1.1068, 1.1070)
    ];
    const ms = extractMarketStructure(candles, undefined, { pair: 'EURUSD', timeframe: 'M5', hasFormingCandle: false });
    const discovery = identifySupplyAndDemandZones(candles, ms, null, 1.1070, [], {
      zoneBoundaryMode: 'FULL_CANDLE',
      includeIneligible: true,
      hasFormingCandle: false
    });
    const buyObs = discovery.demandZones.filter(z => z.type === 'BULLISH_ORDER_BLOCK');
    assert.ok(buyObs.length >= 2, `Expected >= 2 distinct bullish OBs, got ${buyObs.length}`);
    const uniqueKeys = new Set(buyObs.map(z => z.zoneKey));
    assert.equal(uniqueKeys.size, buyObs.length, 'Each distinct nearby zone must preserve a unique zoneKey');
  });

  // 14. Gemini cannot invent a zone
  await runTest('14. Gemini cannot invent a zone when deterministic discovery returns null', async () => {
    resetGeminiZoneValidationState();
    let called = false;
    const res = await validateZoneWithGemini(null, {
      enabled: true,
      executionMode: 'HYBRID',
      caller: async () => {
        called = true;
        return JSON.stringify({ valid: true, qualityAssessment: 'STRONG', confidenceDelta: 5, reasoning: 'invented', redFlags: [] });
      }
    });
    assert.equal(called, false, 'Gemini caller must never run when zone is null');
    assert.equal(res.attempted, false);
    assert.ok(res.skippedReason?.includes('cannot invent'));
  });

  // 15. Gemini cannot modify zone boundaries or trade qualification
  await runTest('15. Gemini cannot modify zone high/low/invalidationLevel or tradeQualified', async () => {
    resetGeminiZoneValidationState();
    const baseZone: MarkedZone = {
      id: 'z-1',
      zoneKey: 'EURUSD|M5|BUY|BULLISH_ORDER_BLOCK|2026-01-01T00:20:00.000Z',
      symbol: 'EURUSD',
      type: 'BULLISH_ORDER_BLOCK',
      direction: 'BUY',
      high: 1.1012,
      low: 1.1000,
      invalidationLevel: 1.0998,
      strength: 70,
      createdAt: '2026-01-01T00:20:00.000Z',
      originCandleTime: '2026-01-01T00:20:00.000Z',
      tapCount: 0,
      status: 'WAITING_FOR_TAP',
      mitigationStatus: 'FRESH',
      mitigationPct: 0,
      tradeQualified: false,
      tradeQualityScore: 68, // below 75% threshold
      tradeBlockReason: 'Score 68% below 75% gate',
      reasoning: 'Deterministic demand zone'
    };

    const res = await validateZoneWithGemini(baseZone, {
      enabled: true,
      executionMode: 'HYBRID',
      caller: async () =>
        JSON.stringify({
          valid: true,
          qualityAssessment: 'STRONG',
          confidenceDelta: 50, // must be clamped to +5
          high: 9.9999, // adversarial altered boundary
          low: 0.0001, // adversarial altered boundary
          invalidationLevel: 0.00001,
          tradeQualified: true,
          reasoning: 'Clean zone',
          redFlags: []
        })
    });

    assert.equal(res.confidenceDelta, 5, 'confidenceDelta must be clamped to +5');
    const updated = applyGeminiValidationNonDestructively(baseZone, res);
    assert.equal(updated.high, 1.1012);
    assert.equal(updated.low, 1.1000);
    assert.equal(updated.invalidationLevel, 1.0998);
    assert.equal(updated.tradeQualified, false, 'Gemini must never bypass tradeQualified=false');
    assert.equal(updated.tradeQualityScore, 68, 'Gemini must never alter deterministic tradeQualityScore');
    assert.equal(updated.geminiValidation?.qualityAssessment, 'STRONG');
  });

  // 16. Gemini cannot override terminal states
  await runTest('16. Gemini skips and never overrides terminal/mitigated/expired zones', async () => {
    resetGeminiZoneValidationState();
    let called = false;
    const terminalZone: MarkedZone = {
      id: 'z-term',
      zoneKey: 'EURUSD|M5|SELL|BEARISH_ORDER_BLOCK|2026-01-01T00:00:00.000Z',
      symbol: 'EURUSD',
      type: 'BEARISH_ORDER_BLOCK',
      direction: 'SELL',
      high: 1.06863,
      low: 1.06847,
      invalidationLevel: 1.06880,
      strength: 60,
      createdAt: '2026-01-01T00:00:00.000Z',
      tapCount: 3,
      status: 'FULLY_MITIGATED',
      mitigationStatus: 'FULLY_MITIGATED',
      mitigationPct: 100,
      isMitigated: true,
      isTerminal: true,
      terminalAt: '2026-01-01T01:00:00.000Z',
      terminalReason: 'Fully mitigated',
      reasoning: 'Terminal zone'
    };

    const res = await validateZoneWithGemini(terminalZone, {
      enabled: true,
      executionMode: 'HYBRID',
      caller: async () => {
        called = true;
        return JSON.stringify({ valid: true, qualityAssessment: 'STRONG', confidenceDelta: 5, reasoning: 'resurrect', redFlags: [] });
      }
    });
    assert.equal(called, false, 'Gemini must not be called on terminal zones');
    const updated = applyGeminiValidationNonDestructively(terminalZone, res);
    assert.equal(updated.status, 'FULLY_MITIGATED');
    assert.equal(updated.isTerminal, true);
    assert.equal(updated.isMitigated, true);
  });

  // 17. Gemini timeout and quota exhaustion fail safely
  await runTest('17. Gemini timeout and quota exhaustion fail safely without breaking discovery', async () => {
    resetGeminiZoneValidationState();
    const zone: MarkedZone = {
      id: 'z-safe',
      zoneKey: 'EURUSD|M5|BUY|BULLISH_ORDER_BLOCK|2026-01-01T00:30:00.000Z',
      symbol: 'EURUSD',
      type: 'BULLISH_ORDER_BLOCK',
      direction: 'BUY',
      high: 1.1012,
      low: 1.1000,
      invalidationLevel: 1.0998,
      strength: 80,
      createdAt: '2026-01-01T00:30:00.000Z',
      tapCount: 0,
      status: 'WAITING_FOR_TAP',
      mitigationStatus: 'FRESH',
      reasoning: 'Fresh zone'
    };

    const timeoutRes = await validateZoneWithGemini(zone, {
      enabled: true,
      executionMode: 'HYBRID',
      timeoutMs: 250,
      maxCallsPerMinute: 1,
      caller: async () => {
        await new Promise(resolve => setTimeout(resolve, 600));
        return JSON.stringify({ valid: true, qualityAssessment: 'STRONG', confidenceDelta: 5, reasoning: 'late', redFlags: [] });
      }
    });
    assert.equal(timeoutRes.qualityAssessment, 'UNAVAILABLE');
    assert.equal(timeoutRes.valid, true, 'Timeout must fail safely without invalidating deterministic zone');
    assert.ok(timeoutRes.error?.includes('timed out'));

    const quotaRes = await validateZoneWithGemini({ ...zone, zoneKey: 'z-quota-2' }, {
      enabled: true,
      executionMode: 'HYBRID',
      maxCallsPerMinute: 1,
      caller: async () => JSON.stringify({ valid: true, qualityAssessment: 'STRONG', confidenceDelta: 5, reasoning: 'ok', redFlags: [] })
    });
    assert.equal(quotaRes.attempted, false);
    assert.equal(quotaRes.qualityAssessment, 'UNAVAILABLE');
    assert.ok(quotaRes.skippedReason?.includes('quota'));
  });

  // 18. Gemini cache deduplicates identical (zoneKey, evidenceHash)
  await runTest('18. Gemini cache deduplicates identical (zoneKey, evidenceHash) requests', async () => {
    resetGeminiZoneValidationState();
    let callCount = 0;
    const zone: MarkedZone = {
      id: 'z-cache',
      zoneKey: 'EURUSD|M5|BUY|BULLISH_ORDER_BLOCK|2026-01-01T00:40:00.000Z',
      symbol: 'EURUSD',
      type: 'BULLISH_ORDER_BLOCK',
      direction: 'BUY',
      high: 1.1012,
      low: 1.1000,
      invalidationLevel: 1.0998,
      strength: 82,
      createdAt: '2026-01-01T00:40:00.000Z',
      tapCount: 0,
      status: 'WAITING_FOR_TAP',
      mitigationStatus: 'FRESH',
      reasoning: 'Cacheable zone'
    };
    const caller = async () => {
      callCount++;
      return JSON.stringify({ valid: true, qualityAssessment: 'STRONG', confidenceDelta: 3, reasoning: 'Confirmed', redFlags: [] });
    };

    const first = await validateZoneWithGemini(zone, { enabled: true, executionMode: 'HYBRID', caller });
    const second = await validateZoneWithGemini(zone, { enabled: true, executionMode: 'HYBRID', caller });

    assert.equal(callCount, 1, 'Second identical validation must hit cache');
    assert.equal(first.usedCache, false);
    assert.equal(second.usedCache, true);
    assert.equal(first.evidenceHash, second.evidenceHash);
  });

  // 19. Deterministic consistency across repeated scan calls
  await runTest('19. Consistent structure and zone keys across repeated scan-path invocations', () => {
    const candles = buildValidDemandObCandles();
    const opts = { pair: 'EURUSD', timeframe: 'M5', zoneBoundaryMode: 'FULL_CANDLE' as const, hasFormingCandle: false };
    const msA = extractMarketStructure(candles, undefined, opts);
    const msB = extractMarketStructure(candles, undefined, opts);
    const discA = identifySupplyAndDemandZones(candles, msA, null, 1.1036, [], {
      zoneBoundaryMode: 'FULL_CANDLE',
      includeIneligible: true,
      hasFormingCandle: false
    });
    const discB = identifySupplyAndDemandZones(candles, msB, null, 1.1036, [], {
      zoneBoundaryMode: 'FULL_CANDLE',
      includeIneligible: true,
      hasFormingCandle: false
    });

    assert.deepEqual(
      discA.allZones.map(z => ({ zoneKey: z.zoneKey, high: z.high, low: z.low, status: z.status })),
      discB.allZones.map(z => ({ zoneKey: z.zoneKey, high: z.high, low: z.low, status: z.status })),
      'Repeated scan-path executions must return identical deterministic zones'
    );
  });

  const passed = results.filter(r => r.passed).length;
  const failed = results.filter(r => !r.passed).length;
  console.log(`\nStage 3 Zone Intelligence Suite: ${passed}/${results.length} PASSED, ${failed} FAILED`);
  if (failed > 0) {
    process.exit(1);
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
