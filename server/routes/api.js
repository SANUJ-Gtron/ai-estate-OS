import express from 'express';
import { z } from 'zod';
import { query } from '../db/pool.js';
import { loadEnv, getIntegrationStatus } from '../config/env.js';
import { sanitizeText } from '../lib/security.js';
import { requireAuth, requireCsrfHeader, getClientIp, writeAudit } from '../middleware/auth.js';
import { runAgent, formatRunRow } from '../agents/runner.js';
import { simulateNegotiation, processInboundMessage } from '../agents/negotiation.js';
import { parseLeadsCsv, computeLeadScore } from '../agents/leadHunter.js';
import {
  getPricingState,
  updatePricingConfig,
  updateCountryPricing,
  calculateQuote,
  evaluateAndEscalatePrice,
  syncLiveFxRates
} from '../services/pricing.js';
import { getSettingsRow, formatSettings, getWarmupStatus, evaluateLaunchChecklist, addOptOut, scoreSpam } from '../services/compliance.js';
import { getBudgetSummary, addBudgetExpense, deleteBudgetExpense } from '../services/budget.js';
import { sendEmail, sendWhatsAppMessage } from '../services/channels.js';

const router = express.Router();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VALID_STAGES = new Set([
  'discovered', 'enriched', 'enrolled', 'contacted', 'replied',
  'negotiating', 'contract_sent', 'closed_won', 'onboarded',
  'opted_out', 'disqualified', 'exception'
]);

function isUuid(val) {
  return UUID_RE.test(String(val || ''));
}

function safeClampedInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

const KANBAN_STAGES = [
  { key: 'discovered', label: 'Discovered' },
  { key: 'enriched', label: 'Enriched' },
  { key: 'enrolled', label: 'Enrolled' },
  { key: 'contacted', label: 'Contacted' },
  { key: 'replied', label: 'Replied' },
  { key: 'negotiating', label: 'Negotiating' },
  { key: 'contract_sent', label: 'Contract Sent' },
  { key: 'closed_won', label: 'Closed-Won' },
  { key: 'onboarded', label: 'Onboarded' }
];

function formatLead(r) {
  return {
    id: r.id,
    company: r.company,
    name: r.name || '',
    email: r.email || '',
    phone: r.phone || '',
    website: r.website || '',
    country: r.country,
    city: r.city || '',
    source: r.source,
    score: Number(r.score),
    stage: r.stage,
    techStack: r.tech_stack || [],
    techGaps: r.tech_gaps || [],
    sizeSignal: r.size_signal || null,
    language: r.language || 'en',
    consentWhatsapp: Boolean(r.consent_whatsapp),
    lastContactAt: r.last_contact_at,
    nextActionAt: r.next_action_at,
    createdAt: r.created_at,
    notes: r.notes || ''
  };
}

// All routes below require authenticated user + CSRF header on mutations
router.use(requireAuth('viewer'));
router.use(requireCsrfHeader);

// --- Dashboard ---
router.get('/dashboard', async (_req, res, next) => {
  try {
    const [settings, warmup, budget, pricing, leadStats, dealStats, excStats, funnelRows, runRows] = await Promise.all([
      getSettingsRow(),
      getWarmupStatus(),
      getBudgetSummary(),
      getPricingState(),
      query(`
        SELECT
          COUNT(*)::int AS total,
          COUNT(*) FILTER (WHERE created_at >= CURRENT_DATE)::int AS today,
          COUNT(*) FILTER (WHERE stage IN ('enrolled', 'contacted'))::int AS enrolled,
          COUNT(*) FILTER (WHERE stage = 'replied')::int AS replied,
          COUNT(*) FILTER (WHERE stage IN ('negotiating', 'contract_sent'))::int AS negotiating,
          COUNT(*) FILTER (WHERE stage IN ('closed_won', 'onboarded'))::int AS closed_won
        FROM leads
      `),
      query(`SELECT COALESCE(SUM(amount_inr), 0)::int AS rev FROM deals WHERE status IN ('closed_won', 'onboarded')`),
      query(`SELECT COUNT(*)::int AS open_cnt FROM exceptions WHERE status = 'open'`),
      query(`SELECT stage, COUNT(*)::int AS cnt FROM leads GROUP BY stage`),
      query(`SELECT * FROM agent_runs ORDER BY started_at DESC LIMIT 8`)
    ]);

    const ls = leadStats.rows[0];
    const funnelMap = Object.fromEntries(funnelRows.rows.map((r) => [r.stage, r.cnt]));

    res.json({
      mode: settings.mode,
      kpis: {
        leadsTotal: ls.total,
        leadsToday: ls.today,
        enrolled: ls.enrolled,
        replied: ls.replied,
        negotiating: ls.negotiating,
        closedWon: ls.closed_won,
        revenueInr: Number(dealStats.rows[0]?.rev || 0),
        openExceptions: excStats.rows[0]?.open_cnt || 0,
        sentToday: warmup.sentToday,
        dailySendCap: warmup.capToday
      },
      funnel: KANBAN_STAGES.map((s) => ({ stage: s.key, label: s.label, count: funnelMap[s.key] || 0 })),
      recentRuns: runRows.rows.map(formatRunRow),
      budget: { capInr: budget.capInr, spentInr: budget.spentInr },
      currentBaseInr: pricing.config.currentBaseInr
    });
  } catch (err) {
    next(err);
  }
});

// --- Leads & Pipeline ---
router.get('/leads', async (req, res, next) => {
  try {
    const stage = req.query.stage ? String(req.query.stage) : null;
    const country = req.query.country ? String(req.query.country).toUpperCase() : null;
    const q = req.query.q ? `%${String(req.query.q).trim()}%` : null;
    const minScore = req.query.minScore ? Number(req.query.minScore) : null;
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
    const offset = Math.max(0, Number(req.query.offset) || 0);

    const clauses = [];
    const vals = [];
    if (stage) { vals.push(stage); clauses.push(`stage = $${vals.length}`); }
    if (country) { vals.push(country); clauses.push(`country = $${vals.length}`); }
    if (q) { vals.push(q); clauses.push(`(company ILIKE $${vals.length} OR email ILIKE $${vals.length} OR city ILIKE $${vals.length})`); }
    if (Number.isFinite(minScore)) { vals.push(minScore); clauses.push(`score >= $${vals.length}`); }

    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const [{ rows }, { rows: cntRows }] = await Promise.all([
      query(`SELECT * FROM leads ${where} ORDER BY score DESC, created_at DESC LIMIT $${vals.length + 1} OFFSET $${vals.length + 2}`, [...vals, limit, offset]),
      query(`SELECT COUNT(*)::int AS total FROM leads ${where}`, vals)
    ]);

    res.json({ leads: rows.map(formatLead), total: cntRows[0]?.total || 0 });
  } catch (err) {
    next(err);
  }
});

const CreateLeadSchema = z.object({
  company: z.string().min(1).max(160),
  name: z.string().max(120).optional().default(''),
  email: z.string().email().or(z.literal('')).optional().default(''),
  phone: z.string().max(60).optional().default(''),
  website: z.string().max(240).optional().default(''),
  country: z.string().min(2).max(2).default('IN'),
  city: z.string().max(80).optional().default(''),
  notes: z.string().max(2000).optional().default('')
});

router.post('/leads', requireAuth('operator'), async (req, res, next) => {
  try {
    const parsed = CreateLeadSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid lead payload' });
    }
    const d = parsed.data;
    const country = d.country.toUpperCase();
    const dedupeKey = `${country}:${d.city.toLowerCase()}:${d.company.toLowerCase().replace(/[^a-z0-9]+/g, '')}:${Date.now()}`;
    const score = 40 + (d.email ? 20 : 0) + (d.phone ? 10 : 0) + (d.website ? 10 : 0);

    const { rows } = await query(
      `INSERT INTO leads (company, name, email, phone, website, country, city, source, score, stage, notes, dedupe_key)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'manual', $8, 'discovered', $9, $10)
       RETURNING *`,
      [sanitizeText(d.company, 160), sanitizeText(d.name, 120), d.email.toLowerCase(), sanitizeText(d.phone, 60), sanitizeText(d.website, 240), country, sanitizeText(d.city, 80), Math.min(100, score), sanitizeText(d.notes, 2000), dedupeKey]
    );
    await writeAudit({ actor: req.user.email, action: 'lead.create', entity: 'lead', entityId: rows[0].id, ip: getClientIp(req) });
    res.status(201).json({ lead: formatLead(rows[0]) });
  } catch (err) {
    next(err);
  }
});

// Bulk CSV / JSON lead importer (complements OSM & Google Places discovery)
router.post('/leads/import', requireAuth('operator'), async (req, res, next) => {
  try {
    const defaultCountry = String(req.body?.country || 'IN').toUpperCase().slice(0, 2) || 'IN';
    const defaultCity = sanitizeText(req.body?.city || '', 80);
    let items = [];
    if (typeof req.body?.csv === 'string' && req.body.csv.trim()) {
      items = parseLeadsCsv(req.body.csv, { defaultCountry, defaultCity });
    } else if (Array.isArray(req.body?.leads)) {
      items = req.body.leads.slice(0, 500).map((r) => ({
        company: sanitizeText(r.company || '', 160),
        name: sanitizeText(r.name || '', 120),
        email: sanitizeText(r.email || '', 180).toLowerCase(),
        phone: sanitizeText(r.phone || '', 60),
        website: sanitizeText(r.website || '', 240),
        country: String(r.country || defaultCountry).toUpperCase().slice(0, 2) || defaultCountry,
        city: sanitizeText(r.city || defaultCity, 80),
        notes: sanitizeText(r.notes || '', 2000),
        source: 'csv_import'
      })).filter((r) => r.company);
    }
    if (items.length === 0) {
      return res.status(400).json({ error: 'No valid leads found. Include a "company" column header in CSV.' });
    }

    let inserted = 0;
    let duplicates = 0;
    for (const item of items) {
      const score = computeLeadScore({
        email: item.email,
        phone: item.phone,
        website: item.website,
        mxValid: null,
        techGaps: item.website ? [] : ['no_website'],
        sizeSignal: null
      });
      const dedupeKey = `${item.country}:${item.city.toLowerCase()}:${item.company.toLowerCase().replace(/[^a-z0-9]+/g, '')}`;
      const { rowCount } = await query(
        `INSERT INTO leads (company, name, email, phone, website, country, city, source, score, stage, notes, dedupe_key)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'discovered', $10, $11)
         ON CONFLICT (dedupe_key) DO NOTHING`,
        [item.company, item.name, item.email, item.phone, item.website, item.country, item.city, item.source, score, item.notes || '', dedupeKey]
      );
      if (rowCount > 0) inserted += 1;
      else duplicates += 1;
    }

    await writeAudit({ actor: req.user.email, action: 'lead.import', entity: 'lead', detail: { total: items.length, inserted, duplicates }, ip: getClientIp(req) });
    res.status(201).json({ total: items.length, inserted, duplicates });
  } catch (err) {
    next(err);
  }
});

router.patch('/leads/:id', requireAuth('operator'), async (req, res, next) => {
  try {
    if (!isUuid(req.params.id)) return res.status(400).json({ error: 'Invalid lead ID format' });
    const updates = [];
    const vals = [];
    if (req.body.stage !== undefined) {
      const st = String(req.body.stage);
      if (!VALID_STAGES.has(st)) {
        return res.status(400).json({ error: `Invalid stage: ${st}` });
      }
      vals.push(st);
      updates.push(`stage = $${vals.length}`);
    }
    if (req.body.notes !== undefined) { vals.push(sanitizeText(req.body.notes, 2000)); updates.push(`notes = $${vals.length}`); }
    if (req.body.consentWhatsapp !== undefined) { vals.push(Boolean(req.body.consentWhatsapp)); updates.push(`consent_whatsapp = $${vals.length}`); }
    if (!updates.length) return res.status(400).json({ error: 'No fields to update' });

    vals.push(req.params.id);
    const { rows } = await query(
      `UPDATE leads SET ${updates.join(', ')}, updated_at = NOW() WHERE id = $${vals.length} RETURNING *`,
      vals
    );
    if (!rows[0]) return res.status(404).json({ error: 'Lead not found' });
    await writeAudit({ actor: req.user.email, action: 'lead.update', entity: 'lead', entityId: rows[0].id, detail: req.body, ip: getClientIp(req) });
    res.json({ lead: formatLead(rows[0]) });
  } catch (err) {
    next(err);
  }
});

router.get('/pipeline', async (_req, res, next) => {
  try {
    const stageKeys = KANBAN_STAGES.map((s) => s.key);
    const [{ rows }, { rows: countRows }] = await Promise.all([
      query(
        `SELECT * FROM leads WHERE stage = ANY($1::text[]) ORDER BY score DESC, updated_at DESC`,
        [stageKeys]
      ),
      query(
        `SELECT stage, COUNT(*)::int AS cnt FROM leads WHERE stage = ANY($1::text[]) GROUP BY stage`,
        [stageKeys]
      )
    ]);
    const totalByStage = Object.fromEntries(countRows.map((r) => [r.stage, r.cnt]));
    const grouped = Object.fromEntries(KANBAN_STAGES.map((s) => [s.key, []]));
    for (const r of rows) {
      if (grouped[r.stage] && grouped[r.stage].length < 50) {
        grouped[r.stage].push(formatLead(r));
      }
    }
    res.json({
      stages: KANBAN_STAGES.map((s) => ({
        key: s.key,
        label: s.label,
        count: totalByStage[s.key] || 0,
        leads: grouped[s.key]
      }))
    });
  } catch (err) {
    next(err);
  }
});

// --- Agents ---
router.get('/agents', async (_req, res, next) => {
  try {
    const [{ rows: states }, { rows: stats }] = await Promise.all([
      query(`SELECT * FROM agent_state ORDER BY agent_key ASC`),
      query(`
        SELECT agent_key,
               COUNT(*)::int AS runs24h,
               COUNT(*) FILTER (WHERE status = 'error')::int AS errors24h
        FROM agent_runs
        WHERE started_at >= NOW() - INTERVAL '24 hours'
        GROUP BY agent_key
      `)
    ]);
    const statMap = Object.fromEntries(stats.map((s) => [s.agent_key, s]));
    const order = ['lead_hunter', 'marketing', 'negotiation', 'closing', 'pricing', 'compliance'];
    states.sort((a, b) => order.indexOf(a.agent_key) - order.indexOf(b.agent_key));
    res.json({
      agents: states.map((s) => ({
        key: s.agent_key,
        name: s.name,
        description: s.description,
        enabled: Boolean(s.enabled),
        lastRunAt: s.last_run_at,
        lastStatus: s.last_status,
        runs24h: statMap[s.agent_key]?.runs24h || 0,
        errors24h: statMap[s.agent_key]?.errors24h || 0
      }))
    });
  } catch (err) {
    next(err);
  }
});

router.patch('/agents/:key', requireAuth('admin'), async (req, res, next) => {
  try {
    const enabled = Boolean(req.body.enabled);
    const { rows } = await query(
      `UPDATE agent_state SET enabled = $2, updated_at = NOW() WHERE agent_key = $1 RETURNING *`,
      [req.params.key, enabled]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Agent not found' });
    await writeAudit({ actor: req.user.email, action: 'agent.toggle', entity: 'agent', entityId: req.params.key, detail: { enabled }, ip: getClientIp(req) });
    res.json({
      agent: {
        key: rows[0].agent_key,
        name: rows[0].name,
        description: rows[0].description,
        enabled: Boolean(rows[0].enabled),
        lastRunAt: rows[0].last_run_at,
        lastStatus: rows[0].last_status
      }
    });
  } catch (err) {
    next(err);
  }
});

router.post('/agents/:key/run', requireAuth('operator'), async (req, res, next) => {
  try {
    const run = await runAgent(req.params.key, {
      trigger: 'manual',
      actor: req.user.email,
      ip: getClientIp(req),
      params: req.body?.params || {}
    });
    res.json({ run });
  } catch (err) {
    next(err);
  }
});

router.get('/agents/runs', async (req, res, next) => {
  try {
    const agent = req.query.agent ? String(req.query.agent) : null;
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
    const { rows } = agent
      ? await query(`SELECT * FROM agent_runs WHERE agent_key = $1 ORDER BY started_at DESC LIMIT $2`, [agent, limit])
      : await query(`SELECT * FROM agent_runs ORDER BY started_at DESC LIMIT $1`, [limit]);
    res.json({ runs: rows.map(formatRunRow) });
  } catch (err) {
    next(err);
  }
});

// --- Marketing / Outreach ---
router.get('/sequences', async (_req, res, next) => {
  try {
    const [{ rows: seqRows }, { rows: varRows }, warmup] = await Promise.all([
      query(`SELECT id, name, channel, steps FROM sequences ORDER BY created_at ASC`),
      query(`SELECT variant, sent, replies FROM variant_stats ORDER BY variant ASC`),
      getWarmupStatus()
    ]);
    res.json({
      sequences: seqRows.map((s) => ({ id: s.id, name: s.name, channel: s.channel, steps: s.steps })),
      variantStats: varRows.map((v) => ({
        variant: v.variant,
        sent: Number(v.sent),
        replies: Number(v.replies),
        replyRate: v.sent > 0 ? Number(((v.replies / v.sent) * 100).toFixed(1)) : 0
      })),
      warmup
    });
  } catch (err) {
    next(err);
  }
});

router.get('/outreach', async (req, res, next) => {
  try {
    const status = req.query.status ? String(req.query.status) : null;
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
    const { rows } = status
      ? await query(
          `SELECT om.*, l.company FROM outreach_messages om JOIN leads l ON l.id = om.lead_id WHERE om.status = $1 ORDER BY om.created_at DESC LIMIT $2`,
          [status, limit]
        )
      : await query(
          `SELECT om.*, l.company FROM outreach_messages om JOIN leads l ON l.id = om.lead_id ORDER BY om.created_at DESC LIMIT $1`,
          [limit]
        );
    res.json({
      messages: rows.map((r) => ({
        id: r.id,
        leadId: r.lead_id,
        company: r.company,
        channel: r.channel,
        step: Number(r.step),
        subject: r.subject || '',
        body: r.body,
        status: r.status,
        spamScore: Number(r.spam_score),
        language: r.language || 'en',
        variant: r.variant || 'A',
        sentAt: r.sent_at,
        createdAt: r.created_at,
        blockReason: r.block_reason || ''
      }))
    });
  } catch (err) {
    next(err);
  }
});

router.post('/outreach/:id/complete', requireAuth('operator'), async (req, res, next) => {
  try {
    if (!isUuid(req.params.id)) return res.status(400).json({ error: 'Invalid outreach task ID' });
    const { rows } = await query(
      `UPDATE outreach_messages SET status = 'done', sent_at = NOW() WHERE id = $1 RETURNING *`,
      [req.params.id]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Outreach task not found' });
    res.json({ message: { id: rows[0].id, status: rows[0].status, sentAt: rows[0].sent_at } });
  } catch (err) {
    next(err);
  }
});

// --- Conversations & Negotiation ---
router.get('/conversations', async (req, res, next) => {
  try {
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
    const { rows } = await query(
      `SELECT c.*, COALESCE(l.company, 'Web Visitor') AS company
       FROM conversations c
       LEFT JOIN leads l ON l.id = c.lead_id
       ORDER BY c.last_message_at DESC
       LIMIT $1`,
      [limit]
    );
    res.json({
      conversations: rows.map((c) => ({
        id: c.id,
        leadId: c.lead_id,
        company: c.company,
        channel: c.channel,
        language: c.language,
        status: c.status,
        lastMessageAt: c.last_message_at,
        lastMessagePreview: c.last_message_preview || ''
      }))
    });
  } catch (err) {
    next(err);
  }
});

router.get('/conversations/:id', async (req, res, next) => {
  try {
    if (!isUuid(req.params.id)) return res.status(400).json({ error: 'Invalid conversation ID' });
    const [{ rows: convRows }, { rows: msgRows }, { rows: negRows }] = await Promise.all([
      query(`SELECT c.*, COALESCE(l.company, 'Web Visitor') AS company FROM conversations c LEFT JOIN leads l ON l.id = c.lead_id WHERE c.id = $1`, [req.params.id]),
      query(`SELECT id, direction, body, language, intent, status, created_at FROM messages WHERE conversation_id = $1 ORDER BY created_at ASC`, [req.params.id]),
      query(`SELECT currency, list_price, floor_price, current_offer, round, status FROM negotiations WHERE conversation_id = $1`, [req.params.id])
    ]);
    if (!convRows[0]) return res.status(404).json({ error: 'Conversation not found' });
    const c = convRows[0];
    const n = negRows[0];
    res.json({
      conversation: {
        id: c.id, leadId: c.lead_id, company: c.company, channel: c.channel,
        language: c.language, status: c.status, lastMessageAt: c.last_message_at
      },
      messages: msgRows.map((m) => ({
        id: m.id, direction: m.direction, body: m.body, language: m.language,
        intent: m.intent, status: m.status, createdAt: m.created_at
      })),
      negotiation: n ? {
        currency: n.currency, listPrice: Number(n.list_price), floorPrice: Number(n.floor_price),
        currentOffer: Number(n.current_offer), round: Number(n.round), status: n.status
      } : null
    });
  } catch (err) {
    next(err);
  }
});

router.post('/conversations/:id/reply', requireAuth('operator'), async (req, res, next) => {
  try {
    if (!isUuid(req.params.id)) return res.status(400).json({ error: 'Invalid conversation ID' });
    const body = sanitizeText(req.body?.body, 4000);
    if (!body) return res.status(400).json({ error: 'Reply body is required' });
    const { rows: convRows } = await query(
      `SELECT c.*, l.email AS lead_email, l.phone AS lead_phone, l.company
       FROM conversations c
       LEFT JOIN leads l ON l.id = c.lead_id
       WHERE c.id = $1`,
      [req.params.id]
    );
    if (!convRows[0]) return res.status(404).json({ error: 'Conversation not found' });
    const conv = convRows[0];
    const settings = await getSettingsRow();
    const dryRun = settings.mode !== 'live';
    let status = 'sent';

    if (conv.channel === 'email' && conv.lead_email) {
      const r = await sendEmail({
        to: conv.lead_email,
        subject: `Re: ${conv.company || 'Your inquiry'}`,
        text: body,
        fromName: settings.sender_name,
        fromEmail: settings.sender_email,
        dryRun
      });
      status = r.status;
    } else if (conv.channel === 'whatsapp') {
      const waPhone = conv.lead_phone || (conv.public_session_id?.startsWith('wa_') ? conv.public_session_id.slice(3) : '');
      if (waPhone) {
        const r = await sendWhatsAppMessage({ toPhone: waPhone, body, dryRun });
        status = r.status;
      }
    }

    const { rows } = await query(
      `INSERT INTO messages (conversation_id, direction, body, language, intent, status)
       VALUES ($1, 'out', $2, $3, 'manual_override', $4)
       RETURNING id, direction, body, language, intent, status, created_at`,
      [req.params.id, body, conv.language || 'en', status]
    );
    await query(`UPDATE conversations SET last_message_at = NOW(), last_message_preview = $2 WHERE id = $1`, [req.params.id, body.slice(0, 140)]);
    res.status(201).json({
      message: {
        id: rows[0].id, direction: rows[0].direction, body: rows[0].body,
        language: rows[0].language, intent: rows[0].intent, status: rows[0].status, createdAt: rows[0].created_at
      }
    });
  } catch (err) {
    next(err);
  }
});

router.post('/negotiation/simulate', requireAuth('viewer'), async (req, res, next) => {
  try {
    const message = sanitizeText(req.body?.message, 2000);
    if (!message) return res.status(400).json({ error: 'message is required' });
    const country = String(req.body?.country || 'IN').toUpperCase().slice(0, 2);
    const out = await simulateNegotiation({ message, country });
    res.json(out);
  } catch (err) {
    next(err);
  }
});

// Helper endpoint for operators to inject a test inbound reply for a lead (triggers live negotiation pipeline)
router.post('/conversations/inbound', requireAuth('operator'), async (req, res, next) => {
  try {
    const body = sanitizeText(req.body?.body, 2000);
    if (!body) return res.status(400).json({ error: 'body is required' });
    if (req.body?.leadId && !isUuid(req.body.leadId)) {
      return res.status(400).json({ error: 'Invalid leadId format' });
    }
    const out = await processInboundMessage({
      leadId: req.body?.leadId || null,
      channel: req.body?.channel || 'email',
      body,
      senderEmail: req.body?.senderEmail || '',
      senderPhone: req.body?.senderPhone || ''
    });
    res.json(out);
  } catch (err) {
    next(err);
  }
});

// --- Pricing ---
router.get('/pricing', async (_req, res, next) => {
  try {
    res.json(await getPricingState());
  } catch (err) {
    next(err);
  }
});

router.put('/pricing/config', requireAuth('admin'), async (req, res, next) => {
  try {
    const state = await updatePricingConfig(req.body || {});
    await writeAudit({ actor: req.user.email, action: 'pricing.config.update', entity: 'pricing', detail: req.body, ip: getClientIp(req) });
    res.json(state);
  } catch (err) {
    next(err);
  }
});

router.put('/pricing/countries/:code', requireAuth('admin'), async (req, res, next) => {
  try {
    const state = await updateCountryPricing(req.params.code, req.body || {});
    await writeAudit({ actor: req.user.email, action: 'pricing.country.update', entity: 'country_pricing', entityId: req.params.code, detail: req.body, ip: getClientIp(req) });
    res.json(state);
  } catch (err) {
    next(err);
  }
});

router.post('/pricing/quote', async (req, res, next) => {
  try {
    const country = String(req.body?.country || 'IN').toUpperCase();
    const discountPct = Number(req.body?.discountPct || 0);
    res.json(await calculateQuote(country, discountPct));
  } catch (err) {
    next(err);
  }
});

router.post('/pricing/escalate-now', requireAuth('admin'), async (req, res, next) => {
  try {
    const resEsc = await evaluateAndEscalatePrice({ force: true });
    await writeAudit({ actor: req.user.email, action: 'pricing.escalate_now', entity: 'pricing', detail: resEsc, ip: getClientIp(req) });
    res.json(await getPricingState());
  } catch (err) {
    next(err);
  }
});

router.post('/pricing/sync-fx', requireAuth('admin'), async (req, res, next) => {
  try {
    const state = await syncLiveFxRates();
    await writeAudit({ actor: req.user.email, action: 'pricing.sync_fx', entity: 'country_pricing', detail: state.fxSync, ip: getClientIp(req) });
    res.json(state);
  } catch (err) {
    next(err);
  }
});

// --- Deals ---
router.get('/deals', async (_req, res, next) => {
  try {
    const env = loadEnv();
    const { rows } = await query(
      `SELECT d.*, l.company
       FROM deals d
       JOIN leads l ON l.id = d.lead_id
       ORDER BY d.created_at DESC
       LIMIT 100`
    );
    res.json({
      deals: rows.map((d) => ({
        id: d.id,
        leadId: d.lead_id,
        company: d.company,
        country: d.country,
        currency: d.currency,
        amount: Number(d.amount),
        amountInr: Number(d.amount_inr),
        status: d.status,
        signedAt: d.signed_at,
        paidAt: d.paid_at,
        paymentProvider: d.payment_provider || '',
        paymentLinkUrl: d.payment_link_url || '',
        contractUrl: d.contract_token ? `${env.APP_BASE_URL}/contract/${d.contract_token}` : '',
        closedAt: d.closed_at,
        onboardedAt: d.onboarded_at,
        createdAt: d.created_at
      }))
    });
  } catch (err) {
    next(err);
  }
});

router.post('/deals/:id/cancel', requireAuth('admin'), async (req, res, next) => {
  try {
    if (!isUuid(req.params.id)) return res.status(400).json({ error: 'Invalid deal ID' });
    const { rows } = await query(
      `UPDATE deals SET status = 'cancelled'
       WHERE id = $1 AND status IN ('terms_accepted', 'contract_sent')
       RETURNING *`,
      [req.params.id]
    );
    if (!rows[0]) {
      return res.status(404).json({ error: 'Pending deal not found (already closed or cancelled)' });
    }
    await writeAudit({ actor: req.user.email, action: 'deal.cancel', entity: 'deal', entityId: rows[0].id, ip: getClientIp(req) });
    res.json({ ok: true, id: rows[0].id, status: rows[0].status });
  } catch (err) {
    next(err);
  }
});

// --- Exceptions ---
router.get('/exceptions', async (req, res, next) => {
  try {
    const status = String(req.query.status || 'open');
    const where = status === 'all' ? '' : `WHERE e.status = $1`;
    const params = status === 'all' ? [] : [status];
    const { rows } = await query(
      `SELECT e.*, COALESCE(l.company, '') AS company
       FROM exceptions e
       LEFT JOIN leads l ON l.id = e.lead_id
       ${where}
       ORDER BY e.created_at DESC
       LIMIT 100`,
      params
    );
    res.json({
      exceptions: rows.map((e) => ({
        id: e.id,
        type: e.type,
        severity: e.severity,
        leadId: e.lead_id,
        company: e.company,
        title: e.title,
        detail: e.detail || {},
        status: e.status,
        createdAt: e.created_at,
        resolvedAt: e.resolved_at,
        resolution: e.resolution || ''
      }))
    });
  } catch (err) {
    next(err);
  }
});

router.post('/exceptions/:id/resolve', requireAuth('operator'), async (req, res, next) => {
  try {
    if (!isUuid(req.params.id)) return res.status(400).json({ error: 'Invalid exception ID' });
    const resolution = sanitizeText(req.body?.resolution || 'Reviewed by operator', 1000);
    const action = ['approve', 'reject', 'dismiss'].includes(req.body?.action) ? req.body.action : 'dismiss';
    const { rows } = await query(
      `UPDATE exceptions
       SET status = 'resolved', resolution = $2, action_taken = $3, resolved_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [req.params.id, resolution, action]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Exception not found' });
    const exc = rows[0];

    // Apply workflow state transition to the linked lead & escalated conversation
    if (exc.lead_id) {
      if (action === 'approve' || action === 'dismiss') {
        await query(
          `UPDATE leads SET stage = 'negotiating', updated_at = NOW() WHERE id = $1 AND stage = 'exception'`,
          [exc.lead_id]
        );
        await query(
          `UPDATE conversations SET status = 'negotiating' WHERE lead_id = $1 AND status = 'escalated'`,
          [exc.lead_id]
        );
      } else if (action === 'reject' && ['below_floor', 'legal_flag'].includes(exc.type)) {
        await query(
          `UPDATE leads SET stage = 'disqualified', updated_at = NOW() WHERE id = $1 AND stage = 'exception'`,
          [exc.lead_id]
        );
        await query(
          `UPDATE conversations SET status = 'closed' WHERE lead_id = $1 AND status = 'escalated'`,
          [exc.lead_id]
        );
      }
    }

    await writeAudit({ actor: req.user.email, action: 'exception.resolve', entity: 'exception', entityId: exc.id, detail: { action, resolution }, ip: getClientIp(req) });
    res.json({
      exception: {
        id: exc.id, type: exc.type, severity: exc.severity,
        leadId: exc.lead_id, title: exc.title, detail: exc.detail,
        status: exc.status, createdAt: exc.created_at, resolvedAt: exc.resolved_at, resolution: exc.resolution
      }
    });
  } catch (err) {
    next(err);
  }
});

// --- Budget Guard ---
router.get('/budget', async (_req, res, next) => {
  try {
    res.json(await getBudgetSummary());
  } catch (err) {
    next(err);
  }
});

router.post('/budget/ledger', requireAuth('admin'), async (req, res, next) => {
  try {
    const item = sanitizeText(req.body?.item, 160);
    if (!item) return res.status(400).json({ error: 'item is required' });
    const summary = await addBudgetExpense({
      item,
      category: sanitizeText(req.body?.category || 'infrastructure', 60),
      amountInr: req.body?.amountInr,
      note: sanitizeText(req.body?.note || '', 300)
    });
    await writeAudit({ actor: req.user.email, action: 'budget.add', entity: 'budget_ledger', detail: { item, amountInr: req.body?.amountInr }, ip: getClientIp(req) });
    res.status(201).json(summary);
  } catch (err) {
    next(err);
  }
});

router.delete('/budget/ledger/:id', requireAuth('admin'), async (req, res, next) => {
  try {
    if (!isUuid(req.params.id)) return res.status(400).json({ error: 'Invalid ledger item ID' });
    const summary = await deleteBudgetExpense(req.params.id);
    await writeAudit({ actor: req.user.email, action: 'budget.delete', entity: 'budget_ledger', entityId: req.params.id, ip: getClientIp(req) });
    res.json(summary);
  } catch (err) {
    next(err);
  }
});

// --- Settings, Launch Checklist, Compliance, Audit ---
router.get('/settings', async (_req, res, next) => {
  try {
    const row = await getSettingsRow();
    res.json({
      settings: formatSettings(row),
      integrations: getIntegrationStatus(loadEnv())
    });
  } catch (err) {
    next(err);
  }
});

router.put('/settings', requireAuth('admin'), async (req, res, next) => {
  try {
    const b = req.body || {};
    const cur = await getSettingsRow();

    const nextMode = b.mode === 'live' || b.mode === 'dry_run' ? b.mode : cur.mode;
    const merged = {
      ...cur,
      mode: nextMode,
      company_name: b.companyName !== undefined ? sanitizeText(b.companyName, 160) : cur.company_name,
      sender_name: b.senderName !== undefined ? sanitizeText(b.senderName, 120) : cur.sender_name,
      sender_email: b.senderEmail !== undefined ? sanitizeText(b.senderEmail, 180).toLowerCase() : cur.sender_email,
      physical_address: b.physicalAddress !== undefined ? sanitizeText(b.physicalAddress, 400) : cur.physical_address,
      warmup_start: b.warmupStart !== undefined ? safeClampedInt(b.warmupStart, 1, 50, cur.warmup_start) : cur.warmup_start,
      warmup_increment: b.warmupIncrement !== undefined ? safeClampedInt(b.warmupIncrement, 1, 25, cur.warmup_increment) : cur.warmup_increment,
      warmup_max_cap: b.warmupMaxCap !== undefined ? safeClampedInt(b.warmupMaxCap, 5, 200, cur.warmup_max_cap) : cur.warmup_max_cap,
      min_lead_score: b.minLeadScore !== undefined ? safeClampedInt(b.minLeadScore, 0, 100, cur.min_lead_score) : cur.min_lead_score,
      blocked_countries: Array.isArray(b.blockedCountries) ? b.blockedCountries.map((c) => String(c).toUpperCase().trim()).filter(Boolean) : cur.blocked_countries,
      consent_required_countries: Array.isArray(b.consentRequiredCountries) ? b.consentRequiredCountries.map((c) => String(c).toUpperCase().trim()).filter(Boolean) : cur.consent_required_countries,
      ai_disclosure: b.aiDisclosure !== undefined ? Boolean(b.aiDisclosure) : cur.ai_disclosure,
      auto_reply: b.autoReply !== undefined ? Boolean(b.autoReply) : cur.auto_reply,
      onboarding_delivery_url: b.onboardingDeliveryUrl !== undefined ? sanitizeText(b.onboardingDeliveryUrl, 300) : cur.onboarding_delivery_url,
      calendar_url: b.calendarUrl !== undefined ? sanitizeText(b.calendarUrl, 300) : cur.calendar_url
    };

    // Validate Launch Checklist against the MERGED settings so updating sender identity + mode='live' together works
    if (nextMode === 'live') {
      const checklist = await evaluateLaunchChecklist(merged);
      if (!checklist.ready) {
        return res.status(412).json({
          error: 'Cannot switch to LIVE mode until all required Launch Checklist items pass.',
          failing: checklist.failing
        });
      }
    }

    const setLiveSince = nextMode === 'live' && !cur.live_since;

    const { rows } = await query(
      `UPDATE settings SET
         mode = $1,
         live_since = CASE WHEN $2 THEN NOW() ELSE live_since END,
         company_name = $3,
         sender_name = $4,
         sender_email = $5,
         physical_address = $6,
         warmup_start = $7,
         warmup_increment = $8,
         warmup_max_cap = $9,
         min_lead_score = $10,
         blocked_countries = $11,
         consent_required_countries = $12,
         ai_disclosure = $13,
         auto_reply = $14,
         onboarding_delivery_url = $15,
         calendar_url = $16,
         updated_at = NOW()
       WHERE id = 1
       RETURNING *`,
      [
        merged.mode,
        setLiveSince,
        merged.company_name,
        merged.sender_name,
        merged.sender_email,
        merged.physical_address,
        merged.warmup_start,
        merged.warmup_increment,
        merged.warmup_max_cap,
        merged.min_lead_score,
        merged.blocked_countries,
        merged.consent_required_countries,
        merged.ai_disclosure,
        merged.auto_reply,
        merged.onboarding_delivery_url,
        merged.calendar_url
      ]
    );
    const switchingToLive = cur.mode !== 'live' && nextMode === 'live';
    if (switchingToLive) {
      // Any lead that only received dry-run 'simulated' emails becomes immediately due for real Step 1 outreach
      await query(
        `UPDATE leads l
         SET stage = 'enrolled', next_action_at = NOW(), updated_at = NOW()
         WHERE l.stage IN ('enrolled', 'contacted')
           AND l.email <> ''
           AND NOT EXISTS (
             SELECT 1 FROM outreach_messages om
             WHERE om.lead_id = l.id AND om.channel = 'email' AND om.status = 'sent'
           )`
      );
      // Clean up legacy email-less enrolled rows
      await query(
        `UPDATE leads
         SET stage = 'enriched', next_action_at = NULL, updated_at = NOW()
         WHERE stage = 'enrolled'
           AND (email IS NULL OR email = '')
           AND (phone IS NULL OR phone = '' OR consent_whatsapp = FALSE)`
      );
    }

    await writeAudit({ actor: req.user.email, action: 'settings.update', entity: 'settings', detail: { mode: nextMode }, ip: getClientIp(req) });
    res.json({ settings: formatSettings(rows[0]), integrations: getIntegrationStatus(loadEnv()) });

    if (switchingToLive) {
      // Kick off immediate live outreach + discovery in the background without blocking the HTTP response
      setImmediate(() => {
        runAgent('marketing', { trigger: 'live_activated', actor: req.user.email, ip: getClientIp(req) }).catch(() => {});
      });
    }
  } catch (err) {
    next(err);
  }
});

router.get('/launch-checklist', async (_req, res, next) => {
  try {
    const result = await evaluateLaunchChecklist();
    res.json({ ready: result.ready, items: result.items });
  } catch (err) {
    next(err);
  }
});

router.get('/compliance/opt-outs', async (_req, res, next) => {
  try {
    const { rows } = await query(`SELECT id, email, phone, reason, source, created_at FROM opt_outs ORDER BY created_at DESC LIMIT 200`);
    res.json({
      optOuts: rows.map((r) => ({
        id: r.id, email: r.email, phone: r.phone, reason: r.reason, source: r.source, createdAt: r.created_at
      }))
    });
  } catch (err) {
    next(err);
  }
});

router.post('/compliance/opt-outs', requireAuth('operator'), async (req, res, next) => {
  try {
    const optOut = await addOptOut({
      email: req.body?.email || '',
      phone: req.body?.phone || '',
      reason: sanitizeText(req.body?.reason || 'manual_suppression', 200),
      source: 'operator'
    });
    await writeAudit({ actor: req.user.email, action: 'compliance.opt_out.add', entity: 'opt_out', entityId: optOut.id, ip: getClientIp(req) });
    res.status(201).json({ optOut });
  } catch (err) {
    next(err);
  }
});

router.post('/compliance/spam-check', async (req, res) => {
  const result = scoreSpam({
    subject: String(req.body?.subject || ''),
    body: String(req.body?.body || '')
  });
  res.json(result);
});

router.get('/audit', async (req, res, next) => {
  try {
    const limit = Math.min(300, Math.max(1, Number(req.query.limit) || 100));
    const { rows } = await query(`SELECT id, actor, action, entity, entity_id, detail, ip, created_at FROM audit_logs ORDER BY created_at DESC LIMIT $1`, [limit]);
    res.json({
      logs: rows.map((r) => ({
        id: r.id, actor: r.actor, action: r.action, entity: r.entity,
        entityId: r.entity_id, detail: r.detail, ip: r.ip, createdAt: r.created_at
      }))
    });
  } catch (err) {
    next(err);
  }
});

export default router;
