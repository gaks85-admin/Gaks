-- ============================================================================
-- Gaks AI: Telegram Connection Hardening & Delivery Diagnostics Migration
-- Safe, idempotent migration (run in Supabase SQL Editor).
-- Never deletes user accounts, trade history, or unrelated settings.
-- ============================================================================

-- 1. Token expiration & single-use consumption tracking on telegram_connections
ALTER TABLE public.telegram_connections
  ADD COLUMN IF NOT EXISTS token_expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS token_consumed_at TIMESTAMPTZ;

-- 2. Enforce one active Gaks AI account per Telegram chat ID
CREATE UNIQUE INDEX IF NOT EXISTS idx_telegram_connections_active_chat_unique
  ON public.telegram_connections (telegram_chat_id)
  WHERE connected = true AND telegram_chat_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_telegram_connections_token_lookup
  ON public.telegram_connections (connection_token)
  WHERE connection_token IS NOT NULL;

-- 3. Server-side diagnostic events for Telegram linking & delivery (no raw secrets/tokens)
CREATE TABLE IF NOT EXISTS public.telegram_diagnostic_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_type TEXT NOT NULL,
  user_id UUID NULL,
  chat_id_masked TEXT NULL,
  token_prefix TEXT NULL,
  status TEXT NOT NULL DEFAULT 'INFO',
  reason TEXT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_telegram_diag_events_user_created
  ON public.telegram_diagnostic_events (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_telegram_diag_events_type_created
  ON public.telegram_diagnostic_events (event_type, created_at DESC);

ALTER TABLE public.telegram_diagnostic_events ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Service role full access on telegram_diagnostic_events" ON public.telegram_diagnostic_events;
CREATE POLICY "Service role full access on telegram_diagnostic_events"
  ON public.telegram_diagnostic_events
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

DROP POLICY IF EXISTS "Admin can read telegram_diagnostic_events" ON public.telegram_diagnostic_events;
CREATE POLICY "Admin can read telegram_diagnostic_events"
  ON public.telegram_diagnostic_events
  FOR SELECT
  TO authenticated
  USING (public.is_admin());

REVOKE ALL ON TABLE public.telegram_diagnostic_events FROM anon, authenticated;
GRANT SELECT ON TABLE public.telegram_diagnostic_events TO authenticated;
GRANT ALL ON TABLE public.telegram_diagnostic_events TO service_role;

-- 4. Durable Telegram signal delivery log (actual API confirmation + dedup)
CREATE TABLE IF NOT EXISTS public.telegram_delivery_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NULL,
  watcher_id UUID NULL,
  signal_id TEXT NULL,
  trade_id TEXT NULL,
  signal_fingerprint TEXT NULL,
  chat_id_masked TEXT NULL,
  status TEXT NOT NULL CHECK (status IN ('QUEUED', 'DELIVERED', 'FAILED', 'SKIPPED')),
  telegram_message_id BIGINT NULL,
  http_status INTEGER NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  error_code TEXT NULL,
  error_description TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  delivered_at TIMESTAMPTZ NULL
);

CREATE INDEX IF NOT EXISTS idx_telegram_delivery_logs_user_created
  ON public.telegram_delivery_logs (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_telegram_delivery_logs_dedup
  ON public.telegram_delivery_logs (user_id, signal_fingerprint, status);

ALTER TABLE public.telegram_delivery_logs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Service role full access on telegram_delivery_logs" ON public.telegram_delivery_logs;
CREATE POLICY "Service role full access on telegram_delivery_logs"
  ON public.telegram_delivery_logs
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

DROP POLICY IF EXISTS "Users can read own telegram_delivery_logs" ON public.telegram_delivery_logs;
CREATE POLICY "Users can read own telegram_delivery_logs"
  ON public.telegram_delivery_logs
  FOR SELECT
  TO authenticated
  USING (auth.uid() = user_id OR public.is_admin());

REVOKE ALL ON TABLE public.telegram_delivery_logs FROM anon, authenticated;
GRANT SELECT ON TABLE public.telegram_delivery_logs TO authenticated;
GRANT ALL ON TABLE public.telegram_delivery_logs TO service_role;
