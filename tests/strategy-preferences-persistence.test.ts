import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  encodeAccountTypeWithSpread,
  formatSpreadNumber,
  normalizeSpreadProtectionSettings,
  parseSpreadFromAccountType,
  validateSpreadProtectionSettingsInput
} from '../src/lib/spread-units.js';
import {
  formatActionablePreferencesError,
  isMissingSpreadColumnsError,
  saveTradingPreferencesRemote
} from '../src/lib/preferences-persistence.js';
import spreadSettingsHandler from '../src/lib/watcher-handlers/spread-settings.js';

type AsyncTestFn = () => void | Promise<void>;

const tests: Array<{ name: string; fn: AsyncTestFn }> = [];

function test(name: string, fn: AsyncTestFn) {
  tests.push({ name, fn });
}

interface MockDbOptions {
  hasSpreadColumns: boolean;
  simulateNetworkFailures?: number;
  simulateRlsError?: boolean;
  simulateNullConfirmation?: boolean;
  initialRow?: Record<string, any> | null;
}

function createMockSupabase(options: MockDbOptions) {
  const store = new Map<string, Record<string, any>>();
  if (options.initialRow?.user_id) {
    store.set(options.initialRow.user_id, { ...options.initialRow });
  }

  let upsertAttempts = 0;
  let networkFailuresRemaining = options.simulateNetworkFailures ?? 0;

  const allowedCoreCols = new Set([
    'user_id',
    'capital',
    'custom_capital',
    'preferred_risk',
    'risk_reward',
    'account_type',
    'preferred_sessions',
    'preferred_timeframes',
    'strategy_text',
    'strategy_summary',
    'news_restriction_enabled',
    'news_buffer_before_minutes',
    'news_buffer_after_minutes',
    'updated_at'
  ]);
  const spreadCols = new Set([
    'high_spread_protection_enabled',
    'max_spread_pips',
    'symbol_spread_limits'
  ]);

  const recordedUpserts: Array<{ payload: Record<string, any>; conflictKey?: string }> = [];

  const client = {
    recordedUpserts,
    store,
    getUpsertAttempts: () => upsertAttempts,
    from(table: string) {
      assert.equal(table, 'trading_preferences', 'Only trading_preferences should be written by preferences persistence');
      return {
        upsert(payload: Record<string, any>, opts?: { onConflict?: string }) {
          upsertAttempts++;
          recordedUpserts.push({ payload: { ...payload }, conflictKey: opts?.onConflict });

          const execute = async () => {
            if (networkFailuresRemaining > 0) {
              networkFailuresRemaining--;
              throw new TypeError('Failed to fetch');
            }

            if (options.simulateRlsError) {
              return {
                data: null,
                error: {
                  code: '42501',
                  status: 403,
                  message: 'new row violates row-level security policy for table "trading_preferences"'
                }
              };
            }

            if (!options.hasSpreadColumns) {
              const missingCol = Object.keys(payload).find((k) => spreadCols.has(k));
              if (missingCol) {
                return {
                  data: null,
                  error: {
                    code: '42703',
                    status: 400,
                    message: `column trading_preferences.${missingCol} does not exist`
                  }
                };
              }
            }

            if (options.simulateNullConfirmation) {
              return { data: null, error: null };
            }

            const sanitizedRow: Record<string, any> = {};
            for (const [k, v] of Object.entries(payload)) {
              if (allowedCoreCols.has(k) || (options.hasSpreadColumns && spreadCols.has(k))) {
                sanitizedRow[k] = v;
              }
            }

            const existing = store.get(payload.user_id) || {};
            const merged = { ...existing, ...sanitizedRow };
            store.set(payload.user_id, merged);
            return { data: { ...merged }, error: null };
          };

          return {
            select() {
              return {
                maybeSingle: execute
              };
            }
          };
        }
      };
    }
  };

  return client;
}

// ---------------------------------------------------------------------------
// 1. Live schema fallback (42703 unmigrated spread columns): saves GBPUSD=2,
//    London/New York/Tokyo sessions, M5/M15/H1 timeframes cleanly and restores
// ---------------------------------------------------------------------------
test('1. Saves GBPUSD=2, London/NY/Tokyo sessions, and M5/M15/H1 timeframes when DB lacks spread columns (42703 fallback)', async () => {
  const userId = 'user-1111-aaaa';
  const db = createMockSupabase({
    hasSpreadColumns: false,
    initialRow: {
      user_id: userId,
      strategy_text: '# Custom Order Block Strategy',
      capital: '$1,000',
      account_type: 'personal|MODE:FIXED_LOT|LOT:0.05|MAXLOSS:150|ANALYSIS:HYBRID'
    }
  });

  const spreadInput = validateSpreadProtectionSettingsInput({
    high_spread_protection_enabled: true,
    max_spread_pips: 2.5,
    symbol_spread_limits: { GBPUSD: 2 }
  });
  assert.equal(spreadInput.valid, true);
  assert.ok(spreadInput.normalized);

  const res = await saveTradingPreferencesRemote(db, {
    userId,
    payload: {
      capital: '$10,000',
      custom_capital: '',
      preferred_risk: '1.5%',
      risk_reward: '1:3',
      account_type: 'personal|MODE:FIXED_LOT|LOT:0.05|MAXLOSS:150|ANALYSIS:HYBRID',
      preferred_sessions: ['London', 'New York', 'Tokyo'],
      preferred_timeframes: ['M5', 'M15', 'H1'],
      news_restriction_enabled: true,
      news_buffer_before_minutes: 30,
      news_buffer_after_minutes: 15,
      updated_at: '2026-12-06T12:00:00.000Z'
    },
    spreadSettings: spreadInput.normalized
  });

  assert.equal(res.success, true);
  assert.equal(res.persistedViaAccountTypeFallback, true);
  assert.equal(db.getUpsertAttempts(), 2);
  assert.equal(db.recordedUpserts[0].conflictKey, 'user_id');
  assert.equal(db.recordedUpserts[1].conflictKey, 'user_id');

  // Confirmed row restored on reload / cross-device login
  const persisted = db.store.get(userId)!;
  assert.ok(persisted);
  assert.equal(persisted.strategy_text, '# Custom Order Block Strategy');
  assert.equal(persisted.capital, '$10,000');
  assert.equal(persisted.preferred_risk, '1.5%');
  assert.equal(persisted.risk_reward, '1:3');
  assert.deepEqual(persisted.preferred_sessions, ['London', 'New York', 'Tokyo']);
  assert.deepEqual(persisted.preferred_timeframes, ['M5', 'M15', 'H1']);
  assert.equal(persisted.news_restriction_enabled, true);
  assert.equal(persisted.news_buffer_before_minutes, 30);
  assert.equal(persisted.news_buffer_after_minutes, 15);

  // Legacy account_type tokens remain intact alongside |SPREAD:...
  assert.ok(persisted.account_type.startsWith('personal|MODE:FIXED_LOT|LOT:0.05|MAXLOSS:150|ANALYSIS:HYBRID|SPREAD:'));

  // Simulate reload normalization from remote record
  const restoredSpread = normalizeSpreadProtectionSettings(persisted);
  assert.equal(restoredSpread.enabled, true);
  assert.equal(restoredSpread.defaultMaxSpread, 2.5);
  assert.deepEqual(restoredSpread.symbolSpreadLimits, { GBPUSD: 2 });
  assert.equal(formatSpreadNumber(restoredSpread.symbolSpreadLimits.GBPUSD), '2.0');
});

// ---------------------------------------------------------------------------
// 2. Full migrated schema: persists both dedicated columns and account_type
//    metadata in a single upsert without needing fallback
// ---------------------------------------------------------------------------
test('2. Persists directly to dedicated spread columns when migration columns exist', async () => {
  const userId = 'user-2222-bbbb';
  const db = createMockSupabase({ hasSpreadColumns: true });

  const res = await saveTradingPreferencesRemote(db, {
    userId,
    payload: {
      capital: '$500',
      custom_capital: '',
      preferred_risk: '1%',
      risk_reward: '1:2',
      account_type: 'prop|MODE:AUTO_RISK|LOT:0.01|MAXLOSS:200|ANALYSIS:RULE_ONLY',
      preferred_sessions: ['London', 'New York', 'Tokyo'],
      preferred_timeframes: ['M5', 'M15', 'H1'],
      news_restriction_enabled: false,
      news_buffer_before_minutes: 30,
      news_buffer_after_minutes: 30,
      updated_at: '2026-12-06T12:00:00.000Z'
    },
    spreadSettings: {
      high_spread_protection_enabled: true,
      max_spread_pips: 2.0,
      symbol_spread_limits: { GBPUSD: 2 }
    }
  });

  assert.equal(res.success, true);
  assert.equal(res.persistedViaAccountTypeFallback, false);
  assert.equal(db.getUpsertAttempts(), 1);
  assert.equal(res.data?.high_spread_protection_enabled, true);
  assert.equal(res.data?.max_spread_pips, 2.0);
  assert.deepEqual(res.data?.symbol_spread_limits, { GBPUSD: 2 });
  assert.deepEqual(res.data?.preferred_sessions, ['London', 'New York', 'Tokyo']);
  assert.deepEqual(res.data?.preferred_timeframes, ['M5', 'M15', 'H1']);

  const restoredSpread = normalizeSpreadProtectionSettings(res.data);
  assert.equal(restoredSpread.enabled, true);
  assert.deepEqual(restoredSpread.symbolSpreadLimits, { GBPUSD: 2 });
});

// ---------------------------------------------------------------------------
// 3. Preserves unrelated account_type tokens and handles null account_type safely
// ---------------------------------------------------------------------------
test('3. account_type encoding preserves MODE/LOT/MAXLOSS/ANALYSIS and null account_type defaults safely', () => {
  const encoded = encodeAccountTypeWithSpread(
    'personal|MODE:FIXED_LOT|LOT:0.25|MAXLOSS:500|ANALYSIS:RULE_ONLY|SPREAD:0;2;EURUSD=1.5',
    {
      high_spread_protection_enabled: true,
      max_spread_pips: 2.0,
      symbol_spread_limits: { GBPUSD: 2 }
    }
  );

  assert.equal(
    encoded,
    'personal|MODE:FIXED_LOT|LOT:0.25|MAXLOSS:500|ANALYSIS:RULE_ONLY|SPREAD:1;2;GBPUSD=2'
  );
  // Ensure ANALYSIS regex still matches cleanly without leaking SPREAD metadata
  const amMatch = encoded.match(/ANALYSIS:([^|]+)/);
  assert.equal(amMatch?.[1], 'RULE_ONLY');

  const parsed = parseSpreadFromAccountType(encoded);
  assert.equal(parsed.found, true);
  assert.equal(parsed.high_spread_protection_enabled, true);
  assert.equal(parsed.max_spread_pips, 2);
  assert.deepEqual(parsed.symbol_spread_limits, { GBPUSD: 2 });

  // Null/empty record defaults to disabled without throwing
  const nullNormalized = normalizeSpreadProtectionSettings({ account_type: null });
  assert.equal(nullNormalized.enabled, false);
  assert.equal(nullNormalized.defaultMaxSpread, 2.0);
  assert.deepEqual(nullNormalized.symbolSpreadLimits, {});
});

// ---------------------------------------------------------------------------
// 4. Remote failure modes: missing session, RLS violation, network failure,
//    and missing DB confirmation all return success=false + actionable message
// ---------------------------------------------------------------------------
test('4. Simulated remote failures never report false success and emit actionable errors', async () => {
  // Missing user ID / auth
  const noAuthRes = await saveTradingPreferencesRemote(createMockSupabase({ hasSpreadColumns: false }), {
    userId: '',
    payload: { capital: '$1,000' }
  });
  assert.equal(noAuthRes.success, false);
  assert.equal(noAuthRes.isAuthError, true);
  assert.match(noAuthRes.errorMessage || '', /sign in|session/i);

  // RLS policy error (42501)
  const rlsDb = createMockSupabase({ hasSpreadColumns: false, simulateRlsError: true });
  const rlsRes = await saveTradingPreferencesRemote(rlsDb, {
    userId: 'user-rls',
    payload: { capital: '$1,000' },
    spreadSettings: {
      high_spread_protection_enabled: true,
      max_spread_pips: 2.0,
      symbol_spread_limits: { GBPUSD: 2 }
    }
  });
  assert.equal(rlsRes.success, false);
  assert.equal(rlsRes.isAuthError, true);
  assert.match(rlsRes.errorMessage || '', /42501|permission|row-level security/i);

  // Persistent network failure (exhausts retry)
  const netDb = createMockSupabase({ hasSpreadColumns: false, simulateNetworkFailures: 5 });
  const netRes = await saveTradingPreferencesRemote(netDb, {
    userId: 'user-net',
    payload: { capital: '$1,000' }
  });
  assert.equal(netRes.success, false);
  assert.equal(netRes.isNetworkError, true);
  assert.match(netRes.errorMessage || '', /network error.*local copy retained/i);

  // Transient single network failure succeeds on automatic retry
  const flakyDb = createMockSupabase({ hasSpreadColumns: false, simulateNetworkFailures: 1 });
  const flakyRes = await saveTradingPreferencesRemote(flakyDb, {
    userId: 'user-flaky',
    payload: {
      capital: '$1,000',
      preferred_sessions: ['London', 'New York', 'Tokyo'],
      preferred_timeframes: ['M5', 'M15', 'H1']
    },
    spreadSettings: {
      high_spread_protection_enabled: true,
      max_spread_pips: 2.0,
      symbol_spread_limits: { GBPUSD: 2 }
    }
  });
  assert.equal(flakyRes.success, true);
  assert.equal(flakyRes.persistedViaAccountTypeFallback, true);

  // Null confirmation row (write did not return row)
  const nullConfDb = createMockSupabase({ hasSpreadColumns: true, simulateNullConfirmation: true });
  const nullConfRes = await saveTradingPreferencesRemote(nullConfDb, {
    userId: 'user-null-conf',
    payload: { capital: '$1,000' }
  });
  assert.equal(nullConfRes.success, false);
  assert.match(nullConfRes.errorMessage || '', /did not return a confirmed preferences record/i);
});

// ---------------------------------------------------------------------------
// 5. Missing-column detection & error formatter boundaries
// ---------------------------------------------------------------------------
test('5. Missing-column error classifier only triggers for unmigrated spread columns', () => {
  assert.equal(
    isMissingSpreadColumnsError({
      code: '42703',
      message: 'column trading_preferences.high_spread_protection_enabled does not exist'
    }),
    true
  );
  assert.equal(
    isMissingSpreadColumnsError({
      code: 'PGRST204',
      message: "Could not find the 'symbol_spread_limits' column of 'trading_preferences' in the schema cache"
    }),
    true
  );
  assert.equal(
    isMissingSpreadColumnsError({
      code: '42703',
      message: 'column trading_preferences.some_unrelated_column does not exist'
    }),
    false
  );

  const authFormatted = formatActionablePreferencesError({ code: '42501', message: 'permission denied' });
  assert.equal(authFormatted.isAuthError, true);
  assert.equal(authFormatted.isNetworkError, false);
});

// ---------------------------------------------------------------------------
// 6. API endpoint & RLS isolation checks
// ---------------------------------------------------------------------------
test('6. /api/watcher/spread-settings rejects unauthenticated requests (401) and enforces user isolation', async () => {
  const makeMockRes = () => {
    const out: { statusCode: number; body: any } = { statusCode: 200, body: null };
    return {
      out,
      setHeader() {},
      status(code: number) {
        out.statusCode = code;
        return this;
      },
      json(payload: any) {
        out.body = payload;
        return this;
      },
      end() {
        return this;
      }
    };
  };

  // Unauthenticated -> 401
  const res401 = makeMockRes();
  await spreadSettingsHandler({ method: 'GET', headers: {} }, res401);
  assert.equal(res401.out.statusCode, 401);
  assert.equal(res401.out.body?.success, false);

  // Schema & migration RLS check (never disables RLS, checks auth.uid() = user_id)
  const schemaSql = fs.readFileSync(path.join(process.cwd(), 'supabase_schema.sql'), 'utf8');
  const migrationSql = fs.readFileSync(path.join(process.cwd(), 'supabase/migration_high_spread_protection.sql'), 'utf8');

  assert.match(schemaSql, /ALTER TABLE public\.trading_preferences ENABLE ROW LEVEL SECURITY;/i);
  assert.match(schemaSql, /CREATE POLICY "Users can read own trading preferences"[\s\S]*USING \(auth\.uid\(\) = user_id\);/);
  assert.match(schemaSql, /CREATE POLICY "Users can insert own trading preferences"[\s\S]*WITH CHECK \(auth\.uid\(\) = user_id\);/);
  assert.match(schemaSql, /CREATE POLICY "Users can update own trading preferences"[\s\S]*USING \(auth\.uid\(\) = user_id\);/);
  assert.match(migrationSql, /WITH CHECK \(auth\.uid\(\) = user_id\);/);
  assert.doesNotMatch(schemaSql, /DISABLE ROW LEVEL SECURITY/i);
});

// ---------------------------------------------------------------------------
// 7. Save confirmation UI & App.tsx concurrency/state invariants
// ---------------------------------------------------------------------------
test('7. App.tsx & StrategyTab.tsx enforce Saving..., duplicate submit lock, and confirmed remote sync only', () => {
  const appSrc = fs.readFileSync(path.join(process.cwd(), 'src/App.tsx'), 'utf8');
  const strategySrc = fs.readFileSync(path.join(process.cwd(), 'src/components/StrategyTab.tsx'), 'utf8');
  const settingsSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/SettingsTab.tsx'), 'utf8');

  // Duplicate submission guard + loading indicator
  assert.match(appSrc, /if \(isSavingPrefsRef\.current\) return;/);
  assert.match(appSrc, /isSavingPrefsRef\.current = true;\s*setIsSavingPrefs\(true\);/);
  assert.match(strategySrc, /disabled=\{!isPrefsDirty \|\| isSavingPrefs\}/);
  assert.match(strategySrc, /<span>Saving\.\.\.<\/span>/);
  assert.match(settingsSrc, /disabled=\{isSavingPrefs\}/);
  assert.match(settingsSrc, /Saving\.\.\./);

  // Success banner/toast ONLY after remoteRes.success && remoteRes.data
  const failBranchIdx = appSrc.indexOf('if (!remoteRes.success || !remoteRes.data)');
  const syncCallIdx = appSrc.indexOf('syncPrefsStateAndLocalStorage(remoteRes.data);', failBranchIdx);
  const successStatusIdx = appSrc.indexOf('setPrefsSaveStatus({ type: \'success\', message: "Preferences saved successfully" });');
  assert.ok(failBranchIdx > 0, 'Must verify remoteRes.success && remoteRes.data');
  assert.ok(syncCallIdx > failBranchIdx, 'Must sync local state/storage from confirmed remote record after remote check');
  assert.ok(successStatusIdx > syncCallIdx, 'Must show "Preferences saved successfully" only after remote confirmation & sync');

  // Failure branch must NOT reset initialPrefs (must retain dirty state + local copy)
  const failBranchSnippet = appSrc.slice(failBranchIdx, failBranchIdx + 500);
  assert.equal(failBranchSnippet.includes('setInitialPrefs'), false);
  assert.equal(failBranchSnippet.includes('syncPrefsStateAndLocalStorage'), false);

  // Null-safe account_type guard in syncPrefsStateAndLocalStorage
  assert.match(appSrc, /const rawAccountType = data\.account_type \? String\(data\.account_type\) : '';/);

  // Never expose service role key in frontend src/App.tsx or components
  assert.equal(appSrc.includes('SUPABASE_SERVICE_ROLE_KEY'), false);
  assert.equal(strategySrc.includes('SUPABASE_SERVICE_ROLE_KEY'), false);
});

async function main() {
  console.log(`=== STRATEGY PREFERENCES PERSISTENCE SUITE (${tests.length} TESTS) ===`);
  let passed = 0;
  let failed = 0;

  for (const t of tests) {
    try {
      await t.fn();
      console.log(`✅ PASS: ${t.name}`);
      passed++;
    } catch (err) {
      console.error(`❌ FAIL: ${t.name}`);
      console.error(err);
      failed++;
      process.exitCode = 1;
    }
  }

  console.log(`\nSummary: ${passed}/${tests.length} passed, ${failed} failed.`);
}

main();
