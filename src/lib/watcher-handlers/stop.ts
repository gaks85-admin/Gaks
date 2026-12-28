import { createClient } from '@supabase/supabase-js';
import { verifyAdminAuth } from '../auth-admin.js';
import { stopWatcherAsAdmin } from '../admin-watcher-control.js';
import { redactSecretsInText, sanitizeErrorMessage } from '../secret-sanitizer.js';
import { applyStrictCorsHeaders } from '../security-http.js';
import { recordIntentionalWatcherStop } from '../admin-monitoring.js';

const getSupabase = () => {
  const url = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '';
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  const fallbackKey = process.env.NODE_ENV === 'production' ? '' : (process.env.VITE_SUPABASE_ANON_KEY || '');
  const key = serviceRoleKey || fallbackKey;

  if (!url || !key) {
    throw new Error('Supabase configuration missing (SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required)');
  }

  return createClient(url, key, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  });
};

export default async function handler(req: any, res: any, supabaseOverride?: any) {
  applyStrictCorsHeaders(req, res, 'POST, OPTIONS');
  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, error: 'Method Not Allowed' });
  }

  try {
    const authHeader = req.headers?.authorization || req.headers?.Authorization || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.substring(7).trim() : authHeader.trim();

    if (!token) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized: Valid session token is required.',
      });
    }

    const supabase = supabaseOverride || getSupabase();

    // Cryptographically verify JWT server-side — never trust body.userId to bypass ownership
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser(token);

    if (authError || !user) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized: Invalid or expired session token.',
      });
    }

    const authenticatedUserId = user.id;
    const requestedUserId = typeof req.body?.userId === 'string' ? req.body.userId.trim() : '';
    const watcherId = typeof req.body?.watcherId === 'string' ? req.body.watcherId.trim() : '';
    const selectedPair = req.body?.selected_pair || req.body?.symbol;
    const action = req.body?.action === 'delete' ? 'delete' : 'stop';

    // Lazy admin check: only verify admin status when targeting another user
    let isVerifiedAdmin: boolean | null = null;
    let verifiedAdminEmail: string | null = user.email || null;
    const ensureAdmin = async (): Promise<boolean> => {
      if (isVerifiedAdmin !== null) return isVerifiedAdmin;
      const adminCheck = await verifyAdminAuth(req, supabase);
      isVerifiedAdmin = adminCheck.isAdmin;
      verifiedAdminEmail = adminCheck.email;
      return isVerifiedAdmin;
    };

    if (requestedUserId && requestedUserId !== authenticatedUserId) {
      const okAdmin = await ensureAdmin();
      if (!okAdmin) {
        return res.status(403).json({
          success: false,
          error: 'Forbidden: Only administrators can stop another user\'s watcher.',
        });
      }
    }

    const targetUserId = requestedUserId || authenticatedUserId;

    // Fetch exact watcher(s) — NEVER fall back to admin's own userId when watcherId is provided
    let query = supabase.from('watchers').select('*');
    if (watcherId) {
      query = query.eq('id', watcherId);
    } else {
      query = query.eq('user_id', targetUserId);
    }

    const { data: allWatchers, error: fetchError } = await query;

    if (fetchError) {
      const safeErr = redactSecretsInText(fetchError.message);
      console.error('[Watcher Stop] Error fetching watchers:', safeErr);
      return res.status(500).json({ success: false, error: safeErr });
    }

    let watchers = allWatchers || [];
    if (selectedPair && !watcherId) {
      const cleanTarget = String(selectedPair).replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
      watchers = watchers.filter((w: any) => {
        const p = w.selected_pair || w.symbol || '';
        return String(p).replace(/[^a-zA-Z0-9]/g, '').toUpperCase() === cleanTarget;
      });
    }

    if (watchers.length === 0) {
      if (watcherId) {
        return res.status(404).json({
          success: false,
          error: `Watcher not found (${watcherId}).`,
        });
      }
      return res.status(200).json({ success: true, message: 'No active watchers found to stop.' });
    }

    // Strict ownership & admin isolation check for every targeted watcher
    for (const w of watchers) {
      if (w.user_id !== authenticatedUserId) {
        const okAdmin = await ensureAdmin();
        if (!okAdmin) {
          return res.status(403).json({
            success: false,
            error: 'Forbidden: You cannot stop a watcher owned by another user.',
          });
        }
      }
    }

    // If an admin is stopping a watcher, use authoritative admin stop (preserves row, strategy config & open trades)
    const isAdminRequest = await ensureAdmin();
    if (action !== 'delete' && isAdminRequest) {
      const receipts = [];
      for (const w of watchers) {
        const result = await stopWatcherAsAdmin({
          supabase,
          watcherId: w.id,
          adminUserId: authenticatedUserId,
          adminEmail: verifiedAdminEmail,
          reason: typeof req.body?.reason === 'string' ? req.body.reason : 'Stopped via /api/watcher/stop by administrator',
        });
        if (!result.ok) {
          return res.status(result.statusCode || 500).json({
            success: false,
            error: result.error || 'Failed to stop watcher.',
          });
        }
        receipts.push(result.receipt);
      }
      return res.status(200).json({
        success: true,
        message: 'Watcher successfully stopped by administrator.',
        receipt: receipts[0],
        receipts,
      });
    }

    const nowIso = new Date().toISOString();
    const clearedFields = {
      trade_status: 'WAITING',
      entry_price: null,
      stop_loss: null,
      take_profit: null,
      direction: null,
      opened_at: null,
      closed_at: null,
      cooldown_until: null,
      signal_message_id: null,
      last_scan_at: null,
      updated_at: nowIso,
    };

    for (const w of watchers) {
      const previousStatus = w.status || 'UNKNOWN';

      if (action === 'delete') {
        await supabase.from('watchers').update(clearedFields).eq('id', w.id);
        await supabase.from('watchers').delete().eq('id', w.id);
      } else {
        const stopRes = await supabase
          .from('watchers')
          .update({
            status: 'stopped',
            stopped_at: nowIso,
            stopped_by: authenticatedUserId,
            stopped_by_email: user.email || null,
            ...clearedFields,
          })
          .eq('id', w.id);

        if (stopRes.error && (stopRes.error.code === '42703' || stopRes.error.message?.includes('stopped_by'))) {
          await supabase
            .from('watchers')
            .update({
              status: 'stopped',
              stopped_at: nowIso,
              ...clearedFields,
            })
            .eq('id', w.id);
        }
      }

      await recordIntentionalWatcherStop({
        watcherId: w.id,
        actor: authenticatedUserId,
        supabase,
      });

      console.log(`\n[WATCHER STOPPED]`);
      console.log(`Watcher ID: ${w.id}`);
      console.log(`Pair: ${w.selected_pair || 'N/A'}`);
      console.log(`Previous Status: ${previousStatus}`);
      console.log(`Cron monitoring stopped: YES\n`);
    }

    return res.status(200).json({
      success: true,
      message: `Watcher(s) successfully ${action === 'delete' ? 'deleted' : 'stopped'}.`,
    });
  } catch (err: any) {
    const safeErr = sanitizeErrorMessage(err);
    console.error('[Watcher Stop] Unexpected error:', safeErr);
    return res.status(500).json({ success: false, error: safeErr });
  }
}
