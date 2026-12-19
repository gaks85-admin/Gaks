import assert from 'node:assert/strict';
import { handleTelegramDisconnect } from '../api/telegram/disconnect.js';
import { handleTelegramWebhook } from '../api/telegram/webhook.js';
import { disconnectTelegramConnection, resolveActiveTelegramChatId } from '../src/lib/telegram.js';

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
    }
  };
  return res;
}

class InMemorySupabase {
  tables: Record<string, Array<Record<string, any>>>;
  usersByToken: Record<string, { id: string; email: string }>;
  auth = {
    getUser: async (token: string) => {
      const user = this.usersByToken[token];
      if (!user) {
        return { data: { user: null }, error: { message: 'Invalid JWT' } };
      }
      return { data: { user }, error: null };
    }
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
    let forceSelectAfterUpdate = false;

    const matchRow = (row: Record<string, any>) =>
      filters.every(([k, v]) => row[k] === v);

    const exec = async () => {
      const rows = db.tables[table];
      if (!rows) {
        return { data: null, error: { code: '42P01', message: `relation "${table}" does not exist` } };
      }
      if (op === 'select') {
        const matched = rows.filter(matchRow).map(r => ({ ...r }));
        return { data: matched, error: null };
      }
      if (op === 'insert') {
        const inserted = { ...(payload || {}) };
        rows.push(inserted);
        return { data: [{ ...inserted }], error: null };
      }
      // update
      const updated: Array<Record<string, any>> = [];
      for (const row of rows) {
        if (matchRow(row)) {
          Object.assign(row, payload || {});
          updated.push({ ...row });
        }
      }
      return {
        data: forceSelectAfterUpdate ? updated : updated,
        error: null
      };
    };

    const builder: any = {
      select(_cols?: string) {
        if (op === 'update') {
          forceSelectAfterUpdate = true;
        } else {
          op = 'select';
        }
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
      }
    };
    return builder;
  }
}

async function runTests() {
  let passed = 0;
  const sentMessages: Array<{ chatId: string | number; text: string }> = [];
  const sendMessage = async (chatId: string | number, text: string) => {
    sentMessages.push({ chatId, text });
  };

  let tokenCounter = 1;
  const nextToken = () => `rotated_token_${tokenCounter++}_abcdef123456`;

  const db = new InMemorySupabase(
    {
      telegram_connections: [
        {
          id: 'conn-1',
          user_id: 'user-a',
          connection_token: 'initial_token_user_a',
          connected: false,
          connected_at: null,
          telegram_chat_id: null,
          telegram_user_id: null,
          telegram_username: null,
          created_at: '2026-01-01T00:00:00Z',
          updated_at: '2026-01-01T00:00:00Z'
        },
        {
          id: 'conn-2',
          user_id: 'user-b',
          connection_token: 'initial_token_user_b',
          connected: true,
          connected_at: '2026-01-01T00:00:00Z',
          telegram_chat_id: '999000',
          telegram_user_id: '999000',
          telegram_username: 'user_b_tg',
          created_at: '2026-01-01T00:00:00Z',
          updated_at: '2026-01-01T00:00:00Z'
        }
      ],
      profiles: [
        { id: 'user-a', full_name: 'Trader A', telegram_connected: false, telegram_chat_id: null, risk_setting: '1%' },
        { id: 'user-b', full_name: 'Trader B', telegram_connected: true, telegram_chat_id: '999000', risk_setting: '2%' }
      ],
      watchers: [
        { id: 'w-1', user_id: 'user-a', pair: 'EURUSD', status: 'active', telegram_chat_id: null, strategy_id: 's-1' },
        { id: 'w-2', user_id: 'user-b', pair: 'GBPUSD', status: 'active', telegram_chat_id: '999000', strategy_id: 's-2' }
      ],
      notification_history: [
        { id: 'n-1', user_id: 'user-a', message: 'Old signal delivered' }
      ]
    },
    {
      'jwt-user-a': { id: 'user-a', email: 'a@example.com' },
      'jwt-user-b': { id: 'user-b', email: 'b@example.com' }
    }
  );

  // 1. Connect Telegram Account A via webhook
  {
    const req = {
      method: 'POST',
      headers: { origin: 'https://gaks-ai.vercel.app' },
      body: {
        message: {
          chat: { id: 111222 },
          from: { id: 111222, username: 'account_a' },
          text: '/start initial_token_user_a'
        }
      }
    };
    const res = createMockRes();
    await handleTelegramWebhook(req, res, { supabase: db, sendMessage, now: () => '2026-12-19T12:00:00Z' });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);

    const connA = db.tables.telegram_connections.find(c => c.user_id === 'user-a')!;
    assert.equal(connA.connected, true);
    assert.equal(connA.telegram_chat_id, '111222');
    assert.equal(connA.telegram_username, 'account_a');
    assert.equal(db.tables.profiles.find(p => p.id === 'user-a')!.telegram_connected, true);
    assert.equal(db.tables.watchers.find(w => w.id === 'w-1')!.telegram_chat_id, '111222');
    assert.equal(resolveActiveTelegramChatId(connA), '111222');
    passed++;
    console.log('✅ Test 1 passed: Connect Telegram links single account and syncs profile + watchers');
  }

  // 2. Reject duplicate / overwrite connection from a different Telegram account while connected
  {
    const req = {
      method: 'POST',
      headers: {},
      body: {
        message: {
          chat: { id: 333444 },
          from: { id: 333444, username: 'intruder_tg' },
          text: '/start initial_token_user_a'
        }
      }
    };
    const res = createMockRes();
    await handleTelegramWebhook(req, res, { supabase: db, sendMessage });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, false);
    assert.equal(res.body.reason, 'Already connected to another account');

    const connA = db.tables.telegram_connections.find(c => c.user_id === 'user-a')!;
    assert.equal(connA.telegram_chat_id, '111222');
    assert.equal(connA.telegram_username, 'account_a');
    assert.ok(sentMessages.at(-1)?.text.includes('already linked'));
    passed++;
    console.log('✅ Test 2 passed: Overwrite attempt from second Telegram account rejected');
  }

  // 3. Reject unauthorized disconnect attempts (missing token, invalid token, cross-user body spoofing)
  {
    // 3a: Missing token -> 401
    const res1 = createMockRes();
    await handleTelegramDisconnect(
      { method: 'POST', headers: { origin: 'https://gaks-ai.vercel.app' }, body: {} },
      res1,
      { supabase: db, generateToken: nextToken }
    );
    assert.equal(res1.statusCode, 401);
    assert.equal(res1.headers['access-control-allow-origin'], 'https://gaks-ai.vercel.app');
    assert.notEqual(res1.headers['access-control-allow-origin'], '*');

    // 3b: Invalid token -> 401
    const res2 = createMockRes();
    await handleTelegramDisconnect(
      { method: 'POST', headers: { authorization: 'Bearer bogus' }, body: {} },
      res2,
      { supabase: db, generateToken: nextToken }
    );
    assert.equal(res2.statusCode, 401);

    // 3c: User B trying to disconnect User A -> 403
    const res3 = createMockRes();
    await handleTelegramDisconnect(
      { method: 'POST', headers: { authorization: 'Bearer jwt-user-b' }, body: { userId: 'user-a' } },
      res3,
      { supabase: db, generateToken: nextToken }
    );
    assert.equal(res3.statusCode, 403);
    assert.equal(db.tables.telegram_connections.find(c => c.user_id === 'user-a')!.connected, true);
    assert.equal(db.tables.telegram_connections.find(c => c.user_id === 'user-b')!.connected, true);
    passed++;
    console.log('✅ Test 3 passed: Unauthorized and cross-user disconnect attempts rejected');
  }

  // 4. Disconnect Telegram as authenticated owner + verify stale state cleared & unrelated data preserved
  let rotatedTokenAfterDisconnect = '';
  {
    const res = createMockRes();
    await handleTelegramDisconnect(
      { method: 'POST', headers: { authorization: 'Bearer jwt-user-a' }, body: {} },
      res,
      { supabase: db, generateToken: nextToken, now: () => '2026-12-19T12:10:00Z' }
    );
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.connected, false);
    assert.equal(res.body.alreadyDisconnected, false);
    assert.equal('connection_token' in res.body, false, 'Must not leak rotated token in response');

    const connA = db.tables.telegram_connections.find(c => c.user_id === 'user-a')!;
    assert.equal(connA.connected, false);
    assert.equal(connA.telegram_chat_id, null);
    assert.equal(connA.telegram_user_id, null);
    assert.equal(connA.telegram_username, null);
    assert.equal(connA.connected_at, null);
    assert.notEqual(connA.connection_token, 'initial_token_user_a');
    rotatedTokenAfterDisconnect = connA.connection_token;

    // Unrelated profile settings, watcher status/strategy, notification history, and User B untouched
    const profileA = db.tables.profiles.find(p => p.id === 'user-a')!;
    assert.equal(profileA.telegram_connected, false);
    assert.equal(profileA.risk_setting, '1%');
    const watcherA = db.tables.watchers.find(w => w.id === 'w-1')!;
    assert.equal(watcherA.telegram_chat_id, null);
    assert.equal(watcherA.status, 'active');
    assert.equal(watcherA.strategy_id, 's-1');
    assert.equal(db.tables.notification_history.length, 1);
    assert.equal(db.tables.telegram_connections.find(c => c.user_id === 'user-b')!.connected, true);

    // Idempotent repeat disconnect returns 200 alreadyDisconnected=true and rotates token again
    const resAgain = createMockRes();
    await handleTelegramDisconnect(
      { method: 'POST', headers: { authorization: 'Bearer jwt-user-a' }, body: {} },
      resAgain,
      { supabase: db, generateToken: nextToken }
    );
    assert.equal(resAgain.statusCode, 200);
    assert.equal(resAgain.body.alreadyDisconnected, true);
    rotatedTokenAfterDisconnect = db.tables.telegram_connections.find(c => c.user_id === 'user-a')!.connection_token;
    passed++;
    console.log('✅ Test 4 passed: Owner disconnect clears linkage, rotates token, preserves history & settings');
  }

  // 5. Confirm notifications stop reaching disconnected account & old token is rejected
  {
    const connA = db.tables.telegram_connections.find(c => c.user_id === 'user-a')!;
    assert.equal(resolveActiveTelegramChatId(connA), null);
    // Even if a stale chat ID existed while connected=false, resolver MUST return null
    assert.equal(resolveActiveTelegramChatId({ connected: false, telegram_chat_id: '111222' }), null);

    // Replay old token -> rejected
    const resReplay = createMockRes();
    await handleTelegramWebhook(
      {
        method: 'POST',
        headers: {},
        body: {
          message: {
            chat: { id: 111222 },
            from: { id: 111222, username: 'account_a' },
            text: '/start initial_token_user_a'
          }
        }
      },
      resReplay,
      { supabase: db, sendMessage }
    );
    assert.equal(resReplay.body.reason, 'Invalid token');
    assert.equal(connA.connected, false);

    // Client helper must NOT fake success on server failure (401/500)
    const failResult = await disconnectTelegramConnection('user-a', {
      accessToken: 'jwt-bad',
      fetchImpl: async () =>
        new Response(JSON.stringify({ success: false, error: 'Invalid session' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' }
        })
    });
    assert.equal(failResult.success, false);
    assert.equal(failResult.error.message, 'Invalid session');
    passed++;
    console.log('✅ Test 5 passed: Disconnected account receives no notifications, old token invalid, client reports real errors');
  }

  // 6. Connect a different Telegram account after disconnect (including concurrent race guard)
  {
    // Fire two concurrent /start requests with different Telegram accounts on the new token
    const makeWebhookCall = (chatId: number, username: string) => {
      const res = createMockRes();
      return handleTelegramWebhook(
        {
          method: 'POST',
          headers: {},
          body: {
            message: {
              chat: { id: chatId },
              from: { id: chatId, username },
              text: `/start ${rotatedTokenAfterDisconnect}`
            }
          }
        },
        res,
        { supabase: db, sendMessage, now: () => '2026-12-19T12:20:00Z' }
      ).then(() => res);
    };

    const [firstRes, secondRes] = await Promise.all([
      makeWebhookCall(555666, 'new_account_b'),
      makeWebhookCall(777888, 'racer_account_c')
    ]);

    const successes = [firstRes, secondRes].filter(r => r.body.success === true);
    const rejections = [firstRes, secondRes].filter(r => r.body.success === false);
    assert.equal(successes.length, 1, 'Exactly one concurrent connect should succeed');
    assert.equal(rejections.length, 1, 'Exactly one concurrent connect should be rejected');

    // Verify single row exists for user-a and points to winning account
    const userARows = db.tables.telegram_connections.filter(c => c.user_id === 'user-a');
    assert.equal(userARows.length, 1);
    const winnerChatId = userARows[0].telegram_chat_id;
    assert.ok(winnerChatId === '555666' || winnerChatId === '777888');
    assert.equal(userARows[0].connected, true);

    // 7. Verify notifications now resolve to newly connected account and NOT the old one
    assert.equal(resolveActiveTelegramChatId(userARows[0]), winnerChatId);
    assert.notEqual(resolveActiveTelegramChatId(userARows[0]), '111222');
    assert.equal(db.tables.watchers.find(w => w.id === 'w-1')!.telegram_chat_id, winnerChatId);
    assert.equal(db.tables.profiles.find(p => p.id === 'user-a')!.telegram_connected, true);
    passed++;
    console.log('✅ Test 6 & 7 passed: Reconnect with new account works, concurrent race guarded, notifications route to new account');
  }

  console.log(`\n🎉 All ${passed}/${passed} Telegram disconnect & replacement tests passed.`);
}

runTests().catch((err) => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});
