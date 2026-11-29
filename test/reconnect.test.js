'use strict';
// C1: auto-reconnect state machine + the wiring (manual disconnects never reconnect, dropped shells keep their tabs).
const test = require('node:test'), assert = require('node:assert');
const fs = require('fs'), path = require('path');
const { createReconnector, DELAYS } = require('../src/reconnect');
const { startSshd, shAvailable } = require('./fixtures/sshd');
const { makeSession } = require('../lib/core');
function clock() { let t = 0; const q = []; return { now: () => t, timers: { set: (f, d) => { const x = { f, at: t + d }; q.push(x); return x; }, clear: x => { const i = q.indexOf(x); if (i >= 0) q.splice(i, 1); } },
  async advance(ms) { const end = t + ms; for (;;) { q.sort((a, b) => a.at - b.at); const x = q[0]; if (!x || x.at > end) break; q.shift(); t = x.at; x.f(); await new Promise(r => setImmediate(r)); } t = end; }, pending: () => q.length }; }

test('backoff 1, 2, 5, 10, 30, 30 s … then success', async () => {
  assert.deepStrictEqual(DELAYS, [1000, 2000, 5000, 10000, 30000]);
  const c = clock(), calls = [], states = []; let failN = 6;
  const R = createReconnector({ connect: async () => { calls.push(c.now()); if (failN-- > 0) throw new Error('ECONNREFUSED'); }, onState: (id, s) => states.push(s.status), timers: c.timers, now: c.now });
  R.start('a'); assert.strictEqual(R.start('a'), false, 'one loop per server');
  await c.advance(200000);
  assert.deepStrictEqual(calls, [1000, 3000, 8000, 18000, 48000, 78000, 108000]);
  assert.strictEqual(states.at(-1), 'connected'); assert.strictEqual(R.state('a'), null); assert.strictEqual(c.pending(), 0);
});
test('Reconnect now skips the wait; Cancel stops; fatal errors stop with the reason; gives up after maxMs', async () => {
  const c = clock(); let n = 0; const R = createReconnector({ connect: async () => { n++; throw new Error('timeout'); }, timers: c.timers, now: c.now, maxMs: 60000 });
  R.start('a'); R.now('a'); await new Promise(r => setImmediate(r)); assert.strictEqual(n, 1); assert.strictEqual(R.state('a').attempt, 1);
  R.cancel('a'); await c.advance(100000); assert.strictEqual(n, 1, 'no attempts after cancel'); assert.strictEqual(R.state('a'), null);
  const F = createReconnector({ connect: async () => { throw new Error('All configured authentication methods failed'); }, timers: c.timers, now: c.now });
  F.start('b'); await c.advance(1000); assert.strictEqual(F.state('b').status, 'failed'); assert.match(F.state('b').error, /authentication/); await c.advance(60000); assert.strictEqual(F.state('b').attempt, 1);
  const G = createReconnector({ connect: async () => { throw new Error('ETIMEDOUT'); }, timers: c.timers, now: c.now, maxMs: 20000 });
  G.start('c'); await c.advance(60000); assert.strictEqual(G.state('c').status, 'failed');
});
test('renderer + bridges: manual disconnect is flagged, lost shells kept, per-server setting saved', () => {
  const rd = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  for (const f of ['main.js', 'server/server.js']) assert.match(rd(f), /ev === 'closed' && s\.manual \? \{ manual: true \}/);
  assert.match(rd('mobile/web/bridge.js'), /manualClose\.add\(id\)/); assert.match(rd('mobile/web/bridge.js'), /lost: true/);
  assert.match(rd('src/app.js'), /RECON\.lost\(s, u, d\)/); assert.match(rd('src/app.js'), /d\.lost && window\.RECON && RECON\.active/);
  assert.match(rd('src/index.html'), /reconnect\.js/); assert.match(rd('lib/store.js'), /'autoReconnect'/); assert.match(rd('mobile/web/bridge.js'), /'autoReconnect'/);
  const r = rd('src/reconnect.js'); assert.match(r, /s\.autoReconnect === false/); assert.match(r, /d\.manual \|\| u\.userClosed/); assert.match(r, /termUseSudo = false/);
});
test('live: a dropped SSH connection reports lost shells and closed without manual; end() is manual', { skip: shAvailable() ? false : 'needs /bin/sh' }, async () => {
  const sshd = await startSshd({ password: 'pw' });
  try {
    const evs = []; const s = makeSession({ ...sshd.base, auth: 'password', password: 'pw', connType: 'ssh' }, (ev, d) => evs.push({ ev, ...d }));
    await s.connect(); await s.openShell('t1', 80, 24); sshd.drop(); await new Promise(r => setTimeout(r, 400));
    assert.ok(evs.find(e => e.ev === 'shell-exit' && e.sid === 't1' && e.lost), 'shell-exit marked lost'); assert.ok(evs.find(e => e.ev === 'closed')); assert.ok(!s.manual);
    const evs2 = []; const s2 = makeSession({ ...sshd.base, auth: 'password', password: 'pw', connType: 'ssh' }, (ev, d) => evs2.push({ ev, ...d }));
    await s2.connect(); await s2.openShell('t2', 80, 24); s2.end(); await new Promise(r => setTimeout(r, 400));
    assert.ok(s2.manual); assert.ok(evs2.find(e => e.ev === 'shell-exit' && !e.lost), 'manual end: not lost');
  } finally { await sshd.close(); }
});
