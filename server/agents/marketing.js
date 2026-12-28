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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function renderTemplate(tpl, vars) {
  return String(tpl || '').replace(/\{\{(\w+)\}\}/g, (_, k) => (vars[k] != null ? String(vars[k]) : ''));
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
  const settings = await getSettingsRow();
  const dryRun = settings.mode !== 'live';
  const countedStatuses = buildOutreachStatusFilter(settings.mode);
  const warmup = await getWarmupStatus(settings);
  const remainingToday = Math.max(0, warmup.capToday - warmup.sentToday);
  const maxSends = Math.min(Number(params.maxSends) || remainingToday || 15, Math.max(0, remainingToday));

  const { rows: seqRows } = await query(`SELECT * FROM sequences WHERE active = TRUE AND channel = 'email' ORDER BY created_at ASC LIMIT 1`);
  const sequence = seqRows[0];
  if (!sequence) {
    return { summary: 'No active email sequence found.', output: { enrolled: 0, sent: 0 } };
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

  // 1. Auto-enroll contactable discovered/enriched leads.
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
     ORDER BY score DESC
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
      const liBody = `Hi ${lead.name || lead.company} team — saw ${lead.company} in ${lead.city || lead.country}. We deploy turnkey real estate lead-routing & CRM automation workflows (one-time setup, no monthly SaaS lock-in). Happy to send a 2-min workflow preview if useful.`;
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

  // 2. Dispatch due sequence steps respecting warm-up cap and excluding completed leads.
  // Fetch a generous candidate pool (at least 50) so blocked/opted-out/failed leads NEVER starve valid leads.
  // In LIVE mode, leads that ONLY have dry-run 'simulated' rows (and no real sent/failed/blocked rows)
  // are immediately eligible for their real Step 1 email even if dry-run pushed next_action_at into the future.
  const queryLimit = Math.max(50, maxSends * 3);
  const { rows: dueLeads } = await query(
    `SELECT * FROM (
       SELECT l.*,
              COALESCE((SELECT MAX(step) FROM outreach_messages om WHERE om.lead_id = l.id AND om.channel = 'email' AND om.status = ANY($3::text[])), 0)::int AS last_step,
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
             (TRIM(COALESCE(sub.email, '')) <> '' AND sub.last_step < $2)
             OR (TRIM(COALESCE(sub.email, '')) = '' AND TRIM(COALESCE(sub.phone, '')) <> '' AND sub.consent_whatsapp = TRUE AND sub.wa_sent_count = 0)
           )
     ORDER BY sub.score DESC, sub.created_at ASC
     LIMIT $1`,
    [queryLimit, maxStepNum, countedStatuses, dryRun]
  );

  let sent = 0;
  let simulated = 0;
  let blocked = 0;
  let failed = 0;
  let whatsappSent = 0;
  let lastError = '';

  for (const lead of dueLeads) {
    if (sent + simulated >= remainingToday) break;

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
      const gapSummary = (lead.tech_gaps && lead.tech_gaps.length > 0)
        ? `a few automation opportunities (${lead.tech_gaps.join(', ').replace(/_/g, ' ')})`
        : 'room to speed up buyer & seller inquiry response times';

      const picked = await pickSubjectVariant(stepDef.subjectVariants || []);
      const vars = {
        company: lead.company,
        name: lead.name || `${lead.company} team`,
        city: lead.city || lead.country,
        gap_summary: gapSummary,
        local_price: `${quote.currency} ${quote.listPrice.toLocaleString('en-US')}`,
        sender_name: settings.sender_name || 'Founder',
        company_name: settings.company_name || 'Global Real Estate Automation Studio'
      };

      const subject = renderTemplate(picked.subject, vars);
      const unsubToken = signUnsubscribeToken(lead.email, env.UNSUBSCRIBE_SECRET);
      const unsubUrl = `${env.APP_BASE_URL}/unsubscribe?t=${encodeURIComponent(unsubToken)}`;

      const footerLines = [
        '',
        '---',
        settings.ai_disclosure ? 'Disclosure: Sent via our AI-assisted client acquisition studio.' : null,
        settings.physical_address ? settings.physical_address : 'Physical business address configured in Settings',
        `To opt out immediately: ${unsubUrl}`
      ].filter((x) => x !== null);

      const fullBody = `${renderTemplate(stepDef.body, vars)}\n${footerLines.join('\n')}`;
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
        // Back off failed sends for 2 hours and record exact SMTP error for operator diagnostics
        lastError = sendRes.error || 'SMTP send failed';
        await query(
          `UPDATE leads SET next_action_at = NOW() + INTERVAL '2 hours', updated_at = NOW() WHERE id = $1`,
          [lead.id]
        );
        failed += 1;
      }
    }

    // Channel 2: WhatsApp ONLY if explicit opt-in consent_whatsapp === true and not yet sent
    if (lead.phone && lead.consent_whatsapp && Number(lead.wa_sent_count) === 0 && nextStepNum === 1) {
      const waGate = canOutreachLead(lead, settings, 'whatsapp');
      if (waGate.allowed) {
        const waBody = `Hello ${lead.name || lead.company}, thank you for opting in! Here is your real estate automation audit summary for ${lead.company}. Reply anytime in your preferred language.`;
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

  // Diagnostic snapshot so operator knows immediately why any leads were not emailed
  const { rows: diagRows } = await query(`
    SELECT
      COUNT(*) FILTER (WHERE TRIM(COALESCE(email, '')) <> '' AND stage NOT IN ('opted_out', 'disqualified'))::int AS with_email,
      COUNT(*) FILTER (WHERE TRIM(COALESCE(email, '')) = '' AND stage IN ('discovered', 'enriched'))::int AS without_email,
      COUNT(*) FILTER (WHERE stage = 'contacted' AND next_action_at > NOW())::int AS waiting_followup
    FROM leads
  `);
  const diag = diagRows[0] || { with_email: 0, without_email: 0, waiting_followup: 0 };

  const errNote = lastError ? ` [Last error: ${lastError.slice(0, 120)}]` : '';
  return {
    summary: `Enrolled ${enrolled} leads; emails ${dryRun ? `${simulated} simulated (dry-run)` : `${sent} sent`} (today ${warmup.sentToday + (dryRun ? simulated : sent)}/${warmup.capToday}), ${blocked} blocked${failed ? `, ${failed} failed` : ''}${errNote}.`,
    output: {
      mode: settings.mode,
      warmup,
      enrolled,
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
