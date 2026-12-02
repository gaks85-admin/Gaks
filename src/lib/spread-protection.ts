import { defaultMarketDataService, LiveQuoteResult } from './market-data-service.js';
import {
  buildHighSpreadBlockedMessage,
  buildSpreadDataUnavailableMessage,
  calculateLiveSpread,
  DEFAULT_MAX_QUOTE_AGE_MS,
  formatSpreadNumber,
  getSpreadUnitSpec,
  normalizeSpreadProtectionSettings,
  NormalizedSpreadProtectionSettings,
  resolveEffectiveMaxSpread,
  sanitizeSpreadSymbolKey,
  SpreadAssetCategory,
  SpreadCalculationInput,
  SpreadCalculationResult,
  SpreadUnitSpec,
  tryGetSpreadUnitSpec,
  validateSpreadProtectionSettingsInput
} from './spread-units.js';

export {
  buildHighSpreadBlockedMessage,
  buildSpreadDataUnavailableMessage,
  calculateLiveSpread,
  DEFAULT_MAX_QUOTE_AGE_MS,
  formatSpreadNumber,
  getSpreadUnitSpec,
  normalizeSpreadProtectionSettings,
  resolveEffectiveMaxSpread,
  sanitizeSpreadSymbolKey,
  tryGetSpreadUnitSpec,
  validateSpreadProtectionSettingsInput
};

export type {
  NormalizedSpreadProtectionSettings,
  SpreadAssetCategory,
  SpreadCalculationInput,
  SpreadCalculationResult,
  SpreadUnitSpec
};

export type HighSpreadGateDecisionStatus =
  | 'DISABLED'
  | 'ALLOWED'
  | 'BLOCKED_HIGH_SPREAD'
  | 'SPREAD_DATA_UNAVAILABLE';

export interface SpreadAuditRecord {
  status: HighSpreadGateDecisionStatus;
  symbol: string;
  canonicalSymbol: string;
  bid: number | null;
  ask: number | null;
  spread: number | null;
  spreadUnit: 'pips' | 'pts';
  rawSpread: number | null;
  maxAllowedSpread: number;
  usedSymbolSpecificLimit: boolean;
  timestamp: string;
  quoteTimestamp: string | null;
  watcherId: string;
  userId: string;
  reason: string;
  quoteSource: string | null;
}

export interface HighSpreadGateOutcome {
  status: HighSpreadGateDecisionStatus;
  allowed: boolean;
  userMessage: string | null;
  auditRecord: SpreadAuditRecord | null;
  settings: NormalizedSpreadProtectionSettings;
}

export type LiveQuoteFetcher = (
  symbol: string,
  options?: { maxQuoteAgeMs?: number; nowMs?: number }
) => Promise<LiveQuoteResult>;

export interface EvaluateHighSpreadGateParams {
  userId: string;
  watcherId: string;
  symbol: string;
  prefsRecord: any;
  nowMs?: number;
  maxQuoteAgeMs?: number;
  priceHint?: number;
  quoteFetcher?: LiveQuoteFetcher;
}

/**
 * Authoritative shared High Spread Protection execution gate used by both
 * scheduled cron scans and manual watcher scans.
 *
 * - Reads settings solely from persisted server preferences (`prefsRecord`).
 * - When disabled, preserves existing behavior with zero extra quote requests.
 * - When enabled, establishes verified instrument unit precision, verifies real-time
 *   bid/ask quote freshness, and blocks entries when spread > maxAllowedSpread
 *   (`BLOCKED_HIGH_SPREAD`) or when reliable bid/ask data / unit metadata is missing
 *   or invalid (`SPREAD_DATA_UNAVAILABLE`).
 * - Never suppresses zone discovery or clears unmitigated zones.
 */
export async function evaluateHighSpreadGate(
  params: EvaluateHighSpreadGateParams
): Promise<HighSpreadGateOutcome> {
  const settings = normalizeSpreadProtectionSettings(params.prefsRecord);
  const nowMs =
    typeof params.nowMs === 'number' && Number.isFinite(params.nowMs) ? params.nowMs : Date.now();
  const timestampIso = new Date(nowMs).toISOString();

  if (!settings.enabled) {
    return {
      status: 'DISABLED',
      allowed: true,
      userMessage: null,
      auditRecord: null,
      settings
    };
  }

  const establishedSpec = tryGetSpreadUnitSpec(params.symbol);
  if (!establishedSpec) {
    const canonicalFallback = sanitizeSpreadSymbolKey(params.symbol) || String(params.symbol || '').toUpperCase().trim();
    return {
      status: 'SPREAD_DATA_UNAVAILABLE',
      allowed: false,
      userMessage: buildSpreadDataUnavailableMessage(),
      settings,
      auditRecord: {
        status: 'SPREAD_DATA_UNAVAILABLE',
        symbol: params.symbol,
        canonicalSymbol: canonicalFallback,
        bid: null,
        ask: null,
        spread: null,
        spreadUnit: 'pips',
        rawSpread: null,
        maxAllowedSpread: settings.defaultMaxSpread,
        usedSymbolSpecificLimit: false,
        timestamp: timestampIso,
        quoteTimestamp: null,
        watcherId: params.watcherId,
        userId: params.userId,
        reason: `Unable to establish reliable spread unit for symbol "${params.symbol}".`,
        quoteSource: null
      }
    };
  }

  const maxQuoteAgeMs =
    typeof params.maxQuoteAgeMs === 'number' &&
    Number.isFinite(params.maxQuoteAgeMs) &&
    params.maxQuoteAgeMs > 0
      ? params.maxQuoteAgeMs
      : DEFAULT_MAX_QUOTE_AGE_MS;

  const { maxAllowedSpread, usedSymbolSpecificLimit, unitSpec } = resolveEffectiveMaxSpread(
    params.symbol,
    settings
  );

  const fetcher: LiveQuoteFetcher =
    params.quoteFetcher ||
    ((sym, opts) => defaultMarketDataService.fetchLiveQuote(sym, opts));

  let quoteResult: LiveQuoteResult;
  try {
    quoteResult = await fetcher(params.symbol, { maxQuoteAgeMs, nowMs });
  } catch (err: any) {
    const reason = 'Live bid/ask quote provider error.';
    return {
      status: 'SPREAD_DATA_UNAVAILABLE',
      allowed: false,
      userMessage: buildSpreadDataUnavailableMessage(),
      settings,
      auditRecord: {
        status: 'SPREAD_DATA_UNAVAILABLE',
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
    const reason = quoteResult?.reason || 'Live bid/ask quote unavailable.';
    return {
      status: 'SPREAD_DATA_UNAVAILABLE',
      allowed: false,
      userMessage: buildSpreadDataUnavailableMessage(),
      settings,
      auditRecord: {
        status: 'SPREAD_DATA_UNAVAILABLE',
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
        quoteTimestamp:
          quoteResult?.quoteTimestampMs && Number.isFinite(quoteResult.quoteTimestampMs)
            ? new Date(quoteResult.quoteTimestampMs).toISOString()
            : null,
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
    const reason = calc.reason || 'Live bid/ask quote failed validation.';
    return {
      status: 'SPREAD_DATA_UNAVAILABLE',
      allowed: false,
      userMessage: buildSpreadDataUnavailableMessage(),
      settings,
      auditRecord: {
        status: 'SPREAD_DATA_UNAVAILABLE',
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
        quoteTimestamp:
          calc.quoteTimestampMs && Number.isFinite(calc.quoteTimestampMs)
            ? new Date(calc.quoteTimestampMs).toISOString()
            : null,
        watcherId: params.watcherId,
        userId: params.userId,
        reason,
        quoteSource: quoteResult.source || null
      }
    };
  }

  // Unit consistency safeguard: never silently compare values expressed in different units
  if (calc.unitSize !== unitSpec.unitSize || calc.unitLabel !== unitSpec.unitLabel) {
    return {
      status: 'SPREAD_DATA_UNAVAILABLE',
      allowed: false,
      userMessage: buildSpreadDataUnavailableMessage(),
      settings,
      auditRecord: {
        status: 'SPREAD_DATA_UNAVAILABLE',
        symbol: params.symbol,
        canonicalSymbol: unitSpec.canonicalSymbol,
        bid: calc.bid,
        ask: calc.ask,
        spread: null,
        spreadUnit: unitSpec.unitLabel,
        rawSpread: calc.rawSpread,
        maxAllowedSpread,
        usedSymbolSpecificLimit,
        timestamp: timestampIso,
        quoteTimestamp: calc.quoteTimestampMs ? new Date(calc.quoteTimestampMs).toISOString() : null,
        watcherId: params.watcherId,
        userId: params.userId,
        reason: `Spread unit mismatch between quote (${calc.unitSize} ${calc.unitLabel}) and threshold (${unitSpec.unitSize} ${unitSpec.unitLabel}).`,
        quoteSource: quoteResult.source || null
      }
    };
  }

  const quoteTsIso = calc.quoteTimestampMs ? new Date(calc.quoteTimestampMs).toISOString() : null;

  if (calc.convertedSpread > maxAllowedSpread) {
    const userMessage = buildHighSpreadBlockedMessage(
      calc.convertedSpread,
      maxAllowedSpread,
      unitSpec
    );
    const reason = `Live spread ${formatSpreadNumber(calc.convertedSpread)} ${unitSpec.unitLabel} exceeds configured limit ${formatSpreadNumber(maxAllowedSpread)} ${unitSpec.unitLabel}.`;
    return {
      status: 'BLOCKED_HIGH_SPREAD',
      allowed: false,
      userMessage,
      settings,
      auditRecord: {
        status: 'BLOCKED_HIGH_SPREAD',
        symbol: params.symbol,
        canonicalSymbol: calc.canonicalSymbol,
        bid: calc.bid,
        ask: calc.ask,
        spread: calc.convertedSpread,
        spreadUnit: unitSpec.unitLabel,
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
    status: 'ALLOWED',
    allowed: true,
    userMessage: null,
    settings,
    auditRecord: {
      status: 'ALLOWED',
      symbol: params.symbol,
      canonicalSymbol: calc.canonicalSymbol,
      bid: calc.bid,
      ask: calc.ask,
      spread: calc.convertedSpread,
      spreadUnit: unitSpec.unitLabel,
      rawSpread: calc.rawSpread,
      maxAllowedSpread,
      usedSymbolSpecificLimit,
      timestamp: timestampIso,
      quoteTimestamp: quoteTsIso,
      watcherId: params.watcherId,
      userId: params.userId,
      reason: `Live spread ${formatSpreadNumber(calc.convertedSpread)} ${unitSpec.unitLabel} is within configured limit ${formatSpreadNumber(maxAllowedSpread)} ${unitSpec.unitLabel}.`,
      quoteSource: quoteResult.source || null
    }
  };
}

const spreadNotificationCooldownMap: Map<string, number> =
  (globalThis as any).__gaksSpreadNoticeCooldowns || new Map<string, number>();
(globalThis as any).__gaksSpreadNoticeCooldowns = spreadNotificationCooldownMap;

/**
 * Deduplicates concise Telegram notices per watcher, status, and closed candle window
 * so repeated scans while waiting for spread to normalize do not flood Telegram.
 */
export async function sendSpreadTelegramAlertOnce(params: {
  watcherId: string;
  status: 'BLOCKED_HIGH_SPREAD' | 'SPREAD_DATA_UNAVAILABLE';
  candleTimestamp: string;
  chatId: string | number | null | undefined;
  message: string;
  sendFn: (chatId: string | number, text: string) => Promise<boolean>;
  nowMs?: number;
  cooldownMs?: number;
}): Promise<boolean> {
  if (!params.chatId || !params.message) return false;
  const nowMs = params.nowMs ?? Date.now();
  const cooldownMs = params.cooldownMs ?? 15 * 60 * 1000;
  const dedupKey = `${params.watcherId}:${params.status}:${params.candleTimestamp || 'nocandle'}`;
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
