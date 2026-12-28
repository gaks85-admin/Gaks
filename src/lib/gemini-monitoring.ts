import {
  getAdminMonitoringSettings,
  recordThresholdedSignal,
  reportMonitoringEvent,
  resetThresholdCounter,
  resolveMonitoringEvent,
  sanitizeMonitoringText,
  updateServiceHealthSnapshot,
} from './admin-monitoring.js';

export async function recordGeminiVerificationOutcome(params: {
  userId?: string;
  model: string;
  success: boolean;
  httpStatus: number;
  code: string;
  errorMessage?: string;
  supabase?: any;
}): Promise<void> {
  try {
    const supabase = params.supabase;
    const { settings } = await getAdminMonitoringSettings(supabase);
    const nowIso = new Date().toISOString();

    if (params.success) {
      await updateServiceHealthSnapshot({
        serviceKey: 'gemini',
        serviceName: 'Gemini AI Service',
        status: 'HEALTHY',
        lastSuccessAt: nowIso,
        lastError: null,
        metrics: { model: params.model, lastVerificationStatus: 200 },
        supabase,
      });

      await Promise.all([
        resetThresholdCounter('gemini:verification_5xx:5m', supabase),
        resolveMonitoringEvent({
          incidentKey: 'gemini:verification_outage',
          category: 'gemini',
          service: 'Gemini AI',
          event: 'Gemini Credential Verification Recovered',
          status: `Verification succeeded with model ${params.model}`,
          supabase,
        }),
        resolveMonitoringEvent({
          incidentKey: 'gemini:invalid_model_or_endpoint',
          category: 'gemini',
          service: 'Gemini AI',
          event: 'Gemini Model / Endpoint Configuration Restored',
          status: `Model ${params.model} verified successfully`,
          supabase,
        }),
        resolveMonitoringEvent({
          incidentKey: 'gemini:platform_outage',
          category: 'gemini',
          service: 'Gemini AI',
          event: 'Gemini Service Outage Recovered',
          status: `Gemini verification operational again (${params.model})`,
          supabase,
        }),
      ]);
      return;
    }

    const safeErr = sanitizeMonitoringText(params.errorMessage || params.code, 220);

    // 1. Invalid model / endpoint (404 / NOT_FOUND) affects all users -> alert immediately
    if (params.code === 'INVALID_MODEL_OR_ENDPOINT' || params.httpStatus === 404) {
      await updateServiceHealthSnapshot({
        serviceKey: 'gemini',
        serviceName: 'Gemini AI Service',
        status: 'UNAVAILABLE',
        lastFailureAt: nowIso,
        lastError: safeErr,
        metrics: { model: params.model, httpStatus: 404 },
        supabase,
      });

      await reportMonitoringEvent({
        incidentKey: 'gemini:invalid_model_or_endpoint',
        category: 'gemini',
        service: 'Gemini AI',
        event: 'Invalid Gemini Model or Endpoint Error',
        severity: 'CRITICAL',
        status: `HTTP 404 / NOT_FOUND on model ${params.model}: ${safeErr}`,
        impact: 'Users cannot verify API keys or run Gemini model calls until endpoint/model config is fixed.',
        action: 'Check GEMINI_KEY_VERIFICATION_MODEL and @google/genai endpoint support.',
        metadata: { model: params.model, httpStatus: params.httpStatus },
        supabase,
      });
      return;
    }

    // 2. Temporary upstream / outage errors (500, 502, 503, 504, timeout, network)
    if (
      params.httpStatus === 500 ||
      params.httpStatus === 502 ||
      params.httpStatus === 503 ||
      params.httpStatus === 504 ||
      params.httpStatus === 408 ||
      params.code === 'VERIFICATION_TIMEOUT' ||
      params.code === 'NETWORK_ERROR'
    ) {
      const counter = await recordThresholdedSignal({
        counterKey: 'gemini:verification_5xx:5m',
        windowSeconds: 300,
        actor: params.userId || 'anonymous',
        metadata: { httpStatus: params.httpStatus, model: params.model },
        supabase,
      });

      const threshold = settings.thresholds.geminiFailureThreshold;
      if (counter.count >= threshold || counter.uniqueActorCount >= 2) {
        await updateServiceHealthSnapshot({
          serviceKey: 'gemini',
          serviceName: 'Gemini AI Service',
          status: 'UNAVAILABLE',
          lastFailureAt: nowIso,
          lastError: `HTTP ${params.httpStatus}: ${safeErr}`,
          metrics: {
            model: params.model,
            recentOutageFailures: counter.count,
            affectedUsersInWindow: counter.uniqueActorCount,
          },
          supabase,
        });

        await reportMonitoringEvent({
          incidentKey: 'gemini:verification_outage',
          category: 'gemini',
          service: 'Gemini AI',
          event: `Gemini Credential Verification Outage (HTTP ${params.httpStatus})`,
          severity: counter.uniqueActorCount >= 2 || counter.count >= threshold + 2 ? 'CRITICAL' : 'WARNING',
          status: `${counter.count} verification failures across ${Math.max(1, counter.uniqueActorCount)} user(s) in 5m (HTTP ${params.httpStatus})`,
          impact: 'Users are hitting temporary failures when testing Gemini API keys (keys saved as pending_verification).',
          action: 'Check Gemini upstream status; automatic recovery notification will trigger on next success.',
          metadata: {
            httpStatus: params.httpStatus,
            code: params.code,
            model: params.model,
            failuresIn5m: counter.count,
            affectedUsersIn5m: counter.uniqueActorCount,
          },
          supabase,
        });
      }
      return;
    }

    // 3. HTTP 429 rate limits (distinguish single user quota from platform-wide surge)
    if (params.httpStatus === 429) {
      const counter = await recordThresholdedSignal({
        counterKey: 'gemini:platform_429:5m',
        windowSeconds: 300,
        actor: params.userId || 'anonymous',
        supabase,
      });

      if (counter.uniqueActorCount >= 2 || counter.count >= settings.thresholds.geminiFailureThreshold + 2) {
        await reportMonitoringEvent({
          incidentKey: 'gemini:platform_429',
          category: 'gemini',
          service: 'Gemini AI',
          event: 'Platform-Wide Gemini HTTP 429 Rate Limit Surge',
          severity: 'WARNING',
          status: `${counter.count} HTTP 429 responses across ${counter.uniqueActorCount} account(s) in 5m`,
          impact: 'Multiple accounts are being rate limited during Gemini API requests.',
          action: 'Inspect verification concurrency and watcher Gemini rate distribution.',
          metadata: { failuresIn5m: counter.count, affectedUsersIn5m: counter.uniqueActorCount },
          supabase,
        });
      }
      return;
    }

    // 4. Auth failures (401/403): DO NOT alert on a single user entering a bad personal key!
    // Only alert if >= 3 distinct users encounter 401/403 inside 5 minutes (suggests systemic auth issue).
    if (params.httpStatus === 401 || params.httpStatus === 403 || params.httpStatus === 400) {
      const counter = await recordThresholdedSignal({
        counterKey: 'gemini:auth_failures_distinct:5m',
        windowSeconds: 300,
        actor: params.userId || 'anonymous',
        supabase,
      });

      if (counter.uniqueActorCount >= 3) {
        await reportMonitoringEvent({
          incidentKey: 'gemini:platform_auth_failure',
          category: 'gemini',
          service: 'Gemini AI',
          event: 'Multi-User Gemini Authentication Failure Spike',
          severity: 'WARNING',
          status: `${counter.uniqueActorCount} distinct users failed Gemini authentication (HTTP ${params.httpStatus}) within 5m`,
          impact: 'Systemic auth formatting or Google-side credential rejection may be occurring.',
          action: 'Verify SDK credential header handling (no API keys are logged).',
          metadata: { distinctUsers: counter.uniqueActorCount, httpStatus: params.httpStatus },
          supabase,
        });
      }
    }
  } catch {
    // Completely non-fatal
  }
}

export async function recordGeminiRuntimeOutcome(params: {
  userId?: string;
  watcherId?: string;
  model: string;
  success: boolean;
  errorType?: string;
  diagnosticStatus?: string;
  cleanErrorMessage?: string;
  supabase?: any;
}): Promise<void> {
  try {
    const supabase = params.supabase;
    const { settings } = await getAdminMonitoringSettings(supabase);
    const nowIso = new Date().toISOString();

    if (params.success) {
      await updateServiceHealthSnapshot({
        serviceKey: 'gemini',
        serviceName: 'Gemini AI Service',
        status: 'HEALTHY',
        lastSuccessAt: nowIso,
        lastError: null,
        metrics: { model: params.model, lastCallStatus: 'SUCCESS' },
        supabase,
      });

      await Promise.all([
        resetThresholdCounter('gemini:runtime_failures:5m', supabase),
        resolveMonitoringEvent({
          incidentKey: 'gemini:platform_outage',
          category: 'gemini',
          service: 'Gemini AI',
          event: 'Gemini Generation Service Recovered',
          status: `Runtime AI generation succeeded on ${params.model}`,
          supabase,
        }),
        resolveMonitoringEvent({
          incidentKey: 'gemini:repeated_generation_failures',
          category: 'gemini',
          service: 'Gemini AI',
          event: 'Gemini Generation Calls Stabilized',
          status: `Runtime AI generation succeeded on ${params.model}`,
          supabase,
        }),
      ]);
      return;
    }

    const diag = String(params.diagnosticStatus || '');
    const msg = sanitizeMonitoringText(params.cleanErrorMessage || diag, 220);

    // Individual invalid user key or personal quota is isolated per-user — do not page admin
    if (
      params.errorType === 'INVALID_CREDENTIALS' ||
      params.errorType === 'PERMISSION_ERROR' ||
      diag === 'INVALID_KEY' ||
      diag === 'PERMISSION_ERROR' ||
      diag === 'CRON_DEADLINE' ||
      diag === 'CANCELLED'
    ) {
      return;
    }

    if (diag === 'INVALID_MODEL_OR_ENDPOINT' || msg.toLowerCase().includes('is not found')) {
      await updateServiceHealthSnapshot({
        serviceKey: 'gemini',
        serviceName: 'Gemini AI Service',
        status: 'UNAVAILABLE',
        lastFailureAt: nowIso,
        lastError: msg,
        supabase,
      });
      await reportMonitoringEvent({
        incidentKey: 'gemini:invalid_model_or_endpoint',
        category: 'gemini',
        service: 'Gemini AI',
        event: 'Invalid Gemini Model or Endpoint in Runtime',
        severity: 'CRITICAL',
        status: `Runtime generation rejected for model ${params.model}: ${msg}`,
        impact: 'AI watcher evaluations using this model cannot run.',
        action: 'Verify GEMINI_MARKET_WATCHER_MODEL configuration.',
        supabase,
      });
      return;
    }

    const isOutage =
      diag === 'TEMPORARY_503' ||
      diag === 'TEMPORARY_504' ||
      diag === 'TEMPORARY_ERROR' ||
      diag === 'TIMEOUT';

    if (isOutage) {
      const counter = await recordThresholdedSignal({
        counterKey: 'gemini:runtime_failures:5m',
        windowSeconds: 300,
        actor: params.userId || params.watcherId || 'runtime',
        supabase,
      });

      const threshold = settings.thresholds.geminiFailureThreshold;
      if (counter.count >= threshold || counter.uniqueActorCount >= 2) {
        await updateServiceHealthSnapshot({
          serviceKey: 'gemini',
          serviceName: 'Gemini AI Service',
          status: counter.uniqueActorCount >= 2 ? 'UNAVAILABLE' : 'DEGRADED',
          lastFailureAt: nowIso,
          lastError: `${diag}: ${msg}`,
          metrics: { model: params.model, runtimeFailures5m: counter.count },
          supabase,
        });

        await reportMonitoringEvent({
          incidentKey: 'gemini:platform_outage',
          category: 'gemini',
          service: 'Gemini AI',
          event: `Gemini Runtime Service Errors (${diag})`,
          severity: counter.uniqueActorCount >= 2 || counter.count >= threshold * 2 ? 'CRITICAL' : 'WARNING',
          status: `${counter.count} runtime Gemini failures in 5m across ${Math.max(1, counter.uniqueActorCount)} user(s): ${msg}`,
          impact: 'Market Watcher AI evaluations are failing or timing out temporarily.',
          action: 'Monitor Gemini upstream availability; watchers will retry cleanly when Gemini recovers.',
          supabase,
        });
      }
      return;
    }

    if (params.errorType === 'UNKNOWN_ERROR' || params.errorType === 'INVALID_REQUEST') {
      const counter = await recordThresholdedSignal({
        counterKey: 'gemini:runtime_repeated_errors:5m',
        windowSeconds: 300,
        actor: params.userId || params.watcherId || 'runtime',
        supabase,
      });
      if (counter.count >= settings.thresholds.geminiFailureThreshold) {
        await reportMonitoringEvent({
          incidentKey: 'gemini:repeated_generation_failures',
          category: 'gemini',
          service: 'Gemini AI',
          event: 'Repeated Gemini Generation Failures',
          severity: 'WARNING',
          status: `${counter.count} generation failures (${diag}): ${msg}`,
          impact: 'Repeated AI generation errors detected during trade analysis.',
          action: 'Review recent watcher evaluation errors.',
          supabase,
        });
      }
    }
  } catch {
    // Non-fatal
  }
}
