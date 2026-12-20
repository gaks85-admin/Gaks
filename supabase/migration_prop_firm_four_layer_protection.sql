-- ============================================================================
-- Migration: Four-Layer Prop-Firm Account Protection System
-- ============================================================================
-- Idempotent, additive migration that:
-- 1. Adds approved four-layer protection threshold columns to
--    public.prop_firm_settings without overwriting existing user values.
-- 2. Extends public.prop_firm_account_risk_states with persisted daily loss
--    baselines, rolling five-trading-day P&L history, account-wide loss streak
--    pause state, 24-hour red-day cooldown, 7% overall drawdown safety pause,
--    and recovery authorization audit fields.
-- 3. Widens risk_mode check constraint to include 'SURVIVAL'.
--
-- Does NOT modify personal-account settings or delete historical records.
-- ============================================================================

-- 1. Approved four-layer threshold columns on public.prop_firm_settings
ALTER TABLE public.prop_firm_settings
  ADD COLUMN IF NOT EXISTS ai_hard_daily_ceiling_pct NUMERIC NOT NULL DEFAULT 1.5,
  ADD COLUMN IF NOT EXISTS survival_daily_budget_pct NUMERIC NOT NULL DEFAULT 0.25,
  ADD COLUMN IF NOT EXISTS rolling_five_day_loss_cap_pct NUMERIC NOT NULL DEFAULT 3.5,
  ADD COLUMN IF NOT EXISTS overall_drawdown_pause_pct NUMERIC NOT NULL DEFAULT 7.0,
  ADD COLUMN IF NOT EXISTS account_consecutive_loss_pause_threshold INTEGER NOT NULL DEFAULT 3,
  ADD COLUMN IF NOT EXISTS consecutive_red_days_cooldown_threshold INTEGER NOT NULL DEFAULT 2,
  ADD COLUMN IF NOT EXISTS red_day_cooldown_hours NUMERIC NOT NULL DEFAULT 24;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'prop_firm_settings_ai_hard_daily_ceiling_check'
  ) THEN
    ALTER TABLE public.prop_firm_settings
      ADD CONSTRAINT prop_firm_settings_ai_hard_daily_ceiling_check
      CHECK (ai_hard_daily_ceiling_pct > 0 AND ai_hard_daily_ceiling_pct <= 1.5);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'prop_firm_settings_survival_budget_check'
  ) THEN
    ALTER TABLE public.prop_firm_settings
      ADD CONSTRAINT prop_firm_settings_survival_budget_check
      CHECK (survival_daily_budget_pct > 0 AND survival_daily_budget_pct <= 1.5);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'prop_firm_settings_rolling_5d_cap_check'
  ) THEN
    ALTER TABLE public.prop_firm_settings
      ADD CONSTRAINT prop_firm_settings_rolling_5d_cap_check
      CHECK (rolling_five_day_loss_cap_pct > 0 AND rolling_five_day_loss_cap_pct <= 100);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'prop_firm_settings_dd_safety_pause_check'
  ) THEN
    ALTER TABLE public.prop_firm_settings
      ADD CONSTRAINT prop_firm_settings_dd_safety_pause_check
      CHECK (overall_drawdown_pause_pct > 0 AND overall_drawdown_pause_pct <= 100);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'prop_firm_settings_acct_streak_threshold_check'
  ) THEN
    ALTER TABLE public.prop_firm_settings
      ADD CONSTRAINT prop_firm_settings_acct_streak_threshold_check
      CHECK (account_consecutive_loss_pause_threshold >= 1 AND account_consecutive_loss_pause_threshold <= 20);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'prop_firm_settings_red_days_threshold_check'
  ) THEN
    ALTER TABLE public.prop_firm_settings
      ADD CONSTRAINT prop_firm_settings_red_days_threshold_check
      CHECK (consecutive_red_days_cooldown_threshold >= 1 AND consecutive_red_days_cooldown_threshold <= 10);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'prop_firm_settings_red_day_cooldown_hours_check'
  ) THEN
    ALTER TABLE public.prop_firm_settings
      ADD CONSTRAINT prop_firm_settings_red_day_cooldown_hours_check
      CHECK (red_day_cooldown_hours >= 1 AND red_day_cooldown_hours <= 168);
  END IF;
END $$;

-- 2. Persisted four-layer state columns on public.prop_firm_account_risk_states
ALTER TABLE public.prop_firm_account_risk_states
  ADD COLUMN IF NOT EXISTS daily_start_balance NUMERIC,
  ADD COLUMN IF NOT EXISTS daily_start_equity NUMERIC,
  ADD COLUMN IF NOT EXISTS rolling_five_day_pnl NUMERIC NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS rolling_five_day_loss NUMERIC NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS daily_pnl_history JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS account_consecutive_losses INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS account_streak_paused BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS account_streak_pause_reason TEXT,
  ADD COLUMN IF NOT EXISTS account_streak_paused_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS consecutive_red_days INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS cooldown_until TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS drawdown_safety_paused BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS drawdown_safety_pause_reason TEXT,
  ADD COLUMN IF NOT EXISTS drawdown_safety_paused_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS drawdown_pause_authorized_dd_pct NUMERIC,
  ADD COLUMN IF NOT EXISTS account_recovery_reset_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS recovery_authorized_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS recovery_authorized_by TEXT,
  ADD COLUMN IF NOT EXISTS recovery_authorization_note TEXT;

-- 3. Widen risk_mode CHECK constraint to allow 'SURVIVAL'
DO $$
DECLARE
  existing_constraint_name TEXT;
BEGIN
  SELECT c.conname INTO existing_constraint_name
  FROM pg_constraint c
  JOIN pg_class t ON c.conrelid = t.oid
  JOIN pg_namespace n ON t.relnamespace = n.oid
  WHERE n.nspname = 'public'
    AND t.relname = 'prop_firm_account_risk_states'
    AND c.contype = 'c'
    AND pg_get_constraintdef(c.oid) ILIKE '%risk_mode%';

  IF existing_constraint_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE public.prop_firm_account_risk_states DROP CONSTRAINT %I', existing_constraint_name);
  END IF;

  ALTER TABLE public.prop_firm_account_risk_states
    ADD CONSTRAINT prop_firm_account_risk_states_risk_mode_check
    CHECK (risk_mode IN ('NORMAL', 'CAUTIOUS', 'SURVIVAL', 'REDUCED', 'PAUSED'));
END $$;
