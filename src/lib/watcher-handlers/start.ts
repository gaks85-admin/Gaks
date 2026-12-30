import { createClient } from '@supabase/supabase-js';
import { randomUUID } from 'crypto';
import { generateStrategySummary } from '../strategy-summarizer.js';
import { resolveUserGeminiKey } from '../gemini-key-resolver.js';
import { timeframeToMinutes } from '../timeframe.js';
import { defaultMarketDataService } from '../market-data-service.js';
import { getMarketSchedule } from '../market-hours.js';
import { toCanonicalSymbol, toDisplaySymbol } from '../market-data-gateway.js';
import { compileStrategy } from '../strategy-compiler.js';
import { extractMarketStructure } from '../market-structure-engine.js';
import { resolveHigherTimeframeTrend } from '../htf-trend-engine.js';
import { identifyMarkedZone, identifySupplyAndDemandZones, attachZoneDiscoveryContext, normalizeCandleTimestamp } from '../zone-engine.js';
import { persistDiscoveredZones, ensureDeterministicZoneKey } from '../market-zones-repository.js';
import { redactSecretsInText, sanitizeErrorMessage, sanitizeObjectForLog } from '../secret-sanitizer.js';
import {
  formatSpreadNumber,
  normalizeSpreadProtectionSettings,
  resolveEffectiveMaxSpread,
  tryGetSpreadUnitSpec
} from '../spread-units.js';
import { resolveAuthoritativeAccountConfig } from '../account-config-resolver.js';
import { evaluateAndEnforceDailyLossGate } from '../daily-loss-guard.js';
import { parseZoneBoundaryModeFromPrefs } from '../zone-settings.js';
import { verifyAdminAuth } from '../auth-admin.js';
import { applyStrictCorsHeaders } from '../security-http.js';

/**
 * Self-contained Supabase client initialization.
 */
const getSupabase = () => {
  const url = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || "";
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
  const fallbackKey = process.env.NODE_ENV === 'production' ? '' : (process.env.VITE_SUPABASE_ANON_KEY || "");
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
      console.error(`Telegram sendMessage failed with status ${response.status}:`, redactSecretsInText(await response.text()));
      return false;
    }
    return true;
  } catch (err) {
    console.error("Error sending Telegram message:", sanitizeErrorMessage(err));
    return false;
  }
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

function extractActiveStrategyDetails(strategyText: string) {
  const DEFAULT_STRATEGY_NAME = 'Gaks AI Default Strategy';
  const DEFAULT_STRATEGY_UUID = '00000000-0000-0000-0000-000000000000';
  const LEGACY_CUSTOM_STRATEGY_UUID = '11111111-1111-1111-1111-111111111111';

  if (!strategyText || !strategyText.trim()) {
    return { id: DEFAULT_STRATEGY_UUID, name: DEFAULT_STRATEGY_NAME, text: DEFAULT_STRATEGY_TEXT, isDefault: true };
  }
  const defaultTemplate = `• Entry conditions
• Confirmation indicators
• Exit & stop-loss logic
• Risk management rules`;
  if (strategyText.trim() === defaultTemplate.trim()) {
    return { id: DEFAULT_STRATEGY_UUID, name: DEFAULT_STRATEGY_NAME, text: DEFAULT_STRATEGY_TEXT, isDefault: true };
  }

  try {
    const parsed = JSON.parse(strategyText);
    if (parsed && typeof parsed === 'object' && Array.isArray(parsed.strategies)) {
      const active = parsed.strategies.find((s: any) => {
        if (parsed.activeId === 'default' || parsed.activeId === DEFAULT_STRATEGY_UUID) {
          return s.id === 'default' || s.id === DEFAULT_STRATEGY_UUID || s.isDefault;
        }
        return s.id === parsed.activeId;
      }) || parsed.strategies[0];

      let finalId = active ? active.id : DEFAULT_STRATEGY_UUID;
      if (finalId === 'default') {
        finalId = DEFAULT_STRATEGY_UUID;
      } else if (finalId === '11111111-1111-1111-1111-111111111111') {
        finalId = LEGACY_CUSTOM_STRATEGY_UUID;
      }

      return {
        id: finalId,
        name: active ? (active.name || DEFAULT_STRATEGY_NAME) : DEFAULT_STRATEGY_NAME,
        text: active ? (active.text || DEFAULT_STRATEGY_TEXT) : DEFAULT_STRATEGY_TEXT,
        isDefault: active ? !!active.isDefault : true
      };
    }
  } catch (e) {
    // Not JSON, return legacy custom
  }
  return { id: LEGACY_CUSTOM_STRATEGY_UUID, name: 'Legacy Custom Strategy', text: strategyText, isDefault: false };
}

export default async function handler(req: any, res: any, supabaseOverride?: any) {
  applyStrictCorsHeaders(req, res, "POST, OPTIONS");

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  let supabase = supabaseOverride || getSupabase();

  const requestedUserId = typeof req.body?.userId === 'string' ? req.body.userId.trim() : '';
  let selectedPair = req.body?.selectedPair;
  let selectedTimeframe = req.body?.selectedTimeframe;

  if (req.method !== 'POST') {
    console.log("[Watcher Activation] FAILED at Step 0:", {
      step: 0,
      reason: 'Method Not Allowed',
      selected_pair: selectedPair,
      selected_timeframe: selectedTimeframe
    });
    return res.status(405).json({ success: false, error: 'Method Not Allowed' });
  }

  // 1. Verify the user is authenticated cryptographically (never trust raw body.userId)
  const authHeader = req.headers?.authorization || req.headers?.Authorization || '';
  const tokenHeader = authHeader.startsWith('Bearer ') ? authHeader.substring(7).trim() : authHeader.trim();
  let authenticatedUserId: string | null = null;

  if (tokenHeader) {
    try {
      console.log("[Watcher Start] Validating auth token...");
      const { data: { user }, error: authError } = await supabase.auth.getUser(tokenHeader);
      if (authError || !user) {
        console.warn("[Watcher Start] Bearer token auth validation failed:", authError?.message);
      } else {
        console.log("[Watcher Start] Auth success. User ID:", user.id);
        authenticatedUserId = user.id;
      }
    } catch (err: any) {
      console.warn("[Watcher Start] Bearer token verification error:", err.message);
    }
  }

  if (!authenticatedUserId) {
    console.log("[Watcher Activation] FAILED at Step 1:", {
      step: 1,
      reason: "Authentication failed. You must be authenticated to start the AI Market Watcher.",
      selected_pair: selectedPair,
      selected_timeframe: selectedTimeframe
    });
    return res.status(401).json({
      success: false,
      error: "Authentication failed. You must be authenticated to start the AI Market Watcher."
    });
  }

  let userId = authenticatedUserId;
  if (requestedUserId && requestedUserId !== authenticatedUserId) {
    const adminCheck = await verifyAdminAuth(req, supabase);
    if (!adminCheck.isAdmin) {
      return res.status(403).json({
        success: false,
        error: "Forbidden: Cannot start a Market Watcher for another user."
      });
    }
    userId = requestedUserId;
  }
  
  if (!selectedPair) {
    console.log("[Watcher Activation] FAILED at Step 2:", {
      step: 2,
      reason: "Please select a trading pair to monitor before activating the Market Watcher.",
      user_id: userId,
      selected_pair: selectedPair,
      selected_timeframe: selectedTimeframe
    });
    return res.status(400).json({
      success: false,
      error: "Please select a trading pair to monitor before activating the Market Watcher."
    });
  }

  // Validate if symbol is supported before proceeding (Fully Dynamic)
  const isSupportedSymbol = (sym: string): boolean => {
    if (!sym) return false;
    const normalized = sym.toUpperCase().trim().replace(/[-_\s/]/g, "");
    // Dynamically accept any valid 2 to 12 character alphanumeric financial ticker symbol
    return /^[A-Z0-9]{2,12}$/.test(normalized);
  };

  if (!isSupportedSymbol(selectedPair)) {
    console.log("[Watcher Activation] FAILED at Step 3:", {
      step: 3,
      reason: `Symbol "${selectedPair}" is invalid.`,
      user_id: userId,
      selected_pair: selectedPair,
      selected_timeframe: selectedTimeframe
    });
    return res.status(400).json({
      success: false,
      error: `Symbol "${selectedPair}" is invalid. Please enter a valid trading symbol (e.g., USDCAD, AUDUSD, AUDCAD, EURUSD, US30).`
    });
  }

  let telegramChatId: string | null = null;

  try {
    console.log(`[Watcher Start] Verifying requirements for authenticated user: ${userId}`);

    // 2. Retrieve the authenticated user's profile
    console.log("[Watcher Start] Fetching user profile...");
    const { data: profile, error: profileError } = await supabase
      .from("profiles")
      .select("*")
      .eq("id", userId)
      .maybeSingle();

    if (profileError) {
      console.warn("[Watcher Start] Profile query warning:", profileError.message);
    }
    console.log("[Watcher Start] Profile result:", JSON.stringify(sanitizeObjectForLog(profile), null, 2));

    // 3. Verify Telegram is connected by checking the telegram_connections table
    console.log("[Watcher Start] Checking telegram connection...");
    let { data: telegramConn, error: telegramError } = await supabase
      .from("telegram_connections")
      .select("*")
      .eq("user_id", userId)
      .maybeSingle();

    if (!telegramConn) {
      console.log("[Watcher Start] No telegram connection found. Auto-creating row...");
      const { data: newConn, error: insertError } = await supabase
        .from("telegram_connections")
        .insert({ user_id: userId, connected: false, connection_token: randomUUID(), created_at: new Date().toISOString(), updated_at: new Date().toISOString() })
        .select()
        .single();
      
      if (insertError) {
        console.error("[Watcher Start] Failed to create telegram_connections row:", redactSecretsInText(insertError.message));
      } else {
        console.log("[Watcher Start] Auto-created telegram connection row:", JSON.stringify({
          id: newConn?.id,
          user_id: newConn?.user_id,
          connected: newConn?.connected,
          hasChatId: Boolean(newConn?.telegram_chat_id)
        }));
        telegramConn = newConn;
      }
    } else {
      console.log("[Watcher Start] Existing telegram connection found:", JSON.stringify({
        id: telegramConn?.id,
        user_id: telegramConn?.user_id,
        connected: telegramConn?.connected,
        hasChatId: Boolean(telegramConn?.telegram_chat_id)
      }));
    }

    if (telegramError && !telegramConn) {
      console.warn("[Watcher Start] Telegram connection lookup error:", telegramError.message);
    }

    telegramChatId = telegramConn?.telegram_chat_id || null;

    if (!telegramConn || !telegramConn.connected || !telegramChatId) {
      console.log("[Watcher Start] Termination: Telegram not connected or missing chatId.");
      console.log("[Watcher Activation] FAILED at Step 4:", {
        step: 4,
        reason: "Telegram is not connected. Please connect your Telegram account first under Gaks AI Settings.",
        user_id: userId,
        selected_pair: selectedPair,
        selected_timeframe: selectedTimeframe
      });
      return res.status(400).json({
        success: false,
        error: "Telegram is not connected. Please connect your Telegram account first under Gaks AI Settings."
      });
    }

    // 4. Verify the user has saved a Gemini API key using authoritative resolveUserGeminiKey
    console.log("[Watcher] Logged in user:", userId);
    console.log("[Watcher] userId:", userId);
    console.log("[Watcher] selectedPair:", selectedPair);
    console.log("[Watcher] selectedTimeframe:", selectedTimeframe);

    const keyRes = await resolveUserGeminiKey(supabase, userId, 'watcher-start', { pair: selectedPair, timeframe: selectedTimeframe });

    if (!keyRes.keyPresent || !keyRes.apiKey) {
      const errReason = "Gemini API key is required to activate Market Watcher. Please configure your Gemini API key under Settings.";

      console.log("[Watcher Start] Termination: Gemini API key lookup failed or key missing.");

      const failedStepLog = {
        step: 5,
        reason: errReason,
        keyStatus: keyRes.status,
        user_id: userId,
        selected_pair: selectedPair,
        selected_timeframe: selectedTimeframe
      };

      console.log("[Watcher Activation] FAILED at Step 5:", failedStepLog);

      await sendTelegramMessage(
        telegramChatId, 
        `❌ *Market Watcher Activation Failed*\n\nStep 5 Error: ${errReason}`
      );

      return res.status(400).json({
        success: false,
        error: errReason,
        step: 5,
        failedAtStep: "Step 5",
        user_id: userId,
        selected_pair: selectedPair,
        selected_timeframe: selectedTimeframe
      });
    }

    const resolvedGeminiApiKey = keyRes.apiKey;

    // 5 & 6. Verify Strategy Playbook and Risk settings exist
    console.log("[Watcher Start] Fetching trading preferences...");
    const { data: prefsRecord, error: prefsError } = await supabase
      .from("trading_preferences")
      .select("*")
      .eq("user_id", userId)
      .maybeSingle();

    if (prefsError) {
      console.warn("[Watcher Start] Trading preferences query error:", sanitizeErrorMessage(prefsError));
    }
    console.log("[Watcher Start] Trading preferences loaded:", {
      found: Boolean(prefsRecord),
      accountType: prefsRecord?.account_type || null,
      hasStrategy: Boolean(prefsRecord?.strategy_text),
    });

    const spreadSettings = normalizeSpreadProtectionSettings(prefsRecord);
    const pairUnitSpec = tryGetSpreadUnitSpec(selectedPair);
    const effectiveSpreadPolicy = pairUnitSpec
      ? resolveEffectiveMaxSpread(selectedPair, spreadSettings)
      : null;
    if (effectiveSpreadPolicy) {
      console.log(
        `[Watcher Start] High Spread Protection: ${spreadSettings.enabled ? 'ENABLED' : 'DISABLED'} | Max Allowed (${effectiveSpreadPolicy.unitSpec.canonicalSymbol}): ${formatSpreadNumber(effectiveSpreadPolicy.maxAllowedSpread)} ${effectiveSpreadPolicy.unitSpec.unitLabel}${effectiveSpreadPolicy.usedSymbolSpecificLimit ? ' (symbol override)' : ' (default limit)'}`
      );
    } else {
      console.warn(
        `[Watcher Start] High Spread Protection: ${spreadSettings.enabled ? 'ENABLED' : 'DISABLED'} | Unrecognized spread unit for ${selectedPair} (entries will remain blocked until instrument precision is established).`
      );
    }

    const strategyDetails = extractActiveStrategyDetails(prefsRecord?.strategy_text || '');
    const activeStrategyText = strategyDetails.text;
    console.log("[Watcher Start] Strategy extracted:", strategyDetails.name, "ID:", strategyDetails.id);

    if (!activeStrategyText.trim()) {
      console.log("[Watcher Start] Termination: Strategy text is empty.");
      await sendTelegramMessage(telegramChatId, "❌ *Market Watcher Activation Failed*\n\nReason: Active trading strategy is empty. Please configure your strategy first.");
      console.log("[Watcher Activation] FAILED at Step 6:", {
        step: 6,
        reason: "Active trading strategy is empty. Please configure your strategy first.",
        user_id: userId,
        selected_pair: selectedPair,
        selected_timeframe: selectedTimeframe
      });
      return res.status(400).json({
        success: false,
        error: "Active trading strategy is empty. Please configure your strategy first."
      });
    }

    // Ensure strategy_summary is populated if missing
    if (!prefsRecord?.strategy_summary || !prefsRecord.strategy_summary.trim()) {
      try {
        const summary = await generateStrategySummary(activeStrategyText, {
          apiKey: resolvedGeminiApiKey,
          userId,
          supabase,
          keySource: keyRes.keySource,
          watcherId: 'watcher-start'
        });
        const { error: sumErrUpdate } = await supabase
          .from("trading_preferences")
          .update({ strategy_summary: summary, updated_at: new Date().toISOString() })
          .eq("user_id", userId);
        if (sumErrUpdate) {
          console.warn("[Watcher Start] Notice: Could not write strategy_summary to DB (column may not exist yet):", sumErrUpdate.message);
        } else {
          console.log("[Watcher Start] Populated strategy_summary:", summary);
        }
      } catch (sumErr: any) {
        const safeSumErr = sanitizeErrorMessage(sumErr);
        console.error("[Watcher Start] Failed to populate strategy_summary:", safeSumErr);
        if (sumErr.errorType === 'INVALID_CREDENTIALS' || sumErr.errorType === 'QUOTA_EXHAUSTED' || sumErr.errorType === 'PERMISSION_ERROR') {
          return res.status(400).json({
            success: false,
            error: `Gemini API Error (${sumErr.errorType}): ${safeSumErr}`,
            errorType: sumErr.errorType,
            failedAtStep: "Strategy Summarizer"
          });
        }
      }
    }

    const accountConfig = await resolveAuthoritativeAccountConfig({
      userId,
      prefsRecord: prefsError ? undefined : (prefsRecord ?? null),
      prefsFetchError: prefsError ? prefsError.message : null,
      supabase
    });

    const riskReward = prefsRecord?.risk_reward || accountConfig.riskRewardStr || '';
    if (!accountConfig.valid || (accountConfig.accountType === 'personal' && !String(prefsRecord?.risk_reward || '').trim())) {
      const configErrMsg = !accountConfig.valid
        ? (accountConfig.errorMessage || "Account risk configuration is incomplete. Please configure your Strategy & Account settings first.")
        : "Risk settings are incomplete. Please define and save your Preferred Risk and Risk:Reward Ratio under the Risk & Sizing section first.";
      console.log(`[Watcher Start] Termination: Account/Risk configuration invalid (${accountConfig.errorCode || 'MISSING_RISK_REWARD'}).`);
      await sendTelegramMessage(telegramChatId, `❌ *Market Watcher Activation Failed*\n\nReason: ${configErrMsg}`);
      console.log("[Watcher Activation] FAILED at Step 7:", {
        step: 7,
        reason: configErrMsg,
        errorCode: accountConfig.errorCode || 'INCOMPLETE_RISK_SETTINGS',
        user_id: userId,
        selected_pair: selectedPair,
        selected_timeframe: selectedTimeframe
      });
      return res.status(400).json({
        success: false,
        errorCode: accountConfig.errorCode || 'INCOMPLETE_RISK_SETTINGS',
        error: configErrMsg
      });
    }

    // Limit standard users to only one active watcher, while allowing unlimited active watchers for verified admins.
    const adminAuthCheck = await verifyAdminAuth(req, supabase);
    const userRole = adminAuthCheck.isAdmin ? 'admin' : 'user';

    console.log("[Watcher Start] Checking existing active watchers...");
    const { data: existingActiveWatchers, error: watchersFetchError } = await supabase
      .from("watchers")
      .select("*")
      .eq("user_id", userId)
      .eq("status", "active");

    if (watchersFetchError) {
      console.error("[Watcher Start] Error fetching existing watchers:", watchersFetchError.message);
    }
    console.log("[Watcher Start] Active watchers found:", existingActiveWatchers?.length || 0);

    if (userRole === 'user' && existingActiveWatchers && existingActiveWatchers.length > 0) {
      const hasDifferentActive = existingActiveWatchers.some(w => w.selected_pair !== selectedPair);
      if (hasDifferentActive) {
        await sendTelegramMessage(telegramChatId, "❌ *Market Watcher Activation Failed*\n\nReason: You can monitor only one trading pair at a time.");
        console.log("[Watcher Activation] FAILED at Step 8:", {
          step: 8,
          reason: "You can monitor only one trading pair at a time.",
          user_id: userId,
          selected_pair: selectedPair,
          selected_timeframe: selectedTimeframe
        });
        return res.status(400).json({
          success: false,
          error: "You can monitor only one trading pair at a time."
        });
      }
    }
    
    // Clean up any stale trade state on existing stopped watchers for this user
    await supabase
      .from("watchers")
      .update({
        trade_status: "WAITING",
        entry_price: null,
        stop_loss: null,
        take_profit: null,
        direction: null,
        opened_at: null,
        closed_at: null,
        cooldown_until: null,
        signal_message_id: null,
        last_scan_at: null
      })
      .eq("user_id", userId)
      .neq("status", "active");
    
    // Fetch user's watchlist to include in the Telegram message
    // (Deprecated: Now we just use selectedPair)
    const pairsMonitored = selectedPair;

    // Normalize and map symbol for Twelve Data compatibility
    const convertSymbol = (sym: string): string => {
      if (!sym) return sym;
      const mapped = sym.toUpperCase().trim().replace(/[-_\s/]/g, '');
      
      // Symbol mapping layer for Twelve Data compatibility on free plans
      const mappings: Record<string, string> = {
        'EURUSD': 'EUR/USD',
        'GBPUSD': 'GBP/USD',
        'XAUUSD': 'XAU/USD',
        'XAGUSD': 'XAG/USD',
        'BTCUSD': 'BTC/USD',
        'NAS100': 'QQQ',
        'US30': 'DIA',
        'SPX500': 'SPY',
        'US500': 'SPY'
      };

      if (mappings[mapped]) {
        return mappings[mapped];
      }

      const commonCryptoCoins = [
        "BTC", "ETH", "SOL", "XRP", "LTC", "ADA", "DOGE", "BNB", "AVAX", "DOT", "LINK", "MATIC", "POL",
        "UNI", "NEAR", "TRX", "ATOM", "BCH", "SHIB", "TON", "SUI", "PEPE", "ARB", "OP", "APT", "AAVE",
        "ALGO", "FIL", "ICP", "VET", "HBAR", "XLM", "FTM", "SAND", "MANA", "AXS", "INJ", "RUNE", "SEI", "TIA"
      ];
      const commonCryptoQuote = ["USD", "USDT", "BTC", "ETH", "EUR", "GBP", "FDUSD", "USDC", "BUSD"];
      
      for (const coin of commonCryptoCoins) {
        if (mapped.startsWith(coin)) {
          const suffix = mapped.slice(coin.length);
          if (commonCryptoQuote.includes(suffix)) {
            return `${coin}/${suffix}`;
          }
        }
      }
      
      if (mapped.length === 6 && /^[A-Z]{6}$/.test(mapped)) {
        return `${mapped.slice(0, 3)}/${mapped.slice(3)}`;
      }
      
      if (mapped.endsWith('USDT') && mapped.length > 4) return mapped.slice(0, -4) + '/USDT';
      if (mapped.endsWith('USDC') && mapped.length > 4) return mapped.slice(0, -4) + '/USDC';
      if (mapped.endsWith('BUSD') && mapped.length > 4) return mapped.slice(0, -4) + '/BUSD';
      if (mapped.endsWith('USD') && mapped.length > 3 && !/^(US|XAU|XAG)/.test(mapped) && !/\d/.test(mapped)) return mapped.slice(0, -3) + '/USD';
      if (mapped.endsWith('JPY') && mapped.length > 3) return mapped.slice(0, -3) + '/JPY';
      if (mapped.endsWith('EUR') && mapped.length > 3) return mapped.slice(0, -3) + '/EUR';
      if (mapped.endsWith('GBP') && mapped.length > 3) return mapped.slice(0, -3) + '/GBP';
      return mapped;
    };

    const mappedSymbol = convertSymbol(selectedPair);

    // Validate Symbol with Twelve Data before activating
    const twelveDataKey = process.env.TWELVE_DATA_API_KEY;
    if (!twelveDataKey) {
      console.warn("[Watcher Start] Missing TWELVE_DATA_API_KEY. Skipping Twelve Data symbol validation.");
    } else {
      console.log(`[Watcher Start] Validating symbol "${mappedSymbol}" (converted from "${selectedPair}") against Twelve Data API...`);
      
      try {
        const valRes = await defaultMarketDataService.validateSymbol(mappedSymbol);
        if (!valRes.isValid && !valRes.reason?.includes("RATE_LIMITED") && !valRes.reason?.includes("429")) {
          console.log("[Watcher Activation] FAILED at Step 9:", {
            step: 9,
            reason: `TwelveData Error: The symbol "${selectedPair}" was not found or is invalid on Twelve Data. (${valRes.reason})`,
            user_id: userId,
            selected_pair: selectedPair,
            selected_timeframe: selectedTimeframe
          });
          return res.status(400).json({
            success: false,
            error: `TwelveData Error: Symbol "${selectedPair}" is not recognized or not supported. Please try another symbol.`
          });
        }
      } catch (validationErr: any) {
        console.warn("[Watcher Start] Warning during Twelve Data symbol validation check:", sanitizeErrorMessage(validationErr));
        // Continue anyway if it's a transient network/fetch error to avoid blocking the user
      }
    }

    // 8. Requirements met! Create or update the user's watcher record
    const nowString = new Date().toISOString();
    
    // Authoritative account size and risk percentage (Personal vs Prop Firm)
    const accountSize: number = accountConfig.accountSize;
    const riskPercentage: number = accountConfig.riskPercentage;
    console.log(
      `[Watcher Start] Authoritative Account Config: ${accountConfig.accountTypeLabel}` +
      `${accountConfig.firmName ? ` (${accountConfig.firmName})` : ''} | ` +
      `Balance: $${accountSize.toLocaleString()} | Risk: ${riskPercentage}% ($${accountConfig.riskBudgetDollar.toFixed(2)}) | Source: ${accountConfig.configSource}`
    );

    const finalTimeframe = selectedTimeframe || 'H1';
    const computedInterval = timeframeToMinutes(finalTimeframe);

    console.log(`Selected timeframe: ${finalTimeframe}`);
    console.log(`Computed interval: ${computedInterval}`);
    console.log(`Database interval: ${computedInterval}`);

    // Upsert the watcher record for this pair
    console.log("[Watcher Start] Upserting watcher record...");
    const watcherData = {
      user_id: userId,
      status: "active",
      strategy_id: strategyDetails.id,
      started_at: nowString,
      telegram_chat_id: telegramChatId,
      account_size: accountSize,
      risk_percentage: riskPercentage,
      selected_pair: toCanonicalSymbol(selectedPair),
      selected_timeframe: finalTimeframe,
      gemini_model: "gemini-3.5-flash-lite",
      scan_interval_minutes: computedInterval,
      trade_status: "WAITING",
      entry_price: null,
      stop_loss: null,
      take_profit: null,
      direction: null,
      opened_at: null,
      closed_at: null,
      cooldown_until: null,
      signal_message_id: null,
      last_scan_at: null,
      updated_at: nowString
    };
    console.log("[Watcher Start] Watcher data payload:", JSON.stringify({
      user_id: watcherData.user_id,
      status: watcherData.status,
      selected_pair: watcherData.selected_pair,
      selected_timeframe: watcherData.selected_timeframe,
      scan_interval_minutes: watcherData.scan_interval_minutes,
    }));

    console.log("[Watcher Activation] Reached UPSERT");
    const { error: watchersError, data: insertData } = await supabase
      .from("watchers")
      .upsert(watcherData, { onConflict: "user_id,selected_pair" })
      .select();

    if (watchersError) {
      const safeDbErr = sanitizeErrorMessage(watchersError);
      console.error("[Watcher Start] Failed to write to watchers table:", safeDbErr);
      await sendTelegramMessage(telegramChatId, "❌ *Market Watcher Activation Failed*\n\nReason: Failed to persist watcher configuration. Please retry.");
      console.log("[Watcher Activation] FAILED at Step 12:", {
        step: 12,
        reason: safeDbErr,
        user_id: userId,
        selected_pair: selectedPair,
        selected_timeframe: finalTimeframe
      });
      return res.status(500).json({
        success: false,
        error: "Failed to write watcher state to DB: " + safeDbErr
      });
    }
    console.log("[Watcher Start] Watcher upsert successful.");

    // Immediately query the row back and log
    const { data: savedWatcherRow, error: fetchSavedErr } = await supabase
      .from("watchers")
      .select("id, selected_timeframe, scan_interval_minutes")
      .eq("user_id", userId)
      .eq("selected_pair", toCanonicalSymbol(selectedPair))
      .maybeSingle();

    if (fetchSavedErr || !savedWatcherRow) {
      throw new Error(`Failed to verify saved watcher: ${fetchSavedErr?.message || "Not found"}`);
    }

    console.log(`Saved timeframe: ${savedWatcherRow.selected_timeframe}`);
    console.log(`Saved scan_interval_minutes: ${savedWatcherRow.scan_interval_minutes}`);

    if (savedWatcherRow.scan_interval_minutes !== computedInterval) {
      console.error(`[Watcher Start] Interval mismatch! Computed: ${computedInterval}, Saved: ${savedWatcherRow.scan_interval_minutes}`);
      throw new Error(`Saved interval (${savedWatcherRow.scan_interval_minutes}) differs from computed interval (${computedInterval})`);
    }

    // Best-effort reset of persistent spread alert state for a freshly started/restarted watcher.
    try {
      const { error: resetAlertErr } = await supabase
        .from("watchers")
        .update({
          spread_alert_state: 'NORMAL',
          spread_alert_reason: null,
          spread_alert_blocked_at: null,
          spread_alert_last_sent_at: null,
          spread_alert_recovered_at: null,
          spread_alert_delivery_status: 'NONE',
          spread_alert_updated_at: nowString
        })
        .eq("id", savedWatcherRow.id);
      if (resetAlertErr && !String(resetAlertErr.code || '').includes('42703') && !String(resetAlertErr.code || '').includes('PGRST204') && !String(resetAlertErr.message || '').includes('spread_alert_')) {
        console.warn("[Watcher Start] Non-fatal spread_alert reset warning:", resetAlertErr.message);
      }
    } catch {
      // Non-fatal if spread_alert_* migration not yet applied
    }

    console.log("[Watcher Activation] Watcher created successfully");

    // Perform immediate initial trend resolution & structural zone markout upon watcher activation
    let initialTrendNotice = '';
    let initialZoneData: any = null;
    try {
      const canonicalSym = toCanonicalSymbol(selectedPair);
      const candlesRes = await defaultMarketDataService.getMarketData({
        symbol: canonicalSym,
        timeframe: finalTimeframe,
        requiredCount: 150,
        purpose: 'Watcher Activation Zone Markout'
      });

      if (candlesRes.isValid && candlesRes.candles && candlesRes.candles.length >= 10) {
        const closedCandles = candlesRes.candles.length > 2 ? candlesRes.candles.slice(0, -1) : candlesRes.candles;
        const zoneBoundaryMode = parseZoneBoundaryModeFromPrefs(prefsRecord);
        const compiledStrategy = compileStrategy(strategyDetails.text);
        const marketStructure = extractMarketStructure(
          closedCandles,
          compiledStrategy.blueprint || compiledStrategy.detector_validation?.supported_detectors,
          { zoneBoundaryMode, pair: canonicalSym, timeframe: finalTimeframe, hasFormingCandle: false }
        );
        marketStructure.pair = canonicalSym;
        marketStructure.timeframe = finalTimeframe;
        marketStructure.zoneBoundaryMode = zoneBoundaryMode;
        const htfTrendResult = await resolveHigherTimeframeTrend(
          canonicalSym,
          closedCandles,
          finalTimeframe,
          { preferredHtf: compiledStrategy.compiled_rules?.preferred_htf || 'H4' }
        );

        marketStructure.htfTrend = htfTrendResult.trend;
        marketStructure.htfTimeframe = htfTrendResult.timeframe;
        marketStructure.htfReason = htfTrendResult.reason;
        marketStructure.htfAllowedDirection = htfTrendResult.allowedDirection;
        marketStructure.htfCandles = htfTrendResult.htfCandles;
        marketStructure.htfMarketStructure = htfTrendResult.htfMarketStructure;

        const latestClosedCandle = closedCandles[closedCandles.length - 1];
        const activePrice = latestClosedCandle?.close || 0;

        const zoneDiscovery = identifySupplyAndDemandZones(
          closedCandles,
          marketStructure,
          compiledStrategy,
          activePrice,
          [],
          { zoneBoundaryMode, includeIneligible: true, hasFormingCandle: false }
        );
        const markedZone = zoneDiscovery.primaryZone;

        // Non-destructively classify and persist ALL discovered valid zones on watcher start
        if (zoneDiscovery.allZones.length > 0) {
          const allInitialZones = zoneDiscovery.allZones.map((z) => {
            const key = ensureDeterministicZoneKey(z, canonicalSym, finalTimeframe);
            const isCounterHtf =
              htfTrendResult.confidence >= 70 && (
                (htfTrendResult.trend === 'BEARISH' && z.direction === 'BUY') ||
                (htfTrendResult.trend === 'BULLISH' && z.direction === 'SELL')
              );
            return {
              ...z,
              zoneKey: key,
              symbol: canonicalSym,
              timeframe: finalTimeframe,
              htfTrend: htfTrendResult.trend,
              htfAligned: !isCounterHtf,
              tradeQualified: isCounterHtf ? false : z.tradeQualified,
              tradeBlockReason: isCounterHtf
                ? (z.tradeBlockReason || `Counter-HTF zone: ${htfTrendResult.timeframe} trend is ${htfTrendResult.trend}`)
                : z.tradeBlockReason,
              status: z.status || 'WAITING_FOR_TAP'
            };
          });
          zoneDiscovery.allZones = allInitialZones;

          const persistRes = await persistDiscoveredZones(
            supabase,
            savedWatcherRow.id,
            userId,
            allInitialZones,
            {
              symbol: canonicalSym,
              timeframe: finalTimeframe,
              htfTrend: htfTrendResult.trend,
              candleTime: normalizeCandleTimestamp(latestClosedCandle?.timestamp),
              priceAtTransition: Number(activePrice) || null,
              reason: 'Initial watcher activation zone discovery'
            }
          );
          if (!persistRes.ok) {
            console.error(`[MARKET_ZONES START ERROR] Watcher ID ${savedWatcherRow.id}: ${persistRes.errors.join(' | ')}`);
          } else {
            console.log(`[MARKET_ZONES START] Watcher ID ${savedWatcherRow.id}: Persisted ${persistRes.persistedZones.length} independent zone(s).`);
          }
        }

        if (markedZone) {
          markedZone.status = 'WAITING_FOR_TAP';
          const enrichedZone = attachZoneDiscoveryContext(markedZone, zoneDiscovery);
          initialZoneData = enrichedZone;

          await supabase.from("watchers").update({
            zone_data: enrichedZone,
            zone_status: 'WAITING_FOR_TAP',
            zone_high: enrichedZone.high,
            zone_low: enrichedZone.low,
            zone_type: enrichedZone.type,
            zone_invalidation_level: enrichedZone.invalidationLevel,
            zone_marked_at: new Date().toISOString(),
            updated_at: nowString
          }).eq("id", savedWatcherRow.id);

          initialTrendNotice = `\n\n*HTF Trend:* ${htfTrendResult.timeframe} ${htfTrendResult.trend}\n*Marked Zone:* ${enrichedZone.type} [${enrichedZone.low} - ${enrichedZone.high}] (${enrichedZone.direction})\n*Status:* WAITING FOR RETEST 🎯 (Closed Price: ${activePrice})`;
          console.log(`[Watcher Activation Zone Markout] Watcher ID ${savedWatcherRow.id}: Immediately marked ${enrichedZone.type} [${enrichedZone.low} - ${enrichedZone.high}] (${enrichedZone.direction}) with ${zoneDiscovery.allZones.length} Supply/Demand zone(s).`);
        } else {
          if (htfTrendResult.trend === 'SIDEWAYS' || htfTrendResult.allowedDirection === 'NONE') {
            initialTrendNotice = `\n\n*HTF Trend:* ${htfTrendResult.timeframe} SIDEWAYS / Consolidation\n*Status:* Active. Scanning for structural Supply & Demand POI/Zone formation.`;
          } else {
            initialTrendNotice = `\n\n*HTF Trend:* ${htfTrendResult.timeframe} ${htfTrendResult.trend}\n*Status:* Trend verified. Awaiting new structural POI/Zone formation.`;
          }
        }
      }
    } catch (initErr) {
      console.warn("[Watcher Activation] Initial zone markout notice:", initErr);
    }

    console.log(`[Watcher Start] AI Market Watcher activated successfully for user ${userId}.`);

    const displayPair = toDisplaySymbol(selectedPair);
    const marketSchedule = getMarketSchedule(displayPair);
    let marketNoticeTelegram = '';
    let activationMessage = initialZoneData 
      ? `AI Market Watcher activated! Marked ${initialZoneData.type} [${initialZoneData.low} - ${initialZoneData.high}]. Waiting for price retest.` 
      : "AI Market Watcher activated successfully.";

    if (!marketSchedule.isOpen && marketSchedule.closesOnWeekends) {
      marketNoticeTelegram = `\n\n*Market Notice (Nigeria Time / WAT):*\n⚠️ ${displayPair} is currently closed for the weekend (${marketSchedule.reasonWat}). Reopens *${marketSchedule.nextOpenWatFormatted || 'Sunday 10:00 PM WAT'}*. Watcher is active and candle downloads will automatically begin once markets reopen.`;
      activationMessage = `AI Market Watcher activated! Note: ${displayPair} is closed for the weekend and reopens ${marketSchedule.nextOpenWatFormatted || 'Sunday 10:00 PM WAT'} (Nigeria Time).`;
    } else if (!marketSchedule.closesOnWeekends) {
      marketNoticeTelegram = `\n\n*Market Status:*\n⚡ ${displayPair} trades 24/7 in Nigeria (WAT). Real-time monitoring and candle scanning are running.`;
    }

    const spreadNoticeTelegram = spreadSettings.enabled
      ? (effectiveSpreadPolicy
          ? `\n*Spread Protection:* Enabled (Max ${formatSpreadNumber(effectiveSpreadPolicy.maxAllowedSpread)} ${effectiveSpreadPolicy.unitSpec.unitLabel})`
          : `\n*Spread Protection:* Enabled (Unrecognized unit for ${displayPair} — new entries blocked safely)`)
      : '';

    const accountHeaderLine = accountConfig.accountType === 'prop'
      ? `*Account Mode:* PROP FIRM (${accountConfig.firmName || 'Prop Firm'}${accountConfig.accountPhase ? ` — ${accountConfig.accountPhase}` : ''})\n`
      : `*Account Mode:* PERSONAL\n`;

    // Check authoritative Daily Loss Lockout state on watcher start (never resets active lockout)
    const dailyLossGate = await evaluateAndEnforceDailyLossGate({
      supabase,
      userId,
      accountConfig,
      proposedTradeRisk: 0,
      reserveSlot: false,
      telegramChatId,
      sendTelegramFn: sendTelegramMessage
    });

    const dailyLossNoticeTelegram = dailyLossGate.locked
      ? `\n*Daily Loss Protection:* LOCKED (${dailyLossGate.reasonCode}) — $${dailyLossGate.currentDailyLoss.toFixed(2)} / $${dailyLossGate.configuredLimitAmount.toFixed(2)} limit. New trades halted until next trading day.`
      : `\n*Daily Loss Protection:* Active ($${dailyLossGate.currentDailyLoss.toFixed(2)} / $${dailyLossGate.configuredLimitAmount.toFixed(2)} used; $${dailyLossGate.remainingDailyLossBudget.toFixed(2)} remaining)`;

    const telegramSuccess = await sendTelegramMessage(telegramChatId, `✅ *Gaks AI Market Watcher Activated*\n\n` +
      `*Status:* Active 🟢\n` +
      `*Pairs Monitored:* ${displayPair}\n` +
      `*Strategy:* ${strategyDetails.name} (${strategyDetails.isDefault ? 'Default' : 'Custom'})\n` +
      accountHeaderLine +
      `*Account Size:* $${accountSize.toLocaleString()}\n` +
      `*Risk:* ${riskPercentage}% ($${accountConfig.riskBudgetDollar.toFixed(2)})\n` +
      `*Scan Interval:* Every ${computedInterval} minutes` +
      spreadNoticeTelegram +
      dailyLossNoticeTelegram +
      initialTrendNotice +
      marketNoticeTelegram + `\n\n` +
      `I will now monitor the markets and alert you when price retests your marked zone.`
    );

    return res.json({
      success: true,
      message: activationMessage,
      account_config: {
        account_type: accountConfig.accountType,
        account_type_label: accountConfig.accountTypeLabel,
        firm_name: accountConfig.firmName,
        account_phase: accountConfig.accountPhase,
        account_size: accountSize,
        risk_percentage: riskPercentage,
        risk_budget_dollar: accountConfig.riskBudgetDollar,
        max_daily_loss_amount: accountConfig.maxDailyLossAmount,
        config_source: accountConfig.configSource
      },
      daily_loss_protection: {
        locked: dailyLossGate.locked,
        status: dailyLossGate.status,
        reason_code: dailyLossGate.reasonCode,
        configured_limit_amount: dailyLossGate.configuredLimitAmount,
        current_daily_loss: dailyLossGate.currentDailyLoss,
        remaining_daily_loss_budget: dailyLossGate.remainingDailyLossBudget
      },
      spread_protection: {
        enabled: spreadSettings.enabled,
        max_allowed_spread: effectiveSpreadPolicy?.maxAllowedSpread ?? null,
        unit: effectiveSpreadPolicy?.unitSpec.unitLabel ?? null,
        symbol_specific_applied: effectiveSpreadPolicy?.usedSymbolSpecificLimit ?? false
      },
      market_status: {
        is_open: marketSchedule.isOpen,
        closes_on_weekends: marketSchedule.closesOnWeekends,
        next_open_wat: marketSchedule.nextOpenWatFormatted,
        closure_schedule_wat: marketSchedule.closureScheduleWat
      },
      telegram_delivered: telegramSuccess
    });

  } catch (err: any) {
    const safeMsg = sanitizeErrorMessage(err, "Unknown error");
    console.error("[Watcher Start] Unhandled internal exception:", safeMsg);
    if (telegramChatId) {
      try {
        await sendTelegramMessage(telegramChatId, `❌ *Market Watcher Activation Failed*\n\nReason: Internal server error during activation: ${safeMsg}`);
      } catch (tgErr) {
        console.error("[Watcher Start] Failed to send error notification to Telegram:", sanitizeErrorMessage(tgErr));
      }
    }
    console.log("[Watcher Activation] FAILED at Catch Block:", {
      reason: safeMsg,
      user_id: userId,
      selected_pair: selectedPair,
      selected_timeframe: selectedTimeframe
    });
    return res.status(500).json({
      success: false,
      error: "Internal server error during watcher activation: " + safeMsg
    });
  }
}
