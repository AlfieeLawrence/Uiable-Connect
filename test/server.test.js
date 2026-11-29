'use strict';
// C6 / C2 / C5 for the web build: real server/server.js child processes on random ports.
const test = require('node:test'), assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path'), net = require('net'), http = require('http');
const { spawn } = require('child_process');
const { startSshd, shAvailable } = require('./fixtures/sshd');
const { totp } = require('../lib/websessions');
const { frameHeaders, connectOrigins } = require('../lib/proxy-headers');
const ROOT = path.join(__dirname, '..');
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const procs = [], tmps = [];
async function boot(env = {}) {
  const port = await freePort(), data = fs.mkdtempSync(path.join(os.tmpdir(), 'ucsrv-')); tmps.push(data);
  const p = spawn(process.execPath, [path.join(ROOT, 'server', 'server.js')], { env: { ...process.env, PORT: String(port), UC_BIND: '127.0.0.1', UC_DATA: data, UC_SECRET: 'testsecret', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  procs.push(p); await new Promise((ok, no) => { p.stdout.on('data', d => /listening/.test(d) && ok()); p.on('exit', c => no(new Error('server exited ' + c))); setTimeout(() => no(new Error('server start timeout')), 8000); });
  return `http://127.0.0.1:${port}`;
}
test.after(() => { for (const p of procs) p.kill(); for (const d of tmps) fs.rmSync(d, { recursive: true, force: true }); });
const req = (base, p, { method = 'GET', body, cookie, headers = {} } = {}) => fetch(base + p, { method, redirect: 'manual', headers: { ...(cookie ? { cookie } : {}), ...(body && typeof body === 'string' ? { 'content-type': 'application/x-www-form-urlencoded' } : body ? { 'content-type': 'application/json' } : {}), ...headers }, body: body && typeof body !== 'string' ? JSON.stringify(body) : body });
const login = async (base, pw, code) => { const r = await req(base, '/login', { method: 'POST', body: `password=${encodeURIComponent(pw)}${code ? '&code=' + code : ''}` }); const c = (r.headers.get('set-cookie') || '').split(';')[0]; return { r, cookie: c }; };
const callApi = async (base, cookie, ch, ...a) => { const r = await req(base, '/api/call', { method: 'POST', cookie, body: { ch, a } }); return { status: r.status, j: r.status === 200 ? await r.json() : null }; };
// minimal SSE reader
function sse(base, cookie, lastId) { const evs = []; let res0; const waiters = [];
  const r = http.get(base + '/api/events', { headers: { cookie, ...(lastId ? { 'last-event-id': lastId } : {}) } }, res => { res0 = res; let buf = '';
    res.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n\n')) >= 0) { const chunk = buf.slice(0, i); buf = buf.slice(i + 2); const id = (/^id: (.+)$/m.exec(chunk) || [])[1]; const data = (/^data: (.+)$/m.exec(chunk) || [])[1];
      if (data) { const e = { ...JSON.parse(data), sseId: id }; evs.push(e); waiters.splice(0).forEach(w => w()); } } }); });
  r.on('error', () => {});
  const wait = async (pred, ms = 8000) => { const end = Date.now() + ms; for (;;) { const f = evs.find(pred); if (f) return f; if (Date.now() > end) throw new Error('event timeout'); await new Promise(rs => { waiters.push(rs); setTimeout(rs, 200); }); } };
  return { evs, wait, close: () => { try { r.destroy(); res0 && res0.destroy(); } catch {} } }; }

test('sign-in: random per-session tokens, logout revokes, revoke one, sign out everywhere', async () => {
  const base = await boot({ UC_PASSWORD: 'pw-test' });
  assert.strictEqual((await callApi(base, '', 'app:info')).status, 401);
  assert.strictEqual((await req(base, '/')).status, 303);
  assert.strictEqual((await login(base, 'wrong')).r.status, 401);
  const a = await login(base, 'pw-test'), b = await login(base, 'pw-test'), c = await login(base, 'pw-test');
  assert.strictEqual(a.r.status, 303); assert.notStrictEqual(a.cookie, b.cookie, 'each sign-in has its own token');
  assert.match(a.r.headers.get('set-cookie'), /HttpOnly; SameSite=Strict/);
  assert.strictEqual((await callApi(base, a.cookie, 'app:info')).j.data.auth, true);
  const ls = (await callApi(base, a.cookie, 'auth:sessions')).j.data; assert.strictEqual(ls.list.length, 3); assert.strictEqual(ls.list.filter(x => x.current).length, 1);
  const bId = (await callApi(base, b.cookie, 'auth:sessions')).j.data.list.find(x => x.current).id;
  assert.strictEqual((await callApi(base, a.cookie, 'auth:revoke', bId)).j.data, true);
  assert.strictEqual((await callApi(base, b.cookie, 'app:info')).status, 401, 'revoked session is signed out');
  assert.strictEqual((await callApi(base, a.cookie, 'auth:revokeAll')).j.data, 1);
  assert.strictEqual((await callApi(base, c.cookie, 'app:info')).status, 401, 'sign out everywhere');
  const out = await req(base, '/logout', { method: 'POST', cookie: a.cookie, headers: { origin: base } }); assert.strictEqual(out.status, 303); assert.match(out.headers.get('set-cookie'), /Max-Age=0/);
  assert.strictEqual((await callApi(base, a.cookie, 'app:info')).status, 401, 'logout invalidates the old cookie');
});

test('TOTP 2FA (UC_TOTP_SECRET) is required at sign-in', async () => {
  const secret = 'JBSWY3DPEHPK3PXP'; const base = await boot({ UC_PASSWORD: 'pw2', UC_TOTP_SECRET: secret });
  const lp = await req(base, '/login'); assert.match(await lp.text(), /Authenticator code/);
  assert.strictEqual(lp.headers.get('referrer-policy'), 'same-origin', 'no-referrer makes Chrome send Origin: null on the login POST (refused as a bad origin)');
  assert.strictEqual((await login(base, 'pw2')).r.status, 401); assert.strictEqual((await login(base, 'pw2', '000000')).r.status, totp(secret) === '000000' ? 303 : 401);
  assert.strictEqual((await login(base, 'pw2', totp(secret))).r.status, 303);
});

test('host and origin checks (DNS rebinding / CSRF)', async () => {
  const base = await boot({});
  const raw = (headers) => new Promise((ok, no) => { const u = new URL(base); const r = http.request({ host: u.hostname, port: u.port, path: '/api/call', method: 'POST', headers: { 'content-type': 'application/json', ...headers } }, res => { res.resume(); ok(res.statusCode); }); r.on('error', no); r.end(JSON.stringify({ ch: 'app:version', a: [] })); });
  assert.strictEqual(await raw({ host: 'evil.example' }), 403, 'unknown Host refused without UC_PASSWORD');
  assert.strictEqual(await raw({ host: 'localhost' }), 200);
  assert.strictEqual((await req(base, '/api/call', { method: 'POST', body: { ch: 'app:version', a: [] }, headers: { origin: 'http://evil.example' } })).status, 403);
  assert.strictEqual((await callApi(base, '', 'app:version')).status, 200, 'no password + localhost is allowed');
});

test('Uiable proxy: frame-ancestors limited to Connect origins, X-Frame-Options dropped, hop headers removed', () => {
  const anc = connectOrigins({ headers: { host: '127.0.0.1:8484', origin: 'http://127.0.0.1:8484' } });
  assert.ok(anc.has('http://127.0.0.1:8484'));
  assert.strictEqual(connectOrigins({ headers: { host: 'bad host<script>' } }).size, 0);
  const h = frameHeaders({ 'x-frame-options': 'DENY', 'content-security-policy': "default-src 'self'; frame-ancestors 'none'", connection: 'keep-alive', 'set-cookie': ['a=1'] }, anc);
  assert.ok(!('x-frame-options' in h) && !('connection' in h)); assert.match(h['content-security-policy'][0], /frame-ancestors 'self' http:\/\/127\.0\.0\.1:8484/); assert.doesNotMatch(h['content-security-policy'][0], /'none'/);
  assert.deepStrictEqual(h['set-cookie'], ['a=1'], 'cookies pass through');
});

test('keyboard-interactive OTP prompt goes to the browser; events carry seq ids and replay after reconnect', { skip: shAvailable() ? false : 'needs /bin/sh for the fixture SSH server' }, async () => {
  const sshd = await startSshd({ kbd: [{ prompt: 'Verification code: ', echo: false, answer: '424242' }] });
  try {
    const base = await boot({}); const s1 = sse(base, '');
    const pending = callApi(base, '', 'servers:test', { ...sshd.base, auth: 'password', password: 'not-used-for-otp' });
    const ev = await s1.wait(e => e.ev === 'kbd-prompt'); assert.strictEqual(ev.prompts[0].prompt, 'Verification code: '); assert.strictEqual(ev.prompts[0].echo, false);
    assert.match(ev.sseId, /^[\w-]+\.\d+$/, 'SSE id = boot.seq');
    assert.strictEqual((await callApi(base, '', 'kbd:answer', ev.reqId, ['424242'])).j.data, true);
    assert.strictEqual((await pending).j.ok, true, 'OTP accepted, sign-in finished');
    s1.close();
    const [boot0, q] = ev.sseId.split('.'); const s2 = sse(base, '', `${boot0}.${Number(q) - 1}`);
    const again = await s2.wait(e => e.ev === 'kbd-prompt'); assert.strictEqual(again.reqId, ev.reqId, 'missed event replayed'); s2.close();
    const s3 = sse(base, '', 'oldboot.5'); await s3.wait(e => e.ev === 'resync'); s3.close();
  } finally { await sshd.close(); }
});

test('/api/send applies each numbered batch once and in order (no double typing on retry)', { skip: shAvailable() ? false : 'needs /bin/sh for the fixture SSH server' }, async () => {
  const sshd = await startSshd({ password: 'pw' });
  try {
    const base = await boot({}); const ev = sse(base, '');
    const id = (await callApi(base, '', 'servers:save', { name: 't', host: sshd.host, port: sshd.port, username: sshd.user, auth: 'password', password: 'pw', hostKey: sshd.fingerprint })).j.data;
    assert.strictEqual((await callApi(base, '', 'conn:connect', id)).j.ok, true);
    assert.strictEqual((await callApi(base, '', 'shell:open', id, 't1', 80, 24)).j.ok, true);
    const send = (n, b) => req(base, '/api/send', { method: 'POST', body: { c: 'client-1', n, b } });
    assert.strictEqual((await send(1, [['shell:write', id, 't1', 'echo X$((40+2))\n']])).status, 204);
    assert.strictEqual((await send(1, [['shell:write', id, 't1', 'echo X$((40+2))\n']])).status, 204, 'retry accepted');
    assert.strictEqual((await send(2, [['shell:write', id, 't1', 'echo DONE\n']])).status, 204);
    await ev.wait(() => ev.evs.filter(e => e.ev === 'shell-data').map(e => e.data).join('').includes('DONE\n'));
    const out = ev.evs.filter(e => e.ev === 'shell-data').map(e => e.data).join('');
    assert.strictEqual(out.split('X42').length - 1, 1, 'duplicate batch ignored'); assert.ok(out.indexOf('X42') < out.lastIndexOf('DONE'), 'order kept');
    ev.close(); await callApi(base, '', 'conn:disconnect', id);
  } finally { await sshd.close(); }
});
