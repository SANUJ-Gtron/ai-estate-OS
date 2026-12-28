import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import { promisify } from 'node:util';

const scryptAsync = promisify(crypto.scrypt);

export async function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = await scryptAsync(password, salt, 64);
  return `scrypt$${salt}$${derived.toString('hex')}`;
}

export async function verifyPassword(password, stored) {
  if (!stored || typeof stored !== 'string') return false;
  const parts = stored.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, hex] = parts;
  const derived = await scryptAsync(password, salt, 64);
  const expected = Buffer.from(hex, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

export function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('hex');
}

export function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

export function hmacSha256Hex(secret, payload) {
  return crypto.createHmac('sha256', secret).update(payload).digest('hex');
}

export function timingSafeEqualStr(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  if (ba.length === 0 || ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

export function signUnsubscribeToken(email, secret) {
  const clean = String(email || '').trim().toLowerCase();
  const payload = Buffer.from(clean, 'utf8').toString('base64url');
  const sig = hmacSha256Hex(secret, payload).slice(0, 32);
  return `${payload}.${sig}`;
}

export function verifyUnsubscribeToken(token, secret) {
  if (!token || !token.includes('.')) return null;
  const [payload, sig] = token.split('.');
  const expected = hmacSha256Hex(secret, payload).slice(0, 32);
  if (!timingSafeEqualStr(sig, expected)) return null;
  try {
    const email = Buffer.from(payload, 'base64url').toString('utf8');
    return email.includes('@') ? email : null;
  } catch {
    return null;
  }
}

export function sanitizeText(str, maxLen = 2000) {
  if (str == null) return '';
  return String(str)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim()
    .slice(0, maxLen);
}

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isPrivateIpv4(ip) {
  const parts = ip.split('.').map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true; // 0.0.0.0/8, 10.0.0.0/8, 127.0.0.0/8
  if (a === 169 && b === 254) return true; // link-local / cloud metadata 169.254.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 192 && b === 0 && (parts[2] === 0 || parts[2] === 2)) return true; // IETF protocol / TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmark 198.18.0.0/15
  if (a >= 224) return true; // multicast & reserved 224.0.0.0/4+
  return false;
}

function normalizeIpString(rawIp) {
  let ip = String(rawIp || '').trim().toLowerCase();
  if (ip.startsWith('[') && ip.endsWith(']')) ip = ip.slice(1, -1);
  const zoneIdx = ip.indexOf('%');
  if (zoneIdx !== -1) ip = ip.slice(0, zoneIdx);
  return ip;
}

export function isPrivateOrBlockedIp(rawIp) {
  const ip = normalizeIpString(rawIp);
  if (!ip) return true;

  if (net.isIPv4(ip)) {
    return isPrivateIpv4(ip);
  }

  if (net.isIPv6(ip)) {
    if (ip === '::1' || ip === '::' || /^0(:0)*(:0|:1)?$/.test(ip)) return true;
    // Dotted IPv4-mapped IPv6 e.g. ::ffff:169.254.169.254 or ::ffff:127.0.0.1
    const dottedMapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
    if (dottedMapped) return isPrivateIpv4(dottedMapped[1]);
    // Hex IPv4-mapped IPv6 e.g. ::ffff:a9fe:a9fe or 0:0:0:0:0:ffff:7f00:1
    const hexMapped = ip.match(/^(?:::|(?:0+:){5})ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
    if (hexMapped) {
      const hi = parseInt(hexMapped[1], 16);
      const lo = parseInt(hexMapped[2], 16);
      return isPrivateIpv4(`${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`);
    }
    // IPv4-compatible IPv6 (::127.0.0.1)
    const compatMapped = ip.match(/^::(\d+\.\d+\.\d+\.\d+)$/);
    if (compatMapped) return isPrivateIpv4(compatMapped[1]);

    // ULA (fc00::/7), link-local (fe80::/10), multicast (ff00::/8), 6to4 (2002::/16), Teredo (2001:0000::/32)
    if (/^(fc|fd|fe[89ab]|ff)/i.test(ip)) return true;
    if (/^64:ff9b:/i.test(ip)) return true; // NAT64 well-known prefix
    return false;
  }

  return true;
}

export async function assertSafePublicUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').startsWith('http') ? String(rawUrl) : `https://${rawUrl}`);
  } catch {
    throw new Error('Invalid URL');
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error('Only http/https URLs are permitted');
  }
  const hostname = normalizeIpString(parsed.hostname);
  if (
    !hostname ||
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal') ||
    hostname === 'metadata.google.internal' ||
    hostname === 'metadata'
  ) {
    throw new Error('SSRF protection: blocked internal hostname');
  }
  if (net.isIP(hostname)) {
    if (isPrivateOrBlockedIp(hostname)) {
      throw new Error('SSRF protection: blocked private IP');
    }
    return parsed.toString();
  }
  let records;
  try {
    records = await dns.lookup(hostname, { all: true });
  } catch (err) {
    throw new Error(`SSRF protection: DNS resolution failed for ${hostname} (${err.code || err.message})`);
  }
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error(`SSRF protection: no DNS records for ${hostname}`);
  }
  for (const r of records) {
    if (isPrivateOrBlockedIp(r.address)) {
      throw new Error('SSRF protection: hostname resolved to private IP');
    }
  }
  return parsed.toString();
}
