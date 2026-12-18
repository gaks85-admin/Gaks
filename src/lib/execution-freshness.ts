export interface FreshnessRequest {
  signalGeneratedAt: number;
  marketDataTimestamp: number;
  currentPrice: number;
  entryPrice: number;
  stopLoss: number;
  takeProfit: number;
  instrument: string;
  timeframe: string;
  isBuy: boolean;
  bypassFreshnessCheck?: boolean;
}

export interface FreshnessResult {
  isValid: boolean;
  rejectionReason?: 'STALE_MARKET_DATA' | 'STALE_SIGNAL' | 'ENTRY_PRICE_DRIFT' | 'SPREAD_TOO_WIDE' | 'ENTRY_ALREADY_INVALID';
  dataAgeMs: number;
  signalAgeMs: number;
  entryDistance: number;
}

export const FRESHNESS_CONFIG = {
  maxDataAgeMs: 60000, // 1 minute (Stage 6 Requirement)
  maxSignalAgeMs: 60000, // 1 minute (Stage 6 Requirement)
  maxEntryDriftPercent: 0.03, // 0.03% (Tightened for Stage 6)
  maxSpreadPercent: 0.02,
};

export function validateExecutionFreshness(req: FreshnessRequest, bid?: number, ask?: number): FreshnessResult {
  const now = Date.now();
  const dataAgeMs = Number.isFinite(req.marketDataTimestamp) ? Math.max(0, now - req.marketDataTimestamp) : Number.MAX_SAFE_INTEGER;
  const signalAgeMs = Number.isFinite(req.signalGeneratedAt) ? Math.max(0, now - req.signalGeneratedAt) : Number.MAX_SAFE_INTEGER;
  const entryDistance = Math.abs(req.currentPrice - req.entryPrice);

  if (req.bypassFreshnessCheck === true) {
    return { isValid: true, dataAgeMs: isNaN(dataAgeMs) ? 0 : dataAgeMs, signalAgeMs: isNaN(signalAgeMs) ? 0 : signalAgeMs, entryDistance };
  }

  if (!Number.isFinite(req.currentPrice) || req.currentPrice <= 0 || !Number.isFinite(req.entryPrice) || req.entryPrice <= 0) {
    return { isValid: false, rejectionReason: 'ENTRY_ALREADY_INVALID', dataAgeMs: 0, signalAgeMs: 0, entryDistance: 0 };
  }

  if (dataAgeMs > FRESHNESS_CONFIG.maxDataAgeMs) {
    return { isValid: false, rejectionReason: 'STALE_MARKET_DATA', dataAgeMs, signalAgeMs, entryDistance };
  }

  if (signalAgeMs > FRESHNESS_CONFIG.maxSignalAgeMs) {
    return { isValid: false, rejectionReason: 'STALE_SIGNAL', dataAgeMs, signalAgeMs, entryDistance };
  }

  // Stop-loss already breached or price moved past invalidation
  if ((req.isBuy && req.currentPrice <= req.stopLoss) || (!req.isBuy && req.currentPrice >= req.stopLoss)) {
    return { isValid: false, rejectionReason: 'ENTRY_ALREADY_INVALID', dataAgeMs, signalAgeMs, entryDistance };
  }

  // Price drifted too far from planned entry
  const driftPercent = (entryDistance / req.entryPrice) * 100;
  if (driftPercent > FRESHNESS_CONFIG.maxEntryDriftPercent) {
    return { isValid: false, rejectionReason: 'ENTRY_PRICE_DRIFT', dataAgeMs, signalAgeMs, entryDistance };
  }

  // Live bid/ask spread validation when quotes are supplied
  if (typeof bid === 'number' && typeof ask === 'number' && bid > 0 && ask > bid) {
    const mid = (bid + ask) / 2;
    const spreadPercent = ((ask - bid) / mid) * 100;
    if (spreadPercent > FRESHNESS_CONFIG.maxSpreadPercent) {
      return { isValid: false, rejectionReason: 'SPREAD_TOO_WIDE', dataAgeMs, signalAgeMs, entryDistance };
    }
  }

  return { isValid: true, dataAgeMs, signalAgeMs, entryDistance };
}
