import { Request, Response } from 'express';
import { createClient } from '@supabase/supabase-js';
import { generateStrategySummary } from '../../src/lib/strategy-summarizer.js';
import { parseUserStrategy } from '../../src/lib/strategy-parser.js';
import { resolveUserGeminiKey } from '../../src/lib/gemini-key-resolver.js';
import { sanitizeErrorMessage } from '../../src/lib/secret-sanitizer.js';
import { applyStrictCorsHeaders, strategySummaryRateLimiter } from '../../src/lib/security-http.js';

const MAX_STRATEGY_TEXT_CHARS = 50_000;

const getSupabase = () => {
  const url =
    process.env.SUPABASE_URL ||
    process.env.VITE_SUPABASE_URL ||
    process.env.NEXT_PUBLIC_SUPABASE_URL ||
    '';
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  const fallbackKey = process.env.NODE_ENV === 'production' ? '' : (process.env.VITE_SUPABASE_ANON_KEY || '');
  const key = serviceRoleKey || fallbackKey;
  if (!url || !key) {
    throw new Error('Server Supabase configuration missing (SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required).');
  }
  return createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
};

export default async function strategySummaryHandler(req: Request, res: Response, supabaseOverride?: any) {
  applyStrictCorsHeaders(req, res, 'POST, OPTIONS');
  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }
  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, error: 'Method Not Allowed' });
  }

  try {
    const authHeader = String(req.headers.authorization || req.headers.Authorization || '');
    const tokenHeader = authHeader.startsWith('Bearer ') ? authHeader.substring(7).trim() : '';
    if (!tokenHeader) {
      return res.status(401).json({
        success: false,
        error: 'Authentication required. Please log in or configure your Gemini API key under Settings.'
      });
    }

    const supabase = supabaseOverride || getSupabase();
    let userId: string | null = null;
    try {
      const { data: { user }, error: authErr } = await supabase.auth.getUser(tokenHeader);
      if (!authErr && user?.id) {
        userId = user.id;
      }
    } catch {
      // Invalid token falls through to 401
    }

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const bodyUserId = typeof body.userId === 'string' ? body.userId.trim() : '';

    if (!userId || (bodyUserId && bodyUserId !== userId)) {
      return res.status(userId ? 403 : 401).json({
        success: false,
        error: userId
          ? 'Forbidden: Cannot modify strategy summary for another user.'
          : 'Authentication required. Please log in or configure your Gemini API key under Settings.'
      });
    }

    const rateCheck = strategySummaryRateLimiter.check(`strategy:${userId}`);
    if (!rateCheck.allowed) {
      res.setHeader('Retry-After', String(rateCheck.retryAfterSeconds));
      return res.status(429).json({
        success: false,
        error: 'Too many strategy AI requests. Please wait a moment and try again.'
      });
    }

    const strategyText = typeof body.strategyText === 'string' ? body.strategyText : '';
    if (!strategyText.trim()) {
      return res.status(400).json({
        success: false,
        error: 'Missing strategyText in request body.'
      });
    }
    if (strategyText.length > MAX_STRATEGY_TEXT_CHARS) {
      return res.status(400).json({
        success: false,
        error: `strategyText exceeds maximum length of ${MAX_STRATEGY_TEXT_CHARS} characters.`
      });
    }

    const action = typeof body.action === 'string' ? body.action.trim().toLowerCase() : 'summarize';
    if (action !== 'summarize' && action !== 'parse') {
      return res.status(400).json({
        success: false,
        error: 'Unsupported strategy action.'
      });
    }

    const keyRes = await resolveUserGeminiKey(supabase, userId, 'strategy-summary');
    if (!keyRes.keyPresent || !keyRes.apiKey) {
      return res.status(400).json({
        success: false,
        error: 'Gemini API key is required to generate strategy summary. Please configure your Gemini API key under Settings.'
      });
    }

    if (action === 'parse') {
      const parsedStrategy = await parseUserStrategy(strategyText, keyRes.apiKey);
      return res.status(200).json({
        success: true,
        parsed_strategy: parsedStrategy
      });
    }

    // Extract active strategy text if it's a JSON string
    let activeText = strategyText;
    try {
      const parsed = JSON.parse(strategyText);
      if (parsed && typeof parsed === 'object' && Array.isArray(parsed.strategies)) {
        const active = parsed.strategies.find((s: any) => s.id === parsed.activeId) || parsed.strategies[0];
        activeText = active ? (active.text || '') : '';
      }
    } catch (e) {
      // Not JSON, use as-is
    }

    // 1. Generate summary label using Gemini (max 4 words)
    const summary = await generateStrategySummary(activeText, {
      apiKey: keyRes.apiKey,
      userId,
      supabase,
      keySource: keyRes.keySource,
      watcherId: 'strategy-summary'
    });

    // 2. Store summary in DB if userId is provided
    let updatedInDb = false;
    if (userId) {
      try {
        const { error } = await supabase
          .from('trading_preferences')
          .upsert({
            user_id: userId,
            strategy_text: strategyText,
            strategy_summary: summary,
            updated_at: new Date().toISOString()
          }, { onConflict: 'user_id' });

        if (!error) {
          updatedInDb = true;
        } else if (error.message?.includes('strategy_summary') || error.code === 'PGRST204' || error.message?.includes('schema cache')) {
          console.warn('[Strategy Summary API] Note: strategy_summary column not present in trading_preferences table yet. Upserting strategy_text safely without it.');
          const { error: fallbackErr } = await supabase
            .from('trading_preferences')
            .upsert({
              user_id: userId,
              strategy_text: strategyText,
              updated_at: new Date().toISOString()
            }, { onConflict: 'user_id' });

          if (!fallbackErr) {
            updatedInDb = true;
          } else {
            console.error('[Strategy Summary API] Fallback upsert error:', fallbackErr.message);
          }
        } else {
          console.error('[Strategy Summary API] Supabase update error:', error.message);
        }
      } catch (dbErr: any) {
        console.error('[Strategy Summary API] Exception updating Supabase:', dbErr.message);
      }
    }

    return res.status(200).json({
      success: true,
      strategy_summary: summary,
      updated_in_db: updatedInDb
    });
  } catch (err: any) {
    const safeErr = sanitizeErrorMessage(err);
    console.error('[Strategy Summary API] Error:', safeErr);
    const statusCode = err.errorType === 'QUOTA_EXHAUSTED' ? 429 : 400;
    return res.status(statusCode).json({
      success: false,
      error: safeErr,
      errorType: err.errorType
    });
  }
}
