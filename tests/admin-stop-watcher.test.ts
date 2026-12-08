import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import adminHandler from '../api/admin.js';
import stopHandler from '../src/lib/watcher-handlers/stop.js';
import scanHandler from '../src/lib/watcher-handlers/scan.js';
import cronHandler from '../api/cron/market-watcher.js';
import {
  assertWatcherStillActive,
  stopWatcherAsAdmin,
} from '../src/lib/admin-watcher-control.js';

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

/**
 * In-memory PostgreSQL-compatible mock Supabase client supporting:
 * - Auth token resolution (never trusting body.userId)
 * - Exact filter matching on select/update/delete (including `.eq('status', 'active')` CAS guards)
 * - Simulated DB column constraints (missing `stopped_by` migration fallback)
 * - Persistent store reusable across simulated server restarts
 */
function createStatefulMockSupabase(seed: {
  users: MockUser[];
  appAdmins?: string[];
  watchers: Record<string, any>[];
  simulateMissingStoppedByColumns?: boolean;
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
    watchers: seed.watchers.map((w) => ({ ...w })),
    telegram_connections: [],
    user_api_keys: [],
    trading_preferences: [],
    prop_firm_settings: [],
    reconciliation_alerts: [],
    system_health_logs: [],
    execution_settings: [],
  };

  let missingAuditCols = Boolean(seed.simulateMissingStoppedByColumns);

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
        op: 'select' as 'select' | 'update' | 'insert' | 'delete',
        payload: null as any,
        filters: [] as Array<(row: any) => boolean>,
        orderBy: null as { col: string; ascending: boolean } | null,
        limitCount: null as number | null,
        wantsSelectAfterWrite: false,
        singleMode: null as 'maybeSingle' | 'single' | null,
      };

      const execute = async (): Promise<{ data: any; error: any }> => {
        const rows = store[table];

        if (
          missingAuditCols &&
          table === 'watchers' &&
          state.op === 'update' &&
          state.payload &&
          ('stopped_by' in state.payload ||
            'stopped_by_email' in state.payload ||
            'stop_reason' in state.payload)
        ) {
          return {
            data: null,
            error: {
              code: '42703',
              message: 'column "stopped_by" of relation "watchers" does not exist',
            },
          };
        }

        if (state.op === 'insert') {
          const items = Array.isArray(state.payload) ? state.payload : [state.payload];
          const inserted = items.map((item) => {
            const copy = { id: item.id || `${table}-${rows.length + 1}`, ...item };
            rows.push(copy);
            return { ...copy };
          });
          if (state.singleMode === 'maybeSingle' || state.singleMode === 'single') {
            return { data: inserted[0] || null, error: null };
          }
          return { data: inserted, error: null };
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
          return { data: state.wantsSelectAfterWrite ? updatedRows : updatedRows, error: null };
        }

        if (state.op === 'delete') {
          const deleted: any[] = [];
          for (let i = matchedIndices.length - 1; i >= 0; i--) {
            const [removed] = rows.splice(matchedIndices[i], 1);
            deleted.unshift(removed);
          }
          return { data: deleted, error: null };
        }

        // SELECT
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
          if (state.op === 'update' || state.op === 'insert' || state.op === 'delete') {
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
        is(col: string, val: any) {
          state.filters.push((row) => (val === null ? row?.[col] == null : row?.[col] === val));
          return builder;
        },
        in(col: string, vals: any[]) {
          const set = new Set(vals || []);
          state.filters.push((row) => set.has(row?.[col]));
          return builder;
        },
        gte(col: string, val: any) {
          state.filters.push((row) => row?.[col] >= val);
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

  return {
    store,
    createClient: buildClient,
    setMissingAuditCols(flag: boolean) {
      missingAuditCols = flag;
    },
  };
}

function createMockRes() {
  const headers: Record<string, string> = {};
  const result = {
    statusCode: 200,
    body: null as any,
    ended: false,
  };
  const res = {
    setHeader(k: string, v: string) {
      headers[k] = v;
    },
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

const SECONDARY_ADMIN: MockUser = {
  id: 'admin-uuid-002',
  email: 'ops-admin@gaks.ai',
  username: 'ops_admin',
  full_name: 'Ops Admin',
  token: 'jwt-secondary-admin',
};

const USER_A: MockUser = {
  id: 'user-uuid-A',
  email: 'alice@example.com',
  username: 'alice_fx',
  full_name: 'Alice Trader',
  token: 'jwt-user-a',
};

const USER_B: MockUser = {
  id: 'user-uuid-B',
  email: 'bob@example.com',
  username: 'bob_gold',
  full_name: 'Bob Metals',
  token: 'jwt-user-b',
};

function makeSeedWatchers(): Record<string, any>[] {
  return [
    {
      id: 'watcher-admin-eurusd',
      user_id: PRIMARY_ADMIN.id,
      selected_pair: 'EURUSD',
      selected_timeframe: 'H1',
      strategy_id: 'strat-admin-1',
      status: 'active',
      trade_status: 'WAITING',
      stopped_at: null,
      last_scan_at: null,
      updated_at: '2026-12-01T10:00:00.000Z',
    },
    {
      id: 'watcher-userA-gbpusd',
      user_id: USER_A.id,
      selected_pair: 'GBPUSD',
      selected_timeframe: 'M15',
      strategy_id: 'strat-alice-1',
      status: 'active',
      trade_status: 'ACTIVE',
      active_trade_id: 'broker-pos-991',
      entry_price: 1.275,
      stop_loss: 1.272,
      take_profit: 1.281,
      direction: 'BUY',
      zone_data: { id: 'z-1', low: 1.274, high: 1.2755 },
      stopped_at: null,
      last_scan_at: null,
      updated_at: '2026-12-01T10:05:00.000Z',
    },
    {
      id: 'watcher-userB-xauusd',
      user_id: USER_B.id,
      selected_pair: 'XAUUSD',
      selected_timeframe: 'H1',
      strategy_id: 'strat-bob-1',
      status: 'active',
      trade_status: 'WAITING',
      stopped_at: null,
      last_scan_at: null,
      updated_at: '2026-12-01T10:10:00.000Z',
    },
    {
      id: 'watcher-userB-us30',
      user_id: USER_B.id,
      selected_pair: 'US30',
      selected_timeframe: 'M30',
      strategy_id: 'strat-bob-2',
      status: 'active',
      trade_status: 'WAITING',
      stopped_at: null,
      last_scan_at: null,
      updated_at: '2026-12-01T10:12:00.000Z',
    },
  ];
}

// ---------------------------------------------------------------------------
// 1. Admin can stop their own watcher
// ---------------------------------------------------------------------------
test('1. Admin can stop their own watcher and preserves strategy config & row', async () => {
  const db = createStatefulMockSupabase({
    users: [PRIMARY_ADMIN, USER_A],
    watchers: makeSeedWatchers(),
  });
  const client = db.createClient();

  const { res, result } = createMockRes();
  await adminHandler(
    {
      method: 'POST',
      url: '/api/admin/watchers/action',
      headers: { authorization: `Bearer ${PRIMARY_ADMIN.token}` },
      body: { watcherId: 'watcher-admin-eurusd', action: 'stop' },
    },
    res,
    client
  );

  assert.equal(result.statusCode, 200);
  assert.equal(result.body.success, true);
  assert.equal(result.body.message, 'Watcher successfully stopped by administrator.');
  assert.equal(result.body.receipt.watcherId, 'watcher-admin-eurusd');
  assert.equal(result.body.receipt.previousStatus, 'active');
  assert.equal(result.body.receipt.newStatus, 'stopped');
  assert.ok(result.body.receipt.stoppedAt);

  const row = db.store.watchers.find((w) => w.id === 'watcher-admin-eurusd')!;
  assert.equal(row.status, 'stopped');
  assert.equal(row.stopped_by, PRIMARY_ADMIN.id);
  assert.equal(row.stopped_by_email, PRIMARY_ADMIN.email);
  assert.equal(row.strategy_id, 'strat-admin-1');
});

// ---------------------------------------------------------------------------
// 2. Admin can stop another user's watcher (preserving open broker trade & config)
// ---------------------------------------------------------------------------
test("2. Admin can stop another user's watcher without erasing config or closing open position", async () => {
  const db = createStatefulMockSupabase({
    users: [PRIMARY_ADMIN, SECONDARY_ADMIN, USER_A, USER_B],
    appAdmins: [SECONDARY_ADMIN.id],
    watchers: makeSeedWatchers(),
  });
  const client = db.createClient();

  const { res, result } = createMockRes();
  await adminHandler(
    {
      method: 'POST',
      url: '/api/admin/watchers/action',
      headers: { authorization: `Bearer ${SECONDARY_ADMIN.token}` },
      body: { watcherId: 'watcher-userA-gbpusd', action: 'stop' },
    },
    res,
    client
  );

  assert.equal(result.statusCode, 200);
  assert.equal(result.body.success, true);
  assert.equal(result.body.message, 'Watcher successfully stopped by administrator.');
  assert.equal(result.body.receipt.userId, USER_A.id);
  assert.equal(result.body.receipt.email, USER_A.email);
  assert.equal(result.body.receipt.username, USER_A.username);
  assert.equal(result.body.receipt.pair, 'GBPUSD');
  assert.equal(result.body.receipt.previousStatus, 'active');
  assert.equal(result.body.receipt.newStatus, 'stopped');
  assert.ok(result.body.receipt.stoppedAt);

  const targetRow = db.store.watchers.find((w) => w.id === 'watcher-userA-gbpusd')!;
  assert.equal(targetRow.status, 'stopped');
  // Must NOT delete watcher, erase strategy config, or wipe open broker trade state
  assert.equal(targetRow.strategy_id, 'strat-alice-1');
  assert.equal(targetRow.trade_status, 'ACTIVE');
  assert.equal(targetRow.active_trade_id, 'broker-pos-991');
  assert.deepEqual(targetRow.zone_data, { id: 'z-1', low: 1.274, high: 1.2755 });
  // Admin's own watcher remains active
  assert.equal(db.store.watchers.find((w) => w.id === 'watcher-admin-eurusd')!.status, 'active');
});

// ---------------------------------------------------------------------------
// 3. Admin can view all users' watchers, select any user, and stop multiple watchers independently
// ---------------------------------------------------------------------------
test('3. Admin can list all users watchers, select any user, and stop multiple watchers independently', async () => {
  const db = createStatefulMockSupabase({
    users: [PRIMARY_ADMIN, USER_A, USER_B],
    watchers: makeSeedWatchers(),
  });
  const client = db.createClient();

  // Fetch enriched watchers list across all users
  const listWatchers = createMockRes();
  await adminHandler(
    {
      method: 'GET',
      url: '/api/admin/watchers',
      headers: { authorization: `Bearer ${PRIMARY_ADMIN.token}` },
    },
    listWatchers.res,
    client
  );
  assert.equal(listWatchers.result.statusCode, 200);
  assert.equal(listWatchers.result.body.watchers.length, 4);
  const bobXau = listWatchers.result.body.watchers.find((w: any) => w.id === 'watcher-userB-xauusd');
  assert.equal(bobXau.email, USER_B.email);
  assert.equal(bobXau.username, USER_B.username);

  // Stop multiple selected watchers independently (User A GBPUSD + User B XAUUSD, leaving User B US30 active)
  const batchStop = createMockRes();
  await adminHandler(
    {
      method: 'POST',
      url: '/api/admin/watchers/action',
      headers: { authorization: `Bearer ${PRIMARY_ADMIN.token}` },
      body: {
        action: 'stop_multiple',
        watcherIds: ['watcher-userA-gbpusd', 'watcher-userB-xauusd'],
      },
    },
    batchStop.res,
    client
  );

  assert.equal(batchStop.result.statusCode, 200);
  assert.equal(batchStop.result.body.success, true);
  assert.equal(batchStop.result.body.receipts.length, 2);
  assert.equal(db.store.watchers.find((w) => w.id === 'watcher-userA-gbpusd')!.status, 'stopped');
  assert.equal(db.store.watchers.find((w) => w.id === 'watcher-userB-xauusd')!.status, 'stopped');
  // Second watcher owned by User B stays active independently!
  assert.equal(db.store.watchers.find((w) => w.id === 'watcher-userB-us30')!.status, 'active');

  // Stop via Users tab action targeting User B's remaining active watcher
  const userStop = createMockRes();
  await adminHandler(
    {
      method: 'POST',
      url: '/api/admin/users/action',
      headers: { authorization: `Bearer ${PRIMARY_ADMIN.token}` },
      body: { userId: USER_B.id, action: 'stop' },
    },
    userStop.res,
    client
  );
  assert.equal(userStop.result.statusCode, 200);
  assert.equal(db.store.watchers.find((w) => w.id === 'watcher-userB-us30')!.status, 'stopped');
});

// ---------------------------------------------------------------------------
// 4. Non-admin users cannot stop another user's watcher (or forge admin headers/body)
// ---------------------------------------------------------------------------
test("4. Non-admin users are blocked from stopping another user's watcher on both admin and watcher endpoints", async () => {
  const db = createStatefulMockSupabase({
    users: [PRIMARY_ADMIN, USER_A, USER_B],
    watchers: makeSeedWatchers(),
  });
  const client = db.createClient();

  // 4a. Non-admin calling /api/admin/watchers/action (even with forged isAdmin body)
  const adminAttempt = createMockRes();
  await adminHandler(
    {
      method: 'POST',
      url: '/api/admin/watchers/action',
      headers: { authorization: `Bearer ${USER_A.token}` },
      body: { watcherId: 'watcher-userB-xauusd', action: 'stop', isAdmin: true },
    },
    adminAttempt.res,
    client
  );
  assert.equal(adminAttempt.result.statusCode, 403);
  assert.equal(adminAttempt.result.body.success, false);
  assert.equal(db.store.watchers.find((w) => w.id === 'watcher-userB-xauusd')!.status, 'active');

  // 4b. Non-admin calling /api/watcher/stop targeting User B's watcherId
  const stopByIdAttempt = createMockRes();
  await stopHandler(
    {
      method: 'POST',
      url: '/api/watcher/stop',
      headers: { authorization: `Bearer ${USER_A.token}` },
      body: { watcherId: 'watcher-userB-xauusd' },
    },
    stopByIdAttempt.res,
    client
  );
  assert.equal(stopByIdAttempt.result.statusCode, 403);
  assert.equal(db.store.watchers.find((w) => w.id === 'watcher-userB-xauusd')!.status, 'active');

  // 4c. Non-admin calling /api/watcher/stop passing User B's userId in body
  const stopByUserIdAttempt = createMockRes();
  await stopHandler(
    {
      method: 'POST',
      url: '/api/watcher/stop',
      headers: { authorization: `Bearer ${USER_A.token}` },
      body: { userId: USER_B.id },
    },
    stopByUserIdAttempt.res,
    client
  );
  assert.equal(stopByUserIdAttempt.result.statusCode, 403);
  assert.equal(db.store.watchers.find((w) => w.id === 'watcher-userB-xauusd')!.status, 'active');

  // 4d. Unauthenticated request blocked with 401
  const unauthAttempt = createMockRes();
  await stopHandler(
    {
      method: 'POST',
      url: '/api/watcher/stop',
      headers: {},
      body: { userId: USER_B.id, watcherId: 'watcher-userB-xauusd' },
    },
    unauthAttempt.res,
    client
  );
  assert.equal(unauthAttempt.result.statusCode, 401);
});

// ---------------------------------------------------------------------------
// 5. Exact watcher ID is updated (never falls back to admin's own watcher)
// ---------------------------------------------------------------------------
test('5. Updates exact target watcherId only and rejects missing or nonexistent watcherId', async () => {
  const db = createStatefulMockSupabase({
    users: [PRIMARY_ADMIN, USER_B],
    watchers: makeSeedWatchers(),
  });
  const client = db.createClient();

  // Missing watcherId -> 400 Bad Request, admin's own watcher untouched
  const missingReq = createMockRes();
  await adminHandler(
    {
      method: 'POST',
      url: '/api/admin/watchers/action',
      headers: { authorization: `Bearer ${PRIMARY_ADMIN.token}` },
      body: { action: 'stop' },
    },
    missingReq.res,
    client
  );
  assert.equal(missingReq.result.statusCode, 400);
  assert.equal(db.store.watchers.find((w) => w.id === 'watcher-admin-eurusd')!.status, 'active');

  // Nonexistent watcherId -> 404 Not Found, admin's own watcher untouched
  const notFoundReq = createMockRes();
  await adminHandler(
    {
      method: 'POST',
      url: '/api/admin/watchers/action',
      headers: { authorization: `Bearer ${PRIMARY_ADMIN.token}` },
      body: { watcherId: 'watcher-does-not-exist', action: 'stop' },
    },
    notFoundReq.res,
    client
  );
  assert.equal(notFoundReq.result.statusCode, 404);
  assert.equal(db.store.watchers.find((w) => w.id === 'watcher-admin-eurusd')!.status, 'active');

  // Specific watcher among multiple for User B -> only US30 stops, XAUUSD stays active
  const exactReq = createMockRes();
  await adminHandler(
    {
      method: 'POST',
      url: '/api/admin/watchers/action',
      headers: { authorization: `Bearer ${PRIMARY_ADMIN.token}` },
      body: { watcherId: 'watcher-userB-us30', action: 'stop' },
    },
    exactReq.res,
    client
  );
  assert.equal(exactReq.result.statusCode, 200);
  assert.equal(db.store.watchers.find((w) => w.id === 'watcher-userB-us30')!.status, 'stopped');
  assert.equal(db.store.watchers.find((w) => w.id === 'watcher-userB-xauusd')!.status, 'active');
  assert.equal(db.store.watchers.find((w) => w.id === 'watcher-admin-eurusd')!.status, 'active');
});

// ---------------------------------------------------------------------------
// 6. Cron does not restart or process stopped watchers
// ---------------------------------------------------------------------------
test('6. Cron skips stopped watchers and never restarts or modifies stopped_at', async () => {
  const prevCronSecret = process.env.CRON_SECRET;
  const prevTdKey = process.env.TWELVE_DATA_API_KEY;
  const prevGlobalKill = process.env.GLOBAL_TRADING_ENABLED;
  process.env.CRON_SECRET = 'test-cron-secret';
  process.env.TWELVE_DATA_API_KEY = 'dummy-td-key';
  delete process.env.GLOBAL_TRADING_ENABLED;

  try {
    const db = createStatefulMockSupabase({
      users: [PRIMARY_ADMIN, USER_A],
      watchers: [
        {
          id: 'watcher-userA-gbpusd',
          user_id: USER_A.id,
          selected_pair: 'GBPUSD',
          selected_timeframe: 'H1',
          status: 'active',
          trade_status: 'WAITING',
          stopped_at: null,
          last_scan_at: null,
        },
      ],
    });
    const client = db.createClient();

    // Admin stops User A's watcher
    const stopRes = createMockRes();
    await adminHandler(
      {
        method: 'POST',
        url: '/api/admin/watchers/action',
        headers: { authorization: `Bearer ${PRIMARY_ADMIN.token}` },
        body: { watcherId: 'watcher-userA-gbpusd', action: 'stop' },
      },
      stopRes.res,
      client
    );
    assert.equal(stopRes.result.statusCode, 200);
    const originalStoppedAt = db.store.watchers[0].stopped_at;

    // Run real cron handler
    const cronRes = createMockRes();
    await cronHandler(
      {
        method: 'POST',
        headers: { authorization: 'Bearer test-cron-secret' },
      },
      cronRes.res,
      client
    );

    assert.equal(cronRes.result.statusCode, 200);
    assert.equal(cronRes.result.body.processed, 0);
    assert.equal(db.store.watchers[0].status, 'stopped');
    assert.equal(db.store.watchers[0].stopped_at, originalStoppedAt);
    assert.equal(db.store.watchers[0].last_scan_at, null);
  } finally {
    if (prevCronSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = prevCronSecret;
    if (prevTdKey === undefined) delete process.env.TWELVE_DATA_API_KEY;
    else process.env.TWELVE_DATA_API_KEY = prevTdKey;
    if (prevGlobalKill !== undefined) process.env.GLOBAL_TRADING_ENABLED = prevGlobalKill;
  }
});

// ---------------------------------------------------------------------------
// 7. Manual scans cannot reactivate stopped watchers
// ---------------------------------------------------------------------------
test('7. Manual scans reject stopped watchers with 409 WATCHER_STOPPED and cannot reactivate them', async () => {
  const db = createStatefulMockSupabase({
    users: [PRIMARY_ADMIN, USER_A],
    watchers: makeSeedWatchers(),
  });
  const client = db.createClient();

  // Admin stops User A's watcher
  const stopRes = createMockRes();
  await adminHandler(
    {
      method: 'POST',
      url: '/api/admin/watchers/action',
      headers: { authorization: `Bearer ${PRIMARY_ADMIN.token}` },
      body: { watcherId: 'watcher-userA-gbpusd', action: 'stop' },
    },
    stopRes.res,
    client
  );
  assert.equal(stopRes.result.statusCode, 200);

  // User A triggers manual scan by watcherId
  const scanById = createMockRes();
  await scanHandler(
    {
      method: 'POST',
      url: '/api/watcher/scan',
      headers: { authorization: `Bearer ${USER_A.token}` },
      body: { watcherId: 'watcher-userA-gbpusd' },
    },
    scanById.res,
    client
  );
  assert.equal(scanById.result.statusCode, 409);
  assert.equal(scanById.result.body.success, false);
  assert.equal(scanById.result.body.code, 'WATCHER_STOPPED');
  assert.equal(db.store.watchers.find((w) => w.id === 'watcher-userA-gbpusd')!.status, 'stopped');

  // User A triggers manual scan by symbol
  const scanBySymbol = createMockRes();
  await scanHandler(
    {
      method: 'POST',
      url: '/api/watcher/scan',
      headers: { authorization: `Bearer ${USER_A.token}` },
      body: { symbol: 'GBPUSD' },
    },
    scanBySymbol.res,
    client
  );
  assert.equal(scanBySymbol.result.statusCode, 409);
  assert.equal(scanBySymbol.result.body.code, 'WATCHER_STOPPED');
  assert.equal(db.store.watchers.find((w) => w.id === 'watcher-userA-gbpusd')!.status, 'stopped');
});

// ---------------------------------------------------------------------------
// 8. Concurrent cron executions cannot override an administrator's stop command
// ---------------------------------------------------------------------------
test('8. Concurrent in-flight cron CAS lock & pre-dispatch guard cannot override admin stop', async () => {
  const db = createStatefulMockSupabase({
    users: [PRIMARY_ADMIN, USER_A],
    watchers: makeSeedWatchers(),
  });
  const client = db.createClient();

  const targetId = 'watcher-userA-gbpusd';

  // Phase A: Admin stops watcher while a cron worker already selected it earlier and now tries CAS lock
  const adminStop = await stopWatcherAsAdmin({
    supabase: client,
    watcherId: targetId,
    adminUserId: PRIMARY_ADMIN.id,
    adminEmail: PRIMARY_ADMIN.email,
  });
  assert.equal(adminStop.ok, true);

  // Simulated stale cron worker attempts CAS lock (as written in api/cron/market-watcher.ts with .eq('status', 'active'))
  const { data: casLocked } = await client
    .from('watchers')
    .update({ last_scan_at: new Date().toISOString() })
    .eq('id', targetId)
    .eq('status', 'active')
    .is('last_scan_at', null)
    .select();

  assert.equal((casLocked || []).length, 0);

  // Pre-dispatch guard must reject stopped watcher so no signal / Telegram fires
  const preDispatch = await assertWatcherStillActive(client, targetId);
  assert.equal(preDispatch.active, false);
  assert.equal(preDispatch.currentStatus, 'stopped');

  // Simulated stale post-scan update attempting to set trade_status='ACTIVE' cannot mutate stopped watcher
  const { data: staleWrite } = await client
    .from('watchers')
    .update({ trade_status: 'COOLDOWN', last_signal_data: { fake: true } })
    .eq('id', targetId)
    .eq('status', 'active')
    .select();

  assert.equal((staleWrite || []).length, 0);
  const finalRow = db.store.watchers.find((w) => w.id === targetId)!;
  assert.equal(finalRow.status, 'stopped');
  assert.equal(finalRow.trade_status, 'ACTIVE'); // Unchanged from before stop!
  assert.equal(finalRow.last_scan_at, null);
});

// ---------------------------------------------------------------------------
// 9. Stopping one user's watcher does not affect another user's watcher
// ---------------------------------------------------------------------------
test("9. Stopping User A's watcher leaves User B's active watchers completely untouched", async () => {
  const db = createStatefulMockSupabase({
    users: [PRIMARY_ADMIN, USER_A, USER_B],
    watchers: makeSeedWatchers(),
  });
  const client = db.createClient();

  const bobBefore = { ...db.store.watchers.find((w) => w.id === 'watcher-userB-xauusd')! };

  const stopRes = createMockRes();
  await adminHandler(
    {
      method: 'POST',
      url: '/api/admin/watchers/action',
      headers: { authorization: `Bearer ${PRIMARY_ADMIN.token}` },
      body: { watcherId: 'watcher-userA-gbpusd', action: 'stop' },
    },
    stopRes.res,
    client
  );
  assert.equal(stopRes.result.statusCode, 200);

  const aliceAfter = db.store.watchers.find((w) => w.id === 'watcher-userA-gbpusd')!;
  const bobAfter = db.store.watchers.find((w) => w.id === 'watcher-userB-xauusd')!;

  assert.equal(aliceAfter.status, 'stopped');
  assert.equal(bobAfter.status, 'active');
  assert.equal(bobAfter.stopped_at, null);
  assert.equal(bobAfter.updated_at, bobBefore.updated_at);
  assert.equal(db.store.watchers.find((w) => w.id === 'watcher-userB-us30')!.status, 'active');
});

// ---------------------------------------------------------------------------
// 10. Stopped watchers remain stopped after server restart (and tolerate unmigrated audit columns)
// ---------------------------------------------------------------------------
test('10. Stopped watchers persist across simulated server restart and survive missing optional audit columns', async () => {
  const prevCronSecret = process.env.CRON_SECRET;
  const prevTdKey = process.env.TWELVE_DATA_API_KEY;
  process.env.CRON_SECRET = 'test-cron-secret';
  process.env.TWELVE_DATA_API_KEY = 'dummy-td-key';

  try {
    const db = createStatefulMockSupabase({
      users: [PRIMARY_ADMIN, USER_A],
      watchers: [
        {
          id: 'watcher-userA-gbpusd',
          user_id: USER_A.id,
          selected_pair: 'GBPUSD',
          selected_timeframe: 'H1',
          status: 'active',
          trade_status: 'WAITING',
          stopped_at: null,
          last_scan_at: null,
        },
      ],
      // Verify backward-compatibility if stopped_by SQL migration isn't applied yet!
      simulateMissingStoppedByColumns: true,
    });

    // Server instance #1 stops watcher
    const instance1Client = db.createClient();
    const stopRes = createMockRes();
    await adminHandler(
      {
        method: 'POST',
        url: '/api/admin/watchers/action',
        headers: { authorization: `Bearer ${PRIMARY_ADMIN.token}` },
        body: { watcherId: 'watcher-userA-gbpusd', action: 'stop' },
      },
      stopRes.res,
      instance1Client
    );

    assert.equal(stopRes.result.statusCode, 200);
    assert.equal(stopRes.result.body.success, true);

    // Simulated server restart: fresh Supabase client instance reads persisted DB state
    const instance2Client = db.createClient();
    const activeCheckAfterRestart = await assertWatcherStillActive(
      instance2Client,
      'watcher-userA-gbpusd'
    );
    assert.equal(activeCheckAfterRestart.active, false);
    assert.equal(activeCheckAfterRestart.currentStatus, 'stopped');

    // Subsequent cron execution on restarted server skips stopped watcher cleanly
    const cronRes = createMockRes();
    await cronHandler(
      {
        method: 'POST',
        headers: { authorization: 'Bearer test-cron-secret' },
      },
      cronRes.res,
      instance2Client
    );
    assert.equal(cronRes.result.statusCode, 200);
    assert.equal(cronRes.result.body.processed, 0);
    assert.equal(db.store.watchers[0].status, 'stopped');
    assert.ok(db.store.watchers[0].stopped_at);
  } finally {
    if (prevCronSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = prevCronSecret;
    if (prevTdKey === undefined) delete process.env.TWELVE_DATA_API_KEY;
    else process.env.TWELVE_DATA_API_KEY = prevTdKey;
  }
});

// ---------------------------------------------------------------------------
// 11. Structural guard: stale stop.js shadow deleted
// ---------------------------------------------------------------------------
test('11. Stale JS shadow stop.js is removed so TypeScript stop.ts executes', () => {
  const shadowPath = path.join(process.cwd(), 'src/lib/watcher-handlers/stop.js');
  assert.equal(fs.existsSync(shadowPath), false);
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
  console.log(`\nSummary: ${passed}/${tests.length} tests passed.`);
}

run();
