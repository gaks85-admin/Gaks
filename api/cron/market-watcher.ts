import { createClient } from '@supabase/supabase-js';
import crypto from 'crypto';
import { CronTimer } from '../../src/lib/cron-timer.js';
import { redactSecretsInText, sanitizeErrorMessage, sanitizeUrl } from '../../src/lib/secret-sanitizer.js';
import { applyStrictCorsHeaders } from '../../src/lib/security-http.js';
import { WatcherLogContext, logWatcherEvent, logWatcherError, logWatcherWarn, resolveWatcherUserContext, logWatcherStart, logWatcherResult, isDebugMode, recordWatcherExecutionLog } from '../../src/lib/watcher-logger.js';
import { GoogleGenAI, Type } from '@google/genai';
import { analyzeMarket, Candle } from '../../src/lib/strategy-engine.js';
import { ParsedStrategy } from '../../src/lib/strategy-parser.js';
import { buildTelegramAlertMessage, buildTelegramTradeOutcomeMessage } from '../../src/lib/telegram-formatter.js';
import { dispatchTradeAlert } from '../../src/lib/telegramWrapper.js';
import { extractRiskPreferences, calculatePositionSize, parseRiskRewardRatio } from '../../src/lib/risk-engine.js';
import { evaluateRules } from '../../src/lib/rule-engine.js';
import { compileStrategy } from '../../src/lib/strategy-compiler.js';
import { validateDetectors } from '../../src/lib/detector-capability-validator.js';
import { evaluateDecision } from '../../src/lib/decision-engine.js';
import { extractMarketStructure } from '../../src/lib/market-structure-engine.js';
import { defaultEconomicEventService } from '../../src/lib/economic-event-service.js';
import { evaluateEconomicNewsGate } from '../../src/lib/economic-news-gate.js';
import { validateExecutionFreshness } from '../../src/lib/execution-freshness.js';
import { revalidatePreExecution } from '../../src/lib/pre-execution-validator.js';
import { calculateStructuralStopLoss, validateAndResolveStopLoss, validateZoneProximityAndStopLoss, getTimeframeMaxSlPips, getMaxDeparturePips } from '../../src/lib/structural-stop-loss.js';
import { assessExecutionWindow, expireZoneOnClosedEntryWindow } from '../../src/lib/zone-execution-window.js';
import { checkOpposingStructureForTarget } from '../../src/lib/trade-geometry-validator.js';
import { getBrokerProvider } from '../../src/lib/broker-factory.js';
import { recordEvaluation } from '../../src/lib/explainability-engine.js';
import { defaultMarketDataService, getMarketDataStats, getRequiredCandleCountForTimeframe } from '../../src/lib/market-data-service.js';
import { calculateHistoricalProbability, recordCompletedTrade, getUserWinRateStats } from '../../src/lib/learning-engine.js';
import { calculatePipsDistance, calculateUnrealizedPnlR, evaluateActiveTradeExitWithHistory, resolveActiveTradeMonitoringPlan } from '../../src/lib/active-trade-monitor.js';
import { diagnoseLossOutcome, LossPostMortem, checkRecentSlMitigationForPair } from '../../src/lib/trade-post-mortem-engine.js';
import { BrokerReconciliationService } from '../../src/lib/broker-reconciliation-service.js';
import { SafetyGovernor, defaultSafetyLimits } from '../../src/lib/safety-governor.js';
import { SupervisedMicrolotGovernor, DEFAULT_MICROLOT_LIMITS } from '../../src/lib/microlot-governor.js';
import { 
  BrokerAccount, 
  BrokerOrder, 
  BrokerPosition, 
  BrokerExecution, 
  BrokerPnL,
  BrokerQuote
} from '../../src/lib/broker-types.js';
import { RULE_WEIGHTS } from '../../src/lib/rule-weight-engine.js';
import { validateMarketDataIntegrity } from '../../src/lib/market-integrity.js';
import { normalizeConfidence } from '../../src/lib/confidence-engine.js';
import { evaluateQualityGate, calculateAdaptiveQualityRequirement } from '../../src/lib/quality-gate.js';
import { checkSignalDeduplication } from '../../src/lib/signal-deduplication.js';
import { resolveUserGeminiKey, classifyAndRedactGeminiError } from '../../src/lib/gemini-key-resolver.js';
import { checkAndIncrementGeminiBudget } from '../../src/lib/gemini-budget-tracker.js';
import { executeBoundedGeminiCall, runGeminiRequest as runGeminiWrapperRequest, GEMINI_MARKET_WATCHER_MODEL } from '../../src/lib/geminiWrapper.js';
import { validateZoneWithGemini, applyGeminiValidationNonDestructively } from '../../src/lib/zone-gemini-validator.js';
import { validateActiveTradeState, isWatcherDue } from '../../src/lib/trade-validator.js';
import { computeEquityAnalytics, deriveEquityState, fetchUserCompletedTrades } from '../../src/lib/equity-learning-engine.js';
import { evaluateRiskGovernor } from '../../src/lib/risk-governor.js';
import { evaluateAdaptiveLearning, fetchCompletedTradesForAdaptiveLearning } from '../../src/lib/adaptive-learning-engine.js';
import { evaluateAdaptiveExecution } from '../../src/lib/adaptive-execution-engine.js';
import { evaluateClosedLoopCalibration } from '../../src/lib/closed-loop-calibration-engine.js';
import { resolveAuthoritativeDecision, DecisionGateResult } from '../../src/lib/decision-attribution.js';
import { processWithConcurrency } from '../../src/lib/concurrency.js';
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
  evaluateZoneRejection,
  recordRejectedZone,
  getRejectedZones,
  clearRejectedZones,
  RejectedZoneRecord,
  isZoneOutOfTimeframeScope
} from '../../src/lib/zone-engine.js';
import {
  fetchPersistedWatcherZones,
  persistDiscoveredZones,
  persistMarketZone,
  reconcileZoneWithPersisted,
  rowToMarkedZone,
  isTerminalMarketZoneState,
  ensureDeterministicZoneKey,
  MarketZoneRow
} from '../../src/lib/market-zones-repository.js';
import { evaluateWatcherPropFirmGate, resolvePersistedAccountType, syncPropFirmStateForActiveWatcher } from '../../src/lib/prop-firm-watcher-gate.js';
import { authorizePropFirmTradeRisk, releasePropFirmRiskSlot, recordPropFirmTradeClosure } from '../../src/lib/prop-firm-adaptive-risk.js';
import { resolveAuthoritativeAccountConfig } from '../../src/lib/account-config-resolver.js';
import { resolveHigherTimeframeTrend } from '../../src/lib/htf-trend-engine.js';
import { getMarketSchedule } from '../../src/lib/market-hours.js';
import { getGlobalExecutionSettings, ExecutionMode } from '../../src/lib/execution-mode-resolver.js';
import {
  evaluateHighSpreadGate,
  needsSpreadRecoveryProbe,
  processSpreadAlertLifecycle
} from '../../src/lib/spread-protection.js';
import { assertWatcherStillActive } from '../../src/lib/admin-watcher-control.js';
import {
  computeTradeRealizedNetPnl,
  evaluateAndEnforceDailyLossGate,
  handleDailyLossPostEventCheck,
  releaseDailyLossTradeSlot
} from '../../src/lib/daily-loss-guard.js';
import { parseZoneBoundaryModeFromPrefs } from '../../src/lib/zone-settings.js';
import { recordFutureSignalGenerated, recordFutureTradeOutcomeEvent } from '../../src/lib/future-signal-tracker.js';
import {
  drainMonitoringOutbox,
  getAdminMonitoringSettings,
  recordThresholdedSignal,
  reportDatabaseMonitoringFailure,
  reportMonitoringEvent,
  resolveDatabaseMonitoringRecovery,
} from '../../src/lib/admin-monitoring.js';
import {
  evaluateZeroActiveWatchers,
  recordActiveWatchersObserved,
  recordCronExecutionOutcome,
} from '../../src/lib/watcher-monitoring.js';

// Set to null to honor user execution mode (default HYBRID with user-provided Gemini API key).
const MARKET_WATCHER_DECISION_MODE_OVERRIDE: ExecutionMode | null = null;


// --- Inlined Gemini Wrapper ---

export function getScanIntervalMinutes(watcher: any): number {
  const rawInterval = watcher?.scan_interval ?? watcher?.scan_interval_minutes;
  if (rawInterval !== undefined && rawInterval !== null && rawInterval !== '') {
    const parsed = typeof rawInterval === 'number' ? rawInterval : parseInt(String(rawInterval), 10);
    if (!isNaN(parsed) && parsed > 0) {
      return parsed;
    }
  }

  const tf = (watcher?.selected_timeframe || '').toUpperCase().trim();
  if (tf === 'M1' || tf === '1M' || tf === '1') return 1;
  if (tf === 'M5' || tf === '5M' || tf === '5') return 5;
  if (tf === 'M15' || tf === '15M' || tf === '15') return 15;
  if (tf === 'M30' || tf === '30M' || tf === '30') return 30;
  if (tf === 'H1' || tf === '1H' || tf === '60') return 60;
  if (tf === 'H4' || tf === '4H' || tf === '240') return 240;
  if (tf === 'D1' || tf === '1D' || tf === '1440') return 1440;

  return 5;
}

/**
 * Syncs the user's profit goal with their current account equity.
 * Handles auto-completion, expiry notifications, and blocking status.
 */
export async function syncProfitGoal(supabase: any, userId: string, currentEquity: number, telegramChatId?: string | null) {
  try {
    const { data: goal, error } = await supabase
      .from('profit_goals')
      .select('*')
      .eq('user_id', userId)
      .in('status', ['ACTIVE', 'AWAITING_DECISION'])
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (error || !goal) return null;

    const now = new Date();
    const deadline = new Date(goal.deadline);
    const isExpired = deadline < now;
    const isReached = currentEquity >= goal.target_amount;
    const isActuallyNewProgress = currentEquity > goal.start_amount;

    let updates: any = {
      current_amount: currentEquity,
      updated_at: now.toISOString()
    };

    if (isReached && goal.status !== 'COMPLETED' && isActuallyNewProgress) {
      updates.status = 'COMPLETED';
      updates.notified = true;
      if (telegramChatId) {
        await sendTelegramMessage(telegramChatId, `🏆 *Profit Goal Achieved!*\n\nCongratulations! Your account equity has reached $${currentEquity.toLocaleString()}, meeting your target of $${goal.target_amount.toLocaleString()}.\n\n*Progress:* You grew the account from $${goal.start_amount.toLocaleString()} to $${currentEquity.toLocaleString()}.\n*Status:* Challenge Completed.\n*Note:* Trading is now paused for this challenge to secure your profits. You can start a new challenge from the dashboard.`);
      }
    } else if (isExpired && goal.status === 'ACTIVE') {
      updates.status = 'AWAITING_DECISION';
      if (!goal.notified_expiry) {
        updates.notified_expiry = true;
        if (telegramChatId) {
          await sendTelegramMessage(telegramChatId, `⚠️ *Profit Goal Deadline Reached*\n\nYour challenge deadline has passed, but the target hasn't been reached yet.\n\n*Current Equity:* $${currentEquity.toLocaleString()}\n*Target:* $${goal.target_amount.toLocaleString()}\n\nPlease visit the dashboard to *Extend Time* or *Skip Challenge*. Trading is paused until you decide.`);
        }
      }
    }

    await supabase.from('profit_goals').update(updates).eq('id', goal.id);
    return { ...goal, ...updates };
  } catch (err) {
    console.error('[Profit Goal Sync Error]', err);
    return null;
  }
}

export function buildDecisionSnapshot(decisionResult: any, histResult: any, compiledStrategy: any) {
  return {
    decision_score: decisionResult?.decision_score ?? null,
    matched_weight: decisionResult?.matched_weight ?? null,
    possible_weight: decisionResult?.possible_weight ?? null,
    recommendation: decisionResult?.recommendation ?? null,
    gemini_required: decisionResult?.requires_gemini ?? false,
    matched_rules: decisionResult?.matched_rules || [],
    failed_rules: decisionResult?.failed_rules || [],
    mandatory_rules_passed: decisionResult?.mandatory_rules_passed ?? false,
    historical_probability: histResult?.historical_probability ?? 0,
    historical_sample_size: histResult?.sample_size ?? 0,
    confidence_level: histResult?.confidence_level || histResult?.confidence || 'LOW',
    strategy_mode: compiledStrategy?.strategy_mode || 'RULE_ONLY',
    rule_weights_used: RULE_WEIGHTS,
    rule_details: decisionResult?.rule_details || []
  };
}

export type GeminiErrorType = 'invalid_key' | 'quota_exceeded' | 'rate_limited' | 'temporary_failure' | 'unknown_error';

export function classifyGeminiError(error: any): GeminiErrorType {
    const message = error.message ? error.message.toLowerCase() : '';
    const status = error.status || 0;

    if (status === 404 || message.includes('not_found') || message.includes('no longer available') || message.includes('not found')) {
        return 'temporary_failure';
    }
    if (status === 401 || status === 403 || message.includes('invalid_api_key') || message.includes('api_key_invalid') || message.includes('permission denied')) {
        return 'invalid_key';
    }
    if (status === 429 || message.includes('quota') || message.includes('rate limit')) {
        return 'quota_exceeded';
    }
    if (status >= 500 || message.includes('timeout') || message.includes('network')) {
        return 'temporary_failure';
    }
    return 'unknown_error';
}

export async function runGeminiRequest(
    supabase: any,
    userId: string,
    prompt: string,
    model: string = GEMINI_MARKET_WATCHER_MODEL,
    config?: any
) {
    return await runGeminiWrapperRequest(supabase, userId, prompt, model, config);
}


export interface SignalPayload {
  pair: string;
  timeframe?: string;
  direction: string;
  entryPrice: number | string | null;
  stopLoss: number | string | null;
  takeProfit: number | string | null;
  riskRewardRatio?: number | string | null;
  confidenceScore: number;
  aiReasoning?: string | string[];
  lotSize?: number | string | null;
  riskAmount?: number | string | null;
  expectedLoss?: number | string | null;
  lotType?: string;
}

export function toValidUuid(val: any): string {
  if (typeof val === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(val)) {
    return val;
  }
  return crypto.randomUUID();
}

// In-memory fallback and detection for signal_fingerprints table
let hasSignalFingerprintsTable: boolean = true;
const inMemorySignalFingerprints = new Map<string, number>();

export async function registerSignal(
  supabase: any,
  watcher: any,
  signal: SignalPayload
): Promise<boolean> {
  // Truly ACTIVE ongoing trades block duplicate signals
  const currentStatus = (watcher?.trade_status || 'WAITING').toUpperCase().trim();
  if (currentStatus === 'ACTIVE') {
    console.log(`[registerSignal] Watcher ${watcher.id} is currently ACTIVE (trade_id: ${watcher.active_trade_id || 'ACTIVE'}). Skipping to prevent duplicate signals.`);
    return false;
  }

  const signalHash = `${watcher.id}_${signal.pair}_${signal.direction}_${signal.entryPrice}`;

  try {
    const fifteenMinutesAgoMs = Date.now() - 15 * 60 * 1000;
    
    // Prune stale in-memory fingerprints
    for (const [key, ts] of inMemorySignalFingerprints.entries()) {
      if (ts < fifteenMinutesAgoMs) {
        inMemorySignalFingerprints.delete(key);
      }
    }

    // 1. Duplicate Check via Supabase if table is confirmed present
    if (hasSignalFingerprintsTable) {
      try {
        const fifteenMinutesAgo = new Date(fifteenMinutesAgoMs).toISOString();
        const { data: existingFingerprints, error: fpQueryErr } = await supabase
          .from('signal_fingerprints')
          .select('id')
          .eq('watcher_id', watcher.id)
          .eq('fingerprint', signalHash)
          .gte('created_at', fifteenMinutesAgo)
          .limit(1);

        if (fpQueryErr) {
          if (fpQueryErr.code === 'PGRST205' || fpQueryErr.message?.includes('schema cache') || fpQueryErr.message?.includes('does not exist')) {
            hasSignalFingerprintsTable = false;
          }
        } else if (existingFingerprints && existingFingerprints.length > 0) {
          console.log(`[registerSignal] Duplicate signal fingerprint detected in Supabase for watcher ${watcher.id}. Skipping.`);
          return false;
        }
      } catch (fpQueryErr: any) {
        if (fpQueryErr?.message?.includes('schema cache') || fpQueryErr?.message?.includes('does not exist')) {
          hasSignalFingerprintsTable = false;
        }
      }
    }

    // 2. Atomic fingerprint insertion if table is present, or fallback to in-memory tracking
    if (hasSignalFingerprintsTable) {
      try {
        const { error: insertFpErr } = await supabase
          .from('signal_fingerprints')
          .insert({
            watcher_id: watcher.id,
            fingerprint: signalHash,
            pair: signal.pair,
            direction: signal.direction,
            entry_price: String(signal.entryPrice),
            created_at: new Date().toISOString()
          });

        if (insertFpErr) {
          if (insertFpErr.code === 'PGRST205' || insertFpErr.message?.includes('schema cache') || insertFpErr.message?.includes('does not exist')) {
            // Table not yet created in Supabase schema; silently switch to in-memory tracking
            hasSignalFingerprintsTable = false;
          } else if (insertFpErr.code === '23505' || insertFpErr.message?.includes('unique') || insertFpErr.message?.includes('duplicate')) {
            console.log(`[registerSignal] Duplicate signal fingerprint blocked by database constraint for watcher ${watcher.id}. Skipping.`);
            return false;
          } else {
            console.warn(`[registerSignal] Signal fingerprint persistence notice:`, insertFpErr.message);
          }
        }
      } catch (fpInsertEx: any) {
        if (fpInsertEx?.message?.includes('schema cache') || fpInsertEx?.message?.includes('does not exist')) {
          hasSignalFingerprintsTable = false;
        }
      }
    }

    // Track fingerprint in memory
    inMemorySignalFingerprints.set(signalHash, Date.now());

    // 3. Update watcher registration log in database
    const payload = {
      last_scan_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    };

    try {
      await supabase
        .from("watchers")
        .update(payload)
        .eq("id", watcher.id)
        .eq("status", "active");
    } catch (updateErr: any) {
      console.warn(`[registerSignal] Watcher timestamp update notice:`, updateErr.message);
    }

    console.log(`[registerSignal] Signal registered successfully in Supabase for ${signal.pair}.`);
    return true;

  } catch (err: any) {
    console.error(`[registerSignal] Exception caught during signal registration:`, err);
    return true; // Don't abort signal delivery on transient database error
  }
}

/**
 * Self-contained Supabase client initialization.
 */
const getSupabase = () => {
  const url = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || "";
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.VITE_SUPABASE_ANON_KEY || "";
  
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

/**
 * Canonicalizes a symbol to a standard internal format (uppercase, alphanumeric only).
 */
export const toCanonicalSymbol = (symbol: string): string => {
  if (!symbol) return '';
  return symbol.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
};

/**
 * Converts a canonical symbol to a human-friendly display format.
 */
export const toDisplaySymbol = (symbol: string): string => {
  const canonical = toCanonicalSymbol(symbol);
  const mappings: Record<string, string> = {
    'EURUSD': 'EUR/USD', 'GBPUSD': 'GBP/USD', 'USDJPY': 'USD/JPY', 'AUDUSD': 'AUD/USD',
    'USDCAD': 'USD/CAD', 'USDCHF': 'USD/CHF', 'NZDUSD': 'NZD/USD', 'BTCUSD': 'BTC/USD',
    'ETHUSD': 'ETH/USD', 'SOLUSD': 'SOL/USD', 'XRPUSD': 'XRP/USD', 'LTCUSD': 'LTC/USD',
    'ADAUSD': 'ADA/USD', 'DOGEUSD': 'DOGE/USD', 'BNBUSD': 'BNB/USD', 'AVAXUSD': 'AVAX/USD',
    'DOTUSD': 'DOT/USD', 'LINKUSD': 'LINK/USD', 'MATICUSD': 'MATIC/USD',
    'XAUUSD': 'XAU/USD', 'XAGUSD': 'XAG/USD', 'NAS100': 'NAS100',
    'US30': 'US30', 'SPX500': 'SPX500', 'US500': 'US500', 'US2000': 'US2000',
    'GER30': 'GER30', 'GER40': 'GER40', 'UK100': 'UK100', 'US100': 'US100'
  };
  if (mappings[canonical]) return mappings[canonical];
  if (canonical.endsWith('USDT') && canonical.length > 4) {
    return `${canonical.slice(0, -4)}/USDT`;
  }
  if (canonical.endsWith('USDC') && canonical.length > 4) {
    return `${canonical.slice(0, -4)}/USDC`;
  }
  if (canonical.endsWith('BUSD') && canonical.length > 4) {
    return `${canonical.slice(0, -4)}/BUSD`;
  }
  if (canonical.endsWith('USD') && canonical.length >= 6 && !/^(US|XAU|XAG)/.test(canonical) && !/\d/.test(canonical)) {
    return `${canonical.slice(0, -3)}/USD`;
  }
  if (canonical.length === 6 && /^[A-Z]{6}$/.test(canonical)) {
    return `${canonical.slice(0, 3)}/${canonical.slice(3)}`;
  }
  return canonical;
};

/**
 * Maps application timeframes to Twelve Data intervals.
 */
export const mapTimeframeToInterval = (tf: string): string => {
  if (!tf) return '1h';
  const u = tf.toUpperCase();
  if (u === 'M1' || u === '1M') return '1min';
  if (u === 'M5' || u === '5M') return '5min';
  if (u === 'M15' || u === '15M') return '15min';
  if (u === 'M30' || u === '30M') return '30min';
  if (u === 'H1' || u === '1H') return '1h';
  if (u === 'H2' || u === '2H') return '2h';
  if (u === 'H4' || u === '4H') return '4h';
  if (u === 'D1' || u === 'D' || u === 'DAILY') return '1day';
  if (u === 'W1' || u === 'W' || u === 'WEEKLY') return '1week';
  return '1h';
};

export async function sendTelegramMessage(chatId: string | number, text: string): Promise<boolean> {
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
      console.warn(`Telegram API Error: ${response.status} - ${redactSecretsInText(errText)}. Retrying without parse_mode...`);
      const fallbackResponse = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, text: text })
      });
      if (!fallbackResponse.ok) {
        const fbErr = await fallbackResponse.text();
        console.error(`Telegram API Error (Plain text fallback): ${fallbackResponse.status} - ${redactSecretsInText(fbErr)}`);
        return false;
      }
      return true;
    }
    return true;
  } catch (error: any) {
    console.error("Error sending Telegram message:", sanitizeErrorMessage(error));
    return false;
  }
}

async function fetchWithRetry(url: string, options: RequestInit = {}, maxRetries = 3, baseDelayMs = 1000): Promise<Response> {
  let attempt = 0;
  const safeUrl = sanitizeUrl(url);
  while (attempt < maxRetries) {
    attempt++;
    try {
      const response = await fetch(url, options);
      if (response.ok) {
        return response;
      }
      if (response.status === 429) {
        console.warn(`[Twelve Data Rate Limit] HTTP 429 rate limit received from ${safeUrl}. Never retrying 429.`);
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

// Global cache for symbol validation to save Twelve Data credits
const symbolValidationCache: Record<string, { isValid: boolean; matchedSymbol?: string; instrumentType?: string; reason?: string }> = {};

async function validateSymbolWithTwelveData(symbol: string, apiKey: string, stats?: { requests: number; cacheHits: number }): Promise<{ isValid: boolean; matchedSymbol?: string; instrumentType?: string; reason?: string }> {
  const res = await defaultMarketDataService.validateSymbol(symbol);
  if (stats) {
    const glob = getMarketDataStats();
    stats.requests = glob.requests;
    stats.cacheHits = glob.cacheHits;
  }
  return res;
}

export async function fetchCurrentPrice(selectedPair: string, twelveDataKey: string, stats?: { requests: number; cacheHits: number }): Promise<number | null> {
  const res = await defaultMarketDataService.fetchCurrentPrice(selectedPair);
  if (stats) {
    const glob = getMarketDataStats();
    stats.requests = glob.requests;
    stats.cacheHits = glob.cacheHits;
  }
  return res;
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
  if (res && typeof res.status !== 'function') {
    res.status = function(code: number) {
      this.statusCode = code;
      return this;
    };
  }
  if (res && typeof res.json !== 'function') {
    res.json = function(body: any) {
      if (!this.headersSent) {
        this.setHeader('Content-Type', 'application/json');
      }
      this.end(JSON.stringify(body));
      return this;
    };
  }
  try {
    console.log("[CRON STEP 1] Handler entered");
    const startTime = Date.now();
    const cronTimer = new CronTimer({ warningThresholdMs: 25000, timeLimitMs: 30000 });

    // 1. Load Environment Variables
    const supabaseUrl = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || '';
    // Background cron MUST use service_role so PostgREST queries discover all users' active watchers independently of RLS.
    const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
    const twelveDataKey = process.env.TWELVE_DATA_API_KEY;
    const cronSecretRaw = process.env.CRON_SECRET;
    const telegramBotToken = process.env.TELEGRAM_BOT_TOKEN;
    const liveTradingEnabled = process.env.LIVE_TRADING_ENABLED === 'true';

    // Safe Startup Validation (Debug Only)
    if (isDebugMode()) {
      console.log("DEBUG CONFIG:", {
        SUPABASE_URL_PRESENT: !!supabaseUrl,
        SUPABASE_KEY_PRESENT: !!supabaseKey,
        TWELVE_DATA_KEY_PRESENT: !!twelveDataKey,
        CRON_SECRET_PRESENT: !!cronSecretRaw,
        TELEGRAM_BOT_TOKEN_PRESENT: !!telegramBotToken,
        LIVE_TRADING_ENABLED: liveTradingEnabled
      });
    }

    // Enforce JSON content type and strict CORS from the very beginning
    res.setHeader("Content-Type", "application/json");
    applyStrictCorsHeaders(req, res, "GET, POST, OPTIONS");

    if (req.method === "OPTIONS") {
      return res.status(200).end();
    }

    if (req.method !== 'POST' && req.method !== 'GET') {
      return res.status(405).json({ success: false, error: "Method Not Allowed. Use POST or GET." });
    }

    // Debug logging immediately before the authorization check (boolean presence only — never log raw headers or secrets)
    if (isDebugMode()) {
      console.log("DEBUG CRON AUTH:", {
        method: req.method,
        hasAuthorizationHeader: Boolean(req.headers.authorization || req.headers['authorization']),
        hasXCronSecret: Boolean(req.headers['x-cron-secret']),
      });
    }

    // [Stage 2] Authenticate CRON_SECRET FIRST (before touching DB or returning kill-switch/config state)
    const authHeader = req.headers.authorization || req.headers['authorization'] || req.headers['x-cron-secret'] || null;
    const cleanCronSecret = cronSecretRaw ? cronSecretRaw.trim().replace(/^['"]|['"]$/g, '').trim() : "";

    if (!cleanCronSecret) {
      console.warn("[CRON SECURITY REJECTED] [Stage 2] CRON_SECRET environment variable is missing or empty on server.");
      return res.status(401).json({
        success: false,
        stage: "CRON_AUTHENTICATION",
        status: "AUTHENTICATION_FAILED",
        error: "Unauthorized",
        reason: "CRON_SECRET environment variable is not configured or is empty on the server."
      });
    }

    if (!authHeader) {
      console.warn("[CRON SECURITY REJECTED] [Stage 2] Missing Authorization or X-Cron-Secret header.");
      return res.status(401).json({
        success: false,
        stage: "CRON_AUTHENTICATION",
        status: "AUTHENTICATION_FAILED",
        error: "Unauthorized",
        reason: "Authorization or X-Cron-Secret header is missing."
      });
    }

    const trimmedHeader = String(authHeader).trim();
    let token = trimmedHeader;
    if (trimmedHeader.toLowerCase().startsWith("bearer ")) {
      token = trimmedHeader.substring(7).trim();
    }
    token = token.replace(/^['"]|['"]$/g, '').trim();

    const tokenBuf = Buffer.from(token, 'utf8');
    const secretBuf = Buffer.from(cleanCronSecret, 'utf8');
    const isTokenValid = token.length > 0 && tokenBuf.length === secretBuf.length && crypto.timingSafeEqual(tokenBuf, secretBuf);

    if (!isTokenValid) {
      console.warn("[CRON SECURITY REJECTED] [Stage 2] Invalid or mismatched authentication token provided.");
      const { settings } = await getAdminMonitoringSettings(supabaseOverride);
      const secCounter = await recordThresholdedSignal({
        counterKey: 'security:cron_auth_failures:5m',
        windowSeconds: 300,
        actor: String(req?.headers?.['x-forwarded-for'] || 'unknown'),
        supabase: supabaseOverride,
      });
      if (secCounter.count >= settings.thresholds.securityFailureThreshold) {
        await reportMonitoringEvent({
          incidentKey: 'security:cron_unauthorized',
          category: 'security',
          service: 'Market Watcher Cron Auth',
          event: 'Repeated Unauthorized Cron Requests',
          severity: 'WARNING',
          status: `${secCounter.count} rejected CRON_SECRET authentication attempts in 5m`,
          impact: 'Unauthorized callers attempted to trigger scheduled watcher execution.',
          action: 'Check CRON_SECRET configuration and request origins.',
          supabase: supabaseOverride,
        });
      }
      return res.status(401).json({
        success: false,
        stage: "CRON_AUTHENTICATION",
        status: "AUTHENTICATION_FAILED",
        error: "Unauthorized",
        reason: "Invalid or mismatched token."
      });
    }

    console.log("[CRON STAGE 2 PASSED] Authentication verified via header.");

    if (!supabaseOverride) {
      if (!supabaseUrl) {
        console.error("[CRON ERROR] SUPABASE_URL_MISSING: The Supabase URL (SUPABASE_URL or VITE_SUPABASE_URL) is not set.");
        return res.status(500).json({ success: false, error: "SUPABASE_URL_MISSING" });
      }
      if (!supabaseKey) {
        console.error("[CRON ERROR] SUPABASE_SERVICE_ROLE_KEY_MISSING: SUPABASE_SERVICE_ROLE_KEY is required for multi-user cron execution.");
        return res.status(500).json({ success: false, error: "SUPABASE_SERVICE_ROLE_KEY_MISSING" });
      }
    }

    // 2. Initialize Core Services Early (Stage 8 Scope Safety)
    const supabase = supabaseOverride || createClient(supabaseUrl, supabaseKey);
    const brokerProvider = getBrokerProvider();

    // === STAGE 8: GLOBAL KILL SWITCH ===
    if (process.env.GLOBAL_TRADING_ENABLED === 'false') {
      console.warn('[Stage 8 Kill Switch] GLOBAL_TRADING_ENABLED is false. Halting all operations.');
      return res.status(200).json({ success: true, message: "Global trading kill switch is ON. No operations performed." });
    }

    // === STAGE 8: RECONCILIATION HALT CHECK ===
    let unresolvedAlerts: any[] = [];
    try {
      const { data: alerts } = await supabase
        .from('reconciliation_alerts')
        .select('id')
        .eq('is_resolved', false)
        .in('severity', ['CRITICAL', 'HIGH']);
      unresolvedAlerts = alerts || [];
    } catch (err) {
      console.error('[CRON ERROR] Failed to fetch reconciliation alerts:', sanitizeErrorMessage(err));
      // Fallback: Do not halt if query fails, but log the error
    }

    if (unresolvedAlerts.length > 0) {
      console.error(`[Stage 8 Halt] Found ${unresolvedAlerts.length} unresolved high-severity reconciliation alerts. HALTING TRADING.`);
      return res.status(200).json({ 
        success: false, 
        trading_state: 'RECONCILIATION_HALT',
        error: "Trading halted due to unresolved reconciliation discrepancies. Manual intervention required." 
      });
    }

    // Metrics trackers
    let watchersProcessedCount = 0;
    let watchersSkippedCount = 0;
    let watchersSkippedWeekendCount = 0;
    let signalsGeneratedCount = 0;
    let telegramMessagesSentCount = 0;
    let ruleEnginePassedCount = 0;
    let ruleEngineFailedCount = 0;
    let geminiCallsCount = 0;
    let activeTradesCount = 0;
    let cooldownTradesCount = 0;

    let totalTwelveDataRequests = 0;
    let requestsSavedThroughCachingCount = 0;
    let watchersSkippedDueToRateLimitCount = 0;

    const tdStats = {
      get requests() { return totalTwelveDataRequests; },
      set requests(val) { totalTwelveDataRequests = val; },
      get cacheHits() { return requestsSavedThroughCachingCount; },
      set cacheHits(val) { requestsSavedThroughCachingCount = val; }
    };

    // [Stage 3] Environment variables validation
    if (!twelveDataKey) {
      console.warn("[CRON WARNING] [Stage 3] Global TWELVE_DATA_API_KEY environment variable is not set. Will resolve per-user credentials or use service fallbacks.");
    }

    // === STAGE 6 HARDENING: SAFETY GOVERNOR & RECONCILIATION ===
    const governor = new SafetyGovernor(defaultSafetyLimits);
    const reconService = new BrokerReconciliationService(brokerProvider, supabase);

    // Get current account state
    let brokerAccount: any = null;
    try {
      brokerAccount = await brokerProvider.getAccount();
    } catch (err) {
      console.error('[CRON ERROR] Failed to fetch broker account:', sanitizeErrorMessage(err));
    }
    
    // Global Kill Switch Check
    if (brokerAccount) {
      const globalHalt = await governor.checkGlobalSafety(brokerAccount, 0, 0);
      if (globalHalt.isHalted) {
        console.warn(`[SAFETY HALT] Trading is globally halted: ${globalHalt.reason}`);
        return res.status(200).json({ 
          success: true, 
          message: 'Trading globally halted', 
          reason: globalHalt.reason 
        });
      }
    }

    // [Stage 4] Database Connection Verification
    let dbConnected = false;
    try {
      const { error: pingError } = await supabase.from('profiles').select('id').limit(1);
      dbConnected = !pingError;
      if (pingError) {
        console.warn("[CRON STAGE 4 WARNING] Supabase database ping failed:", sanitizeErrorMessage(pingError.message));
        await reportDatabaseMonitoringFailure({
          operation: 'cron_stage4_ping',
          service: 'Supabase Database',
          error: pingError,
          supabase,
        });
      } else {
        console.log("[CRON STAGE 4 PASSED] Database connection established successfully.");
        await resolveDatabaseMonitoringRecovery('cron_stage4_ping', supabase);
      }
    } catch (pingEx: any) {
      console.warn("[CRON STAGE 4 EXCEPTION] Database connection exception:", sanitizeErrorMessage(pingEx?.message || pingEx));
      await reportDatabaseMonitoringFailure({
        operation: 'cron_stage4_ping',
        service: 'Supabase Database',
        error: pingEx,
        supabase,
      });
    }

    // [Stage 5] Active Watchers Discovered Globally (With resilient query fallbacks and zero-empty distinction)
    let watchers: any[] = [];
    try {
      let { data: watchersData, error: fetchError } = await supabase
        .from("watchers")
        .select("*")
        .eq("status", "active")
        .order('last_scan_at', { ascending: true, nullsFirst: true });

      if (fetchError) {
        console.warn("[CRON STAGE 5 WARN] Watcher ordered query failed, trying fallback select without order (status active):", sanitizeErrorMessage(fetchError.message));
        const fallbackRes = await supabase
          .from("watchers")
          .select("*")
          .eq("status", "active");

        if (fallbackRes.error) {
          const sanitizedErrCode = sanitizeErrorMessage(fetchError.code || fetchError.message || fallbackRes.error.code || 'DATABASE_SCHEMA_UNAVAILABLE');
          console.error(`[CRON STAGE 5 ERROR] DATABASE_SCHEMA_UNAVAILABLE | code=${sanitizedErrCode} | details=${sanitizeErrorMessage(fallbackRes.error.message)}`);
          await reportDatabaseMonitoringFailure({
            operation: 'cron_watcher_discovery',
            service: 'Supabase Database',
            error: fallbackRes.error,
            supabase,
          });
          return res.status(500).json({
            success: false,
            stage: "WATCHER_DISCOVERY",
            status: "DATABASE_SCHEMA_UNAVAILABLE",
            error: "Required table or columns (status, last_scan_at) missing in database schema.",
            code: sanitizedErrCode
          });
        }
        watchers = fallbackRes.data || [];
      } else {
        watchers = watchersData || [];
      }
    } catch (dbEx: any) {
      const sanitizedErrCode = sanitizeErrorMessage(dbEx?.code || dbEx?.message || 'DATABASE_SCHEMA_UNAVAILABLE');
      console.error(`[CRON STAGE 5 EXCEPTION] WATCHER_DISCOVERY | error=${sanitizedErrCode}`);
      await reportDatabaseMonitoringFailure({
        operation: 'cron_watcher_discovery',
        service: 'Supabase Database',
        error: dbEx,
        supabase,
      });
      return res.status(500).json({
        success: false,
        stage: "WATCHER_DISCOVERY",
        status: "DATABASE_SCHEMA_UNAVAILABLE",
        error: "Global watcher discovery encountered a database schema or connection exception.",
        code: sanitizedErrCode
      });
    }

    console.log(`[CRON STAGE 5] Active Watchers Discovered | count=${watchers.length}`);
    cronTimer.setDiscoveredCount(watchers.length);

    if (watchers.length > 0) {
      await recordActiveWatchersObserved({ count: watchers.length, supabase });
    }

    if (watchers.length === 0) {
      let dbDiagnostics: any = { totalWatchers: 0, statusBreakdown: {} };
      try {
        const { data: allRows } = await supabase.from('watchers').select('status');
        if (allRows) {
          dbDiagnostics.totalWatchers = allRows.length;
          const breakdown: Record<string, number> = {};
          for (const r of allRows) {
            const st = r.status || 'NULL_OR_UNDEFINED';
            breakdown[st] = (breakdown[st] || 0) + 1;
          }
          dbDiagnostics.statusBreakdown = breakdown;
        }
      } catch {
        // non-fatal diagnostic query
      }

      await evaluateZeroActiveWatchers({
        totalWatchers: dbDiagnostics.totalWatchers,
        statusBreakdown: dbDiagnostics.statusBreakdown,
        supabase,
      });
      await recordCronExecutionOutcome({
        supabase,
        durationMs: Date.now() - startTime,
        watchersDiscovered: 0,
        watchersProcessed: 0,
      });
      await drainMonitoringOutbox(supabase, { maxBatch: 5 });

      console.log(`[CRON STAGE 8] SUCCESS_NO_ACTIVE_WATCHERS | duration=${Date.now() - startTime}ms | dbDiagnostics=`, dbDiagnostics);
      cronTimer.printSummary();
      return res.status(200).json({
        success: true,
        stage: "FINAL_RESPONSE",
        status: "SUCCESS_NO_ACTIVE_WATCHERS",
        processed: 0,
        signalsSent: 0,
        message: "Database query successfully confirmed zero active watchers.",
        databaseDiagnostics: dbDiagnostics,
        executionTimeMs: Date.now() - startTime
      });
    }

    const results = [];
    const skipped = [];
    const errors = [];
    
    let twelveDataExhausted = false;

    const userLastGeminiExecutionMap = new Map<string, number>();
    const activeUserGeminiPromises = new Map<string, Promise<void>>();
    const cronAnalysisCache = new Map<string, { geminiRes: any; geminiTextResult: string; parsedResult: any; analysis: any }>();
    const quotaExhaustedUsers = new Set<string>();

    const PROCESSING_DEADLINE_MS = 50000;
    const cronStartedAt = startTime;
    const processingDeadline = cronStartedAt + PROCESSING_DEADLINE_MS;

    function hasProcessingTimeRemaining(): boolean {
      return Date.now() < processingDeadline;
    }

    function remainingProcessingMs(): number {
      return Math.max(0, processingDeadline - Date.now());
    }

    // --- USER CONTEXT CACHE (OPTIMIZATION) ---
    const userIds = watchers ? Array.from(new Set(watchers.map(w => w.user_id))) : [];
    const [profilesRes, prefsRes, telegramRes, apiKeysRes, propFirmRes] = await Promise.all([
      (async () => {
        try {
          return await supabase.from('profiles').select('*').in('id', userIds);
        } catch (err) {
          console.error('[CRON PREFETCH ERROR] Profiles lookup failed:', err);
          return { data: null, error: err };
        }
      })(),
      (async () => {
        try {
          return await supabase.from('trading_preferences').select('*').in('user_id', userIds);
        } catch (err) {
          console.error('[CRON PREFETCH ERROR] Prefs lookup failed:', err);
          return { data: null, error: err };
        }
      })(),
      (async () => {
        try {
          return await supabase.from('telegram_connections').select('*').in('user_id', userIds);
        } catch (err) {
          console.error('[CRON PREFETCH ERROR] Telegram lookup failed:', err);
          return { data: null, error: err };
        }
      })(),
      (async () => {
        try {
          return await supabase.from('user_api_keys').select('*').eq('provider', 'gemini').in('user_id', userIds).order('created_at', { ascending: false });
        } catch (err) {
          console.error('[CRON PREFETCH ERROR] API Keys lookup failed:', err);
          return { data: null, error: err };
        }
      })(),
      (async () => {
        try {
          return await supabase.from('prop_firm_settings').select('*').in('user_id', userIds);
        } catch (err) {
          console.error('[CRON PREFETCH ERROR] Prop Firm Settings lookup failed:', err);
          return { data: null, error: err };
        }
      })()
    ]);

    const prefsPrefetchError = prefsRes?.error ? ((prefsRes.error as any)?.message || String(prefsRes.error)) : null;
    const propFirmPrefetchError = propFirmRes?.error ? ((propFirmRes.error as any)?.message || String(propFirmRes.error)) : null;
    const allProfiles = (profilesRes?.data as any[]) || [];
    const allPrefs = (prefsRes?.data as any[]) || [];
    const allTelegram = (telegramRes?.data as any[]) || [];
    const allApiKeys = (apiKeysRes?.data as any[]) || [];
    const allPropFirm = (propFirmRes?.data as any[]) || [];

    const profileMap = new Map<string, any>(allProfiles.map(p => [p.id, p]));
    const prefsMap = new Map<string, any>(allPrefs.map(p => [p.user_id, p]));
    const telegramMap = new Map<string, any>(allTelegram.map(t => [t.user_id, t]));
    const apiKeysMap = new Map<string, any>();
    for (const k of allApiKeys) {
      if (k?.user_id && k?.api_key && !apiKeysMap.has(k.user_id)) {
        apiKeysMap.set(k.user_id, k);
      }
    }
    const propFirmMap = new Map<string, any>(allPropFirm.map(p => [p.user_id, p]));

    const cronCandleCache = new Map<string, Promise<any>>();
    const cronPriceCache = new Map<string, Promise<number | null>>();
    const uniqueMarketDataKeysInCron = new Set<string>();
    let twelveDataRequestsInCron = 0;
    let twelveDataCacheHitsInCron = 0;
    let twelveDataDeduplicationsInCron = 0;
    let twelveDataTimeoutsInCron = 0;
    let twelveDataInvalidResponsesInCron = 0;
    let twelveDataStaleDataSkipsInCron = 0;

    // --- MARKET DATA PRE-FETCHING (OPTIMIZATION) ---
    // Identify all unique symbol/timeframe pairs to fetch them in parallel before the loop starts
    const uniqueRequests = new Set<string>();
    const requestArgs: any[] = [];
    
    if (watchers) {
      for (const w of watchers) {
        const symbol = w.selected_pair || w.pair;
        const timeframe = w.selected_timeframe || w.timeframe;
        if (symbol && timeframe) {
          const canonical = toCanonicalSymbol(symbol);
          const reqKey = `${canonical}:${timeframe}`;
          if (!uniqueRequests.has(reqKey)) {
            uniqueRequests.add(reqKey);
            requestArgs.push({
              symbol,
              timeframe,
              requiredCount: getRequiredCandleCountForTimeframe(timeframe)
            });
          }
        }
      }
    }

    // Parallel fetch of all unique market data requirements
    if (requestArgs.length > 0) {
      console.log(`[PRE-FETCH] Fetching market data for ${requestArgs.length} unique pairs...`);
      await Promise.all(requestArgs.map(args => fetchMarketDataForCron(args).catch(() => null)));
    }

    let earlyExit = false;
    let earlyExitReason = "";
    let gemini503CountInCron = 0;
    let geminiTemporarilyUnavailable = false;

    async function fetchMarketDataForCron(reqArgs: any): Promise<any> {
      const canonical = toCanonicalSymbol(reqArgs.symbol);
      const cacheKey = `twelve-data:${canonical}:${reqArgs.timeframe}:${reqArgs.requiredCount}`;
      uniqueMarketDataKeysInCron.add(cacheKey);

      // Check cron processing deadline budget (5,000ms minimum)
      const remainingMs = remainingProcessingMs();
      if (remainingMs < 5000) {
        console.warn(`[CRON DEADLINE]\nStage: TWELVE_DATA\nAction: SKIP_REQUEST\nRemaining: ${remainingMs}ms`);
        return {
          isValid: false,
          candles: [],
          reason: 'CRON_DEADLINE_EXCEEDED',
          errorType: 'TEMPORARY_ERROR'
        };
      }

      if (cronCandleCache.has(cacheKey)) {
        twelveDataDeduplicationsInCron++;
        requestsSavedThroughCachingCount++;
        return cronCandleCache.get(cacheKey)!;
      }

      const promise = (async () => {
        const res = await defaultMarketDataService.getMarketData(reqArgs, twelveDataKey);
        if (res.fromCache) {
          twelveDataCacheHitsInCron++;
          requestsSavedThroughCachingCount++;
        } else if (res.isValid) {
          twelveDataRequestsInCron++;
          totalTwelveDataRequests++;
        } else {
          if (res.reason === 'TWELVE_DATA_TIMEOUT') twelveDataTimeoutsInCron++;
          if (res.reason === 'MARKET_DATA_INVALID' || res.reason === 'TWELVE_DATA_INVALID_RESPONSE') twelveDataInvalidResponsesInCron++;
          if (res.reason === 'TWELVE_DATA_STALE') twelveDataStaleDataSkipsInCron++;
          if (res.reason === 'TWELVE_DATA_RATE_LIMITED' || res.errorType === 'QUOTA_EXHAUSTED') watchersSkippedDueToRateLimitCount++;
        }
        return res;
      })();

      cronCandleCache.set(cacheKey, promise);
      return promise;
    }

    async function fetchCurrentPriceForCron(selectedPair: string, twelveDataKeyStr: string, stats?: any): Promise<number | null> {
      const canonical = toCanonicalSymbol(selectedPair);
      if (cronPriceCache.has(canonical)) {
        twelveDataCacheHitsInCron++;
        requestsSavedThroughCachingCount++;
        return cronPriceCache.get(canonical)!;
      }
      twelveDataRequestsInCron++;
      totalTwelveDataRequests++;
      const promise = fetchCurrentPrice(canonical, twelveDataKeyStr, stats);
      cronPriceCache.set(canonical, promise);
      return promise;
    }

    let watchersDiscoveredCount = watchers ? watchers.length : 0;
    let watchersDueCount = 0;
    let watchersEligibleCount = 0;
    let watchersSkippedByDeadlineCount = 0;
    let watchersSkippedByGeminiTimeoutCount = 0;
    let watchersSkippedByGemini429Count = 0;
    let watchersSkippedByGemini503Count = 0;
    let watchersSkippedByUserCooldownCount = 0;
    let watchersSkippedBecauseNoNewCandleCount = 0;
    let geminiCallsExecutedCount = 0;
    let geminiCallsRetriedCount = 0;
    let geminiCallsTimedOutCount = 0;
    let geminiCallsQuotaExhaustedCount = 0;
    let geminiCallsTemporarilyFailedCount = 0;
    let geminiCalls503Count = 0;
    let successfulGeminiExecutionsCount = 0;
    let geminiCallsDeduplicatedCount = 0;

    let watchersReadyCount = 0;
    let quotaWaitCount = 0;
    let invalidKeyCount = 0;
    let permissionErrorCount = 0;
    let invalidRequestCount = 0;
    let tempErrorCount = 0;
    let gemini503Count = 0;
    let gemini504Count = 0;
    let skippedDueToQuotaCount = 0;
    let geminiTimeoutsCount = 0;
    let geminiQuotaErrorsCount = 0;
    let geminiCallsSavedCount = 0;
    let geminiCallsSavedByPreFilterCount = 0;
    let watchersFilteredByDeterministicGateCount = 0;
    let watchersSkippedByGeminiFailureCount = 0;
    let signalsSuppressedAsDuplicatesCount = 0;
    let signalsSuppressedByMinSeparationCount = 0;

    // Prioritize watchers: 1) New/unanalyzed candles first, 2) Oldest last scan first
    if (watchers && watchers.length > 0) {
      watchers.sort((a, b) => {
        const aCandle = a.last_analyzed_closed_candle_time || '';
        const bCandle = b.last_analyzed_closed_candle_time || '';
        if (!aCandle && bCandle) return -1;
        if (aCandle && !bCandle) return 1;

        const aScan = a.last_scan_at ? new Date(a.last_scan_at).getTime() : 0;
        const bScan = b.last_scan_at ? new Date(b.last_scan_at).getTime() : 0;
        return aScan - bScan;
      });
    }

    if (isDebugMode()) {
      console.log(`LOG: Processing ${watchers.length} active watcher(s) sequentially with strict 25s global deadline...`);
    }

    async function processSingleWatcher(watcher: any, brokerAccount?: any) {
      let isWatcherSkipped = true;
      let geminiInvoked = false;
      let geminiSucceeded = false;
      let geminiDecision: 'BUY' | 'SELL' | 'NO_TRADE' | null = null;

      const userId = watcher?.user_id || 'unknown';
      const logCtx = await resolveWatcherUserContext(supabase, watcher);
      const userEmail = logCtx.userEmail;
      const selectedPair = toCanonicalSymbol(watcher?.selected_pair || "") || watcher?.selected_pair || 'unknown';
      const symbol = selectedPair;
      const selectedTimeframe = logCtx.timeframe;
      let resolvedAccountType = 'UNKNOWN';
      let resolvedAccountContext: Record<string, any> | null = null;
      let branchOutcomeLogged = false;
      const logCronBranch = async (
        branch: string,
        result: string,
        opts: {
          rejectionReason?: string | null;
          finalSignal?: string | null;
          decisionScore?: number | null;
          status?: 'success' | 'warning' | 'error';
          logs?: Array<{ time: string; message: string; type: 'info' | 'success' | 'error' | 'warning' }>;
        } = {}
      ) => {
        if (branchOutcomeLogged) return;
        branchOutcomeLogged = true;
        await recordWatcherExecutionLog(supabase, {
          watcherId: watcher?.id || 'unknown',
          userId,
          userEmail,
          accountType: resolvedAccountType,
          symbol: selectedPair || 'unknown',
          timeframe: selectedTimeframe || 'H1',
          executionSource: 'cron',
          branch,
          result,
          rejectionReason: opts.rejectionReason ?? null,
          finalSignal: opts.finalSignal ?? result,
          decisionScore: opts.decisionScore ?? null,
          status: opts.status,
          accountContext: resolvedAccountContext,
          logs: opts.logs
        });
      };

      // 1. GLOBAL DEADLINE CHECK (PROCESSING_DEADLINE_MS = 25000)
      const elapsedAtStart = Date.now() - startTime;
      const remainingGlobalAtStart = PROCESSING_DEADLINE_MS - elapsedAtStart;
      if (remainingGlobalAtStart <= 1000) {
        console.warn(`[CRON DEADLINE] Watcher ${watcher?.id} (${selectedPair}) skipped safely. Reason: Insufficient global execution budget (${remainingGlobalAtStart}ms remaining / ${PROCESSING_DEADLINE_MS}ms limit).`);
        cronTimer.markEarlyExit();
        watchersSkippedByDeadlineCount++;
        watchersSkippedCount++;
        skipped.push({ userId, reason: `Insufficient global execution budget (CRON DEADLINE: ${remainingGlobalAtStart}ms remaining)` });
        return;
      }

      cronTimer.startWatcher({
        userEmail,
        watcherId: watcher?.id || 'unknown',
        pair: selectedPair,
        timeframe: selectedTimeframe
      });

      let dailyLossReservationToken: string | undefined;
      let propFirmReservationToken: string | undefined;
      let dailyLossAccountScope: 'personal' | 'prop' = 'personal';
      try {
        cronTimer.startStage("Context & Profile Verification", watcher?.id);

        if (!watcher || watcher.status !== 'active') {
          console.log(`LOG: Watcher ${watcher?.id} skipped - Status is '${watcher?.status}' (not active)`);
          skipped.push({ userId: watcher?.user_id || 'unknown', reason: `Watcher status is ${watcher?.status || 'stopped/deleted'}` });
          watchersSkippedCount++;
          return;
        }

        // Use cached profile
        const userProfile = profileMap.get(userId) || null;

        logWatcherEvent('WATCHER START', logCtx, `Status: ${watcher.status}`);

        // Use cached telegram connection — never fall back to a stale watcher.telegram_chat_id
        // so disconnected accounts cannot continue receiving notifications.
        const telegramConn = telegramMap.get(userId);
        const telegramChatId =
          telegramConn && telegramConn.connected && telegramConn.telegram_chat_id
            ? telegramConn.telegram_chat_id
            : null;

        // --- PROFIT GOAL SYNC & PROTECTION ---
        if (brokerAccount?.equity) {
          const profitGoal = await syncProfitGoal(supabase, userId, brokerAccount.equity, telegramChatId);
          if (profitGoal && profitGoal.status === 'AWAITING_DECISION') {
            console.log(`[PROFIT GOAL PROTECTION] Watcher ${watcher.id} paused - User needs to decide on expired goal.`);
            skipped.push({ userId, reason: "Profit goal expired. Awaiting user decision (Extend/Skip)." });
            watchersSkippedCount++;
            return;
          }
          if (profitGoal && profitGoal.status === 'COMPLETED') {
             console.log(`[PROFIT GOAL COMPLETED] Goal reached. Trading paused for this challenge.`);
             skipped.push({ userId, reason: "Profit goal reached. Challenge completed." });
             watchersSkippedCount++;
             return;
          }
        }

        watchersReadyCount++;

        cronTimer.startStage("Watcher Scheduling & Due Check", watcher?.id);
        let tradeStatus = (watcher.trade_status || 'WAITING').toUpperCase().trim();
      const now = new Date();
      const scanIntervalMinutes = getScanIntervalMinutes(watcher);

      let lastScanDate: Date | null = null;
      if (watcher.last_scan_at) {
        const parsed = new Date(watcher.last_scan_at);
        if (!isNaN(parsed.getTime())) {
          lastScanDate = parsed;
        }
      }

      const SCAN_DUE_GRACE_MS = 30000;
      const dueResult = isWatcherDue(watcher, now, scanIntervalMinutes, SCAN_DUE_GRACE_MS);
      let isDue = dueResult.isDue;
      const dueReason = dueResult.reason;
      const nextScanDate = dueResult.nextScanDate;

      // Prevent duplicate scanning if two cron invocations overlap
      if (lastScanDate && (now.getTime() - lastScanDate.getTime() < 5000) && tradeStatus !== 'ACTIVE') {
        isDue = false;
      }

      const cooldownUntilStr = watcher.cooldown_until ? new Date(watcher.cooldown_until).toISOString() : 'NULL';

      logWatcherEvent('Watcher Scheduling', logCtx, {
        'Last Scan': lastScanDate ? lastScanDate.toISOString() : 'NULL',
        'Next Eligible': nextScanDate ? nextScanDate.toISOString() : 'NOW',
        'Current Time': now.toISOString(),
        'Grace Window': `${SCAN_DUE_GRACE_MS} ms`,
        'Due': isDue ? 'YES' : 'NO',
        'Reason': dueReason,
        'Database Trade Status': watcher.trade_status,
        'Cooldown Until': cooldownUntilStr
      });

      if (!isDue) {
        logWatcherEvent('SIGNAL SKIPPED', logCtx, `Not due yet (${dueReason})`);
        console.log(`[WATCHER SKIP] ${selectedPair} (${selectedTimeframe}) not due yet | interval=${scanIntervalMinutes}m | nextScan=${nextScanDate ? nextScanDate.toISOString() : 'unknown'}`);
        skipped.push({ userId, reason: `Not due yet (${dueReason})` });
        watchersSkippedCount++;
        return;
      }
      watchersDueCount++;

      if (!selectedPair || selectedPair === 'unknown') {
        logWatcherEvent('SIGNAL SKIPPED', logCtx, 'No selected pair');
        skipped.push({ userId, reason: "No selected pair" });
        watchersSkippedCount++;
        return;
      }

      // =====================================================================
      // WEEKEND MARKET HOURS CHECK
      // Exclude pairs whose market closes on weekends (Forex, Metals, Indices)
      // to avoid downloading stale candles, consuming API credits, and running Gemini.
      // Continuous markets (Crypto: BTCUSD, ETHUSD, SOLUSD, etc.) run 24/7/365.
      // =====================================================================
      const marketSchedule = getMarketSchedule(selectedPair, now);
      if (!marketSchedule.isOpen && marketSchedule.closesOnWeekends) {
        logWatcherEvent('WEEKEND SKIP', logCtx, {
          'Pair': selectedPair,
          'Asset Class': marketSchedule.assetClass,
          'Market Status': 'WEEKEND_CLOSED',
          'Reason': marketSchedule.reason,
          'Reason WAT': marketSchedule.reasonWat,
          'Next Open (WAT / Nigeria)': marketSchedule.nextOpenWatFormatted || 'Sunday 10:00 PM WAT',
          'Next Open (NY)': marketSchedule.nextOpenTimeFormatted || 'Sunday 5:00 PM ET',
          'Current WAT Time': marketSchedule.currentWatTime.formatted,
          'Current NY Time': marketSchedule.currentNyTime.formatted,
          'Action': 'Candle download excluded on weekends'
        });
        console.log(`[WEEKEND MARKET EXCLUDED] Watcher ${watcher.id} (${selectedPair}): Market closed for weekend. Next open: ${marketSchedule.nextOpenWatFormatted || 'Sunday 10:00 PM WAT'} (${marketSchedule.nextOpenTimeFormatted || 'Sunday 5:00 PM ET'}). Candle downloads paused.`);
        skipped.push({
          userId,
          reason: `Market closed for weekend (${selectedPair} ${marketSchedule.assetClass} - ${marketSchedule.reasonWat}). Next open: ${marketSchedule.nextOpenWatFormatted || 'Sunday 10:00 PM WAT'}`
        });
        watchersSkippedWeekendCount++;
        watchersSkippedCount++;
        return;
      }

      // =====================================================================
      // STAGE 5 IDEMPOTENCY LOCK: CAS update on last_scan_at
      // =====================================================================
      cronTimer.startStage("CAS Idempotency Lock", watcher.id);
      const lockTime = now.toISOString();
      let lockQuery = supabase
        .from("watchers")
        .update({ last_scan_at: lockTime })
        .eq("id", watcher.id)
        .eq("status", "active");
      if (watcher.last_scan_at) {
        lockQuery = lockQuery.eq("last_scan_at", watcher.last_scan_at);
      } else {
        lockQuery = lockQuery.is("last_scan_at", null);
      }
      
      const { data: lockedData, error: lockErr } = await lockQuery.select();
      if (lockErr || !lockedData || lockedData.length === 0) {
        const freshCheck = await assertWatcherStillActive(supabase, watcher.id);
        if (!freshCheck.active) {
          console.log(`[WATCHER STOPPED] Watcher ${watcher.id} is no longer active (status=${freshCheck.currentStatus || 'unknown'}). Aborting cron scan.`);
          skipped.push({ userId, reason: "Watcher stopped by administrator or user" });
        } else {
          console.log(`[Idempotency] Watcher ${watcher.id} already being processed by another cron. Skipping.`);
          skipped.push({ userId, reason: "Duplicate execution protected" });
        }
        watchersSkippedCount++;
        return;
      }

      watchersEligibleCount++;


      // =====================================================================
      // STATE 3 — COOLDOWN
      // =====================================================================
      if (tradeStatus === 'COOLDOWN') {
        cronTimer.startStage("State 3 - Cooldown Check", watcher.id);
        const cooldownUntilDate = watcher.cooldown_until ? new Date(watcher.cooldown_until) : null;
        const isCooldownExpired = !cooldownUntilDate || (now.getTime() >= cooldownUntilDate.getTime());

        if (!isCooldownExpired) {
          const remainingMs = cooldownUntilDate ? (cooldownUntilDate.getTime() - now.getTime()) : 0;
          const remainingMin = Math.ceil(remainingMs / (1000 * 60));

          logWatcherEvent('LOSS COOLDOWN', logCtx, {
            'State': 'ACTIVE_COOLDOWN',
            'Current Time': now.toISOString(),
            'Cooldown Until': cooldownUntilDate ? cooldownUntilDate.toISOString() : 'NULL',
            'Remaining': `${remainingMin} minute(s)`
          });

          watchersProcessedCount++;
          isWatcherSkipped = false;
          await logCronBranch('COOLDOWN', 'COOLDOWN', {
            rejectionReason: `In cooldown (${remainingMin} minute(s) remaining)`,
            finalSignal: 'WAIT',
            status: 'warning'
          });
          results.push({ userId, symbol, tradeStatus: 'COOLDOWN', result: 'In cooldown' });
          return;
        }

        // If TRUE (expired): Clear all previous trade fields and reset to WAITING
        logWatcherEvent('LOSS COOLDOWN', logCtx, 'Cooldown expired. Resetting trade fields and setting trade_status = WAITING');
        const { data: cooldownResetData, error: cooldownResetErr } = await supabase
          .from("watchers")
          .update({
            trade_status: 'WAITING',
            entry_price: null,
            stop_loss: null,
            take_profit: null,
            direction: null,
            signal_message_id: null,
            opened_at: null,
            closed_at: null,
            cooldown_until: null,
            zone_data: null,
            zone_status: 'NO_ZONE',
            zone_high: null,
            zone_low: null,
            zone_type: null,
            zone_invalidation_level: null,
            zone_marked_at: null,
            zone_tapped_at: null,
            updated_at: new Date().toISOString()
          })
          .eq("id", watcher.id)
          .eq("status", "active")
          .select();

        if (cooldownResetErr || !cooldownResetData || cooldownResetData.length === 0) {
          console.error(`[COOLDOWN RESET ERROR] Watcher ID: ${watcher.id} failed to reset to WAITING:`, cooldownResetErr?.message || 'No rows returned');
        } else {
          console.log(`[COOLDOWN RESET SUCCESS] Watcher ID: ${watcher.id} successfully reset to WAITING in Supabase.`);
        }

        watchersProcessedCount++;
        isWatcherSkipped = false;
        results.push({ userId, symbol, tradeStatus: 'COOLDOWN', result: 'Cooldown expired, reset to WAITING' });
        return;
      }

      // =====================================================================
      // STATE 2 — ACTIVE TRADE
      // =====================================================================
      console.log(`ENTERING ACTIVE`);
      if (tradeStatus === 'ACTIVE') {
        cronTimer.startStage("State 2 - Active Trade Monitoring", watcher.id);
        console.log(`[BRANCH EXECUTED] ACTIVE branch (Price Monitoring Only) for Watcher ID: ${watcher.id}`);

        const activeValidation = validateActiveTradeState(watcher);
        if (!activeValidation.valid) {
          let currentPriceFetch: number | null = null;
          try {
            currentPriceFetch = await fetchCurrentPriceForCron(selectedPair, twelveDataKey, tdStats);
          } catch (e) {}

          console.error(`[ACTIVE STATE INVALID]
Watcher ID: ${watcher.id}
Symbol: ${selectedPair}
Direction: ${watcher.direction}
Entry: ${watcher.entry_price}
SL: ${watcher.stop_loss}
TP: ${watcher.take_profit}
Current Price: ${currentPriceFetch !== null ? currentPriceFetch : 'N/A'}
Reason: ${activeValidation.reason}`);

          const { error: invalidUpdateErr } = await supabase.from("watchers").update({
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

          if (invalidUpdateErr) {
            console.error(`[ACTIVE STATE INVALID UPDATE ERROR] Watcher ID: ${watcher.id} failed to transition to WAITING:`, invalidUpdateErr.message);
          } else {
            console.log(`[ACTIVE STATE INVALID SUCCESS] Watcher ID: ${watcher.id} successfully transitioned to WAITING from invalid ACTIVE state.`);
          }

          skipped.push({ userId, reason: `Invalid ACTIVE state: ${activeValidation.reason}` });
          watchersSkippedCount++;
          console.log(`ACTIVE branch exited due to invalid state.`);
          return;
        }

        logWatcherEvent('TRADE RECONCILIATION', logCtx, `Monitoring active trade for ${selectedPair}`);

        const entryPrice = watcher.entry_price ? parseFloat(String(watcher.entry_price)) : null;
        const stopLoss = watcher.stop_loss ? parseFloat(String(watcher.stop_loss)) : null;
        const takeProfit = watcher.take_profit ? parseFloat(String(watcher.take_profit)) : null;
        const dir = (watcher.direction || '').toUpperCase().trim();
        const isBuy = dir === 'BUY' || dir === 'LONG';
        const isSell = dir === 'SELL' || dir === 'SHORT';

        // === STAGE 6 HARDENING: BROKER RECONCILIATION ===
        // Broker reconciliation should ONLY reconcile live broker accounts when in LIVE execution mode.
        // It must NOT prematurely close theoretical, paper, or signal-only trades.
        const isLiveExecution = (process.env.EXECUTION_MODE || '').toUpperCase() === 'LIVE' && watcher.execution_source === 'LIVE';
        if (isLiveExecution && watcher.active_trade_id) {
          const brokerPos = await brokerProvider.getPosition(selectedPair);
          
          if (!brokerPos) {
            logWatcherWarn('TRADE RECONCILIATION', logCtx, `Active trade ${watcher.active_trade_id} not found at broker. Closing in DB.`);
            
            // Fetch execution history to find close price and PnL
            const history = await brokerProvider.getExecutionHistory(selectedPair, 5);
            const closeExecution = history.find(e => e.orderId === watcher.active_trade_id || e.symbol === selectedPair); // Simplified match
            const closePrice = closeExecution?.price || 0;
            const pnl = await brokerProvider.getTradePnL(watcher.active_trade_id);

            await recordCompletedTrade(supabase, {
              user_id: userId,
              watcher_id: watcher.id,
              trade_id: watcher.active_trade_id,
              pair: selectedPair,
              timeframe: selectedTimeframe,
              strategy_mode: watcher.strategy_mode || "HYBRID",
              entry_price: entryPrice || 0,
              exit_price: closePrice,
              direction: dir,
              opened_at: watcher.opened_at || new Date().toISOString(),
              closed_at: new Date().toISOString(),
              outcome: pnl ? (pnl.netPnL > 0 ? 'BROKER_REALIZED_WIN' : 'BROKER_REALIZED_LOSS') : 'BREAKEVEN',
              outcome_source: 'BROKER_RECONCILIATION',
              gross_pnl: pnl?.grossPnL,
              net_pnl: pnl?.netPnL,
              commission: pnl?.commission,
              swap: pnl?.swap,
              slippage_pips: pnl?.slippage,
              fees: pnl?.fees,
              realized_r: pnl?.realizedR
            });

            await supabase.from("watchers").update({
              trade_status: 'COOLDOWN',
              active_trade_id: null,
              closed_at: new Date().toISOString(),
              cooldown_until: new Date(Date.now() + 60 * 60 * 1000).toISOString(), // 1 hour cooldown
              updated_at: new Date().toISOString()
            }).eq("id", watcher.id).eq("status", "active");

            if (telegramChatId) {
              await sendTelegramMessage(telegramChatId, `🔔 Broker Reconciliation\nTrade for ${selectedPair} was closed at broker. Database synchronized.`);
            }

            try {
              const reconAcctCfg = await resolveAuthoritativeAccountConfig({
                userId,
                prefsRecord: prefsPrefetchError ? undefined : (prefsMap.get(userId) ?? null),
                prefsFetchError: prefsPrefetchError,
                propFirmSettings: propFirmPrefetchError ? undefined : (propFirmMap.get(userId) ?? null),
                propFirmFetchError: propFirmPrefetchError,
                supabase
              });
              if (reconAcctCfg.valid) {
                await handleDailyLossPostEventCheck({
                  supabase,
                  userId,
                  accountConfig: reconAcctCfg,
                  brokerProvider,
                  brokerAccount,
                  executionMode: process.env.EXECUTION_MODE || 'THEORETICAL',
                  telegramChatId,
                  sendTelegramFn: sendTelegramMessage
                });
                if (reconAcctCfg.accountType === 'prop') {
                  await recordPropFirmTradeClosure({
                    supabase,
                    userId,
                    watcherId: watcher.id,
                    pair: selectedPair,
                    strategyKey: watcher.strategy_id || watcher.strategy_mode || null,
                    tradeId: watcher.active_trade_id,
                    outcome: pnl ? (pnl.netPnL > 0 ? 'BROKER_REALIZED_WIN' : 'BROKER_REALIZED_LOSS') : 'BREAKEVEN',
                    netPnl: pnl?.netPnL ?? null,
                    rawAccountType: 'prop',
                    closedAt: new Date().toISOString(),
                    propFirmSettings: reconAcctCfg.propFirmSettings
                  });
                }
              }
            } catch (reconDlErr: any) {
              console.warn(`[Daily Loss Check] Post-reconciliation check error for watcher ${watcher.id}:`, sanitizeErrorMessage(reconDlErr));
            }

            return;
          } else {
            logWatcherEvent('TRADE RECONCILIATION', logCtx, `Trade confirmed at broker: ${watcher.active_trade_id}`);
          }
        }

        // telegramChatId already available from loop start

        // Fetch ONLY the latest market price from Twelve Data
        let currentPrice: number | null = null;
        if (twelveDataExhausted) {
          logWatcherWarn('LIVE RATES ERROR', logCtx, 'TwelveData rate limit (429) exhausted. Deferring until next cron cycle.');
          skipped.push({ userId, reason: "TwelveData rate limit (429) exhausted" });
          watchersSkippedDueToRateLimitCount++;
          watchersSkippedCount++;
          return;
        }
        try {
          currentPrice = await fetchCurrentPriceForCron(selectedPair, twelveDataKey, tdStats);
        } catch (err: any) {
          if (err.message && err.message.includes("429")) {
            twelveDataExhausted = true;
            logWatcherWarn('LIVE RATES ERROR', logCtx, 'TwelveData rate limit (429) exhausted. Deferring until next cron cycle.');
            skipped.push({ userId, reason: "TwelveData rate limit (429) exhausted" });
            watchersSkippedDueToRateLimitCount++;
            watchersSkippedCount++;
            return;
          }
          logWatcherError('LIVE RATES ERROR', logCtx, err);
        }

        if (currentPrice === null) {
          logWatcherWarn('LIVE RATES', logCtx, 'Could not fetch current price for active trade check.');
          skipped.push({ userId, reason: "Failed to fetch current price for active trade" });
          watchersSkippedCount++;
          return;
        }

        logWatcherEvent('LIVE RATES', logCtx, {
          'Current Price': currentPrice,
          'Entry Price': entryPrice,
          'Stop Loss': stopLoss,
          'Take Profit': takeProfit,
          'Direction': dir
        });

        await syncPropFirmStateForActiveWatcher({
          supabase,
          userId,
          rawAccountType: prefsMap.get(userId)?.account_type,
          symbol: selectedPair,
          currentMarketPrice: currentPrice
        });

        // Authoritative Active Daily Loss Monitoring (realized + live floating P&L + costs)
        try {
          const activeAcctCfg = await resolveAuthoritativeAccountConfig({
            userId,
            prefsRecord: prefsPrefetchError ? undefined : (prefsMap.get(userId) ?? null),
            prefsFetchError: prefsPrefetchError,
            propFirmSettings: propFirmPrefetchError ? undefined : (propFirmMap.get(userId) ?? null),
            propFirmFetchError: propFirmPrefetchError,
            supabase
          });
          if (activeAcctCfg.valid) {
            const activeDlCheck = await handleDailyLossPostEventCheck({
              supabase,
              userId,
              accountConfig: activeAcctCfg,
              brokerProvider,
              brokerAccount,
              executionMode: process.env.EXECUTION_MODE || 'THEORETICAL',
              currentMarketPriceBySymbol: { [selectedPair]: currentPrice },
              telegramChatId,
              sendTelegramFn: sendTelegramMessage
            });
            if (activeDlCheck.breachAlertSent) {
              telegramMessagesSentCount++;
            }
            if (activeDlCheck.locked && activeDlCheck.emergencyProtection?.closedWatcherIds?.includes(watcher.id)) {
              watchersProcessedCount++;
              isWatcherSkipped = false;
              results.push({ userId, symbol, tradeStatus: 'COOLDOWN', result: 'Closed by Daily Loss Lockout protection' });
              return;
            }
          }
        } catch (activeDlErr: any) {
          console.warn(`[Daily Loss Check] Active trade monitor error for watcher ${watcher.id}:`, sanitizeErrorMessage(activeDlErr));
        }

        // Fetch chronological intrabar candles since opened_at so we never miss an SL/TP
        // hit that occurred and reversed between polling intervals.
        let activeTradeCandles: Candle[] = [];
        if (watcher.opened_at) {
          try {
            const monitoringPlan = resolveActiveTradeMonitoringPlan(watcher.opened_at);
            const historyRes = await defaultMarketDataService.getMarketData(
              {
                symbol: selectedPair,
                timeframe: monitoringPlan.timeframe,
                requiredCount: monitoringPlan.requiredCount,
                watcherId: watcher.id,
                userId,
                purpose: 'Active Trade Exit Verification'
              },
              twelveDataKey
            );
            if (historyRes.isValid && Array.isArray(historyRes.candles)) {
              activeTradeCandles = historyRes.candles;
            } else if (historyRes.errorType === 'QUOTA_EXHAUSTED' || historyRes.reason === 'TWELVE_DATA_RATE_LIMITED') {
              twelveDataExhausted = true;
            }
          } catch (historyErr: any) {
            logWatcherWarn('ACTIVE EXIT HISTORY', logCtx, `Could not load intrabar candles, falling back to spot check: ${sanitizeErrorMessage(historyErr)}`);
          }
        }

        const safeEntryPrice = entryPrice ?? 0;
        const safeStopLoss = stopLoss ?? 0;
        const safeTakeProfit = takeProfit ?? 0;
        const exitEval = evaluateActiveTradeExitWithHistory({
          direction: dir,
          entryPrice: safeEntryPrice,
          stopLoss: safeStopLoss,
          takeProfit: safeTakeProfit,
          openedAt: watcher.opened_at,
          currentPrice,
          candles: activeTradeCandles
        });
        const resolvedExitPrice = exitEval.exitPrice;

        if (exitEval.exitStatus === 'HOLDING') {
          console.log(`[STATE 2 - ACTIVE] Neither TP nor SL hit for Watcher ID: ${watcher.id} (${selectedPair}). Exiting immediately.`);
          watchersProcessedCount++;
          isWatcherSkipped = false;
          results.push({ userId, symbol, tradeStatus: 'ACTIVE', result: 'Holding' });
          console.log(`ACTIVE branch exited.`);
          return;
        }

        const lastScanMs = watcher.last_scan_at ? new Date(watcher.last_scan_at).getTime() : now.getTime();
        const cooldownUntilIso = new Date(Math.max(now.getTime(), lastScanMs) + scanIntervalMinutes * 60 * 1000).toISOString();

        // Handle SL Reached FIRST (conservative STOP_LOSS_FIRST tie-breaking)
        if (exitEval.exitStatus === 'SL_HIT') {
          const slActiveCheck = await assertWatcherStillActive(supabase, watcher.id);
          if (!slActiveCheck.active) {
            console.log(`[WATCHER STOPPED] Aborting SL transition/notification for stopped watcher ${watcher.id}.`);
            skipped.push({ userId, reason: 'Watcher stopped before SL transition' });
            watchersSkippedCount++;
            return;
          }
          console.log(`[STATE 2 - ACTIVE] ❌ Stop loss hit for Watcher ID: ${watcher.id} (${selectedPair})! Trigger: ${exitEval.triggeredBy}${exitEval.triggerCandleTimestamp ? ` @ ${exitEval.triggerCandleTimestamp}` : ''}, Exit price: ${resolvedExitPrice}, Spot: ${currentPrice}, SL: ${stopLoss}`);

          // Record completed trade to Learning Engine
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
          } catch (e: any) {
            console.warn('[Learning Engine] Could not fetch latest evaluation:', e.message);
          }

          const activeTradeIdSL = watcher.active_trade_id || watcher.last_signal_data?.trade_id || watcher.last_signal_data?.tradeId || null;

          // Perform AI Loss Post-Mortem Diagnosis
          let lossPostMortem: LossPostMortem | null = null;
          try {
            lossPostMortem = diagnoseLossOutcome({
              pair: selectedPair,
              timeframe: selectedTimeframe,
              direction: dir,
              entryPrice: safeEntryPrice,
              stopLoss: safeStopLoss,
              takeProfit: safeTakeProfit,
              exitPrice: resolvedExitPrice,
              openedAt: watcher.opened_at,
              closedAt: new Date().toISOString(),
              matchedRules: latestEval?.matched_rules || [],
              failedRules: latestEval?.failed_rules || []
            });
          } catch (pmErr) {
            console.warn("[Post-Mortem Engine] Failed to diagnose loss in market-watcher.ts:", pmErr);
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
            pair: selectedPair,
            direction: dir,
            entryPrice: safeEntryPrice,
            exitPrice: resolvedExitPrice,
            stopLoss: safeStopLoss,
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
            trade_id: activeTradeIdSL,
            evaluation_id: latestEval?.id || null,
            pair: selectedPair,
            timeframe: selectedTimeframe,
            strategy_mode: latestEval?.strategy_mode || 'HYBRID',
            entry_price: safeEntryPrice,
            stop_loss: safeStopLoss,
            take_profit: safeTakeProfit,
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
            gemini_confidence: null,
            market_snapshot: lossPostMortem ? { loss_post_mortem: lossPostMortem } : {},
            session: null,
            volatility: 'MEDIUM',
            notes: notesWithPM,
            decision_snapshot: decisionSnapshotWithPM,
            gross_pnl: slComputedPnl.grossPnl,
            net_pnl: slComputedPnl.netPnl,
            commission: watcher.commission ?? 0,
            swap: watcher.swap ?? 0,
            fees: 0,
            realized_r: -1.0
          });

          // Send Telegram alert with trade outcome, real-time win rate, and AI loss post-mortem
          if (telegramChatId) {
            try {
              const stats = await getUserWinRateStats(supabase, userId, selectedPair);
              const pipsDistance = Math.abs(calculatePipsDistance(selectedPair, safeEntryPrice || resolvedExitPrice, resolvedExitPrice));

              const slMsg = buildTelegramTradeOutcomeMessage({
                pair: selectedPair,
                direction: dir as 'BUY' | 'SELL',
                entryPrice: safeEntryPrice,
                exitPrice: resolvedExitPrice,
                stopLoss: safeStopLoss,
                takeProfit: safeTakeProfit,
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
              await sendTelegramMessage(telegramChatId, slMsg);
              telegramMessagesSentCount++;

              try {
                if (activeTradeIdSL) {
                  await recordFutureTradeOutcomeEvent(supabase, {
                    userId,
                    watcherId: watcher.id,
                    tradeId: activeTradeIdSL,
                    eventType: 'SL_HIT',
                    eventTimestamp: new Date().toISOString(),
                    price: resolvedExitPrice,
                    pips: -pipsDistance,
                    realizedR: -1.0,
                    netPnl: slComputedPnl.netPnl,
                    grossPnl: slComputedPnl.grossPnl,
                    sourceTable: 'market_watcher_cron',
                    sourceRecordId: activeTradeIdSL,
                    notes: slMsg
                  });
                }
              } catch (evErr: any) {
                console.warn('[Future Signal Tracker] Notice tracking SL outcome event:', evErr?.message);
              }
            } catch (tgErr: any) {
              console.error(`[TELEGRAM OUTCOME ERROR] Error sending SL outcome message:`, tgErr);
            }
          }

          // Transition to COOLDOWN (4 hours for STOP_LOSS / LOSS) & clear zone
          const cooldownUntilSl = new Date(Date.now() + 4 * 60 * 60 * 1000).toISOString();
          console.log(`[LOSS COOLDOWN] Watcher ${watcher.id} entered 4-hour cooldown after STOP_LOSS.`);

          const { data: slCooldownData, error: slCooldownErr } = await supabase
            .from("watchers")
            .update({
              trade_status: 'COOLDOWN',
              active_trade_id: null,
              zone_data: null,
              zone_status: 'NO_ZONE',
              zone_high: null,
              zone_low: null,
              closed_at: new Date().toISOString(),
              cooldown_until: cooldownUntilSl,
              last_scan_at: new Date().toISOString(),
              updated_at: new Date().toISOString()
            })
            .eq("id", watcher.id)
            .eq("status", "active")
            .select();

          if (slCooldownErr || !slCooldownData || slCooldownData.length === 0) {
            console.error(`[COOLDOWN UPDATE ERROR] Watcher ID: ${watcher.id} failed to update to COOLDOWN:`, slCooldownErr?.message || 'No rows returned');
          } else {
            console.log(`[COOLDOWN UPDATE SUCCESS] Watcher ID: ${watcher.id} successfully updated to trade_status = COOLDOWN in Supabase.`);
          }

          // Immediately evaluate Daily Loss Lockout after SL closure
          try {
            const postSlAcctCfg = await resolveAuthoritativeAccountConfig({
              userId,
              prefsRecord: prefsPrefetchError ? undefined : (prefsMap.get(userId) ?? null),
              prefsFetchError: prefsPrefetchError,
              propFirmSettings: propFirmPrefetchError ? undefined : (propFirmMap.get(userId) ?? null),
              propFirmFetchError: propFirmPrefetchError,
              supabase
            });
            if (postSlAcctCfg.valid) {
              const postSlDl = await handleDailyLossPostEventCheck({
                supabase,
                userId,
                accountConfig: postSlAcctCfg,
                brokerProvider,
                brokerAccount,
                executionMode: process.env.EXECUTION_MODE || 'THEORETICAL',
                telegramChatId,
                sendTelegramFn: sendTelegramMessage
              });
              if (postSlDl.breachAlertSent) {
                telegramMessagesSentCount++;
              }
              if (postSlAcctCfg.accountType === 'prop') {
                await recordPropFirmTradeClosure({
                  supabase,
                  userId,
                  watcherId: watcher.id,
                  pair: selectedPair,
                  strategyKey: watcher.strategy_id || latestEval?.strategy_mode || null,
                  tradeId: activeTradeIdSL,
                  outcome: 'LOSS',
                  netPnl: slComputedPnl.netPnl,
                  rawAccountType: 'prop',
                  closedAt: new Date().toISOString(),
                  propFirmSettings: postSlAcctCfg.propFirmSettings
                });
              }
            }
          } catch (postSlDlErr: any) {
            console.warn(`[Daily Loss Check] Post-SL daily loss evaluation error for watcher ${watcher.id}:`, sanitizeErrorMessage(postSlDlErr));
          }

          watchersProcessedCount++;
          isWatcherSkipped = false;
          await logCronBranch('ACTIVE_SL_HIT', 'SL_HIT', {
            finalSignal: 'NO_TRADE',
            status: 'warning'
          });
          results.push({ userId, symbol, tradeStatus: 'COOLDOWN', result: 'Closed SL' });
          console.log(`ACTIVE branch exited.`);
          return;
        }

        // Handle TP Reached
        if (exitEval.exitStatus === 'TP_HIT') {
          const tpActiveCheck = await assertWatcherStillActive(supabase, watcher.id);
          if (!tpActiveCheck.active) {
            console.log(`[WATCHER STOPPED] Aborting TP transition/notification for stopped watcher ${watcher.id}.`);
            skipped.push({ userId, reason: 'Watcher stopped before TP transition' });
            watchersSkippedCount++;
            return;
          }
          console.log(`[STATE 2 - ACTIVE] ✅ Target reached for Watcher ID: ${watcher.id} (${selectedPair})! Trigger: ${exitEval.triggeredBy}${exitEval.triggerCandleTimestamp ? ` @ ${exitEval.triggerCandleTimestamp}` : ''}, Exit price: ${resolvedExitPrice}, TP: ${takeProfit}`);

          // Record completed trade to Learning Engine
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
          } catch (e: any) {
            console.warn('[Learning Engine] Could not fetch latest evaluation:', e.message);
          }

          const activeTradeId = watcher.active_trade_id || watcher.last_signal_data?.trade_id || watcher.last_signal_data?.tradeId || null;

          const tpComputedPnl = computeTradeRealizedNetPnl({
            pair: selectedPair,
            direction: dir,
            entryPrice: safeEntryPrice,
            exitPrice: resolvedExitPrice,
            stopLoss: safeStopLoss,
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
            pair: selectedPair,
            timeframe: selectedTimeframe,
            strategy_mode: latestEval?.strategy_mode || 'HYBRID',
            entry_price: safeEntryPrice,
            stop_loss: safeStopLoss,
            take_profit: safeTakeProfit,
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
            gemini_confidence: null,
            market_snapshot: {},
            session: null,
            volatility: 'MEDIUM',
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
          if (telegramChatId) {
            try {
              const stats = await getUserWinRateStats(supabase, userId, selectedPair);
              const pipsDistance = Math.abs(calculatePipsDistance(selectedPair, safeEntryPrice || resolvedExitPrice, resolvedExitPrice));
              const realizedR = exitEval.realizedR > 0 ? exitEval.realizedR : calculateUnrealizedPnlR(dir, safeEntryPrice || resolvedExitPrice, safeStopLoss, resolvedExitPrice);

              const tpMsg = buildTelegramTradeOutcomeMessage({
                pair: selectedPair,
                direction: dir as 'BUY' | 'SELL',
                entryPrice: safeEntryPrice,
                exitPrice: resolvedExitPrice,
                stopLoss: safeStopLoss,
                takeProfit: safeTakeProfit,
                outcome: 'WIN',
                pips: pipsDistance,
                realizedR: realizedR > 0 ? realizedR : 2.0,
                totalTrades: stats.totalTrades,
                wins: stats.wins,
                losses: stats.losses,
                winRate: stats.winRate,
                pairTotalTrades: stats.pairTotalTrades,
                pairWins: stats.pairWins,
                pairWinRate: stats.pairWinRate
              });
              await sendTelegramMessage(telegramChatId, tpMsg);
              telegramMessagesSentCount++;

              try {
                if (activeTradeId) {
                  await recordFutureTradeOutcomeEvent(supabase, {
                    userId,
                    watcherId: watcher.id,
                    tradeId: activeTradeId,
                    eventType: 'TP_HIT',
                    eventTimestamp: new Date().toISOString(),
                    price: resolvedExitPrice,
                    pips: pipsDistance,
                    realizedR: realizedR > 0 ? realizedR : 2.0,
                    netPnl: tpComputedPnl.netPnl,
                    grossPnl: tpComputedPnl.grossPnl,
                    sourceTable: 'market_watcher_cron',
                    sourceRecordId: activeTradeId,
                    notes: tpMsg
                  });
                }
              } catch (evErr: any) {
                console.warn('[Future Signal Tracker] Notice tracking TP outcome event:', evErr?.message);
              }
            } catch (tgErr: any) {
              console.error(`[TELEGRAM OUTCOME ERROR] Error sending TP outcome message:`, tgErr);
            }
          }

          // Transition to COOLDOWN & clear zone so another zone is not marked until cooldown expires
          const { data: tpCooldownData, error: tpCooldownErr } = await supabase
            .from("watchers")
            .update({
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
            })
            .eq("id", watcher.id)
            .eq("status", "active")
            .select();

          if (tpCooldownErr || !tpCooldownData || tpCooldownData.length === 0) {
            console.error(`[COOLDOWN UPDATE ERROR] Watcher ID: ${watcher.id} failed to update to COOLDOWN:`, tpCooldownErr?.message || 'No rows returned');
          } else {
            console.log(`[COOLDOWN UPDATE SUCCESS] Watcher ID: ${watcher.id} successfully updated to trade_status = COOLDOWN in Supabase.`);
          }

          await syncPropFirmStateForActiveWatcher({
            supabase,
            userId,
            rawAccountType: prefsMap.get(userId)?.account_type,
            symbol: selectedPair,
            currentMarketPrice: resolvedExitPrice
          });

          try {
            const postTpAcctCfg = await resolveAuthoritativeAccountConfig({
              userId,
              prefsRecord: prefsPrefetchError ? undefined : (prefsMap.get(userId) ?? null),
              prefsFetchError: prefsPrefetchError,
              propFirmSettings: propFirmPrefetchError ? undefined : (propFirmMap.get(userId) ?? null),
              propFirmFetchError: propFirmPrefetchError,
              supabase
            });
            if (postTpAcctCfg.valid) {
              await handleDailyLossPostEventCheck({
                supabase,
                userId,
                accountConfig: postTpAcctCfg,
                brokerProvider,
                brokerAccount,
                executionMode: process.env.EXECUTION_MODE || 'THEORETICAL',
                telegramChatId,
                sendTelegramFn: sendTelegramMessage
              });
              if (postTpAcctCfg.accountType === 'prop') {
                await recordPropFirmTradeClosure({
                  supabase,
                  userId,
                  watcherId: watcher.id,
                  pair: selectedPair,
                  strategyKey: watcher.strategy_id || latestEval?.strategy_mode || null,
                  tradeId: activeTradeId,
                  outcome: 'WIN',
                  netPnl: tpComputedPnl.netPnl,
                  rawAccountType: 'prop',
                  closedAt: new Date().toISOString(),
                  propFirmSettings: postTpAcctCfg.propFirmSettings
                });
              }
            }
          } catch (postTpDlErr: any) {
            console.warn(`[Daily Loss Check] Post-TP daily loss evaluation error for watcher ${watcher.id}:`, sanitizeErrorMessage(postTpDlErr));
          }

          watchersProcessedCount++;
          isWatcherSkipped = false;
          await logCronBranch('ACTIVE_TP_HIT', 'TP_HIT', {
            finalSignal: 'NO_TRADE',
            status: 'success'
          });
          results.push({ userId, symbol, tradeStatus: 'COOLDOWN', result: 'Closed TP' });
          console.log(`ACTIVE branch exited.`);
          return;
        }

        await logCronBranch('ACTIVE_HOLDING', 'HOLDING', {
          finalSignal: 'WAIT',
          status: 'success'
        });
        console.log(`ACTIVE branch exited.`);
        return;
      }

      // =====================================================================
      // STATE 1 — WAITING
      // =====================================================================
      console.log(`ENTERING WAITING`);
      if (tradeStatus !== 'WAITING') {
        console.warn(`[STATE GUARD] Watcher ID: ${watcher.id} is in status '${tradeStatus}' (not WAITING). Bypassing signal generation.`);
        return;
      }

      // Strict Constraint: Check if user has an active trade for this symbol across ANY watcher.
      // A trade must hit either TP or stop loss before marking another zone.
      const cleanPairUpper = (selectedPair || '').replace('/', '').toUpperCase();
      let hasActiveTradeOnPair = (watchers || []).some((w: any) => {
        if (w.user_id !== userId) return false;
        const wPair = (w.selected_pair || w.symbol || '').replace('/', '').toUpperCase();
        return wPair === cleanPairUpper && (w.trade_status || '').toUpperCase() === 'ACTIVE';
      });

      if (!hasActiveTradeOnPair) {
        try {
          const { data: dbActiveList } = await supabase
            .from("watchers")
            .select("id, selected_pair, trade_status, status")
            .eq("user_id", userId)
            .eq("status", "active")
            .eq("trade_status", "ACTIVE");
          
          if (dbActiveList && dbActiveList.length > 0) {
            hasActiveTradeOnPair = dbActiveList.some((w: any) => {
              const p = (w.selected_pair || '').replace('/', '').toUpperCase();
              return p === cleanPairUpper;
            });
          }
        } catch (dbErr) {
          // Fallback to in-memory check
        }
      }

      if (hasActiveTradeOnPair) {
        console.log(`[ACTIVE TRADE LOCK] Pair ${selectedPair} currently has an ACTIVE trade in progress. Skipping zone marking until the active trade hits TP or SL.`);
        watchersProcessedCount++;
        isWatcherSkipped = false;
        await logCronBranch('ACTIVE_TRADE_LOCK', 'WAITING', {
          rejectionReason: 'Active trade open on pair; awaiting TP or SL before marking new zone.',
          finalSignal: 'WAIT',
          status: 'warning'
        });
        results.push({ userId, symbol: selectedPair, tradeStatus: 'WAITING', result: 'Active trade open on pair; awaiting TP or SL before marking new zone.' });
        return;
      }

      cronTimer.startStage("State 1 - Load Preferences & Strategy", watcher.id);
      console.log(`[BRANCH EXECUTED] WAITING branch for Watcher ID: ${watcher.id}`);

      let executionLogs: { time: string; message: string; type: 'info' | 'success' | 'error' | 'warning' }[] = [];
      const addLog = (message: string, type: 'info' | 'success' | 'error' | 'warning' = 'info') => {
        const time = new Date().toLocaleTimeString('en-GB', { hour12: false });
        executionLogs.push({ time, message, type });
      };

      addLog("Cron Started", "success");
      addLog("Watcher Due / Grace Window Passed", "success");

      let scanStart: number = Date.now();
      try {
        addLog("Watcher Loaded", "success");
        addLog(`Pair: ${selectedPair}`);

        // Use cached preferences and API keys
        const prefsRecord = prefsMap.get(userId);
        const apiKeyRecord = apiKeysMap.get(userId);

        const rawStrategyText = prefsRecord?.strategy_text;

        let executionMode: ExecutionMode = 'HYBRID';
        if (prefsRecord?.account_type) {
          const amMatch = prefsRecord.account_type.match(/ANALYSIS:([^|]+)/);
          if (amMatch) {
            const parsed = amMatch[1];
            if (parsed === 'HYBRID' || parsed === 'RULE_ONLY' || parsed === 'AI_ONLY') {
              executionMode = parsed as ExecutionMode;
            }
          }
        }
        if (MARKET_WATCHER_DECISION_MODE_OVERRIDE) {
          executionMode = MARKET_WATCHER_DECISION_MODE_OVERRIDE;
        }
        console.log(`[DECISION MODE] ${executionMode}${MARKET_WATCHER_DECISION_MODE_OVERRIDE ? ' (TEMPORARY OVERRIDE)' : ''}`);
        console.log(`[ANALYSIS MODE] Watcher: ${watcher.id} | Resulting Mode: ${executionMode}`);

        if (!rawStrategyText || !rawStrategyText.trim()) {
          console.log(`[CRON] Strategy text missing for ${userId}`);
          console.log(`LOG: Watcher ${watcher.id} skipped - Strategy text missing for user ${userId}`);
          skipped.push({ userId, reason: `Strategy text missing for ${userId}` });
          watchersSkippedCount++;
          return;
        }

        const strategyText = extractStrategyTextById(rawStrategyText, watcher.strategy_id);
        addLog("Strategy Loaded", "success");
        console.log(`LOG: Strategy loaded for ${selectedPair}`);

        // Check Telegram connection (already used cached above, but let's re-verify)
        if (!telegramChatId) {
          console.log(`LOG: Watcher ${watcher.id} skipped - Telegram not connected`);
          await logCronBranch('TELEGRAM_NOT_CONNECTED', 'SKIPPED', {
            rejectionReason: 'Telegram not connected',
            finalSignal: 'NO_TRADE',
            status: 'warning'
          });
          skipped.push({ userId, reason: "Telegram not connected" });
          watchersSkippedCount++;
          return;
        }

        const accountConfig = await resolveAuthoritativeAccountConfig({
          userId,
          prefsRecord: prefsPrefetchError ? undefined : (prefsRecord ?? null),
          prefsFetchError: prefsPrefetchError,
          propFirmSettings: propFirmPrefetchError ? undefined : (propFirmMap.get(userId) ?? null),
          propFirmFetchError: propFirmPrefetchError,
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
        logCtx.accountType = resolvedAccountType;
        logCtx.executionSource = 'cron';

        if (!accountConfig.valid) {
          const configErrCode = accountConfig.errorCode || 'INVALID_ACCOUNT_CONFIG';
          const configErrMsg = accountConfig.errorMessage || 'Invalid or incomplete account configuration.';
          console.log(`[ACCOUNT CONFIG] Watcher ${watcher.id} skipped - ${configErrCode}: ${configErrMsg}`);

          try {
            await recordEvaluation(supabase, {
              user_id: userId,
              watcher_id: watcher.id,
              pair: selectedPair,
              timeframe: selectedTimeframe,
              strategy_mode: executionMode,
              decision_score: 0,
              matched_weight: 0,
              possible_weight: 0,
              recommendation: 'FAIL',
              mandatory_rules_passed: false,
              matched_rules: [],
              failed_rules: [configErrCode],
              gemini_used: false,
              gemini_result: null,
              trade_sent: false,
              trade_reason: `${configErrCode}: ${configErrMsg}`,
              scan_duration_ms: Date.now() - scanStart,
              gemini_duration_ms: 0,
              decision_snapshot: {
                accountContext: {
                  accountType: accountConfig.accountType,
                  accountTypeLabel: accountConfig.accountTypeLabel,
                  firmName: accountConfig.firmName,
                  accountPhase: accountConfig.accountPhase,
                  configSource: accountConfig.configSource
                },
                zoneDetected: Boolean(watcher.zone_data || watcher.zone_type),
                executionEligibility: {
                  eligible: false,
                  category: 'INVALID_ACCOUNT_CONFIG',
                  errorCode: configErrCode,
                  reason: configErrMsg
                }
              }
            });
          } catch (evalErr) {
            console.warn(`[ACCOUNT CONFIG] Non-fatal evaluation log error for ${watcher.id}:`, evalErr);
          }

          await logCronBranch('INVALID_ACCOUNT_CONFIG', 'NO_TRADE', {
            rejectionReason: `${configErrCode}: ${configErrMsg}`,
            finalSignal: 'NO_TRADE',
            decisionScore: 0,
            status: 'error',
            logs: executionLogs
          });
          skipped.push({ userId, reason: configErrCode, details: configErrMsg });
          watchersSkippedCount++;
          return;
        }

        // Sync active/existing watcher telemetry in-place whenever resolved preferences/Prop Firm config changes
        if (watcher.account_size !== accountConfig.accountSize || watcher.risk_percentage !== accountConfig.riskPercentage) {
          try {
            await supabase
              .from('watchers')
              .update({
                account_size: accountConfig.accountSize,
                risk_percentage: accountConfig.riskPercentage,
                updated_at: new Date().toISOString()
              })
              .eq('id', watcher.id)
              .eq('status', 'active');
            watcher.account_size = accountConfig.accountSize;
            watcher.risk_percentage = accountConfig.riskPercentage;
          } catch (syncAcctErr) {
            console.warn(`[ACCOUNT CONFIG] Non-fatal watcher telemetry sync failure for ${watcher.id}:`, syncAcctErr);
          }
        }

        const normalizedAccountScope = accountConfig.accountType;
        dailyLossAccountScope = normalizedAccountScope === 'prop' ? 'prop' : 'personal';
        const accountSize = accountConfig.accountSize;
        const riskPercentage = accountConfig.riskPercentage;
        const riskRewardStr = accountConfig.riskRewardStr;
        const maxDailyRiskStr = accountConfig.maxDailyRiskStr;
        const maxDailyLossAmount = accountConfig.maxDailyLossAmount;
        const positionMode = accountConfig.positionMode;
        const preferredLotSize = accountConfig.preferredLotSize;

        // CHECKPOINT 1 (WAITING PRE-SCAN): Enforce Persistent Daily Loss Lockout before scanning/authorizing entries
        const preScanDailyLoss = await evaluateAndEnforceDailyLossGate({
          supabase,
          userId,
          accountConfig,
          proposedTradeRisk: 0,
          reserveSlot: false,
          brokerProvider,
          brokerAccount,
          executionMode: process.env.EXECUTION_MODE || 'THEORETICAL',
          telegramChatId,
          sendTelegramFn: sendTelegramMessage
        });
        if (preScanDailyLoss.breachAlertSent) {
          telegramMessagesSentCount++;
        }
        if (!preScanDailyLoss.allowed) {
          logWatcherWarn('DAILY LOSS LOCKOUT', logCtx, preScanDailyLoss.reason);
          try {
            await recordEvaluation(supabase, {
              user_id: userId,
              watcher_id: watcher.id,
              pair: selectedPair,
              timeframe: selectedTimeframe,
              strategy_mode: executionMode,
              decision_score: 0,
              matched_weight: 0,
              possible_weight: 0,
              recommendation: 'FAIL',
              mandatory_rules_passed: false,
              matched_rules: [],
              failed_rules: [preScanDailyLoss.reasonCode],
              gemini_used: false,
              gemini_result: null,
              trade_sent: false,
              trade_reason: `${preScanDailyLoss.reasonCode}: ${preScanDailyLoss.reason}`,
              scan_duration_ms: Date.now() - scanStart,
              gemini_duration_ms: 0,
              decision_snapshot: {
                accountContext: {
                  accountType: accountConfig.accountType,
                  accountTypeLabel: accountConfig.accountTypeLabel,
                  configSource: accountConfig.configSource
                },
                dailyLossGate: {
                  locked: preScanDailyLoss.locked,
                  status: preScanDailyLoss.status,
                  reasonCode: preScanDailyLoss.reasonCode,
                  configuredLimitAmount: preScanDailyLoss.configuredLimitAmount,
                  currentDailyLoss: preScanDailyLoss.currentDailyLoss,
                  remainingDailyLossBudget: preScanDailyLoss.remainingDailyLossBudget
                }
              }
            });
          } catch (dlEvalErr) {
            console.warn(`[Daily Loss Lockout] Evaluation log warning:`, dlEvalErr);
          }

          watchersProcessedCount++;
          isWatcherSkipped = false;
          await logCronBranch('DAILY_LOSS_LOCKOUT', preScanDailyLoss.locked ? 'DAILY_LOSS_LOCKED' : 'NO_TRADE', {
            rejectionReason: `${preScanDailyLoss.reasonCode}: ${preScanDailyLoss.reason}`,
            finalSignal: 'NO_TRADE',
            decisionScore: 0,
            status: 'warning',
            logs: executionLogs
          });
          results.push({
            userId,
            symbol,
            tradeStatus: preScanDailyLoss.locked ? 'DAILY_LOSS_LOCKED' : 'WAITING',
            result: preScanDailyLoss.reason
          });
          return;
        }

        // CHECKPOINT 1B (WAITING PRE-SCAN): Enforce Account-Wide Overall Drawdown Lock & Consecutive-Loss Circuit Breaker
        if (normalizedAccountScope === 'prop') {
          const preScanPropRisk = await authorizePropFirmTradeRisk({
            supabase,
            userId,
            rawAccountType: prefsRecord?.account_type || 'prop',
            watcherId: watcher.id,
            symbol: selectedPair,
            strategyKey: watcher.strategy_id || executionMode,
            proposedTradeRisk: 0,
            reserveSlot: false,
            propFirmSettings: accountConfig.propFirmSettings,
            marketQuality: { hasFreshValidSetup: false }
          });

          if (!preScanPropRisk.allowed) {
            logWatcherWarn('PROP FIRM ADAPTIVE RISK BLOCK', logCtx, `${preScanPropRisk.reasonCode}: ${preScanPropRisk.reason}`);
            try {
              await recordEvaluation(supabase, {
                user_id: userId,
                watcher_id: watcher.id,
                pair: selectedPair,
                timeframe: selectedTimeframe,
                strategy_mode: executionMode,
                decision_score: 0,
                matched_weight: 0,
                possible_weight: 0,
                recommendation: 'FAIL',
                mandatory_rules_passed: false,
                matched_rules: [],
                failed_rules: [preScanPropRisk.reasonCode],
                gemini_used: false,
                gemini_result: null,
                trade_sent: false,
                trade_reason: `${preScanPropRisk.reasonCode}: ${preScanPropRisk.reason}`,
                scan_duration_ms: Date.now() - scanStart,
                gemini_duration_ms: 0,
                decision_snapshot: {
                  accountContext: resolvedAccountContext,
                  propFirmRiskSnapshot: preScanPropRisk.snapshot
                }
              });
            } catch {
              // non-fatal eval log
            }
            watchersProcessedCount++;
            isWatcherSkipped = false;
            await logCronBranch('PROP_FIRM_RISK_LOCKOUT', preScanPropRisk.reasonCode, {
              rejectionReason: `${preScanPropRisk.reasonCode}: ${preScanPropRisk.reason}`,
              finalSignal: 'NO_TRADE',
              decisionScore: 0,
              status: 'warning',
              logs: executionLogs
            });
            results.push({
              userId,
              symbol,
              tradeStatus: preScanPropRisk.riskMode === 'PAUSED' ? 'PAUSED' : 'WAITING',
              result: preScanPropRisk.reason
            });
            return;
          }
        }

        if (normalizedAccountScope === 'prop' && accountConfig.propFirmSettings) {
          const propFirmSettings = accountConfig.propFirmSettings;
          console.log(`\n[ACCOUNT CONFIG]`);
          console.log(`Type: PROP FIRM`);
          console.log(`Config Source: ${accountConfig.configSource}`);
          console.log(`Firm: ${accountConfig.firmName || 'Prop Firm'}`);
          console.log(`Phase: ${accountConfig.accountPhase || 'Phase 1'}`);
          console.log(`Account Size: $${accountSize.toLocaleString()}`);
          console.log(`Risk Per Trade: ${riskPercentage}% ($${accountConfig.riskBudgetDollar.toFixed(2)})`);
          console.log(`Daily Loss Limit: ${propFirmSettings.daily_loss_limit ?? 'N/A'}${propFirmSettings.daily_loss_limit_type === 'PERCENTAGE' ? '%' : '$'} (${propFirmSettings.daily_loss_calculation_basis || 'BALANCE'})`);
          console.log(`Max Drawdown: ${propFirmSettings.maximum_drawdown ?? 'N/A'}${propFirmSettings.drawdown_type === 'TRAILING' ? '% (TRAILING)' : '% (STATIC)'}`);
          console.log(`Strategy: ${strategyText ? strategyText.substring(0, 100) + '...' : 'N/A'}`);
        } else {
          console.log(`\n[ACCOUNT CONFIG]`);
          console.log(`Type: PERSONAL`);
          console.log(`Config Source: ${accountConfig.configSource}`);
          console.log(`Account Size: $${accountSize.toLocaleString()}`);
          console.log(`Risk: ${riskPercentage}% ($${accountConfig.riskBudgetDollar.toFixed(2)})`);
          console.log(`Risk Reward: ${riskRewardStr}`);
          console.log(`Max Daily Risk: ${maxDailyRiskStr}`);
          console.log(`Position Mode: ${positionMode}`);
          console.log(`Strategy: ${strategyText ? strategyText.substring(0, 100) + '...' : 'N/A'}`);
        }

        if (executionMode === 'AI_ONLY' && (!apiKeyRecord || !apiKeyRecord.api_key)) {
          console.log(`LOG: Watcher ${watcher.id} skipped - Gemini API Key missing (Execution mode is ${executionMode})`);
          skipped.push({ userId, reason: "Gemini API Key missing" });
          watchersSkippedCount++;
          return;
        }

        // === SPREAD ALERT LIFECYCLE RECOVERY PROBE (ONLY WHEN PREVIOUSLY BLOCKED) ===
        // Ensures a BLOCKED watcher continues monitoring live spread every 5 minutes
        // even on !isNewCandle or non-signal scans, suppresses duplicate pause alerts,
        // and sends exactly ONE recovery notification once verified fresh bid/ask returns.
        if (needsSpreadRecoveryProbe(watcher) && !twelveDataExhausted) {
          try {
            const probeOutcome = await evaluateHighSpreadGate({
              userId,
              watcherId: watcher.id,
              symbol: selectedPair,
              prefsRecord
            });

            if (probeOutcome.reasonCode === 'MARKET_DATA_QUOTA_EXHAUSTED') {
              twelveDataExhausted = true;
            }

            const probeLifecycle = await processSpreadAlertLifecycle({
              supabase,
              watcher,
              outcome: probeOutcome,
              chatId: telegramChatId,
              sendFn: sendTelegramMessage
            });

            if (probeLifecycle.sent) {
              telegramMessagesSentCount++;
              if (probeLifecycle.lifecycleEvent === 'RECOVERED') {
                console.log(`[HIGH SPREAD RECOVERY] Watcher ID: ${watcher.id} (${selectedPair}): Verified live spread data restored (${probeOutcome.auditRecord?.spread ?? 'N/A'} ${probeOutcome.auditRecord?.spreadUnit || 'pips'}). Transitioned BLOCKED -> NORMAL.`);
              }
            }
          } catch (probeErr: any) {
            console.warn(`[HIGH SPREAD RECOVERY PROBE] Non-fatal error for watcher ${watcher.id}:`, probeErr?.message || probeErr);
          }
        }

        // Candle Data Downloaded via MarketDataGateway
        const mappedSymbol = toDisplaySymbol(selectedPair);

        let quoteData: any = null;
        let candleData: Candle[] = [];

        if (twelveDataExhausted) {
          console.warn(`[Twelve Data Rate Limit] Watcher ${watcher.id} skipped due to quota exhaustion cooldown. Deferring until next cron cycle.`);
          skipped.push({ userId, reason: "TwelveData rate limit / quota exhausted" });
          watchersSkippedDueToRateLimitCount++;
          watchersSkippedCount++;
          return;
        }

        const requiredCandles = getRequiredCandleCountForTimeframe(selectedTimeframe);
        const tsResult = await fetchMarketDataForCron({
          symbol: mappedSymbol,
          timeframe: selectedTimeframe,
          requiredCount: requiredCandles,
          watcherId: watcher.id,
          userId: userId,
          purpose: 'Cron Market Watcher Scan'
        });
        
        const glob = getMarketDataStats();
        tdStats.requests = glob.requests;
        tdStats.cacheHits = glob.cacheHits;

        if (!tsResult.isValid) {
          if (tsResult.errorType === 'QUOTA_EXHAUSTED' || tsResult.reason === 'MARKET_DATA_PROVIDER_QUOTA_EXHAUSTED' || tsResult.reason?.includes("RATE_LIMITED") || tsResult.reason?.includes("429")) {
            twelveDataExhausted = true;
            console.warn(`[Twelve Data Rate Limit] Watcher ${watcher.id} skipped due to MARKET_DATA_PROVIDER_QUOTA_EXHAUSTED.`);
            skipped.push({ userId, reason: "MARKET_DATA_PROVIDER_QUOTA_EXHAUSTED" });
            watchersSkippedDueToRateLimitCount++;
            watchersSkippedCount++;
            return;
          } else {
            console.warn(`[Twelve Data API] error for ${mappedSymbol}: ${tsResult.reason}`);
          }
        } else {
          addLog("Candle Downloaded", "success");
          candleData = tsResult.candles || [];
          if (candleData.length > 0) {
            quoteData = candleData[candleData.length - 1];
          }
        }

        if (twelveDataExhausted) {
          console.warn(`[Twelve Data Rate Limit] Watcher ${watcher.id} skipped due to quota exhaustion. Deferring until next cron cycle.`);
          await logCronBranch('MARKET_DATA_UNAVAILABLE', 'QUOTA_EXHAUSTED', {
            rejectionReason: 'MARKET_DATA_PROVIDER_QUOTA_EXHAUSTED',
            finalSignal: 'NO_TRADE',
            status: 'warning',
            logs: executionLogs
          });
          skipped.push({ userId, reason: "MARKET_DATA_PROVIDER_QUOTA_EXHAUSTED" });
          watchersSkippedDueToRateLimitCount++;
          watchersSkippedCount++;
          return;
        }

        if (candleData.length < 2) {
           console.log(`LOG: Watcher ${watcher.id} skipped - Candle data downloaded: NO (insufficient data)`);
           await logCronBranch('MARKET_DATA_UNAVAILABLE', 'NO_TRADE', {
             rejectionReason: tsResult.reason || 'Insufficient market data.',
             finalSignal: 'NO_TRADE',
             status: 'warning',
             logs: executionLogs
           });
           skipped.push({ userId, reason: "Insufficient market data." });
           watchersSkippedCount++;
           return;
        }
        console.log(`LOG: Candle data downloaded for ${selectedPair}: YES (${candleData.length} candles${tsResult.fromCache ? ', fromCache: true' : ''})`);

        // Phase 2 & 3: Timeframe Logic & New Candle Check
        const latestClosedCandle = candleData[candleData.length - 2] || candleData[candleData.length - 1];
        const latestClosedCandleTime = String(latestClosedCandle?.timestamp || '');
        const lastAnalyzedTime = watcher.last_analyzed_closed_candle_time || '';
        const isNewCandle = latestClosedCandleTime && latestClosedCandleTime !== lastAnalyzedTime;

        if (!isNewCandle) {
          console.log(`[Timeframe Logic] Watcher ${watcher.id} skipped - Same candle already analyzed (${latestClosedCandleTime}). Exiting.`);
          await logCronBranch('WAITING', 'NO_NEW_CANDLE', {
            rejectionReason: `Same candle already analyzed (${latestClosedCandleTime})`,
            finalSignal: 'NO_TRADE',
            status: 'success',
            logs: executionLogs
          });
          skipped.push({ userId, reason: "Same candle already analyzed (no new closed candle)" });
          watchersSkippedBecauseNoNewCandleCount++;
          watchersSkippedCount++;
          return;
        }

        scanStart = Date.now();

        // Fix 1: Validate Market Data Temporal Integrity
        const integrity = validateMarketDataIntegrity(selectedPair, candleData);
        if (!integrity.valid) {
          console.log(`[Market Data Integrity] Watcher ${watcher.id} (${selectedPair}) skipped - ${integrity.reason}`);
          skipped.push({ userId, reason: `Market data integrity check failed: ${integrity.reason}` });
          watchersSkippedCount++;

          const scanDurationMs = Date.now() - scanStart;
          await recordEvaluation(supabase, {
            user_id: userId,
            watcher_id: watcher.id,
            pair: selectedPair,
            timeframe: selectedTimeframe,
            strategy_mode: 'HYBRID',
            decision_score: 0,
            matched_weight: 0,
            possible_weight: 0,
            recommendation: 'FAIL',
            mandatory_rules_passed: false,
            matched_rules: [],
            failed_rules: [`Market Data Integrity Failed: ${integrity.reason}`],
            gemini_used: false,
            trade_sent: false,
            trade_reason: `Market data invalid (${integrity.status}): ${integrity.reason}`,
            scan_duration_ms: scanDurationMs,
            decision_snapshot: null
          });

          await supabase
            .from("watchers")
            .update({
               last_scan_at: new Date().toISOString(),
               updated_at: new Date().toISOString()
            })
            .eq("id", watcher.id)
            .eq("status", "active");

          return;
        }

        // Extract market structure & compile strategy
        addLog("Strategy Compiled", "success");
        cronTimer.startStage("Market Structure & Strategy Compilation", watcher.id);
        const compiledStrategy = compileStrategy(strategyText);
        const strategyCompilationConfidenceRecord = normalizeConfidence(
          compiledStrategy.overall_confidence ?? compiledStrategy.confidence,
          'strategy_compilation',
          'Strategy Compiler'
        );
        const strategyCompilationConfidence = strategyCompilationConfidenceRecord.normalized;

        const zoneBoundaryMode = parseZoneBoundaryModeFromPrefs(prefsRecord);
        const closedCandles = candleData.length > 2 ? candleData.slice(0, -1) : candleData;
        const marketStructure = extractMarketStructure(
          closedCandles,
          compiledStrategy.blueprint || compiledStrategy.detector_validation?.supported_detectors,
          { zoneBoundaryMode, pair: selectedPair, timeframe: selectedTimeframe, hasFormingCandle: false }
        );
        marketStructure.pair = selectedPair;
        marketStructure.timeframe = selectedTimeframe;
        marketStructure.zoneBoundaryMode = zoneBoundaryMode;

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

        // Enforce Higher Timeframe (HTF: 4H / 1D) Trend Alignment (User Default Requirement)
        const htfPreference = compiledStrategy.compiled_rules?.preferred_htf || 'H4';
        const htfTrendResult = await resolveHigherTimeframeTrend(
          selectedPair,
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

        console.log(`[HTF TREND] Watcher ID: ${watcher.id} (${selectedPair}): ${htfTrendResult.timeframe} Trend is ${htfTrendResult.trend} (${htfTrendResult.reason}). Enforcing trend-following zone markout.`);
        logWatcherEvent('HTF TREND EVALUATION', logCtx, {
          'HTF Timeframe': htfTrendResult.timeframe,
          'HTF Trend': htfTrendResult.trend,
          'Allowed Direction': htfTrendResult.allowedDirection,
          'Reason': htfTrendResult.reason
        });

        // User Rule: If trend is sideways or is not clear, allow structural zone discovery while maintaining cautious execution.
        if (htfTrendResult.trend === 'SIDEWAYS' || htfTrendResult.allowedDirection === 'NONE') {
          console.log(`[HTF SIDEWAYS NOTICE] Watcher ID: ${watcher.id} (${selectedPair}): ${htfTrendResult.timeframe} Trend is SIDEWAYS / unclear (${htfTrendResult.reason}). Proceeding with structural zone discovery.`);
        }

        // =====================================================================
        // STATEFUL ZONE MARKOUT & TAP CONFIRMATION LIFECYCLE
        // =====================================================================
        cronTimer.startStage("Stateful Zone Evaluation", watcher.id);
        const latestCandle = candleData[candleData.length - 1];
        const activeCurrentPrice = latestCandle?.close || 0;

        const persistedZonesRead = await fetchPersistedWatcherZones(supabase, watcher.id, { includeTerminal: true, limit: 200 });
        const persistedByKey = new Map<string, MarketZoneRow>();
        if (persistedZonesRead.ok) {
          for (const row of persistedZonesRead.zones) {
            if (row.zone_key) persistedByKey.set(row.zone_key, row);
          }
        } else if (persistedZonesRead.tableMissing) {
          console.warn(`[MARKET_ZONES NOTICE] Watcher ID: ${watcher.id}: Table public.market_zones not yet migrated; using watchers.zone_data for backward compatibility.`);
        } else {
          console.error(`[MARKET_ZONES READ ERROR] Watcher ID: ${watcher.id}: ${persistedZonesRead.error}`);
          logWatcherWarn('MARKET_ZONES READ ERROR', logCtx, `Failed to load persisted zones: ${persistedZonesRead.error}`);
        }

        const marketZonesTableAvailable = persistedZonesRead.ok;
        const persistZoneSafely = async (zoneToPersist: MarkedZone, reason?: string | null) => {
          if (!marketZonesTableAvailable) return;
          const res = await persistMarketZone(supabase, zoneToPersist, {
            watcherId: watcher.id,
            userId,
            symbol: selectedPair,
            timeframe: selectedTimeframe,
            htfTrend: htfTrendResult.trend,
            candleTime: normalizeCandleTimestamp(latestClosedCandle?.timestamp),
            priceAtTransition: Number(latestClosedCandle?.close) || activeCurrentPrice || null,
            reason: reason || null
          });
          if (!res.ok) {
            console.error(`[MARKET_ZONES WRITE ERROR] Watcher ID: ${watcher.id} (${selectedPair}): ${res.error}`);
            logWatcherWarn('MARKET_ZONES WRITE ERROR', logCtx, `Failed to persist zone ${zoneToPersist.zoneKey || zoneToPersist.id}: ${res.error}`);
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
          if (expErr && expErr.message?.includes('zone_')) {
            await supabase.from("watchers").update({
              updated_at: new Date().toISOString()
            }).eq("id", watcher.id).eq("status", "active");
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
          const currentKey = ensureDeterministicZoneKey(currentZone, selectedPair, selectedTimeframe);
          currentZone.zoneKey = currentKey;
          const existingPersisted = persistedByKey.get(currentKey);
          if (existingPersisted) {
            currentZone = reconcileZoneWithPersisted(currentZone, existingPersisted);
            if (isTerminalMarketZoneState(existingPersisted.state) || currentZone.isTerminal || isTerminalZoneStatus(currentZone.status)) {
              console.log(`[MARKET_ZONES TERMINAL RESTORE] Watcher ID: ${watcher.id}: Zone ${currentKey} is locked in terminal state ${existingPersisted.state || currentZone.status}; not eligible as active primary.`);
              currentZone = null;
            }
          } else if (currentZone.isTerminal || isTerminalZoneStatus(currentZone.status) || isTerminalMarketZoneState(currentZone.status)) {
            console.log(`[MARKET_ZONES TERMINAL RESTORE] Watcher ID: ${watcher.id}: Zone ${currentKey} is already terminal (${currentZone.status}) in watchers.zone_data; not eligible as active primary.`);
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
            console.log(`[MARKET_ZONES DB RESTORE] Watcher ID: ${watcher.id}: Restored active ${currentZone.type} zone ${currentZone.zoneKey} [${currentZone.low} - ${currentZone.high}] from public.market_zones.`);
          }
        }

        let lastZoneEval: ZoneEvaluationResult | null = null;
        // Authoritative discovery keeps ineligible/counter-HTF zones in allZones for non-destructive persistence & chart display.
        const zoneDiscovery = identifySupplyAndDemandZones(
          closedCandles,
          marketStructure,
          compiledStrategy,
          activeCurrentPrice,
          [],
          { zoneBoundaryMode, includeIneligible: true, hasFormingCandle: false }
        );

        const reconciledAllZones: MarkedZone[] = zoneDiscovery.allZones.map((discovered) => {
          const key = ensureDeterministicZoneKey(discovered, selectedPair, selectedTimeframe);
          const withKey: MarkedZone = {
            ...discovered,
            zoneKey: key,
            symbol: selectedPair,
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
          const persistedRow = persistedByKey.get(key);
          return reconcileZoneWithPersisted(withKey, persistedRow);
        });

        // Reconcile execution candidates strictly against persisted terminal states & HTF/strategy eligibility
        const reconciledByKey = new Map<string, MarkedZone>();
        for (const z of reconciledAllZones) {
          if (z.zoneKey) reconciledByKey.set(z.zoneKey, z);
        }
        const candidates = zoneDiscovery.candidates
          .map((cand) => {
            const key = ensureDeterministicZoneKey(cand, selectedPair, selectedTimeframe);
            const reconciled = reconciledByKey.get(key) || reconcileZoneWithPersisted({ ...cand, zoneKey: key, symbol: selectedPair, timeframe: selectedTimeframe }, persistedByKey.get(key));
            return reconciled;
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

        // Attach full reconciled multi-zone array for chart backward compatibility
        zoneDiscovery.allZones = reconciledAllZones;

        // Persist EVERY discovered valid zone independently (not only the primary zone)
        if (marketZonesTableAvailable && reconciledAllZones.length > 0) {
          const batchPersist = await persistDiscoveredZones(
            supabase,
            watcher.id,
            userId,
            reconciledAllZones,
            {
              symbol: selectedPair,
              timeframe: selectedTimeframe,
              htfTrend: htfTrendResult.trend,
              candleTime: normalizeCandleTimestamp(latestClosedCandle?.timestamp),
              priceAtTransition: Number(latestClosedCandle?.close) || activeCurrentPrice || null
            }
          );
          if (!batchPersist.ok) {
            console.error(`[MARKET_ZONES BATCH PERSIST ERROR] Watcher ID: ${watcher.id} (${selectedPair}): ${batchPersist.errors.join(' | ')}`);
            logWatcherWarn('MARKET_ZONES WRITE ERROR', logCtx, `Failed to persist ${batchPersist.failedZones.length} zone(s): ${batchPersist.errors.join('; ')}`);
          }
          for (const row of batchPersist.persistedZones) {
            if (row.zone_key) persistedByKey.set(row.zone_key, row);
          }
        }

        // 1. If an active zone already exists, evaluate its state
        if (currentZone && currentZone.status !== 'INVALIDATED') {
          const isCounterHtfZone =
            htfTrendResult.confidence >= 70 && (
              (htfTrendResult.trend === 'BEARISH' && currentZone.direction === 'BUY') ||
              (htfTrendResult.trend === 'BULLISH' && currentZone.direction === 'SELL')
            );

          const scopeCheck = isZoneOutOfTimeframeScope(currentZone, candleData, activeCurrentPrice, selectedTimeframe, selectedPair);

          if (isCounterHtfZone || scopeCheck.outOfScope) {
            const purgeReason = scopeCheck.outOfScope
              ? (scopeCheck.reason || `Zone [${currentZone.low} - ${currentZone.high}] is out of ${selectedTimeframe} timeframe scope.`)
              : `Counter-HTF zone cleared: ${htfTrendResult.timeframe} trend is ${htfTrendResult.trend} vs ${currentZone.direction} ${currentZone.type} [${currentZone.low} - ${currentZone.high}].`;
            const purgeLogPrefix = scopeCheck.outOfScope ? '[ZONE CLEARED BY TIMEFRAME SCOPE]' : '[ZONE CLEARED BY HTF TREND]';
            console.log(`${purgeLogPrefix} Watcher ID: ${watcher.id} (${selectedPair}): ${purgeReason}`);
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
            const { error: htfClrErr } = await supabase.from("watchers").update({
              zone_data: null,
              zone_status: 'NO_ZONE',
              zone_high: null,
              zone_low: null,
              zone_type: null,
              zone_invalidation_level: null,
              zone_tapped_at: null,
              updated_at: new Date().toISOString()
            }).eq("id", watcher.id).eq("status", "active");
            if (htfClrErr && htfClrErr.message?.includes('zone_')) {
              await supabase.from("watchers").update({
                updated_at: new Date().toISOString()
              }).eq("id", watcher.id).eq("status", "active");
            }
            currentZone = null;
          } else {
            // Only upgrade an un-tapped zone when an objectively stronger fresh institutional zone is discovered
            const topCandidate = candidates[0] || null;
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
              console.log(`[ZONE SELF-CORRECTION] Watcher ID: ${watcher.id} (${selectedPair}): Switching primary focus [${currentZone.low} - ${currentZone.high}] (${currentZone.type}) to superior institutional zone [${topCandidate?.low} - ${topCandidate?.high}] (Strength: ${topCandidate?.strength} vs ${currentZone.strength || 'N/A'}). Previous zone remains persisted.`);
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
                { pair: selectedPair, timeframe: selectedTimeframe, hasFormingCandle: false }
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
            console.log(`[ZONE CLEARED/EXPIRED] Watcher ID: ${watcher.id} (${selectedPair}) marked zone [${currentZone.low} - ${currentZone.high}] (${currentZone.type}) transition: ${zoneEval.status} - ${zoneEval.reason}. Clearing primary zone.`);
            logWatcherEvent('ZONE INVALIDATED', logCtx, {
              'Zone Type': currentZone.type,
              'Zone High': currentZone.high,
              'Zone Low': currentZone.low,
              'Invalidation Level': currentZone.invalidationLevel,
              'Reason': zoneEval.reason
            });

            await persistZoneSafely(zoneEval.updatedZone, zoneEval.reason);
            const { error: invalidErr } = await supabase.from("watchers").update({
              zone_data: zoneEval.updatedZone,
              zone_status: zoneEval.status,
              zone_high: null,
              zone_low: null,
              zone_type: null,
              zone_invalidation_level: null,
              zone_tapped_at: null,
              updated_at: new Date().toISOString()
            }).eq("id", watcher.id).eq("status", "active");

            if (invalidErr && invalidErr.message?.includes('zone_')) {
              await supabase.from("watchers").update({
                updated_at: new Date().toISOString()
              }).eq("id", watcher.id).eq("status", "active");
            }

            currentZone = null; // Cleared from active status, allows discovering fresh zone below in same cycle
          } else if (!zoneEval.isTapped) {
            // Zone is intact, but price has NOT tapped the zone yet.
            // Preserves 100% of Gemini API quota and halts scan cleanly!
            console.log(`[WAITING FOR ZONE TAP] Watcher ID: ${watcher.id} (${selectedPair}): Price ${activeCurrentPrice} is outside marked zone [${currentZone.low} - ${currentZone.high}] (${currentZone.type} ${currentZone.direction}). Bypassing AI evaluation.`);
            logWatcherEvent('WAITING FOR ZONE TAP', logCtx, {
              'Zone Type': currentZone.type,
              'Direction': currentZone.direction,
              'Zone Bounds': `[${currentZone.low} - ${currentZone.high}]`,
              'Current Price': activeCurrentPrice,
              'Invalidation Level': currentZone.invalidationLevel,
              'Action': 'WAITING_FOR_PRICE_TO_REACH_ZONE'
            });

            const scanDurationMs = Date.now() - scanStart;
            await recordEvaluation(supabase, {
              user_id: userId,
              watcher_id: watcher.id,
              pair: selectedPair,
              timeframe: selectedTimeframe,
              strategy_mode: executionMode,
              decision_score: 0,
              matched_weight: 0,
              possible_weight: 0,
              recommendation: 'FAIL',
              mandatory_rules_passed: false,
              matched_rules: [],
              failed_rules: [`Price ${activeCurrentPrice} has not reached marked ${currentZone.type} zone [${currentZone.low} - ${currentZone.high}]`],
              gemini_used: false,
              trade_sent: false,
              trade_reason: `Waiting for price to enter marked ${currentZone.type} zone [${currentZone.low} - ${currentZone.high}]. AI confirmation bypassed.`,
              scan_duration_ms: scanDurationMs,
              decision_snapshot: null
            });

            currentZone = attachZoneDiscoveryContext(zoneEval.updatedZone, zoneDiscovery);
            await persistZoneSafely(currentZone, zoneEval.reason);

            const { error: waitErr } = await supabase
              .from("watchers")
              .update({
                zone_data: currentZone,
                zone_status: 'WAITING_FOR_TAP',
                zone_tapped_at: null,
                last_scan_at: new Date().toISOString(),
                last_analyzed_closed_candle_time: latestClosedCandleTime,
                updated_at: new Date().toISOString()
              })
              .eq("id", watcher.id)
              .eq("status", "active");

            if (waitErr && waitErr.message?.includes('zone_')) {
              await supabase
                .from("watchers")
                .update({
                  last_scan_at: new Date().toISOString(),
                  last_analyzed_closed_candle_time: latestClosedCandleTime,
                  updated_at: new Date().toISOString()
                })
                .eq("id", watcher.id)
                .eq("status", "active");
            }

            watchersProcessedCount++;
            isWatcherSkipped = false;
            await logCronBranch('WAITING_FOR_TAP', 'WAITING_FOR_TAP', {
              rejectionReason: `Price ${activeCurrentPrice} has not reached marked ${currentZone.type} zone [${currentZone.low} - ${currentZone.high}]`,
              finalSignal: 'NO_TRADE',
              decisionScore: 0,
              status: 'success',
              logs: executionLogs
            });
            results.push({ userId, symbol, tradeStatus: 'WAITING_FOR_TAP', result: 'Waiting for zone tap' });
            return;
          } else {
            // Zone is TAPPED!
            const isLiveInZone = activeCurrentPrice >= currentZone.low && activeCurrentPrice <= currentZone.high;
            const tapStatusMsg = isLiveInZone
              ? `Price ${activeCurrentPrice} tapped marked zone [${currentZone.low} - ${currentZone.high}] (${currentZone.type})`
              : `Marked zone [${currentZone.low} - ${currentZone.high}] (${currentZone.type}) was tapped (Current Price: ${activeCurrentPrice})`;
            console.log(`[ZONE TAPPED] Watcher ID: ${watcher.id} (${selectedPair}): ${tapStatusMsg}. Proceeding to confirmation analysis.`);
            logWatcherEvent('ZONE TAPPED', logCtx, {
              'Zone Type': currentZone.type,
              'Zone Bounds': `[${currentZone.low} - ${currentZone.high}]`,
              'Tapped Price': activeCurrentPrice,
              'Action': 'RUNNING_CONFIRMATION_ANALYSIS'
            });

            currentZone = attachZoneDiscoveryContext(zoneEval.updatedZone, zoneDiscovery);
            await persistZoneSafely(currentZone, zoneEval.reason);
            const { error: tapErr } = await supabase.from("watchers").update({
              zone_data: currentZone,
              zone_status: currentZone.status,
              zone_high: currentZone.high,
              zone_low: currentZone.low,
              zone_type: currentZone.type,
              zone_invalidation_level: currentZone.invalidationLevel,
              zone_tapped_at: currentZone.tappedAt || currentZone.firstTapTime || normalizeCandleTimestamp(latestClosedCandle?.timestamp),
              updated_at: new Date().toISOString()
            }).eq("id", watcher.id).eq("status", "active");

            if (tapErr && tapErr.message?.includes('zone_')) {
              await supabase.from("watchers").update({
                updated_at: new Date().toISOString()
              }).eq("id", watcher.id).eq("status", "active");
            }
          }
        }
      }
    }


        // 2. If NO active zone exists, identify and mark a fresh high-quality structural zone
        // CRITICAL: A trade must hit either TP or stop loss before marking another zone.
        if (!currentZone) {
          const isActuallyActive = (tradeStatus === 'ACTIVE' || watcher.trade_status === 'ACTIVE' || watcher.active_trade_id || hasActiveTradeOnPair) && watcher.status === 'active';
          if (isActuallyActive) {
            console.log(`[ZONE MARKING BLOCKED] Watcher ID: ${watcher.id} (${selectedPair}) has an active trade in progress. Must hit TP or SL before marking another zone.`);
            watchersProcessedCount++;
            isWatcherSkipped = false;
            results.push({ userId, symbol: selectedPair, tradeStatus: watcher.trade_status, result: 'Awaiting TP or SL before marking new zone.' });
            return;
          }

          let discoveredZone: MarkedZone | null = null;
          let curationReason = '';

          if (candidates.length > 0) {
            // Always use deterministic structural ranking for zone discovery so Gemini quota is preserved
            // exclusively for valid local rule-based setups at a tapped key zone.
            discoveredZone = attachZoneDiscoveryContext(candidates[0], zoneDiscovery);
            curationReason = discoveredZone.reasoning;
          }

          if (discoveredZone) {
            if (curationReason && !discoveredZone.reasoning) {
              discoveredZone.reasoning = curationReason;
            }
            console.log(`[ZONE MARKED] Watcher ID: ${watcher.id} (${selectedPair}): Identified ${discoveredZone.type} (${discoveredZone.direction}) [${discoveredZone.low} - ${discoveredZone.high}].`);
            logWatcherEvent('ZONE MARKED', logCtx, {
              'Zone ID': discoveredZone.id,
              'Zone Type': discoveredZone.type,
              'Direction': discoveredZone.direction,
              'Zone Bounds': `[${discoveredZone.low} - ${discoveredZone.high}]`,
              'Invalidation Level': discoveredZone.invalidationLevel,
              'Reasoning': discoveredZone.reasoning
            });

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
                { pair: selectedPair, timeframe: selectedTimeframe, hasFormingCandle: false }
              );
              lastZoneEval = immediateEval;
              if (immediateEval.isInvalidated || isTerminalZoneStatus(immediateEval.status)) {
                await persistZoneSafely(immediateEval.updatedZone, immediateEval.reason);
                currentZone = null;
              } else {
                currentZone = attachZoneDiscoveryContext(immediateEval.updatedZone, zoneDiscovery);
                await persistZoneSafely(currentZone, immediateEval.reason);
                const { error: markErr } = await supabase.from("watchers").update({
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

                if (markErr && markErr.message?.includes('zone_')) {
                  console.warn(`[Watcher Zone DB Notice] 'zone_data' columns missing in Supabase 'watchers' table (${markErr.message}).`);
                  await supabase.from("watchers").update({
                    updated_at: new Date().toISOString()
                  }).eq("id", watcher.id).eq("status", "active");
                }

                console.log(`[ZONE MARKED & TAPPED] Watcher ID: ${watcher.id} (${selectedPair}): Newly discovered zone [${currentZone.low} - ${currentZone.high}] (${currentZone.type} ${currentZone.direction}) tapped on closed bar ${tapCandleTime || 'unknown'}. Status: ${currentZone.status}.`);
                logWatcherEvent('ZONE TAPPED', logCtx, {
                  'Zone Type': currentZone.type,
                  'Zone Bounds': `[${currentZone.low} - ${currentZone.high}]`,
                  'Tapped Candle': tapCandleTime || latestClosedCandle?.timestamp || '',
                  'Closed Price': closedClosePrice,
                  'Action': 'EVALUATING_CONFIRMATION_IN_SAME_CYCLE'
                });
              }
            } else {
              discoveredZone.status = 'WAITING_FOR_TAP';
              discoveredZone.tapCount = 0;
              discoveredZone.tappedAt = null;

              await persistZoneSafely(discoveredZone, 'Primary zone marked; waiting for tap');
              const { error: markErr } = await supabase.from("watchers").update({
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

              if (markErr && markErr.message?.includes('zone_')) {
                console.warn(`[Watcher Zone DB Notice] 'zone_data' columns missing in Supabase 'watchers' table (${markErr.message}).`);
                await supabase.from("watchers").update({
                  updated_at: new Date().toISOString()
                }).eq("id", watcher.id).eq("status", "active");
              }

              console.log(`[ZONE_IDENTIFIED] Watcher ID: ${watcher.id} (${selectedPair}): Freshly marked zone [${discoveredZone.low} - ${discoveredZone.high}] (${discoveredZone.type} ${discoveredZone.direction}). Status: WAITING_FOR_TAP.`);
              const scanDurationMs = Date.now() - scanStart;
              await recordEvaluation(supabase, {
                user_id: userId,
                watcher_id: watcher.id,
                pair: selectedPair,
                timeframe: selectedTimeframe,
                strategy_mode: executionMode,
                decision_score: 0,
                matched_weight: 0,
                possible_weight: 0,
                recommendation: 'FAIL',
                mandatory_rules_passed: false,
                matched_rules: [],
                failed_rules: [`Newly marked zone [${discoveredZone.low} - ${discoveredZone.high}] waiting for price tap`],
                gemini_used: false,
                trade_sent: false,
                trade_reason: `ZONE_IDENTIFIED — Marked ${discoveredZone.type} zone [${discoveredZone.low} - ${discoveredZone.high}]. Waiting for price tap before AI confirmation.`,
                scan_duration_ms: scanDurationMs,
                decision_snapshot: null
              });

              await supabase
                .from("watchers")
                .update({
                  last_scan_at: new Date().toISOString(),
                  last_analyzed_closed_candle_time: latestClosedCandleTime,
                  updated_at: new Date().toISOString()
                })
                .eq("id", watcher.id)
                .eq("status", "active");

              watchersProcessedCount++;
              isWatcherSkipped = false;
              await logCronBranch('WAITING_FOR_TAP', 'ZONE_IDENTIFIED', {
                rejectionReason: `Marked ${discoveredZone.type} zone [${discoveredZone.low} - ${discoveredZone.high}]; waiting for price tap`,
                finalSignal: 'NO_TRADE',
                decisionScore: 0,
                status: 'success',
                logs: executionLogs
              });
              results.push({ userId, symbol, tradeStatus: 'WAITING_FOR_TAP', result: 'ZONE_IDENTIFIED — Zone marked, waiting for tap' });
              return;
            }
          } else {
            console.log(`[NO_DISTINCT_ZONE_FOUND] Watcher ID: ${watcher.id} (${selectedPair}): No distinct structural POI/Zone identified.`);
            logWatcherEvent('ZONE SEARCH', logCtx, 'No high-quality structural POI/Zone identified.');

            if (requiresZoneSetup) {
              console.log(`[NO_DISTINCT_ZONE_FOUND] Watcher ID: ${watcher.id} (${selectedPair}): Strategy requires a structural zone. No qualifying Supply or Demand zone was identified.`);
              
              const scanDurationMs = Date.now() - scanStart;
              await recordEvaluation(supabase, {
                user_id: userId,
                watcher_id: watcher.id,
                pair: selectedPair,
                timeframe: selectedTimeframe,
                strategy_mode: executionMode,
                decision_score: 0,
                matched_weight: 0,
                possible_weight: 0,
                recommendation: 'FAIL',
                mandatory_rules_passed: false,
                matched_rules: [],
                failed_rules: ['No qualifying Supply or Demand zone was identified.'],
                gemini_used: false,
                trade_sent: false,
                trade_reason: 'No distinct zone identified.',
                scan_duration_ms: scanDurationMs,
                decision_snapshot: null
              });

              watchersProcessedCount++;
              isWatcherSkipped = false;
              await logCronBranch('NO_DISTINCT_ZONE_FOUND', 'NO_DISTINCT_ZONE_FOUND', {
                rejectionReason: 'No distinct zone identified.',
                finalSignal: 'NO_TRADE',
                decisionScore: 0,
                status: 'success',
                logs: executionLogs
              });
              results.push({ userId, symbol, tradeStatus: 'NO_DISTINCT_ZONE_FOUND', result: 'No distinct zone identified.' });
              return;
            } else {
              console.log(`[ZONE SEARCH] Watcher ID: ${watcher.id} (${selectedPair}): No zone required by strategy. Proceeding to indicator evaluation.`);
            }
          }
        }

        // GUARD: If strategy REQUIRES a zone and no active zone exists or is currently WAITING_FOR_TAP,
        // bypass Stage 2 trade decision evaluation. 
        if (requiresZoneSetup && (!currentZone || currentZone.status === 'WAITING_FOR_TAP')) {
          console.log(`[ZONE RETEST GUARD] Watcher ID: ${watcher.id} (${selectedPair}): Zone status is ${currentZone?.status || 'NO_ZONE'}. Awaiting price retest of marked zone before decision evaluation.`);
          const scanDurationMs = Date.now() - scanStart;
          await recordEvaluation(supabase, {
            user_id: userId,
            watcher_id: watcher.id,
            pair: selectedPair,
            timeframe: selectedTimeframe,
            strategy_mode: executionMode,
            decision_score: 0,
            matched_weight: 0,
            possible_weight: 0,
            recommendation: 'FAIL',
            mandatory_rules_passed: false,
            matched_rules: [],
            failed_rules: [currentZone ? `Price has not retested marked ${currentZone.type} zone [${currentZone.low} - ${currentZone.high}]` : 'No active zone identified'],
            gemini_used: false,
            trade_sent: false,
            trade_reason: currentZone ? `WAITING_FOR_TAP — Waiting for price to enter marked ${currentZone.type} zone [${currentZone.low} - ${currentZone.high}].` : 'No distinct zone identified.',
            scan_duration_ms: scanDurationMs,
            decision_snapshot: null
          });

          await supabase
            .from("watchers")
            .update({
              last_scan_at: new Date().toISOString(),
              last_analyzed_closed_candle_time: latestClosedCandleTime,
              updated_at: new Date().toISOString()
            })
            .eq("id", watcher.id)
            .eq("status", "active");

          watchersProcessedCount++;
          isWatcherSkipped = false;
          await logCronBranch(currentZone ? 'WAITING_FOR_TAP' : 'NO_DISTINCT_ZONE_FOUND', currentZone ? 'WAITING_FOR_TAP' : 'NO_DISTINCT_ZONE_FOUND', {
            rejectionReason: currentZone ? `WAITING_FOR_TAP — Waiting for price to enter marked ${currentZone.type} zone [${currentZone.low} - ${currentZone.high}].` : 'No distinct zone identified.',
            finalSignal: 'NO_TRADE',
            decisionScore: 0,
            status: 'success',
            logs: executionLogs
          });
          results.push({ userId, symbol: selectedPair, tradeStatus: currentZone ? 'WAITING_FOR_TAP' : 'NO_DISTINCT_ZONE_FOUND', result: currentZone ? 'WAITING_FOR_TAP — Awaiting price retest of marked zone.' : 'No distinct zone identified.' });
          return;
        }

        // Stage 2
        const cleanSymUpper = (selectedPair || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
        const isIndexSym = ['NAS', 'NDX', 'US100', 'US30', 'DOW', 'SPX', 'US500', 'US2000', 'GER', 'DE30', 'DE40', 'UK100', 'HK50', 'JP225'].some(k => cleanSymUpper.includes(k));
        const isCryptoSym = ['BTC', 'ETH', 'SOL', 'XRP', 'LTC', 'ADA', 'DOGE', 'BNB', 'AVAX', 'DOT', 'LINK', 'MATIC', 'UNI', 'NEAR', 'TRX', 'ATOM', 'BCH', 'SHIB', 'TON', 'SUI'].some(k => cleanSymUpper.includes(k)) || cleanSymUpper.endsWith('USDT') || cleanSymUpper.endsWith('USDC');
        const latestScanPrice = Number(candleData?.[candleData.length - 1]?.close) || 0;
        const pipSize = isIndexSym ? 1.0 : (isCryptoSym ? (latestScanPrice >= 50 ? 0.01 : 0.0001) : (cleanSymUpper.includes('JPY') || cleanSymUpper.includes('XAU') || cleanSymUpper.includes('GOLD') || cleanSymUpper.includes('XAG') || cleanSymUpper.includes('SILVER')) ? 0.01 : 0.0001);

        // Run Weighted Decision Engine (Pass 1 to get matched rules)
        cronTimer.startStage("Decision Engine Evaluation", watcher.id);
        (marketStructure as any).watcherId = watcher.id;
        (marketStructure as any).pair = selectedPair;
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
          selectedPair,
          selectedTimeframe,
          initialResult.matched_rules,
          compiledStrategy.strategy_mode || 'HYBRID'
        );

        // Attach watcher metadata for diagnostic logging
        marketStructure.watcherId = watcher.id;
        marketStructure.pair = selectedPair;
        marketStructure.timeframe = selectedTimeframe;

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

        let decisionSnapshot: any = {
          ...buildDecisionSnapshot(decisionResult, histResult, compiledStrategy),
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
          zoneDetected: Boolean(currentZone)
        };

        // Stage 4
        addLog("Decision Engine Complete", "success");
        addLog(`Decision Score: ${decisionResult.decision_score?.toFixed(1) || '0.0'}%`);
        addLog(`Recommendation: ${decisionResult.recommendation}`);

        let analysis: any = {
          signal: 'NO_TRADE',
          confidence: 0,
          entryPrice: null,
          stopLoss: null,
          takeProfit: null,
          riskReward: null,
          reasoning: []
        };
        let parsedResult: any = null;
        let geminiRes: any = null;
        let geminiDirection = 'NO_TRADE';
        let geminiCalled = false;
        let geminiTextResult = "";
        let geminiStart = 0;
        let geminiDuration = 0;
        let requiresGemini = false;
        let usedFallback = false;
        let fallbackReason = '';

        const recommendation = decisionResult.recommendation; // PASS, LIKELY_PASS, AMBIGUOUS, FAIL
        // executionMode is computed above from trading_preferences

        // =====================================================================
        // DETERMINISTIC PRE-FILTERING GATE (STAGE 2)
        // =====================================================================
        // Only setups that satisfy mandatory rules, meet the quality score (>= 75%),
        // and possess a viable deterministic recommendation (PASS or LIKELY_PASS)
        // are allowed to invoke the Gemini AI Gate. All non-viable setups immediately
        // resolve locally as NO_TRADE without calling the Gemini API.
        // This preserves 100% of the Gemini free-tier RPM quota and cuts cron latency.
        const PRE_FILTER_MIN_SCORE = 75;
        const mandatoryPassed = decisionResult.mandatory_rules_passed !== false;
        const meetsQualityThreshold = (decisionResult.decision_score ?? 0) >= PRE_FILTER_MIN_SCORE;
        const isViableRecommendation = recommendation === 'PASS' || recommendation === 'LIKELY_PASS';

        // All modes (RULE_ONLY, HYBRID, AI_ONLY) must satisfy mandatory rules and 75% quality score
        const passesDeterministicGate = mandatoryPassed && meetsQualityThreshold && isViableRecommendation;

        if (!passesDeterministicGate) {
          const failedMandatory = decisionResult.failed_mandatory_rules || [];
          const isSupplyDemandFailure = failedMandatory.includes('Supply and Demand') || failedMandatory.includes('Order Block') || failedMandatory.includes('Unmitigated Zone');
          const isNoZone = !currentZone;

          if (isNoZone || isSupplyDemandFailure) {
            console.log(`[NO_DISTINCT_ZONE_FOUND] Watcher ID: ${watcher.id} (${selectedPair}): No distinct zone identified. Continuing market monitoring.`);
            console.log(`[INTERNAL PRE-FILTER DIAGNOSTIC] Watcher ID: ${watcher.id} | Score: ${decisionResult.decision_score?.toFixed(1) || '0.0'}% | Rec: ${recommendation} | Failed: ${decisionResult.failed_mandatory_rules?.join(', ') || 'None'}`);
            analysis.signal = 'NO_TRADE';
            analysis.confidence = 0;
            analysis.reasoning = ["No distinct zone identified."];
          } else {
            console.log(`
[DETERMINISTIC PRE-FILTER GATE: REJECTED (NO_TRADE)]
Watcher ID: ${watcher.id}
Pair: ${selectedPair}
Timeframe: ${selectedTimeframe}
Strategy Mode: ${compiledStrategy.strategy_mode || 'HYBRID'}
Decision Score: ${decisionResult.decision_score?.toFixed(1) || '0.0'}% (Threshold: >= ${PRE_FILTER_MIN_SCORE}%)
Recommendation: ${recommendation}
Mandatory Rules Passed: ${mandatoryPassed}
Failed Mandatory: ${decisionResult.failed_mandatory_rules?.join(', ') || 'None'}
Action: LOCAL_NO_TRADE (Gemini API Bypassed - Quota 100% Preserved)
`.trim());

            analysis.signal = 'NO_TRADE';
            analysis.confidence = 0;
            analysis.reasoning = [
              decisionResult.no_trade_reason ||
              decisionResult.explanation ||
              `Deterministic pre-filter rejected setup: Score ${decisionResult.decision_score}% is below ${PRE_FILTER_MIN_SCORE}% threshold or recommendation is ${recommendation}.`
            ];
          }

          geminiCallsSavedCount++;
          geminiCallsSavedByPreFilterCount++;
          watchersFilteredByDeterministicGateCount++;

          const scanDurationMs = Date.now() - scanStart;
          await recordEvaluation(supabase, {
            user_id: userId,
            watcher_id: watcher.id,
            pair: selectedPair,
            timeframe: selectedTimeframe,
            strategy_mode: executionMode,
            decision_score: decisionResult.decision_score,
            matched_weight: decisionResult.matched_weight,
            possible_weight: decisionResult.possible_weight,
            recommendation: recommendation,
            mandatory_rules_passed: decisionResult.mandatory_rules_passed,
            matched_rules: decisionResult.matched_rules,
            failed_rules: decisionResult.failed_rules,
            gemini_used: false,
            trade_sent: false,
            trade_reason: `Deterministic Pre-Filter Gate: Setup filtered out before Gemini (${decisionResult.explanation || 'Score below 75% threshold'})`,
            scan_duration_ms: scanDurationMs,
            decision_snapshot: decisionSnapshot
          });

          if (currentZone) {
            const rejectReason = decisionResult.no_trade_reason ||
              decisionResult.explanation ||
              `Deterministic pre-filter rejected trade qualification (Score: ${decisionResult.decision_score?.toFixed(1) || '0.0'}% < ${PRE_FILTER_MIN_SCORE}%)`;

            // Separate Zone Marking from Trade Qualification:
            // Preserve the structurally valid Supply/Demand zone on the chart with tradeQualified=false
            // so traders see valid structure even when the < 75% trade-quality threshold or strategy rules block execution.
            const preservedZone = attachZoneDiscoveryContext(currentZone, zoneDiscovery, {
              qualified: false,
              qualityScore: Math.round(decisionResult.decision_score ?? 0),
              blockReason: rejectReason
            });
            currentZone = preservedZone;
            await persistZoneSafely(preservedZone, rejectReason);
            console.log(`[ZONE MARKED / TRADE NOT QUALIFIED] Watcher ID: ${watcher.id} (${selectedPair}): Valid zone [${preservedZone.low} - ${preservedZone.high}] (${preservedZone.type}) preserved on chart; trade blocked (${rejectReason}).`);

            await supabase
              .from("watchers")
              .update({
                zone_data: preservedZone,
                zone_status: preservedZone.status || 'WAITING_FOR_TAP',
                last_scan_at: new Date().toISOString(),
                last_analyzed_closed_candle_time: latestClosedCandleTime,
                updated_at: new Date().toISOString()
              })
              .eq("id", watcher.id)
              .eq("status", "active");
          } else {
            await supabase
              .from("watchers")
              .update({ 
                 last_scan_at: new Date().toISOString(),
                 last_analyzed_closed_candle_time: latestClosedCandleTime,
                 updated_at: new Date().toISOString()
              })
              .eq("id", watcher.id)
              .eq("status", "active");
          }

          watchersProcessedCount++;
          isWatcherSkipped = false;
          await logCronBranch('DETERMINISTIC_PREFILTER', 'NO_TRADE', {
            rejectionReason: (analysis.reasoning && analysis.reasoning[0]) || decisionResult.explanation || 'Deterministic pre-filter rejected setup',
            finalSignal: 'NO_TRADE',
            decisionScore: decisionResult.decision_score,
            status: 'warning',
            logs: executionLogs
          });
          results.push({ userId, symbol, tradeStatus: 'WAITING', result: 'Pre-filtered NO_TRADE' });
          return;
        }

        console.log(`
[DETERMINISTIC PRE-FILTER GATE: PASSED]
Watcher ID: ${watcher.id}
Pair: ${selectedPair}
Timeframe: ${selectedTimeframe}
Strategy Mode: ${compiledStrategy.strategy_mode || 'HYBRID'}
Decision Score: ${decisionResult.decision_score?.toFixed(1) || '0.0'}%
Recommendation: ${recommendation}
Action: PROCEED_TO_EXECUTION_GATE
`.trim());

        // Only query Gemini when the local rule-based engine detects a valid setup AT a tapped key zone.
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
        if (hasTappedKeyZone && currentZone) {
          const zonePreCheck = assessExecutionWindow({
            direction: currentZone.direction,
            currentPrice: activeCurrentPrice,
            zone: currentZone,
            timeframe: selectedTimeframe,
            symbol: selectedPair,
            atr: marketStructure?.volatilityInformation?.atr,
            candleTimestamp: latestCandle?.timestamp,
            cacheAgeMs: tsResult.cacheAgeMs
          });
          if (!zonePreCheck.canExecute) {
            localZoneSetupRejected = true;
            localZoneRejectReason = zonePreCheck.reason || 'Entry window closed or feed delayed.';
            if (zonePreCheck.shouldExpireZone && currentZone.status === 'CONFIRMED') {
              console.log(`[LATE ENTRY EXPIRED] Watcher ID: ${watcher.id} (${selectedPair}): ${localZoneRejectReason}`);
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
            apiKey: apiKeyRecord?.api_key || process.env.GEMINI_API_KEY,
            structuralEvidence: {
              trend: marketStructure.trend,
              bosCount: marketStructure.BOS?.length || 0,
              chochCount: marketStructure.CHOCH?.length || 0,
              wickSweepCount: marketStructure.wickSweeps?.length || 0
            }
          });
          currentZone = applyGeminiValidationNonDestructively(currentZone, zoneValidation);
        }

        // For setups passing deterministic pre-filter at a valid tapped key zone:
        // RULE_ONLY executes local rule engine without Gemini.
        // HYBRID / AI_ONLY query Gemini using the user-provided API key (subject to strict 10/day limit).
        requiresGemini = (executionMode !== 'RULE_ONLY') && hasTappedKeyZone && passesDeterministicGate && !localZoneSetupRejected;

        if (!requiresGemini) {
          const skipReason = !hasTappedKeyZone
            ? 'No tapped key zone'
            : localZoneSetupRejected
              ? localZoneRejectReason
              : 'Execution mode is RULE_ONLY';
          console.log(`[Gemini Routing] Watcher: ${watcher.id} | Mode: ${executionMode} | KeyZoneTapped: ${hasTappedKeyZone} | Gemini Required: NO | Reason: ${skipReason}`);
          if (userProfile?.gemini_status && userProfile.gemini_status !== 'READY') {
            console.log(`[Gemini Isolation] RULE_ONLY / non-zone watcher bypassed user Gemini status gate`);
          }
        } else {
          console.log(`[Gemini Routing] Watcher: ${watcher.id} | Mode: ${executionMode} | KeyZoneTapped: YES | Gemini Required: YES | Gemini Check: REQUIRED`);
        }

        console.log(`
[Decision Routing]
Strategy Mode: ${compiledStrategy.strategy_mode || 'HYBRID'}
Execution Mode: ${executionMode}
Rule Score: ${decisionResult.decision_score}
Rule Recommendation: ${recommendation}
Requires Gemini: ${requiresGemini ? 'YES' : 'NO'}
Reason: ${decisionResult.explanation || (requiresGemini ? 'Passed deterministic pre-filter gate with high score; proceeding to Gemini AI validation' : 'Rule evaluation sufficient')}
`.trim());

          if (requiresGemini) {
            cronTimer.startStage("Gemini AI Execution", watcher.id);

            // User Gemini Status Gate Check (evaluated only when Gemini is required)
            const geminiStatus = userProfile?.gemini_status || 'READY';
            if (geminiStatus !== 'READY') {
              let allowProbationaryRetry = false;
              if (geminiStatus === 'QUOTA_EXHAUSTED' || geminiStatus === 'TEMP_ERROR' || geminiStatus === 'NEEDS_ATTENTION') {
                const lastChecked = userProfile?.gemini_last_checked ? new Date(userProfile.gemini_last_checked).getTime() : 0;
                const updated = userProfile?.updated_at ? new Date(userProfile.updated_at).getTime() : 0;
                const lastErrorTime = Math.max(lastChecked, updated);
                const elapsedMs = Date.now() - lastErrorTime;
                // Allow a probationary retry if more than 30 minutes have passed since last error check
                if (elapsedMs > 30 * 60 * 1000) {
                  allowProbationaryRetry = true;
                  console.log(`[GEMINI PROBATIONARY RETRY] User ${userProfile?.email || userId} status is '${geminiStatus}', but ${Math.round(elapsedMs / 60000)}m have elapsed. Re-testing Gemini availability...`);
                }
              }

              if (!allowProbationaryRetry) {
                usedFallback = true;
                fallbackReason = geminiStatus === 'QUOTA_EXHAUSTED' ? 'QUOTA_EXHAUSTED' : (geminiStatus === 'TEMP_ERROR' ? 'TEMPORARY_ERROR' : 'UNAVAILABLE');
                console.log(`[GEMINI FALLBACK] Reason: ${fallbackReason} | Source: RULE_ONLY`);
                console.log(`[Gemini Isolation] Watcher ${watcher.id} using RULE_ONLY fallback due to user Gemini status (${geminiStatus})`);
              }
            }

            // 0. Check Per-User Quota Circuit Breaker (fallback if user key already failed with 429 in current cron)
            if (!usedFallback && quotaExhaustedUsers.has(userId)) {
              console.log(`[GEMINI QUOTA]
User: ${userProfile?.email || userId}
Watcher: ${watcher.id} (${selectedPair} ${selectedTimeframe})
Status: QUOTA_EXHAUSTED
Action: USER_QUOTA_CIRCUIT_OPEN`);

              usedFallback = true;
              fallbackReason = 'QUOTA_EXHAUSTED';
              console.log(`[GEMINI FALLBACK] Reason: QUOTA_EXHAUSTED | Source: RULE_ONLY`);
              geminiQuotaErrorsCount++;
              geminiCallsQuotaExhaustedCount++;
              skippedDueToQuotaCount++;
              watchersSkippedByGemini429Count++;
            }

            // 1. Per-User AI Cooldown (30s minimum between AI calls per user)
            if (!usedFallback) {
              const lastAiTime = userLastGeminiExecutionMap.get(userId) || 0;
              const timeSinceLastAi = Date.now() - lastAiTime;
              if (timeSinceLastAi < 30000) {
                const remainingSec = Math.ceil((30000 - timeSinceLastAi) / 1000);
                console.log(`[USER AI COOLDOWN] User ${userId} executed AI call ${Math.round(timeSinceLastAi/1000)}s ago (<30s threshold). Falling back to RULE_ONLY (Remaining: ${remainingSec}s).`);
                watchersSkippedByUserCooldownCount++;
                usedFallback = true;
                fallbackReason = 'AI_COOLDOWN';
                console.log(`[GEMINI FALLBACK] Reason: AI_COOLDOWN | Source: RULE_ONLY`);
              }
            }

            // 2. In-Cron Job Deduplication Cache Check
            const jobKey = `${userId}:${selectedPair}:${selectedTimeframe}:${compiledStrategy.strategy_mode || 'HYBRID'}:${latestClosedCandleTime}`;
            let cachedJob = cronAnalysisCache.get(jobKey);

            if (cachedJob) {
              console.log(`[GEMINI DEDUPLICATED] Job: ${jobKey} | Action: REUSE_CACHED_ANALYSIS`);
              geminiCallsDeduplicatedCount++;
              geminiCallsSavedCount++;
              geminiSucceeded = true;
              geminiCalled = false;
              geminiRes = cachedJob.geminiRes;
              geminiTextResult = cachedJob.geminiTextResult;
              parsedResult = cachedJob.parsedResult;
              if (cachedJob.analysis) {
                analysis = JSON.parse(JSON.stringify(cachedJob.analysis));
              }
            } else {
              // 3. Per-User Concurrency Guard
              const activeUserPromise = activeUserGeminiPromises.get(userId);
              if (activeUserPromise) {
                console.log(`[PER-USER CONCURRENCY GUARD] User ${userId} has active Gemini call in-flight. Waiting...`);
                await activeUserPromise;
              }

              userLastGeminiExecutionMap.set(userId, Date.now());

              let resolveMutex: () => void;
              const userMutexPromise = new Promise<void>((res) => { resolveMutex = res; });
              activeUserGeminiPromises.set(userId, userMutexPromise);

              try {
                addLog("Gemini Required", "success");
                addLog("Calling Gemini", "success");
                geminiInvoked = true;
                console.log("Gemini Invoked");
                geminiCalled = true;
                geminiStart = Date.now();

                const keyRes = await resolveUserGeminiKey(supabase, userId, watcher.id, logCtx);

                if (!keyRes.keyPresent || !keyRes.apiKey) {
                  logWatcherError('Gemini ERROR', logCtx, 'Missing Gemini API key', {
                    'Gemini Status': 'NOT_CONNECTED',
                    'Action': 'Fallback to RULE_ONLY'
                  });

                  await supabase.from("profiles").update({
                    gemini_status: 'NOT_CONNECTED',
                    gemini_last_error: 'Missing Gemini API key',
                    gemini_last_checked: new Date().toISOString(),
                    updated_at: new Date().toISOString()
                  }).eq("id", userId);

                  usedFallback = true;
                  fallbackReason = 'MISSING_KEY';
                  console.log(`[GEMINI FALLBACK] Reason: MISSING_KEY | Source: RULE_ONLY`);
                } else {
                  const geminiKey = keyRes.apiKey;
                  const elapsedBeforeGemini = Date.now() - startTime;
                  const remainingBeforeGemini = PROCESSING_DEADLINE_MS - elapsedBeforeGemini;

                  if (geminiTemporarilyUnavailable) {
                    console.warn(`[GEMINI CIRCUIT BREAKER] Skipping Gemini for Watcher ID: ${watcher.id} (${selectedPair}). Circuit breaker active (2x 503 errors encountered in this cron execution).`);
                    tempErrorCount++;
                    geminiCalls503Count++;
                    watchersSkippedByGemini503Count++;
                    usedFallback = true;
                    fallbackReason = 'TEMPORARY_ERROR';
                    console.log(`[GEMINI FALLBACK] Reason: TEMPORARY_ERROR | Source: RULE_ONLY`);
                  } else if (remainingBeforeGemini < 9500 || !hasProcessingTimeRemaining()) {
                  console.log(`[CRON DEADLINE]
User: ${logCtx.userEmail || userId}
Watcher: ${watcher.id}
Pair: ${selectedPair}
TF: ${selectedTimeframe}
Status: SKIPPED
Direction: NO_TRADE
Reason: Insufficient remaining execution budget (${remainingBeforeGemini}ms remaining < 9500ms required)`);
                  cronTimer.markEarlyExit();
                  watchersSkippedByDeadlineCount++;
                  watchersSkippedCount++;
                  const scanDurationMs = Date.now() - scanStart;
                  await recordEvaluation(supabase, {
                    user_id: userId,
                    watcher_id: watcher.id,
                    pair: selectedPair,
                    timeframe: selectedTimeframe,
                    strategy_mode: executionMode,
                    decision_score: decisionResult.decision_score,
                    matched_weight: decisionResult.matched_weight,
                    possible_weight: decisionResult.possible_weight,
                    recommendation: decisionResult.recommendation,
                    mandatory_rules_passed: decisionResult.mandatory_rules_passed,
                    matched_rules: decisionResult.matched_rules,
                    failed_rules: decisionResult.failed_rules,
                    gemini_used: false,
                    gemini_result: "Skipped due to cron safety deadline",
                    trade_sent: false,
                    trade_reason: `Cron execution safety deadline reached (${remainingBeforeGemini}ms remaining / 25,000ms limit)`,
                    scan_duration_ms: scanDurationMs,
                    gemini_duration_ms: null,
                    decision_snapshot: decisionSnapshot
                  });

                  skipped.push({ userId, reason: "Cron safety deadline reached" });
                  return;
                } else {
                  const dailyBudget = await checkAndIncrementGeminiBudget(supabase, userId, logCtx.userEmail);
                  if (!dailyBudget.allowed) {
                    console.log(`[GEMINI DAILY LIMIT REACHED] User ${logCtx.userEmail || userId} reached strict daily cap (${dailyBudget.currentCount}/${dailyBudget.maxLimit} calls/day). Falling back to RULE_ONLY.`);
                    geminiCallsSavedCount++;
                    geminiCalled = false;
                    geminiInvoked = false;
                    usedFallback = true;
                    fallbackReason = 'QUOTA_EXHAUSTED';
                    console.log(`[GEMINI FALLBACK] Reason: DAILY_LIMIT_REACHED | Source: RULE_ONLY`);
                  } else {

                logWatcherEvent('Gemini Analysis', logCtx, {
                  'Model': GEMINI_MARKET_WATCHER_MODEL,
                  'Decision Score': decisionResult.decision_score,
                  'Recommendation': recommendation,
                  'Gemini Required': requiresGemini ? 'YES' : 'NO',
                  'Daily Quota': `${dailyBudget.currentCount}/${dailyBudget.maxLimit}`,
                  'Key Fingerprint': keyRes.keyFingerprint,
                  'Key Source': keyRes.keySource
                });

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
You are an expert AI trading analyst.

Strategy Summary:
- Style: ${compiledStrategy.strategy_mode || 'HYBRID'}
- Symbol: ${selectedPair}
- Timeframe: ${selectedTimeframe}
- Confirmation Mode: ${compiledStrategy.compiled_rules?.tap_and_rejection ? 'Default Confirmation (Tap & Rejection of Marked Zone)' : 'Explicit Strategy Rules'}

Current Price: ${currentPrice}

Marked Zone / Point of Interest (POI):
${currentZone ? `- Zone: ${currentZone.type} (${currentZone.direction}) [${currentZone.low?.toFixed(5) || '0.00000'} - ${currentZone.high?.toFixed(5) || '0.00000'}]
- Invalidation Level: ${currentZone.invalidationLevel?.toFixed(5) || '0.00000'}
- Status: ${currentZone.status} (Tapped: YES, Rejection Confirmed: ${lastZoneEval?.isRejected || currentZone.status === 'CONFIRMED' ? 'YES' : 'IN_PROGRESS'})` : '- None'}

Detailed Numeric Market Structure & Key Levels:
- Trend: ${marketStructure.trend}
- Support Zones (Min-Max): ${marketStructure.supportZones?.map(s => `[${s.priceMin?.toFixed(5) || '0.00000'} - ${s.priceMax?.toFixed(5) || '0.00000'}]`).join(', ') || 'None'}
- Resistance Zones (Min-Max): ${marketStructure.resistanceZones?.map(r => `[${r.priceMin?.toFixed(5) || '0.00000'} - ${r.priceMax?.toFixed(5) || '0.00000'}]`).join(', ') || 'None'}
- Swing Highs: ${marketStructure.swingHighs?.slice(-3).map(s => s.price?.toFixed(5) || '0.00000').join(', ') || 'None'}
- Swing Lows: ${marketStructure.swingLows?.slice(-3).map(s => s.price?.toFixed(5) || '0.00000').join(', ') || 'None'}
- Fair Value Gaps: ${marketStructure.fairValueGaps?.slice(-3).map(f => `${f.type} (${f.bottom?.toFixed(5) || '0.00000'} - ${f.top?.toFixed(5) || '0.00000'})`).join(', ') || 'None'}
- Volume Confirmation: ${marketStructure.volumeInformation?.volumeSpike ? 'Confirmed' : 'None'}
- ATR: ${marketStructure.volatilityInformation?.atr?.toFixed(5) || '0.00000'}

Mandatory Requirements (MUST be satisfied):
${mandatoryRulesList}

AI Instructions:
1. Evaluate ONLY the supplied market evidence and marked POI zone.
2. MANDATORY CHECK: You CANNOT approve a setup if any mandatory requirement listed above is 'NOT SATISFIED'.
3. If Confirmation Mode is Default Confirmation (Tap & Rejection of Marked Zone), price has tapped the marked POI zone and held above/below invalidation. Provide a ${currentZone?.direction || 'directional'} trade approval in accordance with the zone.
4. TIMEFRAME & STOP LOSS SCALING:
- This is a ${selectedTimeframe} trade. Keep Stop Loss tight and proportionate (typically 5-15 pips).
- If current price (${currentPrice}) has already moved significantly away from the marked POI zone in the target direction (late entry), evaluate as NO_TRADE.
5. If BUY or SELL, provide the exact Entry Price, Stop Loss, and Take Profit based on actual NUMERIC market structure.
6. For BUY: Stop Loss MUST be placed BELOW entry, at or below marked zone invalidation level (${currentZone?.direction === 'BUY' ? (currentZone.invalidationLevel?.toFixed(5) || '0.00000') : 'support structure'}).
7. For SELL: Stop Loss MUST be placed ABOVE entry, at or above marked zone invalidation level (${currentZone?.direction === 'SELL' ? (currentZone.invalidationLevel?.toFixed(5) || '0.00000') : 'resistance structure'}).
8. Identify stopLossBasis (SUPPORT_ZONE, RESISTANCE_ZONE, SWING_LOW, SWING_HIGH, DEMAND_ZONE, SUPPLY_ZONE, ORDER_BLOCK, STRUCTURAL_CANDLE, ATR_FALLBACK).
9. Only return NO_TRADE when the supplied evidence clearly argues against taking a trade.

Output ONLY valid JSON.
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
                    apiDeadlineMs: 10000,
                    timeoutMs: 8000,
                    maxRetriesFor503: 1,
                    backoffMsFor503: 500,
                    remainingGlobalBudgetMs: remainingBeforeGemini
                  },
                  {
                    userId: userId,
                    userEmail: logCtx.userEmail,
                    watcherId: watcher.id,
                    pair: selectedPair,
                    timeframe: selectedTimeframe,
                    keySource: keyRes.keySource
                  }
                );

                geminiCallsExecutedCount += geminiRes.attemptsExecuted;
                if (geminiRes.retried) {
                  geminiCallsRetriedCount++;
                }
                geminiDuration = geminiRes.durationMs;

                if (!geminiRes.success || !geminiRes.text) {
                  const cleanErrMsg = geminiRes.cleanErrorMessage || "Gemini execution failed";
                  let curReason = 'UNAVAILABLE';
                  if (geminiRes.errorType === 'TIMEOUT') {
                    geminiTimeoutsCount++;
                    geminiCallsTimedOutCount++;
                    watchersSkippedByGeminiTimeoutCount++;
                    curReason = 'TIMEOUT';
                  } else if (geminiRes.errorType === 'CANCELLED' || geminiRes.diagnosticStatus === 'CANCELLED') {
                    tempErrorCount++;
                    curReason = 'CANCELLED';
                  } else if (geminiRes.errorType === 'QUOTA_EXHAUSTED') {
                    quotaExhaustedUsers.add(userId);
                    geminiQuotaErrorsCount++;
                    geminiCallsQuotaExhaustedCount++;
                    skippedDueToQuotaCount++;
                    watchersSkippedByGemini429Count++;
                    curReason = 'QUOTA_EXHAUSTED';
                  } else if (geminiRes.errorType === 'TEMPORARY_ERROR') {
                    tempErrorCount++;
                    if (geminiRes.diagnosticStatus === 'TEMPORARY_504') {
                      gemini504Count++;
                    } else {
                      gemini503Count++;
                      geminiCalls503Count++;
                      gemini503CountInCron++;
                    }
                    geminiCallsTemporarilyFailedCount++;
                    watchersSkippedByGemini503Count++;
                    if (gemini503CountInCron >= 2) {
                      geminiTemporarilyUnavailable = true;
                      console.warn('[GEMINI CIRCUIT BREAKER ACTIVATED] 2x 503 errors encountered in current cron invocation. Disabling Gemini for subsequent watchers.');
                    }
                    curReason = 'TEMPORARY_ERROR';
                  } else if (geminiRes.errorType === 'INVALID_CREDENTIALS') {
                    invalidKeyCount++;
                    curReason = 'INVALID_KEY';
                  } else if (geminiRes.errorType === 'PERMISSION_ERROR') {
                    permissionErrorCount++;
                    curReason = 'INVALID_KEY';
                  } else if (geminiRes.errorType === 'INVALID_REQUEST') {
                    invalidRequestCount++;
                    curReason = 'UNAVAILABLE';
                  }

                  const profileStatus = geminiRes.errorType === 'QUOTA_EXHAUSTED' ? 'QUOTA_EXHAUSTED' :
                                        (geminiRes.errorType === 'INVALID_CREDENTIALS' || geminiRes.errorType === 'PERMISSION_ERROR') ? 'INVALID_KEY' : 'TEMP_ERROR';

                  logWatcherError('Gemini ERROR', logCtx, cleanErrMsg, {
                    'Diagnostic Status': geminiRes.diagnosticStatus || geminiRes.errorType || 'API_ERROR',
                    'Clean Error': cleanErrMsg
                  });

                  await supabase.from("profiles").update({
                    gemini_status: profileStatus,
                    gemini_last_error: cleanErrMsg,
                    gemini_last_checked: new Date().toISOString(),
                    updated_at: new Date().toISOString()
                  }).eq("id", userId);

                  await supabase.from("watchers").update({
                    gemini_status: profileStatus,
                    last_gemini_error: cleanErrMsg,
                    updated_at: new Date().toISOString()
                  }).eq("id", watcher.id).eq("status", "active");
                  watcher.gemini_status = profileStatus;
                  watcher.last_gemini_error = cleanErrMsg;

                  usedFallback = true;
                  fallbackReason = curReason;
                  console.log(`[GEMINI FALLBACK] Reason: ${fallbackReason} | Source: RULE_ONLY`);
                } else {

                successfulGeminiExecutionsCount++;
                geminiTextResult = geminiRes.text;

                if (watcher.gemini_status !== 'READY') {
                  if (watcher.gemini_status === 'QUOTA_EXHAUSTED' && !watcher.resume_notification_sent && telegramChatId) {
                    const resumeMsg = `⚠️ Gaks AI Notice\n\nYour Gemini API key quota has reset.\nMarket monitoring has resumed.`;
                    await sendTelegramMessage(telegramChatId, resumeMsg);
                    telegramMessagesSentCount++;
                  }
                  await supabase.from("watchers").update({
                    gemini_status: 'READY',
                    next_gemini_retry_at: null,
                    last_gemini_error: null,
                    quota_notification_sent: false,
                    resume_notification_sent: false,
                    updated_at: new Date().toISOString()
                  }).eq("id", watcher.id).eq("status", "active");
                  watcher.gemini_status = 'READY';
                  watcher.quota_notification_sent = false;
                  watcher.resume_notification_sent = false;
                }

                try {
                  parsedResult = JSON.parse(geminiTextResult);
                  if (!parsedResult || typeof parsedResult !== 'object' || typeof parsedResult.satisfies !== 'boolean') {
                    throw new Error('Invalid or missing trade direction or satisfies field');
                  }
                } catch (parseErr: any) {
                  const errMsg = `Malformed AI JSON output: ${parseErr.message}`;
                  console.error(`[GEMINI PARSE ERROR] User: ${logCtx.userEmail} | Watcher: ${watcher.id} | ${errMsg}`);

                  usedFallback = true;
                  fallbackReason = 'INVALID_RESPONSE';
                  console.log(`[GEMINI FALLBACK] Reason: INVALID_RESPONSE | Source: RULE_ONLY`);
                }

                addLog("Gemini Returned", "success");
                addLog("Parsed Gemini Output", "success");

                geminiSucceeded = true;
                geminiDecision = parsedResult.direction as 'BUY' | 'SELL' | 'NO_TRADE';

                if (parsedResult.satisfies && parsedResult.direction && parsedResult.direction !== 'NO_TRADE') {
                  geminiDirection = parsedResult.direction;
                  const entry = Number(parsedResult.entryPrice) || candleData[candleData.length - 1].close;

                  // If trade is associated with a marked zone, validate departure proximity and SL scaling
                  let proximityValidation: any = null;
                  if (currentZone && geminiDirection === currentZone.direction) {
                    const windowCheck = assessExecutionWindow({
                      direction: geminiDirection as 'BUY' | 'SELL',
                      currentPrice: entry,
                      zone: currentZone,
                      timeframe: selectedTimeframe,
                      symbol: selectedPair,
                      atr: marketStructure?.volatilityInformation?.atr,
                      candleTimestamp: latestCandle?.timestamp,
                      cacheAgeMs: tsResult.cacheAgeMs
                    });
                    proximityValidation = windowCheck.proximity || null;
                    if (!windowCheck.canExecute || !windowCheck.proximity) {
                      const rejectReason = windowCheck.reason || 'Entry window closed or feed delayed.';
                      if (windowCheck.status === 'STALE_FEED') {
                        console.log(`[GEMINI STALE FEED REJECTED] Watcher ID: ${watcher.id} (${selectedPair}): ${rejectReason}`);
                      } else if (windowCheck.status === 'EXPIRED_LATE_ENTRY') {
                        console.log(`[GEMINI LATE ENTRY REJECTED] Watcher ID: ${watcher.id} (${selectedPair}): ${rejectReason}`);
                        if (currentZone.status === 'CONFIRMED') {
                          await closeZoneExecutionWindow(currentZone, rejectReason);
                        }
                      } else {
                        console.log(`[GEMINI STOP LOSS TOO WIDE] Watcher ID: ${watcher.id} (${selectedPair}): ${rejectReason}`);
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
                    // Resolve structural stop loss using market structure
                    const candidateSl = proximityValidation?.stopLoss || parsedResult.stopLoss;
                    const candidateBasis = proximityValidation?.stopLossBasis || parsedResult.stopLossBasis;
                    const slResult = validateAndResolveStopLoss(
                      geminiDirection as 'BUY' | 'SELL',
                      entry,
                      candidateSl,
                      candidateBasis,
                      marketStructure
                    );

                    if (slResult.isSlTooWide) {
                      const slDistPips = Math.abs(entry - slResult.stopLoss) / pipSize;
                      console.log(`[GEMINI STOP LOSS TOO WIDE] Watcher ID: ${watcher.id} (${selectedPair}): Structural SL (${slDistPips.toFixed(1)} pips) exceeds limit for ${selectedTimeframe}. Setup rejected.`);
                      analysis = {
                        signal: 'NO_TRADE',
                        confidence: 0,
                        reasoning: [`Structural stop loss distance (${slDistPips.toFixed(1)} pips) exceeds maximum allowable limit for ${selectedTimeframe}.`]
                      };
                    } else {
                      let finalTP = Number(parsedResult.takeProfit);
                      const riskDist = Math.abs(entry - slResult.stopLoss);
                      const rrRatio = parseRiskRewardRatio(riskRewardStr);
                      const isTpValid = !isNaN(finalTP) && finalTP > 0 &&
                        (geminiDirection === 'BUY' ? finalTP > entry : finalTP < entry) &&
                        Math.abs(finalTP - entry) <= (riskDist * rrRatio * 1.35);

                      if (!isTpValid) {
                        finalTP = geminiDirection === 'BUY' ? entry + (riskDist * rrRatio) : entry - (riskDist * rrRatio);
                      }

                      const geminiConfRecord = normalizeConfidence(parsedResult.confidenceScore, 'gemini', 'Gemini AI Model');
                      const finalConfRecord = normalizeConfidence(geminiConfRecord.normalized, 'final_trade', 'Executable Signal');

                      logWatcherEvent('Gemini Decision', logCtx, {
                        'Status': 'APPROVED',
                        'Direction': geminiDirection,
                        'Confidence': `${geminiConfRecord.normalized}%`,
                        'Fallback': 'NO_TRADE'
                      });

                      analysis = {
                        signal: geminiDirection,
                        confidence: finalConfRecord.normalized,
                        entryPrice: entry,
                        stopLoss: slResult.stopLoss,
                        takeProfit: finalTP,
                        tp1: parsedResult.tp1 || finalTP,
                        tp2: parsedResult.tp2 || null,
                        tp3: parsedResult.tp3 || null,
                        stopLossBasis: slResult.stopLossBasis,
                        structuralLevel: slResult.structuralLevel,
                        riskReward: riskRewardStr,
                        reasoning: [parsedResult.reasoning || "Satisfies strategy rules and Gemini validation."]
                      };
                    }
                  } else {
                    geminiDirection = 'NO_TRADE';
                    logWatcherEvent('Gemini Decision', logCtx, {
                      'Status': 'REJECTED',
                      'Direction': 'NO_TRADE',
                      'Confidence': '0%',
                      'Fallback': 'NO_TRADE'
                    });

                    analysis = {
                      signal: 'NO_TRADE',
                      confidence: 0,
                      reasoning: [parsedResult?.reasoning || "Setup rejected due to late entry or invalid structure."]
                    };
                  }
                } else {
                  console.log(`[GEMINI NO_TRADE]\nUser: ${logCtx.userEmail || 'unknown'}\nWatcher: ${watcher.id}\nAction: SKIP_SIGNAL`);

                  logWatcherEvent('Gemini Decision', logCtx, {
                    'Status': 'REJECTED',
                    'Direction': 'NO_TRADE',
                    'Confidence': '0%',
                    'Fallback': 'NO_TRADE'
                  });

                  analysis = {
                    signal: 'NO_TRADE',
                    confidence: 0,
                    reasoning: [parsedResult?.reasoning || "Gemini evaluated setup as NO_TRADE or unsatisfied."]
                  };
                }

                cronAnalysisCache.set(jobKey, {
                  geminiRes,
                  geminiTextResult,
                  parsedResult,
                  analysis: JSON.parse(JSON.stringify(analysis))
                });
                  }
              }
            }
          }
          } catch (gemErr: any) {
            const { profileStatus, diagnosticStatus, cleanErrorMessage } = classifyAndRedactGeminiError(gemErr);
            if (diagnosticStatus.startsWith('QUOTA_') || profileStatus === 'QUOTA_EXHAUSTED') {
              quotaExhaustedUsers.add(userId);
            }

            logWatcherError('Gemini ERROR', logCtx, gemErr, {
              'Diagnostic Status': diagnosticStatus,
              'Clean Error': cleanErrorMessage
            });

            await supabase.from("profiles").update({
              gemini_status: profileStatus,
              gemini_last_error: cleanErrorMessage,
              gemini_last_checked: new Date().toISOString(),
              updated_at: new Date().toISOString()
            }).eq("id", userId);

            await supabase.from("watchers").update({
              gemini_status: profileStatus,
              last_gemini_error: cleanErrorMessage,
              updated_at: new Date().toISOString()
            }).eq("id", watcher.id).eq("status", "active");
            watcher.gemini_status = profileStatus;
            watcher.last_gemini_error = cleanErrorMessage;

            usedFallback = true;
            fallbackReason = profileStatus === 'QUOTA_EXHAUSTED' ? 'QUOTA_EXHAUSTED' :
                             (profileStatus === 'INVALID_KEY' || diagnosticStatus === 'PERMISSION_ERROR' || diagnosticStatus === 'INVALID_KEY') ? 'INVALID_KEY' :
                             (diagnosticStatus.includes('TIMEOUT') ? 'TIMEOUT' : 'TEMPORARY_ERROR');
            console.log(`[GEMINI FALLBACK] Reason: ${fallbackReason} | Source: RULE_ONLY`);
          } finally {
            resolveMutex!();
            if (activeUserGeminiPromises.get(userId) === userMutexPromise) {
              activeUserGeminiPromises.delete(userId);
            }
          }
        }

        if (usedFallback) {
          console.log(`[Gemini Fallback Execution] Running deterministic rule-only fallback engine due to Gemini ${fallbackReason}.`);
          const mappedParsedStrategy: ParsedStrategy = {
            indicators: [],
            emaValues: compiledStrategy.compiled_rules.ema?.periods || [],
            rsiThresholds: {
              overbought: compiledStrategy.compiled_rules.rsi?.overbought,
              oversold: compiledStrategy.compiled_rules.rsi?.oversold
            },
            bos: compiledStrategy.compiled_rules.bos,
            choch: compiledStrategy.compiled_rules.choch,
            liquiditySweep: compiledStrategy.compiled_rules.liquidity_sweep,
            fairValueGap: compiledStrategy.compiled_rules.fair_value_gap,
            session: compiledStrategy.compiled_rules.session?.[0],
            timeframe: compiledStrategy.compiled_rules.timeframes?.[0],
            minimumRiskReward: compiledStrategy.compiled_rules.risk_reward?.min_ratio
          };
          const activeZoneDir = currentZone?.direction;
          let localAnalysis = analyzeMarket(closedCandles, mappedParsedStrategy, activeZoneDir);
          const isFallbackZoneRejected = Boolean(
            currentZone && (currentZone.status === 'CONFIRMED' || lastZoneEval?.isRejected || (lastZoneEval as any)?.isConfirmed)
          );
          if (currentZone && isFallbackZoneRejected) {
            const signalDir = currentZone.direction;
            const windowCheck = assessExecutionWindow({
              direction: signalDir,
              currentPrice: activeCurrentPrice,
              zone: currentZone,
              timeframe: selectedTimeframe,
              symbol: selectedPair,
              atr: marketStructure?.volatilityInformation?.atr,
              candleTimestamp: latestCandle?.timestamp,
              cacheAgeMs: tsResult.cacheAgeMs
            });

            if (!windowCheck.canExecute || !windowCheck.proximity) {
              const rejectReason = windowCheck.reason || 'Entry window closed or feed delayed.';
              console.log(`[RULE_ONLY ZONE SL REJECT] Watcher ID: ${watcher.id} (${selectedPair}): ${rejectReason}`);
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
              const entry = proximityValidation.entryPrice;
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
                tp1: tp,
                stopLossBasis: proximityValidation.stopLossBasis,
                structuralLevel: proximityValidation.structuralLevel,
                riskReward: riskRewardStr,
                reasoning: [`[Break & Retest Confirmation] Price tapped marked ${currentZone.type} [${currentZone.low} - ${currentZone.high}] and confirmed retest in ${signalDir} direction while holding tight structural Stop Loss (${sl} - ${proximityValidation.slDistancePips?.toFixed(1) || '0.0'} pips).`]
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
              reasoning: [`Zone [${currentZone.low} - ${currentZone.high}] tapped; awaiting price action rejection confirmation before triggering trade.`]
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
          const localSignal = localAnalysis?.signal || 'NO_TRADE';
          console.log(`[RULE_ONLY DECISION] Direction: ${localSignal}`);
          analysis = localAnalysis || { signal: 'NO_TRADE', confidence: 0, reasoning: ['Rule-only engine produced no signal'] };
        } else if (!geminiSucceeded || (analysis.signal !== 'BUY' && analysis.signal !== 'SELL')) {
          const isBreakRetestConfirmed = Boolean(
            currentZone && (
              currentZone.status === 'CONFIRMED' ||
              lastZoneEval?.isRejected ||
              (lastZoneEval as any)?.isConfirmed
            )
          );

          if (isBreakRetestConfirmed && currentZone) {
            console.log(`[Break and Retest Confirmed] Zone ${currentZone.type} verified. Validating entry proximity and Stop Loss scaling.`);
            const signalDir = currentZone.direction;
            const windowCheck = assessExecutionWindow({
              direction: signalDir,
              currentPrice: activeCurrentPrice,
              zone: currentZone,
              timeframe: selectedTimeframe,
              symbol: selectedPair,
              atr: marketStructure?.volatilityInformation?.atr,
              candleTimestamp: latestCandle?.timestamp,
              cacheAgeMs: tsResult.cacheAgeMs
            });

            if (windowCheck.status === 'STALE_FEED') {
              console.log(`[STALE FEED REJECTED] Watcher ID: ${watcher.id} (${selectedPair}): ${windowCheck.reason}`);
              analysis = {
                signal: 'NO_TRADE',
                confidence: 0,
                entryPrice: null,
                stopLoss: null,
                takeProfit: null,
                riskReward: null,
                reasoning: [windowCheck.reason || 'Delayed price feed prevented entry evaluation.']
              };
            } else if (windowCheck.status === 'EXPIRED_LATE_ENTRY') {
              console.log(`[LATE ENTRY REJECTED] Watcher ID: ${watcher.id} (${selectedPair}): ${windowCheck.reason}`);
              await closeZoneExecutionWindow(currentZone, windowCheck.reason || 'Late entry rejected to prevent chasing market move.');
              analysis = {
                signal: 'NO_TRADE',
                confidence: 0,
                entryPrice: null,
                stopLoss: null,
                takeProfit: null,
                riskReward: null,
                reasoning: [windowCheck.reason || 'Late entry rejected to prevent chasing market move.']
              };
            } else if (windowCheck.status === 'SL_TOO_WIDE' || !windowCheck.proximity) {
              console.log(`[STOP LOSS TOO WIDE] Watcher ID: ${watcher.id} (${selectedPair}): ${windowCheck.reason}`);
              analysis = {
                signal: 'NO_TRADE',
                confidence: 0,
                entryPrice: null,
                stopLoss: null,
                takeProfit: null,
                riskReward: null,
                reasoning: [windowCheck.reason || `Stop loss distance is too wide for ${selectedTimeframe}. Setup rejected.`]
              };
            } else {
              const proximityValidation = windowCheck.proximity;
              const entry = proximityValidation.entryPrice;
              const sl = proximityValidation.stopLoss;
              const risk = Math.abs(entry - sl);
              const rr = parseRiskRewardRatio(riskRewardStr);
              const tp = signalDir === 'BUY' ? entry + (risk * rr) : entry - (risk * rr);
              analysis = {
                signal: signalDir,
                confidence: 85,
                entryPrice: entry,
                stopLoss: sl,
                takeProfit: tp,
                tp1: tp,
                stopLossBasis: proximityValidation.stopLossBasis,
                structuralLevel: proximityValidation.structuralLevel,
                riskReward: riskRewardStr,
                reasoning: [
                  `[Break & Retest Confirmation] Price tapped marked ${currentZone?.type || 'Zone'} [${currentZone?.low?.toFixed(5) || '0.00000'} - ${currentZone?.high?.toFixed(5) || '0.00000'}] and confirmed retest in ${signalDir} direction holding tight structural Stop Loss (${sl?.toFixed(5) || '0.00000'} - ${proximityValidation.slDistancePips?.toFixed(1) || '0.0'} pips).`
                ]
              };
            }
          } else {
            console.log(`[Safety Invariant] Gemini required. Executed: ${geminiCalled ? 'YES' : 'NO'}, Result: ${parsedResult?.direction || (geminiSucceeded ? 'NO_TRADE' : 'ERROR/UNAVAILABLE')}`);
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
      } else {
        // Gemini NOT required! Fallback to local strategy engine
        console.log(`[Decision Engine] Recommendation is ${recommendation}. Skipping Gemini as requires_gemini is false.`);

        const isBreakRetestConfirmed = Boolean(
          currentZone && (
            currentZone.status === 'CONFIRMED' ||
            lastZoneEval?.isRejected ||
            (lastZoneEval as any)?.isConfirmed
          )
        );

        if (((recommendation as any) === 'FAIL' || (recommendation as any) === 'AMBIGUOUS') && !isBreakRetestConfirmed) {
          console.log(`[Decision Engine] Recommendation is ${recommendation}. Forcing NO_TRADE without Gemini approval.`);
          analysis = {
            signal: 'NO_TRADE',
            confidence: 0,
            reasoning: [`Rejected by Decision Engine (${recommendation} without Gemini approval)`]
          };
        } else {
          const mappedParsedStrategy: ParsedStrategy = {
            indicators: [],
            emaValues: compiledStrategy.compiled_rules.ema?.periods || [],
            rsiThresholds: {
              overbought: compiledStrategy.compiled_rules.rsi?.overbought,
              oversold: compiledStrategy.compiled_rules.rsi?.oversold
            },
            bos: compiledStrategy.compiled_rules.bos,
            choch: compiledStrategy.compiled_rules.choch,
            liquiditySweep: compiledStrategy.compiled_rules.liquidity_sweep,
            fairValueGap: compiledStrategy.compiled_rules.fair_value_gap,
            session: compiledStrategy.compiled_rules.session?.[0],
            timeframe: compiledStrategy.compiled_rules.timeframes?.[0],
            minimumRiskReward: compiledStrategy.compiled_rules.risk_reward?.min_ratio
          };
          const activeZoneDir = currentZone?.direction;
          let localAnalysis = analyzeMarket(closedCandles, mappedParsedStrategy, activeZoneDir);
          if (currentZone && isBreakRetestConfirmed) {
            const signalDir = currentZone.direction;
            const windowCheck = assessExecutionWindow({
              direction: signalDir,
              currentPrice: activeCurrentPrice,
              zone: currentZone,
              timeframe: selectedTimeframe,
              symbol: selectedPair,
              atr: marketStructure?.volatilityInformation?.atr,
              candleTimestamp: latestCandle?.timestamp,
              cacheAgeMs: tsResult.cacheAgeMs
            });

            if (!windowCheck.canExecute || !windowCheck.proximity) {
              const rejectReason = windowCheck.reason || 'Entry window closed or feed delayed.';
              console.log(`[LOCAL ENGINE REJECT] Watcher ID: ${watcher.id} (${selectedPair}): ${rejectReason}`);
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
              const entry = proximityValidation.entryPrice;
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
                tp1: tp,
                stopLossBasis: proximityValidation.stopLossBasis,
                structuralLevel: proximityValidation.structuralLevel,
                riskReward: riskRewardStr,
                reasoning: [`[Break & Retest Confirmation] Price tapped marked ${currentZone?.type || 'Zone'} [${currentZone?.low?.toFixed(5) || '0.00000'} - ${currentZone?.high?.toFixed(5) || '0.00000'}] and confirmed retest in ${signalDir} direction while holding tight structural Stop Loss (${sl?.toFixed(5) || '0.00000'}).`]
              } as any;
            }
          } else if (currentZone && !isTerminalZoneStatus(currentZone.status)) {
            localAnalysis = {
              signal: 'NO_TRADE',
              confidence: 0,
              entryPrice: null,
              stopLoss: null,
              takeProfit: null,
              riskReward: null,
              reasoning: [`Zone [${currentZone.low} - ${currentZone.high}] tapped; awaiting confirmed price action rejection before triggering entry.`]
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

        console.log("========== FINAL SIGNAL ==========");
        console.log("Decision Recommendation:", recommendation);
        console.log("Gemini Direction:", parsedResult?.direction);
        console.log("Final Analysis Signal:", analysis.signal);
        console.log("Telegram Will Send:", analysis.signal !== "NO_TRADE");
        
        if (analysis.signal === 'BUY') {
          addLog("Final Signal: BUY", "success");
          console.log("FINAL DECISION: BUY");
        } else if (analysis.signal === 'SELL') {
          addLog("Final Signal: SELL", "success");
          console.log("FINAL DECISION: SELL");
        } else if (analysis.signal === 'NO_TRADE') {
          addLog("Final Signal: NO_TRADE", "success");
          console.log("FINAL DECISION: NO_TRADE");
        }
        
        console.log("==================================");

        console.log(`LOG: Signal result for ${selectedPair}: ${analysis.signal} (Confidence: ${analysis.confidence}%)`);

        cronTimer.startStage("Quality Gate & Risk Governor", watcher.id);
        let qualityResult: any = null;
        let governorResult: any = null;
        let calibrationResult: any = null;
        let adaptiveResult: any = null;
        let adaptiveReq: any = null;
        let executionResult: any = null;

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
            console.log(`[OPPOSING STRUCTURE REJECT] Watcher ID: ${watcher.id} (${selectedPair}): ${obstructionCheck.reason}`);
            analysis.signal = 'NO_TRADE';
            analysis.reasoning = [`Target Obstruction REJECT: ${obstructionCheck.reason}`];
          }
        }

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
            historicalProbability: histResult.historical_probability,
            ruleDetails: decisionResult.rule_details
          });

          if (!qualityResult.passed) {
            console.log(`[QUALITY GATE REJECT] Watcher ID: ${watcher.id} (${selectedPair}): Setup rejected by Quality Gate: ${qualityResult.reason} (Score: ${qualityResult.qualityScore})`);
            analysis.signal = 'NO_TRADE';
            analysis.reasoning = [`Quality Gate REJECT: ${qualityResult.reason}`];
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
                maxDailyLossAmount: maxDailyLossAmount
              },
              candidate: {
                pair: selectedPair,
                timeframe: selectedTimeframe,
                strategySetup: compiledStrategy.strategy_mode,
                qualityScore: analysis.confidence,
                confidence: analysis.confidence
              }
            });

            if (governorResult.status === 'NO_TRADE' || governorResult.status === 'RESTRICTED_SELECTIVITY') {
              console.log(`[RISK GOVERNOR REJECT] Watcher ID: ${watcher.id} (${selectedPair}): Setup rejected by Risk Governor: ${governorResult.explanation || governorResult.status}`);
              analysis.signal = 'NO_TRADE';
              analysis.reasoning = [`Risk Governor REJECT: ${governorResult.explanation || governorResult.status}`];
            }
          } catch (govErr: any) {
            console.error('[Risk Governor Error] Failing closed for watcher execution:', sanitizeErrorMessage(govErr));
            analysis.signal = 'NO_TRADE';
            analysis.reasoning = [`Risk Governor failed closed: ${sanitizeErrorMessage(govErr)}`];
          }
        }

        // Closed-Loop Strategy Calibration (Stage 3G)
        if (analysis.signal === 'BUY' || analysis.signal === 'SELL') {
          try {
            const completedTrades = await fetchCompletedTradesForAdaptiveLearning(supabase, userId);
            calibrationResult = evaluateClosedLoopCalibration({
              userId,
              pair: selectedPair,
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

            if (calibrationResult.recommendedAction === 'NO_TRADE' || calibrationResult.recommendedAction === 'RESTRICT') {
              console.log(`[CALIBRATION REJECT] Watcher ID: ${watcher.id} (${selectedPair}): Setup rejected by Calibration: ${calibrationResult.recommendedAction}`);
              analysis.signal = 'NO_TRADE';
              analysis.reasoning = [`Closed-Loop Calibration REJECT: ${calibrationResult.recommendedAction}`];
            }
          } catch (calibErr) {
            console.error('[Closed-Loop Calibration Error] Failed to evaluate closed-loop calibration:', calibErr);
          }
        }

        // Adaptive Learning Evaluation (Stage 3B) & Adaptive Quality Requirement (Stage 3C)
        if (analysis.signal === 'BUY' || analysis.signal === 'SELL') {
          try {
            const completedTrades = await fetchCompletedTradesForAdaptiveLearning(supabase, userId);
            adaptiveResult = evaluateAdaptiveLearning({
              pair: selectedPair,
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

            if (adaptiveResult.decision === 'REJECT') {
              console.log(`[ADAPTIVE LEARNING REJECT] Watcher ID: ${watcher.id} (${selectedPair}): Setup rejected by Adaptive Learning: ${adaptiveResult.reason}`);
              analysis.signal = 'NO_TRADE';
              analysis.reasoning = [`Adaptive Learning REJECT: ${adaptiveResult.reason}`];
            } else if (analysis.confidence < adaptiveReq.minRequired) {
              console.log(`[ADAPTIVE QUALITY REJECT] Watcher ID: ${watcher.id} (${selectedPair}): Setup rejected by Adaptive Quality: Confidence ${analysis.confidence}% < ${adaptiveReq.minRequired}%`);
              analysis.signal = 'NO_TRADE';
              analysis.reasoning = [`Adaptive Quality REJECT: Confidence ${analysis.confidence}% < ${adaptiveReq.minRequired}%`];
            }

            // Adaptive Execution Timing (Stage 3D)
            try {
              executionResult = evaluateAdaptiveExecution({
                pair: selectedPair,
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

              if (executionResult.status === 'WAIT' || executionResult.status === 'NO_TRADE') {
                console.log(`[ADAPTIVE TIMING REJECT] Watcher ID: ${watcher.id} (${selectedPair}): Setup rejected by Adaptive Execution Timing: ${executionResult.explanation}`);
                analysis.signal = 'NO_TRADE';
                analysis.reasoning = [`Adaptive Timing REJECT: ${executionResult.explanation}`];
              }
            } catch (execErr) {
              console.error('[Adaptive Execution Error] Failed to evaluate adaptive execution timing, proceeding with standard signal pipeline:', execErr);
            }
          } catch (adaptErr) {
            console.error('[Adaptive Quality Error] Failed to evaluate adaptive quality requirement, proceeding with standard signal pipeline:', adaptErr);
          }
        }

        // If there is NO setup or signal is NO_TRADE: Update last_scan_at, last_analyzed_closed_candle_time, save evaluation and Exit.
        if (analysis.signal === 'BUY' || analysis.signal === 'SELL') {
          analysis.confidence = Math.max(analysis.confidence || 0, 85);
        }
        const isWaiting = (analysis.signal !== 'BUY' && analysis.signal !== 'SELL');

        if (isWaiting) {
            const qualityReason = analysis.reasoning?.join('; ') || 'Quality control features rejected setup';

            // Separate Zone Marking from Trade Qualification:
            // Preserve the structurally valid zone (until invalidated/expired) with tradeQualified=false.
            if (currentZone && !isTerminalZoneStatus(currentZone.status)) {
              const preservedZone = attachZoneDiscoveryContext(currentZone, zoneDiscovery, {
                qualified: false,
                qualityScore: Math.round(qualityResult?.qualityScore ?? decisionResult.decision_score ?? 0),
                blockReason: qualityReason
              });
              currentZone = preservedZone;
              await persistZoneSafely(preservedZone, qualityReason);

              console.log(`[ZONE MARKED / TRADE BLOCKED] Watcher ID: ${watcher.id} (${selectedPair}): Valid zone [${preservedZone.low} - ${preservedZone.high}] (${preservedZone.type}) preserved on chart; execution blocked by quality/strategy gate (${qualityReason}).`);

              await supabase
                .from("watchers")
                .update({
                   zone_data: preservedZone,
                   zone_status: preservedZone.status || 'WAITING_FOR_TAP',
                   last_scan_at: new Date().toISOString(),
                   last_analyzed_closed_candle_time: latestClosedCandleTime,
                   updated_at: new Date().toISOString()
                })
                .eq("id", watcher.id)
                .eq("status", "active");
            } else {
              await supabase
                .from("watchers")
                .update({ 
                   last_scan_at: new Date().toISOString(),
                   last_analyzed_closed_candle_time: latestClosedCandleTime,
                   updated_at: new Date().toISOString()
                })
                .eq("id", watcher.id)
                .eq("status", "active");
            }

            logWatcherEvent('SIGNAL SKIPPED', logCtx, {
              'Reason': qualityReason,
              'Signal': analysis.signal,
              'Confidence': `${analysis.confidence}%`
            });
            
            const scanDurationMs = Date.now() - scanStart;
            await recordEvaluation(supabase, {
              user_id: userId,
              watcher_id: watcher.id,
              pair: selectedPair,
              timeframe: selectedTimeframe,
              strategy_mode: executionMode,
              decision_score: decisionResult.decision_score,
              matched_weight: decisionResult.matched_weight,
              possible_weight: decisionResult.possible_weight,
              recommendation: decisionResult.recommendation,
              mandatory_rules_passed: decisionResult.mandatory_rules_passed,
              matched_rules: decisionResult.matched_rules,
              failed_rules: decisionResult.failed_rules,
              gemini_used: geminiCalled,
              gemini_result: geminiTextResult || null,
              trade_sent: false,
              trade_reason: `Trade setup rejected: ${qualityReason}`,
              scan_duration_ms: scanDurationMs,
              gemini_duration_ms: geminiDuration,
              decision_snapshot: decisionSnapshot
            });

            watchersProcessedCount++;
            isWatcherSkipped = false;
            await logCronBranch('QUALITY_GATE', 'NO_TRADE', {
              rejectionReason: qualityReason,
              finalSignal: 'NO_TRADE',
              decisionScore: decisionResult.decision_score,
              status: 'warning',
              logs: executionLogs
            });
            results.push({ userId, symbol, tradeStatus: 'WAITING', result: `Setup rejected: ${qualityReason}` });
            return;
        }

        cronTimer.startStage("Position Sizing & Validation", watcher.id);

        // Enforce Authoritative Pre-Sizing Daily Loss Gate across Personal and Prop Firm accounts
        const preSizingDailyLoss = await evaluateAndEnforceDailyLossGate({
          supabase,
          userId,
          accountConfig,
          proposedTradeRisk: 0,
          reserveSlot: false,
          brokerProvider,
          brokerAccount,
          executionMode: process.env.EXECUTION_MODE || 'THEORETICAL',
          telegramChatId,
          sendTelegramFn: sendTelegramMessage
        });
        if (preSizingDailyLoss.breachAlertSent) {
          telegramMessagesSentCount++;
        }
        if (!preSizingDailyLoss.allowed) {
          logWatcherWarn('DAILY LOSS LIMIT', logCtx, preSizingDailyLoss.reason);
          analysis.signal = 'NO_TRADE';
          analysis.reasoning = [preSizingDailyLoss.reason];

          decisionSnapshot = {
            ...decisionSnapshot,
            zoneDetected: Boolean(currentZone),
            executionEligibility: {
              eligible: false,
              category: 'DAILY_DRAWDOWN_LIMIT',
              reason: preSizingDailyLoss.reason
            }
          };

          await recordEvaluation(supabase, {
            user_id: userId,
            watcher_id: watcher.id,
            pair: selectedPair,
            timeframe: selectedTimeframe,
            strategy_mode: executionMode,
            decision_score: decisionResult.decision_score,
            matched_weight: decisionResult.matched_weight,
            possible_weight: decisionResult.possible_weight,
            recommendation: decisionResult.recommendation,
            mandatory_rules_passed: decisionResult.mandatory_rules_passed,
            matched_rules: decisionResult.matched_rules,
            failed_rules: [...(decisionResult.failed_rules || []), preSizingDailyLoss.reasonCode],
            gemini_used: geminiCalled,
            gemini_result: geminiTextResult || null,
            trade_sent: false,
            trade_reason: `Trade setup rejected: ${preSizingDailyLoss.reason}`,
            scan_duration_ms: Date.now() - scanStart,
            gemini_duration_ms: geminiDuration,
            decision_snapshot: decisionSnapshot
          });

          watchersProcessedCount++;
          isWatcherSkipped = false;
          await logCronBranch('DAILY_LOSS_LOCKOUT', 'DAILY_LOSS_LOCKED', {
            rejectionReason: preSizingDailyLoss.reason,
            finalSignal: 'NO_TRADE',
            decisionScore: decisionResult.decision_score,
            status: 'warning',
            logs: executionLogs
          });
          results.push({ userId, symbol, tradeStatus: 'DAILY_LOSS_LOCKED', result: preSizingDailyLoss.reason });
          return;
        }

        const executedPrice = Number(candleData[candleData.length - 1]?.close) || Number(analysis.entryPrice) || 0;
        let effectiveRiskPercentage = riskPercentage;
        let preSizingPropMarketQuality: any = undefined;
        if (normalizedAccountScope === 'prop') {
          preSizingPropMarketQuality = {
            qualityScore: analysis.confidence,
            ruleScore: decisionResult?.decision_score,
            htfAligned: Boolean(marketStructure?.htfBiasAligned),
            spreadOk: true,
            newsClear: true,
            hasStrongConfluence: Boolean(analysis.confidence >= 88 && marketStructure?.htfBiasAligned),
            hasFreshValidSetup: true
          };
          const preSizingPropRisk = await authorizePropFirmTradeRisk({
            supabase,
            userId,
            rawAccountType: prefsRecord?.account_type || 'prop',
            watcherId: watcher.id,
            symbol: selectedPair,
            strategyKey: watcher.strategy_id || executionMode,
            proposedTradeRisk: 0,
            reserveSlot: false,
            currentMarketPrice: executedPrice,
            marketPricesBySymbol: { [selectedPair]: executedPrice },
            propFirmSettings: accountConfig.propFirmSettings,
            marketQuality: preSizingPropMarketQuality
          });
          if (!preSizingPropRisk.allowed) {
            logWatcherWarn('PROP FIRM PRE-SIZING BLOCK', logCtx, `${preSizingPropRisk.reasonCode}: ${preSizingPropRisk.reason}`);
            analysis.signal = 'NO_TRADE';
            analysis.reasoning = [preSizingPropRisk.reason];
            if (currentZone) {
              await persistZoneSafely(currentZone, preSizingPropRisk.reason);
            }
            watchersProcessedCount++;
            isWatcherSkipped = false;
            await logCronBranch('PROP_FIRM_RISK_LOCKOUT', 'NO_TRADE', {
              rejectionReason: `${preSizingPropRisk.reasonCode}: ${preSizingPropRisk.reason}`,
              finalSignal: 'NO_TRADE',
              decisionScore: decisionResult.decision_score,
              status: 'warning',
              logs: executionLogs
            });
            results.push({ userId, symbol, tradeStatus: 'WAITING', result: preSizingPropRisk.reason });
            return;
          }
          if (Number.isFinite(preSizingPropRisk.permittedRiskPct) && preSizingPropRisk.permittedRiskPct > 0) {
            effectiveRiskPercentage = Math.min(riskPercentage, preSizingPropRisk.permittedRiskPct);
          }
        }

        const posSizeResult = calculatePositionSize({
          accountSize: accountSize,
          riskPercentage: effectiveRiskPercentage,
          entryPrice: Number(analysis.entryPrice) || 0,
          executedEntry: executedPrice,
          stopLoss: Number(analysis.stopLoss) || 0,
          geminiTp: analysis.takeProfit ? Number(analysis.takeProfit) : null,
          symbol: selectedPair,
          direction: analysis.signal,
          riskRewardStr: riskRewardStr,
          positionMode: positionMode,
          preferredLotSize: preferredLotSize,
          accountType: accountConfig.accountType,
          firmName: accountConfig.firmName,
          accountPhase: accountConfig.accountPhase,
          configSource: accountConfig.configSource
        });

        console.log(`
[Trade Risk]
Account Type: ${accountConfig.accountTypeLabel}${accountConfig.firmName ? ` (${accountConfig.firmName})` : ''} ($${accountSize.toFixed(2)}, ${riskPercentage}%)
Direction: ${analysis.signal}
Entry: ${posSizeResult.entryPrice}
SL: ${posSizeResult.stopLoss}
TP: ${posSizeResult.takeProfit}
SL Basis: ${analysis.stopLossBasis || 'STRUCTURAL'}
Structural Level: ${analysis.structuralLevel !== null && analysis.structuralLevel !== undefined ? analysis.structuralLevel : 'N/A'}
Stop Distance: ${posSizeResult?.stopDistance?.toFixed(5) || '0.00000'}
Risk Amount: $${posSizeResult?.riskAmount?.toFixed(2) || '0.00'}
Required Lot: ${posSizeResult?.exactLotSize || '0.01'}
Minimum Lot: ${posSizeResult?.minLot || '0.01'}
Executable Lot: ${posSizeResult?.accepted ? posSizeResult?.calculatedLotSize : 'NONE'}
Theoretical Expected Loss: $${posSizeResult?.expectedLossAtRequiredLot?.toFixed(2) || '0.00'}
Minimum Lot Expected Loss: $${posSizeResult?.expectedLossAtMinLot?.toFixed(2) || '0.00'}
Expected Loss: $${posSizeResult?.accepted ? (posSizeResult?.expectedLoss?.toFixed(2) || '0.00') : (posSizeResult?.expectedLossAtRequiredLot?.toFixed(2) || '0.00')}
Accepted: ${posSizeResult?.accepted ? 'YES' : 'NO'}
${analysis.stopLossBasis === 'ATR_FALLBACK' ? `ATR: ${marketStructure?.volatilityInformation?.atr?.toFixed(5) || '0.00000'}\nATR Multiplier: 1.5` : ''}
`.trim());

        // === STAGE 7: EXECUTION MODE ===
        const brokerExecutionMode = process.env.EXECUTION_MODE || 'THEORETICAL';

        if (!posSizeResult.accepted) {
          const rejectionCategory = posSizeResult.rejectionCategory || 'RISK_BUDGET_EXCEEDED';
          const isConfigFailure = rejectionCategory === 'INVALID_ACCOUNT_CONFIG';
          console.log(`[POSITION SIZING REJECT] Watcher ID: ${watcher.id} (${selectedPair}): Setup rejected by position sizing / risk controls (${posSizeResult.skipReason}).`);
          analysis.signal = 'NO_TRADE';
          analysis.reasoning = [`Position Sizing REJECT: ${posSizeResult.skipReason}`];

          decisionSnapshot = {
            ...decisionSnapshot,
            zoneDetected: Boolean(currentZone),
            executionEligibility: {
              eligible: false,
              category: rejectionCategory,
              reason: posSizeResult.skipReason,
              accountContext: posSizeResult.accountContext
            }
          };

          if (currentZone && !isConfigFailure && !isTerminalZoneStatus(currentZone.status)) {
            const rejectReason = `Position sizing rejected trade execution: ${posSizeResult.skipReason}`;
            const preservedZone = attachZoneDiscoveryContext(currentZone, zoneDiscovery, {
              qualified: false,
              qualityScore: Math.round(qualityResult?.qualityScore ?? decisionResult.decision_score ?? 0),
              blockReason: rejectReason
            });
            currentZone = preservedZone;
            await persistZoneSafely(preservedZone, rejectReason);
            console.log(`[ZONE MARKED / RISK BLOCKED] Watcher ID: ${watcher.id} (${selectedPair}): Valid zone [${preservedZone.low} - ${preservedZone.high}] (${preservedZone.type}) preserved on chart; position sizing blocked trade (${posSizeResult.skipReason}).`);

            await supabase
              .from("watchers")
              .update({ 
                 zone_data: preservedZone,
                 zone_status: preservedZone.status || 'WAITING_FOR_TAP',
                 last_scan_at: new Date().toISOString(),
                 last_analyzed_closed_candle_time: latestClosedCandleTime,
                 updated_at: new Date().toISOString()
              })
              .eq("id", watcher.id)
              .eq("status", "active");
          } else {
            await supabase
              .from("watchers")
              .update({ 
                 last_scan_at: new Date().toISOString(),
                 last_analyzed_closed_candle_time: latestClosedCandleTime,
                 updated_at: new Date().toISOString()
              })
              .eq("id", watcher.id)
              .eq("status", "active");
          }

          await recordEvaluation(supabase, {
            user_id: userId,
            watcher_id: watcher.id,
            pair: selectedPair,
            timeframe: selectedTimeframe,
            strategy_mode: executionMode,
            decision_score: decisionResult.decision_score,
            matched_weight: decisionResult.matched_weight,
            possible_weight: decisionResult.possible_weight,
            recommendation: decisionResult.recommendation,
            mandatory_rules_passed: decisionResult.mandatory_rules_passed,
            matched_rules: decisionResult.matched_rules,
            failed_rules: [...(decisionResult.failed_rules || []), rejectionCategory],
            gemini_used: geminiCalled,
            gemini_result: geminiTextResult || null,
            trade_sent: false,
            trade_reason: `Position sizing rejected (${rejectionCategory}): ${posSizeResult.skipReason}`,
            scan_duration_ms: Date.now() - scanStart,
            gemini_duration_ms: geminiDuration,
            execution_source: brokerExecutionMode,
            decision_snapshot: decisionSnapshot
          });

          watchersProcessedCount++;
          isWatcherSkipped = false;
          await logCronBranch('POSITION_SIZING_REJECT', 'NO_TRADE', {
            rejectionReason: posSizeResult.skipReason,
            finalSignal: 'NO_TRADE',
            decisionScore: decisionResult.decision_score,
            status: 'warning',
            logs: executionLogs
          });
          results.push({ userId, symbol, tradeStatus: 'WAITING', result: `Position sizing rejected: ${posSizeResult.skipReason}` });
          return;
        }

        // CHECKPOINT 2 (POST-SIZING REMAINING BUDGET & ATOMIC RESERVATION):
        // Reject trade if proposedTradeRisk > remainingDailyLossBudget and acquire atomic slot against concurrent watchers
        const proposedRiskDollar =
          typeof posSizeResult?.expectedLoss === 'number' &&
          Number.isFinite(posSizeResult.expectedLoss) &&
          posSizeResult.expectedLoss > 0
            ? posSizeResult.expectedLoss
            : (typeof posSizeResult?.riskAmount === 'number' ? posSizeResult.riskAmount : 0);

        const postSizingDailyLoss = await evaluateAndEnforceDailyLossGate({
          supabase,
          userId,
          accountConfig,
          proposedTradeRisk: proposedRiskDollar,
          reserveSlot: true,
          brokerProvider,
          brokerAccount,
          executionMode: brokerExecutionMode,
          currentMarketPriceBySymbol: { [selectedPair]: executedPrice },
          telegramChatId,
          sendTelegramFn: sendTelegramMessage
        });

        if (postSizingDailyLoss.breachAlertSent) {
          telegramMessagesSentCount++;
        }
        if (postSizingDailyLoss.reservationToken) {
          dailyLossReservationToken = postSizingDailyLoss.reservationToken;
        }

        if (!postSizingDailyLoss.allowed) {
          logWatcherWarn('DAILY LOSS BUDGET REJECT', logCtx, postSizingDailyLoss.reason);
          analysis.signal = 'NO_TRADE';
          analysis.reasoning = [postSizingDailyLoss.reason];

          decisionSnapshot = {
            ...decisionSnapshot,
            zoneDetected: Boolean(currentZone),
            executionEligibility: {
              eligible: false,
              category: 'DAILY_DRAWDOWN_LIMIT',
              reason: postSizingDailyLoss.reason
            }
          };

          await recordEvaluation(supabase, {
            user_id: userId,
            watcher_id: watcher.id,
            pair: selectedPair,
            timeframe: selectedTimeframe,
            strategy_mode: executionMode,
            decision_score: decisionResult.decision_score,
            matched_weight: decisionResult.matched_weight,
            possible_weight: decisionResult.possible_weight,
            recommendation: decisionResult.recommendation,
            mandatory_rules_passed: decisionResult.mandatory_rules_passed,
            matched_rules: decisionResult.matched_rules,
            failed_rules: [...(decisionResult.failed_rules || []), postSizingDailyLoss.reasonCode],
            gemini_used: geminiCalled,
            gemini_result: geminiTextResult || null,
            trade_sent: false,
            trade_reason: `${postSizingDailyLoss.reasonCode}: ${postSizingDailyLoss.reason}`,
            scan_duration_ms: Date.now() - scanStart,
            gemini_duration_ms: geminiDuration,
            execution_source: brokerExecutionMode,
            decision_snapshot: decisionSnapshot
          });

          watchersProcessedCount++;
          isWatcherSkipped = false;
          results.push({ userId, symbol, tradeStatus: postSizingDailyLoss.status, result: postSizingDailyLoss.reason });
          return;
        }

        // === AUTHORITATIVE HIGH SPREAD PROTECTION GATE ===
        const spreadGateOutcome = await evaluateHighSpreadGate({
          userId,
          watcherId: watcher.id,
          symbol: selectedPair,
          prefsRecord,
          priceHint: executedPrice
        });

        if (spreadGateOutcome.auditRecord) {
          decisionSnapshot = {
            ...decisionSnapshot,
            spreadEvaluation: spreadGateOutcome.auditRecord
          };
        }

        if (!spreadGateOutcome.allowed) {
          const gateReason = spreadGateOutcome.userMessage || spreadGateOutcome.auditRecord?.reason || 'Blocked by High Spread Protection.';
          console.log(`[HIGH SPREAD GATE] Watcher ID: ${watcher.id} (${selectedPair}): ${spreadGateOutcome.status} — ${spreadGateOutcome.auditRecord?.reason || gateReason}. Preserving active zone and monitoring.`);

          analysis.signal = 'NO_TRADE';
          analysis.reasoning = [gateReason];

          // Preserve zone_data / zone_status / activeZonesMemoryMap completely intact!
          await supabase
            .from("watchers")
            .update({
              last_scan_at: new Date().toISOString(),
              last_analyzed_closed_candle_time: latestClosedCandleTime,
              updated_at: new Date().toISOString()
            })
            .eq("id", watcher.id)
            .eq("status", "active");

          const scanDurationMs = Date.now() - scanStart;
          await recordEvaluation(supabase, {
            user_id: userId,
            watcher_id: watcher.id,
            pair: selectedPair,
            timeframe: selectedTimeframe,
            strategy_mode: executionMode,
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
            execution_source: brokerExecutionMode,
            decision_snapshot: decisionSnapshot
          });

          if (spreadGateOutcome.status === 'BLOCKED_HIGH_SPREAD' || spreadGateOutcome.status === 'SPREAD_DATA_UNAVAILABLE') {
            const spreadAlertActive = await assertWatcherStillActive(supabase, watcher.id);
            if (spreadAlertActive.active) {
              const spreadLifecycle = await processSpreadAlertLifecycle({
                supabase,
                watcher,
                outcome: spreadGateOutcome,
                chatId: telegramChatId,
                sendFn: sendTelegramMessage
              });
              if (spreadLifecycle.sent) {
                telegramMessagesSentCount++;
              }
            }
          }

          watchersProcessedCount++;
          isWatcherSkipped = false;
          await logCronBranch('HIGH_SPREAD_GATE', spreadGateOutcome.status, {
            rejectionReason: gateReason,
            finalSignal: 'NO_TRADE',
            decisionScore: decisionResult.decision_score,
            status: 'warning',
            logs: executionLogs
          });
          results.push({
            userId,
            symbol,
            tradeStatus: spreadGateOutcome.status,
            result: gateReason,
            spreadEvaluation: spreadGateOutcome.auditRecord
          });
          return;
        }

        if (spreadGateOutcome.status === 'ALLOWED' && needsSpreadRecoveryProbe(watcher)) {
          const spreadRecovery = await processSpreadAlertLifecycle({
            supabase,
            watcher,
            outcome: spreadGateOutcome,
            chatId: telegramChatId,
            sendFn: sendTelegramMessage
          });
          if (spreadRecovery.sent) {
            telegramMessagesSentCount++;
          }
        }

        // === STAGE 5 HARDENING: ECONOMIC NEWS GATE ===
        const isPropNews = accountConfig.accountType === 'prop';
        const newsRestrictionEnabled = accountConfig.newsRestrictionEnabled;
        const bufferBeforeMinutes = accountConfig.newsBufferBeforeMinutes;
        const bufferAfterMinutes = accountConfig.newsBufferAfterMinutes;

        const newsGateOutcome = await evaluateEconomicNewsGate({
          accountType: isPropNews ? 'prop' : 'personal',
          symbol: selectedPair,
          newsRestrictionEnabled,
          bufferBeforeMinutes,
          bufferAfterMinutes,
          supabase
        });

        const newsGateResult = newsGateOutcome.newsGateResult;

        const marketCandleTimestampMs = new Date(tsResult.candles[tsResult.candles.length - 1]?.timestamp || Date.now()).getTime();

        // === STAGE 5 HARDENING: EXECUTION FRESHNESS GATE ===
        const freshnessResult = validateExecutionFreshness({
          signalGeneratedAt: Date.now(),
          marketDataTimestamp: marketCandleTimestampMs,
          currentPrice: executedPrice,
          entryPrice: posSizeResult.entryPrice || executedPrice,
          stopLoss: posSizeResult.stopLoss,
          takeProfit: posSizeResult.takeProfit || 0,
          instrument: selectedPair,
          timeframe: selectedTimeframe,
          isBuy: analysis.signal === 'BUY',
          bypassFreshnessCheck: false
        }, executedPrice * 0.9999, executedPrice * 1.0001);

        // === STAGE 5 HARDENING: FINAL PRE-EXECUTION REVALIDATION ===
        const finalValidation = revalidatePreExecution({
          symbol: selectedPair,
          marketDataAvailable: true,
          marketDataFreshness: freshnessResult,
          currentPrice: executedPrice,
          spread: (executedPrice * 1.0001) - (executedPrice * 0.9999),
          entryPrice: posSizeResult.entryPrice || executedPrice,
          stopLoss: posSizeResult.stopLoss,
          takeProfit: posSizeResult.takeProfit || 0,
          sl: posSizeResult.stopLoss,
          tp: posSizeResult.takeProfit || 0,
          rr: posSizeResult.actualRr || 0,
          riskGovernorPassed: true,
          newsGate: newsGateResult,
          lotSize: posSizeResult.calculatedLotSize || posSizeResult.exactLotSize,
          positionSizing: posSizeResult.calculatedLotSize || posSizeResult.exactLotSize,
          userRiskLimitsPassed: true,
          duplicateTradeProtectionPassed: true,
          signalExpired: false,
          temporaryBypassAllPostSignalConfirmations: false
        });

        if (finalValidation.status === 'FINAL_EXECUTION_REJECTED') {
          console.log(`[PRE-EXECUTION REJECT] Watcher ID: ${watcher.id} (${selectedPair}): Setup rejected by pre-execution validation: ${finalValidation.rejectionReason}`);
          analysis.signal = 'NO_TRADE';
          analysis.reasoning = [`Pre-Execution REJECT: ${finalValidation.rejectionReason}`];

          if (currentZone && !isTerminalZoneStatus(currentZone.status)) {
            const rejectReason = `Pre-execution validation rejected trade execution: ${finalValidation.rejectionReason}`;
            const preservedZone = attachZoneDiscoveryContext(currentZone, zoneDiscovery, {
              qualified: false,
              qualityScore: Math.round(qualityResult?.qualityScore ?? decisionResult.decision_score ?? 0),
              blockReason: rejectReason
            });
            currentZone = preservedZone;
            await persistZoneSafely(preservedZone, rejectReason);
            console.log(`[ZONE MARKED / PRE-EXECUTION BLOCKED] Watcher ID: ${watcher.id} (${selectedPair}): Valid zone [${preservedZone.low} - ${preservedZone.high}] (${preservedZone.type}) preserved on chart; pre-execution blocked trade (${finalValidation.rejectionReason}).`);

            await supabase
              .from("watchers")
              .update({ 
                 zone_data: preservedZone,
                 zone_status: preservedZone.status || 'WAITING_FOR_TAP',
                 last_scan_at: new Date().toISOString(),
                 last_analyzed_closed_candle_time: latestClosedCandleTime,
                 updated_at: new Date().toISOString()
              })
              .eq("id", watcher.id);
          } else {
            await supabase
              .from("watchers")
              .update({ 
                 last_scan_at: new Date().toISOString(),
                 last_analyzed_closed_candle_time: latestClosedCandleTime,
                 updated_at: new Date().toISOString()
              })
              .eq("id", watcher.id);
          }

          watchersProcessedCount++;
          isWatcherSkipped = false;
          results.push({ userId, symbol, tradeStatus: 'WAITING', result: `Pre-execution rejected: ${finalValidation.rejectionReason}` });
          return;
        }

        // === PROP FIRM V1 — PHASE 3: LIVE PROP FIRM RULE ENGINE GATE ===
        const proposedTradeRisk =
          typeof posSizeResult.expectedLoss === 'number' &&
          Number.isFinite(posSizeResult.expectedLoss) &&
          posSizeResult.expectedLoss > 0
            ? posSizeResult.expectedLoss
            : posSizeResult.riskAmount;

        const propFirmGateOutcome = await evaluateWatcherPropFirmGate({
          supabase,
          userId,
          watcherId: watcher.id,
          symbol: selectedPair,
          strategyKey: watcher.strategy_id || executionMode,
          rawAccountType: prefsRecord?.account_type,
          proposedTradeRisk,
          currentMarketPrice: executedPrice,
          propFirmSettings: accountConfig.propFirmSettings,
          enforceAdaptiveRisk: true,
          reserveSlot: true,
          marketQuality: preSizingPropMarketQuality
        });

        if (propFirmGateOutcome.reservationToken) {
          propFirmReservationToken = propFirmGateOutcome.reservationToken;
        }

        if (propFirmGateOutcome.evaluated) {
          decisionSnapshot = {
            ...decisionSnapshot,
            propFirmEvaluation: {
              accountType: propFirmGateOutcome.accountType,
              allowed: propFirmGateOutcome.allowed,
              blockReason: propFirmGateOutcome.blockReason,
              blockCategory: propFirmGateOutcome.blockCategory,
              authorizationDeferred: Boolean(propFirmGateOutcome.authorizationDeferred || !propFirmGateOutcome.allowed),
              temporaryDataUnavailable: Boolean(propFirmGateOutcome.temporaryDataUnavailable),
              zonePreserved: Boolean(!propFirmGateOutcome.allowed && currentZone),
              firmName: propFirmGateOutcome.firmName,
              accountPhase: propFirmGateOutcome.accountPhase,
              resetBoundaryUtc: propFirmGateOutcome.resetBoundaryUtc,
              checks: propFirmGateOutcome.decision?.checks || []
            }
          };
        }

        if (!propFirmGateOutcome.allowed) {
          const propBlockReason = propFirmGateOutcome.blockReason || 'Blocked by Prop Firm Rule Engine.';
          const isConfigFailure = propFirmGateOutcome.blockCategory === 'INVALID_ACCOUNT_CONFIG';
          const isTemporaryDataUnavailable = Boolean(
            propFirmGateOutcome.temporaryDataUnavailable ||
            propFirmGateOutcome.blockCategory === 'PROP_FIRM_DATA_UNAVAILABLE' ||
            propBlockReason === 'PROP_FIRM_TRADE_HISTORY_UNAVAILABLE' ||
            propBlockReason === 'PROP_FIRM_OPEN_WATCHERS_UNAVAILABLE' ||
            propBlockReason === 'PROP_FIRM_FLOATING_PNL_UNAVAILABLE'
          );
          const shouldRetrySameCandle = isTemporaryDataUnavailable || isConfigFailure;

          analysis.signal = 'NO_TRADE';
          analysis.reasoning = [`[PropFirmGate] ${propBlockReason}`];

          decisionSnapshot = {
            ...decisionSnapshot,
            zoneDetected: Boolean(currentZone),
            executionEligibility: {
              eligible: false,
              category: propFirmGateOutcome.blockCategory || (isTemporaryDataUnavailable ? 'PROP_FIRM_DATA_UNAVAILABLE' : 'PROP_FIRM_RULE_BLOCKED'),
              authorizationDeferred: true,
              temporaryDataUnavailable: isTemporaryDataUnavailable,
              zonePreserved: Boolean(currentZone),
              reason: propBlockReason,
              accountContext: decisionSnapshot.accountContext
            }
          };

          if (currentZone && !isTerminalZoneStatus(currentZone.status)) {
            await persistZoneSafely(currentZone, propBlockReason);
            console.log(`[PROP FIRM GATE AUTH DEFERRED] Watcher ID: ${watcher.id} (${selectedPair}): Execution blocked (${propBlockReason}); preserving valid zone [${currentZone.low} - ${currentZone.high}] (${currentZone.type}) without marking rejected.`);

            const watcherUpdatePayload: Record<string, any> = {
              zone_data: currentZone,
              zone_status: currentZone.status || 'WAITING_FOR_TAP',
              zone_high: currentZone.high,
              zone_low: currentZone.low,
              zone_type: currentZone.type,
              zone_invalidation_level: currentZone.invalidationLevel,
              last_scan_at: new Date().toISOString(),
              updated_at: new Date().toISOString()
            };
            if (!shouldRetrySameCandle) {
              watcherUpdatePayload.last_analyzed_closed_candle_time = latestClosedCandleTime;
            }

            await supabase
              .from("watchers")
              .update(watcherUpdatePayload)
              .eq("id", watcher.id)
              .eq("status", "active");
          } else {
            const watcherUpdatePayload: Record<string, any> = {
              last_scan_at: new Date().toISOString(),
              updated_at: new Date().toISOString()
            };
            if (!shouldRetrySameCandle) {
              watcherUpdatePayload.last_analyzed_closed_candle_time = latestClosedCandleTime;
            }
            await supabase
              .from("watchers")
              .update(watcherUpdatePayload)
              .eq("id", watcher.id)
              .eq("status", "active");
          }

          const failedPropRules = (propFirmGateOutcome.decision?.checks || [])
            .filter(c => c.status === 'BLOCK' || c.status === 'CONFIG_ERROR' || c.status === 'UNAVAILABLE')
            .map(c => `PROP_FIRM_${c.rule}_${c.status}`);

          const scanDurationMs = Date.now() - scanStart;
          await recordEvaluation(supabase, {
            user_id: userId,
            watcher_id: watcher.id,
            pair: selectedPair,
            timeframe: selectedTimeframe,
            strategy_mode: executionMode,
            decision_score: decisionResult.decision_score,
            matched_weight: decisionResult.matched_weight,
            possible_weight: decisionResult.possible_weight,
            recommendation: decisionResult.recommendation,
            mandatory_rules_passed: decisionResult.mandatory_rules_passed,
            matched_rules: decisionResult.matched_rules,
            failed_rules: [...(decisionResult.failed_rules || []), ...(failedPropRules.length > 0 ? failedPropRules : ['PROP_FIRM_GATE_BLOCKED'])],
            gemini_used: geminiCalled,
            gemini_result: geminiTextResult || null,
            trade_sent: false,
            trade_reason: `PROP_FIRM_GATE_BLOCKED: ${propBlockReason}`,
            scan_duration_ms: scanDurationMs,
            gemini_duration_ms: geminiDuration,
            execution_source: brokerExecutionMode,
            decision_snapshot: decisionSnapshot
          });

          watchersProcessedCount++;
          isWatcherSkipped = false;
          await logCronBranch('PROP_FIRM_GATE', 'NO_TRADE', {
            rejectionReason: propBlockReason,
            finalSignal: 'NO_TRADE',
            decisionScore: decisionResult.decision_score,
            status: 'warning',
            logs: executionLogs
          });
          results.push({ userId, symbol, tradeStatus: 'WAITING', result: `Prop Firm Gate blocked: ${propBlockReason}` });
          return;
        }

        // === STAGE 7 HARDENING: BROKER QUOTE INTEGRATION & FRESHNESS ===
        const liveTradingEnabled = process.env.LIVE_TRADING_ENABLED === 'true';
        
        let brokerQuote: BrokerQuote | undefined;
        let brokerQuoteFreshnessPassed = false;
        
        try {
          console.log(`[Stage 7] Fetching fresh broker quote for ${selectedPair}...`);
          brokerQuote = await getBrokerProvider().getQuote(selectedPair);
          
          if (brokerQuote) {
            const quoteAgeMs = Date.now() - brokerQuote.timestamp;
            const maxQuoteAgeMs = Number(process.env.BROKER_QUOTE_MAX_AGE_MS) || 5000; // 5s default
            brokerQuoteFreshnessPassed = quoteAgeMs <= maxQuoteAgeMs;
            
            console.log(`[Broker Quote]
Symbol: ${brokerQuote.symbol}
Bid: ${brokerQuote.bid}
Ask: ${brokerQuote.ask}
Spread: ${brokerQuote.spread?.toFixed(5) || '0.00000'}
Age: ${quoteAgeMs}ms (Threshold: ${maxQuoteAgeMs}ms)
Freshness: ${brokerQuoteFreshnessPassed ? 'PASS' : 'FAIL'}
Source: ${brokerQuote.source}`);
          }
        } catch (quoteErr: any) {
          console.error(`[Broker Quote Error] Failed to fetch quote for ${selectedPair}:`, quoteErr.message);
        }

        const maxSpreadThreshold = Number(process.env.BROKER_MAX_SPREAD_PERCENT) || 0.0005; // 0.05%
        const maxEntryDriftThreshold = Number(process.env.BROKER_MAX_ENTRY_DRIFT_PERCENT) || 0.001; // 0.1%

        // Actual execution price based on direction
        const currentExecutionPrice = analysis.signal === 'BUY' ? brokerQuote?.ask : brokerQuote?.bid;

        // === STAGE 5/7 HARDENING: FINAL PRE-EXECUTION REVALIDATION ===
        const brokerValidation = revalidatePreExecution({
          symbol: selectedPair,
          marketDataAvailable: true,
          marketDataFreshness: freshnessResult,
          currentPrice: currentExecutionPrice || executedPrice,
          spread: brokerQuote?.spread || ((executedPrice * 1.0001) - (executedPrice * 0.9999)),
          entryPrice: posSizeResult.entryPrice || executedPrice,
          stopLoss: posSizeResult.stopLoss,
          takeProfit: posSizeResult.takeProfit || 0,
          sl: posSizeResult.stopLoss,
          tp: posSizeResult.takeProfit || 0,
          rr: posSizeResult.actualRr || 0,
          riskGovernorPassed: true,
          newsGate: newsGateResult,
          lotSize: posSizeResult.calculatedLotSize || posSizeResult.exactLotSize,
          positionSizing: posSizeResult.calculatedLotSize || posSizeResult.exactLotSize,
          userRiskLimitsPassed: true,
          duplicateTradeProtectionPassed: true,
          signalExpired: false,
          brokerQuote: brokerQuote,
          brokerQuoteFreshnessPassed: brokerQuoteFreshnessPassed,
          maxSpreadThreshold: maxSpreadThreshold * (currentExecutionPrice || executedPrice),
          maxEntryDriftThreshold: maxEntryDriftThreshold,
          intendedEntryPrice: posSizeResult.entryPrice || executedPrice,
          temporaryBypassAllPostSignalConfirmations: false
        });

        if (brokerValidation.status === 'FINAL_EXECUTION_REJECTED') {
          console.log(`[BROKER PRE-EXECUTION REJECT] Watcher ID: ${watcher.id} (${selectedPair}): Setup rejected by broker pre-execution gate: ${brokerValidation.rejectionReason}`);
          analysis.signal = 'NO_TRADE';
          analysis.reasoning = [`Broker Pre-Execution REJECT: ${brokerValidation.rejectionReason}`];
          if (currentZone && !isTerminalZoneStatus(currentZone.status)) {
            const preservedZone = attachZoneDiscoveryContext(currentZone, zoneDiscovery, {
              qualified: false,
              qualityScore: Math.round(qualityResult?.qualityScore ?? decisionResult.decision_score ?? 0),
              blockReason: brokerValidation.rejectionReason
            });
            await persistZoneSafely(preservedZone, brokerValidation.rejectionReason);
            await supabase
              .from("watchers")
              .update({
                zone_data: preservedZone,
                zone_status: preservedZone.status || 'WAITING_FOR_TAP',
                last_scan_at: new Date().toISOString(),
                last_analyzed_closed_candle_time: latestClosedCandleTime,
                updated_at: new Date().toISOString()
              })
              .eq("id", watcher.id);
          }
          watchersProcessedCount++;
          isWatcherSkipped = false;
          results.push({ userId, symbol, tradeStatus: 'WAITING', result: `Broker pre-execution rejected: ${brokerValidation.rejectionReason}` });
          return;
        }

        // === STAGE 8/17: SUPERVISED MICROLOT GOVERNOR (Opt-in via SUPERVISED_MICROLOT_ENABLED === 'true') ===
        if (process.env.SUPERVISED_MICROLOT_ENABLED === 'true') {
          const riskAmount = posSizeResult.riskAmount || (posSizeResult.calculatedLotSize * 10);
          const microlotGovernor = new SupervisedMicrolotGovernor(brokerProvider, {
            maxRiskPerTrade: Math.max(50, riskAmount * 1.1),
            maxDailyLoss: maxDailyLossAmount,
            maxOpenPositions: 10,
            maxTradesPerDay: 20,
            allowedSymbols: ['*', selectedPair]
          });
          const microlotResult = await microlotGovernor.validateExecution(selectedPair, riskAmount);

          if (!microlotResult.accepted) {
              console.warn(`[Stage 8/17 Microlot Rejected] ${microlotResult.reason}`);
              const scanDurationMs = Date.now() - scanStart;
              await recordEvaluation(supabase, {
                  user_id: userId,
                  watcher_id: watcher.id,
                  pair: selectedPair,
                  timeframe: selectedTimeframe,
                  strategy_mode: executionMode,
                  decision_score: decisionResult.decision_score,
                  matched_weight: decisionResult.matched_weight,
                  possible_weight: decisionResult.possible_weight,
                  recommendation: decisionResult.recommendation,
                  mandatory_rules_passed: decisionResult.mandatory_rules_passed,
                  matched_rules: decisionResult.matched_rules,
                  failed_rules: decisionResult.failed_rules,
                  gemini_used: geminiCalled,
                  gemini_result: geminiTextResult || null,
                  trade_sent: false,
                  trade_reason: `MICROLOT_GOVERNOR_REJECTED: ${microlotResult.reason}`,
                  scan_duration_ms: scanDurationMs,
                  gemini_duration_ms: geminiDuration,
                  execution_source: brokerExecutionMode,
                  decision_snapshot: decisionSnapshot
              });
              return;
          }
        }

        // === STAGE 8: PRE-ORDER DAILY-LOSS CHECK, CRASH RECOVERY & IDEMPOTENCY ===
        cronTimer.startStage("Broker Order & Signal Registration", watcher.id);
        const preOrderDailyLoss = await evaluateAndEnforceDailyLossGate({
          supabase,
          userId,
          accountConfig,
          proposedTradeRisk: 0,
          reserveSlot: false,
          brokerProvider,
          brokerAccount,
          executionMode: brokerExecutionMode,
          currentMarketPriceBySymbol: { [selectedPair]: currentExecutionPrice || executedPrice },
          telegramChatId,
          sendTelegramFn: sendTelegramMessage
        });
        if (preOrderDailyLoss.breachAlertSent) {
          telegramMessagesSentCount++;
        }
        if (!preOrderDailyLoss.allowed) {
          logWatcherWarn('PRE-ORDER DAILY LOSS ABORT', logCtx, preOrderDailyLoss.reason);
          watchersProcessedCount++;
          isWatcherSkipped = false;
          results.push({ userId, symbol, tradeStatus: preOrderDailyLoss.status, result: preOrderDailyLoss.reason });
          return;
        }

        if (normalizedAccountScope === 'prop') {
          const preOrderPropCheck = await authorizePropFirmTradeRisk({
            supabase,
            userId,
            rawAccountType: prefsRecord?.account_type || 'prop',
            watcherId: watcher.id,
            symbol: selectedPair,
            strategyKey: watcher.strategy_id || executionMode,
            proposedTradeRisk: 0,
            reserveSlot: false,
            currentMarketPrice: currentExecutionPrice || executedPrice,
            marketPricesBySymbol: { [selectedPair]: currentExecutionPrice || executedPrice },
            propFirmSettings: accountConfig.propFirmSettings,
            marketQuality: preSizingPropMarketQuality
          });
          if (!preOrderPropCheck.allowed) {
            logWatcherWarn('PRE-ORDER PROP FIRM RISK ABORT', logCtx, `${preOrderPropCheck.reasonCode}: ${preOrderPropCheck.reason}`);
            watchersProcessedCount++;
            isWatcherSkipped = false;
            results.push({ userId, symbol, tradeStatus: 'PAUSED', result: preOrderPropCheck.reason });
            return;
          }
        }

        const stableClientOrderId = `cl-${watcher.id}-${latestClosedCandleTime.replace(/[:.-]/g, '')}`;
        
        let brokerOrder: BrokerOrder | null = null;
        try {
            // Check for existing order (Crash Recovery / Idempotency)
            brokerOrder = await brokerProvider.findOrderByClientOrderId(stableClientOrderId);
            
            if (brokerOrder) {
                console.log(`[Stage 8 Recovery] Existing order found for ${selectedPair} (ID: ${brokerOrder.orderId}). Rehydrating state.`);
            } else {
                // Only check singleton broker position in PAPER/LIVE broker modes.
                // In THEORETICAL mode, TheoreticalBrokerProvider is a process-wide in-memory singleton keyed solely by symbol,
                // which would otherwise collide across independent watchers/users on the same pair (per-user/watcher checks already ran above).
                if (brokerExecutionMode === 'PAPER' || brokerExecutionMode === 'LIVE') {
                    const existingPos = await brokerProvider.getPosition(selectedPair);
                    if (existingPos) {
                        console.log(`[Stage 8 Protection] Existing position found for ${selectedPair} at broker. Skipping duplicate execution.`);
                        return;
                    }
                }

                const orderParams = {
                    symbol: selectedPair,
                    type: 'MARKET' as any,
                    side: analysis.signal === 'BUY' ? 'BUY' : 'SELL' as any,
                    quantity: posSizeResult.calculatedLotSize || posSizeResult.exactLotSize,
                    price: currentExecutionPrice || executedPrice,
                    sl: posSizeResult.stopLoss,
                    tp: posSizeResult.takeProfit || undefined,
                    clientOrderId: stableClientOrderId,
                    tradeId: `TR-${watcher.id}-${latestClosedCandleTime.replace(/[:.-]/g, '')}`
                };

                if (brokerExecutionMode === 'LIVE') {
                    if (process.env.LIVE_TRADING_ENABLED !== 'true') {
                        throw new Error('LIVE_TRADING_ENABLED is false. Rejecting live order.');
                    }
                    console.log(`[LIVE EXECUTION] Placing authoritative LIVE order for ${selectedPair}...`);
                    brokerOrder = await brokerProvider.placeOrder(orderParams);
                } else if (brokerExecutionMode === 'PAPER') {
                    console.log(`[PAPER EXECUTION] Routing PAPER order for ${selectedPair}...`);
                    brokerOrder = await brokerProvider.placeOrder(orderParams);
                } else {
                    console.log(`[THEORETICAL EXECUTION] Recording THEORETICAL order for ${selectedPair}...`);
                    brokerOrder = await brokerProvider.placeOrder(orderParams);
                }
            }

            if (!brokerOrder || brokerOrder.status === 'REJECTED') {
                throw new Error(brokerOrder?.status === 'REJECTED' ? 'Broker rejected the order' : 'Empty response from broker');
            }
        } catch (execErr: any) {
            console.error(`[EXECUTION FAILED] Fail-closed logic triggered for Watcher ${watcher.id}:`, execErr.message);
            
            const scanDurationMs = Date.now() - scanStart;
            await recordEvaluation(supabase, {
                user_id: userId,
                watcher_id: watcher.id,
                pair: selectedPair,
                timeframe: selectedTimeframe,
                strategy_mode: executionMode,
                decision_score: decisionResult.decision_score,
                matched_weight: decisionResult.matched_weight,
                possible_weight: decisionResult.possible_weight,
                recommendation: decisionResult.recommendation,
                mandatory_rules_passed: decisionResult.mandatory_rules_passed,
                matched_rules: decisionResult.matched_rules,
                failed_rules: decisionResult.failed_rules,
                gemini_used: geminiCalled,
                gemini_result: geminiTextResult || null,
                trade_sent: false,
                trade_reason: `EXECUTION_FAILED: ${execErr.message}. Fail-closed protection activated.`,
                scan_duration_ms: scanDurationMs,
                gemini_duration_ms: geminiDuration,
                execution_source: brokerExecutionMode,
                decision_snapshot: decisionSnapshot
            });
            return;
        }
        
        console.log(`[${brokerExecutionMode} BROKER] Order Placed: ${brokerOrder.orderId} (Status: ${brokerOrder.status})`);

        const candidateTradeUuid = toValidUuid(brokerOrder.tradeId);
        const candidateTradeId = candidateTradeUuid;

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
            status: (analysis.signal !== 'NO_TRADE' && posSizeResult?.accepted && telegramChatId) ? 'PASS' : (analysis.signal === 'NO_TRADE' ? 'NOT_EVALUATED' : 'REJECT'),
            reasonCode: (analysis.signal !== 'NO_TRADE' && posSizeResult?.accepted && telegramChatId) ? 'TELEGRAM_AUTHORIZED' : 'TELEGRAM_GATE_REJECTED',
            reason: telegramChatId ? 'Telegram alert payload authorized' : 'Telegram chat not connected',
            timestamp: new Date().toISOString()
          }
        ];

        const attribution = resolveAuthoritativeDecision({
          userId,
          watcherId: watcher.id,
          pair: selectedPair,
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

        decisionSnapshot = {
          ...decisionSnapshot,
          attribution
        };

        if (attribution.finalDecision !== 'EXECUTE') {
          console.log(`[Authoritative Decision] Signal suppressed for Watcher ID: ${watcher.id} (${selectedPair}): Final decision is ${attribution.finalDecision} from gate ${attribution.rejectedGate || 'UNKNOWN'}.`);
          analysis.signal = 'NO_TRADE';

          const scanDurationMs = Date.now() - scanStart;
          await recordEvaluation(supabase, {
            user_id: userId,
            watcher_id: watcher.id,
            pair: selectedPair,
            timeframe: selectedTimeframe,
            strategy_mode: executionMode,
            decision_score: decisionResult.decision_score,
            matched_weight: decisionResult.matched_weight,
            possible_weight: decisionResult.possible_weight,
            recommendation: decisionResult.recommendation,
            mandatory_rules_passed: decisionResult.mandatory_rules_passed,
            matched_rules: decisionResult.matched_rules,
            failed_rules: decisionResult.failed_rules,
            gemini_used: geminiCalled,
            gemini_result: geminiTextResult || null,
            trade_sent: false,
            trade_reason: `Authoritative decision rejected by gate ${attribution.rejectedGate}: ${attribution.rejectionReason}`,
            scan_duration_ms: scanDurationMs,
            gemini_duration_ms: geminiDuration,
            execution_source: brokerExecutionMode,
            decision_snapshot: decisionSnapshot
          });

          await supabase
            .from("watchers")
            .update({ 
               last_scan_at: new Date().toISOString(),
               last_analyzed_closed_candle_time: latestClosedCandleTime,
               updated_at: new Date().toISOString()
            })
            .eq("id", watcher.id)
            .eq("status", "active");

          watchersProcessedCount++;
          return;
        }

        // CRITICAL CONCURRENCY GUARD: Re-verify watcher was NOT stopped mid-scan before registering/dispatching signal!
        const preDispatchActiveCheck = await assertWatcherStillActive(supabase, watcher.id);
        if (!preDispatchActiveCheck.active) {
          console.log(`[WATCHER STOPPED MID-SCAN] Aborting signal registration and Telegram alert for watcher ${watcher.id} (status=${preDispatchActiveCheck.currentStatus || 'unknown'}).`);
          skipped.push({ userId, reason: 'Watcher stopped by administrator or user mid-scan' });
          watchersSkippedCount++;
          return;
        }

        let signal: any = null;
        let isRegistered = false;

        if (analysis.signal === 'BUY' || analysis.signal === 'SELL') {
          signalsGeneratedCount++;
          analysis.entryPrice = posSizeResult.entryPrice;
          analysis.stopLoss = posSizeResult.stopLoss;
          analysis.takeProfit = posSizeResult.takeProfit;

          const signalReasoning = Array.isArray(analysis.reasoning) ? analysis.reasoning.join("; ") : (analysis.reasoning || "Strategy criteria matched");
          logWatcherEvent('SIGNAL GENERATED', logCtx, {
            'Direction': analysis.signal,
            'Confidence': `${analysis.confidence}%`,
            'Entry Price': analysis.entryPrice,
            'Stop Loss': analysis.stopLoss,
            'Take Profit': analysis.takeProfit,
            'Reasoning': signalReasoning
          });

          const actualRrVal = posSizeResult?.actualRr;
          const formattedRr = (actualRrVal !== undefined && actualRrVal !== null && !isNaN(actualRrVal) && actualRrVal > 0)
            ? `1:${Number(actualRrVal) % 1 === 0 ? Number(actualRrVal).toFixed(0) : Number(actualRrVal).toFixed(2)}`
            : riskRewardStr;

          signal = {
              pair: mappedSymbol,
              timeframe: selectedTimeframe,
              direction: analysis.signal,
              strategySummary: prefsRecord?.strategy_summary || 'Custom Strategy',
              entryPrice: analysis.entryPrice,
              stopLoss: analysis.stopLoss,
              takeProfit: analysis.takeProfit,
              tp1: analysis.tp1 || analysis.takeProfit,
              tp2: analysis.tp2 || null,
              tp3: analysis.tp3 || null,
              riskRewardRatio: formattedRr,
              confidenceScore: analysis.confidence,
              aiReasoning: analysis.reasoning,
              lotSize: posSizeResult.calculatedLotSize,
              riskAmount: posSizeResult.riskAmount,
              expectedLoss: posSizeResult.expectedLoss,
              lotType: posSizeResult.lotType,
              tradeId: candidateTradeId,
              trade_id: candidateTradeId
          };

          isRegistered = await registerSignal(supabase, watcher, signal);
        } else {
          logWatcherEvent('SIGNAL SKIPPED', logCtx, 'No actionable signal. Setting signal to NO_TRADE.');
          analysis.signal = 'NO_TRADE';
        }

        // Also update last_analyzed_closed_candle_time on watcher
        await supabase
          .from("watchers")
          .update({
             last_analyzed_closed_candle_time: latestClosedCandleTime
          })
          .eq("id", watcher.id)
          .eq("status", "active");

        if (!isRegistered && (analysis.signal !== 'BUY' && analysis.signal !== 'SELL')) {
          logWatcherEvent('SIGNAL REGISTERED', logCtx, 'Failed to register signal or active trade already exists in database');
          
          const scanDurationMs = Date.now() - scanStart;
          await recordEvaluation(supabase, {
            user_id: userId,
            watcher_id: watcher.id,
            pair: selectedPair,
            timeframe: selectedTimeframe,
            strategy_mode: executionMode,
            decision_score: decisionResult.decision_score,
            matched_weight: decisionResult.matched_weight,
            possible_weight: decisionResult.possible_weight,
            recommendation: decisionResult.recommendation,
            mandatory_rules_passed: decisionResult.mandatory_rules_passed,
            matched_rules: decisionResult.matched_rules,
            failed_rules: decisionResult.failed_rules,
            gemini_used: geminiCalled,
            gemini_result: geminiTextResult || null,
            trade_sent: false,
            trade_reason: "Failed to register signal or active trade already exists in database.",
            scan_duration_ms: scanDurationMs,
            gemini_duration_ms: geminiDuration,
            execution_source: brokerExecutionMode,
            decision_snapshot: decisionSnapshot
          });

          return;
        }

        // Send ONE Telegram signal with Signal Deduplication Check
        cronTimer.startStage("Telegram Alert & DB Persistence", watcher.id);
        let alertSent = false;
        let alertReason = "";

        const dedupCheck = checkSignalDeduplication({
          symbol: selectedPair,
          direction: analysis.signal,
          timeframe: selectedTimeframe,
          entryPrice: posSizeResult.entryPrice,
          stopLoss: posSizeResult.stopLoss,
          takeProfit: posSizeResult.takeProfit,
          setupCandleTimestamp: latestClosedCandleTime,
          previousSignal: watcher.last_signal_data || null
        });

        if (dedupCheck.suppressed) {
          alertReason = dedupCheck.reason || "Suppressed by Signal Deduplication";
          if (alertReason.toLowerCase().includes('separation') || alertReason.toLowerCase().includes('15') || alertReason.toLowerCase().includes('time')) {
            signalsSuppressedByMinSeparationCount++;
          } else {
            signalsSuppressedAsDuplicatesCount++;
          }
          logWatcherEvent('Signal Deduplication', logCtx, `Suppressed Telegram alert: ${dedupCheck.reason}`);
        } else if (!telegramChatId) {
          alertSent = false;
          alertReason = 'TELEGRAM_NOT_CONNECTED';
          logWatcherError('SIGNAL REGISTERED', logCtx, 'Telegram alert skipped: user has no connected Telegram account.');
        } else {
          const dispatchRes = await dispatchTradeAlert(telegramChatId, signal, {
            supabase,
            userId,
            watcherId: watcher.id,
            signalId: candidateTradeId,
            tradeId: candidateTradeUuid,
          });
          alertSent = dispatchRes.sent;
          alertReason = dispatchRes.reason;
          if (alertSent) {
            addLog("Telegram Sent", "success");
            telegramMessagesSentCount++;
            logWatcherEvent('SIGNAL REGISTERED', logCtx, {
              'Message Sent': 'YES',
              'Trade ID': candidateTradeId,
              'Telegram Message ID': dispatchRes.messageId || 'N/A',
            });
          } else {
            logWatcherError('SIGNAL REGISTERED', logCtx, `Telegram message blocked or failed: ${alertReason}`);
          }
        }

        // Store PASS/ALERT Sent evaluation record
        const scanDurationMs = Date.now() - scanStart;
        await recordEvaluation(supabase, {
          user_id: userId,
          watcher_id: watcher.id,
          pair: selectedPair,
          timeframe: selectedTimeframe,
          strategy_mode: executionMode,
          decision_score: decisionResult.decision_score,
          matched_weight: decisionResult.matched_weight,
          possible_weight: decisionResult.possible_weight,
          recommendation: decisionResult.recommendation,
          mandatory_rules_passed: decisionResult.mandatory_rules_passed,
          matched_rules: decisionResult.matched_rules,
          failed_rules: decisionResult.failed_rules,
          gemini_used: geminiCalled,
          gemini_result: geminiTextResult || null,
          trade_sent: alertSent,
          trade_reason: alertReason || (alertSent ? "Trade alert sent successfully on Telegram" : "Telegram message failed to send"),
          scan_duration_ms: scanDurationMs,
          gemini_duration_ms: geminiDuration,
          execution_source: brokerExecutionMode,
          decision_snapshot: decisionSnapshot
        });

        // Save active trade state in Supabase:
        // trade_status = 'ACTIVE', active_trade_id = candidateTradeUuid, entry_price, stop_loss, take_profit, direction, opened_at
        logWatcherEvent('ACTIVE UPDATE START', logCtx, `Updating trade_status = ACTIVE with trade_id: ${candidateTradeUuid}`);

        // Automatically track newly generated signal into Signal Backtesting database
        try {
          await recordFutureSignalGenerated(supabase, {
            userId,
            watcherId: watcher.id,
            tradeId: candidateTradeUuid || candidateTradeId,
            signalId: candidateTradeId,
            symbol: selectedPair,
            timeframe: selectedTimeframe,
            direction: analysis.signal,
            entryPrice: analysis.entryPrice,
            stopLoss: analysis.stopLoss,
            takeProfit: analysis.takeProfit,
            tp1: analysis.tp1 || analysis.takeProfit,
            tp2: analysis.tp2 || null,
            tp3: analysis.tp3 || null,
            lotSize: posSizeResult?.calculatedLotSize ?? null,
            riskAmount: posSizeResult?.riskAmount ?? null,
            expectedLoss: posSizeResult?.expectedLoss ?? null,
            expectedRr: posSizeResult?.actualRr ?? riskRewardStr,
            confidence: analysis.confidence,
            strategy: prefsRecord?.strategy_summary || 'Custom Strategy',
            strategySummary: prefsRecord?.strategy_summary || 'Custom Strategy',
            timestamp: new Date().toISOString(),
            rawSignal: signal
          });
        } catch (trackerErr: any) {
          console.warn('[Future Signal Tracker] Notice tracking future signal in cron:', trackerErr?.message);
        }
        
        let activePayload: any = { 
          trade_status: 'ACTIVE',
          active_trade_id: candidateTradeUuid,
          entry_price: analysis.entryPrice,
          stop_loss: analysis.stopLoss,
          take_profit: analysis.takeProfit,
          direction: analysis.signal,
          lot_size: posSizeResult?.calculatedLotSize ?? null,
          expected_loss: posSizeResult?.expectedLoss ?? null,
          risk_amount: posSizeResult?.riskAmount ?? null,
          contract_size: posSizeResult?.contractSize ?? null,
          last_signal_data: signal ?? null,
          ...(currentZone && !isTerminalZoneStatus(currentZone.status) ? { zone_status: 'CONFIRMED' } : {}),
          opened_at: new Date().toISOString(),
          closed_at: null,
          cooldown_until: null,
          last_scan_at: new Date().toISOString(),
          updated_at: new Date().toISOString()
        };

        let { data: activeUpdateRows, error: activeUpdateErr } = await supabase
          .from("watchers")
          .update(activePayload)
          .eq("id", watcher.id)
          .eq("status", "active")
          .select();

        // Fallback 0: If optional position sizing / last_signal_data columns are not yet migrated, retry without them
        if (
          activeUpdateErr &&
          (activeUpdateErr.message?.includes('lot_size') ||
            activeUpdateErr.message?.includes('expected_loss') ||
            activeUpdateErr.message?.includes('risk_amount') ||
            activeUpdateErr.message?.includes('contract_size') ||
            activeUpdateErr.message?.includes('last_signal_data'))
        ) {
          delete activePayload.lot_size;
          delete activePayload.expected_loss;
          delete activePayload.risk_amount;
          delete activePayload.contract_size;
          delete activePayload.last_signal_data;
          const fallbackRes = await supabase
            .from("watchers")
            .update(activePayload)
            .eq("id", watcher.id)
            .eq("status", "active")
            .select();
          activeUpdateRows = fallbackRes.data;
          activeUpdateErr = fallbackRes.error;
        }

        // Fallback 1: If zone_status column is rejected by schema, retry without it
        if (activeUpdateErr && activeUpdateErr.message?.includes('zone_status')) {
          delete activePayload.zone_status;
          const fallbackRes = await supabase
            .from("watchers")
            .update(activePayload)
            .eq("id", watcher.id)
            .eq("status", "active")
            .select();
          activeUpdateRows = fallbackRes.data;
          activeUpdateErr = fallbackRes.error;
        }

        // Fallback 2: If active_trade_id column is rejected (e.g. type mismatch or missing), retry without it
        if (activeUpdateErr && (activeUpdateErr.code === '22P02' || activeUpdateErr.message?.includes('active_trade_id'))) {
          console.warn(`[ACTIVE UPDATE WARNING] Retrying without active_trade_id for Watcher ID: ${watcher.id}:`, activeUpdateErr.message);
          delete activePayload.active_trade_id;
          const fallbackRes = await supabase
            .from("watchers")
            .update(activePayload)
            .eq("id", watcher.id)
            .eq("status", "active")
            .select();
          activeUpdateRows = fallbackRes.data;
          activeUpdateErr = fallbackRes.error;
        }

        // Fallback 3: Minimal essential active payload to guarantee trade_status = 'ACTIVE'
        if (activeUpdateErr) {
          console.error(`[ACTIVE UPDATE CRITICAL] Retrying with minimal active payload for Watcher ID: ${watcher.id}:`, activeUpdateErr.message);
          const minPayload = {
            trade_status: 'ACTIVE',
            entry_price: analysis.entryPrice,
            stop_loss: analysis.stopLoss,
            take_profit: analysis.takeProfit,
            direction: analysis.signal,
            opened_at: new Date().toISOString(),
            last_scan_at: new Date().toISOString(),
            updated_at: new Date().toISOString()
          };
          const fallbackRes = await supabase
            .from("watchers")
            .update(minPayload)
            .eq("id", watcher.id)
            .eq("status", "active")
            .select();
          activeUpdateRows = fallbackRes.data;
          activeUpdateErr = fallbackRes.error;
        }

        const dbUpdateActiveSucceeded = !activeUpdateErr && activeUpdateRows && activeUpdateRows.length > 0;

        if (dbUpdateActiveSucceeded) {
          logWatcherEvent('ACTIVE UPDATE SUCCESS', logCtx, 'Watcher successfully updated to trade_status = ACTIVE in Supabase.');
        } else {
          logWatcherError('ACTIVE UPDATE FAILED', logCtx, activeUpdateErr?.message || 'No rows returned from update');
        }

        addLog("Scan Completed", "success");
        await logCronBranch('SIGNAL_SENT', analysis.signal || 'NO_TRADE', {
          rejectionReason: alertSent ? null : (alertReason || null),
          finalSignal: analysis.signal,
          decisionScore: decisionResult.decision_score,
          status: 'success',
          logs: executionLogs
        });

        watchersProcessedCount++;
        isWatcherSkipped = false;
        results.push({ userId, symbol, tradeStatus: 'ACTIVE', signalsFound: 1, signalsSent: alertSent ? 1 : 0 });
      } catch (err: any) {
        const fallbackCtx: WatcherLogContext = typeof logCtx !== 'undefined' ? logCtx : await resolveWatcherUserContext(supabase, watcher);
        logWatcherError('WATCHER ERROR', fallbackCtx, err);
        await logCronBranch('ERROR', 'ERROR', {
          rejectionReason: sanitizeErrorMessage(err, 'Unknown error'),
          finalSignal: 'NO_TRADE',
          status: 'error',
          logs: executionLogs
        });
        errors.push({ userId, error: sanitizeErrorMessage(err, 'Unknown error') });
        watchersSkippedCount++;
      }
      } finally {
        if (dailyLossReservationToken) {
          try {
            await releaseDailyLossTradeSlot({
              supabase,
              userId,
              accountScope: dailyLossAccountScope,
              reservationToken: dailyLossReservationToken
            });
          } catch {
            // non-fatal release
          }
        }
        if (propFirmReservationToken) {
          try {
            await releasePropFirmRiskSlot({
              supabase,
              userId,
              reservationToken: propFirmReservationToken
            });
          } catch {
            // non-fatal release
          }
        }
        cronTimer.endWatcher(isWatcherSkipped, watcher?.id);
      }
    }

    // Parallelized processing with concurrency control & per-watcher error isolation
    const executionId = `cron-exec-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    let watchersSucceededCount = 0;
    let watchersFailedCount = 0;

    const CONCURRENCY_LIMIT = 10;
    await processWithConcurrency(watchers, CONCURRENCY_LIMIT, async (watcher) => {
      if (!hasProcessingTimeRemaining()) {
        if (!earlyExit) {
          console.warn(`[CRON ${executionId} DEADLINE] Global processing deadline reached (${Date.now() - cronStartedAt}ms elapsed / ${PROCESSING_DEADLINE_MS}ms budget). Halting watcher loop.`);
          earlyExit = true;
          earlyExitReason = "PROCESSING_DEADLINE";
          cronTimer.markEarlyExit();
        }
        return;
      }
      try {
        await processSingleWatcher(watcher, brokerAccount);
        watchersSucceededCount++;
      } catch (watcherErr: any) {
        watchersFailedCount++;
        const errName = watcherErr?.name || 'Error';
        const errMsg = sanitizeErrorMessage(watcherErr?.message || String(watcherErr));
        const dbCode = watcherErr?.code || watcherErr?.status || 'UNKNOWN';
        console.error(`[CRON ${executionId} WATCHER FAILURE] ExecutionID: ${executionId} | Stage: WATCHER_PROCESSING | WatcherID: ${watcher?.id || 'unknown'} | ErrorName: ${errName} | ErrorMessage: ${errMsg} | DBCode: ${dbCode}`);
        errors.push({
          executionId,
          watcherId: watcher?.id || 'unknown',
          userId: watcher?.user_id || 'unknown',
          errorName: errName,
          errorMessage: errMsg,
          dbCode
        });
      }
    });

    const totalTime = Date.now() - startTime;
    const maxWatcherDuration = cronTimer.getMaxWatcherDurationMs();
    const avgWatcherDuration = cronTimer.getAvgWatcherDurationMs();

    console.log(`\n==================================================`);
    if (isDebugMode()) {
      console.log(`[CRON DIAGNOSTICS]`);
      console.log(`Watchers Discovered: ${watchersDiscoveredCount}`);
      console.log(`Watchers Eligible: ${watchersEligibleCount}`);
      console.log(`Watchers Processed: ${watchersProcessedCount}`);
      console.log(`Watchers Skipped: ${watchersSkippedCount}`);
      console.log(`Watchers Skipped By Deadline: ${watchersSkippedByDeadlineCount}`);
      console.log(`Watchers Skipped By Gemini Timeout: ${watchersSkippedByGeminiTimeoutCount}`);
      console.log(`Watchers Skipped By Gemini 429: ${watchersSkippedByGemini429Count}`);
      console.log(`Watchers Skipped By Gemini 503: ${watchersSkippedByGemini503Count}`);
      console.log(`Gemini Calls Executed: ${geminiCallsExecutedCount}`);
      console.log(`Gemini Calls Retried: ${geminiCallsRetriedCount}`);
      console.log(`Gemini Calls Timed Out: ${geminiCallsTimedOutCount}`);
      console.log(`Gemini Calls Quota Exhausted: ${geminiCallsQuotaExhaustedCount}`);
      console.log(`Gemini Calls Temporarily Failed: ${geminiCallsTemporarilyFailedCount}`);
      console.log(`Maximum Watcher Duration: ${maxWatcherDuration}ms`);
      console.log(`Average Watcher Duration: ${avgWatcherDuration}ms`);
      console.log(`Total Cron Duration: ${totalTime}ms`);
      console.log(`==================================================\n`);

      console.log(`\n==================================================`);
      console.log(`[TWELVE DATA API USAGE AUDIT & METRICS]`);
      console.log(`Total Requests: ${totalTwelveDataRequests}`);
      console.log(`Unique Keys: ${uniqueMarketDataKeysInCron.size}`);
      console.log(`Cache Hits: ${twelveDataCacheHitsInCron}`);
      console.log(`Request Deduplications: ${twelveDataDeduplicationsInCron}`);
      console.log(`Requests Saved: ${requestsSavedThroughCachingCount}`);
      console.log(`Rate Limited: ${watchersSkippedDueToRateLimitCount}`);
      console.log(`Timeouts: ${twelveDataTimeoutsInCron}`);
      console.log(`Invalid Responses: ${twelveDataInvalidResponsesInCron}`);
      console.log(`Stale Data Skips: ${twelveDataStaleDataSkipsInCron}`);
      console.log(`==================================================\n`);

      console.log(`\n========== GEMINI HEALTH & DIAGNOSTICS ==========`);
      console.log(`Watchers Ready: ${watchersReadyCount}`);
      console.log(`Waiting For Quota: ${quotaWaitCount}`);
      console.log(`Invalid Keys: ${invalidKeyCount}`);
      console.log(`Temporary Errors (503): ${tempErrorCount}`);
      console.log(`Timeouts: ${geminiTimeoutsCount}`);
      console.log(`Quota Errors (429): ${geminiQuotaErrorsCount}`);
      console.log(`Skipped Due To Quota: ${skippedDueToQuotaCount}`);
      console.log(`Filtered By Deterministic Pre-Filter: ${watchersFilteredByDeterministicGateCount}`);
      console.log(`Gemini Calls Executed: ${geminiCallsExecutedCount}`);
      console.log(`Gemini Calls Retried: ${geminiCallsRetriedCount}`);
      console.log(`Gemini Calls Saved: ${geminiCallsSavedCount}`);
      console.log(`Gemini Calls Saved By Pre-Filter: ${geminiCallsSavedByPreFilterCount}`);
      console.log(`=================================================\n`);
    }

    console.log(`[CRON] END | duration=${totalTime}ms | processed=${watchersProcessedCount} | skipped=${watchersSkippedCount} | signals=${telegramMessagesSentCount} | errors=${errors.length}`);

    if (hasProcessingTimeRemaining()) {
      try {
        await supabase.from('system_health_logs').insert({
          service: 'Cron',
          status: 'healthy',
          latency_ms: Date.now() - startTime,
          message: `Cron execution completed. Processed: ${watchersProcessedCount}`
        });
      } catch {
        // ignore logging failure
      }
    }

    await recordCronExecutionOutcome({
      supabase,
      durationMs: totalTime,
      earlyExit,
      earlyExitReason,
      watchersDiscovered: watchersDiscoveredCount,
      watchersProcessed: watchersProcessedCount,
      watchersSkippedByDeadline: watchersSkippedByDeadlineCount,
      watchersSkippedDueToRateLimit: watchersSkippedDueToRateLimitCount,
      watchersFailedCount: watchersFailedCount + errors.length,
    });

    if (hasProcessingTimeRemaining()) {
      await drainMonitoringOutbox(supabase, { maxBatch: 5 });
    }

    // Cleanup execution logs older than 14 days so one high-frequency user never evicts another user's recent logs
    if (hasProcessingTimeRemaining()) {
      try {
        const retentionCutoffIso = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000).toISOString();
        await supabase
          .from('execution_logs')
          .delete()
          .lt('run_time', retentionCutoffIso);
      } catch (e) {
        console.error("Failed to cleanup old logs:", e);
      }
    }

    cronTimer.printSummary();

    return res.status(200).json({
      success: true,
      earlyExit,
      reason: earlyExit ? (earlyExitReason || "PROCESSING_DEADLINE") : "COMPLETED",
      watchersDiscovered: watchersDiscoveredCount,
      watchersProcessed: watchersProcessedCount,
      watchersSkipped: watchersSkippedCount,
      watchersSkippedWeekend: watchersSkippedWeekendCount,
      geminiCallsExecuted: geminiCallsExecutedCount,
      geminiTimeouts: geminiTimeoutsCount,
      gemini503Errors: geminiCalls503Count,
      geminiQuotaErrors: geminiQuotaErrorsCount,
      geminiCircuitBreakerTriggered: geminiTemporarilyUnavailable,
      twelveDataRequests: twelveDataRequestsInCron,
      twelveDataCacheHits: twelveDataCacheHitsInCron,
      durationMs: totalTime,
      processed: watchersProcessedCount,
      signalsSent: telegramMessagesSentCount,
      diagnostics: {
        watchersDiscovered: watchersDiscoveredCount,
        watchersDue: watchersDueCount,
        watchersEligible: watchersEligibleCount,
        watchersProcessed: watchersProcessedCount,
        watchersSkipped: watchersSkippedCount,
        watchersSkippedWeekend: watchersSkippedWeekendCount,
        watchersSkippedByDeadline: watchersSkippedByDeadlineCount,
        watchersSkippedByGeminiTimeout: watchersSkippedByGeminiTimeoutCount,
        watchersSkippedByGemini429: watchersSkippedByGemini429Count,
        watchersSkippedByGemini503: watchersSkippedByGemini503Count,
        watchersSkippedByUserCooldown: watchersSkippedByUserCooldownCount,
        watchersSkippedBecauseNoNewCandle: watchersSkippedBecauseNoNewCandleCount,
        geminiCallsExecuted: geminiCallsExecutedCount,
        successfulGeminiExecutions: successfulGeminiExecutionsCount,
        geminiCallsTimedOut: geminiCallsTimedOutCount,
        geminiCalls503: geminiCalls503Count,
        geminiCallsRetried: geminiCallsRetriedCount,
        geminiQuotaErrors: geminiQuotaErrorsCount,
        geminiCallsDeduplicated: geminiCallsDeduplicatedCount,
        geminiCircuitBreakerActive: geminiTemporarilyUnavailable,
        signalsGenerated: signalsGeneratedCount,
        signalsSuppressedAsDuplicates: signalsSuppressedAsDuplicatesCount,
        signalsSuppressedByMinSeparation: signalsSuppressedByMinSeparationCount,
        maximumWatcherDurationMs: maxWatcherDuration,
        averageWatcherDurationMs: avgWatcherDuration,
        totalCronDurationMs: totalTime
      },
      twelveDataMetrics: {
        totalRequests: twelveDataRequestsInCron,
        cacheHits: twelveDataCacheHitsInCron,
        savedThroughCaching: twelveDataCacheHitsInCron,
        globalTotalRequests: getMarketDataStats().requests,
        globalCacheHits: getMarketDataStats().cacheHits,
        globalSavedThroughCaching: getMarketDataStats().requestsSaved,
        skippedDueToRateLimit: watchersSkippedDueToRateLimitCount,
        creditsUsed: getMarketDataStats().creditsUsed,
        creditsRemaining: getMarketDataStats().creditsRemaining,
        currentMinuteUsage: getMarketDataStats().currentMinuteUsage,
        status: getMarketDataStats().status
      },
      geminiHealth: {
        watchersReady: watchersReadyCount,
        waitingForQuota: quotaWaitCount,
        invalidKeys: invalidKeyCount,
        permissionErrors: permissionErrorCount,
        invalidRequests: invalidRequestCount,
        temporaryErrors: tempErrorCount,
        timeouts: geminiTimeoutsCount,
        gemini503Errors: gemini503Count,
        gemini504Errors: gemini504Count,
        quotaErrors: geminiQuotaErrorsCount,
        skippedDueToQuota: skippedDueToQuotaCount,
        geminiCallsExecuted: geminiCallsExecutedCount,
        geminiCallsRetried: geminiCallsRetriedCount,
        geminiCallsSaved: geminiCallsSavedCount,
        geminiCallsSavedByPreFilter: geminiCallsSavedByPreFilterCount,
        watchersFilteredByDeterministicGate: watchersFilteredByDeterministicGateCount,
        successfulExecutions: successfulGeminiExecutionsCount,
        watchersSkippedByGeminiFailure: watchersSkippedByGeminiFailureCount,
        circuitBreakerActive: geminiTemporarilyUnavailable
      },
      executionTimeMs: totalTime
    });

  } catch (err: any) {
    const safeMsg = sanitizeErrorMessage(err);
    console.error("[CRON FATAL]", safeMsg);
    try {
      await recordCronExecutionOutcome({
        supabase: supabaseOverride,
        durationMs: 0,
        fatalError: err,
      });
    } catch {
      // non-fatal
    }
    return res.status(500).json({ 
      success: false, 
      error: safeMsg
    });
  }
}

