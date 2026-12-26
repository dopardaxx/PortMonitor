/* Price Watch — watchlist with valuation, triggers and thesis checks. Plain JS, no build step.
   Separate from Port Monitor: own files, own storage keys, own worker. */
'use strict';

const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => crypto.randomUUID();
const TWO_HOURS = 2 * 3600e3;
const WORKER_RE = /^https:\/\/[\w.-]+\.workers\.dev$/i;

const TYPES = {
  th_stock: { label: 'หุ้นไทย', suffix: '.BK', ph: 'เช่น PTT, KBANK', re: /หุ้นไทย|^th|\bset\b/i },
  dr: { label: 'DR', suffix: '.BK', ph: 'เช่น AAPL80', re: /^dr/i },
  us_stock: { label: 'หุ้น US', ph: 'เช่น AAPL, NVDA, VOO', re: /หุ้น ?us|หุ้นสหรัฐ|หุ้นอเมริกา|หุ้นนอก|หุ้นต่างประเทศ|us stock|^us$|etf/i },
  th_fund: { label: 'กองทุนไทย', manual: true, cur: 'THB', re: /กองทุนไทย/i },
  fx_fund: { label: 'กองทุนต่างประเทศ', ph: 'สัญลักษณ์ Yahoo หรือใส่ NAV เอง', re: /กองทุน|fund/i },
  th_gold_bar: { label: 'ทองแท่งไทย', sym: 'THGOLD-BAR', re: /ทองแท่ง/i },
  th_gold_jewel: { label: 'ทองรูปพรรณไทย', sym: 'THGOLD-JEWEL', re: /รูปพรรณ/i },
  us_gold: { label: 'ทอง US', ph: 'GC=F, GLD, IAU', re: /ทอง|gold/i },
  crypto: { label: 'คริปโต', suffix: '-USD', ph: 'เช่น BTC, ETH หรือ BTC-THB', re: /คริป|crypto|coin/i },
  property: { label: 'อสังหาฯ', manual: true, cur: 'THB', re: /อสัง|บ้าน|คอนโด|ที่ดิน|property/i },
  other: { label: 'อื่นๆ', ph: 'สัญลักษณ์ Yahoo หรือใส่ราคาเอง', re: /อื่น|other/i },
};
const ACT = { buy: 'Buy', sell: 'Sell', observe: 'Observe' };
const VERDICT = { ok: 'ยังเหมือนเดิม', changed: 'เปลี่ยนไปบางส่วน', broken: 'พังแล้ว' };

// ---------- state ----------
const state = {
  items: [], updated: 0, quotes: {}, lastRefresh: 0,
  settings: { url: '', key: '', notes: false, dive: '', days: 90, lock: 5, push: false, gh: { repo: '', token: '', path: 'watchlist.enc.json' } },
};
let filter = 'all';
function adopt(d) {
  if (!d) return;
  state.items = Array.isArray(d.items) ? d.items : [];
  state.updated = d.updated || 0;
  state.quotes = d.quotes || {};
  state.lastRefresh = d.lastRefresh || 0;
  state.settings = { ...state.settings, ...(d.settings || {}), gh: { ...state.settings.gh, ...((d.settings || {}).gh || {}) } };
}
const vaultData = () => ({ items: state.items, updated: state.updated, quotes: state.quotes, lastRefresh: state.lastRefresh, settings: state.settings });
// leaves out the GitHub token and what belongs to this device only
const sharedData = () => ({ items: state.items, updated: state.updated, settings: { url: state.settings.url, key: state.settings.key, notes: state.settings.notes, dive: state.settings.dive, days: state.settings.days } });

let saveTimer, pushTimer, watchTimer;
function saveLocal() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => Secure.saveVault(vaultData()).catch(e => toast(e.message)), 150);
}
function persist() {
  state.updated = Date.now();
  saveLocal();
  if (ghOn()) { clearTimeout(pushTimer); pushTimer = setTimeout(pushNow, 1500); }
  queueWatch();
}

// ---------- GitHub sync (last edit wins) ----------
const ghOn = () => GitHubSync.valid(state.settings.gh);
let sha = null, syncing = false;
function setSync(kind, msg) {
  const b = $('#syncBadge');
  b.hidden = !ghOn(); b.className = 'sync ' + kind;
  $('#syncText').textContent = kind === 'busy' ? 'กำลังซิงก์…' : kind === 'err' ? '⚠ ' + msg : 'ซิงก์แล้ว ' + clock(Date.now());
}
async function pushNow() {
  if (syncing) { clearTimeout(pushTimer); pushTimer = setTimeout(pushNow, 1500); return; }
  syncing = true; setSync('busy');
  try { sha = await GitHubSync.push(state.settings.gh, await Secure.sealRemote(sharedData()), sha); setSync('ok'); }
  catch (e) { setSync('err', e.message); }
  syncing = false;
}
async function pullNow() {
  if (!ghOn() || syncing) return;
  syncing = true; setSync('busy');
  let needPush = false;
  try {
    const r = await GitHubSync.pull(state.settings.gh);
    if (!r) needPush = true;
    else {
      sha = r.sha;
      let d;
      try { d = await Secure.openRemote(r.blob); }
      catch { throw new Error('ข้อมูลบน GitHub ใช้รหัสผ่านอื่น ให้ตั้งรหัสผ่านของ Price Watch ให้ตรงกันทุกเครื่อง'); }
      // a fresh device with an empty list must never overwrite the saved one
      if ((d.updated || 0) > state.updated || (!state.items.length && (d.items || []).length)) {
        state.items = d.items || []; state.updated = d.updated; Object.assign(state.settings, d.settings || {});
        saveLocal(); fillSettings(); render(); refresh(); queueWatch();
      } else needPush = (d.updated || 0) < state.updated;
    }
    setSync('ok');
  } catch (e) { setSync('err', e.message); }
  syncing = false;
  if (needPush) await pushNow();
}

// ---------- worker: prices + push ----------
async function getJSON(url, opt = {}) {
  const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 15000);
  try {
    const r = await fetch(url, { ...opt, signal: ctl.signal, cache: 'no-store' });
    const d = await r.json().catch(() => null);
    if (!r.ok || !d) throw new Error((d && d.error) || 'worker ตอบกลับ ' + r.status);
    return d;
  } catch (e) { throw e.name === 'AbortError' || e instanceof TypeError ? new Error('ติดต่อ worker ไม่ได้') : e; }
  finally { clearTimeout(t); }
}
const yahoo = path => getJSON(state.settings.url + '/?url=' + encodeURIComponent('https://query1.finance.yahoo.com' + path));
const api = (path, body) => getJSON(state.settings.url + '/api/' + path, {
  method: body ? 'POST' : 'GET', body: body && JSON.stringify(body),
  headers: { Authorization: 'Bearer ' + state.settings.key, ...(body ? { 'Content-Type': 'application/json' } : {}) },
});

function toQuote(m) {
  if (!m || typeof m.regularMarketPrice !== 'number') return null;
  return { price: m.regularMarketPrice, prev: m.chartPreviousClose ?? m.previousClose ?? null, cur: m.currency || '', name: m.longName || m.shortName || '', time: (m.regularMarketTime || 0) * 1000 };
}
async function fetchQuotes(syms) {
  const out = {};
  for (let i = 0; i < syms.length; i += 20) {
    try {
      const d = await yahoo(`/v7/finance/spark?symbols=${encodeURIComponent(syms.slice(i, i + 20).join(','))}&range=1d&interval=1d`);
      ((d.spark && d.spark.result) || []).forEach(r => { const q = toQuote(r.response && r.response[0] && r.response[0].meta); if (q) out[r.symbol] = q; });
    } catch { /* one by one below */ }
  }
  await Promise.all(syms.filter(s => !out[s]).map(async s => {
    try { const d = await yahoo(`/v8/finance/chart/${encodeURIComponent(s)}?range=1d&interval=1d`); const q = toQuote(d.chart.result[0].meta); if (q) out[s] = q; } catch { /* listed as failed */ }
  }));
  return out;
}
let refreshing = false, failed = [];
async function refresh(manual) {
  if (refreshing) return;
  if (!state.settings.url) { status('err', 'ยังไม่ได้ตั้งตัวดึงราคา'); return; }
  const want = new Set(state.items.filter(i => i.symbol && i.manual == null).map(i => i.symbol));
  if ([...want].some(s => s.startsWith('THGOLD-'))) { want.add('GC=F'); want.add('USDTHB=X'); }
  const syms = [...want].filter(s => !s.startsWith('THGOLD-'));
  if (!syms.length) { status('live', 'พร้อม'); return; }
  refreshing = true; status('busy', 'กำลังดึงราคา…');
  const got = await fetchQuotes(syms);
  Object.assign(state.quotes, got);
  const g = got['GC=F'], fx = got['USDTHB=X'];
  if (g && fx) { // estimate: 15.244 g per baht-weight, 96.5% pure
    const r50 = x => Math.round(x / 50) * 50, bar = (a, b) => a * b / 31.1035 * 15.244 * 0.965;
    const mk = k => ({ price: r50(bar(g.price, fx.price) * k), prev: g.prev && fx.prev ? r50(bar(g.prev, fx.prev) * k) : null, cur: 'THB', name: 'ประมาณจากราคาทองโลก', time: g.time });
    state.quotes['THGOLD-BAR'] = mk(1); state.quotes['THGOLD-JEWEL'] = mk(0.98);
  }
  failed = syms.filter(s => !got[s]);
  refreshing = false;
  if (failed.length < syms.length) state.lastRefresh = Date.now();
  saveLocal(); showStatus(syms.length); render();
  if (manual && failed.length) toast('ดึงไม่ได้: ' + failed.join(', '));
}
function status(kind, text) { $('#statusDot').className = 'dot ' + kind; $('#statusText').textContent = text; }
function showStatus(n = Infinity) {
  if (failed.length) status('err', failed.length >= n ? 'ดึงราคาไม่ได้ ↻' : `ดึงไม่ได้ ${failed.length} ตัว ↻`);
  else if (state.lastRefresh) status('live', 'ราคา ' + clock(state.lastRefresh) + ' ↻');
  else status('', 'ดึงราคา ↻');
}
const isStale = () => state.items.length && Date.now() - state.lastRefresh >= TWO_HOURS;

// send triggers to the worker so it can watch while the app is closed
function queueWatch() { if (state.settings.push) { clearTimeout(watchTimer); watchTimer = setTimeout(() => sendWatch().catch(e => { $('#pushMsg').textContent = '⚠ ' + e.message; toast('ส่ง trigger ไปที่ worker ไม่ได้: ' + e.message); }), 1200); } }
const sendWatch = () => api('watch', { updated: state.updated, items: state.items.filter(i => i.symbol && i.manual == null && i.triggers.length).map(i => ({
  symbol: i.symbol, label: label(i),
  triggers: i.triggers.map(t => ({ id: t.id, action: t.action, op: t.op, price: t.price, ...(state.settings.notes && t.look ? { look: t.look } : {}) })),
})) });

// ---------- numbers ----------
const clock = t => { const d = new Date(t), h = d.toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit' }); return d.toDateString() === new Date().toDateString() ? h : date(t) + ' ' + h; };
const date = t => new Date(t).toLocaleDateString('th-TH', { day: 'numeric', month: 'short', year: '2-digit' });
const fmt = n => n == null ? '—' : n.toLocaleString('en-US', { maximumFractionDigits: Math.abs(n) < 10 ? 4 : 2 });
const pc = (n, sign) => n == null || !isFinite(n) ? '—' : (sign && n > 0 ? '+' : '') + (n * 100).toFixed(1) + '%';
const label = i => i.symbol && !i.symbol.startsWith('THGOLD-') ? i.symbol.replace(/\.BK$/, '') : i.name || (TYPES[i.type] || TYPES.other).label;
function view(i) {
  const q = i.manual != null ? { price: i.manual, cur: i.currency } : state.quotes[i.symbol] || {};
  const price = q.price ?? null;
  const trig = i.triggers.map(t => ({ ...t, hit: price != null && (t.op === '<=' ? price <= t.price : price >= t.price), gap: price ? (t.price - price) / price : null }));
  trig.sort((a, b) => b.hit - a.hit || Math.abs(a.gap ?? 9) - Math.abs(b.gap ?? 9));
  const chk = i.checks && i.checks[0];
  const hits = trig.filter(t => t.hit);
  return { i, price, cur: i.currency || q.cur || '', day: price != null && q.prev ? price / q.prev - 1 : null, name: i.name || q.name || '', trig, hits,
    mos: price != null && i.base ? 1 - price / i.base : null, buyAt: i.base && i.mos != null ? i.base * (1 - i.mos / 100) : null,
    chk, due: !chk || Date.now() - chk.at > state.settings.days * 864e5 };
}
const sign = t => t.op === '<=' ? '≤' : '≥';
const diveUrl = i => { const u = i.url || state.settings.dive; return /^https:\/\//i.test(u) ? u : ''; };

// ---------- list ----------
function render() {
  const all = state.items.map(view);
  $('#setupCard').hidden = !!state.settings.url;
  const hit = all.filter(v => v.hits.length), due = all.filter(v => v.due);
  const r = $('#remind');
  r.hidden = !all.length;
  r.innerHTML = `<b>เช็ก thesis ใน deep dive ก่อนตัดสินใจทุกครั้ง</b><p>${hit.length ? `ถึงเป้า ${hit.length} ตัว: ${esc(hit.slice(0, 5).map(v => label(v.i)).join(', '))}${hit.length > 5 ? '…' : ''} · ` : ''}${due.length ? `ยังไม่ได้เช็ก thesis หรือเกิน ${state.settings.days} วัน ${due.length} ตัว` : 'เช็ก thesis ครบทุกตัวแล้ว'}</p>`
    + `<div class="row"><button type="button" class="btn" data-copy="${hit.length ? 'hit' : due.length ? 'due' : 'all'}">คัดลอกคำถาม (${(hit.length ? hit : due.length ? due : all).length})</button>${/^https:\/\//i.test(state.settings.dive) ? `<a class="btn ghost" target="_blank" rel="noopener noreferrer" href="${esc(state.settings.dive)}">เปิด deep dive</a>` : ''}</div>`;
  const F = { all: ['ทั้งหมด', () => true], hit: ['ถึงเป้า', v => v.hits.length], buy: ['Buy', v => v.trig.some(t => t.action === 'buy')], sell: ['Sell', v => v.trig.some(t => t.action === 'sell')], observe: ['Observe', v => v.trig.some(t => t.action === 'observe')], due: ['ต้องเช็ก thesis', v => v.due] };
  $('#filters').hidden = !all.length;
  $('#filters').innerHTML = Object.entries(F).map(([k, [n, f]]) => `<button type="button" class="chip${filter === k ? ' on' : ''}" aria-pressed="${filter === k}" data-f="${k}">${n} ${all.filter(f).length}</button>`).join('');
  if (!all.length) {
    $('#rows').innerHTML = `<div class="card empty"><b>ยังไม่มีตัวที่ติดตาม</b><p>กด + เพื่อเพิ่มเอง หรือ "นำเข้า" จาก Excel หรือผล deep dive</p></div>`;
    return;
  }
  const near = v => v.trig.length && v.trig[0].gap != null ? Math.abs(v.trig[0].gap) : 9;
  const list = all.filter(F[filter][1]).sort((a, b) => near(a) - near(b));
  const block = (title, vs) => vs.length ? `<div class="group-head"><b>${title}</b><span class="muted">${vs.length} ตัว</span></div><div class="list">${vs.map(row).join('')}</div>` : '';
  $('#rows').innerHTML = block('ถึงเป้าแล้ว', list.filter(v => v.hits.length)) + block('รอราคา (ใกล้เป้าก่อน)', list.filter(v => !v.hits.length)) || `<div class="card empty"><p>ไม่มีรายการในกลุ่มนี้</p></div>`;
}
function row(v) {
  const t = v.trig[0], show = v.hits.length ? v.hits : t ? [t] : [];
  return `<button type="button" class="item" data-id="${esc(v.i.id)}"><span class="sym">${esc(label(v.i))}</span><span class="val">${fmt(v.price)} <span class="small muted">${esc(v.cur)}</span></span>
    <span class="nm">${esc(v.name)}</span><span class="pnl ${v.day > 0 ? 'up' : v.day < 0 ? 'down' : 'muted'}">${v.day == null ? (v.i.manual != null ? 'ราคาเอง' : '') : pc(v.day, true)}</span>
    ${show.map(t => `<span class="trg"><span class="act ${t.action}">${ACT[t.action]}</span> ${sign(t)} ${fmt(t.price)} <span class="muted">${t.hit ? 'ถึงแล้ว' : t.gap == null ? 'รอราคา' : 'อีก ' + pc(t.gap, true)}</span></span>`).join('') || '<span class="trg muted">ยังไม่มี trigger</span>'}
    ${v.hits[0] && v.hits[0].look ? `<span class="look">${esc(v.hits[0].look)}</span>` : ''}
    <span class="meta"><span>${v.i.base ? `Base ${fmt(v.i.base)} · MOS ตอนนี้ ${pc(v.mos)}${v.i.mos != null ? ` (ต้องการ ${v.i.mos}%)` : ''}` : 'ยังไม่มี valuation'}</span><span class="${v.due ? 'stale' : ''}">${v.chk ? 'เช็ก thesis ' + date(v.chk.at) : 'ยังไม่เคยเช็ก thesis'}</span></span></button>`;
}

// ---------- detail + thesis check ----------
let openId = null;
const itemOf = id => state.items.find(x => x.id === id);
function openDetail(id) {
  const i = itemOf(id);
  if (!i) return;
  openId = id;
  const v = view(i), url = diveUrl(i), h = i.hist && i.hist[0];
  $('#detailBody').innerHTML = `<div class="sheet-head"><h2>${esc(label(i))} <span class="tag">${esc((TYPES[i.type] || TYPES.other).label)}</span></h2><button type="button" class="icon-btn" data-close aria-label="ปิด">✕</button></div>
    <div class="big">${fmt(v.price)} <span class="small muted">${esc(v.cur)}</span></div><div class="small muted">${esc(v.name)}</div>
    <section><div class="card remind" style="margin:0"><b>เช็ก thesis ใน deep dive อีกรอบก่อน</b><p>${v.chk ? `ล่าสุด ${date(v.chk.at)}: ${VERDICT[v.chk.verdict] || ''}${v.chk.note ? ' · ' + esc(v.chk.note) : ''}${v.due ? ' · <span class="stale">เกินกำหนดแล้ว</span>' : ''}` : 'ยังไม่เคยเช็ก'}</p>
      <div class="row"><button type="button" class="btn" data-copy="one">คัดลอกคำถาม</button>${url ? `<a class="btn ghost" target="_blank" rel="noopener noreferrer" href="${esc(url)}">เปิด deep dive</a>` : ''}</div>
      ${url ? '' : '<p class="small" style="margin:8px 0 0">ใส่ลิงก์ deep dive ได้ที่ปุ่มแก้ไข หรือหน้าตั้งค่า</p>'}
      <p style="margin:12px 0 6px">เช็กแล้ว thesis เป็นอย่างไร?</p>
      <div class="form"><input id="chkNote" placeholder="บันทึกสั้นๆ (ไม่ใส่ก็ได้)" aria-label="บันทึกการเช็ก thesis"></div>
      <div class="row">${Object.entries(VERDICT).map(([k, n]) => `<button type="button" class="btn ghost small-btn" data-v="${k}">${n}</button>`).join('')}</div></div></section>
    <section><h2>Trigger</h2>${v.trig.map(t => `<div class="trow"><div class="top"><span class="act ${t.action}">${ACT[t.action]}</span><b>${sign(t)} ${fmt(t.price)}</b><span class="muted small">${t.hit ? 'ถึงแล้ว' : t.gap == null ? '' : 'อีก ' + pc(t.gap, true)}</span></div>
      ${t.look ? `<p class="pre"><span>ต้องดูอะไร</span>${esc(t.look)}</p>` : ''}${t.why ? `<p class="pre"><span>เพราะอะไร</span>${esc(t.why)}</p>` : ''}</div>`).join('') || '<p class="muted small">ยังไม่มี trigger</p>'}</section>
    <section><h2>Valuation${i.asof ? ` <span class="small muted">ณ ${esc(i.asof)}</span>` : ''}</h2>
      <div class="vals">${[['Bear', i.bear], ['Base', i.base], ['Bull', i.bull], ['ซื้อที่ MOS', v.buyAt]].map(([n, x]) => `<div><span class="label">${n}</span><b>${fmt(x)}</b><span class="small muted">${x && v.price ? pc(x / v.price - 1, true) : ''}</span></div>`).join('')}</div>
      <p class="small muted">MOS ตอนนี้ ${pc(v.mos)} · ต้องการ ${i.mos != null ? i.mos + '%' : '—'}${h ? `<br>ก่อนหน้านี้ (ถึง ${date(h.at)}): Bear ${fmt(h.bear)} / Base ${fmt(h.base)} / Bull ${fmt(h.bull)}` : ''}</p></section>
    ${i.thesis ? `<section><h2>Thesis</h2><p class="pre">${esc(i.thesis)}</p></section>` : ''}
    ${(i.checks || []).length > 1 ? `<section><h2>ประวัติเช็ก thesis</h2>${i.checks.slice(0, 10).map(c => `<p class="small">${date(c.at)} · ${VERDICT[c.verdict] || ''}${c.price ? ' · ราคา ' + fmt(c.price) : ''}${c.note ? ' · ' + esc(c.note) : ''}</p>`).join('')}</section>` : ''}
    <div class="row" style="margin-top:16px"><button type="button" class="btn ghost" data-edit>แก้ไข</button></div>`;
  if (!$('#detail').open) $('#detail').showModal();
}
$('#detailBody').onclick = e => {
  const b = e.target.closest('button'), i = itemOf(openId);
  if (!b || !i) return;
  if (b.dataset.v) {
    i.checks = [{ at: Date.now(), verdict: b.dataset.v, note: $('#chkNote').value.trim().slice(0, 300), price: view(i).price }, ...(i.checks || [])].slice(0, 30);
    persist(); render(); openDetail(i.id);
    toast(b.dataset.v === 'ok' ? 'บันทึกแล้ว' : 'บันทึกแล้ว อย่าลืมปรับ valuation และ trigger');
  } else if (b.dataset.copy) copyPrompt([i]);
  else if ('edit' in b.dataset) { $('#detail').close(); openEdit(i); }
};

// question for the deep-dive chat; its answer can be pasted back through "import"
function promptFor(items) {
  return `ช่วยเช็ก thesis ของรายการนี้อีกรอบ จากที่เคย deep dive กันไว้ โดยหาข้อมูลล่าสุดก่อน (งบ ข่าว guidance คู่แข่ง)

${items.map(i => { const v = view(i); return [
    `## ${label(i)}${v.name && v.name !== label(i) ? ' (' + v.name + ')' : ''}`,
    `ราคา ${fmt(v.price)} ${v.cur}${v.mos != null ? ` · MOS ตอนนี้ ${pc(v.mos)}` : ''}`,
    i.base || i.bear || i.bull ? `Valuation เดิม: bear ${fmt(i.bear)} / base ${fmt(i.base)} / bull ${fmt(i.bull)}${i.mos != null ? ` · MOS ที่ต้องการ ${i.mos}%` : ''}` : 'ยังไม่มี valuation',
    i.thesis && `Thesis เดิม: ${i.thesis}`,
    ...v.trig.map(t => `Trigger ${t.action} ${t.op} ${t.price}${t.hit ? ' (ถึงแล้ว)' : ''}${t.look ? ' · ต้องดู: ' + t.look : ''}${t.why ? ' · เพราะ: ' + t.why : ''}`),
  ].filter(Boolean).join('\n'); }).join('\n\n')}

ตอบเป็นรายตัว:
1. Thesis ยังอยู่ เปลี่ยน หรือพัง เพราะอะไร มีหลักฐานอะไร
2. มีอะไรที่แย้งกับ thesis บ้าง
3. bear / base / bull และ MOS ควรเปลี่ยนไหม เพราะอะไร
4. ถ้าราคาถึง trigger แล้ว ต้องดูอะไรก่อนตัดสินใจ

ปิดท้ายด้วย JSON ก้อนเดียวใน code block รูปแบบนี้ (ราคาใช้สกุลเดียวกับราคาตลาด, mos เป็น %, action เป็น buy / sell / observe, ไม่มีข้อมูลให้ใส่ null):
[{"symbol":"${items[0].symbol || label(items[0])}","bear":0,"base":0,"bull":0,"mos":25,"thesis":"สรุปสั้นๆ","asof":"YYYY-MM-DD","triggers":[{"action":"buy","op":"<=","price":0,"look":"ต้องดูอะไร","why":"เพราะอะไร"}]}]`;
}
async function copy(text, msg) {
  try { await navigator.clipboard.writeText(text); toast(msg); } catch { toast('คัดลอกไม่ได้ เบราว์เซอร์ไม่อนุญาต'); }
}
const copyPrompt = items => copy(promptFor(items), 'คัดลอกแล้ว วางในแชท deep dive ได้เลย');

// ---------- edit ----------
let editing = null, draftT = [];
$('#fType').innerHTML = Object.entries(TYPES).map(([k, t]) => `<option value="${k}">${t.label}</option>`).join('');
const FIELDS = { fBear: 'bear', fBase: 'base', fBull: 'bull', fMos: 'mos' };
function openEdit(i) {
  editing = i || null;
  $('#editTitle').textContent = i ? 'แก้ไข ' + label(i) : 'เพิ่มตัวที่ติดตาม';
  $('#fType').value = i ? i.type : 'us_stock';
  $('#fSymbol').value = i ? i.symbol : ''; $('#fName').value = i ? i.name : ''; $('#fCur').value = i ? i.currency : '';
  $('#fManual').value = i && i.manual != null ? i.manual : '';
  Object.entries(FIELDS).forEach(([f, k]) => { $('#' + f).value = i && i[k] != null ? i[k] : ''; });
  $('#fThesis').value = i ? i.thesis : ''; $('#fUrl').value = i ? i.url : '';
  draftT = i ? structuredClone(i.triggers) : [];
  $('#delBtn').hidden = !i; $('#editErr').textContent = ''; $('#results').innerHTML = '';
  typeChanged(); drawT();
  $('#edit').showModal();
}
function typeChanged() {
  const t = TYPES[$('#fType').value];
  $('#wSymbol').hidden = !!(t.sym || t.manual);
  $('#fSymbol').placeholder = t.ph || '';
}
$('#fType').onchange = typeChanged;
function drawT() {
  $('#tforms').innerHTML = draftT.map((t, n) => `<div class="tform" data-n="${n}"><div class="seg" role="group" aria-label="ประเภท trigger">${Object.entries(ACT).map(([a, l]) => `<button type="button" data-a="${a}" aria-pressed="${t.action === a}" class="${t.action === a ? 'on' : ''}">${l}</button>`).join('')}</div>
    <div class="grid2"><label>เมื่อราคา <select data-k="op"><option value="<="${t.op === '<=' ? ' selected' : ''}>ลงมาถึง (≤)</option><option value=">="${t.op === '>=' ? ' selected' : ''}>ขึ้นไปถึง (≥)</option></select></label><label>ราคา <input data-k="price" inputmode="decimal" value="${esc(t.price ?? '')}"></label></div>
    <label>ต้องดูอะไร <textarea data-k="look" rows="2">${esc(t.look)}</textarea></label><label>เพราะอะไร <textarea data-k="why" rows="2">${esc(t.why)}</textarea></label>
    <button type="button" class="link" data-del>ลบ trigger นี้</button></div>`).join('');
}
$('#tforms').addEventListener('input', e => { const k = e.target.dataset.k; if (k) draftT[e.target.closest('.tform').dataset.n][k] = e.target.value; });
$('#tforms').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  const n = +b.closest('.tform').dataset.n;
  if (b.dataset.a) { draftT[n].action = b.dataset.a; if (!draftT[n].price) draftT[n].op = b.dataset.a === 'sell' ? '>=' : '<='; }
  else draftT.splice(n, 1);
  drawT();
});
const newT = (action, op, price, look = '', why = '') => ({ id: uid(), action, op, price, look, why });
$('#addT').onclick = () => { draftT.push(newT('buy', '<=', '')); drawT(); };
$('#autoT').onclick = () => {
  const base = Importer.num($('#fBase').value), bull = Importer.num($('#fBull').value), mos = Importer.num($('#fMos').value);
  const r = x => +x.toPrecision(5), add = [];
  if (base && mos != null) {
    const p = base * (1 - mos / 100);
    add.push(newT('buy', '<=', r(p), 'เช็ก thesis ว่ายังอยู่ และราคาลงเพราะอะไร', `ต่ำกว่า base ${fmt(base)} อยู่ ${mos}% ตาม MOS ที่ตั้งไว้`));
    add.push(newT('observe', '<=', r(p * 1.1), 'เตรียมอ่านงบและข่าวล่าสุดก่อนถึงราคาซื้อ', 'ห่างจากราคาซื้อไม่เกิน 10%'));
  }
  if (bull) add.push(newT('sell', '>=', r(bull), 'เช็กว่า bull case ควรขยับขึ้นหรือราคาวิ่งเกินพื้นฐาน', `ถึงมูลค่า bull case ${fmt(bull)}`));
  if (!add.length) { toast('ใส่ Base กับ MOS หรือ Bull ก่อน'); return; }
  const fresh = add.filter(a => !draftT.some(t => t.action === a.action && Number(t.price) === a.price));
  draftT.push(...fresh); drawT();
  toast(fresh.length ? 'เติมให้แล้ว ตรวจราคาและคำบรรยายก่อนบันทึก' : 'มี trigger เหล่านี้อยู่แล้ว');
};
function fixSymbol(sym, type) {
  const t = TYPES[type]; sym = (sym || '').trim().toUpperCase().replace(/\s+/g, '');
  if (t.sym) return t.sym;
  if (t.manual) return '';
  if (sym && t.suffix && !(t.suffix === '-USD' ? /-/ : /\./).test(sym)) sym += t.suffix;
  return sym;
}
$('#editForm').addEventListener('submit', e => {
  e.preventDefault();
  const type = $('#fType').value, val = id => $('#' + id).value.trim();
  const d = { type, symbol: fixSymbol(val('fSymbol'), type), name: val('fName'), currency: val('fCur').toUpperCase() || TYPES[type].cur || '', manual: null, thesis: val('fThesis'), url: val('fUrl') };
  const bad = m => { $('#editErr').textContent = m; };
  for (const [f, k, n] of [['fManual', 'manual', 'ราคาเอง'], ['fBear', 'bear', 'Bear'], ['fBase', 'base', 'Base'], ['fBull', 'bull', 'Bull'], ['fMos', 'mos', 'MOS']]) {
    d[k] = val(f) === '' ? null : Importer.num(val(f).replace('%', ''));
    if (val(f) !== '' && (d[k] == null || d[k] < 0 || (k !== 'mos' && !d[k]) || (k === 'mos' && d[k] >= 100))) return bad(n + ' ไม่ถูกต้อง');
  }
  if (!d.symbol && !d.name) return bad('ใส่สัญลักษณ์หรือชื่อก่อน');
  if (!d.symbol && d.manual == null) return bad('ตัวนี้ไม่มีสัญลักษณ์ ต้องใส่ราคาเอง');
  if (d.url && !/^https:\/\//i.test(d.url)) return bad('ลิงก์ deep dive ต้องขึ้นต้นด้วย https://');
  const known = [d.bear, d.base, d.bull].filter(x => x != null);
  if (known.some((x, n) => n && x < known[n - 1])) return bad('Valuation ต้องเรียง Bear ≤ Base ≤ Bull');
  const ts = draftT.map(t => ({ ...t, price: Importer.num(t.price), look: t.look.trim(), why: t.why.trim() }));
  if (ts.some(t => !(t.price > 0))) return bad('ใส่ราคาของ trigger ให้ครบ');
  if (state.items.some(x => x !== editing && d.symbol && x.symbol === d.symbol)) return bad(d.symbol + ' มีอยู่ในรายการแล้ว');
  if (editing) { keepHist(editing, d); Object.assign(editing, d, { triggers: ts }); }
  else state.items.push({ id: uid(), checks: [], hist: [], asof: '', ...d, triggers: ts });
  persist(); $('#edit').close(); render(); refresh();
});
function keepHist(i, d) { // remember the previous valuation when it changes
  if ((i.base || i.bear || i.bull) && ['bear', 'base', 'bull'].some(k => (i[k] ?? null) !== (d[k] ?? null))) i.hist = [{ at: Date.now(), bear: i.bear, base: i.base, bull: i.bull }, ...(i.hist || [])].slice(0, 20);
}
$('#delBtn').onclick = () => {
  if (!editing || !confirm('ลบ ' + label(editing) + ' พร้อม trigger และประวัติเช็ก thesis?')) return;
  state.items = state.items.filter(x => x !== editing); persist(); $('#edit').close(); render();
};
let findTimer, findNo = 0;
$('#fSymbol').oninput = () => {
  clearTimeout(findTimer); const q = $('#fSymbol').value.trim(), no = ++findNo;
  if (q.length < 2 || !state.settings.url) { $('#results').innerHTML = ''; return; }
  findTimer = setTimeout(async () => {
    try {
      const d = await yahoo(`/v1/finance/search?q=${encodeURIComponent(q)}&quotesCount=6&newsCount=0&listsCount=0`);
      if (no !== findNo) return;
      $('#results').innerHTML = (d.quotes || []).filter(x => x.symbol).map(x => `<button type="button" data-s="${esc(x.symbol)}" data-n="${esc(x.longname || x.shortname || '')}">${esc(x.symbol)}<small>${esc(x.shortname || '')} · ${esc(x.exchDisp || '')}</small></button>`).join('');
    } catch { /* search is only a helper */ }
  }, 350);
};
$('#results').onclick = e => {
  const b = e.target.closest('button'); if (!b) return;
  e.preventDefault(); findNo++;
  $('#fSymbol').value = b.dataset.s; if (!$('#fName').value) $('#fName').value = b.dataset.n; $('#results').innerHTML = '';
};

// ---------- import ----------
let pending = [];
function guessType(d) {
  const t = d.type && (TYPES[d.type] ? d.type : (Object.entries(TYPES).find(([, x]) => x.re.test(d.type)) || [])[0]);
  if (t) return t;
  if (/\.BK$/.test(d.symbol)) return 'th_stock';
  if (/^(BTC|ETH|SOL|BNB|XRP|ADA|DOGE)$|-(USD|THB)$/.test(d.symbol)) return 'crypto';
  if (/ทองแท่ง/.test(d.name)) return 'th_gold_bar';
  if (/^(GC=F|GLD|IAU)$/.test(d.symbol)) return 'us_gold';
  return d.currency === 'THB' ? 'th_stock' : d.symbol ? 'us_stock' : 'other';
}
function match(d) {
  const same = s => state.items.find(x => x.symbol && x.symbol === s);
  return (d.symbol && (same(d.symbol) || same(d.symbol + '.BK') || same(d.symbol + '-USD'))) || (d.name && state.items.find(x => !d.symbol && x.name === d.name)) || null;
}
function showImport({ items, ignored }) {
  pending = items.map(d => ({ d, cur: match(d) }));
  $('#impMsg').textContent = items.length ? `พบ ${items.length} ตัว ตรวจก่อนบันทึก` + (ignored.length ? ` · คอลัมน์ที่ไม่รู้จัก: ${ignored.join(', ')}` : '')
    : 'อ่านไม่เจอข้อมูล ต้องมีหัวคอลัมน์ เช่น Symbol, Bear, Base, Bull, MOS, Buy, Sell หรือเป็น JSON จาก deep dive';
  $('#impList').innerHTML = pending.map(({ d, cur }) => `<div class="trow"><div class="top"><b>${esc(d.symbol || d.name)}</b><span class="tag">${cur ? 'อัปเดต' : 'ใหม่ · ' + TYPES[guessType(d)].label}</span></div>
    <span class="small muted">Bear ${fmt(d.bear)} / Base ${fmt(d.base)} / Bull ${fmt(d.bull)} · MOS ${d.mos != null ? d.mos + '%' : '—'}</span><div class="top">${d.triggers.map(t => `<span class="act ${t.action}">${ACT[t.action]} ${sign(t)} ${fmt(t.price)}</span>`).join('')}</div>
    ${cur && cur.triggers.length && d.triggers.length ? `<span class="small stale">แทน trigger เดิม ${cur.triggers.length} อัน</span>` : ''}</div>`).join('');
  $('#impGo').hidden = !items.length;
}
const readImport = async job => { try { showImport(await job()); } catch (e) { showImport({ items: [], ignored: [] }); $('#impMsg').textContent = e.message; } };
$('#importBtn').onclick = () => { pending = []; $('#impText').value = $('#impMsg').textContent = $('#impList').innerHTML = ''; $('#impGo').hidden = true; $('#imp').showModal(); };
$('#impFile').onchange = e => { const f = e.target.files[0]; if (f) readImport(() => Importer.file(f)); e.target.value = ''; };
$('#impRead').onclick = () => readImport(() => Importer.text($('#impText').value));
$('#impGo').onclick = () => {
  for (const { d } of pending) {
    const ts = d.triggers.map(t => ({ id: uid(), ...t })), cur = match(d);
    if (cur) { // blanks in the import never erase what is already there
      const merged = { bear: d.bear ?? cur.bear, base: d.base ?? cur.base, bull: d.bull ?? cur.bull };
      keepHist(cur, merged); Object.assign(cur, merged);
      if (d.mos != null) cur.mos = d.mos;
      ['name', 'thesis', 'url', 'asof', 'currency'].forEach(k => { if (d[k]) cur[k] = d[k]; });
      if (ts.length) cur.triggers = ts.map(t => { const o = cur.triggers.find(x => x.action === t.action && x.op === t.op && x.price === t.price); return o ? { ...o, look: t.look || o.look, why: t.why || o.why } : t; });
    } else {
      const type = guessType(d);
      state.items.push({ id: uid(), type, symbol: fixSymbol(d.symbol, type), name: d.name || (TYPES[type].manual ? d.symbol : ''), currency: d.currency || TYPES[type].cur || '', manual: null, bear: d.bear, base: d.base, bull: d.bull, mos: d.mos, thesis: d.thesis, url: d.url, asof: d.asof, triggers: ts, checks: [], hist: [] });
    }
  }
  const n = pending.length; persist(); $('#imp').close(); show('list'); render(); refresh(); toast(`บันทึก ${n} ตัวแล้ว`);
};

// ---------- settings ----------
function fillSettings() {
  const s = state.settings;
  if (!s.key) { s.key = Secure.toB64(crypto.getRandomValues(new Uint8Array(24))).replace(/[+/=]/g, 'x'); saveLocal(); }
  $('#setUrl').value = s.url; $('#setNotes').checked = s.notes; $('#setDive').value = s.dive; $('#setDays').value = s.days; $('#setLock').value = s.lock;
  $('#ghRepo').value = s.gh.repo; $('#ghToken').value = s.gh.token;
  $('#pushOn').textContent = s.push ? 'ปิดแจ้งเตือนเครื่องนี้' : 'เปิดแจ้งเตือน';
  $('#pushTest').disabled = !s.push;
  $('#pkBtn').hidden = !Passkey.supported(); $('#pkBtn').textContent = Passkey.isSet() ? 'ปิดปลดล็อกด้วยลายนิ้วมือ / ใบหน้า' : 'เปิดปลดล็อกด้วยลายนิ้วมือ / ใบหน้า';
  if (!ghOn()) $('#syncText').textContent = 'ยังไม่ได้เชื่อมต่อ';
}
async function pushStatus() {
  if (!state.settings.push) { $('#pushMsg').textContent = 'ยังไม่ได้เปิดแจ้งเตือนในเครื่องนี้'; return; }
  try {
    const d = await api('status'), l = d.last;
    const late = l && Date.now() - l.at > 2.5 * 3600e3;
    $('#pushMsg').textContent = !l ? 'เปิดแล้ว รอ worker เช็กรอบแรก (ทุก 2 ชม.)' : `${late ? '⚠ worker ไม่ได้เช็กตามรอบ ตรวจ Cron Trigger · ' : ''}เช็กล่าสุด ${clock(l.at)} · ดูราคา ${l.checked} ตัว · ส่งเตือน ${l.fired}${l.failed.length ? ' · ดึงไม่ได้: ' + l.failed.join(', ') : ''}${l.error ? ' · ⚠ ' + l.error : ''}`;
  } catch (e) { $('#pushMsg').textContent = '⚠ ' + e.message; }
}
$('#saveUrl').onclick = async () => {
  const u = $('#setUrl').value.trim().replace(/\/+$/, '');
  if (!WORKER_RE.test(u)) { $('#urlMsg').textContent = 'URL ต้องเป็นแบบ https://ชื่อ.ชื่อบัญชี.workers.dev'; return; }
  state.settings.url = u; persist(); $('#urlMsg').textContent = 'กำลังทดสอบ…';
  const q = (await fetchQuotes(['AAPL'])).AAPL;
  $('#urlMsg').textContent = q ? `ดึงราคาได้ (AAPL ${fmt(q.price)})` : 'บันทึกแล้ว แต่ดึงราคาไม่ได้ ตรวจ URL อีกครั้ง';
  render(); if (q) refresh();
};
$('#copyWorker').onclick = async () => { try { const r = await fetch('worker/watch-worker.js'); if (!r.ok) throw 0; copy(await r.text(), 'คัดลอกโค้ดแล้ว'); } catch { toast('โหลดโค้ดไม่ได้'); } };
$('#copyKey').onclick = () => copy(state.settings.key, 'คัดลอกกุญแจแล้ว');
// Port Monitor's service worker covers this folder too, so serviceWorker.ready can return the wrong one
let swReg = null;
async function ourWorker() {
  const reg = await swReg;
  if (!reg) throw new Error('ติดตั้งตัวรับแจ้งเตือนไม่ได้ ปิดแล้วเปิดแอปใหม่');
  const w = reg.active || reg.waiting || reg.installing;
  if (w && w.state !== 'activated') await new Promise(done => { w.addEventListener('statechange', () => { if (w.state === 'activated') done(); }); });
  return reg;
}
const within = (job, ms, msg) => Promise.race([job, new Promise((_, no) => setTimeout(() => no(new Error(msg)), ms))]);
var PERMISSION_WAIT = 30000;
$('#pushOn').onclick = async () => {
  const msg = t => { $('#pushMsg').textContent = t; }, s = state.settings;
  $('#pushOn').disabled = true;
  try {
    if (!('serviceWorker' in navigator) || !window.PushManager || !window.Notification) throw new Error('เบราว์เซอร์นี้ยังรับแจ้งเตือนไม่ได้ ถ้าเป็น iPhone ให้เพิ่มไปยังหน้าจอโฮมแล้วเปิดจากไอคอน');
    if (s.push) {
      const reg = await within(ourWorker(), 15000, 'ตัวรับแจ้งเตือนไม่ตอบ ปิดแล้วเปิดแอปใหม่');
      const sub = await reg.pushManager.getSubscription();
      if (sub) { await api('unsubscribe', { sub: sub.toJSON() }); await sub.unsubscribe(); }
      s.push = false; saveLocal();
    } else {
      // ask first: iPhone allows the question only right after a tap
      const blocked = 'มือถือบล็อกแจ้งเตือนของเว็บนี้อยู่ เปิดได้ที่ ตั้งค่ามือถือ → แอป → เบราว์เซอร์นี้ (หรือ PriceWatch) → การแจ้งเตือน';
      if (Notification.permission === 'denied') throw new Error(blocked);
      msg('ขั้น 1/3 รอคุณกด "อนุญาต"…');
      if (await within(Notification.requestPermission(), PERMISSION_WAIT, 'ไม่มีหน้าต่างให้กดอนุญาต · ' + blocked) !== 'granted') throw new Error(blocked);
      if (!s.url) throw new Error('ใส่ URL ของ worker ก่อน');
      msg('ขั้น 2/3 เชื่อมกับ worker…');
      const reg = await within(ourWorker(), 15000, 'ตัวรับแจ้งเตือนไม่ตอบ ปิดแล้วเปิดแอปใหม่');
      const { key } = await api('key').catch(e => { throw new Error(/ตอบกลับ|ติดต่อ/.test(e.message) ? 'URL นี้ดึงราคาได้อย่างเดียว ต้องสร้าง worker ตัวใหม่ตามขั้นตอนด้านบน' : e.message); });
      for (const g of await navigator.serviceWorker.getRegistrations()) { // earlier key, or made on Port Monitor's worker by mistake
        const old = await g.pushManager.getSubscription();
        if (old) { await api('unsubscribe', { sub: old.toJSON() }); await old.unsubscribe(); }
      }
      msg('ขั้น 3/3 ลงทะเบียนเครื่องนี้…');
      const sub = await within(reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: Secure.fromB64(key.replace(/-/g, '+').replace(/_/g, '/')) }), 30000, 'ลงทะเบียนกับบริการแจ้งเตือนของเบราว์เซอร์ไม่ได้ ลองใหม่');
      await api('subscribe', { sub: sub.toJSON() });
      s.push = true; saveLocal();
      await sendWatch();
    }
    fillSettings(); await pushStatus();
  } catch (e) { msg('⚠ ' + e.message); }
  $('#pushOn').disabled = false;
};
$('#pushTest').onclick = async () => {
  const msg = t => { $('#pushMsg').textContent = t; };
  msg('กำลังส่ง…');
  try {
    const r = await api('test', {});
    msg(r.ok ? 'worker ส่งออกแล้ว ถ้าไม่เด้งใน 1 นาที ให้เช็กการแจ้งเตือนของเบราว์เซอร์/PriceWatch และโหมดห้ามรบกวนในตั้งค่ามือถือ' : r.devices ? '⚠ ส่งไม่สำเร็จ: ' + (r.error || 'ไม่ทราบสาเหตุ') : '⚠ worker ยังไม่รู้จักเครื่องนี้ ปิดแล้วเปิดแจ้งเตือนใหม่');
  } catch (e) { msg('⚠ ' + e.message); }
};
$('#setNotes').onchange = e => { state.settings.notes = e.target.checked; persist(); };
$('#saveDive').onclick = () => {
  const u = $('#setDive').value.trim(), n = Number($('#setDays').value);
  if (u && !/^https:\/\//i.test(u)) { toast('ลิงก์ต้องขึ้นต้นด้วย https://'); return; }
  state.settings.dive = u; state.settings.days = n >= 1 ? Math.min(n, 730) : 90; persist(); fillSettings(); render(); toast('บันทึกแล้ว');
};
$('#ghSave').onclick = () => {
  Object.assign(state.settings.gh, { repo: $('#ghRepo').value.trim(), token: $('#ghToken').value.trim() });
  saveLocal(); if (!ghOn()) { toast('ใส่ repo แบบ ชื่อ/repo และ Token'); return; }
  sha = null; pullNow();
};
$('#pkBtn').onclick = async () => {
  if (Passkey.isSet()) Passkey.disable();
  else try { await Passkey.enable(Secure.currentPassphrase()); toast('เปิดแล้ว'); } catch (e) { toast(e.message === 'unsupported' ? 'เครื่องนี้ไม่รองรับ' : 'เปิดไม่สำเร็จ'); }
  fillSettings();
};
$('#setLock').onchange = e => { state.settings.lock = Math.max(0, Number(e.target.value) || 0); saveLocal(); };
$('#exportBtn').onclick = () => {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify({ items: state.items }, null, 1)], { type: 'application/json' }));
  a.download = 'pricewatch-' + new Date().toISOString().slice(0, 10) + '.json'; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
};

// ---------- wiring ----------
let toastTimer;
function toast(m) {
  const t = $('#toast'), top = $$('dialog[open]').pop() || document.body;
  if (t.parentNode !== top) top.append(t); // an open dialog covers everything outside it
  t.textContent = m; t.classList.add('show'); clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), 3200);
}
function show(view) {
  $$('.view').forEach(v => v.classList.toggle('active', v.id === 'view-' + view));
  $$('.tabbar [data-view]').forEach(b => b.classList.toggle('on', b.dataset.view === view));
  $('#addBtn').hidden = view !== 'list'; scrollTo(0, 0);
  if (view === 'settings') pushStatus();
}
$$('.tabbar [data-view]').forEach(b => { b.onclick = () => show(b.dataset.view); });
$('#setupBtn').onclick = () => show('settings');
$('#addBtn').onclick = () => openEdit(null);
$('#refreshBtn').onclick = () => refresh(true);
$('#lockBtn').onclick = () => location.reload();
$('#filters').onclick = e => { const b = e.target.closest('[data-f]'); if (b) { filter = b.dataset.f; render(); } };
$('#rows').onclick = e => { const b = e.target.closest('[data-id]'); if (b) openDetail(b.dataset.id); };
$('#remind').onclick = e => {
  const b = e.target.closest('[data-copy]'); if (!b) return;
  copyPrompt(state.items.filter(i => { const v = view(i); return b.dataset.copy === 'hit' ? v.hits.length : b.dataset.copy === 'due' ? v.due : true; }));
};
$$('dialog').forEach(d => d.addEventListener('click', e => {
  if (e.target.closest('[data-close]') || (e.target === d && d.id === 'detail')) d.close();
}));
$$('dialog').forEach(d => d.addEventListener('close', () => { if (d.contains($('#toast'))) document.body.append($('#toast')); }));

let wanted = '';
function openSymbol(s) { const i = s && state.items.find(x => x.symbol === s); if (i) { $$('dialog[open]').forEach(d => d.close()); show('list'); openDetail(i.id); } }
if (location.hash.startsWith('#t=')) { try { wanted = decodeURIComponent(location.hash.slice(3)); } catch { /* bad link */ } history.replaceState(null, '', location.pathname); }
if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
  swReg = navigator.serviceWorker.register('sw.js').catch(() => null);
  navigator.serviceWorker.addEventListener('message', e => {
    if (!e.data || !e.data.open || $('#edit').open) return; // never throw away a half-typed form
    if (Secure.isUnlocked()) openSymbol(e.data.open); else wanted = e.data.open;
  });
}

let hiddenAt = 0;
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { hiddenAt = Date.now(); return; }
  if (!Secure.isUnlocked()) return;
  const m = Number(state.settings.lock) || 0;
  if (m && hiddenAt && Date.now() - hiddenAt > m * 60000) { location.reload(); return; }
  if (ghOn()) pullNow();
  if (isStale()) refresh();
});
setInterval(() => { if (!document.hidden && Secure.isUnlocked() && isStale()) refresh(); }, 60000);

// ---------- install as an app ----------
let installEvt = null;
const IKEY = 'pricewatch.installDismissed';
const standalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
function showInstall() {
  let off = false; try { off = !!localStorage.getItem(IKEY); } catch { /* private mode */ }
  const ios = /iphone|ipad|ipod/i.test(navigator.userAgent);
  $('#installCard').hidden = standalone() || off;
  $('#installBtn').hidden = !installEvt; $('#installHow').hidden = !!installEvt;
  $('#installHow').textContent = ios ? 'กดปุ่มแชร์ของ Safari → เพิ่มไปยังหน้าจอโฮม' : 'เปิดเมนูของเบราว์เซอร์ → เพิ่มลงในหน้าจอหลัก / ติดตั้งแอป';
}
window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); installEvt = e; showInstall(); });
window.addEventListener('appinstalled', () => { installEvt = null; $('#installCard').hidden = true; });
$('#installBtn').onclick = async () => { if (!installEvt) return; installEvt.prompt(); await installEvt.userChoice.catch(() => {}); installEvt = null; showInstall(); };
$('#installClose').onclick = () => { try { localStorage.setItem(IKEY, '1'); } catch { /* private mode */ } $('#installCard').hidden = true; };
showInstall();

function showLock() {
  const setup = !Secure.hasVault(), pk = !setup && Passkey.isSet();
  $('#lock').hidden = false;
  $('#lockTitle').textContent = setup ? 'ตั้งรหัสผ่าน' : 'ปลดล็อก';
  $('#lockMsg').textContent = setup ? 'รหัสผ่านนี้แยกจาก Port Monitor (จะตั้งเหมือนกันก็ได้) ใช้เข้ารหัสข้อมูล ถ้าลืมจะกู้ไม่ได้' : 'ใส่รหัสผ่านเพื่อดูรายการ';
  $('#lockPass2Wrap').hidden = !setup; $('#lockPass').autocomplete = setup ? 'new-password' : 'current-password';
  $('#lockReset').hidden = setup; $('#lockPasskey').hidden = !pk; $('#lockSubmit').textContent = setup ? 'เริ่มใช้งาน' : 'ปลดล็อก';
  if (!Secure.available()) { $('#lockMsg').textContent = 'ต้องเปิดผ่าน https:// เท่านั้น'; $('#lockSubmit').disabled = true; }
}
async function unlock(pass) {
  const b = $('#lockSubmit'); $('#lockErr').textContent = ''; b.disabled = true;
  try {
    if (!Secure.hasVault()) {
      if (pass.length < 8) throw new Error('รหัสผ่านต้องยาวอย่างน้อย 8 ตัวอักษร');
      if (pass !== $('#lockPass2').value) throw new Error('รหัสผ่านทั้งสองช่องไม่ตรงกัน');
      await Secure.setup(pass, vaultData());
    } else adopt(await Secure.unlock(pass));
    $('#lockPass').value = $('#lockPass2').value = ''; $('#lock').hidden = true;
    document.body.classList.add('unlocked');
    fillSettings(); showStatus(); render();
    if (isStale() || state.items.some(i => i.symbol && i.manual == null && !state.quotes[i.symbol])) refresh();
    if (ghOn()) pullNow();
    if (wanted) { openSymbol(wanted); wanted = ''; }
  } catch (e) { $('#lockErr').textContent = e.message; }
  b.disabled = false;
}
$('#lockForm').addEventListener('submit', e => { e.preventDefault(); unlock($('#lockPass').value); });
$('#lockPasskey').onclick = async () => { try { await unlock(await Passkey.unlock()); } catch (e) { if (e.name !== 'NotAllowedError') $('#lockErr').textContent = 'ใช้ไม่สำเร็จ ใส่รหัสผ่านแทน'; } };
$('#lockReset').onclick = () => { if (confirm('ล้างข้อมูล Price Watch ในเครื่องนี้? (ไม่กระทบ Port Monitor)')) { Secure.wipe(); location.reload(); } };
showLock();
