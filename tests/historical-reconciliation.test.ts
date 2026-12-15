import assert from 'node:assert/strict';
import adminHandler from '../api/admin.js';
import {
  parseTelegramNotificationMessage,
  discoverSignalsAndOutcomesFromSnapshot,
  reconcileHistoricalSignalsAndOutcomes,
  runHistoricalReconciliation
} from '../src/lib/historical-reconciliation-engine.js';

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
  token: string;
}

function createReconciliationMockSupabase(seed: {
  users: MockUser[];
  appAdmins?: string[];
  tables?: Partial<Record<string, Record<string, any>[]>>;
}) {
  const store: Record<string, Record<string, any>[]> = {
    profiles: seed.users.map((u) => ({
      id: u.id,
      email: u.email,
      full_name: u.email.split('@')[0],
      created_at: '2026-01-01T00:00:00.000Z'
    })),
    app_admins: (seed.appAdmins || []).map((userId) => ({ user_id: userId })),
    watchers: [],
    watcher_evaluations: [],
    signal_fingerprints: [],
    signals: [],
    trade_learning: [],
    execution_logs: [],
    notification_history: [],
    notification_logs: [],
    reconciliation_alerts: [],
    telegram_connections: [],
    backtest_import_runs: [],
    backtest_trades: [],
    backtest_trade_events: []
  };

  for (const [tbl, rows] of Object.entries(seed.tables || {})) {
    if (rows) store[tbl] = rows.map((r) => ({ ...r }));
  }

  const writeOperations: Array<{ table: string; op: string; count: number }> = [];

  const auth = {
    async getUser(token: string) {
      const found = seed.users.find((u) => u.token === token);
      if (!found) {
        return { data: { user: null }, error: { message: 'Invalid JWT' } };
      }
      return {
        data: { user: { id: found.id, email: found.email } },
        error: null
      };
    }
  };

  function from(table: string) {
    if (!store[table]) store[table] = [];

    const state = {
      op: 'select' as 'select' | 'upsert' | 'insert' | 'update' | 'delete',
      payload: null as any,
      onConflict: null as string | null,
      filters: [] as Array<(row: any) => boolean>,
      orderBy: null as { col: string; ascending: boolean } | null,
      rangeSlice: null as [number, number] | null,
      limitCount: null as number | null,
      headOnly: false,
      countExact: false
    };

    const execute = async (): Promise<{ data: any; error: any; count?: number }> => {
      const rows = store[table];

      if (state.op === 'upsert') {
        const items = Array.isArray(state.payload) ? state.payload : [state.payload];
        writeOperations.push({ table, op: 'upsert', count: items.length });
        const conflictCol = state.onConflict || 'id';
        for (const item of items) {
          const idx = rows.findIndex((r) => r[conflictCol] !== undefined && r[conflictCol] === item[conflictCol]);
          if (idx >= 0) {
            rows[idx] = { ...rows[idx], ...item };
          } else {
            rows.push({ ...item });
          }
        }
        return { data: items, error: null };
      }

      if (state.op === 'insert' || state.op === 'update' || state.op === 'delete') {
        writeOperations.push({ table, op: state.op, count: 1 });
        return { data: [], error: null };
      }

      let matched = rows.filter((r) => state.filters.every((f) => f(r)));
      const totalCount = matched.length;

      if (state.orderBy) {
        const { col, ascending } = state.orderBy;
        matched = [...matched].sort((a, b) => {
          const av = a[col] ?? '';
          const bv = b[col] ?? '';
          if (av < bv) return ascending ? -1 : 1;
          if (av > bv) return ascending ? 1 : -1;
          return 0;
        });
      }

      if (state.rangeSlice) {
        const [fromIdx, toIdx] = state.rangeSlice;
        matched = matched.slice(fromIdx, toIdx + 1);
      } else if (state.limitCount !== null) {
        matched = matched.slice(0, state.limitCount);
      }

      return {
        data: state.headOnly ? null : matched,
        error: null,
        count: state.countExact ? totalCount : undefined
      };
    };

    const builder: any = {
      select(_cols?: string, opts?: { count?: string; head?: boolean }) {
        if (opts?.count === 'exact') state.countExact = true;
        if (opts?.head) state.headOnly = true;
        return builder;
      },
      upsert(payload: any, opts?: { onConflict?: string }) {
        state.op = 'upsert';
        state.payload = payload;
        state.onConflict = opts?.onConflict || null;
        return builder;
      },
      insert(payload: any) {
        state.op = 'insert';
        state.payload = payload;
        return builder;
      },
      update(payload: any) {
        state.op = 'update';
        state.payload = payload;
        return builder;
      },
      delete() {
        state.op = 'delete';
        return builder;
      },
      eq(col: string, val: any) {
        state.filters.push((r) => r[col] === val);
        return builder;
      },
      order(col: string, opts?: { ascending?: boolean }) {
        state.orderBy = { col, ascending: opts?.ascending !== false };
        return builder;
      },
      range(fromIdx: number, toIdx: number) {
        state.rangeSlice = [fromIdx, toIdx];
        return builder;
      },
      limit(n: number) {
        state.limitCount = n;
        return builder;
      },
      maybeSingle() {
        state.limitCount = 1;
        return execute().then((res) => ({ data: res.data?.[0] ?? null, error: res.error }));
      },
      then(resolve: any, reject: any) {
        return execute().then(resolve, reject);
      }
    };

    return builder;
  }

  return {
    client: { auth, from },
    store,
    writeOperations
  };
}

function createMockRes() {
  const res: any = {
    statusCode: 200,
    headers: {} as Record<string, string>,
    body: null as any,
    setHeader(k: string, v: string) {
      this.headers[k] = v;
    },
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(data: any) {
      this.body = data;
      return this;
    },
    end() {
      return this;
    }
  };
  return res;
}

// ============================================================================
// Tests
// ============================================================================

test('1. Telegram notification parser extracts signals, TAKE PROFIT HIT, STOP LOSS HIT, TP1, and TP2', () => {
  const sigMsg = [
    '🟢 BUY XAUUSD NOW 🚨',
    '',
    'ENTRY — 2650.50',
    '',
    'TP1 — 2660.50',
    'TP2 — 2670.50',
    '',
    'SL — 2645.50',
    '',
    'Confidence — 88%'
  ].join('\n');

  const parsedSig = parseTelegramNotificationMessage(sigMsg);
  assert.equal(parsedSig.kind, 'SIGNAL');
  assert.equal(parsedSig.symbol, 'XAUUSD');
  assert.equal(parsedSig.direction, 'BUY');
  assert.equal(parsedSig.entryPrice, 2650.5);
  assert.equal(parsedSig.tp1, 2660.5);
  assert.equal(parsedSig.tp2, 2670.5);
  assert.equal(parsedSig.stopLoss, 2645.5);
  assert.equal(parsedSig.confidence, 88);

  const tpMsg = [
    '🎯 TAKE PROFIT HIT 🚨',
    '',
    '🟢 XAUUSD BUY hit Take Profit',
    '',
    'ENTRY — 2650.50',
    'EXIT — 2670.50',
    'RESULT — +200.0 pips (+4.0R)',
    'OUTCOME — WIN ✅'
  ].join('\n');

  const parsedTp = parseTelegramNotificationMessage(tpMsg);
  assert.equal(parsedTp.kind, 'OUTCOME');
  assert.equal(parsedTp.eventType, 'TP_HIT');
  assert.equal(parsedTp.impliedOutcome, 'WIN');
  assert.equal(parsedTp.symbol, 'XAUUSD');
  assert.equal(parsedTp.direction, 'BUY');
  assert.equal(parsedTp.entryPrice, 2650.5);
  assert.equal(parsedTp.exitPrice, 2670.5);
  assert.equal(parsedTp.pips, 200);
  assert.equal(parsedTp.realizedR, 4);

  const tp1Msg = '🎯 TP1 HIT 🚨\nEURUSD SELL hit TP1\nENTRY — 1.09500\nEXIT — 1.09200\nRESULT — +30.0 pips (+1.5R)';
  const parsedTp1 = parseTelegramNotificationMessage(tp1Msg);
  assert.equal(parsedTp1.kind, 'OUTCOME');
  assert.equal(parsedTp1.eventType, 'TP1_HIT');
  assert.equal(parsedTp1.impliedOutcome, 'PARTIAL');

  const tp2Msg = '🎯 TP2 HIT 🚨\nEURUSD SELL hit TP2\nENTRY — 1.09500\nEXIT — 1.08900\nRESULT — +60.0 pips (+3.0R)';
  const parsedTp2 = parseTelegramNotificationMessage(tp2Msg);
  assert.equal(parsedTp2.kind, 'OUTCOME');
  assert.equal(parsedTp2.eventType, 'TP2_HIT');
  assert.equal(parsedTp2.impliedOutcome, 'WIN');
});

test('2. Matches via shared trade_id / evaluation_id and legacy fallback fields, classifying all 7 statuses without cross-user leakage', async () => {
  const userA = '11111111-1111-4111-8111-111111111111';
  const userB = '22222222-2222-4222-8222-222222222222';
  const adminUser = '00000000-0000-4000-8000-000000000001';

  const watcherA = 'aaaa1111-1111-4111-8111-111111111111';
  const watcherB = 'bbbb2222-2222-4222-8222-222222222222';
  const watcherAOpen = 'aaaa3333-3333-4333-8333-333333333333';

  const mock = createReconciliationMockSupabase({
    users: [
      { id: adminUser, email: 'gaks6535@gmail.com', token: 'admin-token' },
      { id: userA, email: 'alice@example.com', token: 'alice-token' },
      { id: userB, email: 'bob@example.com', token: 'bob-token' }
    ],
    appAdmins: [adminUser],
    tables: {
      watchers: [
        // Open active trade for User A
        {
          id: watcherAOpen,
          user_id: userA,
          status: 'active',
          trade_status: 'ACTIVE',
          selected_pair: 'USDJPY',
          selected_timeframe: 'M15',
          direction: 'BUY',
          entry_price: 152.10,
          stop_loss: 151.80,
          take_profit: 152.70,
          active_trade_id: 'TR-OPEN-1',
          opened_at: '2026-12-10T10:00:00.000Z'
        },
        {
          id: watcherA,
          user_id: userA,
          status: 'active',
          trade_status: 'WAITING',
          selected_pair: 'EURUSD',
          selected_timeframe: 'M15'
        },
        {
          id: watcherB,
          user_id: userB,
          status: 'active',
          trade_status: 'WAITING',
          selected_pair: 'EURUSD',
          selected_timeframe: 'M15'
        }
      ],
      watcher_evaluations: [
        // Case 1: User A WIN matched by exact trade_id + evaluation_id (also duplicated in signal_fingerprints!)
        {
          id: 'eval-win-1',
          user_id: userA,
          watcher_id: watcherA,
          pair: 'EURUSD',
          timeframe: 'M15',
          strategy_mode: 'HYBRID',
          decision_score: 90,
          trade_sent: true,
          trade_reason: 'Trade alert sent successfully on Telegram',
          created_at: '2026-12-01T08:00:00.000Z',
          decision_snapshot: {
            attribution: {
              finalDecision: 'EXECUTE',
              tradeId: 'TR-WIN-1',
              direction: 'BUY',
              pair: 'EURUSD',
              timeframe: 'M15',
              entryPrice: 1.0800,
              stopLoss: 1.0780,
              takeProfit: 1.0840,
              expectedRR: 2.0,
              confidence: 90
            }
          }
        },
        // Case 2: User A legacy signal WITHOUT shared trade_id (matched by symbol+direction+prices+time)
        {
          id: 'eval-loss-legacy',
          user_id: userA,
          watcher_id: watcherA,
          pair: 'GBPUSD',
          timeframe: 'M5',
          strategy_mode: 'HYBRID',
          decision_score: 84,
          trade_sent: true,
          trade_reason: 'Trade alert sent successfully on Telegram',
          created_at: '2026-12-02T09:00:00.000Z',
          decision_snapshot: {
            attribution: {
              finalDecision: 'EXECUTE',
              direction: 'SELL',
              pair: 'GBPUSD',
              timeframe: 'M5',
              entryPrice: 1.3050,
              stopLoss: 1.3070,
              takeProfit: 1.3010,
              expectedRR: 2.0,
              confidence: 84
            }
          }
        },
        // Case 3: User A PARTIAL (TP1 hit via notification_history, no TP2 yet)
        {
          id: 'eval-partial-1',
          user_id: userA,
          watcher_id: watcherA,
          pair: 'XAUUSD',
          timeframe: 'M15',
          strategy_mode: 'HYBRID',
          decision_score: 87,
          trade_sent: true,
          trade_reason: 'Trade alert sent successfully on Telegram',
          created_at: '2026-12-03T11:00:00.000Z',
          decision_snapshot: {
            attribution: {
              finalDecision: 'EXECUTE',
              tradeId: 'TR-PARTIAL-1',
              direction: 'BUY',
              pair: 'XAUUSD',
              timeframe: 'M15',
              entryPrice: 2650.0,
              stopLoss: 2645.0,
              takeProfit: 2665.0
            }
          }
        },
        // Case 4: User A CANCELLED
        {
          id: 'eval-cancelled-1',
          user_id: userA,
          watcher_id: watcherA,
          pair: 'USDCAD',
          timeframe: 'H1',
          strategy_mode: 'HYBRID',
          decision_score: 80,
          trade_sent: true,
          trade_reason: 'Trade alert sent successfully on Telegram',
          created_at: '2026-12-04T12:00:00.000Z',
          decision_snapshot: {
            attribution: {
              finalDecision: 'EXECUTE',
              tradeId: 'TR-CANCEL-1',
              direction: 'SELL',
              pair: 'USDCAD',
              timeframe: 'H1',
              entryPrice: 1.4000,
              stopLoss: 1.4020,
              takeProfit: 1.3960
            }
          }
        },
        // Case 5: User A UNRESOLVED (Cross-user test! User B has a WIN outcome at same pair/price/time, must NEVER match User A!)
        {
          id: 'eval-user-a-unresolved',
          user_id: userA,
          watcher_id: watcherA,
          pair: 'AUDUSD',
          timeframe: 'M15',
          strategy_mode: 'HYBRID',
          decision_score: 82,
          trade_sent: true,
          trade_reason: 'Trade alert sent successfully on Telegram',
          created_at: '2026-12-05T14:00:00.000Z',
          decision_snapshot: {
            attribution: {
              finalDecision: 'EXECUTE',
              direction: 'BUY',
              pair: 'AUDUSD',
              timeframe: 'M15',
              entryPrice: 0.6500,
              stopLoss: 0.6480,
              takeProfit: 0.6540
            }
          }
        },
        // Case 6: Ambiguous NEEDS_REVIEW signal (two conflicting outcomes fit the same signal!)
        {
          id: 'eval-ambiguous-1',
          user_id: userA,
          watcher_id: watcherA,
          pair: 'NZDUSD',
          timeframe: 'M15',
          strategy_mode: 'HYBRID',
          decision_score: 83,
          trade_sent: true,
          trade_reason: 'Trade alert sent successfully on Telegram',
          created_at: '2026-12-06T08:00:00.000Z',
          decision_snapshot: {
            attribution: {
              finalDecision: 'EXECUTE',
              direction: 'BUY',
              pair: 'NZDUSD',
              timeframe: 'M15',
              entryPrice: 0.5900,
              stopLoss: 0.5880,
              takeProfit: 0.5940
            }
          }
        }
      ],
      signal_fingerprints: [
        // Exact duplicate record of eval-win-1 (same watcher, pair, direction, entryPrice, within 1 min) -> must consolidate!
        {
          id: 'fp-win-1',
          watcher_id: watcherA,
          fingerprint: `${watcherA}_EURUSD_BUY_1.08`,
          pair: 'EURUSD',
          direction: 'BUY',
          entry_price: '1.0800',
          stop_loss: '1.0780',
          take_profit: '1.0840',
          created_at: '2026-12-01T08:00:10.000Z'
        }
      ],
      trade_learning: [
        // Matches eval-win-1 via trade_id + evaluation_id
        {
          id: 'tl-win-1',
          user_id: userA,
          watcher_id: watcherA,
          evaluation_id: 'eval-win-1',
          trade_id: 'TR-WIN-1',
          pair: 'EURUSD',
          timeframe: 'M15',
          entry_price: 1.0800,
          stop_loss: 1.0780,
          take_profit: 1.0840,
          exit_price: 1.0840,
          outcome: 'WIN',
          pips: 40,
          realized_r: 2.0,
          net_pnl: 200,
          created_at: '2026-12-01T09:30:00.000Z'
        },
        // Matches eval-loss-legacy via composite fields (NO trade_id, NO evaluation_id!)
        {
          id: 'tl-loss-legacy',
          user_id: userA,
          watcher_id: watcherA,
          evaluation_id: null,
          trade_id: null,
          pair: 'GBP/USD',
          timeframe: 'M5',
          entry_price: 1.3050,
          stop_loss: 1.3070,
          take_profit: 1.3010,
          exit_price: 1.3070,
          outcome: 'LOSS',
          pips: -20,
          realized_r: -1.0,
          net_pnl: -100,
          created_at: '2026-12-02T10:15:00.000Z'
        },
        // User B AUDUSD WIN with identical price/time as User A's AUDUSD signal -> MUST remain unmatched to User A!
        {
          id: 'tl-user-b-audusd',
          user_id: userB,
          watcher_id: watcherB,
          evaluation_id: null,
          trade_id: null,
          pair: 'AUDUSD',
          timeframe: 'M15',
          entry_price: 0.6500,
          stop_loss: 0.6480,
          take_profit: 0.6540,
          exit_price: 0.6540,
          outcome: 'WIN',
          pips: 40,
          realized_r: 2.0,
          net_pnl: 200,
          created_at: '2026-12-05T15:30:00.000Z'
        },
        // Two conflicting outcomes for User A NZDUSD 0.5900 -> triggers NEEDS_REVIEW!
        {
          id: 'tl-ambig-win',
          user_id: userA,
          watcher_id: watcherA,
          evaluation_id: null,
          trade_id: null,
          pair: 'NZDUSD',
          timeframe: 'M15',
          entry_price: 0.5900,
          stop_loss: 0.5880,
          take_profit: 0.5940,
          exit_price: 0.5940,
          outcome: 'WIN',
          pips: 40,
          realized_r: 2.0,
          created_at: '2026-12-06T09:00:00.000Z'
        },
        {
          id: 'tl-ambig-loss',
          user_id: userA,
          watcher_id: watcherA,
          evaluation_id: null,
          trade_id: null,
          pair: 'NZDUSD',
          timeframe: 'M15',
          entry_price: 0.5900,
          stop_loss: 0.5880,
          take_profit: 0.5940,
          exit_price: 0.5880,
          outcome: 'LOSS',
          pips: -20,
          realized_r: -1.0,
          created_at: '2026-12-06T09:05:00.000Z'
        }
      ],
      notification_history: [
        // Partial TP1 alert for TR-PARTIAL-1
        {
          id: 'nh-tp1',
          recipient: 'alice@example.com',
          channel: 'telegram',
          status: 'SENT',
          message: '🎯 TP1 HIT 🚨\nXAUUSD BUY hit TP1\nTrade ID: TR-PARTIAL-1\nENTRY — 2650.00\nEXIT — 2657.50\nRESULT — +75.0 pips (+1.5R)',
          sent_at: '2026-12-03T12:10:00.000Z',
          created_at: '2026-12-03T12:10:00.000Z'
        },
        // Cancellation alert for TR-CANCEL-1
        {
          id: 'nh-cancel',
          recipient: 'alice@example.com',
          channel: 'telegram',
          status: 'SENT',
          message: '⚠️ SETUP CANCELLED\nUSDCAD SELL setup invalidated before entry.\nTrade ID: TR-CANCEL-1',
          sent_at: '2026-12-04T12:30:00.000Z',
          created_at: '2026-12-04T12:30:00.000Z'
        }
      ]
    }
  });

  // First run
  const report1 = await runHistoricalReconciliation({
    supabase: mock.client,
    triggeredByUserId: adminUser,
    triggeredByEmail: 'gaks6535@gmail.com'
  });

  assert.equal(report1.persistenceStatus.persisted, true);
  // 7 distinct signals total: EURUSD WIN (consolidated from eval+fp), GBPUSD LOSS, XAUUSD PARTIAL, USDCAD CANCELLED, AUDUSD UNRESOLVED, NZDUSD NEEDS_REVIEW, USDJPY OPEN
  assert.equal(report1.summary.discoveredSignalsCount, 7, `Expected 7 consolidated signals, got ${report1.summary.discoveredSignalsCount}`);
  assert.equal(report1.summary.winCount, 1);
  assert.equal(report1.summary.lossCount, 1);
  assert.equal(report1.summary.partialTradesCount, 1);
  assert.equal(report1.summary.cancelledTradesCount, 1);
  assert.equal(report1.summary.openTradesCount, 1);
  assert.equal(report1.summary.unresolvedTradesCount, 1);
  assert.equal(report1.summary.ambiguousMatchesCount, 1);
  // User B's AUDUSD WIN must appear in unmatchedOutcomes (never attached to User A!)
  assert.equal(report1.summary.unmatchedOutcomesCount, 1);
  assert.equal(report1.unmatchedOutcomes[0].userId, userB);
  assert.equal(report1.unmatchedOutcomes[0].symbol, 'AUDUSD');

  // Verify consolidated EURUSD WIN retains BOTH watcher_evaluations and signal_fingerprints refs + trade_learning ref
  const eurusdWin = report1.discoveredSignals.find((t) => t.symbol === 'EURUSD');
  assert.ok(eurusdWin);
  assert.equal(eurusdWin.reconciliationStatus, 'WIN');
  assert.equal(eurusdWin.matchMethod, 'EXACT_ID');
  assert.ok(eurusdWin.signalReferences.some((r) => r.sourceTable === 'watcher_evaluations'));
  assert.ok(eurusdWin.signalReferences.some((r) => r.sourceTable === 'signal_fingerprints'));
  assert.ok(eurusdWin.outcomeReferences.some((r) => r.sourceTable === 'trade_learning' && r.recordId === 'tl-win-1'));

  // Verify legacy composite match
  const gbpusdLoss = report1.discoveredSignals.find((t) => t.symbol === 'GBPUSD');
  assert.ok(gbpusdLoss);
  assert.equal(gbpusdLoss.reconciliationStatus, 'LOSS');
  assert.equal(gbpusdLoss.matchMethod, 'COMPOSITE_MATCH');

  // Verify User A AUDUSD stayed UNRESOLVED and never picked up User B's outcome
  const audusdUnresolved = report1.unresolvedTrades.find((t) => t.symbol === 'AUDUSD');
  assert.ok(audusdUnresolved);
  assert.equal(audusdUnresolved.userId, userA);

  // Verify NZDUSD ambiguity was NOT guessed
  const nzdusdReview = report1.ambiguousMatches.find((t) => t.symbol === 'NZDUSD');
  assert.ok(nzdusdReview);
  assert.equal(nzdusdReview.reconciliationStatus, 'NEEDS_REVIEW');
  assert.equal(nzdusdReview.ambiguityDetails?.candidates.length, 2);

  // Verify zero writes ever targeted original tables
  const touchedSourceTables = mock.writeOperations.filter(
    (w) => !['backtest_import_runs', 'backtest_trades', 'backtest_trade_events'].includes(w.table)
  );
  assert.equal(touchedSourceTables.length, 0, 'Original historical/live tables must never be mutated');

  // Second run (idempotency check: zero duplicate trades or events!)
  const tradesCountAfterRun1 = mock.store.backtest_trades.length;
  const eventsCountAfterRun1 = mock.store.backtest_trade_events.length;

  const report2 = await runHistoricalReconciliation({
    supabase: mock.client,
    triggeredByUserId: adminUser,
    triggeredByEmail: 'gaks6535@gmail.com'
  });

  assert.equal(report2.persistenceStatus.persisted, true);
  assert.equal(mock.store.backtest_trades.length, tradesCountAfterRun1, 'Rerun must not create duplicate backtest_trades');
  assert.equal(mock.store.backtest_trade_events.length, eventsCountAfterRun1, 'Rerun must not create duplicate backtest_trade_events');
  assert.equal(mock.store.backtest_import_runs.length, 2, 'Audit trail logs both reconciliation runs');
});

test('3. Multi-stage TP1 -> TP2 events attach cleanly to same trade and classify WIN with full event timeline', () => {
  const uid = '33333333-3333-4333-8333-333333333333';
  const discovery = discoverSignalsAndOutcomesFromSnapshot({
    watchers: [],
    watcherEvaluations: [
      {
        id: 'ev-multi-tp',
        user_id: uid,
        watcher_id: 'w-multi',
        pair: 'XAUUSD',
        timeframe: 'M15',
        trade_sent: true,
        created_at: '2026-12-08T08:00:00.000Z',
        decision_snapshot: {
          attribution: {
            finalDecision: 'EXECUTE',
            tradeId: 'TR-MULTI-1',
            direction: 'BUY',
            pair: 'XAUUSD',
            entryPrice: 2600,
            stopLoss: 2590,
            takeProfit: 2630
          }
        }
      }
    ],
    signalFingerprints: [],
    signals: [],
    tradeLearning: [],
    executionLogs: [],
    notificationHistory: [
      {
        id: 'nh-1',
        recipient: 'trader@example.com',
        message: '🎯 TP1 HIT 🚨\nXAUUSD BUY hit TP1\nTrade ID: TR-MULTI-1\nENTRY — 2600\nEXIT — 2615\nRESULT — +150.0 pips (+1.5R)',
        sent_at: '2026-12-08T09:00:00.000Z'
      },
      {
        id: 'nh-2',
        recipient: 'trader@example.com',
        message: '🎯 TP2 HIT 🚨\nXAUUSD BUY hit TP2\nTrade ID: TR-MULTI-1\nENTRY — 2600\nEXIT — 2630\nRESULT — +300.0 pips (+3.0R)',
        sent_at: '2026-12-08T10:30:00.000Z'
      }
    ],
    notificationLogs: [],
    reconciliationAlerts: [],
    profiles: [{ id: uid, email: 'trader@example.com' }],
    telegramConnections: []
  });

  const result = reconcileHistoricalSignalsAndOutcomes(discovery.rawSignals, discovery.rawOutcomes);
  assert.equal(result.reconciledTrades.length, 1);
  const trade = result.reconciledTrades[0];
  assert.equal(trade.reconciliationStatus, 'WIN');
  assert.equal(trade.outcomeDetail, 'TP2_HIT');
  assert.equal(trade.events.length, 3); // SIGNAL_GENERATED + TP1_HIT + TP2_HIT
  assert.deepEqual(
    trade.events.map((e) => e.eventType),
    ['SIGNAL_GENERATED', 'TP1_HIT', 'TP2_HIT']
  );
});

test('4. Admin-only reconciliation endpoints enforce 401/403/200 and return full report', async () => {
  const adminUser = '00000000-0000-4000-8000-000000000001';
  const regularUser = '44444444-4444-4444-8444-444444444444';
  const mock = createReconciliationMockSupabase({
    users: [
      { id: adminUser, email: 'gaks6535@gmail.com', token: 'admin-jwt' },
      { id: regularUser, email: 'regular@example.com', token: 'user-jwt' }
    ],
    appAdmins: [adminUser],
    tables: {
      watcher_evaluations: [
        {
          id: 'ev-admin-test',
          user_id: regularUser,
          watcher_id: 'w-reg',
          pair: 'EURUSD',
          timeframe: 'H1',
          trade_sent: true,
          created_at: '2026-12-09T08:00:00.000Z',
          decision_snapshot: {
            attribution: {
              finalDecision: 'EXECUTE',
              tradeId: 'TR-ADMIN-RPT-1',
              direction: 'SELL',
              pair: 'EURUSD',
              entryPrice: 1.0600,
              stopLoss: 1.0620,
              takeProfit: 1.0560
            }
          }
        }
      ]
    }
  });

  // Anonymous -> 401
  const resAnon = createMockRes();
  await adminHandler(
    { method: 'GET', url: '/api/admin/reconciliation/report', headers: {} },
    resAnon,
    mock.client
  );
  assert.equal(resAnon.statusCode, 401);

  // Non-admin user -> 403
  const resNonAdmin = createMockRes();
  await adminHandler(
    {
      method: 'POST',
      url: '/api/admin/reconciliation/run',
      headers: { authorization: 'Bearer user-jwt' }
    },
    resNonAdmin,
    mock.client
  );
  assert.equal(resNonAdmin.statusCode, 403);

  // Admin POST /run -> 200
  const resAdminRun = createMockRes();
  await adminHandler(
    {
      method: 'POST',
      url: '/api/admin/reconciliation/run',
      headers: { authorization: 'Bearer admin-jwt' },
      body: {}
    },
    resAdminRun,
    mock.client
  );
  assert.equal(resAdminRun.statusCode, 200);
  assert.equal(resAdminRun.body.success, true);
  assert.equal(resAdminRun.body.report.summary.discoveredSignalsCount, 1);
  assert.equal(resAdminRun.body.report.summary.unresolvedTradesCount, 1);
  assert.ok(Array.isArray(resAdminRun.body.report.unrecoverableGaps));
  assert.ok(resAdminRun.body.report.unrecoverableGaps.length >= 2);

  // Admin GET /report -> 200 reading stored run
  const resAdminReport = createMockRes();
  await adminHandler(
    {
      method: 'GET',
      url: '/api/admin/reconciliation/report',
      headers: { authorization: 'Bearer admin-jwt' }
    },
    resAdminReport,
    mock.client
  );
  assert.equal(resAdminReport.statusCode, 200);
  assert.equal(resAdminReport.body.success, true);
  assert.equal(resAdminReport.body.source, 'stored_run');
  assert.equal(resAdminReport.body.report.summary.discoveredSignalsCount, 1);
});

async function main() {
  let passed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      console.log(`✅ PASS: ${t.name}`);
      passed++;
    } catch (err: any) {
      console.error(`❌ FAIL: ${t.name}`);
      console.error(err);
      process.exit(1);
    }
  }
  console.log(`\n[Historical Reconciliation Tests] ${passed}/${tests.length} passed.`);
}

main();
