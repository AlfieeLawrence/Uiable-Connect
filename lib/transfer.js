'use strict';
// C8: cancellable, resumable single-file transfers over SFTP. Data goes to "<dest>.ucpart" and is renamed into
// place when complete, so a cancelled/failed transfer leaves a partial file that the next attempt resumes from
// (after checking that its last WINDOW+CHUNK bytes match the source; otherwise it starts again).
// Chunks are read/written at explicit offsets with CONC requests in flight (as fast as ssh2's fastPut/fastGet).
const fs = require('fs');
const PART = '.ucpart', CHUNK = 32 * 1024, CONC = 64, WINDOW = CHUNK * CONC, CHECK = WINDOW + CHUNK;
const cancelled = part => Object.assign(new Error('Cancelled'), { code: 'CANCELLED', part });
const P = (fn) => new Promise((ok, no) => fn((e, x) => e ? no(e) : ok(x)));
const rstat = (s, p) => new Promise(r => s.stat(p, (e, x) => r(e ? null : x)));
const runlink = (s, p) => new Promise(r => s.unlink(p, () => r()));
async function rrename(s, a, b) {
  if (typeof s.ext_openssh_rename === 'function') { const ok = await new Promise(r => { try { s.ext_openssh_rename(a, b, e => r(!e)); } catch { r(false); } }); if (ok) return; }
  await runlink(s, b); await P(cb => s.rename(a, b, cb));
}
// positional I/O adapters: { read(pos, len) -> Buffer, write(pos, buf), close(), truncate(n) }
async function remoteFile(s, p, flags) { const h = await P(cb => s.open(p, flags, cb));
  return { read: (pos, len) => new Promise((ok, no) => { const b = Buffer.alloc(len); s.read(h, b, 0, len, pos, (e, n) => e ? no(e) : ok(b.subarray(0, n))); }),
    write: (pos, buf) => P(cb => s.write(h, buf, 0, buf.length, pos, cb)),
    truncate: n => P(cb => s.fsetstat(h, { size: n }, cb)).catch(() => {}),
    close: () => new Promise(r => s.close(h, () => r())) }; }
function localFile(p, flags) { const fd = fs.openSync(p, flags);
  return { read: (pos, len) => new Promise((ok, no) => { const b = Buffer.alloc(len); fs.read(fd, b, 0, len, pos, (e, n) => e ? no(e) : ok(b.subarray(0, n))); }),
    write: (pos, buf) => new Promise((ok, no) => fs.write(fd, buf, 0, buf.length, pos, e => e ? no(e) : ok())),
    truncate: async n => { try { fs.ftruncateSync(fd, n); } catch {} },
    close: async () => { try { fs.closeSync(fd); } catch {} } }; }
// how much of a partial can be kept: its size if its tail matches the source, else 0
async function resumable(partSize, total, readPart, readSrc) {
  if (!partSize || partSize > total) return 0; const n = Math.min(CHECK, partSize);
  try { const [a, b] = await Promise.all([readPart(partSize - n, n), readSrc(partSize - n, n)]); return a.length === n && a.equals(b) ? partSize : 0; } catch { return 0; }
}
// copy src[start..total) -> dst at the same offsets; on cancel, waits for in-flight chunks so the partial is contiguous
async function copyRange(src, dst, start, total, name, onProg, isDead) {
  let next = start, done = start, last = 0, err = null, dead = false; const inflight = new Set();
  const tick = () => { const now = Date.now(); if (onProg && (now - last > 200 || done === total)) { last = now; onProg({ name, t: done, tot: total, from: start }); } };
  const one = async pos => { const b = await src.read(pos, Math.min(CHUNK, total - pos)); if (!b.length) throw new Error('Source ended early'); await dst.write(pos, b); done += b.length; tick(); };
  while (next < total || inflight.size) {
    while (!err && !dead && next < total && inflight.size < CONC) { if (isDead && isDead()) { dead = true; break; }
      const pos = next; next += Math.min(CHUNK, total - pos); const pr = one(pos).catch(e => { err = err || e; }).finally(() => inflight.delete(pr)); inflight.add(pr); }
    if (!inflight.size) break; await Promise.race(inflight);
  }
  if (err) throw err; // a failed chunk may leave a hole; the tail check (CHECK > in-flight window) catches it on resume
  return dead;
}
// local -> remote
async function putFile(s, local, dest, { onProg, isDead, resume = true, name } = {}) {
  const total = fs.statSync(local).size, part = dest + PART; name = name || dest.split('/').pop();
  const src = localFile(local, 'r');
  try {
    let start = 0; if (resume) { const st = await rstat(s, part); if (st && st.size) { const pf = await remoteFile(s, part, 'r'); try { start = await resumable(st.size, total, pf.read, src.read); } finally { await pf.close(); } } }
    if (isDead && isDead()) throw cancelled(part);
    const dst = await remoteFile(s, part, start ? 'r+' : 'w');
    let dead; try { if (!start) await dst.truncate(0); else await dst.truncate(start); dead = await copyRange(src, dst, start, total, name, onProg, isDead); } finally { await dst.close(); }
    if (dead) throw cancelled(part);
    if (!total && onProg) onProg({ name, t: 0, tot: 0, from: 0 });
    await rrename(s, part, dest); return { dest, resumedFrom: start, size: total };
  } finally { await src.close(); }
}
// remote -> local
async function getFile(s, remote, dest, { onProg, isDead, resume = true, name } = {}) {
  const st = await rstat(s, remote); if (!st) throw Object.assign(new Error('No such file'), { code: 'ENOENT' });
  const total = st.size, part = dest + PART; name = name || remote.split('/').pop();
  const src = await remoteFile(s, remote, 'r');
  try {
    let start = 0; if (resume && fs.existsSync(part)) { const pf = localFile(part, 'r'); try { start = await resumable(fs.statSync(part).size, total, pf.read, src.read); } finally { await pf.close(); } }
    if (isDead && isDead()) throw cancelled(part);
    const dst = localFile(part, start ? 'r+' : 'w');
    let dead; try { await dst.truncate(start); dead = await copyRange(src, dst, start, total, name, onProg, isDead); } finally { await dst.close(); }
    if (dead) throw cancelled(part);
    fs.renameSync(part, dest); return { dest, resumedFrom: start, size: total };
  } finally { await src.close(); }
}
// Ordered readable stream over parallel positional reads (ssh2's createReadStream reads one chunk at a time,
// which is ~40x slower on a busy link). Used for web downloads.
function fastReadStream(s, p, { start = 0, total }) {
  const { Readable } = require('stream');
  async function* gen() { const f = await remoteFile(s, p, 'r'); const q = []; let next = start;
    try { while (q.length || next < total) {
        while (q.length < CONC && next < total) { const len = Math.min(CHUNK, total - next); const pr = f.read(next, len); pr.catch(() => {}); q.push(pr); next += len; }
        const b = await q.shift(); if (!b.length) break; yield b; } }
    finally { await Promise.allSettled(q); await f.close(); } }
  return Readable.from(gen(), { objectMode: false });
}
// after a cancel: keep the partial for a later resume, or delete it
async function dropPartial(s, part, local) { if (!part) return; if (local) { try { fs.unlinkSync(part); } catch {} } else await runlink(s, part); }
module.exports = { putFile, getFile, dropPartial, fastReadStream, resumable, PART, CHUNK, CHECK };
