-- ============================================================================
-- Gaks AI: Persistent Daily Loss Lockout, Account Daily Equity Baseline &
-- Authoritative Preferences Columns Migration
-- Idempotent / production-safe for Supabase SQL Editor
-- ============================================================================

-- 1. Ensure trading_preferences supports dedicated max_daily_loss column
ALTER TABLE public.trading_preferences
  ADD COLUMN IF NOT EXISTS max_daily_loss NUMERIC;

-- 2. Ensure watchers table supports position sizing & trading cost columns
ALTER TABLE public.watchers
  ADD COLUMN IF NOT EXISTS lot_size NUMERIC,
  ADD COLUMN IF NOT EXISTS expected_loss NUMERIC,
  ADD COLUMN IF NOT EXISTS risk_amount NUMERIC,
  ADD COLUMN IF NOT EXISTS contract_size NUMERIC,
  ADD COLUMN IF NOT EXISTS commission NUMERIC DEFAULT 0,
  ADD COLUMN IF NOT EXISTS swap NUMERIC DEFAULT 0;

-- 3. Persistent per-user/account daily risk state & lockout ledger
CREATE TABLE IF NOT EXISTS public.account_daily_risk_states (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  account_scope TEXT NOT NULL CHECK (account_scope IN ('personal', 'prop')),
  trading_day_key TEXT NOT NULL,
  reset_boundary_utc TIMESTAMPTZ NOT NULL,
  next_reset_boundary_utc TIMESTAMPTZ NOT NULL,
  configured_limit_amount NUMERIC NOT NULL,
  start_of_day_equity NUMERIC NOT NULL,
  current_equity NUMERIC NOT NULL,
  realized_pnl_today NUMERIC NOT NULL DEFAULT 0,
  floating_pnl NUMERIC NOT NULL DEFAULT 0,
  trading_costs_today NUMERIC NOT NULL DEFAULT 0,
  daily_pnl NUMERIC NOT NULL DEFAULT 0,
  daily_loss NUMERIC NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'NORMAL' CHECK (status IN ('NORMAL', 'DAILY_LOSS_LOCKED', 'RECOVERED')),
  locked_at TIMESTAMPTZ,
  lock_reason TEXT,
  breach_equity NUMERIC,
  breach_daily_loss NUMERIC,
  alert_delivery_status TEXT NOT NULL DEFAULT 'NONE' CHECK (alert_delivery_status IN ('NONE', 'PENDING', 'SENT', 'FAILED')),
  alert_sent_at TIMESTAMPTZ,
  recovery_sent_at TIMESTAMPTZ,
  reserved_risk_amount NUMERIC NOT NULL DEFAULT 0,
  reservation_expires_at TIMESTAMPTZ,
  version INTEGER NOT NULL DEFAULT 0,
  last_snapshot_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
  CONSTRAINT account_daily_risk_states_user_scope_unique UNIQUE (user_id, account_scope)
);

CREATE INDEX IF NOT EXISTS idx_account_daily_risk_states_user_scope
  ON public.account_daily_risk_states (user_id, account_scope);

CREATE INDEX IF NOT EXISTS idx_account_daily_risk_states_status
  ON public.account_daily_risk_states (status, next_reset_boundary_utc);

-- 4. Enable Row Level Security (RLS)
ALTER TABLE public.account_daily_risk_states ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view their own daily risk state" ON public.account_daily_risk_states;
CREATE POLICY "Users can view their own daily risk state"
  ON public.account_daily_risk_states
  FOR SELECT
  TO authenticated
  USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "Service role full access on account_daily_risk_states" ON public.account_daily_risk_states;
CREATE POLICY "Service role full access on account_daily_risk_states"
  ON public.account_daily_risk_states
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

GRANT SELECT ON public.account_daily_risk_states TO authenticated;
GRANT ALL ON public.account_daily_risk_states TO service_role;
