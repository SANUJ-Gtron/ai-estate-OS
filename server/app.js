import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import rateLimit from 'express-rate-limit';
import { query } from './db/pool.js';
import { loadSession } from './middleware/auth.js';
import authRoutes from './routes/auth.js';
import apiRoutes from './routes/api.js';
import publicRoutes from './routes/public.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const FRONTEND_DIST = path.resolve(__dirname, '../frontend/dist');
export const FRONTEND_INDEX = path.join(FRONTEND_DIST, 'index.html');

export function createApp() {
  const app = express();
  app.set('trust proxy', 1);

  app.use(helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:', 'https:'],
        connectSrc: ["'self'"],
        fontSrc: ["'self'", 'data:'],
        objectSrc: ["'none'"],
        frameAncestors: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"]
      }
    }
  }));

  app.use(cookieParser());
  app.use(express.json({
    limit: '1mb',
    verify: (req, _res, buf) => {
      req.rawBody = buf.toString('utf8');
    }
  }));

  app.use('/api', rateLimit({
    windowMs: 60 * 1000,
    limit: 240,
    standardHeaders: true,
    legacyHeaders: false
  }));

  // Health check (public)
  app.get('/api/health', async (_req, res) => {
    try {
      await query('SELECT 1');
      res.json({ ok: true, version: '4.0.0', db: 'connected' });
    } catch (err) {
      res.status(503).json({ ok: false, version: '4.0.0', db: 'disconnected', error: err.message });
    }
  });

  // Public contracts, unsubscribe, payment status, onboarding, webhooks, cron, web chat
  app.use(publicRoutes);

  // Authenticated session routes
  app.use(loadSession);
  app.use('/api/auth', authRoutes);
  app.use('/api', apiRoutes);

  // Return JSON 404 for any unmatched /api route before SPA fallback
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API route not found' });
  });

  // Serve Vite React production assets from frontend/dist
  app.use(express.static(FRONTEND_DIST, { maxAge: '1h', index: false }));

  // Express 4 catch-all SPA fallback for all non-API GET routes
  app.get('*', (req, res, next) => {
    if (
      req.path === '/api' ||
      req.path.startsWith('/api/') ||
      req.path === '/contract' ||
      req.path.startsWith('/contract/') ||
      req.path === '/unsubscribe' ||
      req.path === '/payment-status' ||
      req.path === '/onboarding-ready'
    ) {
      return next();
    }
    if (!fs.existsSync(FRONTEND_INDEX)) {
      return res
        .status(503)
        .type('text/plain')
        .send('Frontend build not found (frontend/dist/index.html missing). Run "npm install && npm run build" in your Render Build Command.');
    }
    res.setHeader('Cache-Control', 'no-cache');
    return res.sendFile(FRONTEND_INDEX);
  });

  // Centralized error handler
  app.use((err, _req, res, _next) => {
    const status = Number(err.status) || 500;
    if (status >= 500) console.error('Unhandled API error:', err);
    res.status(status).json({ error: err.message || 'Internal server error' });
  });

  return app;
}
