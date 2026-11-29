'use strict';
// C4: secret storage without a keyring — never silent plaintext; master password (scrypt + AES-GCM); don't-save; migration.
const test = require('node:test'), assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path');
const { makeSecretCodec } = require('../lib/secrets');
const { Store } = require('../lib/store');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ucsec-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const fakeSafe = (on = true) => ({ on, isEncryptionAvailable() { return this.on; }, encryptString: s => Buffer.from('K' + s), decryptString: b => b.toString().slice(1) });
const mkStore = (safe, name) => { let codec; const st = new Store(path.join(tmp, name + '.json'), s => codec.enc(s), s => codec.dec(s));
  codec = makeSecretCodec(safe, { get: (k, d) => st.setting(k, d), set: (k, v) => st.setSetting(k, v) }); return { st, codec }; };

test('keyring available: e: values, nothing readable on disk', () => {
  const { st, codec } = mkStore(fakeSafe(true), 'kr');
  const id = st.upsert({ name: 'a', host: 'h', auth: 'password', password: 'hunter2' });
  assert.match(st.data.servers[0].password, /^e:/); assert.strictEqual(st.full(id).password, 'hunter2'); assert.strictEqual(codec.status().policy, 'keyring');
});

test('no keyring and no choice: saving a secret throws NO_SECURE_STORAGE and writes nothing', () => {
  const { st, codec } = mkStore(fakeSafe(false), 'none');
  assert.throws(() => st.upsert({ name: 'a', host: 'h', auth: 'password', password: 'pw' }), e => e.code === 'NO_SECURE_STORAGE');
  assert.strictEqual(st.data.servers.length, 0, 'nothing changed'); assert.ok(!fs.existsSync(path.join(tmp, 'none.json')) || !fs.readFileSync(path.join(tmp, 'none.json'), 'utf8').includes('pw'));
  assert.strictEqual(codec.status().policy, 'none');
});

test('master password: scrypt + AES-GCM, lock/unlock, wrong password rejected', () => {
  const { st, codec } = mkStore(fakeSafe(false), 'm');
  assert.throws(() => codec.setMaster('short'), /8 characters/);
  codec.setMaster('correct horse'); const id = st.upsert({ name: 'a', host: 'h', auth: 'password', password: 'pw-secret' });
  const raw = fs.readFileSync(path.join(tmp, 'm.json'), 'utf8'); assert.ok(!raw.includes('pw-secret')); assert.match(st.data.servers[0].password, /^m:/);
  codec.lock(); assert.throws(() => st.full(id), e => e.code === 'SECRETS_LOCKED'); assert.strictEqual(codec.status().locked, true);
  assert.throws(() => codec.unlock('wrong password'), /Wrong master password/);
  codec.unlock('correct horse'); assert.strictEqual(st.full(id).password, 'pw-secret');
});

test("don't save: secrets stay in memory only, has_ flags still true", () => {
  const { st, codec } = mkStore(fakeSafe(false), 'ns'); codec.setNoSave();
  const id = st.upsert({ name: 'a', host: 'h', auth: 'password', password: 'mem-only' });
  assert.ok(!fs.readFileSync(path.join(tmp, 'ns.json'), 'utf8').includes('mem-only')); assert.strictEqual(st.full(id).password, 'mem-only');
  assert.strictEqual(st.list()[0].has_password, true);
});

test('legacy p: values: counted, migrated to the keyring when it appears, or to the master key, or moved off disk', () => {
  const legacy = 'p:' + Buffer.from('old-pw').toString('base64');
  const seed = name => fs.writeFileSync(path.join(tmp, name + '.json'), JSON.stringify({ servers: [{ id: 's1', name: 'x', auth: 'password', password: legacy }] }));
  seed('mig1'); { const safe = fakeSafe(false); const { st, codec } = mkStore(safe, 'mig1');
    assert.deepStrictEqual(st.migrateSecrets(codec.needsMigration), { migrated: 0, plaintext: 1 }, 'nothing to migrate to yet');
    safe.on = true; assert.deepStrictEqual(st.migrateSecrets(codec.needsMigration), { migrated: 1, plaintext: 0 });
    assert.match(st.data.servers[0].password, /^e:/); assert.strictEqual(st.full('s1').password, 'old-pw'); }
  seed('mig2'); { const { st, codec } = mkStore(fakeSafe(false), 'mig2'); codec.setMaster('long enough pw'); st.migrateSecrets(codec.needsMigration);
    assert.match(st.data.servers[0].password, /^m:/); assert.ok(!fs.readFileSync(path.join(tmp, 'mig2.json'), 'utf8').includes(legacy)); }
  seed('mig3'); { const { st, codec } = mkStore(fakeSafe(false), 'mig3'); codec.setNoSave(); assert.strictEqual(st.plainToMemory(), 1);
    assert.ok(!fs.readFileSync(path.join(tmp, 'mig3.json'), 'utf8').includes(legacy.slice(2))); assert.strictEqual(st.full('s1').password, 'old-pw'); }
  // m: moves to the keyring once one is available and the master key is unlocked
  { const safe = fakeSafe(false); const { st, codec } = mkStore(safe, 'mig4'); codec.setMaster('long enough pw'); st.upsert({ id: undefined, name: 'y', auth: 'password', password: 'q' });
    safe.on = true; st.migrateSecrets(codec.needsMigration); assert.match(st.data.servers[0].password, /^e:/); }
});

test('main.js uses the codec (no silent base64 fallback) and exposes secrets:* channels', () => {
  const m = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.doesNotMatch(m, /'p:' \+ Buffer/); assert.match(m, /makeSecretCodec\(safeStorage/);
  for (const ch of ['secrets:status', 'secrets:setMaster', 'secrets:unlock', 'secrets:nosave']) assert.match(m, new RegExp(`h\\('${ch}'`));
});
