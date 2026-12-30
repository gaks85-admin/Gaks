import {
  MarkedZone,
  ZoneStatus,
  MitigationStatus,
  normalizeCandleTimestamp,
  buildDeterministicZoneKey
} from './zone-engine.js';

export type MarketZoneState =
  | 'FRESH'
  | 'WAITING_FOR_TAP'
  | 'TOUCHED_MINIMAL'
  | 'ZONE_TAPPED'
  | 'AWAITING_REJECTION'
  | 'PARTIALLY_MITIGATED'
  | 'CONFIRMED'
  | 'FULLY_MITIGATED'
  | 'INVALIDATED'
  | 'EXPIRED';

export const ALLOWED_MARKET_ZONE_STATES: ReadonlySet<MarketZoneState> = new Set<MarketZoneState>([
  'FRESH',
  'WAITING_FOR_TAP',
  'TOUCHED_MINIMAL',
  'ZONE_TAPPED',
  'AWAITING_REJECTION',
  'PARTIALLY_MITIGATED',
  'CONFIRMED',
  'FULLY_MITIGATED',
  'INVALIDATED',
  'EXPIRED'
]);

export const TERMINAL_MARKET_ZONE_STATES: ReadonlySet<MarketZoneState> = new Set<MarketZoneState>([
  'FULLY_MITIGATED',
  'INVALIDATED',
  'EXPIRED'
]);

const STATE_RANK: Record<MarketZoneState, number> = {
  FRESH: 0,
  WAITING_FOR_TAP: 1,
  TOUCHED_MINIMAL: 2,
  ZONE_TAPPED: 3,
  AWAITING_REJECTION: 4,
  PARTIALLY_MITIGATED: 5,
  CONFIRMED: 6,
  FULLY_MITIGATED: 100,
  INVALIDATED: 101,
  EXPIRED: 102
};

export interface MarketZoneRow {
  id?: string;
  watcher_id: string;
  user_id: string;
  zone_key: string;
  symbol: string;
  timeframe: string;
  zone_type: string;
  zone_category: string;
  zone_sub_type?: string | null;
  zone_boundary_mode?: string | null;
  direction: 'BUY' | 'SELL';
  zone_high: number;
  zone_low: number;
  invalidation_level: number | null;
  origin_candle_time: string | null;
  displacement_candle_time: string | null;
  state: MarketZoneState;
  first_tap_time: string | null;
  last_tap_time: string | null;
  tap_count: number;
  max_wick_penetration_pct: number;
  max_body_penetration_pct: number;
  mitigation_pct: number;
  filled_percentage: number | null;
  closed_beyond_midpoint: boolean;
  closed_beyond_invalidation: boolean;
  htf_aligned: boolean;
  htf_trend: string | null;
  strategy_eligible: boolean;
  strength: number | null;
  trade_qualified: boolean;
  trade_quality_score: number | null;
  trade_block_reason: string | null;
  reasoning: string | null;
  evidence: string[];
  is_terminal: boolean;
  terminal_at: string | null;
  terminal_reason: string | null;
  last_seen_at?: string;
  lifecycle_version?: number;
  created_at?: string;
  updated_at?: string;
}

export interface MarketZoneEventRow {
  id?: string;
  zone_id: string;
  watcher_id: string;
  user_id: string;
  previous_state: string | null;
  new_state: string;
  candle_time: string | null;
  price_at_transition: number | null;
  mitigation_pct: number | null;
  reason: string;
  event_key: string;
  created_at?: string;
}

export interface MarketZonePersistContext {
  watcherId: string;
  userId: string;
  symbol?: string;
  timeframe?: string;
  htfTrend?: string;
  candleTime?: string | null;
  priceAtTransition?: number | null;
  reason?: string | null;
}

export interface ValidatedZoneEventPayload extends MarketZoneEventRow {
  from_state: string | null;
  to_state: MarketZoneState;
  price: number | null;
}

export interface MarketZonePersistSingleResult {
  ok: boolean;
  zone: MarketZoneRow | null;
  zoneKey?: string;
  eventKey?: string;
  previousState: MarketZoneState | null;
  fromState?: MarketZoneState | null;
  toState?: MarketZoneState | null;
  stateChanged: boolean;
  eventRecorded: boolean;
  terminalBlocked: boolean;
  errorCode?: string;
  error?: string;
}

export interface MarketZoneBatchPersistResult {
  ok: boolean;
  persistedZones: MarketZoneRow[];
  failedZones: Array<{
    zoneKey: string;
    eventKey?: string;
    errorCode?: string;
    error: string;
  }>;
  eventsRecorded: number;
  terminalBlockedCount: number;
  errors: string[];
}

export interface MarketZoneReadResult {
  ok: boolean;
  zones: MarketZoneRow[];
  error?: string;
  tableMissing?: boolean;
}

export function isTerminalMarketZoneState(state?: string | null): boolean {
  if (!state) return false;
  return TERMINAL_MARKET_ZONE_STATES.has(String(state).toUpperCase() as MarketZoneState);
}

export function getMarketZoneStateRank(state?: string | null): number {
  const key = String(state || 'FRESH').toUpperCase() as MarketZoneState;
  return STATE_RANK[key] ?? 0;
}

export function normalizeAndValidateMarketZoneState(raw?: string | null): MarketZoneState | null {
  if (raw === null || raw === undefined) return null;
  const cleaned = String(raw).trim().toUpperCase();
  if (!cleaned) return null;
  const aliased =
    cleaned === 'MITIGATED'
      ? 'FULLY_MITIGATED'
      : cleaned === 'EXPIRED_WITHOUT_ENTRY' || cleaned === 'ARCHIVED'
        ? 'EXPIRED'
        : cleaned;
  if (ALLOWED_MARKET_ZONE_STATES.has(aliased as MarketZoneState)) {
    return aliased as MarketZoneState;
  }
  return null;
}

export function tryResolveMarketZoneState(
  zone?: Partial<MarkedZone> | null
): { ok: true; state: MarketZoneState } | { ok: false; error: string } {
  if (!zone || typeof zone !== 'object') {
    return { ok: false, error: 'Zone object is missing or invalid.' };
  }

  const rawStatus = typeof zone.status === 'string' ? zone.status.trim() : '';
  const rawMit = typeof zone.mitigationStatus === 'string' ? zone.mitigationStatus.trim() : '';
  const normStatus = rawStatus ? normalizeAndValidateMarketZoneState(rawStatus) : null;
  const normMit = rawMit ? normalizeAndValidateMarketZoneState(rawMit) : null;

  if (rawStatus && !normStatus) {
    return { ok: false, error: `Invalid zone lifecycle status: "${rawStatus}".` };
  }
  if (rawMit && !normMit) {
    return { ok: false, error: `Invalid zone mitigationStatus: "${rawMit}".` };
  }

  // Explicit terminal invalidation flag takes precedence
  if (zone.closedBeyondInvalidation === true || normStatus === 'INVALIDATED' || normMit === 'INVALIDATED') {
    return { ok: true, state: 'INVALIDATED' };
  }
  if (normStatus === 'FULLY_MITIGATED' || normMit === 'FULLY_MITIGATED') {
    return { ok: true, state: 'FULLY_MITIGATED' };
  }
  if (normStatus === 'EXPIRED') {
    return { ok: true, state: 'EXPIRED' };
  }
  if (normStatus === 'CONFIRMED') return { ok: true, state: 'CONFIRMED' };
  if (normStatus === 'PARTIALLY_MITIGATED' || normMit === 'PARTIALLY_MITIGATED') {
    return { ok: true, state: 'PARTIALLY_MITIGATED' };
  }
  if (normStatus === 'AWAITING_REJECTION') return { ok: true, state: 'AWAITING_REJECTION' };
  if (normStatus === 'ZONE_TAPPED') return { ok: true, state: 'ZONE_TAPPED' };
  if (normMit === 'TOUCHED_MINIMAL') return { ok: true, state: 'TOUCHED_MINIMAL' };
  if (normStatus === 'WAITING_FOR_TAP') {
    return { ok: true, state: (zone.tapCount || 0) > 0 ? 'TOUCHED_MINIMAL' : 'WAITING_FOR_TAP' };
  }
  if (normStatus === 'FRESH' || normMit === 'FRESH') {
    return { ok: true, state: (zone.tapCount || 0) > 0 ? 'TOUCHED_MINIMAL' : 'FRESH' };
  }

  return {
    ok: false,
    error: `Missing required lifecycle state (status and mitigationStatus are empty) for zone ${zone.zoneKey || zone.id || 'UNKNOWN'}.`
  };
}

export function resolveMarketZoneState(zone: MarkedZone): MarketZoneState {
  const resolved = tryResolveMarketZoneState(zone);
  if (resolved.ok === false) {
    throw new Error((resolved as { ok: false; error: string }).error);
  }
  return resolved.state;
}

function stateToZoneStatus(state: MarketZoneState): ZoneStatus {
  switch (state) {
    case 'FRESH':
    case 'WAITING_FOR_TAP':
      return 'WAITING_FOR_TAP';
    case 'TOUCHED_MINIMAL':
    case 'ZONE_TAPPED':
      return 'ZONE_TAPPED';
    case 'AWAITING_REJECTION':
      return 'AWAITING_REJECTION';
    case 'PARTIALLY_MITIGATED':
      return 'PARTIALLY_MITIGATED';
    case 'CONFIRMED':
      return 'CONFIRMED';
    case 'FULLY_MITIGATED':
      return 'FULLY_MITIGATED';
    case 'INVALIDATED':
      return 'INVALIDATED';
    case 'EXPIRED':
      return 'EXPIRED';
  }
}

function stateToMitigationStatus(state: MarketZoneState, row: Partial<MarketZoneRow>): MitigationStatus {
  if (state === 'INVALIDATED' || row.closed_beyond_invalidation) return 'INVALIDATED';
  if (state === 'FULLY_MITIGATED') return 'FULLY_MITIGATED';
  if (state === 'PARTIALLY_MITIGATED' || (row.max_wick_penetration_pct ?? 0) >= 25 || (row.max_body_penetration_pct ?? 0) >= 20 || row.closed_beyond_midpoint) {
    return 'PARTIALLY_MITIGATED';
  }
  if (state === 'TOUCHED_MINIMAL' || state === 'ZONE_TAPPED' || state === 'AWAITING_REJECTION' || state === 'CONFIRMED' || (row.tap_count ?? 0) > 0) {
    return 'TOUCHED_MINIMAL';
  }
  return 'FRESH';
}

export function buildZoneEventKey(
  zoneKey: string,
  previousState: string | null,
  newState: string,
  candleTime?: string | null
): string {
  const normalizedCandle = normalizeCandleTimestamp(candleTime) || '';
  return `${zoneKey}|${previousState || 'NONE'}|${newState}|${normalizedCandle}`;
}

export function buildValidatedZoneEventPayload(params: {
  zoneId: string;
  watcherId: string;
  userId: string;
  zoneKey: string;
  previousState: string | null | undefined;
  newState: string | null | undefined;
  candleTime?: string | null;
  priceAtTransition?: number | null;
  mitigationPct?: number | null;
  reason?: string | null;
  eventKey?: string | null;
}):
  | { ok: true; payload: ValidatedZoneEventPayload }
  | { ok: false; errorCode: string; error: string } {
  const zoneId = typeof params.zoneId === 'string' ? params.zoneId.trim() : '';
  const watcherId = typeof params.watcherId === 'string' ? params.watcherId.trim() : '';
  const userId = typeof params.userId === 'string' ? params.userId.trim() : '';
  const zoneKey = typeof params.zoneKey === 'string' ? params.zoneKey.trim() : '';

  if (!zoneId || !watcherId || !userId || !zoneKey) {
    return {
      ok: false,
      errorCode: 'INVALID_EVENT_IDENTITY',
      error: `Missing required event identity fields (zoneId=${zoneId || 'EMPTY'}, watcherId=${watcherId || 'EMPTY'}, userId=${userId || 'EMPTY'}, zoneKey=${zoneKey || 'EMPTY'}).`
    };
  }

  const normalizedToState = normalizeAndValidateMarketZoneState(params.newState);
  if (!normalizedToState) {
    return {
      ok: false,
      errorCode: 'INVALID_TO_STATE',
      error: `Missing or invalid target lifecycle state (to_state/new_state=${JSON.stringify(params.newState ?? null)}) for zone ${zoneKey}.`
    };
  }

  const rawFrom = params.previousState === null || params.previousState === undefined ? '' : String(params.previousState).trim();
  let normalizedFromState: MarketZoneState | null = null;
  if (rawFrom) {
    normalizedFromState = normalizeAndValidateMarketZoneState(rawFrom);
    if (!normalizedFromState) {
      return {
        ok: false,
        errorCode: 'INVALID_FROM_STATE',
        error: `Invalid previous lifecycle state (from_state/previous_state=${JSON.stringify(params.previousState)}) for zone ${zoneKey}.`
      };
    }
  }

  const candleIso = normalizeCandleTimestamp(params.candleTime) || null;
  const priceNum =
    typeof params.priceAtTransition === 'number' && Number.isFinite(params.priceAtTransition)
      ? params.priceAtTransition
      : null;
  const mitigationNum =
    typeof params.mitigationPct === 'number' && Number.isFinite(params.mitigationPct)
      ? Math.max(0, Math.min(100, params.mitigationPct))
      : null;
  const reasonText =
    typeof params.reason === 'string' && params.reason.trim()
      ? params.reason.trim()
      : normalizedFromState === null
        ? 'Zone discovered and persisted'
        : 'Lifecycle state transition';
  const eventKey =
    typeof params.eventKey === 'string' && params.eventKey.trim()
      ? params.eventKey.trim()
      : buildZoneEventKey(zoneKey, normalizedFromState, normalizedToState, candleIso);

  return {
    ok: true,
    payload: {
      zone_id: zoneId,
      watcher_id: watcherId,
      user_id: userId,
      // Canonical Stage 2 columns
      previous_state: normalizedFromState,
      new_state: normalizedToState,
      price_at_transition: priceNum,
      // Legacy production schema compatibility columns (explicitly mapped)
      from_state: normalizedFromState,
      to_state: normalizedToState,
      price: priceNum,
      candle_time: candleIso,
      mitigation_pct: mitigationNum,
      reason: reasonText,
      event_key: eventKey
    }
  };
}

function detectMissingSchemaColumn(error: any, candidateColumns: string[]): string | null {
  const code = String(error?.code || '');
  if (code !== 'PGRST204' && code !== '42703') return null;
  const msg = String(error?.message || error?.details || '');
  for (const col of candidateColumns) {
    const pattern = new RegExp(`['"\`]${col}['"\`]|\\bcolumn\\s+(?:\\w+\\.)?${col}\\b`, 'i');
    if (pattern.test(msg)) {
      return col;
    }
  }
  return null;
}

const EVENT_OPTIONAL_COMPAT_COLUMNS = [
  'from_state',
  'to_state',
  'price',
  'previous_state',
  'new_state',
  'price_at_transition'
];

async function insertMarketZoneEventWithSchemaCompat(
  supabase: any,
  initialPayload: ValidatedZoneEventPayload
): Promise<{ ok: true } | { ok: false; errorCode: string; error: string }> {
  const payload: Record<string, any> = { ...initialPayload };
  const stripped = new Set<string>();

  for (let attempt = 0; attempt <= EVENT_OPTIONAL_COMPAT_COLUMNS.length; attempt++) {
    const { error } = await supabase
      .from('market_zone_events')
      .upsert(payload, { onConflict: 'zone_id,event_key', ignoreDuplicates: true });

    if (!error) {
      return { ok: true };
    }

    const missingCol = detectMissingSchemaColumn(
      error,
      EVENT_OPTIONAL_COMPAT_COLUMNS.filter((c) => !stripped.has(c) && c in payload)
    );

    if (!missingCol) {
      return {
        ok: false,
        errorCode: String(error?.code || 'EVENT_INSERT_FAILED'),
        error: error?.message || String(error)
      };
    }

    // Never drop BOTH target state columns — at least one of to_state / new_state must remain.
    const wouldDropAllTargetStates =
      (missingCol === 'to_state' && !('new_state' in payload)) ||
      (missingCol === 'new_state' && !('to_state' in payload));
    if (wouldDropAllTargetStates) {
      return {
        ok: false,
        errorCode: 'SCHEMA_MISSING_STATE_COLUMN',
        error: `market_zone_events is missing both new_state and to_state columns (${error?.message || ''}).`
      };
    }

    delete payload[missingCol];
    stripped.add(missingCol);
  }

  return {
    ok: false,
    errorCode: 'EVENT_INSERT_RETRY_EXHAUSTED',
    error: 'Exhausted column-compatibility retries while inserting market_zone_events row.'
  };
}

export function ensureDeterministicZoneKey(
  zone: MarkedZone,
  symbol?: string,
  timeframe?: string
): string {
  if (zone.zoneKey && typeof zone.zoneKey === 'string' && zone.zoneKey.trim()) {
    return zone.zoneKey.trim();
  }
  const sym = symbol || zone.symbol || 'MARKET';
  const tf = timeframe || zone.timeframe || 'M5';
  const origin =
    normalizeCandleTimestamp(zone.originCandleTime || zone.createdCandleTime || zone.originCandle) ||
    `${Number(zone.low).toFixed(5)}_${Number(zone.high).toFixed(5)}`;
  return buildDeterministicZoneKey(sym, tf, zone.direction, zone.type, origin);
}

export function markedZoneToRow(
  zone: MarkedZone,
  ctx: MarketZonePersistContext
): MarketZoneRow {
  const symbol = (ctx.symbol || zone.symbol || 'MARKET').trim().toUpperCase();
  const timeframe = (ctx.timeframe || zone.timeframe || 'M5').trim().toUpperCase();
  const zoneKey = ensureDeterministicZoneKey(zone, symbol, timeframe);
  const state = resolveMarketZoneState(zone);
  const isTerminal = isTerminalMarketZoneState(state);
  const upper = Math.max(Number(zone.high), Number(zone.low));
  const lower = Math.min(Number(zone.high), Number(zone.low));
  const originIso = normalizeCandleTimestamp(zone.originCandleTime || zone.createdCandleTime || zone.originCandle);
  const dispIso = normalizeCandleTimestamp(zone.displacementCandleTime);
  const firstTapIso = normalizeCandleTimestamp(zone.firstTapTime || zone.tappedAt);
  const lastTapIso = normalizeCandleTimestamp(zone.lastTapTime || zone.tappedAt || firstTapIso);
  const terminalAtIso = isTerminal
    ? normalizeCandleTimestamp(zone.invalidatedAt || zone.expiredAt || zone.terminalAt) || new Date().toISOString()
    : null;

  return {
    watcher_id: ctx.watcherId,
    user_id: ctx.userId,
    zone_key: zoneKey,
    symbol,
    timeframe,
    zone_type: zone.type,
    zone_category: zone.zoneCategory || 'SUPPLY_DEMAND',
    zone_sub_type: zone.zoneSubType || null,
    zone_boundary_mode: zone.zoneBoundaryMode || null,
    direction: zone.direction,
    zone_high: upper,
    zone_low: lower,
    invalidation_level: Number.isFinite(Number(zone.invalidationLevel)) ? Number(zone.invalidationLevel) : null,
    origin_candle_time: originIso,
    displacement_candle_time: dispIso,
    state,
    first_tap_time: firstTapIso,
    last_tap_time: lastTapIso,
    tap_count: Math.max(0, Math.floor(Number(zone.tapCount || 0))),
    max_wick_penetration_pct: Math.max(0, Math.min(100, Number(zone.maxWickPenetrationPct ?? 0))),
    max_body_penetration_pct: Math.max(0, Math.min(100, Number(zone.maxBodyPenetrationPct ?? 0))),
    mitigation_pct: Math.max(0, Math.min(100, Number(zone.mitigationPct ?? 0))),
    filled_percentage: typeof zone.filledPercentage === 'number' && Number.isFinite(zone.filledPercentage)
      ? Math.max(0, Math.min(1, Number(zone.filledPercentage)))
      : null,
    closed_beyond_midpoint: Boolean(zone.closedBeyondMidpoint),
    closed_beyond_invalidation: Boolean(zone.closedBeyondInvalidation),
    htf_aligned: zone.htfAligned !== false,
    htf_trend: ctx.htfTrend || zone.htfTrend || null,
    strategy_eligible: zone.strategyEligible !== false,
    strength: Number.isFinite(Number(zone.strength)) ? Number(zone.strength) : null,
    trade_qualified: !isTerminal && zone.htfAligned !== false && zone.strategyEligible !== false && zone.tradeQualified === true,
    trade_quality_score: Number.isFinite(Number(zone.tradeQualityScore)) ? Number(zone.tradeQualityScore) : null,
    trade_block_reason: zone.tradeBlockReason || null,
    reasoning: zone.reasoning || null,
    evidence: Array.isArray(zone.evidence) ? zone.evidence : [],
    is_terminal: isTerminal,
    terminal_at: terminalAtIso,
    terminal_reason: isTerminal ? (zone.invalidationReason || zone.expirationReason || zone.terminalReason || ctx.reason || null) : null
  };
}

export function rowToMarkedZone(row: MarketZoneRow): MarkedZone {
  const state = (String(row.state || 'FRESH').toUpperCase() as MarketZoneState);
  const isTerminal = Boolean(row.is_terminal) || isTerminalMarketZoneState(state);
  const status = stateToZoneStatus(state);
  const mitigationStatus = stateToMitigationStatus(state, row);

  return {
    id: row.zone_key || row.id || '',
    zoneKey: row.zone_key,
    symbol: row.symbol,
    timeframe: row.timeframe,
    type: row.zone_type as MarkedZone['type'],
    zoneCategory: (row.zone_category || 'SUPPLY_DEMAND') as MarkedZone['zoneCategory'],
    zoneSubType: (row.zone_sub_type || undefined) as MarkedZone['zoneSubType'],
    zoneBoundaryMode: (row.zone_boundary_mode || undefined) as MarkedZone['zoneBoundaryMode'],
    direction: row.direction,
    high: Number(row.zone_high),
    low: Number(row.zone_low),
    invalidationLevel: row.invalidation_level !== null && row.invalidation_level !== undefined ? Number(row.invalidation_level) : Number(row.zone_low),
    strength: row.strength !== null && row.strength !== undefined ? Number(row.strength) : 0,
    createdAt: row.created_at || row.origin_candle_time || new Date().toISOString(),
    createdCandleTime: row.origin_candle_time || undefined,
    originCandleTime: row.origin_candle_time || undefined,
    originCandle: row.origin_candle_time || undefined,
    displacementCandleTime: row.displacement_candle_time || undefined,
    tappedAt: row.first_tap_time || null,
    firstTapTime: row.first_tap_time || null,
    lastTapTime: row.last_tap_time || null,
    tapCount: Number(row.tap_count || 0),
    status,
    mitigationStatus,
    mitigationPct: Number(row.mitigation_pct || 0),
    maxWickPenetrationPct: Number(row.max_wick_penetration_pct || 0),
    maxBodyPenetrationPct: Number(row.max_body_penetration_pct || 0),
    filledPercentage: row.filled_percentage !== null && row.filled_percentage !== undefined ? Number(row.filled_percentage) : undefined,
    closedBeyondMidpoint: Boolean(row.closed_beyond_midpoint),
    closedBeyondInvalidation: Boolean(row.closed_beyond_invalidation),
    htfAligned: row.htf_aligned !== false,
    htfTrend: (row.htf_trend || undefined) as MarkedZone['htfTrend'],
    strategyEligible: row.strategy_eligible !== false,
    isFresh: !isTerminal && mitigationStatus === 'FRESH' && Number(row.tap_count || 0) === 0,
    isMitigated: state === 'FULLY_MITIGATED',
    isInvalidated: isTerminal,
    isTerminal,
    terminalAt: row.terminal_at || null,
    terminalReason: row.terminal_reason || null,
    invalidatedAt: state === 'INVALIDATED' ? row.terminal_at || null : undefined,
    invalidationReason: state === 'INVALIDATED' || state === 'FULLY_MITIGATED' ? row.terminal_reason || undefined : undefined,
    expiredAt: state === 'EXPIRED' ? row.terminal_at || null : undefined,
    expirationReason: state === 'EXPIRED' ? row.terminal_reason || undefined : undefined,
    tradeQualified: !isTerminal && row.trade_qualified === true,
    tradeQualityScore: row.trade_quality_score !== null && row.trade_quality_score !== undefined ? Number(row.trade_quality_score) : undefined,
    tradeBlockReason: row.trade_block_reason || null,
    reasoning: row.reasoning || '',
    evidence: Array.isArray(row.evidence) ? row.evidence : [],
    lastSeenAt: row.last_seen_at,
    lifecycleVersion: row.lifecycle_version
  };
}

/**
 * Reconciles a freshly discovered zone candidate with its previously persisted
 * record from public.market_zones. Guarantees:
 *   1. Terminal states (FULLY_MITIGATED, INVALIDATED, EXPIRED) are irreversible.
 *   2. Older/stale states never downgrade a newer lifecycle state.
 *   3. Tap counts, penetration maxima, and original boundaries never regress.
 */
export function reconcileZoneWithPersisted(
  discovered: MarkedZone,
  persisted?: MarketZoneRow | null
): MarkedZone {
  if (!persisted) return { ...discovered };

  const persistedState = String(persisted.state || 'FRESH').toUpperCase() as MarketZoneState;
  const persistedTerminal = Boolean(persisted.is_terminal) || isTerminalMarketZoneState(persistedState);
  const discoveredState = resolveMarketZoneState(discovered);
  const discoveredTerminal = isTerminalMarketZoneState(discoveredState);

  const earliestFirstTap = (() => {
    const a = normalizeCandleTimestamp(persisted.first_tap_time);
    const b = normalizeCandleTimestamp(discovered.firstTapTime || discovered.tappedAt);
    if (a && b) return Date.parse(a) <= Date.parse(b) ? a : b;
    return a || b;
  })();

  const latestLastTap = (() => {
    const a = normalizeCandleTimestamp(persisted.last_tap_time);
    const b = normalizeCandleTimestamp(discovered.lastTapTime || discovered.tappedAt);
    if (a && b) return Date.parse(a) >= Date.parse(b) ? a : b;
    return a || b;
  })();

  const mergedTapCount = Math.max(Number(persisted.tap_count || 0), Number(discovered.tapCount || 0));
  const mergedWick = Math.max(Number(persisted.max_wick_penetration_pct || 0), Number(discovered.maxWickPenetrationPct || 0));
  const mergedBody = Math.max(Number(persisted.max_body_penetration_pct || 0), Number(discovered.maxBodyPenetrationPct || 0));
  const mergedMit = Math.max(Number(persisted.mitigation_pct || 0), Number(discovered.mitigationPct || 0));
  const mergedFilled =
    persisted.filled_percentage !== null && persisted.filled_percentage !== undefined ||
    typeof discovered.filledPercentage === 'number'
      ? Math.max(Number(persisted.filled_percentage ?? 0), Number(discovered.filledPercentage ?? 0))
      : undefined;
  const mergedClosedMid = Boolean(persisted.closed_beyond_midpoint) || Boolean(discovered.closedBeyondMidpoint);
  const mergedClosedInv = Boolean(persisted.closed_beyond_invalidation) || Boolean(discovered.closedBeyondInvalidation);

  if (persistedTerminal) {
    const locked = rowToMarkedZone({
      ...persisted,
      tap_count: mergedTapCount,
      max_wick_penetration_pct: mergedWick,
      max_body_penetration_pct: mergedBody,
      mitigation_pct: mergedMit,
      filled_percentage: mergedFilled ?? null,
      first_tap_time: earliestFirstTap,
      last_tap_time: latestLastTap,
      closed_beyond_midpoint: mergedClosedMid,
      closed_beyond_invalidation: mergedClosedInv
    });
    return {
      ...locked,
      htfAligned: discovered.htfAligned ?? locked.htfAligned,
      strategyEligible: discovered.strategyEligible ?? locked.strategyEligible,
      tradeQualified: false,
      lastSeenAt: new Date().toISOString()
    };
  }

  const useDiscoveredState =
    discoveredTerminal || getMarketZoneStateRank(discoveredState) >= getMarketZoneStateRank(persistedState);
  const effectiveState = useDiscoveredState ? discoveredState : persistedState;
  const effectiveTerminal = isTerminalMarketZoneState(effectiveState);

  const mergedStatus = stateToZoneStatus(effectiveState);
  const mergedMitStatus = stateToMitigationStatus(effectiveState, {
    max_wick_penetration_pct: mergedWick,
    max_body_penetration_pct: mergedBody,
    closed_beyond_midpoint: mergedClosedMid,
    closed_beyond_invalidation: mergedClosedInv,
    tap_count: mergedTapCount
  });

  return {
    ...discovered,
    id: persisted.zone_key,
    zoneKey: persisted.zone_key,
    high: Number(persisted.zone_high),
    low: Number(persisted.zone_low),
    originCandleTime: persisted.origin_candle_time || discovered.originCandleTime,
    createdCandleTime: persisted.origin_candle_time || discovered.createdCandleTime,
    originCandle: persisted.origin_candle_time || discovered.originCandle,
    displacementCandleTime: persisted.displacement_candle_time || discovered.displacementCandleTime,
    invalidationLevel:
      persisted.invalidation_level !== null && persisted.invalidation_level !== undefined
        ? Number(persisted.invalidation_level)
        : discovered.invalidationLevel,
    status: mergedStatus,
    mitigationStatus: mergedMitStatus,
    tapCount: mergedTapCount,
    firstTapTime: earliestFirstTap,
    lastTapTime: latestLastTap,
    tappedAt: earliestFirstTap,
    maxWickPenetrationPct: mergedWick,
    maxBodyPenetrationPct: mergedBody,
    mitigationPct: mergedMit,
    filledPercentage: mergedFilled,
    closedBeyondMidpoint: mergedClosedMid,
    closedBeyondInvalidation: mergedClosedInv,
    isFresh: !effectiveTerminal && mergedMitStatus === 'FRESH' && mergedTapCount === 0,
    isMitigated: effectiveState === 'FULLY_MITIGATED',
    isInvalidated: effectiveTerminal,
    isTerminal: effectiveTerminal,
    tradeQualified:
      !effectiveTerminal &&
      discovered.htfAligned !== false &&
      discovered.strategyEligible !== false &&
      discovered.tradeQualified === true,
    lifecycleVersion: persisted.lifecycle_version,
    lastSeenAt: new Date().toISOString()
  };
}

function isMissingTableError(error: any): boolean {
  const msg = String(error?.message || error?.details || '').toLowerCase();
  const code = String(error?.code || '');
  return (
    code === '42P01' ||
    code === 'PGRST205' ||
    msg.includes('market_zones') && (msg.includes('does not exist') || msg.includes('schema cache'))
  );
}

/**
 * Authoritative read of all persisted zones for a watcher from public.market_zones.
 * Never fabricates empty success on unexpected DB errors.
 */
export async function fetchPersistedWatcherZones(
  supabase: any,
  watcherId: string,
  options?: { includeTerminal?: boolean; limit?: number }
): Promise<MarketZoneReadResult> {
  if (!supabase || !watcherId) {
    return { ok: false, zones: [], error: 'Missing supabase client or watcherId.' };
  }

  try {
    let query = supabase
      .from('market_zones')
      .select('*')
      .eq('watcher_id', watcherId)
      .order('is_terminal', { ascending: true })
      .order('updated_at', { ascending: false });

    if (options?.includeTerminal === false) {
      query = query.eq('is_terminal', false);
    }
    if (options?.limit && options.limit > 0) {
      query = query.limit(options.limit);
    }

    const { data, error } = await query;
    if (error) {
      const missing = isMissingTableError(error);
      console.error(`[MARKET_ZONES READ ERROR] Watcher ${watcherId}: ${error.message || JSON.stringify(error)}`);
      return {
        ok: false,
        zones: [],
        error: error.message || 'Failed to read market_zones.',
        tableMissing: missing
      };
    }

    return {
      ok: true,
      zones: Array.isArray(data) ? (data as MarketZoneRow[]) : []
    };
  } catch (err: any) {
    const message = err?.message || String(err);
    console.error(`[MARKET_ZONES READ EXCEPTION] Watcher ${watcherId}: ${message}`);
    return {
      ok: false,
      zones: [],
      error: message,
      tableMissing: isMissingTableError(err)
    };
  }
}

export async function fetchPersistedWatcherZoneEvents(
  supabase: any,
  watcherId: string,
  zoneId?: string,
  limit: number = 100
): Promise<{ ok: boolean; events: MarketZoneEventRow[]; error?: string }> {
  if (!supabase || !watcherId) {
    return { ok: false, events: [], error: 'Missing supabase client or watcherId.' };
  }

  try {
    let query = supabase
      .from('market_zone_events')
      .select('*')
      .eq('watcher_id', watcherId)
      .order('created_at', { ascending: false })
      .limit(limit);

    if (zoneId) {
      query = query.eq('zone_id', zoneId);
    }

    const { data, error } = await query;
    if (error) {
      console.error(`[MARKET_ZONE_EVENTS READ ERROR] Watcher ${watcherId}: ${error.message}`);
      return { ok: false, events: [], error: error.message };
    }
    return { ok: true, events: Array.isArray(data) ? (data as MarketZoneEventRow[]) : [] };
  } catch (err: any) {
    const message = err?.message || String(err);
    console.error(`[MARKET_ZONE_EVENTS READ EXCEPTION] Watcher ${watcherId}: ${message}`);
    return { ok: false, events: [], error: message };
  }
}

/**
 * Atomically persists a single zone via upsert_market_zone_atomic RPC (preferred,
 * row-locked and trigger-guarded in Postgres) with explicit error reporting.
 * Never swallows DB failures or fabricates success.
 */
export async function persistMarketZone(
  supabase: any,
  zone: MarkedZone,
  ctx: MarketZonePersistContext
): Promise<MarketZonePersistSingleResult> {
  if (!supabase || !ctx.watcherId || !ctx.userId) {
    return {
      ok: false,
      zone: null,
      previousState: null,
      fromState: null,
      toState: null,
      stateChanged: false,
      eventRecorded: false,
      terminalBlocked: false,
      errorCode: 'INVALID_PERSIST_CONTEXT',
      error: 'Missing supabase client, watcherId, or userId.'
    };
  }

  const candidateKey =
    zone && typeof zone.high === 'number' && typeof zone.low === 'number'
      ? ensureDeterministicZoneKey(zone, ctx.symbol, ctx.timeframe)
      : (zone?.zoneKey || zone?.id || 'UNKNOWN');

  // Strict pre-persistence lifecycle state validation (never fabricates FRESH)
  const resolvedState = tryResolveMarketZoneState(zone);
  if (resolvedState.ok === false) {
    const stateError = (resolvedState as { ok: false; error: string }).error;
    const errMsg = `Zone ${candidateKey}: ${stateError}`;
    console.error(`[MARKET_ZONES PERSIST ERROR] Watcher ${ctx.watcherId} key=${candidateKey} code=INVALID_ZONE_STATE: ${stateError}`);
    return {
      ok: false,
      zone: null,
      zoneKey: candidateKey,
      previousState: null,
      fromState: null,
      toState: null,
      stateChanged: false,
      eventRecorded: false,
      terminalBlocked: false,
      errorCode: 'INVALID_ZONE_STATE',
      error: errMsg
    };
  }

  if (typeof zone.high !== 'number' || typeof zone.low !== 'number' || !Number.isFinite(zone.high) || !Number.isFinite(zone.low)) {
    const errMsg = `Zone ${candidateKey}: invalid zone price boundaries (high=${zone.high}, low=${zone.low}).`;
    console.error(`[MARKET_ZONES PERSIST ERROR] Watcher ${ctx.watcherId} key=${candidateKey} code=INVALID_ZONE_BOUNDS: ${errMsg}`);
    return {
      ok: false,
      zone: null,
      zoneKey: candidateKey,
      previousState: null,
      fromState: null,
      toState: resolvedState.state,
      stateChanged: false,
      eventRecorded: false,
      terminalBlocked: false,
      errorCode: 'INVALID_ZONE_BOUNDS',
      error: errMsg
    };
  }

  const row = markedZoneToRow(zone, ctx);
  const candleIso = normalizeCandleTimestamp(ctx.candleTime || row.last_tap_time || row.origin_candle_time);
  const priceNum =
    typeof ctx.priceAtTransition === 'number' && Number.isFinite(ctx.priceAtTransition)
      ? ctx.priceAtTransition
      : null;
  const reasonText =
    ctx.reason ||
    row.terminal_reason ||
    row.trade_block_reason ||
    row.reasoning ||
    'Zone lifecycle synchronized';
  const expectedEventKey = buildZoneEventKey(row.zone_key, null, row.state, candleIso);

  try {
    if (typeof supabase.rpc === 'function') {
      const { data: rpcData, error: rpcError } = await supabase.rpc('upsert_market_zone_atomic', {
        p_zone: row,
        p_event_key: null, // Let RPC compute exact (prev_state -> new_state) key under FOR UPDATE lock
        p_candle_time: candleIso,
        p_price_at_transition: priceNum,
        p_reason: reasonText
      });

      if (!rpcError && rpcData && rpcData.zone) {
        const savedZone = rpcData.zone as MarketZoneRow;
        const normalizedPrev = rpcData.previous_state
          ? normalizeAndValidateMarketZoneState(rpcData.previous_state)
          : null;
        const normalizedSaved = normalizeAndValidateMarketZoneState(savedZone.state);
        if (!normalizedSaved) {
          const errMsg = `zoneKey=${savedZone.zone_key || row.zone_key}: atomic RPC returned invalid saved state "${savedZone.state}".`;
          console.error(`[MARKET_ZONES PERSIST ERROR] Watcher ${ctx.watcherId} ${errMsg}`);
          return {
            ok: false,
            zone: savedZone,
            zoneKey: savedZone.zone_key || row.zone_key,
            eventKey: expectedEventKey,
            previousState: normalizedPrev,
            fromState: normalizedPrev,
            toState: null,
            stateChanged: false,
            eventRecorded: false,
            terminalBlocked: Boolean(rpcData.terminal_blocked),
            errorCode: 'INVALID_SAVED_STATE',
            error: errMsg
          };
        }
        return {
          ok: true,
          zone: savedZone,
          zoneKey: savedZone.zone_key || row.zone_key,
          previousState: normalizedPrev,
          fromState: normalizedPrev,
          toState: normalizedSaved,
          stateChanged: Boolean(rpcData.state_changed),
          eventRecorded: Boolean(rpcData.event_recorded),
          terminalBlocked: Boolean(rpcData.terminal_blocked)
        };
      }

      // If RPC itself is missing (not deployed yet), try explicit table upsert fallback ONLY if not a real write failure
      const rpcMsg = String(rpcError?.message || '').toLowerCase();
      const rpcMissing = rpcError?.code === 'PGRST202' || rpcMsg.includes('upsert_market_zone_atomic');
      if (rpcError && !rpcMissing) {
        const errCode = String(rpcError?.code || 'RPC_PERSIST_ERROR');
        const errDetail = `zoneKey=${row.zone_key} eventKey=${expectedEventKey} toState=${row.state}: ${rpcError.message}`;
        console.error(`[MARKET_ZONES PERSIST ERROR] Watcher ${ctx.watcherId} ${errDetail}`);
        return {
          ok: false,
          zone: null,
          zoneKey: row.zone_key,
          eventKey: expectedEventKey,
          previousState: null,
          fromState: null,
          toState: row.state,
          stateChanged: false,
          eventRecorded: false,
          terminalBlocked: false,
          errorCode: errCode,
          error: errDetail
        };
      }
    }

    // Fallback when RPC function isn't installed yet: fetch existing, reconcile in TS, upsert by unique key
    const { data: existingRows, error: selectErr } = await supabase
      .from('market_zones')
      .select('*')
      .eq('watcher_id', ctx.watcherId)
      .eq('zone_key', row.zone_key)
      .limit(1);

    if (selectErr) {
      const errCode = String(selectErr?.code || 'ZONE_SELECT_ERROR');
      console.error(`[MARKET_ZONES PERSIST SELECT ERROR] Watcher ${ctx.watcherId} key=${row.zone_key}: ${selectErr.message}`);
      return {
        ok: false,
        zone: null,
        zoneKey: row.zone_key,
        previousState: null,
        fromState: null,
        toState: row.state,
        stateChanged: false,
        eventRecorded: false,
        terminalBlocked: false,
        errorCode: errCode,
        error: `zoneKey=${row.zone_key}: ${selectErr.message}`
      };
    }

    const existing = Array.isArray(existingRows) && existingRows.length > 0 ? (existingRows[0] as MarketZoneRow) : null;
    const prevStateRaw = existing ? existing.state : null;
    const prevState = prevStateRaw ? normalizeAndValidateMarketZoneState(prevStateRaw) : null;
    if (prevStateRaw && !prevState) {
      const errMsg = `zoneKey=${row.zone_key}: existing persisted state "${prevStateRaw}" is invalid.`;
      console.error(`[MARKET_ZONES PERSIST ERROR] Watcher ${ctx.watcherId} ${errMsg}`);
      return {
        ok: false,
        zone: null,
        zoneKey: row.zone_key,
        previousState: null,
        fromState: null,
        toState: row.state,
        stateChanged: false,
        eventRecorded: false,
        terminalBlocked: false,
        errorCode: 'INVALID_EXISTING_STATE',
        error: errMsg
      };
    }

    const existingTerminal = Boolean(existing && (existing.is_terminal || isTerminalMarketZoneState(existing.state)));
    const terminalBlocked = Boolean(existingTerminal && (row.state !== existing!.state || !row.is_terminal));

    const reconciled = existing ? markedZoneToRow(reconcileZoneWithPersisted(zone, existing), ctx) : row;

    const { data: savedRows, error: upsertErr } = await supabase
      .from('market_zones')
      .upsert(reconciled, { onConflict: 'watcher_id,zone_key' })
      .select('*');

    if (upsertErr || !Array.isArray(savedRows) || savedRows.length === 0) {
      const errCode = String(upsertErr?.code || 'ZONE_UPSERT_ERROR');
      const errMsg = upsertErr?.message || 'Upsert returned no rows.';
      console.error(`[MARKET_ZONES PERSIST UPSERT ERROR] Watcher ${ctx.watcherId} key=${row.zone_key}: ${errMsg}`);
      return {
        ok: false,
        zone: null,
        zoneKey: row.zone_key,
        previousState: prevState,
        fromState: prevState,
        toState: row.state,
        stateChanged: false,
        eventRecorded: false,
        terminalBlocked,
        errorCode: errCode,
        error: `zoneKey=${row.zone_key}: ${errMsg}`
      };
    }

    const saved = savedRows[0] as MarketZoneRow;
    const validatedSavedState = normalizeAndValidateMarketZoneState(saved.state);
    if (!validatedSavedState) {
      const errMsg = `zoneKey=${saved.zone_key || row.zone_key}: saved zone returned invalid lifecycle state "${saved.state}".`;
      console.error(`[MARKET_ZONES PERSIST ERROR] Watcher ${ctx.watcherId} ${errMsg}`);
      return {
        ok: false,
        zone: saved,
        zoneKey: saved.zone_key || row.zone_key,
        previousState: prevState,
        fromState: prevState,
        toState: null,
        stateChanged: false,
        eventRecorded: false,
        terminalBlocked,
        errorCode: 'INVALID_SAVED_STATE',
        error: errMsg
      };
    }

    const stateChanged = !existing || prevState !== validatedSavedState;
    let eventRecorded = false;

    if (stateChanged && saved.id) {
      const eventKey = buildZoneEventKey(saved.zone_key, prevState, validatedSavedState, candleIso);
      const eventBuild = buildValidatedZoneEventPayload({
        zoneId: saved.id,
        watcherId: saved.watcher_id,
        userId: saved.user_id,
        zoneKey: saved.zone_key,
        previousState: prevState,
        newState: validatedSavedState,
        candleTime: candleIso,
        priceAtTransition: priceNum,
        mitigationPct: saved.mitigation_pct,
        reason: reasonText,
        eventKey
      });

      if (eventBuild.ok === false) {
        const buildErr = eventBuild as { ok: false; errorCode: string; error: string };
        console.error(`[MARKET_ZONE_EVENTS VALIDATION ERROR] Zone ${saved.id} key=${saved.zone_key} eventKey=${eventKey}: ${buildErr.error}`);
        return {
          ok: false,
          zone: saved,
          zoneKey: saved.zone_key,
          eventKey,
          previousState: prevState,
          fromState: prevState,
          toState: validatedSavedState,
          stateChanged,
          eventRecorded: false,
          terminalBlocked,
          errorCode: buildErr.errorCode,
          error: `Zone saved but transition event invalid (zoneKey=${saved.zone_key}, eventKey=${eventKey}): ${buildErr.error}`
        };
      }

      const evtPayload = (eventBuild as { ok: true; payload: ValidatedZoneEventPayload }).payload;
      const evtRes = await insertMarketZoneEventWithSchemaCompat(supabase, evtPayload);
      if (evtRes.ok === false) {
        const insertErr = evtRes as { ok: false; errorCode: string; error: string };
        console.error(`[MARKET_ZONE_EVENTS WRITE ERROR] Zone ${saved.id} key=${saved.zone_key} eventKey=${evtPayload.event_key}: ${insertErr.error}`);
        return {
          ok: false,
          zone: saved,
          zoneKey: saved.zone_key,
          eventKey: evtPayload.event_key,
          previousState: prevState,
          fromState: prevState,
          toState: validatedSavedState,
          stateChanged,
          eventRecorded: false,
          terminalBlocked,
          errorCode: insertErr.errorCode,
          error: `Zone saved but transition event failed (zoneKey=${saved.zone_key}, eventKey=${evtPayload.event_key}, toState=${validatedSavedState}): ${insertErr.error}`
        };
      }
      eventRecorded = true;
    }

    return {
      ok: true,
      zone: saved,
      zoneKey: saved.zone_key,
      previousState: prevState,
      fromState: prevState,
      toState: validatedSavedState,
      stateChanged,
      eventRecorded,
      terminalBlocked
    };
  } catch (err: any) {
    const message = err?.message || String(err);
    console.error(`[MARKET_ZONES PERSIST EXCEPTION] Watcher ${ctx.watcherId} key=${row.zone_key}: ${message}`);
    return {
      ok: false,
      zone: null,
      zoneKey: row.zone_key,
      eventKey: expectedEventKey,
      previousState: null,
      fromState: null,
      toState: row.state,
      stateChanged: false,
      eventRecorded: false,
      terminalBlocked: false,
      errorCode: 'PERSIST_EXCEPTION',
      error: `zoneKey=${row.zone_key}: ${message}`
    };
  }
}

/**
 * Persists EVERY structurally valid zone discovered for a watcher independently,
 * using the exact same validated single-zone persistence & event mapping path.
 * Never lets one invalid zone/event silently drop other valid zones or report ok=true.
 */
export async function persistDiscoveredZones(
  supabase: any,
  watcherId: string,
  userId: string,
  zones: MarkedZone[],
  ctx?: Omit<MarketZonePersistContext, 'watcherId' | 'userId'>
): Promise<MarketZoneBatchPersistResult> {
  const uniqueByKey = new Map<string, MarkedZone>();
  const persistedZones: MarketZoneRow[] = [];
  const failedZones: Array<{ zoneKey: string; eventKey?: string; errorCode?: string; error: string }> = [];
  const errors: string[] = [];
  let eventsRecorded = 0;
  let terminalBlockedCount = 0;

  for (const z of zones || []) {
    if (!z || typeof z !== 'object') {
      const errMsg = 'Encountered null/invalid zone entry in batch persistence.';
      failedZones.push({ zoneKey: 'UNKNOWN', errorCode: 'INVALID_ZONE_OBJECT', error: errMsg });
      errors.push(`UNKNOWN: ${errMsg}`);
      continue;
    }
    if (typeof z.high !== 'number' || typeof z.low !== 'number' || !Number.isFinite(z.high) || !Number.isFinite(z.low)) {
      const badKey = z.zoneKey || z.id || 'UNKNOWN';
      const errMsg = `Invalid zone price boundaries (high=${z.high}, low=${z.low}).`;
      failedZones.push({ zoneKey: badKey, errorCode: 'INVALID_ZONE_BOUNDS', error: errMsg });
      errors.push(`${badKey}: ${errMsg}`);
      continue;
    }
    const key = ensureDeterministicZoneKey(z, ctx?.symbol, ctx?.timeframe);
    if (!uniqueByKey.has(key)) {
      uniqueByKey.set(key, { ...z, zoneKey: key });
    }
  }

  for (const [zoneKey, zone] of uniqueByKey.entries()) {
    const res = await persistMarketZone(supabase, zone, {
      watcherId,
      userId,
      symbol: ctx?.symbol || zone.symbol,
      timeframe: ctx?.timeframe || zone.timeframe,
      htfTrend: ctx?.htfTrend || zone.htfTrend,
      candleTime: ctx?.candleTime,
      priceAtTransition: ctx?.priceAtTransition,
      reason: ctx?.reason
    });

    if (res.ok && res.zone) {
      persistedZones.push(res.zone);
      if (res.eventRecorded) eventsRecorded++;
      if (res.terminalBlocked) terminalBlockedCount++;
    } else {
      // Preserve partial zone row visibility in persistedZones only when DB confirmed ok=true;
      // rejected/event-failed records are ALWAYS reported in failedZones and errors.
      const errMsg = res.error || 'Unknown persistence failure';
      failedZones.push({
        zoneKey,
        eventKey: res.eventKey,
        errorCode: res.errorCode,
        error: errMsg
      });
      errors.push(`${zoneKey}: ${errMsg}`);
    }
  }

  return {
    ok: failedZones.length === 0,
    persistedZones,
    failedZones,
    eventsRecorded,
    terminalBlockedCount,
    errors
  };
}
