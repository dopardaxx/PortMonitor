// Personal price proxy for Port Monitor (Cloudflare Workers, free plan).
// Yahoo Finance doesn't allow browsers to call it directly (CORS), so the app asks this worker instead.
// Locked down: only Yahoo Finance price/search endpoints, and only your own web app may call it.
//
// Usage from the app: https://<your-worker>.workers.dev/?url=<encoded yahoo url>

const ALLOWED_ORIGINS = [
  'https://dopardaxx.github.io', // your Port Monitor site
  'http://localhost:8000',       // local testing
];
const ALLOWED_HOSTS = ['query1.finance.yahoo.com', 'query2.finance.yahoo.com'];
const ALLOWED_PATHS = [/^\/v8\/finance\/chart\//, /^\/v7\/finance\/spark$/, /^\/v1\/finance\/search$/];

export default {
  async fetch(request) {
    const origin = request.headers.get('Origin') || '';
    const okOrigin = ALLOWED_ORIGINS.includes(origin);
    const cors = {
      'Access-Control-Allow-Origin': okOrigin ? origin : ALLOWED_ORIGINS[0],
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Vary': 'Origin',
    };
    if (request.method === 'OPTIONS') return new Response(null, { status: okOrigin ? 204 : 403, headers: cors });
    if (request.method !== 'GET') return new Response('method not allowed', { status: 405, headers: cors });
    // browsers always send Origin on cross-site fetch; block other websites from using your worker
    if (origin && !okOrigin) return new Response('origin not allowed', { status: 403, headers: cors });

    let t;
    try { t = new URL(new URL(request.url).searchParams.get('url')); }
    catch { return new Response('Port Monitor proxy is running. Missing ?url=', { status: 400, headers: cors }); }
    if (t.protocol !== 'https:' || !ALLOWED_HOSTS.includes(t.hostname) || !ALLOWED_PATHS.some(re => re.test(t.pathname))) {
      return new Response('not allowed', { status: 403, headers: cors });
    }

    const upstream = await fetch(t.toString(), {
      headers: { 'User-Agent': 'Mozilla/5.0', 'Accept': 'application/json' },
    });
    const res = new Response(upstream.body, { status: upstream.status, headers: { 'Content-Type': 'application/json; charset=utf-8' } });
    Object.entries(cors).forEach(([k, v]) => res.headers.set(k, v));
    res.headers.set('Cache-Control', 'no-store');
    return res;
  },
};
