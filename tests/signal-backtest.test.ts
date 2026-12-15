import assert from 'assert';
import {
  runSignalBacktest,
  RawBacktestTradeRow,
  RawBacktestTradeEventRow
} from '../src/lib/signal-backtest-engine.js';
import signalBacktestHandler from '../api/backtest/signals.js';

function createMockRes() {
  const res: any = {
    statusCode: 200,
    headers: {},
    body: null,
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

function createMockSupabaseForSignalBacktest(db: {
  backtest_trades: RawBacktestTradeRow[];
  backtest_trade_events: RawBacktestTradeEventRow[];
  profiles: any[];
  app_admins: any[];
}, callerContext?: { userId: string; isAdmin: boolean }) {
  const usersByToken: Record<string, any> = {
    'token-admin': { id: 'admin-1', email: 'gaks6535@gmail.com' },
    'token-user-a': { id: 'user-a', email: 'alice@example.com' },
    'token-user-b': { id: 'user-b', email: 'bob@example.com' }
  };

  function makeQuery(table: keyof typeof db) {
    let filters: Array<(row: any) => boolean> = [];
    let orderCol: string | null = null;
    let ascending = true;
    let rangeStart = 0;
    let rangeEnd = Infinity;

    const execute = async () => {
      let rows = [...(db[table] || [])];

      // Simulate Postgres RLS when callerContext is set (RLS client)
      if (callerContext && !callerContext.isAdmin) {
        if (table === 'backtest_trades' || table === 'backtest_trade_events') {
          rows = rows.filter((r: any) => r.user_id === callerContext.userId);
        }
      }

      for (const fn of filters) {
        rows = rows.filter(fn);
      }

      if (orderCol) {
        rows.sort((a: any, b: any) => {
          const av = String(a[orderCol!] || '');
          const bv = String(b[orderCol!] || '');
          return ascending ? av.localeCompare(bv) : bv.localeCompare(av);
        });
      }

      const sliced = rows.slice(rangeStart, rangeEnd === Infinity ? undefined : rangeEnd + 1);
      return { data: sliced, error: null };
    };

    const builder: any = {
      select() {
        return builder;
      },
      eq(col: string, val: any) {
        filters.push((r) => r[col] === val);
        return builder;
      },
      is(col: string, val: any) {
        filters.push((r) => (val === null ? r[col] === null || r[col] === undefined : r[col] === val));
        return builder;
      },
      order(col: string, opts?: { ascending?: boolean }) {
        orderCol = col;
        ascending = opts?.ascending !== false;
        return builder;
      },
      range(from: number, to: number) {
        rangeStart = from;
        rangeEnd = to;
        return builder;
      },
      limit(n: number) {
        rangeStart = 0;
        rangeEnd = n - 1;
        return builder;
      },
      async maybeSingle() {
        const res = await execute();
        return { data: res.data[0] || null, error: null };
      },
      then(resolve: any, reject: any) {
        return execute().then(resolve, reject);
      }
    };
    return builder;
  }

  return {
    auth: {
      async getUser(token: string) {
        const u = usersByToken[token];
        if (!u) return { data: { user: null }, error: { message: 'Invalid JWT' } };
        return { data: { user: u }, error: null };
      }
    },
    from(table: keyof typeof db) {
      return makeQuery(table);
    }
  } as any;
}

async function runTests() {
  // -------------------------------------------------------------------------
  // TEST 1: $10 Starting Balance, Fixed Dollar & Compounding, Drawdown, Streaks & Breakdowns
  // -------------------------------------------------------------------------
  {
    const rawTrades: RawBacktestTradeRow[] = [
      // Closed WIN (+2.0R) in Jan EURUSD M15 HYBRID
      {
        id: 't1',
        source_type: 'HISTORICAL_RECONCILED',
        user_id: 'user-a',
        trade_id: 'TR-1',
        symbol: 'EURUSD',
        timeframe: 'M15',
        direction: 'BUY',
        entry_timestamp: '2026-01-05T10:00:00Z',
        exit_timestamp: '2026-01-05T12:00:00Z',
        entry_price: 1.09,
        stop_loss: 1.088,
        take_profit: 1.094,
        exit_price: 1.094,
        risk_amount: 100,
        gross_pnl: 200,
        net_pnl: 200,
        realized_r: 2.0,
        reconciliation_status: 'WIN',
        outcome_detail: 'TP_HIT',
        reconciliation_key: 'rk-1',
        raw_signal_snapshot: { strategyMode: 'HYBRID' }
      },
      // Closed LOSS (-1.0R) in Jan XAUUSD H1 RULE_ONLY
      {
        id: 't2',
        source_type: 'HISTORICAL_RECONCILED',
        user_id: 'user-a',
        trade_id: 'TR-2',
        symbol: 'XAUUSD',
        timeframe: 'H1',
        direction: 'SELL',
        entry_timestamp: '2026-01-12T10:00:00Z',
        exit_timestamp: '2026-01-12T13:00:00Z',
        entry_price: 2650,
        stop_loss: 2660,
        take_profit: 2630,
        exit_price: 2660,
        risk_amount: 100,
        gross_pnl: -100,
        net_pnl: -100,
        realized_r: -1.0,
        reconciliation_status: 'LOSS',
        outcome_detail: 'SL_HIT',
        reconciliation_key: 'rk-2',
        raw_signal_snapshot: { strategyMode: 'RULE_ONLY' }
      },
      // Closed LOSS (-1.0R) in Feb EURUSD M15 HYBRID
      {
        id: 't3',
        source_type: 'HISTORICAL_RECONCILED',
        user_id: 'user-a',
        trade_id: 'TR-3',
        symbol: 'EURUSD',
        timeframe: 'M15',
        direction: 'BUY',
        entry_timestamp: '2026-02-02T09:00:00Z',
        exit_timestamp: '2026-02-02T11:00:00Z',
        entry_price: 1.08,
        stop_loss: 1.078,
        take_profit: 1.084,
        exit_price: 1.078,
        risk_amount: 100,
        gross_pnl: -100,
        net_pnl: -100,
        realized_r: -1.0,
        reconciliation_status: 'LOSS',
        outcome_detail: 'SL_HIT',
        reconciliation_key: 'rk-3',
        raw_signal_snapshot: { strategyMode: 'HYBRID' }
      },
      // Closed WIN (+3.0R) in Feb EURUSD M15 HYBRID
      {
        id: 't4',
        source_type: 'HISTORICAL_RECONCILED',
        user_id: 'user-a',
        trade_id: 'TR-4',
        symbol: 'EURUSD',
        timeframe: 'M15',
        direction: 'SELL',
        entry_timestamp: '2026-02-10T14:00:00Z',
        exit_timestamp: '2026-02-10T17:00:00Z',
        entry_price: 1.085,
        stop_loss: 1.087,
        take_profit: 1.079,
        exit_price: 1.079,
        risk_amount: 100,
        gross_pnl: 300,
        net_pnl: 300,
        realized_r: 3.0,
        reconciliation_status: 'WIN',
        outcome_detail: 'TP_HIT',
        reconciliation_key: 'rk-4',
        raw_signal_snapshot: { strategyMode: 'HYBRID' }
      },
      // Excluded non-closed statuses (must NEVER affect win rate or P/L!)
      {
        id: 't5-open',
        source_type: 'HISTORICAL_RECONCILED',
        user_id: 'user-a',
        symbol: 'GBPUSD',
        timeframe: 'H1',
        direction: 'BUY',
        entry_timestamp: '2026-02-15T08:00:00Z',
        reconciliation_status: 'OPEN',
        reconciliation_key: 'rk-5'
      },
      {
        id: 't6-cancel',
        source_type: 'HISTORICAL_RECONCILED',
        user_id: 'user-a',
        symbol: 'GBPUSD',
        timeframe: 'H1',
        direction: 'SELL',
        entry_timestamp: '2026-02-16T08:00:00Z',
        reconciliation_status: 'CANCELLED',
        reconciliation_key: 'rk-6'
      },
      {
        id: 't7-unres',
        source_type: 'HISTORICAL_RECONCILED',
        user_id: 'user-a',
        symbol: 'USDJPY',
        timeframe: 'M5',
        direction: 'BUY',
        entry_timestamp: '2026-02-17T08:00:00Z',
        reconciliation_status: 'UNRESOLVED',
        reconciliation_key: 'rk-7'
      },
      {
        id: 't8-review',
        source_type: 'HISTORICAL_RECONCILED',
        user_id: 'user-a',
        symbol: 'USDJPY',
        timeframe: 'M5',
        direction: 'SELL',
        entry_timestamp: '2026-02-18T08:00:00Z',
        reconciliation_status: 'NEEDS_REVIEW',
        reconciliation_key: 'rk-8'
      },
      // SIMULATED Candle Backtest row — must be strictly ignored by Signal Backtest!
      {
        id: 'sim-candle-row',
        backtest_run_id: 'candle-run-999',
        source_type: 'SIMULATED',
        user_id: 'user-a',
        symbol: 'EURUSD',
        timeframe: 'M15',
        direction: 'LONG',
        entry_timestamp: '2026-02-19T08:00:00Z',
        exit_timestamp: '2026-02-19T09:00:00Z',
        net_pnl: 99999,
        realized_r: 50,
        reconciliation_status: 'WIN',
        reconciliation_key: null
      }
    ];

    // Fixed $1 risk on $10 starting balance
    const fixedSim = runSignalBacktest({
      rawTrades,
      rawEvents: [],
      simulation: { startingBalance: 10, riskMode: 'FIXED_DOLLAR', fixedRiskAmount: 1 }
    });

    // Equity path: $10 -> +2 -> $12 -> -1 -> $11 -> -1 -> $10 -> +3 -> $13
    assert.strictEqual(fixedSim.metrics.totalSignalsMatched, 8, 'SIMULATED row excluded; 8 historical signals matched');
    assert.strictEqual(fixedSim.metrics.totalClosedTrades, 4, '4 closed trades (OPEN/CANCELLED/UNRESOLVED/NEEDS_REVIEW excluded)');
    assert.strictEqual(fixedSim.metrics.wins, 2);
    assert.strictEqual(fixedSim.metrics.losses, 2);
    assert.strictEqual(fixedSim.metrics.winRate, 50);
    assert.strictEqual(fixedSim.metrics.grossProfit, 5);
    assert.strictEqual(fixedSim.metrics.grossLoss, 2);
    assert.strictEqual(fixedSim.metrics.netProfit, 3);
    assert.strictEqual(fixedSim.metrics.endingBalance, 13);
    assert.strictEqual(fixedSim.metrics.profitFactor, 2.5);
    assert.strictEqual(fixedSim.metrics.averageRealizedR, 0.75); // (2 - 1 - 1 + 3) / 4 = 0.75R
    assert.strictEqual(fixedSim.metrics.maxDrawdownCurrency, 2); // Peak 12 -> Trough 10
    assert.strictEqual(fixedSim.metrics.maxDrawdownPercent, 16.67); // 2 / 12 = 16.67%
    assert.strictEqual(fixedSim.metrics.maxConsecutiveWins, 1);
    assert.strictEqual(fixedSim.metrics.maxConsecutiveLosses, 2);
    assert.strictEqual(fixedSim.completeness.excludedCounts.open, 1);
    assert.strictEqual(fixedSim.completeness.excludedCounts.cancelled, 1);
    assert.strictEqual(fixedSim.completeness.excludedCounts.unresolved, 1);
    assert.strictEqual(fixedSim.completeness.excludedCounts.needsReview, 1);

    // Breakdown checks
    assert.strictEqual(fixedSim.breakdowns.byPair.find((r) => r.key === 'EURUSD')?.closedTrades, 3);
    assert.strictEqual(fixedSim.breakdowns.byTimeframe.find((r) => r.key === 'M15')?.netProfit, 4);
    assert.strictEqual(fixedSim.breakdowns.byStrategy.find((r) => r.key === 'RULE_ONLY')?.losses, 1);
    assert.strictEqual(fixedSim.breakdowns.byMonth.map((m) => m.key).join(','), '2026-01,2026-02');

    // Percentage compounding (10% of current balance on $10 account)
    // t1 (+2R @ 10% of $10 = +$2.00) -> $12.00
    // t2 (-1R @ 10% of $12 = -$1.20) -> $10.80
    // t3 (-1R @ 10% of $10.80 = -$1.08) -> $9.72
    // t4 (+3R @ 10% of $9.72 = +$2.916 => +$2.92) -> $12.64
    const compoundSim = runSignalBacktest({
      rawTrades,
      rawEvents: [],
      simulation: { startingBalance: 10, riskMode: 'PERCENT_COMPOUNDING', riskPercent: 10 }
    });
    assert.strictEqual(compoundSim.metrics.endingBalance, 12.64);
    assert.strictEqual(compoundSim.metrics.netProfit, 2.64);

    // Recorded P/L mode (uses exact recorded net_pnl & risk_amount)
    const recordedSim = runSignalBacktest({
      rawTrades,
      rawEvents: [],
      simulation: { startingBalance: 1000, riskMode: 'RECORDED' }
    });
    assert.strictEqual(recordedSim.metrics.grossProfit, 500);
    assert.strictEqual(recordedSim.metrics.grossLoss, 200);
    assert.strictEqual(recordedSim.metrics.netProfit, 300);

    // Date & Pair Filter checks
    const filteredJanEurusd = runSignalBacktest({
      rawTrades,
      rawEvents: [],
      filters: { dateFrom: '2026-01-01', dateTo: '2026-01-31', pair: 'EURUSD', strategy: 'HYBRID' },
      simulation: { startingBalance: 10, riskMode: 'FIXED_DOLLAR', fixedRiskAmount: 1 }
    });
    assert.strictEqual(filteredJanEurusd.metrics.totalClosedTrades, 1);
    assert.strictEqual(filteredJanEurusd.metrics.wins, 1);
    assert.strictEqual(filteredJanEurusd.metrics.netProfit, 2);

    console.log('✅ PASS: 1. $10 balance fixed/compounding/recorded simulations, exclusions, streaks, drawdown, and breakdowns');
  }

  // -------------------------------------------------------------------------
  // TEST 2: Partial TP, Multi-Exit Consolidation, Cross-Table Dedup & Incomplete Data Non-Fabrication
  // -------------------------------------------------------------------------
  {
    const rawTrades: RawBacktestTradeRow[] = [
      // Signal A: TP1 (+0.8R / +$80) then remaining position SL (-0.5R / -$50) -> Net +0.3R / +$30 -> 1 Trade, 1 Win
      {
        id: 'p1',
        source_type: 'HISTORICAL_RECONCILED',
        user_id: 'user-a',
        trade_id: 'TR-PARTIAL-WIN',
        symbol: 'GBPUSD',
        timeframe: 'H1',
        direction: 'BUY',
        entry_timestamp: '2026-03-01T08:00:00Z',
        exit_timestamp: '2026-03-01T14:00:00Z',
        entry_price: 1.27,
        stop_loss: 1.268,
        take_profit: 1.276,
        exit_price: 1.268,
        risk_amount: 100,
        // Note: reconciliation pickNum stored only the last event (-50 / -0.5R) on trade row; events hold both legs!
        net_pnl: -50,
        realized_r: -0.5,
        reconciliation_status: 'PARTIAL',
        outcome_detail: 'TP1_THEN_SL',
        reconciliation_key: 'rk-p1'
      },
      // Signal B: TP1 (+0.3R / +$30) then remaining position SL (-0.7R / -$70) -> Net -0.4R / -$40 -> 1 Trade, 1 Loss
      {
        id: 'p2',
        source_type: 'HISTORICAL_RECONCILED',
        user_id: 'user-a',
        trade_id: 'TR-PARTIAL-LOSS',
        symbol: 'GBPUSD',
        timeframe: 'H1',
        direction: 'SELL',
        entry_timestamp: '2026-03-02T08:00:00Z',
        exit_timestamp: '2026-03-02T14:00:00Z',
        entry_price: 1.27,
        stop_loss: 1.272,
        take_profit: 1.264,
        exit_price: 1.272,
        risk_amount: 100,
        net_pnl: null,
        realized_r: null,
        reconciliation_status: 'PARTIAL',
        outcome_detail: 'TP1_THEN_SL',
        reconciliation_key: 'rk-p2'
      },
      // Signal C: WIN outcome without recorded net_pnl or realized_r -> Win rate includes WIN, financial simulation excludes without fabricating!
      {
        id: 'p3-incomplete',
        source_type: 'HISTORICAL_RECONCILED',
        user_id: 'user-a',
        trade_id: 'TR-NO-PNL',
        symbol: 'EURUSD',
        timeframe: 'M15',
        direction: 'BUY',
        entry_timestamp: '2026-03-03T08:00:00Z',
        exit_timestamp: '2026-03-03T10:00:00Z',
        entry_price: 1.08,
        stop_loss: 1.078,
        take_profit: 1.084,
        exit_price: 1.084,
        risk_amount: null,
        net_pnl: null,
        realized_r: null,
        reconciliation_status: 'WIN',
        outcome_detail: 'TP_HIT',
        reconciliation_key: 'rk-p3'
      }
    ];

    const rawEvents: RawBacktestTradeEventRow[] = [
      // Signal A events (plus a duplicate notification_history TP1_HIT within 2 mins that must be deduplicated!)
      {
        id: 'e1',
        backtest_trade_id: 'p1',
        event_type: 'SIGNAL_GENERATED',
        event_timestamp: '2026-03-01T08:00:00Z',
        source_table: 'watcher_evaluations'
      },
      {
        id: 'e2',
        backtest_trade_id: 'p1',
        event_type: 'TP1_HIT',
        event_timestamp: '2026-03-01T10:00:00Z',
        price: 1.273,
        realized_r: 0.8,
        net_pnl: 80,
        source_table: 'execution_logs'
      },
      {
        id: 'e2-dup',
        backtest_trade_id: 'p1',
        event_type: 'TP1_HIT',
        event_timestamp: '2026-03-01T10:01:00Z',
        price: 1.273,
        realized_r: 0.8,
        net_pnl: 80,
        source_table: 'notification_history'
      },
      {
        id: 'e3',
        backtest_trade_id: 'p1',
        event_type: 'SL_HIT',
        event_timestamp: '2026-03-01T14:00:00Z',
        price: 1.268,
        realized_r: -0.5,
        net_pnl: -50,
        source_table: 'execution_logs'
      },
      // Signal B events (TP1 +0.3R then SL -0.7R)
      {
        id: 'e4',
        backtest_trade_id: 'p2',
        event_type: 'TP1_HIT',
        event_timestamp: '2026-03-02T10:00:00Z',
        price: 1.267,
        realized_r: 0.3,
        net_pnl: 30,
        source_table: 'execution_logs'
      },
      {
        id: 'e5',
        backtest_trade_id: 'p2',
        event_type: 'SL_HIT',
        event_timestamp: '2026-03-02T14:00:00Z',
        price: 1.272,
        realized_r: -0.7,
        net_pnl: -70,
        source_table: 'execution_logs'
      }
    ];

    const res = runSignalBacktest({
      rawTrades,
      rawEvents,
      simulation: { startingBalance: 1000, riskMode: 'RECORDED' }
    });

    assert.strictEqual(res.metrics.totalClosedTrades, 3, 'Each multi-exit signal counted exactly once');
    assert.strictEqual(res.metrics.wins, 2, 'Signal A (net +$30) + Signal C (WIN) = 2 wins');
    assert.strictEqual(res.metrics.losses, 1, 'Signal B (net -$40) = 1 loss');
    assert.strictEqual(res.metrics.grossProfit, 30, 'Only Signal A (+30) priced; Signal C missing P/L NOT fabricated');
    assert.strictEqual(res.metrics.grossLoss, 40, 'Signal B (-40) counted as net loss');
    assert.strictEqual(res.metrics.netProfit, -10);
    assert.strictEqual(res.completeness.financialSimulationSampleSize, 2);
    assert.strictEqual(res.completeness.incompleteCounts.totalClosedWithIncompleteMetrics, 1);
    assert.strictEqual(res.completeness.hasIncompleteHistoricalData, true);
    assert.strictEqual(res.trades[0].exitCount, 2, 'Cross-table TP1 duplicate merged into 2 exit legs');
    assert.strictEqual(res.trades[0].recordedRealizedR, 0.3);
    assert.strictEqual(res.trades[1].recordedRealizedR, -0.4);
    assert.strictEqual(res.trades[2].includedInFinancialSimulation, false);

    console.log('✅ PASS: 2. Partial TPs, remaining losses, multi-exit consolidation, and non-fabrication verified');
  }

  // -------------------------------------------------------------------------
  // TEST 3: API Auth, User Ownership & RLS Isolation, and Admin Inspection
  // -------------------------------------------------------------------------
  {
    const db = {
      backtest_trades: [
        {
          id: 'ua-1',
          source_type: 'HISTORICAL_RECONCILED',
          user_id: 'user-a',
          symbol: 'EURUSD',
          timeframe: 'H1',
          direction: 'BUY',
          entry_timestamp: '2026-04-01T10:00:00Z',
          exit_timestamp: '2026-04-01T12:00:00Z',
          risk_amount: 10,
          net_pnl: 20,
          realized_r: 2.0,
          reconciliation_status: 'WIN',
          reconciliation_key: 'rk-ua-1'
        },
        {
          id: 'ub-1',
          source_type: 'HISTORICAL_RECONCILED',
          user_id: 'user-b',
          symbol: 'XAUUSD',
          timeframe: 'M15',
          direction: 'SELL',
          entry_timestamp: '2026-04-02T10:00:00Z',
          exit_timestamp: '2026-04-02T12:00:00Z',
          risk_amount: 10,
          net_pnl: -10,
          realized_r: -1.0,
          reconciliation_status: 'LOSS',
          reconciliation_key: 'rk-ub-1'
        },
        {
          id: 'sim-row',
          backtest_run_id: 'run-1',
          source_type: 'SIMULATED',
          user_id: 'user-a',
          symbol: 'EURUSD',
          timeframe: 'H1',
          direction: 'LONG',
          entry_timestamp: '2026-04-03T10:00:00Z',
          exit_timestamp: '2026-04-03T11:00:00Z',
          net_pnl: 5000,
          realized_r: 10,
          reconciliation_status: 'WIN'
        }
      ],
      backtest_trade_events: [],
      profiles: [
        { id: 'admin-1', email: 'gaks6535@gmail.com', full_name: 'Admin' },
        { id: 'user-a', email: 'alice@example.com', full_name: 'Alice' },
        { id: 'user-b', email: 'bob@example.com', full_name: 'Bob' }
      ],
      app_admins: []
    };

    const adminSupa = createMockSupabaseForSignalBacktest(db);

    // 3a. Unauthenticated -> 401
    const unauthRes = createMockRes();
    await signalBacktestHandler(
      { method: 'GET', headers: {}, query: {} },
      unauthRes,
      { authSupabase: adminSupa, rlsSupabase: adminSupa, adminSupabase: adminSupa }
    );
    assert.strictEqual(unauthRes.statusCode, 401);

    // 3b. User A requesting User B -> 403 Forbidden
    const userAForBRes = createMockRes();
    const userARlsSupa = createMockSupabaseForSignalBacktest(db, { userId: 'user-a', isAdmin: false });
    await signalBacktestHandler(
      { method: 'GET', headers: { authorization: 'Bearer token-user-a' }, query: { userId: 'user-b' } },
      userAForBRes,
      { authSupabase: adminSupa, rlsSupabase: userARlsSupa, adminSupabase: adminSupa }
    );
    assert.strictEqual(userAForBRes.statusCode, 403);

    // 3c. User A requesting ALL -> 403 Forbidden
    const userAForAllRes = createMockRes();
    await signalBacktestHandler(
      { method: 'GET', headers: { authorization: 'Bearer token-user-a' }, query: { userId: 'ALL' } },
      userAForAllRes,
      { authSupabase: adminSupa, rlsSupabase: userARlsSupa, adminSupabase: adminSupa }
    );
    assert.strictEqual(userAForAllRes.statusCode, 403);

    // 3d. User A requesting own data -> 200, strictly scoped to User A and excludes SIMULATED
    const userAOwnRes = createMockRes();
    await signalBacktestHandler(
      {
        method: 'GET',
        headers: { authorization: 'Bearer token-user-a' },
        query: { startingBalance: '10', riskMode: 'FIXED_DOLLAR', fixedRiskAmount: '1' }
      },
      userAOwnRes,
      { authSupabase: adminSupa, rlsSupabase: userARlsSupa, adminSupabase: adminSupa }
    );
    assert.strictEqual(userAOwnRes.statusCode, 200);
    assert.strictEqual(userAOwnRes.body.isAdmin, false);
    assert.strictEqual(userAOwnRes.body.rawTrades.length, 1);
    assert.strictEqual(userAOwnRes.body.rawTrades[0].id, 'ua-1');
    assert.strictEqual(userAOwnRes.body.result.metrics.netProfit, 2);

    // 3e. Authorized Admin inspecting ALL permitted accounts -> sees both User A and User B, still excludes SIMULATED
    const adminAllRes = createMockRes();
    const adminRlsSupa = createMockSupabaseForSignalBacktest(db, { userId: 'admin-1', isAdmin: true });
    await signalBacktestHandler(
      { method: 'GET', headers: { authorization: 'Bearer token-admin' }, query: { userId: 'ALL' } },
      adminAllRes,
      { authSupabase: adminSupa, rlsSupabase: adminRlsSupa, adminSupabase: adminSupa }
    );
    assert.strictEqual(adminAllRes.statusCode, 200);
    assert.strictEqual(adminAllRes.body.isAdmin, true);
    assert.strictEqual(adminAllRes.body.rawTrades.length, 2);
    assert.strictEqual(adminAllRes.body.permittedAccounts.length, 3);

    // 3f. Authorized Admin inspecting specific account User B -> sees only User B
    const adminUserBRes = createMockRes();
    await signalBacktestHandler(
      { method: 'GET', headers: { authorization: 'Bearer token-admin' }, query: { userId: 'user-b' } },
      adminUserBRes,
      { authSupabase: adminSupa, rlsSupabase: adminRlsSupa, adminSupabase: adminSupa }
    );
    assert.strictEqual(adminUserBRes.statusCode, 200);
    assert.strictEqual(adminUserBRes.body.rawTrades.length, 1);
    assert.strictEqual(adminUserBRes.body.rawTrades[0].id, 'ub-1');

    console.log('✅ PASS: 3. /api/backtest/signals enforces 401/403, strict user ownership/RLS, admin account inspection, and simulated isolation');
  }

  console.log('[Signal Backtest Tests] 3/3 passed.');
}

runTests().catch((err) => {
  console.error('Signal Backtest test failed:', err);
  process.exit(1);
});
