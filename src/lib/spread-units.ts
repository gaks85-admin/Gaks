import { resolveInstrumentSpec } from './risk-engine.js';

export type SpreadAssetCategory = 'FOREX' | 'FOREX_JPY' | 'METAL' | 'INDEX' | 'CRYPTO';

export interface SpreadUnitSpec {
  canonicalSymbol: string;
  category: SpreadAssetCategory;
  unitSize: number;
  unitLabel: 'pips' | 'pts';
  singularUnit: 'pip' | 'pt';
  recommendedDefaultMax: number;
}

export interface NormalizedSpreadProtectionSettings {
  enabled: boolean;
  defaultMaxSpread: number;
  symbolSpreadLimits: Record<string, number>;
}

export interface SpreadCalculationInput {
  symbol: string;
  bid: number | null | undefined;
  ask: number | null | undefined;
  quoteTimestampMs?: number | null;
  nowMs?: number;
  maxQuoteAgeMs?: number;
  priceHint?: number;
}

export interface SpreadCalculationResult {
  valid: boolean;
  canonicalSymbol: string;
  bid: number | null;
  ask: number | null;
  rawSpread: number | null;
  convertedSpread: number | null;
  unitSize: number;
  unitLabel: 'pips' | 'pts';
  singularUnit: 'pip' | 'pt';
  quoteTimestampMs: number | null;
  errorType?: 'BID_ASK_UNAVAILABLE' | 'INVALID_QUOTE' | 'STALE_QUOTE';
  reason?: string;
}

export const DEFAULT_MAX_SPREAD_PIPS = 2.0;
export const MIN_SPREAD_THRESHOLD = 0.0001;
export const MAX_SPREAD_THRESHOLD = 10000;
export const DEFAULT_MAX_QUOTE_AGE_MS = 30 * 1000;

export const COMMON_SPREAD_SYMBOL_PRESETS = [
  'EURUSD',
  'GBPUSD',
  'USDJPY',
  'XAUUSD',
  'NAS100',
  'US30',
  'BTCUSD'
] as const;

export function sanitizeSpreadSymbolKey(rawSymbol: string): string {
  return String(rawSymbol || '')
    .toUpperCase()
    .trim()
    .replace(/[^A-Z0-9]/g, '');
}

/**
 * Resolves exact unit size and display unit for live spread calculation per instrument class.
 * Standard Forex: 1 pip = 0.0001
 * JPY Forex & Metals (XAUUSD/XAGUSD): 1 pip = 0.01
 * Indices (NAS100, US30, SPX500, etc.): 1 pt = 1.0
 * Crypto: uses symbol/instrument precision (1.0 pts for major USD/USDT pairs like BTC/ETH, 0.01 or 0.0001 for lower-priced pairs)
 */
export function getSpreadUnitSpec(symbol: string, priceHint?: number): SpreadUnitSpec {
  const canonical = sanitizeSpreadSymbolKey(symbol) || 'EURUSD';
  const spec = resolveInstrumentSpec(canonical, priceHint);

  if (spec.assetClass === 'Indices') {
    return {
      canonicalSymbol: canonical,
      category: 'INDEX',
      unitSize: 1.0,
      unitLabel: 'pts',
      singularUnit: 'pt',
      recommendedDefaultMax: 5.0
    };
  }

  if (spec.assetClass === 'Gold') {
    return {
      canonicalSymbol: canonical,
      category: 'METAL',
      unitSize: 0.01,
      unitLabel: 'pips',
      singularUnit: 'pip',
      recommendedDefaultMax: 35.0
    };
  }

  if (spec.assetClass === 'Crypto') {
    const unitSize = spec.pipSize > 0 ? spec.pipSize : 1.0;
    return {
      canonicalSymbol: canonical,
      category: 'CRYPTO',
      unitSize,
      unitLabel: 'pts',
      singularUnit: 'pt',
      recommendedDefaultMax: unitSize >= 1 ? 50.0 : 20.0
    };
  }

  if (canonical.includes('JPY')) {
    return {
      canonicalSymbol: canonical,
      category: 'FOREX_JPY',
      unitSize: 0.01,
      unitLabel: 'pips',
      singularUnit: 'pip',
      recommendedDefaultMax: 2.5
    };
  }

  return {
    canonicalSymbol: canonical,
    category: 'FOREX',
    unitSize: 0.0001,
    unitLabel: 'pips',
    singularUnit: 'pip',
    recommendedDefaultMax: DEFAULT_MAX_SPREAD_PIPS
  };
}

/**
 * Formats spread numbers consistently for user-facing notices (e.g., 2 -> "2.0", 2.8 -> "2.8", 1.25 -> "1.25").
 */
export function formatSpreadNumber(value: number): string {
  if (!Number.isFinite(value)) return '0.0';
  const rounded = Math.round(value * 100) / 100;
  const fixed1 = rounded.toFixed(1);
  if (Math.abs(rounded - parseFloat(fixed1)) < 0.001) {
    return fixed1;
  }
  return rounded.toFixed(2);
}

/**
 * Normalizes persisted trading_preferences fields into safe server-authoritative spread settings.
 * Feature strictly defaults to DISABLED (false) unless explicitly persisted as boolean true.
 */
export function normalizeSpreadProtectionSettings(prefsRecord: any): NormalizedSpreadProtectionSettings {
  const enabled = prefsRecord?.high_spread_protection_enabled === true;

  const rawDefault = Number(prefsRecord?.max_spread_pips);
  const defaultMaxSpread =
    Number.isFinite(rawDefault) && rawDefault > 0 && rawDefault <= MAX_SPREAD_THRESHOLD
      ? Math.round(rawDefault * 10000) / 10000
      : DEFAULT_MAX_SPREAD_PIPS;

  const symbolSpreadLimits: Record<string, number> = {};
  const rawMap = prefsRecord?.symbol_spread_limits;

  if (rawMap && typeof rawMap === 'object' && !Array.isArray(rawMap)) {
    for (const [rawKey, rawVal] of Object.entries(rawMap)) {
      const symKey = sanitizeSpreadSymbolKey(rawKey);
      const numVal = Number(rawVal);
      if (
        symKey.length >= 2 &&
        symKey.length <= 12 &&
        /^[A-Z0-9]+$/.test(symKey) &&
        Number.isFinite(numVal) &&
        numVal > 0 &&
        numVal <= MAX_SPREAD_THRESHOLD
      ) {
        symbolSpreadLimits[symKey] = Math.round(numVal * 10000) / 10000;
      }
    }
  }

  return {
    enabled,
    defaultMaxSpread,
    symbolSpreadLimits
  };
}

/**
 * Strict server/client input validator for saving Spread Protection preferences.
 */
export function validateSpreadProtectionSettingsInput(input: any): {
  valid: boolean;
  error?: string;
  normalized?: {
    high_spread_protection_enabled: boolean;
    max_spread_pips: number;
    symbol_spread_limits: Record<string, number>;
  };
} {
  if (!input || typeof input !== 'object') {
    return { valid: false, error: 'Invalid spread protection payload.' };
  }

  if (typeof input.high_spread_protection_enabled !== 'boolean') {
    return { valid: false, error: 'High spread protection toggle must be a boolean.' };
  }

  const parsedMax = Number(input.max_spread_pips);
  if (!Number.isFinite(parsedMax) || parsedMax <= 0 || parsedMax > MAX_SPREAD_THRESHOLD) {
    return {
      valid: false,
      error: `Maximum allowed spread must be a positive number up to ${MAX_SPREAD_THRESHOLD}.`
    };
  }

  const normalizedLimits: Record<string, number> = {};
  const rawLimits = input.symbol_spread_limits;

  if (rawLimits !== undefined && rawLimits !== null) {
    if (typeof rawLimits !== 'object' || Array.isArray(rawLimits)) {
      return { valid: false, error: 'Symbol-specific spread limits must be an object map.' };
    }
    for (const [rawKey, rawVal] of Object.entries(rawLimits)) {
      const symKey = sanitizeSpreadSymbolKey(rawKey);
      if (symKey.length < 2 || symKey.length > 12 || !/^[A-Z0-9]+$/.test(symKey)) {
        return { valid: false, error: `Invalid trading symbol "${rawKey}" in symbol spread limits.` };
      }
      const numVal = Number(rawVal);
      if (!Number.isFinite(numVal) || numVal <= 0 || numVal > MAX_SPREAD_THRESHOLD) {
        return {
          valid: false,
          error: `Max spread for ${symKey} must be a positive number up to ${MAX_SPREAD_THRESHOLD}.`
        };
      }
      normalizedLimits[symKey] = Math.round(numVal * 10000) / 10000;
    }
  }

  return {
    valid: true,
    normalized: {
      high_spread_protection_enabled: input.high_spread_protection_enabled,
      max_spread_pips: Math.round(parsedMax * 10000) / 10000,
      symbol_spread_limits: normalizedLimits
    }
  };
}

/**
 * Resolves the effective max spread threshold for a given symbol:
 * uses the symbol-specific threshold when configured, otherwise falls back to the user's default limit.
 */
export function resolveEffectiveMaxSpread(
  symbol: string,
  settings: NormalizedSpreadProtectionSettings
): { maxAllowedSpread: number; usedSymbolSpecificLimit: boolean; unitSpec: SpreadUnitSpec } {
  const unitSpec = getSpreadUnitSpec(symbol);
  const symKey = unitSpec.canonicalSymbol;
  const specific = settings.symbolSpreadLimits[symKey];

  if (typeof specific === 'number' && Number.isFinite(specific) && specific > 0) {
    return {
      maxAllowedSpread: specific,
      usedSymbolSpecificLimit: true,
      unitSpec
    };
  }

  return {
    maxAllowedSpread: settings.defaultMaxSpread,
    usedSymbolSpecificLimit: false,
    unitSpec
  };
}

/**
 * Pure live spread validator and unit converter.
 * Rejects missing/zero/negative/crossed quotes and stale timestamps; never uses candle high-low ranges.
 */
export function calculateLiveSpread(input: SpreadCalculationInput): SpreadCalculationResult {
  const canonical = sanitizeSpreadSymbolKey(input.symbol) || 'EURUSD';
  const hasBid = input.bid !== null && input.bid !== undefined;
  const hasAsk = input.ask !== null && input.ask !== undefined;
  const fallbackPriceHint =
    typeof input.priceHint === 'number' && Number.isFinite(input.priceHint) && input.priceHint > 0
      ? input.priceHint
      : (hasBid && typeof input.bid === 'number' && input.bid > 0 ? input.bid : undefined);
  const unitSpec = getSpreadUnitSpec(canonical, fallbackPriceHint);

  if (!hasBid || !hasAsk) {
    return {
      valid: false,
      canonicalSymbol: canonical,
      bid: null,
      ask: null,
      rawSpread: null,
      convertedSpread: null,
      unitSize: unitSpec.unitSize,
      unitLabel: unitSpec.unitLabel,
      singularUnit: unitSpec.singularUnit,
      quoteTimestampMs: null,
      errorType: 'BID_ASK_UNAVAILABLE',
      reason: 'Missing live bid/ask price.'
    };
  }

  const bid = Number(input.bid);
  const ask = Number(input.ask);

  if (!Number.isFinite(bid) || !Number.isFinite(ask) || bid <= 0 || ask <= 0 || ask <= bid) {
    return {
      valid: false,
      canonicalSymbol: canonical,
      bid: Number.isFinite(bid) ? bid : null,
      ask: Number.isFinite(ask) ? ask : null,
      rawSpread: null,
      convertedSpread: null,
      unitSize: unitSpec.unitSize,
      unitLabel: unitSpec.unitLabel,
      singularUnit: unitSpec.singularUnit,
      quoteTimestampMs: null,
      errorType: 'INVALID_QUOTE',
      reason: 'Invalid bid/ask quote (requires bid > 0, ask > 0, and ask > bid).'
    };
  }

  const maxQuoteAgeMs =
    typeof input.maxQuoteAgeMs === 'number' && Number.isFinite(input.maxQuoteAgeMs) && input.maxQuoteAgeMs > 0
      ? input.maxQuoteAgeMs
      : DEFAULT_MAX_QUOTE_AGE_MS;
  const nowMs = typeof input.nowMs === 'number' && Number.isFinite(input.nowMs) ? input.nowMs : Date.now();

  let quoteTimestampMs: number | null = null;
  if (input.quoteTimestampMs !== undefined && input.quoteTimestampMs !== null) {
    const parsedTs = Number(input.quoteTimestampMs);
    if (!Number.isFinite(parsedTs) || parsedTs <= 0) {
      return {
        valid: false,
        canonicalSymbol: canonical,
        bid,
        ask,
        rawSpread: null,
        convertedSpread: null,
        unitSize: unitSpec.unitSize,
        unitLabel: unitSpec.unitLabel,
        singularUnit: unitSpec.singularUnit,
        quoteTimestampMs: null,
        errorType: 'INVALID_QUOTE',
        reason: 'Quote timestamp is invalid.'
      };
    }
    quoteTimestampMs = parsedTs < 1e12 ? parsedTs * 1000 : parsedTs;
    const ageMs = nowMs - quoteTimestampMs;
    if (ageMs > maxQuoteAgeMs || ageMs < -60_000) {
      return {
        valid: false,
        canonicalSymbol: canonical,
        bid,
        ask,
        rawSpread: null,
        convertedSpread: null,
        unitSize: unitSpec.unitSize,
        unitLabel: unitSpec.unitLabel,
        singularUnit: unitSpec.singularUnit,
        quoteTimestampMs,
        errorType: 'STALE_QUOTE',
        reason: `Quote timestamp is stale (age: ${Math.round(ageMs / 1000)}s > ${Math.round(maxQuoteAgeMs / 1000)}s limit).`
      };
    }
  } else {
    return {
      valid: false,
      canonicalSymbol: canonical,
      bid,
      ask,
      rawSpread: null,
      convertedSpread: null,
      unitSize: unitSpec.unitSize,
      unitLabel: unitSpec.unitLabel,
      singularUnit: unitSpec.singularUnit,
      quoteTimestampMs: null,
      errorType: 'INVALID_QUOTE',
      reason: 'Missing quote freshness timestamp.'
    };
  }

  const rawSpread = ask - bid;
  const convertedSpread = Math.round((rawSpread / unitSpec.unitSize) * 10000) / 10000;

  return {
    valid: true,
    canonicalSymbol: canonical,
    bid,
    ask,
    rawSpread,
    convertedSpread,
    unitSize: unitSpec.unitSize,
    unitLabel: unitSpec.unitLabel,
    singularUnit: unitSpec.singularUnit,
    quoteTimestampMs
  };
}

export function buildHighSpreadBlockedMessage(
  actualSpread: number,
  maxAllowedSpread: number,
  unitSpec: Pick<SpreadUnitSpec, 'unitLabel' | 'singularUnit'>
): string {
  const formattedSpread = formatSpreadNumber(actualSpread);
  const formattedLimit = formatSpreadNumber(maxAllowedSpread);
  return `Trade skipped: Current spread (${formattedSpread} ${unitSpec.unitLabel}) exceeds your ${formattedLimit}-${unitSpec.singularUnit} limit. Continuing market monitoring.`;
}

export function buildSpreadDataUnavailableMessage(): string {
  return 'Trade paused: Live spread data is temporarily unavailable. Continuing market monitoring.';
}
