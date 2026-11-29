'use strict';
// Mobile replacement for the Electron preload bridge (window.uc). Same API surface as preload.js + main.js,
// but SSH/SFTP/forwards go through the native UiableSsh Capacitor plugin and secrets live in the
// iOS Keychain / Android Keystore. In a plain browser (no Capacitor) a demo mock is used so the UI can be previewed.
(function () {
  // Show uncaught errors on screen so problems are visible on the device (no dev console there).
  const showErr = msg => { try { const t = document.getElementById('toasts'); if (!t) return setTimeout(() => showErr(msg), 300);
    const d = document.createElement('div'); d.className = 'toast err'; d.textContent = '⚠ ' + msg; d.onclick = () => d.remove(); t.append(d); setTimeout(() => d.remove(), 10000); } catch {} };
  window.addEventListener('error', e => showErr((e.message || 'Error') + (e.filename ? ' (' + e.filename.split('/').pop() + ':' + e.lineno + ')' : '')));
  window.addEventListener('unhandledrejection', e => showErr('Unhandled: ' + ((e.reason && e.reason.message) || e.reason)));
  const Cap = window.Capacitor;
  const native = !!(Cap && Cap.isNativePlatform && Cap.isNativePlatform());
  const P = native ? Cap.Plugins : {};
  const Ssh = native ? P.UiableSsh : (window.UcMock && window.UcMock.ssh);
  const listeners = [];
  const emit = d => listeners.forEach(fn => { try { fn(d); } catch (e) { console.error(e); } });
  window.UC_MOBILE = { native, platform: native ? Cap.getPlatform() : 'web' };

  // ---------- store (one JSON blob, kept encrypted by the OS keystore)
  const DEFAULT_FWD = () => ({ id: 'uiable', name: 'Uiable dashboard', localPort: 8080, remoteHost: '127.0.0.1', remotePort: 8080, builtin: true, auto: false });
  const SECRET = ['password', 'privateKey', 'passphrase', 'sudoPassword'];
  let data = null;
  async function load() {
    if (data) return data;
    try {
      if (!Ssh || typeof Ssh.secretGet !== 'function') { data = { servers: [] }; return data; }
      // Keychain/Keystore can hang on some iOS launches; never block UI boot on it.
      const r = await Promise.race([
        Ssh.secretGet({ key: 'servers' }),
        new Promise((_, rej) => setTimeout(() => rej(new Error('secretGet timeout')), 4000))
      ]);
      data = r && r.value ? JSON.parse(r.value) : { servers: [] };
      if (!data || !Array.isArray(data.servers)) data = { servers: [] };
    } catch { data = { servers: [] }; }
    return data;
  }
  const save = () => Ssh.secretSet({ key: 'servers', value: JSON.stringify(data) });
  const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => { const r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 3 | 8)).toString(16); }));
  const pub = s => { const o = { ...s }; for (const k of SECRET) { o['has_' + k] = !!s[k]; delete o[k]; } return o; };
  const full = id => { const t = tmp.get(id); if (t) return { ...t }; const s = data.servers.find(x => x.id === id); if (!s) throw new Error('Server not found'); return { ...s }; };

  // ---------- sessions (JS-side state; the native side owns the sockets)
  const sessions = new Map(), tmp = new Map(), copies = new Map(); // tmp = quick-connect servers (memory only); copies = cancel tokens
  const manualClose = new Set(); // ids disconnected on purpose: their 'closed' event must not auto-reconnect
  const S = id => { const s = sessions.get(id); if (!s) throw new Error('Not connected'); return s; };
  const auth = s => ({ host: s.host, port: Number(s.port) || 22, username: s.username, hostKey: s.hostKey || '',
    ...(s.auth === 'key' ? { privateKey: s.privateKey || '', passphrase: s.passphrase || '' }
      : s.auth === 'keypass' ? { privateKey: s.privateKey || '', passphrase: s.passphrase || '', password: s.password || '' }
      : { password: s.password || '' }) });
  const sh = p => "'" + String(p).replace(/'/g, `'\\''`) + "'";
  const exec = (id, cmd, timeout = 20000) => Ssh.exec({ id, cmd, timeout });
  // audit log: events only, never keystrokes/file contents/secrets
  const hlog = async (id, ev, d) => { await load(); if ((data.settings || {}).history === false) return;
    const s = data.servers.find(x => x.id === id);
    (data.history ||= []).push({ t: Date.now(), s: id || null, n: s ? s.name || s.host : '', ev, d: String(d ?? '').slice(0, 500) });
    if (data.history.length > 500) data.history = data.history.slice(-500); await save(); };

  // ---- sudo file helpers (Files "Use sudo"): every op runs as root through H['sudo:exec'], never plain SFTP.
  const PERM_RE = /SSH_FX_PERMISSION_DENIED|permission denied|operation not permitted|^\{\d+\}\(code:/i;
  const FS_PERM_MSG = 'Permission denied — this SSH user can\'t access that path. Tick “Use sudo” in Files (needs a sudo password on the connection) and try again.';
  const plain = p => Promise.resolve(p).catch(e => { const m = (e && (e.message || e.errorMessage)) || String(e); throw new Error(PERM_RE.test(m) ? FS_PERM_MSG : m); });
  const lastLine = (r, d) => (String((r && (r.err || r.out)) || d).trim().split('\n').pop()) || d;
  const sx = async (id, cmd, what) => { const r = await H['sudo:exec'](id, cmd); if (r.code) throw new Error(lastLine(r, what + ' failed')); return r; };
  const homeOf = async id => (await Ssh.sftpRealpath({ id, path: '.' }).catch(() => ({ path: '/tmp' }))).path;
  const stageDir = async (id, kind) => { const d = (await homeOf(id)) + '/.uiable-connect/.' + kind + '/' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    const r = await exec(id, `mkdir -p -m 700 ${sh(d)}`, 15000); if (r.code) throw new Error(lastLine(r, 'could not create staging dir')); return d; };
  const baseName = p => String(p).replace(/\/+$/, '').split('/').pop() || 'root';
  // root-only path -> user-owned copy that SFTP can read; caller must cleanup()
  const sudoStageOut = async (id, remote) => { const d = await stageDir(id, 'dl'); const cleanup = () => exec(id, `rm -rf -- ${sh(d)}`, 30000).catch(() => {});
    try { const ids = await exec(id, 'echo "$(id -u):$(id -g)"', 15000); const own = String(ids.out || '').trim(); if (!/^\d+:\d+$/.test(own)) throw new Error('could not read SSH user id');
      const dst = d + '/' + baseName(remote); await sx(id, `cp -RLp -- ${sh(remote)} ${sh(dst)} && chown -R ${own} ${sh(dst)} && chmod -R u+rwX ${sh(dst)}`, 'sudo read');
      return { path: dst, cleanup }; } catch (e) { cleanup(); throw e; } };
  // user-owned staged path -> dstDir as root (replaces same name), staged copy removed
  const sudoPlace = async (id, staged, dstDir, name) => { const dest = (dstDir.endsWith('/') ? dstDir : dstDir + '/') + (name || baseName(staged));
    try { await sx(id, `rm -rf -- ${sh(dest)} && cp -a -- ${sh(staged)} ${sh(dest)}`, 'sudo copy'); } finally { exec(id, `rm -rf -- ${sh(staged)}`, 15000).catch(() => {}); } return dest; };
  const sudoList = async (id, dir) => { const r = await sx(id, `find ${sh(dir)} -maxdepth 1 -mindepth 1 -printf ${sh('%f\t%y\t%s\t%T@\t%#m\n')}`, 'list');
    return String(r.out || '').trim().split('\n').filter(Boolean).map(l => { const [name, y, size, mt, mode] = l.split('\t');
      return { name, size: Number(size) || 0, mtime: Math.floor(Number(mt) * 1000) || 0, mode: parseInt(mode, 8) || 0, dir: y === 'd', link: y === 'l' }; })
      .sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name)); };
  const sudoRead = async (id, p) => { const st = await sx(id, `stat -c %s -- ${sh(p)}`, 'stat'); const size = Number(String(st.out).trim());
    if (!(size >= 0)) throw new Error('Could not read file size'); if (size > 2 * 1024 * 1024) throw new Error('File is larger than 2 MB, download it instead');
    const r = await sx(id, `cat -- ${sh(p)}`, 'read'); const out = String(r.out || ''); if (out.includes('\u0000')) throw new Error('This looks like a binary file'); return out; };
  const sudoWrite = async (id, p, t) => { const d = await stageDir(id, 'w'); const tmpf = d + '/f';
    try { await Ssh.sftpWrite({ id, path: tmpf, data: bytesToB64(new TextEncoder().encode(t)), append: false }); await sx(id, `cp -f -- ${sh(tmpf)} ${sh(p)}`, 'sudo write'); }
    finally { exec(id, `rm -rf -- ${sh(d)}`, 15000).catch(() => {}); } return true; };

  if (Ssh && Ssh.addListener) {
    Ssh.addListener('shellData', d => emit({ id: d.id, ev: 'shell-data', sid: d.sid, data: d.data }));
    Ssh.addListener('shellExit', d => setTimeout(() => emit({ id: d.id, ev: 'shell-exit', sid: d.sid, ...(!sessions.has(d.id) ? { lost: true } : {}) }), 150)); // lost: the whole connection dropped (tab kept for auto-reconnect)
    Ssh.addListener('closed', d => { if (String(d.id).startsWith(JUMP)) return; // a jump host's own session: the target closes with it
      sessions.delete(d.id); dropJump(d.id); keepAlive(); emit({ id: d.id, ev: 'closed', ...(manualClose.delete(d.id) ? { manual: true } : {}) }); });
    // C10: keyboard-interactive prompts the saved password can't answer (OTP, Duo) -> the same dialog as desktop (extras.js kbdPrompt)
    Ssh.addListener('kbdPrompt', d => emit({ id: String(d.id || '').replace(JUMP, ''), ev: 'kbd-prompt', reqId: d.reqId, name: d.name || '', instructions: d.instructions || '', prompts: d.prompts || [], timeoutMs: d.timeoutMs || 120000 }));
  }

  // stats: identical command + parser to lib/core.js
  const STATS_CMD = `head -1 /proc/stat; grep -E '^(MemTotal|MemAvailable|SwapTotal|SwapFree):' /proc/meminfo; cat /proc/uptime; cat /proc/loadavg; nproc 2>/dev/null; echo ---DF; df -PkT -x tmpfs -x devtmpfs -x squashfs -x overlay 2>/dev/null | tail -n +2; echo ---HN; hostname; . /etc/os-release 2>/dev/null; echo "$PRETTY_NAME"`;
  function parseStats(txt, prev) {
    const [a, b] = txt.split('---DF\n'); const [dfTxt, hn] = (b || '').split('---HN\n');
    const L = a.trim().split('\n'); const cpuF = L[0].split(/\s+/).slice(1).map(Number);
    const idle = cpuF[3] + (cpuF[4] || 0), total = cpuF.reduce((x, y) => x + y, 0);
    let cpu = null; if (prev && total > prev.total) cpu = Math.max(0, Math.min(100, 100 * (1 - (idle - prev.idle) / (total - prev.total))));
    const mem = {}; L.forEach(l => { const m = l.match(/^(\w+):\s+(\d+)/); if (m) mem[m[1]] = Number(m[2]) * 1024; });
    const up = L.find(l => /^\d+\.\d+ \d+\.\d+$/.test(l)); const load = L.find(l => /^\d+\.\d+ \d+\.\d+ \d+\.\d+ /.test(l));
    const disks = (dfTxt || '').trim().split('\n').filter(Boolean).map(l => { const p = l.split(/\s+/); return { fs: p[0], type: p[1], size: p[2] * 1024, used: p[3] * 1024, mount: p.slice(6).join(' ') }; })
      .filter(d => d.size > 0 && !/^\/(run|boot\/efi|snap)/.test(d.mount));
    const [hostname, os] = (hn || '').trim().split('\n');
    return { cpu, cores: Number(L[L.length - 1]) || null, raw: { idle, total }, memTotal: mem.MemTotal, memUsed: mem.MemTotal - mem.MemAvailable, swapTotal: mem.SwapTotal, swapUsed: mem.SwapTotal - mem.SwapFree,
      uptime: up ? Number(up.split(' ')[0]) : null, load: load ? load.split(' ').slice(0, 3).map(Number) : null, disks, hostname, os };
  }
  const fwdStatus = (id, fid) => { const s = sessions.get(id); const f = s && s.forwards.get(fid); return f ? { id: fid, active: true, conns: 0, error: null } : { id: fid, active: false }; };
  async function startForward(id, f) {
    const s = S(id); // same id but different definition -> restart so nothing stays stale
    const ex = s.forwards.get(f.id);
    if (ex) { if ((ex.dir || 'local') === (f.dir || 'local') && (ex.localHost || '') === (f.localHost || '') && +ex.remotePort === +f.remotePort && (ex.remoteHost || '127.0.0.1') === (f.remoteHost || '127.0.0.1') && +ex.localPort === +f.localPort) return fwdStatus(id, f.id);
      s.forwards.delete(f.id); await (ex.dir === 'remote' ? Ssh.forwardStopR : Ssh.forwardStop)({ id, fid: f.id }).catch(() => {}); }
    if (f.dir === 'remote') { // C10: server port -> a service reachable from this device
      if (typeof Ssh.forwardStartR !== 'function') throw new Error(window.UC_MOBILE && window.UC_MOBILE.platform === 'ios' ? 'Remote forwards aren\'t available on iPhone or iPad yet' : 'Remote forwards need the latest Android app');
      await Ssh.forwardStartR({ id, fid: f.id, bind: f.remoteHost || '127.0.0.1', remotePort: Number(f.remotePort), localHost: f.localHost || '127.0.0.1', localPort: Number(f.localPort) });
      s.forwards.set(f.id, f); keepAlive(); return fwdStatus(id, f.id); }
    try { await Ssh.forwardStart({ id, fid: f.id, localPort: Number(f.localPort), remoteHost: f.remoteHost || '127.0.0.1', remotePort: Number(f.remotePort) }); }
    catch (e) { throw new Error(/in use|EADDRINUSE|bind/i.test(e.message) ? `Local port ${f.localPort} is already in use on this device` : e.message); }
    s.forwards.set(f.id, f); keepAlive(); return fwdStatus(id, f.id);
  }
  // ---- C10 jump hosts: connect the jump server natively (id "jump:<id>"), open a local forward on it to the target's
  // SSH port, then connect the target through 127.0.0.1:<that port>. The target's host key is still checked against
  // its own saved fingerprint (the native TOFU check compares fingerprints, not host names).
  const JUMP = 'jump:', jumps = new Map();
  const dropJump = id => { const j = jumps.get(id); if (!j) return; jumps.delete(id); Ssh.disconnect({ id: j }).catch(() => {}); };
  async function freePort() { for (let i = 0; i < 30; i++) { const p = 20000 + Math.floor(Math.random() * 40000); try { const r = await Ssh.portFree({ port: p }); if (r && r.free) return p; } catch {} } throw new Error('No free local port for the jump host'); }
  async function connectVia(id, srv, nativeId = id) {
    if (!srv.jumpId) return Ssh.connect({ id: nativeId, ...auth(srv) });
    let j; try { j = full(srv.jumpId); } catch { throw new Error('The jump host for this connection was deleted. Edit the connection and pick another.'); }
    if (j.jumpId) throw new Error(`Chained jump hosts aren't supported on phones yet (${j.name || j.host} uses a jump host itself)`);
    if (j.connType && j.connType !== 'ssh') throw new Error('A jump host must be an SSH connection');
    const jid = JUMP + nativeId; await Ssh.disconnect({ id: jid }).catch(() => {});
    try { await Ssh.connect({ id: jid, ...auth(j) }); }
    catch (e) { const m = (e && (e.message || e.errorMessage)) || String(e);
      throw new Error(/HOSTKEY_/.test(m) ? `Connect to the jump host "${j.name || j.host}" on its own once to confirm its host key, then try again` : `Jump host ${j.name || j.host}: ${m}`); }
    try { const lp = await freePort(); await Ssh.forwardStart({ id: jid, fid: 'jump', localPort: lp, remoteHost: srv.host, remotePort: Number(srv.port) || 22 });
      await Ssh.connect({ id: nativeId, ...auth(srv), host: '127.0.0.1', port: lp }); jumps.set(nativeId, jid); }
    catch (e) { await Ssh.disconnect({ id: jid }).catch(() => {}); throw e; }
  }
  // ---- C10 background forwards: Android keeps a foreground service while any forward runs (the plugin counts them);
  // iOS suspends the app, so forwards are re-opened when it comes back to the foreground.
  const keepAlive = () => { if (Ssh && typeof Ssh.keepAlive === 'function') Ssh.keepAlive({}).catch(() => {}); };
  let resumeBusy = false;
  async function onResume() {
    if (resumeBusy || !native || !window.UC_MOBILE || window.UC_MOBILE.platform !== 'ios') return; resumeBusy = true;
    try { for (const [id, s] of [...sessions]) {
      try { await Ssh.exec({ id, cmd: 'true', timeout: 6000 }); } catch { continue; } // dead session: the 'closed' event + auto-reconnect handle it
      for (const f of [...s.forwards.values()]) { s.forwards.delete(f.id); await (f.dir === 'remote' ? Ssh.forwardStopR : Ssh.forwardStop)({ id, fid: f.id }).catch(() => {});
        startForward(id, f).catch(e => emit({ id, ev: 'toast', message: `Forward ${f.name || f.localPort} couldn't restart: ${e.message}` })); }
    } } finally { resumeBusy = false; }
  }
  if (typeof document !== 'undefined' && document.addEventListener) document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') onResume(); });
  if (P.App && P.App.addListener) P.App.addListener('resume', onResume);
  const CHUNK = 512 * 1024;
  const b64ToBytes = b => Uint8Array.from(atob(b), c => c.charCodeAt(0));
  const bytesToB64 = u => { let s = ''; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000)); return btoa(s); };

  const H = {
    'servers:list': async () => { await load(); return [...tmp.values(), ...data.servers].map(s => ({ ...pub(s), connected: sessions.has(s.id), fwdStatus: sessions.has(s.id) ? (s.forwards || []).map(f => fwdStatus(s.id, f.id)) : [] })); },
    'servers:save': async inp => { await load(); let s = data.servers.find(x => x.id === inp.id);
      if (!s) { s = { id: uuid(), forwards: [DEFAULT_FWD()] }; data.servers.push(s); }
      for (const k of ['name', 'host', 'port', 'username', 'auth', 'keyName', 'color', 'hostKey', 'connType', 'serialPath', 'baudRate', 'jumpId', 'group', 'mac', 'autoReconnect']) if (k in inp) s[k] = inp[k];
      s.port = Number(s.port) || (s.connType === 'telnet' ? 23 : 22);
      for (const k of SECRET) { if (inp[k] === null) delete s[k]; else if (typeof inp[k] === 'string' && inp[k] !== '') s[k] = inp[k]; }
      if (s.auth === 'password') { delete s.privateKey; delete s.passphrase; delete s.keyName; }
      if (s.auth === 'key') delete s.password;
      await save(); return s.id; },
    'servers:delete': async id => { await load(); if (sessions.has(id)) await H['conn:disconnect'](id); data.servers = data.servers.filter(s => s.id !== id); await save(); },
    'servers:forwards': async (id, fw) => { await load(); const s = data.servers.find(x => x.id === id); s.forwards = fw.map(f => ({ ...f, localPort: Number(f.localPort), remotePort: Number(f.remotePort) })); await save(); },
    'servers:hostkey': async (id, fp) => { await load(); const t = tmp.get(id); if (t) { t.hostKey = String(fp); return; }
      const s = data.servers.find(x => x.id === id); if (!s) throw new Error('Server not found'); s.hostKey = String(fp); await save(); },
    'servers:dup': async id => { await load(); const f = full(id); delete f.id; delete f.hostKey; f.name = (f.name || f.host || 'server') + ' copy'; return H['servers:save'](f); },
    'servers:clearhostkey': async id => { await load(); const t = tmp.get(id); if (t) { delete t.hostKey; return true; }
      const s = data.servers.find(x => x.id === id); if (s) { delete s.hostKey; await save(); } return true; },
    'servers:importSsh': () => [], // no ~/.ssh/config on a phone
    // P3: the native exec has no stdin, so the API token can't be passed safely: the app falls back to the read-only list
    'uiable:alerts': async (id, op) => { if (op === 'list') return { unsupported: true, events: [] }; throw new Error('Acknowledging Uiable alerts isn\'t available in the phone app yet'); },
    'snippets:list': async () => { await load(); return data.snippets || []; },
    'snippets:save': async l => { await load(); data.snippets = (l || []).map(x => ({ id: String(x.id), name: String(x.name || ''), cmd: String(x.cmd || ''), serverId: x.serverId || null, sudo: !!x.sudo })); await save(); },
    'backup:export': async () => { await load(); return { servers: data.servers.map(s => ({ ...s })), snippets: data.snippets || [] }; },
    'backup:import': async (d, mode) => { await load(); const conv = s => { const o = { ...s }; for (const k of Object.keys(o)) if (k.startsWith('has_') || k === 'connected' || k === 'fwdStatus') delete o[k];
        o.id = String(o.id || uuid()); o.port = Number(o.port) || 22; o.forwards = Array.isArray(o.forwards) ? o.forwards : []; return o; };
      const inc = d.servers.map(conv), sn = (d.snippets || []).map(x => ({ id: String(x.id), name: String(x.name || ''), cmd: String(x.cmd || ''), serverId: x.serverId || null }));
      if (mode === 'replace') { for (const id of [...sessions.keys()]) await H['conn:disconnect'](id); data.servers = inc; data.snippets = sn; }
      else { for (const s of inc) { const i = data.servers.findIndex(x => x.id === s.id); if (i >= 0) data.servers[i] = s; else data.servers.push(s); }
        const cur = data.snippets || []; for (const x of sn) { const i = cur.findIndex(y => y.id === x.id); if (i >= 0) cur[i] = x; else cur.push(x); } data.snippets = cur; }
      await save(); return inc.length; },
    // backups: written to the app cache then handed to the share sheet (Save to Files, Drive, AirDrop...)
    'file:save': async (name, text) => { const FS = P.Filesystem; if (!FS) { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text])); a.download = name; a.click(); return name; }
      await FS.writeFile({ path: name, data: text, directory: 'CACHE', encoding: 'utf8' }); const { uri } = await FS.getUri({ path: name, directory: 'CACHE' });
      await P.Share.share({ title: 'Save backup', files: [uri] }); return name; },
    'servers:alerts': async (id, rules) => { await load(); const s = data.servers.find(x => x.id === id); if (!s) throw new Error('Server not found');
      s.alerts = rules.map(r => ({ ...r, threshold: Number(r.threshold) || 0, forSec: Number(r.forSec) || 0, cooldownMin: Number(r.cooldownMin) || 0, enabled: !!r.enabled })); await save(); },
    'exec': (id, cmd, timeout) => { S(id); return exec(id, String(cmd), Math.min(Number(timeout) || 20000, 180000)); },
    // alerts -> @capacitor/local-notifications (shows while the app is open/backgrounded; the app does not poll when it's closed)
    'notify:permission': async () => { const LN = P.LocalNotifications; if (!LN) return false; const r = await LN.requestPermissions(); return r.display === 'granted'; },
    'notify': async ({ title, body }) => { const LN = P.LocalNotifications; if (!LN) return false;
      const p = await LN.checkPermissions(); if (p.display !== 'granted' && (await LN.requestPermissions()).display !== 'granted') return false;
      await LN.schedule({ notifications: [{ id: Math.floor(Math.random() * 2e9), title: String(title || 'Uiable Connect'), body: String(body || '') }] }); return true; },
    'servers:test': async s => { await load(); const f = { ...s }; if (s.id) { const saved = full(s.id); for (const k of SECRET) if (!f[k]) f[k] = saved[k]; }
      if (f.jumpId) { const tid = 't' + Date.now().toString(36); try { await connectVia(tid, f, tid); const r = await Ssh.exec({ id: tid, cmd: 'uname -sr; hostname', timeout: 20000 }); return { ok: true, info: String(r.out || '').trim().replace('\n', ' · ') + ' (via jump host)' }; }
        finally { await Ssh.disconnect({ id: tid }).catch(() => {}); dropJump(tid); } }
      const r = await Ssh.test({ id: 'test', ...auth(f) }); return { ok: true, info: r.info }; },
    'key:pick': () => new Promise(res => { const i = document.createElement('input'); i.type = 'file';
      i.onchange = () => { const f = i.files[0]; if (!f) return res(null); const r = new FileReader(); r.onload = () => res({ name: f.name, text: r.result }); r.readAsText(f); }; i.click(); }),
    'conn:connect': async id => { await load(); if (sessions.has(id)) return true; const srv = full(id);
      if (srv.connType === 'serial') throw new Error(window.UC_MOBILE && window.UC_MOBILE.platform === 'ios' ? 'Serial connections aren\'t available on iPhone or iPad (iOS doesn\'t let apps open serial ports). Use the desktop app.' : 'Serial connections aren\'t available in the Android app yet. Use the desktop app.');
      if (srv.connType && srv.connType !== 'ssh') throw new Error(`${srv.connType} connections aren't supported on phones/tablets`);
      await connectVia(id, srv); sessions.set(id, { forwards: new Map(), prev: null });
      await hlog(id, 'connected', `${srv.username || ''}@${srv.host}:${srv.port}`);
      for (const f of srv.forwards || []) if (f.auto) startForward(id, f).catch(e => emit({ id, ev: 'toast', message: e.message }));
      return true; },
    'conn:quick': async v => { await load(); const srv = { id: 'q' + Date.now(), name: String(v.host || '').trim(), host: String(v.host || '').trim(), port: Number(v.port) || 22, username: String(v.username || 'root').trim(), auth: 'password', connType: 'ssh', quick: true, forwards: [] };
      if (!srv.host) throw new Error('Host is required'); if (v.password) srv.password = v.password; tmp.set(srv.id, srv);
      try { await Ssh.connect({ id: srv.id, ...auth(srv) }); sessions.set(srv.id, { forwards: new Map(), prev: null }); await hlog(srv.id, 'connected', `${srv.username}@${srv.host}`); return srv.id; }
      catch (e) { tmp.delete(srv.id); throw e; } },
    'servers:purgetemp': async id => { sessions.delete(id); tmp.delete(id); await Ssh.disconnect({ id }).catch(() => {}); return true; },
    'conn:disconnect': async id => { manualClose.add(id); sessions.delete(id); await hlog(id, 'disconnected'); await Ssh.disconnect({ id }).catch(() => {}); dropJump(id); keepAlive(); },
    'fwd:start': (id, f) => { hlog(id, 'forward-start', f.dir === 'remote' ? `${f.name || f.id} server ${f.remoteHost || '127.0.0.1'}:${f.remotePort} -> ${f.localHost || '127.0.0.1'}:${f.localPort}` : `${f.name || f.id} :${f.localPort} -> ${f.remoteHost}:${f.remotePort}`); return startForward(id, f); },
    'fwd:stop': async (id, fid) => { const s = sessions.get(id); if (s) { const f = s.forwards.get(fid); s.forwards.delete(fid); hlog(id, 'forward-stop', fid);
      await (f && f.dir === 'remote' ? Ssh.forwardStopR : Ssh.forwardStop)({ id, fid }).catch(() => {}); keepAlive(); } return { id: fid, active: false }; },
    // C10: answer a keyboard-interactive prompt from the dialog (null = cancel)
    'kbd:answer': async (reqId, answers) => { if (!Ssh || typeof Ssh.kbdAnswer !== 'function') return false; const r = await Ssh.kbdAnswer({ reqId: String(reqId), answers: Array.isArray(answers) ? answers.map(x => String(x ?? '')) : null }).catch(() => null); return !!(r && r.ok); },
    'fwd:check': port => Ssh.portFree({ port: Number(port) }),
    'stats': async id => { const s = S(id); const r = await exec(id, STATS_CMD, 10000); const x = parseStats(r.out, s.prev); s.prev = x.raw; delete x.raw; return x; },
    // Uiable is identified by /api/state on every listening port (+ the port in /opt/uiable/.env),
    // not just "something on 8080" — same probe as lib/core.js detectUiable
    'uiable:detect': async (id, port) => {
      const extra = Number(port) > 0 ? Number(port) : '';
      const r = await exec(id, `
probe() { (curl -fs -m 2 "http://$1/api/state" 2>/dev/null || wget -qO- -T 2 "http://$1/api/state" 2>/dev/null) | head -c 1500 | tr '\\n' ' '; }
EP=$(sed -n 's/^UIABLE_PORT=//p' /opt/uiable/.env 2>/dev/null | tail -1)
EB=$(sed -n 's/^UIABLE_BIND=//p' /opt/uiable/.env 2>/dev/null | tail -1)
case "$EB" in 0.0.0.0|::|'') EB=127.0.0.1;; esac
O=""
for HP in $EB:$EP 127.0.0.1:$EP 127.0.0.1:${extra}; do O=$(probe $HP); [ -n "$O" ] && break; done
if [ -z "$O" ]; then
  if command -v ss >/dev/null 2>&1; then L=$(ss -tlnH 2>/dev/null | awk '{print $4}' | sed 's/.*://' | sort -un)
  elif command -v netstat >/dev/null 2>&1; then L=$(netstat -tln 2>/dev/null | awk 'NR>2{print $4}' | sed 's/.*://' | sort -un); fi
  for P in $(echo 8080 $L | tr ' ' '\\n' | sort -un | head -14); do
    ( Q=$(probe 127.0.0.1:$P); [ -n "$Q" ] && echo "@@127.0.0.1:$P $Q" ) &
  done; wait
else echo "@@$EB:$EP $O"; fi
FV=$(sed -n 's/.*"version": *"\\([^"]*\\)".*/\\1/p' /opt/uiable/package.json 2>/dev/null | head -1)
echo "files=$FV"
echo "envport=$EP"`, 15000).catch(() => ({ out: '' }));
      let found = null;
      for (const l of (r.out || '').split('\n')) {
        const m = l.match(/^@@(\S+)\s+(\{.*)/); if (!m || found) continue;
        if (!/"version"\s*:/.test(m[2]) && !/uiable/i.test(m[2])) continue;
        const v = m[2].match(/"version"\s*:\s*"([^"]+)"/); found = { port: Number(m[1].split(':').pop()), version: v ? v[1] : null };
      }
      let filesVer = null, envPort = '';
      for (const l of (r.out || '').split('\n')) {
        const fm = l.match(/^files=(.*)$/); if (fm && fm[1]) filesVer = fm[1].trim() || null;
        const pm = l.match(/^envport=(.*)$/); if (pm && pm[1]) envPort = pm[1].trim();
      }
      const installed = !!(found || filesVer);
      return {
        reachable: !!found,
        running: !!found,
        isUiable: installed,
        installed,
        version: (found && found.version) || filesVer || null,
        filesVersion: filesVer,
        port: found ? found.port : (Number(envPort) || extra || 8080)
      }; },
    'uiable:open': async (id, mode, port) => { await load(); const srv = data.servers.find(x => x.id === id);
      const saved = (srv.forwards || []).find(x => x.id === 'uiable') || {};
      const f = { id: 'uiable', localPort: saved.localPort || 8080, remoteHost: '127.0.0.1', remotePort: Number(port) || saved.remotePort || 8080 };
      await startForward(id, f); const url = `http://127.0.0.1:${f.localPort}/`;
      if (native && P.Browser) await P.Browser.open({ url, presentationStyle: 'fullscreen', toolbarColor: '#0b0d14' }); else window.open(url);
      return url; },
    'app:update': async () => {
      const r = await fetch('https://api.github.com/repos/AlfieeLawrence/uiable-connect/releases/latest', { headers: { Accept: 'application/vnd.github+json' } });
      if (!r.ok) return null;
      const j = await r.json();
      let current = String(window.UC_VERSION || '').replace(/^v/i, '');
      try {
        if (native && P.App && P.App.getInfo) {
          const info = await P.App.getInfo();
          if (info && info.version) current = String(info.version).replace(/^v/i, '');
        }
      } catch (_) {}
      if (!current) current = '0.0.0';
      return { current, latest: String(j.tag_name || '').replace(/^v/i, '').split(/[+-]/)[0], url: j.html_url };
    },
    'uiable:latest': async () => { const r = await fetch('https://api.github.com/repos/AlfieeLawrence/uiable/releases/latest', { headers: { Accept: 'application/vnd.github+json' } });
      if (!r.ok) return null; const j = await r.json(); const a = (j.assets || []).find(x => x.name === 'uiable.zip'), ck = (j.assets || []).find(x => x.name === 'checksums.txt');
      // U4: SHA-256 from checksums.txt (when the WebView may fetch it) and GitHub's asset digest must agree; no digest -> no install
      const api = (/^sha256:([a-f0-9]{64})$/i.exec(String(a && a.digest || '')) || [])[1] || null; let file = null;
      if (ck) { try { const c = await fetch(ck.browser_download_url); if (c.ok) { const m = (await c.text()).split(/\r?\n/).map(l => /^([a-f0-9]{64})\s+\*?(.+?)\s*$/i.exec(l.trim())).find(m => m && m[2] === 'uiable.zip'); file = m ? m[1].toLowerCase() : null; } } catch {} }
      const err = file && api && file !== api.toLowerCase() ? "checksums.txt and GitHub disagree about uiable.zip's SHA-256" : (a && !file && !api ? "The release has no checksum for uiable.zip, so it can't be verified" : null);
      return { version: String(j.tag_name || '').replace(/^v/, ''), url: a ? a.browser_download_url : null, page: j.html_url, sha256: err ? null : (file || (api && api.toLowerCase())), checksumError: err }; },
    'app:focusWin': async () => true,
    'app:version': async () => {
      try {
        if (native && P.App && P.App.getInfo) {
          const info = await P.App.getInfo();
          if (info && info.version) return String(info.version).replace(/^v/i, '');
        }
      } catch (_) {}
      return String(window.UC_VERSION || '0.0.0').replace(/^v/i, '');
    },
    'app:info': async () => ({ platform: 'mobile', os: native ? Cap.getPlatform() : 'web' }),
    'app:selfupdate': async () => { const url = 'https://github.com/AlfieeLawrence/uiable-connect/releases/latest'; if (native && P.Browser) await P.Browser.open({ url }); else window.open(url); return { opened: true }; },
    'serial:list': async () => { throw new Error('Serial connections are not supported on phones/tablets'); },
    'net:scan': async () => { throw new Error('Network scan needs the desktop or Docker app'); },
    'net:wol': async () => { throw new Error('Wake-on-LAN needs the desktop or Docker app'); },
    'net:ping': async () => null,
    'docker:ps': async (id, o) => { // o.all: include stopped (docker ps -a) with state/status; o.sudo: try sudo first
      const parse = (out) => String(out || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean).map(l => {
        const [name, image = '', state = '', ...st] = l.split('|'); const status = st.join('|').trim();
        return { name: name.trim(), image: image.trim(), state: state.trim().toLowerCase() || (/^up/i.test(status) ? 'running' : status ? 'exited' : 'running'), status };
      }).filter(x => x.name);
      const all = !!(o && o.all), a = all ? 'ps -a' : 'ps', fmt = all ? "'{{.Names}}|{{.Image}}|{{.State}}|{{.Status}}'" : "'{{.Names}}|{{.Image}}'";
      let lastErr = '';
      const plain = [`docker ${a} --format ${fmt}`, `docker ${a} --format '{{.Names}}'`, `bash -lc "docker ${a} --format ${fmt}"`], sudoN = [`sudo -n docker ${a} --format ${fmt}`];
      for (const cmd of (o && o.sudo) ? [...sudoN, ...plain] : [...plain, ...sudoN]) {
        try {
          const r = await exec(id, cmd, 15000);
          if (r.code === 0) return parse(r.out);
          lastErr = (r.err || r.out || '').trim();
        } catch (e) { lastErr = e.message || String(e); }
      }
      try {
        const r = await H['sudo:exec'](id, `docker ${a} --format ${fmt}`);
        if (r && r.code === 0) return parse(r.out);
        if (r && !r.code && r.out) return parse(r.out);
        lastErr = ((r && (r.err || r.out)) || lastErr || '').toString().trim();
      } catch (e) { lastErr = e.message || lastErr; }
      if (/permission denied|dial unix|docker\.sock|not in the.*docker|password is required/i.test(lastErr)) {
        throw new Error('Docker is installed but this user cannot list containers (add the user to the docker group, or save a sudo password)');
      }
      return [];
    },
    // sudo: the password file is opened by the shell then deleted; sudo reads it from the still-open fd.
    // With a saved password this never touches the JS side.
    // 1.4.13: passwordless sudo check (desktop: main.js, Docker: server.js). Exit code only — sudo -n never prompts.
    'sudo:nopass': async id => { S(id); try { const r = await exec(id, 'sudo -n true', 15000); return !!r && r.code === 0; } catch { return false; } },
    'sudo:exec': async (id, cmd, pw) => { await load(); const srv = (id === '_sudot' ? null : full(id)) || {}; const usePw = pw || srv.sudoPassword || srv.password;
      if (!usePw) return exec(id, `sudo -n sh -c ${sh(cmd)}`, 180000);
      const home = (await Ssh.sftpRealpath({ id, path: '.' }).catch(() => ({ path: '~' }))).path;
      const dir = home + '/.uiable-connect', pf = dir + '/.p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8); // unique: concurrent sudo ops
      try { await exec(id, `mkdir -p -m 700 ${sh(dir)}`, 15000);
        await Ssh.sftpWrite({ id, path: pf, data: bytesToB64(new TextEncoder().encode(usePw + '\n')), append: false });
        const r = await exec(id, `exec 3< ${sh(pf)}; rm -f ${sh(pf)}; sudo -S -p '' sh -c ${sh(cmd)} <&3`, 180000);
        if (r.code && /incorrect|try again|Sorry/i.test(r.err || '')) throw new Error('Wrong sudo password');
        return r; }
      finally { exec(id, `rm -f ${sh(pf)}`, 10000).catch(() => {}); } },
    // server -> server copy, relayed through the app in 512 KB chunks (never on disk); cx cancels
    'fs:cancel': async (cx, keep) => { const c = copies.get(cx); if (c) { c.dead = true; c.keep = !!keep; } return true; },
    'fs:downloadTo': async () => { throw new Error('Use Download instead'); },
    'lfs:home': async () => { throw new Error('Not available on phones/tablets'); },
    'lfs:list': async () => { throw new Error('Not available on phones/tablets'); },
    // sudo = destination pane's Use sudo, srcSudo = source pane's: stage out as root / stage in then place as root
    'fs:copy': async (id, src, toId, dstDir, cx, sudo, srcSudo) => { S(toId); await load();
      if (toId === id) { if (sudo || srcSudo) { await sx(id, `cp -a -- ${sh(src)} ${sh(dstDir)}`, 'sudo copy'); hlog(id, 'copy-sudo', src); return true; }
        const r = await exec(id, `cp -r -- ${sh(src)} ${sh(dstDir)}`); if (r.code) throw new Error(PERM_RE.test(r.err || '') ? FS_PERM_MSG : (r.err || 'copy failed')); return true; }
      if (sudo || srcSudo) { let out = null, inDir = null;
        try { let from = src; if (srcSudo) { out = await sudoStageOut(id, src); from = out.path; }
          if (!sudo) return await H['fs:copy'](id, from, toId, dstDir, cx);
          inDir = await stageDir(toId, 'up'); const staged = await H['fs:copy'](id, from, toId, inDir, cx);
          return await sudoPlace(toId, staged, dstDir, baseName(src)); }
        finally { if (out) out.cleanup(); if (inDir) exec(toId, `rm -rf -- ${sh(inDir)}`, 30000).catch(() => {}); } }
      const ab = { dead: false }; if (cx) copies.set(cx, ab);
      try {
      const st = await Ssh.sftpStat({ id, path: src }); const name = src.replace(/\/+$/, '').split('/').pop();
      const dest = (dstDir.endsWith('/') ? dstDir : dstDir + '/') + name;
      if (st.dir) { await Ssh.sftpMkdir({ id: toId, path: dest }).catch(() => {});
        const { items } = await Ssh.sftpList({ id, path: src });
        for (const i of items) { if (ab.dead) throw new Error('Cancelled'); await H['fs:copy'](id, src.replace(/\/+$/, '') + '/' + i.name, toId, dest); } return dest; }
      await Ssh.sftpWrite({ id: toId, path: dest, data: '', append: false });
      let off = 0; do { if (ab.dead) throw new Error('Cancelled'); const r = await Ssh.sftpRead({ id, path: src, offset: off, length: CHUNK });
        if (r.data) await Ssh.sftpWrite({ id: toId, path: dest, data: r.data, append: off > 0 });
        off += r.bytes; emit({ id, ev: 'progress', name, t: off, tot: st.size, cx }); if (!r.bytes) break; } while (off < st.size);
      return dest; } finally { copies.delete(cx); } },
    // audit log: events only, never keystrokes/file contents/secrets
    'history:list': async n => { await load(); return (data.history || []).slice(-Math.min(Number(n) || 300, 2000)).reverse(); },
    'history:clear': async () => { await load(); data.history = []; await save(); },
    'history:get': async () => { await load(); return (data.settings || {}).history !== false; },
    'history:set': async v => { await load(); (data.settings ||= {}).history = !!v; await save(); },
    'app:open': async url => { if (!/^https:\/\/github\.com\//.test(url)) return; if (native && P.Browser) await P.Browser.open({ url }); else window.open(url); },
    'sudo:test': async (s, pw) => { await load(); const f = { ...s }; if (s.id) { const saved = full(s.id); for (const k of SECRET) if (!f[k]) f[k] = saved[k]; }
      const tid = '_sudot'; try { await Ssh.connect({ id: tid, ...auth(f) });
        const r = await H['sudo:exec'](tid, 'id -u', pw || f.sudoPassword || f.password).catch(e => ({ code: 1, err: e.message }));
        return r.out && r.out.trim() === '0' ? { ok: true, info: 'sudo works — root access confirmed' } : { ok: false, info: ((r.err || 'sudo failed').trim().split('\n').pop()) }; }
      finally { await Ssh.disconnect({ id: tid }).catch(() => {}); sessions.delete(tid); } },
    // sudo tab (terminal "Use sudo"): validate sudo once from a deleted password file (never typed into the PTY),
    // then exec a root login shell on the same tty (sudo's cached timestamp). Falls back to sudo's own prompt.
    'shell:open': async (id, sid, cols, rows, sudo) => { S(id); await Ssh.shellOpen({ id, sid, cols, rows }); if (!sudo) return sid;
      await load(); const srv = full(id); const pw = srv.sudoPassword || srv.password; hlog(id, sudo === 'root' ? 'shell-root' : 'shell-sudo');
      // root: full root login (sudo -i). sudo: root shell keeping your environment (sudo -E -s, or sudo -s if -E is refused).
      const go = sudo === 'root' ? 'clear; exec sudo -i' : 'clear; RH=$(getent passwd root 2>/dev/null | cut -d: -f6); if sudo -n -E true 2>/dev/null; then HISTFILE="${RH:-/root}/.bash_history" exec sudo -E -s; else exec sudo -s; fi';
      if (!pw) { await Ssh.shellWrite({ id, sid, data: ` ${go}\n` }); return sid; }
      const dir = (await homeOf(id)) + '/.uiable-connect', pf = dir + '/.s' + Date.now().toString(36);
      await exec(id, `mkdir -p -m 700 ${sh(dir)}`, 15000);
      await Ssh.sftpWrite({ id, path: pf, data: bytesToB64(new TextEncoder().encode(pw + '\n')), append: false });
      setTimeout(() => exec(id, `rm -f ${sh(pf)}`, 10000).catch(() => {}), 15000); // safety net if the shell never ran it
      // The password itself never goes through the PTY: sudo reads it from fd 3 (the file is already deleted).
      // Leading space + exec: the line stays out of shell history; tty echo is off while the credential is cached.
      await Ssh.shellWrite({ id, sid, data: ` stty -echo 2>/dev/null; exec 3< ${sh(pf)}; rm -f ${sh(pf)}; sudo -S -p '' -v <&3 >/dev/null 2>&1; exec 3<&-; stty echo 2>/dev/null; ${go}\n` });
      return sid; },
    'fs:home': async id => (await Ssh.sftpRealpath({ id, path: '.' }).catch(() => ({ path: '/' }))).path,
    'fs:list': async (id, p, sudo) => sudo ? sudoList(id, p) : (await plain(Ssh.sftpList({ id, path: p }))).items.map(i => ({ name: i.name, size: i.size, mtime: i.mtime * 1000, mode: i.mode,
      dir: (i.mode & 0o170000) === 0o040000, link: (i.mode & 0o170000) === 0o120000 })).sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name)),
    'fs:mkdir': async (id, p, sudo) => { if (sudo) { await sx(id, `mkdir -p -- ${sh(p)}`, 'sudo mkdir'); hlog(id, 'mkdir-sudo', p); return true; } return plain(Ssh.sftpMkdir({ id, path: p }).then(() => true)); },
    'fs:rename': async (id, a, b, sudo) => { if (sudo) { await sx(id, `mv -- ${sh(a)} ${sh(b)}`, 'sudo rename'); hlog(id, 'rename-sudo', a + ' -> ' + b); return true; } return plain(Ssh.sftpRename({ id, from: a, to: b }).then(() => true)); },
    'fs:remove': async (id, p, sudo) => { if (sudo) { await sx(id, `rm -rf -- ${sh(p)}`, 'sudo delete'); hlog(id, 'remove-sudo', p); return true; }
      const r = await exec(id, `rm -rf -- ${sh(p)}`); if (r.code) throw new Error(PERM_RE.test(r.err || '') ? FS_PERM_MSG : (r.err || 'rm failed')); return true; },
    'fs:read': async (id, p, sudo) => { if (sudo) return sudoRead(id, p); const st = await plain(Ssh.sftpStat({ id, path: p })); if (st.size > 2 * 1024 * 1024) throw new Error('File is larger than 2 MB, download it instead');
      const r = await Ssh.sftpRead({ id, path: p, offset: 0, length: st.size }); const u = b64ToBytes(r.data);
      if (u.includes(0)) throw new Error('This looks like a binary file'); return new TextDecoder().decode(u); },
    'fs:write': async (id, p, t, sudo) => { if (sudo) { await sudoWrite(id, p, t); hlog(id, 'write-sudo', p); return true; } return plain(Ssh.sftpWrite({ id, path: p, data: bytesToB64(new TextEncoder().encode(t)), append: false }).then(() => true)); },
    // Mobile upload: File objects from <input type=file> (photos, Files app, Drive...) streamed in 512 KB chunks
    'fs:upload': async (id, files, dir, sudo) => { if (sudo) { const d = await stageDir(id, 'up'); // stage in ~ then place as root
        try { await H['fs:upload'](id, files, d); for (const f of files) await sudoPlace(id, d + '/' + f.name, dir, f.name); }
        finally { exec(id, `rm -rf -- ${sh(d)}`, 30000).catch(() => {}); } hlog(id, 'upload-sudo', `${files.length} item(s) -> ${dir}`); return true; }
      // C8: chunks go to <dest>.ucpart (renamed when done); cancel via fs:cancel(cx, keep); a kept partial whose tail matches resumes
      for (const f of files) {
      const dest = (dir.endsWith('/') ? dir : dir + '/') + f.name, part = dest + '.ucpart', cx = 'm' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
      let off = 0; const ab = { dead: false, keep: false }; copies.set(cx, ab);
      try {
        const ps = await Ssh.sftpStat({ id, path: part }).catch(() => null);
        if (ps && ps.size && ps.size < f.size) { const n = Math.min(65536, ps.size); const r = await Ssh.sftpRead({ id, path: part, offset: ps.size - n, length: n }).catch(() => null);
          if (r && r.data === bytesToB64(new Uint8Array(await f.slice(ps.size - n, ps.size).arrayBuffer()))) off = ps.size; }
        const from = off; if (!off) await plain(Ssh.sftpWrite({ id, path: part, data: '', append: false }));
        while (off < f.size) { if (ab.dead) throw Object.assign(new Error('Cancelled'), { code: 'CANCELLED' });
          const u = new Uint8Array(await f.slice(off, off + CHUNK).arrayBuffer());
          await plain(Ssh.sftpWrite({ id, path: part, data: bytesToB64(u), append: true })); off += u.length;
          emit({ id, ev: 'progress', name: f.name, t: off, tot: f.size, from, cx, rz: 1 }); }
        await exec(id, `mv -f -- ${sh(part)} ${sh(dest)}`, 30000).then(r => { if (r.code) return plain(Ssh.sftpRename({ id, from: part, to: dest })); });
      } catch (e) { if (e.code !== 'CANCELLED') throw e; if (!ab.keep) await exec(id, `rm -f -- ${sh(part)}`, 15000).catch(() => {});
        throw new Error(ab.keep ? 'Cancelled — the partial file was kept; upload it again to resume' : 'Cancelled'); }
      finally { copies.delete(cx); } } return true; },
    // Mobile download: saved to the app cache then handed to the share sheet ("Save to Files", Drive, AirDrop...)
    'fs:download': async (id, remotes, sudo) => { const out = [];
      for (let p of remotes) { let name = p.split('/').pop() || 'download', tmp = null, staged = null;
        try {
        if (sudo) { staged = await sudoStageOut(id, p); p = staged.path; } // root-only -> user-owned copy, then the normal SFTP path
        const st = await plain(Ssh.sftpStat({ id, path: p }));
        if (st.dir) { tmp = `/tmp/uc-${Date.now()}.tar.gz`; const r = await exec(id, `tar -C ${sh(p.replace(/\/[^/]+\/?$/, '') || '/')} -czf ${tmp} -- ${sh(name)}`, 600000);
          if (r.code) throw new Error(r.err || 'tar failed'); name += '.tar.gz'; p = tmp; st.size = (await Ssh.sftpStat({ id, path: tmp })).size; }
        // C8: cancellable; a kept "<name>.ucpart" in the cache resumes from its size (no tail check on mobile: reading the cache back is costly)
        const FS = P.Filesystem, partName = name + '.ucpart', cx = 'm' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5), ab = { dead: false, keep: false }; copies.set(cx, ab);
        let off = 0; const ps = tmp ? null : await FS.stat({ path: partName, directory: 'CACHE' }).catch(() => null);
        if (ps && ps.size && ps.size < st.size) off = ps.size; else await FS.writeFile({ path: partName, data: '', directory: 'CACHE' });
        const from = off;
        try { do { if (ab.dead) throw Object.assign(new Error('Cancelled'), { code: 'CANCELLED' });
            const r = await Ssh.sftpRead({ id, path: p, offset: off, length: CHUNK }); if (r.data) await FS.appendFile({ path: partName, data: r.data, directory: 'CACHE' });
            off += r.bytes; emit({ id, ev: 'progress', name, t: off, tot: st.size, from, cx, rz: tmp ? 0 : 1 }); if (!r.bytes) break; } while (off < st.size); }
        catch (e) { if (e.code !== 'CANCELLED') throw e; if (!ab.keep || tmp) await FS.deleteFile({ path: partName, directory: 'CACHE' }).catch(() => {});
          throw new Error(ab.keep && !tmp ? 'Cancelled — the partial download was kept; download it again to resume' : 'Cancelled'); }
        finally { copies.delete(cx); }
        await FS.deleteFile({ path: name, directory: 'CACHE' }).catch(() => {}); await FS.rename({ from: partName, to: name, directory: 'CACHE' });
        if (tmp) exec(id, `rm -f ${tmp}`).catch(() => {});
        out.push((await FS.getUri({ path: name, directory: 'CACHE' })).uri);
        } finally { if (staged) staged.cleanup(); } }
      await P.Share.share({ title: 'Save download', files: out }); return 'share sheet'; },
  };
  const SEND = {
    'shell:write': (id, sid, data) => Ssh.shellWrite({ id, sid, data }),
    'shell:resize': (id, sid, cols, rows) => Ssh.shellResize({ id, sid, cols, rows }),
    'shell:close': (id, sid) => Ssh.shellClose({ id, sid }),
  };
  window.uc = {
    call: async (ch, ...a) => { if (!H[ch]) throw new Error('Not supported on mobile: ' + ch);
      try { return await H[ch](...a); } catch (e) { const m = (e && (e.message || e.errorMessage)) || String(e);
        throw new Error(/^fs:/.test(ch) && /SSH_FX_PERMISSION_DENIED|^\{\d+\}\(code:/.test(m) ? FS_PERM_MSG : m); } },
    send: (ch, ...a) => { const f = SEND[ch]; if (f) Promise.resolve(f(...a)).catch(() => {}); },
    on: fn => listeners.push(fn),
    pathFor: f => f, // mobile passes File objects straight to fs:upload
  };
})();
