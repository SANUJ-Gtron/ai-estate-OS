import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { loadEnv, resetEnvCache } from '../server/config/env.js';
import { runMigrations } from '../server/db/migrate.js';
import { query, closePool } from '../server/db/pool.js';
import { createApp } from '../server/app.js';
import { signUnsubscribeToken } from '../server/lib/security.js';
import { detectLanguage } from '../server/services/llm.js';

process.env.NODE_ENV = 'test';
process.env.SESSION_SECRET = 'test-session-secret-0123456789abcdef';
process.env.CRON_SECRET = 'test-cron-secret-0123456789abcdef';
process.env.UNSUBSCRIBE_SECRET = 'test-unsub-secret-0123456789abcdef';
process.env.RAZORPAY_WEBHOOK_SECRET = 'test-rzp-webhook-secret-999';
process.env.BUDGET_CAP_INR = '1000';
resetEnvCache();
loadEnv();

let server;
let baseUrl;
let authCookie = '';

async function req(path, { method = 'GET', body, cookie = authCookie, csrf = true, headers = {} } = {}) {
  const hdrs = {
    ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    ...(csrf && method !== 'GET' ? { 'X-Requested-With': 'reaos' } : {}),
    ...(cookie ? { Cookie: cookie } : {}),
    ...headers
  };
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: hdrs,
    body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
    redirect: 'manual'
  });
  const setCookie = res.headers.get('set-cookie');
  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('application/json') ? await res.json() : await res.text();
  return { status: res.status, data, setCookie };
}

test.before(async () => {
  await runMigrations();
  // Clean slate for deterministic test run
  await query(`
    TRUNCATE users, sessions, leads, outreach_messages, variant_stats, conversations, messages,
             negotiations, deals, contracts, payments, opt_outs, exceptions, agent_runs,
             audit_logs, budget_ledger, llm_cache, usage_counters, price_history CASCADE;
    UPDATE pricing_config SET base_inr = 60000, current_base_inr = 60000, max_discount_pct = 12,
      escalation_pct = 10, escalate_every_days = 30, escalate_every_clients = 5, closed_since_escalation = 0 WHERE id = 1;
    UPDATE settings SET mode = 'dry_run', sender_email = '', physical_address = '' WHERE id = 1;
  `);

  const app = createApp();
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  await closePool();
});

test('1. Health, SPA serving, and RLS enabled on every table', async () => {
  const h = await req('/api/health', { cookie: '' });
  assert.equal(h.status, 200);
  assert.equal(h.data.ok, true);
  assert.equal(h.data.db, 'connected');

  const ui = await req('/', { cookie: '' });
  assert.equal(ui.status, 200);
  assert.match(ui.data, /<div id="root">/);

  const { rows } = await query(`
    SELECT c.relname, c.relrowsecurity
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind = 'r'
  `);
  assert.ok(rows.length >= 24, `Expected >= 24 tables, got ${rows.length}`);
  const disabled = rows.filter((r) => !r.relrowsecurity).map((r) => r.relname);
  assert.deepEqual(disabled, [], `Tables missing RLS: ${disabled.join(', ')}`);
});

test('2. Auth setup, login, CSRF enforcement, and unauthenticated guard', async () => {
  const unauth = await req('/api/dashboard', { cookie: '' });
  assert.equal(unauth.status, 401);

  const noCsrf = await req('/api/auth/setup', {
    method: 'POST',
    cookie: '',
    csrf: false,
    body: { name: 'Founder', email: 'founder@agency.in', password: 'StrongPassword123!' }
  });
  assert.equal(noCsrf.status, 403);

  const setup = await req('/api/auth/setup', {
    method: 'POST',
    cookie: '',
    body: { name: 'Founder', email: 'founder@agency.in', password: 'StrongPassword123!' }
  });
  assert.equal(setup.status, 201);
  assert.equal(setup.data.user.role, 'owner');
  assert.ok(setup.setCookie);
  authCookie = setup.setCookie.split(';')[0];

  const dash = await req('/api/dashboard');
  assert.equal(dash.status, 200);
  assert.equal(dash.data.mode, 'dry_run');
  assert.equal(dash.data.currentBaseInr, 60000);
});

test('3. Dynamic Global Pricing: INR 60k anchor, PPP >= baseline, floor refusal, monotonic increases', async () => {
  const p = await req('/api/pricing');
  assert.equal(p.status, 200);
  assert.equal(p.data.config.currentBaseInr, 60000);

  for (const country of p.data.countries) {
    assert.ok(country.multiplier >= 1.0, `${country.code} multiplier < 1`);
    assert.ok(country.inrEquivalent >= 60000, `${country.code} INR equiv ${country.inrEquivalent} < 60000`);
  }

  // Within floor (10% <= 12%)
  const okQuote = await req('/api/pricing/quote', { method: 'POST', body: { country: 'US', discountPct: 10 } });
  assert.equal(okQuote.status, 200);
  assert.equal(okQuote.data.allowed, true);

  // Breaches floor (20% > 12%)
  const badQuote = await req('/api/pricing/quote', { method: 'POST', body: { country: 'US', discountPct: 20 } });
  assert.equal(badQuote.status, 200);
  assert.equal(badQuote.data.allowed, false);

  // Monotonic guard blocks decrease without confirmDecrease
  const decBlocked = await req('/api/pricing/config', { method: 'PUT', body: { baseInr: 50000 } });
  assert.equal(decBlocked.status, 409);

  // Escalate now increases strictly monotonically
  const esc = await req('/api/pricing/escalate-now', { method: 'POST', body: {} });
  assert.equal(esc.status, 200);
  assert.ok(esc.data.config.currentBaseInr > 60000);
  assert.equal(esc.data.history.length, 1);

  // Reset base back to 60000 with explicit confirm for subsequent tests
  const reset = await req('/api/pricing/config', { method: 'PUT', body: { baseInr: 60000, confirmDecrease: true } });
  assert.equal(reset.status, 200);
  assert.equal(reset.data.config.currentBaseInr, 60000);
});

test('4. Budget Guard enforces strict ₹1,000 hard cap', async () => {
  const r1 = await req('/api/budget/ledger', { method: 'POST', body: { item: '.in domain', category: 'domain', amountInr: 600 } });
  assert.equal(r1.status, 201);
  assert.equal(r1.data.spentInr, 600);

  const r2 = await req('/api/budget/ledger', { method: 'POST', body: { item: 'Zoho Mail Lite', category: 'email', amountInr: 300 } });
  assert.equal(r2.status, 201);
  assert.equal(r2.data.remainingInr, 100);

  const r3 = await req('/api/budget/ledger', { method: 'POST', body: { item: 'Over-cap SaaS', category: 'api', amountInr: 150 } });
  assert.equal(r3.status, 409);
});

test('5. Live mode blocked by Launch Checklist (412) + Dry-Run outreach simulation + Opt-Out suppression', async () => {
  const liveAttempt = await req('/api/settings', { method: 'PUT', body: { mode: 'live' } });
  assert.equal(liveAttempt.status, 412);
  assert.ok(Array.isArray(liveAttempt.data.failing) && liveAttempt.data.failing.length > 0);

  // Add one Indian lead and one Canadian (CASL consent-required) lead
  const inLead = await req('/api/leads', {
    method: 'POST',
    body: { company: 'Skyline Estates Mumbai', name: 'Aarav', email: 'aarav@skyline-test.in', country: 'IN', city: 'Mumbai' }
  });
  assert.equal(inLead.status, 201);

  const caLead = await req('/api/leads', {
    method: 'POST',
    body: { company: 'Maple Realty Toronto', name: 'Claire', email: 'claire@maple-test.ca', country: 'CA', city: 'Toronto' }
  });
  assert.equal(caLead.status, 201);

  const mkRun = await req('/api/agents/marketing/run', { method: 'POST', body: {} });
  assert.equal(mkRun.status, 200);
  assert.equal(mkRun.data.run.status, 'success');
  assert.equal(mkRun.data.run.output.mode, 'dry_run');
  assert.equal(mkRun.data.run.output.sent, 0); // Dry-run never sends live email
  assert.ok(mkRun.data.run.output.simulated >= 1);
  assert.ok(mkRun.data.run.output.blocked >= 1); // Canada blocked by CASL default

  // One-click unsubscribe suppresses lead permanently
  const unsubToken = signUnsubscribeToken('claire@maple-test.ca', process.env.UNSUBSCRIBE_SECRET);
  const unsub = await req(`/unsubscribe?t=${encodeURIComponent(unsubToken)}`, { cookie: '' });
  assert.equal(unsub.status, 200);
  const optList = await req('/api/compliance/opt-outs');
  assert.ok(optList.data.optOuts.some((o) => o.email === 'claire@maple-test.ca'));
});

test('6. Multilingual Negotiation, Below-Floor Escalation, and Verified Signed+Paid Autonomous Closing', async () => {
  // Language detection check
  assert.equal(detectLanguage('नमस्ते कीमत क्या है'), 'hi');
  assert.equal(detectLanguage('مرحبا كم السعر'), 'ar');
  assert.equal(detectLanguage('Hola precio inmobiliaria'), 'es');
  assert.equal(detectLanguage('Bonjour prix immobilier'), 'fr');

  // Create lead for closing test
  const leadRes = await req('/api/leads', {
    method: 'POST',
    body: { company: 'Emerald Towers Dubai', name: 'Tariq', email: 'tariq@emerald-test.ae', country: 'AE', city: 'Dubai' }
  });
  const leadId = leadRes.data.lead.id;

  // Below-floor 25% request triggers hard refusal & exception row
  const excSim = await req('/api/conversations/inbound', {
    method: 'POST',
    body: { leadId, channel: 'email', body: 'Can you give me 25% discount right now?' }
  });
  assert.equal(excSim.status, 200);
  assert.equal(excSim.data.action, 'escalate_below_floor');

  const excList = await req('/api/exceptions?status=open');
  assert.ok(excList.data.exceptions.some((e) => e.type === 'below_floor' && e.leadId === leadId));

  // Client accepts within authorized floor -> autonomous closing creates contract + payment link
  const acceptRes = await req('/api/conversations/inbound', {
    method: 'POST',
    body: { leadId, channel: 'email', body: 'Okay understood, ready to buy — send contract!' }
  });
  assert.equal(acceptRes.status, 200);
  assert.equal(acceptRes.data.action, 'close_deal');
  assert.ok(acceptRes.data.dealId);

  const dealsRes = await req('/api/deals');
  const deal = dealsRes.data.deals.find((d) => d.id === acceptRes.data.dealId);
  assert.equal(deal.status, 'contract_sent');
  assert.equal(deal.signedAt, null);
  assert.equal(deal.paidAt, null);

  // Extract contract token and sign electronically
  const token = deal.contractUrl.split('/contract/')[1];
  const signRes = await req(`/contract/${token}/accept`, {
    method: 'POST',
    cookie: '',
    csrf: false,
    headers: { Accept: 'application/json' },
    body: { signerName: 'Tariq Al-Mansoor', signerEmail: 'tariq@emerald-test.ae' }
  });
  assert.equal(signRes.status, 200);

  // Still NOT closed_won until payment webhook verifies payment!
  const afterSign = (await req('/api/deals')).data.deals.find((d) => d.id === deal.id);
  assert.ok(afterSign.signedAt);
  assert.equal(afterSign.status, 'contract_sent');

  // Forged Razorpay webhook MUST be rejected with 401
  const payloadStr = JSON.stringify({
    event: 'payment.captured',
    payload: { payment: { entity: { id: 'pay_test_123', amount: deal.amount * 100, currency: deal.currency, notes: { deal_id: deal.id } } } }
  });
  const forged = await req('/api/webhooks/razorpay', {
    method: 'POST',
    cookie: '',
    csrf: false,
    headers: { 'x-razorpay-signature': 'forged_sig' },
    body: payloadStr
  });
  assert.equal(forged.status, 401);

  // Genuine HMAC-signed Razorpay webhook unlocks Closed-Won -> Onboarded automatically
  const validSig = crypto.createHmac('sha256', process.env.RAZORPAY_WEBHOOK_SECRET).update(payloadStr).digest('hex');
  const paid = await req('/api/webhooks/razorpay', {
    method: 'POST',
    cookie: '',
    csrf: false,
    headers: { 'x-razorpay-signature': validSig },
    body: payloadStr
  });
  assert.equal(paid.status, 200);

  const afterPaid = (await req('/api/deals')).data.deals.find((d) => d.id === deal.id);
  assert.ok(afterPaid.paidAt);
  assert.equal(afterPaid.status, 'onboarded');
});

test('7. Cron endpoint authentication with CRON_SECRET', async () => {
  const denied = await req('/api/cron/tick', { method: 'POST', cookie: '', csrf: false, body: {} });
  assert.equal(denied.status, 401);

  const allowed = await req('/api/cron/tick', {
    method: 'POST',
    cookie: '',
    csrf: false,
    headers: { Authorization: `Bearer ${process.env.CRON_SECRET}` },
    body: {}
  });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.data.ok, true);
  assert.equal(allowed.data.results.pricing.status, 'success');
  assert.equal(allowed.data.results.compliance.status, 'success');
});
