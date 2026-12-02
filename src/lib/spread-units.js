import { resolveInstrumentSpec } from "./risk-engine.js";
const DEFAULT_MAX_SPREAD_PIPS = 2;
const MIN_SPREAD_THRESHOLD = 1e-4;
const MAX_SPREAD_THRESHOLD = 1e4;
const DEFAULT_MAX_QUOTE_AGE_MS = 30 * 1e3;
const COMMON_SPREAD_SYMBOL_PRESETS = [
  "EURUSD",
  "GBPUSD",
  "USDJPY",
  "XAUUSD",
  "NAS100",
  "US30",
  "BTCUSD"
];
function sanitizeSpreadSymbolKey(rawSymbol) {
  return String(rawSymbol || "").toUpperCase().trim().replace(/[^A-Z0-9]/g, "");
}
function getSpreadUnitSpec(symbol, priceHint) {
  const canonical = sanitizeSpreadSymbolKey(symbol) || "EURUSD";
  const spec = resolveInstrumentSpec(canonical, priceHint);
  if (spec.assetClass === "Indices") {
    return {
      canonicalSymbol: canonical,
      category: "INDEX",
      unitSize: 1,
      unitLabel: "pts",
      singularUnit: "pt",
      recommendedDefaultMax: 5
    };
  }
  if (spec.assetClass === "Gold") {
    return {
      canonicalSymbol: canonical,
      category: "METAL",
      unitSize: 0.01,
      unitLabel: "pips",
      singularUnit: "pip",
      recommendedDefaultMax: 35
    };
  }
  if (spec.assetClass === "Crypto") {
    const unitSize = spec.pipSize > 0 ? spec.pipSize : 1;
    return {
      canonicalSymbol: canonical,
      category: "CRYPTO",
      unitSize,
      unitLabel: "pts",
      singularUnit: "pt",
      recommendedDefaultMax: unitSize >= 1 ? 50 : 20
    };
  }
  if (canonical.includes("JPY")) {
    return {
      canonicalSymbol: canonical,
      category: "FOREX_JPY",
      unitSize: 0.01,
      unitLabel: "pips",
      singularUnit: "pip",
      recommendedDefaultMax: 2.5
    };
  }
  return {
    canonicalSymbol: canonical,
    category: "FOREX",
    unitSize: 1e-4,
    unitLabel: "pips",
    singularUnit: "pip",
    recommendedDefaultMax: DEFAULT_MAX_SPREAD_PIPS
  };
}
function formatSpreadNumber(value) {
  if (!Number.isFinite(value)) return "0.0";
  const rounded = Math.round(value * 100) / 100;
  const fixed1 = rounded.toFixed(1);
  if (Math.abs(rounded - parseFloat(fixed1)) < 1e-3) {
    return fixed1;
  }
  return rounded.toFixed(2);
}
function normalizeSpreadProtectionSettings(prefsRecord) {
  const enabled = prefsRecord?.high_spread_protection_enabled === true;
  const rawDefault = Number(prefsRecord?.max_spread_pips);
  const defaultMaxSpread = Number.isFinite(rawDefault) && rawDefault > 0 && rawDefault <= MAX_SPREAD_THRESHOLD ? Math.round(rawDefault * 1e4) / 1e4 : DEFAULT_MAX_SPREAD_PIPS;
  const symbolSpreadLimits = {};
  const rawMap = prefsRecord?.symbol_spread_limits;
  if (rawMap && typeof rawMap === "object" && !Array.isArray(rawMap)) {
    for (const [rawKey, rawVal] of Object.entries(rawMap)) {
      const symKey = sanitizeSpreadSymbolKey(rawKey);
      const numVal = Number(rawVal);
      if (symKey.length >= 2 && symKey.length <= 12 && /^[A-Z0-9]+$/.test(symKey) && Number.isFinite(numVal) && numVal > 0 && numVal <= MAX_SPREAD_THRESHOLD) {
        symbolSpreadLimits[symKey] = Math.round(numVal * 1e4) / 1e4;
      }
    }
  }
  return {
    enabled,
    defaultMaxSpread,
    symbolSpreadLimits
  };
}
function validateSpreadProtectionSettingsInput(input) {
  if (!input || typeof input !== "object") {
    return { valid: false, error: "Invalid spread protection payload." };
  }
  if (typeof input.high_spread_protection_enabled !== "boolean") {
    return { valid: false, error: "High spread protection toggle must be a boolean." };
  }
  const parsedMax = Number(input.max_spread_pips);
  if (!Number.isFinite(parsedMax) || parsedMax <= 0 || parsedMax > MAX_SPREAD_THRESHOLD) {
    return {
      valid: false,
      error: `Maximum allowed spread must be a positive number up to ${MAX_SPREAD_THRESHOLD}.`
    };
  }
  const normalizedLimits = {};
  const rawLimits = input.symbol_spread_limits;
  if (rawLimits !== void 0 && rawLimits !== null) {
    if (typeof rawLimits !== "object" || Array.isArray(rawLimits)) {
      return { valid: false, error: "Symbol-specific spread limits must be an object map." };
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
      normalizedLimits[symKey] = Math.round(numVal * 1e4) / 1e4;
    }
  }
  return {
    valid: true,
    normalized: {
      high_spread_protection_enabled: input.high_spread_protection_enabled,
      max_spread_pips: Math.round(parsedMax * 1e4) / 1e4,
      symbol_spread_limits: normalizedLimits
    }
  };
}
function resolveEffectiveMaxSpread(symbol, settings) {
  const unitSpec = getSpreadUnitSpec(symbol);
  const symKey = unitSpec.canonicalSymbol;
  const specific = settings.symbolSpreadLimits[symKey];
  if (typeof specific === "number" && Number.isFinite(specific) && specific > 0) {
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
function calculateLiveSpread(input) {
  const canonical = sanitizeSpreadSymbolKey(input.symbol) || "EURUSD";
  const hasBid = input.bid !== null && input.bid !== void 0;
  const hasAsk = input.ask !== null && input.ask !== void 0;
  const fallbackPriceHint = typeof input.priceHint === "number" && Number.isFinite(input.priceHint) && input.priceHint > 0 ? input.priceHint : hasBid && typeof input.bid === "number" && input.bid > 0 ? input.bid : void 0;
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
      errorType: "BID_ASK_UNAVAILABLE",
      reason: "Missing live bid/ask price."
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
      errorType: "INVALID_QUOTE",
      reason: "Invalid bid/ask quote (requires bid > 0, ask > 0, and ask > bid)."
    };
  }
  const maxQuoteAgeMs = typeof input.maxQuoteAgeMs === "number" && Number.isFinite(input.maxQuoteAgeMs) && input.maxQuoteAgeMs > 0 ? input.maxQuoteAgeMs : DEFAULT_MAX_QUOTE_AGE_MS;
  const nowMs = typeof input.nowMs === "number" && Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
  let quoteTimestampMs = null;
  if (input.quoteTimestampMs !== void 0 && input.quoteTimestampMs !== null) {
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
        errorType: "INVALID_QUOTE",
        reason: "Quote timestamp is invalid."
      };
    }
    quoteTimestampMs = parsedTs < 1e12 ? parsedTs * 1e3 : parsedTs;
    const ageMs = nowMs - quoteTimestampMs;
    if (ageMs > maxQuoteAgeMs || ageMs < -6e4) {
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
        errorType: "STALE_QUOTE",
        reason: `Quote timestamp is stale (age: ${Math.round(ageMs / 1e3)}s > ${Math.round(maxQuoteAgeMs / 1e3)}s limit).`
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
      errorType: "INVALID_QUOTE",
      reason: "Missing quote freshness timestamp."
    };
  }
  const rawSpread = ask - bid;
  const convertedSpread = Math.round(rawSpread / unitSpec.unitSize * 1e4) / 1e4;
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
function buildHighSpreadBlockedMessage(actualSpread, maxAllowedSpread, unitSpec) {
  const formattedSpread = formatSpreadNumber(actualSpread);
  const formattedLimit = formatSpreadNumber(maxAllowedSpread);
  return `Trade skipped: Current spread (${formattedSpread} ${unitSpec.unitLabel}) exceeds your ${formattedLimit}-${unitSpec.singularUnit} limit. Continuing market monitoring.`;
}
function buildSpreadDataUnavailableMessage() {
  return "Trade paused: Live spread data is temporarily unavailable. Continuing market monitoring.";
}
export {
  COMMON_SPREAD_SYMBOL_PRESETS,
  DEFAULT_MAX_QUOTE_AGE_MS,
  DEFAULT_MAX_SPREAD_PIPS,
  MAX_SPREAD_THRESHOLD,
  MIN_SPREAD_THRESHOLD,
  buildHighSpreadBlockedMessage,
  buildSpreadDataUnavailableMessage,
  calculateLiveSpread,
  formatSpreadNumber,
  getSpreadUnitSpec,
  normalizeSpreadProtectionSettings,
  resolveEffectiveMaxSpread,
  sanitizeSpreadSymbolKey,
  validateSpreadProtectionSettingsInput
};
