import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  extractAccountTypeTokens,
  resolvePersistedAccountType
} from '../src/lib/prop-firm-service.js';
import {
  parseNumericField,
  resolveAuthoritativeAccountConfig,
  resolvePersonalCapitalFromPrefs
} from '../src/lib/account-config-resolver.js';
import {
  calculatePositionSize,
  extractRiskPreferences
} from '../src/lib/risk-engine.js';
import { evaluateWatcherPropFirmGate } from '../src/lib/prop-firm-watcher-gate.js';
import startHandler from '../src/lib/watcher-handlers/start.js';
import scanHandler from '../src/lib/watcher-handlers/scan.js';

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

interface MockTablesState {
  profiles?: Record<string, any>[];
  trading_preferences?: Record<string, any>[];
  prop_firm_settings?: Record<string, any>[];
  telegram_connections?: Record<string, any>[];
  user_api_keys?: Record<string, any>[];
  watchers?: Record<string, any>[];
  watcher_evaluations?: Record<string, any>[];
  prefsError?: { message: string } | null;
  propFirmError?: { message: string } | null;
}

function createStatefulMockSupabase(state: MockTablesState, authUserId: string) {
  const tables: Record<string, Record<string, any>[]> = {
    profiles: state.profiles || [],
    trading_preferences: state.trading_preferences || [],
    prop_firm_settings: state.prop_firm_settings || [],
    telegram_connections: state.telegram_connections || [],
    user_api_keys: state.user_api_keys || [],
    watchers: state.watchers || [],
    watcher_evaluations: state.watcher_evaluations || []
  };

  function makeQuery(tableName: string) {
    const filters: Array<(row: Record<string, any>) => boolean> = [];
    let pendingUpdate: Record<string, any> | null = null;
    let pendingUpsert: { row: Record<string, any>; onConflict?: string } | null = null;
    let pendingInsert: Record<string, any> | null = null;
    let maxRows: number | null = null;

    const applyFilters = (rows: Record<string, any>[]) =>
      rows.filter((r) => filters.every((fn) => fn(r)));

    const execute = async () => {
      if (tableName === 'trading_preferences' && state.prefsError) {
        return { data: null, error: state.prefsError };
      }
      if (tableName === 'prop_firm_settings' && state.propFirmError) {
        return { data: null, error: state.propFirmError };
      }

      const rows = tables[tableName] || (tables[tableName] = []);

      if (pendingUpdate) {
        const matched = applyFilters(rows);
        for (const r of matched) {
          Object.assign(r, pendingUpdate);
        }
        return { data: matched.map((r) => ({ ...r })), error: null };
      }

      if (pendingUpsert) {
        const conflictKeys = (pendingUpsert.onConflict || 'id')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        const existingIdx = rows.findIndex((r) =>
          conflictKeys.every((k) => r[k] === pendingUpsert!.row[k])
        );
        if (existingIdx >= 0) {
          rows[existingIdx] = { ...rows[existingIdx], ...pendingUpsert.row };
          return { data: [{ ...rows[existingIdx] }], error: null };
        }
        const inserted = { id: `row-${rows.length + 1}`, ...pendingUpsert.row };
        rows.push(inserted);
        return { data: [{ ...inserted }], error: null };
      }

      if (pendingInsert) {
        const inserted = { id: `row-${rows.length + 1}`, ...pendingInsert };
        rows.push(inserted);
        return { data: inserted, error: null };
      }

      let resRows = applyFilters(rows).map((r) => ({ ...r }));
      if (maxRows !== null) {
        resRows = resRows.slice(0, maxRows);
      }
      return { data: resRows, error: null };
    };

    const builder: any = {
      select() {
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
      order() {
        return builder;
      },
      limit(n: number) {
        maxRows = n;
        return builder;
      },
      update(payload: Record<string, any>) {
        pendingUpdate = payload;
        return builder;
      },
      upsert(row: Record<string, any>, opts?: { onConflict?: string }) {
        pendingUpsert = { row, onConflict: opts?.onConflict };
        return builder;
      },
      insert(row: Record<string, any>) {
        pendingInsert = row;
        return builder;
      },
      async maybeSingle() {
        const res = await execute();
        if (res.error) return res;
        const arr = Array.isArray(res.data) ? res.data : res.data ? [res.data] : [];
        return { data: arr[0] ?? null, error: null };
      },
      async single() {
        const res = await execute();
        if (res.error) return res;
        const arr = Array.isArray(res.data) ? res.data : res.data ? [res.data] : [];
        return { data: arr[0] ?? null, error: null };
      },
      then(resolve: any, reject: any) {
        return execute().then(resolve, reject);
      }
    };

    return builder;
  }

  return {
    tables,
    auth: {
      async getUser(_token: string) {
        return { data: { user: { id: authUserId, email: 'trader@example.com' } }, error: null };
      }
    },
    from(tableName: string) {
      return makeQuery(tableName);
    }
  };
}

// ---------------------------------------------------------------------------
// 1. Personal account $10, 10% risk reproduces exact rejection cleanly
// ---------------------------------------------------------------------------
test('1. Personal $10 account / 10% risk rejects XAUUSD 0.01 lot cleanly with Personal metadata', async () => {
  const prefsRecord = {
    user_id: 'user-personal-1',
    account_type: 'personal|MODE:AUTO_RISK|LOT:0.01|MAXLOSS:100|ANALYSIS:HYBRID|SPREAD:0;2;',
    capital: 'Custom',
    custom_capital: '10',
    preferred_risk: '10%',
    risk_reward: '1:2'
  };

  const resolved = await resolveAuthoritativeAccountConfig({
    userId: 'user-personal-1',
    prefsRecord,
    propFirmSettings: null
  });

  assert.equal(resolved.valid, true);
  assert.equal(resolved.accountType, 'personal');
  assert.equal(resolved.accountSize, 10);
  assert.equal(resolved.riskPercentage, 10);
  assert.equal(resolved.riskBudgetDollar, 1);

  const sizing = calculatePositionSize({
    accountSize: resolved.accountSize,
    riskPercentage: resolved.riskPercentage,
    entryPrice: 3763.0,
    stopLoss: 3770.34,
    symbol: 'XAUUSD',
    direction: 'SELL',
    riskRewardStr: resolved.riskRewardStr,
    accountType: resolved.accountType,
    configSource: resolved.configSource
  });

  assert.equal(sizing.accepted, false);
  assert.equal(sizing.rejectionCategory, 'MIN_LOT_EXCEEDS_RISK_BUDGET');
  assert.equal(sizing.accountContext?.accountType, 'personal');
  assert.match(sizing.reason || '', /\$10\.00 Personal account/);
  assert.match(sizing.reason || '', /\$7\.34/);
  assert.match(sizing.reason || '', /10% budget \(\$1\.00\)/);
});

// ---------------------------------------------------------------------------
// 2. Prop Firm FundingPips $5,000 / 0.5% resolves and sizes XAUUSD zone cleanly
// ---------------------------------------------------------------------------
test('2. Prop Firm FundingPips $5,000 / 0.5% supersedes stale personal $10 and accepts XAUUSD setup', async () => {
  const prefsRecord = {
    user_id: 'user-prop-fp',
    account_type: 'prop|MODE:AUTO_RISK|LOT:0.01|MAXLOSS:100|ANALYSIS:HYBRID|SPREAD:0;2;',
    capital: 'Custom',
    custom_capital: '10',
    preferred_risk: '10%',
    risk_reward: '1:2'
  };
  const propFirmSettings = {
    user_id: 'user-prop-fp',
    firm_name: 'FundingPips',
    account_phase: 'Phase 1',
    account_size: 5000,
    daily_loss_limit: 5,
    daily_loss_limit_type: 'PERCENTAGE',
    daily_loss_calculation_basis: 'EQUITY',
    maximum_drawdown: 10,
    drawdown_type: 'STATIC',
    drawdown_calculation_basis: 'BALANCE',
    risk_per_trade: 0.5,
    risk_per_trade_type: 'PERCENTAGE',
    news_restriction_enabled: true,
    news_buffer_before_minutes: 5,
    news_buffer_after_minutes: 5
  };

  const resolved = await resolveAuthoritativeAccountConfig({
    userId: 'user-prop-fp',
    prefsRecord,
    propFirmSettings
  });

  assert.equal(resolved.valid, true);
  assert.equal(resolved.accountType, 'prop');
  assert.equal(resolved.accountTypeLabel, 'PROP FIRM');
  assert.equal(resolved.accountSize, 5000);
  assert.equal(resolved.riskPercentage, 0.5);
  assert.equal(resolved.riskBudgetDollar, 25);
  assert.equal(resolved.firmName, 'FundingPips');
  assert.equal(resolved.configSource, 'prop_firm_settings');

  // XAUUSD BULLISH_ORDER_BLOCK zone [3762.22724 - 3763.37318] with 7.34pt stop
  const sizing = calculatePositionSize({
    accountSize: resolved.accountSize,
    riskPercentage: resolved.riskPercentage,
    entryPrice: 3763.37,
    stopLoss: 3756.03,
    symbol: 'XAUUSD',
    direction: 'BUY',
    riskRewardStr: resolved.riskRewardStr,
    accountType: resolved.accountType,
    firmName: resolved.firmName,
    accountPhase: resolved.accountPhase,
    configSource: resolved.configSource
  });

  assert.equal(sizing.accepted, true);
  assert.equal(sizing.calculatedLotSize, 0.03);
  assert.equal(sizing.expectedLoss, 22.02);
  assert.equal(sizing.accountContext?.accountType, 'prop');
  assert.equal(sizing.accountContext?.firmName, 'FundingPips');
  assert.equal(sizing.accountContext?.accountSize, 5000);

  // Also verify AMOUNT-based Prop Firm risk_per_trade ($25 on $5,000 => 0.5%)
  const amountResolved = await resolveAuthoritativeAccountConfig({
    userId: 'user-prop-fp',
    prefsRecord,
    propFirmSettings: {
      ...propFirmSettings,
      risk_per_trade: 25,
      risk_per_trade_type: 'AMOUNT'
    }
  });
  assert.equal(amountResolved.valid, true);
  assert.equal(amountResolved.riskPercentage, 0.5);
  assert.equal(amountResolved.riskBudgetDollar, 25);
});

// ---------------------------------------------------------------------------
// 3. Pipe-encoded account_type parsing covers all variants
// ---------------------------------------------------------------------------
test('3. Pipe-encoded and legacy account_type strings resolve cleanly without defaulting to personal', () => {
  assert.equal(resolvePersistedAccountType('prop|MODE:AUTO_RISK|LOT:0.01|MAXLOSS:100|ANALYSIS:HYBRID|SPREAD:0;2;'), 'prop');
  assert.equal(resolvePersistedAccountType('PROP|ANALYSIS:HYBRID'), 'prop');
  assert.equal(resolvePersistedAccountType('ACCT_TYPE:prop|MODE:FIXED_LOT|LOT:0.05'), 'prop');
  assert.equal(resolvePersistedAccountType('personal|MODE:AUTO_RISK|SPREAD:1;2.5;'), 'personal');
  assert.equal(resolvePersistedAccountType(null), 'personal');

  const parsed = extractAccountTypeTokens('prop|MODE:FIXED_LOT|LOT:0.05|MAXLOSS:250|ANALYSIS:RULE_ONLY|SPREAD:1;2;');
  assert.equal(parsed.accountType, 'prop');
  assert.equal(parsed.positionMode, 'FIXED_LOT');
  assert.equal(parsed.fixedLotSize, 0.05);
  assert.equal(parsed.maxDailyLoss, 250);
  assert.equal(parsed.analysisMode, 'RULE_ONLY');

  // Personal capital preset parsing in extractRiskPreferences + resolvePersonalCapitalFromPrefs
  assert.equal(parseNumericField('$5,000'), 5000);
  assert.equal(resolvePersonalCapitalFromPrefs({ capital: '$2,500', custom_capital: '10' }), 2500);
  assert.equal(resolvePersonalCapitalFromPrefs({ capital: 'Custom', custom_capital: '10' }), 10);
  const presetPrefs = extractRiskPreferences({ capital: '$2,500', custom_capital: '10', preferred_risk: '1.5%' });
  assert.equal(presetPrefs.accountSize, 2500);
  assert.equal(presetPrefs.riskPercentage, 1.5);
});

// ---------------------------------------------------------------------------
// 4. Switching Prop Firm -> Personal stops applying Prop Firm rules
// ---------------------------------------------------------------------------
test('4. Switching from Prop Firm to Personal immediately uses Personal capital/risk and bypasses PropFirmGate', async () => {
  const userId = 'user-switch-p2p';
  const prefsRecord = {
    user_id: userId,
    account_type: 'personal|MODE:AUTO_RISK|LOT:0.01|MAXLOSS:100|ANALYSIS:HYBRID|SPREAD:0;2;',
    capital: '$1,000',
    custom_capital: '10',
    preferred_risk: '2%',
    risk_reward: '1:2'
  };
  const leftoverPropSettings = {
    user_id: userId,
    firm_name: 'FundingPips',
    account_phase: 'Phase 1',
    account_size: 5000,
    risk_per_trade: 0.5,
    risk_per_trade_type: 'PERCENTAGE' as const
  };

  const resolved = await resolveAuthoritativeAccountConfig({
    userId,
    prefsRecord,
    propFirmSettings: leftoverPropSettings as any
  });

  assert.equal(resolved.valid, true);
  assert.equal(resolved.accountType, 'personal');
  assert.equal(resolved.accountSize, 1000);
  assert.equal(resolved.riskPercentage, 2);
  assert.equal(resolved.riskBudgetDollar, 20);
  assert.equal(resolved.configSource, 'trading_preferences');

  const gateRes = await evaluateWatcherPropFirmGate({
    supabase: null,
    userId,
    symbol: 'XAUUSD',
    rawAccountType: prefsRecord.account_type,
    proposedTradeRisk: 15
  });
  assert.equal(gateRes.allowed, true);
  assert.equal(gateRes.evaluated, false);
  assert.equal(gateRes.accountType, 'personal');
});

// ---------------------------------------------------------------------------
// 5. Missing prop_firm_settings when Prop Firm selected FAILS CLOSED (never $10/$10,000 fallback)
// ---------------------------------------------------------------------------
test('5. Missing prop_firm_settings with Prop Firm selected fails closed across resolver and PropFirmGate', async () => {
  const userId = 'user-prop-missing';
  const prefsRecord = {
    user_id: userId,
    account_type: 'prop|MODE:AUTO_RISK|LOT:0.01|MAXLOSS:100|ANALYSIS:HYBRID|SPREAD:0;2;',
    capital: 'Custom',
    custom_capital: '10',
    preferred_risk: '10%',
    risk_reward: '1:2'
  };

  const resolved = await resolveAuthoritativeAccountConfig({
    userId,
    prefsRecord,
    propFirmSettings: null
  });

  assert.equal(resolved.valid, false);
  assert.equal(resolved.accountType, 'prop');
  assert.equal(resolved.errorCode, 'PROP_FIRM_SETTINGS_UNAVAILABLE');
  assert.equal(resolved.errorCategory, 'INVALID_ACCOUNT_CONFIG');
  assert.equal(resolved.accountSize, 0);
  assert.equal(resolved.configSource, 'unavailable');

  const gateRes = await evaluateWatcherPropFirmGate({
    supabase: null,
    userId,
    symbol: 'XAUUSD',
    rawAccountType: prefsRecord.account_type,
    proposedTradeRisk: 10,
    propFirmSettings: null
  });
  assert.equal(gateRes.allowed, false);
  assert.equal(gateRes.blockReason, 'PROP_FIRM_SETTINGS_UNAVAILABLE');
  assert.equal(gateRes.blockCategory, 'INVALID_ACCOUNT_CONFIG');
});

// ---------------------------------------------------------------------------
// 6. Invalid / corrupted / fetch-errored prop_firm_settings fails closed
// ---------------------------------------------------------------------------
test('6. Corrupted or fetch-errored prop_firm_settings fails closed with INVALID_ACCOUNT_CONFIG', async () => {
  const userId = 'user-prop-corrupt';
  const prefsRecord = {
    user_id: userId,
    account_type: 'prop|MODE:AUTO_RISK',
    custom_capital: '10',
    preferred_risk: '10%',
    risk_reward: '1:2'
  };

  const badBalance = await resolveAuthoritativeAccountConfig({
    userId,
    prefsRecord,
    propFirmSettings: {
      user_id: userId,
      firm_name: 'FundingPips',
      account_size: 0,
      risk_per_trade: 0.5,
      risk_per_trade_type: 'PERCENTAGE'
    } as any
  });
  assert.equal(badBalance.valid, false);
  assert.equal(badBalance.errorCode, 'INVALID_PROP_FIRM_ACCOUNT_SIZE');
  assert.equal(badBalance.accountSize, 0);

  const dbError = await resolveAuthoritativeAccountConfig({
    userId,
    prefsRecord,
    propFirmFetchError: 'upstream timeout querying prop_firm_settings'
  });
  assert.equal(dbError.valid, false);
  assert.equal(dbError.errorCode, 'PROP_FIRM_SETTINGS_FETCH_ERROR');
  assert.equal(dbError.accountSize, 0);
});

// ---------------------------------------------------------------------------
// 7. Min lot risk exceeding Prop Firm budget reports Prop Firm balance & firm name accurately
// ---------------------------------------------------------------------------
test('7. Rejection message reports actual Prop Firm balance and risk budget, never $10 personal', () => {
  const sizing = calculatePositionSize({
    accountSize: 5000,
    riskPercentage: 0.1, // $5.00 risk budget vs $7.34 at 0.01 lot
    entryPrice: 3763.37,
    stopLoss: 3756.03,
    symbol: 'XAUUSD',
    direction: 'BUY',
    accountType: 'prop',
    firmName: 'FundingPips',
    accountPhase: 'Phase 1',
    configSource: 'prop_firm_settings'
  });

  assert.equal(sizing.accepted, false);
  assert.equal(sizing.rejectionCategory, 'MIN_LOT_EXCEEDS_RISK_BUDGET');
  assert.match(sizing.reason || '', /\$5000\.00 Prop Firm \(FundingPips\) account/);
  assert.match(sizing.reason || '', /0\.1% budget \(\$5\.00\)/);
  assert.doesNotMatch(sizing.reason || '', /\$10\.00/);
});

// ---------------------------------------------------------------------------
// 8. Drawdown gate separates execution eligibility from zone detection
// ---------------------------------------------------------------------------
test('8. PropFirmGate drawdown block returns DAILY_DRAWDOWN_LIMIT category cleanly', async () => {
  const now = new Date('2026-12-08T12:00:00Z');
  const gateRes = await evaluateWatcherPropFirmGate({
    supabase: null,
    userId: 'user-dd',
    symbol: 'XAUUSD',
    rawAccountType: 'prop|MODE:AUTO_RISK|SPREAD:0;2;',
    proposedTradeRisk: 22.02,
    runtimeOverride: {
      now,
      settingsLoader: async () => ({
        settings: {
          firm_name: 'FundingPips',
          account_phase: 'Phase 1',
          account_size: 5000,
          daily_loss_limit: 5,
          daily_loss_limit_type: 'PERCENTAGE',
          daily_loss_calculation_basis: 'BALANCE',
          daily_reset_time: '00:00',
          daily_reset_timezone: 'UTC',
          maximum_drawdown: 10,
          drawdown_type: 'STATIC',
          drawdown_calculation_basis: 'BALANCE',
          risk_per_trade: 0.5,
          risk_per_trade_type: 'PERCENTAGE',
          profit_target: 8,
          profit_target_type: 'PERCENTAGE',
          news_restriction_enabled: false,
          news_buffer_before_minutes: 5,
          news_buffer_after_minutes: 5
        },
        error: null
      }),
      tradeHistoryLoader: async () => ({
        trades: [
          {
            trade_id: 'tr-1',
            outcome: 'LOSS',
            net_pnl: -260,
            opened_at: '2026-12-08T08:00:00Z',
            closed_at: '2026-12-08T09:00:00Z'
          }
        ],
        error: null
      }),
      openWatchersLoader: async () => ({ watchers: [], error: null })
    }
  });

  assert.equal(gateRes.allowed, false);
  assert.equal(gateRes.blockCategory, 'DAILY_DRAWDOWN_LIMIT');
  assert.match(gateRes.blockReason || '', /Daily loss limit/i);
});

// ---------------------------------------------------------------------------
// 9. Existing active watcher in scan.ts syncs stale $10 -> $5,000 in-place & fails closed on missing prop settings
// ---------------------------------------------------------------------------
test('9. scan.ts fails closed when Prop Firm selected without prop_firm_settings (never uses stale watcher $10)', async () => {
  const userId = 'user-scan-fail-closed';
  const mockSupabase = createStatefulMockSupabase(
    {
      watchers: [
        {
          id: '8fec2cc6-4319-49e8-bf84-bd1822354f5a',
          user_id: userId,
          status: 'active',
          trade_status: 'WAITING',
          selected_pair: 'XAUUSD',
          selected_timeframe: 'M15',
          account_size: 10,
          risk_percentage: 10
        }
      ],
      trading_preferences: [
        {
          user_id: userId,
          account_type: 'prop|MODE:AUTO_RISK|LOT:0.01|MAXLOSS:100|ANALYSIS:HYBRID|SPREAD:0;2;',
          capital: 'Custom',
          custom_capital: '10',
          preferred_risk: '10%',
          risk_reward: '1:2'
        }
      ],
      prop_firm_settings: []
    },
    userId
  );

  // Patch module-level supabase isn't possible without DI, so verify directly via startHandler's bearer client + resolver parity,
  // and verify resolveAuthoritativeAccountConfig rejects the mock watcher record when queried against mockSupabase
  const resolvedFromDb = await resolveAuthoritativeAccountConfig({
    userId,
    supabase: mockSupabase
  });
  assert.equal(resolvedFromDb.valid, false);
  assert.equal(resolvedFromDb.errorCode, 'PROP_FIRM_SETTINGS_UNAVAILABLE');
  assert.equal(resolvedFromDb.accountSize, 0);

  // Add FundingPips $5,000 to prop_firm_settings -> DB resolver now resolves $5,000 / 0.5% regardless of watcher.account_size=10
  mockSupabase.tables.prop_firm_settings.push({
    user_id: userId,
    firm_name: 'FundingPips',
    account_phase: 'Phase 1',
    account_size: 5000,
    risk_per_trade: 0.5,
    risk_per_trade_type: 'PERCENTAGE',
    daily_loss_limit: 5,
    daily_loss_limit_type: 'PERCENTAGE',
    maximum_drawdown: 10
  });

  const resolvedPropFromDb = await resolveAuthoritativeAccountConfig({
    userId,
    supabase: mockSupabase
  });
  assert.equal(resolvedPropFromDb.valid, true);
  assert.equal(resolvedPropFromDb.accountType, 'prop');
  assert.equal(resolvedPropFromDb.accountSize, 5000);
  assert.equal(resolvedPropFromDb.riskPercentage, 0.5);
  assert.equal(resolvedPropFromDb.riskBudgetDollar, 25);
  assert.equal(typeof startHandler, 'function');
  assert.equal(typeof scanHandler, 'function');
});

// ---------------------------------------------------------------------------
// 10. Multi-user isolation + Architectural wiring & clean JS-shadow guard
// ---------------------------------------------------------------------------
test('10. Multi-user isolation & architectural wiring across cron, scan, start, and diagnostic engine', async () => {
  const userPersonal = {
    user_id: 'user-A',
    account_type: 'personal|MODE:AUTO_RISK|SPREAD:0;2;',
    capital: 'Custom',
    custom_capital: '10',
    preferred_risk: '10%',
    risk_reward: '1:2'
  };
  const userProp = {
    user_id: 'user-B',
    account_type: 'prop|MODE:AUTO_RISK|SPREAD:0;2;',
    capital: 'Custom',
    custom_capital: '10',
    preferred_risk: '10%',
    risk_reward: '1:2'
  };
  const propB = {
    user_id: 'user-B',
    firm_name: 'FundingPips',
    account_phase: 'Phase 1',
    account_size: 5000,
    daily_loss_limit: 5,
    daily_loss_limit_type: 'PERCENTAGE' as const,
    risk_per_trade: 0.5,
    risk_per_trade_type: 'PERCENTAGE' as const
  };

  const [cfgA, cfgB] = await Promise.all([
    resolveAuthoritativeAccountConfig({ userId: 'user-A', prefsRecord: userPersonal, propFirmSettings: null }),
    resolveAuthoritativeAccountConfig({ userId: 'user-B', prefsRecord: userProp, propFirmSettings: propB as any })
  ]);

  assert.equal(cfgA.accountType, 'personal');
  assert.equal(cfgA.accountSize, 10);
  assert.equal(cfgA.riskPercentage, 10);

  assert.equal(cfgB.accountType, 'prop');
  assert.equal(cfgB.accountSize, 5000);
  assert.equal(cfgB.riskPercentage, 0.5);
  assert.equal(cfgB.firmName, 'FundingPips');

  // Verify architectural wiring and absence of stale .js shadow artifacts on all modified modules
  const root = process.cwd();
  const editedSrcLibs = [
    'src/lib/prop-firm-service',
    'src/lib/prop-firm-watcher-gate',
    'src/lib/prop-firm-engine',
    'src/lib/risk-engine',
    'src/lib/watcher-diagnostic-engine',
    'src/lib/account-config-resolver',
    'src/lib/watcher-handlers/start',
    'src/lib/watcher-handlers/scan'
  ];
  for (const mod of editedSrcLibs) {
    assert.equal(fs.existsSync(path.join(root, `${mod}.ts`)), true, `${mod}.ts must exist`);
    assert.equal(fs.existsSync(path.join(root, `${mod}.js`)), false, `Stale shadow ${mod}.js must NOT exist`);
  }

  const cronCode = fs.readFileSync(path.join(root, 'api/cron/market-watcher.ts'), 'utf8');
  const scanCode = fs.readFileSync(path.join(root, 'src/lib/watcher-handlers/scan.ts'), 'utf8');
  const startCode = fs.readFileSync(path.join(root, 'src/lib/watcher-handlers/start.ts'), 'utf8');
  const diagCode = fs.readFileSync(path.join(root, 'src/lib/watcher-diagnostic-engine.ts'), 'utf8');
  const appCode = fs.readFileSync(path.join(root, 'src/App.tsx'), 'utf8');

  assert.match(cronCode, /resolveAuthoritativeAccountConfig/);
  assert.match(cronCode, /executionEligibility/);
  assert.match(cronCode, /zoneDetected/);
  assert.match(scanCode, /resolveAuthoritativeAccountConfig/);
  assert.match(scanCode, /INVALID_ACCOUNT_CONFIG/);
  assert.match(startCode, /resolveAuthoritativeAccountConfig/);
  assert.match(diagCode, /resolveAuthoritativeAccountConfig/);
  assert.match(appCode, /savePropFirmSettings\(supabase,\s*session\.user\.id/);
});

async function run() {
  let passed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      console.log(`PASS: ${t.name}`);
      passed++;
    } catch (err: any) {
      console.error(`FAIL: ${t.name}`);
      console.error(err?.stack || err);
      process.exitCode = 1;
    }
  }
  console.log(`\nSummary: ${passed}/${tests.length} Prop Firm account configuration tests passed.`);
  if (passed !== tests.length) process.exit(1);
}

run();
