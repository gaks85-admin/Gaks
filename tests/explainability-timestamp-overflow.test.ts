import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  normalizeBigIntMs,
  normalizeEvaluationCreatedAt,
  recordEvaluation
} from '../src/lib/explainability-engine.js';
import adminHandler from '../api/admin.js';

const PG_INT4_MAX = 2147483647;
const PG_INT4_MIN = -2147483648;

function createPostgresTypedMockSupabase(columnTypes: {
  scan_duration_ms: 'integer' | 'bigint';
  gemini_duration_ms: 'integer' | 'bigint';
}) {
  const rows: any[] = [];
  const profiles: any[] = [
    { id: '00000000-0000-0000-0000-000000000001', email: 'trader@example.com', full_name: 'Test Trader' }
  ];

  const validateIntColumn = (col: 'scan_duration_ms' | 'gemini_duration_ms', value: any) => {
    if (value === null || value === undefined) return null;
    const num = Number(value);
    if (columnTypes[col] === 'integer' && (num > PG_INT4_MAX || num < PG_INT4_MIN)) {
      return {
        code: '22003',
        message: `value "${value}" is out of range for type integer`
      };
    }
    return null;
  };

  function makeQuery(table: string) {
    const filters: Array<(r: any) => boolean> = [];
    let orderBy: { col: string; ascending: boolean } | null = null;
    let limitN: number | null = null;
    let mode: 'select' | 'insert' = 'select';
    let insertPayload: any = null;

  const appAdmins = [{ user_id: 'admin-1' }];

  const exec = async () => {
      if (table === 'profiles') {
        const matched = profiles.filter((r) => filters.every((fn) => fn(r)));
        return { data: matched, error: null };
      }
      if (table === 'app_admins') {
        const matched = appAdmins.filter((r) => filters.every((fn) => fn(r)));
        return { data: matched, error: null };
      }
      if (table !== 'watcher_evaluations') {
        return { data: [], error: null };
      }

      if (mode === 'insert') {
        const items = Array.isArray(insertPayload) ? insertPayload : [insertPayload];
        for (const item of items) {
          const errScan = validateIntColumn('scan_duration_ms', item.scan_duration_ms);
          if (errScan) return { data: null, error: errScan };
          const errGemini = validateIntColumn('gemini_duration_ms', item.gemini_duration_ms);
          if (errGemini) return { data: null, error: errGemini };
        }
        const inserted = items.map((item, idx) => {
          const row = {
            id: item.id || `eval-${rows.length + idx + 1}`,
            ...item
          };
          rows.push(row);
          return { ...row };
        });
        return { data: inserted, error: null };
      }

      let matched = rows.filter((r) => filters.every((fn) => fn(r))).map((r) => ({ ...r }));
      if (orderBy) {
        const { col, ascending } = orderBy;
        matched.sort((a, b) => {
          const av = col === 'created_at' ? new Date(a[col]).getTime() : Number(a[col]);
          const bv = col === 'created_at' ? new Date(b[col]).getTime() : Number(b[col]);
          return ascending ? av - bv : bv - av;
        });
      }
      if (limitN !== null) {
        matched = matched.slice(0, limitN);
      }
      return { data: matched, error: null };
    };

    const builder: any = {
      select() {
        return builder;
      },
      insert(payload: any) {
        mode = 'insert';
        insertPayload = payload;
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
      order(col: string, opts?: { ascending?: boolean }) {
        orderBy = { col, ascending: opts?.ascending !== false };
        return builder;
      },
      limit(n: number) {
        limitN = n;
        return builder;
      },
      async maybeSingle() {
        const res = await exec();
        return { data: Array.isArray(res.data) ? (res.data[0] || null) : res.data, error: res.error };
      },
      then(resolve: any, reject: any) {
        return exec().then(resolve, reject);
      }
    };
    return builder;
  }

  return {
    rows,
    columnTypes,
    auth: {
      async getUser(token: string) {
        if (token === 'admin-tok') {
          return { data: { user: { id: 'admin-1', email: 'admin@example.com' } }, error: null };
        }
        return { data: { user: null }, error: { message: 'Invalid token' } };
      }
    },
    from(table: string) {
      return makeQuery(table);
    }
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

test('1. Exact production timestamp 1798018812871 fails under legacy INTEGER column and succeeds without truncation under BIGINT migration', async () => {
  const sampleEpochMs = 1798018812871;

  // Legacy INTEGER schema reproduces exact Postgres 22003 overflow error
  const legacyDb = createPostgresTypedMockSupabase({
    scan_duration_ms: 'integer',
    gemini_duration_ms: 'integer'
  });
  const legacyOk = await recordEvaluation(legacyDb, {
    user_id: '00000000-0000-0000-0000-000000000001',
    watcher_id: '11111111-1111-1111-1111-111111111111',
    pair: 'EURUSD',
    timeframe: '1h',
    strategy_mode: 'HYBRID',
    decision_score: 0,
    matched_weight: 0,
    possible_weight: 0,
    recommendation: 'FAIL',
    mandatory_rules_passed: false,
    matched_rules: [],
    failed_rules: ['ACCOUNT_CONSECUTIVE_LOSS_PAUSE'],
    gemini_used: false,
    trade_sent: false,
    trade_reason: 'Test overflow reproduction',
    scan_duration_ms: sampleEpochMs
  });
  assert.equal(legacyOk, false);
  assert.equal(legacyDb.rows.length, 0);

  // Migrated BIGINT schema persists full 13-digit value intact
  const migratedDb = createPostgresTypedMockSupabase({
    scan_duration_ms: 'bigint',
    gemini_duration_ms: 'bigint'
  });
  const migratedOk = await recordEvaluation(migratedDb, {
    user_id: '00000000-0000-0000-0000-000000000001',
    watcher_id: '11111111-1111-1111-1111-111111111111',
    pair: 'EURUSD',
    timeframe: '1h',
    strategy_mode: 'HYBRID',
    decision_score: 85,
    matched_weight: 85,
    possible_weight: 100,
    recommendation: 'PASS',
    mandatory_rules_passed: true,
    matched_rules: ['EMA'],
    failed_rules: [],
    gemini_used: true,
    trade_sent: true,
    trade_reason: 'Valid BIGINT timestamp persistence',
    scan_duration_ms: sampleEpochMs,
    gemini_duration_ms: 1798018812999,
    created_at: sampleEpochMs
  });
  assert.equal(migratedOk, true);
  assert.equal(migratedDb.rows.length, 1);
  assert.equal(migratedDb.rows[0].scan_duration_ms, 1798018812871);
  assert.equal(migratedDb.rows[0].gemini_duration_ms, 1798018812999);
  assert.equal(migratedDb.rows[0].created_at, '2026-12-23T09:40:12.871Z');
});

test('2. Historical records remain accessible and chronological sorting/stats work cleanly across legacy and BIGINT rows', async () => {
  const db = createPostgresTypedMockSupabase({
    scan_duration_ms: 'bigint',
    gemini_duration_ms: 'bigint'
  });

  // Historical integer-era row already in table before ALTER COLUMN TYPE BIGINT
  db.rows.push({
    id: 'hist-1',
    user_id: '00000000-0000-0000-0000-000000000001',
    watcher_id: '11111111-1111-1111-1111-111111111111',
    pair: 'GBPUSD',
    timeframe: '15m',
    strategy_mode: 'RULE_ONLY',
    decision_score: 78,
    matched_weight: 78,
    possible_weight: 100,
    recommendation: 'LIKELY_PASS',
    mandatory_rules_passed: true,
    matched_rules: ['RSI'],
    failed_rules: [],
    gemini_used: false,
    gemini_result: null,
    trade_sent: false,
    trade_reason: 'Historical scan',
    scan_duration_ms: 245,
    gemini_duration_ms: null,
    created_at: '2026-12-01T08:00:00.000Z',
    decision_snapshot: {}
  });

  // Insert newer record using millisecond numeric timestamp
  const newMs = 1798018812871;
  const savedNew = await recordEvaluation(db, {
    user_id: '00000000-0000-0000-0000-000000000001',
    watcher_id: '11111111-1111-1111-1111-111111111111',
    pair: 'EURUSD',
    timeframe: '1h',
    strategy_mode: 'HYBRID',
    decision_score: 92,
    matched_weight: 92,
    possible_weight: 100,
    recommendation: 'PASS',
    mandatory_rules_passed: true,
    matched_rules: ['BOS'],
    failed_rules: [],
    gemini_used: true,
    trade_sent: true,
    trade_reason: 'Current record',
    scan_duration_ms: 410,
    gemini_duration_ms: 315,
    created_at: newMs
  });
  assert.equal(savedNew, true);

  // Query via admin explainability endpoint (sorted descending by created_at)
  const req: any = {
    method: 'GET',
    url: '/api/admin/explainability',
    headers: { authorization: 'Bearer admin-tok' },
    query: {}
  };
  const res = createMockRes();
  await adminHandler(req, res, db);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.logs.length, 2);
  // Newest first (2026-12-23 before 2026-12-01)
  assert.equal(res.body.logs[0].pair, 'EURUSD');
  assert.equal(res.body.logs[0].created_at, '2026-12-23T09:40:12.871Z');
  assert.equal(res.body.logs[1].id, 'hist-1');
  assert.equal(res.body.logs[1].scan_duration_ms, 245);
  assert.equal(res.body.stats.total_scans, 2);
  assert.equal(res.body.stats.signals_sent, 1);
  assert.equal(res.body.stats.avg_scan_duration_ms, Math.round((245 + 410) / 2));
});

test('3. Timestamp helpers do not truncate 64-bit numbers and do not multiply millisecond values by 1000', () => {
  const epochMs = 1798018812871;
  assert.equal(normalizeBigIntMs(epochMs), 1798018812871);
  assert.equal(normalizeBigIntMs('1798018812871'), 1798018812871);
  assert.equal(normalizeBigIntMs(0), 0);
  assert.equal(normalizeBigIntMs(-50), 0);
  assert.equal(normalizeBigIntMs(null), null);

  assert.equal(normalizeEvaluationCreatedAt(epochMs), '2026-12-23T09:40:12.871Z');
  assert.equal(normalizeEvaluationCreatedAt('1798018812871'), '2026-12-23T09:40:12.871Z');
  assert.equal(normalizeEvaluationCreatedAt('2026-12-23T09:40:12.871Z'), '2026-12-23T09:40:12.871Z');
});

test('4. Cron market-watcher initializes scanStart to Date.now() instead of 0 and migration SQL is idempotent', () => {
  const root = process.cwd();
  const cronSrc = fs.readFileSync(path.join(root, 'api/cron/market-watcher.ts'), 'utf8');
  assert.ok(!cronSrc.includes('let scanStart: number = 0;'), 'scanStart must never start at 0 before pre-scan recordEvaluation calls');
  assert.ok(cronSrc.includes('let scanStart: number = Date.now();'), 'scanStart must initialize to Date.now()');

  const migrationSql = fs.readFileSync(
    path.join(root, 'supabase/migration_explainability_bigint_durations.sql'),
    'utf8'
  );
  assert.ok(migrationSql.includes("table_name = 'watcher_evaluations'"));
  assert.ok(migrationSql.includes("column_name = 'scan_duration_ms'"));
  assert.ok(migrationSql.includes("column_name = 'gemini_duration_ms'"));
  assert.ok(migrationSql.includes('TYPE BIGINT'));
  assert.ok(!migrationSql.toUpperCase().includes('DROP TABLE'));
});
