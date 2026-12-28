-- Real Estate Acquisition OS v4 — Supabase / PostgreSQL 16 Schema
-- Safe to run multiple times (IF NOT EXISTS).
-- Security model: RLS is ENABLED on EVERY table with NO anon/authenticated policies,
-- meaning Supabase PostgREST public access is completely deny-all. Only the server's
-- Postgres connection string (service/database role) reads and writes data.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. Users & Auth
CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'owner' CHECK (role IN ('owner', 'admin', 'operator', 'viewer')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  ip TEXT,
  user_agent TEXT,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

-- 2. Global Settings (single row id=1)
CREATE TABLE IF NOT EXISTS settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  mode TEXT NOT NULL DEFAULT 'dry_run' CHECK (mode IN ('dry_run', 'live')),
  live_since TIMESTAMPTZ,
  company_name TEXT NOT NULL DEFAULT 'Global Real Estate Automation Studio',
  sender_name TEXT NOT NULL DEFAULT 'Founder',
  sender_email TEXT NOT NULL DEFAULT '',
  physical_address TEXT NOT NULL DEFAULT '',
  warmup_start INTEGER NOT NULL DEFAULT 10,
  warmup_increment INTEGER NOT NULL DEFAULT 5,
  warmup_max_cap INTEGER NOT NULL DEFAULT 50,
  min_lead_score INTEGER NOT NULL DEFAULT 55,
  blocked_countries TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  consent_required_countries TEXT[] NOT NULL DEFAULT ARRAY['CA']::TEXT[],
  ai_disclosure BOOLEAN NOT NULL DEFAULT TRUE,
  auto_reply BOOLEAN NOT NULL DEFAULT TRUE,
  onboarding_delivery_url TEXT NOT NULL DEFAULT '',
  calendar_url TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

-- 3. Dynamic Global Pricing & Monotonic Escalation
CREATE TABLE IF NOT EXISTS pricing_config (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  base_inr INTEGER NOT NULL DEFAULT 60000 CHECK (base_inr >= 1000),
  current_base_inr INTEGER NOT NULL DEFAULT 60000 CHECK (current_base_inr >= 1000),
  max_discount_pct NUMERIC(5,2) NOT NULL DEFAULT 12.00 CHECK (max_discount_pct >= 0 AND max_discount_pct <= 30),
  escalation_pct NUMERIC(5,2) NOT NULL DEFAULT 10.00 CHECK (escalation_pct > 0 AND escalation_pct <= 100),
  escalate_every_days INTEGER NOT NULL DEFAULT 30 CHECK (escalate_every_days >= 1),
  escalate_every_clients INTEGER NOT NULL DEFAULT 5 CHECK (escalate_every_clients >= 1),
  last_escalated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  closed_since_escalation INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO pricing_config (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS country_pricing (
  code TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  currency TEXT NOT NULL,
  multiplier NUMERIC(6,3) NOT NULL DEFAULT 1.000 CHECK (multiplier >= 1.000),
  fx_inr_per_unit NUMERIC(10,4) NOT NULL CHECK (fx_inr_per_unit > 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO country_pricing (code, name, currency, multiplier, fx_inr_per_unit) VALUES
  ('IN', 'India', 'INR', 1.000, 1.0000),
  ('US', 'United States', 'USD', 2.800, 84.5000),
  ('GB', 'United Kingdom', 'GBP', 2.600, 108.0000),
  ('AE', 'United Arab Emirates', 'AED', 2.400, 23.0000),
  ('AU', 'Australia', 'AUD', 2.400, 55.0000),
  ('CA', 'Canada', 'CAD', 2.300, 61.0000),
  ('DE', 'Germany', 'EUR', 2.300, 91.5000),
  ('FR', 'France', 'EUR', 2.200, 91.5000),
  ('ES', 'Spain', 'EUR', 1.900, 91.5000),
  ('SG', 'Singapore', 'SGD', 2.400, 63.0000),
  ('SA', 'Saudi Arabia', 'SAR', 2.200, 22.5000),
  ('NL', 'Netherlands', 'EUR', 2.300, 91.5000),
  ('CH', 'Switzerland', 'CHF', 3.000, 96.0000),
  ('NZ', 'New Zealand', 'NZD', 2.100, 50.0000),
  ('MX', 'Mexico', 'USD', 1.400, 84.5000),
  ('BR', 'Brazil', 'USD', 1.300, 84.5000),
  ('ZA', 'South Africa', 'USD', 1.300, 84.5000),
  ('PH', 'Philippines', 'USD', 1.150, 84.5000),
  ('MY', 'Malaysia', 'USD', 1.300, 84.5000),
  ('IE', 'Ireland', 'EUR', 2.300, 91.5000)
ON CONFLICT (code) DO NOTHING;

CREATE TABLE IF NOT EXISTS price_history (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  old_base_inr INTEGER NOT NULL,
  new_base_inr INTEGER NOT NULL,
  reason TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 4. Leads & Pipeline
CREATE TABLE IF NOT EXISTS leads (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company TEXT NOT NULL,
  name TEXT DEFAULT '',
  email TEXT DEFAULT '',
  phone TEXT DEFAULT '',
  website TEXT DEFAULT '',
  country TEXT NOT NULL DEFAULT 'IN',
  city TEXT DEFAULT '',
  source TEXT NOT NULL DEFAULT 'manual',
  score INTEGER NOT NULL DEFAULT 40 CHECK (score >= 0 AND score <= 100),
  stage TEXT NOT NULL DEFAULT 'discovered' CHECK (stage IN (
    'discovered', 'enriched', 'enrolled', 'contacted', 'replied',
    'negotiating', 'contract_sent', 'closed_won', 'onboarded',
    'opted_out', 'disqualified', 'exception'
  )),
  tech_stack TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  tech_gaps TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  size_signal TEXT CHECK (size_signal IN ('small', 'mid', 'large') OR size_signal IS NULL),
  language TEXT NOT NULL DEFAULT 'en',
  consent_whatsapp BOOLEAN NOT NULL DEFAULT FALSE,
  mx_valid BOOLEAN,
  dedupe_key TEXT UNIQUE,
  last_contact_at TIMESTAMPTZ,
  next_action_at TIMESTAMPTZ,
  notes TEXT DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_leads_stage ON leads(stage);
CREATE INDEX IF NOT EXISTS idx_leads_country ON leads(country);
CREATE INDEX IF NOT EXISTS idx_leads_score ON leads(score DESC);
CREATE INDEX IF NOT EXISTS idx_leads_email ON leads(LOWER(email));

-- 5. Marketing Sequences & Outreach
CREATE TABLE IF NOT EXISTS sequences (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL UNIQUE,
  channel TEXT NOT NULL DEFAULT 'email' CHECK (channel IN ('email', 'whatsapp', 'linkedin_task')),
  steps JSONB NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS outreach_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  lead_id UUID NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
  sequence_id UUID REFERENCES sequences(id) ON DELETE SET NULL,
  channel TEXT NOT NULL CHECK (channel IN ('email', 'whatsapp', 'linkedin_task')),
  step INTEGER NOT NULL DEFAULT 1,
  subject TEXT DEFAULT '',
  body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sent', 'simulated', 'blocked', 'failed', 'manual_task', 'done')),
  spam_score INTEGER NOT NULL DEFAULT 0,
  language TEXT NOT NULL DEFAULT 'en',
  variant TEXT DEFAULT 'A',
  block_reason TEXT DEFAULT '',
  external_id TEXT DEFAULT '',
  sent_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_outreach_lead ON outreach_messages(lead_id);
CREATE INDEX IF NOT EXISTS idx_outreach_status ON outreach_messages(status);
CREATE INDEX IF NOT EXISTS idx_outreach_created ON outreach_messages(created_at DESC);

CREATE TABLE IF NOT EXISTS variant_stats (
  variant TEXT PRIMARY KEY,
  sent INTEGER NOT NULL DEFAULT 0,
  replies INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 6. Conversations & Multilingual Negotiation
CREATE TABLE IF NOT EXISTS conversations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  lead_id UUID REFERENCES leads(id) ON DELETE CASCADE,
  public_session_id TEXT UNIQUE,
  channel TEXT NOT NULL DEFAULT 'email',
  language TEXT NOT NULL DEFAULT 'en',
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'negotiating', 'closed', 'escalated')),
  last_message_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_message_preview TEXT DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_conversations_lead ON conversations(lead_id);

CREATE TABLE IF NOT EXISTS messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  direction TEXT NOT NULL CHECK (direction IN ('in', 'out')),
  body TEXT NOT NULL,
  language TEXT NOT NULL DEFAULT 'en',
  intent TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'sent',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conversation_id, created_at ASC);

CREATE TABLE IF NOT EXISTS negotiations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id UUID NOT NULL UNIQUE REFERENCES conversations(id) ON DELETE CASCADE,
  lead_id UUID REFERENCES leads(id) ON DELETE CASCADE,
  country TEXT NOT NULL DEFAULT 'IN',
  currency TEXT NOT NULL DEFAULT 'INR',
  list_price NUMERIC(12,2) NOT NULL,
  floor_price NUMERIC(12,2) NOT NULL,
  current_offer NUMERIC(12,2) NOT NULL,
  discount_pct NUMERIC(5,2) NOT NULL DEFAULT 0,
  round INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'accepted', 'escalated', 'declined')),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 7. Deals, Contracts, Payments & Onboarding
CREATE TABLE IF NOT EXISTS deals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  lead_id UUID NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
  country TEXT NOT NULL DEFAULT 'IN',
  currency TEXT NOT NULL DEFAULT 'INR',
  amount NUMERIC(12,2) NOT NULL,
  amount_inr INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'terms_accepted' CHECK (status IN ('terms_accepted', 'contract_sent', 'closed_won', 'onboarded', 'cancelled')),
  signed_at TIMESTAMPTZ,
  paid_at TIMESTAMPTZ,
  payment_provider TEXT DEFAULT '',
  payment_link_url TEXT DEFAULT '',
  payment_reference TEXT DEFAULT '',
  contract_token TEXT UNIQUE,
  closed_at TIMESTAMPTZ,
  onboarded_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_deals_lead ON deals(lead_id);
CREATE INDEX IF NOT EXISTS idx_deals_status ON deals(status);

CREATE TABLE IF NOT EXISTS contracts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  deal_id UUID NOT NULL UNIQUE REFERENCES deals(id) ON DELETE CASCADE,
  token TEXT NOT NULL UNIQUE,
  agreement_text TEXT NOT NULL,
  agreement_sha256 TEXT NOT NULL,
  signer_name TEXT,
  signer_email TEXT,
  signer_ip TEXT,
  signer_ua TEXT,
  signed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS payments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  deal_id UUID NOT NULL REFERENCES deals(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('razorpay', 'stripe', 'paypal', 'bank_verified')),
  external_id TEXT NOT NULL UNIQUE,
  currency TEXT NOT NULL,
  amount NUMERIC(12,2) NOT NULL,
  verified_via TEXT NOT NULL,
  raw_payload JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 8. Compliance: Opt-Outs & Exceptions
CREATE TABLE IF NOT EXISTS opt_outs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT DEFAULT '',
  phone TEXT DEFAULT '',
  reason TEXT DEFAULT 'user_request',
  source TEXT DEFAULT 'unsubscribe',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_opt_outs_email ON opt_outs(LOWER(email));
CREATE INDEX IF NOT EXISTS idx_opt_outs_phone ON opt_outs(phone);

CREATE TABLE IF NOT EXISTS exceptions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  type TEXT NOT NULL CHECK (type IN ('below_floor', 'legal_flag', 'deliverability', 'opt_out_conflict', 'payment_mismatch', 'other')),
  severity TEXT NOT NULL DEFAULT 'medium' CHECK (severity IN ('low', 'medium', 'high')),
  lead_id UUID REFERENCES leads(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  detail JSONB NOT NULL DEFAULT '{}'::JSONB,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  resolution TEXT DEFAULT '',
  action_taken TEXT DEFAULT '',
  resolved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_exceptions_status ON exceptions(status);

-- 9. Agents, Runs & Audit Logs
CREATE TABLE IF NOT EXISTS agent_state (
  agent_key TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  last_run_at TIMESTAMPTZ,
  last_status TEXT DEFAULT 'idle',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO agent_state (agent_key, name, description, enabled) VALUES
  ('lead_hunter', 'Lead Hunter Agent', 'Discovers real estate agencies globally via OpenStreetMap Overpass, enriches tech stack & MX, deduplicates, and scores 0–100.', TRUE),
  ('marketing', 'Marketing Agent', 'Enrolls qualified leads into adaptive multi-step sequences with warm-up caps, spam checks, and LinkedIn manual tasks.', TRUE),
  ('negotiation', 'Multilingual Sales & Negotiation Agent', 'Detects language, handles objections with ROI proof, and negotiates autonomously strictly at or above the configured floor.', TRUE),
  ('closing', 'Autonomous Closing & Onboarding Agent', 'Issues contracts and payment links, verifies signed + HMAC-paid status, marks Closed-Won, and triggers onboarding delivery.', TRUE),
  ('pricing', 'Pricing & Revenue Agent', 'Enforces PPP global pricing anchored above ₹60,000 and triggers monotonic schedule/client-based price escalations.', TRUE),
  ('compliance', 'Security & Compliance Agent', 'Monitors deliverability, opt-out suppression, country consent rules, warm-up limits, and rate safety.', TRUE)
ON CONFLICT (agent_key) DO NOTHING;

CREATE TABLE IF NOT EXISTS agent_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_key TEXT NOT NULL REFERENCES agent_state(agent_key) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('running', 'success', 'error', 'skipped')),
  trigger_type TEXT NOT NULL DEFAULT 'manual' CHECK (trigger_type IN ('manual', 'cron', 'event')),
  summary TEXT DEFAULT '',
  input JSONB DEFAULT '{}'::JSONB,
  output JSONB DEFAULT '{}'::JSONB,
  error TEXT DEFAULT '',
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ,
  duration_ms INTEGER DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_agent_runs_agent ON agent_runs(agent_key, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_agent_runs_started ON agent_runs(started_at DESC);

CREATE TABLE IF NOT EXISTS audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  actor TEXT NOT NULL DEFAULT 'system',
  action TEXT NOT NULL,
  entity TEXT DEFAULT '',
  entity_id TEXT DEFAULT '',
  detail JSONB DEFAULT '{}'::JSONB,
  ip TEXT DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs(created_at DESC);

-- 10. Budget Guard (₹1,000 Hard Cap), LLM Cache & Usage Counters
CREATE TABLE IF NOT EXISTS budget_ledger (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  item TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'infrastructure',
  amount_inr INTEGER NOT NULL CHECK (amount_inr >= 0),
  note TEXT DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS llm_cache (
  cache_key TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  response_text TEXT NOT NULL,
  hits INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS usage_counters (
  day DATE NOT NULL,
  metric TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, metric)
);

-- Seed default 4-step email sequence
INSERT INTO sequences (name, channel, steps) VALUES (
  'Global Real Estate Workflow Audit',
  'email',
  '[
    {
      "step": 1,
      "delayDays": 0,
      "subjectVariants": [
        "Quick question about {{company}}",
        "After-hours buyer inquiries at {{company}}",
        "Noticed something on {{company}}\u0027s site"
      ],
      "body": "Hi {{first_name}},\n\n{{human_observation}}\n\nIn {{city}}, most buyers message 3 or 4 agencies at once and end up viewing with whoever replies in the first couple of minutes.\n\nI build a simple, one-time setup inside a brokerage\u0027s own tools that replies to portal inquiries in under a minute, keeps CRM notes tidy, and books viewings automatically — no monthly retainers.\n\nWorth sending a 90-second example of how it would look for {{company}}?\n\nBest,\n{{sender_name}}"
    },
    {
      "step": 2,
      "delayDays": 2,
      "subjectVariants": [
        "Re: Quick question about {{company}}",
        "One extra viewing in {{city}}"
      ],
      "body": "Hi {{first_name}},\n\nWanted to bump this up in case it got buried between viewings.\n\nMost brokerages I speak with find that even 2 or 3 warm portal inquiries a week slip through after 6pm. In {{city}}, just one recovered commission covers the entire one-time setup ({{local_price}}) many times over.\n\nHappy to share a short breakdown tailored to {{company}} if you\u0027re open to a look.\n\nBest,\n{{sender_name}}"
    },
    {
      "step": 3,
      "delayDays": 5,
      "subjectVariants": [
        "How the 48-hour setup works for {{company}}",
        "Quick outline for {{company}}"
      ],
      "body": "Hi {{first_name}},\n\nTo keep it concrete, here is everything we install directly inside your own accounts in 48 hours:\n- Portal and web inquiries get a helpful reply in under 60 seconds, 24/7\n- Qualified buyers are routed to the right agent with clean CRM notes\n- Viewing reminders go out automatically via WhatsApp and email\n\nIt\u0027s a flat one-time setup of {{local_price}} — you own everything with zero ongoing agency fees.\n\nReply \"yes\" and I\u0027ll send the rollout checklist and timeline for {{company}}.\n\nBest,\n{{sender_name}}"
    },
    {
      "step": 4,
      "delayDays": 9,
      "subjectVariants": [
        "Should I close the loop?",
        "Closing the loop — {{company}}"
      ],
      "body": "Hi {{first_name}},\n\nI don\u0027t want to crowd your inbox — sounds like lead response might not be a priority for {{company}} right now.\n\nIf you ever want to tighten up after-hours inquiry follow-up later this quarter, just hit reply and I\u0027ll send everything over. Wishing your team a strong month in {{city}}.\n\nWarm regards,\n{{sender_name}}"
    }
  ]'::JSONB
) ON CONFLICT (name) DO NOTHING;

-- =====================================================================
-- ROW LEVEL SECURITY (RLS) — ENABLED ON EVERY TABLE (Deny-All Public API)
-- =====================================================================
ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE pricing_config ENABLE ROW LEVEL SECURITY;
ALTER TABLE country_pricing ENABLE ROW LEVEL SECURITY;
ALTER TABLE price_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE leads ENABLE ROW LEVEL SECURITY;
ALTER TABLE sequences ENABLE ROW LEVEL SECURITY;
ALTER TABLE outreach_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE variant_stats ENABLE ROW LEVEL SECURITY;
ALTER TABLE conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE negotiations ENABLE ROW LEVEL SECURITY;
ALTER TABLE deals ENABLE ROW LEVEL SECURITY;
ALTER TABLE contracts ENABLE ROW LEVEL SECURITY;
ALTER TABLE payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE opt_outs ENABLE ROW LEVEL SECURITY;
ALTER TABLE exceptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE budget_ledger ENABLE ROW LEVEL SECURITY;
ALTER TABLE llm_cache ENABLE ROW LEVEL SECURITY;
ALTER TABLE usage_counters ENABLE ROW LEVEL SECURITY;
