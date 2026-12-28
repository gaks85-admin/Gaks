type VercelRequest = any;
type VercelResponse = any;
import { createClient } from '@supabase/supabase-js';
import { randomBytes } from 'node:crypto';
import { sanitizeErrorMessage } from '../../src/lib/secret-sanitizer.js';
import {
  isMissingSchemaObjectError,
  recordTelegramDiagnostic,
} from '../../src/lib/telegram-diagnostics.js';

export interface TelegramDisconnectDeps {
  supabase?: any;
  generateToken?: () => string;
  now?: () => string;
}

const ALLOWED_ORIGINS = [
  'https://gaks-ai.vercel.app',
  'http://localhost:5173',
  'http://localhost:3000',
];

function isAllowedOrigin(origin: string | undefined, hostHeader?: string): boolean {
  if (!origin) return false;
  if (ALLOWED_ORIGINS.includes(origin)) return true;
  if (
    origin.endsWith('.vercel.app') ||
    origin.endsWith('.run.app') ||
    origin.endsWith('.googleusercontent.com') ||
    origin.endsWith('.scf.usercontent.goog') ||
    origin === 'https://aistudio.google.com'
  ) {
    return true;
  }
  if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) {
    return true;
  }
  if (hostHeader && (origin === `https://${hostHeader}` || origin === `http://${hostHeader}`)) {
    return true;
  }
  return false;
}

function applyCorsHeaders(req: VercelRequest, res: VercelResponse) {
  const origin = req?.headers?.origin;
  const hostHeader = typeof req?.headers?.host === 'string' ? req.headers.host : undefined;
  res.setHeader('Vary', 'Origin');

  if (isAllowedOrigin(origin, hostHeader)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
  } else if (!origin) {
    res.setHeader('Access-Control-Allow-Origin', 'https://gaks-ai.vercel.app');
  }

  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With');
}

function getSupabaseServerClient() {
  const url =
    process.env.SUPABASE_URL ||
    process.env.VITE_SUPABASE_URL ||
    process.env.NEXT_PUBLIC_SUPABASE_URL ||
    '';
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || '';

  if (!url || !key) {
    throw new Error(
      'Server Supabase configuration missing (SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required).'
    );
  }

  return createClient(url, key, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  });
}

function isMissingColumnError(error: any): boolean {
  const msg = String(error?.message || '').toLowerCase();
  const code = String(error?.code || '');
  return (
    code === '42703' ||
    code === 'PGRST204' ||
    (msg.includes('column') && msg.includes('does not exist')) ||
    msg.includes('could not find the')
  );
}

function extractBearerToken(req: VercelRequest): string {
  const authHeader = String(req?.headers?.authorization || req?.headers?.Authorization || '');
  if (!authHeader.startsWith('Bearer ')) return '';
  return authHeader.slice(7).trim();
}

function generateSecureHexToken(): string {
  return randomBytes(24).toString('hex');
}

export async function handleTelegramDisconnect(
  req: VercelRequest,
  res: VercelResponse,
  deps: TelegramDisconnectDeps = {}
) {
  applyCorsHeaders(req, res);

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, error: 'Method not allowed.' });
  }

  const bearerToken = extractBearerToken(req);
  if (!bearerToken) {
    return res.status(401).json({
      success: false,
      error: 'Authentication required to disconnect Telegram.',
    });
  }

  let supabase: any;
  try {
    supabase = deps.supabase || getSupabaseServerClient();
  } catch (err: any) {
    console.error('[Telegram Disconnect] Server config error:', sanitizeErrorMessage(err));
    return res.status(500).json({
      success: false,
      error: 'Server configuration error while disconnecting Telegram.',
    });
  }

  try {
    const { data: authData, error: authError } = await supabase.auth.getUser(bearerToken);
    if (authError || !authData?.user?.id) {
      return res.status(401).json({
        success: false,
        error: 'Invalid or expired session.',
      });
    }

    const userId = String(authData.user.id);

    // Explicitly reject any attempt to specify a different userId in the request body
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const requestedUserId = body.userId ?? body.user_id;
    if (requestedUserId !== undefined && requestedUserId !== null && String(requestedUserId) !== userId) {
      return res.status(403).json({
        success: false,
        error: 'You are not authorized to disconnect another user’s Telegram account.',
      });
    }

    // Look up existing connection row owned by the authenticated user
    const { data: existing, error: selectError } = await supabase
      .from('telegram_connections')
      .select('id, user_id, connected')
      .eq('user_id', userId)
      .maybeSingle();

    if (selectError) {
      console.error('[Telegram Disconnect] Lookup failed:', sanitizeErrorMessage(selectError));
      return res.status(500).json({
        success: false,
        error: 'Failed to verify existing Telegram connection.',
      });
    }

    const nowIso = (deps.now || (() => new Date().toISOString()))();
    const rotatedToken = (deps.generateToken || generateSecureHexToken)();
    const alreadyDisconnected = !existing || !existing.connected;

    if (existing) {
      let updateRes = await supabase
        .from('telegram_connections')
        .update({
          connected: false,
          connected_at: null,
          telegram_chat_id: null,
          telegram_user_id: null,
          telegram_username: null,
          connection_token: rotatedToken,
          token_expires_at: null,
          token_consumed_at: null,
          updated_at: nowIso,
        })
        .eq('user_id', userId);

      // Graceful fallback if optional migration columns are not yet applied
      if (updateRes.error && isMissingSchemaObjectError(updateRes.error)) {
        updateRes = await supabase
          .from('telegram_connections')
          .update({
            connected: false,
            connected_at: null,
            telegram_chat_id: null,
            telegram_user_id: null,
            telegram_username: null,
            connection_token: rotatedToken,
            updated_at: nowIso,
          })
          .eq('user_id', userId);
      }

      if (updateRes.error) {
        console.error('[Telegram Disconnect] Update failed:', sanitizeErrorMessage(updateRes.error));
        return res.status(500).json({
          success: false,
          error: 'Failed to disconnect Telegram connection in database.',
        });
      }
    }

    // Best-effort sync on profiles (does not touch unrelated profile settings)
    try {
      const { error: profileErr } = await supabase
        .from('profiles')
        .update({ telegram_connected: false })
        .eq('id', userId);
      if (profileErr && !isMissingColumnError(profileErr)) {
        console.warn('[Telegram Disconnect] Profile sync warning:', sanitizeErrorMessage(profileErr));
      }
    } catch (err) {
      console.warn('[Telegram Disconnect] Profile sync exception:', sanitizeErrorMessage(err));
    }

    try {
      const { error: profileChatErr } = await supabase
        .from('profiles')
        .update({ telegram_chat_id: null })
        .eq('id', userId);
      if (profileChatErr && !isMissingColumnError(profileChatErr)) {
        console.warn('[Telegram Disconnect] Profile chat ID clear warning:', sanitizeErrorMessage(profileChatErr));
      }
    } catch {
      // Optional column
    }

    // Clear stale telegram_chat_id on all watchers owned by this user so no watcher
    // can deliver notifications to the disconnected account. Watcher status and
    // strategy configuration are preserved.
    try {
      const { error: watcherErr } = await supabase
        .from('watchers')
        .update({ telegram_chat_id: null })
        .eq('user_id', userId);
      if (watcherErr && !isMissingColumnError(watcherErr)) {
        console.warn('[Telegram Disconnect] Watcher chat ID clear warning:', sanitizeErrorMessage(watcherErr));
      }
    } catch (err) {
      console.warn('[Telegram Disconnect] Watcher sync exception:', sanitizeErrorMessage(err));
    }

    await recordTelegramDiagnostic({
      eventType: 'ACCOUNT_DISCONNECTED',
      userId,
      status: 'INFO',
      reason: alreadyDisconnected ? 'ALREADY_DISCONNECTED_TOKEN_ROTATED' : 'USER_DISCONNECTED',
      supabase,
    });

    return res.status(200).json({
      success: true,
      connected: false,
      alreadyDisconnected,
      disconnectedAt: nowIso,
    });
  } catch (err: any) {
    console.error('[Telegram Disconnect] Unhandled exception:', sanitizeErrorMessage(err));
    return res.status(500).json({
      success: false,
      error: 'Unexpected server error while disconnecting Telegram.',
    });
  }
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  return handleTelegramDisconnect(req, res);
}
