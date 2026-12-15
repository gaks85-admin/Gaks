import test from 'node:test';
import assert from 'node:assert/strict';

import { resolveAuthoritativeAccountConfig } from '../src/lib/account-config-resolver.js';
import {
  evaluateAndEnforceDailyLossGate,
  handleDailyLossPostEventCheck,
  releaseDailyLossTradeSlot,
  clearInMemoryDailyLossTestState,
  PersistedDailyRiskState
} from '../src/lib/daily-loss-guard.js';
import { evaluateQualityGate } from '../src/lib/quality-gate.js';
import { evaluateRiskGovernor } from '../src/lib/risk-governor.js';
import { SafetyGovernor, defaultSafetyLimits } from '../src/lib/safety-governor.js';
import { evaluateHighSpreadGate } from '../src/lib/spread-protection.js';
import { evaluateEconomicNewsGate } from '../src/lib/economic-news-gate.js';
import { evaluateWatcherPropFirmGate } from '../src/lib/prop-firm-watcher-gate.js';
import type { BrokerExecutionProvider } from '../src/lib/broker-execution-provider.js';
import type {
  BrokerAccount,
  BrokerExecution,
  BrokerOrder,
  BrokerPnL,
  BrokerPosition,
  BrokerQuote
} from '../src/lib/broker-types.js';

function createStatefulSupabase(initial: {
  trading_preferences?: any[];
  prop_firm_settings?: any[];
  trade_learning?: any[];
  watchers?: any[];
  account_daily_risk_states?: PersistedDailyRiskState[];
  economic_events?: any[];
}) {
  const tables = {
    trading_preferences: [...(initial.trading_preferences || [])],
    prop_firm_settings: [...(initial.prop_firm_settings || [])],
    trade_learning: [...(initial.trade_learning || [])],
    watchers: [...(initial.watchers || [])],
    account_daily_risk_states: [...(initial.account_daily_risk_states || [])],
    economic_events: [...(initial.economic_events || [])],
    profiles: [] as any[]
  };

  class Builder {
    private table: keyof typeof tables;
    private op: 'select' | 'insert' | 'update' | null = null;
    private payload: any = null;
    private filters: Array<(r: any) => boolean> = [];

    constructor(table: keyof typeof tables) {
      this.table = table;
    }

    select(_cols?: string) {
      if (!this.op) this.op = 'select';
      return this;
    }

    insert(payload: any) {
      this.op = 'insert';
      this.payload = payload;
      return this;
    }

    update(payload: any) {
      this.op = 'update';
      this.payload = payload;
      return this;
    }

    eq(col: string, val: any) {
      this.filters.push((r) => r?.[col] === val);
      return this;
    }

    in(col: string, vals: any[]) {
      const set = new Set(vals);
      this.filters.push((r) => set.has(r?.[col]));
      return this;
    }

    gte(col: string, val: any) {
      this.filters.push((r) => String(r?.[col] || '') >= String(val));
      return this;
    }

    lte(col: string, val: any) {
      this.filters.push((r) => String(r?.[col] || '') <= String(val));
      return this;
    }

    order() {
      return this;
    }

    limit() {
      return this;
    }

    private exec() {
      const rows = (tables[this.table] as any[]) || [];
      if (this.op === 'insert') {
        const items = Array.isArray(this.payload) ? this.payload : [this.payload];
        const inserted: any[] = [];
        for (const item of items) {
          if (this.table === 'account_daily_risk_states') {
            const dup = rows.some((r) => r.user_id === item.user_id && r.account_scope === item.account_scope);
            if (dup) return { data: null, error: { code: '23505', message: 'duplicate key value' } };
          }
          const row = { id: item.id || `${this.table}-${rows.length + 1}`, ...item };
          rows.push(row);
          inserted.push({ ...row });
        }
        return { data: inserted, error: null };
      }

      if (this.op === 'update') {
        const matched = rows.filter((r) => this.filters.every((f) => f(r)));
        const updated: any[] = [];
        for (const r of matched) {
          Object.assign(r, this.payload);
          updated.push({ ...r });
        }
        return { data: updated, error: null };
      }

      const selected = rows.filter((r) => this.filters.every((f) => f(r))).map((r) => ({ ...r }));
      return { data: selected, error: null };
    }

    async maybeSingle() {
      const res = this.exec();
      if (res.error) return { data: null, error: res.error };
      return { data: Array.isArray(res.data) ? (res.data[0] || null) : res.data, error: null };
    }

    async single() {
      const res = this.exec();
      if (res.error) return { data: null, error: res.error };
      return { data: Array.isArray(res.data) ? (res.data[0] || null) : res.data, error: null };
    }

    then(resolve: any, reject?: any) {
      return Promise.resolve(this.exec()).then(resolve, reject);
    }
  }

  return {
    tables,
    from(table: keyof typeof tables) {
      return new Builder(table);
    }
  };
}

function makeEquityMetrics(consecutiveLosses: number) {
  return {
    totalTrades: 15,
    winRate: 53.3,
    expectancyR: 0.25,
    consecutiveLosses,
    consecutiveWins: 0,
    totalRealizedR: 3.75,
    performanceByPair: {},
    performanceBySetup: {},
    sampleSizeTier: 'WEAK' as const
  };
}

// ---------------------------------------------------------------------------
// Scenario 1: User max daily loss = $1 -> blocks when daily loss reaches $1
// ---------------------------------------------------------------------------
test('Scenario 1: User max daily loss = $1.00 blocks exactly at $1.00 without $100 fallback', async () => {
  clearInMemoryDailyLossTestState();
  const userId = 'auth-dl-user-1';
  const now = new Date('2026-12-15T12:00:00Z');
  const supabase = createStatefulSupabase({
    trading_preferences: [{
      user_id: userId,
      capital: '$500',
      preferred_risk: '0.1%',
      risk_reward: '1:2',
      max_daily_loss: 1,
      account_type: 'personal|MAXLOSS:1'
    }],
    trade_learning: [
      { id: 't1', trade_id: 'tr1', user_id: userId, watcher_id: 'w1', outcome: 'LOSS', net_pnl: -1.00, created_at: '2026-12-15T08:00:00Z' }
    ]
  });

  const cfg = await resolveAuthoritativeAccountConfig({ userId, supabase });
  assert.equal(cfg.valid, true);
  assert.equal(cfg.maxDailyLossAmount, 1);

  const gate = await evaluateAndEnforceDailyLossGate({
    supabase,
    userId,
    accountConfig: cfg,
    proposedTradeRisk: 0.25,
    now
  });
  assert.equal(gate.allowed, false);
  assert.equal(gate.locked, true);
  assert.equal(gate.reasonCode, 'DAILY_LOSS_LIMIT_BREACHED');
  assert.equal(gate.configuredLimitAmount, 1);
  assert.equal(gate.currentDailyLoss, 1);
});

// ---------------------------------------------------------------------------
// Scenario 2: User max daily loss = $5 and $25 + rejects USD/% confusion
// ---------------------------------------------------------------------------
test('Scenario 2: Exact $5 and $25 USD limits are honored; percentage strings in USD limit are rejected fail-closed', async () => {
  clearInMemoryDailyLossTestState();
  const now = new Date('2026-12-15T12:00:00Z');

  // User with $5 limit and -$5.00 daily loss -> blocked; -$4.20 -> allowed for $0.50 risk
  const sb5 = createStatefulSupabase({
    trading_preferences: [{
      user_id: 'u-5',
      capital: '$1000',
      preferred_risk: '0.5%',
      risk_reward: '1:2',
      max_daily_loss: 5,
      account_type: 'personal|MAXLOSS:5'
    }],
    trade_learning: [
      { id: 't5-1', trade_id: 'tr5-1', user_id: 'u-5', watcher_id: 'w1', outcome: 'LOSS', net_pnl: -4.20, created_at: '2026-12-15T06:00:00Z' }
    ]
  });
  const cfg5 = await resolveAuthoritativeAccountConfig({ userId: 'u-5', supabase: sb5 });
  assert.equal(cfg5.maxDailyLossAmount, 5);
  const ok5 = await evaluateAndEnforceDailyLossGate({ supabase: sb5, userId: 'u-5', accountConfig: cfg5, proposedTradeRisk: 0.50, now });
  assert.equal(ok5.allowed, true);
  assert.equal(ok5.remainingDailyLossBudget, 0.8);

  const rejectOver5 = await evaluateAndEnforceDailyLossGate({ supabase: sb5, userId: 'u-5', accountConfig: cfg5, proposedTradeRisk: 1.00, now });
  assert.equal(rejectOver5.allowed, false);
  assert.equal(rejectOver5.reasonCode, 'PROPOSED_RISK_EXCEEDS_REMAINING_DAILY_BUDGET');

  // User with $25 limit and -$25.00 loss -> blocked even if RiskGovernor has 0 consecutive losses
  const sb25 = createStatefulSupabase({
    trading_preferences: [{
      user_id: 'u-25',
      capital: '$1000',
      preferred_risk: '1%',
      risk_reward: '1:2',
      max_daily_loss: 25,
      account_type: 'personal|MAXLOSS:25'
    }],
    trade_learning: [
      { id: 't25-1', trade_id: 'tr25-1', user_id: 'u-25', watcher_id: 'w1', outcome: 'LOSS', net_pnl: -25.00, created_at: '2026-12-15T07:00:00Z' }
    ]
  });
  const cfg25 = await resolveAuthoritativeAccountConfig({ userId: 'u-25', supabase: sb25 });
  assert.equal(cfg25.maxDailyLossAmount, 25);
  const lock25 = await evaluateAndEnforceDailyLossGate({ supabase: sb25, userId: 'u-25', accountConfig: cfg25, proposedTradeRisk: 5, now });
  assert.equal(lock25.allowed, false);
  assert.equal(lock25.locked, true);

  // Reject '%' entered in USD max_daily_loss / MAXLOSS token (never confuse "$5" vs "5%")
  const sbPct = createStatefulSupabase({
    trading_preferences: [{
      user_id: 'u-pct',
      capital: '$1000',
      preferred_risk: '1%',
      risk_reward: '1:2',
      max_daily_loss: '5%',
      account_type: 'personal|MAXLOSS:5%'
    }]
  });
  const cfgPct = await resolveAuthoritativeAccountConfig({ userId: 'u-pct', supabase: sbPct });
  assert.equal(cfgPct.valid, false);
  assert.equal(cfgPct.errorCode, 'INVALID_DAILY_LOSS_LIMIT');

  // RiskGovernor never defaults to $100 when maxDailyLossAmount is invalid/missing alongside dailyPnL
  const govInvalid = evaluateRiskGovernor({
    metrics: makeEquityMetrics(0),
    equityState: {
      configuredCapital: 1000,
      estimatedEquity: 990,
      estimatedDrawdownPercent: 1,
      dailyPnL: -10,
      maxDailyLossAmount: 0
    },
    candidate: { pair: 'EURUSD', timeframe: 'H1' }
  });
  assert.equal(govInvalid.status, 'NO_TRADE');
  assert.ok(govInvalid.reasonCodes.includes('DAILY_LOSS_CONFIG_INVALID'));
});

// ---------------------------------------------------------------------------
// Scenario 3: 4+ prior-day consecutive losses do NOT block current trading
// ---------------------------------------------------------------------------
test('Scenario 3: Prior days 4+ consecutive losses do NOT block Quality Gate, Risk Governor, or Safety Governor', async () => {
  clearInMemoryDailyLossTestState();
  const userId = 'auth-dl-user-3';
  const now = new Date('2026-12-15T12:00:00Z');

  // 5 consecutive losses from last week (-$20 total prior days), 0 loss today, max daily loss = $25
  const supabase = createStatefulSupabase({
    trading_preferences: [{
      user_id: userId,
      capital: '$500',
      preferred_risk: '1%',
      risk_reward: '1:2',
      max_daily_loss: 25,
      account_type: 'personal|MAXLOSS:25'
    }],
    trade_learning: Array.from({ length: 5 }, (_, i) => ({
      id: `prev-${i}`,
      trade_id: `tr-prev-${i}`,
      user_id: userId,
      watcher_id: 'w-gbpusd',
      pair: 'GBPUSD',
      outcome: 'LOSS',
      net_pnl: -4,
      created_at: `2026-12-0${i + 1}T10:00:00Z`
    }))
  });

  const cfg = await resolveAuthoritativeAccountConfig({ userId, supabase });
  const dailyGate = await evaluateAndEnforceDailyLossGate({
    supabase,
    userId,
    accountConfig: cfg,
    proposedTradeRisk: 5,
    now
  });
  assert.equal(dailyGate.allowed, true);
  assert.equal(dailyGate.currentDailyLoss, 0);
  assert.equal(dailyGate.startOfDayEquity, 480); // $500 - $20 prior realized losses

  // Quality Gate passes at >=75% even if 4+ consecutiveLosses is passed
  const qg = evaluateQualityGate({
    ruleScore: 80,
    marketStructure: {},
    mandatoryRulesPassed: true,
    direction: 'SELL',
    slValid: true,
    tpValid: true,
    rrValid: true,
    consecutiveLosses: 5
  });
  assert.equal(qg.passed, true);
  assert.equal(qg.action, 'CONTINUE_TO_RISK');
  assert.equal(qg.minRequired, 75);

  // Risk Governor operates NORMAL despite consecutiveLosses = 5 when daily loss & drawdown are healthy
  const gov = evaluateRiskGovernor({
    metrics: makeEquityMetrics(5),
    equityState: {
      configuredCapital: 480,
      estimatedEquity: 480,
      estimatedDrawdownPercent: 4,
      dailyPnL: dailyGate.dailyPnl,
      maxDailyLossAmount: cfg.maxDailyLossAmount,
      proposedTradeRisk: 5
    },
    candidate: { pair: 'GBPUSD', timeframe: 'M5' }
  });
  assert.equal(gov.status, 'NORMAL');

  // Default SafetyGovernor does NOT halt on consecutive losses alone
  const safety = new SafetyGovernor(defaultSafetyLimits);
  const safetyCheck = await safety.checkGlobalSafety(
    { accountId: 'a1', currency: 'USD', balance: 480, equity: 480, marginUsed: 0, marginAvailable: 480, unrealizedPnL: 0, leveragedAmount: 0, status: 'ENABLED' },
    0,
    5
  );
  assert.equal(safetyCheck.isHalted, false);
});

// ---------------------------------------------------------------------------
// Scenario 4 & 5: Automatic daily reset at configured timezone & server restart
// ---------------------------------------------------------------------------
test('Scenario 4 & 5: Automatic reset at configured non-UTC timezone boundary survives server restarts', async () => {
  clearInMemoryDailyLossTestState();
  const userId = 'auth-dl-user-4';

  const supabase = createStatefulSupabase({
    trading_preferences: [{
      user_id: userId,
      capital: '$1000',
      preferred_risk: '1%',
      risk_reward: '1:2',
      max_daily_loss: 25,
      daily_reset_time: '00:00',
      daily_reset_timezone: 'America/New_York',
      account_type: 'personal|MAXLOSS:25'
    }],
    trade_learning: [
      // Closed at 2026-12-14 23:30 UTC = 18:30 EST Dec 14 (within Dec 14 NY trading day)
      { id: 'd1-1', trade_id: 'tr-d1-1', user_id: userId, watcher_id: 'w1', outcome: 'LOSS', net_pnl: -26, created_at: '2026-12-14T23:30:00Z' }
    ]
  });

  const cfg = await resolveAuthoritativeAccountConfig({ userId, supabase });
  assert.equal(cfg.dailyResetTimezone, 'America/New_York');

  // Dec 15 04:30 UTC = Dec 14 23:30 EST -> STILL Day 1 in NY, triggers lock
  const dec14LateNy = new Date('2026-12-15T04:30:00Z');
  const breach = await evaluateAndEnforceDailyLossGate({ supabase, userId, accountConfig: cfg, proposedTradeRisk: 5, now: dec14LateNy });
  assert.equal(breach.allowed, false);
  assert.equal(breach.locked, true);

  // Restart simulation (clear memory cache) before NY midnight -> lockout MUST persist
  clearInMemoryDailyLossTestState();
  const stillLocked = await evaluateAndEnforceDailyLossGate({
    supabase,
    userId,
    accountConfig: cfg,
    proposedTradeRisk: 5,
    now: new Date('2026-12-15T04:45:00Z')
  });
  assert.equal(stillLocked.allowed, false);
  assert.equal(stillLocked.locked, true);

  // Dec 15 05:05 UTC = Dec 15 00:05 EST (crossed NY midnight without any cron running!) -> auto-reset
  clearInMemoryDailyLossTestState();
  const afterNyReset = await evaluateAndEnforceDailyLossGate({
    supabase,
    userId,
    accountConfig: cfg,
    proposedTradeRisk: 10,
    now: new Date('2026-12-15T05:05:00Z')
  });
  assert.equal(afterNyReset.allowed, true);
  assert.equal(afterNyReset.locked, false);
  assert.equal(afterNyReset.currentDailyLoss, 0);
  assert.equal(afterNyReset.startOfDayEquity, 974);
  assert.equal(afterNyReset.remainingDailyLossBudget, 25);
});

// ---------------------------------------------------------------------------
// Scenario 6 & 7: Account-wide enforcement across watchers + User isolation
// ---------------------------------------------------------------------------
test('Scenario 6 & 7: Breach by one watcher locks all watchers on that account while another user remains isolated', async () => {
  clearInMemoryDailyLossTestState();
  const now = new Date('2026-12-15T14:00:00Z');

  const supabase = createStatefulSupabase({
    trading_preferences: [
      { user_id: 'user-A', capital: '$100', preferred_risk: '1%', risk_reward: '1:2', max_daily_loss: 1, account_type: 'personal|MAXLOSS:1' },
      { user_id: 'user-B', capital: '$1000', preferred_risk: '1%', risk_reward: '1:2', max_daily_loss: 25, account_type: 'personal|MAXLOSS:25' }
    ],
    trade_learning: [
      // User A watcher-A1 hits -$1.00 limit
      { id: 'ua-1', trade_id: 'tr-ua-1', user_id: 'user-A', watcher_id: 'watcher-A1', outcome: 'LOSS', net_pnl: -1.00, created_at: '2026-12-15T10:00:00Z' },
      // User B watcher-B1 also lost -$1.00, well within $25 limit
      { id: 'ub-1', trade_id: 'tr-ub-1', user_id: 'user-B', watcher_id: 'watcher-B1', outcome: 'LOSS', net_pnl: -1.00, created_at: '2026-12-15T10:00:00Z' }
    ]
  });

  const cfgA = await resolveAuthoritativeAccountConfig({ userId: 'user-A', supabase });
  const cfgB = await resolveAuthoritativeAccountConfig({ userId: 'user-B', supabase });

  // Second watcher (watcher-A2) checking on User A's account is blocked!
  const gateUserA = await evaluateAndEnforceDailyLossGate({
    supabase,
    userId: 'user-A',
    accountConfig: cfgA,
    proposedTradeRisk: 0.50,
    now
  });
  assert.equal(gateUserA.allowed, false);
  assert.equal(gateUserA.locked, true);

  // User B's watcher checks independently with $24.00 remaining
  const gateUserB = await evaluateAndEnforceDailyLossGate({
    supabase,
    userId: 'user-B',
    accountConfig: cfgB,
    proposedTradeRisk: 10.00,
    now
  });
  assert.equal(gateUserB.allowed, true);
  assert.equal(gateUserB.configuredLimitAmount, 25);
  assert.equal(gateUserB.remainingDailyLossBudget, 24);
});

// ---------------------------------------------------------------------------
// Scenario 8: Concurrent watcher scans cannot breach daily loss budget
// ---------------------------------------------------------------------------
test('Scenario 8: Concurrent watcher authorizations serialize cleanly via mutex & reservations', async () => {
  clearInMemoryDailyLossTestState();
  const userId = 'auth-dl-user-8';
  const now = new Date('2026-12-15T15:00:00Z');
  const supabase = createStatefulSupabase({
    trading_preferences: [{
      user_id: userId,
      capital: '$500',
      preferred_risk: '0.6%',
      risk_reward: '1:2',
      max_daily_loss: 5,
      account_type: 'personal|MAXLOSS:5'
    }]
  });
  const cfg = await resolveAuthoritativeAccountConfig({ userId, supabase });

  const [r1, r2] = await Promise.all([
    evaluateAndEnforceDailyLossGate({ supabase, userId, accountConfig: cfg, proposedTradeRisk: 3.00, reserveSlot: true, now }),
    evaluateAndEnforceDailyLossGate({ supabase, userId, accountConfig: cfg, proposedTradeRisk: 3.00, reserveSlot: true, now })
  ]);

  const passed = [r1, r2].filter((r) => r.allowed);
  const blocked = [r1, r2].filter((r) => !r.allowed);
  assert.equal(passed.length, 1);
  assert.equal(blocked.length, 1);
  assert.equal(blocked[0].reasonCode, 'PROPOSED_RISK_EXCEEDS_REMAINING_DAILY_BUDGET');

  await releaseDailyLossTradeSlot({
    supabase,
    userId,
    accountScope: 'personal',
    reservationToken: passed[0].reservationToken
  });
});

// ---------------------------------------------------------------------------
// Scenario 9: Missing/stale equity & quotes fail closed; no unauthorized auto-liquidation
// ---------------------------------------------------------------------------
test('Scenario 9: Missing/corrupted LIVE broker equity fails closed and breach never auto-liquidates without opt-in', async () => {
  clearInMemoryDailyLossTestState();
  const userId = 'auth-dl-user-9';
  const now = new Date('2026-12-15T16:00:00Z');
  const closedCalls: string[] = [];

  const broker: BrokerExecutionProvider = {
    async getAccount(): Promise<BrokerAccount> {
      throw new Error('Broker RPC timeout');
    },
    async getQuote(symbol): Promise<BrokerQuote> {
      return { symbol, bid: 1.1, ask: 1.1002, spread: 0.0002, timestamp: now.getTime(), source: 'LIVE' };
    },
    async placeOrder(o): Promise<BrokerOrder> { return o as BrokerOrder; },
    async getOrder(): Promise<BrokerOrder | null> { return null; },
    async cancelOrder(): Promise<boolean> { return true; },
    async modifyOrder(id): Promise<BrokerOrder> { return { orderId: id } as BrokerOrder; },
    async getRecentOrders(): Promise<BrokerOrder[]> { return []; },
    async findOrderByClientOrderId(): Promise<BrokerOrder | null> { return null; },
    async getPosition(): Promise<BrokerPosition | null> { return null; },
    async getOpenPositions(): Promise<BrokerPosition[]> { return []; },
    async closePosition(symbol): Promise<boolean> {
      closedCalls.push(symbol);
      return true;
    },
    async getExecutionHistory(): Promise<BrokerExecution[]> { return []; },
    async getTradePnL(): Promise<BrokerPnL | null> { return null; }
  };

  const supabase = createStatefulSupabase({
    trading_preferences: [{
      user_id: userId,
      capital: '$500',
      preferred_risk: '1%',
      risk_reward: '1:2',
      max_daily_loss: 5,
      account_type: 'personal|MAXLOSS:5'
    }],
    watchers: [{
      id: 'w-active-9',
      user_id: userId,
      status: 'active',
      trade_status: 'ACTIVE',
      selected_pair: 'EURUSD',
      direction: 'BUY',
      entry_price: 1.1000,
      stop_loss: 1.0980,
      lot_size: 0.05,
      opened_at: '2026-12-15T12:00:00Z'
    }]
  });

  const cfg = await resolveAuthoritativeAccountConfig({ userId, supabase });
  assert.equal(cfg.emergencyLiquidationOnDailyLoss, false);

  // 9a. Missing LIVE broker equity fails closed
  const failClosed = await evaluateAndEnforceDailyLossGate({
    supabase,
    userId,
    accountConfig: cfg,
    brokerProvider: broker,
    executionMode: 'LIVE',
    proposedTradeRisk: 1,
    now
  });
  assert.equal(failClosed.allowed, false);
  assert.equal(failClosed.reasonCode, 'DAILY_LOSS_DATA_UNAVAILABLE');

  // 9b. Valid LIVE broker breach locks new entries WITHOUT liquidating existing open position
  const liveBreach = await handleDailyLossPostEventCheck({
    supabase,
    userId,
    accountConfig: cfg,
    brokerProvider: broker,
    brokerAccount: {
      accountId: 'live-9', currency: 'USD', balance: 500, equity: 494,
      marginUsed: 10, marginAvailable: 484, unrealizedPnL: -6, leveragedAmount: 0, status: 'ENABLED'
    },
    executionMode: 'LIVE',
    liveQuotesBySymbol: { EURUSD: { bid: 1.0988, ask: 1.0990, timestamp: now.getTime() } },
    now
  });
  assert.equal(liveBreach.locked, true);
  assert.equal(closedCalls.length, 0);
  assert.equal(supabase.tables.watchers[0].trade_status, 'ACTIVE');
});

// ---------------------------------------------------------------------------
// Scenario 10: Historical records untouched; Spread, News, Prop Firm & 75% Quality preserved
// ---------------------------------------------------------------------------
test('Scenario 10: Historical P&L records stay untouched and Spread, News, Prop Firm, and 75% Quality Gate remain active', async () => {
  clearInMemoryDailyLossTestState();
  const userId = 'auth-dl-user-10';
  const now = new Date('2026-12-15T14:00:00Z');
  const histTrades = [
    { id: 'h1', trade_id: 'tr-h1', user_id: userId, watcher_id: 'w1', outcome: 'LOSS', net_pnl: -10, created_at: '2026-12-14T10:00:00Z' },
    { id: 'h2', trade_id: 'tr-h2', user_id: userId, watcher_id: 'w1', outcome: 'LOSS', net_pnl: -15, created_at: '2026-12-14T12:00:00Z' }
  ];
  const histSnapshot = JSON.stringify(histTrades);

  const supabase = createStatefulSupabase({
    trading_preferences: [{
      user_id: userId,
      capital: '$1000',
      preferred_risk: '1%',
      risk_reward: '1:2',
      max_daily_loss: 25,
      news_restriction_enabled: true,
      news_buffer_before_minutes: 30,
      news_buffer_after_minutes: 30,
      account_type: 'prop|MAXLOSS:25|SPREAD:1;1.5;'
    }],
    prop_firm_settings: [{
      user_id: userId,
      firm_name: 'FTMO',
      account_phase: 'Challenge',
      account_size: 10000,
      daily_loss_limit: 5,
      daily_loss_limit_type: 'PERCENTAGE',
      daily_loss_calculation_basis: 'EQUITY',
      daily_reset_time: '00:00',
      daily_reset_timezone: 'UTC',
      maximum_drawdown: 10,
      drawdown_type: 'STATIC',
      drawdown_calculation_basis: 'BALANCE',
      risk_per_trade: 1,
      risk_per_trade_type: 'PERCENTAGE',
      profit_target: 10,
      profit_target_type: 'PERCENTAGE',
      news_restriction_enabled: true,
      news_buffer_before_minutes: 30,
      news_buffer_after_minutes: 30
    }],
    trade_learning: histTrades,
    economic_events: [{
      id: 'ev-1',
      currency: 'USD',
      impact: 'HIGH',
      title: 'US CPI',
      scheduled_at: '2026-12-15T14:15:00Z'
    }],
    account_daily_risk_states: [{
      user_id: userId,
      account_scope: 'prop',
      trading_day_key: '2026-12-14',
      reset_boundary_utc: '2026-12-14T00:00:00Z',
      next_reset_boundary_utc: '2026-12-15T00:00:00Z',
      configured_limit_amount: 500,
      start_of_day_equity: 10000,
      current_equity: 9450,
      realized_pnl_today: -550,
      floating_pnl: 0,
      trading_costs_today: 0,
      daily_pnl: -550,
      daily_loss: 550,
      status: 'DAILY_LOSS_LOCKED',
      alert_delivery_status: 'SENT',
      reserved_risk_amount: 0,
      version: 1,
      last_snapshot_at: '2026-12-14T18:00:00Z',
      updated_at: '2026-12-14T18:00:00Z'
    }]
  });

  const cfg = await resolveAuthoritativeAccountConfig({ userId, supabase });
  const resetGate = await evaluateAndEnforceDailyLossGate({
    supabase,
    userId,
    accountConfig: cfg,
    proposedTradeRisk: 100,
    now
  });
  assert.equal(resetGate.allowed, true);
  assert.equal(JSON.stringify(supabase.tables.trade_learning), histSnapshot, 'Historical trade_learning records must never be modified or deleted on reset');

  // 75% Quality Gate remains enforced
  const lowQuality = evaluateQualityGate({
    ruleScore: 70,
    marketStructure: {},
    mandatoryRulesPassed: true,
    direction: 'BUY',
    slValid: true,
    tpValid: true,
    rrValid: true
  });
  assert.equal(lowQuality.passed, false);
  assert.equal(lowQuality.minRequired, 75);

  // Economic News Gate remains enforced
  const newsBlocked = await evaluateEconomicNewsGate({
    accountType: 'prop',
    symbol: 'EURUSD',
    newsRestrictionEnabled: true,
    bufferBeforeMinutes: 30,
    bufferAfterMinutes: 30,
    nowOverride: now,
    supabase
  });
  assert.equal(newsBlocked.allowed, false);

  // High Spread Gate remains enforced (explicitly blocks excessive spread in spreadConfig)
  const spreadBlocked = await evaluateHighSpreadGate({
    userId,
    watcherId: 'w1',
    symbol: 'EURUSD',
    prefsRecord: supabase.tables.trading_preferences[0],
    nowMs: now.getTime(),
    priceHint: 1.0850,
    quoteFetcher: async () => ({
      available: true,
      symbol: 'EURUSD',
      bid: 1.0850,
      ask: 1.08545,
      mid: 1.085225,
      quoteTimestampMs: now.getTime(),
      source: 'MOCK_QUOTE',
      ageMs: 50
    })
  });
  assert.equal(spreadBlocked.allowed, false);
  assert.equal(spreadBlocked.status, 'BLOCKED_HIGH_SPREAD');

  // Prop Firm Gate remains enforced when risk_per_trade exceeds limit
  const propGate = await evaluateWatcherPropFirmGate({
    supabase,
    userId,
    symbol: 'EURUSD',
    rawAccountType: 'prop',
    proposedTradeRisk: 300, // exceeds 1% of 10,000 ($100)
    propFirmSettings: supabase.tables.prop_firm_settings[0],
    runtimeOverride: {
      now,
      newsChecker: async () => ({ tradeBlocked: false, status: 'CLEAR' })
    }
  });
  assert.equal(propGate.allowed, false);
  assert.equal(propGate.blockCategory, 'RISK_PER_TRADE_LIMIT');
});
