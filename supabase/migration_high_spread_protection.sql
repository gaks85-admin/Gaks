-- =========================================================================
-- HIGH SPREAD PROTECTION MIGRATION
-- =========================================================================
-- Adds user-controlled High Spread Protection ("Don't Trade During High Spread")
-- to public.trading_preferences, defaulted to FALSE to preserve existing behavior.

-- 1. Add spread protection columns to public.trading_preferences
ALTER TABLE public.trading_preferences
ADD COLUMN IF NOT EXISTS high_spread_protection_enabled BOOLEAN NOT NULL DEFAULT FALSE,
ADD COLUMN IF NOT EXISTS max_spread_pips NUMERIC(10, 4) NOT NULL DEFAULT 2.0,
ADD COLUMN IF NOT EXISTS symbol_spread_limits JSONB NOT NULL DEFAULT '{}'::jsonb;

-- 2. Add CHECK constraints for server-side threshold bounds & JSONB object shape
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'check_trading_preferences_max_spread_pips'
  ) THEN
    ALTER TABLE public.trading_preferences
    ADD CONSTRAINT check_trading_preferences_max_spread_pips
    CHECK (max_spread_pips > 0 AND max_spread_pips <= 10000);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'check_trading_preferences_symbol_spread_limits'
  ) THEN
    ALTER TABLE public.trading_preferences
    ADD CONSTRAINT check_trading_preferences_symbol_spread_limits
    CHECK (jsonb_typeof(symbol_spread_limits) = 'object');
  END IF;
END $$;

-- 3. Ensure Row Level Security remains enforced per authenticated user
ALTER TABLE public.trading_preferences ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'trading_preferences' AND policyname = 'Users can read own trading preferences'
  ) THEN
    CREATE POLICY "Users can read own trading preferences"
      ON public.trading_preferences
      FOR SELECT
      USING (auth.uid() = user_id);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'trading_preferences' AND policyname = 'Users can insert own trading preferences'
  ) THEN
    CREATE POLICY "Users can insert own trading preferences"
      ON public.trading_preferences
      FOR INSERT
      WITH CHECK (auth.uid() = user_id);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'trading_preferences' AND policyname = 'Users can update own trading preferences'
  ) THEN
    CREATE POLICY "Users can update own trading preferences"
      ON public.trading_preferences
      FOR UPDATE
      USING (auth.uid() = user_id)
      WITH CHECK (auth.uid() = user_id);
  END IF;
END $$;
