'use strict';
// C8: cancel (partial deleted or kept) and resume by offset, over a real SFTP server; plus the bridges' wiring.
const test = require('node:test'), assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto');
const { startSshd, shAvailable } = require('./fixtures/sshd');
const { makeSession } = require('../lib/core');
const { putFile, getFile, dropPartial, resumable, fastReadStream, PART } = require('../lib/transfer');
const SKIP = shAvailable() ? false : 'needs /bin/sh for the fixture SSH server';

test('resumable(): keeps a partial only when its tail matches the source', async () => {
  const src = crypto.randomBytes(300000), rd = b => async (o, n) => b.subarray(o, o + n);
  assert.strictEqual(await resumable(100000, src.length, rd(src.subarray(0, 100000)), rd(src)), 100000);
  const bad = Buffer.from(src.subarray(0, 100000)); bad[99990] ^= 1;
  assert.strictEqual(await resumable(100000, src.length, rd(bad), rd(src)), 0, 'tail differs -> start over');
  assert.strictEqual(await resumable(400000, src.length, rd(src), rd(src)), 0, 'bigger than the source');
  assert.strictEqual(await resumable(0, src.length, rd(src), rd(src)), 0);
});

test('upload + download: cancel leaves .ucpart, resume finishes byte-identical, delete drops it', { skip: SKIP }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ucxfer-home-')), loc = fs.mkdtempSync(path.join(os.tmpdir(), 'ucxfer-loc-'));
  const sshd = await startSshd({ password: 'pw', home });
  try {
    const s = makeSession({ ...sshd.base, auth: 'password', password: 'pw' }); await s.connect(); const sftp = await s.sftp();
    const data = crypto.randomBytes(3 * 1024 * 1024 + 123), local = path.join(loc, 'big.bin'); fs.writeFileSync(local, data);
    const dest = path.join(home, 'big.bin').split(path.sep).join('/');
    // cancel after ~1 MB
    let seen = 0, ticks = 0; const e = await putFile(sftp, local, dest, { onProg: p => { seen = p.t; }, isDead: () => ++ticks > 32 }).catch(x => x);
    assert.strictEqual(e.code, 'CANCELLED'); assert.strictEqual(e.part, dest + PART);
    const partSize = fs.statSync(path.join(home, 'big.bin' + PART)).size; assert.ok(partSize > 0 && partSize < data.length, 'partial kept on the server');
    assert.ok(!fs.existsSync(path.join(home, 'big.bin')), 'destination not created until complete');
    const progs = []; const r = await putFile(sftp, local, dest, { onProg: p => progs.push(p) });
    assert.strictEqual(r.resumedFrom, partSize); assert.ok(progs[0].from === partSize);
    assert.ok(fs.readFileSync(path.join(home, 'big.bin')).equals(data), 'resumed upload is identical'); assert.ok(!fs.existsSync(path.join(home, 'big.bin' + PART)));
    // corrupted partial -> restart from 0
    fs.writeFileSync(path.join(home, 'big.bin' + PART), crypto.randomBytes(500000)); assert.strictEqual((await putFile(sftp, local, dest)).resumedFrom, 0);
    assert.ok(fs.readFileSync(path.join(home, 'big.bin')).equals(data));
    // download: cancel, resume
    const ldest = path.join(loc, 'back.bin'); seen = 0; ticks = 0;
    const e2 = await getFile(sftp, dest, ldest, { onProg: p => { seen = p.t; }, isDead: () => ++ticks > 45 }).catch(x => x);
    assert.strictEqual(e2.code, 'CANCELLED'); assert.ok(fs.existsSync(ldest + PART));
    const r2 = await getFile(sftp, dest, ldest); assert.ok(r2.resumedFrom > 0); assert.ok(fs.readFileSync(ldest).equals(data));
    // cancel + delete partial
    seen = 0; ticks = 0; const e3 = await getFile(sftp, dest, path.join(loc, 'x.bin'), { onProg: p => { seen = p.t; }, isDead: () => ++ticks > 15 }).catch(x => x);
    await dropPartial(sftp, e3.part, true); assert.ok(!fs.existsSync(path.join(loc, 'x.bin' + PART)));
    seen = 0; ticks = 0; const e4 = await putFile(sftp, local, home.split(path.sep).join('/') + '/y.bin', { onProg: p => { seen = p.t; }, isDead: () => ++ticks > 15 }).catch(x => x);
    await dropPartial(sftp, e4.part, false); assert.ok(!fs.existsSync(path.join(home, 'y.bin' + PART)));
    // web downloads: ordered parallel reads, byte-identical; destroying early closes cleanly
    const chunks = []; await new Promise((ok, no) => { const r = fastReadStream(sftp, dest, { total: data.length }); r.on('data', c => chunks.push(c)); r.on('end', ok); r.on('error', no); });
    assert.ok(Buffer.concat(chunks).equals(data), 'fastReadStream output matches');
    await new Promise(ok => { const r = fastReadStream(sftp, dest, { total: data.length }); r.once('data', () => { r.destroy(); }); r.on('close', ok); });
    // Session.upload passes isDead through
    seen = 0; ticks = 0; const e5 = await s.upload(local, home.split(path.sep).join('/'), p => { seen = p.t; }, { isDead: () => ++ticks > 9 }).catch(x => x); assert.strictEqual(e5.code, 'CANCELLED');
    s.end();
  } finally { await sshd.close(); fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(loc, { recursive: true, force: true }); }
});

test('desktop, web and mobile wire cancel(cx, keep) and resume', () => {
  const rd = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  assert.match(rd('main.js'), /'fs:cancel', \(cx, keep\)/); assert.match(rd('main.js'), /cancellable\(id, S\(id\), false/);
  assert.match(rd('server/server.js'), /'fs:partCheck'/); assert.match(rd('server/server.js'), /offset/);
  const wb = rd('server/web/web-bridge.js'); assert.match(wb, /getReader\(\)/); assert.match(wb, /AbortController/); assert.match(wb, /fs:dropPart/);
  const mb = rd('mobile/web/bridge.js'); assert.match(mb, /\.ucpart/); assert.match(mb, /'fs:cancel': async \(cx, keep\)/);
  assert.match(rd('src/app.js'), /Keep to resume/);
});
