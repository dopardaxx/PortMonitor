/* Port Monitor — encryption + GitHub sync.
   - Everything sensitive (holdings, settings, GitHub token) is stored encrypted in localStorage
     with AES-256-GCM, using a key derived from the user's passphrase (PBKDF2-SHA256, 310k rounds).
   - The copy pushed to GitHub is encrypted the same way, and never contains the GitHub token.
   - The passphrase is never stored or sent anywhere. Lose it and the data cannot be recovered. */
'use strict';

const Secure = (() => {
  const VAULT_KEY = 'portmonitor.vault.v1';
  const ITER = 310000;
  const te = new TextEncoder(), td = new TextDecoder();

  let passphrase = null;           // in memory only, while unlocked
  const keyCache = new Map();      // salt(b64) -> CryptoKey
  let vaultSalt = null;

  const toB64 = buf => {
    const bytes = new Uint8Array(buf);
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
  };
  const fromB64 = b64 => Uint8Array.from(atob(b64), c => c.charCodeAt(0));
  const utf8ToB64 = str => toB64(te.encode(str));
  const b64ToUtf8 = b64 => td.decode(fromB64(b64.replace(/\s/g, '')));

  async function deriveKey(pass, saltB64) {
    const cacheKey = pass === passphrase ? saltB64 : null;
    if (cacheKey && keyCache.has(cacheKey)) return keyCache.get(cacheKey);
    const base = await crypto.subtle.importKey('raw', te.encode(pass), 'PBKDF2', false, ['deriveKey']);
    const key = await crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt: fromB64(saltB64), iterations: ITER, hash: 'SHA-256' },
      base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    if (cacheKey) keyCache.set(cacheKey, key);
    return key;
  }

  async function seal(obj, pass, saltB64) {
    const key = await deriveKey(pass, saltB64);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, te.encode(JSON.stringify(obj)));
    return { app: 'portmonitor', v: 1, kdf: 'PBKDF2-SHA256', iter: ITER, salt: saltB64, iv: toB64(iv), ct: toB64(ct) };
  }

  async function open(blob, pass) {
    if (!blob || blob.app !== 'portmonitor' || !blob.ct) throw new Error('รูปแบบข้อมูลไม่ถูกต้อง');
    const key = await deriveKey(pass, blob.salt);
    try {
      const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64(blob.iv) }, key, fromB64(blob.ct));
      return JSON.parse(td.decode(pt));
    } catch { throw new Error('รหัสผ่านไม่ถูกต้อง'); }
  }

  const newSalt = () => toB64(crypto.getRandomValues(new Uint8Array(16)));

  function readVault() {
    try { return JSON.parse(localStorage.getItem(VAULT_KEY) || 'null'); } catch { return null; }
  }

  return {
    available: () => !!(window.crypto && crypto.subtle),
    hasVault: () => !!readVault(),
    isUnlocked: () => passphrase != null,

    async setup(pass, initialData) {
      passphrase = pass;
      vaultSalt = newSalt();
      await this.saveVault(initialData);
    },
    async unlock(pass) {
      const blob = readVault();
      const data = await open(blob, pass);   // throws on wrong passphrase
      passphrase = pass;
      vaultSalt = blob.salt;
      return data;
    },
    async saveVault(data) {
      if (passphrase == null) throw new Error('locked');
      const blob = await seal(data, passphrase, vaultSalt);
      try { localStorage.setItem(VAULT_KEY, JSON.stringify(blob)); }
      catch { throw new Error('บันทึกในเครื่องไม่ได้ (พื้นที่เต็มหรือโหมดส่วนตัว)'); }
    },
    async changePassphrase(newPass, data) {
      Passkey.disable(); // it wraps the old passphrase
      passphrase = newPass;
      keyCache.clear();
      vaultSalt = newSalt();
      await this.saveVault(data);
    },
    // remote copy: same passphrase, its own salt is fine
    sealRemote: data => seal(data, passphrase, vaultSalt),
    openRemote: (blob, pass) => open(blob, pass ?? passphrase),
    currentPassphrase: () => passphrase,
    wipe() {
      try { localStorage.removeItem(VAULT_KEY); } catch { /* ignore */ }
      Passkey.disable();
      passphrase = null; keyCache.clear();
    },
    utf8ToB64, b64ToUtf8, toB64, fromB64,
  };
})();

/* GitHub Contents API. The token stays on this device and is only ever sent to api.github.com. */
const GitHubSync = (() => {
  const API = 'https://api.github.com';
  const encPath = p => p.split('/').map(encodeURIComponent).join('/');

  async function call(cfg, method, body) {
    const res = await fetch(`${API}/repos/${cfg.repo}/contents/${encPath(cfg.path)}`, {
      method,
      cache: 'no-store',
      headers: {
        'Accept': 'application/vnd.github+json',
        'Authorization': `Bearer ${cfg.token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      referrerPolicy: 'no-referrer',
    });
    if (res.status === 404 && method === 'GET') return null;
    if (!res.ok) {
      const msg = {
        401: 'Token ไม่ถูกต้องหรือหมดอายุ',
        403: 'Token ไม่มีสิทธิ์เขียน repo นี้ (ต้องให้สิทธิ์ Contents: Read and write)',
        404: 'ไม่พบ repo (เช็กชื่อ หรือ Token ไม่ได้เลือก repo นี้)',
        409: 'conflict', 422: 'conflict',
      }[res.status];
      const err = new Error(msg || `GitHub ตอบกลับ ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return res.json();
  }

  return {
    valid: cfg => !!(cfg && cfg.token && /^[\w.-]+\/[\w.-]+$/.test(cfg.repo || '') && cfg.path),
    async pull(cfg) {
      const r = await call(cfg, 'GET');
      if (!r) return null;
      if (r.type !== 'file' || r.content == null) throw new Error('path นี้ไม่ใช่ไฟล์');
      return { sha: r.sha, blob: JSON.parse(Secure.b64ToUtf8(r.content)) };
    },
    async push(cfg, blob, sha) {
      const content = Secure.utf8ToB64(JSON.stringify(blob));
      const body = { message: 'Update portfolio (encrypted)', content, ...(sha ? { sha } : {}) };
      try {
        const r = await call(cfg, 'PUT', body);
        return r.content.sha;
      } catch (e) {
        if (e.status !== 409 && e.status !== 422) throw e;
        const cur = await call(cfg, 'GET');           // stale sha: retry once on top of the latest
        const r = await call(cfg, 'PUT', { ...body, sha: cur ? cur.sha : undefined });
        return r.content.sha;
      }
    },
  };
})();

/* Unlock with fingerprint / face (passkey + WebAuthn PRF).
   The passkey produces a secret only after biometric check; that secret encrypts a copy of the
   passphrase on this device. No passkey secret, no passphrase: the data stays encrypted as before. */
const Passkey = (() => {
  const KEY = 'portmonitor.passkey.v1';
  const te = new TextEncoder(), td = new TextDecoder();
  const rnd = n => crypto.getRandomValues(new Uint8Array(n));
  const read = () => { try { return JSON.parse(localStorage.getItem(KEY) || 'null'); } catch { return null; } };

  async function wrapKey(prf) {
    const base = await crypto.subtle.importKey('raw', prf, 'HKDF', false, ['deriveKey']);
    return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: te.encode('portmonitor-passkey-v1'), info: te.encode('wrap passphrase') },
      base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  }
  async function prfFromGet(idB64, saltB64) {
    const a = await navigator.credentials.get({ publicKey: {
      challenge: rnd(32), timeout: 60000, userVerification: 'required',
      allowCredentials: [{ type: 'public-key', id: Secure.fromB64(idB64) }],
      extensions: { prf: { eval: { first: Secure.fromB64(saltB64) } } },
    } });
    const r = a.getClientExtensionResults().prf;
    if (!r || !r.results || !r.results.first) throw new Error('unsupported');
    return new Uint8Array(r.results.first);
  }

  return {
    supported: () => !!(window.PublicKeyCredential && navigator.credentials && window.crypto && crypto.subtle),
    isSet: () => !!read(),
    async enable(passphrase) {
      const salt = Secure.toB64(rnd(32));
      const cred = await navigator.credentials.create({ publicKey: {
        challenge: rnd(32), timeout: 60000,
        rp: { name: 'Port Monitor' },
        user: { id: rnd(16), name: 'Port Monitor', displayName: 'Port Monitor' },
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
        authenticatorSelection: { authenticatorAttachment: 'platform', residentKey: 'preferred', userVerification: 'required' },
        extensions: { prf: { eval: { first: Secure.fromB64(salt) } } },
      } });
      const id = Secure.toB64(cred.rawId);
      const ext = cred.getClientExtensionResults().prf;
      if (ext && ext.enabled === false) throw new Error('unsupported');
      // some phones only return the secret on sign-in, so ask once more
      const prf = ext && ext.results && ext.results.first ? new Uint8Array(ext.results.first) : await prfFromGet(id, salt);
      const iv = rnd(12);
      const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await wrapKey(prf), te.encode(passphrase));
      localStorage.setItem(KEY, JSON.stringify({ v: 1, id, salt, iv: Secure.toB64(iv), ct: Secure.toB64(ct) }));
    },
    async unlock() {
      const p = read();
      if (!p) throw new Error('not set');
      const prf = await prfFromGet(p.id, p.salt);
      try {
        const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: Secure.fromB64(p.iv) }, await wrapKey(prf), Secure.fromB64(p.ct));
        return td.decode(pt);
      } catch { throw new Error('ปลดล็อกด้วย passkey ไม่สำเร็จ ใช้รหัสผ่านแทน'); }
    },
    disable() { try { localStorage.removeItem(KEY); } catch { /* ignore */ } },
  };
})();
