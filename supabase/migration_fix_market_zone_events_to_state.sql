-- ============================================================================
-- GAKS AI — TARGETED MIGRATION: FIX market_zone_events.to_state IN ATOMIC RPC
-- File: supabase/migration_fix_market_zone_events_to_state.sql
--
-- Purpose:
--   Fixes production 23502 error:
--   null value in column "to_state" of relation "market_zone_events"
--   violates not-null constraint
--
-- Safety Guarantees:
--   * Single atomic transaction (BEGIN ... COMMIT).
--   * Strictly idempotent (CREATE OR REPLACE FUNCTION + privilege re-apply).
--   * Does NOT drop tables, truncate rows, delete records, or reset watchers.
--   * Does NOT weaken, drop, or relax any NOT NULL constraint.
--   * Rejects missing/blank/invalid p_zone.state (removes legacy 'FRESH' default).
--   * Always populates BOTH canonical (previous_state, new_state, price_at_transition)
--     and legacy (from_state, to_state, price) columns when present on
--     public.market_zone_events, with exact actual lifecycle state values.
-- ============================================================================

BEGIN;

-- Verify required tables exist before replacing the RPC
DO $$
BEGIN
  IF to_regclass('public.watchers') IS NULL THEN
    RAISE EXCEPTION 'Required table public.watchers does not exist.';
  END IF;
  IF to_regclass('public.market_zones') IS NULL THEN
    RAISE EXCEPTION 'Required table public.market_zones does not exist.';
  END IF;
  IF to_regclass('public.market_zone_events') IS NULL THEN
    RAISE EXCEPTION 'Required table public.market_zone_events does not exist.';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.upsert_market_zone_atomic(
  p_zone JSONB,
  p_event_key TEXT DEFAULT NULL,
  p_candle_time TIMESTAMPTZ DEFAULT NULL,
  p_price_at_transition NUMERIC DEFAULT NULL,
  p_reason TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_watcher_id UUID;
  v_user_id UUID;
  v_watcher_owner_id UUID;
  v_zone_key TEXT;
  v_direction TEXT;
  v_zone_high NUMERIC(18, 8);
  v_zone_low NUMERIC(18, 8);
  v_raw_state TEXT;
  v_incoming_state TEXT;
  v_incoming_terminal BOOLEAN := false;
  v_incoming_is_terminal_flag BOOLEAN;
  v_evidence JSONB;
  v_existing public.market_zones%ROWTYPE;
  v_saved public.market_zones%ROWTYPE;
  v_had_existing BOOLEAN := false;
  v_existing_terminal BOOLEAN := false;
  v_saved_terminal BOOLEAN := false;
  v_prev_state TEXT := NULL;
  v_event_from_state TEXT := NULL;
  v_event_to_state TEXT := NULL;
  v_event_reason TEXT;
  v_event_key TEXT;
  v_event_row_count INTEGER := 0;
  v_event_inserted BOOLEAN := false;
  v_terminal_blocked BOOLEAN := false;
  v_state_changed BOOLEAN := false;
  v_has_previous_state BOOLEAN := false;
  v_has_new_state BOOLEAN := false;
  v_has_price_at_transition BOOLEAN := false;
  v_has_from_state BOOLEAN := false;
  v_has_to_state BOOLEAN := false;
  v_has_price BOOLEAN := false;
  v_insert_cols TEXT;
  v_insert_vals TEXT;
BEGIN
  IF p_zone IS NULL OR jsonb_typeof(p_zone) <> 'object' THEN
    RAISE EXCEPTION 'p_zone must be a non-null JSON object.';
  END IF;

  v_watcher_id := NULLIF(TRIM(p_zone->>'watcher_id'), '')::UUID;
  v_user_id := NULLIF(TRIM(p_zone->>'user_id'), '')::UUID;
  v_zone_key := NULLIF(TRIM(p_zone->>'zone_key'), '');

  IF v_watcher_id IS NULL OR v_user_id IS NULL OR v_zone_key IS NULL THEN
    RAISE EXCEPTION 'watcher_id, user_id, and zone_key are required for upsert_market_zone_atomic.';
  END IF;

  -- Verify watcher exists and belongs to the supplied user_id (prevents cross-user contamination)
  SELECT w.user_id INTO v_watcher_owner_id
  FROM public.watchers w
  WHERE w.id = v_watcher_id
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Watcher % does not exist.', v_watcher_id;
  END IF;

  IF v_watcher_owner_id IS DISTINCT FROM v_user_id THEN
    RAISE EXCEPTION 'Ownership mismatch: user_id % does not own watcher %.', v_user_id, v_watcher_id;
  END IF;

  v_direction := UPPER(COALESCE(NULLIF(TRIM(p_zone->>'direction'), ''), 'BUY'));
  IF v_direction NOT IN ('BUY', 'SELL') THEN
    RAISE EXCEPTION 'Invalid zone direction: % (expected BUY or SELL).', v_direction;
  END IF;

  IF NULLIF(TRIM(p_zone->>'zone_high'), '') IS NULL OR NULLIF(TRIM(p_zone->>'zone_low'), '') IS NULL THEN
    RAISE EXCEPTION 'zone_high and zone_low are required for upsert_market_zone_atomic.';
  END IF;
  v_zone_high := (p_zone->>'zone_high')::NUMERIC(18, 8);
  v_zone_low := (p_zone->>'zone_low')::NUMERIC(18, 8);
  IF v_zone_high < v_zone_low THEN
    RAISE EXCEPTION 'zone_high (%) must be >= zone_low (%).', v_zone_high, v_zone_low;
  END IF;

  -- Strictly require incoming lifecycle state (never fabricate FRESH)
  v_raw_state := UPPER(NULLIF(TRIM(p_zone->>'state'), ''));
  IF v_raw_state IS NULL THEN
    RAISE EXCEPTION 'zone state is required for upsert_market_zone_atomic and cannot be null or empty (zone_key=%).', v_zone_key;
  END IF;

  -- Normalize recognized aliases to match market-zones-repository.ts
  v_incoming_state := CASE v_raw_state
    WHEN 'MITIGATED' THEN 'FULLY_MITIGATED'
    WHEN 'EXPIRED_WITHOUT_ENTRY' THEN 'EXPIRED'
    WHEN 'ARCHIVED' THEN 'EXPIRED'
    ELSE v_raw_state
  END;

  IF v_incoming_state NOT IN (
    'FRESH','WAITING_FOR_TAP','TOUCHED_MINIMAL','ZONE_TAPPED','AWAITING_REJECTION',
    'PARTIALLY_MITIGATED','CONFIRMED','FULLY_MITIGATED','INVALIDATED','EXPIRED'
  ) THEN
    RAISE EXCEPTION 'Invalid zone state: % (zone_key=%).', v_raw_state, v_zone_key;
  END IF;

  v_incoming_terminal := v_incoming_state IN ('FULLY_MITIGATED', 'INVALIDATED', 'EXPIRED');
  IF p_zone ? 'is_terminal' THEN
    IF jsonb_typeof(p_zone->'is_terminal') = 'boolean' THEN
      v_incoming_is_terminal_flag := (p_zone->>'is_terminal')::BOOLEAN;
    ELSIF NULLIF(TRIM(p_zone->>'is_terminal'), '') IS NOT NULL THEN
      v_incoming_is_terminal_flag := (p_zone->>'is_terminal')::BOOLEAN;
    ELSE
      v_incoming_is_terminal_flag := v_incoming_terminal;
    END IF;
  ELSE
    v_incoming_is_terminal_flag := v_incoming_terminal;
  END IF;

  -- Nested CASE guarantees jsonb_typeof is validated before any array operation
  v_evidence := CASE
    WHEN p_zone ? 'evidence' THEN
      CASE
        WHEN jsonb_typeof(p_zone->'evidence') = 'array' THEN p_zone->'evidence'
        ELSE '[]'::jsonb
      END
    ELSE '[]'::jsonb
  END;

  -- Row-lock existing zone (if present) to eliminate concurrent transition races
  SELECT * INTO v_existing
  FROM public.market_zones
  WHERE watcher_id = v_watcher_id AND zone_key = v_zone_key
  FOR UPDATE;

  IF FOUND THEN
    v_had_existing := true;
    v_prev_state := v_existing.state;
    v_existing_terminal := COALESCE(v_existing.is_terminal, false)
      OR UPPER(TRIM(v_existing.state)) IN ('FULLY_MITIGATED', 'INVALIDATED', 'EXPIRED');
  END IF;

  INSERT INTO public.market_zones (
    watcher_id,
    user_id,
    zone_key,
    symbol,
    timeframe,
    zone_type,
    zone_category,
    zone_sub_type,
    zone_boundary_mode,
    direction,
    zone_high,
    zone_low,
    invalidation_level,
    origin_candle_time,
    displacement_candle_time,
    state,
    first_tap_time,
    last_tap_time,
    tap_count,
    max_wick_penetration_pct,
    max_body_penetration_pct,
    mitigation_pct,
    filled_percentage,
    closed_beyond_midpoint,
    closed_beyond_invalidation,
    htf_aligned,
    htf_trend,
    strategy_eligible,
    strength,
    trade_qualified,
    trade_quality_score,
    trade_block_reason,
    reasoning,
    evidence,
    is_terminal,
    terminal_at,
    terminal_reason
  ) VALUES (
    v_watcher_id,
    v_user_id,
    v_zone_key,
    UPPER(COALESCE(NULLIF(TRIM(p_zone->>'symbol'), ''), 'UNKNOWN')),
    UPPER(COALESCE(NULLIF(TRIM(p_zone->>'timeframe'), ''), 'M5')),
    COALESCE(NULLIF(TRIM(p_zone->>'zone_type'), ''), 'ORDER_BLOCK'),
    COALESCE(NULLIF(TRIM(p_zone->>'zone_category'), ''), 'SUPPLY_DEMAND'),
    NULLIF(TRIM(p_zone->>'zone_sub_type'), ''),
    NULLIF(TRIM(p_zone->>'zone_boundary_mode'), ''),
    v_direction,
    v_zone_high,
    v_zone_low,
    NULLIF(TRIM(p_zone->>'invalidation_level'), '')::NUMERIC(18, 8),
    NULLIF(TRIM(p_zone->>'origin_candle_time'), '')::TIMESTAMPTZ,
    NULLIF(TRIM(p_zone->>'displacement_candle_time'), '')::TIMESTAMPTZ,
    v_incoming_state,
    NULLIF(TRIM(p_zone->>'first_tap_time'), '')::TIMESTAMPTZ,
    NULLIF(TRIM(p_zone->>'last_tap_time'), '')::TIMESTAMPTZ,
    GREATEST(0, COALESCE(NULLIF(TRIM(p_zone->>'tap_count'), '')::INTEGER, 0)),
    LEAST(100, GREATEST(0, COALESCE(NULLIF(TRIM(p_zone->>'max_wick_penetration_pct'), '')::NUMERIC(6, 2), 0))),
    LEAST(100, GREATEST(0, COALESCE(NULLIF(TRIM(p_zone->>'max_body_penetration_pct'), '')::NUMERIC(6, 2), 0))),
    LEAST(100, GREATEST(0, COALESCE(NULLIF(TRIM(p_zone->>'mitigation_pct'), '')::NUMERIC(6, 2), 0))),
    NULLIF(TRIM(p_zone->>'filled_percentage'), '')::NUMERIC(6, 4),
    COALESCE((p_zone->>'closed_beyond_midpoint')::BOOLEAN, false),
    COALESCE((p_zone->>'closed_beyond_invalidation')::BOOLEAN, false),
    COALESCE((p_zone->>'htf_aligned')::BOOLEAN, true),
    NULLIF(TRIM(p_zone->>'htf_trend'), ''),
    COALESCE((p_zone->>'strategy_eligible')::BOOLEAN, true),
    NULLIF(TRIM(p_zone->>'strength'), '')::NUMERIC(6, 2),
    CASE WHEN v_incoming_terminal THEN false ELSE COALESCE((p_zone->>'trade_qualified')::BOOLEAN, false) END,
    NULLIF(TRIM(p_zone->>'trade_quality_score'), '')::NUMERIC(6, 2),
    NULLIF(p_zone->>'trade_block_reason', ''),
    NULLIF(p_zone->>'reasoning', ''),
    v_evidence,
    v_incoming_terminal,
    CASE WHEN v_incoming_terminal THEN COALESCE(NULLIF(TRIM(p_zone->>'terminal_at'), '')::TIMESTAMPTZ, now()) ELSE NULL END,
    CASE WHEN v_incoming_terminal THEN NULLIF(p_zone->>'terminal_reason', '') ELSE NULL END
  )
  ON CONFLICT (watcher_id, zone_key) DO UPDATE SET
    state = EXCLUDED.state,
    invalidation_level = COALESCE(EXCLUDED.invalidation_level, public.market_zones.invalidation_level),
    first_tap_time = EXCLUDED.first_tap_time,
    last_tap_time = EXCLUDED.last_tap_time,
    tap_count = EXCLUDED.tap_count,
    max_wick_penetration_pct = EXCLUDED.max_wick_penetration_pct,
    max_body_penetration_pct = EXCLUDED.max_body_penetration_pct,
    mitigation_pct = EXCLUDED.mitigation_pct,
    filled_percentage = EXCLUDED.filled_percentage,
    closed_beyond_midpoint = EXCLUDED.closed_beyond_midpoint,
    closed_beyond_invalidation = EXCLUDED.closed_beyond_invalidation,
    htf_aligned = EXCLUDED.htf_aligned,
    htf_trend = COALESCE(EXCLUDED.htf_trend, public.market_zones.htf_trend),
    strategy_eligible = EXCLUDED.strategy_eligible,
    strength = COALESCE(EXCLUDED.strength, public.market_zones.strength),
    trade_qualified = EXCLUDED.trade_qualified,
    trade_quality_score = COALESCE(EXCLUDED.trade_quality_score, public.market_zones.trade_quality_score),
    trade_block_reason = EXCLUDED.trade_block_reason,
    reasoning = COALESCE(NULLIF(EXCLUDED.reasoning, ''), public.market_zones.reasoning),
    evidence = CASE
      WHEN jsonb_typeof(EXCLUDED.evidence) = 'array' THEN
        CASE
          WHEN jsonb_array_length(EXCLUDED.evidence) > 0 THEN EXCLUDED.evidence
          ELSE CASE
            WHEN jsonb_typeof(public.market_zones.evidence) = 'array' THEN public.market_zones.evidence
            ELSE '[]'::jsonb
          END
        END
      ELSE CASE
        WHEN jsonb_typeof(public.market_zones.evidence) = 'array' THEN public.market_zones.evidence
        ELSE '[]'::jsonb
      END
    END,
    is_terminal = EXCLUDED.is_terminal,
    terminal_at = EXCLUDED.terminal_at,
    terminal_reason = COALESCE(EXCLUDED.terminal_reason, public.market_zones.terminal_reason)
  RETURNING * INTO v_saved;

  -- Compute outcome strictly from the actual saved DB row (after trigger enforcement)
  v_saved_terminal := COALESCE(v_saved.is_terminal, false)
    OR UPPER(TRIM(v_saved.state)) IN ('FULLY_MITIGATED', 'INVALIDATED', 'EXPIRED');
  v_state_changed := NOT v_had_existing OR (v_prev_state IS DISTINCT FROM v_saved.state);
  v_terminal_blocked := v_had_existing
    AND v_existing_terminal
    AND v_saved_terminal
    AND (
      v_incoming_state IS DISTINCT FROM v_saved.state
      OR NOT v_incoming_terminal
      OR v_incoming_is_terminal_flag IS FALSE
    );

  -- Append transition event only on initial discovery or real state change (deduped by event_key)
  IF v_state_changed THEN
    -- Validate resulting target state explicitly before event insertion (never fabricate FRESH)
    v_event_to_state := UPPER(NULLIF(TRIM(v_saved.state), ''));
    v_event_to_state := CASE v_event_to_state
      WHEN 'MITIGATED' THEN 'FULLY_MITIGATED'
      WHEN 'EXPIRED_WITHOUT_ENTRY' THEN 'EXPIRED'
      WHEN 'ARCHIVED' THEN 'EXPIRED'
      ELSE v_event_to_state
    END;

    IF v_event_to_state IS NULL OR v_event_to_state NOT IN (
      'FRESH','WAITING_FOR_TAP','TOUCHED_MINIMAL','ZONE_TAPPED','AWAITING_REJECTION',
      'PARTIALLY_MITIGATED','CONFIRMED','FULLY_MITIGATED','INVALIDATED','EXPIRED'
    ) THEN
      RAISE EXCEPTION 'Cannot insert market_zone_events row: resulting state (%) is missing or invalid (zone_key=%).', v_saved.state, v_saved.zone_key;
    END IF;

    -- Validate previous state when present (NULL for initial zone discovery)
    IF v_prev_state IS NOT NULL THEN
      v_event_from_state := UPPER(NULLIF(TRIM(v_prev_state), ''));
      v_event_from_state := CASE v_event_from_state
        WHEN 'MITIGATED' THEN 'FULLY_MITIGATED'
        WHEN 'EXPIRED_WITHOUT_ENTRY' THEN 'EXPIRED'
        WHEN 'ARCHIVED' THEN 'EXPIRED'
        ELSE v_event_from_state
      END;
      IF v_event_from_state IS NOT NULL AND v_event_from_state NOT IN (
        'FRESH','WAITING_FOR_TAP','TOUCHED_MINIMAL','ZONE_TAPPED','AWAITING_REJECTION',
        'PARTIALLY_MITIGATED','CONFIRMED','FULLY_MITIGATED','INVALIDATED','EXPIRED'
      ) THEN
        RAISE EXCEPTION 'Cannot insert market_zone_events row: previous state (%) is invalid (zone_key=%).', v_prev_state, v_saved.zone_key;
      END IF;
    ELSE
      v_event_from_state := NULL;
    END IF;

    v_event_key := COALESCE(
      NULLIF(TRIM(p_event_key), ''),
      v_saved.zone_key || '|' || COALESCE(v_event_from_state, 'NONE') || '|' || v_event_to_state || '|' ||
      COALESCE(to_char(p_candle_time AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), '')
    );

    v_event_reason := COALESCE(
      NULLIF(TRIM(p_reason), ''),
      CASE WHEN NOT v_had_existing THEN 'Zone discovered and persisted' ELSE 'Lifecycle state transition' END
    );

    -- Inspect live columns on public.market_zone_events so both canonical and legacy columns
    -- are populated consistently without weakening any NOT NULL constraint.
    SELECT
      EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'market_zone_events' AND column_name = 'previous_state'),
      EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'market_zone_events' AND column_name = 'new_state'),
      EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'market_zone_events' AND column_name = 'price_at_transition'),
      EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'market_zone_events' AND column_name = 'from_state'),
      EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'market_zone_events' AND column_name = 'to_state'),
      EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'market_zone_events' AND column_name = 'price')
    INTO
      v_has_previous_state,
      v_has_new_state,
      v_has_price_at_transition,
      v_has_from_state,
      v_has_to_state,
      v_has_price;

    IF NOT (v_has_new_state OR v_has_to_state) THEN
      RAISE EXCEPTION 'public.market_zone_events is missing both new_state and to_state columns.';
    END IF;

    v_insert_cols := 'zone_id, watcher_id, user_id, candle_time, mitigation_pct, reason, event_key';
    v_insert_vals := '$1, $2, $3, $4, $5, $6, $7';

    IF v_has_previous_state THEN
      v_insert_cols := v_insert_cols || ', previous_state';
      v_insert_vals := v_insert_vals || ', $8';
    END IF;
    IF v_has_new_state THEN
      v_insert_cols := v_insert_cols || ', new_state';
      v_insert_vals := v_insert_vals || ', $9';
    END IF;
    IF v_has_price_at_transition THEN
      v_insert_cols := v_insert_cols || ', price_at_transition';
      v_insert_vals := v_insert_vals || ', $10';
    END IF;
    IF v_has_from_state THEN
      v_insert_cols := v_insert_cols || ', from_state';
      v_insert_vals := v_insert_vals || ', $11';
    END IF;
    IF v_has_to_state THEN
      v_insert_cols := v_insert_cols || ', to_state';
      v_insert_vals := v_insert_vals || ', $12';
    END IF;
    IF v_has_price THEN
      v_insert_cols := v_insert_cols || ', price';
      v_insert_vals := v_insert_vals || ', $13';
    END IF;

    EXECUTE
      'INSERT INTO public.market_zone_events (' || v_insert_cols || ') ' ||
      'VALUES (' || v_insert_vals || ') ' ||
      'ON CONFLICT (zone_id, event_key) DO NOTHING'
    USING
      v_saved.id,
      v_saved.watcher_id,
      v_saved.user_id,
      p_candle_time,
      v_saved.mitigation_pct,
      v_event_reason,
      v_event_key,
      v_event_from_state,
      v_event_to_state,
      p_price_at_transition,
      v_event_from_state,
      v_event_to_state,
      p_price_at_transition;

    GET DIAGNOSTICS v_event_row_count = ROW_COUNT;
    v_event_inserted := v_event_row_count > 0;
  END IF;

  RETURN jsonb_build_object(
    'zone', to_jsonb(v_saved),
    'previous_state', v_prev_state,
    'state_changed', v_state_changed,
    'event_recorded', v_event_inserted,
    'terminal_blocked', v_terminal_blocked
  );
END;
$$;

REVOKE ALL ON FUNCTION public.upsert_market_zone_atomic(JSONB, TEXT, TIMESTAMPTZ, NUMERIC, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.upsert_market_zone_atomic(JSONB, TEXT, TIMESTAMPTZ, NUMERIC, TEXT) TO service_role;

-- ============================================================================
-- PRE-COMMIT VERIFICATION
-- ============================================================================
DO $$
DECLARE
  v_fn_oid OID;
  v_prosecdef BOOLEAN;
  v_proconfig TEXT[];
  v_fn_def TEXT;
  v_to_state_nullable TEXT;
  v_new_state_nullable TEXT;
BEGIN
  SELECT p.oid, p.prosecdef, p.proconfig
  INTO v_fn_oid, v_prosecdef, v_proconfig
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND p.proname = 'upsert_market_zone_atomic'
    AND pg_get_function_identity_arguments(p.oid) = 'p_zone jsonb, p_event_key text, p_candle_time timestamp with time zone, p_price_at_transition numeric, p_reason text';

  IF v_fn_oid IS NULL THEN
    RAISE EXCEPTION 'Verification failed: public.upsert_market_zone_atomic not found.';
  END IF;

  IF NOT v_prosecdef THEN
    RAISE EXCEPTION 'Verification failed: upsert_market_zone_atomic must be SECURITY DEFINER.';
  END IF;

  IF v_proconfig IS NULL OR NOT ('search_path=public' = ANY(v_proconfig)) THEN
    RAISE EXCEPTION 'Verification failed: upsert_market_zone_atomic must set search_path = public.';
  END IF;

  IF has_function_privilege('anon', v_fn_oid, 'EXECUTE')
     OR has_function_privilege('authenticated', v_fn_oid, 'EXECUTE') THEN
    RAISE EXCEPTION 'Verification failed: anon/authenticated must not have EXECUTE on upsert_market_zone_atomic.';
  END IF;

  IF NOT has_function_privilege('service_role', v_fn_oid, 'EXECUTE') THEN
    RAISE EXCEPTION 'Verification failed: service_role must have EXECUTE on upsert_market_zone_atomic.';
  END IF;

  v_fn_def := pg_get_functiondef(v_fn_oid);
  IF v_fn_def LIKE '%COALESCE(NULLIF(TRIM(p_zone->>''state''), ''''), ''FRESH'')%' THEN
    RAISE EXCEPTION 'Verification failed: legacy FRESH fallback still present in upsert_market_zone_atomic.';
  END IF;

  IF position('to_state' in v_fn_def) = 0 OR position('new_state' in v_fn_def) = 0 THEN
    RAISE EXCEPTION 'Verification failed: upsert_market_zone_atomic must handle both to_state and new_state.';
  END IF;

  SELECT is_nullable INTO v_to_state_nullable
  FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = 'market_zone_events' AND column_name = 'to_state';

  SELECT is_nullable INTO v_new_state_nullable
  FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = 'market_zone_events' AND column_name = 'new_state';

  RAISE NOTICE 'Verified upsert_market_zone_atomic (to_state is_nullable=%, new_state is_nullable=%).',
    COALESCE(v_to_state_nullable, 'ABSENT'),
    COALESCE(v_new_state_nullable, 'ABSENT');
END;
$$;

COMMIT;
