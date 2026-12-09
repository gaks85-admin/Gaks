import { TradingPreferences } from '../types.js';
import { extractAccountTypeTokens } from './prop-firm-service.js';
import { parseNumericField, resolvePersonalCapitalFromPrefs } from './account-config-resolver.js';

export type AssetClass = 'Forex' | 'Gold' | 'Indices' | 'Crypto';

export interface InstrumentSpec {
  symbol: string;
  assetClass: AssetClass;
  contractSize: number;
  minLot: number;
  maxLot: number;
  lotStep: number;
  tickSize: number;
  pipSize: number;
  quoteCurrency: string;
  source: string;
}

const CRYPTO_BASES = new Set([
  'BTC', 'ETH', 'SOL', 'XRP', 'LTC', 'ADA', 'DOGE', 'BNB', 'AVAX', 'DOT',
  'LINK', 'MATIC', 'POL', 'UNI', 'NEAR', 'TRX', 'ATOM', 'BCH', 'SHIB', 'TON',
  'SUI', 'PEPE', 'ARB', 'OP', 'APT', 'AAVE', 'ALGO', 'FIL', 'ICP', 'VET',
  'HBAR', 'XLM', 'FTM', 'SAND', 'MANA', 'AXS', 'CRV', 'MKR', 'SNX', 'COMP',
  'INJ', 'RUNE', 'SEI', 'TIA', 'WIF', 'BONK', 'FLOKI', 'ETC', 'XMR', 'ZEC',
  'DASH', 'EOS', 'XTZ', 'THETA', 'KAVA', 'ZIL', 'ENS', 'LDO', 'CRYPTO'
]);

const APPROX_USD_RATES: Record<string, number> = {
  USD: 1.0,
  USDT: 1.0,
  USDC: 1.0,
  BUSD: 1.0,
  EUR: 1.08,
  GBP: 1.27,
  AUD: 0.65,
  NZD: 0.60,
  CHF: 1 / 0.88,
  CAD: 1 / 1.38,
  JPY: 1 / 150.0,
  HKD: 1 / 7.8,
  SGD: 1 / 1.34,
  CNH: 1 / 7.2,
  CNY: 1 / 7.2,
  SEK: 1 / 10.5,
  NOK: 1 / 10.8,
  DKK: 1 / 6.9,
  MXN: 1 / 18.0,
  ZAR: 1 / 18.0,
  TRY: 1 / 34.0,
  PLN: 1 / 4.0
};

export function resolveInstrumentSpec(symbol: string, priceHint?: number): InstrumentSpec {
  const cleanSym = (symbol || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const cryptoBase = cleanSym.replace(/(USDT|USDC|BUSD|USD|EUR|GBP|JPY|AUD|CAD|CHF)$/, '');

  let assetClass: AssetClass = 'Forex';
  let contractSize = 100000;
  let minLot = 0.01;
  let maxLot = 100;
  let lotStep = 0.01;
  let tickSize = 0.00001;
  let pipSize = 0.0001;
  let quoteCurrency = 'USD';
  let source = 'Forex Specification Resolver';

  if (
    CRYPTO_BASES.has(cleanSym) ||
    CRYPTO_BASES.has(cryptoBase) ||
    cleanSym.includes('CRYPTO') ||
    cleanSym.endsWith('USDT') ||
    cleanSym.endsWith('USDC') ||
    cleanSym.endsWith('BUSD')
  ) {
    assetClass = 'Crypto';
    contractSize = 1;
    minLot = 0.01;
    maxLot = (cryptoBase === 'BTC' || cleanSym.startsWith('BTC')) ? 100 : 10000;
    lotStep = 0.01;
    tickSize = priceHint !== undefined && priceHint > 0 && priceHint < 10 ? 0.0001 : 0.01;
    pipSize = priceHint !== undefined && priceHint > 0 ? (priceHint >= 1000 ? 1.0 : priceHint >= 50 ? 0.01 : priceHint >= 1 ? 0.001 : 0.0001) : 1.0;
    quoteCurrency = cleanSym.endsWith('USDT')
      ? 'USDT'
      : cleanSym.endsWith('USDC')
        ? 'USDC'
        : cleanSym.endsWith('BUSD')
          ? 'BUSD'
          : (cleanSym.length >= 6 && !cleanSym.endsWith('USD') ? cleanSym.substring(cleanSym.length - 3) : 'USD');
    source = 'Crypto Specification Resolver';
  } else if (
    cleanSym.includes('XAU') ||
    cleanSym.includes('GOLD') ||
    cleanSym.includes('XAG') ||
    cleanSym.includes('SILVER')
  ) {
    assetClass = 'Gold';
    contractSize = 100;
    minLot = 0.01;
    maxLot = 100;
    lotStep = 0.01;
    tickSize = 0.01;
    pipSize = 0.01;
    quoteCurrency = 'USD';
    source = 'Metals Specification Resolver';
  } else if (
    cleanSym.includes('NAS') ||
    cleanSym.includes('NDX') ||
    cleanSym.includes('US100') ||
    cleanSym.includes('USTEC') ||
    cleanSym.includes('US30') ||
    cleanSym.includes('DJ30') ||
    cleanSym.includes('WS30') ||
    cleanSym.includes('DOW') ||
    cleanSym.includes('SPX') ||
    cleanSym.includes('SP500') ||
    cleanSym.includes('US500') ||
    cleanSym.includes('US2000') ||
    cleanSym.includes('RUT') ||
    cleanSym.includes('GER') ||
    cleanSym.includes('DE30') ||
    cleanSym.includes('DE40') ||
    cleanSym.includes('DAX') ||
    cleanSym.includes('UK100') ||
    cleanSym.includes('FTSE') ||
    cleanSym.includes('FRA40') ||
    cleanSym.includes('CAC40') ||
    cleanSym.includes('EU50') ||
    cleanSym.includes('STOXX') ||
    cleanSym.includes('JP225') ||
    cleanSym.includes('NIKKEI') ||
    cleanSym.includes('HK50') ||
    cleanSym.includes('HSI') ||
    cleanSym.includes('AUS200') ||
    cleanSym.includes('ASX200') ||
    cleanSym.includes('INDEX')
  ) {
    assetClass = 'Indices';
    contractSize = 1;
    minLot = 0.1;
    maxLot = 1000;
    lotStep = 0.1;
    tickSize = 0.1;
    pipSize = 1.0;
    if (
      cleanSym.includes('GER') ||
      cleanSym.includes('DE30') ||
      cleanSym.includes('DE40') ||
      cleanSym.includes('DAX') ||
      cleanSym.includes('FRA40') ||
      cleanSym.includes('CAC40') ||
      cleanSym.includes('EU50') ||
      cleanSym.includes('STOXX')
    ) {
      quoteCurrency = 'EUR';
    } else if (cleanSym.includes('UK100') || cleanSym.includes('FTSE')) {
      quoteCurrency = 'GBP';
    } else if (cleanSym.includes('JP225') || cleanSym.includes('NIKKEI')) {
      quoteCurrency = 'JPY';
    } else if (cleanSym.includes('HK50') || cleanSym.includes('HSI')) {
      quoteCurrency = 'HKD';
    } else if (cleanSym.includes('AUS200') || cleanSym.includes('ASX200')) {
      quoteCurrency = 'AUD';
    } else {
      quoteCurrency = 'USD';
    }
    source = 'Indices Specification Resolver';
  } else {
    assetClass = 'Forex';
    contractSize = 100000;
    minLot = 0.01;
    maxLot = 100;
    lotStep = 0.01;
    tickSize = cleanSym.includes('JPY') ? 0.001 : 0.00001;
    pipSize = cleanSym.includes('JPY') ? 0.01 : 0.0001;
    quoteCurrency = cleanSym.length >= 6 ? cleanSym.substring(cleanSym.length - 3) : 'USD';
    source = 'Forex Specification Resolver';
  }

  return {
    symbol: cleanSym,
    assetClass,
    contractSize,
    minLot,
    maxLot,
    lotStep,
    tickSize,
    pipSize,
    quoteCurrency,
    source
  };
}

export function getInstrumentContractConfig(symbol: string): InstrumentSpec {
  return resolveInstrumentSpec(symbol);
}

export function parseRiskRewardRatio(ratioStr?: string | null): number {
  if (!ratioStr) return 2;
  const clean = String(ratioStr).trim();
  const parts = clean.split(':');
  if (parts.length === 2) {
    const num = parseFloat(parts[1]);
    if (!isNaN(num) && num > 0) return num;
  }
  const parsed = parseFloat(clean.replace(/[^0-9.]/g, ''));
  return !isNaN(parsed) && parsed > 0 ? parsed : 2;
}

export type PositionSizeRejectionCategory =
  | 'INVALID_ACCOUNT_CONFIG'
  | 'INVALID_TRADE_GEOMETRY'
  | 'MIN_LOT_EXCEEDS_RISK_BUDGET'
  | 'RISK_BUDGET_EXCEEDED'
  | 'INSUFFICIENT_BALANCE';

export interface PositionSizeAccountContext {
  accountType: 'personal' | 'prop';
  firmName?: string | null;
  accountPhase?: string | null;
  accountSize: number;
  riskPercentage: number;
  riskBudgetDollar: number;
  configSource?: string;
}

export interface PositionSizeParams {
  accountSize: number;
  riskPercentage: number;
  entryPrice: number;
  executedEntry?: number;
  stopLoss: number;
  takeProfit?: number;
  geminiTp?: number | null;
  symbol: string;
  instrument?: string;
  direction?: 'BUY' | 'SELL';
  riskRewardStr?: string;
  positionMode?: 'AUTO_RISK' | 'FIXED_LOT';
  preferredLotSize?: number;
  minLot?: number;
  maxLot?: number;
  lotStep?: number;
  contractSize?: number;
  spreadPips?: number;
  slippagePips?: number;
  commissionPerLot?: number;
  accountCurrency?: string;
  conversionRate?: number;
  accountType?: 'personal' | 'prop';
  firmName?: string | null;
  accountPhase?: string | null;
  configSource?: string;
}

export interface PositionSizeResult {
  accepted: boolean;
  lots: number;
  calculatedLotSize: number;
  actualRr?: number;
  entryPrice?: number;
  stopLoss?: number;
  takeProfit?: number;
  riskAmount: number;
  expectedLoss: number;
  expectedProfit?: number;
  reason?: string;
  skipReason?: string;
  rejectionCategory?: PositionSizeRejectionCategory;
  accountContext?: PositionSizeAccountContext;
  executableLotDisplay?: string;
  positionMode?: 'AUTO_RISK' | 'FIXED_LOT';
  exactLotSize?: number;
  rrValidationPassed?: boolean;
  stopDistance?: number;
  minLot?: number;
  lotType?: string;
  contractSize?: number;
  expectedLossAtRequiredLot?: number;
  expectedLossAtMinLot?: number;
}

function getLotTypeLabel(lot: number): string {
  if (lot >= 1.0) return 'Standard Lot';
  if (lot >= 0.1) return 'Mini Lot';
  return 'Micro Lot';
}

function normalizeCurrency(curr: string): string {
  const c = (curr || 'USD').toUpperCase().trim();
  if (c === 'USDT' || c === 'USDC' || c === 'BUSD') return 'USD';
  return c;
}

function resolveQuoteToAccountConversionFactor(
  spec: InstrumentSpec,
  accountCurrency: string,
  entryPrice: number,
  explicitConversionRate?: number
): number {
  if (explicitConversionRate !== undefined && !isNaN(explicitConversionRate) && explicitConversionRate > 0) {
    return explicitConversionRate;
  }

  const normQuote = normalizeCurrency(spec.quoteCurrency);
  const normAccount = normalizeCurrency(accountCurrency);

  if (normQuote === normAccount) {
    return 1.0;
  }

  if (spec.symbol.startsWith(normAccount) && spec.symbol.endsWith(normQuote) && entryPrice > 0) {
    return 1 / entryPrice;
  }

  if (spec.symbol.startsWith(normQuote) && spec.symbol.endsWith(normAccount) && entryPrice > 0) {
    return 1 / entryPrice;
  }

  const quoteUsd = APPROX_USD_RATES[normQuote];
  const accountUsd = APPROX_USD_RATES[normAccount];
  if (quoteUsd && accountUsd && accountUsd > 0) {
    return quoteUsd / accountUsd;
  }

  return 1.0;
}

function getPricePrecision(spec: InstrumentSpec, price: number): number {
  if (spec.assetClass === 'Forex') {
    return spec.symbol.includes('JPY') ? 3 : 5;
  }
  if (price >= 1000) return 2;
  if (price >= 10) return 3;
  return 5;
}

export function extractRiskPreferences(prefsRecord?: Partial<TradingPreferences> | null, _userId?: string) {
  const tokens = extractAccountTypeTokens(prefsRecord?.account_type);
  const resolvedCapital = resolvePersonalCapitalFromPrefs(prefsRecord as Record<string, any> | null | undefined);
  const accountSize = resolvedCapital !== null && resolvedCapital > 0 ? resolvedCapital : 10000;

  let riskPercentage = 1;
  if (prefsRecord?.preferred_risk) {
    const parsed = parseNumericField(prefsRecord.preferred_risk);
    if (parsed !== null && parsed > 0) {
      riskPercentage = parsed;
    }
  }

  let maxDailyLossAmount = tokens.maxDailyLoss ?? 100;
  const maxLossExplicit = prefsRecord?.max_daily_loss ?? prefsRecord?.max_daily_risk;
  if (maxLossExplicit !== undefined && maxLossExplicit !== null && String(maxLossExplicit).trim() !== '') {
    const rawStr = String(maxLossExplicit).trim();
    const parsed = parseNumericField(rawStr);
    if (parsed !== null && parsed > 0) {
      maxDailyLossAmount = rawStr.endsWith('%') ? (accountSize * parsed) / 100 : parsed;
    } else if (parsed !== null && parsed <= 0) {
      maxDailyLossAmount = parsed;
    }
  } else if (tokens.maxDailyLossExplicitInvalid) {
    maxDailyLossAmount = 0;
  }

  const rawPosMode = prefsRecord?.position_sizing_mode || prefsRecord?.position_mode || tokens.positionMode || 'AUTO_RISK';
  const positionMode: 'AUTO_RISK' | 'FIXED_LOT' = rawPosMode === 'FIXED_LOT' ? 'FIXED_LOT' : 'AUTO_RISK';
  const preferredLotSize =
    parseNumericField(prefsRecord?.preferred_lot_size) ??
    parseNumericField(prefsRecord?.fixed_lot_size) ??
    tokens.fixedLotSize;

  return {
    accountType: tokens.accountType,
    accountSize,
    riskPercentage,
    maxDailyLossAmount,
    positionMode,
    preferredLotSize: preferredLotSize !== null && preferredLotSize !== undefined && preferredLotSize > 0 ? preferredLotSize : undefined,
    riskRewardStr: prefsRecord?.risk_reward_ratio || prefsRecord?.risk_reward || '1:2',
    maxDailyRiskStr: prefsRecord?.max_daily_risk || prefsRecord?.max_daily_loss || (tokens.maxDailyLoss ? `$${tokens.maxDailyLoss}` : '3%')
  };
}

export function calculatePositionSize(params: PositionSizeParams): PositionSizeResult {
  const spec = resolveInstrumentSpec(params.symbol || params.instrument || 'EURUSD');

  const {
    accountSize,
    riskPercentage,
    entryPrice,
    stopLoss,
    minLot = spec.minLot,
    maxLot = spec.maxLot,
    lotStep = spec.lotStep,
    contractSize = params.contractSize ?? spec.contractSize,
    positionMode = 'AUTO_RISK',
    preferredLotSize,
    spreadPips = 0,
    slippagePips = 0,
    commissionPerLot = 0,
    direction = 'BUY',
    accountType,
    firmName,
    accountPhase,
    configSource
  } = params;

  const accountDescriptor = accountType === 'prop'
    ? `Prop Firm${firmName ? ` (${firmName})` : ''} `
    : accountType === 'personal'
      ? 'Personal '
      : '';

  const accountContext: PositionSizeAccountContext = {
    accountType: accountType || 'personal',
    firmName: firmName ?? null,
    accountPhase: accountPhase ?? null,
    accountSize: Number.isFinite(accountSize) ? accountSize : 0,
    riskPercentage: Number.isFinite(riskPercentage) ? riskPercentage : 0,
    riskBudgetDollar:
      Number.isFinite(accountSize) && Number.isFinite(riskPercentage) && accountSize > 0 && riskPercentage > 0
        ? Math.round(((accountSize * riskPercentage) / 100) * 100) / 100
        : 0,
    configSource
  };

  const dir = params.direction
    ? (String(params.direction).toUpperCase() === 'SELL' ? 'SELL' : 'BUY')
    : (stopLoss > entryPrice ? 'SELL' : 'BUY');

  if (!Number.isFinite(accountSize) || accountSize <= 0) {
    const reason = `Invalid ${accountDescriptor.trim() ? `${accountDescriptor.trim()} ` : ''}account size (${String(accountSize)})`;
    return {
      accepted: false,
      lots: 0,
      calculatedLotSize: 0,
      riskAmount: 0,
      expectedLoss: 0,
      expectedProfit: 0,
      executableLotDisplay: 'NONE',
      positionMode,
      exactLotSize: 0,
      stopDistance: 0,
      minLot,
      lotType: getLotTypeLabel(minLot),
      contractSize,
      expectedLossAtRequiredLot: 0,
      expectedLossAtMinLot: 0,
      rrValidationPassed: false,
      rejectionCategory: 'INVALID_ACCOUNT_CONFIG',
      accountContext,
      reason,
      skipReason: reason
    };
  }

  if (!Number.isFinite(entryPrice) || entryPrice <= 0 || !Number.isFinite(stopLoss) || stopLoss <= 0) {
    const reason = 'Invalid entry price or stop loss';
    return {
      accepted: false,
      lots: 0,
      calculatedLotSize: 0,
      entryPrice,
      stopLoss,
      riskAmount: 0,
      expectedLoss: 0,
      expectedProfit: 0,
      executableLotDisplay: 'NONE',
      positionMode,
      exactLotSize: 0,
      stopDistance: 0,
      minLot,
      lotType: getLotTypeLabel(minLot),
      contractSize,
      expectedLossAtRequiredLot: 0,
      expectedLossAtMinLot: 0,
      rrValidationPassed: false,
      rejectionCategory: 'INVALID_TRADE_GEOMETRY',
      accountContext,
      reason,
      skipReason: reason
    };
  }

  const pipsToPrice = spec.pipSize;
  const spreadInPrice = spreadPips * pipsToPrice;
  const slippageInPrice = slippagePips * pipsToPrice;

  const theoreticalSlDistance = Math.abs(entryPrice - stopLoss);
  const realizedSlDistance = theoreticalSlDistance + (2 * slippageInPrice) + (spreadInPrice / 2);

  if (theoreticalSlDistance <= 0) {
    const reason = 'Stop loss is equal to entry price';
    return {
      accepted: false,
      lots: 0,
      calculatedLotSize: 0,
      entryPrice,
      stopLoss,
      riskAmount: 0,
      expectedLoss: 0,
      expectedProfit: 0,
      executableLotDisplay: 'NONE',
      positionMode,
      exactLotSize: 0,
      stopDistance: 0,
      minLot,
      lotType: getLotTypeLabel(minLot),
      contractSize,
      expectedLossAtRequiredLot: 0,
      expectedLossAtMinLot: 0,
      rrValidationPassed: false,
      rejectionCategory: 'INVALID_TRADE_GEOMETRY',
      accountContext,
      reason,
      skipReason: reason
    };
  }

  // Resolve Take Profit: explicit takeProfit -> geminiTp -> derived from riskRewardStr
  const explicitTpRaw =
    params.takeProfit !== undefined && params.takeProfit !== null && Number.isFinite(Number(params.takeProfit)) && Number(params.takeProfit) > 0
      ? Number(params.takeProfit)
      : params.geminiTp !== undefined && params.geminiTp !== null && Number.isFinite(Number(params.geminiTp)) && Number(params.geminiTp) > 0
        ? Number(params.geminiTp)
        : undefined;

  const targetRr = parseRiskRewardRatio(params.riskRewardStr);
  const priceDecimals = getPricePrecision(spec, entryPrice);
  const resolvedTp = explicitTpRaw !== undefined
    ? explicitTpRaw
    : Number(
        (dir === 'BUY'
          ? entryPrice + theoreticalSlDistance * targetRr
          : entryPrice - theoreticalSlDistance * targetRr
        ).toFixed(priceDecimals)
      );

  // Directional geometry check (BUY: SL < Entry < TP, SELL: TP < Entry < SL)
  const geometryValid = dir === 'BUY'
    ? (stopLoss < entryPrice && resolvedTp > entryPrice)
    : (stopLoss > entryPrice && resolvedTp < entryPrice);

  if (!geometryValid) {
    const reason = dir === 'BUY'
      ? `Invalid BUY geometry: requires SL (${stopLoss}) < Entry (${entryPrice}) < TP (${resolvedTp}).`
      : `Invalid SELL geometry: requires TP (${resolvedTp}) < Entry (${entryPrice}) < SL (${stopLoss}).`;
    return {
      accepted: false,
      lots: 0,
      calculatedLotSize: 0,
      actualRr: 0,
      rrValidationPassed: false,
      entryPrice,
      stopLoss,
      takeProfit: resolvedTp,
      riskAmount: 0,
      expectedLoss: 0,
      expectedProfit: 0,
      executableLotDisplay: 'NONE',
      positionMode,
      exactLotSize: 0,
      stopDistance: theoreticalSlDistance,
      minLot,
      lotType: getLotTypeLabel(minLot),
      contractSize,
      expectedLossAtRequiredLot: 0,
      expectedLossAtMinLot: 0,
      rejectionCategory: 'INVALID_TRADE_GEOMETRY',
      accountContext,
      reason,
      skipReason: reason
    };
  }

  const tpDistance = Math.abs(resolvedTp - entryPrice);
  const actualRr = theoreticalSlDistance > 0
    ? Math.round((tpDistance / theoreticalSlDistance) * 100) / 100
    : 0;

  // Validate explicit TP meets minimum R:R target
  if (explicitTpRaw !== undefined && actualRr < targetRr - 0.05) {
    const reason = `R:R validation failed: Take Profit yields ${actualRr}:1, below required minimum 1:${targetRr}.`;
    return {
      accepted: false,
      lots: 0,
      calculatedLotSize: 0,
      actualRr,
      rrValidationPassed: false,
      entryPrice,
      stopLoss,
      takeProfit: resolvedTp,
      riskAmount: 0,
      expectedLoss: 0,
      expectedProfit: 0,
      executableLotDisplay: 'NONE',
      positionMode,
      exactLotSize: 0,
      stopDistance: theoreticalSlDistance,
      minLot,
      lotType: getLotTypeLabel(minLot),
      contractSize,
      expectedLossAtRequiredLot: 0,
      expectedLossAtMinLot: 0,
      rejectionCategory: 'INVALID_TRADE_GEOMETRY',
      accountContext,
      reason,
      skipReason: reason
    };
  }

  const accountCurrency = params.accountCurrency || 'USD';
  const conversionFactor = resolveQuoteToAccountConversionFactor(spec, accountCurrency, entryPrice, params.conversionRate);
  const lossPerLot = realizedSlDistance * contractSize * conversionFactor;
  const expectedLossAtMinLot = Math.round((minLot * lossPerLot + minLot * commissionPerLot) * 100) / 100;

  // 1. Handle FIXED_LOT Mode
  if (positionMode === 'FIXED_LOT') {
    if (typeof preferredLotSize !== 'number' || !Number.isFinite(preferredLotSize) || preferredLotSize <= 0) {
      const reason = 'Fixed lot mode enabled but no valid preferred lot size provided.';
      return {
        accepted: false,
        lots: 0,
        calculatedLotSize: 0,
        actualRr,
        rrValidationPassed: true,
        entryPrice,
        stopLoss,
        takeProfit: resolvedTp,
        riskAmount: 0,
        expectedLoss: 0,
        expectedProfit: 0,
        executableLotDisplay: 'NONE',
        positionMode: 'FIXED_LOT',
        exactLotSize: 0,
        stopDistance: theoreticalSlDistance,
        minLot,
        lotType: getLotTypeLabel(minLot),
        contractSize,
        expectedLossAtRequiredLot: 0,
        expectedLossAtMinLot,
        rejectionCategory: 'INVALID_ACCOUNT_CONFIG',
        accountContext,
        reason,
        skipReason: reason
      };
    }

    if (preferredLotSize < minLot - 1e-9) {
      const reason = `Fixed lot (${preferredLotSize}) is below broker minimum lot (${minLot}).`;
      return {
        accepted: false,
        lots: 0,
        calculatedLotSize: 0,
        actualRr,
        rrValidationPassed: true,
        entryPrice,
        stopLoss,
        takeProfit: resolvedTp,
        riskAmount: 0,
        expectedLoss: 0,
        expectedProfit: 0,
        executableLotDisplay: 'NONE',
        positionMode: 'FIXED_LOT',
        exactLotSize: preferredLotSize,
        stopDistance: theoreticalSlDistance,
        minLot,
        lotType: getLotTypeLabel(minLot),
        contractSize,
        expectedLossAtRequiredLot: Math.round((preferredLotSize * lossPerLot + preferredLotSize * commissionPerLot) * 100) / 100,
        expectedLossAtMinLot,
        rejectionCategory: 'MIN_LOT_EXCEEDS_RISK_BUDGET',
        accountContext,
        reason,
        skipReason: reason
      };
    }

    const finalLots = Math.min(preferredLotSize, maxLot);
    const commissionCost = Math.round((commissionPerLot * finalLots) * 100) / 100;
    const expectedLoss = Math.round((finalLots * lossPerLot + commissionCost) * 100) / 100;
    const expectedProfit = Math.round((finalLots * tpDistance * contractSize * conversionFactor) * 100) / 100;

    if (expectedLoss >= accountSize) {
      const reason = `Fixed lot order rejected: Expected loss ($${expectedLoss.toFixed(2)}) exceeds available ${accountDescriptor}account balance ($${accountSize.toFixed(2)}).`;
      return {
        accepted: false,
        lots: 0,
        calculatedLotSize: 0,
        actualRr,
        rrValidationPassed: true,
        entryPrice,
        stopLoss,
        takeProfit: resolvedTp,
        riskAmount: expectedLoss,
        expectedLoss,
        expectedProfit: 0,
        executableLotDisplay: 'NONE',
        positionMode: 'FIXED_LOT',
        exactLotSize: preferredLotSize,
        stopDistance: theoreticalSlDistance,
        minLot,
        lotType: getLotTypeLabel(minLot),
        contractSize,
        expectedLossAtRequiredLot: expectedLoss,
        expectedLossAtMinLot,
        rejectionCategory: 'INSUFFICIENT_BALANCE',
        accountContext,
        reason,
        skipReason: reason
      };
    }

    if (riskPercentage > 0) {
      const riskBudget = (accountSize * riskPercentage) / 100;
      if (expectedLoss > Math.round(riskBudget * 100) / 100) {
        const reason = `Fixed lot order rejected: On a $${accountSize.toFixed(2)} ${accountDescriptor}account, a ${finalLots} lot position risks $${expectedLoss.toFixed(2)} (including spreads, slippage, and commission), which exceeds your ${riskPercentage}% risk budget ($${riskBudget.toFixed(2)}).`;
        return {
          accepted: false,
          lots: 0,
          calculatedLotSize: 0,
          actualRr,
          rrValidationPassed: true,
          entryPrice,
          stopLoss,
          takeProfit: resolvedTp,
          riskAmount: Math.round(riskBudget * 100) / 100,
          expectedLoss,
          expectedProfit: 0,
          executableLotDisplay: 'NONE',
          positionMode: 'FIXED_LOT',
          exactLotSize: preferredLotSize,
          stopDistance: theoreticalSlDistance,
          minLot,
          lotType: getLotTypeLabel(minLot),
          contractSize,
          expectedLossAtRequiredLot: expectedLoss,
          expectedLossAtMinLot,
          rejectionCategory: 'RISK_BUDGET_EXCEEDED',
          accountContext,
          reason,
          skipReason: reason
        };
      }
    }

    return {
      accepted: true,
      lots: finalLots,
      calculatedLotSize: finalLots,
      actualRr,
      rrValidationPassed: true,
      entryPrice,
      stopLoss,
      takeProfit: resolvedTp,
      riskAmount: expectedLoss,
      expectedLoss,
      expectedProfit,
      accountContext,
      executableLotDisplay: finalLots.toFixed(2),
      positionMode: 'FIXED_LOT',
      exactLotSize: finalLots,
      stopDistance: theoreticalSlDistance,
      minLot,
      lotType: getLotTypeLabel(finalLots),
      contractSize,
      expectedLossAtRequiredLot: expectedLoss,
      expectedLossAtMinLot
    };
  }

  // 2. Handle AUTO_RISK Mode
  if (!Number.isFinite(riskPercentage) || riskPercentage <= 0) {
    const reason = `Invalid ${accountDescriptor.trim() ? `${accountDescriptor.trim()} ` : ''}risk percentage (${String(riskPercentage)})`;
    return {
      accepted: false,
      lots: 0,
      calculatedLotSize: 0,
      entryPrice,
      stopLoss,
      takeProfit: resolvedTp,
      riskAmount: 0,
      expectedLoss: 0,
      expectedProfit: 0,
      executableLotDisplay: 'NONE',
      positionMode: 'AUTO_RISK',
      exactLotSize: 0,
      stopDistance: theoreticalSlDistance,
      minLot,
      lotType: getLotTypeLabel(minLot),
      contractSize,
      expectedLossAtRequiredLot: 0,
      expectedLossAtMinLot,
      rrValidationPassed: true,
      rejectionCategory: 'INVALID_ACCOUNT_CONFIG',
      accountContext,
      reason,
      skipReason: reason
    };
  }

  const riskAmount = (accountSize * riskPercentage) / 100;
  const rawLots = riskAmount / (lossPerLot + commissionPerLot);
  const exactLotSize = Math.round(rawLots * 10000) / 10000;
  const expectedLossAtRequiredLot = Math.round((rawLots * lossPerLot + rawLots * commissionPerLot) * 100) / 100;

  const steppedLots = Math.floor((rawLots + 1e-9) / lotStep) * lotStep;
  const roundedLots = Math.round(steppedLots * 100) / 100;
  let finalLots = roundedLots;

  if (finalLots < minLot) {
    const roundedRiskBudget = Math.floor(riskAmount * 100) / 100;
    if (expectedLossAtMinLot > roundedRiskBudget + 0.00001) {
      const reason = `Order rejected: On a $${accountSize.toFixed(2)} ${accountDescriptor}account, the smallest trade (${minLot} lot) risks $${expectedLossAtMinLot.toFixed(2)} (including commissions/costs), which exceeds your ${riskPercentage}% budget ($${roundedRiskBudget.toFixed(2)}).`;
      return {
        accepted: false,
        lots: 0,
        calculatedLotSize: 0,
        actualRr,
        rrValidationPassed: true,
        entryPrice,
        stopLoss,
        takeProfit: resolvedTp,
        riskAmount: roundedRiskBudget,
        expectedLoss: expectedLossAtMinLot,
        expectedProfit: 0,
        executableLotDisplay: 'NONE',
        positionMode: 'AUTO_RISK',
        exactLotSize,
        stopDistance: theoreticalSlDistance,
        minLot,
        lotType: getLotTypeLabel(minLot),
        contractSize,
        expectedLossAtRequiredLot,
        expectedLossAtMinLot,
        rejectionCategory: 'MIN_LOT_EXCEEDS_RISK_BUDGET',
        accountContext,
        reason,
        skipReason: reason
      };
    }

    if (expectedLossAtMinLot < accountSize) {
      finalLots = minLot;
    } else {
      const reason = `Insufficient balance: Broker minimum lot (${minLot}) risks $${expectedLossAtMinLot.toFixed(2)} but your ${accountDescriptor}account only has $${accountSize.toFixed(2)} available.`;
      return {
        accepted: false,
        lots: 0,
        calculatedLotSize: 0,
        actualRr,
        rrValidationPassed: true,
        entryPrice,
        stopLoss,
        takeProfit: resolvedTp,
        riskAmount: Math.round(riskAmount * 100) / 100,
        expectedLoss: expectedLossAtMinLot,
        expectedProfit: 0,
        executableLotDisplay: 'NONE',
        positionMode: 'AUTO_RISK',
        exactLotSize,
        stopDistance: theoreticalSlDistance,
        minLot,
        lotType: getLotTypeLabel(minLot),
        contractSize,
        expectedLossAtRequiredLot,
        expectedLossAtMinLot,
        rejectionCategory: 'INSUFFICIENT_BALANCE',
        accountContext,
        reason,
        skipReason: reason
      };
    }
  }

  finalLots = Math.min(finalLots, maxLot);
  const finalCommissionCost = Math.round((finalLots * commissionPerLot) * 100) / 100;
  const expectedLoss = Math.round((finalLots * lossPerLot + finalCommissionCost) * 100) / 100;
  const expectedProfit = Math.round((finalLots * tpDistance * contractSize * conversionFactor) * 100) / 100;

  if (expectedLoss >= accountSize) {
    const reason = `Order rejected: Expected loss ($${expectedLoss.toFixed(2)}) exceeds available ${accountDescriptor}account balance ($${accountSize.toFixed(2)}).`;
    return {
      accepted: false,
      lots: 0,
      calculatedLotSize: 0,
      actualRr,
      rrValidationPassed: true,
      entryPrice,
      stopLoss,
      takeProfit: resolvedTp,
      riskAmount: Math.round(riskAmount * 100) / 100,
      expectedLoss,
      expectedProfit: 0,
      executableLotDisplay: 'NONE',
      positionMode: 'AUTO_RISK',
      exactLotSize,
      stopDistance: theoreticalSlDistance,
      minLot,
      lotType: getLotTypeLabel(finalLots),
      contractSize,
      expectedLossAtRequiredLot,
      expectedLossAtMinLot,
      rejectionCategory: 'INSUFFICIENT_BALANCE',
      accountContext,
      reason,
      skipReason: reason
    };
  }

  const roundedRiskBudget = Math.floor(riskAmount * 100) / 100;
  if (expectedLoss > roundedRiskBudget + 0.00001) {
    const reason = `Order rejected: On a $${accountSize.toFixed(2)} ${accountDescriptor}account, calculated risk ($${expectedLoss.toFixed(2)}) exceeds your strict ${riskPercentage}% budget ($${roundedRiskBudget.toFixed(2)}). Try increasing balance or reducing stop loss distance.`;
    return {
      accepted: false,
      lots: 0,
      calculatedLotSize: 0,
      actualRr,
      rrValidationPassed: true,
      entryPrice,
      stopLoss,
      takeProfit: resolvedTp,
      riskAmount: roundedRiskBudget,
      expectedLoss,
      expectedProfit: 0,
      executableLotDisplay: 'NONE',
      positionMode: 'AUTO_RISK',
      exactLotSize,
      stopDistance: theoreticalSlDistance,
      minLot,
      lotType: getLotTypeLabel(finalLots),
      contractSize,
      expectedLossAtRequiredLot,
      expectedLossAtMinLot,
      rejectionCategory: 'RISK_BUDGET_EXCEEDED',
      accountContext,
      reason,
      skipReason: reason
    };
  }

  return {
    accepted: true,
    lots: finalLots,
    calculatedLotSize: finalLots,
    actualRr,
    rrValidationPassed: true,
    entryPrice,
    stopLoss,
    takeProfit: resolvedTp,
    riskAmount: Math.round(riskAmount * 100) / 100,
    expectedLoss,
    expectedProfit,
    accountContext,
    executableLotDisplay: finalLots.toFixed(2),
    positionMode: 'AUTO_RISK',
    exactLotSize,
    stopDistance: theoreticalSlDistance,
    minLot,
    lotType: getLotTypeLabel(finalLots),
    contractSize,
    expectedLossAtRequiredLot,
    expectedLossAtMinLot
  };
}
