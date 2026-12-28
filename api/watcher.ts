import watcherStartHandler from '../src/lib/watcher-handlers/start.js';
import watcherStopHandler from '../src/lib/watcher-handlers/stop.js';
import watcherScanHandler from '../src/lib/watcher-handlers/scan.js';
import watcherResolveTradeHandler from '../src/lib/watcher-handlers/resolve-trade.js';
import watcherReplayHandler from '../src/lib/watcher-handlers/replay.js';
import watcherSpreadSettingsHandler from '../src/lib/watcher-handlers/spread-settings.js';
import { sanitizeErrorMessage } from '../src/lib/secret-sanitizer.js';
import { getSupabase } from '../lib/supabase-server.js';
import { defaultMarketDataService } from '../src/lib/market-data-service.js';
import { toCanonicalSymbol } from '../src/lib/market-data-gateway.js';
import { verifyAdminAuth } from '../src/lib/auth-admin.js';
import { applyStrictCorsHeaders, getClientIp, watcherApiRateLimiter } from '../src/lib/security-http.js';

const ALLOWED_TIMEFRAMES = new Set(['M1', 'M5', 'M15', 'M30', 'H1', 'H4', 'D1', '1M', '5M', '15M', '30M', '1H', '4H', 'DAILY']);

function extractWatcherSubroute(req: any): string {
  const rawUrl = String(req?.url || req?.path || '');
  try {
    const parsed = new URL(rawUrl, 'http://localhost');
    const pathname = parsed.pathname.replace(/\/+$/, '');
    const stripped = pathname.replace(/^\/api\/watcher/i, '');
    return stripped || '/';
  } catch {
    return rawUrl.split('?')[0].replace(/\/+$/, '') || '/';
  }
}

export default async function handler(req: any, res: any) {
  applyStrictCorsHeaders(req, res, 'GET, POST, OPTIONS, PUT, PATCH, DELETE');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  const clientIp = getClientIp(req);
  const rateCheck = watcherApiRateLimiter.check(`watcher-ip:${clientIp}`);
  if (!rateCheck.allowed) {
    res.setHeader('Retry-After', String(rateCheck.retryAfterSeconds));
    return res.status(429).json({ success: false, error: 'Too many requests. Please slow down.' });
  }

  const subroute = extractWatcherSubroute(req);

  if (subroute === '/start' || subroute === '/activate') {
    return watcherStartHandler(req, res);
  }
  if (subroute === '/stop') {
    return watcherStopHandler(req, res);
  }
  if (subroute === '/scan') {
    return watcherScanHandler(req, res);
  }
  if (subroute === '/resolve-trade') {
    return watcherResolveTradeHandler(req, res);
  }
  if (subroute === '/replay') {
    return watcherReplayHandler(req, res);
  }
  if (subroute === '/spread-settings') {
    return watcherSpreadSettingsHandler(req, res);
  }
  if (subroute === '/candles') {
    try {
      const authHeader = String(req.headers?.authorization || '');
      const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      if (!token) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }
      const supabase = getSupabase();
      const { data: userRes, error: authErr } = await supabase.auth.getUser(token);
      if (authErr || !userRes?.user) {
        return res.status(401).json({ success: false, error: 'Invalid session token.' });
      }
      const rawPair = String(req.query?.pair || req.query?.symbol || '').trim();
      const rawTf = String(req.query?.timeframe || req.query?.tf || 'H1').trim().toUpperCase();
      const timeframe = ALLOWED_TIMEFRAMES.has(rawTf) ? rawTf : 'H1';
      const parsedLimit = Number(req.query?.limit || 100);
      const limit = Number.isFinite(parsedLimit) ? Math.min(160, Math.max(40, Math.floor(parsedLimit))) : 100;
      if (!rawPair || rawPair.length > 24 || !/^[A-Za-z0-9/_-]+$/.test(rawPair)) {
        return res.status(400).json({ success: false, error: 'Valid pair query parameter is required.' });
      }
      const canonical = toCanonicalSymbol(rawPair);
      const mdRes = await defaultMarketDataService.getMarketData({
        symbol: canonical,
        timeframe,
        requiredCount: limit,
        userId: userRes.user.id,
        purpose: 'watcher_chart_candles'
      });
      return res.status(200).json({
        success: mdRes.isValid,
        pair: canonical,
        timeframe,
        source: mdRes.fromCache ? 'cache' : 'twelvedata',
        candles: Array.isArray(mdRes.candles) ? mdRes.candles.slice(-limit) : [],
        ...(mdRes.reason ? { reason: mdRes.reason } : {})
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: sanitizeErrorMessage(err) });
    }
  }
  if (subroute === '/prop-firm-risk') {
    try {
      const authHeader = String(req.headers?.authorization || '');
      const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      if (!token) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }
      const supabase = getSupabase();
      const { data: userRes, error: authErr } = await supabase.auth.getUser(token);
      if (authErr || !userRes?.user) {
        return res.status(401).json({ success: false, error: 'Invalid session token.' });
      }

      const { resolveAuthoritativeAccountConfig } = await import('../src/lib/account-config-resolver.js');
      const { getPropFirmRiskDashboardSnapshot } = await import('../src/lib/prop-firm-adaptive-risk.js');
      const userId = userRes.user.id;
      const acctCfg = await resolveAuthoritativeAccountConfig({ userId, supabase });
      if (acctCfg.accountType !== 'prop') {
        return res.status(200).json({
          success: true,
          accountType: acctCfg.accountType,
          snapshot: null
        });
      }
      if (!acctCfg.valid) {
        return res.status(400).json({
          success: false,
          accountType: 'prop',
          errorCode: acctCfg.errorCode,
          error: acctCfg.errorMessage
        });
      }

      const dash = await getPropFirmRiskDashboardSnapshot({
        supabase,
        userId,
        propFirmSettings: acctCfg.propFirmSettings
      });
      if (!dash.success || !dash.snapshot) {
        return res.status(503).json({
          success: false,
          accountType: 'prop',
          error: dash.error || 'Prop Firm risk snapshot temporarily unavailable.'
        });
      }

      return res.status(200).json({
        success: true,
        accountType: 'prop',
        snapshot: dash.snapshot
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: sanitizeErrorMessage(err) });
    }
  }
  if (subroute === '/test-rule-consistency') {
    try {
      const supabase = getSupabase();
      const adminCheck = await verifyAdminAuth(req, supabase);
      if (!adminCheck.isAdmin) {
        return res.status(adminCheck.statusCode || 403).json({
          success: false,
          error: adminCheck.error || 'Forbidden'
        });
      }
      const { runRulePipelineConsistencyTestSuite } = await import('../src/lib/rule-pipeline-consistency-test-suite.js');
      const results = runRulePipelineConsistencyTestSuite();
      const allPassed = results.every((r: any) => r.passed);
      return res.json({
        success: allPassed,
        total: results.length,
        passedCount: results.filter((r: any) => r.passed).length,
        results
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: sanitizeErrorMessage(err) });
    }
  }

  return res.status(404).json({ success: false, error: 'Watcher sub-route not found.' });
}
