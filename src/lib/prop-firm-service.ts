import { resolveInstrumentSpec } from './risk-engine.js';

export type AccountType = 'personal' | 'prop';

export interface PropFirmSettings {
  id?: string;
  user_id: string;
  firm_name: string;
  account_phase: string;
  account_size: number;
  profit_target?: number | null;
  profit_target_type?: 'PERCENTAGE' | 'AMOUNT' | null;
  daily_loss_limit: number;
  daily_loss_limit_type: 'PERCENTAGE' | 'AMOUNT';
  daily_loss_calculation_basis: 'BALANCE' | 'EQUITY';
  daily_reset_time?: string | null;
  daily_reset_timezone?: string | null;
  maximum_drawdown: number;
  drawdown_type: 'STATIC' | 'TRAILING';
  drawdown_calculation_basis: 'BALANCE' | 'EQUITY';
  risk_per_trade: number;
  risk_per_trade_type: 'PERCENTAGE' | 'AMOUNT';
  maximum_trades_per_day?: number | null;
  news_restriction_enabled: boolean;
  news_buffer_before_minutes: number;
  news_buffer_after_minutes: number;
  emergency_liquidation_on_daily_loss?: boolean | null;
  high_watermark_balance?: number | null;
  high_watermark_equity?: number | null;
  adaptive_risk_enabled?: boolean | null;
  normal_daily_budget_pct?: number | null;
  strong_daily_budget_pct?: number | null;
  cautious_daily_budget_pct?: number | null;
  consecutive_loss_pause_threshold?: number | null;
  created_at?: string;
  updated_at?: string;
}

export interface ResolvedAdaptivePropFirmConfig {
  valid: boolean;
  error?: string;
  adaptiveRiskEnabled: boolean;
  normalDailyBudgetPct: number;
  strongDailyBudgetPct: number;
  cautiousDailyBudgetPct: number;
  consecutiveLossPauseThreshold: number;
}

export function resolveAdaptiveRiskConfig(settings?: Partial<PropFirmSettings> | null): ResolvedAdaptivePropFirmConfig {
  const adaptiveRiskEnabled = settings?.adaptive_risk_enabled !== false;
  const rawNormal = settings?.normal_daily_budget_pct;
  const rawStrong = settings?.strong_daily_budget_pct;
  const rawCautious = settings?.cautious_daily_budget_pct;
  const rawThreshold = settings?.consecutive_loss_pause_threshold;

  const normalDailyBudgetPct = rawNormal == null ? 1.0 : Number(rawNormal);
  const strongDailyBudgetPct = rawStrong == null ? 2.0 : Number(rawStrong);
  const cautiousDailyBudgetPct = rawCautious == null ? 0.5 : Number(rawCautious);
  const consecutiveLossPauseThreshold = rawThreshold == null ? 2 : Number(rawThreshold);

  if (!Number.isFinite(normalDailyBudgetPct) || normalDailyBudgetPct <= 0 || normalDailyBudgetPct > 100) {
    return {
      valid: false,
      error: `Invalid normal_daily_budget_pct: ${String(rawNormal)}`,
      adaptiveRiskEnabled,
      normalDailyBudgetPct: 1.0,
      strongDailyBudgetPct: 2.0,
      cautiousDailyBudgetPct: 0.5,
      consecutiveLossPauseThreshold: 2
    };
  }
  if (!Number.isFinite(strongDailyBudgetPct) || strongDailyBudgetPct <= 0 || strongDailyBudgetPct > 100) {
    return {
      valid: false,
      error: `Invalid strong_daily_budget_pct: ${String(rawStrong)}`,
      adaptiveRiskEnabled,
      normalDailyBudgetPct,
      strongDailyBudgetPct: 2.0,
      cautiousDailyBudgetPct,
      consecutiveLossPauseThreshold
    };
  }
  if (!Number.isFinite(cautiousDailyBudgetPct) || cautiousDailyBudgetPct <= 0 || cautiousDailyBudgetPct > 100) {
    return {
      valid: false,
      error: `Invalid cautious_daily_budget_pct: ${String(rawCautious)}`,
      adaptiveRiskEnabled,
      normalDailyBudgetPct,
      strongDailyBudgetPct,
      cautiousDailyBudgetPct: 0.5,
      consecutiveLossPauseThreshold
    };
  }
  if (
    !Number.isFinite(consecutiveLossPauseThreshold) ||
    !Number.isInteger(consecutiveLossPauseThreshold) ||
    consecutiveLossPauseThreshold < 1 ||
    consecutiveLossPauseThreshold > 10
  ) {
    return {
      valid: false,
      error: `Invalid consecutive_loss_pause_threshold: ${String(rawThreshold)}`,
      adaptiveRiskEnabled,
      normalDailyBudgetPct,
      strongDailyBudgetPct,
      cautiousDailyBudgetPct,
      consecutiveLossPauseThreshold: 2
    };
  }

  return {
    valid: true,
    adaptiveRiskEnabled,
    normalDailyBudgetPct,
    strongDailyBudgetPct,
    cautiousDailyBudgetPct,
    consecutiveLossPauseThreshold
  };
}

export interface AccountTypeTokens {
  raw: string;
  accountType: AccountType;
  isExplicit: boolean;
  positionMode?: 'AUTO_RISK' | 'FIXED_LOT';
  fixedLotSize?: number;
  maxDailyLoss?: number;
  maxDailyLossExplicitInvalid?: boolean;
  autoLiquidateOnDailyLoss?: boolean;
  analysisMode?: 'HYBRID' | 'RULE_ONLY' | 'AI_ONLY';
  zoneBoundaryMode?: 'FULL_CANDLE' | 'BODY_TO_WICK';
}

const isPropToken = (token: string): boolean => (
  token === 'prop' ||
  token === 'prop_firm' ||
  token === 'propfirm' ||
  token === 'acct_type:prop' ||
  token === 'acct_type:prop_firm' ||
  token === 'acct_type:propfirm' ||
  token.endsWith(':prop') ||
  token.endsWith(':prop_firm')
);

const isPersonalToken = (token: string): boolean => (
  token === 'personal' ||
  token === 'personal_account' ||
  token === 'acct_type:personal' ||
  token.endsWith(':personal')
);

export function extractAccountTypeTokens(rawType?: string | null): AccountTypeTokens {
  if (!rawType) {
    return { raw: '', accountType: 'personal', isExplicit: false };
  }
  const raw = String(rawType).trim();
  const clean = raw.toLowerCase();
  if (!clean) {
    return { raw, accountType: 'personal', isExplicit: false };
  }

  const segments = clean.split('|').map(s => s.trim()).filter(Boolean);
  const primary = segments[0] || clean;

  let accountType: AccountType = 'personal';
  let isExplicit = false;

  if (isPropToken(primary)) {
    accountType = 'prop';
    isExplicit = true;
  } else if (isPersonalToken(primary)) {
    accountType = 'personal';
    isExplicit = true;
  } else {
    for (const seg of segments) {
      if (seg.startsWith('acct_type:') || seg === 'prop' || seg === 'prop_firm' || seg === 'propfirm') {
        if (isPropToken(seg)) {
          accountType = 'prop';
          isExplicit = true;
          break;
        }
        if (isPersonalToken(seg)) {
          accountType = 'personal';
          isExplicit = true;
          break;
        }
      }
    }
  }

  let positionMode: 'AUTO_RISK' | 'FIXED_LOT' | undefined;
  let fixedLotSize: number | undefined;
  let maxDailyLoss: number | undefined;
  let maxDailyLossExplicitInvalid = false;
  let autoLiquidateOnDailyLoss: boolean | undefined;
  let analysisMode: 'HYBRID' | 'RULE_ONLY' | 'AI_ONLY' | undefined;
  let zoneBoundaryMode: 'FULL_CANDLE' | 'BODY_TO_WICK' | undefined;

  for (const seg of segments) {
    const upper = seg.toUpperCase();
    if (upper === 'MODE:FIXED_LOT') {
      positionMode = 'FIXED_LOT';
    } else if (upper === 'MODE:AUTO_RISK') {
      positionMode = 'AUTO_RISK';
    } else if (upper.startsWith('LOT:')) {
      const lotNum = parseFloat(upper.slice(4).replace(/[^0-9.]/g, ''));
      if (Number.isFinite(lotNum) && lotNum > 0) fixedLotSize = lotNum;
    } else if (upper.startsWith('MAXLOSS:')) {
      const rawVal = upper.slice(8).trim();
      if (rawVal.includes('%')) {
        maxDailyLossExplicitInvalid = true;
      } else {
        const cleanedVal = rawVal.replace(/[$,\s]/g, '');
        const maxNum = /^-?[0-9]+(?:\.[0-9]+)?$/.test(cleanedVal) ? Number(cleanedVal) : NaN;
        if (Number.isFinite(maxNum) && maxNum > 0) {
          maxDailyLoss = maxNum;
        } else if (rawVal.length > 0) {
          maxDailyLossExplicitInvalid = true;
        }
      }
    } else if (upper === 'AUTOLIQ:TRUE' || upper === 'AUTOLIQ:1') {
      autoLiquidateOnDailyLoss = true;
    } else if (upper === 'AUTOLIQ:FALSE' || upper === 'AUTOLIQ:0') {
      autoLiquidateOnDailyLoss = false;
    } else if (upper.startsWith('ANALYSIS:')) {
      const modeVal = upper.slice(9).trim();
      if (modeVal === 'HYBRID' || modeVal === 'RULE_ONLY' || modeVal === 'AI_ONLY') {
        analysisMode = modeVal;
      }
    } else if (upper.startsWith('ZONEMODE:')) {
      const zmVal = upper.slice(9).trim();
      if (zmVal === 'FULL_CANDLE' || zmVal === 'BODY_TO_WICK') {
        zoneBoundaryMode = zmVal;
      }
    }
  }

  return {
    raw,
    accountType,
    isExplicit,
    positionMode,
    fixedLotSize,
    maxDailyLoss,
    maxDailyLossExplicitInvalid,
    autoLiquidateOnDailyLoss,
    analysisMode,
    zoneBoundaryMode
  };
}

export function resolvePersistedAccountType(rawType?: string | null): AccountType {
  return extractAccountTypeTokens(rawType).accountType;
}

export interface PropFirmSettingsFetchResult {
  settings: PropFirmSettings | null;
  error: string | null;
}

export async function getPropFirmSettingsWithStatus(
  supabaseClient: any,
  userId: string
): Promise<PropFirmSettingsFetchResult> {
  if (!supabaseClient || !userId) {
    return { settings: null, error: !supabaseClient ? 'Supabase client unavailable' : 'User ID missing' };
  }
  try {
    const { data, error } = await supabaseClient
      .from('prop_firm_settings')
      .select('*')
      .eq('user_id', userId)
      .maybeSingle();
    if (error) {
      return { settings: null, error: error.message || String(error) };
    }
    return { settings: (data as PropFirmSettings) || null, error: null };
  } catch (err: any) {
    return { settings: null, error: err?.message || 'Failed to query prop_firm_settings' };
  }
}

export async function getPropFirmSettings(supabaseClient: any, userId: string): Promise<PropFirmSettings | null> {
  const res = await getPropFirmSettingsWithStatus(supabaseClient, userId);
  return res.settings;
}

export async function savePropFirmSettings(
  supabaseClient: any,
  userIdOrSettings: string | Partial<PropFirmSettings>,
  maybeSettings?: Partial<PropFirmSettings>
) {
  if (!supabaseClient) return { data: null, error: null };
  try {
    let payload: any = {};
    if (typeof userIdOrSettings === 'string') {
      payload = { user_id: userIdOrSettings, ...(maybeSettings || {}) };
    } else {
      payload = { ...(userIdOrSettings || {}) };
    }

    if (!payload.user_id) {
      return { data: null, error: new Error('Missing user_id for prop firm settings') };
    }

    // Preserve existing high watermarks when incoming payload sends null/undefined
    if (payload.high_watermark_balance == null || payload.high_watermark_equity == null) {
      try {
        const existing = await getPropFirmSettings(supabaseClient, payload.user_id);
        if (existing) {
          if (payload.high_watermark_balance == null && existing.high_watermark_balance != null) {
            payload.high_watermark_balance = existing.high_watermark_balance;
          }
          if (payload.high_watermark_equity == null && existing.high_watermark_equity != null) {
            payload.high_watermark_equity = existing.high_watermark_equity;
          }
        }
      } catch {
        // ignore if select fails
      }
    }

    const executeUpsert = async (p: Record<string, any>) => {
      const q: any = supabaseClient
        .from('prop_firm_settings')
        .upsert(p, { onConflict: 'user_id' });
      if (q && typeof q.select === 'function') {
        const { data, error } = await q.select().maybeSingle();
        return { data, error };
      }
      const res = await q;
      return { data: res?.data ?? p, error: res?.error ?? null };
    };

    const firstRes = await executeUpsert(payload);
    const errMsg = String(firstRes.error?.message || firstRes.error || '');
    if (
      firstRes.error &&
      (errMsg.includes('adaptive_risk_enabled') ||
        errMsg.includes('normal_daily_budget_pct') ||
        errMsg.includes('strong_daily_budget_pct') ||
        errMsg.includes('cautious_daily_budget_pct') ||
        errMsg.includes('consecutive_loss_pause_threshold'))
    ) {
      const stripped = { ...payload };
      delete stripped.adaptive_risk_enabled;
      delete stripped.normal_daily_budget_pct;
      delete stripped.strong_daily_budget_pct;
      delete stripped.cautious_daily_budget_pct;
      delete stripped.consecutive_loss_pause_threshold;
      return await executeUpsert(stripped);
    }
    return firstRes;
  } catch (err: any) {
    return { data: null, error: err };
  }
}

export interface HwmSyncParams {
  accountSize?: number;
  currentBalance?: number;
  currentEquity?: number;
  existingHwmBalance?: number;
  existingHwmEquity?: number;
}

export async function syncPropFirmHighWatermarks(
  supabaseClient: any,
  userId: string,
  balanceOrParams: number | HwmSyncParams
): Promise<{ error: any; highWatermarkBalance?: number; highWatermarkEquity?: number }> {
  let bal: number;
  let eq: number | undefined;

  if (typeof balanceOrParams === 'number') {
    bal = balanceOrParams;
    eq = balanceOrParams;
  } else {
    const existingBal = balanceOrParams.existingHwmBalance ?? balanceOrParams.accountSize ?? 0;
    const existingEq = balanceOrParams.existingHwmEquity ?? balanceOrParams.accountSize ?? 0;
    bal = Math.max(existingBal, balanceOrParams.currentBalance ?? 0);
    eq = Math.max(existingEq, balanceOrParams.currentEquity ?? 0);
  }

  if (supabaseClient && userId) {
    try {
      await supabaseClient
        .from('prop_firm_settings')
        .update({
          high_watermark_balance: bal,
          high_watermark_equity: eq,
          updated_at: new Date().toISOString()
        })
        .eq('user_id', userId);
    } catch (err: any) {
      return { error: err, highWatermarkBalance: bal, highWatermarkEquity: eq };
    }
  }
  return { error: null, highWatermarkBalance: bal, highWatermarkEquity: eq };
}

function resolveValidTimezone(tz?: string | null): string {
  const candidate = (tz || 'UTC').trim() || 'UTC';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: candidate });
    return candidate;
  } catch {
    return 'UTC';
  }
}

function getZonedDateParts(date: Date, timeZone: string): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
} {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  });
  const parts = formatter.formatToParts(date);
  const get = (type: string) => {
    const found = parts.find(p => p.type === type);
    return found ? parseInt(found.value, 10) : 0;
  };
  return {
    year: get('year'),
    month: get('month'),
    day: get('day'),
    hour: get('hour') % 24,
    minute: get('minute'),
    second: get('second')
  };
}

function zonedWallTimeToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string
): Date {
  if (timeZone === 'UTC' || timeZone === 'Etc/UTC') {
    return new Date(Date.UTC(year, month - 1, day, hour, minute, 0, 0));
  }
  let guessMs = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  // Two-pass fixed-point iteration resolves DST / IANA offsets accurately
  for (let i = 0; i < 3; i++) {
    const parts = getZonedDateParts(new Date(guessMs), timeZone);
    const desiredAsUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
    const actualAsUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, 0, 0);
    const delta = desiredAsUtc - actualAsUtc;
    if (delta === 0) break;
    guessMs += delta;
  }
  return new Date(guessMs);
}

function parseResetTime(resetTime?: string | null): { hours: number; minutes: number } {
  let hours = 0;
  let minutes = 0;
  if (typeof resetTime === 'string' && resetTime.includes(':')) {
    const [h, m] = resetTime.split(':').map(n => parseInt(n, 10));
    if (Number.isFinite(h) && h >= 0 && h <= 23) hours = h;
    if (Number.isFinite(m) && m >= 0 && m <= 59) minutes = m;
  }
  return { hours, minutes };
}

export function formatTradingDayKey(boundaryUtc: Date, tz?: string | null): string {
  const safeTz = resolveValidTimezone(tz);
  const p = getZonedDateParts(boundaryUtc, safeTz);
  return `${String(p.year).padStart(4, '0')}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

export function computePropFirmResetBoundaryUtc(
  resetTimeOrNow?: string | Date,
  nowOrTz?: Date | string,
  tz?: string | null
): Date {
  let now = new Date();
  let resetTimeStr: string | undefined;

  if (resetTimeOrNow instanceof Date) {
    now = resetTimeOrNow;
  } else if (typeof resetTimeOrNow === 'string') {
    resetTimeStr = resetTimeOrNow;
  }
  if (nowOrTz instanceof Date) {
    now = nowOrTz;
  }

  const resolvedTz = resolveValidTimezone(
    typeof tz === 'string' && tz.trim()
      ? tz
      : (typeof nowOrTz === 'string' ? nowOrTz : 'UTC')
  );
  const { hours, minutes } = parseResetTime(resetTimeStr);

  if (resolvedTz === 'UTC') {
    const boundary = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), hours, minutes, 0, 0));
    if (boundary.getTime() > now.getTime()) {
      boundary.setUTCDate(boundary.getUTCDate() - 1);
    }
    return boundary;
  }

  const localNow = getZonedDateParts(now, resolvedTz);
  let boundary = zonedWallTimeToUtc(localNow.year, localNow.month, localNow.day, hours, minutes, resolvedTz);
  if (boundary.getTime() > now.getTime()) {
    const prevDayRef = new Date(Date.UTC(localNow.year, localNow.month - 1, localNow.day - 1, 12, 0, 0));
    const prevParts = getZonedDateParts(prevDayRef, resolvedTz);
    boundary = zonedWallTimeToUtc(prevParts.year, prevParts.month, prevParts.day, hours, minutes, resolvedTz);
  }
  return boundary;
}

export function computeNextResetBoundaryUtc(
  resetTime?: string | null,
  now: Date = new Date(),
  tz?: string | null
): Date {
  const resolvedTz = resolveValidTimezone(tz);
  const { hours, minutes } = parseResetTime(resetTime);

  if (resolvedTz === 'UTC') {
    const boundary = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), hours, minutes, 0, 0));
    if (boundary.getTime() <= now.getTime()) {
      boundary.setUTCDate(boundary.getUTCDate() + 1);
    }
    return boundary;
  }

  const localNow = getZonedDateParts(now, resolvedTz);
  let boundary = zonedWallTimeToUtc(localNow.year, localNow.month, localNow.day, hours, minutes, resolvedTz);
  if (boundary.getTime() <= now.getTime()) {
    const nextDayRef = new Date(Date.UTC(localNow.year, localNow.month - 1, localNow.day + 1, 12, 0, 0));
    const nextParts = getZonedDateParts(nextDayRef, resolvedTz);
    boundary = zonedWallTimeToUtc(nextParts.year, nextParts.month, nextParts.day, hours, minutes, resolvedTz);
  }
  return boundary;
}

export function calculateSingleOpenWatcherRisk(watchers: any[]): number {
  return (watchers || []).reduce((sum, w) => sum + (Number(w.risk_amount) || 0), 0);
}

export function calculateSingleOpenWatcherFloatingPnl(
  watcher: any,
  quote: { bid: number; ask: number },
  marketPricesBySymbol: Record<string, number> = {}
): { success: boolean; pnl: number; reason?: string } {
  if (!watcher || !quote) return { success: false, pnl: 0, reason: 'Missing watcher or quote' };
  const entryPrice = Number(watcher.entry_price);
  const lotSize = Number(watcher.lot_size);
  if (!Number.isFinite(entryPrice) || !Number.isFinite(lotSize) || lotSize <= 0) {
    return { success: false, pnl: 0, reason: 'Invalid entryPrice or lotSize' };
  }
  const symbol = String(watcher.selected_pair || watcher.symbol || 'EURUSD').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const spec = resolveInstrumentSpec(symbol, entryPrice);
  const contractSize = Number(watcher.contract_size || spec.contractSize || 100000);
  const isBuy = String(watcher.direction || 'BUY').toUpperCase() === 'BUY';
  const exitPrice = isBuy ? Number(quote.bid) : Number(quote.ask);
  if (!Number.isFinite(exitPrice) || exitPrice <= 0) {
    return { success: false, pnl: 0, reason: 'Invalid exitPrice' };
  }

  const quotePnl = (exitPrice - entryPrice) * lotSize * (isBuy ? contractSize : -contractSize);

  const quoteCurrency = spec.quoteCurrency || 'USD';
  if (quoteCurrency === 'USD' || quoteCurrency === 'USDT' || quoteCurrency === 'USDC' || quoteCurrency === 'BUSD') {
    return { success: true, pnl: quotePnl };
  }

  // Direct USD-base pair (e.g. USDJPY, USDCAD, USDCHF)
  if (symbol.startsWith('USD')) {
    return { success: true, pnl: quotePnl / exitPrice };
  }

  // Cross pair: convert quote currency to USD
  const usdPair = `USD${quoteCurrency}`;
  const quoteUsdPair = `${quoteCurrency}USD`;
  if (marketPricesBySymbol[usdPair] && marketPricesBySymbol[usdPair] > 0) {
    return { success: true, pnl: quotePnl / marketPricesBySymbol[usdPair] };
  }
  if (marketPricesBySymbol[quoteUsdPair] && marketPricesBySymbol[quoteUsdPair] > 0) {
    return { success: true, pnl: quotePnl * marketPricesBySymbol[quoteUsdPair] };
  }

  return { success: false, pnl: 0, reason: `Missing FX conversion rate for ${quoteCurrency} to USD` };
}

export async function computeAggregateOpenTradesFloatingPnl(
  watchers: any[],
  marketPrices: { marketPricesBySymbol?: Record<string, number>; priceQuoteLoader?: (sym: string) => Promise<any> }
): Promise<{ success: boolean; pnl: number; reason?: string }> {
  let totalPnl = 0;
  const pricesMap = marketPrices?.marketPricesBySymbol || {};
  for (const w of watchers || []) {
    if (w.trade_status && w.trade_status !== 'ACTIVE') continue;
    const sym = String(w.selected_pair || w.symbol || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    let price = pricesMap[sym] ?? pricesMap[w.selected_pair];
    if (!price && marketPrices?.priceQuoteLoader) {
      const loaded = await marketPrices.priceQuoteLoader(sym);
      if (loaded && typeof loaded === 'number') price = loaded;
      else if (loaded && typeof loaded.price === 'number') price = loaded.price;
    }
    if (!price) return { success: false, pnl: 0, reason: `Missing price for open position ${sym}` };
    const res = calculateSingleOpenWatcherFloatingPnl(w, { bid: price, ask: price }, pricesMap);
    if (!res.success) return { success: false, pnl: 0, reason: res.reason };
    totalPnl += res.pnl;
  }
  return { success: true, pnl: totalPnl };
}


