// Olì — API réservations (Cloudflare Pages Functions + D1)
// Variables d'environnement :
//   DB                 binding D1
//   SECRET             clé aléatoire (signature des sessions admin)
//   ADMIN_USERS        JSON {"romain":"motdepasse","pierre-yves":"motdepasse"}
//   BREVO_API_KEY      (optionnel) envoi des mails + inscription newsletter
//   BREVO_LIST_ID      (optionnel) liste newsletter Brevo
//   CRON_KEY           clé pour /api/cron (rappels J-1)
//   SITE_URL           ex. https://oli-cave.fr

const DEFAULT_CONFIG = {
  name: 'Olì',
  address: '22 rue Moncey, 75009 Paris',
  phone: '',
  // 0 = dimanche … 6 = samedi. open/close en "HH:MM" (close peut dépasser 24:00)
  days: {
    0: null,
    1: null,
    2: { open: '17:00', close: '24:00', firstBooking: '17:00', lastBooking: '22:30' },
    3: { open: '17:00', close: '24:00', firstBooking: '17:00', lastBooking: '22:30' },
    4: { open: '17:00', close: '24:00', firstBooking: '17:00', lastBooking: '22:30' },
    5: { open: '17:00', close: '26:00', firstBooking: '17:00', lastBooking: '22:30' },
    6: { open: '17:00', close: '26:00', firstBooking: '17:00', lastBooking: '22:30' },
  },
  kitchen: { open: '19:00', close: '23:00' },
  // services : résas entre first et last, la table est libérée à end
  services: [
    { label: '1er service', first: '19:00', last: '19:30', end: '21:00' },
    { label: '2e service', first: '21:00', last: '21:45', end: '23:30' },
  ],
  slotStep: 15,            // pas des créneaux proposés (min)
  duration: 120,           // durée d'une table (min)
  capacity: { salle: 31, terrasse: 30 },
  terraceMonths: [4, 5, 6, 7, 8, 9, 10],
  onlineShare: 0.75,       // part des couverts réservables en ligne (le reste = passage)
  maxPartyOnline: 8,
  minNoticeMin: 60,
  horizonDays: 60,
  closures: [],            // ["2027-05-01", …]
  bookingFrom: '2027-03-01', // aucune résa en ligne avant cette date (ouverture)
  notifyEmails: ['contact@oli-cave.fr'],
  mailFrom: { email: 'contact@oli-cave.fr', name: 'Olì' },
};

const SCHEMA = ["CREATE TABLE IF NOT EXISTS settings ( key TEXT PRIMARY KEY, value TEXT NOT NULL )", "CREATE TABLE IF NOT EXISTS tables ( id TEXT PRIMARY KEY, label TEXT NOT NULL, zone TEXT NOT NULL DEFAULT 'salle', seats INTEGER NOT NULL DEFAULT 2, x REAL NOT NULL DEFAULT 0, y REAL NOT NULL DEFAULT 0, w REAL NOT NULL DEFAULT 60, h REAL NOT NULL DEFAULT 60, shape TEXT NOT NULL DEFAULT 'rect', rot REAL NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1, sort INTEGER NOT NULL DEFAULT 0 )", "CREATE TABLE IF NOT EXISTS reservations ( id INTEGER PRIMARY KEY AUTOINCREMENT, code TEXT NOT NULL UNIQUE, token TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')), date TEXT NOT NULL, start_min INTEGER NOT NULL, duration INTEGER NOT NULL, party INTEGER NOT NULL, zone TEXT NOT NULL DEFAULT 'salle', name TEXT NOT NULL, email TEXT, phone TEXT, note TEXT, staff_note TEXT, status TEXT NOT NULL DEFAULT 'confirmed', source TEXT NOT NULL DEFAULT 'web', table_ids TEXT NOT NULL DEFAULT '[]', newsletter INTEGER NOT NULL DEFAULT 0, reminder_sent INTEGER NOT NULL DEFAULT 0, created_by TEXT )", "CREATE INDEX IF NOT EXISTS idx_res_date ON reservations(date, status)", "CREATE INDEX IF NOT EXISTS idx_res_email ON reservations(email)", "INSERT OR IGNORE INTO tables (id,label,zone,seats,x,y,w,h,shape,rot,sort) VALUES ('B1','B1','salle',2,485,111,62,58,'rect',0,1), ('B2','B2','salle',2,551,111,62,58,'rect',0,2), ('B3','B3','salle',2,645,111,62,58,'rect',0,3), ('B4','B4','salle',2,710,111,62,58,'rect',0,4), ('B5','B5','salle',2,775,111,62,58,'rect',0,5), ('B6','B6','salle',3,860,111,66,58,'rect',0,6), ('C1','Comptoir','comptoir',6,114,150,300,50,'rect',-27,7), ('E1','E1','salle',4,443,350,110,60,'rect',0,8), ('E2','E2','salle',4,611,350,110,60,'rect',0,9), ('E3','E3','salle',4,780,350,110,60,'rect',0,10), ('T1','T1','terrasse',2, 40,400, 90,90,'round',0,20), ('T2','T2','terrasse',2,220,400, 90,90,'round',0,21), ('T3','T3','terrasse',2,400,400, 90,90,'round',0,22), ('T4','T4','terrasse',2,580,400, 90,90,'round',0,23), ('T5','T5','terrasse',2,760,400, 90,90,'round',0,24), ('T6','T6','terrasse',4, 30,600,130,90,'rect',0,25), ('T7','T7','terrasse',4,210,600,130,90,'rect',0,26), ('T8','T8','terrasse',4,390,600,130,90,'rect',0,27), ('T9','T9','terrasse',4,570,600,130,90,'rect',0,28), ('T10','T10','terrasse',4,750,600,130,90,'rect',0,29)"];
let schemaReady = false;
async function ensureSchema(env) {
  if (schemaReady) return;
  const t = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='reservations'").first();
  if (!t) await env.DB.batch(SCHEMA.map((q) => env.DB.prepare(q)));
  schemaReady = true;
}

// ---------- utils ----------
const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers } });
const err = (msg, status = 400) => json({ error: msg }, status);
const toMin = (hhmm) => { const [h, m] = String(hhmm).split(':').map(Number); return h * 60 + (m || 0); };
const fmtMin = (m) => { const h = Math.floor(m / 60) % 24; return `${String(h).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`; };
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || '');
const rnd = (n) => { const a = new Uint8Array(n); crypto.getRandomValues(a); return [...a].map((b) => 'abcdefghjkmnpqrstuvwxyz23456789'[b % 31]).join(''); };
const clean = (s, max = 300) => String(s ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function parisNow() {
  const parts = new Intl.DateTimeFormat('fr-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date());
  const g = (t) => parts.find((p) => p.type === t).value;
  return { date: `${g('year')}-${g('month')}-${g('day')}`, min: Number(g('hour')) * 60 + Number(g('minute')) };
}
const addDays = (date, n) => { const d = new Date(date + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const weekday = (date) => new Date(date + 'T12:00:00Z').getUTCDay();
const dayDiff = (a, b) => Math.round((new Date(b + 'T12:00:00Z') - new Date(a + 'T12:00:00Z')) / 864e5);

async function getConfig(env) {
  const row = await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind('config').first();
  if (!row) return structuredClone(DEFAULT_CONFIG);
  try { return { ...structuredClone(DEFAULT_CONFIG), ...JSON.parse(row.value) }; } catch { return structuredClone(DEFAULT_CONFIG); }
}

function dayInfo(cfg, date) {
  if (cfg.closures?.includes(date)) return null;
  if (cfg.bookingFrom && date < cfg.bookingFrom) return null;
  const d = cfg.days?.[weekday(date)];
  if (!d) return null;
  return d;
}
const terraceOpen = (cfg, date) => (cfg.terraceMonths || []).includes(Number(date.slice(5, 7))) && (cfg.capacity?.terrasse || 0) > 0;

// charge (couverts) par tranche de 15 min pour une zone
function loadMap(resas, zone) {
  const map = new Map();
  for (const r of resas) {
    if (r.zone !== zone) continue;
    for (let t = r.start_min; t < r.start_min + r.duration; t += 15) map.set(t, (map.get(t) || 0) + r.party);
  }
  return map;
}
function fits(map, start, dur, party, cap) {
  for (let t = start; t < start + dur; t += 15) if ((map.get(t) || 0) + party > cap) return false;
  return true;
}
async function activeResas(env, date, excludeId = 0) {
  const { results } = await env.DB.prepare(
    "SELECT id, start_min, duration, party, zone FROM reservations WHERE date = ? AND status IN ('confirmed','seated') AND id != ?"
  ).bind(date, excludeId).all();
  return results;
}
const onlineCap = (cfg, zone) => Math.floor((cfg.capacity?.[zone] || 0) * (cfg.onlineShare ?? 1));

function serviceList(cfg, day) {
  if (Array.isArray(cfg.services) && cfg.services.length) return cfg.services;
  return [{ label: 'Service', first: day.firstBooking || day.open, last: day.lastBooking || day.close, end: day.close }];
}
function serviceAt(cfg, day, start) {
  const list = serviceList(cfg, day || {});
  return list.find((sv) => start >= toMin(sv.first) - 60 && start < toMin(sv.end)) || null;
}
function durationFor(cfg, day, start) {
  const sv = serviceAt(cfg, day, start);
  if (sv) return Math.max(30, toMin(sv.end) - start);
  return cfg.duration || 120;
}
async function availability(env, cfg, date, party) {
  const day = dayInfo(cfg, date);
  const now = parisNow();
  const diff = dayDiff(now.date, date);
  if (!day || diff < 0 || diff > cfg.horizonDays) return { date, open: false, slots: [] };
  const resas = await activeResas(env, date);
  const zones = ['salle', ...(terraceOpen(cfg, date) ? ['terrasse'] : [])];
  const maps = Object.fromEntries(zones.map((z) => [z, loadMap(resas, z)]));
  const slots = [];
  for (const sv of serviceList(cfg, day)) {
    for (let s = toMin(sv.first); s <= toMin(sv.last); s += cfg.slotStep || 15) {
      if (diff === 0 && s < now.min + cfg.minNoticeMin) continue;
      const dur = durationFor(cfg, day, s);
      const slot = { time: fmtMin(s), service: sv.label };
      for (const z of zones) slot[z] = fits(maps[z], s, dur, party, onlineCap(cfg, z));
      if (zones.some((z) => slot[z])) slots.push(slot);
    }
  }
  return { date, open: true, terrace: zones.includes('terrasse'), services: serviceList(cfg, day).map((x) => x.label), slots };
}

// ---------- mails (Brevo) ----------
async function brevo(env, path, body) {
  if (!env.BREVO_API_KEY) return { skipped: true };
  const r = await fetch('https://api.brevo.com/v3' + path, {
    method: 'POST', headers: { 'api-key': env.BREVO_API_KEY, 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body),
  });
  return { ok: r.ok, status: r.status };
}
const frDate = (date) => new Date(date + 'T12:00:00Z').toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
function mailShell(cfg, title, inner) {
  return `<!doctype html><html><body style="margin:0;background:#f4efe5;font-family:Georgia,serif;color:#570724">
<div style="max-width:520px;margin:0 auto;padding:36px 24px">
<p style="font-size:30px;margin:0 0 18px">${esc(cfg.name)}</p>
<h1 style="font-size:22px;font-weight:normal;margin:0 0 18px">${title}</h1>${inner}
<p style="font-size:13px;color:#8a5a6a;margin-top:32px">${esc(cfg.name)} · ${esc(cfg.address)}</p></div></body></html>`;
}
function resaBlock(r) {
  return `<p style="font-size:17px;line-height:1.6;margin:0 0 18px"><b>${esc(frDate(r.date))}</b> à <b>${fmtMin(r.start_min)}</b><br>${r.party} personne${r.party > 1 ? 's' : ''}${r.zone === 'terrasse' ? ' · en terrasse' : ''}<br>au nom de ${esc(r.name)}</p>`;
}
async function sendConfirmation(env, cfg, r) {
  if (!r.email) return;
  const link = `${env.SITE_URL || ''}/reserver/?c=${r.code}&t=${r.token}`;
  const html = mailShell(cfg, 'C’est noté, on vous garde une table.', resaBlock(r) +
    `<p style="font-size:15px;line-height:1.6">Un empêchement ? <a style="color:#570724" href="${link}">Modifier ou annuler</a>, ça libère la place pour quelqu’un d’autre.</p>`);
  await brevo(env, '/smtp/email', { sender: cfg.mailFrom, to: [{ email: r.email, name: r.name }], subject: `Votre table chez ${cfg.name} · ${frDate(r.date)} ${fmtMin(r.start_min)}`, htmlContent: html });
}
async function sendReminder(env, cfg, r) {
  if (!r.email) return;
  const link = `${env.SITE_URL || ''}/reserver/?c=${r.code}&t=${r.token}`;
  const html = mailShell(cfg, 'À demain !', resaBlock(r) +
    `<p style="font-size:15px;line-height:1.6">Plus possible ? <a style="color:#570724" href="${link}">Annulez ici</a>, en un clic.</p>`);
  await brevo(env, '/smtp/email', { sender: cfg.mailFrom, to: [{ email: r.email, name: r.name }], subject: `À demain chez ${cfg.name} · ${fmtMin(r.start_min)}`, htmlContent: html });
}
async function notifyStaff(env, cfg, r, what) {
  if (!cfg.notifyEmails?.length) return;
  const html = mailShell(cfg, what, resaBlock(r) + `<p style="font-size:15px">${esc(r.phone || '')} ${esc(r.email || '')}<br>${esc(r.note || '')}</p>`);
  await brevo(env, '/smtp/email', { sender: cfg.mailFrom, to: cfg.notifyEmails.map((email) => ({ email })), subject: `${what} · ${frDate(r.date)} ${fmtMin(r.start_min)} · ${r.party}p · ${r.name}`, htmlContent: html });
}
async function addToNewsletter(env, r) {
  if (!r.newsletter || !r.email || !env.BREVO_LIST_ID) return;
  await brevo(env, '/contacts', { email: r.email, attributes: { PRENOM: r.name }, listIds: [Number(env.BREVO_LIST_ID)], updateEnabled: true });
}

// ---------- admin session ----------
async function hmac(env, data) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.SECRET || 'dev'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data));
  return btoa(String.fromCharCode(...new Uint8Array(sig))).replace(/[+/=]/g, '');
}
async function adminUser(env, request) {
  const c = (request.headers.get('cookie') || '').match(/(?:^|;\s*)oli_admin=([^;]+)/);
  if (!c) return null;
  const [user, exp, sig] = decodeURIComponent(c[1]).split('.');
  if (!user || Number(exp) < Date.now() || sig !== (await hmac(env, `${user}.${exp}`))) return null;
  return user;
}
function users(env) { try { return JSON.parse(env.ADMIN_USERS || '{}'); } catch { return {}; } }

// ---------- routes ----------
export async function onRequest(ctx) {
  const { request, env, params } = ctx;
  const url = new URL(request.url);
  const path = (params.path || []).join('/');
  const method = request.method;
  try {
    if (!env.DB) return err('Base de données non branchée', 500);
    await ensureSchema(env);
    const cfg = await getConfig(env);
    const body = ['POST', 'PUT', 'PATCH'].includes(method) ? await request.json().catch(() => ({})) : {};

    // ---- public ----
    if (path === 'config' && method === 'GET') {
      const now = parisNow();
      const days = [];
      for (let i = 0; i <= cfg.horizonDays; i++) { const d = addDays(now.date, i); days.push({ date: d, open: !!dayInfo(cfg, d), terrace: terraceOpen(cfg, d) }); }
      return json({ name: cfg.name, maxParty: cfg.maxPartyOnline, phone: cfg.phone, kitchen: cfg.kitchen, address: cfg.address, services: cfg.services, days });
    }
    if (path === 'availability' && method === 'GET') {
      const date = url.searchParams.get('date'); const party = Math.max(1, Math.min(20, Number(url.searchParams.get('party')) || 2));
      if (!isDate(date)) return err('date invalide');
      return json(await availability(env, cfg, date, party));
    }
    if (path === 'reservations' && method === 'POST') {
      if (body.website) return json({ ok: true }); // honeypot
      const date = body.date, party = Number(body.party), zone = body.zone === 'terrasse' ? 'terrasse' : 'salle';
      const name = clean(body.name, 80), email = clean(body.email, 120).toLowerCase(), phone = clean(body.phone, 30);
      if (!isDate(date) || !party || party < 1) return err('Infos manquantes');
      if (party > cfg.maxPartyOnline) return err(`Au-delà de ${cfg.maxPartyOnline} personnes, écrivez-nous.`);
      if (!name || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return err('Nom et e-mail obligatoires');
      if (!phone || phone.replace(/\D/g, '').length < 8) return err('Téléphone obligatoire');
      const av = await availability(env, cfg, date, party);
      const slot = av.slots.find((s) => s.time === body.time);
      if (!slot || !slot[zone]) return err('Ce créneau vient de partir, choisissez-en un autre.', 409);
      const day = dayInfo(cfg, date); const start = toMin(body.time);
      const dur = durationFor(cfg, day, start);
      const code = rnd(6).toUpperCase(), token = rnd(20);
      const ins = await env.DB.prepare(
        'INSERT INTO reservations (code, token, date, start_min, duration, party, zone, name, email, phone, note, newsletter, source) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)'
      ).bind(code, token, date, start, dur, party, zone, name, email, phone, clean(body.note, 400), body.newsletter ? 1 : 0, 'web').run();
      // contrôle anti double-réservation : on revérifie après insertion
      const id = ins.meta.last_row_id;
      const others = await activeResas(env, date, id);
      if (!fits(loadMap(others, zone), start, dur, party, onlineCap(cfg, zone))) {
        await env.DB.prepare('DELETE FROM reservations WHERE id = ?').bind(id).run();
        return err('Ce créneau vient de partir, choisissez-en un autre.', 409);
      }
      const r = { code, token, date, start_min: start, duration: dur, party, zone, name, email, phone, note: clean(body.note, 400), newsletter: body.newsletter ? 1 : 0 };
      ctx.waitUntil(Promise.allSettled([sendConfirmation(env, cfg, r), notifyStaff(env, cfg, r, 'Nouvelle réservation'), addToNewsletter(env, r)]));
      return json({ ok: true, code, token, date, time: fmtMin(start), party, zone });
    }
    let m;
    if ((m = path.match(/^reservations\/([A-Z0-9]{6})(\/cancel)?$/))) {
      const r = await env.DB.prepare('SELECT * FROM reservations WHERE code = ?').bind(m[1]).first();
      const token = url.searchParams.get('t') || body.token;
      if (!r || r.token !== token) return err('Réservation introuvable', 404);
      if (m[2] && method === 'POST') {
        if (r.status !== 'confirmed') return err('Déjà annulée ou passée');
        await env.DB.prepare("UPDATE reservations SET status='cancelled', updated_at=datetime('now') WHERE id = ?").bind(r.id).run();
        ctx.waitUntil(notifyStaff(env, cfg, r, 'Annulation'));
        return json({ ok: true });
      }
      return json({ code: r.code, date: r.date, time: fmtMin(r.start_min), party: r.party, zone: r.zone, name: r.name, status: r.status });
    }
    if (path === 'cron' && (method === 'POST' || method === 'GET')) {
      if (!env.CRON_KEY || url.searchParams.get('key') !== env.CRON_KEY) return err('non', 403);
      const tomorrow = addDays(parisNow().date, 1);
      const { results } = await env.DB.prepare("SELECT * FROM reservations WHERE date = ? AND status='confirmed' AND reminder_sent = 0 AND email != ''").bind(tomorrow).all();
      for (const r of results) { await sendReminder(env, cfg, r); await env.DB.prepare('UPDATE reservations SET reminder_sent = 1 WHERE id = ?').bind(r.id).run(); }
      return json({ ok: true, sent: results.length });
    }

    // ---- admin ----
    if (path === 'admin/login' && method === 'POST') {
      const u = users(env); const user = clean(body.user, 40).toLowerCase();
      if (!u[user] || u[user] !== String(body.password || '')) return err('Identifiants incorrects', 401);
      const exp = Date.now() + 30 * 864e5; const val = `${user}.${exp}.${await hmac(env, `${user}.${exp}`)}`;
      return json({ ok: true, user }, 200, { 'set-cookie': `oli_admin=${encodeURIComponent(val)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${30 * 86400}` });
    }
    if (path.startsWith('admin/')) {
      const user = await adminUser(env, request);
      if (!user) return err('Connexion requise', 401);
      const sub = path.slice(6);
      if (sub === 'logout') return json({ ok: true }, 200, { 'set-cookie': 'oli_admin=; Path=/; Max-Age=0' });
      if (sub === 'me') return json({ user, users: Object.keys(users(env)) });
      if (sub === 'day' && method === 'GET') {
        const date = url.searchParams.get('date') || parisNow().date;
        const { results } = await env.DB.prepare('SELECT * FROM reservations WHERE date = ? ORDER BY start_min, id').bind(date).all();
        const tables = (await env.DB.prepare('SELECT * FROM tables WHERE active = 1 ORDER BY sort').all()).results;
        const day = dayInfo(cfg, date);
        return json({ date, open: !!day, day, terrace: terraceOpen(cfg, date), services: serviceList(cfg, day || cfg.days[5]), capacity: cfg.capacity, onlineShare: cfg.onlineShare, reservations: results.map((r) => ({ ...r, time: fmtMin(r.start_min), table_ids: JSON.parse(r.table_ids || '[]'), token: undefined })), tables });
      }
      if (sub === 'week' && method === 'GET') {
        const from = url.searchParams.get('from') || parisNow().date; const to = addDays(from, 13);
        const { results } = await env.DB.prepare("SELECT date, zone, SUM(party) AS covers, COUNT(*) AS n FROM reservations WHERE date BETWEEN ? AND ? AND status IN ('confirmed','seated','done') GROUP BY date, zone").bind(from, to).all();
        return json({ from, to, rows: results });
      }
      if (sub === 'reservations' && method === 'POST') {
        const date = body.date, party = Number(body.party), zone = ['salle', 'terrasse'].includes(body.zone) ? body.zone : 'salle';
        if (!isDate(date) || !party || !body.time || !clean(body.name)) return err('Date, heure, couverts et nom obligatoires');
        const start = toMin(body.time); const day = dayInfo(cfg, date) || cfg.days[5];
        const dur = Number(body.duration) || durationFor(cfg, day, start);
        const code = rnd(6).toUpperCase(), token = rnd(20);
        const others = await activeResas(env, date);
        const over = !fits(loadMap(others, zone), start, dur, party, cfg.capacity?.[zone] || 0);
        await env.DB.prepare(
          'INSERT INTO reservations (code, token, date, start_min, duration, party, zone, name, email, phone, note, staff_note, source, status, table_ids, created_by, newsletter) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)'
        ).bind(code, token, date, start, dur, party, zone, clean(body.name, 80), clean(body.email, 120).toLowerCase(), clean(body.phone, 30), clean(body.note, 400), clean(body.staff_note, 400),
          ['phone', 'walkin', 'admin', 'web'].includes(body.source) ? body.source : 'phone', body.source === 'walkin' ? 'seated' : 'confirmed', JSON.stringify(body.table_ids || []), user, body.newsletter ? 1 : 0).run();
        const r = { code, token, date, start_min: start, duration: dur, party, zone, name: clean(body.name, 80), email: clean(body.email, 120).toLowerCase(), newsletter: body.newsletter ? 1 : 0 };
        if (body.sendMail && r.email) ctx.waitUntil(sendConfirmation(env, cfg, r));
        if (r.newsletter) ctx.waitUntil(addToNewsletter(env, r));
        return json({ ok: true, code, overbooked: over });
      }
      if ((m = sub.match(/^reservations\/(\d+)$/)) && method === 'PATCH') {
        const r = await env.DB.prepare('SELECT * FROM reservations WHERE id = ?').bind(Number(m[1])).first();
        if (!r) return err('Introuvable', 404);
        const upd = {};
        if (body.status && ['confirmed', 'seated', 'done', 'noshow', 'cancelled'].includes(body.status)) upd.status = body.status;
        if (Array.isArray(body.table_ids)) upd.table_ids = JSON.stringify(body.table_ids.map(String).slice(0, 10));
        if (body.time) { upd.start_min = toMin(body.time); if (!body.duration) upd.duration = durationFor(cfg, dayInfo(cfg, body.date || r.date) || cfg.days[5], upd.start_min); }
        if (body.date && isDate(body.date)) upd.date = body.date;
        if (body.party) upd.party = Math.max(1, Number(body.party));
        if (body.duration) upd.duration = Math.max(15, Number(body.duration));
        if (body.zone && ['salle', 'terrasse'].includes(body.zone)) upd.zone = body.zone;
        for (const k of ['name', 'email', 'phone', 'note', 'staff_note']) if (k in body) upd[k] = clean(body[k], 400);
        const keys = Object.keys(upd);
        if (!keys.length) return err('Rien à modifier');
        await env.DB.prepare(`UPDATE reservations SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = datetime('now') WHERE id = ?`).bind(...keys.map((k) => upd[k]), r.id).run();
        return json({ ok: true });
      }
      if ((m = sub.match(/^reservations\/(\d+)$/)) && method === 'DELETE') {
        const r = await env.DB.prepare('SELECT status FROM reservations WHERE id = ?').bind(Number(m[1])).first();
        if (!r) return err('Introuvable', 404);
        if (r.status !== 'cancelled') return err('Annulez d’abord la réservation');
        await env.DB.prepare('DELETE FROM reservations WHERE id = ?').bind(Number(m[1])).run();
        return json({ ok: true });
      }
      if (sub === 'settings' && method === 'GET') return json(cfg);
      if (sub === 'settings' && method === 'PUT') {
        const next = { ...cfg, ...body };
        await env.DB.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind('config', JSON.stringify(next)).run();
        return json({ ok: true });
      }
      if (sub === 'tables' && method === 'GET') return json((await env.DB.prepare('SELECT * FROM tables ORDER BY sort').all()).results);
      if (sub === 'tables' && method === 'PUT') {
        const list = Array.isArray(body) ? body : [];
        const stmts = [env.DB.prepare('DELETE FROM tables')];
        list.forEach((t, i) => stmts.push(env.DB.prepare('INSERT INTO tables (id,label,zone,seats,x,y,w,h,shape,rot,active,sort) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
          .bind(clean(t.id, 20), clean(t.label || t.id, 30), ['salle', 'terrasse', 'comptoir'].includes(t.zone) ? t.zone : 'salle', Number(t.seats) || 2, Number(t.x) || 0, Number(t.y) || 0, Number(t.w) || 60, Number(t.h) || 60, t.shape === 'round' ? 'round' : 'rect', Number(t.rot) || 0, t.active === 0 ? 0 : 1, i)));
        await env.DB.batch(stmts);
        return json({ ok: true });
      }
      if (sub === 'clients.csv' && method === 'GET') {
        const { results } = await env.DB.prepare("SELECT name, email, phone, MAX(newsletter) AS newsletter, COUNT(*) AS visites, MAX(date) AS derniere FROM reservations WHERE email != '' AND status != 'cancelled' GROUP BY email ORDER BY derniere DESC").all();
        const csv = ['nom;email;telephone;newsletter;reservations;derniere'].concat(results.map((r) => [r.name, r.email, r.phone, r.newsletter, r.visites, r.derniere].map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`).join(';'))).join('\n');
        return new Response('﻿' + csv, { headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="oli-clients.csv"' } });
      }
    }
    return err('Not found', 404);
  } catch (e) {
    return err('Erreur serveur : ' + (e && e.message), 500);
  }
}
