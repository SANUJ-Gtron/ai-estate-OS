import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config();

const emptyToUndefined = (val) => (typeof val === 'string' && val.trim() === '' ? undefined : val);

const optionalInt = (schema) => z.preprocess(emptyToUndefined, schema);
const optionalString = (schema) => z.preprocess(emptyToUndefined, schema);

const EnvSchema = z.object({
  NODE_ENV: optionalString(z.enum(['development', 'test', 'production']).default('development')),
  PORT: optionalInt(z.coerce.number().int().min(1).max(65535).default(4000)),
  APP_BASE_URL: optionalString(z.string().url().default('http://localhost:4000')),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  SESSION_SECRET: z.string().min(16, 'SESSION_SECRET must be at least 16 characters'),
  CRON_SECRET: z.string().min(16, 'CRON_SECRET must be at least 16 characters'),
  UNSUBSCRIBE_SECRET: optionalString(z.string().min(16).optional()),
  BUDGET_CAP_INR: optionalInt(z.coerce.number().int().min(1).max(1000).default(1000)),

  GEMINI_API_KEY: z.string().optional().default(''),
  GEMINI_MODEL: optionalString(z.string().default('gemini-2.5-flash')),
  GROQ_API_KEY: z.string().optional().default(''),
  GROQ_MODEL: optionalString(z.string().default('llama-3.3-70b-versatile')),
  OPENROUTER_API_KEY: z.string().optional().default(''),
  OPENROUTER_MODEL: optionalString(z.string().default('meta-llama/llama-3.3-70b-instruct:free')),
  LLM_DAILY_CALL_CAP: optionalInt(z.coerce.number().int().min(1).max(5000).default(250)),

  // Lead discovery & enrichment
  GOOGLE_PLACES_API_KEY: z.string().optional().default(''),
  OVERPASS_MIRRORS: z.string().optional().default(''),
  OVERPASS_TOTAL_BUDGET_MS: optionalInt(z.coerce.number().int().min(1000).max(300000).default(90000)),
  OVERPASS_CONTACT_EMAIL: z.string().optional().default(''),

  // Live FX rates (free Frankfurter API by default)
  FX_API_URL: optionalString(z.string().url().default('https://api.frankfurter.app/latest?from=INR')),

  GMAIL_SCRIPT_URL: z.string().optional().default(''),
  GMAIL_SCRIPT_SECRET: z.string().optional().default(''),
  BREVO_API_KEY: z.string().optional().default(''),
  RESEND_API_KEY: z.string().optional().default(''),
  SMTP_HOST: z.string().optional().default(''),
  SMTP_PORT: optionalInt(z.coerce.number().int().min(1).max(65535).default(465)),
  SMTP_SECURE: optionalString(z.string().default('true')),
  SMTP_USER: z.string().optional().default(''),
  SMTP_PASS: z.string().optional().default(''),
  SMTP_FROM_NAME: optionalString(z.string().default('Real Estate Automation Studio')),
  SMTP_FROM_EMAIL: z.string().optional().default(''),

  IMAP_HOST: z.string().optional().default(''),
  IMAP_PORT: optionalInt(z.coerce.number().int().min(1).max(65535).default(993)),
  IMAP_USER: z.string().optional().default(''),
  IMAP_PASS: z.string().optional().default(''),

  WHATSAPP_TOKEN: z.string().optional().default(''),
  WHATSAPP_PHONE_NUMBER_ID: z.string().optional().default(''),
  WHATSAPP_APP_SECRET: z.string().optional().default(''),
  WHATSAPP_VERIFY_TOKEN: z.string().optional().default(''),
  WHATSAPP_TEMPLATE_NAME: z.string().optional().default(''),
  WHATSAPP_TEMPLATE_LANG: optionalString(z.string().default('en_US')),

  RAZORPAY_KEY_ID: z.string().optional().default(''),
  RAZORPAY_KEY_SECRET: z.string().optional().default(''),
  RAZORPAY_WEBHOOK_SECRET: z.string().optional().default(''),

  STRIPE_SECRET_KEY: z.string().optional().default(''),
  STRIPE_WEBHOOK_SECRET: z.string().optional().default(''),

  PAYPAL_CLIENT_ID: z.string().optional().default(''),
  PAYPAL_CLIENT_SECRET: z.string().optional().default(''),
  PAYPAL_WEBHOOK_ID: z.string().optional().default(''),
  PAYPAL_ENV: optionalString(z.enum(['sandbox', 'live']).default('sandbox')),

  TELEGRAM_BOT_TOKEN: z.string().optional().default(''),
  TELEGRAM_CHAT_ID: z.string().optional().default('')
});

let cached = null;

export function loadEnv(overrides = null) {
  if (cached && !overrides) return cached;
  const raw = { ...process.env, ...(overrides || {}) };

  if ((!raw.APP_BASE_URL || !String(raw.APP_BASE_URL).trim()) && raw.RENDER_EXTERNAL_URL) {
    raw.APP_BASE_URL = raw.RENDER_EXTERNAL_URL;
  }

  // In development/test, synthesize safe ephemeral secrets if omitted so local checks work;
  // in production, require explicit secrets.
  if ((raw.NODE_ENV || 'development') !== 'production') {
    if (!raw.SESSION_SECRET) raw.SESSION_SECRET = 'dev-only-session-secret-change-in-prod';
    if (!raw.CRON_SECRET) raw.CRON_SECRET = 'dev-only-cron-secret-change-in-prod';
  }
  if (!raw.UNSUBSCRIBE_SECRET) raw.UNSUBSCRIBE_SECRET = raw.SESSION_SECRET;

  const parsed = EnvSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid environment configuration: ${issues}`);
  }
  // Normalize trailing slash on APP_BASE_URL
  parsed.data.APP_BASE_URL = parsed.data.APP_BASE_URL.replace(/\/+$/, '');

  if (!overrides) cached = parsed.data;
  return parsed.data;
}

export function resetEnvCache() {
  cached = null;
}

export function getIntegrationStatus(env) {
  const razorpayApi = Boolean(env.RAZORPAY_KEY_ID && env.RAZORPAY_KEY_SECRET);
  const razorpayHook = Boolean(env.RAZORPAY_WEBHOOK_SECRET);
  const stripeApi = Boolean(env.STRIPE_SECRET_KEY);
  const stripeHook = Boolean(env.STRIPE_WEBHOOK_SECRET);
  const paypalApi = Boolean(env.PAYPAL_CLIENT_ID && env.PAYPAL_CLIENT_SECRET);
  const paypalHook = Boolean(env.PAYPAL_WEBHOOK_ID);

  return [
    {
      key: 'database',
      label: 'PostgreSQL / Supabase',
      configured: Boolean(env.DATABASE_URL),
      detail: env.DATABASE_URL ? 'Connected via DATABASE_URL' : 'Missing DATABASE_URL'
    },
    {
      key: 'google_places',
      label: 'Google Places API (Secondary Lead Source)',
      configured: Boolean(env.GOOGLE_PLACES_API_KEY),
      detail: env.GOOGLE_PLACES_API_KEY ? 'Places API (New) ready — automatic fallback to OSM Overpass' : 'Optional — using OpenStreetMap Overpass + CSV Import'
    },
    {
      key: 'llm',
      label: 'Free-Tier LLM Router',
      configured: Boolean(env.GEMINI_API_KEY || env.GROQ_API_KEY || env.OPENROUTER_API_KEY),
      detail: [
        env.GEMINI_API_KEY ? `Gemini (${env.GEMINI_MODEL})` : null,
        env.GROQ_API_KEY ? `Groq (${env.GROQ_MODEL})` : null,
        env.OPENROUTER_API_KEY ? 'OpenRouter' : null
      ].filter(Boolean).join(', ') || 'Deterministic multilingual fallback (0 API keys)'
    },
    {
      key: 'smtp',
      label: 'Outbound Email (HTTPS API / SMTP)',
      configured: Boolean(env.GMAIL_SCRIPT_URL || env.BREVO_API_KEY || env.RESEND_API_KEY || (env.SMTP_HOST && env.SMTP_USER && env.SMTP_PASS)),
      detail: env.GMAIL_SCRIPT_URL
        ? `Gmail Apps Script HTTPS ready (port 443 — 100/day from your Gmail${env.BREVO_API_KEY ? ' + Brevo fallback' : ''})`
        : env.BREVO_API_KEY
          ? 'Brevo HTTPS API ready (port 443 — works on Render Free, 300/day)'
          : env.RESEND_API_KEY
            ? 'Resend HTTPS API ready (port 443 — works on Render Free, 100/day)'
            : env.SMTP_HOST
              ? `${env.SMTP_HOST}:${env.SMTP_PORT} (Note: Render Free blocks outbound SMTP ports 25/465/587 — add GMAIL_SCRIPT_URL or BREVO_API_KEY)`
              : 'Not configured — add free GMAIL_SCRIPT_URL or BREVO_API_KEY (recommended for Render Free)'
    },
    {
      key: 'imap',
      label: 'Inbound Replies (IMAP)',
      configured: Boolean(env.IMAP_HOST && env.IMAP_USER && env.IMAP_PASS),
      detail: env.IMAP_HOST ? `${env.IMAP_HOST}:${env.IMAP_PORT} (known leads only)` : 'Optional — not configured'
    },
    {
      key: 'whatsapp',
      label: 'WhatsApp Cloud API (Opt-In Only)',
      configured: Boolean(env.WHATSAPP_TOKEN && env.WHATSAPP_PHONE_NUMBER_ID),
      detail: env.WHATSAPP_PHONE_NUMBER_ID
        ? `Phone ID ${env.WHATSAPP_PHONE_NUMBER_ID}${env.WHATSAPP_TEMPLATE_NAME ? ` · Template: ${env.WHATSAPP_TEMPLATE_NAME}` : ''}`
        : 'Optional — not configured'
    },
    {
      key: 'razorpay',
      label: 'Razorpay (INR / UPI / Cards)',
      configured: razorpayApi && razorpayHook,
      detail: razorpayApi && razorpayHook
        ? 'API + HMAC webhook ready'
        : razorpayApi
          ? 'API key set — missing RAZORPAY_WEBHOOK_SECRET'
          : razorpayHook
            ? 'Webhook secret set — missing RAZORPAY_KEY_ID / SECRET'
            : 'Not configured'
    },
    {
      key: 'stripe',
      label: 'Stripe (Global Cards)',
      configured: stripeApi && stripeHook,
      detail: stripeApi && stripeHook
        ? 'API + HMAC webhook ready'
        : stripeApi
          ? 'Secret key set — missing STRIPE_WEBHOOK_SECRET'
          : stripeHook
            ? 'Webhook secret set — missing STRIPE_SECRET_KEY'
            : 'Optional — not configured'
    },
    {
      key: 'paypal',
      label: 'PayPal (Global Checkout + Webhook)',
      configured: paypalApi && paypalHook,
      detail: paypalApi && paypalHook
        ? `Orders API + Webhook ready (${env.PAYPAL_ENV})`
        : paypalApi
          ? `Client credentials set (${env.PAYPAL_ENV}) — missing PAYPAL_WEBHOOK_ID`
          : 'Optional — not configured'
    },
    {
      key: 'live_fx',
      label: 'Live FX Exchange Rates (₹0)',
      configured: Boolean(env.FX_API_URL),
      detail: env.FX_API_URL ? 'Frankfurter / FX sync ready in Pricing Control' : 'Static SQL FX rates'
    },
    {
      key: 'telegram',
      label: 'Telegram Exception Alerts (₹0)',
      configured: Boolean(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID),
      detail: env.TELEGRAM_CHAT_ID ? 'Alert bot configured' : 'Optional — not configured'
    }
  ];
}
