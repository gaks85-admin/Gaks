import { defaultEconomicEventService, EconomicEventService } from './economic-event-service.js';
import {
  getPropFirmSettingsWithStatus,
  resolvePersistedAccountType,
  computePropFirmResetBoundaryUtc,
  calculateSingleOpenWatcherRisk,
  calculateSingleOpenWatcherFloatingPnl,
  computeAggregateOpenTradesFloatingPnl
} from './prop-firm-service.js';
import { evaluatePropFirmRules, PropFirmNewsGateInput } from './prop-firm-engine.js';
import {
  authorizePropFirmTradeRisk,
  computePropFirmOpenExposureWithoutDoubleCounting,
  AdaptiveMarketQualityContext,
  PropFirmAccountRiskSnapshot,
  PropFirmRiskMode
} from './prop-firm-adaptive-risk.js';

export type PropFirmBlockCategory =
  | 'INVALID_ACCOUNT_CONFIG'
  | 'PROP_FIRM_DATA_UNAVAILABLE'
  | 'DAILY_DRAWDOWN_LIMIT'
  | 'MAX_DRAWDOWN_LIMIT'
  | 'OVERALL_DRAWDOWN_BREACHED'
  | 'ADAPTIVE_DAILY_BUDGET_LIMIT'
  | 'CONSECUTIVE_LOSS_CIRCUIT_PAUSED'
  | 'RISK_PER_TRADE_LIMIT'
  | 'MAX_TRADES_PER_DAY_LIMIT'
  | 'NEWS_RESTRICTION_BLOCK'
  | 'PROP_FIRM_RULE_BLOCKED';

export interface WatcherPropFirmGateParams {
  supabase: any;
  userId: string;
  watcherId?: string | null;
  symbol: string;
  strategyKey?: string | null;
  rawAccountType: string;
  proposedTradeRisk: number;
  currentMarketPrice?: number;
  propFirmSettings?: any;
  propFirmFetchError?: string | null;
  enforceAdaptiveRisk?: boolean;
  reserveSlot?: boolean;
  marketQuality?: AdaptiveMarketQualityContext;
  runtimeOverride?: {
    now?: Date;
    settingsLoader?: () => Promise<{ settings: any; error: any }>;
    tradeHistoryLoader?: () => Promise<{ trades: any[]; error: any }>;
    openWatchersLoader?: () => Promise<{ watchers: any[]; error: any }>;
    newsChecker?: (symbol: string) => Promise<any>;
    marketPricesBySymbol?: Record<string, number>;
    priceQuoteLoader?: (symbol: string) => Promise<any>;
  };
}

export interface WatcherPropFirmGateResult {
  passed: boolean;
  allowed?: boolean;
  decision?: any;
  success?: boolean;
  blockReason?: string;
  blockCategory?: PropFirmBlockCategory;
  authorizationDeferred?: boolean;
  temporaryDataUnavailable?: boolean;
  details?: string;
  evaluated?: boolean;
  accountType?: string;
  firmName?: string;
  accountPhase?: string;
  resetBoundaryUtc?: Date;
  highWatermarkBalance?: number;
  highWatermarkEquity?: number;
  liveFloatingPnl?: number;
  riskMode?: PropFirmRiskMode;
  permittedTradeRiskDollar?: number;
  permittedRiskPct?: number;
  reservationToken?: string | null;
  adaptiveSnapshot?: PropFirmAccountRiskSnapshot | null;
}

export type WatcherPropFirmGateOutcome = WatcherPropFirmGateResult;

export async function evaluateWatcherPropFirmGate(
  params: WatcherPropFirmGateParams
): Promise<WatcherPropFirmGateResult> {
  const accountType = resolvePersistedAccountType(params.rawAccountType);

  if (accountType === 'personal') {
    return { passed: true, allowed: true, evaluated: false, accountType: 'personal' };
  }

  const now = params.runtimeOverride?.now ?? new Date();
  let settings = params.propFirmSettings;
  let settingsError: string | null = params.propFirmFetchError || null;

  if (params.runtimeOverride?.settingsLoader) {
    try {
      const loaded = await params.runtimeOverride.settingsLoader();
      settings = loaded?.settings;
      settingsError = loaded?.error || null;
    } catch (e: any) {
      settingsError = e?.message || 'Failed to load prop firm settings';
    }
  } else if (!settings && !settingsError && params.supabase && params.userId) {
    const fetchRes = await getPropFirmSettingsWithStatus(params.supabase, params.userId);
    settings = fetchRes.settings;
    settingsError = fetchRes.error;
  }

  if (settingsError || !settings) {
    const desc = settingsError
      ? `Failed to load Prop Firm settings: ${settingsError}`
      : 'Prop firm account type configured but no prop_firm_settings record found.';
    return {
      passed: false,
      allowed: false,
      evaluated: true,
      accountType: 'prop',
      blockReason: settingsError ? 'PROP_FIRM_SETTINGS_FETCH_ERROR' : 'PROP_FIRM_SETTINGS_UNAVAILABLE',
      blockCategory: 'INVALID_ACCOUNT_CONFIG',
      details: desc,
      decision: {
        allowed: false,
        reasons: [desc],
        checks: [{ rule: 'CONFIGURATION', status: 'CONFIG_ERROR', actualValue: null, limit: 'Valid PropFirmSettings', reason: desc }]
      }
    };
  }

  // Load realized trade history
  let trades: any[] = [];
  let tradeHistoryError: string | null = null;
  if (params.runtimeOverride?.tradeHistoryLoader) {
    try {
      const historyRes = await params.runtimeOverride.tradeHistoryLoader();
      trades = historyRes?.trades || [];
      tradeHistoryError = historyRes?.error || (historyRes?.trades == null ? 'Missing trades data' : null);
    } catch (e: any) {
      tradeHistoryError = e?.message || 'Trade history load failed';
    }
  } else if (params.supabase && params.userId) {
    try {
      const { data, error } = await params.supabase
        .from('trade_learning')
        .select('*')
        .eq('user_id', params.userId);
      if (error) tradeHistoryError = error.message;
      else trades = data || [];
    } catch (e: any) {
      tradeHistoryError = e?.message || 'Trade history query failed';
    }
  }

  if (tradeHistoryError) {
    return {
      passed: false,
      allowed: false,
      evaluated: true,
      accountType: 'prop',
      firmName: settings.firm_name,
      accountPhase: settings.account_phase,
      blockReason: 'PROP_FIRM_TRADE_HISTORY_UNAVAILABLE',
      blockCategory: 'PROP_FIRM_DATA_UNAVAILABLE',
      authorizationDeferred: true,
      temporaryDataUnavailable: true,
      details: tradeHistoryError,
      decision: {
        allowed: false,
        reasons: [tradeHistoryError],
        checks: [{ rule: 'DAILY_LOSS', status: 'UNAVAILABLE', actualValue: null, limit: settings.daily_loss_limit, reason: tradeHistoryError }]
      }
    };
  }

  // Load open active watchers
  let openWatchers: any[] = [];
  let openWatchersError: string | null = null;
  if (params.runtimeOverride?.openWatchersLoader) {
    try {
      const owRes = await params.runtimeOverride.openWatchersLoader();
      openWatchers = (owRes?.watchers || []).filter((w: any) => !w.trade_status || w.trade_status === 'ACTIVE');
      openWatchersError = owRes?.error || null;
    } catch (e: any) {
      openWatchersError = e?.message || 'Open watchers load failed';
    }
  } else if (params.supabase && params.userId) {
    try {
      const { data, error } = await params.supabase
        .from('watchers')
        .select('*')
        .eq('user_id', params.userId)
        .eq('trade_status', 'ACTIVE');
      if (error) openWatchersError = error.message;
      else openWatchers = data || [];
    } catch (e: any) {
      openWatchersError = e?.message || 'Open watchers query failed';
    }
  }

  if (openWatchersError) {
    return {
      passed: false,
      allowed: false,
      evaluated: true,
      accountType: 'prop',
      firmName: settings.firm_name,
      accountPhase: settings.account_phase,
      blockReason: 'PROP_FIRM_OPEN_WATCHERS_UNAVAILABLE',
      blockCategory: 'PROP_FIRM_DATA_UNAVAILABLE',
      authorizationDeferred: true,
      temporaryDataUnavailable: true,
      details: openWatchersError,
      decision: {
        allowed: false,
        reasons: [openWatchersError],
        checks: [{ rule: 'DAILY_LOSS', status: 'UNAVAILABLE', actualValue: null, limit: settings.daily_loss_limit, reason: openWatchersError }]
      }
    };
  }

  const resetBoundaryUtc = computePropFirmResetBoundaryUtc(
    settings.daily_reset_time || '00:00',
    now,
    settings.daily_reset_timezone || 'UTC'
  );
  const resetMs = resetBoundaryUtc.getTime();

  // Compute cumulative realized PnL and daily realized PnL since resetBoundaryUtc
  let totalRealizedPnl = 0;
  let dailyRealizedPnl = 0;
  let dailyClosedTradesOpenedToday = 0;

  for (const t of trades) {
    const netPnl = Number(t.net_pnl);
    if (Number.isFinite(netPnl)) {
      totalRealizedPnl += netPnl;
    }
    const closedAtRaw = t.closed_at || t.created_at;
    const closedTime = closedAtRaw ? new Date(closedAtRaw).getTime() : NaN;
    if (Number.isFinite(closedTime) && closedTime >= resetMs) {
      if (Number.isFinite(netPnl)) {
        dailyRealizedPnl += netPnl;
      }
    }
    const openedAtRaw = t.opened_at || t.created_at || t.closed_at;
    const openedOrClosed = openedAtRaw ? new Date(openedAtRaw).getTime() : closedTime;
    if (Number.isFinite(openedOrClosed) && openedOrClosed >= resetMs) {
      dailyClosedTradesOpenedToday++;
    }
  }

  let activeTradesOpenedToday = 0;
  for (const w of openWatchers) {
    const openedAtRaw = w.opened_at || w.created_at || w.updated_at;
    const openedTime = openedAtRaw ? new Date(openedAtRaw).getTime() : NaN;
    if (Number.isFinite(openedTime) && openedTime >= resetMs) {
      activeTradesOpenedToday++;
    }
  }
  const tradesTakenToday = dailyClosedTradesOpenedToday + activeTradesOpenedToday;

  // Compute live floating PnL if equity basis is active or open watchers exist
  const needsEquity =
    settings.daily_loss_calculation_basis === 'EQUITY' ||
    settings.drawdown_calculation_basis === 'EQUITY';

  let liveFloatingPnl = 0;
  if (openWatchers.length > 0 && needsEquity) {
    const pricesMap = { ...(params.runtimeOverride?.marketPricesBySymbol || {}) };
    if (params.currentMarketPrice && !pricesMap[params.symbol]) {
      pricesMap[params.symbol] = params.currentMarketPrice;
    }
    const fpRes = await computeAggregateOpenTradesFloatingPnl(openWatchers, {
      marketPricesBySymbol: pricesMap,
      priceQuoteLoader: params.runtimeOverride?.priceQuoteLoader
    });
    if (!fpRes.success) {
      const reason = fpRes.reason || 'Live floating PnL unavailable for EQUITY basis evaluation.';
      return {
        passed: false,
        allowed: false,
        evaluated: true,
        accountType: 'prop',
        firmName: settings.firm_name,
        accountPhase: settings.account_phase,
        resetBoundaryUtc,
        blockReason: 'PROP_FIRM_FLOATING_PNL_UNAVAILABLE',
        blockCategory: 'PROP_FIRM_DATA_UNAVAILABLE',
        authorizationDeferred: true,
        temporaryDataUnavailable: true,
        details: reason,
        decision: {
          allowed: false,
          reasons: [reason],
          checks: [{ rule: 'DAILY_LOSS', status: 'UNAVAILABLE', actualValue: null, limit: settings.daily_loss_limit, reason }]
        }
      };
    }
    liveFloatingPnl = fpRes.pnl;
  }

  const accountSize = Number(settings.account_size);
  const accountBalance = accountSize + totalRealizedPnl;
  const accountEquity = accountBalance + liveFloatingPnl;
  const hwmBalance =
    settings.high_watermark_balance != null
      ? Math.max(Number(settings.high_watermark_balance), accountBalance)
      : accountBalance;
  const hwmEquity =
    settings.high_watermark_equity != null
      ? Math.max(Number(settings.high_watermark_equity), accountEquity)
      : accountEquity;

  // Check News Restriction for Prop Firm
  let newsGateResult: PropFirmNewsGateInput | null = null;
  if (settings.news_restriction_enabled) {
    const bufferBefore = settings.news_buffer_before_minutes ?? 30;
    const bufferAfter = settings.news_buffer_after_minutes ?? 30;
    try {
      let newsRes: any;
      if (params.runtimeOverride?.newsChecker) {
        newsRes = await params.runtimeOverride.newsChecker(params.symbol);
      } else {
        const newsService = new EconomicEventService(params.supabase);
        newsRes = await newsService.checkNewsHardPause(
          params.symbol,
          bufferBefore,
          bufferAfter,
          now
        );
      }
      if (newsRes) {
        const isBlocked =
          typeof newsRes.tradeBlocked === 'boolean'
            ? newsRes.tradeBlocked
            : newsRes.status === 'BLOCKED';
        newsGateResult = {
          blocked: isBlocked,
          reason: newsRes.blockReason || newsRes.reason,
          bufferBeforeMinutes: bufferBefore,
          bufferAfterMinutes: bufferAfter
        };
      }
    } catch {
      newsGateResult = null;
    }
  }

  const decision = evaluatePropFirmRules({
    settings,
    accountBalance,
    accountEquity,
    startingAccountSize: accountSize,
    currentDailyPnl: dailyRealizedPnl,
    currentDrawdown: Math.max(0, accountSize - (settings.drawdown_calculation_basis === 'EQUITY' ? accountEquity : accountBalance)),
    highWatermarkBalance: hwmBalance,
    highWatermarkEquity: hwmEquity,
    currentTotalProfit: totalRealizedPnl,
    proposedTradeRisk: params.proposedTradeRisk,
    tradesTakenToday,
    currentTimeUtc: now.toISOString(),
    newsGateResult
  });

  let blockReason = decision.allowed ? undefined : (decision.reasons[0] || 'Blocked by Prop Firm Rule Engine.');
  let blockCategory: PropFirmBlockCategory | undefined;
  if (!decision.allowed) {
    const failedCheck = (decision.checks || []).find((c: any) => c.status && c.status !== 'PASS' && c.status !== 'NOT_CONFIGURED');
    switch (failedCheck?.rule) {
      case 'DAILY_LOSS':
        blockCategory = 'DAILY_DRAWDOWN_LIMIT';
        break;
      case 'MAX_DRAWDOWN':
        blockCategory = 'MAX_DRAWDOWN_LIMIT';
        break;
      case 'RISK_PER_TRADE':
        blockCategory = 'RISK_PER_TRADE_LIMIT';
        break;
      case 'MAX_TRADES_PER_DAY':
        blockCategory = 'MAX_TRADES_PER_DAY_LIMIT';
        break;
      case 'NEWS_RESTRICTION':
        blockCategory = 'NEWS_RESTRICTION_BLOCK';
        break;
      case 'CONFIGURATION':
        blockCategory = 'INVALID_ACCOUNT_CONFIG';
        break;
      default:
        blockCategory = 'PROP_FIRM_RULE_BLOCKED';
    }
  }

  let riskMode: PropFirmRiskMode = 'NORMAL';
  let permittedTradeRiskDollar = params.proposedTradeRisk;
  let permittedRiskPct = accountSize > 0 ? (params.proposedTradeRisk / accountSize) * 100 : 0;
  let reservationToken: string | null = null;
  let adaptiveSnapshot: PropFirmAccountRiskSnapshot | null = null;
  let finalAllowed = decision.allowed;
  let temporaryDataUnavailable = false;
  const combinedDetails = [...decision.reasons];

  // Four-layer protection (1.5% hard AI daily ceiling, 3.5% rolling 5-day cap,
  // 7% overall drawdown pause, 3-loss account pause, 24h red-day cooldown, and
  // firm overall max drawdown lock) is ALWAYS enforced on prop-firm accounts —
  // disabling adaptive_risk_enabled cannot bypass it.
  if (finalAllowed) {
    const authRes = await authorizePropFirmTradeRisk({
      supabase: params.supabase,
      userId: params.userId,
      rawAccountType: params.rawAccountType,
      watcherId: params.watcherId,
      symbol: params.symbol,
      strategyKey: params.strategyKey,
      proposedTradeRisk: params.proposedTradeRisk,
      reserveSlot: Boolean(params.reserveSlot),
      currentMarketPrice: params.currentMarketPrice,
      marketPricesBySymbol: params.runtimeOverride?.marketPricesBySymbol,
      propFirmSettings: settings,
      marketQuality: params.marketQuality,
      runtimeOverride: {
        now,
        settingsLoader: async () => ({ settings, error: null }),
        tradeHistoryLoader: async () => ({ trades, error: null }),
        openWatchersLoader: async () => ({ watchers: openWatchers, error: null }),
        priceQuoteLoader: params.runtimeOverride?.priceQuoteLoader
      }
    });

    riskMode = authRes.riskMode;
    permittedTradeRiskDollar = authRes.permittedTradeRiskDollar;
    permittedRiskPct = authRes.permittedRiskPct;
    reservationToken = authRes.reservationToken || null;
    adaptiveSnapshot = authRes.snapshot;

    if (!authRes.allowed) {
      finalAllowed = false;
      blockReason = authRes.reasonCode || authRes.reason;
      blockCategory = (authRes.blockCategory as PropFirmBlockCategory) || 'ADAPTIVE_DAILY_BUDGET_LIMIT';
      temporaryDataUnavailable = Boolean(authRes.temporaryDataUnavailable);
      combinedDetails.push(authRes.reason);
      decision.reasons.push(authRes.reason);
      decision.allowed = false;
      decision.checks.push({
        rule:
          authRes.blockCategory === 'OVERALL_DRAWDOWN_BREACHED' || authRes.blockCategory === 'MAX_DRAWDOWN_LIMIT'
            ? 'MAX_DRAWDOWN'
            : 'DAILY_LOSS',
        status: authRes.temporaryDataUnavailable ? 'UNAVAILABLE' : 'BLOCK',
        actualValue: authRes.snapshot?.usedAdaptiveRiskBudget ?? params.proposedTradeRisk,
        limit: authRes.permittedTradeRiskDollar,
        reason: authRes.reason
      });
    }
  }

  return {
    passed: finalAllowed,
    allowed: finalAllowed,
    evaluated: true,
    accountType: 'prop',
    firmName: settings.firm_name,
    accountPhase: settings.account_phase,
    resetBoundaryUtc,
    highWatermarkBalance: hwmBalance,
    highWatermarkEquity: hwmEquity,
    liveFloatingPnl,
    riskMode,
    permittedTradeRiskDollar,
    permittedRiskPct,
    reservationToken,
    adaptiveSnapshot,
    temporaryDataUnavailable,
    authorizationDeferred: !finalAllowed,
    decision,
    blockReason,
    blockCategory,
    details: combinedDetails.join(' | ')
  };
}

export async function syncPropFirmStateForActiveWatcher(params: {
  supabase: any;
  userId: string;
  rawAccountType?: string | null;
  symbol: string;
  currentMarketPrice: number;
}): Promise<{ success: boolean; evaluated?: boolean; allowed?: boolean; reason?: string; permanentDrawdownLocked?: boolean }> {
  const accountType = resolvePersistedAccountType(params.rawAccountType);
  if (accountType !== 'prop' || !params.supabase || !params.userId) {
    return { success: true, evaluated: false, allowed: true, permanentDrawdownLocked: false };
  }

  try {
    const outcome = await authorizePropFirmTradeRisk({
      supabase: params.supabase,
      userId: params.userId,
      rawAccountType: params.rawAccountType || 'prop',
      symbol: params.symbol,
      proposedTradeRisk: 0,
      reserveSlot: false,
      currentMarketPrice: params.currentMarketPrice
    });

    if (outcome.snapshot) {
      try {
        await params.supabase
          .from('prop_firm_settings')
          .update({
            high_watermark_balance: outcome.snapshot.highWatermarkBalance,
            high_watermark_equity: outcome.snapshot.highWatermarkEquity,
            updated_at: new Date().toISOString()
          })
          .eq('user_id', params.userId);
      } catch {
        // non-fatal HWM sync
      }
    }

    return {
      success: true,
      evaluated: true,
      allowed: outcome.allowed,
      reason: outcome.reasonCode,
      permanentDrawdownLocked: Boolean(outcome.snapshot?.permanentDrawdownLocked)
    };
  } catch (err: any) {
    return { success: false, evaluated: false, allowed: false, reason: err?.message || 'Prop Firm sync failed' };
  }
}

export {
  resolvePersistedAccountType,
  computePropFirmResetBoundaryUtc,
  calculateSingleOpenWatcherRisk,
  calculateSingleOpenWatcherFloatingPnl,
  computeAggregateOpenTradesFloatingPnl
} from './prop-firm-service.js';

