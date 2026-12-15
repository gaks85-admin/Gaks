import { createClient } from '@supabase/supabase-js';
import {
  recordFutureSignalGenerated,
  recordFutureTradeOutcomeEvent
} from '../src/lib/future-signal-tracker.js';

const url = 'https://wkujrqmxivljnuvumfau.supabase.co';
const anonKey = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6IndrdWpycW14aXZsam51dnVtZmF1Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODI2NTY5OTAsImV4cCI6MjA5ODIzMjk5MH0.XsQYwuH5KMcGPgEnyYZST2Qq4dd4c2sV8Zc3z7I5xrA';
const client = createClient(url, anonKey);

async function runLiveVerification() {
  console.log('=== GAKS AI — Live Signal Tracking & Persistence Verification ===');
  const testUserId = '00000000-0000-0000-0000-000000000001'; // Test UUID
  const testTradeId = `TR-LIVE-TEST-${Date.now()}`;
  const testSymbol = 'XAUUSD';

  try {
    // 1. Insert a signal
    console.log('\n1. Testing Signal Insertion (recordFutureSignalGenerated)...');
    const sigRes = await recordFutureSignalGenerated(client, {
      userId: testUserId,
      watcherId: 'watcher-test-live',
      tradeId: testTradeId,
      signalId: `SIG-${testTradeId}`,
      symbol: testSymbol,
      timeframe: 'M5',
      direction: 'BUY',
      entryPrice: 2650.00,
      stopLoss: 2640.00,
      takeProfit: 2670.00,
      lotSize: 0.05,
      riskAmount: 50.00,
      confidence: 85,
      strategy: 'Live Test Strategy',
      timestamp: new Date().toISOString()
    });
    console.log('Signal insertion result:', sigRes);

    // 2. Insert its TP event
    console.log('\n2. Testing TP Event Insertion (recordFutureTradeOutcomeEvent)...');
    const tpRes = await recordFutureTradeOutcomeEvent(client, {
      userId: testUserId,
      tradeId: testTradeId,
      eventType: 'TP_HIT',
      eventTimestamp: new Date().toISOString(),
      price: 2670.00,
      pips: 200.0,
      realizedR: 2.0,
      netPnl: 100.00,
      grossPnl: 100.00,
      sourceTable: 'market_watcher_cron',
      notes: 'Live verification TP hit'
    });
    console.log('TP event insertion result:', tpRes);

    // 3. Insert SL event in a separate test trade
    console.log('\n3. Testing SL Event Insertion in separate test trade...');
    const slTradeId = `TR-LIVE-SL-${Date.now()}`;
    await recordFutureSignalGenerated(client, {
      userId: testUserId,
      watcherId: 'watcher-test-live',
      tradeId: slTradeId,
      symbol: 'EURUSD',
      timeframe: 'M15',
      direction: 'SELL',
      entryPrice: 1.08500,
      stopLoss: 1.08800,
      takeProfit: 1.07900,
      lotSize: 0.10,
      riskAmount: 30.00,
      timestamp: new Date().toISOString()
    });
    const slRes = await recordFutureTradeOutcomeEvent(client, {
      userId: testUserId,
      tradeId: slTradeId,
      eventType: 'SL_HIT',
      eventTimestamp: new Date().toISOString(),
      price: 1.08800,
      pips: -30.0,
      realizedR: -1.0,
      netPnl: -30.00,
      sourceTable: 'market_watcher_cron',
      notes: 'Live verification SL hit'
    });
    console.log('SL event insertion result:', slRes);

    // 4. Test partial exits update the same trade (TP1 -> SL)
    console.log('\n4. Testing Multi-Stage Partial Exit (TP1 -> SL on same trade)...');
    const partialTradeId = `TR-LIVE-PARTIAL-${Date.now()}`;
    await recordFutureSignalGenerated(client, {
      userId: testUserId,
      watcherId: 'watcher-test-live',
      tradeId: partialTradeId,
      symbol: 'GBPUSD',
      timeframe: 'M5',
      direction: 'BUY',
      entryPrice: 1.29000,
      stopLoss: 1.28500,
      takeProfit: 1.30000,
      tp1: 1.29500,
      lotSize: 0.10,
      riskAmount: 50.00,
      timestamp: new Date().toISOString()
    });
    const tp1Res = await recordFutureTradeOutcomeEvent(client, {
      userId: testUserId,
      tradeId: partialTradeId,
      eventType: 'TP1_HIT',
      eventTimestamp: new Date().toISOString(),
      price: 1.29500,
      pips: 50.0,
      realizedR: 1.0,
      netPnl: 50.00,
      sourceTable: 'market_watcher_cron',
      notes: 'TP1 partial close'
    });
    const partSlRes = await recordFutureTradeOutcomeEvent(client, {
      userId: testUserId,
      tradeId: partialTradeId,
      eventType: 'SL_HIT',
      eventTimestamp: new Date().toISOString(),
      price: 1.29000,
      pips: 0.0,
      realizedR: 0.0,
      netPnl: 0.00,
      sourceTable: 'market_watcher_cron',
      notes: 'Remainder SL hit'
    });
    console.log('Partial TP1 result:', tp1Res);
    console.log('Remainder SL result:', partSlRes);

    // 5. Test Backtesting API retrieval query
    console.log('\n5. Testing Backtesting API Retrieval from backtest_trades...');
    const { data: retrievedTrades, error: fetchErr } = await client
      .from('backtest_trades')
      .select('*')
      .eq('user_id', testUserId)
      .order('entry_timestamp', { ascending: false });

    if (fetchErr) {
      console.log('Fetch error (table might be missing or RLS restricted):', fetchErr.code, fetchErr.message);
    } else {
      console.log(`Successfully retrieved ${retrievedTrades?.length || 0} test trades from backtest_trades.`);
      retrievedTrades?.forEach((t: any) => {
        console.log(`  - Trade ID: ${t.trade_id}, Symbol: ${t.symbol}, Status: ${t.reconciliation_status}, Net PnL: ${t.net_pnl}`);
      });
    }

    // 6. Test duplicate event deduplication
    console.log('\n6. Testing Idempotent Event Deduplication...');
    const dupRes1 = await recordFutureTradeOutcomeEvent(client, {
      userId: testUserId,
      tradeId: testTradeId,
      eventType: 'TP_HIT',
      eventTimestamp: new Date().toISOString(),
      price: 2670.00,
      netPnl: 100.00,
      sourceTable: 'market_watcher_cron'
    });
    const dupRes2 = await recordFutureTradeOutcomeEvent(client, {
      userId: testUserId,
      tradeId: testTradeId,
      eventType: 'TP_HIT',
      eventTimestamp: new Date().toISOString(),
      price: 2670.00,
      netPnl: 100.00,
      sourceTable: 'market_watcher_cron'
    });
    console.log('Duplicate event attempt 1:', dupRes1);
    console.log('Duplicate event attempt 2:', dupRes2);

    // 7. Cleanup test records
    console.log('\n7. Cleaning up test records...');
    const { error: delErr } = await client
      .from('backtest_trades')
      .delete()
      .eq('user_id', testUserId);

    if (delErr) {
      console.log('Cleanup notice:', delErr.message);
    } else {
      console.log('Successfully cleaned up test records for user_id:', testUserId);
    }

    console.log('\n=== Live Verification Completed Successfully ===');
  } catch (err: any) {
    console.error('Live verification failed with exception:', err);
  }
}

runLiveVerification();
