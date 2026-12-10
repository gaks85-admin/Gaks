import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Candle } from '../src/lib/strategy-engine.js';
import { extractMarketStructure, MarketStructure } from '../src/lib/market-structure-engine.js';
import {
  clearRejectedZones,
  evaluateZoneState,
  getRejectedZones,
  identifyCandidateZones,
  MarkedZone
} from '../src/lib/zone-engine.js';
import { detectOrderBlocks } from '../src/lib/strategy-modules/order-block.js';
import {
  computeOrderBlockBounds,
  computeZoneOverlayRect,
  DEFAULT_ZONE_BOUNDARY_MODE,
  encodeAccountTypeWithZoneMode,
  parseZoneBoundaryModeFromPrefs
} from '../src/lib/zone-settings.js';
import { saveTradingPreferencesRemote } from '../src/lib/preferences-persistence.js';
import { extractAccountTypeTokens } from '../src/lib/prop-firm-service.js';
import { evaluateWatcherPropFirmGate } from '../src/lib/prop-firm-watcher-gate.js';

type TestFn = () => void | Promise<void>;
const tests: { name: string; fn: TestFn }[] = [];
function test(name: string, fn: TestFn) {
  tests.push({ name, fn });
}

// ---------------------------------------------------------------------------
// 1. ISSUE 1: GBPUSD M5 Bearish Order Block covers FULL origin candle (High to Low)
// ---------------------------------------------------------------------------
test('1. GBPUSD M5 Supply Order Block defaults to FULL_CANDLE (candle.low to candle.high, including lower wick)', () => {
  // Reproduces incident where body was [1.30401 - 1.30412] and high was 1.30419,
  // while the origin candle's actual low wick reached 1.30365.
  const candles: Candle[] = [
    { timestamp: '2026-11-19T10:00:00Z', open: 1.30350, high: 1.30370, low: 1.30340, close: 1.30365, volume: 100 },
    { timestamp: '2026-11-19T10:05:00Z', open: 1.30365, high: 1.30390, low: 1.30360, close: 1.30385, volume: 110 },
    { timestamp: '2026-11-19T10:10:00Z', open: 1.30385, high: 1.30405, low: 1.30380, close: 1.30401, volume: 120 },
    // Selected supply-origin candle: upper wick 1.30419, body 1.30401-1.30412, lower wick 1.30365
    { timestamp: '2026-11-19T10:15:00Z', open: 1.30401, high: 1.30419, low: 1.30365, close: 1.30412, volume: 220 },
    // Bearish displacement candle breaking below recent lows
    { timestamp: '2026-11-19T10:20:00Z', open: 1.30410, high: 1.30412, low: 1.30310, close: 1.30320, volume: 450 },
    { timestamp: '2026-11-19T10:25:00Z', open: 1.30320, high: 1.30330, low: 1.30270, close: 1.30280, volume: 300 },
    { timestamp: '2026-11-19T10:30:00Z', open: 1.30280, high: 1.30295, low: 1.30250, close: 1.30265, volume: 250 }
  ];

  const ms: MarketStructure = extractMarketStructure(candles);
  ms.pair = 'GBPUSD';
  ms.timeframe = 'M5';
  ms.htfTrend = 'BEARISH';
  ms.htfTimeframe = 'H4';

  const obs = detectOrderBlocks(candles, { pair: 'GBPUSD', currentPrice: 1.30265 });
  const originOb = obs.find((ob) => ob.candleIndex === 3 && ob.type === 'BEARISH_ORDER_BLOCK');
  assert.ok(originOb, 'Expected Bearish Order Block on supply-origin candle index 3');
  assert.equal(originOb!.high, 1.30419, 'Supply OB upper boundary must equal origin candle actual HIGH');
  assert.equal(originOb!.low, 1.30365, 'Supply OB lower boundary must equal origin candle actual LOW (not body 1.30401)');

  const zones = identifyCandidateZones(candles, ms, null, 1.30265);
  const supplyZone = zones.find((z) => z.candleIndex === 3 && z.type === 'BEARISH_ORDER_BLOCK');
  assert.ok(supplyZone, 'Expected identifyCandidateZones to return BEARISH_ORDER_BLOCK at candle 3');
  assert.equal(supplyZone!.high, 1.30419);
  assert.equal(supplyZone!.low, 1.30365);
  assert.equal(supplyZone!.zoneBoundaryMode, 'FULL_CANDLE');
});

// ---------------------------------------------------------------------------
// 2. ISSUE 1: Bullish Demand Order Block FULL_CANDLE vs BODY_TO_WICK selection
// ---------------------------------------------------------------------------
test('2. Demand Order Block respects FULL_CANDLE (default) vs explicit BODY_TO_WICK preference', () => {
  const candles: Candle[] = [
    { timestamp: '2026-11-19T10:00:00Z', open: 1.30300, high: 1.30315, low: 1.30270, close: 1.30275, volume: 100 },
    { timestamp: '2026-11-19T10:05:00Z', open: 1.30275, high: 1.30285, low: 1.30240, close: 1.30245, volume: 110 },
    { timestamp: '2026-11-19T10:10:00Z', open: 1.30245, high: 1.30255, low: 1.30210, close: 1.30215, volume: 120 },
    // Origin demand candle: low 1.30100, body 1.30120..1.30150, upper wick 1.30210
    { timestamp: '2026-11-19T10:15:00Z', open: 1.30150, high: 1.30210, low: 1.30100, close: 1.30120, volume: 220 },
    // Bullish displacement
    { timestamp: '2026-11-19T10:20:00Z', open: 1.30130, high: 1.30295, low: 1.30125, close: 1.30285, volume: 450 },
    { timestamp: '2026-11-19T10:25:00Z', open: 1.30285, high: 1.30340, low: 1.30275, close: 1.30330, volume: 300 },
    { timestamp: '2026-11-19T10:30:00Z', open: 1.30330, high: 1.30365, low: 1.30320, close: 1.30350, volume: 250 }
  ];

  // Default FULL_CANDLE
  const msFull = extractMarketStructure(candles, undefined, { zoneBoundaryMode: 'FULL_CANDLE' });
  msFull.pair = 'GBPUSD';
  msFull.timeframe = 'M5';
  msFull.htfTrend = 'BULLISH';
  const fullZones = identifyCandidateZones(candles, msFull, null, 1.30350, undefined, { zoneBoundaryMode: 'FULL_CANDLE' });
  const demandFull = fullZones.find((z) => z.candleIndex === 3 && z.type === 'BULLISH_ORDER_BLOCK');
  assert.ok(demandFull, 'Expected Bullish OB in FULL_CANDLE mode');
  assert.equal(demandFull!.low, 1.30100);
  assert.equal(demandFull!.high, 1.30210);

  // Explicit BODY_TO_WICK
  const msBody = extractMarketStructure(candles, undefined, { zoneBoundaryMode: 'BODY_TO_WICK' });
  msBody.pair = 'GBPUSD';
  msBody.timeframe = 'M5';
  msBody.htfTrend = 'BULLISH';
  const bodyZones = identifyCandidateZones(candles, msBody, null, 1.30350, undefined, { zoneBoundaryMode: 'BODY_TO_WICK' });
  const demandBody = bodyZones.find((z) => z.candleIndex === 3 && z.type === 'BULLISH_ORDER_BLOCK');
  assert.ok(demandBody, 'Expected Bullish OB in BODY_TO_WICK mode');
  assert.equal(demandBody!.low, 1.30100);
  assert.equal(demandBody!.high, 1.30150);

  // Direct bounds helper check
  const supplyBody = computeOrderBlockBounds(
    { open: 1.30401, high: 1.30419, low: 1.30365, close: 1.30412 },
    'SELL',
    'BODY_TO_WICK'
  );
  assert.equal(supplyBody.high, 1.30419);
  assert.equal(supplyBody.low, 1.30401);
});

// ---------------------------------------------------------------------------
// 3. ISSUE 1: Zone boundary setting persistence (with & without DB column migration)
// ---------------------------------------------------------------------------
test('3. zoneBoundaryMode persists via trading_preferences and account_type fallback without overwriting other tokens', async () => {
  assert.equal(DEFAULT_ZONE_BOUNDARY_MODE, 'FULL_CANDLE');

  // Legacy schema rejecting unknown column zone_boundary_mode
  const legacySupabase = {
    rows: [] as any[],
    from(table: string) {
      assert.equal(table, 'trading_preferences');
      return {
        upsert: (payload: any) => ({
          select: () => ({
            maybeSingle: async () => {
              if ('zone_boundary_mode' in payload) {
                return {
                  data: null,
                  error: { code: '42703', message: 'column "zone_boundary_mode" of relation "trading_preferences" does not exist' }
                };
              }
              legacySupabase.rows = [payload];
              return { data: payload, error: null };
            }
          })
        })
      };
    }
  };

  const saveRes = await saveTradingPreferencesRemote(legacySupabase, {
    userId: 'user-zone-1',
    payload: {
      account_type: 'prop|MODE:AUTO_RISK|LOT:0.01|MAXLOSS:100|ANALYSIS:HYBRID',
      capital: '$5,000'
    },
    zoneBoundaryMode: 'FULL_CANDLE'
  });

  assert.equal(saveRes.success, true);
  assert.equal(saveRes.persistedViaAccountTypeFallback, true);
  assert.equal(parseZoneBoundaryModeFromPrefs(saveRes.data), 'FULL_CANDLE');

  const tokens = extractAccountTypeTokens(saveRes.data?.account_type);
  assert.equal(tokens.accountType, 'prop');
  assert.equal(tokens.zoneBoundaryMode, 'FULL_CANDLE');
  assert.equal(tokens.maxDailyLoss, 100);

  // Switch to BODY_TO_WICK and verify encode/parse roundtrip
  const encodedBody = encodeAccountTypeWithZoneMode(saveRes.data?.account_type, 'BODY_TO_WICK');
  assert.equal(parseZoneBoundaryModeFromPrefs({ account_type: encodedBody }), 'BODY_TO_WICK');
  assert.equal(extractAccountTypeTokens(encodedBody).accountType, 'prop');
});

// ---------------------------------------------------------------------------
// 4. ISSUE 1: Chart overlay rendering uses exact stored bounds and shared scale without clipping
// ---------------------------------------------------------------------------
test('4. computeZoneOverlayRect renders exact stored zone bounds within viewport without shrinkage or clipping', () => {
  const history = [1.30250, 1.30280, 1.30310, 1.30340, 1.30320];
  const zoneHigh = 1.30419;
  const zoneLow = 1.30365;

  const rect = computeZoneOverlayRect(history, zoneHigh, zoneLow, 24, 3);
  assert.ok(rect, 'Expected non-null SVG overlay rectangle');
  // Since zone sits above recent history, zoneHigh must align exactly with top padding (y=3)
  assert.equal(rect!.min, 1.30250);
  assert.equal(rect!.max, 1.30419);
  assert.ok(Math.abs(rect!.y - 3) < 0.001, `Expected rect top at padding=3, got ${rect!.y}`);
  assert.ok(rect!.y >= 0 && rect!.y + rect!.height <= 24, 'Rect must stay completely inside SVG height without clipping');

  // Verify exact proportional height: (zoneHigh - zoneLow) / (max - min) * usableHeight
  const expectedHeight = ((1.30419 - 1.30365) / (1.30419 - 1.30250)) * (24 - 6);
  assert.ok(Math.abs(rect!.height - expectedHeight) < 0.01, `Expected exact proportional height ${expectedHeight}, got ${rect!.height}`);
});

// ---------------------------------------------------------------------------
// 5. ISSUE 2: Fix root SQL query bug (trade_learning lacks opened_at / closed_at)
// ---------------------------------------------------------------------------
test('5. evaluateWatcherPropFirmGate does not query nonexistent opened_at/closed_at columns on trade_learning', async () => {
  const todayIso = new Date().toISOString();
  const mockSupabase = {
    from(table: string) {
      return {
        select(cols: string) {
          if (table === 'trade_learning' && (cols.includes('opened_at') || cols.includes('closed_at'))) {
            return {
              eq: async () => ({
                data: null,
                error: { code: '42703', message: 'column trade_learning.opened_at does not exist' }
              })
            };
          }
          if (table === 'trade_learning') {
            return {
              eq: async () => ({
                data: [
                  { trade_id: 'tr-1', outcome: 'LOSS', net_pnl: -15, created_at: todayIso }
                ],
                error: null
              })
            };
          }
          if (table === 'watchers') {
            return {
              eq: () => ({
                eq: async () => ({ data: [], error: null })
              })
            };
          }
          return { eq: async () => ({ data: [], error: null }) };
        }
      };
    }
  };

  const gate = await evaluateWatcherPropFirmGate({
    supabase: mockSupabase,
    userId: 'user-prop-1',
    symbol: 'GBPUSD',
    rawAccountType: 'prop',
    proposedTradeRisk: 50,
    currentMarketPrice: 1.3040,
    propFirmSettings: {
      user_id: 'user-prop-1',
      firm_name: 'FundingPips',
      account_phase: 'Phase 1',
      account_size: 5000,
      daily_loss_limit: 5,
      daily_loss_limit_type: 'PERCENTAGE',
      daily_loss_calculation_basis: 'BALANCE',
      daily_reset_time: '00:00',
      daily_reset_timezone: 'UTC',
      maximum_drawdown: 10,
      drawdown_type: 'STATIC',
      drawdown_calculation_basis: 'BALANCE',
      risk_per_trade: 2,
      risk_per_trade_type: 'PERCENTAGE',
      profit_target: 8,
      profit_target_type: 'PERCENTAGE',
      news_restriction_enabled: false,
      news_buffer_before_minutes: 30,
      news_buffer_after_minutes: 30
    }
  });

  assert.equal(gate.allowed, true, `Expected gate to pass on valid trade_learning schema, got ${gate.blockReason}: ${gate.details}`);
  assert.notEqual(gate.blockReason, 'PROP_FIRM_TRADE_HISTORY_UNAVAILABLE');
});

// ---------------------------------------------------------------------------
// 6. ISSUE 2: PROP_FIRM_TRADE_HISTORY_UNAVAILABLE fails closed, marks deferred, & never deletes zones
// ---------------------------------------------------------------------------
test('6. Temporary trade history unavailability blocks execution fail-closed and classifies PROP_FIRM_DATA_UNAVAILABLE', async () => {
  const gate = await evaluateWatcherPropFirmGate({
    supabase: null,
    userId: 'user-prop-2',
    symbol: 'GBPUSD',
    rawAccountType: 'prop',
    proposedTradeRisk: 50,
    currentMarketPrice: 1.3040,
    propFirmSettings: {
      user_id: 'user-prop-2',
      firm_name: 'FundingPips',
      account_phase: 'Phase 1',
      account_size: 5000,
      daily_loss_limit: 5,
      daily_loss_limit_type: 'PERCENTAGE',
      daily_loss_calculation_basis: 'BALANCE',
      daily_reset_time: '00:00',
      daily_reset_timezone: 'UTC',
      maximum_drawdown: 10,
      drawdown_type: 'STATIC',
      drawdown_calculation_basis: 'BALANCE',
      risk_per_trade: 2,
      risk_per_trade_type: 'PERCENTAGE',
      profit_target: 8,
      profit_target_type: 'PERCENTAGE',
      news_restriction_enabled: false,
      news_buffer_before_minutes: 30,
      news_buffer_after_minutes: 30
    },
    runtimeOverride: {
      tradeHistoryLoader: async () => ({ trades: [], error: 'Simulated transient Supabase timeout' }),
      openWatchersLoader: async () => ({ watchers: [], error: null })
    }
  });

  assert.equal(gate.allowed, false, 'Trade execution MUST fail closed when trade history is unavailable');
  assert.equal(gate.blockReason, 'PROP_FIRM_TRADE_HISTORY_UNAVAILABLE');
  assert.equal(gate.blockCategory, 'PROP_FIRM_DATA_UNAVAILABLE');
  assert.equal(gate.authorizationDeferred, true);
  assert.equal(gate.temporaryDataUnavailable, true);
});

// ---------------------------------------------------------------------------
// 7. ISSUE 2: Cron & Manual Scan preserve valid zones on Prop Firm Gate deferral/rejection & retry safely
// ---------------------------------------------------------------------------
test('7. Cron and Scan handlers preserve valid zones on Prop Firm Gate blocks, avoid recordRejectedZone, and retry cleanly', async () => {
  const watcherId = 'd17b3344-f565-44ba-99bb-54fa2008037f';
  clearRejectedZones(watcherId);

  const cronSrc = fs.readFileSync('api/cron/market-watcher.ts', 'utf8');
  const scanSrc = fs.readFileSync('src/lib/watcher-handlers/scan.ts', 'utf8');

  // Verify cron preserves valid zone on !propFirmGateOutcome.allowed and never deletes/nulls zone
  assert.match(cronSrc, /\[PROP FIRM GATE AUTH DEFERRED\]/);
  assert.ok(
    !cronSrc.includes('[ZONE REJECTED BY PROP FIRM GATE]'),
    'Cron Prop Firm Gate block must no longer delete valid zones or label them rejected'
  );
  assert.match(cronSrc, /if \(!shouldRetrySameCandle\)\s*\{\s*watcherUpdatePayload\.last_analyzed_closed_candle_time = latestClosedCandleTime;\s*\}/);

  // Verify scan preserves valid zone on Prop Firm Gate blocks
  assert.match(scanSrc, /\[PROP FIRM AUTH DEFERRED\]/);
  assert.match(scanSrc, /const preserveZoneDueToAuthBlock = executionBlockedByConfig \|\| propFirmGateBlocked;/);

  // Verify structural lifecycle still evaluates preserved ZONE_TAPPED without duplicating it
  const preservedZone: MarkedZone = {
    id: 'zone_gbpusd_sell_1',
    type: 'BEARISH_ORDER_BLOCK',
    direction: 'SELL',
    high: 1.30419,
    low: 1.30365,
    invalidationLevel: 1.30440,
    strength: 88,
    createdAt: '2026-11-19T10:15:00Z',
    createdCandleTime: '2026-11-19T10:15:00Z',
    displacementCandleTime: '2026-11-19T10:20:00Z',
    tapCount: 1,
    tappedAt: '2026-11-19T10:35:00Z',
    status: 'ZONE_TAPPED',
    zoneBoundaryMode: 'FULL_CANDLE',
    reasoning: 'Full-candle GBPUSD M5 supply OB'
  };

  // Next scan (retry after transient unavailability): candle tapped and respected zone -> stays valid (CONFIRMED / isTapped=true)
  const candlesRetry: Candle[] = [
    { timestamp: '2026-11-19T10:15:00Z', open: 1.30401, high: 1.30419, low: 1.30365, close: 1.30412, volume: 220 },
    { timestamp: '2026-11-19T10:20:00Z', open: 1.30410, high: 1.30412, low: 1.30310, close: 1.30320, volume: 450 },
    { timestamp: '2026-11-19T10:35:00Z', open: 1.30340, high: 1.30395, low: 1.30335, close: 1.30350, volume: 200 }
  ];
  const evalRetry = evaluateZoneState(
    preservedZone,
    candlesRetry[candlesRetry.length - 1],
    1.30350,
    0.0005,
    candlesRetry
  );
  assert.equal(evalRetry.isInvalidated, false, 'Preserved zone holding invalidation must stay valid on retry');
  assert.equal(evalRetry.isTapped, true, 'Preserved tapped zone must proceed directly to confirmation/gate evaluation on retry');
  assert.equal(getRejectedZones(watcherId).length, 0, 'Deferral must not blacklist preserved zone');

  // Verify genuine structural invalidation still clears properly
  const invalidatingCandle: Candle = {
    timestamp: '2026-11-19T10:40:00Z',
    open: 1.30410,
    high: 1.30465,
    low: 1.30405,
    close: 1.30455,
    volume: 320
  };
  const evalInvalid = evaluateZoneState(
    preservedZone,
    invalidatingCandle,
    1.30455,
    0.0005,
    [...candlesRetry, invalidatingCandle]
  );
  assert.equal(evalInvalid.isInvalidated, true);
  assert.equal(evalInvalid.status, 'INVALIDATED');
});

async function runAll() {
  let passed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      console.log(`✅ PASS: ${t.name}`);
      passed++;
    } catch (err: any) {
      console.error(`❌ FAIL: ${t.name}`);
      console.error(err?.stack || err);
      process.exitCode = 1;
    }
  }
  console.log(`\nZone Boundaries & Prop Firm Preservation Test Results: ${passed}/${tests.length} passed`);
}

runAll();
