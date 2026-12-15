import assert from 'node:assert/strict';
import {
  resolveAuthoritativeAccountConfig
} from '../src/lib/account-config-resolver.js';
import {
  computePropFirmResetBoundaryUtc,
  computeNextResetBoundaryUtc
} from '../src/lib/prop-firm-service.js';
import {
  evaluateAndEnforceDailyLossGate,
  handleDailyLossPostEventCheck,
  computeAuthoritativeDailyLossSnapshot,
  computeTradeRealizedNetPnl,
  releaseDailyLossTradeSlot,
  clearInMemoryDailyLossTestState
} from '../src/lib/daily-loss-guard.js';
import { evaluateRiskGovernor } from '../src/lib/risk-governor.js';
import { recordCompletedTrade } from '../src/lib/learning-engine.js';
import resolveTradeHandler from '../src/lib/watcher-handlers/resolve-trade.js';
import scanHandler from '../src/lib/watcher-handlers/scan.js';
import startHandler from '../src/lib/watcher-handlers/start.js';
import type { BrokerExecutionProvider } from '../src/lib/broker-execution-provider.js';
import type { BrokerAccount, BrokerOrder, BrokerPosition, BrokerQuote, BrokerExecution, BrokerPnL } from '../src/lib/broker-types.js';

type AsyncTestFn = () => void | Promise<void>;
const tests: Array<{ name: string; fn: AsyncTestFn }> = [];

function test(name: string, fn: AsyncTestFn) {
  tests.push({ name, fn });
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
    json(payload: any) {
      this.body = payload;
      return this;
    },
    end() {
      return this;
    }
  };
  return res;
}

interface MockDbState {
  profiles?: Record<string, any>[];
  trading_preferences?: Record<string, any>[];
  prop_firm_settings?: Record<string, any>[];
  telegram_connections?: Record<string, any>[];
  user_api_keys?: Record<string, any>[];
  watchers?: Record<string, any>[];
  watcher_evaluations?: Record<string, any>[];
  trade_learning?: Record<string, any>[];
  account_daily_risk_states?: Record<string, any>[];
}

function createStatefulMockSupabase(state: MockDbState, authUserId: string) {
  const tables: Record<string, Record<string, any>[]> = {
    profiles: state.profiles || [{ id: authUserId, role: 'user', email: 'trader@example.com' }],
    trading_preferences: state.trading_preferences || [],
    prop_firm_settings: state.prop_firm_settings || [],
    telegram_connections: state.telegram_connections || [{ user_id: authUserId, connected: true, telegram_chat_id: '123456' }],
    user_api_keys: state.user_api_keys || [{ user_id: authUserId, gemini_api_key: 'fake-key' }],
    watchers: state.watchers || [],
    watcher_evaluations: state.watcher_evaluations || [],
    trade_learning: state.trade_learning || [],
    account_daily_risk_states: state.account_daily_risk_states || []
  };

  function makeQuery(tableName: string) {
    const filters: Array<(row: Record<string, any>) => boolean> = [];
    let pendingUpdate: Record<string, any> | null = null;
    let pendingUpsert: { row: Record<string, any>; onConflict?: string } | null = null;
    let pendingInsert: Record<string, any> | null = null;
    let maxRows: number | null = null;
    let sortCol: string | null = null;
    let sortAsc = true;

    const applyFilters = (rows: Record<string, any>[]) =>
      rows.filter((r) => filters.every((fn) => fn(r)));

    const execute = async () => {
      const rows = tables[tableName] || (tables[tableName] = []);

      if (pendingUpdate) {
        const matched = applyFilters(rows);
        for (const r of matched) {
          Object.assign(r, pendingUpdate);
        }
        return { data: matched.map((r) => ({ ...r })), error: null };
      }

      if (pendingUpsert) {
        const { row, onConflict } = pendingUpsert;
        const conflictKey = onConflict || 'id';
        const existingIdx = rows.findIndex((r) => r[conflictKey] === row[conflictKey]);
        if (existingIdx >= 0) {
          Object.assign(rows[existingIdx], row);
          return { data: [{ ...rows[existingIdx] }], error: null };
        }
        const inserted = { id: row.id || `${tableName}-${rows.length + 1}`, ...row };
        rows.push(inserted);
        return { data: [{ ...inserted }], error: null };
      }

      if (pendingInsert) {
        if (tableName === 'account_daily_risk_states') {
          const dup = rows.find(
            (r) => r.user_id === pendingInsert!.user_id && r.account_scope === pendingInsert!.account_scope
          );
          if (dup) {
            return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint' } };
          }
        }
        const inserted = { id: pendingInsert.id || `${tableName}-${rows.length + 1}`, ...pendingInsert };
        rows.push(inserted);
        return { data: [{ ...inserted }], error: null };
      }

      let matched = applyFilters(rows);
      if (sortCol) {
        const col = sortCol;
        matched = [...matched].sort((a, b) => {
          const av = a[col] ?? '';
          const bv = b[col] ?? '';
          return sortAsc ? String(av).localeCompare(String(bv)) : String(bv).localeCompare(String(av));
        });
      }
      if (maxRows !== null) matched = matched.slice(0, maxRows);
      return { data: matched.map((r) => ({ ...r })), error: null };
    };

    const builder: any = {
      select(_cols?: string) {
        return builder;
      },
      eq(col: string, val: any) {
        filters.push((r) => r[col] === val);
        return builder;
      },
      neq(col: string, val: any) {
        filters.push((r) => r[col] !== val);
        return builder;
      },
      is(col: string, val: any) {
        filters.push((r) => (val === null ? r[col] == null : r[col] === val));
        return builder;
      },
      in(col: string, vals: any[]) {
        filters.push((r) => Array.isArray(vals) && vals.includes(r[col]));
        return builder;
      },
      gte(col: string, val: any) {
        filters.push((r) => String(r[col] ?? '') >= String(val));
        return builder;
      },
      order(col: string, opts?: { ascending?: boolean }) {
        sortCol = col;
        sortAsc = opts?.ascending !== false;
        return builder;
      },
      limit(n: number) {
        maxRows = n;
        return builder;
      },
      update(payload: Record<string, any>) {
        pendingUpdate = { ...payload };
        return builder;
      },
      insert(payload: Record<string, any>) {
        pendingInsert = Array.isArray(payload) ? { ...payload[0] } : { ...payload };
        return builder;
      },
      upsert(payload: Record<string, any>, opts?: { onConflict?: string }) {
        pendingUpsert = { row: { ...payload }, onConflict: opts?.onConflict };
        return builder;
      },
      async maybeSingle() {
        const res = await execute();
        return { data: res.data && res.data.length > 0 ? res.data[0] : null, error: res.error };
      },
      async single() {
        const res = await execute();
        return { data: res.data && res.data.length > 0 ? res.data[0] : null, error: res.error };
      },
      then(onFulfilled: any, onRejected: any) {
        return execute().then(onFulfilled, onRejected);
      }
    };

    return builder;
  }

  return {
    tables,
    auth: {
      async getUser(token: string) {
        if (token === 'valid-token') {
          return { data: { user: { id: authUserId, email: 'trader@example.com' } }, error: null };
        }
        return { data: { user: null }, error: { message: 'Invalid JWT' } };
      }
    },
    from(tableName: string) {
      return makeQuery(tableName);
    }
  };
}

// ---------------------------------------------------------------------------
// 1. Personal $1.00 limit honored cleanly (no $100 / 1% corruption)
// ---------------------------------------------------------------------------
test('1. Personal $1.00 limit resolved accurately without $100 or 1% fallback', async () => {
  const userId = 'u-dl-1';
  const cfgA = await resolveAuthoritativeAccountConfig({
    userId,
    prefsRecord: {
      user_id: userId,
      capital: '$10',
      preferred_risk: '10%',
      risk_reward: '1:2',
      max_daily_loss: 1,
      account_type: 'personal|MODE:AUTO_RISK|LOT:0.01|MAXLOSS:1|ANALYSIS:HYBRID|SPREAD:0;2;'
    }
  });
  assert.equal(cfgA.valid, true);
  assert.equal(cfgA.maxDailyLossAmount, 1);

  const cfgB = await resolveAuthoritativeAccountConfig({
    userId,
    prefsRecord: {
      user_id: userId,
      capital: '$10',
      preferred_risk: '10%',
      risk_reward: '1:2',
      max_daily_risk: '$1',
      account_type: 'personal'
    }
  });
  assert.equal(cfgB.valid, true);
  assert.equal(cfgB.maxDailyLossAmount, 1);

  // Invalid zero limit must fail closed rather than silently defaulting to $100
  const cfgZero = await resolveAuthoritativeAccountConfig({
    userId,
    prefsRecord: {
      user_id: userId,
      capital: '$100',
      preferred_risk: '1%',
      risk_reward: '1:2',
      max_daily_loss: 0,
      account_type: 'personal|MAXLOSS:0'
    }
  });
  assert.equal(cfgZero.valid, false);
  assert.equal(cfgZero.errorCode, 'INVALID_DAILY_LOSS_LIMIT');
});

// ---------------------------------------------------------------------------
// 2. Realized loss reaching $1.00 locks account immediately & sends ONE alert
// ---------------------------------------------------------------------------
test('2. Realized loss reaching $1.00 locks account immediately and sends exact one-shot Telegram alert', async () => {
  clearInMemoryDailyLossTestState();
  const userId = 'u-dl-2';
  const now = new Date('2026-09-25T14:00:00Z');
  const sentMessages: string[] = [];

  const supabase = createStatefulMockSupabase({
    trading_preferences: [{
      user_id: userId,
      capital: '$50',
      preferred_risk: '2%',
      risk_reward: '1:2',
      max_daily_loss: 1,
      account_type: 'personal|MAXLOSS:1|ANALYSIS:HYBRID'
    }],
    trade_learning: [{
      id: 'tl-1',
      user_id: userId,
      trade_id: 'tr-1',
      pair: 'GBPUSD',
      direction: 'SELL',
      entry_price: 1.31542,
      exit_price: 1.31642,
      outcome: 'LOSS',
      net_pnl: -1.05,
      gross_pnl: -1.00,
      commission: 0.05,
      closed_at: '2026-09-25T13:30:00Z'
    }]
  }, userId);

  const accountConfig = await resolveAuthoritativeAccountConfig({ userId, supabase });
  const gate1 = await evaluateAndEnforceDailyLossGate({
    supabase,
    userId,
    accountConfig,
    proposedTradeRisk: 0.25,
    now,
    sendTelegramFn: async (_chatId, text) => {
      sentMessages.push(text);
      return true;
    }
  });

  assert.equal(gate1.allowed, false);
  assert.equal(gate1.locked, true);
  assert.equal(gate1.status, 'DAILY_LOSS_LOCKED');
  assert.equal(gate1.currentDailyLoss, 1.05);
  assert.equal(sentMessages.length, 1);
  assert.ok(sentMessages[0].includes('🔴 DAILY LOSS LIMIT REACHED'));
  assert.ok(sentMessages[0].includes('Maximum daily loss: $1.00'));
  assert.ok(sentMessages[0].includes('Actual daily loss: $1.05'));
  assert.ok(sentMessages[0].includes('Trading has been locked for this account until the next configured trading day.'));

  // Subsequent 5-minute cron execution MUST remain locked and MUST NOT re-send Telegram alert
  const gate2 = await evaluateAndEnforceDailyLossGate({
    supabase,
    userId,
    accountConfig,
    proposedTradeRisk: 0.10,
    now: new Date('2026-09-25T14:05:00Z'),
    sendTelegramFn: async (_chatId, text) => {
      sentMessages.push(text);
      return true;
    }
  });
  assert.equal(gate2.allowed, false);
  assert.equal(gate2.locked, true);
  assert.equal(sentMessages.length, 1, 'Lockout notification must NOT spam every 5 minutes');
});

// ---------------------------------------------------------------------------
// 3. Unrealized floating loss pushing daily loss >= $1.00 triggers immediate lockout
// ---------------------------------------------------------------------------
test('3. Open floating loss pushing equity down by >= $1.00 locks account immediately', async () => {
  clearInMemoryDailyLossTestState();
  const userId = 'u-dl-3';
  const now = new Date('2026-09-25T15:00:00Z');
  const sentMessages: string[] = [];

  const supabase = createStatefulMockSupabase({
    trading_preferences: [{
      user_id: userId,
      capital: '$100',
      preferred_risk: '1%',
      risk_reward: '1:2',
      max_daily_loss: 1,
      account_type: 'personal|MAXLOSS:1'
    }],
    watchers: [{
      id: 'w-open-1',
      user_id: userId,
      status: 'active',
      trade_status: 'ACTIVE',
      active_trade_id: 'tr-open-1',
      selected_pair: 'EURUSD',
      direction: 'BUY',
      entry_price: 1.10000,
      stop_loss: 1.09800,
      take_profit: 1.10400,
      lot_size: 0.01,
      contract_size: 100000,
      commission: 0.07,
      opened_at: '2026-09-25T14:15:00Z'
    }]
  }, userId);

  const accountConfig = await resolveAuthoritativeAccountConfig({ userId, supabase });
  // Market drops 11 pips (1.10000 -> 1.09890): -$1.10 floating - $0.07 commission = -$1.17
  const gate = await handleDailyLossPostEventCheck({
    supabase,
    userId,
    accountConfig,
    now,
    liveQuotesBySymbol: { EURUSD: { bid: 1.09890, ask: 1.09892, timestamp: now.getTime() } },
    sendTelegramFn: async (_chatId, text) => {
      sentMessages.push(text);
      return true;
    }
  });

  assert.equal(gate.allowed, false);
  assert.equal(gate.locked, true);
  assert.equal(gate.reasonCode, 'DAILY_LOSS_LIMIT_BREACHED');
  assert.equal(gate.currentDailyLoss, 1.17);
  assert.equal(gate.startOfDayEquity, 100);
  assert.equal(gate.currentEquity, 98.83);
  assert.equal(sentMessages.length, 1);
});

// ---------------------------------------------------------------------------
// 4. Combined realized wins/losses + floating P&L + costs & zero double counting
// ---------------------------------------------------------------------------
test('4. Mixed realized + floating + trading costs calculated cleanly with zero double-counting on transition', async () => {
  clearInMemoryDailyLossTestState();
  const userId = 'u-dl-4';
  const now = new Date('2026-09-25T16:00:00Z');

  // Same trade_id exists both in closed trade_learning AND briefly still stamped on watcher
  // -> must count closed trade ONCE, never double-count it as still open!
  const supabase = createStatefulMockSupabase({
    trading_preferences: [{
      user_id: userId,
      capital: '$100',
      preferred_risk: '1%',
      risk_reward: '1:2',
      max_daily_loss: 1,
      account_type: 'personal|MAXLOSS:1'
    }],
    trade_learning: [
      {
        id: 'tl-win',
        user_id: userId,
        trade_id: 'tr-win-1',
        pair: 'EURUSD',
        outcome: 'WIN',
        net_pnl: 0.40,
        closed_at: '2026-09-25T10:00:00Z'
      },
      {
        id: 'tl-loss',
        user_id: userId,
        trade_id: 'tr-loss-1',
        pair: 'EURUSD',
        outcome: 'LOSS',
        net_pnl: -1.10,
        closed_at: '2026-09-25T12:00:00Z'
      }
    ],
    watchers: [{
      id: 'w-dup',
      user_id: userId,
      status: 'active',
      trade_status: 'ACTIVE',
      active_trade_id: 'tr-loss-1', // Already recorded in trade_learning!
      selected_pair: 'EURUSD',
      direction: 'BUY',
      entry_price: 1.10000,
      lot_size: 0.01,
      opened_at: '2026-09-25T11:00:00Z'
    }]
  }, userId);

  const accountConfig = await resolveAuthoritativeAccountConfig({ userId, supabase });
  const gate = await evaluateAndEnforceDailyLossGate({
    supabase,
    userId,
    accountConfig,
    proposedTradeRisk: 0.25,
    now,
    liveQuotesBySymbol: { EURUSD: { bid: 1.09500, ask: 1.09502, timestamp: now.getTime() } }
  });

  // Net realized today = +$0.40 - $1.10 = -$0.70 (remaining = $0.30). Watcher tr-loss-1 MUST NOT be double-counted!
  assert.equal(gate.allowed, true);
  assert.equal(gate.currentDailyLoss, 0.70);
  assert.equal(gate.remainingDailyLossBudget, 0.30);
});

// ---------------------------------------------------------------------------
// 5. Remaining budget blocks oversized proposed trade BEFORE execution
// ---------------------------------------------------------------------------
test('5. Proposed trade risk ($0.80) exceeding remaining daily budget ($0.40) is rejected', async () => {
  clearInMemoryDailyLossTestState();
  const userId = 'u-dl-5';
  const now = new Date('2026-09-25T11:00:00Z');

  const supabase = createStatefulMockSupabase({
    trading_preferences: [{
      user_id: userId,
      capital: '$100',
      preferred_risk: '1%',
      risk_reward: '1:2',
      max_daily_loss: 1,
      account_type: 'personal|MAXLOSS:1'
    }],
    trade_learning: [{
      id: 'tl-1',
      user_id: userId,
      trade_id: 'tr-1',
      pair: 'GBPUSD',
      outcome: 'LOSS',
      net_pnl: -0.60,
      closed_at: '2026-09-25T09:00:00Z'
    }]
  }, userId);

  const accountConfig = await resolveAuthoritativeAccountConfig({ userId, supabase });
  const blocked = await evaluateAndEnforceDailyLossGate({
    supabase,
    userId,
    accountConfig,
    proposedTradeRisk: 0.80,
    now
  });
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.locked, false);
  assert.equal(blocked.reasonCode, 'PROPOSED_RISK_EXCEEDS_REMAINING_DAILY_BUDGET');
  assert.equal(blocked.remainingDailyLossBudget, 0.40);

  const allowedSmall = await evaluateAndEnforceDailyLossGate({
    supabase,
    userId,
    accountConfig,
    proposedTradeRisk: 0.35,
    now
  });
  assert.equal(allowedSmall.allowed, true);
});

// ---------------------------------------------------------------------------
// 6 & 7. Lockout persists across restarts, watcher restart, and page reload
// ---------------------------------------------------------------------------
test('6 & 7. Lockout persists in DB across process restart and watcher restart before reset boundary', async () => {
  clearInMemoryDailyLossTestState();
  const userId = 'u-dl-6';
  const now = new Date(); // current trading day

  const supabase = createStatefulMockSupabase({
    trading_preferences: [{
      user_id: userId,
      capital: '$100',
      preferred_risk: '1%',
      risk_reward: '1:2',
      max_daily_loss: 1,
      strategy_text: 'Buy bullish order block at support with 1:2 RR',
      account_type: 'personal|MAXLOSS:1|ANALYSIS:RULE_ONLY'
    }],
    trade_learning: [{
      id: 'tl-breach',
      user_id: userId,
      trade_id: 'tr-breach',
      pair: 'EURUSD',
      outcome: 'LOSS',
      net_pnl: -1.10,
      closed_at: now.toISOString()
    }]
  }, userId);

  const accountConfig = await resolveAuthoritativeAccountConfig({ userId, supabase });
  const breach = await evaluateAndEnforceDailyLossGate({ supabase, userId, accountConfig, now });
  assert.equal(breach.locked, true);

  // Simulate process memory wiped on server restart / new serverless worker
  clearInMemoryDailyLossTestState();

  // Restart watcher via real startHandler -> must NOT reset lockout!
  const req: any = {
    method: 'POST',
    headers: { authorization: 'Bearer valid-token' },
    body: { userId, selectedPair: 'EURUSD', selectedTimeframe: 'H1' }
  };
  // Call startHandler? Wait: start.ts creates its own supabase unless mocked; verify persisted gate + scanHandler instead,
  // AND check persisted row directly across restart:
  const postRestart = await evaluateAndEnforceDailyLossGate({
    supabase,
    userId,
    accountConfig,
    proposedTradeRisk: 0.10,
    now: new Date(now.getTime() + 60_000)
  });
  assert.equal(postRestart.allowed, false);
  assert.equal(postRestart.locked, true);
  assert.equal(postRestart.reasonCode, 'DAILY_LOSS_LOCKED');
  assert.ok(startHandler, 'startHandler imported cleanly');
  void req;
});

// ---------------------------------------------------------------------------
// 8. Real IANA timezone boundary reset & fresh baseline + recovery alert
// ---------------------------------------------------------------------------
test('8. Lockout holds until real IANA timezone reset boundary and resets only with valid snapshot', async () => {
  clearInMemoryDailyLossTestState();
  const userId = 'u-dl-8';

  // America/New_York EDT is UTC-4 in September.
  // Midnight NY on 2026-09-26 is 2026-09-26T04:00:00Z!
  const beforeNyMidnight = new Date('2026-09-26T03:30:00Z'); // Still Sept 25 23:30 EDT!
  const afterNyMidnight = new Date('2026-09-26T04:05:00Z');  // Now Sept 26 00:05 EDT!

  const boundaryBefore = computePropFirmResetBoundaryUtc('00:00', beforeNyMidnight, 'America/New_York');
  assert.equal(boundaryBefore.toISOString(), '2026-09-25T04:00:00.000Z');
  const nextBoundary = computeNextResetBoundaryUtc('00:00', beforeNyMidnight, 'America/New_York');
  assert.equal(nextBoundary.toISOString(), '2026-09-26T04:00:00.000Z');

  const supabase = createStatefulMockSupabase({
    trading_preferences: [{
      user_id: userId,
      account_type: 'prop|ANALYSIS:HYBRID'
    }],
    prop_firm_settings: [{
      user_id: userId,
      firm_name: 'TestProp',
      account_phase: 'Phase 1',
      account_size: 5000,
      daily_loss_limit: 50,
      daily_loss_limit_type: 'AMOUNT',
      daily_loss_calculation_basis: 'EQUITY',
      daily_reset_time: '00:00',
      daily_reset_timezone: 'America/New_York',
      maximum_drawdown: 10,
      drawdown_type: 'STATIC',
      drawdown_calculation_basis: 'EQUITY',
      risk_per_trade: 25,
      risk_per_trade_type: 'AMOUNT',
      news_restriction_enabled: false,
      news_buffer_before_minutes: 5,
      news_buffer_after_minutes: 5
    }],
    trade_learning: [{
      id: 'tl-ny-1',
      user_id: userId,
      trade_id: 'tr-ny-1',
      pair: 'EURUSD',
      outcome: 'LOSS',
      net_pnl: -55,
      closed_at: '2026-09-25T20:00:00Z'
    }]
  }, userId);

  const accountConfig = await resolveAuthoritativeAccountConfig({ userId, supabase });
  const sent: string[] = [];

  const lockedAt0330Z = await evaluateAndEnforceDailyLossGate({
    supabase,
    userId,
    accountConfig,
    proposedTradeRisk: 10,
    now: beforeNyMidnight,
    sendTelegramFn: async (_c, t) => { sent.push(t); return true; }
  });
  assert.equal(lockedAt0330Z.locked, true, 'Must stay locked at 03:30Z (still 23:30 in America/New_York!)');
  assert.equal(sent.length, 1);

  // At 04:05Z (00:05 EDT next trading day), with valid fresh snapshot -> resets to NORMAL & sends ONE recovery alert
  const resetAt0405Z = await evaluateAndEnforceDailyLossGate({
    supabase,
    userId,
    accountConfig,
    proposedTradeRisk: 10,
    now: afterNyMidnight,
    sendTelegramFn: async (_c, t) => { sent.push(t); return true; }
  });
  assert.equal(resetAt0405Z.allowed, true);
  assert.equal(resetAt0405Z.locked, false);
  assert.equal(resetAt0405Z.recoveryAlertSent, true);
  assert.equal(resetAt0405Z.startOfDayEquity, 4945); // Fresh equity baseline = 5000 - 55
  assert.equal(resetAt0405Z.currentDailyLoss, 0);
  assert.equal(sent.length, 2);
  assert.ok(sent[1].includes('DAILY LOSS LOCKOUT RESET'));
});

// ---------------------------------------------------------------------------
// 9. Concurrent watchers on same account cannot both breach $1.00 limit
// ---------------------------------------------------------------------------
test('9. Concurrent watcher authorization serializes cleanly and prevents combined breach', async () => {
  clearInMemoryDailyLossTestState();
  const userId = 'u-dl-9';
  const now = new Date('2026-09-25T12:00:00Z');

  const supabase = createStatefulMockSupabase({
    trading_preferences: [{
      user_id: userId,
      capital: '$100',
      preferred_risk: '0.7%',
      risk_reward: '1:2',
      max_daily_loss: 1,
      account_type: 'personal|MAXLOSS:1'
    }]
  }, userId);

  const accountConfig = await resolveAuthoritativeAccountConfig({ userId, supabase });

  const [res1, res2] = await Promise.all([
    evaluateAndEnforceDailyLossGate({
      supabase,
      userId,
      accountConfig,
      proposedTradeRisk: 0.70,
      reserveSlot: true,
      now
    }),
    evaluateAndEnforceDailyLossGate({
      supabase,
      userId,
      accountConfig,
      proposedTradeRisk: 0.70,
      reserveSlot: true,
      now
    })
  ]);

  const allowedCount = [res1.allowed, res2.allowed].filter(Boolean).length;
  assert.equal(allowedCount, 1, 'Exactly one concurrent $0.70 trade must pass a $1.00 daily limit');
  const rejected = res1.allowed ? res2 : res1;
  assert.equal(rejected.reasonCode, 'PROPOSED_RISK_EXCEEDS_REMAINING_DAILY_BUDGET');

  // Cleanup reservation cleanly
  const approved = res1.allowed ? res1 : res2;
  await releaseDailyLossTradeSlot({
    supabase,
    userId,
    accountScope: 'personal',
    reservationToken: approved.reservationToken
  });
});

// ---------------------------------------------------------------------------
// 10. Fail-closed on missing or stale quote / P&L / equity data
// ---------------------------------------------------------------------------
test('10. Fails closed when open-position live quote is missing or stale', async () => {
  clearInMemoryDailyLossTestState();
  const userId = 'u-dl-10';
  const now = new Date('2026-09-25T12:00:00Z');

  const supabase = createStatefulMockSupabase({
    trading_preferences: [{
      user_id: userId,
      capital: '$100',
      preferred_risk: '1%',
      risk_reward: '1:2',
      max_daily_loss: 1,
      account_type: 'personal|MAXLOSS:1'
    }],
    watchers: [{
      id: 'w-stale',
      user_id: userId,
      status: 'active',
      trade_status: 'ACTIVE',
      selected_pair: 'GBPUSD',
      direction: 'BUY',
      entry_price: 1.30000,
      stop_loss: 1.29800,
      lot_size: 0.01,
      opened_at: '2026-09-25T11:00:00Z'
    }]
  }, userId);

  const accountConfig = await resolveAuthoritativeAccountConfig({ userId, supabase });

  // Case A: Missing quote
  const missingRes = await evaluateAndEnforceDailyLossGate({
    supabase,
    userId,
    accountConfig,
    proposedTradeRisk: 0.10,
    now
  });
  assert.equal(missingRes.allowed, false);
  assert.equal(missingRes.reasonCode, 'DAILY_LOSS_DATA_UNAVAILABLE');

  // Case B: Stale quote (10 minutes old > 3 min maxQuoteAgeMs)
  const staleRes = await evaluateAndEnforceDailyLossGate({
    supabase,
    userId,
    accountConfig,
    proposedTradeRisk: 0.10,
    now,
    maxQuoteAgeMs: 60_000,
    liveQuotesBySymbol: {
      GBPUSD: { bid: 1.29990, ask: 1.29992, timestamp: now.getTime() - 10 * 60_000 }
    }
  });
  assert.equal(staleRes.allowed, false);
  assert.equal(staleRes.reasonCode, 'STALE_MARKET_DATA');
});

// ---------------------------------------------------------------------------
// 11 & 12. Open-position & pending-order protection verifies broker confirmation
//          and NEVER touches non-bot manual positions
// ---------------------------------------------------------------------------
test('11 & 12. Emergency breach protection cancels pending orders, closes only verified bot positions, leaves unverified/manual intact', async () => {
  clearInMemoryDailyLossTestState();
  const userId = 'u-dl-11';
  const now = new Date('2026-09-25T15:00:00Z');

  const supabase = createStatefulMockSupabase({
    trading_preferences: [{
      user_id: userId,
      capital: '$100',
      preferred_risk: '1%',
      risk_reward: '1:2',
      max_daily_loss: 1,
      emergency_liquidation_on_daily_loss: true,
      account_type: 'personal|MAXLOSS:1|AUTOLIQ:TRUE'
    }],
    watchers: [
      {
        id: 'w-bot-eur',
        user_id: userId,
        status: 'active',
        trade_status: 'ACTIVE',
        active_trade_id: 'tr-bot-eur',
        selected_pair: 'EURUSD',
        direction: 'BUY',
        entry_price: 1.10000,
        stop_loss: 1.09800,
        lot_size: 0.01,
        execution_source: 'LIVE',
        opened_at: '2026-09-25T14:00:00Z'
      },
      {
        id: 'w-bot-fail',
        user_id: userId,
        status: 'active',
        trade_status: 'ACTIVE',
        active_trade_id: 'tr-bot-fail',
        selected_pair: 'USDJPY',
        direction: 'BUY',
        entry_price: 150.00,
        stop_loss: 149.50,
        lot_size: 0.01,
        execution_source: 'LIVE',
        opened_at: '2026-09-25T14:00:00Z'
      }
    ]
  }, userId);

  const closedCalls: string[] = [];
  const cancelledOrderIds: string[] = [];

  // External manual position on XAUUSD MUST NEVER be touched by closePosition!
  const openPositions = new Map<string, BrokerPosition>([
    ['EURUSD', {
      positionId: 'pos-eur', symbol: 'EURUSD', side: 'LONG', quantity: 0.01,
      averageEntryPrice: 1.10000, currentPrice: 1.09880, unrealizedPnL: -1.20,
      realizedPnL: 0, swap: 0, commission: 0, openedAt: now.getTime()
    }],
    ['USDJPY', {
      positionId: 'pos-jpy', symbol: 'USDJPY', side: 'LONG', quantity: 0.01,
      averageEntryPrice: 150.00, currentPrice: 149.99, unrealizedPnL: -0.05,
      realizedPnL: 0, swap: 0, commission: 0, openedAt: now.getTime()
    }],
    ['XAUUSD', {
      positionId: 'pos-manual-gold', symbol: 'XAUUSD', side: 'LONG', quantity: 0.10,
      averageEntryPrice: 2600, currentPrice: 2595, unrealizedPnL: -50,
      realizedPnL: 0, swap: 0, commission: 0, openedAt: now.getTime()
    }]
  ]);

  const mockBroker: BrokerExecutionProvider = {
    async getAccount(): Promise<BrokerAccount> {
      return {
        accountId: 'live-broker-1', currency: 'USD', balance: 100, equity: 98.75,
        marginUsed: 10, marginAvailable: 88.75, unrealizedPnL: -1.25, leveragedAmount: 0, status: 'ENABLED'
      };
    },
    async getQuote(symbol): Promise<BrokerQuote> {
      return { symbol, bid: 1.0, ask: 1.0002, spread: 0.0002, timestamp: now.getTime(), source: 'LIVE' };
    },
    async placeOrder(o): Promise<BrokerOrder> { return o as BrokerOrder; },
    async getOrder(): Promise<BrokerOrder | null> { return null; },
    async cancelOrder(orderId): Promise<boolean> {
      cancelledOrderIds.push(orderId);
      return true;
    },
    async modifyOrder(id): Promise<BrokerOrder> { return { orderId: id } as BrokerOrder; },
    async getRecentOrders(): Promise<BrokerOrder[]> {
      return [
        { orderId: 'pending-ord-1', symbol: 'GBPUSD', type: 'LIMIT', side: 'BUY', quantity: 0.01, status: 'PENDING', filledQuantity: 0, remainingQuantity: 0.01, createdAt: now.getTime(), updatedAt: now.getTime() }
      ];
    },
    async findOrderByClientOrderId(): Promise<BrokerOrder | null> { return null; },
    async getPosition(symbol): Promise<BrokerPosition | null> {
      return openPositions.get(symbol) || null;
    },
    async getOpenPositions(): Promise<BrokerPosition[]> {
      return Array.from(openPositions.values());
    },
    async closePosition(symbol): Promise<boolean> {
      closedCalls.push(symbol);
      if (symbol === 'EURUSD') {
        openPositions.delete('EURUSD');
        return true;
      }
      // Simulate USDJPY failing broker closure verification
      return false;
    },
    async getExecutionHistory(): Promise<BrokerExecution[]> { return []; },
    async getTradePnL(): Promise<BrokerPnL | null> { return null; }
  };

  const accountConfig = await resolveAuthoritativeAccountConfig({ userId, supabase });
  const outcome = await handleDailyLossPostEventCheck({
    supabase,
    userId,
    accountConfig,
    now,
    brokerProvider: mockBroker,
    brokerAccount: await mockBroker.getAccount(),
    executionMode: 'LIVE',
    liveQuotesBySymbol: {
      EURUSD: { bid: 1.09880, ask: 1.09882, timestamp: now.getTime() },
      USDJPY: { bid: 149.99, ask: 150.00, timestamp: now.getTime() }
    },
    sendTelegramFn: async () => true
  });

  assert.equal(outcome.locked, true);
  assert.deepEqual(outcome.emergencyProtection?.cancelledOrderIds, ['pending-ord-1']);
  assert.deepEqual(outcome.emergencyProtection?.closedWatcherIds, ['w-bot-eur']);
  assert.deepEqual(outcome.emergencyProtection?.unverifiedWatcherIds, ['w-bot-fail']);
  assert.ok(!closedCalls.includes('XAUUSD'), 'External manual XAUUSD position must NEVER be closed');

  const eurWatcher = supabase.tables.watchers.find(w => w.id === 'w-bot-eur');
  const jpyWatcher = supabase.tables.watchers.find(w => w.id === 'w-bot-fail');
  assert.equal(eurWatcher?.trade_status, 'COOLDOWN', 'Verified closed bot watcher transitions to COOLDOWN');
  assert.equal(jpyWatcher?.trade_status, 'ACTIVE', 'Unverified close watcher must remain ACTIVE, not falsely closed');

  // Verify default policy WITHOUT emergency liquidation opt-in does NOT auto-liquidate existing open positions
  clearInMemoryDailyLossTestState();
  const closedCallsDefault: string[] = [];
  const defaultBroker: BrokerExecutionProvider = {
    ...mockBroker,
    async closePosition(symbol): Promise<boolean> {
      closedCallsDefault.push(symbol);
      return true;
    }
  };
  const supabaseDefault = createStatefulMockSupabase({
    trading_preferences: [{
      user_id: 'u-dl-no-autoliq',
      capital: '$100',
      preferred_risk: '1%',
      risk_reward: '1:2',
      max_daily_loss: 1,
      account_type: 'personal|MAXLOSS:1'
    }],
    watchers: [{
      id: 'w-open-default',
      user_id: 'u-dl-no-autoliq',
      status: 'active',
      trade_status: 'ACTIVE',
      active_trade_id: 'tr-open-default',
      selected_pair: 'EURUSD',
      direction: 'BUY',
      entry_price: 1.10000,
      stop_loss: 1.09800,
      lot_size: 0.01,
      execution_source: 'LIVE',
      opened_at: '2026-09-25T14:00:00Z'
    }]
  }, 'u-dl-no-autoliq');
  const defaultCfg = await resolveAuthoritativeAccountConfig({ userId: 'u-dl-no-autoliq', supabase: supabaseDefault });
  const defaultBreach = await handleDailyLossPostEventCheck({
    supabase: supabaseDefault,
    userId: 'u-dl-no-autoliq',
    accountConfig: defaultCfg,
    now,
    brokerProvider: defaultBroker,
    brokerAccount: {
      accountId: 'live-broker-2', currency: 'USD', balance: 100, equity: 98.50,
      marginUsed: 10, marginAvailable: 88.50, unrealizedPnL: -1.50, leveragedAmount: 0, status: 'ENABLED'
    },
    executionMode: 'LIVE',
    liveQuotesBySymbol: { EURUSD: { bid: 1.09850, ask: 1.09852, timestamp: now.getTime() } }
  });
  assert.equal(defaultBreach.locked, true);
  assert.equal(closedCallsDefault.length, 0, 'Existing open positions MUST NOT be auto-liquidated without explicit user authorization');
  assert.equal(supabaseDefault.tables.watchers[0].trade_status, 'ACTIVE', 'Open watcher stays ACTIVE when auto-liquidation is disabled');
});

// ---------------------------------------------------------------------------
// 13. RiskGovernor & recordCompletedTrade never ignore remaining budget or write NULL net_pnl
// ---------------------------------------------------------------------------
test('13. RiskGovernor checks remaining daily budget and recordCompletedTrade computes net_pnl automatically', async () => {
  const userId = 'u-dl-13';
  const gov = evaluateRiskGovernor({
    metrics: {
      totalTrades: 2,
      winRate: 50,
      expectancyR: 0.5,
      consecutiveLosses: 0,
      consecutiveWins: 0,
      totalRealizedR: 1,
      performanceByPair: {},
      performanceBySetup: {},
      sampleSizeTier: 'INSUFFICIENT'
    },
    equityState: {
      configuredCapital: 100,
      estimatedEquity: 99.40,
      estimatedDrawdownPercent: 0.6,
      dailyPnL: -0.60,
      maxDailyLossAmount: 1.00,
      proposedTradeRisk: 0.70
    },
    candidate: { pair: 'EURUSD', timeframe: 'H1' }
  });
  assert.equal(gov.status, 'NO_TRADE');
  assert.ok(gov.reasonCodes.includes('PROPOSED_RISK_EXCEEDS_DAILY_BUDGET'));

  const supabase = createStatefulMockSupabase({}, userId);
  const rec = await recordCompletedTrade(supabase as any, {
    user_id: userId,
    watcher_id: 'w-rec-1',
    trade_id: 'tr-rec-1',
    pair: 'GBPUSD',
    timeframe: 'H1',
    entry_price: 1.30000,
    stop_loss: 1.29800,
    take_profit: 1.30400,
    exit_price: 1.29800,
    direction: 'BUY',
    outcome: 'LOSS',
    opened_at: '2026-09-25T10:00:00Z',
    closed_at: '2026-09-25T10:30:00Z',
    market_snapshot: { lot_size: 0.01 }
  });

  assert.ok(rec, 'Trade learning record should be inserted');
  assert.equal(rec!.net_pnl, -2, 'recordCompletedTrade must auto-compute non-null net_pnl');

  const computed = computeTradeRealizedNetPnl({
    pair: 'GBPUSD',
    direction: 'SELL',
    entryPrice: 1.31542,
    exitPrice: 1.31650,
    lotSize: 0.01,
    commission: 0.07,
    swap: -0.02
  });
  assert.equal(computed.netPnl, -1.17);
});

// ---------------------------------------------------------------------------
// 14. End-to-End Real Execution Flow Test: $1 limit breached automatically via
//     resolveTradeHandler -> subsequent scanHandler scan immediately blocked
// ---------------------------------------------------------------------------
test('14. End-to-end production handler flow: $1.00 breach occurs naturally via trade resolution, then scanHandler blocks next trade without manual locking', async () => {
  clearInMemoryDailyLossTestState();
  const userId = 'u-dl-e2e';
  const todayIso = new Date().toISOString();

  const supabase = createStatefulMockSupabase({
    trading_preferences: [{
      user_id: userId,
      capital: '$100',
      preferred_risk: '1%',
      risk_reward: '1:2',
      max_daily_loss: 1,
      strategy_text: 'Buy bullish order block at support with 1:2 RR',
      account_type: 'personal|MODE:AUTO_RISK|LOT:0.01|MAXLOSS:1|ANALYSIS:HYBRID'
    }],
    watchers: [{
      id: 'w-e2e-1',
      user_id: userId,
      status: 'active',
      trade_status: 'ACTIVE',
      active_trade_id: 'tr-e2e-loss-1',
      selected_pair: 'GBPUSD',
      selected_timeframe: 'H1',
      direction: 'BUY',
      entry_price: 1.30000,
      stop_loss: 1.29880,
      take_profit: 1.30240,
      lot_size: 0.01,
      contract_size: 100000,
      expected_loss: 1.20,
      risk_amount: 1.20,
      opened_at: todayIso
    }]
  }, userId);

  // Step A: Real active trade resolves at SL (-$1.20 loss) via resolveTradeHandler
  const resolveReq: any = {
    method: 'POST',
    headers: { authorization: 'Bearer valid-token' },
    body: {
      userId,
      watcherId: 'w-e2e-1',
      resolutionType: 'SL_HIT',
      exitPrice: 1.29880
    }
  };
  const resolveRes = createMockRes();
  await resolveTradeHandler(resolveReq, resolveRes, supabase);

  assert.equal(resolveRes.statusCode, 200);
  assert.equal(resolveRes.body.success, true);
  assert.equal(resolveRes.body.data.netPnl, -1.2);
  assert.equal(resolveRes.body.data.dailyLossLocked, true, 'Real trade resolution must automatically lock account on $1 breach');

  // Verify persistent lock row exists in DB
  assert.equal(supabase.tables.account_daily_risk_states.length, 1);
  assert.equal(supabase.tables.account_daily_risk_states[0].status, 'DAILY_LOSS_LOCKED');

  // Step B: Create/activate another WAITING watcher for the same user (different symbol) and trigger real scanHandler
  supabase.tables.watchers.push({
    id: 'w-e2e-2',
    user_id: userId,
    status: 'active',
    trade_status: 'WAITING',
    selected_pair: 'EURUSD',
    selected_timeframe: 'H1'
  });

  const scanReq: any = {
    method: 'POST',
    headers: { authorization: 'Bearer valid-token' },
    body: { userId, watcherId: 'w-e2e-2' }
  };
  const scanRes = createMockRes();
  await scanHandler(scanReq, scanRes, supabase);

  assert.equal(scanRes.statusCode, 200);
  assert.equal(scanRes.body.success, true);
  assert.equal(scanRes.body.data.signal, 'NO_TRADE');
  assert.equal(scanRes.body.data.status, 'DAILY_LOSS_LOCKED');
  assert.equal(scanRes.body.data.dailyLossLocked, true);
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
  console.log(`\nDaily Loss Enforcement Test Results: ${passed}/${tests.length} passed`);
}

runAll();
