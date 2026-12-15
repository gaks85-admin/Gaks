import {
  AccountType,
  PropFirmSettings,
  extractAccountTypeTokens,
  getPropFirmSettingsWithStatus
} from './prop-firm-service.js';

export type AccountConfigErrorCode =
  | 'MISSING_TRADING_PREFERENCES'
  | 'PROP_FIRM_SETTINGS_FETCH_ERROR'
  | 'PROP_FIRM_SETTINGS_UNAVAILABLE'
  | 'INVALID_PROP_FIRM_ACCOUNT_SIZE'
  | 'INVALID_PROP_FIRM_RISK_PER_TRADE'
  | 'INVALID_PERSONAL_ACCOUNT_SIZE'
  | 'INVALID_PERSONAL_RISK'
  | 'INVALID_DAILY_LOSS_LIMIT';

export interface ResolveAccountConfigParams {
  userId: string;
  prefsRecord?: Record<string, any> | null;
  prefsFetchError?: string | null;
  propFirmSettings?: PropFirmSettings | null;
  propFirmFetchError?: string | null;
  supabase?: any;
}

export interface ResolvedAccountConfig {
  valid: boolean;
  userId: string;
  accountType: AccountType;
  accountTypeLabel: 'PERSONAL' | 'PROP FIRM';
  accountSize: number;
  riskPercentage: number;
  riskBudgetDollar: number;
  riskPerTradeType: 'PERCENTAGE' | 'AMOUNT';
  rawRiskPerTrade: number;
  positionMode: 'AUTO_RISK' | 'FIXED_LOT';
  preferredLotSize?: number;
  riskRewardStr: string;
  maxDailyLossAmount: number;
  maxDailyRiskStr: string;
  maxDailyLossConfiguredExplicitly?: boolean;
  maxDailyLossExplicitInvalid?: boolean;
  dailyResetTime?: string;
  dailyResetTimezone?: string;
  emergencyLiquidationOnDailyLoss?: boolean;
  analysisMode: 'HYBRID' | 'RULE_ONLY' | 'AI_ONLY';
  configSource: 'prop_firm_settings' | 'trading_preferences' | 'unavailable';
  firmName: string | null;
  accountPhase: string | null;
  propFirmSettings: PropFirmSettings | null;
  newsRestrictionEnabled: boolean;
  newsBufferBeforeMinutes: number;
  newsBufferAfterMinutes: number;
  errorCode?: AccountConfigErrorCode;
  errorCategory?: 'INVALID_ACCOUNT_CONFIG';
  errorMessage?: string;
}

export function parseNumericField(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : null;
  }
  if (raw === null || raw === undefined) return null;
  const cleaned = String(raw).replace(/,/g, '').trim();
  if (!cleaned) return null;
  const match = cleaned.match(/-?[0-9]+(?:\.[0-9]+)?/);
  if (!match) return null;
  const parsed = Number(match[0]);
  return Number.isFinite(parsed) ? parsed : null;
}

export function resolvePersonalCapitalFromPrefs(prefsRecord?: Record<string, any> | null): number | null {
  if (!prefsRecord) return null;
  const capitalStr = typeof prefsRecord.capital === 'string' ? prefsRecord.capital.trim() : '';
  const isCustomCapital = capitalStr.toLowerCase() === 'custom';

  const primaryRaw = isCustomCapital ? prefsRecord.custom_capital : prefsRecord.capital;
  const fallbackRaw = isCustomCapital ? prefsRecord.capital : prefsRecord.custom_capital;

  const primaryVal = parseNumericField(primaryRaw);
  if (primaryVal !== null && primaryVal > 0) return primaryVal;

  const fallbackVal = parseNumericField(fallbackRaw);
  if (fallbackVal !== null && fallbackVal > 0) return fallbackVal;

  return null;
}

function buildInvalidResult(
  userId: string,
  accountType: AccountType,
  errorCode: AccountConfigErrorCode,
  errorMessage: string,
  partial?: Partial<ResolvedAccountConfig>
): ResolvedAccountConfig {
  return {
    valid: false,
    userId,
    accountType,
    accountTypeLabel: accountType === 'prop' ? 'PROP FIRM' : 'PERSONAL',
    accountSize: 0,
    riskPercentage: 0,
    riskBudgetDollar: 0,
    riskPerTradeType: 'PERCENTAGE',
    rawRiskPerTrade: 0,
    positionMode: 'AUTO_RISK',
    preferredLotSize: undefined,
    riskRewardStr: '1:2',
    maxDailyLossAmount: 0,
    maxDailyRiskStr: '0%',
    dailyResetTime: '00:00',
    dailyResetTimezone: 'UTC',
    emergencyLiquidationOnDailyLoss: false,
    analysisMode: 'HYBRID',
    configSource: 'unavailable',
    firmName: partial?.firmName ?? null,
    accountPhase: partial?.accountPhase ?? null,
    propFirmSettings: partial?.propFirmSettings ?? null,
    newsRestrictionEnabled: false,
    newsBufferBeforeMinutes: 30,
    newsBufferAfterMinutes: 30,
    errorCode,
    errorCategory: 'INVALID_ACCOUNT_CONFIG',
    errorMessage,
    ...partial
  };
}

/**
 * Authoritative single-source account configuration resolver.
 * Never infers or falls back to stale `watcher.account_size` / `watcher.risk_percentage`.
 * Never falls back from PROP FIRM to personal capital/risk or a synthetic $10 / $10,000 balance.
 */
export async function resolveAuthoritativeAccountConfig(
  params: ResolveAccountConfigParams
): Promise<ResolvedAccountConfig> {
  const { userId, supabase } = params;
  let prefsRecord = params.prefsRecord;
  let prefsFetchError = params.prefsFetchError || null;

  if (prefsRecord === undefined && supabase && userId) {
    try {
      const { data, error } = await supabase
        .from('trading_preferences')
        .select('*')
        .eq('user_id', userId)
        .maybeSingle();
      if (error) {
        prefsFetchError = error.message || String(error);
        prefsRecord = null;
      } else {
        prefsRecord = data || null;
      }
    } catch (err: any) {
      prefsFetchError = err?.message || 'Failed to query trading_preferences';
      prefsRecord = null;
    }
  }

  if (prefsFetchError) {
    return buildInvalidResult(
      userId,
      'personal',
      'MISSING_TRADING_PREFERENCES',
      `Failed to load trading preferences: ${prefsFetchError}`
    );
  }

  if (!prefsRecord) {
    return buildInvalidResult(
      userId,
      'personal',
      'MISSING_TRADING_PREFERENCES',
      'No saved trading preferences found for this user. Please configure and save your account settings.'
    );
  }

  const tokens = extractAccountTypeTokens(prefsRecord.account_type);
  const accountType = tokens.accountType;
  const riskRewardStr = String(prefsRecord.risk_reward_ratio || prefsRecord.risk_reward || '1:2').trim() || '1:2';
  const analysisMode = tokens.analysisMode || 'HYBRID';

  if (accountType === 'prop') {
    let propFirmSettings = params.propFirmSettings;
    let propFirmFetchError = params.propFirmFetchError || null;

    if (propFirmSettings === undefined && !propFirmFetchError && supabase && userId) {
      const fetched = await getPropFirmSettingsWithStatus(supabase, userId);
      propFirmSettings = fetched.settings;
      propFirmFetchError = fetched.error;
    }

    if (propFirmFetchError) {
      return buildInvalidResult(
        userId,
        'prop',
        'PROP_FIRM_SETTINGS_FETCH_ERROR',
        `Prop Firm account is selected, but prop_firm_settings could not be loaded: ${propFirmFetchError}`,
        { analysisMode, riskRewardStr }
      );
    }

    if (!propFirmSettings) {
      return buildInvalidResult(
        userId,
        'prop',
        'PROP_FIRM_SETTINGS_UNAVAILABLE',
        'Prop Firm account is selected, but no Prop Firm settings record exists for this user. Configure and save your Prop Firm rules (Firm Name, Account Size, Daily Loss Limit, Max Drawdown, and Risk Per Trade) in Strategy settings.',
        { analysisMode, riskRewardStr }
      );
    }

    const firmName = propFirmSettings.firm_name ? String(propFirmSettings.firm_name).trim() : null;
    const accountPhase = propFirmSettings.account_phase ? String(propFirmSettings.account_phase).trim() : null;
    const accountSize = parseNumericField(propFirmSettings.account_size);

    if (accountSize === null || accountSize <= 0) {
      return buildInvalidResult(
        userId,
        'prop',
        'INVALID_PROP_FIRM_ACCOUNT_SIZE',
        `Prop Firm${firmName ? ` (${firmName})` : ''} account size is invalid or missing (${String(propFirmSettings.account_size ?? 'empty')}). Set a positive account size in Prop Firm settings.`,
        { firmName, accountPhase, propFirmSettings, analysisMode, riskRewardStr }
      );
    }

    const rawRiskPerTrade = parseNumericField(propFirmSettings.risk_per_trade);
    const riskPerTradeType: 'PERCENTAGE' | 'AMOUNT' =
      propFirmSettings.risk_per_trade_type === 'AMOUNT' ? 'AMOUNT' : 'PERCENTAGE';

    if (rawRiskPerTrade === null || rawRiskPerTrade <= 0) {
      return buildInvalidResult(
        userId,
        'prop',
        'INVALID_PROP_FIRM_RISK_PER_TRADE',
        `Prop Firm${firmName ? ` (${firmName})` : ''} risk per trade is invalid or missing (${String(propFirmSettings.risk_per_trade ?? 'empty')}).`,
        { firmName, accountPhase, propFirmSettings, analysisMode, riskRewardStr }
      );
    }

    const riskPercentage =
      riskPerTradeType === 'PERCENTAGE'
        ? rawRiskPerTrade
        : (rawRiskPerTrade / accountSize) * 100;
    const riskBudgetDollar =
      riskPerTradeType === 'PERCENTAGE'
        ? (accountSize * rawRiskPerTrade) / 100
        : rawRiskPerTrade;

    if (!Number.isFinite(riskPercentage) || riskPercentage <= 0 || !Number.isFinite(riskBudgetDollar) || riskBudgetDollar <= 0) {
      return buildInvalidResult(
        userId,
        'prop',
        'INVALID_PROP_FIRM_RISK_PER_TRADE',
        `Computed Prop Firm${firmName ? ` (${firmName})` : ''} risk budget is invalid.`,
        { firmName, accountPhase, propFirmSettings, analysisMode, riskRewardStr }
      );
    }

    const dailyLimitRaw = parseNumericField(propFirmSettings.daily_loss_limit);
    const dailyLimitType = propFirmSettings.daily_loss_limit_type === 'AMOUNT' ? 'AMOUNT' : 'PERCENTAGE';
    if (dailyLimitRaw === null || dailyLimitRaw <= 0) {
      return buildInvalidResult(
        userId,
        'prop',
        'INVALID_DAILY_LOSS_LIMIT',
        `Prop Firm${firmName ? ` (${firmName})` : ''} daily_loss_limit is invalid or missing (${String(propFirmSettings.daily_loss_limit ?? 'empty')}). Set a positive daily loss limit.`,
        { firmName, accountPhase, propFirmSettings, analysisMode, riskRewardStr, maxDailyLossExplicitInvalid: true }
      );
    }

    const maxDailyLossAmount =
      dailyLimitType === 'AMOUNT' ? dailyLimitRaw : (accountSize * dailyLimitRaw) / 100;
    const maxDailyRiskStr =
      dailyLimitType === 'AMOUNT' ? `$${dailyLimitRaw}` : `${dailyLimitRaw}%`;

    return {
      valid: true,
      userId,
      accountType: 'prop',
      accountTypeLabel: 'PROP FIRM',
      accountSize,
      riskPercentage,
      riskBudgetDollar,
      riskPerTradeType,
      rawRiskPerTrade,
      positionMode: 'AUTO_RISK',
      preferredLotSize: undefined,
      riskRewardStr,
      maxDailyLossAmount,
      maxDailyRiskStr,
      maxDailyLossConfiguredExplicitly: true,
      maxDailyLossExplicitInvalid: false,
      dailyResetTime: String(propFirmSettings.daily_reset_time || '00:00').trim() || '00:00',
      dailyResetTimezone: String(propFirmSettings.daily_reset_timezone || 'UTC').trim() || 'UTC',
      emergencyLiquidationOnDailyLoss: Boolean(
        propFirmSettings.emergency_liquidation_on_daily_loss === true ||
        tokens.autoLiquidateOnDailyLoss === true
      ),
      analysisMode,
      configSource: 'prop_firm_settings',
      firmName: firmName || 'Prop Firm',
      accountPhase: accountPhase || 'Phase 1',
      propFirmSettings,
      newsRestrictionEnabled: propFirmSettings.news_restriction_enabled === true,
      newsBufferBeforeMinutes: Number(propFirmSettings.news_buffer_before_minutes ?? 5),
      newsBufferAfterMinutes: Number(propFirmSettings.news_buffer_after_minutes ?? 5)
    };
  }

  // PERSONAL account path
  const personalBalance = resolvePersonalCapitalFromPrefs(prefsRecord);
  if (personalBalance === null || personalBalance <= 0) {
    return buildInvalidResult(
      userId,
      'personal',
      'INVALID_PERSONAL_ACCOUNT_SIZE',
      `Personal account capital is invalid or missing (capital=${String(prefsRecord.capital ?? 'empty')}, custom_capital=${String(prefsRecord.custom_capital ?? 'empty')}). Set a positive account balance in Strategy settings.`,
      { analysisMode, riskRewardStr }
    );
  }

  const personalRisk = parseNumericField(prefsRecord.preferred_risk);
  if (personalRisk === null || personalRisk <= 0) {
    return buildInvalidResult(
      userId,
      'personal',
      'INVALID_PERSONAL_RISK',
      `Personal account risk percentage is invalid or missing (${String(prefsRecord.preferred_risk ?? 'empty')}).`,
      { analysisMode, riskRewardStr }
    );
  }

  const explicitPosMode = prefsRecord.position_sizing_mode || prefsRecord.position_mode || tokens.positionMode;
  const positionMode: 'AUTO_RISK' | 'FIXED_LOT' =
    explicitPosMode === 'FIXED_LOT' ? 'FIXED_LOT' : 'AUTO_RISK';

  const explicitLot =
    parseNumericField(prefsRecord.preferred_lot_size) ??
    parseNumericField(prefsRecord.fixed_lot_size) ??
    tokens.fixedLotSize;
  const preferredLotSize = explicitLot !== null && explicitLot > 0 ? explicitLot : undefined;

  // Resolve configured Personal max daily loss in exact USD:
  // Priority: dedicated `max_daily_loss` column -> `|MAXLOSS:<num>` token -> `max_daily_risk`
  // Never replace an explicit limit (e.g. $1.00 or invalid $0) with $100, and never interpret "$1" as "1%".
  let maxDailyLossAmount: number | null = null;
  let maxDailyLossConfiguredExplicitly = false;
  let maxDailyLossExplicitInvalid = false;

  if (prefsRecord.max_daily_loss !== undefined && prefsRecord.max_daily_loss !== null && String(prefsRecord.max_daily_loss).trim() !== '') {
    maxDailyLossConfiguredExplicitly = true;
    const rawColStr = String(prefsRecord.max_daily_loss).trim();
    if (rawColStr.includes('%')) {
      // Dollar-denominated limit must never be confused with a percentage
      maxDailyLossExplicitInvalid = true;
    } else {
      const parsedCol = parseNumericField(rawColStr);
      if (parsedCol !== null && parsedCol > 0) {
        maxDailyLossAmount = parsedCol;
      } else {
        maxDailyLossExplicitInvalid = true;
      }
    }
  } else if (tokens.maxDailyLossExplicitInvalid) {
    maxDailyLossConfiguredExplicitly = true;
    maxDailyLossExplicitInvalid = true;
  } else if (tokens.maxDailyLoss !== undefined) {
    maxDailyLossConfiguredExplicitly = true;
    maxDailyLossAmount = tokens.maxDailyLoss;
  } else if (prefsRecord.max_daily_risk !== undefined && prefsRecord.max_daily_risk !== null && String(prefsRecord.max_daily_risk).trim() !== '') {
    maxDailyLossConfiguredExplicitly = true;
    const rawRiskStr = String(prefsRecord.max_daily_risk).trim();
    const parsedLegacy = parseNumericField(rawRiskStr);
    if (parsedLegacy !== null && parsedLegacy > 0) {
      maxDailyLossAmount = rawRiskStr.endsWith('%')
        ? (personalBalance * parsedLegacy) / 100
        : parsedLegacy;
    } else {
      maxDailyLossExplicitInvalid = true;
    }
  }

  if (maxDailyLossExplicitInvalid) {
    return buildInvalidResult(
      userId,
      'personal',
      'INVALID_DAILY_LOSS_LIMIT',
      `Personal maximum daily loss limit is invalid (${String(prefsRecord.max_daily_loss ?? prefsRecord.max_daily_risk ?? 'invalid')}). Set a positive USD dollar amount (> $0, without '%').`,
      { analysisMode, riskRewardStr, maxDailyLossConfiguredExplicitly: true, maxDailyLossExplicitInvalid: true }
    );
  }

  const effectiveMaxDailyLoss = maxDailyLossAmount !== null ? maxDailyLossAmount : 100;
  const maxDailyRiskStr = String(
    prefsRecord.max_daily_loss ??
    (tokens.maxDailyLoss !== undefined ? `$${tokens.maxDailyLoss}` : undefined) ??
    prefsRecord.max_daily_risk ??
    '$100'
  );
  const dailyResetTime = String(prefsRecord.daily_reset_time || '00:00').trim() || '00:00';
  const dailyResetTimezone = String(
    prefsRecord.daily_reset_timezone || prefsRecord.trading_timezone || prefsRecord.timezone || 'UTC'
  ).trim() || 'UTC';
  const emergencyLiquidationOnDailyLoss = Boolean(
    prefsRecord.emergency_liquidation_on_daily_loss === true ||
    tokens.autoLiquidateOnDailyLoss === true
  );

  return {
    valid: true,
    userId,
    accountType: 'personal',
    accountTypeLabel: 'PERSONAL',
    accountSize: personalBalance,
    riskPercentage: personalRisk,
    riskBudgetDollar: (personalBalance * personalRisk) / 100,
    riskPerTradeType: 'PERCENTAGE',
    rawRiskPerTrade: personalRisk,
    positionMode,
    preferredLotSize,
    riskRewardStr,
    maxDailyLossAmount: effectiveMaxDailyLoss,
    maxDailyRiskStr,
    maxDailyLossConfiguredExplicitly,
    maxDailyLossExplicitInvalid: false,
    dailyResetTime,
    dailyResetTimezone,
    emergencyLiquidationOnDailyLoss,
    analysisMode,
    configSource: 'trading_preferences',
    firmName: null,
    accountPhase: null,
    propFirmSettings: null,
    newsRestrictionEnabled: prefsRecord.news_restriction_enabled === true,
    newsBufferBeforeMinutes: Number(prefsRecord.news_buffer_before_minutes ?? 30),
    newsBufferAfterMinutes: Number(prefsRecord.news_buffer_after_minutes ?? 30)
  };
}
