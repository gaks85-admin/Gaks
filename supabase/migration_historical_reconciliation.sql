-- ============================================================================
-- GAKS AI — HISTORICAL SIGNAL DISCOVERY & TRADE RECONCILIATION
-- Production-safe, idempotent migration creating backtest_import_runs,
-- extending backtest_trades for historical reconciled trades, and creating
-- backtest_trade_events with strict deduplication and RLS policies.
-- Does NOT modify or delete any existing live/historical source records.
-- ============================================================================

-- 1. Create backtest_import_runs audit table
CREATE TABLE IF NOT EXISTS public.backtest_import_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  triggered_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  triggered_by_email TEXT,
  run_mode TEXT NOT NULL DEFAULT 'RECONCILIATION'
    CHECK (run_mode IN ('RECONCILIATION', 'DRY_RUN')),
  status TEXT NOT NULL DEFAULT 'running'
    CHECK (status IN ('running', 'completed', 'failed')),
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ,
  discovered_signals_count INTEGER NOT NULL DEFAULT 0,
  matched_trades_count INTEGER NOT NULL DEFAULT 0,
  unmatched_outcomes_count INTEGER NOT NULL DEFAULT 0,
  ambiguous_matches_count INTEGER NOT NULL DEFAULT 0,
  unresolved_trades_count INTEGER NOT NULL DEFAULT 0,
  open_trades_count INTEGER NOT NULL DEFAULT 0,
  cancelled_trades_count INTEGER NOT NULL DEFAULT 0,
  partial_trades_count INTEGER NOT NULL DEFAULT 0,
  source_tables_checked JSONB NOT NULL DEFAULT '[]'::jsonb,
  unrecoverable_gaps JSONB NOT NULL DEFAULT '[]'::jsonb,
  report_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
  error_message TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_backtest_import_runs_started_at
  ON public.backtest_import_runs(started_at DESC);
CREATE INDEX IF NOT EXISTS idx_backtest_import_runs_status
  ON public.backtest_import_runs(status);

ALTER TABLE public.backtest_import_runs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Admins can manage backtest_import_runs" ON public.backtest_import_runs;
CREATE POLICY "Admins can manage backtest_import_runs"
ON public.backtest_import_runs
FOR ALL
TO authenticated
USING (public.is_admin())
WITH CHECK (public.is_admin());

DROP POLICY IF EXISTS "Service role full access on backtest_import_runs" ON public.backtest_import_runs;
CREATE POLICY "Service role full access on backtest_import_runs"
ON public.backtest_import_runs
FOR ALL
TO service_role
USING (true)
WITH CHECK (true);


-- 2. Ensure backtest_trades exists and safely extend it for historical reconciliation
--    Preserves 100% compatibility with simulated backtest_runs & backtest_persistence-service.
CREATE TABLE IF NOT EXISTS public.backtest_trades (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  backtest_run_id UUID REFERENCES public.backtest_runs(id) ON DELETE CASCADE,
  signal_id TEXT,
  symbol TEXT NOT NULL,
  timeframe TEXT NOT NULL DEFAULT 'H1',
  direction TEXT NOT NULL,
  entry_timestamp TIMESTAMPTZ NOT NULL,
  exit_timestamp TIMESTAMPTZ,
  entry_price NUMERIC,
  exit_price NUMERIC,
  stop_loss NUMERIC,
  take_profit NUMERIC,
  lot_size NUMERIC,
  risk_amount NUMERIC,
  risk_reward_ratio NUMERIC,
  gross_pnl NUMERIC,
  spread_cost NUMERIC DEFAULT 0,
  slippage_cost NUMERIC DEFAULT 0,
  commission_cost NUMERIC DEFAULT 0,
  net_pnl NUMERIC,
  balance_before NUMERIC,
  balance_after NUMERIC,
  exit_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Relax NOT NULL constraints from Phase 7 simulated-only definition so OPEN / UNRESOLVED /
-- CANCELLED / NEEDS_REVIEW historical trades can be persisted without fabricated exit fields.
ALTER TABLE public.backtest_trades ALTER COLUMN backtest_run_id DROP NOT NULL;
ALTER TABLE public.backtest_trades ALTER COLUMN entry_price DROP NOT NULL;
ALTER TABLE public.backtest_trades ALTER COLUMN exit_timestamp DROP NOT NULL;
ALTER TABLE public.backtest_trades ALTER COLUMN exit_price DROP NOT NULL;
ALTER TABLE public.backtest_trades ALTER COLUMN stop_loss DROP NOT NULL;
ALTER TABLE public.backtest_trades ALTER COLUMN take_profit DROP NOT NULL;
ALTER TABLE public.backtest_trades ALTER COLUMN lot_size DROP NOT NULL;
ALTER TABLE public.backtest_trades ALTER COLUMN risk_amount DROP NOT NULL;
ALTER TABLE public.backtest_trades ALTER COLUMN risk_reward_ratio DROP NOT NULL;
ALTER TABLE public.backtest_trades ALTER COLUMN gross_pnl DROP NOT NULL;
ALTER TABLE public.backtest_trades ALTER COLUMN spread_cost DROP NOT NULL;
ALTER TABLE public.backtest_trades ALTER COLUMN slippage_cost DROP NOT NULL;
ALTER TABLE public.backtest_trades ALTER COLUMN commission_cost DROP NOT NULL;
ALTER TABLE public.backtest_trades ALTER COLUMN net_pnl DROP NOT NULL;
ALTER TABLE public.backtest_trades ALTER COLUMN balance_before DROP NOT NULL;
ALTER TABLE public.backtest_trades ALTER COLUMN balance_after DROP NOT NULL;
ALTER TABLE public.backtest_trades ALTER COLUMN exit_reason DROP NOT NULL;

-- Add historical reconciliation & lineage columns
ALTER TABLE public.backtest_trades
  ADD COLUMN IF NOT EXISTS source_type TEXT NOT NULL DEFAULT 'SIMULATED',
  ADD COLUMN IF NOT EXISTS import_run_id UUID REFERENCES public.backtest_import_runs(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS user_id UUID REFERENCES auth.users(id) ON DELETE CASCADE,
  ADD COLUMN IF NOT EXISTS watcher_id UUID,
  ADD COLUMN IF NOT EXISTS trade_id TEXT,
  ADD COLUMN IF NOT EXISTS reconciliation_status TEXT,
  ADD COLUMN IF NOT EXISTS outcome_detail TEXT,
  ADD COLUMN IF NOT EXISTS pips NUMERIC,
  ADD COLUMN IF NOT EXISTS realized_r NUMERIC,
  ADD COLUMN IF NOT EXISTS reconciliation_key TEXT,
  ADD COLUMN IF NOT EXISTS match_method TEXT,
  ADD COLUMN IF NOT EXISTS match_confidence NUMERIC,
  ADD COLUMN IF NOT EXISTS primary_signal_source TEXT,
  ADD COLUMN IF NOT EXISTS primary_signal_record_id TEXT,
  ADD COLUMN IF NOT EXISTS primary_outcome_source TEXT,
  ADD COLUMN IF NOT EXISTS primary_outcome_record_id TEXT,
  ADD COLUMN IF NOT EXISTS signal_references JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS outcome_references JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS ambiguity_details JSONB,
  ADD COLUMN IF NOT EXISTS raw_signal_snapshot JSONB,
  ADD COLUMN IF NOT EXISTS raw_outcome_snapshot JSONB,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_backtest_trades_source_type'
  ) THEN
    ALTER TABLE public.backtest_trades
      ADD CONSTRAINT chk_backtest_trades_source_type
      CHECK (source_type IN ('SIMULATED', 'HISTORICAL_RECONCILED'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_backtest_trades_reconciliation_status'
  ) THEN
    ALTER TABLE public.backtest_trades
      ADD CONSTRAINT chk_backtest_trades_reconciliation_status
      CHECK (
        reconciliation_status IS NULL
        OR reconciliation_status IN ('WIN', 'LOSS', 'PARTIAL', 'OPEN', 'CANCELLED', 'UNRESOLVED', 'NEEDS_REVIEW')
      );
  END IF;
END $$;

-- Unique key preventing duplicate reconciled trades across idempotent reruns
CREATE UNIQUE INDEX IF NOT EXISTS uq_backtest_trades_reconciliation_key
  ON public.backtest_trades(reconciliation_key)
  WHERE reconciliation_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_backtest_trades_user_id ON public.backtest_trades(user_id);
CREATE INDEX IF NOT EXISTS idx_backtest_trades_import_run_id ON public.backtest_trades(import_run_id);
CREATE INDEX IF NOT EXISTS idx_backtest_trades_reconciliation_status ON public.backtest_trades(reconciliation_status);
CREATE INDEX IF NOT EXISTS idx_backtest_trades_source_type ON public.backtest_trades(source_type);
CREATE INDEX IF NOT EXISTS idx_backtest_trades_trade_id ON public.backtest_trades(trade_id);

ALTER TABLE public.backtest_trades ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Admins and creators can manage backtest_trades" ON public.backtest_trades;
CREATE POLICY "Admins and creators can manage backtest_trades"
ON public.backtest_trades
FOR ALL
TO authenticated
USING (
  public.is_admin()
  OR (
    backtest_run_id IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM public.backtest_runs r
      WHERE r.id = backtest_trades.backtest_run_id
        AND r.created_by = auth.uid()
    )
  )
  OR (source_type = 'HISTORICAL_RECONCILED' AND user_id = auth.uid())
)
WITH CHECK (
  public.is_admin()
  OR (
    backtest_run_id IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM public.backtest_runs r
      WHERE r.id = backtest_trades.backtest_run_id
        AND r.created_by = auth.uid()
    )
  )
);

DROP POLICY IF EXISTS "Service role full access on backtest_trades" ON public.backtest_trades;
CREATE POLICY "Service role full access on backtest_trades"
ON public.backtest_trades
FOR ALL
TO service_role
USING (true)
WITH CHECK (true);


-- 3. Create backtest_trade_events table matching backtest_trades.id column type (UUID or TEXT)
DO $$
DECLARE
  bt_id_type TEXT;
  fk_col_type TEXT;
BEGIN
  SELECT data_type
  INTO bt_id_type
  FROM information_schema.columns
  WHERE table_schema = 'public'
    AND table_name = 'backtest_trades'
    AND column_name = 'id'
  LIMIT 1;

  IF bt_id_type = 'uuid' THEN
    fk_col_type := 'UUID';
  ELSE
    fk_col_type := 'TEXT';
  END IF;

  EXECUTE format(
    'CREATE TABLE IF NOT EXISTS public.backtest_trade_events (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      backtest_trade_id %s REFERENCES public.backtest_trades(id) ON DELETE CASCADE,
      import_run_id UUID REFERENCES public.backtest_import_runs(id) ON DELETE SET NULL,
      user_id UUID REFERENCES auth.users(id) ON DELETE CASCADE,
      watcher_id UUID,
      trade_id TEXT,
      event_type TEXT NOT NULL,
      event_timestamp TIMESTAMPTZ NOT NULL,
      price NUMERIC,
      pips NUMERIC,
      realized_r NUMERIC,
      net_pnl NUMERIC,
      source_table TEXT NOT NULL,
      source_record_id TEXT NOT NULL,
      event_dedup_key TEXT NOT NULL UNIQUE,
      raw_payload JSONB NOT NULL DEFAULT ''{}''::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )',
    fk_col_type
  );
END $$;

CREATE INDEX IF NOT EXISTS idx_backtest_trade_events_trade_id_fk
  ON public.backtest_trade_events(backtest_trade_id);
CREATE INDEX IF NOT EXISTS idx_backtest_trade_events_import_run_id
  ON public.backtest_trade_events(import_run_id);
CREATE INDEX IF NOT EXISTS idx_backtest_trade_events_user_id
  ON public.backtest_trade_events(user_id);
CREATE INDEX IF NOT EXISTS idx_backtest_trade_events_trade_ref
  ON public.backtest_trade_events(trade_id);
CREATE INDEX IF NOT EXISTS idx_backtest_trade_events_ts
  ON public.backtest_trade_events(event_timestamp DESC);

ALTER TABLE public.backtest_trade_events ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Admins and owners can read backtest_trade_events" ON public.backtest_trade_events;
CREATE POLICY "Admins and owners can read backtest_trade_events"
ON public.backtest_trade_events
FOR SELECT
TO authenticated
USING (public.is_admin() OR user_id = auth.uid());

DROP POLICY IF EXISTS "Admins can manage backtest_trade_events" ON public.backtest_trade_events;
CREATE POLICY "Admins can manage backtest_trade_events"
ON public.backtest_trade_events
FOR ALL
TO authenticated
USING (public.is_admin())
WITH CHECK (public.is_admin());

DROP POLICY IF EXISTS "Service role full access on backtest_trade_events" ON public.backtest_trade_events;
CREATE POLICY "Service role full access on backtest_trade_events"
ON public.backtest_trade_events
FOR ALL
TO service_role
USING (true)
WITH CHECK (true);

COMMENT ON TABLE public.backtest_import_runs IS 'Audit trail of historical signal discovery and trade reconciliation runs.';
COMMENT ON TABLE public.backtest_trade_events IS 'Granular timeline events (SIGNAL_GENERATED, TP1_HIT, TP2_HIT, TP_HIT, SL_HIT, etc.) linked to reconciled trades without altering source tables.';
