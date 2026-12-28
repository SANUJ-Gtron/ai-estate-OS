import { query } from '../db/pool.js';
import { loadEnv } from '../config/env.js';
import { sha256 } from '../lib/security.js';
import { getTodayUsage, incrementUsage } from './budget.js';

function hasAnyWord(text, words) {
  const escaped = words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const re = new RegExp(`(?<![\\p{L}\\p{N}_])(?:${escaped})(?![\\p{L}\\p{N}_])`, 'iu');
  return re.test(text);
}

export function detectLanguage(text) {
  const s = String(text || '').trim();
  if (!s) return 'en';
  if (/[\u0900-\u097F]/.test(s)) return 'hi';
  if (/[\u0600-\u06FF]/.test(s)) return 'ar';
  if (/[\u4E00-\u9FFF]/.test(s)) return 'zh';
  if (/[\u3040-\u30FF]/.test(s)) return 'ja';
  if (/[\u0400-\u04FF]/.test(s)) return 'ru';

  // Hinglish & European languages (Unicode-safe boundaries for accented letters like olá, preço, cuánto)
  if (hasAnyWord(s, ['namaste', 'kya', 'kitna', 'paisa', 'baat', 'bataiye', 'rupaye', 'chahiye', 'theek', 'accha', 'bhai', 'sir ji', 'karna hai'])) return 'hi';
  if (hasAnyWord(s, ['hola', 'precio', 'gracias', 'inmobiliaria', 'propiedades', 'necesito', 'cuánto', 'cuanto', 'cuesta', 'buenos', 'días', 'dias', 'descuento'])) return 'es';
  if (hasAnyWord(s, ['bonjour', 'merci', 'prix', 'immobilier', 'besoin', 'combien', 'agence', 'remise', 'salut'])) return 'fr';
  if (hasAnyWord(s, ['hallo', 'danke', 'preis', 'immobilien', 'rabatt', 'bitte', 'guten', 'brauche', 'makler'])) return 'de';
  if (hasAnyWord(s, ['olá', 'ola', 'obrigado', 'preço', 'preco', 'imobiliária', 'imobiliaria', 'imóveis', 'imoveis', 'desconto', 'preciso'])) return 'pt';
  if (hasAnyWord(s, ['ciao', 'grazie', 'prezzo', 'immobiliare', 'sconto', 'agenzia'])) return 'it';
  return 'en';
}

export const LANGUAGE_LABELS = {
  en: 'English',
  hi: 'Hindi',
  ar: 'Arabic',
  es: 'Spanish',
  fr: 'French',
  de: 'German',
  pt: 'Portuguese',
  it: 'Italian',
  zh: 'Chinese',
  ja: 'Japanese',
  ru: 'Russian'
};

async function callGemini(env, systemPrompt, userPrompt) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(env.GEMINI_MODEL)}:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
      generationConfig: { temperature: 0.4, maxOutputTokens: 450 }
    }),
    signal: AbortSignal.timeout(15000)
  });
  if (!res.ok) throw new Error(`Gemini HTTP ${res.status}`);
  const data = await res.json();
  const text = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
  if (!text) throw new Error('Gemini returned empty text');
  return { text, provider: 'gemini', model: env.GEMINI_MODEL };
}

async function callOpenAiCompat({ baseUrl, apiKey, model, provider, systemPrompt, userPrompt, extraHeaders = {} }) {
  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
      ...extraHeaders
    },
    body: JSON.stringify({
      model,
      temperature: 0.4,
      max_tokens: 450,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt }
      ]
    }),
    signal: AbortSignal.timeout(15000)
  });
  if (!res.ok) throw new Error(`${provider} HTTP ${res.status}`);
  const data = await res.json();
  const text = data?.choices?.[0]?.message?.content?.trim();
  if (!text) throw new Error(`${provider} returned empty text`);
  return { text, provider, model };
}

export async function generateWithRouter({ systemPrompt, userPrompt, fallbackText, useCache = true }) {
  const env = loadEnv();
  const cacheKey = sha256(`${systemPrompt}\n---\n${userPrompt}`);

  if (useCache) {
    try {
      const { rows } = await query(
        `SELECT provider, model, response_text
         FROM llm_cache
         WHERE cache_key = $1 AND created_at >= NOW() - INTERVAL '7 days'`,
        [cacheKey]
      );
      if (rows[0]) {
        await query(`UPDATE llm_cache SET hits = hits + 1 WHERE cache_key = $1`, [cacheKey]);
        await incrementUsage('llm_cache_hits', 1);
        return { text: rows[0].response_text, provider: `${rows[0].provider}:cache`, model: rows[0].model, cached: true };
      }
    } catch {
      // Cache read is best-effort
    }
  }

  const usage = await getTodayUsage();
  if (usage.llmCallsToday >= env.LLM_DAILY_CALL_CAP) {
    return { text: fallbackText, provider: 'deterministic_cap_fallback', model: 'rules', cached: false };
  }

  const providers = [];
  if (env.GEMINI_API_KEY) {
    providers.push({ name: 'gemini', fn: () => callGemini(env, systemPrompt, userPrompt) });
  }
  if (env.GROQ_API_KEY) {
    providers.push({
      name: 'groq',
      fn: () => callOpenAiCompat({
        baseUrl: 'https://api.groq.com/openai/v1',
        apiKey: env.GROQ_API_KEY,
        model: env.GROQ_MODEL,
        provider: 'groq',
        systemPrompt,
        userPrompt
      })
    });
  }
  if (env.OPENROUTER_API_KEY) {
    providers.push({
      name: 'openrouter',
      fn: () => callOpenAiCompat({
        baseUrl: 'https://openrouter.ai/api/v1',
        apiKey: env.OPENROUTER_API_KEY,
        model: env.OPENROUTER_MODEL,
        provider: 'openrouter',
        systemPrompt,
        userPrompt,
        extraHeaders: { 'HTTP-Referer': env.APP_BASE_URL, 'X-Title': 'Real Estate Acquisition OS' }
      })
    });
  }

  for (const provider of providers) {
    try {
      const out = await provider.fn();
      await incrementUsage('llm_calls', 1).catch(() => {});
      if (useCache) {
        await query(
          `INSERT INTO llm_cache (cache_key, provider, model, response_text, created_at)
           VALUES ($1, $2, $3, $4, NOW())
           ON CONFLICT (cache_key)
           DO UPDATE SET provider = EXCLUDED.provider, model = EXCLUDED.model, response_text = EXCLUDED.response_text, created_at = NOW()`,
          [cacheKey, out.provider, out.model, out.text]
        ).catch(() => {});
      }
      return { ...out, cached: false };
    } catch (err) {
      console.warn(`[llm] Provider ${provider.name} failed: ${err.message}`);
    }
  }

  return { text: fallbackText, provider: 'deterministic_fallback', model: 'rules', cached: false };
}
