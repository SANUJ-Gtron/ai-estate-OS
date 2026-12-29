import { query } from '../db/pool.js';
import { loadEnv } from '../config/env.js';
import { signUnsubscribeToken } from '../lib/security.js';
import {
  getSettingsRow,
  getWarmupStatus,
  isOptedOut,
  canOutreachLead,
  scoreSpam,
  buildOutreachStatusFilter
} from '../services/compliance.js';
import { calculateQuote } from '../services/pricing.js';
import { sendEmail, sendWhatsAppMessage, isValidEmailAddress } from '../services/channels.js';
import { generateWithRouter, LANGUAGE_LABELS } from '../services/llm.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const BANNED_AI_CLICHES_RE = /\b(turnkey|ready-made|deduplication|lock-in|i hope this email finds you well|delve|leverage|synergy|ai-assisted client acquisition studio|as an ai)\b/i;

export const MARKET_PRIORITY_RANK = {
  CH: 100,
  US: 95,
  GB: 90,
  AE: 88,
  AU: 86,
  SG: 85,
  DE: 82,
  NL: 82,
  IE: 82,
  FR: 78,
  NZ: 76,
  SA: 76,
  ES: 72,
  CA: 70,
  IN: 40
};

export function getMarketPriorityRank(countryCode) {
  const code = String(countryCode || '').trim().toUpperCase().slice(0, 2);
  return MARKET_PRIORITY_RANK[code] ?? 50;
}

const MARKET_PRIORITY_SQL = `
  CASE UPPER(COALESCE(country, ''))
    WHEN 'CH' THEN 100
    WHEN 'US' THEN 95
    WHEN 'GB' THEN 90
    WHEN 'AE' THEN 88
    WHEN 'AU' THEN 86
    WHEN 'SG' THEN 85
    WHEN 'DE' THEN 82
    WHEN 'NL' THEN 82
    WHEN 'IE' THEN 82
    WHEN 'FR' THEN 78
    WHEN 'NZ' THEN 76
    WHEN 'SA' THEN 76
    WHEN 'ES' THEN 72
    WHEN 'CA' THEN 70
    WHEN 'IN' THEN 40
    ELSE 50
  END
`;

export const HUMAN_SEQUENCE_STEPS = [
  {
    step: 1,
    delayDays: 0,
    subjectVariants: [
      'Quick question about {{company}}',
      'After-hours buyer inquiries at {{company}}',
      'Noticed something on {{company}}\'s site'
    ],
    body: `Hi {{first_name}},

{{human_observation}}

In {{city}}, most buyers message 3 or 4 agencies at once and end up viewing with whoever replies in the first couple of minutes.

I build a simple, one-time setup inside a brokerage's own tools that replies to portal inquiries in under a minute, keeps CRM notes tidy, and books viewings automatically — no monthly retainers.

Worth sending a 90-second example of how it would look for {{company}}?

Best,
{{sender_name}}`
  },
  {
    step: 2,
    delayDays: 2,
    subjectVariants: [
      'Re: Quick question about {{company}}',
      'One extra viewing in {{city}}'
    ],
    body: `Hi {{first_name}},

Wanted to bump this up in case it got buried between viewings.

Most brokerages I speak with find that even 2 or 3 warm portal inquiries a week slip through after 6pm. In {{city}}, just one recovered commission covers the entire one-time setup ({{local_price}}) many times over.

Happy to share a short breakdown tailored to {{company}} if you're open to a look.

Best,
{{sender_name}}`
  },
  {
    step: 3,
    delayDays: 5,
    subjectVariants: [
      'How the 48-hour setup works for {{company}}',
      'Quick outline for {{company}}'
    ],
    body: `Hi {{first_name}},

To keep it concrete, here is everything we install directly inside your own accounts in 48 hours:
- Portal and web inquiries get a helpful reply in under 60 seconds, 24/7
- Qualified buyers are routed to the right agent with clean CRM notes
- Viewing reminders go out automatically via WhatsApp and email

It's a flat one-time setup of {{local_price}} — you own everything with zero ongoing agency fees.

Reply "yes" and I'll send the rollout checklist and timeline for {{company}}.

Best,
{{sender_name}}`
  },
  {
    step: 4,
    delayDays: 9,
    subjectVariants: [
      'Should I close the loop?',
      'Closing the loop — {{company}}'
    ],
    body: `Hi {{first_name}},

I don't want to crowd your inbox — sounds like lead response might not be a priority for {{company}} right now.

If you ever want to tighten up after-hours inquiry follow-up later this quarter, just hit reply and I'll send everything over. Wishing your team a strong month in {{city}}.

Warm regards,
{{sender_name}}`
  }
];

export function buildHumanObservation({ company = 'your agency', city = '', techGaps = [], techStack = [] } = {}) {
  const gaps = new Set(Array.isArray(techGaps) ? techGaps : []);
  const place = city ? ` in ${city}` : '';
  const name = String(company || 'your agency').trim();

  if (gaps.has('no_website')) {
    return `I came across ${name}${place} on local listings and noticed you don't have a live booking page set up yet, so evening buyer inquiries probably wait for a manual callback.`;
  }
  if (gaps.has('website_unreachable')) {
    return `I tried opening ${name}'s site${place} earlier and noticed it didn't load cleanly, which usually means portal buyers have no instant way to reach an agent.`;
  }
  if (gaps.has('no_booking') && gaps.has('no_chat')) {
    return `I took a quick look at ${name}'s site${place} — when a buyer browses a listing after hours, there's no instant chat or viewing scheduler to catch them before they move on.`;
  }
  if (gaps.has('no_whatsapp')) {
    return `I browsed ${name}'s listings${place} earlier and noticed buyers can't jump straight into a WhatsApp chat or book a viewing when they're searching at night.`;
  }
  if (gaps.has('no_crm')) {
    return `I was looking at ${name}${place} earlier — with inquiry volume coming in across portals, keeping every buyer followed up on manually gets tough while agents are out on viewings.`;
  }
  if (gaps.has('no_booking')) {
    return `I checked out ${name}'s website${place} earlier — the listings look great, though buyers still have to wait on back-and-forth emails or calls just to book a viewing.`;
  }
  if (gaps.has('no_chat')) {
    return `I visited ${name}'s site${place} earlier and noticed visitors browsing after office hours have to leave a form and wait until morning to hear back from an agent.`;
  }
  if (Array.isArray(techStack) && techStack.includes('crm')) {
    return `I looked over ${name}'s site${place} — looks like you already have solid systems in place, so I was curious how you handle buyer inquiries that land after office hours.`;
  }
  return `I came across ${name}${place} and was curious how your team handles buyer inquiries that come in after office hours or while agents are out on viewings.`;
}

export function formatHumanFooter({ aiDisclosure = false, physicalAddress = '', unsubUrl = '' } = {}) {
  const lines = [''];
  if (aiDisclosure) {
    lines.push('Note: Prepared with AI research assistance by our outreach desk.');
  }
  if (physicalAddress && String(physicalAddress).trim()) {
    lines.push(String(physicalAddress).trim());
  }
  if (unsubUrl) {
    lines.push(`If this isn't relevant right now, you can opt out here: ${unsubUrl}`);
  }
  return lines.join('\n');
}

function getFirstNameGreeting(lead) {
  const rawName = String(lead.name || '').trim();
  if (rawName) {
    return rawName.split(/\s+/)[0];
  }
  const company = String(lead.company || '').trim();
  return company ? `${company} team` : 'there';
}

function renderTemplate(tpl, vars) {
  return String(tpl || '').replace(/\{\{(\w+)\}\}/g, (_, k) => (vars[k] != null ? String(vars[k]) : ''));
}

async function maybeHumanizeStepOne({ env, lead, vars, subject, body }) {
  const hasLlm = Boolean(env.GEMINI_API_KEY || env.GROQ_API_KEY || env.OPENROUTER_API_KEY);
  if (!hasLlm || env.NODE_ENV === 'test') {
    return { subject, body };
  }
  const targetLang = String(lead.language || 'en').toLowerCase().slice(0, 2);
  const langName = LANGUAGE_LABELS[targetLang] || 'English';
  const llmRes = await generateWithRouter({
    systemPrompt: `You are an intelligent, warm human B2B real estate consultant writing a short 1-to-1 cold email in ${langName}. Keep the email under 100 words, natural, conversational, and easy to skim. Never use robotic AI buzzwords (no "turnkey", "ready-made", "leverage", "delve", "synergy", "I hope this email finds you well", "deduplication", "lock-in"). Keep the exact sender sign-off (${vars.sender_name}). Output ONLY the email body with no subject line and no extra commentary.`,
    userPrompt: `Rewrite/localize this draft naturally in ${langName} for ${vars.company} in ${vars.city} (recipient greeting: ${vars.first_name}):\n\n${body}`,
    fallbackText: body,
    useCache: true
  });
  const candidate = String(llmRes?.text || '').trim();
  const wordCount = candidate ? candidate.split(/\s+/).length : 0;
  if (
    !candidate
    || wordCount < 25
    || wordCount > 115
    || BANNED_AI_CLICHES_RE.test(candidate)
    || /^subject:/i.test(candidate)
  ) {
    return { subject, body };
  }
  const checkSpam = scoreSpam({ subject, body: `${candidate}\nopt out` });
  if (checkSpam.verdict !== 'good') {
    return { subject, body };
  }
  return { subject, body: candidate };
}

async function pickSubjectVariant(variants) {
  const letters = ['A', 'B', 'C'];
  const { rows } = await query(`SELECT variant, sent, replies FROM variant_stats`);
  const map = Object.fromEntries(rows.map((r) => [r.variant, r]));

  // Epsilon-greedy: 20% exploration, 80% best reply-rate variant
  if (Math.random() < 0.2 || rows.length === 0) {
    const idx = Math.floor(Math.random() * variants.length);
    return { variant: letters[idx] || 'A', subject: variants[idx] || variants[0] };
  }
  let bestIdx = 0;
  let bestRate = -1;
  variants.forEach((_, idx) => {
    const stat = map[letters[idx]];
    const rate = stat && stat.sent > 0 ? stat.replies / stat.sent : 0;
    if (rate > bestRate) {
      bestRate = rate;
      bestIdx = idx;
    }
  });
  return { variant: letters[bestIdx] || 'A', subject: variants[bestIdx] || variants[0] };
}

export async function marketingAgent({ params = {} } = {}) {
  const env = loadEnv();
  const runStartedAt = Date.now();
  const maxDurationMs = Math.max(15000, Number(params.maxDurationMs) || 65000);
  const settings = await getSettingsRow();
  const dryRun = settings.mode !== 'live';
  const countedStatuses = buildOutreachStatusFilter(settings.mode);
  const warmup = await getWarmupStatus(settings);
  const remainingToday = Math.max(0, warmup.capToday - warmup.sentToday);
  const maxSends = Math.min(Number(params.maxSends) || 10, remainingToday);

  const { rows: seqRows } = await query(`SELECT * FROM sequences WHERE active = TRUE AND channel = 'email' ORDER BY created_at ASC LIMIT 1`);
  const sequence = seqRows[0];
  if (!sequence) {
    return { summary: 'No active email sequence found.', output: { enrolled: 0, sent: 0 } };
  }

  // Automatically upgrade legacy robotic seeded sequence in live DB to crisp human consultative steps
  const rawStepsJson = JSON.stringify(sequence.steps || []);
  if (
    sequence.name === 'Global Real Estate Workflow Audit'
    && /\b(turnkey|ready-made|deduplication|lock-in)\b/i.test(rawStepsJson)
  ) {
    await query(`UPDATE sequences SET steps = $1::jsonb WHERE id = $2`, [JSON.stringify(HUMAN_SEQUENCE_STEPS), sequence.id]);
    sequence.steps = HUMAN_SEQUENCE_STEPS;
  }

  const steps = Array.isArray(sequence.steps) ? sequence.steps : [];
  const maxStepNum = steps.reduce((m, s) => Math.max(m, Number(s.step) || 0), 0);

  // Heal legacy leads that were enrolled without an email or WhatsApp opt-in so Enrolled count stays accurate
  await query(
    `UPDATE leads
     SET stage = 'enriched', next_action_at = NULL, updated_at = NOW()
     WHERE stage = 'enrolled'
       AND (email IS NULL OR TRIM(email) = '')
       AND (phone IS NULL OR TRIM(phone) = '' OR consent_whatsapp = FALSE)`
  );

  // 1. Auto-enroll contactable discovered/enriched leads, prioritizing high-paying global markets first.
  // Leads that already have a real email are never trapped below the default 55 score threshold
  // (if an operator explicitly raises min_lead_score > 55, their custom threshold is honored).
  const minScoreForEmail = Number(settings.min_lead_score) <= 55 ? Math.min(Number(settings.min_lead_score), 35) : Number(settings.min_lead_score);
  const { rows: candidates } = await query(
    `SELECT * FROM leads
     WHERE stage IN ('discovered', 'enriched')
       AND (
             (TRIM(COALESCE(email, '')) <> '' AND score >= $2)
             OR (TRIM(COALESCE(phone, '')) <> '' AND consent_whatsapp = TRUE AND score >= $1)
           )
     ORDER BY ${MARKET_PRIORITY_SQL} DESC, score DESC, created_at ASC
     LIMIT 100`,
    [Number(settings.min_lead_score), minScoreForEmail]
  );

  let enrolled = 0;
  let linkedinTasksCreated = 0;
  for (const lead of candidates) {
    if (lead.email && !isValidEmailAddress(lead.email) && !(lead.phone && lead.consent_whatsapp)) {
      continue;
    }
    if (await isOptedOut({ email: lead.email, phone: lead.phone })) {
      await query(`UPDATE leads SET stage = 'opted_out', next_action_at = NULL, updated_at = NOW() WHERE id = $1`, [lead.id]);
      continue;
    }
    await query(
      `UPDATE leads SET stage = 'enrolled', next_action_at = NOW(), updated_at = NOW() WHERE id = $1`,
      [lead.id]
    );
    enrolled += 1;

    // Create compliant 1-click LinkedIn manual task (no LinkedIn automation bots)
    const { rows: existingLi } = await query(
      `SELECT id FROM outreach_messages WHERE lead_id = $1 AND channel = 'linkedin_task' LIMIT 1`,
      [lead.id]
    );
    if (existingLi.length === 0) {
      const liBody = `Hi ${getFirstNameGreeting(lead)} — saw ${lead.company} in ${lead.city || lead.country}. I help brokerages reply to after-hours buyer inquiries in under a minute and book viewings automatically (flat one-time setup inside your own tools, no monthly retainer). Happy to share a quick 90-second example if useful.`;
      await query(
        `INSERT INTO outreach_messages (lead_id, sequence_id, channel, step, subject, body, status, language, variant)
         VALUES ($1, $2, 'linkedin_task', 1, 'LinkedIn Manual Outreach', $3, 'manual_task', $4, 'LI')`,
        [lead.id, sequence.id, liBody, lead.language || 'en']
      );
      linkedinTasksCreated += 1;
    }
  }

  if (maxSends <= 0) {
    return {
      summary: `Enrolled ${enrolled} leads; daily warm-up cap (${warmup.sentToday}/${warmup.capToday}) reached for today.`,
      output: { mode: settings.mode, warmup, enrolled, sent: 0, simulated: 0, blocked: 0, failed: 0, whatsappSent: 0, linkedinTasksCreated }
    };
  }

  const TRANSIENT_PROVIDER_ERR_SQL = '(timeout|ETIMEDOUT|ECONNREFUSED|Brevo HTTP 40[13]|not yet activated|Gmail Script|Resend HTTP 40[13])';
  const TRANSIENT_PROVIDER_ERR_RE = /(timeout|ETIMEDOUT|ECONNREFUSED|Brevo HTTP 40[13]|not yet activated|Gmail Script|Resend HTTP 40[13])/i;

  // Auto-heal enrolled leads that were pushed into long 2h/30d backoffs solely due to earlier
  // SMTP port-block timeouts, Brevo activation, or Gmail Script setup errors (never touches opted-out or CASL-blocked leads).
  if (!dryRun) {
    await query(
      `UPDATE leads l
       SET next_action_at = NOW(), updated_at = NOW()
       WHERE l.stage = 'enrolled'
         AND TRIM(COALESCE(l.email, '')) <> ''
         AND l.next_action_at > NOW() + INTERVAL '15 minutes'
         AND NOT EXISTS (
           SELECT 1 FROM outreach_messages om
           WHERE om.lead_id = l.id AND om.channel = 'email' AND om.status IN ('sent', 'blocked')
         )
         AND EXISTS (
           SELECT 1 FROM outreach_messages om
           WHERE om.lead_id = l.id AND om.channel = 'email' AND om.status = 'failed'
             AND COALESCE(om.block_reason, '') ~* $1
         )`,
      [TRANSIENT_PROVIDER_ERR_SQL]
    );
  }

  // 2. Dispatch due sequence steps respecting warm-up cap, prioritizing high-ticket global markets first.
  // Fetch a generous candidate pool (at least 50) so blocked/opted-out/failed leads NEVER starve valid leads.
  // In LIVE mode, leads that ONLY have dry-run 'simulated' rows (and no real sent/failed/blocked rows)
  // are immediately eligible for their real Step 1 email even if dry-run pushed next_action_at into the future.
  const queryLimit = Math.max(50, maxSends * 3);
  const { rows: dueLeads } = await query(
    `SELECT * FROM (
       SELECT l.*,
              COALESCE((SELECT MAX(step) FROM outreach_messages om WHERE om.lead_id = l.id AND om.channel = 'email' AND om.status = ANY($3::text[])), 0)::int AS last_step,
              COALESCE((SELECT COUNT(*) FROM outreach_messages om WHERE om.lead_id = l.id AND om.channel = 'email' AND om.status = 'failed' AND om.created_at >= NOW() - INTERVAL '7 days' AND COALESCE(om.block_reason, '') !~* $5), 0)::int AS fail_count,
              COALESCE((SELECT COUNT(*) FROM outreach_messages om WHERE om.lead_id = l.id AND om.channel = 'whatsapp' AND om.status = ANY($3::text[])), 0)::int AS wa_sent_count,
              EXISTS(SELECT 1 FROM outreach_messages om WHERE om.lead_id = l.id AND om.channel = 'email' AND om.status = 'simulated') AS has_simulated,
              EXISTS(SELECT 1 FROM outreach_messages om WHERE om.lead_id = l.id AND om.channel = 'email' AND om.status IN ('sent', 'failed', 'blocked')) AS has_live_attempt
       FROM leads l
       WHERE l.stage IN ('enrolled', 'contacted')
     ) sub
     WHERE (
             sub.next_action_at IS NULL
             OR sub.next_action_at <= NOW()
             OR ($4::boolean = FALSE AND sub.has_simulated = TRUE AND sub.has_live_attempt = FALSE)
           )
       AND (
             (TRIM(COALESCE(sub.email, '')) <> '' AND sub.last_step < $2 AND sub.fail_count < 3)
             OR (TRIM(COALESCE(sub.email, '')) = '' AND TRIM(COALESCE(sub.phone, '')) <> '' AND sub.consent_whatsapp = TRUE AND sub.wa_sent_count = 0)
           )
     ORDER BY ${MARKET_PRIORITY_SQL.replace(/country/g, 'sub.country')} DESC, sub.score DESC, sub.created_at ASC
     LIMIT $1`,
    [queryLimit, maxStepNum, countedStatuses, dryRun, TRANSIENT_PROVIDER_ERR_SQL]
  );

  let sent = 0;
  let simulated = 0;
  let blocked = 0;
  let failed = 0;
  let consecutiveFailures = 0;
  let whatsappSent = 0;
  let lastError = '';

  for (const lead of dueLeads) {
    if (sent + simulated >= maxSends) break;
    if (Date.now() - runStartedAt >= maxDurationMs) break;
    if (!dryRun && consecutiveFailures >= 3) break;

    const nextStepNum = Number(lead.last_step) + 1;
    const stepDef = steps.find((s) => Number(s.step) === nextStepNum);

    if (await isOptedOut({ email: lead.email, phone: lead.phone })) {
      await query(`UPDATE leads SET stage = 'opted_out', next_action_at = NULL, updated_at = NOW() WHERE id = $1`, [lead.id]);
      blocked += 1;
      continue;
    }

    // Channel 1: Email
    if (lead.email && stepDef) {
      const gate = canOutreachLead(lead, settings, 'email');
      const quote = await calculateQuote(lead.country || 'IN', 0);
      const humanObservation = buildHumanObservation({
        company: lead.company,
        city: lead.city || lead.country,
        techGaps: lead.tech_gaps || [],
        techStack: lead.tech_stack || []
      });

      const picked = await pickSubjectVariant(stepDef.subjectVariants || []);
      const vars = {
        company: lead.company,
        first_name: getFirstNameGreeting(lead),
        name: lead.name || `${lead.company} team`,
        city: lead.city || lead.country,
        human_observation: humanObservation,
        gap_summary: humanObservation,
        local_price: `${quote.currency} ${quote.listPrice.toLocaleString('en-US')}`,
        sender_name: settings.sender_name || 'Founder',
        company_name: settings.company_name || 'Global Real Estate Automation Studio'
      };

      const subject = renderTemplate(picked.subject, vars);
      let renderedBody = renderTemplate(stepDef.body, vars);
      if (nextStepNum === 1 && (Date.now() - runStartedAt) < maxDurationMs * 0.65) {
        const polished = await maybeHumanizeStepOne({ env, lead, vars, subject, body: renderedBody });
        renderedBody = polished.body;
      }

      const unsubToken = signUnsubscribeToken(lead.email, env.UNSUBSCRIBE_SECRET);
      const unsubUrl = `${env.APP_BASE_URL}/unsubscribe?t=${encodeURIComponent(unsubToken)}`;
      const footer = formatHumanFooter({
        aiDisclosure: Boolean(settings.ai_disclosure),
        physicalAddress: settings.physical_address || '',
        unsubUrl
      });

      const fullBody = `${renderedBody}\n${footer}`;
      const spam = scoreSpam({ subject, body: fullBody });

      if (!gate.allowed || spam.verdict === 'blocked') {
        await query(
          `INSERT INTO outreach_messages (lead_id, sequence_id, channel, step, subject, body, status, spam_score, language, variant, block_reason)
           VALUES ($1, $2, 'email', $3, $4, $5, 'blocked', $6, $7, $8, $9)`,
          [lead.id, sequence.id, nextStepNum, subject, fullBody, spam.score, lead.language || 'en', picked.variant, !gate.allowed ? gate.reason : `Spam score ${spam.score}`]
        );
        // Push next_action_at forward so blocked leads do not re-select every cycle and starve valid leads
        await query(
          `UPDATE leads SET next_action_at = NOW() + INTERVAL '30 days', updated_at = NOW() WHERE id = $1`,
          [lead.id]
        );
        blocked += 1;
        continue;
      }

      // Polite spacing between consecutive LIVE SMTP sends so Zoho/Gmail/Brevo do not throttle bursts
      if (!dryRun && (sent + failed) > 0 && env.NODE_ENV !== 'test') {
        await sleep(1200);
      }

      const sendRes = await sendEmail({
        to: lead.email,
        subject,
        text: fullBody,
        fromName: settings.sender_name,
        fromEmail: settings.sender_email,
        unsubscribeUrl: unsubUrl,
        dryRun
      });

      await query(
        `INSERT INTO outreach_messages (lead_id, sequence_id, channel, step, subject, body, status, spam_score, language, variant, external_id, sent_at, block_reason)
         VALUES ($1, $2, 'email', $3, $4, $5, $6, $7, $8, $9, $10, CASE WHEN $6 IN ('sent','simulated') THEN NOW() ELSE NULL END, $11)`,
        [lead.id, sequence.id, nextStepNum, subject, fullBody, sendRes.status, spam.score, lead.language || 'en', picked.variant, sendRes.messageId || '', sendRes.error || '']
      );

      if (sendRes.status === 'sent' || sendRes.status === 'simulated') {
        consecutiveFailures = 0;
        await query(
          `INSERT INTO variant_stats (variant, sent, replies) VALUES ($1, 1, 0)
           ON CONFLICT (variant) DO UPDATE SET sent = variant_stats.sent + 1, updated_at = NOW()`,
          [picked.variant]
        );
        const upcomingStep = steps.find((s) => Number(s.step) === nextStepNum + 1);
        if (upcomingStep) {
          const delayDays = Math.max(1, Number(upcomingStep.delayDays) - Number(stepDef.delayDays));
          await query(
            `UPDATE leads SET stage = 'contacted', last_contact_at = NOW(), next_action_at = NOW() + ($2 || ' days')::interval, updated_at = NOW() WHERE id = $1`,
            [lead.id, String(delayDays)]
          );
        } else {
          // Sequence completed: clear next_action_at so this lead is never re-polled
          await query(
            `UPDATE leads SET stage = 'contacted', last_contact_at = NOW(), next_action_at = NULL, updated_at = NOW() WHERE id = $1`,
            [lead.id]
          );
        }
        if (sendRes.status === 'sent') sent += 1;
        else simulated += 1;
      } else {
        // Use short 10-minute backoff for provider/config glitches; back off dead recipient mailboxes for 2h / 30d
        lastError = sendRes.error || 'SMTP send failed';
        consecutiveFailures += 1;
        const isTransient = TRANSIENT_PROVIDER_ERR_RE.test(lastError);
        const nextBackoff = isTransient ? '10 minutes' : ((Number(lead.fail_count) + 1) >= 3 ? '30 days' : '2 hours');
        await query(
          `UPDATE leads SET next_action_at = NOW() + ($2)::interval, updated_at = NOW() WHERE id = $1`,
          [lead.id, nextBackoff]
        );
        failed += 1;
      }
    }

    // Channel 2: WhatsApp ONLY if explicit opt-in consent_whatsapp === true and not yet sent
    if (lead.phone && lead.consent_whatsapp && Number(lead.wa_sent_count) === 0 && nextStepNum === 1) {
      const waGate = canOutreachLead(lead, settings, 'whatsapp');
      if (waGate.allowed) {
        const waBody = `Hi ${getFirstNameGreeting(lead)}, thanks for opting in! Here's a quick note on how we help brokerages in ${lead.city || lead.country} reply to after-hours buyer inquiries in under a minute. Happy to chat in whichever language works best for you.`;
        const waRes = await sendWhatsAppMessage({
          toPhone: lead.phone,
          body: waBody,
          templateName: env.WHATSAPP_TEMPLATE_NAME || '',
          templateLang: env.WHATSAPP_TEMPLATE_LANG || 'en_US',
          templateParams: env.WHATSAPP_TEMPLATE_NAME ? [lead.name || lead.company, lead.company] : [],
          dryRun
        });
        await query(
          `INSERT INTO outreach_messages (lead_id, sequence_id, channel, step, subject, body, status, language, variant, external_id, sent_at, block_reason)
           VALUES ($1, $2, 'whatsapp', 1, 'Opt-in WhatsApp', $3, $4, $5, 'WA', $6, CASE WHEN $4 IN ('sent','simulated') THEN NOW() ELSE NULL END, $7)`,
          [lead.id, sequence.id, waBody, waRes.status, lead.language || 'en', waRes.externalId || '', waRes.error || '']
        );
        if (waRes.status === 'sent' || waRes.status === 'simulated') {
          whatsappSent += 1;
          if (!lead.email) {
            await query(
              `UPDATE leads SET stage = 'contacted', last_contact_at = NOW(), next_action_at = NULL, updated_at = NOW() WHERE id = $1`,
              [lead.id]
            );
          }
        } else {
          lastError = waRes.error || lastError;
          failed += 1;
        }
      }
    }
  }

  // Diagnostic snapshot so operator knows immediately how many leads are queued vs waiting follow-up
  const { rows: diagRows } = await query(`
    SELECT
      COUNT(*) FILTER (WHERE TRIM(COALESCE(email, '')) <> '' AND stage NOT IN ('opted_out', 'disqualified'))::int AS with_email,
      COUNT(*) FILTER (WHERE stage = 'enrolled')::int AS enrolled_queue,
      COUNT(*) FILTER (WHERE TRIM(COALESCE(email, '')) = '' AND stage IN ('discovered', 'enriched'))::int AS without_email,
      COUNT(*) FILTER (WHERE stage = 'contacted' AND next_action_at > NOW())::int AS waiting_followup
    FROM leads
  `);
  const diag = diagRows[0] || { with_email: 0, enrolled_queue: 0, without_email: 0, waiting_followup: 0 };

  const errNote = lastError ? ` [Last error: ${lastError.slice(0, 120)}]` : '';
  return {
    summary: `Newly enrolled ${enrolled} (${diag.enrolled_queue} in queue); emails ${dryRun ? `${simulated} simulated (dry-run)` : `${sent} sent`} (today ${warmup.sentToday + (dryRun ? simulated : sent)}/${warmup.capToday}), ${blocked} blocked${failed ? `, ${failed} failed` : ''}${errNote}.`,
    output: {
      mode: settings.mode,
      warmup,
      enrolled,
      enrolledQueue: diag.enrolled_queue,
      sent,
      simulated,
      blocked,
      failed,
      lastError: lastError || null,
      whatsappSent,
      linkedinTasksCreated,
      leadsWithEmail: diag.with_email,
      leadsWithoutEmail: diag.without_email,
      waitingFollowup: diag.waiting_followup
    }
  };
}
