import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  completeAdminTelegramLinkFromWebhook,
  drainMonitoringOutbox,
  generateAdminTelegramLinkToken,
  getAdminMonitoringSettings,
  getMonitoringDashboardSnapshot,
  maskTelegramChatId,
  reportDatabaseMonitoringFailure,
  reportMonitoringEvent,
  resetMonitoringMemoryForTests,
  resolveDatabaseMonitoringRecovery,
  resolveMonitoringEvent,
  sendAdminTestNotification,
  setMonitoringTransportForTests,
  updateAdminMonitoringSettings,
} from '../src/lib/admin-monitoring.js';
import { MarketDataGateway } from '../src/lib/market-data-gateway.js';
import {
  recordGeminiRuntimeOutcome,
  recordGeminiVerificationOutcome,
} from '../src/lib/gemini-monitoring.js';
import {
  evaluateZeroActiveWatchers,
  recordActiveWatchersObserved,
  recordCronExecutionOutcome,
  resetWatcherMonitoringMemoryForTests,
} from '../src/lib/watcher-monitoring.js';
import { recordIntentionalWatcherStop } from '../src/lib/admin-monitoring.js';
import { verifyAdminAuth, ADMIN_EMAIL } from '../src/lib/auth-admin.js';
import adminHandler from '../api/admin.js';
import { handleTelegramWebhook } from '../api/telegram/webhook.js';
import { adminApiRateLimiter, telegramWebhookRateLimiter } from '../src/lib/security-http.js';

interface SentTelegramMessage {
  chatId: string;
  text: string;
  parseMode?: string;
}

function createMockRes() {
  const res: any = {
    statusCode: 200,
    headers: {} as Record<string, string>,
    body: undefined as any,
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
    },
  };
  return res;
}

function createFreshCandlesPayload(count = 15) {
  const now = Date.now();
  const values = [];
  for (let i = 0; i < count; i++) {
    const dt = new Date(now - i * 5 * 60 * 1000).toISOString().replace('T', ' ').slice(0, 19);
    const base = 50000 + (count - i) * 10;
    values.push({
      datetime: dt,
      open: String(base),
      high: String(base + 25),
      low: String(base - 15),
      close: String(base + 12),
      volume: '100',
    });
  }
  return { status: 'ok', values };
}

function createFakeSupabase(opts: {
  usersByToken?: Record<string, { id: string; email: string }>;
  appAdminUserIds?: string[];
  telegramConnections?: any[];
} = {}) {
  const usersByToken = opts.usersByToken || {};
  const appAdmins = new Set(opts.appAdminUserIds || []);
  const telegramConnections = opts.telegramConnections || [];
  let settingsRow: any = {
    id: 'global',
    enabled: true,
    admin_telegram_chat_id_encrypted: null,
    admin_telegram_chat_id_masked: null,
    admin_telegram_username: null,
    admin_telegram_linked_at: null,
    admin_link_token_hash: null,
    admin_link_token_expires_at: null,
    categories: {
      twelve_data: true,
      gemini: true,
      supabase: true,
      market_watcher: true,
      security: true,
      app_infra: true,
    },
    thresholds: {
      twelveDataLowCreditsPct: 20,
      twelveDataMinRemainingCredits: 50,
      twelveDataRespectReserve: true,
      geminiFailureThreshold: 3,
      dbFailureThreshold: 3,
      watcherScanFailureThreshold: 3,
      cronFailureThreshold: 2,
      cronSlowThresholdMs: 42000,
      securityFailureThreshold: 5,
      defaultCooldownMinutes: 15,
      escalationCooldownMinutes: 30,
    },
    updated_at: null,
    updated_by: null,
  };

  function makeQuery(table: string) {
    let op: 'select' | 'update' | 'upsert' | 'insert' | 'delete' = 'select';
    let payload: any = null;
    const filters: Array<[string, any]> = [];

    const builder: any = {
      select() {
        return builder;
      },
      update(vals: any) {
        op = 'update';
        payload = vals;
        return builder;
      },
      upsert(vals: any) {
        op = 'upsert';
        payload = vals;
        return builder;
      },
      insert(vals: any) {
        op = 'insert';
        payload = vals;
        return builder;
      },
      delete() {
        op = 'delete';
        return builder;
      },
      eq(col: string, val: any) {
        filters.push([col, val]);
        return builder;
      },
      in() {
        return builder;
      },
      lte() {
        return builder;
      },
      order() {
        return builder;
      },
      limit() {
        return builder;
      },
      async maybeSingle() {
        if (table === 'app_admins') {
          const userIdFilter = filters.find(([c]) => c === 'user_id')?.[1];
          return {
            data: appAdmins.has(userIdFilter) ? { user_id: userIdFilter } : null,
            error: null,
          };
        }
        if (table === 'admin_monitoring_settings') {
          if (op === 'update') {
            const hashFilter = filters.find(([c]) => c === 'admin_link_token_hash')?.[1];
            if (hashFilter && settingsRow.admin_link_token_hash !== hashFilter) {
              return { data: null, error: null };
            }
            settingsRow = { ...settingsRow, ...payload };
            return { data: { id: settingsRow.id }, error: null };
          }
          return { data: { ...settingsRow }, error: null };
        }
        if (table === 'telegram_connections') {
          const tokenFilter = filters.find(([c]) => c === 'connection_token')?.[1];
          const hit = telegramConnections.find((r) => r.connection_token === tokenFilter) || null;
          return { data: hit, error: null };
        }
        return { data: null, error: { code: '42P01', message: `relation "${table}" does not exist` } };
      },
      then(resolve: (val: any) => void, reject?: (err: any) => void) {
        const exec = async () => {
          if (table === 'admin_monitoring_settings') {
            if (op === 'upsert') {
              settingsRow = { ...settingsRow, ...payload };
              return { data: [settingsRow], error: null };
            }
            if (op === 'select') {
              return { data: [settingsRow], error: null };
            }
          }
          if (table === 'profiles') {
            return { data: [], error: null };
          }
          return { data: [], error: { code: '42P01', message: `relation "${table}" does not exist` } };
        };
        return exec().then(resolve, reject);
      },
    };
    return builder;
  }

  return {
    auth: {
      getUser: async (token: string) => {
        const user = usersByToken[token];
        if (!user) return { data: { user: null }, error: { message: 'Invalid JWT' } };
        return { data: { user }, error: null };
      },
    },
    from: (table: string) => makeQuery(table),
    _getSettingsRow: () => settingsRow,
    _getTelegramConnections: () => telegramConnections,
  };
}

async function runTests() {
  // Ensure unit tests can never accidentally read or contact production Telegram credentials
  const prevTelegramBotToken = process.env.TELEGRAM_BOT_TOKEN;
  const prevAdminTelegramChatId = process.env.ADMIN_TELEGRAM_CHAT_ID;
  delete process.env.TELEGRAM_BOT_TOKEN;
  delete process.env.ADMIN_TELEGRAM_CHAT_ID;

  process.env.GEMINI_KEY_ENCRYPTION_SECRET =
    process.env.GEMINI_KEY_ENCRYPTION_SECRET || crypto.randomBytes(32).toString('hex');

  // Assembled at runtime with a non-numeric prefix so static secret scanners never flag this mock fixture
  const FAKE_BOT_TOKEN = ['mock-tg-bot', 'NOT_A_REAL_TOKEN_UNIT_TEST_ONLY'].join(':');
  const FAKE_ADMIN_CHAT_ID = '987654321';
  const sentMessages: SentTelegramMessage[] = [];
  let telegramMode: 'OK' | 'TEMP_503' | 'PERM_403' | 'ALWAYS_503' = 'OK';
  let telegramCallCount = 0;

  const mockTelegramFetch: typeof fetch = async (_url, init) => {
    telegramCallCount++;
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (telegramMode === 'TEMP_503' && telegramCallCount === 1) {
      return new Response('Service Unavailable', { status: 503 });
    }
    if (telegramMode === 'ALWAYS_503') {
      return new Response('Upstream Telegram Unavailable', { status: 503 });
    }
    if (telegramMode === 'PERM_403') {
      return new Response('Forbidden: bot was blocked by the user', { status: 403 });
    }
    sentMessages.push({
      chatId: String(body.chat_id),
      text: String(body.text || ''),
      parseMode: body.parse_mode,
    });
    return new Response(JSON.stringify({ ok: true, result: { message_id: 1000 + telegramCallCount } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  function resetAll() {
    resetMonitoringMemoryForTests();
    resetWatcherMonitoringMemoryForTests();
    adminApiRateLimiter.reset();
    telegramWebhookRateLimiter.reset();
    sentMessages.length = 0;
    telegramMode = 'OK';
    telegramCallCount = 0;
    setMonitoringTransportForTests({
      fetchFn: mockTelegramFetch,
      botToken: FAKE_BOT_TOKEN,
      adminChatIdOverride: FAKE_ADMIN_CHAT_ID,
      immediateDelaysMs: [5, 5],
      requestTimeoutMs: 2000,
    });
  }

  // =========================================================================
  // 1 & 2 & 3. Twelve Data Quota Warning, Missing Header Safety, Exhaustion, Recovery
  // =========================================================================
  {
    resetAll();
    const prevFetch = globalThis.fetch;
    try {
      let currentHeaders: Record<string, string> = {};
      let currentStatus = 200;
      let currentBody: any = createFreshCandlesPayload();

      globalThis.fetch = (async () =>
        new Response(JSON.stringify(currentBody), {
          status: currentStatus,
          headers: { 'Content-Type': 'application/json', ...currentHeaders },
        })) as typeof fetch;

      const gw = new MarketDataGateway();

      // A) Response WITHOUT api-credits-left header -> must NOT invent remaining credits
      currentHeaders = {};
      await gw.getMarketData({ symbol: 'BTCUSD', timeframe: 'M5', requiredCount: 10 }, 'td_fake_key');
      await gw.flushMonitoring();
      assert.equal(gw.getHealth().creditsRemaining, null, 'Missing provider headers must leave creditsRemaining null');
      assert.equal(sentMessages.length, 0, 'Healthy response without low credits must not alert');

      // B) Approaching low quota (30 left <= default min 50)
      currentHeaders = { 'api-credits-used': '770', 'api-credits-left': '30' };
      const gwLow = new MarketDataGateway();
      await gwLow.getMarketData({ symbol: 'ETHUSD', timeframe: 'M5', requiredCount: 10 }, 'td_fake_key');
      await gwLow.flushMonitoring();
      assert.equal(sentMessages.length, 1, 'Low Twelve Data quota must send 1 INFO/WARNING alert');
      assert.ok(sentMessages[0].text.includes('30 credit(s) remaining'), 'Alert must reflect real header count');

      // C) Reserve threshold (1 left <= safetyReserve 1) escalates to WARNING
      currentHeaders = { 'api-credits-used': '799', 'api-credits-left': '1' };
      const gwReserve = new MarketDataGateway();
      await gwReserve.getMarketData({ symbol: 'SOLUSD', timeframe: 'M5', requiredCount: 10 }, 'td_fake_key');
      await gwReserve.flushMonitoring();
      assert.equal(sentMessages.length, 2, 'Hitting safety reserve must escalate existing low_quota alert');
      assert.ok(sentMessages[1].text.includes('Reserve Threshold') || sentMessages[1].text.includes('WARNING'));

      // D) HTTP 429 + 0 credits left -> exhaustion CRITICAL alert
      currentStatus = 429;
      currentHeaders = { 'api-credits-used': '800', 'api-credits-left': '0' };
      currentBody = { status: 'error', code: 429, message: 'You have run out of API credits for the current minute.' };
      const gw429 = new MarketDataGateway();
      await gw429.getMarketData({ symbol: 'BTCUSD', timeframe: 'M15', requiredCount: 10 }, 'td_fake_key');
      await gw429.flushMonitoring();
      assert.ok(
        sentMessages.some((m) => m.text.includes('HTTP 429') || m.text.includes('Exhausted')),
        'HTTP 429 / 0 credits must trigger Twelve Data exhaustion alert'
      );

      // E) Recovery on subsequent 200 OK with healthy headers
      currentStatus = 200;
      currentHeaders = { 'api-credits-used': '10', 'api-credits-left': '790' };
      currentBody = createFreshCandlesPayload();
      const gwRecover = new MarketDataGateway();
      await gwRecover.getMarketData({ symbol: 'BTCUSD', timeframe: 'M1', requiredCount: 10 }, 'td_fake_key');
      await gwRecover.flushMonitoring();
      assert.ok(
        sentMessages.some((m) => m.text.includes('RECOVERED')),
        'Twelve Data 200 OK recovery must emit RECOVERED alert'
      );
      assert.ok(
        !sentMessages.some((m) => m.text.includes('td_fake_key')),
        'Twelve Data API key must never appear in alerts'
      );
    } finally {
      globalThis.fetch = prevFetch;
    }
    console.log('✅ Scenarios 1, 2, 3 passed: Twelve Data quota warning, missing-header safety, 429 exhaustion, and recovery');
  }

  // =========================================================================
  // 4. Gemini Outage / 503 & 404 vs Single-User Invalid Key
  // =========================================================================
  {
    resetAll();
    const FAKE_USER_GEMINI_KEY = ['AIza', 'SyMockUserTestKey', '000000000000000000'].join('');

    // A) Single user entering invalid API key (401) -> ZERO admin alert
    await recordGeminiVerificationOutcome({
      userId: 'user-typo-1',
      model: 'gemini-2.5-flash',
      success: false,
      httpStatus: 401,
      code: 'INVALID_CREDENTIALS',
      errorMessage: `API key not valid: ${FAKE_USER_GEMINI_KEY}`,
    });
    assert.equal(sentMessages.length, 0, 'Single-user invalid Gemini API key must NOT notify admin');

    // B) Repeated 503 verification failures across users -> outage alert
    for (let i = 0; i < 3; i++) {
      await recordGeminiVerificationOutcome({
        userId: `user-outage-${i}`,
        model: 'gemini-2.5-flash',
        success: false,
        httpStatus: 503,
        code: 'SERVICE_UNAVAILABLE',
        errorMessage: `503 Service Unavailable (${FAKE_USER_GEMINI_KEY})`,
      });
    }
    assert.equal(sentMessages.length, 1, 'Platform-wide Gemini 503 failures must fire 1 outage alert');
    assert.ok(sentMessages[0].text.includes('Gemini'), 'Alert must reference Gemini');
    assert.ok(!sentMessages[0].text.includes('SyMockUserTestKey'), 'User Gemini key must be redacted');

    // C) HTTP 404 invalid model -> immediate CRITICAL
    await recordGeminiRuntimeOutcome({
      watcherId: 'watcher-1',
      userId: 'user-1',
      model: 'gemini-retired-model',
      success: false,
      errorType: 'INVALID_REQUEST',
      diagnosticStatus: 'INVALID_MODEL_OR_ENDPOINT',
      cleanErrorMessage: 'models/gemini-retired-model is not found for API version v1beta',
    });
    assert.equal(sentMessages.length, 2, 'Invalid model/endpoint (404) must fire immediate CRITICAL alert');
    assert.ok(sentMessages[1].text.includes('CRITICAL ALERT'));

    // D) Recovery on verification/runtime success
    await recordGeminiVerificationOutcome({
      userId: 'user-outage-1',
      model: 'gemini-2.5-flash',
      success: true,
      httpStatus: 200,
      code: 'OK',
    });
    assert.ok(
      sentMessages.some((m) => m.text.includes('RECOVERED')),
      'Gemini recovery must notify admin'
    );
    console.log('✅ Scenario 4 passed: Gemini 503 outage & 404 model alert vs isolated user invalid key + recovery');
  }

  // =========================================================================
  // 5. Supabase Database Failure & Recovery
  // =========================================================================
  {
    resetAll();

    // Schema error -> immediate CRITICAL
    await reportDatabaseMonitoringFailure({
      operation: 'watchers_query',
      error: { code: '42P01', message: 'relation "watchers" does not exist' },
    });
    assert.equal(sentMessages.length, 1, 'Database schema error must fire immediate CRITICAL');
    assert.ok(sentMessages[0].text.includes('CRITICAL ALERT'));

    // Repeated transient write errors -> thresholded WARNING then recovery
    for (let i = 0; i < 3; i++) {
      await reportDatabaseMonitoringFailure({
        operation: 'user_api_keys_upsert',
        error: { code: '57014', message: 'canceling statement due to statement timeout' },
      });
    }
    assert.equal(sentMessages.length, 2, 'Repeated DB timeouts hitting threshold must alert');

    await resolveDatabaseMonitoringRecovery('lightweight_health_ping');
    assert.ok(
      sentMessages.some((m) => m.text.includes('RECOVERED')),
      'DB recovery must trigger RECOVERED alert'
    );
    console.log('✅ Scenario 5 passed: Supabase DB schema/timeout errors and recovery');
  }

  // =========================================================================
  // 6 & 7. Market Watcher Cron Failure + Zero Active Watchers vs Intentional Stop
  // =========================================================================
  {
    resetAll();

    // 7A) Normal idle system (0 total watchers) -> NO alert
    const idleRes = await evaluateZeroActiveWatchers({
      totalWatchers: 0,
      statusBreakdown: {},
    });
    assert.equal(idleRes.reason, 'NORMAL_IDLE');
    assert.equal(sentMessages.length, 0);

    // 7B) Active > 0 -> intentional stop -> 0 active -> NO alert
    await recordActiveWatchersObserved({ count: 3 });
    await recordIntentionalWatcherStop({ watcherId: 'w-1', actor: 'owner-1' });
    const stopRes = await evaluateZeroActiveWatchers({
      totalWatchers: 3,
      statusBreakdown: { stopped: 3 },
    });
    assert.equal(stopRes.reason, 'INTENTIONAL_STOP');
    assert.equal(sentMessages.length, 0, 'Intentional stop to 0 watchers must NOT false-alert');

    // 7C) Active > 0 -> sudden 0 with NO intentional stop -> WARNING alert
    resetAll();
    await recordActiveWatchersObserved({ count: 4 });
    const unexpRes = await evaluateZeroActiveWatchers({
      totalWatchers: 4,
      statusBreakdown: { paused: 4 },
    });
    assert.equal(unexpRes.reason, 'UNEXPECTED_ZERO');
    assert.equal(sentMessages.length, 1, 'Unexpected drop from 4 active watchers to 0 must alert');
    assert.ok(sentMessages[0].text.includes('Unexpected Zero Active Watchers'));

    // 6) Cron failures (1st WARNING, 2nd escalates to CRITICAL, then recovery)
    resetAll();
    await recordCronExecutionOutcome({
      durationMs: 1200,
      fatalError: new Error('Supabase fetch failed'),
    });
    assert.equal(sentMessages.length, 1);
    assert.ok(sentMessages[0].text.includes('WARNING'));

    await recordCronExecutionOutcome({
      durationMs: 1500,
      fatalError: new Error('Supabase fetch failed again'),
    });
    assert.equal(sentMessages.length, 2, '2nd consecutive cron failure escalates WARNING -> CRITICAL');
    assert.ok(sentMessages[1].text.includes('CRITICAL ALERT'));

    // Cron backlog warning + recovery
    await recordCronExecutionOutcome({
      durationMs: 45000,
      earlyExit: true,
      earlyExitReason: 'CRON_DEADLINE_GUARD',
      watchersDiscovered: 5,
      watchersProcessed: 3,
      watchersSkippedByDeadline: 2,
    });
    assert.ok(
      sentMessages.some((m) => m.text.includes('RECOVERED') && m.text.includes('Market Watcher Cron')) &&
        sentMessages.some((m) => m.text.includes('Backlog / Deadline Overrun')),
      'Completing cron resolves cron_fatal and opens backlog warning'
    );
    console.log('✅ Scenarios 6 & 7 passed: Cron failures, backlog overrun, zero-watcher intentional vs unexpected checks');
  }

  // =========================================================================
  // 8. Repeated Security Auth Failures & Secret Redaction
  // =========================================================================
  {
    resetAll();
    const fakeSupabase = createFakeSupabase({
      usersByToken: { 'valid-user-token': { id: 'non-admin-1', email: 'trader@example.com' } },
      appAdminUserIds: [],
    });

    // Repeated invalid admin JWT attempts (threshold = 5)
    for (let i = 0; i < 5; i++) {
      await verifyAdminAuth(
        { url: '/api/admin/monitoring', headers: { authorization: 'Bearer invalid-jwt-secret', 'x-forwarded-for': '203.0.113.10' } },
        fakeSupabase as any
      );
    }
    assert.equal(sentMessages.length, 1, '5 failed admin JWT logins must trigger 1 security WARNING alert');
    assert.ok(sentMessages[0].text.includes('Repeated Failed Admin Auth Attempts'));
    assert.ok(!sentMessages[0].text.includes('invalid-jwt-secret'));

    // Repeated unauthorized non-admin access (threshold 2-3)
    for (let i = 0; i < 3; i++) {
      await verifyAdminAuth(
        { url: '/api/admin/users', headers: { authorization: 'Bearer valid-user-token', 'x-forwarded-for': '203.0.113.11' } },
        fakeSupabase as any
      );
    }
    assert.equal(sentMessages.length, 2, 'Non-admin probing admin routes must fire RBAC alert');
    assert.ok(sentMessages[1].text.includes('Unauthorized Admin Endpoint Access'));

    // Webhook secret burst
    for (let i = 0; i < 5; i++) {
      const wReq: any = {
        method: 'POST',
        headers: { 'x-telegram-bot-api-secret-token': 'wrong-secret', 'x-forwarded-for': '198.51.100.77' },
        body: { message: { chat: { id: 123 }, text: 'hi' } },
      };
      const wRes = createMockRes();
      await handleTelegramWebhook(wReq, wRes, {
        supabase: fakeSupabase,
        webhookSecret: 'real-webhook-secret',
      });
      assert.equal(wRes.statusCode, 401);
    }
    assert.equal(sentMessages.length, 3, 'Repeated bad webhook secrets must trigger security alert');
    assert.ok(!sentMessages[2].text.includes('real-webhook-secret'));
    console.log('✅ Scenario 8 passed: Repeated security auth failures & secret redaction');
  }

  // =========================================================================
  // 9. Alert Deduplication Under Repeated & Concurrent Errors
  // =========================================================================
  {
    resetAll();
    const baseTs = '2026-12-28T10:00:00.000Z';

    // 10 simultaneous calls for the same incident key -> MUST emit ONLY 1 Telegram alert!
    const concurrentResults = await Promise.all(
      Array.from({ length: 10 }, () =>
        reportMonitoringEvent({
          incidentKey: 'app_infra:concurrent_spike',
          category: 'app_infra',
          service: 'Backend API',
          event: 'HTTP 500 Spike',
          severity: 'WARNING',
          status: 'Unhandled backend exception',
          impact: 'API requests failing',
          timestamp: baseTs,
        })
      )
    );
    const notifiedCount = concurrentResults.filter((r) => r.notified).length;
    assert.equal(notifiedCount, 1, '10 concurrent identical events must produce ONLY 1 initial Telegram alert');
    assert.equal(sentMessages.length, 1);

    const snap = await getMonitoringDashboardSnapshot();
    const active = snap.activeIncidents.find((i) => i.incident_key === 'app_infra:concurrent_spike');
    assert.ok(active, 'Incident must exist');
    assert.equal(active!.occurrence_count, 10, 'Occurrence count must aggregate to 10');

    // Cooldown suppression within window when severity & impact unchanged
    const suppressed = await reportMonitoringEvent({
      incidentKey: 'app_infra:concurrent_spike',
      category: 'app_infra',
      service: 'Backend API',
      event: 'HTTP 500 Spike',
      severity: 'WARNING',
      status: 'Unhandled backend exception',
      impact: 'API requests failing',
      timestamp: '2026-12-28T10:02:00.000Z',
    });
    assert.equal(suppressed.notified, false, 'Repeated same-severity event during cooldown must be suppressed');
    assert.equal(sentMessages.length, 1);

    // Escalation WARNING -> CRITICAL bypasses cooldown & notifies immediately
    const escalated = await reportMonitoringEvent({
      incidentKey: 'app_infra:concurrent_spike',
      category: 'app_infra',
      service: 'Backend API',
      event: 'HTTP 500 Spike',
      severity: 'CRITICAL',
      status: 'Complete API failure',
      impact: 'API requests failing',
      timestamp: '2026-12-28T10:03:00.000Z',
    });
    assert.equal(escalated.notified, true, 'Severity escalation must send an update notification');
    assert.equal(sentMessages.length, 2);

    // Recovery notification
    const recovered = await resolveMonitoringEvent({
      incidentKey: 'app_infra:concurrent_spike',
      category: 'app_infra',
      service: 'Backend API',
      status: 'Error rate returned to 0%',
      timestamp: '2026-12-28T10:05:00.000Z',
    });
    assert.equal(recovered.notified, true);
    assert.equal(sentMessages.length, 3);
    assert.ok(sentMessages[2].text.includes('RECOVERED'));
    console.log('✅ Scenario 9 passed: Concurrent deduplication, cooldown suppression, severity escalation, recovery');
  }

  // =========================================================================
  // 10. Notification Delivery Retry & Durable Outbox Failure Recording
  // =========================================================================
  {
    resetAll();

    // A) Transient Telegram 503 on first attempt succeeds on immediate retry
    telegramMode = 'TEMP_503';
    const transientRes = await reportMonitoringEvent({
      incidentKey: 'test:transient_retry',
      category: 'app_infra',
      service: 'Test Service',
      event: 'Transient Telegram Retry Test',
      severity: 'WARNING',
      status: 'Retrying after 503',
    });
    assert.equal(transientRes.notified, true, 'Immediate retry after single 503 must succeed');
    assert.equal(telegramCallCount, 2);

    // B) Persistent Telegram 503 queues PENDING in outbox without throwing, then delivers when drained
    telegramMode = 'ALWAYS_503';
    const queuedRes = await reportMonitoringEvent({
      incidentKey: 'test:outbox_queue',
      category: 'app_infra',
      service: 'Outbox Test Service',
      event: 'Outbox Queue Test',
      severity: 'CRITICAL',
      status: 'Telegram temporarily unreachable',
    });
    assert.equal(queuedRes.recorded, true);
    assert.equal(queuedRes.notified, false);
    assert.equal(queuedRes.queued, true);

    let snap = await getMonitoringDashboardSnapshot();
    const pendingRow = snap.outboxDeliveries.find((o) => o.incident_key === 'test:outbox_queue');
    assert.ok(pendingRow && pendingRow.status === 'PENDING', 'Failed transient alert must be queued PENDING in outbox');

    // Simulate Telegram coming back online & outbox drain
    telegramMode = 'OK';
    const drainRes = await drainMonitoringOutbox(undefined, { includeFailed: true, maxBatch: 10 });
    assert.equal(drainRes.delivered, 1, 'Draining outbox must deliver queued alert');
    snap = await getMonitoringDashboardSnapshot();
    const sentRow = snap.outboxDeliveries.find((o) => o.incident_key === 'test:outbox_queue');
    assert.equal(sentRow?.status, 'SENT');

    // C) Permanent Telegram 403 -> recorded as FAILED without retrying indefinitely or crashing
    telegramMode = 'PERM_403';
    const permRes = await reportMonitoringEvent({
      incidentKey: 'test:perm_403',
      category: 'app_infra',
      service: 'Perm Fail Service',
      event: 'Permanent 403 Test',
      severity: 'WARNING',
      status: 'Bot blocked',
    });
    assert.equal(permRes.recorded, true);
    assert.equal(permRes.notified, false);
    assert.equal(permRes.queued, false);
    snap = await getMonitoringDashboardSnapshot();
    const failedRow = snap.outboxDeliveries.find((o) => o.incident_key === 'test:perm_403');
    assert.equal(failedRow?.status, 'FAILED');
    console.log('✅ Scenario 10 passed: Telegram transport retries, durable outbox queue & recovery drain, 403 handling');
  }

  // =========================================================================
  // 11. Admin Route Auth (401/403), Masked Responses, & No Secret Exposure
  // =========================================================================
  {
    resetAll();
    const fakeSupabase = createFakeSupabase({
      usersByToken: {
        'trader-jwt': { id: 'trader-1', email: 'trader@example.com' },
        'admin-jwt': { id: 'admin-1', email: ADMIN_EMAIL },
      },
      appAdminUserIds: ['admin-1'],
    });

    // A) Unauthenticated GET /api/admin/monitoring -> 401
    const unauthRes = createMockRes();
    await adminHandler({ method: 'GET', url: '/api/admin/monitoring', headers: {} }, unauthRes, fakeSupabase);
    assert.equal(unauthRes.statusCode, 401);

    // B) Non-admin GET /api/admin/monitoring -> 403
    const nonAdminRes = createMockRes();
    await adminHandler(
      { method: 'GET', url: '/api/admin/monitoring', headers: { authorization: 'Bearer trader-jwt' } },
      nonAdminRes,
      fakeSupabase
    );
    assert.equal(nonAdminRes.statusCode, 403);

    // C) Non-admin POST /api/admin/monitoring/test -> 403
    const nonAdminTestRes = createMockRes();
    await adminHandler(
      { method: 'POST', url: '/api/admin/monitoring/test', headers: { authorization: 'Bearer trader-jwt' } },
      nonAdminTestRes,
      fakeSupabase
    );
    assert.equal(nonAdminTestRes.statusCode, 403);

    // D) Authorized Admin PUT + GET /api/admin/monitoring -> masked Chat ID, NO secrets in response
    const updateRes = createMockRes();
    await adminHandler(
      {
        method: 'PUT',
        url: '/api/admin/monitoring',
        headers: { authorization: 'Bearer admin-jwt' },
        body: {
          enabled: true,
          adminTelegramChatId: '123456789',
          thresholds: { geminiFailureThreshold: 4 },
        },
      },
      updateRes,
      fakeSupabase
    );
    assert.equal(updateRes.statusCode, 200);
    const updateJson = JSON.stringify(updateRes.body);
    assert.ok(!updateJson.includes('123456789'), 'Raw admin Telegram Chat ID must never be returned in HTTP responses');
    assert.ok(!updateJson.includes(FAKE_BOT_TOKEN), 'Bot token must never appear in HTTP responses');
    assert.equal(updateRes.body.settings.adminTelegramChatIdMasked, '****6789');

    const testRes = createMockRes();
    await adminHandler(
      {
        method: 'POST',
        url: '/api/admin/monitoring/test',
        headers: { authorization: 'Bearer admin-jwt' },
      },
      testRes,
      fakeSupabase
    );
    assert.equal(testRes.statusCode, 200);
    assert.equal(testRes.body.delivered, true);
    assert.ok(!JSON.stringify(testRes.body).includes(FAKE_ADMIN_CHAT_ID));
    console.log('✅ Scenario 11 passed: Admin endpoint 401/403 enforcement, masked Chat IDs, zero secrets in JSON');
  }

  // =========================================================================
  // 12. Telegram /start admin_<token> Linking Isolation & One-Time Enforcement
  // =========================================================================
  {
    resetAll();
    const userConnections = [
      {
        id: 'conn-user-1',
        user_id: 'regular-user-uuid',
        connection_token: 'user_regular_token_123456',
        telegram_chat_id: '111222333',
        connected: true,
      },
    ];
    const fakeSupabase = createFakeSupabase({
      telegramConnections: userConnections,
    });

    // Clear env override so DB-linked destination is resolved
    setMonitoringTransportForTests({
      fetchFn: mockTelegramFetch,
      botToken: FAKE_BOT_TOKEN,
      adminChatIdOverride: null,
      immediateDelaysMs: [5, 5],
      requestTimeoutMs: 2000,
    });

    const tokenRes = await generateAdminTelegramLinkToken(ADMIN_EMAIL, fakeSupabase);
    assert.equal(tokenRes.success, true);
    assert.ok(tokenRes.token?.startsWith('admin_'), 'Generated admin link token must start with admin_');

    // Simulate Telegram webhook receiving /start admin_<token>
    const webhookReplies: Array<{ chatId: any; text: string }> = [];
    const req1: any = {
      method: 'POST',
      headers: { 'x-telegram-bot-api-secret-token': 'tg-secret' },
      body: {
        message: {
          chat: { id: 555666777 },
          from: { id: 555666777, username: 'gaks_owner' },
          text: `/start ${tokenRes.token}`,
        },
      },
    };
    const res1 = createMockRes();
    await handleTelegramWebhook(req1, res1, {
      supabase: fakeSupabase,
      webhookSecret: 'tg-secret',
      sendMessage: async (chatId, text) => {
        webhookReplies.push({ chatId, text });
      },
    });
    assert.equal(res1.statusCode, 200);
    assert.equal(res1.body.adminLinked, true);
    assert.equal(res1.body.maskedChatId, '****6777');
    assert.ok(webhookReplies[0].text.includes('Admin Monitoring Connected'));

    // Verify user-facing telegram_connections was completely untouched!
    assert.equal(userConnections[0].telegram_chat_id, '111222333');
    assert.equal(userConnections[0].user_id, 'regular-user-uuid');

    // Verify encrypted destination stored & masked in settings
    const settingsRow = fakeSupabase._getSettingsRow();
    assert.ok(settingsRow.admin_telegram_chat_id_encrypted, 'Encrypted admin chat ID must be stored');
    assert.ok(!settingsRow.admin_telegram_chat_id_encrypted.includes('555666777'), 'Stored ciphertext must not expose plaintext chat ID');
    assert.equal(settingsRow.admin_telegram_chat_id_masked, '****6777');

    // One-time reuse attempt MUST fail
    const reqReplay: any = {
      method: 'POST',
      headers: { 'x-telegram-bot-api-secret-token': 'tg-secret' },
      body: {
        message: {
          chat: { id: 999000111 },
          from: { id: 999000111, username: 'attacker' },
          text: `/start ${tokenRes.token}`,
        },
      },
    };
    const resReplay = createMockRes();
    await handleTelegramWebhook(reqReplay, resReplay, {
      supabase: fakeSupabase,
      webhookSecret: 'tg-secret',
      sendMessage: async () => {},
    });
    assert.equal(resReplay.body.success, false, 'Reusing an already-consumed admin link token must fail');

    // Expired token MUST fail
    const expiredTokenRes = await generateAdminTelegramLinkToken(ADMIN_EMAIL, fakeSupabase);
    const expiredCheck = await completeAdminTelegramLinkFromWebhook(
      {
        token: expiredTokenRes.token!,
        chatId: '555666777',
        nowIso: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
      },
      fakeSupabase
    );
    assert.equal(expiredCheck.ok, false, 'Expired admin link token must be rejected');

    // Confirm real encrypted DB destination actually delivers test notification
    const liveMemCheck = await sendAdminTestNotification(ADMIN_EMAIL, fakeSupabase);
    assert.equal(liveMemCheck.delivered, true);
    assert.equal(sentMessages[sentMessages.length - 1].chatId, '555666777');

    console.log('✅ Scenario 12 passed: Isolated /start admin_<token> linking, one-time + expiry guards, user isolation');
  }

  // Restore original environment variables (never printed)
  if (prevTelegramBotToken !== undefined) process.env.TELEGRAM_BOT_TOKEN = prevTelegramBotToken;
  if (prevAdminTelegramChatId !== undefined) process.env.ADMIN_TELEGRAM_CHAT_ID = prevAdminTelegramChatId;

  console.log('\n🎉 All 12 admin monitoring & Telegram alert test scenarios passed!');
}

runTests().catch((err) => {
  console.error('❌ Test suite failed:', err);
  process.exit(1);
});
