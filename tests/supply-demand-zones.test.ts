import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Candle } from '../src/lib/strategy-engine.js';
import { extractMarketStructure, MarketStructure } from '../src/lib/market-structure-engine.js';
import { detectOrderBlocks } from '../src/lib/strategy-modules/order-block.js';
import {
  attachZoneDiscoveryContext,
  identifyCandidateZones,
  identifySupplyAndDemandZones
} from '../src/lib/zone-engine.js';
import { computeChartZoneProjections } from '../src/lib/zone-settings.js';
import { evaluateQualityGate } from '../src/lib/quality-gate.js';

type TestFn = () => void | Promise<void>;
const tests: { name: string; fn: TestFn }[] = [];
function test(name: string, fn: TestFn) {
  tests.push({ name, fn });
}

function makeCandle(ts: string, open: number, high: number, low: number, close: number, volume = 120): Candle {
  return { timestamp: ts, open, high, low, close, volume };
}

function makeMs(pair: string, timeframe: string, candles: Candle[], htfTrend: 'BULLISH' | 'BEARISH' | 'SIDEWAYS' = 'SIDEWAYS'): MarketStructure {
  const ms = extractMarketStructure(candles, undefined, { zoneBoundaryMode: 'FULL_CANDLE' });
  ms.pair = pair;
  ms.timeframe = timeframe;
  ms.htfTrend = htfTrend;
  ms.htfTimeframe = 'H4';
  ms.htfAllowedDirection = htfTrend === 'BULLISH' ? 'BUY' : htfTrend === 'BEARISH' ? 'SELL' : 'BOTH';
  return ms;
}

// ---------------------------------------------------------------------------
// 1. Supply Zone Identification: last bullish candle / base + bearish displacement + BOS/CHOCH
// ---------------------------------------------------------------------------
test('1. Supply zone identifies last bullish origin candle (FULL_CANDLE) & bearish displacement causing BOS', () => {
  const candles: Candle[] = [
    makeCandle('2026-12-01T08:00:00Z', 1.2510, 1.2525, 1.2500, 1.2520, 100),
    makeCandle('2026-12-01T08:05:00Z', 1.2520, 1.2545, 1.2515, 1.2540, 110),
    makeCandle('2026-12-01T08:10:00Z', 1.2540, 1.2555, 1.2522, 1.2528, 120),
    makeCandle('2026-12-01T08:15:00Z', 1.2528, 1.2562, 1.2524, 1.2558, 130),
    // Last bullish origin candle before strong bearish displacement (upper wick 1.2572, lower wick 1.2542)
    makeCandle('2026-12-01T08:20:00Z', 1.2556, 1.2572, 1.2542, 1.2566, 220),
    // Strong bearish displacement breaking structure downward
    makeCandle('2026-12-01T08:25:00Z', 1.2565, 1.2568, 1.2495, 1.2500, 480),
    makeCandle('2026-12-01T08:30:00Z', 1.2500, 1.2508, 1.2465, 1.2470, 390),
    makeCandle('2026-12-01T08:35:00Z', 1.2470, 1.2485, 1.2455, 1.2468, 260)
  ];

  const obs = detectOrderBlocks(candles, { pair: 'GBPUSD', currentPrice: 1.2468 });
  const supplyOb = obs.find((ob) => ob.type === 'BEARISH_ORDER_BLOCK' && ob.candleIndex === 4);
  assert.ok(supplyOb, 'Expected Bearish Order Block on last bullish candle index 4');
  assert.equal(supplyOb!.high, 1.2572, 'Supply upper boundary must equal origin candle HIGH');
  assert.equal(supplyOb!.low, 1.2542, 'Supply lower boundary must equal origin candle LOW');
  assert.equal(supplyOb!.zoneCategory, 'SUPPLY_DEMAND');

  const ms = makeMs('GBPUSD', 'M5', candles, 'BEARISH');
  const discovery = identifySupplyAndDemandZones(candles, ms, null, 1.2468);
  assert.ok(discovery.supplyZones.length >= 1, 'Must discover fresh supply zone');
  const matched = discovery.supplyZones.find((z) => z.high === 1.2572 && z.low === 1.2542);
  assert.ok(matched, 'Supply zone bounds must retain exact FULL_CANDLE origin high/low');
  assert.equal(matched!.direction, 'SELL');
  assert.equal(matched!.zoneCategory, 'SUPPLY_DEMAND');
});

// ---------------------------------------------------------------------------
// 2. Consolidation Base & Bearish Continuation Supply Zone
// ---------------------------------------------------------------------------
test('2. Detects consolidation base supply origin and continuation supply zone in established bearish trend', () => {
  const candles: Candle[] = [
    // Initial bearish impulse leg establishing downtrend
    makeCandle('2026-12-01T09:00:00Z', 1.2700, 1.2710, 1.2640, 1.2645, 340),
    makeCandle('2026-12-01T09:05:00Z', 1.2645, 1.2650, 1.2600, 1.2605, 310),
    makeCandle('2026-12-01T09:10:00Z', 1.2605, 1.2625, 1.2598, 1.2618, 130),
    // Tight 3-candle consolidation base before bearish continuation
    makeCandle('2026-12-01T09:15:00Z', 1.2618, 1.2630, 1.2610, 1.2622, 110),
    makeCandle('2026-12-01T09:20:00Z', 1.2622, 1.2634, 1.2614, 1.2620, 105),
    makeCandle('2026-12-01T09:25:00Z', 1.2620, 1.2638, 1.2615, 1.2632, 150),
    // Strong bearish continuation displacement breaking below prior swing low (1.2598)
    makeCandle('2026-12-01T09:30:00Z', 1.2631, 1.2633, 1.2540, 1.2545, 520),
    makeCandle('2026-12-01T09:35:00Z', 1.2545, 1.2555, 1.2515, 1.2520, 360)
  ];

  const ms = makeMs('GBPUSD', 'M5', candles, 'BEARISH');
  ms.trend = 'BEARISH';
  const obs = detectOrderBlocks(candles, { pair: 'GBPUSD', currentPrice: 1.2520, trend: 'BEARISH' });
  const supplyOb = obs.find((ob) => ob.type === 'BEARISH_ORDER_BLOCK' && (ob.candleIndex === 5 || ob.isContinuation));
  assert.ok(supplyOb, 'Expected bearish continuation / consolidation base supply order block');
  assert.equal(supplyOb!.zoneCategory, 'SUPPLY_DEMAND');
  assert.ok(
    supplyOb!.isContinuation || (supplyOb!.originBaseCount && supplyOb!.originBaseCount >= 2) || supplyOb!.causedBos,
    'Must classify continuation, consolidation base, or BOS origin'
  );
  assert.ok(supplyOb!.high >= 1.2638, 'Supply ceiling must cover full base/origin high');
});

// ---------------------------------------------------------------------------
// 3. Demand Zone Identification: last bearish candle / base + bullish displacement + BOS
// ---------------------------------------------------------------------------
test('3. Demand zone identifies last bearish candle (FULL_CANDLE) & bullish displacement causing BOS/CHOCH', () => {
  const candles: Candle[] = [
    makeCandle('2026-12-01T10:00:00Z', 1.1080, 1.1090, 1.1055, 1.1060, 130),
    makeCandle('2026-12-01T10:05:00Z', 1.1060, 1.1072, 1.1045, 1.1050, 120),
    makeCandle('2026-12-01T10:10:00Z', 1.1050, 1.1065, 1.1032, 1.1038, 120),
    // Last bearish origin candle: upper wick 1.1048, body 1.1038..1.1018, lower wick 1.1005
    makeCandle('2026-12-01T10:15:00Z', 1.1038, 1.1048, 1.1005, 1.1018, 250),
    // Strong bullish displacement breaking previous highs
    makeCandle('2026-12-01T10:20:00Z', 1.1020, 1.1110, 1.1016, 1.1105, 550),
    makeCandle('2026-12-01T10:25:00Z', 1.1105, 1.1135, 1.1098, 1.1130, 390),
    makeCandle('2026-12-01T10:30:00Z', 1.1130, 1.1145, 1.1120, 1.1138, 260)
  ];

  const ms = makeMs('EURUSD', 'M5', candles, 'BULLISH');
  const discovery = identifySupplyAndDemandZones(candles, ms, null, 1.1138);
  const demandOb = discovery.demandZones.find((z) => z.candleIndex === 3 && z.type === 'BULLISH_ORDER_BLOCK');
  assert.ok(demandOb, 'Expected Demand (Bullish OB) at index 3');
  assert.equal(demandOb!.low, 1.1005, 'Demand lower boundary must equal origin candle LOW');
  assert.equal(demandOb!.high, 1.1048, 'Demand upper boundary must equal origin candle HIGH');
  assert.equal(demandOb!.zoneBoundaryMode, 'FULL_CANDLE');
  assert.equal(demandOb!.zoneCategory, 'SUPPLY_DEMAND');
});

// ---------------------------------------------------------------------------
// 4. Multiple Valid Supply & Demand Zones + Strict S/R Separation + No Fabrication
// ---------------------------------------------------------------------------
test('4. Identifies multiple distinct Supply & Demand zones simultaneously, separates S/R levels, and never fabricates zones on flat markets', () => {
  const candles: Candle[] = [
    // Swing 1: Demand origin at idx 2 -> bullish rally
    makeCandle('2026-12-01T11:00:00Z', 1.2020, 1.2030, 1.2005, 1.2010, 110),
    makeCandle('2026-12-01T11:05:00Z', 1.2010, 1.2015, 1.1995, 1.2000, 120),
    makeCandle('2026-12-01T11:10:00Z', 1.2000, 1.2018, 1.1980, 1.1986, 260), // Demand 1
    makeCandle('2026-12-01T11:15:00Z', 1.1988, 1.2085, 1.1985, 1.2080, 520), // Bullish displacement 1
    makeCandle('2026-12-01T11:20:00Z', 1.2080, 1.2110, 1.2075, 1.2105, 320),
    // Pullback creating Demand 2 at idx 5
    makeCandle('2026-12-01T11:25:00Z', 1.2105, 1.2108, 1.2078, 1.2082, 180), // Demand 2
    makeCandle('2026-12-01T11:30:00Z', 1.2084, 1.2170, 1.2082, 1.2165, 500), // Bullish displacement 2
    // Top reversal creating Supply 1 at idx 7
    makeCandle('2026-12-01T11:35:00Z', 1.2165, 1.2195, 1.2158, 1.2190, 260), // Supply 1
    makeCandle('2026-12-01T11:40:00Z', 1.2188, 1.2190, 1.2110, 1.2115, 540), // Bearish displacement
    makeCandle('2026-12-01T11:45:00Z', 1.2115, 1.2125, 1.2095, 1.2100, 300)
  ];

  const ms = makeMs('EURUSD', 'M5', candles, 'SIDEWAYS');
  ms.supportZones = [{ priceMin: 1.2098, priceMax: 1.2102, touches: 2, strength: 3 }];
  ms.resistanceZones = [{ priceMin: 1.2175, priceMax: 1.2180, touches: 2, strength: 3 }];

  const discovery = identifySupplyAndDemandZones(candles, ms, null, 1.2100);
  assert.ok(discovery.supplyZones.length >= 1, 'Expected at least 1 Supply zone');
  assert.ok(discovery.demandZones.length >= 1, 'Expected at least 1 Demand zone');
  assert.ok(discovery.allZones.length >= 2, `Expected multiple distinct Supply/Demand zones, got ${discovery.allZones.length}`);
  assert.ok(
    discovery.allZones.every((z) => z.zoneCategory !== 'SUPPORT_RESISTANCE' && z.type !== 'SUPPORT' && z.type !== 'RESISTANCE'),
    'allZones must strictly exclude horizontal Support/Resistance lines'
  );
  assert.ok(discovery.srLevels.length >= 2, 'Horizontal S/R levels must be preserved separately in srLevels');

  // Flat/no-displacement candles must NOT fabricate zones
  const flatCandles: Candle[] = Array.from({ length: 12 }, (_, i) =>
    makeCandle(`2026-12-01T12:${String(i * 5).padStart(2, '0')}:00Z`, 1.1000, 1.1002, 1.0998, 1.1000, 50)
  );
  const flatMs = makeMs('EURUSD', 'M5', flatCandles, 'SIDEWAYS');
  const flatDiscovery = identifySupplyAndDemandZones(flatCandles, flatMs, null, 1.1000);
  assert.equal(flatDiscovery.allZones.length, 0, 'Must never fabricate Supply/Demand zones on flat consolidation without displacement');
});

// ---------------------------------------------------------------------------
// 5. Separation of Zone Marking & Trade Qualification (>=75% quality & gate compliance)
// ---------------------------------------------------------------------------
test('5. Quality gate enforces 75% threshold while structurally valid zones remain marked as Watch Only when NO_TRADE', () => {
  const belowThreshold = evaluateQualityGate({
    ruleScore: 66,
    marketStructure: { trend: 'BULLISH', htfTrend: 'BULLISH' },
    mandatoryRulesPassed: true,
    direction: 'BUY',
    slValid: true,
    tpValid: true,
    rrValid: true
  });
  assert.equal(belowThreshold.minRequired, 75, 'Default quality threshold must be 75%');
  assert.equal(belowThreshold.passed, false, 'Score < 75% must reject trade authorization');
  assert.equal(belowThreshold.action, 'NO_TRADE');

  const meetsThreshold = evaluateQualityGate({
    ruleScore: 76,
    marketStructure: { trend: 'BULLISH', htfTrend: 'BULLISH', bos: true },
    mandatoryRulesPassed: true,
    direction: 'BUY',
    slValid: true,
    tpValid: true,
    rrValid: true
  });
  assert.equal(meetsThreshold.passed, true, 'Score >= 75% with valid structure must pass quality gate');
  assert.equal(meetsThreshold.action, 'CONTINUE_TO_RISK');

  // Verify attachZoneDiscoveryContext preserves zone even when trade gate blocks execution
  const mockZone = {
    id: 'zone_test_1',
    type: 'BULLISH_ORDER_BLOCK' as const,
    direction: 'BUY' as const,
    high: 1.1048,
    low: 1.1005,
    invalidationLevel: 1.1000,
    strength: 85,
    createdAt: '2026-12-01T10:20:00Z',
    tapCount: 1,
    status: 'ZONE_TAPPED' as const,
    reasoning: 'Full-candle Demand zone'
  };
  const enriched = attachZoneDiscoveryContext(
    mockZone,
    { allZones: [mockZone], srLevels: [] },
    { qualified: false, qualityScore: 69, blockReason: 'Score 69% below 75% quality threshold' }
  );
  assert.equal(enriched.tradeQualified, false);
  assert.equal(enriched.tradeQualityScore, 69);
  assert.equal(enriched.high, 1.1048);
  assert.equal(enriched.low, 1.1005);
  assert.equal(enriched.markedZones?.length, 1);

  // Verify cron, scan, and start handlers wire up 75% threshold + preservation
  const cronSrc = fs.readFileSync('api/cron/market-watcher.ts', 'utf8');
  const scanSrc = fs.readFileSync('src/lib/watcher-handlers/scan.ts', 'utf8');
  const startSrc = fs.readFileSync('src/lib/watcher-handlers/start.ts', 'utf8');

  assert.match(cronSrc, /PRE_FILTER_MIN_SCORE\s*=\s*75/);
  assert.match(scanSrc, /PRE_FILTER_MIN_SCORE\s*=\s*75/);
  assert.match(scanSrc, /minQualityThreshold:\s*75/);
  assert.ok(cronSrc.includes('attachZoneDiscoveryContext') && scanSrc.includes('attachZoneDiscoveryContext') && startSrc.includes('attachZoneDiscoveryContext'));
  assert.match(cronSrc, /\[ZONE MARKED \/ TRADE NOT QUALIFIED\]/);
  assert.match(scanSrc, /\[ZONE MARKED \/ TRADE NOT QUALIFIED\]/);
});

// ---------------------------------------------------------------------------
// 6. Chart Projection Geometry: exact Y, origin-candle X, future extension & S/R separation
// ---------------------------------------------------------------------------
test('6. Chart projection anchors rectangles on origin candle, preserves exact high/low bounds, extends active zones into future space, and separates S/R lines', () => {
  const candles: Candle[] = [
    makeCandle('2026-12-01T08:00:00Z', 1.2510, 1.2520, 1.2500, 1.2515),
    makeCandle('2026-12-01T08:05:00Z', 1.2515, 1.2572, 1.2510, 1.2565), // Origin idx 1
    makeCandle('2026-12-01T08:10:00Z', 1.2565, 1.2568, 1.2480, 1.2485),
    makeCandle('2026-12-01T08:15:00Z', 1.2485, 1.2500, 1.2460, 1.2470),
    makeCandle('2026-12-01T08:20:00Z', 1.2470, 1.2490, 1.2450, 1.2475)
  ];

  const proj = computeChartZoneProjections({
    candles,
    zones: [
      {
        id: 'supply-active',
        type: 'BEARISH_ORDER_BLOCK',
        direction: 'SELL',
        high: 1.2572,
        low: 1.2542,
        status: 'WAITING_FOR_TAP',
        zoneSubType: 'BOS_ORIGIN',
        createdCandleTime: '2026-12-01T08:05:00Z',
        tradeQualified: false,
        tradeQualityScore: 68
      },
      {
        id: 'demand-invalid',
        type: 'BULLISH_ORDER_BLOCK',
        direction: 'BUY',
        high: 1.2470,
        low: 1.2450,
        status: 'INVALIDATED',
        candleIndex: 3
      }
    ],
    srLevels: [
      {
        id: 'sr-res-1',
        type: 'RESISTANCE',
        direction: 'SELL',
        high: 1.2560,
        low: 1.2556
      }
    ],
    width: 680,
    height: 280
  });

  assert.equal(proj.zoneRects.length, 2);
  assert.equal(proj.srLines.length, 1);

  const activeSupply = proj.zoneRects.find((r) => r.id === 'supply-active')!;
  const invalidDemand = proj.zoneRects.find((r) => r.id === 'demand-invalid')!;

  assert.equal(activeSupply.originIndex, 1, 'Origin candle timestamp must map to bar index 1');
  assert.equal(activeSupply.extendsToFuture, true, 'Active Supply zone must extend into future chart area');
  assert.equal(activeSupply.xEnd, proj.plotRight, 'Extended active zone must reach reserved right-hand future edge');
  assert.equal(activeSupply.subTypeLabel, 'BOS Origin');
  assert.equal(activeSupply.tradeQualified, false);

  assert.equal(invalidDemand.originIndex, 3);
  assert.equal(invalidDemand.extendsToFuture, false, 'Invalidated zone must stop at last historical candle edge');
  assert.equal(invalidDemand.xEnd, proj.candlePlotRight);
  assert.ok(activeSupply.y < invalidDemand.y, 'Higher Supply price must project higher on canvas (smaller SVG y)');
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
  console.log(`\nSupply & Demand Zone Rules Test Results: ${passed}/${tests.length} passed`);
}

runAll();
