import assert from 'node:assert/strict';
import { handleTelegramConnectionApi } from '../api/telegram/connection.js';
import { handleTelegramWebhook } from '../api/telegram/webhook.js';
import { handleTelegramDisconnect } from '../api/telegram/disconnect.js';
import {
  getTelegramStatus,
  initiateTelegramConnection,
  resolveActiveTelegramChatId,
} from '../src/lib/telegram.js';
import {
  dispatchTradeAlert,
  sendTelegramMessageWithResult,
} from '../src/lib/telegramWrapper.js';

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
    let op: 'select' | 'update' | 'insert' = 'select';
    let payload: Record<string, any> | null = null;
    const filters: Array<[string, any]> = [];
    let orderCol: string | null = null;
    let orderAsc = true;
    let limitCount: number | null = null;

    const matchRow = (row: Record<string, any>) =>
      filters.every(([k, v]) => row[k] === v);

    const exec = async () => {
      const rows = db.tables[table];
      if (!rows) {
        return { data: null, error: { code: '42P01', message: `relation "${table}" does not exist` } };
      }
      if (op === 'select') {
        let matched = rows.filter(matchRow).map((r) => ({ ...r }));
        if (orderCol) {
          matched.sort((a, b) => {
            const av = String(a[orderCol!] || '');
            const bv = String(b[orderCol!] || '');
            return orderAsc ? av.localeCompare(bv) : bv.localeCompare(av);
          });
        }
        if (limitCount !== null) {
          matched = matched.slice(0, limitCount);
        }
        return { data: matched, error: null };
      }
      if (op === 'insert') {
        const inserted = { id: `row_${rows.length + 1}`, ...(payload || {}) };
        rows.push(inserted);
        return { data: [{ ...inserted }], error: null };
      }
      const updated: Array<Record<string, any>> = [];
      for (const row of rows) {
        if (matchRow(row)) {
          Object.assign(row, payload || {});
          updated.push({ ...row });
        }
      }
      return { data: updated, error: null };
    };

    const builder: any = {
      select(_cols?: string) {
        return builder;
      },
      update(vals: Record<string, any>) {
        op = 'update';
        payload = vals;
        return builder;
      },
      insert(vals: Record<string, any>) {
        op = 'insert';
        payload = vals;
        return builder;
      },
      eq(col: string, val: any) {
        filters.push([col, val]);
        return builder;
      },
      order(col: string, opts?: { ascending?: boolean }) {
        orderCol = col;
        orderAsc = opts?.ascending !== false;
        return builder;
      },
      limit(count: number) {
        limitCount = count;
        return builder;
      },
      async maybeSingle() {
        const res = await exec();
        if (res.error) return res;
        return { data: res.data && res.data.length > 0 ? res.data[0] : null, error: null };
      },
      async single() {
        const res = await exec();
        if (res.error) return res;
        if (!res.data || res.data.length === 0) {
          return { data: null, error: { message: 'No rows found' } };
        }
        return { data: res.data[0], error: null };
      },
      then(resolve: any, reject: any) {
        return exec().then(resolve, reject);
      },
    };
    return builder;
  }
}

const VALID_BUY_SIGNAL = {
  pair: 'EURUSD',
  symbol: 'EURUSD',
  direction: 'BUY',
  entryPrice: 1.085,
  stopLoss: 1.082,
  takeProfit: 1.091,
  riskRewardRatio: '1:2',
  confidenceScore: 88,
  lotSize: 0.25,
  riskAmount: 75,
  aiReasoning: 'Bullish BOS with clean discount FVG retest above EMA 50.',
};

async function runTests() {
  let passed = 0;
  const sentMessages: Array<{ chatId: string | number; text: string }> = [];
  const sendMessage = async (chatId: string | number, text: string) => {
    sentMessages.push({ chatId, text });
  };

  let clockMs = new Date('2026-12-28T12:00:00Z').getTime();
  const nowDate = () => new Date(clockMs);
  const nowIso = () => new Date(clockMs).toISOString();

  let seq = 1;
  const genToken = () => `tok_${String(seq++).padStart(4, '0')}_aabbccddeeff112233445566`;

  const db = new InMemorySupabase(
    {
      telegram_connections: [],
      telegram_diagnostic_events: [],
      telegram_delivery_logs: [],
      profiles: [
        { id: 'user-1', telegram_connected: false, telegram_chat_id: null },
        { id: 'user-2', telegram_connected: false, telegram_chat_id: null },
      ],
      watchers: [
        { id: 'watcher-1', user_id: 'user-1', pair: 'EURUSD', status: 'active', telegram_chat_id: null },
        { id: 'watcher-2', user_id: 'user-2', pair: 'GBPUSD', status: 'active', telegram_chat_id: null },
      ],
    },
    {
      'jwt-1': { id: 'user-1', email: 'trader1@example.com' },
      'jwt-2': { id: 'user-2', email: 'trader2@example.com' },
    }
  );

  // Scenario 1: New Telegram connection initiation generates server-stored token & deep link
  let tokenUser1 = '';
  {
    const res = createMockRes();
    await handleTelegramConnectionApi(
      { method: 'POST', headers: { authorization: 'Bearer jwt-1' }, body: {} },
      res,
      { supabase: db, generateToken: genToken, now: nowDate, botUsername: 'Gaksai_bot' }
    );
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.alreadyConnected, false);
    assert.ok(res.body.deepLink.startsWith('https://t.me/Gaksai_bot?start='));
    assert.ok(res.body.expiresAt);
    tokenUser1 = res.body.token;
    assert.equal(db.tables.telegram_connections.length, 1);
    assert.equal(db.tables.telegram_connections[0].connection_token, tokenUser1);
    assert.equal(db.tables.telegram_connections[0].connected, false);
    passed++;
    console.log('✅ Scenario 1: New Telegram connection initiated and persisted server-side');
  }

  // Scenario 2: Client helper refuses localStorage-only fallback when server fails
  {
    const failRes = await initiateTelegramConnection('user-1', {
      accessToken: 'jwt-1',
      fetchImpl: async () =>
        new Response(JSON.stringify({ success: false, error: 'Server unavailable' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        }),
    });
    assert.equal(failRes.token, null);
    assert.equal(failRes.deepLink, null);
    assert.equal(failRes.error.message, 'Server unavailable');
    passed++;
    console.log('✅ Scenario 2: Client refuses unsaved localStorage fallback token on server failure');
  }

  // Scenario 3: Webhook rejects missing/invalid webhook secret in strict mode
  {
    const resBad = createMockRes();
    await handleTelegramWebhook(
      {
        method: 'POST',
        headers: { 'x-telegram-bot-api-secret-token': 'wrong-secret' },
        body: { message: { chat: { id: 10001 }, text: `/start ${tokenUser1}` } },
      },
      resBad,
      { supabase: db, sendMessage, now: nowIso, webhookSecret: 'expected-webhook-secret-xyz' }
    );
    assert.equal(resBad.statusCode, 401);
    assert.equal(db.tables.telegram_connections[0].connected, false);
    passed++;
    console.log('✅ Scenario 3: Webhook rejects wrong X-Telegram-Bot-Api-Secret-Token with 401');
  }

  // Scenario 4: Invalid token rejected cleanly
  {
    const resInvalid = createMockRes();
    await handleTelegramWebhook(
      {
        method: 'POST',
        headers: { 'x-telegram-bot-api-secret-token': 'expected-webhook-secret-xyz' },
        body: { message: { chat: { id: 10001 }, from: { id: 10001, username: 'u1' }, text: '/start invalid_token_123456' } },
      },
      resInvalid,
      { supabase: db, sendMessage, now: nowIso, webhookSecret: 'expected-webhook-secret-xyz' }
    );
    assert.equal(resInvalid.statusCode, 200);
    assert.equal(resInvalid.body.reason, 'Invalid token');
    assert.equal(db.tables.telegram_connections[0].connected, false);
    passed++;
    console.log('✅ Scenario 4: Invalid /start token rejected');
  }

  // Scenario 5: Expired token rejected cleanly (16 minutes later)
  {
    clockMs += 16 * 60 * 1000;
    const resExp = createMockRes();
    await handleTelegramWebhook(
      {
        method: 'POST',
        headers: { 'x-telegram-bot-api-secret-token': 'expected-webhook-secret-xyz' },
        body: { message: { chat: { id: 10001 }, from: { id: 10001, username: 'u1' }, text: `/start ${tokenUser1}` } },
      },
      resExp,
      { supabase: db, sendMessage, now: nowIso, webhookSecret: 'expected-webhook-secret-xyz' }
    );
    assert.equal(resExp.statusCode, 200);
    assert.equal(resExp.body.success, false);
    assert.equal(resExp.body.reason, 'Expired token');
    assert.equal(db.tables.telegram_connections[0].connected, false);
    passed++;
    console.log('✅ Scenario 5: Expired token (>15m) rejected');
  }

  // Scenario 6: Fresh token connects User 1 successfully & persists across status refresh (never leaking token)
  {
    const resInit = createMockRes();
    await handleTelegramConnectionApi(
      { method: 'POST', headers: { authorization: 'Bearer jwt-1' }, body: {} },
      resInit,
      { supabase: db, generateToken: genToken, now: nowDate }
    );
    tokenUser1 = resInit.body.token;

    const resHook = createMockRes();
    await handleTelegramWebhook(
      {
        method: 'POST',
        headers: { 'x-telegram-bot-api-secret-token': 'expected-webhook-secret-xyz' },
        body: {
          message: {
            chat: { id: 555001 },
            from: { id: 555001, username: 'trader_one' },
            text: `/start ${tokenUser1}`,
          },
        },
      },
      resHook,
      { supabase: db, sendMessage, now: nowIso, webhookSecret: 'expected-webhook-secret-xyz' }
    );
    assert.equal(resHook.statusCode, 200);
    assert.equal(resHook.body.success, true);

    const row1 = db.tables.telegram_connections.find((c) => c.user_id === 'user-1')!;
    assert.equal(row1.connected, true);
    assert.equal(row1.telegram_chat_id, '555001');
    assert.equal(row1.telegram_username, 'trader_one');
    assert.ok(row1.token_consumed_at);
    assert.equal(db.tables.profiles.find((p) => p.id === 'user-1')!.telegram_connected, true);
    assert.equal(db.tables.watchers.find((w) => w.id === 'watcher-1')!.telegram_chat_id, '555001');

    // Simulate page refresh via GET /api/telegram/status
    const resStatus = createMockRes();
    await handleTelegramConnectionApi(
      { method: 'GET', headers: { authorization: 'Bearer jwt-1' } },
      resStatus,
      { supabase: db, now: nowDate }
    );
    assert.equal(resStatus.statusCode, 200);
    assert.equal(resStatus.body.connection.connected, true);
    assert.equal(resStatus.body.connection.telegram_username, 'trader_one');
    assert.equal(resStatus.body.connection.telegram_chat_id_masked, '**5001');
    assert.equal('connection_token' in resStatus.body.connection, false, 'Must never expose token in status payload');

    // Verify client getTelegramStatus helper parses payload cleanly
    const clientStatus = await getTelegramStatus('user-1', {
      accessToken: 'jwt-1',
      fetchImpl: async () =>
        new Response(JSON.stringify(resStatus.body), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    });
    assert.equal(clientStatus.data?.connected, true);
    assert.equal(clientStatus.data?.telegram_username, 'trader_one');
    passed++;
    console.log('✅ Scenario 6: Valid token links User 1, persists across refresh, exposes masked status without token');
  }

  // Scenario 7: Cross-user protection (User 2 cannot link User 1's active chat ID; status spoofing returns 403)
  {
    const resSpoof = createMockRes();
    await handleTelegramConnectionApi(
      { method: 'GET', headers: { authorization: 'Bearer jwt-2' }, query: { userId: 'user-1' } },
      resSpoof,
      { supabase: db, now: nowDate }
    );
    assert.equal(resSpoof.statusCode, 403);

    const resInit2 = createMockRes();
    await handleTelegramConnectionApi(
      { method: 'POST', headers: { authorization: 'Bearer jwt-2' }, body: {} },
      resInit2,
      { supabase: db, generateToken: genToken, now: nowDate }
    );
    const tokenUser2 = resInit2.body.token;

    const resHijack = createMockRes();
    await handleTelegramWebhook(
      {
        method: 'POST',
        headers: { 'x-telegram-bot-api-secret-token': 'expected-webhook-secret-xyz' },
        body: {
          message: {
            chat: { id: 555001 }, // Already owned by user-1!
            from: { id: 555001, username: 'trader_one' },
            text: `/start ${tokenUser2}`,
          },
        },
      },
      resHijack,
      { supabase: db, sendMessage, now: nowIso, webhookSecret: 'expected-webhook-secret-xyz' }
    );
    assert.equal(resHijack.statusCode, 200);
    assert.equal(resHijack.body.success, false);
    assert.equal(resHijack.body.reason, 'Telegram account already linked to another user');
    assert.equal(db.tables.telegram_connections.find((c) => c.user_id === 'user-2')!.connected, false);
    passed++;
    console.log('✅ Scenario 7: Cross-user chat_id hijack and status spoofing rejected');
  }

  // Scenario 8: Signal delivery succeeds with Telegram { ok: true, result: { message_id } } and suppresses duplicate
  {
    const sentUrls: string[] = [];
    const sentBodies: any[] = [];
    const mockFetch: typeof fetch = async (url, init) => {
      sentUrls.push(String(url));
      sentBodies.push(JSON.parse(String(init?.body || '{}')));
      return new Response(
        JSON.stringify({ ok: true, result: { message_id: 9001 } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const res1 = await dispatchTradeAlert('555001', VALID_BUY_SIGNAL, {
      supabase: db,
      userId: 'user-1',
      watcherId: 'watcher-1',
      signalId: 'sig-1',
      tradeId: 'trd-1',
      botToken: 'TEST_BOT_TOKEN_FIXTURE',
      fetchImpl: mockFetch,
      sleepFn: async () => {},
    });
    assert.equal(res1.sent, true);
    assert.equal(res1.messageId, 9001);
    assert.equal(sentBodies[0].chat_id, '555001');
    assert.equal(sentBodies[0].parse_mode, 'Markdown');
    assert.equal(db.tables.telegram_delivery_logs.length, 1);
    assert.equal(db.tables.telegram_delivery_logs[0].status, 'DELIVERED');
    assert.equal(db.tables.telegram_delivery_logs[0].telegram_message_id, '9001');

    // Duplicate delivery of identical signal fingerprint suppressed
    const resDup = await dispatchTradeAlert('555001', VALID_BUY_SIGNAL, {
      supabase: db,
      userId: 'user-1',
      watcherId: 'watcher-1',
      signalId: 'sig-1',
      botToken: 'TEST_BOT_TOKEN_FIXTURE',
      fetchImpl: mockFetch,
      sleepFn: async () => {},
    });
    assert.equal(resDup.sent, false);
    assert.equal(resDup.duplicate, true);
    assert.equal(sentBodies.length, 1, 'Duplicate signal must not hit Telegram API twice');
    passed++;
    console.log('✅ Scenario 8: Signal delivered to correct chat ID and duplicate delivery suppressed');
  }

  // Scenario 9: Markdown parse error triggers automatic plain-text fallback
  {
    const calls: any[] = [];
    const fallbackFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body || '{}'));
      calls.push(body);
      if (calls.length === 1) {
        return new Response(
          JSON.stringify({ ok: false, error_code: 400, description: "Bad Request: can't parse entities" }),
          { status: 400, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({ ok: true, result: { message_id: 9002 } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const res = await sendTelegramMessageWithResult('555001', 'Hello *broken_markdown', {
      botToken: 'TEST_BOT_TOKEN_FIXTURE',
      fetchImpl: fallbackFetch,
      sleepFn: async () => {},
    });
    assert.equal(res.ok, true);
    assert.equal(res.messageId, 9002);
    assert.equal(res.usedPlainTextFallback, true);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].parse_mode, undefined);
    passed++;
    console.log('✅ Scenario 9: HTTP 400 Markdown entity error falls back to plain text');
  }

  // Scenario 10: Transient 429 & 503 retries succeed; permanent failure recorded in delivery logs
  {
    let attempt = 0;
    const retryFetch: typeof fetch = async () => {
      attempt++;
      if (attempt === 1) {
        return new Response(
          JSON.stringify({ ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: 1 } }),
          { status: 429, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (attempt === 2) {
        return new Response('Bad Gateway', { status: 503 });
      }
      return new Response(
        JSON.stringify({ ok: true, result: { message_id: 9003 } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };
    const retryRes = await sendTelegramMessageWithResult('555001', 'Retry test', {
      botToken: 'TEST_BOT_TOKEN_FIXTURE',
      fetchImpl: retryFetch,
      sleepFn: async () => {},
      maxAttempts: 3,
    });
    assert.equal(retryRes.ok, true);
    assert.equal(retryRes.attempts, 3);
    assert.equal(retryRes.messageId, 9003);

    // Permanent failure (403 bot blocked by user) recorded in delivery logs
    const failSignal = { ...VALID_BUY_SIGNAL, entryPrice: 1.095, stopLoss: 1.092, takeProfit: 1.101 };
    const failRes = await dispatchTradeAlert('555001', failSignal, {
      supabase: db,
      userId: 'user-1',
      watcherId: 'watcher-1',
      signalId: 'sig-fail',
      botToken: 'TEST_BOT_TOKEN_FIXTURE',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' }),
          { status: 403, headers: { 'Content-Type': 'application/json' } }
        ),
      sleepFn: async () => {},
    });
    assert.equal(failRes.sent, false);
    assert.equal(failRes.errorCode, '403');
    const lastLog = db.tables.telegram_delivery_logs.at(-1)!;
    assert.equal(lastLog.status, 'FAILED');
    assert.equal(lastLog.error_code, '403');
    passed++;
    console.log('✅ Scenario 10: Transient 429/503 retries succeed and permanent failure logged with diagnostics');
  }

  // Scenario 11: Disconnect stops delivery and rotates token; reused old token rejected
  {
    const resDisc = createMockRes();
    await handleTelegramDisconnect(
      { method: 'POST', headers: { authorization: 'Bearer jwt-1' }, body: {} },
      resDisc,
      { supabase: db, generateToken: genToken, now: nowIso }
    );
    assert.equal(resDisc.statusCode, 200);
    assert.equal(resDisc.body.connected, false);

    const row1 = db.tables.telegram_connections.find((c) => c.user_id === 'user-1')!;
    assert.equal(resolveActiveTelegramChatId(row1), null);
    assert.equal(db.tables.watchers.find((w) => w.id === 'watcher-1')!.telegram_chat_id, null);

    // Attempt delivery without chat ID returns NO_TELEGRAM_CHAT_ID
    const blockedRes = await dispatchTradeAlert(resolveActiveTelegramChatId(row1), VALID_BUY_SIGNAL, {
      supabase: db,
      userId: 'user-1',
      botToken: 'TEST_BOT_TOKEN_FIXTURE',
    });
    assert.equal(blockedRes.sent, false);
    assert.equal(blockedRes.reason, 'NO_TELEGRAM_CHAT_ID');

    // Replay old consumed token rejected
    const resReplay = createMockRes();
    await handleTelegramWebhook(
      {
        method: 'POST',
        headers: { 'x-telegram-bot-api-secret-token': 'expected-webhook-secret-xyz' },
        body: { message: { chat: { id: 555001 }, text: `/start ${tokenUser1}` } },
      },
      resReplay,
      { supabase: db, sendMessage, now: nowIso, webhookSecret: 'expected-webhook-secret-xyz' }
    );
    assert.equal(resReplay.body.reason, 'Invalid token');
    passed++;
    console.log('✅ Scenario 11: Disconnect stops delivery and invalidates reused token');
  }

  // Scenario 12: Reconnect with a DIFFERENT Telegram account succeeds cleanly
  {
    const resInit = createMockRes();
    await handleTelegramConnectionApi(
      { method: 'POST', headers: { authorization: 'Bearer jwt-1' }, body: {} },
      resInit,
      { supabase: db, generateToken: genToken, now: nowDate }
    );
    const newToken = resInit.body.token;
    const resHook = createMockRes();
    await handleTelegramWebhook(
      {
        method: 'POST',
        headers: { 'x-telegram-bot-api-secret-token': 'expected-webhook-secret-xyz' },
        body: {
          message: {
            chat: { id: 888999 },
            from: { id: 888999, username: 'trader_one_alt' },
            text: `/start ${newToken}`,
          },
        },
      },
      resHook,
      { supabase: db, sendMessage, now: nowIso, webhookSecret: 'expected-webhook-secret-xyz' }
    );
    assert.equal(resHook.body.success, true);
    const row1 = db.tables.telegram_connections.find((c) => c.user_id === 'user-1')!;
    assert.equal(row1.telegram_chat_id, '888999');
    assert.equal(row1.telegram_username, 'trader_one_alt');
    assert.equal(db.tables.watchers.find((w) => w.id === 'watcher-1')!.telegram_chat_id, '888999');
    passed++;
    console.log('✅ Scenario 12: Reconnect with different Telegram account succeeds and updates watchers');
  }

  // Scenario 13: All diagnostic events recorded & zero full tokens or bot tokens leaked
  {
    const events = db.tables.telegram_diagnostic_events;
    const types = new Set(events.map((e) => e.event_type));
    const requiredEvents = [
      'CONNECTION_INITIATED',
      'START_RECEIVED',
      'TOKEN_VALIDATED',
      'CONNECTION_REJECTED',
      'CHAT_ID_PERSISTED',
      'STATUS_RETRIEVED',
      'SIGNAL_QUEUED',
      'MESSAGE_DELIVERED',
      'DELIVERY_FAILED',
      'ACCOUNT_DISCONNECTED',
    ];
    for (const ev of requiredEvents) {
      assert.ok(types.has(ev), `Expected diagnostic event ${ev} to be recorded`);
    }
    const serialized = JSON.stringify(events);
    assert.equal(serialized.includes(tokenUser1), false, 'Full connection token must never appear in diagnostics');
    assert.equal(serialized.includes('TEST_BOT_TOKEN_FIXTURE'), false, 'Bot token must never appear in diagnostics');
    passed++;
    console.log('✅ Scenario 13: All 10 diagnostic event types recorded with zero full token leaks');
  }

  console.log(`\n🎉 All ${passed}/${passed} Telegram integration scenarios passed.`);
}

runTests().catch((err) => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});
