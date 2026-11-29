'use strict';
// C6: random per-sign-in tokens, rotation, expiry, revoke / revoke all, persistence; RFC 6238 TOTP.
const test = require('node:test'), assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path');
const { WebSessions, totp, totpOk } = require('../lib/websessions');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ucws-')); test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('create / check / revoke; tokens are random and stored hashed', () => {
  const f = path.join(tmp, 's.json'); const w = new WebSessions(f);
  const a = w.create({ ip: '1.2.3.4', ua: 'UA' }), b = w.create();
  assert.notStrictEqual(a.token, b.token); assert.ok(a.token.length >= 40);
  assert.ok(!fs.readFileSync(f, 'utf8').includes(a.token), 'raw token never on disk');
  assert.strictEqual(w.check(a.token).id, a.id); assert.strictEqual(w.check('nope'), null);
  assert.ok(w.revokeToken(a.token)); assert.strictEqual(w.check(a.token), null, 'logout invalidates');
  assert.strictEqual(new WebSessions(f).check(b.token).id, b.id, 'persists across restarts');
});

test('sign out everywhere keeps only the current session; revoke by id', () => {
  const w = new WebSessions(path.join(tmp, 'all.json')); const me = w.create(), x = w.create(), y = w.create();
  assert.strictEqual(w.revokeAll(me.id), 2); assert.ok(w.check(me.token)); assert.strictEqual(w.check(x.token), null);
  assert.ok(w.revoke(me.id)); assert.strictEqual(w.check(me.token), null); assert.strictEqual(w.check(y.token), null);
});

test('rotation after a day and idle / absolute expiry', () => {
  let now = 1e12; const w = new WebSessions(path.join(tmp, 'r.json'), { now: () => now });
  const a = w.create(); now += 25 * 3600e3; const r = w.check(a.token); assert.ok(r.rotate, 'rotated');
  assert.strictEqual(w.check(a.token), null, 'old token dead after rotation'); assert.strictEqual(w.check(r.rotate).id, a.id);
  now += 8 * 86400e3; assert.strictEqual(w.check(r.rotate), null, 'idle expiry');
  const b = w.create(); for (let i = 0; i < 31; i++) { now += 86400e3; const c = w.check(b.rotate || b.token); if (!c) break; if (c.rotate) b.rotate = c.rotate; }
  assert.strictEqual(w.check(b.rotate || b.token), null, '30-day absolute cap');
  assert.ok(w.list().every(x => 'last' in x && !('token' in x)));
});

test('TOTP matches RFC 6238 vectors and allows ±1 step', () => {
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'; // "12345678901234567890"
  assert.strictEqual(totp(secret, 59e3), '287082'); assert.strictEqual(totp(secret, 1111111109e3), '081804'); assert.strictEqual(totp(secret, 1234567890e3), '005924');
  assert.ok(totpOk(secret, totp(secret, 1e12 - 30e3), 1e12)); assert.ok(!totpOk(secret, totp(secret, 1e12 - 90e3), 1e12)); assert.ok(!totpOk(secret, 'abc', 1e12));
});
