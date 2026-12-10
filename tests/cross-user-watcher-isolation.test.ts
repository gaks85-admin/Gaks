import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import cronHandler from '../api/cron/market-watcher.js';
import adminHandler from '../api/admin.js';
import startHandler from '../src/lib/watcher-handlers/start.js';
import stopHandler from '../src/lib/watcher-handlers/stop.js';
import scanHandler from '../src/lib/watcher-handlers/scan.js';
import resolveTradeHandler from '../src/lib/watcher-handlers/resolve-trade.js';
import replayHandler from '../src/lib/watcher-handlers/replay.js';
import strategySummaryHandler from '../api/strategy/summary.js';
import { recordWatcherExecutionLog } from '../src/lib/watcher-logger.js';
import { marketDataGateway } from '../src/lib/market-data-gateway.js';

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
  username: string;
  full_name: string;
  token: string;
}

const PRIMARY_ADMIN: MockUser = {
  id: 'admin-profile-000',
  email: 'gaks6535@gmail.com',
  username: 'my_profile_admin',
  full_name: 'Admin My Profile',
  token: 'jwt-admin-000',
};

const USER_A: MockUser = {
  id: 'user-personal-111',
  email: 'alice.personal@example.com',
  username: 'alice_personal',
  full_name: 'Alice Personal',
  token: 'jwt-user-a-111',
};

const USER_B: MockUser = {
  id: 'user-prop-222',
  email: 'bob.prop@example.com',
  username: 'bob_propfirm',
  full_name: 'Bob PropFirm',
  token: 'jwt-user-b-222',
};

const WATCHER_A_ID = 'aaaa1111-1111-4111-8111-111111111111';
const WATCHER_B_ID = 'd17b3344-f565-44ba-99bb-54fa2008037f';
const WATCHER_ADMIN_ID = '0000aaaa-0000-4000-8000-000000000001';

const RLS_OWNED_TABLES = new Set([
  'watchers',
  'execution_logs',
  'watcher_evaluations',
  'trading_preferences',
  'prop_firm_settings',
  'account_daily_risk_states',
  'trade_learning',
]);

/**
 * In-memory PostgreSQL + Supabase RLS simulator.
 * - `createClient({ role: 'service_role' })` bypasses RLS (matching Supabase backend service role).
 * - `createClient({ role: 'authenticated', callerUserId })` enforces owner/admin RLS policies.
 */
function createMultiUserSupabase(options: {
  simulateMissingExtendedLogCols?: boolean;
  seed?: Partial<Record<string, Record<string, any>[]>>;
} = {}) {
  const store: Record<string, Record<string, any>[]> = {
    profiles: [
      { id: PRIMARY_ADMIN.id, email: PRIMARY_ADMIN.email, username: PRIMARY_ADMIN.username, full_name: PRIMARY_ADMIN.full_name, created_at: '2026-01-01T00:00:00Z' },
      { id: USER_A.id, email: USER_A.email, username: USER_A.username, full_name: USER_A.full_name, created_at: '2026-01-02T00:00:00Z' },
      { id: USER_B.id, email: USER_B.email, username: USER_B.username, full_name: USER_B.full_name, created_at: '2026-01-03T00:00:00Z' },
    ],
    app_admins: [{ user_id: PRIMARY_ADMIN.id }],
    watchers: [
      {
        id: WATCHER_ADMIN_ID,
        user_id: PRIMARY_ADMIN.id,
        selected_pair: 'XAUUSD',
        selected_timeframe: 'H4',
        strategy_id: 'strat-admin-my-profile',
        status: 'active',
        trade_status: 'WAITING',
        account_size: 99999,
        risk_percentage: 5,
        stopped_at: null,
        last_scan_at: null,
        updated_at: '2026-12-09T09:00:00.000Z',
      },
      {
        id: WATCHER_A_ID,
        user_id: USER_A.id,
        selected_pair: 'EURUSD',
        selected_timeframe: 'H1',
        strategy_id: 'strat-user-a-personal',
        status: 'active',
        trade_status: 'WAITING',
        account_size: 100,
        risk_percentage: 1,
        stopped_at: null,
        last_scan_at: null,
        updated_at: '2026-12-09T09:05:00.000Z',
      },
      {
        id: WATCHER_B_ID,
        user_id: USER_B.id,
        selected_pair: 'GBPUSD',
        selected_timeframe: 'M5',
        strategy_id: 'strat-user-b-prop',
        status: 'active',
        trade_status: 'WAITING',
        // Intentionally stale watcher column values to verify resolver uses prop_firm_settings ($5000 / 0.5%)
        account_size: 10,
        risk_percentage: 10,
        stopped_at: null,
        last_scan_at: null,
        updated_at: '2026-12-09T09:10:00.000Z',
      },
    ],
    trading_preferences: [
      {
        user_id: PRIMARY_ADMIN.id,
        account_type: 'personal|MODE:AUTO_RISK|MAXLOSS:5000|ANALYSIS:RULE_ONLY',
        capital: 'Custom',
        custom_capital: '99999',
        preferred_risk: '5%',
        risk_reward: '1:3',
        strategy_text: JSON.stringify({
          activeId: 'strat-admin-my-profile',
          strategies: [{ id: 'strat-admin-my-profile', name: 'Admin Profile Strategy', text: 'Buy order blocks only on H4' }],
        }),
      },
      {
        user_id: USER_A.id,
        account_type: 'personal|MODE:AUTO_RISK|MAXLOSS:20|ANALYSIS:RULE_ONLY',
        capital: 'Custom',
        custom_capital: '100',
        preferred_risk: '1%',
        risk_reward: '1:2',
        strategy_text: JSON.stringify({
          activeId: 'strat-user-a-personal',
          strategies: [{ id: 'strat-user-a-personal', name: 'Alice Personal Strategy', text: 'Order block + FVG intraday strategy' }],
        }),
      },
      {
        user_id: USER_B.id,
        account_type: 'prop|MODE:AUTO_RISK|MAXLOSS:250|ANALYSIS:RULE_ONLY',
        capital: 'Custom',
        custom_capital: '10',
        preferred_risk: '10%',
        risk_reward: '1:2',
        strategy_text: JSON.stringify({
          activeId: 'strat-user-b-prop',
          strategies: [{ id: 'strat-user-b-prop', name: 'Bob Prop Order Block', text: 'Bearish and bullish order blocks with displacement' }],
        }),
      },
    ],
    prop_firm_settings: [
      {
        user_id: USER_B.id,
        firm_name: 'FundingPips',
        account_phase: 'Phase 1',
        account_size: 5000,
        risk_per_trade: 0.5,
        risk_per_trade_type: 'PERCENTAGE',
        daily_loss_limit: 5,
        daily_loss_limit_type: 'PERCENTAGE',
        daily_loss_calculation_basis: 'BALANCE',
        maximum_drawdown: 10,
        drawdown_type: 'STATIC',
        profit_target: 8,
        news_restriction_enabled: false,
      },
    ],
    execution_logs: [],
    watcher_evaluations: [],
    telegram_connections: [
      { user_id: PRIMARY_ADMIN.id, connected: true, telegram_chat_id: '100001' },
      { user_id: USER_A.id, connected: true, telegram_chat_id: '200002' },
      { user_id: USER_B.id, connected: true, telegram_chat_id: '300003' },
    ],
    user_api_keys: [],
    reconciliation_alerts: [],
    system_health_logs: [],
    execution_settings: [{ key: 'global', analysis_mode: 'RULE_ONLY' }],
    completed_trades: [],
    account_daily_risk_states: [],
    trade_learning: [],
    signal_fingerprints: [],
    notification_logs: [],
    gemini_usage_logs: [],
    ...(options.seed || {}),
  };

  const users = [PRIMARY_ADMIN, USER_A, USER_B];
  let simulateMissingExtendedLogCols = Boolean(options.simulateMissingExtendedLogCols);

  function createClient(ctx: { role: 'service_role' | 'authenticated'; callerUserId?: string } = { role: 'service_role' }) {
    const isAdminCaller = Boolean(
      ctx.callerUserId &&
        (store.app_admins.some((a) => a.user_id === ctx.callerUserId) ||
          users.find((u) => u.id === ctx.callerUserId)?.email.toLowerCase() === PRIMARY_ADMIN.email)
    );

    const canAccessRow = (table: string, row: Record<string, any>) => {
      if (ctx.role === 'service_role') return true;
      if (!ctx.callerUserId) return false;
      if (isAdminCaller) return true;
      if (table === 'profiles') return row.id === ctx.callerUserId;
      if (RLS_OWNED_TABLES.has(table)) return row.user_id === ctx.callerUserId;
      return true;
    };

    const auth = {
      async getUser(token: string) {
        const found = users.find((u) => u.token === token);
        if (!found) return { data: { user: null }, error: { message: 'Invalid JWT' } };
        return { data: { user: { id: found.id, email: found.email } }, error: null };
      },
      admin: {
        async getUserById(id: string) {
          const found = users.find((u) => u.id === id);
          if (!found) return { data: { user: null }, error: { message: 'User not found' } };
          return { data: { user: { id: found.id, email: found.email } }, error: null };
        },
      },
    };

    const rpc = async (_fnName: string, _args?: Record<string, any>) => {
      return { data: { allowed: true }, error: null };
    };

    const from = (table: string) => {
      if (!store[table]) store[table] = [];

      const state = {
        op: 'select' as 'select' | 'update' | 'insert' | 'upsert' | 'delete',
        payload: null as any,
        onConflict: undefined as string | undefined,
        filters: [] as Array<(row: any) => boolean>,
        orderBy: null as { col: string; ascending: boolean } | null,
        limitCount: null as number | null,
        singleMode: null as 'maybeSingle' | 'single' | null,
        countMode: false,
      };

      const execute = async (): Promise<{ data: any; error: any; count?: number }> => {
        const rows = store[table];

        if (
          simulateMissingExtendedLogCols &&
          table === 'execution_logs' &&
          state.op === 'insert' &&
          state.payload &&
          ('execution_source' in state.payload || 'account_type' in state.payload || 'rejection_reason' in state.payload)
        ) {
          return {
            data: null,
            error: {
              code: '42703',
              message: 'column "execution_source" of relation "execution_logs" does not exist',
            },
          };
        }

        if (state.op === 'insert') {
          const items = Array.isArray(state.payload) ? state.payload : [state.payload];
          for (const item of items) {
            if (ctx.role === 'authenticated' && RLS_OWNED_TABLES.has(table) && !isAdminCaller && item.user_id !== ctx.callerUserId) {
              return { data: null, error: { code: '42501', message: 'new row violates row-level security policy' } };
            }
          }
          const inserted = items.map((item) => {
            const copy = {
              id: item.id || `${table}-${rows.length + 1}`,
              created_at: item.created_at || new Date().toISOString(),
              ...item,
            };
            rows.push(copy);
            return { ...copy };
          });
          if (state.singleMode === 'maybeSingle' || state.singleMode === 'single') {
            return { data: inserted[0] || null, error: null };
          }
          return { data: inserted, error: null };
        }

        if (state.op === 'upsert') {
          const items = Array.isArray(state.payload) ? state.payload : [state.payload];
          const conflictCols = (state.onConflict || 'id').split(',').map((s) => s.trim()).filter(Boolean);
          const out: any[] = [];
          for (const item of items) {
            if (ctx.role === 'authenticated' && RLS_OWNED_TABLES.has(table) && !isAdminCaller && item.user_id !== ctx.callerUserId) {
              return { data: null, error: { code: '42501', message: 'new row violates row-level security policy' } };
            }
            const idx = rows.findIndex((r) => conflictCols.every((c) => r[c] === item[c]));
            if (idx >= 0) {
              if (!canAccessRow(table, rows[idx])) {
                return { data: null, error: { code: '42501', message: 'row-level security policy violation' } };
              }
              rows[idx] = { ...rows[idx], ...item };
              out.push({ ...rows[idx] });
            } else {
              const inserted = { id: item.id || `${table}-${rows.length + 1}`, ...item };
              rows.push(inserted);
              out.push({ ...inserted });
            }
          }
          if (state.singleMode === 'maybeSingle' || state.singleMode === 'single') {
            return { data: out[0] || null, error: null };
          }
          return { data: out, error: null };
        }

        const matchedIndices: number[] = [];
        for (let i = 0; i < rows.length; i++) {
          if (canAccessRow(table, rows[i]) && state.filters.every((fn) => fn(rows[i]))) {
            matchedIndices.push(i);
          }
        }

        if (state.op === 'update') {
          const updated: any[] = [];
          for (const idx of matchedIndices) {
            rows[idx] = { ...rows[idx], ...state.payload };
            updated.push({ ...rows[idx] });
          }
          if (state.singleMode === 'maybeSingle') return { data: updated[0] || null, error: null };
          if (state.singleMode === 'single') {
            return { data: updated[0] || null, error: updated.length ? null : { message: 'Row not found' } };
          }
          return { data: updated, error: null };
        }

        if (state.op === 'delete') {
          const deleted: any[] = [];
          for (let i = matchedIndices.length - 1; i >= 0; i--) {
            const [removed] = rows.splice(matchedIndices[i], 1);
            deleted.unshift(removed);
          }
          return { data: deleted, error: null };
        }

        let selected = matchedIndices.map((idx) => ({ ...rows[idx] }));
        if (state.orderBy) {
          const { col, ascending } = state.orderBy;
          selected.sort((a, b) => {
            const av = a[col] ?? null;
            const bv = b[col] ?? null;
            if (av === bv) return 0;
            if (av === null) return ascending ? -1 : 1;
            if (bv === null) return ascending ? 1 : -1;
            return ascending ? (av < bv ? -1 : 1) : av > bv ? -1 : 1;
          });
        }
        const totalCount = selected.length;
        if (state.limitCount !== null) {
          selected = selected.slice(0, state.limitCount);
        }
        if (state.singleMode === 'maybeSingle') return { data: selected[0] || null, error: null };
        if (state.singleMode === 'single') {
          return { data: selected[0] || null, error: selected.length ? null : { message: 'Row not found' } };
        }
        return state.countMode ? { data: selected, error: null, count: totalCount } : { data: selected, error: null };
      };

      const builder: any = {
        select(_cols?: string, opts?: { count?: string }) {
          if (opts?.count) state.countMode = true;
          if (state.op === 'select') state.op = 'select';
          return builder;
        },
        update(patch: Record<string, any>) {
          state.op = 'update';
          state.payload = { ...patch };
          return builder;
        },
        insert(payload: any) {
          state.op = 'insert';
          state.payload = payload;
          return builder;
        },
        upsert(payload: any, opts?: { onConflict?: string }) {
          state.op = 'upsert';
          state.payload = payload;
          state.onConflict = opts?.onConflict;
          return builder;
        },
        delete() {
          state.op = 'delete';
          return builder;
        },
        eq(col: string, val: any) {
          state.filters.push((r) => r?.[col] === val);
          return builder;
        },
        neq(col: string, val: any) {
          state.filters.push((r) => r?.[col] !== val);
          return builder;
        },
        is(col: string, val: any) {
          state.filters.push((r) => (val === null ? r?.[col] == null : r?.[col] === val));
          return builder;
        },
        in(col: string, vals: any[]) {
          const set = new Set(vals || []);
          state.filters.push((r) => set.has(r?.[col]));
          return builder;
        },
        gte(col: string, val: any) {
          state.filters.push((r) => r?.[col] >= val);
          return builder;
        },
        lt(col: string, val: any) {
          state.filters.push((r) => r?.[col] < val);
          return builder;
        },
        gt(col: string, val: any) {
          state.filters.push((r) => r?.[col] > val);
          return builder;
        },
        order(col: string, opts?: { ascending?: boolean }) {
          state.orderBy = { col, ascending: opts?.ascending !== false };
          return builder;
        },
        limit(n: number) {
          state.limitCount = n;
          return builder;
        },
        maybeSingle() {
          state.singleMode = 'maybeSingle';
          return execute();
        },
        single() {
          state.singleMode = 'single';
          return execute();
        },
        then(onFulfilled: any, onRejected?: any) {
          return execute().then(onFulfilled, onRejected);
        },
      };
      return builder;
    };

    return { auth, from, rpc };
  }

  return {
    store,
    createClient,
    setSimulateMissingExtendedLogCols(flag: boolean) {
      simulateMissingExtendedLogCols = flag;
    },
  };
}

function createMockRes() {
  const result = {
    statusCode: 200,
    body: null as any,
    ended: false,
  };
  const res: any = {
    setHeader() {},
    status(code: number) {
      result.statusCode = code;
      return res;
    },
    json(payload: any) {
      result.body = payload;
      return res;
    },
    end() {
      result.ended = true;
      return res;
    },
  };
  return { res, result };
}

function buildTwelveDataCandles(basePrice: number, count: number, stepMinutes: number) {
  const nowAligned = Math.floor(Date.now() / (stepMinutes * 60_000)) * (stepMinutes * 60_000);
  const values: any[] = [];
  // Newest-first as returned by Twelve Data API
  for (let i = 0; i < count; i++) {
    const ts = new Date(nowAligned - i * stepMinutes * 60_000).toISOString().replace('T', ' ').slice(0, 19);
    const wave = Math.sin(i * 0.25) * 0.0012;
    const open = +(basePrice + wave).toFixed(5);
    const close = +(open + (i % 2 === 0 ? 0.0003 : -0.0002)).toFixed(5);
    const high = +(Math.max(open, close) + 0.0004).toFixed(5);
    const low = +(Math.min(open, close) - 0.0004).toFixed(5);
    values.push({
      datetime: ts,
      open: String(open),
      high: String(high),
      low: String(low),
      close: String(close),
      volume: '1200',
    });
  }
  return values;
}

async function withMockedMarketData<T>(fn: () => Promise<T>): Promise<T> {
  const origFetch = globalThis.fetch;
  const prevCronSecret = process.env.CRON_SECRET;
  const prevTdKey = process.env.TWELVE_DATA_API_KEY;
  const prevGlobalKill = process.env.GLOBAL_TRADING_ENABLED;
  const prevServiceRole = process.env.SUPABASE_SERVICE_ROLE_KEY;

  process.env.CRON_SECRET = 'test-cron-secret';
  process.env.TWELVE_DATA_API_KEY = 'dummy-td-key';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'dummy-service-role-key';
  delete process.env.GLOBAL_TRADING_ENABLED;

  globalThis.fetch = (async (input: any) => {
    const urlStr = typeof input === 'string' ? input : input?.url || '';
    if (urlStr.includes('api.twelvedata.com/time_series')) {
      const urlObj = new URL(urlStr);
      const symbol = urlObj.searchParams.get('symbol') || 'EUR/USD';
      const interval = urlObj.searchParams.get('interval') || '1h';
      const outputsize = Math.min(200, Number(urlObj.searchParams.get('outputsize') || '120'));
      const basePrice = symbol.includes('XAU') ? 2650 : symbol.includes('GBP') ? 1.303 : 1.085;
      const stepMins = interval === '5min' ? 5 : interval === '15min' ? 15 : interval === '4h' ? 240 : 60;
      const payload = {
        meta: { symbol, interval },
        values: buildTwelveDataCandles(basePrice, outputsize, stepMins),
        status: 'ok',
      };
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'content-type': 'application/json', 'api-credits-used': '1', 'api-credits-left': '790' },
      });
    }
    if (urlStr.includes('api.twelvedata.com/quote') || urlStr.includes('api.twelvedata.com/price')) {
      const payload = { symbol: 'GBP/USD', bid: '1.30300', ask: '1.30312', price: '1.30306', timestamp: Math.floor(Date.now() / 1000) };
      return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as any;

  marketDataGateway.resetHealth();

  try {
    return await fn();
  } finally {
    globalThis.fetch = origFetch;
    if (prevCronSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = prevCronSecret;
    if (prevTdKey === undefined) delete process.env.TWELVE_DATA_API_KEY;
    else process.env.TWELVE_DATA_API_KEY = prevTdKey;
    if (prevGlobalKill !== undefined) process.env.GLOBAL_TRADING_ENABLED = prevGlobalKill;
    if (prevServiceRole === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = prevServiceRole;
  }
}

// ---------------------------------------------------------------------------
// 1. Cron service-role fail-closed + global multi-user active watcher discovery
// ---------------------------------------------------------------------------
test('1. Cron fails closed without SUPABASE_SERVICE_ROLE_KEY and discovers all users active watchers via service role', async () => {
  const prevServiceRole = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const prevCronSecret = process.env.CRON_SECRET;
  const prevViteUrl = process.env.VITE_SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  process.env.VITE_SUPABASE_URL = 'https://wkujrqmxivljnuvumfau.supabase.co';
  process.env.CRON_SECRET = 'test-cron-secret';

  try {
    const missingKeyRes = createMockRes();
    await cronHandler(
      { method: 'POST', headers: { authorization: 'Bearer test-cron-secret' } },
      missingKeyRes.res
    );
    assert.equal(missingKeyRes.result.statusCode, 500);
    assert.equal(missingKeyRes.result.body.error, 'SUPABASE_SERVICE_ROLE_KEY_MISSING');
  } finally {
    if (prevServiceRole !== undefined) process.env.SUPABASE_SERVICE_ROLE_KEY = prevServiceRole;
    if (prevCronSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = prevCronSecret;
    if (prevViteUrl === undefined) delete process.env.VITE_SUPABASE_URL;
    else process.env.VITE_SUPABASE_URL = prevViteUrl;
  }

  await withMockedMarketData(async () => {
    const db = createMultiUserSupabase();
    const serviceClient = db.createClient({ role: 'service_role' });
    // Keep only User A (Personal) and User B (Prop Firm) active to test pure multi-user discovery
    db.store.watchers = db.store.watchers.filter((w) => w.id !== WATCHER_ADMIN_ID);

    const cronRes = createMockRes();
    await cronHandler(
      { method: 'POST', headers: { authorization: 'Bearer test-cron-secret' } },
      cronRes.res,
      serviceClient
    );

    assert.equal(cronRes.result.statusCode, 200);
    assert.equal(cronRes.result.body.success, true);
    assert.equal(cronRes.result.body.processed, 2);

    const logWatcherIds = new Set(db.store.execution_logs.map((l) => l.watcher_id));
    assert.equal(logWatcherIds.has(WATCHER_A_ID), true, 'Expected cron to discover and log User A watcher');
    assert.equal(logWatcherIds.has(WATCHER_B_ID), true, 'Expected cron to discover and log User B watcher');
  });
});

// ---------------------------------------------------------------------------
// 2. Ownership & Authoritative Account Config Isolation (no "My Profile" fallback)
// ---------------------------------------------------------------------------
test('2. Cron binds each watcher strictly to watcher.user_id account & strategy config (never Admin My Profile)', async () => {
  await withMockedMarketData(async () => {
    const db = createMultiUserSupabase();
    const serviceClient = db.createClient({ role: 'service_role' });

    const cronRes = createMockRes();
    await cronHandler(
      { method: 'POST', headers: { authorization: 'Bearer test-cron-secret' } },
      cronRes.res,
      serviceClient
    );

    assert.equal(cronRes.result.statusCode, 200);
    assert.equal(cronRes.result.body.processed, 3);

    const watcherA = db.store.watchers.find((w) => w.id === WATCHER_A_ID)!;
    const watcherB = db.store.watchers.find((w) => w.id === WATCHER_B_ID)!;
    const watcherAdmin = db.store.watchers.find((w) => w.id === WATCHER_ADMIN_ID)!;

    assert.equal(watcherA.account_size, 100);
    assert.equal(watcherA.risk_percentage, 1);

    // User B had stale watcher columns (10 / 10%) -> cron synced Prop Firm FundingPips ($5000 / 0.5%)
    assert.equal(watcherB.account_size, 5000);
    assert.equal(watcherB.risk_percentage, 0.5);

    // Admin My Profile remains untouched at $99,999 / 5%
    assert.equal(watcherAdmin.account_size, 99999);
    assert.equal(watcherAdmin.risk_percentage, 5);
  });
});

// ---------------------------------------------------------------------------
// 3. Structured execution_logs fields + legacy column fallback & Admin reconstruction
// ---------------------------------------------------------------------------
test('3. Execution logs capture full owner metadata and reconstruct cleanly even before SQL migration', async () => {
  await withMockedMarketData(async () => {
    const db = createMultiUserSupabase();
    const serviceClient = db.createClient({ role: 'service_role' });

    const cronRes = createMockRes();
    await cronHandler(
      { method: 'POST', headers: { authorization: 'Bearer test-cron-secret' } },
      cronRes.res,
      serviceClient
    );
    assert.equal(cronRes.result.statusCode, 200);

    const logA = db.store.execution_logs.find((l) => l.watcher_id === WATCHER_A_ID)!;
    const logB = db.store.execution_logs.find((l) => l.watcher_id === WATCHER_B_ID)!;

    assert.ok(logA, 'Expected structured execution log for User A');
    assert.equal(logA.user_id, USER_A.id);
    assert.equal(logA.account_type, 'PERSONAL');
    assert.equal(logA.pair, 'EURUSD');
    assert.equal(logA.timeframe, 'H1');
    assert.equal(logA.execution_source, 'cron');
    assert.ok(logA.branch);
    assert.ok(logA.result);

    assert.ok(logB, 'Expected structured execution log for User B');
    assert.equal(logB.user_id, USER_B.id);
    assert.equal(logB.account_type, 'PROP_FIRM');
    assert.equal(logB.pair, 'GBPUSD');
    assert.equal(logB.timeframe, 'M5');
    assert.equal(logB.execution_source, 'cron');
    assert.ok(logB.branch);
    assert.ok(logB.result);

    // Test legacy schema fallback (42703) when SQL migration hasn't added extended columns yet
    db.setSimulateMissingExtendedLogCols(true);
    const fallbackOk = await recordWatcherExecutionLog(serviceClient, {
      watcherId: WATCHER_B_ID,
      userId: USER_B.id,
      accountType: 'PROP_FIRM',
      symbol: 'GBPUSD',
      timeframe: 'M5',
      executionSource: 'manual',
      branch: 'WAITING',
      result: 'NO_NEW_CANDLE',
      rejectionReason: 'Waiting for next M5 candle close',
    });
    assert.equal(fallbackOk, true);

    const logsRes = createMockRes();
    await adminHandler(
      {
        method: 'GET',
        url: `/api/admin/logs?watcherId=${WATCHER_B_ID}&executionSource=manual`,
        headers: { authorization: `Bearer ${PRIMARY_ADMIN.token}` },
      },
      logsRes.res,
      serviceClient
    );
    assert.equal(logsRes.result.statusCode, 200);
    const manualLog = logsRes.result.body.logs[0];
    assert.equal(manualLog.watcher_id, WATCHER_B_ID);
    assert.equal(manualLog.user_id, USER_B.id);
    assert.equal(manualLog.user_email, USER_B.email);
    assert.equal(manualLog.account_type, 'PROP_FIRM');
    assert.equal(manualLog.execution_source, 'manual');
    assert.equal(manualLog.branch, 'WAITING');
  });
});

// ---------------------------------------------------------------------------
// 4. Cross-user handler blocks (403) + Simulated RLS data isolation
// ---------------------------------------------------------------------------
test('4. Non-admin users are blocked cross-user (403) across all watcher handlers and isolated under RLS', async () => {
  await withMockedMarketData(async () => {
    const db = createMultiUserSupabase();
    const serviceClient = db.createClient({ role: 'service_role' });
    // Put User B watcher into ACTIVE state temporarily so resolve-trade reaches ownership check rather than state error
    const watcherB = db.store.watchers.find((w) => w.id === WATCHER_B_ID)!;

    // 4a. User A calling /api/watcher/scan on User B's watcherId -> 403
    const scanCross = createMockRes();
    await scanHandler(
      {
        method: 'POST',
        url: '/api/watcher/scan',
        headers: { authorization: `Bearer ${USER_A.token}` },
        body: { watcherId: WATCHER_B_ID },
      },
      scanCross.res,
      serviceClient
    );
    assert.equal(scanCross.result.statusCode, 403);

    // 4b. User A calling /api/watcher/start with body.userId = USER_B.id -> 403
    const startCross = createMockRes();
    await startHandler(
      {
        method: 'POST',
        url: '/api/watcher/start',
        headers: { authorization: `Bearer ${USER_A.token}` },
        body: { userId: USER_B.id, selectedPair: 'GBPUSD', selectedTimeframe: 'M5' },
      },
      startCross.res,
      serviceClient
    );
    assert.equal(startCross.result.statusCode, 403);

    // 4c. User A calling /api/watcher/stop on User B's watcherId -> 403
    const stopCross = createMockRes();
    await stopHandler(
      {
        method: 'POST',
        url: '/api/watcher/stop',
        headers: { authorization: `Bearer ${USER_A.token}` },
        body: { watcherId: WATCHER_B_ID },
      },
      stopCross.res,
      serviceClient
    );
    assert.equal(stopCross.result.statusCode, 403);

    // 4d. User A calling /api/watcher/resolve-trade on User B's watcherId -> 403
    watcherB.trade_status = 'ACTIVE';
    const resolveCross = createMockRes();
    await resolveTradeHandler(
      {
        method: 'POST',
        url: '/api/watcher/resolve-trade',
        headers: { authorization: `Bearer ${USER_A.token}` },
        body: { watcherId: WATCHER_B_ID, resolutionType: 'BREAKEVEN' },
      },
      resolveCross.res,
      serviceClient
    );
    assert.equal(resolveCross.result.statusCode, 403);
    watcherB.trade_status = 'WAITING';

    // 4e. User A calling /api/watcher/replay on User B's watcherId -> 403
    const replayCross = createMockRes();
    await replayHandler(
      {
        method: 'POST',
        url: '/api/watcher/replay',
        headers: { authorization: `Bearer ${USER_A.token}` },
        body: { watcher_id: WATCHER_B_ID },
      },
      replayCross.res,
      serviceClient
    );
    assert.equal(replayCross.result.statusCode, 403);

    // 4f. Simulated RLS: User A authenticated client cannot see User B's rows
    db.store.execution_logs.push({
      id: 'log-b-secret',
      watcher_id: WATCHER_B_ID,
      user_id: USER_B.id,
      pair: 'GBPUSD',
      timeframe: 'M5',
      account_type: 'PROP_FIRM',
      execution_source: 'cron',
      branch: 'WAITING',
      result: 'NO_TRADE',
      run_time: new Date().toISOString(),
    });
    const userARlsClient = db.createClient({ role: 'authenticated', callerUserId: USER_A.id });
    const { data: rlsWatchers } = await userARlsClient.from('watchers').select('*');
    const { data: rlsLogs } = await userARlsClient.from('execution_logs').select('*');
    const { data: rlsProp } = await userARlsClient.from('prop_firm_settings').select('*');

    assert.equal(rlsWatchers.every((w: any) => w.user_id === USER_A.id), true);
    assert.equal(rlsWatchers.some((w: any) => w.id === WATCHER_B_ID), false);
    assert.equal(rlsLogs.length, 0);
    assert.equal(rlsProp.length, 0);
  });
});

// ---------------------------------------------------------------------------
// 5. Admin visibility, filtering & control without cross-user contamination
// ---------------------------------------------------------------------------
test('5. Admin sees all users watchers, inspector account config, and filtered logs by userId/watcherId', async () => {
  await withMockedMarketData(async () => {
    const db = createMultiUserSupabase();
    const serviceClient = db.createClient({ role: 'service_role' });

    // Seed cron run so logs exist for both User A and User B
    const cronRes = createMockRes();
    await cronHandler(
      { method: 'POST', headers: { authorization: 'Bearer test-cron-secret' } },
      cronRes.res,
      serviceClient
    );
    assert.equal(cronRes.result.statusCode, 200);

    // 5a. /api/admin/inspector/watcher-details for User B's watcher
    const detailsRes = createMockRes();
    await adminHandler(
      {
        method: 'GET',
        url: `/api/admin/inspector/watcher-details?watcherId=${WATCHER_B_ID}`,
        headers: { authorization: `Bearer ${PRIMARY_ADMIN.token}` },
      },
      detailsRes.res,
      serviceClient
    );
    assert.equal(detailsRes.result.statusCode, 200);
    assert.equal(detailsRes.result.body.owner.id, USER_B.id);
    assert.equal(detailsRes.result.body.owner.email, USER_B.email);
    assert.equal(detailsRes.result.body.account_config.accountType, 'prop');
    assert.equal(detailsRes.result.body.account_config.accountSize, 5000);
    assert.equal(detailsRes.result.body.account_config.firmName, 'FundingPips');
    assert.equal(detailsRes.result.body.execution_logs.every((l: any) => l.user_id === USER_B.id), true);

    // 5a-2. /api/admin/watchers & /api/admin/signals & /api/admin/explainability attribution
    const allWatchersRes = createMockRes();
    await adminHandler(
      {
        method: 'GET',
        url: '/api/admin/watchers',
        headers: { authorization: `Bearer ${PRIMARY_ADMIN.token}` },
      },
      allWatchersRes.res,
      serviceClient
    );
    assert.equal(allWatchersRes.result.statusCode, 200);
    assert.equal(allWatchersRes.result.body.watchers.length, 3);
    assert.equal(allWatchersRes.result.body.watchers.find((w: any) => w.id === WATCHER_B_ID)?.email, USER_B.email);

    const explainBRes = createMockRes();
    await adminHandler(
      {
        method: 'GET',
        url: `/api/admin/explainability?userId=${USER_B.id}`,
        headers: { authorization: `Bearer ${PRIMARY_ADMIN.token}` },
      },
      explainBRes.res,
      serviceClient
    );
    assert.equal(explainBRes.result.statusCode, 200);
    assert.equal(explainBRes.result.body.logs.every((l: any) => l.user_id === USER_B.id), true);

    // 5b. /api/admin/logs?userId=<USER_B.id> shows only User B's logs
    const logsBRes = createMockRes();
    await adminHandler(
      {
        method: 'GET',
        url: `/api/admin/logs?userId=${USER_B.id}`,
        headers: { authorization: `Bearer ${PRIMARY_ADMIN.token}` },
      },
      logsBRes.res,
      serviceClient
    );
    assert.equal(logsBRes.result.statusCode, 200);
    assert.ok(logsBRes.result.body.logs.length >= 1);
    assert.equal(logsBRes.result.body.logs.every((l: any) => l.user_id === USER_B.id && l.user_email === USER_B.email), true);

    // 5c. Admin stops User B's watcher without touching User A's watcher
    const stopBRes = createMockRes();
    await adminHandler(
      {
        method: 'POST',
        url: '/api/admin/watchers/action',
        headers: { authorization: `Bearer ${PRIMARY_ADMIN.token}` },
        body: { watcherId: WATCHER_B_ID, action: 'stop' },
      },
      stopBRes.res,
      serviceClient
    );
    assert.equal(stopBRes.result.statusCode, 200);
    assert.equal(db.store.watchers.find((w) => w.id === WATCHER_B_ID)!.status, 'stopped');
    assert.equal(db.store.watchers.find((w) => w.id === WATCHER_A_ID)!.status, 'active');
  });
});

// ---------------------------------------------------------------------------
// 6. Isolated fault tolerance: failure on User B does not stop User A
// ---------------------------------------------------------------------------
test('6. Failure in User B watcher logs under User B and never halts or corrupts User A execution', async () => {
  await withMockedMarketData(async () => {
    const db = createMultiUserSupabase();
    // Break User B's prop_firm_settings while keeping USER_B on prop account_type
    db.store.prop_firm_settings = [];
    const serviceClient = db.createClient({ role: 'service_role' });

    const cronRes = createMockRes();
    await cronHandler(
      { method: 'POST', headers: { authorization: 'Bearer test-cron-secret' } },
      cronRes.res,
      serviceClient
    );
    assert.equal(cronRes.result.statusCode, 200);

    const logB = db.store.execution_logs.find((l) => l.watcher_id === WATCHER_B_ID);
    const logA = db.store.execution_logs.find((l) => l.watcher_id === WATCHER_A_ID);

    assert.ok(logB, 'Expected error/rejection log under User B watcher');
    assert.equal(logB!.user_id, USER_B.id);
    assert.equal(logB!.branch, 'INVALID_ACCOUNT_CONFIG');

    assert.ok(logA, 'User A watcher must continue executing independently in same cron cycle');
    assert.equal(logA!.user_id, USER_A.id);
    assert.equal(logA!.account_type, 'PERSONAL');
    assert.notEqual(logA!.branch, 'INVALID_ACCOUNT_CONFIG');
  });
});

// ---------------------------------------------------------------------------
// 7. Admin manual scan & force_scan attribute strictly to watcher owner (User B)
// ---------------------------------------------------------------------------
test('7. Admin manual scan and force_scan on User B watcher execute under User B Prop Firm config (never My Profile)', async () => {
  await withMockedMarketData(async () => {
    const db = createMultiUserSupabase();
    const serviceClient = db.createClient({ role: 'service_role' });

    // 7a. Direct /api/watcher/scan by Admin on WATCHER_B_ID
    const manualRes = createMockRes();
    await scanHandler(
      {
        method: 'POST',
        url: '/api/watcher/scan',
        headers: { authorization: `Bearer ${PRIMARY_ADMIN.token}` },
        body: { watcherId: WATCHER_B_ID },
      },
      manualRes.res,
      serviceClient
    );
    assert.equal(manualRes.result.statusCode, 200);
    assert.equal(manualRes.result.body.success, true);
    assert.equal(manualRes.result.body.data.watcher_id, WATCHER_B_ID);
    assert.equal(manualRes.result.body.data.user_id, USER_B.id);
    assert.equal(manualRes.result.body.data.account_type, 'PROP_FIRM');

    // 7b. Admin /api/admin/watchers/action { action: 'force_scan', watcherId: WATCHER_B_ID }
    const forceRes = createMockRes();
    await adminHandler(
      {
        method: 'POST',
        url: '/api/admin/watchers/action',
        headers: { authorization: `Bearer ${PRIMARY_ADMIN.token}` },
        body: { action: 'force_scan', watcherId: WATCHER_B_ID },
      },
      forceRes.res,
      serviceClient
    );
    assert.equal(forceRes.result.statusCode, 200);
    assert.equal(forceRes.result.body.success, true);
    assert.equal(forceRes.result.body.watcher_id, WATCHER_B_ID);
    assert.equal(forceRes.result.body.user_id, USER_B.id);
    assert.equal(forceRes.result.body.account_type, 'PROP_FIRM');

    const manualLogs = db.store.execution_logs.filter(
      (l) => l.watcher_id === WATCHER_B_ID && l.execution_source === 'manual'
    );
    assert.ok(manualLogs.length >= 2, 'Expected both manual and force_scan entries logged under User B');
    assert.equal(manualLogs.every((l) => l.user_id === USER_B.id && l.account_type === 'PROP_FIRM'), true);
    assert.equal(db.store.execution_logs.some((l) => l.watcher_id === WATCHER_B_ID && l.user_id === PRIMARY_ADMIN.id), false);
  });
});

// ---------------------------------------------------------------------------
// 8. Unauthenticated requests, body.userId anti-spoofing & SQL migration invariants
// ---------------------------------------------------------------------------
test('8. Enforces 401/403 anti-spoofing across handlers + verifies migration RLS policies and clean JS shadow removal', async () => {
  const db = createMultiUserSupabase();
  const serviceClient = db.createClient({ role: 'service_role' });

  // Unauthenticated checks (401)
  for (const [label, fn, body] of [
    ['scan', scanHandler, { watcherId: WATCHER_B_ID }],
    ['start', startHandler, { userId: USER_B.id, selectedPair: 'GBPUSD' }],
    ['stop', stopHandler, { watcherId: WATCHER_B_ID }],
    ['resolve-trade', resolveTradeHandler, { watcherId: WATCHER_B_ID }],
    ['replay', replayHandler, { watcher_id: WATCHER_B_ID }],
    ['strategy-summary', strategySummaryHandler, { strategyText: 'Order block', userId: USER_B.id }],
  ] as const) {
    const r = createMockRes();
    await fn({ method: 'POST', headers: {}, body } as any, r.res, serviceClient);
    assert.equal(r.result.statusCode, 401, `Expected 401 for unauthenticated ${label}`);
  }

  // Spoofed body.userId mismatch when authenticated as User A targeting User A's watcher -> 400/403
  const mismatchScan = createMockRes();
  await scanHandler(
    {
      method: 'POST',
      url: '/api/watcher/scan',
      headers: { authorization: `Bearer ${USER_A.token}` },
      body: { watcherId: WATCHER_A_ID, userId: USER_B.id },
    },
    mismatchScan.res,
    serviceClient
  );
  assert.equal(mismatchScan.result.statusCode, 400);

  // Verify SQL migration file & absence of deleted JS shadows
  const root = process.cwd();
  const migrationPath = path.join(root, 'supabase', 'migration_cross_user_watcher_isolation.sql');
  assert.equal(fs.existsSync(migrationPath), true, 'Expected supabase/migration_cross_user_watcher_isolation.sql to exist');
  const sql = fs.readFileSync(migrationPath, 'utf8');
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.is_admin\(\)/);
  assert.match(sql, /Service role full access on execution_logs/);
  assert.match(sql, /Service role full access on watchers/);
  assert.match(sql, /Admin can select all prop firm settings/);
  assert.match(sql, /ALTER TABLE public\.execution_logs ENABLE ROW LEVEL SECURITY/);

  assert.equal(fs.existsSync(path.join(root, 'src/lib/watcher-logger.js')), false, 'Stale watcher-logger.js shadow must stay removed');
  assert.equal(fs.existsSync(path.join(root, 'src/lib/watcher-handlers/replay.js')), false, 'Stale replay.js shadow must stay removed');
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
  console.log(`\nSummary: ${passed}/${tests.length} cross-user watcher isolation tests passed.`);
  if (passed !== tests.length) process.exit(1);
}

run();
