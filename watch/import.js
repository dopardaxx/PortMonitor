/* Price Watch — reads Excel (.xlsx), CSV, pasted tables and the JSON block from a deep-dive chat.
   Everything is parsed in the browser; files are never uploaded. */
'use strict';

const Importer = (() => {
  // ---------- xlsx (a zip of XML) ----------
  async function unzip(buf) {
    const dv = new DataView(buf), u8 = new Uint8Array(buf), td = new TextDecoder();
    let e = buf.byteLength - 22;
    while (e >= 0 && dv.getUint32(e, true) !== 0x06054b50) e--;
    if (e < 0) throw new Error('ไฟล์นี้ไม่ใช่ .xlsx (ถ้าเป็น .xls ให้บันทึกเป็น .xlsx ก่อน)');
    const files = new Map();
    let p = dv.getUint32(e + 16, true);
    for (let n = dv.getUint16(e + 10, true); n > 0; n--) {
      const nl = dv.getUint16(p + 28, true);
      files.set(td.decode(u8.subarray(p + 46, p + 46 + nl)), { method: dv.getUint16(p + 10, true), size: dv.getUint32(p + 20, true), at: dv.getUint32(p + 42, true) });
      p += 46 + nl + dv.getUint16(p + 30, true) + dv.getUint16(p + 32, true);
    }
    return async name => {
      const f = files.get(name);
      if (!f) return null;
      const start = f.at + 30 + dv.getUint16(f.at + 26, true) + dv.getUint16(f.at + 28, true);
      const raw = u8.subarray(start, start + f.size);
      if (f.method === 0) return td.decode(raw);
      return new Response(new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).text();
    };
  }
  const xml = s => new DOMParser().parseFromString(s, 'application/xml');
  const tags = (n, t) => [...n.getElementsByTagNameNS('*', t)];
  const colNo = ref => [...ref.replace(/\d/g, '')].reduce((a, c) => a * 26 + c.charCodeAt(0) - 64, 0) - 1;

  // -> [{ name, rows: [[cell]] }]
  async function readXlsx(buf) {
    const file = await unzip(buf);
    const wb = await file('xl/workbook.xml');
    if (!wb) throw new Error('อ่านไฟล์ Excel ไม่ได้');
    const rels = {};
    tags(xml(await file('xl/_rels/workbook.xml.rels')), 'Relationship').forEach(r => { rels[r.getAttribute('Id')] = r.getAttribute('Target'); });
    const ss = await file('xl/sharedStrings.xml');
    // skip phonetic hints (rPh), keep rich-text runs
    const text = n => tags(n, 't').filter(t => t.parentNode.localName !== 'rPh').map(t => t.textContent).join('');
    const strings = ss ? tags(xml(ss), 'si').map(text) : [];
    const out = [];
    for (const s of tags(xml(wb), 'sheet')) {
      const target = rels[s.getAttribute('r:id') || s.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'id')];
      const src = target && await file(target.startsWith('/') ? target.slice(1) : 'xl/' + target);
      if (!src) continue;
      const rows = tags(xml(src), 'row').map(r => {
        const row = [];
        tags(r, 'c').forEach((c, i) => {
          const t = c.getAttribute('t'), v = tags(c, 'v')[0];
          const val = t === 'inlineStr' ? text(c) : !v ? '' : t === 's' ? strings[+v.textContent] ?? '' : t === 'e' ? '' : v.textContent;
          row[c.getAttribute('r') ? colNo(c.getAttribute('r')) : i] = val;
        });
        return Array.from(row, x => x ?? '');
      });
      out.push({ name: s.getAttribute('name') || '', rows });
    }
    return out;
  }

  // CSV or a table copied from Excel (tabs); quotes may contain separators and line breaks
  function readTable(str) {
    const sep = str.includes('\t') ? '\t' : ',';
    const rows = [[]];
    let cell = '', q = false;
    const end = () => { rows[rows.length - 1].push(cell); cell = ''; };
    str = str.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
    for (let i = 0; i < str.length; i++) {
      const c = str[i];
      if (q) { if (c === '"') { if (str[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; }
      else if (c === '"' && cell === '') q = true;
      else if (c === sep) end();
      else if (c === '\n') { end(); rows.push([]); }
      else cell += c;
    }
    end();
    return rows;
  }

  // ---------- column names people actually use ----------
  const COLS = [
    ['symbol', /^(symbol|ticker|หุ้น|ชื่อหุ้น|สัญลักษณ์|ตัวย่อ|สินทรัพย์|asset|stock|code)$/],
    ['name', /^(name|ชื่อ|ชื่อเต็ม|ชื่อบริษัท|company|company name)$/],
    ['type', /^(type|ประเภท|ประเภทสินทรัพย์|asset type|asset class|หมวด)$/],
    ['currency', /^(currency|สกุลเงิน|ccy|cur)$/],
    ['action', /^(action|trigger|trigger type|signal|คำสั่ง|สัญญาณ|การกระทำ)$/],
    ['op', /^(op|condition|เงื่อนไข|operator)$/],
    ['tprice', /^(trigger price|target|target price|alert|alert price|price trigger|ราคา trigger|ราคาเป้า|ราคาเป้าหมาย|เป้า|ราคาเตือน)$/],
    ['buy', /^(buy|buy price|buy below|buy zone|entry|ราคาซื้อ|ซื้อ|จุดซื้อ)$/],
    ['sell', /^(sell|sell price|sell above|sell zone|take profit|tp|exit|ราคาขาย|ขาย|จุดขาย)$/],
    ['observe', /^(observe|observe price|watch|watch price|เฝ้าดู|ราคาเฝ้าดู|จับตา)$/],
    ['bear', /^(bear|bear case|bare|bare case|bear value|กรณีแย่)$/],
    ['base', /^(base|base case|fair value|fv|intrinsic value|มูลค่าเหมาะสม|มูลค่าที่เหมาะสม|กรณีฐาน)$/],
    ['bull', /^(bull|bull case|bull value|กรณีดี)$/],
    ['mos', /^(mos|mos %|mos%|margin of safety|required mos|ส่วนเผื่อความปลอดภัย)$/],
    ['look', /^(look|what to watch|what to check|check|checklist|ต้องดูอะไร|ดูอะไร|สิ่งที่ต้องดู|คำบรรยาย|รายละเอียด|description)$/],
    ['why', /^(why|reason|because|เพราะอะไร|เหตุผล|ทำไม)$/],
    ['thesis', /^(thesis|investment thesis|note|notes|หมายเหตุ|สรุป)$/],
    ['url', /^(url|link|deep dive|deepdive|ลิงก์)$/],
    ['asof', /^(as of|asof|date|updated|วันที่|อัปเดต)$/],
  ];
  const norm = s => String(s ?? '').toLowerCase().replace(/[_\n]+/g, ' ').replace(/\((?!%)[^)]*\)/g, '').replace(/[:*]/g, '').replace(/\s+/g, ' ').trim();
  const field = h => { const c = COLS.find(([, re]) => re.test(norm(h))); return c ? c[0] : null; };

  function num(v) {
    if (typeof v === 'number') return isFinite(v) ? v : null;
    const s = String(v ?? '').replace(/[,\s฿$]/g, '').replace(/(THB|USD|บาท)$/i, '').replace(/^[<>≤≥=]+/, '');
    return /^-?\d+(\.\d+)?(e[+-]?\d+)?$/i.test(s) ? Number(s) : null;
  }
  const pos = v => { const n = num(v); return n != null && n > 0 ? n : null; };
  // 25, "25%" and Excel's 0.25 all mean 25%
  function pct(v) {
    const hasSign = /%/.test(String(v ?? '')), n = num(String(v ?? '').replace('%', ''));
    if (n == null || n < 0) return null;
    const p = !hasSign && n < 1 ? n * 100 : n;
    return p < 100 ? Math.round(p * 100) / 100 : null;
  }
  function action(v) {
    const s = norm(v);
    if (/buy|ซื้อ|สะสม|accumulate/.test(s)) return 'buy';
    if (/sell|ขาย|trim|take profit/.test(s)) return 'sell';
    if (/observe|watch|ดู|จับตา|hold/.test(s)) return 'observe';
    return null;
  }
  function opOf(v, act) {
    const s = norm(v);
    if (/>|≥|above|over|สูงกว่า|เหนือ|ขึ้น/.test(s)) return '>=';
    if (/<|≤|below|under|ต่ำกว่า|ใต้|ลง/.test(s)) return '<=';
    return act === 'sell' ? '>=' : '<=';
  }
  const str = v => String(v ?? '').trim().slice(0, 2000);
  const link = v => { try { const u = new URL(str(v)); return u.protocol === 'https:' ? u.href : ''; } catch { return ''; } };
  function day(v) { // Excel stores dates as day numbers
    const n = num(v);
    if (n > 30000 && n < 80000) return new Date(Date.UTC(1899, 11, 30) + n * 864e5).toISOString().slice(0, 10);
    const m = /^(\d{4}-\d{2}-\d{2})/.exec(str(v));
    return m ? m[1] : '';
  }

  // rows -> drafts, one per symbol; several rows for one symbol become several triggers
  function fromRows(rows) {
    let hi = -1, map = [];
    for (let i = 0; i < Math.min(rows.length, 30); i++) {
      const m = rows[i].map(field);
      if (m.filter(Boolean).length >= 2 && (m.includes('symbol') || m.includes('name'))) { hi = i; map = m; break; }
    }
    if (hi < 0) return { items: [], ignored: [] };
    const ignored = rows[hi].filter((h, i) => !map[i] && str(h)).map(str);
    const bySym = new Map();
    let prev = '';
    for (const r of rows.slice(hi + 1)) {
      const o = {};
      map.forEach((f, i) => { if (f && o[f] == null && str(r[i]) !== '') o[f] = r[i]; });
      if (!Object.keys(o).length) continue;
      const sym = str(o.symbol || o.name) || prev; // merged cells leave the symbol blank on later rows
      if (!sym) continue;
      prev = sym;
      const triggers = [];
      const act = action(o.action);
      if (act && pos(o.tprice)) triggers.push({ action: act, op: opOf(o.op ?? o.tprice, act), price: pos(o.tprice) });
      ['buy', 'sell', 'observe'].forEach(a => { if (pos(o[a])) triggers.push({ action: a, op: opOf(o[a], a), price: pos(o[a]) }); });
      triggers.forEach(t => { t.look = str(o.look); t.why = str(o.why); });
      const d = clean({ ...o, symbol: o.symbol ? sym : '', name: o.name || (o.symbol ? '' : sym), triggers });
      const cur = bySym.get(sym);
      if (cur) { cur.triggers.push(...d.triggers); Object.keys(d).forEach(k => { if (cur[k] == null || cur[k] === '') cur[k] = d[k]; }); }
      else if (d.symbol || d.name) bySym.set(sym, d);
    }
    return { items: [...bySym.values()], ignored };
  }

  function clean(o) {
    return {
      symbol: str(o.symbol).toUpperCase().slice(0, 30), name: str(o.name).slice(0, 80), type: str(o.type), currency: str(o.currency).toUpperCase().slice(0, 3),
      bear: pos(o.bear ?? o.bare), base: pos(o.base), bull: pos(o.bull), mos: pct(o.mos), thesis: str(o.thesis), url: link(o.url), asof: day(o.asof),
      triggers: (Array.isArray(o.triggers) ? o.triggers : []).map(t => {
        const a = action(t && t.action), p = pos(t && t.price);
        return a && p ? { action: a, op: opOf(t.op, a), price: p, look: str(t.look), why: str(t.why) } : null;
      }).filter(Boolean),
    };
  }

  // a chat answer: find the JSON inside, with or without ``` fences
  function fromJson(text) {
    const tries = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].map(m => m[1]);
    const a = text.search(/[[{]/), b = Math.max(text.lastIndexOf(']'), text.lastIndexOf('}'));
    if (a >= 0 && b > a) tries.push(text.slice(a, b + 1));
    for (const t of tries.reverse()) {
      try {
        const d = JSON.parse(t.replace(/[\u201c\u201d]/g, '"').replace(/\u00a0/g, ' '));
        const items = (Array.isArray(d) ? d : d.items || [d]).filter(x => x && typeof x === 'object').map(clean).filter(x => x.symbol || x.name);
        if (items.length) return items;
      } catch { /* try the next candidate */ }
    }
    return null;
  }

  return {
    async file(f) {
      if (/\.xlsx$|\.xlsm$/i.test(f.name)) {
        const res = (await readXlsx(await f.arrayBuffer())).map(s => ({ sheet: s.name, ...fromRows(s.rows) }));
        const items = [], ignored = new Set();
        res.forEach(r => {
          r.ignored.forEach(x => ignored.add(x));
          r.items.forEach(n => { // the same symbol on several sheets is one item
            const cur = items.find(x => (x.symbol || x.name) === (n.symbol || n.name));
            if (!cur) items.push(n);
            else { cur.triggers.push(...n.triggers); Object.keys(n).forEach(k => { if (cur[k] == null || cur[k] === '') cur[k] = n[k]; }); }
          });
        });
        return { items, ignored: [...ignored] };
      }
      if (/\.xls$/i.test(f.name)) throw new Error('ไฟล์ .xls รุ่นเก่าอ่านไม่ได้ ให้บันทึกเป็น .xlsx ก่อน');
      return this.text(await f.text());
    },
    text(t) {
      const j = fromJson(t);
      return j ? { items: j, ignored: [] } : fromRows(readTable(t));
    },
    num, pct,
  };
})();
