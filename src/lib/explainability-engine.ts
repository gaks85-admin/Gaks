// src/lib/explainability-engine.ts
import { DecisionResult } from './decision-engine.js';

export interface EvaluationRecord {
  id?: string;
  user_id: string;
  watcher_id: string;
  pair: string;
  timeframe: string;
  strategy_mode: string;
  decision_score: number;
  matched_weight: number;
  possible_weight: number;
  recommendation: 'PASS' | 'LIKELY_PASS' | 'AMBIGUOUS' | 'FAIL';
  mandatory_rules_passed: boolean;
  matched_rules: string[];
  failed_rules: string[];
  failed_mandatory_rules?: string[];
  failed_optional_rules?: string[];
  gemini_used: boolean;
  gemini_result?: string | null;
  trade_sent: boolean;
  trade_reason?: string | null;
  scan_duration_ms: number;
  gemini_duration_ms?: number | null;
  execution_source?: string;
  created_at?: string | number;
  decision_snapshot?: any;
  historical_probability?: number;
  sample_size?: number;
  confidence_level?: string;
}

/**
 * Normalizes a numeric millisecond value for PostgreSQL BIGINT storage without
 * 32-bit integer truncation and without multiplying already-ms values by 1000.
 */
export function normalizeBigIntMs(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined || value === '') return null;
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return null;
  const rounded = Math.round(num);
  if (!Number.isSafeInteger(rounded)) return null;
  return Math.max(0, rounded);
}

/**
 * Normalizes TIMESTAMPTZ values (ISO strings or numeric millisecond Unix timestamps)
 * without truncating or re-multiplying millisecond timestamps by 1000.
 */
export function normalizeEvaluationCreatedAt(value?: string | number | Date | null): string {
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.toISOString() : new Date().toISOString();
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return new Date().toISOString();
    const dt = new Date(Math.round(value));
    return Number.isFinite(dt.getTime()) ? dt.toISOString() : new Date().toISOString();
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d{11,}$/.test(trimmed)) {
      const ms = Number(trimmed);
      if (Number.isSafeInteger(ms)) {
        const dt = new Date(ms);
        if (Number.isFinite(dt.getTime())) return dt.toISOString();
      }
    }
    if (trimmed.length > 0) {
      const parsed = new Date(trimmed);
      if (Number.isFinite(parsed.getTime())) return parsed.toISOString();
    }
  }
  return new Date().toISOString();
}

/**
 * Saves one watcher evaluation record.
 * Handles both Postgres database inserts and localStorage fallbacks for client-side/mock runs.
 */
export async function recordEvaluation(
  supabase: any,
  record: EvaluationRecord
): Promise<boolean> {
  let storedSuccessfully = false;

  const normalizedScanDuration = normalizeBigIntMs(record.scan_duration_ms) ?? 0;
  const normalizedGeminiDuration =
    record.gemini_duration_ms === null || record.gemini_duration_ms === undefined
      ? null
      : (normalizeBigIntMs(record.gemini_duration_ms) || null);

  const payload = {
    user_id: record.user_id,
    watcher_id: record.watcher_id,
    pair: record.pair,
    timeframe: record.timeframe,
    strategy_mode: record.strategy_mode,
    decision_score: record.decision_score,
    matched_weight: record.matched_weight,
    possible_weight: record.possible_weight,
    recommendation: record.recommendation,
    mandatory_rules_passed: record.mandatory_rules_passed,
    matched_rules: record.matched_rules,
    failed_rules: record.failed_rules,
    gemini_used: record.gemini_used,
    gemini_result: record.gemini_result || null,
    trade_sent: record.trade_sent,
    trade_reason: record.trade_reason || null,
    scan_duration_ms: normalizedScanDuration,
    gemini_duration_ms: normalizedGeminiDuration,
    created_at: normalizeEvaluationCreatedAt(record.created_at),
    decision_snapshot: record.decision_snapshot || {}
  };

  // 1. Attempt database persistence if real Supabase client is available
  if (supabase && typeof supabase.from === 'function') {
    try {
      const { data, error } = await supabase
        .from('watcher_evaluations')
        .insert(payload)
        .select();

      if (!error) {
        storedSuccessfully = true;
      } else {
        console.warn(`[Explainability Engine] Database insert failed:`, error.message);
        // If table doesn't exist or permissions fail, we fallback to localStorage on client
      }
    } catch (dbErr) {
      console.warn(`[Explainability Engine] Exception during database write:`, dbErr);
    }
  }

  // 2. Client-side fallback to Local Storage if database write wasn't confirmed
  if (!storedSuccessfully && typeof window !== 'undefined' && typeof window.localStorage !== 'undefined') {
    try {
      const storageKey = 'gaks_watcher_evaluations';
      const existingStr = localStorage.getItem(storageKey) || '[]';
      const existing: EvaluationRecord[] = JSON.parse(existingStr);
      
      const mockRecord: EvaluationRecord = {
        id: crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).substring(2) + '-' + Date.now(),
        ...payload
      };

      existing.push(mockRecord);
      localStorage.setItem(storageKey, JSON.stringify(existing));
      storedSuccessfully = true;
    } catch (storageErr) {
      console.error(`[Explainability Engine] LocalStorage write failed:`, storageErr);
    }
  }

  // 3. Output standardized production log matching compact specs
  const shortWatcher = record.watcher_id ? (record.watcher_id.length > 8 ? record.watcher_id.slice(0, 8) + '...' : record.watcher_id) : 'unknown';
  console.log(`[EXPLAIN] saved | watcher=${shortWatcher} | decision=${record.recommendation || (record.trade_sent ? 'TRADE' : 'NO_TRADE')}`);

  return storedSuccessfully;
}
