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

export interface MarketZonePersistSingleResult {
  ok: boolean;
  zone: MarketZoneRow | null;
  previousState: MarketZoneState | null;
  stateChanged: boolean;
  eventRecorded: boolean;
  terminalBlocked: boolean;
  error?: string;
}

export interface MarketZoneBatchPersistResult {
  ok: boolean;
  persistedZones: MarketZoneRow[];
  failedZones: Array<{ zoneKey: string; error: string }>;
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

export function resolveMarketZoneState(zone: MarkedZone): MarketZoneState {
  const rawStatus = String(zone.status || '').toUpperCase();
  const rawMit = String(zone.mitigationStatus || '').toUpperCase();

  if (rawStatus === 'INVALIDATED' || rawMit === 'INVALIDATED' || zone.closedBeyondInvalidation) {
    return 'INVALIDATED';
  }
  if (rawStatus === 'FULLY_MITIGATED' || rawStatus === 'MITIGATED' || rawMit === 'FULLY_MITIGATED') {
    return 'FULLY_MITIGATED';
  }
  if (rawStatus === 'EXPIRED' || rawStatus === 'EXPIRED_WITHOUT_ENTRY' || rawStatus === 'ARCHIVED') {
    return 'EXPIRED';
  }
  if (rawStatus === 'CONFIRMED') return 'CONFIRMED';
  if (rawStatus === 'PARTIALLY_MITIGATED' || rawMit === 'PARTIALLY_MITIGATED') return 'PARTIALLY_MITIGATED';
  if (rawStatus === 'AWAITING_REJECTION') return 'AWAITING_REJECTION';
  if (rawStatus === 'ZONE_TAPPED') return 'ZONE_TAPPED';
  if (rawMit === 'TOUCHED_MINIMAL' || (zone.tapCount || 0) > 0) return 'TOUCHED_MINIMAL';
  if (rawStatus === 'WAITING_FOR_TAP') return 'WAITING_FOR_TAP';
  return 'FRESH';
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
      stateChanged: false,
      eventRecorded: false,
      terminalBlocked: false,
      error: 'Missing supabase client, watcherId, or userId.'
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

  try {
    if (typeof supabase.rpc === 'function') {
      const eventKey = buildZoneEventKey(row.zone_key, null, row.state, candleIso);
      const { data: rpcData, error: rpcError } = await supabase.rpc('upsert_market_zone_atomic', {
        p_zone: row,
        p_event_key: null, // Let RPC compute exact (prev_state -> new_state) key under FOR UPDATE lock
        p_candle_time: candleIso,
        p_price_at_transition: priceNum,
        p_reason: reasonText
      });

      if (!rpcError && rpcData && rpcData.zone) {
        return {
          ok: true,
          zone: rpcData.zone as MarketZoneRow,
          previousState: (rpcData.previous_state || null) as MarketZoneState | null,
          stateChanged: Boolean(rpcData.state_changed),
          eventRecorded: Boolean(rpcData.event_recorded),
          terminalBlocked: Boolean(rpcData.terminal_blocked)
        };
      }

      // If RPC itself is missing (not deployed yet), try explicit table upsert fallback ONLY if not a real write failure
      const rpcMsg = String(rpcError?.message || '').toLowerCase();
      const rpcMissing = rpcError?.code === 'PGRST202' || rpcMsg.includes('upsert_market_zone_atomic');
      if (rpcError && !rpcMissing) {
        console.error(`[MARKET_ZONES PERSIST ERROR] Watcher ${ctx.watcherId} key=${row.zone_key}: ${rpcError.message}`);
        return {
          ok: false,
          zone: null,
          previousState: null,
          stateChanged: false,
          eventRecorded: false,
          terminalBlocked: false,
          error: rpcError.message || `Atomic upsert failed for ${eventKey}`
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
      console.error(`[MARKET_ZONES PERSIST SELECT ERROR] Watcher ${ctx.watcherId} key=${row.zone_key}: ${selectErr.message}`);
      return {
        ok: false,
        zone: null,
        previousState: null,
        stateChanged: false,
        eventRecorded: false,
        terminalBlocked: false,
        error: selectErr.message
      };
    }

    const existing = Array.isArray(existingRows) && existingRows.length > 0 ? (existingRows[0] as MarketZoneRow) : null;
    const prevState = existing ? (existing.state as MarketZoneState) : null;
    const existingTerminal = Boolean(existing && (existing.is_terminal || isTerminalMarketZoneState(existing.state)));
    const terminalBlocked = Boolean(existingTerminal && (row.state !== existing!.state || !row.is_terminal));

    const reconciled = existing ? markedZoneToRow(reconcileZoneWithPersisted(zone, existing), ctx) : row;

    const { data: savedRows, error: upsertErr } = await supabase
      .from('market_zones')
      .upsert(reconciled, { onConflict: 'watcher_id,zone_key' })
      .select('*');

    if (upsertErr || !Array.isArray(savedRows) || savedRows.length === 0) {
      const errMsg = upsertErr?.message || 'Upsert returned no rows.';
      console.error(`[MARKET_ZONES PERSIST UPSERT ERROR] Watcher ${ctx.watcherId} key=${row.zone_key}: ${errMsg}`);
      return {
        ok: false,
        zone: null,
        previousState: prevState,
        stateChanged: false,
        eventRecorded: false,
        terminalBlocked,
        error: errMsg
      };
    }

    const saved = savedRows[0] as MarketZoneRow;
    const stateChanged = !existing || prevState !== saved.state;
    let eventRecorded = false;

    if (stateChanged && saved.id) {
      const eventKey = buildZoneEventKey(saved.zone_key, prevState, saved.state, candleIso);
      const { error: evtErr } = await supabase
        .from('market_zone_events')
        .upsert(
          {
            zone_id: saved.id,
            watcher_id: saved.watcher_id,
            user_id: saved.user_id,
            previous_state: prevState,
            new_state: saved.state,
            candle_time: candleIso,
            price_at_transition: priceNum,
            mitigation_pct: saved.mitigation_pct,
            reason: reasonText,
            event_key: eventKey
          },
          { onConflict: 'zone_id,event_key', ignoreDuplicates: true }
        );

      if (evtErr) {
        console.error(`[MARKET_ZONE_EVENTS WRITE ERROR] Zone ${saved.id}: ${evtErr.message}`);
        return {
          ok: false,
          zone: saved,
          previousState: prevState,
          stateChanged,
          eventRecorded: false,
          terminalBlocked,
          error: `Zone saved but transition event failed: ${evtErr.message}`
        };
      }
      eventRecorded = true;
    }

    return {
      ok: true,
      zone: saved,
      previousState: prevState,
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
      previousState: null,
      stateChanged: false,
      eventRecorded: false,
      terminalBlocked: false,
      error: message
    };
  }
}

/**
 * Persists EVERY structurally valid zone discovered for a watcher independently,
 * never overwriting one valid zone with another and deduplicating strictly by zone_key.
 */
export async function persistDiscoveredZones(
  supabase: any,
  watcherId: string,
  userId: string,
  zones: MarkedZone[],
  ctx?: Omit<MarketZonePersistContext, 'watcherId' | 'userId'>
): Promise<MarketZoneBatchPersistResult> {
  const uniqueByKey = new Map<string, MarkedZone>();
  for (const z of zones || []) {
    if (!z || typeof z.high !== 'number' || typeof z.low !== 'number') continue;
    const key = ensureDeterministicZoneKey(z, ctx?.symbol, ctx?.timeframe);
    if (!uniqueByKey.has(key)) {
      uniqueByKey.set(key, { ...z, zoneKey: key });
    }
  }

  const persistedZones: MarketZoneRow[] = [];
  const failedZones: Array<{ zoneKey: string; error: string }> = [];
  const errors: string[] = [];
  let eventsRecorded = 0;
  let terminalBlockedCount = 0;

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
      const errMsg = res.error || 'Unknown persistence failure';
      failedZones.push({ zoneKey, error: errMsg });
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
