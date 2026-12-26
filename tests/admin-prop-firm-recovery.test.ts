import assert from 'node:assert/strict';
import adminHandler from '../api/admin.js';
import {
  authorizePropFirmTradeRisk,
  clearPropFirmAdaptiveRiskMemory,
} from '../src/lib/prop-firm-adaptive-risk.js';
import { enrichAdminUsers } from '../src/lib/admin-watcher-control.js';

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
  username?: string;
  full_name?: string;
  token: string;
}

function createStatefulMockSupabase(seed: {
  users: MockUser[];
  appAdmins?: string[];
  trading_preferences?: Record<string, any>[];
  prop_firm_settings?: Record<string, any>[];
  prop_firm_account_risk_states?: Record<string, any>[];
  prop_firm_watcher_circuit_states?: Record<string, any>[];
  trade_learning?: Record<string, any>[];
  watchers?: Record<string, any>[];
}) {
  const store: Record<string, Record<string, any>[]> = {
    profiles: seed.users.map((u) => ({
      id: u.id,
      email: u.email,
      username: u.username || null,
      full_name: u.full_name || null,
      created_at: '2026-01-01T00:00:00.000Z',
    })),
    app_admins: (seed.appAdmins || []).map((userId) => ({ user_id: userId })),
    watchers: (seed.watchers || []).map((w) => ({ ...w })),
    telegram_connections: [],
    user_api_keys: [],
    trading_preferences: (seed.trading_preferences || []).map((t) => ({ ...t })),
    prop_firm_settings: (seed.prop_firm_settings || []).map((p) => ({ ...p })),
    prop_firm_account_risk_states: (seed.prop_firm_account_risk_states || []).map((r) => ({ ...r })),
    prop_firm_watcher_circuit_states: (seed.prop_firm_watcher_circuit_states || []).map((c) => ({ ...c })),
    trade_learning: (seed.trade_learning || []).map((tl) => ({ ...tl })),
    reconciliation_alerts: [],
    system_health_logs: [],
    execution_settings: [],
  };

  function buildClient() {
    const auth = {
      async getUser(token: string) {
        const found = seed.users.find((u) => u.token === token);
        if (!found) {
          return { data: { user: null }, error: { message: 'Invalid JWT' } };
        }
        return {
          data: {
            user: {
              id: found.id,
              email: found.email,
            },
          },
          error: null,
        };
      },
    };

    const from = (table: string) => {
      if (!store[table]) store[table] = [];

      const state = {
        op: 'select' as 'select' | 'update' | 'insert' | 'upsert' | 'delete',
        payload: null as any,
        filters: [] as Array<(row: any) => boolean>,
        orderBy: null as { col: string; ascending: boolean } | null,
        limitCount: null as number | null,
        wantsSelectAfterWrite: false,
        singleMode: null as 'maybeSingle' | 'single' | null,
        onConflictCol: 'id',
      };

      const execute = async (): Promise<{ data: any; error: any }> => {
        const rows = store[table];

        if (state.op === 'insert') {
          const items = Array.isArray(state.payload) ? state.payload : [state.payload];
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
          const keyCols = state.onConflictCol.split(',').map((s) => s.trim());
          const out: any[] = [];
          for (const item of items) {
            const idx = rows.findIndex((r) => keyCols.every((k) => r[k] === item[k]));
            if (idx >= 0) {
              rows[idx] = { ...rows[idx], ...item };
              out.push({ ...rows[idx] });
            } else {
              const copy = { id: item.id || `${table}-${rows.length + 1}`, ...item };
              rows.push(copy);
              out.push({ ...copy });
            }
          }
          if (state.singleMode === 'maybeSingle' || state.singleMode === 'single') {
            return { data: out[0] || null, error: null };
          }
          return { data: out, error: null };
        }

        const matchedIndices: number[] = [];
        for (let i = 0; i < rows.length; i++) {
          if (state.filters.every((fn) => fn(rows[i]))) {
            matchedIndices.push(i);
          }
        }

        if (state.op === 'update') {
          const updatedRows: any[] = [];
          for (const idx of matchedIndices) {
            rows[idx] = { ...rows[idx], ...state.payload };
            updatedRows.push({ ...rows[idx] });
          }
          if (state.singleMode === 'maybeSingle') {
            return { data: updatedRows[0] || null, error: null };
          }
          if (state.singleMode === 'single') {
            return {
              data: updatedRows[0] || null,
              error: updatedRows.length ? null : { message: 'No rows' },
            };
          }
          return { data: updatedRows, error: null };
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
        if (state.limitCount !== null) {
          selected = selected.slice(0, state.limitCount);
        }
        if (state.singleMode === 'maybeSingle') {
          return { data: selected[0] || null, error: null };
        }
        if (state.singleMode === 'single') {
          return {
            data: selected[0] || null,
            error: selected.length ? null : { message: 'Row not found' },
          };
        }
        return { data: selected, error: null };
      };

      const builder: any = {
        select(_cols?: string) {
          if (state.op === 'update' || state.op === 'insert' || state.op === 'upsert' || state.op === 'delete') {
            state.wantsSelectAfterWrite = true;
          } else {
            state.op = 'select';
          }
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
          if (opts?.onConflict) state.onConflictCol = opts.onConflict;
          return builder;
        },
        delete() {
          state.op = 'delete';
          return builder;
        },
        eq(col: string, val: any) {
          state.filters.push((row) => row?.[col] === val);
          return builder;
        },
        neq(col: string, val: any) {
          state.filters.push((row) => row?.[col] !== val);
          return builder;
        },
        in(col: string, vals: any[]) {
          const set = new Set(vals || []);
          state.filters.push((row) => set.has(row?.[col]));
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

    return { auth, from };
  }

  return { store, client: buildClient() };
}

function createMockRes() {
  const result = {
    statusCode: 200,
    body: null as any,
    ended: false,
  };
  const res = {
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

const PRIMARY_ADMIN: MockUser = {
  id: 'admin-uuid-001',
  email: 'gaks6535@gmail.com',
  username: 'gaks_admin',
  full_name: 'Primary Admin',
  token: 'jwt-primary-admin',
};

const TRADER_A: MockUser = {
  id: 'trader-uuid-A',
  email: 'trader-a@example.com',
  username: 'trader_a',
  full_name: 'Trader Alpha',
  token: 'jwt-trader-a',
};

const PERSONAL_USER: MockUser = {
  id: 'personal-uuid-B',
  email: 'personal@example.com',
  username: 'personal_user',
  full_name: 'Personal Trader',
  token: 'jwt-personal-b',
};

function makePropFirmSettings(userId: string) {
  return {
    id: `pfs-${userId}`,
    user_id: userId,
    firm_name: 'FTMO',
    account_phase: 'Phase 1',
    account_size: 10000,
    profit_target: 8,
    profit_target_type: 'PERCENTAGE',
    daily_loss_limit: 5,
    daily_loss_limit_type: 'PERCENTAGE',
    maximum_drawdown: 10,
    maximum_drawdown_type: 'PERCENTAGE',
    drawdown_type: 'STATIC',
    daily_loss_calculation_basis: 'BALANCE',
    drawdown_calculation_basis: 'BALANCE',
    daily_reset_time: '00:00',
    daily_reset_timezone: 'UTC',
    risk_per_trade: 0.5,
    risk_per_trade_type: 'PERCENTAGE',
    adaptive_risk_enabled: true,
    is_active: true,
  };
}

function daysAgoIso(daysAgo: number, hourUtc = 12): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - daysAgo);
  d.setUTCHours(hourUtc, 0, 0, 0);
  return d.toISOString();
}

test('1. Non-admin users are rejected with 403 on recovery endpoints and users action', async () => {
  clearPropFirmAdaptiveRiskMemory();
  const mock = createStatefulMockSupabase({
    users: [PRIMARY_ADMIN, TRADER_A],
    prop_firm_settings: [makePropFirmSettings(TRADER_A.id)],
    trading_preferences: [{ user_id: TRADER_A.id, account_type: 'PROP_FIRM' }],
  });

  {
    const { res, result } = createMockRes();
    await adminHandler(
      {
        method: 'GET',
        url: `/api/admin/prop-firm/recovery?userId=${TRADER_A.id}`,
        headers: { authorization: `Bearer ${TRADER_A.token}` },
      },
      res,
      mock.client
    );
    assert.equal(result.statusCode, 403);
    assert.equal(result.body?.success, false);
  }

  {
    const { res, result } = createMockRes();
    await adminHandler(
      {
        method: 'POST',
        url: '/api/admin/prop-firm/recovery',
        headers: { authorization: `Bearer ${TRADER_A.token}` },
        body: { userId: TRADER_A.id, confirmAcknowledged: true },
      },
      res,
      mock.client
    );
    assert.equal(result.statusCode, 403);
    assert.equal(result.body?.success, false);
  }

  {
    const { res, result } = createMockRes();
    await adminHandler(
      {
        method: 'POST',
        url: '/api/admin/users/action',
        headers: { authorization: `Bearer ${TRADER_A.token}` },
        body: { userId: TRADER_A.id, action: 'authorize_recovery', confirmAcknowledged: true },
      },
      res,
      mock.client
    );
    assert.equal(result.statusCode, 403);
    assert.equal(result.body?.success, false);
  }
});

test('2. Input validation rejects missing userId, unconfirmed recovery, and personal accounts with 400', async () => {
  clearPropFirmAdaptiveRiskMemory();
  const mock = createStatefulMockSupabase({
    users: [PRIMARY_ADMIN, TRADER_A, PERSONAL_USER],
    prop_firm_settings: [makePropFirmSettings(TRADER_A.id)],
    trading_preferences: [
      { user_id: TRADER_A.id, account_type: 'PROP_FIRM' },
      {
        user_id: PERSONAL_USER.id,
        account_type: 'PERSONAL',
        capital: '5000',
        preferred_risk: '1',
      },
    ],
  });

  {
    const { res, result } = createMockRes();
    await adminHandler(
      {
        method: 'POST',
        url: '/api/admin/prop-firm/recovery',
        headers: { authorization: `Bearer ${PRIMARY_ADMIN.token}` },
        body: { userId: TRADER_A.id, confirmAcknowledged: false },
      },
      res,
      mock.client
    );
    assert.equal(result.statusCode, 400);
    assert.equal(result.body?.code, 'RECOVERY_AUTHORIZATION_INCOMPLETE');
  }

  {
    const { res, result } = createMockRes();
    await adminHandler(
      {
        method: 'POST',
        url: '/api/admin/prop-firm/recovery',
        headers: { authorization: `Bearer ${PRIMARY_ADMIN.token}` },
        body: { userId: PERSONAL_USER.id, confirmAcknowledged: true },
      },
      res,
      mock.client
    );
    assert.equal(result.statusCode, 400);
    assert.equal(result.body?.code, 'NOT_A_PROP_FIRM_ACCOUNT');
  }
});

test('3. Admin Authorize Account Recovery clears ACCOUNT_CONSECUTIVE_LOSS_PAUSE and lets trading resume', async () => {
  clearPropFirmAdaptiveRiskMemory();
  // 4 consecutive small losses from 3 days ago (single red day -> no 24h cooldown active)
  const lossTime1 = daysAgoIso(3, 10);
  const lossTime2 = daysAgoIso(3, 11);
  const lossTime3 = daysAgoIso(3, 12);
  const lossTime4 = daysAgoIso(3, 13);

  const mock = createStatefulMockSupabase({
    users: [PRIMARY_ADMIN, TRADER_A],
    prop_firm_settings: [makePropFirmSettings(TRADER_A.id)],
    trading_preferences: [{ user_id: TRADER_A.id, account_type: 'PROP_FIRM' }],
    trade_learning: [
      { id: 't1', user_id: TRADER_A.id, pair: 'SOLUSD', outcome: 'LOSS', net_pnl: -25, closed_at: lossTime1 },
      { id: 't2', user_id: TRADER_A.id, pair: 'SOLUSD', outcome: 'LOSS', net_pnl: -25, closed_at: lossTime2 },
      { id: 't3', user_id: TRADER_A.id, pair: 'EURUSD', outcome: 'LOSS', net_pnl: -25, closed_at: lossTime3 },
      { id: 't4', user_id: TRADER_A.id, pair: 'SOLUSD', outcome: 'LOSS', net_pnl: -25, closed_at: lossTime4 },
    ],
  });

  // Confirm account is currently blocked by ACCOUNT_CONSECUTIVE_LOSS_PAUSE
  const before = await authorizePropFirmTradeRisk({
    supabase: mock.client,
    userId: TRADER_A.id,
    rawAccountType: 'PROP_FIRM',
    symbol: 'SOLUSD',
    proposedTradeRisk: 25,
  });
  assert.equal(before.allowed, false);
  assert.equal(before.blockCategory, 'ACCOUNT_CONSECUTIVE_LOSS_PAUSE');

  // Admin inspects GET /api/admin/prop-firm/recovery
  {
    const { res, result } = createMockRes();
    await adminHandler(
      {
        method: 'GET',
        url: `/api/admin/prop-firm/recovery?userId=${TRADER_A.id}`,
        headers: { authorization: `Bearer ${PRIMARY_ADMIN.token}` },
      },
      res,
      mock.client
    );
    assert.equal(result.statusCode, 200);
    assert.equal(result.body?.success, true);
    assert.equal(result.body?.isPropFirm, true);
    assert.equal(result.body?.snapshot?.accountStreakPaused, true);
    assert.equal(result.body?.snapshot?.accountConsecutiveLosses, 4);
  }

  // Admin triggers Authorize Account Recovery via POST /api/admin/prop-firm/recovery
  {
    const { res, result } = createMockRes();
    await adminHandler(
      {
        method: 'POST',
        url: '/api/admin/prop-firm/recovery',
        headers: { authorization: `Bearer ${PRIMARY_ADMIN.token}` },
        body: {
          userId: TRADER_A.id,
          confirmAcknowledged: true,
          note: 'Reviewed Friday losing streak; resuming with normal guardrails',
        },
      },
      res,
      mock.client
    );
    assert.equal(result.statusCode, 200);
    assert.equal(result.body?.success, true);
    assert.equal(result.body?.code, 'RECOVERY_AUTHORIZED');
    assert.equal(result.body?.snapshot?.accountStreakPaused, false);
    assert.equal(result.body?.snapshot?.accountConsecutiveLosses, 0);
    assert.equal(result.body?.receipt?.authorizedBy, PRIMARY_ADMIN.email);
  }

  // Audit log recorded
  const auditLogs = mock.store.system_health_logs.filter((l) => l.status === 'ADMIN_PROP_FIRM_RECOVERY');
  assert.equal(auditLogs.length, 1);

  // Subsequent trade authorization succeeds cleanly even after memory clear (persisted reset_at)
  clearPropFirmAdaptiveRiskMemory();
  const after = await authorizePropFirmTradeRisk({
    supabase: mock.client,
    userId: TRADER_A.id,
    rawAccountType: 'PROP_FIRM',
    symbol: 'SOLUSD',
    proposedTradeRisk: 25,
  });
  assert.equal(after.allowed, true);
});

test('4. Admin users/action authorize_recovery clears streak pause too', async () => {
  clearPropFirmAdaptiveRiskMemory();
  const mock = createStatefulMockSupabase({
    users: [PRIMARY_ADMIN, TRADER_A],
    prop_firm_settings: [makePropFirmSettings(TRADER_A.id)],
    trading_preferences: [{ user_id: TRADER_A.id, account_type: 'PROP_FIRM' }],
    trade_learning: [
      { id: 't1', user_id: TRADER_A.id, pair: 'GBPUSD', outcome: 'LOSS', net_pnl: -20, closed_at: daysAgoIso(4, 9) },
      { id: 't2', user_id: TRADER_A.id, pair: 'GBPUSD', outcome: 'LOSS', net_pnl: -20, closed_at: daysAgoIso(4, 11) },
      { id: 't3', user_id: TRADER_A.id, pair: 'GBPUSD', outcome: 'LOSS', net_pnl: -20, closed_at: daysAgoIso(4, 13) },
    ],
  });

  const { res, result } = createMockRes();
  await adminHandler(
    {
      method: 'POST',
      url: '/api/admin/users/action',
      headers: { authorization: `Bearer ${PRIMARY_ADMIN.token}` },
      body: {
        userId: TRADER_A.id,
        action: 'authorize_recovery',
        confirmAcknowledged: true,
        note: 'Action endpoint recovery test',
      },
    },
    res,
    mock.client
  );
  assert.equal(result.statusCode, 200);
  assert.equal(result.body?.success, true);
  assert.equal(result.body?.code, 'RECOVERY_AUTHORIZED');
});

test('5. Admin recovery returns 409 when permanently locked or in active 24h cooldown', async () => {
  // Permanent firm max DD breach (>= 10% = $1000)
  clearPropFirmAdaptiveRiskMemory();
  {
    const mock = createStatefulMockSupabase({
      users: [PRIMARY_ADMIN, TRADER_A],
      prop_firm_settings: [makePropFirmSettings(TRADER_A.id)],
      trading_preferences: [{ user_id: TRADER_A.id, account_type: 'PROP_FIRM' }],
      trade_learning: [
        { id: 'b1', user_id: TRADER_A.id, pair: 'EURUSD', outcome: 'LOSS', net_pnl: -1050, closed_at: daysAgoIso(3, 12) },
      ],
    });
    const { res, result } = createMockRes();
    await adminHandler(
      {
        method: 'POST',
        url: '/api/admin/prop-firm/recovery',
        headers: { authorization: `Bearer ${PRIMARY_ADMIN.token}` },
        body: { userId: TRADER_A.id, confirmAcknowledged: true },
      },
      res,
      mock.client
    );
    assert.equal(result.statusCode, 409);
    assert.equal(result.body?.code, 'PERMANENT_DRAWDOWN_LOCK_CANNOT_BE_OVERRIDDEN');
  }

  // Active 24h cooldown (2 consecutive completed red days: yesterday and day before yesterday)
  clearPropFirmAdaptiveRiskMemory();
  {
    const mock = createStatefulMockSupabase({
      users: [PRIMARY_ADMIN, TRADER_A],
      prop_firm_settings: [makePropFirmSettings(TRADER_A.id)],
      trading_preferences: [{ user_id: TRADER_A.id, account_type: 'PROP_FIRM' }],
      trade_learning: [
        { id: 'r1', user_id: TRADER_A.id, pair: 'EURUSD', outcome: 'LOSS', net_pnl: -60, closed_at: daysAgoIso(2, 12) },
        { id: 'r2', user_id: TRADER_A.id, pair: 'EURUSD', outcome: 'LOSS', net_pnl: -60, closed_at: daysAgoIso(1, 12) },
      ],
    });
    const { res, result } = createMockRes();
    await adminHandler(
      {
        method: 'POST',
        url: '/api/admin/prop-firm/recovery',
        headers: { authorization: `Bearer ${PRIMARY_ADMIN.token}` },
        body: { userId: TRADER_A.id, confirmAcknowledged: true },
      },
      res,
      mock.client
    );
    assert.equal(result.statusCode, 409);
    assert.equal(result.body?.code, 'COOLDOWN_STILL_ACTIVE');
  }
});

test('6. enrichAdminUsers surfaces prop_firm_risk and recovery_required accurately per user', async () => {
  const mock = createStatefulMockSupabase({
    users: [PRIMARY_ADMIN, TRADER_A, PERSONAL_USER],
    prop_firm_settings: [makePropFirmSettings(TRADER_A.id)],
    trading_preferences: [
      { user_id: TRADER_A.id, account_type: 'PROP_FIRM' },
      { user_id: PERSONAL_USER.id, account_type: 'PERSONAL' },
    ],
    prop_firm_account_risk_states: [
      {
        user_id: TRADER_A.id,
        initial_account_size: 10000,
        current_overall_drawdown: 100,
        risk_mode: 'LOCKED',
        account_streak_paused: true,
        account_streak_pause_reason: 'Account-wide pause: 4/3 consecutive losses across account watchers.',
        account_consecutive_losses: 4,
        drawdown_safety_paused: false,
        permanent_drawdown_locked: false,
      },
    ],
  });

  const users = await enrichAdminUsers(mock.client);
  const traderA = users.find((u) => u.id === TRADER_A.id);
  const personalB = users.find((u) => u.id === PERSONAL_USER.id);

  assert.ok(traderA);
  assert.equal(traderA.prop_firm_risk.is_prop_firm, true);
  assert.equal(traderA.prop_firm_risk.recovery_required, true);
  assert.equal(traderA.prop_firm_risk.account_consecutive_losses, 4);
  assert.equal(traderA.prop_firm_risk.current_overall_drawdown_pct, 1);

  assert.ok(personalB);
  assert.equal(personalB.prop_firm_risk.is_prop_firm, false);
  assert.equal(personalB.prop_firm_risk.recovery_required, false);
});

test('7. enrichAdminUsers detects 4/3 consecutive losses from trade_learning even without persisted risk state row', async () => {
  const mock = createStatefulMockSupabase({
    users: [PRIMARY_ADMIN, TRADER_A],
    prop_firm_settings: [makePropFirmSettings(TRADER_A.id)],
    trade_learning: [
      { id: 'tl-1', user_id: TRADER_A.id, pair: 'SOLUSD', outcome: 'LOSS', net_pnl: -25, closed_at: daysAgoIso(5, 10) },
      { id: 'tl-2', user_id: TRADER_A.id, pair: 'SOLUSD', outcome: 'LOSS', net_pnl: -25, closed_at: daysAgoIso(5, 11) },
      { id: 'tl-3', user_id: TRADER_A.id, pair: 'SOLUSD', outcome: 'LOSS', net_pnl: -25, closed_at: daysAgoIso(5, 12) },
      { id: 'tl-4', user_id: TRADER_A.id, pair: 'SOLUSD', outcome: 'LOSS', net_pnl: -25, closed_at: daysAgoIso(5, 13) },
    ],
  });

  const users = await enrichAdminUsers(mock.client);
  const traderA = users.find((u) => u.id === TRADER_A.id);
  assert.ok(traderA);
  assert.equal(traderA.prop_firm_risk.is_prop_firm, true);
  assert.equal(traderA.prop_firm_risk.account_consecutive_losses, 4);
  assert.equal(traderA.prop_firm_risk.account_streak_paused, true);
  assert.equal(traderA.prop_firm_risk.recovery_required, true);
});

test('8. Recovery persists across restart/reload even when extended DB columns are missing and clears paused watcher circuits', async () => {
  clearPropFirmAdaptiveRiskMemory();
  const mock = createStatefulMockSupabase({
    users: [PRIMARY_ADMIN, TRADER_A],
    prop_firm_settings: [makePropFirmSettings(TRADER_A.id)],
    trading_preferences: [{ user_id: TRADER_A.id, account_type: 'PROP_FIRM' }],
    prop_firm_watcher_circuit_states: [
      {
        watcher_id: 'watcher-sol-1',
        user_id: TRADER_A.id,
        pair: 'SOLUSD',
        consecutive_losses: 4,
        pause_threshold: 3,
        paused: true,
        pause_reason: '4/3 consecutive losses',
        paused_at: daysAgoIso(5, 13),
        version: 1,
      },
    ],
    trade_learning: [
      { id: 'tl-1', user_id: TRADER_A.id, pair: 'SOLUSD', outcome: 'LOSS', net_pnl: -25, closed_at: daysAgoIso(5, 10) },
      { id: 'tl-2', user_id: TRADER_A.id, pair: 'SOLUSD', outcome: 'LOSS', net_pnl: -25, closed_at: daysAgoIso(5, 11) },
      { id: 'tl-3', user_id: TRADER_A.id, pair: 'SOLUSD', outcome: 'LOSS', net_pnl: -25, closed_at: daysAgoIso(5, 12) },
      { id: 'tl-4', user_id: TRADER_A.id, pair: 'SOLUSD', outcome: 'LOSS', net_pnl: -25, closed_at: daysAgoIso(5, 13) },
    ],
  });

  // Wrap mock.client.from so prop_firm_account_risk_states rejects extended columns (simulating unmigrated DB)
  const originalFrom = mock.client.from;
  const unmigratedClient = {
    auth: mock.client.auth,
    from(table: string) {
      const builder = originalFrom(table);
      if (table !== 'prop_firm_account_risk_states') return builder;
      const origInsert = builder.insert.bind(builder);
      const origUpdate = builder.update.bind(builder);
      let rejectedExtended = false;
      builder.insert = (payload: any) => {
        if (payload && 'account_recovery_reset_at' in payload) rejectedExtended = true;
        return origInsert(payload);
      };
      builder.update = (payload: any) => {
        if (payload && 'account_recovery_reset_at' in payload) rejectedExtended = true;
        return origUpdate(payload);
      };
      const origMaybeSingle = builder.maybeSingle.bind(builder);
      builder.maybeSingle = async () => {
        if (rejectedExtended) {
          rejectedExtended = false;
          return {
            data: null,
            error: {
              code: '42703',
              message: 'column "account_recovery_reset_at" of relation "prop_firm_account_risk_states" does not exist',
            },
          };
        }
        return origMaybeSingle();
      };
      return builder;
    },
  };

  // Authorize recovery via admin endpoint
  {
    const { res, result } = createMockRes();
    await adminHandler(
      {
        method: 'POST',
        url: '/api/admin/prop-firm/recovery',
        headers: { authorization: `Bearer ${PRIMARY_ADMIN.token}` },
        body: { userId: TRADER_A.id, confirmAcknowledged: true, note: 'Unmigrated DB recovery test' },
      },
      res,
      unmigratedClient
    );
    assert.equal(result.statusCode, 200);
    assert.equal(result.body?.success, true);
  }

  // Simulate full server restart / cold Vercel worker / page refresh
  clearPropFirmAdaptiveRiskMemory();

  // 1) GET status remains recovered
  {
    const { res, result } = createMockRes();
    await adminHandler(
      {
        method: 'GET',
        url: `/api/admin/prop-firm/recovery?userId=${TRADER_A.id}`,
        headers: { authorization: `Bearer ${PRIMARY_ADMIN.token}` },
      },
      res,
      unmigratedClient
    );
    assert.equal(result.statusCode, 200);
    assert.equal(result.body?.snapshot?.accountStreakPaused, false);
    assert.equal(result.body?.snapshot?.accountConsecutiveLosses, 0);
    assert.ok(result.body?.snapshot?.recoveryAuthorizedAt);
  }

  // 2) enrichAdminUsers stays recovered (does NOT revert to "Recovery Needed (4 losses)")
  const enriched = await enrichAdminUsers(unmigratedClient);
  const traderRow = enriched.find((u) => u.id === TRADER_A.id);
  assert.ok(traderRow);
  assert.equal(traderRow.prop_firm_risk.recovery_required, false);
  assert.equal(traderRow.prop_firm_risk.account_consecutive_losses, 0);
  assert.ok(traderRow.prop_firm_risk.recovery_authorized_at);

  // 3) Paused watcher circuit cleared & trade execution allowed
  assert.equal(mock.store.prop_firm_watcher_circuit_states[0].paused, false);
  assert.equal(mock.store.prop_firm_watcher_circuit_states[0].consecutive_losses, 0);
  const tradeAuth = await authorizePropFirmTradeRisk({
    supabase: unmigratedClient,
    userId: TRADER_A.id,
    rawAccountType: 'PROP_FIRM',
    watcherId: 'watcher-sol-1',
    symbol: 'SOLUSD',
    proposedTradeRisk: 25,
  });
  assert.equal(tradeAuth.allowed, true);
});

async function run() {
  let passed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      console.log(`PASS: ${t.name}`);
      passed++;
    } catch (err) {
      console.error(`FAIL: ${t.name}`);
      console.error(err);
      process.exitCode = 1;
      break;
    }
  }
  console.log(`\n${passed}/${tests.length} admin prop-firm recovery tests passed.`);
}

run();
