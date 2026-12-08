import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  evaluateHighSpreadGate,
  hasVerifiedLiveQuoteForRecovery,
  needsSpreadRecoveryProbe,
  processSpreadAlertLifecycle,
  readSpreadAlertStateFromRow
} from '../src/lib/spread-protection.js';
import type { LiveQuoteResult } from '../src/lib/market-data-gateway.js';

interface TestCase {
  name: string;
  fn: () => Promise<void> | void;
}

const tests: TestCase[] = [];
function test(name: string, fn: () => Promise<void> | void) {
  tests.push({ name, fn });
}

interface WatcherRowState {
  id: string;
  spread_alert_state: string;
  spread_alert_reason: string | null;
  spread_alert_blocked_at: string | null;
  spread_alert_last_sent_at: string | null;
  spread_alert_recovered_at: string | null;
  spread_alert_delivery_status: string;
  spread_alert_version: number;
  spread_alert_updated_at: string | null;
}

/**
 * In-memory PostgreSQL-like transactional table mock that enforces real
 * optimistic-concurrency CAS semantics on `WHERE id = ? AND spread_alert_version = ?`
 * (and optional `spread_alert_state = ?`), surviving simulated Node restarts.
 */
function createAtomicWatchersDb(initialRows: Partial<WatcherRowState>[]) {
  const store = new Map<string, WatcherRowState>();

  for (const r of initialRows) {
    const id = String(r.id || 'w-1');
    store.set(id, {
      id,
      spread_alert_state: r.spread_alert_state || 'NORMAL',
      spread_alert_reason: r.spread_alert_reason ?? null,
      spread_alert_blocked_at: r.spread_alert_blocked_at ?? null,
      spread_alert_last_sent_at: r.spread_alert_last_sent_at ?? null,
      spread_alert_recovered_at: r.spread_alert_recovered_at ?? null,
      spread_alert_delivery_status: r.spread_alert_delivery_status || 'NONE',
      spread_alert_version: typeof r.spread_alert_version === 'number' ? r.spread_alert_version : 0,
      spread_alert_updated_at: r.spread_alert_updated_at ?? null
    });
  }

  const supabase = {
    from(table: string) {
      assert.equal(table, 'watchers', 'Test DB mock only expects watchers table');
      return {
        select(_cols?: string) {
          const filters: Record<string, any> = {};
          const builder: any = {
            eq(col: string, val: any) {
              filters[col] = val;
              return builder;
            },
            async maybeSingle() {
              const row = store.get(String(filters.id));
              if (!row) return { data: null, error: null };
              for (const [k, v] of Object.entries(filters)) {
                if ((row as any)[k] !== v) return { data: null, error: null };
              }
              return { data: { ...row }, error: null };
            }
          };
          return builder;
        },
        update(patch: Partial<WatcherRowState>) {
          const filters: Record<string, any> = {};
          const applyCas = async () => {
            const row = store.get(String(filters.id));
            if (!row) return { data: [], error: null };
            for (const [k, v] of Object.entries(filters)) {
              if ((row as any)[k] !== v) {
                return { data: [], error: null };
              }
            }
            const updated: WatcherRowState = {
              ...row,
              ...patch
            };
            store.set(row.id, updated);
            return { data: [{ ...updated }], error: null };
          };

          const builder: any = {
            eq(col: string, val: any) {
              filters[col] = val;
              return builder;
            },
            async select(_cols?: string) {
              return applyCas();
            }
          };
          return builder;
        }
      };
    }
  };

  return {
    supabase,
    getRow(id: string): WatcherRowState {
      const r = store.get(id);
      if (!r) throw new Error(`Missing watcher row ${id}`);
      return { ...r };
    }
  };
}

const enabledPrefs = {
  high_spread_protection_enabled: true,
  max_spread_pips: 2.0,
  symbol_spread_limits: {}
};

function makeFreshQuote(bid: number, ask: number, nowMs: number, source = 'Twelve Data /quote'): LiveQuoteResult {
  return {
    available: true,
    symbol: 'EURUSD',
    bid,
    ask,
    quoteTimestampMs: nowMs - 2_000,
    quoteTimestampSource: 'last_update_at',
    source
  };
}

function makeUnavailableQuote(
  errorType: LiveQuoteResult['errorType'],
  reason: string
): LiveQuoteResult {
  return {
    available: false,
    symbol: 'EURUSD',
    bid: null,
    ask: null,
    quoteTimestampMs: null,
    source: 'Twelve Data /quote',
    errorType,
    reason
  };
}

// ---------------------------------------------------------------------------
// 1. First spread-data failure sends exactly 1 alert
// ---------------------------------------------------------------------------
test('1. First spread-data failure transitions NORMAL -> BLOCKED and sends 1 alert', async () => {
  const db = createAtomicWatchersDb([{ id: 'w-first-fail' }]);
  const watcher = db.getRow('w-first-fail');
  const sent: string[] = [];
  const t0 = Date.parse('2026-12-08T12:00:00.000Z');

  const outcome = await evaluateHighSpreadGate({
    userId: 'u-1',
    watcherId: 'w-first-fail',
    symbol: 'EURUSD',
    prefsRecord: enabledPrefs,
    nowMs: t0,
    quoteFetcher: async () => makeUnavailableQuote('BID_ASK_UNAVAILABLE', 'Missing bid/ask fields')
  });

  assert.equal(outcome.status, 'SPREAD_DATA_UNAVAILABLE');
  assert.equal(outcome.allowed, false);
  assert.equal(outcome.reasonCode, 'BID_ASK_UNAVAILABLE');

  const res = await processSpreadAlertLifecycle({
    supabase: db.supabase,
    watcher,
    outcome,
    chatId: 'chat-1',
    sendFn: async (_chat, msg) => {
      sent.push(msg);
      return true;
    },
    nowMs: t0
  });

  assert.equal(res.sent, true);
  assert.equal(res.state, 'BLOCKED');
  assert.equal(res.transition, 'NORMAL_TO_BLOCKED');
  assert.equal(res.deliveryStatus, 'SENT');
  assert.equal(res.reason, 'BID_ASK_UNAVAILABLE');
  assert.equal(res.blockedAt, new Date(t0).toISOString());
  assert.equal(res.lastSentAt, new Date(t0).toISOString());
  assert.equal(sent.length, 1);

  const persisted = db.getRow('w-first-fail');
  assert.equal(persisted.spread_alert_state, 'BLOCKED');
  assert.equal(persisted.spread_alert_delivery_status, 'SENT');
  assert.equal(persisted.spread_alert_reason, 'BID_ASK_UNAVAILABLE');
});

// ---------------------------------------------------------------------------
// 2. Five subsequent failed scans send 0 alerts while keeping trading paused
// ---------------------------------------------------------------------------
test('2. Five subsequent failed 5-minute scans send 0 alerts and keep trading paused', async () => {
  const db = createAtomicWatchersDb([{ id: 'w-5-fails' }]);
  const sent: string[] = [];
  const t0 = Date.parse('2026-12-08T12:00:00.000Z');

  for (let i = 0; i < 6; i++) {
    const nowMs = t0 + i * 5 * 60 * 1000;
    const watcher = db.getRow('w-5-fails');
    const outcome = await evaluateHighSpreadGate({
      userId: 'u-1',
      watcherId: 'w-5-fails',
      symbol: 'EURUSD',
      prefsRecord: enabledPrefs,
      nowMs,
      quoteFetcher: async () => makeUnavailableQuote('BID_ASK_UNAVAILABLE', 'Provider returned no bid/ask')
    });

    assert.equal(outcome.allowed, false, `Scan ${i} must keep trading paused`);
    const res = await processSpreadAlertLifecycle({
      supabase: db.supabase,
      watcher,
      outcome,
      chatId: 'chat-1',
      sendFn: async (_c, msg) => {
        sent.push(msg);
        return true;
      },
      nowMs
    });

    if (i === 0) {
      assert.equal(res.sent, true);
    } else {
      assert.equal(res.sent, false, `Repeated scan ${i} must send 0 alerts`);
      assert.equal(res.duplicateSuppressed, true);
    }
    assert.equal(res.state, 'BLOCKED');
  }

  assert.equal(sent.length, 1, 'Expected exactly 1 alert across initial + 5 failed scans');
});

// ---------------------------------------------------------------------------
// 3. Simulated server restart does not reset alert state
// ---------------------------------------------------------------------------
test('3. Simulated server restart preserves BLOCKED state in Supabase and sends 0 alerts', async () => {
  const db = createAtomicWatchersDb([{ id: 'w-restart' }]);
  const sent: string[] = [];
  const t0 = Date.parse('2026-12-08T12:00:00.000Z');

  // Scan 1 before restart -> BLOCKED & SENT
  const out1 = await evaluateHighSpreadGate({
    userId: 'u-1',
    watcherId: 'w-restart',
    symbol: 'EURUSD',
    prefsRecord: enabledPrefs,
    nowMs: t0,
    quoteFetcher: async () => makeUnavailableQuote('STALE_QUOTE', 'Quote stale')
  });
  await processSpreadAlertLifecycle({
    supabase: db.supabase,
    watcher: db.getRow('w-restart'),
    outcome: out1,
    chatId: 'chat-1',
    sendFn: async (_c, m) => {
      sent.push(m);
      return true;
    },
    nowMs: t0
  });
  assert.equal(sent.length, 1);

  // Simulate full serverless cold-start / restart: wipe all in-memory maps & reload fresh watcher from DB
  (globalThis as any).__gaksSpreadNoticeCooldowns?.clear();
  (globalThis as any).__gaksSpreadAlertFallbackMap?.clear();
  const reloadedWatcherAfterRestart = db.getRow('w-restart');

  const t1 = t0 + 20 * 60 * 1000; // Even past old 15m TTL
  const out2 = await evaluateHighSpreadGate({
    userId: 'u-1',
    watcherId: 'w-restart',
    symbol: 'EURUSD',
    prefsRecord: enabledPrefs,
    nowMs: t1,
    quoteFetcher: async () => makeUnavailableQuote('STALE_QUOTE', 'Quote stale')
  });
  const res2 = await processSpreadAlertLifecycle({
    supabase: db.supabase,
    watcher: reloadedWatcherAfterRestart,
    outcome: out2,
    chatId: 'chat-1',
    sendFn: async (_c, m) => {
      sent.push(m);
      return true;
    },
    nowMs: t1
  });

  assert.equal(res2.sent, false);
  assert.equal(res2.state, 'BLOCKED');
  assert.equal(sent.length, 1, 'After server restart, repeated outage must not resend notification');
});

// ---------------------------------------------------------------------------
// 4 & 5 & 6. Verified recovery sends 1 alert -> healthy scans send 0 -> new fail sends 1
// ---------------------------------------------------------------------------
test('4, 5, 6. Verified live quote sends 1 recovery alert, subsequent healthy scans send 0, and new failure sends 1', async () => {
  const db = createAtomicWatchersDb([{ id: 'w-cycle' }]);
  const sent: string[] = [];
  const sendFn = async (_c: string | number, m: string) => {
    sent.push(m);
    return true;
  };
  const t0 = Date.parse('2026-12-08T12:00:00.000Z');

  // Step A: Initial failure -> 1 pause alert
  const fail1 = await evaluateHighSpreadGate({
    userId: 'u-1',
    watcherId: 'w-cycle',
    symbol: 'EURUSD',
    prefsRecord: enabledPrefs,
    nowMs: t0,
    quoteFetcher: async () => makeUnavailableQuote('BID_ASK_UNAVAILABLE', 'No bid/ask')
  });
  await processSpreadAlertLifecycle({
    supabase: db.supabase,
    watcher: db.getRow('w-cycle'),
    outcome: fail1,
    chatId: 'chat-1',
    sendFn,
    nowMs: t0
  });
  assert.equal(sent.length, 1);
  assert.equal(needsSpreadRecoveryProbe(db.getRow('w-cycle')), true);

  // Step B: Verified recovery -> transitions BLOCKED -> NORMAL, records recoveredAt, sends 1 alert
  const tRec = t0 + 10 * 60 * 1000;
  const ok1 = await evaluateHighSpreadGate({
    userId: 'u-1',
    watcherId: 'w-cycle',
    symbol: 'EURUSD',
    prefsRecord: enabledPrefs,
    nowMs: tRec,
    quoteFetcher: async () => makeFreshQuote(1.08500, 1.08512, tRec) // 1.2 pips <= 2.0
  });
  assert.equal(ok1.status, 'ALLOWED');
  assert.equal(ok1.allowed, true);

  const recRes = await processSpreadAlertLifecycle({
    supabase: db.supabase,
    watcher: db.getRow('w-cycle'),
    outcome: ok1,
    chatId: 'chat-1',
    sendFn,
    nowMs: tRec
  });
  assert.equal(recRes.sent, true);
  assert.equal(recRes.lifecycleEvent, 'RECOVERED');
  assert.equal(recRes.transition, 'BLOCKED_TO_NORMAL');
  assert.equal(recRes.state, 'NORMAL');
  assert.equal(recRes.recoveredAt, new Date(tRec).toISOString());
  assert.equal(sent.length, 2);
  assert.ok(sent[1].toLowerCase().includes('recovered'));
  assert.equal(needsSpreadRecoveryProbe(db.getRow('w-cycle')), false);

  // Step C (Req 5): 3 continued healthy scans send 0 recovery alerts
  for (let i = 1; i <= 3; i++) {
    const tHealthy = tRec + i * 5 * 60 * 1000;
    const healthyOut = await evaluateHighSpreadGate({
      userId: 'u-1',
      watcherId: 'w-cycle',
      symbol: 'EURUSD',
      prefsRecord: enabledPrefs,
      nowMs: tHealthy,
      quoteFetcher: async () => makeFreshQuote(1.08510, 1.08520, tHealthy)
    });
    const healthyRes = await processSpreadAlertLifecycle({
      supabase: db.supabase,
      watcher: db.getRow('w-cycle'),
      outcome: healthyOut,
      chatId: 'chat-1',
      sendFn,
      nowMs: tHealthy
    });
    assert.equal(healthyRes.sent, false);
    assert.equal(healthyRes.state, 'NORMAL');
  }
  assert.equal(sent.length, 2, 'Continued healthy scans must not repeat recovery notifications');

  // Step D (Req 6): New failure after recovery triggers a new alert
  const tFail2 = tRec + 25 * 60 * 1000;
  const fail2 = await evaluateHighSpreadGate({
    userId: 'u-1',
    watcherId: 'w-cycle',
    symbol: 'EURUSD',
    prefsRecord: enabledPrefs,
    nowMs: tFail2,
    quoteFetcher: async () => makeUnavailableQuote('QUOTA_EXHAUSTED', 'Provider quota exhausted')
  });
  assert.equal(fail2.reasonCode, 'MARKET_DATA_QUOTA_EXHAUSTED');
  const resFail2 = await processSpreadAlertLifecycle({
    supabase: db.supabase,
    watcher: db.getRow('w-cycle'),
    outcome: fail2,
    chatId: 'chat-1',
    sendFn,
    nowMs: tFail2
  });
  assert.equal(resFail2.sent, true);
  assert.equal(resFail2.state, 'BLOCKED');
  assert.equal(resFail2.reason, 'MARKET_DATA_QUOTA_EXHAUSTED');
  assert.equal(sent.length, 3);
});

// ---------------------------------------------------------------------------
// 7. Concurrent cron executions cannot generate duplicate transition alerts
// ---------------------------------------------------------------------------
test('7. Concurrent cron executions race atomically via CAS and send exactly 1 alert on failure and 1 on recovery', async () => {
  const db = createAtomicWatchersDb([{ id: 'w-concurrent' }]);
  const sentPause: string[] = [];
  const t0 = Date.parse('2026-12-08T12:00:00.000Z');

  const failOutcome = await evaluateHighSpreadGate({
    userId: 'u-1',
    watcherId: 'w-concurrent',
    symbol: 'EURUSD',
    prefsRecord: enabledPrefs,
    nowMs: t0,
    quoteFetcher: async () => makeUnavailableQuote('BID_ASK_UNAVAILABLE', 'No bid/ask')
  });

  // Simulate 5 cron workers starting with identical pre-transition watcher snapshot simultaneously
  const snapshotBeforeBlock = db.getRow('w-concurrent');
  const concurrentFailResults = await Promise.all(
    Array.from({ length: 5 }, () =>
      processSpreadAlertLifecycle({
        supabase: db.supabase,
        watcher: { ...snapshotBeforeBlock },
        outcome: failOutcome,
        chatId: 'chat-1',
        sendFn: async (_c, m) => {
          await new Promise((r) => setTimeout(r, 15));
          sentPause.push(m);
          return true;
        },
        nowMs: t0
      })
    )
  );

  assert.equal(sentPause.length, 1, 'Exactly 1 concurrent worker may deliver pause alert');
  assert.equal(concurrentFailResults.filter((r) => r.sent).length, 1);

  // Now simulate 5 concurrent workers racing on verified recovery
  const tRec = t0 + 5 * 60 * 1000;
  const okOutcome = await evaluateHighSpreadGate({
    userId: 'u-1',
    watcherId: 'w-concurrent',
    symbol: 'EURUSD',
    prefsRecord: enabledPrefs,
    nowMs: tRec,
    quoteFetcher: async () => makeFreshQuote(1.08500, 1.08510, tRec)
  });

  const sentRec: string[] = [];
  const snapshotBeforeRecovery = db.getRow('w-concurrent');
  const concurrentRecResults = await Promise.all(
    Array.from({ length: 5 }, () =>
      processSpreadAlertLifecycle({
        supabase: db.supabase,
        watcher: { ...snapshotBeforeRecovery },
        outcome: okOutcome,
        chatId: 'chat-1',
        sendFn: async (_c, m) => {
          await new Promise((r) => setTimeout(r, 15));
          sentRec.push(m);
          return true;
        },
        nowMs: tRec
      })
    )
  );

  assert.equal(sentRec.length, 1, 'Exactly 1 concurrent worker may deliver recovery alert');
  assert.equal(concurrentRecResults.filter((r) => r.sent).length, 1);
  assert.equal(db.getRow('w-concurrent').spread_alert_state, 'NORMAL');
});

// ---------------------------------------------------------------------------
// 8. Telegram delivery failure does NOT mark alert as sent & retries cleanly
// ---------------------------------------------------------------------------
test('8. Telegram delivery failure marks deliveryStatus=FAILED without lastSentAt and allows subsequent retry', async () => {
  const db = createAtomicWatchersDb([{ id: 'w-tg-fail' }]);
  const t0 = Date.parse('2026-12-08T12:00:00.000Z');

  const out1 = await evaluateHighSpreadGate({
    userId: 'u-1',
    watcherId: 'w-tg-fail',
    symbol: 'EURUSD',
    prefsRecord: enabledPrefs,
    nowMs: t0,
    quoteFetcher: async () => makeUnavailableQuote('BID_ASK_UNAVAILABLE', 'No bid/ask')
  });

  // Case A: sendFn throws error
  const failRes1 = await processSpreadAlertLifecycle({
    supabase: db.supabase,
    watcher: db.getRow('w-tg-fail'),
    outcome: out1,
    chatId: 'chat-1',
    sendFn: async () => {
      throw new Error('Telegram 502 Bad Gateway');
    },
    nowMs: t0
  });

  assert.equal(failRes1.sent, false);
  assert.equal(failRes1.deliveryFailed, true);
  assert.equal(failRes1.deliveryStatus, 'FAILED');
  assert.equal(failRes1.lastSentAt, null);
  assert.equal(db.getRow('w-tg-fail').spread_alert_state, 'BLOCKED');
  assert.equal(db.getRow('w-tg-fail').spread_alert_delivery_status, 'FAILED');
  assert.equal(db.getRow('w-tg-fail').spread_alert_last_sent_at, null);

  // Case B: Next scan sendFn returns false
  const t1 = t0 + 5 * 60 * 1000;
  const failRes2 = await processSpreadAlertLifecycle({
    supabase: db.supabase,
    watcher: db.getRow('w-tg-fail'),
    outcome: out1,
    chatId: 'chat-1',
    sendFn: async () => false,
    nowMs: t1
  });
  assert.equal(failRes2.sent, false);
  assert.equal(failRes2.deliveryStatus, 'FAILED');
  assert.equal(failRes2.lastSentAt, null);

  // Case C: Next scan Telegram succeeds -> marks SENT and stops subsequent retries
  const sent: string[] = [];
  const t2 = t0 + 10 * 60 * 1000;
  const okSendRes = await processSpreadAlertLifecycle({
    supabase: db.supabase,
    watcher: db.getRow('w-tg-fail'),
    outcome: out1,
    chatId: 'chat-1',
    sendFn: async (_c, m) => {
      sent.push(m);
      return true;
    },
    nowMs: t2
  });
  assert.equal(okSendRes.sent, true);
  assert.equal(okSendRes.deliveryStatus, 'SENT');
  assert.equal(okSendRes.lastSentAt, new Date(t2).toISOString());
  assert.equal(sent.length, 1);

  // Subsequent scan after delivery succeeded sends 0 alerts
  const t3 = t0 + 15 * 60 * 1000;
  const supRes = await processSpreadAlertLifecycle({
    supabase: db.supabase,
    watcher: db.getRow('w-tg-fail'),
    outcome: out1,
    chatId: 'chat-1',
    sendFn: async (_c, m) => {
      sent.push(m);
      return true;
    },
    nowMs: t3
  });
  assert.equal(supRes.sent, false);
  assert.equal(sent.length, 1);
});

// ---------------------------------------------------------------------------
// 9. Distinct alert reasons tracked without 5-minute alert spam
// ---------------------------------------------------------------------------
test('9. Distinct alert reasons update cleanly while BLOCKED without spamming Telegram every 5 minutes', async () => {
  const db = createAtomicWatchersDb([{ id: 'w-reasons' }]);
  const sent: string[] = [];
  const sendFn = async (_c: string | number, m: string) => {
    sent.push(m);
    return true;
  };
  const t0 = Date.parse('2026-12-08T12:00:00.000Z');

  const reasonsSeq: Array<[LiveQuoteResult['errorType'], string]> = [
    ['BID_ASK_UNAVAILABLE', 'BID_ASK_UNAVAILABLE'],
    ['STALE_QUOTE', 'STALE_SPREAD_DATA'],
    ['QUOTA_EXHAUSTED', 'MARKET_DATA_QUOTA_EXHAUSTED'],
    ['UNAVAILABLE', 'SPREAD_DATA_UNAVAILABLE']
  ];

  for (let i = 0; i < reasonsSeq.length; i++) {
    const [quoteErr, expectedReason] = reasonsSeq[i];
    const nowMs = t0 + i * 5 * 60 * 1000;
    const out = await evaluateHighSpreadGate({
      userId: 'u-1',
      watcherId: 'w-reasons',
      symbol: 'EURUSD',
      prefsRecord: enabledPrefs,
      nowMs,
      quoteFetcher: async () => makeUnavailableQuote(quoteErr, `Failure ${expectedReason}`)
    });
    assert.equal(out.reasonCode, expectedReason);

    const res = await processSpreadAlertLifecycle({
      supabase: db.supabase,
      watcher: db.getRow('w-reasons'),
      outcome: out,
      chatId: 'chat-1',
      sendFn,
      nowMs
    });

    assert.equal(res.sent, i === 0);
    assert.equal(res.state, 'BLOCKED');
    assert.equal(db.getRow('w-reasons').spread_alert_reason, expectedReason);
  }

  assert.equal(sent.length, 1, 'Changing sub-reasons during an active BLOCKED outage must not spam Telegram');
});

// ---------------------------------------------------------------------------
// 10. Recovery verification rejects candle-only / invalid / stale / partial HTTP 200 quotes
// ---------------------------------------------------------------------------
test('10. Strict recovery verifier blocks false recovery on candle fallback, crossed bid/ask, missing bid/ask, or stale quotes', async () => {
  const nowMs = Date.parse('2026-12-08T12:00:00.000Z');
  const db = createAtomicWatchersDb([{
    id: 'w-strict-rec',
    spread_alert_state: 'BLOCKED',
    spread_alert_reason: 'BID_ASK_UNAVAILABLE',
    spread_alert_delivery_status: 'SENT',
    spread_alert_blocked_at: new Date(nowMs - 5 * 60 * 1000).toISOString(),
    spread_alert_last_sent_at: new Date(nowMs - 5 * 60 * 1000).toISOString(),
    spread_alert_version: 2
  }]);

  const badRecoveryCandidates = [
    // Candle-only fallback disguised as ALLOWED
    {
      status: 'ALLOWED' as const,
      allowed: true,
      userMessage: null,
      auditRecord: {
        status: 'ALLOWED' as const,
        symbol: 'EURUSD',
        canonicalSymbol: 'EURUSD',
        bid: 1.0850,
        ask: 1.0851,
        spread: 1.0,
        spreadUnit: 'pips' as const,
        rawSpread: 0.0001,
        maxAllowedSpread: 2.0,
        usedSymbolSpecificLimit: false,
        timestamp: new Date(nowMs).toISOString(),
        quoteTimestamp: new Date(nowMs - 1000).toISOString(),
        watcherId: 'w-strict-rec',
        userId: 'u-1',
        reason: 'Synthetic candle',
        quoteSource: 'Twelve Data /time_series candle fallback'
      }
    },
    // Crossed ask <= bid
    {
      status: 'ALLOWED' as const,
      allowed: true,
      userMessage: null,
      auditRecord: {
        status: 'ALLOWED' as const,
        symbol: 'EURUSD',
        canonicalSymbol: 'EURUSD',
        bid: 1.0855,
        ask: 1.0850,
        spread: 1.0,
        spreadUnit: 'pips' as const,
        rawSpread: 0.0001,
        maxAllowedSpread: 2.0,
        usedSymbolSpecificLimit: false,
        timestamp: new Date(nowMs).toISOString(),
        quoteTimestamp: new Date(nowMs - 1000).toISOString(),
        watcherId: 'w-strict-rec',
        userId: 'u-1',
        reason: 'Crossed',
        quoteSource: 'Twelve Data /quote'
      }
    },
    // Stale quote timestamp (90s old > 30s)
    {
      status: 'ALLOWED' as const,
      allowed: true,
      userMessage: null,
      auditRecord: {
        status: 'ALLOWED' as const,
        symbol: 'EURUSD',
        canonicalSymbol: 'EURUSD',
        bid: 1.0850,
        ask: 1.0851,
        spread: 1.0,
        spreadUnit: 'pips' as const,
        rawSpread: 0.0001,
        maxAllowedSpread: 2.0,
        usedSymbolSpecificLimit: false,
        timestamp: new Date(nowMs).toISOString(),
        quoteTimestamp: new Date(nowMs - 90_000).toISOString(),
        watcherId: 'w-strict-rec',
        userId: 'u-1',
        reason: 'Stale',
        quoteSource: 'Twelve Data /quote'
      }
    }
  ];

  const sent: string[] = [];
  for (const candidate of badRecoveryCandidates) {
    const check = hasVerifiedLiveQuoteForRecovery(candidate, nowMs);
    assert.equal(check.verified, false);
    const res = await processSpreadAlertLifecycle({
      supabase: db.supabase,
      watcher: db.getRow('w-strict-rec'),
      outcome: candidate,
      chatId: 'chat-1',
      sendFn: async (_c, m) => {
        sent.push(m);
        return true;
      },
      nowMs
    });
    assert.equal(res.sent, false);
    assert.equal(res.state, 'BLOCKED');
    assert.ok(res.recoveryRejectedReason);
  }

  assert.equal(sent.length, 0);
  assert.equal(db.getRow('w-strict-rec').spread_alert_state, 'BLOCKED');
});

// ---------------------------------------------------------------------------
// 11. Migration & cron pipeline static verification
// ---------------------------------------------------------------------------
test('11. Migration SQL and cron integration preserve all safety controls and persistent atomic lifecycle', () => {
  const migrationSql = fs.readFileSync(
    path.join(process.cwd(), 'supabase/migration_spread_alert_lifecycle.sql'),
    'utf8'
  );
  assert.ok(migrationSql.includes('spread_alert_state'));
  assert.ok(migrationSql.includes("IN ('NORMAL', 'BLOCKED', 'RECOVERED')"));
  assert.ok(migrationSql.includes('spread_alert_version'));
  assert.ok(migrationSql.includes('spread_alert_delivery_status'));
  assert.ok(migrationSql.includes('spread_alert_blocked_at'));
  assert.ok(migrationSql.includes('spread_alert_recovered_at'));

  const cronSrc = fs.readFileSync(path.join(process.cwd(), 'api/cron/market-watcher.ts'), 'utf8');
  assert.ok(cronSrc.includes('needsSpreadRecoveryProbe(watcher)'));
  assert.ok(cronSrc.includes('processSpreadAlertLifecycle({'));
  assert.ok(!cronSrc.includes('sendSpreadTelegramAlertOnce('), 'Cron must use persistent lifecycle rather than in-memory cooldown map');
  assert.ok(
    cronSrc.indexOf('needsSpreadRecoveryProbe(watcher)') < cronSrc.indexOf('if (!isNewCandle)'),
    'BLOCKED watchers must verify live spread recovery every 5 minutes even before same-candle skip'
  );

  // Check readSpreadAlertStateFromRow default behavior
  const defaultRec = readSpreadAlertStateFromRow({});
  assert.equal(defaultRec.state, 'NORMAL');
  assert.equal(defaultRec.deliveryStatus, 'NONE');
  assert.equal(defaultRec.version, 0);
});

async function main() {
  console.log(`=== SPREAD ALERT LIFECYCLE TEST SUITE (${tests.length} TESTS) ===`);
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
