-- Idempotent migration for Explainability Engine (public.watcher_evaluations)
-- Fixes PostgreSQL 32-bit INTEGER overflow (e.g. 13-digit millisecond values like 1798018812871)
-- by upgrading millisecond numeric columns scan_duration_ms and gemini_duration_ms to BIGINT
-- without recreating the table or modifying unrelated columns.

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'watcher_evaluations'
      AND column_name = 'scan_duration_ms'
      AND data_type = 'integer'
  ) THEN
    ALTER TABLE public.watcher_evaluations
      ALTER COLUMN scan_duration_ms TYPE BIGINT
      USING scan_duration_ms::BIGINT;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'watcher_evaluations'
      AND column_name = 'gemini_duration_ms'
      AND data_type = 'integer'
  ) THEN
    ALTER TABLE public.watcher_evaluations
      ALTER COLUMN gemini_duration_ms TYPE BIGINT
      USING gemini_duration_ms::BIGINT;
  END IF;
END $$;

-- Ensure index on created_at exists for chronological reading and sorting
CREATE INDEX IF NOT EXISTS idx_watcher_eval_created_at
  ON public.watcher_evaluations(created_at DESC);
