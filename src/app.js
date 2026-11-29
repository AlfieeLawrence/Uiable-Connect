'use strict';
const $ = (s, r = document) => r.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const el = (html) => { const t = document.createElement('template'); t.innerHTML = html.trim(); return t.content.firstElementChild; };
const fmtB = b => { if (b == null || isNaN(b)) return '–'; const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0; while (b >= 1024 && i < 4) { b /= 1024; i++; } return b.toFixed(i ? 1 : 0) + ' ' + u[i]; };
const fmtUp = s => { if (!s) return '–'; const d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60); return (d ? d + 'd ' : '') + h + 'h ' + m + 'm'; };
const pjoin = (a, b) => (a.endsWith('/') ? a : a + '/') + b;
const pdir = p => p.replace(/\/[^/]+\/?$/, '') || '/';
function toast(msg, err) {
  const t = el(`<div class="toast ${err ? 'err' : ''}" role="status"><span class="toast-msg">${esc(msg)}</span><button type="button" class="toast-x" title="Dismiss" aria-label="Dismiss">✕</button></div>`);
  const kill = () => { clearTimeout(t._timer); t.remove(); };
  t.querySelector('.toast-x').onclick = e => { e.stopPropagation(); kill(); };
  $('#toasts').append(t);
  t._timer = setTimeout(kill, err ? 9000 : 4500);
}
// Raw SFTP permission errors (e.g. iOS "{35}(code: SSH_FX_PERMISSION_DENIED, ...)") -> say what to do instead.
const fsPermMsg = 'Permission denied — this SSH user can\'t access that path. Tick “Use sudo” in Files (needs a sudo password on the connection) and try again.';
const ipcDropped = e => /reply was never sent/i.test(String((e && e.message) || e || ''));
const friendlyErr = e => { const m = String((e && e.message) || e || ''); if (ipcDropped(m)) return 'The app was busy and did not finish talking to the connection — if it is already up, it will show as connected.'; if (/SSH_FX_PERMISSION_DENIED|^\{\d+\}\(code:/.test(m) || (/^permission denied$/i.test(m.trim()))) { try { e.message = fsPermMsg; } catch {} return fsPermMsg; } return m; };
const call = (...a) => uc.call(...a).catch(e => { try { e._toasted = true; } catch {} toast(friendlyErr(e), true); throw e; });
const quietCall = (...a) => uc.call(...a); // no auto-toast — caller shows one message
// A file dropped outside the Files pane must not navigate the page (Electron would load the file and drop pending IPC).
document.addEventListener('dragover', e => e.preventDefault());
document.addEventListener('drop', e => { if (!e.target.closest('.fpane, .files')) e.preventDefault(); });

/** Bring the Electron window forward and focus the first field in a modal (xterm steals focus otherwise). */
function focusModal(m) {
  try { uc.call('app:focusWin').catch(() => {}); } catch (_) {}
  requestAnimationFrame(() => {
    const f = m && m.querySelector('input:not([type=hidden]), select, textarea, button.primary, button');
    if (f && typeof f.focus === 'function') f.focus();
  });
}

// ---------- app state: split view = up to two panes, each a (server, tab) pair
let servers = [], APP = { platform: 'desktop' };
const st = {}; // per-server UI state
const S = id => st[id] ||= { terms: [], activeTerm: null, files: {}, peer: null, sel: new Set(), uiable: null, stats: null };
// Every pane has a stable key (k): terminal tabs belong to a pane, not to the server, so two panes on the same
// server each keep their own tab strip and xterm instances (see TG).
const paneKey = () => 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const mkPane = (srv = null, tab = 'overview') => ({ k: paneKey(), srv, tab });
let panes = [mkPane()];
let focusPane = 0;
try { const p = JSON.parse(localStorage.getItem('uc.panes') || 'null'); if (Array.isArray(p) && p.length) panes = p.slice(0, 2).map(x => ({ k: typeof x.k === 'string' && x.k ? x.k : paneKey(), srv: x.srv || null, tab: x.tab || 'overview' }));
  if (panes.length === 2 && panes[0].k === panes[1].k) panes[1].k = paneKey(); } catch {}
// Terminal state of one pane on one server: { k, terms, activeTerm, activeTermB, termSplit, termFocus, termUseSudo, termRoot, closing, … }
const TG = (u, k) => { const tg = u.tg ||= {}; k = k || 'main'; return tg[k] ||= { k, terms: [], activeTerm: null, activeTermB: null, termSplit: false, termFocus: 'a', termUseSudo: false, termRoot: false }; };
const termGroups = u => Object.values((u && u.tg) || {});
const allTerms = u => termGroups(u).flatMap(g => g.terms);
// the terminal group the focused pane uses for this server (openSrvTab always opens in the focused pane)
const curTG = id => TG(S(id), panes[focusPane] && panes[focusPane].k);
// a closed pane's terminals move into the pane that stays, so no shell is lost
function mergePaneTerms(fromK, toK) {
  if (!fromK || fromK === toK) return;
  for (const u of Object.values(st)) { const g = u.tg && u.tg[fromK]; if (!g) continue; delete u.tg[fromK];
    const t = TG(u, toK); t.terms.push(...g.terms); (t.closing ||= []).push(...(g.closing || []));
    if (!t.activeTerm) t.activeTerm = g.activeTerm; if (!t.activeTermB) t.activeTermB = g.activeTermB;
    if (!t.terms.some(x => x.sid === t.activeTerm)) t.activeTerm = t.terms[0]?.sid || null; }
}
// Files state of one pane on one server (cwd, selection, two-pane peer): same idea as TG
const FSG = (u, k) => { const fp = u.fp ||= {}; k = k || 'main'; return fp[k] ||= { k, f1: {}, f2: {}, peer: null }; };
const fileGroups = u => Object.values((u && u.fp) || {});
const curFS = id => FSG(S(id), panes[focusPane] && panes[focusPane].k);
// focus the pane that owns a terminal group (falls back to the focused pane)
const focusPaneOf = k => { const i = panes.findIndex(p => p.k === k); if (i >= 0) focusPane = i; };
const ON_MOBILE = !!window.UC_MOBILE;
const ON_WEB = !!window.UC_WEB && !ON_MOBILE; // Docker / browser build (server/web/web-bridge.js)
// Narrow browser windows (<= 760px) turn the sidebar into a drawer. The phone app adds its own burger (mobile.js);
// the desktop/web UI gets this one, shown by CSS only at drawer widths.
const WBURGER = ON_MOBILE ? '' : '<button class="sm burger wburger" title="Connections" aria-label="Show connections">☰</button>';
if (!ON_MOBILE) {
  const drawer = v => document.body.classList.toggle('drawer-open', v);
  document.addEventListener('click', e => {
    if (e.target.closest('.wburger')) return drawer(!document.body.classList.contains('drawer-open'));
    if (e.target.closest('#scrim') || (e.target.closest('#side .srv, #side .side-foot button') && matchMedia('(max-width: 760px)').matches)) drawer(false);
  }, true); // capture: the server list re-renders on click, which would detach the target before a bubbling listener runs
}
if (ON_MOBILE) panes = [panes[0]];
const persistPanes = () => localStorage.setItem('uc.panes', JSON.stringify(panes));
const cur = () => panes[focusPane] && panes[focusPane].srv;
const curSrv = () => servers.find(s => s.id === cur());
// "Use sudo" (terminal + Files) is a per-connection-session choice: it is never stored anywhere (only this
// in-memory state) and is switched OFF whenever a connection is opened, reopened or closed — including a
// peer pane in another connection's Files view that points at this server. The saved sudo password stays.
const resetSudo = id => { for (const [k, u] of Object.entries(st)) {
  if (k === id) { u.sudoNopass = false; for (const g of termGroups(u)) { g.termUseSudo = false; g.termRoot = false; } }
  for (const f of fileGroups(u)) { if (k === id) f.f1.useSudo = false; if (f.peer === id) f.f2.useSudo = false; } } };
const anyPane = (id, tab) => panes.some(p => p.srv === id && p.tab === tab);
const isSsh = s => !s || !s.connType || s.connType === 'ssh';
const hasUiableTab = s => {
  if (!s || !isSsh(s)) return false;
  const ui = S(s.id).uiable;
  return !!(ui && (ui.reachable || ui.installed || ui.isUiable || ui.filesVersion));
};
const TABS = s => {
  if (!isSsh(s)) return ['terminal', 'history'];
  const tabs = ['overview', 'terminal', 'files', 'containers', 'forwards', 'health', 'alerts', 'history'];
  if (hasUiableTab(s)) tabs.push('uiable'); // next to History
  return tabs;
};
const connLabel = s => s.connType === 'serial' ? `serial ${esc(s.serialPath)} @ ${s.baudRate || 115200}` : s.connType === 'telnet' ? `telnet ${esc(s.host)}:${s.port}` : `${esc(s.username)}@${esc(s.host)}:${s.port}`;

async function refresh() { servers = await uc.call('servers:list');
  for (const p of panes) { if (p.srv && !servers.find(s => s.id === p.srv)) p.srv = null; const s = servers.find(x => x.id === p.srv); if (s && !TABS(s).includes(p.tab)) p.tab = TABS(s)[0]; }
  if (!panes.some(p => p.srv) && servers[0]) panes[0].srv = servers[0].id;
  renderSide(); renderMain(); }
function renderSide() {
  const host = $('#srvlist');
  host.innerHTML = '';
  if (!servers.length) host.append(UX.empty({ compact: true, ico: 'server', title: 'No connections yet', text: 'Add a server to get started.', actions: [{ label: 'Add connection', primary: true, ico: 'plus', run: () => editServer() }] }));
  // group headers (collapsible); ungrouped connections sit at the top
  const groups = new Map(); for (const s of servers) { const g = s.group || ''; if (!groups.has(g)) groups.set(g, []); groups.get(g).push(s); }
  const names = [...groups.keys()].sort((a, b) => (a === '') - (b === '') || a.localeCompare(b));
  const col = JSON.parse(localStorage.getItem('uc.gcol') || '{}');
  for (const g of names) {
    if (g) { const h = el(`<div class="ghead">${col[g] ? '▸' : '▾'} ${esc(g)} <span class="muted">${groups.get(g).length}</span></div>`);
      h.onclick = () => { col[g] = !col[g]; localStorage.setItem('uc.gcol', JSON.stringify(col)); renderSide(); }; host.append(h);
      if (col[g]) continue; }
    for (const s of groups.get(g)) {
      const lv = UX.level(s);
      const n = el(`<div class="srv ${panes.some(p => p.srv === s.id) ? 'active' : ''} ${s.quick ? 'quick' : ''}" data-id="${esc(s.id)}" role="button" tabindex="0" aria-current="${panes[focusPane] && panes[focusPane].srv === s.id ? 'true' : 'false'}"><span class="dot ${s.connected ? 'on' : ''} lv-${lv}" title="${UX.LV[lv]}" role="img" aria-label="${UX.LV[lv]}"></span><div class="t"><b>${esc(s.name || s.host || s.serialPath)}</b><span class="muted small">${connLabel(s)}</span>${UX.sideLive(s)}</div></div>`);
      n.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); n.click(); } if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) { e.preventDefault(); const r = n.getBoundingClientRect(); srvMenu(r.left + 20, r.bottom, s); } };
      n.onclick = () => { panes[focusPane].srv = s.id; const t = TABS(s); if (!t.includes(panes[focusPane].tab)) panes[focusPane].tab = t[0]; renderSide(); renderMain(); };
      n.oncontextmenu = e => { e.preventDefault(); srvMenu(e.clientX, e.clientY, s); };
      let lp = null; // long-press opens the same menu on touch devices (no right-click)
      n.addEventListener('touchstart', e => { const t = e.touches[0]; lp = setTimeout(() => srvMenu(t.clientX, t.clientY, s), 550); }, { passive: true });
      ['touchend', 'touchmove', 'touchcancel'].forEach(ev => n.addEventListener(ev, () => clearTimeout(lp), { passive: true }));
      host.append(n);
    }
  }
  UX.renderChecklist();
}
function openSrvTab(s, tab) {
  panes[focusPane].srv = s.id; const tabs = TABS(s);
  panes[focusPane].tab = tabs.includes(tab) ? tab : tabs[0];
  renderSide(); renderMain();
}
function srvMenu(x, y, s) {
  const host = s.host || s.serialPath || s.name || '';
  ctxMenu(x, y, [
    s.connected ? ['Disconnect', async () => { S(s.id).userClosed = true; await call(s.quick ? 'servers:purgetemp' : 'conn:disconnect', s.id); refresh(); }]
      : ['Connect', () => connect(s.id)],
    s.connected && isSsh(s) ? ['Open Home', () => openSrvTab(s, 'overview')] : null,
    s.connected ? ['Open Terminal', () => openSrvTab(s, 'terminal')] : null,
    s.connected && isSsh(s) ? ['Open Files', () => openSrvTab(s, 'files')] : null,
    s.connected && isSsh(s) ? ['Open Ports', () => openSrvTab(s, 'forwards')] : null,
    '---',
    s.mac && !s.connected ? ['⚡ Wake on LAN', () => call('net:wol', s.id).then(() => toast('Wake packet sent'))] : null,
    host ? ['Copy host / path', () => clip.write(host).then(() => toast('Copied'))] : null,
    s.username && s.host ? ['Copy user@host', () => clip.write(s.username + '@' + s.host).then(() => toast('Copied'))] : null,
    '---',
    ['Edit', () => editServer(s)],
    ['Duplicate', async () => { await call('servers:dup', s.id); refresh(); }],
    s.hostKey ? ['Forget host key', async () => { await call('servers:clearhostkey', s.id); toast('Host key forgotten — it will be asked again on next connect'); refresh(); }] : null,
    ['Delete…', async () => { if (!await confirmDeleteServer(s)) return; await call(s.quick ? 'servers:purgetemp' : 'servers:delete', s.id); delete st[s.id]; panes.forEach(p => { if (p.srv === s.id) p.srv = null; }); refresh(); }],
  ].filter(x => x != null));
}
// Deleting a connection removes its saved credentials, forwards and alert rules: the name must be typed.
const confirmDeleteServer = s => UX.confirm({ title: `Delete ${s.name || s.host}?`, danger: true, ok: 'Delete connection', typed: s.name || s.host || 'delete',
  body: `<p>This removes the saved connection <b>${esc(s.name || s.host)}</b> from this device, including its saved password, sudo password, port forwards and alert rules. Nothing on the server is changed.</p>` });
// ---------- clipboard (Electron: native clipboard via preload; browser/mobile: navigator.clipboard)
const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
const clip = { read: async () => uc.clip ? uc.clip.read() : navigator.clipboard.readText(), write: async t => uc.clip ? uc.clip.write(t) : navigator.clipboard.writeText(t) };
function ctxMenu(x, y, items) {
  $('#ctx')?.remove(); const m = el('<div id="ctx" class="ctx" role="menu"></div>');
  for (const it of items) {
    if (it == null) continue;
    if (it === '---' || it[0] === '---') { m.append(el('<div class="ctx-sep" role="separator"></div>')); continue; }
    const [label, fn, off] = it;
    const b = el(`<button type="button" ${off ? 'disabled' : ''}>${label}</button>`);
    b.onclick = () => { m.remove(); Promise.resolve(fn && fn()).catch(e => { if (e && e._toasted) return; toast(e.message || 'Clipboard not available', true); }); };
    m.append(b);
  }
  document.body.append(m);
  const pad = 8;
  m.style.left = Math.min(Math.max(pad, x), innerWidth - m.offsetWidth - pad) + 'px';
  m.style.top = Math.min(Math.max(pad, y), innerHeight - m.offsetHeight - pad) + 'px';
  const close = e => { if (e.type === 'keydown' ? e.key === 'Escape' : !m.contains(e.target)) { m.remove(); off(); } };
  const off = () => { document.removeEventListener('pointerdown', close, true); document.removeEventListener('keydown', close, true); };
  setTimeout(() => { document.addEventListener('pointerdown', close, true); document.addEventListener('keydown', close, true); });
}
// Mac: Cmd+C copies, Cmd+V pastes (via the Edit menu's paste role -> native paste event). Win/Linux: Ctrl+Shift+C/V,
// Ctrl+Insert / Shift+Insert. Plain Ctrl+C still sends ^C to the server. Right-click menu everywhere.
// Typed characters: printable keys are sent from keydown using e.key, which already has Shift, Caps Lock and the
// keyboard layout (UK £ " @ # ~, AltGr €) applied. xterm 5.5 handles a-z itself on keydown but defers capitals A-Z
// and Space to the later keypress/input event and leaves them in its hidden textarea. When that second event is
// lost (Windows IME/text suggestions, touch keyboards, anything that eats keypress), Shift/Caps Lock capitals went
// missing, and a later IME keystroke (keyCode 229) re-sent the leftover textarea text. IME composition, dead keys
// and Mac Option characters still go through xterm's own handling.
function termTypedKey(term, e, st) {
  if (e.isComposing || e.keyCode === 229 || e.key === 'Process' || e.key === 'Unidentified') return false; // IME owns it
  if (e.key === 'Dead') { st.dead = true; return false; }
  if (st.dead) { st.dead = false; return false; } // let xterm finish the dead-key sequence (é, ñ ...)
  if (e.metaKey || [...e.key].length !== 1) return false;
  const altGr = !!(e.getModifierState && e.getModifierState('AltGraph')) && !/^[a-z]$/i.test(e.key); // Windows AltGr = Ctrl+Alt
  if ((e.ctrlKey || e.altKey) && !altGr) return false; // Ctrl/Alt combos: xterm builds ^X / ESC x
  e.preventDefault(); term.input(e.key, true); return true;
}
function termClipboard(term, node) {
  const paste = () => clip.read().then(t => t && term.paste(t)); const keySt = { dead: false };
  term.attachCustomKeyEventHandler(e => {
    if (e.type !== 'keydown') return true; const k = e.key.toLowerCase();
    if ((IS_MAC && e.metaKey && k === 'c') || (e.ctrlKey && e.shiftKey && k === 'c') || (e.ctrlKey && k === 'insert')) { const t = term.getSelection(); if (t) clip.write(t).catch(() => {}); e.preventDefault(); return false; }
    if (IS_MAC && e.metaKey && k === 'v') return false; // browser/menu paste event -> xterm handles it once
    if ((e.ctrlKey && e.shiftKey && k === 'v') || (e.shiftKey && k === 'insert')) { e.preventDefault(); paste().catch(() => {}); return false; }
    if (IS_MAC && e.metaKey && k === 'a') { term.selectAll(); return false; }
    if (termTypedKey(term, e, keySt)) return false;
    return true;
  });
  node.addEventListener('contextmenu', e => { e.preventDefault(); const sel = term.getSelection();
    ctxMenu(e.clientX, e.clientY, [['Copy', () => clip.write(sel), !sel], ['Paste', paste], ['Select all', () => term.selectAll()], ['Clear', () => term.clear()]]); });
}

// ---------- alerts: background stats poll for connected SSH servers with enabled rules (every 10 s, app open only)
function onStats(s, x) {
  const u = S(s.id); u.stats = x; u.statsAt = Date.now();
  if (!u.statsSince) u.statsSince = Date.now();
  u.statsHist ||= [];
  const pct = (a, b) => (b ? Math.round(100 * a / b) : null);
  u.statsHist.push({
    t: Date.now(),
    cpu: x.cpu == null ? null : +x.cpu,
    mem: pct(x.memUsed, x.memTotal),
    swap: pct(x.swapUsed, x.swapTotal),
    load: x.load ? +x.load[0] : null,
    gpu: x.gpu && x.gpu.util != null ? +x.gpu.util : null,
    gpuMem: x.gpu ? pct(x.gpu.memUsed, x.gpu.memTotal) : null,
    temp: x.temp == null ? null : +x.temp,
    netRx: x.net && x.net.rx != null ? +x.net.rx : null,
    netTx: x.net && x.net.tx != null ? +x.net.tx : null,
    diskR: x.diskIO && x.diskIO.read != null ? +x.diskIO.read : null,
    diskW: x.diskIO && x.diskIO.write != null ? +x.diskIO.write : null,
  });
  if (u.statsHist.length > 600) u.statsHist = u.statsHist.slice(-600);
  if (UX.liveOn()) UX.refreshSideLive();
  for (const m of evalAlerts(s, x)) raiseAlert(s, m);
}
function sparkline(vals, w = 160, h = 40, stroke = 'var(--accent)') {
  // Use a wide logical width so CSS width:100% scales the whole chart evenly —
  // preserveAspectRatio=none made strokes look thicker/stretched on wide cards.
  const W = Math.max(220, w);
  const H = h;
  const pts = [];
  let min = Infinity, max = -Infinity;
  for (const v of vals) { if (v == null || isNaN(v)) continue; if (v < min) min = v; if (v > max) max = v; }
  if (!isFinite(min)) return `<svg class="spark" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true"></svg>`;
  if (max <= min) max = min + 1;
  vals.forEach((v, i) => {
    if (v == null || isNaN(v)) return;
    const x = 1 + (i / Math.max(1, vals.length - 1)) * (W - 2);
    const y = H - 2 - ((v - min) / (max - min)) * (H - 4);
    pts.push(x.toFixed(1) + ',' + y.toFixed(1));
  });
  if (pts.length < 2) return `<svg class="spark" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true"></svg>`;
  // vector-effect keeps stroke width in screen px so lines don't fatten when the SVG stretches horizontally
  return `<svg class="spark" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true"><polyline fill="none" stroke="${stroke}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" vector-effect="non-scaling-stroke" points="${pts.join(' ')}"/></svg>`;
}
function histStats(vals) {
  const nums = vals.filter(v => v != null && !isNaN(v));
  if (!nums.length) return { min: null, max: null, avg: null, last: null };
  const sum = nums.reduce((a, b) => a + b, 0);
  return { min: Math.min(...nums), max: Math.max(...nums), avg: sum / nums.length, last: nums[nums.length - 1] };
}
setInterval(async () => {
  for (const s of servers) {
    const u = S(s.id); if (!s.connected || !isSsh(s) || u.statsBusy || Date.now() - (u.statsAt || 0) < 9000) continue;
    if (!UX.liveOn() && !rulesFor(s).some(r => r.enabled && r.metric !== 'disconnect')) continue;
    u.statsBusy = true; try { onStats(s, await uc.call('stats', s.id)); } catch {} u.statsBusy = false;
  }
  UX.refreshSideLive();
}, 10000);

// ---------- panes / main layout
// one stats poll per Overview pane; renderMain stops them all before drawing the panes again
const statsTimers = new Set(); function stopStats() { for (const t of statsTimers) clearTimeout(t); statsTimers.clear(); }
function renderMain() {
  stopStats(); const host = $('#panes');
  host.classList.toggle('split', panes.length > 1);
  host.innerHTML = '';
  panes.forEach((p, i) => { const sec = el(`<section class="pane ${i === focusPane ? 'focus' : ''}" data-i="${i}"></section>`); sec.addEventListener('pointerdown', () => { if (focusPane !== i) { focusPane = i; // just move the focus ring: redrawing both panes here would swallow this click
      host.querySelectorAll(':scope > .pane').forEach((x, j) => x.classList.toggle('focus', j === i)); renderSide(); } }); host.append(sec); renderPane(sec, p, i); });
  persistPanes();
}
function renderPane(sec, p, i) {
  const s = servers.find(x => x.id === p.srv);
  if (!s) {
    sec.innerHTML = `<div class="pane-head empty-head">${WBURGER}</div><div class="empty welcome"></div>`;
    $('.empty', sec).append(UX.empty({ ico: 'server', title: servers.length ? 'Pick a connection' : 'Welcome to Uiable Connect', text: servers.length ? 'Choose a server from the list, or add a new one.' : 'Add a server to open a terminal, browse files, manage containers, check health and forward ports. Works with or without Uiable on the server.', actions: [
      { label: 'Add connection', primary: true, ico: 'plus', run: () => editServer() }, { label: 'Quick connect', ico: 'bolt', run: () => quickDialog() },
      !ON_MOBILE ? { label: 'Restore a backup', ico: 'upd', run: () => backupDialog() } : null, { label: 'Take the tour', ico: 'map', run: () => UX.tour(true) }] }));
    return;
  }
  const u = S(s.id), tabs = TABS(s);
  // Phones: the bottom bar keeps 4 sections + More (the current section always stays visible)
  const narrow = matchMedia('(max-width: 760px)').matches;
  let shownTabs = tabs;
  if (narrow && tabs.length > 5) { shownTabs = ['overview', 'terminal', 'files', 'containers'].filter(t => tabs.includes(t)); if (!shownTabs.includes(p.tab)) shownTabs[shownTabs.length - 1] = p.tab; shownTabs = [...shownTabs, '__more']; }
  sec.innerHTML = `<div class="pane-head">${WBURGER}<span class="pdot ${s.connected ? 'on' : ''}"></span><div class="grow" style="min-width:0"><div class="ph-name ellipsis">${esc(s.name || s.host || s.serialPath)}${s.group ? ` <span class="gtag">${esc(s.group)}</span>` : ''}</div><div class="ph-sub ellipsis">${u.lat ? u.lat + ' ms · ' : ''}${connLabel(s)}${s.jumpId ? ' ⇢ via ' + esc(servers.find(j => j.id === s.jumpId)?.name || 'jump host') : ''}${isSsh(s) && s.auth ? ' · ' + esc({ password: 'password', key: 'SSH key', keypass: 'key + password' }[s.auth] || s.auth) : ''}</div></div>
    ${i === 0 ? `<button type="button" class="sm icon-btn ph-cmdk" aria-label="Search and commands (${UX.MOD} K)" title="Search and commands (${UX.MOD} K)">${UX.icon('search')}</button><button type="button" class="sm icon-btn ph-bell" data-bell aria-label="Notifications" aria-haspopup="dialog" aria-expanded="false">${UX.icon('bell')}</button>` : ''}
    ${panes.length > 1 ? '<button class="sm" id="pclose" title="Close this pane" aria-label="Close this pane">✕</button>' : ''}
    ${!ON_MOBILE && panes.length < 2 ? '<button class="sm" id="psplit" title="Show two panes side by side" aria-label="Split view">⿻</button>' : ''}
    <button class="sm" id="edit">Edit</button>${s.connected ? '<button class="sm danger" id="disc">Disconnect</button>' : `${s.mac ? '<button class="sm" id="wake" title="Send a Wake-on-LAN packet">⚡ Wake</button>' : ''}<button class="primary sm" id="conn">Connect</button>`}</div>
    <div class="tabs"><div class="seg" role="tablist" aria-label="Sections">${shownTabs.map(t => { const short = ({ overview:'Home', terminal:'Term', files:'Files', containers:'Docker', forwards:'Ports', health:'Health', alerts:'Alerts', history:'Hist', uiable:'Uiable' }[t] || t);
    const label = (ON_MOBILE || narrow) ? short : (t[0].toUpperCase() + t.slice(1));
    if (t === '__more') return `<button type="button" data-more class="${tabs.includes(p.tab) && !shownTabs.includes(p.tab) ? 'active' : ''}" aria-haspopup="dialog" title="More sections">${UX.icon('more', 'ticon')}<span class="tlab">More</span></button>`;
    const icon = ({
      containers: '<svg class="ticon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3 4 7.5v9L12 21l8-4.5v-9L12 3z"/><path d="M4 7.5 12 12l8-4.5M12 12v9"/></svg>',
      overview: '<svg class="ticon" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 10.5 12 4l8 6.5V20a1 1 0 0 1-1 1h-5v-6H10v6H5a1 1 0 0 1-1-1v-9.5z"/></svg>',
      terminal: '<svg class="ticon" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6.5 10 12 4 17.5M12 18h8"/></svg>',
      files: '<svg class="ticon" viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 7.5V19a1.5 1.5 0 0 0 1.5 1.5h14A1.5 1.5 0 0 0 20.5 19V9.5A1.5 1.5 0 0 0 19 8h-7.2L9.5 5.5H5A1.5 1.5 0 0 0 3.5 7.5z"/></svg>',
      forwards: '<svg class="ticon" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 7h10M17 7l-3-3M17 7l-3 3M17 17H7M7 17l3-3M7 17l3 3"/></svg>',
      health: '<svg class="ticon" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 12h3.5l2-5 3 10 2.5-5H21"/></svg>',
      alerts: '<svg class="ticon" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 17h12l-1.2-2.2a6.2 6.2 0 0 1-1.3-3.7V9a4.5 4.5 0 1 0-9 0v2.1c0 1.3-.45 2.6-1.3 3.7L6 17zm4.2 1.2a2 2 0 0 0 3.6 0"/></svg>',
      history: '<svg class="ticon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3.2 2"/></svg>',
      uiable: '<svg class="ticon" viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="4.5" width="17" height="15" rx="2"/><path d="M7 9.5h10M7 12.5h7"/></svg>',
    }[t] || '');
    return `<button type="button" role="tab" aria-selected="${p.tab === t}" data-t="${t}" class="${p.tab === t ? 'active' : ''}" title="${UX.TAB_LABEL[t] || t}${tabs.indexOf(t) < 9 ? ' (Alt ' + (tabs.indexOf(t) + 1) + ')' : ''}">${icon}<span class="tlab">${label}</span></button>`; }).join('')}</div><span class="spacer"></span><span id="uiPill"></span></div>
    <div class="view" id="view"></div>`;
  $('#edit', sec).onclick = () => editServer(s);
  if ($('#conn', sec)) $('#conn', sec).onclick = () => connect(s.id);
  const wk = $('#wake', sec); if (wk) wk.onclick = () => call('net:wol', s.id).then(() => toast('Wake packet sent — give it a moment, then connect'));
  if ($('#disc', sec)) $('#disc', sec).onclick = async () => { u.userClosed = true; await call(s.quick ? 'servers:purgetemp' : 'conn:disconnect', s.id); allTerms(u).forEach(t => { try { t.term.dispose(); t.node.remove(); } catch {} }); for (const g of termGroups(u)) g.terms = []; u.uiable = null; resetSudo(s.id); refresh(); };
  const ps = $('#psplit', sec); if (ps) ps.onclick = () => { panes.push(mkPane(s.id, 'terminal')); focusPane = panes.length - 1; renderSide(); renderMain(); };
  const pc = $('#pclose', sec); if (pc) pc.onclick = () => { const [gone] = panes.splice(i, 1); if (!panes.length) panes = [mkPane()]; mergePaneTerms(gone && gone.k, panes[0].k); focusPane = Math.max(0, i - 1); renderSide(); renderMain(); };
  sec.querySelectorAll('.tabs button[data-t]').forEach(b => b.onclick = () => { p.tab = b.dataset.t; renderMain(); });
  const more = $('.tabs [data-more]', sec); if (more) more.onclick = async () => { const rest = tabs.filter(t => !shownTabs.includes(t) || t === p.tab);
    const t = await pickList('More sections', rest.map(t => UX.TAB_LABEL[t] || t), rest); if (t) { p.tab = t; renderMain(); } };
  const tl = $('.tabs .seg', sec); if (tl) tl.onkeydown = e => { if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return; const bs = [...tl.querySelectorAll('button')]; const k = bs.indexOf(document.activeElement); if (k < 0) return; e.preventDefault(); bs[(k + (e.key === 'ArrowRight' ? 1 : -1) + bs.length) % bs.length].focus(); };
  const cmdk = $('.ph-cmdk', sec); if (cmdk) cmdk.onclick = () => UX.palette();
  const bell = $('.ph-bell', sec); if (bell) { bell.onclick = () => UX.openBell(bell); UX.badge(); }
  uiPill(sec, s, u);
  UX.onView(s, p.tab);
  ({ overview: vOverview, terminal: vTerminal, files: vFiles, containers: CT.view, forwards: vForwards, health: vHealth, alerts: vAlerts, history: vHistory, uiable: vUiable })[p.tab](s, u, $('#view', sec), sec, p);
}
const notConn = s => `<div class="empty"><div class="ux-empty"><div class="ux-empty-ico">${UX.icon('server')}</div><h3>${esc(s.name || s.host || 'This connection')} is offline</h3><p class="muted">Connect to open the terminal, files, containers and live stats.</p><div class="ux-empty-acts"><button class="primary" data-act="connect" data-id="${s.id}">Connect</button>${s.mac ? `<button class="ghost" data-act="wake" data-id="${s.id}">⚡ Wake on LAN</button>` : ''}</div></div></div>`;

// ---------- host keys: trust on first use. Backends refuse an unknown/changed key before sending any password or key.
const hostKeyErr = e => { const m = /HOSTKEY_(UNKNOWN|CHANGED) (SHA256:\S+)/.exec(e && e.message || ''); return m && { changed: m[1] === 'CHANGED', fp: m[2] }; };
function trustPrompt(s, k) { return new Promise(res => {
  const m = el(`<div class="modal-bg"><div class="modal" style="width:min(560px,100%)"><header><h3 class="grow">${k.changed ? '⚠ Host key changed' : 'Trust this server?'}</h3></header><div class="body">
    ${k.changed ? `<p class="pill err" style="display:block">The host key of <b>${esc(s.host)}</b> is different from the one you trusted before. This happens after a reinstall or a new server at that address, but it can also mean someone is intercepting the connection. Nothing was sent.</p>`
      : `<p>First connection to <b>${esc(s.host)}</b>. Check the fingerprint matches the server (run <code class="mono">ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub</code> on it), then trust it.</p>`}
    <p class="muted small" style="margin-bottom:4px">${k.changed ? 'Previously trusted' : ''}</p>${k.changed ? `<p class="mono small" style="overflow-wrap:anywhere">${esc(s.hostKey || '')}</p><p class="muted small" style="margin-bottom:4px">Now offered</p>` : '<p class="muted small" style="margin-bottom:4px">SHA256 fingerprint</p>'}
    <p class="mono" style="overflow-wrap:anywhere;font-size:14px">${esc(k.fp)}</p></div>
    <footer><span class="spacer"></span><button id="c">Cancel</button><button class="${k.changed ? 'danger' : 'primary'}" id="ok">${k.changed ? 'Trust new key' : 'Trust and connect'}</button></footer></div></div>`);
  document.body.append(m); focusModal(m); m.querySelector('#c').onclick = () => { m.remove(); res(false); }; m.querySelector('#ok').onclick = () => { m.remove(); res(true); }; }); }
async function connect(id) {
  const u = S(id);
  if (u._connecting) return u._connecting; // same in-flight connect: don't start a second handshake
  const s = servers.find(x => x.id === id); const btns = document.querySelectorAll('#conn'); btns.forEach(b => { b.disabled = true; b.textContent = 'Connecting…'; });
  resetSudo(id);
  const afterUp = async () => {
    refresh(); // show connected right away; detection + latency fill in async
    uc.call('net:ping', id).then(ms => { S(id).lat = ms; if (anyPane(id)) renderMain(); }).catch(() => {});
    if (s && isSsh(s)) { S(id).uiable = await uc.call('uiable:detect', id).catch(() => null); if (anyPane(id)) renderMain(); MD.pollAlerts(s); }
  };
  const listedUp = async () => {
    await refresh();
    const now = servers.find(x => x.id === id);
    return !!(now && now.connected);
  };
  u._connecting = (async () => {
    try {
      try { await uc.call('conn:connect', id); }
      catch (e) { const k = hostKeyErr(e); if (k) {
          if (!await trustPrompt(s || {}, k)) { refresh(); return; } await call('servers:hostkey', id, k.fp); await uc.call('conn:connect', id); }
        else if (ipcDropped(e)) {
          // Renderer reloaded, frame gone, or a dropped file navigated the page — the main-process
          // connect (and any upload) may still have finished. Never show this as a connection failure
          // if the session is up.
          if (await listedUp()) { await afterUp(); return; }
          toast('Could not confirm the connection — if it is already up, it will show as connected', true);
          return;
        } else throw e; }
      await afterUp();
    } catch (e) {
      if (ipcDropped(e) && await listedUp()) { await afterUp(); return; }
      toast('Could not connect: ' + friendlyErr(e), true); refresh();
    }
  })().finally(() => { if (u._connecting) delete u._connecting; });
  return u._connecting;
}
function uiPill(sec, s, u) {
  const p = $('#uiPill', sec); if (!p) return;
  if (!s.connected || !isSsh(s)) { p.innerHTML = ''; return; }
  if (!u.uiable) {
    p.innerHTML = '<span class="pill">Checking for Uiable…</span>';
    // Already-connected sessions (e.g. restored panes) never go through connect(), so kick off detect once
    if (!u._uiDetecting) {
      u._uiDetecting = true;
      Promise.resolve(uc.call('uiable:detect', s.id)).then(d => {
        u.uiable = d || { reachable: false }; u._uiDetecting = false;
        if (anyPane(s.id)) renderMain(); MD.pollAlerts(s);
      }).catch(e => {
        console.warn('uiable:detect failed', e);
        u.uiable = { reachable: false }; u._uiDetecting = false;
        if (anyPane(s.id)) renderMain();
      });
    }
    return;
  }
  // One status truth: running / installed-but-down / not installed (never "not found" + "up to date").
  const ui = u.uiable;
  const ver = ui.version ? ' ' + esc(ui.version) : '';
  if (ui.reachable) {
    p.innerHTML = `<span class="pill ok">● Uiable${ver} on :${ui.port}</span> <button class="primary sm" id="openUi"${ON_WEB ? ' title="Show the dashboard in the Uiable tab"' : ''}>Open Uiable dashboard</button> <button class="sm" id="openUiB" title="${ON_WEB ? 'Open the dashboard in a new browser tab' : 'Open in your browser'}">${ON_WEB ? 'New tab ↗' : 'Browser'}</button>`;
  } else if (ui.installed || ui.isUiable || ui.filesVersion) {
    p.innerHTML = `<span class="pill warn">Uiable${ver} installed · not running</span>`;
  } else {
    p.innerHTML = `<span class="pill">Uiable not found on this server · SSH features only</span>`;
  }
  p.insertAdjacentHTML('beforeend', ' <span id="uiInst"></span>'); uiInstallButton(s, u, p);
  if ($('#openUi', p)) {
    // Web: a new window is just another browser tab, so the main button shows the dashboard in the Uiable tab instead.
    $('#openUi', p).onclick = () => { if (ON_WEB) { const pn = panes.find(x => x.srv === s.id) || panes[focusPane]; pn.tab = 'uiable'; renderMain(); } else openUi(s.id, 'window'); };
    $('#openUiB', p).onclick = () => openUi(s.id, 'browser'); }
}
async function openUi(id, mode) { const u = S(id); if (u.uiOpening) return null; u.uiOpening = true;
  try {
    const url = await call('uiable:open', id, mode || 'window', u.uiable && u.uiable.port);
    u.uiableUrl = typeof url === 'string' ? url : (url && url.url) || u.uiableUrl;
    if (mode !== 'embed' && mode !== 'tunnel') toast('Tunnel up: ' + (u.uiableUrl || url));
    if (mode !== 'embed' && mode !== 'tunnel') refresh();
    return u.uiableUrl || url;
  } finally { u.uiOpening = false; } }

/** Uiable dashboard tab: embed via <webview> (iframe blocked by Uiable X-Frame-Options: DENY); detach/window = BrowserWindow; browser = system default. */
async function vUiable(s, u, v) {
  if (!s.connected) { v.innerHTML = notConn(s); return; }
  const ui = u.uiable || {};
  const ver = ui.version ? ' ' + esc(ui.version) : '';
  const bar = (extra = '') => `<div class="uiable-bar row"><b>Uiable dashboard${ver}</b><span class="muted small">${ui.reachable ? 'on :' + esc(ui.port) : (ui.installed || ui.isUiable ? 'installed · not running' : 'not detected')}</span><span class="spacer"></span>${extra}</div>`;
  if (!ui.reachable) {
    v.innerHTML = `<div class="uiable-view">${bar('<button class="sm" id="uiRedetect">Re-check</button>')}<div class="empty"><div><p class="muted">${ui.installed || ui.isUiable || ui.filesVersion ? 'Uiable is installed but not responding. Start it on the server, then Re-check.' : 'Uiable was not found on this server.'}</p></div></div></div>`;
    $('#uiRedetect', v).onclick = async () => { u.uiable = null; u._uiDetecting = false; renderMain(); };
    return;
  }
  // Desktop: <webview> (a top-level guest, so Uiable's X-Frame-Options: DENY can't blank it).
  // Web/Docker: a normal <iframe> of the Connect server's Uiable proxy port, which relaxes framing to this page only.
  const btns = ON_WEB ? `
      <button class="sm" id="uiReload" title="Reload dashboard" aria-label="Reload dashboard">⟳</button>
      <button class="sm primary" id="uiEmbed" title="Load the dashboard in this tab">Open here</button>
      <button class="sm" id="uiBrowser" title="Open the dashboard in a new browser tab">New tab ↗</button>` : `
      <button class="sm" id="uiReload" title="Reload dashboard">⟳</button>
      <button class="sm primary" id="uiEmbed" title="Load dashboard in this tab">Open here</button>
      <button class="sm" id="uiDetach" title="Open in a new Connect window">Detach</button>
      <button class="sm" id="uiWeb" title="Open in an in-app browser window">Open in window</button>
      <button class="sm" id="uiBrowser" title="Open in your default system browser">System browser</button>`;
  const frameEl = ON_WEB
    ? '<iframe class="uiable-frame hidden" id="uiFrame" title="Uiable dashboard" referrerpolicy="same-origin" allow="clipboard-read; clipboard-write"></iframe>'
    : '<webview class="uiable-frame hidden" id="uiFrame" title="Uiable dashboard" allowpopups="false" webpreferences="contextIsolation=yes, sandbox=yes, spellcheck=false"></webview>';
  v.innerHTML = `<div class="uiable-view">${bar(btns)}<div class="uiable-frame-wrap"><div class="uiable-loading muted small" id="uiLoad">Starting tunnel…</div>${frameEl}</div>
    <p class="muted small uiable-note">${ON_WEB ? 'Shown through this Connect server’s SSH tunnel on port <b>' + esc(String((s.forwards || []).find(f => f.id === 'uiable')?.localPort || 8080)) + '</b> (the same one <b>New tab</b> uses). Sign in to Uiable as usual.' : 'In-tab view uses the same SSH port forward as <b>Open Uiable dashboard</b>. Ports → <b>open</b> still uses your system browser.'}</p></div>`;
  const frame = $('#uiFrame', v), loadEl = $('#uiLoad', v);
  // <webview> is a top-level guest (not framed), so Uiable X-Frame-Options: DENY / frame-ancestors 'none' do not blank it.
  const showUrl = (url) => {
    u.uiableUrl = url;
    if (ON_WEB) { // iframe: 'load' fires for the page (or the browser's error page); no did-fail-load, so time out to a hint
      clearTimeout(frame._uiT);
      frame.onload = () => { clearTimeout(frame._uiT); loadEl.classList.add('hidden'); frame.classList.remove('hidden'); };
      frame._uiT = setTimeout(() => { loadEl.classList.remove('hidden'); loadEl.textContent = 'The dashboard is taking a while to load. If it stays blank, use New tab ↗ (port ' + (url.match(/:(\d+)\//) || [, '?'])[1] + ' must be published by the container).'; }, 15000);
      loadEl.classList.remove('hidden'); loadEl.textContent = 'Loading dashboard…';
      if (location.protocol === 'https:' && /^http:/.test(url)) { loadEl.textContent = 'This page is HTTPS but the Uiable tunnel is plain HTTP, so the browser blocks it in-tab. Use New tab ↗.'; return; }
      if (frame.getAttribute('src') !== url) frame.setAttribute('src', url); else frame.src = url;
      return;
    }
    const onFail = (e) => {
      // ignore aborted navigations from reload/src changes
      if (e && (e.errorCode === -3 || e.isMainFrame === false)) return;
      const msg = (e && (e.errorDescription || e.message)) || 'load failed';
      loadEl.classList.remove('hidden');
      loadEl.textContent = 'Dashboard failed to load in-tab (' + msg + '). Try Detach or System browser.';
      frame.classList.add('hidden');
    };
    const onOk = () => { loadEl.classList.add('hidden'); frame.classList.remove('hidden'); };
    if (frame._uiFail) frame.removeEventListener('did-fail-load', frame._uiFail);
    if (frame._uiOk) frame.removeEventListener('did-finish-load', frame._uiOk);
    frame._uiFail = onFail; frame._uiOk = onOk;
    frame.addEventListener('did-fail-load', onFail);
    frame.addEventListener('did-finish-load', onOk);
    loadEl.classList.remove('hidden');
    loadEl.textContent = 'Loading dashboard…';
    frame.classList.remove('hidden');
    if (frame.getAttribute('src') !== url) frame.setAttribute('src', url);
    else if (typeof frame.reload === 'function') frame.reload();
  };
  const embed = async () => {
    loadEl.classList.remove('hidden'); loadEl.textContent = 'Starting tunnel…';
    frame.classList.add('hidden');
    try {
      const url = await openUi(s.id, 'embed');
      if (url) showUrl(url); else loadEl.textContent = 'Could not start tunnel';
    } catch (e) { loadEl.textContent = e.message || String(e); }
  };
  $('#uiReload', v).onclick = () => { if (u.uiableUrl) showUrl(u.uiableUrl); else embed(); };
  $('#uiEmbed', v).onclick = () => embed();
  if ($('#uiDetach', v)) $('#uiDetach', v).onclick = () => openUi(s.id, 'window');
  if ($('#uiWeb', v)) $('#uiWeb', v).onclick = () => openUi(s.id, 'window');
  $('#uiBrowser', v).onclick = () => openUi(s.id, 'browser');
  await embed();
}

// ---------- Overview / stats
function vOverview(s, u, v) {
  if (!s.connected) { v.innerHTML = notConn(s); return; }
  u.metricOpen ||= { cpu: true, mem: true, load: true, gpu: true, net: true, diskio: true, uptime: false, uiable: false, storage: true };
  const METRIC_KEYS = ['cpu', 'mem', 'load', 'net', 'diskio', 'gpu', 'uptime', 'uiable', 'storage'];
  const METRIC_LABELS = { cpu: 'CPU', mem: 'Memory', load: 'Load average', net: 'Network I/O', diskio: 'Disk I/O', gpu: 'GPU', uptime: 'Uptime & host', uiable: 'Uiable', storage: 'Storage' };
  const METRIC_SIZES = ['sm', 'half', 'full'];
  const DEFAULT_SIZES = { cpu: 'half', mem: 'half', load: 'half', net: 'half', diskio: 'half', gpu: 'half', uptime: 'half', uiable: 'full', storage: 'full' };
  const normSize = (s) => METRIC_SIZES.includes(s) ? s : 'half';
  const loadMetricPrefs = () => {
    const base = { order: METRIC_KEYS.slice(), hidden: [], sizes: { ...DEFAULT_SIZES } };
    try {
      const p = JSON.parse(localStorage.getItem('uc.metrics') || 'null');
      if (!p || !Array.isArray(p.order)) return base;
      // Migrate older shape: order (grid) + fullOrder (uiable/storage)
      let order = p.order.filter(k => METRIC_KEYS.includes(k));
      if (Array.isArray(p.fullOrder)) {
        for (const k of p.fullOrder) if (METRIC_KEYS.includes(k) && !order.includes(k)) order.push(k);
      }
      for (const k of METRIC_KEYS) if (!order.includes(k)) order.push(k);
      const hidden = Array.isArray(p.hidden) ? p.hidden.filter(k => METRIC_KEYS.includes(k)) : [];
      const sizes = { ...DEFAULT_SIZES };
      if (p.sizes && typeof p.sizes === 'object') {
        for (const k of METRIC_KEYS) if (p.sizes[k] != null) sizes[k] = normSize(p.sizes[k]);
      } else if (Array.isArray(p.fullOrder)) {
        // pre-size prefs: pinned full-width items stay full
        for (const k of p.fullOrder) if (METRIC_KEYS.includes(k)) sizes[k] = 'full';
      }
      return { order, hidden, sizes };
    } catch { return base; }
  };
  const saveMetricPrefs = (p) => { try { localStorage.setItem('uc.metrics', JSON.stringify({ order: p.order, hidden: p.hidden, sizes: p.sizes })); } catch {} };
  let prefs = loadMetricPrefs();
  const sizeOf = (k) => normSize(prefs.sizes && prefs.sizes[k]);
  const fmtN = (n, d = 0) => n == null || isNaN(n) ? '–' : (+n).toFixed(d);
  const fmtRate = n => n == null || isNaN(n) ? '–' : fmtB(n) + '/s';
  const histBlock = (key, unit, stroke) => {
    const hist = u.statsHist || [];
    const vals = hist.map(h => h[key]);
    const hs = histStats(vals);
    const since = u.statsSince ? fmtUp(Math.max(1, (Date.now() - u.statsSince) / 1000)) : '–';
    const show = (n) => {
      if (n == null || isNaN(n)) return '–';
      if (unit === 'B/s') return fmtRate(n);
      if (unit === '°C') return fmtN(n, 0) + '°C';
      if (unit === '%') return fmtN(n, 0) + '%';
      if (unit === '') return fmtN(n, 2);
      return fmtN(n, 0) + unit;
    };
    const line = (lab, n) => `<span><b class="muted">${lab}</b> ${show(n)}</span>`;
    return `<div class="metric-hist">
      <div class="row small metric-hist-meta"><span class="muted">Session · ${esc(since)} · ${hist.length} sample${hist.length === 1 ? '' : 's'}</span></div>
      <div class="spark-wrap">${sparkline(vals, 220, 44, stroke)}</div>
      <div class="row small metric-hist-stats">${line('Now', hs.last)}${line('Avg', hs.avg)}${line('Min', hs.min)}${line('Max', hs.max)}</div>
    </div>`;
  };
  const wrapCard = (k, body) => {
    const open = u.metricOpen[k] !== false ? 'open' : '';
    const sz = sizeOf(k);
    return `<details class="card metric metric-size-${sz}" data-k="${k}" data-size="${sz}" ${open}>${body}</details>`;
  };
  const sumHead = (titleHtml) => `<summary><span class="metric-drag" title="Drag to reorder" aria-label="Drag to reorder" draggable="false">⋮⋮</span><div class="grow">${titleHtml}</div><span class="metric-chev" aria-hidden="true"></span></summary>`;
  const customizeMetrics = () => {
    prefs = loadMetricPrefs();
    const gpuAvail = !!(u.stats && u.stats.gpu);
    const sizeOpts = (k) => METRIC_SIZES.map(sz => {
      const lab = sz === 'sm' ? 'Small' : sz === 'half' ? 'Half' : 'Full';
      return `<option value="${sz}" ${sizeOf(k) === sz ? 'selected' : ''}>${lab}</option>`;
    }).join('');
    const row = (k) => {
      const checked = !prefs.hidden.includes(k);
      const na = k === 'gpu' && !gpuAvail ? ' <span class="muted small">(not on this host)</span>' : '';
      return `<div class="metric-cust-row" data-k="${k}"><label class="atog"><input type="checkbox" data-vis="${k}" ${checked ? 'checked' : ''}> <span>${esc(METRIC_LABELS[k] || k)}${na}</span></label><select class="metric-size-sel" data-size-for="${k}" title="Card size">${sizeOpts(k)}</select><span class="spacer"></span><button type="button" class="sm" data-up="${k}" title="Move up">↑</button><button type="button" class="sm" data-dn="${k}" title="Move down">↓</button></div>`;
    };
    const m = el(`<div class="modal-bg"><div class="modal" style="width:min(480px,100%)"><header><h3>Customize metrics</h3></header><div class="body">
      <p class="muted small" style="margin:0 0 10px">Drag cards on the overview to rearrange. Untick to hide. Size: <b>Small</b> (¼), <b>Half</b> (½), or <b>Full</b> width.</p>
      <div id="mCustGrid">${prefs.order.map(row).join('')}</div>
    </div><footer><button type="button" class="sm" id="mCustReset">Reset</button><span class="spacer"></span><button type="button" class="sm" id="mCustCancel">Cancel</button><button type="button" class="primary" id="mCustSave">Save</button></footer></div></div>`);
    const host = $('#mCustGrid', m);
    const keys = () => [...host.querySelectorAll('.metric-cust-row')].map(r => r.dataset.k);
    host.querySelectorAll('[data-up]').forEach(b => b.onclick = () => {
      const ks = keys(); const i = ks.indexOf(b.getAttribute('data-up')); if (i <= 0) return;
      const rows = [...host.children]; host.insertBefore(rows[i], rows[i - 1]);
    });
    host.querySelectorAll('[data-dn]').forEach(b => b.onclick = () => {
      const ks = keys(); const i = ks.indexOf(b.getAttribute('data-dn')); if (i < 0 || i >= ks.length - 1) return;
      const rows = [...host.children]; host.insertBefore(rows[i + 1], rows[i]);
    });
    $('#mCustReset', m).onclick = () => {
      prefs = { order: METRIC_KEYS.slice(), hidden: [], sizes: { ...DEFAULT_SIZES } };
      saveMetricPrefs(prefs);
      m.remove(); draw();
    };
    $('#mCustCancel', m).onclick = () => m.remove();
    m.addEventListener('click', e => { if (e.target === m) m.remove(); });
    $('#mCustSave', m).onclick = () => {
      const order = keys();
      const hidden = [];
      m.querySelectorAll('[data-vis]').forEach(inp => { if (!inp.checked) hidden.push(inp.dataset.vis); });
      const sizes = { ...DEFAULT_SIZES };
      m.querySelectorAll('[data-size-for]').forEach(sel => { sizes[sel.dataset.sizeFor] = normSize(sel.value); });
      prefs = { order, hidden, sizes };
      saveMetricPrefs(prefs);
      m.remove(); draw();
    };
    document.body.append(m); focusModal(m);
  };
  const bindMetricUi = () => {
    v.querySelectorAll('details.metric').forEach(d => {
      d.ontoggle = () => { if (!u.metricDragging) u.metricOpen[d.dataset.k] = d.open; };
      const handle = d.querySelector('.metric-drag');
      if (handle) {
        handle.onmousedown = e => { e.preventDefault(); d.draggable = true; };
        handle.onclick = e => { e.preventDefault(); e.stopPropagation(); };
      }
      d.ondragstart = e => {
        if (!d.draggable) { e.preventDefault(); return; }
        u.metricDragging = true;
        e.dataTransfer.setData('text/plain', d.dataset.k);
        e.dataTransfer.effectAllowed = 'move';
        d.classList.add('metric-dragging');
      };
      d.ondragend = () => { u.metricDragging = false; d.draggable = false; d.classList.remove('metric-dragging'); v.querySelectorAll('.metric-drop').forEach(x => x.classList.remove('metric-drop')); };
      d.ondragover = e => {
        e.preventDefault(); e.dataTransfer.dropEffect = 'move';
        d.classList.add('metric-drop');
      };
      d.ondragleave = () => d.classList.remove('metric-drop');
      d.ondrop = e => {
        e.preventDefault(); d.classList.remove('metric-drop');
        const from = e.dataTransfer.getData('text/plain');
        const to = d.dataset.k;
        if (!from || from === to || !METRIC_KEYS.includes(from) || !METRIC_KEYS.includes(to)) return;
        prefs = loadMetricPrefs();
        const order2 = prefs.order.filter(k => k !== from);
        const insertAt = order2.indexOf(to);
        if (insertAt < 0) return;
        order2.splice(insertAt, 0, from);
        prefs.order = order2;
        saveMetricPrefs(prefs);
        u.metricDragging = false;
        draw();
      };
    });
    const cust = v.querySelector('#metricCust');
    if (cust) cust.onclick = () => customizeMetrics();
    MD.bindOverview(v, s, u);
  };
  const draw = () => {
    if (u.metricDragging) return;
    const x = u.stats; if (!x) { if (!v.querySelector('.ux-skel-grid')) v.innerHTML = `<div class="row small metric-toolbar"><span class="muted">Loading live stats…</span></div>${UX.skel.cards(6)}`; return; }
    prefs = loadMetricPrefs();
    const pct = (a, b) => b ? Math.round(100 * a / b) : 0;
    const bar = p => `<div class="bar ${p > 90 ? 'crit' : p > 75 ? 'warn' : ''}"><i style="width:${p}%"></i></div>`;
    const mp = pct(x.memUsed, x.memTotal);
    const sp = pct(x.swapUsed, x.swapTotal);
    const since = u.statsSince ? fmtUp(Math.max(1, (Date.now() - u.statsSince) / 1000)) : '–';
    const cards = {
      cpu: () => wrapCard('cpu', `${sumHead(`<div class="card-title">CPU <span class="muted">${x.cores || '?'} cores${x.temp != null ? ' · ' + Math.round(x.temp) + '°C' : ''}</span></div><div class="stat-big">${x.cpu == null ? '…' : x.cpu.toFixed(1) + '%'}</div>${bar(x.cpu || 0)}`)}${histBlock('cpu', '%', 'var(--accent)')}${x.temp != null ? histBlock('temp', '°C', '#fb7185') : ''}`),
      load: () => wrapCard('load', `${sumHead(`<div class="card-title">Load average</div><div class="stat-big">${x.load ? x.load[0].toFixed(2) : '–'}</div><p class="muted small metric-extra">${x.load ? x.load.map(n => n.toFixed(2)).join(' · ') : '–'} <span class="muted">(1 · 5 · 15 min)</span></p>`)}${histBlock('load', '', '#2dd4bf')}`),
      mem: () => wrapCard('mem', `${sumHead(`<div class="card-title">Memory</div><div class="stat-big">${mp}%</div>${bar(mp)}<p class="muted small metric-extra">${fmtB(x.memUsed)} of ${fmtB(x.memTotal)}${x.swapTotal ? ' · swap ' + fmtB(x.swapUsed) + (sp ? ' · ' + sp + '%' : '') : ''}</p>`)}${histBlock('mem', '%', 'var(--ok)')}${x.swapTotal ? histBlock('swap', '%', 'var(--warn)') : ''}`),
      net: () => wrapCard('net', `${sumHead(`<div class="card-title">Network I/O <span class="muted metric-extra">${esc((x.net && x.net.ifaces || []).slice(0, 2).join(', ') || '')}</span></div><div class="stat-big">${x.net && x.net.rx != null ? fmtRate(x.net.rx) : '…'}</div><p class="muted small metric-extra">↓ ${x.net && x.net.rx != null ? fmtRate(x.net.rx) : '–'} · ↑ ${x.net && x.net.tx != null ? fmtRate(x.net.tx) : '–'}</p>`)}${histBlock('netRx', 'B/s', '#38bdf8')}${histBlock('netTx', 'B/s', '#818cf8')}`),
      diskio: () => wrapCard('diskio', `${sumHead(`<div class="card-title">Disk I/O <span class="muted metric-extra">${esc((x.diskIO && x.diskIO.disks || []).slice(0, 3).join(', ') || '')}</span></div><div class="stat-big">${x.diskIO && x.diskIO.read != null ? fmtRate(x.diskIO.read) : '…'}</div><p class="muted small metric-extra">Read ${x.diskIO && x.diskIO.read != null ? fmtRate(x.diskIO.read) : '–'} · Write ${x.diskIO && x.diskIO.write != null ? fmtRate(x.diskIO.write) : '–'}</p>`)}${histBlock('diskR', 'B/s', '#34d399')}${histBlock('diskW', 'B/s', '#fbbf24')}`),
      gpu: () => x.gpu ? wrapCard('gpu', `${sumHead(`<div class="card-title">GPU <span class="muted ellipsis metric-extra">${esc(x.gpu.name || '')}</span></div><div class="stat-big">${x.gpu.util == null ? '…' : Math.round(x.gpu.util) + '%'}</div>${bar(x.gpu.util || 0)}<p class="muted small metric-extra">${x.gpu.memTotal ? fmtB(x.gpu.memUsed) + ' of ' + fmtB(x.gpu.memTotal) + ' VRAM' : 'VRAM n/a'}${x.gpu.temp != null ? ' · ' + Math.round(x.gpu.temp) + '°C' : ''}${x.gpu.count > 1 ? ' · ' + x.gpu.count + ' GPUs' : ''}</p>`)}${histBlock('gpu', '%', '#a78bfa')}${x.gpu.memTotal ? histBlock('gpuMem', '%', '#c4b5fd') : ''}`) : '',
      uptime: () => wrapCard('uptime', `${sumHead(`<div class="card-title">Uptime & host</div><div class="stat-big">${fmtUp(x.uptime)}</div><p class="muted small ellipsis metric-extra">${esc(x.hostname)} · ${esc(x.os)}</p>`)}<div class="metric-hist"><p class="small muted">Server uptime is from the host, not this app session. Expand the other cards for charts over the time this connection has been open.</p></div>`),
      uiable: () => wrapCard('uiable', `${sumHead(`<div class="card-title">Uiable</div><p class="small" style="margin:4px 0 0">${u.uiable?.reachable ? `Dashboard is running on the server (port ${u.uiable.port}). Use <b>Open Uiable dashboard</b> above.` : (u.uiable?.installed || u.uiable?.isUiable) ? `Uiable ${esc(u.uiable.version || '')} is installed under /opt/uiable but not responding on the server — start it (or use Update) then Open dashboard.`.trim() : 'Not found on this server. Terminal, Files and Forwards still work over plain SSH.'}</p>`)}<div class="metric-hist"><p class="small muted">Uiable status is checked when you open this connection. Use the header button to open or install.</p></div>`),
      storage: () => wrapCard('storage', `${sumHead(`<div class="card-title">Storage</div>${(x.disks || []).slice(0, 2).map(d => { const p = pct(d.used, d.size); return `<div class="metric-extra" style="margin-top:8px"><div class="row small"><span class="mono grow ellipsis">${esc(d.mount)}</span><span class="muted">${p}%</span></div>${bar(p)}</div>`; }).join('') || '<p class="muted small metric-extra" style="margin-top:6px">No disks reported</p>'}`)}<div class="metric-hist">${(x.disks || []).map(d => { const p = pct(d.used, d.size); return `<div style="margin-bottom:12px"><div class="row small"><span class="mono grow ellipsis">${esc(d.mount)}</span><span class="muted">${fmtB(d.used)} / ${fmtB(d.size)} · ${p}%</span></div>${bar(p)}</div>`; }).join('') || '<p class="muted">No disks reported</p>'}</div>`),
    };
    const gridHtml = prefs.order.filter(k => !prefs.hidden.includes(k)).map(k => (cards[k] && cards[k]()) || '').filter(Boolean).join('');
    v.innerHTML = `<div class="row small metric-toolbar"><span class="muted">Metrics while this connection has been open · ${esc(since)}</span><span class="spacer"></span><span class="muted">${(u.statsHist || []).length} samples · click a graph for full detail</span><button type="button" class="sm" id="metricCust" title="Reorder, resize, or hide metrics">Customize</button></div>
    <div class="metric-cols">${gridHtml}</div>`;
    bindMetricUi();
  };
  const tick = async () => { if (!v.isConnected || !anyPane(s.id, 'overview')) return; if (!u.statsBusy) { u.statsBusy = true; try { onStats(s, await uc.call('stats', s.id)); } catch {} u.statsBusy = false; }
    if (v.isConnected && anyPane(s.id, 'overview')) { draw(); const t = setTimeout(() => { statsTimers.delete(t); tick(); }, document.hidden ? 15000 : 3000); statsTimers.add(t); } };
  draw(); tick();
}

// ---------- Terminal (tabs persist while connected; tmux keeps sessions alive on the server)
const THEME_KEY = 'uc.theme';
const APP_THEMES = ['dark', 'light', 'solarized', 'dracula', 'monokai'];
const resolvedTheme = (pref) => {
  const p = pref || localStorage.getItem(THEME_KEY) || 'dark';
  if (p === 'system') return (window.matchMedia && matchMedia('(prefers-color-scheme: light)').matches) ? 'light' : 'dark';
  return APP_THEMES.includes(p) ? p : 'dark';
};
const applyTheme = (pref) => {
  if (pref != null) localStorage.setItem(THEME_KEY, pref);
  const resolved = resolvedTheme();
  document.documentElement.setAttribute('data-theme', resolved);
  // Keep terminal chrome in sync when user hasn't picked a terminal theme explicitly after app theme
  // (terminal select still overrides via uc.ttheme).
  return resolved;
};
try { applyTheme(); } catch (e) { console.error(e); } // never let theme setup abort boot
if (window.matchMedia) {
  try {
    const mq = matchMedia('(prefers-color-scheme: light)');
    const onChange = () => { try { if ((localStorage.getItem(THEME_KEY) || 'dark') === 'system') applyTheme(); } catch (_) {} };
    if (mq.addEventListener) mq.addEventListener('change', onChange);
    else if (mq.addListener) mq.addListener(onChange);
  } catch {}
}
const TERM_THEMES = {
  dark: { background: '#0b0d14', foreground: '#e8eaf2', cursor: '#7c5cff' },
  light: { background: '#fafbfe', foreground: '#1a1c26', cursor: '#5b3df5' },
  solarized: { background: '#002b36', foreground: '#839496', cursor: '#93a1a1' },
  dracula: { background: '#282a36', foreground: '#f8f8f2', cursor: '#bd93f9' },
  monokai: { background: '#272822', foreground: '#f8f8f2', cursor: '#f92672' },
};
const termTheme = () => TERM_THEMES[localStorage.getItem('uc.ttheme') || 'dark'] || TERM_THEMES.dark;
function vTerminal(s, u, v, sec, p) {
  // Each pane has its own terminal tabs (TG): two panes on the same server never share tab strips, xterm
  // nodes, Use sudo or the inner ⇄ Split. Lookups stay inside this pane's view (v).
  const g = TG(u, p && p.k);
  // only the focused pane takes keyboard focus: renderMain redraws both panes, and the last one drawn must not
  // steal the keys from the pane that was just clicked
  const mayFocus = () => !document.querySelector('.modal-bg') && (!p || panes[focusPane] === p);
  if (!s.connected && !(window.RECON && RECON.active(s.id) && allTerms(S(s.id)).length)) { v.innerHTML = notConn(s); return; } // tabs stay visible while auto-reconnecting
  const MAX_TERM_TABS = 12;
  const TERM_TAB_WARN = 10;
  g.termSplit = !!g.termSplit && !ON_MOBILE;
  g.termUseSudo = !!g.termUseSudo; g.termRoot = !!(g.termRoot && g.termUseSudo);
  v.innerHTML = `<div class="termwrap"><div class="row"><div class="seg" id="ttabs"></div><button class="sm" id="newT" title="New tab (Ctrl+T) · max ${MAX_TERM_TABS}">+ Tab</button>${isSsh(s) ? '<button class="sm" id="tmuxT" title="New tab attached to a tmux session on the server — it keeps running if you disconnect">+ tmux</button><button class="sm" id="dockT" title="Open a shell inside a Docker container on the server (stopped ones can be started first)">◫ Docker</button><span class="term-sudo-wrap" id="tsWrap"><label class="row small term-sudo" style="gap:6px;margin:0" title="New tabs open a root shell that keeps your environment (sudo -s), using the saved sudo password. Hover or press ▾ for Use root."><input type="checkbox" id="termSudo"> <span id="tsLbl">Use sudo</span></label><button class="sm ts-more" id="tsMore" type="button" aria-haspopup="true" aria-expanded="false" aria-controls="tsPop" title="More sudo options" aria-label="More sudo options">▾</button><div class="sudo-pop" id="tsPop" role="group" aria-label="Elevation mode"><label class="row small" style="gap:8px;margin:0"><input type="checkbox" id="termRoot"> <span><b>Use root</b><br><span class="muted">Full root login (sudo -i): root’s HOME, PATH and folder</span></span></label></div></span>' : ''}<button class="sm" id="snipB" title="Saved commands">⌘ Scripts</button>${!ON_MOBILE ? '<button class="sm" id="termSplit" title="Show two terminals side by side">⇄ Split</button>' : ''}<span class="spacer"></span><span class="muted small" id="tabHint"></span><button class="sm" id="findB" title="Search in the terminal (Ctrl+F)" aria-label="Search"><svg class="foot-ico" viewBox="0 0 24 24" aria-hidden="true" style="width:1.1em;height:1.1em;stroke:currentColor;fill:none;stroke-width:1.75;stroke-linecap:round;stroke-linejoin:round"><circle cx="11" cy="11" r="6"/><path d="m20 20-3.5-3.5"/></svg></button></div>
    <div class="termhosts ${g.termSplit ? 'split' : ''}" id="ths"><div class="termhost" id="th" data-side="a"></div><div class="termhost ${g.termSplit ? '' : 'hidden'}" id="th2" data-side="b"></div></div>
    <div class="findbar hidden" id="fb"><input id="fbi" placeholder="Find in terminal…"><button class="sm" id="fbp" title="Previous">↑</button><button class="sm" id="fbn" title="Next">↓</button><button class="sm" id="fbx">✕</button></div></div>`;
  const syncAddBtns = () => {
    const total = allTerms(u).length, full = total >= MAX_TERM_TABS; // the limit counts every pane's tabs on this connection
    const hint = $('#tabHint', v);
    if (hint) {
      if (full) hint.textContent = `${total}/${MAX_TERM_TABS} tabs (limit)`;
      else if (total >= TERM_TAB_WARN) hint.textContent = `${total}/${MAX_TERM_TABS} tabs`;
      else hint.textContent = '';
    }
    for (const id of ['newT', 'tmuxT', 'dockT']) {
      const b = $('#' + id, v); if (!b) continue;
      b.disabled = full;
      b.classList.toggle('disabled', full);
      b.title = full ? `Tab limit reached (${MAX_TERM_TABS}) — close one to open another` : b.getAttribute('data-title-base') || b.title;
      if (!b.getAttribute('data-title-base')) b.setAttribute('data-title-base', b.title);
    }
    const sp = $('#termSplit', v); if (sp) sp.classList.toggle('active', !!g.termSplit);
  };
  const draw = () => {
    const a = g.activeTerm, b = g.activeTermB;
    $('#ttabs', v).innerHTML = g.terms.map((t, i) => {
      const on = t.sid === a || (g.termSplit && t.sid === b);
      const mark = g.termSplit ? (t.sid === a ? '·L ' : t.sid === b ? '·R ' : '') : '';
      const lab = t.label || ('Tab ' + (i + 1));
      const sudoMark = t.sudo ? ` <span class="pill ${t.sudo === 'root' ? 'err' : 'ok'} tmode" style="padding:0 5px;font-size:10px">${t.sudo === 'root' ? 'root' : 'sudo'}</span>` : '';
      return `<button class="${on ? 'active' : ''}" data-s="${t.sid}" aria-pressed="${on}">${mark}${esc(lab)}${sudoMark} <span data-x="${t.sid}" class="tclose" role="button" aria-label="Close ${esc(lab)}" title="Close (undo for a few seconds)">✕</span></button>`;
    }).join('');
    $('#ttabs', v).querySelectorAll('button').forEach(btn => btn.onclick = (e) => {
      if (e.target.dataset.x) { closeTermUndo(s, g, e.target.dataset.x); return; }
      const sid = btn.dataset.s;
      if (g.termSplit && g.termFocus === 'b') {
        if (sid === g.activeTerm) { /* swap */ g.activeTerm = g.activeTermB; g.activeTermB = sid; }
        else g.activeTermB = sid;
      } else {
        if (g.termSplit && sid === g.activeTermB) { g.activeTermB = g.activeTerm; g.activeTerm = sid; }
        else g.activeTerm = sid;
      }
      show();
    });
    syncAddBtns();
  };
  const place = (host, sid) => {
    if (!host) return;
    [...host.children].forEach(c => { c.style.display = 'none'; });
    const t = g.terms.find(x => x.sid === sid); if (!t) return;
    if (t.node.parentNode !== host) host.append(t.node);
    t.node.style.display = '';
    requestAnimationFrame(() => { try { t.fit.fit(); } catch {} });
  };
  const show = () => {
    draw();
    const th = $('#th', v), th2 = $('#th2', v);
    if (g.termSplit) {
      th2.classList.remove('hidden');
      if (!g.activeTermB || g.activeTermB === g.activeTerm) {
        const other = g.terms.find(t => t.sid !== g.activeTerm);
        g.activeTermB = other ? other.sid : g.activeTerm;
      }
      place(th, g.activeTerm);
      place(th2, g.activeTermB);
      requestAnimationFrame(() => {
        const ta = g.terms.find(t => t.sid === g.activeTerm);
        const tb = g.terms.find(t => t.sid === g.activeTermB);
        if (ta) try { ta.fit.fit(); } catch {}
        if (tb) try { tb.fit.fit(); } catch {}
        if (mayFocus()) {
          const focus = g.termFocus === 'b' ? tb : ta;
          if (focus) focus.term.focus();
        }
      });
    } else {
      th2.classList.add('hidden');
      // move all nodes under th for single view
      for (const t of g.terms) if (t.node.parentNode !== th) th.append(t.node);
      place(th, g.activeTerm);
      requestAnimationFrame(() => {
        const t = g.terms.find(x => x.sid === g.activeTerm);
        if (t) { try { t.fit.fit(); } catch {} if (mayFocus()) t.term.focus(); }
      });
    }
  };
  { const th = $('#th', v), th2 = $('#th2', v);
    if (th) th.onpointerdown = () => { g.termFocus = 'a'; };
    if (th2) th2.onpointerdown = () => { g.termFocus = 'b'; }; }
  const newT = async (runCmd, label) => {
    if (allTerms(u).length >= MAX_TERM_TABS) {
      toast(`Tab limit is ${MAX_TERM_TABS} — close one to open another`, true);
      syncAddBtns();
      return;
    }
    const sid = 't' + Date.now() + Math.floor(Math.random() * 999); const node = document.createElement('div');
    const term = new Terminal({ fontFamily: 'Consolas, "Cascadia Mono", monospace', fontSize: 14, cursorBlink: true, scrollback: 3000, theme: termTheme() });
    const fit = new FitAddon.FitAddon(); term.loadAddon(fit);
    const search = window.SearchAddon ? new SearchAddon.SearchAddon() : null; if (search) term.loadAddon(search);
    $('#th', v).append(node); term.open(node); fit.fit();
    term.onData(d => uc.send('shell:write', s.id, sid, d));
    termClipboard(term, node);
    term.onResize(({ cols, rows }) => uc.send('shell:resize', s.id, sid, cols, rows));
    const asSudo = !!g.termUseSudo && isSsh(s), mode = asSudo ? (g.termRoot ? 'root' : 'sudo') : null;
    if (asSudo) await ensureSudoForFiles(s.id);
    g.terms.push({ sid, term, fit, search, node, label, sudo: mode || false }); // the sudo/root pill marks the mode
    if (g.termSplit && g.termFocus === 'b') g.activeTermB = sid; else g.activeTerm = sid;
    await call('shell:open', s.id, sid, term.cols, term.rows, mode === 'root' ? 'root' : asSudo || undefined);
    if (runCmd) uc.send('shell:write', s.id, sid, runCmd.replace(/\r?\n/g, '\r') + '\r');
    show();
  };
  // find bar: searches the focused terminal via the search addon
  const fb = $('#fb', v), fbi = $('#fbi', v);
  const curSearch = () => {
    const sid = (g.termSplit && g.termFocus === 'b') ? g.activeTermB : g.activeTerm;
    return g.terms.find(t => t.sid === sid)?.search;
  };
  const find = dir => { const sa = curSearch(); if (sa && fbi.value) dir < 0 ? sa.findPrevious(fbi.value) : sa.findNext(fbi.value); };
  g.search = { open() { fb.classList.remove('hidden'); fbi.focus(); fbi.select(); }, close() { fb.classList.add('hidden'); curSearch()?.clearSelection(); } };
  $('#findB', v).onclick = () => fb.classList.contains('hidden') ? g.search.open() : g.search.close();
  $('#fbx', v).onclick = () => g.search.close();
  $('#fbn', v).onclick = () => find(1); $('#fbp', v).onclick = () => find(-1);
  fbi.oninput = () => find(1); fbi.onkeydown = e => { if (e.key === 'Enter') find(e.shiftKey ? -1 : 1); if (e.key === 'Escape') g.search.close(); };
  $('#newT', v).onclick = () => newT(); g.newT = newT; g.redrawTerms = show;
  // Files → Open in terminal: cd in the focused tab (open one if needed)
  if (g.pendingTermCmd) {
    const cmd = g.pendingTermCmd; delete g.pendingTermCmd;
    (async () => {
      if (!g.terms.length) await newT(cmd);
      else {
        const sid = g.activeTerm || g.terms[0].sid;
        uc.send('shell:write', s.id, sid, cmd.replace(/\r?\n/g, '\r') + '\r');
        show();
        try { g.terms.find(x => x.sid === sid)?.term.focus(); } catch {}
      }
    })();
  }
  // Use sudo (root shell, your environment) / Use root (full root login). Never stored; off after every (re)connect.
  const sudoCb = $('#termSudo', v), rootCb = $('#termRoot', v), tsWrap = $('#tsWrap', v), tsMore = $('#tsMore', v);
  if (sudoCb) {
    const syncMode = () => { sudoCb.checked = !!g.termUseSudo; rootCb.checked = !!g.termRoot;
      tsWrap.dataset.mode = g.termRoot ? 'root' : g.termUseSudo ? 'sudo' : '';
      $('#tsLbl', v).textContent = g.termRoot ? 'Use root' : 'Use sudo'; };
    const popOpen = on => { tsWrap.classList.toggle('open', on); tsMore.setAttribute('aria-expanded', on ? 'true' : 'false'); };
    const enable = async root => { try { await ensureSudoForFiles(s.id); g.termUseSudo = true; g.termRoot = !!root;
        toast(root ? 'New tabs open a full root login (Use root)' : 'New tabs open a root shell with your environment (Use sudo)'); }
      catch (e) { g.termUseSudo = false; g.termRoot = false; toast(e.message || String(e), true); } syncMode(); };
    syncMode();
    sudoCb.onchange = () => { if (sudoCb.checked) enable(false); else { g.termUseSudo = false; g.termRoot = false; syncMode(); } };
    rootCb.onchange = () => { if (rootCb.checked) enable(true); else { g.termRoot = false; syncMode(); toast(g.termUseSudo ? 'Back to Use sudo (your environment)' : 'Use root off'); } popOpen(false); rootCb.blur(); };
    tsMore.onclick = e => { e.stopPropagation(); popOpen(!tsWrap.classList.contains('open')); };
    // touch: long-press the label opens the menu instead of toggling
    let lp = null; const lbl = tsWrap.querySelector('label.term-sudo');
    lbl.addEventListener('pointerdown', e => { if (e.pointerType === 'mouse') return; lp = setTimeout(() => { lp = 'fired'; popOpen(true); }, 500); });
    const lpEnd = () => { if (lp && lp !== 'fired') clearTimeout(lp); };
    lbl.addEventListener('pointerup', lpEnd); lbl.addEventListener('pointercancel', lpEnd); lbl.addEventListener('pointerleave', lpEnd);
    lbl.addEventListener('click', e => { if (lp === 'fired') { e.preventDefault(); lp = null; } }, true);
    tsWrap.addEventListener('keydown', e => { if (e.key === 'Escape') { popOpen(false); tsMore.focus(); } });
    document.addEventListener('pointerdown', function off(e) { if (!document.body.contains(tsWrap)) return document.removeEventListener('pointerdown', off); if (!tsWrap.contains(e.target)) popOpen(false); });
  }
  const tm = $('#tmuxT', v); if (tm) tm.onclick = () => newT('tmux new-session -A -s uiable || tmux new-session -s uiable', 'tmux');
  const dk = $('#dockT', v); if (dk) dk.onclick = async () => {
    // Lists running AND stopped containers (docker ps -a). Row click (or 1–9) opens a shell; Start / Stop / Restart /
    // Resume run in place (Stop and Restart confirm first). Use sudo: docker goes through sudo like the terminal tabs.
    const sudo = !!g.termUseSudo, o = { sudo };
    const c = await pickDocker(s, o);
    if (!c) return;
    if (c.state !== 'running') {
      const verb = c.state === 'paused' ? 'unpause' : 'start', V = verb === 'start' ? 'Start' : 'Resume';
      if (!await UX.confirm({ title: `${V} ${c.name}?`, body: `<p><b>${esc(c.name)}</b> is not running (<span class="mono">${esc(c.status || c.state)}</span>). ${V} it and open a shell inside it?</p>`, ok: `${V} and open shell` })) return;
      toast(`${verb === 'start' ? 'Starting' : 'Resuming'} ${c.name}…`);
      try { await CT.run(s, `${verb} ${c.id}`, { timeout: 60000, sudo }); }
      catch (e) { return toast(`Couldn't ${verb} ${c.name}: ${e.message}`, true); }
      let st = '';
      for (let i = 0; i < 20; i++) { // wait until it is really up (a container can exit straight away)
        st = String(await CT.run(s, `inspect -f '{{.State.Status}}' ${c.id}`, o).catch(() => '')).trim();
        if (st === 'running' || (i > 2 && /^(exited|dead)$/.test(st))) break;
        await new Promise(r => setTimeout(r, 500));
      }
      S(s.id).ctAt = 0;
      if (st !== 'running') return toast(`${c.name} started but isn't running (${st || 'unknown'}). Check its logs in the Containers tab.`, true);
    }
    newT(`docker exec -it ${c.name} bash 2>/dev/null || docker exec -it ${c.name} sh`, '◫ ' + c.name); };
  $('#snipB', v).onclick = () => snippetsDialog(s, g);
  const spb = $('#termSplit', v);
  if (spb) spb.onclick = async () => {
    g.termSplit = !g.termSplit;
    if (g.termSplit) {
      if (g.terms.length < 2) await newT();
      if (!g.activeTermB || g.activeTermB === g.activeTerm) {
        const other = g.terms.find(t => t.sid !== g.activeTerm);
        g.activeTermB = other ? other.sid : g.activeTerm;
      }
      g.termFocus = 'a';
    }
    $('#ths', v).classList.toggle('split', !!g.termSplit);
    show();
  };
  if (g.pendingNewT) { const x = g.pendingNewT; delete g.pendingNewT; newT(x.cmd, x.label); }
  else if (!g.terms.length) newT(); else show();
}
// Closing a terminal tab is undoable: the shell keeps running (output still lands in it) until the toast expires.
function closeTermUndo(s, u, sid) { // u: the pane's terminal group (TG)
  const i = u.terms.findIndex(t => t.sid === sid); if (i < 0) return;
  const t = u.terms[i], lab = t.label || ('Tab ' + (i + 1));
  const redraw = () => { if (anyPane(s.id, 'terminal')) u.redrawTerms?.(); };
  const owner = () => panes.some(p => p.k === u.k && p.srv === s.id && p.tab === 'terminal');
  UX.undoable({ msg: `Closed ${lab}`, srv: s.id, tab: 'terminal', ms: 6000,
    apply: () => { u.terms.splice(i, 1); (u.closing ||= []).push(t); t.node.style.display = 'none';
      if (u.activeTerm === sid) u.activeTerm = u.terms[Math.min(i, u.terms.length - 1)]?.sid;
      if (u.activeTermB === sid) u.activeTermB = u.terms.find(x => x.sid !== u.activeTerm)?.sid || u.activeTerm; redraw(); },
    commit: () => { u.closing = (u.closing || []).filter(x => x !== t); try { t.term.dispose(); t.node.remove(); } catch {} uc.send('shell:close', s.id, sid); },
    revert: () => { u.closing = (u.closing || []).filter(x => x !== t); if (!servers.find(x => x.id === s.id)?.connected) return toast('That connection has closed', true);
      u.terms.splice(Math.min(i, u.terms.length), 0, t); u.activeTerm = sid; if (owner()) redraw(); else { focusPaneOf(u.k); openSrvTab(s, 'terminal'); } } });
}
uc.on(d => {
  const u = S(d.id);
  if (d.ev === 'shell-data') { for (const g of termGroups(u)) { const t = g.terms.find(t => t.sid === d.sid) || (g.closing || []).find(t => t.sid === d.sid); if (t) { t.term.write(d.data); break; } } }
  else if (d.ev === 'shell-exit') { if (d.lost && window.RECON && RECON.active(d.id)) return; // tab kept for auto-reconnect
    for (const g of termGroups(u)) { const i = g.terms.findIndex(t => t.sid === d.sid); if (i < 0) continue;
    g.terms[i].term.dispose(); g.terms[i].node.remove(); g.terms.splice(i, 1);
    if (g.activeTerm === d.sid) g.activeTerm = g.terms.find(t => t.sid !== g.activeTermB)?.sid || g.terms[0]?.sid;
    if (g.activeTermB === d.sid) g.activeTermB = g.terms.find(t => t.sid !== g.activeTerm)?.sid || g.terms[0]?.sid;
    if (panes.some(p => p.k === g.k && p.srv === d.id && p.tab === 'terminal')) g.redrawTerms?.(); } }
  else if (d.ev === 'closed') { resetSudo(d.id); const s = servers.find(x => x.id === d.id); const r = s && rulesFor(s).find(x => x.metric === 'disconnect');
    if (window.RECON && RECON.lost(s, u, d)) { if (r?.enabled) raiseAlert(s, 'Disconnected unexpectedly — reconnecting'); u.statsHist = []; u.statsSince = null; u.stats = null; refresh(); return; }
    if (s && !u.userClosed && !(d && d.manual) && r?.enabled) raiseAlert(s, 'Disconnected unexpectedly'); else toast('Connection closed', !u.userClosed && !(d && d.manual)); u.userClosed = false; for (const g of termGroups(u)) g.terms = []; u.statsHist = []; u.statsSince = null; u.stats = null;
    if (s && s.quick) uc.call('servers:purgetemp', d.id).catch(() => {});
    refresh(); }
  else if (d.ev === 'progress') { let p = $('#prog'); if (!p) { p = el('<div id="prog" class="pill prog"></div>'); document.body.append(p); }
    if (p._ask && p._cx === d.cx) return; // the cancel question is showing for this transfer
    p._cx = d.cx; p._ask = false;
    p.innerHTML = `<span>${esc(d.name)} ${d.tot ? Math.round(100 * d.t / d.tot) + '%' : fmtB(d.t)}${d.from ? ` <span class="muted">· resumed at ${fmtB(d.from)}</span>` : ''}</span><i class="pbar"><b style="width:${d.tot ? Math.round(100 * d.t / d.tot) : 0}%"></b></i>${d.cx ? '<b class="pcx" title="Cancel" role="button" tabindex="0">✕</b>' : ''}`;
    const x = p.querySelector('.pcx'); if (x) x.onclick = () => { if (!d.rz) { uc.call('fs:cancel', d.cx).catch(() => {}); p.remove(); return; }
      // C8: resumable transfers ask whether to keep the partial file
      p._ask = true; clearTimeout(p._t); p.innerHTML = `<span>Cancel ${esc(d.name)}?</span><button class="sm" data-k="0">Delete partial file</button><button class="sm" data-k="1">Keep to resume</button><button class="sm" data-k="n">Continue</button>`;
      p.querySelectorAll('button').forEach(b => b.onclick = () => { if (b.dataset.k === 'n') { p._ask = false; p._t = setTimeout(() => p.remove(), 4000); return; } uc.call('fs:cancel', d.cx, b.dataset.k === '1').catch(() => {}); p.remove(); }); };
    clearTimeout(p._t); p._t = setTimeout(() => { if (!p._ask) p.remove(); }, 1500); }
  else if (d.ev === 'toast') toast(d.message, true);
});
window.addEventListener('resize', () => { for (const p of panes) { if (p.tab !== 'terminal' || !p.srv) continue; const g = TG(S(p.srv), p.k); const fitSid = sid => { const t = g.terms.find(x => x.sid === sid); if (t) try { t.fit.fit(); } catch {} }; fitSid(g.activeTerm); if (g.termSplit) fitSid(g.activeTermB); } });

// ---------- Open a files path in the Terminal tab (cd)
function openInTerminal(srvId, dir) {
  if (!dir) return;
  const s = servers.find(x => x.id === srvId);
  if (!s || !s.connected) { toast('Not connected', true); return; }
  const u = curTG(srvId); // the focused pane's tabs: openSrvTab opens the terminal there
  // JSON.stringify → double-quoted path safe for bash/zsh/sh
  u.pendingTermCmd = 'cd ' + JSON.stringify(String(dir));
  openSrvTab(s, 'terminal');
}

// ---------- Files context menu (right-click / long-press)
function fileMenu(x, y, srvId, F, f, p, isLocal, load) {
  const name = f ? f.name : (p || '').split('/').pop();
  const paths = F.sel.size ? [...F.sel] : (p ? [p] : []);
  const many = paths.length > 1;
  const items = [];
  if (f && (f.dir || (f.link && !f.size))) {
    items.push(['Open folder', () => { F.cwd = p; load(); }]);
  } else if (f && !isLocal) {
    items.push(['Open / edit', () => editFile(srvId, p, F.useSudo)]);
  }
  // Folder (or list background = cwd) → cd into it; file → cd to parent
  if (!isLocal && p) {
    const isDir = !f || !!(f.dir || (f.link && !f.size));
    const termDir = isDir ? p : (pdir(p) || '/');
    items.push(['Open in terminal', () => openInTerminal(srvId, termDir)]);
  }
  if (paths.length && !isLocal) {
    items.push(['Download', async () => { if (F.useSudo) await ensureSudoForFiles(srvId); const d = await call('fs:download', srvId, paths, F.useSudo || undefined); if (d) toast('Downloaded to ' + d); }]);
  }
  items.push('---');
  if (name) items.push(['Copy name', () => clip.write(name).then(() => toast('Copied name'))]);
  if (p) items.push(['Copy path', () => clip.write(p).then(() => toast('Copied path'))]);
  if (many) items.push(['Copy paths', () => clip.write(paths.join('\n')).then(() => toast('Copied ' + paths.length + ' paths'))]);
  items.push('---');
  if (!isLocal && paths.length === 1) {
    items.push(['Rename…', async () => {
      const n = await prompt2('Rename to', name); if (!n) return;
      if (F.useSudo) await ensureSudoForFiles(srvId);
      await call('fs:rename', srvId, p, pjoin(pdir(p), n), F.useSudo || undefined); load();
    }]);
  }
  if (!isLocal && paths.length) {
    items.push(['Delete', async () => {
      if (!await confirmDeleteFiles(paths)) return;
      try {
        if (F.useSudo && !isLocal) await ensureSudoForFiles(srvId);
        for (const q of paths) await quietCall('fs:remove', srvId, q, F.useSudo || undefined);
        load();
      } catch (e) {
        try { e._toasted = true; } catch {}
        toast(e.message || String(e), true);
        load();
      }
    }]);
  }
  if (!isLocal) {
    items.push('---');
    items.push(['New folder…', () => newFolder(srvId, F, load)]);
    items.push(['New file…', () => newFile(srvId, F, load)]);
  }
  items.push(['Refresh', () => load()]);
  ctxMenu(x, y, items.filter(x => x != null));
}
const confirmDeleteFiles = paths => UX.confirm({ title: `Delete ${paths.length === 1 ? '“' + paths[0].split('/').pop() + '”' : paths.length + ' items'}?`, danger: true, ok: 'Delete permanently', typed: 'delete',
  body: `<p>Folders are deleted with everything inside. There is no recycle bin on the server.</p><ul class="mono small del-list">${paths.slice(0, 6).map(p => `<li>${esc(p)}</li>`).join('')}${paths.length > 6 ? `<li class="muted">…and ${paths.length - 6} more</li>` : ''}</ul>` });
function bindLongPress(node, fn) {
  let lp = null;
  node.addEventListener('touchstart', e => { const t = e.touches[0]; lp = setTimeout(() => fn(t.clientX, t.clientY), 550); }, { passive: true });
  ['touchend', 'touchmove', 'touchcancel'].forEach(ev => node.addEventListener(ev, () => clearTimeout(lp), { passive: true }));
}

// ---------- Files (SFTP): one pane per server — open a second pane to drag files between servers
function fpane(srvId, F, onOther) {
  // F = per-pane state { cwd, sel }. Returns { node, load }. Rows are draggable onto the sibling pane.
  F.sel ||= new Set(); F.useSudo = !!F.useSudo; const isLocal = srvId === '__local';
  const node = el(`<div class="fpane"><div class="fhead"><button class="sm" data-r="up" title="Up one folder">↑</button><div class="crumbs grow" data-r="crumbs"></div><button class="sm" data-r="rf" title="Refresh">⟳</button></div>
    <div class="fhead2" data-r="tools"><button class="sm" data-r="mk" title="New folder">+ Folder</button><button class="sm" data-r="nf" title="New file">+ File</button><label class="row small" style="gap:6px;margin:0" title="Browse, view, upload and copy as root using the saved sudo password"><input type="checkbox" data-r="sudo"> Use sudo</label><span class="spacer"></span><button class="sm" data-r="dl" title="Download selected">Download</button><button class="sm" data-r="rn" title="Rename selected">Rename</button><button class="sm danger" data-r="rm" title="Delete selected">Delete</button></div>
    <div class="scroll flist"><table class="list"><tbody data-r="fl"></tbody></table></div></div>`);
  let items = [];
  const q = r => node.querySelector(`[data-r="${r}"]`);
  const load = async () => {
    if (!items.length) q('fl').innerHTML = UX.skel.rows(7, 3);
    try {
      if (!F.cwd) F.cwd = isLocal ? await uc.call('lfs:home') : await uc.call('fs:home', srvId);
      if (!isLocal && F.useSudo) await ensureSudoForFiles(srvId);
      items = isLocal ? await uc.call('lfs:list', F.cwd) : await uc.call('fs:list', srvId, F.cwd, F.useSudo || undefined);
    } catch (e) { toast(e.message, true); items = []; F.err = e.message; F.cwd ||= '/'; }
    F.sel.clear(); const parts = F.cwd.split('/').filter(Boolean);
    q('crumbs').innerHTML = `<a data-p="/">/</a>` + parts.map((p, i) => `<a data-p="/${parts.slice(0, i + 1).join('/')}">${esc(p)}</a><span class="muted">/</span>`).join('');
    q('crumbs').querySelectorAll('a').forEach(a => a.onclick = () => { F.cwd = a.dataset.p; load(); });
    q('fl').innerHTML = items.map((f, i) => `<tr data-i="${i}" draggable="true"><td>${f.dir ? '📁' : f.link ? '🔗' : '📄'} ${esc(f.name)}</td><td class="right muted">${f.dir ? '' : fmtB(f.size)}</td><td class="muted small">${new Date(f.mtime).toLocaleString('en-GB')}</td></tr>`).join('') || '<tr class="fempty"><td colspan=3></td></tr>';
    const fe = q('fl').querySelector('.fempty td');
    if (fe) { const err = F.err; F.err = null; fe.append(UX.empty({ compact: true, ico: 'files', title: err ? 'Can\'t open this folder' : 'This folder is empty', text: err ? esc(err) : isLocal ? 'Drop files from the other pane to copy them here.' : 'Drop files here to upload, or create something new.', actions: isLocal ? [{ label: 'Up one folder', run: () => { F.cwd = pdir(F.cwd); load(); } }] : [
      err && !F.useSudo ? { label: 'Use sudo', primary: true, run: () => { F.useSudo = true; const cb = q('sudo'); if (cb) cb.checked = true; load(); } } : { label: 'New file', primary: true, ico: 'plus', run: () => newFile(srvId, F, load) },
      { label: 'New folder', run: () => newFolder(srvId, F, load) }, { label: 'Up one folder', run: () => { F.cwd = pdir(F.cwd); load(); } }] })); }
    q('fl').querySelectorAll('tr[data-i]').forEach(r => {
      const f = items[r.dataset.i], p = pjoin(F.cwd, f.name);
      r.onclick = e => { if (!e.ctrlKey && !e.shiftKey) { F.sel.clear(); q('fl').querySelectorAll('tr').forEach(x => x.classList.remove('sel')); } F.sel.has(p) ? F.sel.delete(p) : F.sel.add(p); r.classList.toggle('sel', F.sel.has(p)); };
      r.ondblclick = () => f.dir || f.link && !f.size ? (F.cwd = p, load()) : isLocal ? null : editFile(srvId, p, F.useSudo);
      r.ondragstart = e => { e.dataTransfer.setData('application/x-uc-row', JSON.stringify({ srv: srvId, path: p, dir: f.dir, local: isLocal, sudo: !isLocal && !!F.useSudo })); e.dataTransfer.effectAllowed = 'copy'; };
      const openFileCtx = (cx, cy) => {
        if (!F.sel.has(p)) { F.sel.clear(); q('fl').querySelectorAll('tr').forEach(x => x.classList.remove('sel')); F.sel.add(p); r.classList.add('sel'); }
        fileMenu(cx, cy, srvId, F, f, p, isLocal, load);
      };
      r.oncontextmenu = e => { e.preventDefault(); openFileCtx(e.clientX, e.clientY); };
      bindLongPress(r, openFileCtx);
    });
  };
  q('up').onclick = () => { F.cwd = pdir(F.cwd); load(); }; q('rf').onclick = load;
  const sudoCb = q('sudo'); if (sudoCb) { sudoCb.checked = !!F.useSudo; sudoCb.onchange = () => { F.useSudo = !!sudoCb.checked; load(); }; }
  if (isLocal) q('tools').style.display = 'none';
  q('mk').onclick = () => newFolder(srvId, F, load);
  q('nf').onclick = () => newFile(srvId, F, load);
  q('rn').onclick = async () => { const [p] = F.sel; if (!p) return toast('Select something first', true); const n = await prompt2('Rename to', p.split('/').pop()); if (n) { if (F.useSudo) await ensureSudoForFiles(srvId); await call('fs:rename', srvId, p, pjoin(pdir(p), n), F.useSudo || undefined); load(); } };
  q('rm').onclick = async () => {
    if (!F.sel.size) return toast('Select something first', true);
    const paths = [...F.sel];
    if (!await confirmDeleteFiles(paths)) return;
    try {
      if (F.useSudo && !isLocal) await ensureSudoForFiles(srvId);
      for (const p of paths) await quietCall('fs:remove', srvId, p, F.useSudo || undefined);
      load();
    } catch (e) {
      toast(e.message || String(e), true);
      try { e._toasted = true; } catch {}
      load();
    }
  };
  q('dl').onclick = async () => { if (!F.sel.size) return toast('Select something first', true); if (F.useSudo && !isLocal) await ensureSudoForFiles(srvId); const d = await call('fs:download', srvId, [...F.sel], F.useSudo || undefined); if (d) toast('Downloaded to ' + d); };
  const flist = node.querySelector('.flist');
  if (flist) {
    flist.oncontextmenu = e => {
      if (e.target.closest('tr[data-i]')) return;
      e.preventDefault();
      fileMenu(e.clientX, e.clientY, srvId, F, null, F.cwd, isLocal, load);
    };
    bindLongPress(flist, (cx, cy) => fileMenu(cx, cy, srvId, F, null, F.cwd, isLocal, load));
  }
  // drop target: rows from the other pane (server->server copy) or OS files (upload)
  let dragN = 0; const drop = el('<div class="drop hidden">Drop here</div>'); node.append(drop);
  node.ondragenter = e => { e.preventDefault(); dragN++; drop.classList.remove('hidden'); };
  node.ondragleave = () => { if (--dragN <= 0) { dragN = 0; drop.classList.add('hidden'); } };
  node.ondragover = e => e.preventDefault();
  node.ondrop = async e => {
    e.preventDefault(); dragN = 0; drop.classList.add('hidden');
    const row = e.dataTransfer.getData('application/x-uc-row');
    if (row) { const r = JSON.parse(row); if (r.srv === srvId && pdir(r.path) === F.cwd) return;
      try {
        if (F.useSudo && !isLocal) await ensureSudoForFiles(srvId);
        if (r.sudo && !r.local) await ensureSudoForFiles(r.srv); // source pane has Use sudo on
        if (r.local) await call('fs:upload', srvId, [r.path], F.cwd, F.useSudo || undefined); // local file -> remote pane
        else if (isLocal) await call('fs:downloadTo', r.srv, r.path, F.cwd, r.sudo || undefined); // remote file -> this device
        else { const cx = 'c' + Date.now().toString(36); await call('fs:copy', r.srv, r.path, srvId, F.cwd, cx, (!isLocal && F.useSudo) || undefined, r.sudo || undefined); } // server -> server (dest sudo, source sudo)
        toast('Copied');
      } catch {} load(); onOther && onOther(); return; }
    const paths = [...e.dataTransfer.files].map(f => uc.pathFor(f)).filter(Boolean);
    if (!paths.length) return;
    if (F.useSudo && !isLocal) await ensureSudoForFiles(srvId);
    await call('fs:upload', srvId, paths, F.cwd, F.useSudo || undefined); toast(`Uploaded ${paths.length} item(s)`); load();
  };
  return { node, load };
}
async function vFiles(s, u, v, sec, p) {
  const fg = FSG(u, p && p.k); // per pane: two panes on one server browse independently
  if (!s.connected) { v.innerHTML = notConn(s); return; }
  const peers = servers.filter(x => x.connected && isSsh(x));
  if (APP.platform === 'desktop') peers.push({ id: '__local', name: 'This device', connType: 'ssh', connected: true });
  if (fg.peer && !peers.find(x => x.id === fg.peer)) fg.peer = null;
  v.innerHTML = `<div class="files"><div class="fbar"><b>Files</b><span class="spacer"></span>
    ${fg.peer ? `<select id="peerSel">${peers.map(x => `<option value="${x.id}" ${x.id === fg.peer ? 'selected' : ''}>${esc(x.name || x.host)}</option>`).join('')}</select>` : ''}
    <button class="sm" id="twoP">${fg.peer ? 'Single pane' : '⇄ Two panes'}</button></div><div class="fcols ${fg.peer ? 'two' : ''}" id="fcols"></div></div>`;
  const cols = $('#fcols', v);
  const a = fpane(s.id, fg.f1, () => b && b.load()); cols.append(a.node); a.load();
  let b = null;
  if (fg.peer) { b = fpane(fg.peer, fg.f2, () => a.load()); cols.append(b.node); b.load(); }
  $('#twoP', v).onclick = () => { if (fg.peer) { fg.peer = null; } else { fg.peer = peers.find(x => x.id !== s.id)?.id || s.id; } vFiles(s, u, v, sec, p); };
  const ps = $('#peerSel', v); if (ps) ps.onchange = () => { fg.peer = ps.value; fg.f2 = {}; vFiles(s, u, v, sec, p); };
}
// ---------- global shortcuts: Ctrl+T/W/1-9/F for terminals in the focused pane
document.addEventListener('keydown', e => {
  if (!e.ctrlKey || e.target.closest('input,textarea,select,[contenteditable="true"],.xterm')) return;
  const p = panes[focusPane]; if (!p || p.tab !== 'terminal') { if (e.key === 'f' || e.key === 'F') { if (p && p.tab === 'terminal') { e.preventDefault(); } } return; }
  if (!p.srv) return; const u = TG(S(p.srv), p.k); const k = e.key.toLowerCase();
  if (k === 't') { e.preventDefault(); u.newT && u.newT(); }
  else if (k === 'w') { e.preventDefault(); const s = servers.find(x => x.id === p.srv); if (u.activeTerm && s) closeTermUndo(s, u, u.activeTerm); }
  else if (k === 'f') { e.preventDefault(); u.search && u.search.open(); }
  else if (/^[1-9]$/.test(e.key)) { const i = +e.key - 1; if (u.terms[i]) { e.preventDefault(); u.activeTerm = u.terms[i].sid; u.redrawTerms && u.redrawTerms(); } }
});
function pickList(title, labels, vals) { return new Promise(res => { // chooser: click a row -> vals[i]; shows EVERY option
  let sec = null; // optional { section } on a label starts a titled group; { tag } adds a right-hand action hint
  const rows = labels.map((l, i) => {
    const main = typeof l === 'string' ? l : (l.main || String(l));
    const sub = typeof l === 'object' && l.sub ? `<div class="pip-sub">${esc(l.sub)}</div>` : '';
    const head = typeof l === 'object' && l.section && l.section !== sec ? `<div class="pick-sec" role="presentation">${esc(sec = l.section)}</div>` : '';
    const tag = typeof l === 'object' && l.tag ? `<span class="pip-tag">${esc(l.tag)}</span>` : '';
    return `${head}<div class="pickrow" data-i="${i}" role="button" tabindex="0"><span class="pip">${i + 1}</span><div class="grow" style="min-width:0"><div class="pip-host">${esc(main)}</div>${sub}</div>${tag}</div>`;
  }).join('');
  const m = el(`<div class="modal-bg"><div class="modal" style="width:min(440px,100%)"><header><h3>${esc(title)}</h3></header><div class="body picklist-body">${rows || '<p class="muted" style="padding:12px 16px">Nothing to pick</p>'}</div><footer><span class="spacer"></span><button id="c">Cancel</button></footer></div></div>`);
  const done = v => { document.removeEventListener('keydown', onKey); m.remove(); res(v); };
  const choose = i => done(vals[i]);
  const onKey = e => {
    if (!document.body.contains(m)) return;
    if ([...document.querySelectorAll('.modal-bg')].pop() !== m) return;
    if (e.key === 'Escape') { e.preventDefault(); done(null); return; }
    if (/^[1-9]$/.test(e.key) && !e.altKey && !e.ctrlKey && !e.metaKey && vals[+e.key - 1] !== undefined) { e.preventDefault(); choose(+e.key - 1); }
  };
  document.body.append(m); focusModal(m);
  document.addEventListener('keydown', onKey);
  m.querySelector('#c').onclick = () => done(null);
  m.querySelectorAll('.pickrow').forEach(r => {
    r.onclick = () => choose(+r.dataset.i);
    r.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); choose(+r.dataset.i); } };
  });
}); }

// Terminal Docker control: a pick list that can start / stop / restart / resume in place (the dialog stays open).
// Row click, Enter or 1–9 still opens a shell (callers start a stopped container first). Use sudo follows CT.run.
function pickDocker(s, { sudo = false } = {}) {
  const o = { sudo };
  return new Promise(async resolve => {
    let items = [], busy = null;
    const m = el(`<div class="modal-bg"><div class="modal" style="width:min(520px,100%)"><header><h3>Shell into container</h3></header><div class="body picklist-body"></div><footer><span class="muted small">Enter or 1–9 opens a shell</span><span class="spacer"></span><button type="button" id="c">Cancel</button></footer></div></div>`);
    const body = m.querySelector('.picklist-body');
    const done = v => { document.removeEventListener('keydown', onKey, true); m.remove(); resolve(v); };
    const sectionOf = c => CT.isStopped(c.state) ? 'stopped' : c.state === 'running' ? 'running' : 'paused';
    const SEC = { running: 'Running', paused: 'Paused / restarting', stopped: 'Stopped' };
    const PROG = { start: 'Starting', stop: 'Stopping', restart: 'Restarting', unpause: 'Resuming' };
    const rowSel = name => body.querySelector('.pickrow[data-name="' + CSS.escape(name) + '"]');
    const draw = (cs, { focusName } = {}) => {
      const up = cs.filter(c => sectionOf(c) === 'running'), mid = cs.filter(c => sectionOf(c) === 'paused'), down = cs.filter(c => sectionOf(c) === 'stopped');
      items = [...up, ...mid, ...down];
      if (!items.length) { body.innerHTML = '<p class="muted" style="padding:12px 16px">No containers on this server</p>'; return; }
      let last = null;
      body.innerHTML = items.map((c, i) => {
        const k = sectionOf(c), n = { running: up, paused: mid, stopped: down }[k].length;
        const head = k !== last ? `<div class="pick-sec" role="presentation">${SEC[k]} · ${n}</div>` : '';
        last = k;
        const isBusy = !!(busy && (busy.id === c.id || busy.name === c.name));
        const acts = isBusy
          ? `<span class="pip-busy">${esc(PROG[busy.verb] || 'Working')}…</span>`
          : CT.pickerActions(c.state).map(([verb, lab]) => `<button type="button" class="sm pip-act" data-i="${i}" data-act="${esc(verb)}" ${busy ? 'disabled' : ''}>${esc(lab)}</button>`).join('');
        return `${head}<div class="pickrow${isBusy ? ' is-busy' : ''}" role="group" tabindex="-1" data-i="${i}" data-name="${esc(c.name)}" aria-label="${esc(c.name)}, ${esc(c.status || c.state)}">
          <button type="button" class="pickrow-main" data-i="${i}" ${busy ? 'disabled' : ''} aria-label="${esc('Open a shell in ' + c.name)}"><span class="pip" aria-hidden="true">${i + 1}</span><div class="grow" style="min-width:0"><div class="pip-host">${esc(c.name)}</div><div class="pip-sub">${esc(c.image)}  ·  ${esc(c.status || c.state)}</div></div></button>
          <div class="pip-acts">${acts}</div></div>`;
      }).join('');
      body.querySelectorAll('.pickrow-main').forEach(b => { b.onclick = () => { if (!busy) done(items[+b.dataset.i]); }; });
      body.querySelectorAll('.pip-act').forEach(b => { b.onclick = ev => { ev.stopPropagation(); act(items[+b.dataset.i], b.dataset.act); }; });
      const row = focusName && rowSel(focusName); const target = (row && (row.querySelector('.pickrow-main:not([disabled])') || row)) || body.querySelector('.pickrow-main'); target && target.focus && target.focus();
    };
    const load = async opts => { draw(await CT.list(s, o), opts); };
    const act = async (c, verb) => {
      if (busy || !c) return;
      const V = { start: 'Start', stop: 'Stop', restart: 'Restart', unpause: 'Resume' }[verb] || verb;
      if (verb === 'stop' || verb === 'restart') {
        if (!await UX.confirm({ title: `${V} ${c.name}?`, body: `<p>${V} <b>${esc(c.name)}</b> (<span class="mono">${esc(c.status || c.state)}</span>)?${verb === 'restart' ? ' It will be briefly unavailable.' : ' You can start it again from this list.'}</p>`, ok: V, danger: verb === 'stop' })) {
          rowSel(c.name)?.querySelector('.pickrow-main')?.focus(); return;
        }
      }
      busy = { id: c.id, name: c.name, verb }; draw(items, { focusName: c.name });
      try { await CT.run(s, `${verb} ${c.id}`, { timeout: 60000, sudo }); S(s.id).ctAt = 0; }
      catch (e) { toast(`Couldn't ${verb === 'unpause' ? 'resume' : verb} ${c.name}: ${e.message}`, true); }
      busy = null;
      try { await load({ focusName: c.name }); } catch (e) { toast(e.message || String(e), true); }
    };
    const onKey = e => {
      if (!document.body.contains(m)) return;
      if ([...document.querySelectorAll('.modal-bg')].pop() !== m) return;
      if (e.key === 'Escape') { e.preventDefault(); done(null); return; }
      if (/^[1-9]$/.test(e.key) && !e.altKey && !e.ctrlKey && !e.metaKey && !busy && items[+e.key - 1]) { e.preventDefault(); done(items[+e.key - 1]); return; }
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      const rows = [...body.querySelectorAll('.pickrow-main')]; if (!rows.length) return;
      const cur = document.activeElement && document.activeElement.closest && document.activeElement.closest('.pickrow');
      const i = cur ? rows.indexOf(cur.querySelector('.pickrow-main')) : -1;
      const n = e.key === 'ArrowDown' ? Math.min(rows.length - 1, i + 1) : Math.max(0, i < 0 ? 0 : i - 1);
      if (rows[n]) { e.preventDefault(); rows[n].focus(); }
    };
    document.addEventListener('keydown', onKey, true);
    m.querySelector('#c').onclick = () => done(null);
    m.addEventListener('click', ev => { if (ev.target === m) done(null); });
    document.body.append(m);
    try {
      await load();
      if (!items.length) { document.removeEventListener('keydown', onKey, true); m.remove(); toast('No containers on this server', true); resolve(null); }
    } catch (e) { document.removeEventListener('keydown', onKey, true); m.remove(); toast(e.message || String(e), true); resolve(null); }
  });
}


/** New folder / new file in the pane's cwd — as root when the pane's Use sudo is on. */
async function newFolder(srvId, F, load) { const n = await prompt2('New folder name'); if (!n) return;
  if (F.useSudo) await ensureSudoForFiles(srvId); await call('fs:mkdir', srvId, pjoin(F.cwd, n), F.useSudo || undefined); load(); }
async function newFile(srvId, F, load) { const n = await prompt2('New file name'); if (!n) return;
  if (F.useSudo) await ensureSudoForFiles(srvId); await call('fs:write', srvId, pjoin(F.cwd, n), '', F.useSudo || undefined); load(); }
/** Make sure we can run sudo before a sudo file / terminal op. If sudo -n works (NOPASSWD or a cached
 *  timestamp), never prompt and never use a saved password. Only ask when a password is required. */
async function ensureSudoForFiles(srvId) {
  const s = servers.find(x => x.id === srvId);
  if (!s) throw new Error('Server not found');
  const u = S(srvId);
  if (u.sudoNopass) return;
  if (s.connected) {
    const nopass = await quietCall('sudo:nopass', srvId).catch(() => false);
    if (nopass) { u.sudoNopass = true; return; }
  }
  if (s.has_sudoPassword || s.has_password) return; // backend uses the saved password only if sudo -n failed
  const pw = await prompt2(`sudo password for ${s.username || 'this user'} (needed for Use sudo)`, '', true);
  if (pw == null || pw === '') throw new Error('sudo password required — save one on the connection, or enter it now');
  await call('servers:save', { id: s.id, sudoPassword: pw });
  s.has_sudoPassword = true;
  toast('sudo password saved on this connection');
}

function prompt2(title, val = '', pw = false) { return new Promise(res => {
  const m = el(`<div class="modal-bg"><div class="modal"><header><h3>${esc(title)}</h3></header><div class="body"><input ${pw ? 'type="password"' : ''}></div><footer><button id="c">Cancel</button><button class="primary" id="o">OK</button></footer></div></div>`);
  document.body.append(m); focusModal(m); const i = m.querySelector('input'); i.value = val; if (!pw) i.select(); i.focus();
  const done = v => { m.remove(); res(v); }; m.querySelector('#c').onclick = () => done(null); m.querySelector('#o').onclick = () => done(i.value.trim());
  i.onkeydown = e => { if (e.key === 'Enter') done(i.value.trim()); if (e.key === 'Escape') done(null); }; }); }

// ---------- Port forwards
function vForwards(s, u, v) {
  const fw = s.forwards || [];
  const stat = id => s.fwdStatus?.find(x => x.id === id) || { active: false };
  const pubNote = APP.hostNet ? ' · any PC port works (host networking)' : APP.fwdPorts ? ` · PC port must be published by the container (${fmtPorts(APP.fwdPorts)}); add -p mappings and set UC_FWD_PORTS for others` : '';
  const row = (f, i) => { const a = stat(f.id); const remote = f.dir === 'remote';
    return `<article class="fw-row" data-i="${i}">
      <label class="fw-field fw-name"><span>Name</span><input data-k="name" value="${esc(f.name)}" aria-label="Name"></label>
      <label class="fw-field"><span>Direction</span><select data-k="dir" ${f.builtin ? 'disabled' : ''} aria-label="Direction"><option value="local" ${!remote ? 'selected' : ''}>PC listens</option><option value="remote" ${remote ? 'selected' : ''}>Server listens</option></select></label>
      <label class="fw-field"><span>Server host</span><input data-k="remoteHost" value="${esc(f.remoteHost)}" aria-label="Server host" title="${remote ? 'Where the server listens' : 'Server-side target'}"></label>
      <label class="fw-field fw-port"><span>Server port</span><input data-k="remotePort" type="number" value="${f.remotePort}" aria-label="Server port"></label>
      <label class="fw-field"><span>PC host</span><input data-k="localHost" value="${esc(f.localHost || '127.0.0.1')}" ${remote ? '' : 'disabled'} aria-label="PC host" title="PC-side target (Server listens only)"></label>
      <label class="fw-field fw-port"><span>PC port</span><input data-k="localPort" type="number" value="${f.localPort}" aria-label="PC port"></label>
      <label class="fw-field fw-auto"><span>Auto</span><input type="checkbox" data-k="auto" ${f.auto ? 'checked' : ''} title="Start when connecting" aria-label="Start when connecting"></label>
      <div class="fw-status"><span>Status</span>${a.active ? `<span class="pill ok">● On${a.conns ? ' · ' + a.conns : ''}</span>` : '<span class="pill">Off</span>'}</div>
      <div class="fw-actions">${a.active ? `${!remote ? `<a href="#" data-open="${f.localPort}">open</a>` : ''} <button class="sm" data-stop="${f.id}">Stop</button>` : `<button class="sm primary" data-start="${i}" ${s.connected ? '' : 'disabled'}>Start</button>`} ${f.builtin ? '' : `<button class="sm danger" data-del="${i}" aria-label="Remove forward ${esc(f.name)}" title="Remove (undo for a few seconds)">✕</button>`}</div>
    </article>`; };
  v.innerHTML = `<div class="card fw-view"><div class="card-title grow">Port forwards <span class="muted">· "PC listens" puts a server port at localhost:port on this PC · "Server listens" puts a PC port on the server${esc(pubNote)}</span></div>
    <div class="fw-list">${fw.length ? `<div class="fw-head" aria-hidden="true"><span>Name</span><span>Direction</span><span>Server host</span><span>Server port</span><span>PC host</span><span>PC port</span><span>Auto</span><span>Status</span><span></span></div>` : ''}${fw.map(row).join('') || '<div class="fw-empty"></div>'}</div>
    <div class="row fw-addbar"><button class="sm" id="addF">+ Add forward</button><span class="spacer"></span><span class="muted small">Edits save automatically · remote listens need AllowTcpForwarding in sshd_config</span></div></div>`;
  const persist = async () => { await call('servers:forwards', s.id, fw); };
  const fe = v.querySelector('.fw-empty'); if (fe) fe.append(UX.empty({ compact: true, ico: 'xfer', title: 'No port forwards yet', text: 'Reach a service on the server (a database, a web app) at localhost on this PC — or publish a PC port on the server.', actions: [{ label: 'Add forward', primary: true, ico: 'plus', run: () => $('#addF', v).click() }] }));
  v.querySelectorAll('[data-k]').forEach(inp => inp.onchange = () => { const f = fw[inp.closest('[data-i]').dataset.i]; f[inp.dataset.k] = inp.type === 'checkbox' ? inp.checked : inp.value;
    if (inp.dataset.k === 'dir') { inp.closest('[data-i]').querySelector('[data-k="localHost"]').disabled = f.dir !== 'remote'; }
    persist(); });
  v.querySelectorAll('[data-start]').forEach(b => b.onclick = async () => { const f = fw[b.dataset.start];
    if (f.dir !== 'remote') { const c = await uc.call('fwd:check', f.localPort); if (!c.free) return toast(`Port ${f.localPort} is already in use on this PC, pick another PC port`, true); }
    await call('fwd:start', s.id, f); refresh(); });
  v.querySelectorAll('[data-stop]').forEach(b => b.onclick = async () => { await call('fwd:stop', s.id, b.dataset.stop); refresh(); });
  v.querySelectorAll('[data-del]').forEach(b => b.onclick = () => { const k = +b.dataset.del, f = fw[k], tr = b.closest('[data-i]');
    UX.undoable({ msg: `Removed forward ${f.name || f.localPort}`, srv: s.id, tab: 'forwards',
      apply: () => { tr.classList.add('row-gone'); tr.setAttribute('aria-hidden', 'true'); tr.querySelectorAll('button, input, select, a').forEach(x => x.tabIndex = -1); },
      commit: async () => { if (s.connected) await uc.call('fwd:stop', s.id, f.id).catch(() => {}); const j = fw.indexOf(f); if (j >= 0) fw.splice(j, 1); await persist(); refresh(); },
      revert: () => { tr.classList.remove('row-gone'); tr.removeAttribute('aria-hidden'); tr.querySelectorAll('button, input, select, a').forEach(x => x.removeAttribute('tabindex')); } }); });
  v.querySelectorAll('[data-open]').forEach(a => a.onclick = e => { e.preventDefault(); if (a._busy) return; a._busy = true; setTimeout(() => a._busy = false, 1200); window.open('http://localhost:' + a.dataset.open + '/'); });
  $('#addF', v).onclick = async () => { // pick the lowest free port — in Docker, from the published pool so it just works
    let lp = (APP.fwdPorts || []).find(p => !fw.some(f => +f.localPort === p)); if (!lp) { lp = 3000; while (fw.some(f => +f.localPort === lp)) lp++; }
    fw.push({ id: 'f' + Date.now(), name: 'New forward', remoteHost: '127.0.0.1', remotePort: lp, localPort: lp, auto: false }); await persist(); refresh(); };
}
// [8000..8099, 9000] -> "8000–8099, 9000" (contiguous runs collapsed; long lists trimmed)
const fmtPorts = ps => { const r = []; for (let i = 0; i < ps.length;) { let j = i; while (j + 1 < ps.length && ps[j + 1] === ps[j] + 1) j++; r.push(i === j ? `${ps[i]}` : `${ps[i]}–${ps[j]}`); i = j + 1; }
  return !r.length ? 'none' : r.length > 4 ? `${r.slice(0, 4).join(', ')} (+${r.length - 4} more)` : r.join(', '); };

// ---------- History: local audit log. Events only — never keystrokes, file contents or secrets.
async function vHistory(s, u, v) {
  const on = await uc.call('history:get').catch(() => true);
  const events = await uc.call('history:list', 500).catch(() => []);
  v.innerHTML = `<div class="card"><div class="row" style="margin-bottom:10px"><div class="card-title grow">Activity log <span class="muted">· connections, forwards, file ops and commands — never passwords, keys or terminal data</span></div>
    <label class="row small" style="gap:6px"><input type="checkbox" id="hOn" ${on ? 'checked' : ''}> Record activity</label><button class="sm danger" id="hClr">Clear</button></div>
    <div class="scroll"><table class="list"><thead><tr><th>Time</th><th>Server</th><th>Event</th><th>Detail</th></tr></thead><tbody>
    ${events.map(e => `<tr class="${e.s === s.id ? 'hcur' : ''}"><td class="muted small nowrap">${new Date(e.t).toLocaleString('en-GB')}</td><td>${esc(e.n || '—')}</td><td><span class="pill small">${esc(e.ev)}</span></td><td class="mono small" style="overflow-wrap:anywhere">${esc(e.d || '')}</td></tr>`).join('') || `<tr><td colspan=4>${on ? '<div class="ux-empty compact"><h3>Nothing recorded yet</h3><p class="muted">Connections, forwards and file operations will appear here.</p></div>' : '<div class="ux-empty compact"><h3>Recording is off</h3><p class="muted">Tick “Record activity” to keep a local log of connections, forwards and file operations.</p></div>'}</td></tr>`}
    </tbody></table></div></div>`;
  $('#hOn', v).onchange = e => uc.call('history:set', e.target.checked).catch(() => {});
  $('#hClr', v).onclick = async () => { if (!await UX.confirm({ title: 'Clear the activity log?', danger: true, ok: 'Clear log', typed: 'clear', body: `<p>Deletes all ${events.length} recorded event${events.length === 1 ? '' : 's'} for every connection on this device.</p>` })) return; await call('history:clear'); vHistory(s, u, v); };
}

// ---------- Add / edit server
function editServer(s = {}) {
  const auth = s.auth || 'password', ct = s.connType || 'ssh';
  const SERIAL_NA = ON_MOBILE ? ((window.UC_MOBILE.platform === 'ios') ? 'Serial isn\'t available on iPhone or iPad: iOS doesn\'t let apps open USB or Bluetooth serial ports. Use the desktop app.' : 'Serial isn\'t available in the Android app yet. Use the desktop app for USB or Bluetooth serial.') : '';
  const canTelnet = !ON_MOBILE, canSerial = !ON_MOBILE && APP.platform !== 'web', canLocal = !ON_MOBILE, canScan = !ON_MOBILE;
  const jumps = servers.filter(x => x.id !== s.id && isSsh(x) && !x.quick);
  const groupList = [...new Set(servers.map(x => x.group).filter(Boolean))];
  const m = el(`<div class="modal-bg"><div class="modal"><header><h3>${s.id ? `Edit connection` : `Add connection`}</h3></header><div class="body">
    <label class="field"><span>Name</span><input id="n" placeholder="Home server" value="${esc(s.name)}"></label>
    ${canTelnet || canSerial || canLocal ? `<div class="seg" style="margin-bottom:12px;flex-wrap:wrap"><button data-c="ssh">SSH</button>${canTelnet ? '<button data-c="telnet">Telnet</button><button data-c="raw">Raw TCP</button>' : ''}${canSerial ? '<button data-c="serial">Serial</button>' : ''}${canLocal ? '<button data-c="local">Local shell</button>' : ''}</div>` : ''}
    ${ON_MOBILE ? `<div class="seg mob-ct" style="margin-bottom:6px"><button data-c="ssh" class="active">SSH</button><button type="button" id="serNa" disabled aria-disabled="true" title="${esc(SERIAL_NA)}">Serial</button></div><p class="muted small" id="serNaT" style="margin:0 0 12px">${esc(SERIAL_NA)}</p>` : ''}
    <div id="ctLoc" class="hidden"><p class="muted small" style="margin-bottom:12px">A terminal on ${APP.platform === 'web' ? 'the machine running this Docker app' : 'this device'} — no server needed. Commands only (no full-screen apps like vim).</p></div>
    <div id="ctNet"><div class="row"><label class="field grow"><span>Host / IP</span><input id="h" placeholder="192.168.1.20" value="${esc(s.host)}"></label><label class="field" style="width:min(90px,100%)"><span>Port</span><input id="p" type="number" value="${s.port || 22}"></label></div>
    <div class="row" style="margin:-4px 0 12px">${canScan ? '<button class="sm" id="scan">Find on my network</button>' : ''}${!s.id ? `<button class="sm" id="impSsh">${APP.platform === 'desktop' ? 'Import ~/.ssh/config' : APP.platform === 'web' ? 'Import ssh config file…' : 'Paste ssh config…'}</button>` : ''}</div></div>
    <div id="ctSer" class="hidden"><div class="row"><label class="field grow"><span>Serial port</span><select id="sp"><option value="">loading…</option></select></label>
      <label class="field" style="width:min(130px,100%)"><span>Baud</span><select id="bd">${[300, 1200, 9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600].map(b => `<option ${b === (s.baudRate || 115200) ? 'selected' : ''}>${b}</option>`).join('')}</select></label></div>
      <div class="row" style="margin:-4px 0 12px"><button class="sm" id="spr">⟳ Refresh ports</button><span class="muted small">USB and paired Bluetooth devices appear as COM/serial ports</span></div></div>
    <div id="ctSsh">
    <div class="msec">Sign in</div>
    <label class="field"><span>Username</span><input id="u" value="${esc(s.username)}"></label>
    <div class="seg" style="margin-bottom:12px"><button data-a="password">Password</button><button data-a="key">SSH key</button><button data-a="keypass">Key + password</button>${APP.platform !== 'mobile' ? '<button data-a="agent" title="Keys loaded in ssh-agent or Pageant">Agent</button>' : ''}</div>
    <p id="agN" class="small muted hidden" style="margin:-4px 0 12px">Signs in with the keys loaded in your SSH agent: <code>ssh-agent</code> (SSH_AUTH_SOCK), the Windows OpenSSH agent, or Pageant. ${APP.platform === 'web' ? 'In Docker, mount the agent socket and set SSH_AUTH_SOCK.' : ''}</p>
    <div id="pw"><label class="field"><span>Password</span><input id="pass" type="password" placeholder="${s.has_password ? '•••••• saved (leave blank to keep)' : ''}"></label></div>
    <div id="ky"><label class="field"><span>Private key ${s.keyName ? '· ' + esc(s.keyName) : ''}</span><div id="kv"></div><textarea id="key" rows="4" class="mono" placeholder="${s.has_privateKey ? 'Key saved (leave blank to keep). ' : ''}Paste -----BEGIN OPENSSH PRIVATE KEY----- …"></textarea></label>
      <div class="row" style="margin:-4px 0 12px"><button class="sm" id="pick">Choose key file…</button><span class="muted small" id="kn"></span></div>
      <label class="field"><span>Key passphrase (optional)</span><input id="pp" type="password" placeholder="${s.has_passphrase ? '•••••• saved' : ''}"></label></div>
    <div id="ctAdv"><div class="msec">Advanced</div>
    <div class="row"><label class="field grow"><span>Group</span><input id="grp" list="grps" placeholder="e.g. home" value="${esc(s.group || '')}"><datalist id="grps">${groupList.map(g => `<option value="${esc(g)}">`).join('')}</datalist></label>
    <label class="field grow"><span>MAC address (Wake-on-LAN)</span><input id="mac" placeholder="AA:BB:CC:DD:EE:FF" value="${esc(s.mac || '')}"></label></div>
    <label class="field"><span>Jump host (reach this server through another connection)</span><select id="jh"><option value="">None</option>${jumps.map(j => `<option value="${j.id}" ${s.jumpId === j.id ? 'selected' : ''}>${esc(j.name || j.host)}</option>`).join('')}</select></label>
    <label class="row small" style="gap:6px;margin:4px 0 8px"><input type="checkbox" id="arc" ${s.autoReconnect === false ? '' : 'checked'}> Reconnect automatically if the connection drops (SSH)</label></div>
    <div class="msec">Admin</div>
    <label class="field"><span>sudo password (optional)</span><input id="spw" type="password" placeholder="${s.has_sudoPassword ? '•••••• saved (leave blank to keep)' : 'Leave blank to use your login password'}"></label>
    <p class="muted small">Passwords and keys are encrypted on this device and never leave it. With "Key + password" the key is tried first and the password is the fallback.</p>
    </div>
    <div id="tr" class="small" style="margin-top:8px"></div>
    <p id="serTip" class="muted small hidden" style="margin-top:6px">Windows: plug in USB (or pair Bluetooth SPP) — it shows as COMx. Close Arduino IDE / PuTTY / other serial apps first, pick the port, then Test. Bluetooth appears after pairing in Windows Settings.</p>
    </div>
    <footer>${s.id ? '<button class="danger" id="del">Delete</button><span class="spacer"></span>' : ''}<button id="c">Cancel</button><button id="t">Test</button><button id="ts">Test sudo</button><button class="primary" id="sv">Save</button></footer></div></div>`);
  document.body.append(m); focusModal(m); let a = auth, ctype = ct, keyName = s.keyName;
  const setC = x => { ctype = x; m.querySelectorAll('[data-c]').forEach(b => b.classList.toggle('active', b.dataset.c === x));
    m.querySelector('#ctSsh').classList.toggle('hidden', x !== 'ssh'); m.querySelector('#ctSer').classList.toggle('hidden', x !== 'serial');
    m.querySelector('#ctNet').classList.toggle('hidden', x === 'serial' || x === 'local'); m.querySelector('#ctLoc').classList.toggle('hidden', x !== 'local');
    m.querySelector('#ctAdv').classList.toggle('hidden', x !== 'ssh');
    const ts = m.querySelector('#ts'); if (ts) ts.classList.toggle('hidden', x !== 'ssh');
    const tip = m.querySelector('#serTip'); if (tip) tip.classList.toggle('hidden', x !== 'serial');
    m.querySelector('#p').value = x === 'telnet' ? (s.port || 23) : (s.port || 22);
    if (x === 'serial') ports(); };
  m.querySelectorAll('[data-c]').forEach(b => b.onclick = () => setC(b.dataset.c)); setC(canTelnet || canSerial || canLocal ? ct : 'ssh');
  const sc = m.querySelector('#scan'); if (sc) sc.onclick = async () => { sc.disabled = true; sc.textContent = 'Scanning…';
    try {
      const ips = [...new Set(await uc.call('net:scan') || [])].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
      if (!ips.length) return toast('Nothing with SSH open found on this network', true);
      if (ips.length === 1) {
        m.querySelector('#h').value = ips[0];
        toast('Found ' + ips[0]);
      } else {
        // Always list every host — never auto-pick the first when there are several
        const labels = ips.map(ip => ({ main: ip, sub: 'SSH · port 22' }));
        const ip = await pickList('SSH hosts on your network (' + ips.length + ')', labels, ips);
        if (ip) { m.querySelector('#h').value = ip; toast('Selected ' + ip); }
      }
    } catch (e) { toast(e.message, true); } finally { sc.disabled = false; sc.textContent = 'Find on my network'; } };
  const imp = m.querySelector('#impSsh'); if (imp) imp.onclick = async () => {
    try { const list = APP.platform === 'desktop' ? await uc.call('servers:importSsh') : await KEYS.configText().then(t => t == null ? null : SSHCONFIG.parseSshConfig(t));
      if (list === null) return;
      if (!list.length) return toast('No usable hosts found in that ssh config', true);
      const picks = await pickChecks(list.map(x => `${x.name}  ·  ${x.username ? x.username + '@' : ''}${x.host}:${x.port}${x.keyName ? '  ·  ' + x.keyName : ''}`), list.map((_, i) => i));
      for (const i of picks || []) { const x = list[i]; await uc.call('servers:save', { name: x.name, host: x.host, port: x.port, username: x.username, auth: x.privateKey ? 'key' : 'password', privateKey: x.privateKey || '', keyName: x.privateKey ? x.keyName : '', connType: 'ssh' }); }
      if (picks && picks.length && APP.platform !== 'desktop' && list.some(x => x.identityFile)) toast('Key files can\'t be read from here — add each key in the connection (or SSH keys in Settings)');
      if (picks && picks.length) { toast(`Imported ${picks.length} connection(s)`); m.remove(); refresh(); }
    } catch (e) { toast(e.message, true); } };
  const setA = x => { a = x; m.querySelectorAll('[data-a]').forEach(b => b.classList.toggle('active', b.dataset.a === x));
    m.querySelector('#pw').classList.toggle('hidden', x === 'key' || x === 'agent'); m.querySelector('#ky').classList.toggle('hidden', x === 'password' || x === 'agent'); m.querySelector('#agN')?.classList.toggle('hidden', x !== 'agent'); };
  if (typeof KEYS !== 'undefined') KEYS.editServer(m, s);
  m.querySelectorAll('[data-a]').forEach(b => b.onclick = () => setA(b.dataset.a)); setA(auth);
  async function ports() { const sel = m.querySelector('#sp'); sel.innerHTML = '<option value="">loading…</option>';
    try { const l = await uc.call('serial:list'); sel.innerHTML = (s.serialPath ? '' : '<option value="">choose…</option>') + l.map(p => `<option value="${esc(p.path)}" ${p.path === s.serialPath ? 'selected' : ''}>${esc(p.name)}</option>`).join('') || '<option value="">no ports found</option>'; }
    catch (e) { sel.innerHTML = `<option value="">${esc(e.message)}</option>`; } }
  m.querySelector('#spr').onclick = ports; if (ct === 'serial') ports();
  m.querySelector('#pick').onclick = async () => { const k = await call('key:pick'); if (k) { m.querySelector('#key').value = k.text; keyName = k.name; m.querySelector('#kn').textContent = k.name; } };
  let hk = s.hostKey;
  const val = () => ({ id: s.id, hostKey: hk, connType: ctype, name: m.querySelector('#n').value.trim(), host: m.querySelector('#h').value.trim(), port: m.querySelector('#p').value,
    serialPath: m.querySelector('#sp')?.value, baudRate: +m.querySelector('#bd')?.value || 115200,
    username: m.querySelector('#u').value.trim(), auth: a, keyName,
    group: m.querySelector('#grp')?.value.trim() || '', mac: m.querySelector('#mac')?.value.trim() || '', jumpId: m.querySelector('#jh')?.value || '', autoReconnect: m.querySelector('#arc') ? m.querySelector('#arc').checked : true,
    keyId: (a === 'key' || a === 'keypass') && m.querySelector('#kvs')?.value || undefined, password: m.querySelector('#pass').value, privateKey: m.querySelector('#key').value.trim() ? m.querySelector('#key').value.trim() + '\n' : '', passphrase: m.querySelector('#pp').value,
    sudoPassword: m.querySelector('#spw').value });
  m.querySelector('#c').onclick = () => m.remove();
  m.querySelector('#t').onclick = async () => { const tr = m.querySelector('#tr'); tr.innerHTML = '<span class="pill">Testing…</span>';
    try {
      const v = val();
      if (ctype === 'serial' && !v.serialPath) throw new Error('Pick a serial port first');
      if (ctype === 'ssh' && (!v.host || !v.username)) throw new Error('Host and username are required');
      if ((ctype === 'telnet' || ctype === 'raw') && !v.host) throw new Error('Host is required');
      let r; try { r = await uc.call('servers:test', v); } catch (e) { const k = hostKeyErr(e); if (!k) throw e;
        if (!await trustPrompt({ ...v, hostKey: hk }, k)) throw new Error('Host key not trusted'); hk = k.fp; r = await uc.call('servers:test', val()); }
      tr.innerHTML = `<span class="pill ok">✓ Connected · ${esc(r.info)}</span>`;
    } catch (e) { tr.innerHTML = `<span class="pill err">✕ ${esc(e.message)}</span>`; } };
  m.querySelector('#ts').onclick = async () => { const tr = m.querySelector('#tr'); tr.innerHTML = '<span class="pill">Testing sudo…</span>';
    try { const r = await uc.call('sudo:test', val(), m.querySelector('#spw').value || undefined);
      tr.innerHTML = r.ok ? `<span class="pill ok">✓ ${esc(r.info)}</span>` : `<span class="pill err">✕ ${esc(r.info)}</span>`; }
    catch (e) { const k = hostKeyErr(e); if (k && await trustPrompt({ ...val(), hostKey: hk }, k)) { hk = k.fp; const r = await uc.call('sudo:test', val(), m.querySelector('#spw').value || undefined).catch(x => { throw x; });
        tr.innerHTML = r.ok ? `<span class="pill ok">✓ ${esc(r.info)}</span>` : `<span class="pill err">✕ ${esc(r.info)}</span>`; }
      else tr.innerHTML = `<span class="pill err">✕ ${esc(e.message)}</span>`; } };
  m.querySelector('#sv').onclick = async () => { const v = val();
    if (ctype === 'ssh' && (!v.host || !v.username)) return toast('Host and username are required', true);
    if ((ctype === 'telnet' || ctype === 'raw') && !v.host) return toast('Host is required', true);
    if (ctype === 'serial' && !v.serialPath) return toast('Pick a serial port', true);
    if (!v.name) v.name = ctype === 'serial' ? v.serialPath : v.host;
    try { panes[focusPane].srv = await uc.call('servers:save', v); }
    catch (e) { if (typeof EXTRAS !== 'undefined' && EXTRAS.isSecretsErr(e.message)) return EXTRAS.securityDialog('Choose how to protect passwords, then save again.'); return toast(friendlyErr(e), true); }
    m.remove(); refresh(); };
  if (s.id) m.querySelector('#del').onclick = async () => { if (!await confirmDeleteServer(s)) return; S(s.id).userClosed = true; await call('servers:delete', s.id); delete st[s.id]; panes.forEach(p => { if (p.srv === s.id) p.srv = null; }); m.remove(); refresh(); };
}
// ---------- quick connect (one-off, never saved) + app settings
function quickDialog() {
  const m = el(`<div class="modal-bg"><div class="modal" style="width:min(430px,100%)"><header><h3>Quick connect</h3></header><div class="body">
    <p class="muted small" style="margin-bottom:12px">Connect once without saving — the connection disappears when you disconnect.</p>
    <label class="field"><span>Address</span><input id="qh" placeholder="192.168.1.20  or  root@192.168.1.20:2222"></label>
    <div class="row"><label class="field grow"><span>Username</span><input id="qu" placeholder="root"></label>
    <label class="field grow"><span>Password</span><input id="qp" type="password"></label></div><div id="qr" class="small"></div></div>
    <footer><span class="spacer"></span><button id="c">Cancel</button><button class="primary" id="o">Connect</button></footer></div></div>`);
  document.body.append(m); focusModal(m); const $i = q => m.querySelector(q);
  $i('#qh').focus(); m.querySelector('#c').onclick = () => m.remove();
  const parse = () => { const [a, rest] = $i('#qh').value.trim().split('@'); const hasU = !!rest; const [host, port] = (rest || a).split(':');
    return { host: host || '', port: port || 22, username: (hasU ? a : '') || $i('#qu').value.trim() || 'root', password: $i('#qp').value }; };
  const go = async () => { const v = parse(); if (!v.host) return toast('Host is required', true);
    $i('#o').disabled = true; $i('#o').textContent = 'Connecting…';
    try { const id = await uc.call('conn:quick', v); m.remove(); panes[focusPane].srv = id; panes[focusPane].tab = 'terminal'; refresh(); }
    catch (e) { const k = hostKeyErr(e);
      if (k) { await refresh(); const s = servers.find(x => x.quick && x.host === v.host);
        if (s && await trustPrompt(s, k)) { await call('servers:hostkey', s.id, k.fp); m.remove(); panes[focusPane].srv = s.id; connect(s.id); return; }
        if (s) await call('servers:purgetemp', s.id); }
      $i('#qr').innerHTML = `<span class="pill err">✕ ${esc(e.message)}</span>`; $i('#o').disabled = false; $i('#o').textContent = 'Connect'; } };
  $i('#o').onclick = go; $i('#qp').onkeydown = e => e.key === 'Enter' && go(); $i('#qh').onkeydown = e => e.key === 'Enter' && go();
}
function settingsDialog() {
  const curT = localStorage.getItem('uc.ttheme') || 'dark';
  const curA = localStorage.getItem(THEME_KEY) || 'dark';
  const themes = [['dark', 'Dark'], ['light', 'Light'], ['solarized', 'Solarized'], ['dracula', 'Dracula'], ['monokai', 'Monokai'], ['system', 'System']];
  const m = el(`<div class="modal-bg"><div class="modal" style="width:min(460px,100%)"><header><h3>Settings</h3></header><div class="body">
    <label class="field"><span>App theme</span><select id="th">${themes.map(([v, l]) => `<option value="${v}" ${v === curA ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
    <label class="field"><span>Terminal theme</span><select id="tt">${Object.keys(TERM_THEMES).map(t => `<option value="${t}" ${t === curT ? 'selected' : ''}>${t[0].toUpperCase() + t.slice(1)}</option>`).join('')}</select></label>
    <p class="muted small">App theme colours the whole UI (including Solarized, Dracula and Monokai). Picking an app theme also matches the terminal; you can still override the terminal below. Both save on this device.</p></div>
    <footer><span class="spacer"></span><button class="primary" id="o">Done</button></footer></div></div>`);
  UX.settingsExtras(m);
  if (typeof EXTRAS !== 'undefined') EXTRAS.settings(m); if (typeof KEYS !== 'undefined') KEYS.settings(m);
  document.body.append(m); focusModal(m);
  m.querySelector('#th').onchange = e => {
    applyTheme(e.target.value);
    // Match terminal to app chrome when user flips app theme (still overridable below)
    const r = resolvedTheme();
    if (TERM_THEMES[r]) { m.querySelector('#tt').value = r; applyTermTheme(r); }
  };
  m.querySelector('#tt').onchange = e => applyTermTheme(e.target.value);
  m.querySelector('#o').onclick = () => m.remove();
}
const applyTermTheme = name => { localStorage.setItem('uc.ttheme', name); const t = termTheme();
  document.documentElement.style.setProperty('--tbg', t.background); // the .termhost frame follows the theme
  for (const id in st) for (const x of allTerms(st[id])) { try { x.term.options.theme = t; x.term.refresh(0, x.term.rows - 1); } catch {} } };
$('#addSrv').onclick = () => editServer();
$('#quickB').onclick = () => quickDialog();
$('#setB').onclick = () => settingsDialog();
$('#bakB').onclick = () => backupDialog();
$('#bellB').onclick = () => UX.openBell($('#bellB'));
$('#cmdkB').onclick = () => UX.palette();
$('#cmdkB kbd').textContent = UX.MOD + ' K';
document.addEventListener('click', e => { const b = e.target.closest('[data-act]'); if (!b) return; if (b.dataset.act === 'add') editServer(); if (b.dataset.act === 'connect') { b.disabled = true; b.textContent = 'Connecting…'; connect(b.dataset.id); } if (b.dataset.act === 'wake') call('net:wol', b.dataset.id).then(() => toast('Wake packet sent — give it a moment, then connect')); });
// Docker without host networking: tell the user forwards are limited to the published pool,
// with the exact commands to unlock any port or publish more. Re-checks every 30 s so it
// appears/disappears live when the mode changes (container recreated on/off host network).
async function hnPoll() {
  const i = await uc.call('app:info').catch(() => null); if (!i || i.platform !== 'web') return;
  const was = APP.hostNet; APP.hostNet = i.hostNet; APP.fwdPorts = i.fwdPorts;
  if (!!was !== !!APP.hostNet) { APP.hostNet ? hnHide() : hnShow(); refresh(); }
}
function hnShow() {
  if ($('#hnBar')) return;
  const b = el(`<div id="hnBar"><span>⛁ Docker mode — forwards can only use PC ports <b>${fmtPorts(APP.fwdPorts || [])}</b>. <a href="#" id="hnMore">Use any port</a></span><button class="sm" id="hnR" title="Re-check host networking">⟳</button><button class="sm" id="hnX" title="Dismiss">✕</button></div>`);
  $('#main').prepend(b); // in the page flow above the panes, so it never covers the tab bar or header buttons
  b.querySelector('#hnX').onclick = () => { localStorage.setItem('uc.hn.dismiss', '1'); b.remove(); };
  b.querySelector('#hnR').onclick = async () => { await hnPoll(); toast(APP.hostNet ? 'Host networking is on — forwards can use any PC port' : `Still using published ports (${fmtPorts(APP.fwdPorts || [])})`); };
  b.querySelector('#hnMore').onclick = e => { e.preventDefault(); hnDialog(); };
}
function hnHide() { $('#hnBar')?.remove(); }
function hnDialog() {
  const m = el(`<div class="modal-bg"><div class="modal" style="width:min(580px,100%)"><header><h3>Use any PC port in Docker</h3></header><div class="body small">
    <p><b>Option 1 — host networking (recommended).</b> The container shares this PC's network, so every port works:</p>
    <p class="muted">1. Docker Desktop → <b>Settings → Resources → Network</b> → tick <b>Enable host networking</b> → Apply &amp; restart<br>
    2. Recreate the container in host mode:</p>
    <pre class="mono small uilog" style="max-height:none">docker compose -f docker-compose.hostnet.yml up -d</pre>
    <p>or without compose:</p>
    <pre class="mono small uilog" style="max-height:none">docker run -d --name uiable-connect --network host -e UC_HOST_NET=1 -v uiable-connect-data:/data ghcr.io/alfieelawrence/uiable-connect:latest</pre>
    <p class="muted">Then click ⟳ on the banner — it disappears when host networking is detected.</p>
    <p><b>Option 2 — publish one more port.</b> Docker can't open new PC ports on a running container, so recreate it with the port added:</p>
    <pre class="mono small uilog" style="max-height:none">ports:
  - "127.0.0.1:PORT:PORT"
environment:
  UC_FWD_PORTS: "8000-8099,PORT"
# then: docker compose up -d</pre></div>
    <footer><span class="spacer"></span><button class="primary" id="c">Done</button></footer></div></div>`);
  document.body.append(m); m.querySelector('#c').onclick = () => m.remove();
}
(async () => {
  // Fail-safe: never leave the user on #boot. Register timers BEFORE any await / localStorage.
  const hideBoot = () => { try { const b = document.getElementById('boot'); if (b) { b.classList.add('gone'); b.setAttribute('aria-hidden', 'true'); } } catch (_) {} };
  setTimeout(hideBoot, 1200);
  setTimeout(hideBoot, 4000);
  setTimeout(hideBoot, 8000);
  try { const t = termTheme(); document.documentElement.style.setProperty('--tbg', t.background); } catch (_) {}
  // Paint the empty shell immediately so iPhone/iPad are never a black void if keystore/refresh hangs.
  try { if (typeof renderSide === 'function') renderSide(); if (typeof renderMain === 'function') renderMain(); } catch (e) { console.error(e); }
  hideBoot();
  try {
    const infoPromise = (window.uc ? uc.call('app:info') : Promise.reject()).catch(() => ({ platform: ON_MOBILE ? 'mobile' : 'desktop' }));
    APP = await Promise.race([
      infoPromise,
      new Promise(resolve => setTimeout(() => resolve({ platform: ON_MOBILE ? 'mobile' : 'desktop', timedOut: true }), 2500))
    ]);
  } catch (e) {
    console.error(e);
    APP = { platform: ON_MOBILE ? 'mobile' : 'desktop' };
  }
  hideBoot();
  try {
    await Promise.race([
      refresh(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('refresh timeout')), 5000))
    ]);
  } catch (e) {
    console.error(e);
    try { renderSide(); renderMain(); } catch (_) {}
  }
  hideBoot();
  try { UX.renderChecklist(); setTimeout(() => { if (!document.querySelector('.modal-bg')) UX.tour(false); }, 900); } catch (e) { console.error(e); }
  if (APP && APP.platform === 'web') { if (!APP.hostNet && localStorage.getItem('uc.hn.dismiss') !== '1') hnShow(); setInterval(hnPoll, 30000); }
})();


// ---- "new version available" banner: checks GitHub at most every 6 h, silent on any failure
(async function checkUpdate() {
  const K = 'uc.update';
  // Strip leading "v", ignore build/+meta and prerelease for the numeric compare; only show banner when remote is STRICTLY newer.
  const verParts = (s) => String(s || '').trim().replace(/^v/i, '').split(/[+-]/)[0].split('.').map(p => parseInt(p, 10) || 0);
  const newer = (a, b) => { const x = verParts(a), y = verParts(b); for (let i = 0; i < Math.max(x.length, y.length, 3); i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); } return false; };
  const sameVer = (a, b) => { const x = verParts(a), y = verParts(b); const n = Math.max(x.length, y.length, 3); for (let i = 0; i < n; i++) if ((x[i] || 0) !== (y[i] || 0)) return false; return true; };
  try {
    let c = JSON.parse(localStorage.getItem(K) || 'null');
    if (!c || Date.now() - c.t > 6 * 3600e3) { const r = await uc.call('app:update'); if (!r || !r.latest) return;
      const latestNorm = String(r.latest).trim().replace(/^v/i, '').split(/[+-]/)[0];
      if (!/^\d+\.\d+\.\d+$/.test(latestNorm)) return;
      c = { t: Date.now(), ...r, latest: latestNorm, current: String(r.current || '').replace(/^v/i, '').split(/[+-]/)[0] || r.current }; localStorage.setItem(K, JSON.stringify(c)); }
    const cur = (await uc.call('app:version').catch(() => null)) || c.current;
    const latest = String(c.latest || '').replace(/^v/i, '').split(/[+-]/)[0];
    const curN = String(cur || '').replace(/^v/i, '').split(/[+-]/)[0];
    if (!latest || sameVer(latest, curN) || !newer(latest, curN) || localStorage.getItem(K + '.dismissed') === latest) return;
    c.latest = latest;
    UX.notify({ kind: 'update', title: `Uiable Connect ${c.latest} is available`, detail: `You have ${curN}. Click to update.`, link: 'update', key: 'update:' + c.latest });
    const b = el(`<div id="updBar" role="status"><span>Uiable Connect ${esc(c.latest)} is available</span><button class="sm primary" id="updGo">Update</button><button class="sm" id="updX" title="Dismiss">✕</button></div>`);
    document.body.append(b);
    b.querySelector('#updGo').onclick = async () => { b.querySelector('#updGo').disabled = true; b.querySelector('#updGo').textContent = 'Working…';
      try { const r = await uc.call('app:selfupdate');
        if (r && r.docker) { b.remove(); const m = el(`<div class="modal-bg"><div class="modal"><header><h3>Update the Docker version</h3></header><div class="body"><p class="small">Pull the new image and restart the container:</p><pre class="mono small uilog">docker pull ghcr.io/alfieelawrence/uiable-connect:latest\ndocker compose up -d</pre></div><footer><span class="spacer"></span><button class="primary" id="c">Done</button></footer></div></div>`);
          document.body.append(m); m.querySelector('#c').onclick = () => m.remove(); }
        else if (r && r.started) { b.querySelector('span').textContent = `Updating to ${esc(r.version)} — the app restarts itself…`; }
        else if (r && r.downloaded) { toast('Update downloaded — open the dmg/zip and replace the app'); b.remove(); }
        else { b.remove(); uc.call('app:open', c.url || 'https://github.com/AlfieeLawrence/uiable-connect/releases/latest').catch(() => {}); } }
      catch (e) { toast(e.message, true); b.querySelector('#updGo').disabled = false; b.querySelector('#updGo').textContent = 'Update'; } };
    b.querySelector('#updX').onclick = () => { localStorage.setItem(K + '.dismissed', c.latest); b.remove(); };
  } catch {}
})();
