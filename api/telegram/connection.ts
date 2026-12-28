type VercelRequest = any;
type VercelResponse = any;
import { createClient } from '@supabase/supabase-js';
import { randomBytes } from 'node:crypto';
import { sanitizeErrorMessage } from '../../src/lib/secret-sanitizer.js';
import { applyStrictCorsHeaders } from '../../src/lib/security-http.js';
import {
  isMissingSchemaObjectError,
  maskChatId,
  recordTelegramDiagnostic,
} from '../../src/lib/telegram-diagnostics.js';

export const TELEGRAM_BOT_USERNAME = process.env.TELEGRAM_BOT_USERNAME || 'Gaksai_bot';
export const TELEGRAM_TOKEN_TTL_MS = 15 * 60 * 1000; // 15 minutes

export interface TelegramConnectionApiDeps {
  supabase?: any;
  generateToken?: () => string;
  now?: () => Date;
  botUsername?: string;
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

function extractBearerToken(req: VercelRequest): string {
  const authHeader = String(req?.headers?.authorization || req?.headers?.Authorization || '');
  if (!authHeader.startsWith('Bearer ')) return '';
  return authHeader.slice(7).trim();
}

function generateSecureHexToken(): string {
  return randomBytes(24).toString('hex');
}

function resolveDeepLink(token: string, botUsername: string): string {
  const cleanBot = botUsername.replace(/^@/, '').trim() || 'Gaksai_bot';
  return `https://t.me/${cleanBot}?start=${encodeURIComponent(token)}`;
}

function resolveTokenExpiryIso(row: any): string | null {
  if (!row || row.connected) return null;
  if (row.token_expires_at) {
    const parsed = new Date(row.token_expires_at);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
  }
  if (row.updated_at) {
    const parsed = new Date(row.updated_at);
    if (!Number.isNaN(parsed.getTime())) {
      return new Date(parsed.getTime() + TELEGRAM_TOKEN_TTL_MS).toISOString();
    }
  }
  return null;
}

async function handleGetStatus(
  supabase: any,
  userId: string,
  nowDate: Date,
  res: VercelResponse
) {
  const { data: connection, error } = await supabase
    .from('telegram_connections')
    .select('*')
    .eq('user_id', userId)
    .maybeSingle();

  if (error) {
    console.error('[Telegram Status] Query failed:', sanitizeErrorMessage(error));
    return res.status(500).json({
      success: false,
      error: 'Failed to retrieve Telegram connection status.',
    });
  }

  const isConnected = Boolean(connection?.connected === true && connection?.telegram_chat_id);
  const expiresIso = !isConnected ? resolveTokenExpiryIso(connection) : null;
  const tokenPending = Boolean(
    !isConnected &&
      connection?.connection_token &&
      expiresIso &&
      new Date(expiresIso).getTime() > nowDate.getTime()
  );

  // Best-effort last delivery summary for diagnostics in Settings UI
  let lastDelivery: {
    status: string;
    deliveredAt: string | null;
    errorDescription: string | null;
  } | null = null;
  try {
    const { data: delRows, error: delErr } = await supabase
      .from('telegram_delivery_logs')
      .select('status, delivered_at, created_at, error_description')
      .eq('user_id', userId)
      .order('created_at', { ascending: false })
      .limit(1);
    if (!delErr && Array.isArray(delRows) && delRows.length > 0) {
      lastDelivery = {
        status: delRows[0].status,
        deliveredAt: delRows[0].delivered_at || delRows[0].created_at || null,
        errorDescription: delRows[0].error_description || null,
      };
    }
  } catch {
    // Optional migration table
  }

  await recordTelegramDiagnostic({
    eventType: 'STATUS_RETRIEVED',
    userId,
    chatId: isConnected ? connection.telegram_chat_id : null,
    status: 'INFO',
    reason: isConnected ? 'CONNECTED' : tokenPending ? 'PENDING_LINK' : 'DISCONNECTED',
    supabase,
  });

  // NEVER expose connection_token in status responses
  return res.status(200).json({
    success: true,
    connection: {
      connected: isConnected,
      telegram_username: isConnected ? connection.telegram_username || null : null,
      telegram_chat_id_masked: isConnected ? maskChatId(connection.telegram_chat_id) : null,
      telegram_user_id_masked: isConnected ? maskChatId(connection.telegram_user_id) : null,
      connected_at: isConnected ? connection.connected_at || null : null,
      updated_at: connection?.updated_at || null,
      token_pending: tokenPending,
      token_expires_at: tokenPending ? expiresIso : null,
      last_delivery: lastDelivery,
    },
  });
}

async function handleInitiateConnect(
  supabase: any,
  userId: string,
  nowDate: Date,
  deps: TelegramConnectionApiDeps,
  res: VercelResponse
) {
  const { data: existing, error: selectError } = await supabase
    .from('telegram_connections')
    .select('id, user_id, connected, telegram_chat_id, telegram_username, connected_at')
    .eq('user_id', userId)
    .maybeSingle();

  if (selectError) {
    console.error('[Telegram Connect] Lookup failed:', sanitizeErrorMessage(selectError));
    return res.status(500).json({
      success: false,
      error: 'Failed to check existing Telegram connection.',
    });
  }

  if (existing?.connected && existing?.telegram_chat_id) {
    return res.status(200).json({
      success: true,
      alreadyConnected: true,
      token: null,
      deepLink: null,
      expiresAt: null,
      connection: {
        connected: true,
        telegram_username: existing.telegram_username || null,
        telegram_chat_id_masked: maskChatId(existing.telegram_chat_id),
        connected_at: existing.connected_at || null,
      },
    });
  }

  const token = (deps.generateToken || generateSecureHexToken)();
  const nowIso = nowDate.toISOString();
  const expiresAtIso = new Date(nowDate.getTime() + TELEGRAM_TOKEN_TTL_MS).toISOString();
  const botUsername = deps.botUsername || TELEGRAM_BOT_USERNAME;
  const deepLink = resolveDeepLink(token, botUsername);

  if (existing) {
    // Atomic guard: only rotate token while disconnected
    let updateRes = await supabase
      .from('telegram_connections')
      .update({
        connection_token: token,
        token_expires_at: expiresAtIso,
        token_consumed_at: null,
        updated_at: nowIso,
      })
      .eq('user_id', userId)
      .eq('connected', false)
      .select('id');

    // Graceful fallback if optional migration columns are not yet applied
    if (updateRes.error && isMissingSchemaObjectError(updateRes.error)) {
      updateRes = await supabase
        .from('telegram_connections')
        .update({
          connection_token: token,
          updated_at: nowIso,
        })
        .eq('user_id', userId)
        .eq('connected', false)
        .select('id');
    }

    if (updateRes.error) {
      console.error('[Telegram Connect] Update failed:', sanitizeErrorMessage(updateRes.error));
      return res.status(500).json({
        success: false,
        error: 'Failed to save Telegram verification token.',
      });
    }

    if (!updateRes.data || updateRes.data.length === 0) {
      const { data: latest } = await supabase
        .from('telegram_connections')
        .select('connected, telegram_chat_id, telegram_username, connected_at')
        .eq('user_id', userId)
        .maybeSingle();

      if (latest?.connected && latest?.telegram_chat_id) {
        return res.status(200).json({
          success: true,
          alreadyConnected: true,
          token: null,
          deepLink: null,
          expiresAt: null,
        });
      }

      return res.status(409).json({
        success: false,
        error: 'Could not prepare Telegram connection link. Please retry.',
      });
    }
  } else {
    let insertRes = await supabase
      .from('telegram_connections')
      .insert({
        user_id: userId,
        connection_token: token,
        token_expires_at: expiresAtIso,
        token_consumed_at: null,
        connected: false,
        telegram_chat_id: null,
        telegram_user_id: null,
        telegram_username: null,
        connected_at: null,
        created_at: nowIso,
        updated_at: nowIso,
      });

    if (insertRes.error && isMissingSchemaObjectError(insertRes.error)) {
      insertRes = await supabase
        .from('telegram_connections')
        .insert({
          user_id: userId,
          connection_token: token,
          connected: false,
          telegram_chat_id: null,
          telegram_user_id: null,
          telegram_username: null,
          connected_at: null,
          created_at: nowIso,
          updated_at: nowIso,
        });
    }

    if (insertRes.error) {
      // Handle concurrent insert race gracefully
      const { data: latest } = await supabase
        .from('telegram_connections')
        .select('connected, telegram_chat_id')
        .eq('user_id', userId)
        .maybeSingle();

      if (latest?.connected && latest?.telegram_chat_id) {
        return res.status(200).json({
          success: true,
          alreadyConnected: true,
          token: null,
          deepLink: null,
          expiresAt: null,
        });
      }

      console.error('[Telegram Connect] Insert failed:', sanitizeErrorMessage(insertRes.error));
      return res.status(500).json({
        success: false,
        error: 'Failed to create Telegram connection link.',
      });
    }
  }

  await recordTelegramDiagnostic({
    eventType: 'CONNECTION_INITIATED',
    userId,
    token,
    status: 'INFO',
    reason: 'TOKEN_ISSUED',
    metadata: {
      expiresAt: expiresAtIso,
      ttlMinutes: Math.round(TELEGRAM_TOKEN_TTL_MS / 60000),
      botUsername: botUsername.replace(/^@/, ''),
    },
    supabase,
  });

  return res.status(200).json({
    success: true,
    alreadyConnected: false,
    token,
    deepLink,
    botUsername: botUsername.replace(/^@/, ''),
    expiresAt: expiresAtIso,
  });
}

export async function handleTelegramConnectionApi(
  req: VercelRequest,
  res: VercelResponse,
  deps: TelegramConnectionApiDeps = {}
) {
  applyStrictCorsHeaders(req, res, 'GET, POST, OPTIONS');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'GET' && req.method !== 'POST') {
    return res.status(405).json({ success: false, error: 'Method not allowed.' });
  }

  const bearerToken = extractBearerToken(req);
  if (!bearerToken) {
    return res.status(401).json({
      success: false,
      error: 'Authentication required.',
    });
  }

  let supabase: any;
  try {
    supabase = deps.supabase || getSupabaseServerClient();
  } catch (err: any) {
    console.error('[Telegram Connection API] Server config error:', sanitizeErrorMessage(err));
    return res.status(500).json({
      success: false,
      error: 'Server configuration error.',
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

    // Explicitly reject any attempt to spoof another user's ID in query/body
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const query = req.query && typeof req.query === 'object' ? req.query : {};
    const requestedUserId = body.userId ?? body.user_id ?? query.userId ?? query.user_id;
    if (requestedUserId !== undefined && requestedUserId !== null && String(requestedUserId) !== userId) {
      await recordTelegramDiagnostic({
        eventType: 'CONNECTION_REJECTED',
        userId,
        status: 'WARNING',
        reason: 'CROSS_USER_REQUEST_REJECTED',
        supabase,
      });
      return res.status(403).json({
        success: false,
        error: 'Not authorized to access another user’s Telegram connection.',
      });
    }

    const nowDate = (deps.now || (() => new Date()))();

    if (req.method === 'GET') {
      return await handleGetStatus(supabase, userId, nowDate, res);
    }

    return await handleInitiateConnect(supabase, userId, nowDate, deps, res);
  } catch (err: any) {
    console.error('[Telegram Connection API] Unhandled exception:', sanitizeErrorMessage(err));
    return res.status(500).json({
      success: false,
      error: 'Unexpected server error handling Telegram connection.',
    });
  }
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  return handleTelegramConnectionApi(req, res);
}
