import {
  MarkedZone,
  areZonesDuplicates,
  computeZoneIoU,
  identifySupplyAndDemandZones,
  buildDeterministicZoneKey,
  evaluateZoneState,
  isTerminalZoneStatus
} from './zone-engine.js';
import {
  MarketZoneRow,
  MarketZoneEventRow,
  MarketZoneState,
  buildValidatedZoneEventPayload,
  buildZoneEventKey,
  fetchPersistedWatcherZones,
  fetchPersistedWatcherZoneEvents,
  getMarketZoneStateRank,
  isTerminalMarketZoneState,
  markedZoneToRow,
  normalizeAndValidateMarketZoneState,
  persistDiscoveredZones,
  persistMarketZone,
  reconcileZoneWithPersisted,
  rowToMarkedZone
} from './market-zones-repository.js';
import { computeChartZoneProjections, ChartCandleLike } from './zone-settings.js';
import { extractMarketStructure } from './market-structure-engine.js';
import { compileStrategy } from './strategy-compiler.js';

interface TestResult {
  id: number;
  name: string;
  success: boolean;
  error?: string;
}

interface SimulatedRoleContext {
  role: 'service_role' | 'authenticated' | 'anon';
  userId?: string;
  isAdmin?: boolean;
}

/**
 * Faithful in-memory Postgres-semantics double for Stage 2 verification:
 *  - Enforces UNIQUE (watcher_id, zone_key) on market_zones
 *  - Enforces UNIQUE (zone_id, event_key) on market_zone_events (append-only)
 *  - Enforces enforce_market_zone_lifecycle_guard() trigger rules
 *  - Simulates row-level locking (SELECT ... FOR UPDATE) in upsert_market_zone_atomic
 *  - Enforces RLS ownership filtering (users read own only; admins read all; service_role writes)
 *  - Supports injectable DB write failures
 */
interface SimulatedDbOptions {
  requireLegacyToState?: boolean;
  stripLegacyColumns?: boolean;
  disableRpc?: boolean;
}

class InMemoryMarketZonesDb {
  public watchers = new Map<string, { id: string; user_id: string; zone_data: any; zone_status: string }>();
  public marketZones = new Map<string, MarketZoneRow>(); // key = `${watcher_id}::${zone_key}`
  public events: Array<MarketZoneEventRow & { from_state?: string | null; to_state?: string; price?: number | null }> = [];
  public failNextWriteError: string | null = null;
  public failNextWriteCode: string | null = null;
  public failNextReadError: string | null = null;
  public rpcCallCount = 0;
  public marketZonesUpsertCount = 0;
  public eventUpsertCount = 0;
  public opts: SimulatedDbOptions;
  private locks = new Map<string, Promise<void>>();
  private seq = 1;

  constructor(
    watchers: Array<{ id: string; user_id: string; zone_data?: any; zone_status?: string }>,
    opts?: SimulatedDbOptions
  ) {
    this.opts = opts || {};
    for (const w of watchers) {
      this.watchers.set(w.id, {
        id: w.id,
        user_id: w.user_id,
        zone_data: w.zone_data ?? null,
        zone_status: w.zone_status ?? 'NO_ZONE'
      });
    }
  }

  private nextUuid(prefix: string): string {
    const n = String(this.seq++).padStart(12, '0');
    return `${prefix}-0000-4000-8000-${n}`;
  }

  private async withRowLock<T>(lockKey: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(lockKey) || Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.locks.set(lockKey, prev.then(() => next));
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(lockKey) === next) {
        this.locks.delete(lockKey);
      }
    }
  }

  private applyTriggerGuard(existing: MarketZoneRow, incoming: MarketZoneRow): { row: MarketZoneRow; terminalBlocked: boolean } {
    const oldTerminal = existing.is_terminal || isTerminalMarketZoneState(existing.state);
    const oldRank = getMarketZoneStateRank(existing.state);
    const newRank = getMarketZoneStateRank(incoming.state);

    const earliestFirstTap = (() => {
      if (existing.first_tap_time && incoming.first_tap_time) {
        return Date.parse(existing.first_tap_time) <= Date.parse(incoming.first_tap_time)
          ? existing.first_tap_time
          : incoming.first_tap_time;
      }
      return existing.first_tap_time || incoming.first_tap_time || null;
    })();

    const latestLastTap = (() => {
      if (existing.last_tap_time && incoming.last_tap_time) {
        return Date.parse(existing.last_tap_time) >= Date.parse(incoming.last_tap_time)
          ? existing.last_tap_time
          : incoming.last_tap_time;
      }
      return existing.last_tap_time || incoming.last_tap_time || null;
    })();

    const merged: MarketZoneRow = {
      ...existing,
      // Immutable identity and original structural geometry
      id: existing.id,
      watcher_id: existing.watcher_id,
      user_id: existing.user_id,
      zone_key: existing.zone_key,
      symbol: existing.symbol,
      timeframe: existing.timeframe,
      zone_type: existing.zone_type,
      direction: existing.direction,
      zone_high: existing.zone_high,
      zone_low: existing.zone_low,
      origin_candle_time: existing.origin_candle_time || incoming.origin_candle_time,
      displacement_candle_time: existing.displacement_candle_time || incoming.displacement_candle_time,
      // Monotonic metrics
      first_tap_time: earliestFirstTap,
      last_tap_time: latestLastTap,
      tap_count: Math.max(Number(existing.tap_count || 0), Number(incoming.tap_count || 0)),
      max_wick_penetration_pct: Math.max(Number(existing.max_wick_penetration_pct || 0), Number(incoming.max_wick_penetration_pct || 0)),
      max_body_penetration_pct: Math.max(Number(existing.max_body_penetration_pct || 0), Number(incoming.max_body_penetration_pct || 0)),
      mitigation_pct: Math.max(Number(existing.mitigation_pct || 0), Number(incoming.mitigation_pct || 0)),
      filled_percentage:
        existing.filled_percentage !== null || incoming.filled_percentage !== null
          ? Math.max(Number(existing.filled_percentage ?? 0), Number(incoming.filled_percentage ?? 0))
          : null,
      closed_beyond_midpoint: Boolean(existing.closed_beyond_midpoint || incoming.closed_beyond_midpoint),
      closed_beyond_invalidation: Boolean(existing.closed_beyond_invalidation || incoming.closed_beyond_invalidation),
      // Non-destructive classifications
      htf_aligned: incoming.htf_aligned,
      htf_trend: incoming.htf_trend ?? existing.htf_trend,
      strategy_eligible: incoming.strategy_eligible,
      strength: incoming.strength ?? existing.strength,
      trade_quality_score: incoming.trade_quality_score ?? existing.trade_quality_score,
      trade_block_reason: incoming.trade_block_reason ?? existing.trade_block_reason,
      reasoning: incoming.reasoning ?? existing.reasoning,
      evidence: incoming.evidence?.length ? incoming.evidence : existing.evidence,
      last_seen_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      lifecycle_version: Number(existing.lifecycle_version || 1) + 1
    };

    if (oldTerminal) {
      merged.state = existing.state;
      merged.is_terminal = true;
      merged.terminal_at = existing.terminal_at;
      merged.terminal_reason = existing.terminal_reason;
      merged.trade_qualified = false;
      const blocked = incoming.state !== existing.state || !incoming.is_terminal;
      return { row: merged, terminalBlocked: blocked };
    }

    if (newRank >= oldRank || isTerminalMarketZoneState(incoming.state)) {
      merged.state = incoming.state;
      merged.is_terminal = isTerminalMarketZoneState(incoming.state);
      merged.terminal_at = merged.is_terminal ? (incoming.terminal_at || new Date().toISOString()) : null;
      merged.terminal_reason = merged.is_terminal ? (incoming.terminal_reason || null) : null;
      merged.trade_qualified = merged.is_terminal ? false : incoming.trade_qualified;
    } else {
      merged.state = existing.state;
      merged.is_terminal = false;
      merged.trade_qualified = incoming.trade_qualified;
    }

    return { row: merged, terminalBlocked: false };
  }

  public client(ctx: SimulatedRoleContext) {
    const db = this;
    const canReadRow = (row: { user_id: string; watcher_id: string }) => {
      if (ctx.role === 'service_role') return true;
      if (ctx.role === 'authenticated') {
        if (ctx.isAdmin) return true;
        const w = db.watchers.get(row.watcher_id);
        return Boolean(ctx.userId && row.user_id === ctx.userId && (!w || w.user_id === ctx.userId));
      }
      return false;
    };

    const ensureCanWrite = (): string | null => {
      if (ctx.role !== 'service_role') {
        return 'new row violates row-level security policy for table "market_zones"';
      }
      return null;
    };

    return {
      async rpc(fnName: string, args: any) {
        if (fnName !== 'upsert_market_zone_atomic' || db.opts.disableRpc) {
          return { data: null, error: { code: 'PGRST202', message: `Function ${fnName} not found` } };
        }
        db.rpcCallCount++;
        const writeDeny = ensureCanWrite();
        if (writeDeny) return { data: null, error: { code: '42501', message: writeDeny } };
        if (db.failNextWriteError) {
          const msg = db.failNextWriteError;
          const code = db.failNextWriteCode || 'XX000';
          db.failNextWriteError = null;
          db.failNextWriteCode = null;
          return { data: null, error: { code, message: msg } };
        }

        const incoming = args.p_zone as MarketZoneRow;
        if (!incoming?.state || !normalizeAndValidateMarketZoneState(incoming.state)) {
          return {
            data: null,
            error: {
              code: 'P0001',
              message: `zone state is required for upsert_market_zone_atomic and cannot be null or empty (zone_key=${incoming?.zone_key}).`
            }
          };
        }
        const lockKey = `${incoming.watcher_id}::${incoming.zone_key}`;
        return db.withRowLock(lockKey, async () => {
          // Simulate brief async yield to exercise concurrent scan race handling
          await Promise.resolve();
          const existing = db.marketZones.get(lockKey) || null;
          const prevState: MarketZoneState | null = existing ? existing.state : null;
          let saved: MarketZoneRow;
          let terminalBlocked = false;

          if (!existing) {
            saved = {
              ...incoming,
              id: incoming.id || db.nextUuid('11111111'),
              is_terminal: isTerminalMarketZoneState(incoming.state),
              lifecycle_version: 1,
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
              last_seen_at: new Date().toISOString()
            };
          } else {
            const guarded = db.applyTriggerGuard(existing, incoming);
            saved = guarded.row;
            terminalBlocked = guarded.terminalBlocked;
          }

          db.marketZones.set(lockKey, saved);
          const stateChanged = !existing || prevState !== saved.state;
          let eventRecorded = false;

          if (stateChanged && !terminalBlocked) {
            const evtKey = args.p_event_key || buildZoneEventKey(saved.zone_key, prevState, saved.state, args.p_candle_time);
            const dup = db.events.some((e) => e.zone_id === saved.id && e.event_key === evtKey);
            if (!dup) {
              const eventToState = normalizeAndValidateMarketZoneState(saved.state);
              if (db.opts.requireLegacyToState && !eventToState) {
                return {
                  data: null,
                  error: {
                    code: '23502',
                    message: 'null value in column "to_state" of relation "market_zone_events" violates not-null constraint'
                  }
                };
              }
              db.events.push({
                id: db.nextUuid('22222222'),
                zone_id: saved.id!,
                watcher_id: saved.watcher_id,
                user_id: saved.user_id,
                previous_state: prevState,
                new_state: saved.state,
                ...(db.opts.stripLegacyColumns
                  ? {}
                  : {
                      from_state: prevState,
                      to_state: eventToState!,
                      price: args.p_price_at_transition ?? null
                    }),
                candle_time: args.p_candle_time || null,
                price_at_transition: args.p_price_at_transition ?? null,
                mitigation_pct: saved.mitigation_pct,
                reason: args.p_reason || 'State transition',
                event_key: evtKey,
                created_at: new Date().toISOString()
              });
              eventRecorded = true;
            }
          }

          return {
            data: {
              zone: saved,
              previous_state: prevState,
              state_changed: stateChanged,
              event_recorded: eventRecorded,
              terminal_blocked: terminalBlocked
            },
            error: null
          };
        });
      },

      from(table: string) {
        const filters: Array<(row: any) => boolean> = [];
        let limitCount: number | null = null;
        let sortOrders: Array<{ col: string; asc: boolean }> = [];

        const makeQuery = () => {
          let pendingUpdate: any = null;
          let hasPendingUpdate = false;
          const builder: any = {
            select() {
              return builder;
            },
            eq(col: string, val: any) {
              filters.push((r) => r[col] === val);
              return builder;
            },
            order(col: string, opts?: { ascending?: boolean }) {
              sortOrders.push({ col, asc: opts?.ascending !== false });
              return builder;
            },
            limit(n: number) {
              limitCount = n;
              return builder;
            },
            upsert(payload: any) {
              const execUpsert = async () => {
                const writeDeny = ensureCanWrite();
                if (writeDeny) return { data: null, error: { code: '42501', message: writeDeny } };
                if (db.failNextWriteError) {
                  const msg = db.failNextWriteError;
                  const code = db.failNextWriteCode || 'XX000';
                  db.failNextWriteError = null;
                  db.failNextWriteCode = null;
                  return { data: null, error: { code, message: msg } };
                }
                if (table === 'market_zones') {
                  db.marketZonesUpsertCount++;
                  const key = `${payload.watcher_id}::${payload.zone_key}`;
                  const existing = db.marketZones.get(key);
                  const saved = existing ? db.applyTriggerGuard(existing, payload).row : { ...payload, id: db.nextUuid('11111111') };
                  db.marketZones.set(key, saved);
                  return { data: [saved], error: null };
                }
                if (table === 'market_zone_events') {
                  db.eventUpsertCount++;
                  if (db.opts.stripLegacyColumns) {
                    for (const legacyCol of ['from_state', 'to_state', 'price']) {
                      if (legacyCol in payload) {
                        return {
                          data: null,
                          error: {
                            code: 'PGRST204',
                            message: `Could not find the '${legacyCol}' column of 'market_zone_events' in the schema cache`
                          }
                        };
                      }
                    }
                  }
                  if (db.opts.requireLegacyToState && (payload.to_state === null || payload.to_state === undefined || String(payload.to_state).trim() === '')) {
                    return {
                      data: null,
                      error: {
                        code: '23502',
                        message: 'null value in column "to_state" of relation "market_zone_events" violates not-null constraint'
                      }
                    };
                  }
                  const dup = db.events.some((e) => e.zone_id === payload.zone_id && e.event_key === payload.event_key);
                  if (!dup) db.events.push({ ...payload, id: db.nextUuid('22222222') });
                  return { data: [payload], error: null };
                }
                return { data: null, error: { message: `Unknown table ${table}` } };
              };
              const upsertResult: any = {
                select() {
                  return execUpsert();
                },
                then(resolve: any, reject: any) {
                  return execUpsert().then(resolve, reject);
                }
              };
              return upsertResult;
            },
            update(patch: any) {
              pendingUpdate = patch;
              hasPendingUpdate = true;
              return builder;
            },
            async delete() {
              const writeDeny = ensureCanWrite();
              if (writeDeny) return { data: null, error: { code: '42501', message: writeDeny } };
              if (table === 'market_zone_events') {
                return { data: null, error: { code: '42501', message: 'Cannot delete audit history' } };
              }
              return { data: null, error: null };
            },
            then(resolve: any, reject: any) {
              const run = async () => {
                if (hasPendingUpdate) {
                  const writeDeny = ensureCanWrite();
                  if (writeDeny) return { data: null, error: { code: '42501', message: writeDeny } };
                  if (table === 'market_zone_events') {
                    return { data: null, error: { code: '42501', message: 'public.market_zone_events is append-only and cannot be updated' } };
                  }
                  if (table === 'watchers') {
                    for (const [id, w] of db.watchers.entries()) {
                      if (filters.every((f) => f(w))) {
                        db.watchers.set(id, { ...w, ...pendingUpdate });
                      }
                    }
                    return { data: null, error: null };
                  }
                  if (table === 'market_zones') {
                    for (const [k, z] of db.marketZones.entries()) {
                      if (filters.every((f) => f(z))) {
                        db.marketZones.set(k, db.applyTriggerGuard(z, { ...z, ...pendingUpdate }).row);
                      }
                    }
                    return { data: null, error: null };
                  }
                  return { data: null, error: null };
                }
                if (db.failNextReadError) {
                  const msg = db.failNextReadError;
                  db.failNextReadError = null;
                  return { data: null, error: { code: 'XX000', message: msg } };
                }
                let rows: any[] = [];
                if (table === 'market_zones') {
                  rows = Array.from(db.marketZones.values()).filter(canReadRow);
                } else if (table === 'market_zone_events') {
                  rows = db.events.filter(canReadRow);
                } else if (table === 'watchers') {
                  rows = Array.from(db.watchers.values()).filter(canReadRow);
                }
                rows = rows.filter((r) => filters.every((f) => f(r)));
                for (const s of [...sortOrders].reverse()) {
                  rows.sort((a, b) => {
                    const av = a[s.col];
                    const bv = b[s.col];
                    if (av === bv) return 0;
                    const cmp = av < bv ? -1 : 1;
                    return s.asc ? cmp : -cmp;
                  });
                }
                if (limitCount !== null) rows = rows.slice(0, limitCount);
                return { data: rows, error: null };
              };
              return run().then(resolve, reject);
            }
          };
          return builder;
        };

        return makeQuery();
      }
    };
  }
}

function makeZone(overrides: Partial<MarkedZone>): MarkedZone {
  const symbol = overrides.symbol || 'EURUSD';
  const timeframe = overrides.timeframe || 'M5';
  const direction = overrides.direction || 'SELL';
  const type = overrides.type || (direction === 'SELL' ? 'BEARISH_ORDER_BLOCK' : 'BULLISH_ORDER_BLOCK');
  const origin = overrides.originCandleTime || '2026-12-29T08:00:00.000Z';
  const zoneKey = overrides.zoneKey || buildDeterministicZoneKey(symbol, timeframe, direction, type, origin);
  return {
    id: zoneKey,
    zoneKey,
    symbol,
    timeframe,
    type,
    zoneCategory: 'SUPPLY_DEMAND',
    direction,
    high: 1.06863,
    low: 1.06847,
    invalidationLevel: 1.06875,
    strength: 82,
    createdAt: origin,
    originCandleTime: origin,
    createdCandleTime: origin,
    tappedAt: null,
    firstTapTime: null,
    lastTapTime: null,
    tapCount: 0,
    status: 'WAITING_FOR_TAP',
    mitigationStatus: 'FRESH',
    mitigationPct: 0,
    maxWickPenetrationPct: 0,
    maxBodyPenetrationPct: 0,
    closedBeyondMidpoint: false,
    closedBeyondInvalidation: false,
    htfAligned: true,
    htfTrend: 'BEARISH',
    strategyEligible: true,
    isFresh: true,
    isMitigated: false,
    isInvalidated: false,
    isTerminal: false,
    tradeQualified: true,
    tradeQualityScore: 80,
    tradeBlockReason: null,
    reasoning: 'Deterministic test zone',
    evidence: ['DISPLACEMENT'],
    ...overrides
  };
}

function assert(cond: boolean, msg: string) {
  if (!cond) throw new Error(msg);
}

export async function runMarketZonesTestSuite(): Promise<{ passed: boolean; results: TestResult[] }> {
  const results: TestResult[] = [];
  const run = async (id: number, name: string, fn: () => Promise<void> | void) => {
    try {
      await fn();
      results.push({ id, name, success: true });
    } catch (err: any) {
      results.push({ id, name, success: false, error: err?.message || String(err) });
    }
  };

  const WATCHER_A = 'e07f71aa-2545-43fb-8d97-545f74918c09';
  const USER_A = 'aaaaaaaa-0000-4000-8000-000000000001';
  const USER_B = 'bbbbbbbb-0000-4000-8000-000000000002';

  // Test 1: One watcher persists multiple independent zones
  await run(1, 'One watcher persists multiple independent zones', async () => {
    const db = new InMemoryMarketZonesDb([{ id: WATCHER_A, user_id: USER_A }]);
    const svc = db.client({ role: 'service_role' });
    const z1 = makeZone({ originCandleTime: '2026-12-29T08:00:00.000Z', low: 1.06847, high: 1.06863 });
    const z2 = makeZone({ originCandleTime: '2026-12-29T09:15:00.000Z', low: 1.06720, high: 1.06745 });
    const z3 = makeZone({ direction: 'BUY', type: 'BULLISH_ORDER_BLOCK', originCandleTime: '2026-12-29T10:00:00.000Z', low: 1.06200, high: 1.06230, invalidationLevel: 1.06185 });
    const res = await persistDiscoveredZones(svc, WATCHER_A, USER_A, [z1, z2, z3], { symbol: 'EURUSD', timeframe: 'M5' });
    assert(res.ok, `Expected batch ok, got ${res.errors.join(', ')}`);
    assert(res.persistedZones.length === 3, `Expected 3 persisted zones, got ${res.persistedZones.length}`);
    const read = await fetchPersistedWatcherZones(svc, WATCHER_A);
    assert(read.ok && read.zones.length === 3, `Expected 3 zones in DB, got ${read.zones.length}`);
  });

  // Test 2: Repeated scans update the same zone (no duplicates)
  await run(2, 'Repeated scans update same zone without duplicates', async () => {
    const db = new InMemoryMarketZonesDb([{ id: WATCHER_A, user_id: USER_A }]);
    const svc = db.client({ role: 'service_role' });
    const z1 = makeZone({ originCandleTime: '2026-12-29T08:00:00.000Z' });
    await persistDiscoveredZones(svc, WATCHER_A, USER_A, [z1], { symbol: 'EURUSD', timeframe: 'M5' });
    await persistDiscoveredZones(svc, WATCHER_A, USER_A, [{ ...z1, tapCount: 1, status: 'ZONE_TAPPED', firstTapTime: '2026-12-29T08:25:00.000Z' }], { symbol: 'EURUSD', timeframe: 'M5' });
    await persistDiscoveredZones(svc, WATCHER_A, USER_A, [{ ...z1, tapCount: 2, status: 'PARTIALLY_MITIGATED', mitigationPct: 42 }], { symbol: 'EURUSD', timeframe: 'M5' });
    const read = await fetchPersistedWatcherZones(svc, WATCHER_A);
    assert(read.zones.length === 1, `Expected exactly 1 zone, got ${read.zones.length}`);
    assert(read.zones[0].tap_count === 2, `Expected tap_count=2, got ${read.zones[0].tap_count}`);
    assert(read.zones[0].mitigation_pct === 42, `Expected mitigation_pct=42, got ${read.zones[0].mitigation_pct}`);
  });

  // Test 3: Two nearby distinct M5 zones remain independently stored
  await run(3, 'Two nearby distinct M5 zones (2-3 pips apart) stay separate', async () => {
    const zA = makeZone({ originCandleTime: '2026-12-29T08:00:00.000Z', low: 1.06800, high: 1.06820 });
    const zB = makeZone({ originCandleTime: '2026-12-29T08:30:00.000Z', low: 1.06825, high: 1.06845 });
    assert(!areZonesDuplicates(zA, zB, 0.70), 'Nearby non-overlapping M5 zones must NOT deduplicate');
    assert(computeZoneIoU(zA, zB) === 0, 'Expected IoU=0 for adjacent distinct M5 zones');
    const db = new InMemoryMarketZonesDb([{ id: WATCHER_A, user_id: USER_A }]);
    const svc = db.client({ role: 'service_role' });
    const res = await persistDiscoveredZones(svc, WATCHER_A, USER_A, [zA, zB], { symbol: 'EURUSD', timeframe: 'M5' });
    assert(res.persistedZones.length === 2, `Expected both M5 zones persisted, got ${res.persistedZones.length}`);
  });

  // Test 4: Bullish and bearish zones are never merged
  await run(4, 'Bullish and bearish zones with identical prices never merge', async () => {
    const bull = makeZone({ direction: 'BUY', type: 'BULLISH_ORDER_BLOCK', originCandleTime: '2026-12-29T08:00:00.000Z', low: 1.06800, high: 1.06825 });
    const bear = makeZone({ direction: 'SELL', type: 'BEARISH_ORDER_BLOCK', originCandleTime: '2026-12-29T08:00:00.000Z', low: 1.06800, high: 1.06825 });
    assert(!areZonesDuplicates(bull, bear, 0.70), 'Bullish and bearish zones must never merge');
    const db = new InMemoryMarketZonesDb([{ id: WATCHER_A, user_id: USER_A }]);
    const svc = db.client({ role: 'service_role' });
    const res = await persistDiscoveredZones(svc, WATCHER_A, USER_A, [bull, bear], { symbol: 'EURUSD', timeframe: 'M5' });
    assert(res.persistedZones.length === 2, `Expected 2 distinct directional zones, got ${res.persistedZones.length}`);
  });

  // Test 5: Counter-HTF zones remain stored but are NOT trade-qualified
  await run(5, 'Counter-HTF zones persist with htf_aligned=false and trade_qualified=false', async () => {
    const db = new InMemoryMarketZonesDb([{ id: WATCHER_A, user_id: USER_A }]);
    const svc = db.client({ role: 'service_role' });
    const counter = makeZone({
      direction: 'BUY',
      type: 'BULLISH_ORDER_BLOCK',
      htfAligned: false,
      htfTrend: 'BEARISH',
      tradeQualified: true, // Attempted true must be forced false by repository & DB semantics
      tradeBlockReason: 'Counter-HTF vs H4 BEARISH'
    });
    const res = await persistMarketZone(svc, counter, { watcherId: WATCHER_A, userId: USER_A, symbol: 'EURUSD', timeframe: 'M5', htfTrend: 'BEARISH' });
    assert(res.ok && res.zone !== null, 'Counter-HTF zone must persist');
    assert(res.zone!.htf_aligned === false, 'Expected htf_aligned=false');
    assert(res.zone!.trade_qualified === false, 'Expected trade_qualified=false for counter-HTF zone');
  });

  // Test 6: Strategy-ineligible zones remain stored for chart display
  await run(6, 'Strategy-ineligible zones remain stored with strategy_eligible=false', async () => {
    const db = new InMemoryMarketZonesDb([{ id: WATCHER_A, user_id: USER_A }]);
    const svc = db.client({ role: 'service_role' });
    const displayOnly = makeZone({
      type: 'BEARISH_FVG',
      strategyEligible: false,
      tradeQualified: false,
      tradeBlockReason: 'Strategy specifies ORDER_BLOCK only'
    });
    const res = await persistMarketZone(svc, displayOnly, { watcherId: WATCHER_A, userId: USER_A, symbol: 'EURUSD', timeframe: 'M5' });
    assert(res.ok && res.zone !== null, 'Strategy-ineligible zone must persist');
    assert(res.zone!.strategy_eligible === false, 'Expected strategy_eligible=false');
    assert(res.zone!.trade_qualified === false, 'Expected trade_qualified=false');
  });

  // Test 7: Terminal zone cannot return to FRESH after rediscovery
  await run(7, 'Terminal zone (FULLY_MITIGATED / INVALIDATED / EXPIRED) cannot revert to FRESH', async () => {
    const db = new InMemoryMarketZonesDb([{ id: WATCHER_A, user_id: USER_A }]);
    const svc = db.client({ role: 'service_role' });
    const statuses: Array<'FULLY_MITIGATED' | 'INVALIDATED' | 'EXPIRED'> = ['FULLY_MITIGATED', 'INVALIDATED', 'EXPIRED'];
    for (let i = 0; i < statuses.length; i++) {
      const origin = `2026-12-29T0${i + 1}:00:00.000Z`;
      const termZone = makeZone({
        originCandleTime: origin,
        status: statuses[i],
        mitigationStatus: statuses[i] === 'EXPIRED' ? 'FRESH' : statuses[i],
        isTerminal: true,
        isInvalidated: true,
        mitigationPct: statuses[i] === 'FULLY_MITIGATED' ? 100 : 30
      });
      await persistMarketZone(svc, termZone, { watcherId: WATCHER_A, userId: USER_A, candleTime: '2026-12-29T05:00:00.000Z' });
      const rediscoveredFresh = makeZone({ originCandleTime: origin, status: 'WAITING_FOR_TAP', mitigationStatus: 'FRESH', tapCount: 0, mitigationPct: 0, tradeQualified: true });
      const retry = await persistMarketZone(svc, rediscoveredFresh, { watcherId: WATCHER_A, userId: USER_A, candleTime: '2026-12-29T06:00:00.000Z' });
      assert(retry.zone?.state === statuses[i], `Expected terminal state ${statuses[i]} preserved, got ${retry.zone?.state}`);
      assert(retry.zone?.is_terminal === true, 'Expected is_terminal=true');
      assert(retry.zone?.trade_qualified === false, 'Expected trade_qualified=false');
      assert(retry.terminalBlocked === true, 'Expected terminalBlocked=true on downgrade attempt');
      const reconciled = reconcileZoneWithPersisted(rediscoveredFresh, retry.zone);
      assert(reconciled.isTerminal === true && !reconciled.tradeQualified, 'TS reconcile must also lock terminal state');
    }
  });

  // Test 8: Concurrent scans cannot overwrite a newer terminal state
  await run(8, 'Concurrent scans cannot overwrite newer terminal state', async () => {
    const db = new InMemoryMarketZonesDb([{ id: WATCHER_A, user_id: USER_A }]);
    const svc = db.client({ role: 'service_role' });
    const base = makeZone({ originCandleTime: '2026-12-29T08:00:00.000Z' });
    await persistMarketZone(svc, base, { watcherId: WATCHER_A, userId: USER_A });
    const terminalWrite = { ...base, status: 'INVALIDATED' as const, isTerminal: true, isInvalidated: true, closedBeyondInvalidation: true, mitigationPct: 100 };
    const staleFreshWrite = { ...base, status: 'WAITING_FOR_TAP' as const, mitigationStatus: 'FRESH' as const, tapCount: 0, mitigationPct: 0 };
    await Promise.all([
      persistMarketZone(svc, terminalWrite, { watcherId: WATCHER_A, userId: USER_A, candleTime: '2026-12-29T08:30:00.000Z' }),
      persistMarketZone(svc, staleFreshWrite, { watcherId: WATCHER_A, userId: USER_A, candleTime: '2026-12-29T08:25:00.000Z' })
    ]);
    const read = await fetchPersistedWatcherZones(svc, WATCHER_A);
    assert(read.zones.length === 1, 'Expected 1 zone');
    assert(read.zones[0].state === 'INVALIDATED', `Expected INVALIDATED after concurrent race, got ${read.zones[0].state}`);
    assert(read.zones[0].is_terminal === true, 'Expected locked terminal flag');
  });

  // Test 9: Clearing watchers.zone_data does not delete market_zones rows
  await run(9, 'Clearing watchers.zone_data does not delete market_zones records', async () => {
    const db = new InMemoryMarketZonesDb([{ id: WATCHER_A, user_id: USER_A }]);
    const svc = db.client({ role: 'service_role' });
    const z1 = makeZone({ originCandleTime: '2026-12-29T08:00:00.000Z' });
    const z2 = makeZone({ originCandleTime: '2026-12-29T09:00:00.000Z', low: 1.06700, high: 1.06725 });
    await persistDiscoveredZones(svc, WATCHER_A, USER_A, [z1, z2], { symbol: 'EURUSD', timeframe: 'M5' });
    await svc.from('watchers').update({ zone_data: null, zone_status: 'NO_ZONE' }).eq('id', WATCHER_A);
    assert(db.watchers.get(WATCHER_A)?.zone_data === null, 'watchers.zone_data should be cleared');
    const read = await fetchPersistedWatcherZones(svc, WATCHER_A);
    assert(read.ok && read.zones.length === 2, `Expected 2 preserved market_zones rows, got ${read.zones.length}`);
  });

  // Test 10: Simulated serverless restart retrieves persisted states intact
  await run(10, 'Simulated serverless restart retrieves persisted zone states intact', async () => {
    const db = new InMemoryMarketZonesDb([{ id: WATCHER_A, user_id: USER_A }]);
    const instance1 = db.client({ role: 'service_role' });
    const z = makeZone({ originCandleTime: '2026-12-29T08:00:00.000Z', status: 'PARTIALLY_MITIGATED', mitigationStatus: 'PARTIALLY_MITIGATED', tapCount: 2, mitigationPct: 48, firstTapTime: '2026-12-29T08:15:00.000Z', lastTapTime: '2026-12-29T08:25:00.000Z' });
    await persistMarketZone(instance1, z, { watcherId: WATCHER_A, userId: USER_A });
    // Clear any globals to simulate cold serverless boot
    (globalThis as any).__activeWatcherZones = undefined;
    const instance2 = db.client({ role: 'service_role' });
    const read = await fetchPersistedWatcherZones(instance2, WATCHER_A);
    assert(read.ok && read.zones.length === 1, 'Cold boot must recover zone from DB');
    const restored = rowToMarkedZone(read.zones[0]);
    assert(restored.tapCount === 2 && restored.mitigationPct === 48, 'Cold boot must preserve mitigation metrics');
    assert(restored.mitigationStatus === 'PARTIALLY_MITIGATED', 'Cold boot must preserve PARTIALLY_MITIGATED status');
  });

  // Test 11: DB write failure is reported explicitly (never silent success)
  await run(11, 'DB write failure returns ok=false with explicit error', async () => {
    const db = new InMemoryMarketZonesDb([{ id: WATCHER_A, user_id: USER_A }]);
    const svc = db.client({ role: 'service_role' });
    db.failNextWriteError = 'simulated disk full / connection reset';
    const z = makeZone({});
    const single = await persistMarketZone(svc, z, { watcherId: WATCHER_A, userId: USER_A });
    assert(!single.ok, 'persistMarketZone must return ok=false on write error');
    assert(Boolean(single.error && single.error.includes('simulated disk full')), `Expected explicit error message, got ${single.error}`);

    db.failNextWriteError = 'batch write timeout';
    const batch = await persistDiscoveredZones(svc, WATCHER_A, USER_A, [z], { symbol: 'EURUSD', timeframe: 'M5' });
    assert(!batch.ok && batch.failedZones.length === 1, 'persistDiscoveredZones must report failed zone explicitly');
  });

  // Test 12: Zone transition events are recorded without duplicate retry events
  await run(12, 'Transition events recorded in market_zone_events without retry duplicates', async () => {
    const db = new InMemoryMarketZonesDb([{ id: WATCHER_A, user_id: USER_A }]);
    const svc = db.client({ role: 'service_role' });
    const z = makeZone({ originCandleTime: '2026-12-29T08:00:00.000Z', status: 'WAITING_FOR_TAP' });
    await persistMarketZone(svc, z, { watcherId: WATCHER_A, userId: USER_A, candleTime: '2026-12-29T08:05:00.000Z' });
    await persistMarketZone(svc, z, { watcherId: WATCHER_A, userId: USER_A, candleTime: '2026-12-29T08:05:00.000Z' }); // retry same state
    await persistMarketZone(svc, { ...z, status: 'ZONE_TAPPED', tapCount: 1, firstTapTime: '2026-12-29T08:15:00.000Z' }, { watcherId: WATCHER_A, userId: USER_A, candleTime: '2026-12-29T08:15:00.000Z' });
    await persistMarketZone(svc, { ...z, status: 'ZONE_TAPPED', tapCount: 1, firstTapTime: '2026-12-29T08:15:00.000Z' }, { watcherId: WATCHER_A, userId: USER_A, candleTime: '2026-12-29T08:15:00.000Z' }); // retry same state
    const evRes = await fetchPersistedWatcherZoneEvents(svc, WATCHER_A);
    assert(evRes.ok, 'Expected events read ok');
    assert(evRes.events.length === 2, `Expected exactly 2 distinct transition events, got ${evRes.events.length}`);
  });

  // Test 13: RLS isolation (User A cannot read/modify User B's zones or events)
  await run(13, 'RLS isolation: User A cannot read or mutate User B zones/events', async () => {
    const WATCHER_B = 'f11f71aa-2545-43fb-8d97-545f74918c10';
    const db = new InMemoryMarketZonesDb([
      { id: WATCHER_A, user_id: USER_A },
      { id: WATCHER_B, user_id: USER_B }
    ]);
    const svc = db.client({ role: 'service_role' });
    await persistMarketZone(svc, makeZone({ originCandleTime: '2026-12-29T08:00:00.000Z' }), { watcherId: WATCHER_A, userId: USER_A });
    await persistMarketZone(svc, makeZone({ originCandleTime: '2026-12-29T08:05:00.000Z' }), { watcherId: WATCHER_B, userId: USER_B });

    const userAClient = db.client({ role: 'authenticated', userId: USER_A, isAdmin: false });
    const adminClient = db.client({ role: 'authenticated', userId: USER_A, isAdmin: true });

    const aReadsB = await fetchPersistedWatcherZones(userAClient, WATCHER_B);
    assert(aReadsB.ok && aReadsB.zones.length === 0, 'User A must NOT read User B zones');
    const aReadsBEvents = await fetchPersistedWatcherZoneEvents(userAClient, WATCHER_B);
    assert(aReadsBEvents.ok && aReadsBEvents.events.length === 0, 'User A must NOT read User B events');
    const aWrite = await persistMarketZone(userAClient, makeZone({}), { watcherId: WATCHER_A, userId: USER_A });
    assert(!aWrite.ok, 'Ordinary authenticated user must NOT write directly to market_zones');
    const adminReadsB = await fetchPersistedWatcherZones(adminClient, WATCHER_B);
    assert(adminReadsB.ok && adminReadsB.zones.length === 1, 'Admin must be able to read User B zones');
  });

  // Test 14: Primary-zone workflow backward compatibility
  await run(14, 'Primary-zone workflow (candidates[0] & watchers.zone_data) remains compatible', async () => {
    const candles: ChartCandleLike[] = [];
    let price = 1.0690;
    for (let i = 0; i < 60; i++) {
      const ts = new Date(Date.UTC(2026, 11, 29, 6, i * 5)).toISOString();
      const open = price;
      let close = price - 0.00005;
      let high = open + 0.00015;
      let low = close - 0.00015;
      if (i === 40) {
        close = open + 0.00025;
        high = close + 0.0001;
        low = open - 0.00005;
      }
      if (i === 41) {
        close = open - 0.0012;
        high = open + 0.00005;
        low = close - 0.0001;
      }
      price = close;
      candles.push({ timestamp: ts, open, high, low, close });
    }
    const ms = extractMarketStructure(candles as any);
    const compiled = compileStrategy('Enter bearish order block setups in line with HTF trend');
    const discovery = identifySupplyAndDemandZones(candles as any, ms, compiled, price, [], { includeIneligible: true });
    assert(Array.isArray(discovery.allZones), 'allZones must be an array');
    assert(Array.isArray(discovery.candidates), 'candidates must be an array');
    if (discovery.candidates.length > 0) {
      const row = markedZoneToRow(discovery.candidates[0], { watcherId: WATCHER_A, userId: USER_A, symbol: 'EURUSD', timeframe: 'M5' });
      const roundTrip = rowToMarkedZone(row);
      assert(roundTrip.zoneKey === row.zone_key, 'Round-trip primary zone must preserve deterministic zoneKey');
    }
  });

  // Test 15: Chart projection deduplicates by zoneKey & stops terminal zones before future space
  await run(15, 'Chart projection deduplicates by zoneKey and stops terminal zones before future space', async () => {
    const candles: ChartCandleLike[] = Array.from({ length: 20 }, (_, i) => ({
      timestamp: new Date(Date.UTC(2026, 11, 29, 8, i * 5)).toISOString(),
      open: 1.0680,
      high: 1.0685,
      low: 1.0675,
      close: 1.0681
    }));
    const activeZ = makeZone({ zoneKey: 'Z_ACTIVE', status: 'WAITING_FOR_TAP', low: 1.0682, high: 1.0684, originCandleTime: candles[5].timestamp as string });
    const termZ = makeZone({ zoneKey: 'Z_TERM', status: 'FULLY_MITIGATED', isTerminal: true, low: 1.0676, high: 1.0678, originCandleTime: candles[2].timestamp as string });
    const proj = computeChartZoneProjections({
      candles,
      zones: [activeZ, { ...activeZ }, termZ] // intentional duplicate activeZ
    });
    assert(proj.zoneRects.length === 2, `Expected 2 deduplicated zone rects, got ${proj.zoneRects.length}`);
    const activeRect = proj.zoneRects.find((r) => r.zoneKey === 'Z_ACTIVE');
    const termRect = proj.zoneRects.find((r) => r.zoneKey === 'Z_TERM');
    assert(Boolean(activeRect?.extendsToFuture === true), 'Active zone must extend into future space');
    assert(Boolean(termRect?.extendsToFuture === false), 'Terminal zone must NOT extend into future space');
    assert(termRect!.xEnd <= proj.candlePlotRight + 0.01, 'Terminal zone right edge must stop at candlePlotRight');
  });

  // Test 16: Core Stage 1 lifecycle invariants stay intact alongside Stage 2 persistence
  await run(16, 'Stage 1 lifecycle invariants remain intact (no forming-bar tap, terminal lock)', async () => {
    const z = makeZone({ direction: 'SELL', type: 'BEARISH_ORDER_BLOCK', low: 1.06847, high: 1.06863, invalidationLevel: 1.06875 });
    const invCandle = { timestamp: '2026-12-29T08:30:00.000Z', open: 1.06850, high: 1.06895, low: 1.06845, close: 1.06890 };
    const ev = evaluateZoneState(z, invCandle as any, invCandle.close, 0.0005, [invCandle as any], {}, { pair: 'EURUSD', timeframe: 'M5', hasFormingCandle: false });
    assert(ev.isInvalidated && isTerminalZoneStatus(ev.status), `Expected terminal invalidation, got ${ev.status}`);
    assert(!ev.isTapped, 'Terminal zone evaluation must return isTapped=false');
  });

  // Test 17: Initial FRESH discovery populates to_state/new_state='FRESH' and from_state/previous_state=null
  await run(17, 'Initial FRESH zone discovery populates to_state=FRESH and from_state=null (fallback + legacy NOT NULL)', async () => {
    const db = new InMemoryMarketZonesDb([{ id: WATCHER_A, user_id: USER_A }], { requireLegacyToState: true, disableRpc: true });
    const svc = db.client({ role: 'service_role' });
    const freshZone = makeZone({ status: 'FRESH' as any, mitigationStatus: 'FRESH', tapCount: 0 });
    const res = await persistMarketZone(svc, freshZone, { watcherId: WATCHER_A, userId: USER_A, candleTime: '2026-12-29T08:05:00.000Z', priceAtTransition: 1.0684 });
    assert(res.ok && res.eventRecorded, `Expected ok & eventRecorded, got ${res.error}`);
    assert(db.events.length === 1, `Expected 1 event, got ${db.events.length}`);
    assert(db.events[0].from_state === null && db.events[0].previous_state === null, 'Expected null from_state/previous_state on initial discovery');
    assert(db.events[0].to_state === 'FRESH' && db.events[0].new_state === 'FRESH', `Expected FRESH target state, got to_state=${db.events[0].to_state}`);
    assert(db.events[0].price === 1.0684 && db.events[0].price_at_transition === 1.0684, 'Expected transition price mirrored on price & price_at_transition');
  });

  // Test 18: Initial non-FRESH discovery preserves exact state (never hardcoded to FRESH)
  await run(18, 'Initial non-FRESH discovery preserves actual lifecycle state (no FRESH coercion)', async () => {
    const db = new InMemoryMarketZonesDb([{ id: WATCHER_A, user_id: USER_A }], { requireLegacyToState: true, disableRpc: true });
    const svc = db.client({ role: 'service_role' });
    const partial = makeZone({
      originCandleTime: '2026-12-29T08:10:00.000Z',
      status: 'PARTIALLY_MITIGATED',
      mitigationStatus: 'PARTIALLY_MITIGATED',
      tapCount: 2,
      mitigationPct: 45
    });
    const res = await persistMarketZone(svc, partial, { watcherId: WATCHER_A, userId: USER_A, candleTime: '2026-12-29T08:25:00.000Z', priceAtTransition: 1.06855 });
    assert(res.ok && res.toState === 'PARTIALLY_MITIGATED', `Expected PARTIALLY_MITIGATED, got ${res.toState} (${res.error})`);
    assert(db.events.length === 1, 'Expected 1 initial discovery event');
    assert(db.events[0].to_state === 'PARTIALLY_MITIGATED' && db.events[0].new_state === 'PARTIALLY_MITIGATED', `Expected PARTIALLY_MITIGATED event, got ${db.events[0].to_state}`);
    assert(db.events[0].from_state === null, 'Expected null from_state on initial discovery');
  });

  // Test 19: Full active lifecycle chain FRESH -> WAITING_FOR_TAP -> ZONE_TAPPED -> PARTIALLY_MITIGATED -> FULLY_MITIGATED
  await run(19, 'Lifecycle transition chain records exact from_state/to_state on legacy NOT NULL schema', async () => {
    const db = new InMemoryMarketZonesDb([{ id: WATCHER_A, user_id: USER_A }], { requireLegacyToState: true, disableRpc: true });
    const svc = db.client({ role: 'service_role' });
    const base = makeZone({ originCandleTime: '2026-12-29T09:00:00.000Z' });

    await persistMarketZone(svc, { ...base, status: 'FRESH' as any, mitigationStatus: 'FRESH', tapCount: 0 }, { watcherId: WATCHER_A, userId: USER_A, candleTime: '2026-12-29T09:05:00.000Z' });
    await persistMarketZone(svc, { ...base, status: 'WAITING_FOR_TAP', mitigationStatus: 'FRESH', tapCount: 0 }, { watcherId: WATCHER_A, userId: USER_A, candleTime: '2026-12-29T09:10:00.000Z' });
    await persistMarketZone(svc, { ...base, status: 'ZONE_TAPPED', mitigationStatus: 'TOUCHED_MINIMAL', tapCount: 1, firstTapTime: '2026-12-29T09:15:00.000Z' }, { watcherId: WATCHER_A, userId: USER_A, candleTime: '2026-12-29T09:15:00.000Z' });
    await persistMarketZone(svc, { ...base, status: 'PARTIALLY_MITIGATED', mitigationStatus: 'PARTIALLY_MITIGATED', tapCount: 2, mitigationPct: 42 }, { watcherId: WATCHER_A, userId: USER_A, candleTime: '2026-12-29T09:20:00.000Z' });
    await persistMarketZone(svc, { ...base, status: 'FULLY_MITIGATED', mitigationStatus: 'FULLY_MITIGATED', tapCount: 3, mitigationPct: 100, isTerminal: true }, { watcherId: WATCHER_A, userId: USER_A, candleTime: '2026-12-29T09:25:00.000Z' });

    const pairs = db.events.map((e) => `${e.from_state ?? 'NULL'}->${e.to_state}`);
    assert(pairs.length === 5, `Expected 5 lifecycle events, got ${pairs.length}: ${pairs.join(', ')}`);
    assert(pairs[0] === 'NULL->FRESH', `Step 0 mismatch: ${pairs[0]}`);
    assert(pairs[1] === 'FRESH->WAITING_FOR_TAP', `Step 1 mismatch: ${pairs[1]}`);
    assert(pairs[2] === 'WAITING_FOR_TAP->ZONE_TAPPED', `Step 2 mismatch: ${pairs[2]}`);
    assert(pairs[3] === 'ZONE_TAPPED->PARTIALLY_MITIGATED', `Step 3 mismatch: ${pairs[3]}`);
    assert(pairs[4] === 'PARTIALLY_MITIGATED->FULLY_MITIGATED', `Step 4 mismatch: ${pairs[4]}`);
  });

  // Test 20: Terminal transitions (INVALIDATED & EXPIRED) record exact to_state/new_state
  await run(20, 'Terminal transitions (INVALIDATED, EXPIRED) record exact from_state/to_state', async () => {
    const db = new InMemoryMarketZonesDb([{ id: WATCHER_A, user_id: USER_A }], { requireLegacyToState: true });
    const svc = db.client({ role: 'service_role' });
    const zInv = makeZone({ originCandleTime: '2026-12-29T10:00:00.000Z', status: 'WAITING_FOR_TAP' });
    const zExp = makeZone({ originCandleTime: '2026-12-29T10:05:00.000Z', status: 'WAITING_FOR_TAP' });

    await persistMarketZone(svc, zInv, { watcherId: WATCHER_A, userId: USER_A, candleTime: '2026-12-29T10:05:00.000Z' });
    await persistMarketZone(svc, { ...zInv, status: 'INVALIDATED', closedBeyondInvalidation: true, isTerminal: true }, { watcherId: WATCHER_A, userId: USER_A, candleTime: '2026-12-29T10:20:00.000Z' });

    await persistMarketZone(svc, zExp, { watcherId: WATCHER_A, userId: USER_A, candleTime: '2026-12-29T10:10:00.000Z' });
    await persistMarketZone(svc, { ...zExp, status: 'EXPIRED', isTerminal: true }, { watcherId: WATCHER_A, userId: USER_A, candleTime: '2026-12-29T12:00:00.000Z' });

    const invEvt = db.events.find((e) => e.to_state === 'INVALIDATED');
    const expEvt = db.events.find((e) => e.to_state === 'EXPIRED');
    assert(Boolean(invEvt && invEvt.from_state === 'WAITING_FOR_TAP' && invEvt.new_state === 'INVALIDATED'), 'Expected WAITING_FOR_TAP->INVALIDATED event');
    assert(Boolean(expEvt && expEvt.from_state === 'WAITING_FOR_TAP' && expEvt.new_state === 'EXPIRED'), 'Expected WAITING_FOR_TAP->EXPIRED event');
  });

  // Test 21: Missing or invalid lifecycle state is rejected BEFORE any DB call
  await run(21, 'Missing or invalid lifecycle state rejected before any DB insert', async () => {
    const db = new InMemoryMarketZonesDb([{ id: WATCHER_A, user_id: USER_A }], { requireLegacyToState: true });
    const svc = db.client({ role: 'service_role' });
    const missingState = makeZone({ status: '' as any, mitigationStatus: '' as any });
    const badState = makeZone({ originCandleTime: '2026-12-29T11:00:00.000Z', status: 'BOGUS_STATE' as any, mitigationStatus: '' as any });

    const r1 = await persistMarketZone(svc, missingState, { watcherId: WATCHER_A, userId: USER_A });
    const r2 = await persistMarketZone(svc, badState, { watcherId: WATCHER_A, userId: USER_A });
    assert(!r1.ok && r1.errorCode === 'INVALID_ZONE_STATE', `Expected INVALID_ZONE_STATE for missing state, got ${r1.errorCode}`);
    assert(!r2.ok && r2.errorCode === 'INVALID_ZONE_STATE', `Expected INVALID_ZONE_STATE for invalid state, got ${r2.errorCode}`);
    assert(db.rpcCallCount === 0 && db.marketZonesUpsertCount === 0 && db.eventUpsertCount === 0, 'Zero DB calls must occur for invalid zone state');
  });

  // Test 22: Partial batch keeps valid zones persisted while surfacing failed zoneKey/errorCode
  await run(22, 'Batch persistence preserves valid zones when another entry has missing state', async () => {
    const db = new InMemoryMarketZonesDb([{ id: WATCHER_A, user_id: USER_A }], { requireLegacyToState: true, disableRpc: true });
    const svc = db.client({ role: 'service_role' });
    const valid1 = makeZone({ originCandleTime: '2026-12-29T11:00:00.000Z', low: 1.0680, high: 1.0682 });
    const invalid = makeZone({ originCandleTime: '2026-12-29T11:05:00.000Z', status: '' as any, mitigationStatus: '' as any });
    const valid2 = makeZone({ originCandleTime: '2026-12-29T11:10:00.000Z', low: 1.0670, high: 1.0672 });

    const res = await persistDiscoveredZones(svc, WATCHER_A, USER_A, [valid1, invalid, valid2], { symbol: 'EURUSD', timeframe: 'M5' });
    assert(!res.ok, 'Batch must report ok=false when any zone fails');
    assert(res.persistedZones.length === 2, `Expected 2 valid zones persisted, got ${res.persistedZones.length}`);
    assert(res.failedZones.length === 1 && res.failedZones[0].zoneKey === invalid.zoneKey && res.failedZones[0].errorCode === 'INVALID_ZONE_STATE', 'Expected exact failed zoneKey and errorCode');
    assert(db.events.length === 2 && db.events.every((e) => e.to_state === 'WAITING_FOR_TAP'), 'Both valid zones must record to_state events');
  });

  // Test 23: Schema-compat fallback works when legacy columns are stripped (PGRST204)
  await run(23, 'Fallback event insert strips missing legacy columns cleanly on PGRST204 without dropping new_state', async () => {
    const db = new InMemoryMarketZonesDb([{ id: WATCHER_A, user_id: USER_A }], { stripLegacyColumns: true, disableRpc: true });
    const svc = db.client({ role: 'service_role' });
    const z = makeZone({ originCandleTime: '2026-12-29T12:00:00.000Z', status: 'ZONE_TAPPED', tapCount: 1 });
    const res = await persistMarketZone(svc, z, { watcherId: WATCHER_A, userId: USER_A, candleTime: '2026-12-29T12:05:00.000Z' });
    assert(res.ok && res.eventRecorded, `Expected PGRST204 compat retry to succeed, got ${res.error}`);
    assert(db.events.length === 1 && db.events[0].new_state === 'ZONE_TAPPED', 'Expected canonical new_state=ZONE_TAPPED recorded');
    assert(!('to_state' in db.events[0]), 'Stripped legacy column should not remain on inserted row');
  });

  // Test 24: Duplicate event keys are deduplicated without errors on both RPC and fallback paths
  await run(24, 'Duplicate event keys are deduplicated safely without throwing', async () => {
    const db = new InMemoryMarketZonesDb([{ id: WATCHER_A, user_id: USER_A }], { requireLegacyToState: true, disableRpc: true });
    const svc = db.client({ role: 'service_role' });
    const z = makeZone({ originCandleTime: '2026-12-29T13:00:00.000Z', status: 'WAITING_FOR_TAP' });
    await persistMarketZone(svc, z, { watcherId: WATCHER_A, userId: USER_A, candleTime: '2026-12-29T13:05:00.000Z' });
    const retry = await persistMarketZone(svc, z, { watcherId: WATCHER_A, userId: USER_A, candleTime: '2026-12-29T13:05:00.000Z' });
    assert(retry.ok && !retry.eventRecorded, 'Duplicate unchanged state must succeed without adding duplicate event');
    assert(db.events.length === 1, `Expected 1 unique event, got ${db.events.length}`);
  });

  // Test 25: Simulated 23502 null to_state DB error returns structured zoneKey/eventKey/toState/errorCode
  await run(25, 'Simulated 23502 to_state NOT NULL violation surfaces structured diagnostic error', async () => {
    const db = new InMemoryMarketZonesDb([{ id: WATCHER_A, user_id: USER_A }], { requireLegacyToState: true });
    const svc = db.client({ role: 'service_role' });
    db.failNextWriteCode = '23502';
    db.failNextWriteError = 'null value in column "to_state" of relation "market_zone_events" violates not-null constraint';
    const z = makeZone({ originCandleTime: '2026-12-29T14:00:00.000Z', status: 'WAITING_FOR_TAP' });
    const res = await persistMarketZone(svc, z, { watcherId: WATCHER_A, userId: USER_A, candleTime: '2026-12-29T14:05:00.000Z' });
    assert(!res.ok, '23502 DB error must return ok=false');
    assert(res.errorCode === '23502', `Expected errorCode 23502, got ${res.errorCode}`);
    assert(res.zoneKey === z.zoneKey, `Expected zoneKey ${z.zoneKey}, got ${res.zoneKey}`);
    assert(Boolean(res.eventKey && res.toState === 'WAITING_FOR_TAP'), 'Expected structured eventKey and toState in error result');
    assert(Boolean(res.error && res.error.includes('to_state')), `Expected to_state in error message, got ${res.error}`);
  });

  // Test 26: buildValidatedZoneEventPayload rejects missing/invalid states directly
  await run(26, 'buildValidatedZoneEventPayload rejects missing/invalid to_state and from_state', async () => {
    const missingTo = buildValidatedZoneEventPayload({
      zoneId: '11111111-0000-4000-8000-000000000001',
      watcherId: WATCHER_A,
      userId: USER_A,
      zoneKey: 'EURUSD|M5|SELL|BEARISH_ORDER_BLOCK|TEST',
      previousState: null,
      newState: null
    });
    assert(!missingTo.ok && missingTo.errorCode === 'INVALID_TO_STATE', 'Null newState must fail with INVALID_TO_STATE');

    const badFrom = buildValidatedZoneEventPayload({
      zoneId: '11111111-0000-4000-8000-000000000001',
      watcherId: WATCHER_A,
      userId: USER_A,
      zoneKey: 'EURUSD|M5|SELL|BEARISH_ORDER_BLOCK|TEST',
      previousState: 'UNKNOWN_OLD_STATE',
      newState: 'ZONE_TAPPED'
    });
    assert(!badFrom.ok && badFrom.errorCode === 'INVALID_FROM_STATE', 'Invalid previousState must fail with INVALID_FROM_STATE');

    const valid = buildValidatedZoneEventPayload({
      zoneId: '11111111-0000-4000-8000-000000000001',
      watcherId: WATCHER_A,
      userId: USER_A,
      zoneKey: 'EURUSD|M5|SELL|BEARISH_ORDER_BLOCK|TEST',
      previousState: 'MITIGATED',
      newState: 'EXPIRED_WITHOUT_ENTRY',
      priceAtTransition: 1.0685
    });
    assert(valid.ok, 'Valid aliased states should succeed');
    if (valid.ok) {
      assert(valid.payload.from_state === 'FULLY_MITIGATED' && valid.payload.previous_state === 'FULLY_MITIGATED', 'Alias MITIGATED must normalize consistently');
      assert(valid.payload.to_state === 'EXPIRED' && valid.payload.new_state === 'EXPIRED', 'Alias EXPIRED_WITHOUT_ENTRY must normalize consistently');
    }
  });

  return {
    passed: results.every((r) => r.success),
    results
  };
}

runMarketZonesTestSuite().then((res) => {
  console.log('\n=== GAKS AI STAGE 2: MARKET ZONES PERSISTENCE TEST SUITE ===');
  for (const r of res.results) {
    console.log(`${r.success ? 'PASS' : 'FAIL'} [${r.id}] ${r.name}${r.error ? ` — ${r.error}` : ''}`);
  }
  const passCount = res.results.filter((r) => r.success).length;
  console.log(`Summary: ${passCount}/${res.results.length} passed\n`);
  if (!res.passed) {
    process.exit(1);
  }
});
