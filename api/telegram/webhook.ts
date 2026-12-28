type VercelRequest = any;
type VercelResponse = any;
import { createClient } from '@supabase/supabase-js';
import { maskTokenPrefix, redactSecretsInText, sanitizeErrorMessage } from '../../src/lib/secret-sanitizer.js';
import {
  applyStrictCorsHeaders,
  constantTimeEqual,
  getClientIp,
  telegramWebhookRateLimiter,
} from '../../src/lib/security-http.js';
import {
  completeAdminTelegramLinkFromWebhook,
  getAdminMonitoringSettings,
  recordThresholdedSignal,
  reportMonitoringEvent,
} from '../../src/lib/admin-monitoring.js';

export interface TelegramWebhookDeps {
  supabase?: any;
  sendMessage?: (chatId: string | number, text: string) => Promise<void>;
  now?: () => string;
  webhookSecret?: string;
}

/**
 * Self-contained Supabase client initialization (requires service_role in server runtime).
 */
const getSupabase = () => {
  const url =
    process.env.SUPABASE_URL ||
    process.env.VITE_SUPABASE_URL ||
    process.env.NEXT_PUBLIC_SUPABASE_URL ||
    '';
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || '';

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

/**
 * Sends a Markdown message back to the user via Telegram Bot API
 */
async function sendTelegramMessage(chatId: string | number, text: string) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) {
    console.warn('TELEGRAM_BOT_TOKEN is not defined in environment variables.');
    return;
  }

  const url = `https://api.telegram.org/bot${token}/sendMessage`;
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        chat_id: chatId,
        text: text,
        parse_mode: 'Markdown',
      }),
    });

    if (!response.ok) {
      console.error(
        `Telegram sendMessage failed with status ${response.status}:`,
        redactSecretsInText(await response.text())
      );
    }
  } catch (err) {
    console.error('Error sending Telegram message:', sanitizeErrorMessage(err));
  }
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

export async function handleTelegramWebhook(
  req: VercelRequest,
  res: VercelResponse,
  deps: TelegramWebhookDeps = {}
) {
  applyStrictCorsHeaders(req, res, 'GET, POST, OPTIONS', {
    allowedHeaders: 'Content-Type, Authorization, X-Requested-With, X-Telegram-Bot-Api-Secret-Token',
  });

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  const nowIso = (deps.now || (() => new Date().toISOString()))();

  // GET Handler: Minimal liveness check (no internal architecture leaks)
  if (req.method === 'GET') {
    return res.status(200).json({
      status: 'operational',
      timestamp: nowIso,
    });
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  // Per-IP rate limit on webhook ingress
  const clientIp = getClientIp(req);
  const rateCheck = telegramWebhookRateLimiter.check(`tg-webhook:${clientIp}`);
  if (!rateCheck.allowed) {
    res.setHeader('Retry-After', String(rateCheck.retryAfterSeconds));
    return res.status(429).json({ success: false, error: 'Too many requests.' });
  }

  // Enforce X-Telegram-Bot-Api-Secret-Token whenever configured or in production
  const configuredSecret = (
    deps.webhookSecret ??
    process.env.TELEGRAM_WEBHOOK_SECRET ??
    ''
  ).trim();
  const requireSecret = Boolean(configuredSecret) || (process.env.NODE_ENV === 'production' && !deps.supabase);
  if (requireSecret) {
    if (!configuredSecret) {
      console.error('[Telegram Webhook] TELEGRAM_WEBHOOK_SECRET is missing in production.');
      return res.status(500).json({ success: false, error: 'Webhook verification not configured.' });
    }
    const headerSecret = String(
      req.headers?.['x-telegram-bot-api-secret-token'] ||
        req.headers?.['X-Telegram-Bot-Api-Secret-Token'] ||
        ''
    ).trim();
    if (!constantTimeEqual(headerSecret, configuredSecret)) {
      const { settings } = await getAdminMonitoringSettings(deps.supabase);
      const secCounter = await recordThresholdedSignal({
        counterKey: 'security:telegram_webhook_secret_failures:5m',
        windowSeconds: 300,
        actor: clientIp,
        supabase: deps.supabase,
      });
      if (secCounter.count >= settings.thresholds.securityFailureThreshold) {
        await reportMonitoringEvent({
          incidentKey: 'security:webhook_secret_failures',
          category: 'security',
          service: 'Telegram Webhook Auth',
          event: 'Repeated Invalid Telegram Webhook Secret Requests',
          severity: 'WARNING',
          status: `${secCounter.count} rejected webhook requests across ${secCounter.uniqueActorCount} IP(s) in 5m`,
          impact: 'Unauthorized requests attempted to invoke /api/telegram/webhook.',
          action: 'Verify TELEGRAM_WEBHOOK_SECRET and Telegram webhook registration.',
          supabase: deps.supabase,
        });
      }
      return res.status(401).json({ success: false, error: 'Unauthorized webhook request.' });
    }
  }

  let supabase: any;
  try {
    supabase = deps.supabase || getSupabase();
  } catch (err: any) {
    console.error('[Telegram Webhook] Server config error:', sanitizeErrorMessage(err));
    return res.status(500).json({ success: false, error: 'Server configuration error.' });
  }
  const notify = deps.sendMessage || sendTelegramMessage;

  // POST Handler: Webhook core messaging update logic
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const message = body.message;
    if (!message || typeof message !== 'object') {
      // Return 200 for other update types (e.g., callback_query) to prevent Telegram from retrying
      return res.status(200).json({ success: true, reason: 'No message payload' });
    }

    const chatId = message.chat?.id;
    const telegramUserId = message.from?.id;
    const telegramUsername =
      typeof message.from?.username === 'string' ? message.from.username.slice(0, 64) : null;
    const text = typeof message.text === 'string' ? message.text.slice(0, 512) : '';

    if (chatId === undefined || chatId === null || !/^-?\d{1,24}$/.test(String(chatId))) {
      return res.status(400).json({ success: false, error: 'Missing or invalid chat identifier' });
    }

    const chatIdStr = String(chatId);

    // Process deep linking parameter: /start <connection_token>
    if (text.startsWith('/start')) {
      const parts = text.split(/\s+/);
      const token = parts[1]?.trim();

      if (!token) {
        await notify(
          chatId,
          '❌ *Gaks AI Verification Required*\n\nPlease use the *Connect Telegram* button from your Gaks AI Settings dashboard to link this account.'
        );
        return res.status(200).json({ success: true, reason: 'Start command without token' });
      }

      if (!/^[a-zA-Z0-9_-]{12,128}$/.test(token)) {
        await notify(
          chatId,
          '❌ *Verification Failed*\n\nThe connection token is invalid or has expired. Please return to the Gaks AI Dashboard, regenerate your link, and try again.'
        );
        return res.status(200).json({ success: true, reason: 'Invalid token' });
      }

      // Isolated Admin Monitoring Destination Linking (/start admin_<token>)
      if (token.startsWith('admin_')) {
        const adminLink = await completeAdminTelegramLinkFromWebhook(
          {
            token,
            chatId: chatIdStr,
            telegramUsername,
            nowIso,
          },
          supabase
        );

        if (!adminLink.ok) {
          await notify(
            chatId,
            '❌ *Admin Link Verification Failed*\n\nThis one-time admin monitoring link is invalid or expired. Please generate a new link from the Gaks AI Admin Monitoring panel.'
          );
          return res.status(200).json({ success: false, reason: adminLink.reason || 'Invalid admin link token' });
        }

        await notify(
          chatId,
          '🛡️ *Gaks AI Admin Monitoring Connected*\n\nThis private Telegram chat is now linked as the dedicated Gaks AI platform alert destination. Infrastructure, API quota, Market Watcher, and security alerts will be delivered here.'
        );
        return res.status(200).json({
          success: true,
          adminLinked: true,
          maskedChatId: adminLink.maskedChatId || null,
        });
      }

      console.log(`[Telegram Webhook Vercel] Looking up token prefix: ${maskTokenPrefix(token)} for Chat ID: ${chatIdStr}`);

      // Query database for matching connection token
      const { data: connection, error: selectError } = await supabase
        .from('telegram_connections')
        .select('*')
        .eq('connection_token', token)
        .maybeSingle();

        if (selectError || !connection) {
          console.error(`[Telegram Webhook Vercel] Connection token invalid or lookup failed:`, selectError ? sanitizeErrorMessage(selectError) : 'NOT_FOUND');
          await notify(
            chatId,
            "❌ *Verification Failed*\n\nThe connection token is invalid or has expired. Please return to the Gaks AI Dashboard, regenerate your link, and try again."
          );
          return res.status(200).json({ success: true, reason: "Invalid token" });
        }

        console.log(`[Telegram Webhook Vercel] Matching record found for user: ${connection.user_id}. Checking connection status.`);

        // Idempotency: same Telegram account already connected
        if (connection.connected && String(connection.telegram_chat_id || '') === chatIdStr) {
          const alreadyConnectedMessage = `🎉 *Welcome to Gaks AI!*\n\nYour Telegram account has been connected successfully.\n\nFuture AI trading signals will be delivered here.\n\nYou can now activate the AI Market Watcher from your dashboard.`;
          await notify(chatId, alreadyConnectedMessage);
          return res.status(200).json({ success: true, reason: "Already connected" });
        }

        // Guard against silently overwriting an already-connected Telegram account
        if (connection.connected && connection.telegram_chat_id && String(connection.telegram_chat_id) !== chatIdStr) {
          await notify(
            chatId,
            "⚠️ *Account Already Connected*\n\nThis Gaks AI account is already linked to a different Telegram account. Please disconnect the existing Telegram account in Gaks AI first before connecting a new one."
          );
          return res.status(200).json({
            success: false,
            reason: "Already connected to another account"
          });
        }

        // Atomic conditional update: only link if the record is still disconnected
        const { data: updatedRows, error: updateError } = await supabase
          .from("telegram_connections")
          .update({
            telegram_chat_id: chatIdStr,
            telegram_user_id: telegramUserId !== undefined && telegramUserId !== null ? String(telegramUserId) : null,
            telegram_username: telegramUsername,
            connected: true,
            connected_at: nowIso,
            updated_at: nowIso
          })
          .eq("connection_token", token)
          .eq("connected", false)
          .select("user_id, telegram_chat_id, connected");

        if (updateError) {
          console.error("[Telegram Webhook Vercel] Database update error:", sanitizeErrorMessage(updateError));
          await notify(
            chatId,
            "❌ *Database Sync Error*\n\nWe encountered an error while saving your profile link. Please try again in a few moments."
          );
          return res.status(500).json({ success: false, error: "Database update failure" });
        }

        // Handle concurrent /start or disconnect race where zero rows matched connected=false
        if (!updatedRows || updatedRows.length === 0) {
          const { data: latest } = await supabase
            .from("telegram_connections")
            .select("user_id, telegram_chat_id, connected")
            .eq("connection_token", token)
            .maybeSingle();

          if (!latest) {
            await notify(
              chatId,
              "❌ *Verification Failed*\n\nThis connection link is no longer valid. Please generate a fresh link from your Gaks AI Dashboard."
            );
            return res.status(200).json({ success: false, reason: "Token invalidated" });
          }

          if (latest.connected && String(latest.telegram_chat_id || '') === chatIdStr) {
            await notify(
              chatId,
              `🎉 *Welcome to Gaks AI!*\n\nYour Telegram account has been connected successfully.\n\nFuture AI trading signals will be delivered here.\n\nYou can now activate the AI Market Watcher from your dashboard.`
            );
            return res.status(200).json({ success: true, reason: "Already connected" });
          }

          await notify(
            chatId,
            "⚠️ *Account Already Connected*\n\nThis Gaks AI account is already linked to a different Telegram account. Please disconnect the existing Telegram account in Gaks AI first before connecting a new one."
          );
          return res.status(200).json({
            success: false,
            reason: "Already connected to another account"
          });
        }

        // Best-effort sync of profile status and active watchers to the newly connected chat ID
        try {
          const { error: profileErr } = await supabase
            .from("profiles")
            .update({ telegram_connected: true })
            .eq("id", connection.user_id);
          if (profileErr && !isMissingColumnError(profileErr)) {
            console.warn("[Telegram Webhook Vercel] Profile sync warning:", sanitizeErrorMessage(profileErr));
          }
        } catch {
          // Non-fatal
        }

        try {
          const { error: watcherErr } = await supabase
            .from("watchers")
            .update({ telegram_chat_id: chatIdStr })
            .eq("user_id", connection.user_id);
          if (watcherErr && !isMissingColumnError(watcherErr)) {
            console.warn("[Telegram Webhook Vercel] Watcher chat sync warning:", sanitizeErrorMessage(watcherErr));
          }
        } catch {
          // Non-fatal
        }

        // Success reply to the user inside Telegram (exact format requested)
        const successMessage = `🎉 *Welcome to Gaks AI!*\n\nYour Telegram account has been connected successfully.\n\nFuture AI trading signals will be delivered here.\n\nYou can now activate the AI Market Watcher from your dashboard.`;
        await notify(chatId, successMessage);

        console.log(`[Telegram Webhook Vercel] Account linked successfully for User ID: ${connection.user_id}`);
      }

      return res.status(200).json({ success: true });
    } catch (error: any) {
      const safeErr = sanitizeErrorMessage(error);
      console.error("[Telegram Webhook Vercel] Unhandled exception:", safeErr);
      return res.status(500).json({ success: false, error: safeErr });
    }
}

/**
 * Vercel Serverless Function Handler for /api/telegram/webhook
 */
export default async function handler(req: VercelRequest, res: VercelResponse) {
  return handleTelegramWebhook(req, res);
}
