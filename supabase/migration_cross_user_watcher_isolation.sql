-- ============================================================================
-- GAKS AI — ISSUE 3: CROSS-USER WATCHER DISCOVERY, ISOLATION & LOGGING
-- Idempotent / Production-Safe Migration for Supabase SQL Editor
-- ============================================================================

-- 1. Ensure authoritative admin lookup table & helper function exist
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

-- 2. Extend public.execution_logs for structured multi-user watcher branch attribution
CREATE TABLE IF NOT EXISTS public.execution_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  watcher_id UUID REFERENCES public.watchers(id) ON DELETE CASCADE,
  user_id UUID REFERENCES auth.users(id) ON DELETE CASCADE,
  pair TEXT,
  run_time TIMESTAMPTZ DEFAULT NOW(),
  logs JSONB,
  final_signal TEXT,
  decision_score NUMERIC,
  status TEXT DEFAULT 'success',
  error_message TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

ALTER TABLE public.execution_logs
  ADD COLUMN IF NOT EXISTS timeframe TEXT,
  ADD COLUMN IF NOT EXISTS account_type TEXT,
  ADD COLUMN IF NOT EXISTS execution_source TEXT DEFAULT 'cron',
  ADD COLUMN IF NOT EXISTS branch TEXT,
  ADD COLUMN IF NOT EXISTS result TEXT,
  ADD COLUMN IF NOT EXISTS rejection_reason TEXT,
  ADD COLUMN IF NOT EXISTS account_context JSONB DEFAULT '{}'::jsonb;

CREATE INDEX IF NOT EXISTS idx_execution_logs_watcher_id ON public.execution_logs(watcher_id);
CREATE INDEX IF NOT EXISTS idx_execution_logs_user_id ON public.execution_logs(user_id);
CREATE INDEX IF NOT EXISTS idx_execution_logs_run_time ON public.execution_logs(run_time DESC);
CREATE INDEX IF NOT EXISTS idx_execution_logs_user_watcher_time ON public.execution_logs(user_id, watcher_id, run_time DESC);

ALTER TABLE public.execution_logs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS admin_all_logs ON public.execution_logs;
DROP POLICY IF EXISTS "Admin can select all execution_logs" ON public.execution_logs;
CREATE POLICY "Admin can select all execution_logs"
  ON public.execution_logs
  FOR SELECT
  TO authenticated
  USING (public.is_admin());

DROP POLICY IF EXISTS user_own_logs ON public.execution_logs;
DROP POLICY IF EXISTS "Users can read own execution_logs" ON public.execution_logs;
CREATE POLICY "Users can read own execution_logs"
  ON public.execution_logs
  FOR SELECT
  TO authenticated
  USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "Service role full access on execution_logs" ON public.execution_logs;
CREATE POLICY "Service role full access on execution_logs"
  ON public.execution_logs
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

-- 3. Strict Cross-User Isolation on public.watchers
ALTER TABLE public.watchers ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS select_own_watcher ON public.watchers;
CREATE POLICY select_own_watcher
  ON public.watchers
  FOR SELECT
  TO authenticated
  USING (auth.uid() = user_id);

DROP POLICY IF EXISTS insert_own_watcher ON public.watchers;
CREATE POLICY insert_own_watcher
  ON public.watchers
  FOR INSERT
  TO authenticated
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS update_own_watcher ON public.watchers;
CREATE POLICY update_own_watcher
  ON public.watchers
  FOR UPDATE
  TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS delete_own_watcher ON public.watchers;
CREATE POLICY delete_own_watcher
  ON public.watchers
  FOR DELETE
  TO authenticated
  USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "Admin can select all watchers" ON public.watchers;
CREATE POLICY "Admin can select all watchers"
  ON public.watchers
  FOR SELECT
  TO authenticated
  USING (public.is_admin());

DROP POLICY IF EXISTS "Admin can update all watchers" ON public.watchers;
CREATE POLICY "Admin can update all watchers"
  ON public.watchers
  FOR UPDATE
  TO authenticated
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

DROP POLICY IF EXISTS "Service role full access on watchers" ON public.watchers;
CREATE POLICY "Service role full access on watchers"
  ON public.watchers
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

-- 4. Strict Cross-User Isolation on public.watcher_evaluations
ALTER TABLE public.watcher_evaluations ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can read own evaluations" ON public.watcher_evaluations;
CREATE POLICY "Users can read own evaluations"
  ON public.watcher_evaluations
  FOR SELECT
  TO authenticated
  USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can insert own evaluations" ON public.watcher_evaluations;
CREATE POLICY "Users can insert own evaluations"
  ON public.watcher_evaluations
  FOR INSERT
  TO authenticated
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can update own evaluations" ON public.watcher_evaluations;
CREATE POLICY "Users can update own evaluations"
  ON public.watcher_evaluations
  FOR UPDATE
  TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can delete own evaluations" ON public.watcher_evaluations;
CREATE POLICY "Users can delete own evaluations"
  ON public.watcher_evaluations
  FOR DELETE
  TO authenticated
  USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "Admin can select all evaluations" ON public.watcher_evaluations;
CREATE POLICY "Admin can select all evaluations"
  ON public.watcher_evaluations
  FOR SELECT
  TO authenticated
  USING (public.is_admin());

DROP POLICY IF EXISTS "Service role full access on watcher_evaluations" ON public.watcher_evaluations;
CREATE POLICY "Service role full access on watcher_evaluations"
  ON public.watcher_evaluations
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

-- 5. Strict Isolation on trading_preferences, prop_firm_settings, account_daily_risk_states & trade_learning
ALTER TABLE public.trading_preferences ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can read own trading preferences" ON public.trading_preferences;
CREATE POLICY "Users can read own trading preferences"
  ON public.trading_preferences
  FOR SELECT
  TO authenticated
  USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can insert own trading preferences" ON public.trading_preferences;
CREATE POLICY "Users can insert own trading preferences"
  ON public.trading_preferences
  FOR INSERT
  TO authenticated
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can update own trading preferences" ON public.trading_preferences;
CREATE POLICY "Users can update own trading preferences"
  ON public.trading_preferences
  FOR UPDATE
  TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "Admin can select all trading preferences" ON public.trading_preferences;
CREATE POLICY "Admin can select all trading preferences"
  ON public.trading_preferences
  FOR SELECT
  TO authenticated
  USING (public.is_admin());

DROP POLICY IF EXISTS "Service role full access on trading_preferences" ON public.trading_preferences;
CREATE POLICY "Service role full access on trading_preferences"
  ON public.trading_preferences
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

ALTER TABLE public.prop_firm_settings ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Admin can select all prop firm settings" ON public.prop_firm_settings;
CREATE POLICY "Admin can select all prop firm settings"
  ON public.prop_firm_settings
  FOR SELECT
  TO authenticated
  USING (public.is_admin());

DROP POLICY IF EXISTS "Service role full access prop firm settings" ON public.prop_firm_settings;
CREATE POLICY "Service role full access prop firm settings"
  ON public.prop_firm_settings
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

ALTER TABLE public.account_daily_risk_states ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Admin can select all daily risk states" ON public.account_daily_risk_states;
CREATE POLICY "Admin can select all daily risk states"
  ON public.account_daily_risk_states
  FOR SELECT
  TO authenticated
  USING (public.is_admin());

ALTER TABLE public.trade_learning ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Admin can select all trade learning" ON public.trade_learning;
CREATE POLICY "Admin can select all trade learning"
  ON public.trade_learning
  FOR SELECT
  TO authenticated
  USING (public.is_admin());

DROP POLICY IF EXISTS "Service role full access on trade_learning" ON public.trade_learning;
CREATE POLICY "Service role full access on trade_learning"
  ON public.trade_learning
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

-- 6. Tighten overly permissive USING (true) policies on backend-owned tables
ALTER TABLE public.signal_fingerprints ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Allow service role full access on signal_fingerprints" ON public.signal_fingerprints;
CREATE POLICY "Allow service role full access on signal_fingerprints"
  ON public.signal_fingerprints
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

DROP POLICY IF EXISTS "Users can read own signal fingerprints" ON public.signal_fingerprints;
CREATE POLICY "Users can read own signal fingerprints"
  ON public.signal_fingerprints
  FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.watchers w
      WHERE w.id = signal_fingerprints.watcher_id AND w.user_id = auth.uid()
    )
  );

DROP POLICY IF EXISTS "Admin can read all signal fingerprints" ON public.signal_fingerprints;
CREATE POLICY "Admin can read all signal fingerprints"
  ON public.signal_fingerprints
  FOR SELECT
  TO authenticated
  USING (public.is_admin());

ALTER TABLE public.market_watchers ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Allow server-side updates" ON public.market_watchers;
CREATE POLICY "Service role full access on market_watchers"
  ON public.market_watchers
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

DROP POLICY IF EXISTS "Admin can read all market_watchers" ON public.market_watchers;
CREATE POLICY "Admin can read all market_watchers"
  ON public.market_watchers
  FOR SELECT
  TO authenticated
  USING (public.is_admin());

ALTER TABLE public.telegram_connections ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Allow server-side lookups by secure token" ON public.telegram_connections;
DROP POLICY IF EXISTS "Allow server-side updates by secure token" ON public.telegram_connections;
CREATE POLICY "Service role full access on telegram_connections"
  ON public.telegram_connections
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

DROP POLICY IF EXISTS "Admin can read all telegram_connections" ON public.telegram_connections;
CREATE POLICY "Admin can read all telegram_connections"
  ON public.telegram_connections
  FOR SELECT
  TO authenticated
  USING (public.is_admin());

ALTER TABLE public.notification_logs ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Allow authenticated read on notification_logs" ON public.notification_logs;
DROP POLICY IF EXISTS "Allow authenticated insert on notification_logs" ON public.notification_logs;
CREATE POLICY "Admin can read notification_logs"
  ON public.notification_logs
  FOR SELECT
  TO authenticated
  USING (public.is_admin());

CREATE POLICY "Service role full access on notification_logs"
  ON public.notification_logs
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);
