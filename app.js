/* Port Monitor — realtime portfolio tracker (prices from Yahoo Finance).
   Plain JS, no build step. All portfolio data stays in this browser's localStorage. */
'use strict';

// ---------- storage ----------
// Sensitive data lives in an encrypted vault (secure.js). Only harmless UI prefs are stored in plain text.
const UI_KEY = 'portmonitor.ui.v1';

const DEFAULT_STATE = {
  holdings: [],
  settings: { base: 'THB', refreshSec: 86400, sv: 2, proxy: '', autoLockMin: 5,
    gh: { repo: '', token: '', path: 'portfolio.enc.json' } },
  colors: { assetClass: {}, bucket: {} },
  updated: 0,
};
const DEFAULT_UI = { dim: 'assetClass', groupBy: 'none', sortBy: 'value', port: 'all', perfRange: '1Y', perfHide: [] };
const DEFAULT_PORTS = [{ id: 'main', name: 'พอร์ตหลัก' }];
// set when someone opens a shared link: read-only view, nothing is saved
let viewer = null;

function loadPlain(key, fallback) {
  try { const raw = localStorage.getItem(key); return raw ? JSON.parse(raw) : fallback; } catch { return fallback; }
}
function savePlain(key, val) {
  try { localStorage.setItem(key, JSON.stringify(val)); } catch { /* private mode / quota */ }
}

const state = structuredClone(DEFAULT_STATE);
state.ui = { ...DEFAULT_UI, ...loadPlain(UI_KEY, {}) };
const persistUI = () => { if (!viewer) savePlain(UI_KEY, state.ui); };

function adoptData(d) {
  d = d || {};
  state.holdings = Array.isArray(d.holdings) ? d.holdings : [];
  state.portfolios = Array.isArray(d.portfolios) && d.portfolios.length ? d.portfolios : structuredClone(DEFAULT_PORTS);
  state.snaps = d.snaps && typeof d.snaps === 'object' ? d.snaps : {};
  fixPorts();
  const gh = { ...DEFAULT_STATE.settings.gh, ...((d.settings && d.settings.gh) || {}) };
  state.settings = { ...DEFAULT_STATE.settings, ...(d.settings || {}), gh };
  state.colors = { ...structuredClone(DEFAULT_STATE.colors), ...(d.colors || {}) };
  state.updated = d.updated || 0;
  // v2: default became "once a day"; move older installs that still had the old 30s default
  if (!state.settings.sv) { if (state.settings.refreshSec === 30) state.settings.refreshSec = 86400; state.settings.sv = 2; }
  // last prices are kept (encrypted, on this device only) so the app opens instantly without refetching
  if (d.quotes && typeof d.quotes === 'object') Object.assign(quotes, d.quotes);
  lastRefresh = d.lastRefresh || 0;
}
const vaultData = () => ({ holdings: state.holdings, portfolios: state.portfolios, snaps: state.snaps, settings: state.settings, colors: state.colors, updated: state.updated, quotes, lastRefresh });
// what goes to GitHub: never the token or repo settings
const sharedData = () => ({
  holdings: state.holdings, portfolios: state.portfolios, snaps: state.snaps, colors: state.colors, updated: state.updated,
  settings: { base: state.settings.base, refreshSec: state.settings.refreshSec, proxy: state.settings.proxy },
});

// every holding belongs to an existing portfolio
function fixPorts() {
  const ids = new Set(state.portfolios.map(p => p.id));
  state.holdings.forEach(h => { if (!ids.has(h.portfolioId)) h.portfolioId = state.portfolios[0].id; });
  if (state.ui.port !== 'all' && !ids.has(state.ui.port)) state.ui.port = 'all';
}
const portName = id => (state.portfolios.find(p => p.id === id) || {}).name || '';
const multiPort = () => state.portfolios.length > 1;

let saveTimer = null;
function saveLocal() {
  if (viewer) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => Secure.saveVault(vaultData()).catch(e => toast(e.message)), 250);
}
// a real data change: bump timestamp, save encrypted, push to GitHub
function persist() {
  if (viewer) return;
  state.updated = Date.now();
  saveLocal();
  schedulePush();
}

// quotes are public market data, kept in memory only
const quotes = {};
const persistQuotes = () => saveLocal();

// ---------- GitHub sync ----------
let remoteSha = null, pushTimer = null, syncing = false;
const sync = { status: 'off', at: 0, msg: '' };
const ghCfg = () => state.settings.gh;
const ghOn = () => GitHubSync.valid(ghCfg());

function schedulePush() {
  if (viewer || !ghOn()) return;
  clearTimeout(pushTimer);
  pushTimer = setTimeout(pushNow, 1500);
}
async function pushNow() {
  if (!ghOn()) return;
  if (syncing) { schedulePush(); return; }
  syncing = true; setSync('busy');
  try {
    const blob = await Secure.sealRemote(sharedData());
    remoteSha = await GitHubSync.push(ghCfg(), blob, remoteSha);
    setSync('ok');
  } catch (e) { setSync('err', e.message); }
  syncing = false;
}
// pull: adopt remote if newer, otherwise push local
async function pullNow(manual) {
  if (!ghOn() || syncing) return;
  syncing = true; setSync('busy');
  try {
    const r = await GitHubSync.pull(ghCfg());
    if (!r) { syncing = false; await pushNow(); if (manual) toast('สร้างไฟล์ข้อมูลบน GitHub แล้ว'); return; }
    remoteSha = r.sha;
    let data;
    try { data = await Secure.openRemote(r.blob); }
    catch {
      const other = prompt('ข้อมูลบน GitHub ถูกเข้ารหัสด้วยรหัสผ่านอื่น\nใส่รหัสผ่านที่ใช้บนเครื่องเดิม:');
      if (!other) throw new Error('ยังไม่ได้ซิงก์: รหัสผ่านไม่ตรงกัน');
      data = await Secure.openRemote(r.blob, other);
      if (confirm('ปลดล็อกได้แล้ว ต้องการเปลี่ยนรหัสผ่านของเครื่องนี้ให้ตรงกับเครื่องเดิมไหม?')) {
        await Secure.changePassphrase(other, vaultData());
      }
    }
    if (mergeSnaps(data.snaps)) { saveLocal(); if ((data.updated || 0) >= state.updated) schedulePush(); }
    if ((data.updated || 0) > state.updated) {
      state.holdings = data.holdings || [];
      if (Array.isArray(data.portfolios) && data.portfolios.length) state.portfolios = data.portfolios;
      fixPorts();
      state.colors = { ...state.colors, ...(data.colors || {}) };
      Object.assign(state.settings, data.settings || {});
      state.updated = data.updated;
      saveLocal(); fillSettings(); schedule(); render(); refresh(false);
      if (manual || state.holdings.length) toast('โหลดข้อมูลล่าสุดจาก GitHub แล้ว');
      setSync('ok');
    } else if ((data.updated || 0) < state.updated) {
      syncing = false; await pushNow(); return;
    } else setSync('ok');
  } catch (e) { setSync('err', e.message); if (manual) toast(e.message); }
  syncing = false;
}
function setSync(status, msg = '') {
  sync.status = status; sync.msg = msg;
  if (status === 'ok') sync.at = Date.now();
  const el = $('#syncBadge');
  if (el) {
    el.hidden = !ghOn();
    el.className = 'sync ' + status;
    el.title = status === 'err' ? 'ซิงก์ไม่สำเร็จ: ' + msg : status === 'busy' ? 'กำลังซิงก์' : 'ซิงก์กับ GitHub แล้ว';
  }
  const t = $('#syncText');
  if (t) t.textContent = !ghOn() ? 'ยังไม่ได้เชื่อมต่อ'
    : status === 'busy' ? 'กำลังซิงก์…'
    : status === 'err' ? '⚠ ' + msg
    : sync.at ? 'ซิงก์ล่าสุด ' + new Date(sync.at).toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit' }) : 'เชื่อมต่อแล้ว';
}

// ---------- fetching (Yahoo + CORS proxies) ----------
const PROXIES = [
  { id: 'direct', wrap: u => u },
  { id: 'allorigins', wrap: u => 'https://api.allorigins.win/raw?url=' + encodeURIComponent(u) },
  { id: 'codetabs', wrap: u => 'https://api.codetabs.com/v1/proxy?quest=' + encodeURIComponent(u) },
];
let preferredProxy = null; // id of the last proxy that worked

function proxyChain() {
  const list = [];
  const custom = (state.settings.proxy || '').trim().replace(/\/+$/, '');
  if (custom) { list.push({ id: 'custom', wrap: u => custom + '/?url=' + encodeURIComponent(u) }); return list; }
  list.push(...PROXIES);
  if (preferredProxy) {
    const i = list.findIndex(p => p.id === preferredProxy);
    if (i > 0) list.unshift(...list.splice(i, 1));
  }
  return list;
}

async function fetchWithTimeout(url, ms) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try {
    const res = await fetch(url, { signal: ctl.signal, cache: 'no-store' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return await res.json();
  } finally { clearTimeout(t); }
}

async function yahooJSON(url) {
  let lastErr;
  for (const p of proxyChain()) {
    try {
      const data = await fetchWithTimeout(p.wrap(url), p.id === 'custom' ? 12000 : 7000);
      preferredProxy = p.id;
      return data;
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('fetch failed');
}

const YH = 'https://query1.finance.yahoo.com';

function metaToQuote(m, symbol) {
  const price = m && m.regularMarketPrice;
  if (typeof price !== 'number') throw new Error('ไม่มีราคา ' + symbol);
  const prev = m.chartPreviousClose ?? m.previousClose ?? price;
  return {
    price, prev,
    currency: m.currency || 'USD',
    name: m.longName || m.shortName || '',
    type: m.instrumentType || '',
    exch: m.exchangeName || '',
    time: (m.regularMarketTime || 0) * 1000,
    fetched: Date.now(),
  };
}

async function fetchQuote(symbol) {
  const url = `${YH}/v8/finance/chart/${encodeURIComponent(symbol)}?range=1d&interval=1d`;
  const data = await yahooJSON(url);
  const r = data && data.chart && data.chart.result && data.chart.result[0];
  if (!r || !r.meta) {
    const msg = data && data.chart && data.chart.error && data.chart.error.description;
    throw new Error(msg || 'ไม่พบสัญลักษณ์ ' + symbol);
  }
  return metaToQuote(r.meta, symbol);
}

// many symbols in one request (spark), so public proxies don't rate-limit us
async function fetchBatch(symbols) {
  const out = {};
  for (let i = 0; i < symbols.length; i += 20) {
    const chunk = symbols.slice(i, i + 20);
    try {
      const url = `${YH}/v7/finance/spark?symbols=${encodeURIComponent(chunk.join(','))}&range=1d&interval=1d`;
      const data = await yahooJSON(url);
      const list = (data && data.spark && data.spark.result) || [];
      list.forEach(r => {
        const m = r && r.response && r.response[0] && r.response[0].meta;
        try { if (m) out[r.symbol] = metaToQuote(m, r.symbol); } catch { /* fall back per symbol */ }
      });
    } catch { /* fall back per symbol */ }
  }
  return out;
}

async function searchSymbols(q) {
  const url = `${YH}/v1/finance/search?q=${encodeURIComponent(q)}&quotesCount=7&newsCount=0&listsCount=0`;
  const data = await yahooJSON(url);
  return (data.quotes || []).filter(x => x.symbol).map(x => ({
    symbol: x.symbol,
    name: x.longname || x.shortname || '',
    exch: x.exchDisp || x.exchange || '',
    type: x.quoteType || '',
  }));
}

async function pool(items, limit, fn) {
  const out = [];
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      try { out[idx] = { ok: true, value: await fn(items[idx]) }; }
      catch (e) { out[idx] = { ok: false, error: e }; }
    }
  });
  await Promise.all(workers);
  return out;
}

// Yahoo quotes some markets in minor units
const MINOR = { GBp: ['GBP', 0.01], GBX: ['GBP', 0.01], ZAc: ['ZAR', 0.01], ILA: ['ILS', 0.01] };
function normCurrency(cur) {
  if (MINOR[cur]) return { cur: MINOR[cur][0], factor: MINOR[cur][1] };
  return { cur: (cur || 'USD').toUpperCase(), factor: 1 };
}
const fxSymbol = (from, to) => `${from}${to}=X`;

// ---------- asset types & brokers ----------
// kind decides which form fields apply and how the price is found
const TYPES = {
  th_stock:      { label: 'หุ้นไทย',          cls: 'หุ้น',     kind: 'market', suffix: '.BK', ph: 'เช่น PTT, KBANK' },
  us_stock:      { label: 'หุ้น US',          cls: 'หุ้น',     kind: 'market', ph: 'เช่น AAPL, NVDA, VOO' },
  dr:            { label: 'DR',               cls: 'หุ้น',     kind: 'market', suffix: '.BK', ph: 'เช่น AAPL80 · ถ้า Yahoo ไม่มี ให้ใส่ราคาเอง' },
  th_fund:       { label: 'กองทุนไทย',        cls: 'กองทุน',   kind: 'nav', cur: 'THB' },
  fx_fund:       { label: 'กองทุนต่างประเทศ', cls: 'กองทุน',   kind: 'market', ph: 'สัญลักษณ์ Yahoo หรือเว้นว่างแล้วใส่ NAV เอง' },
  us_gold:       { label: 'ทอง US',           cls: 'ทองคำ',    kind: 'market', def: 'GC=F', ph: 'GC=F (ต่อออนซ์) หรือ GLD, IAU' },
  th_gold_bar:   { label: 'ทองแท่งไทย',       cls: 'ทองคำ',    kind: 'thgold', sym: 'THGOLD-BAR' },
  th_gold_jewel: { label: 'ทองรูปพรรณไทย',    cls: 'ทองคำ',    kind: 'thgold', sym: 'THGOLD-JEWEL' },
  cash_th:       { label: 'เงินสดไทย',        cls: 'เงินสด',   kind: 'cash', cur: 'THB' },
  cash_us:       { label: 'เงินสด US',        cls: 'เงินสด',   kind: 'cash', cur: 'USD' },
  house:         { label: 'บ้าน',             cls: 'อสังหาฯ',  kind: 'property' },
  condo:         { label: 'คอนโด',            cls: 'อสังหาฯ',  kind: 'property' },
  land:          { label: 'ที่ดิน',           cls: 'อสังหาฯ',  kind: 'property' },
  crypto:        { label: 'คริปโต',           cls: 'คริปโต',   kind: 'market', suffix: '-USD', def: 'BTC-USD', ph: 'เช่น BTC, ETH (ราคา USD) หรือ BTC-THB' },
  other:         { label: 'อื่นๆ',            cls: '',         kind: 'market', ph: 'สัญลักษณ์ Yahoo หรือเว้นว่างแล้วใส่ราคาเอง' },
};
const BROKERS = ['Dime', 'Webull', 'บัวหลวง', 'KKP', 'InnovestX', 'Bitkub', 'Binance Global', 'Binance TH', 'Muun', 'Wallet ส่วนตัว'];
const typeOf = h => TYPES[h.type] || null;
const isVirtual = s => /^THGOLD-/.test(s || '');

// Thai gold estimated from world gold (GC=F, USD/oz) x USDTHB.
// 1 baht-weight bar = 15.244 g, purity 96.5%. Jewellery buy-back ~2% below bar buy-back.
const OZ = 31.1035;
function computeThaiGold() {
  const g = quotes['GC=F'], fx = quotes['USDTHB=X'];
  if (!g || !fx) return;
  const per = (p, f) => p * f / OZ * 15.244 * 0.965;
  const r50 = x => Math.round(x / 50) * 50;
  const bar = per(g.price, fx.price), barPrev = per(g.prev, fx.prev);
  const base = { currency: 'THB', type: 'GOLD', exch: 'ประมาณการ', time: Date.now(), fetched: Date.now() };
  quotes['THGOLD-BAR'] = { ...base, price: r50(bar), prev: r50(barPrev), name: 'ทองแท่ง 96.5% (ประมาณจากราคาโลก)' };
  quotes['THGOLD-JEWEL'] = { ...base, price: r50(bar * 0.98), prev: r50(barPrev * 0.98), name: 'ทองรูปพรรณ 96.5% ราคารับซื้อ (ประมาณ)' };
}

// ---------- refresh ----------
let refreshing = false;
let lastRefresh = 0;
let lastError = '';
let lastFailed = [];

function holdingCurrency(h) {
  if (h.currency) return normCurrency(h.currency);
  const q = h.symbol && quotes[h.symbol];
  return normCurrency(q ? q.currency : state.settings.base);
}

async function refresh(manual) {
  if (refreshing) return;
  refreshing = true;
  setStatus('busy');
  const syms = [...new Set(state.holdings.filter(h => h.symbol && !isVirtual(h.symbol) && h.manualPrice == null).map(h => h.symbol))];
  if (state.holdings.some(h => isVirtual(h.symbol) && h.manualPrice == null)) {
    ['GC=F', 'USDTHB=X'].forEach(x => { if (!syms.includes(x)) syms.push(x); });
  }
  // also need currency for manual-priced holdings with a symbol but no explicit currency
  state.holdings.forEach(h => { if (h.symbol && !isVirtual(h.symbol) && h.manualPrice != null && !h.currency && !syms.includes(h.symbol)) syms.push(h.symbol); });

  let failed = [];
  const batch = await fetchBatch(syms);
  Object.assign(quotes, batch);
  const rest = syms.filter(x => !batch[x]);
  const res = await pool(rest, 2, fetchQuote);
  res.forEach((r, i) => { if (r.ok) quotes[rest[i]] = r.value; else failed.push(rest[i]); });
  computeThaiGold();

  // FX pairs to the base currency
  const base = state.settings.base;
  const curs = [...new Set(state.holdings.map(h => holdingCurrency(h).cur))].filter(c => c !== base);
  const fxSyms = curs.map(c => fxSymbol(c, base)).filter(x => !(quotes[x] && Date.now() - quotes[x].fetched < 5000));
  const fxBatch = fxSyms.length ? await fetchBatch(fxSyms) : {};
  Object.assign(quotes, fxBatch);
  const fxRest = fxSyms.filter(x => !fxBatch[x]);
  const fxRes = await pool(fxRest, 2, fetchQuote);
  fxRes.forEach((r, i) => { if (r.ok) quotes[fxRest[i]] = r.value; else failed.push(fxRest[i]); });

  refreshing = false;
  lastRefresh = Date.now();
  persistQuotes();
  const allFailed = syms.length + fxSyms.length > 0 && failed.length === syms.length + fxSyms.length;
  lastError = allFailed ? 'ดึงราคาไม่ได้' : (failed.length ? `ดึงไม่ได้ ${failed.length} ตัว` : '');
  setStatus(allFailed ? 'err' : 'live');
  lastFailed = failed;
  if (!allFailed) recordSnapshot();
  if (manual && failed.length) toast(allFailed ? 'ดึงราคาไม่ได้ ลองตั้ง Proxy ในหน้าตั้งค่า' : 'ดึงราคาไม่ได้: ' + failed.join(', '));
  render();
}

function setStatus(kind) {
  const dot = $('#statusDot'), txt = $('#statusText');
  dot.className = 'dot ' + (kind === 'busy' ? 'busy' : kind === 'err' ? 'err' : 'live');
  if (kind === 'busy') txt.textContent = 'กำลังอัปเดต…';
  else if (kind === 'err') txt.textContent = lastError || 'ออฟไลน์';
  else txt.textContent = (lastError ? lastError + ' · ' : '') + (lastRefresh ? 'ราคา ' + whenText(lastRefresh) : 'กดเพื่อดึงราคา') + ' ↻';
}
function whenText(t) {
  const d = new Date(t), now = new Date();
  const time = d.toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit' });
  if (d.toDateString() === now.toDateString()) return time;
  return d.toLocaleDateString('th-TH', { day: 'numeric', month: 'short' }) + ' ' + time;
}

let timer = null;
// refresh only when prices are older than the chosen interval (default: once a day)
const isStale = () => {
  const s = Number(state.settings.refreshSec) || 0;
  return s > 0 && Date.now() - lastRefresh >= s * 1000;
};
function schedule() {
  clearInterval(timer);
  timer = setInterval(() => { if (!document.hidden && state.holdings.length && isStale()) refresh(false); }, 15000);
}
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && Secure.isUnlocked() && state.holdings.length && isStale()) refresh(false);
});

// ---------- computation ----------
function fxRate(cur) {
  const base = state.settings.base;
  if (cur === base) return 1;
  const q = quotes[fxSymbol(cur, base)];
  return q ? q.price : null;
}

// lots of the same asset (same symbol, or same name when priced by hand) are one "position"
const lotKey = h => h.symbol ? 's:' + h.symbol : 'n:' + (h.name || '').trim().toLowerCase();
function avgCost(lots) {
  const qty = lots.reduce((a, h) => a + h.qty, 0);
  return { qty, avg: qty ? lots.reduce((a, h) => a + h.qty * h.cost, 0) / qty : null };
}
const visibleHoldings = () => state.ui.port === 'all' ? state.holdings : state.holdings.filter(h => h.portfolioId === state.ui.port);
function computeRows() {
  return visibleHoldings().map(h => {
    const q = h.symbol ? quotes[h.symbol] : null;
    const { cur, factor } = holdingCurrency(h);
    const manual = h.manualPrice != null;
    const price = manual ? h.manualPrice : (q ? q.price : null);
    const prev = manual ? price : (q ? q.prev : null);
    const rate = fxRate(cur);
    const ok = price != null && rate != null;
    const value = ok ? h.qty * price * factor * rate : null;
    const cost = rate != null ? h.qty * h.cost * factor * rate : null;
    const pnl = ok && cost != null ? value - cost : null;
    const pnlPct = pnl != null && cost ? pnl / Math.abs(cost) : null;
    const day = ok && prev != null ? h.qty * (price - prev) * factor * rate : null;
    const dayPct = ok && prev ? (price - prev) / prev : null;
    return {
      h, q, cur, price, value, cost, pnl, pnlPct, day, dayPct, ok, manual,
      name: (h.symbol && !isVirtual(h.symbol) ? h.name || (q && q.name) : (q && isVirtual(h.symbol) && !manual ? q.name : '')) || '',
      label: (h.symbol && !isVirtual(h.symbol) ? h.symbol.replace(/\.BK$/, '') : '') || h.name || (typeOf(h) ? typeOf(h).label : 'ไม่มีชื่อ'),
      assetClass: (typeOf(h) && typeOf(h).cls) || h.assetClass || 'ไม่ระบุ',
      type: typeOf(h) ? typeOf(h).label : (h.assetClass || 'ไม่ระบุ'),
      bucket: h.bucket || 'ไม่ระบุ',
      port: portName(h.portfolioId) || 'พอร์ต',
      get sym() { return this.label; },
      broker: h.broker || 'ถือเอง / ไม่ระบุ',
    };
  });
}

function totals(rows) {
  const ok = rows.filter(r => r.ok);
  const value = sum(ok, 'value'), cost = sum(ok, 'cost'), day = sum(ok, 'day');
  const pnl = value - cost;
  return { value, cost, pnl, pnlPct: cost ? pnl / Math.abs(cost) : 0, day, dayPct: value - day ? day / (value - day) : 0, missing: rows.length - ok.length };
}
const sum = (arr, k) => arr.reduce((a, r) => a + (r[k] || 0), 0);

function groupRows(rows, dim) {
  const map = new Map();
  rows.forEach(r => {
    const k = r[dim];
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(r);
  });
  return [...map.entries()].map(([name, rs]) => ({ name, rows: rs, ...totals(rs) }));
}

// categorical colors follow the entity: a category keeps its slot once assigned
function colorFor(dim, name) {
  const m = state.colors[dim] || (state.colors[dim] = {});
  if (m[name] == null) {
    const used = new Set(Object.values(m));
    let slot = -1;
    for (let i = 0; i < 8; i++) if (!used.has(i)) { slot = i; break; }
    m[name] = slot; // -1 → "other" gray
    saveLocal();
  }
  return m[name] >= 0 ? `var(--s${m[name] + 1})` : 'var(--other)';
}

// ---------- formatting ----------
const $ = s => document.querySelector(s);
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const SYM = { THB: '฿', USD: '$', EUR: '€', JPY: '¥', GBP: '£', CNY: '¥', SGD: 'S$', HKD: 'HK$' };

function money(v, cur = state.settings.base, opts = {}) {
  if (viewer && viewer.hide && !opts.price) return '';
  if (v == null || !isFinite(v)) return '—';
  const abs = Math.abs(v);
  const digits = opts.digits ?? (abs >= 10000 ? 0 : 2);
  const s = abs.toLocaleString('th-TH', { minimumFractionDigits: digits, maximumFractionDigits: digits });
  const sign = v < 0 ? '-' : (opts.signed && v > 0 ? '+' : '');
  return sign + (SYM[cur] || cur + ' ') + s;
}
function num(v) {
  if (v == null || !isFinite(v)) return '—';
  const abs = Math.abs(v);
  const d = abs >= 1 ? 2 : abs >= 0.01 ? 4 : 8;
  return v.toLocaleString('th-TH', { maximumFractionDigits: d });
}
function pct(v, signed = true) {
  if (v == null || !isFinite(v)) return '—';
  return (signed && v > 0 ? '+' : '') + (v * 100).toFixed(2) + '%';
}
const cls = v => (v > 0 ? 'up' : v < 0 ? 'down' : '');
const arrow = v => (v > 0 ? '▲ ' : v < 0 ? '▼ ' : '');

// ---------- rendering ----------
const DIM_LABEL = { assetClass: 'หมวด', type: 'ประเภท', bucket: 'Bucket', broker: 'โบรก', port: 'พอร์ต' };
function render() {
  renderPortBar();
  if ($('#view-perf').classList.contains('active')) renderPerf();
  const showPortDim = multiPort() && state.ui.port === 'all' && !viewer;
  document.querySelector('#breakdownSeg [data-dim=port]').hidden = !showPortDim;
  document.querySelector('#groupBy option[value=port]').hidden = !showPortDim;
  if (!showPortDim && state.ui.dim === 'port') state.ui.dim = 'assetClass';
  if (!showPortDim && state.ui.groupBy === 'port') { state.ui.groupBy = 'none'; $('#groupBy').value = 'none'; }
  document.querySelectorAll('#breakdownSeg button').forEach(x => x.classList.toggle('on', x.dataset.dim === state.ui.dim));
  const rows = computeRows();
  renderOverview(rows);
  renderHoldings(rows);
  renderDatalists();
}

function renderOverview(rows) {
  const t = totals(rows);
  $('#totalValue').textContent = viewer && viewer.hide ? 'ซ่อนมูลค่า' : rows.length ? money(t.value, undefined, { digits: 2 }) : money(0);
  $('#heroLabel').textContent = state.ui.port === 'all' ? (multiPort() ? 'มูลค่ารวมทุกพอร์ต' : 'มูลค่าพอร์ต') : 'มูลค่า ' + portName(state.ui.port);
  $('#dayChange').className = 'delta ' + cls(t.day);
  $('#dayChange').innerHTML = `${arrow(t.day)}${money(t.day, undefined, { signed: true })}<span class="pct">${pct(t.dayPct)}</span>`;
  $('#totalPnl').className = 'delta ' + cls(t.pnl);
  $('#totalPnl').innerHTML = `${arrow(t.pnl)}${money(t.pnl, undefined, { signed: true })}<span class="pct">${pct(t.pnlPct)}</span>`;
  $('#totalCost').textContent = money(t.cost);
  if (viewer && viewer.hide) {
    $('#dayChange').innerHTML = `${arrow(t.day)}${pct(t.dayPct)}`;
    $('#totalPnl').innerHTML = `${arrow(t.pnl)}${pct(t.pnlPct)}`;
  }

  const needProxy = !state.settings.proxy && lastFailed.length > 0;
  $('#proxyBanner').hidden = !needProxy;

  const bd = $('#breakdown');
  if (!rows.length) {
    bd.innerHTML = `<div class="empty"><b>ยังไม่มีรายการในพอร์ต</b><p>กดปุ่ม + เพื่อเพิ่มหุ้น กองทุน ทองคำ คริปโต หรือเงินสด</p>
      <button type="button" class="btn ghost" id="demoBtn">ลองใช้ข้อมูลตัวอย่าง</button></div>`;
    $('#demoBtn').onclick = loadDemo;
    $('#movers').innerHTML = '<p class="muted small">—</p>';
    return;
  }

  const dim = DIM_LABEL[state.ui.dim] ? state.ui.dim : 'assetClass';
  const groups = groupRows(rows, dim).sort((a, b) => b.value - a.value);
  const total = groups.reduce((a, g) => a + Math.max(g.value, 0), 0) || 1;
  const bar = groups.filter(g => g.value > 0).map((g, i) =>
    `<span data-i="${i}" style="flex:${g.value / total};background:${colorFor(dim, g.name)}" aria-label="${esc(g.name)} ${pct(g.value / total, false)}"></span>`).join('');
  const body = groups.map((g, i) => `
    <tr data-i="${i}">
      <td><span class="sw" style="background:${colorFor(dim, g.name)}"></span><span class="cat">${esc(g.name)}</span>
        <span class="sub" style="margin-left:18px">${pct(g.value / total, false)} · ${g.rows.length} รายการ${g.missing ? ` · รอราคา ${g.missing}` : ''}</span></td>
      <td>${money(g.value)}</td>
      <td class="${cls(g.pnl)}">${money(g.pnl, undefined, { signed: true })}<span class="sub ${cls(g.pnl)}">${pct(g.pnlPct)}</span></td>
    </tr>`).join('');
  bd.innerHTML = `<div class="sbar" role="img" aria-label="สัดส่วนตาม ${DIM_LABEL[dim]}">${bar}</div>
    <table class="bd"><thead><tr><th>${DIM_LABEL[dim]} · สัดส่วน</th><th>มูลค่า</th><th>P&amp;L</th></tr></thead><tbody>${body}</tbody></table>
    ${t.missing ? `<p class="muted small">* ยังไม่มีราคา ${t.missing} รายการ จึงยังไม่รวมในยอด</p>` : ''}`;
  wireBarHover(bd, groups, total);
  bd.querySelectorAll('tbody tr').forEach(tr => tr.onclick = () => {
    const g = groups[+tr.dataset.i];
    if (g.rows.length === 1 && !viewer) { openSheet(g.rows[0].h.id); return; }
    state.ui.groupBy = dim; persistUI(); $('#groupBy').value = dim;
    showView('holdings');
    const head = [...document.querySelectorAll('#holdings .group-head')].find(x => x.dataset.name === g.name);
    if (head) { head.scrollIntoView({ block: 'start' }); window.scrollBy(0, -70); head.classList.add('flash'); setTimeout(() => head.classList.remove('flash'), 1200); }
  });

  const ranked = rows.filter(r => r.dayPct != null && !r.manual).sort((a, b) => b.dayPct - a.dayPct);
  const pick = ranked.length <= 6 ? ranked : [...ranked.slice(0, 3), ...ranked.slice(-3)];
  $('#movers').innerHTML = pick.length ? pick.map(r => `
    <div class="mover"><span><b>${esc(r.label)}</b> <span class="muted small">${money(r.price, r.cur, { price: true })}</span></span>
    <span class="${cls(r.dayPct)}">${arrow(r.dayPct)}${pct(r.dayPct)}</span></div>`).join('')
    : '<p class="muted small">ยังไม่มีข้อมูลราคา</p>';
}

function wireBarHover(root, groups, total) {
  const tip = $('#tip');
  const rowsEls = root.querySelectorAll('tbody tr');
  const segs = root.querySelectorAll('.sbar span');
  const show = (i, x, y) => {
    const g = groups[i];
    tip.textContent = [g.name, pct(g.value / total, false), money(g.value)].filter(Boolean).join(' · ');
    tip.style.left = Math.min(Math.max(x, 90), innerWidth - 90) + 'px';
    tip.style.top = y + 'px';
    tip.hidden = false;
    segs.forEach(s => s.classList.toggle('dim', s.dataset.i !== String(i)));
    rowsEls.forEach(r => r.classList.toggle('hl', r.dataset.i === String(i)));
  };
  const hide = () => { tip.hidden = true; segs.forEach(s => s.classList.remove('dim')); rowsEls.forEach(r => r.classList.remove('hl')); };
  segs.forEach(s => {
    s.addEventListener('pointerenter', e => { const b = s.getBoundingClientRect(); show(+s.dataset.i, b.left + b.width / 2, b.top - 4); });
    s.addEventListener('pointerleave', hide);
    s.addEventListener('click', e => { e.stopPropagation(); const b = s.getBoundingClientRect(); show(+s.dataset.i, b.left + b.width / 2, b.top - 4); setTimeout(hide, 2200); });
  });
  rowsEls.forEach(r => {
    r.addEventListener('pointerenter', () => { const s = root.querySelector(`.sbar span[data-i="${r.dataset.i}"]`); if (s) { const b = s.getBoundingClientRect(); show(+r.dataset.i, b.left + b.width / 2, b.top - 4); } });
    r.addEventListener('pointerleave', hide);
  });
}

function renderHoldings(rows) {
  const el = $('#holdings');
  if (!rows.length) { el.innerHTML = '<div class="card empty"><b>ยังไม่มีรายการ</b><p>กดปุ่ม + มุมขวาล่างเพื่อเพิ่ม</p></div>'; return; }
  const { sortBy, groupBy } = state.ui;
  const sorters = {
    value: (a, b) => (b.value ?? -Infinity) - (a.value ?? -Infinity),
    pnl: (a, b) => (b.pnl ?? -Infinity) - (a.pnl ?? -Infinity),
    pnlPct: (a, b) => (b.pnlPct ?? -Infinity) - (a.pnlPct ?? -Infinity),
    dayPct: (a, b) => (b.dayPct ?? -Infinity) - (a.dayPct ?? -Infinity),
    symbol: (a, b) => a.label.localeCompare(b.label),
  };
  // items still waiting for a price go first, so they get noticed and fixed
  const hTotal = rows.reduce((a, r) => a + (r.ok ? Math.max(r.value, 0) : 0), 0) || 1;
  // combined position for assets held in several lots (any asset type)
  const lotsBy = {};
  rows.forEach(r => (lotsBy[lotKey(r.h)] = lotsBy[lotKey(r.h)] || []).push(r));
  const avgLine = r => {
    const lots = lotsBy[lotKey(r.h)], k = typeOf(r.h) ? typeOf(r.h).kind : 'market';
    if (groupBy === 'sym' || lots.length < 2 || k === 'property' || k === 'cash') return '';
    const { qty, avg } = avgCost(lots.map(x => x.h));
    const value = lots.reduce((a, x) => a + (x.value || 0), 0), cost = lots.reduce((a, x) => a + (x.cost || 0), 0);
    const p = cost ? (value - cost) / Math.abs(cost) : null;
    const held = viewer && viewer.hide ? '' : ` · รวม ${num(qty)}${k === 'thgold' ? ' บาท' : ''}`;
    return `<div class="avg-line">เฉลี่ยรวม ${lots.length} รายการ: ทุน <b>${money(avg, r.cur, { price: true })}</b>${held} · <span class="${cls(p)}">${pct(p)}</span></div>`;
  };
  const sorted = [...rows].sort((a, b) => (a.ok - b.ok) || (sorters[sortBy] || sorters.value)(a, b));
  const item = r => `
    <button type="button" class="item" data-id="${r.h.id}">
      <div class="sym">${esc(r.label)}<span class="tag">${esc(groupBy === 'type' ? r.broker : r.type)}</span>${r.h.broker && groupBy !== 'broker' && groupBy !== 'type' ? `<span class="tag">${esc(r.h.broker)}</span>` : ''}${r.manual && !(typeOf(r.h) && typeOf(r.h).kind === 'cash') ? '<span class="tag">ราคาเอง</span>' : ''}${!r.ok ? '<span class="tag warn">รอราคา</span>' : ''}</div>
      ${!r.ok && !r.manual ? '<span class="manual-cta" data-manual="1">ดึงราคาไม่ได้ · แตะเพื่อใส่ราคาเอง</span>' : ''}
      <div class="val">${viewer && viewer.hide ? (r.ok ? pct(r.value / hTotal, false) : '—') : money(r.value)}</div>
      <div class="nm">${esc(r.name)}</div>
      <div class="pnl ${cls(r.pnl)}">${arrow(r.pnl)}${money(r.pnl, undefined, { signed: true })} (${pct(r.pnlPct)})</div>
      <div class="meta"><span>${metaText(r)}</span>
        <span class="${cls(r.dayPct)}">${r.manual ? '' : 'วันนี้ ' + pct(r.dayPct)}</span></div>
      ${avgLine(r)}
    </button>`;

  if (groupBy === 'none') {
    el.innerHTML = `<div class="list">${sorted.map(item).join('')}</div>`;
  } else {
    const groups = groupRows(sorted, groupBy).sort((a, b) => b.value - a.value);
    const posLine = g => {
      if (groupBy !== 'sym') return '';
      const r0 = g.rows[0], k = typeOf(r0.h) ? typeOf(r0.h).kind : 'market';
      if (k === 'property') return '';
      const { qty, avg } = avgCost(g.rows.map(r => r.h));
      const unit = k === 'thgold' ? ' บาท' : '';
      const parts = [];
      if (!(viewer && viewer.hide)) parts.push(`รวม ${num(qty)}${unit}`);
      if (k !== 'cash') parts.push(`ต้นทุนเฉลี่ย <b>${money(avg, r0.cur, { price: true })}</b>`, `ราคา ${r0.price != null ? money(r0.price, r0.cur, { price: true }) : '—'}`);
      const pnl = viewer && viewer.hide ? '' : ` · <span class="${cls(g.pnl)}">${money(g.pnl, undefined, { signed: true })}</span>`;
      return `<div class="pos-line">${parts.join(' · ')}${g.rows.length > 1 ? ` · ${g.rows.length} รายการ` : ''}${pnl}</div>`;
    };
    el.innerHTML = groups.map(g => `
      <div class="group-head${groupBy === 'sym' ? ' pos' : ''}" data-name="${esc(g.name)}"><span>${groupBy === 'sym' ? '' : `<span class="sw" style="background:${colorFor(groupBy, g.name)}"></span>`}<b>${esc(g.name)}</b></span>
        <span>${viewer && viewer.hide ? pct(g.value / hTotal, false) : money(g.value)} · <span class="${cls(g.pnl)}">${pct(g.pnlPct)}</span></span>${posLine(g)}</div>
      <div class="list">${g.rows.map(item).join('')}</div>`).join('');
  }
  if (!viewer) el.querySelectorAll('.item').forEach(wireSwipe);
}

function metaText(r) {
  const k = typeOf(r.h) ? typeOf(r.h).kind : 'market';
  if (viewer && viewer.hide && (k === 'cash' || k === 'property')) return '';
  if (k === 'cash') return `${money(r.h.qty, r.cur)}`;
  if (k === 'property') return `ซื้อ ${money(r.h.cost, r.cur)} · ประเมิน ${money(r.price, r.cur)}`;
  const unit = k === 'thgold' ? ' บาท' : '';
  const price = r.price != null ? money(r.price, r.cur, { price: true }) : '—';
  if (viewer && viewer.hide) return `ราคา ${price} · ทุนเฉลี่ย ${money(r.h.cost, r.cur, { price: true })}`;
  return `${num(r.h.qty)}${unit} × ${price} · ทุน ${money(r.h.cost, r.cur)}`;
}
// tap = edit · swipe left = reveal delete (swipe far = delete now) · undo via toast
let openSwipe = null;
function closeSwipe() { if (openSwipe) { openSwipe.style.transform = ''; openSwipe.parentElement.classList.remove('open'); openSwipe = null; } }
function deleteHolding(id) {
  const h = state.holdings.find(x => x.id === id);
  if (!h) return;
  const snap = snapshot();
  state.holdings = state.holdings.filter(x => x.id !== id);
  openSwipe = null;
  persist(); render();
  toastUndo('ลบ ' + (h.name || (h.symbol || '').replace(/\.BK$/, '') || 'รายการ') + ' แล้ว', snap);
}
function wireSwipe(item) {
  const wrap = document.createElement('div');
  wrap.className = 'swipe';
  item.replaceWith(wrap);
  const del = document.createElement('button');
  del.type = 'button'; del.className = 'swipe-del'; del.textContent = 'ลบ';
  del.onclick = () => deleteHolding(item.dataset.id);
  wrap.append(del, item);
  let x0 = 0, y0 = 0, dx = 0, mode = null, base = 0;
  item.addEventListener('pointerdown', e => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    x0 = e.clientX; y0 = e.clientY; dx = 0; mode = null;
    base = openSwipe === item ? -88 : 0;
    if (openSwipe && openSwipe !== item) closeSwipe();
  });
  item.addEventListener('pointermove', e => {
    if (x0 === 0 && y0 === 0) return;
    const mx = e.clientX - x0, my = e.clientY - y0;
    if (!mode) { if (Math.abs(mx) > 8 && Math.abs(mx) > Math.abs(my)) { mode = 'swipe'; item.setPointerCapture(e.pointerId); } else if (Math.abs(my) > 8) mode = 'scroll'; }
    if (mode !== 'swipe') return;
    dx = Math.min(0, base + mx);
    item.style.transition = 'none';
    item.style.transform = `translateX(${dx}px)`;
    wrap.classList.toggle('open', dx < -20);
  });
  const end = () => {
    if (mode === 'swipe') {
      item.style.transition = '';
      const w = item.offsetWidth;
      if (dx < -w * 0.55) { item.style.transform = `translateX(${-w}px)`; setTimeout(() => deleteHolding(item.dataset.id), 160); }
      else if (dx < -50) { item.style.transform = 'translateX(-88px)'; openSwipe = item; wrap.classList.add('open'); }
      else { item.style.transform = ''; wrap.classList.remove('open'); if (openSwipe === item) openSwipe = null; }
    }
    x0 = y0 = 0;
  };
  item.addEventListener('pointerup', end);
  item.addEventListener('pointercancel', () => { mode = mode === 'swipe' ? 'swipe' : null; end(); });
  item.addEventListener('click', e => {
    if (mode === 'swipe') { e.preventDefault(); return; }
    if (openSwipe === item) { closeSwipe(); return; }
    openSheet(item.dataset.id, { focusManual: !!e.target.closest('[data-manual]') });
  });
}
document.addEventListener('pointerdown', e => { if (openSwipe && !e.target.closest('.swipe')) closeSwipe(); });

const DEFAULT_CLASSES = ['ตราสารหนี้', 'ประกัน', 'สหกรณ์', 'อื่นๆ'];
function renderDatalists() {
  const classes = new Set([...DEFAULT_CLASSES, ...state.holdings.map(h => h.assetClass).filter(Boolean)]);
  const buckets = new Set(['ระยะยาว', 'ปันผล', 'เก็งกำไร', 'เงินสำรอง', ...state.holdings.map(h => h.bucket).filter(Boolean)]);
  const brokers = new Set([...BROKERS, ...state.holdings.map(h => h.broker).filter(Boolean)]);
  $('#brokerList').innerHTML = [...brokers].map(c => `<option value="${esc(c)}">`).join('');
  $('#classList').innerHTML = [...classes].map(c => `<option value="${esc(c)}">`).join('');
  $('#bucketList').innerHTML = [...buckets].map(c => `<option value="${esc(c)}">`).join('');
}

// ---------- add / edit sheet ----------
let editingId = null;
const sheet = $('#sheet');

const KIND_UI = {
  market:   { show: ['Symbol', 'Qty', 'Cost', 'Manual', 'Currency'], name: 'ชื่อที่แสดง (ไม่บังคับ)',
              qty: 'จำนวน (หุ้น / หน่วย)', cost: 'ต้นทุนเฉลี่ย / หน่วย', manual: 'ราคาเอง (ไม่บังคับ · ว่าง = ดึงอัตโนมัติ)' },
  thgold:   { show: ['Qty', 'Cost', 'Manual'], name: 'ชื่อ (ไม่บังคับ)',
              qty: 'น้ำหนัก (บาททองคำ)', cost: 'ต้นทุน / บาททองคำ', manual: 'ราคารับซื้อเอง / บาท (ไม่บังคับ · ว่าง = ประมาณจากราคาโลก)' },
  nav:      { show: ['Qty', 'Cost', 'Manual', 'Currency'], name: 'ชื่อกองทุน เช่น K-USA-A(A)',
              qty: 'จำนวนหน่วยลงทุน', cost: 'NAV เฉลี่ยที่ซื้อ', manual: 'NAV ล่าสุด' },
  cash:     { show: ['Qty'], name: 'ชื่อ เช่น ออมทรัพย์ KKP (ไม่บังคับ)', qty: 'จำนวนเงิน' },
  property: { show: ['Cost', 'Manual', 'Currency'], name: 'ชื่อ เช่น คอนโดสุขุมวิท',
              cost: 'ราคาซื้อ (รวม)', manual: 'มูลค่าประเมินปัจจุบัน (รวม)' },
};
const FIELDS = ['Symbol', 'Qty', 'Cost', 'Manual', 'Currency', 'Class'];

function guessType(h) {
  if (h.type && TYPES[h.type]) return h.type;
  const s = h.symbol || '';
  if (s === 'THGOLD-BAR') return 'th_gold_bar';
  if (s === 'THGOLD-JEWEL') return 'th_gold_jewel';
  if (/^(GC|MGC)=F$/.test(s)) return 'us_gold';
  if (/-USD$/.test(s)) return 'crypto';
  if (/\d{2}\.BK$/.test(s)) return 'dr';
  if (/\.BK$/.test(s)) return 'th_stock';
  if (!s && h.manualPrice === 1 && h.cost === 1) return h.currency === 'USD' ? 'cash_us' : 'cash_th';
  return 'other';
}

function applyType(type, fresh) {
  const t = TYPES[type] || TYPES.other;
  const ui = KIND_UI[t.kind];
  FIELDS.forEach(f => { $('#w' + f).hidden = !(ui.show.includes(f) || (f === 'Class' && type === 'other')); });
  $('#lQty').textContent = ui.qty || '';
  $('#lCost').textContent = ui.cost || '';
  $('#lManual').textContent = ui.manual || '';
  $('#fName').placeholder = ui.name;
  $('#fSymbol').placeholder = t.ph || 'สัญลักษณ์ Yahoo';
  $('#fManual').required = t.kind === 'nav' || t.kind === 'property';
  if (fresh) {
    if (t.def && !$('#fSymbol').value) $('#fSymbol').value = t.def;
    if (!t.def && t.kind === 'market' && TYPES[type] !== TYPES.other) { /* keep what user typed */ }
    $('#fCurrency').value = t.kind === 'property' ? 'THB' : (t.cur || '');
  }
  if (t.kind === 'thgold') {
    const q = quotes[t.sym];
    $('#formPreview').textContent = q ? `ราคาประมาณ ${money(q.price, 'THB')} / บาท · ${q.name}` : 'ราคาประมาณจากราคาทองโลก × ค่าเงินบาท (อัปเดตหลังบันทึก)';
  } else if (fresh) $('#formPreview').textContent = '';
}

const USD_TYPES = ['us_stock', 'us_gold', 'crypto', 'fx_fund'];
function openSheet(id, opts = {}) {
  editingId = id || null;
  const h = id ? state.holdings.find(x => x.id === id) : null;
  const type = h ? guessType(h) : ($('#fType').dataset.last || 'th_stock');
  $('#sheetTitle').textContent = h ? 'แก้ไขรายการ' : 'เพิ่มรายการ';
  $('#fType').value = type;
  $('#fSymbol').value = h && !isVirtual(h.symbol) ? h.symbol || '' : '';
  $('#fName').value = h ? h.name || '' : '';
  $('#fQty').value = h ? (typeOf({ type }).kind === 'property' ? '' : h.qty) : '';
  $('#fCost').value = h ? h.cost : '';
  $('#fClass').value = h ? h.assetClass || '' : '';
  $('#fBucket').value = h ? h.bucket || '' : '';
  $('#fBroker').value = h ? h.broker || '' : '';
  $('#fPort').innerHTML = state.portfolios.map(p => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('');
  $('#fPort').value = h ? h.portfolioId : (state.ui.port !== 'all' ? state.ui.port : state.portfolios[0].id);
  $('#wPort').hidden = !multiPort();
  $('#fManual').value = h && h.manualPrice != null ? h.manualPrice : '';
  $('#deleteBtn').hidden = !h;
  $('#dupBtn').hidden = !h;
  $('#searchResults').innerHTML = '';
  applyType(type, !h);
  if (h) $('#fCurrency').value = h.currency || '';
  if (h && h.symbol && quotes[h.symbol] && !isVirtual(h.symbol)) $('#formPreview').textContent = previewText(quotes[h.symbol]);
  if (h) {
    const lots = state.holdings.filter(x => lotKey(x) === lotKey(h));
    if (lots.length > 1) {
      const { qty, avg } = avgCost(lots), cur = holdingCurrency(h).cur;
      $('#formPreview').textContent += (($('#formPreview').textContent ? ' · ' : '') + `ถือรวม ${lots.length} รายการ ${num(qty)} · ต้นทุนเฉลี่ยรวม ${money(avg, cur, { price: true })}`);
    }
  }
  $('#wManual').classList.remove('hl');
  sheet.showModal();
  if (h && opts.focusManual) {
    // no quote yet: guess the currency so the typed price converts correctly
    if (!h.currency && !quotes[h.symbol]) $('#fCurrency').value = USD_TYPES.includes(type) ? 'USD' : 'THB';
    $('#formPreview').textContent = `ดึงราคา ${h.symbol || h.name} ไม่ได้ · ใส่ราคาปัจจุบันเองได้ (ถ้าวันหลังอยากให้ดึงอัตโนมัติ ลบตัวเลขในช่องนี้ออก)`;
    $('#wManual').classList.add('hl');
    setTimeout(() => { $('#fManual').scrollIntoView({ block: 'center' }); $('#fManual').focus(); }, 60);
  }
}
function closeSheet() { sheet.close(); }
$('#closeSheet').onclick = closeSheet;
sheet.addEventListener('click', e => { if (e.target === sheet) closeSheet(); });
$('#fType').addEventListener('change', e => { $('#fType').dataset.last = e.target.value; applyType(e.target.value, true); });

const previewText = q => `ราคาล่าสุด ${num(q.price)} ${q.currency}${q.name ? ' · ' + q.name : ''}`;
function withSuffix(sym) {
  const t = TYPES[$('#fType').value];
  sym = sym.trim().toUpperCase();
  if (!sym || !t || !t.suffix || sym.includes('=')) return sym;
  if (t.suffix === '.BK' ? sym.includes('.') : sym.includes('-')) return sym;
  return sym + t.suffix;
}

let searchTimer = null, searchSeq = 0;
$('#fSymbol').addEventListener('input', e => {
  const q = e.target.value.trim();
  clearTimeout(searchTimer);
  if (q.length < 2) { $('#searchResults').innerHTML = ''; return; }
  searchTimer = setTimeout(async () => {
    const seq = ++searchSeq;
    try {
      const t = TYPES[$('#fType').value];
      let list = await searchSymbols(q);
      if (t && t.suffix) list = list.sort((a, b) => b.symbol.endsWith(t.suffix) - a.symbol.endsWith(t.suffix));
      if (seq !== searchSeq) return;
      $('#searchResults').innerHTML = list.map(x =>
        `<button type="button" data-s="${esc(x.symbol)}" data-n="${esc(x.name)}"><b>${esc(x.symbol)}</b><small>${esc(x.name)} · ${esc(x.exch)}</small></button>`).join('');
      $('#searchResults').querySelectorAll('button').forEach(b => b.onclick = () => pickSymbol(b.dataset.s, b.dataset.n));
    } catch { /* search is optional */ }
  }, 350);
});
$('#fSymbol').addEventListener('blur', () => setTimeout(() => {
  $('#searchResults').innerHTML = '';
  const s = withSuffix($('#fSymbol').value);
  if (s) { $('#fSymbol').value = s; checkSymbol(s); }
}, 200));

function pickSymbol(sym, name) {
  $('#fSymbol').value = sym;
  $('#searchResults').innerHTML = '';
  if (!$('#fName').value && name) $('#fName').placeholder = name;
  checkSymbol(sym);
  $('#fQty').focus();
}

async function checkSymbol(sym) {
  $('#formPreview').textContent = 'กำลังเช็กราคา…';
  try {
    const q = await fetchQuote(sym);
    quotes[sym] = q;
    $('#formPreview').textContent = previewText(q);
  } catch (e) {
    $('#formPreview').textContent = 'เช็กราคาไม่ได้ (' + e.message + ') · ยังบันทึกได้ หรือใส่ราคาเอง';
  }
}

$('#holdingForm').addEventListener('submit', e => {
  e.preventDefault();
  const type = $('#fType').value;
  const t = TYPES[type] || TYPES.other;
  const f = id => { const v = parseFloat($(id).value); return isFinite(v) ? v : null; };
  const name = $('#fName').value.trim();
  let symbol = '', qty = f('#fQty'), cost = f('#fCost'), manual = f('#fManual'), currency = $('#fCurrency').value;
  const need = (cond, msg) => { if (!cond) { toast(msg); throw 0; } };
  try {
    switch (t.kind) {
      case 'cash':
        need(qty != null, 'ใส่จำนวนเงิน');
        cost = 1; manual = 1; currency = t.cur; break;
      case 'property':
        need(cost != null && manual != null, 'ใส่ราคาซื้อและมูลค่าประเมิน');
        qty = 1; currency = currency || 'THB'; break;
      case 'nav':
        need(qty != null && cost != null && manual != null, 'ใส่จำนวนหน่วย NAV ที่ซื้อ และ NAV ล่าสุด');
        currency = currency || t.cur || 'THB'; break;
      case 'thgold':
        need(qty != null && cost != null, 'ใส่น้ำหนักและต้นทุน');
        symbol = t.sym; currency = 'THB'; break;
      default:
        symbol = withSuffix($('#fSymbol').value);
        need(qty != null && cost != null, 'ใส่จำนวนและต้นทุนให้ครบ');
        need(symbol || manual != null, 'ใส่สัญลักษณ์ หรือใส่ราคาเอง');
        need(symbol || name, 'ใส่ชื่อรายการ');
        if (!symbol) currency = currency || state.settings.base;
    }
  } catch { return; }
  const h = {
    id: editingId || (Date.now().toString(36) + Math.random().toString(36).slice(2, 6)),
    type, symbol, name, qty, cost,
    assetClass: t.cls || $('#fClass').value.trim(),
    bucket: $('#fBucket').value.trim(),
    broker: $('#fBroker').value.trim(),
    portfolioId: $('#fPort').value || state.portfolios[0].id,
    manualPrice: manual,
    currency,
  };
  const i = state.holdings.findIndex(x => x.id === h.id);
  const snap = snapshot();
  if (i >= 0) state.holdings[i] = h; else state.holdings.push(h);
  persist();
  closeSheet();
  render();
  refresh(false);
  toastUndo((i >= 0 ? 'แก้ไข ' : 'เพิ่ม ') + (h.name || h.symbol || TYPES[h.type].label) + ' แล้ว', snap);
});

$('#deleteBtn').onclick = () => {
  if (!editingId) return;
  const snap = snapshot();
  state.holdings = state.holdings.filter(h => h.id !== editingId);
  persist(); closeSheet(); render();
  toastUndo('ลบรายการแล้ว', snap);
};
// duplicate: same form, saved as a new item (e.g. same stock at another broker)
$('#dupBtn').onclick = () => {
  editingId = null;
  $('#sheetTitle').textContent = 'เพิ่มรายการ (สำเนา)';
  $('#deleteBtn').hidden = $('#dupBtn').hidden = true;
  $('#fQty').focus();
  toast('สร้างสำเนาแล้ว แก้ไขแล้วกดบันทึก');
};

// undo the last add / edit / delete
const snapshot = () => JSON.stringify(state.holdings);
function toastUndo(msg, snap) {
  const t = $('#toast');
  t.innerHTML = `<span>${esc(msg)}</span><button type="button" id="undoBtn">เลิกทำ</button>`;
  t.classList.add('show', 'action');
  $('#undoBtn').onclick = () => {
    state.holdings = JSON.parse(snap);
    persist(); render(); refresh(false);
    t.classList.remove('show', 'action');
    toast('เลิกทำแล้ว');
  };
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show', 'action'), 6000);
}

// ---------- demo ----------
function loadDemo() {
  const id = () => Math.random().toString(36).slice(2, 10);
  const pid = state.ui.port !== 'all' ? state.ui.port : state.portfolios[0].id;
  const H = (type, o) => ({ id: id(), type, symbol: '', name: '', manualPrice: null, currency: '', bucket: '', broker: '', portfolioId: pid, ...o, assetClass: TYPES[type].cls });
  state.holdings = [...state.holdings.filter(h => h.portfolioId !== pid),
    H('th_stock', { symbol: 'PTT.BK', qty: 2000, cost: 33.5, bucket: 'ปันผล', broker: 'บัวหลวง' }),
    H('th_stock', { symbol: 'ADVANC.BK', qty: 300, cost: 245, bucket: 'ปันผล', broker: 'InnovestX' }),
    H('us_stock', { symbol: 'AAPL', qty: 15, cost: 180, bucket: 'ระยะยาว', broker: 'Dime' }),
    H('us_stock', { symbol: 'VOO', qty: 6, cost: 450, bucket: 'ระยะยาว', broker: 'Webull' }),
    H('us_gold', { symbol: 'GC=F', qty: 1, cost: 2400, bucket: 'ระยะยาว', broker: 'Webull' }),
    H('th_gold_bar', { symbol: 'THGOLD-BAR', qty: 2, cost: 38500, currency: 'THB', bucket: 'ระยะยาว' }),
    H('th_gold_jewel', { symbol: 'THGOLD-JEWEL', qty: 1, cost: 40000, currency: 'THB', bucket: 'ระยะยาว' }),
    H('th_fund', { name: 'K-USA-A(A)', qty: 5000, cost: 14.2, manualPrice: 16.85, currency: 'THB', bucket: 'ระยะยาว', broker: 'KKP' }),
    H('cash_th', { name: 'ออมทรัพย์ KKP', qty: 150000, cost: 1, manualPrice: 1, currency: 'THB', bucket: 'เงินสำรอง', broker: 'KKP' }),
    H('cash_us', { name: 'USD ใน Dime', qty: 1200, cost: 1, manualPrice: 1, currency: 'USD', bucket: 'เงินสำรอง', broker: 'Dime' }),
    H('condo', { name: 'คอนโด', qty: 1, cost: 3200000, manualPrice: 3500000, currency: 'THB', bucket: 'อสังหาฯ' }),
  ];
  persist(); render(); refresh(true);
  toast('โหลดข้อมูลตัวอย่างแล้ว · แก้หรือลบได้ทุกรายการ');
}

// ---------- settings ----------
function fillSettings() {
  $('#setBase').value = state.settings.base;
  $('#setRefresh').value = String(state.settings.refreshSec);
  $('#setProxy').value = state.settings.proxy || '';
  $('#setLock').value = String(state.settings.autoLockMin);
  fillPasskey();
  const gh = ghCfg();
  $('#ghRepo').value = gh.repo || '';
  $('#ghPath').value = gh.path || 'portfolio.enc.json';
  $('#ghToken').value = '';
  $('#ghToken').placeholder = gh.token ? '•••••••• (บันทึกแล้ว · ใส่ใหม่เพื่อเปลี่ยน)' : 'github_pat_…';
  $('#ghDisconnect').hidden = !gh.token;
  $('#ghSyncNow').hidden = !ghOn();
  setSync(sync.status, sync.msg);
}
$('#saveSettings').onclick = () => {
  const baseChanged = $('#setBase').value !== state.settings.base;
  const proxy = $('#setProxy').value.trim();
  if (proxy && !/^https:\/\/[\w.-]+\.workers\.dev\/?$/i.test(proxy)) { toast('URL ต้องเป็นแบบ https://ชื่อ.ชื่อบัญชี.workers.dev'); return; }
  state.settings.base = $('#setBase').value;
  state.settings.refreshSec = Number($('#setRefresh').value);
  state.settings.proxy = proxy;
  state.settings.autoLockMin = Number($('#setLock').value);
  preferredProxy = null;
  persist(); schedule(); render();
  toast('บันทึกแล้ว');
  if (baseChanged || proxy) { lastFailed = []; refresh(true); }
};
$('#ghConnect').onclick = async () => {
  const repo = $('#ghRepo').value.trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$|\/$/g, '');
  const token = $('#ghToken').value.trim() || state.settings.gh.token;
  const path = $('#ghPath').value.trim() || 'portfolio.enc.json';
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) { toast('ชื่อ repo ต้องเป็นแบบ ชื่อผู้ใช้/ชื่อrepo'); return; }
  if (!token) { toast('ใส่ Token ก่อน'); return; }
  state.settings.gh = { repo, token, path };
  remoteSha = null;
  saveLocal(); fillSettings();
  await pullNow(true);
  if (sync.status === 'ok') toast('เชื่อมต่อ GitHub แล้ว · ข้อมูลเข้ารหัสก่อนอัปโหลดทุกครั้ง');
  fillSettings();
};
$('#ghSyncNow').onclick = () => pullNow(true).then(fillSettings);
$('#ghDisconnect').onclick = () => {
  if (!confirm('ยกเลิกการเชื่อมต่อ GitHub และลบ Token ออกจากเครื่องนี้? (ไฟล์บน GitHub ยังอยู่)')) return;
  state.settings.gh = { ...DEFAULT_STATE.settings.gh };
  remoteSha = null; saveLocal(); fillSettings(); setSync('off');
};
$('#changePass').onclick = async () => {
  const a = $('#newPass').value, b = $('#newPass2').value;
  if (a.length < 8) { toast('รหัสผ่านต้องยาวอย่างน้อย 8 ตัวอักษร'); return; }
  if (a !== b) { toast('รหัสผ่านทั้งสองช่องไม่ตรงกัน'); return; }
  await Secure.changePassphrase(a, vaultData());
  $('#newPass').value = $('#newPass2').value = '';
  if (ghOn()) { remoteSha = null; await pullNow(false); await pushNow(); }
  fillPasskey();
  toast('เปลี่ยนรหัสผ่านแล้ว' + (ghOn() ? ' · อย่าลืมใช้รหัสใหม่บนเครื่องอื่นด้วย' : '') + ' · เปิดสแกนนิ้วใหม่อีกครั้งนะ');
};
$('#lockBtn').onclick = lockNow;
function fillPasskey() {
  const on = Passkey.isSet();
  $('#pkStatus').textContent = !Passkey.supported() ? 'เบราว์เซอร์นี้ไม่รองรับ' : on ? '✅ เปิดอยู่บนเครื่องนี้' : 'ยังไม่ได้เปิด';
  $('#pkOn').hidden = on || !Passkey.supported();
  $('#pkOff').hidden = !on;
}
$('#pkOn').onclick = async () => {
  try {
    await Passkey.enable(Secure.currentPassphrase());
    fillPasskey();
    toast('เปิดแล้ว · ครั้งหน้าปลดล็อกด้วยลายนิ้วมือ / ใบหน้าได้เลย');
  } catch (e) {
    Passkey.disable(); fillPasskey();
    if (e && e.name === 'NotAllowedError') return; // user cancelled
    toast(e && e.message === 'unsupported'
      ? 'มือถือ/เบราว์เซอร์นี้ยังไม่รองรับ ลองใช้ Chrome (Android) หรือ Safari (iPhone) เวอร์ชันล่าสุด'
      : 'เปิดไม่สำเร็จ: ' + ((e && e.message) || 'ไม่ทราบสาเหตุ'));
  }
};
$('#pkOff').onclick = () => { Passkey.disable(); fillPasskey(); toast('ปิดแล้ว · ใช้รหัสผ่านปลดล็อก'); };
$('#saveLock').onclick = () => { state.settings.autoLockMin = Number($('#setLock').value); saveLocal(); toast('บันทึกแล้ว'); };
$('#exportBtn').onclick = () => {
  if (!confirm('ไฟล์ Export จะไม่ได้เข้ารหัส (ไม่มี Token) เก็บไฟล์ไว้ในที่ปลอดภัยนะ ดำเนินการต่อ?')) return;
  const blob = new Blob([JSON.stringify({ app: 'portmonitor', version: 1, exported: new Date().toISOString(), portfolios: state.portfolios, holdings: state.holdings, snaps: state.snaps, settings: { base: state.settings.base, refreshSec: state.settings.refreshSec } }, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `portmonitor-${new Date().toISOString().slice(0, 10)}.json`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
};
$('#importFile').onchange = async e => {
  const f = e.target.files[0];
  if (!f) return;
  try {
    const data = JSON.parse(await f.text());
    if (!Array.isArray(data.holdings)) throw new Error('bad file');
    if (!confirm(`นำเข้า ${data.holdings.length} รายการ (แทนที่ของเดิม)?`)) return;
    state.holdings = data.holdings.map(sanitizeHolding).filter(Boolean);
    if (Array.isArray(data.portfolios) && data.portfolios.length) {
      state.portfolios = data.portfolios.filter(p => p && p.id).map(p => ({ id: String(p.id).slice(0, 40), name: String(p.name || 'พอร์ต').slice(0, 40) }));
    }
    fixPorts();
    if (data.snaps && typeof data.snaps === 'object') { state.snaps = {}; mergeSnaps(data.snaps); }
    if (data.settings) {
      if (data.settings.base) state.settings.base = String(data.settings.base);
      if (data.settings.refreshSec != null) state.settings.refreshSec = Number(data.settings.refreshSec) || 0;
    }
    persist(); fillSettings(); schedule(); render(); refresh(true);
    toast('นำเข้าแล้ว');
  } catch { toast('ไฟล์ไม่ถูกต้อง'); }
  e.target.value = '';
};
function sanitizeHolding(h) {
  if (!h || typeof h !== 'object') return null;
  const n = v => (v === '' || v == null || !isFinite(Number(v)) ? null : Number(v));
  const str = v => (v == null ? '' : String(v).slice(0, 80));
  if (n(h.qty) == null || n(h.cost) == null) return null;
  return { id: str(h.id) || Math.random().toString(36).slice(2, 10), symbol: str(h.symbol).toUpperCase(), name: str(h.name),
    qty: n(h.qty), cost: n(h.cost), assetClass: str(h.assetClass), bucket: str(h.bucket),
    manualPrice: n(h.manualPrice), currency: str(h.currency).toUpperCase(),
    type: TYPES[h.type] ? h.type : '', broker: str(h.broker), portfolioId: str(h.portfolioId) };
}
$('#clearBtn').onclick = () => {
  if (!confirm('ลบข้อมูลพอร์ตทั้งหมดในเครื่องนี้? (ไฟล์บน GitHub ไม่ถูกลบ)')) return;
  Secure.wipe();
  try { localStorage.removeItem(UI_KEY); } catch { /* ignore */ }
  location.reload();
};

// ---------- navigation & controls ----------
function showView(name) {
  document.querySelectorAll('.tabbar button').forEach(x => x.classList.toggle('on', x.dataset.view === name));
  document.querySelectorAll('.view').forEach(v => v.classList.toggle('active', v.id === 'view-' + name));
  $('#fab').hidden = name === 'settings' || name === 'perf';
  $('#tip').hidden = true;
  if (name === 'holdings') render();
  if (name === 'perf') renderPerf();
  scrollTo(0, 0);
}
document.querySelectorAll('.tabbar button').forEach(b => b.onclick = () => showView(b.dataset.view));
$('#proxyBannerBtn').onclick = () => { showView('settings'); setTimeout(() => { $('#proxyCard').scrollIntoView({ block: 'start' }); window.scrollBy(0, -70); }, 50); };
$('#copyWorker').onclick = async () => {
  try {
    const code = await (await fetch('worker/cloudflare-worker.js', { cache: 'no-store' })).text();
    await navigator.clipboard.writeText(code);
    toast('คัดลอกโค้ดแล้ว ไปวางใน Cloudflare ได้เลย');
  } catch { toast('คัดลอกไม่ได้ เปิดลิงก์โค้ดแล้วคัดลอกเองนะ'); }
};
$('#saveProxy').onclick = () => {
  const proxy = $('#setProxy').value.trim().replace(/\/+$/, '');
  if (proxy && !/^https:\/\/[\w.-]+\.workers\.dev$/i.test(proxy)) { toast('URL ต้องเป็นแบบ https://ชื่อ.ชื่อบัญชี.workers.dev'); return; }
  state.settings.proxy = proxy;
  preferredProxy = null; lastFailed = [];
  persist(); render();
  toast(proxy ? 'บันทึกแล้ว กำลังดึงราคา…' : 'ลบ URL แล้ว');
  if (proxy) refresh(true);
};
$('#testProxy').onclick = async () => {
  const url = $('#setProxy').value.trim().replace(/\/+$/, '');
  if (!/^https:\/\/[\w.-]+\.workers\.dev$/i.test(url)) { toast('URL ต้องเป็นแบบ https://ชื่อ.ชื่อบัญชี.workers.dev'); return; }
  $('#proxyResult').textContent = 'กำลังทดสอบ…';
  try {
    const yurl = YH + '/v8/finance/chart/' + encodeURIComponent('USDTHB=X') + '?range=1d&interval=1d';
    const d = await fetchWithTimeout(url + '/?url=' + encodeURIComponent(yurl), 12000);
    const p = d.chart.result[0].meta.regularMarketPrice;
    $('#proxyResult').textContent = `✅ ใช้ได้ · USD/THB = ${p} · กด "บันทึก" ได้เลย`;
  } catch (e) {
    $('#proxyResult').textContent = '❌ ยังใช้ไม่ได้ (' + e.message + ') · เช็กว่ากด Deploy แล้ว และ URL ถูกต้อง';
  }
};
document.querySelectorAll('#breakdownSeg button').forEach(b => {
  b.classList.toggle('on', b.dataset.dim === state.ui.dim);
  b.onclick = () => {
    state.ui.dim = b.dataset.dim; persistUI();
    document.querySelectorAll('#breakdownSeg button').forEach(x => x.classList.toggle('on', x === b));
    render();
  };
});
$('#groupBy').value = state.ui.groupBy;
$('#sortBy').value = state.ui.sortBy;
$('#groupBy').onchange = e => { state.ui.groupBy = e.target.value; persistUI(); render(); };
$('#sortBy').onchange = e => { state.ui.sortBy = e.target.value; persistUI(); render(); };
$('#fab').onclick = () => openSheet();
$('#refreshBtn').onclick = () => refresh(true);

let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.classList.remove('action');
  t.textContent = msg; t.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), 2600);
}

// ---------- performance: returns vs benchmarks + weekly snapshots ----------
// SET has no history on Yahoo, so the SET50 ETF (TDEX) stands in for it.
const BENCH = [
  { id: 'port', name: 'พอร์ต', slot: 1 },
  { id: 'ACWI', name: 'World (ACWI)', slot: 2 },
  { id: 'TDEX.BK', name: 'SET50 (TDEX)', slot: 3 },
  { id: '^IXIC', name: 'NASDAQ', slot: 4 },
  { id: '^GSPC', name: 'S&P 500', slot: 5 },
];
const PERF_RANGES = { '3M': '3mo', '6M': '6mo', 'YTD': 'ytd', '1Y': '1y', '2Y': '2y', '5Y': '5y' };
const histCache = {}; // yahoo range -> { symbol: Map(weekKey -> close) | null }

function weekKey(tSec) {
  const d = new Date((tSec + 43200) * 1000);          // +12h so Monday-midnight bars in any zone land on Monday
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}
function toWeekMap(ts, closes) {
  const m = new Map();
  (ts || []).forEach((t, i) => { const c = closes && closes[i]; if (typeof c === 'number' && isFinite(c)) m.set(weekKey(t), c); });
  return m;
}
async function loadHistory(range, syms) {
  const cache = histCache[range] || (histCache[range] = {});
  const need = syms.filter(s => !(s in cache));
  for (let i = 0; i < need.length; i += 20) {
    const chunk = need.slice(i, i + 20);
    try {
      const d = await yahooJSON(`${YH}/v7/finance/spark?symbols=${encodeURIComponent(chunk.join(','))}&range=${range}&interval=1wk`);
      ((d && d.spark && d.spark.result) || []).forEach(r => {
        const x = r.response && r.response[0];
        if (!x) return;
        const m = toWeekMap(x.timestamp, x.indicators && x.indicators.quote && x.indicators.quote[0] && x.indicators.quote[0].close);
        if (m.size > 1) cache[r.symbol] = m;
      });
    } catch { /* fall back per symbol */ }
  }
  const rest = need.filter(s => !(s in cache));
  const res = await pool(rest, 2, async s => {
    const d = await yahooJSON(`${YH}/v8/finance/chart/${encodeURIComponent(s)}?range=${range}&interval=1wk`);
    const r = d.chart.result[0];
    return toWeekMap(r.timestamp, r.indicators.quote[0].close);
  });
  res.forEach((r, i) => { cache[rest[i]] = r.ok && r.value.size > 1 ? r.value : null; });
  return cache;
}
// forward-fill, then back-fill the start (an asset bought later still counts from day one at its first price)
function fillSeries(weeks, map) {
  if (!map) return null;
  let last = null;
  const out = weeks.map(w => { if (map.has(w)) last = map.get(w); return last; });
  const first = out.find(v => v != null);
  return first == null ? null : out.map(v => v ?? first);
}

let perfSeq = 0;
async function renderPerf() {
  const seq = ++perfSeq;
  const rangeKey = PERF_RANGES[state.ui.perfRange] ? state.ui.perfRange : '1Y';
  const range = PERF_RANGES[rangeKey];
  document.querySelectorAll('#perfRange button').forEach(b => b.classList.toggle('on', b.dataset.r === rangeKey));
  renderSnaps();
  const hs = visibleHoldings();
  const base = state.settings.base;
  const syms = new Set(BENCH.slice(1).map(b => b.id));
  hs.forEach(h => {
    if (h.manualPrice != null) return;
    if (isVirtual(h.symbol)) { syms.add('GC=F'); syms.add('USDTHB=X'); }
    else if (h.symbol) syms.add(h.symbol);
  });
  hs.forEach(h => { const c = holdingCurrency(h).cur; if (c !== base) syms.add(fxSymbol(c, base)); });
  if (!histCache[range] || [...syms].some(s => !(s in histCache[range]))) $('#perfChart').innerHTML = '<p class="muted small chart-msg">กำลังโหลดข้อมูลย้อนหลัง…</p>';
  let H;
  try { H = await loadHistory(range, [...syms]); }
  catch { if (seq === perfSeq) $('#perfChart').innerHTML = '<p class="muted small chart-msg">โหลดข้อมูลย้อนหลังไม่ได้ ลองใหม่อีกครั้ง</p>'; return; }
  if (seq !== perfSeq) return;

  const keys = new Set();
  BENCH.slice(1).forEach(b => H[b.id] && H[b.id].forEach((_, k) => keys.add(k)));
  hs.forEach(h => h.symbol && H[h.symbol] && H[h.symbol].forEach((_, k) => keys.add(k)));
  const weeks = [...keys].sort();
  if (weeks.length < 2) { $('#perfChart').innerHTML = '<p class="muted small chart-msg">ยังไม่มีข้อมูลย้อนหลังพอ</p>'; $('#perfLegend').innerHTML = ''; return; }

  const fxSeries = cur => cur === base ? weeks.map(() => 1)
    : fillSeries(weeks, H[fxSymbol(cur, base)]) || weeks.map(() => fxRate(cur));
  const gold = fillSeries(weeks, H['GC=F']), usd = fillSeries(weeks, H['USDTHB=X']);
  const port = weeks.map(() => 0);
  let noHist = 0;
  hs.forEach(h => {
    const { cur, factor } = holdingCurrency(h);
    const fx = fxSeries(cur);
    let px;
    if (h.manualPrice != null) px = weeks.map(() => h.manualPrice);
    else if (isVirtual(h.symbol)) px = gold && usd ? weeks.map((_, i) => gold[i] * usd[i] / OZ * 15.244 * 0.965 * (h.symbol === 'THGOLD-JEWEL' ? 0.98 : 1)) : null;
    else px = fillSeries(weeks, H[h.symbol]);
    if (!px) { noHist++; const q = quotes[h.symbol]; px = weeks.map(() => (q ? q.price : 0)); }
    weeks.forEach((_, i) => { port[i] += h.qty * (px[i] || 0) * factor * (fx[i] || 0); });
  });
  const toPct = vals => { const v0 = vals && vals.find(v => v); return v0 ? vals.map(v => (v == null ? null : v / v0 - 1)) : null; };
  const hidden = new Set(state.ui.perfHide || []);
  const series = BENCH.map(b => ({
    id: b.id, name: b.id === 'port' ? (state.ui.port === 'all' ? 'พอร์ต' : portName(state.ui.port)) : b.name,
    color: `var(--s${b.slot})`, width: b.id === 'port' ? 3 : 2,
    values: b.id === 'port' ? (hs.length ? toPct(port) : null) : toPct(fillSeries(weeks, H[b.id])),
  })).filter(s => s.values);
  series.forEach(s => { s.hidden = hidden.has(s.id); s.ret = s.values[s.values.length - 1]; });

  $('#perfLegend').innerHTML = series.map(s => `
    <button type="button" class="lg${s.hidden ? ' off' : ''}" data-id="${esc(s.id)}" aria-pressed="${!s.hidden}">
      <span class="lg-sw" style="background:${s.color}"></span><span class="lg-name">${esc(s.name)}</span>
      <span class="lg-val ${cls(s.ret)}">${pct(s.ret)}</span></button>`).join('');
  $('#perfLegend').querySelectorAll('.lg').forEach(b => b.onclick = () => {
    const set = new Set(state.ui.perfHide || []);
    set.has(b.dataset.id) ? set.delete(b.dataset.id) : set.add(b.dataset.id);
    state.ui.perfHide = [...set]; persistUI(); renderPerf();
  });
  lineChart($('#perfChart'), { x: weeks, series, zero: true, fmt: v => pct(v), axis: v => (v * 100).toFixed(0) + '%' });
  const notes = ['เส้นพอร์ต = รายการที่ถืออยู่ตอนนี้ ย้อนดูว่าถ้าถือแบบนี้ตลอดช่วงจะเป็นยังไง (ไม่รวมการซื้อขายระหว่างทางและปันผล)',
    'ดัชนีคิดในสกุลเงินของตัวเอง ส่วนพอร์ตคิดเป็น ' + base + ' (รวมผลของค่าเงินแล้ว)', 'SET ใช้ TDEX (SET50 ETF) แทน เพราะ Yahoo ไม่มีข้อมูลย้อนหลังของ SET'];
  if (noHist) notes.push(`${noHist} รายการไม่มีข้อมูลย้อนหลัง จึงคิดเป็นราคาคงที่`);
  $('#perfNote').innerHTML = notes.map(n => `• ${esc(n)}`).join('<br>');
}

// one snapshot per portfolio per week (the latest refresh of that week wins), kept encrypted and synced
function recordSnapshot() {
  if (viewer || !state.holdings.length) return;
  const wk = weekKey(Date.now() / 1000), prev = state.ui.port;
  state.snaps = state.snaps || {};
  ['all', ...state.portfolios.map(p => p.id)].forEach(id => {
    state.ui.port = id;
    const rows = computeRows();
    const t = totals(rows);
    if (!rows.length || !t.value) return;
    (state.snaps[id] = state.snaps[id] || {})[wk] = { v: Math.round(t.value * 100) / 100, c: Math.round(t.cost * 100) / 100, d: Date.now(), m: t.missing };
  });
  state.ui.port = prev;
  saveLocal(); schedulePush();
}
function mergeSnaps(remote) {
  if (!remote || typeof remote !== 'object') return false;
  let changed = false;
  state.snaps = state.snaps || {};
  Object.entries(remote).forEach(([id, weeks]) => {
    if (!weeks || typeof weeks !== 'object') return;
    const mine = state.snaps[id] = state.snaps[id] || {};
    Object.entries(weeks).forEach(([wk, s]) => {
      if (!s || typeof s.v !== 'number') return;
      if (!mine[wk] || (s.d || 0) > (mine[wk].d || 0)) { mine[wk] = s; changed = true; }
    });
  });
  return changed;
}
function renderSnaps() {
  const card = $('#snapCard');
  if (viewer) { card.hidden = true; return; }
  card.hidden = false;
  const data = (state.snaps || {})[state.ui.port] || {};
  const weeks = Object.keys(data).sort();
  if (weeks.length < 2) {
    $('#snapLegend').innerHTML = '';
    $('#snapChart').innerHTML = `<p class="muted small chart-msg">เริ่มบันทึกแล้ว${weeks.length ? ' (สัปดาห์นี้)' : ''} · แอปจะบันทึกมูลค่าพอร์ตสัปดาห์ละ 1 ครั้งเองตอนดึงราคา กราฟจะขึ้นเมื่อมีครบ 2 สัปดาห์</p>`;
  } else {
    $('#snapLegend').innerHTML = '<span class="lg static"><span class="lg-sw" style="background:var(--s1)"></span>มูลค่า (NAV)</span><span class="lg static"><span class="lg-sw" style="background:var(--s2)"></span>ต้นทุน</span>';
    lineChart($('#snapChart'), {
      x: weeks, fmt: v => money(v), axis: v => compactMoney(v),
      series: [
        { id: 'v', name: 'มูลค่า (NAV)', color: 'var(--s1)', width: 3, values: weeks.map(w => data[w].v) },
        { id: 'c', name: 'ต้นทุน', color: 'var(--s2)', width: 2, values: weeks.map(w => data[w].c) },
      ],
    });
  }
  $('#snapTable').innerHTML = weeks.length ? `<table class="bd snap"><thead><tr><th>สัปดาห์</th><th>มูลค่า</th><th>P&amp;L</th><th>เทียบสัปดาห์ก่อน</th></tr></thead><tbody>${
    weeks.slice().reverse().map((w, i, arr) => {
      const s = data[w], p = data[arr[i + 1]], pnl = s.v - s.c;
      const wow = p ? (s.v - p.v) / p.v : null;
      return `<tr><td>${new Date(w + 'T00:00:00').toLocaleDateString('th-TH', { day: 'numeric', month: 'short', year: '2-digit' })}</td><td>${money(s.v)}</td>
        <td class="${cls(pnl)}">${money(pnl, undefined, { signed: true })}<span class="sub ${cls(pnl)}">${pct(s.c ? pnl / Math.abs(s.c) : null)}</span></td>
        <td class="${cls(wow)}">${wow == null ? '—' : pct(wow)}</td></tr>`;
    }).join('')}</tbody></table>` : '';
}
function compactMoney(v) {
  const a = Math.abs(v), sym = SYM[state.settings.base] || '';
  const f = a >= 1e6 ? (v / 1e6).toFixed(a >= 1e7 ? 0 : 1) + 'M' : a >= 1e3 ? (v / 1e3).toFixed(0) + 'K' : v.toFixed(0);
  return sym + f;
}

// minimal responsive SVG line chart with a crosshair tooltip
function lineChart(el, { x, series, fmt, axis, zero }) {
  const vis = series.filter(s => !s.hidden);
  const W = Math.max(280, el.clientWidth || 320), H = 230, m = { l: 52, r: 10, t: 10, b: 24 };
  const vals = vis.flatMap(s => s.values.filter(v => v != null));
  if (zero) vals.push(0);
  if (!vals.length) { el.innerHTML = '<p class="muted small chart-msg">เลือกอย่างน้อย 1 เส้น</p>'; return; }
  let lo = Math.min(...vals), hi = Math.max(...vals);
  if (lo === hi) { lo -= Math.abs(lo) * 0.05 || 1; hi += Math.abs(hi) * 0.05 || 1; }
  const step = niceStep((hi - lo) / 4), y0 = Math.floor(lo / step) * step, y1 = Math.ceil(hi / step) * step;
  const X = i => m.l + (i * (W - m.l - m.r)) / (x.length - 1);
  const Y = v => m.t + ((y1 - v) * (H - m.t - m.b)) / (y1 - y0);
  const grid = [];
  for (let v = y0; v <= y1 + step / 2; v += step) {
    grid.push(`<line x1="${m.l}" x2="${W - m.r}" y1="${Y(v)}" y2="${Y(v)}" class="${zero && Math.abs(v) < step / 1e3 ? 'ch-zero' : 'ch-grid'}"/>
      <text x="${m.l - 6}" y="${Y(v) + 4}" text-anchor="end" class="ch-tick">${esc(axis(v))}</text>`);
  }
  const nLab = Math.min(5, x.length), labs = [];
  for (let k = 0; k < nLab; k++) {
    const i = Math.round((k * (x.length - 1)) / Math.max(1, nLab - 1));
    const d = new Date(x[i] + 'T00:00:00');
    const short = (new Date(x[x.length - 1]) - new Date(x[0])) < 100 * 86400e3; // under ~3 months: show day too
    labs.push(`<text x="${X(i)}" y="${H - 6}" text-anchor="${k === 0 ? 'start' : k === nLab - 1 ? 'end' : 'middle'}" class="ch-tick">${esc(d.toLocaleDateString('th-TH', short ? { day: 'numeric', month: 'short' } : { month: 'short', year: '2-digit' }))}</text>`);
  }
  const paths = vis.slice().reverse().map(s => {
    let d = '', pen = false;
    s.values.forEach((v, i) => { if (v == null) { pen = false; return; } d += (pen ? 'L' : 'M') + X(i).toFixed(1) + ' ' + Y(v).toFixed(1); pen = true; });
    return `<path d="${d}" fill="none" stroke="${s.color}" stroke-width="${s.width || 2}" stroke-linejoin="round" stroke-linecap="round"/>`;
  }).join('');
  el.innerHTML = `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="กราฟ">${grid.join('')}${labs.join('')}${paths}
    <g class="ch-hover" style="display:none"><line class="ch-cross" y1="${m.t}" y2="${H - m.b}"/>${vis.map(s => `<circle r="4" fill="${s.color}" class="ch-dot"/>`).join('')}</g>
    <rect x="${m.l}" y="${m.t}" width="${W - m.l - m.r}" height="${H - m.t - m.b}" fill="transparent" class="ch-hit"/></svg><div class="ch-tip" hidden></div>`;
  const svg = el.querySelector('svg'), g = svg.querySelector('.ch-hover'), tip = el.querySelector('.ch-tip'), dots = g.querySelectorAll('circle');
  const show = e => {
    const r = svg.getBoundingClientRect();
    const i = Math.max(0, Math.min(x.length - 1, Math.round(((e.clientX - r.left - m.l) / (W - m.l - m.r)) * (x.length - 1))));
    g.style.display = '';
    g.querySelector('line').setAttribute('x1', X(i)); g.querySelector('line').setAttribute('x2', X(i));
    vis.forEach((s, k) => { const v = s.values[i]; dots[k].style.display = v == null ? 'none' : ''; if (v != null) { dots[k].setAttribute('cx', X(i)); dots[k].setAttribute('cy', Y(v)); } });
    const rowsH = vis.map(s => ({ s, v: s.values[i] })).filter(o => o.v != null).sort((a, b) => b.v - a.v)
      .map(o => `<div><span class="lg-sw" style="background:${o.s.color}"></span>${esc(o.s.name)} <b>${esc(fmt(o.v))}</b></div>`).join('');
    tip.innerHTML = `<div class="ch-tip-d">สัปดาห์ ${esc(new Date(x[i] + 'T00:00:00').toLocaleDateString('th-TH', { day: 'numeric', month: 'short', year: '2-digit' }))}</div>${rowsH}`;
    tip.hidden = false;
    const left = X(i) > W / 2 ? X(i) - tip.offsetWidth - 10 : X(i) + 10;
    tip.style.left = Math.max(0, left) + 'px'; tip.style.top = m.t + 'px';
  };
  const hit = svg.querySelector('.ch-hit');
  hit.addEventListener('pointermove', show);
  hit.addEventListener('pointerdown', show);
  hit.addEventListener('pointerleave', () => { g.style.display = 'none'; tip.hidden = true; });
}
function niceStep(raw) {
  const p = Math.pow(10, Math.floor(Math.log10(raw || 1))), f = raw / p;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * p;
}
document.querySelectorAll('#perfRange button').forEach(b => b.onclick = () => { state.ui.perfRange = b.dataset.r; persistUI(); renderPerf(); });
let resizeT;
addEventListener('resize', () => { clearTimeout(resizeT); resizeT = setTimeout(() => { if ($('#view-perf').classList.contains('active')) renderPerf(); }, 250); });

// ---------- portfolios ----------
function renderPortBar() {
  const bar = $('#portBar');
  if (viewer) { bar.hidden = true; return; }
  bar.hidden = false;
  const chips = [];
  if (multiPort()) chips.push({ id: 'all', name: 'รวมทุกพอร์ต' });
  chips.push(...state.portfolios);
  const cur = multiPort() ? state.ui.port : state.portfolios[0].id;
  bar.innerHTML = chips.map(c => `<button type="button" class="chip${c.id === cur ? ' on' : ''}" data-port="${esc(c.id)}">${esc(c.name)}</button>`).join('')
    + '<button type="button" class="chip add" id="addPort">+ พอร์ต</button>';
  bar.querySelectorAll('[data-port]').forEach(b => b.onclick = () => {
    state.ui.port = multiPort() ? b.dataset.port : 'all';
    persistUI(); render();
  });
  $('#addPort').onclick = addPortfolio;
}
function addPortfolio() {
  const name = (prompt('ชื่อพอร์ตใหม่ (เช่น พอร์ตเกษียณ, พอร์ตลูก)') || '').trim().slice(0, 40);
  if (!name) return;
  const id = 'p' + Date.now().toString(36);
  state.portfolios.push({ id, name });
  state.ui.port = id;
  persist(); persistUI(); render(); renderPortSettings();
  toast('สร้าง "' + name + '" แล้ว · กด + เพื่อเพิ่มรายการ');
}
function renderPortSettings() {
  const el = $('#portList');
  if (!el) return;
  el.innerHTML = state.portfolios.map(p => {
    const n = state.holdings.filter(h => h.portfolioId === p.id).length;
    return `<div class="port-row" data-id="${esc(p.id)}">
      <div><b>${esc(p.name)}</b><span class="sub">${n} รายการ</span></div>
      <button type="button" class="btn small-btn" data-act="share">แชร์</button>
      <button type="button" class="btn ghost small-btn" data-act="rename">แก้ชื่อ</button>
      ${state.portfolios.length > 1 ? '<button type="button" class="btn ghost danger small-btn" data-act="del">ลบ</button>' : ''}
    </div>`;
  }).join('');
  el.querySelectorAll('[data-act]').forEach(b => b.onclick = () => {
    const id = b.closest('.port-row').dataset.id, p = state.portfolios.find(x => x.id === id);
    if (b.dataset.act === 'share') openShare(id);
    if (b.dataset.act === 'rename') {
      const name = (prompt('ชื่อใหม่', p.name) || '').trim().slice(0, 40);
      if (name) { p.name = name; persist(); render(); renderPortSettings(); }
    }
    if (b.dataset.act === 'del') {
      const n = state.holdings.filter(h => h.portfolioId === id).length;
      if (!confirm(`ลบ "${p.name}"${n ? ` และ ${n} รายการในพอร์ตนี้` : ''}?`)) return;
      state.holdings = state.holdings.filter(h => h.portfolioId !== id);
      state.portfolios = state.portfolios.filter(x => x.id !== id);
      fixPorts(); persist(); persistUI(); render(); renderPortSettings();
      toast('ลบพอร์ตแล้ว');
    }
  });
}
$('#addPort2').onclick = addPortfolio;

// ---------- share a portfolio (read-only link) ----------
// The portfolio travels inside the link's #fragment, which browsers never send to any server.
// "Hide amounts" rescales every quantity so the portfolio looks like it is worth 1,000,000:
// weights and % gains stay exact, the real money amounts can't be recovered from the link.
let shareId = null;
const b64url = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64url = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
async function packShare(obj) {
  const raw = new TextEncoder().encode(JSON.stringify(obj));
  if (!window.CompressionStream) return 'j' + b64url(raw);
  const z = new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new CompressionStream('deflate-raw'))).arrayBuffer());
  return 'z' + b64url(z);
}
async function unpackShare(s) {
  const bytes = unb64url(s.slice(1));
  const raw = s[0] === 'z' ? new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer()) : bytes;
  return JSON.parse(new TextDecoder().decode(raw));
}
function openShare(id) {
  shareId = id;
  $('#shareTitle').textContent = 'แชร์ "' + portName(id) + '"';
  $('#shareLink').value = '';
  $('#shareOut').hidden = true;
  $('#shareSheet').showModal();
}
$('#shareClose').onclick = () => $('#shareSheet').close();
$('#shareMake').onclick = async () => {
  const hide = $('#shareHide').checked, withBucket = $('#shareBucket').checked;
  const hs = state.holdings.filter(h => h.portfolioId === shareId);
  if (!hs.length) { toast('พอร์ตนี้ยังไม่มีรายการ'); return; }
  let k = 1;
  if (hide) {
    const prev = state.ui.port; state.ui.port = shareId;
    const v = computeRows().reduce((a, r) => a + (r.ok ? r.value : (r.cost || 0)), 0);
    state.ui.port = prev;
    k = v > 0 ? 1e6 / v : 1;
  }
  const r6 = x => x == null ? null : Math.round(x * 1e6) / 1e6;
  const payload = {
    v: 1, n: portName(shareId), b: state.settings.base, p: state.settings.proxy || '', h: hide ? 1 : 0, t: Date.now(),
    i: hs.map(h => [h.type || '', h.symbol || '', h.name || '', r6(h.qty * k), h.cost, h.manualPrice ?? null, h.currency || '', h.assetClass || '', withBucket ? h.bucket || '' : '']),
  };
  const url = location.origin + location.pathname + '#s=' + await packShare(payload);
  $('#shareLink').value = url;
  $('#shareOut').hidden = false;
  $('#shareNative').hidden = !navigator.share;
};
$('#shareCopy').onclick = async () => {
  try { await navigator.clipboard.writeText($('#shareLink').value); toast('คัดลอกลิงก์แล้ว'); }
  catch { $('#shareLink').select(); toast('กดค้างที่ลิงก์แล้วคัดลอก'); }
};
$('#shareNative').onclick = () => navigator.share({ title: 'Port Monitor', text: 'พอร์ต ' + portName(shareId), url: $('#shareLink').value }).catch(() => {});

async function enterViewer(hash) {
  let d;
  try { d = await unpackShare(hash); } catch { $('#lock').hidden = false; $('#lockErr').textContent = 'ลิงก์แชร์ไม่ถูกต้อง หรือคัดลอกมาไม่ครบ'; return; }
  if (d.h) document.body.classList.add('hide-amt');
  viewer = { hide: !!d.h, name: String(d.n || 'พอร์ตที่แชร์').slice(0, 40), at: d.t };
  const str = (v, n = 80) => (v == null ? '' : String(v).slice(0, n));
  const numOr = v => (v == null || v === '' || !isFinite(Number(v)) ? null : Number(v));
  state.portfolios = [{ id: 'shared', name: viewer.name }];
  state.holdings = (Array.isArray(d.i) ? d.i : []).map((a, i) => ({
    id: 's' + i, type: TYPES[a[0]] ? a[0] : '', symbol: str(a[1], 30).toUpperCase(), name: str(a[2]), qty: numOr(a[3]) ?? 0, cost: numOr(a[4]) ?? 0,
    manualPrice: numOr(a[5]), currency: str(a[6], 5).toUpperCase(), assetClass: str(a[7]), bucket: str(a[8]), broker: '', portfolioId: 'shared',
  }));
  state.settings.base = /^[A-Z]{3}$/.test(d.b) ? d.b : 'THB';
  state.settings.proxy = /^https:\/\/[\w.-]+\.workers\.dev$/i.test(d.p || '') ? d.p : '';
  state.settings.refreshSec = 3600;
  state.ui = { ...DEFAULT_UI, port: 'shared' };
  document.body.classList.add('unlocked', 'viewing');
  $('#viewerName').textContent = viewer.name;
  $('#viewerMeta').textContent = 'ดูอย่างเดียว · รายการ ณ ' + new Date(viewer.at || Date.now()).toLocaleDateString('th-TH', { day: 'numeric', month: 'short', year: '2-digit' })
    + ' · ราคาอัปเดตสด' + (viewer.hide ? ' · ซ่อนมูลค่า (แสดงเป็น %)' : '');
  render(); schedule(); refresh(false);
}

// ---------- lock screen & boot ----------
function lockNow() { location.reload(); } // reload wipes the key and data from memory

let hiddenAt = 0;
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { hiddenAt = Date.now(); return; }
  const m = Number(state.settings.autoLockMin) || 0;
  if (Secure.isUnlocked() && m > 0 && hiddenAt && Date.now() - hiddenAt > m * 60000) lockNow();
  else if (Secure.isUnlocked() && ghOn() && Date.now() - hiddenAt > 30000) pullNow(false);
});

function showLock() {
  const setup = !Secure.hasVault();
  const lock = $('#lock');
  lock.hidden = false;
  $('#lockTitle').textContent = setup ? 'ตั้งรหัสผ่าน' : 'ปลดล็อก';
  $('#lockMsg').textContent = setup
    ? 'ข้อมูลพอร์ตจะถูกเข้ารหัสด้วยรหัสผ่านนี้ ทั้งในเครื่องและบน GitHub ถ้าลืมรหัสผ่าน จะกู้ข้อมูลไม่ได้ ถ้าเคยใช้บนเครื่องอื่น ให้ใช้รหัสผ่านเดิม'
    : 'ใส่รหัสผ่านเพื่อดูพอร์ต';
  $('#lockPass2Wrap').hidden = !setup;
  $('#lockPass').autocomplete = setup ? 'new-password' : 'current-password';
  $('#lockReset').hidden = setup;
  $('#lockSubmit').textContent = setup ? 'เริ่มใช้งาน' : 'ปลดล็อก';
  const pk = !setup && Passkey.isSet();
  $('#lockPasskey').hidden = !pk;
  $('#lockOr').hidden = !pk;
  $('#lockSubmit').classList.toggle('ghost', pk);
  if (pk) { $('#lockMsg').textContent = 'ใช้ลายนิ้วมือ / ใบหน้า หรือใส่รหัสผ่าน'; setTimeout(() => $('#lockPasskey').click(), 300); }
  else setTimeout(() => $('#lockPass').focus(), 50);
  if (!Secure.available()) {
    $('#lockMsg').textContent = 'เบราว์เซอร์นี้ไม่รองรับการเข้ารหัส ต้องเปิดผ่าน https:// เท่านั้น';
    $('#lockSubmit').disabled = true;
  }
}

$('#lockForm').addEventListener('submit', e => { e.preventDefault(); doUnlock($('#lockPass').value); });
$('#lockPasskey').onclick = async () => {
  $('#lockErr').textContent = '';
  try { await doUnlock(await Passkey.unlock(), true); }
  catch (err) { if (err && err.name !== 'NotAllowedError') $('#lockErr').textContent = err.message === 'unsupported' ? 'เครื่องนี้ใช้ passkey ปลดล็อกไม่ได้ ใช้รหัสผ่านแทน' : (err.message || 'ไม่สำเร็จ'); }
};
async function doUnlock(pass, viaPasskey) {
  const btn = $('#lockSubmit');
  $('#lockErr').textContent = '';
  try {
    btn.disabled = true; btn.textContent = 'กำลังถอดรหัส…';
    if (!Secure.hasVault()) {
      if (pass.length < 8) throw new Error('รหัสผ่านต้องยาวอย่างน้อย 8 ตัวอักษร');
      if (pass !== $('#lockPass2').value) throw new Error('รหัสผ่านทั้งสองช่องไม่ตรงกัน');
      // migrate unencrypted data from the first version, then delete it
      const legacy = loadPlain('portmonitor.v1', null);
      adoptData(legacy ? { ...legacy, settings: { ...(legacy.settings || {}) } } : null);
      await Secure.setup(pass, vaultData());
      try { localStorage.removeItem('portmonitor.v1'); localStorage.removeItem('portmonitor.quotes.v1'); } catch { /* ignore */ }
    } else {
      adoptData(await Secure.unlock(pass));
    }
    $('#lockPass').value = $('#lockPass2').value = '';
    $('#lock').hidden = true;
    startApp();
  } catch (err) {
    $('#lockErr').textContent = err.message === 'locked' ? 'ผิดพลาด ลองใหม่' : err.message;
    if (viaPasskey && err.message === 'รหัสผ่านไม่ถูกต้อง') Passkey.disable(); // stale passkey (passphrase changed elsewhere)
    await new Promise(r => setTimeout(r, 600)); // slow down guessing a little
  }
  btn.disabled = false; btn.textContent = Secure.hasVault() ? 'ปลดล็อก' : 'เริ่มใช้งาน';
}
$('#lockReset').onclick = () => {
  if (!confirm('ล้างข้อมูลในเครื่องนี้ แล้วตั้งรหัสผ่านใหม่? ข้อมูลที่ยังไม่ได้ซิงก์กับ GitHub จะหายถาวร')) return;
  Secure.wipe(); location.reload();
};

function startApp() {
  document.body.classList.add('unlocked');
  fillSettings();
  renderPortSettings();
  render();
  schedule();
  const missing = state.holdings.some(h => h.manualPrice == null && h.symbol && !quotes[h.symbol]);
  if (state.holdings.length && (isStale() || missing)) refresh(false);
  else if (state.holdings.length) setStatus('live');
  else { lastError = ''; $('#statusText').textContent = 'พร้อม'; }
  if (ghOn()) pullNow(false);
}

if (location.hash.startsWith('#s=')) enterViewer(location.hash.slice(3)); else showLock();

// "install as app" (Android Chrome / Samsung Internet); iPhone uses Share → Add to Home Screen
let installEvt = null;
const standalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); installEvt = e; showInstall(); });
window.addEventListener('appinstalled', () => { installEvt = null; showInstall(); });
function showInstall() {
  const dismissed = loadPlain('portmonitor.installDismissed', false);
  const ios = /iphone|ipad|ipod/i.test(navigator.userAgent);
  $('#installCard').hidden = standalone() || dismissed || !(installEvt || ios);
  $('#installBtn').hidden = !installEvt;
  $('#installIos').hidden = !(ios && !installEvt);
}
$('#installBtn').onclick = async () => { if (!installEvt) return; installEvt.prompt(); await installEvt.userChoice.catch(() => {}); installEvt = null; showInstall(); };
$('#installClose').onclick = () => { savePlain('portmonitor.installDismissed', true); showInstall(); };
showInstall();

if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
