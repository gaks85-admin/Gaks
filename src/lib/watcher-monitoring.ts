import {
  getAdminMonitoringSettings,
  hasRecentIntentionalWatcherStop,
  recordThresholdedSignal,
  reportMonitoringEvent,
  resetThresholdCounter,
  resolveMonitoringEvent,
  sanitizeMonitoringText,
  updateServiceHealthSnapshot,
} from './admin-monitoring.js';

let memLastActiveWatchersCount: number | null = null;

export function resetWatcherMonitoringMemoryForTests(): void {
  memLastActiveWatchersCount = null;
}

export async function recordActiveWatchersObserved(params: {
  count: number;
  supabase?: any;
}): Promise<void> {
  try {
    memLastActiveWatchersCount = Math.max(0, params.count);
    if (params.count > 0) {
      await resolveMonitoringEvent({
        incidentKey: 'market_watcher:unexpected_zero_active',
        category: 'market_watcher',
        service: 'Market Watcher',
        event: 'Active Watchers Running Normally',
        status: `${params.count} active watcher(s) discovered`,
        supabase: params.supabase,
      });
    }
    await updateServiceHealthSnapshot({
      serviceKey: 'market_watcher',
      serviceName: 'Market Watcher Cron',
      status: 'HEALTHY',
      metrics: { lastObservedActiveCount: params.count },
      supabase: params.supabase,
    });
  } catch {
    // Non-fatal
  }
}

export async function evaluateZeroActiveWatchers(params: {
  totalWatchers: number;
  statusBreakdown: Record<string, number>;
  supabase?: any;
}): Promise<{ alerted: boolean; reason: 'NORMAL_IDLE' | 'INTENTIONAL_STOP' | 'UNEXPECTED_ZERO' }> {
  try {
    let prevActive = memLastActiveWatchersCount ?? 0;

    if (prevActive === 0 && params.supabase) {
      try {
        const { data } = await params.supabase
          .from('monitoring_service_health')
          .select('metrics')
          .eq('service_key', 'market_watcher')
          .maybeSingle();
        const storedPrev = Number(data?.metrics?.lastObservedActiveCount || 0);
        if (Number.isFinite(storedPrev) && storedPrev > 0) {
          prevActive = storedPrev;
        }
      } catch {
        // Ignore if table not yet migrated
      }
    }

    await updateServiceHealthSnapshot({
      serviceKey: 'market_watcher',
      serviceName: 'Market Watcher Cron',
      status: 'HEALTHY',
      lastSuccessAt: new Date().toISOString(),
      lastError: null,
      metrics: {
        lastObservedActiveCount: 0,
        totalWatchers: params.totalWatchers,
        statusBreakdown: params.statusBreakdown,
      },
      supabase: params.supabase,
    });

    memLastActiveWatchersCount = 0;

    if (params.totalWatchers === 0 || prevActive <= 0) {
      return { alerted: false, reason: 'NORMAL_IDLE' };
    }

    const intentional = await hasRecentIntentionalWatcherStop(params.supabase, 1800);
    if (intentional) {
      await resolveMonitoringEvent({
        incidentKey: 'market_watcher:unexpected_zero_active',
        category: 'market_watcher',
        service: 'Market Watcher',
        event: 'Zero Active Watchers (Intentional Stop)',
        status: 'All previously active watchers were intentionally stopped or paused by owner/admin.',
        supabase: params.supabase,
      });
      return { alerted: false, reason: 'INTENTIONAL_STOP' };
    }

    const breakdownStr = Object.entries(params.statusBreakdown || {})
      .map(([k, v]) => `${k}=${v}`)
      .join(', ') || 'none';

    await reportMonitoringEvent({
      incidentKey: 'market_watcher:unexpected_zero_active',
      category: 'market_watcher',
      service: 'Market Watcher',
      event: 'Unexpected Zero Active Watchers',
      severity: 'WARNING',
      status: `Active watcher count dropped from ${prevActive} to 0 with no recent intentional stop (${breakdownStr})`,
      impact: 'No active watchers are scanning markets.',
      action: 'Check Admin Watchers panel and recent deactivation logs to verify whether watchers were stopped unexpectedly.',
      metadata: {
        previousActiveCount: prevActive,
        totalWatchers: params.totalWatchers,
        statusBreakdown: params.statusBreakdown,
      },
      supabase: params.supabase,
    });

    return { alerted: true, reason: 'UNEXPECTED_ZERO' };
  } catch {
    return { alerted: false, reason: 'NORMAL_IDLE' };
  }
}

export async function recordCronExecutionOutcome(params: {
  supabase?: any;
  durationMs: number;
  earlyExit?: boolean;
  earlyExitReason?: string;
  watchersDiscovered?: number;
  watchersProcessed?: number;
  watchersSkippedByDeadline?: number;
  watchersSkippedDueToRateLimit?: number;
  watchersFailedCount?: number;
  fatalError?: unknown;
}): Promise<void> {
  try {
    const supabase = params.supabase;
    const { settings } = await getAdminMonitoringSettings(supabase);
    const nowIso = new Date().toISOString();

    if (params.fatalError) {
      const safeErr = sanitizeMonitoringText(
        (params.fatalError as any)?.message || String(params.fatalError),
        220
      );
      const consecutive = await recordThresholdedSignal({
        counterKey: 'market_watcher:consecutive_cron_failures',
        windowSeconds: 1800,
        actor: 'cron',
        supabase,
      });

      const isCritical = consecutive.count >= settings.thresholds.cronFailureThreshold;

      await updateServiceHealthSnapshot({
        serviceKey: 'market_watcher',
        serviceName: 'Market Watcher Cron',
        status: 'UNAVAILABLE',
        lastFailureAt: nowIso,
        lastError: safeErr,
        metrics: {
          consecutiveFailures: consecutive.count,
          durationMs: params.durationMs,
        },
        supabase,
      });

      await reportMonitoringEvent({
        incidentKey: 'market_watcher:cron_fatal',
        category: 'market_watcher',
        service: 'Market Watcher Cron',
        event: isCritical
          ? 'Consecutive Market Watcher Cron Failures'
          : 'Market Watcher Cron Execution Failure',
        severity: isCritical ? 'CRITICAL' : 'WARNING',
        status: `Cron aborted (${consecutive.count} failure(s) in 30m window): ${safeErr}`,
        impact: 'Scheduled market scans did not complete across active user watchers.',
        action: 'Inspect cron logs and Supabase/upstream connectivity immediately.',
        metadata: {
          consecutiveFailures: consecutive.count,
          durationMs: params.durationMs,
        },
        supabase,
      });
      return;
    }

    const failedCount = params.watchersFailedCount || 0;
    const skippedDeadline = params.watchersSkippedByDeadline || 0;
    const skippedRate = params.watchersSkippedDueToRateLimit || 0;
    const discovered = params.watchersDiscovered || 0;
    const processed = params.watchersProcessed || 0;

    if (failedCount > 0) {
      const scanCounter = await recordThresholdedSignal({
        counterKey: 'market_watcher:scan_failures:15m',
        windowSeconds: 900,
        actor: 'cron',
        supabase,
      });

      if (failedCount >= settings.thresholds.watcherScanFailureThreshold || scanCounter.count >= settings.thresholds.watcherScanFailureThreshold) {
        await reportMonitoringEvent({
          incidentKey: 'market_watcher:scan_failures',
          category: 'market_watcher',
          service: 'Market Watcher',
          event: 'Repeated Watcher Scan Failures',
          severity: failedCount >= 5 ? 'CRITICAL' : 'WARNING',
          status: `${failedCount} watcher scan error(s) in latest cron (${scanCounter.count} failure event(s) in 15m)`,
          impact: 'Affected watchers failed to evaluate market setups during scheduled cron.',
          action: 'Check Admin Execution Logs for per-watcher error details.',
          supabase,
        });
      }
    } else if (processed > 0) {
      await resetThresholdCounter('market_watcher:scan_failures:15m', supabase);
      await resolveMonitoringEvent({
        incidentKey: 'market_watcher:scan_failures',
        category: 'market_watcher',
        service: 'Market Watcher',
        event: 'Watcher Scan Execution Stabilized',
        status: `Processed ${processed} active watcher(s) with 0 scan exceptions`,
        supabase,
      });
    }

    if (params.earlyExit || skippedDeadline > 0 || params.durationMs >= settings.thresholds.cronSlowThresholdMs) {
      await reportMonitoringEvent({
        incidentKey: 'market_watcher:cron_backlog_or_timeout',
        category: 'market_watcher',
        service: 'Market Watcher Cron',
        event: 'Market Watcher Cron Backlog / Deadline Overrun',
        severity: skippedDeadline >= 5 ? 'CRITICAL' : 'WARNING',
        status: `Cron finished in ${params.durationMs}ms (Early exit: ${params.earlyExitReason || 'none'}, Skipped by deadline: ${skippedDeadline})`,
        impact: 'Some due watchers were deferred to the next cron cycle due to runtime budget.',
        action: 'Monitor Gemini/Twelve Data latency and active watcher queue size.',
        supabase,
      });
    } else {
      await resolveMonitoringEvent({
        incidentKey: 'market_watcher:cron_backlog_or_timeout',
        category: 'market_watcher',
        service: 'Market Watcher Cron',
        event: 'Market Watcher Execution Backlog Cleared',
        status: `Full cron cycle completed in ${params.durationMs}ms`,
        supabase,
      });
    }

    if (discovered > 0 && processed === 0 && skippedRate > 0) {
      await reportMonitoringEvent({
        incidentKey: 'market_watcher:market_data_impacting_scans',
        category: 'market_watcher',
        service: 'Market Watcher',
        event: 'Market Data Unavailability Halting Scans',
        severity: 'CRITICAL',
        status: `All ${discovered} active watcher(s) were skipped/blocked due to Twelve Data rate limit or outage`,
        impact: 'Zero market evaluations could run in this cycle.',
        action: 'Check Twelve Data quota & service health.',
        supabase,
      });
    } else if (processed > 0) {
      await resolveMonitoringEvent({
        incidentKey: 'market_watcher:market_data_impacting_scans',
        category: 'market_watcher',
        service: 'Market Watcher',
        event: 'Market Watcher Scans Resumed',
        status: `Successfully processed ${processed} watcher(s) with live/cached market data`,
        supabase,
      });
    }

    // Successful completion -> clear fatal cron failure streak & mark cron healthy
    await resetThresholdCounter('market_watcher:consecutive_cron_failures', supabase);
    await updateServiceHealthSnapshot({
      serviceKey: 'market_watcher',
      serviceName: 'Market Watcher Cron',
      status: failedCount > 0 || params.earlyExit ? 'DEGRADED' : 'HEALTHY',
      lastSuccessAt: nowIso,
      lastError: failedCount > 0 ? `${failedCount} watcher errors` : null,
      metrics: {
        lastObservedActiveCount: discovered,
        processed,
        skippedDeadline,
        durationMs: params.durationMs,
      },
      supabase,
    });
    await resolveMonitoringEvent({
      incidentKey: 'market_watcher:cron_fatal',
      category: 'market_watcher',
      service: 'Market Watcher Cron',
      event: 'Market Watcher Cron Recovered',
      status: `Cron cycle completed in ${params.durationMs}ms (Processed: ${processed})`,
      supabase,
    });
  } catch {
    // Non-fatal
  }
}
