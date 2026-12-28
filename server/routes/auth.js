import express from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { query, withTransaction } from '../db/pool.js';
import { hashPassword, verifyPassword, randomToken, sha256 } from '../lib/security.js';
import { SESSION_COOKIE, getClientIp, writeAudit, requireCsrfHeader } from '../middleware/auth.js';
import { loadEnv } from '../config/env.js';

const router = express.Router();

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many auth attempts, please try again later.' }
});

const SetupSchema = z.object({
  name: z.string().min(2).max(120),
  email: z.string().email().max(180),
  password: z.string().min(12, 'Password must be at least 12 characters').max(128)
});

const LoginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1)
});

async function createSession(res, user, req) {
  const env = loadEnv();
  const rawToken = randomToken(32);
  const tokenHash = sha256(rawToken);
  const expiresAt = new Date(Date.now() + 7 * 86400000);

  await query(
    `INSERT INTO sessions (user_id, token_hash, ip, user_agent, expires_at)
     VALUES ($1, $2, $3, $4, $5)`,
    [user.id, tokenHash, getClientIp(req), String(req.headers['user-agent'] || '').slice(0, 240), expiresAt]
  );
  // Best-effort cleanup of expired sessions so the sessions table never grows unboundedly
  query(`DELETE FROM sessions WHERE expires_at < NOW()`).catch(() => {});

  res.cookie(SESSION_COOKIE, rawToken, {
    httpOnly: true,
    sameSite: 'lax',
    secure: env.NODE_ENV === 'production',
    expires: expiresAt,
    path: '/'
  });
}

router.get('/status', async (req, res, next) => {
  try {
    const { rows } = await query(`SELECT COUNT(*)::int AS cnt FROM users`);
    res.json({
      setupRequired: (rows[0]?.cnt || 0) === 0,
      user: req.user || null
    });
  } catch (err) {
    next(err);
  }
});

router.post('/setup', authLimiter, requireCsrfHeader, async (req, res, next) => {
  try {
    const parsed = SetupSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid setup data' });
    }
    const { name, email, password } = parsed.data;
    const passwordHash = await hashPassword(password);

    const user = await withTransaction(async (client) => {
      await client.query(`SELECT pg_advisory_xact_lock(420001)`);
      const { rows: existing } = await client.query(`SELECT COUNT(*)::int AS cnt FROM users`);
      if ((existing[0]?.cnt || 0) > 0) {
        const err = new Error('Owner account already exists. Please sign in.');
        err.status = 409;
        throw err;
      }
      const { rows } = await client.query(
        `INSERT INTO users (name, email, password_hash, role)
         VALUES ($1, $2, $3, 'owner')
         RETURNING id, name, email, role`,
        [name.trim(), email.trim().toLowerCase(), passwordHash]
      );
      return rows[0];
    });

    await createSession(res, user, req);
    await writeAudit({ actor: user.email, action: 'auth.setup', entity: 'user', entityId: user.id, ip: getClientIp(req) });
    res.status(201).json({ user });
  } catch (err) {
    next(err);
  }
});

router.post('/login', authLimiter, requireCsrfHeader, async (req, res, next) => {
  try {
    const parsed = LoginSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Valid email and password are required' });
    }
    const email = parsed.data.email.trim().toLowerCase();
    const { rows } = await query(`SELECT id, name, email, role, password_hash FROM users WHERE LOWER(email) = $1 LIMIT 1`, [email]);
    const userRow = rows[0];
    if (!userRow || !(await verifyPassword(parsed.data.password, userRow.password_hash))) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }
    const user = { id: userRow.id, name: userRow.name, email: userRow.email, role: userRow.role };
    await createSession(res, user, req);
    await writeAudit({ actor: user.email, action: 'auth.login', entity: 'user', entityId: user.id, ip: getClientIp(req) });
    res.json({ user });
  } catch (err) {
    next(err);
  }
});

router.post('/logout', requireCsrfHeader, async (req, res, next) => {
  try {
    const raw = req.cookies?.[SESSION_COOKIE];
    if (raw) {
      await query(`DELETE FROM sessions WHERE token_hash = $1`, [sha256(raw)]);
    }
    res.clearCookie(SESSION_COOKIE, { path: '/' });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

export default router;
