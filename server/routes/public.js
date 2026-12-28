import express from 'express';
import rateLimit from 'express-rate-limit';
import { query } from '../db/pool.js';
import { loadEnv } from '../config/env.js';
import { escapeHtml, sanitizeText, randomToken, verifyUnsubscribeToken } from '../lib/security.js';
import { getClientIp, requireCronSecret, writeAudit } from '../middleware/auth.js';
import { addOptOut, getSettingsRow } from '../services/compliance.js';
import {
  verifyRazorpaySignature,
  verifyStripeSignature,
  verifyWhatsAppSignature,
  fromMinorUnits
} from '../services/channels.js';
import { recordContractAcceptance, recordVerifiedPayment } from '../agents/closing.js';
import { processInboundMessage } from '../agents/negotiation.js';
import { runAgent } from '../agents/runner.js';

const router = express.Router();

const publicLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false
});

// --- Public Live Chat Intake (triggers Multilingual Negotiation Agent) ---
router.post('/api/public/chat', publicLimiter, async (req, res, next) => {
  try {
    const message = sanitizeText(req.body?.message, 2000);
    if (!message) return res.status(400).json({ error: 'message is required' });
    const sessionId = sanitizeText(req.body?.sessionId || `web_${randomToken(10)}`, 80);
    const senderEmail = sanitizeText(req.body?.email || '', 180).toLowerCase();
    const senderName = sanitizeText(req.body?.name || '', 120);
    const senderCompany = sanitizeText(req.body?.company || '', 160);
    const country = sanitizeText(req.body?.country || 'IN', 2).toUpperCase() || 'IN';

    const out = await processInboundMessage({
      publicSessionId: sessionId,
      channel: 'web_chat',
      body: message,
      senderEmail,
      senderName,
      senderCompany,
      country
    });
    res.json({
      sessionId,
      reply: out.reply,
      language: out.language,
      intent: out.intent,
      dealId: out.dealId || null,
      contractUrl: out.contractUrl || null,
      paymentLinkUrl: out.paymentLinkUrl || null
    });
  } catch (err) {
    next(err);
  }
});

// --- One-Click Unsubscribe Page (GET for humans + POST for RFC 8058 mail clients) ---
async function handleUnsubscribe(req, res, next) {
  try {
    const env = loadEnv();
    const token = String(req.query.t || req.body?.t || '');
    const email = verifyUnsubscribeToken(token, env.UNSUBSCRIBE_SECRET);
    if (!email) {
      return res.status(400).send('<!doctype html><html><body style="font-family:sans-serif;padding:40px"><h2>Invalid or expired unsubscribe link.</h2></body></html>');
    }
    await addOptOut({ email, reason: 'one_click_unsubscribe', source: req.method === 'POST' ? 'rfc8058_one_click' : 'unsubscribe_link' });
    await writeAudit({ actor: email, action: 'compliance.unsubscribe', entity: 'opt_out', ip: getClientIp(req) });
    if (req.method === 'POST') {
      return res.status(200).json({ ok: true, unsubscribed: email });
    }
    return res.send(`<!doctype html><html><body style="font-family:system-ui,sans-serif;max-width:520px;margin:64px auto;padding:24px;color:#0f172a">
      <h2 style="margin:0 0 12px">You are unsubscribed</h2>
      <p style="color:#475569">${escapeHtml(email)} has been permanently removed from all outreach sequences.</p>
    </body></html>`);
  } catch (err) {
    return next(err);
  }
}

router.get('/unsubscribe', publicLimiter, handleUnsubscribe);
router.post('/unsubscribe', publicLimiter, express.urlencoded({ extended: false }), handleUnsubscribe);

// --- Public Client Payment Status & Onboarding Pages (never redirect paying clients to Operator Login) ---
router.get('/payment-status', publicLimiter, (req, res) => {
  const status = String(req.query.status || 'success').toLowerCase();
  const dealId = escapeHtml(req.query.deal || '');
  const isSuccess = status === 'success' || status === 'paid';
  const heading = isSuccess ? 'Payment Received — Thank You!' : 'Payment Cancelled';
  const accent = isSuccess ? '#0f766e' : '#b45309';
  const bg = isSuccess ? '#f0fdfa' : '#fffbeb';
  const detail = isSuccess
    ? 'We are verifying your payment via our payment gateway webhook. Once both your e-signature and verified payment settle, your Real Estate Automation Suite onboarding email will arrive automatically within a minute.'
    : 'Your checkout session was cancelled and no charge was completed. You can use the payment link from your email whenever you are ready.';

  res.status(200).send(`<!doctype html><html><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><title>${heading}</title></head>
    <body style="font-family:system-ui,sans-serif;background:#f8fafc;color:#0f172a;margin:0;padding:48px 20px">
      <div style="max-width:560px;margin:0 auto;background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:32px">
        <div style="display:inline-block;padding:6px 12px;border-radius:999px;background:${bg};color:${accent};font-weight:600;font-size:13px;margin-bottom:16px">
          ${isSuccess ? 'Checkout Complete' : 'Checkout Cancelled'}
        </div>
        <h1 style="margin:0 0 12px;font-size:24px">${heading}</h1>
        <p style="color:#475569;line-height:1.6;margin:0 0 16px">${detail}</p>
        ${dealId ? `<p style="font-size:13px;color:#64748b">Reference Deal ID: <code>${dealId}</code></p>` : ''}
      </div>
    </body></html>`);
});

router.get('/onboarding-ready', publicLimiter, async (_req, res) => {
  let companyName = 'Real Estate Automation Studio';
  let deliveryUrl = '';
  let calendarUrl = '';
  try {
    const settings = await getSettingsRow();
    if (settings) {
      companyName = settings.company_name || companyName;
      deliveryUrl = settings.onboarding_delivery_url || '';
      calendarUrl = settings.calendar_url || '';
    }
  } catch {
    // Render cleanly even if DB is temporarily unreachable
  }

  res.status(200).send(`<!doctype html><html><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><title>Onboarding Ready — ${escapeHtml(companyName)}</title></head>
    <body style="font-family:system-ui,sans-serif;background:#f8fafc;color:#0f172a;margin:0;padding:48px 20px">
      <div style="max-width:640px;margin:0 auto;background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:32px">
        <div style="display:inline-block;padding:6px 12px;border-radius:999px;background:#f0fdfa;color:#0f766e;font-weight:600;font-size:13px;margin-bottom:16px">
          Verified &amp; Unlocked
        </div>
        <h1 style="margin:0 0 12px;font-size:26px">Welcome to ${escapeHtml(companyName)}</h1>
        <p style="color:#475569;line-height:1.6">Your electronic service agreement and payment have both been verified. Your turnkey Real Estate Automation Workflow Suite (60-Second Portal Lead Router, CRM Deduplication &amp; Sync, and Multilingual WhatsApp/Email Follow-Up) is ready for deployment.</p>
        <div style="margin:24px 0;padding:20px;border-radius:8px;background:#f8fafc;border:1px solid #e2e8f0">
          <h3 style="margin:0 0 8px;font-size:16px">Next Steps</h3>
          <ol style="margin:0;padding-left:20px;color:#334155;line-height:1.8">
            <li>Download or clone the workflow pack using the button below (or reply to your welcome email if you need guided installation).</li>
            <li>Connect your CRM, portal webhook, and messaging credentials in your own account so you maintain 100% ownership.</li>
            <li>Run a test lead through the router to confirm sub-60-second response delivery.</li>
          </ol>
        </div>
        <div style="display:flex;gap:12px;flex-wrap:wrap">
          ${deliveryUrl ? `<a href="${escapeHtml(deliveryUrl)}" target="_blank" rel="noreferrer" style="background:#0f766e;color:#fff;text-decoration:none;padding:12px 20px;border-radius:8px;font-weight:600">Open Workflow Delivery Pack</a>` : ''}
          ${calendarUrl ? `<a href="${escapeHtml(calendarUrl)}" target="_blank" rel="noreferrer" style="background:#fff;color:#0f766e;border:1px solid #0f766e;text-decoration:none;padding:12px 20px;border-radius:8px;font-weight:600">Book Optional Kickoff Call</a>` : ''}
        </div>
      </div>
    </body></html>`);
});

// --- Built-in Click-to-Accept E-Signature Agreement ---
router.get('/contract/payment-preview', (req, res) => {
  const dealId = escapeHtml(req.query.deal || '');
  res.send(`<!doctype html><html><body style="font-family:system-ui,sans-serif;max-width:560px;margin:64px auto;padding:24px;color:#0f172a">
    <h2>Dry-Run / Pending Gateway Preview</h2>
    <p style="color:#475569">Deal ID: <code>${dealId}</code>. Configure RAZORPAY_KEY_ID, STRIPE_SECRET_KEY, or PAYPAL_CLIENT_ID in your environment variables and switch to LIVE mode to generate real hosted checkout links.</p>
  </body></html>`);
});

router.get('/contract/:token', publicLimiter, async (req, res, next) => {
  try {
    const { rows } = await query(
      `SELECT c.*, d.currency, d.amount, d.status AS deal_status, l.company
       FROM contracts c
       JOIN deals d ON d.id = c.deal_id
       JOIN leads l ON l.id = d.lead_id
       WHERE c.token = $1`,
      [req.params.token]
    );
    const c = rows[0];
    if (!c) return res.status(404).send('Agreement not found.');

    const signedBanner = c.signed_at
      ? `<div style="background:#f0fdfa;border:1px solid #0f766e;padding:16px;border-radius:8px;margin-bottom:24px">
          <strong>Signed & Verified</strong> by ${escapeHtml(c.signer_name)} (${escapeHtml(c.signer_email)}) on ${escapeHtml(new Date(c.signed_at).toISOString())}.
          <br/><small>SHA-256: <code>${escapeHtml(c.agreement_sha256)}</code></small>
         </div>`
      : `<form method="POST" action="/contract/${escapeHtml(c.token)}/accept" style="display:grid;gap:12px;margin-top:24px;padding:20px;border:1px solid #e2e8f0;border-radius:8px;background:#fff">
          <label>Full Legal Name <input name="signerName" required style="width:100%;padding:10px;border:1px solid #cbd5e1;border-radius:6px;margin-top:4px" /></label>
          <label>Work Email <input type="email" name="signerEmail" required style="width:100%;padding:10px;border:1px solid #cbd5e1;border-radius:6px;margin-top:4px" /></label>
          <label style="display:flex;gap:8px;align-items:center"><input type="checkbox" name="agree" value="yes" required /> I accept the terms above electronically.</label>
          <button type="submit" style="background:#0f766e;color:#fff;border:none;padding:12px 20px;border-radius:6px;font-weight:600;cursor:pointer">Accept & E-Sign Agreement</button>
        </form>`;

    res.send(`<!doctype html><html><head><title>Service Agreement — ${escapeHtml(c.company)}</title></head>
      <body style="font-family:system-ui,sans-serif;background:#f8fafc;color:#0f172a;margin:0;padding:32px">
        <div style="max-width:720px;margin:0 auto">
          <h1 style="margin:0 0 8px">Service Agreement</h1>
          <p style="color:#475569;margin:0 0 24px">Client: ${escapeHtml(c.company)} · Total: ${escapeHtml(c.currency)} ${escapeHtml(c.amount)}</p>
          ${signedBanner}
          <pre style="white-space:pre-wrap;background:#fff;border:1px solid #e2e8f0;padding:24px;border-radius:8px;line-height:1.6;font-family:inherit">${escapeHtml(c.agreement_text)}</pre>
          <p style="font-size:12px;color:#64748b;margin-top:16px">Document Integrity SHA-256: <code>${escapeHtml(c.agreement_sha256)}</code></p>
        </div>
      </body></html>`);
  } catch (err) {
    next(err);
  }
});

router.post('/contract/:token/accept', publicLimiter, express.urlencoded({ extended: false }), async (req, res, next) => {
  try {
    const isFormSubmit = String(req.headers['content-type'] || '').includes('application/x-www-form-urlencoded');
    if ((isFormSubmit || req.body?.agree !== undefined) && req.body?.agree !== 'yes' && req.body?.agree !== true) {
      return res.status(400).json({ error: 'Electronic agreement checkbox acceptance (agree=yes) is required' });
    }
    const signerName = sanitizeText(req.body?.signerName, 120);
    const signerEmail = sanitizeText(req.body?.signerEmail, 180).toLowerCase();
    if (!signerName || !signerEmail.includes('@')) {
      return res.status(400).json({ error: 'Valid signerName and signerEmail are required' });
    }
    const result = await recordContractAcceptance({
      token: req.params.token,
      signerName,
      signerEmail,
      ip: getClientIp(req),
      userAgent: String(req.headers['user-agent'] || '').slice(0, 240)
    });
    await writeAudit({ actor: signerEmail, action: 'contract.signed', entity: 'deal', entityId: result.dealId, detail: { sha256: result.sha256 }, ip: getClientIp(req) });
    if (req.headers.accept?.includes('application/json')) {
      return res.json({ ok: true, ...result });
    }
    res.redirect(`/contract/${encodeURIComponent(req.params.token)}`);
  } catch (err) {
    next(err);
  }
});

// --- HMAC-Verified Payment Webhooks (NEVER accept screenshots as payment proof) ---
router.post('/api/webhooks/razorpay', async (req, res, next) => {
  try {
    const env = loadEnv();
    const sig = String(req.headers['x-razorpay-signature'] || '');
    const rawBody = req.rawBody || JSON.stringify(req.body || {});
    if (!verifyRazorpaySignature(rawBody, sig, env.RAZORPAY_WEBHOOK_SECRET)) {
      return res.status(401).json({ error: 'Invalid Razorpay HMAC signature' });
    }
    const event = req.body?.event || '';
    const entity = req.body?.payload?.payment?.entity || req.body?.payload?.payment_link?.entity || {};
    const dealId = entity?.notes?.deal_id || req.body?.payload?.payment_link?.entity?.reference_id;
    if ((event === 'payment.captured' || event === 'payment_link.paid') && dealId) {
      const currency = String(entity.currency || 'INR').toUpperCase();
      const out = await recordVerifiedPayment({
        dealId,
        provider: 'razorpay',
        externalId: String(entity.id || `rzp_${Date.now()}`),
        currency,
        amount: fromMinorUnits(entity.amount, currency),
        verifiedVia: 'razorpay_hmac_sha256',
        rawPayload: req.body
      });
      await writeAudit({ actor: 'webhook:razorpay', action: 'payment.verified', entity: 'deal', entityId: dealId, detail: { event }, ip: getClientIp(req) });
      return res.json({ ok: true, finalized: out });
    }
    res.json({ ok: true, ignored: true });
  } catch (err) {
    next(err);
  }
});

router.post('/api/webhooks/stripe', async (req, res, next) => {
  try {
    const env = loadEnv();
    const sig = String(req.headers['stripe-signature'] || '');
    const rawBody = req.rawBody || JSON.stringify(req.body || {});
    if (!verifyStripeSignature(rawBody, sig, env.STRIPE_WEBHOOK_SECRET)) {
      return res.status(401).json({ error: 'Invalid Stripe webhook signature' });
    }
    const eventType = req.body?.type || '';
    const obj = req.body?.data?.object || {};
    const dealId = obj?.metadata?.deal_id;
    const isSettled =
      (eventType === 'checkout.session.completed' && obj.payment_status === 'paid') ||
      eventType === 'checkout.session.async_payment_succeeded';

    if (isSettled && dealId) {
      const currency = String(obj.currency || 'USD').toUpperCase();
      const out = await recordVerifiedPayment({
        dealId,
        provider: 'stripe',
        externalId: String(obj.id || `str_${Date.now()}`),
        currency,
        amount: fromMinorUnits(obj.amount_total, currency),
        verifiedVia: 'stripe_hmac_sha256',
        rawPayload: req.body
      });
      await writeAudit({ actor: 'webhook:stripe', action: 'payment.verified', entity: 'deal', entityId: dealId, detail: { eventType }, ip: getClientIp(req) });
      return res.json({ ok: true, finalized: out });
    }
    res.json({ ok: true, ignored: true });
  } catch (err) {
    next(err);
  }
});

router.post('/api/webhooks/paypal', async (req, res, next) => {
  try {
    const env = loadEnv();
    if (!env.PAYPAL_CLIENT_ID || !env.PAYPAL_CLIENT_SECRET || !env.PAYPAL_WEBHOOK_ID) {
      return res.status(503).json({ error: 'PayPal webhook verification not configured' });
    }
    const base = env.PAYPAL_ENV === 'live' ? 'https://api-m.paypal.com' : 'https://api-m.sandbox.paypal.com';
    const tokenRes = await fetch(`${base}/v1/oauth2/token`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from(`${env.PAYPAL_CLIENT_ID}:${env.PAYPAL_CLIENT_SECRET}`).toString('base64')}`,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: 'grant_type=client_credentials',
      signal: AbortSignal.timeout(12000)
    });
    if (!tokenRes.ok) return res.status(401).json({ error: 'PayPal auth failed' });
    const { access_token: accessToken } = await tokenRes.json();

    const verifyRes = await fetch(`${base}/v1/notifications/verify-webhook-signature`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        auth_algo: req.headers['paypal-auth-algo'],
        cert_url: req.headers['paypal-cert-url'],
        transmission_id: req.headers['paypal-transmission-id'],
        transmission_sig: req.headers['paypal-transmission-sig'],
        transmission_time: req.headers['paypal-transmission-time'],
        webhook_id: env.PAYPAL_WEBHOOK_ID,
        webhook_event: req.body
      }),
      signal: AbortSignal.timeout(12000)
    });
    const verifyData = await verifyRes.json();
    if (verifyData?.verification_status !== 'SUCCESS') {
      return res.status(401).json({ error: 'Invalid PayPal webhook signature' });
    }
    const resource = req.body?.resource || {};
    const dealId = resource.custom_id;
    if (req.body?.event_type === 'PAYMENT.CAPTURE.COMPLETED' && dealId) {
      const out = await recordVerifiedPayment({
        dealId,
        provider: 'paypal',
        externalId: String(resource.id || `pp_${Date.now()}`),
        currency: String(resource.amount?.currency_code || 'USD').toUpperCase(),
        amount: Number(resource.amount?.value || 0),
        verifiedVia: 'paypal_api_verify',
        rawPayload: req.body
      });
      await writeAudit({ actor: 'webhook:paypal', action: 'payment.verified', entity: 'deal', entityId: dealId, ip: getClientIp(req) });
      return res.json({ ok: true, finalized: out });
    }
    res.json({ ok: true, ignored: true });
  } catch (err) {
    next(err);
  }
});

// --- WhatsApp Cloud API Webhook (Inbound opt-in replies) ---
router.get('/api/webhooks/whatsapp', (req, res) => {
  const env = loadEnv();
  if (req.query['hub.mode'] === 'subscribe' && req.query['hub.verify_token'] === env.WHATSAPP_VERIFY_TOKEN && env.WHATSAPP_VERIFY_TOKEN) {
    return res.status(200).send(req.query['hub.challenge']);
  }
  return res.status(403).json({ error: 'Verification failed' });
});

router.post('/api/webhooks/whatsapp', async (req, res, next) => {
  try {
    const env = loadEnv();
    const rawBody = req.rawBody || JSON.stringify(req.body || {});
    if (!verifyWhatsAppSignature(rawBody, String(req.headers['x-hub-signature-256'] || ''), env.WHATSAPP_APP_SECRET)) {
      return res.status(401).json({ error: 'Invalid WhatsApp webhook signature' });
    }
    const msg = req.body?.entry?.[0]?.changes?.[0]?.value?.messages?.[0];
    if (msg?.text?.body && msg?.from) {
      // Inbound WhatsApp contact implies opt-in for service reply
      const { rows } = await query(`SELECT id FROM leads WHERE REGEXP_REPLACE(phone, '[^0-9]', '', 'g') LIKE '%' || $1 LIMIT 1`, [String(msg.from).slice(-10)]);
      if (rows[0]) {
        await query(`UPDATE leads SET consent_whatsapp = TRUE WHERE id = $1`, [rows[0].id]);
      }
      await processInboundMessage({
        leadId: rows[0]?.id || null,
        publicSessionId: rows[0] ? null : `wa_${msg.from}`,
        channel: 'whatsapp',
        body: msg.text.body,
        senderPhone: String(msg.from)
      });
    }
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// --- Cron Endpoints (GitHub Actions hourly / job triggers) ---
const JOB_TO_AGENT = {
  discover: 'lead_hunter',
  outreach: 'marketing',
  inbound: 'negotiation',
  closing: 'closing',
  pricing: 'pricing',
  compliance: 'compliance'
};

router.post('/api/cron/tick', requireCronSecret, async (req, res, next) => {
  try {
    const order = ['pricing', 'marketing', 'negotiation', 'closing', 'compliance'];
    if (req.body?.includeDiscover === true) {
      order.unshift('lead_hunter');
    }
    const results = {};
    for (const agent of order) {
      results[agent] = await runAgent(agent, {
        trigger: 'cron',
        actor: 'cron:tick',
        ip: getClientIp(req),
        params: agent === 'lead_hunter' ? (req.body?.discoverParams || {}) : {}
      });
    }
    res.json({ ok: true, results });
  } catch (err) {
    next(err);
  }
});

router.post('/api/cron/:job', requireCronSecret, async (req, res, next) => {
  try {
    const agent = JOB_TO_AGENT[req.params.job];
    if (!agent) return res.status(404).json({ error: `Unknown cron job: ${req.params.job}` });
    const run = await runAgent(agent, {
      trigger: 'cron',
      actor: `cron:${req.params.job}`,
      ip: getClientIp(req),
      params: req.body?.params || {}
    });
    res.json({ ok: true, run });
  } catch (err) {
    next(err);
  }
});

export default router;
