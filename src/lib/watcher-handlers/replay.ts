import { createClient } from '@supabase/supabase-js';
import { runWatcherDiagnosticReplay } from '../watcher-diagnostic-engine.js';
import { verifyAdminAuth } from '../auth-admin.js';
import { sanitizeErrorMessage } from '../secret-sanitizer.js';
import { applyStrictCorsHeaders } from '../security-http.js';

const getSupabase = () => {
  const url = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '';
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  const fallbackKey = process.env.NODE_ENV === 'production' ? '' : (process.env.VITE_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY || '');
  const key = serviceRoleKey || fallbackKey;
  if (!url || !key) {
    throw new Error('Supabase configuration missing');
  }
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
};

export default async function handler(req: any, res: any, supabaseOverride?: any) {
  applyStrictCorsHeaders(req, res, 'GET, POST, OPTIONS');
  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }
  if (req.method !== 'POST' && req.method !== 'GET') {
    return res.status(405).json({ error: 'Method Not Allowed. Use POST or GET.' });
  }

  try {
    const supabase = supabaseOverride || getSupabase();
    const authHeader = req.headers?.authorization || req.headers?.Authorization || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.substring(7).trim() : authHeader.trim();

    if (!token) {
      return res.status(401).json({ success: false, error: 'Unauthorized: Valid session token is required.' });
    }

    const { data: { user }, error: authErr } = await supabase.auth.getUser(token);
    if (authErr || !user) {
      return res.status(401).json({ success: false, error: 'Unauthorized: Invalid or expired session token.' });
    }

    const params = req.method === 'POST' ? (req.body || {}) : (req.query || {});
    const watcherId = params.watcher_id || params.watcherId;
    const pair = params.pair;
    const timeframe = params.timeframe;
    const historicalTimestamp = params.historical_timestamp || params.timestamp;
    const skipGemini = params.skipGemini === true || params.skip_gemini === 'true';

    if (!watcherId) {
      return res.status(400).json({
        error: 'Missing required parameter: watcher_id',
        usage: {
          endpoint: '/api/watcher/replay',
          method: 'POST',
          body: {
            watcher_id: 'string (required)',
            pair: 'string (optional, e.g. BTCUSD)',
            timeframe: 'string (optional, e.g. M5)',
            historical_timestamp: 'string or number (optional ISO date or epoch ms)',
            skipGemini: 'boolean (optional)'
          }
        }
      });
    }

    const cleanWatcherId = String(watcherId).trim();
    const { data: watcher, error: watcherErr } = await supabase
      .from('watchers')
      .select('id, user_id')
      .eq('id', cleanWatcherId)
      .maybeSingle();

    if (watcherErr) {
      return res.status(500).json({ success: false, error: sanitizeErrorMessage(watcherErr) });
    }
    if (!watcher) {
      return res.status(404).json({ success: false, error: `Watcher not found (${cleanWatcherId}).` });
    }

    if (watcher.user_id !== user.id) {
      const adminCheck = await verifyAdminAuth(req, supabase);
      if (!adminCheck.isAdmin) {
        return res.status(403).json({
          success: false,
          error: 'Forbidden: Cannot replay diagnostics for another user\'s watcher.'
        });
      }
    }

    const report = await runWatcherDiagnosticReplay({
      watcherId: cleanWatcherId,
      pair: pair ? String(pair).trim().toUpperCase() : undefined,
      timeframe: timeframe ? String(timeframe).trim().toUpperCase() : undefined,
      historicalTimestamp: historicalTimestamp ? (isNaN(Number(historicalTimestamp)) ? historicalTimestamp : Number(historicalTimestamp)) : undefined,
      skipGemini,
      supabaseOverride: supabase
    });

    return res.status(200).json(report);

  } catch (err: any) {
    const safeMsg = sanitizeErrorMessage(err);
    console.error('[API Watcher Replay Error]:', safeMsg);
    return res.status(500).json({
      error: 'Diagnostic replay execution failed',
      message: safeMsg
    });
  }
}
