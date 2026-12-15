-- ============================================================================
-- Gaks AI: Persistent Atomic Watcher Consecutive-Loss Streak & Daily Reset State
-- Idempotent / production-safe for Supabase SQL Editor
-- ============================================================================

-- 1. Create persistent per-watcher daily consecutive-loss streak table
CREATE TABLE IF NOT EXISTS public.watcher_loss_streak_states (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  watcher_id UUID NOT NULL REFERENCES public.watchers(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  trading_day_key TEXT NOT NULL,
  reset_timezone TEXT NOT NULL DEFAULT 'UTC',
  reset_time TEXT NOT NULL DEFAULT '00:00',
  reset_boundary_utc TIMESTAMPTZ NOT NULL,
  next_reset_boundary_utc TIMESTAMPTZ NOT NULL,
  consecutive_losses INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_losses >= 0),
  lockout_active BOOLEAN NOT NULL DEFAULT FALSE,
  lockout_reason TEXT,
  last_trade_id TEXT,
  last_trade_outcome TEXT,
  last_trade_closed_at TIMESTAMPTZ,
  last_reset_at TIMESTAMPTZ,
  version INTEGER NOT NULL DEFAULT 0 CHECK (version >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
  CONSTRAINT watcher_loss_streak_states_watcher_unique UNIQUE (watcher_id)
);

CREATE INDEX IF NOT EXISTS idx_watcher_loss_streak_states_user_watcher
  ON public.watcher_loss_streak_states (user_id, watcher_id);

CREATE INDEX IF NOT EXISTS idx_watcher_loss_streak_states_lockout_reset
  ON public.watcher_loss_streak_states (lockout_active, next_reset_boundary_utc);

-- 2. Enable Row Level Security (RLS)
ALTER TABLE public.watcher_loss_streak_states ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view their own watcher loss streak state" ON public.watcher_loss_streak_states;
CREATE POLICY "Users can view their own watcher loss streak state"
  ON public.watcher_loss_streak_states
  FOR SELECT
  TO authenticated
  USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "Service role full access on watcher_loss_streak_states" ON public.watcher_loss_streak_states;
CREATE POLICY "Service role full access on watcher_loss_streak_states"
  ON public.watcher_loss_streak_states
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

GRANT SELECT ON public.watcher_loss_streak_states TO authenticated;
GRANT ALL ON public.watcher_loss_streak_states TO service_role;
