import test from 'node:test';
import assert from 'node:assert/strict';
import {
  GLOBAL_DISCOVERY_ROTATION,
  pickNextDiscoveryTarget,
  extractPublicEmails,
  discoverFromOsm,
  resetLeadHunterState
} from '../server/agents/leadHunter.js';
import {
  HUMAN_SEQUENCE_STEPS,
  buildHumanObservation,
  getMarketPriorityRank,
  formatHumanFooter
} from '../server/agents/marketing.js';
import { formatNegotiationDisclosure, LOCALIZED_TEMPLATES } from '../server/agents/negotiation.js';
import { resolveSmtpTransportOptions, sendEmail } from '../server/services/channels.js';
import { resetEnvCache } from '../server/config/env.js';

const realFetch = globalThis.fetch;

test.afterEach(() => {
  globalThis.fetch = realFetch;
  resetLeadHunterState();
  delete process.env.OVERPASS_MIRRORS;
  delete process.env.GMAIL_SCRIPT_URL;
  delete process.env.GMAIL_SCRIPT_SECRET;
  delete process.env.BREVO_API_KEY;
  delete process.env.RESEND_API_KEY;
  delete process.env.DATABASE_URL;
  resetEnvCache();
});

test('High-paying global markets (US/UK/UAE/CH/AU/SG) come first in discovery rotation and outreach priority', () => {
  const highPaying = new Set(['CH', 'US', 'GB', 'AE', 'AU', 'SG', 'DE', 'NL', 'IE', 'FR']);
  const firstTen = GLOBAL_DISCOVERY_ROTATION.slice(0, 10);
  assert.ok(firstTen.every((t) => highPaying.has(t.country)), `First 10 markets should be high-paying global hubs: ${firstTen.map((t) => t.country).join(',')}`);

  const picked = pickNextDiscoveryTarget([], ['CA']);
  assert.ok(highPaying.has(picked.country), `First auto target should be high-paying, got ${picked.country}`);

  assert.ok(getMarketPriorityRank('CH') > getMarketPriorityRank('IN'));
  assert.ok(getMarketPriorityRank('US') > getMarketPriorityRank('IN'));
  assert.ok(getMarketPriorityRank('AE') > getMarketPriorityRank('IN'));
  assert.ok(getMarketPriorityRank('GB') > getMarketPriorityRank('IN'));
});

test('extractPublicEmails mines JSON-LD, obfuscated [at], HTML entities, and prefers own domain', () => {
  const html = `
    <html>
      <script type="application/ld+json">{"@type":"RealEstateAgent","email":"broker@mayfairhomes.co.uk"}</script>
      <body>
        <p>Support: help@thirdpartywidget.io</p>
        <p>Write us at sales [at] dubaiestates.ae or hello&#64;prestige-realty.com</p>
        <p>Ignore: noreply@mayfairhomes.co.uk, icon@2x.png, test@sentry.io</p>
      </body>
    </html>
  `;
  const emails = extractPublicEmails(html, 'mayfairhomes.co.uk');
  assert.equal(emails[0], 'broker@mayfairhomes.co.uk', 'Should prioritize matching agency domain email');
  assert.ok(emails.includes('sales@dubaiestates.ae'), 'Should decode [at] obfuscation');
  assert.ok(emails.includes('hello@prestige-realty.com'), 'Should decode &#64; HTML entity');
  assert.ok(!emails.some((e) => e.includes('noreply') || e.includes('sentry') || e.endsWith('.png')));
});

test('discoverFromOsm queries estate_agent offices, shops, and property_management for 3x free yield', async () => {
  let capturedBody = '';
  process.env.OVERPASS_MIRRORS = 'https://mock.overpass.test/api/interpreter';
  globalThis.fetch = async (_url, init) => {
    capturedBody = decodeURIComponent(String(init?.body || ''));
    return new Response(JSON.stringify({ elements: [{ tags: { name: 'Mayfair Prime Realty' } }] }), { status: 200 });
  };
  await discoverFromOsm({ city: 'London', country: 'GB', limit: 15 });
  assert.match(capturedBody, /"office"="estate_agent"/);
  assert.match(capturedBody, /"shop"="estate_agent"/);
  assert.match(capturedBody, /"office"="property_management"/);
});

test('buildHumanObservation writes natural human prose with zero snake_case or AI buzzwords', () => {
  const obs1 = buildHumanObservation({ company: 'Mayfair Prime', city: 'London', techGaps: ['no_crm', 'no_chat', 'no_whatsapp', 'no_booking'] });
  assert.ok(!/no_crm|no_chat|no_whatsapp|no_booking|automation opportunities/i.test(obs1), `Robotic text leaked: ${obs1}`);
  assert.ok(obs1.length >= 30 && obs1.length <= 240);

  const obs2 = buildHumanObservation({ company: 'Desert Villas', city: 'Dubai', techGaps: ['no_website'] });
  assert.ok(!/no_website/i.test(obs2));
});

test('HUMAN_SEQUENCE_STEPS are short, conversational, and free of AI clichés', () => {
  assert.equal(HUMAN_SEQUENCE_STEPS.length, 4);
  const banned = /\b(turnkey|ready-made|deduplication|lock-in|i hope this email finds you well|delve|leverage|synergy|ai-assisted client acquisition studio)\b/i;
  for (const st of HUMAN_SEQUENCE_STEPS) {
    assert.ok(Array.isArray(st.subjectVariants) && st.subjectVariants.length >= 2);
    assert.ok(!banned.test(st.body), `Step ${st.step} contains robotic buzzword: ${st.body}`);
    const words = st.body.trim().split(/\s+/).length;
    assert.ok(words <= 115, `Step ${st.step} too long for human cold email (${words} words)`);
  }
});

test('formatHumanFooter omits AI disclosure when disabled and avoids spammy opt-out wording', () => {
  const noAi = formatHumanFooter({ aiDisclosure: false, physicalAddress: '14 Baker St, London', unsubUrl: 'https://example.com/u' });
  assert.ok(!/AI|bot|studio/i.test(noAi));
  assert.ok(!/TO OPT OUT IMMEDIATELY/i.test(noAi));
  assert.match(noAi, /14 Baker St, London/);
  assert.match(noAi, /https:\/\/example\.com\/u/);
});

test('Negotiation copy sounds like an intelligent human closer and respects aiDisclosure flag', () => {
  const replyEn = LOCALIZED_TEMPLATES.en.interested('USD 2,000');
  assert.ok(!/turnkey|deduplication|retainers that lock you/i.test(replyEn), `Robotic pitch in EN: ${replyEn}`);

  const plain = formatNegotiationDisclosure('Hi there, happy to help.', { lang: 'en', aiDisclosure: false });
  assert.equal(plain, 'Hi there, happy to help.');

  const disclosed = formatNegotiationDisclosure('Hi there, happy to help.', { lang: 'en', aiDisclosure: true });
  assert.ok(!disclosed.startsWith('[AI'), 'Should not lead with harsh [AI ...] bracket tag');
  assert.match(disclosed, /AI/i);
});

test('resolveSmtpTransportOptions enforces IPv4 and smart TLS for ports 465 vs 587', () => {
  const p587 = resolveSmtpTransportOptions({ SMTP_HOST: 'smtp.gmail.com', SMTP_PORT: 587, SMTP_SECURE: 'true', SMTP_USER: 'u', SMTP_PASS: 'p' });
  assert.equal(p587.secure, false);
  assert.equal(p587.requireTLS, true);
  assert.equal(p587.family, 4);

  const p465 = resolveSmtpTransportOptions({ SMTP_HOST: 'smtp.gmail.com', SMTP_PORT: 465, SMTP_SECURE: 'false', SMTP_USER: 'u', SMTP_PASS: 'p' });
  assert.equal(p465.secure, true);
  assert.equal(p465.family, 4);
});

test('sendEmail delivers over HTTPS port 443 via Brevo API and Resend API when configured', async () => {
  process.env.DATABASE_URL = 'postgres://localhost:5432/test';
  process.env.BREVO_API_KEY = 'xkeysib-test-brevo';
  resetEnvCache();

  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), headers: init?.headers || {}, body: JSON.parse(init?.body || '{}') });
    return new Response(JSON.stringify({ messageId: '<brevo-123@relay>', id: 'resend-456' }), { status: 201 });
  };

  const bRes = await sendEmail({
    to: 'broker@mayfair.co.uk',
    subject: 'Quick question',
    text: 'Hi team',
    fromName: 'Sanuj',
    fromEmail: 'sanuj@example.com',
    unsubscribeUrl: 'https://ai-estate-os.onrender.com/unsubscribe?t=1',
    dryRun: false
  });
  assert.equal(bRes.status, 'sent');
  assert.equal(bRes.messageId, '<brevo-123@relay>');
  assert.equal(calls[0].url, 'https://api.brevo.com/v3/smtp/email');
  assert.equal(calls[0].headers['api-key'], 'xkeysib-test-brevo');
  assert.equal(calls[0].body.replyTo.email, 'sanuj@example.com');
  assert.match(calls[0].body.headers['List-Unsubscribe'], /unsubscribe/);

  delete process.env.BREVO_API_KEY;
  process.env.RESEND_API_KEY = 're_test_123';
  resetEnvCache();

  const rRes = await sendEmail({
    to: 'broker@dubai.ae',
    subject: 'Quick question',
    text: 'Hi team',
    fromName: 'Sanuj',
    fromEmail: 'sanuj@example.com',
    dryRun: false
  });
  assert.equal(rRes.status, 'sent');
  assert.equal(rRes.messageId, 'resend-456');
  assert.equal(calls[1].url, 'https://api.resend.com/emails');
  assert.equal(calls[1].headers.Authorization, 'Bearer re_test_123');
});

test('sendEmail delivers via Gmail Apps Script HTTPS relay first and falls back to Brevo if quota is hit', async () => {
  process.env.DATABASE_URL = 'postgres://localhost:5432/test';
  process.env.GMAIL_SCRIPT_URL = 'https://script.google.com/macros/s/AKfycb_test/exec';
  process.env.GMAIL_SCRIPT_SECRET = 'relay-secret-999';
  process.env.BREVO_API_KEY = 'xkeysib-fallback';
  resetEnvCache();

  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(init?.body || '{}') });
    if (calls.length === 1) {
      return new Response(JSON.stringify({ ok: true, messageId: 'gas-777', remainingQuota: 99 }), { status: 200 });
    }
    if (String(url).includes('script.google.com')) {
      return new Response(JSON.stringify({ ok: false, error: 'Service invoked too many times for one day: email.' }), { status: 200 });
    }
    return new Response(JSON.stringify({ messageId: '<brevo-fallback@relay>' }), { status: 201 });
  };

  // Primary Gmail Apps Script succeeds without touching Brevo
  const gRes = await sendEmail({
    to: 'broker@zurich.ch',
    subject: 'Quick question',
    text: 'Hi team',
    fromName: 'Sanuj',
    fromEmail: 'sanuj@gmail.com',
    dryRun: false
  });
  assert.equal(gRes.status, 'sent');
  assert.equal(gRes.messageId, 'gas-777');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.secret, 'relay-secret-999');

  // If Gmail script hits quota, seamlessly falls over to Brevo
  const fRes = await sendEmail({
    to: 'broker2@zurich.ch',
    subject: 'Quick question',
    text: 'Hi team',
    fromName: 'Sanuj',
    fromEmail: 'sanuj@gmail.com',
    dryRun: false
  });
  assert.equal(fRes.status, 'sent');
  assert.equal(fRes.messageId, '<brevo-fallback@relay>');
  assert.equal(calls.length, 3);
});



