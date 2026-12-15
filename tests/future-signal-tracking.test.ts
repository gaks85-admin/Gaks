import assert from 'node:assert/strict';
import {
  recordFutureSignalGenerated,
  recordFutureTradeOutcomeEvent,
  processNotificationOutcomeEvent,
  sha256Hex,
  deterministicUuidFromSeed
} from '../src/lib/future-signal-tracker.js';
import {
  runSignalBacktest,
  RawBacktestTradeRow,
  RawBacktestTradeEventRow
} from '../src/lib/signal-backtest-engine.js';

interface TestCase {
  name: string;
  fn: () => Promise<void> | void;
}

const tests: TestCase[] = [];
function test(name: string, fn: () => Promise<void> | void) {
  tests.push({ name, fn });
}

interface MockUser {
  id: string;
  email: string;
}

function createMockSupabase(seed: {
  users: MockUser[];
  trades?: Record<string, any>[];
  events?: Record<string, any>[];
}) {
  const store: Record<string, Record<string, any>[]> = {
    backtest_trades: (seed.trades || []).map((t) => ({ ...t })),
    backtest_trade_events: (seed.events || []).map((e) => ({ ...e }))
  };

  function from(table: string) {
    if (!store[table]) store[table] = [];

    const state = {
      op: 'select' as 'select' | 'upsert' | 'insert' | 'update' | 'delete',
      payload: null as any,
      onConflict: null as string | null,
      filters: [] as Array<(row: any) => boolean>,
      orderBy: null as { col: string; ascending: boolean } | null,
      limitCount: null as number | null
    };

    const execute = async (): Promise<{ data: any; error: any }> => {
      const rows = store[table];

      if (state.op === 'upsert') {
        const items = Array.isArray(state.payload) ? state.payload : [state.payload];
        const conflictCol = state.onConflict || 'id';
        const upserted: any[] = [];
        for (const item of items) {
          const idx = rows.findIndex((r) => r[conflictCol] !== undefined && r[conflictCol] === item[conflictCol]);
          if (idx >= 0) {
            rows[idx] = { ...rows[idx], ...item };
            upserted.push(rows[idx]);
          } else {
            rows.push({ ...item });
            upserted.push(item);
          }
        }
        return { data: Array.isArray(state.payload) ? upserted : upserted[0], error: null };
      }

      if (state.op === 'insert') {
        const items = Array.isArray(state.payload) ? state.payload : [state.payload];
        for (const item of items) {
          rows.push({ ...item });
        }
        return { data: state.payload, error: null };
      }

      if (state.op === 'update') {
        let count = 0;
        for (let i = 0; i < rows.length; i++) {
          if (state.filters.every((fn) => fn(rows[i]))) {
            rows[i] = { ...rows[i], ...state.payload };
            count++;
          }
        }
        return { data: rows.filter((r) => state.filters.every((fn) => fn(r))), error: null };
      }

      if (state.op === 'delete') {
        const remaining = rows.filter((r) => !state.filters.every((fn) => fn(r)));
        store[table] = remaining;
        return { data: null, error: null };
      }

      // SELECT
      let result = rows.filter((r) => state.filters.every((fn) => fn(r)));
      if (state.orderBy) {
        const { col, ascending } = state.orderBy;
        result = [...result].sort((a, b) => {
          const va = a[col] ?? '';
          const vb = b[col] ?? '';
          if (va < vb) return ascending ? -1 : 1;
          if (va > vb) return ascending ? 1 : -1;
          return 0;
        });
      }
      if (state.limitCount !== null) {
        result = result.slice(0, state.limitCount);
      }
      return { data: result, error: null };
    };

    const query: any = {
      select: () => {
        state.op = 'select';
        return query;
      },
      insert: (payload: any) => {
        state.op = 'insert';
        state.payload = payload;
        return query;
      },
      upsert: (payload: any, opts?: { onConflict?: string }) => {
        state.op = 'upsert';
        state.payload = payload;
        state.onConflict = opts?.onConflict || null;
        return query;
      },
      update: (payload: any) => {
        state.op = 'update';
        state.payload = payload;
        return query;
      },
      eq: (col: string, val: any) => {
        state.filters.push((row) => row[col] === val);
        return query;
      },
      order: (col: string, opts?: { ascending?: boolean }) => {
        state.orderBy = { col, ascending: opts?.ascending ?? true };
        return query;
      },
      limit: (n: number) => {
        state.limitCount = n;
        return query;
      },
      maybeSingle: async () => {
        const res = await execute();
        const first = Array.isArray(res.data) ? res.data[0] || null : res.data;
        return { data: first, error: res.error };
      },
      single: async () => {
        const res = await execute();
        const first = Array.isArray(res.data) ? res.data[0] || null : res.data;
        return { data: first, error: res.error };
      },
      then: (resolve: any, reject: any) => execute().then(resolve, reject)
    };

    return query;
  }

  return {
    from,
    _store: store
  };
}

// ============================================================================
// TEST 1: New Signal Generated
// ============================================================================
test('Test 1: Newly generated signal automatically enters backtest_trades as OPEN with SIGNAL_GENERATED event', async () => {
  const user = { id: 'user-alpha-001', email: 'alpha@example.com' };
  const mockDb = createMockSupabase({ users: [user] });

  const res = await recordFutureSignalGenerated(mockDb, {
    userId: user.id,
    watcherId: 'watcher-xau-01',
    tradeId: 'TR-XAUUSD-101',
    signalId: 'SIG-XAUUSD-101',
    symbol: 'XAUUSD',
    timeframe: 'M5',
    direction: 'BUY',
    entryPrice: 2650.50,
    stopLoss: 2640.00,
    takeProfit: 2670.00,
    tp1: 2660.00,
    tp2: 2670.00,
    lotSize: 0.05,
    riskAmount: 52.50,
    expectedRr: 1.86,
    confidence: 88,
    strategy: 'OrderBlock Break & Retest',
    timestamp: '2026-03-01T10:00:00.000Z',
    rawSignal: { note: 'Bullish order block confirmed' }
  });

  assert.equal(res.success, true, 'Signal registration must succeed');
  assert.equal(res.tradeId, 'TR-XAUUSD-101');
  assert.equal(res.status, 'OPEN');

  const trades = mockDb._store.backtest_trades;
  assert.equal(trades.length, 1, 'Exactly one trade record must be created');
  const t = trades[0];
  assert.equal(t.trade_id, 'TR-XAUUSD-101');
  assert.equal(t.signal_id, 'SIG-XAUUSD-101');
  assert.equal(t.source_type, 'HISTORICAL_RECONCILED');
  assert.equal(t.user_id, user.id);
  assert.equal(t.symbol, 'XAUUSD');
  assert.equal(t.direction, 'BUY');
  assert.equal(t.entry_price, 2650.50);
  assert.equal(t.stop_loss, 2640.00);
  assert.equal(t.take_profit, 2670.00);
  assert.equal(t.lot_size, 0.05);
  assert.equal(t.risk_amount, 52.50);
  assert.equal(t.reconciliation_status, 'OPEN');
  assert.equal(t.exit_price, null);
  assert.equal(t.net_pnl, null);

  const events = mockDb._store.backtest_trade_events;
  assert.equal(events.length, 1, 'Exactly one initial event must be recorded');
  assert.equal(events[0].event_type, 'SIGNAL_GENERATED');
  assert.equal(events[0].trade_id, 'TR-XAUUSD-101');
  assert.equal(events[0].price, 2650.50);
  assert.equal(events[0].backtest_trade_id, t.id);
});

// ============================================================================
// TEST 2: Take Profit Hit Updates Same Trade Record
// ============================================================================
test('Test 2: Subsequent TP hit updates the SAME trade record to WIN without creating a new trade', async () => {
  const user = { id: 'user-alpha-001', email: 'alpha@example.com' };
  const mockDb = createMockSupabase({ users: [user] });

  // 1. Generate signal
  await recordFutureSignalGenerated(mockDb, {
    userId: user.id,
    watcherId: 'watcher-xau-01',
    tradeId: 'TR-XAUUSD-101',
    symbol: 'XAUUSD',
    timeframe: 'M5',
    direction: 'BUY',
    entryPrice: 2650.50,
    stopLoss: 2640.00,
    takeProfit: 2670.00,
    lotSize: 0.05,
    riskAmount: 52.50,
    timestamp: '2026-03-01T10:00:00.000Z'
  });

  assert.equal(mockDb._store.backtest_trades.length, 1);

  // 2. TP Hit occurs
  const outcomeRes = await recordFutureTradeOutcomeEvent(mockDb, {
    userId: user.id,
    watcherId: 'watcher-xau-01',
    tradeId: 'TR-XAUUSD-101',
    eventType: 'TP_HIT',
    eventTimestamp: '2026-03-01T10:35:00.000Z',
    price: 2670.00,
    pips: 195.0,
    realizedR: 1.86,
    netPnl: 97.50,
    grossPnl: 97.50,
    sourceTable: 'market_watcher_cron',
    notes: 'TP hit reached target'
  });

  assert.equal(outcomeRes.success, true);
  assert.equal(outcomeRes.status, 'WIN');
  assert.equal(outcomeRes.netPnl, 97.50);

  // Trade count MUST remain strictly 1
  const trades = mockDb._store.backtest_trades;
  assert.equal(trades.length, 1, 'Must NOT create a duplicate trade row on TP hit');

  const t = trades[0];
  assert.equal(t.reconciliation_status, 'WIN');
  assert.equal(t.outcome_detail, 'TP_HIT');
  assert.equal(t.exit_price, 2670.00);
  assert.equal(t.exit_timestamp, '2026-03-01T10:35:00.000Z');
  assert.equal(t.net_pnl, 97.50);
  assert.equal(t.realized_r, 1.86);
  assert.equal(t.pips, 195.0);

  // Events must have both SIGNAL_GENERATED and TP_HIT linked to same trade
  const events = mockDb._store.backtest_trade_events;
  assert.equal(events.length, 2, 'Should have exactly 2 timeline events');
  assert.equal(events[0].event_type, 'SIGNAL_GENERATED');
  assert.equal(events[1].event_type, 'TP_HIT');
  assert.equal(events[1].price, 2670.00);
  assert.equal(events[1].backtest_trade_id, t.id);
});

// ============================================================================
// TEST 3: Stop Loss Hit Updates Same Trade Record
// ============================================================================
test('Test 3: SL hit updates the SAME trade record to LOSS', async () => {
  const user = { id: 'user-alpha-001', email: 'alpha@example.com' };
  const mockDb = createMockSupabase({ users: [user] });

  await recordFutureSignalGenerated(mockDb, {
    userId: user.id,
    watcherId: 'watcher-eur-01',
    tradeId: 'TR-EURUSD-202',
    symbol: 'EURUSD',
    timeframe: 'M15',
    direction: 'SELL',
    entryPrice: 1.08500,
    stopLoss: 1.08800,
    takeProfit: 1.07900,
    lotSize: 0.10,
    riskAmount: 30.00,
    timestamp: '2026-03-01T11:00:00.000Z'
  });

  const outcomeRes = await recordFutureTradeOutcomeEvent(mockDb, {
    userId: user.id,
    tradeId: 'TR-EURUSD-202',
    eventType: 'SL_HIT',
    eventTimestamp: '2026-03-01T11:45:00.000Z',
    price: 1.08800,
    pips: -30.0,
    realizedR: -1.0,
    netPnl: -30.00,
    sourceTable: 'market_watcher_cron'
  });

  assert.equal(outcomeRes.success, true);
  assert.equal(outcomeRes.status, 'LOSS');

  const trades = mockDb._store.backtest_trades;
  assert.equal(trades.length, 1);
  const t = trades[0];
  assert.equal(t.reconciliation_status, 'LOSS');
  assert.equal(t.outcome_detail, 'SL_HIT');
  assert.equal(t.exit_price, 1.08800);
  assert.equal(t.net_pnl, -30.00);
  assert.equal(t.realized_r, -1.0);
  assert.equal(t.pips, -30.0);
});

// ============================================================================
// TEST 4: Multi-Stage Partial Exit (TP1 followed by SL / Breakeven)
// ============================================================================
test('Test 4: Multi-stage exit (TP1 followed by SL) consolidates to PARTIAL (TP1_THEN_SL) with summed net P/L', async () => {
  const user = { id: 'user-alpha-001', email: 'alpha@example.com' };
  const mockDb = createMockSupabase({ users: [user] });

  // 1. Initial Signal
  await recordFutureSignalGenerated(mockDb, {
    userId: user.id,
    watcherId: 'watcher-gbp-01',
    tradeId: 'TR-GBPUSD-303',
    symbol: 'GBPUSD',
    timeframe: 'M5',
    direction: 'BUY',
    entryPrice: 1.29000,
    stopLoss: 1.28500,
    takeProfit: 1.30000,
    tp1: 1.29500,
    lotSize: 0.10,
    riskAmount: 50.00,
    timestamp: '2026-03-01T12:00:00.000Z'
  });

  // 2. Stage 1: Partial exit TP1 hit (+1.0R, +$50.00)
  const tp1Res = await recordFutureTradeOutcomeEvent(mockDb, {
    userId: user.id,
    tradeId: 'TR-GBPUSD-303',
    eventType: 'TP1_HIT',
    eventTimestamp: '2026-03-01T12:30:00.000Z',
    price: 1.29500,
    pips: 50.0,
    realizedR: 1.0,
    netPnl: 50.00,
    sourceTable: 'market_watcher_cron',
    notes: 'TP1 hit, 50% closed'
  });

  assert.equal(tp1Res.success, true);
  assert.equal(tp1Res.status, 'PARTIAL');
  assert.equal(tp1Res.outcomeDetail, 'TP1_HIT');

  let trades = mockDb._store.backtest_trades;
  assert.equal(trades.length, 1);
  assert.equal(trades[0].reconciliation_status, 'PARTIAL');
  assert.equal(trades[0].net_pnl, 50.00);

  // 3. Stage 2: Stop Loss / Breakeven hit on remainder at 1.29000 (0.0R, $0.00)
  const slRes = await recordFutureTradeOutcomeEvent(mockDb, {
    userId: user.id,
    tradeId: 'TR-GBPUSD-303',
    eventType: 'SL_HIT',
    eventTimestamp: '2026-03-01T13:10:00.000Z',
    price: 1.29000,
    pips: 0.0,
    realizedR: 0.0,
    netPnl: 0.00,
    sourceTable: 'market_watcher_cron',
    notes: 'Trailing SL hit at breakeven'
  });

  assert.equal(slRes.success, true);
  assert.equal(slRes.status, 'PARTIAL');
  assert.equal(slRes.outcomeDetail, 'TP1_THEN_SL');

  trades = mockDb._store.backtest_trades;
  assert.equal(trades.length, 1, 'Trade count must still be strictly 1');
  const t = trades[0];
  assert.equal(t.reconciliation_status, 'PARTIAL');
  assert.equal(t.outcome_detail, 'TP1_THEN_SL');
  // Summed P/L across legs (50.00 + 0.00 = 50.00)
  assert.equal(t.net_pnl, 50.00);
  assert.equal(t.realized_r, 1.0);

  // Events table must have 3 distinct entries: SIGNAL_GENERATED, TP1_HIT, SL_HIT
  const events = mockDb._store.backtest_trade_events;
  assert.equal(events.length, 3);
  assert.equal(events[0].event_type, 'SIGNAL_GENERATED');
  assert.equal(events[1].event_type, 'TP1_HIT');
  assert.equal(events[2].event_type, 'SL_HIT');
});

// ============================================================================
// TEST 5: Strict Idempotency (Duplicate notifications & webhook retries)
// ============================================================================
test('Test 5: Duplicate notifications or webhook retries do NOT create duplicate trades, events, or P/L', async () => {
  const user = { id: 'user-alpha-001', email: 'alpha@example.com' };
  const mockDb = createMockSupabase({ users: [user] });

  // Initial signal
  await recordFutureSignalGenerated(mockDb, {
    userId: user.id,
    watcherId: 'watcher-eur-01',
    tradeId: 'TR-DEDUP-001',
    symbol: 'EURUSD',
    timeframe: 'M5',
    direction: 'BUY',
    entryPrice: 1.08500,
    stopLoss: 1.08200,
    takeProfit: 1.09100,
    riskAmount: 30.00,
    timestamp: '2026-03-01T10:00:00.000Z'
  });

  // Replay signal registration 3 times
  await recordFutureSignalGenerated(mockDb, {
    userId: user.id,
    watcherId: 'watcher-eur-01',
    tradeId: 'TR-DEDUP-001',
    symbol: 'EURUSD',
    timeframe: 'M5',
    direction: 'BUY',
    entryPrice: 1.08500,
    stopLoss: 1.08200,
    takeProfit: 1.09100,
    riskAmount: 30.00,
    timestamp: '2026-03-01T10:00:00.000Z'
  });
  await recordFutureSignalGenerated(mockDb, {
    userId: user.id,
    watcherId: 'watcher-eur-01',
    tradeId: 'TR-DEDUP-001',
    symbol: 'EURUSD',
    timeframe: 'M5',
    direction: 'BUY',
    entryPrice: 1.08500,
    stopLoss: 1.08200,
    takeProfit: 1.09100,
    riskAmount: 30.00,
    timestamp: '2026-03-01T10:00:00.000Z'
  });

  assert.equal(mockDb._store.backtest_trades.length, 1, 'Replayed signal registration must not duplicate trade row');
  assert.equal(mockDb._store.backtest_trade_events.length, 1, 'Replayed signal registration must not duplicate event row');

  // Trigger TP outcome
  const outcomePayload = {
    userId: user.id,
    tradeId: 'TR-DEDUP-001',
    eventType: 'TP_HIT',
    eventTimestamp: '2026-03-01T10:30:00.000Z',
    price: 1.09100,
    pips: 60.0,
    realizedR: 2.0,
    netPnl: 60.00,
    sourceTable: 'market_watcher_cron'
  };

  // Dispatch outcome 4 times (simulating webhook retry / cron rerun)
  await recordFutureTradeOutcomeEvent(mockDb, outcomePayload);
  await recordFutureTradeOutcomeEvent(mockDb, outcomePayload);
  await recordFutureTradeOutcomeEvent(mockDb, outcomePayload);
  await recordFutureTradeOutcomeEvent(mockDb, outcomePayload);

  assert.equal(mockDb._store.backtest_trades.length, 1, 'Outcome retry must NOT duplicate trade');
  assert.equal(mockDb._store.backtest_trade_events.length, 2, 'Outcome retry must NOT duplicate event row');
  assert.equal(mockDb._store.backtest_trades[0].net_pnl, 60.00, 'P/L must remain exactly 60.00 without multiplying');
});

// ============================================================================
// TEST 6: Raw Telegram Notification Processing
// ============================================================================
test('Test 6: Raw Telegram outcome message is parsed and idempotently updates parent trade', async () => {
  const user = { id: 'user-alpha-001', email: 'alpha@example.com' };
  const mockDb = createMockSupabase({ users: [user] });

  // Initial signal
  await recordFutureSignalGenerated(mockDb, {
    userId: user.id,
    watcherId: 'watcher-eur-01',
    tradeId: 'TR-TG-404',
    symbol: 'EURUSD',
    timeframe: 'M5',
    direction: 'BUY',
    entryPrice: 1.08500,
    stopLoss: 1.08200,
    takeProfit: 1.09100,
    riskAmount: 30.00
  });

  const tgMessage = `🎯 TAKE PROFIT HIT 🚨\n\n🟢 EURUSD BUY hit Take Profit\n\n━━━━━━━━━━━━\n\n📊 TRADE OUTCOME\nENTRY — 1.08500\nEXIT — 1.09100\nRESULT — +60.0 pips (+2.0R)\nOUTCOME — WIN ✅\n\nTrade ID: TR-TG-404\n\n⚡ Gaks AI`;

  // Process message first time
  const res1 = await processNotificationOutcomeEvent(mockDb, {
    userId: user.id,
    text: tgMessage,
    netPnl: 60.00,
    timestamp: '2026-03-01T14:00:00.000Z'
  });

  assert.equal(res1.success, true);
  assert.equal(res1.status, 'WIN');
  assert.equal(res1.tradeId, 'TR-TG-404');

  // Process identical message second time (e.g. duplicate webhook payload)
  const res2 = await processNotificationOutcomeEvent(mockDb, {
    userId: user.id,
    text: tgMessage,
    netPnl: 60.00,
    timestamp: '2026-03-01T14:00:00.000Z'
  });

  assert.equal(res2.success, true);
  assert.equal(mockDb._store.backtest_trades.length, 1);
  assert.equal(mockDb._store.backtest_trade_events.length, 2);
  assert.equal(mockDb._store.backtest_trades[0].net_pnl, 60.00);
});

// ============================================================================
// TEST 7: Missing Signal ID Fallback Handling
// ============================================================================
test('Test 7: Missing Signal ID in notification safely matches open trade by symbol or fails gracefully', async () => {
  const user = { id: 'user-alpha-001', email: 'alpha@example.com' };
  const mockDb = createMockSupabase({ users: [user] });

  // Pre-seed an open trade for EURUSD
  await recordFutureSignalGenerated(mockDb, {
    userId: user.id,
    watcherId: 'watcher-eur-01',
    tradeId: 'TR-OPEN-EUR',
    symbol: 'EURUSD',
    timeframe: 'M5',
    direction: 'BUY',
    entryPrice: 1.08500,
    stopLoss: 1.08200,
    takeProfit: 1.09100,
    timestamp: '2026-03-01T10:00:00.000Z'
  });

  // Notification message WITHOUT explicit Trade ID
  const msgWithoutId = `🛑 STOP LOSS HIT 🚨\n\n🔴 EURUSD BUY hit Stop Loss\n\n━━━━━━━━━━━━\n\n📊 TRADE OUTCOME\nENTRY — 1.08500\nEXIT — 1.08200\nRESULT — -30.0 pips (-1.0R)\nOUTCOME — LOSS ❌\n\n⚡ Gaks AI`;

  const res = await processNotificationOutcomeEvent(mockDb, {
    userId: user.id,
    text: msgWithoutId,
    netPnl: -30.00
  });

  assert.equal(res.success, true, 'Should resolve to candidate open trade on EURUSD');
  assert.equal(res.status, 'LOSS');
  assert.equal(mockDb._store.backtest_trades.length, 1);
  assert.equal(mockDb._store.backtest_trades[0].reconciliation_status, 'LOSS');
  assert.equal(mockDb._store.backtest_trades[0].trade_id, 'TR-OPEN-EUR');

  // Completely unknown symbol without open trades fails safely without throwing
  const unknownMsg = `🛑 STOP LOSS HIT 🚨\n\n🔴 USDJPY SELL hit Stop Loss\n\nEXIT — 150.00\n\n⚡ Gaks AI`;
  const unkRes = await processNotificationOutcomeEvent(mockDb, {
    userId: user.id,
    text: unknownMsg
  });
  assert.equal(unkRes.success, false);
  assert.equal(unkRes.tradeId, 'MISSING_ID');
});

// ============================================================================
// TEST 8: Strict Cross-User Isolation
// ============================================================================
test('Test 8: User B cannot modify or access User A signals or outcomes', async () => {
  const userA = { id: 'user-a-uuid', email: 'usera@example.com' };
  const userB = { id: 'user-b-uuid', email: 'userb@example.com' };
  const mockDb = createMockSupabase({ users: [userA, userB] });

  // User A generates trade
  await recordFutureSignalGenerated(mockDb, {
    userId: userA.id,
    watcherId: 'watcher-usera-01',
    tradeId: 'TR-SECRET-007',
    symbol: 'EURUSD',
    timeframe: 'M5',
    direction: 'BUY',
    entryPrice: 1.08500,
    stopLoss: 1.08200,
    takeProfit: 1.09100,
    timestamp: '2026-03-01T10:00:00.000Z'
  });

  assert.equal(mockDb._store.backtest_trades.length, 1);
  assert.equal(mockDb._store.backtest_trades[0].user_id, userA.id);

  // User B attempts to close or record outcome on User A's trade
  await recordFutureTradeOutcomeEvent(mockDb, {
    userId: userB.id, // User B
    tradeId: 'TR-SECRET-007',
    eventType: 'TP_HIT',
    price: 1.09100,
    netPnl: 100.00
  });

  // User A's trade MUST remain OPEN and untouched
  const userATrade = mockDb._store.backtest_trades.find((t) => t.user_id === userA.id);
  assert.ok(userATrade);
  assert.equal(userATrade.reconciliation_status, 'OPEN', 'User A trade must remain OPEN and not overwritten by User B');
  assert.equal(userATrade.net_pnl, null);

  // User B's synthesized trade row is strictly isolated to User B
  const userBTrade = mockDb._store.backtest_trades.find((t) => t.user_id === userB.id);
  if (userBTrade) {
    assert.equal(userBTrade.user_id, userB.id);
    assert.notEqual(userBTrade.id, userATrade.id);
  }
});

// ============================================================================
// TEST 9: End-to-End Signal Backtest Engine Verification
// ============================================================================
test('Test 9: Newly generated signal and outcome appear exactly once in runSignalBacktest results', async () => {
  const user = { id: 'user-alpha-001', email: 'alpha@example.com' };
  const mockDb = createMockSupabase({ users: [user] });

  // 1. Generate Signal
  await recordFutureSignalGenerated(mockDb, {
    userId: user.id,
    watcherId: 'watcher-btc-01',
    tradeId: 'TR-BTC-999',
    symbol: 'BTCUSD',
    timeframe: 'H1',
    direction: 'BUY',
    entryPrice: 90000.00,
    stopLoss: 89000.00,
    takeProfit: 92000.00,
    lotSize: 0.10,
    riskAmount: 100.00,
    expectedRr: 2.0,
    confidence: 90,
    strategy: 'Institutional Demand Zone',
    timestamp: '2026-03-01T15:00:00.000Z'
  });

  // 2. TP Hit Outcome
  await recordFutureTradeOutcomeEvent(mockDb, {
    userId: user.id,
    watcherId: 'watcher-btc-01',
    tradeId: 'TR-BTC-999',
    eventType: 'TP_HIT',
    eventTimestamp: '2026-03-01T16:30:00.000Z',
    price: 92000.00,
    pips: 2000.0,
    realizedR: 2.0,
    netPnl: 200.00,
    grossPnl: 200.00,
    sourceTable: 'market_watcher_cron'
  });

  // 3. Feed the database rows into the Signal Backtesting Engine
  const rawTrades: RawBacktestTradeRow[] = mockDb._store.backtest_trades as any;
  const rawEvents: RawBacktestTradeEventRow[] = mockDb._store.backtest_trade_events as any;

  const backtestResult = runSignalBacktest({
    rawTrades,
    rawEvents,
    filters: { userId: user.id },
    simulation: {
      startingBalance: 1000,
      riskMode: 'RECORDED'
    }
  });

  // Trade must appear EXACTLY ONCE
  assert.equal(backtestResult.metrics.totalClosedTrades, 1, 'Total evaluated closed trades must be exactly 1');
  assert.equal(backtestResult.metrics.wins, 1, 'Total wins must be 1');
  assert.equal(backtestResult.metrics.losses, 0, 'Total losses must be 0');
  assert.equal(backtestResult.metrics.winRate, 100, 'Win rate must be 100%');
  assert.equal(backtestResult.metrics.netProfit, 200.00, 'Net profit must match recorded 200.00');
  assert.equal(backtestResult.metrics.grossProfit, 200.00);
  assert.equal(backtestResult.metrics.averageRealizedR, 2.0);
  assert.equal(backtestResult.trades.length, 1);
  assert.equal(backtestResult.trades[0].tradeId, 'TR-BTC-999');
  assert.equal(backtestResult.trades[0].reconciliationStatus, 'WIN');
  assert.equal(backtestResult.trades[0].exitLegs.length, 1);
});

// ============================================================================
// TEST RUNNER
// ============================================================================
async function runAll() {
  console.log(`Running ${tests.length} Future Signal Tracking regression tests...\n`);
  let passed = 0;
  let failed = 0;

  for (const t of tests) {
    try {
      await t.fn();
      console.log(`✅ [PASS] ${t.name}`);
      passed++;
    } catch (err: any) {
      console.error(`❌ [FAIL] ${t.name}`);
      console.error(err);
      failed++;
    }
  }

  console.log(`\n========================================`);
  console.log(`Result: ${passed} passed, ${failed} failed, ${tests.length} total.`);
  console.log(`========================================\n`);

  if (failed > 0) {
    process.exit(1);
  }
}

runAll();
