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

export default async function handler(req: any, res: any) {
  // CORS configuration - MUST be first to prevent "Failed to fetch" on preflight
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS, PUT, PATCH, DELETE");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Requested-With");

  // Handle preflight requests
  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  console.log(`[WATCHER API] Request received: ${req.method} ${req.url}`);

  const urlPath = req.url || req.path || '';

  if (urlPath.includes('/start') || urlPath.includes('/activate')) {
    return watcherStartHandler(req, res);
  }
  if (urlPath.includes('/stop')) {
    return watcherStopHandler(req, res);
  }
  if (urlPath.includes('/scan')) {
    return watcherScanHandler(req, res);
  }
  if (urlPath.includes('/resolve-trade')) {
    return watcherResolveTradeHandler(req, res);
  }
  if (urlPath.includes('/replay')) {
    return watcherReplayHandler(req, res);
  }
  if (urlPath.includes('/spread-settings')) {
    return watcherSpreadSettingsHandler(req, res);
  }
  if (urlPath.includes('/candles')) {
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
      const timeframe = String(req.query?.timeframe || req.query?.tf || 'H1').trim().toUpperCase();
      const limit = Math.min(160, Math.max(40, Number(req.query?.limit || 100)));
      if (!rawPair) {
        return res.status(400).json({ success: false, error: 'pair query parameter is required.' });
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
  if (urlPath.includes('/prop-firm-risk')) {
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
  if (urlPath.includes('/test-rule-consistency')) {
    try {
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

  return res.status(404).json({ success: false, error: `Watcher sub-route not found: ${urlPath}` });
}
