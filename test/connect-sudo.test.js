'use strict';
// Connect idempotency + sudo -n (NOPASSWD / cached timestamp) + IPC "reply was never sent" (1.4.13).
const test = require('node:test'), assert = require('node:assert');
const fs = require('fs'), path = require('path');
const { sudoNopassOk, sudoCanNopass, sudoExec, inflightConnect, isIpcDropped } = require('../lib/core');
const app = fs.readFileSync(path.join(__dirname, '..', 'src', 'app.js'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, '..', 'src', 'app.css'), 'utf8');
const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
const web = fs.readFileSync(path.join(__dirname, '..', 'server', 'server.js'), 'utf8');

test('sudoNopassOk uses only the exit code (sudo-rs wording must not matter)', () => {
  assert.strictEqual(sudoNopassOk({ code: 0, err: '' }), true);
  assert.strictEqual(sudoNopassOk({ code: 0, err: 'sudo: a password is required' }), true, 'exit 0 wins even if stderr mentions a password');
  assert.strictEqual(sudoNopassOk({ code: 1, err: 'sudo: a password is required' }), false);
  assert.strictEqual(sudoNopassOk({ code: 1, err: "sudo-rs: a terminal is required to read the password; either use the user's TTY or initialize sudo's ticket cache via `sudo -v`" }), false);
  assert.strictEqual(sudoNopassOk({ code: 1, err: 'Authentication is required to run sudo' }), false);
  assert.strictEqual(sudoNopassOk({ code: 1, err: 'Sorry, try again.' }), false);
  assert.strictEqual(sudoNopassOk({ code: 127, err: 'sudo: command not found' }), false);
  assert.strictEqual(sudoNopassOk(null), false);
});

test('sudoExec uses sudo -n and never writes a password when sudo -n true succeeds', async () => {
  const calls = [];
  const sess = {
    exec: async cmd => { calls.push(cmd); if (cmd === 'sudo -n true') return { code: 0, out: '', err: '' }; if (cmd.startsWith('sudo -n sh -c')) return { code: 0, out: '0\n', err: '' }; throw new Error('unexpected ' + cmd); },
    home: async () => { throw new Error('must not create a password file'); },
    writeText: async () => { throw new Error('must not write a password'); },
  };
  const r = await sudoExec(sess, 'id -u', 'secret-password');
  assert.strictEqual(r.out.trim(), '0');
  assert.deepStrictEqual(calls, ['sudo -n true', "sudo -n sh -c 'id -u'"]);
});

test('sudoExec asks for a password only after sudo -n true fails, including sudo-rs messages', async () => {
  const rs = "sudo-rs: a terminal is required to read the password; either use the user's TTY or initialize sudo's ticket cache via `sudo -v`";
  await assert.rejects(() => sudoExec({ exec: async cmd => cmd === 'sudo -n true' ? { code: 1, err: rs } : { code: 1, err: rs } }, 'true', null), /sudo password required/);
  const writes = [];
  const sess = {
    exec: async cmd => {
      if (cmd === 'sudo -n true') return { code: 1, out: '', err: rs };
      if (/^mkdir /.test(cmd)) return { code: 0, out: '', err: '' };
      if (/sudo -S/.test(cmd)) return { code: 0, out: 'ok\n', err: '' };
      if (/^rm -f /.test(cmd)) return { code: 0, out: '', err: '' };
      return { code: 0, out: '', err: '' };
    },
    home: async () => '/tmp/home',
    writeText: async (p, t) => { writes.push({ p, t }); },
  };
  const r = await sudoExec(sess, 'id -u', 'pw123');
  assert.strictEqual(r.out.trim(), 'ok');
  assert.strictEqual(writes.length, 1);
  assert.strictEqual(writes[0].t, 'pw123\n');
  assert.ok(writes[0].p.startsWith('/tmp/home/.uiable-connect/'));
});

test('inflightConnect reuses one promise per id and then allows a later retry', async () => {
  const map = new Map(); let n = 0; const started = [];
  const run = id => inflightConnect(map, id, async () => { started.push(id); n++; await new Promise(r => setTimeout(r, 40)); return n; });
  const [a, b, c] = await Promise.all([run('x'), run('x'), run('y')]);
  assert.strictEqual(a, b);
  assert.strictEqual(started.filter(x => x === 'x').length, 1, 'x started once');
  assert.strictEqual(started.filter(x => x === 'y').length, 1);
  assert.ok(!map.size, 'cleared after settle');
  const d = await run('x');
  assert.strictEqual(d, 3);
  assert.strictEqual(started.filter(x => x === 'x').length, 2);
});

test('isIpcDropped matches Electron\'s dropped-reply error (either spelling)', () => {
  assert.ok(isIpcDropped(new Error("Error invoking remote method 'conn:connect': reply was never sent")));
  assert.ok(isIpcDropped("Error invoking remote method 'conn:connect': reply was never send")); // typo as reported
  assert.ok(!isIpcDropped(new Error('ECONNREFUSED')));
  assert.ok(!isIpcDropped(new Error('Authentication failed')));
});

test('renderer, main and web server wire the fix up', () => {
  assert.match(app, /if \(u\._connecting\) return u\._connecting/);
  assert.match(app, /ipcDropped\(e\)/);
  assert.match(app, /sudo:nopass/);
  assert.match(app, /class="fw-row"/);
  assert.match(app, /<span>PC port<\/span>/);
  assert.match(app, /<span>Server host<\/span>/);
  assert.match(css, /container-type:\s*inline-size/);
  assert.match(css, /@container pane/);
  assert.match(css, /@media \(max-width: 960px\)/);
  assert.match(main, /inflightConnect\(connecting,/);
  assert.match(main, /will-navigate/);
  assert.match(main, /sudo:nopass/);
  assert.match(web, /inflightConnect\(connecting,/);
  assert.match(web, /sudo:nopass/);
  assert.match(app, /document\.addEventListener\('drop'/);
});

test('sudoCanNopass against a fake session', async () => {
  assert.strictEqual(await sudoCanNopass({ exec: async () => ({ code: 0, err: 'whatever' }) }), true);
  assert.strictEqual(await sudoCanNopass({ exec: async () => ({ code: 1, err: 'sudo-rs: a terminal is required to read the password' }) }), false);
});

test('live: sudoCanNopass / sudoExec against the mock sshd when sudo -n works', async (t) => {
  let net; try { net = require('net'); } catch { t.skip(); return; }
  const open = await new Promise(r => { const s = net.connect({ host: '127.0.0.1', port: 2222, timeout: 400 }); s.once('connect', () => { s.destroy(); r(true); }); s.on('error', () => r(false)); s.on('timeout', () => { s.destroy(); r(false); }); });
  if (!open) { t.skip('mock sshd not on :2222'); return; }
  const { Session } = require('../lib/core');
  const base = { host: '127.0.0.1', port: 2222, username: 'box', auth: 'password', password: 'test' };
  let sess;
  try {
    try { sess = await new Session(base).connect(); }
    catch (e) {
      const m = /HOSTKEY_(UNKNOWN|CHANGED) (SHA256:\S+)/.exec(e.message || '');
      if (!m) throw e;
      sess = await new Session({ ...base, hostKey: m[2] }).connect();
    }
    assert.strictEqual(await sudoCanNopass(sess), true);
    const r = await sudoExec(sess, 'id -u', 'this-password-must-not-be-used');
    assert.strictEqual(r.code, 0);
    assert.ok(String(r.out).trim().length);
  } finally { if (sess) sess.end(); }
});
