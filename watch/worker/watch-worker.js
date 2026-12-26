// Price Watch worker (Cloudflare Workers, free plan). One worker, two jobs:
//  1. /?url=...  price proxy for the app (Yahoo Finance only)
//  2. every 2 hours (Cron Trigger) compare prices with your triggers and send a push notification
//
// Needs, in the Cloudflare dashboard:
//  - KV namespace binding named  DB
//  - Secret named                ACCESS_KEY   (the app generates it)
//  - Cron Trigger                0 */2 * * *
// Stored in KV: symbols, trigger prices and push subscriptions. Notes are stored only if you allow it in
// the app. Never quantities, costs or your passphrase.

const ALLOWED_ORIGINS = ['https://dopardaxx.github.io', 'http://localhost:8000'];
const ALLOWED_HOSTS = ['query1.finance.yahoo.com', 'query2.finance.yahoo.com'];
const ALLOWED_PATHS = [/^\/v8\/finance\/chart\//, /^\/v7\/finance\/spark$/, /^\/v1\/finance\/search$/];
const YH = 'https://query1.finance.yahoo.com';
const REARM = 0.01; // after firing, the price must leave the trigger by 1% before it can fire again
const LABEL = { buy: '🟢 Buy', sell: '🔴 Sell', observe: '🟡 Observe' };

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const okOrigin = ALLOWED_ORIGINS.includes(origin);
    const cors = {
      'Access-Control-Allow-Origin': okOrigin ? origin : ALLOWED_ORIGINS[0],
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type',
      'Vary': 'Origin',
    };
    if (request.method === 'OPTIONS') return new Response(null, { status: okOrigin ? 204 : 403, headers: cors });
    if (origin && !okOrigin) return new Response('origin not allowed', { status: 403, headers: cors });
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
      if (!env.DB) return json({ error: 'ยังไม่ได้ผูก KV ชื่อ DB' }, 500);
      if (!env.ACCESS_KEY) return json({ error: 'ยังไม่ได้ใส่ Secret ชื่อ ACCESS_KEY' }, 500);
      if (!(await sameKey(request.headers.get('Authorization') || '', 'Bearer ' + env.ACCESS_KEY.trim()))) return json({ error: 'ACCESS_KEY ไม่ตรงกับในแอป' }, 401);
      try { return await api(request, url.pathname, env, json); }
      catch (e) { return json({ error: String(e.message || e) }, 500); }
    }
    if (request.method !== 'GET') return new Response('method not allowed', { status: 405, headers: cors });
    return proxy(url, cors);
  },
  async scheduled(event, env, ctx) { ctx.waitUntil(check(env)); },
};

async function sameKey(a, b) { // compare digests, so timing says nothing about the key
  const h = async s => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
  const [x, y] = await Promise.all([h(a), h(b)]);
  return x.reduce((d, v, i) => d | (v ^ y[i]), 0) === 0;
}

async function proxy(url, cors) {
  let t;
  try { t = new URL(url.searchParams.get('url')); }
  catch { return new Response('Price Watch worker is running.', { status: 400, headers: cors }); }
  if (t.protocol !== 'https:' || !ALLOWED_HOSTS.includes(t.hostname) || !ALLOWED_PATHS.some(re => re.test(t.pathname))) {
    return new Response('not allowed', { status: 403, headers: cors });
  }
  const up = await yahoo(t.toString());
  return new Response(up.body, { status: up.status, headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
}
const yahoo = u => fetch(u, { headers: { 'User-Agent': 'Mozilla/5.0', 'Accept': 'application/json' } });

// ---------- api used by the app ----------
async function api(request, path, env, json) {
  const body = request.method === 'POST' ? await request.json() : {};
  const get = k => env.DB.get(k, 'json');
  if (path === '/api/status') {
    const [last, subs, watch] = await Promise.all([get('last'), get('subs'), get('watch')]);
    return json({ ok: true, last, devices: (subs || []).length, items: watch ? watch.items.length : 0 });
  }
  if (path === '/api/key') return json({ key: (await vapid(env)).pub });
  if (request.method !== 'POST') return json({ error: 'not found' }, 404);
  if (path === '/api/watch') {
    const cur = await get('watch');
    if (cur && cur.updated > (body.updated || 0)) return json({ ok: true, skipped: true }); // an older device must not undo newer edits
    const items = (Array.isArray(body.items) ? body.items : []).slice(0, 300).map(cleanItem).filter(Boolean);
    await env.DB.put('watch', JSON.stringify({ updated: Number(body.updated) || 0, items }));
    return json({ ok: true, items: items.length });
  }
  if (path === '/api/subscribe' || path === '/api/unsubscribe') {
    const s = body.sub || {};
    let subs = ((await get('subs')) || []).filter(x => x.endpoint !== s.endpoint);
    if (path === '/api/subscribe') {
      if (!/^https:\/\//.test(s.endpoint || '') || !s.keys || !s.keys.p256dh || !s.keys.auth) return json({ error: 'subscription ไม่ถูกต้อง' }, 400);
      subs = [...subs, { endpoint: s.endpoint, keys: { p256dh: s.keys.p256dh, auth: s.keys.auth } }].slice(-8);
    }
    await env.DB.put('subs', JSON.stringify(subs));
    return json({ ok: true, devices: subs.length });
  }
  if (path === '/api/test') {
    const r = await notify(env, { title: 'Price Watch', body: 'แจ้งเตือนใช้งานได้แล้ว', tag: 'test' });
    return json({ ok: r.sent > 0, ...r });
  }
  if (path === '/api/check') return json(await check(env));
  return json({ error: 'not found' }, 404);
}
function cleanItem(i) {
  const symbol = String((i && i.symbol) || '').toUpperCase().slice(0, 30);
  const triggers = (Array.isArray(i && i.triggers) ? i.triggers : []).slice(0, 20).filter(t => LABEL[t.action] && (t.op === '<=' || t.op === '>=') && Number(t.price) > 0)
    .map(t => ({ id: String(t.id).slice(0, 40), action: t.action, op: t.op, price: Number(t.price), ...(t.look ? { look: String(t.look).slice(0, 300) } : {}) }));
  return symbol && triggers.length ? { symbol, label: String(i.label || symbol).slice(0, 40), triggers } : null;
}

// ---------- the 2-hourly check ----------
export async function check(env) {
  const [watch, oldState, subs] = await Promise.all([env.DB.get('watch', 'json'), env.DB.get('state', 'json'), env.DB.get('subs', 'json')]);
  const items = (watch && watch.items) || [];
  const last = { at: Date.now(), checked: 0, fired: 0, failed: [] };
  if (items.length && subs && subs.length) {
    const prices = await fetchPrices([...new Set(items.map(i => i.symbol))]);
    const { state, fire } = evaluate(items, prices, oldState || {});
    last.checked = items.filter(i => prices[i.symbol]).length;
    last.failed = items.filter(i => !prices[i.symbol]).map(i => i.symbol).slice(0, 30);
    // group into few messages: free plan allows 50 outgoing requests per run
    const msgs = fire.length <= 3 ? fire.map(oneMessage) : [manyMessage(fire)];
    const failedKeys = new Set();
    for (const m of msgs) {
      const r = await notify(env, m.payload);
      if (r.sent) last.fired += m.keys.length; else m.keys.forEach(k => failedKeys.add(k));
      if (r.error) last.error = r.error;
    }
    failedKeys.forEach(k => { delete state[k]; }); // nobody got it: try again next round
    if (JSON.stringify(state) !== JSON.stringify(oldState || {})) await env.DB.put('state', JSON.stringify(state));
  }
  await env.DB.put('last', JSON.stringify(last));
  return last;
}

// state holds the triggers that already fired; pure function so it can be tested
export function evaluate(items, prices, old) {
  const state = {}, fire = [];
  for (const i of items) for (const t of i.triggers) {
    const key = `${t.id}|${t.op}${t.price}`; // changing the price re-arms the trigger
    const q = prices[i.symbol];
    if (!q) { if (old[key]) state[key] = old[key]; continue; }
    const hit = t.op === '<=' ? q.price <= t.price : q.price >= t.price;
    const near = t.op === '<=' ? q.price <= t.price * (1 + REARM) : q.price >= t.price * (1 - REARM);
    if (old[key] && near) state[key] = old[key];
    else if (hit) { state[key] = Date.now(); fire.push({ key, i, t, q }); }
  }
  return { state, fire };
}
const fmt = n => n.toLocaleString('en-US', { maximumFractionDigits: n < 10 ? 4 : 2 });
const oneMessage = f => ({ keys: [f.key], payload: {
  title: `${LABEL[f.t.action]} · ${f.i.label}`,
  body: `ราคา ${fmt(f.q.price)} ${f.q.currency} ถึงเป้า ${f.t.op === '<=' ? '≤' : '≥'} ${fmt(f.t.price)}\n${f.t.look ? f.t.look + '\n' : ''}เช็ก thesis ใน deep dive ก่อนตัดสินใจ`,
  tag: f.key, symbol: f.i.symbol } });
const manyMessage = fire => ({ keys: fire.map(f => f.key), payload: {
  title: `ถึงเป้า ${fire.length} รายการ`,
  body: fire.slice(0, 8).map(f => `${LABEL[f.t.action]} ${f.i.label} ${fmt(f.q.price)}`).join('\n') + (fire.length > 8 ? `\nและอีก ${fire.length - 8} รายการ` : ''),
  tag: 'many' } });

async function fetchPrices(symbols) {
  const need = new Set(symbols.filter(s => !s.startsWith('THGOLD-')));
  if (symbols.some(s => s.startsWith('THGOLD-'))) { need.add('GC=F'); need.add('USDTHB=X'); }
  const out = {}, list = [...need];
  const add = (s, m) => { if (m && typeof m.regularMarketPrice === 'number') out[s] = { price: m.regularMarketPrice, currency: m.currency || '' }; };
  for (let i = 0; i < list.length; i += 20) {
    try {
      const r = await yahoo(`${YH}/v7/finance/spark?symbols=${encodeURIComponent(list.slice(i, i + 20).join(','))}&range=1d&interval=1d`);
      const d = await r.json();
      ((d.spark && d.spark.result) || []).forEach(x => add(x.symbol, x.response && x.response[0] && x.response[0].meta));
    } catch { /* retried one by one below */ }
  }
  for (const s of list.filter(x => !out[x]).slice(0, 15)) {
    try {
      const d = await (await yahoo(`${YH}/v8/finance/chart/${encodeURIComponent(s)}?range=1d&interval=1d`)).json();
      add(s, d.chart.result[0].meta);
    } catch { /* reported as failed */ }
  }
  const g = out['GC=F'], fx = out['USDTHB=X'];
  if (g && fx) { // same estimate as the app: 15.244 g per baht-weight, 96.5%
    const bar = g.price * fx.price / 31.1035 * 15.244 * 0.965, r50 = x => Math.round(x / 50) * 50;
    out['THGOLD-BAR'] = { price: r50(bar), currency: 'THB' };
    out['THGOLD-JEWEL'] = { price: r50(bar * 0.98), currency: 'THB' };
  }
  return out;
}

// ---------- web push (RFC 8291 / 8292) ----------
const te = new TextEncoder();
const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const cat = (...a) => { const out = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let o = 0; a.forEach(x => { out.set(x, o); o += x.length; }); return out; };

async function vapid(env) {
  let v = await env.DB.get('vapid', 'json');
  if (!v) { // made once, on first use
    const k = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    v = { pub: b64u(await crypto.subtle.exportKey('raw', k.publicKey)), jwk: await crypto.subtle.exportKey('jwk', k.privateKey) };
    await env.DB.put('vapid', JSON.stringify(v));
  }
  return v;
}
async function vapidHeader(v, endpoint) {
  const key = await crypto.subtle.importKey('jwk', v.jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const part = o => b64u(te.encode(JSON.stringify(o)));
  const data = part({ typ: 'JWT', alg: 'ES256' }) + '.' + part({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 43200, sub: ALLOWED_ORIGINS[0] });
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, te.encode(data));
  return `vapid t=${data}.${b64u(sig)}, k=${v.pub}`;
}
export async function encrypt(sub, text) {
  const ua = unb64u(sub.keys.p256dh), auth = unb64u(sub.keys.auth);
  const eph = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const as = new Uint8Array(await crypto.subtle.exportKey('raw', eph.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', ua, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, eph.privateKey, 256));
  const hkdf = async (ikm, salt, info, len) => new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt, info }, await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']), len * 8));
  const ikm = await hkdf(shared, auth, cat(te.encode('WebPush: info\0'), ua, as), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(ikm, salt, te.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(ikm, salt, te.encode('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, cat(te.encode(text), new Uint8Array([2]))));
  return cat(salt, new Uint8Array([0, 0, 16, 0, as.length]), as, ct); // record size 4096
}
async function notify(env, payload) {
  const subs = (await env.DB.get('subs', 'json')) || [];
  const v = await vapid(env);
  let sent = 0, error = '';
  const gone = [];
  await Promise.all(subs.map(async s => {
    try {
      const r = await fetch(s.endpoint, { method: 'POST', body: await encrypt(s, JSON.stringify(payload)),
        headers: { Authorization: await vapidHeader(v, s.endpoint), 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '86400', Urgency: 'high' } });
      if (r.ok) sent++;
      else if (r.status === 404 || r.status === 410) gone.push(s.endpoint); // app removed or permission revoked
      else error = `push ${r.status}`;
    } catch (e) { error = String(e.message || e); }
  }));
  if (gone.length) await env.DB.put('subs', JSON.stringify(subs.filter(s => !gone.includes(s.endpoint))));
  return { sent, devices: subs.length - gone.length, ...(error ? { error } : {}) };
}
