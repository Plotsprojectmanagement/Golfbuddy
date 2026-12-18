// Vercel serverless function — afstand tot de green, met gegevens van GolfKit (Grassy).
// POST /api/golf  body: { action: 'search' | 'holes' | 'greens', ... }
// De sleutel (GOLFKIT_API_KEY) staat alleen op de server. Deze functie bewaart en logt geen antwoorden van GolfKit:
// de app houdt greenposities hoogstens 24 uur vast voor de lopende ronde en meet de afstand op het toestel zelf,
// zodat de positie van de speler het toestel niet verlaat.
const GK = 'https://api.golfkit.dev/v1/tools/';
const DAILY_LIMIT = Number(process.env.GOLFKIT_LIMIT_PER_DAY || 40);
const MAX_HOLES = 18;

/* ---------- antwoorden van GolfKit lezen ---------- */
const num = v => typeof v === 'number' && isFinite(v);
// Een punt als [breedtegraad, lengtegraad]. GeoJSON zet de lengtegraad voorop; `ref` (een punt in de buurt) beslist bij twijfel.
export function toPoint(v, ref) {
  if (!v || typeof v !== 'object') return null;
  let lat, lng;
  if (Array.isArray(v) || (v.type === 'Point' && Array.isArray(v.coordinates))) {
    const a = Array.isArray(v) ? v : v.coordinates;
    if (a.length < 2 || !num(a[0]) || !num(a[1])) return null;
    lng = a[0]; lat = a[1];
    if (Math.abs(lat) > 90 && Math.abs(lng) <= 90) { const t = lat; lat = lng; lng = t; }
    else if (ref && Math.abs(lng) <= 90 && Math.abs(lng - ref[0]) + Math.abs(lat - ref[1]) < Math.abs(lat - ref[0]) + Math.abs(lng - ref[1])) { const t = lat; lat = lng; lng = t; }
  } else {
    lat = num(v.latitude) ? v.latitude : v.lat;
    lng = num(v.longitude) ? v.longitude : num(v.lng) ? v.lng : num(v.lon) ? v.lon : v.long;
  }
  if (!num(lat) || !num(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180 || (lat === 0 && lng === 0)) return null;
  return [Math.round(lat * 1e6) / 1e6, Math.round(lng * 1e6) / 1e6];
}
// Zoekt voor, midden en achter van de green, ook als GolfKit ze een niveau dieper of onder een andere naam zet.
export function findGreen(data, ref, depth = 0) {
  if (!data || typeof data !== 'object' || depth > 4) return null;
  if (!Array.isArray(data)) {
    const g = {};
    for (const k of Object.keys(data)) {
      const p = toPoint(data[k], ref); if (!p) continue;
      if (/front/i.test(k) && !g.f) g.f = p;
      else if (/back|rear/i.test(k) && !g.b) g.b = p;
      else if (/cent(er|re)|middle/i.test(k) && !g.c) g.c = p;
    }
    if (!g.c && g.f && g.b) g.c = [Math.round((g.f[0] + g.b[0]) / 2 * 1e6) / 1e6, Math.round((g.f[1] + g.b[1]) / 2 * 1e6) / 1e6];
    if (g.c) return g;
  }
  for (const k of Object.keys(data)) {
    if (data[k] && typeof data[k] === 'object') { const g = findGreen(data[k], ref, depth + 1); if (g) return g; }
  }
  return null;
}
const holeNo = h => [h.number, h.hole, h.holeNumber, h.hole_number, h.no, h.ref].map(v => typeof v === 'string' && /^\d+$/.test(v) ? +v : v).find(v => Number.isInteger(v) && v >= 1 && v <= 36);
export function findHoles(data, depth = 0) {
  if (!data || typeof data !== 'object' || depth > 3) return null;
  if (Array.isArray(data)) {
    const hs = data.filter(h => h && typeof h === 'object' && !Array.isArray(h)).map(h => ({ n: holeNo(h), par: Number.isInteger(h.par) && h.par >= 3 && h.par <= 6 ? h.par : null })).filter(h => h.n);
    return hs.length && hs.length === data.length ? hs.sort((a, b) => a.n - b.n) : null;
  }
  if (Array.isArray(data.holes)) { const hs = findHoles(data.holes, depth + 1); if (hs) return hs; }
  for (const k of Object.keys(data)) {
    if (data[k] && typeof data[k] === 'object') { const hs = findHoles(data[k], depth + 1); if (hs) return hs; }
  }
  return null;
}
// Alleen de veldnamen en soorten van een antwoord, zonder waarden: om een onverwachte vorm te kunnen melden.
export function shape(v, depth = 0) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return v.length ? [shape(v[0], depth + 1)] : [];
  if (typeof v !== 'object') return typeof v;
  if (depth > 3) return 'object';
  const o = {}; Object.keys(v).slice(0, 40).forEach(k => { o[String(k).slice(0, 40)] = shape(v[k], depth + 1); });
  return o;
}
const txt = (v, n) => typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, ' ').trim().slice(0, n) : '';

async function gk(key, tool, args) {
  let r;
  try {
    r = await fetch(GK + tool, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify(args),
      signal: AbortSignal.timeout(12000)
    });
  } catch (e) { return { status: 0 }; }
  let j = null; try { j = await r.json(); } catch (e) {}
  return { status: r.status, data: j && typeof j.data === 'object' ? j.data : null, code: j && j.error && typeof j.error.code === 'string' ? j.error.code : '' };
}
// Vertaalt een mislukte aanvraag naar een melding voor de speler. Statussen 400 en 404 betekenen hier: GolfKit heeft dit niet.
function failure(res) {
  if (res.status === 401 || res.status === 403) return { http: 502, error: 'De sleutel van GolfKit wordt niet geaccepteerd. Controleer GOLFKIT_API_KEY in Vercel.' };
  if (res.status === 402) return { http: 502, error: 'Het tegoed bij GolfKit is op.' };
  if (res.status === 429) return { http: 503, error: 'GolfKit krijgt nu te veel aanvragen. Probeer het over een minuut opnieuw.' };
  if (res.status === 0 || res.status >= 500) return { http: 502, error: 'GolfKit is nu niet bereikbaar. Probeer het later opnieuw.' };
  return null;
}

/* ---------- toegang en limiet ---------- */
function sameSite(req) {
  const origin = req.headers.origin || '';
  const extra = (process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
  if (!origin) return req.headers['sec-fetch-site'] === 'same-origin';
  if (extra.includes(origin)) return true;
  try { const h = new URL(origin).host; return h === req.headers.host || h === req.headers['x-forwarded-host']; } catch (e) { return false; }
}
function clientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (xff) return String(xff).split(',')[0].trim();
  return req.headers['x-real-ip'] || (req.socket && req.socket.remoteAddress) || 'unknown';
}
const mem = new Map();   // noodrem zonder gedeelde opslag: telt per serverinstantie
async function underLimit(ip) {
  const today = new Date().toISOString().slice(0, 10), key = `gk:${ip}:${today}`;
  const url = process.env.KV_REST_API_URL, token = process.env.KV_REST_API_TOKEN;
  if (url && token) {
    try {
      const r = await fetch(`${url}/pipeline`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify([['INCR', key], ['EXPIRE', key, 90000]]) });
      if (r.ok) { const d = await r.json(); return Number(d[0] && d[0].result || 0) <= DAILY_LIMIT; }
    } catch (e) {}
  }
  if (mem.size > 5000) mem.clear();
  const n = (mem.get(key) || 0) + 1; mem.set(key, n);
  return n <= DAILY_LIMIT;
}
const idOk = v => (Number.isInteger(v) && v > 0) || (typeof v === 'string' && /^[A-Za-z0-9_-]{1,48}$/.test(v));

/* ---------- acties ---------- */
async function search(key, body) {
  // Zoeken op naam, of in de buurt van een punt. Dat punt is afgerond op ongeveer een kilometer: genoeg om de baan te vinden.
  const near = num(body.latitude) && num(body.longitude) && Math.abs(body.latitude) <= 90 && Math.abs(body.longitude) <= 180;
  const q = txt(body.query, 80);
  if (!near && q.length < 3) return { http: 400, error: 'Typ minstens drie letters van de baannaam.' };
  const res = await gk(key, 'search_courses', near
    ? { latitude: Math.round(body.latitude * 100) / 100, longitude: Math.round(body.longitude * 100) / 100, radiusKm: 10, limit: 8 }
    : { query: q, limit: 8 });
  const bad = failure(res); if (bad) return bad;
  const list = res.data && Array.isArray(res.data.results) ? res.data.results : res.status === 200 && res.data ? null : [];
  if (!list) return { http: 200, results: [], unknown: shape(res.data) };
  return { http: 200, results: list.filter(c => c && idOk(c.id)).slice(0, 8).map(c => ({
    id: c.id, name: txt(c.name, 80) || 'Naamloze baan', place: txt(c.city, 40), km: num(c.distanceKm) ? Math.round(c.distanceKm * 10) / 10 : null,
    maps: c.holeGeometryAvailable === true ? true : c.holeGeometryAvailable === false ? false : null })) };
}
async function holes(key, body) {
  if (!idOk(body.courseId)) return { http: 400, error: 'Onbekende baan.' };
  const res = await gk(key, 'list_holes', { courseId: body.courseId });
  const bad = failure(res); if (bad) return bad;
  if (res.status !== 200 || !res.data) return { http: 200, holes: [] };
  const hs = findHoles(res.data);
  return hs ? { http: 200, holes: hs } : { http: 200, holes: [], unknown: shape(res.data) };
}
async function greens(key, body) {
  if (!idOk(body.courseId)) return { http: 400, error: 'Onbekende baan.' };
  const want = Array.isArray(body.holes) ? [...new Set(body.holes.filter(n => Number.isInteger(n) && n >= 1 && n <= 36))].slice(0, MAX_HOLES) : [];
  if (!want.length) return { http: 400, error: 'Geen holes opgegeven.' };
  const out = {}; let unknown = null, credit = '', fatal = null, ref = null;
  // De eerste hole apart: die geeft een punt in de buurt, waarmee de volgorde van coördinaten van de rest vaststaat.
  const one = async n => {
    const res = await gk(key, 'get_green', { courseId: body.courseId, hole: n });
    const bad = failure(res); if (bad) { fatal = fatal || bad; return; }
    if (res.status !== 200 || !res.data) return;
    const g = findGreen(res.data, ref);
    if (!g) { unknown = unknown || shape(res.data); return; }
    out[n] = g; if (!ref) ref = g.c;
    if (!credit) credit = txt(res.data.attribution, 120);
  };
  await one(want[0]);
  if (!fatal) await Promise.all(want.slice(1).map(one));
  if (fatal && !Object.keys(out).length) return fatal;
  const r = { http: 200, greens: out, credit };
  if (unknown) r.unknown = unknown;
  return r;
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const key = process.env.GOLFKIT_API_KEY;
  if (req.method === 'GET') return res.status(200).json({ ok: true, golfkit: !!key });
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  if (!sameSite(req)) return res.status(403).json({ error: 'Deze aanvraag komt niet uit de app.' });
  if (!key) return res.status(503).json({ error: 'GolfKit is nog niet ingesteld: GOLFKIT_API_KEY ontbreekt op de server. Greens zelf vastleggen werkt wel.', setup: true });
  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = null; } }
  if (!body || typeof body !== 'object') return res.status(400).json({ error: 'Ongeldige aanvraag.' });
  const act = { search, holes, greens }[body.action];
  if (!act) return res.status(400).json({ error: 'Onbekende actie.' });
  if (!(await underLimit(clientIp(req)))) return res.status(429).json({ error: 'Je hebt vandaag de limiet voor de afstandsmeter bereikt. Probeer het morgen weer.' });
  try {
    const out = await act(key, body), http = out.http; delete out.http;
    return res.status(http).json(out);
  } catch (e) {
    console.error('golf.js fout:', e && e.message);
    return res.status(500).json({ error: 'Er ging iets mis bij het ophalen.' });
  }
}
