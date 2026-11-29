'use strict';
// C9: key generation, vault storage, install (ssh-copy-id) and switching to key sign-in, agent, ssh config parsing.
const test = require('node:test'), assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path');
const { generateKey, importKey, fingerprint, installCommand, validPub, agentPath, keyChannels } = require('../lib/keys');
const { parseSshConfig } = require('../src/sshconfig');
const { Store } = require('../lib/store');
const { makeSession, testConnection } = require('../lib/core');
const { startSshd, shAvailable } = require('./fixtures/sshd');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'uckeys-')); test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const enc = s => 'e:' + Buffer.from(s).toString('hex'), dec = s => Buffer.from(s.slice(2), 'hex').toString();

test('ed25519 generation (with/without passphrase), import, fingerprint', () => {
  const k = generateKey({ name: 'laptop', comment: 'alfie@laptop' });
  assert.match(k.privateKey, /BEGIN OPENSSH PRIVATE KEY/); assert.match(k.publicKey, /^ssh-ed25519 [A-Za-z0-9+/]+=* alfie@laptop$/); assert.match(k.fingerprint, /^SHA256:[A-Za-z0-9+/]{43}$/);
  assert.strictEqual(importKey({ privateKey: k.privateKey }).fingerprint, k.fingerprint);
  const p = generateKey({ name: 'locked', passphrase: 'correct horse' });
  assert.throws(() => importKey({ privateKey: p.privateKey }), /passphrase/); assert.strictEqual(importKey({ privateKey: p.privateKey, passphrase: 'correct horse' }).fingerprint, p.fingerprint);
  assert.throws(() => importKey({ privateKey: k.publicKey }), /private key|public key/);
  assert.strictEqual(fingerprint(k.publicKey), k.fingerprint);
});
test('install command is idempotent and refuses anything that is not a public key', () => {
  const k = generateKey({}); const c = installCommand(k.publicKey);
  assert.match(c, /umask 077/); assert.match(c, /grep -qxF/); assert.match(c, /chmod 600 ~\/\.ssh\/authorized_keys/);
  for (const bad of ["ssh-ed25519 AAAA'; rm -rf ~ #", 'hello', 'ssh-ed25519 AAAA\nssh-rsa BBBB']) assert.throws(() => installCommand(bad), /valid public key/);
  assert.ok(validPub(k.publicKey));
});
test('vault: secrets encrypted on disk, keyId copies the key into a server, backups carry keys, no-save refuses', () => {
  const st = new Store(path.join(tmp, 'v.json'), enc, dec); const k = generateKey({ name: 'k1', passphrase: 'pp-123456' });
  const id = st.addKey(k); const raw = fs.readFileSync(path.join(tmp, 'v.json'), 'utf8'); assert.ok(!raw.includes('OPENSSH PRIVATE') && !raw.includes('pp-123456'));
  assert.deepStrictEqual(Object.keys(st.keys()[0]).sort(), ['created', 'fingerprint', 'has_passphrase', 'id', 'name', 'publicKey', 'type']);
  const sid = st.upsert({ name: 's', host: 'h', auth: 'key', keyId: id }); const f = st.full(sid); assert.strictEqual(f.privateKey, k.privateKey); assert.strictEqual(f.passphrase, 'pp-123456'); assert.strictEqual(f.keyName, 'k1');
  const dump = JSON.parse(JSON.stringify(st.exportAll())); assert.strictEqual(dump.keys[0].privateKey, k.privateKey);
  const st2 = new Store(path.join(tmp, 'v2.json'), enc, dec); st2.importAll(dump, 'merge'); assert.strictEqual(st2.keyFull(id).privateKey, k.privateKey);
  const ns = new Store(path.join(tmp, 'v3.json'), () => null, dec); assert.throws(() => ns.addKey(k), e => e.code === 'NO_SECURE_STORAGE');
});
test('agent: SSH_AUTH_SOCK, Windows OpenSSH pipe, then Pageant; missing agent is a clear error', async () => {
  assert.strictEqual(agentPath({ SSH_AUTH_SOCK: '/tmp/a.sock' }, 'linux'), '/tmp/a.sock');
  assert.strictEqual(agentPath({}, 'win32', () => true), '\\\\.\\pipe\\openssh-ssh-agent'); assert.strictEqual(agentPath({}, 'win32', () => false), 'pageant');
  assert.strictEqual(agentPath({}, 'linux'), null);
  const was = process.env.SSH_AUTH_SOCK; delete process.env.SSH_AUTH_SOCK;
  try { if (process.platform !== 'win32') await assert.rejects(testConnection({ host: '127.0.0.1', port: 1, username: 'x', auth: 'agent' }), /No SSH agent/); } finally { if (was) process.env.SSH_AUTH_SOCK = was; }
});
test('ssh config: hosts, aliases, wildcards skipped, Match blocks, ProxyJump, IdentityFile via reader', () => {
  const cfg = `# comment\nHost *\n  User nobody\nHost web-01 web\n  HostName 192.168.1.20\n  User alfie\n  Port 2222\n  IdentityFile ~/.ssh/id_ed25519\nHost db\n  HostName=10.0.0.5\n  ProxyJump web-01\nMatch host x\n  User ignored\nHost "quoted"\n  HostName q.example`;
  const l = parseSshConfig(cfg, p => p === '~/.ssh/id_ed25519' ? '-----BEGIN OPENSSH PRIVATE KEY-----\nx\n' : null);
  assert.deepStrictEqual(l.map(x => [x.name, x.host, x.username, x.port]), [['web-01', '192.168.1.20', 'alfie', 2222], ['db', '10.0.0.5', '', 22], ['quoted', 'q.example', '', 22]]);
  assert.match(l[0].privateKey, /OPENSSH/); assert.strictEqual(l[0].keyName, 'id_ed25519'); assert.strictEqual(l[1].jump, 'web-01');
  assert.strictEqual(parseSshConfig(cfg)[0].privateKey, '', 'web/mobile: no key reading');
});
test('live: install on a password server, test key sign-in, switch the connection to the key', { skip: shAvailable() ? false : 'needs /bin/sh' }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'uckeyhome-')); const sshd = await startSshd({ password: 'pw', home });
  try {
    const st = new Store(path.join(tmp, 'live.json'), enc, dec); const sid = st.upsert({ name: 'x', host: sshd.host, port: sshd.port, username: sshd.user, auth: 'password', password: 'pw', hostKey: sshd.fingerprint });
    const sess = makeSession(st.full(sid)); await sess.connect();
    const ch = keyChannels({ store: st, S: () => sess, testConnection });
    const g = ch['keys:generate']({ name: 'test-key' }); assert.strictEqual(ch['keys:list']().length, 1);
    assert.throws(() => ch['keys:import']({ privateKey: st.keyFull(g.id).privateKey }), /already/);
    const r1 = await ch['keys:install'](sid, g.id, false); assert.deepStrictEqual(r1, { installed: true, switched: false });
    await ch['keys:install'](sid, g.id, false); const ak = fs.readFileSync(path.join(home, '.ssh', 'authorized_keys'), 'utf8');
    assert.strictEqual(ak.split('\n').filter(l => l.trim() === g.publicKey).length, 1, 'added once');
    assert.strictEqual((fs.statSync(path.join(home, '.ssh', 'authorized_keys')).mode & 0o777), 0o600);
    const r2 = await ch['keys:install'](sid, g.id, true); assert.strictEqual(r2.switched, true);
    const f = st.full(sid); assert.strictEqual(f.auth, 'key'); assert.ok(!f.password, 'password removed'); assert.ok((await testConnection({ ...f })).ok);
    sess.end();
  } finally { await sshd.close(); fs.rmSync(home, { recursive: true, force: true }); }
});
test('live: agent sign-in through a real ssh-agent', { skip: shAvailable() && fs.existsSync('/usr/bin/ssh-agent') && fs.existsSync('/usr/bin/ssh-add') ? false : 'needs ssh-agent and /bin/sh' }, async () => {
  const { execFileSync, spawn } = require('child_process');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ucagent-')); const sock = path.join(home, 'agent.sock');
  const agent = spawn('/usr/bin/ssh-agent', ['-D', '-a', sock], { stdio: 'ignore' });
  try {
    for (let i = 0; i < 50 && !fs.existsSync(sock); i++) await new Promise(r => setTimeout(r, 50));
    const k = generateKey({ name: 'agent-key' }); const kf = path.join(home, 'id'); fs.writeFileSync(kf, k.privateKey, { mode: 0o600 });
    execFileSync('/usr/bin/ssh-add', [kf], { env: { ...process.env, SSH_AUTH_SOCK: sock }, stdio: 'ignore' });
    fs.mkdirSync(path.join(home, '.ssh')); fs.writeFileSync(path.join(home, '.ssh', 'authorized_keys'), k.publicKey + '\n');
    const sshd = await startSshd({ home }); const was = process.env.SSH_AUTH_SOCK; process.env.SSH_AUTH_SOCK = sock;
    try { assert.ok((await testConnection({ ...sshd.base, auth: 'agent' })).ok); } finally { if (was) process.env.SSH_AUTH_SOCK = was; else delete process.env.SSH_AUTH_SOCK; await sshd.close(); }
  } finally { agent.kill(); fs.rmSync(home, { recursive: true, force: true }); }
});
