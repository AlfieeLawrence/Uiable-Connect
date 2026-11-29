'use strict';
const { app, BrowserWindow, ipcMain, safeStorage, dialog, shell, Menu, Notification, clipboard } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
const { isNetworkError, makeSession, testConnection, testSudo, sudoExec, sudoCanNopass, inflightConnect, listSerial, jumpSock, listDockerPs, sudoReadText, sudoWriteText, sudoList, sudoUploadPath, sudoCopySame, sudoRemove, sudoMkdir, sudoRename, sudoDownload, copyAcross, friendlyFsError } = require('./lib/core');
const os = require('os');
const net = require('net');
const { Store } = require('./lib/store');
const { History } = require('./lib/history');
const { dropPartial } = require('./lib/transfer');
const { openExternalSafe, hardenWindow } = require('./lib/security');
const { makeSecretCodec } = require('./lib/secrets');

// Safety net: a dropped SSH connection (e.g. ssh2's "Connection lost before handshake") must never take the
// whole app down. Known network errors are logged to the console and userData/logs/main-errors.log and the app
// keeps running; anything else is still logged and shown in the usual error dialog so real bugs stay visible.
const logMainError = (kind, e) => { const line = `${new Date().toISOString()} ${kind} ${(e && e.stack) || e}\n`; console.error('[uncaught]', line.trim());
  try { const d = path.join(app.getPath('userData'), 'logs'); fs.mkdirSync(d, { recursive: true }); fs.appendFileSync(path.join(d, 'main-errors.log'), line); } catch {} };
process.on('uncaughtException', e => {
  if (isNetworkError(e)) return logMainError('network', e);
  logMainError('error', e);
  try { dialog.showErrorBox('A JavaScript error occurred in the main process', 'Uncaught Exception:\n' + ((e && e.stack) || e)); } catch {}
});
process.on('unhandledRejection', e => logMainError(isNetworkError(e) ? 'network-rejection' : 'rejection', e));

// Keep it light: no GPU process work for a simple UI, single instance.
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion,SpareRendererForSitePerProcess');
if (!app.requestSingleInstanceLock()) app.quit();
// macOS needs an Edit menu for Cmd+C/V/X/A to work at all; no Reload item so a stray Cmd+R can't drop sessions.
if (process.platform === 'darwin') Menu.setApplicationMenu(Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' },
  { label: 'View', submenu: [{ role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' }, { role: 'togglefullscreen' }] }, { role: 'windowMenu' }]));
else Menu.setApplicationMenu(null);
if (process.platform === 'win32') app.setAppUserModelId('com.xtechind.uiableconnect'); // needed for Windows toast notifications

let win, store, hist; const sessions = new Map(); // serverId -> Session
const connecting = new Map(); // serverId -> in-flight connect promise
// Secrets: OS keyring when available; otherwise an app master password (scrypt + AES-GCM) or "don't save" — never
// silent plaintext. Legacy p: values are migrated as soon as a keyring or master key is available (lib/secrets.js).
let codec = null;
const enc = s => codec.enc(s), dec = s => codec.dec(s);
const send = (ch, d) => { if (win && !win.isDestroyed()) win.webContents.send(ch, d); };
// Audit log: events only — it never sees terminal input/output, file contents or secrets.
const log = (id, ev, detail) => { if (store && store.setting('history', true) && hist) { const s = store.list().find(x => x.id === id); hist.add(id, s ? s.name || s.host : '', ev, detail); } };

function createWindow() {
  win = new BrowserWindow({ width: 1280, height: 820, minWidth: 900, minHeight: 560, backgroundColor: '#0b0d14', title: 'Uiable Connect',
    icon: path.join(__dirname, 'src', 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false, backgroundThrottling: true, webviewTag: true } });
  win.loadFile(path.join(__dirname, 'src', 'index.html'));
  // Links leave the app only as http(s)/mailto; <webview> guests get no preload/Node and may only show http(s).
  hardenWindow(win.webContents, shell);
  // A dropped file (or a link) must not navigate the app page — that destroys the renderer and
  // drops pending ipcMain.handle replies ("Error invoking remote method …: reply was never sent")
  // while a connect or upload in the main process can still finish.
  // Compare by filename, not path.resolve(URL.pathname): on Windows file:///C:/... pathname is /C:/...
  const stay = e => { const u = String(e.url || ''); if (/[/\\]src[/\\]index\.html(\?|#|$)/i.test(u) || (win && !win.isDestroyed() && u === win.webContents.getURL())) return; e.preventDefault(); };
  win.webContents.on('will-navigate', stay);
  // native right-click menu for text fields and selected text (the terminal has its own menu)
  win.webContents.on('context-menu', (_e, p) => { const t = p.isEditable
    ? [{ role: 'cut', enabled: p.editFlags.canCut }, { role: 'copy', enabled: p.editFlags.canCopy }, { role: 'paste', enabled: p.editFlags.canPaste }, { type: 'separator' }, { role: 'selectAll' }]
    : p.selectionText ? [{ role: 'copy' }] : [];
    if (t.length) Menu.buildFromTemplate(t).popup({ window: win }); });
  if (process.env.UC_SHOT) win.webContents.once('did-finish-load', () => require('./test/shots')(win, process.env.UC_SHOT));
}

if (process.env.UC_DATA) app.setPath('userData', process.env.UC_DATA);
app.whenReady().then(() => {
  store = new Store(path.join(app.getPath('userData'), 'servers.json'), enc, dec);
  codec = makeSecretCodec(safeStorage, { get: (k, d) => store.setting(k, d), set: (k, v) => store.setSetting(k, v) });
  try { store.migrateSecrets(codec.needsMigration); } catch (e) { logMainError('secrets-migrate', e); }
  hist = new History(path.join(app.getPath('userData'), 'logs'));
  createWindow();
});
app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
app.on('window-all-closed', () => { for (const s of sessions.values()) s.end(); app.quit(); });

const S = id => { const s = sessions.get(id); if (!s || s.closed) throw new Error('Not connected'); return s; };
const h = (ch, fn) => ipcMain.handle(ch, async (_e, ...a) => { try { return { ok: true, data: await fn(...a) }; } catch (e) { return { ok: false, error: e.message || String(e) }; } });
const fwdStatuses = (s, sess) => sess.forwardStatus ? (s.forwards || []).map(f => sess.forwardStatus(f.id)) : [];
// Resolve a jump host into an SSH channel socket on srv._sock (one hop). unJump tears down a sock
// that never became a session (e.g. a failed Test).
const withJump = async srv => { if ((!srv.connType || srv.connType === 'ssh') && srv.jumpId && srv.jumpId !== srv.id) {
  const j = withPrompt(store.full(srv.jumpId), srv.jumpId); if (j.jumpId === srv.id) delete j.jumpId; srv._sock = await jumpSock(j, srv.host, srv.port); } return srv; };
// keyboard-interactive prompts that aren't a plain password prompt (OTP, Duo, verification code) are shown in the UI
// ('kbd-prompt' event) and answered with kbd:answer; unanswered prompts time out (lib/core.js answerKbd).
const kbdWait = new Map(); let kbdN = 0;
const askPrompt = (id, q) => new Promise(res => { const reqId = 'k' + (++kbdN) + '-' + Date.now().toString(36); const d = { id, ev: 'kbd-prompt', reqId, ...q };
  kbdWait.set(reqId, res); send('ev', d);
  setTimeout(() => { if (kbdWait.delete(reqId)) { const c = { id, ev: 'kbd-cancel', reqId }; send('ev', c); res(null); } }, (Number(q.timeoutMs) || 120000) + 1000); });
const withPrompt = (srv, id) => { srv.onPrompt = q => askPrompt(id, q); return srv; };
const unJump = srv => { try { if (srv._sock) { srv._sock.destroy(); srv._sock._jumpClient && srv._sock._jumpClient.end(); } } catch {} };

h('servers:list', () => store.list().map(s => ({ ...s, connected: sessions.has(s.id) && !sessions.get(s.id).closed,
  fwdStatus: sessions.has(s.id) ? fwdStatuses(s, sessions.get(s.id)) : [] })));
h('servers:save', s => { const id = store.upsert(s); log(id, 'server-saved', `${s.username ? s.username + '@' : ''}${s.host || s.serialPath || ''}`); return id; });
h('servers:delete', id => { connecting.delete(id); if (sessions.has(id)) sessions.get(id).end(); sessions.delete(id); log(id, 'server-deleted'); store.remove(id); });
h('servers:forwards', (id, fw) => store.setForwards(id, fw));
h('servers:hostkey', (id, fp) => store.setHostKey(id, fp));
h('snippets:list', () => store.snippets());
h('snippets:save', l => store.setSnippets(l));
h('backup:export', () => { log(null, 'backup-export'); return store.exportAll(); });
h('backup:import', (d, mode) => { if (mode === 'replace') { connecting.clear(); for (const s of sessions.values()) s.end(); sessions.clear(); } const n = store.importAll(d, mode); log(null, 'backup-import', `${n} server(s), ${mode}`); return n; });
h('file:save', async (name, text) => { const r = await dialog.showSaveDialog(win, { title: 'Save backup', defaultPath: path.join(app.getPath('documents'), path.basename(String(name))), filters: [{ name: 'Uiable Connect backup', extensions: ['ucbackup'] }] });
  if (r.canceled || !r.filePath) return null; fs.writeFileSync(r.filePath, String(text), { mode: 0o600 }); return r.filePath; });
h('servers:alerts', (id, rules) => store.setAlerts(id, rules));
h('servers:test', async (s) => { // merge saved secrets if editing and fields left blank
  let full = withPrompt(store.withKey({ ...s }), s.id || null); if (s.id) { const saved = store.full(s.id); for (const k of ['password', 'privateKey', 'passphrase', 'sudoPassword']) if (!full[k]) full[k] = saved[k]; }
  try { await withJump(full); return await testConnection(full); } finally { unJump(full); }
});
h('sudo:test', async (s, pw) => { // test sudo on a throwaway connection (merges saved secrets like servers:test)
  let full = withPrompt(store.withKey({ ...s }), s.id || null); if (s.id) { const saved = store.full(s.id); for (const k of ['password', 'privateKey', 'passphrase', 'sudoPassword']) if (!full[k]) full[k] = saved[k]; }
  try { await withJump(full); return await testSudo(full, pw); } finally { unJump(full); }
});
h('servers:dup', id => { const f = store.full(id); delete f.id; delete f.hostKey; f.name = (f.name || f.host || 'server') + ' copy'; return store.upsert(f); });
h('servers:clearhostkey', id => { if (store.tmp && store.tmp.has(id)) { store.tmp.get(id).hostKey = null; return true; } store.clearHostKey(id); return true; });
// parse ~/.ssh/config into saveable server entries (key contents included when readable)
h('servers:importSsh', () => { const f = path.join(app.getPath('home'), '.ssh', 'config'); if (!fs.existsSync(f)) return [];
  const home = app.getPath('home'); return require('./src/sshconfig.js').parseSshConfig(fs.readFileSync(f, 'utf8'), p => fs.readFileSync(p.replace(/^~/, home).replace(/%d/g, home), 'utf8')); });
h('key:pick', async () => { const r = await dialog.showOpenDialog(win, { title: 'Choose private key', properties: ['openFile', 'showHiddenFiles'] });
  if (r.canceled) return null; const p = r.filePaths[0]; return { name: path.basename(p), text: fs.readFileSync(p, 'utf8') }; });
h('serial:list', () => listSerial());
for (const [ch, fn] of Object.entries(require('./lib/uiable-alerts').channels({ get store() { return store; }, session: S }))) h(ch, fn);
for (const [ch, fn] of Object.entries(require('./lib/keys').keyChannels({ get store() { return store; }, S, testConnection, log, withJump, unJump }))) h(ch, fn);

h('conn:connect', id => inflightConnect(connecting, id, async () => {
  const cur = sessions.get(id); if (cur && !cur.closed) return true;
  const srv = await withJump(withPrompt(store.full(id), id));
  const s = makeSession(srv, (ev, d) => { if (ev === 'closed') log(id, 'connection-lost'); send('ev', { id, ev, ...d, ...(ev === 'closed' && s.manual ? { manual: true } : {}) }); });
  try { await s.connect(); } catch (e) { unJump(srv); throw e; }
  // A disconnect (or a connect that finished first) must not be overwritten — that would drop an upload.
  const live = sessions.get(id); if (live && !live.closed) { try { if (live !== s) s.end(); } catch {} return true; }
  if (!connecting.has(id)) { try { s.end(); } catch {} throw new Error('Connection cancelled'); }
  sessions.set(id, s);
  log(id, 'connected', srv.connType === 'serial' ? `${srv.serialPath} @ ${srv.baudRate || 115200}` : srv.connType === 'local' ? 'local shell' : `${srv.username || ''}@${srv.host}:${srv.port}`);
  if (s.startForward) for (const f of srv.forwards || []) if (f.auto) (f.dir === 'remote' && s.startRemote ? s.startRemote(f) : s.startForward(f)).catch(e => send('ev', { id, ev: 'toast', message: e.message }));
  return true;
}));
// quick connect: a temp server held in memory only — it disappears from disk-free store when removed
h('conn:quick', async (v) => { const srv = { id: 'q' + Date.now(), name: v.host, host: String(v.host || '').trim(), port: Number(v.port) || 22, username: String(v.username || 'root').trim(), auth: 'password', connType: 'ssh', quick: true, forwards: [] };
  if (!srv.host) throw new Error('Host is required'); if (v.password) srv.password = v.password;
  store.putTemp(srv);
  try { const s = makeSession(srv, (ev, d) => { if (ev === 'closed') log(srv.id, 'connection-lost'); send('ev', { id: srv.id, ev, ...d, ...(ev === 'closed' && s.manual ? { manual: true } : {}) }); });
    await s.connect(); sessions.set(srv.id, s); log(srv.id, 'connected', `${srv.username}@${srv.host}`); return srv.id; }
  catch (e) { store.rmTemp(srv.id); throw e; } });
h('servers:purgetemp', id => { connecting.delete(id); const s = sessions.get(id); if (s) s.end(); sessions.delete(id); store.rmTemp(id); return true; });
h('conn:disconnect', id => { connecting.delete(id); const s = sessions.get(id); if (s) { s.end(); log(id, 'disconnected'); } sessions.delete(id); });
h('fwd:start', (id, f) => { const sess = S(id); const r = f.dir === 'remote' && sess.startRemote ? sess.startRemote(f) : sess.startForward(f);
  log(id, 'forward-start', `${f.name || f.id} ${f.dir === 'remote' ? `${f.remoteHost || 'server'}:${f.remotePort} -> ${f.localHost || 'this PC'}:${f.localPort}` : `localhost:${f.localPort} -> ${f.remoteHost}:${f.remotePort}`}`); return r; });
h('fwd:stop', (id, fid) => { log(id, 'forward-stop', fid); return S(id).stopForward(fid); });
h('fwd:check', (port) => makeSession({}).checkLocalPort(Number(port)));
h('stats', id => S(id).stats());
h('exec', (id, cmd, timeout) => S(id).exec(String(cmd), { timeout: Math.min(Number(timeout) || 20000, 180000) }));
// Run a command with sudo. Uses the saved sudo password when present; a transient pw may be passed for
// one-off use (never saved). The password reaches sudo's stdin via a file descriptor — see sudoExec.
h('sudo:exec', async (id, cmd, pw) => { log(id, 'exec-sudo', cmd); const srv = store.full(id); return sudoExec(S(id), String(cmd), pw || srv.sudoPassword || srv.password || null, { timeout: 180000 }); });
h('sudo:nopass', id => sudoCanNopass(S(id)));
h('kbd:answer', (reqId, answers) => { const r = kbdWait.get(String(reqId)); if (!r) return false; kbdWait.delete(String(reqId)); r(Array.isArray(answers) ? answers.map(x => String(x ?? '')) : null); return true; });
// ---- secret storage (C4): status, master password, "don't save"
const secretsStatus = () => ({ ...codec.status(), plaintext: store.migrateSecrets(() => false).plaintext });
h('secrets:status', secretsStatus);
h('secrets:setMaster', pw => { codec.setMaster(pw); store.migrateSecrets(codec.needsMigration); return secretsStatus(); });
h('secrets:unlock', pw => { codec.unlock(pw); store.migrateSecrets(codec.needsMigration); return secretsStatus(); });
h('secrets:nosave', () => { codec.setNoSave(); store.plainToMemory(); return secretsStatus(); });
h('notify:permission', () => Notification.isSupported());
h('notify', ({ title, body }) => { if (!Notification.isSupported()) return false;
  const n = new Notification({ title: String(title || 'Uiable Connect'), body: String(body || '') });
  n.on('click', () => { if (win && !win.isDestroyed()) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); } }); n.show(); return true; });
h('uiable:detect', (id, port) => S(id).detectUiable ? S(id).detectUiable(port) : { reachable: false });

// ---- Uiable dashboard: one app window per server, refocused on repeat clicks. The tunnel is confirmed
// serving HTTP before anything loads, so the window never shows a dead page. 'browser' opens externally.
const uiWins = new Map(); let uiBusy = false;
const waitHttp = (port, ms = 5000) => new Promise(res => { const end = Date.now() + ms;
  const once = () => http.get({ host: '127.0.0.1', port, path: '/', timeout: 2000 }, r => { r.resume(); res(true); })
    .on('error', () => { if (Date.now() < end) setTimeout(once, 250); else res(false); }); once(); });
h('uiable:open', async (id, mode, port) => {
  const s = S(id); const srv = store.list().find(x => x.id === id);
  const saved = (srv.forwards || []).find(x => x.id === 'uiable') || {};
  const f = { id: 'uiable', localPort: saved.localPort || 8080, remoteHost: '127.0.0.1', remotePort: Number(port) || saved.remotePort || 8080 };
  await s.startForward(f);
  const url = `http://127.0.0.1:${f.localPort}/`;
  await waitHttp(f.localPort); // warm the tunnel so nothing ever loads an error page
  // embed/tunnel: only ensure the forward — UI loads URL in <webview> (iframe blocked by Uiable X-Frame-Options). browser: system default. else: detach BrowserWindow.
  if (mode === 'embed' || mode === 'tunnel') return url;
  if (mode === 'browser') { openExternalSafe(shell, url); return url; }
  const w0 = uiWins.get(id); if (w0 && !w0.isDestroyed()) { w0.focus(); return url; }
  if (uiBusy) return url; uiBusy = true;
  const w = new BrowserWindow({ width: 1360, height: 860, title: `Uiable · ${srv.name}`, backgroundColor: '#0b0d14', autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, sandbox: true, spellcheck: false } });
  w.webContents.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36');
  uiWins.set(id, w); w.on('closed', () => { if (uiWins.get(id) === w) uiWins.delete(id); });
  w.webContents.setWindowOpenHandler(({ url: u }) => { openExternalSafe(shell, u); return { action: 'deny' }; });
  w.webContents.on('will-navigate', e => { if (!/^https?:\/\//i.test(e.url)) e.preventDefault(); });
  w.webContents.once('did-fail-load', () => { w.close(); openExternalSafe(shell, url);
    send('ev', { id, ev: 'toast', message: 'The dashboard would not load inside the app, so it opened in your browser instead' }); });
  await w.loadURL(url).catch(() => {});
  uiBusy = false; return url;
});

// ---- self-update: Windows portable exe is replaced in place (bat file waits for us to quit, swaps and
// relaunches). macOS downloads the matching dmg to Downloads and reveals it. Other platforms open the page.
h('app:selfupdate', async () => {
  const r = await fetch('https://api.github.com/repos/AlfieeLawrence/uiable-connect/releases/latest', { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Uiable-Connect' }, signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error('Could not reach GitHub'); const j = await r.json();
  const v = String(j.tag_name || '').replace(/^v/, ''); const assets = j.assets || [];
  const dl = async (a, dest) => { const res = await fetch(a.browser_download_url, { headers: { 'User-Agent': 'Uiable-Connect' }, signal: AbortSignal.timeout(300000) });
    if (!res.ok || !res.body) throw new Error('Download failed'); const w = fs.createWriteStream(dest);
    for await (const c of res.body) w.write(c); await new Promise((ok, no) => { w.end(ok); w.on('error', no); }); };
  if (process.platform === 'win32') {
    // Installed (nsis) app: run the new Setup exe so it upgrades in place. Portable: swap the exe next to the old one.
    const portable = !!process.env.PORTABLE_EXECUTABLE_DIR;
    const a = assets.find(x => portable ? /\.exe$/i.test(x.name) && !/setup|nsis/i.test(x.name) : /setup|nsis/i.test(x.name) && /\.exe$/i.test(x.name))
      || assets.find(x => /\.exe$/i.test(x.name));
    if (!a) throw new Error('No Windows download in the latest release');
    // A portable build runs from %TEMP%, so the real exe dir comes from PORTABLE_EXECUTABLE_DIR.
    let dir = process.env.PORTABLE_EXECUTABLE_DIR || path.dirname(process.execPath);
    if (dir.startsWith(app.getPath('temp')) || !fs.existsSync(dir) || (() => { try { fs.accessSync(dir, fs.constants.W_OK); return false; } catch { return true; } })()) dir = path.join(app.getPath('userData'), 'updates');
    fs.mkdirSync(dir, { recursive: true });
    const dest = path.join(dir, a.name); await dl(a, dest);
    const old = process.env.PORTABLE_EXECUTABLE_FILE || ''; // delete the old portable exe after relaunch
    const bat = path.join(app.getPath('temp'), `uc-update-${Date.now()}.bat`);
    fs.writeFileSync(bat, `@echo off\r\ntimeout /t 2 /nobreak >nul\r\nstart "" "${dest}"\r\n${old ? `del "${old}" >nul 2>&1\r\n` : ''}del "%~f0"\r\n`);
    require('child_process').spawn('cmd.exe', ['/c', bat], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    setTimeout(() => app.quit(), 500);
    return { started: true, version: v };
  }
  if (process.platform === 'darwin') {
    const a = assets.find(x => /\.dmg$/i.test(x.name) && (process.arch === 'arm64' ? /arm64/i.test(x.name) : !/arm64/i.test(x.name))) || assets.find(x => /\.dmg$/i.test(x.name));
    if (!a) throw new Error('No macOS download in the latest release');
    const dest = path.join(app.getPath('downloads'), a.name); await dl(a, dest); shell.showItemInFolder(dest);
    return { downloaded: dest, version: v };
  }
  openExternalSafe(shell, j.html_url); return { opened: true, version: v };
});

// update check: latest GitHub release (main process, so the renderer CSP stays tight)
h('app:update', async () => {
  const r = await fetch('https://api.github.com/repos/AlfieeLawrence/uiable-connect/releases/latest', { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Uiable-Connect' }, signal: AbortSignal.timeout(8000) });
  if (!r.ok) return null; const j = await r.json(); return { current: app.getVersion(), latest: String(j.tag_name || '').replace(/^v/, ''), url: j.html_url };
});
const latestUiable = () => require('./lib/uiable-release').latestUiable();
h('uiable:latest', latestUiable);
h('app:version', () => app.getVersion());
h('app:focusWin', () => { if (!win || win.isDestroyed()) return false; if (win.isMinimized()) win.restore(); win.show(); win.focus(); try { win.webContents.focus(); } catch (_) {} return true; });
h('app:info', () => ({ platform: 'desktop', os: process.platform }));
h('app:open', url => { if (/^https:\/\/(github\.com|docs\.docker\.com)\//.test(String(url))) openExternalSafe(shell, url); });
// sandboxed preload can't use the clipboard module, so the renderer asks the main process
ipcMain.handle('clip:read', () => clipboard.readText());
ipcMain.handle('clip:write', (_e, t) => { clipboard.writeText(String(t ?? '')); return true; });
h('history:list', n => hist ? hist.list(Math.min(Number(n) || 300, 2000)) : []);
h('history:clear', () => hist && hist.clear());
h('history:get', () => store.setting('history', true));
h('history:set', v => store.setSetting('history', !!v));
h('shell:open', async (id, sid, c, r, sudo) => { log(id, sudo === 'root' ? 'shell-root' : sudo ? 'shell-sudo' : 'shell'); if (!sudo) return S(id).openShell(sid, c, r);
  const srv = store.full(id); return S(id).openShell(sid, c, r, { sudo: true, root: sudo === 'root', password: srv.sudoPassword || srv.password || null }); });
ipcMain.on('shell:write', (_e, id, sid, d) => sessions.get(id)?.shellWrite(sid, d));
ipcMain.on('shell:resize', (_e, id, sid, c, r) => sessions.get(id)?.shellResize(sid, c, r));
ipcMain.on('shell:close', (_e, id, sid) => sessions.get(id)?.shellClose(sid));
// Files: when the pane's "Use sudo" is on, EVERY op goes through the sudo helpers (never plain SFTP).
// Plain-SFTP permission errors are rewritten to say "tick Use sudo" instead of the raw {35}/SSH_FX text.
const spw = id => { const s = store.full(id); return s.sudoPassword || s.password || null; };
const plain = p => Promise.resolve(p).catch(e => { throw friendlyFsError(e); });
h('fs:home', id => S(id).home());
h('fs:list', async (id, p, sudo) => sudo ? sudoList(S(id), p, spw(id)) : plain(S(id).list(p)));
h('fs:mkdir', async (id, p, sudo) => { if (sudo) { log(id, 'mkdir-sudo', p); return sudoMkdir(S(id), String(p), spw(id)); } return plain(S(id).mkdir(p)); });
h('fs:rename', async (id, a, b, sudo) => { if (sudo) { log(id, 'rename-sudo', `${a} -> ${b}`); return sudoRename(S(id), String(a), String(b), spw(id)); } return plain(S(id).rename(a, b)); });
h('fs:remove', async (id, p, sudo) => { log(id, sudo ? 'remove-sudo' : 'remove', p); return sudo ? sudoRemove(S(id), p, spw(id)) : plain(S(id).remove(p)); });
h('fs:read', async (id, p, sudo) => sudo ? sudoReadText(S(id), p, spw(id)) : plain(S(id).readText(p)));
h('fs:write', async (id, p, t, sudo) => { if (!sudo) return plain(S(id).writeText(p, t)); log(id, 'write-sudo', p); return sudoWriteText(S(id), p, t, spw(id)); });
const copies = new Map(); // cx -> { dead }
h('fs:cancel', (cx, keep) => { const c = copies.get(cx); if (c) { c.dead = true; c.keep = !!keep; } return true; });
// C8: upload/download with cancel (partial deleted, or kept with keep=true) and resume from a kept partial
const newCx = () => 'x' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
async function cancellable(id, s, local, fn) { const cx = newCx(), ab = { dead: false, keep: false }; copies.set(cx, ab);
  const pr = p => send('ev', { id, ev: 'progress', cx, rz: 1, ...p });
  try { return await fn(pr, () => ab.dead); }
  catch (e) { if (e.code !== 'CANCELLED') throw e; if (!ab.keep) await dropPartial(await s.sftp(), e.part, local).catch(() => {});
    throw new Error(ab.keep ? 'Cancelled — the partial file was kept; transfer it again to resume' : 'Cancelled'); }
  finally { copies.delete(cx); } }
// sudo = destination pane's Use sudo, srcSudo = source pane's Use sudo
h('fs:copy', async (id, src, toId, dstDir, cx, sudo, srcSudo) => { const dst = S(toId);
  if (toId === id) { if (sudo || srcSudo) { log(id, 'copy-sudo', `${src} -> ${dstDir}`); return sudoCopySame(S(id), String(src), String(dstDir), spw(id)); }
    const q = x => "'" + String(x).replace(/'/g, `'\\''`) + "'"; const r = await S(id).exec(`cp -r -- ${q(src)} ${q(dstDir)}`); if (r.code) throw friendlyFsError(new Error(r.err || 'copy failed')); return true; }
  log(id, sudo || srcSudo ? 'copy-sudo' : 'copy', `${src} -> ${toId}:${dstDir}`);
  const ab = { dead: false }; if (cx) copies.set(cx, ab);
  try { return await plain(copyAcross(S(id), String(src), dst, String(dstDir), { srcSudo: !!srcSudo, srcPw: srcSudo ? spw(id) : null, dstSudo: !!sudo, dstPw: sudo ? spw(toId) : null },
    pr => send('ev', { id, ev: 'progress', cx, ...pr }), () => ab.dead)); }
  finally { copies.delete(cx); } });
const dlOne = (id, remote, dir, sudo) => { if (sudo) return sudoDownload(S(id), String(remote), String(dir), spw(id), p => send('ev', { id, ev: 'progress', ...p }));
  return cancellable(id, S(id), true, (pr, isDead) => plain(S(id).download(String(remote), String(dir), pr, { isDead }))); };
h('fs:downloadTo', async (id, remote, dir, sudo) => { await dlOne(id, remote, dir, sudo); log(id, sudo ? 'download-sudo' : 'download', remote); return dir; });
h('lfs:home', () => app.getPath('home'));
h('lfs:list', async (dir) => { const es = await fs.promises.readdir(String(dir), { withFileTypes: true });
  return es.map(e => ({ name: e.name, size: 0, mtime: 0, dir: e.isDirectory(), link: e.isSymbolicLink() })).sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name)); });
// ---- utilities: LAN scan for SSH hosts, Wake-on-LAN, TCP ping, docker container list
h('net:scan', async () => { const bases = new Set();
  for (const l of Object.values(os.networkInterfaces())) for (const a of l || []) if (a.family === 'IPv4' && !a.internal) bases.add(a.address.split('.').slice(0, 3).join('.'));
  const ips = []; for (const b of [...bases].slice(0, 3)) for (let n = 1; n < 255; n++) ips.push(`${b}.${n}`);
  const found = []; const probe = ip => new Promise(res => { const s = net.connect({ host: ip, port: 22, timeout: 600 });
    const done = () => { s.destroy(); res(); }; s.once('connect', () => { found.push(ip); done(); }); s.once('error', done); s.once('timeout', done); });
  for (let i = 0; i < ips.length; i += 128) await Promise.all(ips.slice(i, i + 128).map(probe));
  return [...new Set(found)]; });
h('net:wol', id => new Promise((res, rej) => { const s = store.full(id); const mac = String(s.mac || '').replace(/[^0-9a-f]/gi, '');
  if (mac.length !== 12) return rej(new Error('Save a MAC address on this connection first'));
  const buf = Buffer.alloc(102); buf.fill(0xff, 0, 6); const m = Buffer.from(mac, 'hex'); for (let i = 0; i < 16; i++) m.copy(buf, 6 + i * 6);
  const d = require('dgram').createSocket('udp4'); d.bind(() => { d.setBroadcast(true); d.send(buf, 9, '255.255.255.255', e => { d.close(); e ? rej(e) : res(true); }); }); }));
h('net:ping', id => new Promise(r => { const s = store.full(id); if (!s.host) return r(null); const t = Date.now();
  const k = net.connect({ host: s.host, port: Number(s.port) || 22, timeout: 3000 });
  k.once('connect', () => { k.destroy(); r(Date.now() - t); }); k.once('error', () => r(null)); k.once('timeout', () => { k.destroy(); r(null); }); }));
h('docker:ps', async (id, o) => {
  const srv = store.full(id);
  return listDockerPs(S(id), { sudoPw: srv.sudoPassword || srv.password || null, all: !!(o && o.all), preferSudo: !!(o && o.sudo) });
});
h('fs:upload', async (id, locals, dir, sudo) => { const srv = store.full(id); const pw = srv.sudoPassword || srv.password || null; for (const l of locals) { if (sudo) await sudoUploadPath(S(id), l, dir, pw, pr => send('ev', { id, ev: 'progress', ...pr })); else await cancellable(id, S(id), false, (pr, isDead) => plain(S(id).upload(l, dir, pr, { isDead }))); } log(id, sudo ? 'upload-sudo' : 'upload', `${locals.length} item(s) -> ${dir}`); return true; });
h('fs:download', async (id, remotes, sudo) => {
  const r = await dialog.showOpenDialog(win, { title: 'Download to…', properties: ['openDirectory', 'createDirectory'] });
  if (r.canceled) return null;
  for (const p of remotes) await dlOne(id, p, r.filePaths[0], sudo);
  log(id, sudo ? 'download-sudo' : 'download', `${remotes.length} item(s)`); shell.openPath(r.filePaths[0]); return r.filePaths[0];
});
