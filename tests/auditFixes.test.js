import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { assertSafePublicUrl, isPrivateOrBlockedIp } from '../server/lib/security.js';
import { loadEnv, resetEnvCache, getIntegrationStatus } from '../server/config/env.js';
import { getClientIp } from '../server/middleware/auth.js';
import { detectLanguage } from '../server/services/llm.js';
import { classifyIntent, extractRequestedDiscountPct } from '../server/agents/negotiation.js';
import {
  createPaymentLink,
  verifyStripeSignature,
  sendWhatsAppMessage,
  isAutomatedSender,
  toMinorUnits,
  fromMinorUnits
} from '../server/services/channels.js';
import { createApp } from '../server/app.js';
import {
  discoverFromOsm,
  discoverFromGooglePlaces,
  parseLeadsCsv,
  resetLeadHunterState
} from '../server/agents/leadHunter.js';
import { fetchLiveFxRates } from '../server/services/pricing.js';

const realFetch = globalThis.fetch;
const savedEnv = { ...process.env };

function setTestEnv(vars) {
  Object.assign(process.env, {
    NODE_ENV: 'test',
    DATABASE_URL: 'postgres://localhost:5432/test',
    SESSION_SECRET: 'test-session-secret-0123456789abcdef',
    CRON_SECRET: 'test-cron-secret-0123456789abcdef',
    UNSUBSCRIBE_SECRET: 'test-unsub-secret-0123456789abcdef',
    APP_BASE_URL: 'https://ai-estate-os.onrender.com',
    ...vars
  });
  resetEnvCache();
  return loadEnv();
}

test.afterEach(() => {
  globalThis.fetch = realFetch;
  resetLeadHunterState();
  for (const key of Object.keys(process.env)) {
    if (!(key in savedEnv)) delete process.env[key];
  }
  Object.assign(process.env, savedEnv);
  resetEnvCache();
});

// ---------------------------------------------------------------------------
// 1. SSRF Protection (IPv6, IPv4-mapped IPv6, fail-closed DNS)
// ---------------------------------------------------------------------------

test('SSRF blocks bracketed IPv6 loopback and cloud metadata IPv4-mapped IPv6', async () => {
  assert.equal(isPrivateOrBlockedIp('::ffff:169.254.169.254'), true);
  assert.equal(isPrivateOrBlockedIp('::ffff:a9fe:a9fe'), true);
  assert.equal(isPrivateOrBlockedIp('::ffff:10.0.0.5'), true);
  assert.equal(isPrivateOrBlockedIp('::ffff:192.168.1.1'), true);
  assert.equal(isPrivateOrBlockedIp('::ffff:172.16.0.1'), true);

  await assert.rejects(() => assertSafePublicUrl('http://[::1]/'), /SSRF/i);
  await assert.rejects(() => assertSafePublicUrl('http://[::ffff:169.254.169.254]/latest/meta-data/'), /SSRF/i);
  await assert.rejects(() => assertSafePublicUrl('http://[::ffff:127.0.0.1]/'), /SSRF/i);
  await assert.rejects(() => assertSafePublicUrl('http://[::ffff:a9fe:a9fe]/'), /SSRF/i);
});

test('SSRF fails closed when DNS resolution fails for nonexistent hostname', async () => {
  await assert.rejects(
    () => assertSafePublicUrl('https://nonexistent-host-audit-check-99999.invalid/'),
    /SSRF|resolve|DNS/i
  );
});

// ---------------------------------------------------------------------------
// 2. Environment sanitization & Integration status
// ---------------------------------------------------------------------------

test('loadEnv treats empty string numeric/enum env vars as unset defaults instead of 0 or crash', () => {
  resetEnvCache();
  const env = loadEnv({
    NODE_ENV: 'test',
    DATABASE_URL: 'postgres://localhost:5432/test',
    APP_BASE_URL: '',
    BUDGET_CAP_INR: '',
    LLM_DAILY_CALL_CAP: '',
    SMTP_PORT: '',
    IMAP_PORT: '',
    PAYPAL_ENV: ''
  });
  assert.equal(env.SMTP_PORT, 465);
  assert.equal(env.IMAP_PORT, 993);
  assert.equal(env.BUDGET_CAP_INR, 1000);
  assert.equal(env.LLM_DAILY_CALL_CAP, 250);
  assert.equal(env.PAYPAL_ENV, 'sandbox');
  assert.equal(env.APP_BASE_URL, 'http://localhost:4000');
  assert.equal(env.GEMINI_MODEL, 'gemini-2.5-flash');

  const integrations = getIntegrationStatus(env);
  assert.ok(integrations.some((i) => i.key === 'google_places'), 'Expected google_places integration slot');
  assert.ok(integrations.some((i) => i.key === 'live_fx'), 'Expected live_fx integration slot');
});

// ---------------------------------------------------------------------------
// 3. Client IP spoofing protection
// ---------------------------------------------------------------------------

test('getClientIp prefers Express req.ip over raw spoofable X-Forwarded-For first hop', () => {
  const req = {
    ip: '203.0.113.55',
    headers: { 'x-forwarded-for': '1.2.3.4, 203.0.113.55' },
    socket: { remoteAddress: '10.0.0.1' }
  };
  assert.equal(getClientIp(req), '203.0.113.55');
});

// ---------------------------------------------------------------------------
// 4. Multilingual language detection & intent classification
// ---------------------------------------------------------------------------

test('detectLanguage recognizes accented Portuguese and Spanish words', () => {
  assert.equal(detectLanguage('olá amigo'), 'pt');
  assert.equal(detectLanguage('preço para imobiliária'), 'pt');
  assert.equal(detectLanguage('¿Cuánto cuesta?'), 'es');
});

test('classifyIntent handles Arabic, Devanagari Hindi, Spanish, and negated rejections accurately', () => {
  // Arabic 25% discount button in Conversations.jsx
  assert.equal(classifyIntent('هل يمكن تخفيض السعر بنسبة 25%؟'), 'price_negotiation');
  assert.equal(classifyIntent('نعم موافق، أرسل العقد'), 'accept');

  // Default Hindi Devanagari simulator prompt in Conversations.jsx
  assert.equal(classifyIntent('नमस्ते, कीमत थोड़ी ज़्यादा लग रही है — क्या आप 10% डिस्काउंट दे सकते हैं?'), 'price_negotiation');
  assert.equal(classifyIntent('हाँ ठीक है, कॉन्ट्रैक्ट भेज दीजिए'), 'accept');

  // Spanish quote button in Conversations.jsx
  assert.equal(classifyIntent('Hola, ¿cuánto cuesta para nuestra agencia inmobiliaria?'), 'price_negotiation');

  // Negations MUST NOT trigger accept!
  assert.notEqual(classifyIntent('I cannot accept this price, too expensive'), 'accept');
  assert.equal(classifyIntent('Not a good deal, no thanks'), 'not_interested');
  assert.equal(classifyIntent('Sorry, no deal for us right now'), 'not_interested');
  assert.equal(classifyIntent('We cannot proceed right now'), 'not_interested');

  // Arabic-Indic and Devanagari digits in discount extraction
  assert.equal(extractRequestedDiscountPct('هل يمكن خصم ٢٥%؟', 1000), 25);
  assert.equal(extractRequestedDiscountPct('क्या १०% छूट मिलेगी?', 60000), 10);
});

// ---------------------------------------------------------------------------
// 5. Payment routing, PayPal Orders API, Stripe replay/rotation, WhatsApp template, IMAP filter
// ---------------------------------------------------------------------------

test('createPaymentLink routes USD to Stripe, INR to Razorpay, uses /payment-status URLs, and supports zero-decimal JPY', async () => {
  const captured = [];
  globalThis.fetch = async (url, init) => {
    captured.push({ url: String(url), body: String(init?.body || '') });
    if (String(url).includes('stripe.com')) {
      return new Response(JSON.stringify({ id: 'cs_test_1', url: 'https://checkout.stripe.com/c/pay/cs_test_1' }), { status: 200 });
    }
    if (String(url).includes('razorpay.com')) {
      return new Response(JSON.stringify({ id: 'plink_1', short_url: 'https://rzp.io/i/plink_1' }), { status: 200 });
    }
    return new Response('unexpected', { status: 500 });
  };

  setTestEnv({
    RAZORPAY_KEY_ID: 'rzp_live_1',
    RAZORPAY_KEY_SECRET: 'rzp_sec_1',
    STRIPE_SECRET_KEY: 'sk_live_1'
  });

  // USD should prefer Stripe even when Razorpay is configured
  const usd = await createPaymentLink({
    dealId: 'deal-usd-1', amount: 1990, currency: 'USD', customerName: 'Acme', customerEmail: 'a@b.com', description: 'Suite', dryRun: false
  });
  assert.equal(usd.provider, 'stripe');
  assert.ok(captured[0].body.includes(encodeURIComponent('https://ai-estate-os.onrender.com/payment-status?status=success&deal=deal-usd-1')));

  // JPY is zero-decimal: unit_amount must be 150000, NOT 15000000
  assert.equal(toMinorUnits(150000, 'JPY'), 150000);
  assert.equal(fromMinorUnits(150000, 'JPY'), 150000);
  assert.equal(toMinorUnits(1990, 'USD'), 199000);
  assert.equal(fromMinorUnits(199000, 'USD'), 1990);

  await createPaymentLink({
    dealId: 'deal-jpy-1', amount: 150000, currency: 'JPY', customerName: 'Tokyo', customerEmail: 't@jp.com', description: 'Suite', dryRun: false
  });
  assert.ok(captured[1].body.includes('unit_amount%5D=150000&') || captured[1].body.includes('unit_amount]=150000'));

  // INR should prefer Razorpay
  const inr = await createPaymentLink({
    dealId: 'deal-inr-1', amount: 60000, currency: 'INR', customerName: 'Mumbai', customerEmail: 'm@in.com', description: 'Suite', dryRun: false
  });
  assert.equal(inr.provider, 'razorpay');
});

test('createPaymentLink creates real PayPal Checkout Order when only PayPal is configured', async () => {
  globalThis.fetch = async (url) => {
    if (String(url).includes('/v1/oauth2/token')) {
      return new Response(JSON.stringify({ access_token: 'pp_tok_123' }), { status: 200 });
    }
    if (String(url).includes('/v2/checkout/orders')) {
      return new Response(JSON.stringify({
        id: 'ORDER_999',
        links: [{ rel: 'approve', href: 'https://www.sandbox.paypal.com/checkoutnow?token=ORDER_999' }]
      }), { status: 201 });
    }
    return new Response('unexpected', { status: 500 });
  };

  setTestEnv({
    RAZORPAY_KEY_ID: '',
    RAZORPAY_KEY_SECRET: '',
    STRIPE_SECRET_KEY: '',
    PAYPAL_CLIENT_ID: 'pp_client',
    PAYPAL_CLIENT_SECRET: 'pp_secret',
    PAYPAL_ENV: 'sandbox'
  });

  const pay = await createPaymentLink({
    dealId: 'deal-pp-1', amount: 1800, currency: 'USD', customerName: 'Broker', customerEmail: 'b@us.com', description: 'Suite', dryRun: false
  });
  assert.equal(pay.provider, 'paypal');
  assert.equal(pay.reference, 'ORDER_999');
  assert.match(pay.url, /paypal\.com/);
});

test('verifyStripeSignature supports multiple v1 keys and rejects stale replay timestamps', () => {
  const secret = 'whsec_test_secret_123';
  const payload = '{"id":"evt_1"}';
  const nowSec = Math.floor(Date.now() / 1000);
  const validSig = crypto.createHmac('sha256', secret).update(`${nowSec}.${payload}`).digest('hex');

  // Multiple v1 signatures (secret rotation): second v1 matches
  assert.equal(verifyStripeSignature(payload, `t=${nowSec},v1=deadbeef,v1=${validSig}`, secret), true);

  // Stale timestamp (10 minutes old): must be rejected!
  const oldSec = nowSec - 600;
  const oldSig = crypto.createHmac('sha256', secret).update(`${oldSec}.${payload}`).digest('hex');
  assert.equal(verifyStripeSignature(payload, `t=${oldSec},v1=${oldSig}`, secret), false);
});

test('sendWhatsAppMessage supports Meta template payload and catches network errors safely', async () => {
  let sentBody = null;
  globalThis.fetch = async (_url, init) => {
    sentBody = JSON.parse(init.body);
    return new Response(JSON.stringify({ messages: [{ id: 'wamid.1' }] }), { status: 200 });
  };

  setTestEnv({
    WHATSAPP_TOKEN: 'wa_tok',
    WHATSAPP_PHONE_NUMBER_ID: '123456'
  });

  const res = await sendWhatsAppMessage({
    toPhone: '+91 98765 43210',
    body: 'Fallback body',
    templateName: 'real_estate_intro',
    templateLang: 'en_US',
    templateParams: ['Aarav', 'Skyline Realty'],
    dryRun: false
  });
  assert.equal(res.status, 'sent');
  assert.equal(sentBody.type, 'template');
  assert.equal(sentBody.template.name, 'real_estate_intro');

  // Network failure should return failed instead of throwing uncaught
  globalThis.fetch = async () => { throw new Error('ECONNRESET'); };
  const failRes = await sendWhatsAppMessage({ toPhone: '+919876543210', body: 'hi', dryRun: false });
  assert.equal(failRes.status, 'failed');
});

test('isAutomatedSender blocks noreply, mailer-daemon, auto-submitted headers, and own email', () => {
  assert.equal(isAutomatedSender({ fromEmail: 'mailer-daemon@googlemail.com' }), true);
  assert.equal(isAutomatedSender({ fromEmail: 'no-reply@github.com' }), true);
  assert.equal(isAutomatedSender({ fromEmail: 'founder@agency.in', ownEmails: ['founder@agency.in'] }), true);
  assert.equal(isAutomatedSender({ fromEmail: 'alice@broker.com', autoSubmitted: 'auto-replied' }), true);
  assert.equal(isAutomatedSender({ fromEmail: 'alice@broker.com', precedence: 'bulk' }), true);
  assert.equal(isAutomatedSender({ fromEmail: 'alice@broker.com' }), false);
});

// ---------------------------------------------------------------------------
// 6. Public client-facing pages, RFC 8058 POST /unsubscribe, and contract form checkbox validation
// ---------------------------------------------------------------------------

test('Public /payment-status, /onboarding-ready, POST /unsubscribe, and form agree check work without login', async () => {
  setTestEnv({});
  const app = createApp();
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const paid = await realFetch(`${base}/payment-status?status=success&deal=test-1`);
    assert.equal(paid.status, 200);
    const paidHtml = await paid.text();
    assert.match(paidHtml, /Payment Received/i);

    const onb = await realFetch(`${base}/onboarding-ready`);
    assert.equal(onb.status, 200);
    const onbHtml = await onb.text();
    assert.match(onbHtml, /Welcome/i);

    const postUnsub = await realFetch(`${base}/unsubscribe`, { method: 'POST' });
    assert.equal(postUnsub.status, 400); // Route exists (not 404), rejects missing token

    const formNoAgree = await realFetch(`${base}/contract/fake-token/accept`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'signerName=Test&signerEmail=test@agency.com'
    });
    assert.equal(formNoAgree.status, 400);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

// ---------------------------------------------------------------------------
// 7. Lead Hunter: Country-scoped Overpass, Google Places API, CSV Parser
// ---------------------------------------------------------------------------

test('discoverFromOsm scopes query by ISO3166-1 country + name:en and separates cache by country', async () => {
  const queries = [];
  process.env.OVERPASS_MIRRORS = 'https://mock.overpass.test/api/interpreter';
  globalThis.fetch = async (_url, init) => {
    queries.push(decodeURIComponent(String(init.body || '')));
    return new Response(JSON.stringify({ elements: [{ tags: { name: 'London Estates' } }] }), { status: 200 });
  };

  const gb = await discoverFromOsm({ city: 'London', country: 'GB', limit: 5 });
  const ca = await discoverFromOsm({ city: 'London', country: 'CA', limit: 5 });
  assert.equal(gb[0].country, 'GB');
  assert.equal(ca[0].country, 'CA');
  assert.equal(queries.length, 2, 'GB and CA must not collide in cache');
  assert.match(queries[0], /ISO3166-1.*GB/);
  assert.match(queries[0], /name:en/);
});

test('discoverFromGooglePlaces parses Places API (New) results cleanly', async () => {
  process.env.GOOGLE_PLACES_API_KEY = 'test-places-key';
  globalThis.fetch = async () => new Response(JSON.stringify({
    places: [
      {
        displayName: { text: 'Palm Luxury Realty' },
        websiteUri: 'https://palmluxury.ae',
        internationalPhoneNumber: '+971 4 123 4567'
      }
    ]
  }), { status: 200 });

  const leads = await discoverFromGooglePlaces({ city: 'Dubai', country: 'AE', limit: 5 });
  assert.equal(leads.length, 1);
  assert.equal(leads[0].company, 'Palm Luxury Realty');
  assert.equal(leads[0].source, 'google_places');
  assert.equal(leads[0].country, 'AE');
});

test('parseLeadsCsv parses quoted CSV rows with headers', () => {
  const csv = [
    'company,name,email,phone,website,country,city',
    '"Skyline, LLC",Aarav,aarav@skyline.in,+919876543210,https://skyline.in,IN,Mumbai',
    'Apex Brokers,Sara,sara@apex.ae,,apex.ae,AE,Dubai'
  ].join('\n');
  const rows = parseLeadsCsv(csv);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].company, 'Skyline, LLC');
  assert.equal(rows[1].country, 'AE');
});

// ---------------------------------------------------------------------------
// 8. Live FX Rates API parser
// ---------------------------------------------------------------------------

test('fetchLiveFxRates converts INR-base rates into INR per 1 foreign unit', async () => {
  setTestEnv({});
  globalThis.fetch = async () => new Response(JSON.stringify({
    base: 'INR',
    date: '2026-12-28',
    rates: { USD: 0.0117647, EUR: 0.0108696, GBP: 0.0092593 }
  }), { status: 200 });

  const fx = await fetchLiveFxRates();
  assert.ok(fx.rates.USD > 84 && fx.rates.USD < 86, `USD rate ${fx.rates.USD}`);
  assert.ok(fx.rates.EUR > 91 && fx.rates.EUR < 93, `EUR rate ${fx.rates.EUR}`);
  assert.equal(fx.rates.INR, 1);
});
