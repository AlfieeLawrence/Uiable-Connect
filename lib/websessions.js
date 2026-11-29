'use strict';
// Web build sign-in sessions (C6). Each sign-in gets a random 256-bit token; only its SHA-256 is stored (on disk, so a
// container restart keeps you signed in). Sessions expire after idle/absolute limits, rotate their token daily, and can
// be revoked one by one or all at once ("sign out everywhere").
const fs = require('fs'), crypto = require('crypto');
const H = t => crypto.createHash('sha256').update(String(t)).digest('base64url');
const DAY = 86400e3;
class WebSessions {
  constructor(file, { idleMs = 7 * DAY, maxMs = 30 * DAY, rotateMs = DAY, now = () => Date.now() } = {}) {
    Object.assign(this, { file, idleMs, maxMs, rotateMs, now }); this.s = {};
    try { const d = JSON.parse(fs.readFileSync(file, 'utf8')); if (d && typeof d.s === 'object') this.s = d.s; } catch {}
    this.prune(); }
  save() { if (!this.file) return; try { fs.writeFileSync(this.file + '.tmp', JSON.stringify({ s: this.s }), { mode: 0o600 }); fs.renameSync(this.file + '.tmp', this.file); } catch {} }
  prune() { const t = this.now(); let ch = false;
    for (const [h, x] of Object.entries(this.s)) if (t - x.last > this.idleMs || t - x.created > this.maxMs) { delete this.s[h]; ch = true; }
    if (ch) this.save(); }
  create({ ip = '', ua = '' } = {}) { const token = crypto.randomBytes(32).toString('base64url'), t = this.now();
    const id = crypto.randomBytes(9).toString('base64url');
    this.s[H(token)] = { id, created: t, last: t, rotated: t, ip: String(ip).slice(0, 64), ua: String(ua).slice(0, 200) }; this.save();
    return { token, id }; }
  // -> null | { id, rotate?: newToken }  (the caller sets the new cookie when rotate is present)
  check(token) { if (!token || typeof token !== 'string') return null; const h = H(token), x = this.s[h]; if (!x) return null; const t = this.now();
    if (t - x.last > this.idleMs || t - x.created > this.maxMs) { delete this.s[h]; this.save(); return null; }
    const touch = t - x.last > 60e3; x.last = t;
    if (t - x.rotated > this.rotateMs) { const nt = crypto.randomBytes(32).toString('base64url'); delete this.s[h]; x.rotated = t; this.s[H(nt)] = x; this.save(); return { id: x.id, rotate: nt }; }
    if (touch) this.save(); return { id: x.id }; }
  revokeToken(token) { const h = H(token || ''); if (this.s[h]) { delete this.s[h]; this.save(); return true; } return false; }
  revoke(id) { let n = 0; for (const [h, x] of Object.entries(this.s)) if (x.id === id) { delete this.s[h]; n++; } if (n) this.save(); return n > 0; }
  revokeAll(exceptId) { let n = 0; for (const [h, x] of Object.entries(this.s)) if (x.id !== exceptId) { delete this.s[h]; n++; } this.save(); return n; }
  list(currentId) { this.prune(); return Object.values(this.s).map(x => ({ id: x.id, created: x.created, last: x.last, ip: x.ip, ua: x.ua, current: x.id === currentId })).sort((a, b) => b.last - a.last); }
}
// RFC 6238 TOTP (SHA-1, 30 s, 6 digits), base32 secret. Accepts ±1 step of clock drift.
const b32 = s => { const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; let bits = '', out = [];
  for (const c of String(s).toUpperCase().replace(/[\s=-]/g, '')) { const v = A.indexOf(c); if (v < 0) throw new Error('Bad base32'); bits += v.toString(2).padStart(5, '0'); }
  for (let i = 0; i + 8 <= bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2)); return Buffer.from(out); };
function totp(secret, t = Date.now(), step = 30) { const key = b32(secret); const c = Buffer.alloc(8); c.writeBigUInt64BE(BigInt(Math.floor(t / 1000 / step)));
  const h = crypto.createHmac('sha1', key).update(c).digest(); const o = h[h.length - 1] & 15;
  return String(((h.readUInt32BE(o) & 0x7fffffff) % 1e6)).padStart(6, '0'); }
const totpOk = (secret, code, t = Date.now()) => { code = String(code || '').replace(/\s/g, ''); if (!/^\d{6}$/.test(code)) return false;
  return [-1, 0, 1].some(d => crypto.timingSafeEqual(Buffer.from(totp(secret, t + d * 30e3)), Buffer.from(code))); };
module.exports = { WebSessions, totp, totpOk };
