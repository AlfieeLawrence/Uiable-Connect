'use strict';
// A server that drops the TCP connection before the SSH handshake (or never answers it) must make connect
// reject with a normal error. ssh2 can emit two errors for one failed attempt ("Timed out while waiting for
// handshake" then "Connection lost before handshake"); before 1.4.13 the second had no listener and crashed
// the Electron main process with an uncaught exception.
const test = require('node:test'), assert = require('node:assert'), net = require('net');
const { openClient, testConnection, Session, isNetworkError } = require('../lib/core');

const uncaught = [];
process.on('uncaughtException', e => uncaught.push(e));
const wait = ms => new Promise(r => setTimeout(r, ms));
// mode: 'close' = accept then close, 'reset' = accept then RST, 'hang' = accept and never send a banner
const fakeServer = mode => new Promise(res => { const socks = new Set();
  const srv = net.createServer(s => { socks.add(s); s.on('error', () => {}); s.on('close', () => socks.delete(s));
    if (mode === 'close') s.end(); else if (mode === 'reset') s.resetAndDestroy(); });
  srv.listen(0, '127.0.0.1', () => res({ port: srv.address().port, close: () => { for (const s of socks) s.destroy(); srv.close(); } })); });
const srvCfg = port => ({ host: '127.0.0.1', port, username: 'uctest', auth: 'password', password: 'x', readyTimeout: 400 });

for (const mode of ['close', 'reset', 'hang']) {
  test(`server ${mode}s before the handshake: connect rejects, nothing escapes`, async () => {
    const fs = await fakeServer(mode);
    try {
      await assert.rejects(openClient(srvCfg(fs.port)), e => e instanceof Error && !!e.message, 'openClient rejects');
      await assert.rejects(testConnection(srvCfg(fs.port)), 'Test connection rejects');
      const events = []; const s = new Session(srvCfg(fs.port), (ev, d) => events.push(ev));
      await assert.rejects(s.connect(), 'Session.connect rejects (the tab shows the failure)');
      await wait(mode === 'hang' ? 600 : 300); // let ssh2 emit any follow-up error from the socket close
      assert.deepStrictEqual(uncaught.map(e => e.message), [], 'no uncaught exception');
    } finally { fs.close(); }
  });
}

test('many failed attempts in parallel (reconnect storms) never throw', async () => {
  const fs = await fakeServer('hang');
  try {
    const r = await Promise.allSettled(Array.from({ length: 8 }, () => openClient(srvCfg(fs.port))));
    assert.ok(r.every(x => x.status === 'rejected'));
    await wait(600); assert.deepStrictEqual(uncaught.map(e => e.message), []);
  } finally { fs.close(); }
});

test('refused port rejects with ECONNREFUSED', async () => {
  const fs = await fakeServer('close'); const port = fs.port; fs.close(); await wait(50);
  await assert.rejects(openClient(srvCfg(port)), e => e.code === 'ECONNREFUSED');
  await wait(200); assert.deepStrictEqual(uncaught, []);
});

test('isNetworkError: SSH/network errors yes, programming errors no', () => {
  const lost = Object.assign(new Error('Connection lost before handshake'), { level: 'protocol' });
  assert.ok(isNetworkError(lost));
  assert.ok(isNetworkError(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })));
  assert.ok(isNetworkError(Object.assign(new Error('Timed out while waiting for handshake'), { level: 'client-timeout' })));
  assert.ok(!isNetworkError(new TypeError("Cannot read properties of undefined (reading 'x')")));
  assert.ok(!isNetworkError(new Error('something else broke')));
  assert.ok(!isNetworkError(null));
});
