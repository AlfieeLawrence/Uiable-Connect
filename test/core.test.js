'use strict';
// Live SSH tests against the in-process fixture server (test/fixtures/sshd.js) with its host key pinned.
// Skips with a reason where /bin/sh isn't available (e.g. Windows); fails properly (non-zero) otherwise.
const test = require('node:test'), assert = require('node:assert');
const fs = require('fs'), http = require('http'), os = require('os'), path = require('path');
const { utils } = require('ssh2');
const { Session, testConnection } = require('../lib/core');
const { Store } = require('../lib/store');
const { startSshd, shAvailable } = require('./fixtures/sshd');
const SKIP = shAvailable() ? false : 'needs /bin/sh for the fixture SSH server (not available on this platform)';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'uccore-'));
const ed = utils.generateKeyPairSync('ed25519'), rsa = utils.generateKeyPairSync('rsa', { bits: 2048, passphrase: 'secret', cipher: 'aes256-cbc' });
let sshd;
test.before(async () => { if (!SKIP) sshd = await startSshd({ password: 'pw123', pubKeys: [ed.public, rsa.public] }); });
test.after(async () => { if (sshd) await sshd.close(); fs.rmSync(tmp, { recursive: true, force: true }); });
const get = p => new Promise((r, j) => http.get('http://127.0.0.1:' + p + '/', res => { let b = ''; res.on('data', d => b += d); res.on('end', () => r(b)); }).on('error', j));

test('auth: password, bad password, ed25519 key, rsa key + passphrase; pinned host key', { skip: SKIP }, async () => {
  assert.ok((await testConnection({ ...sshd.base, auth: 'password', password: 'pw123' })).ok);
  await assert.rejects(testConnection({ ...sshd.base, auth: 'password', password: 'bad' }));
  assert.ok((await testConnection({ ...sshd.base, auth: 'key', privateKey: ed.private })).ok);
  assert.ok((await testConnection({ ...sshd.base, auth: 'key', privateKey: rsa.private, passphrase: 'secret' })).ok);
  await assert.rejects(testConnection({ ...sshd.base, hostKey: 'SHA256:AAAA', auth: 'password', password: 'pw123' }), /HOSTKEY_CHANGED/);
  await assert.rejects(testConnection({ ...sshd.base, hostKey: undefined, auth: 'password', password: 'pw123' }), /HOSTKEY_UNKNOWN/);
});

test('session: stats, forwards, SFTP, upload/download, shell', { skip: SKIP }, async () => {
  const s = await new Session({ ...sshd.base, auth: 'password', password: 'pw123' }).connect();
  try {
    await s.stats(); await new Promise(r => setTimeout(r, 300)); const b = await s.stats();
    assert.ok(b.memTotal > 0 && b.uptime > 0, 'stats parse');
    const web = http.createServer((q, r) => r.end('<title>Uiable</title>')); await new Promise(r => web.listen(0, '127.0.0.1', r)); const wp = web.address().port;
    try {
      await s.startForward({ id: 'u', localPort: 0, remoteHost: '127.0.0.1', remotePort: wp });
      const lp = s.forwards.get('u').server.address().port;
      assert.match(await get(lp), /Uiable/, 'forward serves the page');
      assert.ok(!(await s.checkLocalPort(lp)).free, 'in-use port detected');
      s.stopForward('u'); await new Promise(r => setTimeout(r, 100)); assert.ok((await s.checkLocalPort(lp)).free, 'stop frees port');
    } finally { web.close(); }
    const home = await s.home(); const dir = home + '/uc_t';
    await s.mkdir(dir); await s.writeText(dir + '/a.txt', 'hi\n');
    assert.strictEqual(await s.readText(dir + '/a.txt'), 'hi\n'); await s.rename(dir + '/a.txt', dir + '/b.txt');
    assert.deepStrictEqual((await s.list(dir)).map(f => f.name), ['b.txt']);
    fs.mkdirSync(tmp + '/sub'); fs.writeFileSync(tmp + '/sub/c.bin', Buffer.alloc(3e6, 7));
    await s.upload(tmp + '/sub', dir); assert.strictEqual((await s.list(dir + '/sub'))[0].size, 3e6, 'folder upload');
    const out = fs.mkdtempSync(tmp + '/dl'); await s.download(dir + '/sub', out); assert.strictEqual(fs.statSync(out + '/sub/c.bin').size, 3e6, 'folder download');
    await s.remove(dir); assert.ok(!(await s.isDir(dir)), 'recursive delete');
    let buf = ''; s.emit = (ev, d) => { if (ev === 'shell-data') buf += d.data; };
    await s.openShell('t1', 80, 24); s.shellWrite('t1', 'echo MARK=$UC_MARK\n'); await new Promise(r => setTimeout(r, 800));
    assert.match(buf, /MARK=hello/, 'interactive shell'); s.shellClose('t1');
  } finally { s.end(); }
});

test('store encrypts secrets, adds the default 8080 forward, keeps blank passwords', () => {
  const f = path.join(tmp, 'st.json');
  const st = new Store(f, x => 'e:' + Buffer.from(x).toString('hex'), x => Buffer.from(x.slice(2), 'hex').toString());
  const id = st.upsert({ name: 'n', host: 'h', username: 'u', auth: 'password', password: 'pw' });
  assert.ok(!fs.readFileSync(f, 'utf8').includes('"pw"')); assert.strictEqual(st.full(id).password, 'pw');
  assert.ok(!('password' in st.list()[0])); assert.strictEqual(st.list()[0].forwards[0].localPort, 8080);
  st.upsert({ id, password: '' }); assert.strictEqual(st.full(id).password, 'pw');
});
