import express from 'express';
import { createServer as createViteServer } from 'vite';
import path from 'path';
import { fileURLToPath } from 'url';

import adminHandler from './api/admin.ts';
import watcherHandler from './api/watcher.ts';
import liveRatesHandler from './api/live-rates.ts';
import performanceSnapshotHandler from './api/performance/snapshot.ts';
import strategySummaryHandler from './api/strategy/summary.ts';
import telegramDisconnectHandler from './api/telegram/disconnect.ts';
import telegramWebhookHandler from './api/telegram/webhook.ts';
import signalBacktestHandler from './api/backtest/signals.ts';
import geminiKeysHandler from './api/gemini/keys.ts';
import { sanitizeErrorMessage } from './src/lib/secret-sanitizer.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
async function startServer() {
  const app = express();
  const port = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;

  app.use(express.json({ limit: '50mb' }));
  app.use(express.urlencoded({ extended: true, limit: '50mb' }));

  // Global CORS middleware (skip authenticated endpoints that enforce an explicit origin allowlist)
  app.use((req, res, next) => {
    if (req.path.startsWith('/api/telegram/disconnect') || req.path.startsWith('/api/gemini/keys')) {
      return next();
    }
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS, PUT, PATCH, DELETE');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With');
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
    console.error('[Gaks Dev Server Uncaught Exception]:', sanitizeErrorMessage(err));
  });
  process.on('unhandledRejection', (reason) => {
    console.error('[Gaks Dev Server Unhandled Rejection]:', sanitizeErrorMessage(reason));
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

