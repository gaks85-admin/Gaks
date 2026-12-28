import express from 'express';
import { createServer as createViteServer } from 'vite';
import path from 'path';
import { fileURLToPath } from 'url';

import adminHandler from './api/admin.ts';
import watcherHandler from './api/watcher.ts';
import liveRatesHandler from './api/live-rates.ts';
import performanceSnapshotHandler from './api/performance/snapshot.ts';
import strategySummaryHandler from './api/strategy/summary.ts';
import telegramConnectionHandler from './api/telegram/connection.ts';
import telegramDisconnectHandler from './api/telegram/disconnect.ts';
import telegramWebhookHandler from './api/telegram/webhook.ts';
import signalBacktestHandler from './api/backtest/signals.ts';
import geminiKeysHandler from './api/gemini/keys.ts';
import { sanitizeErrorMessage } from './src/lib/secret-sanitizer.ts';
import { applyStrictCorsHeaders } from './src/lib/security-http.ts';
import { reportMonitoringEvent } from './src/lib/admin-monitoring.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
async function startServer() {
  const app = express();
  app.disable('x-powered-by');
  const port = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;

  // Scoped higher payload limit solely for admin historical dataset CSV/candle uploads
  const datasetJsonParser = express.json({ limit: '25mb' });
  const defaultJsonParser = express.json({ limit: '1mb' });
  const defaultUrlencodedParser = express.urlencoded({ extended: true, limit: '1mb' });

  app.use((req, res, next) => {
    if (req.path.startsWith('/api/admin/backtest/datasets')) {
      return datasetJsonParser(req, res, next);
    }
    return defaultJsonParser(req, res, next);
  });
  app.use(defaultUrlencodedParser);

  // Strict origin-allowlisted CORS & standard HTTP security headers
  app.use((req, res, next) => {
    applyStrictCorsHeaders(req, res, 'GET, POST, OPTIONS, PUT, PATCH, DELETE');
    if (req.method === 'OPTIONS') {
      return res.status(200).end();
    }
    next();
  });

  // API status endpoint
  app.get('/api/health', (req, res) => {
    res.json({ status: 'ok', time: new Date().toISOString() });
  });

  // API handlers
  app.all('/api/admin*', (req, res) => adminHandler(req as any, res as any));
  app.all('/api/backtest/signals*', (req, res) => signalBacktestHandler(req as any, res as any));
  app.all('/api/watcher*', (req, res) => watcherHandler(req as any, res as any));
  app.all('/api/live-rates*', (req, res) => liveRatesHandler(req as any, res as any));
  app.all('/api/cron/market-watcher*', async (req, res) => {
    try {
      const { default: cronHandler } = await import('./api/cron/market-watcher.ts');
      return cronHandler(req as any, res as any);
    } catch (err: any) {
      return res.status(500).json({ success: false, error: sanitizeErrorMessage(err) });
    }
  });
  app.all('/api/performance/snapshot*', (req, res) => performanceSnapshotHandler(req as any, res as any));
  app.all('/api/strategy/summary*', (req, res) => strategySummaryHandler(req as any, res as any));
  app.all('/api/telegram/connect*', (req, res) => telegramConnectionHandler(req as any, res as any));
  app.all('/api/telegram/status*', (req, res) => telegramConnectionHandler(req as any, res as any));
  app.all('/api/telegram/connection*', (req, res) => telegramConnectionHandler(req as any, res as any));
  app.all('/api/telegram/disconnect*', (req, res) => telegramDisconnectHandler(req as any, res as any));
  app.all('/api/telegram/webhook*', (req, res) => telegramWebhookHandler(req as any, res as any));
  app.all('/api/telegram-webhook*', (req, res) => telegramWebhookHandler(req as any, res as any));
  app.all('/api/gemini/keys*', (req, res) => geminiKeysHandler(req as any, res as any));

  if (process.env.NODE_ENV === 'production') {
    app.use(express.static(path.resolve(__dirname, 'dist')));
    app.get('*', (req, res) => {
      res.sendFile(path.resolve(__dirname, 'dist', 'index.html'));
    });
  } else {
    const vite = await createViteServer({
      server: { 
        middlewareMode: true,
        hmr: false
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  process.on('uncaughtException', (err) => {
    const safeErr = sanitizeErrorMessage(err);
    console.error('[Gaks Dev Server Uncaught Exception]:', safeErr);
    void reportMonitoringEvent({
      incidentKey: 'app_infra:uncaught_exception',
      category: 'app_infra',
      service: 'Backend Runtime',
      event: 'Unhandled Backend Exception',
      severity: 'CRITICAL',
      status: safeErr,
      impact: 'An uncaught exception occurred in the Node.js API server.',
      action: 'Inspect server error logs immediately.',
    });
  });
  process.on('unhandledRejection', (reason) => {
    const safeErr = sanitizeErrorMessage(reason);
    console.error('[Gaks Dev Server Unhandled Rejection]:', safeErr);
    void reportMonitoringEvent({
      incidentKey: 'app_infra:unhandled_rejection',
      category: 'app_infra',
      service: 'Backend Runtime',
      event: 'Unhandled Async Rejection',
      severity: 'WARNING',
      status: safeErr,
      impact: 'An unhandled promise rejection occurred on the backend server.',
      action: 'Inspect backend logs for failing async task.',
    });
  });

  const server = app.listen(Number(port), '0.0.0.0', () => {
    console.log(`Server running at http://0.0.0.0:${port}`);
  });

  server.on('error', (err: any) => {
    console.error('[Gaks Server Listen Error]:', sanitizeErrorMessage(err));
  });
}

startServer().catch((err) => {
  console.error('[Gaks Server Start Failed]:', sanitizeErrorMessage(err));
});

