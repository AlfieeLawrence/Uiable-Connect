'use strict';
// Uiable Connect for Docker: serves the same UI (../src) as a web app and implements the window.uc channels over
// HTTP (POST /api/call, /api/send) + Server-Sent Events (/api/events), backed by lib/core.js (ssh2). No extra deps.
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto'), os = require('os');
const { isNetworkError, makeSession, testConnection, testSudo, sudoExec, sudoCanNopass, inflightConnect, jumpSock, listDockerPs, sudoReadText, sudoWriteText, sudoList, sudoUploadPath, sudoCopySame, sudoRemove, sudoMkdir, sudoRename, sudoStageOut, copyAcross, friendlyFsError } = require('../lib/core');
const net = require('net');
const { Store } = require('../lib/store');
const { History } = require('../lib/history');
const { WebSessions, totpOk } = require('../lib/websessions');
// Safety net: a dropped SSH connection must not kill the container's server. Known network errors are
// logged and ignored; anything else is logged and the process exits (as Node would) so Docker restarts it.
process.on('uncaughtException', e => {
  if (isNetworkError(e)) { console.error('[uncaught network error, ignored]', (e && e.stack) || e); return; }
  console.error('[uncaught exception]', (e && e.stack) || e); process.exit(1);
});
process.on('unhandledRejection', e => { if (isNetworkError(e)) return console.error('[unhandled network rejection, ignored]', (e && e.stack) || e);
  console.error('[unhandled rejection]', (e && e.stack) || e); process.exit(1); });
const VERSION = require('../package.json').version;
const DATA = process.env.UC_DATA || '/data', PORT = Number(process.env.PORT || 8484), BIND = process.env.UC_BIND || '0.0.0.0';
const FWD_BIND = process.env.UC_FWD_BIND || '0.0.0.0'; // forwards listen inside the container; publish the ports in compose
// A container can't open arbitrary ports on the PC: each forward's PC-side port must be published
// at `docker run` / compose time. UC_FWD_PORTS tells the app which PC ports are published so it can
// warn before you pick one Docker can't deliver. Default matches docker-compose.yml (8080-8090).
const HOST_NET = process.env.UC_HOST_NET === '1'; // host networking: no port mapping needed, any PC port works
const FWD_PORTS = new Set();
for (const part of (process.env.UC_FWD_PORTS || '8000-8099').split(',')) {
  const m = part.trim().match(/^(\d+)(?:-(\d+))?$/); if (!m) continue;
  for (let p = +m[1]; p <= +(m[2] || m[1]); p++) FWD_PORTS.add(p);
}
const PASSWORD = process.env.UC_PASSWORD || '';
const TOTP = (process.env.UC_TOTP_SECRET || '').trim(); // optional 2FA (base32, any authenticator app)
const ALLOWED = (process.env.UC_ALLOWED_HOSTS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
fs.mkdirSync(DATA, { recursive: true });

// ---- secrets: AES-256-GCM with UC_SECRET (any string) or a random key kept in the volume
let KEY;
if (process.env.UC_SECRET) KEY = crypto.createHash('sha256').update(process.env.UC_SECRET).digest();
else { const kf = path.join(DATA, 'secret.key'); try { KEY = Buffer.from(fs.readFileSync(kf, 'utf8').trim(), 'base64'); } catch {}
  if (!KEY || KEY.length !== 32) { KEY = crypto.randomBytes(32); fs.writeFileSync(kf, KEY.toString('base64'), { mode: 0o600 }); } }
const enc = s => { const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', KEY, iv); const ct = Buffer.concat([c.update(s, 'utf8'), c.final()]);
  return 'g:' + Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64'); };
const dec = s => { if (!s.startsWith('g:')) throw new Error('Unknown secret format'); const b = Buffer.from(s.slice(2), 'base64');
  const d = crypto.createDecipheriv('aes-256-gcm', KEY, b.subarray(0, 12)); d.setAuthTag(b.subarray(12, 28)); return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8'); };
const store = new Store(path.join(DATA, 'servers.json'), enc, dec);
const hist = new History(path.join(DATA, 'logs'));
const log = (id, ev, detail) => { if (store.setting('history', true)) { const s = store.list().find(x => x.id === id); hist.add(id, s ? s.name || s.host : '', ev, detail); } };

// ---- sessions + events
const sessions = new Map(), clients = new Set(), copies = new Map();
const connecting = new Map();
// Events carry a sequence number and are kept in a ring buffer, so a browser that reconnects (EventSource sends
// Last-Event-ID) gets everything it missed. BOOT changes on restart so the client knows to resync instead.
const BOOT = crypto.randomBytes(6).toString('base64url'), RING_MAX = Number(process.env.UC_EVENT_RING || 5000), ring = [];
let seq = 0;
const sseLine = e => `id: ${BOOT}.${e.q}\ndata: ${JSON.stringify({ ...e.d, q: e.q, b: BOOT })}\n\n`;
const emit = d => { const e = { q: ++seq, d }; ring.push(e); if (ring.length > RING_MAX) ring.shift(); const line = sseLine(e); for (const r of clients) r.write(line); };
// -> events after lastId, or null when they're no longer in the buffer / from an older boot
const replayFrom = lastId => { const m = /^([\w-]+)\.(\d+)$/.exec(String(lastId || '')); if (!m) return [];
  if (m[1] !== BOOT) return null; const n = +m[2]; if (n >= seq) return []; if (!ring.length || ring[0].q > n + 1) return null; return ring.filter(e => e.q > n); };
const sendSeen = new Map(); // client id -> highest batch number applied (so a retried /api/send isn't applied twice)
const S = id => { const s = sessions.get(id); if (!s || s.closed) throw new Error('Not connected'); return s; };
const checkFwdPort = f => { if (HOST_NET) return; const p = Number(f.localPort);
  if (!FWD_PORTS.has(p)) throw new Error(`Port ${p} isn't published by the container. Add -p ${p}:${p} (or the matching ports: line in compose) and set UC_FWD_PORTS to include it. Or switch to host networking — see docker-compose.yml.`); };
const latestUiable = () => require('../lib/uiable-release').latestUiable();
const fwdStatuses = (s, sess) => sess.forwardStatus ? (s.forwards || []).map(f => sess.forwardStatus(f.id)) : [];
const withJump = async srv => { if ((!srv.connType || srv.connType === 'ssh') && srv.jumpId && srv.jumpId !== srv.id) {
  const j = withPrompt(store.full(srv.jumpId), srv.jumpId); if (j.jumpId === srv.id) delete j.jumpId; srv._sock = await jumpSock(j, srv.host, srv.port); } return srv; };
// keyboard-interactive prompts that aren't a plain password prompt (OTP, Duo, verification code) are shown in the UI
// ('kbd-prompt' event) and answered with kbd:answer; unanswered prompts time out (lib/core.js answerKbd).
const kbdWait = new Map(); let kbdN = 0;
const askPrompt = (id, q) => new Promise(res => { const reqId = 'k' + (++kbdN) + '-' + Date.now().toString(36); const d = { id, ev: 'kbd-prompt', reqId, ...q };
  kbdWait.set(reqId, res); emit(d);
  setTimeout(() => { if (kbdWait.delete(reqId)) { const c = { id, ev: 'kbd-cancel', reqId }; emit(c); res(null); } }, (Number(q.timeoutMs) || 120000) + 1000); });
const withPrompt = (srv, id) => { srv.onPrompt = q => askPrompt(id, q); return srv; };
const unJump = srv => { try { if (srv._sock) { srv._sock.destroy(); srv._sock._jumpClient && srv._sock._jumpClient.end(); } } catch {} };
const spw = id => { const s = store.full(id); return s.sudoPassword || s.password || null; };
const plain = p => Promise.resolve(p).catch(e => { throw friendlyFsError(e); });
const { PART, fastReadStream } = require('../lib/transfer');
// an aborted browser upload can still be draining into its .ucpart; finish it before measuring or resuming
const activeUp = new Map(); // id\0dest -> { req, done }
const settleUpload = async (id, dest) => { const a = activeUp.get(id + '\0' + dest); if (!a) return; try { a.req.destroy(); } catch {} await a.done; };
const renameOver = async (sftp, a, b) => { if (typeof sftp.ext_openssh_rename === 'function' && await new Promise(r => { try { sftp.ext_openssh_rename(a, b, e => r(!e)); } catch { r(false); } })) return;
  await new Promise(r => sftp.unlink(b, () => r())); await new Promise((ok, no) => sftp.rename(a, b, e => e ? no(e) : ok())); };
// ---- Uiable dashboard proxy (web build). The raw SSH forward listens on a private loopback port; the
// published port (default 8080) is an HTTP + WebSocket proxy in front of it that only rewrites the
// framing headers, so the Uiable tab can show the dashboard in an <iframe>. Cookies, Host and Origin
// pass through untouched, so Uiable's own login, CSRF and same-origin checks work as usual.
const UI_INT = 'uiable-int';
const { cleanHost, connectOrigins, frameHeaders } = require('../lib/proxy-headers');
async function startUiableProxy(sess, f, anc) {
  if (!sess.startForward) throw new Error('Uiable needs an SSH connection');
  const ex = sess.forwards.get(f.id);
  if (ex && ex.uiProxy && +ex.def.remotePort === +f.remotePort && +ex.def.localPort === +f.localPort && sess.forwards.has(UI_INT)) {
    for (const a of anc) ex.anc.add(a); return sess.forwardStatus(f.id); }
  if (ex) sess.stopForward(f.id); sess.stopForward(UI_INT);
  await sess.startForward({ id: UI_INT, localPort: 0, remoteHost: f.remoteHost, remotePort: f.remotePort, bind: '127.0.0.1' });
  const ip = sess.forwards.get(UI_INT).server.address().port;
  const st = { id: f.id, conns: 0, bytes: 0, error: null, socks: new Set() }, ancSet = new Set(anc);
  const srv = http.createServer((req, res) => {
    const up = http.request({ host: '127.0.0.1', port: ip, method: req.method, path: req.url, headers: req.headers }, r => {
      res.writeHead(r.statusCode, r.statusMessage, frameHeaders(r.headers, ancSet)); r.pipe(res); });
    up.on('error', e => { st.error = e.message; if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('Uiable is not reachable through the SSH tunnel: ' + e.message); });
    req.pipe(up);
  });
  srv.on('upgrade', (req, sock, head) => { // websockets (/ws/stats, /ws/terminal, /ws/logs): replay the request, then splice
    const up = net.connect(ip, '127.0.0.1', () => { let h = `${req.method} ${req.url} HTTP/${req.httpVersion}\r\n`;
      for (let i = 0; i < req.rawHeaders.length; i += 2) h += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`;
      up.write(h + '\r\n'); if (head && head.length) up.write(head); up.pipe(sock); sock.pipe(up); });
    up.on('error', () => sock.destroy()); sock.on('error', () => up.destroy()); sock.on('close', () => up.destroy()); up.on('close', () => sock.destroy()); });
  srv.on('connection', c => { st.conns++; st.socks.add(c); c.on('close', () => { st.socks.delete(c); st.conns = Math.max(0, st.conns - 1); }); });
  srv.on('close', () => { if (!sess.forwards.get(f.id) || sess.forwards.get(f.id).server === srv) sess.stopForward(UI_INT); });
  try { await new Promise((ok, no) => { srv.once('error', e => no(new Error(e.code === 'EADDRINUSE' ? `Port ${f.localPort} is already in use inside the container` : e.message))); srv.listen(Number(f.localPort), FWD_BIND, ok); }); }
  catch (e) { sess.stopForward(UI_INT); throw e; }
  sess.forwards.set(f.id, { server: srv, st, def: f, uiProxy: true, anc: ancSet });
  return sess.forwardStatus(f.id);
}
const H = {
  'servers:list': () => store.list().map(s => ({ ...s, connected: sessions.has(s.id) && !sessions.get(s.id).closed, fwdStatus: sessions.has(s.id) ? fwdStatuses(s, sessions.get(s.id)) : [] })),
  'servers:save': s => { const id = store.upsert(s); log(id, 'server-saved', `${s.username ? s.username + '@' : ''}${s.host || s.serialPath || ''}`); return id; },
  'servers:delete': id => { connecting.delete(id); if (sessions.has(id)) sessions.get(id).end(); sessions.delete(id); log(id, 'server-deleted'); store.remove(id); },
  'servers:forwards': (id, fw) => store.setForwards(id, fw),
  'servers:hostkey': (id, fp) => store.setHostKey(id, fp),
  'servers:alerts': (id, r) => store.setAlerts(id, r),
  'servers:test': async s => { const full = withPrompt(store.withKey({ ...s }), s.id || null); if (s.id) { const saved = store.full(s.id); for (const k of ['password', 'privateKey', 'passphrase', 'sudoPassword']) if (!full[k]) full[k] = saved[k]; }
    try { await withJump(full); return await testConnection(full); } finally { unJump(full); } },
  'sudo:test': async (s, pw) => { const full = withPrompt(store.withKey({ ...s }), s.id || null); if (s.id) { const saved = store.full(s.id); for (const k of ['password', 'privateKey', 'passphrase', 'sudoPassword']) if (!full[k]) full[k] = saved[k]; }
    try { await withJump(full); return await testSudo(full, pw); } finally { unJump(full); } },
  'servers:dup': id => { const f = store.full(id); delete f.id; delete f.hostKey; f.name = (f.name || f.host || 'server') + ' copy'; return store.upsert(f); },
  'servers:clearhostkey': id => { if (store.tmp && store.tmp.has(id)) { store.tmp.get(id).hostKey = null; return true; } store.clearHostKey(id); return true; },
  'servers:importSsh': () => [], // the container has no ~/.ssh/config to import
  'snippets:list': () => store.snippets(), 'snippets:save': l => store.setSnippets(l),
  'backup:export': () => { log(null, 'backup-export'); return store.exportAll(); },
  'backup:import': (d, mode) => { if (mode === 'replace') { connecting.clear(); for (const s of sessions.values()) s.end(); sessions.clear(); } const n = store.importAll(d, mode); log(null, 'backup-import', `${n} server(s), ${mode}`); return n; },
  'serial:list': () => { throw new Error('Serial ports are not reachable from inside Docker'); },
  'conn:connect': id => inflightConnect(connecting, id, async () => {
    const cur = sessions.get(id); if (cur && !cur.closed) return true;
    const srv = await withJump(withPrompt(store.full(id), id));
    const s = makeSession(srv, (ev, d) => { if (ev === 'closed') log(id, 'connection-lost'); emit({ id, ev, ...d, ...(ev === 'closed' && s.manual ? { manual: true } : {}) }); });
    try { await s.connect(); } catch (e) { unJump(srv); throw e; }
    const live = sessions.get(id); if (live && !live.closed) { try { if (live !== s) s.end(); } catch {} return true; }
    if (!connecting.has(id)) { try { s.end(); } catch {} throw new Error('Connection cancelled'); }
    sessions.set(id, s);
    log(id, 'connected', srv.connType === 'serial' ? `${srv.serialPath}` : srv.connType === 'local' ? 'local shell' : `${srv.username || ''}@${srv.host}:${srv.port}`);
    if (s.startForward) for (const f of srv.forwards || []) if (f.auto) { if (f.dir === 'remote' && s.startRemote) s.startRemote(f).catch(e => emit({ id, ev: 'toast', message: e.message }));
      else { try { checkFwdPort(f); s.startForward({ ...f, bind: FWD_BIND }).catch(e => emit({ id, ev: 'toast', message: e.message })); } catch (e) { emit({ id, ev: 'toast', message: e.message }); } } }
    return true; }),
  'conn:quick': async v => { const srv = { id: 'q' + Date.now(), name: v.host, host: String(v.host || '').trim(), port: Number(v.port) || 22, username: String(v.username || 'root').trim(), auth: 'password', connType: 'ssh', quick: true, forwards: [] };
    if (!srv.host) throw new Error('Host is required'); if (v.password) srv.password = v.password; store.putTemp(srv);
    try { const s = makeSession(srv, (ev, d) => { if (ev === 'closed') log(srv.id, 'connection-lost'); emit({ id: srv.id, ev, ...d, ...(ev === 'closed' && s.manual ? { manual: true } : {}) }); });
      await s.connect(); sessions.set(srv.id, s); log(srv.id, 'connected', `${srv.username}@${srv.host}`); return srv.id; }
    catch (e) { store.rmTemp(srv.id); throw e; } },
  'servers:purgetemp': id => { connecting.delete(id); const s = sessions.get(id); if (s) s.end(); sessions.delete(id); store.rmTemp(id); return true; },
  'conn:disconnect': id => { connecting.delete(id); const s = sessions.get(id); if (s) { s.end(); log(id, 'disconnected'); } sessions.delete(id); },
  'fwd:start': (id, f) => { if (f.dir === 'remote') { log(id, 'forward-start', `${f.name || f.id} ${f.remoteHost}:${f.remotePort} -> ${f.localHost || 'container'}:${f.localPort}`);
      return S(id).startRemote(f); } // remote forwards don't open a container port — no publish check
    checkFwdPort(f); log(id, 'forward-start', `${f.name || f.id} :${f.localPort} -> ${f.remoteHost}:${f.remotePort}`); return S(id).startForward({ ...f, bind: FWD_BIND }); },
  'fwd:stop': (id, fid) => { log(id, 'forward-stop', fid); return S(id).stopForward(fid); },
  'fwd:check': port => makeSession({}).checkLocalPort(Number(port), FWD_BIND),
  'stats': id => S(id).stats(),
  'exec': (id, cmd, t) => S(id).exec(String(cmd), { timeout: Math.min(Number(t) || 20000, 180000) }),
  'sudo:exec': (id, cmd, pw) => { log(id, 'exec-sudo', cmd); const srv = store.full(id); return sudoExec(S(id), String(cmd), pw || srv.sudoPassword || srv.password || null, { timeout: 180000 }); },
  'sudo:nopass': id => sudoCanNopass(S(id)),
  'kbd:answer': (reqId, answers) => { const r = kbdWait.get(String(reqId)); if (!r) return false; kbdWait.delete(String(reqId)); r(Array.isArray(answers) ? answers.map(x => String(x ?? '')) : null); return true; },
  'uiable:detect': (id, port) => S(id).detectUiable ? S(id).detectUiable(port) : { reachable: false },
  'uiable:latest': latestUiable,
  // Same published port as before, but served by a small header-rewriting proxy so the dashboard can also
  // load in Connect's Uiable tab (iframe). Uiable sends X-Frame-Options: DENY / frame-ancestors 'none';
  // the proxy relaxes that to this Connect page's origin only. Browser / new-tab use is unchanged.
  'uiable:open': async function (id, _mode, port) { const srv = store.list().find(x => x.id === id);
    if (!srv) throw new Error('Unknown connection');
    const saved = (srv.forwards || []).find(x => x.id === 'uiable') || {};
    const f = { id: 'uiable', localPort: saved.localPort || 8080, remoteHost: '127.0.0.1', remotePort: Number(port) || saved.remotePort || 8080 };
    checkFwdPort(f); await startUiableProxy(S(id), f, connectOrigins(this && this.req)); return { port: f.localPort }; },
  'app:update': async () => { const r = await fetch('https://api.github.com/repos/AlfieeLawrence/uiable-connect/releases/latest', { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Uiable-Connect' }, signal: AbortSignal.timeout(8000) });
    if (!r.ok) return null; const j = await r.json(); return { current: VERSION, latest: String(j.tag_name || '').replace(/^v/, ''), url: j.html_url }; },
  'app:selfupdate': () => ({ docker: true }), // update = pull the new image; the UI shows the commands
  'app:focusWin': async () => true,
  'app:version': () => VERSION,
  'auth:sessions': function () { return { enabled: !!PASSWORD, totp: !!TOTP, list: PASSWORD ? SESS.list(this && this.who && this.who.id) : [] }; },
  'auth:revoke': function (id) { if (!PASSWORD) return false; const ok = SESS.revoke(String(id)); kick([String(id)]); return ok; },
  'auth:revokeAll': function () { if (!PASSWORD) return 0; const me = this && this.who && this.who.id; const ids = SESS.list(me).filter(x => !x.current).map(x => x.id); const n = SESS.revokeAll(me); kick(ids); return n; },
  'app:info': () => ({ platform: 'web', os: 'docker', auth: !!PASSWORD, totp: !!TOTP, hostNet: HOST_NET, fwdPorts: HOST_NET ? [] : [...FWD_PORTS].sort((a, b) => a - b) }),
  'history:list': n => hist.list(Math.min(Number(n) || 300, 2000)),
  'history:clear': () => hist.clear(),
  'history:get': () => store.setting('history', true),
  'history:set': v => store.setSetting('history', !!v),
  'shell:open': async (id, sid, c, r, sudo) => { log(id, sudo === 'root' ? 'shell-root' : sudo ? 'shell-sudo' : 'shell'); if (!sudo) return S(id).openShell(sid, c, r);
    const srv = store.full(id); return S(id).openShell(sid, c, r, { sudo: true, root: sudo === 'root', password: srv.sudoPassword || srv.password || null }); },
  // Files: "Use sudo" on -> every op through the sudo helpers (never plain SFTP); plain SFTP permission errors get a friendly message.
  'fs:home': id => S(id).home(),
  'fs:list': async (id, p, sudo) => sudo ? sudoList(S(id), p, spw(id)) : plain(S(id).list(p)),
  'fs:mkdir': async (id, p, sudo) => { if (sudo) { log(id, 'mkdir-sudo', p); return sudoMkdir(S(id), String(p), spw(id)); } return plain(S(id).mkdir(p)); },
  'fs:rename': async (id, a, b, sudo) => { if (sudo) { log(id, 'rename-sudo', `${a} -> ${b}`); return sudoRename(S(id), String(a), String(b), spw(id)); } return plain(S(id).rename(a, b)); },
  'fs:remove': async (id, p, sudo) => { log(id, sudo ? 'remove-sudo' : 'remove', p); return sudo ? sudoRemove(S(id), p, spw(id)) : plain(S(id).remove(p)); },
  'fs:read': async (id, p, sudo) => sudo ? sudoReadText(S(id), p, spw(id)) : plain(S(id).readText(p)),
  'fs:write': async (id, p, t, sudo) => { if (!sudo) return plain(S(id).writeText(p, t)); log(id, 'write-sudo', p); return sudoWriteText(S(id), p, t, spw(id)); },
  'fs:copy': async (id, src, toId, dstDir, cx, sudo, srcSudo) => { const dst = S(toId);
    if (toId === id) { if (sudo || srcSudo) { log(id, 'copy-sudo', `${src} -> ${dstDir}`); return sudoCopySame(S(id), String(src), String(dstDir), spw(id)); }
      const q = x => "'" + String(x).replace(/'/g, `'\\''`) + "'"; const r = await S(id).exec(`cp -r -- ${q(src)} ${q(dstDir)}`); if (r.code) throw friendlyFsError(new Error(r.err || 'copy failed')); return true; }
    log(id, sudo || srcSudo ? 'copy-sudo' : 'copy', `${src} -> ${toId}:${dstDir}`); const ab = { dead: false }; if (cx) copies.set(cx, ab);
    try { return await plain(copyAcross(S(id), String(src), dst, String(dstDir), { srcSudo: !!srcSudo, srcPw: srcSudo ? spw(id) : null, dstSudo: !!sudo, dstPw: sudo ? spw(toId) : null },
      pr => emit({ id, ev: 'progress', cx, ...pr }), () => ab.dead)); }
    finally { copies.delete(cx); } },
  ...require('../lib/uiable-alerts').channels({ store, session: S }),
  ...require('../lib/keys').keyChannels({ store, S, testConnection, log, withJump, unJump }),
  'fs:cancel': (cx, keep) => { const c = copies.get(cx); if (c) { c.dead = true; c.keep = !!keep; } return true; },
  // C8 (web uploads): a kept partial "<dest>.ucpart" -> its size and the SHA-256 of its last 64 KB, so the browser can resume
  'fs:partCheck': async (id, dest) => { await settleUpload(id, String(dest)); const sftp = await S(id).sftp(); const part = String(dest) + PART;
    const st = await new Promise(r => sftp.stat(part, (e, x) => r(e ? null : x))); if (!st || !st.size) return { size: 0 };
    const n = Math.min(65536, st.size); const b = await new Promise((ok, no) => { const c = []; const rs = sftp.createReadStream(part, { start: st.size - n, end: st.size - 1 }); rs.on('data', x => c.push(x)); rs.on('error', no); rs.on('end', () => ok(Buffer.concat(c))); });
    return { size: st.size, tail: n, sha256: require('crypto').createHash('sha256').update(b).digest('hex') }; },
  'fs:dropPart': async (id, dest) => { await settleUpload(id, String(dest)); const sftp = await S(id).sftp(); await new Promise(r => sftp.unlink(String(dest) + PART, () => r())); return true; },
  'lfs:home': () => { throw new Error('Not available in the web version'); },
  'lfs:list': () => { throw new Error('Not available in the web version'); },
  'net:scan': async () => { const bases = new Set();
    for (const l of Object.values(os.networkInterfaces())) for (const a of l || []) if (a.family === 'IPv4' && !a.internal) bases.add(a.address.split('.').slice(0, 3).join('.'));
    const ips = []; for (const b of [...bases].slice(0, 3)) for (let n = 1; n < 255; n++) ips.push(`${b}.${n}`);
    const found = []; const probe = ip => new Promise(res => { const s = net.connect({ host: ip, port: 22, timeout: 600 });
      const done = () => { s.destroy(); res(); }; s.once('connect', () => { found.push(ip); done(); }); s.once('error', done); s.once('timeout', done); });
    for (let i = 0; i < ips.length; i += 128) await Promise.all(ips.slice(i, i + 128).map(probe));
    return [...new Set(found)]; },
  'net:wol': id => new Promise((res, rej) => { const s = store.full(id); const mac = String(s.mac || '').replace(/[^0-9a-f]/gi, '');
    if (mac.length !== 12) return rej(new Error('Save a MAC address on this connection first'));
    const buf = Buffer.alloc(102); buf.fill(0xff, 0, 6); const m = Buffer.from(mac, 'hex'); for (let i = 0; i < 16; i++) m.copy(buf, 6 + i * 6);
    const d = require('dgram').createSocket('udp4'); d.bind(() => { d.setBroadcast(true); d.send(buf, 9, '255.255.255.255', e => { d.close(); e ? rej(e) : res(true); }); }); }),
  'net:ping': id => new Promise(r => { const s = store.full(id); if (!s.host) return r(null); const t = Date.now();
    const k = net.connect({ host: s.host, port: Number(s.port) || 22, timeout: 3000 });
    k.once('connect', () => { k.destroy(); r(Date.now() - t); }); k.once('error', () => r(null)); k.once('timeout', () => { k.destroy(); r(null); }); }),
  'docker:ps': async (id, o) => {
    const srv = store.full(id);
    return listDockerPs(S(id), { sudoPw: srv.sudoPassword || srv.password || null, all: !!(o && o.all), preferSudo: !!(o && o.sudo) });
  },
};
const SEND = { 'shell:write': (id, sid, d) => sessions.get(id)?.shellWrite(sid, d), 'shell:resize': (id, sid, c, r) => sessions.get(id)?.shellResize(sid, c, r), 'shell:close': (id, sid) => sessions.get(id)?.shellClose(sid) };

// ---- auth (optional UC_PASSWORD) + host/origin checks (DNS rebinding, CSRF)
// Random per-sign-in session tokens (stored hashed in DATA/sessions.json): logout revokes, "sign out everywhere"
// revokes all, tokens rotate daily and expire after 7 days idle / 30 days total. UC_PASSWORD is still the login.
const SESS = new WebSessions(path.join(DATA, 'sessions.json'));
const cookies = req => Object.fromEntries((req.headers.cookie || '').split(';').map(c => c.trim().split('=')).filter(a => a.length === 2));
const sha = x => crypto.createHash('sha256').update(String(x)).digest();
const secureCookie = req => req.headers['x-forwarded-proto'] === 'https' || !!req.socket.encrypted;
const authCookie = (req, token, maxAge = 2592000) => `uc_auth=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${secureCookie(req) ? '; Secure' : ''}`;
const authed = req => { if (!PASSWORD) return { id: 'open' }; return SESS.check(cookies(req).uc_auth || ''); };
const sseBySession = new Map(); // session id -> Set(res) so a revoked session's event stream is closed at once
const kick = ids => { for (const id of ids) { for (const r of sseBySession.get(id) || []) { try { r.end(); } catch {} } sseBySession.delete(id); } };
const hostOk = req => { const h = String(req.headers.host || '').toLowerCase().replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
  return PASSWORD || ['localhost', '127.0.0.1', '::1'].includes(h) || ALLOWED.includes(h); };
const originOk = req => { const o = req.headers.origin; if (!o) return true; try { return new URL(o).host === req.headers.host; } catch { return false; } };
const fails = new Map(); // ip -> [count, until]

// ---- static UI
const SRC = path.join(__dirname, '..', 'src'), WEB = path.join(__dirname, 'web');
const TYPES = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' };
const INDEX = fs.readFileSync(path.join(SRC, 'index.html'), 'utf8')
  .replace('<meta charset="utf-8">', '<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">')
  .replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/, '')
  .replace('<script src="app.js"></script>', '<script src="web-bridge.js"></script><script src="app.js"></script>');
const CSP = "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' https://api.github.com; frame-ancestors 'none'";
const LOGIN = err => `<!doctype html><html data-theme="dark"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Uiable Connect</title><link rel="stylesheet" href="base.css"></head>
<body style="display:grid;place-items:center;min-height:100vh"><form method="post" action="login" class="card" style="width:320px"><h3>Uiable Connect</h3>${err ? `<p class="pill err">${TOTP ? 'Wrong password or code' : 'Wrong password'}</p>` : ''}<label class="field"><span>Password</span><input type="password" name="password" autofocus autocomplete="current-password"></label>${TOTP ? '<label class="field"><span>Authenticator code</span><input name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]{6,7}" maxlength="7"></label>' : ''}<button class="primary" style="width:100%;justify-content:center">Sign in</button></form></body></html>`;
// frame-src: the Uiable tab frames the dashboard proxy on another published port of the same host
const cspFor = res => { const h = cleanHost(res.req && res.req.headers.host).replace(/:\d+$/, ''); return h ? CSP + `; frame-src 'self' http://${h}:* https://${h}:*` : CSP; };
const head = (res, code, type, extra = {}) => res.writeHead(code, { 'Content-Type': type, 'Content-Security-Policy': cspFor(res), 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', 'Cache-Control': 'no-cache', ...extra });
const body = (req, max = 64 * 1024 * 1024) => new Promise((ok, no) => { const b = []; let n = 0; req.on('data', c => { n += c.length; if (n > max) { no(new Error('Too large')); req.destroy(); } else b.push(c); }); req.on('end', () => ok(Buffer.concat(b))); req.on('error', no); });
const json = (res, code, o) => { head(res, code, 'application/json'); res.end(JSON.stringify(o)); };

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, 'http://x'); const p = u.pathname;
    if (!hostOk(req)) { res.writeHead(403); return res.end('Host not allowed. Set UC_PASSWORD, or add the name to UC_ALLOWED_HOSTS.'); }
    if (req.method !== 'GET' && !originOk(req)) { res.writeHead(403); return res.end('Bad origin'); }
    if (p === '/login' && PASSWORD) {
      if (req.method === 'POST') { const ip = req.socket.remoteAddress; const f = fails.get(ip) || [0, 0];
        if (f[1] > Date.now()) { head(res, 429, 'text/plain'); return res.end('Too many attempts, wait a minute'); }
        const form = new URLSearchParams((await body(req, 4096)).toString()); const pw = form.get('password') || '';
        const ok = crypto.timingSafeEqual(sha(pw), sha(PASSWORD)) && (!TOTP || totpOk(TOTP, form.get('code')));
        if (!ok) { f[0]++; if (f[0] >= 5) { f[0] = 0; f[1] = Date.now() + 60000; } fails.set(ip, f); head(res, 401, 'text/html; charset=utf-8'); return res.end(LOGIN(true)); }
        fails.delete(ip); const { token } = SESS.create({ ip, ua: req.headers['user-agent'] });
        res.writeHead(303, { Location: './', 'Set-Cookie': authCookie(req, token) }); return res.end(); }
      head(res, 200, 'text/html; charset=utf-8'); return res.end(LOGIN(false)); }
    if (p === '/logout' && req.method === 'POST') { const tok = cookies(req).uc_auth || ''; const w = PASSWORD ? SESS.check(tok) : null; if (w) kick([w.id]); SESS.revokeToken(tok);
      res.writeHead(303, { Location: PASSWORD ? 'login' : './', 'Set-Cookie': authCookie(req, '', 0) }); return res.end(); }
    const pub = p === '/base.css' || p === '/favicon.svg';
    const who = pub ? null : authed(req);
    if (!pub && !who) { if (p.startsWith('/api/')) return json(res, 401, { ok: false, error: 'Signed out' }); res.writeHead(303, { Location: '/login' }); return res.end(); }
    if (who && who.rotate) res.setHeader('Set-Cookie', authCookie(req, who.rotate));
    if (p === '/api/events') { res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' }); res.write(`retry: 2000\n: hi ${BOOT}\n\n`);
      const last = req.headers['last-event-id'] || u.searchParams.get('last'); const missed = last ? replayFrom(last) : [];
      if (missed === null) res.write(`data: ${JSON.stringify({ ev: 'resync', b: BOOT, q: seq })}\n\n`); else for (const e of missed) res.write(sseLine(e));
      clients.add(res); const sid = who.id; if (!sseBySession.has(sid)) sseBySession.set(sid, new Set()); sseBySession.get(sid).add(res);
      const t = setInterval(() => res.write(': ping\n\n'), 25000); req.on('close', () => { clearInterval(t); clients.delete(res); sseBySession.get(sid)?.delete(res); }); return; }
    if (p === '/api/call' && req.method === 'POST') { const { ch, a } = JSON.parse((await body(req, 16 * 1024 * 1024)).toString());
      const fn = Object.prototype.hasOwnProperty.call(H, ch) && H[ch]; if (!fn) return json(res, 404, { ok: false, error: 'Unknown channel ' + ch });
      try { return json(res, 200, { ok: true, data: await fn.apply({ req, who }, Array.isArray(a) ? a : []) }); } catch (e) { return json(res, 200, { ok: false, error: e.message || String(e) }); } }
    if (p === '/api/send' && req.method === 'POST') { const m = JSON.parse((await body(req, 4 * 1024 * 1024)).toString());
      // { c: client id, n: batch number, b: [[ch, ...args]] } — batches are applied once, in order; plain arrays still work
      const batch = Array.isArray(m) ? m : (Array.isArray(m.b) ? m.b : []);
      if (!Array.isArray(m) && m.c) { const c = String(m.c).slice(0, 64), n = Number(m.n) || 0, done = sendSeen.get(c) || 0;
        if (n <= done) { res.writeHead(204); return res.end(); } // already applied (the response was lost) — don't type it twice
        sendSeen.set(c, n); if (sendSeen.size > 500) sendSeen.delete(sendSeen.keys().next().value); }
      for (const [ch, ...a] of batch) { const f = Object.prototype.hasOwnProperty.call(SEND, ch) && SEND[ch]; if (f) f(...a); } res.writeHead(204); return res.end(); }
    if (p === '/api/upload' && req.method === 'POST') { const id = u.searchParams.get('id'), dest = u.searchParams.get('path'), useSudo = u.searchParams.get('sudo') === '1';
      const tot = Number(req.headers['content-length']) || 0; let t = 0, last = 0; const name = dest.split('/').pop();
      if (useSudo) {
        const sess = S(id); const srv = store.full(id); const home = await sess.home(); const stageDir = home + '/.uiable-connect/.up';
        const q = x => "'" + String(x).replace(/'/g, `'\\''`) + "'";
        await sess.exec('mkdir -p -m 700 ' + q(stageDir));
        const staged = stageDir + '/' + name;
        const sftp = await sess.sftp();
        await new Promise((ok, no) => { const w = sftp.createWriteStream(staged); w.on('error', no); w.on('close', ok); req.on('data', c => { t += c.length; if (Date.now() - last > 300) { last = Date.now(); emit({ id, ev: 'progress', name, t, tot }); } }); req.pipe(w); });
        const r = await sudoExec(sess, 'rm -rf -- ' + q(dest) + ' && cp -a -- ' + q(staged) + ' ' + q(dest) + ' && rm -rf -- ' + q(staged), srv.sudoPassword || srv.password || null, { timeout: 300000 });
        if (r.code) return json(res, 200, { ok: false, error: (r.err || r.out || 'sudo upload failed').trim().split('\n').pop() });
        log(id, 'upload-sudo', dest); return json(res, 200, { ok: true, data: true });
      }
      // C8: written to <dest>.ucpart and renamed when complete; ?offset=N appends to a kept partial of exactly N bytes
      const sftp = await S(id).sftp(); const part = dest + PART, off = Math.max(0, Number(u.searchParams.get('offset')) || 0), cx = u.searchParams.get('cx') || undefined;
      await settleUpload(id, dest); let fin; const done = new Promise(r => { fin = r; }); activeUp.set(id + '\0' + dest, { req, done });
      try {
      if (off) { const st = await new Promise(r => sftp.stat(part, (e, x) => r(e ? null : x))); if (!st || st.size !== off) { req.resume(); return json(res, 200, { ok: false, error: 'The partial file changed — start the upload again', code: 'PART_MISMATCH' }); } }
      t = off; let aborted = false; req.on('aborted', () => { aborted = true; });
      await plain(new Promise((ok, no) => { const w = sftp.createWriteStream(part, { flags: off ? 'r+' : 'w', start: off }); w.on('error', no); w.on('close', ok); req.on('close', () => { if (aborted || !req.complete) w.end(); });
        req.on('data', c => { t += c.length; if (Date.now() - last > 300) { last = Date.now(); emit({ id, ev: 'progress', name, t, tot: off + tot, from: off, cx, rz: 1 }); } }); req.pipe(w); }));
      if (aborted || !req.complete) return; // partial kept; the browser drops it (fs:dropPart) unless you chose to keep it
      await renameOver(sftp, part, dest);
      log(id, off ? 'upload-resumed' : 'upload', dest); return json(res, 200, { ok: true, data: { resumedFrom: off } });
      } finally { fin(); if (activeUp.get(id + '\0' + dest)?.done === done) activeUp.delete(id + '\0' + dest); } }

    if (p === '/api/download') { const id = u.searchParams.get('id'), useSudo = u.searchParams.get('sudo') === '1'; let rp = u.searchParams.get('path'); const s = S(id); const name = path.posix.basename(rp) || 'download';
      log(id, useSudo ? 'download-sudo' : 'download', rp);
      let staged = null; // Use sudo: copy to a user-owned staging dir as root, then stream that over SFTP
      try {
        if (useSudo) { staged = await sudoStageOut(s, rp, spw(id)); rp = staged.path; }
        if (await s.isDir(rp)) { const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ucd-')); try { await s.download(rp, tmp);
            res.writeHead(200, { 'Content-Type': 'application/gzip', 'Content-Disposition': `attachment; filename="${encodeURIComponent(name)}.tar.gz"` });
            const t = require('child_process').spawn('tar', ['-C', tmp, '-czf', '-', path.basename(rp)]); t.stdout.pipe(res); await new Promise(r => t.on('close', r)); } finally { fs.rmSync(tmp, { recursive: true, force: true }); } return; }
        const sftp = await s.sftp();
        const st = await new Promise((ok, no) => sftp.stat(rp, (e, x) => e ? no(e) : ok(x))); // fail before headers so the error is readable
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': st.size, 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}` });
        await new Promise(ok => { const rs = fastReadStream(sftp, rp, { total: st.size }); rs.on('error', () => { res.destroy(); ok(); }); res.on('close', () => { rs.destroy(); ok(); }); rs.pipe(res); }); // browser cancel closes res
        return;
      } catch (e) { if (!res.headersSent) { head(res, 403, 'text/plain; charset=utf-8'); return res.end((useSudo ? e : friendlyFsError(e)).message || String(e)); } res.destroy(); return; }
      finally { if (staged) staged.cleanup(); } }
    // static files
    let f = p === '/' ? '/index.html' : p; if (f === '/index.html') { head(res, 200, TYPES['.html']); return res.end(INDEX); }
    const name = path.basename(f); const file = [path.join(WEB, name), path.join(SRC, name)].find(x => fs.existsSync(x) && path.dirname(f) === '/');
    if (!file) { res.writeHead(404); return res.end('Not found'); }
    head(res, 200, TYPES[path.extname(file)] || 'application/octet-stream'); fs.createReadStream(file).pipe(res);
  } catch (e) { if (!res.headersSent) json(res, 500, { ok: false, error: e.message }); else res.destroy(); }
});
server.listen(PORT, BIND, () => {
  console.log(`Uiable Connect ${VERSION} (web) listening on ${BIND}:${PORT} inside the container, data in ${DATA}`);
  if (!PASSWORD) console.warn('WARNING: UC_PASSWORD is not set. Anyone who can reach this port can use your saved servers. Publish it only on 127.0.0.1 (the compose default), or set UC_PASSWORD before exposing it.' + (ALLOWED.length ? ' UC_ALLOWED_HOSTS is set: ' + ALLOWED.join(', ') : ''));
});
const stop = () => { for (const s of sessions.values()) s.end(); process.exit(0); }; process.on('SIGTERM', stop); process.on('SIGINT', stop);
