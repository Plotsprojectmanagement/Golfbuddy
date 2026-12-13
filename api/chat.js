// Vercel serverless function — proxy to Anthropic API
// POST /api/chat  body: { messages: [{role, content}, ...] }
// content may be a string OR an array of blocks ({type:"text"|"image", ...})
// Returns: { reply: "..." }
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import BOOK from './_regelboek.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

// ---------- Regelboek: adviseren met letterlijke, gecontroleerde citaten ----------
// Vergelijken op letters en cijfers alleen, zodat regeleinden, opsommingstekens en aanhalingstekens geen verschil maken.
const norm = s => String(s).normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
const RULE_NUMBERS = BOOK && BOOK.rules ? Object.keys(BOOK.rules) : [];
const BOOK_READY = RULE_NUMBERS.length > 0 && typeof BOOK.definitions === 'string';
const BOOK_NORM = BOOK_READY ? norm(RULE_NUMBERS.map(n => BOOK.rules[n].text).join(' ') + ' ' + BOOK.definitions) : '';
const MAX_RULES = 5;

const SELECT_PROMPT = () => `Je krijgt een gesprek waarin een golfer een situatie op de baan beschrijft (tekst en soms een foto).
Kies de Regels uit de Golfregels 2023 die nodig zijn om die situatie te beoordelen: de Regel die de situatie zelf regelt en de Regels met de procedures waarnaar die verwijst (bijvoorbeeld Regel 14 voor droppen). Kies hoogstens ${MAX_RULES} Regels, de belangrijkste eerst.
Antwoord uitsluitend met de nummers, gescheiden door komma's, bijvoorbeeld: 17,14,19. Geen andere tekst.

Inhoud van het regelboek:
${BOOK.toc}`;

const ANSWER_RULES = `Je bent een regelassistent voor golfers op de baan. Je adviseert UITSLUITEND op basis van de regeltekst hieronder (${BOOK_READY ? BOOK.edition : ''}). Gebruik geen eigen kennis van de golfregels: wat niet in deze tekst staat, bestaat voor jou niet.

Begin je antwoord met precies één label op de eerste regel:
[VRAAG] als een feit ontbreekt dat de uitkomst verandert. Stel dan hoogstens twee korte vragen en geef nog geen advies.
[GEEN REGEL] als de tekst hieronder de situatie niet regelt. Zeg dat in één of twee zinnen en noem, als dat kan, de Regel die er het dichtst bij komt.
[ANTWOORD] in alle andere gevallen.

Voor een [ANTWOORD]:
- Bij een foto: zeg eerst in één zin wat je ziet (waar de bal ligt, paaltjes of lijnen, obstakels).
- Noem alle mogelijkheden die de tekst de speler geeft, elk met het aantal strafslagen.
- Zet onder elke mogelijkheid het letterlijke citaat waarop die steunt, in deze vorm: <citaat regel="17.1d">letterlijke tekst</citaat>
- Neem een citaat woord voor woord over uit de tekst hieronder. Verander, vertaal of verbeter niets. Inkorten mag alleen door een stuk weg te laten en daar [...] te zetten.
- Doe geen enkele bewering over wat de Regels zeggen zonder citaat erbij.
- Sluit af met een regel die begint met "Beste optie:" en in één of twee zinnen zegt welke mogelijkheid in deze situatie het gunstigst is. Dat is jouw inschatting van de situatie, geen regeltekst.
- Gebruik de woorden van de regeltekst (strafgebied, uitwijken, clublengte, provisionele bal).
- Kort en leesbaar op een telefoon. Geen koppen, geen tabellen.`;

function selectedText(numbers) {
  return numbers.map(n => BOOK.rules[n].text).join('\n\n==========\n\n');
}

async function callAnthropic(apiKey, model, system, messages, maxTokens) {
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model, max_tokens: maxTokens, system, messages })
  });
  if (!r.ok) {
    const errText = await r.text();
    console.error('Anthropic API error:', r.status, errText);
    const e = new Error('Anthropic API fout (' + r.status + ')'); e.upstream = true; throw e;
  }
  const data = await r.json();
  return (data.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n').trim();
}

const CITE_RE = /<citaat(?:\s+regel="([^"]*)")?\s*>([\s\S]*?)<\/citaat>/g;
// Geeft de citaten terug die niet letterlijk in het regelboek staan.
export function checkQuotes(text) {
  const all = [], bad = [];
  for (const m of text.matchAll(CITE_RE)) {
    const quote = m[2].trim();
    all.push(quote);
    const parts = quote.split(/\[\s*(?:\.\.\.|…)\s*\]|…|\.\.\./).map(norm).filter(Boolean);
    const ok = parts.length > 0 && parts.every(p => p.length >= 12 && BOOK_NORM.includes(p));
    if (!ok) bad.push(quote);
  }
  return { all, bad };
}
export function renderReply(text) {
  return text
    .replace(/^\s*\[(ANTWOORD|VRAAG|GEEN REGEL)\]\s*/i, '')
    .replace(CITE_RE, (_, rule, quote) => '„' + quote.trim().replace(/\s+/g, ' ') + '”' + (rule ? ' — *Regel ' + rule.replace(/^regel\s*/i, '') + '*' : ''))
    .trim();
}

// Twee stappen: eerst de relevante Regels kiezen, dan alleen uit die tekst adviseren; elk citaat wordt gecontroleerd.
export async function answerFromBook(apiKey, model, messages, call = callAnthropic) {
  let picked = [];
  try {
    const raw = await call(apiKey, model, SELECT_PROMPT(), messages, 60);
    picked = [...new Set((raw.match(/\d+/g) || []).filter(n => BOOK.rules[n]))].slice(0, MAX_RULES);
  } catch (e) { if (e.upstream) throw e; }
  const system = [
    { type: 'text', text: ANSWER_RULES + '\n\n# DEFINITIES\n\n' + BOOK.definitions, cache_control: { type: 'ephemeral' } },
    { type: 'text', text: '# REGELS\n\n' + (picked.length ? selectedText(picked) : '(geen Regel gevonden die bij deze situatie past)') }
  ];
  let draft = await call(apiKey, model, system, messages, 1500);
  let check = checkQuotes(draft);
  const needsQuote = t => /^\s*\[ANTWOORD\]/i.test(t) || !/^\s*\[(VRAAG|GEEN REGEL)\]/i.test(t);
  if (check.bad.length || (needsQuote(draft) && check.all.length === 0)) {
    const why = check.bad.length
      ? 'Deze citaten staan niet letterlijk in de regeltekst:\n' + check.bad.map(q => '- ' + q).join('\n')
      : 'Je antwoord bevat geen citaten.';
    draft = await call(apiKey, model, system, [...messages, { role: 'assistant', content: draft },
      { role: 'user', content: why + '\nSchrijf je antwoord opnieuw. Gebruik alleen citaten die woord voor woord in de regeltekst staan, in de vorm <citaat regel="...">...</citaat>. Kun je iets niet letterlijk onderbouwen, laat het dan weg of antwoord met [GEEN REGEL].' }], 1500);
    check = checkQuotes(draft);
    if (check.bad.length || (needsQuote(draft) && check.all.length === 0)) {
      return { reply: 'Ik kan dit advies niet met letterlijke tekst uit het regelboek onderbouwen, dus ik geef het niet. Omschrijf de situatie anders, of kijk in het regelboek' + (picked.length ? ' bij Regel ' + picked.join(', ') : '') + '.', rules: picked, verified: false };
    }
  }
  return { reply: renderReply(draft), rules: picked, verified: true };
}

let SYSTEM_PROMPT;
try {
  SYSTEM_PROMPT = readFileSync(join(__dirname, 'system-prompt.txt'), 'utf8');
} catch (e) {
  SYSTEM_PROMPT = 'Je bent een Nederlandse golfregel-expert. Help de speler met de Rules of Golf 2023 (NGF). Geef alle relevante opties met strafslagen, citeer regelnummers, adviseer de beste optie. Antwoord beknopt en in het Nederlands.';
  console.error('Could not load system-prompt.txt, using fallback:', e.message);
}

const DEFAULT_ALLOWED_ORIGINS = [
  'https://regelcaddy.app',
  'https://www.regelcaddy.app',
  'https://golfbuddy-seven.vercel.app',
  'http://localhost:3000',
  'http://localhost:5173',
  'capacitor://localhost',
  'ionic://localhost',
];

const DAILY_LIMIT = Number(process.env.RATE_LIMIT_PER_DAY || 50);

function getAllowedOrigins() {
  if (process.env.ALLOWED_ORIGINS) {
    return process.env.ALLOWED_ORIGINS.split(',').map(s => s.trim()).filter(Boolean);
  }
  return DEFAULT_ALLOWED_ORIGINS;
}

function getClientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (xff) return xff.split(',')[0].trim();
  return req.headers['x-real-ip'] || req.socket?.remoteAddress || 'unknown';
}

async function checkRateLimit(ip) {
  const url = process.env.KV_REST_API_URL;
  const token = process.env.KV_REST_API_TOKEN;
  if (!url || !token) return { allowed: true, count: 0, limit: DAILY_LIMIT, disabled: true };

  const today = new Date().toISOString().slice(0, 10);
  const key = `rl:${ip}:${today}`;

  try {
    const res = await fetch(`${url}/pipeline`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify([
        ['INCR', key],
        ['EXPIRE', key, 90000]
      ])
    });
    if (!res.ok) {
      console.error('Upstash error:', res.status, await res.text());
      return { allowed: true, count: 0, limit: DAILY_LIMIT, disabled: true };
    }
    const data = await res.json();
    const count = Number(data[0]?.result || 0);
    return { allowed: count <= DAILY_LIMIT, count, limit: DAILY_LIMIT };
  } catch (err) {
    console.error('Rate-limit check failed:', err);
    return { allowed: true, count: 0, limit: DAILY_LIMIT, disabled: true };
  }
}

function sanitizeBlock(block) {
  if (!block || typeof block !== 'object') return null;
  if (block.type === 'text' && typeof block.text === 'string') {
    return { type: 'text', text: block.text.slice(0, 8000) };
  }
  if (block.type === 'image' && block.source && block.source.type === 'base64') {
    const mt = block.source.media_type;
    const data = block.source.data;
    const okMt = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(mt);
    if (okMt && typeof data === 'string' && data.length < 7_000_000) {
      return { type: 'image', source: { type: 'base64', media_type: mt, data } };
    }
  }
  return null;
}

function sanitizeMessage(m) {
  if (!m || (m.role !== 'user' && m.role !== 'assistant')) return null;
  if (typeof m.content === 'string') {
    return { role: m.role, content: m.content.slice(0, 8000) };
  }
  if (Array.isArray(m.content)) {
    const blocks = m.content.map(sanitizeBlock).filter(Boolean);
    if (blocks.length === 0) return null;
    return { role: m.role, content: blocks };
  }
  return null;
}

export default async function handler(req, res) {
  const origin = req.headers.origin || '';
  const allowedOrigins = getAllowedOrigins();
  const originAllowed = allowedOrigins.includes(origin) || origin === '';

  if (originAllowed && origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-App-Token');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method === 'GET') return res.status(200).json({ ok: true, regelboek: BOOK_READY, uitgave: BOOK_READY ? BOOK.edition : null, regels: RULE_NUMBERS.length });
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  if (!originAllowed) {
    console.warn('Blocked origin:', origin);
    return res.status(403).json({ error: 'Origin niet toegestaan' });
  }

  const expectedToken = process.env.APP_TOKEN;
  if (expectedToken) {
    const sentToken = req.headers['x-app-token'];
    if (sentToken !== expectedToken) {
      console.warn('Bad/missing X-App-Token');
      return res.status(403).json({ error: 'Onjuiste app-token' });
    }
  }

  const ip = getClientIp(req);
  const rl = await checkRateLimit(ip);
  res.setHeader('X-RateLimit-Limit', String(rl.limit));
  res.setHeader('X-RateLimit-Used', String(rl.count));
  if (!rl.allowed) {
    return res.status(429).json({
      error: `Je hebt je daglimiet van ${rl.limit} vragen bereikt. Probeer het morgen weer.`
    });
  }

  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    return res.status(500).json({ error: 'ANTHROPIC_API_KEY niet ingesteld op de server.' });
  }

  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); }
    catch { return res.status(400).json({ error: 'Ongeldige JSON.' }); }
  }

  const messages = Array.isArray(body && body.messages) ? body.messages : null;
  if (!messages || messages.length === 0) {
    return res.status(400).json({ error: 'Geen berichten meegegeven.' });
  }

  const cleanMessages = messages.map(sanitizeMessage).filter(Boolean).slice(-30);

  if (cleanMessages.length === 0 || cleanMessages[cleanMessages.length - 1].role !== 'user') {
    return res.status(400).json({ error: 'Laatste bericht moet van de gebruiker zijn.' });
  }

  const model = process.env.ANTHROPIC_MODEL || 'claude-sonnet-4-6';

  try {
    // Met regelboek: alleen adviseren met gecontroleerde letterlijke citaten. Zonder (laden mislukt): de oude werkwijze.
    if (BOOK_READY) {
      const out = await answerFromBook(apiKey, model, cleanMessages);
      return res.status(200).json({ reply: out.reply || '(leeg antwoord)', regels: out.rules, letterlijk: out.verified });
    }
    const reply = await callAnthropic(apiKey, model, SYSTEM_PROMPT, cleanMessages, 1024);
    return res.status(200).json({ reply: reply || '(leeg antwoord)' });
  } catch (err) {
    if (err.upstream) return res.status(502).json({ error: err.message });
    console.error('Handler error:', err);
    return res.status(500).json({ error: 'Server-fout: ' + err.message });
  }
}

export const config = { api: { bodyParser: { sizeLimit: '6mb' } } };
