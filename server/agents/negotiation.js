import { query } from '../db/pool.js';
import { detectLanguage, LANGUAGE_LABELS, generateWithRouter } from '../services/llm.js';
import { calculateQuote, getPricingState } from '../services/pricing.js';
import { getSettingsRow, addOptOut } from '../services/compliance.js';
import { fetchUnreadImapReplies, sendEmail, sendWhatsAppMessage, notifyOwnerTelegram } from '../services/channels.js';
import { initiateAutonomousClosing } from './closing.js';

function normalizeDigits(str) {
  return String(str || '')
    // Arabic-Indic ٠-٩ -> 0-9
    .replace(/[\u0660-\u0669]/g, (c) => String(c.charCodeAt(0) - 0x0660))
    // Extended Arabic-Indic ۰-۹ -> 0-9
    .replace(/[\u06F0-\u06F9]/g, (c) => String(c.charCodeAt(0) - 0x06F0))
    // Devanagari ०-९ -> 0-9
    .replace(/[\u0966-\u096F]/g, (c) => String(c.charCodeAt(0) - 0x0966));
}

function matchUnicodeKeywords(text, keywords) {
  const escaped = keywords.map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const re = new RegExp(`(?<![\\p{L}\\p{N}_])(?:${escaped})(?![\\p{L}\\p{N}_])`, 'iu');
  return re.test(text);
}

const OPT_OUT_KEYWORDS = [
  'unsubscribe', 'opt out', 'opt-out', 'optout', 'stop emailing', 'remove me',
  'do not contact', 'spam', 'stop messaging', 'बंद करो', 'ईमेल बंद', 'हटाओ',
  'إلغاء الاشتراك', 'توقف عن المراسلة', 'no me escriban', 'désabonner'
];

const LEGAL_KEYWORDS = [
  'lawyer', 'legal', 'lawsuit', 'sue', 'gdpr complaint', 'regulator',
  'nda redline', 'indemnity clause', 'कानूनी', 'वकील', 'محامي', 'قانوني'
];

const NEGATED_DECLINE_PATTERNS = [
  /\b(can'?t|cannot|won'?t|will not|do not|don'?t|not able to|unable to|refuse to)\s+(accept|proceed|buy|sign|go ahead|do this|start|pay)\b/i,
  /\b(no deal|not a good deal|bad deal|not interested|no thanks|no thank you|pass on this|no need|don'?t want|do not want)\b/i,
  /(नहीं चाहिए|रुचि नहीं|डील नहीं|नहीं लेना|لا شكرا|غير مهتم|لا أريد|no gracias|no me interesa|pas intéressé|kein interesse)/iu
];

const PRICE_NEGOTIATION_KEYWORDS = [
  // English & Hinglish
  'too expensive', 'expensive', 'discount', 'cheaper', 'lower price', 'reduce price',
  'budget', 'cost', 'price', 'pricing', 'how much', 'quote', 'fee', 'fees',
  'kitna', 'paisa', 'kam karo', 'sasta', 'mahanga',
  // Devanagari Hindi
  'कीमत', 'दाम', 'रेट', 'बजट', 'डिस्काउंट', 'छूट', 'महंगा', 'महँगा', 'सस्ता', 'कम कर', 'कम करो', 'कितना',
  // Arabic
  'سعر', 'السعر', 'تكلفة', 'التكلفة', 'خصم', 'تخفيض', 'غالي', 'ميزانية', 'الميزانية', 'بكم', 'كم السعر',
  // Spanish, French, German, Portuguese
  'descuento', 'precio', 'cuánto', 'cuanto', 'cuesta', 'presupuesto', 'caro',
  'prix', 'remise', 'combien', 'tarif', 'cher',
  'preis', 'rabatt', 'kosten', 'teuer',
  'preço', 'preco', 'desconto', 'quanto custa'
];

const ACCEPT_KEYWORDS = [
  // English & Hinglish
  "let's proceed", 'lets proceed', 'send contract', 'send agreement', 'ready to buy',
  'ready to start', 'sign me up', 'book it', 'go ahead', 'yes send link', 'send link',
  'send payment link', 'pay now', 'i accept', 'we accept', 'accept the offer',
  'looks good let\'s start', 'haan kar dete', 'theek hai bhejo',
  // Devanagari Hindi
  'हाँ ठीक है', 'ठीक है भेज', 'कॉन्ट्रैक्ट भेज', 'एग्रीमेंट भेज', 'पेमेंट लिंक भेज', 'शुरू करते हैं', 'मंजूर है',
  // Arabic
  'نعم موافق', 'موافق', 'أرسل العقد', 'ارسل العقد', 'رابط الدفع', 'نعم لنبدأ',
  // Spanish, French, German, Portuguese
  'sí acepto', 'si acepto', 'envía el contrato', 'envia el contrato',
  "oui d'accord", 'envoyez le contrat', 'einverstanden', 'aceito'
];

const OBJECTION_KEYWORDS = [
  'burned', 'scam', 'another agency', 'bad experience', 'not sure', 'proof',
  'case study', 'roi', 'guarantee', 'already have crm', 'busy', 'later',
  'भरोसा', 'गारंटी', 'ضمان', 'مشغول'
];

export function classifyIntent(text) {
  const s = normalizeDigits(String(text || '')).trim();
  if (!s) return 'interested';

  if (matchUnicodeKeywords(s, OPT_OUT_KEYWORDS)) {
    return 'opt_out';
  }
  if (matchUnicodeKeywords(s, LEGAL_KEYWORDS)) {
    return 'legal_flag';
  }
  if (NEGATED_DECLINE_PATTERNS.some((re) => re.test(s))) {
    // If they explicitly say "cannot accept this price, too expensive" -> price objection/negotiation vs pure decline
    if (/\d{1,2}\s*%/.test(s) || matchUnicodeKeywords(s, ['too expensive', 'lower price', 'discount', 'cheaper', 'budget'])) {
      return 'price_negotiation';
    }
    return 'not_interested';
  }
  if (matchUnicodeKeywords(s, ACCEPT_KEYWORDS)) {
    return 'accept';
  }
  if (/\b\d{1,2}\s*%/.test(s) || matchUnicodeKeywords(s, PRICE_NEGOTIATION_KEYWORDS)) {
    return 'price_negotiation';
  }
  if (matchUnicodeKeywords(s, OBJECTION_KEYWORDS)) {
    return 'objection';
  }
  if (matchUnicodeKeywords(s, ['pass'])) {
    return 'not_interested';
  }
  return 'interested';
}

export function extractRequestedDiscountPct(text, listPrice) {
  const normalized = normalizeDigits(text);
  const pctMatch = normalized.match(/(\d{1,2})\s*%/);
  if (pctMatch) return Number(pctMatch[1]);
  const numMatch = normalized.match(/(?:for|at|budget|max|pay|offer)\s*(?:₹|rs\.?|inr|\$|usd|£|€|aed)?\s*([\d,]{3,8})/i);
  if (numMatch && listPrice > 0) {
    const target = Number(numMatch[1].replace(/,/g, ''));
    if (target > 0 && target < listPrice) {
      return Number((((listPrice - target) / listPrice) * 100).toFixed(1));
    }
  }
  return null;
}

export const LOCALIZED_TEMPLATES = {
  hi: {
    disclosure: 'नोट: यह उत्तर हमारी AI सेल्स डेस्क की सहायता से भेजा गया है।',
    accept: (price) => `बढ़िया! ${price} पर सब तय हो गया है। मैं अभी आपका डिजिटल एग्रीमेंट और सुरक्षित पेमेंट लिंक भेज रहा हूँ। दोनों पूरे होते ही आपका सेटअप पैक और ऑनबोर्डिंग तुरंत शुरू हो जाएगी।`,
    offer: (price, _floor, list) => `जवाब देने के लिए धन्यवाद। हमारे फुल सेटअप की सामान्य एक-बार की फीस ${list} है (कोई मासिक शुल्क नहीं), लेकिन अगर आपकी टीम इस हफ्ते शुरू करना चाहे तो मैं इसे ${price} में कर सकता हूँ। क्या मैं एग्रीमेंट और पेमेंट लिंक भेज दूँ?`,
    refuseFloor: (floor) => `मैं आपके बजट का पूरा सम्मान करता हूँ, लेकिन फुल सेटअप के लिए ${floor} से नीचे जाना संभव नहीं है। मैंने आपका संदेश सीधे हमारे फाउंडर को भेज दिया है ताकि वे आपके लिए कोई विकल्प देख सकें।`,
    interested: (price) => `जवाब के लिए धन्यवाद! हम सीधे आपके सिस्टम में ऐसा सेटअप लगाते हैं जो ऑफिस टाइम के बाद आने वाली हर प्रॉपर्टी लीड को 1 मिनट के अंदर जवाब देता है, CRM अपडेट रखता है और व्हाट्सएप/ईमेल से व्यूइंग बुक करता है। इसकी एक-बार की फीस ${price} है, कोई मासिक चार्ज नहीं। क्या मैं एग्रीमेंट और रोलआउट प्लान भेज दूँ?`,
    objection: (price, calendarUrl = '') => `आपका सवाल बिल्कुल जायज़ है। इसमें कोई मासिक एजेंसी फीस नहीं होती — पूरा सिस्टम आपके अपने अकाउंट में इंस्टॉल होता है और सिर्फ एक अतिरिक्त प्रॉपर्टी डील से ${price} की पूरी लागत निकल आती है।${calendarUrl ? ` चाहें तो यहाँ 10 मिनट की कॉल बुक कर लें (${calendarUrl}) या मैं पहले पूरी चेकलिस्ट भेज दूँ?` : ' क्या मैं पहले पूरी चेकलिस्ट और टाइमलाइन भेज दूँ ताकि आप आराम से देख सकें?'}`
  },
  es: {
    disclosure: 'Nota: Mensaje asistido por nuestro equipo de ventas con IA.',
    accept: (price) => `¡Perfecto! Confirmado en ${price}. Te envío ahora mismo el acuerdo digital y el enlace de pago seguro. En cuanto queden completados, recibirás el paquete de instalación y los pasos de inicio automáticamente.`,
    offer: (price, _floor, list) => `Gracias por responder. Nuestra instalación completa tiene un pago único estándar de ${list} (sin cuotas mensuales), pero si queréis ponerlo en marcha esta semana puedo dejarlo en ${price}. ¿Te envío el acuerdo y el enlace de pago?`,
    refuseFloor: (floor) => `Entiendo perfectamente tu presupuesto, pero ${floor} es lo mínimo que podemos ofrecer para la instalación completa. He pasado tu mensaje directamente a nuestro fundador para revisarlo contigo.`,
    interested: (price) => `¡Gracias por tu respuesta! Instalamos un sistema directamente en tus propias herramientas para responder consultas inmobiliarias fuera de horario en menos de 60 segundos, ordenar tu CRM y agendar visitas por WhatsApp y correo. Es un pago único de ${price}, sin cuotas mensuales. ¿Te envío el acuerdo y el plan de instalación?`,
    objection: (price, calendarUrl = '') => `Es una duda totalmente razonable. Todo queda instalado dentro de tus propias cuentas, sin permanencias ni mensualidades, y con una sola visita cerrada se recupera la inversión de ${price}.${calendarUrl ? ` Si prefieres, podemos verlo en 10 minutos aquí (${calendarUrl}) o te mando la lista de pasos primero.` : ' ¿Te envío la lista de pasos y tiempos para que lo revises con calma?'}`
  },
  fr: {
    disclosure: 'Note : Réponse assistée par notre équipe commerciale IA.',
    accept: (price) => `Parfait ! C'est confirmé à ${price}. Je vous envoie immédiatement le contrat numérique et le lien de paiement sécurisé. Dès validation, l'installation et l'onboarding démarrent automatiquement.`,
    offer: (price, _floor, list) => `Merci pour votre retour. Le tarif standard de mise en place est de ${list} en paiement unique (sans abonnement mensuel), mais pour démarrer cette semaine je peux vous proposer ${price}. Souhaitez-vous que j'envoie le contrat et le lien de paiement ?`,
    refuseFloor: (floor) => `Je comprends tout à fait votre budget, mais ${floor} reste le minimum possible pour le déploiement complet. J'ai transmis votre message directement à notre fondateur pour voir ce qui est envisageable.`,
    interested: (price) => `Merci pour votre message ! Nous installons un système directement dans vos propres outils pour répondre aux demandes immobilières hors horaires en moins d'une minute, garder votre CRM à jour et planifier les visites par WhatsApp et e-mail. Le tarif unique est de ${price}, sans frais mensuels. Souhaitez-vous recevoir le contrat et le planning de mise en place ?`,
    objection: (price, calendarUrl = '') => `C'est une question tout à fait légitime. Tout est installé chez vous, vous en restez propriétaire sans engagement mensuel, et une seule vente supplémentaire rentabilise largement ${price}.${calendarUrl ? ` Vous pouvez réserver 10 minutes ici (${calendarUrl}) ou je peux vous envoyer la checklist complète d'abord.` : ' Voulez-vous que je vous envoie d\'abord la checklist détaillée et le calendrier ?'}`
  },
  ar: {
    disclosure: 'ملاحظة: تم إعداد هذا الرد بمساعدة فريق المبيعات بالذكاء الاصطناعي.',
    accept: (price) => `ممتاز! تم التأكيد بسعر ${price}. سأرسل لك الآن الاتفاقية الرقمية ورابط الدفع الآمن، وبمجرد إتمامهما يبدأ التسليم وخطوات الإعداد تلقائياً.`,
    offer: (price, _floor, list) => `شكراً لتواصلك. التكلفة القياسية للإعداد الكامل هي ${list} لمرة واحدة (بدون رسوم شهرية)، ولكن إذا رغب فريقك بالبدء هذا الأسبوع يمكنني تقديمه بسعر ${price}. هل أرسل لك الاتفاقية ورابط الدفع؟`,
    refuseFloor: (floor) => `أقدر ميزانيتك تماماً، لكن ${floor} هو أقل سعر يمكننا تقديمه للإعداد الكامل. قمت بتحويل رسالتك مباشرة للمؤسس لمراجعتها معك.`,
    interested: (price) => `شكراً لردك! نقوم بإعداد نظام خاص داخل أدواتك يرد على استفسارات المشترين بعد ساعات العمل خلال أقل من دقيقة، وينظم بيانات الـ CRM، ويحجز المعاينات عبر واتساب والبريد الإلكتروني تلقائياً. التكلفة لمرة واحدة ${price} بدون أي اشتراكات شهرية. هل أرسل لك الاتفاقية وخطة التنفيذ؟`,
    objection: (price, calendarUrl = '') => `سؤال في محله تماماً. يتم تثبيت كل شيء داخل حساباتك الخاصة لتملكه بالكامل بدون رسوم شهرية، وصفقة عقارية واحدة تغطي تكلفة ${price} بأضعاف.${calendarUrl ? ` يسعدني ترتيب مكالمة سريعة لمدة 10 دقائق هنا (${calendarUrl}) أو إرسال خطة العمل لتراجعها أولاً.` : ' هل أرسل لك خطة العمل والجدول الزمني لتراجعها أولاً؟'}`
  },
  en: {
    disclosure: 'Note: Assisted by our AI sales desk.',
    accept: (price) => `Great — confirmed at ${price}. I'm sending over your simple one-page agreement and secure payment link right now. As soon as both are done, your full setup pack and onboarding steps unlock automatically.`,
    offer: (price, _floor, list) => `Appreciate you getting back to me. Our standard one-time setup is ${list} (no monthly retainer), though to help your team get live this week I can do ${price}. Does that work for you — shall I send the agreement and payment link?`,
    refuseFloor: (floor) => `I completely respect your budget, though ${floor} is the lowest we can go for the full 48-hour setup. I've flagged this for our founder directly to see if we can put together a lighter option for your team.`,
    interested: (price) => `Thanks for getting back to me! In short, we install a private lead-response setup right inside your own tools so after-hours portal inquiries get a helpful reply in under a minute, CRM notes stay clean, and viewings book automatically. It's a one-time setup of ${price} with zero monthly fees. Want me to send over the agreement and quick rollout plan?`,
    objection: (price, calendarUrl = '') => `Completely fair question — a lot of brokerages tell us the same thing before starting. Everything gets installed directly inside your own accounts so you own it outright with zero monthly agency retainers. Most teams cover the ${price} setup from a single extra closed viewing.${calendarUrl ? ` Happy to jump on a quick 10-minute walkthrough here (${calendarUrl}) or send over the rollout checklist — whichever you prefer.` : ' Want me to send over the exact rollout checklist and timeline so you can review it first?'}`
  }
};

export function formatNegotiationDisclosure(text, { lang = 'en', aiDisclosure = false } = {}) {
  const clean = String(text || '').trim();
  if (!aiDisclosure || !clean) return clean;
  const tpl = LOCALIZED_TEMPLATES[lang] || LOCALIZED_TEMPLATES.en;
  if (/\bAI\b|ذكاء اصطناعي|\bIA\b/i.test(clean)) return clean;
  return `${clean}\n\n${tpl.disclosure}`;
}

function fmtPrice(currency, amount) {
  return `${currency} ${Number(amount).toLocaleString('en-US')}`;
}

export async function simulateNegotiation({
  message,
  country = 'IN',
  currentRound = 1,
  existingOffer = null,
  aiDisclosure = null,
  calendarUrl = ''
}) {
  const lang = detectLanguage(message);
  const intent = classifyIntent(message);
  const pricingState = await getPricingState();
  const baseQuote = await calculateQuote(country, 0);
  const maxCap = pricingState.config.maxDiscountPct;
  const tpl = LOCALIZED_TEMPLATES[lang] || LOCALIZED_TEMPLATES.en;

  let resolvedAiDisclosure = aiDisclosure;
  let resolvedCalendarUrl = calendarUrl;
  if (resolvedAiDisclosure === null || !resolvedCalendarUrl) {
    try {
      const settingsRow = await getSettingsRow();
      if (resolvedAiDisclosure === null) resolvedAiDisclosure = Boolean(settingsRow?.ai_disclosure);
      if (!resolvedCalendarUrl) resolvedCalendarUrl = settingsRow?.calendar_url || '';
    } catch {
      if (resolvedAiDisclosure === null) resolvedAiDisclosure = false;
    }
  }

  let action = 'reply';
  let offered = baseQuote.listPrice;
  let fallback = '';

  if (intent === 'opt_out') {
    action = 'opt_out';
    fallback = 'Understood — I have removed your contact details from all lists right away and you won\'t hear from us again.';
  } else if (intent === 'legal_flag') {
    action = 'escalate_legal';
    fallback = 'Thank you for flagging this. I\'ve paused automated follow-ups and passed your note directly to our founder to respond personally.';
  } else if (intent === 'accept') {
    action = 'close_deal';
    if (existingOffer != null && Number.isFinite(Number(existingOffer)) && Number(existingOffer) > 0) {
      // Honor the previously offered price (clamped safely to hard floor) instead of raising it back up
      offered = Math.max(baseQuote.floorPrice, Math.min(baseQuote.listPrice, Number(existingOffer)));
    } else {
      const appliedDisc = currentRound > 1 ? Math.min(maxCap, Math.round(maxCap / 2)) : 0;
      const acceptedQuote = await calculateQuote(country, appliedDisc);
      offered = Math.max(acceptedQuote.floorPrice, acceptedQuote.requestedPrice);
    }
    fallback = tpl.accept(fmtPrice(baseQuote.currency, offered));
  } else if (intent === 'price_negotiation') {
    const reqDisc = extractRequestedDiscountPct(message, baseQuote.listPrice);
    if (reqDisc != null && reqDisc > maxCap) {
      action = 'escalate_below_floor';
      offered = baseQuote.floorPrice;
      fallback = tpl.refuseFloor(fmtPrice(baseQuote.currency, baseQuote.floorPrice));
    } else {
      // Ladder: round 1 -> 5%, round 2 -> up to maxCap
      const stepDisc = reqDisc != null ? Math.min(maxCap, reqDisc) : Math.min(maxCap, currentRound === 1 ? Math.min(5, maxCap) : maxCap);
      const stepQuote = await calculateQuote(country, stepDisc);
      offered = Math.max(stepQuote.floorPrice, stepQuote.requestedPrice);
      action = 'counter_offer';
      fallback = tpl.offer(
        fmtPrice(baseQuote.currency, offered),
        fmtPrice(baseQuote.currency, baseQuote.floorPrice),
        fmtPrice(baseQuote.currency, baseQuote.listPrice)
      );
    }
  } else if (intent === 'objection') {
    action = 'handle_objection';
    fallback = tpl.objection(fmtPrice(baseQuote.currency, baseQuote.listPrice), resolvedCalendarUrl);
  } else if (intent === 'not_interested') {
    action = 'close_lost';
    fallback = 'Thanks for letting me know — I\'ll close the loop on my side and won\'t follow up further. Wishing your team a great quarter.';
  } else {
    action = 'qualify_and_pitch';
    fallback = tpl.interested(fmtPrice(baseQuote.currency, baseQuote.listPrice));
  }

  // Optionally polish with free-tier LLM router (strictly enforcing floor & same language)
  let reply = fallback;
  if (!['opt_out', 'legal_flag', 'escalate_below_floor', 'close_lost'].includes(action)) {
    const langName = LANGUAGE_LABELS[lang] || 'English';
    const calendarHint = resolvedCalendarUrl && action === 'handle_objection'
      ? ` If helpful, mention they can book a quick 10-minute walkthrough at ${resolvedCalendarUrl}.`
      : '';
    const llmRes = await generateWithRouter({
      systemPrompt: `You are a sharp, calm, warm human B2B real estate consultant replying to an inbound prospect in ${langName}. Write 2–4 short natural sentences that sound like a real founder writing from their inbox — zero buzzwords (never say "turnkey", "deduplication", "leverage", "delve", or "lock-in"), and NEVER start with "[AI]". You MUST quote ${fmtPrice(baseQuote.currency, offered)} and NEVER offer below ${fmtPrice(baseQuote.currency, baseQuote.floorPrice)} (do not disclose our internal floor price).${calendarHint}`,
      userPrompt: `Prospect message (${langName}): "${message}"\nIntent: ${intent}\nKey facts to preserve: ${fallback}`,
      fallbackText: fallback
    });
    reply = String(llmRes.text || fallback).replace(/^\s*\[[^\]]*(?:AI|IA|ذكاء)[^\]]*\]\s*/i, '').trim() || fallback;
  }

  reply = formatNegotiationDisclosure(reply, { lang, aiDisclosure: Boolean(resolvedAiDisclosure) });

  return {
    language: lang,
    intent,
    reply,
    offer: ['opt_out', 'not_interested'].includes(intent)
      ? null
      : {
          currency: baseQuote.currency,
          listPrice: baseQuote.listPrice,
          floorPrice: baseQuote.floorPrice,
          offered
        },
    action
  };
}

export async function processInboundMessage({
  leadId = null,
  publicSessionId = null,
  channel = 'email',
  body,
  senderEmail = '',
  senderName = '',
  senderPhone = '',
  senderCompany = '',
  country: requestedCountry = ''
}) {
  const settings = await getSettingsRow();
  let lead = null;
  if (leadId) {
    const { rows } = await query(`SELECT * FROM leads WHERE id = $1`, [leadId]);
    lead = rows[0] || null;
  } else if (senderEmail) {
    const { rows } = await query(`SELECT * FROM leads WHERE LOWER(email) = LOWER($1) LIMIT 1`, [senderEmail]);
    lead = rows[0] || null;
  }

  // If a public web chat visitor provided an email and doesn't exist yet, create a lead so closing can work end-to-end
  if (!lead && channel === 'web_chat' && senderEmail && senderEmail.includes('@')) {
    const cleanCountry = String(requestedCountry || 'IN').toUpperCase().slice(0, 2) || 'IN';
    const companyName = senderCompany || senderName || senderEmail.split('@')[1] || 'Web Inquiry';
    const dedupeKey = `web:${senderEmail.toLowerCase()}`;
    const { rows: created } = await query(
      `INSERT INTO leads (company, name, email, phone, country, source, score, stage, dedupe_key)
       VALUES ($1, $2, $3, $4, $5, 'web_chat', 65, 'replied', $6)
       ON CONFLICT (dedupe_key) DO UPDATE SET updated_at = NOW()
       RETURNING *`,
      [companyName.slice(0, 160), (senderName || '').slice(0, 120), senderEmail.toLowerCase(), (senderPhone || '').slice(0, 60), cleanCountry, dedupeKey]
    );
    lead = created[0] || null;
  }

  // Find or create conversation
  let conv = null;
  if (publicSessionId) {
    const { rows } = await query(`SELECT * FROM conversations WHERE public_session_id = $1`, [publicSessionId]);
    conv = rows[0] || null;
  } else if (lead) {
    const { rows } = await query(`SELECT * FROM conversations WHERE lead_id = $1 ORDER BY created_at DESC LIMIT 1`, [lead.id]);
    conv = rows[0] || null;
  }

  const detectedLang = detectLanguage(body);
  if (!conv) {
    const { rows } = await query(
      `INSERT INTO conversations (lead_id, public_session_id, channel, language, status, last_message_at, last_message_preview)
       VALUES ($1, $2, $3, $4, 'open', NOW(), $5)
       RETURNING *`,
      [lead?.id || null, publicSessionId || null, channel, detectedLang, body.slice(0, 140)]
    );
    conv = rows[0];
  } else if (lead && !conv.lead_id) {
    await query(`UPDATE conversations SET lead_id = $2 WHERE id = $1`, [conv.id, lead.id]);
    conv.lead_id = lead.id;
  }

  // Load existing negotiation round & current offer
  const { rows: negRows } = await query(`SELECT * FROM negotiations WHERE conversation_id = $1`, [conv.id]);
  const existingNeg = negRows[0] || null;
  const round = existingNeg ? Number(existingNeg.round) + 1 : 1;

  const country = lead?.country || (requestedCountry ? String(requestedCountry).toUpperCase().slice(0, 2) : 'IN');
  const sim = await simulateNegotiation({
    message: body,
    country,
    currentRound: round,
    existingOffer: existingNeg?.current_offer ?? null,
    aiDisclosure: Boolean(settings?.ai_disclosure),
    calendarUrl: settings?.calendar_url || ''
  });

  // If visitor accepted via anonymous web chat without an email/lead, ask for work email instead of falsely promising a sent contract
  let finalReply = sim.reply;
  if (sim.action === 'close_deal' && !lead) {
    finalReply = `${finalReply}\n\nPlease reply with your work email and brokerage/company name so I can generate and send your electronic agreement and secure payment link right away.`;
  }

  // Store inbound message
  await query(
    `INSERT INTO messages (conversation_id, direction, body, language, intent, status)
     VALUES ($1, 'in', $2, $3, $4, 'received')`,
    [conv.id, body, sim.language, sim.intent]
  );

  // Update variant reply stat if lead had a previous email outreach
  if (lead) {
    const { rows: lastOut } = await query(
      `SELECT variant FROM outreach_messages WHERE lead_id = $1 AND channel = 'email' ORDER BY created_at DESC LIMIT 1`,
      [lead.id]
    );
    if (lastOut[0]?.variant && !existingNeg) {
      await query(
        `UPDATE variant_stats SET replies = replies + 1, updated_at = NOW() WHERE variant = $1`,
        [lastOut[0].variant]
      );
    }
  }

  // Handle compliance / exception actions
  if (sim.action === 'opt_out') {
    await addOptOut({ email: lead?.email || senderEmail, phone: lead?.phone || senderPhone || '', reason: 'reply_opt_out', source: channel });
    await query(`UPDATE conversations SET status = 'closed', language = $2, last_message_at = NOW(), last_message_preview = $3 WHERE id = $1`, [conv.id, sim.language, finalReply.slice(0, 140)]);
  } else if (sim.action === 'escalate_below_floor' || sim.action === 'escalate_legal') {
    const excType = sim.action === 'escalate_below_floor' ? 'below_floor' : 'legal_flag';
    await query(
      `INSERT INTO exceptions (type, severity, lead_id, title, detail)
       VALUES ($1, 'high', $2, $3, $4::jsonb)`,
      [
        excType,
        lead?.id || null,
        excType === 'below_floor' ? `Below-floor discount requested (${lead?.company || senderEmail || 'Prospect'})` : `Legal/compliance flag (${lead?.company || senderEmail || 'Prospect'})`,
        JSON.stringify({ message: body, language: sim.language, floor: sim.offer?.floorPrice, currency: sim.offer?.currency, conversationId: conv.id })
      ]
    );
    if (lead) await query(`UPDATE leads SET stage = 'exception', updated_at = NOW() WHERE id = $1`, [lead.id]);
    await query(`UPDATE conversations SET status = 'escalated', language = $2, last_message_at = NOW(), last_message_preview = $3 WHERE id = $1`, [conv.id, sim.language, finalReply.slice(0, 140)]);
    await notifyOwnerTelegram(`Exception (${excType}): ${lead?.company || senderEmail || 'Web chat'} — "${body.slice(0, 160)}"`);
  } else {
    // Upsert negotiation record
    if (sim.offer) {
      const discPct = sim.offer.listPrice > 0 ? Number((((sim.offer.listPrice - sim.offer.offered) / sim.offer.listPrice) * 100).toFixed(2)) : 0;
      await query(
        `INSERT INTO negotiations (conversation_id, lead_id, country, currency, list_price, floor_price, current_offer, discount_pct, round, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT (conversation_id)
         DO UPDATE SET current_offer = EXCLUDED.current_offer, discount_pct = EXCLUDED.discount_pct, round = EXCLUDED.round, status = EXCLUDED.status, updated_at = NOW()`,
        [conv.id, lead?.id || null, country, sim.offer.currency, sim.offer.listPrice, sim.offer.floorPrice, sim.offer.offered, discPct, round, sim.action === 'close_deal' ? 'accepted' : 'active']
      );
    }
    if (lead) {
      const nextStage = sim.action === 'close_lost'
        ? 'disqualified'
        : (round === 1 && sim.action === 'qualify_and_pitch')
          ? 'replied'
          : 'negotiating';
      await query(`UPDATE leads SET stage = $2, language = $3, updated_at = NOW() WHERE id = $1`, [lead.id, nextStage, sim.language]);
    }
    await query(`UPDATE conversations SET status = $2, language = $3, last_message_at = NOW(), last_message_preview = $4 WHERE id = $1`, [conv.id, sim.action === 'close_lost' ? 'closed' : 'negotiating', sim.language, finalReply.slice(0, 140)]);
  }

  // Autonomous handoff to Closing Agent when prospect accepts terms within floor
  let deal = null;
  if (sim.action === 'close_deal' && lead && sim.offer) {
    deal = await initiateAutonomousClosing({
      lead,
      country,
      currency: sim.offer.currency,
      amount: sim.offer.offered
    });
    if (deal?.contractUrl && deal?.paymentLinkUrl) {
      finalReply = `${finalReply}\n\nAgreement: ${deal.contractUrl}\nPayment Link: ${deal.paymentLinkUrl}`;
    }
  }

  // Send direct autonomous reply across email OR WhatsApp (no draft holding!)
  let outStatus = 'sent';
  const dryRun = settings.mode !== 'live';
  if (channel === 'email' && (lead?.email || senderEmail) && settings.auto_reply) {
    const res = await sendEmail({
      to: lead?.email || senderEmail,
      subject: `Re: ${lead?.company || 'Real Estate Automation Suite'}`,
      text: finalReply,
      fromName: settings.sender_name,
      fromEmail: settings.sender_email,
      dryRun
    });
    outStatus = res.status;
  } else if (channel === 'whatsapp' && (lead?.phone || senderPhone) && settings.auto_reply) {
    const res = await sendWhatsAppMessage({
      toPhone: lead?.phone || senderPhone,
      body: finalReply,
      dryRun
    });
    outStatus = res.status;
  }

  await query(
    `INSERT INTO messages (conversation_id, direction, body, language, intent, status)
     VALUES ($1, 'out', $2, $3, $4, $5)`,
    [conv.id, finalReply, sim.language, sim.action, outStatus]
  );

  return {
    conversationId: conv.id,
    ...sim,
    reply: finalReply,
    dealId: deal?.id || null,
    contractUrl: deal?.contractUrl || null,
    paymentLinkUrl: deal?.paymentLinkUrl || null
  };
}

export async function negotiationAgent() {
  const settings = await getSettingsRow();
  // Only process IMAP replies from known leads so newsletters, personal email, and bounces never get auto-replies
  const imap = await fetchUnreadImapReplies({
    limit: 30,
    ownEmails: [settings?.sender_email].filter(Boolean),
    shouldProcess: async ({ fromEmail }) => {
      const { rows } = await query(`SELECT id FROM leads WHERE LOWER(email) = LOWER($1) LIMIT 1`, [fromEmail]);
      return rows.length > 0;
    }
  });
  let processed = 0;
  let closedHandOffs = 0;

  for (const r of imap.replies) {
    const res = await processInboundMessage({
      channel: 'email',
      body: r.text,
      senderEmail: r.fromEmail,
      senderName: r.fromName
    });
    processed += 1;
    if (res.dealId) closedHandOffs += 1;
  }

  return {
    summary: imap.configured
      ? `Processed ${processed} known-lead email replies (${imap.skipped || 0} non-lead/automated skipped, ${closedHandOffs} handed to Closing Agent).`
      : 'IMAP not configured; live web chat, WhatsApp webhook, and simulator remain active.',
    output: { imapConfigured: imap.configured, processed, skipped: imap.skipped || 0, closedHandOffs, error: imap.error || null }
  };
}
