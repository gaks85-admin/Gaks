-- ============================================================================
-- GAKS AI — CRITICAL SECURITY HARDENING MIGRATION
-- ============================================================================
-- Idempotent, production-safe SQL migration addressing:
--   1. Privilege escalation prevention on public.profiles (protected column
--      trigger + strict RLS WITH CHECK + removal of anon privileges).
--   2. Server-only isolation for public.user_api_keys (no client reads/writes
--      of encrypted API key ciphertexts or forged key statuses).
--   3. Strict scoping on public.telegram_connections (prevents spoofing
--      connected=true or foreign telegram_chat_id while preserving client token
--      initiation and realtime status subscriptions).
--   4. Removal of overly permissive policies (economic_events missing
--      TO service_role, strategies USING(true), zero-UUID backtest_datasets).
--   5. Replacement of hardcoded email admin checks with public.is_admin().
--   6. Security hardening for SECURITY DEFINER RPCs (caller authorization check,
--      explicit search_path = public, restricted EXECUTE grants).
--   7. RLS enforcement on operational/telemetry tables (gemini_daily_usage,
--      system_settings, system_health_logs, notification_history, backtest_*).
--
-- IMPORTANT: Review carefully and execute manually in Supabase SQL Editor.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Authoritative Admin Lookup & Function Execution Hardening
-- ----------------------------------------------------------------------------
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

-- ----------------------------------------------------------------------------
-- 2. Profiles: RLS Policies & Protected Column Trigger
-- ----------------------------------------------------------------------------
ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can read own profile" ON public.profiles;
CREATE POLICY "Users can read own profile"
  ON public.profiles
  FOR SELECT
  TO authenticated
  USING (auth.uid() = id OR public.is_admin());

DROP POLICY IF EXISTS "Users can insert own profile" ON public.profiles;
CREATE POLICY "Users can insert own profile"
  ON public.profiles
  FOR INSERT
  TO authenticated
  WITH CHECK (auth.uid() = id);

DROP POLICY IF EXISTS "Users can update own profile" ON public.profiles;
CREATE POLICY "Users can update own profile"
  ON public.profiles
  FOR UPDATE
  TO authenticated
  USING (auth.uid() = id)
  WITH CHECK (auth.uid() = id);

DROP POLICY IF EXISTS "Service role full access on profiles" ON public.profiles;
CREATE POLICY "Service role full access on profiles"
  ON public.profiles
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

CREATE OR REPLACE FUNCTION public.protect_profile_sensitive_columns()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  caller_role TEXT := COALESCE(auth.role(), '');
  jwt_email TEXT := NULLIF(auth.jwt() ->> 'email', '');
BEGIN
  IF caller_role IN ('authenticated', 'anon') THEN
    IF TG_OP = 'INSERT' THEN
      NEW.id := auth.uid();
      IF jwt_email IS NOT NULL THEN
        NEW.email := jwt_email;
      END IF;
      NEW.role := 'user';
      NEW.subscription_plan := 'Free';
      NEW.telegram_connected := false;
      NEW.gemini_status := 'READY';
      NEW.gemini_last_error := NULL;
      NEW.gemini_last_checked := NULL;
    ELSIF TG_OP = 'UPDATE' THEN
      IF NEW.id IS DISTINCT FROM OLD.id
         OR NEW.email IS DISTINCT FROM OLD.email
         OR NEW.role IS DISTINCT FROM OLD.role
         OR NEW.subscription_plan IS DISTINCT FROM OLD.subscription_plan
         OR NEW.telegram_connected IS DISTINCT FROM OLD.telegram_connected
         OR NEW.gemini_status IS DISTINCT FROM OLD.gemini_status
         OR NEW.gemini_last_error IS DISTINCT FROM OLD.gemini_last_error
         OR NEW.gemini_last_checked IS DISTINCT FROM OLD.gemini_last_checked THEN
        RAISE EXCEPTION 'Unauthorized modification of protected profile fields'
          USING ERRCODE = '42501';
      END IF;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.protect_profile_sensitive_columns() FROM PUBLIC, anon;

DROP TRIGGER IF EXISTS protect_profile_sensitive_columns_trigger ON public.profiles;
CREATE TRIGGER protect_profile_sensitive_columns_trigger
  BEFORE INSERT OR UPDATE ON public.profiles
  FOR EACH ROW
  EXECUTE FUNCTION public.protect_profile_sensitive_columns();

CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  INSERT INTO public.profiles (id, full_name, email, avatar_url, subscription_plan, telegram_connected, role)
  VALUES (
    NEW.id,
    COALESCE(NEW.raw_user_meta_data->>'full_name', NEW.email),
    NEW.email,
    NEW.raw_user_meta_data->>'avatar_url',
    'Free',
    false,
    'user'
  )
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.trading_preferences (user_id)
  VALUES (NEW.id)
  ON CONFLICT (user_id) DO NOTHING;

  RETURN NEW;
END;
$$;

-- ----------------------------------------------------------------------------
-- 3. User Gemini API Keys: Strictly Server-Only Access
-- ----------------------------------------------------------------------------
-- Browser UI communicates exclusively through /api/gemini/keys using service_role.
-- Direct client reads (even encrypted ciphertexts) and status forgeries are blocked.
ALTER TABLE public.user_api_keys ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can read own API keys" ON public.user_api_keys;
DROP POLICY IF EXISTS "Users can insert own API keys" ON public.user_api_keys;
DROP POLICY IF EXISTS "Users can update own API keys" ON public.user_api_keys;
DROP POLICY IF EXISTS "Users can delete own API keys" ON public.user_api_keys;
DROP POLICY IF EXISTS "Service role full access on user_api_keys" ON public.user_api_keys;

CREATE POLICY "Service role full access on user_api_keys"
  ON public.user_api_keys
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

REVOKE ALL ON TABLE public.user_api_keys FROM anon, authenticated;

-- ----------------------------------------------------------------------------
-- 4. Telegram Connections: Prevent Spoofed Connected States / Chat Hijacking
-- ----------------------------------------------------------------------------
ALTER TABLE public.telegram_connections ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can read own telegram connections" ON public.telegram_connections;
CREATE POLICY "Users can read own telegram connections"
  ON public.telegram_connections
  FOR SELECT
  TO authenticated
  USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can insert own telegram connections" ON public.telegram_connections;
CREATE POLICY "Users can insert own telegram connections"
  ON public.telegram_connections
  FOR INSERT
  TO authenticated
  WITH CHECK (
    auth.uid() = user_id
    AND connected = false
    AND telegram_chat_id IS NULL
    AND telegram_user_id IS NULL
  );

DROP POLICY IF EXISTS "Users can update own telegram connections" ON public.telegram_connections;
CREATE POLICY "Users can update own telegram connections"
  ON public.telegram_connections
  FOR UPDATE
  TO authenticated
  USING (auth.uid() = user_id AND connected = false)
  WITH CHECK (
    auth.uid() = user_id
    AND connected = false
    AND telegram_chat_id IS NULL
    AND telegram_user_id IS NULL
  );

DROP POLICY IF EXISTS "Users can delete own telegram connections" ON public.telegram_connections;

DROP POLICY IF EXISTS "Admin can read all telegram_connections" ON public.telegram_connections;
CREATE POLICY "Admin can read all telegram_connections"
  ON public.telegram_connections
  FOR SELECT
  TO authenticated
  USING (public.is_admin());

DROP POLICY IF EXISTS "Service role full access on telegram_connections" ON public.telegram_connections;
CREATE POLICY "Service role full access on telegram_connections"
  ON public.telegram_connections
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

CREATE OR REPLACE FUNCTION public.handle_telegram_connections_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;

-- ----------------------------------------------------------------------------
-- 5. Strategies: Scope Private Custom Strategies to Owners & Admins
-- ----------------------------------------------------------------------------
ALTER TABLE public.strategies ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS select_all_strategies ON public.strategies;
DROP POLICY IF EXISTS select_own_or_default_strategies ON public.strategies;
CREATE POLICY select_own_or_default_strategies
  ON public.strategies
  FOR SELECT
  TO authenticated
  USING (is_default = true OR auth.uid() = user_id OR public.is_admin());

DROP POLICY IF EXISTS insert_own_strategies ON public.strategies;
CREATE POLICY insert_own_strategies
  ON public.strategies
  FOR INSERT
  TO authenticated
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS update_own_strategies ON public.strategies;
CREATE POLICY update_own_strategies
  ON public.strategies
  FOR UPDATE
  TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS delete_own_strategies ON public.strategies;
CREATE POLICY delete_own_strategies
  ON public.strategies
  FOR DELETE
  TO authenticated
  USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "Service role full access on strategies" ON public.strategies;
CREATE POLICY "Service role full access on strategies"
  ON public.strategies
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

-- ----------------------------------------------------------------------------
-- 6. Economic Events: Fix Missing TO service_role Clause
-- ----------------------------------------------------------------------------
ALTER TABLE public.economic_events ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Allow public read on economic_events" ON public.economic_events;
DROP POLICY IF EXISTS "Allow authenticated read on economic_events" ON public.economic_events;
CREATE POLICY "Allow authenticated read on economic_events"
  ON public.economic_events
  FOR SELECT
  TO authenticated
  USING (true);

DROP POLICY IF EXISTS "Allow service role full access on economic_events" ON public.economic_events;
CREATE POLICY "Allow service role full access on economic_events"
  ON public.economic_events
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

-- ----------------------------------------------------------------------------
-- 7. Prop Firm RPC & Trigger Hardening
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.handle_prop_firm_settings_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.enforce_monotonic_prop_firm_hwm()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF OLD.account_size IS NOT DISTINCT FROM NEW.account_size
     AND OLD.firm_name IS NOT DISTINCT FROM NEW.firm_name
     AND OLD.account_phase IS NOT DISTINCT FROM NEW.account_phase THEN
    NEW.high_watermark_balance := GREATEST(
      COALESCE(OLD.high_watermark_balance, OLD.account_size, 0),
      COALESCE(NEW.high_watermark_balance, OLD.high_watermark_balance, OLD.account_size, 0)
    );
    NEW.high_watermark_equity := GREATEST(
      COALESCE(OLD.high_watermark_equity, OLD.account_size, 0),
      COALESCE(NEW.high_watermark_equity, OLD.high_watermark_equity, OLD.account_size, 0)
    );
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.sync_prop_firm_high_watermarks(
  p_user_id UUID,
  p_candidate_balance NUMERIC,
  p_candidate_equity NUMERIC
)
RETURNS TABLE (
  high_watermark_balance NUMERIC,
  high_watermark_equity NUMERIC
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF auth.role() <> 'service_role' AND auth.uid() IS DISTINCT FROM p_user_id THEN
    RAISE EXCEPTION 'Unauthorized high-watermark modification'
      USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  UPDATE public.prop_firm_settings AS pfs
  SET
    high_watermark_balance = GREATEST(
      COALESCE(pfs.high_watermark_balance, pfs.account_size, 0),
      COALESCE(p_candidate_balance, 0)
    ),
    high_watermark_equity = GREATEST(
      COALESCE(pfs.high_watermark_equity, pfs.account_size, 0),
      COALESCE(p_candidate_equity, 0)
    ),
    updated_at = NOW()
  WHERE pfs.user_id = p_user_id
  RETURNING pfs.high_watermark_balance, pfs.high_watermark_equity;
END;
$$;

REVOKE ALL ON FUNCTION public.sync_prop_firm_high_watermarks(UUID, NUMERIC, NUMERIC) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sync_prop_firm_high_watermarks(UUID, NUMERIC, NUMERIC) TO authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 8. Explicit WITH CHECK, TO authenticated, and is_admin() Standardization
-- ----------------------------------------------------------------------------
-- trading_preferences
ALTER TABLE public.trading_preferences ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Users can read own trading preferences" ON public.trading_preferences;
CREATE POLICY "Users can read own trading preferences"
  ON public.trading_preferences FOR SELECT TO authenticated USING (auth.uid() = user_id);
DROP POLICY IF EXISTS "Users can insert own trading preferences" ON public.trading_preferences;
CREATE POLICY "Users can insert own trading preferences"
  ON public.trading_preferences FOR INSERT TO authenticated WITH CHECK (auth.uid() = user_id);
DROP POLICY IF EXISTS "Users can update own trading preferences" ON public.trading_preferences;
CREATE POLICY "Users can update own trading preferences"
  ON public.trading_preferences FOR UPDATE TO authenticated USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);

-- watchlist_items
ALTER TABLE public.watchlist_items ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Users can read own watchlist items" ON public.watchlist_items;
CREATE POLICY "Users can read own watchlist items"
  ON public.watchlist_items FOR SELECT TO authenticated USING (auth.uid() = user_id);
DROP POLICY IF EXISTS "Users can insert own watchlist items" ON public.watchlist_items;
CREATE POLICY "Users can insert own watchlist items"
  ON public.watchlist_items FOR INSERT TO authenticated WITH CHECK (auth.uid() = user_id);
DROP POLICY IF EXISTS "Users can update own watchlist items" ON public.watchlist_items;
CREATE POLICY "Users can update own watchlist items"
  ON public.watchlist_items FOR UPDATE TO authenticated USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);
DROP POLICY IF EXISTS "Users can delete own watchlist items" ON public.watchlist_items;
CREATE POLICY "Users can delete own watchlist items"
  ON public.watchlist_items FOR DELETE TO authenticated USING (auth.uid() = user_id);

-- reconciliation_alerts
ALTER TABLE public.reconciliation_alerts ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Users can read own alerts" ON public.reconciliation_alerts;
CREATE POLICY "Users can read own alerts"
  ON public.reconciliation_alerts FOR SELECT TO authenticated USING (auth.uid() = user_id OR public.is_admin());
DROP POLICY IF EXISTS "Users can update own alerts" ON public.reconciliation_alerts;
CREATE POLICY "Users can update own alerts"
  ON public.reconciliation_alerts FOR UPDATE TO authenticated USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);
DROP POLICY IF EXISTS "Service role full access on reconciliation_alerts" ON public.reconciliation_alerts;
CREATE POLICY "Service role full access on reconciliation_alerts"
  ON public.reconciliation_alerts FOR ALL TO service_role USING (true) WITH CHECK (true);

-- profit_goals
ALTER TABLE public.profit_goals ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Users can read own profit goals" ON public.profit_goals;
CREATE POLICY "Users can read own profit goals"
  ON public.profit_goals FOR SELECT TO authenticated USING (auth.uid() = user_id);
DROP POLICY IF EXISTS "Users can insert own profit goals" ON public.profit_goals;
CREATE POLICY "Users can insert own profit goals"
  ON public.profit_goals FOR INSERT TO authenticated WITH CHECK (auth.uid() = user_id);
DROP POLICY IF EXISTS "Users can update own profit goals" ON public.profit_goals;
CREATE POLICY "Users can update own profit goals"
  ON public.profit_goals FOR UPDATE TO authenticated USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);
DROP POLICY IF EXISTS "Users can delete own profit goals" ON public.profit_goals;
CREATE POLICY "Users can delete own profit goals"
  ON public.profit_goals FOR DELETE TO authenticated USING (auth.uid() = user_id);
DROP POLICY IF EXISTS "Service role full access on profit_goals" ON public.profit_goals;
CREATE POLICY "Service role full access on profit_goals"
  ON public.profit_goals FOR ALL TO service_role USING (true) WITH CHECK (true);

-- signals
ALTER TABLE public.signals ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS select_own_signals ON public.signals;
CREATE POLICY select_own_signals
  ON public.signals FOR SELECT TO authenticated USING (auth.uid() = user_id);
DROP POLICY IF EXISTS admin_select_signals ON public.signals;
CREATE POLICY admin_select_signals
  ON public.signals FOR SELECT TO authenticated USING (public.is_admin());
DROP POLICY IF EXISTS "Service role full access on signals" ON public.signals;
CREATE POLICY "Service role full access on signals"
  ON public.signals FOR ALL TO service_role USING (true) WITH CHECK (true);

-- trade_learning
ALTER TABLE public.trade_learning ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Users can read own trade learning" ON public.trade_learning;
CREATE POLICY "Users can read own trade learning"
  ON public.trade_learning FOR SELECT TO authenticated USING (auth.uid() = user_id);
DROP POLICY IF EXISTS "Users can insert own trade learning" ON public.trade_learning;
CREATE POLICY "Users can insert own trade learning"
  ON public.trade_learning FOR INSERT TO authenticated WITH CHECK (auth.uid() = user_id);
DROP POLICY IF EXISTS "Users can update own trade learning" ON public.trade_learning;
CREATE POLICY "Users can update own trade learning"
  ON public.trade_learning FOR UPDATE TO authenticated USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);
DROP POLICY IF EXISTS "Users can delete own trade learning" ON public.trade_learning;
CREATE POLICY "Users can delete own trade learning"
  ON public.trade_learning FOR DELETE TO authenticated USING (auth.uid() = user_id);
DROP POLICY IF EXISTS "Admin can select all trade learning" ON public.trade_learning;
CREATE POLICY "Admin can select all trade learning"
  ON public.trade_learning FOR SELECT TO authenticated USING (public.is_admin());
DROP POLICY IF EXISTS "Service role full access" ON public.trade_learning;
DROP POLICY IF EXISTS "Service role full access on trade_learning" ON public.trade_learning;
CREATE POLICY "Service role full access on trade_learning"
  ON public.trade_learning FOR ALL TO service_role USING (true) WITH CHECK (true);

-- prop_firm_settings admin policy standardization
ALTER TABLE public.prop_firm_settings ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Admin can select all prop firm settings" ON public.prop_firm_settings;
CREATE POLICY "Admin can select all prop firm settings"
  ON public.prop_firm_settings FOR SELECT TO authenticated USING (public.is_admin());

-- ----------------------------------------------------------------------------
-- 9. Backtest Tables: Remove Legacy Zero-UUID / Hardcoded Email Policies
-- ----------------------------------------------------------------------------
ALTER TABLE public.backtest_datasets ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Users can manage own datasets" ON public.backtest_datasets;
DROP POLICY IF EXISTS "Admins can view backtest_datasets" ON public.backtest_datasets;
CREATE POLICY "Admins and creators can manage backtest_datasets"
  ON public.backtest_datasets FOR ALL TO authenticated
  USING (public.is_admin() OR created_by = auth.uid())
  WITH CHECK (public.is_admin() OR created_by = auth.uid());
DROP POLICY IF EXISTS "Service role full access on backtest_datasets" ON public.backtest_datasets;
CREATE POLICY "Service role full access on backtest_datasets"
  ON public.backtest_datasets FOR ALL TO service_role USING (true) WITH CHECK (true);

ALTER TABLE public.backtest_candles ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Admins can view backtest_candles" ON public.backtest_candles;
CREATE POLICY "Admins and creators can view backtest_candles"
  ON public.backtest_candles FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.backtest_datasets d
      WHERE d.id = backtest_candles.dataset_id
        AND (public.is_admin() OR d.created_by = auth.uid())
    )
  );
DROP POLICY IF EXISTS "Service role full access on backtest_candles" ON public.backtest_candles;
CREATE POLICY "Service role full access on backtest_candles"
  ON public.backtest_candles FOR ALL TO service_role USING (true) WITH CHECK (true);

ALTER TABLE public.backtest_runs ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Users can manage own runs" ON public.backtest_runs;
DROP POLICY IF EXISTS "Admins and creators can manage backtest_runs" ON public.backtest_runs;
CREATE POLICY "Admins and creators can manage backtest_runs"
  ON public.backtest_runs FOR ALL TO authenticated
  USING (public.is_admin() OR created_by = auth.uid())
  WITH CHECK (public.is_admin() OR created_by = auth.uid());
DROP POLICY IF EXISTS "Service role full access on backtest_runs" ON public.backtest_runs;
CREATE POLICY "Service role full access on backtest_runs"
  ON public.backtest_runs FOR ALL TO service_role USING (true) WITH CHECK (true);

ALTER TABLE public.backtest_stress_suites ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Admin full access on backtest_stress_suites" ON public.backtest_stress_suites;
CREATE POLICY "Admin full access on backtest_stress_suites"
  ON public.backtest_stress_suites FOR ALL TO authenticated
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

ALTER TABLE public.backtest_scientific_experiments ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Admin full access on backtest_scientific_experiments" ON public.backtest_scientific_experiments;
CREATE POLICY "Admin full access on backtest_scientific_experiments"
  ON public.backtest_scientific_experiments FOR ALL TO authenticated
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

-- ----------------------------------------------------------------------------
-- 10. Server-Only Operational & Telemetry Tables (Guarded Idempotently)
-- ----------------------------------------------------------------------------
DO $$
BEGIN
  IF to_regclass('public.gemini_daily_usage') IS NOT NULL THEN
    ALTER TABLE public.gemini_daily_usage ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS "Service role full access on gemini_daily_usage" ON public.gemini_daily_usage;
    CREATE POLICY "Service role full access on gemini_daily_usage"
      ON public.gemini_daily_usage FOR ALL TO service_role USING (true) WITH CHECK (true);
    DROP POLICY IF EXISTS "Admin can read gemini_daily_usage" ON public.gemini_daily_usage;
    CREATE POLICY "Admin can read gemini_daily_usage"
      ON public.gemini_daily_usage FOR SELECT TO authenticated USING (public.is_admin());
    REVOKE ALL ON TABLE public.gemini_daily_usage FROM anon;
  END IF;

  IF to_regclass('public.system_settings') IS NOT NULL THEN
    ALTER TABLE public.system_settings ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS "Service role full access on system_settings" ON public.system_settings;
    CREATE POLICY "Service role full access on system_settings"
      ON public.system_settings FOR ALL TO service_role USING (true) WITH CHECK (true);
    DROP POLICY IF EXISTS "Admin can read system_settings" ON public.system_settings;
    CREATE POLICY "Admin can read system_settings"
      ON public.system_settings FOR SELECT TO authenticated USING (public.is_admin());
    REVOKE ALL ON TABLE public.system_settings FROM anon;
  END IF;

  IF to_regclass('public.system_health_logs') IS NOT NULL THEN
    ALTER TABLE public.system_health_logs ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS "Service role full access on system_health_logs" ON public.system_health_logs;
    CREATE POLICY "Service role full access on system_health_logs"
      ON public.system_health_logs FOR ALL TO service_role USING (true) WITH CHECK (true);
    DROP POLICY IF EXISTS "Admin can read system_health_logs" ON public.system_health_logs;
    CREATE POLICY "Admin can read system_health_logs"
      ON public.system_health_logs FOR SELECT TO authenticated USING (public.is_admin());
    REVOKE ALL ON TABLE public.system_health_logs FROM anon;
  END IF;

  IF to_regclass('public.notification_history') IS NOT NULL THEN
    ALTER TABLE public.notification_history ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS "Service role full access on notification_history" ON public.notification_history;
    CREATE POLICY "Service role full access on notification_history"
      ON public.notification_history FOR ALL TO service_role USING (true) WITH CHECK (true);
    DROP POLICY IF EXISTS "Admin can read notification_history" ON public.notification_history;
    CREATE POLICY "Admin can read notification_history"
      ON public.notification_history FOR SELECT TO authenticated USING (public.is_admin());
    REVOKE ALL ON TABLE public.notification_history FROM anon;
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 11. Defense-in-Depth: Revoke Anonymous Role Privileges on Private Tables
-- ----------------------------------------------------------------------------
REVOKE ALL ON TABLE
  public.profiles,
  public.trading_preferences,
  public.watchlist_items,
  public.user_api_keys,
  public.telegram_connections,
  public.signals,
  public.market_watchers,
  public.strategies,
  public.watchers,
  public.notification_logs,
  public.watcher_evaluations,
  public.trade_learning,
  public.reconciliation_alerts,
  public.signal_fingerprints,
  public.profit_goals,
  public.economic_events,
  public.execution_logs,
  public.app_admins,
  public.prop_firm_settings,
  public.prop_firm_account_risk_states,
  public.prop_firm_watcher_circuit_states,
  public.account_daily_risk_states,
  public.backtest_datasets,
  public.backtest_candles,
  public.backtest_runs,
  public.backtest_trades,
  public.backtest_trade_events,
  public.backtest_import_runs,
  public.backtest_stress_suites,
  public.backtest_scientific_experiments
FROM anon;
