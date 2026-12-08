-- =========================================================================
-- SPREAD ALERT NOTIFICATION LIFECYCLE MIGRATION
-- =========================================================================
-- Persists per-watcher spread alert state (NORMAL | BLOCKED | RECOVERED),
-- distinct reason tracking, lifecycle timestamps, delivery status, and an
-- optimistic-concurrency version counter for atomic cron transitions.

ALTER TABLE IF EXISTS public.watchers
  ADD COLUMN IF NOT EXISTS spread_alert_state TEXT NOT NULL DEFAULT 'NORMAL',
  ADD COLUMN IF NOT EXISTS spread_alert_reason TEXT DEFAULT NULL,
  ADD COLUMN IF NOT EXISTS spread_alert_blocked_at TIMESTAMPTZ DEFAULT NULL,
  ADD COLUMN IF NOT EXISTS spread_alert_last_sent_at TIMESTAMPTZ DEFAULT NULL,
  ADD COLUMN IF NOT EXISTS spread_alert_recovered_at TIMESTAMPTZ DEFAULT NULL,
  ADD COLUMN IF NOT EXISTS spread_alert_delivery_status TEXT NOT NULL DEFAULT 'NONE',
  ADD COLUMN IF NOT EXISTS spread_alert_version INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS spread_alert_updated_at TIMESTAMPTZ DEFAULT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'check_watchers_spread_alert_state'
  ) THEN
    ALTER TABLE public.watchers
      ADD CONSTRAINT check_watchers_spread_alert_state
      CHECK (spread_alert_state IN ('NORMAL', 'BLOCKED', 'RECOVERED'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'check_watchers_spread_alert_delivery_status'
  ) THEN
    ALTER TABLE public.watchers
      ADD CONSTRAINT check_watchers_spread_alert_delivery_status
      CHECK (spread_alert_delivery_status IN ('NONE', 'PENDING', 'SENT', 'FAILED'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'check_watchers_spread_alert_version_non_negative'
  ) THEN
    ALTER TABLE public.watchers
      ADD CONSTRAINT check_watchers_spread_alert_version_non_negative
      CHECK (spread_alert_version >= 0);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_watchers_active_spread_alert_state
  ON public.watchers (status, spread_alert_state)
  WHERE status = 'active';

COMMENT ON COLUMN public.watchers.spread_alert_state IS 'Persistent spread notification lifecycle state: NORMAL, BLOCKED, RECOVERED';
COMMENT ON COLUMN public.watchers.spread_alert_reason IS 'Last tracked spread alert reason: BID_ASK_UNAVAILABLE, SPREAD_DATA_UNAVAILABLE, STALE_SPREAD_DATA, MARKET_DATA_QUOTA_EXHAUSTED, BLOCKED_HIGH_SPREAD';
COMMENT ON COLUMN public.watchers.spread_alert_blocked_at IS 'Timestamp when watcher first entered the current BLOCKED spread episode';
COMMENT ON COLUMN public.watchers.spread_alert_last_sent_at IS 'Timestamp of last successfully delivered spread alert or recovery Telegram message';
COMMENT ON COLUMN public.watchers.spread_alert_recovered_at IS 'Timestamp when live valid spread data verified recovery from BLOCKED state';
COMMENT ON COLUMN public.watchers.spread_alert_delivery_status IS 'Atomic delivery tracking: NONE, PENDING, SENT, FAILED';
COMMENT ON COLUMN public.watchers.spread_alert_version IS 'Monotonic optimistic-concurrency CAS counter for atomic state transitions across cron workers';
COMMENT ON COLUMN public.watchers.spread_alert_updated_at IS 'Timestamp of the last atomic spread alert state transition or lock lease update';
