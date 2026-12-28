-- ============================================================================
-- GAKS AI — REAL-TIME ADMIN MONITORING & TELEGRAM ALERT SYSTEM MIGRATION
-- ============================================================================
-- Idempotent, production-safe SQL migration introducing:
--   1. public.admin_monitoring_settings      (separate encrypted admin alert destination & rules)
--   2. public.monitoring_incidents           (deduplicated active & resolved platform incidents)
--   3. public.monitoring_notification_outbox (durable delivery queue, retries & failure logs)
--   4. public.monitoring_service_health      (lightweight service health snapshots & timestamps)
--   5. public.monitoring_event_counters      (cross-instance rolling threshold & actor counters)
--   6. Concurrency-safe RPC functions using pg_advisory_xact_lock for Vercel multi-instance safety
--
-- SECURITY:
--   - All monitoring tables are strictly restricted to service_role only.
--   - Zero access for anon or authenticated roles.
--   - IMPORTANT: Review carefully and execute manually in Supabase SQL Editor.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Admin Monitoring Settings (Single Global Config Row: id = 'global')
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.admin_monitoring_settings (
  id TEXT PRIMARY KEY DEFAULT 'global',
  enabled BOOLEAN NOT NULL DEFAULT true,
  admin_telegram_chat_id_encrypted TEXT,
  admin_telegram_chat_id_masked TEXT,
  admin_telegram_username TEXT,
  admin_telegram_linked_at TIMESTAMPTZ,
  admin_link_token_hash TEXT,
  admin_link_token_expires_at TIMESTAMPTZ,
  categories JSONB NOT NULL DEFAULT '{
    "twelve_data": true,
    "gemini": true,
    "supabase": true,
    "market_watcher": true,
    "security": true,
    "app_infra": true
  }'::jsonb,
  thresholds JSONB NOT NULL DEFAULT '{
    "twelveDataLowCreditsPct": 20,
    "twelveDataMinRemainingCredits": 50,
    "twelveDataRespectReserve": true,
    "geminiFailureThreshold": 3,
    "dbFailureThreshold": 3,
    "watcherScanFailureThreshold": 3,
    "cronFailureThreshold": 2,
    "cronSlowThresholdMs": 42000,
    "securityFailureThreshold": 5,
    "defaultCooldownMinutes": 15,
    "escalationCooldownMinutes": 30
  }'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by TEXT
);

INSERT INTO public.admin_monitoring_settings (id)
VALUES ('global')
ON CONFLICT (id) DO NOTHING;

-- ----------------------------------------------------------------------------
-- 2. Monitoring Incidents (Deduplicated Active + Resolved Incident History)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.monitoring_incidents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  incident_key TEXT NOT NULL,
  category TEXT NOT NULL,
  service TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'OPEN'
    CHECK (status IN ('OPEN', 'ACKNOWLEDGED', 'RESOLVED')),
  severity TEXT NOT NULL
    CHECK (severity IN ('CRITICAL', 'WARNING', 'INFO')),
  initial_severity TEXT NOT NULL
    CHECK (initial_severity IN ('CRITICAL', 'WARNING', 'INFO')),
  summary_status TEXT NOT NULL,
  impact TEXT,
  recommended_action TEXT,
  occurrence_count INTEGER NOT NULL DEFAULT 1,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_notified_at TIMESTAMPTZ,
  last_notified_severity TEXT,
  last_notified_impact TEXT,
  cooldown_minutes INTEGER NOT NULL DEFAULT 15,
  resolved_at TIMESTAMPTZ,
  resolution_note TEXT,
  acknowledged_by TEXT,
  acknowledged_at TIMESTAMPTZ,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Enforce at most ONE active (OPEN or ACKNOWLEDGED) incident per incident_key
CREATE UNIQUE INDEX IF NOT EXISTS idx_monitoring_incidents_active_key
  ON public.monitoring_incidents (incident_key)
  WHERE status IN ('OPEN', 'ACKNOWLEDGED');

CREATE INDEX IF NOT EXISTS idx_monitoring_incidents_status_last_seen
  ON public.monitoring_incidents (status, last_seen_at DESC);

CREATE INDEX IF NOT EXISTS idx_monitoring_incidents_category_created
  ON public.monitoring_incidents (category, created_at DESC);

-- ----------------------------------------------------------------------------
-- 3. Durable Notification Outbox & Delivery Failure Tracking
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.monitoring_notification_outbox (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  incident_id UUID REFERENCES public.monitoring_incidents(id) ON DELETE SET NULL,
  incident_key TEXT,
  event_type TEXT NOT NULL
    CHECK (event_type IN ('ALERT', 'UPDATE', 'RECOVERY', 'TEST')),
  severity TEXT NOT NULL
    CHECK (severity IN ('CRITICAL', 'WARNING', 'INFO', 'RECOVERED')),
  service TEXT NOT NULL,
  message_text TEXT NOT NULL,
  destination_masked TEXT,
  status TEXT NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING', 'SENT', 'FAILED')),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 4,
  next_retry_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_error TEXT,
  telegram_message_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_monitoring_outbox_pending
  ON public.monitoring_notification_outbox (status, next_retry_at ASC)
  WHERE status IN ('PENDING', 'FAILED');

CREATE INDEX IF NOT EXISTS idx_monitoring_outbox_created
  ON public.monitoring_notification_outbox (created_at DESC);

-- ----------------------------------------------------------------------------
-- 4. Lightweight Service Health Snapshot Table
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.monitoring_service_health (
  service_key TEXT PRIMARY KEY,
  service_name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'UNKNOWN'
    CHECK (status IN ('HEALTHY', 'DEGRADED', 'UNAVAILABLE', 'UNKNOWN')),
  last_checked_at TIMESTAMPTZ,
  last_success_at TIMESTAMPTZ,
  last_failure_at TIMESTAMPTZ,
  last_error TEXT,
  metrics JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ----------------------------------------------------------------------------
-- 5. Cross-Instance Rolling Threshold & Actor Counter Table
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.monitoring_event_counters (
  counter_key TEXT PRIMARY KEY,
  window_started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  count INTEGER NOT NULL DEFAULT 0,
  unique_actors JSONB NOT NULL DEFAULT '[]'::jsonb,
  last_event_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS idx_monitoring_counters_last_event
  ON public.monitoring_event_counters (last_event_at DESC);

-- ----------------------------------------------------------------------------
-- 6. Strict Server-Only Row Level Security & Privilege Revocation
-- ----------------------------------------------------------------------------
ALTER TABLE public.admin_monitoring_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.monitoring_incidents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.monitoring_notification_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.monitoring_service_health ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.monitoring_event_counters ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.admin_monitoring_settings FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.monitoring_incidents FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.monitoring_notification_outbox FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.monitoring_service_health FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.monitoring_event_counters FROM PUBLIC, anon, authenticated;

GRANT ALL ON TABLE public.admin_monitoring_settings TO service_role;
GRANT ALL ON TABLE public.monitoring_incidents TO service_role;
GRANT ALL ON TABLE public.monitoring_notification_outbox TO service_role;
GRANT ALL ON TABLE public.monitoring_service_health TO service_role;
GRANT ALL ON TABLE public.monitoring_event_counters TO service_role;

DROP POLICY IF EXISTS "Service role full access on admin_monitoring_settings" ON public.admin_monitoring_settings;
CREATE POLICY "Service role full access on admin_monitoring_settings"
  ON public.admin_monitoring_settings
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

DROP POLICY IF EXISTS "Service role full access on monitoring_incidents" ON public.monitoring_incidents;
CREATE POLICY "Service role full access on monitoring_incidents"
  ON public.monitoring_incidents
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

DROP POLICY IF EXISTS "Service role full access on monitoring_notification_outbox" ON public.monitoring_notification_outbox;
CREATE POLICY "Service role full access on monitoring_notification_outbox"
  ON public.monitoring_notification_outbox
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

DROP POLICY IF EXISTS "Service role full access on monitoring_service_health" ON public.monitoring_service_health;
CREATE POLICY "Service role full access on monitoring_service_health"
  ON public.monitoring_service_health
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

DROP POLICY IF EXISTS "Service role full access on monitoring_event_counters" ON public.monitoring_event_counters;
CREATE POLICY "Service role full access on monitoring_event_counters"
  ON public.monitoring_event_counters
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

-- ----------------------------------------------------------------------------
-- 7. Concurrency-Safe Incident Deduplication & Lifecycle RPCs
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.monitoring_severity_rank(p_severity TEXT)
RETURNS INTEGER
LANGUAGE sql
IMMUTABLE
SET search_path = public
AS $$
  SELECT CASE UPPER(COALESCE(p_severity, 'INFO'))
    WHEN 'CRITICAL' THEN 3
    WHEN 'WARNING' THEN 2
    ELSE 1
  END;
$$;

CREATE OR REPLACE FUNCTION public.upsert_monitoring_incident(
  p_incident_key TEXT,
  p_category TEXT,
  p_service TEXT,
  p_title TEXT,
  p_severity TEXT,
  p_summary_status TEXT,
  p_impact TEXT DEFAULT NULL,
  p_recommended_action TEXT DEFAULT NULL,
  p_cooldown_minutes INTEGER DEFAULT 15,
  p_metadata JSONB DEFAULT '{}'::jsonb
)
RETURNS TABLE (
  incident_id UUID,
  incident_status TEXT,
  occurrence_count INTEGER,
  should_notify BOOLEAN,
  notification_kind TEXT,
  effective_severity TEXT,
  effective_cooldown_minutes INTEGER
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now TIMESTAMPTZ := now();
  v_existing public.monitoring_incidents%ROWTYPE;
  v_new_rank INTEGER := public.monitoring_severity_rank(p_severity);
  v_old_rank INTEGER;
  v_last_notified_rank INTEGER;
  v_should_notify BOOLEAN := false;
  v_kind TEXT := 'NONE';
  v_next_severity TEXT := UPPER(COALESCE(p_severity, 'WARNING'));
  v_cooldown INTEGER := GREATEST(1, COALESCE(p_cooldown_minutes, 15));
  v_impact_changed BOOLEAN := false;
  v_cooldown_expired BOOLEAN := false;
BEGIN
  IF COALESCE(auth.role(), '') NOT IN ('service_role', 'postgres', 'supabase_admin', '') THEN
    RAISE EXCEPTION 'Forbidden: service_role required';
  END IF;

  -- Serialize concurrent callers targeting the same incident_key across Vercel instances
  PERFORM pg_advisory_xact_lock(hashtext('gaks_monitoring_incident:' || COALESCE(p_incident_key, '')));

  SELECT *
  INTO v_existing
  FROM public.monitoring_incidents
  WHERE incident_key = p_incident_key
    AND status IN ('OPEN', 'ACKNOWLEDGED')
  LIMIT 1;

  IF NOT FOUND THEN
    INSERT INTO public.monitoring_incidents (
      incident_key,
      category,
      service,
      title,
      status,
      severity,
      initial_severity,
      summary_status,
      impact,
      recommended_action,
      occurrence_count,
      first_seen_at,
      last_seen_at,
      last_notified_at,
      last_notified_severity,
      last_notified_impact,
      cooldown_minutes,
      metadata,
      created_at,
      updated_at
    )
    VALUES (
      p_incident_key,
      p_category,
      p_service,
      p_title,
      'OPEN',
      v_next_severity,
      v_next_severity,
      p_summary_status,
      p_impact,
      p_recommended_action,
      1,
      v_now,
      v_now,
      v_now,
      v_next_severity,
      p_impact,
      v_cooldown,
      COALESCE(p_metadata, '{}'::jsonb),
      v_now,
      v_now
    )
    RETURNING id, status, monitoring_incidents.occurrence_count
    INTO incident_id, incident_status, occurrence_count;

    should_notify := true;
    notification_kind := 'ALERT';
    effective_severity := v_next_severity;
    effective_cooldown_minutes := v_cooldown;
    RETURN NEXT;
    RETURN;
  END IF;

  v_old_rank := public.monitoring_severity_rank(v_existing.severity);
  v_last_notified_rank := public.monitoring_severity_rank(COALESCE(v_existing.last_notified_severity, v_existing.severity));

  -- Preserve highest active severity until resolved
  IF v_old_rank > v_new_rank THEN
    v_next_severity := v_existing.severity;
  END IF;

  v_cooldown := GREATEST(1, COALESCE(p_cooldown_minutes, v_existing.cooldown_minutes, 15));
  v_cooldown_expired :=
    v_existing.last_notified_at IS NULL
    OR v_now >= (v_existing.last_notified_at + make_interval(mins => v_cooldown));

  v_impact_changed :=
    COALESCE(NULLIF(BTRIM(p_impact), ''), '') <> ''
    AND COALESCE(NULLIF(BTRIM(p_impact), ''), '') <> COALESCE(NULLIF(BTRIM(v_existing.last_notified_impact), ''), '');

  -- Escalate immediately if severity increased (e.g. WARNING -> CRITICAL)
  IF v_new_rank > v_last_notified_rank THEN
    v_should_notify := true;
    v_kind := 'UPDATE';
  -- Or notify on materially expanded impact or expired cooldown ONLY when not already acknowledged or when CRITICAL persists
  ELSIF v_existing.status = 'OPEN' AND (v_impact_changed OR v_cooldown_expired) THEN
    v_should_notify := true;
    v_kind := 'UPDATE';
  ELSIF v_existing.status = 'ACKNOWLEDGED' AND v_new_rank = 3 AND v_cooldown_expired THEN
    v_should_notify := true;
    v_kind := 'UPDATE';
  END IF;

  UPDATE public.monitoring_incidents
  SET
    category = p_category,
    service = p_service,
    title = p_title,
    severity = v_next_severity,
    summary_status = p_summary_status,
    impact = COALESCE(NULLIF(BTRIM(p_impact), ''), v_existing.impact),
    recommended_action = COALESCE(NULLIF(BTRIM(p_recommended_action), ''), v_existing.recommended_action),
    occurrence_count = v_existing.occurrence_count + 1,
    last_seen_at = v_now,
    cooldown_minutes = v_cooldown,
    last_notified_at = CASE WHEN v_should_notify THEN v_now ELSE v_existing.last_notified_at END,
    last_notified_severity = CASE WHEN v_should_notify THEN v_next_severity ELSE v_existing.last_notified_severity END,
    last_notified_impact = CASE WHEN v_should_notify THEN COALESCE(NULLIF(BTRIM(p_impact), ''), v_existing.last_notified_impact) ELSE v_existing.last_notified_impact END,
    metadata = COALESCE(v_existing.metadata, '{}'::jsonb) || COALESCE(p_metadata, '{}'::jsonb),
    updated_at = v_now
  WHERE id = v_existing.id
  RETURNING id, status, monitoring_incidents.occurrence_count
  INTO incident_id, incident_status, occurrence_count;

  should_notify := v_should_notify;
  notification_kind := v_kind;
  effective_severity := v_next_severity;
  effective_cooldown_minutes := v_cooldown;
  RETURN NEXT;
END;
$$;

CREATE OR REPLACE FUNCTION public.resolve_monitoring_incident(
  p_incident_key TEXT,
  p_resolution_note TEXT DEFAULT NULL
)
RETURNS TABLE (
  was_active BOOLEAN,
  incident_id UUID,
  category TEXT,
  service TEXT,
  title TEXT,
  severity TEXT,
  occurrence_count INTEGER,
  first_seen_at TIMESTAMPTZ,
  resolved_at TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now TIMESTAMPTZ := now();
  v_existing public.monitoring_incidents%ROWTYPE;
BEGIN
  IF COALESCE(auth.role(), '') NOT IN ('service_role', 'postgres', 'supabase_admin', '') THEN
    RAISE EXCEPTION 'Forbidden: service_role required';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('gaks_monitoring_incident:' || COALESCE(p_incident_key, '')));

  SELECT *
  INTO v_existing
  FROM public.monitoring_incidents
  WHERE incident_key = p_incident_key
    AND status IN ('OPEN', 'ACKNOWLEDGED')
  LIMIT 1;

  IF NOT FOUND THEN
    was_active := false;
    RETURN NEXT;
    RETURN;
  END IF;

  UPDATE public.monitoring_incidents
  SET
    status = 'RESOLVED',
    resolved_at = v_now,
    resolution_note = COALESCE(NULLIF(BTRIM(p_resolution_note), ''), v_existing.resolution_note),
    updated_at = v_now
  WHERE id = v_existing.id;

  was_active := true;
  incident_id := v_existing.id;
  category := v_existing.category;
  service := v_existing.service;
  title := v_existing.title;
  severity := v_existing.severity;
  occurrence_count := v_existing.occurrence_count;
  first_seen_at := v_existing.first_seen_at;
  resolved_at := v_now;
  RETURN NEXT;
END;
$$;

CREATE OR REPLACE FUNCTION public.increment_monitoring_counter(
  p_counter_key TEXT,
  p_window_seconds INTEGER DEFAULT 300,
  p_actor_hash TEXT DEFAULT NULL,
  p_metadata JSONB DEFAULT '{}'::jsonb
)
RETURNS TABLE (
  count INTEGER,
  unique_actor_count INTEGER,
  window_started_at TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now TIMESTAMPTZ := now();
  v_existing public.monitoring_event_counters%ROWTYPE;
  v_window INTEGER := GREATEST(10, COALESCE(p_window_seconds, 300));
  v_actors JSONB;
  v_next_count INTEGER;
  v_started TIMESTAMPTZ;
BEGIN
  IF COALESCE(auth.role(), '') NOT IN ('service_role', 'postgres', 'supabase_admin', '') THEN
    RAISE EXCEPTION 'Forbidden: service_role required';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('gaks_monitoring_counter:' || COALESCE(p_counter_key, '')));

  SELECT *
  INTO v_existing
  FROM public.monitoring_event_counters
  WHERE counter_key = p_counter_key
  LIMIT 1;

  IF NOT FOUND OR v_now >= (v_existing.window_started_at + make_interval(secs => v_window)) THEN
    v_started := v_now;
    v_next_count := 1;
    IF NULLIF(BTRIM(p_actor_hash), '') IS NOT NULL THEN
      v_actors := jsonb_build_array(BTRIM(p_actor_hash));
    ELSE
      v_actors := '[]'::jsonb;
    END IF;

    INSERT INTO public.monitoring_event_counters (
      counter_key, window_started_at, count, unique_actors, last_event_at, metadata
    )
    VALUES (
      p_counter_key, v_started, v_next_count, v_actors, v_now, COALESCE(p_metadata, '{}'::jsonb)
    )
    ON CONFLICT (counter_key) DO UPDATE
    SET
      window_started_at = EXCLUDED.window_started_at,
      count = EXCLUDED.count,
      unique_actors = EXCLUDED.unique_actors,
      last_event_at = EXCLUDED.last_event_at,
      metadata = EXCLUDED.metadata;
  ELSE
    v_started := v_existing.window_started_at;
    v_next_count := v_existing.count + 1;
    v_actors := COALESCE(v_existing.unique_actors, '[]'::jsonb);

    IF NULLIF(BTRIM(p_actor_hash), '') IS NOT NULL THEN
      IF NOT (v_actors ? BTRIM(p_actor_hash)) AND jsonb_array_length(v_actors) < 50 THEN
        v_actors := v_actors || jsonb_build_array(BTRIM(p_actor_hash));
      END IF;
    END IF;

    UPDATE public.monitoring_event_counters
    SET
      count = v_next_count,
      unique_actors = v_actors,
      last_event_at = v_now,
      metadata = COALESCE(v_existing.metadata, '{}'::jsonb) || COALESCE(p_metadata, '{}'::jsonb)
    WHERE counter_key = p_counter_key;
  END IF;

  count := v_next_count;
  unique_actor_count := jsonb_array_length(v_actors);
  window_started_at := v_started;
  RETURN NEXT;
END;
$$;

REVOKE ALL ON FUNCTION public.monitoring_severity_rank(TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.upsert_monitoring_incident(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER, JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.resolve_monitoring_incident(TEXT, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.increment_monitoring_counter(TEXT, INTEGER, TEXT, JSONB) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.monitoring_severity_rank(TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.upsert_monitoring_incident(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER, JSONB) TO service_role;
GRANT EXECUTE ON FUNCTION public.resolve_monitoring_incident(TEXT, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.increment_monitoring_counter(TEXT, INTEGER, TEXT, JSONB) TO service_role;
