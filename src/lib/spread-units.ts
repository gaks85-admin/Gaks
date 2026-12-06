export type SpreadAssetCategory = 'FOREX' | 'FOREX_JPY' | 'METAL' | 'INDEX' | 'CRYPTO';

export interface SpreadUnitSpec {
  canonicalSymbol: string;
  category: SpreadAssetCategory;
  /** Standard pip increment where pip convention applies (Forex, Metals); null for point-based Indices/Crypto */
  pipSize: number | null;
  /** Minimum quoted price tick increment */
  tickSize: number;
  /** Single whole point increment */
  pointSize: number;
  /** Authoritative unit divisor used for spread calculation and user-configured limits */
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
  maxFutureSkewMs?: number;
  priceHint?: number;
}

export interface SpreadCalculationResult {
  valid: boolean;
  canonicalSymbol: string;
  bid: number | null;
  ask: number | null;
  rawSpread: number | null;
  convertedSpread: number | null;
  pipSize: number | null;
  tickSize: number | null;
  pointSize: number | null;
  unitSize: number;
  unitLabel: 'pips' | 'pts';
  singularUnit: 'pip' | 'pt';
  quoteTimestampMs: number | null;
  errorType?: 'BID_ASK_UNAVAILABLE' | 'INVALID_QUOTE' | 'STALE_QUOTE' | 'UNSUPPORTED_INSTRUMENT';
  reason?: string;
}

export const DEFAULT_MAX_SPREAD_PIPS = 2.0;
export const MIN_SPREAD_THRESHOLD = 0.0001;
export const MAX_SPREAD_THRESHOLD = 10000;
export const DEFAULT_MAX_QUOTE_AGE_MS = 30 * 1000;
export const DEFAULT_MAX_FUTURE_SKEW_MS = 1000;

export const COMMON_SPREAD_SYMBOL_PRESETS = [
  'EURUSD',
  'GBPUSD',
  'USDJPY',
  'XAUUSD',
  'XAGUSD',
  'NAS100',
  'US30',
  'BTCUSD',
  'ETHUSD'
] as const;

const VALID_FX_CURRENCIES = new Set([
  'USD', 'EUR', 'GBP', 'JPY', 'CHF', 'CAD', 'AUD', 'NZD',
  'SEK', 'NOK', 'DKK', 'SGD', 'HKD', 'MXN', 'ZAR', 'TRY', 'PLN', 'CZK', 'HUF', 'CNH', 'CNY'
]);

const INDEX_ALIASES: Record<string, { canonical: string; tickSize: number; recommendedDefaultMax: number }> = {
  NAS100: { canonical: 'NAS100', tickSize: 0.1, recommendedDefaultMax: 5.0 },
  US100: { canonical: 'NAS100', tickSize: 0.1, recommendedDefaultMax: 5.0 },
  NDX: { canonical: 'NAS100', tickSize: 0.1, recommendedDefaultMax: 5.0 },
  USTEC: { canonical: 'NAS100', tickSize: 0.1, recommendedDefaultMax: 5.0 },
  NASDAQ100: { canonical: 'NAS100', tickSize: 0.1, recommendedDefaultMax: 5.0 },
  NQF: { canonical: 'NAS100', tickSize: 0.25, recommendedDefaultMax: 5.0 },

  US30: { canonical: 'US30', tickSize: 1.0, recommendedDefaultMax: 5.0 },
  DJ30: { canonical: 'US30', tickSize: 1.0, recommendedDefaultMax: 5.0 },
  WS30: { canonical: 'US30', tickSize: 1.0, recommendedDefaultMax: 5.0 },
  DOW: { canonical: 'US30', tickSize: 1.0, recommendedDefaultMax: 5.0 },
  DJI: { canonical: 'US30', tickSize: 1.0, recommendedDefaultMax: 5.0 },
  YMF: { canonical: 'US30', tickSize: 1.0, recommendedDefaultMax: 5.0 },

  SPX500: { canonical: 'SPX500', tickSize: 0.1, recommendedDefaultMax: 2.0 },
  SPX: { canonical: 'SPX500', tickSize: 0.1, recommendedDefaultMax: 2.0 },
  US500: { canonical: 'SPX500', tickSize: 0.1, recommendedDefaultMax: 2.0 },
  SP500: { canonical: 'SPX500', tickSize: 0.1, recommendedDefaultMax: 2.0 },
  ESF: { canonical: 'SPX500', tickSize: 0.25, recommendedDefaultMax: 2.0 },

  US2000: { canonical: 'US2000', tickSize: 0.1, recommendedDefaultMax: 2.0 },
  RUT: { canonical: 'US2000', tickSize: 0.1, recommendedDefaultMax: 2.0 },

  GER40: { canonical: 'GER40', tickSize: 0.1, recommendedDefaultMax: 4.0 },
  GER30: { canonical: 'GER40', tickSize: 0.1, recommendedDefaultMax: 4.0 },
  DE40: { canonical: 'GER40', tickSize: 0.1, recommendedDefaultMax: 4.0 },
  DE30: { canonical: 'GER40', tickSize: 0.1, recommendedDefaultMax: 4.0 },
  DAX: { canonical: 'GER40', tickSize: 0.1, recommendedDefaultMax: 4.0 },
  DAX40: { canonical: 'GER40', tickSize: 0.1, recommendedDefaultMax: 4.0 },
  DAXF: { canonical: 'GER40', tickSize: 0.5, recommendedDefaultMax: 4.0 },

  UK100: { canonical: 'UK100', tickSize: 0.1, recommendedDefaultMax: 4.0 },
  FTSE: { canonical: 'UK100', tickSize: 0.1, recommendedDefaultMax: 4.0 },
  FTSE100: { canonical: 'UK100', tickSize: 0.1, recommendedDefaultMax: 4.0 },
  ZF: { canonical: 'UK100', tickSize: 0.5, recommendedDefaultMax: 4.0 },

  FRA40: { canonical: 'FRA40', tickSize: 0.1, recommendedDefaultMax: 4.0 },
  CAC40: { canonical: 'FRA40', tickSize: 0.1, recommendedDefaultMax: 4.0 },
  EU50: { canonical: 'EU50', tickSize: 0.1, recommendedDefaultMax: 4.0 },
  STOXX50: { canonical: 'EU50', tickSize: 0.1, recommendedDefaultMax: 4.0 },
  JP225: { canonical: 'JP225', tickSize: 1.0, recommendedDefaultMax: 15.0 },
  NIKKEI: { canonical: 'JP225', tickSize: 1.0, recommendedDefaultMax: 15.0 },
  HK50: { canonical: 'HK50', tickSize: 1.0, recommendedDefaultMax: 15.0 },
  HSI: { canonical: 'HK50', tickSize: 1.0, recommendedDefaultMax: 15.0 },
  AUS200: { canonical: 'AUS200', tickSize: 0.1, recommendedDefaultMax: 4.0 },
  ASX200: { canonical: 'AUS200', tickSize: 0.1, recommendedDefaultMax: 4.0 }
};

const METAL_SPECS: Record<string, { pipSize: number; tickSize: number; pointSize: number; recommendedDefaultMax: number }> = {
  XAU: { pipSize: 0.01, tickSize: 0.01, pointSize: 0.01, recommendedDefaultMax: 35.0 },
  XAG: { pipSize: 0.01, tickSize: 0.001, pointSize: 0.01, recommendedDefaultMax: 5.0 },
  XPT: { pipSize: 0.01, tickSize: 0.01, pointSize: 0.01, recommendedDefaultMax: 35.0 },
  XPD: { pipSize: 0.01, tickSize: 0.01, pointSize: 0.01, recommendedDefaultMax: 35.0 }
};

/**
 * Explicit symbol-level crypto precision table (deterministic regardless of spot price).
 */
const CRYPTO_BASE_SPECS: Record<string, { pointSize: number; tickSize: number; recommendedDefaultMax: number }> = {
  // High-value coins (1.0 pt unit)
  BTC: { pointSize: 1.0, tickSize: 0.01, recommendedDefaultMax: 50.0 },
  ETH: { pointSize: 1.0, tickSize: 0.01, recommendedDefaultMax: 10.0 },
  BNB: { pointSize: 1.0, tickSize: 0.01, recommendedDefaultMax: 5.0 },
  BCH: { pointSize: 1.0, tickSize: 0.01, recommendedDefaultMax: 5.0 },
  MKR: { pointSize: 1.0, tickSize: 0.01, recommendedDefaultMax: 10.0 },

  // Mid-value coins (0.01 pt unit)
  SOL: { pointSize: 0.01, tickSize: 0.01, recommendedDefaultMax: 25.0 },
  LTC: { pointSize: 0.01, tickSize: 0.01, recommendedDefaultMax: 25.0 },
  AVAX: { pointSize: 0.01, tickSize: 0.01, recommendedDefaultMax: 20.0 },
  AAVE: { pointSize: 0.01, tickSize: 0.01, recommendedDefaultMax: 25.0 },
  COMP: { pointSize: 0.01, tickSize: 0.01, recommendedDefaultMax: 25.0 },
  LINK: { pointSize: 0.01, tickSize: 0.01, recommendedDefaultMax: 15.0 },
  DOT: { pointSize: 0.01, tickSize: 0.01, recommendedDefaultMax: 10.0 },
  UNI: { pointSize: 0.01, tickSize: 0.01, recommendedDefaultMax: 10.0 },
  NEAR: { pointSize: 0.01, tickSize: 0.001, recommendedDefaultMax: 10.0 },
  ATOM: { pointSize: 0.01, tickSize: 0.001, recommendedDefaultMax: 10.0 },
  ETC: { pointSize: 0.01, tickSize: 0.01, recommendedDefaultMax: 15.0 },
  XMR: { pointSize: 0.01, tickSize: 0.01, recommendedDefaultMax: 25.0 },
  ZEC: { pointSize: 0.01, tickSize: 0.01, recommendedDefaultMax: 20.0 },
  DASH: { pointSize: 0.01, tickSize: 0.01, recommendedDefaultMax: 20.0 },
  INJ: { pointSize: 0.01, tickSize: 0.001, recommendedDefaultMax: 15.0 },
  TIA: { pointSize: 0.01, tickSize: 0.001, recommendedDefaultMax: 15.0 },
  RUNE: { pointSize: 0.01, tickSize: 0.001, recommendedDefaultMax: 15.0 },
  TON: { pointSize: 0.01, tickSize: 0.001, recommendedDefaultMax: 15.0 },

  // Sub-dollar / micro-quoted coins (0.0001 pt unit)
  XRP: { pointSize: 0.0001, tickSize: 0.0001, recommendedDefaultMax: 30.0 },
  ADA: { pointSize: 0.0001, tickSize: 0.0001, recommendedDefaultMax: 30.0 },
  DOGE: { pointSize: 0.0001, tickSize: 0.00001, recommendedDefaultMax: 30.0 },
  TRX: { pointSize: 0.0001, tickSize: 0.00001, recommendedDefaultMax: 30.0 },
  XLM: { pointSize: 0.0001, tickSize: 0.00001, recommendedDefaultMax: 30.0 },
  VET: { pointSize: 0.0001, tickSize: 0.00001, recommendedDefaultMax: 30.0 },
  HBAR: { pointSize: 0.0001, tickSize: 0.00001, recommendedDefaultMax: 30.0 },
  MATIC: { pointSize: 0.0001, tickSize: 0.0001, recommendedDefaultMax: 30.0 },
  POL: { pointSize: 0.0001, tickSize: 0.0001, recommendedDefaultMax: 30.0 },
  ALGO: { pointSize: 0.0001, tickSize: 0.0001, recommendedDefaultMax: 30.0 },
  FIL: { pointSize: 0.001, tickSize: 0.001, recommendedDefaultMax: 25.0 },
  ICP: { pointSize: 0.001, tickSize: 0.001, recommendedDefaultMax: 25.0 },
  SAND: { pointSize: 0.0001, tickSize: 0.0001, recommendedDefaultMax: 30.0 },
  MANA: { pointSize: 0.0001, tickSize: 0.0001, recommendedDefaultMax: 30.0 },
  SUI: { pointSize: 0.001, tickSize: 0.0001, recommendedDefaultMax: 25.0 },
  ARB: { pointSize: 0.0001, tickSize: 0.0001, recommendedDefaultMax: 30.0 },
  OP: { pointSize: 0.001, tickSize: 0.0001, recommendedDefaultMax: 25.0 },
  APT: { pointSize: 0.001, tickSize: 0.001, recommendedDefaultMax: 25.0 },
  SEI: { pointSize: 0.0001, tickSize: 0.0001, recommendedDefaultMax: 30.0 },
  FTM: { pointSize: 0.0001, tickSize: 0.0001, recommendedDefaultMax: 30.0 },
  AXS: { pointSize: 0.001, tickSize: 0.001, recommendedDefaultMax: 25.0 },
  CRV: { pointSize: 0.0001, tickSize: 0.0001, recommendedDefaultMax: 30.0 },
  SNX: { pointSize: 0.001, tickSize: 0.001, recommendedDefaultMax: 25.0 },
  WIF: { pointSize: 0.001, tickSize: 0.0001, recommendedDefaultMax: 25.0 },
  EOS: { pointSize: 0.0001, tickSize: 0.0001, recommendedDefaultMax: 30.0 },
  XTZ: { pointSize: 0.0001, tickSize: 0.0001, recommendedDefaultMax: 30.0 },
  THETA: { pointSize: 0.0001, tickSize: 0.0001, recommendedDefaultMax: 30.0 },
  KAVA: { pointSize: 0.0001, tickSize: 0.0001, recommendedDefaultMax: 30.0 },
  ZIL: { pointSize: 0.0001, tickSize: 0.00001, recommendedDefaultMax: 30.0 },
  ENS: { pointSize: 0.01, tickSize: 0.01, recommendedDefaultMax: 20.0 },
  LDO: { pointSize: 0.001, tickSize: 0.0001, recommendedDefaultMax: 25.0 },
  SHIB: { pointSize: 0.000001, tickSize: 0.0000001, recommendedDefaultMax: 50.0 },
  PEPE: { pointSize: 0.000001, tickSize: 0.0000001, recommendedDefaultMax: 50.0 },
  BONK: { pointSize: 0.000001, tickSize: 0.0000001, recommendedDefaultMax: 50.0 },
  FLOKI: { pointSize: 0.00001, tickSize: 0.000001, recommendedDefaultMax: 50.0 }
};

/**
 * Strips broker-specific formatting, exchange suffixes (.raw, .ecn, .pro, m, =X, =F),
 * and separators (/ - _) to produce a clean instrument key.
 */
export function sanitizeSpreadSymbolKey(rawSymbol: string): string {
  let upper = String(rawSymbol || '').toUpperCase().trim();
  if (!upper) return '';

  if (upper === 'GC=F' || upper === 'GOLD') return 'XAUUSD';
  if (upper === 'SI=F' || upper === 'SILVER') return 'XAGUSD';
  if (upper === 'NQ=F') return 'NAS100';
  if (upper === 'YM=F') return 'US30';
  if (upper === 'ES=F') return 'SPX500';
  if (upper === 'DAX=F') return 'GER40';
  if (upper === 'Z=F') return 'UK100';

  // Strip provider/broker dot or underscore suffixes (e.g., EURUSD.raw, EURUSD.r, XAUUSD.pro, US30.cash, BTCUSD_PERP)
  upper = upper.replace(/=X$/i, '').replace(/=F$/i, '');
  upper = upper.replace(/[._-](RAW|ECN|PRO|MINI|MICRO|STD|STP|FX|CASH|SPOT|CFD|PERP|R|M|I|C|S|A|B)$/i, '');

  let alnum = upper.replace(/[^A-Z0-9]/g, '');

  // Handle unseparated broker suffixes such as EURUSDm, USDJPYm, XAUUSDm, GBPUSDc, EURUSDi
  if (/^[A-Z]{6}[MCIR]$/.test(alnum)) {
    const core = alnum.slice(0, 6);
    const base = core.slice(0, 3);
    const quote = core.slice(3, 6);
    if (
      (VALID_FX_CURRENCIES.has(base) && VALID_FX_CURRENCIES.has(quote)) ||
      (METAL_SPECS[base] && VALID_FX_CURRENCIES.has(quote))
    ) {
      alnum = core;
    }
  }

  // Handle common broker aliases (e.g., XAUUSDPRO -> XAUUSD, EURUSDPRO -> EURUSD)
  if (/^[A-Z]{6}(PRO|RAW|ECN|MINI|MICRO|CASH)$/.test(alnum)) {
    alnum = alnum.slice(0, 6);
  }

  if (INDEX_ALIASES[alnum]) {
    return INDEX_ALIASES[alnum].canonical;
  }

  return alnum;
}

/**
 * Resolves verified instrument metadata and separated pipSize / tickSize / pointSize precision.
 * Returns null if the symbol cannot be reliably established (never silently guesses).
 */
export function tryGetSpreadUnitSpec(symbol: string): SpreadUnitSpec | null {
  const canonical = sanitizeSpreadSymbolKey(symbol);
  if (!canonical) return null;

  // 1. Indices (canonicalized via INDEX_ALIASES above)
  const indexMeta = INDEX_ALIASES[canonical];
  if (indexMeta) {
    return {
      canonicalSymbol: indexMeta.canonical,
      category: 'INDEX',
      pipSize: null,
      tickSize: indexMeta.tickSize,
      pointSize: 1.0,
      unitSize: 1.0,
      unitLabel: 'pts',
      singularUnit: 'pt',
      recommendedDefaultMax: indexMeta.recommendedDefaultMax
    };
  }

  // 2. Precious Metals (XAUUSD, XAGUSD, etc.)
  if (canonical.length === 6) {
    const metalBase = canonical.slice(0, 3);
    const metalQuote = canonical.slice(3, 6);
    if (METAL_SPECS[metalBase] && VALID_FX_CURRENCIES.has(metalQuote)) {
      const mSpec = METAL_SPECS[metalBase];
      return {
        canonicalSymbol: canonical,
        category: 'METAL',
        pipSize: mSpec.pipSize,
        tickSize: mSpec.tickSize,
        pointSize: mSpec.pointSize,
        unitSize: mSpec.pipSize,
        unitLabel: 'pips',
        singularUnit: 'pip',
        recommendedDefaultMax: mSpec.recommendedDefaultMax
      };
    }
  }

  // 3. Crypto pairs (explicit base metadata + verified quote currency)
  const quoteMatch = canonical.match(/^([A-Z0-9]+?)(USDT|USDC|BUSD|USD|EUR|GBP|JPY)$/);
  if (quoteMatch) {
    const cryptoBase = quoteMatch[1];
    const cryptoSpec = CRYPTO_BASE_SPECS[cryptoBase];
    if (cryptoSpec) {
      return {
        canonicalSymbol: canonical,
        category: 'CRYPTO',
        pipSize: null,
        tickSize: cryptoSpec.tickSize,
        pointSize: cryptoSpec.pointSize,
        unitSize: cryptoSpec.pointSize,
        unitLabel: 'pts',
        singularUnit: 'pt',
        recommendedDefaultMax: cryptoSpec.recommendedDefaultMax
      };
    }
  }

  // 4. Standard & JPY Forex pairs (must be two distinct valid ISO FX currencies)
  if (/^[A-Z]{6}$/.test(canonical)) {
    const base = canonical.slice(0, 3);
    const quote = canonical.slice(3, 6);
    if (VALID_FX_CURRENCIES.has(base) && VALID_FX_CURRENCIES.has(quote) && base !== quote) {
      const isJpy = base === 'JPY' || quote === 'JPY';
      if (isJpy) {
        return {
          canonicalSymbol: canonical,
          category: 'FOREX_JPY',
          pipSize: 0.01,
          tickSize: 0.001,
          pointSize: 0.01,
          unitSize: 0.01,
          unitLabel: 'pips',
          singularUnit: 'pip',
          recommendedDefaultMax: 2.5
        };
      }
      return {
        canonicalSymbol: canonical,
        category: 'FOREX',
        pipSize: 0.0001,
        tickSize: 0.00001,
        pointSize: 0.0001,
        unitSize: 0.0001,
        unitLabel: 'pips',
        singularUnit: 'pip',
        recommendedDefaultMax: DEFAULT_MAX_SPREAD_PIPS
      };
    }
  }

  return null;
}

/**
 * Strict accessor that throws when an instrument's spread unit cannot be established reliably.
 */
export function getSpreadUnitSpec(symbol: string): SpreadUnitSpec {
  const spec = tryGetSpreadUnitSpec(symbol);
  if (!spec) {
    throw new Error(`Unable to establish reliable spread unit for symbol "${symbol}".`);
  }
  return spec;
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
 * Encodes normalized high spread protection settings into the existing trading_preferences.account_type
 * token stream without altering account type prefixes ("personal" | "prop") or existing tokens
 * (MODE, LOT, MAXLOSS, ANALYSIS).
 */
export function encodeAccountTypeWithSpread(
  rawAccountType: string | null | undefined,
  spreadSettings: {
    high_spread_protection_enabled: boolean;
    max_spread_pips: number;
    symbol_spread_limits?: Record<string, number> | null;
  }
): string {
  const segments = String(rawAccountType || 'personal')
    .split('|')
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !s.toUpperCase().startsWith('SPREAD:'));
  const base = segments.length > 0 ? segments.join('|') : 'personal';

  const enabledFlag = spreadSettings.high_spread_protection_enabled === true ? '1' : '0';
  const rawMax = Number(spreadSettings.max_spread_pips);
  const maxVal =
    Number.isFinite(rawMax) && rawMax > 0 && rawMax <= MAX_SPREAD_THRESHOLD
      ? Math.round(rawMax * 10000) / 10000
      : DEFAULT_MAX_SPREAD_PIPS;

  const pairEntries: string[] = [];
  if (spreadSettings.symbol_spread_limits && typeof spreadSettings.symbol_spread_limits === 'object') {
    for (const [rawKey, rawVal] of Object.entries(spreadSettings.symbol_spread_limits).sort(([a], [b]) => a.localeCompare(b))) {
      const spec = tryGetSpreadUnitSpec(rawKey);
      const numVal = Number(rawVal);
      if (spec && Number.isFinite(numVal) && numVal > 0 && numVal <= MAX_SPREAD_THRESHOLD) {
        pairEntries.push(`${spec.canonicalSymbol}=${Math.round(numVal * 10000) / 10000}`);
      }
    }
  }

  return `${base}|SPREAD:${enabledFlag};${maxVal};${pairEntries.join(',')}`;
}

/**
 * Extracts encoded spread protection settings from trading_preferences.account_type when present.
 */
export function parseSpreadFromAccountType(rawAccountType: unknown): {
  found: boolean;
  high_spread_protection_enabled: boolean;
  max_spread_pips: number;
  symbol_spread_limits: Record<string, number>;
} {
  if (typeof rawAccountType !== 'string' || !rawAccountType.trim()) {
    return {
      found: false,
      high_spread_protection_enabled: false,
      max_spread_pips: DEFAULT_MAX_SPREAD_PIPS,
      symbol_spread_limits: {}
    };
  }

  const spreadSegment = rawAccountType
    .split('|')
    .map((s) => s.trim())
    .find((s) => s.toUpperCase().startsWith('SPREAD:'));

  if (!spreadSegment) {
    return {
      found: false,
      high_spread_protection_enabled: false,
      max_spread_pips: DEFAULT_MAX_SPREAD_PIPS,
      symbol_spread_limits: {}
    };
  }

  const body = spreadSegment.slice('SPREAD:'.length);
  const [rawEnabled = '0', rawMax = '', rawPairs = ''] = body.split(';');
  const enabled = rawEnabled === '1' || rawEnabled.toLowerCase() === 'true';
  const parsedMax = Number(rawMax);
  const maxSpread =
    Number.isFinite(parsedMax) && parsedMax > 0 && parsedMax <= MAX_SPREAD_THRESHOLD
      ? Math.round(parsedMax * 10000) / 10000
      : DEFAULT_MAX_SPREAD_PIPS;

  const symbolSpreadLimits: Record<string, number> = {};
  if (rawPairs.trim()) {
    for (const pairToken of rawPairs.split(',')) {
      const [rawKey, rawVal] = pairToken.split('=');
      if (!rawKey || !rawVal) continue;
      const spec = tryGetSpreadUnitSpec(rawKey);
      const numVal = Number(rawVal);
      if (spec && Number.isFinite(numVal) && numVal > 0 && numVal <= MAX_SPREAD_THRESHOLD) {
        symbolSpreadLimits[spec.canonicalSymbol] = Math.round(numVal * 10000) / 10000;
      }
    }
  }

  return {
    found: true,
    high_spread_protection_enabled: enabled,
    max_spread_pips: maxSpread,
    symbol_spread_limits: symbolSpreadLimits
  };
}

/**
 * Normalizes persisted trading_preferences fields into safe server-authoritative spread settings.
 * Feature strictly defaults to DISABLED (false) unless explicitly persisted as boolean true.
 */
export function normalizeSpreadProtectionSettings(prefsRecord: any): NormalizedSpreadProtectionSettings {
  const hasDedicatedSpreadCols =
    typeof prefsRecord?.high_spread_protection_enabled === 'boolean' ||
    (prefsRecord?.max_spread_pips !== undefined && prefsRecord?.max_spread_pips !== null) ||
    (prefsRecord?.symbol_spread_limits !== undefined &&
      prefsRecord?.symbol_spread_limits !== null &&
      typeof prefsRecord?.symbol_spread_limits === 'object');

  if (!hasDedicatedSpreadCols) {
    const encoded = parseSpreadFromAccountType(prefsRecord?.account_type);
    if (encoded.found) {
      return {
        enabled: encoded.high_spread_protection_enabled,
        defaultMaxSpread: encoded.max_spread_pips,
        symbolSpreadLimits: encoded.symbol_spread_limits
      };
    }
  }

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
      const spec = tryGetSpreadUnitSpec(rawKey);
      const numVal = Number(rawVal);
      if (
        spec &&
        Number.isFinite(numVal) &&
        numVal > 0 &&
        numVal <= MAX_SPREAD_THRESHOLD
      ) {
        symbolSpreadLimits[spec.canonicalSymbol] = Math.round(numVal * 10000) / 10000;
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
 * Rejects unrecognized symbols whose spread units cannot be reliably established.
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
      const spec = tryGetSpreadUnitSpec(rawKey);
      if (!spec) {
        return {
          valid: false,
          error: `Unsupported or unrecognized trading symbol "${rawKey}": spread unit cannot be established.`
        };
      }
      const numVal = Number(rawVal);
      if (!Number.isFinite(numVal) || numVal <= 0 || numVal > MAX_SPREAD_THRESHOLD) {
        return {
          valid: false,
          error: `Max spread for ${spec.canonicalSymbol} (${spec.unitLabel}) must be a positive number up to ${MAX_SPREAD_THRESHOLD}.`
        };
      }
      normalizedLimits[spec.canonicalSymbol] = Math.round(numVal * 10000) / 10000;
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
 * Returns null unitSpec if the symbol's unit cannot be established reliably.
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
 * Rejects unrecognized instruments, missing/zero/negative/crossed quotes, future-dated timestamps,
 * and stale timestamps; never uses candle high-low ranges or guesses units.
 */
export function calculateLiveSpread(input: SpreadCalculationInput): SpreadCalculationResult {
  const canonical = sanitizeSpreadSymbolKey(input.symbol);
  const unitSpec = tryGetSpreadUnitSpec(input.symbol);

  if (!unitSpec) {
    return {
      valid: false,
      canonicalSymbol: canonical || String(input.symbol || '').toUpperCase().trim(),
      bid: null,
      ask: null,
      rawSpread: null,
      convertedSpread: null,
      pipSize: null,
      tickSize: null,
      pointSize: null,
      unitSize: 0,
      unitLabel: 'pips',
      singularUnit: 'pip',
      quoteTimestampMs: null,
      errorType: 'UNSUPPORTED_INSTRUMENT',
      reason: `Cannot establish reliable spread unit for unsupported instrument "${input.symbol}".`
    };
  }

  const hasBid = input.bid !== null && input.bid !== undefined;
  const hasAsk = input.ask !== null && input.ask !== undefined;

  if (!hasBid || !hasAsk) {
    return {
      valid: false,
      canonicalSymbol: unitSpec.canonicalSymbol,
      bid: null,
      ask: null,
      rawSpread: null,
      convertedSpread: null,
      pipSize: unitSpec.pipSize,
      tickSize: unitSpec.tickSize,
      pointSize: unitSpec.pointSize,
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
      canonicalSymbol: unitSpec.canonicalSymbol,
      bid: Number.isFinite(bid) ? bid : null,
      ask: Number.isFinite(ask) ? ask : null,
      rawSpread: null,
      convertedSpread: null,
      pipSize: unitSpec.pipSize,
      tickSize: unitSpec.tickSize,
      pointSize: unitSpec.pointSize,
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
  const maxFutureSkewMs =
    typeof input.maxFutureSkewMs === 'number' && Number.isFinite(input.maxFutureSkewMs) && input.maxFutureSkewMs >= 0
      ? input.maxFutureSkewMs
      : DEFAULT_MAX_FUTURE_SKEW_MS;
  const nowMs = typeof input.nowMs === 'number' && Number.isFinite(input.nowMs) ? input.nowMs : Date.now();

  let quoteTimestampMs: number | null = null;
  if (input.quoteTimestampMs !== undefined && input.quoteTimestampMs !== null) {
    const parsedTs = Number(input.quoteTimestampMs);
    if (!Number.isFinite(parsedTs) || parsedTs <= 0) {
      return {
        valid: false,
        canonicalSymbol: unitSpec.canonicalSymbol,
        bid,
        ask,
        rawSpread: null,
        convertedSpread: null,
        pipSize: unitSpec.pipSize,
        tickSize: unitSpec.tickSize,
        pointSize: unitSpec.pointSize,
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
    if (ageMs < -maxFutureSkewMs) {
      return {
        valid: false,
        canonicalSymbol: unitSpec.canonicalSymbol,
        bid,
        ask,
        rawSpread: null,
        convertedSpread: null,
        pipSize: unitSpec.pipSize,
        tickSize: unitSpec.tickSize,
        pointSize: unitSpec.pointSize,
        unitSize: unitSpec.unitSize,
        unitLabel: unitSpec.unitLabel,
        singularUnit: unitSpec.singularUnit,
        quoteTimestampMs,
        errorType: 'INVALID_QUOTE',
        reason: `Quote timestamp is future-dated (${Math.round((-ageMs) / 1000)}s ahead of server clock).`
      };
    }
    if (ageMs > maxQuoteAgeMs) {
      return {
        valid: false,
        canonicalSymbol: unitSpec.canonicalSymbol,
        bid,
        ask,
        rawSpread: null,
        convertedSpread: null,
        pipSize: unitSpec.pipSize,
        tickSize: unitSpec.tickSize,
        pointSize: unitSpec.pointSize,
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
      canonicalSymbol: unitSpec.canonicalSymbol,
      bid,
      ask,
      rawSpread: null,
      convertedSpread: null,
      pipSize: unitSpec.pipSize,
      tickSize: unitSpec.tickSize,
      pointSize: unitSpec.pointSize,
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
    canonicalSymbol: unitSpec.canonicalSymbol,
    bid,
    ask,
    rawSpread,
    convertedSpread,
    pipSize: unitSpec.pipSize,
    tickSize: unitSpec.tickSize,
    pointSize: unitSpec.pointSize,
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
