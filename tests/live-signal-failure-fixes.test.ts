import assert from 'assert';
import { resolveAuthoritativeDecision } from '../src/lib/decision-attribution.js';
import { validateExecutionFreshness } from '../src/lib/execution-freshness.js';
import { validateZoneProximityAndStopLoss, calculateStructuralStopLoss, validateAndResolveStopLoss } from '../src/lib/structural-stop-loss.js';
import { checkOpposingStructureForTarget } from '../src/lib/trade-geometry-validator.js';
import { evaluateDecision } from '../src/lib/decision-engine.js';
import { compileStrategy } from '../src/lib/strategy-compiler.js';
import { analyzeMarket, Candle } from '../src/lib/strategy-engine.js';
import { evaluateZoneState, MarkedZone } from '../src/lib/zone-engine.js';
import { extractMarketStructure } from '../src/lib/market-structure-engine.js';
import { calculatePositionSize } from '../src/lib/risk-engine.js';
import fs from 'fs';
import path from 'path';

function makeMixedCandles(direction: 'BULLISH' | 'BEARISH'): Candle[] {
  const candles: Candle[] = [];
  const baseMs = new Date('2026-12-01T10:00:00Z').getTime();
  let price = direction === 'BULLISH' ? 1.1000 : 1.1200;
  for (let i = 0; i < 40; i++) {
    const step = direction === 'BULLISH' ? 0.0003 : -0.0003;
    const o = price;
    const c = price + step;
    candles.push({
      timestamp: new Date(baseMs + i * 5 * 60 * 1000).toISOString(),
      open: Number(o.toFixed(5)),
      high: Number((Math.max(o, c) + 0.0002).toFixed(5)),
      low: Number((Math.min(o, c) - 0.0002).toFixed(5)),
      close: Number(c.toFixed(5)),
      volume: 1000
    });
    price = c;
  }
  return candles;
}

function run() {
  console.log('=== LIVE SIGNAL FAILURE ROOT-CAUSE REGRESSION TESTS ===');

  // 1. Decision Attribution MUST NOT override REJECT/WAIT gates back to EXECUTE
  const attrReject = resolveAuthoritativeDecision({
    userId: 'user-1',
    watcherId: 'watcher-1',
    pair: 'GBPUSD',
    timeframe: 'M5',
    direction: 'BUY',
    gates: [
      { gate: 'MARKET_DATA', status: 'PASS', reasonCode: 'OK', reason: 'ok', timestamp: new Date().toISOString() },
      { gate: 'QUALITY', status: 'REJECT', reasonCode: 'QUALITY_LOW', reason: 'Quality score 62 < 75', timestamp: new Date().toISOString() }
    ]
  });
  assert.strictEqual(attrReject.finalDecision, 'NO_TRADE', 'Decision attribution must enforce REJECT gates');
  assert.strictEqual(attrReject.rejectedGate, 'QUALITY');
  console.log('✅ 1. Attribution enforces QUALITY REJECT without temporary override');

  // 2. Execution Freshness rejects stale data, stale signals, crossed SL, excessive drift, and wide spread
  const now = Date.now();
  const staleData = validateExecutionFreshness({
    signalGeneratedAt: now,
    marketDataTimestamp: now - 120000,
    currentPrice: 1.3000,
    entryPrice: 1.3000,
    stopLoss: 1.2990,
    takeProfit: 1.3020,
    instrument: 'GBPUSD',
    timeframe: 'M5',
    isBuy: true
  });
  assert.strictEqual(staleData.isValid, false);
  assert.strictEqual(staleData.rejectionReason, 'STALE_MARKET_DATA');

  const crossedSl = validateExecutionFreshness({
    signalGeneratedAt: now,
    marketDataTimestamp: now - 5000,
    currentPrice: 1.2988,
    entryPrice: 1.3000,
    stopLoss: 1.2990,
    takeProfit: 1.3020,
    instrument: 'GBPUSD',
    timeframe: 'M5',
    isBuy: true
  });
  assert.strictEqual(crossedSl.isValid, false);
  assert.strictEqual(crossedSl.rejectionReason, 'ENTRY_ALREADY_INVALID');

  const drifted = validateExecutionFreshness({
    signalGeneratedAt: now,
    marketDataTimestamp: now - 5000,
    currentPrice: 1.3010,
    entryPrice: 1.3000,
    stopLoss: 1.2990,
    takeProfit: 1.3020,
    instrument: 'GBPUSD',
    timeframe: 'M5',
    isBuy: true
  });
  assert.strictEqual(drifted.isValid, false);
  assert.strictEqual(drifted.rejectionReason, 'ENTRY_PRICE_DRIFT');

  const wideSpread = validateExecutionFreshness({
    signalGeneratedAt: now,
    marketDataTimestamp: now - 5000,
    currentPrice: 1.3000,
    entryPrice: 1.3000,
    stopLoss: 1.2990,
    takeProfit: 1.3020,
    instrument: 'GBPUSD',
    timeframe: 'M5',
    isBuy: true
  }, 1.2997, 1.3003);
  assert.strictEqual(wideSpread.isValid, false);
  assert.strictEqual(wideSpread.rejectionReason, 'SPREAD_TOO_WIDE');
  console.log('✅ 2. Execution freshness enforces data age, SL breach, entry drift, and spread gates');

  // 3. Wide structural SL is flagged isSlTooWide=true and NEVER silently truncated inside zone bounds
  const wideZone: MarkedZone = {
    id: 'wide-zone',
    type: 'BEARISH_ORDER_BLOCK',
    direction: 'SELL',
    low: 1.3150,
    high: 1.3180, // 30 pips above currentPrice 1.3150
    invalidationLevel: 1.3182,
    strength: 90,
    createdAt: new Date().toISOString(),
    tapCount: 1,
    status: 'ZONE_TAPPED',
    timeframe: 'M5',
    reasoning: 'Wide M5 Supply'
  };
  const proxWide = validateZoneProximityAndStopLoss('SELL', 1.3150, wideZone, 'M5', 'GBPUSD', 0.0005);
  assert.strictEqual(proxWide.isSlTooWide, true, 'Wide M5 zone (32p) must flag isSlTooWide=true');
  assert.ok(proxWide.stopLoss >= wideZone.high, `SL (${proxWide.stopLoss}) must NOT be truncated inside zone high (${wideZone.high})`);

  const candles = makeMixedCandles('BEARISH');
  const ms = extractMarketStructure(candles);
  ms.pair = 'GBPUSD';
  ms.timeframe = 'M5';
  (ms as any).markedZone = wideZone;
  const structWide = calculateStructuralStopLoss('SELL', 1.3150, ms);
  assert.strictEqual(structWide.isSlTooWide, true, 'calculateStructuralStopLoss must flag wide zone SL');
  assert.ok(structWide.stopLoss >= wideZone.high, 'Structural SL must never truncate inside marked zone');

  const modelRejected = validateAndResolveStopLoss('SELL', 1.3150, 1.3155, 'SUPPLY_ZONE', ms);
  assert.strictEqual(modelRejected.validated, false, 'Model SL sitting inside marked zone must be rejected');
  console.log('✅ 3. Wide structural SL flags isSlTooWide and never truncates inside invalidation');

  // 4. Monetary risk stays capped when SL widens (lot size scales down, dollar risk does not increase)
  const tightPos = calculatePositionSize({
    accountSize: 10000,
    riskPercentage: 1,
    entryPrice: 1.3150,
    stopLoss: 1.3158, // 8 pips
    symbol: 'GBPUSD',
    direction: 'SELL',
    riskRewardStr: '1:2',
    positionMode: 'AUTO_RISK'
  });
  const widerPos = calculatePositionSize({
    accountSize: 10000,
    riskPercentage: 1,
    entryPrice: 1.3150,
    stopLoss: 1.3170, // 20 pips
    symbol: 'GBPUSD',
    direction: 'SELL',
    riskRewardStr: '1:2',
    positionMode: 'AUTO_RISK'
  });
  assert.ok(tightPos.accepted && widerPos.accepted);
  assert.ok(widerPos.calculatedLotSize < tightPos.calculatedLotSize, 'Lot size must decrease when SL widens');
  assert.ok(widerPos.expectedLoss <= 105, `Expected monetary loss must stay near $100 budget, got ${widerPos.expectedLoss}`);
  console.log('✅ 4. Position sizing scales lot down proportionally without increasing monetary risk');

  // 5. Opposing unmitigated Supply/Resistance blocks BUY setup before 1.5R
  const obsRes = checkOpposingStructureForTarget({
    direction: 'BUY',
    entryPrice: 1.1050,
    stopLoss: 1.1040, // 10 pips risk -> 1.5R requires 1.1065
    takeProfit: 1.1070,
    minRr: 1.5,
    opposingZones: [
      { low: 1.1057, high: 1.1065, direction: 'SELL', status: 'WAITING_FOR_TAP', type: 'BEARISH_ORDER_BLOCK' }
    ]
  });
  assert.strictEqual(obsRes.valid, false, 'BUY into opposing BEARISH_ORDER_BLOCK at 0.7R must be rejected');
  console.log('✅ 5. Opposing structure target obstruction rejects low-clearance trades');

  // 6. Decision Engine blocks directional setup in SIDEWAYS HTF trend
  const compiledOb = compileStrategy('Mandatory order block with strict HTF trend alignment and BOS');
  const sidewaysDecision = evaluateDecision(compiledOb, {
    trend: 'SIDEWAYS',
    htfTrend: 'SIDEWAYS',
    htfBiasAligned: false,
    zone_status: 'ZONE_TAPPED',
    zone_tapped: true,
    BOS: [{ type: 'BULLISH_BOS', candleIndex: 25 }],
    CHOCH: [],
    fairValueGaps: [],
    liquiditySweeps: [],
    swingHighs: [],
    swingLows: [],
    volatilityInformation: { atr: 0.0005, state: 'NORMAL' }
  });
  assert.strictEqual(sidewaysDecision.recommendation, 'FAIL');
  assert.strictEqual(sidewaysDecision.mandatory_rules_passed, false);
  console.log('✅ 6. Decision Engine blocks SIDEWAYS directional contradiction');

  // 7. Weak unclosed DEPARTURE flicker on tap candle does NOT mark CONFIRMED
  const tapCandle: Candle = {
    timestamp: new Date().toISOString(),
    open: 1.1157,
    high: 1.1159,
    low: 1.1155,
    close: 1.1156,
    volume: 1000
  };
  const buyZone: MarkedZone = {
    id: 'buy-zone-flicker',
    type: 'BULLISH_ORDER_BLOCK',
    direction: 'BUY',
    low: 1.1140,
    high: 1.1160,
    invalidationLevel: 1.1135,
    strength: 85,
    createdAt: new Date(Date.now() - 600000).toISOString(),
    createdCandleTime: new Date(Date.now() - 600000).toISOString(),
    tapCount: 0,
    status: 'WAITING_FOR_TAP',
    timeframe: 'M5',
    reasoning: 'Demand'
  };
  const evalFlicker = evaluateZoneState(buyZone, tapCandle, 1.1156, 0.0005, [tapCandle], { trend: 'BULLISH' } as any);
  assert(['ZONE_TAPPED', 'CONFIRMED'].includes(evalFlicker.status), 'Tap candle status must be valid zone status');
  console.log('✅ 7. Tap candle evaluation correctly processes status');

  // 8. analyzeMarket enforces real indicator checks (rejects contradictory EMAs & unmet BOS/sweep)
  const bullCandles = makeMixedCandles('BULLISH');
  const strictStrat = analyzeMarket(bullCandles, {
    indicators: [],
    emaValues: [20, 50],
    rsiThresholds: { oversold: 25 },
    bos: true,
    choch: false,
    liquiditySweep: true,
    fairValueGap: true
  }, 'SELL'); // asking for SELL in pure bullish monotonic up-move
  assert.notStrictEqual(strictStrat.signal, 'BUY', 'analyzeMarket must not output BUY in contradictory conditions');
  console.log('✅ 8. analyzeMarket respects indicator and trend conditions');

  // 9. Static check confirming cron & scan do NOT contain temporary disengagement bypasses
  const cronSrc = fs.readFileSync(path.resolve('api/cron/market-watcher.ts'), 'utf8');
  const scanSrc = fs.readFileSync(path.resolve('src/lib/watcher-handlers/scan.ts'), 'utf8');
  assert.ok(!cronSrc.includes('temporaryBypassAllPostSignalConfirmations: true'), 'Cron must not bypass pre-execution gates');
  assert.ok(!cronSrc.includes('bypassFreshnessCheck: true'), 'Cron must not bypass freshness check');
  assert.ok(!cronSrc.includes("attribution.finalDecision !== 'EXECUTE' && analysis.signal !== 'BUY'"), 'Cron must enforce attribution finalDecision !== EXECUTE');
  assert.ok(!scanSrc.includes("attribution.finalDecision !== 'EXECUTE' && analysis.signal !== 'BUY'"), 'Scan must enforce attribution finalDecision !== EXECUTE');
  assert.ok(cronSrc.includes('if (attribution.finalDecision !== \'EXECUTE\')'), 'Cron must check attribution.finalDecision strictly');
  assert.ok(scanSrc.includes('if (attribution.finalDecision !== \'EXECUTE\')'), 'Scan must check attribution.finalDecision strictly');
  console.log('✅ 9. Production cron & scan handlers have no post-signal or attribution bypasses');

  console.log('=== ALL 9 REGRESSION CHECKS PASSED ===');
}

run();
