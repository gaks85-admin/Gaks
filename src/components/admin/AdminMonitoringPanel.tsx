import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Bell,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  Database,
  ExternalLink,
  Key,
  Link2,
  RefreshCw,
  Send,
  ShieldAlert,
  Sliders,
  Trash2,
} from 'lucide-react';

interface MonitoringSettingsState {
  enabled: boolean;
  adminTelegramChatIdMasked: string | null;
  adminTelegramUsername: string | null;
  adminTelegramLinkedAt: string | null;
  envChatIdConfigured: boolean;
  destinationConfigured: boolean;
  destinationSource: 'ENV' | 'DB' | 'NONE';
  telegramBotConfigured: boolean;
  schemaReady: boolean;
  categories: {
    twelve_data: boolean;
    gemini: boolean;
    supabase: boolean;
    market_watcher: boolean;
    security: boolean;
    app_infra: boolean;
  };
  thresholds: {
    twelveDataLowCreditsPct: number;
    twelveDataMinRemainingCredits: number;
    twelveDataRespectReserve: boolean;
    geminiFailureThreshold: number;
    dbFailureThreshold: number;
    watcherScanFailureThreshold: number;
    cronFailureThreshold: number;
    cronSlowThresholdMs: number;
    securityFailureThreshold: number;
    defaultCooldownMinutes: number;
    escalationCooldownMinutes: number;
  };
}

interface ServiceHealthItem {
  service_key: string;
  service_name: string;
  status: 'HEALTHY' | 'DEGRADED' | 'UNAVAILABLE' | 'UNKNOWN';
  last_checked_at: string | null;
  last_success_at: string | null;
  last_failure_at: string | null;
  last_error: string | null;
  metrics?: Record<string, any>;
}

interface IncidentItem {
  id: string;
  incident_key: string;
  category: string;
  service: string;
  title: string;
  status: 'OPEN' | 'ACKNOWLEDGED' | 'RESOLVED';
  severity: 'CRITICAL' | 'WARNING' | 'INFO';
  summary_status: string;
  impact: string | null;
  recommended_action: string | null;
  occurrence_count: number;
  first_seen_at: string;
  last_seen_at: string;
  last_notified_at: string | null;
  resolved_at: string | null;
  resolution_note: string | null;
  acknowledged_by: string | null;
}

interface OutboxItem {
  id: string;
  event_type: string;
  severity: string;
  service: string;
  destination_masked: string | null;
  status: 'PENDING' | 'SENT' | 'FAILED';
  attempt_count: number;
  max_attempts: number;
  last_error: string | null;
  created_at: string;
  sent_at: string | null;
}

const CATEGORY_LABELS: Array<{ key: keyof MonitoringSettingsState['categories']; label: string; desc: string }> = [
  { key: 'twelve_data', label: 'Twelve Data Market API', desc: 'Quota exhaustion, reserve warning, 429 limits, 401/5xx outages, recovery' },
  { key: 'gemini', label: 'Gemini AI Service', desc: 'Platform 503/500/502 outages, invalid model/endpoint, verification outages' },
  { key: 'supabase', label: 'Supabase & Database', desc: 'Connection unavailability, schema errors, timeouts, repeated write errors' },
  { key: 'market_watcher', label: 'Market Watcher Cron', desc: 'Cron failures, deadline backlogs, repeated scan failures, unexpected zero watchers' },
  { key: 'security', label: 'Security Incidents', desc: 'Auth failure surges, unauthorized admin requests, credential abuse bursts' },
  { key: 'app_infra', label: 'Backend Infrastructure', desc: 'Unhandled backend exceptions, promise rejections, repeated HTTP 500 responses' },
];

function formatRelativeOrUtc(ts: string | null | undefined): string {
  if (!ts) return 'Never';
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return 'Unknown';
  return date.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function getStatusAccent(status: string): string {
  switch (status) {
    case 'HEALTHY':
    case 'SENT':
    case 'RESOLVED':
      return 'text-emerald-600 dark:text-emerald-400 border-emerald-500/30 bg-emerald-500/10';
    case 'CRITICAL':
    case 'UNAVAILABLE':
    case 'FAILED':
    case 'OPEN':
      return 'text-rose-600 dark:text-rose-400 border-rose-500/30 bg-rose-500/10';
    case 'WARNING':
    case 'DEGRADED':
    case 'PENDING':
    case 'ACKNOWLEDGED':
      return 'text-amber-600 dark:text-amber-400 border-amber-500/30 bg-amber-500/10';
    default:
      return 'text-zinc-500 dark:text-zinc-400 border-zinc-300 dark:border-zinc-800 bg-zinc-100 dark:bg-zinc-900';
  }
}

export const AdminMonitoringPanel: React.FC<{
  fetchWithAuth: (url: string, options?: RequestInit) => Promise<Response>;
  showToast: (message: string, type?: 'success' | 'error') => void;
}> = ({ fetchWithAuth, showToast }) => {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [checkingHealth, setCheckingHealth] = useState(false);
  const [retryingOutbox, setRetryingOutbox] = useState(false);
  const [generatingLink, setGeneratingLink] = useState(false);
  const [actingIncidentId, setActingIncidentId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [settings, setSettings] = useState<MonitoringSettingsState | null>(null);
  const [services, setServices] = useState<ServiceHealthItem[]>([]);
  const [activeIncidents, setActiveIncidents] = useState<IncidentItem[]>([]);
  const [resolvedIncidents, setResolvedIncidents] = useState<IncidentItem[]>([]);
  const [outboxDeliveries, setOutboxDeliveries] = useState<OutboxItem[]>([]);

  const [manualChatIdInput, setManualChatIdInput] = useState('');
  const [generatedLink, setGeneratedLink] = useState<{
    startCommand: string;
    deepLinkUrl: string | null;
    expiresAt: string;
  } | null>(null);
  const [copiedCommand, setCopiedCommand] = useState(false);
  const [incidentTab, setIncidentTab] = useState<'active' | 'resolved' | 'outbox'>('active');

  const loadSnapshot = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetchWithAuth('/api/admin/monitoring');
      const json = await res.json();
      if (!res.ok || !json.success) {
        setError(json.error || 'Failed to load monitoring state.');
        return;
      }
      setSettings(json.settings || null);
      setServices(Array.isArray(json.services) ? json.services : []);
      setActiveIncidents(Array.isArray(json.activeIncidents) ? json.activeIncidents : []);
      setResolvedIncidents(Array.isArray(json.resolvedIncidents) ? json.resolvedIncidents : []);
      setOutboxDeliveries(Array.isArray(json.outboxDeliveries) ? json.outboxDeliveries : []);
      setError(null);
    } catch (err: any) {
      setError(err?.message || 'Network error loading monitoring panel.');
    } finally {
      setLoading(false);
    }
  }, [fetchWithAuth]);

  useEffect(() => {
    loadSnapshot();
  }, [loadSnapshot]);

  const handleSaveSettings = async (overridePayload?: Record<string, any>) => {
    if (!settings) return;
    setSaving(true);
    try {
      const payload = overridePayload || {
        enabled: settings.enabled,
        categories: settings.categories,
        thresholds: settings.thresholds,
        ...(manualChatIdInput.trim() ? { adminTelegramChatId: manualChatIdInput.trim() } : {}),
      };
      const res = await fetchWithAuth('/api/admin/monitoring', {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
      const json = await res.json();
      if (!res.ok || !json.success) {
        showToast(json.error || 'Failed to update monitoring configuration.', 'error');
        return;
      }
      setSettings(json.settings);
      if (manualChatIdInput.trim() || payload.clearDestination) {
        setManualChatIdInput('');
      }
      showToast('Admin monitoring settings saved.', 'success');
      await loadSnapshot();
    } catch (err: any) {
      showToast(err?.message || 'Error saving settings.', 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleGenerateLink = async () => {
    setGeneratingLink(true);
    try {
      const res = await fetchWithAuth('/api/admin/monitoring/link-token', {
        method: 'POST',
      });
      const json = await res.json();
      if (!res.ok || !json.success) {
        showToast(json.error || 'Failed to generate one-time admin link.', 'error');
        return;
      }
      setGeneratedLink({
        startCommand: json.startCommand,
        deepLinkUrl: json.deepLinkUrl || null,
        expiresAt: json.expiresAt,
      });
      showToast('One-time admin Telegram link generated (valid 15 min).', 'success');
    } catch (err: any) {
      showToast(err?.message || 'Error generating link.', 'error');
    } finally {
      setGeneratingLink(false);
    }
  };

  const handleSendTestAlert = async () => {
    setTesting(true);
    try {
      const res = await fetchWithAuth('/api/admin/monitoring/test', {
        method: 'POST',
      });
      const json = await res.json();
      if (res.ok && json.delivered) {
        showToast(`Test Telegram alert delivered to ${json.destinationMasked || 'admin chat'}.`, 'success');
      } else {
        showToast(json.error || 'Test delivery failed.', 'error');
      }
      await loadSnapshot();
    } catch (err: any) {
      showToast(err?.message || 'Failed to send test alert.', 'error');
    } finally {
      setTesting(false);
    }
  };

  const handleRunHealthCheck = async () => {
    setCheckingHealth(true);
    try {
      const res = await fetchWithAuth('/api/admin/monitoring/health-check', {
        method: 'POST',
      });
      const json = await res.json();
      if (res.ok && json.success) {
        setServices(Array.isArray(json.services) ? json.services : services);
        showToast('Lightweight service health check completed (0 API credits used).', 'success');
        await loadSnapshot();
      } else {
        showToast(json.error || 'Health check failed.', 'error');
      }
    } catch (err: any) {
      showToast(err?.message || 'Error running health check.', 'error');
    } finally {
      setCheckingHealth(false);
    }
  };

  const handleRetryOutbox = async () => {
    setRetryingOutbox(true);
    try {
      const res = await fetchWithAuth('/api/admin/monitoring/outbox/retry', {
        method: 'POST',
      });
      const json = await res.json();
      if (res.ok && json.success) {
        showToast(`Outbox retry finished: ${json.delivered || 0} sent, ${json.failed || 0} failed.`, 'success');
        await loadSnapshot();
      } else {
        showToast(json.error || 'Retry failed.', 'error');
      }
    } catch (err: any) {
      showToast(err?.message || 'Error retrying outbox.', 'error');
    } finally {
      setRetryingOutbox(false);
    }
  };

  const handleIncidentAction = async (incidentId: string, action: 'ACKNOWLEDGE' | 'RESOLVE') => {
    setActingIncidentId(incidentId);
    try {
      const res = await fetchWithAuth('/api/admin/monitoring/incidents/action', {
        method: 'POST',
        body: JSON.stringify({
          incidentId,
          action,
          sendRecoveryNotification: action === 'RESOLVE',
        }),
      });
      const json = await res.json();
      if (!res.ok || !json.success) {
        showToast(json.error || 'Action failed.', 'error');
        return;
      }
      showToast(
        action === 'ACKNOWLEDGE' ? 'Incident acknowledged.' : 'Incident resolved and recovery logged.',
        'success'
      );
      await loadSnapshot();
    } catch (err: any) {
      showToast(err?.message || 'Failed to update incident.', 'error');
    } finally {
      setActingIncidentId(null);
    }
  };

  const copyCommand = async (cmd: string) => {
    try {
      await navigator.clipboard.writeText(cmd);
      setCopiedCommand(true);
      setTimeout(() => setCopiedCommand(false), 2000);
    } catch {
      showToast('Copy failed; please copy manually.', 'error');
    }
  };

  const failedOutboxCount = outboxDeliveries.filter((o) => o.status !== 'SENT').length;

  return (
    <div className="p-4 sm:p-6 space-y-6">
      {/* Header Row */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-zinc-200 dark:border-zinc-900">
        <div>
          <div className="flex items-center gap-2.5">
            <Bell className="w-5 h-5 text-zinc-950 dark:text-white" />
            <h3 className="text-lg font-bold text-zinc-950 dark:text-white font-display">
              Real-Time Monitoring & Telegram Alerts
            </h3>
          </div>
          <p className="text-xs text-zinc-500 mt-1">
            Private administrative alerts for infrastructure outages, Twelve Data quota, Gemini stability, Watcher cron, and security events.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            onClick={handleRunHealthCheck}
            disabled={checkingHealth}
            className="px-3.5 py-2 bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-xl text-xs font-bold text-zinc-900 dark:text-zinc-100 hover:bg-zinc-50 dark:hover:bg-zinc-800 flex items-center gap-2 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
          >
            <Activity className={`w-3.5 h-3.5 ${checkingHealth ? 'animate-spin' : ''}`} />
            {checkingHealth ? 'Checking...' : 'Run Health Check'}
          </button>

          <button
            onClick={handleSendTestAlert}
            disabled={testing || !settings?.destinationConfigured || !settings?.telegramBotConfigured}
            className="px-3.5 py-2 bg-zinc-950 dark:bg-white text-white dark:text-zinc-950 rounded-xl text-xs font-bold hover:opacity-90 flex items-center gap-2 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-40"
          >
            <Send className={`w-3.5 h-3.5 ${testing ? 'animate-pulse' : ''}`} />
            {testing ? 'Sending...' : 'Send Test Alert'}
          </button>

          <button
            onClick={loadSnapshot}
            disabled={loading}
            className="p-2 bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-xl hover:bg-zinc-50 dark:hover:bg-zinc-800 text-zinc-600 dark:text-zinc-300 cursor-pointer shrink-0"
            title="Refresh Monitoring Data"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {error && (
        <div className="p-4 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-600 dark:text-rose-400 text-xs font-semibold flex items-center gap-2.5">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {settings && !settings.schemaReady && (
        <div className="p-4 rounded-2xl bg-amber-500/10 border border-amber-500/30 text-amber-700 dark:text-amber-300 text-xs space-y-1">
          <div className="font-bold flex items-center gap-2">
            <Database className="w-4 h-4 shrink-0" />
            <span>WARNING: Monitoring SQL Migration Pending</span>
          </div>
          <p className="text-amber-700/90 dark:text-amber-300/90">
            Run <span className="font-mono font-bold">supabase/migration_admin_monitoring.sql</span> in the Supabase SQL Editor for cross-instance deduplication, persistent incident history, and durable delivery outbox retries.
          </p>
        </div>
      )}

      {/* Master Status + Private Admin Telegram Destination */}
      {settings && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          {/* Destination Card */}
          <div className="p-5 rounded-2xl bg-zinc-50 dark:bg-zinc-950/70 border border-zinc-200 dark:border-zinc-900 space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h4 className="text-sm font-bold text-zinc-950 dark:text-white flex items-center gap-2">
                  <ShieldAlert className="w-4 h-4" />
                  <span>Private Admin Telegram Destination</span>
                </h4>
                <p className="text-[11px] text-zinc-500 mt-0.5">
                  Completely isolated from user signal connections (<span className="font-mono">telegram_connections</span>).
                </p>
              </div>
              <span
                className={`px-2.5 py-1 rounded-lg border text-[10px] font-bold uppercase tracking-wider whitespace-nowrap shrink-0 ${
                  settings.destinationConfigured && settings.telegramBotConfigured
                    ? getStatusAccent('HEALTHY')
                    : getStatusAccent('CRITICAL')
                }`}
              >
                {settings.destinationConfigured && settings.telegramBotConfigured
                  ? 'CONFIGURED'
                  : 'SETUP REQUIRED'}
              </span>
            </div>

            <div className="grid grid-cols-2 gap-3 text-xs">
              <div className="p-3 rounded-xl bg-white dark:bg-zinc-900/70 border border-zinc-200 dark:border-zinc-800">
                <div className="text-[10px] uppercase tracking-wider text-zinc-500 font-bold">Bot Token</div>
                <div className="font-mono font-bold mt-1 text-zinc-950 dark:text-white">
                  {settings.telegramBotConfigured ? 'PRESENT (SERVER ENV)' : 'MISSING TELEGRAM_BOT_TOKEN'}
                </div>
              </div>
              <div className="p-3 rounded-xl bg-white dark:bg-zinc-900/70 border border-zinc-200 dark:border-zinc-800">
                <div className="text-[10px] uppercase tracking-wider text-zinc-500 font-bold">
                  Destination ({settings.destinationSource})
                </div>
                <div className="font-mono font-bold mt-1 text-zinc-950 dark:text-white">
                  {settings.adminTelegramChatIdMasked
                    ? `${settings.adminTelegramChatIdMasked}${settings.adminTelegramUsername ? ` (@${settings.adminTelegramUsername})` : ''}`
                    : 'Not Linked'}
                </div>
              </div>
            </div>

            {/* Option 1: One-Time /start Deep Link */}
            <div className="space-y-2 pt-1">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-semibold text-zinc-800 dark:text-zinc-200">
                  Link via existing bot (Recommended)
                </span>
                <button
                  onClick={handleGenerateLink}
                  disabled={generatingLink}
                  className="px-3 py-1.5 rounded-lg bg-zinc-900 dark:bg-zinc-800 text-white text-[11px] font-bold hover:opacity-90 flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
                >
                  <Link2 className="w-3.5 h-3.5" />
                  {generatingLink ? 'Generating...' : 'Generate 1-Time Link'}
                </button>
              </div>

              {generatedLink && (
                <div className="p-3 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 space-y-2 text-xs">
                  <div className="text-[11px] text-zinc-500">
                    Open the link below or send this exact one-time command to the Gaks AI bot before{' '}
                    <span className="font-mono">{formatRelativeOrUtc(generatedLink.expiresAt)}</span>:
                  </div>
                  <div className="flex items-center gap-2">
                    <code className="flex-1 px-2.5 py-1.5 rounded bg-zinc-100 dark:bg-zinc-950 font-mono text-[11px] text-zinc-900 dark:text-zinc-100 truncate">
                      {generatedLink.startCommand}
                    </code>
                    <button
                      onClick={() => copyCommand(generatedLink.startCommand)}
                      className="px-2.5 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 text-[11px] font-bold flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      {copiedCommand ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                      {copiedCommand ? 'Copied' : 'Copy'}
                    </button>
                    {generatedLink.deepLinkUrl && (
                      <a
                        href={generatedLink.deepLinkUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="px-2.5 py-1.5 rounded-lg bg-zinc-950 dark:bg-white text-white dark:text-zinc-950 text-[11px] font-bold flex items-center gap-1 whitespace-nowrap shrink-0"
                      >
                        <ExternalLink className="w-3.5 h-3.5" />
                        Open Bot
                      </a>
                    )}
                  </div>
                </div>
              )}
            </div>

            {/* Option 2: Manual Chat ID (Encrypted at rest on server) */}
            <div className="pt-2 border-t border-zinc-200 dark:border-zinc-900 space-y-2">
              <label className="block text-[11px] font-semibold text-zinc-600 dark:text-zinc-400">
                Or set Admin Telegram Chat ID directly (encrypted at rest on server):
              </label>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="text"
                  value={manualChatIdInput}
                  onChange={(e) => setManualChatIdInput(e.target.value)}
                  placeholder="e.g. 123456789 or -100..."
                  className="flex-1 min-w-[180px] px-3 py-2 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 text-xs font-mono text-zinc-950 dark:text-white focus:outline-none focus:ring-2 focus:ring-zinc-500"
                />
                <button
                  onClick={() => handleSaveSettings({ adminTelegramChatId: manualChatIdInput.trim() })}
                  disabled={saving || !manualChatIdInput.trim()}
                  className="px-3.5 py-2 rounded-xl bg-zinc-950 dark:bg-white text-white dark:text-zinc-950 text-xs font-bold whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-40"
                >
                  Save Chat ID
                </button>
                {settings.destinationSource === 'DB' && (
                  <button
                    onClick={() => handleSaveSettings({ clearDestination: true })}
                    disabled={saving}
                    className="px-3 py-2 rounded-xl border border-rose-500/30 text-rose-500 text-xs font-bold hover:bg-rose-500/10 flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    Clear
                  </button>
                )}
              </div>
            </div>
          </div>

          {/* Master Switch + Category Alert Toggles */}
          <div className="p-5 rounded-2xl bg-zinc-50 dark:bg-zinc-950/70 border border-zinc-200 dark:border-zinc-900 space-y-4">
            <div className="flex items-center justify-between gap-4">
              <div>
                <h4 className="text-sm font-bold text-zinc-950 dark:text-white">Alert Categories & Master Switch</h4>
                <p className="text-[11px] text-zinc-500 mt-0.5">
                  Toggle monitoring notifications cleanly without affecting trading execution.
                </p>
              </div>
              <button
                onClick={() => {
                  const next = { ...settings, enabled: !settings.enabled };
                  setSettings(next);
                  void handleSaveSettings({ enabled: next.enabled });
                }}
                className={`px-3.5 py-1.5 rounded-xl text-xs font-bold border whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
                  settings.enabled
                    ? 'bg-zinc-950 dark:bg-white text-white dark:text-zinc-950 border-transparent'
                    : 'bg-white dark:bg-zinc-900 text-zinc-500 border-zinc-300 dark:border-zinc-800'
                }`}
              >
                {settings.enabled ? 'Monitoring Active' : 'Monitoring Paused'}
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              {CATEGORY_LABELS.map((cat) => {
                const active = settings.categories[cat.key];
                return (
                  <button
                    key={cat.key}
                    type="button"
                    onClick={() =>
                      setSettings({
                        ...settings,
                        categories: { ...settings.categories, [cat.key]: !active },
                      })
                    }
                    className={`p-3 rounded-xl border text-left transition-all cursor-pointer flex items-start justify-between gap-2 ${
                      active
                        ? 'bg-white dark:bg-zinc-900 border-zinc-300 dark:border-zinc-700'
                        : 'bg-zinc-100/60 dark:bg-zinc-950 border-zinc-200 dark:border-zinc-900 opacity-60'
                    }`}
                  >
                    <div>
                      <div className="text-xs font-bold text-zinc-950 dark:text-white">{cat.label}</div>
                      <div className="text-[10px] text-zinc-500 mt-0.5 leading-snug">{cat.desc}</div>
                    </div>
                    <span className="text-[10px] font-mono font-bold uppercase px-1.5 py-0.5 rounded bg-zinc-100 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300 shrink-0">
                      {active ? 'ON' : 'OFF'}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {/* Threshold Controls */}
      {settings && (
        <div className="p-5 rounded-2xl bg-zinc-50 dark:bg-zinc-950/70 border border-zinc-200 dark:border-zinc-900 space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <Sliders className="w-4 h-4 text-zinc-950 dark:text-white" />
              <h4 className="text-sm font-bold text-zinc-950 dark:text-white">
                Quota, Failure Thresholds & Alert Cooldowns
              </h4>
            </div>
            <button
              onClick={() => handleSaveSettings()}
              disabled={saving}
              className="px-4 py-2 rounded-xl bg-zinc-950 dark:bg-white text-white dark:text-zinc-950 text-xs font-bold hover:opacity-90 flex items-center gap-2 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
            >
              <Check className="w-3.5 h-3.5" />
              {saving ? 'Saving...' : 'Save Rules & Thresholds'}
            </button>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
            <div>
              <label className="block text-[10px] font-bold uppercase tracking-wider text-zinc-500 mb-1">
                Twelve Data Warn Credits
              </label>
              <input
                type="number"
                min={1}
                max={5000}
                value={settings.thresholds.twelveDataMinRemainingCredits}
                onChange={(e) =>
                  setSettings({
                    ...settings,
                    thresholds: {
                      ...settings.thresholds,
                      twelveDataMinRemainingCredits: Math.max(1, Number(e.target.value) || 1),
                    },
                  })
                }
                className="w-full px-3 py-2 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 text-xs font-mono tabular-nums text-zinc-950 dark:text-white"
              />
            </div>

            <div>
              <label className="block text-[10px] font-bold uppercase tracking-wider text-zinc-500 mb-1">
                Gemini Outage Threshold
              </label>
              <input
                type="number"
                min={1}
                max={50}
                value={settings.thresholds.geminiFailureThreshold}
                onChange={(e) =>
                  setSettings({
                    ...settings,
                    thresholds: {
                      ...settings.thresholds,
                      geminiFailureThreshold: Math.max(1, Number(e.target.value) || 1),
                    },
                  })
                }
                className="w-full px-3 py-2 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 text-xs font-mono tabular-nums text-zinc-950 dark:text-white"
              />
            </div>

            <div>
              <label className="block text-[10px] font-bold uppercase tracking-wider text-zinc-500 mb-1">
                Cron Failure Threshold
              </label>
              <input
                type="number"
                min={1}
                max={20}
                value={settings.thresholds.cronFailureThreshold}
                onChange={(e) =>
                  setSettings({
                    ...settings,
                    thresholds: {
                      ...settings.thresholds,
                      cronFailureThreshold: Math.max(1, Number(e.target.value) || 1),
                    },
                  })
                }
                className="w-full px-3 py-2 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 text-xs font-mono tabular-nums text-zinc-950 dark:text-white"
              />
            </div>

            <div>
              <label className="block text-[10px] font-bold uppercase tracking-wider text-zinc-500 mb-1">
                Security Burst Threshold
              </label>
              <input
                type="number"
                min={2}
                max={100}
                value={settings.thresholds.securityFailureThreshold}
                onChange={(e) =>
                  setSettings({
                    ...settings,
                    thresholds: {
                      ...settings.thresholds,
                      securityFailureThreshold: Math.max(2, Number(e.target.value) || 2),
                    },
                  })
                }
                className="w-full px-3 py-2 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 text-xs font-mono tabular-nums text-zinc-950 dark:text-white"
              />
            </div>

            <div>
              <label className="block text-[10px] font-bold uppercase tracking-wider text-zinc-500 mb-1">
                Alert Cooldown (Min)
              </label>
              <input
                type="number"
                min={1}
                max={1440}
                value={settings.thresholds.defaultCooldownMinutes}
                onChange={(e) =>
                  setSettings({
                    ...settings,
                    thresholds: {
                      ...settings.thresholds,
                      defaultCooldownMinutes: Math.max(1, Number(e.target.value) || 15),
                    },
                  })
                }
                className="w-full px-3 py-2 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 text-xs font-mono tabular-nums text-zinc-950 dark:text-white"
              />
            </div>
          </div>
        </div>
      )}

      {/* Service Health Status Grid */}
      <div className="space-y-3">
        <div className="flex items-center justify-between">
          <h4 className="text-sm font-bold text-zinc-950 dark:text-white">Service Health Overview</h4>
          <span className="text-[11px] text-zinc-500">Uses existing runtime telemetry & lightweight DB check</span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
          {services.map((svc) => (
            <div
              key={svc.service_key}
              className="p-4 rounded-2xl bg-zinc-50 dark:bg-zinc-950/70 border border-zinc-200 dark:border-zinc-900 space-y-2"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-bold text-zinc-950 dark:text-white">{svc.service_name}</span>
                <span
                  className={`px-2 py-0.5 rounded border text-[10px] font-mono font-bold uppercase whitespace-nowrap shrink-0 ${getStatusAccent(
                    svc.status
                  )}`}
                >
                  {svc.status}
                </span>
              </div>
              <div className="text-[11px] text-zinc-500 flex items-center gap-1.5 font-mono">
                <Clock className="w-3 h-3 shrink-0" />
                <span>Checked: {formatRelativeOrUtc(svc.last_checked_at)}</span>
              </div>
              {svc.last_error && (
                <div className="text-[11px] text-rose-500 truncate" title={svc.last_error}>
                  {svc.last_error}
                </div>
              )}
              {svc.service_key === 'twelve_data' && svc.metrics && (
                <div className="text-[11px] text-zinc-500 font-mono tabular-nums">
                  Local: {svc.metrics.minuteCreditsUsed ?? 0}/{svc.metrics.minuteCreditsLimit ?? 8}/min · Left:{' '}
                  {svc.metrics.providerCreditsLeft ?? 'N/A'}
                </div>
              )}
            </div>
          ))}
        </div>
      </div>

      {/* Incidents & Delivery Outbox Tabs */}
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-1 p-1 rounded-xl bg-zinc-100 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800">
            <button
              onClick={() => setIncidentTab('active')}
              className={`px-3 py-1.5 rounded-lg text-xs font-bold whitespace-nowrap cursor-pointer ${
                incidentTab === 'active'
                  ? 'bg-white dark:bg-zinc-800 text-zinc-950 dark:text-white shadow-sm'
                  : 'text-zinc-500'
              }`}
            >
              Active Incidents ({activeIncidents.length})
            </button>
            <button
              onClick={() => setIncidentTab('resolved')}
              className={`px-3 py-1.5 rounded-lg text-xs font-bold whitespace-nowrap cursor-pointer ${
                incidentTab === 'resolved'
                  ? 'bg-white dark:bg-zinc-800 text-zinc-950 dark:text-white shadow-sm'
                  : 'text-zinc-500'
              }`}
            >
              Resolved History ({resolvedIncidents.length})
            </button>
            <button
              onClick={() => setIncidentTab('outbox')}
              className={`px-3 py-1.5 rounded-lg text-xs font-bold whitespace-nowrap cursor-pointer ${
                incidentTab === 'outbox'
                  ? 'bg-white dark:bg-zinc-800 text-zinc-950 dark:text-white shadow-sm'
                  : 'text-zinc-500'
              }`}
            >
              Delivery Outbox ({failedOutboxCount} pending/failed)
            </button>
          </div>

          {incidentTab === 'outbox' && (
            <button
              onClick={handleRetryOutbox}
              disabled={retryingOutbox}
              className="px-3.5 py-2 rounded-xl bg-zinc-950 dark:bg-white text-white dark:text-zinc-950 text-xs font-bold flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${retryingOutbox ? 'animate-spin' : ''}`} />
              {retryingOutbox ? 'Retrying...' : 'Retry Failed Deliveries'}
            </button>
          )}
        </div>

        {incidentTab === 'active' && (
          <div className="space-y-3">
            {activeIncidents.length === 0 ? (
              <div className="p-8 text-center rounded-2xl border border-zinc-200 dark:border-zinc-900 text-xs text-zinc-500 flex flex-col items-center gap-2">
                <CheckCircle2 className="w-6 h-6 text-emerald-500" />
                <span>No active monitoring incidents. All monitored systems look clean.</span>
              </div>
            ) : (
              activeIncidents.map((inc) => (
                <div
                  key={inc.id}
                  className="p-4 rounded-2xl bg-zinc-50 dark:bg-zinc-950/70 border border-zinc-200 dark:border-zinc-900 flex flex-col md:flex-row md:items-center justify-between gap-4"
                >
                  <div className="space-y-1.5 min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={`px-2 py-0.5 rounded border text-[10px] font-mono font-bold uppercase ${getStatusAccent(
                          inc.severity
                        )}`}
                      >
                        {inc.severity}
                      </span>
                      <span
                        className={`px-2 py-0.5 rounded border text-[10px] font-mono font-bold uppercase ${getStatusAccent(
                          inc.status
                        )}`}
                      >
                        {inc.status}
                      </span>
                      <span className="text-xs font-bold text-zinc-950 dark:text-white">{inc.title}</span>
                      <span className="text-[11px] font-mono text-zinc-500">
                        {inc.service} · {inc.occurrence_count}x
                      </span>
                    </div>
                    <p className="text-xs text-zinc-700 dark:text-zinc-300">{inc.summary_status}</p>
                    {inc.impact && <p className="text-[11px] text-zinc-500">Impact: {inc.impact}</p>}
                    <div className="text-[10px] font-mono text-zinc-500">
                      First seen: {formatRelativeOrUtc(inc.first_seen_at)} · Last seen: {formatRelativeOrUtc(inc.last_seen_at)}
                    </div>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    {inc.status === 'OPEN' && (
                      <button
                        onClick={() => handleIncidentAction(inc.id, 'ACKNOWLEDGE')}
                        disabled={actingIncidentId === inc.id}
                        className="px-3 py-1.5 rounded-lg border border-zinc-300 dark:border-zinc-700 text-xs font-bold text-zinc-800 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
                      >
                        Acknowledge
                      </button>
                    )}
                    <button
                      onClick={() => handleIncidentAction(inc.id, 'RESOLVE')}
                      disabled={actingIncidentId === inc.id}
                      className="px-3 py-1.5 rounded-lg bg-zinc-950 dark:bg-white text-white dark:text-zinc-950 text-xs font-bold hover:opacity-90 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
                    >
                      Mark Resolved
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        )}

        {incidentTab === 'resolved' && (
          <div className="overflow-x-auto rounded-2xl border border-zinc-200 dark:border-zinc-900">
            {resolvedIncidents.length === 0 ? (
              <div className="p-8 text-center text-xs text-zinc-500">No resolved incidents recorded yet.</div>
            ) : (
              <table className="w-full text-left text-xs">
                <thead className="bg-zinc-100 dark:bg-zinc-900/70 text-[10px] uppercase tracking-wider text-zinc-500">
                  <tr>
                    <th className="px-4 py-3">Severity</th>
                    <th className="px-4 py-3">Service</th>
                    <th className="px-4 py-3">Incident</th>
                    <th className="px-4 py-3">Occurrences</th>
                    <th className="px-4 py-3">Resolved At</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-200 dark:divide-zinc-900">
                  {resolvedIncidents.map((inc) => (
                    <tr key={inc.id} className="hover:bg-zinc-50 dark:hover:bg-zinc-900/40">
                      <td className="px-4 py-3 font-mono font-bold">{inc.severity}</td>
                      <td className="px-4 py-3 font-semibold text-zinc-900 dark:text-zinc-100">{inc.service}</td>
                      <td className="px-4 py-3 text-zinc-600 dark:text-zinc-300">
                        <div className="font-semibold text-zinc-900 dark:text-white">{inc.title}</div>
                        <div className="text-[11px] text-zinc-500">{inc.resolution_note || inc.summary_status}</div>
                      </td>
                      <td className="px-4 py-3 font-mono tabular-nums">{inc.occurrence_count}</td>
                      <td className="px-4 py-3 font-mono text-zinc-500">{formatRelativeOrUtc(inc.resolved_at)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        )}

        {incidentTab === 'outbox' && (
          <div className="overflow-x-auto rounded-2xl border border-zinc-200 dark:border-zinc-900">
            {outboxDeliveries.length === 0 ? (
              <div className="p-8 text-center text-xs text-zinc-500">No alert deliveries logged yet.</div>
            ) : (
              <table className="w-full text-left text-xs">
                <thead className="bg-zinc-100 dark:bg-zinc-900/70 text-[10px] uppercase tracking-wider text-zinc-500">
                  <tr>
                    <th className="px-4 py-3">Status</th>
                    <th className="px-4 py-3">Type</th>
                    <th className="px-4 py-3">Service</th>
                    <th className="px-4 py-3">Destination</th>
                    <th className="px-4 py-3">Attempts</th>
                    <th className="px-4 py-3">Detail / Time</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-200 dark:divide-zinc-900">
                  {outboxDeliveries.map((item) => (
                    <tr key={item.id} className="hover:bg-zinc-50 dark:hover:bg-zinc-900/40">
                      <td className={`px-4 py-3 font-mono font-bold ${item.status === 'FAILED' ? 'text-rose-500' : item.status === 'PENDING' ? 'text-amber-500' : 'text-emerald-500'}`}>
                        {item.status}
                      </td>
                      <td className="px-4 py-3 font-mono">{item.event_type}</td>
                      <td className="px-4 py-3 font-semibold text-zinc-900 dark:text-zinc-100">{item.service}</td>
                      <td className="px-4 py-3 font-mono text-zinc-500">{item.destination_masked || 'Unconfigured'}</td>
                      <td className="px-4 py-3 font-mono tabular-nums">{item.attempt_count}/{item.max_attempts}</td>
                      <td className="px-4 py-3 text-zinc-500">
                        {item.last_error ? (
                          <span className="text-rose-500">{item.last_error}</span>
                        ) : (
                          <span className="font-mono">{formatRelativeOrUtc(item.sent_at || item.created_at)}</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
