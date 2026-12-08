-- Additive, production-safe migration for Administrator Stop Watcher attribution and audit indexing.
-- Does not alter existing RLS policies or remove user strategy/trade state.

ALTER TABLE IF EXISTS public.watchers
  ADD COLUMN IF NOT EXISTS stopped_by UUID NULL,
  ADD COLUMN IF NOT EXISTS stopped_by_email TEXT NULL,
  ADD COLUMN IF NOT EXISTS stop_reason TEXT NULL;

CREATE INDEX IF NOT EXISTS idx_watchers_status_stopped_at
  ON public.watchers (status, stopped_at DESC);

COMMENT ON COLUMN public.watchers.stopped_by IS 'Auth user ID of the administrator or owner who stopped this watcher';
COMMENT ON COLUMN public.watchers.stopped_by_email IS 'Email of the administrator or owner who stopped this watcher';
COMMENT ON COLUMN public.watchers.stop_reason IS 'Optional reason or audit note recorded when the watcher was stopped';
