import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  authorizePropFirmAccountRecovery,
  authorizePropFirmTradeRisk,
  clearPropFirmAdaptiveRiskMemory,
  computePropFirmOpenExposureWithoutDoubleCounting,
  getPropFirmRiskDashboardSnapshot,
  recordPropFirmTradeClosure,
  releasePropFirmRiskSlot
} from '../src/lib/prop-firm-adaptive-risk.js';
import { evaluateWatcherPropFirmGate } from '../src/lib/prop-firm-watcher-gate.js';
import { resolveAuthoritativeAccountConfig } from '../src/lib/account-config-resolver.js';
import { calculatePositionSize } from '../src/lib/risk-engine.js';
import { evaluateHighSpreadGate } from '../src/lib/spread-protection.js';
import { evaluateEconomicNewsGate } from '../src/lib/economic-news-gate.js';
import { evaluateQualityGate } from '../src/lib/quality-gate.js';
import watcherHandler from '../api/watcher.js';
import type { PropFirmSettings } from '../src/lib/prop-firm-service.js';

interface MockDbState {
  prop_firm_settings: PropFirmSettings[];
  trading_preferences: any[];
  trade_learning: any[];
  watchers: any[];
  prop_firm_account_risk_states: any[];
  prop_firm_watcher_circuit_states: any[];
  profiles?: any[];
  economic_events?: any[];
  failTables?: Set<string>;
}

function createAdaptiveMockSupabase(initial: Partial<MockDbState> = {}, authUsers: Record<string, string> = {}) {
  const db: MockDbState = {
    prop_firm_settings: [...(initial.prop_firm_settings || [])],
    trading_preferences: [...(initial.trading_preferences || [])],
    trade_learning: [...(initial.trade_learning || [])],
    watchers: [...(initial.watchers || [])],
    prop_firm_account_risk_states: [...(initial.prop_firm_account_risk_states || [])],
    prop_firm_watcher_circuit_states: [...(initial.prop_firm_watcher_circuit_states || [])],
    profiles: [...(initial.profiles || [])],
    economic_events: [...(initial.economic_events || [])],
    failTables: initial.failTables || new Set<string>()
  };

  class QueryBuilder {
    private table: keyof MockDbState;
    private op: 'select' | 'insert' | 'update' | 'upsert' = 'select';
    private payload: any = null;
    private onConflictCol: string = 'id';
    private filters: Array<(r: any) => boolean> = [];
    private orderCol: string | null = null;
    private orderAsc = true;
    private maxLimit: number | null = null;

    constructor(table: keyof MockDbState) {
      this.table = table;
    }

    select(_cols?: string) {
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

    upsert(payload: any, opts?: { onConflict?: string }) {
      this.op = 'upsert';
      this.payload = payload;
      this.onConflictCol = opts?.onConflict || 'id';
      return this;
    }

    eq(col: string, val: any) {
      this.filters.push((r) => r?.[col] === val);
      return this;
    }

    neq(col: string, val: any) {
      this.filters.push((r) => r?.[col] !== val);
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

    order(col: string, opts?: { ascending?: boolean }) {
      this.orderCol = col;
      this.orderAsc = opts?.ascending !== false;
      return this;
    }

    limit(n: number) {
      this.maxLimit = n;
      return this;
    }

    private run(): { data: any; error: any } {
      if (db.failTables?.has(String(this.table))) {
        return { data: null, error: { message: `Simulated DB error on ${String(this.table)}` } };
      }

      const rows = (db[this.table] as any[]) || [];

      if (this.op === 'insert') {
        const items = Array.isArray(this.payload) ? this.payload : [this.payload];
        const inserted: any[] = [];
        for (const item of items) {
          if (
            this.table === 'prop_firm_account_risk_states' &&
            rows.some((r) => r.user_id === item.user_id)
          ) {
            return { data: null, error: { code: '23505', message: 'duplicate key value' } };
          }
          const created = { id: item.id || `${String(this.table)}-${rows.length + 1}`, ...item };
          rows.push(created);
          inserted.push({ ...created });
        }
        return { data: inserted, error: null };
      }

      if (this.op === 'update') {
        const matched = rows.filter((r) => this.filters.every((f) => f(r)));
        for (const r of matched) {
          Object.assign(r, this.payload);
        }
        return { data: matched.map((r) => ({ ...r })), error: null };
      }

      if (this.op === 'upsert') {
        const conflictCols = this.onConflictCol.split(',').map((s) => s.trim()).filter(Boolean);
        const items = Array.isArray(this.payload) ? this.payload : [this.payload];
        const upserted: any[] = [];
        for (const item of items) {
          const idx = rows.findIndex((r) => conflictCols.every((c) => r[c] === item[c]));
          if (idx >= 0) {
            rows[idx] = { ...rows[idx], ...item };
            upserted.push({ ...rows[idx] });
          } else {
            const created = { id: item.id || `${String(this.table)}-${rows.length + 1}`, ...item };
            rows.push(created);
            upserted.push({ ...created });
          }
        }
        return { data: upserted, error: null };
      }

      let res = rows.filter((r) => this.filters.every((f) => f(r))).map((r) => ({ ...r }));
      if (this.orderCol) {
        const col = this.orderCol;
        const dir = this.orderAsc ? 1 : -1;
        res.sort((a, b) => (String(a[col] || '') > String(b[col] || '') ? dir : -dir));
      }
      if (this.maxLimit !== null) {
        res = res.slice(0, this.maxLimit);
      }
      return { data: res, error: null };
    }

    async maybeSingle() {
      const { data, error } = this.run();
      if (error) return { data: null, error };
      return { data: Array.isArray(data) ? data[0] ?? null : data ?? null, error: null };
    }

    async single() {
      const { data, error } = this.run();
      if (error) return { data: null, error };
      const first = Array.isArray(data) ? data[0] ?? null : data ?? null;
      if (!first) return { data: null, error: { message: 'No rows found' } };
      return { data: first, error: null };
    }

    then(resolve: any, reject?: any) {
      return Promise.resolve(this.run()).then(resolve, reject);
    }
  }

  return {
    db,
    auth: {
      async getUser(token: string) {
        const uid = authUsers[token];
        if (!uid) return { data: { user: null }, error: { message: 'Invalid token' } };
        return { data: { user: { id: uid } }, error: null };
      }
    },
    from(table: keyof MockDbState) {
      return new QueryBuilder(table);
    }
  };
}

function makePropSettings(overrides: Partial<PropFirmSettings> = {}): PropFirmSettings {
  return {
    user_id: 'user-prop-1',
    firm_name: 'FTMO',
    account_phase: 'Phase 1',
    account_size: 10000,
    profit_target: 8,
    profit_target_type: 'PERCENTAGE',
    daily_loss_limit: 5, // $500 hard ceiling on $10k
    daily_loss_limit_type: 'PERCENTAGE',
    daily_loss_calculation_basis: 'EQUITY',
    daily_reset_time: '00:00',
    daily_reset_timezone: 'UTC',
    maximum_drawdown: 10, // $1,000 overall drawdown cap on $10k
    drawdown_type: 'STATIC',
    drawdown_calculation_basis: 'EQUITY',
    risk_per_trade: 2, // configured max per trade 2% ($200)
    risk_per_trade_type: 'PERCENTAGE',
    maximum_trades_per_day: 5,
    news_restriction_enabled: false,
    news_buffer_before_minutes: 5,
    news_buffer_after_minutes: 5,
    adaptive_risk_enabled: true,
    normal_daily_budget_pct: 1, // $100 normal budget
    strong_daily_budget_pct: 2, // $200 strong budget
    cautious_daily_budget_pct: 0.5, // $50 cautious budget
    consecutive_loss_pause_threshold: 2,
    ...overrides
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

// ---------------------------------------------------------------------------
// 1. Separate max daily loss vs adaptive daily risk budget
// ---------------------------------------------------------------------------
test('1. Separates $500 max daily loss ceiling from 1% ($100) normal and 1.5% ($150) hard-capped strong adaptive AI risk budgets', async () => {
  clearPropFirmAdaptiveRiskMemory();
  const settings = makePropSettings();
  const supabase = createAdaptiveMockSupabase({ prop_firm_settings: [settings] });
  const now = new Date('2026-12-10T10:00:00.000Z');

  // Normal setup -> budget capped at 1% ($100), not 5% ($500)
  const normalBlocked = await authorizePropFirmTradeRisk({
    supabase,
    userId: 'user-prop-1',
    symbol: 'EURUSD',
    proposedTradeRisk: 150,
    marketQuality: { qualityScore: 82, htfAligned: true, spreadOk: true, newsClear: true },
    runtimeOverride: { now }
  });
  assert.equal(normalBlocked.allowed, false);
  assert.equal(normalBlocked.blockCategory, 'ADAPTIVE_DAILY_BUDGET_LIMIT');
  assert.equal(normalBlocked.snapshot?.maximumDailyLoss, 500);
  assert.equal(normalBlocked.snapshot?.adaptiveDailyRiskBudget, 100);
  assert.equal(normalBlocked.permittedTradeRiskDollar, 100);
  assert.equal(normalBlocked.riskMode, 'NORMAL');

  // Strong independently verified setup -> capped at hard 1.5% AI ceiling ($150), blocks $180
  const strongBlockedAboveCeiling = await authorizePropFirmTradeRisk({
    supabase,
    userId: 'user-prop-1',
    symbol: 'EURUSD',
    proposedTradeRisk: 180,
    marketQuality: {
      qualityScore: 92,
      htfAligned: true,
      spreadOk: true,
      newsClear: true,
      hasStrongConfluence: true
    },
    runtimeOverride: { now }
  });
  assert.equal(strongBlockedAboveCeiling.allowed, false);
  assert.equal(strongBlockedAboveCeiling.blockCategory, 'AI_DAILY_CEILING_LIMIT');
  assert.equal(strongBlockedAboveCeiling.snapshot?.aiHardDailyCeilingAmount, 150);
  assert.equal(strongBlockedAboveCeiling.snapshot?.adaptiveDailyRiskBudget, 150);
  assert.equal(strongBlockedAboveCeiling.permittedTradeRiskDollar, 150);

  const strongAllowed = await authorizePropFirmTradeRisk({
    supabase,
    userId: 'user-prop-1',
    symbol: 'EURUSD',
    proposedTradeRisk: 145,
    marketQuality: {
      qualityScore: 92,
      htfAligned: true,
      spreadOk: true,
      newsClear: true,
      hasStrongConfluence: true
    },
    runtimeOverride: { now }
  });
  assert.equal(strongAllowed.allowed, true);
  assert.equal(strongAllowed.snapshot?.adaptiveDailyRiskBudget, 150);
  assert.equal(strongAllowed.snapshot?.maximumDailyLoss, 500);
  assert.equal(strongAllowed.snapshot?.isStrongConditionsBoost, true);
});

// ---------------------------------------------------------------------------
// 2. Adaptive reduction on losses & poor setup conditions
// ---------------------------------------------------------------------------
test('2. Scales down to CAUTIOUS (0.5% = $50) after losses and PAUSED (0 risk) on poor quality < 75', async () => {
  clearPropFirmAdaptiveRiskMemory();
  const settings = makePropSettings();
  const now = new Date('2026-12-10T11:00:00.000Z');
  const supabase = createAdaptiveMockSupabase({
    prop_firm_settings: [settings],
    trade_learning: [
      {
        id: 't-loss-1',
        user_id: 'user-prop-1',
        pair: 'EURUSD',
        outcome: 'LOSS',
        net_pnl: -25,
        closed_at: '2026-12-10T08:00:00.000Z'
      }
    ]
  });

  // 0.5% of $10,000 = $50 budget, already used $25 today -> $25 remaining
  const resCautious = await authorizePropFirmTradeRisk({
    supabase,
    userId: 'user-prop-1',
    symbol: 'EURUSD',
    proposedTradeRisk: 30,
    marketQuality: { qualityScore: 84, htfAligned: true, spreadOk: true, newsClear: true },
    runtimeOverride: { now }
  });
  assert.equal(resCautious.allowed, false);
  assert.equal(resCautious.riskMode, 'CAUTIOUS');
  assert.equal(resCautious.snapshot?.adaptiveDailyRiskBudget, 50);
  assert.equal(resCautious.snapshot?.remainingAdaptiveBudget, 25);

  // Quality score < 75 forces PAUSED mode (0 permitted risk)
  const resPaused = await authorizePropFirmTradeRisk({
    supabase,
    userId: 'user-prop-1',
    symbol: 'EURUSD',
    proposedTradeRisk: 10,
    marketQuality: { qualityScore: 68, htfAligned: false, spreadOk: true, newsClear: true },
    runtimeOverride: { now }
  });
  assert.equal(resPaused.allowed, false);
  assert.equal(resPaused.riskMode, 'PAUSED');
  assert.equal(resPaused.permittedTradeRiskDollar, 0);
});

// ---------------------------------------------------------------------------
// 3. Never increases risk just because daily allowance is unconsumed
// ---------------------------------------------------------------------------
test('3. Never escalates risk above 1% normal budget simply because daily $500 loss allowance is unconsumed', async () => {
  clearPropFirmAdaptiveRiskMemory();
  const settings = makePropSettings({ risk_per_trade: 5 }); // even if per-trade limit is wide
  const supabase = createAdaptiveMockSupabase({ prop_firm_settings: [settings] });

  const lateSession = new Date('2026-12-10T22:30:00.000Z');
  const res = await authorizePropFirmTradeRisk({
    supabase,
    userId: 'user-prop-1',
    symbol: 'GBPUSD',
    proposedTradeRisk: 250, // below $500 unconsumed daily allowance, above $100 normal AI budget
    marketQuality: { qualityScore: 82, htfAligned: true, spreadOk: true, newsClear: true },
    runtimeOverride: { now: lateSession }
  });
  assert.equal(res.allowed, false);
  assert.equal(res.snapshot?.actualDailyLoss, 0);
  assert.equal(res.snapshot?.remainingDailyAllowance, 500);
  assert.equal(res.snapshot?.adaptiveDailyRiskBudget, 100);
  assert.equal(res.permittedTradeRiskDollar, 100);
});

// ---------------------------------------------------------------------------
// 4. Multi-day losing streak approaching overall drawdown without breaching
// ---------------------------------------------------------------------------
test('4. Multi-day losing streak preserves cumulative overall drawdown and pauses account at 7% safety ceiling', async () => {
  clearPropFirmAdaptiveRiskMemory();
  const settings = makePropSettings(); // $10,000, max DD 10% = $1,000, max daily loss 5% = $500
  const trades = [
    { id: 'd1', user_id: 'user-prop-1', pair: 'EURUSD', outcome: 'LOSS', net_pnl: -200, closed_at: '2026-12-06T12:00:00.000Z' },
    { id: 'd2', user_id: 'user-prop-1', pair: 'EURUSD', outcome: 'LOSS', net_pnl: -200, closed_at: '2026-12-07T12:00:00.000Z' },
    { id: 'd3', user_id: 'user-prop-1', pair: 'EURUSD', outcome: 'LOSS', net_pnl: -200, closed_at: '2026-12-08T12:00:00.000Z' },
    { id: 'd4', user_id: 'user-prop-1', pair: 'EURUSD', outcome: 'LOSS', net_pnl: -200, closed_at: '2026-12-09T12:00:00.000Z' },
    { id: 'd5a', user_id: 'user-prop-1', pair: 'EURUSD', outcome: 'LOSS', net_pnl: -150, closed_at: '2026-12-10T12:00:00.000Z' }
  ];
  const supabase = createAdaptiveMockSupabase({
    prop_firm_settings: [settings],
    trade_learning: trades
  });

  // Day 6 fresh morning: $0 daily loss today, but cumulative DD = $950 (9.5% >= 7% safety pause)
  const day6Now = new Date('2026-12-11T09:00:00.000Z');
  const pausedAtSafetyCeiling = await authorizePropFirmTradeRisk({
    supabase,
    userId: 'user-prop-1',
    symbol: 'EURUSD',
    proposedTradeRisk: 45,
    runtimeOverride: { now: day6Now }
  });
  assert.equal(pausedAtSafetyCeiling.allowed, false);
  assert.equal(pausedAtSafetyCeiling.riskMode, 'PAUSED');
  assert.equal(pausedAtSafetyCeiling.blockCategory, 'OVERALL_DRAWDOWN_SAFETY_PAUSE');
  assert.equal(pausedAtSafetyCeiling.snapshot?.actualDailyLoss, 0);
  assert.equal(pausedAtSafetyCeiling.snapshot?.currentOverallDrawdown, 950);
  assert.equal(pausedAtSafetyCeiling.snapshot?.remainingOverallDrawdown, 50);
  assert.equal(pausedAtSafetyCeiling.snapshot?.drawdownSafetyPaused, true);
  assert.equal(pausedAtSafetyCeiling.permittedTradeRiskDollar, 0);
});

// ---------------------------------------------------------------------------
// 5. Daily rollover resets daily budget/loss window while preserving overall DD & HWM
// ---------------------------------------------------------------------------
test('5. Daily rollover resets daily loss and adaptive budget while preserving cumulative overall DD and trailing HWM', async () => {
  clearPropFirmAdaptiveRiskMemory();
  const settings = makePropSettings({ drawdown_type: 'TRAILING', drawdown_calculation_basis: 'BALANCE' });
  const trades = [
    { id: 't-win', user_id: 'user-prop-1', pair: 'EURUSD', outcome: 'WIN', net_pnl: 500, closed_at: '2026-12-08T10:00:00.000Z' }, // HWM = $10,500
    { id: 't-loss', user_id: 'user-prop-1', pair: 'EURUSD', outcome: 'LOSS', net_pnl: -100, closed_at: '2026-12-09T15:00:00.000Z' } // Bal = $10,400 -> DD $100
  ];
  const supabase = createAdaptiveMockSupabase({
    prop_firm_settings: [settings],
    trade_learning: trades
  });

  // Day 1 check (2026-12-09)
  const day1 = await getPropFirmRiskDashboardSnapshot({
    supabase,
    userId: 'user-prop-1',
    runtimeOverride: { now: new Date('2026-12-09T20:00:00.000Z') }
  });
  assert.equal(day1.success, true);
  assert.equal(day1.snapshot?.highWatermarkBalance, 10500);
  assert.equal(day1.snapshot?.actualDailyLoss, 100);
  assert.equal(day1.snapshot?.usedAdaptiveRiskBudget, 100);
  assert.equal(day1.snapshot?.currentOverallDrawdown, 100);

  // Day 2 check (2026-12-10 after 00:00 UTC reset)
  const day2 = await getPropFirmRiskDashboardSnapshot({
    supabase,
    userId: 'user-prop-1',
    runtimeOverride: { now: new Date('2026-12-10T02:00:00.000Z') }
  });
  assert.equal(day2.success, true);
  assert.equal(day2.snapshot?.usedAdaptiveRiskBudget, 0); // reset for new day
  assert.equal(day2.snapshot?.actualDailyLoss, 0); // reset for new day
  assert.equal(day2.snapshot?.highWatermarkBalance, 10500); // preserved across rollover
  assert.equal(day2.snapshot?.currentOverallDrawdown, 100); // preserved across rollover
});

// ---------------------------------------------------------------------------
// 6. Permanent overall drawdown breach lockout persists across daily rollover & restart
// ---------------------------------------------------------------------------
test('6. Permanent overall drawdown breach lock survives daily rollover and server restart', async () => {
  clearPropFirmAdaptiveRiskMemory();
  const settings = makePropSettings();
  const supabase = createAdaptiveMockSupabase({
    prop_firm_settings: [settings],
    trade_learning: [
      { id: 'breach-1', user_id: 'user-prop-1', pair: 'EURUSD', outcome: 'LOSS', net_pnl: -1020, closed_at: '2026-12-09T14:00:00.000Z' }
    ]
  });

  const closureRes = await recordPropFirmTradeClosure({
    supabase,
    userId: 'user-prop-1',
    watcherId: 'w-1',
    pair: 'EURUSD',
    outcome: 'LOSS',
    tradeId: 'breach-1',
    closedAt: '2026-12-09T14:00:00.000Z'
  });
  assert.equal(closureRes.permanentDrawdownLocked, true);
  assert.equal(supabase.db.prop_firm_account_risk_states[0]?.permanent_drawdown_locked, true);

  // Simulate server restart (wipe in-memory caches) AND advance to next trading day
  clearPropFirmAdaptiveRiskMemory();
  const nextDayRes = await authorizePropFirmTradeRisk({
    supabase,
    userId: 'user-prop-1',
    watcherId: 'w-1',
    symbol: 'EURUSD',
    proposedTradeRisk: 25,
    runtimeOverride: { now: new Date('2026-12-10T10:00:00.000Z') }
  });
  assert.equal(nextDayRes.allowed, false);
  assert.equal(nextDayRes.blockCategory, 'OVERALL_DRAWDOWN_BREACHED');
  assert.equal(nextDayRes.snapshot?.permanentDrawdownLocked, true);
  assert.equal(nextDayRes.riskMode, 'PAUSED');
});

// ---------------------------------------------------------------------------
// 7. STATIC vs TRAILING drawdown & fail-closed on unknown drawdown_type
// ---------------------------------------------------------------------------
test('7. Enforces STATIC vs TRAILING drawdown semantics accurately and fails closed on unknown drawdown_type', async () => {
  clearPropFirmAdaptiveRiskMemory();
  // Account made +$600 then lost -$500 (net +$100 above initial $10,000)
  const trades = [
    { id: 'w1', user_id: 'user-static', pair: 'EURUSD', outcome: 'WIN', net_pnl: 600, closed_at: '2026-12-08T10:00:00.000Z' },
    { id: 'l1', user_id: 'user-static', pair: 'EURUSD', outcome: 'LOSS', net_pnl: -500, closed_at: '2026-12-09T10:00:00.000Z' }
  ];

  // STATIC: equity/balance is $10,100 >= initial $10,000 -> overall DD is $0
  const staticSupabase = createAdaptiveMockSupabase({
    prop_firm_settings: [makePropSettings({ user_id: 'user-static', drawdown_type: 'STATIC', drawdown_calculation_basis: 'BALANCE' })],
    trade_learning: trades
  });
  const staticSnap = await getPropFirmRiskDashboardSnapshot({
    supabase: staticSupabase,
    userId: 'user-static',
    runtimeOverride: { now: new Date('2026-12-10T10:00:00.000Z') }
  });
  assert.equal(staticSnap.snapshot?.currentOverallDrawdown, 0);
  assert.equal(staticSnap.snapshot?.remainingOverallDrawdown, 1000);

  // TRAILING: HWM was $10,600 -> current $10,100 -> trailing DD is $500!
  clearPropFirmAdaptiveRiskMemory();
  const trailingTrades = trades.map((t) => ({ ...t, user_id: 'user-trailing' }));
  const trailingSupabase = createAdaptiveMockSupabase({
    prop_firm_settings: [makePropSettings({ user_id: 'user-trailing', drawdown_type: 'TRAILING', drawdown_calculation_basis: 'BALANCE' })],
    trade_learning: trailingTrades
  });
  const trailingSnap = await getPropFirmRiskDashboardSnapshot({
    supabase: trailingSupabase,
    userId: 'user-trailing',
    runtimeOverride: { now: new Date('2026-12-10T10:00:00.000Z') }
  });
  assert.equal(trailingSnap.snapshot?.highWatermarkBalance, 10600);
  assert.equal(trailingSnap.snapshot?.currentOverallDrawdown, 500);
  assert.equal(trailingSnap.snapshot?.remainingOverallDrawdown, 500);

  // Unknown drawdown_type -> fail closed
  const badSupabase = createAdaptiveMockSupabase({
    prop_firm_settings: [makePropSettings({ user_id: 'user-bad-dd', drawdown_type: 'UNKNOWN_MODE' as any })]
  });
  const badRes = await authorizePropFirmTradeRisk({
    supabase: badSupabase,
    userId: 'user-bad-dd',
    symbol: 'EURUSD',
    proposedTradeRisk: 50
  });
  assert.equal(badRes.allowed, false);
  assert.equal(badRes.reasonCode, 'INVALID_DRAWDOWN_TYPE');
});

// ---------------------------------------------------------------------------
// 8. Multi-watcher concurrent account-level coordination & slot release
// ---------------------------------------------------------------------------
test('8. Serializes concurrent multi-watcher reservations on same account so combined risk cannot exceed adaptive budget', async () => {
  clearPropFirmAdaptiveRiskMemory();
  const settings = makePropSettings(); // $100 normal daily adaptive budget
  const supabase = createAdaptiveMockSupabase({ prop_firm_settings: [settings] });
  const now = new Date('2026-12-10T12:00:00.000Z');

  // Fire two concurrent trade authorizations from different watchers on the SAME account ($75 + $75 = $150 > $100)
  const [resA, resB] = await Promise.all([
    authorizePropFirmTradeRisk({
      supabase,
      userId: 'user-prop-1',
      watcherId: 'watcher-eurusd',
      symbol: 'EURUSD',
      proposedTradeRisk: 75,
      reserveSlot: true,
      runtimeOverride: { now }
    }),
    authorizePropFirmTradeRisk({
      supabase,
      userId: 'user-prop-1',
      watcherId: 'watcher-gbpusd',
      symbol: 'GBPUSD',
      proposedTradeRisk: 75,
      reserveSlot: true,
      runtimeOverride: { now }
    })
  ]);

  const outcomes = [resA, resB];
  const allowedCount = outcomes.filter((r) => r.allowed).length;
  const blockedCount = outcomes.filter((r) => !r.allowed).length;
  assert.equal(allowedCount, 1);
  assert.equal(blockedCount, 1);

  const winner = outcomes.find((r) => r.allowed)!;
  const loser = outcomes.find((r) => !r.allowed)!;
  assert.ok(winner.reservationToken);
  assert.equal(loser.snapshot?.reservedRiskAmount, 75);
  assert.equal(loser.snapshot?.remainingAdaptiveBudget, 25);

  // Releasing the reserved slot frees the $75 budget immediately
  await releasePropFirmRiskSlot({
    supabase,
    userId: 'user-prop-1',
    reservationToken: winner.reservationToken
  });

  const afterRelease = await authorizePropFirmTradeRisk({
    supabase,
    userId: 'user-prop-1',
    watcherId: 'watcher-gbpusd',
    symbol: 'GBPUSD',
    proposedTradeRisk: 75,
    reserveSlot: false,
    runtimeOverride: { now }
  });
  assert.equal(afterRelease.allowed, true);
});

// ---------------------------------------------------------------------------
// 9. Consecutive-loss circuit breaker pause, win reset, & fresh-setup resume
// ---------------------------------------------------------------------------
test('9. Pauses watcher after consecutive losses, rejects blind scan, resets on win, and requires fresh setup + reassessment to resume', async () => {
  clearPropFirmAdaptiveRiskMemory();
  const settings = makePropSettings({ consecutive_loss_pause_threshold: 2 });
  const now = new Date('2026-12-10T14:00:00.000Z');
  const supabase = createAdaptiveMockSupabase({ prop_firm_settings: [settings] });

  // Loss 1 -> not paused yet
  const c1 = await recordPropFirmTradeClosure({
    supabase,
    userId: 'user-prop-1',
    watcherId: 'w-eur',
    pair: 'EURUSD',
    outcome: 'LOSS',
    tradeId: 'tr-1',
    closedAt: '2026-12-10T10:00:00.000Z'
  });
  assert.equal(c1.circuitPaused, false);
  assert.equal(c1.consecutiveLosses, 1);

  // Loss 2 -> circuit breaker pauses watcher!
  const c2 = await recordPropFirmTradeClosure({
    supabase,
    userId: 'user-prop-1',
    watcherId: 'w-eur',
    pair: 'EURUSD',
    outcome: 'LOSS',
    tradeId: 'tr-2',
    closedAt: '2026-12-10T11:00:00.000Z'
  });
  assert.equal(c2.circuitPaused, true);
  assert.equal(c2.consecutiveLosses, 2);

  // Blind scan (no hasFreshValidSetup) -> stays PAUSED
  const blindScan = await authorizePropFirmTradeRisk({
    supabase,
    userId: 'user-prop-1',
    watcherId: 'w-eur',
    symbol: 'EURUSD',
    proposedTradeRisk: 25,
    marketQuality: { hasFreshValidSetup: false, qualityScore: 80, spreadOk: true, newsClear: true },
    runtimeOverride: { now }
  });
  assert.equal(blindScan.allowed, false);
  assert.equal(blindScan.blockCategory, 'CONSECUTIVE_LOSS_CIRCUIT_PAUSED');

  // Fresh valid setup + healthy risk reassessment -> resumes cautiously (max $50)
  const freshResume = await authorizePropFirmTradeRisk({
    supabase,
    userId: 'user-prop-1',
    watcherId: 'w-eur',
    symbol: 'EURUSD',
    proposedTradeRisk: 35,
    marketQuality: { hasFreshValidSetup: true, qualityScore: 86, htfAligned: true, spreadOk: true, newsClear: true },
    runtimeOverride: { now }
  });
  assert.equal(freshResume.allowed, true);
  assert.equal(freshResume.riskMode, 'CAUTIOUS');

  // Winning trade resets consecutive loss streak to 0
  const winRes = await recordPropFirmTradeClosure({
    supabase,
    userId: 'user-prop-1',
    watcherId: 'w-eur',
    pair: 'EURUSD',
    outcome: 'WIN',
    tradeId: 'tr-3',
    closedAt: '2026-12-10T14:30:00.000Z'
  });
  assert.equal(winRes.circuitPaused, false);
  assert.equal(winRes.consecutiveLosses, 0);
});

// ---------------------------------------------------------------------------
// 10. Open positions + floating loss + realized loss exposure WITHOUT double-counting
// ---------------------------------------------------------------------------
test('10. Computes open SL exposure, floating loss, and realized loss WITHOUT double-counting on EQUITY and BALANCE bases', () => {
  // Realized loss today = -$100; 1 open trade currently floating at -$40 whose planned SL loss is $100.
  // Worst-case additional loss from current floating (-$40) to SL (-$100) is $60 — total exposure MUST be $200, NOT $240!
  const eqCalc = computePropFirmOpenExposureWithoutDoubleCounting({
    initialAccountSize: 10000,
    cumulativeRealizedPnl: -100,
    dailyRealizedPnl: -100,
    liveFloatingPnl: -40,
    openPlannedSlRisk: 100,
    drawdownType: 'STATIC',
    drawdownBasis: 'EQUITY',
    dailyLossBasis: 'EQUITY',
    highWatermarkBalance: 10000,
    highWatermarkEquity: 10000
  });
  assert.equal(eqCalc.currentOverallDrawdown, 140); // $100 realized + $40 floating
  assert.equal(eqCalc.additionalOverallOpenExposure, 60); // remaining distance to $100 SL
  assert.equal(eqCalc.worstCaseOverallDrawdown, 200); // exact $100 realized + $100 SL (zero double-counting!)
  assert.equal(eqCalc.actualDailyLoss, 140);
  assert.equal(eqCalc.worstCaseDailyLoss, 200);

  // BALANCE basis: realized -$100, open SL $100, floating -$40 -> worstCaseOverallDrawdown = $200
  const balCalc = computePropFirmOpenExposureWithoutDoubleCounting({
    initialAccountSize: 10000,
    cumulativeRealizedPnl: -100,
    dailyRealizedPnl: -100,
    liveFloatingPnl: -40,
    openPlannedSlRisk: 100,
    drawdownType: 'STATIC',
    drawdownBasis: 'BALANCE',
    dailyLossBasis: 'BALANCE',
    highWatermarkBalance: 10000,
    highWatermarkEquity: 10000
  });
  assert.equal(balCalc.currentOverallDrawdown, 100);
  assert.equal(balCalc.worstCaseOverallDrawdown, 200);
});

// ---------------------------------------------------------------------------
// 11. Fail-closed on stale/missing equity quotes, missing prop_firm_settings, DB errors; never falls back to Personal
// ---------------------------------------------------------------------------
test('11. Fails closed on missing/stale quotes, missing prop_firm_settings, and DB errors without Personal fallback', async () => {
  clearPropFirmAdaptiveRiskMemory();
  const now = new Date('2026-12-10T15:00:00.000Z');

  // Stale quote (> 120s old)
  const supabase = createAdaptiveMockSupabase({ prop_firm_settings: [makePropSettings()] });
  const staleRes = await authorizePropFirmTradeRisk({
    supabase,
    userId: 'user-prop-1',
    symbol: 'EURUSD',
    proposedTradeRisk: 50,
    quoteTimestampMs: now.getTime() - 300_000,
    maxQuoteAgeMs: 120_000,
    runtimeOverride: { now }
  });
  assert.equal(staleRes.allowed, false);
  assert.equal(staleRes.reasonCode, 'PROP_FIRM_STALE_QUOTE_UNAVAILABLE');

  // Explicit equityUnavailable
  const eqUnavailRes = await authorizePropFirmTradeRisk({
    supabase,
    userId: 'user-prop-1',
    symbol: 'EURUSD',
    proposedTradeRisk: 50,
    equityUnavailable: true,
    runtimeOverride: { now }
  });
  assert.equal(eqUnavailRes.allowed, false);
  assert.equal(eqUnavailRes.reasonCode, 'PROP_FIRM_EQUITY_DATA_UNAVAILABLE');

  // Missing prop_firm_settings -> never falls back to Personal settings
  const emptyPropDb = createAdaptiveMockSupabase({
    trading_preferences: [{ user_id: 'user-missing', account_type: 'prop', capital: '$10,000', preferred_risk: '1%' }]
  });
  const cfg = await resolveAuthoritativeAccountConfig({ userId: 'user-missing', supabase: emptyPropDb });
  assert.equal(cfg.accountType, 'prop');
  assert.equal(cfg.valid, false);
  assert.equal(cfg.errorCode, 'PROP_FIRM_SETTINGS_UNAVAILABLE');

  const gateBlocked = await evaluateWatcherPropFirmGate({
    supabase: emptyPropDb,
    userId: 'user-missing',
    symbol: 'EURUSD',
    rawAccountType: 'prop',
    proposedTradeRisk: 50,
    enforceAdaptiveRisk: true
  });
  assert.equal(gateBlocked.passed, false);
  assert.equal(gateBlocked.blockCategory, 'INVALID_ACCOUNT_CONFIG');

  // DB error on trade_learning -> fail closed
  const failTradeDb = createAdaptiveMockSupabase({
    prop_firm_settings: [makePropSettings()],
    failTables: new Set(['trade_learning'])
  });
  const dbErrGate = await evaluateWatcherPropFirmGate({
    supabase: failTradeDb,
    userId: 'user-prop-1',
    symbol: 'EURUSD',
    rawAccountType: 'prop',
    proposedTradeRisk: 50,
    enforceAdaptiveRisk: true
  });
  assert.equal(dbErrGate.passed, false);
  assert.equal(dbErrGate.blockCategory, 'PROP_FIRM_DATA_UNAVAILABLE');
});

// ---------------------------------------------------------------------------
// 12. Position sizing downscaling + min-lot / fixed-lot rejection when exceeding permitted risk
// ---------------------------------------------------------------------------
test('12. Enforces 7% safety pause at 9.7% DD and downscales AUTO_RISK after authorized recovery into SURVIVAL mode', async () => {
  clearPropFirmAdaptiveRiskMemory();
  // User has $970 cumulative loss -> 9.7% DD (paused at 7% safety ceiling, $30 before 10% firm cap)
  const settings = makePropSettings({ account_size: 10000, maximum_drawdown: 10 });
  const now = new Date('2026-12-10T10:00:00.000Z');
  const supabase = createAdaptiveMockSupabase({
    prop_firm_settings: [settings],
    trade_learning: [
      { id: 'prev-1', user_id: 'user-prop-1', pair: 'EURUSD', outcome: 'LOSS', net_pnl: -970, closed_at: '2026-11-20T12:00:00.000Z' }
    ]
  });

  // Before recovery authorization, account is paused at 7% safety ceiling
  const pausedAuth = await authorizePropFirmTradeRisk({
    supabase,
    userId: 'user-prop-1',
    symbol: 'EURUSD',
    proposedTradeRisk: 0,
    runtimeOverride: { now }
  });
  assert.equal(pausedAuth.allowed, false);
  assert.equal(pausedAuth.blockCategory, 'OVERALL_DRAWDOWN_SAFETY_PAUSE');
  assert.equal(pausedAuth.permittedTradeRiskDollar, 0);

  // Explicit recovery authorization unlocks SURVIVAL mode (0.25% = $25)
  const recovery = await authorizePropFirmAccountRecovery({
    supabase,
    userId: 'user-prop-1',
    authorizedBy: 'operator-1',
    note: 'Reviewed drawdown and resuming in survival mode',
    confirmAcknowledged: true,
    runtimeOverride: { now }
  });
  assert.equal(recovery.allowed, true);
  assert.equal(recovery.snapshot?.currentRiskMode, 'SURVIVAL');

  const auth = await authorizePropFirmTradeRisk({
    supabase,
    userId: 'user-prop-1',
    symbol: 'EURUSD',
    proposedTradeRisk: 0,
    runtimeOverride: { now }
  });
  assert.equal(auth.allowed, true);
  assert.equal(auth.riskMode, 'SURVIVAL');
  assert.equal(auth.permittedTradeRiskDollar, 25);
  assert.equal(auth.permittedRiskPct, 0.25);

  // Downscaled position size for EURUSD with 30 pip SL ($10/pip per standard lot -> 0.08 lot <= $25 risk)
  const sized = calculatePositionSize('EURUSD', 1.1000, 1.0970, 10000, auth.permittedRiskPct, 'AUTO_RISK');
  assert.ok(sized.expectedLoss <= 25.01);

  // Fixed lot 0.50 ($150 planned risk) is rejected cleanly
  const fixedReject = await authorizePropFirmTradeRisk({
    supabase,
    userId: 'user-prop-1',
    symbol: 'EURUSD',
    proposedTradeRisk: 150,
    runtimeOverride: { now }
  });
  assert.equal(fixedReject.allowed, false);
  assert.equal(fixedReject.blockCategory, 'ADAPTIVE_DAILY_BUDGET_LIMIT');
});

// ---------------------------------------------------------------------------
// 13. Multi-user Prop Firm & Personal isolation
// ---------------------------------------------------------------------------
test('13. Isolates Prop Firm lockouts, budgets, and Personal accounts strictly per user_id', async () => {
  clearPropFirmAdaptiveRiskMemory();
  const settingsA = makePropSettings({ user_id: 'user-A', firm_name: 'FirmA' });
  const settingsB = makePropSettings({ user_id: 'user-B', firm_name: 'FirmB' });
  const supabase = createAdaptiveMockSupabase({
    prop_firm_settings: [settingsA, settingsB],
    trade_learning: [
      { id: 'a-loss', user_id: 'user-A', pair: 'EURUSD', outcome: 'LOSS', net_pnl: -1100, closed_at: '2026-12-10T08:00:00.000Z' }
    ]
  });
  const now = new Date('2026-12-10T12:00:00.000Z');

  // User A is permanently locked
  const resA = await authorizePropFirmTradeRisk({
    supabase,
    userId: 'user-A',
    symbol: 'EURUSD',
    proposedTradeRisk: 50,
    runtimeOverride: { now }
  });
  assert.equal(resA.allowed, false);
  assert.equal(resA.blockCategory, 'OVERALL_DRAWDOWN_BREACHED');

  // User B is untouched
  const resB = await authorizePropFirmTradeRisk({
    supabase,
    userId: 'user-B',
    symbol: 'EURUSD',
    proposedTradeRisk: 50,
    runtimeOverride: { now }
  });
  assert.equal(resB.allowed, true);
  assert.equal(resB.snapshot?.firmName, 'FirmB');
  assert.equal(resB.snapshot?.currentOverallDrawdown, 0);

  // User C Personal bypasses Prop Firm rules cleanly
  const resPersonal = await authorizePropFirmTradeRisk({
    supabase,
    userId: 'user-C',
    rawAccountType: 'personal',
    symbol: 'EURUSD',
    proposedTradeRisk: 50
  });
  assert.equal(resPersonal.allowed, true);
  assert.equal(resPersonal.evaluated, false);
});

// ---------------------------------------------------------------------------
// 14. Preservation of Spread Gate, News Gate, Quality Gate (75%), ordering & valid chart zones
// ---------------------------------------------------------------------------
test('14. Preserves High Spread, News, Quality Gate (75%), cron/scan gate ordering, and valid chart zones', async () => {
  // Spread Gate blocks high spread before anything else
  const spreadRes = await evaluateHighSpreadGate({
    userId: 'user-prop-1',
    watcherId: 'w-spread',
    symbol: 'EURUSD',
    prefsRecord: {
      account_type: 'prop|SPREAD_ENABLED:true|SPREAD_MAX:2.0',
      high_spread_protection_enabled: true,
      max_spread_pips: 2.0,
      symbol_spread_limits: {}
    },
    nowMs: Date.now(),
    quoteFetcher: async () => ({
      available: true,
      symbol: 'EURUSD',
      bid: 1.1000,
      ask: 1.1005, // 5.0 pips > 2.0 max
      mid: 1.10025,
      quoteTimestampMs: Date.now(),
      quoteTimestamp: new Date().toISOString(),
      source: 'mock'
    }) as any
  });
  assert.equal(spreadRes.allowed, false);
  assert.equal(spreadRes.status, 'BLOCKED_HIGH_SPREAD');

  // News Gate blocks during restricted window
  const newsSupabase = createAdaptiveMockSupabase({
    economic_events: [
      { id: 'ev-1', currency: 'USD', impact: 'HIGH', event_name: 'CPI', scheduled_at: '2026-12-10T13:30:00.000Z' }
    ]
  });
  const newsRes = await evaluateEconomicNewsGate({
    accountType: 'prop',
    symbol: 'EURUSD',
    newsRestrictionEnabled: true,
    bufferBeforeMinutes: 10,
    bufferAfterMinutes: 10,
    supabase: newsSupabase,
    nowOverride: new Date('2026-12-10T13:28:00.000Z'),
    suppressLogs: true
  });
  assert.equal(newsRes.allowed, false);
  assert.equal(newsRes.status, 'BLOCKED');

  // Quality Gate enforces >= 75 score threshold
  const qFail = evaluateQualityGate({
    ruleScore: 55,
    marketStructure: { htfTrend: 'NEUTRAL' },
    mandatoryRulesPassed: true,
    direction: 'BUY',
    slValid: true,
    tpValid: true,
    rrValid: true,
    minQualityThreshold: 75
  });
  assert.equal(qFail.passed, false);
  assert.equal(qFail.minRequired, 75);

  // Verify cron & scan enforce Spread Gate before Prop Firm Gate and wire recordPropFirmTradeClosure
  const root = process.cwd();
  const cronSrc = fs.readFileSync(path.join(root, 'api/cron/market-watcher.ts'), 'utf8');
  const scanSrc = fs.readFileSync(path.join(root, 'src/lib/watcher-handlers/scan.ts'), 'utf8');
  assert.ok(cronSrc.indexOf('evaluateHighSpreadGate({') < cronSrc.indexOf('evaluateWatcherPropFirmGate({'));
  assert.ok(scanSrc.indexOf('evaluateHighSpreadGate({') < scanSrc.indexOf('evaluateWatcherPropFirmGate({'));
  assert.ok(cronSrc.includes('recordPropFirmTradeClosure('));
  assert.ok(scanSrc.includes('recordPropFirmTradeClosure('));
  // Valid zones remain persisted on watcher when risk block prevents entry
  assert.ok(cronSrc.includes('zone_data: currentZone'));
  assert.ok(cronSrc.includes('zonePreserved: Boolean(currentZone)'));
});

// ---------------------------------------------------------------------------
// 15. Dashboard snapshot & GET /api/watcher/prop-firm-risk endpoint + UI labels
// ---------------------------------------------------------------------------
test('15. Returns accurate 9-metric Prop Firm risk dashboard snapshot via /api/watcher/prop-firm-risk and renders all metrics in StrategyTab UI', async () => {
  clearPropFirmAdaptiveRiskMemory();
  const settings = makePropSettings({ account_size: 10000, daily_loss_limit: 5, maximum_drawdown: 10 });
  const supabase = createAdaptiveMockSupabase(
    {
      prop_firm_settings: [settings],
      trading_preferences: [{ user_id: 'user-prop-1', account_type: 'prop' }],
      trade_learning: [
        { id: 't1', user_id: 'user-prop-1', pair: 'EURUSD', outcome: 'LOSS', net_pnl: -120, closed_at: '2026-12-08T10:00:00.000Z' }
      ]
    },
    { 'tok-user-1': 'user-prop-1' }
  );

  // Also check snapshot directly
  const dash = await getPropFirmRiskDashboardSnapshot({
    supabase,
    userId: 'user-prop-1',
    runtimeOverride: { now: new Date('2026-12-10T10:00:00.000Z') }
  });
  assert.equal(dash.success, true);
  const s = dash.snapshot!;
  assert.equal(s.maximumDailyLoss, 500);
  assert.equal(s.actualDailyLoss, 0);
  assert.equal(s.remainingDailyAllowance, 500);
  assert.equal(s.adaptiveDailyRiskBudget, 50); // CAUTIOUS (0.5%) due to prior losing day ($120 < 20% overall DD)
  assert.equal(s.usedAdaptiveRiskBudget, 0);
  assert.equal(s.maximumOverallDrawdown, 1000);
  assert.equal(s.currentOverallDrawdown, 120);
  assert.equal(s.remainingOverallDrawdown, 880);
  assert.equal(s.currentRiskMode, 'CAUTIOUS');
  assert.ok(s.riskModeReason.length > 10);

  // Unauthorized /api/watcher/prop-firm-risk request -> 401
  const reqUnauth: any = { method: 'GET', url: '/api/watcher/prop-firm-risk', headers: {} };
  const resUnauth = createMockRes();
  await watcherHandler(reqUnauth, resUnauth);
  assert.equal(resUnauth.statusCode, 401);

  // Verify StrategyTab UI contains all 9 required display labels + adaptive configuration controls
  const strategyTabSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/StrategyTab.tsx'), 'utf8');
  for (const requiredLabel of [
    'Maximum daily loss',
    'Actual daily loss',
    'Remaining daily allowance',
    'Adaptive AI daily risk budget',
    'Used adaptive risk budget',
    'Maximum overall drawdown',
    'Current overall drawdown',
    'Remaining overall drawdown',
    'Current risk mode:',
    'Normal Daily Budget (%)',
    'Strong Setup Budget (%)',
    'Cautious Budget (%)',
    'Loss Pause Threshold'
  ]) {
    assert.ok(strategyTabSrc.includes(requiredLabel), `StrategyTab.tsx missing UI label: ${requiredLabel}`);
  }
});
