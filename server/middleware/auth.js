import { query } from '../db/pool.js';
import { sha256, timingSafeEqualStr } from '../lib/security.js';
import { loadEnv } from '../config/env.js';

export const SESSION_COOKIE = 'reaos_sid';

const ROLE_RANK = { viewer: 1, operator: 2, admin: 3, owner: 4 };

export function getClientIp(req) {
  if (typeof req?.ip === 'string' && req.ip.trim().length > 0) {
    return req.ip.trim().slice(0, 64);
  }
  const fwd = req?.headers?.['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.length > 0) {
    const hops = fwd.split(',').map((s) => s.trim()).filter(Boolean);
    return String(hops[hops.length - 1] || '').slice(0, 64);
  }
  return String(req?.socket?.remoteAddress || '').slice(0, 64);
}

export async function writeAudit({ actor = 'system', action, entity = '', entityId = '', detail = {}, ip = '' }) {
  try {
    await query(
      `INSERT INTO audit_logs (actor, action, entity, entity_id, detail, ip)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6)`,
      [String(actor), String(action), String(entity), String(entityId || ''), JSON.stringify(detail || {}), String(ip || '')]
    );
  } catch (err) {
    console.error('Audit log insert failed:', err.message);
  }
}

export function requireCsrfHeader(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  if (req.headers['x-requested-with'] !== 'reaos') {
    return res.status(403).json({ error: 'Missing required X-Requested-With: reaos header' });
  }
  return next();
}

export async function loadSession(req, _res, next) {
  req.user = null;
  const raw = req.cookies?.[SESSION_COOKIE];
  if (!raw) return next();
  try {
    const tokenHash = sha256(raw);
    const { rows } = await query(
      `SELECT u.id, u.name, u.email, u.role
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = $1 AND s.expires_at > NOW()
       LIMIT 1`,
      [tokenHash]
    );
    if (rows[0]) req.user = rows[0];
  } catch (err) {
    console.error('Session lookup failed:', err.message);
  }
  return next();
}

export function requireAuth(minRole = 'viewer') {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    const have = ROLE_RANK[req.user.role] || 0;
    const need = ROLE_RANK[minRole] || 1;
    if (have < need) {
      return res.status(403).json({ error: `Insufficient permissions (${minRole} required)` });
    }
    return next();
  };
}

export function requireCronSecret(req, res, next) {
  const env = loadEnv();
  const auth = String(req.headers.authorization || '');
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : String(req.headers['x-cron-secret'] || '');
  if (!timingSafeEqualStr(token, env.CRON_SECRET)) {
    return res.status(401).json({ error: 'Invalid cron secret' });
  }
  return next();
}
