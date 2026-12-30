-- ============================================================================
-- GAKS AI — STAGE 2: PERSISTENT MULTI-ZONE STORAGE & ZONE PRESERVATION
-- Corrected, Transactional, Idempotent Upgrade Migration (Supabase SQL Editor)
--
-- GUARANTEES:
--   - Entire migration executes inside a single BEGIN; ... COMMIT; transaction.
--   - Does NOT drop tables, truncate tables, delete records, reset watcher
--     data, or drop legacy columns (from_state, to_state, price).
--   - Preserves public.watchers.zone_data intact for backward compatibility.
--   - Preserves legacy public.market_zone_events rows (IDs, timestamps, zone,
--     watcher, user references) and migrates from_state -> previous_state,
--     to_state -> new_state, price -> price_at_transition where present without
--     overwriting valid values or inventing FRESH defaults.
--   - Never fabricates ownership IDs, zone identities, or event states to force
--     constraints through. If existing rows block any required NOT NULL, FK,
--     UNIQUE, CHECK, or preservation invariant, the pre-COMMIT verification
--     raises an exception with the exact blockers and rolls back atomically.
--   - NOTE ON CASCADE BEHAVIOR: The configured ON DELETE CASCADE foreign keys
--     mean deleting a parent public.market_zones, public.watchers, or auth.users
--     row WILL cascade-delete its child market_zone_events (and market_zones)
--     rows. Audit history is append-only against direct UPDATE and direct
--     DELETE, NOT preserved across parent deletion.
--   - NOT executed automatically — review and run manually in Supabase SQL Editor.
-- ============================================================================

BEGIN;

-- Required for gen_random_uuid() on older Postgres setups (no-op if already present)
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- Transaction-local snapshot for exact pre- vs post-migration preservation checks
CREATE TEMP TABLE _mz_migration_snapshot (
  had_mz BOOLEAN NOT NULL,
  had_mze BOOLEAN NOT NULL,
  pre_mz_rows BIGINT NOT NULL DEFAULT 0,
  pre_mze_rows BIGINT NOT NULL DEFAULT 0,
  pre_watchers_zone_data_nonnull BIGINT NOT NULL DEFAULT 0,
  had_mze_from_state BOOLEAN NOT NULL DEFAULT false,
  had_mze_to_state BOOLEAN NOT NULL DEFAULT false,
  had_mze_price BOOLEAN NOT NULL DEFAULT false,
  pre_legacy_from_state_nonempty BIGINT NOT NULL DEFAULT 0,
  pre_legacy_to_state_nonempty BIGINT NOT NULL DEFAULT 0,
  pre_legacy_to_state_empty BIGINT NOT NULL DEFAULT 0,
  pre_legacy_price_nonnull BIGINT NOT NULL DEFAULT 0,
  pre_empty_to_state_fresh BIGINT NOT NULL DEFAULT 0
) ON COMMIT DROP;

-- ============================================================================
-- PRE-MIGRATION SAFEGUARDS (read-only snapshot; aborts on missing prerequisites)
-- ============================================================================
DO $$
DECLARE
  v_has_watchers BOOLEAN;
  v_has_watchers_id BOOLEAN;
  v_has_watchers_user_id BOOLEAN;
  v_has_watchers_zone_data BOOLEAN;
  v_has_auth_users BOOLEAN;
  v_has_mz BOOLEAN;
  v_has_mze BOOLEAN;
  v_mz_cols INTEGER := 0;
  v_mze_cols INTEGER := 0;
  v_mz_rows BIGINT := 0;
  v_mze_rows BIGINT := 0;
  v_watchers_zd BIGINT := 0;
  v_has_from_state BOOLEAN := false;
  v_has_to_state BOOLEAN := false;
  v_has_price BOOLEAN := false;
  v_from_nonempty BIGINT := 0;
  v_to_nonempty BIGINT := 0;
  v_to_empty BIGINT := 0;
  v_price_nonnull BIGINT := 0;
  v_empty_to_fresh BIGINT := 0;
  v_has_new_state BOOLEAN := false;
BEGIN
  SELECT to_regclass('public.watchers') IS NOT NULL INTO v_has_watchers;
  IF NOT v_has_watchers THEN
    RAISE EXCEPTION 'PRE-CHECK FAILED: public.watchers table does not exist.';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'watchers' AND column_name = 'id'
  ) INTO v_has_watchers_id;
  SELECT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'watchers' AND column_name = 'user_id'
  ) INTO v_has_watchers_user_id;
  SELECT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'watchers' AND column_name = 'zone_data'
  ) INTO v_has_watchers_zone_data;

  IF NOT (v_has_watchers_id AND v_has_watchers_user_id AND v_has_watchers_zone_data) THEN
    RAISE EXCEPTION 'PRE-CHECK FAILED: public.watchers is missing required column(s) (id=% user_id=% zone_data=%).',
      v_has_watchers_id, v_has_watchers_user_id, v_has_watchers_zone_data;
  END IF;

  SELECT to_regclass('auth.users') IS NOT NULL INTO v_has_auth_users;
  IF NOT v_has_auth_users THEN
    RAISE EXCEPTION 'PRE-CHECK FAILED: auth.users table does not exist.';
  END IF;

  EXECUTE 'SELECT count(*) FILTER (WHERE zone_data IS NOT NULL) FROM public.watchers' INTO v_watchers_zd;

  SELECT to_regclass('public.market_zones') IS NOT NULL INTO v_has_mz;
  SELECT to_regclass('public.market_zone_events') IS NOT NULL INTO v_has_mze;

  IF v_has_mz THEN
    SELECT count(*) INTO v_mz_cols
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'market_zones';
    EXECUTE 'SELECT count(*) FROM public.market_zones' INTO v_mz_rows;
    RAISE NOTICE 'PRE-CHECK: public.market_zones exists (% columns, % rows).', v_mz_cols, v_mz_rows;
  ELSE
    RAISE NOTICE 'PRE-CHECK: public.market_zones does not exist yet; it will be created.';
  END IF;

  IF v_has_mze THEN
    SELECT count(*) INTO v_mze_cols
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'market_zone_events';
    EXECUTE 'SELECT count(*) FROM public.market_zone_events' INTO v_mze_rows;

    SELECT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'market_zone_events' AND column_name = 'from_state'
    ) INTO v_has_from_state;
    SELECT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'market_zone_events' AND column_name = 'to_state'
    ) INTO v_has_to_state;
    SELECT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'market_zone_events' AND column_name = 'price'
    ) INTO v_has_price;

    IF v_has_from_state THEN
      EXECUTE 'SELECT count(*) FROM public.market_zone_events WHERE from_state IS NOT NULL AND TRIM(from_state::TEXT) <> ''''' INTO v_from_nonempty;
    END IF;
    IF v_has_to_state THEN
      EXECUTE 'SELECT count(*) FROM public.market_zone_events WHERE to_state IS NOT NULL AND TRIM(to_state::TEXT) <> ''''' INTO v_to_nonempty;
      EXECUTE 'SELECT count(*) FROM public.market_zone_events WHERE to_state IS NULL OR TRIM(to_state::TEXT) = ''''' INTO v_to_empty;
      SELECT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'market_zone_events' AND column_name = 'new_state'
      ) INTO v_has_new_state;
      IF v_has_new_state THEN
        EXECUTE 'SELECT count(*) FROM public.market_zone_events WHERE (to_state IS NULL OR TRIM(to_state::TEXT) = '''') AND new_state = ''FRESH''' INTO v_empty_to_fresh;
      END IF;
    END IF;
    IF v_has_price THEN
      EXECUTE 'SELECT count(*) FROM public.market_zone_events WHERE price IS NOT NULL' INTO v_price_nonnull;
    END IF;

    RAISE NOTICE 'PRE-CHECK: public.market_zone_events exists (% columns, % rows, legacy cols: from_state=% to_state=% price=%).',
      v_mze_cols, v_mze_rows, v_has_from_state, v_has_to_state, v_has_price;
  ELSE
    RAISE NOTICE 'PRE-CHECK: public.market_zone_events does not exist yet; it will be created.';
  END IF;

  INSERT INTO _mz_migration_snapshot (
    had_mz, had_mze, pre_mz_rows, pre_mze_rows, pre_watchers_zone_data_nonnull,
    had_mze_from_state, had_mze_to_state, had_mze_price,
    pre_legacy_from_state_nonempty, pre_legacy_to_state_nonempty,
    pre_legacy_to_state_empty, pre_legacy_price_nonnull, pre_empty_to_state_fresh
  ) VALUES (
    v_has_mz, v_has_mze, v_mz_rows, v_mze_rows, v_watchers_zd,
    v_has_from_state, v_has_to_state, v_has_price,
    v_from_nonempty, v_to_nonempty,
    v_to_empty, v_price_nonnull, v_empty_to_fresh
  );
END $$;

-- ============================================================================
-- 0. PREREQUISITE ADMIN HELPER (matches migration_app_admins.sql & security_hardening)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.app_admins (
  user_id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.app_admins ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can check own admin status" ON public.app_admins;
CREATE POLICY "Users can check own admin status"
  ON public.app_admins
  FOR SELECT
  TO authenticated
  USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "Service role full access on app_admins" ON public.app_admins;
CREATE POLICY "Service role full access on app_admins"
  ON public.app_admins
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

CREATE OR REPLACE FUNCTION public.is_admin()
RETURNS BOOLEAN
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.app_admins
    WHERE user_id = auth.uid()
  );
$$;

REVOKE ALL ON FUNCTION public.is_admin() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_admin() TO authenticated, service_role;

-- ============================================================================
-- 1. TABLE: public.market_zones (Authoritative Multi-Zone Store — 42 Required Columns)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.market_zones (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  watcher_id UUID NOT NULL REFERENCES public.watchers(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  zone_key TEXT NOT NULL,
  symbol TEXT NOT NULL,
  timeframe TEXT NOT NULL,
  zone_type TEXT NOT NULL,
  zone_category TEXT DEFAULT 'SUPPLY_DEMAND',
  zone_sub_type TEXT,
  zone_boundary_mode TEXT,
  direction TEXT NOT NULL,
  zone_high NUMERIC(18, 8) NOT NULL,
  zone_low NUMERIC(18, 8) NOT NULL,
  invalidation_level NUMERIC(18, 8),
  origin_candle_time TIMESTAMPTZ,
  displacement_candle_time TIMESTAMPTZ,
  state TEXT NOT NULL DEFAULT 'FRESH',
  first_tap_time TIMESTAMPTZ,
  last_tap_time TIMESTAMPTZ,
  tap_count INTEGER NOT NULL DEFAULT 0,
  max_wick_penetration_pct NUMERIC(6, 2) NOT NULL DEFAULT 0,
  max_body_penetration_pct NUMERIC(6, 2) NOT NULL DEFAULT 0,
  mitigation_pct NUMERIC(6, 2) NOT NULL DEFAULT 0,
  filled_percentage NUMERIC(6, 4),
  closed_beyond_midpoint BOOLEAN NOT NULL DEFAULT false,
  closed_beyond_invalidation BOOLEAN NOT NULL DEFAULT false,
  htf_aligned BOOLEAN NOT NULL DEFAULT true,
  htf_trend TEXT,
  strategy_eligible BOOLEAN NOT NULL DEFAULT true,
  strength NUMERIC(6, 2),
  trade_qualified BOOLEAN NOT NULL DEFAULT false,
  trade_quality_score NUMERIC(6, 2),
  trade_block_reason TEXT,
  reasoning TEXT,
  evidence JSONB NOT NULL DEFAULT '[]'::jsonb,
  is_terminal BOOLEAN NOT NULL DEFAULT false,
  terminal_at TIMESTAMPTZ,
  terminal_reason TEXT,
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  lifecycle_version INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Upgrade pre-existing public.market_zones with ALL 42 columns required by
-- src/lib/market-zones-repository.ts. Identity, boundary, and state columns are
-- added NULLABLE with NO fabricated defaults so existing rows are never silently
-- populated with invented values. Defaults for future inserts are set separately.
ALTER TABLE public.market_zones
  ADD COLUMN IF NOT EXISTS id UUID,
  ADD COLUMN IF NOT EXISTS watcher_id UUID,
  ADD COLUMN IF NOT EXISTS user_id UUID,
  ADD COLUMN IF NOT EXISTS zone_key TEXT,
  ADD COLUMN IF NOT EXISTS symbol TEXT,
  ADD COLUMN IF NOT EXISTS timeframe TEXT,
  ADD COLUMN IF NOT EXISTS zone_type TEXT,
  ADD COLUMN IF NOT EXISTS zone_category TEXT,
  ADD COLUMN IF NOT EXISTS zone_sub_type TEXT,
  ADD COLUMN IF NOT EXISTS zone_boundary_mode TEXT,
  ADD COLUMN IF NOT EXISTS direction TEXT,
  ADD COLUMN IF NOT EXISTS zone_high NUMERIC(18, 8),
  ADD COLUMN IF NOT EXISTS zone_low NUMERIC(18, 8),
  ADD COLUMN IF NOT EXISTS invalidation_level NUMERIC(18, 8),
  ADD COLUMN IF NOT EXISTS origin_candle_time TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS displacement_candle_time TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS state TEXT,
  ADD COLUMN IF NOT EXISTS first_tap_time TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_tap_time TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS tap_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS max_wick_penetration_pct NUMERIC(6, 2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS max_body_penetration_pct NUMERIC(6, 2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS mitigation_pct NUMERIC(6, 2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS filled_percentage NUMERIC(6, 4),
  ADD COLUMN IF NOT EXISTS closed_beyond_midpoint BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS closed_beyond_invalidation BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS htf_aligned BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS htf_trend TEXT,
  ADD COLUMN IF NOT EXISTS strategy_eligible BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS strength NUMERIC(6, 2),
  ADD COLUMN IF NOT EXISTS trade_qualified BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS trade_quality_score NUMERIC(6, 2),
  ADD COLUMN IF NOT EXISTS trade_block_reason TEXT,
  ADD COLUMN IF NOT EXISTS reasoning TEXT,
  ADD COLUMN IF NOT EXISTS evidence JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS is_terminal BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS terminal_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS terminal_reason TEXT,
  ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS lifecycle_version INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();

-- Set schema defaults for future inserts (does not modify existing rows)
ALTER TABLE public.market_zones
  ALTER COLUMN id SET DEFAULT gen_random_uuid(),
  ALTER COLUMN zone_category SET DEFAULT 'SUPPLY_DEMAND',
  ALTER COLUMN state SET DEFAULT 'FRESH',
  ALTER COLUMN tap_count SET DEFAULT 0,
  ALTER COLUMN max_wick_penetration_pct SET DEFAULT 0,
  ALTER COLUMN max_body_penetration_pct SET DEFAULT 0,
  ALTER COLUMN mitigation_pct SET DEFAULT 0,
  ALTER COLUMN closed_beyond_midpoint SET DEFAULT false,
  ALTER COLUMN closed_beyond_invalidation SET DEFAULT false,
  ALTER COLUMN htf_aligned SET DEFAULT true,
  ALTER COLUMN strategy_eligible SET DEFAULT true,
  ALTER COLUMN trade_qualified SET DEFAULT false,
  ALTER COLUMN evidence SET DEFAULT '[]'::jsonb,
  ALTER COLUMN is_terminal SET DEFAULT false,
  ALTER COLUMN last_seen_at SET DEFAULT now(),
  ALTER COLUMN lifecycle_version SET DEFAULT 1,
  ALTER COLUMN created_at SET DEFAULT now(),
  ALTER COLUMN updated_at SET DEFAULT now();

-- Non-destructive consistency repair ONLY for existing rows whose state is already
-- explicitly terminal (does not alter state, identity, ownership, or non-terminal rows).
UPDATE public.market_zones
SET
  is_terminal = true,
  terminal_at = COALESCE(terminal_at, updated_at, now()),
  trade_qualified = false
WHERE state IS NOT NULL
  AND UPPER(TRIM(state)) IN ('FULLY_MITIGATED', 'INVALIDATED', 'EXPIRED')
  AND (is_terminal IS DISTINCT FROM true OR trade_qualified IS DISTINCT FROM false);

-- Tighten NOT NULL on all required public.market_zones columns ONLY when zero NULLs exist
-- (never fabricates missing IDs, ownership, boundaries, or states).
DO $$
DECLARE
  v_col TEXT;
  v_null_count BIGINT;
  v_blank_count BIGINT;
  v_required_not_null TEXT[] := ARRAY[
    'id','watcher_id','user_id','zone_key','symbol','timeframe','zone_type',
    'direction','zone_high','zone_low','state','tap_count',
    'max_wick_penetration_pct','max_body_penetration_pct','mitigation_pct',
    'closed_beyond_midpoint','closed_beyond_invalidation','htf_aligned',
    'strategy_eligible','trade_qualified','evidence','is_terminal',
    'last_seen_at','lifecycle_version','created_at','updated_at'
  ];
  v_required_nonblank TEXT[] := ARRAY[
    'zone_key','symbol','timeframe','zone_type','direction','state'
  ];
BEGIN
  FOREACH v_col IN ARRAY v_required_not_null LOOP
    EXECUTE format('SELECT count(*) FROM public.market_zones WHERE %I IS NULL', v_col)
      INTO v_null_count;
    IF v_null_count = 0 THEN
      EXECUTE format('ALTER TABLE public.market_zones ALTER COLUMN %I SET NOT NULL', v_col);
    ELSE
      RAISE NOTICE 'BLOCKER: public.market_zones.% has % NULL row(s); NOT NULL skipped.', v_col, v_null_count;
    END IF;
  END LOOP;

  FOREACH v_col IN ARRAY v_required_nonblank LOOP
    EXECUTE format('SELECT count(*) FROM public.market_zones WHERE %I IS NOT NULL AND TRIM(%I::TEXT) = ''''', v_col, v_col)
      INTO v_blank_count;
    IF v_blank_count > 0 THEN
      RAISE NOTICE 'BLOCKER: public.market_zones.% has % blank/whitespace row(s).', v_col, v_blank_count;
    END IF;
  END LOOP;
END $$;

-- Ensure PK, FKs (with ON DELETE CASCADE), UNIQUE, and CHECK constraints on public.market_zones
DO $$
DECLARE
  v_fk_name TEXT;
  v_fk_deltype CHAR;
  v_fk_validated BOOLEAN;
  v_has_uq BOOLEAN;
  v_dups BIGINT;
  v_c RECORD;
BEGIN
  -- Primary key (only if absent)
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.market_zones'::regclass AND contype = 'p'
  ) THEN
    IF NOT EXISTS (SELECT 1 FROM public.market_zones WHERE id IS NULL)
       AND NOT EXISTS (SELECT 1 FROM public.market_zones GROUP BY id HAVING count(*) > 1) THEN
      ALTER TABLE public.market_zones ADD CONSTRAINT market_zones_pkey PRIMARY KEY (id);
    ELSE
      RAISE NOTICE 'BLOCKER: market_zones_pkey skipped (NULL or duplicate id values exist).';
    END IF;
  END IF;

  -- FK: watcher_id -> public.watchers(id) ON DELETE CASCADE
  SELECT c.conname, c.confdeltype, c.convalidated
  INTO v_fk_name, v_fk_deltype, v_fk_validated
  FROM pg_constraint c
  JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
  WHERE c.conrelid = 'public.market_zones'::regclass
    AND c.contype = 'f'
    AND c.confrelid = 'public.watchers'::regclass
    AND a.attname = 'watcher_id'
  LIMIT 1;

  IF v_fk_name IS NULL THEN
    ALTER TABLE public.market_zones
      ADD CONSTRAINT fk_market_zones_watcher_id
      FOREIGN KEY (watcher_id) REFERENCES public.watchers(id) ON DELETE CASCADE NOT VALID;
    BEGIN
      ALTER TABLE public.market_zones VALIDATE CONSTRAINT fk_market_zones_watcher_id;
    EXCEPTION WHEN foreign_key_violation THEN
      RAISE NOTICE 'BLOCKER: fk_market_zones_watcher_id could not be validated (orphaned watcher_id rows exist).';
    END;
  ELSIF v_fk_deltype <> 'c' THEN
    EXECUTE format('ALTER TABLE public.market_zones DROP CONSTRAINT %I', v_fk_name);
    ALTER TABLE public.market_zones
      ADD CONSTRAINT fk_market_zones_watcher_id
      FOREIGN KEY (watcher_id) REFERENCES public.watchers(id) ON DELETE CASCADE NOT VALID;
    BEGIN
      ALTER TABLE public.market_zones VALIDATE CONSTRAINT fk_market_zones_watcher_id;
    EXCEPTION WHEN foreign_key_violation THEN
      RAISE NOTICE 'BLOCKER: fk_market_zones_watcher_id recreated with ON DELETE CASCADE but could not be validated.';
    END;
  ELSIF NOT v_fk_validated THEN
    BEGIN
      EXECUTE format('ALTER TABLE public.market_zones VALIDATE CONSTRAINT %I', v_fk_name);
    EXCEPTION WHEN foreign_key_violation THEN
      RAISE NOTICE 'BLOCKER: % remains NOT VALID (orphaned watcher_id rows exist).', v_fk_name;
    END;
  END IF;

  -- FK: user_id -> auth.users(id) ON DELETE CASCADE
  v_fk_name := NULL;
  v_fk_deltype := NULL;
  v_fk_validated := NULL;
  SELECT c.conname, c.confdeltype, c.convalidated
  INTO v_fk_name, v_fk_deltype, v_fk_validated
  FROM pg_constraint c
  JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
  WHERE c.conrelid = 'public.market_zones'::regclass
    AND c.contype = 'f'
    AND c.confrelid = 'auth.users'::regclass
    AND a.attname = 'user_id'
  LIMIT 1;

  IF v_fk_name IS NULL THEN
    ALTER TABLE public.market_zones
      ADD CONSTRAINT fk_market_zones_user_id
      FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE NOT VALID;
    BEGIN
      ALTER TABLE public.market_zones VALIDATE CONSTRAINT fk_market_zones_user_id;
    EXCEPTION WHEN foreign_key_violation THEN
      RAISE NOTICE 'BLOCKER: fk_market_zones_user_id could not be validated (orphaned user_id rows exist).';
    END;
  ELSIF v_fk_deltype <> 'c' THEN
    EXECUTE format('ALTER TABLE public.market_zones DROP CONSTRAINT %I', v_fk_name);
    ALTER TABLE public.market_zones
      ADD CONSTRAINT fk_market_zones_user_id
      FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE NOT VALID;
    BEGIN
      ALTER TABLE public.market_zones VALIDATE CONSTRAINT fk_market_zones_user_id;
    EXCEPTION WHEN foreign_key_violation THEN
      RAISE NOTICE 'BLOCKER: fk_market_zones_user_id recreated with ON DELETE CASCADE but could not be validated.';
    END;
  ELSIF NOT v_fk_validated THEN
    BEGIN
      EXECUTE format('ALTER TABLE public.market_zones VALIDATE CONSTRAINT %I', v_fk_name);
    EXCEPTION WHEN foreign_key_violation THEN
      RAISE NOTICE 'BLOCKER: % remains NOT VALID (orphaned user_id rows exist).', v_fk_name;
    END;
  END IF;

  -- UNIQUE (watcher_id, zone_key) — required for ON CONFLICT (watcher_id, zone_key)
  SELECT EXISTS (
    SELECT 1
    FROM pg_constraint c
    WHERE c.conrelid = 'public.market_zones'::regclass
      AND c.contype = 'u'
      AND (
        SELECT array_agg(a.attname::TEXT ORDER BY a.attname::TEXT)
        FROM unnest(c.conkey) k
        JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k
      ) = ARRAY['watcher_id', 'zone_key']
  ) INTO v_has_uq;

  IF NOT v_has_uq THEN
    SELECT count(*) INTO v_dups
    FROM (
      SELECT watcher_id, zone_key
      FROM public.market_zones
      GROUP BY watcher_id, zone_key
      HAVING count(*) > 1
    ) d;
    IF v_dups = 0 THEN
      ALTER TABLE public.market_zones
        ADD CONSTRAINT uq_market_zones_watcher_key UNIQUE (watcher_id, zone_key);
    ELSE
      RAISE NOTICE 'BLOCKER: uq_market_zones_watcher_key skipped (% duplicate (watcher_id, zone_key) group(s) exist).', v_dups;
    END IF;
  END IF;

  -- CHECK constraints (added NOT VALID then validated; final pre-COMMIT check requires convalidated = true)
  FOR v_c IN
    SELECT * FROM (VALUES
      ('chk_market_zones_zone_key_nonempty', 'NULLIF(TRIM(zone_key), '''') IS NOT NULL'),
      ('chk_market_zones_direction', 'direction IN (''BUY'', ''SELL'')'),
      ('chk_market_zones_state', 'state IN (''FRESH'',''WAITING_FOR_TAP'',''TOUCHED_MINIMAL'',''ZONE_TAPPED'',''AWAITING_REJECTION'',''PARTIALLY_MITIGATED'',''CONFIRMED'',''FULLY_MITIGATED'',''INVALIDATED'',''EXPIRED'')'),
      ('chk_market_zones_bounds', 'zone_high >= zone_low'),
      ('chk_market_zones_tap_count', 'tap_count >= 0'),
      ('chk_market_zones_wick_pct', 'max_wick_penetration_pct >= 0 AND max_wick_penetration_pct <= 100'),
      ('chk_market_zones_body_pct', 'max_body_penetration_pct >= 0 AND max_body_penetration_pct <= 100'),
      ('chk_market_zones_mit_pct', 'mitigation_pct >= 0 AND mitigation_pct <= 100'),
      ('chk_market_zones_filled_pct', 'filled_percentage IS NULL OR (filled_percentage >= 0 AND filled_percentage <= 1)'),
      ('chk_market_zones_evidence_array', 'jsonb_typeof(evidence) = ''array'''),
      ('chk_market_zones_terminal_consistency', '(state IN (''FULLY_MITIGATED'',''INVALIDATED'',''EXPIRED'') AND is_terminal = true AND trade_qualified = false) OR (state NOT IN (''FULLY_MITIGATED'',''INVALIDATED'',''EXPIRED'') AND is_terminal = false)')
    ) AS t(cname, expr)
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conrelid = 'public.market_zones'::regclass AND conname = v_c.cname
    ) THEN
      EXECUTE format('ALTER TABLE public.market_zones ADD CONSTRAINT %I CHECK (%s) NOT VALID', v_c.cname, v_c.expr);
    END IF;
    BEGIN
      EXECUTE format('ALTER TABLE public.market_zones VALIDATE CONSTRAINT %I', v_c.cname);
    EXCEPTION WHEN check_violation THEN
      RAISE NOTICE 'BLOCKER: constraint % remains NOT VALID due to pre-existing row(s).', v_c.cname;
    END;
  END LOOP;
END $$;

-- Indexes
CREATE INDEX IF NOT EXISTS idx_market_zones_watcher_state
  ON public.market_zones (watcher_id, state);
CREATE INDEX IF NOT EXISTS idx_market_zones_symbol_timeframe
  ON public.market_zones (symbol, timeframe);
CREATE INDEX IF NOT EXISTS idx_market_zones_origin_time
  ON public.market_zones (origin_candle_time DESC);
CREATE INDEX IF NOT EXISTS idx_market_zones_user_watcher
  ON public.market_zones (user_id, watcher_id);
CREATE INDEX IF NOT EXISTS idx_market_zones_active_lookup
  ON public.market_zones (watcher_id, is_terminal, updated_at DESC);

COMMENT ON TABLE public.market_zones IS 'Authoritative persistent multi-zone lifecycle store for Gaks AI watchers. Survives primary zone replacement and serverless restarts. Rows cascade-delete when their parent watcher or auth.users row is deleted.';
COMMENT ON COLUMN public.market_zones.zone_key IS 'Deterministic zone identity derived from symbol, timeframe, direction, zone_type, and origin_candle_time.';
COMMENT ON COLUMN public.market_zones.is_terminal IS 'True when state is FULLY_MITIGATED, INVALIDATED, or EXPIRED. Enforced irreversible by database trigger.';

-- ============================================================================
-- 2. TABLE: public.market_zone_events (Append-Only Audit History — 12 Required Columns)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.market_zone_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  zone_id UUID NOT NULL REFERENCES public.market_zones(id) ON DELETE CASCADE,
  watcher_id UUID NOT NULL REFERENCES public.watchers(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  previous_state TEXT,
  new_state TEXT NOT NULL,
  candle_time TIMESTAMPTZ,
  price_at_transition NUMERIC(18, 8),
  mitigation_pct NUMERIC(6, 2),
  reason TEXT NOT NULL,
  event_key TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Upgrade pre-existing public.market_zone_events with ALL 12 required columns.
-- IMPORTANT: Added NULLABLE with NO default so historical rows are NEVER silently
-- converted into 'FRESH' or overwritten with fabricated reasons/timestamps/IDs.
ALTER TABLE public.market_zone_events
  ADD COLUMN IF NOT EXISTS id UUID,
  ADD COLUMN IF NOT EXISTS zone_id UUID,
  ADD COLUMN IF NOT EXISTS watcher_id UUID,
  ADD COLUMN IF NOT EXISTS user_id UUID,
  ADD COLUMN IF NOT EXISTS previous_state TEXT,
  ADD COLUMN IF NOT EXISTS new_state TEXT,
  ADD COLUMN IF NOT EXISTS candle_time TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS price_at_transition NUMERIC(18, 8),
  ADD COLUMN IF NOT EXISTS mitigation_pct NUMERIC(6, 2),
  ADD COLUMN IF NOT EXISTS reason TEXT,
  ADD COLUMN IF NOT EXISTS event_key TEXT,
  ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ;

-- Preserve legacy event data: migrate from_state -> previous_state,
-- to_state -> new_state, and price -> price_at_transition ONLY where the target
-- column is NULL/blank. Existing valid values and legacy columns are preserved.
DO $$
DECLARE
  v_has_from_state BOOLEAN;
  v_has_to_state BOOLEAN;
  v_has_price BOOLEAN;
  v_price_type TEXT;
  v_unparseable_price BIGINT := 0;
  v_migrated_from BIGINT := 0;
  v_migrated_to BIGINT := 0;
  v_migrated_price BIGINT := 0;
  v_backfilled_keys BIGINT := 0;
BEGIN
  SELECT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'market_zone_events' AND column_name = 'from_state'
  ) INTO v_has_from_state;

  SELECT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'market_zone_events' AND column_name = 'to_state'
  ) INTO v_has_to_state;

  SELECT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'market_zone_events' AND column_name = 'price'
  ) INTO v_has_price;

  -- Legacy from_state -> previous_state (never overwrites non-empty previous_state)
  IF v_has_from_state THEN
    EXECUTE $sql$
      UPDATE public.market_zone_events
      SET previous_state = CASE UPPER(TRIM(from_state::TEXT))
        WHEN 'MITIGATED' THEN 'FULLY_MITIGATED'
        WHEN 'EXPIRED_WITHOUT_ENTRY' THEN 'EXPIRED'
        WHEN 'ARCHIVED' THEN 'EXPIRED'
        WHEN 'FRESH' THEN 'FRESH'
        WHEN 'WAITING_FOR_TAP' THEN 'WAITING_FOR_TAP'
        WHEN 'TOUCHED_MINIMAL' THEN 'TOUCHED_MINIMAL'
        WHEN 'ZONE_TAPPED' THEN 'ZONE_TAPPED'
        WHEN 'AWAITING_REJECTION' THEN 'AWAITING_REJECTION'
        WHEN 'PARTIALLY_MITIGATED' THEN 'PARTIALLY_MITIGATED'
        WHEN 'CONFIRMED' THEN 'CONFIRMED'
        WHEN 'FULLY_MITIGATED' THEN 'FULLY_MITIGATED'
        WHEN 'INVALIDATED' THEN 'INVALIDATED'
        WHEN 'EXPIRED' THEN 'EXPIRED'
        ELSE TRIM(from_state::TEXT)
      END
      WHERE (previous_state IS NULL OR TRIM(previous_state) = '')
        AND from_state IS NOT NULL
        AND TRIM(from_state::TEXT) <> ''
    $sql$;
    GET DIAGNOSTICS v_migrated_from = ROW_COUNT;
    RAISE NOTICE 'LEGACY MIGRATION: copied from_state -> previous_state for % row(s).', v_migrated_from;
  END IF;

  -- Legacy to_state -> new_state (never overwrites non-empty new_state; never coerces unknown/blank to FRESH)
  IF v_has_to_state THEN
    EXECUTE $sql$
      UPDATE public.market_zone_events
      SET new_state = CASE UPPER(TRIM(to_state::TEXT))
        WHEN 'MITIGATED' THEN 'FULLY_MITIGATED'
        WHEN 'EXPIRED_WITHOUT_ENTRY' THEN 'EXPIRED'
        WHEN 'ARCHIVED' THEN 'EXPIRED'
        WHEN 'FRESH' THEN 'FRESH'
        WHEN 'WAITING_FOR_TAP' THEN 'WAITING_FOR_TAP'
        WHEN 'TOUCHED_MINIMAL' THEN 'TOUCHED_MINIMAL'
        WHEN 'ZONE_TAPPED' THEN 'ZONE_TAPPED'
        WHEN 'AWAITING_REJECTION' THEN 'AWAITING_REJECTION'
        WHEN 'PARTIALLY_MITIGATED' THEN 'PARTIALLY_MITIGATED'
        WHEN 'CONFIRMED' THEN 'CONFIRMED'
        WHEN 'FULLY_MITIGATED' THEN 'FULLY_MITIGATED'
        WHEN 'INVALIDATED' THEN 'INVALIDATED'
        WHEN 'EXPIRED' THEN 'EXPIRED'
        ELSE TRIM(to_state::TEXT)
      END
      WHERE (new_state IS NULL OR TRIM(new_state) = '')
        AND to_state IS NOT NULL
        AND TRIM(to_state::TEXT) <> ''
    $sql$;
    GET DIAGNOSTICS v_migrated_to = ROW_COUNT;
    RAISE NOTICE 'LEGACY MIGRATION: copied to_state -> new_state for % row(s).', v_migrated_to;
  END IF;

  -- Legacy price -> price_at_transition (type-safe; never overwrites non-null price_at_transition)
  IF v_has_price THEN
    SELECT data_type INTO v_price_type
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'market_zone_events' AND column_name = 'price';

    IF v_price_type IN ('numeric', 'decimal', 'real', 'double precision', 'smallint', 'integer', 'bigint') THEN
      EXECUTE $sql$
        UPDATE public.market_zone_events
        SET price_at_transition = price::NUMERIC(18, 8)
        WHERE price_at_transition IS NULL
          AND price IS NOT NULL
      $sql$;
      GET DIAGNOSTICS v_migrated_price = ROW_COUNT;
    ELSE
      EXECUTE $sql$
        SELECT count(*)
        FROM public.market_zone_events
        WHERE price_at_transition IS NULL
          AND price IS NOT NULL
          AND TRIM(price::TEXT) <> ''
          AND TRIM(price::TEXT) !~ '^[+-]?([0-9]+(\.[0-9]*)?|\.[0-9]+)([eE][+-]?[0-9]+)?$'
      $sql$ INTO v_unparseable_price;

      IF v_unparseable_price > 0 THEN
        RAISE NOTICE 'BLOCKER: % legacy market_zone_events row(s) have non-numeric price values.', v_unparseable_price;
      END IF;

      EXECUTE $sql$
        UPDATE public.market_zone_events
        SET price_at_transition = TRIM(price::TEXT)::NUMERIC(18, 8)
        WHERE price_at_transition IS NULL
          AND price IS NOT NULL
          AND TRIM(price::TEXT) ~ '^[+-]?([0-9]+(\.[0-9]*)?|\.[0-9]+)([eE][+-]?[0-9]+)?$'
      $sql$;
      GET DIAGNOSTICS v_migrated_price = ROW_COUNT;
    END IF;
    RAISE NOTICE 'LEGACY MIGRATION: copied price -> price_at_transition for % row(s).', v_migrated_price;
  END IF;

  -- Deterministic event_key backfill ONLY for legacy rows missing event_key,
  -- derived strictly from the event row's own existing UUID id (never overwrites
  -- existing keys and never fabricates zone_id/watcher_id/user_id/state).
  UPDATE public.market_zone_events e
  SET event_key = 'legacy:' || e.id::TEXT
  WHERE (e.event_key IS NULL OR TRIM(e.event_key) = '')
    AND e.id IS NOT NULL
    AND e.zone_id IS NOT NULL
    AND NOT EXISTS (
      SELECT 1 FROM public.market_zone_events dup
      WHERE dup.zone_id = e.zone_id
        AND dup.event_key = 'legacy:' || e.id::TEXT
    );
  GET DIAGNOSTICS v_backfilled_keys = ROW_COUNT;
  IF v_backfilled_keys > 0 THEN
    RAISE NOTICE 'LEGACY MIGRATION: assigned deterministic legacy event_key (legacy:<id>) to % row(s).', v_backfilled_keys;
  END IF;
END $$;

-- Set schema defaults for future inserts only (existing rows remain untouched)
ALTER TABLE public.market_zone_events
  ALTER COLUMN id SET DEFAULT gen_random_uuid(),
  ALTER COLUMN created_at SET DEFAULT now();

-- Tighten NOT NULL on all required public.market_zone_events columns ONLY when zero NULLs exist
DO $$
DECLARE
  v_col TEXT;
  v_null_count BIGINT;
  v_blank_count BIGINT;
  v_required_not_null TEXT[] := ARRAY[
    'id','zone_id','watcher_id','user_id','new_state','reason','event_key','created_at'
  ];
  v_required_nonblank TEXT[] := ARRAY[
    'new_state','reason','event_key'
  ];
BEGIN
  FOREACH v_col IN ARRAY v_required_not_null LOOP
    EXECUTE format('SELECT count(*) FROM public.market_zone_events WHERE %I IS NULL', v_col)
      INTO v_null_count;
    IF v_null_count = 0 THEN
      EXECUTE format('ALTER TABLE public.market_zone_events ALTER COLUMN %I SET NOT NULL', v_col);
    ELSE
      RAISE NOTICE 'BLOCKER: public.market_zone_events.% has % NULL row(s); NOT NULL skipped.', v_col, v_null_count;
    END IF;
  END LOOP;

  FOREACH v_col IN ARRAY v_required_nonblank LOOP
    EXECUTE format('SELECT count(*) FROM public.market_zone_events WHERE %I IS NOT NULL AND TRIM(%I::TEXT) = ''''', v_col, v_col)
      INTO v_blank_count;
    IF v_blank_count > 0 THEN
      RAISE NOTICE 'BLOCKER: public.market_zone_events.% has % blank/whitespace row(s).', v_col, v_blank_count;
    END IF;
  END LOOP;
END $$;

-- Ensure PK, FKs (with ON DELETE CASCADE), UNIQUE, and CHECK constraints on public.market_zone_events
DO $$
DECLARE
  v_fk_name TEXT;
  v_fk_deltype CHAR;
  v_fk_validated BOOLEAN;
  v_has_uq BOOLEAN;
  v_dups BIGINT;
  v_c RECORD;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.market_zone_events'::regclass AND contype = 'p'
  ) THEN
    IF NOT EXISTS (SELECT 1 FROM public.market_zone_events WHERE id IS NULL)
       AND NOT EXISTS (SELECT 1 FROM public.market_zone_events GROUP BY id HAVING count(*) > 1) THEN
      ALTER TABLE public.market_zone_events ADD CONSTRAINT market_zone_events_pkey PRIMARY KEY (id);
    ELSE
      RAISE NOTICE 'BLOCKER: market_zone_events_pkey skipped (NULL or duplicate id values exist).';
    END IF;
  END IF;

  -- FK: zone_id -> public.market_zones(id) ON DELETE CASCADE
  SELECT c.conname, c.confdeltype, c.convalidated
  INTO v_fk_name, v_fk_deltype, v_fk_validated
  FROM pg_constraint c
  JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
  WHERE c.conrelid = 'public.market_zone_events'::regclass
    AND c.contype = 'f'
    AND c.confrelid = 'public.market_zones'::regclass
    AND a.attname = 'zone_id'
  LIMIT 1;

  IF v_fk_name IS NULL THEN
    ALTER TABLE public.market_zone_events
      ADD CONSTRAINT fk_market_zone_events_zone_id
      FOREIGN KEY (zone_id) REFERENCES public.market_zones(id) ON DELETE CASCADE NOT VALID;
    BEGIN
      ALTER TABLE public.market_zone_events VALIDATE CONSTRAINT fk_market_zone_events_zone_id;
    EXCEPTION WHEN foreign_key_violation THEN
      RAISE NOTICE 'BLOCKER: fk_market_zone_events_zone_id could not be validated (orphaned zone_id rows exist).';
    END;
  ELSIF v_fk_deltype <> 'c' THEN
    EXECUTE format('ALTER TABLE public.market_zone_events DROP CONSTRAINT %I', v_fk_name);
    ALTER TABLE public.market_zone_events
      ADD CONSTRAINT fk_market_zone_events_zone_id
      FOREIGN KEY (zone_id) REFERENCES public.market_zones(id) ON DELETE CASCADE NOT VALID;
    BEGIN
      ALTER TABLE public.market_zone_events VALIDATE CONSTRAINT fk_market_zone_events_zone_id;
    EXCEPTION WHEN foreign_key_violation THEN
      RAISE NOTICE 'BLOCKER: fk_market_zone_events_zone_id recreated with ON DELETE CASCADE but could not be validated.';
    END;
  ELSIF NOT v_fk_validated THEN
    BEGIN
      EXECUTE format('ALTER TABLE public.market_zone_events VALIDATE CONSTRAINT %I', v_fk_name);
    EXCEPTION WHEN foreign_key_violation THEN
      RAISE NOTICE 'BLOCKER: % remains NOT VALID (orphaned zone_id rows exist).', v_fk_name;
    END;
  END IF;

  -- FK: watcher_id -> public.watchers(id) ON DELETE CASCADE
  v_fk_name := NULL;
  v_fk_deltype := NULL;
  v_fk_validated := NULL;
  SELECT c.conname, c.confdeltype, c.convalidated
  INTO v_fk_name, v_fk_deltype, v_fk_validated
  FROM pg_constraint c
  JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
  WHERE c.conrelid = 'public.market_zone_events'::regclass
    AND c.contype = 'f'
    AND c.confrelid = 'public.watchers'::regclass
    AND a.attname = 'watcher_id'
  LIMIT 1;

  IF v_fk_name IS NULL THEN
    ALTER TABLE public.market_zone_events
      ADD CONSTRAINT fk_market_zone_events_watcher_id
      FOREIGN KEY (watcher_id) REFERENCES public.watchers(id) ON DELETE CASCADE NOT VALID;
    BEGIN
      ALTER TABLE public.market_zone_events VALIDATE CONSTRAINT fk_market_zone_events_watcher_id;
    EXCEPTION WHEN foreign_key_violation THEN
      RAISE NOTICE 'BLOCKER: fk_market_zone_events_watcher_id could not be validated (orphaned watcher_id rows exist).';
    END;
  ELSIF v_fk_deltype <> 'c' THEN
    EXECUTE format('ALTER TABLE public.market_zone_events DROP CONSTRAINT %I', v_fk_name);
    ALTER TABLE public.market_zone_events
      ADD CONSTRAINT fk_market_zone_events_watcher_id
      FOREIGN KEY (watcher_id) REFERENCES public.watchers(id) ON DELETE CASCADE NOT VALID;
    BEGIN
      ALTER TABLE public.market_zone_events VALIDATE CONSTRAINT fk_market_zone_events_watcher_id;
    EXCEPTION WHEN foreign_key_violation THEN
      RAISE NOTICE 'BLOCKER: fk_market_zone_events_watcher_id recreated with ON DELETE CASCADE but could not be validated.';
    END;
  ELSIF NOT v_fk_validated THEN
    BEGIN
      EXECUTE format('ALTER TABLE public.market_zone_events VALIDATE CONSTRAINT %I', v_fk_name);
    EXCEPTION WHEN foreign_key_violation THEN
      RAISE NOTICE 'BLOCKER: % remains NOT VALID (orphaned watcher_id rows exist).', v_fk_name;
    END;
  END IF;

  -- FK: user_id -> auth.users(id) ON DELETE CASCADE
  v_fk_name := NULL;
  v_fk_deltype := NULL;
  v_fk_validated := NULL;
  SELECT c.conname, c.confdeltype, c.convalidated
  INTO v_fk_name, v_fk_deltype, v_fk_validated
  FROM pg_constraint c
  JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
  WHERE c.conrelid = 'public.market_zone_events'::regclass
    AND c.contype = 'f'
    AND c.confrelid = 'auth.users'::regclass
    AND a.attname = 'user_id'
  LIMIT 1;

  IF v_fk_name IS NULL THEN
    ALTER TABLE public.market_zone_events
      ADD CONSTRAINT fk_market_zone_events_user_id
      FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE NOT VALID;
    BEGIN
      ALTER TABLE public.market_zone_events VALIDATE CONSTRAINT fk_market_zone_events_user_id;
    EXCEPTION WHEN foreign_key_violation THEN
      RAISE NOTICE 'BLOCKER: fk_market_zone_events_user_id could not be validated (orphaned user_id rows exist).';
    END;
  ELSIF v_fk_deltype <> 'c' THEN
    EXECUTE format('ALTER TABLE public.market_zone_events DROP CONSTRAINT %I', v_fk_name);
    ALTER TABLE public.market_zone_events
      ADD CONSTRAINT fk_market_zone_events_user_id
      FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE NOT VALID;
    BEGIN
      ALTER TABLE public.market_zone_events VALIDATE CONSTRAINT fk_market_zone_events_user_id;
    EXCEPTION WHEN foreign_key_violation THEN
      RAISE NOTICE 'BLOCKER: fk_market_zone_events_user_id recreated with ON DELETE CASCADE but could not be validated.';
    END;
  ELSIF NOT v_fk_validated THEN
    BEGIN
      EXECUTE format('ALTER TABLE public.market_zone_events VALIDATE CONSTRAINT %I', v_fk_name);
    EXCEPTION WHEN foreign_key_violation THEN
      RAISE NOTICE 'BLOCKER: % remains NOT VALID (orphaned user_id rows exist).', v_fk_name;
    END;
  END IF;

  -- UNIQUE (zone_id, event_key) — required for deduplicated ON CONFLICT inserts
  SELECT EXISTS (
    SELECT 1
    FROM pg_constraint c
    WHERE c.conrelid = 'public.market_zone_events'::regclass
      AND c.contype = 'u'
      AND (
        SELECT array_agg(a.attname::TEXT ORDER BY a.attname::TEXT)
        FROM unnest(c.conkey) k
        JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k
      ) = ARRAY['event_key', 'zone_id']
  ) INTO v_has_uq;

  IF NOT v_has_uq THEN
    SELECT count(*) INTO v_dups
    FROM (
      SELECT zone_id, event_key
      FROM public.market_zone_events
      GROUP BY zone_id, event_key
      HAVING count(*) > 1
    ) d;
    IF v_dups = 0 THEN
      ALTER TABLE public.market_zone_events
        ADD CONSTRAINT uq_market_zone_events_key UNIQUE (zone_id, event_key);
    ELSE
      RAISE NOTICE 'BLOCKER: uq_market_zone_events_key skipped (% duplicate (zone_id, event_key) group(s) exist).', v_dups;
    END IF;
  END IF;

  -- CHECK constraints (added NOT VALID then validated; pre-COMMIT check requires convalidated = true)
  FOR v_c IN
    SELECT * FROM (VALUES
      ('chk_market_zone_events_event_key_nonempty', 'NULLIF(TRIM(event_key), '''') IS NOT NULL'),
      ('chk_market_zone_events_reason_nonempty', 'NULLIF(TRIM(reason), '''') IS NOT NULL'),
      ('chk_market_zone_events_new_state', 'new_state IN (''FRESH'',''WAITING_FOR_TAP'',''TOUCHED_MINIMAL'',''ZONE_TAPPED'',''AWAITING_REJECTION'',''PARTIALLY_MITIGATED'',''CONFIRMED'',''FULLY_MITIGATED'',''INVALIDATED'',''EXPIRED'')')
    ) AS t(cname, expr)
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conrelid = 'public.market_zone_events'::regclass AND conname = v_c.cname
    ) THEN
      EXECUTE format('ALTER TABLE public.market_zone_events ADD CONSTRAINT %I CHECK (%s) NOT VALID', v_c.cname, v_c.expr);
    END IF;
    BEGIN
      EXECUTE format('ALTER TABLE public.market_zone_events VALIDATE CONSTRAINT %I', v_c.cname);
    EXCEPTION WHEN check_violation THEN
      RAISE NOTICE 'BLOCKER: constraint % remains NOT VALID due to legacy row(s).', v_c.cname;
    END;
  END LOOP;
END $$;

CREATE INDEX IF NOT EXISTS idx_market_zone_events_zone_created
  ON public.market_zone_events (zone_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_market_zone_events_watcher_created
  ON public.market_zone_events (watcher_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_market_zone_events_user_id
  ON public.market_zone_events (user_id);

COMMENT ON TABLE public.market_zone_events IS 'Append-only lifecycle transition audit history for public.market_zones, deduplicated by (zone_id, event_key). Direct UPDATE and direct DELETE are blocked by trigger. Because foreign keys use ON DELETE CASCADE, deleting a parent market_zones, watchers, or auth.users row cascade-deletes its associated event rows.';

-- ============================================================================
-- 3. HELPER FUNCTIONS & INTEGRITY / LIFECYCLE / APPEND-ONLY TRIGGERS
-- ============================================================================
CREATE OR REPLACE FUNCTION public.market_zone_state_rank(p_state TEXT)
RETURNS INTEGER
LANGUAGE sql
IMMUTABLE
SET search_path = public
AS $$
  SELECT CASE UPPER(TRIM(COALESCE(p_state, '')))
    WHEN 'FRESH' THEN 0
    WHEN 'WAITING_FOR_TAP' THEN 1
    WHEN 'TOUCHED_MINIMAL' THEN 2
    WHEN 'ZONE_TAPPED' THEN 3
    WHEN 'AWAITING_REJECTION' THEN 4
    WHEN 'PARTIALLY_MITIGATED' THEN 5
    WHEN 'CONFIRMED' THEN 6
    WHEN 'FULLY_MITIGATED' THEN 100
    WHEN 'INVALIDATED' THEN 101
    WHEN 'EXPIRED' THEN 102
    ELSE 0
  END;
$$;

REVOKE ALL ON FUNCTION public.market_zone_state_rank(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.market_zone_state_rank(TEXT) TO authenticated, service_role;

-- Guards public.market_zones on BOTH INSERT and UPDATE:
--   - Verifies watcher existence & user_id ownership on INSERT
--   - Locks immutable identity & boundary columns on UPDATE
--   - Uses nested CASE for all JSONB array checks (safe for null/object/scalar/array)
--   - Enforces monotonic tap counts, penetration maxima, and tap timestamps
--   - Enforces irreversible terminal states (FULLY_MITIGATED, INVALIDATED, EXPIRED)
--   - Prevents backward lifecycle rank regression across concurrent/stale scans
CREATE OR REPLACE FUNCTION public.enforce_market_zone_lifecycle_guard()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_watcher_owner_id UUID;
  v_old_terminal BOOLEAN;
  v_new_terminal BOOLEAN;
  v_old_rank INTEGER;
  v_new_rank INTEGER;
  v_old_evidence JSONB;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.watcher_id IS NULL OR NEW.user_id IS NULL OR NULLIF(TRIM(NEW.zone_key), '') IS NULL THEN
      RAISE EXCEPTION 'market_zones requires non-null watcher_id, user_id, and zone_key.';
    END IF;

    SELECT w.user_id INTO v_watcher_owner_id
    FROM public.watchers w
    WHERE w.id = NEW.watcher_id
    FOR SHARE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Watcher % does not exist.', NEW.watcher_id;
    END IF;

    IF v_watcher_owner_id IS DISTINCT FROM NEW.user_id THEN
      RAISE EXCEPTION 'Ownership mismatch: user_id % does not own watcher % (owner is %).',
        NEW.user_id, NEW.watcher_id, v_watcher_owner_id;
    END IF;

    NEW.zone_key := TRIM(NEW.zone_key);
    NEW.symbol := UPPER(COALESCE(NULLIF(TRIM(NEW.symbol), ''), 'UNKNOWN'));
    NEW.timeframe := UPPER(COALESCE(NULLIF(TRIM(NEW.timeframe), ''), 'M5'));
    NEW.direction := UPPER(TRIM(NEW.direction));
    NEW.state := UPPER(COALESCE(NULLIF(TRIM(NEW.state), ''), 'FRESH'));
    NEW.evidence := CASE
      WHEN jsonb_typeof(NEW.evidence) = 'array' THEN NEW.evidence
      ELSE '[]'::jsonb
    END;
    NEW.created_at := COALESCE(NEW.created_at, now());
    NEW.updated_at := now();
    NEW.last_seen_at := now();
    NEW.lifecycle_version := GREATEST(1, COALESCE(NEW.lifecycle_version, 1));

    IF NEW.state IN ('FULLY_MITIGATED', 'INVALIDATED', 'EXPIRED') THEN
      NEW.is_terminal := true;
      NEW.terminal_at := COALESCE(NEW.terminal_at, now());
      NEW.trade_qualified := false;
    ELSE
      NEW.is_terminal := false;
      NEW.terminal_at := NULL;
      NEW.terminal_reason := NULL;
    END IF;

    RETURN NEW;
  END IF;

  -- TG_OP = 'UPDATE'
  -- Identity & original candle boundary columns are immutable once persisted
  NEW.id := OLD.id;
  NEW.watcher_id := OLD.watcher_id;
  NEW.user_id := OLD.user_id;
  NEW.zone_key := OLD.zone_key;
  NEW.symbol := OLD.symbol;
  NEW.timeframe := OLD.timeframe;
  NEW.zone_type := OLD.zone_type;
  NEW.direction := OLD.direction;
  NEW.zone_high := OLD.zone_high;
  NEW.zone_low := OLD.zone_low;
  NEW.origin_candle_time := COALESCE(OLD.origin_candle_time, NEW.origin_candle_time);
  NEW.displacement_candle_time := COALESCE(OLD.displacement_candle_time, NEW.displacement_candle_time);
  NEW.created_at := OLD.created_at;
  NEW.updated_at := now();
  NEW.last_seen_at := now();
  NEW.state := UPPER(COALESCE(NULLIF(TRIM(NEW.state), ''), OLD.state));

  v_old_evidence := CASE
    WHEN jsonb_typeof(OLD.evidence) = 'array' THEN OLD.evidence
    ELSE '[]'::jsonb
  END;
  NEW.evidence := CASE
    WHEN jsonb_typeof(NEW.evidence) = 'array' THEN
      CASE
        WHEN jsonb_array_length(NEW.evidence) > 0 THEN NEW.evidence
        ELSE v_old_evidence
      END
    ELSE v_old_evidence
  END;

  -- Monotonic penetration & tap counters never regress
  NEW.tap_count := GREATEST(COALESCE(OLD.tap_count, 0), COALESCE(NEW.tap_count, 0));
  NEW.max_wick_penetration_pct := GREATEST(COALESCE(OLD.max_wick_penetration_pct, 0), COALESCE(NEW.max_wick_penetration_pct, 0));
  NEW.max_body_penetration_pct := GREATEST(COALESCE(OLD.max_body_penetration_pct, 0), COALESCE(NEW.max_body_penetration_pct, 0));
  NEW.mitigation_pct := GREATEST(COALESCE(OLD.mitigation_pct, 0), COALESCE(NEW.mitigation_pct, 0));
  IF OLD.filled_percentage IS NOT NULL OR NEW.filled_percentage IS NOT NULL THEN
    NEW.filled_percentage := GREATEST(COALESCE(OLD.filled_percentage, 0), COALESCE(NEW.filled_percentage, 0));
  END IF;
  NEW.closed_beyond_midpoint := COALESCE(OLD.closed_beyond_midpoint, false) OR COALESCE(NEW.closed_beyond_midpoint, false);
  NEW.closed_beyond_invalidation := COALESCE(OLD.closed_beyond_invalidation, false) OR COALESCE(NEW.closed_beyond_invalidation, false);

  -- Earliest first_tap_time, latest last_tap_time
  IF OLD.first_tap_time IS NOT NULL AND NEW.first_tap_time IS NOT NULL THEN
    NEW.first_tap_time := LEAST(OLD.first_tap_time, NEW.first_tap_time);
  ELSE
    NEW.first_tap_time := COALESCE(OLD.first_tap_time, NEW.first_tap_time);
  END IF;

  IF OLD.last_tap_time IS NOT NULL AND NEW.last_tap_time IS NOT NULL THEN
    NEW.last_tap_time := GREATEST(OLD.last_tap_time, NEW.last_tap_time);
  ELSE
    NEW.last_tap_time := COALESCE(OLD.last_tap_time, NEW.last_tap_time);
  END IF;

  v_old_terminal := COALESCE(OLD.is_terminal, false) OR UPPER(TRIM(OLD.state)) IN ('FULLY_MITIGATED', 'INVALIDATED', 'EXPIRED');
  v_new_terminal := COALESCE(NEW.is_terminal, false) OR NEW.state IN ('FULLY_MITIGATED', 'INVALIDATED', 'EXPIRED');

  IF v_old_terminal THEN
    -- Irreversible terminal-state lock: rediscovery/stale scans can only refresh timestamps & monotonic metrics
    NEW.state := OLD.state;
    NEW.is_terminal := true;
    NEW.terminal_at := COALESCE(OLD.terminal_at, now());
    NEW.terminal_reason := COALESCE(OLD.terminal_reason, NEW.terminal_reason);
    NEW.trade_qualified := false;
    NEW.lifecycle_version := COALESCE(OLD.lifecycle_version, 1);
    RETURN NEW;
  END IF;

  -- Prevent stale/concurrent scans from reverting lifecycle backward
  v_old_rank := public.market_zone_state_rank(OLD.state);
  v_new_rank := public.market_zone_state_rank(NEW.state);

  IF NOT v_new_terminal AND v_new_rank < v_old_rank THEN
    NEW.state := OLD.state;
  END IF;

  IF NEW.state IN ('FULLY_MITIGATED', 'INVALIDATED', 'EXPIRED') THEN
    NEW.is_terminal := true;
    NEW.terminal_at := COALESCE(NEW.terminal_at, now());
    NEW.trade_qualified := false;
  ELSE
    NEW.is_terminal := false;
    NEW.terminal_at := NULL;
    NEW.terminal_reason := NULL;
  END IF;

  IF NEW.state IS DISTINCT FROM OLD.state
     OR NEW.mitigation_pct IS DISTINCT FROM OLD.mitigation_pct
     OR NEW.tap_count IS DISTINCT FROM OLD.tap_count THEN
    NEW.lifecycle_version := COALESCE(OLD.lifecycle_version, 1) + 1;
  ELSE
    NEW.lifecycle_version := COALESCE(OLD.lifecycle_version, 1);
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.enforce_market_zone_lifecycle_guard() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_market_zones_lifecycle_guard ON public.market_zones;
CREATE TRIGGER trg_market_zones_lifecycle_guard
  BEFORE INSERT OR UPDATE ON public.market_zones
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_market_zone_lifecycle_guard();

-- Verifies inserted audit events match their parent market_zones ownership
CREATE OR REPLACE FUNCTION public.enforce_market_zone_event_integrity()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_zone_watcher_id UUID;
  v_zone_user_id UUID;
BEGIN
  SELECT z.watcher_id, z.user_id INTO v_zone_watcher_id, v_zone_user_id
  FROM public.market_zones z
  WHERE z.id = NEW.zone_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'market_zone_events references missing zone_id %.', NEW.zone_id;
  END IF;

  IF v_zone_watcher_id IS DISTINCT FROM NEW.watcher_id OR v_zone_user_id IS DISTINCT FROM NEW.user_id THEN
    RAISE EXCEPTION 'Event ownership mismatch for zone %: expected (watcher=%, user=%), got (watcher=%, user=%).',
      NEW.zone_id, v_zone_watcher_id, v_zone_user_id, NEW.watcher_id, NEW.user_id;
  END IF;

  IF NULLIF(TRIM(NEW.event_key), '') IS NULL THEN
    RAISE EXCEPTION 'market_zone_events.event_key cannot be empty.';
  END IF;

  NEW.event_key := TRIM(NEW.event_key);
  NEW.new_state := UPPER(TRIM(NEW.new_state));
  NEW.previous_state := NULLIF(UPPER(TRIM(COALESCE(NEW.previous_state, ''))), '');
  NEW.reason := COALESCE(NULLIF(TRIM(NEW.reason), ''), 'Lifecycle state transition');
  NEW.created_at := COALESCE(NEW.created_at, now());
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.enforce_market_zone_event_integrity() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_market_zone_events_integrity ON public.market_zone_events;
CREATE TRIGGER trg_market_zone_events_integrity
  BEFORE INSERT ON public.market_zone_events
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_market_zone_event_integrity();

-- Blocks direct UPDATE and direct DELETE on public.market_zone_events while
-- permitting legitimate FK ON DELETE CASCADE when ANY parent in the cascade
-- chain (market_zones, watchers, or auth.users) has already been removed.
-- Checking all three parent tables avoids blocking auth.users deletions due to
-- PostgreSQL FK cascade execution order across independent foreign keys.
CREATE OR REPLACE FUNCTION public.prevent_market_zone_event_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'public.market_zone_events is append-only and cannot be modified.';
  END IF;

  IF TG_OP = 'DELETE' THEN
    IF pg_trigger_depth() > 1
       AND (
         NOT EXISTS (SELECT 1 FROM public.market_zones WHERE id = OLD.zone_id)
         OR NOT EXISTS (SELECT 1 FROM public.watchers WHERE id = OLD.watcher_id)
         OR NOT EXISTS (SELECT 1 FROM auth.users WHERE id = OLD.user_id)
       ) THEN
      RETURN OLD;
    END IF;

    RAISE EXCEPTION 'public.market_zone_events is append-only and cannot be deleted directly.';
  END IF;

  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.prevent_market_zone_event_mutation() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_market_zone_events_immutable ON public.market_zone_events;
CREATE TRIGGER trg_market_zone_events_immutable
  BEFORE UPDATE OR DELETE ON public.market_zone_events
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_market_zone_event_mutation();

-- ============================================================================
-- 4. ATOMIC UPSERT + TRANSITION EVENT RPC (service_role only)
-- Exact parameter & return contract matched to src/lib/market-zones-repository.ts
-- ============================================================================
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
    RAISE EXCEPTION 'Invalid zone state: %.', v_raw_state;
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
-- 5. TABLE PRIVILEGES & ROW LEVEL SECURITY (RLS) POLICIES
-- ============================================================================
ALTER TABLE public.market_zones ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.market_zones FROM PUBLIC, anon;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE public.market_zones FROM authenticated;
GRANT SELECT ON TABLE public.market_zones TO authenticated;
GRANT ALL ON TABLE public.market_zones TO service_role;

DROP POLICY IF EXISTS "Users can read own market zones" ON public.market_zones;
CREATE POLICY "Users can read own market zones"
  ON public.market_zones
  FOR SELECT
  TO authenticated
  USING (
    auth.uid() = user_id
    AND EXISTS (
      SELECT 1 FROM public.watchers w
      WHERE w.id = market_zones.watcher_id
        AND w.user_id = auth.uid()
    )
  );

DROP POLICY IF EXISTS "Admin can read all market zones" ON public.market_zones;
CREATE POLICY "Admin can read all market zones"
  ON public.market_zones
  FOR SELECT
  TO authenticated
  USING (public.is_admin());

DROP POLICY IF EXISTS "Service role full access on market zones" ON public.market_zones;
CREATE POLICY "Service role full access on market zones"
  ON public.market_zones
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

-- Explicit deny-by-default for authenticated/anon writes
DROP POLICY IF EXISTS "Users can insert own market zones" ON public.market_zones;
DROP POLICY IF EXISTS "Users can update own market zones" ON public.market_zones;
DROP POLICY IF EXISTS "Users can delete own market zones" ON public.market_zones;

ALTER TABLE public.market_zone_events ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.market_zone_events FROM PUBLIC, anon;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE public.market_zone_events FROM authenticated;
GRANT SELECT ON TABLE public.market_zone_events TO authenticated;
GRANT ALL ON TABLE public.market_zone_events TO service_role;

DROP POLICY IF EXISTS "Users can read own market zone events" ON public.market_zone_events;
CREATE POLICY "Users can read own market zone events"
  ON public.market_zone_events
  FOR SELECT
  TO authenticated
  USING (
    auth.uid() = user_id
    AND EXISTS (
      SELECT 1 FROM public.market_zones z
      WHERE z.id = market_zone_events.zone_id
        AND z.user_id = auth.uid()
    )
  );

DROP POLICY IF EXISTS "Admin can read all market zone events" ON public.market_zone_events;
CREATE POLICY "Admin can read all market zone events"
  ON public.market_zone_events
  FOR SELECT
  TO authenticated
  USING (public.is_admin());

DROP POLICY IF EXISTS "Service role full access on market zone events" ON public.market_zone_events;
CREATE POLICY "Service role full access on market zone events"
  ON public.market_zone_events
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

DROP POLICY IF EXISTS "Users can insert own market zone events" ON public.market_zone_events;
DROP POLICY IF EXISTS "Users can update own market zone events" ON public.market_zone_events;
DROP POLICY IF EXISTS "Users can delete own market zone events" ON public.market_zone_events;

-- ============================================================================
-- 6. STRICT PRE-COMMIT VERIFICATION (raises EXCEPTION & rolls back on ANY failure)
-- ============================================================================
DO $$
DECLARE
  v_snap _mz_migration_snapshot%ROWTYPE;
  v_errors TEXT[] := ARRAY[]::TEXT[];
  v_count BIGINT;
  v_bad_cols TEXT;
  v_bad_notnull TEXT;
  v_bad_checks TEXT;
  v_post_mz_rows BIGINT := 0;
  v_post_mze_rows BIGINT := 0;
  v_post_watchers_zd BIGINT := 0;
  v_unmigrated_from BIGINT := 0;
  v_unmigrated_to BIGINT := 0;
  v_unmigrated_price BIGINT := 0;
  v_fake_fresh BIGINT := 0;
  v_fn_oid OID;
BEGIN
  SELECT * INTO v_snap FROM _mz_migration_snapshot LIMIT 1;

  -- 6.1 Required columns exist (42 on market_zones + 12 on market_zone_events)
  SELECT string_agg(req.tbl || '.' || req.col, ', ' ORDER BY req.tbl, req.col)
  INTO v_bad_cols
  FROM (
    VALUES
      ('market_zones','id'),('market_zones','watcher_id'),('market_zones','user_id'),('market_zones','zone_key'),
      ('market_zones','symbol'),('market_zones','timeframe'),('market_zones','zone_type'),('market_zones','zone_category'),
      ('market_zones','zone_sub_type'),('market_zones','zone_boundary_mode'),('market_zones','direction'),
      ('market_zones','zone_high'),('market_zones','zone_low'),('market_zones','invalidation_level'),
      ('market_zones','origin_candle_time'),('market_zones','displacement_candle_time'),('market_zones','state'),
      ('market_zones','first_tap_time'),('market_zones','last_tap_time'),('market_zones','tap_count'),
      ('market_zones','max_wick_penetration_pct'),('market_zones','max_body_penetration_pct'),('market_zones','mitigation_pct'),
      ('market_zones','filled_percentage'),('market_zones','closed_beyond_midpoint'),('market_zones','closed_beyond_invalidation'),
      ('market_zones','htf_aligned'),('market_zones','htf_trend'),('market_zones','strategy_eligible'),
      ('market_zones','strength'),('market_zones','trade_qualified'),('market_zones','trade_quality_score'),
      ('market_zones','trade_block_reason'),('market_zones','reasoning'),('market_zones','evidence'),
      ('market_zones','is_terminal'),('market_zones','terminal_at'),('market_zones','terminal_reason'),
      ('market_zones','last_seen_at'),('market_zones','lifecycle_version'),('market_zones','created_at'),('market_zones','updated_at'),
      ('market_zone_events','id'),('market_zone_events','zone_id'),('market_zone_events','watcher_id'),('market_zone_events','user_id'),
      ('market_zone_events','previous_state'),('market_zone_events','new_state'),('market_zone_events','candle_time'),
      ('market_zone_events','price_at_transition'),('market_zone_events','mitigation_pct'),('market_zone_events','reason'),
      ('market_zone_events','event_key'),('market_zone_events','created_at')
  ) AS req(tbl, col)
  WHERE NOT EXISTS (
    SELECT 1 FROM information_schema.columns c
    WHERE c.table_schema = 'public' AND c.table_name = req.tbl AND c.column_name = req.col
  );
  IF v_bad_cols IS NOT NULL THEN
    v_errors := array_append(v_errors, 'Missing required column(s): ' || v_bad_cols);
  END IF;

  -- 6.2 Required NOT NULL enforcement (attnotnull = true)
  SELECT string_agg(req.tbl || '.' || req.col, ', ' ORDER BY req.tbl, req.col)
  INTO v_bad_notnull
  FROM (
    VALUES
      ('market_zones','id'),('market_zones','watcher_id'),('market_zones','user_id'),('market_zones','zone_key'),
      ('market_zones','symbol'),('market_zones','timeframe'),('market_zones','zone_type'),
      ('market_zones','direction'),('market_zones','zone_high'),('market_zones','zone_low'),
      ('market_zones','state'),('market_zones','tap_count'),('market_zones','max_wick_penetration_pct'),
      ('market_zones','max_body_penetration_pct'),('market_zones','mitigation_pct'),
      ('market_zones','closed_beyond_midpoint'),('market_zones','closed_beyond_invalidation'),
      ('market_zones','htf_aligned'),('market_zones','strategy_eligible'),('market_zones','trade_qualified'),
      ('market_zones','evidence'),('market_zones','is_terminal'),('market_zones','last_seen_at'),
      ('market_zones','lifecycle_version'),('market_zones','created_at'),('market_zones','updated_at'),
      ('market_zone_events','id'),('market_zone_events','zone_id'),('market_zone_events','watcher_id'),
      ('market_zone_events','user_id'),('market_zone_events','new_state'),('market_zone_events','reason'),
      ('market_zone_events','event_key'),('market_zone_events','created_at')
  ) AS req(tbl, col)
  WHERE NOT EXISTS (
    SELECT 1
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = req.tbl
      AND a.attname = req.col
      AND a.attnotnull = true
      AND NOT a.attisdropped
  );
  IF v_bad_notnull IS NOT NULL THEN
    v_errors := array_append(v_errors, 'Required column(s) still nullable (legacy NULLs must be resolved manually): ' || v_bad_notnull);
  END IF;

  -- 6.3 Primary keys & UNIQUE constraints
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conrelid = 'public.market_zones'::regclass AND contype = 'p'
  ) THEN
    v_errors := array_append(v_errors, 'Missing PRIMARY KEY on public.market_zones.');
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conrelid = 'public.market_zone_events'::regclass AND contype = 'p'
  ) THEN
    v_errors := array_append(v_errors, 'Missing PRIMARY KEY on public.market_zone_events.');
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint c
    WHERE c.conrelid = 'public.market_zones'::regclass AND c.contype = 'u'
      AND (
        SELECT array_agg(a.attname::TEXT ORDER BY a.attname::TEXT)
        FROM unnest(c.conkey) k
        JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k
      ) = ARRAY['watcher_id', 'zone_key']
  ) THEN
    v_errors := array_append(v_errors, 'Missing UNIQUE (watcher_id, zone_key) on public.market_zones (resolve duplicates manually).');
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint c
    WHERE c.conrelid = 'public.market_zone_events'::regclass AND c.contype = 'u'
      AND (
        SELECT array_agg(a.attname::TEXT ORDER BY a.attname::TEXT)
        FROM unnest(c.conkey) k
        JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k
      ) = ARRAY['event_key', 'zone_id']
  ) THEN
    v_errors := array_append(v_errors, 'Missing UNIQUE (zone_id, event_key) on public.market_zone_events (resolve duplicates manually).');
  END IF;

  -- 6.4 All 5 Foreign Keys must exist with ON DELETE CASCADE AND convalidated = true
  SELECT count(*) INTO v_count
  FROM (VALUES
    ('public.market_zones'::regclass, 'watcher_id', 'public.watchers'::regclass),
    ('public.market_zones'::regclass, 'user_id', 'auth.users'::regclass),
    ('public.market_zone_events'::regclass, 'zone_id', 'public.market_zones'::regclass),
    ('public.market_zone_events'::regclass, 'watcher_id', 'public.watchers'::regclass),
    ('public.market_zone_events'::regclass, 'user_id', 'auth.users'::regclass)
  ) AS req_fk(tbl, col, ref_tbl)
  WHERE EXISTS (
    SELECT 1
    FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
    WHERE c.conrelid = req_fk.tbl
      AND c.contype = 'f'
      AND c.confrelid = req_fk.ref_tbl
      AND a.attname = req_fk.col
      AND c.confdeltype = 'c'
      AND c.convalidated = true
  );
  IF v_count <> 5 THEN
    v_errors := array_append(v_errors, format('Expected 5 validated ON DELETE CASCADE foreign keys, found %s.', v_count));
  END IF;

  -- 6.5 All required CHECK constraints must exist AND be convalidated = true
  SELECT string_agg(req.tbl || '.' || req.cname, ', ' ORDER BY req.tbl, req.cname)
  INTO v_bad_checks
  FROM (
    VALUES
      ('market_zones', 'chk_market_zones_zone_key_nonempty'),
      ('market_zones', 'chk_market_zones_direction'),
      ('market_zones', 'chk_market_zones_state'),
      ('market_zones', 'chk_market_zones_bounds'),
      ('market_zones', 'chk_market_zones_tap_count'),
      ('market_zones', 'chk_market_zones_wick_pct'),
      ('market_zones', 'chk_market_zones_body_pct'),
      ('market_zones', 'chk_market_zones_mit_pct'),
      ('market_zones', 'chk_market_zones_filled_pct'),
      ('market_zones', 'chk_market_zones_evidence_array'),
      ('market_zones', 'chk_market_zones_terminal_consistency'),
      ('market_zone_events', 'chk_market_zone_events_event_key_nonempty'),
      ('market_zone_events', 'chk_market_zone_events_reason_nonempty'),
      ('market_zone_events', 'chk_market_zone_events_new_state')
  ) AS req(tbl, cname)
  WHERE NOT EXISTS (
    SELECT 1
    FROM pg_constraint c
    JOIN pg_class cl ON cl.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = cl.relnamespace
    WHERE n.nspname = 'public'
      AND cl.relname = req.tbl
      AND c.conname = req.cname
      AND c.contype = 'c'
      AND c.convalidated = true
  );
  IF v_bad_checks IS NOT NULL THEN
    v_errors := array_append(v_errors, 'Missing or NOT VALID CHECK constraint(s): ' || v_bad_checks);
  END IF;

  -- 6.6 Trigger definitions, timing, events, enabled state & target functions
  IF NOT EXISTS (
    SELECT 1
    FROM pg_trigger t
    JOIN pg_proc p ON p.oid = t.tgfoid
    JOIN pg_namespace pn ON pn.oid = p.pronamespace
    WHERE t.tgrelid = 'public.market_zones'::regclass
      AND t.tgname = 'trg_market_zones_lifecycle_guard'
      AND NOT t.tgisinternal
      AND t.tgenabled IN ('O', 'A')
      AND t.tgtype = 23 -- BEFORE INSERT OR UPDATE FOR EACH ROW
      AND pn.nspname = 'public'
      AND p.proname = 'enforce_market_zone_lifecycle_guard'
  ) THEN
    v_errors := array_append(v_errors, 'Trigger trg_market_zones_lifecycle_guard missing, disabled, or misconfigured.');
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_trigger t
    JOIN pg_proc p ON p.oid = t.tgfoid
    JOIN pg_namespace pn ON pn.oid = p.pronamespace
    WHERE t.tgrelid = 'public.market_zone_events'::regclass
      AND t.tgname = 'trg_market_zone_events_integrity'
      AND NOT t.tgisinternal
      AND t.tgenabled IN ('O', 'A')
      AND t.tgtype = 7 -- BEFORE INSERT FOR EACH ROW
      AND pn.nspname = 'public'
      AND p.proname = 'enforce_market_zone_event_integrity'
  ) THEN
    v_errors := array_append(v_errors, 'Trigger trg_market_zone_events_integrity missing, disabled, or misconfigured.');
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_trigger t
    JOIN pg_proc p ON p.oid = t.tgfoid
    JOIN pg_namespace pn ON pn.oid = p.pronamespace
    WHERE t.tgrelid = 'public.market_zone_events'::regclass
      AND t.tgname = 'trg_market_zone_events_immutable'
      AND NOT t.tgisinternal
      AND t.tgenabled IN ('O', 'A')
      AND t.tgtype = 27 -- BEFORE UPDATE OR DELETE FOR EACH ROW
      AND pn.nspname = 'public'
      AND p.proname = 'prevent_market_zone_event_mutation'
  ) THEN
    v_errors := array_append(v_errors, 'Trigger trg_market_zone_events_immutable missing, disabled, or misconfigured.');
  END IF;

  -- 6.7 Function security attributes & exact privileges
  v_fn_oid := to_regprocedure('public.upsert_market_zone_atomic(jsonb,text,timestamptz,numeric,text)');
  IF v_fn_oid IS NULL THEN
    v_errors := array_append(v_errors, 'RPC public.upsert_market_zone_atomic is missing.');
  ELSE
    IF NOT EXISTS (
      SELECT 1 FROM pg_proc p
      WHERE p.oid = v_fn_oid
        AND p.prosecdef = true
        AND 'search_path=public' = ANY(COALESCE(p.proconfig, ARRAY[]::TEXT[]))
    ) THEN
      v_errors := array_append(v_errors, 'upsert_market_zone_atomic must be SECURITY DEFINER with search_path = public.');
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_proc p, aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
      WHERE p.oid = v_fn_oid AND a.grantee = 0 AND a.privilege_type = 'EXECUTE'
    ) THEN
      v_errors := array_append(v_errors, 'PUBLIC must NOT have EXECUTE on upsert_market_zone_atomic.');
    END IF;
    IF has_function_privilege('anon', v_fn_oid, 'EXECUTE') THEN
      v_errors := array_append(v_errors, 'anon must NOT have EXECUTE on upsert_market_zone_atomic.');
    END IF;
    IF has_function_privilege('authenticated', v_fn_oid, 'EXECUTE') THEN
      v_errors := array_append(v_errors, 'authenticated must NOT have EXECUTE on upsert_market_zone_atomic.');
    END IF;
    IF NOT has_function_privilege('service_role', v_fn_oid, 'EXECUTE') THEN
      v_errors := array_append(v_errors, 'service_role MUST have EXECUTE on upsert_market_zone_atomic.');
    END IF;
  END IF;

  -- Trigger functions must not be executable by PUBLIC, anon, or authenticated
  FOR v_fn_oid IN
    SELECT oid FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN (
        'enforce_market_zone_lifecycle_guard',
        'enforce_market_zone_event_integrity',
        'prevent_market_zone_event_mutation'
      )
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_proc p
      WHERE p.oid = v_fn_oid
        AND p.prosecdef = true
        AND 'search_path=public' = ANY(COALESCE(p.proconfig, ARRAY[]::TEXT[]))
    ) THEN
      v_errors := array_append(v_errors, format('Trigger function %s missing SECURITY DEFINER or search_path = public.', v_fn_oid::regprocedure));
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_proc p, aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
      WHERE p.oid = v_fn_oid AND a.grantee = 0 AND a.privilege_type = 'EXECUTE'
    ) OR has_function_privilege('anon', v_fn_oid, 'EXECUTE')
      OR has_function_privilege('authenticated', v_fn_oid, 'EXECUTE') THEN
      v_errors := array_append(v_errors, format('Trigger function %s must not be executable by PUBLIC/anon/authenticated.', v_fn_oid::regprocedure));
    END IF;
  END LOOP;

  -- public.is_admin() privileges
  v_fn_oid := to_regprocedure('public.is_admin()');
  IF v_fn_oid IS NULL THEN
    v_errors := array_append(v_errors, 'Function public.is_admin() is missing.');
  ELSE
    IF has_function_privilege('anon', v_fn_oid, 'EXECUTE')
       OR EXISTS (
         SELECT 1 FROM pg_proc p, aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
         WHERE p.oid = v_fn_oid AND a.grantee = 0 AND a.privilege_type = 'EXECUTE'
       ) THEN
      v_errors := array_append(v_errors, 'public.is_admin() must not be executable by PUBLIC or anon.');
    END IF;
    IF NOT has_function_privilege('authenticated', v_fn_oid, 'EXECUTE')
       OR NOT has_function_privilege('service_role', v_fn_oid, 'EXECUTE') THEN
      v_errors := array_append(v_errors, 'public.is_admin() must be executable by authenticated and service_role.');
    END IF;
  END IF;

  -- 6.8 RLS enabled & strict table privileges
  SELECT count(*) INTO v_count
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relname IN ('app_admins', 'market_zones', 'market_zone_events')
    AND c.relrowsecurity = true;
  IF v_count <> 3 THEN
    v_errors := array_append(v_errors, format('Expected RLS enabled on 3 tables, found %s.', v_count));
  END IF;

  IF has_table_privilege('anon', 'public.market_zones', 'SELECT')
     OR has_table_privilege('authenticated', 'public.market_zones', 'INSERT')
     OR has_table_privilege('authenticated', 'public.market_zones', 'UPDATE')
     OR has_table_privilege('authenticated', 'public.market_zones', 'DELETE')
     OR has_table_privilege('authenticated', 'public.market_zones', 'TRUNCATE')
     OR NOT has_table_privilege('authenticated', 'public.market_zones', 'SELECT') THEN
    v_errors := array_append(v_errors, 'Invalid table privileges on public.market_zones.');
  END IF;

  IF has_table_privilege('anon', 'public.market_zone_events', 'SELECT')
     OR has_table_privilege('authenticated', 'public.market_zone_events', 'INSERT')
     OR has_table_privilege('authenticated', 'public.market_zone_events', 'UPDATE')
     OR has_table_privilege('authenticated', 'public.market_zone_events', 'DELETE')
     OR has_table_privilege('authenticated', 'public.market_zone_events', 'TRUNCATE')
     OR NOT has_table_privilege('authenticated', 'public.market_zone_events', 'SELECT') THEN
    v_errors := array_append(v_errors, 'Invalid table privileges on public.market_zone_events.');
  END IF;

  -- 6.9 Data integrity & ownership consistency
  SELECT count(*) INTO v_count
  FROM public.market_zones z
  LEFT JOIN public.watchers w ON w.id = z.watcher_id
  WHERE w.id IS NULL OR z.user_id IS DISTINCT FROM w.user_id;
  IF v_count > 0 THEN
    v_errors := array_append(v_errors, format('%s market_zones row(s) have missing watcher or user_id mismatch vs watchers.user_id.', v_count));
  END IF;

  SELECT count(*) INTO v_count
  FROM public.market_zone_events e
  LEFT JOIN public.market_zones z ON z.id = e.zone_id
  WHERE z.id IS NULL OR e.watcher_id IS DISTINCT FROM z.watcher_id OR e.user_id IS DISTINCT FROM z.user_id;
  IF v_count > 0 THEN
    v_errors := array_append(v_errors, format('%s market_zone_events row(s) have missing parent zone or ownership mismatch.', v_count));
  END IF;

  SELECT count(*) INTO v_count
  FROM public.market_zones
  WHERE (state IN ('FULLY_MITIGATED','INVALIDATED','EXPIRED') AND (is_terminal = false OR trade_qualified = true))
     OR (state NOT IN ('FULLY_MITIGATED','INVALIDATED','EXPIRED') AND is_terminal = true);
  IF v_count > 0 THEN
    v_errors := array_append(v_errors, format('%s contradictory terminal market_zones row(s) remain.', v_count));
  END IF;

  -- 6.10 Legacy row & column preservation checks
  SELECT count(*) INTO v_post_mz_rows FROM public.market_zones;
  SELECT count(*) INTO v_post_mze_rows FROM public.market_zone_events;
  SELECT count(*) FILTER (WHERE zone_data IS NOT NULL) INTO v_post_watchers_zd FROM public.watchers;

  IF v_post_mz_rows <> v_snap.pre_mz_rows THEN
    v_errors := array_append(v_errors, format('market_zones row count changed (%s -> %s).', v_snap.pre_mz_rows, v_post_mz_rows));
  END IF;
  IF v_post_mze_rows <> v_snap.pre_mze_rows THEN
    v_errors := array_append(v_errors, format('market_zone_events row count changed (%s -> %s).', v_snap.pre_mze_rows, v_post_mze_rows));
  END IF;
  IF v_post_watchers_zd <> v_snap.pre_watchers_zone_data_nonnull THEN
    v_errors := array_append(v_errors, format('watchers.zone_data non-null count changed (%s -> %s).', v_snap.pre_watchers_zone_data_nonnull, v_post_watchers_zd));
  END IF;

  IF v_snap.had_mze_from_state THEN
    EXECUTE 'SELECT count(*) FROM public.market_zone_events WHERE from_state IS NOT NULL AND TRIM(from_state::TEXT) <> '''' AND (previous_state IS NULL OR TRIM(previous_state) = '''')'
      INTO v_unmigrated_from;
    IF v_unmigrated_from > 0 THEN
      v_errors := array_append(v_errors, format('%s legacy event row(s) with from_state were not migrated into previous_state.', v_unmigrated_from));
    END IF;
  END IF;

  IF v_snap.had_mze_to_state THEN
    EXECUTE 'SELECT count(*) FROM public.market_zone_events WHERE to_state IS NOT NULL AND TRIM(to_state::TEXT) <> '''' AND (new_state IS NULL OR TRIM(new_state) = '''')'
      INTO v_unmigrated_to;
    IF v_unmigrated_to > 0 THEN
      v_errors := array_append(v_errors, format('%s legacy event row(s) with to_state were not migrated into new_state.', v_unmigrated_to));
    END IF;

    EXECUTE 'SELECT count(*) FROM public.market_zone_events WHERE (to_state IS NULL OR TRIM(to_state::TEXT) = '''') AND new_state = ''FRESH'''
      INTO v_fake_fresh;
    IF v_fake_fresh > v_snap.pre_empty_to_state_fresh THEN
      v_errors := array_append(v_errors, format('Migration introduced %s unexpected FRESH new_state value(s) from empty to_state (before=%s, after=%s).', v_fake_fresh - v_snap.pre_empty_to_state_fresh, v_snap.pre_empty_to_state_fresh, v_fake_fresh));
    END IF;
  END IF;

  IF v_snap.had_mze_price THEN
    EXECUTE 'SELECT count(*) FROM public.market_zone_events WHERE price IS NOT NULL AND price_at_transition IS NULL'
      INTO v_unmigrated_price;
    IF v_unmigrated_price > 0 THEN
      v_errors := array_append(v_errors, format('%s legacy event row(s) with price were not migrated into price_at_transition.', v_unmigrated_price));
    END IF;
  END IF;

  IF array_length(v_errors, 1) IS NOT NULL THEN
    RAISE EXCEPTION E'POST-MIGRATION VERIFICATION FAILED — TRANSACTION ROLLED BACK:\n  - %',
      array_to_string(v_errors, E'\n  - ');
  END IF;

  RAISE NOTICE 'POST-MIGRATION VERIFICATION PASSED: all columns, NOT NULL rules, PK/UNIQUE/validated FKs/validated CHECKs, triggers, privileges, RLS, ownership checks, and legacy event preservations verified.';
END $$;

COMMIT;

-- ============================================================================
-- 7. POST-COMMIT STATUS SUMMARY (read-only; executes only if COMMIT succeeded)
-- ============================================================================
SELECT
  'market_zones_column_count' AS check_name,
  count(*)::TEXT AS actual,
  '42' AS expected,
  CASE WHEN count(*) >= 42 THEN 'PASS' ELSE 'FAIL' END AS status
FROM information_schema.columns
WHERE table_schema = 'public' AND table_name = 'market_zones'

UNION ALL

SELECT
  'market_zone_events_column_count',
  count(*)::TEXT,
  '12+ (legacy preserved)',
  CASE WHEN count(*) >= 12 THEN 'PASS' ELSE 'FAIL' END
FROM information_schema.columns
WHERE table_schema = 'public' AND table_name = 'market_zone_events'

UNION ALL

SELECT
  'validated_cascade_fks',
  count(*)::TEXT,
  '5',
  CASE WHEN count(*) = 5 THEN 'PASS' ELSE 'FAIL' END
FROM pg_constraint c
WHERE c.conrelid IN ('public.market_zones'::regclass, 'public.market_zone_events'::regclass)
  AND c.contype = 'f'
  AND c.confdeltype = 'c'
  AND c.convalidated = true

UNION ALL

SELECT
  'validated_required_checks',
  count(*)::TEXT,
  '14',
  CASE WHEN count(*) = 14 THEN 'PASS' ELSE 'FAIL' END
FROM pg_constraint c
WHERE c.conrelid IN ('public.market_zones'::regclass, 'public.market_zone_events'::regclass)
  AND c.contype = 'c'
  AND c.convalidated = true
  AND c.conname IN (
    'chk_market_zones_zone_key_nonempty','chk_market_zones_direction','chk_market_zones_state',
    'chk_market_zones_bounds','chk_market_zones_tap_count','chk_market_zones_wick_pct',
    'chk_market_zones_body_pct','chk_market_zones_mit_pct','chk_market_zones_filled_pct',
    'chk_market_zones_evidence_array','chk_market_zones_terminal_consistency',
    'chk_market_zone_events_event_key_nonempty','chk_market_zone_events_reason_nonempty',
    'chk_market_zone_events_new_state'
  )

UNION ALL

SELECT
  'enabled_required_triggers',
  count(*)::TEXT,
  '3',
  CASE WHEN count(*) = 3 THEN 'PASS' ELSE 'FAIL' END
FROM pg_trigger t
WHERE t.tgrelid IN ('public.market_zones'::regclass, 'public.market_zone_events'::regclass)
  AND t.tgname IN (
    'trg_market_zones_lifecycle_guard',
    'trg_market_zone_events_integrity',
    'trg_market_zone_events_immutable'
  )
  AND NOT t.tgisinternal
  AND t.tgenabled IN ('O', 'A')

UNION ALL

SELECT
  'rpc_service_role_only',
  (NOT has_function_privilege('authenticated', 'public.upsert_market_zone_atomic(jsonb,text,timestamptz,numeric,text)', 'EXECUTE')
   AND NOT has_function_privilege('anon', 'public.upsert_market_zone_atomic(jsonb,text,timestamptz,numeric,text)', 'EXECUTE')
   AND has_function_privilege('service_role', 'public.upsert_market_zone_atomic(jsonb,text,timestamptz,numeric,text)', 'EXECUTE'))::TEXT,
  'true',
  CASE WHEN (
    NOT has_function_privilege('authenticated', 'public.upsert_market_zone_atomic(jsonb,text,timestamptz,numeric,text)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.upsert_market_zone_atomic(jsonb,text,timestamptz,numeric,text)', 'EXECUTE')
    AND has_function_privilege('service_role', 'public.upsert_market_zone_atomic(jsonb,text,timestamptz,numeric,text)', 'EXECUTE')
  ) THEN 'PASS' ELSE 'FAIL' END

UNION ALL

SELECT
  'rls_enabled_tables',
  count(*)::TEXT,
  '3',
  CASE WHEN count(*) = 3 THEN 'PASS' ELSE 'FAIL' END
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND c.relname IN ('app_admins', 'market_zones', 'market_zone_events')
  AND c.relrowsecurity = true

UNION ALL

SELECT
  'watchers_zone_data_intact',
  (count(*) FILTER (WHERE zone_data IS NOT NULL))::TEXT || ' / ' || count(*)::TEXT || ' watchers',
  'present',
  CASE WHEN EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'watchers' AND column_name = 'zone_data'
  ) THEN 'PASS' ELSE 'FAIL' END
FROM public.watchers;
