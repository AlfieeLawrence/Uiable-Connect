'use strict';
// C7: the mobile bridge implements sudo:nopass (exit code of sudo -n true), like desktop and Docker.
const test = require('node:test'), assert = require('node:assert');
const fs = require('fs'), path = require('path'), vm = require('vm');
function loadBridge(execImpl) {
  const ssh = { exec: execImpl, secretGet: async () => ({ value: JSON.stringify({ servers: [{ id: 's1', name: 'x', host: 'h', auth: 'password', password: 'p' }] }) }), secretSet: async () => {}, connect: async () => ({}), disconnect: async () => {} };
  const win = { addEventListener() {}, UcMock: { ssh }, Capacitor: null, console, crypto: { randomUUID: () => 'u' }, document: { getElementById: () => null }, setTimeout, clearTimeout };
  win.window = win; const ctx = vm.createContext(win); vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'mobile', 'web', 'bridge.js'), 'utf8'), ctx); return ctx.uc;
}
test('sudo:nopass: true only when sudo -n true exits 0; never throws', async () => {
  let code = 0; const cmds = []; const uc = loadBridge(async o => { cmds.push(o.cmd); if (code === 'x') throw new Error('boom'); return { code, out: '', err: '' }; });
  await uc.call('conn:connect', 's1').catch(() => {});
  if (!(await uc.call('servers:list')).find(s => s.id === 's1').connected) return assert.fail('mock connect failed');
  assert.strictEqual(await uc.call('sudo:nopass', 's1'), true); assert.ok(cmds.includes('sudo -n true'));
  code = 1; assert.strictEqual(await uc.call('sudo:nopass', 's1'), false);
  code = 'x'; assert.strictEqual(await uc.call('sudo:nopass', 's1'), false);
});

// ---- C10 mobile: jump hosts, remote forwards, keyboard-interactive routing, serial message, keep-alive
function loadBridge2(servers, extra = {}, platform) {
  const calls = [], L = {};
  const ssh = Object.assign({
    secretGet: async () => ({ value: JSON.stringify({ servers }) }), secretSet: async () => {},
    connect: async o => { calls.push(['connect', o.id, o.host, o.port]); }, disconnect: async o => { calls.push(['disconnect', o.id]); },
    exec: async () => ({ code: 0, out: 'Linux 6.1\nbox', err: '' }), portFree: async () => ({ free: true }),
    forwardStart: async o => { calls.push(['fwdL', o.id, o.fid, o.remoteHost, o.remotePort]); }, forwardStop: async o => { calls.push(['fwdLstop', o.id, o.fid]); },
    addListener: (n, fn) => { L[n] = fn; },
  }, extra);
  const win = { addEventListener() {}, UcMock: { ssh }, Capacitor: null, console, crypto: { randomUUID: () => 'u' }, document: { getElementById: () => null }, setTimeout, clearTimeout };
  win.window = win; const ctx = vm.createContext(win); vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'mobile', 'web', 'bridge.js'), 'utf8'), ctx);
  if (platform) ctx.UC_MOBILE.platform = platform;
  const evs = []; ctx.uc.on(d => evs.push(d)); return { uc: ctx.uc, calls, L, evs };
}
const SRV = [{ id: 'j', name: 'bastion', host: 'bastion.example', port: 22, username: 'a', auth: 'password', password: 'p', hostKey: 'SHA256:J' },
  { id: 't', name: 'inner', host: '10.0.0.5', port: 2200, username: 'b', auth: 'password', password: 'q', hostKey: 'SHA256:T', jumpId: 'j' },
  { id: 'ser', name: 'arduino', connType: 'serial', serialPath: '/dev/ttyUSB0' }];
test('mobile jump host: connects the bastion, forwards to the target, connects through it; disconnect drops both', async () => {
  const { uc, calls } = loadBridge2(SRV);
  assert.strictEqual(await uc.call('conn:connect', 't'), true);
  const conns = calls.filter(c => c[0] === 'connect'); assert.deepStrictEqual(conns[0].slice(0, 3), ['connect', 'jump:t', 'bastion.example']); assert.strictEqual(conns[1][1], 't');
  const fw = calls.find(c => c[0] === 'fwdL'); assert.deepStrictEqual(fw.slice(1), ['jump:t', 'jump', '10.0.0.5', 2200]);
  const tc = calls.find(c => c[0] === 'connect' && c[1] === 't'); assert.strictEqual(tc[2], '127.0.0.1'); assert.ok(tc[3] >= 20000);
  await uc.call('conn:disconnect', 't');
  assert.ok(calls.some(c => c[0] === 'disconnect' && c[1] === 't')); assert.ok(calls.some(c => c[0] === 'disconnect' && c[1] === 'jump:t'));
});
test('mobile jump host: unknown bastion host key gives a clear message, not a prompt for the wrong server', async () => {
  const { uc } = loadBridge2(SRV, { connect: async o => { if (o.id.startsWith('jump:')) throw new Error('HOSTKEY_UNKNOWN SHA256:x'); } });
  await assert.rejects(uc.call('conn:connect', 't'), e => /on its own once to confirm its host key/.test(e.message) && !/HOSTKEY_/.test(e.message));
});
test('mobile remote forward: Android plugin starts/stops it, iOS says it is not available', async () => {
  const rc = []; const a = loadBridge2(SRV, { forwardStartR: async o => rc.push(['start', o.bind, o.remotePort, o.localHost, o.localPort]), forwardStopR: async o => rc.push(['stop', o.fid]), keepAlive: async () => { rc.push(['keep']); return {}; } });
  await a.uc.call('conn:connect', 'j');
  const f = { id: 'r1', dir: 'remote', remoteHost: '127.0.0.1', remotePort: 9000, localHost: '192.168.1.40', localPort: 80 };
  assert.strictEqual((await a.uc.call('fwd:start', 'j', f)).active, true);
  assert.deepStrictEqual(rc[0], ['start', '127.0.0.1', 9000, '192.168.1.40', 80]); assert.ok(rc.some(x => x[0] === 'keep'));
  await a.uc.call('fwd:stop', 'j', 'r1'); assert.ok(rc.some(x => x[0] === 'stop' && x[1] === 'r1'));
  const i = loadBridge2(SRV, {}, 'ios'); await i.uc.call('conn:connect', 'j');
  await assert.rejects(i.uc.call('fwd:start', 'j', f), /iPhone or iPad/);
});
test('mobile keyboard-interactive: native prompt becomes a kbd-prompt event; kbd:answer goes back to the plugin', async () => {
  const ans = []; const { uc, L, evs } = loadBridge2(SRV, { kbdAnswer: async o => { ans.push(o); return { ok: true }; } });
  L.kbdPrompt({ id: 'jump:t', reqId: 'k1-x', name: 'Duo', instructions: '', prompts: [{ prompt: 'Passcode or option (1-3): ', echo: true }], timeoutMs: 120000 });
  const e = evs.find(x => x.ev === 'kbd-prompt'); assert.strictEqual(e.id, 't'); assert.strictEqual(e.reqId, 'k1-x'); assert.strictEqual(e.prompts[0].echo, true);
  assert.strictEqual(await uc.call('kbd:answer', 'k1-x', ['1']), true); assert.deepStrictEqual(JSON.parse(JSON.stringify(ans[0])), { reqId: 'k1-x', answers: ['1'] });
  await uc.call('kbd:answer', 'k2', null); assert.strictEqual(ans[1].answers, null);
  const old = loadBridge2(SRV); assert.strictEqual(await old.uc.call('kbd:answer', 'k1', ['x']), false); // older plugin without kbdAnswer
});
test('mobile serial: clear per-platform message; jump session close events are not shown as a server drop', async () => {
  const a = loadBridge2(SRV, {}, 'ios'); await assert.rejects(a.uc.call('conn:connect', 'ser'), /iPhone or iPad/);
  const b = loadBridge2(SRV, {}, 'android'); await assert.rejects(b.uc.call('conn:connect', 'ser'), /Android app yet/);
  b.L.closed({ id: 'jump:t' }); assert.ok(!b.evs.some(x => x.ev === 'closed'));
  b.L.closed({ id: 't' }); assert.ok(b.evs.some(x => x.ev === 'closed' && x.id === 't'));
});
