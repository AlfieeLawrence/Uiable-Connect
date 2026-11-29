'use strict';
// Backup export / import (merge + replace), secrets re-encrypted on import, has_ flags/transient fields dropped.
const test = require('node:test'), assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path');
const { Store } = require('../lib/store');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ucstore-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const enc = s => 'e:' + Buffer.from(s).toString('hex'), dec = s => Buffer.from(s.slice(2), 'hex').toString();
const mk = n => new Store(path.join(tmp, n + '.json'), enc, dec);

test('export has decrypted secrets; import into a fresh store re-encrypts and round-trips', () => {
  const a = mk('a'); const id = a.upsert({ name: 'web', host: 'h1', auth: 'password', password: 'pw1', sudoPassword: 'sp' });
  a.setSnippets([{ id: 'n1', name: 'up', cmd: 'uptime', serverId: null }]);
  const dump = JSON.parse(JSON.stringify(a.exportAll()));
  assert.strictEqual(dump.servers[0].password, 'pw1'); assert.strictEqual(dump.snippets[0].cmd, 'uptime');
  const b = mk('b'); assert.strictEqual(b.importAll(dump, 'merge'), 1);
  assert.match(b.data.servers[0].password, /^e:/); assert.strictEqual(b.full(id).password, 'pw1'); assert.strictEqual(b.full(id).sudoPassword, 'sp');
  assert.ok(!fs.readFileSync(path.join(tmp, 'b.json'), 'utf8').includes('pw1'), 'no plaintext on disk');
});

test('merge updates by id and keeps others; replace swaps everything; junk fields stripped', () => {
  const s = mk('m'); const keep = s.upsert({ name: 'keep', host: 'k' }); const upd = s.upsert({ name: 'old', host: 'o' });
  s.importAll({ servers: [{ id: upd, name: 'new', host: 'o2', connected: true, has_password: true, fwdStatus: {} }, { name: 'added', host: 'x', port: 'abc' }], snippets: [] }, 'merge');
  assert.deepStrictEqual(s.data.servers.map(x => x.name).sort(), ['added', 'keep', 'new']);
  const n = s.data.servers.find(x => x.name === 'new'); assert.ok(!('connected' in n) && !('has_password' in n) && !('fwdStatus' in n));
  assert.strictEqual(s.data.servers.find(x => x.name === 'added').port, 22);
  s.importAll({ servers: [{ id: 'z', name: 'only', host: 'z' }], snippets: [{ id: 'q', name: 'q', cmd: 'ls' }] }, 'replace');
  assert.deepStrictEqual(s.data.servers.map(x => x.id), ['z']); assert.strictEqual(s.snippets().length, 1); assert.ok(!s.data.servers.find(x => x.id === keep));
  assert.throws(() => s.importAll({ nope: 1 }, 'merge'), /no servers/);
});

test('import when secrets cannot be stored: nothing is half-imported', () => {
  const s = new Store(path.join(tmp, 'n.json'), () => { const e = new Error('no keyring'); e.code = 'NO_SECURE_STORAGE'; throw e; }, dec);
  assert.throws(() => s.importAll({ servers: [{ name: 'a', host: 'h', password: 'x' }] }, 'replace'), e => e.code === 'NO_SECURE_STORAGE');
  assert.strictEqual(s.data.servers.length, 0);
  const drop = new Store(path.join(tmp, 'd.json'), () => null, dec); drop.importAll({ servers: [{ id: 'a', name: 'a', host: 'h', password: 'x' }] }, 'merge');
  assert.ok(!('password' in drop.data.servers[0]), "\"don't save passwords\" drops them on import");
});
