import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  resolveAuthoritativeWatcherLossStreak,
  recordWatcherTradeOutcomeForLossStreak,
  calculateConsecutiveLossesWithinWindow,
  clearInMemoryWatcherLossStreakTestState,
  WATCHER_LOSS_LOCKOUT_REASON,
  PersistedWatcherLossStreakState
} from '../src/lib/watcher-loss-streak.js';
import {
  evaluateQualityGate,
  calculateConsecutiveLossesForWatcher
} from '../src/lib/quality-gate.js';
import { recordCompletedTrade, clearStatsCache } from '../src/lib/learning-engine.js';
import { evaluateRiskGovernor } from '../src/lib/risk-governor.js';
import { computeEquityAnalytics, deriveEquityState } from '../src/lib/equity-learning-engine.js';
import {
  evaluateAndEnforceDailyLossGate,
  clearInMemoryDailyLossTestState,
  PersistedDailyRiskState
} from '../src/lib/daily-loss-guard.js';
import { ResolvedAccountConfig } from '../src/lib/account-config-resolver.js';

const WATCHER_ID = '6a6375f3-1ccc-4dad-89f9-64a9c6bc1dcd';
const USER_ID = '11111111-1111-4111-8111-111111111111';

function buildPersonalConfig(): ResolvedAccountConfig {
  return {
    valid: true,
    accountType: 'personal',
    accountTypeLabel: 'Personal',
    firmName: null,
    accountPhase: null,
    accountSize: 1000,
    riskPercentage: 1,
    riskBudgetDollar: 10,
    maxDailyLossAmount: 50,
    maxDailyLossConfiguredExplicitly: true,
    maxDailyLossExplicitInvalid: false,
    riskRewardStr: '1:2',
    maxDailyRiskStr: '5%',
    positionMode: 'AUTO_RISK',
    preferredLotSize: 0.01,
    analysisMode: 'HYBRID',
    zoneBoundaryMode: 'FULL_CANDLE',
    newsRestrictionEnabled: false,
    newsBufferBeforeMinutes: 30,
    newsBufferAfterMinutes: 30,
    configSource: 'test_personal',
    propFirmSettings: null
  };
}

function buildPropNewYorkConfig(): ResolvedAccountConfig {
  return {
    valid: true,
    accountType: 'prop',
    accountTypeLabel: 'Prop Firm',
    firmName: 'FTMO',
    accountPhase: 'Challenge',
    accountSize: 10000,
    riskPercentage: 1,
    riskBudgetDollar: 100,
    maxDailyLossAmount: 500,
    maxDailyLossConfiguredExplicitly: true,
    maxDailyLossExplicitInvalid: false,
    riskRewardStr: '1:2',
    maxDailyRiskStr: '5%',
    positionMode: 'AUTO_RISK',
    preferredLotSize: 0.1,
    analysisMode: 'HYBRID',
    zoneBoundaryMode: 'FULL_CANDLE',
    newsRestrictionEnabled: true,
    newsBufferBeforeMinutes: 30,
    newsBufferAfterMinutes: 30,
    configSource: 'prop_firm_settings',
    propFirmSettings: {
      user_id: USER_ID,
      firm_name: 'FTMO',
      account_phase: 'Challenge',
      account_size: 10000,
      daily_loss_limit: 5,
      daily_loss_limit_type: 'PERCENTAGE',
      daily_loss_calculation_basis: 'BALANCE',
      daily_reset_time: '17:00',
      daily_reset_timezone: 'America/New_York',
      maximum_drawdown: 10,
      drawdown_type: 'STATIC',
      drawdown_calculation_basis: 'BALANCE',
      risk_per_trade: 1,
      risk_per_trade_type: 'PERCENTAGE',
      news_restriction_enabled: true,
      news_buffer_before_minutes: 30,
      news_buffer_after_minutes: 30
    }
  };
}

function createMockSupabase(initial?: {
  tradeLearning?: any[];
  watcherEvaluations?: any[];
  streakStates?: PersistedWatcherLossStreakState[];
  dailyRiskStates?: PersistedDailyRiskState[];
  simulateFirstCasConflict?: boolean;
}) {
  const db = {
    trade_learning: [...(initial?.tradeLearning || [])],
    watcher_evaluations: [...(initial?.watcherEvaluations || [])],
    watcher_loss_streak_states: [...(initial?.streakStates || [])],
    account_daily_risk_states: [...(initial?.dailyRiskStates || [])],
    watchers: [] as any[],
    trading_preferences: [] as any[],
    prop_firm_settings: [] as any[],
    profit_goals: [] as any[]
  };
  let casConflictArmed = Boolean(initial?.simulateFirstCasConflict);

  class QueryBuilder {
    private table: keyof typeof db;
    private op: 'select' | 'insert' | 'update' | null = null;
    private payload: any = null;
    private filters: Array<(r: any) => boolean> = [];
    private orderCol: string | null = null;
    private orderAsc = true;
    private maxLimit: number | null = null;

    constructor(table: keyof typeof db) {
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

    order(col: string, opts?: { ascending?: boolean }) {
      this.orderCol = col;
      this.orderAsc = opts?.ascending !== false;
      return this;
    }

    limit(n: number) {
      this.maxLimit = n;
      return this;
    }

    private execRows() {
      const rows = (db[this.table] as any[]) || [];

      if (this.op === 'insert') {
        const items = Array.isArray(this.payload) ? this.payload : [this.payload];
        const inserted: any[] = [];
        for (const item of items) {
          if (this.table === 'watcher_loss_streak_states') {
            const exists = rows.some((r) => r.watcher_id === item.watcher_id);
            if (exists) {
              return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint' } };
            }
          }
          const row = {
            id: item.id || `${this.table}-${rows.length + 1}-${Math.random().toString(36).slice(2, 7)}`,
            ...item
          };
          rows.push(row);
          inserted.push({ ...row });
        }
        return { data: inserted, error: null };
      }

      if (this.op === 'update') {
        if (this.table === 'watcher_loss_streak_states' && casConflictArmed) {
          casConflictArmed = false;
          return { data: [], error: null };
        }
        const matched = rows.filter((r) => this.filters.every((f) => f(r)));
        const updated: any[] = [];
        for (const r of matched) {
          Object.assign(r, this.payload);
          updated.push({ ...r });
        }
        return { data: updated, error: null };
      }

      let result = rows.filter((r) => this.filters.every((f) => f(r))).map((r) => ({ ...r }));
      if (this.orderCol) {
        const col = this.orderCol;
        const asc = this.orderAsc;
        result.sort((a, b) => {
          const va = a[col] ?? '';
          const vb = b[col] ?? '';
          return asc ? String(va).localeCompare(String(vb)) : String(vb).localeCompare(String(va));
        });
      }
      if (this.maxLimit !== null) {
        result = result.slice(0, this.maxLimit);
      }
      return { data: result, error: null };
    }

    async maybeSingle() {
      const res = this.execRows();
      if (res.error) return { data: null, error: res.error };
      const first = Array.isArray(res.data) ? (res.data[0] || null) : res.data;
      return { data: first, error: null };
    }

    async single() {
      const res = this.execRows();
      if (res.error) return { data: null, error: res.error };
      const first = Array.isArray(res.data) ? (res.data[0] || null) : res.data;
      return { data: first, error: null };
    }

    then(resolve: any, reject?: any) {
      return Promise.resolve(this.execRows()).then(resolve, reject);
    }
  }

  return {
    db,
    from(table: keyof typeof db) {
      return new QueryBuilder(table);
    }
  };
}

test('1. Four consecutive losses do NOT trigger unconfigured Quality Gate block when daily loss budget remains', async () => {
  clearInMemoryWatcherLossStreakTestState();
  const today = new Date('2026-12-15T14:00:00.000Z');
  const trades = [
    { id: 't1', trade_id: 'tr-1', user_id: USER_ID, watcher_id: WATCHER_ID, outcome: 'LOSS', created_at: '2026-12-15T08:00:00.000Z' },
    { id: 't2', trade_id: 'tr-2', user_id: USER_ID, watcher_id: WATCHER_ID, outcome: 'STOP_LOSS', created_at: '2026-12-15T09:00:00.000Z' },
    { id: 't3', trade_id: 'tr-3', user_id: USER_ID, watcher_id: WATCHER_ID, outcome: 'LOSS', created_at: '2026-12-15T10:00:00.000Z' },
    { id: 't4', trade_id: 'tr-4', user_id: USER_ID, watcher_id: WATCHER_ID, outcome: 'BROKER_REALIZED_LOSS', created_at: '2026-12-15T11:00:00.000Z' }
  ];
  const supabase = createMockSupabase({ tradeLearning: trades });

  const streak = await resolveAuthoritativeWatcherLossStreak({
    supabase,
    watcherId: WATCHER_ID,
    userId: USER_ID,
    accountConfig: buildPersonalConfig(),
    now: today
  });

  assert.equal(streak.consecutiveLosses, 4);

  const qg = evaluateQualityGate({
    ruleScore: 80,
    marketStructure: { htfBiasAligned: true, bos: true },
    mandatoryRulesPassed: true,
    direction: 'BUY',
    slValid: true,
    tpValid: true,
    rrValid: true,
    consecutiveLosses: streak.consecutiveLosses
  });

  assert.equal(qg.passed, true);
  assert.equal(qg.action, 'CONTINUE_TO_RISK');
  assert.equal(qg.minRequired, 75);

  const qgLow = evaluateQualityGate({
    ruleScore: 74,
    marketStructure: {},
    mandatoryRulesPassed: true,
    direction: 'BUY',
    slValid: true,
    tpValid: true,
    rrValid: true,
    consecutiveLosses: 4
  });
  assert.equal(qgLow.minRequired, 75);
  assert.equal(qgLow.passed, false);
});

test('2. Four losses from last week do NOT block today watcher or trigger RiskGovernor loss streak block', async () => {
  clearInMemoryWatcherLossStreakTestState();
  const today = new Date('2026-12-15T10:00:00.000Z');
  // 10 historical trades from last week ending in 4 consecutive losses
  const lastWeekTrades = [
    ...Array.from({ length: 6 }, (_, i) => ({
      id: `old-w-${i}`,
      trade_id: `old-tr-w-${i}`,
      user_id: USER_ID,
      watcher_id: WATCHER_ID,
      pair: 'GBPUSD',
      strategy_mode: 'HYBRID',
      outcome: 'WIN',
      rr_achieved: 2.0,
      is_active: false,
      created_at: `2026-12-0${i + 1}T10:00:00.000Z`
    })),
    ...Array.from({ length: 4 }, (_, i) => ({
      id: `old-l-${i}`,
      trade_id: `old-tr-l-${i}`,
      user_id: USER_ID,
      watcher_id: WATCHER_ID,
      pair: 'GBPUSD',
      strategy_mode: 'HYBRID',
      outcome: 'LOSS',
      rr_achieved: -1.0,
      is_active: false,
      created_at: `2026-12-08T0${i + 1}:00:00.000Z`
    }))
  ];
  const supabase = createMockSupabase({ tradeLearning: lastWeekTrades });

  const streak = await resolveAuthoritativeWatcherLossStreak({
    supabase,
    watcherId: WATCHER_ID,
    userId: USER_ID,
    accountConfig: buildPersonalConfig(),
    now: today
  });

  assert.equal(streak.consecutiveLosses, 0);
  assert.equal(streak.lockoutActive, false);
  assert.equal(calculateConsecutiveLossesForWatcher(lastWeekTrades, WATCHER_ID, { now: today }), 0);

  const qg = evaluateQualityGate({
    ruleScore: 80,
    marketStructure: {},
    mandatoryRulesPassed: true,
    direction: 'SELL',
    slValid: true,
    tpValid: true,
    rrValid: true,
    consecutiveLosses: streak.consecutiveLosses
  });
  assert.equal(qg.passed, true);
  assert.equal(qg.action, 'CONTINUE_TO_RISK');

  // Verify RiskGovernor with daily-scoped streak does NOT block from last week's losses
  const fullMetrics = computeEquityAnalytics(lastWeekTrades);
  assert.equal(fullMetrics.consecutiveLosses, 4); // raw equity analytics across all history
  const dailyConsecutiveLosses = calculateConsecutiveLossesWithinWindow(lastWeekTrades, {
    userId: USER_ID,
    resetBoundaryUtc: streak.resetBoundaryUtc,
    now: today,
    filterByTradingDay: true
  }).consecutiveLosses;
  assert.equal(dailyConsecutiveLosses, 0);

  const gov = evaluateRiskGovernor({
    metrics: { ...fullMetrics, consecutiveLosses: dailyConsecutiveLosses },
    equityState: {
      ...deriveEquityState(1000, fullMetrics),
      dailyPnL: 0,
      maxDailyLossAmount: 50
    },
    candidate: { pair: 'GBPUSD', timeframe: 'M5', qualityScore: 80, confidence: 80 }
  });
  assert.equal(gov.status, 'NORMAL');
});

test('3. New trading day boundary resets expired persisted streak atomically (UTC and Prop Firm NY timezone)', async () => {
  clearInMemoryWatcherLossStreakTestState();

  // Case A: UTC account rolling from 2026-12-14 to 2026-12-15
  const expiredRow: PersistedWatcherLossStreakState = {
    id: 'streak-1',
    watcher_id: WATCHER_ID,
    user_id: USER_ID,
    trading_day_key: '2026-12-14',
    reset_timezone: 'UTC',
    reset_time: '00:00',
    reset_boundary_utc: '2026-12-14T00:00:00.000Z',
    next_reset_boundary_utc: '2026-12-15T00:00:00.000Z',
    consecutive_losses: 4,
    lockout_active: true,
    lockout_reason: WATCHER_LOSS_LOCKOUT_REASON,
    last_trade_id: 'tr-old-4',
    last_trade_outcome: 'LOSS',
    last_trade_closed_at: '2026-12-14T22:00:00.000Z',
    last_reset_at: null,
    version: 3,
    updated_at: '2026-12-14T22:00:00.000Z'
  };

  const oldTrades = Array.from({ length: 4 }, (_, i) => ({
    id: `y-${i}`,
    trade_id: `tr-old-${i + 1}`,
    user_id: USER_ID,
    watcher_id: WATCHER_ID,
    outcome: 'LOSS',
    created_at: `2026-12-14T1${i + 5}:00:00.000Z`
  }));

  const supabase = createMockSupabase({
    tradeLearning: oldTrades,
    streakStates: [expiredRow]
  });

  const day2Morning = new Date('2026-12-15T00:05:00.000Z');
  const resetRes = await resolveAuthoritativeWatcherLossStreak({
    supabase,
    watcherId: WATCHER_ID,
    userId: USER_ID,
    accountConfig: buildPersonalConfig(),
    now: day2Morning
  });

  assert.equal(resetRes.resetOccurred, true);
  assert.equal(resetRes.source, 'DB_RESET_ROLLOVER');
  assert.equal(resetRes.consecutiveLosses, 0);
  assert.equal(resetRes.lockoutActive, false);
  assert.equal(resetRes.lockoutReason, null);
  assert.equal(resetRes.tradingDayKey, '2026-12-15');
  assert.equal(supabase.db.watcher_loss_streak_states[0].consecutive_losses, 0);
  assert.equal(supabase.db.watcher_loss_streak_states[0].lockout_active, false);
  assert.equal(supabase.db.watcher_loss_streak_states[0].version, 4);
  assert.ok(supabase.db.watcher_loss_streak_states[0].last_reset_at);

  // Case B: Prop Firm NY timezone (17:00 America/New_York daily rollover)
  const propConfig = buildPropNewYorkConfig();
  // In December, America/New_York is EST (UTC-5), so 17:00 NY = 22:00 UTC.
  // Before 22:00 UTC on 2026-12-15 (16:30 NY), trading day started 2026-12-14T22:00:00Z.
  const propSupabase = createMockSupabase({
    tradeLearning: [
      { id: 'p1', trade_id: 'p-1', user_id: USER_ID, watcher_id: WATCHER_ID, outcome: 'LOSS', created_at: '2026-12-15T18:00:00.000Z' },
      { id: 'p2', trade_id: 'p-2', user_id: USER_ID, watcher_id: WATCHER_ID, outcome: 'LOSS', created_at: '2026-12-15T19:00:00.000Z' }
    ]
  });

  const beforeNyReset = new Date('2026-12-15T21:30:00.000Z'); // 16:30 NY
  const beforeRes = await resolveAuthoritativeWatcherLossStreak({
    supabase: propSupabase,
    watcherId: WATCHER_ID,
    userId: USER_ID,
    accountConfig: propConfig,
    now: beforeNyReset
  });
  assert.equal(beforeRes.resetTimezone, 'America/New_York');
  assert.equal(beforeRes.resetTime, '17:00');
  assert.equal(beforeRes.consecutiveLosses, 2);

  const afterNyReset = new Date('2026-12-15T22:05:00.000Z'); // 17:05 NY -> new trading day!
  const afterRes = await resolveAuthoritativeWatcherLossStreak({
    supabase: propSupabase,
    watcherId: WATCHER_ID,
    userId: USER_ID,
    accountConfig: propConfig,
    now: afterNyReset
  });
  assert.equal(afterRes.resetOccurred, true);
  assert.equal(afterRes.consecutiveLosses, 0);
  assert.equal(afterRes.lockoutActive, false);
});

test('4 & 5. Winning or breakeven trade resets streak immediately; subsequent loss starts new streak at 1', async () => {
  clearInMemoryWatcherLossStreakTestState();
  clearStatsCache();

  const supabase = createMockSupabase();
  const baseMs = new Date('2026-12-15T06:00:00.000Z').getTime();

  // Record 4 consecutive losses today via production recordCompletedTrade
  for (let i = 1; i <= 4; i++) {
    await recordCompletedTrade(supabase, {
      user_id: USER_ID,
      watcher_id: WATCHER_ID,
      trade_id: `day-loss-${i}`,
      pair: 'GBPUSD',
      timeframe: 'M5',
      strategy_mode: 'HYBRID',
      entry_price: 1.3000,
      stop_loss: 1.3020,
      take_profit: 1.2960,
      exit_price: 1.3020,
      direction: 'SELL',
      outcome: 'LOSS',
      opened_at: new Date(baseMs + i * 1000).toISOString(),
      closed_at: new Date(baseMs + i * 1000 + 500).toISOString()
    });
  }

  let res = await resolveAuthoritativeWatcherLossStreak({
    supabase,
    watcherId: WATCHER_ID,
    userId: USER_ID,
    accountConfig: buildPersonalConfig(),
    now: new Date(baseMs + 10_000)
  });
  assert.equal(res.consecutiveLosses, 4);
  assert.equal(res.lockoutActive, true);

  // Scenario 4: Closed winning trade immediately resets streak to 0
  await recordCompletedTrade(supabase, {
    user_id: USER_ID,
    watcher_id: WATCHER_ID,
    trade_id: 'day-win-5',
    pair: 'GBPUSD',
    timeframe: 'M5',
    strategy_mode: 'HYBRID',
    entry_price: 1.3000,
    stop_loss: 1.3020,
    take_profit: 1.2960,
    exit_price: 1.2960,
    direction: 'SELL',
    outcome: 'WIN',
    opened_at: new Date(baseMs + 20_000).toISOString(),
    closed_at: new Date(baseMs + 25_000).toISOString()
  });

  res = await resolveAuthoritativeWatcherLossStreak({
    supabase,
    watcherId: WATCHER_ID,
    userId: USER_ID,
    accountConfig: buildPersonalConfig(),
    now: new Date(baseMs + 30_000)
  });
  assert.equal(res.consecutiveLosses, 0);
  assert.equal(res.lockoutActive, false);

  // Scenario 5: A subsequent losing trade after the win starts a new streak at 1
  await recordCompletedTrade(supabase, {
    user_id: USER_ID,
    watcher_id: WATCHER_ID,
    trade_id: 'day-loss-after-win-6',
    pair: 'GBPUSD',
    timeframe: 'M5',
    strategy_mode: 'HYBRID',
    entry_price: 1.3000,
    stop_loss: 1.3020,
    take_profit: 1.2960,
    exit_price: 1.3020,
    direction: 'SELL',
    outcome: 'LOSS',
    opened_at: new Date(baseMs + 40_000).toISOString(),
    closed_at: new Date(baseMs + 45_000).toISOString()
  });

  res = await resolveAuthoritativeWatcherLossStreak({
    supabase,
    watcherId: WATCHER_ID,
    userId: USER_ID,
    accountConfig: buildPersonalConfig(),
    now: new Date(baseMs + 50_000)
  });
  assert.equal(res.consecutiveLosses, 1);
  assert.equal(res.lockoutActive, false);

  // Breakeven trade also breaks the new streak
  await recordCompletedTrade(supabase, {
    user_id: USER_ID,
    watcher_id: WATCHER_ID,
    trade_id: 'day-be-7',
    pair: 'GBPUSD',
    timeframe: 'M5',
    strategy_mode: 'HYBRID',
    entry_price: 1.3000,
    stop_loss: 1.3020,
    take_profit: 1.2960,
    exit_price: 1.3000,
    direction: 'SELL',
    outcome: 'BREAKEVEN',
    opened_at: new Date(baseMs + 60_000).toISOString(),
    closed_at: new Date(baseMs + 65_000).toISOString()
  });

  res = await resolveAuthoritativeWatcherLossStreak({
    supabase,
    watcherId: WATCHER_ID,
    userId: USER_ID,
    accountConfig: buildPersonalConfig(),
    now: new Date(baseMs + 70_000)
  });
  assert.equal(res.consecutiveLosses, 0);
});

test('6. Repeated scans within the same trading day do NOT reset the streak', async () => {
  clearInMemoryWatcherLossStreakTestState();
  const sameDayTrades = [
    { id: 's1', trade_id: 's-1', user_id: USER_ID, watcher_id: WATCHER_ID, outcome: 'LOSS', created_at: '2026-12-15T01:00:00.000Z' },
    { id: 's2', trade_id: 's-2', user_id: USER_ID, watcher_id: WATCHER_ID, outcome: 'LOSS', created_at: '2026-12-15T02:00:00.000Z' },
    { id: 's3', trade_id: 's-3', user_id: USER_ID, watcher_id: WATCHER_ID, outcome: 'LOSS', created_at: '2026-12-15T03:00:00.000Z' },
    { id: 's4', trade_id: 's-4', user_id: USER_ID, watcher_id: WATCHER_ID, outcome: 'LOSS', created_at: '2026-12-15T04:00:00.000Z' }
  ];
  const supabase = createMockSupabase({ tradeLearning: sameDayTrades });

  for (const iso of [
    '2026-12-15T05:00:00.000Z',
    '2026-12-15T11:30:00.000Z',
    '2026-12-15T23:55:00.000Z'
  ]) {
    const res = await resolveAuthoritativeWatcherLossStreak({
      supabase,
      watcherId: WATCHER_ID,
      userId: USER_ID,
      accountConfig: buildPersonalConfig(),
      now: new Date(iso)
    });
    assert.equal(res.consecutiveLosses, 4);
    assert.equal(res.lockoutActive, true);
    assert.equal(res.resetOccurred, false);
  }
});

test('7. Server restarts do NOT restore an expired lockout and DO preserve active same-day lockout', async () => {
  const supabase = createMockSupabase({
    tradeLearning: [
      { id: 'l1', trade_id: 'old-1', user_id: USER_ID, watcher_id: WATCHER_ID, outcome: 'LOSS', created_at: '2026-12-14T10:00:00.000Z' },
      { id: 'l2', trade_id: 'old-2', user_id: USER_ID, watcher_id: WATCHER_ID, outcome: 'LOSS', created_at: '2026-12-14T11:00:00.000Z' },
      { id: 'l3', trade_id: 'old-3', user_id: USER_ID, watcher_id: WATCHER_ID, outcome: 'LOSS', created_at: '2026-12-14T12:00:00.000Z' },
      { id: 'l4', trade_id: 'old-4', user_id: USER_ID, watcher_id: WATCHER_ID, outcome: 'LOSS', created_at: '2026-12-14T13:00:00.000Z' }
    ],
    streakStates: [
      {
        watcher_id: WATCHER_ID,
        user_id: USER_ID,
        trading_day_key: '2026-12-14',
        reset_timezone: 'UTC',
        reset_time: '00:00',
        reset_boundary_utc: '2026-12-14T00:00:00.000Z',
        next_reset_boundary_utc: '2026-12-15T00:00:00.000Z',
        consecutive_losses: 4,
        lockout_active: true,
        lockout_reason: WATCHER_LOSS_LOCKOUT_REASON,
        last_trade_id: 'old-4',
        last_trade_outcome: 'LOSS',
        last_trade_closed_at: '2026-12-14T13:00:00.000Z',
        last_reset_at: null,
        version: 1,
        updated_at: '2026-12-14T13:00:00.000Z'
      }
    ]
  });

  // Simulate process restart on same day (Dec 14 18:00): active lockout must remain active
  clearInMemoryWatcherLossStreakTestState();
  const sameDayRestart = await resolveAuthoritativeWatcherLossStreak({
    supabase,
    watcherId: WATCHER_ID,
    userId: USER_ID,
    accountConfig: buildPersonalConfig(),
    now: new Date('2026-12-14T18:00:00.000Z')
  });
  assert.equal(sameDayRestart.consecutiveLosses, 4);
  assert.equal(sameDayRestart.lockoutActive, true);

  // Simulate process restart next day (Dec 15 09:00): expired lockout must reset and stay cleared on further restarts
  clearInMemoryWatcherLossStreakTestState();
  const nextDayRestart1 = await resolveAuthoritativeWatcherLossStreak({
    supabase,
    watcherId: WATCHER_ID,
    userId: USER_ID,
    accountConfig: buildPersonalConfig(),
    now: new Date('2026-12-15T09:00:00.000Z')
  });
  assert.equal(nextDayRestart1.consecutiveLosses, 0);
  assert.equal(nextDayRestart1.lockoutActive, false);

  clearInMemoryWatcherLossStreakTestState();
  const nextDayRestart2 = await resolveAuthoritativeWatcherLossStreak({
    supabase,
    watcherId: WATCHER_ID,
    userId: USER_ID,
    accountConfig: buildPersonalConfig(),
    now: new Date('2026-12-15T09:05:00.000Z')
  });
  assert.equal(nextDayRestart2.consecutiveLosses, 0);
  assert.equal(nextDayRestart2.lockoutActive, false);
});

test('8. Concurrent scans and trade closures cannot corrupt the streak (mutex + CAS + idempotency)', async () => {
  clearInMemoryWatcherLossStreakTestState();
  const now = new Date('2026-12-15T12:00:00.000Z');
  const supabase = createMockSupabase({ simulateFirstCasConflict: true });

  // Concurrent distinct losses + duplicate retry of c-2 + concurrent resolution checks
  await Promise.all([
    recordWatcherTradeOutcomeForLossStreak({
      supabase,
      watcherId: WATCHER_ID,
      userId: USER_ID,
      outcome: 'LOSS',
      tradeId: 'c-1',
      closedAt: '2026-12-15T10:01:00.000Z',
      accountConfig: buildPersonalConfig(),
      now
    }),
    recordWatcherTradeOutcomeForLossStreak({
      supabase,
      watcherId: WATCHER_ID,
      userId: USER_ID,
      outcome: 'STOP_LOSS',
      tradeId: 'c-2',
      closedAt: '2026-12-15T10:02:00.000Z',
      accountConfig: buildPersonalConfig(),
      now
    }),
    recordWatcherTradeOutcomeForLossStreak({
      supabase,
      watcherId: WATCHER_ID,
      userId: USER_ID,
      outcome: 'STOP_LOSS',
      tradeId: 'c-2', // duplicate webhook/retry
      closedAt: '2026-12-15T10:02:00.000Z',
      accountConfig: buildPersonalConfig(),
      now
    }),
    resolveAuthoritativeWatcherLossStreak({
      supabase,
      watcherId: WATCHER_ID,
      userId: USER_ID,
      accountConfig: buildPersonalConfig(),
      now
    }),
    recordWatcherTradeOutcomeForLossStreak({
      supabase,
      watcherId: WATCHER_ID,
      userId: USER_ID,
      outcome: 'LOSS',
      tradeId: 'c-3',
      closedAt: '2026-12-15T10:03:00.000Z',
      accountConfig: buildPersonalConfig(),
      now
    })
  ]);

  const finalRes = await resolveAuthoritativeWatcherLossStreak({
    supabase,
    watcherId: WATCHER_ID,
    userId: USER_ID,
    accountConfig: buildPersonalConfig(),
    now
  });

  assert.equal(finalRes.consecutiveLosses, 3);
  assert.equal(supabase.db.watcher_loss_streak_states.length, 1);
  assert.equal(supabase.db.watcher_loss_streak_states[0].consecutive_losses, 3);
});

test('9. Historical trade_learning records remain completely untouched after daily reset', async () => {
  clearInMemoryWatcherLossStreakTestState();
  const historicalRows = [
    { id: 'h1', trade_id: 'hist-1', user_id: USER_ID, watcher_id: WATCHER_ID, pair: 'GBPUSD', outcome: 'LOSS', net_pnl: -10, created_at: '2026-12-07T08:00:00.000Z' },
    { id: 'h2', trade_id: 'hist-2', user_id: USER_ID, watcher_id: WATCHER_ID, pair: 'GBPUSD', outcome: 'LOSS', net_pnl: -10, created_at: '2026-12-07T09:00:00.000Z' },
    { id: 'h3', trade_id: 'hist-3', user_id: USER_ID, watcher_id: WATCHER_ID, pair: 'GBPUSD', outcome: 'LOSS', net_pnl: -10, created_at: '2026-12-07T10:00:00.000Z' },
    { id: 'h4', trade_id: 'hist-4', user_id: USER_ID, watcher_id: WATCHER_ID, pair: 'GBPUSD', outcome: 'LOSS', net_pnl: -10, created_at: '2026-12-07T11:00:00.000Z' }
  ];
  const snapshotBefore = JSON.stringify(historicalRows);
  const supabase = createMockSupabase({ tradeLearning: historicalRows });

  const resetRes = await resolveAuthoritativeWatcherLossStreak({
    supabase,
    watcherId: WATCHER_ID,
    userId: USER_ID,
    accountConfig: buildPersonalConfig(),
    now: new Date('2026-12-15T10:00:00.000Z')
  });

  assert.equal(resetRes.consecutiveLosses, 0);
  assert.equal(supabase.db.trade_learning.length, 4);
  assert.equal(JSON.stringify(supabase.db.trade_learning), snapshotBefore);
});

test('10. Independent risk and quality restrictions remain enforced after loss-streak reset & cron/scan parity holds', async () => {
  clearInMemoryWatcherLossStreakTestState();
  clearInMemoryDailyLossTestState();

  const lockedDailyState: PersistedDailyRiskState = {
    user_id: USER_ID,
    account_scope: 'personal',
    trading_day_key: '2026-12-15',
    reset_boundary_utc: '2026-12-15T00:00:00.000Z',
    next_reset_boundary_utc: '2026-12-16T00:00:00.000Z',
    configured_limit_amount: 50,
    start_of_day_equity: 1000,
    current_equity: 945,
    realized_pnl_today: -55,
    floating_pnl: 0,
    trading_costs_today: 0,
    daily_pnl: -55,
    daily_loss: 55,
    status: 'DAILY_LOSS_LOCKED',
    locked_at: '2026-12-15T02:00:00.000Z',
    lock_reason: 'Daily loss breached',
    breach_equity: 945,
    breach_daily_loss: 55,
    alert_delivery_status: 'SENT',
    reserved_risk_amount: 0,
    version: 1,
    last_snapshot_at: '2026-12-15T02:00:00.000Z',
    updated_at: '2026-12-15T02:00:00.000Z'
  };

  const expiredStreakRow: PersistedWatcherLossStreakState = {
    watcher_id: WATCHER_ID,
    user_id: USER_ID,
    trading_day_key: '2026-12-14',
    reset_timezone: 'UTC',
    reset_time: '00:00',
    reset_boundary_utc: '2026-12-14T00:00:00.000Z',
    next_reset_boundary_utc: '2026-12-15T00:00:00.000Z',
    consecutive_losses: 4,
    lockout_active: true,
    lockout_reason: WATCHER_LOSS_LOCKOUT_REASON,
    last_trade_id: 'prev-4',
    last_trade_outcome: 'LOSS',
    last_trade_closed_at: '2026-12-14T20:00:00.000Z',
    last_reset_at: null,
    version: 1,
    updated_at: '2026-12-14T20:00:00.000Z'
  };

  const supabase = createMockSupabase({
    streakStates: [expiredStreakRow],
    dailyRiskStates: [lockedDailyState]
  });

  // Reset expired loss streak
  const streak = await resolveAuthoritativeWatcherLossStreak({
    supabase,
    watcherId: WATCHER_ID,
    userId: USER_ID,
    accountConfig: buildPersonalConfig(),
    now: new Date('2026-12-15T08:00:00.000Z')
  });
  assert.equal(streak.consecutiveLosses, 0);
  assert.equal(streak.lockoutActive, false);

  // Daily Loss Lockout MUST still block and remain intact
  const dailyLossOutcome = await evaluateAndEnforceDailyLossGate({
    supabase,
    userId: USER_ID,
    accountConfig: buildPersonalConfig(),
    now: new Date('2026-12-15T08:00:00.000Z')
  });
  assert.equal(dailyLossOutcome.allowed, false);
  assert.equal(dailyLossOutcome.locked, true);
  assert.equal(dailyLossOutcome.reasonCode, 'DAILY_LOSS_LOCKED');

  // Quality threshold (<75%) MUST still reject even when streak is 0
  const lowQuality = evaluateQualityGate({
    ruleScore: 68,
    marketStructure: {},
    mandatoryRulesPassed: true,
    direction: 'BUY',
    slValid: true,
    tpValid: true,
    rrValid: true,
    consecutiveLosses: streak.consecutiveLosses
  });
  assert.equal(lowQuality.passed, false);
  assert.equal(lowQuality.action, 'NO_TRADE');

  // Verify all execution paths (cron, manual scan, diagnostic engine, learning engine) removed unconfigured streak blocking and enforce Daily Loss
  const root = process.cwd();
  const cronSrc = fs.readFileSync(path.join(root, 'api/cron/market-watcher.ts'), 'utf8');
  const scanSrc = fs.readFileSync(path.join(root, 'src/lib/watcher-handlers/scan.ts'), 'utf8');
  const diagSrc = fs.readFileSync(path.join(root, 'src/lib/watcher-diagnostic-engine.ts'), 'utf8');
  const learnSrc = fs.readFileSync(path.join(root, 'src/lib/learning-engine.ts'), 'utf8');

  assert.equal(cronSrc.includes('resolveAuthoritativeWatcherLossStreak'), false, 'Cron must NOT block entries with unconfigured watcher loss streak');
  assert.equal(scanSrc.includes('resolveAuthoritativeWatcherLossStreak'), false, 'Manual scan must NOT block entries with unconfigured watcher loss streak');
  assert.equal(diagSrc.includes('resolveAuthoritativeWatcherLossStreak'), false, 'Diagnostic engine must NOT block entries with unconfigured watcher loss streak');
  assert.equal(learnSrc.includes('recordWatcherTradeOutcomeForLossStreak'), false, 'Learning engine must NOT persist watcher loss-streak lockouts');
  assert.ok(cronSrc.includes('evaluateAndEnforceDailyLossGate'), 'Cron must enforce authoritative Daily Loss Gate');
  assert.ok(scanSrc.includes('evaluateAndEnforceDailyLossGate'), 'Manual scan must enforce authoritative Daily Loss Gate');
});
