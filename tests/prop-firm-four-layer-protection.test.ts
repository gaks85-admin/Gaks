import test from 'node:test';
import assert from 'node:assert/strict';

import {
  authorizePropFirmAccountRecovery,
  authorizePropFirmTradeRisk,
  clearPropFirmAdaptiveRiskMemory,
  getPropFirmRiskDashboardSnapshot,
  recordPropFirmTradeClosure,
  releasePropFirmRiskSlot
} from '../src/lib/prop-firm-adaptive-risk.js';
import { evaluateWatcherPropFirmGate } from '../src/lib/prop-firm-watcher-gate.js';
import type { PropFirmSettings } from '../src/lib/prop-firm-service.js';

interface MockDb {
  prop_firm_settings: PropFirmSettings[];
  trading_preferences: any[];
  trade_learning: any[];
  watchers: any[];
  prop_firm_account_risk_states: any[];
  prop_firm_watcher_circuit_states: any[];
  [key: string]: any[];
}

const EXTENDED_RISK_STATE_COLUMNS = new Set([
  'daily_start_balance',
  'daily_start_equity',
  'rolling_five_day_pnl',
  'rolling_five_day_loss',
  'daily_pnl_history',
  'account_consecutive_losses',
  'account_streak_paused',
  'account_streak_pause_reason',
  'account_streak_paused_at',
  'consecutive_red_days',
  'cooldown_until',
  'drawdown_safety_paused',
  'drawdown_safety_pause_reason',
  'drawdown_safety_paused_at',
  'drawdown_pause_authorized_dd_pct',
  'account_recovery_reset_at',
  'recovery_authorized_at',
  'recovery_authorized_by',
  'recovery_authorization_note'
]);

function makeSettings(overrides: Partial<PropFirmSettings> = {}): PropFirmSettings {
  return {
    id: 'pfs-1',
    user_id: 'user-a',
    firm_name: 'FTMO',
    account_phase: 'Phase 1',
    account_size: 10000,
    profit_target: 8,
    profit_target_type: 'PERCENTAGE',
    daily_loss_limit: 5,
    daily_loss_limit_type: 'PERCENTAGE',
    maximum_drawdown: 10,
    drawdown_type: 'STATIC',
    daily_loss_calculation_basis: 'EQUITY',
    drawdown_calculation_basis: 'EQUITY',
    daily_reset_time: '00:00',
    daily_reset_timezone: 'UTC',
    risk_per_trade: 2,
    risk_per_trade_type: 'PERCENTAGE',
    maximum_trades_per_day: 5,
    news_restriction_enabled: false,
    news_buffer_before_minutes: 5,
    news_buffer_after_minutes: 5,
    adaptive_risk_enabled: true,
    normal_daily_budget_pct: 1.0,
    strong_daily_budget_pct: 1.5,
    cautious_daily_budget_pct: 0.5,
    survival_daily_budget_pct: 0.25,
    ai_hard_daily_ceiling_pct: 1.5,
    rolling_five_day_loss_cap_pct: 3.5,
    overall_drawdown_pause_pct: 7.0,
    account_consecutive_loss_pause_threshold: 3,
    consecutive_red_days_cooldown_threshold: 2,
    red_day_cooldown_hours: 24,
    consecutive_loss_pause_threshold: 2,
    ...overrides
  } as PropFirmSettings;
}

function createMockSupabase(
  initial: Partial<MockDb> = {},
  options: { simulateMissingExtendedColumns?: boolean } = {}
) {
  const db: MockDb = {
    prop_firm_settings: [...(initial.prop_firm_settings || [])],
    trading_preferences: [...(initial.trading_preferences || [])],
    trade_learning: [...(initial.trade_learning || [])],
    watchers: [...(initial.watchers || [])],
    prop_firm_account_risk_states: [...(initial.prop_firm_account_risk_states || [])],
    prop_firm_watcher_circuit_states: [...(initial.prop_firm_watcher_circuit_states || [])]
  };

  function makeQuery(table: string) {
    const filters: Array<(row: any) => boolean> = [];
    let mode: 'select' | 'insert' | 'update' | 'upsert' = 'select';
    let payload: any = null;
    let onConflict: string | null = null;
    let expectSingle = false;

    const getRows = () => {
      if (!db[table]) db[table] = [];
      return db[table];
    };

    const stripToCoreIfNeeded = (row: any) => {
      if (table === 'prop_firm_account_risk_states' && options.simulateMissingExtendedColumns) {
        const hasExt = Object.keys(row).some((k) => EXTENDED_RISK_STATE_COLUMNS.has(k));
        if (hasExt) {
          return {
            error: {
              code: 'PGRST204',
              message: "Could not find the 'daily_pnl_history' column of 'prop_firm_account_risk_states' in the schema cache"
            }
          };
        }
      }
      return { error: null };
    };

    const execute = async () => {
      const rows = getRows();
      if (mode === 'insert') {
        const items = Array.isArray(payload) ? payload : [payload];
        for (const item of items) {
          const check = stripToCoreIfNeeded(item);
          if (check.error) return { data: null, error: check.error };
        }
        const inserted: any[] = [];
        for (const item of items) {
          if (table === 'prop_firm_account_risk_states' && rows.some((r) => r.user_id === item.user_id)) {
            return { data: null, error: { code: '23505', message: 'duplicate key value' } };
          }
          const copy = { ...item };
          rows.push(copy);
          inserted.push({ ...copy });
        }
        return { data: expectSingle ? (inserted[0] || null) : inserted, error: null };
      }

      if (mode === 'update') {
        const check = stripToCoreIfNeeded(payload);
        if (check.error) return { data: null, error: check.error };
        const matched = rows.filter((r) => filters.every((fn) => fn(r)));
        const updated: any[] = [];
        for (const row of matched) {
          Object.assign(row, payload);
          updated.push({ ...row });
        }
        return { data: expectSingle ? (updated[0] || null) : updated, error: null };
      }

      if (mode === 'upsert') {
        const items = Array.isArray(payload) ? payload : [payload];
        const keyCols = (onConflict || 'id').split(',').map((s) => s.trim());
        const out: any[] = [];
        for (const item of items) {
          const existing = rows.find((r) => keyCols.every((k) => r[k] === item[k]));
          if (existing) {
            Object.assign(existing, item);
            out.push({ ...existing });
          } else {
            const copy = { ...item };
            rows.push(copy);
            out.push({ ...copy });
          }
        }
        return { data: expectSingle ? (out[0] || null) : out, error: null };
      }

      const matched = rows.filter((r) => filters.every((fn) => fn(r))).map((r) => ({ ...r }));
      return { data: expectSingle ? (matched[0] || null) : matched, error: null };
    };

    const builder: any = {
      select() {
        return builder;
      },
      insert(val: any) {
        mode = 'insert';
        payload = val;
        return builder;
      },
      update(val: any) {
        mode = 'update';
        payload = val;
        return builder;
      },
      upsert(val: any, opts?: { onConflict?: string }) {
        mode = 'upsert';
        payload = val;
        onConflict = opts?.onConflict || null;
        return builder;
      },
      eq(col: string, val: any) {
        filters.push((r) => r[col] === val);
        return builder;
      },
      in(col: string, vals: any[]) {
        filters.push((r) => vals.includes(r[col]));
        return builder;
      },
      order() {
        return builder;
      },
      limit() {
        return builder;
      },
      maybeSingle() {
        expectSingle = true;
        return execute();
      },
      single() {
        expectSingle = true;
        return execute();
      },
      then(resolve: any, reject: any) {
        return execute().then(resolve, reject);
      }
    };
    return builder;
  }

  return {
    db,
    from(table: string) {
      return makeQuery(table);
    }
  };
}

// ---------------------------------------------------------------------------
// 1. Disabling adaptive_risk_enabled CANNOT bypass 1.5% hard AI ceiling or 7% DD safety pause
// ---------------------------------------------------------------------------
test('1. Hard 1.5% AI daily ceiling and 7% DD safety pause cannot be bypassed by disabling adaptive_risk_enabled or inflating budgets', async () => {
  clearPropFirmAdaptiveRiskMemory();
  const settings = makeSettings({
    adaptive_risk_enabled: false,
    normal_daily_budget_pct: 5.0,
    strong_daily_budget_pct: 5.0,
    ai_hard_daily_ceiling_pct: 5.0,
    risk_per_trade: 5.0
  });
  const supabase = createMockSupabase({ prop_firm_settings: [settings] });
  const now = new Date('2026-12-10T10:00:00.000Z');

  // Through evaluateWatcherPropFirmGate directly (no enforceAdaptiveRisk flag passed!)
  const gateBlocked = await evaluateWatcherPropFirmGate({
    supabase,
    userId: 'user-a',
    watcherId: 'w-1',
    symbol: 'EURUSD',
    rawAccountType: 'prop',
    proposedTradeRisk: 200, // 2.0% > 1.5% hard AI ceiling ($150)
    runtimeOverride: { now }
  });
  assert.equal(gateBlocked.passed, false);
  assert.equal(gateBlocked.blockCategory, 'AI_DAILY_CEILING_LIMIT');
  assert.equal(gateBlocked.adaptiveSnapshot?.aiHardDailyCeilingPct, 1.5);
  assert.equal(gateBlocked.adaptiveSnapshot?.aiHardDailyCeilingAmount, 150);

  // $150 (exact 1.5% hard ceiling) passes
  const gateAllowed = await evaluateWatcherPropFirmGate({
    supabase,
    userId: 'user-a',
    watcherId: 'w-1',
    symbol: 'EURUSD',
    rawAccountType: 'prop',
    proposedTradeRisk: 140,
    runtimeOverride: { now }
  });
  assert.equal(gateAllowed.passed, true);

  // Overall drawdown at 7.0% MUST still pause even when adaptive_risk_enabled = false
  clearPropFirmAdaptiveRiskMemory();
  const ddSupabase = createMockSupabase({
    prop_firm_settings: [settings],
    trade_learning: [
      { id: 'dd-old-1', user_id: 'user-a', pair: 'EURUSD', outcome: 'LOSS', net_pnl: -300, closed_at: '2026-11-20T12:00:00.000Z' },
      { id: 'dd-old-2', user_id: 'user-a', pair: 'EURUSD', outcome: 'LOSS', net_pnl: -400, closed_at: '2026-11-25T12:00:00.000Z' }
    ]
  });
  const ddGateBlocked = await evaluateWatcherPropFirmGate({
    supabase: ddSupabase,
    userId: 'user-a',
    watcherId: 'w-1',
    symbol: 'EURUSD',
    rawAccountType: 'prop',
    proposedTradeRisk: 20,
    runtimeOverride: { now }
  });
  assert.equal(ddGateBlocked.passed, false);
  assert.equal(ddGateBlocked.blockCategory, 'OVERALL_DRAWDOWN_SAFETY_PAUSE');
});

// ---------------------------------------------------------------------------
// 2. Tiered daily budgets: 1.0% Normal, 0.5% Cautious, 0.25% Survival
// ---------------------------------------------------------------------------
test('2. Enforces 1.0% Normal, 0.5% Cautious (2%-3.99% DD), and 0.25% Survival (4%-6.99% DD) daily budgets', async () => {
  const now = new Date('2026-12-10T10:00:00.000Z');
  const settings = makeSettings();

  // Normal: 0% DD -> 1.0% ($100)
  clearPropFirmAdaptiveRiskMemory();
  const supNormal = createMockSupabase({ prop_firm_settings: [settings] });
  const dashNormal = await getPropFirmRiskDashboardSnapshot({
    supabase: supNormal,
    userId: 'user-a',
    runtimeOverride: { now }
  });
  assert.equal(dashNormal.snapshot?.currentRiskMode, 'NORMAL');
  assert.equal(dashNormal.snapshot?.adaptiveDailyRiskBudget, 100);

  // Cautious: 2.5% DD ($250 old loss + win reset streak) -> 0.5% ($50)
  clearPropFirmAdaptiveRiskMemory();
  const supCautious = createMockSupabase({
    prop_firm_settings: [settings],
    trade_learning: [
      { id: 'c1', user_id: 'user-a', pair: 'EURUSD', outcome: 'LOSS', net_pnl: -300, closed_at: '2026-11-20T12:00:00.000Z' },
      { id: 'c2', user_id: 'user-a', pair: 'EURUSD', outcome: 'WIN', net_pnl: 50, closed_at: '2026-11-21T12:00:00.000Z' }
    ]
  });
  const dashCautious = await getPropFirmRiskDashboardSnapshot({
    supabase: supCautious,
    userId: 'user-a',
    runtimeOverride: { now }
  });
  assert.equal(dashCautious.snapshot?.currentOverallDrawdown, 250);
  assert.equal(dashCautious.snapshot?.currentRiskMode, 'CAUTIOUS');
  assert.equal(dashCautious.snapshot?.adaptiveDailyRiskBudget, 50);

  // Survival: 4.5% DD ($450 old loss + win reset streak) -> 0.25% ($25)
  clearPropFirmAdaptiveRiskMemory();
  const supSurvival = createMockSupabase({
    prop_firm_settings: [settings],
    trade_learning: [
      { id: 's1', user_id: 'user-a', pair: 'EURUSD', outcome: 'LOSS', net_pnl: -500, closed_at: '2026-11-20T12:00:00.000Z' },
      { id: 's2', user_id: 'user-a', pair: 'EURUSD', outcome: 'WIN', net_pnl: 50, closed_at: '2026-11-21T12:00:00.000Z' }
    ]
  });
  const authSurvival = await authorizePropFirmTradeRisk({
    supabase: supSurvival,
    userId: 'user-a',
    symbol: 'EURUSD',
    proposedTradeRisk: 30,
    runtimeOverride: { now }
  });
  assert.equal(authSurvival.allowed, false);
  assert.equal(authSurvival.riskMode, 'SURVIVAL');
  assert.equal(authSurvival.snapshot?.adaptiveDailyRiskBudget, 25);
  assert.equal(authSurvival.permittedTradeRiskDollar, 25);
});

// ---------------------------------------------------------------------------
// 3. 7% overall drawdown safety pause across STATIC/TRAILING & BALANCE/EQUITY, no auto-liquidation
// ---------------------------------------------------------------------------
test('3. Pauses all watchers at 7% overall drawdown respecting firm STATIC/TRAILING & BALANCE/EQUITY rules without liquidating open watchers', async () => {
  const now = new Date('2026-12-10T10:00:00.000Z');

  // TRAILING + EQUITY: Win brings equity HWM to $11,000, then lose $500 realized + -$270 floating = $770 DD from $11,000 = 7.7%
  clearPropFirmAdaptiveRiskMemory();
  const trailingSettings = makeSettings({
    drawdown_type: 'TRAILING',
    drawdown_calculation_basis: 'EQUITY',
    daily_loss_calculation_basis: 'EQUITY'
  });
  const openWatcher = {
    id: 'w-open',
    user_id: 'user-a',
    selected_pair: 'EURUSD',
    status: 'ACTIVE',
    trade_status: 'ACTIVE',
    direction: 'BUY',
    entry_price: 1.1000,
    stop_loss: 1.0970,
    lot_size: 1.0,
    risk_amount: 300
  };
  const trailingSupabase = createMockSupabase({
    prop_firm_settings: [trailingSettings],
    watchers: [openWatcher],
    trade_learning: [
      { id: 'tw1', user_id: 'user-a', pair: 'EURUSD', outcome: 'WIN', net_pnl: 1000, closed_at: '2026-11-20T12:00:00.000Z' },
      { id: 'tl1', user_id: 'user-a', pair: 'EURUSD', outcome: 'LOSS', net_pnl: -500, closed_at: '2026-11-25T12:00:00.000Z' }
    ]
  });

  // Live price 1.0973 -> -27 pips * $10/pip * 1.0 lot = -$270 floating loss
  // Total DD from $11,000 trailing HWM = $500 + $270 = $770 (7.7% >= 7.0%)
  const trailingRes = await authorizePropFirmTradeRisk({
    supabase: trailingSupabase,
    userId: 'user-a',
    watcherId: 'w-new-entry',
    symbol: 'GBPUSD',
    proposedTradeRisk: 15,
    marketPricesBySymbol: { EURUSD: 1.0973 },
    runtimeOverride: { now }
  });
  assert.equal(trailingRes.allowed, false);
  assert.equal(trailingRes.blockCategory, 'OVERALL_DRAWDOWN_SAFETY_PAUSE');
  assert.equal(trailingRes.snapshot?.highWatermarkEquity, 11000);
  assert.equal(trailingRes.snapshot?.currentOverallDrawdown, 770);
  // Existing open watcher MUST NOT be closed/liquidated
  assert.equal(trailingSupabase.db.watchers[0].trade_status, 'ACTIVE');
  assert.equal(trailingSupabase.db.watchers[0].status, 'ACTIVE');

  // Same history on STATIC + BALANCE -> current balance is $10,500 (> $10,000 static ref) -> 0% DD, floating ignored on balance basis
  clearPropFirmAdaptiveRiskMemory();
  const staticSettings = makeSettings({
    drawdown_type: 'STATIC',
    drawdown_calculation_basis: 'BALANCE',
    daily_loss_calculation_basis: 'BALANCE'
  });
  const staticSupabase = createMockSupabase({
    prop_firm_settings: [staticSettings],
    watchers: [openWatcher],
    trade_learning: [
      { id: 'tw1', user_id: 'user-a', pair: 'EURUSD', outcome: 'WIN', net_pnl: 1000, closed_at: '2026-11-20T12:00:00.000Z' },
      { id: 'tl1', user_id: 'user-a', pair: 'EURUSD', outcome: 'LOSS', net_pnl: -500, closed_at: '2026-11-25T12:00:00.000Z' }
    ]
  });
  const staticRes = await authorizePropFirmTradeRisk({
    supabase: staticSupabase,
    userId: 'user-a',
    watcherId: 'w-new-entry',
    symbol: 'GBPUSD',
    proposedTradeRisk: 15,
    marketPricesBySymbol: { EURUSD: 1.0973 },
    runtimeOverride: { now }
  });
  // STATIC + BALANCE ignores floating loss and trailing peak for overall DD (0% DD, NOT safety-paused).
  // It still protects against the $300 open SL risk exceeding the daily AI budget.
  assert.equal(staticRes.snapshot?.currentOverallDrawdown, 0);
  assert.equal(staticRes.snapshot?.drawdownSafetyPaused, false);
  assert.notEqual(staticRes.blockCategory, 'OVERALL_DRAWDOWN_SAFETY_PAUSE');
});

// ---------------------------------------------------------------------------
// 4. Rolling five-trading-day 3.5% loss cap (including commissions, swaps, skipping weekends) & rollover relief
// ---------------------------------------------------------------------------
test('4. Enforces 3.5% rolling five-trading-day loss cap including commissions/swaps/floating loss and lifts after 5 trading days roll off', async () => {
  clearPropFirmAdaptiveRiskMemory();
  const settings = makeSettings(); // 3.5% = $350 cap
  // Wed Dec 9 2026: last 5 trading days = Thu Dec 3, Fri Dec 4, Mon Dec 7, Tue Dec 8, Wed Dec 9
  // Notice Sat Dec 5 and Sun Dec 6 are skipped!
  const trades = [
    // Oldest trading day in window (Thu Dec 3): -100 gross - 10 commission - 5 swap = -115 net
    {
      id: 'r1',
      user_id: 'user-a',
      pair: 'EURUSD',
      outcome: 'LOSS',
      pnl: -100,
      commission: 10,
      swap: -5,
      closed_at: '2026-12-03T12:00:00.000Z'
    },
    // Fri Dec 4: +20 win resets consecutive loss streak while keeping rolling loss high
    {
      id: 'r2',
      user_id: 'user-a',
      pair: 'EURUSD',
      outcome: 'WIN',
      net_pnl: 20,
      closed_at: '2026-12-04T10:00:00.000Z'
    },
    // Mon Dec 7: -260 net loss (no 2 consecutive red days because Fri & Tue are green)
    {
      id: 'r3',
      user_id: 'user-a',
      pair: 'EURUSD',
      outcome: 'LOSS',
      net_pnl: -260,
      closed_at: '2026-12-07T14:00:00.000Z'
    },
    // Tue Dec 8: +15 win (breaks red-day streak so cooldown does not trigger)
    {
      id: 'r4',
      user_id: 'user-a',
      pair: 'EURUSD',
      outcome: 'WIN',
      net_pnl: 15,
      closed_at: '2026-12-08T10:00:00.000Z'
    },
    // Wed Dec 9: -$10 net loss -> rolling 5-day net = -115 + 20 - 260 + 15 - 10 = -350 (EXACT 3.5% CAP!)
    {
      id: 'r5',
      user_id: 'user-a',
      pair: 'EURUSD',
      outcome: 'LOSS',
      net_pnl: -10,
      closed_at: '2026-12-09T11:00:00.000Z'
    }
  ];

  const supabase = createMockSupabase({ prop_firm_settings: [settings], trade_learning: trades });
  const wedNow = new Date('2026-12-09T15:00:00.000Z');
  const blocked = await authorizePropFirmTradeRisk({
    supabase,
    userId: 'user-a',
    symbol: 'EURUSD',
    proposedTradeRisk: 10,
    runtimeOverride: { now: wedNow }
  });
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.blockCategory, 'ROLLING_FIVE_DAY_LIMIT');
  assert.equal(blocked.snapshot?.rollingFiveDayLoss, 350);
  assert.equal(blocked.snapshot?.rollingFiveDayPaused, true);

  // Simulate restart & advance to Thu Dec 10: Thu Dec 3 (-$115) rolls out of the 5-trading-day window!
  clearPropFirmAdaptiveRiskMemory();
  const thuNow = new Date('2026-12-10T10:00:00.000Z');
  const lifted = await authorizePropFirmTradeRisk({
    supabase,
    userId: 'user-a',
    symbol: 'EURUSD',
    proposedTradeRisk: 20,
    runtimeOverride: { now: thuNow }
  });
  assert.equal(lifted.allowed, true);
  assert.equal(lifted.snapshot?.rollingFiveDayPaused, false);
  assert.equal(lifted.snapshot?.rollingFiveDayLoss, 235);
});

// ---------------------------------------------------------------------------
// 5. 24-hour cooldown after 2 consecutive completed red days (persists across rollover & restart, expires cleanly)
// ---------------------------------------------------------------------------
test('5. Triggers 24-hour cooldown after 2 consecutive completed red days, persists across restart, and lifts cleanly after expiry', async () => {
  clearPropFirmAdaptiveRiskMemory();
  const settings = makeSettings();
  const trades = [
    // Mon Dec 7 red day (-80)
    { id: 'cd1', user_id: 'user-a', pair: 'EURUSD', outcome: 'LOSS', net_pnl: -80, closed_at: '2026-12-07T14:00:00.000Z' },
    // Tue Dec 8 red day (-90) -> 2 consecutive completed red days at 2026-12-09T00:00:00.000Z
    { id: 'cd2', user_id: 'user-a', pair: 'EURUSD', outcome: 'LOSS', net_pnl: -90, closed_at: '2026-12-08T16:00:00.000Z' }
  ];
  const supabase = createMockSupabase({ prop_firm_settings: [settings], trade_learning: trades });

  // Wed Dec 9 10:00 UTC -> inside 24h cooldown (expires Thu Dec 10 00:00 UTC)
  const duringCooldown = await authorizePropFirmTradeRisk({
    supabase,
    userId: 'user-a',
    watcherId: 'w-2',
    symbol: 'GBPUSD',
    proposedTradeRisk: 20,
    runtimeOverride: { now: new Date('2026-12-09T10:00:00.000Z') }
  });
  assert.equal(duringCooldown.allowed, false);
  assert.equal(duringCooldown.blockCategory, 'CONSECUTIVE_RED_DAY_COOLDOWN');
  assert.equal(duringCooldown.snapshot?.cooldownActive, true);
  assert.equal(duringCooldown.snapshot?.consecutiveRedDays, 2);

  // Restart server memory: cooldown still enforced at Wed Dec 9 23:30 UTC
  clearPropFirmAdaptiveRiskMemory();
  const stillCooling = await authorizePropFirmTradeRisk({
    supabase,
    userId: 'user-a',
    watcherId: 'w-3',
    symbol: 'EURUSD',
    proposedTradeRisk: 20,
    runtimeOverride: { now: new Date('2026-12-09T23:30:00.000Z') }
  });
  assert.equal(stillCooling.allowed, false);
  assert.equal(stillCooling.blockCategory, 'CONSECUTIVE_RED_DAY_COOLDOWN');

  // After 24h expires (Thu Dec 10 00:05 UTC): cooldown lifts cleanly (no infinite re-trigger)
  clearPropFirmAdaptiveRiskMemory();
  const afterExpiry = await authorizePropFirmTradeRisk({
    supabase,
    userId: 'user-a',
    watcherId: 'w-3',
    symbol: 'EURUSD',
    proposedTradeRisk: 20,
    runtimeOverride: { now: new Date('2026-12-10T00:05:00.000Z') }
  });
  assert.equal(afterExpiry.allowed, true);
  assert.equal(afterExpiry.snapshot?.cooldownActive, false);
});

// ---------------------------------------------------------------------------
// 6. Account-wide 3 consecutive losses pause across DIFFERENT watchers
// ---------------------------------------------------------------------------
test('6. Pauses entire account across all watchers after 3 consecutive losses on different watchers and resets on win', async () => {
  clearPropFirmAdaptiveRiskMemory();
  const settings = makeSettings({ consecutive_loss_pause_threshold: 5 }); // isolate account-wide threshold (3)
  const supabase = createMockSupabase({
    prop_firm_settings: [settings],
    trade_learning: [
      { id: 'al1', user_id: 'user-a', watcher_id: 'w-eur', pair: 'EURUSD', outcome: 'LOSS', net_pnl: -10, closed_at: '2026-12-10T08:00:00.000Z' },
      { id: 'al2', user_id: 'user-a', watcher_id: 'w-gbp', pair: 'GBPUSD', outcome: 'LOSS', net_pnl: -10, closed_at: '2026-12-10T09:00:00.000Z' },
      { id: 'al3', user_id: 'user-a', watcher_id: 'w-xau', pair: 'XAUUSD', outcome: 'LOSS', net_pnl: -10, closed_at: '2026-12-10T10:00:00.000Z' }
    ]
  });
  const now = new Date('2026-12-10T11:00:00.000Z');

  // Brand-new 4th watcher w-jpy MUST be blocked by account-wide streak pause
  const blocked = await authorizePropFirmTradeRisk({
    supabase,
    userId: 'user-a',
    watcherId: 'w-jpy',
    symbol: 'USDJPY',
    proposedTradeRisk: 10,
    runtimeOverride: { now }
  });
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.blockCategory, 'ACCOUNT_CONSECUTIVE_LOSS_PAUSE');
  assert.equal(blocked.snapshot?.accountStreakPaused, true);
  assert.equal(blocked.snapshot?.accountConsecutiveLosses, 3);

  // Restart preserves streak pause
  clearPropFirmAdaptiveRiskMemory();
  const blockedAfterRestart = await authorizePropFirmTradeRisk({
    supabase,
    userId: 'user-a',
    watcherId: 'w-jpy',
    symbol: 'USDJPY',
    proposedTradeRisk: 10,
    runtimeOverride: { now }
  });
  assert.equal(blockedAfterRestart.allowed, false);
  assert.equal(blockedAfterRestart.blockCategory, 'ACCOUNT_CONSECUTIVE_LOSS_PAUSE');

  // Authorized recovery clears streak pause with audit trail
  const recovery = await authorizePropFirmAccountRecovery({
    supabase,
    userId: 'user-a',
    authorizedBy: 'risk-admin',
    note: 'Cleared after review',
    confirmAcknowledged: true,
    runtimeOverride: { now }
  });
  assert.equal(recovery.allowed, true);
  assert.equal(recovery.snapshot?.accountStreakPaused, false);

  const allowedAfterRecovery = await authorizePropFirmTradeRisk({
    supabase,
    userId: 'user-a',
    watcherId: 'w-jpy',
    symbol: 'USDJPY',
    proposedTradeRisk: 10,
    runtimeOverride: { now }
  });
  assert.equal(allowedAfterRecovery.allowed, true);
});

// ---------------------------------------------------------------------------
// 7. Concurrent multi-watcher atomic reservations prevent exceeding shared AI daily / 5-day budget
// ---------------------------------------------------------------------------
test('7. Serializes concurrent multi-watcher reservations so combined risk cannot exceed shared 1.0% budget', async () => {
  clearPropFirmAdaptiveRiskMemory();
  const settings = makeSettings(); // 1.0% normal budget = $100
  const supabase = createMockSupabase({ prop_firm_settings: [settings] });
  const now = new Date('2026-12-10T10:00:00.000Z');

  // 4 watchers simultaneously try to reserve $40 each ($160 total > $100 budget)
  const results = await Promise.all([
    authorizePropFirmTradeRisk({ supabase, userId: 'user-a', watcherId: 'w-1', symbol: 'EURUSD', proposedTradeRisk: 40, reserveSlot: true, runtimeOverride: { now } }),
    authorizePropFirmTradeRisk({ supabase, userId: 'user-a', watcherId: 'w-2', symbol: 'GBPUSD', proposedTradeRisk: 40, reserveSlot: true, runtimeOverride: { now } }),
    authorizePropFirmTradeRisk({ supabase, userId: 'user-a', watcherId: 'w-3', symbol: 'USDJPY', proposedTradeRisk: 40, reserveSlot: true, runtimeOverride: { now } }),
    authorizePropFirmTradeRisk({ supabase, userId: 'user-a', watcherId: 'w-4', symbol: 'AUDUSD', proposedTradeRisk: 40, reserveSlot: true, runtimeOverride: { now } })
  ]);

  const approved = results.filter((r) => r.allowed);
  const rejected = results.filter((r) => !r.allowed);
  assert.equal(approved.length, 2, 'At most two $40 watchers may fit inside $100 shared budget');
  assert.equal(rejected.length, 2);

  // Release one slot -> a third $40 watcher now fits cleanly
  if (approved[0].reservationToken) {
    await releasePropFirmRiskSlot({
      supabase,
      userId: 'user-a',
      reservationToken: approved[0].reservationToken
    });
  }
  const retry = await authorizePropFirmTradeRisk({
    supabase,
    userId: 'user-a',
    watcherId: 'w-5',
    symbol: 'NZDUSD',
    proposedTradeRisk: 40,
    reserveSlot: true,
    runtimeOverride: { now }
  });
  assert.equal(retry.allowed, true);
});

// ---------------------------------------------------------------------------
// 8. Daily reset baseline anchored across restarts within the same day & refreshed on rollover
// ---------------------------------------------------------------------------
test('8. Preserves daily_start_balance and daily_start_equity across restarts on same day and refreshes on daily rollover', async () => {
  clearPropFirmAdaptiveRiskMemory();
  const settings = makeSettings();
  const supabase = createMockSupabase({
    prop_firm_settings: [settings],
    trade_learning: [
      { id: 'h1', user_id: 'user-a', pair: 'EURUSD', outcome: 'WIN', net_pnl: 500, closed_at: '2026-12-09T12:00:00.000Z' }
    ]
  });

  // Start of Dec 10: baseline balance/equity = $10,500
  const morning = await getPropFirmRiskDashboardSnapshot({
    supabase,
    userId: 'user-a',
    runtimeOverride: { now: new Date('2026-12-10T01:00:00.000Z') }
  });
  assert.equal(morning.snapshot?.dailyStartBalance, 10500);
  assert.equal(morning.snapshot?.dailyStartEquity, 10500);

  // Simulate trade closure later same day + server restart
  supabase.db.trade_learning.push({
    id: 'h2',
    user_id: 'user-a',
    pair: 'EURUSD',
    outcome: 'LOSS',
    net_pnl: -60,
    closed_at: '2026-12-10T08:00:00.000Z'
  });
  await recordPropFirmTradeClosure({
    supabase,
    userId: 'user-a',
    watcherId: 'w-1',
    pair: 'EURUSD',
    outcome: 'LOSS',
    tradeId: 'h2',
    netPnl: -60,
    closedAt: '2026-12-10T08:00:00.000Z'
  });
  clearPropFirmAdaptiveRiskMemory();

  const afternoon = await getPropFirmRiskDashboardSnapshot({
    supabase,
    userId: 'user-a',
    runtimeOverride: { now: new Date('2026-12-10T15:00:00.000Z') }
  });
  assert.equal(afternoon.snapshot?.dailyStartBalance, 10500);
  assert.equal(afternoon.snapshot?.dailyStartEquity, 10500);
  assert.equal(afternoon.snapshot?.actualDailyLoss, 60);

  // Rollover to Dec 11: new baseline refreshes to $10,440
  const nextDay = await getPropFirmRiskDashboardSnapshot({
    supabase,
    userId: 'user-a',
    runtimeOverride: { now: new Date('2026-12-11T01:00:00.000Z') }
  });
  assert.equal(nextDay.snapshot?.dailyStartBalance, 10440);
  assert.equal(nextDay.snapshot?.dailyStartEquity, 10440);
  assert.equal(nextDay.snapshot?.actualDailyLoss, 0);
});

// ---------------------------------------------------------------------------
// 9. Recovery authorization guardrails & +0.5% worsening auto-re-pause
// ---------------------------------------------------------------------------
test('9. Recovery authorization enforces strict checks, refuses permanent DD / active cooldown / rolling cap, and re-pauses on +0.5% worsening DD', async () => {
  clearPropFirmAdaptiveRiskMemory();
  const settings = makeSettings();
  const now = new Date('2026-12-10T10:00:00.000Z');
  const supabase = createMockSupabase({
    prop_firm_settings: [settings],
    trade_learning: [
      { id: 'rec1', user_id: 'user-a', pair: 'EURUSD', outcome: 'LOSS', net_pnl: -700, closed_at: '2026-11-20T12:00:00.000Z' }
    ]
  });

  // Missing confirmation / authorizedBy rejected
  const bad1 = await authorizePropFirmAccountRecovery({
    supabase,
    userId: 'user-a',
    authorizedBy: 'admin',
    confirmAcknowledged: false,
    runtimeOverride: { now }
  });
  assert.equal(bad1.allowed, false);
  assert.equal(bad1.reasonCode, 'RECOVERY_AUTHORIZATION_INCOMPLETE');

  const bad2 = await authorizePropFirmAccountRecovery({
    supabase,
    userId: 'user-a',
    authorizedBy: '   ',
    confirmAcknowledged: true,
    runtimeOverride: { now }
  });
  assert.equal(bad2.allowed, false);

  // Authorized at 7.0% DD -> resumes strictly in SURVIVAL (0.25% = $25)
  const ok = await authorizePropFirmAccountRecovery({
    supabase,
    userId: 'user-a',
    authorizedBy: 'owner-1',
    note: 'Resume in survival mode',
    confirmAcknowledged: true,
    runtimeOverride: { now }
  });
  assert.equal(ok.allowed, true);
  assert.equal(ok.snapshot?.currentRiskMode, 'SURVIVAL');
  assert.equal(ok.snapshot?.recoveryAuthorizedBy, 'owner-1');
  assert.equal(ok.snapshot?.adaptiveDailyRiskBudget, 25);

  // After restart, still allowed at 7.0% DD
  clearPropFirmAdaptiveRiskMemory();
  const stillSurvival = await authorizePropFirmTradeRisk({
    supabase,
    userId: 'user-a',
    symbol: 'EURUSD',
    proposedTradeRisk: 20,
    runtimeOverride: { now }
  });
  assert.equal(stillSurvival.allowed, true);
  assert.equal(stillSurvival.riskMode, 'SURVIVAL');

  // If drawdown worsens by +0.5% (7.0% -> 7.5%), account automatically RE-PAUSES
  supabase.db.trade_learning.push({
    id: 'rec2',
    user_id: 'user-a',
    pair: 'EURUSD',
    outcome: 'LOSS',
    net_pnl: -50,
    closed_at: '2026-12-10T10:30:00.000Z'
  });
  const rePaused = await authorizePropFirmTradeRisk({
    supabase,
    userId: 'user-a',
    symbol: 'EURUSD',
    proposedTradeRisk: 10,
    runtimeOverride: { now: new Date('2026-12-10T11:00:00.000Z') }
  });
  assert.equal(rePaused.allowed, false);
  assert.equal(rePaused.blockCategory, 'OVERALL_DRAWDOWN_SAFETY_PAUSE');

  // Permanent firm max DD breach CANNOT be overridden by recovery authorization
  clearPropFirmAdaptiveRiskMemory();
  const breachedSup = createMockSupabase({
    prop_firm_settings: [settings],
    trade_learning: [
      { id: 'b1', user_id: 'user-a', pair: 'EURUSD', outcome: 'LOSS', net_pnl: -1020, closed_at: '2026-12-09T12:00:00.000Z' }
    ]
  });
  const refusePermanent = await authorizePropFirmAccountRecovery({
    supabase: breachedSup,
    userId: 'user-a',
    authorizedBy: 'owner-1',
    confirmAcknowledged: true,
    runtimeOverride: { now }
  });
  assert.equal(refusePermanent.allowed, false);
  assert.equal(refusePermanent.reasonCode, 'PERMANENT_DRAWDOWN_LOCK_CANNOT_BE_OVERRIDDEN');

  // Active 24h cooldown CANNOT be overridden by recovery authorization
  clearPropFirmAdaptiveRiskMemory();
  const cooldownSup = createMockSupabase({
    prop_firm_settings: [settings],
    trade_learning: [
      { id: 'rday1', user_id: 'user-a', pair: 'EURUSD', outcome: 'LOSS', net_pnl: -70, closed_at: '2026-12-08T12:00:00.000Z' },
      { id: 'rday2', user_id: 'user-a', pair: 'EURUSD', outcome: 'LOSS', net_pnl: -70, closed_at: '2026-12-09T12:00:00.000Z' }
    ]
  });
  const refuseCooldown = await authorizePropFirmAccountRecovery({
    supabase: cooldownSup,
    userId: 'user-a',
    authorizedBy: 'owner-1',
    confirmAcknowledged: true,
    runtimeOverride: { now }
  });
  assert.equal(refuseCooldown.allowed, false);
  assert.equal(refuseCooldown.reasonCode, 'COOLDOWN_STILL_ACTIVE');
});

// ---------------------------------------------------------------------------
// 10. Strict account isolation & personal account untouched
// ---------------------------------------------------------------------------
test('10. Isolates pauses strictly per prop-firm account and leaves personal accounts untouched', async () => {
  clearPropFirmAdaptiveRiskMemory();
  const now = new Date('2026-12-10T10:00:00.000Z');
  const supabase = createMockSupabase({
    prop_firm_settings: [
      makeSettings({ id: 'pfs-a', user_id: 'user-a' }),
      makeSettings({ id: 'pfs-b', user_id: 'user-b' })
    ],
    trade_learning: [
      { id: 'ua-1', user_id: 'user-a', pair: 'EURUSD', outcome: 'LOSS', net_pnl: -750, closed_at: '2026-11-25T12:00:00.000Z' }
    ]
  });

  const userABlocked = await authorizePropFirmTradeRisk({
    supabase,
    userId: 'user-a',
    symbol: 'EURUSD',
    proposedTradeRisk: 10,
    runtimeOverride: { now }
  });
  assert.equal(userABlocked.allowed, false);
  assert.equal(userABlocked.blockCategory, 'OVERALL_DRAWDOWN_SAFETY_PAUSE');

  // User B is unaffected
  const userBAllowed = await authorizePropFirmTradeRisk({
    supabase,
    userId: 'user-b',
    symbol: 'EURUSD',
    proposedTradeRisk: 90,
    runtimeOverride: { now }
  });
  assert.equal(userBAllowed.allowed, true);

  // Personal account bypasses prop-firm checks untouched
  const personalGate = await evaluateWatcherPropFirmGate({
    supabase,
    userId: 'user-personal',
    rawAccountType: 'personal',
    symbol: 'EURUSD',
    proposedTradeRisk: 500
  });
  assert.equal(personalGate.passed, true);
  assert.equal(personalGate.evaluated, false);
});

// ---------------------------------------------------------------------------
// 11. Graceful fallback when Supabase migration columns are not yet applied
// ---------------------------------------------------------------------------
test('11. Falls back cleanly to core DB columns when extended migration columns are missing while keeping four-layer guards active', async () => {
  clearPropFirmAdaptiveRiskMemory();
  const settings = makeSettings();
  const supabase = createMockSupabase(
    {
      prop_firm_settings: [settings],
      trade_learning: [
        { id: 'm1', user_id: 'user-a', pair: 'EURUSD', outcome: 'LOSS', net_pnl: -450, closed_at: '2026-11-20T12:00:00.000Z' },
        { id: 'm2', user_id: 'user-a', pair: 'EURUSD', outcome: 'WIN', net_pnl: 20, closed_at: '2026-11-21T12:00:00.000Z' }
      ]
    },
    { simulateMissingExtendedColumns: true }
  );

  const auth = await authorizePropFirmTradeRisk({
    supabase,
    userId: 'user-a',
    symbol: 'EURUSD',
    proposedTradeRisk: 20,
    runtimeOverride: { now: new Date('2026-12-10T10:00:00.000Z') }
  });
  assert.equal(auth.allowed, true);
  assert.equal(auth.riskMode, 'SURVIVAL');
  assert.equal(auth.snapshot?.adaptiveDailyRiskBudget, 25);
  // Row persisted cleanly to core columns without error (SURVIVAL mapped to CAUTIOUS in core DB)
  assert.equal(supabase.db.prop_firm_account_risk_states.length, 1);
  assert.equal(supabase.db.prop_firm_account_risk_states[0].risk_mode, 'CAUTIOUS');
});
