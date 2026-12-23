import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  verifyGeminiCredential,
  GEMINI_VERIFICATION_MESSAGES,
  GEMINI_KEY_VERIFICATION_MODEL,
} from '../src/lib/gemini-verification-service.js';
import { encryptGeminiKey, decryptGeminiKey, isEncryptedGeminiKey } from '../src/lib/gemini-key-crypto.js';
import { resolveUserGeminiKey } from '../src/lib/gemini-key-resolver.js';
import { handleGeminiKeysRequest } from '../api/gemini/keys.js';

interface MockRes {
  statusCode: number;
  headers: Record<string, string>;
  body: any;
  ended: boolean;
  setHeader: (name: string, value: string) => void;
  status: (code: number) => MockRes;
  json: (payload: any) => MockRes;
  end: () => MockRes;
}

function createMockRes(): MockRes {
  const res: MockRes = {
    statusCode: 200,
    headers: {},
    body: undefined,
    ended: false,
    setHeader(name: string, value: string) {
      res.headers[name.toLowerCase()] = value;
    },
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(payload: any) {
      res.body = payload;
      res.ended = true;
      return res;
    },
    end() {
      res.ended = true;
      return res;
    },
  };
  return res;
}

class InMemorySupabase {
  tables: Record<string, Array<Record<string, any>>>;
  usersByToken: Record<string, { id: string; email: string }>;
  auth = {
    getUser: async (token: string) => {
      const user = this.usersByToken[token];
      if (!user) return { data: { user: null }, error: { message: 'Invalid JWT' } };
      return { data: { user }, error: null };
    },
  };

  constructor(
    initialTables: Record<string, Array<Record<string, any>>>,
    usersByToken: Record<string, { id: string; email: string }>
  ) {
    this.tables = initialTables;
    this.usersByToken = usersByToken;
  }

  from(table: string) {
    const db = this;
    let op: 'select' | 'insert' | 'update' | 'delete' = 'select';
    let payload: Record<string, any> | null = null;
    const filters: Array<[string, any]> = [];

    const matchRow = (row: Record<string, any>) => filters.every(([k, v]) => row[k] === v);

    const exec = async () => {
      const rows = db.tables[table];
      if (!rows) {
        return { data: null, error: { code: '42P01', message: `relation "${table}" does not exist` } };
      }

      if (op === 'select') {
        const matched = rows.filter(matchRow).map((r) => ({ ...r }));
        return { data: matched, error: null };
      }

      if (op === 'insert') {
        const newRow = { id: `row_${rows.length + 1}`, ...(payload || {}) };
        rows.push(newRow);
        return { data: [{ ...newRow }], error: null };
      }

      if (op === 'update') {
        const updated: any[] = [];
        for (const r of rows) {
          if (matchRow(r)) {
            Object.assign(r, payload || {});
            updated.push({ ...r });
          }
        }
        return { data: updated, error: null };
      }

      if (op === 'delete') {
        const remaining = rows.filter((r) => !matchRow(r));
        db.tables[table] = remaining;
        return { data: [], error: null };
      }

      return { data: null, error: null };
    };

    const builder: any = {
      select: (_cols?: string) => builder,
      insert: (data: Record<string, any>) => {
        op = 'insert';
        payload = data;
        return builder;
      },
      update: (data: Record<string, any>) => {
        op = 'update';
        payload = data;
        return builder;
      },
      delete: () => {
        op = 'delete';
        return builder;
      },
      eq: (col: string, val: any) => {
        filters.push([col, val]);
        return builder;
      },
      order: () => builder,
      limit: () => builder,
      maybeSingle: async () => {
        const res = await exec();
        if (res.error) return { data: null, error: res.error };
        const rows = Array.isArray(res.data) ? res.data : [];
        return { data: rows[0] || null, error: null };
      },
      then: (resolve: any, reject: any) => exec().then(resolve, reject),
    };

    return builder;
  }
}

async function runTests() {
  process.env.GEMINI_KEY_ENCRYPTION_SECRET = 'test_encryption_secret_for_gaks_ai_keys_32bytes';
  process.env.GEMINI_API_KEY = 'AIzaSySHARED_SERVER_KEY_MUST_NEVER_BE_USED_12345';

  console.log('=== GEMINI API KEY VERIFICATION & STORAGE TEST SUITE ===');

  // Ensure unsupported preview model and client-side direct Gemini verification are removed
  const apiKeysSrc = fs.readFileSync('src/lib/apiKeys.ts', 'utf8');
  assert(!apiKeysSrc.includes('gemini-3.6-flash'), 'apiKeys.ts must not reference deprecated/unsupported gemini-3.6-flash');
  assert(!apiKeysSrc.includes('new GoogleGenAI'), 'Browser apiKeys.ts must not instantiate GoogleGenAI directly client-side');

  // 1. Valid standard API key (AIza...)
  {
    let seenKey = '';
    let seenModel = '';
    const res = await verifyGeminiCredential(
      'AIzaSyValidStandardUserKey1234567890abcdef',
      { userId: 'u_std' },
      {
        createClient: (apiKey) => {
          seenKey = apiKey;
          return {
            interactions: {
              create: async (params) => {
                seenModel = params.model;
                assert.equal(params.store, false);
                return { id: 'int_1', outputs: [{ text: 'OK' }] };
              },
            },
          };
        },
      }
    );
    assert.equal(res.success, true);
    assert.equal(res.status, 'connected');
    assert.equal(res.httpStatus, 200);
    assert.equal(res.credentialType, 'standard');
    assert.equal(res.message, GEMINI_VERIFICATION_MESSAGES.SUCCESS);
    assert.equal(seenKey, 'AIzaSyValidStandardUserKey1234567890abcdef');
    assert.equal(seenModel, GEMINI_KEY_VERIFICATION_MODEL);
    console.log('✅ Scenario 1 Passed: Valid standard AIza... key verified via supported model.');
  }

  // 2. Valid authorization credential (AQ...)
  {
    let seenKey = '';
    const res = await verifyGeminiCredential(
      'AQ.AbCDefGhIjKlMnOpQrStUvWxYz1234567890',
      { userId: 'u_aq' },
      {
        createClient: (apiKey) => {
          seenKey = apiKey;
          return {
            interactions: {
              create: async () => ({ id: 'int_2', outputs: [{ text: 'OK' }] }),
            },
          };
        },
      }
    );
    assert.equal(res.success, true);
    assert.equal(res.credentialType, 'authorization');
    assert.equal(res.status, 'connected');
    assert.equal(seenKey, 'AQ.AbCDefGhIjKlMnOpQrStUvWxYz1234567890');
    console.log('✅ Scenario 2 Passed: Valid authorization AQ... credential verified.');
  }

  // 3. Invalid key (400 + malformed whitespace/short input)
  {
    let callCount = 0;
    const resMalformed = await verifyGeminiCredential('bad key\nwith newline', { userId: 'u_bad' }, {
      createClient: () => {
        callCount++;
        return { interactions: { create: async () => ({}) } };
      },
    });
    assert.equal(resMalformed.success, false);
    assert.equal(resMalformed.status, 'invalid');
    assert.equal(resMalformed.message, GEMINI_VERIFICATION_MESSAGES.INVALID_KEY);
    assert.equal(callCount, 0, 'Malformed header-unsafe credential should fail before network call');

    let badRequestCalls = 0;
    const res400 = await verifyGeminiCredential('AIzaSyWrongFormatKey12345678901234567', { userId: 'u_400' }, {
      createClient: () => ({
        interactions: {
          create: async () => {
            badRequestCalls++;
            throw { status: 400, message: '{"error":{"code":400,"message":"API key not valid.","status":"INVALID_ARGUMENT"}}' };
          },
        },
      }),
    });
    assert.equal(res400.success, false);
    assert.equal(res400.httpStatus, 400);
    assert.equal(res400.status, 'invalid');
    assert.equal(res400.message, GEMINI_VERIFICATION_MESSAGES.INVALID_KEY);
    assert.equal(badRequestCalls, 1, 'Invalid 400 key must never be retried');
    console.log('✅ Scenario 3 Passed: Invalid key classified cleanly without retries.');
  }

  // 4. Gemini 503 outage (with bounded exponential backoff retries) & distinct 500/502 handling
  {
    const backoffDelays: number[] = [];
    let attempts503 = 0;
    const res503 = await verifyGeminiCredential('AIzaSyValidKeyDuring503Outage123456789', { userId: 'u_503' }, {
      maxRetries: 2,
      backoffBaseMs: 100,
      random: () => 0.5,
      sleep: async (ms) => {
        backoffDelays.push(ms);
      },
      createClient: () => ({
        interactions: {
          create: async () => {
            attempts503++;
            throw { status: 503, message: 'Service unavailable due to high demand.' };
          },
        },
      }),
    });
    assert.equal(res503.success, false);
    assert.equal(res503.httpStatus, 503);
    assert.equal(res503.status, 'temporary_error');
    assert.equal(res503.isTemporaryOutage, true);
    assert.equal(res503.canSaveAsPending, true);
    assert.equal(res503.message, GEMINI_VERIFICATION_MESSAGES.TEMPORARY_OUTAGE);
    assert.equal(attempts503, 3, 'Should perform 1 initial + 2 bounded retries on 503');
    assert.equal(backoffDelays.length, 2);
    assert(backoffDelays[1] > backoffDelays[0], 'Backoff should grow exponentially');

    // Distinct 500 and 502 preservation (not collapsed to 503)
    const res502 = await verifyGeminiCredential('AIzaSyValidKeyDuring502Gateway1234567', { userId: 'u_502' }, {
      maxRetries: 0,
      createClient: () => ({
        interactions: {
          create: async () => {
            throw { status: 502, message: 'Bad Gateway' };
          },
        },
      }),
    });
    assert.equal(res502.httpStatus, 502);
    assert.equal(res502.code, 'UPSTREAM_502');
    assert.equal(res502.isTemporaryOutage, true);

    const res500 = await verifyGeminiCredential('AIzaSyValidKeyDuring500Internal123456', { userId: 'u_500' }, {
      maxRetries: 0,
      createClient: () => ({
        interactions: {
          create: async () => {
            throw { status: 500, message: 'Internal error encountered.' };
          },
        },
      }),
    });
    assert.equal(res500.httpStatus, 500);
    assert.equal(res500.code, 'UPSTREAM_500');
    console.log('✅ Scenario 4 Passed: 503 outage bounded retry + backoff and distinct 500/502 handling.');
  }

  // 5. Gemini 429 rate limit
  {
    let attempts429 = 0;
    const res429 = await verifyGeminiCredential('AIzaSyRateLimitedKey1234567890123456', { userId: 'u_429' }, {
      maxRetries: 2,
      createClient: () => ({
        interactions: {
          create: async () => {
            attempts429++;
            throw { status: 429, message: 'RESOURCE_EXHAUSTED: Quota exceeded' };
          },
        },
      }),
    });
    assert.equal(res429.success, false);
    assert.equal(res429.httpStatus, 429);
    assert.equal(res429.status, 'quota_exhausted');
    assert.equal(res429.message, GEMINI_VERIFICATION_MESSAGES.RATE_LIMIT);
    assert.equal(attempts429, 1, '429 must not blindly retry');
    console.log('✅ Scenario 5 Passed: 429 rate limit handled separately without retry loop.');
  }

  // 6. Unauthorized 401 and Forbidden 403
  {
    for (const statusCode of [401, 403]) {
      let calls = 0;
      const resAuth = await verifyGeminiCredential('AIzaSyUnauthorizedKey123456789012345', { userId: `u_${statusCode}` }, {
        maxRetries: 2,
        createClient: () => ({
          interactions: {
            create: async () => {
              calls++;
              throw { status: statusCode, message: statusCode === 401 ? 'UNAUTHENTICATED' : 'PERMISSION_DENIED' };
            },
          },
        }),
      });
      assert.equal(resAuth.success, false);
      assert.equal(resAuth.httpStatus, statusCode);
      assert.equal(resAuth.isTemporaryOutage, false);
      assert.equal(resAuth.canSaveAsPending, false);
      assert.equal(resAuth.message, GEMINI_VERIFICATION_MESSAGES.INVALID_KEY);
      assert.equal(calls, 1, `HTTP ${statusCode} must fail immediately without retry`);
    }
    console.log('✅ Scenario 6 Passed: 401 and 403 fail cleanly with invalid-key message and zero retries.');
  }

  // 7. Timeout
  {
    const resTimeout = await verifyGeminiCredential('AIzaSyHungUpstreamKey123456789012345', { userId: 'u_to' }, {
      timeoutMs: 500,
      maxRetries: 0,
      createClient: () => ({
        interactions: {
          create: () => new Promise(() => {
            // Never resolves -> triggers local timeout abort
          }),
        },
      }),
    });
    assert.equal(resTimeout.success, false);
    assert.equal(resTimeout.httpStatus, 408);
    assert.equal(resTimeout.status, 'timeout');
    assert.equal(resTimeout.isTemporaryOutage, true);
    assert.equal(resTimeout.message, GEMINI_VERIFICATION_MESSAGES.TIMEOUT);
    console.log('✅ Scenario 7 Passed: Verification timeout handled cleanly.');
  }

  // 8 & 9. Concurrent multi-user verification + Per-user failure isolation
  {
    const keysPassedPerUser: Record<string, string> = {};
    const sharedDb = new InMemorySupabase(
      { user_api_keys: [], profiles: [{ id: 'user_A' }, { id: 'user_B' }], watchers: [] },
      {
        tok_A: { id: 'user_A', email: 'a@example.com' },
        tok_B: { id: 'user_B', email: 'b@example.com' },
      }
    );

    const mockVerifyMulti = async (apiKey: string, ctx: any) => {
      keysPassedPerUser[ctx.userId] = apiKey;
      if (ctx.userId === 'user_A') {
        // User A fails with 401 while User B runs concurrently
        return await verifyGeminiCredential(apiKey, ctx, {
          createClient: () => ({
            interactions: {
              create: async () => {
                await new Promise((r) => setTimeout(r, 20));
                throw { status: 401, message: 'API_KEY_INVALID' };
              },
            },
          }),
        });
      }
      return await verifyGeminiCredential(apiKey, ctx, {
        createClient: () => ({
          interactions: {
            create: async () => {
              await new Promise((r) => setTimeout(r, 20));
              return { id: 'ok_B' };
            },
          },
        }),
      });
    };

    const resA = createMockRes();
    const resB = createMockRes();
    await Promise.all([
      handleGeminiKeysRequest(
        {
          method: 'POST',
          headers: { authorization: 'Bearer tok_A' },
          body: { action: 'test', apiKey: 'AIzaSyUserA_BadKey_12345678901234567' },
        },
        resA,
        { supabase: sharedDb, verifyCredential: mockVerifyMulti }
      ),
      handleGeminiKeysRequest(
        {
          method: 'POST',
          headers: { authorization: 'Bearer tok_B' },
          body: { action: 'test', apiKey: 'AIzaSyUserB_GoodKey_9876543210987654' },
        },
        resB,
        { supabase: sharedDb, verifyCredential: mockVerifyMulti }
      ),
    ]);

    assert.equal(keysPassedPerUser['user_A'], 'AIzaSyUserA_BadKey_12345678901234567');
    assert.equal(keysPassedPerUser['user_B'], 'AIzaSyUserB_GoodKey_9876543210987654');
    assert.notEqual(keysPassedPerUser['user_A'], process.env.GEMINI_API_KEY);
    assert.equal(resA.body.success, false);
    assert.equal(resA.body.httpStatus, 401);
    assert.equal(resB.body.success, true);
    assert.equal(resB.body.httpStatus, 200);
    console.log('✅ Scenarios 8 & 9 Passed: Concurrent multi-user verification isolated per user with zero shared key fallback.');
  }

  // 10. Saving and retrieving a verified credential (encrypted at rest, decrypted on server, never leaked to browser)
  {
    const db = new InMemorySupabase(
      { user_api_keys: [], profiles: [{ id: 'user_save' }], watchers: [{ id: 'w1', user_id: 'user_save', status: 'paused' }] },
      { tok_save: { id: 'user_save', email: 'save@example.com' } }
    );
    const plainKey = 'AIzaSySaveVerifiedKey_123456789012345';

    const saveRes = createMockRes();
    await handleGeminiKeysRequest(
      {
        method: 'POST',
        headers: { authorization: 'Bearer tok_save' },
        body: { action: 'save', apiKey: plainKey },
      },
      saveRes,
      {
        supabase: db,
        verifyCredential: async (k) =>
          verifyGeminiCredential(k, { userId: 'user_save' }, {
            createClient: () => ({ interactions: { create: async () => ({ id: 'ok' }) } }),
          }),
      }
    );

    assert.equal(saveRes.statusCode, 200);
    assert.equal(saveRes.body.success, true);
    assert.equal(saveRes.body.verificationStatus, 'verified');
    assert(!JSON.stringify(saveRes.body).includes(plainKey), 'Save HTTP response must never expose raw API key');

    const storedRow = db.tables.user_api_keys[0];
    assert.equal(isEncryptedGeminiKey(storedRow.api_key), true, 'Stored DB value must be encrypted');
    assert.notEqual(storedRow.api_key, plainKey);
    assert.equal(decryptGeminiKey(storedRow.api_key), plainKey);

    // Server-side resolver decrypts transparently
    const resolved = await resolveUserGeminiKey(db, 'user_save', 'w1');
    assert.equal(resolved.keyPresent, true);
    assert.equal(resolved.apiKey, plainKey);
    assert.equal(resolved.status, 'RESOLVED');

    // Browser GET endpoint returns ONLY masked metadata
    const getRes = createMockRes();
    await handleGeminiKeysRequest(
      { method: 'GET', headers: { authorization: 'Bearer tok_save' } },
      getRes,
      { supabase: db }
    );
    assert.equal(getRes.statusCode, 200);
    assert.equal(getRes.body.configured, true);
    assert.equal(getRes.body.verificationStatus, 'verified');
    assert.equal(getRes.body.maskedKey, 'AIza...2345');
    assert(!JSON.stringify(getRes.body).includes(plainKey), 'GET response must never expose full stored API key');
    console.log('✅ Scenario 10 Passed: Verified credential encrypted, resolved on server, and masked from browser.');
  }

  // 11. Pending verification during 503 outage & subsequent verification when Gemini recovers
  {
    const db = new InMemorySupabase(
      { user_api_keys: [], profiles: [{ id: 'user_pend', gemini_status: 'NOT_CONNECTED' }], watchers: [] },
      { tok_pend: { id: 'user_pend', email: 'pend@example.com' } }
    );
    const pendingKey = 'AQ.PendingOutageKey_AbCdEf1234567890';
    let upstreamUp = false;

    const verifyOutageThenRecover = async (k: string, ctx: any) =>
      verifyGeminiCredential(k, ctx, {
        maxRetries: 0,
        createClient: () => ({
          interactions: {
            create: async () => {
              if (!upstreamUp) {
                throw { status: 503, message: 'Service Unavailable' };
              }
              return { id: 'recovered_ok' };
            },
          },
        }),
      });

    // Save during 503 outage -> saved securely as pending_verification
    const savePendingRes = createMockRes();
    await handleGeminiKeysRequest(
      {
        method: 'POST',
        headers: { authorization: 'Bearer tok_pend' },
        body: { action: 'save', apiKey: pendingKey },
      },
      savePendingRes,
      { supabase: db, verifyCredential: verifyOutageThenRecover }
    );
    assert.equal(savePendingRes.statusCode, 200);
    assert.equal(savePendingRes.body.success, true);
    assert.equal(savePendingRes.body.status, 'pending_verification');
    assert.equal(savePendingRes.body.verificationStatus, 'pending_verification');
    assert.equal(db.tables.user_api_keys[0].status, 'pending_verification');
    assert.equal(db.tables.profiles[0].gemini_status, 'PENDING_VERIFICATION');

    // Default resolver must NOT silently treat pending_verification as active/verified
    const resolvedDefault = await resolveUserGeminiKey(db, 'user_pend', 'watcher-check');
    assert.equal(resolvedDefault.keyPresent, false);
    assert.equal(resolvedDefault.status, 'PENDING_VERIFICATION');

    // Confirm invalid keys still CANNOT be saved even when save is attempted
    const saveInvalidRes = createMockRes();
    await handleGeminiKeysRequest(
      {
        method: 'POST',
        headers: { authorization: 'Bearer tok_pend' },
        body: { action: 'save', apiKey: 'AIzaSyInvalidShouldNotSave1234567890' },
      },
      saveInvalidRes,
      {
        supabase: db,
        verifyCredential: async (k, ctx) =>
          verifyGeminiCredential(k, ctx, {
            createClient: () => ({
              interactions: {
                create: async () => {
                  throw { status: 401, message: 'API_KEY_INVALID' };
                },
              },
            }),
          }),
      }
    );
    assert.equal(saveInvalidRes.statusCode, 400);
    assert.equal(saveInvalidRes.body.success, false);
    assert.equal(db.tables.user_api_keys.length, 1, 'Invalid key must never overwrite pending key');

    // Gemini recovers -> user clicks Retry Verification (verify_saved)
    upstreamUp = true;
    const retryRes = createMockRes();
    await handleGeminiKeysRequest(
      {
        method: 'POST',
        headers: { authorization: 'Bearer tok_pend' },
        body: { action: 'verify_saved' },
      },
      retryRes,
      { supabase: db, verifyCredential: verifyOutageThenRecover }
    );
    assert.equal(retryRes.statusCode, 200);
    assert.equal(retryRes.body.success, true);
    assert.equal(retryRes.body.verificationStatus, 'verified');
    assert.equal(retryRes.body.message, GEMINI_VERIFICATION_MESSAGES.SUCCESS);
    assert.equal(db.tables.user_api_keys[0].status, 'active');
    assert.equal(db.tables.profiles[0].gemini_status, 'READY');
    assert(!JSON.stringify(retryRes.body).includes(pendingKey), 'Retry response must never leak raw key');

    // Now default resolver treats key as verified and decrypts it cleanly
    const resolvedAfter = await resolveUserGeminiKey(db, 'user_pend', 'watcher-check');
    assert.equal(resolvedAfter.keyPresent, true);
    assert.equal(resolvedAfter.apiKey, pendingKey);
    assert.equal(resolvedAfter.status, 'RESOLVED');
    console.log('✅ Scenario 11 Passed: Saved pending_verification during 503 outage, then verified once Gemini recovered.');
  }

  console.log('\nALL 11 GEMINI API KEY VERIFICATION & STORAGE SCENARIOS PASSED!');
}

runTests().catch((err) => {
  console.error('TEST SUITE FAILED:', err);
  process.exit(1);
});
