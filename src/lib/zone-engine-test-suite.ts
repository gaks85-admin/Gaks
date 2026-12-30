import {
  identifyMarkedZone,
  identifyCandidateZones,
  evaluateZoneState,
  computeZoneMitigation,
  buildDeterministicZoneKey,
  generateZoneId,
  normalizeCandleTimestamp,
  getMaxWaitingBarsAfterTap,
  ZONE_LIFECYCLE_DEFAULTS,
  MarkedZone
} from './zone-engine.js';
import { Candle } from './strategy-engine.js';
import { MarketStructure } from './market-structure-engine.js';
import { computeFvgFillPercentage } from './strategy-modules/fair-value-gap.js';

function makeIso(baseMs: number, barOffset: number, stepMinutes: number = 5): string {
  return new Date(baseMs + barOffset * stepMinutes * 60_000).toISOString();
}

function makeEmptyStructure(candles: Candle[], overrides?: Partial<MarketStructure>): MarketStructure {
  return {
    trend: 'BULLISH',
    swingHighs: [],
    swingLows: [],
    supportZones: [],
    resistanceZones: [],
    fairValueGaps: [],
    BOS: [],
    CHOCH: [],
    liquiditySweeps: [],
    candlePatterns: [],
    volumeInformation: { averageVolume: 1000, latestVolume: 1000, volumeSpike: false },
    volatilityInformation: { atr: 0.0008, volatilityLevel: 'NORMAL' },
    latestCandles: candles.slice(-20),
    pair: 'EURUSD',
    timeframe: 'M5',
    ...overrides
  };
}

export function runZoneEngineTestSuite(): { passed: boolean; results: { name: string; success: boolean; error?: string }[] } {
  const results: { name: string; success: boolean; error?: string }[] = [];

  function assert(condition: boolean, message: string) {
    if (!condition) {
      throw new Error(`Assertion failed: ${message}`);
    }
  }

  function test(name: string, fn: () => void) {
    try {
      fn();
      results.push({ name, success: true });
    } catch (err: any) {
      results.push({ name, success: false, error: err?.message || String(err) });
    }
  }

  const BASE_MS = Date.parse('2026-12-29T08:00:00.000Z');

  // Helper: deterministic bullish candles with a clean Bullish OB at index 1 followed by displacement
  function buildFreshBullishObCandles(): Candle[] {
    return [
      { timestamp: makeIso(BASE_MS, 0), open: 1.1010, high: 1.1016, low: 1.1004, close: 1.1008, volume: 100 },
      { timestamp: makeIso(BASE_MS, 1), open: 1.1008, high: 1.1012, low: 1.1000, close: 1.1001, volume: 180 }, // Bearish origin candle [1.1000 - 1.1012]
      { timestamp: makeIso(BASE_MS, 2), open: 1.1001, high: 1.1024, low: 1.1001, close: 1.1022, volume: 500 }, // Strong bullish displacement
      { timestamp: makeIso(BASE_MS, 3), open: 1.1022, high: 1.1030, low: 1.1020, close: 1.1028, volume: 320 },
      { timestamp: makeIso(BASE_MS, 4), open: 1.1028, high: 1.1032, low: 1.1024, close: 1.1029, volume: 210 }
    ];
  }

  // Helper: deterministic bearish candles with a clean Bearish OB at index 1 followed by displacement
  function buildFreshBearishObCandles(): Candle[] {
    return [
      { timestamp: makeIso(BASE_MS, 0), open: 1.2010, high: 1.2020, low: 1.2005, close: 1.2015, volume: 100 },
      { timestamp: makeIso(BASE_MS, 1), open: 1.2015, high: 1.2050, low: 1.2010, close: 1.2045, volume: 180 }, // Bullish origin candle [1.2010 - 1.2050]
      { timestamp: makeIso(BASE_MS, 2), open: 1.2045, high: 1.2047, low: 1.1960, close: 1.1965, volume: 500 }, // Strong bearish displacement (>0.9x OB height)
      { timestamp: makeIso(BASE_MS, 3), open: 1.1965, high: 1.1976, low: 1.1955, close: 1.1958, volume: 250 },
      { timestamp: makeIso(BASE_MS, 4), open: 1.1958, high: 1.1965, low: 1.1950, close: 1.1952, volume: 200 }
    ];
  }

  // =========================================================================
  // 1. Fresh Bullish Order Block Identification
  // =========================================================================
  test('1. Fresh bullish OB identified accurately as FRESH and unmitigated', () => {
    const candles = buildFreshBullishObCandles();
    const structure = makeEmptyStructure(candles, {
      trend: 'BULLISH',
      swingLows: [{ index: 1, price: 1.1000, timestamp: candles[1].timestamp, isBroken: false }],
      BOS: [{ type: 'BULLISH_BOS', price: 1.1016, candleIndex: 2 }],
      volatilityInformation: { atr: 0.0008, volatilityLevel: 'NORMAL' }
    });

    const candidates = identifyCandidateZones(candles, structure, null, 1.1029);
    const bullOb = candidates.find(z => z.type === 'BULLISH_ORDER_BLOCK' && z.direction === 'BUY');
    assert(Boolean(bullOb), 'Expected a BULLISH_ORDER_BLOCK candidate');
    assert(bullOb!.isFresh === true, 'Bullish OB must be marked isFresh=true');
    assert(bullOb!.mitigationStatus === 'FRESH', `Expected mitigationStatus FRESH, got ${bullOb!.mitigationStatus}`);
    assert(bullOb!.mitigationPct === 0, `Expected mitigationPct 0, got ${bullOb!.mitigationPct}`);
    assert(bullOb!.tapCount === 0, `Expected tapCount 0, got ${bullOb!.tapCount}`);
    assert(bullOb!.firstTapTime === null || bullOb!.firstTapTime === undefined, 'Untouched OB must not have firstTapTime');
    assert(bullOb!.originCandleTime === normalizeCandleTimestamp(candles[1].timestamp), 'originCandleTime must match actual origin bar timestamp');
    assert(bullOb!.invalidationLevel < bullOb!.low, 'BUY invalidation must sit below zone low');
  });

  // =========================================================================
  // 2. Fresh Bearish Order Block Identification
  // =========================================================================
  test('2. Fresh bearish OB identified accurately with exact origin candle bounds', () => {
    const candles = buildFreshBearishObCandles();
    const structure = makeEmptyStructure(candles, {
      trend: 'BEARISH',
      swingHighs: [{ index: 1, price: 1.2050, timestamp: candles[1].timestamp, isBroken: false }],
      BOS: [{ type: 'BEARISH_BOS', price: 1.2005, candleIndex: 2 }],
      volatilityInformation: { atr: 0.0012, volatilityLevel: 'NORMAL' }
    });

    const candidates = identifyCandidateZones(candles, structure, null, 1.1952);
    const bearOb = candidates.find(z => z.type === 'BEARISH_ORDER_BLOCK' && z.direction === 'SELL');
    assert(Boolean(bearOb), 'Expected a BEARISH_ORDER_BLOCK candidate');
    assert(bearOb!.high >= 1.2045 && bearOb!.high <= 1.2051, `Expected origin high near 1.2050, got ${bearOb!.high}`);
    assert(bearOb!.isFresh === true, 'Bearish OB must be marked isFresh=true');
    assert(bearOb!.mitigationStatus === 'FRESH', `Expected mitigationStatus FRESH, got ${bearOb!.mitigationStatus}`);
    assert(bearOb!.invalidationLevel > bearOb!.high, 'SELL invalidation must sit above zone high');
    assert(bearOb!.originCandleTime === normalizeCandleTimestamp(candles[1].timestamp), 'originCandleTime must match actual origin bar timestamp');
  });

  // =========================================================================
  // 3. First Wick Touch Records Exact Closed Candle Timestamp
  // =========================================================================
  test('3. First wick touch records exact closed candle timestamp (not scan time)', () => {
    const originTime = makeIso(BASE_MS, 0);
    const dispTime = makeIso(BASE_MS, 1);
    const untouchedBar = makeIso(BASE_MS, 2);
    const tapBarTime = makeIso(BASE_MS, 3);
    const laterBarTime = makeIso(BASE_MS, 4);

    const zone: MarkedZone = {
      id: generateZoneId('EURUSD', 'BULLISH_ORDER_BLOCK', 'BUY', 'M5', originTime),
      zoneKey: buildDeterministicZoneKey('EURUSD', 'M5', 'BUY', 'BULLISH_ORDER_BLOCK', originTime),
      symbol: 'EURUSD',
      timeframe: 'M5',
      type: 'BULLISH_ORDER_BLOCK',
      direction: 'BUY',
      high: 1.0980,
      low: 1.0950,
      invalidationLevel: 1.0935,
      strength: 85,
      createdAt: originTime,
      originCandleTime: originTime,
      createdCandleTime: originTime,
      displacementCandleTime: dispTime,
      tapCount: 0,
      status: 'WAITING_FOR_TAP',
      mitigationStatus: 'FRESH',
      isFresh: true,
      reasoning: 'Test Bullish OB'
    };

    const candles: Candle[] = [
      { timestamp: originTime, open: 1.0980, high: 1.0980, low: 1.0950, close: 1.0955 },
      { timestamp: dispTime, open: 1.0955, high: 1.1000, low: 1.0955, close: 1.0998 },
      { timestamp: untouchedBar, open: 1.0998, high: 1.1005, low: 1.0990, close: 1.1000 }, // Above zone
      { timestamp: tapBarTime, open: 1.1000, high: 1.1002, low: 1.0975, close: 1.0995 }, // First wick touch (16.7% penetration)
      { timestamp: laterBarTime, open: 1.0995, high: 1.0999, low: 1.0988, close: 1.0992 } // Does not touch
    ];

    const result = evaluateZoneState(zone, candles[candles.length - 1], 1.0992, 0.0008, candles, undefined, {
      pair: 'EURUSD',
      timeframe: 'M5'
    });
    assert(result.updatedZone.firstTapTime === tapBarTime, `Expected firstTapTime ${tapBarTime}, got ${result.updatedZone.firstTapTime}`);
    assert(result.updatedZone.tappedAt === tapBarTime, `tappedAt must match firstTapTime (${tapBarTime}), got ${result.updatedZone.tappedAt}`);
    assert(result.updatedZone.lastTapTime === tapBarTime, `Expected lastTapTime ${tapBarTime}, got ${result.updatedZone.lastTapTime}`);
    assert(result.updatedZone.tapCount === 1, `Expected tapCount 1, got ${result.updatedZone.tapCount}`);
    assert(result.updatedZone.isFresh === false, 'Touched zone must not remain isFresh=true');
    assert(result.updatedZone.mitigationStatus === 'TOUCHED_MINIMAL', `Expected TOUCHED_MINIMAL, got ${result.updatedZone.mitigationStatus}`);
  });

  // =========================================================================
  // 4. Partial Mitigation Detection
  // =========================================================================
  test('4. Partial mitigation detected accurately via wick/body penetration', () => {
    const originTime = makeIso(BASE_MS, 0);
    const dispTime = makeIso(BASE_MS, 1);
    const partialBarTime = makeIso(BASE_MS, 2);

    const zone: MarkedZone = {
      id: generateZoneId('EURUSD', 'BULLISH_ORDER_BLOCK', 'BUY', 'M5', originTime),
      zoneKey: buildDeterministicZoneKey('EURUSD', 'M5', 'BUY', 'BULLISH_ORDER_BLOCK', originTime),
      symbol: 'EURUSD',
      timeframe: 'M5',
      type: 'BULLISH_ORDER_BLOCK',
      direction: 'BUY',
      high: 1.1000,
      low: 1.0980, // 20 pip zone
      invalidationLevel: 1.0970,
      strength: 85,
      createdAt: originTime,
      originCandleTime: originTime,
      displacementCandleTime: dispTime,
      tapCount: 0,
      status: 'WAITING_FOR_TAP',
      mitigationStatus: 'FRESH',
      isFresh: true,
      reasoning: 'Partial OB'
    };

    const candles: Candle[] = [
      { timestamp: originTime, open: 1.1000, high: 1.1000, low: 1.0980, close: 1.0985 },
      { timestamp: dispTime, open: 1.0985, high: 1.1018, low: 1.0985, close: 1.1016 },
      // Wick dips to 1.0990 (50% wick penetration), body low 1.0994 (30% body penetration), closes 1.0994 (above midpoint 1.0990)
      { timestamp: partialBarTime, open: 1.1010, high: 1.1012, low: 1.0990, close: 1.0994 }
    ];

    const res = evaluateZoneState(zone, candles[2], 1.0994, 0.0008, candles, undefined, { pair: 'EURUSD', timeframe: 'M5' });
    assert(res.updatedZone.mitigationStatus === 'PARTIALLY_MITIGATED', `Expected PARTIALLY_MITIGATED, got ${res.updatedZone.mitigationStatus}`);
    assert(res.status === 'PARTIALLY_MITIGATED', `Expected status PARTIALLY_MITIGATED, got ${res.status}`);
    assert(res.updatedZone.maxWickPenetrationPct === 50, `Expected maxWickPenetrationPct 50, got ${res.updatedZone.maxWickPenetrationPct}`);
    assert(res.updatedZone.maxBodyPenetrationPct === 30, `Expected maxBodyPenetrationPct 30, got ${res.updatedZone.maxBodyPenetrationPct}`);
    assert(res.updatedZone.isFresh === false, 'Partially mitigated zone must not be fresh');
    assert(res.updatedZone.isMitigated === false, 'Partially mitigated zone must not be marked fully mitigated');
  });

  // =========================================================================
  // 5. Full Mitigation Permanently Blocks Fresh Eligibility
  // =========================================================================
  test('5. Full mitigation permanently blocks fresh-zone eligibility and exits active discovery', () => {
    const originTime = makeIso(BASE_MS, 0);
    const dispTime = makeIso(BASE_MS, 1);
    const fullTapTime = makeIso(BASE_MS, 2);
    const bounceTime = makeIso(BASE_MS, 3);

    const ob: MarkedZone = {
      id: generateZoneId('EURUSD', 'BEARISH_ORDER_BLOCK', 'SELL', 'M5', originTime),
      zoneKey: buildDeterministicZoneKey('EURUSD', 'M5', 'SELL', 'BEARISH_ORDER_BLOCK', originTime),
      symbol: 'EURUSD',
      timeframe: 'M5',
      type: 'BEARISH_ORDER_BLOCK',
      direction: 'SELL',
      high: 1.1020,
      low: 1.1000,
      invalidationLevel: 1.1030,
      strength: 90,
      createdAt: originTime,
      originCandleTime: originTime,
      displacementCandleTime: dispTime,
      tapCount: 0,
      status: 'WAITING_FOR_TAP',
      mitigationStatus: 'FRESH',
      isFresh: true,
      reasoning: 'Full mitigation OB'
    };

    const candles: Candle[] = [
      { timestamp: originTime, open: 1.1002, high: 1.1020, low: 1.1000, close: 1.1018 },
      { timestamp: dispTime, open: 1.1018, high: 1.1019, low: 1.0982, close: 1.0985 },
      // Wicks through entire zone to 1.1021 (100% wick penetration) without closing above invalidation 1.1030
      { timestamp: fullTapTime, open: 1.0990, high: 1.1021, low: 1.0988, close: 1.1015 },
      { timestamp: bounceTime, open: 1.1015, high: 1.1016, low: 1.0995, close: 1.0998 }
    ];

    const evalFull = evaluateZoneState(ob, candles[3], 1.0998, 0.0008, candles, undefined, { pair: 'EURUSD', timeframe: 'M5' });
    assert(evalFull.status === 'FULLY_MITIGATED', `Expected FULLY_MITIGATED, got ${evalFull.status}`);
    assert(evalFull.isInvalidated === true, 'Fully mitigated zone must set isInvalidated=true to exit active trading');
    assert(evalFull.isTapped === false, 'Fully mitigated zone must return isTapped=false for active entry routing');
    assert(evalFull.updatedZone.isFresh === false, 'Fully mitigated zone must have isFresh=false');
    assert(evalFull.updatedZone.isMitigated === true, 'Fully mitigated zone must have isMitigated=true');

    // Re-evaluating with fresh-looking bounce candles cannot revive it
    const evalRetry = evaluateZoneState(evalFull.updatedZone, candles[3], 1.0998, 0.0008, [candles[3]], undefined, { pair: 'EURUSD', timeframe: 'M5' });
    assert(evalRetry.status === 'FULLY_MITIGATED', `Terminal FULLY_MITIGATED must be immutable, got ${evalRetry.status}`);
    assert(evalRetry.updatedZone.isFresh === false, 'Terminal FULLY_MITIGATED must never revert to isFresh=true');

    // Discovery must exclude fully mitigated OB from active candidates
    const structure = makeEmptyStructure(candles, {
      trend: 'BEARISH',
      swingHighs: [{ index: 0, price: 1.1020, timestamp: originTime, isBroken: false }],
      BOS: [{ type: 'BEARISH_BOS', price: 1.0990, candleIndex: 1 }]
    });
    const candidates = identifyCandidateZones(candles, structure, null, 1.0998);
    const leaked = candidates.find(z => z.high === 1.1020 && z.low === 1.1000 && z.direction === 'SELL');
    assert(!leaked, 'Fully mitigated OB must be excluded from identifyCandidateZones');
  });

  // =========================================================================
  // 6. Close Beyond Invalidation Boundary Invalidates Zone (BUY & SELL)
  // =========================================================================
  test('6. Close beyond invalidation boundary invalidates BUY and SELL zones', () => {
    const buyZone: MarkedZone = {
      id: 'test_zone_buy',
      type: 'BULLISH_ORDER_BLOCK',
      direction: 'BUY',
      high: 1.0980,
      low: 1.0950,
      invalidationLevel: 1.0930,
      strength: 90,
      createdAt: makeIso(BASE_MS, 0),
      originCandleTime: makeIso(BASE_MS, 0),
      tapCount: 0,
      status: 'WAITING_FOR_TAP',
      reasoning: 'Test Bullish OB'
    };
    const buyBreak: Candle = { timestamp: makeIso(BASE_MS, 2), open: 1.0960, high: 1.0965, low: 1.0910, close: 1.0920 };
    const buyRes = evaluateZoneState(buyZone, buyBreak, 1.0920);
    assert(buyRes.status === 'INVALIDATED', `BUY status must be INVALIDATED, got ${buyRes.status}`);
    assert(buyRes.isInvalidated === true, 'BUY isInvalidated must be true');
    assert(!buyRes.isTapped, 'isTapped must be false when invalidated');
    assert(buyRes.updatedZone.closedBeyondInvalidation === true, 'closedBeyondInvalidation must be true');
    assert(buyRes.updatedZone.tapCount === 1, 'Historical tapCount should still record the touch candle');

    const sellZone: MarkedZone = {
      id: 'test_zone_sell',
      type: 'BEARISH_FVG',
      direction: 'SELL',
      high: 1.3050,
      low: 1.3020,
      invalidationLevel: 1.3070,
      strength: 88,
      createdAt: makeIso(BASE_MS, 0),
      originCandleTime: makeIso(BASE_MS, 0),
      tapCount: 0,
      status: 'WAITING_FOR_TAP',
      reasoning: 'Test Bearish FVG'
    };
    const sellBreak: Candle = { timestamp: makeIso(BASE_MS, 2), open: 1.3040, high: 1.3090, low: 1.3030, close: 1.3085 };
    const sellRes = evaluateZoneState(sellZone, sellBreak, 1.3085);
    assert(sellRes.status === 'INVALIDATED', `SELL status must be INVALIDATED, got ${sellRes.status}`);
    assert(sellRes.isInvalidated === true, 'SELL isInvalidated must be true');
    assert(!sellRes.isTapped, 'isTapped must be false when invalidated');
  });

  // =========================================================================
  // 7. Tapped Zone Cannot Return to FRESH
  // =========================================================================
  test('7. Tapped zone cannot revert to FRESH even when tap bar scrolls out of history', () => {
    const originTime = makeIso(BASE_MS, 0);
    const tapTime = makeIso(BASE_MS, 2);
    const laterTime = makeIso(BASE_MS, 3);

    const tappedZone: MarkedZone = {
      id: generateZoneId('EURUSD', 'BULLISH_ORDER_BLOCK', 'BUY', 'M5', originTime),
      zoneKey: buildDeterministicZoneKey('EURUSD', 'M5', 'BUY', 'BULLISH_ORDER_BLOCK', originTime),
      symbol: 'EURUSD',
      timeframe: 'M5',
      type: 'BULLISH_ORDER_BLOCK',
      direction: 'BUY',
      high: 1.1000,
      low: 1.0985,
      invalidationLevel: 1.0970,
      strength: 85,
      createdAt: originTime,
      originCandleTime: originTime,
      firstTapTime: tapTime,
      lastTapTime: tapTime,
      tappedAt: tapTime,
      tapCount: 1,
      mitigationStatus: 'TOUCHED_MINIMAL',
      mitigationPct: 20,
      maxWickPenetrationPct: 20,
      maxBodyPenetrationPct: 5,
      status: 'ZONE_TAPPED',
      isFresh: false,
      reasoning: 'Already tapped zone'
    };

    const onlyLaterCandle: Candle = { timestamp: laterTime, open: 1.1012, high: 1.1016, low: 1.1008, close: 1.1014 };
    const res = evaluateZoneState(tappedZone, onlyLaterCandle, 1.1014, 0.0008, [onlyLaterCandle], undefined, {
      pair: 'EURUSD',
      timeframe: 'M5'
    });
    assert(res.status !== 'WAITING_FOR_TAP', `Tapped zone must not revert to WAITING_FOR_TAP, got ${res.status}`);
    assert(res.updatedZone.isFresh === false, 'Tapped zone must never revert to isFresh=true');
    assert(res.updatedZone.mitigationStatus !== 'FRESH', `mitigationStatus must not revert to FRESH, got ${res.updatedZone.mitigationStatus}`);
    assert(res.updatedZone.firstTapTime === tapTime, 'Original firstTapTime must be preserved');
    assert(res.updatedZone.tapCount === 1, 'Persisted tapCount must not shrink to 0');
  });

  // =========================================================================
  // 8. Departure > max(3*ATR, 30 pips) Expires ALL Active States
  // =========================================================================
  test('8. Departure exceeding max(3x ATR, 30 pips) expires WAITING, TAPPED, AWAITING_REJECTION, and CONFIRMED zones', () => {
    const statuses: Array<MarkedZone['status']> = ['WAITING_FOR_TAP', 'ZONE_TAPPED', 'AWAITING_REJECTION', 'CONFIRMED'];
    const originTime = makeIso(BASE_MS, 0);
    const farCandle: Candle = { timestamp: makeIso(BASE_MS, 3), open: 1.3585, high: 1.3595, low: 1.3575, close: 1.3590 };

    for (const status of statuses) {
      const z: MarkedZone = {
        id: `exp_${status}`,
        symbol: 'GBPUSD',
        timeframe: 'M5',
        type: 'BULLISH_ORDER_BLOCK',
        direction: 'BUY',
        high: 1.3517,
        low: 1.3510,
        invalidationLevel: 1.3503,
        strength: 90,
        createdAt: originTime,
        originCandleTime: originTime,
        tapCount: status === 'WAITING_FOR_TAP' ? 0 : 1,
        firstTapTime: status === 'WAITING_FOR_TAP' ? null : makeIso(BASE_MS, 1),
        status,
        reasoning: 'Departure expiry test'
      };

      const res = evaluateZoneState(z, farCandle, 1.3590, 0.0010, [farCandle], undefined, { pair: 'GBPUSD', timeframe: 'M5' });
      assert(res.status === 'EXPIRED', `Expected EXPIRED from ${status}, got ${res.status}`);
      assert(res.isInvalidated === true, `Expected isInvalidated=true from ${status}`);
      assert(res.isTapped === false, `Expected isTapped=false when expired from ${status}`);
    }
  });

  // =========================================================================
  // 9. Unconfirmed Tapped Zone Expires After Max Waiting Bars (Timeframe-Aware)
  // =========================================================================
  test('9. Unconfirmed tapped zone expires after 12 closed M5 candles (and timeframe-aware for H1=8)', () => {
    assert(getMaxWaitingBarsAfterTap('M5') === 12, 'M5 max waiting bars must be 12');
    assert(getMaxWaitingBarsAfterTap('H1') === 8, 'H1 max waiting bars must be 8');

    const originTime = makeIso(BASE_MS, 0, 5);
    const dispTime = makeIso(BASE_MS, 1, 5);
    const tapTime = makeIso(BASE_MS, 2, 5);

    const m5Zone: MarkedZone = {
      id: generateZoneId('EURUSD', 'BEARISH_ORDER_BLOCK', 'SELL', 'M5', originTime),
      zoneKey: buildDeterministicZoneKey('EURUSD', 'M5', 'SELL', 'BEARISH_ORDER_BLOCK', originTime),
      symbol: 'EURUSD',
      timeframe: 'M5',
      type: 'BEARISH_ORDER_BLOCK',
      direction: 'SELL',
      high: 1.1020,
      low: 1.1000,
      invalidationLevel: 1.1030,
      strength: 86,
      createdAt: originTime,
      originCandleTime: originTime,
      displacementCandleTime: dispTime,
      tapCount: 0,
      status: 'WAITING_FOR_TAP',
      mitigationStatus: 'FRESH',
      isFresh: true,
      reasoning: 'Wait-expiry M5 OB'
    };

    const candlesM5: Candle[] = [
      { timestamp: originTime, open: 1.1002, high: 1.1020, low: 1.1000, close: 1.1018 },
      { timestamp: dispTime, open: 1.1018, high: 1.1019, low: 1.0988, close: 1.0990 },
      // Tap candle: touches 1.1004 (20% wick) and closes slightly bullish (no immediate rejection)
      { timestamp: tapTime, open: 1.0996, high: 1.1004, low: 1.0995, close: 1.1001 }
    ];
    // Add 11 small non-rejecting drift bars hovering near 1.0990–1.0996 (below zone, within 30 pips)
    for (let i = 1; i <= 11; i++) {
      candlesM5.push({
        timestamp: makeIso(BASE_MS, 2 + i, 5),
        open: 1.0990,
        high: 1.0994,
        low: 1.0989,
        close: 1.0992
      });
    }

    const beforeExpiry = evaluateZoneState(m5Zone, candlesM5[candlesM5.length - 1], 1.0992, 0.0008, candlesM5, undefined, {
      pair: 'EURUSD',
      timeframe: 'M5'
    });
    assert(beforeExpiry.status === 'AWAITING_REJECTION', `At bar 11/12 expected AWAITING_REJECTION, got ${beforeExpiry.status}`);
    assert(!beforeExpiry.isInvalidated, 'At bar 11/12 zone should not be expired yet');

    // Add 12th closed candle after tap -> must expire!
    candlesM5.push({
      timestamp: makeIso(BASE_MS, 14, 5),
      open: 1.0992,
      high: 1.0995,
      low: 1.0990,
      close: 1.0993
    });
    const afterExpiry = evaluateZoneState(beforeExpiry.updatedZone, candlesM5[candlesM5.length - 1], 1.0993, 0.0008, candlesM5, undefined, {
      pair: 'EURUSD',
      timeframe: 'M5'
    });
    assert(afterExpiry.status === 'EXPIRED', `At bar 12/12 expected EXPIRED, got ${afterExpiry.status}`);
    assert(afterExpiry.isInvalidated === true, 'Expired tapped zone must set isInvalidated=true');
    assert(afterExpiry.isTapped === false, 'Expired tapped zone must stop active tapped alerts');
    assert(afterExpiry.updatedZone.barsSinceTap === 12, `Expected barsSinceTap=12, got ${afterExpiry.updatedZone.barsSinceTap}`);

    // Verify H1 uses 8 closed bars
    const h1Origin = makeIso(BASE_MS, 0, 60);
    const h1Disp = makeIso(BASE_MS, 1, 60);
    const h1Tap = makeIso(BASE_MS, 2, 60);
    const h1Candles: Candle[] = [
      { timestamp: h1Origin, open: 1.1002, high: 1.1020, low: 1.1000, close: 1.1018 },
      { timestamp: h1Disp, open: 1.1018, high: 1.1019, low: 1.0988, close: 1.0990 },
      { timestamp: h1Tap, open: 1.0996, high: 1.1004, low: 1.0995, close: 1.1001 }
    ];
    for (let i = 1; i <= 8; i++) {
      h1Candles.push({ timestamp: makeIso(BASE_MS, 2 + i, 60), open: 1.0990, high: 1.0994, low: 1.0989, close: 1.0992 });
    }
    const h1Zone: MarkedZone = {
      ...m5Zone,
      id: generateZoneId('EURUSD', 'BEARISH_ORDER_BLOCK', 'SELL', 'H1', h1Origin),
      timeframe: 'H1',
      originCandleTime: h1Origin,
      createdCandleTime: h1Origin,
      displacementCandleTime: h1Disp
    };
    const h1Res = evaluateZoneState(h1Zone, h1Candles[h1Candles.length - 1], 1.0992, 0.0012, h1Candles, undefined, {
      pair: 'EURUSD',
      timeframe: 'H1'
    });
    assert(h1Res.status === 'EXPIRED', `H1 zone at 8 bars post-tap expected EXPIRED, got ${h1Res.status}`);
  });

  // =========================================================================
  // 10. Live currentPrice Cannot Contaminate Historical Evaluation
  // =========================================================================
  test('10. Live currentPrice inside zone cannot trigger historical tap or invalidation', () => {
    const originTime = makeIso(BASE_MS, 0);
    const dispTime = makeIso(BASE_MS, 1);
    const postTime = makeIso(BASE_MS, 2);

    const zone: MarkedZone = {
      id: generateZoneId('EURUSD', 'BEARISH_ORDER_BLOCK', 'SELL', 'M5', originTime),
      zoneKey: buildDeterministicZoneKey('EURUSD', 'M5', 'SELL', 'BEARISH_ORDER_BLOCK', originTime),
      symbol: 'EURUSD',
      timeframe: 'M5',
      type: 'BEARISH_ORDER_BLOCK',
      direction: 'SELL',
      high: 1.1020,
      low: 1.1000,
      invalidationLevel: 1.1030,
      strength: 88,
      createdAt: originTime,
      originCandleTime: originTime,
      displacementCandleTime: dispTime,
      tapCount: 0,
      status: 'WAITING_FOR_TAP',
      mitigationStatus: 'FRESH',
      isFresh: true,
      reasoning: 'Live price isolation test'
    };

    const closedCandles: Candle[] = [
      { timestamp: originTime, open: 1.1002, high: 1.1020, low: 1.1000, close: 1.1018 },
      { timestamp: dispTime, open: 1.1018, high: 1.1019, low: 1.0985, close: 1.0988 },
      { timestamp: postTime, open: 1.0988, high: 1.0992, low: 1.0982, close: 1.0990 } // Clearly below zone [1.1000 - 1.1020]
    ];

    // Pass live price INSIDE zone (1.1010) and far BEYOND invalidation (1.1050)
    const insideRes = evaluateZoneState(zone, closedCandles[2], 1.1010, 0.0008, closedCandles, undefined, { pair: 'EURUSD', timeframe: 'M5' });
    assert(insideRes.status === 'WAITING_FOR_TAP', `Live price inside zone must NOT tap historical state; got ${insideRes.status}`);
    assert(!insideRes.isTapped, 'isTapped must remain false');
    assert(insideRes.updatedZone.tapCount === 0, 'tapCount must remain 0');
    assert(insideRes.updatedZone.firstTapTime === null, 'firstTapTime must remain null');

    const breakRes = evaluateZoneState(zone, closedCandles[2], 1.1050, 0.0008, closedCandles, undefined, { pair: 'EURUSD', timeframe: 'M5' });
    assert(breakRes.status === 'WAITING_FOR_TAP', `Live price beyond invalidation must NOT invalidate closed state; got ${breakRes.status}`);
    assert(!breakRes.isInvalidated, 'isInvalidated must remain false');
  });

  // =========================================================================
  // 11. Forming Candles Cannot Trigger Lifecycle Transitions
  // =========================================================================
  test('11. Forming candle (hasFormingCandle: true) cannot trigger tap, mitigation, or invalidation', () => {
    const originTime = makeIso(BASE_MS, 0);
    const dispTime = makeIso(BASE_MS, 1);
    const closedPost = makeIso(BASE_MS, 2);
    const formingTime = makeIso(BASE_MS, 3);

    const zone: MarkedZone = {
      id: generateZoneId('EURUSD', 'BULLISH_ORDER_BLOCK', 'BUY', 'M5', originTime),
      zoneKey: buildDeterministicZoneKey('EURUSD', 'M5', 'BUY', 'BULLISH_ORDER_BLOCK', originTime),
      symbol: 'EURUSD',
      timeframe: 'M5',
      type: 'BULLISH_ORDER_BLOCK',
      direction: 'BUY',
      high: 1.1000,
      low: 1.0985,
      invalidationLevel: 1.0970,
      strength: 88,
      createdAt: originTime,
      originCandleTime: originTime,
      displacementCandleTime: dispTime,
      tapCount: 0,
      status: 'WAITING_FOR_TAP',
      mitigationStatus: 'FRESH',
      isFresh: true,
      reasoning: 'Forming candle guard test'
    };

    const candlesWithForming: Candle[] = [
      { timestamp: originTime, open: 1.1000, high: 1.1000, low: 1.0985, close: 1.0988 },
      { timestamp: dispTime, open: 1.0988, high: 1.1020, low: 1.0988, close: 1.1018 },
      { timestamp: closedPost, open: 1.1018, high: 1.1022, low: 1.1012, close: 1.1015 }, // Last CLOSED bar (outside zone)
      { timestamp: formingTime, open: 1.1015, high: 1.1016, low: 1.0950, close: 1.0955 } // FORMING tail slices below invalidation!
    ];

    const res = evaluateZoneState(
      zone,
      candlesWithForming[2],
      1.0955,
      0.0008,
      candlesWithForming,
      undefined,
      { pair: 'EURUSD', timeframe: 'M5', hasFormingCandle: true }
    );
    assert(res.status === 'WAITING_FOR_TAP', `Forming candle must be ignored; got ${res.status}`);
    assert(!res.isTapped, 'Forming candle must not trigger tap');
    assert(!res.isInvalidated, 'Forming candle must not trigger invalidation');
    assert(res.updatedZone.mitigationPct === 0, `Forming candle must not affect mitigationPct; got ${res.updatedZone.mitigationPct}`);
  });

  // =========================================================================
  // 12. Deterministic Zone Identity Across Repeated Scans
  // =========================================================================
  test('12. Repeated scans generate identical deterministic zoneKey and id', () => {
    const candles = buildFreshBullishObCandles();
    const structure = makeEmptyStructure(candles, {
      trend: 'BULLISH',
      swingLows: [{ index: 1, price: 1.1000, timestamp: candles[1].timestamp, isBroken: false }],
      BOS: [{ type: 'BULLISH_BOS', price: 1.1016, candleIndex: 2 }]
    });

    const scan1 = identifyCandidateZones(candles, structure, null, 1.1029);
    const scan2 = identifyCandidateZones(candles, structure, null, 1.1029);
    assert(scan1.length > 0 && scan2.length > 0, 'Both scans must discover candidates');
    assert(scan1[0].id === scan2[0].id, `IDs must match deterministically: ${scan1[0].id} vs ${scan2[0].id}`);
    assert(scan1[0].zoneKey === scan2[0].zoneKey, `zoneKeys must match deterministically: ${scan1[0].zoneKey} vs ${scan2[0].zoneKey}`);

    // Twelve Data format ("YYYY-MM-DD HH:mm:ss") normalizes to identical UTC ISO key
    const tdKey = buildDeterministicZoneKey('EURUSD', 'M5', 'BUY', 'BULLISH_ORDER_BLOCK', '2026-12-29 08:05:00');
    const isoKey = buildDeterministicZoneKey('EURUSD', 'M5', 'BUY', 'BULLISH_ORDER_BLOCK', '2026-12-29T08:05:00.000Z');
    assert(tdKey === isoKey, `Twelve Data and ISO timestamps must produce identical zoneKey: ${tdKey} vs ${isoKey}`);
  });

  // =========================================================================
  // 13. Fresh Zones Strictly Outrank Previously Tapped / Partially Mitigated Zones
  // =========================================================================
  test('13. Fresh unmitigated zone strictly outranks tapped / partially mitigated zone', () => {
    // Two bearish OBs: older one (index 1) was partially tapped; newer one (index 5) is completely fresh & untouched
    const candles: Candle[] = [
      { timestamp: makeIso(BASE_MS, 0), open: 1.1025, high: 1.1030, low: 1.1022, close: 1.1028 },
      { timestamp: makeIso(BASE_MS, 1), open: 1.1028, high: 1.1045, low: 1.1026, close: 1.1042 }, // OB 1 [1.1026 - 1.1045] (will be tapped!)
      { timestamp: makeIso(BASE_MS, 2), open: 1.1042, high: 1.1043, low: 1.1008, close: 1.1010 }, // Disp down
      { timestamp: makeIso(BASE_MS, 3), open: 1.1010, high: 1.1036, low: 1.1010, close: 1.1015 }, // Partially taps OB 1 (53% wick)
      { timestamp: makeIso(BASE_MS, 4), open: 1.1015, high: 1.1017, low: 1.1005, close: 1.1012 },
      { timestamp: makeIso(BASE_MS, 5), open: 1.1012, high: 1.1023, low: 1.1010, close: 1.1021 }, // OB 2 [1.1010 - 1.1023] (FRESH!)
      { timestamp: makeIso(BASE_MS, 6), open: 1.1021, high: 1.1022, low: 1.0992, close: 1.0995 }, // Disp down
      { timestamp: makeIso(BASE_MS, 7), open: 1.0995, high: 1.1002, low: 1.0993, close: 1.0998 }  // Current price below both
    ];

    const structure = makeEmptyStructure(candles, {
      trend: 'BEARISH',
      swingHighs: [
        { index: 1, price: 1.1045, timestamp: candles[1].timestamp, isBroken: false },
        { index: 5, price: 1.1023, timestamp: candles[5].timestamp, isBroken: false }
      ],
      BOS: [
        { type: 'BEARISH_BOS', price: 1.1022, candleIndex: 2 },
        { type: 'BEARISH_BOS', price: 1.1005, candleIndex: 6 }
      ],
      volatilityInformation: { atr: 0.0008, volatilityLevel: 'NORMAL' }
    });

    const candidates = identifyCandidateZones(candles, structure, null, 1.0998);
    assert(candidates.length >= 2, `Expected at least 2 bearish OB candidates, got ${candidates.length}`);
    assert(candidates[0].isFresh === true, `Top-ranked candidate must be FRESH, got ${candidates[0].mitigationStatus} [${candidates[0].low} - ${candidates[0].high}]`);
    assert(candidates[0].mitigationStatus === 'FRESH', `Expected FRESH at index 0, got ${candidates[0].mitigationStatus}`);
    const tappedInList = candidates.find(z => z.mitigationStatus !== 'FRESH');
    if (tappedInList) {
      assert(candidates.indexOf(tappedInList) > 0, 'Tapped/partially mitigated zone must rank below fresh zone');
    }
  });

  // =========================================================================
  // 14. EURUSD Real Incident Regression (1.06847–1.06863 SELL -> ~1.06244)
  // =========================================================================
  test('14. EURUSD regression [1.06847 - 1.06863] SELL at ~1.06244 expires and cannot stay awaiting rejection', () => {
    const originTime = makeIso(BASE_MS, 0, 5);
    const dispTime = makeIso(BASE_MS, 1, 5);
    const tapTime = makeIso(BASE_MS, 2, 5);
    const departureTime = makeIso(BASE_MS, 3, 5);

    const eurusdOb: MarkedZone = {
      id: generateZoneId('EURUSD', 'BEARISH_ORDER_BLOCK', 'SELL', 'M5', originTime),
      zoneKey: buildDeterministicZoneKey('EURUSD', 'M5', 'SELL', 'BEARISH_ORDER_BLOCK', originTime),
      symbol: 'EURUSD',
      timeframe: 'M5',
      type: 'BEARISH_ORDER_BLOCK',
      direction: 'SELL',
      high: 1.06863,
      low: 1.06847,
      invalidationLevel: 1.06893,
      strength: 86,
      createdAt: originTime,
      originCandleTime: originTime,
      displacementCandleTime: dispTime,
      firstTapTime: tapTime,
      lastTapTime: tapTime,
      tappedAt: tapTime,
      tapCount: 1,
      status: 'AWAITING_REJECTION',
      mitigationStatus: 'PARTIALLY_MITIGATED',
      mitigationPct: 56.25,
      maxWickPenetrationPct: 56.25,
      maxBodyPenetrationPct: 18.75,
      isFresh: false,
      reasoning: 'EURUSD M5 incident regression'
    };

    // Historical bars matching the incident: origin -> displacement -> partial tap -> departure to 1.06244 (60.3 pips below zone low!)
    const incidentCandles: Candle[] = [
      { timestamp: originTime, open: 1.06848, high: 1.06863, low: 1.06847, close: 1.06860 },
      { timestamp: dispTime, open: 1.06860, high: 1.06861, low: 1.06790, close: 1.06795 },
      { timestamp: tapTime, open: 1.06810, high: 1.06856, low: 1.06805, close: 1.06850 }, // 56.25% wick / 18.75% body
      { timestamp: departureTime, open: 1.06320, high: 1.06335, low: 1.06238, close: 1.06244 }
    ];

    const res = evaluateZoneState(eurusdOb, incidentCandles[3], 1.06244, 0.0006, incidentCandles, undefined, {
      pair: 'EURUSD',
      timeframe: 'M5'
    });
    assert(res.status === 'EXPIRED', `EURUSD incident zone must EXPIRE at 1.06244 (60.3 pips away), got ${res.status}`);
    assert(res.isInvalidated === true, 'Expired incident zone must have isInvalidated=true');
    assert(res.isTapped === false, 'Expired incident zone must NOT emit active awaiting-rejection tap flag');
    assert(res.updatedZone.mitigationStatus === 'PARTIALLY_MITIGATED', `Historical mitigationStatus should remain PARTIALLY_MITIGATED, got ${res.updatedZone.mitigationStatus}`);
    assert(res.updatedZone.firstTapTime === tapTime, 'Historical firstTapTime must be preserved');
  });

  // =========================================================================
  // 15. FVG Reuses filledPercentage (Partial Kept, Full Excluded)
  // =========================================================================
  test('15. FVG reuses computeFvgFillPercentage (partial fill kept, >=85% full excluded)', () => {
    const t0 = makeIso(BASE_MS, 0);
    const t1 = makeIso(BASE_MS, 1);
    const t2 = makeIso(BASE_MS, 2);

    const fvgCandles: Candle[] = [
      { timestamp: t0, open: 1.1000, high: 1.1005, low: 1.0998, close: 1.1002 },
      // Dip reaches 1.0990 into FVG [1.0980 - 1.1000] => 50% fill
      { timestamp: t1, open: 1.1005, high: 1.1006, low: 1.0990, close: 1.0998 },
      { timestamp: t2, open: 1.0998, high: 1.1004, low: 1.0996, close: 1.1002 }
    ];

    const fill = computeFvgFillPercentage('BULLISH_FVG', 1.1000, 1.0980, fvgCandles.slice(1));
    assert(Math.abs(fill.filledPercentage - 0.5) < 0.001, `Expected 0.50 fill, got ${fill.filledPercentage}`);
    assert(fill.firstTapTime === t1, `Expected firstTapTime ${t1}, got ${fill.firstTapTime}`);

    const partialMit = computeZoneMitigation(
      {
        type: 'BULLISH_FVG',
        direction: 'BUY',
        high: 1.1000,
        low: 1.0980,
        invalidationLevel: 1.0970,
        originCandleTime: t0,
        tapCount: 0
      },
      fvgCandles
    );
    assert(partialMit.mitigationStatus === 'PARTIALLY_MITIGATED', `50% filled FVG should be PARTIALLY_MITIGATED, got ${partialMit.mitigationStatus}`);
    assert(partialMit.filledPercentage === 0.5, `Expected filledPercentage 0.5, got ${partialMit.filledPercentage}`);

    const fullFillCandles: Candle[] = [
      ...fvgCandles,
      { timestamp: makeIso(BASE_MS, 3), open: 1.0992, high: 1.0994, low: 1.0982, close: 1.0988 } // 90% filled (>= 0.85)
    ];
    const fullMit = computeZoneMitigation(
      {
        type: 'BULLISH_FVG',
        direction: 'BUY',
        high: 1.1000,
        low: 1.0980,
        invalidationLevel: 1.0970,
        originCandleTime: t0,
        tapCount: 0
      },
      fullFillCandles
    );
    assert(fullMit.mitigationStatus === 'FULLY_MITIGATED', `90% filled FVG should be FULLY_MITIGATED, got ${fullMit.mitigationStatus}`);
    assert(fullMit.isMitigated === true, 'Full FVG fill must mark isMitigated=true');
    assert(ZONE_LIFECYCLE_DEFAULTS.fvgFullFillRatio === 0.85, 'Expected default FVG full fill ratio 0.85');
  });

  // =========================================================================
  // 16. Discover Standalone Bullish FVG (no competing OB)
  // =========================================================================
  test('16. Discovers Bullish FVG zone with exact boundaries and WAITING_FOR_TAP status', () => {
    const candles: Candle[] = [
      { timestamp: makeIso(BASE_MS, 0), open: 1.1000, high: 1.1004, low: 1.0998, close: 1.1002 },
      { timestamp: makeIso(BASE_MS, 1), open: 1.1002, high: 1.1006, low: 1.1001, close: 1.1005 },
      { timestamp: makeIso(BASE_MS, 2), open: 1.1005, high: 1.1010, low: 1.1004, close: 1.1008 }
    ];
    const structure = makeEmptyStructure(candles, {
      trend: 'BULLISH',
      fairValueGaps: [
        { type: 'BULLISH_FVG', top: 1.0995, bottom: 1.0985, candleIndex: 0, isFilled: false, filledPercentage: 0 }
      ],
      volatilityInformation: { atr: 0.0005, volatilityLevel: 'NORMAL' }
    });
    const zone = identifyMarkedZone(candles, structure, null, 1.1008);
    assert(zone !== null, 'Zone must not be null');
    assert(zone!.type === 'BULLISH_FVG', `Expected BULLISH_FVG, got ${zone!.type}`);
    assert(zone!.high === 1.0995 && zone!.low === 1.0985, 'FVG bounds must match exact top/bottom');
    assert(zone!.status === 'WAITING_FOR_TAP', `Expected WAITING_FOR_TAP, got ${zone!.status}`);
  });

  // =========================================================================
  // 17. False Tap Regression (Price Below Bearish OB Must Not Tap)
  // =========================================================================
  test('17. Does NOT flag false positive tap when price 1.16194 is below Bearish OB [1.16264 - 1.16287]', () => {
    const originTime = makeIso(BASE_MS, 0, 5);
    const dispTime = makeIso(BASE_MS, 1, 5);
    const belowTime = makeIso(BASE_MS, 2, 5);
    const retraceTime = makeIso(BASE_MS, 3, 5);

    const bearishOB: MarkedZone = {
      id: generateZoneId('EURUSD', 'BEARISH_ORDER_BLOCK', 'SELL', 'M5', originTime),
      zoneKey: buildDeterministicZoneKey('EURUSD', 'M5', 'SELL', 'BEARISH_ORDER_BLOCK', originTime),
      symbol: 'EURUSD',
      timeframe: 'M5',
      type: 'BEARISH_ORDER_BLOCK',
      direction: 'SELL',
      high: 1.16287,
      low: 1.16264,
      invalidationLevel: 1.16337,
      strength: 88,
      createdAt: originTime,
      originCandleTime: originTime,
      displacementCandleTime: dispTime,
      tapCount: 0,
      status: 'WAITING_FOR_TAP',
      mitigationStatus: 'FRESH',
      isFresh: true,
      reasoning: 'Fresh Bearish OB'
    };

    const candleBelow: Candle = { timestamp: belowTime, open: 1.16205, high: 1.16210, low: 1.16180, close: 1.16194 };
    const evalBelow = evaluateZoneState(bearishOB, candleBelow, 1.16194, 0.0005, [candleBelow], undefined, { pair: 'EURUSD', timeframe: 'M5' });
    assert(!evalBelow.isTapped, 'Price 1.16194 below Bearish OB must NOT be marked as tapped');
    assert(evalBelow.status === 'WAITING_FOR_TAP', `Expected WAITING_FOR_TAP, got ${evalBelow.status}`);

    const candleRetrace: Candle = { timestamp: retraceTime, open: 1.16220, high: 1.16275, low: 1.16210, close: 1.16250 };
    const evalRetrace = evaluateZoneState(bearishOB, candleRetrace, 1.16250, 0.0005, [candleBelow, candleRetrace], undefined, { pair: 'EURUSD', timeframe: 'M5' });
    assert(evalRetrace.isTapped, 'High 1.16275 entering [1.16264 - 1.16287] MUST tap the zone');
    assert(evalRetrace.updatedZone.firstTapTime === retraceTime, 'firstTapTime must equal retrace candle timestamp');
    assert(evalRetrace.updatedZone.tapCount === 1, 'tapCount must increment to 1');
  });

  // =========================================================================
  // 18. Stick Within Departure Tolerance Across Small Candles, Expire on Large Displacement
  // =========================================================================
  test('18. Holds WAITING_FOR_TAP within 30-pip limit across small candles, expires on large ATR displacement', () => {
    const originTime = makeIso(BASE_MS, 0, 15);
    const dispTime = makeIso(BASE_MS, 1, 15);
    const plannedDemand: MarkedZone = {
      id: generateZoneId('EURUSD', 'BULLISH_ORDER_BLOCK', 'BUY', 'M15', originTime),
      zoneKey: buildDeterministicZoneKey('EURUSD', 'M15', 'BUY', 'BULLISH_ORDER_BLOCK', originTime),
      symbol: 'EURUSD',
      timeframe: 'M15',
      type: 'BULLISH_ORDER_BLOCK',
      direction: 'BUY',
      high: 1.1020,
      low: 1.1000,
      invalidationLevel: 1.0970,
      strength: 95,
      createdAt: originTime,
      originCandleTime: originTime,
      displacementCandleTime: dispTime,
      tapCount: 0,
      status: 'WAITING_FOR_TAP',
      mitigationStatus: 'FRESH',
      isFresh: true,
      reasoning: 'Demand planned entry'
    };

    const atr = 0.0010;
    // Small chop candles staying within 30 pips above 1.1020 (max close 1.1046 = 26 pips)
    const smallCandles: Candle[] = [
      { timestamp: makeIso(BASE_MS, 2, 15), open: 1.1030, high: 1.1038, low: 1.1028, close: 1.1035 },
      { timestamp: makeIso(BASE_MS, 3, 15), open: 1.1035, high: 1.1042, low: 1.1032, close: 1.1040 },
      { timestamp: makeIso(BASE_MS, 4, 15), open: 1.1040, high: 1.1048, low: 1.1038, close: 1.1046 }
    ];
    const evalStick = evaluateZoneState(plannedDemand, smallCandles[2], 1.1046, atr, smallCandles, undefined, { pair: 'EURUSD', timeframe: 'M15' });
    assert(evalStick.status === 'WAITING_FOR_TAP', `Expected WAITING_FOR_TAP within 30-pip limit, got ${evalStick.status}`);
    assert(!evalStick.isInvalidated, 'Must not expire within departure limit');

    // Large bullish displacement candle departing 58 pips above zone.high
    const largeCandle: Candle = { timestamp: makeIso(BASE_MS, 5, 15), open: 1.1046, high: 1.1080, low: 1.1044, close: 1.1078 };
    const evalDisp = evaluateZoneState(plannedDemand, largeCandle, 1.1078, atr, [...smallCandles, largeCandle], undefined, { pair: 'EURUSD', timeframe: 'M15' });
    assert(evalDisp.status === 'EXPIRED', `Expected EXPIRED after large displacement departure, got ${evalDisp.status}`);
    assert(evalDisp.isInvalidated === true, 'isInvalidated must be true after displacement departure');
  });

  const allPassed = results.every(r => r.success);
  return { passed: allPassed, results };
}

// Auto-run if executed directly
const res = runZoneEngineTestSuite();
const passedCount = res.results.filter(r => r.success).length;
console.log(`[ZONE ENGINE TEST SUITE] Passed: ${res.passed} (${passedCount}/${res.results.length})`);
res.results.forEach(r => console.log(`  - ${r.name}: ${r.success ? 'PASSED' : 'FAILED: ' + r.error}`));
if (!res.passed) {
  process.exit(1);
}
