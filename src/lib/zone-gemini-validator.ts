import crypto from 'crypto';
import { GoogleGenAI } from '@google/genai';
import type { MarkedZone, ZoneStatus } from './zone-engine.js';

export type GeminiZoneQualityAssessment =
  | 'STRONG'
  | 'MODERATE'
  | 'WEAK'
  | 'INVALID'
  | 'UNAVAILABLE';

export interface GeminiZoneValidationOptions {
  /** Must be explicitly true (or ENABLE_GEMINI_ZONE_VALIDATION='true' with mode !== 'RULE_ONLY'). */
  enabled?: boolean;
  /** Execution mode of the watcher; RULE_ONLY always skips Gemini. */
  executionMode?: 'RULE_ONLY' | 'HYBRID' | 'AI_ONLY' | string;
  /** Timeout in milliseconds (default 6000ms). */
  timeoutMs?: number;
  /** Max Gemini calls per rolling 60s window (default 10). */
  maxCallsPerMinute?: number;
  /** Max Gemini calls per UTC day (default 200). */
  maxCallsPerDay?: number;
  /** Optional explicit API key (defaults to process.env.GEMINI_API_KEY). */
  apiKey?: string;
  /** Optional model override (defaults to gemini-helium). */
  model?: string;
  /** Optional structural context summary from confirmed closed OHLC candles only. */
  structuralEvidence?: {
    trend?: string;
    bosCount?: number;
    chochCount?: number;
    wickSweepCount?: number;
    recentCandlesSummary?: string;
  };
  /** Optional injectable caller for deterministic testing without live API requests. */
  caller?: (prompt: string, signal: AbortSignal) => Promise<string | Record<string, unknown>>;
  /** Optional clock override for deterministic cache/quota tests. */
  nowMs?: number;
  /** Optional flag to bypass cache (defaults to false). */
  bypassCache?: boolean;
}

export interface GeminiZoneValidationResult {
  attempted: boolean;
  usedCache: boolean;
  skippedReason?: string;
  valid: boolean;
  qualityAssessment: GeminiZoneQualityAssessment;
  /** Clamped strictly to [-10, +5] and never allowed to bypass the 75% trade-quality threshold. */
  confidenceDelta: number;
  reasoning: string;
  redFlags: string[];
  zoneKey: string;
  evidenceHash: string;
  validatedAt: string;
  error?: string;
}

const TERMINAL_STATUSES = new Set<ZoneStatus>([
  'FULLY_MITIGATED',
  'MITIGATED',
  'INVALIDATED',
  'EXPIRED',
  'EXPIRED_WITHOUT_ENTRY',
  'ARCHIVED'
]);

const DEFAULT_MODEL = 'gemini-helium';
const DEFAULT_TIMEOUT_MS = 6000;
const DEFAULT_RPM_LIMIT = 10;
const DEFAULT_DAILY_LIMIT = 200;
const MAX_CACHE_ENTRIES = 500;
const CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours

interface CachedValidationEntry {
  result: GeminiZoneValidationResult;
  storedAtMs: number;
}

const validationCache: Map<string, CachedValidationEntry> =
  (globalThis as any).__gaksZoneGeminiCache || new Map();
(globalThis as any).__gaksZoneGeminiCache = validationCache;

const quotaState: {
  minuteTimestamps: number[];
  dayKey: string;
  dayCount: number;
} = (globalThis as any).__gaksZoneGeminiQuota || {
  minuteTimestamps: [],
  dayKey: '',
  dayCount: 0
};
(globalThis as any).__gaksZoneGeminiQuota = quotaState;

export function resetGeminiZoneValidationState(): void {
  validationCache.clear();
  quotaState.minuteTimestamps = [];
  quotaState.dayKey = '';
  quotaState.dayCount = 0;
}

function getUtcDayKey(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function isZoneTerminal(zone: MarkedZone): boolean {
  return Boolean(
    zone.isTerminal ||
      zone.isInvalidated ||
      zone.isMitigated ||
      TERMINAL_STATUSES.has(zone.status) ||
      zone.mitigationStatus === 'FULLY_MITIGATED' ||
      zone.mitigationStatus === 'INVALIDATED'
  );
}

/**
 * Computes a deterministic SHA-256 hash of a zone's immutable OHLC evidence so repeated
 * scans of the same unchanged zone reuse cached validation results without duplicate API calls.
 */
export function computeZoneEvidenceHash(
  zone: MarkedZone,
  structuralEvidence?: GeminiZoneValidationOptions['structuralEvidence']
): string {
  const payload = {
    zoneKey: zone.zoneKey || zone.id,
    symbol: zone.symbol || '',
    timeframe: zone.timeframe || '',
    type: zone.type,
    direction: zone.direction,
    high: Number(zone.high),
    low: Number(zone.low),
    invalidationLevel: Number(zone.invalidationLevel),
    originCandleTime: zone.originCandleTime || zone.createdCandleTime || zone.createdAt || '',
    displacementCandleTime: zone.displacementCandleTime || '',
    mitigationStatus: zone.mitigationStatus || 'FRESH',
    mitigationPct: Number(zone.mitigationPct ?? 0),
    tapCount: Number(zone.tapCount ?? 0),
    causedBos: Boolean(zone.causedBos),
    causedChoch: Boolean(zone.causedChoch),
    displacementQuality: zone.displacementQuality || null,
    evidence: Array.isArray(zone.evidence) ? zone.evidence : [],
    structuralEvidence: structuralEvidence || null
  };
  return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 24);
}

function checkAndReserveQuota(
  nowMs: number,
  maxCallsPerMinute: number,
  maxCallsPerDay: number
): { allowed: boolean; reason?: string } {
  const oneMinuteAgo = nowMs - 60_000;
  quotaState.minuteTimestamps = quotaState.minuteTimestamps.filter(ts => ts > oneMinuteAgo);
  const today = getUtcDayKey(nowMs);
  if (quotaState.dayKey !== today) {
    quotaState.dayKey = today;
    quotaState.dayCount = 0;
  }
  if (quotaState.minuteTimestamps.length >= maxCallsPerMinute) {
    return { allowed: false, reason: `RPM quota reached (${maxCallsPerMinute}/min)` };
  }
  if (quotaState.dayCount >= maxCallsPerDay) {
    return { allowed: false, reason: `Daily quota reached (${maxCallsPerDay}/day)` };
  }
  quotaState.minuteTimestamps.push(nowMs);
  quotaState.dayCount++;
  return { allowed: true };
}

function pruneCache(nowMs: number): void {
  for (const [k, entry] of validationCache.entries()) {
    if (nowMs - entry.storedAtMs > CACHE_TTL_MS) {
      validationCache.delete(k);
    }
  }
  while (validationCache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = validationCache.keys().next().value;
    if (!oldestKey) break;
    validationCache.delete(oldestKey);
  }
}

const VALIDATION_RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    valid: { type: 'boolean' },
    qualityAssessment: {
      type: 'string',
      enum: ['STRONG', 'MODERATE', 'WEAK', 'INVALID']
    },
    confidenceDelta: { type: 'number' },
    reasoning: { type: 'string' },
    redFlags: {
      type: 'array',
      items: { type: 'string' }
    }
  },
  required: ['valid', 'qualityAssessment', 'confidenceDelta', 'reasoning', 'redFlags']
};

function sanitizeGeminiResponse(
  raw: unknown,
  zoneKey: string,
  evidenceHash: string,
  nowIso: string
): GeminiZoneValidationResult {
  let parsed: Record<string, any> | null = null;
  if (typeof raw === 'string') {
    const cleaned = raw.trim().replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
    parsed = JSON.parse(cleaned);
  } else if (raw && typeof raw === 'object') {
    parsed = raw as Record<string, any>;
  }

  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Invalid JSON validation response from Gemini.');
  }

  const allowedAssessments: GeminiZoneQualityAssessment[] = ['STRONG', 'MODERATE', 'WEAK', 'INVALID'];
  const rawAssessment = String(parsed.qualityAssessment || 'MODERATE').toUpperCase() as GeminiZoneQualityAssessment;
  const qualityAssessment: GeminiZoneQualityAssessment = allowedAssessments.includes(rawAssessment)
    ? rawAssessment
    : 'MODERATE';

  const rawDelta = Number(parsed.confidenceDelta);
  const clampedDelta = Number.isFinite(rawDelta) ? Math.max(-10, Math.min(5, Math.round(rawDelta))) : 0;

  const valid = typeof parsed.valid === 'boolean' ? parsed.valid : qualityAssessment !== 'INVALID';
  const reasoning = typeof parsed.reasoning === 'string'
    ? parsed.reasoning.trim().slice(0, 600)
    : 'Structured validation completed.';
  const redFlags = Array.isArray(parsed.redFlags)
    ? parsed.redFlags.filter((f: unknown) => typeof f === 'string').map((f: string) => f.trim().slice(0, 160)).slice(0, 6)
    : [];

  return {
    attempted: true,
    usedCache: false,
    valid,
    qualityAssessment,
    confidenceDelta: clampedDelta,
    reasoning,
    redFlags,
    zoneKey,
    evidenceHash,
    validatedAt: nowIso
  };
}

function buildValidationPrompt(
  zone: MarkedZone,
  structuralEvidence?: GeminiZoneValidationOptions['structuralEvidence']
): string {
  const immutableSnapshot = {
    symbol: zone.symbol || 'UNKNOWN',
    timeframe: zone.timeframe || 'M5',
    type: zone.type,
    direction: zone.direction,
    high: zone.high,
    low: zone.low,
    invalidationLevel: zone.invalidationLevel,
    originCandleTime: zone.originCandleTime || zone.createdCandleTime || zone.createdAt,
    displacementCandleTime: zone.displacementCandleTime || null,
    originType: zone.originType || null,
    zoneSubType: zone.zoneSubType || null,
    causedBos: Boolean(zone.causedBos),
    causedChoch: Boolean(zone.causedChoch),
    createdFvg: Boolean(zone.createdFvg),
    mitigationStatus: zone.mitigationStatus || 'FRESH',
    mitigationPct: zone.mitigationPct ?? 0,
    tapCount: zone.tapCount ?? 0,
    displacementQuality: zone.displacementQuality || null,
    deterministicEvidence: zone.evidence || [],
    structuralEvidence: structuralEvidence || null
  };

  return [
    'You are a strict, read-only institutional price-action reviewer.',
    'Review this ALREADY deterministically discovered supply/demand zone using ONLY the provided OHLC evidence.',
    'STRICT RULES:',
    '- Do NOT invent new zones, candles, or breaks.',
    '- Do NOT propose or return modified high, low, or invalidationLevel values.',
    '- Do NOT override lifecycle/mitigation/terminal states.',
    '- Evaluate only whether the provided deterministic evidence supports a clean, high-probability zone.',
    '- Respond strictly in JSON matching the requested schema.',
    '',
    'ZONE EVIDENCE SNAPSHOT:',
    JSON.stringify(immutableSnapshot, null, 2)
  ].join('\n');
}

function buildSkippedResult(
  zoneKey: string,
  evidenceHash: string,
  skippedReason: string,
  nowIso: string,
  extra?: Partial<GeminiZoneValidationResult>
): GeminiZoneValidationResult {
  return {
    attempted: false,
    usedCache: false,
    skippedReason,
    valid: true,
    qualityAssessment: 'UNAVAILABLE',
    confidenceDelta: 0,
    reasoning: skippedReason,
    redFlags: [],
    zoneKey,
    evidenceHash,
    validatedAt: nowIso,
    ...extra
  };
}

/**
 * Optional, read-only, non-destructive Gemini zone validator.
 * Runs ONLY after deterministic OHLC discovery finds a non-terminal zone.
 * Enforces deterministic caching, RPM/daily quotas, strict timeouts, and safe fallback.
 */
export async function validateZoneWithGemini(
  zone: MarkedZone | null | undefined,
  options: GeminiZoneValidationOptions = {}
): Promise<GeminiZoneValidationResult> {
  const nowMs = options.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();

  // Never invent a zone when deterministic discovery returned null
  if (!zone) {
    return buildSkippedResult('', '', 'No deterministically discovered zone supplied; Gemini cannot invent zones.', nowIso);
  }

  const zoneKey = zone.zoneKey || zone.id || 'UNKNOWN_ZONE';
  const evidenceHash = computeZoneEvidenceHash(zone, options.structuralEvidence);

  // Rule-only mode or disabled opt-in skips Gemini unconditionally
  if (options.executionMode === 'RULE_ONLY') {
    return buildSkippedResult(zoneKey, evidenceHash, 'Skipped: watcher executionMode is RULE_ONLY.', nowIso);
  }
  const envEnabled = typeof process !== 'undefined' && process.env?.ENABLE_GEMINI_ZONE_VALIDATION === 'true';
  const enabled = options.enabled !== undefined ? options.enabled : envEnabled;
  if (!enabled) {
    return buildSkippedResult(zoneKey, evidenceHash, 'Skipped: optional Gemini zone validation is disabled.', nowIso);
  }

  // Never touch, revalidate, or resurrect terminal/mitigated/invalidated zones
  if (isZoneTerminal(zone)) {
    return buildSkippedResult(
      zoneKey,
      evidenceHash,
      `Skipped: zone is terminal/mitigated (${zone.mitigationStatus || zone.status}); Gemini cannot override terminal state.`,
      nowIso
    );
  }

  const cacheKey = `${zoneKey}|${evidenceHash}`;
  pruneCache(nowMs);
  if (!options.bypassCache) {
    const cached = validationCache.get(cacheKey);
    if (cached && nowMs - cached.storedAtMs <= CACHE_TTL_MS) {
      return {
        ...cached.result,
        usedCache: true,
        attempted: false
      };
    }
  }

  const apiKey = options.apiKey ?? (typeof process !== 'undefined' ? process.env?.GEMINI_API_KEY : undefined);
  if (!options.caller && !apiKey) {
    return buildSkippedResult(zoneKey, evidenceHash, 'Skipped: GEMINI_API_KEY unavailable; deterministic result preserved.', nowIso);
  }

  const maxRpm = options.maxCallsPerMinute ?? DEFAULT_RPM_LIMIT;
  const maxDaily = options.maxCallsPerDay ?? DEFAULT_DAILY_LIMIT;
  const quota = checkAndReserveQuota(nowMs, maxRpm, maxDaily);
  if (!quota.allowed) {
    return buildSkippedResult(
      zoneKey,
      evidenceHash,
      `Skipped: ${quota.reason}; deterministic result preserved.`,
      nowIso
    );
  }

  const timeoutMs = Math.max(250, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const prompt = buildValidationPrompt(zone, options.structuralEvidence);
  const controller = new AbortController();
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;

  try {
    const invocation = options.caller
      ? options.caller(prompt, controller.signal)
      : (async () => {
          const ai = new GoogleGenAI({
            apiKey: apiKey!,
            httpOptions: {
              headers: {
                'User-Agent': 'aistudio-build'
              }
            }
          });
          const interaction = await ai.interactions.create({
            model: options.model || DEFAULT_MODEL,
            input: prompt,
            store: false,
            response_format: {
              type: 'text',
              mime_type: 'application/json',
              schema: VALIDATION_RESPONSE_SCHEMA
            }
          });
          return interaction.output_text || '';
        })();

    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutHandle = setTimeout(() => {
        controller.abort();
        reject(new Error(`Gemini zone validation timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    });

    const rawResponse = await Promise.race([invocation, timeoutPromise]);
    const result = sanitizeGeminiResponse(rawResponse, zoneKey, evidenceHash, nowIso);
    validationCache.set(cacheKey, { result, storedAtMs: nowMs });
    return result;
  } catch (err: any) {
    const message = err?.message || String(err);
    return {
      attempted: true,
      usedCache: false,
      valid: true,
      qualityAssessment: 'UNAVAILABLE',
      confidenceDelta: 0,
      reasoning: `Gemini validation unavailable (${message}); deterministic zone preserved.`,
      redFlags: [],
      zoneKey,
      evidenceHash,
      validatedAt: nowIso,
      error: message
    };
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle);
  }
}

/**
 * Applies Gemini validation metadata onto a zone WITHOUT modifying any immutable structural,
 * boundary, lifecycle, mitigation, or terminal field, and WITHOUT bypassing the 75% trade-quality gate.
 */
export function applyGeminiValidationNonDestructively(
  zone: MarkedZone,
  validation: GeminiZoneValidationResult
): MarkedZone {
  const locked: MarkedZone = {
    ...zone,
    // Strictly lock all deterministic identity, boundary, and lifecycle fields
    id: zone.id,
    zoneKey: zone.zoneKey,
    symbol: zone.symbol,
    type: zone.type,
    direction: zone.direction,
    high: zone.high,
    low: zone.low,
    invalidationLevel: zone.invalidationLevel,
    originCandleTime: zone.originCandleTime,
    createdCandleTime: zone.createdCandleTime,
    displacementCandleTime: zone.displacementCandleTime,
    status: zone.status,
    mitigationStatus: zone.mitigationStatus,
    mitigationPct: zone.mitigationPct,
    maxWickPenetrationPct: zone.maxWickPenetrationPct,
    maxBodyPenetrationPct: zone.maxBodyPenetrationPct,
    isMitigated: zone.isMitigated,
    isInvalidated: zone.isInvalidated,
    isTerminal: zone.isTerminal,
    terminalAt: zone.terminalAt,
    terminalReason: zone.terminalReason,
    expiredAt: zone.expiredAt,
    invalidatedAt: zone.invalidatedAt,
    // Never allow Gemini to flip tradeQualified to true or bypass the 75% threshold
    tradeQualified: zone.tradeQualified,
    tradeQualityScore: zone.tradeQualityScore,
    tradeBlockReason: zone.tradeBlockReason,
    geminiValidation: {
      valid: validation.valid,
      qualityAssessment: validation.qualityAssessment,
      confidenceDelta: Math.max(-10, Math.min(5, validation.confidenceDelta)),
      reasoning: validation.reasoning,
      redFlags: validation.redFlags,
      evidenceHash: validation.evidenceHash,
      usedCache: validation.usedCache,
      validatedAt: validation.validatedAt
    }
  };

  if (validation.qualityAssessment !== 'UNAVAILABLE') {
    const existingEvidence = Array.isArray(zone.evidence) ? zone.evidence : [];
    const tag = `Gemini Review: ${validation.qualityAssessment}${validation.usedCache ? ' (cached)' : ''}`;
    locked.evidence = existingEvidence.includes(tag) ? existingEvidence : [...existingEvidence, tag];
  }

  return locked;
}
