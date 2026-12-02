import { defaultMarketDataService } from "./market-data-service.js";
import {
  buildHighSpreadBlockedMessage,
  buildSpreadDataUnavailableMessage,
  calculateLiveSpread,
  DEFAULT_MAX_QUOTE_AGE_MS,
  formatSpreadNumber,
  getSpreadUnitSpec,
  normalizeSpreadProtectionSettings,
  resolveEffectiveMaxSpread,
  sanitizeSpreadSymbolKey,
  validateSpreadProtectionSettingsInput
} from "./spread-units.js";
async function evaluateHighSpreadGate(params) {
  const settings = normalizeSpreadProtectionSettings(params.prefsRecord);
  const nowMs = typeof params.nowMs === "number" && Number.isFinite(params.nowMs) ? params.nowMs : Date.now();
  const timestampIso = new Date(nowMs).toISOString();
  if (!settings.enabled) {
    return {
      status: "DISABLED",
      allowed: true,
      userMessage: null,
      auditRecord: null,
      settings
    };
  }
  const maxQuoteAgeMs = typeof params.maxQuoteAgeMs === "number" && Number.isFinite(params.maxQuoteAgeMs) && params.maxQuoteAgeMs > 0 ? params.maxQuoteAgeMs : DEFAULT_MAX_QUOTE_AGE_MS;
  const { maxAllowedSpread, usedSymbolSpecificLimit, unitSpec } = resolveEffectiveMaxSpread(
    params.symbol,
    settings
  );
  const fetcher = params.quoteFetcher || ((sym, opts) => defaultMarketDataService.fetchLiveQuote(sym, opts));
  let quoteResult;
  try {
    quoteResult = await fetcher(params.symbol, { maxQuoteAgeMs, nowMs });
  } catch (err) {
    const reason = "Live bid/ask quote provider error.";
    return {
      status: "SPREAD_DATA_UNAVAILABLE",
      allowed: false,
      userMessage: buildSpreadDataUnavailableMessage(),
      settings,
      auditRecord: {
        status: "SPREAD_DATA_UNAVAILABLE",
        symbol: params.symbol,
        canonicalSymbol: unitSpec.canonicalSymbol,
        bid: null,
        ask: null,
        spread: null,
        spreadUnit: unitSpec.unitLabel,
        rawSpread: null,
        maxAllowedSpread,
        usedSymbolSpecificLimit,
        timestamp: timestampIso,
        quoteTimestamp: null,
        watcherId: params.watcherId,
        userId: params.userId,
        reason,
        quoteSource: null
      }
    };
  }
  if (!quoteResult || !quoteResult.available) {
    const reason = quoteResult?.reason || "Live bid/ask quote unavailable.";
    return {
      status: "SPREAD_DATA_UNAVAILABLE",
      allowed: false,
      userMessage: buildSpreadDataUnavailableMessage(),
      settings,
      auditRecord: {
        status: "SPREAD_DATA_UNAVAILABLE",
        symbol: params.symbol,
        canonicalSymbol: unitSpec.canonicalSymbol,
        bid: quoteResult?.bid ?? null,
        ask: quoteResult?.ask ?? null,
        spread: null,
        spreadUnit: unitSpec.unitLabel,
        rawSpread: null,
        maxAllowedSpread,
        usedSymbolSpecificLimit,
        timestamp: timestampIso,
        quoteTimestamp: quoteResult?.quoteTimestampMs && Number.isFinite(quoteResult.quoteTimestampMs) ? new Date(quoteResult.quoteTimestampMs).toISOString() : null,
        watcherId: params.watcherId,
        userId: params.userId,
        reason,
        quoteSource: quoteResult?.source || null
      }
    };
  }
  const calc = calculateLiveSpread({
    symbol: params.symbol,
    bid: quoteResult.bid,
    ask: quoteResult.ask,
    quoteTimestampMs: quoteResult.quoteTimestampMs,
    nowMs,
    maxQuoteAgeMs,
    priceHint: params.priceHint
  });
  if (!calc.valid || calc.convertedSpread === null || calc.rawSpread === null) {
    const reason = calc.reason || "Live bid/ask quote failed validation.";
    return {
      status: "SPREAD_DATA_UNAVAILABLE",
      allowed: false,
      userMessage: buildSpreadDataUnavailableMessage(),
      settings,
      auditRecord: {
        status: "SPREAD_DATA_UNAVAILABLE",
        symbol: params.symbol,
        canonicalSymbol: calc.canonicalSymbol,
        bid: calc.bid,
        ask: calc.ask,
        spread: null,
        spreadUnit: calc.unitLabel,
        rawSpread: null,
        maxAllowedSpread,
        usedSymbolSpecificLimit,
        timestamp: timestampIso,
        quoteTimestamp: calc.quoteTimestampMs && Number.isFinite(calc.quoteTimestampMs) ? new Date(calc.quoteTimestampMs).toISOString() : null,
        watcherId: params.watcherId,
        userId: params.userId,
        reason,
        quoteSource: quoteResult.source || null
      }
    };
  }
  const effectiveUnitSpec = getSpreadUnitSpec(params.symbol, calc.bid ?? params.priceHint);
  const quoteTsIso = calc.quoteTimestampMs ? new Date(calc.quoteTimestampMs).toISOString() : null;
  if (calc.convertedSpread > maxAllowedSpread) {
    const userMessage = buildHighSpreadBlockedMessage(
      calc.convertedSpread,
      maxAllowedSpread,
      effectiveUnitSpec
    );
    const reason = `Live spread ${formatSpreadNumber(calc.convertedSpread)} ${effectiveUnitSpec.unitLabel} exceeds configured limit ${formatSpreadNumber(maxAllowedSpread)} ${effectiveUnitSpec.unitLabel}.`;
    return {
      status: "BLOCKED_HIGH_SPREAD",
      allowed: false,
      userMessage,
      settings,
      auditRecord: {
        status: "BLOCKED_HIGH_SPREAD",
        symbol: params.symbol,
        canonicalSymbol: calc.canonicalSymbol,
        bid: calc.bid,
        ask: calc.ask,
        spread: calc.convertedSpread,
        spreadUnit: effectiveUnitSpec.unitLabel,
        rawSpread: calc.rawSpread,
        maxAllowedSpread,
        usedSymbolSpecificLimit,
        timestamp: timestampIso,
        quoteTimestamp: quoteTsIso,
        watcherId: params.watcherId,
        userId: params.userId,
        reason,
        quoteSource: quoteResult.source || null
      }
    };
  }
  return {
    status: "ALLOWED",
    allowed: true,
    userMessage: null,
    settings,
    auditRecord: {
      status: "ALLOWED",
      symbol: params.symbol,
      canonicalSymbol: calc.canonicalSymbol,
      bid: calc.bid,
      ask: calc.ask,
      spread: calc.convertedSpread,
      spreadUnit: effectiveUnitSpec.unitLabel,
      rawSpread: calc.rawSpread,
      maxAllowedSpread,
      usedSymbolSpecificLimit,
      timestamp: timestampIso,
      quoteTimestamp: quoteTsIso,
      watcherId: params.watcherId,
      userId: params.userId,
      reason: `Live spread ${formatSpreadNumber(calc.convertedSpread)} ${effectiveUnitSpec.unitLabel} is within configured limit ${formatSpreadNumber(maxAllowedSpread)} ${effectiveUnitSpec.unitLabel}.`,
      quoteSource: quoteResult.source || null
    }
  };
}
const spreadNotificationCooldownMap = globalThis.__gaksSpreadNoticeCooldowns || /* @__PURE__ */ new Map();
globalThis.__gaksSpreadNoticeCooldowns = spreadNotificationCooldownMap;
async function sendSpreadTelegramAlertOnce(params) {
  if (!params.chatId || !params.message) return false;
  const nowMs = params.nowMs ?? Date.now();
  const cooldownMs = params.cooldownMs ?? 15 * 60 * 1e3;
  const dedupKey = `${params.watcherId}:${params.status}:${params.candleTimestamp || "nocandle"}`;
  const lastSentAt = spreadNotificationCooldownMap.get(dedupKey);
  if (lastSentAt && nowMs - lastSentAt < cooldownMs) {
    return false;
  }
  const sent = await params.sendFn(params.chatId, params.message);
  if (sent) {
    spreadNotificationCooldownMap.set(dedupKey, nowMs);
  }
  return sent;
}
export {
  DEFAULT_MAX_QUOTE_AGE_MS,
  buildHighSpreadBlockedMessage,
  buildSpreadDataUnavailableMessage,
  calculateLiveSpread,
  evaluateHighSpreadGate,
  formatSpreadNumber,
  getSpreadUnitSpec,
  normalizeSpreadProtectionSettings,
  resolveEffectiveMaxSpread,
  sanitizeSpreadSymbolKey,
  sendSpreadTelegramAlertOnce,
  validateSpreadProtectionSettingsInput
};
