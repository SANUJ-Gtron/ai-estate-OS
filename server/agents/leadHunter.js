import dns from 'node:dns/promises';
import { query } from '../db/pool.js';
import { assertSafePublicUrl, sanitizeText } from '../lib/security.js';
import { isOptedOut } from '../services/compliance.js';

// ---------------------------------------------------------------------------
// Overpass configuration
// ---------------------------------------------------------------------------

// `pool` groups endpoints that share ONE backend and therefore ONE rate-limit quota.
// overpass.kumi.systems currently announces itself as overpass.private.coffee
// (see https://overpass.kumi.systems/api/status), so hitting it right after a 429
// from private.coffee just burns the same quota again. Cooldowns are applied per pool.
const DEFAULT_OVERPASS_MIRRORS = [
  { url: 'https://overpass-api.de/api/interpreter', pool: 'overpass-api.de' },
  { url: 'https://overpass.private.coffee/api/interpreter', pool: 'private.coffee' },
  { url: 'https://overpass.kumi.systems/api/interpreter', pool: 'private.coffee' }
];

function getOverpassUserAgent() {
  const contact = (process.env.OVERPASS_CONTACT_EMAIL || process.env.SMTP_FROM_EMAIL || '').trim();
  return contact
    ? `RealEstateAcquisitionOS/4.0 (contact: ${contact})`
    : 'RealEstateAcquisitionOS/4.0 (+https://github.com/SANUJ-Gtron/ai-estate-OS)';
}
// Server-side query timeout (seconds) embedded in the Overpass QL.
const OVERPASS_SERVER_TIMEOUT_S = 25;
// Client timeout MUST exceed the server timeout. If the client gives up first, Overpass keeps
// running the abandoned query and still charges it to our IP's slot quota, which causes 429s.
const OVERPASS_CLIENT_TIMEOUT_MS = (OVERPASS_SERVER_TIMEOUT_S + 7) * 1000;
// Minimum spacing between any two Overpass requests from this process.
const OVERPASS_MIN_INTERVAL_MS = 2000;
// Exponential backoff parameters for mirror-pool cooldowns.
const OVERPASS_BACKOFF_BASE_MS = 4000;
const OVERPASS_BACKOFF_MAX_MS = 60000;
// Cooldown applied to a mirror that answers with a non-retryable error (403/404/...).
const OVERPASS_BROKEN_MIRROR_COOLDOWN_MS = 10 * 60 * 1000;
const OVERPASS_MAX_ROUNDS = 6;
const OVERPASS_DEFAULT_TOTAL_BUDGET_MS = 90000;
// Identical discovery queries within this window are served from memory.
const OVERPASS_CACHE_TTL_MS = 30 * 60 * 1000;
const OVERPASS_CACHE_MAX_ENTRIES = 200;

// Website enrichment configuration
const WEBSITE_USER_AGENT = 'RealEstateAcquisitionOS/4.0 (+public-audit)';
const WEBSITE_TIMEOUT_MS = 7000;
const WEBSITE_RETRIES = 2;
const WEBSITE_TOTAL_BUDGET_MS = 20000;
const WEBSITE_MIN_INTERVAL_PER_HOST_MS = 1000;
const WEBSITE_MAX_CONCURRENT = 4;

// DNS MX configuration
const MX_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const MX_CACHE_MAX_ENTRIES = 2000;
const MX_TRANSIENT_CODES = new Set(['ETIMEOUT', 'ESERVFAIL', 'ECONNREFUSED', 'ECONNRESET', 'EAI_AGAIN', 'ETIMEDOUT']);

// HTTP statuses that indicate a temporary condition worth retrying.
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

const COUNTRY_DEFAULT_LANG = {
  IN: 'en', US: 'en', GB: 'en', AU: 'en', CA: 'en', SG: 'en', NZ: 'en', ZA: 'en', IE: 'en', PH: 'en', MY: 'en',
  AE: 'en', SA: 'ar', DE: 'de', CH: 'de', FR: 'fr', ES: 'es', MX: 'es', BR: 'pt', NL: 'en'
};

// ---------------------------------------------------------------------------
// Generic resilience helpers: errors, backoff, rate limiting, retrying fetch
// ---------------------------------------------------------------------------

export class HttpError extends Error {
  constructor(message, { status = 0, retryAfterMs = null, retryable = false, url = '' } = {}) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.retryAfterMs = retryAfterMs;
    this.retryable = retryable;
    this.url = url;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));

/**
 * Parses an HTTP Retry-After header (delta-seconds or HTTP-date) into milliseconds.
 * Returns null when absent or unparseable.
 */
export function parseRetryAfter(value, now = Date.now()) {
  if (value == null) return null;
  const raw = String(value).trim();
  if (!raw) return null;
  if (/^\d+(\.\d+)?$/.test(raw)) return Math.round(Number(raw) * 1000);
  const date = Date.parse(raw);
  if (!Number.isNaN(date)) return Math.max(0, date - now);
  return null;
}

/**
 * Exponential backoff with "equal jitter": the delay for attempt n is uniformly distributed in
 * [step/2, step] where step = min(maxDelayMs, baseDelayMs * 2^n). Jitter prevents several workers
 * from retrying in lock-step. A server-provided Retry-After is treated as a lower bound.
 */
export function computeBackoffDelay(attempt, { baseDelayMs = 1000, maxDelayMs = 30000, retryAfterMs = null, random = Math.random } = {}) {
  const step = Math.min(maxDelayMs, baseDelayMs * 2 ** Math.max(0, attempt));
  const jittered = Math.round(step / 2 + random() * (step / 2));
  if (retryAfterMs != null && Number.isFinite(retryAfterMs)) return Math.max(retryAfterMs, jittered);
  return jittered;
}

/**
 * Concurrency + minimum-interval limiter. Every call to schedule() waits until fewer than
 * `maxConcurrent` tasks are running AND at least `minIntervalMs` has passed since the previous
 * task started. pause(ms) pushes the next start time out (used after a 429 / Retry-After).
 */
export class RateLimiter {
  constructor({ maxConcurrent = 1, minIntervalMs = 0 } = {}) {
    this.maxConcurrent = Math.max(1, maxConcurrent);
    this.minIntervalMs = Math.max(0, minIntervalMs);
    this.active = 0;
    this.queue = [];
    this.nextStartAt = 0;
    this.timer = null;
  }

  get idle() {
    return this.active === 0 && this.queue.length === 0;
  }

  async schedule(task) {
    await new Promise((resolve) => {
      this.queue.push(resolve);
      this.#drain();
    });
    try {
      return await task();
    } finally {
      this.active -= 1;
      this.#drain();
    }
  }

  pause(ms) {
    if (!(ms > 0)) return;
    this.nextStartAt = Math.max(this.nextStartAt, Date.now() + ms);
  }

  #drain() {
    while (this.active < this.maxConcurrent && this.queue.length > 0) {
      const now = Date.now();
      const wait = this.nextStartAt - now;
      if (wait > 0) {
        if (!this.timer) {
          this.timer = setTimeout(() => {
            this.timer = null;
            this.#drain();
          }, wait);
        }
        return;
      }
      this.active += 1;
      this.nextStartAt = now + this.minIntervalMs;
      const resolve = this.queue.shift();
      resolve();
    }
  }
}

/** One RateLimiter per key (e.g. per hostname), with pruning of idle entries. */
class KeyedRateLimiter {
  constructor(options, maxEntries = 500) {
    this.options = options;
    this.maxEntries = maxEntries;
    this.limiters = new Map();
  }

  get(key) {
    let limiter = this.limiters.get(key);
    if (!limiter) {
      if (this.limiters.size >= this.maxEntries) {
        for (const [k, l] of this.limiters) {
          if (l.idle) this.limiters.delete(k);
        }
      }
      limiter = new RateLimiter(this.options);
      this.limiters.set(key, limiter);
    }
    return limiter;
  }

  clear() {
    this.limiters.clear();
  }
}

function describeError(err) {
  if (!err) return 'unknown error';
  if (err instanceof HttpError) return err.message;
  if (err.name === 'TimeoutError' || err.name === 'AbortError') return 'request timed out';
  const cause = err.cause && (err.cause.code || err.cause.message);
  return cause ? `${err.message} (${cause})` : err.message || String(err);
}

async function discardBody(res) {
  try {
    await res.body?.cancel();
  } catch {
    // ignore: we only want to free the socket
  }
}

/**
 * fetch() with timeouts, rate limiting and exponential-backoff retries.
 *
 * - Retries network errors, timeouts and RETRYABLE_STATUS responses (incl. 429).
 * - Honors Retry-After, and pauses the shared limiter so other callers also back off.
 * - Non-retryable responses (e.g. 3xx with redirect:'manual', 400, 404) are returned as-is.
 * - `validate(res, body)` may throw; an error with `retryable: true` triggers another attempt.
 * - Never sleeps past `deadline` (epoch ms); gives up early instead.
 *
 * Resolves to { res, body, data } where body is the response text and data is validate()'s result.
 */
export async function fetchWithRetry(url, init = {}, {
  retries = 3,
  baseDelayMs = 1000,
  maxDelayMs = 30000,
  timeoutMs = 15000,
  limiter = null,
  deadline = Infinity,
  maxBodyChars = Infinity,
  validate = null,
  label = url
} = {}) {
  let lastError = null;

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const attemptOnce = async () => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        const budgetErr = new HttpError(`${label}: time budget exhausted`, { retryable: false, url });
        budgetErr.budgetExhausted = true;
        throw budgetErr;
      }
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(Math.min(timeoutMs, remaining)) });

      if (RETRYABLE_STATUS.has(res.status)) {
        const retryAfterMs = parseRetryAfter(res.headers.get('retry-after'));
        await discardBody(res);
        throw new HttpError(`${label} returned HTTP ${res.status}`, { status: res.status, retryAfterMs, retryable: true, url });
      }

      const text = await res.text();
      const body = Number.isFinite(maxBodyChars) ? text.slice(0, maxBodyChars) : text;
      const data = validate ? await validate(res, body) : undefined;
      return { res, body, data };
    };

    try {
      // The body is read inside the limiter slot so slow downloads count against concurrency.
      return limiter ? await limiter.schedule(attemptOnce) : await attemptOnce();
    } catch (err) {
      lastError = err;
      const isHttpError = err instanceof HttpError;
      // Plain thrown errors from fetch() are network failures/timeouts -> retryable.
      const retryable = isHttpError ? err.retryable : true;
      if (!retryable || attempt === retries) break;

      const delay = computeBackoffDelay(attempt, {
        baseDelayMs,
        maxDelayMs,
        retryAfterMs: isHttpError ? err.retryAfterMs : null
      });
      if (Date.now() + delay >= deadline) break;
      if (isHttpError && err.status === 429 && limiter) limiter.pause(delay);

      console.warn(`[leadHunter] ${label} attempt ${attempt + 1}/${retries + 1} failed: ${describeError(err)}. Retrying in ${delay}ms.`);
      await sleep(delay);
    }
  }

  if (lastError instanceof HttpError) throw lastError;
  throw new HttpError(`${label} failed: ${describeError(lastError)}`, { retryable: true, url });
}

// ---------------------------------------------------------------------------
// Module-level limiter / cache state (shared across agent runs in this process)
// ---------------------------------------------------------------------------

const overpassLimiter = new RateLimiter({ maxConcurrent: 1, minIntervalMs: OVERPASS_MIN_INTERVAL_MS });
const overpassPoolCooldownUntil = new Map(); // pool -> epoch ms before which the pool is skipped
const overpassCache = new Map(); // cacheKey -> { expiresAt, elements }
const overpassInflight = new Map(); // cacheKey -> Promise<elements>

const websiteGlobalLimiter = new RateLimiter({ maxConcurrent: WEBSITE_MAX_CONCURRENT, minIntervalMs: 0 });
const websiteHostLimiters = new KeyedRateLimiter({ maxConcurrent: 1, minIntervalMs: WEBSITE_MIN_INTERVAL_PER_HOST_MS });

const mxCache = new Map(); // domain -> { expiresAt, value }

/** Clears caches, cooldowns and limiters. Intended for tests. */
export function resetLeadHunterState() {
  overpassPoolCooldownUntil.clear();
  overpassCache.clear();
  overpassInflight.clear();
  overpassLimiter.nextStartAt = 0;
  websiteHostLimiters.clear();
  mxCache.clear();
}

function setBoundedCache(map, key, value, maxEntries) {
  if (map.size >= maxEntries) {
    const now = Date.now();
    for (const [k, v] of map) {
      if (v.expiresAt <= now) map.delete(k);
    }
    while (map.size >= maxEntries) map.delete(map.keys().next().value);
  }
  map.set(key, value);
}

function getOverpassMirrors() {
  const fromEnv = String(process.env.OVERPASS_MIRRORS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (fromEnv.length === 0) return DEFAULT_OVERPASS_MIRRORS;
  return fromEnv.map((url) => {
    let pool = url;
    try {
      pool = new URL(url).hostname;
    } catch {
      // keep raw string as pool key
    }
    return { url, pool };
  });
}

function getOverpassBudgetMs() {
  const fromEnv = Number(process.env.OVERPASS_TOTAL_BUDGET_MS);
  return Number.isFinite(fromEnv) && fromEnv > 0 ? fromEnv : OVERPASS_DEFAULT_TOTAL_BUDGET_MS;
}

function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return String(url);
  }
}

// ---------------------------------------------------------------------------
// Enrichment
// ---------------------------------------------------------------------------

async function resolveMxWithRetry(domain, attempts = 2) {
  let lastErr = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const mx = await dns.resolveMx(domain);
      return { value: Array.isArray(mx) && mx.length > 0, transient: false };
    } catch (err) {
      lastErr = err;
      if (!MX_TRANSIENT_CODES.has(err?.code)) {
        // ENOTFOUND / ENODATA etc. are definitive answers: no MX records.
        return { value: false, transient: false };
      }
      if (attempt < attempts - 1) await sleep(computeBackoffDelay(attempt, { baseDelayMs: 300, maxDelayMs: 2000 }));
    }
  }
  console.warn(`[leadHunter] MX lookup for ${domain} failed transiently: ${lastErr?.code || lastErr?.message}`);
  return { value: false, transient: true };
}

export async function checkEmailMx(emailOrDomain) {
  const domain = (String(emailOrDomain || '').includes('@')
    ? String(emailOrDomain).split('@')[1]
    : String(emailOrDomain || '').replace(/^https?:\/\//, '').split('/')[0]
  ).trim().toLowerCase();
  if (!domain || !domain.includes('.')) return false;

  const cached = mxCache.get(domain);
  if (cached && cached.expiresAt > Date.now()) return cached.value;

  try {
    const { value, transient } = await resolveMxWithRetry(domain);
    // Do not cache transient failures, so a later run can get the real answer.
    if (!transient) setBoundedCache(mxCache, domain, { expiresAt: Date.now() + MX_CACHE_TTL_MS, value }, MX_CACHE_MAX_ENTRIES);
    return value;
  } catch {
    return false;
  }
}

const JUNK_EMAIL_RE = /\.(png|jpg|jpeg|svg|webp|gif|css|js|woff2?|ttf|ico)$|^(no-?reply|donotreply|mailer-daemon|postmaster|abuse|privacy|gdpr|dpo|webmaster|hostmaster|root|admin@wordpress|wordpress@)|example\.(com|org|net)|wixpress|sentry|cloudflare|googletagmanager|schema\.org|w3\.org|yourdomain\./i;
const PREFERRED_LOCAL_RE = /^(founder|ceo|director|owner|partner|hello|sales|enquiries|inquiries|enquiry|inquiry|contact|info|office|team|broker|lettings|property)/i;

function rootDomainOf(hostname) {
  const parts = String(hostname || '').toLowerCase().replace(/^www\./, '').split('.').filter(Boolean);
  if (parts.length <= 2) return parts.join('.');
  const lastTwo = parts.slice(-2).join('.');
  if (/^(co|com|org|net|gov|edu)\.[a-z]{2}$/.test(lastTwo) && parts.length >= 3) {
    return parts.slice(-3).join('.');
  }
  return lastTwo;
}

export function extractPublicEmails(rawHtml, siteHostname = '') {
  const text = String(rawHtml || '');
  if (!text) return [];

  // Decode common HTML entities and [at] / (at) obfuscation found on real-estate agency contact pages
  const decoded = text
    .replace(/&#0*64;|&#x0*40;|&commat;/gi, '@')
    .replace(/&#0*46;|&#x0*2e;/gi, '.')
    .replace(/([a-zA-Z0-9._%+-]+)\s*(?:\[\s*at\s*\]|\(\s*at\s*\)|\s+at\s+)\s*([a-zA-Z0-9.-]+)\s*(?:\[\s*dot\s*\]|\(\s*dot\s*\)|\.)\s*([a-zA-Z]{2,})/gi, '$1@$2.$3');

  const candidates = new Set();

  // 1. JSON-LD Schema.org "email" fields (very common on brokerage sites)
  const ldRe = /"email"\s*:\s*"([^"]{5,160})"/gi;
  let m;
  while ((m = ldRe.exec(decoded)) !== null) {
    const clean = m[1].replace(/^mailto:/i, '').trim().toLowerCase();
    if (/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(clean)) candidates.add(clean);
  }

  // 2. mailto: links
  const mailtoRe = /mailto:([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/gi;
  while ((m = mailtoRe.exec(decoded)) !== null) {
    candidates.add(m[1].trim().toLowerCase());
  }

  // 3. Plaintext / decoded addresses
  const rawMatches = decoded.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) || [];
  for (const raw of rawMatches) {
    candidates.add(raw.trim().toLowerCase());
  }

  const filtered = [...candidates].filter((e) => !JUNK_EMAIL_RE.test(e) && e.length <= 120);
  const siteRoot = rootDomainOf(siteHostname);

  filtered.sort((a, b) => {
    const scoreEmail = (email) => {
      const [local, dom] = email.split('@');
      let s = 0;
      if (siteRoot && dom && rootDomainOf(dom) === siteRoot) s += 10;
      if (PREFERRED_LOCAL_RE.test(local)) s += 4;
      if (/^(gmail|outlook|hotmail|yahoo)\./.test(dom)) s -= 1;
      return s;
    };
    return scoreEmail(b) - scoreEmail(a);
  });

  return filtered;
}

function extractContactPageUrls(rawHtml, baseUrl) {
  const base = new URL(baseUrl);
  const found = [];
  const seen = new Set([base.toString()]);
  const linkRe = /href=["']([^"'#]+)["']/gi;
  let match;
  while ((match = linkRe.exec(rawHtml)) !== null) {
    const href = match[1].trim();
    if (!href || /^(mailto:|tel:|javascript:)/i.test(href)) continue;
    try {
      const resolved = new URL(href, base);
      if (resolved.hostname !== base.hostname) continue;
      if (/\/(contact|contact-us|contactus|get-in-touch|reach-us|enquiry|enquiries|about|about-us|team|our-team|agents|brokers|office|offices)\/?$/i.test(resolved.pathname)) {
        const str = resolved.toString();
        if (!seen.has(str)) {
          seen.add(str);
          found.push(str);
        }
      }
    } catch {
      // ignore malformed href
    }
  }
  // Prioritize /contact links over /about or /team, max 2 subpages
  found.sort((a, b) => (/contact|enquir/i.test(b) ? 1 : 0) - (/contact|enquir/i.test(a) ? 1 : 0));
  if (found.length === 0) {
    const fallback = new URL('/contact', base).toString();
    if (!seen.has(fallback)) found.push(fallback);
  }
  return found.slice(0, 2);
}

export async function inspectWebsite(websiteUrl) {
  if (!websiteUrl) {
    return { reachable: false, techStack: [], techGaps: ['no_website'], extractedEmail: '', sizeSignal: 'small', bonus: 20 };
  }
  try {
    let currentUrl = await assertSafePublicUrl(websiteUrl);
    let res = null;
    let rawHtml = '';
    const deadline = Date.now() + WEBSITE_TOTAL_BUDGET_MS;

    // Follow up to 3 redirects safely, validating every hop against SSRF rules
    for (let hop = 0; hop <= 3; hop += 1) {
      const host = hostOf(currentUrl);
      const hostLimiter = websiteHostLimiters.get(host);
      const out = await websiteGlobalLimiter.schedule(() => fetchWithRetry(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        headers: { 'User-Agent': WEBSITE_USER_AGENT }
      }, {
        retries: WEBSITE_RETRIES,
        baseDelayMs: 1000,
        maxDelayMs: 8000,
        timeoutMs: WEBSITE_TIMEOUT_MS,
        limiter: hostLimiter,
        deadline,
        maxBodyChars: 120000,
        label: host
      }));
      res = out.res;
      rawHtml = out.body;

      if (res.status >= 300 && res.status < 400 && hop < 3) {
        const loc = res.headers.get('location');
        if (loc) {
          const nextResolved = new URL(loc, currentUrl).toString();
          currentUrl = await assertSafePublicUrl(nextResolved);
          continue;
        }
      }
      break;
    }
    const html = rawHtml.toLowerCase();
    const currentHost = hostOf(currentUrl);

    const techStack = [];
    const techGaps = [];

    if (/hubspot|salesforce|zoho|pipedrive|followupboss|kvcore|chime|bitrix24/i.test(html)) techStack.push('crm');
    else techGaps.push('no_crm');

    if (/intercom|tawk\.to|tidio|drift|crisp|livechat|zendesk|freshchat/i.test(html)) techStack.push('live_chat');
    else techGaps.push('no_chat');

    if (/wa\.me|api\.whatsapp\.com|whatsapp/i.test(html)) techStack.push('whatsapp_widget');
    else techGaps.push('no_whatsapp');

    if (/calendly|cal\.com|acuity|schedule a viewing|book a call/i.test(html)) techStack.push('booking');
    else techGaps.push('no_booking');

    if (/wp-content|wordpress/i.test(html)) techStack.push('wordpress');
    if (/shopify|webflow|wix\.com|squarespace|next\/static/i.test(html)) techStack.push('modern_web');

    // Deep public email extraction from homepage; if absent, inspect up to 2 same-origin /contact /about subpages
    let extractedEmail = extractPublicEmails(rawHtml, currentHost)[0] || '';
    if (!extractedEmail && res?.ok && Date.now() + 2500 < deadline) {
      const contactUrls = extractContactPageUrls(rawHtml, currentUrl);
      for (const contactUrl of contactUrls) {
        if (extractedEmail || Date.now() + 2000 >= deadline) break;
        try {
          const safeContactUrl = await assertSafePublicUrl(contactUrl);
          const host = hostOf(safeContactUrl);
          const hostLimiter = websiteHostLimiters.get(host);
          const contactOut = await websiteGlobalLimiter.schedule(() => fetchWithRetry(safeContactUrl, {
            method: 'GET',
            redirect: 'manual',
            headers: { 'User-Agent': WEBSITE_USER_AGENT }
          }, {
            retries: 0,
            timeoutMs: Math.min(4500, WEBSITE_TIMEOUT_MS),
            limiter: hostLimiter,
            deadline,
            maxBodyChars: 100000,
            label: host
          }));
          if (contactOut.res.ok) {
            extractedEmail = extractPublicEmails(contactOut.body, currentHost)[0] || '';
          }
        } catch {
          // best-effort contact subpage lookup
        }
      }
    }

    // Estimated size signal from listing/office keywords
    const listingHits = (html.match(/listing|property|villa|apartment|penthouse|commercial|broker|agent/g) || []).length;
    const sizeSignal = listingHits >= 25 ? 'large' : listingHits >= 8 ? 'mid' : 'small';

    return {
      reachable: res.ok,
      techStack,
      techGaps,
      extractedEmail,
      sizeSignal,
      bonus: Math.min(35, techGaps.length * 9)
    };
  } catch (err) {
    if (err instanceof HttpError && err.status === 429) {
      console.warn(`[leadHunter] Website audit rate-limited for ${websiteUrl}: ${err.message}`);
    }
    return { reachable: false, techStack: [], techGaps: ['website_unreachable'], extractedEmail: '', sizeSignal: null, bonus: 10 };
  }
}

export function computeLeadScore({ email, phone, website, mxValid, techGaps = [], sizeSignal }) {
  let score = 25;
  if (email) score += 25;
  if (phone) score += 10;
  if (website) score += 5;
  if (mxValid) score += 10;
  score += Math.min(25, techGaps.length * 7);
  if (sizeSignal === 'large') score += 10;
  else if (sizeSignal === 'mid') score += 5;
  return Math.min(100, Math.max(0, score));
}

// ---------------------------------------------------------------------------
// OpenStreetMap / Overpass discovery
// ---------------------------------------------------------------------------

/**
 * Validates an Overpass response body. Overpass sometimes answers HTTP 200 with an HTML/XML
 * error page or with a JSON "remark" describing a timeout / rate limit; those are retryable.
 */
function validateOverpassResponse(res, body) {
  const url = res.url || '';
  if (!res.ok) {
    // Non-retryable status (RETRYABLE_STATUS is handled inside fetchWithRetry).
    throw new HttpError(`${hostOf(url)} returned HTTP ${res.status}`, { status: res.status, retryable: false, url });
  }
  let data;
  try {
    data = JSON.parse(body);
  } catch {
    const rateLimited = /rate_limited|too many requests/i.test(body);
    throw new HttpError(`${hostOf(url)} returned a non-JSON response${rateLimited ? ' (rate limited)' : ''}`, {
      status: rateLimited ? 429 : res.status,
      retryable: true,
      url
    });
  }
  const elements = Array.isArray(data?.elements) ? data.elements : [];
  const remark = typeof data?.remark === 'string' ? data.remark : '';
  if (elements.length === 0 && /rate_limited|timed out|timeout|out of memory|dispatcher/i.test(remark)) {
    throw new HttpError(`${hostOf(url)} reported: ${remark.slice(0, 160)}`, {
      status: /rate_limited/i.test(remark) ? 429 : 504,
      retryable: true,
      url
    });
  }
  return elements;
}

/**
 * Runs an Overpass query across mirror pools with exponential backoff.
 * Each round tries every pool that is not cooling down; a failing pool is cooled down for
 * max(Retry-After, exponential backoff). When every pool is cooling down we sleep until the
 * earliest one is available again, bounded by the total time budget.
 */
async function fetchOverpassElements(queryText) {
  const mirrors = getOverpassMirrors();
  const deadline = Date.now() + getOverpassBudgetMs();
  const failures = [];
  let lastStatus = 0;

  for (let round = 0; round < OVERPASS_MAX_ROUNDS && Date.now() < deadline; round += 1) {
    for (const mirror of mirrors) {
      if ((overpassPoolCooldownUntil.get(mirror.pool) || 0) > Date.now()) continue;
      if (Date.now() >= deadline) break;
      try {
        const { data: elements } = await fetchWithRetry(mirror.url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'User-Agent': getOverpassUserAgent(),
            'Accept': 'application/json'
          },
          body: `data=${encodeURIComponent(queryText)}`
        }, {
          retries: 0, // backoff is handled per pool below so we can fail over between mirrors
          timeoutMs: OVERPASS_CLIENT_TIMEOUT_MS,
          limiter: overpassLimiter,
          deadline,
          validate: validateOverpassResponse,
          label: hostOf(mirror.url)
        });
        overpassPoolCooldownUntil.delete(mirror.pool);
        return elements;
      } catch (err) {
        // Out of time: not the mirror's fault, so don't cool it down; just stop.
        if (err?.budgetExhausted) break;

        const status = err instanceof HttpError ? err.status : 0;
        if (status) lastStatus = status;
        failures.push(`${hostOf(mirror.url)}: ${describeError(err)}`);

        // 400 = malformed query; every mirror will reject it the same way.
        if (status === 400) {
          throw new Error(`OpenStreetMap discovery failed: Overpass rejected the query (HTTP 400). ${describeError(err)}`);
        }

        const retryable = err instanceof HttpError ? err.retryable : true;
        const cooldownMs = retryable
          ? Math.max(1000, computeBackoffDelay(round, {
            baseDelayMs: OVERPASS_BACKOFF_BASE_MS,
            maxDelayMs: OVERPASS_BACKOFF_MAX_MS,
            retryAfterMs: err?.retryAfterMs ?? null
          }))
          : OVERPASS_BROKEN_MIRROR_COOLDOWN_MS;
        // Cool down only this pool; other (independent) pools stay available for failover.
        overpassPoolCooldownUntil.set(mirror.pool, Date.now() + cooldownMs);
        console.warn(`[leadHunter] Overpass ${hostOf(mirror.url)} failed (round ${round + 1}): ${describeError(err)}. Pool "${mirror.pool}" cooling down ${cooldownMs}ms.`);
      }
    }

    // Every pool is cooling down: wait for the earliest one, unless that overshoots the budget.
    const nextAvailableAt = Math.min(...mirrors.map((m) => overpassPoolCooldownUntil.get(m.pool) || 0));
    const waitMs = nextAvailableAt - Date.now();
    if (waitMs > 0) {
      if (Date.now() + waitMs >= deadline) break;
      await sleep(waitMs);
    }
  }

  const hint = lastStatus === 429
    ? 'Overpass rate limit reached; the agent will back off automatically, try again in a few minutes'
    : 'Overpass mirrors are busy or unreachable';
  const err = new Error(`OpenStreetMap discovery failed across mirrors (${hint}): ${failures.slice(-6).join('; ') || 'network unavailable'}`);
  err.status = lastStatus === 429 ? 429 : 503;
  throw err;
}

export async function discoverFromOsm({ city = 'Mumbai', country = 'IN', limit = 15 }) {
  const safeLimit = Math.min(Math.max(1, Number(limit) || 15), 50);
  const cleanCity = sanitizeText(city, 80).replace(/["\\]/g, '');
  const countryCode = String(country || 'IN').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 2) || 'IN';
  // Scope to ISO3166-1 country + match localized `name` OR English `name:en` (e.g. Dubai/دبي, Munich/München)
  const queryText = `
    [out:json][timeout:${OVERPASS_SERVER_TIMEOUT_S}];
    area["ISO3166-1"="${countryCode}"][admin_level=2]->.countryArea;
    (
      area["name"="${cleanCity}"](area.countryArea);
      area["name:en"="${cleanCity}"](area.countryArea);
    )->.searchArea;
    (
      node["office"="estate_agent"](area.searchArea);
      way["office"="estate_agent"](area.searchArea);
      node["shop"="estate_agent"](area.searchArea);
      way["shop"="estate_agent"](area.searchArea);
      node["office"="property_management"](area.searchArea);
      way["office"="property_management"](area.searchArea);
    );
    out center ${safeLimit};
  `;

  // Cache + single-flight keyed by country + city + limit
  const cacheKey = `${countryCode}|${cleanCity.toLowerCase()}|${safeLimit}`;
  let elements;
  const cached = overpassCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    elements = cached.elements;
  } else {
    let pending = overpassInflight.get(cacheKey);
    if (!pending) {
      pending = fetchOverpassElements(queryText)
        .then((result) => {
          setBoundedCache(overpassCache, cacheKey, { expiresAt: Date.now() + OVERPASS_CACHE_TTL_MS, elements: result }, OVERPASS_CACHE_MAX_ENTRIES);
          return result;
        })
        .finally(() => overpassInflight.delete(cacheKey));
      overpassInflight.set(cacheKey, pending);
    }
    elements = await pending;
  }

  return elements
    .filter((el) => el && el.tags && el.tags.name)
    .map((el) => ({
      company: sanitizeText(el.tags.name, 160),
      name: sanitizeText(el.tags['contact:person'] || '', 120),
      email: sanitizeText(el.tags['contact:email'] || el.tags.email || '', 180).toLowerCase(),
      phone: sanitizeText(el.tags['contact:phone'] || el.tags.phone || '', 60),
      website: sanitizeText(el.tags['contact:website'] || el.tags.website || '', 240),
      city: cleanCity,
      country: countryCode,
      source: 'osm_overpass'
    }));
}

// ---------------------------------------------------------------------------
// Secondary Discovery: Google Places API (New) + CSV Parser
// ---------------------------------------------------------------------------

export async function discoverFromGooglePlaces({ city = 'Mumbai', country = 'IN', limit = 15 }) {
  const apiKey = String(process.env.GOOGLE_PLACES_API_KEY || '').trim();
  if (!apiKey) {
    throw new Error('GOOGLE_PLACES_API_KEY is not configured');
  }
  const safeLimit = Math.min(Math.max(1, Number(limit) || 15), 20);
  const cleanCity = sanitizeText(city, 80);
  const countryCode = String(country || 'IN').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 2) || 'IN';

  const { body } = await fetchWithRetry('https://places.googleapis.com/v1/places:searchText', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Goog-Api-Key': apiKey,
      'X-Goog-FieldMask': 'places.displayName,places.websiteUri,places.internationalPhoneNumber,places.nationalPhoneNumber'
    },
    body: JSON.stringify({
      textQuery: `real estate agency in ${cleanCity}`,
      regionCode: countryCode,
      pageSize: safeLimit
    })
  }, {
    retries: 2,
    baseDelayMs: 1000,
    maxDelayMs: 10000,
    timeoutMs: 12000,
    label: 'google-places'
  });

  const data = JSON.parse(body || '{}');
  const places = Array.isArray(data.places) ? data.places : [];
  return places
    .filter((p) => p?.displayName?.text)
    .map((p) => ({
      company: sanitizeText(p.displayName.text, 160),
      name: '',
      email: '',
      phone: sanitizeText(p.internationalPhoneNumber || p.nationalPhoneNumber || '', 60),
      website: sanitizeText(p.websiteUri || '', 240),
      city: cleanCity,
      country: countryCode,
      source: 'google_places'
    }));
}

function splitCsvLine(line) {
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

export function parseLeadsCsv(csvText, { defaultCountry = 'IN', defaultCity = '' } = {}) {
  const lines = String(csvText || '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 2) return [];

  const headers = splitCsvLine(lines[0]).map((h) => h.toLowerCase().replace(/[^a-z0-9]/g, ''));
  const idxOf = (...names) => headers.findIndex((h) => names.includes(h));
  const iCompany = idxOf('company', 'agency', 'business', 'organization', 'brokerage');
  const iName = idxOf('name', 'contact', 'contactname', 'person');
  const iEmail = idxOf('email', 'workemail', 'mail');
  const iPhone = idxOf('phone', 'mobile', 'whatsapp', 'tel');
  const iWebsite = idxOf('website', 'url', 'domain', 'site');
  const iCountry = idxOf('country', 'countrycode', 'market');
  const iCity = idxOf('city', 'location');
  const iNotes = idxOf('notes', 'note');

  if (iCompany === -1) return [];

  const results = [];
  for (const line of lines.slice(1, 501)) {
    const cols = splitCsvLine(line);
    const company = sanitizeText(cols[iCompany] || '', 160);
    if (!company) continue;
    const country = String((iCountry >= 0 && cols[iCountry]) || defaultCountry || 'IN').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 2) || 'IN';
    results.push({
      company,
      name: iName >= 0 ? sanitizeText(cols[iName] || '', 120) : '',
      email: iEmail >= 0 ? sanitizeText(cols[iEmail] || '', 180).toLowerCase() : '',
      phone: iPhone >= 0 ? sanitizeText(cols[iPhone] || '', 60) : '',
      website: iWebsite >= 0 ? sanitizeText(cols[iWebsite] || '', 240) : '',
      country,
      city: iCity >= 0 ? sanitizeText(cols[iCity] || defaultCity, 80) : sanitizeText(defaultCity, 80),
      notes: iNotes >= 0 ? sanitizeText(cols[iNotes] || '', 2000) : '',
      source: 'csv_import'
    });
  }
  return results;
}

async function runWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  let nextIdx = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (nextIdx < items.length) {
      const idx = nextIdx;
      nextIdx += 1;
      results[idx] = await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
  return results;
}

// High-paying luxury & high-commission global real estate hubs prioritized first (1.9x–3.0x INR value)
export const GLOBAL_DISCOVERY_ROTATION = [
  { country: 'AE', city: 'Dubai' },
  { country: 'GB', city: 'London' },
  { country: 'US', city: 'Miami' },
  { country: 'CH', city: 'Zurich' },
  { country: 'US', city: 'Austin' },
  { country: 'AU', city: 'Sydney' },
  { country: 'SG', city: 'Singapore' },
  { country: 'US', city: 'New York' },
  { country: 'GB', city: 'Manchester' },
  { country: 'AE', city: 'Abu Dhabi' },
  { country: 'AU', city: 'Melbourne' },
  { country: 'US', city: 'Los Angeles' },
  { country: 'CH', city: 'Geneva' },
  { country: 'US', city: 'Dallas' },
  { country: 'IE', city: 'Dublin' },
  { country: 'NL', city: 'Amsterdam' },
  { country: 'DE', city: 'Munich' },
  { country: 'GB', city: 'Edinburgh' },
  { country: 'US', city: 'Scottsdale' },
  { country: 'US', city: 'San Diego' },
  { country: 'FR', city: 'Paris' },
  { country: 'DE', city: 'Frankfurt' },
  { country: 'AU', city: 'Brisbane' },
  { country: 'NZ', city: 'Auckland' },
  { country: 'US', city: 'Boston' },
  { country: 'US', city: 'Chicago' },
  { country: 'DE', city: 'Berlin' },
  { country: 'ES', city: 'Madrid' },
  { country: 'ES', city: 'Marbella' },
  { country: 'SA', city: 'Riyadh' },
  { country: 'AU', city: 'Perth' },
  { country: 'IN', city: 'Mumbai' },
  { country: 'IN', city: 'Bengaluru' },
  { country: 'IN', city: 'Gurugram' },
  { country: 'IN', city: 'Delhi' }
];

export function pickNextDiscoveryTarget(recentKeys = [], excludedCountries = []) {
  const excludedSet = new Set((excludedCountries || []).map((c) => String(c || '').toUpperCase()));
  const eligible = GLOBAL_DISCOVERY_ROTATION.filter((t) => !excludedSet.has(t.country));
  const pool = eligible.length > 0 ? eligible : GLOBAL_DISCOVERY_ROTATION;
  const recentSet = new Set((recentKeys || []).map((k) => String(k || '').toLowerCase()));

  const unscanned = pool.find((t) => !recentSet.has(`${t.country.toLowerCase()}:${t.city.toLowerCase()}`));
  if (unscanned) return unscanned;

  // All cities in pool have been scanned at least once: pick the least-recently scanned one
  for (let i = pool.length - 1; i >= 0; i -= 1) {
    const candidate = pool[i];
    const key = `${candidate.country.toLowerCase()}:${candidate.city.toLowerCase()}`;
    if (key !== String(recentKeys[0] || '').toLowerCase()) {
      return candidate;
    }
  }
  return pool[0];
}

// ---------------------------------------------------------------------------
// Agent entry point
// ---------------------------------------------------------------------------

export async function leadHunterAgent({ params = {} } = {}) {
  let country = params.country ? String(params.country).toUpperCase().slice(0, 2) : '';
  let city = params.city ? sanitizeText(params.city, 80) : '';

  // When invoked autonomously (no explicit city), rotate across global real-estate markets
  if (!city) {
    try {
      const [{ rows: runRows }, { rows: setRows }] = await Promise.all([
        query(
          `SELECT output->>'country' AS country, output->>'city' AS city
           FROM agent_runs
           WHERE agent_key = 'lead_hunter' AND status = 'success'
           ORDER BY started_at DESC
           LIMIT 30`
        ),
        query(`SELECT blocked_countries, consent_required_countries FROM settings WHERE id = 1`)
      ]);
      const recentKeys = runRows
        .filter((r) => r.country && r.city)
        .map((r) => `${String(r.country).toUpperCase()}:${String(r.city).toLowerCase()}`);
      const s = setRows[0] || {};
      const excluded = [...(s.blocked_countries || []), ...(s.consent_required_countries || [])];
      if (country) {
        const countryPool = GLOBAL_DISCOVERY_ROTATION.filter((t) => t.country === country);
        const recentSet = new Set(recentKeys.map((k) => k.toLowerCase()));
        const nextInCountry = countryPool.find((t) => !recentSet.has(`${t.country.toLowerCase()}:${t.city.toLowerCase()}`)) || countryPool[0];
        city = nextInCountry ? nextInCountry.city : (country === 'IN' ? 'Mumbai' : country === 'AE' ? 'Dubai' : country === 'GB' ? 'London' : 'Austin');
      } else {
        const next = pickNextDiscoveryTarget(recentKeys, excluded);
        country = next.country;
        city = next.city;
      }
    } catch {
      country = country || 'IN';
      city = city || 'Mumbai';
    }
  }
  if (!country) country = 'IN';

  const limit = Math.min(50, Math.max(1, Number(params.limit) || 25));
  const minScore = Math.min(100, Math.max(0, Number(params.minScore) || 0));
  const requireEmail = Boolean(params.requireEmail);
  const techFilter = params.techFilter || 'any'; // 'any' | 'no_crm' | 'no_chat'
  const enrich = params.enrich !== false;
  const sourcePref = params.source || 'auto'; // 'auto' | 'google_places' | 'osm'

  let discovered = [];
  let usedSource = 'osm_overpass';

  if (sourcePref === 'google_places' || (sourcePref === 'auto' && process.env.GOOGLE_PLACES_API_KEY)) {
    try {
      discovered = await discoverFromGooglePlaces({ city, country, limit });
      usedSource = 'google_places';
    } catch (err) {
      if (sourcePref === 'google_places') throw err;
      console.warn(`[leadHunter] Google Places failed, falling back to OSM Overpass: ${err.message}`);
    }
  }
  if (discovered.length === 0 && sourcePref !== 'google_places') {
    discovered = await discoverFromOsm({ city, country, limit });
    usedSource = 'osm_overpass';
  }

  let inserted = 0;
  let duplicates = 0;
  let filteredOut = 0;
  let enrichedCount = 0;
  let failed = 0;
  const errorSamples = [];

  // Process discovered leads with bounded parallelism (matches WEBSITE_MAX_CONCURRENT = 4)
  await runWithConcurrency(discovered, WEBSITE_MAX_CONCURRENT, async (item) => {
    try {
      let email = item.email;
      let techStack = [];
      let techGaps = [];
      let sizeSignal = null;
      let mxValid = null;

      if (enrich && item.website) {
        const audit = await inspectWebsite(item.website);
        techStack = audit.techStack;
        techGaps = audit.techGaps;
        sizeSignal = audit.sizeSignal;
        if (!email && audit.extractedEmail) email = audit.extractedEmail;
        enrichedCount += 1;
      } else if (!item.website) {
        techGaps = ['no_website'];
      }

      if (email) {
        mxValid = await checkEmailMx(email);
      }

      if (requireEmail && !email) {
        filteredOut += 1;
        return;
      }
      if (techFilter === 'no_crm' && techStack.includes('crm')) {
        filteredOut += 1;
        return;
      }
      if (techFilter === 'no_chat' && techStack.includes('live_chat')) {
        filteredOut += 1;
        return;
      }

      const score = computeLeadScore({ email, phone: item.phone, website: item.website, mxValid, techGaps, sizeSignal });
      if (score < minScore) {
        filteredOut += 1;
        return;
      }

      const optedOut = await isOptedOut({ email, phone: item.phone });
      const stage = optedOut ? 'opted_out' : enrich ? 'enriched' : 'discovered';
      const dedupeKey = `${country}:${city.toLowerCase()}:${item.company.toLowerCase().replace(/[^a-z0-9]+/g, '')}`;
      const language = COUNTRY_DEFAULT_LANG[country] || 'en';

      const { rowCount } = await query(
        `INSERT INTO leads (company, name, email, phone, website, country, city, source, score, stage, tech_stack, tech_gaps, size_signal, language, mx_valid, dedupe_key)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
         ON CONFLICT (dedupe_key) DO NOTHING`,
        [item.company, item.name, email, item.phone, item.website, country, city, item.source, score, stage, techStack, techGaps, sizeSignal, language, mxValid, dedupeKey]
      );
      if (rowCount > 0) inserted += 1;
      else duplicates += 1;
    } catch (err) {
      failed += 1;
      const message = `${item.company}: ${describeError(err)}`;
      if (errorSamples.length < 5) errorSamples.push(message);
      console.error(`[leadHunter] Failed to process lead ${message}`);
    }
  });

  // If every single lead failed, something systemic is wrong (e.g. database down): surface it.
  if (discovered.length > 0 && failed === discovered.length) {
    throw new Error(`Lead processing failed for all ${failed} discovered agencies. First error: ${errorSamples[0]}`);
  }

  // Also backfill emails for existing website-bearing leads discovered before /contact page scraping was added
  let emailsBackfilled = 0;
  if (enrich) {
    try {
      const { rows: missingEmailLeads } = await query(
        `SELECT id, website, phone, tech_gaps, size_signal
         FROM leads
         WHERE stage IN ('discovered', 'enriched')
           AND TRIM(COALESCE(email, '')) = ''
           AND TRIM(COALESCE(website, '')) <> ''
         ORDER BY updated_at ASC
         LIMIT 15`
      );
      await runWithConcurrency(missingEmailLeads, WEBSITE_MAX_CONCURRENT, async (row) => {
        try {
          const audit = await inspectWebsite(row.website);
          if (audit.extractedEmail) {
            const mxValid = await checkEmailMx(audit.extractedEmail);
            const score = computeLeadScore({
              email: audit.extractedEmail,
              phone: row.phone,
              website: row.website,
              mxValid,
              techGaps: audit.techGaps.length ? audit.techGaps : row.tech_gaps,
              sizeSignal: audit.sizeSignal || row.size_signal
            });
            await query(
              `UPDATE leads
               SET email = $2, mx_valid = $3, score = GREATEST(score, $4),
                   tech_stack = $5, tech_gaps = $6, updated_at = NOW()
               WHERE id = $1`,
              [row.id, audit.extractedEmail, mxValid, score, audit.techStack, audit.techGaps]
            );
            emailsBackfilled += 1;
          } else {
            await query(`UPDATE leads SET updated_at = NOW() WHERE id = $1`, [row.id]);
          }
        } catch {
          // best-effort backfill
        }
      });
    } catch {
      // ignore backfill query errors
    }
  }

  return {
    summary: `Scanned ${discovered.length} agencies in ${city}, ${country} via ${usedSource}: ${inserted} added, ${duplicates} duplicates, ${filteredOut} filtered${emailsBackfilled ? `, ${emailsBackfilled} emails backfilled` : ''}${failed ? `, ${failed} failed` : ''}.`,
    output: { country, city, source: usedSource, scanned: discovered.length, inserted, duplicates, filteredOut, enrichedCount, emailsBackfilled, failed, errors: errorSamples }
  };
}
