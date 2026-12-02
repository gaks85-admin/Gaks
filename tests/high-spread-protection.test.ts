import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  evaluateHighSpreadGate,
  sendSpreadTelegramAlertOnce
} from '../src/lib/spread-protection.js';
import {
  calculateLiveSpread,
  getSpreadUnitSpec,
  normalizeSpreadProtectionSettings,
  resolveEffectiveMaxSpread,
  validateSpreadProtectionSettingsInput
} from '../src/lib/spread-units.js';
import {
  MarketDataGateway,
  parseTwelveDataQuotePayload
} from '../src/lib/market-data-gateway.js';
import { identifyMarkedZone } from '../src/lib/zone-engine.js';
import {
  checkAndIncrementGeminiBudget,
  STRICT_MAX_GEMINI_CALLS_PER_USER_PER_DAY
} from '../src/lib/gemini-budget-tracker.js';
import spreadSettingsHandler from '../src/lib/watcher-handlers/spread-settings.js';

type AsyncTestFn = () => void | Promise<void>;

const tests: Array<{ name: string; fn: AsyncTestFn }> = [];

function test(name: string, fn: AsyncTestFn) {
  tests.push({ name, fn });
}

function makeFreshQuote(bid: number, ask: number, nowMs = Date.now(), ageMs = 2_000) {
  return {
    available: true,
    symbol: 'TEST',
    bid,
    ask,
    quoteTimestampMs: nowMs - ageMs,
    source: 'twelve_data' as const
  };
}

// ---------------------------------------------------------------------------
// 1. Feature disabled: existing behaviour remains unchanged
// ---------------------------------------------------------------------------
test('1. Feature disabled: existing behaviour remains unchanged (default disabled & zero quote requests)', async () => {
  let quoteCalls = 0;

  // Existing user with no spread columns set at all
  const legacyPrefs = { user_id: 'user-legacy', capital: '$1,000', risk_reward: '1:2' };
  const normalized = normalizeSpreadProtectionSettings(legacyPrefs);
  assert.equal(normalized.enabled, false);
  assert.equal(normalized.defaultMaxSpread, 2.0);
  assert.deepEqual(normalized.symbolSpreadLimits, {});

  const outcome = await evaluateHighSpreadGate({
    userId: 'user-legacy',
    watcherId: 'watcher-1',
    symbol: 'EURUSD',
    prefsRecord: legacyPrefs,
    quoteFetcher: async () => {
      quoteCalls++;
      return makeFreshQuote(1.085, 1.095); // would fail if enabled
    }
  });

  assert.equal(outcome.status, 'DISABLED');
  assert.equal(outcome.allowed, true);
  assert.equal(outcome.userMessage, null);
  assert.equal(outcome.auditRecord, null);
  assert.equal(quoteCalls, 0);
});

// ---------------------------------------------------------------------------
// 2. Spread below configured maximum: trade can continue through normal evaluation
// ---------------------------------------------------------------------------
test('2. Spread below configured maximum: trade is allowed to continue normal evaluation', async () => {
  const nowMs = 1_760_000_000_000;
  const prefs = {
    high_spread_protection_enabled: true,
    max_spread_pips: 2.0,
    symbol_spread_limits: {}
  };

  const outcome = await evaluateHighSpreadGate({
    userId: 'user-a',
    watcherId: 'watcher-a',
    symbol: 'EURUSD',
    prefsRecord: prefs,
    nowMs,
    quoteFetcher: async () => makeFreshQuote(1.08500, 1.08512, nowMs) // 1.2 pips
  });

  assert.equal(outcome.status, 'ALLOWED');
  assert.equal(outcome.allowed, true);
  assert.equal(outcome.userMessage, null);
  assert.ok(outcome.auditRecord);
  assert.equal(outcome.auditRecord!.spread, 1.2);
  assert.equal(outcome.auditRecord!.spreadUnit, 'pips');
  assert.equal(outcome.auditRecord!.maxAllowedSpread, 2.0);
});

// ---------------------------------------------------------------------------
// 3. Spread exactly at maximum: trade is allowed
// ---------------------------------------------------------------------------
test('3. Spread exactly at configured maximum: trade is allowed (inclusive <= boundary)', async () => {
  const nowMs = 1_760_000_000_000;
  const prefs = {
    high_spread_protection_enabled: true,
    max_spread_pips: 2.0,
    symbol_spread_limits: {}
  };

  // 1.08520 - 1.08500 = 0.0002000000000002 -> IEEE 754 drift must round to exact 2.0 pips
  const outcome = await evaluateHighSpreadGate({
    userId: 'user-a',
    watcherId: 'watcher-a',
    symbol: 'EURUSD',
    prefsRecord: prefs,
    nowMs,
    quoteFetcher: async () => makeFreshQuote(1.08500, 1.08520, nowMs)
  });

  assert.equal(outcome.status, 'ALLOWED');
  assert.equal(outcome.allowed, true);
  assert.equal(outcome.auditRecord?.spread, 2.0);
  assert.equal(outcome.auditRecord?.maxAllowedSpread, 2.0);
});

// ---------------------------------------------------------------------------
// 4. Spread above maximum: trade is blocked + concise notification + full audit record
// ---------------------------------------------------------------------------
test('4. Spread above configured maximum: trade is blocked with BLOCKED_HIGH_SPREAD and concise notification', async () => {
  const nowMs = 1_760_000_000_000;
  const prefs = {
    high_spread_protection_enabled: true,
    max_spread_pips: 2.0,
    symbol_spread_limits: {}
  };

  const outcome = await evaluateHighSpreadGate({
    userId: 'user-a',
    watcherId: 'watcher-block-1',
    symbol: 'GBPUSD',
    prefsRecord: prefs,
    nowMs,
    quoteFetcher: async () => makeFreshQuote(1.31500, 1.31528, nowMs) // 2.8 pips
  });

  assert.equal(outcome.status, 'BLOCKED_HIGH_SPREAD');
  assert.equal(outcome.allowed, false);
  assert.equal(
    outcome.userMessage,
    'Trade skipped: Current spread (2.8 pips) exceeds your 2.0-pip limit. Continuing market monitoring.'
  );
  assert.ok(outcome.auditRecord);
  assert.equal(outcome.auditRecord!.symbol, 'GBPUSD');
  assert.equal(outcome.auditRecord!.bid, 1.315);
  assert.equal(outcome.auditRecord!.ask, 1.31528);
  assert.equal(outcome.auditRecord!.spread, 2.8);
  assert.equal(outcome.auditRecord!.maxAllowedSpread, 2.0);
  assert.equal(outcome.auditRecord!.watcherId, 'watcher-block-1');
  assert.equal(outcome.auditRecord!.userId, 'user-a');
  assert.ok(outcome.auditRecord!.timestamp);
  assert.ok(outcome.auditRecord!.reason.includes('2.8'));
});

// ---------------------------------------------------------------------------
// 5. Missing bid/ask with protection enabled: entry is blocked + cooldown avoids hammering
// ---------------------------------------------------------------------------
test('5. Missing bid/ask with protection enabled: entry is blocked (SPREAD_DATA_UNAVAILABLE) and avoids repeated calls', async () => {
  const nowMs = 1_760_000_000_000;
  const parsed = parseTwelveDataQuotePayload(
    { symbol: 'EUR/USD', close: '1.08500', high: '1.08800', low: '1.08200', timestamp: Math.floor(nowMs / 1000) },
    'EURUSD',
    { nowMs }
  );
  assert.equal(parsed.available, false);
  assert.equal(parsed.errorType, 'BID_ASK_UNAVAILABLE');

  const outcome = await evaluateHighSpreadGate({
    userId: 'user-a',
    watcherId: 'watcher-missing',
    symbol: 'EURUSD',
    prefsRecord: { high_spread_protection_enabled: true, max_spread_pips: 2.0 },
    nowMs,
    quoteFetcher: async () => parsed
  });

  assert.equal(outcome.status, 'SPREAD_DATA_UNAVAILABLE');
  assert.equal(outcome.allowed, false);
  assert.equal(
    outcome.userMessage,
    'Trade paused: Live spread data is temporarily unavailable. Continuing market monitoring.'
  );

  // Verify MarketDataGateway caches unavailable responses briefly so external API is not hammered
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  const gateway = new MarketDataGateway();
  try {
    globalThis.fetch = (async () => {
      fetchCalls++;
      return new Response(
        JSON.stringify({ symbol: 'BTC/USD', close: '95000', timestamp: Math.floor(Date.now() / 1000) }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as any;

    const first = await gateway.fetchLiveQuote('BTCUSD', { apiKeyOverride: 'test-td-key', nowMs });
    const second = await gateway.fetchLiveQuote('BTCUSD', { apiKeyOverride: 'test-td-key', nowMs: nowMs + 1000 });
    assert.equal(first.available, false);
    assert.equal(second.available, false);
    assert.equal(fetchCalls, 1, 'Unavailable quote cooldown cache must prevent duplicate remote calls');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// ---------------------------------------------------------------------------
// 6. Invalid bid/ask: entry is blocked (zero, negative, NaN, ask <= bid, missing timestamp)
// ---------------------------------------------------------------------------
test('6. Invalid bid/ask (<= 0, crossed ask <= bid, NaN, or missing timestamp): entry is blocked', async () => {
  const nowMs = 1_760_000_000_000;
  const invalidInputs = [
    { bid: 0, ask: 1.085, quoteTimestampMs: nowMs },
    { bid: -1.085, ask: 1.086, quoteTimestampMs: nowMs },
    { bid: 1.085, ask: 1.085, quoteTimestampMs: nowMs }, // zero spread (ask == bid)
    { bid: 1.086, ask: 1.085, quoteTimestampMs: nowMs }, // crossed quote (ask < bid)
    { bid: Number.NaN, ask: 1.085, quoteTimestampMs: nowMs },
    { bid: 1.085, ask: 1.0852, quoteTimestampMs: null } // missing quote freshness timestamp
  ];

  for (const sample of invalidInputs) {
    const calc = calculateLiveSpread({
      symbol: 'EURUSD',
      bid: sample.bid,
      ask: sample.ask,
      quoteTimestampMs: sample.quoteTimestampMs,
      nowMs
    });
    assert.equal(calc.valid, false);
    assert.equal(calc.errorType, 'INVALID_QUOTE');

    const gate = await evaluateHighSpreadGate({
      userId: 'user-a',
      watcherId: 'watcher-invalid',
      symbol: 'EURUSD',
      prefsRecord: { high_spread_protection_enabled: true, max_spread_pips: 2.0 },
      nowMs,
      quoteFetcher: async () => ({
        available: true,
        symbol: 'EURUSD',
        bid: sample.bid,
        ask: sample.ask,
        quoteTimestampMs: sample.quoteTimestampMs,
        source: 'twelve_data'
      })
    });
    assert.equal(gate.status, 'SPREAD_DATA_UNAVAILABLE');
    assert.equal(gate.allowed, false);
  }
});

// ---------------------------------------------------------------------------
// 7. Stale quote: entry is blocked
// ---------------------------------------------------------------------------
test('7. Stale quote: entry is blocked as SPREAD_DATA_UNAVAILABLE', async () => {
  const nowMs = 1_760_000_000_000;
  const staleAgeMs = 90_000; // 90s > 30s default freshness window

  const calc = calculateLiveSpread({
    symbol: 'EURUSD',
    bid: 1.08500,
    ask: 1.08510,
    quoteTimestampMs: nowMs - staleAgeMs,
    nowMs,
    maxQuoteAgeMs: 30_000
  });
  assert.equal(calc.valid, false);
  assert.equal(calc.errorType, 'STALE_QUOTE');

  const parsed = parseTwelveDataQuotePayload(
    {
      symbol: 'EUR/USD',
      bid: '1.08500',
      ask: '1.08510',
      timestamp: Math.floor((nowMs - staleAgeMs) / 1000)
    },
    'EURUSD',
    { nowMs, maxQuoteAgeMs: 30_000 }
  );
  assert.equal(parsed.available, false);
  assert.equal(parsed.errorType, 'STALE_QUOTE');

  const gate = await evaluateHighSpreadGate({
    userId: 'user-a',
    watcherId: 'watcher-stale',
    symbol: 'EURUSD',
    prefsRecord: { high_spread_protection_enabled: true, max_spread_pips: 2.0 },
    nowMs,
    quoteFetcher: async () => parsed
  });
  assert.equal(gate.status, 'SPREAD_DATA_UNAVAILABLE');
  assert.equal(gate.allowed, false);
});

// ---------------------------------------------------------------------------
// 8. USDJPY pip conversion (+ symbol-specific non-forex units)
// ---------------------------------------------------------------------------
test('8. USDJPY pip conversion (0.01 pip size) and instrument-specific unit precision', async () => {
  const nowMs = 1_760_000_000_000;
  const usdjpySpec = getSpreadUnitSpec('USDJPY');
  assert.equal(usdjpySpec.unitSize, 0.01);
  assert.equal(usdjpySpec.unitLabel, 'pips');

  const usdjpyCalc = calculateLiveSpread({
    symbol: 'USD/JPY',
    bid: 150.000,
    ask: 150.025,
    quoteTimestampMs: nowMs - 1_000,
    nowMs
  });
  assert.equal(usdjpyCalc.valid, true);
  assert.equal(usdjpyCalc.convertedSpread, 2.5);

  // Also verify Metals (XAUUSD: 0.01 pips) & Indices (NAS100: 1.0 pts) + symbol-specific limit resolution
  const nas100Spec = getSpreadUnitSpec('NAS100');
  assert.equal(nas100Spec.unitSize, 1.0);
  assert.equal(nas100Spec.unitLabel, 'pts');

  const prefs = normalizeSpreadProtectionSettings({
    high_spread_protection_enabled: true,
    max_spread_pips: 2.0,
    symbol_spread_limits: { USDJPY: 3.0, NAS100: 6.0 }
  });
  const jpyLimit = resolveEffectiveMaxSpread('USDJPY', prefs);
  assert.equal(jpyLimit.maxAllowedSpread, 3.0);
  assert.equal(jpyLimit.usedSymbolSpecificLimit, true);

  const nasGate = await evaluateHighSpreadGate({
    userId: 'user-a',
    watcherId: 'watcher-nas',
    symbol: 'NAS100',
    prefsRecord: {
      high_spread_protection_enabled: true,
      max_spread_pips: 2.0,
      symbol_spread_limits: { NAS100: 6.0 }
    },
    nowMs,
    quoteFetcher: async () => makeFreshQuote(20_100.0, 20_104.5, nowMs) // 4.5 pts <= 6.0 pts
  });
  assert.equal(nasGate.status, 'ALLOWED');
  assert.equal(nasGate.auditRecord?.spread, 4.5);
  assert.equal(nasGate.auditRecord?.spreadUnit, 'pts');
});

// ---------------------------------------------------------------------------
// 9. EURUSD pip conversion
// ---------------------------------------------------------------------------
test('9. EURUSD pip conversion (0.0001 pip size)', () => {
  const nowMs = 1_760_000_000_000;
  const spec = getSpreadUnitSpec('EURUSD');
  assert.equal(spec.unitSize, 0.0001);
  assert.equal(spec.unitLabel, 'pips');

  const calc = calculateLiveSpread({
    symbol: 'EUR/USD',
    bid: 1.08500,
    ask: 1.08528,
    quoteTimestampMs: nowMs - 1_000,
    nowMs
  });
  assert.equal(calc.valid, true);
  assert.equal(calc.convertedSpread, 2.8);
});

// ---------------------------------------------------------------------------
// 10. Different users have isolated settings & server-side security controls
// ---------------------------------------------------------------------------
test('10. Different users have isolated settings, RLS policy coverage, and auth/input guards', async () => {
  const nowMs = 1_760_000_000_000;
  const quote = makeFreshQuote(1.08500, 1.08525, nowMs); // 2.5 pips

  const userAPrefs = {
    high_spread_protection_enabled: true,
    max_spread_pips: 1.5,
    symbol_spread_limits: {}
  };
  const userBPrefs = {
    high_spread_protection_enabled: false,
    max_spread_pips: 5.0,
    symbol_spread_limits: {}
  };
  const userCPrefs = {
    high_spread_protection_enabled: true,
    max_spread_pips: 3.0,
    symbol_spread_limits: {}
  };

  const [resA, resB, resC] = await Promise.all([
    evaluateHighSpreadGate({ userId: 'user-a', watcherId: 'w-a', symbol: 'EURUSD', prefsRecord: userAPrefs, nowMs, quoteFetcher: async () => quote }),
    evaluateHighSpreadGate({ userId: 'user-b', watcherId: 'w-b', symbol: 'EURUSD', prefsRecord: userBPrefs, nowMs, quoteFetcher: async () => quote }),
    evaluateHighSpreadGate({ userId: 'user-c', watcherId: 'w-c', symbol: 'EURUSD', prefsRecord: userCPrefs, nowMs, quoteFetcher: async () => quote })
  ]);

  assert.equal(resA.status, 'BLOCKED_HIGH_SPREAD');
  assert.equal(resA.allowed, false);
  assert.equal(resB.status, 'DISABLED');
  assert.equal(resB.allowed, true);
  assert.equal(resC.status, 'ALLOWED');
  assert.equal(resC.allowed, true);

  // Verify unauthenticated spread-settings call returns 401
  const mockRes = () => {
    const out: any = { statusCode: 200, body: null };
    out.setHeader = () => out;
    out.status = (code: number) => {
      out.statusCode = code;
      return out;
    };
    out.json = (payload: any) => {
      out.body = payload;
      return out;
    };
    out.end = () => out;
    return out;
  };

  const unauthRes = mockRes();
  await spreadSettingsHandler({ method: 'GET', headers: {} }, unauthRes);
  assert.equal(unauthRes.statusCode, 401);

  // Verify server validator rejects bad inputs
  assert.equal(validateSpreadProtectionSettingsInput({ high_spread_protection_enabled: true, max_spread_pips: -1 }).valid, false);
  assert.equal(validateSpreadProtectionSettingsInput({ high_spread_protection_enabled: true, max_spread_pips: 0 }).valid, false);
  assert.equal(validateSpreadProtectionSettingsInput({ high_spread_protection_enabled: 'yes', max_spread_pips: 2 }).valid, false);

  // Verify RLS and SQL schema enforce auth.uid() = user_id & safe defaults
  const migrationSql = fs.readFileSync(path.join(process.cwd(), 'supabase/migration_high_spread_protection.sql'), 'utf8');
  assert.ok(migrationSql.includes('high_spread_protection_enabled BOOLEAN NOT NULL DEFAULT FALSE'));
  assert.ok(migrationSql.includes('ENABLE ROW LEVEL SECURITY'));
  assert.ok(migrationSql.includes('auth.uid() = user_id'));
});

// ---------------------------------------------------------------------------
// 11. High spread does not suppress valid zone discovery
// ---------------------------------------------------------------------------
test('11. High spread does not suppress valid zone discovery or emit NO_DISTINCT_ZONE_FOUND', async () => {
  const nowMs = 1_760_000_000_000;

  const candles = [
    { timestamp: '2026-11-18T04:00:00.000Z', open: 1.3250, high: 1.3260, low: 1.3248, close: 1.3258, volume: 100 },
    { timestamp: '2026-11-18T05:00:00.000Z', open: 1.3258, high: 1.3259, low: 1.3210, close: 1.3215, volume: 500 },
    { timestamp: '2026-11-18T06:00:00.000Z', open: 1.3215, high: 1.3220, low: 1.3190, close: 1.3195, volume: 120 },
    { timestamp: '2026-11-18T07:00:00.000Z', open: 1.3195, high: 1.3205, low: 1.3185, close: 1.3192, volume: 100 },
    { timestamp: '2026-11-18T08:00:00.000Z', open: 1.3192, high: 1.3200, low: 1.3180, close: 1.3188, volume: 100 }
  ];

  const marketStructure: any = {
    trend: 'BEARISH',
    pair: 'GBPUSD',
    timeframe: 'H1',
    swingHighs: [],
    swingLows: [],
    supportZones: [],
    resistanceZones: [],
    fairValueGaps: [],
    liquiditySweeps: [],
    volatilityInformation: { atr: 0.0008, volatility: 'NORMAL' },
    volumeInformation: { volumeSpike: false, currentVolume: 100, averageVolume: 100 },
    htfTrend: 'BEARISH',
    htfTimeframe: 'H4'
  };

  const zoneResult = identifyMarkedZone(candles, marketStructure, null, 1.3252);

  assert.ok(zoneResult, 'Zone discovery engine must identify valid structural zone independently of spread');
  assert.equal(zoneResult!.direction, 'SELL');
  assert.ok(zoneResult!.high > zoneResult!.low);

  const spreadOutcome = await evaluateHighSpreadGate({
    userId: 'user-a',
    watcherId: 'watcher-zone',
    symbol: 'GBPUSD',
    prefsRecord: { high_spread_protection_enabled: true, max_spread_pips: 1.5 },
    nowMs,
    quoteFetcher: async () => makeFreshQuote(1.32500, 1.32540, nowMs) // 4.0 pips
  });

  assert.equal(spreadOutcome.status, 'BLOCKED_HIGH_SPREAD');
  assert.notEqual(spreadOutcome.status as string, 'NO_DISTINCT_ZONE_FOUND');
});

// ---------------------------------------------------------------------------
// 12. High spread does not delete existing unmitigated zones
// ---------------------------------------------------------------------------
test('12. High spread does not delete or clear existing unmitigated zones in cron or manual scan', () => {
  const scanSource = fs.readFileSync(path.join(process.cwd(), 'src/lib/watcher-handlers/scan.ts'), 'utf8');
  const cronSource = fs.readFileSync(path.join(process.cwd(), 'api/cron/market-watcher.ts'), 'utf8');

  // Verify spread gate block branch in scan.ts updates ONLY last_scan_at/updated_at and does NOT clear zone_data or call recordRejectedZone
  const scanGateIdx = scanSource.indexOf('AUTHORITATIVE HIGH SPREAD PROTECTION GATE');
  const scanNewsIdx = scanSource.indexOf('ECONOMIC NEWS GATE', scanGateIdx);
  assert.ok(scanGateIdx > 0 && scanNewsIdx > scanGateIdx);
  const scanGateSection = scanSource.slice(scanGateIdx, scanNewsIdx);

  assert.ok(!scanGateSection.includes('zone_data: null'));
  assert.ok(!scanGateSection.includes('zone_status:'));
  assert.ok(!scanGateSection.includes('recordRejectedZone'));
  assert.ok(!scanGateSection.includes('NO_DISTINCT_ZONE_FOUND'));
  assert.ok(scanGateSection.includes('zone: currentZone'), 'Manual scan response must continue returning currentZone when spread blocks trade');

  // Verify spread gate block branch in cron preserves zone_data / zone_status / activeZonesMemoryMap
  const cronGateIdx = cronSource.indexOf('AUTHORITATIVE HIGH SPREAD PROTECTION GATE');
  const cronNewsIdx = cronSource.indexOf('STAGE 5 HARDENING: ECONOMIC NEWS GATE', cronGateIdx);
  assert.ok(cronGateIdx > 0 && cronNewsIdx > cronGateIdx);
  const cronGateSection = cronSource.slice(cronGateIdx, cronNewsIdx);

  assert.ok(!cronGateSection.includes('zone_data: null'));
  assert.ok(!cronGateSection.includes('zone_status:'));
  assert.ok(!cronGateSection.includes('recordRejectedZone'));
  assert.ok(!cronGateSection.includes('activeZonesMemoryMap.delete'));
  assert.ok(!cronGateSection.includes('NO_DISTINCT_ZONE_FOUND'));
});

// ---------------------------------------------------------------------------
// 13. Cron and manual scans enforce identical spread rules
// ---------------------------------------------------------------------------
test('13. Cron and manual scans enforce identical shared spread gate rules before downstream gates', () => {
  const scanSource = fs.readFileSync(path.join(process.cwd(), 'src/lib/watcher-handlers/scan.ts'), 'utf8');
  const cronSource = fs.readFileSync(path.join(process.cwd(), 'api/cron/market-watcher.ts'), 'utf8');

  assert.ok(scanSource.includes("evaluateHighSpreadGate"), 'scan.ts must invoke evaluateHighSpreadGate');
  assert.ok(cronSource.includes("evaluateHighSpreadGate"), 'cron market-watcher.ts must invoke evaluateHighSpreadGate');

  // Ensure both invoke the spread gate strictly BEFORE news, prop-firm, and signal registration/dispatch
  assert.ok(
    scanSource.indexOf('evaluateHighSpreadGate({') < scanSource.indexOf('evaluateEconomicNewsGate({'),
    'scan.ts must enforce spread gate before Economic News Gate'
  );
  assert.ok(
    cronSource.indexOf('evaluateHighSpreadGate({') < cronSource.indexOf('evaluateEconomicNewsGate({'),
    'cron must enforce spread gate before Economic News Gate'
  );
  assert.ok(
    cronSource.indexOf('evaluateHighSpreadGate({') < cronSource.indexOf('evaluateWatcherPropFirmGate({'),
    'cron must enforce spread gate before Prop Firm Gate'
  );
});

// ---------------------------------------------------------------------------
// 14. A blocked trade never reaches signal dispatch (+ deduped user alert)
// ---------------------------------------------------------------------------
test('14. A blocked trade never reaches signal dispatch or active trade creation and sends deduped clean notice', async () => {
  const cronSource = fs.readFileSync(path.join(process.cwd(), 'api/cron/market-watcher.ts'), 'utf8');
  const cronGateIdx = cronSource.indexOf('AUTHORITATIVE HIGH SPREAD PROTECTION GATE');
  const cronAfterGateIdx = cronSource.indexOf('STAGE 5 HARDENING: ECONOMIC NEWS GATE', cronGateIdx);
  const cronGateSection = cronSource.slice(cronGateIdx, cronAfterGateIdx);

  // Early return guarantees registerSignal / dispatchTradeAlert / trade_status='ACTIVE' are unreachable on !allowed
  assert.ok(cronGateSection.includes('if (!spreadGateOutcome.allowed)'));
  assert.ok(cronGateSection.includes('return;'));
  assert.ok(!cronGateSection.includes('registerSignal('));
  assert.ok(!cronGateSection.includes('dispatchTradeAlert('));
  assert.ok(!cronGateSection.includes('executeTrade('));
  assert.ok(cronSource.indexOf('registerSignal(', cronGateIdx) > cronGateIdx);

  // Verify Telegram notice deduplication & concise non-diagnostic copy
  const sentMessages: string[] = [];
  const dedupSend = async (_chatId: string | number, msg: string) => {
    sentMessages.push(msg);
    return true;
  };
  const nowMs = 1_760_000_000_000;
  const firstSent = await sendSpreadTelegramAlertOnce({
    watcherId: 'watcher-dedup-1',
    status: 'BLOCKED_HIGH_SPREAD',
    candleTimestamp: '2026-11-18T12:00:00Z',
    chatId: '123456',
    message: 'Trade skipped: Current spread (2.8 pips) exceeds your 2.0-pip limit. Continuing market monitoring.',
    sendFn: dedupSend,
    nowMs
  });
  const secondSent = await sendSpreadTelegramAlertOnce({
    watcherId: 'watcher-dedup-1',
    status: 'BLOCKED_HIGH_SPREAD',
    candleTimestamp: '2026-11-18T12:00:00Z',
    chatId: '123456',
    message: 'Trade skipped: Current spread (2.8 pips) exceeds your 2.0-pip limit. Continuing market monitoring.',
    sendFn: dedupSend,
    nowMs: nowMs + 60_000
  });

  assert.equal(firstSent, true);
  assert.equal(secondSent, false, 'Repeated blocked scans in same candle window must not spam Telegram');
  assert.equal(sentMessages.length, 1);
  assert.ok(!sentMessages[0].includes('Error:'));
  assert.ok(!sentMessages[0].includes('at '));
});

// ---------------------------------------------------------------------------
// 15. Gemini quotas are unaffected
// ---------------------------------------------------------------------------
test('15. Gemini quotas are unaffected and spread checking invokes zero Gemini calls', async () => {
  assert.equal(STRICT_MAX_GEMINI_CALLS_PER_USER_PER_DAY, 10);

  const spreadUnitsSrc = fs.readFileSync(path.join(process.cwd(), 'src/lib/spread-units.ts'), 'utf8');
  const spreadProtSrc = fs.readFileSync(path.join(process.cwd(), 'src/lib/spread-protection.ts'), 'utf8');
  assert.ok(!spreadUnitsSrc.includes('generativelanguage') && !spreadUnitsSrc.includes('GoogleGenAI'));
  assert.ok(!spreadProtSrc.includes('generativelanguage') && !spreadProtSrc.includes('GoogleGenAI'));

  const mockDbFailSupabase = {
    from: () => ({
      select: () => {
        const b: any = {
          eq: () => b,
          maybeSingle: async () => ({ data: null, error: { code: 'PGRST205', message: 'missing' } })
        };
        return b;
      },
      upsert: async () => ({ error: { code: 'PGRST205', message: 'missing' } })
    })
  } as any;

  const testUser = `spread_quota_${Date.now()}`;
  for (let i = 1; i <= 10; i++) {
    const r = await checkAndIncrementGeminiBudget(mockDbFailSupabase, testUser, 'user@example.com');
    assert.equal(r.allowed, true);
    assert.equal(r.maxLimit, 10);
  }
  const blocked11 = await checkAndIncrementGeminiBudget(mockDbFailSupabase, testUser, 'user@example.com');
  assert.equal(blocked11.allowed, false);
  assert.equal(blocked11.maxLimit, 10);
});

async function main() {
  console.log('=== HIGH SPREAD PROTECTION REGRESSION SUITE (15 TESTS) ===');
  let passed = 0;
  let failed = 0;

  for (const t of tests) {
    try {
      await t.fn();
      console.log(`✅ PASS: ${t.name}`);
      passed++;
    } catch (err) {
      console.error(`❌ FAIL: ${t.name}`);
      console.error(err);
      failed++;
      process.exitCode = 1;
    }
  }

  console.log(`\nSummary: ${passed}/${tests.length} passed, ${failed} failed.`);
}

main();
