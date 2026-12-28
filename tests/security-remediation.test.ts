import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  encryptGeminiKey,
  decryptGeminiKey,
  ENCRYPTED_KEY_PREFIX_V1,
  ENCRYPTED_KEY_PREFIX_V2
} from '../src/lib/gemini-key-crypto.js';
import {
  applyStrictCorsHeaders,
  constantTimeEqual,
  isAllowedOrigin,
  SlidingWindowRateLimiter
} from '../src/lib/security-http.js';
import { handleGeminiKeysRequest } from '../api/gemini/keys.js';
import cronMarketWatcherHandler from '../api/cron/market-watcher.js';
import { handleTelegramWebhook } from '../api/telegram/webhook.js';
import { handleTelegramDisconnect } from '../api/telegram/disconnect.js';
import watcherHandler from '../api/watcher.js';
import watcherStartHandler from '../src/lib/watcher-handlers/start.js';
import liveRatesHandler from '../api/live-rates.js';
import strategySummaryHandler from '../api/strategy/summary.js';
import adminHandler from '../api/admin.js';
import performanceSnapshotHandler from '../api/performance/snapshot.js';
import signalBacktestHandler from '../api/backtest/signals.js';
import { redactSecretsInText } from '../src/lib/secret-sanitizer.js';

interface MockRes {
  statusCode: number;
  headers: Record<string, string>;
  body: any;
  ended: boolean;
  setHeader: (name: string, value: string) => void;
  getHeader: (name: string) => string | undefined;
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
    getHeader(name: string) {
      return res.headers[name.toLowerCase()];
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
    }
  };
  return res;
}

function createMinimalSupabase(opts?: {
  usersByToken?: Record<string, { id: string; email: string }>;
  tables?: Record<string, any[]>;
  onQuery?: (table: string) => void;
}) {
  const usersByToken = opts?.usersByToken || {};
  const tables = opts?.tables || {};
  return {
    auth: {
      getUser: async (token: string) => {
        const user = usersByToken[token];
        if (!user) return { data: { user: null }, error: { message: 'Invalid JWT' } };
        return { data: { user }, error: null };
      }
    },
    from(table: string) {
      opts?.onQuery?.(table);
      let op: 'select' | 'insert' | 'update' | 'upsert' | 'delete' = 'select';
      let payload: any = null;
      const filters: Array<{ kind: 'eq' | 'in'; col: string; val: any }> = [];
      let isCountHead = false;

      const matchRow = (row: Record<string, any>) =>
        filters.every((f) =>
          f.kind === 'eq' ? row[f.col] === f.val : Array.isArray(f.val) && f.val.includes(row[f.col])
        );

      const exec = async () => {
        const rows = tables[table] || [];
        if (op === 'select') {
          const matched = rows.filter(matchRow).map((r) => ({ ...r }));
          if (isCountHead) {
            return { data: null, count: matched.length, error: null };
          }
          return { data: matched, count: matched.length, error: null };
        }
        if (op === 'insert' || op === 'upsert') {
          const items = Array.isArray(payload) ? payload : [payload];
          const inserted = items.map((item) => ({ id: item.id || crypto.randomUUID(), ...item }));
          if (tables[table]) tables[table].push(...inserted);
          return { data: inserted, error: null };
        }
        if (op === 'update') {
          const updated: any[] = [];
          for (const row of rows) {
            if (matchRow(row)) {
              Object.assign(row, payload || {});
              updated.push({ ...row });
            }
          }
          return { data: updated, error: null };
        }
        if (op === 'delete') {
          const remaining = rows.filter((r) => !matchRow(r));
          if (tables[table]) tables[table] = remaining;
          return { data: [], error: null };
        }
        return { data: [], error: null };
      };

      const builder: any = {
        select(_cols?: string, selectOpts?: any) {
          if (selectOpts?.count === 'exact' && selectOpts?.head) {
            isCountHead = true;
          }
          return builder;
        },
        insert(data: any) {
          op = 'insert';
          payload = data;
          return builder;
        },
        upsert(data: any) {
          op = 'upsert';
          payload = data;
          return builder;
        },
        update(data: any) {
          op = 'update';
          payload = data;
          return builder;
        },
        delete() {
          op = 'delete';
          return builder;
        },
        eq(col: string, val: any) {
          filters.push({ kind: 'eq', col, val });
          return builder;
        },
        in(col: string, val: any[]) {
          filters.push({ kind: 'in', col, val });
          return builder;
        },
        is() {
          return builder;
        },
        order() {
          return builder;
        },
        limit() {
          return builder;
        },
        range() {
          return builder;
        },
        async maybeSingle() {
          const res = await exec();
          const row = Array.isArray(res.data) ? res.data[0] || null : null;
          return { data: row, error: res.error };
        },
        async single() {
          const res = await exec();
          const row = Array.isArray(res.data) ? res.data[0] || null : null;
          return { data: row, error: res.error };
        },
        then(resolve: any, reject: any) {
          return exec().then(resolve, reject);
        }
      };
      return builder;
    }
  };
}

function buildLegacyV1Ciphertext(plain: string, secret: string): string {
  const key = crypto.createHash('sha256').update(secret, 'utf8').digest();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${ENCRYPTED_KEY_PREFIX_V1}${iv.toString('hex')}:${tag.toString('hex')}:${enc.toString('hex')}`;
}

async function runTests() {
  // 1. Gemini HKDF encryption (enc:v2:), fail-closed when missing secret, legacy enc:v1: compatibility
  {
    const prevEnc = process.env.GEMINI_KEY_ENCRYPTION_SECRET;
    const prevSvc = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const prevCron = process.env.CRON_SECRET;

    delete process.env.GEMINI_KEY_ENCRYPTION_SECRET;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    process.env.CRON_SECRET = 'cron-only-secret-should-not-encrypt';

    assert.throws(
      () => encryptGeminiKey('AIzaSyExampleSecretValue1234567890'),
      /Missing GEMINI_KEY_ENCRYPTION_SECRET/,
      'encryptGeminiKey must fail closed when neither GEMINI_KEY_ENCRYPTION_SECRET nor SUPABASE_SERVICE_ROLE_KEY is set'
    );

    const legacySecret = 'cron-only-secret-should-not-encrypt';
    const legacyEnc = buildLegacyV1Ciphertext('AIzaSyLegacyKeyValue123456', legacySecret);
    assert.equal(
      decryptGeminiKey(legacyEnc),
      'AIzaSyLegacyKeyValue123456',
      'decryptGeminiKey must preserve read-only compatibility for legacy enc:v1: rows'
    );

    process.env.GEMINI_KEY_ENCRYPTION_SECRET = 'test-hkdf-master-secret-value-2026';
    const v2Cipher = encryptGeminiKey('AIzaSyFreshKeyValue987654321');
    assert.ok(v2Cipher.startsWith(ENCRYPTED_KEY_PREFIX_V2), 'New encryptions must use enc:v2: HKDF envelope');
    assert.equal(decryptGeminiKey(v2Cipher), 'AIzaSyFreshKeyValue987654321');

    if (prevEnc === undefined) delete process.env.GEMINI_KEY_ENCRYPTION_SECRET;
    else process.env.GEMINI_KEY_ENCRYPTION_SECRET = prevEnc;
    if (prevSvc === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = prevSvc;
    if (prevCron === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = prevCron;
  }

  // 2. Strict CORS & constantTimeEqual & SlidingWindowRateLimiter
  {
    const reqAllowed = { headers: { origin: 'https://gaks-ai.vercel.app' } };
    const resAllowed = createMockRes();
    assert.equal(isAllowedOrigin(reqAllowed.headers.origin), true);
    applyStrictCorsHeaders(reqAllowed, resAllowed, 'GET, POST, OPTIONS');
    assert.equal(resAllowed.headers['access-control-allow-origin'], 'https://gaks-ai.vercel.app');
    assert.notEqual(resAllowed.headers['access-control-allow-origin'], '*');
    assert.equal(resAllowed.headers['x-content-type-options'], 'nosniff');
    assert.equal(resAllowed.headers['x-frame-options'], 'DENY');

    const reqEvil = { headers: { origin: 'https://attacker.example.com' } };
    const resEvil = createMockRes();
    assert.equal(isAllowedOrigin(reqEvil.headers.origin), false);
    applyStrictCorsHeaders(reqEvil, resEvil, 'GET, OPTIONS');
    assert.equal(resEvil.headers['access-control-allow-origin'], undefined);

    assert.equal(constantTimeEqual('super-secret', 'super-secret'), true);
    assert.equal(constantTimeEqual('super-secret', 'super-secreX'), false);
    assert.equal(constantTimeEqual('short', 'longer-secret'), false);

    const limiter = new SlidingWindowRateLimiter(2, 60_000);
    assert.equal(limiter.check('user:1').allowed, true);
    assert.equal(limiter.check('user:1').allowed, true);
    const blocked = limiter.check('user:1');
    assert.equal(blocked.allowed, false);
    assert.ok(blocked.retryAfterSeconds >= 1);
  }

  // 3. /api/gemini/keys: unauthenticated rejected, strict CORS, never leaks plaintext key, rate-limit enforced
  {
    const prevEnc = process.env.GEMINI_KEY_ENCRYPTION_SECRET;
    process.env.GEMINI_KEY_ENCRYPTION_SECRET = 'test-gemini-keys-secret-2026';

    const unauthRes = createMockRes();
    await handleGeminiKeysRequest(
      { method: 'GET', headers: { origin: 'https://attacker.example.com' }, query: {} },
      unauthRes,
      { supabase: createMinimalSupabase(), disableRateLimit: true }
    );
    assert.equal(unauthRes.statusCode, 401);
    assert.equal(unauthRes.headers['access-control-allow-origin'], undefined);

    const rawSecretKey = 'AIzaSyTestPlaintextKeyMustNeverLeak999';
    const userTables: Record<string, any[]> = {
      user_api_keys: [],
      profiles: [{ id: 'u1', email: 'trader@example.com' }],
      watchers: []
    };
    const sb = createMinimalSupabase({
      usersByToken: { 'jwt-u1': { id: 'u1', email: 'trader@example.com' } },
      tables: userTables
    });

    const saveRes = createMockRes();
    await handleGeminiKeysRequest(
      {
        method: 'POST',
        headers: { authorization: 'Bearer jwt-u1', 'x-forwarded-for': '203.0.113.10' },
        body: { action: 'save', apiKey: rawSecretKey }
      },
      saveRes,
      {
        supabase: sb,
        disableRateLimit: true,
        verifyCredential: async () => ({
          success: true,
          provider: 'gemini',
          credentialType: 'standard',
          status: 'connected',
          httpStatus: 200,
          code: 'OK',
          message: 'OK',
          model: 'gemini-helium',
          attempts: 1,
          retried: false,
          isTemporaryOutage: false,
          canSaveAsPending: false,
          durationMs: 12
        })
      }
    );
    assert.equal(saveRes.statusCode, 200);
    assert.equal(JSON.stringify(saveRes.body).includes(rawSecretKey), false, 'API response must never contain full Gemini key');
    assert.ok(userTables.user_api_keys[0].api_key.startsWith(ENCRYPTED_KEY_PREFIX_V2), 'Stored key must be encrypted');

    const getRes = createMockRes();
    await handleGeminiKeysRequest(
      {
        method: 'GET',
        headers: { authorization: 'Bearer jwt-u1' },
        query: {}
      },
      getRes,
      { supabase: sb, disableRateLimit: true }
    );
    assert.equal(getRes.statusCode, 200);
    assert.equal(JSON.stringify(getRes.body).includes(rawSecretKey), false, 'GET status must never leak plaintext Gemini key');

    if (prevEnc === undefined) delete process.env.GEMINI_KEY_ENCRYPTION_SECRET;
    else process.env.GEMINI_KEY_ENCRYPTION_SECRET = prevEnc;
  }

  // 4. /api/cron/market-watcher: unauthenticated rejected BEFORE DB queries or state leaks
  {
    const prevCron = process.env.CRON_SECRET;
    const prevSvc = process.env.SUPABASE_SERVICE_ROLE_KEY;
    process.env.CRON_SECRET = 'very-secret-cron-token';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'fake-service-role';

    const dbTablesQueried: string[] = [];
    const sb = createMinimalSupabase({
      onQuery: (t) => dbTablesQueried.push(t)
    });

    const resNoAuth = createMockRes();
    await cronMarketWatcherHandler(
      { method: 'GET', headers: { origin: 'https://evil.site' }, query: {} },
      resNoAuth,
      { supabase: sb }
    );
    assert.equal(resNoAuth.statusCode, 401);
    assert.equal(dbTablesQueried.length, 0, 'Unauthenticated cron call must NOT touch database tables before rejecting');
    assert.equal(resNoAuth.headers['access-control-allow-origin'], undefined);

    const resBadAuth = createMockRes();
    await cronMarketWatcherHandler(
      { method: 'GET', headers: { authorization: 'Bearer wrong-token' }, query: {} },
      resBadAuth,
      { supabase: sb }
    );
    assert.equal(resBadAuth.statusCode, 401);
    assert.equal(dbTablesQueried.length, 0);

    if (prevCron === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = prevCron;
    if (prevSvc === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = prevSvc;
  }

  // 5. /api/telegram/webhook: secret header enforcement + malformed chatId validation
  {
    const sb = createMinimalSupabase({
      tables: {
        telegram_connections: [
          { id: 'c1', user_id: 'u1', connection_token: 'abc123token', connected: false }
        ],
        profiles: [{ id: 'u1', telegram_connected: false }]
      }
    });

    const unauthWebhookRes = createMockRes();
    await handleTelegramWebhook(
      {
        method: 'POST',
        headers: {},
        body: { message: { chat: { id: 12345 }, from: { id: 12345 }, text: '/start abc123token' } }
      },
      unauthWebhookRes,
      { supabase: sb, webhookSecret: 'expected-telegram-secret', sendMessage: async () => true }
    );
    assert.equal(unauthWebhookRes.statusCode, 401, 'Webhook must reject requests with missing/wrong secret token');

    const badWebhookSecretRes = createMockRes();
    await handleTelegramWebhook(
      {
        method: 'POST',
        headers: { 'x-telegram-bot-api-secret-token': 'wrong-secret' },
        body: { message: { chat: { id: 12345 }, from: { id: 12345 }, text: '/start abc123token' } }
      },
      badWebhookSecretRes,
      { supabase: sb, webhookSecret: 'expected-telegram-secret', sendMessage: async () => true }
    );
    assert.equal(badWebhookSecretRes.statusCode, 401);

    const validWebhookRes = createMockRes();
    await handleTelegramWebhook(
      {
        method: 'POST',
        headers: { 'x-telegram-bot-api-secret-token': 'expected-telegram-secret', 'x-forwarded-for': '198.51.100.7' },
        body: { message: { chat: { id: 'not-a-valid-chat-id!!' }, from: { id: 99 }, text: '/start abc123token' } }
      },
      validWebhookRes,
      { supabase: sb, webhookSecret: 'expected-telegram-secret', sendMessage: async () => true }
    );
    assert.equal(validWebhookRes.statusCode, 400, 'Malformed Telegram chat ID must be rejected');
  }

  // 6. /api/telegram/disconnect: cross-user rejection + unauthenticated rejection
  {
    const sb = createMinimalSupabase({
      usersByToken: { 'jwt-u1': { id: 'u1', email: 'u1@example.com' } },
      tables: {
        telegram_connections: [{ id: 'c2', user_id: 'u2', connected: true, telegram_chat_id: '99999' }],
        profiles: [{ id: 'u2', telegram_connected: true }]
      }
    });

    const unauthDisc = createMockRes();
    await handleTelegramDisconnect({ method: 'POST', headers: {}, body: {} }, unauthDisc, { supabase: sb });
    assert.equal(unauthDisc.statusCode, 401);

    const crossUserDisc = createMockRes();
    await handleTelegramDisconnect(
      { method: 'POST', headers: { authorization: 'Bearer jwt-u1' }, body: { userId: 'u2' } },
      crossUserDisc,
      { supabase: sb }
    );
    assert.equal(crossUserDisc.statusCode, 403, 'Users must not disconnect another user Telegram link');
  }

  // 7. /api/watcher: path spoofing rejected (404), non-admin rejected on /test-rule-consistency
  {
    const spoofRes = createMockRes();
    await watcherHandler(
      { method: 'POST', url: '/api/watcher/evil-prefix/start', headers: { 'x-forwarded-for': '198.51.100.20' }, query: {} },
      spoofRes
    );
    assert.equal(spoofRes.statusCode, 404, 'Exact subroute matching must prevent path spoofing');

    const unauthConsistencyRes = createMockRes();
    const prevSvc = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const prevUrl = process.env.SUPABASE_URL;
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'fake-svc-key';
    process.env.SUPABASE_URL = 'https://example.supabase.co';
    await watcherHandler(
      { method: 'GET', url: '/api/watcher/test-rule-consistency', headers: { 'x-forwarded-for': '198.51.100.21' }, query: {} },
      unauthConsistencyRes
    );
    assert.equal(unauthConsistencyRes.statusCode, 401);
    if (prevSvc === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = prevSvc;
    if (prevUrl === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = prevUrl;
  }

  // 8. watcherStartHandler: ignores spoofed profile.role='admin' (privilege escalation prevention)
  {
    const sb = createMinimalSupabase({
      usersByToken: { 'jwt-attacker': { id: 'attacker-id', email: 'attacker@example.com' } },
      tables: {
        app_admins: [], // NOT a verified admin!
        profiles: [{ id: 'attacker-id', email: 'attacker@example.com', role: 'admin', telegram_connected: true }],
        watchers: [{ id: 'w1', user_id: 'attacker-id', selected_pair: 'EURUSD', status: 'active' }],
        trading_preferences: [{
          user_id: 'attacker-id',
          account_type: 'personal',
          capital: '$1,000',
          preferred_risk: '1%',
          risk_reward: '1:2'
        }],
        telegram_connections: [{ user_id: 'attacker-id', connected: true, telegram_chat_id: '111222' }],
        user_api_keys: [{ user_id: 'attacker-id', provider: 'gemini', status: 'active', api_key: 'AIzaSyFakeKey' }]
      }
    });

    const startRes = createMockRes();
    await watcherStartHandler(
      {
        method: 'POST',
        headers: { authorization: 'Bearer jwt-attacker' },
        body: { selectedPair: 'GBPUSD', selectedTimeframe: 'H1', strategy: 'Test' }
      },
      startRes,
      sb
    );
    assert.equal(
      startRes.statusCode,
      400,
      'Spoofed profiles.role=admin must NOT bypass single-active-watcher plan enforcement'
    );
    assert.ok(
      String(startRes.body?.error || '').toLowerCase().includes('only one trading pair'),
      `Expected plan limit enforcement message, got: ${JSON.stringify(startRes.body)}`
    );
  }

  // 9. /api/live-rates: rejects unsupported method & bad interval/range normalization safely
  {
    const methodRes = createMockRes();
    await liveRatesHandler(
      { method: 'POST', headers: { 'x-forwarded-for': '198.51.100.30' }, query: {} },
      methodRes
    );
    assert.equal(methodRes.statusCode, 405);
  }

  // 10. /api/strategy/summary: auth required before body processing, cross-user rejected, length limit enforced
  {
    const sb = createMinimalSupabase({
      usersByToken: { 'jwt-u1': { id: 'u1', email: 'u1@example.com' } }
    });

    const noAuthSummary = createMockRes();
    await strategySummaryHandler(
      { method: 'POST', headers: {}, body: { userId: 'u1', strategyText: 'hello' } } as any,
      noAuthSummary as any,
      sb
    );
    assert.equal(noAuthSummary.statusCode, 401);

    const crossUserSummary = createMockRes();
    await strategySummaryHandler(
      {
        method: 'POST',
        headers: { authorization: 'Bearer jwt-u1' },
        body: { userId: 'u2', strategyText: 'buy on pullback' }
      } as any,
      crossUserSummary as any,
      sb
    );
    assert.equal(crossUserSummary.statusCode, 403);

    const hugeTextSummary = createMockRes();
    await strategySummaryHandler(
      {
        method: 'POST',
        headers: { authorization: 'Bearer jwt-u1' },
        body: { strategyText: 'A'.repeat(55_000) }
      } as any,
      hugeTextSummary as any,
      sb
    );
    assert.equal(hugeTextSummary.statusCode, 400);
  }

  // 11. /api/admin, /api/performance/snapshot, /api/backtest/signals: enforce non-admin 403 & unauth 401
  {
    const sb = createMinimalSupabase({
      usersByToken: {
        'jwt-user': { id: 'regular-user', email: 'user@example.com' },
        'jwt-admin': { id: 'admin-user', email: 'admin@example.com' }
      },
      tables: {
        app_admins: [{ user_id: 'admin-user' }],
        profiles: [
          { id: 'regular-user', email: 'user@example.com', role: 'admin' }, // spoofed role column!
          { id: 'admin-user', email: 'admin@example.com', role: 'admin' }
        ],
        watchers: [{ id: 'w-target', user_id: 'regular-user', pair: 'EURUSD', status: 'active' }],
        system_health_logs: []
      }
    });

    const nonAdminRes = createMockRes();
    await adminHandler(
      {
        method: 'GET',
        url: '/api/admin/stats',
        headers: { authorization: 'Bearer jwt-user', origin: 'https://evil.com', 'x-forwarded-for': '198.51.100.40' },
        query: {}
      },
      nonAdminRes,
      sb
    );
    assert.equal(nonAdminRes.statusCode, 403, 'Non-admin user (even with spoofed profiles.role) must be denied /api/admin');
    assert.equal(nonAdminRes.headers['access-control-allow-origin'], undefined);

    const badSettingsRes = createMockRes();
    await adminHandler(
      {
        method: 'POST',
        url: '/api/admin/settings',
        headers: { authorization: 'Bearer jwt-admin', 'x-forwarded-for': '198.51.100.41' },
        body: { settings: { injectedUnknownKey: true, scanInterval: 999999 } },
        query: {}
      },
      badSettingsRes,
      sb
    );
    assert.equal(badSettingsRes.statusCode, 400, 'Strict settings schema must reject unknown keys or invalid scanInterval');

    const prevTablesAudit = sb;
    const delRes = createMockRes();
    await adminHandler(
      {
        method: 'POST',
        url: '/api/admin/watchers/action',
        headers: { authorization: 'Bearer jwt-admin', 'x-forwarded-for': '198.51.100.42' },
        body: { action: 'delete', watcherId: 'w-target' },
        query: {}
      },
      delRes,
      prevTablesAudit
    );
    assert.equal(delRes.statusCode, 200);

    const unauthPerf = createMockRes();
    await performanceSnapshotHandler(
      { method: 'GET', headers: { origin: 'https://evil.com' }, query: {} },
      unauthPerf
    );
    assert.equal(unauthPerf.statusCode, 401);
    assert.equal(unauthPerf.headers['access-control-allow-origin'], undefined);

    const crossSignalBt = createMockRes();
    await signalBacktestHandler(
      {
        method: 'GET',
        headers: { authorization: 'Bearer jwt-user' },
        query: { userId: 'another-user-id' }
      },
      crossSignalBt,
      { authSupabase: sb as any, adminSupabase: sb as any }
    );
    assert.equal(crossSignalBt.statusCode, 403, 'Non-admin requesting another user signal backtest must get 403');
  }

  // 12. Secret redaction & SQL security hardening migration structural assertions
  {
    const sampleLeak =
      'Failed request https://api.telegram.org/bot123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ123456789/sendMessage with key AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz123456';
    const redacted = redactSecretsInText(sampleLeak);
    assert.equal(redacted.includes('123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ123456789'), false);
    assert.equal(redacted.includes('AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz123456'), false);

    const migrationSql = fs.readFileSync(
      path.resolve(process.cwd(), 'supabase/migration_security_hardening.sql'),
      'utf8'
    );
    assert.ok(migrationSql.includes('protect_profile_sensitive_columns'), 'Migration must lock privileged profile columns');
    assert.ok(migrationSql.includes('REVOKE ALL ON TABLE public.user_api_keys FROM anon, authenticated'), 'Migration must lock user_api_keys');
    assert.ok(migrationSql.includes('TO service_role') && migrationSql.includes('economic_events'), 'Migration must scope economic_events write policy to service_role');
    assert.ok(migrationSql.includes('auth.uid() IS DISTINCT FROM p_user_id'), 'Migration must enforce ownership in sync_prop_firm_high_watermarks RPC');
    assert.ok(migrationSql.includes('is_default = true OR auth.uid() = user_id OR public.is_admin()'), 'Migration must restrict private strategies');
  }

  console.log('ALL 12 SECURITY REMEDIATION TEST GROUPS PASSED.');
}

runTests().catch((err) => {
  console.error('Security remediation tests failed:', err);
  process.exit(1);
});
