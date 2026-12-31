import { createClient } from '@supabase/supabase-js';
import { GoogleGenAI, Type } from "@google/genai";
import { verifyAdminAuth } from '../auth-admin.js';
import { assertWatcherStillActive } from '../admin-watcher-control.js';
import { defaultMarketDataService, getMarketDataStats, getRequiredCandleCountForTimeframe } from '../market-data-service.js';
import { analyzeMarket, Candle } from "../strategy-engine.js";
import type { ParsedStrategy } from "../strategy-parser.js";
import { extractRiskPreferences, calculatePositionSize, parseRiskRewardRatio, resolveInstrumentSpec } from "../risk-engine.js";
import { calculateStructuralStopLoss, validateAndResolveStopLoss, validateZoneProximityAndStopLoss, getTimeframeMaxSlPips, getMaxDeparturePips } from "../structural-stop-loss.js";
import { assessExecutionWindow, expireZoneOnClosedEntryWindow } from "../zone-execution-window.js";
import { checkOpposingStructureForTarget } from "../trade-geometry-validator.js";
import { evaluateRules } from "../rule-engine.js";
import { compileStrategy } from "../strategy-compiler.js";
import { evaluateDecision } from "../decision-engine.js";
import { extractMarketStructure } from "../market-structure-engine.js";
import { recordEvaluation } from "../explainability-engine.js";
import { validateMarketDataIntegrity } from "../market-integrity.js";
import { normalizeConfidence } from "../confidence-engine.js";
import { resolveUserGeminiKey, classifyAndRedactGeminiError } from "../gemini-key-resolver.js";
import { checkAndIncrementGeminiBudget } from "../gemini-budget-tracker.js";
import { executeBoundedGeminiCall, GEMINI_MARKET_WATCHER_MODEL } from "../geminiWrapper.js";
import { validateZoneWithGemini, applyGeminiValidationNonDestructively } from "../zone-gemini-validator.js";
import { computeEquityAnalytics, deriveEquityState, fetchUserCompletedTrades } from "../equity-learning-engine.js";
import { evaluateRiskGovernor } from "../risk-governor.js";
import { evaluateAdaptiveLearning, fetchCompletedTradesForAdaptiveLearning } from "../adaptive-learning-engine.js";
import { evaluateQualityGate, calculateAdaptiveQualityRequirement } from "../quality-gate.js";
import { evaluateAdaptiveExecution } from "../adaptive-execution-engine.js";
import { evaluateClosedLoopCalibration } from "../closed-loop-calibration-engine.js";
import { resolveAuthoritativeDecision, DecisionGateResult } from "../decision-attribution.js";
import { calculateHistoricalProbability, recordCompletedTrade, getUserWinRateStats } from "../learning-engine.js";
import { validateActiveTradeState } from "../trade-validator.js";
import { buildActiveTradeTelemetry, evaluateActiveTradeExit, evaluateActiveTradeExitWithHistory, resolveActiveTradeMonitoringPlan, calculatePipsDistance } from "../active-trade-monitor.js";
import { buildTelegramTradeOutcomeMessage } from "../telegram-formatter.js";
import { diagnoseLossOutcome, LossPostMortem } from "../trade-post-mortem-engine.js";
import { 
  identifyMarkedZone, 
  identifyCandidateZones,
  identifySupplyAndDemandZones,
  attachZoneDiscoveryContext,
  evaluateZoneState, 
  isPriceInOrTappingZone, 
  isCandleTouchingZone,
  isTerminalZoneStatus,
  normalizeCandleTimestamp,
  MarkedZone,
  ZoneEvaluationResult,
  recordRejectedZone,
  getRejectedZones,
  clearRejectedZones,
  isZoneOutOfTimeframeScope
} from "../zone-engine.js";
import {
  fetchPersistedWatcherZones,
  persistDiscoveredZones,
  persistMarketZone,
  reconcileZoneWithPersisted,
  rowToMarkedZone,
  isTerminalMarketZoneState,
  ensureDeterministicZoneKey,
  MarketZoneRow
} from "../market-zones-repository.js";
import { resolveHigherTimeframeTrend } from "../htf-trend-engine.js";
import { evaluateWatcherPropFirmGate, WatcherPropFirmGateResult, syncPropFirmStateForActiveWatcher } from "../prop-firm-watcher-gate.js";
import { authorizePropFirmTradeRisk, recordPropFirmTradeClosure } from "../prop-firm-adaptive-risk.js";
import { evaluateEconomicNewsGate } from "../economic-news-gate.js";
import { evaluateHighSpreadGate, HighSpreadGateOutcome } from "../spread-protection.js";
import { resolveAuthoritativeAccountConfig } from "../account-config-resolver.js";
import { redactSecretsInText, sanitizeErrorMessage } from "../secret-sanitizer.js";
import {
  computeTradeRealizedNetPnl,
  evaluateAndEnforceDailyLossGate,
  handleDailyLossPostEventCheck
} from "../daily-loss-guard.js";
import { parseZoneBoundaryModeFromPrefs } from "../zone-settings.js";
import { recordWatcherExecutionLog } from "../watcher-logger.js";
import { applyStrictCorsHeaders } from "../security-http.js";

// Set to null to honor user execution mode (default HYBRID with user-provided Gemini API key).
const MARKET_WATCHER_DECISION_MODE_OVERRIDE: 'RULE_ONLY' | 'HYBRID' | 'AI_ONLY' | null = null;


/**
 * Self-contained Supabase client initialization.
 */
const getSupabase = () => {
  const url = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || "";
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
  const fallbackKey = process.env.NODE_ENV === 'production' ? '' : (process.env.VITE_SUPABASE_ANON_KEY || '');
  const key = serviceRoleKey || fallbackKey;
  
  if (!url || !key) {
    throw new Error('Supabase configuration missing (SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required)');
  }

  return createClient(url, key, {
    auth: {
      persistSession: false,
      autoRefreshToken: false
    }
  });
};

async function sendTelegramMessage(chatId: string | number, text: string): Promise<boolean> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) {
    console.warn("TELEGRAM_BOT_TOKEN is not defined in environment variables.");
    return false;
  }

  const url = `https://api.telegram.org/bot${token}/sendMessage`;
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        chat_id: chatId,
        text: text,
        parse_mode: "Markdown"
      })
    });

    if (!response.ok) {
      const errText = await response.text();
      console.warn(`Telegram sendMessage Markdown failed (${response.status}: ${redactSecretsInText(errText)}). Retrying with plaintext...`);
      const fallbackResponse = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, text: text })
      });
      if (!fallbackResponse.ok) {
        console.error(`Telegram sendMessage failed with status ${fallbackResponse.status}:`, redactSecretsInText(await fallbackResponse.text()));
        return false;
      }
      return true;
    }
    return true;
  } catch (err) {
    console.error("Error sending Telegram message:", sanitizeErrorMessage(err));
    return false;
  }
}

async function fetchWithRetry(url: string, options: RequestInit = {}, maxRetries = 3, baseDelayMs = 1000): Promise<Response> {
  let attempt = 0;
  while (attempt < maxRetries) {
    attempt++;
    try {
      const response = await fetch(url, options);
      if (response.ok) {
        return response;
      }
      if (response.status === 404 || response.status === 400) {
        // Do not retry client errors (like 404 Not Found)
        return response;
      }
      console.warn(`[Fetch Retry] Attempt ${attempt} returned status ${response.status}. Retrying in ${baseDelayMs * Math.pow(2, attempt - 1)}ms...`);
    } catch (err: any) {
      if (attempt >= maxRetries) {
        throw err;
      }
      console.warn(`[Fetch Retry] Attempt ${attempt} threw network error: ${sanitizeErrorMessage(err)}. Retrying in ${baseDelayMs * Math.pow(2, attempt - 1)}ms...`);
    }
    await new Promise(resolve => setTimeout(resolve, baseDelayMs * Math.pow(2, attempt - 1)));
  }
  throw new Error(`Fetch failed after ${maxRetries} attempts`);
}

async function validateSymbolWithTwelveData(symbol: string, apiKey: string): Promise<{ isValid: boolean; matchedSymbol?: string; instrumentType?: string }> {
  const res = await defaultMarketDataService.validateSymbol(symbol);
  if (res.isValid) {
    return { isValid: true, matchedSymbol: res.matchedSymbol, instrumentType: res.instrumentType };
  }
  return { isValid: true, matchedSymbol: symbol };
}

const DEFAULT_STRATEGY_TEXT = `# Gaks AI Default Strategy

## 1. Overview
This is the default, institutional-grade multi-timeframe strategy designed for capturing consistent intraday trends in liquid assets (Forex, major Indices, and BTC). It relies on price action structures, key liquidity zones, and volume confirmation to filter out noise.

## 2. Core Methodology & Rules
- **Timeframe Alignment**: Primary analysis on the 1-Hour (H1) chart for structural trend direction, refined on the 15-Minute (M15) chart for precise execution triggers.
- **Support & Resistance / Liquidity**: Identify major daily/weekly highs, lows, and key order blocks. Signals are only generated when price tests these key institutional zones.
- **Momentum & Volume Confirmation**: A trade entry requires a strong candlestick rejection pattern (pin bar, engulfing) accompanied by volume expansion or a clear breakout of local structure (Break of Structure - BOS).
- **Trend Following**: Always prioritize trading in the direction of the dominant H1 market trend. Counter-trend setups require exceptional rejection patterns at critical daily boundaries.

## 3. Risk & Money Management (Strict 1% Rule)
- **Risk Per Trade**: Maximum of 1.0% of total account capital per trade setup.
- **Risk-to-Reward Ratio (R:R)**: Minimum target of 1:2. Trailing stops may be employed to secure profits once the first target (1:1) is achieved.
- **Stop Loss Placement**: Always placed structurally beyond the swing high/low of the trigger candlestick or key institutional zone boundary.
- **Daily Drawdown Cap**: If a user experiences 3 consecutive losses in a 24-hour cycle, trading must halt for that day to preserve capital and prevent emotional over-trading.`;

function extractStrategyTextById(strategyTextRaw: string, strategyId?: string): string {
  if (!strategyTextRaw || !strategyTextRaw.trim()) return DEFAULT_STRATEGY_TEXT;
  const defaultTemplate = `• Entry conditions\n• Confirmation indicators\n• Exit & stop-loss logic\n• Risk management rules`;
  if (strategyTextRaw.trim() === defaultTemplate.trim()) return DEFAULT_STRATEGY_TEXT;

  try {
    const parsed = JSON.parse(strategyTextRaw);
    if (parsed && typeof parsed === 'object' && Array.isArray(parsed.strategies)) {
      const targetId = strategyId || parsed.activeId;
      const active = parsed.strategies.find((s: any) => {
        if (targetId === '00000000-0000-0000-0000-000000000000' || targetId === 'default') {
          return s.id === '00000000-0000-0000-0000-000000000000' || s.id === 'default' || s.isDefault;
        }
        if (targetId === '11111111-1111-1111-1111-111111111111' || targetId === '11111111-1111-1111-1111-111111111111') {
          return s.id === '11111111-1111-1111-1111-111111111111' || s.id === '11111111-1111-1111-1111-111111111111';
        }
        return s.id === targetId;
      }) || parsed.strategies[0];
      return active ? (active.text || DEFAULT_STRATEGY_TEXT) : DEFAULT_STRATEGY_TEXT;
    }
  } catch (e) {
    // Not JSON, return as-is
  }
  return strategyTextRaw;
}

export default async function handler(req: any, res: any, supabaseOverride?: any) {
  applyStrictCorsHeaders(req, res, "POST, OPTIONS");

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, error: 'Method Not Allowed' });
  }

  const supabase = supabaseOverride || getSupabase();

  // 1. Load Environment Variables
  const twelveDataKey = process.env.TWELVE_DATA_API_KEY;
  const telegramBotToken = process.env.TELEGRAM_BOT_TOKEN;

  // 2. Supabase Connection & Strict Auth
  let authenticatedUserId: string | null = null;
  try {
    const authHeader = req.headers?.authorization || req.headers?.Authorization || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.substring(7).trim() : authHeader.trim();

    if (token) {
      const { data: { user }, error: authError } = await supabase.auth.getUser(token);
      if (!authError && user) {
        authenticatedUserId = user.id;
      }
    }
  } catch (err: any) {
    console.error("Supabase connection/auth failed:", sanitizeErrorMessage(err));
  }

  if (!authenticatedUserId) {
    return res.status(401).json({
      success: false,
      error: "Authentication failed."
    });
  }

  const requestedUserId = typeof req.body?.userId === 'string' ? req.body.userId.trim() : '';
  const requestedWatcherId = typeof req.body?.watcherId === 'string' ? req.body.watcherId.trim() : '';

  try {
    // 3. Locate Target Watcher FIRST & Reject Stopped Watchers (Never Reactivate)
    // Owner identity must always come strictly from watcher.user_id, never caller/admin profile.
    let watcher: any = null;
    if (requestedWatcherId) {
      const { data: targeted, error: targetErr } = await supabase
        .from("watchers")
        .select("*")
        .eq("id", requestedWatcherId)
        .maybeSingle();

      if (targetErr) throw targetErr;
      if (!targeted) {
        return res.status(404).json({
          success: false,
          error: "Watcher not found."
        });
      }

      if (targeted.user_id !== authenticatedUserId) {
        const adminCheck = await verifyAdminAuth(req, supabase);
        if (!adminCheck.isAdmin) {
          return res.status(403).json({
            success: false,
            error: "Forbidden: Cannot scan another user's watcher."
          });
        }
      }

      if (requestedUserId && requestedUserId !== targeted.user_id) {
        return res.status(400).json({
          success: false,
          error: "User ID mismatch for target watcher."
        });
      }

      if (targeted.status !== 'active') {
        return res.status(409).json({
          success: false,
          code: 'WATCHER_STOPPED',
          status: targeted.status || 'stopped',
          error: `Watcher is ${targeted.status || 'stopped'} and cannot be scanned or reactivated by a manual scan.`
        });
      }

      watcher = targeted;
    } else {
      if (requestedUserId && requestedUserId !== authenticatedUserId) {
        const adminCheck = await verifyAdminAuth(req, supabase);
        if (!adminCheck.isAdmin) {
          return res.status(403).json({
            success: false,
            error: "Forbidden: Cannot trigger scan for another user."
          });
        }
      }

      const lookupUserId = requestedUserId || authenticatedUserId;
      let watcherQuery = supabase
        .from("watchers")
        .select("*")
        .eq("user_id", lookupUserId);

      if (req.body?.symbol || req.body?.selected_pair) {
        watcherQuery = watcherQuery.eq("selected_pair", req.body?.symbol || req.body?.selected_pair);
      }

      const { data: candidates, error: watcherError } = await watcherQuery;
      if (watcherError) throw watcherError;

      const list = candidates || [];
      if (list.length === 0) {
        throw new Error("No watcher found.");
      }

      const activeCandidate = list.find((w: any) => w.status === 'active');
      if (!activeCandidate) {
        const stoppedCandidate = list[0];
        return res.status(409).json({
          success: false,
          code: 'WATCHER_STOPPED',
          status: stoppedCandidate?.status || 'stopped',
          error: `Watcher is ${stoppedCandidate?.status || 'stopped'} and cannot be scanned or reactivated by a manual scan.`
        });
      }

      watcher = activeCandidate;
    }

    // Authoritative owner ID for every downstream account, preference, key, and log query.
    const userId: string = watcher.user_id;
    let resolvedAccountType = 'UNKNOWN';
    let resolvedAccountContext: Record<string, any> | null = null;
    const logManualBranch = async (
      branch: string,
      result: string,
      opts: {
        rejectionReason?: string | null;
        finalSignal?: string | null;
        decisionScore?: number | null;
        status?: 'success' | 'warning' | 'error';
      } = {}
    ) => {
      await recordWatcherExecutionLog(supabase, {
        watcherId: watcher.id,
        userId,
        accountType: resolvedAccountType,
        symbol: watcher.selected_pair || 'UNKNOWN',
        timeframe: watcher.selected_timeframe || 'H1',
        executionSource: 'manual',
        branch,
        result,
        rejectionReason: opts.rejectionReason ?? null,
        finalSignal: opts.finalSignal ?? result,
        decisionScore: opts.decisionScore ?? null,
        status: opts.status,
        accountContext: resolvedAccountContext
      });
    };

    // =====================================================================
    // STATE 2 — ACTIVE TRADE MONITORING (Parity with Cron Engine)
    // =====================================================================
    const tradeStatus = (watcher.trade_status || 'WAITING').toUpperCase().trim();
    if (tradeStatus === 'ACTIVE') {
      const activeValidation = validateActiveTradeState(watcher);
      if (!activeValidation.valid) {
        console.warn(`[Manual Scan] Invalid ACTIVE trade state detected for watcher ${watcher.id}: ${activeValidation.reason}. Healing to WAITING.`);
        await supabase.from("watchers").update({
          trade_status: 'WAITING',
          active_trade_id: null,
          direction: null,
          entry_price: null,
          stop_loss: null,
          take_profit: null,
          signal_message_id: null,
          opened_at: null,
          closed_at: null,
          cooldown_until: null,
          last_scan_at: new Date().toISOString(),
          updated_at: new Date().toISOString()
        }).eq("id", watcher.id).eq("status", "active");

        await logManualBranch('ACTIVE', 'HEALED_TO_WAITING', {
          rejectionReason: activeValidation.reason,
          finalSignal: 'WAIT',
          status: 'warning'
        });

        return res.status(200).json({
          success: true,
          data: {
            watcher_id: watcher.id,
            user_id: userId,
            pair: watcher.selected_pair,
            signal: 'WAIT',
            status: 'WAITING',
            healed: true,
            reasoning: [`Invalid active trade state healed to WAITING: ${activeValidation.reason}`]
          }
        });
      }

      // Fetch latest market price for active position
      const symbol = watcher.selected_pair;
      let currentPrice: number | null = null;
      try {
        currentPrice = await defaultMarketDataService.fetchCurrentPrice(symbol);
      } catch (err: any) {
        console.warn(`[Manual Scan] Could not fetch real-time price from Provider:`, err.message);
      }

      if (currentPrice === null || isNaN(currentPrice)) {
        return res.status(200).json({
          success: true,
          data: {
            watcher_id: watcher.id,
            pair: symbol,
            signal: 'WAIT',
            status: 'ACTIVE',
            subStatus: 'HOLDING',
            message: 'Active trade open. Market price temporarily unavailable.',
            active_trade: {
              trade_id: watcher.active_trade_id,
              direction: watcher.direction,
              entry_price: watcher.entry_price,
              stop_loss: watcher.stop_loss,
              take_profit: watcher.take_profit,
              opened_at: watcher.opened_at
            }
          }
        });
      }

      const entryPrice = parseFloat(String(watcher.entry_price));
      const stopLoss = parseFloat(String(watcher.stop_loss));
      const takeProfit = parseFloat(String(watcher.take_profit));
      const dir = (watcher.direction || '').toUpperCase().trim();

      let activeTradeCandles: Candle[] = [];
      if (watcher.opened_at) {
        try {
          const monitoringPlan = resolveActiveTradeMonitoringPlan(watcher.opened_at);
          const historyRes = await defaultMarketDataService.getMarketData({
            symbol,
            timeframe: monitoringPlan.timeframe,
            requiredCount: monitoringPlan.requiredCount,
            watcherId: watcher.id,
            userId,
            purpose: 'Manual Scan Active Trade Exit Verification'
          });
          if (historyRes.isValid && Array.isArray(historyRes.candles)) {
            activeTradeCandles = historyRes.candles;
          }
        } catch (histErr: any) {
          console.warn(`[Manual Scan] Could not load intrabar candles for exit check, falling back to spot:`, sanitizeErrorMessage(histErr));
        }
      }

      const exitEval = evaluateActiveTradeExitWithHistory({
        direction: dir,
        entryPrice,
        stopLoss,
        takeProfit,
        openedAt: watcher.opened_at,
        currentPrice,
        candles: activeTradeCandles
      });
      const resolvedExitPrice = exitEval.exitPrice;
      const telemetry = buildActiveTradeTelemetry(watcher, currentPrice, { exitStatus: exitEval.exitStatus });

      // 1. Stop Loss Hit FIRST (SL_HIT - conservative STOP_LOSS_FIRST tie-breaking)
      if (exitEval.exitStatus === 'SL_HIT') {
        let latestEval: any = null;
        try {
          const { data } = await supabase
            .from('watcher_evaluations')
            .select('*')
            .eq('watcher_id', watcher.id)
            .order('created_at', { ascending: false })
            .limit(1)
            .maybeSingle();
          latestEval = data;
        } catch (e) {}

        const activeTradeId = watcher.active_trade_id || watcher.last_signal_data?.trade_id || null;

        // Perform AI Loss Post-Mortem Diagnosis
        let lossPostMortem: LossPostMortem | null = null;
        try {
          lossPostMortem = diagnoseLossOutcome({
            pair: symbol,
            timeframe: watcher.selected_timeframe || 'H1',
            direction: dir,
            entryPrice: entryPrice,
            stopLoss: stopLoss,
            takeProfit: takeProfit,
            exitPrice: resolvedExitPrice,
            openedAt: watcher.opened_at,
            closedAt: new Date().toISOString(),
            matchedRules: latestEval?.matched_rules || [],
            failedRules: latestEval?.failed_rules || []
          });
        } catch (pmErr) {
          console.warn("[Post-Mortem Engine] Failed to diagnose loss in scan.ts:", pmErr);
        }

        const decisionSnapshotWithPM = {
          ...(latestEval?.decision_snapshot || {}),
          ...(lossPostMortem ? { loss_post_mortem: lossPostMortem } : {})
        };

        const triggerContext = exitEval.triggerCandleTimestamp ? ` (${exitEval.triggeredBy} @ ${exitEval.triggerCandleTimestamp})` : '';
        const notesWithPM = lossPostMortem
          ? `Trade closed via SL${triggerContext}. Exit: ${resolvedExitPrice}. AI Post-Mortem: ${lossPostMortem.rootCauseTitle} - ${lossPostMortem.preventiveAdjustment}`
          : `Trade closed via SL${triggerContext}. Exit Price: ${resolvedExitPrice}`;

        const slComputedPnl = computeTradeRealizedNetPnl({
          pair: symbol,
          direction: dir,
          entryPrice,
          exitPrice: resolvedExitPrice,
          stopLoss,
          outcome: 'LOSS',
          lotSize: watcher.lot_size,
          contractSize: watcher.contract_size,
          riskAmount: watcher.expected_loss ?? watcher.risk_amount,
          commission: watcher.commission,
          swap: watcher.swap,
          realizedR: -1.0,
          lastSignalData: watcher.last_signal_data
        });

        await recordCompletedTrade(supabase, {
          user_id: userId,
          watcher_id: watcher.id,
          trade_id: activeTradeId,
          evaluation_id: latestEval?.id || null,
          pair: symbol,
          timeframe: watcher.selected_timeframe || 'H1',
          strategy_mode: latestEval?.strategy_mode || 'HYBRID',
          entry_price: entryPrice,
          stop_loss: stopLoss,
          take_profit: takeProfit,
          exit_price: resolvedExitPrice,
          direction: dir,
          outcome: 'LOSS',
          opened_at: watcher.opened_at || new Date(Date.now() - 30 * 60 * 1000).toISOString(),
          closed_at: new Date().toISOString(),
          decision_score: latestEval?.decision_score || null,
          matched_weight: latestEval?.matched_weight || null,
          possible_weight: latestEval?.possible_weight || null,
          matched_rules: latestEval?.matched_rules || [],
          failed_rules: latestEval?.failed_rules || [],
          gemini_used: latestEval?.gemini_used || false,
          notes: notesWithPM,
          decision_snapshot: decisionSnapshotWithPM,
          gross_pnl: slComputedPnl.grossPnl,
          net_pnl: slComputedPnl.netPnl,
          commission: watcher.commission ?? 0,
          swap: watcher.swap ?? 0,
          fees: 0,
          realized_r: -1.0
        });

        // Send Telegram alert with trade outcome and real-time win rate
        try {
          const { data: conn } = await supabase
            .from("telegram_connections")
            .select("telegram_chat_id, connected")
            .eq("user_id", userId)
            .maybeSingle();

          if (conn?.connected && conn?.telegram_chat_id) {
            const stats = await getUserWinRateStats(supabase, userId, symbol);
            const pipsDistance = Math.abs(calculatePipsDistance(symbol, entryPrice || resolvedExitPrice, resolvedExitPrice));

            const slMsg = buildTelegramTradeOutcomeMessage({
              pair: symbol,
              direction: dir as 'BUY' | 'SELL',
              entryPrice: entryPrice || 0,
              exitPrice: resolvedExitPrice,
              stopLoss,
              takeProfit,
              outcome: 'LOSS',
              pips: pipsDistance,
              realizedR: -1.0,
              totalTrades: stats.totalTrades,
              wins: stats.wins,
              losses: stats.losses,
              winRate: stats.winRate,
              pairTotalTrades: stats.pairTotalTrades,
              pairWins: stats.pairWins,
              pairWinRate: stats.pairWinRate,
              lossPostMortem
            });
            await sendTelegramMessage(conn.telegram_chat_id, slMsg);
          }
        } catch (tgErr) {
          console.error("Failed to send SL Telegram outcome message:", tgErr);
        }

        const cooldownUntilIso = new Date(Date.now() + 4 * 60 * 60 * 1000).toISOString();
        console.log(`[LOSS COOLDOWN] Watcher ${watcher.id} entered 4-hour cooldown after STOP_LOSS.`);
        await supabase.from("watchers").update({
          trade_status: 'COOLDOWN',
          active_trade_id: null,
          zone_data: null,
          zone_status: 'NO_ZONE',
          zone_high: null,
          zone_low: null,
          closed_at: new Date().toISOString(),
          cooldown_until: cooldownUntilIso,
          last_scan_at: new Date().toISOString(),
          updated_at: new Date().toISOString()
        }).eq("id", watcher.id).eq("status", "active");

        try {
          const slAcctConfig = await resolveAuthoritativeAccountConfig({ userId, supabase });
          if (slAcctConfig.valid) {
            await handleDailyLossPostEventCheck({
              supabase,
              userId,
              accountConfig: slAcctConfig,
              sendTelegramFn: sendTelegramMessage
            });
            if (slAcctConfig.accountType === 'prop') {
              await recordPropFirmTradeClosure({
                supabase,
                userId,
                watcherId: watcher.id,
                pair: symbol,
                strategyKey: watcher.strategy_id || latestEval?.strategy_mode || null,
                tradeId: activeTradeId,
                outcome: 'LOSS',
                netPnl: slComputedPnl.netPnl,
                rawAccountType: 'prop',
                closedAt: new Date().toISOString(),
                propFirmSettings: slAcctConfig.propFirmSettings
              });
            }
          }
        } catch (dlPostErr) {
          console.warn("[Manual Scan] Post-SL daily loss check error:", sanitizeErrorMessage(dlPostErr));
        }

        await logManualBranch('ACTIVE_SL_HIT', 'SL_HIT', {
          finalSignal: 'NO_TRADE',
          status: 'warning'
        });

        return res.status(200).json({
          success: true,
          data: {
            watcher_id: watcher.id,
            user_id: userId,
            pair: symbol,
            signal: 'NO_TRADE',
            status: 'COOLDOWN',
            resolution: 'SL_HIT',
            outcome: 'LOSS',
            realizedR: -1.0,
            netPnl: slComputedPnl.netPnl,
            exitPrice: resolvedExitPrice,
            telemetry,
            message: `Stop loss hit. Trade closed at ${resolvedExitPrice} (-1.0R)`
          }
        });
      }

      // 2. Target Reached (TP_HIT)
      if (exitEval.exitStatus === 'TP_HIT') {
        let latestEval: any = null;
        try {
          const { data } = await supabase
            .from('watcher_evaluations')
            .select('*')
            .eq('watcher_id', watcher.id)
            .order('created_at', { ascending: false })
            .limit(1)
            .maybeSingle();
          latestEval = data;
        } catch (e) {}

        const activeTradeId = watcher.active_trade_id || watcher.last_signal_data?.trade_id || null;

        const tpComputedPnl = computeTradeRealizedNetPnl({
          pair: symbol,
          direction: dir,
          entryPrice,
          exitPrice: resolvedExitPrice,
          stopLoss,
          outcome: 'WIN',
          lotSize: watcher.lot_size,
          contractSize: watcher.contract_size,
          riskAmount: watcher.expected_loss ?? watcher.risk_amount,
          commission: watcher.commission,
          swap: watcher.swap,
          realizedR: exitEval.realizedR > 0 ? exitEval.realizedR : null,
          lastSignalData: watcher.last_signal_data
        });

        await recordCompletedTrade(supabase, {
          user_id: userId,
          watcher_id: watcher.id,
          trade_id: activeTradeId,
          evaluation_id: latestEval?.id || null,
          pair: symbol,
          timeframe: watcher.selected_timeframe || 'H1',
          strategy_mode: latestEval?.strategy_mode || 'HYBRID',
          entry_price: entryPrice,
          stop_loss: stopLoss,
          take_profit: takeProfit,
          exit_price: resolvedExitPrice,
          direction: dir,
          outcome: 'WIN',
          opened_at: watcher.opened_at || new Date(Date.now() - 30 * 60 * 1000).toISOString(),
          closed_at: new Date().toISOString(),
          decision_score: latestEval?.decision_score || null,
          matched_weight: latestEval?.matched_weight || null,
          possible_weight: latestEval?.possible_weight || null,
          matched_rules: latestEval?.matched_rules || [],
          failed_rules: latestEval?.failed_rules || [],
          gemini_used: latestEval?.gemini_used || false,
          notes: `Trade closed via TP${exitEval.triggerCandleTimestamp ? ` (${exitEval.triggeredBy} @ ${exitEval.triggerCandleTimestamp})` : ''}. Exit Price: ${resolvedExitPrice}`,
          decision_snapshot: latestEval?.decision_snapshot || null,
          gross_pnl: tpComputedPnl.grossPnl,
          net_pnl: tpComputedPnl.netPnl,
          commission: watcher.commission ?? 0,
          swap: watcher.swap ?? 0,
          fees: 0,
          realized_r: tpComputedPnl.realizedR ?? (exitEval.realizedR > 0 ? exitEval.realizedR : 2.0)
        });

        // Send Telegram alert with trade outcome and real-time win rate
        try {
          const { data: conn } = await supabase
            .from("telegram_connections")
            .select("telegram_chat_id, connected")
            .eq("user_id", userId)
            .maybeSingle();

          if (conn?.connected && conn?.telegram_chat_id) {
            const stats = await getUserWinRateStats(supabase, userId, symbol);
            const pipsDistance = Math.abs(calculatePipsDistance(symbol, entryPrice || resolvedExitPrice, resolvedExitPrice));
            const realizedR = exitEval.realizedR > 0 ? exitEval.realizedR : 2.0;

            const tpMsg = buildTelegramTradeOutcomeMessage({
              pair: symbol,
              direction: dir as 'BUY' | 'SELL',
              entryPrice: entryPrice || 0,
              exitPrice: resolvedExitPrice,
              stopLoss,
              takeProfit,
              outcome: 'WIN',
              pips: pipsDistance,
              realizedR,
              totalTrades: stats.totalTrades,
              wins: stats.wins,
              losses: stats.losses,
              winRate: stats.winRate,
              pairTotalTrades: stats.pairTotalTrades,
              pairWins: stats.pairWins,
              pairWinRate: stats.pairWinRate
            });
            await sendTelegramMessage(conn.telegram_chat_id, tpMsg);
          }
        } catch (tgErr) {
          console.error("Failed to send TP Telegram outcome message:", tgErr);
        }

        const cooldownUntilIso = new Date(Date.now() + 5 * 60 * 1000).toISOString();
        await supabase.from("watchers").update({
          trade_status: 'COOLDOWN',
          active_trade_id: null,
          zone_data: null,
          zone_status: 'NO_ZONE',
          zone_high: null,
          zone_low: null,
          closed_at: new Date().toISOString(),
          cooldown_until: cooldownUntilIso,
          last_scan_at: new Date().toISOString(),
          updated_at: new Date().toISOString()
        }).eq("id", watcher.id).eq("status", "active");

        try {
          const tpAcctConfig = await resolveAuthoritativeAccountConfig({ userId, supabase });
          if (tpAcctConfig.valid) {
            await handleDailyLossPostEventCheck({
              supabase,
              userId,
              accountConfig: tpAcctConfig,
              sendTelegramFn: sendTelegramMessage
            });
            if (tpAcctConfig.accountType === 'prop') {
              await recordPropFirmTradeClosure({
                supabase,
                userId,
                watcherId: watcher.id,
                pair: symbol,
                strategyKey: watcher.strategy_id || latestEval?.strategy_mode || null,
                tradeId: activeTradeId,
                outcome: 'WIN',
                netPnl: tpComputedPnl.netPnl,
                rawAccountType: 'prop',
                closedAt: new Date().toISOString(),
                propFirmSettings: tpAcctConfig.propFirmSettings
              });
            }
          }
        } catch (tpPostErr) {
          console.warn("[Manual Scan] Post-TP risk check error:", sanitizeErrorMessage(tpPostErr));
        }

        await logManualBranch('ACTIVE_TP_HIT', 'TP_HIT', {
          finalSignal: 'NO_TRADE',
          status: 'success'
        });

        return res.status(200).json({
          success: true,
          data: {
            watcher_id: watcher.id,
            user_id: userId,
            pair: symbol,
            signal: 'NO_TRADE',
            status: 'COOLDOWN',
            resolution: 'TP_HIT',
            outcome: 'WIN',
            realizedR: exitEval.realizedR,
            exitPrice: resolvedExitPrice,
            telemetry,
            message: `Target reached! Trade closed at ${resolvedExitPrice} (+${exitEval.realizedR}R)`
          }
        });
      }

      // 3. Trade is currently HOLDING — run live Daily Loss Protection monitor with current floating P&L
      let holdingDailyLossOutcome: any = null;
      try {
        const holdAcctConfig = await resolveAuthoritativeAccountConfig({ userId, supabase });
        if (holdAcctConfig.valid) {
          holdingDailyLossOutcome = await handleDailyLossPostEventCheck({
            supabase,
            userId,
            accountConfig: holdAcctConfig,
            currentMarketPriceBySymbol: { [symbol]: currentPrice },
            sendTelegramFn: sendTelegramMessage
          });
          if (holdAcctConfig.accountType === 'prop') {
            await syncPropFirmStateForActiveWatcher({
              supabase,
              userId,
              rawAccountType: 'prop',
              symbol,
              currentMarketPrice: currentPrice
            });
          }
        }
      } catch (holdDlErr) {
        console.warn("[Manual Scan] Holding daily loss check error:", sanitizeErrorMessage(holdDlErr));
      }

      await logManualBranch('ACTIVE_HOLDING', holdingDailyLossOutcome?.locked ? 'DAILY_LOSS_LOCKED' : 'HOLDING', {
        finalSignal: 'WAIT',
        status: holdingDailyLossOutcome?.locked ? 'warning' : 'success'
      });

      return res.status(200).json({
        success: true,
        data: {
          watcher_id: watcher.id,
          user_id: userId,
          pair: symbol,
          signal: 'WAIT',
          status: holdingDailyLossOutcome?.locked ? 'DAILY_LOSS_LOCKED' : 'ACTIVE',
          subStatus: 'HOLDING',
          telemetry,
          dailyLossLocked: Boolean(holdingDailyLossOutcome?.locked),
          message: `Active trade holding: ${telemetry ? `${telemetry.unrealizedPnlR >= 0 ? '+' : ''}${telemetry.unrealizedPnlR}R (${telemetry.pipsInProfit >= 0 ? '+' : ''}${telemetry.pipsInProfit} pips)` : 'Monitoring price'}`
        }
      });
    }

    // Cooldown Expiry Auto-Reset
    if (tradeStatus === 'COOLDOWN') {
      const cooldownUntil = watcher.cooldown_until ? new Date(watcher.cooldown_until).getTime() : 0;
      if (Date.now() >= cooldownUntil) {
        await supabase.from("watchers").update({
          trade_status: 'WAITING',
          cooldown_until: null,
          updated_at: new Date().toISOString()
        }).eq("id", watcher.id).eq("status", "active");
        watcher.trade_status = 'WAITING';
      } else {
        const remainingSec = Math.max(0, Math.round((cooldownUntil - Date.now()) / 1000));
        await logManualBranch('COOLDOWN', 'COOLDOWN', {
          rejectionReason: `Cooldown active (${remainingSec}s remaining)`,
          finalSignal: 'WAIT',
          status: 'info' as any
        });
        return res.status(200).json({
          success: true,
          data: {
            watcher_id: watcher.id,
            user_id: userId,
            pair: watcher.selected_pair,
            signal: 'WAIT',
            status: 'COOLDOWN',
            remainingSeconds: remainingSec,
            reasoning: [`Watcher is in cooldown for ${remainingSec} more seconds.`]
          }
        });
      }
    }
    
    // 4. Strategy Loaded & Authoritative Account Config Resolved
    const { data: prefsRecord, error: prefsError } = await supabase
      .from("trading_preferences")
      .select("*")
      .eq("user_id", userId)
      .maybeSingle();

    const accountConfig = await resolveAuthoritativeAccountConfig({
      userId,
      prefsRecord: prefsError ? undefined : (prefsRecord ?? null),
      prefsFetchError: prefsError ? prefsError.message : null,
      supabase
    });

    resolvedAccountType = accountConfig.accountType === 'prop' ? 'PROP_FIRM' : 'PERSONAL';
    resolvedAccountContext = {
      accountType: accountConfig.accountType,
      accountTypeLabel: accountConfig.accountTypeLabel,
      firmName: accountConfig.firmName,
      accountPhase: accountConfig.accountPhase,
      accountSize: accountConfig.accountSize,
      riskPercentage: accountConfig.riskPercentage,
      riskBudgetDollar: accountConfig.riskBudgetDollar,
      configSource: accountConfig.configSource
    };

    if (!accountConfig.valid) {
      console.warn(`[Manual Scan] Account config invalid for watcher ${watcher.id} (${accountConfig.errorCode}): ${accountConfig.errorMessage}`);
      await logManualBranch('INVALID_ACCOUNT_CONFIG', 'NO_TRADE', {
        rejectionReason: `${accountConfig.errorCode}: ${accountConfig.errorMessage}`,
        finalSignal: 'NO_TRADE',
        status: 'error'
      });
      return res.status(400).json({
        success: false,
        status: 'INVALID_ACCOUNT_CONFIG',
        errorCode: accountConfig.errorCode,
        error: accountConfig.errorMessage
      });
    }

    if (watcher.account_size !== accountConfig.accountSize || watcher.risk_percentage !== accountConfig.riskPercentage) {
      try {
        await supabase
          .from("watchers")
          .update({
            account_size: accountConfig.accountSize,
            risk_percentage: accountConfig.riskPercentage,
            updated_at: new Date().toISOString()
          })
          .eq("id", watcher.id)
          .eq("status", "active");
        watcher.account_size = accountConfig.accountSize;
        watcher.risk_percentage = accountConfig.riskPercentage;
      } catch (syncAcctErr) {
        console.warn(`[Manual Scan] Non-fatal watcher telemetry sync failure for ${watcher.id}:`, syncAcctErr);
      }
    }

    const strategyText = extractStrategyTextById(prefsRecord?.strategy_text || '', watcher.strategy_id);

    const accountSize = accountConfig.accountSize;
    const riskPercentage = accountConfig.riskPercentage;
    const riskRewardStr = accountConfig.riskRewardStr;
    const maxDailyRiskStr = accountConfig.maxDailyRiskStr;
    const positionMode = accountConfig.positionMode;
    const preferredLotSize = accountConfig.preferredLotSize;

    // 4b. Pre-scan Daily Loss Lockout Gate (fail closed across all account modes)
    const preScanDailyLoss = await evaluateAndEnforceDailyLossGate({
      supabase,
      userId,
      accountConfig,
      proposedTradeRisk: 0,
      reserveSlot: false,
      sendTelegramFn: sendTelegramMessage
    });

    if (!preScanDailyLoss.allowed) {
      console.warn(`[DAILY LOSS LOCKOUT] Manual Scan halted for watcher ${watcher.id} (${watcher.selected_pair}): ${preScanDailyLoss.reason}`);
      await logManualBranch('DAILY_LOSS_LOCKOUT', 'DAILY_LOSS_LOCKED', {
        rejectionReason: `${preScanDailyLoss.reasonCode}: ${preScanDailyLoss.reason}`,
        finalSignal: 'NO_TRADE',
        status: 'warning'
      });
      return res.json({
        success: true,
        data: {
          watcher_id: watcher.id,
          user_id: userId,
          account_type: resolvedAccountType,
          pair: watcher.selected_pair,
          signal: 'NO_TRADE',
          confidence: 0,
          status: preScanDailyLoss.locked ? 'DAILY_LOSS_LOCKED' : preScanDailyLoss.reasonCode,
          reasonCode: preScanDailyLoss.reasonCode,
          dailyLossLocked: preScanDailyLoss.locked,
          dailyLossSnapshot: preScanDailyLoss.snapshot || null,
          reasoning: [preScanDailyLoss.reason]
        }
      });
    }

    if (accountConfig.accountType === 'prop') {
      const preScanPropRisk = await authorizePropFirmTradeRisk({
        supabase,
        userId,
        rawAccountType: prefsRecord?.account_type || 'prop',
        watcherId: watcher.id,
        symbol: watcher.selected_pair,
        strategyKey: watcher.strategy_id || null,
        proposedTradeRisk: 0,
        reserveSlot: false,
        propFirmSettings: accountConfig.propFirmSettings,
        marketQuality: { hasFreshValidSetup: false }
      });

      if (!preScanPropRisk.allowed) {
        console.warn(`[PROP FIRM RISK BLOCK] Manual Scan halted for watcher ${watcher.id} (${watcher.selected_pair}): ${preScanPropRisk.reason}`);
        await logManualBranch('PROP_FIRM_RISK_LOCKOUT', preScanPropRisk.reasonCode, {
          rejectionReason: `${preScanPropRisk.reasonCode}: ${preScanPropRisk.reason}`,
          finalSignal: 'NO_TRADE',
          status: 'warning'
        });
        return res.json({
          success: true,
          data: {
            watcher_id: watcher.id,
            user_id: userId,
            account_type: resolvedAccountType,
            pair: watcher.selected_pair,
            signal: 'NO_TRADE',
            confidence: 0,
            status: preScanPropRisk.riskMode === 'PAUSED' ? 'PAUSED' : preScanPropRisk.reasonCode,
            reasonCode: preScanPropRisk.reasonCode,
            propFirmRiskSnapshot: preScanPropRisk.snapshot || null,
            reasoning: [preScanPropRisk.reason]
          }
        });
      }
    }

    // 5. Compiled Strategy Loaded
    const compiledStrategy = compileStrategy(strategyText);

    // Pre-calculate if strategy requires a structural zone setup
    const rules = compiledStrategy?.compiled_rules;
    const mandatoryIds = compiledStrategy?.canonical_rule_set?.mandatory_rule_ids || [];
    const requiresZoneSetup = Boolean(
      (rules?.order_block && mandatoryIds.includes('order_block')) ||
      (rules?.supply_demand && mandatoryIds.includes('supply_demand')) ||
      (rules?.unmitigated_zone && mandatoryIds.includes('unmitigated_zone')) ||
      (rules?.fair_value_gap && mandatoryIds.includes('fair_value_gap')) ||
      (rules?.support && mandatoryIds.includes('support')) ||
      (rules?.resistance && mandatoryIds.includes('resistance')) ||
      (rules?.support_rejection && mandatoryIds.includes('support_rejection')) ||
      (rules?.resistance_rejection && mandatoryIds.includes('resistance_rejection')) ||
      (rules?.liquidity_sweep && mandatoryIds.includes('liquidity_sweep'))
    );

    // 6. Candle Data Downloaded
    const symbol = watcher.selected_pair;
    const mappedSymbol = symbol; // Simplified for logging
    const selectedTimeframe = watcher.selected_timeframe || 'H1';
    const interval = '1h'; // Simplified

    const requiredCount = getRequiredCandleCountForTimeframe(selectedTimeframe);
    const reqArgs = {
      symbol: mappedSymbol,
      timeframe: selectedTimeframe,
      requiredCount,
      watcherId: watcher.id,
      userId: userId,
      purpose: 'Manual Watcher Scan'
    };
    const tsResult = await defaultMarketDataService.getMarketData(reqArgs);
    const candleData = tsResult.candles || [];

    if (!tsResult.isValid || candleData.length < 2) {
      const isWeekendClosed = Boolean(tsResult.reason?.includes('MARKET_CLOSED_WEEKEND'));
      const isQuota = tsResult.errorType === 'QUOTA_EXHAUSTED' || tsResult.reason === 'MARKET_DATA_PROVIDER_QUOTA_EXHAUSTED' || tsResult.reason?.includes('429');
      const failReason = isWeekendClosed
        ? `Market is closed for the weekend (${tsResult.reason}). Candle downloading is paused until markets reopen. Crypto pairs (BTCUSD, ETHUSD, SOLUSD) trade 24/7.`
        : (isQuota ? 'MARKET_DATA_PROVIDER_QUOTA_EXHAUSTED' : (tsResult.reason || 'Insufficient market candle data.'));
      
      console.warn(`[MANUAL SCAN MARKET DATA] Watcher ${watcher.id} (${symbol}): ${failReason}`);
      await logManualBranch('MARKET_DATA_UNAVAILABLE', isWeekendClosed ? 'MARKET_CLOSED_WEEKEND' : 'NO_TRADE', {
        rejectionReason: failReason,
        finalSignal: 'NO_TRADE',
        status: 'warning'
      });
      return res.json({
        success: true,
        data: {
          watcher_id: watcher.id,
          user_id: userId,
          account_type: resolvedAccountType,
          pair: symbol,
          signal: 'NO_TRADE',
          confidence: 0,
          reasoning: [`Market Data Check: ${failReason}`],
          reasonCode: isWeekendClosed ? 'MARKET_CLOSED_WEEKEND' : (isQuota ? 'MARKET_DATA_PROVIDER_QUOTA_EXHAUSTED' : 'MARKET_DATA_UNAVAILABLE'),
          marketClosedWeekend: isWeekendClosed,
          marketDataUnavailable: true,
          creditsUsed: tsResult.creditsUsed ?? null,
          creditsRemaining: tsResult.creditsRemaining ?? null
        }
      });
    }

    // Fix 1: Validate Market Data Temporal Integrity
    const integrity = validateMarketDataIntegrity(symbol, candleData);
    if (!integrity.valid) {
      console.log(`[Market Data Integrity] Watcher ${watcher.id} (${symbol}) failed integrity check: ${integrity.reason}`);
      await logManualBranch('MARKET_DATA_INTEGRITY', 'NO_TRADE', {
        rejectionReason: integrity.reason,
        finalSignal: 'NO_TRADE',
        status: 'warning'
      });
      return res.json({
        success: true,
        data: {
          watcher_id: watcher.id,
          user_id: userId,
          account_type: resolvedAccountType,
          pair: symbol,
          signal: 'NO_TRADE',
          confidence: 0,
          reasoning: [`Market Data Integrity Check Failed: ${integrity.reason}`],
          integrity
        }
      });
    }

    const scanStart = Date.now();

    // 7. Extract Market Structure & Compile Strategy
    const zoneBoundaryMode = parseZoneBoundaryModeFromPrefs(prefsRecord);
    const closedCandles = candleData.length > 2 ? candleData.slice(0, -1) : candleData;
    const marketStructure = extractMarketStructure(
      closedCandles,
      compiledStrategy.blueprint || compiledStrategy.detector_validation?.supported_detectors,
      { zoneBoundaryMode, pair: symbol, timeframe: selectedTimeframe, hasFormingCandle: false }
    );
    marketStructure.pair = symbol;
    marketStructure.timeframe = selectedTimeframe;
    marketStructure.zoneBoundaryMode = zoneBoundaryMode;

    // Enforce Higher Timeframe (HTF: 4H / 1D) Trend Alignment (User Default Requirement)
    const htfPreference = compiledStrategy.compiled_rules?.preferred_htf || 'H4';
    const htfTrendResult = await resolveHigherTimeframeTrend(
      symbol,
      candleData,
      selectedTimeframe,
      { preferredHtf: htfPreference }
    );

    marketStructure.htfTrend = htfTrendResult.trend;
    marketStructure.htfTimeframe = htfTrendResult.timeframe;
    marketStructure.htfReason = htfTrendResult.reason;
    marketStructure.htfAllowedDirection = htfTrendResult.allowedDirection;
    marketStructure.htfBiasAligned = htfTrendResult.trend !== 'SIDEWAYS' && marketStructure.trend === htfTrendResult.trend;
    marketStructure.htfCandles = htfTrendResult.htfCandles;
    marketStructure.htfMarketStructure = htfTrendResult.htfMarketStructure;

    console.log(`[HTF TREND] Manual Scan - Watcher ID: ${watcher.id} (${symbol}): ${htfTrendResult.timeframe} Trend is ${htfTrendResult.trend} (${htfTrendResult.reason}). Enforcing trend-following zone markout.`);

    // User Rule: If trend is sideways or is not clear, allow structural zone discovery while maintaining cautious execution.
    if (htfTrendResult.trend === 'SIDEWAYS' || htfTrendResult.allowedDirection === 'NONE') {
      console.log(`[HTF SIDEWAYS NOTICE] Manual Scan - Watcher ID: ${watcher.id} (${symbol}): ${htfTrendResult.timeframe} Trend is SIDEWAYS / unclear (${htfTrendResult.reason}). Proceeding with structural zone discovery.`);
    }
    const strategyCompilationConfidenceRecord = normalizeConfidence(
      compiledStrategy.overall_confidence ?? compiledStrategy.confidence,
      'strategy_compilation',
      'Strategy Compiler'
    );
    const strategyCompilationConfidence = strategyCompilationConfidenceRecord.normalized;

    // =========================================================================
    // STATEFUL ZONE MARKOUT & TAP CONFIRMATION LIFECYCLE
    // =========================================================================
    const latestCandle = candleData[candleData.length - 1];
    const latestClosedCandle = candleData[candleData.length - 2] || latestCandle;
    const activeCurrentPrice = latestCandle?.close || 0;

    const persistedZonesRead = await fetchPersistedWatcherZones(supabase, watcher.id, { includeTerminal: true, limit: 200 });
    const persistedByKey = new Map<string, MarketZoneRow>();
    if (persistedZonesRead.ok) {
      for (const row of persistedZonesRead.zones) {
        if (row.zone_key) persistedByKey.set(row.zone_key, row);
      }
    } else if (persistedZonesRead.tableMissing) {
      console.warn(`[MARKET_ZONES NOTICE] Manual Scan - Watcher ID: ${watcher.id}: Table public.market_zones not yet migrated; using watchers.zone_data for backward compatibility.`);
    } else {
      console.error(`[MARKET_ZONES READ ERROR] Manual Scan - Watcher ID: ${watcher.id}: ${persistedZonesRead.error}`);
    }

    const marketZonesTableAvailable = persistedZonesRead.ok;
    const persistZoneSafely = async (zoneToPersist: MarkedZone, reason?: string | null) => {
      if (!marketZonesTableAvailable) return;
      const res = await persistMarketZone(supabase, zoneToPersist, {
        watcherId: watcher.id,
        userId,
        symbol,
        timeframe: selectedTimeframe,
        htfTrend: htfTrendResult.trend,
        candleTime: normalizeCandleTimestamp(latestClosedCandle?.timestamp),
        priceAtTransition: Number(latestClosedCandle?.close) || activeCurrentPrice || null,
        reason: reason || null
      });
      if (!res.ok) {
        console.error(`[MARKET_ZONES WRITE ERROR] Manual Scan - Watcher ID: ${watcher.id} (${symbol}): ${res.error}`);
      } else if (res.zone?.zone_key) {
        persistedByKey.set(res.zone.zone_key, res.zone);
      }
    };

    const closeZoneExecutionWindow = async (zoneToClose: MarkedZone, reason: string) => {
      const expiredZone = expireZoneOnClosedEntryWindow(
        zoneToClose,
        reason,
        normalizeCandleTimestamp(latestClosedCandle?.timestamp) || new Date().toISOString()
      );
      currentZone = expiredZone;
      await persistZoneSafely(expiredZone, reason);
      const { error: expErr } = await supabase.from("watchers").update({
        zone_data: expiredZone,
        zone_status: 'EXPIRED',
        zone_high: null,
        zone_low: null,
        zone_type: null,
        zone_invalidation_level: null,
        zone_tapped_at: null,
        updated_at: new Date().toISOString()
      }).eq("id", watcher.id).eq("status", "active");
      if (expErr) {
        if (expErr.message?.includes('zone_')) {
          await supabase.from("watchers").update({
            updated_at: new Date().toISOString()
          }).eq("id", watcher.id).eq("status", "active");
        } else {
          console.error(`[WATCHERS EXPIRE WRITE ERROR] Manual Scan - Watcher ID: ${watcher.id} (${symbol}): ${expErr.message}`);
        }
      }
    };

    let currentZone: MarkedZone | null = null;
    if (watcher.zone_data) {
      try {
        currentZone = typeof watcher.zone_data === 'string' ? JSON.parse(watcher.zone_data) : watcher.zone_data;
      } catch (e) {
        currentZone = null;
      }
    }
    if (currentZone) {
      const currentKey = ensureDeterministicZoneKey(currentZone, symbol, selectedTimeframe);
      currentZone.zoneKey = currentKey;
      const existingPersisted = persistedByKey.get(currentKey);
      if (existingPersisted) {
        currentZone = reconcileZoneWithPersisted(currentZone, existingPersisted);
        if (isTerminalMarketZoneState(existingPersisted.state) || currentZone.isTerminal || isTerminalZoneStatus(currentZone.status)) {
          console.log(`[MARKET_ZONES TERMINAL RESTORE] Manual Scan - Watcher ID: ${watcher.id}: Zone ${currentKey} is locked in terminal state ${existingPersisted.state || currentZone.status}; not eligible as active primary.`);
          currentZone = null;
        }
      } else if (currentZone.isTerminal || isTerminalZoneStatus(currentZone.status) || isTerminalMarketZoneState(currentZone.status)) {
        console.log(`[MARKET_ZONES TERMINAL RESTORE] Manual Scan - Watcher ID: ${watcher.id}: Zone ${currentKey} is already terminal (${currentZone.status}) in watchers.zone_data; not eligible as active primary.`);
        await persistZoneSafely(currentZone, currentZone.terminalReason || currentZone.expirationReason || 'Terminal zone restored from watchers.zone_data');
        currentZone = null;
      }
    }
    // Restore active non-terminal zone from persistent market_zones if watchers.zone_data was cleared or instance restarted
    if (!currentZone && persistedZonesRead.ok && persistedZonesRead.zones.length > 0) {
      const activePersistedRow = persistedZonesRead.zones.find(
        (r) => !r.is_terminal && !isTerminalMarketZoneState(r.state) && r.htf_aligned !== false && r.strategy_eligible !== false
      );
      if (activePersistedRow) {
        currentZone = rowToMarkedZone(activePersistedRow);
        console.log(`[MARKET_ZONES DB RESTORE] Manual Scan - Watcher ID: ${watcher.id}: Restored active ${currentZone.type} zone ${currentZone.zoneKey} from public.market_zones.`);
      }
    }

    const zoneDiscovery = identifySupplyAndDemandZones(
      closedCandles,
      marketStructure,
      compiledStrategy,
      activeCurrentPrice,
      [],
      { zoneBoundaryMode, includeIneligible: true, hasFormingCandle: false }
    );

    const reconciledAllZones: MarkedZone[] = zoneDiscovery.allZones.map((discovered) => {
      const key = ensureDeterministicZoneKey(discovered, symbol, selectedTimeframe);
      const withKey: MarkedZone = {
        ...discovered,
        zoneKey: key,
        symbol,
        timeframe: selectedTimeframe,
        htfTrend: htfTrendResult.trend
      };
      const isCounterHtf =
        htfTrendResult.confidence >= 70 && (
          (htfTrendResult.trend === 'BEARISH' && withKey.direction === 'BUY') ||
          (htfTrendResult.trend === 'BULLISH' && withKey.direction === 'SELL')
        );
      if (isCounterHtf) {
        withKey.htfAligned = false;
        withKey.tradeQualified = false;
        withKey.tradeBlockReason = withKey.tradeBlockReason || `Counter-HTF zone: ${htfTrendResult.timeframe} trend is ${htfTrendResult.trend}`;
      }
      return reconcileZoneWithPersisted(withKey, persistedByKey.get(key));
    });

    const reconciledByKey = new Map<string, MarkedZone>();
    for (const z of reconciledAllZones) {
      if (z.zoneKey) reconciledByKey.set(z.zoneKey, z);
    }

    const candidateZones = zoneDiscovery.candidates
      .map((cand) => {
        const key = ensureDeterministicZoneKey(cand, symbol, selectedTimeframe);
        return reconciledByKey.get(key) || reconcileZoneWithPersisted({ ...cand, zoneKey: key, symbol, timeframe: selectedTimeframe }, persistedByKey.get(key));
      })
      .filter((cand) => {
        if (cand.isTerminal || isTerminalZoneStatus(cand.status) || isTerminalMarketZoneState(cand.status)) return false;
        if (cand.htfAligned === false || cand.strategyEligible === false) return false;
        const isCounterHtf =
          htfTrendResult.confidence >= 70 && (
            (htfTrendResult.trend === 'BEARISH' && cand.direction === 'BUY') ||
            (htfTrendResult.trend === 'BULLISH' && cand.direction === 'SELL')
          );
        return !isCounterHtf;
      });
    zoneDiscovery.allZones = reconciledAllZones;
    zoneDiscovery.primaryZone = candidateZones[0] || null;
    const topCandidate = candidateZones[0] || null;

    if (marketZonesTableAvailable && reconciledAllZones.length > 0) {
      const batchPersist = await persistDiscoveredZones(
        supabase,
        watcher.id,
        userId,
        reconciledAllZones,
        {
          symbol,
          timeframe: selectedTimeframe,
          htfTrend: htfTrendResult.trend,
          candleTime: normalizeCandleTimestamp(latestClosedCandle?.timestamp),
          priceAtTransition: Number(latestClosedCandle?.close) || activeCurrentPrice || null
        }
      );
      if (!batchPersist.ok) {
        console.error(`[MARKET_ZONES BATCH PERSIST ERROR] Manual Scan - Watcher ID: ${watcher.id} (${symbol}): ${batchPersist.errors.join(' | ')}`);
      }
      for (const row of batchPersist.persistedZones) {
        if (row.zone_key) persistedByKey.set(row.zone_key, row);
      }
    }

    let lastZoneEval: ZoneEvaluationResult | null = null;
    if (currentZone && currentZone.status !== 'INVALIDATED') {
      const isCounterHtfZone =
        htfTrendResult.confidence >= 70 && (
          (htfTrendResult.trend === 'BEARISH' && currentZone.direction === 'BUY') ||
          (htfTrendResult.trend === 'BULLISH' && currentZone.direction === 'SELL')
        );

      const scopeCheck = isZoneOutOfTimeframeScope(currentZone, candleData, activeCurrentPrice, selectedTimeframe, symbol);

      if (isCounterHtfZone || scopeCheck.outOfScope) {
        const purgeReason = scopeCheck.outOfScope
          ? (scopeCheck.reason || `Zone [${currentZone.low} - ${currentZone.high}] is out of ${selectedTimeframe} timeframe scope.`)
          : `Counter-HTF zone cleared: ${htfTrendResult.timeframe} trend is ${htfTrendResult.trend} vs ${currentZone.direction} ${currentZone.type} [${currentZone.low} - ${currentZone.high}].`;
        const purgeLogPrefix = scopeCheck.outOfScope ? '[ZONE CLEARED BY TIMEFRAME SCOPE]' : '[ZONE CLEARED BY HTF TREND]';
        console.log(`${purgeLogPrefix} Manual Scan - Watcher ${watcher.id} (${symbol}): ${purgeReason}`);
        // Non-destructive: retain row in public.market_zones while clearing primary execution slot in watchers.zone_data
        await persistZoneSafely(
          {
            ...currentZone,
            htfAligned: isCounterHtfZone ? false : currentZone.htfAligned,
            tradeQualified: false,
            tradeBlockReason: purgeReason,
            ...(scopeCheck.outOfScope
              ? {
                  status: 'EXPIRED',
                  isTerminal: true,
                  isInvalidated: true,
                  expiredAt: normalizeCandleTimestamp(latestClosedCandle?.timestamp) || new Date().toISOString(),
                  expirationReason: purgeReason
                }
              : {})
          },
          purgeReason
        );
        await supabase.from("watchers").update({
          zone_data: null,
          zone_status: 'NO_ZONE',
          zone_high: null,
          zone_low: null,
          zone_type: null,
          zone_invalidation_level: null,
          zone_tapped_at: null,
          updated_at: new Date().toISOString()
        }).eq("id", watcher.id).eq("status", "active");
        currentZone = null;
      } else {
        // Only upgrade an un-tapped zone if an objectively stronger fresh institutional zone is discovered
        const currentZoneKey = currentZone.zoneKey || currentZone.id;
        const topCandidateKey = topCandidate ? (topCandidate.zoneKey || topCandidate.id) : null;
        const topCandidateIsFresh = Boolean(topCandidate && (topCandidate.isFresh === true || topCandidate.mitigationStatus === 'FRESH' || !topCandidate.tapCount));
        const isSuboptimalZone = Boolean(
          topCandidate &&
          topCandidateKey !== currentZoneKey &&
          topCandidateIsFresh &&
          (
            (topCandidate.strength >= 80 && (currentZone.strength || 0) < 65) ||
            (currentZone.status === 'WAITING_FOR_TAP' && (topCandidate.strength || 0) >= (currentZone.strength || 0) + 15)
          )
        );

        if (isSuboptimalZone) {
          console.log(`[ZONE SELF-CORRECTION] Manual Scan - Watcher ${watcher.id} (${symbol}): Switching primary focus [${currentZone.low} - ${currentZone.high}] (${currentZone.type}) to superior institutional zone [${topCandidate?.low} - ${topCandidate?.high}] (Strength: ${topCandidate?.strength} vs ${currentZone.strength || 'N/A'}). Previous zone remains persisted.`);
          await persistZoneSafely(currentZone, 'Superseded as primary focus by stronger fresh zone; preserved in market_zones');
          currentZone = null;
        } else {
          const closedClosePrice = Number(latestClosedCandle?.close) || activeCurrentPrice;
          const zoneEval = evaluateZoneState(
            currentZone,
            latestClosedCandle,
            closedClosePrice,
            marketStructure.volatilityInformation?.atr,
            closedCandles,
            marketStructure,
            { pair: symbol, timeframe: selectedTimeframe, hasFormingCandle: false }
          );
          lastZoneEval = zoneEval;

        if (
          zoneEval.isInvalidated ||
          isTerminalZoneStatus(zoneEval.status) ||
          zoneEval.status === 'EXPIRED_WITHOUT_ENTRY' ||
          zoneEval.status === 'EXPIRED' ||
          zoneEval.status === 'FULLY_MITIGATED' ||
          zoneEval.status === 'MITIGATED'
        ) {
          console.log(`[ZONE CLEARED/EXPIRED] Manual Scan - Watcher ${watcher.id} (${symbol}): Zone [${currentZone.low} - ${currentZone.high}] (${currentZone.type}) state transition: ${zoneEval.status} - ${zoneEval.reason}`);
          
          await persistZoneSafely(zoneEval.updatedZone, zoneEval.reason);

          await supabase.from("watchers").update({
            zone_data: zoneEval.updatedZone,
            zone_status: zoneEval.status,
            zone_high: null,
            zone_low: null,
            zone_type: null,
            zone_invalidation_level: null,
            zone_tapped_at: null,
            updated_at: new Date().toISOString()
          }).eq("id", watcher.id).eq("status", "active");
          currentZone = null; // Allows discovering fresh zone below in same cycle
        } else if (!zoneEval.isTapped) {
          // Zone is intact, but price has NOT tapped/retested the zone yet. Wait for retest!
          currentZone = attachZoneDiscoveryContext(zoneEval.updatedZone, zoneDiscovery);
          await persistZoneSafely(currentZone, zoneEval.reason);
          await supabase.from("watchers").update({
            zone_data: currentZone,
            zone_status: 'WAITING_FOR_TAP',
            zone_tapped_at: null,
            last_scan_at: new Date().toISOString(),
            updated_at: new Date().toISOString()
          }).eq("id", watcher.id).eq("status", "active");

          console.log(`[WAITING FOR ZONE TAP] Manual Scan - Watcher ${watcher.id} (${symbol}): Price ${activeCurrentPrice} is outside marked zone [${currentZone.low} - ${currentZone.high}] (${currentZone.type} ${currentZone.direction}). Waiting for price retest to trigger reversal.`);

          await logManualBranch('WAITING_FOR_TAP', 'WAITING_FOR_TAP', {
            rejectionReason: `Price ${activeCurrentPrice} outside marked ${currentZone.type} zone [${currentZone.low} - ${currentZone.high}]`,
            finalSignal: 'NO_TRADE',
            status: 'success'
          });

          return res.json({
            success: true,
            data: {
              watcher_id: watcher.id,
              user_id: userId,
              account_type: resolvedAccountType,
              pair: symbol,
              signal: 'NO_TRADE',
              confidence: 0,
              status: 'WAITING_FOR_TAP',
              zone: currentZone,
              reasoning: [`Price ${activeCurrentPrice} is outside marked ${currentZone.type} zone [${currentZone.low} - ${currentZone.high}]. Waiting for price retest to trigger reversal.`]
            }
          });
        } else {
          // Zone is tapped! Proceed to confirmation analysis in the same scan cycle
          currentZone = attachZoneDiscoveryContext(zoneEval.updatedZone, zoneDiscovery);
          await persistZoneSafely(currentZone, zoneEval.reason);
          await supabase.from("watchers").update({
            zone_data: currentZone,
            zone_status: currentZone.status || 'ZONE_TAPPED',
            zone_high: currentZone.high,
            zone_low: currentZone.low,
            zone_type: currentZone.type,
            zone_invalidation_level: currentZone.invalidationLevel,
            zone_tapped_at: currentZone.tappedAt || currentZone.firstTapTime || normalizeCandleTimestamp(latestClosedCandle?.timestamp),
            last_scan_at: new Date().toISOString(),
            updated_at: new Date().toISOString()
          }).eq("id", watcher.id).eq("status", "active");
          }
        }
      }
    }

    if (!currentZone) {
      // Strict Constraint: A trade must hit either TP or stop loss before it can mark another zone.
      if (watcher.trade_status === 'ACTIVE' || watcher.active_trade_id) {
        return res.status(200).json({
          success: true,
          data: {
            watcher_id: watcher.id,
            pair: symbol,
            signal: 'HOLD',
            status: 'ACTIVE',
            message: 'Active trade currently open. A trade must hit either TP or stop loss before marking another zone.'
          }
        });
      }

      const rawDiscoveredZone = zoneDiscovery.primaryZone;
      if (rawDiscoveredZone) {
        const discoveredZone = attachZoneDiscoveryContext(rawDiscoveredZone, zoneDiscovery);
        const closedClosePrice = Number(latestClosedCandle?.close) || activeCurrentPrice;
        const isTappedImmediately = isCandleTouchingZone(discoveredZone, latestClosedCandle);
        if (isTappedImmediately) {
          const tapCandleTime = normalizeCandleTimestamp(latestClosedCandle?.timestamp);
          discoveredZone.status = 'ZONE_TAPPED';
          discoveredZone.tapCount = Math.max(1, Number(discoveredZone.tapCount || 0));
          discoveredZone.firstTapTime = discoveredZone.firstTapTime || tapCandleTime;
          discoveredZone.lastTapTime = tapCandleTime || discoveredZone.lastTapTime;
          discoveredZone.tappedAt = discoveredZone.firstTapTime || tapCandleTime;

          const immediateEval = evaluateZoneState(
            discoveredZone,
            latestClosedCandle,
            closedClosePrice,
            marketStructure.volatilityInformation?.atr,
            closedCandles,
            marketStructure,
            { pair: symbol, timeframe: selectedTimeframe, hasFormingCandle: false }
          );
          lastZoneEval = immediateEval;
          if (immediateEval.isInvalidated || isTerminalZoneStatus(immediateEval.status)) {
            await persistZoneSafely(immediateEval.updatedZone, immediateEval.reason);
            currentZone = null;
          } else {
            currentZone = attachZoneDiscoveryContext(immediateEval.updatedZone, zoneDiscovery);
            await persistZoneSafely(currentZone, immediateEval.reason);
            await supabase.from("watchers").update({
              zone_data: currentZone,
              zone_status: currentZone.status || 'ZONE_TAPPED',
              zone_high: currentZone.high,
              zone_low: currentZone.low,
              zone_type: currentZone.type,
              zone_invalidation_level: currentZone.invalidationLevel,
              zone_marked_at: new Date().toISOString(),
              zone_tapped_at: currentZone.tappedAt || currentZone.firstTapTime || tapCandleTime,
              updated_at: new Date().toISOString()
            }).eq("id", watcher.id).eq("status", "active");

            console.log(`[ZONE MARKED & TAPPED] Manual Scan - Watcher ID: ${watcher.id} (${symbol}): Newly discovered zone [${currentZone.low} - ${currentZone.high}] tapped on closed bar ${tapCandleTime || 'unknown'}. Status: ${currentZone.status}.`);
          }
        } else {
          discoveredZone.status = 'WAITING_FOR_TAP';
          discoveredZone.tapCount = 0;
          discoveredZone.tappedAt = null;
          await persistZoneSafely(discoveredZone, 'Primary zone marked; waiting for tap');
          await supabase.from("watchers").update({
            zone_data: discoveredZone,
            zone_status: 'WAITING_FOR_TAP',
            zone_high: discoveredZone.high,
            zone_low: discoveredZone.low,
            zone_type: discoveredZone.type,
            zone_invalidation_level: discoveredZone.invalidationLevel,
            zone_marked_at: new Date().toISOString(),
            zone_tapped_at: null,
            updated_at: new Date().toISOString()
          }).eq("id", watcher.id).eq("status", "active");

          console.log(`[ZONE_IDENTIFIED] Manual Scan - Watcher ID: ${watcher.id} (${symbol}): Newly discovered zone [${discoveredZone.low} - ${discoveredZone.high}]. Status: WAITING_FOR_TAP.`);
          await logManualBranch('WAITING_FOR_TAP', 'ZONE_IDENTIFIED', {
            rejectionReason: `Marked ${discoveredZone.type} zone [${discoveredZone.low} - ${discoveredZone.high}]; waiting for price tap`,
            finalSignal: 'NO_TRADE',
            status: 'success'
          });
          return res.json({
            success: true,
            data: {
              watcher_id: watcher.id,
              user_id: userId,
              account_type: resolvedAccountType,
              pair: symbol,
              signal: 'NO_TRADE',
              confidence: 0,
              status: 'WAITING_FOR_TAP',
              zone: discoveredZone,
              reasoning: [`ZONE_IDENTIFIED — Marked ${discoveredZone.type} zone [${discoveredZone.low} - ${discoveredZone.high}]. Waiting for price tap before AI confirmation.`]
            }
          });
        }
      } else {
        if (requiresZoneSetup) {
          console.log(`[NO_DISTINCT_ZONE_FOUND] Manual Scan - Watcher ID: ${watcher.id} (${symbol}): No qualifying Supply or Demand zone was identified. Strategy requires a structural zone.`);
          await logManualBranch('NO_DISTINCT_ZONE_FOUND', 'NO_DISTINCT_ZONE_FOUND', {
            rejectionReason: 'No distinct zone identified.',
            finalSignal: 'NO_TRADE',
            status: 'success'
          });
          return res.json({
            success: true,
            data: {
              watcher_id: watcher.id,
              user_id: userId,
              account_type: resolvedAccountType,
              pair: symbol,
              signal: 'NO_TRADE',
              confidence: 0,
              status: 'NO_DISTINCT_ZONE_FOUND',
              zone: null,
              reasoning: ['No distinct zone identified.']
            }
          });
        } else {
          console.log(`[ZONE SEARCH] Manual Scan - Watcher ID: ${watcher.id} (${symbol}): No zone required by strategy. Proceeding to indicator evaluation.`);
        }
      }
    }

    if (requiresZoneSetup && (!currentZone || currentZone.status === 'WAITING_FOR_TAP')) {
      console.log(`[ZONE RETEST GUARD] Manual Scan - Watcher ID: ${watcher.id} (${symbol}): Zone status is ${currentZone?.status || 'NO_ZONE'}. Awaiting price retest of marked zone before decision evaluation.`);
      const guardBranch = currentZone ? 'WAITING_FOR_TAP' : 'NO_DISTINCT_ZONE_FOUND';
      const guardReason = currentZone ? `WAITING_FOR_TAP — Price is outside marked ${currentZone.type} zone [${currentZone.low} - ${currentZone.high}]. Waiting for price retest to trigger reversal.` : 'No distinct zone identified.';
      await logManualBranch(guardBranch, guardBranch, {
        rejectionReason: guardReason,
        finalSignal: 'NO_TRADE',
        status: 'success'
      });
      return res.json({
        success: true,
        data: {
          watcher_id: watcher.id,
          user_id: userId,
          account_type: resolvedAccountType,
          pair: symbol,
          signal: 'NO_TRADE',
          confidence: 0,
          status: guardBranch,
          zone: currentZone,
          reasoning: [guardReason]
        }
      });
    }

    // Stage 2
    const pipSize = resolveInstrumentSpec(symbol, activeCurrentPrice).pipSize;

    // 8. Weighted Decision Engine Execution (Pass 1 to get matched rules)
    (marketStructure as any).watcherId = watcher.id;
    (marketStructure as any).pair = symbol;
    (marketStructure as any).timeframe = selectedTimeframe;
    (marketStructure as any).lastClosedCandleTimestamp = candleData[candleData.length - 2]?.timestamp || '';
    (marketStructure as any).markedZone = currentZone;
    (marketStructure as any).zone_status = currentZone?.status || 'NO_ZONE';
    (marketStructure as any).zone_tapped = Boolean(
      currentZone &&
      !isTerminalZoneStatus(currentZone.status) &&
      (
        currentZone.status === 'ZONE_TAPPED' ||
        currentZone.status === 'AWAITING_REJECTION' ||
        currentZone.status === 'PARTIALLY_MITIGATED' ||
        currentZone.status === 'CONFIRMED' ||
        lastZoneEval?.isTapped
      )
    );
    (marketStructure as any).zone_rejected = Boolean(lastZoneEval?.isRejected || currentZone?.status === 'CONFIRMED');
    (marketStructure as any).rejectionConfirmed = Boolean(lastZoneEval?.isRejected || currentZone?.status === 'CONFIRMED');
    (marketStructure as any).zone_direction = currentZone?.direction;
    if (currentZone) {
      marketStructure.htfBiasAligned =
        (currentZone.direction === 'BUY' && htfTrendResult.trend === 'BULLISH') ||
        (currentZone.direction === 'SELL' && htfTrendResult.trend === 'BEARISH');
    }
    const initialResult = evaluateDecision(compiledStrategy, marketStructure);

    // Fetch Historical Probability from Learning Engine
    const histResult = await calculateHistoricalProbability(
      supabase,
      userId,
      symbol,
      selectedTimeframe,
      initialResult.matched_rules,
      compiledStrategy.strategy_mode || 'HYBRID'
    );

    // Run Weighted Decision Engine (Pass 2 with historical context)
    const decisionResult = evaluateDecision(
      compiledStrategy,
      marketStructure,
      undefined,
      histResult.historical_probability,
      histResult.sample_size
    );

    const ruleDecisionScoreRecord = normalizeConfidence(
      decisionResult.decision_score,
      'rule_score',
      'Weighted Decision Engine'
    );
    const ruleDecisionScore = ruleDecisionScoreRecord.normalized;

    let analysis: any = {
      signal: 'NO_TRADE',
      confidence: 0,
      entryPrice: null,
      stopLoss: null,
      takeProfit: null,
      riskReward: null,
      reasoning: []
    };

    let geminiCalled = false;
    let geminiSucceeded = false;
    let geminiTextResult = "";
    let geminiStart = 0;
    let geminiDuration = 0;
    let usedFallback = false;

    const recommendation = decisionResult.recommendation; // PASS, LIKELY_PASS, AMBIGUOUS, FAIL
    let executionMode: 'RULE_ONLY' | 'HYBRID' | 'AI_ONLY' = 'HYBRID';
    if (prefsRecord?.account_type) {
      const amMatch = String(prefsRecord.account_type).match(/ANALYSIS:([^|]+)/);
      if (amMatch) {
        const parsed = amMatch[1];
        if (parsed === 'HYBRID' || parsed === 'RULE_ONLY' || parsed === 'AI_ONLY') {
          executionMode = parsed as any;
        }
      }
    } else if (watcher?.strategy_mode) {
      executionMode = watcher.strategy_mode;
    } else if (compiledStrategy.strategy_mode) {
      executionMode = compiledStrategy.strategy_mode as any;
    }

    if (MARKET_WATCHER_DECISION_MODE_OVERRIDE) {
      executionMode = MARKET_WATCHER_DECISION_MODE_OVERRIDE;
    }
    console.log(`[DECISION MODE] ${executionMode}${MARKET_WATCHER_DECISION_MODE_OVERRIDE ? ' (TEMPORARY OVERRIDE)' : ''}`);

    // Deterministic Pre-Filtering Gate + Key-Zone Tap Verification
    const PRE_FILTER_MIN_SCORE = 75;
    const mandatoryPassed = decisionResult.mandatory_rules_passed !== false;
    const meetsQualityThreshold = (decisionResult.decision_score ?? 0) >= PRE_FILTER_MIN_SCORE;
    const isViableRecommendation = recommendation === 'PASS' || recommendation === 'LIKELY_PASS';

    const passesDeterministicGate = mandatoryPassed && meetsQualityThreshold && isViableRecommendation;
    const hasTappedKeyZone = Boolean(
      currentZone &&
      !isTerminalZoneStatus(currentZone.status) &&
      (
        currentZone.status === 'ZONE_TAPPED' ||
        currentZone.status === 'AWAITING_REJECTION' ||
        currentZone.status === 'PARTIALLY_MITIGATED' ||
        currentZone.status === 'CONFIRMED' ||
        lastZoneEval?.isTapped
      )
    );

    let localZoneSetupRejected = false;
    let localZoneRejectReason = '';
    if (passesDeterministicGate && hasTappedKeyZone && currentZone) {
      const zonePreCheck = assessExecutionWindow({
        direction: currentZone.direction,
        currentPrice: activeCurrentPrice || candleData[candleData.length - 1]?.close || 0,
        zone: currentZone,
        timeframe: selectedTimeframe,
        symbol: symbol || watcher?.pair || 'EURUSD',
        atr: marketStructure?.volatilityInformation?.atr,
        candleTimestamp: candleData[candleData.length - 1]?.timestamp,
        cacheAgeMs: tsResult.cacheAgeMs
      });
      if (!zonePreCheck.canExecute) {
        localZoneSetupRejected = true;
        localZoneRejectReason = zonePreCheck.reason || 'Entry window closed or feed delayed.';
        if (zonePreCheck.shouldExpireZone && currentZone.status === 'CONFIRMED') {
          console.log(`[LATE ENTRY EXPIRED] Manual Scan - Watcher ID: ${watcher?.id}: ${localZoneRejectReason}`);
          await closeZoneExecutionWindow(currentZone, localZoneRejectReason);
        }
      }
    }

    // Optional Stage 3 Gemini-assisted zone review (strictly read-only, non-destructive, opt-in)
    if (
      process.env.ENABLE_GEMINI_ZONE_VALIDATION === 'true' &&
      executionMode !== 'RULE_ONLY' &&
      currentZone &&
      !currentZone.isTerminal &&
      !isTerminalZoneStatus(currentZone.status)
    ) {
      const zoneValidation = await validateZoneWithGemini(currentZone, {
        enabled: true,
        executionMode,
        apiKey: process.env.GEMINI_API_KEY,
        structuralEvidence: {
          trend: marketStructure.trend,
          bosCount: marketStructure.BOS?.length || 0,
          chochCount: marketStructure.CHOCH?.length || 0,
          wickSweepCount: marketStructure.wickSweeps?.length || 0
        }
      });
      currentZone = applyGeminiValidationNonDestructively(currentZone, zoneValidation);
    }

    const requiresGemini = passesDeterministicGate && hasTappedKeyZone && !localZoneSetupRejected && (executionMode !== 'RULE_ONLY');

    console.log(`
[Decision Routing]
Strategy Mode: ${compiledStrategy.strategy_mode || 'HYBRID'}
Execution Mode: ${executionMode}
Rule Score: ${decisionResult.decision_score}
Rule Recommendation: ${recommendation}
Passes Deterministic Gate: ${passesDeterministicGate ? 'YES' : 'NO'}
Key Zone Tapped: ${hasTappedKeyZone ? 'YES' : 'NO'}
Requires Gemini: ${requiresGemini ? 'YES' : 'NO'}
Reason: ${decisionResult.explanation || (requiresGemini ? 'Valid rule-based setup detected at key zone; proceeding to Gemini AI validation' : 'Rule evaluation sufficient or setup/key-zone gate filtered setup')}
`.trim());

    if (requiresGemini) {
      geminiCalled = true;
      geminiStart = Date.now();

      const keyRes = await resolveUserGeminiKey(supabase, userId, watcher?.id || 'manual-scan');

      if (!keyRes.keyPresent || !keyRes.apiKey) {
        console.log(`[Decision Engine] User ${userId} has no Gemini API key in user_api_keys. Forcing NO_TRADE.`);

        await supabase.from("profiles").update({
          gemini_status: 'NOT_CONNECTED',
          gemini_last_error: 'Missing Gemini API key',
          gemini_last_checked: new Date().toISOString(),
          updated_at: new Date().toISOString()
        }).eq("id", userId);

        analysis = {
          signal: 'NO_TRADE',
          confidence: 0,
          entryPrice: null,
          stopLoss: null,
          takeProfit: null,
          riskReward: null,
          reasoning: ['User has no Gemini API key configured. Gemini required for execution.']
        };
      } else {
        const dailyBudget = await checkAndIncrementGeminiBudget(supabase, userId);
        if (!dailyBudget.allowed) {
          geminiCalled = false;
          usedFallback = true;
          console.log(`[GEMINI DAILY LIMIT REACHED] Manual Scan - User ${userId} hit strict daily limit (${dailyBudget.currentCount}/${dailyBudget.maxLimit} calls/day). Falling back to local rule engine.`);

          if (executionMode === 'AI_ONLY') {
            analysis = {
              signal: 'NO_TRADE',
              confidence: 0,
              entryPrice: null,
              stopLoss: null,
              takeProfit: null,
              riskReward: null,
              reasoning: [`Daily Gemini API limit reached (${dailyBudget.currentCount}/${dailyBudget.maxLimit} calls/day). Setup paused to prevent rate limiting.`]
            };
          } else if (currentZone && (currentZone.status === 'CONFIRMED' || lastZoneEval?.isRejected || (lastZoneEval as any)?.isConfirmed)) {
            const signalDir = currentZone.direction;
            const entry = activeCurrentPrice || candleData[candleData.length - 1]?.close;
            const windowCheck = assessExecutionWindow({
              direction: signalDir,
              currentPrice: entry,
              zone: currentZone,
              timeframe: selectedTimeframe,
              symbol: symbol || watcher?.pair || 'EURUSD',
              atr: marketStructure?.volatilityInformation?.atr,
              candleTimestamp: candleData[candleData.length - 1]?.timestamp,
              cacheAgeMs: tsResult.cacheAgeMs
            });
            if (!windowCheck.canExecute || !windowCheck.proximity) {
              const rejectReason = windowCheck.reason || 'Entry window closed or feed delayed.';
              if (windowCheck.shouldExpireZone) {
                await closeZoneExecutionWindow(currentZone, rejectReason);
              }
              analysis = {
                signal: 'NO_TRADE',
                confidence: 0,
                entryPrice: null,
                stopLoss: null,
                takeProfit: null,
                riskReward: null,
                reasoning: [rejectReason]
              };
            } else {
              const proximityValidation = windowCheck.proximity;
              const sl = proximityValidation.stopLoss;
              const risk = Math.abs(entry - sl);
              const rr = parseRiskRewardRatio(riskRewardStr);
              const priceDecimals = entry >= 1000 ? 2 : entry >= 10 ? 3 : 5;
              const tp = Number((signalDir === 'BUY' ? entry + (risk * rr) : entry - (risk * rr)).toFixed(priceDecimals));
              analysis = {
                signal: signalDir,
                confidence: Math.max(ruleDecisionScore || 0, 85),
                entryPrice: entry,
                stopLoss: sl,
                takeProfit: tp,
                riskReward: rr,
                stopLossBasis: proximityValidation.stopLossBasis,
                structuralLevel: proximityValidation.structuralLevel,
                reasoning: [`[Local Rule Fallback — Daily Gemini Limit ${dailyBudget.currentCount}/${dailyBudget.maxLimit} Reached] Price tapped marked ${currentZone.type} [${typeof currentZone.low === 'number' ? currentZone.low.toFixed(5) : '0.00000'} - ${typeof currentZone.high === 'number' ? currentZone.high.toFixed(5) : '0.00000'}] and confirmed retest in ${signalDir} direction.`]
              };
            }
          } else if (currentZone) {
            analysis = {
              signal: 'NO_TRADE',
              confidence: 0,
              entryPrice: null,
              stopLoss: null,
              takeProfit: null,
              riskReward: null,
              reasoning: [`Zone [${currentZone.low} - ${currentZone.high}] tapped; awaiting rejection confirmation before entering trade.`]
            };
          }
        } else {
        const geminiKey = keyRes.apiKey;
        try {
          const ai = new GoogleGenAI({
            apiKey: geminiKey,
            httpOptions: {
              headers: {
                'User-Agent': 'aistudio-build'
              }
            }
          });
          const currentPrice = candleData[candleData.length - 1].close;
          const evaluatorMandatoryIds = compiledStrategy.canonical_rule_set?.mandatory_rule_ids || [];
          const mandatoryRulesList = (decisionResult.rule_details || [])
            .filter(r => evaluatorMandatoryIds.includes(r.canonicalName))
            .map(r => `- ${r.name}: ${r.status === 'PASS' ? 'SATISFIED' : 'NOT SATISFIED'}`)
            .join('\n');

          const promptText = `
You are an expert AI trading assistant.
Evaluate whether the market conditions satisfy the user's strategy and derive structural trade levels.

Current Price: ${currentPrice}
Symbol: ${symbol}
Timeframe: ${selectedTimeframe}

Detailed Numeric Market Structure & Key Levels:
- Trend: ${marketStructure.trend}
- Marked Zone: ${currentZone ? `${currentZone.type} [${typeof currentZone.low === 'number' ? currentZone.low.toFixed(5) : '0.00000'} - ${typeof currentZone.high === 'number' ? currentZone.high.toFixed(5) : '0.00000'}] (${currentZone.direction})` : 'None'}
- Zone Status: ${currentZone?.status || 'N/A'}
- Support Zones: ${marketStructure.supportZones?.map(s => `[${typeof s.priceMin === 'number' ? s.priceMin.toFixed(5) : '0.00000'} - ${typeof s.priceMax === 'number' ? s.priceMax.toFixed(5) : '0.00000'}]`).join(', ') || 'None'}
- Resistance Zones: ${marketStructure.resistanceZones?.map(r => `[${typeof r.priceMin === 'number' ? r.priceMin.toFixed(5) : '0.00000'} - ${typeof r.priceMax === 'number' ? r.priceMax.toFixed(5) : '0.00000'}]`).join(', ') || 'None'}
- Swing Highs: ${marketStructure.swingHighs?.slice(-3).map(s => typeof s.price === 'number' ? s.price.toFixed(5) : '0.00000').join(', ') || 'None'}
- Swing Lows: ${marketStructure.swingLows?.slice(-3).map(s => typeof s.price === 'number' ? s.price.toFixed(5) : '0.00000').join(', ') || 'None'}
- Fair Value Gaps: ${marketStructure.fairValueGaps?.slice(-3).map(f => `${f.type} (${typeof f.bottom === 'number' ? f.bottom.toFixed(5) : '0.00000'} - ${typeof f.top === 'number' ? f.top.toFixed(5) : '0.00000'})`).join(', ') || 'None'}
- Volume Confirmation: ${marketStructure.volumeInformation?.volumeSpike ? 'Confirmed' : 'Normal'}
- ATR: ${typeof marketStructure.volatilityInformation?.atr === 'number' ? marketStructure.volatilityInformation.atr.toFixed(5) : '0.00000'}

User's Trading Strategy:
${strategyText}

Mandatory Requirements (MUST be satisfied):
${mandatoryRulesList}

AI Instructions:
1. Determine if conditions satisfy the strategy ('BUY', 'SELL', 'NO_TRADE').
2. MANDATORY CHECK: You CANNOT approve a setup if any mandatory requirement listed above is 'NOT SATISFIED'.
3. TIMEFRAME & STOP LOSS SCALING:
- This is a ${selectedTimeframe} trade. Keep Stop Loss tight and proportionate (typically 5-15 pips).
- If current price has already moved significantly away from marked zone (late entry), evaluate as NO_TRADE.
4. For BUY: Stop Loss MUST be BELOW entry, below relevant support/demand.
5. For SELL: Stop Loss MUST be ABOVE entry, above relevant resistance/supply.
6. Identify stopLossBasis (SUPPORT_ZONE, RESISTANCE_ZONE, SWING_LOW, SWING_HIGH, DEMAND_ZONE, SUPPLY_ZONE, ORDER_BLOCK, STRUCTURAL_CANDLE, ATR_FALLBACK).

Answer with JSON matching schema.
`;
          const geminiRes = await executeBoundedGeminiCall(
            ai,
            {
              model: GEMINI_MARKET_WATCHER_MODEL,
              contents: promptText,
              config: {
                responseMimeType: "application/json",
                responseSchema: {
                  type: Type.OBJECT,
                  properties: {
                    satisfies: { type: Type.BOOLEAN },
                    direction: { type: Type.STRING },
                    confidenceScore: { type: Type.NUMBER },
                    entryPrice: { type: Type.NUMBER },
                    stopLoss: { type: Type.NUMBER },
                    takeProfit: { type: Type.NUMBER },
                    stopLossBasis: { type: Type.STRING },
                    reasoning: { type: Type.STRING }
                  },
                  required: ["satisfies", "direction", "confidenceScore", "reasoning"]
                }
              },
              timeoutMs: 9500,
              apiDeadlineMs: 10000,
              maxRetriesFor503: 1,
              backoffMsFor503: 500
            },
            {
              userId,
              watcherId: watcher?.id || 'manual-scan',
              pair: watcher?.pair || 'unknown',
              timeframe: watcher?.timeframe || 'unknown',
              keySource: keyRes.keySource,
              requestId: `req_scan_${watcher?.id || 'manual'}_${Date.now()}`
            }
          );
          geminiDuration = geminiRes.durationMs;
          if (!geminiRes.success || !geminiRes.text) {
            throw new Error(geminiRes.cleanErrorMessage || "Gemini execution failed");
          }
          geminiTextResult = geminiRes.text;
          const parsedResult = JSON.parse(geminiTextResult);

          if (parsedResult.satisfies && parsedResult.direction && parsedResult.direction !== 'NO_TRADE') {
            geminiSucceeded = true;
            let signalDir = parsedResult.direction as 'BUY' | 'SELL';
            const entry = Number(parsedResult.entryPrice) || candleData[candleData.length - 1].close;

            // If trade is associated with a marked zone, validate departure proximity and SL scaling
            let proximityValidation: any = null;
            if (currentZone && signalDir === currentZone.direction) {
              const windowCheck = assessExecutionWindow({
                direction: signalDir,
                currentPrice: entry,
                zone: currentZone,
                timeframe: selectedTimeframe,
                symbol: symbol || watcher?.pair || 'EURUSD',
                atr: marketStructure?.volatilityInformation?.atr,
                candleTimestamp: candleData[candleData.length - 1]?.timestamp,
                cacheAgeMs: tsResult.cacheAgeMs
              });
              proximityValidation = windowCheck.proximity || null;
              if (!windowCheck.canExecute || !windowCheck.proximity) {
                const rejectReason = windowCheck.reason || 'Entry window closed or feed delayed.';
                if (windowCheck.status === 'STALE_FEED') {
                  console.log(`[GEMINI STALE FEED REJECTED] Watcher ID: ${watcher?.id}: ${rejectReason}`);
                } else if (windowCheck.status === 'EXPIRED_LATE_ENTRY') {
                  console.log(`[GEMINI LATE ENTRY REJECTED] Watcher ID: ${watcher?.id}: ${rejectReason}`);
                  if (currentZone.status === 'CONFIRMED') {
                    await closeZoneExecutionWindow(currentZone, rejectReason);
                  }
                } else {
                  console.log(`[GEMINI STOP LOSS TOO WIDE] Watcher ID: ${watcher?.id}: ${rejectReason}`);
                }
                parsedResult.satisfies = false;
                parsedResult.direction = 'NO_TRADE';
                parsedResult.reasoning = rejectReason;
              }
            }

            if (parsedResult.satisfies && parsedResult.direction !== 'NO_TRADE') {
              if (currentZone) {
                (marketStructure as any).markedZone = currentZone;
              }
              const candidateSl = proximityValidation?.stopLoss || parsedResult.stopLoss;
              const candidateBasis = proximityValidation?.stopLossBasis || parsedResult.stopLossBasis;
              const slResult = validateAndResolveStopLoss(
                signalDir,
                entry,
                candidateSl,
                candidateBasis,
                marketStructure
              );

              if (slResult.isSlTooWide) {
                const slDistPips = Math.abs(entry - slResult.stopLoss) / pipSize;
                analysis = {
                  signal: 'NO_TRADE',
                  confidence: 0,
                  entryPrice: null,
                  stopLoss: null,
                  takeProfit: null,
                  riskReward: null,
                  reasoning: [`Structural stop loss distance (${slDistPips.toFixed(1)} pips) exceeds limit for ${selectedTimeframe}.`]
                };
              } else {
                let finalTP = Number(parsedResult.takeProfit);
                const riskDist = Math.abs(entry - slResult.stopLoss);
                const rrRatio = parseRiskRewardRatio(riskRewardStr);
                const isTpValid = !isNaN(finalTP) && finalTP > 0 &&
                  (signalDir === 'BUY' ? finalTP > entry : finalTP < entry) &&
                  Math.abs(finalTP - entry) <= (riskDist * rrRatio * 1.35);

                if (!isTpValid) {
                  finalTP = signalDir === 'BUY' ? entry + (riskDist * rrRatio) : entry - (riskDist * rrRatio);
                }

                const geminiConfRecord = normalizeConfidence(parsedResult.confidenceScore, 'gemini', 'Gemini AI Model');
                const finalConfRecord = normalizeConfidence(geminiConfRecord.normalized, 'final_trade', 'Executable Signal');

                console.log(`[Gemini Decision]
Required: YES
Status: APPROVED
Direction: ${signalDir}
Confidence: ${geminiConfRecord.normalized}%
Fallback: NO_TRADE`.trim());

                console.log(`[TP Analysis]
Direction: ${signalDir}
Entry: ${entry}
SL: ${slResult.stopLoss}
TP1: ${finalTP}
TP2: ${parsedResult.tp2 ?? 'N/A'}
TP3: ${parsedResult.tp3 ?? 'N/A'}
TP Basis: ${parsedResult.stopLossBasis || 'Market Structure Target'}`);

                analysis = {
                  signal: signalDir,
                  confidence: finalConfRecord.normalized,
                  entryPrice: entry,
                  stopLoss: slResult.stopLoss,
                  stopLossBasis: slResult.stopLossBasis,
                  structuralLevel: slResult.structuralLevel,
                  takeProfit: finalTP,
                  tp1: parsedResult.tp1 || finalTP,
                  tp2: parsedResult.tp2 || null,
                  tp3: parsedResult.tp3 || null,
                  riskReward: riskRewardStr,
                  reasoning: [parsedResult.reasoning || "Satisfies strategy rules and Gemini validation."]
                };
              }
            } else {
              analysis = {
                signal: 'NO_TRADE',
                confidence: 0,
                entryPrice: null,
                stopLoss: null,
                takeProfit: null,
                riskReward: null,
                reasoning: [parsedResult?.reasoning || "Setup rejected due to late entry or excessive stop loss width."]
              };
            }
        } else {
            console.log(`[Gemini Decision]
Required: YES
Status: REJECTED
Direction: NO_TRADE
Confidence: 0%
Fallback: NO_TRADE`.trim());

            analysis = {
              signal: 'NO_TRADE',
              confidence: 0,
              entryPrice: null,
              stopLoss: null,
              takeProfit: null,
              riskReward: null,
              reasoning: [parsedResult?.reasoning || "Gemini evaluated setup as NO_TRADE or unsatisfied."]
            };
          }
        } catch (gemErr: any) {
          console.warn(`[Gemini Validation Error]: Rejecting trade due to Gemini failure:`, sanitizeErrorMessage(gemErr));

          const { profileStatus, diagnosticStatus, cleanErrorMessage } = classifyAndRedactGeminiError(gemErr);

          console.log(`[Gemini Key Resolution]
User ID: ${userId}
Watcher ID: ${watcher?.id || 'manual-scan'}
Key Source: user_api_keys
Key Present: YES
Key Redacted: ${keyRes.keyRedacted}
Status: ${diagnosticStatus}`);

          console.log(`[Gemini Decision]
Required: YES
Status: ${diagnosticStatus}
Direction: NO_TRADE
Confidence: 0%
Fallback: NO_TRADE`.trim());

          await supabase.from("profiles").update({
            gemini_status: profileStatus,
            gemini_last_error: cleanErrorMessage,
            gemini_last_checked: new Date().toISOString(),
            updated_at: new Date().toISOString()
          }).eq("id", userId);

          analysis = {
            signal: 'NO_TRADE',
            confidence: 0,
            entryPrice: null,
            stopLoss: null,
            takeProfit: null,
            riskReward: null,
            reasoning: [`Gemini API call failed (${diagnosticStatus}): ${cleanErrorMessage}`]
          };
          if (geminiStart > 0) {
            geminiDuration = Date.now() - geminiStart;
          }
        }
        }
      }
    } else {
      // Gemini NOT required! Check recommendation
      if (recommendation === 'FAIL' || recommendation === 'AMBIGUOUS' || !passesDeterministicGate) {
        console.log(`[Decision Engine] Recommendation is ${recommendation} (Passes Gate: ${passesDeterministicGate}). Forcing NO_TRADE without Gemini approval.`);
        const isNoZone = !currentZone;
        const failedMandatory = decisionResult.failed_mandatory_rules || [];
        const isSupplyDemandFailure = failedMandatory.includes('Supply and Demand') || failedMandatory.includes('Order Block') || failedMandatory.includes('Unmitigated Zone');
        
        const userFacingReason = (isNoZone || isSupplyDemandFailure)
          ? "No distinct zone identified."
          : (decisionResult.no_trade_reason || decisionResult.explanation || "Setup does not satisfy strategy requirements.");

        analysis = {
          signal: 'NO_TRADE',
          confidence: 0,
          entryPrice: null,
          stopLoss: null,
          takeProfit: null,
          riskReward: null,
          reasoning: [userFacingReason]
        };
      } else {
        console.log(`[Decision Engine] Recommendation is ${recommendation}. Evaluating local strategy engine.`);
        const mappedParsedStrategy: ParsedStrategy = {
          indicators: [],
          emaValues: compiledStrategy.compiled_rules?.ema?.periods || [],
          rsiThresholds: {
            overbought: compiledStrategy.compiled_rules?.rsi?.overbought,
            oversold: compiledStrategy.compiled_rules?.rsi?.oversold
          },
          bos: compiledStrategy.compiled_rules?.bos,
          choch: compiledStrategy.compiled_rules?.choch,
          liquiditySweep: compiledStrategy.compiled_rules?.liquidity_sweep,
          fairValueGap: compiledStrategy.compiled_rules?.fair_value_gap,
          session: compiledStrategy.compiled_rules?.session?.[0],
          timeframe: compiledStrategy.compiled_rules?.timeframes?.[0],
          minimumRiskReward: compiledStrategy.compiled_rules?.risk_reward?.min_ratio
        };
        const activeZoneDir = currentZone?.direction;
        let localAnalysis = analyzeMarket(closedCandles, mappedParsedStrategy, activeZoneDir);
        const isZoneRejectionConfirmed = Boolean(
          currentZone && (currentZone.status === 'CONFIRMED' || lastZoneEval?.isRejected || (lastZoneEval as any)?.isConfirmed)
        );
        if (currentZone && isZoneRejectionConfirmed) {
          const signalDir = currentZone.direction;
          const entry = activeCurrentPrice || candleData[candleData.length - 1]?.close;
          const windowCheck = assessExecutionWindow({
            direction: signalDir,
            currentPrice: entry,
            zone: currentZone,
            timeframe: selectedTimeframe,
            symbol: symbol || watcher?.pair || 'EURUSD',
            atr: marketStructure?.volatilityInformation?.atr,
            candleTimestamp: candleData[candleData.length - 1]?.timestamp,
            cacheAgeMs: tsResult.cacheAgeMs
          });

          if (!windowCheck.canExecute || !windowCheck.proximity) {
            const rejectReason = windowCheck.reason || 'Entry window closed or feed delayed.';
            console.log(`[LOCAL ENGINE REJECT] Watcher ID: ${watcher?.id}: ${rejectReason}`);
            if (windowCheck.shouldExpireZone) {
              await closeZoneExecutionWindow(currentZone, rejectReason);
            }
            localAnalysis = {
              signal: 'NO_TRADE',
              confidence: 0,
              entryPrice: null,
              stopLoss: null,
              takeProfit: null,
              riskReward: null,
              reasoning: [rejectReason]
            } as any;
          } else {
            const proximityValidation = windowCheck.proximity;
            const sl = proximityValidation.stopLoss;
            const risk = Math.abs(entry - sl);
            const rr = parseRiskRewardRatio(riskRewardStr);
            const priceDecimals = entry >= 1000 ? 2 : entry >= 10 ? 3 : 5;
            const tp = Number((signalDir === 'BUY' ? entry + (risk * rr) : entry - (risk * rr)).toFixed(priceDecimals));
            localAnalysis = {
              signal: signalDir,
              confidence: Math.max(localAnalysis?.confidence || 0, 85),
              entryPrice: entry,
              stopLoss: sl,
              takeProfit: tp,
              riskReward: rr,
              stopLossBasis: proximityValidation.stopLossBasis,
              structuralLevel: proximityValidation.structuralLevel,
              reasoning: [`[Break & Retest Confirmation] Price tapped marked ${currentZone.type} [${typeof currentZone.low === 'number' ? currentZone.low.toFixed(5) : '0.00000'} - ${typeof currentZone.high === 'number' ? currentZone.high.toFixed(5) : '0.00000'}] and confirmed retest in ${signalDir} direction while holding tight structural Stop Loss (${typeof sl === 'number' ? sl.toFixed(5) : '0.00000'}).`]
            } as any;
          }
        } else if (currentZone) {
          localAnalysis = {
            signal: 'NO_TRADE',
            confidence: 0,
            entryPrice: null,
            stopLoss: null,
            takeProfit: null,
            riskReward: null,
            reasoning: [`Zone [${currentZone.low} - ${currentZone.high}] tapped; awaiting rejection confirmation before entering trade.`]
          } as any;
        } else if (localAnalysis && (localAnalysis.signal === 'BUY' || localAnalysis.signal === 'SELL')) {
          const entry = activeCurrentPrice || localAnalysis.entryPrice || candleData[candleData.length - 1]?.close || 0;
          const slResult = calculateStructuralStopLoss(
            localAnalysis.signal as 'BUY' | 'SELL',
            entry,
            marketStructure
          );
          if (slResult.isSlTooWide) {
            const slDistPips = Math.abs(entry - slResult.stopLoss) / pipSize;
            localAnalysis = {
              signal: 'NO_TRADE',
              confidence: 0,
              entryPrice: null,
              stopLoss: null,
              takeProfit: null,
              riskReward: null,
              reasoning: [`Structural stop loss distance (${slDistPips.toFixed(1)} pips) exceeds limit for ${selectedTimeframe}. Setup rejected.`]
            } as any;
          } else {
            const riskDist = Math.abs(entry - slResult.stopLoss);
            const rrRatio = parseRiskRewardRatio(riskRewardStr);
            const priceDecimals = entry >= 1000 ? 2 : entry >= 10 ? 3 : 5;
            localAnalysis.entryPrice = entry;
            localAnalysis.stopLoss = slResult.stopLoss;
            (localAnalysis as any).stopLossBasis = slResult.stopLossBasis;
            (localAnalysis as any).structuralLevel = slResult.structuralLevel;
            localAnalysis.takeProfit = Number((localAnalysis.signal === 'BUY'
              ? entry + (riskDist * rrRatio)
              : entry - (riskDist * rrRatio)).toFixed(priceDecimals));
          }
        }
        analysis = localAnalysis;
      }
    }

    if (requiresGemini && !usedFallback) {
      if (analysis.signal !== 'BUY' && analysis.signal !== 'SELL') {
        console.log(`[Safety Invariant] Gemini required. Executed: ${geminiCalled ? 'YES' : 'NO'}, Final Signal reset to NO_TRADE.`);
        analysis = {
          signal: 'NO_TRADE',
          confidence: 0,
          entryPrice: null,
          stopLoss: null,
          takeProfit: null,
          riskReward: null,
          reasoning: analysis.reasoning?.length ? analysis.reasoning : ['Gemini required but did not produce valid BUY or SELL decision.']
        };
      }
    }

    // Opposing-Zone Target Obstruction Check + Quality Gate Check (75% baseline)
    if (analysis.signal === 'BUY' || analysis.signal === 'SELL') {
      const minRequiredRr = Math.min(1.5, parseRiskRewardRatio(riskRewardStr));
      const obstructionCheck = checkOpposingStructureForTarget({
        direction: analysis.signal,
        entryPrice: Number(analysis.entryPrice) || activeCurrentPrice,
        stopLoss: Number(analysis.stopLoss),
        takeProfit: Number(analysis.takeProfit),
        minRr: minRequiredRr,
        marketStructure,
        opposingZones: zoneDiscovery?.candidates || [],
        atr: marketStructure?.volatilityInformation?.atr
      });
      if (!obstructionCheck.valid) {
        console.log(`[Opposing Structure] Signal rejected for ${symbol}: ${obstructionCheck.reason}`);
        analysis.signal = 'NO_TRADE';
        analysis.reasoning = [`Target Obstruction REJECT: ${obstructionCheck.reason}`];
      }
    }

    let qualityResult: any = null;
    if (analysis.signal === 'BUY' || analysis.signal === 'SELL') {
      const sigRisk = analysis.stopLoss && analysis.entryPrice ? Math.abs(Number(analysis.entryPrice) - Number(analysis.stopLoss)) : 0;
      const sigReward = analysis.takeProfit && analysis.entryPrice ? Math.abs(Number(analysis.takeProfit) - Number(analysis.entryPrice)) : 0;
      const sigRr = sigRisk > 0 ? sigReward / sigRisk : 0;
      qualityResult = evaluateQualityGate({
        ruleScore: ruleDecisionScore,
        marketStructure: marketStructure,
        mandatoryRulesPassed: decisionResult.mandatory_rules_passed ?? true,
        geminiApproved: geminiCalled ? geminiSucceeded : undefined,
        geminiRequired: requiresGemini && !usedFallback,
        direction: analysis.signal,
        slValid: Boolean(analysis.stopLoss) && sigRisk > 0,
        tpValid: Boolean(analysis.takeProfit) && sigReward > 0,
        rrValid: sigRr >= 1.49,
        minQualityThreshold: 75,
        historicalProbability: histResult?.historical_probability || 50,
        ruleDetails: decisionResult.rule_details
      });

      if (!qualityResult.passed) {
        console.log(`[Signal Quality] Signal rejected by Quality Gate for ${symbol}: ${qualityResult.reason} (Score: ${qualityResult.qualityScore})`);
        analysis.signal = 'NO_TRADE';
        analysis.reasoning = [`Quality Gate REJECT: ${qualityResult.reason}`];
      }
    }

    // Adaptive Learning Evaluation (Stage 3B) & Adaptive Quality Requirement (Stage 3C)
    let adaptiveResult: any = null;
    let adaptiveReq: any = null;
    let executionResult: any = null;
    let calibrationResult: any = null;
    let governorResult: any = null;

    if (analysis.signal === 'BUY' || analysis.signal === 'SELL') {
      try {
        const completedTrades = await fetchCompletedTradesForAdaptiveLearning(supabase, userId);
        adaptiveResult = evaluateAdaptiveLearning({
          pair: symbol,
          timeframe: selectedTimeframe,
          setup: compiledStrategy?.strategy_mode || 'HYBRID',
          direction: analysis.signal,
          marketRegime: analysis.regime || 'UNKNOWN',
          completedTrades
        });

        adaptiveReq = calculateAdaptiveQualityRequirement({
          baseThreshold: 75,
          classification: adaptiveResult.classification,
          tier: adaptiveResult.tier,
          expectancyR: adaptiveResult.expectancyR,
          recentExpectancyR: adaptiveResult.recentExpectancyR,
          sampleSize: adaptiveResult.sampleSize
        });

        console.log(`
[Adaptive Quality]
Requested: ${symbol} + ${selectedTimeframe} + ${compiledStrategy?.strategy_mode || 'HYBRID'} + ${analysis.signal} + ${analysis.regime || 'UNKNOWN'}
Specific Sample: ${adaptiveResult.sampleSize}
Fallback: ${adaptiveResult.fallbackLevelUsed}
Classification: ${adaptiveResult.classification}
Expectancy: ${typeof adaptiveResult?.expectancyR === 'number' && Number.isFinite(adaptiveResult.expectancyR) ? adaptiveResult.expectancyR.toFixed(2) : '0.00'}R
Recent Expectancy: ${typeof adaptiveResult?.recentExpectancyR === 'number' && Number.isFinite(adaptiveResult.recentExpectancyR) ? adaptiveResult.recentExpectancyR.toFixed(2) : '0.00'}R
Base Quality: ${analysis.confidence}%
Adaptive Requirement: ${adaptiveReq.minRequired}%
Reason: ${adaptiveReq.reason}
        `.trim());

        if (adaptiveResult.decision === 'REJECT') {
          console.log(`[Adaptive Learning] REJECTED signal for ${symbol} (${analysis.signal}): ${adaptiveResult.reason}`);
          analysis.signal = 'NO_TRADE';
          if (analysis.reasoning) {
            if (Array.isArray(analysis.reasoning)) {
              analysis.reasoning.push(`Adaptive Learning REJECT: ${adaptiveResult.explanation}`);
            } else {
              analysis.reasoning = [analysis.reasoning, `Adaptive Learning REJECT: ${adaptiveResult.explanation}`];
            }
          } else {
            analysis.reasoning = [`Adaptive Learning REJECT: ${adaptiveResult.explanation}`];
          }
        } else if (adaptiveResult.decision === 'RESTRICT') {
          console.log(`[Adaptive Learning] RESTRICT active for ${symbol} (${analysis.signal}): ${adaptiveResult.reason}`);
          if (analysis.confidence < 85) {
            console.log(`[Adaptive Learning] Rejecting ${symbol} under RESTRICT decision because confidence (${analysis.confidence}%) is below strict 85% threshold.`);
            analysis.signal = 'NO_TRADE';
          }
        } else if (analysis.confidence < adaptiveReq.minRequired) {
          console.log(`[Adaptive Quality] REJECTED signal for ${symbol}: Quality score (${analysis.confidence}%) < adaptive requirement (${adaptiveReq.minRequired}%)`);
          analysis.signal = 'NO_TRADE';
          const qualMsg = `[Adaptive Quality] Historical configuration deterioration requires stronger confluence (Score ${analysis.confidence}% < ${adaptiveReq.minRequired}%).`;
          if (analysis.reasoning) {
            if (Array.isArray(analysis.reasoning)) {
              analysis.reasoning.push(qualMsg);
            } else {
              analysis.reasoning = [analysis.reasoning, qualMsg];
            }
          } else {
            analysis.reasoning = [qualMsg];
          }
        }

        // Adaptive Execution Timing (Stage 3D)
        if (analysis.signal === 'BUY' || analysis.signal === 'SELL') {
          try {
            executionResult = evaluateAdaptiveExecution({
              pair: symbol,
              timeframe: selectedTimeframe,
              setup: compiledStrategy?.strategy_mode || 'HYBRID',
              direction: analysis.signal,
              marketRegime: analysis.regime || 'UNKNOWN',
              entryPrice: analysis.entryPrice,
              structurePrice: analysis.structurePrice || analysis.sl,
              atr: analysis.atr,
              completedTrades,
              adaptiveQuality: adaptiveResult,
              riskGovernor: governorResult
            });

            if (executionResult.status === 'WAIT') {
              console.log(`[Adaptive Execution] WAIT state triggered for ${symbol}: ${executionResult.explanation}`);
              analysis.signal = 'NO_TRADE';
              const waitMsg = `[Adaptive Execution] WAIT: Sub-optimal execution timing (${executionResult.timingQuality}). ${executionResult.reasonCodes.join(', ')}`;
              if (analysis.reasoning) {
                if (Array.isArray(analysis.reasoning)) {
                  analysis.reasoning.push(waitMsg);
                } else {
                  analysis.reasoning = [analysis.reasoning, waitMsg];
                }
              } else {
                analysis.reasoning = [waitMsg];
              }
            } else if (executionResult.status === 'NO_TRADE') {
              console.log(`[Adaptive Execution] NO_TRADE triggered for ${symbol}: ${executionResult.explanation}`);
              analysis.signal = 'NO_TRADE';
              const rejMsg = `[Adaptive Execution] REJECT: Poor execution timing / entry chasing protection (${executionResult.reasonCodes.join(', ')}).`;
              if (analysis.reasoning) {
                if (Array.isArray(analysis.reasoning)) {
                  analysis.reasoning.push(rejMsg);
                } else {
                  analysis.reasoning = [analysis.reasoning, rejMsg];
                }
              } else {
                analysis.reasoning = [rejMsg];
              }
            }
          } catch (execErr) {
            console.error('[Adaptive Execution Error] Failed to evaluate adaptive execution timing in manual scan:', execErr);
          }
        }
      } catch (adaptErr) {
        console.error('[Adaptive Quality Error] Failed to evaluate adaptive quality requirement in manual scan:', adaptErr);
      }
    }

    // Closed-Loop Strategy Calibration (Stage 3G)
    if (analysis.signal === 'BUY' || analysis.signal === 'SELL') {
      try {
        const completedTrades = await fetchCompletedTradesForAdaptiveLearning(supabase, userId);
        calibrationResult = evaluateClosedLoopCalibration({
          userId,
          pair: symbol,
          timeframe: selectedTimeframe,
          setup: compiledStrategy?.strategy_mode || 'HYBRID',
          direction: analysis.signal,
          marketRegime: analysis.regime || 'UNKNOWN',
          confidence: analysis.confidence,
          qualityScore: analysis.confidence,
          executionScore: 80,
          expectedRR: parseRiskRewardRatio(riskRewardStr),
          completedTrades
        });

        console.log(`[Closed-Loop Calibration] Action: ${calibrationResult.recommendedAction}, Evidence: ${calibrationResult.evidenceLevel}, Trades: ${calibrationResult.tradeCount}, Reliability: ${calibrationResult.overallReliability}`);

        if (calibrationResult.recommendedAction === 'NO_TRADE') {
          console.log(`[Closed-Loop Calibration] REJECTED signal for ${symbol} (${analysis.signal}): ${calibrationResult.explanation}`);
          analysis.signal = 'NO_TRADE';
          const calibMsg = `[Closed-Loop Calibration] NO_TRADE: ${calibrationResult.explanation}`;
          if (analysis.reasoning) {
            if (Array.isArray(analysis.reasoning)) {
              analysis.reasoning.push(calibMsg);
            } else {
              analysis.reasoning = [analysis.reasoning, calibMsg];
            }
          } else {
            analysis.reasoning = [calibMsg];
          }
        } else if (calibrationResult.recommendedAction === 'RESTRICT') {
          if (analysis.confidence < 80) {
            console.log(`[Closed-Loop Calibration] Rejecting ${symbol} under RESTRICT recommendation because confidence (${analysis.confidence}%) < 80% threshold.`);
            analysis.signal = 'NO_TRADE';
          }
        } else if (calibrationResult.recommendedAction === 'SELECTIVE') {
          if (analysis.confidence < 70) {
            console.log(`[Closed-Loop Calibration] Rejecting ${symbol} under SELECTIVE recommendation because confidence (${analysis.confidence}%) < 70% threshold.`);
            analysis.signal = 'NO_TRADE';
          }
        }
      } catch (calibErr) {
        console.error('[Closed-Loop Calibration Error] Failed to evaluate closed-loop calibration in manual scan:', calibErr);
      }
    }

    // Equity-Aware Learning & Risk Governor Evaluation (using authoritative Daily P&L & configured Max Daily Loss)
    if (analysis.signal === 'BUY' || analysis.signal === 'SELL') {
      try {
        const completedTrades = await fetchUserCompletedTrades(supabase, userId);
        const equityMetrics = computeEquityAnalytics(completedTrades);
        const dailyPnL = preScanDailyLoss.dailyPnl;
        const equityState = deriveEquityState(accountSize, equityMetrics);
        
        governorResult = evaluateRiskGovernor({
          metrics: equityMetrics,
          equityState: {
            ...equityState,
            dailyPnL,
            maxDailyLossAmount: accountConfig.maxDailyLossAmount
          },
          candidate: {
            pair: symbol,
            timeframe: selectedTimeframe,
            strategySetup: compiledStrategy?.strategy_mode || 'DEFAULT',
            qualityScore: analysis.confidence,
            confidence: analysis.confidence
          }
        });

        if (governorResult.status === 'NO_TRADE') {
          console.log(`[Risk Governor] REJECTED signal for ${symbol}: Governor status is NO_TRADE. Reason: ${governorResult.reasonCodes.join(', ')}`);
          analysis.signal = 'NO_TRADE';
          if (analysis.reasoning) {
            if (Array.isArray(analysis.reasoning)) {
              analysis.reasoning.push(`Risk Governor NO_TRADE: ${governorResult.explanation}`);
            } else {
              analysis.reasoning = [analysis.reasoning, `Risk Governor NO_TRADE: ${governorResult.explanation}`];
            }
          } else {
            analysis.reasoning = [`Risk Governor NO_TRADE: ${governorResult.explanation}`];
          }
        } else if (governorResult.status === 'RESTRICTED_SELECTIVITY') {
          console.log(`[Risk Governor] RESTRICTED_SELECTIVITY active for ${symbol}. Reason: ${governorResult.reasonCodes.join(', ')}`);
          if (analysis.confidence < 80) {
            console.log(`[Risk Governor] Rejecting ${symbol} under RESTRICTED_SELECTIVITY because confidence (${analysis.confidence}%) is below strict 80% threshold.`);
            analysis.signal = 'NO_TRADE';
          }
        }
      } catch (govErr: any) {
        console.error('[Risk Governor Error] Failing closed for manual scan:', sanitizeErrorMessage(govErr));
        analysis.signal = 'NO_TRADE';
        analysis.reasoning = [`Risk Governor failed closed: ${sanitizeErrorMessage(govErr)}`];
      }
    }

    let riskResult = { accepted: false, skipReason: "No trade setup" };
    let posSizeResult: any = null;

    let preSizingPropMarketQuality: any = undefined;
    if (analysis.signal !== 'NO_TRADE' && analysis.confidence >= 70) {
      const executedPrice = Number(candleData[candleData.length - 1]?.close) || Number(analysis.entryPrice) || 0;
      let effectiveRiskPercentage = riskPercentage;
      if (accountConfig.accountType === 'prop') {
        preSizingPropMarketQuality = {
          qualityScore: analysis.confidence,
          ruleScore: decisionResult?.decision_score,
          htfAligned: Boolean(marketStructure?.htfBiasAligned),
          spreadOk: true,
          newsClear: true,
          hasStrongConfluence: Boolean(analysis.confidence >= 88 && marketStructure?.htfBiasAligned),
          hasFreshValidSetup: true
        };
        const preSizePropRisk = await authorizePropFirmTradeRisk({
          supabase,
          userId,
          rawAccountType: prefsRecord?.account_type || 'prop',
          watcherId: watcher.id,
          symbol,
          strategyKey: watcher.strategy_id || compiledStrategy?.strategy_mode || null,
          proposedTradeRisk: 0,
          reserveSlot: false,
          currentMarketPrice: executedPrice,
          marketPricesBySymbol: { [symbol]: executedPrice },
          propFirmSettings: accountConfig.propFirmSettings,
          marketQuality: preSizingPropMarketQuality
        });
        if (!preSizePropRisk.allowed) {
          console.warn(`[PROP FIRM PRE-SIZING REJECT] Manual Scan - Watcher ${watcher.id} (${symbol}): ${preSizePropRisk.reason}`);
          analysis.signal = 'NO_TRADE';
          (analysis as any).accepted = false;
          (analysis as any).skipReason = preSizePropRisk.reason;
          riskResult = { accepted: false, skipReason: preSizePropRisk.reason };
        } else if (Number.isFinite(preSizePropRisk.permittedRiskPct) && preSizePropRisk.permittedRiskPct > 0) {
          effectiveRiskPercentage = Math.min(riskPercentage, preSizePropRisk.permittedRiskPct);
        }
      }

      if (analysis.signal !== 'NO_TRADE') {
        posSizeResult = calculatePositionSize({
          accountSize: accountSize,
          riskPercentage: effectiveRiskPercentage,
          entryPrice: Number(analysis.entryPrice) || 0,
          executedEntry: executedPrice,
          stopLoss: Number(analysis.stopLoss) || 0,
          takeProfit: analysis.takeProfit ? Number(analysis.takeProfit) : undefined,
          geminiTp: analysis.takeProfit ? Number(analysis.takeProfit) : undefined,
          symbol: symbol,
          direction: analysis.signal,
          riskRewardStr: riskRewardStr,
          positionMode: positionMode,
          preferredLotSize: preferredLotSize,
          accountType: accountConfig.accountType,
          firmName: accountConfig.firmName,
          accountPhase: accountConfig.accountPhase,
          configSource: accountConfig.configSource
        });
      }

      if (posSizeResult) {
        console.log(`
[Trade Risk]
Direction: ${analysis.signal}
Entry: ${posSizeResult.entryPrice}
SL: ${posSizeResult.stopLoss}
TP: ${posSizeResult.takeProfit}
SL Basis: ${analysis.stopLossBasis || 'STRUCTURAL'}
Structural Level: ${analysis.structuralLevel !== null && analysis.structuralLevel !== undefined ? analysis.structuralLevel : 'N/A'}
Stop Distance: ${posSizeResult?.stopDistance !== undefined && posSizeResult?.stopDistance !== null ? Number(posSizeResult.stopDistance).toFixed(5) : '0.00000'}
Risk Amount: ${posSizeResult?.riskAmount !== undefined && posSizeResult?.riskAmount !== null ? Number(posSizeResult.riskAmount).toFixed(2) : '0.00'}
Required Lot: ${posSizeResult?.exactLotSize ?? '0.01'}
Minimum Lot: ${posSizeResult?.minLot ?? '0.01'}
Executable Lot: ${posSizeResult?.accepted ? posSizeResult?.calculatedLotSize : 'NONE'}
Theoretical Expected Loss: ${posSizeResult?.expectedLossAtRequiredLot !== undefined && posSizeResult?.expectedLossAtRequiredLot !== null ? Number(posSizeResult.expectedLossAtRequiredLot).toFixed(2) : '0.00'}
Minimum Lot Expected Loss: ${posSizeResult?.expectedLossAtMinLot !== undefined && posSizeResult?.expectedLossAtMinLot !== null ? Number(posSizeResult.expectedLossAtMinLot).toFixed(2) : '0.00'}
Expected Loss: ${posSizeResult?.accepted ? (posSizeResult?.expectedLoss !== undefined && posSizeResult?.expectedLoss !== null ? Number(posSizeResult.expectedLoss).toFixed(2) : '0.00') : (posSizeResult?.expectedLossAtRequiredLot !== undefined && posSizeResult?.expectedLossAtRequiredLot !== null ? Number(posSizeResult.expectedLossAtRequiredLot).toFixed(2) : '0.00')}
Accepted: ${posSizeResult?.accepted ? 'YES' : 'NO'}
${analysis.stopLossBasis === 'ATR_FALLBACK' ? `ATR: ${marketStructure?.volatilityInformation?.atr !== undefined && marketStructure?.volatilityInformation?.atr !== null ? Number(marketStructure.volatilityInformation.atr).toFixed(5) : '0.00000'}\nATR Multiplier: 1.5` : ''}
`.trim());
        riskResult = {
          accepted: posSizeResult.accepted,
          skipReason: posSizeResult.skipReason
        };

        analysis.entryPrice = posSizeResult.entryPrice;
        analysis.stopLoss = posSizeResult.stopLoss;
        analysis.takeProfit = posSizeResult.takeProfit;
        analysis.riskReward = parseRiskRewardRatio(riskRewardStr);
        (analysis as any).riskRewardStr = riskRewardStr;
        (analysis as any).accepted = posSizeResult.accepted;
        (analysis as any).skipReason = posSizeResult.skipReason;
        (analysis as any).lotSize = posSizeResult.calculatedLotSize;
        (analysis as any).riskAmount = posSizeResult.riskAmount;
        (analysis as any).expectedLoss = posSizeResult.expectedLoss;
        (analysis as any).expectedProfit = posSizeResult.expectedProfit;
        (analysis as any).lotType = posSizeResult.lotType;

        if (!posSizeResult.accepted) {
          console.log(`[Risk Validation Failed - Trade Skipped] ${posSizeResult.skipReason}`);
          analysis.signal = 'NO_TRADE';
        } else {
          const proposedRiskDollar =
            typeof posSizeResult?.expectedLoss === 'number' &&
            Number.isFinite(posSizeResult.expectedLoss) &&
            posSizeResult.expectedLoss > 0
              ? posSizeResult.expectedLoss
              : (typeof posSizeResult?.riskAmount === 'number' ? posSizeResult.riskAmount : 0);

          const postSizeDailyLoss = await evaluateAndEnforceDailyLossGate({
            supabase,
            userId,
            accountConfig,
            proposedTradeRisk: proposedRiskDollar,
            reserveSlot: false,
            currentMarketPriceBySymbol: { [symbol]: executedPrice },
            sendTelegramFn: sendTelegramMessage
          });

          if (!postSizeDailyLoss.allowed) {
            console.warn(`[DAILY LOSS BUDGET REJECT] Manual Scan - Watcher ${watcher.id} (${symbol}): ${postSizeDailyLoss.reason}`);
            analysis.signal = 'NO_TRADE';
            (analysis as any).accepted = false;
            (analysis as any).skipReason = postSizeDailyLoss.reason;
            (analysis as any).dailyLossLocked = postSizeDailyLoss.locked;
            riskResult = { accepted: false, skipReason: postSizeDailyLoss.reason };
          }
        }
      }
    }

    // === AUTHORITATIVE HIGH SPREAD PROTECTION GATE ===
    let spreadGateOutcome: HighSpreadGateOutcome | null = null;
    if (analysis.signal === 'BUY' || analysis.signal === 'SELL') {
      const scanPriceHint =
        Number(candleData[candleData.length - 1]?.close) || Number(analysis.entryPrice) || undefined;
      spreadGateOutcome = await evaluateHighSpreadGate({
        userId,
        watcherId: watcher.id,
        symbol,
        prefsRecord,
        priceHint: scanPriceHint
      });

      if (!spreadGateOutcome.allowed) {
        const gateReason =
          spreadGateOutcome.userMessage ||
          spreadGateOutcome.auditRecord?.reason ||
          'Blocked by High Spread Protection.';
        console.log(
          `[HIGH SPREAD GATE] Manual Scan - Watcher ID: ${watcher.id} (${symbol}): ${spreadGateOutcome.status} — ${spreadGateOutcome.auditRecord?.reason || gateReason}. Preserving zone and monitoring.`
        );

        analysis.signal = 'NO_TRADE';
        (analysis as any).accepted = false;
        (analysis as any).skipReason = gateReason;
        (analysis as any).spreadGateStatus = spreadGateOutcome.status;
        (analysis as any).spreadEvaluation = spreadGateOutcome.auditRecord;
        riskResult = { accepted: false, skipReason: gateReason };

        // Preserve zone_data / zone_status / activeZonesMemoryMap completely intact!
        try {
          await supabase
            .from("watchers")
            .update({
              last_scan_at: new Date().toISOString(),
              updated_at: new Date().toISOString()
            })
            .eq("id", watcher.id)
            .eq("status", "active");
        } catch (scanTsErr) {
          console.warn('[High Spread Gate] Failed updating last_scan_at:', scanTsErr);
        }

        const scanDurationMs = Date.now() - scanStart;
        try {
          await recordEvaluation(supabase, {
            user_id: userId,
            watcher_id: watcher.id,
            pair: symbol,
            timeframe: selectedTimeframe,
            strategy_mode: compiledStrategy.strategy_mode,
            decision_score: decisionResult.decision_score,
            matched_weight: decisionResult.matched_weight,
            possible_weight: decisionResult.possible_weight,
            recommendation: decisionResult.recommendation,
            mandatory_rules_passed: decisionResult.mandatory_rules_passed,
            matched_rules: decisionResult.matched_rules,
            failed_rules: [...(decisionResult.failed_rules || []), spreadGateOutcome.status],
            gemini_used: geminiCalled,
            gemini_result: geminiTextResult || null,
            trade_sent: false,
            trade_reason: `${spreadGateOutcome.status}: ${gateReason}`,
            scan_duration_ms: scanDurationMs,
            gemini_duration_ms: geminiDuration,
            decision_snapshot: {
              spreadEvaluation: spreadGateOutcome.auditRecord
            }
          });
        } catch (evalErr) {
          console.warn(`[Explainability Engine Warning] Failed to log spread gate evaluation:`, evalErr);
        }

        await logManualBranch('HIGH_SPREAD_GATE', spreadGateOutcome.status, {
          rejectionReason: gateReason,
          finalSignal: 'NO_TRADE',
          decisionScore: decisionResult.decision_score,
          status: 'warning'
        });

        return res.json({
          success: true,
          watcher_id: watcher.id,
          user_id: userId,
          account_type: resolvedAccountType,
          status: spreadGateOutcome.status,
          spreadGateStatus: spreadGateOutcome.status,
          spreadEvaluation: spreadGateOutcome.auditRecord,
          zone: currentZone,
          analysis,
          data: {
            watcher_id: watcher.id,
            user_id: userId,
            account_type: resolvedAccountType,
            pair: symbol,
            signal: analysis.signal,
            confidence: analysis.confidence ?? 0,
            status: spreadGateOutcome.status,
            spreadGateStatus: spreadGateOutcome.status,
            spreadEvaluation: spreadGateOutcome.auditRecord,
            zone: currentZone,
            analysis
          }
        });
      }
    }

    // === ECONOMIC NEWS GATE (Personal & Prop Firm) ===
    let newsGateOutcome: any = null;
    if (analysis.signal === 'BUY' || analysis.signal === 'SELL') {
      const isProp = accountConfig.accountType === 'prop';
      newsGateOutcome = await evaluateEconomicNewsGate({
        accountType: isProp ? 'prop' : 'personal',
        symbol,
        newsRestrictionEnabled: accountConfig.newsRestrictionEnabled,
        bufferBeforeMinutes: accountConfig.newsBufferBeforeMinutes,
        bufferAfterMinutes: accountConfig.newsBufferAfterMinutes,
        supabase
      });

      if (!newsGateOutcome.allowed) {
        const blockReason = newsGateOutcome.blockReason || (isProp ? 'PROP_FIRM_NEWS_RESTRICTION' : 'PERSONAL_NEWS_RESTRICTION');
        analysis.signal = 'NO_TRADE';
        (analysis as any).accepted = false;
        (analysis as any).skipReason = blockReason;
        riskResult = { accepted: false, skipReason: blockReason };
        const newsMsg = `[EconomicNewsGate] ${blockReason}`;
        if (analysis.reasoning) {
          if (Array.isArray(analysis.reasoning)) {
            analysis.reasoning.push(newsMsg);
          } else {
            analysis.reasoning = [analysis.reasoning, newsMsg];
          }
        } else {
          analysis.reasoning = [newsMsg];
        }
      }
    }

    // === PROP FIRM V1 — PHASE 3: LIVE PROP FIRM RULE ENGINE GATE ===
    let propFirmGateOutcome: WatcherPropFirmGateResult | null = null;
    if (analysis.signal === 'BUY' || analysis.signal === 'SELL') {
      const proposedTradeRisk =
        typeof posSizeResult?.expectedLoss === 'number' &&
        Number.isFinite(posSizeResult.expectedLoss) &&
        posSizeResult.expectedLoss > 0
          ? posSizeResult.expectedLoss
          : (typeof posSizeResult?.riskAmount === 'number' ? posSizeResult.riskAmount : NaN);

      const currentScanPrice =
        Number(candleData[candleData.length - 1]?.close) || Number(analysis.entryPrice) || null;

      propFirmGateOutcome = await evaluateWatcherPropFirmGate({
        supabase,
        userId,
        watcherId: watcher.id,
        symbol,
        strategyKey: watcher.strategy_id || compiledStrategy?.strategy_mode || null,
        rawAccountType: prefsRecord?.account_type,
        proposedTradeRisk,
        currentMarketPrice: currentScanPrice,
        propFirmSettings: accountConfig.propFirmSettings,
        enforceAdaptiveRisk: true,
        reserveSlot: false,
        marketQuality: preSizingPropMarketQuality
      });

      if (!propFirmGateOutcome.allowed) {
        const propBlockReason = propFirmGateOutcome.blockReason || 'Blocked by Prop Firm Rule Engine.';
        analysis.signal = 'NO_TRADE';
        (analysis as any).accepted = false;
        (analysis as any).skipReason = propBlockReason;
        riskResult = { accepted: false, skipReason: propBlockReason };
        const propMsg = `[PropFirmGate] ${propBlockReason}`;
        if (analysis.reasoning) {
          if (Array.isArray(analysis.reasoning)) {
            analysis.reasoning.push(propMsg);
          } else {
            analysis.reasoning = [analysis.reasoning, propMsg];
          }
        } else {
          analysis.reasoning = [propMsg];
        }
      }
    }

    const candidateTradeId = `TR-${watcher.id}-${Date.now()}`;
    const gatesList: DecisionGateResult[] = [
      {
        gate: 'MARKET_DATA',
        status: candleData && candleData.length > 0 ? 'PASS' : 'REJECT',
        reasonCode: candleData && candleData.length > 0 ? 'MARKET_DATA_VALID' : 'MARKET_DATA_EMPTY',
        reason: candleData && candleData.length > 0 ? 'Market candle data received and valid' : 'Market data missing or empty',
        timestamp: new Date().toISOString()
      },
      {
        gate: 'STRATEGY',
        status: (passesDeterministicGate && (recommendation as string) !== 'FAIL') ? 'PASS' : 'REJECT',
        reasonCode: (passesDeterministicGate && (recommendation as string) !== 'FAIL') ? 'STRATEGY_PASSED' : 'STRATEGY_FAILED',
        reason: decisionResult.explanation || `Strategy recommendation: ${recommendation}`,
        timestamp: new Date().toISOString()
      },
      {
        gate: 'GEMINI',
        status: !requiresGemini ? 'NOT_EVALUATED' : (geminiSucceeded ? 'PASS' : 'REJECT'),
        reasonCode: !requiresGemini ? 'NOT_EVALUATED' : (geminiSucceeded ? 'GEMINI_PASSED' : 'GEMINI_REJECTED'),
        reason: !requiresGemini ? 'Gemini AI verification not required' : (geminiSucceeded ? 'Gemini AI confirmed trade setup' : 'Gemini AI rejected or unavailable'),
        timestamp: new Date().toISOString()
      },
      {
        gate: 'QUALITY',
        status: qualityResult ? (qualityResult.passed ? 'PASS' : 'REJECT') : 'NOT_EVALUATED',
        reasonCode: qualityResult ? (qualityResult.passed ? 'QUALITY_PASSED' : 'QUALITY_REJECTED') : 'NOT_EVALUATED',
        reason: qualityResult?.reason || 'Quality gate validation',
        timestamp: new Date().toISOString()
      },
      {
        gate: 'ADAPTIVE_LEARNING',
        status: adaptiveResult ? (adaptiveResult.decision === 'REJECT' ? 'REJECT' : 'PASS') : 'NOT_EVALUATED',
        reasonCode: adaptiveResult ? (adaptiveResult.decision === 'REJECT' ? 'ADAPTIVE_LEARNING_REJECT' : 'ADAPTIVE_LEARNING_PASS') : 'NOT_EVALUATED',
        reason: adaptiveResult?.reason || 'Adaptive historical learning evaluation',
        timestamp: new Date().toISOString()
      },
      {
        gate: 'ADAPTIVE_QUALITY',
        status: adaptiveReq ? (analysis.confidence >= adaptiveReq.minRequired ? 'PASS' : 'REJECT') : 'NOT_EVALUATED',
        reasonCode: adaptiveReq ? (analysis.confidence >= adaptiveReq.minRequired ? 'ADAPTIVE_QUALITY_PASSED' : 'ADAPTIVE_QUALITY_REJECTED') : 'NOT_EVALUATED',
        reason: adaptiveReq?.reason || 'Adaptive quality requirement',
        timestamp: new Date().toISOString()
      },
      {
        gate: 'ADAPTIVE_EXECUTION',
        status: executionResult ? (executionResult.status === 'WAIT' ? 'WAIT' : (executionResult.status === 'NO_TRADE' ? 'REJECT' : 'PASS')) : 'NOT_EVALUATED',
        reasonCode: executionResult ? (executionResult.status === 'WAIT' ? 'ADAPTIVE_TIMING_WAIT' : (executionResult.status === 'NO_TRADE' ? 'ADAPTIVE_TIMING_REJECT' : 'ADAPTIVE_TIMING_PASS')) : 'NOT_EVALUATED',
        reason: executionResult?.explanation || 'Adaptive execution timing',
        timestamp: new Date().toISOString()
      },
      {
        gate: 'CLOSED_LOOP_CALIBRATION',
        status: calibrationResult ? (calibrationResult.recommendedAction === 'NO_TRADE' ? 'REJECT' : 'PASS') : 'NOT_EVALUATED',
        reasonCode: calibrationResult ? (calibrationResult.recommendedAction === 'NO_TRADE' ? 'CALIBRATION_REJECT' : 'CALIBRATION_PASS') : 'NOT_EVALUATED',
        reason: calibrationResult?.explanation || 'Closed-loop calibration check',
        timestamp: new Date().toISOString()
      },
      {
        gate: 'RISK_GOVERNOR',
        status: governorResult ? (governorResult.status === 'NO_TRADE' ? 'REJECT' : 'PASS') : 'NOT_EVALUATED',
        reasonCode: governorResult ? (governorResult.status === 'NO_TRADE' ? 'RISK_GOVERNOR_REJECT' : 'RISK_GOVERNOR_PASS') : 'NOT_EVALUATED',
        reason: governorResult?.explanation || 'Risk governor state check',
        timestamp: new Date().toISOString()
      },
      {
        gate: 'POSITION_SIZING',
        status: posSizeResult ? (posSizeResult.accepted ? 'PASS' : 'REJECT') : 'NOT_EVALUATED',
        reasonCode: posSizeResult ? (posSizeResult.accepted ? 'POSITION_SIZING_PASS' : 'POSITION_SIZING_REJECT') : 'NOT_EVALUATED',
        reason: posSizeResult?.skipReason || 'Position sizing calculated',
        timestamp: new Date().toISOString()
      },
      {
        gate: 'TRADE_GEOMETRY',
        status: posSizeResult ? (posSizeResult.accepted ? 'PASS' : 'REJECT') : 'NOT_EVALUATED',
        reasonCode: posSizeResult ? (posSizeResult.accepted ? 'GEOMETRY_VALID' : 'GEOMETRY_INVALID') : 'NOT_EVALUATED',
        reason: posSizeResult?.skipReason || 'Trade geometry and R:R structure valid',
        timestamp: new Date().toISOString()
      },
      {
        gate: 'FINAL_TELEGRAM',
        status: analysis.signal !== 'NO_TRADE' && posSizeResult?.accepted ? 'PASS' : 'NOT_EVALUATED',
        reasonCode: analysis.signal !== 'NO_TRADE' && posSizeResult?.accepted ? 'TELEGRAM_AUTHORIZED' : 'TELEGRAM_GATE_REJECTED',
        reason: 'Telegram notification gate verification',
        timestamp: new Date().toISOString()
      }
    ];

    const attribution = resolveAuthoritativeDecision({
      userId,
      watcherId: watcher.id,
      pair: symbol,
      timeframe: selectedTimeframe,
      direction: analysis.signal,
      setup: compiledStrategy?.strategy_mode || 'HYBRID',
      regime: analysis.regime || 'UNKNOWN',
      entryPrice: analysis.entryPrice,
      stopLoss: analysis.stopLoss,
      takeProfit: analysis.takeProfit,
      expectedRR: parseRiskRewardRatio(riskRewardStr),
      positionSize: posSizeResult?.calculatedLotSize || null,
      confidence: analysis.confidence,
      qualityScore: analysis.confidence,
      tradeId: candidateTradeId,
      gates: gatesList
    });

    const propFirmGateBlocked = Boolean(propFirmGateOutcome && propFirmGateOutcome.allowed === false);
    const executionBlockedByConfig =
      posSizeResult?.rejectionCategory === 'INVALID_ACCOUNT_CONFIG' ||
      propFirmGateOutcome?.blockCategory === 'INVALID_ACCOUNT_CONFIG';
    const preserveZoneDueToAuthBlock = executionBlockedByConfig || propFirmGateBlocked;

    const executionEligibility = (analysis.signal === 'BUY' || analysis.signal === 'SELL')
      ? {
          eligible: true,
          category: 'ELIGIBLE',
          reason: 'All execution and risk gates passed.'
        }
      : {
          eligible: false,
          category:
            (propFirmGateOutcome && !propFirmGateOutcome.allowed ? propFirmGateOutcome.blockCategory : undefined) ||
            posSizeResult?.rejectionCategory ||
            (riskResult?.skipReason ? 'RISK_OR_QUALITY_GATE' : 'NO_SETUP'),
          authorizationDeferred: Boolean(propFirmGateOutcome?.authorizationDeferred || propFirmGateBlocked),
          zonePreserved: Boolean(preserveZoneDueToAuthBlock && currentZone),
          reason: riskResult?.skipReason || (analysis.reasoning?.join?.('; ') || 'No setup executed')
        };

    const decisionSnapshot: Record<string, any> = {
      attribution,
      accountContext: {
        accountType: accountConfig.accountType,
        accountTypeLabel: accountConfig.accountTypeLabel,
        firmName: accountConfig.firmName,
        accountPhase: accountConfig.accountPhase,
        accountSize: accountConfig.accountSize,
        riskPercentage: accountConfig.riskPercentage,
        riskBudgetDollar: accountConfig.riskBudgetDollar,
        configSource: accountConfig.configSource
      },
      zoneDetected: Boolean(currentZone),
      executionEligibility,
      ...(spreadGateOutcome?.auditRecord
        ? { spreadEvaluation: spreadGateOutcome.auditRecord }
        : {}),
      ...(propFirmGateOutcome
        ? {
            propFirmEvaluation: {
              allowed: propFirmGateOutcome.allowed,
              blockReason: propFirmGateOutcome.blockReason,
              blockCategory: propFirmGateOutcome.blockCategory,
              authorizationDeferred: Boolean(propFirmGateOutcome.authorizationDeferred || propFirmGateBlocked),
              temporaryDataUnavailable: Boolean(propFirmGateOutcome.temporaryDataUnavailable),
              zonePreserved: Boolean(preserveZoneDueToAuthBlock && currentZone),
              details: propFirmGateOutcome.details,
              checks: propFirmGateOutcome.decision?.checks || []
            }
          }
        : {})
    };

    if (attribution.finalDecision !== 'EXECUTE') {
      analysis.signal = 'NO_TRADE';
    }

    if (preserveZoneDueToAuthBlock && currentZone) {
      const preservedZone = attachZoneDiscoveryContext(currentZone, zoneDiscovery, {
        qualified: false,
        qualityScore: Math.round(qualityResult?.qualityScore ?? decisionResult.decision_score ?? 0),
        blockReason: propFirmGateOutcome?.blockReason || posSizeResult?.rejectionCategory || 'CONFIG_BLOCK'
      });
      currentZone = preservedZone;
      await persistZoneSafely(preservedZone, propFirmGateOutcome?.blockReason || posSizeResult?.rejectionCategory || 'CONFIG_BLOCK');
      console.log(`[PROP FIRM AUTH DEFERRED] Manual Scan - Watcher ID: ${watcher.id} (${symbol}): Execution blocked (${propFirmGateOutcome?.blockReason || posSizeResult?.rejectionCategory || 'CONFIG_BLOCK'}), preserving valid zone [${preservedZone.low} - ${preservedZone.high}] for subsequent authorization retry.`);
    } else if ((analysis.signal === 'NO_TRADE' || (analysis.signal !== 'BUY' && analysis.signal !== 'SELL')) && currentZone && !isTerminalZoneStatus(currentZone.status)) {
      const rejectReason = analysis.reasoning?.join('; ') || 'Trade qualification or quality gate threshold (<75%) not met';
      const preservedZone = attachZoneDiscoveryContext(currentZone, zoneDiscovery, {
        qualified: false,
        qualityScore: Math.round(qualityResult?.qualityScore ?? decisionResult.decision_score ?? 0),
        blockReason: rejectReason
      });
      currentZone = preservedZone;
      await persistZoneSafely(preservedZone, rejectReason);
      console.log(`[ZONE MARKED / TRADE NOT QUALIFIED] Manual Scan - Watcher ID: ${watcher.id} (${symbol}): Valid zone [${preservedZone.low} - ${preservedZone.high}] preserved on chart; trade execution blocked (${rejectReason}).`);

      try {
        await supabase.from("watchers").update({
          zone_data: preservedZone,
          zone_status: preservedZone.status || 'WAITING_FOR_TAP',
          last_scan_at: new Date().toISOString(),
          updated_at: new Date().toISOString()
        }).eq("id", watcher.id).eq("status", "active");
      } catch (zonePreserveErr) {
        console.warn('[Zone Preserve Warning] Failed to update preserved zone metadata:', zonePreserveErr);
      }
    }

    const postScanActiveCheck = await assertWatcherStillActive(supabase, watcher.id);
    if (!postScanActiveCheck.active) {
      return res.status(409).json({
        success: false,
        code: 'WATCHER_STOPPED',
        status: postScanActiveCheck.currentStatus || 'stopped',
        error: 'Watcher was stopped mid-scan by an administrator or user.'
      });
    }

    // 10. Telegram Send Decision (No actual telegram sending in manual scan)
    const shouldSend = analysis.signal !== 'NO_TRADE' && analysis.confidence >= 75;

    const scanDurationMs = Date.now() - scanStart;

    // 11. Store evaluation record in the Explainability Engine
    try {
      await recordEvaluation(supabase, {
        user_id: userId,
        watcher_id: watcher.id,
        pair: symbol,
        timeframe: selectedTimeframe,
        strategy_mode: compiledStrategy.strategy_mode,
        decision_score: decisionResult.decision_score,
        matched_weight: decisionResult.matched_weight,
        possible_weight: decisionResult.possible_weight,
        recommendation: decisionResult.recommendation,
        mandatory_rules_passed: decisionResult.mandatory_rules_passed,
        matched_rules: decisionResult.matched_rules,
        failed_rules: decisionResult.failed_rules,
        gemini_used: geminiCalled,
        gemini_result: geminiTextResult || null,
        trade_sent: false, // Manual scan doesn't send real alerts
        trade_reason: "Manual scan completed: " + (analysis.signal !== 'NO_TRADE' ? `Setup found (${analysis.signal})` : (riskResult.skipReason || "No setup found")),
        scan_duration_ms: scanDurationMs,
        gemini_duration_ms: geminiDuration,
        decision_snapshot: decisionSnapshot
      });
    } catch (evalErr) {
      console.warn(`[Explainability Engine Warning] Failed to log scan evaluation:`, evalErr);
    }

    const finalBranch =
      analysis.signal !== 'NO_TRADE'
        ? 'SIGNAL_READY'
        : propFirmGateBlocked
        ? 'PROP_FIRM_GATE'
        : newsGateOutcome && !newsGateOutcome.allowed
        ? 'ECONOMIC_NEWS_GATE'
        : posSizeResult && !posSizeResult.accepted
        ? 'POSITION_SIZING_REJECT'
        : 'WAITING';
    const finalReason =
      analysis.signal !== 'NO_TRADE'
        ? null
        : riskResult.skipReason ||
          (Array.isArray(analysis.reasoning) ? analysis.reasoning.join('; ') : null) ||
          'No setup found';

    await logManualBranch(finalBranch, analysis.signal || 'NO_TRADE', {
      rejectionReason: finalReason,
      finalSignal: analysis.signal || 'NO_TRADE',
      decisionScore: decisionResult.decision_score,
      status: analysis.signal !== 'NO_TRADE' ? 'success' : 'warning'
    });

    return res.json({
      success: true,
      watcher_id: watcher.id,
      user_id: userId,
      account_type: resolvedAccountType,
      zone: currentZone,
      analysis,
      data: {
        watcher_id: watcher.id,
        user_id: userId,
        account_type: resolvedAccountType,
        pair: symbol,
        signal: analysis.signal,
        confidence: analysis.confidence ?? 0,
        status: finalBranch,
        zone: currentZone,
        analysis
      }
    });

  } catch (err: any) {
    const safeMsg = sanitizeErrorMessage(err);
    console.error("Manual scan failed:", safeMsg);
    return res.status(500).json({ success: false, error: safeMsg });
  }
}

