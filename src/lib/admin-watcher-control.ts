import { sanitizeErrorMessage } from './secret-sanitizer.js';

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

export async function enrichAdminUsers(supabase: any): Promise<any[]> {
  const [{ data: profiles, error: pErr }, { data: watchers }, { data: telegramConns }, { data: apiKeys }] =
    await Promise.all([
      supabase.from('profiles').select('*'),
      supabase.from('watchers').select('*').order('updated_at', { ascending: false }),
      supabase.from('telegram_connections').select('user_id, connected'),
      supabase.from('user_api_keys').select('user_id, provider, api_key'),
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

  return (profiles || []).map((u: any) => {
    const userWatchers = watchersByUser.get(u.id) || [];
    const activeWatchers = userWatchers.filter((w: any) => w.status === 'active');
    const primaryWatcher = activeWatchers[0] || userWatchers[0] || null;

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
