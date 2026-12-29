import nodemailer from 'nodemailer';
import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import { loadEnv } from '../config/env.js';
import { hmacSha256Hex, timingSafeEqualStr } from '../lib/security.js';
import { incrementUsage } from './budget.js';

const ZERO_DECIMAL_CURRENCIES = new Set([
  'BIF', 'CLP', 'DJF', 'GNF', 'JPY', 'KMF', 'KRW', 'MGA',
  'PYG', 'RWF', 'UGX', 'VND', 'VUV', 'XAF', 'XOF', 'XPF'
]);

const AUTOMATED_LOCAL_PARTS = /^(no-?reply|donotreply|mailer-daemon|postmaster|bounce[s]?|auto-?reply|notifications?|newsletter|daemon|root|bounces?\+.*)$/i;
const STRIPE_TIMESTAMP_TOLERANCE_SEC = 300;

let smtpTransporter = null;

export function toMinorUnits(amount, currency = 'USD') {
  const code = String(currency || 'USD').toUpperCase();
  const num = Number(amount);
  if (ZERO_DECIMAL_CURRENCIES.has(code)) return Math.round(num);
  return Math.round(num * 100);
}

export function fromMinorUnits(minorAmount, currency = 'USD') {
  const code = String(currency || 'USD').toUpperCase();
  const num = Number(minorAmount || 0);
  if (ZERO_DECIMAL_CURRENCIES.has(code)) return num;
  return Number((num / 100).toFixed(2));
}

export function isAutomatedSender({
  fromEmail = '',
  subject = '',
  autoSubmitted = '',
  precedence = '',
  listUnsubscribe = '',
  ownEmails = []
} = {}) {
  const addr = String(fromEmail || '').trim().toLowerCase();
  if (!addr || !addr.includes('@')) return true;

  const ownSet = new Set(ownEmails.map((e) => String(e || '').trim().toLowerCase()).filter(Boolean));
  if (ownSet.has(addr)) return true;

  const [local] = addr.split('@');
  if (AUTOMATED_LOCAL_PARTS.test(local)) return true;

  const autoSub = String(autoSubmitted || '').trim().toLowerCase();
  if (autoSub && autoSub !== 'no') return true;

  const prec = String(precedence || '').trim().toLowerCase();
  if (['bulk', 'junk', 'list', 'auto_reply'].includes(prec)) return true;

  if (String(listUnsubscribe || '').trim().length > 0) return true;
  if (/^(delivery status notification|undelivered mail|mail delivery failed|automatic reply|out of office)/i.test(String(subject || '').trim())) {
    return true;
  }
  return false;
}

const EMAIL_ADDR_RE = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]{2,}$/;

export function isValidEmailAddress(email) {
  return EMAIL_ADDR_RE.test(String(email || '').trim());
}

export function resolveSmtpTransportOptions(env) {
  const port = Number(env.SMTP_PORT) || 465;
  // Port 465 is always implicit TLS; port 587 is always STARTTLS (never implicit SSL, which hangs for 10s)
  const secure = port === 465 ? true : port === 587 ? false : String(env.SMTP_SECURE) !== 'false';
  return {
    host: env.SMTP_HOST,
    port,
    secure,
    ...(port === 587 ? { requireTLS: true } : {}),
    family: 4,
    connectionTimeout: 8000,
    greetingTimeout: 8000,
    socketTimeout: 12000,
    auth: { user: env.SMTP_USER, pass: env.SMTP_PASS }
  };
}

function getTransporter() {
  const env = loadEnv();
  if (!env.SMTP_HOST || !env.SMTP_USER || !env.SMTP_PASS) return null;
  if (!smtpTransporter) {
    smtpTransporter = nodemailer.createTransport(resolveSmtpTransportOptions(env));
  }
  return smtpTransporter;
}

async function sendViaGmailScript({ scriptUrl, secret, to, subject, text, senderLabel, senderAddr }) {
  const res = await fetch(scriptUrl, {
    method: 'POST',
    redirect: 'follow',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      secret,
      to,
      subject,
      text,
      fromName: senderLabel,
      replyTo: isValidEmailAddress(senderAddr) ? senderAddr : ''
    }),
    signal: AbortSignal.timeout(20000)
  });
  const raw = await res.text();
  let data = null;
  try {
    data = JSON.parse(raw);
  } catch {
    return {
      status: 'failed',
      error: `Gmail Script HTTP ${res.status}: returned non-JSON (set Web App access to "Anyone" and use the /exec URL)`
    };
  }
  if (!res.ok || !data?.ok) {
    return { status: 'failed', error: `Gmail Script error: ${data?.error || `HTTP ${res.status}`}` };
  }
  await incrementUsage('emails_sent', 1).catch(() => {});
  return { status: 'sent', messageId: data.messageId || `gas-${Date.now()}` };
}

async function sendViaBrevo({ apiKey, to, subject, text, senderLabel, senderAddr, headers }) {
  const res = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'api-key': String(apiKey).trim()
    },
    body: JSON.stringify({
      sender: { name: senderLabel, email: senderAddr },
      replyTo: { name: senderLabel, email: senderAddr },
      to: [{ email: to }],
      subject,
      textContent: text,
      ...(Object.keys(headers).length ? { headers } : {})
    }),
    signal: AbortSignal.timeout(15000)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    return { status: 'failed', error: `Brevo HTTP ${res.status}: ${data.message || data.code || 'send failed'}` };
  }
  await incrementUsage('emails_sent', 1).catch(() => {});
  return { status: 'sent', messageId: data.messageId || '' };
}

async function sendViaResend({ apiKey, to, subject, text, senderLabel, senderAddr, headers }) {
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${String(apiKey).trim()}`
    },
    body: JSON.stringify({
      from: `"${String(senderLabel).replace(/"/g, '')}" <${senderAddr}>`,
      to: [to],
      reply_to: senderAddr,
      subject,
      text,
      ...(Object.keys(headers).length ? { headers } : {})
    }),
    signal: AbortSignal.timeout(15000)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    return { status: 'failed', error: `Resend HTTP ${res.status}: ${data.message || data.name || 'send failed'}` };
  }
  await incrementUsage('emails_sent', 1).catch(() => {});
  return { status: 'sent', messageId: data.id || '' };
}

export async function sendEmail({ to, subject, text, fromName, fromEmail, unsubscribeUrl, dryRun = true }) {
  const cleanTo = String(to || '').trim().toLowerCase();
  if (!isValidEmailAddress(cleanTo)) {
    return { status: 'failed', error: `Invalid recipient email address: "${to}"` };
  }
  if (dryRun) {
    return { status: 'simulated', messageId: `sim-${Date.now()}` };
  }
  const env = loadEnv();
  const senderAddr = fromEmail || env.SMTP_FROM_EMAIL || env.SMTP_USER;
  const senderLabel = fromName || env.SMTP_FROM_NAME || 'Real Estate Automation Studio';

  const headers = unsubscribeUrl
    ? { 'List-Unsubscribe': `<${unsubscribeUrl}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' }
    : {};

  // Prefer HTTPS Email channels (port 443) so Render Free / cloud hosts that block SMTP ports 25/465/587 deliver reliably.
  // Priority 1: Personal Gmail Apps Script HTTPS Relay (100/day direct from Gmail Sent box, zero approval needed)
  let primaryError = '';
  if (env.GMAIL_SCRIPT_URL) {
    try {
      const gasRes = await sendViaGmailScript({
        scriptUrl: String(env.GMAIL_SCRIPT_URL).trim(),
        secret: String(env.GMAIL_SCRIPT_SECRET || env.CRON_SECRET || '').trim(),
        to: cleanTo,
        subject,
        text,
        senderLabel,
        senderAddr
      });
      if (gasRes.status === 'sent') return gasRes;
      primaryError = gasRes.error || 'Gmail Script send failed';
    } catch (err) {
      primaryError = `Gmail Script network error: ${String(err.message || err).slice(0, 220)}`;
    }
  }

  // Priority 2: Brevo HTTPS API (300/day free once activated)
  if (env.BREVO_API_KEY) {
    if (!isValidEmailAddress(senderAddr)) {
      return { status: 'failed', error: primaryError || 'Sender email must be configured in Settings or SMTP_FROM_EMAIL for Brevo' };
    }
    try {
      const brevoRes = await sendViaBrevo({ apiKey: env.BREVO_API_KEY, to: cleanTo, subject, text, senderLabel, senderAddr, headers });
      if (brevoRes.status === 'sent') return brevoRes;
      return { status: 'failed', error: primaryError ? `${primaryError} | Fallback ${brevoRes.error}` : brevoRes.error };
    } catch (err) {
      const bErr = `Brevo network error: ${String(err.message || err).slice(0, 220)}`;
      return { status: 'failed', error: primaryError ? `${primaryError} | Fallback ${bErr}` : bErr };
    }
  }

  // Priority 3: Resend HTTPS API (100/day free with verified domain)
  if (env.RESEND_API_KEY) {
    if (!isValidEmailAddress(senderAddr)) {
      return { status: 'failed', error: primaryError || 'Sender email must be configured in Settings or SMTP_FROM_EMAIL for Resend' };
    }
    try {
      const resendRes = await sendViaResend({ apiKey: env.RESEND_API_KEY, to: cleanTo, subject, text, senderLabel, senderAddr, headers });
      if (resendRes.status === 'sent') return resendRes;
      return { status: 'failed', error: primaryError ? `${primaryError} | Fallback ${resendRes.error}` : resendRes.error };
    } catch (err) {
      const rErr = `Resend network error: ${String(err.message || err).slice(0, 220)}`;
      return { status: 'failed', error: primaryError ? `${primaryError} | Fallback ${rErr}` : rErr };
    }
  }

  if (primaryError) {
    return { status: 'failed', error: primaryError };
  }

  const transporter = getTransporter();
  if (!transporter) {
    return { status: 'failed', error: 'No email transport configured (set GMAIL_SCRIPT_URL, BREVO_API_KEY, RESEND_API_KEY, or SMTP_*)' };
  }

  try {
    const info = await transporter.sendMail({
      from: `"${String(senderLabel).replace(/"/g, '')}" <${senderAddr}>`,
      to: cleanTo,
      subject,
      text,
      headers
    });
    await incrementUsage('emails_sent', 1).catch(() => {});
    return { status: 'sent', messageId: info.messageId || '' };
  } catch (err) {
    // Reset cached transporter so a dropped socket or stale auth session doesn't poison subsequent emails
    smtpTransporter = null;
    const rawDetail = String(err.response || err.message || 'SMTP send failed');
    const detail = /timeout|ETIMEDOUT|ECONNREFUSED/i.test(rawDetail)
      ? `${rawDetail} (Render Free blocks SMTP ports 25/465/587 — add free BREVO_API_KEY for HTTPS delivery)`
      : rawDetail;
    console.warn(`[channels] SMTP send failed to ${cleanTo}: ${detail}`);
    return { status: 'failed', error: detail.slice(0, 300) };
  }
}

export async function fetchUnreadImapReplies({ limit = 20, ownEmails = [], shouldProcess = null } = {}) {
  const env = loadEnv();
  if (!env.IMAP_HOST || !env.IMAP_USER || !env.IMAP_PASS) {
    return { configured: false, replies: [], skipped: 0 };
  }
  const allOwn = [env.SMTP_FROM_EMAIL, env.SMTP_USER, env.IMAP_USER, ...ownEmails].filter(Boolean);
  const client = new ImapFlow({
    host: env.IMAP_HOST,
    port: env.IMAP_PORT,
    secure: true,
    auth: { user: env.IMAP_USER, pass: env.IMAP_PASS },
    logger: false
  });
  const replies = [];
  let skipped = 0;
  try {
    await client.connect();
    const lock = await client.getMailboxLock('INBOX');
    try {
      const uids = await client.search({ seen: false });
      for (const uid of uids.slice(-limit)) {
        const msg = await client.fetchOne(uid, { source: true });
        if (!msg?.source) continue;
        const parsed = await simpleParser(msg.source);
        const fromEmail = parsed.from?.value?.[0]?.address?.toLowerCase() || '';
        const text = (parsed.text || '').trim();
        const subject = parsed.subject || '';
        const autoSubmitted = parsed.headers?.get('auto-submitted') || '';
        const precedence = parsed.headers?.get('precedence') || '';
        const listUnsubscribe = parsed.headers?.get('list-unsubscribe') || '';

        if (isAutomatedSender({ fromEmail, subject, autoSubmitted, precedence, listUnsubscribe, ownEmails: allOwn })) {
          skipped += 1;
          continue;
        }
        if (!fromEmail || !text) {
          skipped += 1;
          continue;
        }
        if (typeof shouldProcess === 'function') {
          const allowed = await shouldProcess({ fromEmail, subject });
          if (!allowed) {
            skipped += 1;
            continue;
          }
        }

        replies.push({
          uid,
          fromEmail,
          fromName: parsed.from?.value?.[0]?.name || '',
          subject,
          text: text.slice(0, 4000)
        });
        await client.messageFlagsAdd(uid, ['\\Seen']);
      }
    } finally {
      lock.release();
    }
    await client.logout();
    return { configured: true, replies, skipped };
  } catch (err) {
    return { configured: true, replies, skipped, error: err.message };
  }
}

export async function sendWhatsAppMessage({
  toPhone,
  body,
  templateName = '',
  templateLang = '',
  templateParams = [],
  dryRun = true
}) {
  if (dryRun) {
    return { status: 'simulated', externalId: `wa-sim-${Date.now()}` };
  }
  const env = loadEnv();
  if (!env.WHATSAPP_TOKEN || !env.WHATSAPP_PHONE_NUMBER_ID) {
    return { status: 'failed', error: 'WhatsApp Cloud API not configured' };
  }
  const cleanPhone = String(toPhone || '').replace(/[^\d]/g, '');
  if (!cleanPhone) {
    return { status: 'failed', error: 'Invalid recipient phone number' };
  }

  const tplName = String(templateName || '').trim();
  const payload = tplName
    ? {
        messaging_product: 'whatsapp',
        to: cleanPhone,
        type: 'template',
        template: {
          name: tplName,
          language: { code: templateLang || env.WHATSAPP_TEMPLATE_LANG || 'en_US' },
          ...(templateParams.length > 0
            ? {
                components: [
                  {
                    type: 'body',
                    parameters: templateParams.map((p) => ({ type: 'text', text: String(p).slice(0, 120) }))
                  }
                ]
              }
            : {})
        }
      }
    : {
        messaging_product: 'whatsapp',
        to: cleanPhone,
        type: 'text',
        text: { body: String(body || '').slice(0, 4000) }
      };

  try {
    const res = await fetch(`https://graph.facebook.com/v21.0/${env.WHATSAPP_PHONE_NUMBER_ID}/messages`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.WHATSAPP_TOKEN}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(12000)
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      return { status: 'failed', error: `WhatsApp HTTP ${res.status}${errText ? `: ${errText.slice(0, 160)}` : ''}` };
    }
    const data = await res.json();
    return { status: 'sent', externalId: data?.messages?.[0]?.id || '' };
  } catch (err) {
    console.warn(`[channels] WhatsApp send failed to ${cleanPhone}: ${err.message}`);
    return { status: 'failed', error: err.message || 'WhatsApp request failed' };
  }
}

export async function notifyOwnerTelegram(text) {
  const env = loadEnv();
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return { sent: false };
  try {
    const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text: String(text).slice(0, 3900) }),
      signal: AbortSignal.timeout(8000)
    });
    return { sent: res.ok };
  } catch {
    return { sent: false };
  }
}

async function createRazorpayLink(env, { dealId, amount, currency, customerName, customerEmail, description }) {
  if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) return null;
  const auth = Buffer.from(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`).toString('base64');
  const statusUrl = `${env.APP_BASE_URL}/payment-status?status=success&deal=${encodeURIComponent(dealId)}`;
  try {
    const res = await fetch('https://api.razorpay.com/v1/payment_links', {
      method: 'POST',
      headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        amount: toMinorUnits(amount, currency),
        currency: currency.toUpperCase(),
        description: description.slice(0, 200),
        reference_id: dealId,
        customer: { name: customerName || 'Client', email: customerEmail || undefined },
        notes: { deal_id: dealId },
        callback_url: statusUrl,
        callback_method: 'get'
      }),
      signal: AbortSignal.timeout(12000)
    });
    if (!res.ok) {
      console.warn(`[channels] Razorpay payment link failed HTTP ${res.status}`);
      return null;
    }
    const data = await res.json();
    return { provider: 'razorpay', url: data.short_url, reference: data.id };
  } catch (err) {
    console.warn(`[channels] Razorpay error: ${err.message}`);
    return null;
  }
}

async function createStripeLink(env, { dealId, amount, currency, customerEmail, description }) {
  if (!env.STRIPE_SECRET_KEY) return null;
  const successUrl = `${env.APP_BASE_URL}/payment-status?status=success&deal=${encodeURIComponent(dealId)}`;
  const cancelUrl = `${env.APP_BASE_URL}/payment-status?status=cancelled&deal=${encodeURIComponent(dealId)}`;
  const params = new URLSearchParams({
    mode: 'payment',
    'line_items[0][price_data][currency]': currency.toLowerCase(),
    'line_items[0][price_data][unit_amount]': String(toMinorUnits(amount, currency)),
    'line_items[0][price_data][product_data][name]': description.slice(0, 120),
    'line_items[0][quantity]': '1',
    'metadata[deal_id]': dealId,
    success_url: successUrl,
    cancel_url: cancelUrl
  });
  if (customerEmail) params.set('customer_email', customerEmail);
  try {
    const res = await fetch('https://api.stripe.com/v1/checkout/sessions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
      signal: AbortSignal.timeout(12000)
    });
    if (!res.ok) {
      console.warn(`[channels] Stripe Checkout Session failed HTTP ${res.status}`);
      return null;
    }
    const data = await res.json();
    return { provider: 'stripe', url: data.url, reference: data.id };
  } catch (err) {
    console.warn(`[channels] Stripe error: ${err.message}`);
    return null;
  }
}

async function createPayPalLink(env, { dealId, amount, currency, description }) {
  if (!env.PAYPAL_CLIENT_ID || !env.PAYPAL_CLIENT_SECRET) return null;
  const base = env.PAYPAL_ENV === 'live' ? 'https://api-m.paypal.com' : 'https://api-m.sandbox.paypal.com';
  const auth = Buffer.from(`${env.PAYPAL_CLIENT_ID}:${env.PAYPAL_CLIENT_SECRET}`).toString('base64');
  const code = currency.toUpperCase();
  const formattedValue = ZERO_DECIMAL_CURRENCIES.has(code)
    ? String(Math.round(Number(amount)))
    : Number(amount).toFixed(2);
  const returnUrl = `${env.APP_BASE_URL}/payment-status?status=success&deal=${encodeURIComponent(dealId)}`;
  const cancelUrl = `${env.APP_BASE_URL}/payment-status?status=cancelled&deal=${encodeURIComponent(dealId)}`;

  try {
    const tokenRes = await fetch(`${base}/v1/oauth2/token`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${auth}`,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: 'grant_type=client_credentials',
      signal: AbortSignal.timeout(12000)
    });
    if (!tokenRes.ok) {
      console.warn(`[channels] PayPal token auth failed HTTP ${tokenRes.status}`);
      return null;
    }
    const { access_token: accessToken } = await tokenRes.json();
    if (!accessToken) return null;

    const orderRes = await fetch(`${base}/v2/checkout/orders`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        intent: 'CAPTURE',
        purchase_units: [
          {
            reference_id: dealId,
            custom_id: dealId,
            description: description.slice(0, 127),
            amount: { currency_code: code, value: formattedValue }
          }
        ],
        application_context: {
          return_url: returnUrl,
          cancel_url: cancelUrl,
          user_action: 'PAY_NOW'
        }
      }),
      signal: AbortSignal.timeout(12000)
    });
    if (!orderRes.ok) {
      console.warn(`[channels] PayPal create order failed HTTP ${orderRes.status}`);
      return null;
    }
    const order = await orderRes.json();
    const approveLink = (order.links || []).find((l) => l.rel === 'approve' || l.rel === 'payer-action')?.href;
    if (!approveLink) return null;
    return { provider: 'paypal', url: approveLink, reference: order.id };
  } catch (err) {
    console.warn(`[channels] PayPal error: ${err.message}`);
    return null;
  }
}

export async function createPaymentLink({ dealId, amount, currency, customerName, customerEmail, description, dryRun = true }) {
  const env = loadEnv();
  const code = String(currency || 'INR').toUpperCase();
  if (dryRun) {
    return {
      provider: code === 'INR' ? 'razorpay' : 'stripe',
      url: `${env.APP_BASE_URL}/contract/payment-preview?deal=${dealId}`,
      reference: `sim_pay_${dealId.slice(0, 8)}`
    };
  }

  const args = { dealId, amount, currency: code, customerName, customerEmail, description };
  // Route INR -> Razorpay first; Global currencies -> Stripe -> PayPal -> Razorpay
  const order = code === 'INR'
    ? [createRazorpayLink, createStripeLink, createPayPalLink]
    : [createStripeLink, createPayPalLink, createRazorpayLink];

  for (const createFn of order) {
    const result = await createFn(env, args);
    if (result) return result;
  }

  return {
    provider: 'bank_verified',
    url: `${env.APP_BASE_URL}/contract/payment-preview?deal=${dealId}`,
    reference: `pending_gateway_${dealId.slice(0, 8)}`
  };
}

export function verifyRazorpaySignature(rawBody, signature, secret) {
  if (!secret || !signature) return false;
  const expected = hmacSha256Hex(secret, rawBody);
  return timingSafeEqualStr(expected, signature);
}

export function verifyStripeSignature(rawBody, sigHeader, secret, { toleranceSec = STRIPE_TIMESTAMP_TOLERANCE_SEC, nowSec = Math.floor(Date.now() / 1000) } = {}) {
  if (!secret || !sigHeader) return false;
  let timestamp = null;
  const v1Sigs = [];
  for (const item of String(sigHeader).split(',')) {
    const idx = item.indexOf('=');
    if (idx === -1) continue;
    const k = item.slice(0, idx).trim();
    const v = item.slice(idx + 1).trim();
    if (k === 't') timestamp = Number(v);
    else if (k === 'v1' && v) v1Sigs.push(v);
  }
  if (!Number.isFinite(timestamp) || v1Sigs.length === 0) return false;
  if (toleranceSec > 0 && Math.abs(nowSec - timestamp) > toleranceSec) return false;

  const signedPayload = `${timestamp}.${rawBody}`;
  const expected = hmacSha256Hex(secret, signedPayload);
  return v1Sigs.some((sig) => timingSafeEqualStr(expected, sig));
}

export function verifyWhatsAppSignature(rawBody, sigHeader, appSecret) {
  if (!appSecret || !sigHeader || !sigHeader.startsWith('sha256=')) return false;
  const expected = hmacSha256Hex(appSecret, rawBody);
  return timingSafeEqualStr(expected, sigHeader.slice(7));
}
