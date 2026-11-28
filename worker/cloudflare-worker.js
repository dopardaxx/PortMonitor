// Personal CORS proxy for Port Monitor (Cloudflare Workers, free plan).
// Only forwards requests to Yahoo Finance hosts, so it can't be abused as an open proxy.
// Usage from the app: https://<your-worker>.workers.dev/?url=<encoded yahoo url>
const ALLOWED_HOSTS = ['query1.finance.yahoo.com', 'query2.finance.yahoo.com'];

export default {
  async fetch(request) {
    const cors = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
    };
    if (request.method === 'OPTIONS') return new Response(null, { headers: cors });

    const target = new URL(request.url).searchParams.get('url');
    let t;
    try { t = new URL(target); } catch { return new Response('missing ?url=', { status: 400, headers: cors }); }
    if (t.protocol !== 'https:' || !ALLOWED_HOSTS.includes(t.hostname)) {
      return new Response('host not allowed', { status: 403, headers: cors });
    }

    const upstream = await fetch(t.toString(), {
      headers: { 'User-Agent': 'Mozilla/5.0', 'Accept': 'application/json' },
      cf: { cacheTtl: 5 },
    });
    const res = new Response(upstream.body, upstream);
    Object.entries(cors).forEach(([k, v]) => res.headers.set(k, v));
    res.headers.set('Cache-Control', 'no-store');
    return res;
  },
};
