-- ============================================================================
-- Migration: Adaptive Prop Firm Risk Management & Account-Wide Drawdown State
-- ============================================================================
-- Idempotent migration that:
-- 1. Adds configurable adaptive budget & consecutive-loss circuit breaker
--    columns to public.prop_firm_settings without overwriting user values.
-- 2. Creates public.prop_firm_account_risk_states to persist account-wide
--    overall drawdown, high watermarks, permanent drawdown breach lockout,
--    adaptive daily budget consumption, and cross-watcher atomic reservations.
-- 3. Creates public.prop_firm_watcher_circuit_states to persist per-watcher
--    consecutive-loss circuit breaker pauses and setup/reassessment unlocks.
-- ============================================================================

-- 1. Extend public.prop_firm_settings with configurable adaptive risk controls
ALTER TABLE public.prop_firm_settings
  ADD COLUMN IF NOT EXISTS adaptive_risk_enabled BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS normal_daily_budget_pct NUMERIC NOT NULL DEFAULT 1.0,
  ADD COLUMN IF NOT EXISTS strong_daily_budget_pct NUMERIC NOT NULL DEFAULT 2.0,
  ADD COLUMN IF NOT EXISTS cautious_daily_budget_pct NUMERIC NOT NULL DEFAULT 0.5,
  ADD COLUMN IF NOT EXISTS consecutive_loss_pause_threshold INTEGER NOT NULL DEFAULT 2;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'prop_firm_settings_normal_budget_check'
  ) THEN
    ALTER TABLE public.prop_firm_settings
      ADD CONSTRAINT prop_firm_settings_normal_budget_check
      CHECK (normal_daily_budget_pct > 0 AND normal_daily_budget_pct <= 100);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'prop_firm_settings_strong_budget_check'
  ) THEN
    ALTER TABLE public.prop_firm_settings
      ADD CONSTRAINT prop_firm_settings_strong_budget_check
      CHECK (strong_daily_budget_pct > 0 AND strong_daily_budget_pct <= 100);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'prop_firm_settings_cautious_budget_check'
  ) THEN
    ALTER TABLE public.prop_firm_settings
      ADD CONSTRAINT prop_firm_settings_cautious_budget_check
      CHECK (cautious_daily_budget_pct > 0 AND cautious_daily_budget_pct <= 100);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'prop_firm_settings_loss_pause_threshold_check'
  ) THEN
    ALTER TABLE public.prop_firm_settings
      ADD CONSTRAINT prop_firm_settings_loss_pause_threshold_check
      CHECK (consecutive_loss_pause_threshold >= 1 AND consecutive_loss_pause_threshold <= 10);
  END IF;
END $$;

-- 2. Authoritative account-wide Prop Firm risk & overall drawdown state
-- Note: Overall drawdown, high watermarks, cumulative realized PnL, and
-- permanent_drawdown_locked are NEVER reset by daily boundary rollovers.
CREATE TABLE IF NOT EXISTS public.prop_firm_account_risk_states (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE UNIQUE,
  initial_account_size NUMERIC NOT NULL,
  drawdown_type TEXT NOT NULL CHECK (drawdown_type IN ('STATIC', 'TRAILING')),
  drawdown_calculation_basis TEXT NOT NULL CHECK (drawdown_calculation_basis IN ('BALANCE', 'EQUITY')),
  max_overall_drawdown_pct NUMERIC NOT NULL,
  max_overall_drawdown_amount NUMERIC NOT NULL,
  current_overall_drawdown NUMERIC NOT NULL DEFAULT 0,
  remaining_overall_drawdown NUMERIC NOT NULL DEFAULT 0,
  high_watermark_balance NUMERIC NOT NULL,
  high_watermark_equity NUMERIC NOT NULL,
  cumulative_realized_pnl NUMERIC NOT NULL DEFAULT 0,
  permanent_drawdown_locked BOOLEAN NOT NULL DEFAULT false,
  permanent_lock_reason TEXT,
  permanent_locked_at TIMESTAMPTZ,
  trading_day_key TEXT NOT NULL,
  reset_boundary_utc TIMESTAMPTZ NOT NULL,
  next_reset_boundary_utc TIMESTAMPTZ NOT NULL,
  daily_loss_limit_amount NUMERIC NOT NULL,
  actual_daily_loss NUMERIC NOT NULL DEFAULT 0,
  remaining_daily_allowance NUMERIC NOT NULL DEFAULT 0,
  adaptive_budget_pct_today NUMERIC NOT NULL DEFAULT 1.0,
  adaptive_budget_amount_today NUMERIC NOT NULL DEFAULT 0,
  used_adaptive_risk_today NUMERIC NOT NULL DEFAULT 0,
  remaining_adaptive_budget NUMERIC NOT NULL DEFAULT 0,
  open_worst_case_exposure NUMERIC NOT NULL DEFAULT 0,
  reserved_risk_amount NUMERIC NOT NULL DEFAULT 0,
  reservation_expires_at TIMESTAMPTZ,
  risk_mode TEXT NOT NULL DEFAULT 'NORMAL' CHECK (risk_mode IN ('NORMAL', 'CAUTIOUS', 'REDUCED', 'PAUSED')),
  risk_mode_reason TEXT,
  last_daily_reset_at TIMESTAMPTZ,
  version INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

CREATE INDEX IF NOT EXISTS idx_prop_firm_account_risk_user_day
  ON public.prop_firm_account_risk_states(user_id, trading_day_key);

CREATE INDEX IF NOT EXISTS idx_prop_firm_account_risk_perm_lock
  ON public.prop_firm_account_risk_states(user_id, permanent_drawdown_locked)
  WHERE permanent_drawdown_locked = true;

ALTER TABLE public.prop_firm_account_risk_states ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'prop_firm_account_risk_states'
      AND policyname = 'Users can view own prop firm account risk state'
  ) THEN
    CREATE POLICY "Users can view own prop firm account risk state"
      ON public.prop_firm_account_risk_states
      FOR SELECT
      TO authenticated
      USING (auth.uid() = user_id);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'prop_firm_account_risk_states'
      AND policyname = 'Service role manages prop firm account risk states'
  ) THEN
    CREATE POLICY "Service role manages prop firm account risk states"
      ON public.prop_firm_account_risk_states
      FOR ALL
      TO service_role
      USING (true)
      WITH CHECK (true);
  END IF;
END $$;

-- 3. Per-watcher / strategy consecutive-loss circuit breaker state
-- Requires BOTH a fresh valid setup and a passing risk reassessment to resume.
CREATE TABLE IF NOT EXISTS public.prop_firm_watcher_circuit_states (
  watcher_id UUID PRIMARY KEY REFERENCES public.watchers(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  pair TEXT,
  strategy_key TEXT,
  consecutive_losses INTEGER NOT NULL DEFAULT 0,
  pause_threshold INTEGER NOT NULL DEFAULT 2,
  paused BOOLEAN NOT NULL DEFAULT false,
  pause_reason TEXT,
  paused_at TIMESTAMPTZ,
  last_trade_id TEXT,
  last_trade_outcome TEXT,
  last_trade_closed_at TIMESTAMPTZ,
  last_reassessed_at TIMESTAMPTZ,
  reassessment_passed BOOLEAN NOT NULL DEFAULT false,
  version INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

CREATE INDEX IF NOT EXISTS idx_prop_firm_circuit_user
  ON public.prop_firm_watcher_circuit_states(user_id, paused);

ALTER TABLE public.prop_firm_watcher_circuit_states ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'prop_firm_watcher_circuit_states'
      AND policyname = 'Users can view own prop firm watcher circuit state'
  ) THEN
    CREATE POLICY "Users can view own prop firm watcher circuit state"
      ON public.prop_firm_watcher_circuit_states
      FOR SELECT
      TO authenticated
      USING (auth.uid() = user_id);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'prop_firm_watcher_circuit_states'
      AND policyname = 'Service role manages prop firm watcher circuit states'
  ) THEN
    CREATE POLICY "Service role manages prop firm watcher circuit states"
      ON public.prop_firm_watcher_circuit_states
      FOR ALL
      TO service_role
      USING (true)
      WITH CHECK (true);
  END IF;
END $$;
