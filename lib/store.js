'use strict';
// Saved servers on disk. Secrets (password, privateKey, passphrase) are encrypted with the injected
// encrypt/decrypt functions (Electron safeStorage = Windows DPAPI, tied to your Windows login).
const fs = require('fs');
const crypto = require('crypto');
const SECRET = ['password', 'privateKey', 'passphrase', 'sudoPassword', 'uiableToken'];
const DEFAULT_FWD = () => ({ id: 'uiable', name: 'Uiable dashboard', localPort: 8080, remoteHost: '127.0.0.1', remotePort: 8080, builtin: true, auto: false });

class Store {
  constructor(file, enc, dec) { this.file = file; this.enc = enc; this.dec = dec; this.data = { servers: [] };
    try { this.data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {} }
  save() { fs.writeFileSync(this.file + '.tmp', JSON.stringify(this.data, null, 1)); fs.renameSync(this.file + '.tmp', this.file); }
  // quick-connect servers live in memory only — never written to disk
  putTemp(s) { (this.tmp ||= new Map()).set(s.id, s); }
  rmTemp(id) { this.tmp && this.tmp.delete(id); }
  // public view: no secrets, only flags
  // secrets kept for this run only (no secure storage and the user chose "don't save passwords")
  memOf(id) { return (this.mem && this.mem.get(id)) || {}; }
  list() { const pub = s => { const o = { ...s }, m = this.memOf(s.id); for (const k of SECRET) { o['has_' + k] = !!(s[k] || m[k]); delete o[k]; } return o; };
    return [...(this.tmp ? [...this.tmp.values()] : []).map(pub), ...this.data.servers.map(pub)]; }
  full(id) { const t = this.tmp && this.tmp.get(id); if (t) return { ...t };
    const s = this.data.servers.find(x => x.id === id); if (!s) throw new Error('Server not found');
    const o = { ...s }, m = this.memOf(id); for (const k of SECRET) { if (s[k]) o[k] = this.dec(s[k]); else if (m[k]) o[k] = m[k]; } return o; }
  upsert(inp) {
    // C9: "use a saved key" — copy it from the key vault (the private key never goes to the UI)
    if (inp.keyId) { const k = this.keyFull(inp.keyId); inp = { ...inp, privateKey: k.privateKey, passphrase: k.passphrase || null, keyName: k.name }; delete inp.keyId; }
    // encrypt first: if secure storage is missing this throws before anything is changed or written
    const encd = {}; for (const k of SECRET) if (typeof inp[k] === 'string' && inp[k] !== '') encd[k] = this.enc(inp[k]);
    let s = this.data.servers.find(x => x.id === inp.id);
    if (!s) { s = { id: crypto.randomUUID(), forwards: [DEFAULT_FWD()] }; this.data.servers.push(s); }
    for (const k of ['name', 'host', 'port', 'username', 'auth', 'keyName', 'color', 'hostKey', 'connType', 'serialPath', 'baudRate', 'jumpId', 'group', 'mac', 'autoReconnect']) if (k in inp) s[k] = inp[k];
    s.port = Number(s.port) || (s.connType === 'telnet' ? 23 : 22);
    for (const k of SECRET) { const m = this.mem && this.mem.get(s.id);
      if (inp[k] === null) { delete s[k]; if (m) delete m[k]; }
      else if (k in encd) { if (encd[k] === null) { delete s[k]; ((this.mem ||= new Map()).get(s.id) || this.mem.set(s.id, {}).get(s.id))[k] = inp[k]; } else { s[k] = encd[k]; if (m) delete m[k]; } } }
    if (s.auth === 'password') { delete s.privateKey; delete s.passphrase; delete s.keyName; }
    if (s.auth === 'key') delete s.password;
    // 'keypass' keeps both: the key is tried first, the password is the fallback (and vice versa per server config)
    this.save(); return s.id;
  }
  remove(id) { this.mem && this.mem.delete(id); this.data.servers = this.data.servers.filter(s => s.id !== id); this.save(); }
  setForwards(id, fw) { const s = this.data.servers.find(x => x.id === id); s.forwards = fw.map(f => ({ ...f, localPort: Number(f.localPort), remotePort: Number(f.remotePort) })); this.save(); }
}
Store.prototype.setHostKey = function (id, fp) { if (!/^SHA256:[A-Za-z0-9+/]+$/.test(fp)) throw new Error('Bad fingerprint');
  const t = this.tmp && this.tmp.get(id); if (t) { t.hostKey = fp; return; }
  const s = this.data.servers.find(x => x.id === id); if (!s) throw new Error('Server not found'); s.hostKey = fp; this.save(); };
Store.prototype.clearHostKey = function (id) { const s = this.data.servers.find(x => x.id === id); if (s) { delete s.hostKey; this.save(); } };
// Re-encrypt secrets stored in a weaker form (legacy base64 p:, or m: once a keyring exists). Values that can't be
// decrypted right now (locked / keyring gone) are left untouched. Returns { migrated, plaintext } (plaintext = p: left).
Store.prototype.migrateSecrets = function (needsMigration) { let migrated = 0, plaintext = 0;
  for (const s of this.data.servers) for (const k of SECRET) { const v = s[k]; if (typeof v !== 'string') continue;
    if (needsMigration(v)) { try { const nv = this.enc(this.dec(v)); if (nv) { s[k] = nv; migrated++; continue; } } catch {} }
    if (v.startsWith('p:')) plaintext++; }
  if (migrated) this.save(); return { migrated, plaintext }; };
// "Don't save passwords": move legacy plaintext (p:) secrets off disk into memory for this run.
Store.prototype.plainToMemory = function () { let n = 0;
  for (const s of this.data.servers) for (const k of SECRET) { const v = s[k]; if (typeof v === 'string' && v.startsWith('p:')) {
    ((this.mem ||= new Map()).get(s.id) || this.mem.set(s.id, {}).get(s.id))[k] = Buffer.from(v.slice(2), 'base64').toString(); delete s[k]; n++; } }
  if (n) this.save(); return n; };
// C9 key vault: [{ id, name, type, publicKey, fingerprint, created, privateKey(enc), passphrase(enc) }]
Store.prototype.keys = function () { return (this.data.keys || []).map(k => ({ id: k.id, name: k.name, type: k.type, publicKey: k.publicKey, fingerprint: k.fingerprint, created: k.created, has_passphrase: !!k.passphrase })); };
Store.prototype.keyFull = function (id) { const k = (this.data.keys || []).find(x => x.id === id); if (!k) throw new Error('Key not found');
  return { ...k, privateKey: this.dec(k.privateKey), passphrase: k.passphrase ? this.dec(k.passphrase) : '' }; };
Store.prototype.addKey = function (k) { const pk = this.enc(k.privateKey), pp = k.passphrase ? this.enc(k.passphrase) : null;
  if (pk === null) throw Object.assign(new Error("Keys can't be saved while \"Don't save passwords\" is on — set a master password in Settings → Security"), { code: 'NO_SECURE_STORAGE' });
  const id = k.id || crypto.randomUUID(); (this.data.keys ||= []).push({ id, name: String(k.name || 'key').slice(0, 100), type: k.type, publicKey: k.publicKey, fingerprint: k.fingerprint, created: k.created || Date.now(), privateKey: pk, ...(pp ? { passphrase: pp } : {}) });
  this.save(); return id; };
Store.prototype.withKey = function (o) { if (!o || !o.keyId) return o; const k = this.keyFull(o.keyId); return { ...o, privateKey: k.privateKey, passphrase: k.passphrase, keyName: k.name }; };
Store.prototype.removeKey = function (id) { this.data.keys = (this.data.keys || []).filter(k => k.id !== id); this.save(); };
// snippets: [{ id, name, cmd, serverId|null }] (serverId null = global)
Store.prototype.snippets = function () { return this.data.snippets || []; };
Store.prototype.setSnippets = function (list) { this.data.snippets = cleanSnippets(list); this.save(); };
const cleanSnippets = l => (Array.isArray(l) ? l : []).slice(0, 500).map(x => ({ id: String(x.id), name: String(x.name || '').slice(0, 200), cmd: String(x.cmd || '').slice(0, 20000), serverId: x.serverId ? String(x.serverId) : null, sudo: !!x.sudo }));
// backups: plain objects with decrypted secrets; encryption to .ucbackup happens in the UI (WebCrypto)
Store.prototype.exportAll = function () { return { servers: this.data.servers.map(s => this.full(s.id)), snippets: this.snippets(), keys: (this.data.keys || []).map(k => this.keyFull(k.id)) }; };
Store.prototype.importAll = function (d, mode) { return importInto(this.data, d, mode, this.enc) && (this.save(), d.servers.length); };
// shared by desktop + Docker (mobile has the same logic in bridge.js)
function importInto(data, d, mode, enc) {
  if (!d || !Array.isArray(d.servers)) throw new Error('Backup has no servers');
  const conv = s => { const o = { ...s }; delete o.connected; delete o.fwdStatus; for (const k of SECRET) { const v = o[k] ? enc(String(o[k])) : null; if (v) o[k] = v; else delete o[k]; } for (const k of Object.keys(o)) if (k.startsWith('has_')) delete o[k];
    o.id = String(o.id || crypto.randomUUID()); o.port = Number(o.port) || 22; o.forwards = Array.isArray(o.forwards) ? o.forwards : []; return o; };
  const inc = d.servers.map(conv);
  const kconv = k => { const pk = enc(String(k.privateKey || '')); if (!pk) return null; const pp = k.passphrase ? enc(String(k.passphrase)) : null;
    return { id: String(k.id || crypto.randomUUID()), name: String(k.name || 'key'), type: String(k.type || ''), publicKey: String(k.publicKey || ''), fingerprint: String(k.fingerprint || ''), created: Number(k.created) || Date.now(), privateKey: pk, ...(pp ? { passphrase: pp } : {}) }; };
  const kin = Array.isArray(d.keys) ? d.keys.map(kconv).filter(Boolean) : null;
  if (kin) { if (mode === 'replace') data.keys = kin; else { const ks = data.keys || []; for (const k of kin) { const i = ks.findIndex(x => x.id === k.id); if (i >= 0) ks[i] = k; else ks.push(k); } data.keys = ks; } }
  if (mode === 'replace') { data.servers = inc; data.snippets = cleanSnippets(d.snippets); return true; }
  for (const s of inc) { const i = data.servers.findIndex(x => x.id === s.id); if (i >= 0) data.servers[i] = s; else data.servers.push(s); }
  const sn = data.snippets || []; for (const x of cleanSnippets(d.snippets)) { const i = sn.findIndex(y => y.id === x.id); if (i >= 0) sn[i] = x; else sn.push(x); } data.snippets = sn; return true;
}
// alert rules live with the server entry (no secrets in them)
Store.prototype.setAlerts = function (id, rules) { const s = this.data.servers.find(x => x.id === id); if (!s) throw new Error('Server not found');
  s.alerts = cleanAlerts(rules); this.save(); };
const cleanAlerts = rules => (Array.isArray(rules) ? rules : []).slice(0, 30).map(r => ({ id: String(r.id), metric: String(r.metric), mount: String(r.mount || ''),
  threshold: Number(r.threshold) || 0, forSec: Number(r.forSec) || 0, cooldownMin: Number(r.cooldownMin) || 0, enabled: !!r.enabled }));
// simple app settings (history on/off etc.); no secrets ever go here
Store.prototype.setting = function (k, d) { const v = (this.data.settings || {})[k]; return v === undefined ? d : v; };
Store.prototype.setSetting = function (k, v) { (this.data.settings ||= {})[k] = v; this.save(); };
module.exports = { Store, DEFAULT_FWD, cleanAlerts, importInto };
