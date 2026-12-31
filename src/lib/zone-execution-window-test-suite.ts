import {
  assessExecutionWindow,
  expireZoneOnClosedEntryWindow,
  timeframeToMs
} from './zone-execution-window.js';
import {
  MarkedZone,
  evaluateZoneState,
  isTerminalZoneStatus
} from './zone-engine.js';
import {
  MarketZoneRow,
  fetchPersistedWatcherZones,
  isTerminalMarketZoneState,
  markedZoneToRow,
  persistMarketZone,
  reconcileZoneWithPersisted
} from './market-zones-repository.js';
import { Candle } from './strategy-engine.js';

interface TestResult {
  name: string;
  success: boolean;
  error?: string;
}

const BASE_MS = Date.parse('2026-12-30T10:00:00.000Z');
const EURUSD_ATR = 0.000587; // 5.87 pips -> getMaxDeparturePips('M5', 'EURUSD', 0.000587) = 8.805 -> 8.8 pips

function makeIso(baseMs: number, barOffset: number, stepMinutes: number = 5): string {
  return new Date(baseMs + barOffset * stepMinutes * 60_000).toISOString();
}

function makeIncidentZone(overrides?: Partial<MarkedZone>): MarkedZone {
  const originTime = makeIso(BASE_MS, 0);
  const dispTime = makeIso(BASE_MS, 1);
  const tapTime = makeIso(BASE_MS, 2);
  const confirmTime = makeIso(BASE_MS, 3);
  return {
    id: 'EURUSD|M5|SELL|BEARISH_ORDER_BLOCK|1.05980|1.06004|incident',
    zoneKey: 'EURUSD|M5|SELL|BEARISH_ORDER_BLOCK|1.05980|1.06004|incident',
    type: 'BEARISH_ORDER_BLOCK',
    direction: 'SELL',
    high: 1.06004,
    low: 1.05980,
    midpoint: 1.05992,
    invalidationLevel: 1.06009,
    createdAt: originTime,
    originCandleTime: originTime,
    displacementCandleTime: dispTime,
    tappedAt: tapTime,
    firstTapTime: tapTime,
    lastTapTime: tapTime,
    confirmedAt: confirmTime,
    tapCount: 1,
    mitigationPct: 35,
    mitigationStatus: 'PARTIALLY_MITIGATED',
    maxWickPenetrationPct: 35,
    maxBodyPenetrationPct: 12,
    status: 'CONFIRMED',
    isFresh: false,
    isInvalidated: false,
    isTerminal: false,
    tradeQualified: true,
    reasoning: 'Incident reproduction BEARISH_ORDER_BLOCK [1.05980 - 1.06004]',
    ...overrides
  };
}

export function runZoneExecutionWindowTestSuite(): { passed: boolean; results: TestResult[] } {
  const results: TestResult[] = [];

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

  // 1. Valid confirmed setup inside window on fresh feed -> OPEN & executable
  test('1. Valid confirmed setup is OPEN during its execution window with fresh feed', () => {
    const zone = makeIncidentZone();
    const nowMs = Date.parse(makeIso(BASE_MS, 4)) + 30_000;
    const latestCandleTs = makeIso(BASE_MS, 4);

    const res = assessExecutionWindow({
      direction: 'SELL',
      currentPrice: 1.05960, // 2.0 pips past zone.low (1.05980)
      zone,
      timeframe: 'M5',
      symbol: 'EURUSD',
      atr: EURUSD_ATR,
      candleTimestamp: latestCandleTs,
      cacheAgeMs: 15_000, // 15s < 90s M5 TTL
      nowMs
    });

    assert(res.status === 'OPEN', `Expected OPEN, got ${res.status} (${res.reason})`);
    assert(res.canExecute === true, 'Expected canExecute === true');
    assert(res.shouldExpireZone === false, 'Expected shouldExpireZone === false');
    assert(Math.abs(res.departurePips - 2.0) < 0.05, `Expected ~2.0 pips departure, got ${res.departurePips}`);
    assert(Math.abs(res.maxDeparturePips - 8.8) < 0.05, `Expected ~8.8 max pips, got ${res.maxDeparturePips}`);
    assert(Boolean(res.proximity && res.proximity.stopLoss > zone.high), 'Structural SL must remain safely above zone.high for SELL');
  });

  // 2. Exact boundary protection: 8.9 pips > 8.8-pip cap -> EXPIRED_LATE_ENTRY (cap unchanged)
  test('2. Exact 8.8-pip departure cap remains enforced (8.9 pips rejected and flagged for expiry)', () => {
    const zone = makeIncidentZone();
    const nowMs = Date.parse(makeIso(BASE_MS, 4)) + 20_000;
    const res = assessExecutionWindow({
      direction: 'SELL',
      currentPrice: 1.05891, // 8.9 pips below 1.05980
      zone,
      timeframe: 'M5',
      symbol: 'EURUSD',
      atr: EURUSD_ATR,
      candleTimestamp: makeIso(BASE_MS, 4),
      cacheAgeMs: 10_000,
      nowMs
    });

    assert(res.status === 'EXPIRED_LATE_ENTRY', `Expected EXPIRED_LATE_ENTRY at 8.9 pips, got ${res.status}`);
    assert(res.canExecute === false, 'Must reject execution past 8.8 pips');
    assert(res.shouldExpireZone === true, 'Must flag expired execution window for terminal expiry');
    assert(Math.abs(res.maxDeparturePips - 8.8) < 0.05, `Max departure cap must stay 8.8 pips, got ${res.maxDeparturePips}`);
  });

  // 3. Exact production incident reproduction: 1.05733 -> 24.7 pips past [1.05980 - 1.06004]
  test('3. Production incident (EURUSD 1.05733, 24.7 pips past [1.05980-1.06004]) rejects & transitions to terminal EXPIRED', () => {
    const zone = makeIncidentZone();
    const closedAtIso = makeIso(BASE_MS, 6);
    const nowMs = Date.parse(closedAtIso) + 20_000;

    const res = assessExecutionWindow({
      direction: 'SELL',
      currentPrice: 1.05733,
      zone,
      timeframe: 'M5',
      symbol: 'EURUSD',
      atr: EURUSD_ATR,
      candleTimestamp: closedAtIso,
      cacheAgeMs: 12_000,
      nowMs
    });

    assert(res.status === 'EXPIRED_LATE_ENTRY', `Expected EXPIRED_LATE_ENTRY, got ${res.status}`);
    assert(res.canExecute === false, 'Late entry must never execute');
    assert(res.shouldExpireZone === true, 'Closed window must expire the zone');
    assert(Math.abs(res.departurePips - 24.7) < 0.05, `Expected 24.7 pips departure, got ${res.departurePips}`);
    assert(Boolean(res.reason && res.reason.includes('Late entry rejected')), `Expected Late entry rejected reason, got ${res.reason}`);

    const expired = expireZoneOnClosedEntryWindow(zone, res.reason || 'Late entry rejected', closedAtIso);
    assert(expired.status === 'EXPIRED', `Expected EXPIRED status, got ${expired.status}`);
    assert(expired.isTerminal === true, 'Expired zone must be terminal');
    assert(expired.isInvalidated === true, 'Expired zone must set isInvalidated = true');
    assert(expired.tradeQualified === false, 'Expired zone must not be tradeQualified');
    assert(isTerminalZoneStatus(expired.status) === true, 'isTerminalZoneStatus(EXPIRED) must be true');
    assert(expired.firstTapTime === zone.firstTapTime, 'Must preserve firstTapTime telemetry');
    assert(expired.tapCount === zone.tapCount, 'Must preserve tapCount telemetry');
    assert(expired.mitigationPct === zone.mitigationPct, 'Must preserve mitigationPct telemetry');
    assert(expired.expiredAt === closedAtIso, 'Must stamp expiredAt with provided ISO');
  });

  // 4. evaluateZoneState() synchronizes CONFIRMED zone expiry with execution departure limit (8.8 pips vs old 30 pips)
  test('4. evaluateZoneState expires CONFIRMED zone once closed candle departs beyond execution limit (10 pips > 8.8)', () => {
    const zone = makeIncidentZone();
    const history: Candle[] = [
      { timestamp: makeIso(BASE_MS, 0), open: 1.05982, high: 1.06004, low: 1.05980, close: 1.06000 },
      { timestamp: makeIso(BASE_MS, 1), open: 1.06000, high: 1.06001, low: 1.05940, close: 1.05945 },
      { timestamp: makeIso(BASE_MS, 2), open: 1.05945, high: 1.05990, low: 1.05942, close: 1.05958 },
      { timestamp: makeIso(BASE_MS, 3), open: 1.05958, high: 1.05975, low: 1.05930, close: 1.05935 },
      // Closed bar departs 10.0 pips below 1.05980 (1.05880) — previously stayed CONFIRMED up to 30 pips!
      { timestamp: makeIso(BASE_MS, 4), open: 1.05935, high: 1.05938, low: 1.05875, close: 1.05880 }
    ];

    const updated = evaluateZoneState(zone, history[4], 1.05880, EURUSD_ATR, history, undefined, {
      pair: 'EURUSD',
      timeframe: 'M5'
    });

    assert(updated.status === 'EXPIRED', `Expected CONFIRMED zone to expire at 10.0 pips (> 8.8), got ${updated.status}`);
    assert(updated.updatedZone.isTerminal === true, 'Expired CONFIRMED zone must be terminal');
    assert(updated.updatedZone.tradeQualified === false, 'Expired CONFIRMED zone must not remain tradeQualified');
    assert(updated.isInvalidated === true, 'Expired CONFIRMED zone must flag isInvalidated');
  });

  // 5. CONFIRMED zone staying inside execution window is NOT lost across repeated scans
  test('5. Valid CONFIRMED zone stays CONFIRMED across repeated scans inside 8.8-pip window', () => {
    const zone = makeIncidentZone();
    const scan1History: Candle[] = [
      { timestamp: makeIso(BASE_MS, 0), open: 1.05982, high: 1.06004, low: 1.05980, close: 1.06000 },
      { timestamp: makeIso(BASE_MS, 1), open: 1.06000, high: 1.06001, low: 1.05940, close: 1.05945 },
      { timestamp: makeIso(BASE_MS, 2), open: 1.05945, high: 1.05990, low: 1.05942, close: 1.05958 },
      { timestamp: makeIso(BASE_MS, 3), open: 1.05958, high: 1.05975, low: 1.05930, close: 1.05935 },
      { timestamp: makeIso(BASE_MS, 4), open: 1.05935, high: 1.05955, low: 1.05925, close: 1.05940 } // 4.0 pips below 1.05980
    ];

    const afterScan1 = evaluateZoneState(zone, scan1History[4], 1.05940, EURUSD_ATR, scan1History, undefined, {
      pair: 'EURUSD',
      timeframe: 'M5'
    });
    assert(afterScan1.status === 'CONFIRMED', `Expected CONFIRMED after scan 1 (4.0 pips), got ${afterScan1.status}`);
    assert(!afterScan1.updatedZone.isTerminal, 'Must not be terminal while inside execution window');

    const scan2History: Candle[] = [
      ...scan1History,
      { timestamp: makeIso(BASE_MS, 5), open: 1.05940, high: 1.05962, low: 1.05915, close: 1.05920 } // 6.0 pips below 1.05980
    ];
    const afterScan2 = evaluateZoneState(afterScan1.updatedZone, scan2History[5], 1.05920, EURUSD_ATR, scan2History, undefined, {
      pair: 'EURUSD',
      timeframe: 'M5'
    });
    assert(afterScan2.status === 'CONFIRMED', `Expected CONFIRMED after scan 2 (6.0 pips), got ${afterScan2.status}`);
  });

  // 6. Untouched WAITING_FOR_TAP zone keeps 30-pip patience tolerance (Stage 1 invariant)
  test('6. Untouched WAITING_FOR_TAP zone departing 20 pips (< 30 pips) remains WAITING_FOR_TAP', () => {
    const waitingZone = makeIncidentZone({
      status: 'WAITING_FOR_TAP',
      isFresh: true,
      tappedAt: undefined,
      firstTapTime: undefined,
      lastTapTime: undefined,
      confirmedAt: undefined,
      tapCount: 0,
      mitigationPct: 0,
      mitigationStatus: 'FRESH',
      maxWickPenetrationPct: 0,
      maxBodyPenetrationPct: 0,
      tradeQualified: false
    });
    const history: Candle[] = [
      { timestamp: makeIso(BASE_MS, 0), open: 1.05982, high: 1.06004, low: 1.05980, close: 1.06000 },
      { timestamp: makeIso(BASE_MS, 1), open: 1.06000, high: 1.06001, low: 1.05850, close: 1.05860 },
      { timestamp: makeIso(BASE_MS, 2), open: 1.05860, high: 1.05880, low: 1.05770, close: 1.05780 } // 20.0 pips below 1.05980
    ];

    const updated = evaluateZoneState(waitingZone, history[2], 1.05780, EURUSD_ATR, history, undefined, {
      pair: 'EURUSD',
      timeframe: 'M5'
    });
    assert(updated.status === 'WAITING_FOR_TAP', `Untouched zone within 30 pips must stay WAITING_FOR_TAP, got ${updated.status}`);
    assert(!updated.isInvalidated && !updated.updatedZone.isInvalidated, 'Untouched zone must not expire at 20 pips');
  });

  // 7. Stale cache feed blocks execution without expiring valid zone
  test('7. Stale cached M5 data (120s > 90s TTL) returns STALE_FEED and does NOT expire valid zone', () => {
    const zone = makeIncidentZone();
    const nowMs = Date.parse(makeIso(BASE_MS, 4)) + 30_000;
    const res = assessExecutionWindow({
      direction: 'SELL',
      currentPrice: 1.05960,
      zone,
      timeframe: 'M5',
      symbol: 'EURUSD',
      atr: EURUSD_ATR,
      candleTimestamp: makeIso(BASE_MS, 4),
      cacheAgeMs: 120_000,
      nowMs
    });

    assert(res.status === 'STALE_FEED', `Expected STALE_FEED, got ${res.status}`);
    assert(res.canExecute === false, 'Stale cache must block entry');
    assert(res.shouldExpireZone === false, 'Stale cache must NOT expire a valid zone');
  });

  // 8. Stale forming candle timestamp blocks execution without expiring valid zone
  test('8. Stale M5 candle timestamp (10m old > 7.5m max) returns STALE_FEED and does NOT expire valid zone', () => {
    const zone = makeIncidentZone();
    const staleCandleTs = makeIso(BASE_MS, 2);
    const nowMs = Date.parse(staleCandleTs) + 10 * 60_000;
    const res = assessExecutionWindow({
      direction: 'SELL',
      currentPrice: 1.05955,
      zone,
      timeframe: 'M5',
      symbol: 'EURUSD',
      atr: EURUSD_ATR,
      candleTimestamp: staleCandleTs,
      cacheAgeMs: 5_000,
      nowMs
    });

    assert(res.status === 'STALE_FEED', `Expected STALE_FEED, got ${res.status}`);
    assert(res.canExecute === false, 'Stale candle timestamp must block entry');
    assert(res.shouldExpireZone === false, 'Stale candle timestamp must NOT expire a valid zone');
  });

  // 9. SL_TOO_WIDE protection remains active without forcing false expiry
  test('9. Excessively wide structural SL is rejected as SL_TOO_WIDE without weakening risk limits', () => {
    const wideZone = makeIncidentZone({
      high: 1.06220, // 24-pip zone height -> SL far beyond M5 maxSlPips
      low: 1.05980,
      midpoint: 1.06100,
      invalidationLevel: 1.06230
    });
    const nowMs = Date.parse(makeIso(BASE_MS, 4)) + 20_000;
    const res = assessExecutionWindow({
      direction: 'SELL',
      currentPrice: 1.05970, // Only 1.0 pip departure (inside 8.8-pip window)
      zone: wideZone,
      timeframe: 'M5',
      symbol: 'EURUSD',
      atr: EURUSD_ATR,
      candleTimestamp: makeIso(BASE_MS, 4),
      cacheAgeMs: 10_000,
      nowMs
    });

    assert(res.status === 'SL_TOO_WIDE', `Expected SL_TOO_WIDE, got ${res.status}`);
    assert(res.canExecute === false, 'Wide SL must remain blocked');
    assert(res.shouldExpireZone === false, 'SL_TOO_WIDE must not falsely expire zone as late entry');
  });

  // 10. Persistence reconciliation prevents expired late-entry zone from reverting to CONFIRMED
  test('10. Persistence reconciliation irreversibly locks terminal EXPIRED zone', () => {
    const active = makeIncidentZone();
    const closedAtIso = makeIso(BASE_MS, 6);
    const expired = expireZoneOnClosedEntryWindow(active, 'Late entry rejected: 24.7 pips past zone', closedAtIso);
    const persistedRow = markedZoneToRow(expired, {
      watcherId: '8a99e8b7-6798-44d0-b32f-88110f1ddb3e',
      userId: '00000000-0000-4000-8000-000000000001',
      symbol: 'EURUSD',
      timeframe: 'M5'
    });

    // Simulate a subsequent stale rediscovery claiming CONFIRMED
    const reconciled = reconcileZoneWithPersisted(active, persistedRow);
    assert(reconciled.status === 'EXPIRED', `Expected reconciled status EXPIRED, got ${reconciled.status}`);
    assert(reconciled.isTerminal === true, 'Reconciled expired zone must remain terminal');
    assert(reconciled.tradeQualified === false, 'Reconciled expired zone must not become tradeQualified');
  });

  // 11. Sanity check timeframeToMs helper
  test('11. timeframeToMs returns exact durations for supported timeframes', () => {
    assert(timeframeToMs('M1') === 60_000, 'M1 should be 60s');
    assert(timeframeToMs('M5') === 300_000, 'M5 should be 300s');
    assert(timeframeToMs('M15') === 900_000, 'M15 should be 900s');
    assert(timeframeToMs('H1') === 3_600_000, 'H1 should be 3600s');
    assert(timeframeToMs('H4') === 14_400_000, 'H4 should be 14400s');
  });

  // 12. evaluateZoneState terminal guard sets isTerminal & tradeQualified=false even for legacy EXPIRED zone
  test('12. Terminal guard locks legacy EXPIRED zone lacking isTerminal flag', () => {
    const legacyExpired = makeIncidentZone({
      status: 'EXPIRED',
      isTerminal: undefined,
      isInvalidated: false,
      tradeQualified: true
    });
    const hist: Candle[] = [
      { timestamp: makeIso(BASE_MS, 0), open: 1.05982, high: 1.06004, low: 1.05980, close: 1.06000 },
      { timestamp: makeIso(BASE_MS, 1), open: 1.06000, high: 1.06001, low: 1.05960, close: 1.05965 }
    ];
    const locked = evaluateZoneState(legacyExpired, hist[1], 1.05965, EURUSD_ATR, hist, undefined, {
      pair: 'EURUSD',
      timeframe: 'M5'
    });
    assert(locked.status === 'EXPIRED', `Expected EXPIRED, got ${locked.status}`);
    assert(locked.updatedZone.isTerminal === true, 'Terminal guard must enforce isTerminal=true');
    assert(locked.updatedZone.tradeQualified === false, 'Terminal guard must enforce tradeQualified=false');
    assert(locked.updatedZone.isInvalidated === true, 'Terminal guard must enforce isInvalidated=true');
  });

  // 13. Wait-expired tapped zone stamps full terminal metadata
  test('13. Unconfirmed tapped zone wait-expiry sets isTerminal, tradeQualified=false, terminalAt, and terminalReason', () => {
    const tapped = makeIncidentZone({
      status: 'AWAITING_REJECTION',
      confirmedAt: undefined,
      tradeQualified: true
    });
    const candles: Candle[] = [
      { timestamp: makeIso(BASE_MS, 0), open: 1.05982, high: 1.06004, low: 1.05980, close: 1.06000 },
      { timestamp: makeIso(BASE_MS, 1), open: 1.06000, high: 1.06001, low: 1.05940, close: 1.05945 },
      { timestamp: makeIso(BASE_MS, 2), open: 1.05945, high: 1.05990, low: 1.05942, close: 1.05958 } // tap
    ];
    for (let i = 3; i <= 15; i++) {
      candles.push({
        timestamp: makeIso(BASE_MS, i),
        open: 1.05955,
        high: 1.05965,
        low: 1.05940,
        close: 1.05950
      });
    }
    const evaluated = evaluateZoneState(tapped, candles[candles.length - 1], 1.05950, EURUSD_ATR, candles, undefined, {
      pair: 'EURUSD',
      timeframe: 'M5'
    });
    assert(evaluated.status === 'EXPIRED', `Expected EXPIRED after wait limit, got ${evaluated.status}`);
    assert(evaluated.updatedZone.isTerminal === true, 'Wait-expired zone must set isTerminal=true');
    assert(evaluated.updatedZone.tradeQualified === false, 'Wait-expired zone must set tradeQualified=false');
    assert(Boolean(evaluated.updatedZone.terminalAt), 'Wait-expired zone must stamp terminalAt');
    assert(Boolean(evaluated.updatedZone.terminalReason), 'Wait-expired zone must stamp terminalReason');
  });

  return { passed: results.every((r) => r.success), results };
}

function createInMemorySupabaseDouble() {
  const zones = new Map<string, MarketZoneRow>();
  const events: any[] = [];
  let seq = 1;

  return {
    zones,
    events,
    from(table: string) {
      if (table === 'market_zones') {
        return {
          select() {
            const filters: Record<string, any> = {};
            const chain: any = {
              eq(col: string, val: any) {
                filters[col] = val;
                return chain;
              },
              order() {
                return chain;
              },
              limit() {
                const rows = Array.from(zones.values()).filter((r) =>
                  Object.entries(filters).every(([k, v]) => (r as any)[k] === v)
                );
                return Promise.resolve({ data: rows, error: null });
              },
              then(resolve: any, reject: any) {
                const rows = Array.from(zones.values()).filter((r) =>
                  Object.entries(filters).every(([k, v]) => (r as any)[k] === v)
                );
                return Promise.resolve({ data: rows, error: null }).then(resolve, reject);
              }
            };
            return chain;
          },
          upsert(row: MarketZoneRow) {
            const key = `${row.watcher_id}::${row.zone_key}`;
            const existing = zones.get(key);
            const saved: MarketZoneRow = {
              ...row,
              id: existing?.id || `zone-uuid-${seq++}`,
              lifecycle_version: (existing?.lifecycle_version || 0) + 1
            };
            zones.set(key, saved);
            return {
              select() {
                return Promise.resolve({ data: [saved], error: null });
              }
            };
          }
        };
      }
      if (table === 'market_zone_events') {
        return {
          upsert(payload: any) {
            const exists = events.some((e) => e.zone_id === payload.zone_id && e.event_key === payload.event_key);
            if (!exists) events.push({ ...payload, id: `evt-uuid-${seq++}` });
            return Promise.resolve({ data: [payload], error: null });
          },
          insert(payload: any) {
            const exists = events.some((e) => e.zone_id === payload.zone_id && e.event_key === payload.event_key);
            if (!exists) events.push({ ...payload, id: `evt-uuid-${seq++}` });
            return Promise.resolve({ data: [payload], error: null });
          }
        };
      }
      throw new Error(`Unexpected table: ${table}`);
    }
  };
}

async function runAsyncPersistenceSafetyTests(): Promise<TestResult[]> {
  const results: TestResult[] = [];
  const assert = (cond: boolean, msg: string) => {
    if (!cond) throw new Error(`Assertion failed: ${msg}`);
  };
  const testAsync = async (name: string, fn: () => Promise<void>) => {
    try {
      await fn();
      results.push({ name, success: true });
    } catch (err: any) {
      results.push({ name, success: false, error: err?.message || String(err) });
    }
  };

  const WATCHER_ID = '8a99e8b7-6798-44d0-b32f-88110f1ddb3e';
  const USER_ID = '00000000-0000-4000-8000-000000000001';

  await testAsync('14. EXPIRED_LATE_ENTRY persists to market_zones, audits CONFIRMED->EXPIRED in market_zone_events, and deduplicates retries', async () => {
    const db = createInMemorySupabaseDouble();
    const confirmed = makeIncidentZone();

    const first = await persistMarketZone(db, confirmed, {
      watcherId: WATCHER_ID,
      userId: USER_ID,
      symbol: 'EURUSD',
      timeframe: 'M5',
      candleTime: makeIso(BASE_MS, 3),
      priceAtTransition: 1.05935,
      reason: 'Confirmed rejection'
    });
    assert(first.ok && first.toState === 'CONFIRMED', 'Initial CONFIRMED persist must succeed');

    const closedAtIso = makeIso(BASE_MS, 6);
    const windowRes = assessExecutionWindow({
      direction: 'SELL',
      currentPrice: 1.05733,
      zone: confirmed,
      timeframe: 'M5',
      symbol: 'EURUSD',
      atr: EURUSD_ATR,
      candleTimestamp: closedAtIso,
      cacheAgeMs: 10_000,
      nowMs: Date.parse(closedAtIso) + 10_000
    });
    assert(windowRes.status === 'EXPIRED_LATE_ENTRY' && windowRes.shouldExpireZone, 'Must trigger EXPIRED_LATE_ENTRY');

    const expired = expireZoneOnClosedEntryWindow(confirmed, windowRes.reason || 'Late entry rejected', closedAtIso);
    const expPersist = await persistMarketZone(db, expired, {
      watcherId: WATCHER_ID,
      userId: USER_ID,
      symbol: 'EURUSD',
      timeframe: 'M5',
      candleTime: closedAtIso,
      priceAtTransition: 1.05733,
      reason: windowRes.reason
    });
    assert(expPersist.ok && expPersist.stateChanged && expPersist.eventRecorded, 'EXPIRED transition must persist and record event');
    assert(expPersist.fromState === 'CONFIRMED' && expPersist.toState === 'EXPIRED', `Expected CONFIRMED->EXPIRED, got ${expPersist.fromState}->${expPersist.toState}`);
    assert(expPersist.zone?.is_terminal === true && expPersist.zone?.trade_qualified === false, 'Persisted EXPIRED row must be terminal and unqualified');

    const expEvent = db.events.find((e) => e.new_state === 'EXPIRED');
    assert(Boolean(expEvent), 'market_zone_events must contain EXPIRED audit row');
    assert(expEvent.from_state === 'CONFIRMED' && expEvent.previous_state === 'CONFIRMED', 'Audit row must preserve CONFIRMED origin state');
    assert(expEvent.to_state === 'EXPIRED' && expEvent.new_state === 'EXPIRED', 'Audit row must populate to_state/new_state=EXPIRED');

    // Retry same expiry write -> no duplicate event
    const eventCountBeforeRetry = db.events.length;
    const retry = await persistMarketZone(db, expired, {
      watcherId: WATCHER_ID,
      userId: USER_ID,
      symbol: 'EURUSD',
      timeframe: 'M5',
      candleTime: closedAtIso,
      priceAtTransition: 1.05733,
      reason: windowRes.reason
    });
    assert(retry.ok && !retry.stateChanged && db.events.length === eventCountBeforeRetry, 'Retry must not create duplicate audit events');
  });

  await testAsync('15. Cold start, DB reconciliation, and subsequent scans cannot resurrect EXPIRED zone as CONFIRMED or FRESH', async () => {
    const db = createInMemorySupabaseDouble();
    const closedAtIso = makeIso(BASE_MS, 6);
    const expired = expireZoneOnClosedEntryWindow(makeIncidentZone(), 'Late entry rejected (24.7 pips)', closedAtIso);

    await persistMarketZone(db, expired, {
      watcherId: WATCHER_ID,
      userId: USER_ID,
      symbol: 'EURUSD',
      timeframe: 'M5',
      candleTime: closedAtIso,
      priceAtTransition: 1.05733,
      reason: expired.expirationReason
    });

    // Simulate cold start reading market_zones with watchers.zone_data wiped
    const coldRead = await fetchPersistedWatcherZones(db, WATCHER_ID);
    assert(coldRead.ok && coldRead.zones.length === 1, 'Cold start read must retrieve persisted expired zone');
    const activeCandidates = coldRead.zones.filter((r) => !r.is_terminal && !isTerminalMarketZoneState(r.state));
    assert(activeCandidates.length === 0, 'Cold start must never restore terminal EXPIRED zone as active primary');

    // Attempt resurrection as CONFIRMED and as FRESH
    for (const attemptStatus of ['CONFIRMED', 'WAITING_FOR_TAP'] as const) {
      const attempt = makeIncidentZone({
        status: attemptStatus,
        isTerminal: false,
        isInvalidated: false,
        isFresh: attemptStatus === 'WAITING_FOR_TAP',
        mitigationStatus: attemptStatus === 'WAITING_FOR_TAP' ? 'FRESH' : 'PARTIALLY_MITIGATED',
        tapCount: attemptStatus === 'WAITING_FOR_TAP' ? 0 : 1,
        tradeQualified: true
      });
      const res = await persistMarketZone(db, attempt, {
        watcherId: WATCHER_ID,
        userId: USER_ID,
        symbol: 'EURUSD',
        timeframe: 'M5',
        candleTime: makeIso(BASE_MS, 7),
        priceAtTransition: 1.05985
      });
      assert(res.ok && res.terminalBlocked === true, `Resurrection attempt (${attemptStatus}) must set terminalBlocked=true`);
      assert(res.zone?.state === 'EXPIRED' && res.zone?.is_terminal === true, `Persisted state must remain EXPIRED after ${attemptStatus} attempt`);
      assert(res.zone?.trade_qualified === false, 'trade_qualified must stay false after resurrection attempt');

      const reconciled = reconcileZoneWithPersisted(attempt, coldRead.zones[0]);
      assert(reconciled.status === 'EXPIRED' && reconciled.isTerminal === true && !reconciled.isFresh && !reconciled.tradeQualified,
        `Reconciliation must block ${attemptStatus} resurrection`);
    }
  });

  await testAsync('16. STALE_FEED leaves persisted CONFIRMED zone untouched with no EXPIRED audit event', async () => {
    const db = createInMemorySupabaseDouble();
    const confirmed = makeIncidentZone();
    await persistMarketZone(db, confirmed, {
      watcherId: WATCHER_ID,
      userId: USER_ID,
      symbol: 'EURUSD',
      timeframe: 'M5',
      candleTime: makeIso(BASE_MS, 3),
      priceAtTransition: 1.05935
    });

    const staleCheck = assessExecutionWindow({
      direction: 'SELL',
      currentPrice: 1.05733, // even with far price, stale feed must NOT trigger expiry
      zone: confirmed,
      timeframe: 'M5',
      symbol: 'EURUSD',
      atr: EURUSD_ATR,
      candleTimestamp: makeIso(BASE_MS, 3),
      cacheAgeMs: 180_000, // 180s > 90s TTL
      nowMs: Date.parse(makeIso(BASE_MS, 3)) + 180_000
    });
    assert(staleCheck.status === 'STALE_FEED', `Expected STALE_FEED, got ${staleCheck.status}`);
    assert(staleCheck.canExecute === false, 'STALE_FEED must block execution');
    assert(staleCheck.shouldExpireZone === false, 'STALE_FEED must NOT expire valid CONFIRMED zone');

    const afterRead = await fetchPersistedWatcherZones(db, WATCHER_ID);
    assert(afterRead.ok && afterRead.zones[0].state === 'CONFIRMED' && afterRead.zones[0].is_terminal === false,
      'Valid CONFIRMED zone must remain non-terminal on STALE_FEED');
    assert(!db.events.some((e) => e.new_state === 'EXPIRED'), 'No EXPIRED audit event may be recorded on STALE_FEED');
  });

  return results;
}

(async () => {
  const syncRes = runZoneExecutionWindowTestSuite();
  const asyncResults = await runAsyncPersistenceSafetyTests();
  const allResults = [...syncRes.results, ...asyncResults];
  const passCount = allResults.filter((r) => r.success).length;
  const passed = passCount === allResults.length;
  console.log(`\n=== ZONE EXECUTION WINDOW REGRESSION SUITE ===`);
  console.log(`Passed: ${passed} (${passCount}/${allResults.length})`);
  for (const r of allResults) {
    console.log(`  ${r.success ? 'PASS' : 'FAIL'} - ${r.name}${r.error ? `: ${r.error}` : ''}`);
  }
  if (!passed) {
    process.exit(1);
  }
})();
