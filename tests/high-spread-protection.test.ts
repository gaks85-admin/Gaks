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
  tryGetSpreadUnitSpec,
  validateSpreadProtectionSettingsInput
} from '../src/lib/spread-units.js';
import {
  MarketDataGateway,
  normalizeProviderTimestampMs,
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
      last_update_at: Math.floor((nowMs - staleAgeMs) / 1000)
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

// ---------------------------------------------------------------------------
// 16. Fresh quote with valid update timestamp (ISO UTC, offset, Unix s/ms, WS tick)
// ---------------------------------------------------------------------------
test('16. Quote freshness: accepts verified last_update_at across UTC, offset, and Unix formats + WS price tick', async () => {
  const nowMs = Date.parse('2026-12-02T12:00:30.000Z');
  const fiveSecondsAgoIso = '2026-12-02 12:00:25';
  const fiveSecondsAgoOffset = '2026-12-02T13:00:25+01:00'; // same UTC instant
  const fiveSecondsAgoUnixSec = Math.floor((nowMs - 5_000) / 1000);
  const fiveSecondsAgoUnixMs = nowMs - 5_000;

  assert.equal(normalizeProviderTimestampMs(fiveSecondsAgoIso), nowMs - 5_000);
  assert.equal(normalizeProviderTimestampMs(fiveSecondsAgoOffset), nowMs - 5_000);
  assert.equal(normalizeProviderTimestampMs(fiveSecondsAgoUnixSec), nowMs - 5_000);
  assert.equal(normalizeProviderTimestampMs(fiveSecondsAgoUnixMs), nowMs - 5_000);

  for (const tsVal of [fiveSecondsAgoIso, fiveSecondsAgoOffset, fiveSecondsAgoUnixSec, fiveSecondsAgoUnixMs]) {
    const parsed = parseTwelveDataQuotePayload(
      { symbol: 'EUR/USD', bid: '1.08500', ask: '1.08515', last_update_at: tsVal },
      'EURUSD',
      { nowMs }
    );
    assert.equal(parsed.available, true);
    assert.equal(parsed.quoteTimestampSource, 'last_update_at');
    assert.equal(parsed.quoteTimestampMs, nowMs - 5_000);
  }

  // Verified WebSocket price tick event without OHLC bar fields is accepted
  const wsTick = parseTwelveDataQuotePayload(
    { event: 'price', symbol: 'EUR/USD', bid: 1.0850, ask: 1.08514, timestamp: fiveSecondsAgoUnixSec },
    'EURUSD',
    { nowMs }
  );
  assert.equal(wsTick.available, true);
  assert.equal(wsTick.quoteTimestampSource, 'timestamp');
});

// ---------------------------------------------------------------------------
// 17. Stale quote with verified update timestamp > 30s
// ---------------------------------------------------------------------------
test('17. Quote freshness: rejects stale last_update_at (> 30s) safely as STALE_QUOTE', async () => {
  const nowMs = Date.parse('2026-12-02T12:01:00.000Z');
  const parsed = parseTwelveDataQuotePayload(
    {
      symbol: 'GBP/USD',
      bid: '1.31500',
      ask: '1.31512',
      last_update_at: '2026-12-02 12:00:10' // 50s old > 30s limit
    },
    'GBPUSD',
    { nowMs, maxQuoteAgeMs: 30_000 }
  );

  assert.equal(parsed.available, false);
  assert.equal(parsed.errorType, 'STALE_QUOTE');
  assert.ok(parsed.reason?.includes('stale'));

  const gate = await evaluateHighSpreadGate({
    userId: 'user-stale-rep',
    watcherId: 'w-stale-rep',
    symbol: 'GBPUSD',
    prefsRecord: { high_spread_protection_enabled: true, max_spread_pips: 2.0 },
    nowMs,
    quoteFetcher: async () => parsed
  });
  assert.equal(gate.status, 'SPREAD_DATA_UNAVAILABLE');
  assert.equal(gate.allowed, false);
});

// ---------------------------------------------------------------------------
// 18. Missing update timestamp (only REST candle/interval timestamp present)
// ---------------------------------------------------------------------------
test('18. Quote freshness: rejects REST /quote having ONLY candle/interval timestamp without update timestamp', async () => {
  const nowMs = Date.parse('2026-12-02T12:00:15.000Z');
  const parsed = parseTwelveDataQuotePayload(
    {
      symbol: 'EUR/USD',
      bid: '1.08500',
      ask: '1.08510',
      open: '1.08480',
      high: '1.08550',
      low: '1.08450',
      close: '1.08505',
      timestamp: Math.floor((nowMs - 2_000) / 1000),
      datetime: '2026-12-02 12:00:00'
    },
    'EURUSD',
    { nowMs }
  );

  assert.equal(parsed.available, false);
  assert.equal(parsed.errorType, 'INVALID_QUOTE');
  assert.ok(parsed.reason?.includes('candle/interval timestamp'));

  const gate = await evaluateHighSpreadGate({
    userId: 'user-missing-upd',
    watcherId: 'w-missing-upd',
    symbol: 'EURUSD',
    prefsRecord: { high_spread_protection_enabled: true, max_spread_pips: 2.0 },
    nowMs,
    quoteFetcher: async () => parsed
  });
  assert.equal(gate.status, 'SPREAD_DATA_UNAVAILABLE');
  assert.equal(gate.allowed, false);
});

// ---------------------------------------------------------------------------
// 19. Invalid quote-update timestamps (malformed, date-only, zero, negative)
// ---------------------------------------------------------------------------
test('19. Quote freshness: rejects malformed, date-only, zero, and negative update timestamps', () => {
  const nowMs = Date.parse('2026-12-02T12:00:30.000Z');
  const badTimestamps: unknown[] = ['not-a-timestamp', '2026-12-02', 0, -1760000000, '9999-99-99 00:00:00'];

  for (const badTs of badTimestamps) {
    assert.equal(normalizeProviderTimestampMs(badTs), null, `Expected invalid timestamp to normalize null: ${String(badTs)}`);
    const parsed = parseTwelveDataQuotePayload(
      { symbol: 'EUR/USD', bid: '1.08500', ask: '1.08510', last_update_at: badTs },
      'EURUSD',
      { nowMs }
    );
    assert.equal(parsed.available, false);
    assert.equal(parsed.errorType, 'INVALID_QUOTE');
  }
});

// ---------------------------------------------------------------------------
// 20. Future-dated quote-update timestamp
// ---------------------------------------------------------------------------
test('20. Quote freshness: rejects future-dated quote timestamps safely in both parser and spread calc', async () => {
  const nowMs = Date.parse('2026-12-02T12:00:00.000Z');
  const futureIso = '2026-12-02T12:00:20.000Z'; // +20s ahead > 1s clock skew allowance

  const parsed = parseTwelveDataQuotePayload(
    { symbol: 'USD/JPY', bid: '150.000', ask: '150.015', last_update_at: futureIso },
    'USDJPY',
    { nowMs }
  );
  assert.equal(parsed.available, false);
  assert.equal(parsed.errorType, 'INVALID_QUOTE');
  assert.ok(parsed.reason?.includes('future-dated'));

  const directCalc = calculateLiveSpread({
    symbol: 'USDJPY',
    bid: 150.0,
    ask: 150.015,
    quoteTimestampMs: nowMs + 10_000,
    nowMs
  });
  assert.equal(directCalc.valid, false);
  assert.equal(directCalc.errorType, 'INVALID_QUOTE');
  assert.ok(directCalc.reason?.includes('future-dated'));
});

// ---------------------------------------------------------------------------
// 21. Old candle timestamp paired with newer verified quote-update timestamp
// ---------------------------------------------------------------------------
test('21. Quote freshness: accepts quote with 4h-old candle timestamp when last_update_at is 2s fresh', async () => {
  const nowMs = Date.parse('2026-12-02T12:00:30.000Z');
  const candle4hAgoSec = Math.floor((nowMs - 4 * 3600 * 1000) / 1000);

  const parsed = parseTwelveDataQuotePayload(
    {
      symbol: 'EUR/USD',
      bid: '1.08500',
      ask: '1.08514',
      open: '1.08400',
      high: '1.08900',
      low: '1.08300',
      close: '1.08510',
      datetime: '2026-12-02',
      timestamp: candle4hAgoSec,
      last_update_at: '2026-12-02 12:00:28'
    },
    'EURUSD',
    { nowMs, maxQuoteAgeMs: 30_000 }
  );

  assert.equal(parsed.available, true);
  assert.equal(parsed.quoteTimestampSource, 'last_update_at');
  assert.equal(parsed.quoteTimestampMs, nowMs - 2_000);

  const gate = await evaluateHighSpreadGate({
    userId: 'user-candle-vs-quote',
    watcherId: 'w-candle-vs-quote',
    symbol: 'EURUSD',
    prefsRecord: { high_spread_protection_enabled: true, max_spread_pips: 2.0 },
    nowMs,
    quoteFetcher: async () => parsed
  });
  assert.equal(gate.status, 'ALLOWED');
  assert.equal(gate.auditRecord?.spread, 1.4);
});

// ---------------------------------------------------------------------------
// 22. Explicit instrument unit precision & broker alias normalization (all 9 required pairs)
// ---------------------------------------------------------------------------
test('22. Spread units: explicit precision for EURUSD, GBPUSD, USDJPY, XAUUSD, XAGUSD, NAS100, US30, BTCUSD, ETHUSD & broker aliases', () => {
  const nowMs = Date.parse('2026-12-02T12:00:30.000Z');

  const cases: Array<{
    symbol: string;
    expectedCanonical: string;
    expectedPipSize: number | null;
    expectedTickSize: number;
    expectedPointSize: number;
    expectedUnitSize: number;
    expectedUnitLabel: 'pips' | 'pts';
    bid: number;
    ask: number;
    expectedSpread: number;
  }> = [
    { symbol: 'EURUSD', expectedCanonical: 'EURUSD', expectedPipSize: 0.0001, expectedTickSize: 0.00001, expectedPointSize: 0.0001, expectedUnitSize: 0.0001, expectedUnitLabel: 'pips', bid: 1.08500, ask: 1.08528, expectedSpread: 2.8 },
    { symbol: 'GBPUSD', expectedCanonical: 'GBPUSD', expectedPipSize: 0.0001, expectedTickSize: 0.00001, expectedPointSize: 0.0001, expectedUnitSize: 0.0001, expectedUnitLabel: 'pips', bid: 1.31500, ask: 1.31528, expectedSpread: 2.8 },
    { symbol: 'USDJPY', expectedCanonical: 'USDJPY', expectedPipSize: 0.01, expectedTickSize: 0.001, expectedPointSize: 0.01, expectedUnitSize: 0.01, expectedUnitLabel: 'pips', bid: 150.000, ask: 150.025, expectedSpread: 2.5 },
    { symbol: 'XAUUSD', expectedCanonical: 'XAUUSD', expectedPipSize: 0.01, expectedTickSize: 0.01, expectedPointSize: 0.01, expectedUnitSize: 0.01, expectedUnitLabel: 'pips', bid: 2650.10, ask: 2650.45, expectedSpread: 35.0 },
    { symbol: 'XAGUSD', expectedCanonical: 'XAGUSD', expectedPipSize: 0.01, expectedTickSize: 0.001, expectedPointSize: 0.01, expectedUnitSize: 0.01, expectedUnitLabel: 'pips', bid: 30.500, ask: 30.525, expectedSpread: 2.5 },
    { symbol: 'NAS100', expectedCanonical: 'NAS100', expectedPipSize: null, expectedTickSize: 0.1, expectedPointSize: 1.0, expectedUnitSize: 1.0, expectedUnitLabel: 'pts', bid: 20100.0, ask: 20104.5, expectedSpread: 4.5 },
    { symbol: 'US30', expectedCanonical: 'US30', expectedPipSize: null, expectedTickSize: 1.0, expectedPointSize: 1.0, expectedUnitSize: 1.0, expectedUnitLabel: 'pts', bid: 44001.0, ask: 44006.0, expectedSpread: 5.0 },
    { symbol: 'BTCUSD', expectedCanonical: 'BTCUSD', expectedPipSize: null, expectedTickSize: 0.01, expectedPointSize: 1.0, expectedUnitSize: 1.0, expectedUnitLabel: 'pts', bid: 95000.0, ask: 95025.5, expectedSpread: 25.5 },
    { symbol: 'ETHUSD', expectedCanonical: 'ETHUSD', expectedPipSize: null, expectedTickSize: 0.01, expectedPointSize: 1.0, expectedUnitSize: 1.0, expectedUnitLabel: 'pts', bid: 3200.00, ask: 3201.75, expectedSpread: 1.75 }
  ];

  for (const c of cases) {
    const spec = getSpreadUnitSpec(c.symbol);
    assert.equal(spec.canonicalSymbol, c.expectedCanonical);
    assert.equal(spec.pipSize, c.expectedPipSize);
    assert.equal(spec.tickSize, c.expectedTickSize);
    assert.equal(spec.pointSize, c.expectedPointSize);
    assert.equal(spec.unitSize, c.expectedUnitSize);
    assert.equal(spec.unitLabel, c.expectedUnitLabel);

    const calc = calculateLiveSpread({
      symbol: c.symbol,
      bid: c.bid,
      ask: c.ask,
      quoteTimestampMs: nowMs - 1_000,
      nowMs
    });
    assert.equal(calc.valid, true);
    assert.equal(calc.convertedSpread, c.expectedSpread);
    assert.equal(calc.unitSize, c.expectedUnitSize);
    assert.equal(calc.unitLabel, c.expectedUnitLabel);
  }

  // Broker/provider variations resolve deterministically without unit drift
  assert.equal(getSpreadUnitSpec('EURUSD.raw').canonicalSymbol, 'EURUSD');
  assert.equal(getSpreadUnitSpec('USDJPYm').unitSize, 0.01);
  assert.equal(getSpreadUnitSpec('XAUUSD.ecn').canonicalSymbol, 'XAUUSD');
  assert.equal(getSpreadUnitSpec('GC=F').unitSize, 0.01);
  assert.equal(getSpreadUnitSpec('USTEC').canonicalSymbol, 'NAS100');
  assert.equal(getSpreadUnitSpec('DJ30').canonicalSymbol, 'US30');
  assert.equal(getSpreadUnitSpec('ETH/USDT').unitSize, 1.0);
});

// ---------------------------------------------------------------------------
// 23. Unrecognized instruments reject overrides & fail closed (never guess units)
// ---------------------------------------------------------------------------
test('23. Unrecognized instruments fail closed rather than guessing units', async () => {
  const nowMs = Date.parse('2026-12-02T12:00:30.000Z');
  assert.equal(tryGetSpreadUnitSpec('UNKNOWN99'), null);

  const calc = calculateLiveSpread({
    symbol: 'UNKNOWN99',
    bid: 100.0,
    ask: 100.5,
    quoteTimestampMs: nowMs - 1_000,
    nowMs
  });
  assert.equal(calc.valid, false);
  assert.equal(calc.errorType, 'UNSUPPORTED_INSTRUMENT');

  const valRes = validateSpreadProtectionSettingsInput({
    high_spread_protection_enabled: true,
    max_spread_pips: 2.0,
    symbol_spread_limits: { UNKNOWN99: 5.0 }
  });
  assert.equal(valRes.valid, false);

  const gate = await evaluateHighSpreadGate({
    userId: 'user-unknown',
    watcherId: 'w-unknown',
    symbol: 'UNKNOWN99',
    prefsRecord: { high_spread_protection_enabled: true, max_spread_pips: 2.0 },
    nowMs,
    quoteFetcher: async () => makeFreshQuote(100.0, 100.5, nowMs)
  });
  assert.equal(gate.status, 'SPREAD_DATA_UNAVAILABLE');
  assert.equal(gate.allowed, false);
});

// ---------------------------------------------------------------------------
// 24. Duplicate .js artifact removal & Vercel api/ route-collision check
// ---------------------------------------------------------------------------
test('24. Duplicate .js build artifacts removed and api/ has zero route collisions', () => {
  const cleanedModules = [
    'src/lib/spread-units',
    'src/lib/spread-protection',
    'src/lib/market-data-gateway',
    'src/lib/market-data-service',
    'src/lib/watcher-handlers/spread-settings',
    'src/lib/watcher-handlers/start',
    'src/lib/watcher-handlers/scan'
  ];

  for (const mod of cleanedModules) {
    assert.equal(fs.existsSync(path.join(process.cwd(), `${mod}.ts`)), true, `Missing authoritative ${mod}.ts`);
    assert.equal(fs.existsSync(path.join(process.cwd(), `${mod}.js`)), false, `Duplicate ${mod}.js must be removed`);
  }

  const tsconfig = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'tsconfig.json'), 'utf8'));
  assert.equal(tsconfig.compilerOptions?.noEmit, true);

  const apiFiles: string[] = [];
  const walkApi = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walkApi(full);
      else apiFiles.push(path.relative(process.cwd(), full).replace(/\\/g, '/'));
    }
  };
  walkApi(path.join(process.cwd(), 'api'));

  const jsApiFiles = apiFiles.filter((f) => f.endsWith('.js'));
  assert.deepEqual(jsApiFiles, [], 'No .js route files allowed alongside .ts routes in api/');

  const routeBasenames = new Set<string>();
  for (const f of apiFiles) {
    const noExt = f.replace(/\.(ts|js|mjs|cjs)$/, '');
    assert.equal(routeBasenames.has(noExt), false, `Duplicate Vercel route collision: ${noExt}`);
    routeBasenames.add(noExt);
  }
  assert.equal(apiFiles.length, 7);
});

async function main() {
  console.log(`=== HIGH SPREAD PROTECTION REGRESSION SUITE (${tests.length} TESTS) ===`);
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
