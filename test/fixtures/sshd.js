'use strict';
// In-process SSH server for tests (no system sshd needed). The host key is pinned: test/fixtures/hostkey is a
// test-only key, and its fingerprint is exported so tests connect with hostKey set (no TOFU prompt).
// Supports password, publickey and keyboard-interactive auth, exec (/bin/sh), pty shells, SFTP and -L forwards.
const { Server, utils } = require('ssh2');
const fs = require('fs'), path = require('path'), net = require('net'), crypto = require('crypto');
const { spawn } = require('child_process');
const HOSTKEY = fs.readFileSync(path.join(__dirname, 'hostkey'));
const fingerprint = (() => { const pub = utils.parseKey(HOSTKEY).getPublicSSH(); return 'SHA256:' + crypto.createHash('sha256').update(pub).digest('base64').replace(/=+$/, ''); })();
const shAvailable = () => process.platform !== 'win32' && fs.existsSync('/bin/sh');
const { STATUS_CODE: SC } = utils.sftp;
const attrsOf = st => ({ mode: st.mode, uid: st.uid, gid: st.gid, size: st.size, atime: Math.floor(st.atimeMs / 1000), mtime: Math.floor(st.mtimeMs / 1000) });
function sftpServe(sf, home) {
  const H = new Map(); let hid = 0; const mk = v => { const b = Buffer.alloc(4); b.writeUInt32BE(++hid); H.set(hid, v); return b; }; const get = b => H.get(b.readUInt32BE(0));
  const fail = (id, e) => sf.status(id, e && e.code === 'ENOENT' ? SC.NO_SUCH_FILE : e && e.code === 'EACCES' ? SC.PERMISSION_DENIED : SC.FAILURE, e && e.message);
  sf.on('REALPATH', (id, p) => { const r = path.posix.resolve(home, p === '.' || !p ? home : p); sf.name(id, [{ filename: r, longname: r, attrs: {} }]); });
  for (const op of ['STAT', 'LSTAT']) sf.on(op, (id, p) => { try { sf.attrs(id, attrsOf(op === 'STAT' ? fs.statSync(p) : fs.lstatSync(p))); } catch (e) { fail(id, e); } });
  sf.on('FSTAT', (id, h) => { const o = get(h); try { sf.attrs(id, attrsOf(fs.fstatSync(o.fd))); } catch (e) { fail(id, e); } });
  sf.on('OPENDIR', (id, p) => { try { sf.handle(id, mk({ dir: p, names: fs.readdirSync(p), done: false })); } catch (e) { fail(id, e); } });
  sf.on('READDIR', (id, h) => { const o = get(h); if (!o || o.done) return sf.status(id, SC.EOF); o.done = true;
    sf.name(id, o.names.map(n => { let st; try { st = fs.lstatSync(o.dir + '/' + n); } catch { return null; } return { filename: n, longname: `${st.isDirectory() ? 'd' : '-'}rw-r--r-- 1 u u ${st.size} Jan 1 00:00 ${n}`, attrs: attrsOf(st) }; }).filter(Boolean)); });
  sf.on('OPEN', (id, p, flags) => { try { sf.handle(id, mk({ fd: fs.openSync(p, utils.sftp.flagsToString(flags) || 'r') })); } catch (e) { fail(id, e); } });
  sf.on('READ', (id, h, off, len) => { const o = get(h); const b = Buffer.alloc(len); let n = 0; try { n = fs.readSync(o.fd, b, 0, len, off); } catch (e) { return fail(id, e); } if (!n) return sf.status(id, SC.EOF); sf.data(id, b.subarray(0, n)); });
  sf.on('WRITE', (id, h, off, data) => { const o = get(h); try { fs.writeSync(o.fd, data, 0, data.length, off); sf.status(id, SC.OK); } catch (e) { fail(id, e); } });
  sf.on('CLOSE', (id, h) => { const o = get(h); if (o && o.fd != null) try { fs.closeSync(o.fd); } catch {} H.delete(h.readUInt32BE(0)); sf.status(id, SC.OK); });
  sf.on('REMOVE', (id, p) => { try { fs.unlinkSync(p); sf.status(id, SC.OK); } catch (e) { fail(id, e); } });
  sf.on('RMDIR', (id, p) => { try { fs.rmdirSync(p); sf.status(id, SC.OK); } catch (e) { fail(id, e); } });
  sf.on('MKDIR', (id, p) => { try { fs.mkdirSync(p); sf.status(id, SC.OK); } catch (e) { fail(id, e); } });
  sf.on('RENAME', (id, a, b) => { try { fs.renameSync(a, b); sf.status(id, SC.OK); } catch (e) { fail(id, e); } });
  sf.on('SETSTAT', id => sf.status(id, SC.OK)); sf.on('FSETSTAT', id => sf.status(id, SC.OK));
}
// opts: { user, password, pubKeys: [openssh public key strings], kbd: [{ prompt, echo, answer }], home }
function startSshd(opts = {}) {
  const user = opts.user || 'uctest', home = opts.home || fs.mkdtempSync(path.join(require('os').tmpdir(), 'ucsshd-'));
  const conns = new Set(), seen = [];
  const keyOk = ctx => (opts.pubKeys || []).some(k => { const pk = utils.parseKey(k); return pk && !(pk instanceof Error) && ctx.key.algo === pk.type && Buffer.compare(ctx.key.data, pk.getPublicSSH()) === 0
    && (!ctx.signature || pk.verify(ctx.blob, ctx.signature, ctx.hashAlgo)); });
  const authKeysOk = ctx => { try { const f = path.join(home, '.ssh', 'authorized_keys'); return keyOk.call(null, ctx) || fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).some(line => { const pk = utils.parseKey(line.trim()); return pk && !(pk instanceof Error) && ctx.key.algo === pk.type && Buffer.compare(ctx.key.data, pk.getPublicSSH()) === 0 && (!ctx.signature || pk.verify(ctx.blob, ctx.signature, ctx.hashAlgo)); }); } catch { return keyOk(ctx); } };
  const srv = new Server({ hostKeys: [HOSTKEY] }, client => {
    conns.add(client); client.on('close', () => conns.delete(client)); client.on('error', () => {});
    client.on('authentication', ctx => { seen.push(ctx.method);
      if (ctx.username !== user) return ctx.reject();
      if (ctx.method === 'password' && opts.password && ctx.password === opts.password && !opts.kbd) return ctx.accept();
      if (ctx.method === 'publickey' && authKeysOk(ctx)) return ctx.signature ? (opts.kbdAfterKey ? ctx.reject(['keyboard-interactive'], true) : ctx.accept()) : ctx.accept();
      if (ctx.method === 'keyboard-interactive' && opts.kbd) return ctx.prompt(opts.kbd.map(k => ({ prompt: k.prompt, echo: !!k.echo })), opts.kbdTitle || 'Verify', 'Answer the questions', answers => {
        const ok = opts.kbd.every((k, i) => answers[i] === k.answer); ok ? ctx.accept() : ctx.reject(); });
      ctx.reject(opts.kbd ? ['keyboard-interactive', 'publickey'] : ['password', 'publickey']); });
    client.on('ready', () => {
      client.on('session', accept => { const session = accept();
        session.on('pty', a => a && a()); session.on('window-change', a => a && a()); session.on('env', a => a && a());
        session.on('exec', (a, _r, info) => { const ch = a(); const p = spawn('/bin/sh', ['-c', info.command], { cwd: home, env: { PATH: process.env.PATH, HOME: home, USER: user } });
          ch.stdin.pipe(p.stdin).on('error', () => {}); p.stdout.pipe(ch, { end: false }); p.stderr.pipe(ch.stderr, { end: false });
          p.on('close', code => { try { ch.exit(code || 0); ch.end(); } catch {} }); });
        session.on('shell', a => { const ch = a(); const p = spawn('/bin/sh', ['-i'], { cwd: home, env: { PATH: process.env.PATH, HOME: home, PS1: '$ ', UC_MARK: 'hello' } });
          ch.pipe(p.stdin).on('error', () => {}); p.stdout.pipe(ch); p.stderr.pipe(ch.stderr);
          p.on('close', code => { try { ch.exit(code || 0); ch.end(); } catch {} }); ch.on('close', () => p.kill()); });
        session.on('sftp', a => sftpServe(a(), home)); });
      client.on('tcpip', (accept, reject, info) => { const s = net.connect(info.destPort, info.destIP, () => { const ch = accept(); s.pipe(ch).pipe(s); ch.on('error', () => s.destroy()); s.on('error', () => ch.destroy()); });
        s.on('error', () => { try { reject(); } catch {} }); });
      // -R forwards (tcpip-forward): listen on the "server" side and open forwarded-tcpip channels back to the client
      const rf = new Map(); client.on('close', () => { for (const l of rf.values()) l.close(); });
      client.on('request', (accept, reject, name, info) => {
        if (name === 'tcpip-forward') { const l = net.createServer(sock => client.forwardOut(info.bindAddr, l.address().port, sock.remoteAddress || '127.0.0.1', sock.remotePort || 0, (e, ch) => {
            if (e) return sock.destroy(); sock.pipe(ch).pipe(sock); ch.on('error', () => sock.destroy()); sock.on('error', () => ch.destroy()); }));
          l.on('error', () => reject && reject()); l.listen(info.bindPort, info.bindAddr || '127.0.0.1', () => { rf.set(info.bindPort || l.address().port, l); accept && accept(l.address().port); }); return; }
        if (name === 'cancel-tcpip-forward') { const l = rf.get(info.bindPort); if (l) { l.close(); rf.delete(info.bindPort); } return accept && accept(); }
        reject && reject(); });
    });
  });
  return new Promise(res => srv.listen(opts.port || 0, '127.0.0.1', () => res({ port: srv.address().port, host: '127.0.0.1', user, home, fingerprint, seen,
    base: { host: '127.0.0.1', port: srv.address().port, username: user, hostKey: fingerprint },
    drop: () => { for (const c of conns) { try { c.end(); } catch {} } },
    close: () => new Promise(r => { for (const c of conns) { try { c.end(); } catch {} } srv.close(() => r()); }) })));
}
module.exports = { startSshd, fingerprint, shAvailable };
