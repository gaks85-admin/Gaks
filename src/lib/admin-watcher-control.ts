import { sanitizeErrorMessage } from './secret-sanitizer.js';
import {
  authorizePropFirmAccountRecovery,
  getPropFirmRiskDashboardSnapshot,
} from './prop-firm-adaptive-risk.js';
import { resolveAuthoritativeAccountConfig } from './account-config-resolver.js';
import { defaultMarketDataService } from './market-data-service.js';
import { recordIntentionalWatcherStop } from './admin-monitoring.js';

export interface AdminStopReceipt {
  watcherId: string;
  userId: string;
  username: string | null;
  email: string | null;
  pair: string;
  timeframe: string | null;
  previousStatus: string;
  newStatus: 'stopped';
  stoppedAt: string;
  stoppedBy: string | null;
  stoppedByEmail: string | null;
  reason?: string | null;
}

export interface AdminStopResult {
  ok: boolean;
  statusCode: number;
  message?: string;
  error?: string;
  receipt?: AdminStopReceipt;
}

export interface AdminBatchStopResult {
  ok: boolean;
  statusCode: number;
  message?: string;
  error?: string;
  receipts: AdminStopReceipt[];
  failures: Array<{ watcherId: string; error: string }>;
}

/**
 * Authoritative DB check used by cron workers and manual scans to prevent
 * stale in-flight tasks or concurrent runs from overwriting or acting on a
 * watcher that an administrator or user has already stopped.
 */
export async function assertWatcherStillActive(
  supabase: any,
  watcherId: string
): Promise<{ active: boolean; currentStatus: string | null; error?: string }> {
  if (!supabase || !watcherId) {
    return { active: false, currentStatus: null, error: 'Missing watcherId or database client' };
  }

  try {
    const { data, error } = await supabase
      .from('watchers')
      .select('id, status')
      .eq('id', watcherId)
      .maybeSingle();

    if (error) {
      return {
        active: false,
        currentStatus: null,
        error: sanitizeErrorMessage(error),
      };
    }

    if (!data) {
      return { active: false, currentStatus: null, error: 'Watcher not found' };
    }

    const currentStatus = typeof data.status === 'string' ? data.status : null;
    return {
      active: currentStatus === 'active',
      currentStatus,
    };
  } catch (err: any) {
    return {
      active: false,
      currentStatus: null,
      error: sanitizeErrorMessage(err),
    };
  }
}

async function resolveProfileDisplay(supabase: any, userId: string): Promise<{
  email: string | null;
  username: string | null;
}> {
  if (!userId) {
    return { email: null, username: null };
  }

  try {
    const { data: profile } = await supabase
      .from('profiles')
      .select('*')
      .eq('id', userId)
      .maybeSingle();

    if (!profile) {
      return { email: null, username: null };
    }

    const email = profile.email || null;
    const username =
      profile.username ||
      profile.full_name ||
      profile.display_name ||
      email ||
      null;

    return { email, username };
  } catch {
    return { email: null, username: null };
  }
}

async function writeAdminWatcherAuditLog(
  supabase: any,
  eventLabel: string,
  receipt: AdminStopReceipt | Record<string, any>
): Promise<void> {
  try {
    await supabase.from('system_health_logs').insert({
      service: 'admin-watcher-control',
      status: eventLabel,
      response_time_ms: 0,
      message: JSON.stringify(receipt),
      error: null,
    });
  } catch {
    // Non-fatal: missing system_health_logs table or transient log error must not fail an admin stop
  }
}

function isMissingAuditColumnError(err: any): boolean {
  const msg = String(err?.message || '').toLowerCase();
  const code = String(err?.code || '');
  return (
    code === '42703' ||
    msg.includes('stopped_by') ||
    msg.includes('stopped_by_email') ||
    msg.includes('stop_reason')
  );
}

/**
 * Stops ANY user's watcher by its exact watcherId on behalf of a verified administrator.
 *
 * Security & Persistence Guarantees:
 * - Targets exact watcherId only (NEVER falls back to admin's own userId).
 * - Preserves the watcher row, strategy configuration, and any open broker position metadata.
 * - Tolerates unmigrated audit columns (stopped_by / stopped_by_email / stop_reason) while
 *   still persisting authoritative status='stopped', stopped_at, and updated_at.
 */
export async function stopWatcherAsAdmin(params: {
  supabase: any;
  watcherId: string;
  adminUserId: string;
  adminEmail: string | null;
  reason?: string | null;
}): Promise<AdminStopResult> {
  const { supabase, watcherId, adminUserId, adminEmail, reason } = params;

  const cleanWatcherId = typeof watcherId === 'string' ? watcherId.trim() : '';
  if (!cleanWatcherId) {
    return {
      ok: false,
      statusCode: 400,
      error: 'Watcher ID is required to stop a watcher.',
    };
  }

  if (!adminUserId) {
    return {
      ok: false,
      statusCode: 403,
      error: 'Forbidden: verified administrator identity is required.',
    };
  }

  try {
    const { data: targetWatcher, error: fetchError } = await supabase
      .from('watchers')
      .select('*')
      .eq('id', cleanWatcherId)
      .maybeSingle();

    if (fetchError) {
      return {
        ok: false,
        statusCode: 500,
        error: sanitizeErrorMessage(fetchError),
      };
    }

    if (!targetWatcher) {
      return {
        ok: false,
        statusCode: 404,
        error: `Watcher not found (${cleanWatcherId}).`,
      };
    }

    const previousStatus = String(targetWatcher.status || 'unknown');
    const stoppedAt = new Date().toISOString();
    const stopReason = reason || 'Stopped by administrator';

    const fullPayload: Record<string, any> = {
      status: 'stopped',
      stopped_at: stoppedAt,
      stopped_by: adminUserId,
      stopped_by_email: adminEmail || null,
      stop_reason: stopReason,
      updated_at: stoppedAt,
    };

    let updateRes = await supabase
      .from('watchers')
      .update(fullPayload)
      .eq('id', cleanWatcherId)
      .select()
      .maybeSingle();

    if (updateRes.error && isMissingAuditColumnError(updateRes.error)) {
      // Schema fallback if migration_admin_stop_watcher.sql hasn't been applied yet
      updateRes = await supabase
        .from('watchers')
        .update({
          status: 'stopped',
          stopped_at: stoppedAt,
          updated_at: stoppedAt,
        })
        .eq('id', cleanWatcherId)
        .select()
        .maybeSingle();
    }

    if (updateRes.error) {
      return {
        ok: false,
        statusCode: 500,
        error: sanitizeErrorMessage(updateRes.error),
      };
    }

    if (!updateRes.data || updateRes.data.status !== 'stopped') {
      return {
        ok: false,
        statusCode: 500,
        error: 'Failed to confirm stopped status in database.',
      };
    }

    const profile = await resolveProfileDisplay(supabase, targetWatcher.user_id);

    const receipt: AdminStopReceipt = {
      watcherId: cleanWatcherId,
      userId: targetWatcher.user_id,
      username: profile.username,
      email: profile.email,
      pair: targetWatcher.selected_pair || targetWatcher.symbol || 'N/A',
      timeframe: targetWatcher.selected_timeframe || null,
      previousStatus,
      newStatus: 'stopped',
      stoppedAt: updateRes.data.stopped_at || stoppedAt,
      stoppedBy: adminUserId,
      stoppedByEmail: adminEmail || null,
      reason: stopReason,
    };

    await writeAdminWatcherAuditLog(supabase, 'ADMIN_WATCHER_STOP', receipt);
    await recordIntentionalWatcherStop({
      watcherId: cleanWatcherId,
      actor: adminUserId,
      supabase,
    });

    return {
      ok: true,
      statusCode: 200,
      message: 'Watcher successfully stopped by administrator.',
      receipt,
    };
  } catch (err: any) {
    return {
      ok: false,
      statusCode: 500,
      error: sanitizeErrorMessage(err),
    };
  }
}

export async function stopMultipleWatchersAsAdmin(params: {
  supabase: any;
  watcherIds: string[];
  adminUserId: string;
  adminEmail: string | null;
  reason?: string | null;
}): Promise<AdminBatchStopResult> {
  const uniqueIds = Array.from(
    new Set(
      (params.watcherIds || [])
        .filter((id) => typeof id === 'string' && id.trim().length > 0)
        .map((id) => id.trim())
    )
  );

  if (uniqueIds.length === 0) {
    return {
      ok: false,
      statusCode: 400,
      error: 'At least one valid Watcher ID is required.',
      receipts: [],
      failures: [],
    };
  }

  const receipts: AdminStopReceipt[] = [];
  const failures: Array<{ watcherId: string; error: string }> = [];

  for (const id of uniqueIds) {
    const res = await stopWatcherAsAdmin({
      supabase: params.supabase,
      watcherId: id,
      adminUserId: params.adminUserId,
      adminEmail: params.adminEmail,
      reason: params.reason,
    });

    if (res.ok && res.receipt) {
      receipts.push(res.receipt);
    } else {
      failures.push({
        watcherId: id,
        error: res.error || 'Failed to stop watcher.',
      });
    }
  }

  if (receipts.length === 0) {
    return {
      ok: false,
      statusCode: failures.length === 1 ? 404 : 500,
      error: failures[0]?.error || 'Failed to stop selected watchers.',
      receipts,
      failures,
    };
  }

  return {
    ok: true,
    statusCode: 200,
    message:
      receipts.length === 1
        ? 'Watcher successfully stopped by administrator.'
        : `${receipts.length} watchers successfully stopped by administrator.`,
    receipts,
    failures,
  };
}

export async function stopUserWatchersAsAdmin(params: {
  supabase: any;
  targetUserId: string;
  watcherId?: string | null;
  adminUserId: string;
  adminEmail: string | null;
  reason?: string | null;
}): Promise<AdminBatchStopResult> {
  const { supabase, targetUserId, watcherId, adminUserId, adminEmail, reason } = params;

  if (watcherId && watcherId.trim().length > 0) {
    // Verify watcher belongs to targetUserId if both were supplied
    if (targetUserId) {
      const { data: w, error: wErr } = await supabase
        .from('watchers')
        .select('id, user_id')
        .eq('id', watcherId.trim())
        .maybeSingle();

      if (wErr) {
        return {
          ok: false,
          statusCode: 500,
          error: sanitizeErrorMessage(wErr),
          receipts: [],
          failures: [{ watcherId, error: sanitizeErrorMessage(wErr) }],
        };
      }

      if (!w) {
        return {
          ok: false,
          statusCode: 404,
          error: `Watcher not found (${watcherId}).`,
          receipts: [],
          failures: [{ watcherId, error: 'Watcher not found.' }],
        };
      }

      if (w.user_id !== targetUserId) {
        return {
          ok: false,
          statusCode: 400,
          error: 'Specified Watcher ID does not belong to the selected user.',
          receipts: [],
          failures: [{ watcherId, error: 'Watcher ownership mismatch.' }],
        };
      }
    }

    return stopMultipleWatchersAsAdmin({
      supabase,
      watcherIds: [watcherId.trim()],
      adminUserId,
      adminEmail,
      reason,
    });
  }

  const cleanUserId = typeof targetUserId === 'string' ? targetUserId.trim() : '';
  if (!cleanUserId) {
    return {
      ok: false,
      statusCode: 400,
      error: 'Target User ID or Watcher ID is required.',
      receipts: [],
      failures: [],
    };
  }

  const { data: userWatchers, error } = await supabase
    .from('watchers')
    .select('id, status')
    .eq('user_id', cleanUserId);

  if (error) {
    return {
      ok: false,
      statusCode: 500,
      error: sanitizeErrorMessage(error),
      receipts: [],
      failures: [],
    };
  }

  const candidates = (userWatchers || []).filter((w: any) => w.status !== 'stopped');
  const idsToStop =
    candidates.length > 0
      ? candidates.map((w: any) => w.id)
      : (userWatchers || []).map((w: any) => w.id);

  if (idsToStop.length === 0) {
    return {
      ok: false,
      statusCode: 404,
      error: 'No watchers found for this user.',
      receipts: [],
      failures: [],
    };
  }

  return stopMultipleWatchersAsAdmin({
    supabase,
    watcherIds: idsToStop,
    adminUserId,
    adminEmail,
    reason,
  });
}

export async function updateWatcherStatusAsAdmin(params: {
  supabase: any;
  watcherId: string;
  targetStatus: 'active' | 'paused';
  adminUserId: string;
  adminEmail: string | null;
}): Promise<{ ok: boolean; statusCode: number; message?: string; error?: string; watcher?: any }> {
  const { supabase, watcherId, targetStatus, adminUserId, adminEmail } = params;
  const cleanWatcherId = typeof watcherId === 'string' ? watcherId.trim() : '';

  if (!cleanWatcherId) {
    return { ok: false, statusCode: 400, error: 'Watcher ID is required.' };
  }

  try {
    const { data: existing, error: fetchErr } = await supabase
      .from('watchers')
      .select('*')
      .eq('id', cleanWatcherId)
      .maybeSingle();

    if (fetchErr) {
      return { ok: false, statusCode: 500, error: sanitizeErrorMessage(fetchErr) };
    }
    if (!existing) {
      return { ok: false, statusCode: 404, error: `Watcher not found (${cleanWatcherId}).` };
    }

    const nowIso = new Date().toISOString();
    const payload: Record<string, any> = {
      status: targetStatus,
      updated_at: nowIso,
    };

    if (targetStatus === 'active') {
      payload.stopped_at = null;
    }

    const { data: updated, error: updateErr } = await supabase
      .from('watchers')
      .update(payload)
      .eq('id', cleanWatcherId)
      .select()
      .maybeSingle();

    if (updateErr) {
      return { ok: false, statusCode: 500, error: sanitizeErrorMessage(updateErr) };
    }

    await writeAdminWatcherAuditLog(supabase, `ADMIN_WATCHER_${targetStatus.toUpperCase()}`, {
      watcherId: cleanWatcherId,
      userId: existing.user_id,
      previousStatus: existing.status,
      newStatus: targetStatus,
      adminUserId,
      adminEmail,
      at: nowIso,
    });

    if (targetStatus === 'paused') {
      await recordIntentionalWatcherStop({
        watcherId: cleanWatcherId,
        actor: adminUserId,
        supabase,
      });
    }

    return {
      ok: true,
      statusCode: 200,
      message:
        targetStatus === 'active'
          ? 'Watcher restarted by administrator.'
          : 'Watcher paused by administrator.',
      watcher: updated,
    };
  } catch (err: any) {
    return { ok: false, statusCode: 500, error: sanitizeErrorMessage(err) };
  }
}

export async function enrichAdminWatchers(supabase: any): Promise<any[]> {
  const [{ data: watchers, error: wErr }, { data: profiles }] = await Promise.all([
    supabase.from('watchers').select('*').order('updated_at', { ascending: false }),
    supabase.from('profiles').select('*'),
  ]);

  if (wErr) throw wErr;

  const profileMap = new Map<string, any>();
  for (const p of profiles || []) {
    if (p?.id) profileMap.set(p.id, p);
  }

  return (watchers || []).map((w: any) => {
    const p = profileMap.get(w.user_id);
    const email = w.email || p?.email || null;
    const username =
      w.username || p?.username || p?.full_name || p?.display_name || email || w.user_id;
    return {
      ...w,
      email: email || w.user_id,
      username,
      full_name: p?.full_name || null,
    };
  });
}

function buildAdminPriceQuoteLoader() {
  return async (sym: string): Promise<number | null> => {
    try {
      const md = await defaultMarketDataService.getMarketData({
        symbol: sym,
        timeframe: 'M5',
        requiredCount: 5,
        purpose: 'admin_recovery_floating_pnl',
      });
      if (md?.isValid && Array.isArray(md.candles) && md.candles.length > 0) {
        const last = md.candles[md.candles.length - 1];
        const closePrice = Number(last?.close);
        if (Number.isFinite(closePrice) && closePrice > 0) {
          return closePrice;
        }
      }
    } catch {
      // Fail closed cleanly inside prop-firm evaluator if live price is needed
    }
    return null;
  };
}

export async function getPropFirmRecoveryStatusAsAdmin(params: {
  supabase: any;
  targetUserId: string;
}): Promise<{
  ok: boolean;
  statusCode: number;
  isPropFirm: boolean;
  snapshot?: any;
  error?: string;
}> {
  const cleanUserId = typeof params.targetUserId === 'string' ? params.targetUserId.trim() : '';
  if (!cleanUserId) {
    return { ok: false, statusCode: 400, isPropFirm: false, error: 'Target User ID is required.' };
  }

  try {
    const accountConfig = await resolveAuthoritativeAccountConfig({
      userId: cleanUserId,
      supabase: params.supabase,
    });

    if (!accountConfig.valid || accountConfig.accountType !== 'prop') {
      return {
        ok: true,
        statusCode: 200,
        isPropFirm: false,
        snapshot: null,
        error: accountConfig.valid ? undefined : accountConfig.errorMessage,
      };
    }

    const snapRes = await getPropFirmRiskDashboardSnapshot({
      supabase: params.supabase,
      userId: cleanUserId,
      propFirmSettings: accountConfig.propFirmSettings,
      runtimeOverride: {
        priceQuoteLoader: buildAdminPriceQuoteLoader(),
      },
    });

    if (!snapRes.success) {
      return {
        ok: false,
        statusCode: 422,
        isPropFirm: true,
        snapshot: null,
        error: snapRes.error || 'Could not load Prop Firm account risk snapshot.',
      };
    }

    return {
      ok: true,
      statusCode: 200,
      isPropFirm: true,
      snapshot: snapRes.snapshot,
    };
  } catch (err: any) {
    return {
      ok: false,
      statusCode: 500,
      isPropFirm: false,
      error: sanitizeErrorMessage(err),
    };
  }
}

export async function authorizePropFirmRecoveryAsAdmin(params: {
  supabase: any;
  targetUserId: string;
  adminUserId: string;
  adminEmail: string | null;
  confirmAcknowledged: boolean;
  note?: string | null;
  runtimeOverride?: any;
}): Promise<{
  ok: boolean;
  statusCode: number;
  code?: string;
  message?: string;
  error?: string;
  snapshot?: any;
  receipt?: Record<string, any>;
}> {
  const { supabase, targetUserId, adminUserId, adminEmail, confirmAcknowledged, note } = params;
  const cleanUserId = typeof targetUserId === 'string' ? targetUserId.trim() : '';

  if (!cleanUserId) {
    return { ok: false, statusCode: 400, code: 'USER_ID_REQUIRED', error: 'Target User ID is required.' };
  }
  if (!adminUserId) {
    return { ok: false, statusCode: 403, code: 'FORBIDDEN', error: 'Verified administrator identity is required.' };
  }
  if (confirmAcknowledged !== true) {
    return {
      ok: false,
      statusCode: 400,
      code: 'RECOVERY_AUTHORIZATION_INCOMPLETE',
      error: 'Explicit recovery confirmation (confirmAcknowledged=true) is required.',
    };
  }

  try {
    const { data: profile, error: profErr } = await supabase
      .from('profiles')
      .select('id, email, full_name')
      .eq('id', cleanUserId)
      .maybeSingle();

    if (profErr) {
      return { ok: false, statusCode: 500, error: sanitizeErrorMessage(profErr) };
    }
    if (!profile) {
      return { ok: false, statusCode: 404, code: 'USER_NOT_FOUND', error: `User not found (${cleanUserId}).` };
    }

    const accountConfig = await resolveAuthoritativeAccountConfig({
      userId: cleanUserId,
      supabase,
    });

    if (accountConfig.accountType !== 'prop') {
      return {
        ok: false,
        statusCode: 400,
        code: 'NOT_A_PROP_FIRM_ACCOUNT',
        error: 'This user account is configured as a Personal account, not a Prop Firm account.',
      };
    }

    if (!accountConfig.valid) {
      return {
        ok: false,
        statusCode: 400,
        code: accountConfig.errorCode || 'INVALID_ACCOUNT_CONFIG',
        error: accountConfig.errorMessage || 'User Prop Firm configuration is incomplete or invalid.',
      };
    }

    const cleanNote = typeof note === 'string' ? note.trim().slice(0, 500) : '';
    const authorizedByLabel = (adminEmail && adminEmail.trim()) || adminUserId;

    const recoveryRes = await authorizePropFirmAccountRecovery({
      supabase,
      userId: cleanUserId,
      authorizedBy: authorizedByLabel,
      note: cleanNote || undefined,
      confirmAcknowledged: true,
      propFirmSettings: accountConfig.propFirmSettings,
      runtimeOverride: params.runtimeOverride || {
        priceQuoteLoader: buildAdminPriceQuoteLoader(),
      },
    });

    if (!recoveryRes.allowed) {
      const conflictCodes = new Set([
        'PERMANENT_DRAWDOWN_LOCK_CANNOT_BE_OVERRIDDEN',
        'COOLDOWN_STILL_ACTIVE',
        'ROLLING_FIVE_DAY_CAP_ACTIVE',
        'DAILY_LIMIT_ACTIVE',
      ]);
      const statusCode =
        recoveryRes.reasonCode === 'RECOVERY_AUTHORIZATION_INCOMPLETE'
          ? 400
          : conflictCodes.has(recoveryRes.reasonCode)
            ? 409
            : 422;

      return {
        ok: false,
        statusCode,
        code: recoveryRes.reasonCode,
        error: recoveryRes.reason,
        snapshot: recoveryRes.snapshot,
      };
    }

    const nowIso = new Date().toISOString();
    const effectiveAuthorizedAt = recoveryRes.snapshot?.recoveryAuthorizedAt || nowIso;
    const receipt = {
      userId: cleanUserId,
      email: profile.email || null,
      username: profile.full_name || profile.email || cleanUserId,
      authorizedBy: authorizedByLabel,
      authorizedByUserId: adminUserId,
      authorizedAt: effectiveAuthorizedAt,
      accountRecoveryResetAt: effectiveAuthorizedAt,
      note: cleanNote || null,
      riskMode: recoveryRes.snapshot?.currentRiskMode || 'NORMAL',
      adaptiveDailyRiskBudget: recoveryRes.snapshot?.adaptiveDailyRiskBudget ?? null,
      remainingOverallDrawdown: recoveryRes.snapshot?.remainingOverallDrawdown ?? null,
      reason: recoveryRes.reason,
    };

    await writeAdminWatcherAuditLog(supabase, 'ADMIN_PROP_FIRM_RECOVERY', receipt);

    return {
      ok: true,
      statusCode: 200,
      code: recoveryRes.reasonCode,
      message: recoveryRes.reason,
      snapshot: recoveryRes.snapshot,
      receipt,
    };
  } catch (err: any) {
    return {
      ok: false,
      statusCode: 500,
      error: sanitizeErrorMessage(err),
    };
  }
}

export async function enrichAdminUsers(supabase: any): Promise<any[]> {
  const safeSelect = async (promise: Promise<any>) => {
    try {
      const res = await promise;
      return res?.error ? [] : (res?.data || []);
    } catch {
      return [];
    }
  };

  const [
    { data: profiles, error: pErr },
    watchers,
    telegramConns,
    apiKeys,
    propRiskRows,
    tradingPrefsRows,
    propSettingsRows,
    circuitRows,
    tradeLearningRows,
    recoveryLogRows,
  ] = await Promise.all([
    supabase.from('profiles').select('*'),
    safeSelect(supabase.from('watchers').select('*').order('updated_at', { ascending: false })),
    safeSelect(supabase.from('telegram_connections').select('*')),
    safeSelect(supabase.from('user_api_keys').select('*')),
    safeSelect(supabase.from('prop_firm_account_risk_states').select('*')),
    safeSelect(supabase.from('trading_preferences').select('*')),
    safeSelect(supabase.from('prop_firm_settings').select('*')),
    safeSelect(supabase.from('prop_firm_watcher_circuit_states').select('*')),
    safeSelect(supabase.from('trade_learning').select('*')),
    safeSelect(
      supabase
        .from('system_health_logs')
        .select('*')
        .in('status', ['ADMIN_PROP_FIRM_RECOVERY', 'PROP_FIRM_RECOVERY_STATE'])
        .order('created_at', { ascending: false })
        .limit(100)
    ),
  ]);

  if (pErr) throw pErr;

  const watchersByUser = new Map<string, any[]>();
  for (const w of watchers || []) {
    if (!w?.user_id) continue;
    const list = watchersByUser.get(w.user_id) || [];
    list.push(w);
    watchersByUser.set(w.user_id, list);
  }

  const tgMap = new Map<string, boolean>();
  for (const t of telegramConns || []) {
    if (t?.user_id) tgMap.set(t.user_id, Boolean(t.connected));
  }

  const geminiMap = new Map<string, boolean>();
  for (const k of apiKeys || []) {
    if (k?.user_id && k?.provider === 'gemini' && k?.api_key) {
      geminiMap.set(k.user_id, true);
    }
  }

  const riskStateMap = new Map<string, any>();
  for (const r of propRiskRows || []) {
    if (r?.user_id) riskStateMap.set(r.user_id, r);
  }

  const prefsTypeMap = new Map<string, string>();
  for (const tp of tradingPrefsRows || []) {
    if (tp?.user_id && tp?.account_type) {
      prefsTypeMap.set(tp.user_id, String(tp.account_type));
    }
  }

  const propSettingsMap = new Map<string, any>();
  for (const ps of propSettingsRows || []) {
    if (ps?.user_id) propSettingsMap.set(ps.user_id, ps);
  }

  const circuitsByUser = new Map<string, any[]>();
  for (const c of circuitRows || []) {
    if (!c?.user_id) continue;
    const list = circuitsByUser.get(c.user_id) || [];
    list.push(c);
    circuitsByUser.set(c.user_id, list);
  }

  const tradesByUser = new Map<string, any[]>();
  for (const tl of tradeLearningRows || []) {
    if (!tl?.user_id) continue;
    const list = tradesByUser.get(tl.user_id) || [];
    list.push(tl);
    tradesByUser.set(tl.user_id, list);
  }

  const recoveryLogByUser = new Map<string, { resetMs: number; resetIso: string; authorizedAt: string; authorizedBy: string | null }>();
  for (const log of recoveryLogRows || []) {
    if (typeof log?.message !== 'string') continue;
    let parsed: any = null;
    try {
      parsed = JSON.parse(log.message);
    } catch {
      continue;
    }
    if (!parsed?.userId) continue;
    const resetIso = String(parsed.accountRecoveryResetAt || parsed.authorizedAt || log.created_at || '').trim();
    const ms = resetIso ? Date.parse(resetIso) : NaN;
    if (!Number.isFinite(ms)) continue;
    const prev = recoveryLogByUser.get(parsed.userId);
    if (!prev || ms > prev.resetMs) {
      recoveryLogByUser.set(parsed.userId, {
        resetMs: ms,
        resetIso,
        authorizedAt: String(parsed.authorizedAt || resetIso),
        authorizedBy: typeof parsed.authorizedBy === 'string' ? parsed.authorizedBy : null,
      });
    }
  }

  return (profiles || []).map((u: any) => {
    const userWatchers = watchersByUser.get(u.id) || [];
    const activeWatchers = userWatchers.filter((w: any) => w.status === 'active');
    const primaryWatcher = activeWatchers[0] || userWatchers[0] || null;
    const riskRow = riskStateMap.get(u.id) || null;
    const propSetting = propSettingsMap.get(u.id) || null;
    const userCircuits = (circuitsByUser.get(u.id) || []).filter((c: any) => Boolean(c.paused));
    const userTrades = tradesByUser.get(u.id) || [];
    const recoveryLog = recoveryLogByUser.get(u.id) || null;
    const rawAcctType = prefsTypeMap.get(u.id) || primaryWatcher?.account_type || '';
    const isPropFirm =
      rawAcctType.toLowerCase().startsWith('prop') || Boolean(riskRow) || Boolean(propSetting);

    // Derive live account consecutive losses since latest recovery reset (DB row OR audit fallback)
    const rowResetMs = riskRow?.account_recovery_reset_at
      ? Date.parse(String(riskRow.account_recovery_reset_at))
      : NaN;
    const resetMs =
      Number.isFinite(rowResetMs) && recoveryLog
        ? Math.max(rowResetMs, recoveryLog.resetMs)
        : Number.isFinite(rowResetMs)
          ? rowResetMs
          : recoveryLog
            ? recoveryLog.resetMs
            : NaN;

    const sortedTradesAsc = [...userTrades].sort((a, b) => {
      const tA = new Date(a.closed_at || a.created_at || a.opened_at || 0).getTime() || 0;
      const tB = new Date(b.closed_at || b.created_at || b.opened_at || 0).getTime() || 0;
      return tA - tB;
    });
    let computedConsecutiveLosses = 0;
    for (const t of sortedTradesAsc) {
      const rawTs = t.closed_at || t.created_at || t.opened_at;
      const ms = rawTs ? new Date(rawTs).getTime() : NaN;
      if (Number.isFinite(resetMs) && Number.isFinite(ms) && ms <= resetMs) continue;
      const outcome = String(t.outcome || '').trim().toUpperCase();
      if (outcome === 'LOSS') computedConsecutiveLosses += 1;
      else if (outcome === 'WIN' || outcome === 'BREAKEVEN') computedConsecutiveLosses = 0;
    }

    const streakThreshold = 3;
    const pausedAtMs = riskRow?.account_streak_paused_at
      ? Date.parse(String(riskRow.account_streak_paused_at))
      : NaN;
    const recoveredAfterDbStreakFlag =
      Number.isFinite(resetMs) && (!Number.isFinite(pausedAtMs) || resetMs >= pausedAtMs);
    const persistedStreakPaused = recoveredAfterDbStreakFlag ? false : Boolean(riskRow?.account_streak_paused);
    const persistedConsecutiveLosses = recoveredAfterDbStreakFlag
      ? 0
      : Number(riskRow?.account_consecutive_losses || 0);
    const effectiveConsecutiveLosses = Math.max(persistedConsecutiveLosses, computedConsecutiveLosses);
    const accountStreakPaused =
      persistedStreakPaused ||
      (isPropFirm && effectiveConsecutiveLosses >= streakThreshold);
    const drawdownSafetyPaused = Boolean(riskRow?.drawdown_safety_paused);
    const permanentDrawdownLocked = Boolean(riskRow?.permanent_drawdown_locked);
    const initialAcctSize = Number(riskRow?.initial_account_size || propSetting?.account_size || 0);
    const currentDdDollar = Number(riskRow?.current_overall_drawdown || 0);
    const currentDdPct =
      initialAcctSize > 0
        ? Math.round(((currentDdDollar / initialAcctSize) * 100) * 100) / 100
        : 0;

    const effectiveRecoveryAt = riskRow?.recovery_authorized_at || recoveryLog?.authorizedAt || null;
    const effectiveRecoveryBy = riskRow?.recovery_authorized_by || recoveryLog?.authorizedBy || null;

    return {
      ...u,
      telegram_connected: u.telegram_connected ?? tgMap.get(u.id) ?? false,
      gemini_configured: u.gemini_configured ?? geminiMap.get(u.id) ?? false,
      watcher_id: primaryWatcher?.id || null,
      watcher_status: primaryWatcher?.status || 'none',
      selected_pair: primaryWatcher?.selected_pair || primaryWatcher?.symbol || u.selected_pair || 'N/A',
      selected_timeframe: primaryWatcher?.selected_timeframe || u.selected_timeframe || 'N/A',
      last_scan_at: primaryWatcher?.last_scan_at || u.last_scan_at || null,
      stopped_at: primaryWatcher?.stopped_at || null,
      active_watchers_count: activeWatchers.length,
      prop_firm_risk: {
        is_prop_firm: isPropFirm,
        firm_name: propSetting?.firm_name || null,
        risk_mode: riskRow?.risk_mode || null,
        account_streak_paused: accountStreakPaused,
        account_streak_pause_reason:
          accountStreakPaused
            ? (riskRow?.account_streak_pause_reason ||
              `Account-wide pause: ${effectiveConsecutiveLosses}/${streakThreshold} consecutive losses across account watchers.`)
            : null,
        account_streak_paused_at: riskRow?.account_streak_paused_at || null,
        account_consecutive_losses: effectiveConsecutiveLosses,
        drawdown_safety_paused: drawdownSafetyPaused,
        drawdown_safety_pause_reason: riskRow?.drawdown_safety_pause_reason || null,
        drawdown_safety_paused_at: riskRow?.drawdown_safety_paused_at || null,
        permanent_drawdown_locked: permanentDrawdownLocked,
        permanent_lock_reason: riskRow?.permanent_lock_reason || null,
        rolling_five_day_loss: Number(riskRow?.rolling_five_day_loss || 0),
        cooldown_until: riskRow?.cooldown_until || null,
        current_overall_drawdown_pct: currentDdPct,
        paused_circuits_count: userCircuits.length,
        recovery_authorized_at: effectiveRecoveryAt,
        recovery_authorized_by: effectiveRecoveryBy,
        recovery_required:
          !permanentDrawdownLocked &&
          (accountStreakPaused || drawdownSafetyPaused || (userCircuits.length > 0 && !recoveredAfterDbStreakFlag)),
      },
      watchers: userWatchers.map((w: any) => ({
        id: w.id,
        pair: w.selected_pair || w.symbol || 'N/A',
        timeframe: w.selected_timeframe || 'H1',
        status: w.status || 'unknown',
        stopped_at: w.stopped_at || null,
        last_scan_at: w.last_scan_at || null,
      })),
    };
  });
}
