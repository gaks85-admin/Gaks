import { createClient } from '@supabase/supabase-js';
import { z } from 'zod';
import { GoogleGenAI, Type } from '@google/genai';
import { buildTelegramAlertMessage } from '../src/lib/telegram-formatter.js';
import { dispatchTradeAlert } from '../src/lib/telegramWrapper.js';
import { timeframeToMinutes } from '../src/lib/timeframe.js';
import { extractRiskPreferences, calculatePositionSize } from '../src/lib/risk-engine.js';
import { resolveUserGeminiKey } from '../src/lib/gemini-key-resolver.js';
import { defaultMarketDataService, getMarketDataStats, getRequiredCandleCountForTimeframe } from '../src/lib/market-data-service.js';
import { marketDataGateway, toCanonicalSymbol } from '../src/lib/market-data-gateway.js';
import { sendNotificationEmail } from '../src/lib/email-service.js';
import { verifyAdminAuth } from '../src/lib/auth-admin.js';
import { sanitizeErrorMessage } from '../src/lib/secret-sanitizer.js';
import { applyStrictCorsHeaders, adminApiRateLimiter, getClientIp } from '../src/lib/security-http.js';
import {
  authorizePropFirmRecoveryAsAdmin,
  enrichAdminUsers,
  enrichAdminWatchers,
  getPropFirmRecoveryStatusAsAdmin,
  stopMultipleWatchersAsAdmin,
  stopUserWatchersAsAdmin,
  stopWatcherAsAdmin,
  updateWatcherStatusAsAdmin
} from '../src/lib/admin-watcher-control.js';
import {
  createBacktestDataset,
  listBacktestDatasets,
  getBacktestDatasetDetails,
  deleteBacktestDataset
} from '../src/lib/backtest-service.js';
import {
  saveBacktestRun,
  getBacktestRun,
  listBacktestRuns,
  deleteBacktestRun
} from '../src/lib/backtest-persistence-service.js';
import fs from 'fs';
import path from 'path';
import { getSupabase } from '../lib/supabase-server.js';
import { executeBoundedGeminiCall, runGeminiRequest as runGeminiWrapperRequest } from '../src/lib/geminiWrapper.js';
import { defaultEconomicEventService } from '../src/lib/economic-event-service.js';
import { runBacktest } from '../src/lib/backtest-engine.js';
import scanHandler from '../src/lib/watcher-handlers/scan.js';
import { resolveAuthoritativeAccountConfig } from '../src/lib/account-config-resolver.js';
import { rowToMarkedZone, MarketZoneRow } from '../src/lib/market-zones-repository.js';
import {
  runHistoricalReconciliation,
  getStoredReconciliationReport
} from '../src/lib/historical-reconciliation-engine.js';
import {
  drainMonitoringOutbox,
  evaluateLightweightServiceHealth,
  generateAdminTelegramLinkToken,
  getAdminMonitoringSettings,
  getMonitoringDashboardSnapshot,
  performIncidentAdminAction,
  recordThresholdedSignal,
  reportMonitoringEvent,
  sendAdminTestNotification,
  updateAdminMonitoringSettings,
} from '../src/lib/admin-monitoring.js';

export async function sendTelegramMessage(chatId: string | number, text: string): Promise<boolean> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) return false;
  const url = `https://api.telegram.org/bot${token}/sendMessage`;
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text, parse_mode: "Markdown" })
    });
    return res.ok;
  } catch (e) {
    return false;
  }
}

export type GeminiErrorType = 'invalid_key' | 'quota_exceeded' | 'rate_limited' | 'temporary_failure' | 'unknown_error';

export function classifyGeminiError(error: any): GeminiErrorType {
    const message = error.message ? error.message.toLowerCase() : '';
    const status = error.status || 0;
    if (status === 404 || message.includes('not_found')) return 'temporary_failure';
    if (status === 401 || status === 403 || message.includes('invalid_api_key')) return 'invalid_key';
    if (status === 429 || message.includes('quota')) return 'quota_exceeded';
    if (status >= 500 || message.includes('timeout')) return 'temporary_failure';
    return 'unknown_error';
}

export async function runGeminiRequest(supabase: any, userId: string, prompt: string, model: string = 'gemini-3.5-flash-lite', config?: any) {
    return await runGeminiWrapperRequest(supabase, userId, prompt, model, config);
}

async function generateContentWithDiagnostics(ai: any, params: any) {
  const res = await executeBoundedGeminiCall(
    ai,
    {
      model: params.model || "gemini-3.5-flash-lite",
      contents: params.contents,
      config: params.config,
      timeoutMs: 12000,
      maxRetriesFor503: 1,
      backoffMsFor503: 500
    },
    { watcherId: 'admin-diagnostics' }
  );
  if (!res.success || !res.text) {
    throw new Error(res.cleanErrorMessage || 'Gemini execution failed');
  }
  return { text: res.text };
}

async function logHealthTest(service: string, status: string, responseTime: number, message: string, error: string | null) {
  try {
    const supabase = getSupabase();
    await supabase.from('system_health_logs').insert({ service, status, response_time_ms: responseTime, message, error: error || null });
  } catch (err) {}
}

async function health_handler(req: any, res: any) {
  const supabase = getSupabase();
  applyStrictCorsHeaders(req, res, "GET, POST, OPTIONS, PUT, PATCH, DELETE");
  res.setHeader("Content-Type", "application/json");
  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== 'GET' && req.method !== 'POST') return res.status(405).json({ success: false, error: 'Method Not Allowed' });

  try {
    if (req.method === 'POST') {
      const user = req.user;
      const model = "gemini-3.5-flash-lite";
      try {
        const responseText = await runGeminiRequest(supabase, user?.id || 'admin', "Reply only with OK", model);
        return res.status(200).json({ success: true, geminiDebug: { authenticated: true, model, geminiResponse: responseText } });
      } catch (err: any) {
        return res.status(200).json({ success: false, geminiDebug: { authenticated: true, model, geminiError: sanitizeErrorMessage(err) } });
      }
    }

    return res.status(200).json({ success: true, status: 'ONLINE' });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: sanitizeErrorMessage(err) });
  }
}

const SETTINGS_FILE = path.join(process.cwd(), "settings.json");

async function loadSettingsFromSupabaseOrFile() {
  let settings = {
    defaultStrategy: "Gaks AI Default Strategy",
    defaultGeminiModel: "gemini-3.5-flash-lite",
    scanInterval: 15,
    maintenanceMode: false,
    executionMode: "HYBRID"
  };

  try {
    const supabase = getSupabase();
    const { data, error } = await supabase.from('system_settings').select('*').eq('id', 'global_config').maybeSingle();
    if (data && data.settings) {
      settings = { ...settings, ...data.settings };
      return settings;
    }
  } catch (e) {
    // Fallback to file
  }

  try {
    if (fs.existsSync(SETTINGS_FILE)) {
      const data = fs.readFileSync(SETTINGS_FILE, "utf-8");
      settings = { ...settings, ...JSON.parse(data) };
    }
  } catch (e) {}

  return settings;
}

async function saveSettingsToSupabaseAndFile(settings: any) {
  // Save to file
  try {
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2), "utf-8");
  } catch (e) {}

  // Save to Supabase
  try {
    const supabase = getSupabase();
    await supabase.from('system_settings').upsert({
      id: 'global_config',
      settings: settings,
      updated_at: new Date().toISOString()
    });
  } catch (e) {
    console.warn("Failed to persist settings to Supabase table:", sanitizeErrorMessage(e));
  }
}

const AdminSettingsUpdateSchema = z.object({
  defaultStrategy: z.string().trim().min(1).max(200).optional(),
  defaultGeminiModel: z.string().trim().min(1).max(120).optional(),
  scanInterval: z.number().int().min(1).max(1440).optional(),
  maintenanceMode: z.boolean().optional(),
  executionMode: z.enum(["HYBRID", "SERVER", "CLIENT", "MANUAL", "AUTO"]).optional()
}).strict();

async function settings_handler(req: any, res: any) {
  applyStrictCorsHeaders(req, res, "GET, POST, OPTIONS, PUT, PATCH, DELETE");
  res.setHeader("Content-Type", "application/json");
  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== 'GET' && req.method !== 'POST' && req.method !== 'PUT' && req.method !== 'PATCH') {
    return res.status(405).json({ success: false, error: 'Method Not Allowed' });
  }

  try {
    let appSettings = await loadSettingsFromSupabaseOrFile();
    if (req.method === 'GET') {
      return res.status(200).json({ success: true, settings: appSettings });
    } else {
      const parsed = AdminSettingsUpdateSchema.safeParse(req.body?.settings);
      if (!parsed.success) {
        return res.status(400).json({ success: false, error: "Invalid settings payload" });
      }
      appSettings = { ...appSettings, ...parsed.data };
      await saveSettingsToSupabaseAndFile(appSettings);
      return res.status(200).json({ success: true, message: "Settings saved successfully.", settings: appSettings });
    }
  } catch (err: any) {
    return res.status(500).json({ success: false, error: sanitizeErrorMessage(err) });
  }
}

async function signals_handler(req: any, res: any, supabaseArg?: any) {
  const supabase = supabaseArg || getSupabase();
  applyStrictCorsHeaders(req, res, "GET, POST, OPTIONS, PUT, PATCH, DELETE");
  res.setHeader("Content-Type", "application/json");
  if (req.method === "OPTIONS") return res.status(200).end();
  try {
    const userIdFilter = typeof req.query?.userId === 'string' ? req.query.userId.trim() : '';
    const watcherIdFilter = typeof req.query?.watcherId === 'string' ? req.query.watcherId.trim() : '';
    const limit = Math.min(Math.max(Number(req.query?.limit) || 50, 1), 200);

    let query = supabase
      .from('watcher_evaluations')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(limit);

    if (userIdFilter) query = query.eq('user_id', userIdFilter);
    if (watcherIdFilter) query = query.eq('watcher_id', watcherIdFilter);

    const { data, error } = await query;
    if (error) throw error;

    const rows = data || [];
    const userIds = Array.from(new Set(rows.map((r: any) => r.user_id).filter(Boolean)));
    let profileMap = new Map<string, any>();
    if (userIds.length > 0) {
      const { data: profiles } = await supabase
        .from('profiles')
        .select('id, email, full_name')
        .in('id', userIds);
      profileMap = new Map((profiles || []).map((p: any) => [p.id, p]));
    }

    const enriched = rows.map((row: any) => {
      const prof = profileMap.get(row.user_id);
      const snapshotSignal = row?.decision_snapshot?.attribution?.direction || row?.decision_snapshot?.signal;
      const inferredSignal =
        snapshotSignal ||
        (row.trade_sent ? 'BUY' : null) ||
        row.recommendation ||
        'NO_TRADE';
      const confidence =
        typeof row.decision_score === 'number'
          ? Math.round(row.decision_score)
          : 0;
      return {
        ...row,
        email: prof?.email || row.user_id || 'Unknown User',
        username: prof?.full_name || prof?.email || 'Unknown',
        signal_type: inferredSignal,
        confidence,
        delivery_status: row.trade_sent ? 'delivered' : 'local',
        timestamp: row.created_at
      };
    });

    return res.status(200).json({ success: true, signals: enriched });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: sanitizeErrorMessage(err) });
  }
}

async function stats_handler(req: any, res: any, supabaseArg?: any) {
  const supabase = supabaseArg || getSupabase();
  applyStrictCorsHeaders(req, res, "GET, POST, OPTIONS, PUT, PATCH, DELETE");
  res.setHeader("Content-Type", "application/json");
  if (req.method === "OPTIONS") return res.status(200).end();
  
  try {
    // Parallelize stat fetching for performance
    const [
      activeWatchersRes,
      totalPairsRes,
      totalSignalsRes,
      totalUsersRes,
      telegramConnectedRes,
      lastScanRes
    ] = await Promise.all([
      // 1. Total Active Watchers
      supabase.from('watchers').select('*', { count: 'exact', head: true }).eq('status', 'active'),
      
      // 2. Unique Pairs Monitored
      supabase.from('watchers').select('selected_pair'),
      
      // 3. Total Signals Sent (where trade_sent is true)
      supabase.from('watcher_evaluations').select('*', { count: 'exact', head: true }).eq('trade_sent', true),
      
      // 4. Total Registered Users
      supabase.from('profiles').select('*', { count: 'exact', head: true }),
      
      // 5. Telegram Connected Users
      supabase.from('profiles').select('*', { count: 'exact', head: true }).eq('telegram_connected', true),
      
      // 6. Last Global Scan (Max of last_scan_at from watchers)
      supabase.from('watchers').select('last_scan_at').order('last_scan_at', { ascending: false }).limit(1)
    ]);

    // Process unique pairs
    const pairs = totalPairsRes.data ? [...new Set(totalPairsRes.data.map(w => w.selected_pair))] : [];
    
    const stats = {
      activeWatchers: activeWatchersRes.count || 0,
      totalPairsMonitored: pairs.length,
      totalSignalsSent: totalSignalsRes.count || 0,
      totalUsers: totalUsersRes.count || 0,
      telegramConnected: telegramConnectedRes.count || 0,
      lastCronRun: lastScanRes.data && lastScanRes.data[0] ? lastScanRes.data[0].last_scan_at : null,
      systemStatus: 'ONLINE'
    };

    return res.status(200).json({ success: true, stats });
  } catch (err: any) {
    const safeErr = sanitizeErrorMessage(err);
    console.error("[Admin Stats Error]:", safeErr);
    return res.status(500).json({ success: false, error: safeErr });
  }
}

async function performance_handler(req: any, res: any) {
  const supabase = getSupabase();
  applyStrictCorsHeaders(req, res, "GET, POST, OPTIONS, PUT, PATCH, DELETE");
  res.setHeader("Content-Type", "application/json");
  if (req.method === "OPTIONS") return res.status(200).end();

  try {
    const thirtyDaysAgo = new Date();
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
    const startDate = thirtyDaysAgo.toISOString();

    const { data, error } = await supabase
      .from('trade_learning')
      .select('created_at, outcome')
      .gte('created_at', startDate)
      .order('created_at', { ascending: true });

    if (error) throw error;

    // Aggregate data by date
    const performanceMap = new Map<string, { date: string; wins: number; losses: number; breakeven: number }>();
    
    // Initialize last 30 days with zeros
    for (let i = 0; i < 30; i++) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      const dateStr = d.toISOString().split('T')[0];
      performanceMap.set(dateStr, { date: dateStr, wins: 0, losses: 0, breakeven: 0 });
    }

    data?.forEach(trade => {
      const dateStr = new Date(trade.created_at).toISOString().split('T')[0];
      const entry = performanceMap.get(dateStr);
      if (entry) {
        if (trade.outcome === 'WIN') entry.wins++;
        else if (trade.outcome === 'LOSS') entry.losses++;
        else if (trade.outcome === 'BREAKEVEN') entry.breakeven++;
      } else {
        // Handle cases older than our initialization loop if any (shouldn't happen with gte)
        performanceMap.set(dateStr, { 
          date: dateStr, 
          wins: trade.outcome === 'WIN' ? 1 : 0, 
          losses: trade.outcome === 'LOSS' ? 1 : 0, 
          breakeven: trade.outcome === 'BREAKEVEN' ? 1 : 0 
        });
      }
    });

    const chartData = Array.from(performanceMap.values()).sort((a, b) => a.date.localeCompare(b.date));

    return res.status(200).json({ success: true, chartData });
  } catch (err: any) {
    const safeErr = sanitizeErrorMessage(err);
    console.error("[Admin Performance Error]:", safeErr);
    return res.status(500).json({ success: false, error: safeErr });
  }
}

async function users_action_handler(req: any, res: any, supabase: any) {
  applyStrictCorsHeaders(req, res, "GET, POST, OPTIONS, PUT, PATCH, DELETE");
  res.setHeader("Content-Type", "application/json");
  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") return res.status(405).json({ success: false, error: "Method Not Allowed" });

  // Defense-in-depth: re-verify server-side admin auth
  const adminCheck = await verifyAdminAuth(req, supabase);
  if (!adminCheck.isAdmin || !adminCheck.userId) {
    return res.status(adminCheck.statusCode || 403).json({ success: false, error: adminCheck.error || "Forbidden" });
  }

  try {
    const { userId, watcherId, action, reason } = req.body || {};
    const normalizedAction = typeof action === 'string' ? action.trim().toLowerCase() : '';

    if (!normalizedAction) {
      return res.status(400).json({ success: false, error: "Action is required." });
    }

    if (normalizedAction === 'stop' || normalizedAction === 'pause') {
      if (normalizedAction === 'pause' && watcherId) {
        const paused = await updateWatcherStatusAsAdmin({
          supabase,
          watcherId,
          targetStatus: 'paused',
          adminUserId: adminCheck.userId,
          adminEmail: adminCheck.email,
        });
        return res.status(paused.statusCode).json(
          paused.ok ? { success: true, message: paused.message, watcher: paused.watcher } : { success: false, error: paused.error }
        );
      }

      const stopRes = await stopUserWatchersAsAdmin({
        supabase,
        targetUserId: userId,
        watcherId,
        adminUserId: adminCheck.userId,
        adminEmail: adminCheck.email,
        reason: reason || `Stopped via admin Users action (${normalizedAction})`,
      });

      if (!stopRes.ok) {
        return res.status(stopRes.statusCode).json({
          success: false,
          error: stopRes.error || 'Failed to stop user watcher.',
          failures: stopRes.failures,
        });
      }

      return res.status(200).json({
        success: true,
        message: stopRes.message,
        receipt: stopRes.receipts[0] || null,
        receipts: stopRes.receipts,
        failures: stopRes.failures,
      });
    }

    if (normalizedAction === 'resume' || normalizedAction === 'restart') {
      let targetWatcherId = typeof watcherId === 'string' ? watcherId.trim() : '';
      if (!targetWatcherId && userId) {
        const { data: userWatchers } = await supabase
          .from('watchers')
          .select('id')
          .eq('user_id', userId)
          .order('updated_at', { ascending: false })
          .limit(1);
        targetWatcherId = userWatchers?.[0]?.id || '';
      }
      if (!targetWatcherId) {
        return res.status(404).json({ success: false, error: 'No watcher found for this user.' });
      }
      const resumed = await updateWatcherStatusAsAdmin({
        supabase,
        watcherId: targetWatcherId,
        targetStatus: 'active',
        adminUserId: adminCheck.userId,
        adminEmail: adminCheck.email,
      });
      return res.status(resumed.statusCode).json(
        resumed.ok ? { success: true, message: resumed.message, watcher: resumed.watcher } : { success: false, error: resumed.error }
      );
    }

    if (normalizedAction === 'delete') {
      if (!userId && !watcherId) {
        return res.status(400).json({ success: false, error: 'userId or watcherId is required.' });
      }
      let q = supabase.from('watchers').delete();
      q = watcherId ? q.eq('id', watcherId) : q.eq('user_id', userId);
      const { error: delErr } = await q;
      if (delErr) {
        return res.status(500).json({ success: false, error: sanitizeErrorMessage(delErr) });
      }
      try {
        await supabase.from('system_health_logs').insert({
          service: 'admin-watcher-control',
          status: 'WATCHER_DELETED_BY_ADMIN',
          response_time_ms: 0,
          message: JSON.stringify({
            adminUserId: adminCheck.userId,
            adminEmail: adminCheck.email,
            targetUserId: userId || null,
            watcherId: watcherId || null,
            deletedAt: new Date().toISOString(),
          }),
          error: null,
        });
      } catch {
        // non-fatal audit log
      }
      return res.status(200).json({ success: true, message: 'Watcher deleted by administrator.' });
    }

    if (normalizedAction === 'authorize_recovery') {
      const { confirmAcknowledged, note } = req.body || {};
      const recRes = await authorizePropFirmRecoveryAsAdmin({
        supabase,
        targetUserId: typeof userId === 'string' ? userId : '',
        adminUserId: adminCheck.userId,
        adminEmail: adminCheck.email,
        confirmAcknowledged: confirmAcknowledged === true,
        note: typeof note === 'string' ? note : undefined,
      });

      if (!recRes.ok) {
        return res.status(recRes.statusCode).json({
          success: false,
          code: recRes.code,
          error: recRes.error || 'Failed to authorize Prop Firm account recovery.',
          snapshot: recRes.snapshot || null,
        });
      }

      return res.status(200).json({
        success: true,
        code: recRes.code,
        message: recRes.message,
        snapshot: recRes.snapshot,
        receipt: recRes.receipt,
      });
    }

    return res.status(400).json({ success: false, error: `Unsupported action: ${normalizedAction}` });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: sanitizeErrorMessage(err) });
  }
}

async function prop_firm_recovery_handler(req: any, res: any, supabase: any) {
  applyStrictCorsHeaders(req, res, "GET, POST, OPTIONS, PUT, PATCH, DELETE");
  res.setHeader("Content-Type", "application/json");
  if (req.method === "OPTIONS") return res.status(200).end();

  // Defense-in-depth: re-verify server-side admin auth
  const adminCheck = await verifyAdminAuth(req, supabase);
  if (!adminCheck.isAdmin || !adminCheck.userId) {
    return res.status(adminCheck.statusCode || 403).json({
      success: false,
      error: adminCheck.error || "Forbidden",
    });
  }

  try {
    if (req.method === "GET") {
      const targetUserId = typeof req.query?.userId === 'string' ? req.query.userId.trim() : '';
      const statusRes = await getPropFirmRecoveryStatusAsAdmin({
        supabase,
        targetUserId,
      });

      if (!statusRes.ok) {
        return res.status(statusRes.statusCode).json({
          success: false,
          isPropFirm: statusRes.isPropFirm,
          error: statusRes.error || 'Failed to load Prop Firm recovery status.',
        });
      }

      return res.status(200).json({
        success: true,
        isPropFirm: statusRes.isPropFirm,
        snapshot: statusRes.snapshot,
      });
    }

    if (req.method === "POST") {
      const { userId, confirmAcknowledged, note } = req.body || {};
      const recRes = await authorizePropFirmRecoveryAsAdmin({
        supabase,
        targetUserId: typeof userId === 'string' ? userId : '',
        adminUserId: adminCheck.userId,
        adminEmail: adminCheck.email,
        confirmAcknowledged: confirmAcknowledged === true,
        note: typeof note === 'string' ? note : undefined,
      });

      if (!recRes.ok) {
        return res.status(recRes.statusCode).json({
          success: false,
          code: recRes.code,
          error: recRes.error || 'Failed to authorize Prop Firm account recovery.',
          snapshot: recRes.snapshot || null,
        });
      }

      return res.status(200).json({
        success: true,
        code: recRes.code,
        message: recRes.message,
        snapshot: recRes.snapshot,
        receipt: recRes.receipt,
      });
    }

    return res.status(405).json({ success: false, error: "Method Not Allowed" });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: sanitizeErrorMessage(err) });
  }
}

async function users_handler(req: any, res: any, supabase: any) {
  applyStrictCorsHeaders(req, res, "GET, POST, OPTIONS, PUT, PATCH, DELETE");
  res.setHeader("Content-Type", "application/json");
  if (req.method === "OPTIONS") return res.status(200).end();
  try {
    const users = await enrichAdminUsers(supabase);
    return res.status(200).json({ success: true, users });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: sanitizeErrorMessage(err) });
  }
}

async function users_search_handler(req: any, res: any) {
  return res.status(200).json({ success: true, users: [] });
}

async function notifications_history_handler(req: any, res: any) {
  const supabase = getSupabase();
  applyStrictCorsHeaders(req, res, "GET, POST, OPTIONS, PUT, PATCH, DELETE");
  res.setHeader("Content-Type", "application/json");
  if (req.method === "OPTIONS") return res.status(200).end();
  try {
    const { data } = await supabase.from('notification_history').select('*').order('created_at', { ascending: false }).limit(50);
    return res.status(200).json({ success: true, history: data || [] });
  } catch (err: any) {
    return res.status(200).json({ success: true, history: [] });
  }
}

async function notifications_send_handler(req: any, res: any) {
  const supabase = getSupabase();
  applyStrictCorsHeaders(req, res, "GET, POST, OPTIONS, PUT, PATCH, DELETE");
  res.setHeader("Content-Type", "application/json");
  if (req.method === "OPTIONS") return res.status(200).end();
  try {
    const { userId, channel, message, broadcastToAll, tradePayload } = req.body || {};

    if (!tradePayload && (typeof message !== 'string' || !message.trim() || message.length > 4000)) {
      return res.status(400).json({ success: false, error: 'Notification message must be a non-empty string up to 4000 characters.' });
    }

    let targetChatIds: string[] = [];

    if (broadcastToAll === true) {
      const { data: conns } = await supabase.from('telegram_connections').select('telegram_chat_id').eq('connected', true);
      targetChatIds = (conns || []).map((c: any) => c.telegram_chat_id).filter(Boolean);
    } else if (typeof userId === 'string' && userId.trim()) {
      const { data: conn } = await supabase.from('telegram_connections').select('telegram_chat_id').eq('user_id', userId.trim()).eq('connected', true).maybeSingle();
      if (conn?.telegram_chat_id) {
        targetChatIds.push(conn.telegram_chat_id);
      }
    }

    if (targetChatIds.length === 0) {
      return res.status(400).json({ success: false, error: 'No connected Telegram chat ID found for recipient.' });
    }

    let textToSend = typeof message === 'string' ? message.trim() : '';
    if (tradePayload && typeof tradePayload === 'object') {
      textToSend = buildTelegramAlertMessage(tradePayload);
    }

    let sentCount = 0;
    for (const chatId of targetChatIds) {
      const ok = await sendTelegramMessage(chatId, textToSend);
      if (ok) sentCount++;
    }

    try {
      await supabase.from('notification_history').insert({
        recipient: broadcastToAll ? 'ALL_USERS' : userId,
        channel: channel || 'telegram',
        status: sentCount > 0 ? 'SENT' : 'FAILED',
        message: textToSend,
        sent_at: new Date().toISOString()
      });
    } catch (e) {}

    return res.status(200).json({ success: true, message: `Successfully broadcasted to ${sentCount} recipient(s).` });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: sanitizeErrorMessage(err) });
  }
}

async function watchers_action_handler(req: any, res: any, supabase: any) {
  applyStrictCorsHeaders(req, res, "GET, POST, OPTIONS, PUT, PATCH, DELETE");
  res.setHeader("Content-Type", "application/json");
  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") return res.status(405).json({ success: false, error: "Method Not Allowed" });

  // Defense-in-depth: re-verify server-side admin privileges
  const adminCheck = await verifyAdminAuth(req, supabase);
  if (!adminCheck.isAdmin || !adminCheck.userId) {
    return res.status(adminCheck.statusCode || 403).json({
      success: false,
      error: adminCheck.error || "Forbidden"
    });
  }

  try {
    const { watcherId, watcherIds, action, email, symbol, timeframe, reason } = req.body || {};
    const normalizedAction = typeof action === 'string' ? action.trim().toLowerCase() : '';

    if (normalizedAction === 'stop') {
      if (Array.isArray(watcherIds) && watcherIds.length > 0) {
        const batchRes = await stopMultipleWatchersAsAdmin({
          supabase,
          watcherIds,
          adminUserId: adminCheck.userId,
          adminEmail: adminCheck.email,
          reason
        });

        if (!batchRes.ok) {
          return res.status(batchRes.statusCode).json({
            success: false,
            error: batchRes.error || 'Failed to stop selected watchers.',
            failures: batchRes.failures
          });
        }

        return res.status(200).json({
          success: true,
          message: batchRes.message,
          receipt: batchRes.receipts[0] || null,
          receipts: batchRes.receipts,
          failures: batchRes.failures
        });
      }

      const stopRes = await stopWatcherAsAdmin({
        supabase,
        watcherId,
        adminUserId: adminCheck.userId,
        adminEmail: adminCheck.email,
        reason
      });

      if (!stopRes.ok) {
        return res.status(stopRes.statusCode).json({
          success: false,
          error: stopRes.error || 'Failed to stop watcher.'
        });
      }

      return res.status(200).json({
        success: true,
        message: stopRes.message,
        receipt: stopRes.receipt,
        receipts: stopRes.receipt ? [stopRes.receipt] : []
      });
    }

    if (normalizedAction === 'stop_multiple') {
      const ids = Array.isArray(watcherIds) ? watcherIds : (watcherId ? [watcherId] : []);
      const batchRes = await stopMultipleWatchersAsAdmin({
        supabase,
        watcherIds: ids,
        adminUserId: adminCheck.userId,
        adminEmail: adminCheck.email,
        reason
      });

      if (!batchRes.ok) {
        return res.status(batchRes.statusCode).json({
          success: false,
          error: batchRes.error || 'Failed to stop selected watchers.',
          failures: batchRes.failures
        });
      }

      return res.status(200).json({
        success: true,
        message: batchRes.message,
        receipt: batchRes.receipts[0] || null,
        receipts: batchRes.receipts,
        failures: batchRes.failures
      });
    }

    if (normalizedAction === 'restart' || normalizedAction === 'resume') {
      const resUpdate = await updateWatcherStatusAsAdmin({
        supabase,
        watcherId,
        targetStatus: 'active',
        adminUserId: adminCheck.userId,
        adminEmail: adminCheck.email
      });
      return res.status(resUpdate.statusCode).json(
        resUpdate.ok
          ? { success: true, message: resUpdate.message, watcher: resUpdate.watcher }
          : { success: false, error: resUpdate.error }
      );
    }

    if (normalizedAction === 'pause') {
      const resUpdate = await updateWatcherStatusAsAdmin({
        supabase,
        watcherId,
        targetStatus: 'paused',
        adminUserId: adminCheck.userId,
        adminEmail: adminCheck.email
      });
      return res.status(resUpdate.statusCode).json(
        resUpdate.ok
          ? { success: true, message: resUpdate.message, watcher: resUpdate.watcher }
          : { success: false, error: resUpdate.error }
      );
    }

    if (normalizedAction === 'force_scan') {
      if (!watcherId) {
        return res.status(400).json({ success: false, error: 'Watcher ID is required for force scan.' });
      }

      const { data: targetWatcher, error: targetErr } = await supabase
        .from('watchers')
        .select('*')
        .eq('id', watcherId)
        .maybeSingle();

      if (targetErr) {
        return res.status(500).json({ success: false, error: sanitizeErrorMessage(targetErr) });
      }
      if (!targetWatcher) {
        return res.status(404).json({ success: false, error: 'Watcher not found.' });
      }

      let capturedStatus = 200;
      let capturedBody: any = null;
      const scanReq = {
        method: 'POST',
        headers: req.headers,
        body: { watcherId }
      };
      const scanRes = {
        setHeader: () => undefined,
        end: () => undefined,
        status(code: number) {
          capturedStatus = code;
          return this;
        },
        json(payload: any) {
          capturedBody = payload;
          return payload;
        }
      };

      await scanHandler(scanReq, scanRes, supabase);

      if (capturedStatus >= 400 || !capturedBody?.success) {
        return res.status(capturedStatus || 500).json(
          capturedBody || { success: false, error: 'Force scan failed.' }
        );
      }

      const analysis = capturedBody.analysis || null;
      const scanData = capturedBody.data || null;
      const signalsList: any[] = [];
      if (analysis && (analysis.signal === 'BUY' || analysis.signal === 'SELL')) {
        signalsList.push({
          pair: targetWatcher.selected_pair,
          direction: analysis.signal,
          entryPrice: analysis.entryPrice,
          stopLoss: analysis.stopLoss,
          takeProfit: analysis.takeProfit,
          riskRewardRatio: analysis.riskRewardStr || analysis.riskReward || 'N/A',
          confidenceScore: analysis.confidence ?? 0,
          aiReasoning: Array.isArray(analysis.reasoning) ? analysis.reasoning.join(' ') : (analysis.reasoning || '')
        });
      }

      return res.status(200).json({
        success: true,
        watcher_id: watcherId,
        user_id: capturedBody.user_id || scanData?.user_id || targetWatcher.user_id,
        account_type: capturedBody.account_type || scanData?.account_type || null,
        message: `Force scan completed for ${targetWatcher.selected_pair} (owner ${targetWatcher.user_id}).`,
        analysis,
        data: scanData,
        signals: signalsList
      });
    }

    if (normalizedAction === 'delete') {
      if (!watcherId) {
        return res.status(400).json({ success: false, error: 'Watcher ID is required for deletion.' });
      }
      const { error: delErr } = await supabase.from('watchers').delete().eq('id', watcherId);
      if (delErr) {
        return res.status(500).json({ success: false, error: sanitizeErrorMessage(delErr) });
      }
      try {
        await supabase.from('system_health_logs').insert({
          service: 'admin-watcher-control',
          status: 'WATCHER_DELETED_BY_ADMIN',
          response_time_ms: 0,
          message: JSON.stringify({
            adminUserId: adminCheck.userId,
            adminEmail: adminCheck.email,
            watcherId,
            deletedAt: new Date().toISOString(),
          }),
          error: null,
        });
      } catch {
        // non-fatal audit log
      }
      return res.status(200).json({ success: true, message: 'Watcher deleted by administrator.' });
    }

    if (normalizedAction === 'add_pair') {
      if (!email || !symbol) {
        return res.status(400).json({ success: false, error: 'Email and trading pair symbol are required.' });
      }
      const { data: profile } = await supabase.from('profiles').select('id').eq('email', String(email).trim()).maybeSingle();
      if (!profile?.id) {
        return res.status(404).json({ success: false, error: `No user profile found for ${email}.` });
      }
      const nowIso = new Date().toISOString();
      const { data: created, error: insertErr } = await supabase
        .from('watchers')
        .insert({
          user_id: profile.id,
          selected_pair: symbol,
          selected_timeframe: timeframe || 'H1',
          status: 'active',
          updated_at: nowIso
        })
        .select()
        .maybeSingle();

      if (insertErr) {
        return res.status(500).json({ success: false, error: sanitizeErrorMessage(insertErr) });
      }
      return res.status(200).json({ success: true, message: `Watcher added for ${email} (${symbol}).`, watcher: created });
    }

    return res.status(400).json({ success: false, error: `Unsupported watcher action: ${normalizedAction || 'none'}` });
  } catch (err: any) {
    const safeErr = sanitizeErrorMessage(err);
    console.error('[Admin Watchers Action Error]:', safeErr);
    return res.status(500).json({ success: false, error: safeErr });
  }
}

async function zone_history_handler(req: any, res: any, supabaseArg?: any) {
  const supabase = supabaseArg || getSupabase();
  applyStrictCorsHeaders(req, res, "GET, POST, OPTIONS, PUT, PATCH, DELETE");
  res.setHeader("Content-Type", "application/json");
  if (req.method === "OPTIONS") return res.status(200).end();

  try {
    const { data: watchers, error: watcherError } = await supabase
      .from('watchers')
      .select('*')
      .order('updated_at', { ascending: false });

    if (watcherError) throw watcherError;

    // Fetch user profiles for email attribution
    const { data: profiles } = await supabase.from('profiles').select('id, email');
    const emailMap = new Map((profiles || []).map(p => [p.id, p.email]));

    // Fetch recent evaluations for why signal was triggered
    const { data: evaluations } = await supabase
      .from('watcher_evaluations')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(50);

    const evalMap = new Map<string, any>();
    for (const ev of evaluations || []) {
      if (ev.watcher_id && !evalMap.has(ev.watcher_id)) {
        evalMap.set(ev.watcher_id, ev);
      }
    }

    // Fetch persisted independent zones from public.market_zones (falls back to watchers.zone_data if table not yet migrated)
    const persistedZonesByWatcher = new Map<string, any[]>();
    try {
      const { data: persistedRows, error: pzErr } = await supabase
        .from('market_zones')
        .select('*')
        .order('is_terminal', { ascending: true })
        .order('updated_at', { ascending: false })
        .limit(1000);
      if (pzErr) {
        const msg = String(pzErr.message || '').toLowerCase();
        if (!(pzErr.code === '42P01' || pzErr.code === 'PGRST205' || msg.includes('market_zones'))) {
          console.error('[Admin Zone History market_zones Error]:', pzErr.message);
        }
      } else if (Array.isArray(persistedRows)) {
        for (const row of persistedRows as MarketZoneRow[]) {
          if (!row.watcher_id) continue;
          const mapped = rowToMarkedZone(row);
          const list = persistedZonesByWatcher.get(row.watcher_id) || [];
          list.push(mapped);
          persistedZonesByWatcher.set(row.watcher_id, list);
        }
      }
    } catch (pzEx: any) {
      console.error('[Admin Zone History market_zones Exception]:', pzEx?.message || pzEx);
    }

    // Filter watchers that have zone data, persisted market_zones, or trade signals
    const zoneWatchers = (watchers || []).filter(
      (w) =>
        w.zone_type ||
        w.zone_status !== 'NO_ZONE' ||
        w.entry_price ||
        w.trade_status === 'ACTIVE' ||
        (persistedZonesByWatcher.get(w.id)?.length || 0) > 0
    );

    // Sort by recent signal / tap / mark activity
    zoneWatchers.sort((a, b) => {
      const isSigA = a.zone_status === 'CONFIRMED' || !!a.entry_price ? 1 : 0;
      const isSigB = b.zone_status === 'CONFIRMED' || !!b.entry_price ? 1 : 0;
      if (isSigA !== isSigB) return isSigB - isSigA;

      const timeA = new Date(a.zone_tapped_at || a.zone_marked_at || a.updated_at || 0).getTime();
      const timeB = new Date(b.zone_tapped_at || b.zone_marked_at || b.updated_at || 0).getTime();
      return timeB - timeA;
    });

    const zones = zoneWatchers.map(w => {
      const ev = evalMap.get(w.id);
      const persistedList = persistedZonesByWatcher.get(w.id) || [];
      return {
        id: w.id,
        watcherId: w.id,
        pair: w.selected_pair,
        timeframe: w.selected_timeframe || 'M5',
        userEmail: emailMap.get(w.user_id) || 'Unknown User',
        zoneType: w.zone_type,
        zoneStatus: w.zone_status,
        priceLevels: {
          high: w.zone_high,
          low: w.zone_low,
          invalidation: w.zone_invalidation_level,
          spreadOrWidth: w.zone_high && w.zone_low ? Number((w.zone_high - w.zone_low).toFixed(5)) : null
        },
        signal: {
          isTriggered: w.zone_status === 'CONFIRMED' || !!w.entry_price,
          direction: w.direction || (w.zone_type?.includes('BEARISH') ? 'SELL' : w.zone_type?.includes('BULLISH') ? 'BUY' : null),
          entryPrice: w.entry_price,
          stopLoss: w.stop_loss,
          takeProfit: w.take_profit,
          tradeStatus: w.trade_status
        },
        timing: {
          markedAt: w.zone_marked_at,
          tappedAt: w.zone_tapped_at,
          updatedAt: w.updated_at,
          createdCandleTime: w.zone_data?.createdCandleTime,
          displacementCandleTime: w.zone_data?.displacementCandleTime
        },
        reasons: {
          reasoning: w.zone_data?.reasoning || 'Unmitigated institutional price zone identified by SMC engine.',
          htfTrend: w.zone_data?.htfTrend || 'BEARISH',
          htfTimeframe: w.zone_data?.htfTimeframe || 'H4',
          htfReason: w.zone_data?.htfReason,
          strength: w.zone_data?.strength || null,
          evaluationScore: ev?.decision_score ?? null,
          matchedRules: ev?.matched_rules || [],
          failedRules: ev?.failed_rules || [],
          tradeReason: ev?.trade_reason || null,
          gateDetails: ev?.decision_snapshot?.decisionChain || []
        },
        markedZones: Array.isArray(w.zone_data?.markedZones) ? w.zone_data.markedZones : [],
        persistedZones: persistedList.length > 0 ? persistedList : (Array.isArray(w.zone_data?.markedZones) ? w.zone_data.markedZones : []),
        srLevels: Array.isArray(w.zone_data?.srLevels) ? w.zone_data.srLevels : [],
        rawZoneData: w.zone_data
      };
    });

    return res.status(200).json({ success: true, count: zones.length, zones });
  } catch (err: any) {
    const safeErr = sanitizeErrorMessage(err);
    console.error("[Admin Zone History Error]:", safeErr);
    return res.status(500).json({ success: false, error: safeErr });
  }
}

async function watchers_handler(req: any, res: any, supabase: any) {
  applyStrictCorsHeaders(req, res, "GET, POST, OPTIONS, PUT, PATCH, DELETE");
  res.setHeader("Content-Type", "application/json");
  if (req.method === "OPTIONS") return res.status(200).end();
  try {
    const watchers = await enrichAdminWatchers(supabase);
    return res.status(200).json({ success: true, watchers });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: sanitizeErrorMessage(err) });
  }
}

async function inspector_candles_handler(req: any, res: any) {
  applyStrictCorsHeaders(req, res, "GET, POST, OPTIONS, PUT, PATCH, DELETE");
  res.setHeader("Content-Type", "application/json");
  if (req.method === "OPTIONS") return res.status(200).end();

  try {
    const rawPair = String(req.query?.pair || req.query?.symbol || '').trim();
    const timeframe = String(req.query?.timeframe || req.query?.tf || 'H1').trim().toUpperCase();
    const limit = Math.min(180, Math.max(40, Number(req.query?.limit || 110)));

    if (!rawPair) {
      return res.status(200).json({ success: true, candles: [] });
    }

    const canonicalPair = toCanonicalSymbol(rawPair);
    const mdRes = await defaultMarketDataService.getMarketData({
      symbol: canonicalPair,
      timeframe,
      requiredCount: limit,
      purpose: 'admin_inspector_candles'
    });
    return res.status(200).json({
      success: mdRes.isValid,
      pair: canonicalPair,
      timeframe,
      source: mdRes.fromCache ? 'cache' : 'twelvedata',
      candles: Array.isArray(mdRes.candles) ? mdRes.candles.slice(-limit) : [],
      ...(mdRes.reason ? { reason: mdRes.reason } : {})
    });
  } catch (err: any) {
    console.warn('[Admin Inspector Candles Warning]:', sanitizeErrorMessage(err));
    return res.status(200).json({ success: false, candles: [], error: sanitizeErrorMessage(err) });
  }
}

async function inspector_watcher_details_handler(req: any, res: any, supabaseArg?: any) {
  const supabase = supabaseArg || getSupabase();
  applyStrictCorsHeaders(req, res, "GET, POST, OPTIONS, PUT, PATCH, DELETE");
  res.setHeader("Content-Type", "application/json");
  if (req.method === "OPTIONS") return res.status(200).end();

  try {
    const watcherId = String(req.query?.watcherId || req.body?.watcherId || '').trim();
    if (!watcherId) {
      return res.status(400).json({ success: false, error: 'watcherId is required.' });
    }

    const { data: watcher, error: wErr } = await supabase
      .from('watchers')
      .select('*')
      .eq('id', watcherId)
      .maybeSingle();

    if (wErr) throw wErr;
    if (!watcher) {
      return res.status(404).json({ success: false, error: 'Watcher not found.' });
    }

    const ownerId = watcher.user_id;
    const [profileRes, prefsRes, propFirmRes, execLogsRes, evalLogsRes] = await Promise.all([
      supabase.from('profiles').select('id, email, full_name, role').eq('id', ownerId).maybeSingle(),
      supabase.from('trading_preferences').select('*').eq('user_id', ownerId).maybeSingle(),
      supabase.from('prop_firm_settings').select('*').eq('user_id', ownerId).maybeSingle(),
      supabase
        .from('execution_logs')
        .select('*')
        .eq('watcher_id', watcherId)
        .eq('user_id', ownerId)
        .order('run_time', { ascending: false })
        .limit(25),
      supabase
        .from('watcher_evaluations')
        .select('*')
        .eq('watcher_id', watcherId)
        .eq('user_id', ownerId)
        .order('created_at', { ascending: false })
        .limit(25)
    ]);

    const accountConfig = await resolveAuthoritativeAccountConfig({
      userId: ownerId,
      prefsRecord: prefsRes.error ? undefined : (prefsRes.data ?? null),
      prefsFetchError: prefsRes.error ? prefsRes.error.message : null,
      propFirmSettings: propFirmRes.error ? undefined : (propFirmRes.data ?? null),
      propFirmFetchError: propFirmRes.error ? propFirmRes.error.message : null,
      supabase
    });

    return res.status(200).json({
      success: true,
      watcher,
      owner: {
        id: ownerId,
        email: profileRes.data?.email || null,
        username: profileRes.data?.full_name || null
      },
      account_config: accountConfig,
      execution_logs: execLogsRes.data || [],
      evaluations: evalLogsRes.data || []
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: sanitizeErrorMessage(err) });
  }
}

async function explainability_handler(req: any, res: any, supabaseArg?: any) {
  const supabase = supabaseArg || getSupabase();
  applyStrictCorsHeaders(req, res, "GET, POST, OPTIONS, PUT, PATCH, DELETE");
  res.setHeader("Content-Type", "application/json");
  if (req.method === "OPTIONS") return res.status(200).end();

  try {
    const userIdFilter = typeof req.query?.userId === 'string' ? req.query.userId.trim() : '';
    const watcherIdFilter = typeof req.query?.watcherId === 'string' ? req.query.watcherId.trim() : '';
    const limit = Math.min(Math.max(Number(req.query?.limit) || 100, 1), 250);

    let query = supabase
      .from('watcher_evaluations')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(limit);

    if (userIdFilter) query = query.eq('user_id', userIdFilter);
    if (watcherIdFilter) query = query.eq('watcher_id', watcherIdFilter);

    const { data, error } = await query;
    if (error) throw error;

    const rows = data || [];
    const userIds = Array.from(new Set(rows.map((r: any) => r.user_id).filter(Boolean)));
    let profileMap = new Map<string, any>();
    if (userIds.length > 0) {
      const { data: profiles } = await supabase.from('profiles').select('id, email, full_name').in('id', userIds);
      profileMap = new Map((profiles || []).map((p: any) => [p.id, p]));
    }

    const total = rows.length;
    const sentCount = rows.filter((r: any) => r.trade_sent).length;
    const avgScore = total > 0
      ? Number((rows.reduce((sum: number, r: any) => sum + (Number(r.decision_score) || 0), 0) / total).toFixed(1))
      : 0;
    const avgDurationMs = total > 0
      ? Math.round(rows.reduce((sum: number, r: any) => sum + (Number(r.scan_duration_ms) || 0), 0) / total)
      : 0;

    return res.status(200).json({
      success: true,
      stats: {
        total_scans: total,
        signals_sent: sentCount,
        avg_decision_score: avgScore,
        avg_scan_duration_ms: avgDurationMs
      },
      logs: rows.map((r: any) => ({
        ...r,
        user_email: profileMap.get(r.user_id)?.email || r.user_id || 'Unknown User'
      }))
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: sanitizeErrorMessage(err) });
  }
}

async function system_health_handler(req: any, res: any, supabaseArg?: any) {
  const supabase = supabaseArg || getSupabase();
  applyStrictCorsHeaders(req, res, "GET, POST, OPTIONS, PUT, PATCH, DELETE");
  res.setHeader("Content-Type", "application/json");
  if (req.method === "OPTIONS") return res.status(200).end();

  try {
    const now = new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString();

    const [
      activeUsersRes,
      watchersRes,
      todayScansRes,
      todaySignalsRes,
      lastScanRes,
      latencyRes,
      healthLogsRes
    ] = await Promise.all([
      // 1. Active Users (profiles with an active watcher)
      supabase.from('watchers').select('user_id', { count: 'exact', head: true }).eq('status', 'active'),
      
      // 2. Total Watchers
      supabase.from('watchers').select('*', { count: 'exact', head: true }),
      
      // 3. Today's Scans
      supabase.from('watcher_evaluations').select('*', { count: 'exact', head: true }).gte('created_at', todayStart),
      
      // 4. Today's Signals Sent
      supabase.from('watcher_evaluations').select('*', { count: 'exact', head: true }).gte('created_at', todayStart).eq('trade_sent', true),
      
      // 5. Last Scan Time
      supabase.from('watchers').select('last_scan_at').order('last_scan_at', { ascending: false }).limit(1),
      
      // 6. Latency Metrics (from health logs)
      supabase.from('system_health_logs').select('*').order('created_at', { ascending: false }).limit(20),
      
      // 7. Recent Health History
      supabase.from('system_health_logs').select('*').order('created_at', { ascending: false }).limit(50)
    ]);

    // Calculate average latencies from logs
    const logs = latencyRes.data || [];
    const avgLatency = (service: string) => {
      const serviceLogs = logs.filter(l => l.service === service && l.response_time_ms > 0);
      if (serviceLogs.length === 0) return 0;
      return Math.round(serviceLogs.reduce((acc, curr) => acc + curr.response_time_ms, 0) / serviceLogs.length);
    };

    const health = {
      backend: 'healthy',
      database: 'healthy',
      telegram: 'healthy',
      gemini: 'healthy',
      cron: 'running',
      learning_engine: 'healthy',
      
      active_users: activeUsersRes.count || 0,
      watchers: watchersRes.count || 0,
      today_scans: todayScansRes.count || 0,
      today_signals: todaySignalsRes.count || 0,
      today_failures: 0, // Inferred as 0 for now
      last_scan: lastScanRes.data && lastScanRes.data[0] ? lastScanRes.data[0].last_scan_at : null,
      
      average_scan_ms: avgLatency('watcher-scan'),
      average_gemini_ms: avgLatency('gemini'),
      average_telegram_ms: avgLatency('telegram'),
      database_latency_ms: avgLatency('database'),
      telegram_latency_ms: avgLatency('telegram'),
      gemini_latency_ms: avgLatency('gemini'),
      
      uptime: '99.9%',
      version: '1.2.4',
      
      history: healthLogsRes.data?.map(l => ({
        timestamp: l.created_at,
        component: l.service,
        status: l.status,
        latency: l.response_time_ms,
        message: l.message
      })) || []
    };

    return res.status(200).json({ success: true, ...health });
  } catch (err: any) {
    const safeErr = sanitizeErrorMessage(err);
    console.error("[System Health Error]:", safeErr);
    return res.status(500).json({ success: false, error: safeErr });
  }
}

async function logs_handler(req: any, res: any, supabaseArg?: any) {
  const supabase = supabaseArg || getSupabase();
  applyStrictCorsHeaders(req, res, "GET, POST, OPTIONS, PUT, PATCH, DELETE");
  res.setHeader("Content-Type", "application/json");
  if (req.method === "OPTIONS") return res.status(200).end();

  try {
    const userIdFilter = typeof req.query?.userId === 'string' ? req.query.userId.trim() : '';
    const watcherIdFilter = typeof req.query?.watcherId === 'string' ? req.query.watcherId.trim() : '';
    const pairFilter = typeof req.query?.pair === 'string' ? req.query.pair.trim().toUpperCase() : '';
    const sourceFilterRaw = typeof req.query?.executionSource === 'string'
      ? req.query.executionSource.trim().toLowerCase()
      : (typeof req.query?.source === 'string' ? req.query.source.trim().toLowerCase() : '');
    const limit = Math.min(Math.max(Number(req.query?.limit) || 50, 1), 200);

    let query = supabase
      .from('execution_logs')
      .select('*')
      .order('run_time', { ascending: false })
      .limit(limit);

    if (userIdFilter) query = query.eq('user_id', userIdFilter);
    if (watcherIdFilter) query = query.eq('watcher_id', watcherIdFilter);
    if (pairFilter) query = query.eq('pair', pairFilter);

    const { data, error } = await query;
    if (error) throw error;

    const rawRows = data || [];
    const userIds = Array.from(new Set(rawRows.map((r: any) => r.user_id).filter(Boolean)));
    const watcherIds = Array.from(new Set(rawRows.map((r: any) => r.watcher_id).filter(Boolean)));

    const [profilesRes, watchersRes] = await Promise.all([
      userIds.length > 0
        ? supabase.from('profiles').select('id, email, full_name').in('id', userIds)
        : Promise.resolve({ data: [] }),
      watcherIds.length > 0
        ? supabase.from('watchers').select('id, selected_pair, selected_timeframe, status').in('id', watcherIds)
        : Promise.resolve({ data: [] })
    ]);

    const profileMap = new Map<string, any>(((profilesRes as any)?.data || []).map((p: any) => [p.id, p]));
    const watcherMap = new Map<string, any>(((watchersRes as any)?.data || []).map((w: any) => [w.id, w]));

    let enriched = rawRows.map((row: any) => {
      const prof = profileMap.get(row.user_id);
      const w = watcherMap.get(row.watcher_id);
      const metaEntry = Array.isArray(row.logs)
        ? [...row.logs].reverse().find((l: any) => l && typeof l === 'object' && (l.branch || l.execution_source || l.account_type))
        : null;

      const resolvedSource = row.execution_source || metaEntry?.execution_source || 'cron';
      const resolvedAccountType = row.account_type || metaEntry?.account_type || row?.account_context?.accountType?.toUpperCase() || 'UNKNOWN';
      const resolvedBranch = row.branch || metaEntry?.branch || 'UNKNOWN';
      const resolvedResult = row.result || metaEntry?.result || row.final_signal || 'COMPLETED';
      const resolvedReason = row.rejection_reason ?? metaEntry?.rejection_reason ?? row.error_message ?? null;
      const resolvedTimeframe = row.timeframe || metaEntry?.timeframe || w?.selected_timeframe || 'H1';

      return {
        ...row,
        user_email: prof?.email || row.user_id || 'Unknown User',
        username: prof?.full_name || prof?.email || 'Unknown',
        symbol: row.pair || w?.selected_pair || 'UNKNOWN',
        timeframe: resolvedTimeframe,
        watcher_status: w?.status || null,
        account_type: resolvedAccountType,
        execution_source: resolvedSource,
        branch: resolvedBranch,
        result: resolvedResult,
        rejection_reason: resolvedReason
      };
    });

    if (sourceFilterRaw === 'cron' || sourceFilterRaw === 'manual') {
      enriched = enriched.filter((r: any) => String(r.execution_source || '').toLowerCase() === sourceFilterRaw);
    }

    return res.status(200).json({ success: true, logs: enriched });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: sanitizeErrorMessage(err) });
  }
}

async function send_test_alert_handler(req: any, res: any) {
  const supabase = getSupabase();
  applyStrictCorsHeaders(req, res, "GET, POST, OPTIONS, PUT, PATCH, DELETE");
  res.setHeader("Content-Type", "application/json");
  if (req.method === "OPTIONS") return res.status(200).end();
  try {
    const { userId, email, telegramUsername, symbol, timeframe, tradePayload } = req.body || {};
    
    let query = supabase.from('telegram_connections').select('*, profiles(email, full_name)').eq('connected', true);
    if (userId) query = query.eq('user_id', userId);
    
    const { data: connections } = await query;
    if (!connections || connections.length === 0) {
      return res.status(400).json({ success: false, error: 'No connected Telegram user found.' });
    }

    const target = connections[0];
    const chatId = target.telegram_chat_id;
    if (!chatId) {
      return res.status(400).json({ success: false, error: 'User has no Telegram chat ID linked.' });
    }

    const payload = tradePayload || {
      pair: symbol || 'USDCAD',
      timeframe: timeframe || '15M',
      direction: 'SELL',
      entryPrice: 1.3950,
      stopLoss: 1.3985,
      takeProfit: 1.3880,
      riskRewardRatio: '1:2.5',
      confidenceScore: 95,
      aiReasoning: 'Institutional supply zone rejection confirmed on M15 timeframe. Strong displacement downward following breaker block creation. High probability short setup analyzed by Head Trader.'
    };

    const message = buildTelegramAlertMessage(payload);
    const success = await sendTelegramMessage(chatId, message);

    if (!success) {
      return res.status(500).json({ success: false, error: 'Failed to deliver Telegram message.' });
    }

    try {
      await supabase.from('notification_history').insert({
        recipient: target.profiles?.email || target.telegram_username || userId || 'User',
        channel: 'telegram',
        status: 'SENT',
        message: message,
        sent_at: new Date().toISOString()
      });
    } catch (e) {}

    return res.status(200).json({ success: true, user: target.profiles?.email || target.telegram_username || 'User' });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: sanitizeErrorMessage(err) });
  }
}

async function sync_economic_events_handler(req: any, res: any) {
  applyStrictCorsHeaders(req, res, "GET, POST, OPTIONS, PUT, PATCH, DELETE");
  res.setHeader("Content-Type", "application/json");
  if (req.method === "OPTIONS") return res.status(200).end();

  try {
    const { from, to } = req.query;
    console.log(`[Admin] Triggering manual economic event sync. From: ${from || 'default'}, To: ${to || 'default'}`);
    
    // Use the admin's service role client for the sync
    defaultEconomicEventService.setWindows(60, 30); // Use defaults
    
    await defaultEconomicEventService.syncEvents(from as string, to as string);
    
    return res.status(200).json({ success: true, message: 'Economic events sync completed successfully.' });
  } catch (err: any) {
    const safeErr = sanitizeErrorMessage(err);
    console.error("[Admin Economic Sync Error]:", safeErr);
    return res.status(500).json({ success: false, error: safeErr });
  }
}

async function backtest_dataset_handler(req: any, res: any) {
  applyStrictCorsHeaders(req, res, "GET, POST, OPTIONS, PUT, PATCH, DELETE");
  res.setHeader("Content-Type", "application/json");
  if (req.method === "OPTIONS") return res.status(200).end();

  const matchedPath = req.headers['x-matched-path'] || req.headers['x-original-url'] || req.url || '';
  const parsedUrl = new URL(matchedPath, 'http://localhost');
  const pathname = parsedUrl.pathname || '';

  try {
    if (req.method === 'GET') {
      const parts = pathname.split('/');
      const datasetIndex = parts.indexOf('datasets');
      const datasetId = datasetIndex !== -1 && parts.length > datasetIndex + 1 ? parts[datasetIndex + 1] : req.query?.id;

      if (datasetId) {
        const details = await getBacktestDatasetDetails(datasetId);
        if (!details.success) {
          return res.status(404).json(details);
        }
        return res.status(200).json(details);
      }

      const datasets = await listBacktestDatasets();
      return res.status(200).json({ success: true, datasets });
    }

    if (req.method === 'POST') {
      const { name, symbol, timeframe, sourceFilename, csvContent, parsedCandles } = req.body || {};
      const userId = req.userId;
      if (!userId) {
        return res.status(401).json({ success: false, error: 'Verified admin identity required.' });
      }

      const result = await createBacktestDataset({
        userId,
        name,
        symbol,
        timeframe,
        sourceFilename,
        csvContent,
        parsedCandles
      });

      if (!result.success) {
        return res.status(400).json(result);
      }

      return res.status(200).json(result);
    }

    if (req.method === 'DELETE') {
      const parts = pathname.split('/');
      const datasetIndex = parts.indexOf('datasets');
      const datasetId = datasetIndex !== -1 && parts.length > datasetIndex + 1 ? parts[datasetIndex + 1] : req.query?.id;

      if (!datasetId) {
        return res.status(400).json({ success: false, error: 'Dataset ID required for deletion' });
      }

      const result = await deleteBacktestDataset(datasetId);
      return res.status(200).json(result);
    }

    return res.status(405).json({ success: false, error: 'Method Not Allowed' });
  } catch (err: any) {
    const safeErr = sanitizeErrorMessage(err);
    console.error('[Admin Backtest Handler Error]:', safeErr);
    return res.status(500).json({ success: false, error: safeErr });
  }
}

async function backtest_run_handler(req: any, res: any) {
  applyStrictCorsHeaders(req, res, "GET, POST, OPTIONS, PUT, PATCH, DELETE");
  res.setHeader("Content-Type", "application/json");
  if (req.method === "OPTIONS") return res.status(200).end();

  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, error: 'Method Not Allowed' });
  }

  try {
    const { datasetId, strategyId, strategyText, initialBalance, symbol, timeframe, startTime, endTime, simulation } = req.body || {};

    const config = {
      datasetId,
      strategyId,
      strategyText,
      initialBalance: Number(initialBalance) || 100000,
      symbol,
      timeframe,
      startTime,
      endTime,
      simulation
    };

    const result = await runBacktest(config);

    if (!result.success) {
      return res.status(400).json(result);
    }

    const userId = req.userId;
    if (!userId) {
      return res.status(401).json({ success: false, error: 'Verified admin identity required.' });
    }
    const saveRes = await saveBacktestRun({
      userId,
      engineResult: result,
      strategySnapshot: { strategyText: config.strategyText, strategyId: config.strategyId },
      simulationConfig: config.simulation || {}
    });

    return res.status(200).json({
      ...result,
      runId: saveRes.runId
    });
  } catch (err: any) {
    const safeErr = sanitizeErrorMessage(err, 'Backtest execution failed');
    console.error('[Admin Backtest Run Error]:', safeErr);
    return res.status(500).json({ success: false, error: safeErr });
  }
}

async function backtest_runs_handler(req: any, res: any) {
  applyStrictCorsHeaders(req, res, "GET, POST, OPTIONS, PUT, PATCH, DELETE");
  res.setHeader("Content-Type", "application/json");
  if (req.method === "OPTIONS") return res.status(200).end();

  const matchedPath = req.headers['x-matched-path'] || req.headers['x-original-url'] || req.url || '';
  const parsedUrl = new URL(matchedPath, 'http://localhost');
  const pathname = parsedUrl.pathname || '';

  try {
    if (req.method === 'GET') {
      const parts = pathname.split('/');
      const runsIndex = parts.indexOf('runs');
      const runId = runsIndex !== -1 && parts.length > runsIndex + 1 ? parts[runsIndex + 1] : req.query?.id;

      if (runId) {
        const run = await getBacktestRun(runId);
        if (!run) {
          return res.status(404).json({ success: false, error: 'Backtest run not found' });
        }
        return res.status(200).json({ success: true, run });
      }

      const runs = await listBacktestRuns();
      return res.status(200).json({ success: true, runs });
    }

    if (req.method === 'DELETE') {
      const parts = pathname.split('/');
      const runsIndex = parts.indexOf('runs');
      const runId = runsIndex !== -1 && parts.length > runsIndex + 1 ? parts[runsIndex + 1] : req.query?.id;

      if (!runId) {
        return res.status(400).json({ success: false, error: 'Run ID required for deletion' });
      }

      const result = await deleteBacktestRun(runId);
      return res.status(200).json(result);
    }

    return res.status(405).json({ success: false, error: 'Method Not Allowed' });
  } catch (err: any) {
    const safeErr = sanitizeErrorMessage(err);
    console.error('[Admin Backtest Runs Handler Error]:', safeErr);
    return res.status(500).json({ success: false, error: safeErr });
  }
}

async function reconciliation_run_handler(req: any, res: any, supabaseArg?: any) {
  const supabase = supabaseArg || getSupabase();
  applyStrictCorsHeaders(req, res, "GET, POST, OPTIONS, PUT, PATCH, DELETE");
  res.setHeader("Content-Type", "application/json");
  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") return res.status(405).json({ success: false, error: "Method Not Allowed" });

  // Defense-in-depth: re-verify server-side admin privileges
  const adminCheck = await verifyAdminAuth(req, supabase);
  if (!adminCheck.isAdmin || !adminCheck.userId) {
    return res.status(adminCheck.statusCode || 403).json({
      success: false,
      error: adminCheck.error || "Forbidden"
    });
  }

  try {
    const dryRun = Boolean(req.body?.dryRun === true || req.query?.dryRun === 'true');
    const userIdFilter =
      typeof req.body?.userId === 'string' && req.body.userId.trim()
        ? req.body.userId.trim()
        : typeof req.query?.userId === 'string' && req.query.userId.trim()
          ? req.query.userId.trim()
          : null;

    const report = await runHistoricalReconciliation({
      supabase,
      triggeredByUserId: adminCheck.userId,
      triggeredByEmail: adminCheck.email,
      dryRun,
      userIdFilter
    });

    return res.status(200).json({
      success: true,
      report
    });
  } catch (err: any) {
    const safeErr = sanitizeErrorMessage(err);
    console.error('[Admin Reconciliation Run Error]:', safeErr);
    return res.status(500).json({ success: false, error: safeErr });
  }
}

async function reconciliation_report_handler(req: any, res: any, supabaseArg?: any) {
  const supabase = supabaseArg || getSupabase();
  applyStrictCorsHeaders(req, res, "GET, POST, OPTIONS, PUT, PATCH, DELETE");
  res.setHeader("Content-Type", "application/json");
  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "GET") return res.status(405).json({ success: false, error: "Method Not Allowed" });

  // Defense-in-depth: re-verify server-side admin privileges
  const adminCheck = await verifyAdminAuth(req, supabase);
  if (!adminCheck.isAdmin || !adminCheck.userId) {
    return res.status(adminCheck.statusCode || 403).json({
      success: false,
      error: adminCheck.error || "Forbidden"
    });
  }

  try {
    const live = req.query?.live === 'true' || req.query?.refresh === 'true';
    const runId = typeof req.query?.runId === 'string' ? req.query.runId.trim() : null;
    const userIdFilter = typeof req.query?.userId === 'string' && req.query.userId.trim() ? req.query.userId.trim() : null;

    const stored = await getStoredReconciliationReport(supabase, { runId, userIdFilter });

    if (live || !stored.latestRun) {
      const dryRunReport = await runHistoricalReconciliation({
        supabase,
        triggeredByUserId: adminCheck.userId,
        triggeredByEmail: adminCheck.email,
        dryRun: true,
        userIdFilter
      });

      return res.status(200).json({
        success: true,
        source: live ? 'live_dry_run' : 'live_dry_run_initial',
        schemaReady: stored.schemaReady,
        report: dryRunReport,
        recentRuns: stored.recentRuns
      });
    }

    const trades = stored.trades || [];
    const matchedTrades = trades.filter((t: any) =>
      ['WIN', 'LOSS', 'PARTIAL', 'CANCELLED'].includes(String(t.reconciliation_status || ''))
    );
    const ambiguousMatches = trades.filter((t: any) => t.reconciliation_status === 'NEEDS_REVIEW');
    const unresolvedTrades = trades.filter((t: any) => t.reconciliation_status === 'UNRESOLVED');

    return res.status(200).json({
      success: true,
      source: 'stored_run',
      schemaReady: stored.schemaReady,
      latestRun: stored.latestRun,
      recentRuns: stored.recentRuns,
      eventsCount: stored.eventsCount,
      report: {
        runId: stored.latestRun.id,
        runMode: stored.latestRun.run_mode,
        startedAt: stored.latestRun.started_at,
        completedAt: stored.latestRun.completed_at,
        sourceTablesAudit: stored.latestRun.source_tables_checked || [],
        summary: stored.latestRun.report_snapshot?.summary || {
          discoveredSignalsCount: stored.latestRun.discovered_signals_count,
          matchedTradesCount: stored.latestRun.matched_trades_count,
          unmatchedOutcomesCount: stored.latestRun.unmatched_outcomes_count,
          ambiguousMatchesCount: stored.latestRun.ambiguous_matches_count,
          unresolvedTradesCount: stored.latestRun.unresolved_trades_count,
          openTradesCount: stored.latestRun.open_trades_count,
          cancelledTradesCount: stored.latestRun.cancelled_trades_count,
          partialTradesCount: stored.latestRun.partial_trades_count
        },
        perUserBreakdown: stored.latestRun.report_snapshot?.perUserBreakdown || [],
        discoveredSignals: trades,
        matchedTrades,
        unmatchedOutcomes: stored.latestRun.report_snapshot?.unmatchedOutcomes || [],
        ambiguousMatches,
        unresolvedTrades,
        unrecoverableGaps: stored.latestRun.unrecoverable_gaps || []
      }
    });
  } catch (err: any) {
    const safeErr = sanitizeErrorMessage(err);
    console.error('[Admin Reconciliation Report Error]:', safeErr);
    return res.status(500).json({ success: false, error: safeErr });
  }
}

const MonitoringUpdateSchema = z.object({
  enabled: z.boolean().optional(),
  categories: z
    .object({
      twelve_data: z.boolean().optional(),
      gemini: z.boolean().optional(),
      supabase: z.boolean().optional(),
      market_watcher: z.boolean().optional(),
      security: z.boolean().optional(),
      app_infra: z.boolean().optional(),
    })
    .optional(),
  thresholds: z
    .object({
      twelveDataLowCreditsPct: z.number().min(1).max(90).optional(),
      twelveDataMinRemainingCredits: z.number().min(1).max(5000).optional(),
      twelveDataRespectReserve: z.boolean().optional(),
      geminiFailureThreshold: z.number().min(1).max(50).optional(),
      dbFailureThreshold: z.number().min(1).max(50).optional(),
      watcherScanFailureThreshold: z.number().min(1).max(50).optional(),
      cronFailureThreshold: z.number().min(1).max(20).optional(),
      cronSlowThresholdMs: z.number().min(5000).max(59000).optional(),
      securityFailureThreshold: z.number().min(2).max(100).optional(),
      defaultCooldownMinutes: z.number().min(1).max(1440).optional(),
      escalationCooldownMinutes: z.number().min(1).max(1440).optional(),
    })
    .optional(),
  adminTelegramChatId: z.string().max(32).nullable().optional(),
  clearDestination: z.boolean().optional(),
});

const MonitoringIncidentActionSchema = z.object({
  incidentId: z.string().min(1).max(128),
  action: z.enum(['ACKNOWLEDGE', 'RESOLVE']),
  resolutionNote: z.string().max(400).optional(),
  sendRecoveryNotification: z.boolean().optional(),
});

async function monitoring_handler(req: any, res: any, supabase: any) {
  const adminEmail = req.user?.email || 'admin';
  const mdStats = getMarketDataStats();
  const mdHealth = marketDataGateway.getHealth();
  const marketDataHealth = {
    status: mdStats.status,
    consecutiveFailures: mdHealth.consecutiveFailures,
    minuteCreditsUsed: mdStats.currentMinuteUsage,
    minuteCreditsLimit: 8,
    dailyCreditsUsed: mdStats.dailyUsage,
    dailyCreditsLimit: 800,
    providerCreditsLeft: mdStats.creditsRemaining,
  };

  if (req.method === 'GET') {
    const snapshot = await getMonitoringDashboardSnapshot(supabase, marketDataHealth);
    return res.status(200).json({
      success: true,
      ...snapshot,
    });
  }

  if (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH') {
    const parsed = MonitoringUpdateSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        error: 'Invalid monitoring configuration payload.',
      });
    }

    const updated = await updateAdminMonitoringSettings(parsed.data, adminEmail, supabase);
    if (!updated.success) {
      return res.status(400).json({
        success: false,
        error: updated.error || 'Failed to update monitoring configuration.',
      });
    }

    // Emit INFO audit alert when destination or global toggle was modified (never includes raw chat ID)
    if (
      parsed.data.adminTelegramChatId !== undefined ||
      parsed.data.clearDestination ||
      parsed.data.enabled !== undefined
    ) {
      await reportMonitoringEvent({
        incidentKey: `security:monitoring_config_changed:${Date.now()}`,
        category: 'security',
        service: 'Admin Monitoring Config',
        event: 'Admin Monitoring Configuration Updated',
        severity: 'INFO',
        status: `Updated by ${adminEmail} (Monitoring Enabled: ${updated.settings.enabled ? 'YES' : 'NO'}, Destination: ${updated.settings.adminTelegramChatIdMasked || 'Unset'})`,
        impact: 'Administrative monitoring rules or destination state modified.',
        action: 'Verify this change was performed by an authorized administrator.',
        supabase,
      });
    }

    return res.status(200).json({
      success: true,
      settings: updated.settings,
    });
  }

  return res.status(405).json({ success: false, error: 'Method Not Allowed' });
}

async function monitoring_link_token_handler(req: any, res: any, supabase: any) {
  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, error: 'Method Not Allowed' });
  }
  const adminEmail = req.user?.email || 'admin';
  const result = await generateAdminTelegramLinkToken(adminEmail, supabase);
  if (!result.success) {
    return res.status(500).json({ success: false, error: result.error || 'Failed to generate link token' });
  }
  return res.status(200).json(result);
}

async function monitoring_test_handler(req: any, res: any, supabase: any) {
  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, error: 'Method Not Allowed' });
  }
  const adminEmail = req.user?.email || 'admin';
  const result = await sendAdminTestNotification(adminEmail, supabase);
  return res.status(result.delivered ? 200 : 400).json(result);
}

async function monitoring_incidents_action_handler(req: any, res: any, supabase: any) {
  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, error: 'Method Not Allowed' });
  }
  const parsed = MonitoringIncidentActionSchema.safeParse(req.body || {});
  if (!parsed.success) {
    return res.status(400).json({ success: false, error: 'Invalid incident action request.' });
  }
  const adminEmail = req.user?.email || 'admin';
  const result = await performIncidentAdminAction(
    {
      incidentId: parsed.data.incidentId,
      action: parsed.data.action,
      adminEmail,
      resolutionNote: parsed.data.resolutionNote,
      sendRecoveryNotification: parsed.data.sendRecoveryNotification,
    },
    supabase
  );
  if (!result.success) {
    return res.status(400).json(result);
  }
  return res.status(200).json({ success: true });
}

async function monitoring_outbox_retry_handler(req: any, res: any, supabase: any) {
  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, error: 'Method Not Allowed' });
  }
  const result = await drainMonitoringOutbox(supabase, {
    includeFailed: true,
    maxBatch: 10,
  });
  return res.status(200).json({
    success: true,
    ...result,
  });
}

async function monitoring_health_check_handler(req: any, res: any, supabase: any) {
  if (req.method !== 'POST' && req.method !== 'GET') {
    return res.status(405).json({ success: false, error: 'Method Not Allowed' });
  }
  const mdStats = getMarketDataStats();
  const mdHealth = marketDataGateway.getHealth();
  const services = await evaluateLightweightServiceHealth(supabase, {
    runDbPing: true,
    marketDataHealth: {
      status: mdStats.status,
      consecutiveFailures: mdHealth.consecutiveFailures,
      minuteCreditsUsed: mdStats.currentMinuteUsage,
      minuteCreditsLimit: 8,
      dailyCreditsUsed: mdStats.dailyUsage,
      dailyCreditsLimit: 800,
      providerCreditsLeft: mdStats.creditsRemaining,
    },
  });
  const outboxDrain = await drainMonitoringOutbox(supabase, { maxBatch: 5 });
  return res.status(200).json({
    success: true,
    services,
    outboxDrain,
    checkedAt: new Date().toISOString(),
  });
}

export default async function handler(req: any, res: any, supabaseOverride?: any) {
  // CORS configuration
  applyStrictCorsHeaders(req, res, "GET, POST, OPTIONS, PUT, PATCH, DELETE");
  res.setHeader("Content-Type", "application/json");

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  const clientIp = getClientIp(req);
  const ipRate = adminApiRateLimiter.check(`admin-ip:${clientIp}`);
  if (!ipRate.allowed) {
    res.setHeader('Retry-After', String(ipRate.retryAfterSeconds));
    return res.status(429).json({ success: false, error: 'Too many requests. Please slow down.' });
  }

  const supabase = supabaseOverride || getSupabase();

  const authResult = await verifyAdminAuth(req, supabase);

  if (!authResult.isAdmin) {
    return res
      .status(authResult.statusCode || 403)
      .json({
        success: false,
        error: authResult.error || "Forbidden",
      });
  }

  try {
    const matchedPath = req.headers['x-matched-path'] || req.headers['x-original-url'] || req.url || '';
    const parsedUrl = new URL(matchedPath, 'http://localhost');
    const pathname = parsedUrl.pathname || '';
    if (!req.query) {
      req.query = {};
    }
    parsedUrl.searchParams.forEach((value, key) => {
      if (req.query[key] === undefined) {
        req.query[key] = value;
      }
    });

    // Precise route matching to avoid overlap between /run and /runs
    if (pathname.endsWith('/monitoring/link-token')) return monitoring_link_token_handler(req, res, supabase);
    if (pathname.endsWith('/monitoring/test')) return monitoring_test_handler(req, res, supabase);
    if (pathname.endsWith('/monitoring/incidents/action')) return monitoring_incidents_action_handler(req, res, supabase);
    if (pathname.endsWith('/monitoring/outbox/retry')) return monitoring_outbox_retry_handler(req, res, supabase);
    if (pathname.endsWith('/monitoring/health-check')) return monitoring_health_check_handler(req, res, supabase);
    if (pathname.endsWith('/monitoring')) return monitoring_handler(req, res, supabase);
    if (pathname.endsWith('/reconciliation/run')) return reconciliation_run_handler(req, res, supabase);
    if (pathname.endsWith('/reconciliation/report')) return reconciliation_report_handler(req, res, supabase);
    if (pathname.endsWith('/backtest/runs')) return backtest_runs_handler(req, res);
    if (pathname.endsWith('/backtest/run')) return backtest_run_handler(req, res);
    if (pathname.endsWith('/backtest/datasets')) return backtest_dataset_handler(req, res);
    if (pathname.endsWith('/sync-economic-events')) return sync_economic_events_handler(req, res);
    if (pathname.endsWith('/logs')) return logs_handler(req, res, supabase);
    if (pathname.endsWith('/system-health')) return system_health_handler(req, res, supabase);
    if (pathname.endsWith('/performance')) return performance_handler(req, res);
    if (pathname.endsWith('/stats')) return stats_handler(req, res, supabase);
    if (pathname.endsWith('/explainability')) return explainability_handler(req, res, supabase);
    if (pathname.endsWith('/users/search')) return users_search_handler(req, res);
    if (pathname.endsWith('/notifications/history')) return notifications_history_handler(req, res);
    if (pathname.endsWith('/notifications/send')) return notifications_send_handler(req, res);
    if (pathname.endsWith('/prop-firm/recovery')) return prop_firm_recovery_handler(req, res, supabase);
    if (pathname.endsWith('/users/action')) return users_action_handler(req, res, supabase);
    if (pathname.endsWith('/users')) return users_handler(req, res, supabase);
    if (pathname.endsWith('/watchers/action')) return watchers_action_handler(req, res, supabase);
    if (pathname.endsWith('/watchers')) return watchers_handler(req, res, supabase);
    if (pathname.endsWith('/inspector/candles')) return inspector_candles_handler(req, res);
    if (pathname.endsWith('/inspector/watcher-details')) return inspector_watcher_details_handler(req, res, supabase);
    if (pathname.endsWith('/signals')) return signals_handler(req, res, supabase);
    if (pathname.endsWith('/zone-history')) return zone_history_handler(req, res, supabase);
    if (pathname.endsWith('/health')) return health_handler(req, res);
    if (pathname.endsWith('/settings')) return settings_handler(req, res);
    if (pathname.endsWith('/send-test-alert')) return send_test_alert_handler(req, res);
    return stats_handler(req, res, supabase);
  } catch (err: any) {
    const safeErr = sanitizeErrorMessage(err);
    try {
      const counter = await recordThresholdedSignal({
        counterKey: 'app_infra:admin_http_500:5m',
        windowSeconds: 300,
        actor: 'admin_api',
        supabase,
      });
      if (counter.count >= 3) {
        await reportMonitoringEvent({
          incidentKey: 'app_infra:repeated_http_500',
          category: 'app_infra',
          service: 'Admin Backend API',
          event: 'Repeated Backend HTTP 500 Errors',
          severity: counter.count >= 5 ? 'CRITICAL' : 'WARNING',
          status: `${counter.count} unhandled HTTP 500 errors in 5m (Latest: ${safeErr})`,
          impact: 'Administrative backend requests are encountering unhandled server errors.',
          action: 'Inspect server logs and failing API route.',
          supabase,
        });
      }
    } catch {
      // Non-fatal
    }
    return res.status(500).json({ success: false, error: safeErr });
  }
}
