import { Candle } from "./strategy-engine.js";
import { getMarketSchedule } from "./market-hours.js";
import { redactSecretsInText, sanitizeErrorMessage } from "./secret-sanitizer.js";
import {
  getAdminMonitoringSettings,
  reportMonitoringEvent,
  resolveMonitoringEvent,
  updateServiceHealthSnapshot,
} from "./admin-monitoring.js";

export interface MarketDataRequest {
  symbol: string;
  timeframe: string;
  requiredCount: number;
  watcherId?: string;
  userId?: string;
  purpose?: string;
}

export interface MarketDataResult {
  isValid: boolean;
  candles: Candle[];
  reason?: string;
  currentPrice?: number;
  fromCache?: boolean;
  cacheAgeMs?: number;
  creditsUsed?: number | null;
  creditsRemaining?: number | null;
  errorType?: 'QUOTA_EXHAUSTED' | 'RATE_LIMITED' | 'NETWORK_TIMEOUT' | 'INVALID_CREDENTIAL' | 'UNAVAILABLE' | 'TEMPORARY_ERROR';
}

export type LiveQuoteErrorType =
  | 'BID_ASK_UNAVAILABLE'
  | 'INVALID_QUOTE'
  | 'STALE_QUOTE'
  | 'QUOTA_EXHAUSTED'
  | 'RATE_LIMITED'
  | 'MARKET_CLOSED'
  | 'INVALID_CREDENTIAL'
  | 'NETWORK_TIMEOUT'
  | 'UNAVAILABLE';

export interface LiveQuoteResult {
  available: boolean;
  symbol: string;
  bid: number | null;
  ask: number | null;
  quoteTimestampMs: number | null;
  quoteTimestampSource?: string | null;
  source: string;
  reason?: string;
  fromCache?: boolean;
  errorType?: LiveQuoteErrorType;
}

export type GatewayProviderStatus = 'HEALTHY' | 'LIMITED' | 'QUOTA_EXHAUSTED' | 'UNAVAILABLE' | 'INVALID_CREDENTIAL';

export interface GatewayHealthState {
  status: GatewayProviderStatus;
  providerName: string;
  creditsUsed: number | null;
  creditsRemaining: number | null;
  currentMinuteUsage: number;
  dailyUsage: number;
  lastSuccessfulRequest: number | null;
  lastQuotaError: number | null;
  lastFailure: number | null;
  lastHttpStatus: number | null;
  cooldownUntil: number | null;
  consecutiveFailures: number;
  watchersWaitingForRecovery: number;
  totalRequests: number;
  cacheHits: number;
  requestsSaved: number;
  deduplicatedRequests: number;
  quotaBlockedRequests: number;
}

// ----------------------------------------------------
// Centrally Configured Provider Limits & Policies
// ----------------------------------------------------
export const MARKET_DATA_PROVIDER_LIMITS = {
  providerName: 'Twelve Data',
  minuteCredits: 8,           // Twelve Data Free/Basic tier limit: 8 credits / minute
  dailyCredits: 800,          // Twelve Data Free/Basic tier limit: 800 credits / day
  safetyReserve: 1,           // Keep at least 1 credit safety buffer before hitting hard 429
  requestTimeoutMs: 5000,     // 5,000 ms hard timeout per HTTP request
  maxRetries: 1,              // At most 1 retry for transient 5xx/network errors
  baseDelayMs: 500,

  // Timeframe-aware cache TTLs (ms) matching specification
  timeframeTtlMs: {
    'M1': 45 * 1000,          // 30-60s
    'M5': 90 * 1000,          // 60-120s
    'M15': 150 * 1000,        // 120-180s
    'M30': 240 * 1000,        // 180-300s
    'H1': 450 * 1000,         // 300-600s
    'H2': 600 * 1000,         // 10 minutes
    'H4': 1200 * 1000,        // 600-1800s (20m)
    'D1': 2700 * 1000,        // 1800-3600s (45m)
    'W1': 14400 * 1000,       // 4 hours
    'MN1': 86400 * 1000       // 24 hours
  } as Record<string, number>,

  // Maximum acceptable data age thresholds (ms) matching specification
  maxAcceptableAgeMs: {
    'M1': 5 * 60 * 1000,       // 5 min
    'M5': 10 * 60 * 1000,      // 10 min
    'M15': 30 * 60 * 1000,     // 30 min
    'M30': 60 * 60 * 1000,     // 60 min
    'H1': 2 * 3600 * 1000,     // 2 hours
    'H2': 4 * 3600 * 1000,     // 4 hours
    'H4': 8 * 3600 * 1000,     // 8 hours
    'D1': 48 * 3600 * 1000,    // 48 hours
    'W1': 7 * 86400 * 1000,    // 7 days
    'MN1': 30 * 86400 * 1000   // 30 days
  } as Record<string, number>,

  priceTtlMs: 30 * 1000,       // 30 seconds for spot price
  quoteTtlMs: 15 * 1000,       // 15 seconds positive cache for live bid/ask quotes
  unavailableQuoteCooldownMs: 45 * 1000, // 45s cooldown when bid/ask is missing or provider errors
  defaultMaxQuoteAgeMs: 30 * 1000        // Quotes older than 30s are rejected as stale
};

// ----------------------------------------------------
// Canonical Local Symbol Formatting & Validation
// Avoids costly remote symbol_search API credit consumption for standard instruments
// ----------------------------------------------------
const KNOWN_CANONICAL_SYMBOLS = new Set([
  'EURUSD', 'GBPUSD', 'USDJPY', 'AUDUSD', 'USDCAD', 'USDCHF', 'NZDUSD',
  'EURGBP', 'EURJPY', 'GBPJPY', 'AUDJPY', 'EURAUD', 'EURCAD', 'EURCHF', 'EURNZD',
  'GBPCHF', 'GBPAUD', 'GBPCAD', 'GBPNZD', 'AUDCAD', 'AUDNZD', 'AUDCHF',
  'CADJPY', 'CADCHF', 'CHFJPY', 'NZDJPY', 'NZDCAD', 'NZDCHF',
  'XAUUSD', 'XAGUSD',
  'BTCUSD', 'ETHUSD', 'SOLUSD', 'XRPUSD', 'LTCUSD', 'ADAUSD', 'DOGEUSD',
  'BNBUSD', 'AVAXUSD', 'DOTUSD', 'LINKUSD', 'MATICUSD', 'POLUSD', 'UNIUSD',
  'NEARUSD', 'TRXUSD', 'ATOMUSD', 'BCHUSD', 'TONUSD', 'SUIUSD', 'SHIBUSD',
  'BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'XRPUSDT', 'LTCUSDT', 'ADAUSDT', 'DOGEUSDT',
  'BNBUSDT', 'AVAXUSDT', 'DOTUSDT', 'LINKUSDT', 'MATICUSDT', 'SUIUSDT', 'TONUSDT',
  'BTCUSDC', 'ETHUSDC', 'SOLUSDC', 'XRPUSDC',
  'NAS100', 'US100', 'NDX', 'USTEC', 'US30', 'DJ30', 'WS30',
  'SPX500', 'SPX', 'US500', 'US2000', 'RUT',
  'GER30', 'GER40', 'DE30', 'DE40', 'DAX', 'UK100', 'FTSE', 'FRA40', 'EU50', 'JP225', 'HK50', 'AUS200'
]);

export function mapTimeframeToInterval(timeframe: string): string {
  const mapping: Record<string, string> = {
    'M1': '1min', 'M5': '5min', 'M15': '15min', 'M30': '30min',
    'H1': '1h', 'H2': '2h', 'H4': '4h',
    'D1': '1day', 'W1': '1week', 'MN1': '1month'
  };
  return mapping[timeframe] || '1h';
}

export function toCanonicalSymbol(symbol: string): string {
  if (!symbol) return 'EURUSD';
  return symbol.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function toDisplaySymbol(symbol: string): string {
  const upper = toCanonicalSymbol(symbol);
  if (!upper) return 'EUR/USD';
  if (upper.endsWith('USDT') && upper.length > 4) {
    return `${upper.slice(0, -4)}/USDT`;
  }
  if (upper.endsWith('USDC') && upper.length > 4) {
    return `${upper.slice(0, -4)}/USDC`;
  }
  if (upper.endsWith('BUSD') && upper.length > 4) {
    return `${upper.slice(0, -4)}/BUSD`;
  }
  const hasDigits = /\d/.test(upper);
  if (!hasDigits && upper.length === 6) {
    return `${upper.slice(0, 3)}/${upper.slice(3)}`;
  }
  if (!hasDigits && upper.length > 6 && (upper.endsWith('USD') || upper.endsWith('EUR') || upper.endsWith('GBP') || upper.endsWith('JPY'))) {
    return `${upper.slice(0, -3)}/${upper.slice(-3)}`;
  }
  return upper;
}

export function isKnownStandardSymbol(symbol: string): boolean {
  const canonical = toCanonicalSymbol(symbol);
  return KNOWN_CANONICAL_SYMBOLS.has(canonical);
}

// ----------------------------------------------------
// Market Data Gateway Class
// ----------------------------------------------------
export class MarketDataGateway {
  private healthState: GatewayHealthState;
  private primaryApiKey: string;
  private secondaryApiKey: string | null;

  // Server-side cache storage (Provider agnostic, shared across cron, manual scans, watchers)
  private candleCache = new Map<string, { timestamp: number; result: MarketDataResult; cachedAt: number }>();
  private priceCache = new Map<string, { timestamp: number; price: number }>();
  private quoteCache = new Map<string, { cachedAt: number; expiresAt: number; result: LiveQuoteResult }>();
  private symbolCache = new Map<string, { isValid: boolean; matchedSymbol?: string; instrumentType?: string; reason?: string }>();

  // In-flight request deduplication map (prevents duplicate simultaneous requests)
  private inFlightCandleRequests = new Map<string, Promise<MarketDataResult>>();
  private inFlightPriceRequests = new Map<string, Promise<number | null>>();
  private inFlightQuoteRequests = new Map<string, Promise<LiveQuoteResult>>();
  private inFlightSymbolRequests = new Map<string, Promise<{ isValid: boolean; matchedSymbol?: string; instrumentType?: string; reason?: string }>>();

  // Minute rate tracking
  private currentMinuteWindowStart = Math.floor(Date.now() / 60000) * 60000;
  private minuteRequestCount = 0;

  // Daily rate tracking
  private currentDailyWindowStart = new Date().setUTCHours(0, 0, 0, 0);
  private dailyRequestCount = 0;

  constructor() {
    this.primaryApiKey = process.env.TWELVE_DATA_API_KEY_PRIMARY || process.env.TWELVE_DATA_API_KEY || '';
    this.secondaryApiKey = process.env.TWELVE_DATA_API_KEY_SECONDARY || null;

    this.healthState = {
      status: 'HEALTHY',
      providerName: MARKET_DATA_PROVIDER_LIMITS.providerName,
      creditsUsed: null,
      creditsRemaining: null,
      currentMinuteUsage: 0,
      dailyUsage: 0,
      lastSuccessfulRequest: null,
      lastQuotaError: null,
      lastFailure: null,
      lastHttpStatus: null,
      cooldownUntil: null,
      consecutiveFailures: 0,
      watchersWaitingForRecovery: 0,
      totalRequests: 0,
      cacheHits: 0,
      requestsSaved: 0,
      deduplicatedRequests: 0,
      quotaBlockedRequests: 0
    };
  }

  public getHealth(): GatewayHealthState {
    this.refreshRollingWindows();
    return { ...this.healthState };
  }

  // In-flight monitoring promises for non-blocking execution & deterministic test flushing
  private pendingMonitoring = new Set<Promise<void>>();

  public async flushMonitoring(): Promise<void> {
    if (this.pendingMonitoring.size === 0) return;
    await Promise.allSettled(Array.from(this.pendingMonitoring));
  }

  private enqueueMonitoringTask(task: () => Promise<void>): void {
    const p = Promise.resolve()
      .then(task)
      .catch(() => {
        // Non-fatal: monitoring must never interrupt market data execution
      })
      .finally(() => {
        this.pendingMonitoring.delete(p);
      });
    this.pendingMonitoring.add(p);
  }

  public resetHealth(): void {
    this.healthState.status = 'HEALTHY';
    this.healthState.cooldownUntil = null;
    this.healthState.consecutiveFailures = 0;
    this.healthState.watchersWaitingForRecovery = 0;
  }

  /**
   * Refreshes minute and daily rate limit windows and auto-recovers cooldowns.
   */
  private refreshRollingWindows(): void {
    const now = Date.now();

    // Check minute rolling reset
    const currentMinute = Math.floor(now / 60000) * 60000;
    if (currentMinute > this.currentMinuteWindowStart) {
      this.currentMinuteWindowStart = currentMinute;
      this.minuteRequestCount = 0;
      this.healthState.currentMinuteUsage = 0;

      // Auto-recover if status was QUOTA_EXHAUSTED or LIMITED due to minute capacity
      if (
        (this.healthState.status === 'QUOTA_EXHAUSTED' || this.healthState.status === 'LIMITED') &&
        (!this.healthState.cooldownUntil || now >= this.healthState.cooldownUntil)
      ) {
        console.log(`[MARKET DATA GATEWAY] Minute window reset. Status auto-recovered to HEALTHY.`);
        this.healthState.status = 'HEALTHY';
        this.healthState.cooldownUntil = null;
        this.healthState.watchersWaitingForRecovery = 0;
      }
    }

    // Check daily rolling reset
    const todayMidnight = new Date().setUTCHours(0, 0, 0, 0);
    if (todayMidnight > this.currentDailyWindowStart) {
      this.currentDailyWindowStart = todayMidnight;
      this.dailyRequestCount = 0;
      this.healthState.dailyUsage = 0;
    }

    // Check if cooldown timer expired
    if (this.healthState.cooldownUntil && now >= this.healthState.cooldownUntil) {
      this.healthState.cooldownUntil = null;
      if (this.healthState.status === 'QUOTA_EXHAUSTED' || this.healthState.status === 'LIMITED') {
        this.healthState.status = 'HEALTHY';
        this.healthState.watchersWaitingForRecovery = 0;
      }
    }
  }

  /**
   * Inspects and parses response headers for Twelve Data quota metrics.
   */
  private inspectQuotaHeaders(headers: Headers): void {
    const used = headers.get('api-credits-used');
    const left = headers.get('api-credits-left');

    if (used) {
      const parsedUsed = parseInt(used, 10);
      if (!isNaN(parsedUsed)) {
        this.healthState.creditsUsed = parsedUsed;
      }
    }

    if (left) {
      const parsedLeft = parseInt(left, 10);
      if (!isNaN(parsedLeft)) {
        this.healthState.creditsRemaining = parsedLeft;

        // If credits left is approaching safety reserve, adjust status to LIMITED
        if (parsedLeft <= MARKET_DATA_PROVIDER_LIMITS.safetyReserve) {
          console.warn(`[MARKET DATA QUOTA] API credits remaining (${parsedLeft}) <= safety reserve (${MARKET_DATA_PROVIDER_LIMITS.safetyReserve}). Setting status to LIMITED.`);
          this.healthState.status = 'LIMITED';
          this.healthState.cooldownUntil = Math.max(this.healthState.cooldownUntil || 0, Date.now() + 60000);
        }

        const localMinute = this.minuteRequestCount;
        const localDaily = this.dailyRequestCount;
        this.enqueueMonitoringTask(async () => {
          const { settings } = await getAdminMonitoringSettings();
          const reserveThreshold = settings.thresholds.twelveDataRespectReserve
            ? MARKET_DATA_PROVIDER_LIMITS.safetyReserve
            : 0;
          const warnThreshold = Math.max(
            reserveThreshold,
            settings.thresholds.twelveDataMinRemainingCredits
          );

          if (parsedLeft <= 0) {
            await reportMonitoringEvent({
              incidentKey: 'twelve_data:quota_exhausted',
              category: 'twelve_data',
              service: 'Twelve Data',
              event: 'Twelve Data API Quota Exhausted',
              severity: 'CRITICAL',
              status: `Remaining provider credits reached 0 (Local counter: ${localMinute}/${MARKET_DATA_PROVIDER_LIMITS.minuteCredits}/min, ${localDaily}/${MARKET_DATA_PROVIDER_LIMITS.dailyCredits}/day)`,
              impact: 'Market scans requiring fresh Twelve Data calls are blocked until quota resets.',
              action: 'Wait for quota reset window or verify Twelve Data plan limits.',
              metadata: { providerCreditsLeft: parsedLeft, reserveThreshold },
            });
          } else if (parsedLeft <= reserveThreshold || parsedLeft <= warnThreshold) {
            await reportMonitoringEvent({
              incidentKey: 'twelve_data:low_quota',
              category: 'twelve_data',
              service: 'Twelve Data',
              event: parsedLeft <= reserveThreshold
                ? 'Twelve Data Credits Reached Reserve Threshold'
                : 'Twelve Data API Quota Running Low',
              severity: parsedLeft <= reserveThreshold ? 'WARNING' : 'INFO',
              status: `Provider reported ${parsedLeft} credit(s) remaining (Reserve: ${MARKET_DATA_PROVIDER_LIMITS.safetyReserve}, Threshold: ${warnThreshold})`,
              impact: 'Approaching quota limit; non-essential scans may be throttled.',
              action: 'Monitor Twelve Data consumption or upgrade plan if scans are skipped.',
              metadata: { providerCreditsLeft: parsedLeft, warnThreshold, reserveThreshold },
            });
          } else {
            await Promise.all([
              resolveMonitoringEvent({
                incidentKey: 'twelve_data:low_quota',
                category: 'twelve_data',
                service: 'Twelve Data',
                event: 'Twelve Data Quota Healthy',
                status: `Provider reported ${parsedLeft} credit(s) remaining`,
              }),
              resolveMonitoringEvent({
                incidentKey: 'twelve_data:quota_exhausted',
                category: 'twelve_data',
                service: 'Twelve Data',
                event: 'Twelve Data Quota Restored',
                status: `Provider reported ${parsedLeft} credit(s) available`,
              }),
            ]);
          }
        });
      }
    }
  }

  /**
   * Checks local quota budget before issuing any network request.
   * Returns true if quota is available, false if blocked.
   */
  private checkQuotaBudget(logContext: { watcherId?: string; userId?: string; symbol?: string }): { allowed: boolean; reason?: string } {
    this.refreshRollingWindows();
    const now = Date.now();

    // 1. Check active cooldown
    if (this.healthState.cooldownUntil && now < this.healthState.cooldownUntil) {
      const remainingCooldownMs = this.healthState.cooldownUntil - now;
      this.healthState.watchersWaitingForRecovery++;
      this.healthState.quotaBlockedRequests++;
      return {
        allowed: false,
        reason: `Provider in quota cooldown for next ${(remainingCooldownMs / 1000).toFixed(1)}s`
      };
    }

    // 2. Check local minute budget
    const maxMinuteCredits = MARKET_DATA_PROVIDER_LIMITS.minuteCredits - MARKET_DATA_PROVIDER_LIMITS.safetyReserve;
    if (this.minuteRequestCount >= maxMinuteCredits) {
      const secondsUntilMinuteReset = Math.ceil((this.currentMinuteWindowStart + 60000 - now) / 1000);
      this.healthState.status = 'LIMITED';
      this.healthState.cooldownUntil = this.currentMinuteWindowStart + 60000;
      this.healthState.watchersWaitingForRecovery++;
      this.healthState.quotaBlockedRequests++;
      return {
        allowed: false,
        reason: `Local minute budget reached (${this.minuteRequestCount}/${MARKET_DATA_PROVIDER_LIMITS.minuteCredits}). Cooldown active for ${secondsUntilMinuteReset}s.`
      };
    }

    // 3. Check credits remaining from provider header
    if (this.healthState.creditsRemaining !== null && this.healthState.creditsRemaining <= MARKET_DATA_PROVIDER_LIMITS.safetyReserve) {
      this.healthState.status = 'QUOTA_EXHAUSTED';
      this.healthState.cooldownUntil = Date.now() + 60000;
      this.healthState.watchersWaitingForRecovery++;
      this.healthState.quotaBlockedRequests++;
      return {
        allowed: false,
        reason: `Provider credits remaining (${this.healthState.creditsRemaining}) exhausted safety reserve.`
      };
    }

    // 4. Check daily limit
    if (this.dailyRequestCount >= MARKET_DATA_PROVIDER_LIMITS.dailyCredits) {
      this.healthState.status = 'QUOTA_EXHAUSTED';
      this.healthState.quotaBlockedRequests++;
      return {
        allowed: false,
        reason: `Daily quota limit reached (${this.dailyRequestCount}/${MARKET_DATA_PROVIDER_LIMITS.dailyCredits}).`
      };
    }

    return { allowed: true };
  }

  /**
   * Records a successfully executed network request.
   */
  private recordRequestSuccess(headers: Headers): void {
    this.healthState.status = 'HEALTHY';
    this.healthState.lastSuccessfulRequest = Date.now();
    this.healthState.consecutiveFailures = 0;
    this.healthState.totalRequests++;
    this.minuteRequestCount++;
    this.dailyRequestCount++;
    this.healthState.currentMinuteUsage = this.minuteRequestCount;
    this.healthState.dailyUsage = this.dailyRequestCount;
    this.inspectQuotaHeaders(headers);

    const creditsLeftSnapshot = this.healthState.creditsRemaining;
    const localMinute = this.minuteRequestCount;
    const localDaily = this.dailyRequestCount;

    this.enqueueMonitoringTask(async () => {
      await updateServiceHealthSnapshot({
        serviceKey: 'twelve_data',
        serviceName: 'Twelve Data Market API',
        status: 'HEALTHY',
        lastSuccessAt: new Date().toISOString(),
        lastError: null,
        metrics: {
          minuteCreditsUsed: localMinute,
          minuteCreditsLimit: MARKET_DATA_PROVIDER_LIMITS.minuteCredits,
          dailyCreditsUsed: localDaily,
          dailyCreditsLimit: MARKET_DATA_PROVIDER_LIMITS.dailyCredits,
          providerCreditsLeft: creditsLeftSnapshot,
        },
      });

      const statusMsg = `Twelve Data requests succeeding normally (Provider credits left: ${creditsLeftSnapshot ?? 'N/A'}, Local usage: ${localMinute}/${MARKET_DATA_PROVIDER_LIMITS.minuteCredits}/min)`;
      await Promise.all([
        resolveMonitoringEvent({
          incidentKey: 'twelve_data:http_429',
          category: 'twelve_data',
          service: 'Twelve Data',
          event: 'Twelve Data Rate Limit Cleared',
          status: statusMsg,
        }),
        resolveMonitoringEvent({
          incidentKey: 'twelve_data:unavailable',
          category: 'twelve_data',
          service: 'Twelve Data',
          event: 'Twelve Data Connectivity Restored',
          status: statusMsg,
        }),
        resolveMonitoringEvent({
          incidentKey: 'twelve_data:auth_failed',
          category: 'twelve_data',
          service: 'Twelve Data',
          event: 'Twelve Data Authentication Restored',
          status: statusMsg,
        }),
        resolveMonitoringEvent({
          incidentKey: 'twelve_data:repeated_failures',
          category: 'twelve_data',
          service: 'Twelve Data',
          event: 'Twelve Data Market Data Restored',
          status: statusMsg,
        }),
      ]);
    });
  }

  /**
   * Records a failed network request.
   */
  private recordRequestFailure(status: number | null, errorMessage: string, headers?: Headers): void {
    this.healthState.lastFailure = Date.now();
    this.healthState.lastHttpStatus = status;
    this.healthState.consecutiveFailures++;
    this.healthState.totalRequests++;
    this.minuteRequestCount++;
    this.dailyRequestCount++;
    this.healthState.currentMinuteUsage = this.minuteRequestCount;
    this.healthState.dailyUsage = this.dailyRequestCount;

    if (headers) {
      this.inspectQuotaHeaders(headers);
    }

    const consecutive = this.healthState.consecutiveFailures;
    const providerCreditsLeft = this.healthState.creditsRemaining;
    const localMinute = this.minuteRequestCount;
    const localDaily = this.dailyRequestCount;
    const safeMsg = sanitizeErrorMessage(errorMessage, 'Market data request failed');
    const isRateLimit =
      status === 429 ||
      errorMessage.includes('429') ||
      errorMessage.toLowerCase().includes('limit') ||
      errorMessage.includes('RATE_LIMITED') ||
      errorMessage.toLowerCase().includes('credits');
    const isAuthFailure =
      status === 401 ||
      status === 403 ||
      errorMessage.toLowerCase().includes('apikey') ||
      errorMessage.toLowerCase().includes('api key');
    const isServerUnavailable = Boolean(status && status >= 500);

    if (isRateLimit) {
      this.healthState.status = 'QUOTA_EXHAUSTED';
      this.healthState.lastQuotaError = Date.now();
      this.healthState.cooldownUntil = Date.now() + 60000; // 60s cooldown until next minute window
      console.warn(`[MARKET DATA QUOTA EXHAUSTED] HTTP 429 detected. Cooldown set to 60s. Credits Used: ${this.healthState.creditsUsed ?? 'N/A'}, Credits Left: ${this.healthState.creditsRemaining ?? 'N/A'}`);
    } else if (isAuthFailure) {
      this.healthState.status = 'INVALID_CREDENTIAL';
    } else if (isServerUnavailable) {
      this.healthState.status = 'UNAVAILABLE';
    } else {
      this.healthState.status = 'LIMITED';
    }

    this.enqueueMonitoringTask(async () => {
      await updateServiceHealthSnapshot({
        serviceKey: 'twelve_data',
        serviceName: 'Twelve Data Market API',
        status: isAuthFailure || isServerUnavailable || isRateLimit ? 'UNAVAILABLE' : 'DEGRADED',
        lastFailureAt: new Date().toISOString(),
        lastError: safeMsg,
        metrics: {
          consecutiveFailures: consecutive,
          lastHttpStatus: status,
          minuteCreditsUsed: localMinute,
          minuteCreditsLimit: MARKET_DATA_PROVIDER_LIMITS.minuteCredits,
          dailyCreditsUsed: localDaily,
          dailyCreditsLimit: MARKET_DATA_PROVIDER_LIMITS.dailyCredits,
          providerCreditsLeft,
        },
      });

      const quotaDisplay =
        providerCreditsLeft !== null
          ? `Provider credits left: ${providerCreditsLeft}`
          : `Provider credits left: N/A (Local usage: ${localMinute}/${MARKET_DATA_PROVIDER_LIMITS.minuteCredits}/min, ${localDaily}/${MARKET_DATA_PROVIDER_LIMITS.dailyCredits}/day)`;

      if (isAuthFailure) {
        await reportMonitoringEvent({
          incidentKey: 'twelve_data:auth_failed',
          category: 'twelve_data',
          service: 'Twelve Data',
          event: 'Twelve Data Authentication Failed',
          severity: 'CRITICAL',
          status: `HTTP ${status ?? 401} — ${safeMsg}`,
          impact: 'All live market data quotes and historical candles are failing.',
          action: 'Check TWELVE_DATA_API_KEY in Vercel environment variables.',
          metadata: { httpStatus: status, providerCreditsLeft },
        });
      } else if (isRateLimit) {
        await reportMonitoringEvent({
          incidentKey: 'twelve_data:http_429',
          category: 'twelve_data',
          service: 'Twelve Data',
          event: 'Twelve Data Quota Exhausted / HTTP 429',
          severity: consecutive >= 2 || providerCreditsLeft === 0 ? 'CRITICAL' : 'WARNING',
          status: `HTTP ${status ?? 429} rate limit — ${quotaDisplay}`,
          impact: 'Fresh market data fetches paused in 60s cooldown; cached candles used when valid.',
          action: 'Wait for quota reset or check Twelve Data plan / polling load.',
          metadata: { httpStatus: status, consecutive, providerCreditsLeft, localMinute, localDaily },
        });
      } else if (isServerUnavailable) {
        await reportMonitoringEvent({
          incidentKey: 'twelve_data:unavailable',
          category: 'twelve_data',
          service: 'Twelve Data',
          event: 'Twelve Data Service Unavailable',
          severity: consecutive >= 3 ? 'CRITICAL' : 'WARNING',
          status: `HTTP ${status} upstream failure (${consecutive} consecutive failure(s)) — ${quotaDisplay}`,
          impact: 'Watcher market scans cannot fetch fresh prices or candles from Twelve Data.',
          action: 'Monitor Twelve Data provider status; scans will auto-resume when upstream recovers.',
          metadata: { httpStatus: status, consecutive },
        });
      } else if (consecutive >= 3) {
        await reportMonitoringEvent({
          incidentKey: 'twelve_data:repeated_failures',
          category: 'twelve_data',
          service: 'Twelve Data',
          event: 'Repeated Market Data Request Failures',
          severity: consecutive >= 5 ? 'CRITICAL' : 'WARNING',
          status: `${consecutive} consecutive failures (${safeMsg}) — ${quotaDisplay}`,
          impact: 'Live market scans are experiencing repeated transport or data failures.',
          action: 'Inspect network connectivity and Twelve Data response errors.',
          metadata: { httpStatus: status, consecutive },
        });
      }
    });
  }

  /**
   * Structured diagnostic logger. Never logs API keys.
   */
  private logRequest(details: {
    watcherId?: string;
    userId?: string;
    symbol: string;
    timeframe?: string;
    endpoint: string;
    purpose: string;
    creditsUsed: number | null;
    creditsRemaining: number | null;
    httpStatus: number | null;
    quotaStatus: string;
    retryCount: number;
    dedupStatus: 'FRESH_NETWORK' | 'IN_FLIGHT_DEDUP' | 'CACHE_HIT' | 'BLOCKED_QUOTA';
  }): void {
    console.log(
      `[MARKET DATA GATEWAY] ` +
      `Watcher: ${details.watcherId || 'N/A'} | ` +
      `User: ${details.userId || 'N/A'} | ` +
      `Pair: ${details.symbol} ${details.timeframe || ''} | ` +
      `Endpoint: ${details.endpoint} | ` +
      `Purpose: ${details.purpose} | ` +
      `Status: ${details.httpStatus ?? 'N/A'} (${details.quotaStatus}) | ` +
      `Credits Used/Left: ${details.creditsUsed ?? '?'}/${details.creditsRemaining ?? '?'} | ` +
      `Dedup: ${details.dedupStatus} | ` +
      `Retry: ${details.retryCount}`
    );
  }

  /**
   * Validates a symbol locally or via cache/Twelve Data search.
   * Standard symbols are validated instantly without consuming API credits!
   */
  public async validateSymbol(symbol: string, apiKeyOverride?: string): Promise<{ isValid: boolean; matchedSymbol?: string; instrumentType?: string; reason?: string }> {
    const rawUpper = (symbol || '').toUpperCase().trim();
    const canonical = toCanonicalSymbol(rawUpper);
    const display = toDisplaySymbol(rawUpper);

    // 1. Instant local validation for known standard pairs (0 API credits used)
    if (isKnownStandardSymbol(canonical)) {
      const isCryptoSym =
        canonical.endsWith('USDT') || canonical.endsWith('USDC') || canonical.endsWith('BUSD') ||
        canonical.includes('BTC') || canonical.includes('ETH') || canonical.includes('SOL') ||
        canonical.includes('XRP') || canonical.includes('LTC') || canonical.includes('ADA') ||
        canonical.includes('DOGE') || canonical.includes('BNB') || canonical.includes('AVAX') ||
        canonical.includes('DOT') || canonical.includes('LINK') || canonical.includes('MATIC') ||
        canonical.includes('POL') || canonical.includes('UNI') || canonical.includes('NEAR') ||
        canonical.includes('TRX') || canonical.includes('ATOM') || canonical.includes('BCH') ||
        canonical.includes('TON') || canonical.includes('SUI') || canonical.includes('SHIB');
      const isMetalSym = canonical.includes('XAU') || canonical.includes('XAG') || canonical.includes('GOLD') || canonical.includes('SILVER');
      const isIndexSym = /\d/.test(canonical) || canonical.includes('NDX') || canonical.includes('SPX') || canonical.includes('DAX') || canonical.includes('FTSE') || canonical.includes('DOW');
      const result = {
        isValid: true,
        matchedSymbol: display,
        instrumentType: isCryptoSym ? 'Crypto' : isMetalSym ? 'Commodity' : isIndexSym ? 'Index' : 'Physical Currency'
      };
      this.symbolCache.set(canonical, result);
      return result;
    }

    // 2. Check in-memory symbol validation cache
    if (this.symbolCache.has(canonical)) {
      this.healthState.cacheHits++;
      this.healthState.requestsSaved++;
      return this.symbolCache.get(canonical)!;
    }

    // 3. Check in-flight validation requests
    const inFlightKey = `sym_${canonical}`;
    if (this.inFlightSymbolRequests.has(inFlightKey)) {
      this.healthState.deduplicatedRequests++;
      this.healthState.requestsSaved++;
      return this.inFlightSymbolRequests.get(inFlightKey)!;
    }

    // 4. Check quota budget before performing remote symbol search
    const quotaCheck = this.checkQuotaBudget({ symbol: display });
    if (!quotaCheck.allowed) {
      return {
        isValid: false,
        reason: 'MARKET_DATA_PROVIDER_QUOTA_EXHAUSTED'
      };
    }

    const key = apiKeyOverride || this.primaryApiKey || process.env.TWELVE_DATA_API_KEY_PRIMARY || process.env.TWELVE_DATA_API_KEY || '';
    if (!key) {
      return { isValid: false, reason: 'Twelve Data API key not configured' };
    }

    const promise = (async () => {
      const searchUrl = `https://api.twelvedata.com/symbol_search?symbol=${encodeURIComponent(display)}`;
      try {
        const response = await fetch(searchUrl, {
          headers: { Authorization: `apikey ${key}` },
          signal: AbortSignal.timeout(MARKET_DATA_PROVIDER_LIMITS.requestTimeoutMs),
        });
        if (response.status === 429) {
          this.recordRequestFailure(429, 'Rate limit', response.headers);
          this.logRequest({
            symbol: display,
            endpoint: '/symbol_search',
            purpose: 'Symbol Validation',
            creditsUsed: this.healthState.creditsUsed,
            creditsRemaining: this.healthState.creditsRemaining,
            httpStatus: 429,
            quotaStatus: 'RATE_LIMITED',
            retryCount: 0,
            dedupStatus: 'FRESH_NETWORK'
          });
          return { isValid: false, reason: 'MARKET_DATA_PROVIDER_QUOTA_EXHAUSTED' };
        }

        const data = await response.json();
        if (data.status === 'error') {
          const safeMsg = redactSecretsInText(data.message || 'Symbol validation error');
          if (data.code === 429 || String(data.message).includes('limit')) {
            this.recordRequestFailure(429, safeMsg, response.headers);
            return { isValid: false, reason: 'MARKET_DATA_PROVIDER_QUOTA_EXHAUSTED' };
          }
          this.recordRequestFailure(response.status, safeMsg, response.headers);
          return { isValid: false, reason: safeMsg };
        }

        if (response.ok) {
          this.recordRequestSuccess(response.headers);
          if (data.data && data.data.length > 0) {
            const exactMatch = data.data.find((item: any) => toCanonicalSymbol(item.symbol) === canonical);
            const match = exactMatch || data.data[0];
            const result = { isValid: true, matchedSymbol: match.symbol, instrumentType: match.instrument_type };
            this.symbolCache.set(canonical, result);
            return result;
          }
          const notFoundResult = { isValid: false, reason: `Symbol ${display} not found on Twelve Data.` };
          this.symbolCache.set(canonical, notFoundResult);
          return notFoundResult;
        }

        this.recordRequestFailure(response.status, 'HTTP Error', response.headers);
        return { isValid: false, reason: `HTTP error ${response.status}` };
      } catch (err: any) {
        const safeErr = sanitizeErrorMessage(err, 'Symbol search network failure');
        this.recordRequestFailure(null, safeErr);
        return { isValid: false, reason: safeErr };
      }
    })();

    this.inFlightSymbolRequests.set(inFlightKey, promise);
    try {
      return await promise;
    } finally {
      this.inFlightSymbolRequests.delete(inFlightKey);
    }
  }

  /**
   * Fetches latest spot price with short-lived cache and deduplication.
   */
  public async fetchCurrentPrice(symbol: string, apiKeyOverride?: string): Promise<number | null> {
    const canonical = toCanonicalSymbol(symbol);
    const display = toDisplaySymbol(symbol);

    // Weekend Market Hours Check: If market is closed on weekends, avoid remote API requests
    const schedule = getMarketSchedule(canonical);
    if (!schedule.isOpen && schedule.closesOnWeekends) {
      const cached = this.priceCache.get(canonical);
      if (cached) {
        return cached.price;
      }
      return null;
    }

    // 1. Check price cache
    const cached = this.priceCache.get(canonical);
    if (cached && (Date.now() - cached.timestamp < MARKET_DATA_PROVIDER_LIMITS.priceTtlMs)) {
      this.healthState.cacheHits++;
      this.healthState.requestsSaved++;
      return cached.price;
    }

    // 2. Check in-flight price requests
    if (this.inFlightPriceRequests.has(canonical)) {
      this.healthState.deduplicatedRequests++;
      this.healthState.requestsSaved++;
      return this.inFlightPriceRequests.get(canonical)!;
    }

    // 3. Check quota budget
    const quotaCheck = this.checkQuotaBudget({ symbol: display });
    if (!quotaCheck.allowed) {
      console.warn(`[MARKET DATA QUOTA] fetchCurrentPrice(${display}) blocked by quota governor: ${quotaCheck.reason}`);
      return cached ? cached.price : null;
    }

    const key = apiKeyOverride || this.primaryApiKey || process.env.TWELVE_DATA_API_KEY_PRIMARY || process.env.TWELVE_DATA_API_KEY || '';
    if (!key) return null;

    const promise = (async (): Promise<number | null> => {
      const priceUrl = `https://api.twelvedata.com/price?symbol=${encodeURIComponent(display)}`;
      try {
        const response = await fetch(priceUrl, {
          headers: { Authorization: `apikey ${key}` },
          signal: AbortSignal.timeout(MARKET_DATA_PROVIDER_LIMITS.requestTimeoutMs),
        });
        if (response.status === 429) {
          this.recordRequestFailure(429, 'Rate limit', response.headers);
          return cached ? cached.price : null;
        }

        const data = await response.json();
        if (data.status === 'error') {
          this.recordRequestFailure(response.status, redactSecretsInText(data.message), response.headers);
          return cached ? cached.price : null;
        }

        if (response.ok && data.price) {
          this.recordRequestSuccess(response.headers);
          const parsed = parseFloat(String(data.price));
          if (!isNaN(parsed) && parsed > 0) {
            this.priceCache.set(canonical, { timestamp: Date.now(), price: parsed });
            return parsed;
          }
        }
        return cached ? cached.price : null;
      } catch (err: any) {
        this.recordRequestFailure(null, sanitizeErrorMessage(err));
        return cached ? cached.price : null;
      }
    })();

    this.inFlightPriceRequests.set(canonical, promise);
    try {
      return await promise;
    } finally {
      this.inFlightPriceRequests.delete(canonical);
    }
  }

  /**
   * Fetches live bid/ask quote from Twelve Data /quote with strict validation,
   * freshness verification, negative cooldown caching, and in-flight deduplication.
   * Never fabricates bid/ask values or infers spread from candle high/low ranges.
   */
  public async fetchLiveQuote(
    symbol: string,
    options?: { apiKeyOverride?: string; maxQuoteAgeMs?: number; nowMs?: number }
  ): Promise<LiveQuoteResult> {
    const canonical = toCanonicalSymbol(symbol);
    const display = toDisplaySymbol(symbol);
    const maxQuoteAgeMs =
      typeof options?.maxQuoteAgeMs === 'number' && Number.isFinite(options.maxQuoteAgeMs) && options.maxQuoteAgeMs > 0
        ? options.maxQuoteAgeMs
        : MARKET_DATA_PROVIDER_LIMITS.defaultMaxQuoteAgeMs;
    const now = typeof options?.nowMs === 'number' && Number.isFinite(options.nowMs) ? options.nowMs : Date.now();

    // Weekend Market Hours Check: avoid remote quote requests while exchange is closed
    const schedule = getMarketSchedule(canonical);
    if (!schedule.isOpen && schedule.closesOnWeekends) {
      return {
        available: false,
        symbol: canonical,
        bid: null,
        ask: null,
        quoteTimestampMs: null,
        source: 'Twelve Data /quote',
        errorType: 'MARKET_CLOSED',
        reason: `Market closed for weekend (${schedule.reasonWat || schedule.reason}).`
      };
    }

    // 1. Check quote cache (positive quotes must also pass maxQuoteAgeMs)
    const cached = this.quoteCache.get(canonical);
    if (cached && now < cached.expiresAt) {
      if (cached.result.available && cached.result.quoteTimestampMs !== null) {
        const ageMs = now - cached.result.quoteTimestampMs;
        if (ageMs <= maxQuoteAgeMs && ageMs >= -60_000) {
          this.healthState.cacheHits++;
          this.healthState.requestsSaved++;
          return { ...cached.result, fromCache: true };
        }
      } else if (!cached.result.available) {
        this.healthState.cacheHits++;
        this.healthState.requestsSaved++;
        return { ...cached.result, fromCache: true };
      }
    }

    // 2. Check in-flight deduplication
    if (this.inFlightQuoteRequests.has(canonical)) {
      this.healthState.deduplicatedRequests++;
      this.healthState.requestsSaved++;
      return this.inFlightQuoteRequests.get(canonical)!;
    }

    // 3. Check quota budget before remote request
    const quotaCheck = this.checkQuotaBudget({ symbol: display });
    if (!quotaCheck.allowed) {
      const blockedResult: LiveQuoteResult = {
        available: false,
        symbol: canonical,
        bid: null,
        ask: null,
        quoteTimestampMs: null,
        source: 'Twelve Data /quote',
        errorType: 'QUOTA_EXHAUSTED',
        reason: quotaCheck.reason || 'Market data quota temporarily unavailable'
      };
      this.quoteCache.set(canonical, {
        cachedAt: now,
        expiresAt: now + MARKET_DATA_PROVIDER_LIMITS.unavailableQuoteCooldownMs,
        result: blockedResult
      });
      return blockedResult;
    }

    const key = options?.apiKeyOverride || this.primaryApiKey || process.env.TWELVE_DATA_API_KEY_PRIMARY || process.env.TWELVE_DATA_API_KEY || '';
    if (!key) {
      const missingKeyResult: LiveQuoteResult = {
        available: false,
        symbol: canonical,
        bid: null,
        ask: null,
        quoteTimestampMs: null,
        source: 'Twelve Data /quote',
        errorType: 'INVALID_CREDENTIAL',
        reason: 'Market data API key is not configured.'
      };
      this.quoteCache.set(canonical, {
        cachedAt: now,
        expiresAt: now + MARKET_DATA_PROVIDER_LIMITS.unavailableQuoteCooldownMs,
        result: missingKeyResult
      });
      return missingKeyResult;
    }

    const promise = (async (): Promise<LiveQuoteResult> => {
      const quoteUrl = `https://api.twelvedata.com/quote?symbol=${encodeURIComponent(display)}`;
      const reqNow = typeof options?.nowMs === 'number' && Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
      try {
        const response = await fetch(quoteUrl, {
          headers: { Authorization: `apikey ${key}` },
          signal: AbortSignal.timeout(MARKET_DATA_PROVIDER_LIMITS.requestTimeoutMs),
        });

        this.inspectQuotaHeaders(response.headers);

        if (response.status === 429) {
          this.recordRequestFailure(429, 'Rate limit', response.headers);
          const rateRes: LiveQuoteResult = {
            available: false,
            symbol: canonical,
            bid: null,
            ask: null,
            quoteTimestampMs: null,
            source: 'Twelve Data /quote',
            errorType: 'RATE_LIMITED',
            reason: 'Market data quote rate limit reached.'
          };
          this.quoteCache.set(canonical, {
            cachedAt: reqNow,
            expiresAt: reqNow + MARKET_DATA_PROVIDER_LIMITS.unavailableQuoteCooldownMs,
            result: rateRes
          });
          return rateRes;
        }

        if (response.status === 401 || response.status === 403) {
          this.recordRequestFailure(response.status, 'Authentication Error', response.headers);
          const authRes: LiveQuoteResult = {
            available: false,
            symbol: canonical,
            bid: null,
            ask: null,
            quoteTimestampMs: null,
            source: 'Twelve Data /quote',
            errorType: 'INVALID_CREDENTIAL',
            reason: 'Market data provider authentication failed.'
          };
          this.quoteCache.set(canonical, {
            cachedAt: reqNow,
            expiresAt: reqNow + MARKET_DATA_PROVIDER_LIMITS.unavailableQuoteCooldownMs,
            result: authRes
          });
          return authRes;
        }

        const data = await response.json();

        if (data?.status === 'error') {
          const safeMsg = redactSecretsInText(data.message || 'Quote request failed');
          const isRateErr = data.code === 429 || safeMsg.toLowerCase().includes('limit') || safeMsg.toLowerCase().includes('credits');
          this.recordRequestFailure(isRateErr ? 429 : response.status, safeMsg, response.headers);
          const errRes: LiveQuoteResult = {
            available: false,
            symbol: canonical,
            bid: null,
            ask: null,
            quoteTimestampMs: null,
            source: 'Twelve Data /quote',
            errorType: isRateErr ? 'RATE_LIMITED' : 'UNAVAILABLE',
            reason: safeMsg
          };
          this.quoteCache.set(canonical, {
            cachedAt: reqNow,
            expiresAt: reqNow + MARKET_DATA_PROVIDER_LIMITS.unavailableQuoteCooldownMs,
            result: errRes
          });
          return errRes;
        }

        if (!response.ok) {
          this.recordRequestFailure(response.status, `HTTP ${response.status}`, response.headers);
          const httpErrRes: LiveQuoteResult = {
            available: false,
            symbol: canonical,
            bid: null,
            ask: null,
            quoteTimestampMs: null,
            source: 'Twelve Data /quote',
            errorType: 'UNAVAILABLE',
            reason: `Quote provider returned status ${response.status}.`
          };
          this.quoteCache.set(canonical, {
            cachedAt: reqNow,
            expiresAt: reqNow + MARKET_DATA_PROVIDER_LIMITS.unavailableQuoteCooldownMs,
            result: httpErrRes
          });
          return httpErrRes;
        }

        this.recordRequestSuccess(response.headers);
        const parsed = parseTwelveDataQuotePayload(data, canonical, {
          nowMs: reqNow,
          maxQuoteAgeMs
        });

        const ttlMs = parsed.available
          ? MARKET_DATA_PROVIDER_LIMITS.quoteTtlMs
          : MARKET_DATA_PROVIDER_LIMITS.unavailableQuoteCooldownMs;

        this.quoteCache.set(canonical, {
          cachedAt: reqNow,
          expiresAt: reqNow + ttlMs,
          result: parsed
        });

        return parsed;
      } catch (err: any) {
        const safeErr = sanitizeErrorMessage(err, 'Live quote request failed');
        const isTimeout = err?.name === 'TimeoutError' || err?.name === 'AbortError' || safeErr.toLowerCase().includes('timeout');
        this.recordRequestFailure(null, isTimeout ? 'TWELVE_DATA_QUOTE_TIMEOUT' : safeErr);
        const failRes: LiveQuoteResult = {
          available: false,
          symbol: canonical,
          bid: null,
          ask: null,
          quoteTimestampMs: null,
          source: 'Twelve Data /quote',
          errorType: isTimeout ? 'NETWORK_TIMEOUT' : 'UNAVAILABLE',
          reason: safeErr
        };
        this.quoteCache.set(canonical, {
          cachedAt: reqNow,
          expiresAt: reqNow + MARKET_DATA_PROVIDER_LIMITS.unavailableQuoteCooldownMs,
          result: failRes
        });
        return failRes;
      }
    })();

    this.inFlightQuoteRequests.set(canonical, promise);
    try {
      return await promise;
    } finally {
      this.inFlightQuoteRequests.delete(canonical);
    }
  }

  /**
   * Primary Authoritative Entry Point: Fetch Candles & Market Data with Deduplication,
   * Multi-Timeframe TTL Caching, Rate Governor, Hard Timeout, and Fail-Closed Safety.
   */
  public async getMarketData(req: MarketDataRequest, apiKeyOverride?: string): Promise<MarketDataResult> {
    const canonical = toCanonicalSymbol(req.symbol);
    const display = toDisplaySymbol(req.symbol);
    const interval = mapTimeframeToInterval(req.timeframe);
    const cacheTtlMs = MARKET_DATA_PROVIDER_LIMITS.timeframeTtlMs[req.timeframe] || 60000;
    const cacheKey = `twelve-data:${canonical}:${interval}:${req.requiredCount}`;
    const now = Date.now();

    // 1. Check Server-Side Multi-Timeframe Cache
    const cached = this.candleCache.get(cacheKey);
    if (cached && (now - cached.cachedAt < cacheTtlMs)) {
      const cacheAgeMs = now - cached.cachedAt;
      this.healthState.cacheHits++;
      this.healthState.requestsSaved++;

      console.log(`[TWELVE DATA CACHE HIT]\nSymbol: ${canonical}\nTimeframe: ${req.timeframe}\nAge: ${cacheAgeMs}ms`);

      this.logRequest({
        watcherId: req.watcherId,
        userId: req.userId,
        symbol: display,
        timeframe: req.timeframe,
        endpoint: '/time_series',
        purpose: req.purpose || 'Market Watcher Scan',
        creditsUsed: this.healthState.creditsUsed,
        creditsRemaining: this.healthState.creditsRemaining,
        httpStatus: 200,
        quotaStatus: 'HEALTHY',
        retryCount: 0,
        dedupStatus: 'CACHE_HIT'
      });

      return {
        ...cached.result,
        fromCache: true,
        cacheAgeMs,
        creditsUsed: this.healthState.creditsUsed,
        creditsRemaining: this.healthState.creditsRemaining
      };
    }

    // Weekend Market Hours Check: Exclude pairs whose market is closed on weekends (Forex, Metals, Indices)
    // Crypto pairs (BTC, ETH, SOL) trade 24/7/365 and are never closed.
    const schedule = getMarketSchedule(canonical);
    if (!schedule.isOpen && schedule.closesOnWeekends) {
      if (cached && cached.result && cached.result.candles && cached.result.candles.length >= 2) {
        this.healthState.cacheHits++;
        this.healthState.requestsSaved++;
        console.log(`[WEEKEND MARKET DATA] ${canonical} closed for weekend (${schedule.reason}). Serving Friday close candles from cache.`);
        return {
          ...cached.result,
          fromCache: true,
          cacheAgeMs: now - cached.cachedAt,
          reason: 'MARKET_CLOSED_WEEKEND_CACHED',
          creditsUsed: this.healthState.creditsUsed,
          creditsRemaining: this.healthState.creditsRemaining
        };
      }

      console.log(`[WEEKEND CANDLE DOWNLOAD EXCLUDED] ${canonical} skipped: Market closed for weekend (${schedule.reasonWat}). Reopens ${schedule.nextOpenWatFormatted || 'Sunday 10:00 PM WAT'} (${schedule.nextOpenTimeFormatted || 'Sunday 5:00 PM ET'}). Zero API credits burned.`);
      return {
        isValid: false,
        candles: [],
        reason: `MARKET_CLOSED_WEEKEND: ${schedule.reasonWat}. Reopens ${schedule.nextOpenWatFormatted || 'Sunday 10:00 PM WAT'}`,
        errorType: 'UNAVAILABLE'
      };
    }

    // 2. Check In-Flight Request Deduplication (Simultaneous identical requests share Promise)
    if (this.inFlightCandleRequests.has(cacheKey)) {
      this.healthState.deduplicatedRequests++;
      this.healthState.requestsSaved++;

      console.log(`[TWELVE DATA REQUEST DEDUP]\nSymbol: ${canonical}\nTimeframe: ${req.timeframe}`);

      this.logRequest({
        watcherId: req.watcherId,
        userId: req.userId,
        symbol: display,
        timeframe: req.timeframe,
        endpoint: '/time_series',
        purpose: req.purpose || 'Market Watcher Scan',
        creditsUsed: this.healthState.creditsUsed,
        creditsRemaining: this.healthState.creditsRemaining,
        httpStatus: 200,
        quotaStatus: 'HEALTHY',
        retryCount: 0,
        dedupStatus: 'IN_FLIGHT_DEDUP'
      });

      return this.inFlightCandleRequests.get(cacheKey)!;
    }

    // 3. Check Quota Budget & Provider Cooldown (Action: CACHE_ONLY on 429/quota exhaustion)
    const quotaCheck = this.checkQuotaBudget({
      watcherId: req.watcherId,
      userId: req.userId,
      symbol: display
    });

    if (!quotaCheck.allowed) {
      this.healthState.quotaBlockedRequests++;
      console.warn(`[TWELVE DATA RATE LIMIT]\nSymbol: ${canonical}\nTimeframe: ${req.timeframe}\nAction: CACHE_ONLY`);

      this.logRequest({
        watcherId: req.watcherId,
        userId: req.userId,
        symbol: display,
        timeframe: req.timeframe,
        endpoint: '/time_series',
        purpose: req.purpose || 'Market Watcher Scan',
        creditsUsed: this.healthState.creditsUsed,
        creditsRemaining: this.healthState.creditsRemaining,
        httpStatus: 429,
        quotaStatus: this.healthState.status,
        retryCount: 0,
        dedupStatus: 'BLOCKED_QUOTA'
      });

      return {
        isValid: false,
        candles: [],
        reason: 'TWELVE_DATA_RATE_LIMITED',
        errorType: 'QUOTA_EXHAUSTED',
        creditsUsed: this.healthState.creditsUsed,
        creditsRemaining: this.healthState.creditsRemaining
      };
    }

    const key = apiKeyOverride || this.primaryApiKey || process.env.TWELVE_DATA_API_KEY_PRIMARY || process.env.TWELVE_DATA_API_KEY || '';
    if (!key) {
      return {
        isValid: false,
        candles: [],
        reason: 'TWELVE_DATA_AUTH_ERROR',
        errorType: 'INVALID_CREDENTIAL'
      };
    }

    // 4. Execute Network Request with 5,000ms Timeout and Strict Error Classification
    const promise = (async (): Promise<MarketDataResult> => {
      const reqStart = Date.now();
      console.log(`[TWELVE DATA REQUEST]\nSymbol: ${canonical}\nTimeframe: ${req.timeframe}\nOutputSize: ${req.requiredCount}`);
      this.healthState.totalRequests++;

      const timeSeriesUrl = `https://api.twelvedata.com/time_series?symbol=${encodeURIComponent(display)}&interval=${interval}&outputsize=${req.requiredCount}&timezone=UTC`;

      let attempt = 0;
      const maxRetries = MARKET_DATA_PROVIDER_LIMITS.maxRetries;

      while (attempt < maxRetries) {
        attempt++;
        try {
          const response = await fetch(timeSeriesUrl, {
            headers: { Authorization: `apikey ${key}` },
            signal: AbortSignal.timeout(MARKET_DATA_PROVIDER_LIMITS.requestTimeoutMs),
          });

          // Inspect headers for quota monitoring without making auxiliary requests
          this.inspectQuotaHeaders(response.headers);
          if (this.healthState.creditsUsed !== null || this.healthState.creditsRemaining !== null) {
            console.log(`[TWELVE DATA USAGE]\nCredits Used: ${this.healthState.creditsUsed ?? 'N/A'}\nCredits Left: ${this.healthState.creditsRemaining ?? 'N/A'}`);
          }

          // Handle 429 immediately without retries
          if (response.status === 429) {
            this.recordRequestFailure(429, 'Rate limit', response.headers);
            console.warn(`[TWELVE DATA RATE LIMIT]\nSymbol: ${canonical}\nTimeframe: ${req.timeframe}\nAction: CACHE_ONLY`);

            return {
              isValid: false,
              candles: [],
              reason: 'TWELVE_DATA_RATE_LIMITED',
              errorType: 'QUOTA_EXHAUSTED',
              creditsUsed: this.healthState.creditsUsed,
              creditsRemaining: this.healthState.creditsRemaining
            };
          }

          if (response.status === 401 || response.status === 403) {
            this.recordRequestFailure(response.status, 'Authentication Error', response.headers);
            return {
              isValid: false,
              candles: [],
              reason: 'TWELVE_DATA_AUTH_ERROR',
              errorType: 'INVALID_CREDENTIAL',
              creditsUsed: this.healthState.creditsUsed,
              creditsRemaining: this.healthState.creditsRemaining
            };
          }

          const data = await response.json();

          // Check error status in body
          if (data.status === 'error') {
            const rawMsg = String(data.message || '');
            const lowerMsg = rawMsg.toLowerCase();

            if (data.code === 429 || lowerMsg.includes('limit') || lowerMsg.includes('credits') || lowerMsg.includes('quota')) {
              this.recordRequestFailure(429, redactSecretsInText(data.message), response.headers);
              console.warn(`[TWELVE DATA RATE LIMIT]\nSymbol: ${canonical}\nTimeframe: ${req.timeframe}\nAction: CACHE_ONLY`);

              return {
                isValid: false,
                candles: [],
                reason: 'TWELVE_DATA_RATE_LIMITED',
                errorType: 'QUOTA_EXHAUSTED',
                creditsUsed: this.healthState.creditsUsed,
                creditsRemaining: this.healthState.creditsRemaining
              };
            }

            if (data.code === 400 || lowerMsg.includes('not found') || lowerMsg.includes('invalid')) {
              this.recordRequestFailure(404, redactSecretsInText(data.message), response.headers);
              return {
                isValid: false,
                candles: [],
                reason: 'TWELVE_DATA_NOT_FOUND',
                creditsUsed: this.healthState.creditsUsed,
                creditsRemaining: this.healthState.creditsRemaining
              };
            }

            if (data.code === 401 || data.code === 403) {
              this.recordRequestFailure(data.code, redactSecretsInText(data.message), response.headers);
              return {
                isValid: false,
                candles: [],
                reason: 'TWELVE_DATA_AUTH_ERROR',
                errorType: 'INVALID_CREDENTIAL',
                creditsUsed: this.healthState.creditsUsed,
                creditsRemaining: this.healthState.creditsRemaining
              };
            }

            this.recordRequestFailure(response.status, redactSecretsInText(data.message), response.headers);
            return {
              isValid: false,
              candles: [],
              reason: 'TWELVE_DATA_UNKNOWN_ERROR',
              creditsUsed: this.healthState.creditsUsed,
              creditsRemaining: this.healthState.creditsRemaining
            };
          }

          if (response.ok && data.status === 'ok' && data.values && Array.isArray(data.values) && data.values.length > 0) {
            this.recordRequestSuccess(response.headers);

            // Strict Timestamp Normalization & OHLC Validation inside Gateway
            const candleData: Candle[] = [];
            for (let i = data.values.length - 1; i >= 0; i--) {
              const v = data.values[i];
              const o = parseFloat(v.open);
              const h = parseFloat(v.high);
              const l = parseFloat(v.low);
              const c = parseFloat(v.close);
              const vol = v.volume ? parseFloat(v.volume) : undefined;

              if (isNaN(o) || isNaN(h) || isNaN(l) || isNaN(c) || !isFinite(o) || !isFinite(h) || !isFinite(l) || !isFinite(c)) {
                return {
                  isValid: false,
                  candles: [],
                  reason: 'MARKET_DATA_INVALID',
                  errorType: 'TEMPORARY_ERROR'
                };
              }

              if (h < l || h < Math.max(o, c) || l > Math.min(o, c)) {
                return {
                  isValid: false,
                  candles: [],
                  reason: 'MARKET_DATA_INVALID',
                  errorType: 'TEMPORARY_ERROR'
                };
              }

              let dtStr = String(v.datetime || '');
              if (dtStr.includes(' ') && !dtStr.includes('T')) {
                dtStr = dtStr.replace(' ', 'T');
              }
              if (!dtStr.endsWith('Z') && !dtStr.includes('+')) {
                dtStr += 'Z';
              }

              candleData.push({
                timestamp: dtStr,
                open: o,
                high: h,
                low: l,
                close: c,
                volume: vol
              });
            }

            if (candleData.length < 5) {
              return {
                isValid: false,
                candles: [],
                reason: 'MARKET_DATA_INVALID',
                errorType: 'TEMPORARY_ERROR'
              };
            }

            // Freshness / Staleness Validation
            const latestCandle = candleData[candleData.length - 1];
            const latestCandleMs = new Date(latestCandle.timestamp).getTime();
            const candleAgeMs = Math.max(0, now - latestCandleMs);
            const isCrypto = canonical.endsWith('USDT') || canonical.endsWith('USDC') || canonical.endsWith('BUSD') ||
              canonical.includes('BTC') || canonical.includes('ETH') || canonical.includes('SOL') || canonical.includes('XRP') ||
              canonical.includes('LTC') || canonical.includes('ADA') || canonical.includes('DOGE') || canonical.includes('BNB') ||
              canonical.includes('AVAX') || canonical.includes('DOT') || canonical.includes('LINK') || canonical.includes('MATIC') ||
              canonical.includes('SUI') || canonical.includes('TON');
            const maxAgeMs = MARKET_DATA_PROVIDER_LIMITS.maxAcceptableAgeMs[req.timeframe] || (isCrypto ? 2 * 3600 * 1000 : 4 * 3600 * 1000);

            if (candleAgeMs > maxAgeMs) {
              console.warn(`[TWELVE DATA STALE]\nSymbol: ${canonical}\nTimeframe: ${req.timeframe}\nLatest Candle: ${latestCandle.timestamp}\nAge: ${candleAgeMs}ms\nAction: SKIP`);
              return {
                isValid: false,
                candles: [],
                reason: 'TWELVE_DATA_STALE',
                errorType: 'UNAVAILABLE'
              };
            }

            const currentPrice = latestCandle.close;
            const durationMs = Date.now() - reqStart;
            console.log(`[TWELVE DATA SUCCESS]\nSymbol: ${canonical}\nTimeframe: ${req.timeframe}\nDuration: ${durationMs}ms`);

            const finalRes: MarketDataResult = {
              isValid: true,
              candles: candleData,
              currentPrice,
              fromCache: false,
              creditsUsed: this.healthState.creditsUsed,
              creditsRemaining: this.healthState.creditsRemaining
            };

            // Store in server-side cache (stores only validated normalized data)
            this.candleCache.set(cacheKey, { timestamp: now, result: finalRes, cachedAt: now });
            if (currentPrice) {
              this.priceCache.set(canonical, { timestamp: now, price: currentPrice });
            }

            return finalRes;
          }

          this.recordRequestFailure(response.status, 'Unexpected provider payload', response.headers);
          return {
            isValid: false,
            candles: [],
            reason: 'TWELVE_DATA_INVALID_RESPONSE',
            errorType: 'TEMPORARY_ERROR'
          };
        } catch (err: any) {
          const durationMs = Date.now() - reqStart;
          if (err.name === 'TimeoutError' || err.name === 'AbortError' || err.message?.includes('timeout') || err.message?.includes('aborted')) {
            this.recordRequestFailure(null, 'TWELVE_DATA_TIMEOUT');
            console.warn(`[TWELVE DATA TIMEOUT]\nSymbol: ${canonical}\nTimeframe: ${req.timeframe}\nDuration: ${durationMs}ms`);
            return {
              isValid: false,
              candles: [],
              reason: 'TWELVE_DATA_TIMEOUT',
              errorType: 'NETWORK_TIMEOUT'
            };
          }

          if (attempt >= maxRetries) {
            this.recordRequestFailure(null, sanitizeErrorMessage(err));
            return {
              isValid: false,
              candles: [],
              reason: 'TWELVE_DATA_TEMPORARY_ERROR',
              errorType: 'NETWORK_TIMEOUT'
            };
          }
          await new Promise(resolve => setTimeout(resolve, MARKET_DATA_PROVIDER_LIMITS.baseDelayMs));
        }
      }

      return {
        isValid: false,
        candles: [],
        reason: 'TWELVE_DATA_TEMPORARY_ERROR',
        errorType: 'UNAVAILABLE'
      };
    })();

    this.inFlightCandleRequests.set(cacheKey, promise);
    try {
      return await promise;
    } finally {
      this.inFlightCandleRequests.delete(cacheKey);
    }
  }
}

const MAX_FUTURE_QUOTE_SKEW_MS = 1_000;

/**
 * Normalizes a provider timestamp value (Unix seconds, Unix milliseconds,
 * ISO 8601 with Z/offset, or UTC string "YYYY-MM-DD HH:mm:ss") to epoch milliseconds.
 * Date-only strings ("YYYY-MM-DD") are rejected because they carry no live intraday quote time.
 */
export function normalizeProviderTimestampMs(rawValue: unknown): number | null {
  if (rawValue === undefined || rawValue === null) return null;

  if (typeof rawValue === 'number') {
    if (!Number.isFinite(rawValue) || rawValue <= 0) return null;
    return rawValue < 1e12 ? Math.round(rawValue * 1000) : Math.round(rawValue);
  }

  const trimmed = String(rawValue).trim();
  if (!trimmed) return null;

  // Pure numeric string (Unix seconds or milliseconds)
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    if (!Number.isFinite(num) || num <= 0) return null;
    return num < 1e12 ? Math.round(num * 1000) : Math.round(num);
  }

  // Reject date-only strings (no time-of-day component cannot establish 30s live quote freshness)
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return null;
  }

  // Normalize "YYYY-MM-DD HH:mm:ss(.sss)?" -> ISO UTC unless explicit offset/Z already exists
  let isoCandidate = trimmed;
  if (/^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(isoCandidate)) {
    isoCandidate = isoCandidate.replace(/\s+/, 'T') + 'Z';
  } else if (/^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}/.test(isoCandidate)) {
    isoCandidate = isoCandidate.replace(/\s+/, 'T');
  } else if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(isoCandidate)) {
    isoCandidate = isoCandidate + 'Z';
  }

  const parsedMs = Date.parse(isoCandidate);
  if (!Number.isFinite(parsedMs) || parsedMs <= 0) return null;
  return parsedMs;
}

/**
 * Strictly validates a Twelve Data /quote JSON response for reliable live bid/ask prices.
 * Never falls back to OHLC candle high/low ranges or synthetic spot prices.
 * Never treats REST /quote candle/interval `timestamp` or `datetime` as a live quote-update timestamp.
 */
export function parseTwelveDataQuotePayload(
  data: any,
  canonicalSymbol: string,
  options?: { nowMs?: number; maxQuoteAgeMs?: number; maxFutureSkewMs?: number }
): LiveQuoteResult {
  const canonical = toCanonicalSymbol(canonicalSymbol);
  const nowMs = typeof options?.nowMs === 'number' && Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const maxQuoteAgeMs =
    typeof options?.maxQuoteAgeMs === 'number' && Number.isFinite(options.maxQuoteAgeMs) && options.maxQuoteAgeMs > 0
      ? options.maxQuoteAgeMs
      : MARKET_DATA_PROVIDER_LIMITS.defaultMaxQuoteAgeMs;
  const maxFutureSkewMs =
    typeof options?.maxFutureSkewMs === 'number' && Number.isFinite(options.maxFutureSkewMs) && options.maxFutureSkewMs >= 0
      ? options.maxFutureSkewMs
      : MAX_FUTURE_QUOTE_SKEW_MS;

  if (!data || typeof data !== 'object') {
    return {
      available: false,
      symbol: canonical,
      bid: null,
      ask: null,
      quoteTimestampMs: null,
      quoteTimestampSource: null,
      source: 'Twelve Data /quote',
      errorType: 'UNAVAILABLE',
      reason: 'Empty or non-object quote payload.'
    };
  }

  const hasRawBid = data.bid !== undefined && data.bid !== null && String(data.bid).trim() !== '';
  const hasRawAsk = data.ask !== undefined && data.ask !== null && String(data.ask).trim() !== '';

  if (!hasRawBid || !hasRawAsk) {
    return {
      available: false,
      symbol: canonical,
      bid: null,
      ask: null,
      quoteTimestampMs: null,
      quoteTimestampSource: null,
      source: 'Twelve Data /quote',
      errorType: 'BID_ASK_UNAVAILABLE',
      reason: 'Provider quote payload did not supply live bid/ask prices.'
    };
  }

  const bid = Number(data.bid);
  const ask = Number(data.ask);

  if (!Number.isFinite(bid) || !Number.isFinite(ask) || bid <= 0 || ask <= 0 || ask <= bid) {
    return {
      available: false,
      symbol: canonical,
      bid: Number.isFinite(bid) ? bid : null,
      ask: Number.isFinite(ask) ? ask : null,
      quoteTimestampMs: null,
      quoteTimestampSource: null,
      source: 'Twelve Data /quote',
      errorType: 'INVALID_QUOTE',
      reason: 'Live quote failed bid/ask integrity validation (bid > 0, ask > 0, ask > bid).'
    };
  }

  // Prefer verified quote-update timestamps (`last_update_at`, `last_quote_at`, `quote_timestamp`, `updated_at`).
  // On REST /quote summaries, `timestamp` / `datetime` represent the bar/interval start and MUST NOT be treated
  // as the live quote-update timestamp. Only WebSocket tick events (`event === 'price'`) define `timestamp` as tick time.
  const quoteUpdateFields: Array<[string, unknown]> = [
    ['last_update_at', data.last_update_at],
    ['last_quote_at', data.last_quote_at],
    ['quote_timestamp', data.quote_timestamp],
    ['updated_at', data.updated_at]
  ];

  const isWebSocketPriceTick =
    data.event === 'price' &&
    data.open === undefined &&
    data.high === undefined &&
    data.low === undefined &&
    data.close === undefined &&
    data.previous_close === undefined;

  if (isWebSocketPriceTick) {
    quoteUpdateFields.push(['timestamp', data.timestamp]);
  }

  let quoteTimestampMs: number | null = null;
  let quoteTimestampSource: string | null = null;
  let sawMalformedQuoteUpdateField: string | null = null;

  for (const [fieldName, rawVal] of quoteUpdateFields) {
    if (rawVal !== undefined && rawVal !== null && String(rawVal).trim() !== '') {
      const normalizedMs = normalizeProviderTimestampMs(rawVal);
      if (normalizedMs !== null) {
        quoteTimestampMs = normalizedMs;
        quoteTimestampSource = fieldName;
        break;
      }
      sawMalformedQuoteUpdateField = fieldName;
      break;
    }
  }

  if (sawMalformedQuoteUpdateField) {
    return {
      available: false,
      symbol: canonical,
      bid,
      ask,
      quoteTimestampMs: null,
      quoteTimestampSource: sawMalformedQuoteUpdateField,
      source: 'Twelve Data /quote',
      errorType: 'INVALID_QUOTE',
      reason: `Provider quote-update timestamp (${sawMalformedQuoteUpdateField}) has invalid format.`
    };
  }

  if (quoteTimestampMs === null || !Number.isFinite(quoteTimestampMs)) {
    const hasOnlyIntervalTs =
      data.timestamp !== undefined || data.datetime !== undefined;
    return {
      available: false,
      symbol: canonical,
      bid,
      ask,
      quoteTimestampMs: null,
      quoteTimestampSource: null,
      source: 'Twelve Data /quote',
      errorType: 'INVALID_QUOTE',
      reason: hasOnlyIntervalTs
        ? 'Provider quote omitted verified quote-update timestamp (candle/interval timestamp alone cannot establish live quote freshness).'
        : 'Live quote missing verified quote-update timestamp.'
    };
  }

  const ageMs = nowMs - quoteTimestampMs;
  if (ageMs < -maxFutureSkewMs) {
    return {
      available: false,
      symbol: canonical,
      bid,
      ask,
      quoteTimestampMs,
      quoteTimestampSource,
      source: 'Twelve Data /quote',
      errorType: 'INVALID_QUOTE',
      reason: `Live quote timestamp (${quoteTimestampSource}) is future-dated by ${Math.round((-ageMs) / 1000)}s.`
    };
  }

  if (ageMs > maxQuoteAgeMs) {
    return {
      available: false,
      symbol: canonical,
      bid,
      ask,
      quoteTimestampMs,
      quoteTimestampSource,
      source: 'Twelve Data /quote',
      errorType: 'STALE_QUOTE',
      reason: `Live quote timestamp (${quoteTimestampSource}) is stale (age: ${Math.round(ageMs / 1000)}s > ${Math.round(maxQuoteAgeMs / 1000)}s limit).`
    };
  }

  return {
    available: true,
    symbol: canonical,
    bid,
    ask,
    quoteTimestampMs,
    quoteTimestampSource,
    source: 'Twelve Data /quote',
    fromCache: false
  };
}

// Export Authoritative Singleton Instance
export const marketDataGateway = new MarketDataGateway();
