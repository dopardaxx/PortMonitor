// node watch/test/worker.test.mjs   (no dependencies)
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const src = readFileSync(new URL('../worker/watch-worker.js', import.meta.url), 'utf8');
const { default: worker, check, evaluate, encrypt } = await import('data:text/javascript;base64,' + Buffer.from(src).toString('base64'));

const kv = new Map();
const env = { ACCESS_KEY: 'k1', DB: { get: async k => (kv.has(k) ? JSON.parse(kv.get(k)) : null), put: async (k, v) => { kv.set(k, v); } } };
const prices = { 'NVDA': 100, 'GC=F': 4000, 'USDTHB=X': 32 };
const sent = []; let pushStatus = 201;
globalThis.fetch = async (u, o) => {
  if (String(u).startsWith('https://push.example')) { sent.push(o); return new Response(null, { status: pushStatus }); }
  const syms = new URL(u).searchParams.get('symbols').split(',');
  return Response.json({ spark: { result: syms.filter(s => prices[s]).map(s => ({ symbol: s, response: [{ meta: { regularMarketPrice: prices[s], currency: 'USD' } }] })) } });
};
const call = (path, body, key = 'k1', origin = 'https://dopardaxx.github.io') => worker.fetch(new Request('https://w.workers.dev/api/' + path, { method: body ? 'POST' : 'GET', body: body && JSON.stringify(body), headers: { Origin: origin, Authorization: 'Bearer ' + key } }), env);

assert.equal((await call('status', null, 'wrong')).status, 401);
assert.equal((await call('status', null, 'k1', 'https://evil.example')).status, 403);
assert.equal((await worker.fetch(new Request('https://w.workers.dev/?url=https://evil.example/'), env)).status, 403);

const ua = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
const b64u = b => Buffer.from(b).toString('base64url');
const sub = { endpoint: 'https://push.example/1', keys: { p256dh: b64u(await crypto.subtle.exportKey('raw', ua.publicKey)), auth: b64u(crypto.getRandomValues(new Uint8Array(16))) } };
assert.equal((await (await call('subscribe', { sub })).json()).devices, 1);
const items = [{ symbol: 'NVDA', triggers: [{ id: 'a', action: 'buy', op: '<=', price: 90 }, { id: 'b', action: 'sell', op: '>=', price: 120 }] }];
await call('watch', { updated: 5, items });
assert.equal((await (await call('watch', { updated: 4, items: [] })).json()).skipped, true);

assert.equal((await check(env)).fired, 0);
prices.NVDA = 90; assert.equal((await check(env)).fired, 1);          // reaches the price exactly
assert.equal((await check(env)).fired, 0);                            // no repeat
prices.NVDA = 90.5; await check(env); prices.NVDA = 89; assert.equal((await check(env)).fired, 0); // wobble
prices.NVDA = 95; await check(env); prices.NVDA = 89; assert.equal((await check(env)).fired, 1);   // left, came back
prices.NVDA = 130; pushStatus = 500; assert.equal((await check(env)).fired, 0);
pushStatus = 201; assert.equal((await check(env)).fired, 1);          // failed delivery is retried
assert.match(sent.at(-1).headers.Authorization, /^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=[\w-]+$/);

await call('watch', { updated: 6, items: [{ symbol: 'THGOLD-BAR', triggers: [{ id: 'g', action: 'observe', op: '>=', price: 1000 }] }] });
assert.equal((await check(env)).fired, 1);
const old = { 'a|<=90': 1 };
assert.deepEqual(evaluate(items, {}, old).state, old);                // a failed price must not re-arm
pushStatus = 410; await call('test', {}); assert.equal(JSON.parse(kv.get('subs')).length, 0);
export { encrypt };
console.log('worker ok');
