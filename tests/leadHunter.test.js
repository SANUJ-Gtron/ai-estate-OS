import test from 'node:test';
import assert from 'node:assert/strict';
import {
  fetchWithRetry,
  parseRetryAfter,
  computeBackoffDelay,
  RateLimiter,
  HttpError,
  discoverFromOsm,
  resetLeadHunterState
} from '../server/agents/leadHunter.js';

const realFetch = globalThis.fetch;
const realWarn = console.warn;

function mockFetch(handler) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), at: Date.now(), init });
    return handler(String(url), calls.length, init);
  };
  return calls;
}

function jsonResponse(obj, status = 200, headers = {}) {
  return new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json', ...headers } });
}

test.beforeEach(() => {
  resetLeadHunterState();
  console.warn = () => {};
});

test.afterEach(() => {
  globalThis.fetch = realFetch;
  console.warn = realWarn;
  delete process.env.OVERPASS_TOTAL_BUDGET_MS;
  delete process.env.OVERPASS_MIRRORS;
});

test('parseRetryAfter handles seconds, HTTP dates and junk', () => {
  assert.equal(parseRetryAfter('10'), 10000);
  assert.equal(parseRetryAfter('0.5'), 500);
  const now = Date.parse('2026-01-01T00:00:00Z');
  assert.equal(parseRetryAfter('Thu, 01 Jan 2026 00:00:30 GMT', now), 30000);
  assert.equal(parseRetryAfter(null), null);
  assert.equal(parseRetryAfter('soon'), null);
});

test('computeBackoffDelay grows exponentially, is capped, and respects Retry-After', () => {
  const lo = () => 0;
  const hi = () => 1;
  assert.equal(computeBackoffDelay(0, { baseDelayMs: 1000, random: hi }), 1000);
  assert.equal(computeBackoffDelay(3, { baseDelayMs: 1000, random: hi }), 8000);
  assert.equal(computeBackoffDelay(3, { baseDelayMs: 1000, random: lo }), 4000);
  assert.equal(computeBackoffDelay(10, { baseDelayMs: 1000, maxDelayMs: 30000, random: hi }), 30000);
  assert.equal(computeBackoffDelay(0, { baseDelayMs: 1000, retryAfterMs: 12000, random: hi }), 12000);
});

test('fetchWithRetry retries HTTP 429 and succeeds', async () => {
  const calls = mockFetch((_url, n) => (n < 3
    ? new Response('Too Many Requests', { status: 429 })
    : new Response('ok', { status: 200 })));
  const { res, body } = await fetchWithRetry('https://api.example.test/x', {}, { retries: 3, baseDelayMs: 5, maxDelayMs: 20 });
  assert.equal(res.status, 200);
  assert.equal(body, 'ok');
  assert.equal(calls.length, 3);
});

test('fetchWithRetry waits at least Retry-After before retrying', async () => {
  const calls = mockFetch((_url, n) => (n === 1
    ? new Response('slow down', { status: 429, headers: { 'retry-after': '0.3' } })
    : new Response('ok', { status: 200 })));
  await fetchWithRetry('https://api.example.test/x', {}, { retries: 2, baseDelayMs: 1, maxDelayMs: 5 });
  assert.equal(calls.length, 2);
  assert.ok(calls[1].at - calls[0].at >= 290, `retried after ${calls[1].at - calls[0].at}ms`);
});

test('fetchWithRetry throws HttpError(429) once retries are exhausted', async () => {
  const calls = mockFetch(() => new Response('nope', { status: 429 }));
  await assert.rejects(
    fetchWithRetry('https://api.example.test/x', {}, { retries: 2, baseDelayMs: 1, maxDelayMs: 5 }),
    (err) => err instanceof HttpError && err.status === 429
  );
  assert.equal(calls.length, 3);
});

test('fetchWithRetry does not retry non-retryable statuses', async () => {
  const calls = mockFetch(() => new Response('missing', { status: 404 }));
  const { res } = await fetchWithRetry('https://api.example.test/x', {}, { retries: 3, baseDelayMs: 1 });
  assert.equal(res.status, 404);
  assert.equal(calls.length, 1);
});

test('fetchWithRetry retries network errors', async () => {
  const calls = mockFetch((_url, n) => {
    if (n === 1) throw new TypeError('fetch failed');
    return new Response('ok');
  });
  const { body } = await fetchWithRetry('https://api.example.test/x', {}, { retries: 1, baseDelayMs: 1 });
  assert.equal(body, 'ok');
  assert.equal(calls.length, 2);
});

test('fetchWithRetry gives up instead of sleeping past the deadline', async () => {
  const calls = mockFetch(() => new Response('x', { status: 429, headers: { 'retry-after': '60' } }));
  const started = Date.now();
  await assert.rejects(fetchWithRetry('https://api.example.test/x', {}, { retries: 5, deadline: Date.now() + 1000 }), HttpError);
  assert.equal(calls.length, 1);
  assert.ok(Date.now() - started < 500);
});

test('RateLimiter enforces concurrency and minimum spacing', async () => {
  const limiter = new RateLimiter({ maxConcurrent: 1, minIntervalMs: 100 });
  const starts = [];
  let running = 0;
  let maxRunning = 0;
  await Promise.all([1, 2, 3].map(() => limiter.schedule(async () => {
    starts.push(Date.now());
    running += 1;
    maxRunning = Math.max(maxRunning, running);
    await new Promise((r) => setTimeout(r, 10));
    running -= 1;
  })));
  assert.equal(maxRunning, 1);
  assert.ok(starts[1] - starts[0] >= 95 && starts[2] - starts[1] >= 95, `spacing ${starts}`);
});

test('discoverFromOsm fails over to another mirror pool after 429 and caches the result', async () => {
  const osm = { elements: [{ tags: { name: 'Acme Realty', email: 'HI@ACME.TEST', website: 'acme.test' } }, { tags: {} }] };
  const calls = mockFetch((url) => (url.includes('overpass-api.de')
    ? new Response('rate_limited', { status: 429, headers: { 'retry-after': '30' } })
    : jsonResponse(osm)));

  const first = await discoverFromOsm({ city: 'Testville', country: 'gb', limit: 5 });
  assert.equal(first.length, 1);
  assert.equal(first[0].company, 'Acme Realty');
  assert.equal(first[0].email, 'hi@acme.test');
  assert.equal(first[0].country, 'GB');
  assert.deepEqual(calls.map((c) => new URL(c.url).hostname), ['overpass-api.de', 'overpass.private.coffee']);

  // Second identical run is served from cache: no extra Overpass quota used.
  const second = await discoverFromOsm({ city: 'Testville', country: 'GB', limit: 5 });
  assert.equal(second.length, 1);
  assert.equal(calls.length, 2);
});

test('discoverFromOsm treats kumi.systems and private.coffee as one rate-limit pool', async () => {
  process.env.OVERPASS_TOTAL_BUDGET_MS = '4000';
  const calls = mockFetch(() => new Response('rate_limited', { status: 429, headers: { 'retry-after': '30' } }));
  await assert.rejects(
    discoverFromOsm({ city: 'Pooltown', limit: 5 }),
    (err) => err.status === 429 && /rate limit/i.test(err.message)
  );
  const hosts = calls.map((c) => new URL(c.url).hostname);
  assert.ok(!hosts.includes('overpass.kumi.systems'), `kumi should be skipped while its pool cools down: ${hosts}`);
  assert.equal(calls.length, 2);
});

test('discoverFromOsm retries 200 responses whose remark reports a timeout', async () => {
  process.env.OVERPASS_MIRRORS = 'https://only.mirror.test/api/interpreter';
  process.env.OVERPASS_TOTAL_BUDGET_MS = '20000';
  const calls = mockFetch((_url, n) => (n === 1
    ? jsonResponse({ elements: [], remark: 'runtime error: Query timed out in "query" at line 3 after 26 seconds.' }, 200, { 'retry-after': '1' })
    : jsonResponse({ elements: [{ tags: { name: 'Late Realty' } }] })));
  const out = await discoverFromOsm({ city: 'Slowtown', limit: 5 });
  assert.equal(out.length, 1);
  assert.equal(calls.length, 2);
});

test('discoverFromOsm fails fast on HTTP 400 (bad query)', async () => {
  const calls = mockFetch(() => new Response('syntax error', { status: 400 }));
  await assert.rejects(discoverFromOsm({ city: 'Badtown', limit: 5 }), /HTTP 400/);
  assert.equal(calls.length, 1);
});
