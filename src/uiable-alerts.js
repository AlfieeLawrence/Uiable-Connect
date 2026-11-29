'use strict';
// P3: Uiable's own fired alerts on the Alerts tab, with acknowledge (one, selected, or all).
// With a Uiable API token (admin, saved encrypted per server) Connect lists /api/alerts/events and acknowledges
// through Uiable's API. Without one (or on mobile / an older Uiable) the list is read-only from Uiable's data dir.
const UIA = (() => {
  const has = s => { const ui = S(s.id).uiable; return !!(ui && (ui.reachable || ui.installed || ui.isUiable)); };
  const port = s => (S(s.id).uiable || {}).port || 8080;
  const when = t => { const d = Date.parse(t); return d ? (UX.ago ? UX.ago(d) : new Date(d).toLocaleString('en-GB')) : ''; };
  async function load(s, u, force) {
    if (u.uiaBusy || (!force && u.uiaAt && Date.now() - u.uiaAt < 60000)) return; u.uiaBusy = true;
    try {
      let r = await uc.call('uiable:alerts', s.id, 'list', { port: port(s), limit: 50 }).catch(e => ({ error: e.message }));
      if (r.needToken || r.unsupported || (r.error && !s.has_uiableToken)) { // read-only fallback: alerts-history.jsonl through docker exec / the data dir
        const why = r.unsupported ? 'mobile' : r.error ? 'err' : 'token';
        let ev = []; try { ev = ((await MD.uiableRead(s, { UCM: 'alerts' })).alerts || []).slice().reverse().map(e => ({ ...e, acked: !!e.acked })); } catch (e) { r = { error: e.message, events: [] }; }
        r = { events: ev, canAck: false, ro: why, error: r.error && ev.length ? null : r.error };
      }
      u.uiAlerts = { ...r, at: Date.now() };
    } finally { u.uiaBusy = false; u.uiaAt = Date.now(); }
    const host = document.querySelector(`#uiAl[data-srv="${s.id}"]`); if (host) render(s, u, host);
  }
  function render(s, u, host) {
    if (!s.connected || !has(s)) { host.innerHTML = ''; return; }
    const d = u.uiAlerts; if (!d) { host.innerHTML = `<div class="card uia"><div class="card-title">Uiable alerts</div>${UX.skel.lines(3)}</div>`; load(s, u); return; }
    if (Date.now() - d.at > 60000) load(s, u);
    const ev = (d.events || []).filter(e => !e.test || u.uiaTests), open = ev.filter(e => !e.acked), sel = u.uiaSel || (u.uiaSel = new Set());
    const showAll = !!u.uiaShowAcked, rows = showAll ? ev : open;
    const note = d.ro === 'mobile' ? 'Read-only on the phone app: acknowledge from desktop, the web version, or Uiable itself.'
      : d.ro ? `Read-only. <button class="linklike" id="uiaTok">Add a Uiable API token</button> (admin, from Uiable → Settings → API tokens) to acknowledge alerts from here.`
      : d.old ? 'This Uiable is too old to acknowledge alerts from Connect — update Uiable to 1.2.9 or later.' : '';
    host.innerHTML = `<div class="card uia"><div class="row" style="align-items:flex-start;gap:8px"><div class="grow"><div class="card-title">Uiable alerts ${open.length ? `<span class="pill small err">${open.length} open</span>` : '<span class="pill small ok">all clear</span>'}</div>
      <p class="muted small" style="margin:4px 0 0">Alerts Uiable fired on this server (disk, CPU, services, backups, certificates…). ${note}</p></div>
      <div class="row" style="gap:6px;flex-wrap:wrap"><label class="row small" style="gap:4px"><input type="checkbox" id="uiaAll" ${showAll ? 'checked' : ''}> Show acknowledged</label>
      ${d.canAck ? `<button class="sm" id="uiaAckSel" ${sel.size ? '' : 'disabled'}>Acknowledge selected</button><button class="sm" id="uiaAckAll" ${open.length ? '' : 'disabled'}>Acknowledge all</button>` : ''}
      <button class="sm" id="uiaRef" title="Refresh">⟳</button>${d.canAck ? '<button class="sm" id="uiaTok" title="Change or remove the API token">Token…</button>' : ''}</div></div>
      ${d.error ? `<p class="pill err small">${esc(d.error)}</p>` : ''}
      ${rows.length ? `<ul class="uia-list">${rows.map(e => `<li class="uia-row ${e.acked ? 'acked' : ''}">${d.canAck && !e.acked && e.id ? `<input type="checkbox" data-sel="${esc(e.id)}" ${sel.has(e.id) ? 'checked' : ''} aria-label="Select ${esc(e.title)}">` : '<span class="uia-dot"></span>'}
        <div class="grow"><b>${esc(e.title)}</b>${e.body ? `<div class="muted small">${esc(e.body)}</div>` : ''}<div class="muted small">${esc(when(e.t))}${e.acked ? ` · acknowledged${e.ackedBy ? ' by ' + esc(e.ackedBy) : ''}${e.ackedAt ? ' ' + esc(when(e.ackedAt)) : ''}` : ''}</div></div>
        ${d.canAck && !e.acked && e.id ? `<button class="sm" data-ack="${esc(e.id)}">Acknowledge</button>` : e.acked ? '<span class="achip ok">Acknowledged</span>' : ''}</li>`).join('')}</ul>`
        : `<p class="muted small" style="margin:10px 0 0">${showAll ? 'Uiable hasn\'t fired any alerts yet.' : 'No open alerts.'}</p>`}</div>`;
    const ack = async arg => { try { const r = await uc.call('uiable:alerts', s.id, 'ack', { port: port(s), ...arg }); toast(`Acknowledged ${r.acked} alert${r.acked === 1 ? '' : 's'}`); sel.clear(); } catch (e) { toast(e.message, true); } await load(s, u, true); };
    host.querySelectorAll('[data-ack]').forEach(b => b.onclick = () => { b.disabled = true; ack({ ids: [b.dataset.ack] }); });
    host.querySelectorAll('[data-sel]').forEach(c => c.onchange = () => { c.checked ? sel.add(c.dataset.sel) : sel.delete(c.dataset.sel); const b = host.querySelector('#uiaAckSel'); if (b) b.disabled = !sel.size; });
    const q = id => host.querySelector(id);
    q('#uiaAll').onchange = e => { u.uiaShowAcked = e.target.checked; render(s, u, host); };
    q('#uiaRef').onclick = () => load(s, u, true);
    if (q('#uiaAckSel')) q('#uiaAckSel').onclick = () => ack({ ids: [...sel] });
    if (q('#uiaAckAll')) q('#uiaAckAll').onclick = async () => { if (await UX.confirm({ title: `Acknowledge all ${open.length} open Uiable alerts?`, ok: 'Acknowledge all' })) ack({ all: true }); };
    if (q('#uiaTok')) q('#uiaTok').onclick = () => tokenDialog(s, u);
  }
  function tokenDialog(s, u) {
    const m = el(`<div class="modal-bg"><div class="modal" style="width:min(520px,100%)"><header><h3 class="grow">Uiable API token</h3></header><div class="body">
      <p class="small">In Uiable, open <b>Settings → API tokens</b>, create a token with the <b>admin</b> role and full (not read-only) scope, and paste it here. Connect stores it encrypted with this server and sends it to Uiable over SSH on stdin — it never appears in a command line.</p>
      <label class="field"><span>Token</span><input id="uiaT" type="password" class="mono" autocomplete="off" placeholder="uk_…"></label><p class="err-t small" id="uiaE" role="alert"></p></div>
      <footer>${s.has_uiableToken ? '<button class="danger" id="rm">Remove token</button>' : ''}<button id="c">Cancel</button><span class="spacer"></span><button class="primary" id="ok">Check and save</button></footer></div></div>`);
    document.body.append(m); const close = () => m.remove(); m.querySelector('#c').onclick = close; m.querySelector('#uiaT').focus();
    const done = async has => { s.has_uiableToken = has; try { await refresh(); } catch {} close(); u.uiAlerts = null; u.uiaAt = 0; const host = document.querySelector(`#uiAl[data-srv="${s.id}"]`); if (host) render(s, u, host); };
    m.querySelector('#ok').onclick = async () => { const b = m.querySelector('#ok'); b.disabled = true; b.textContent = 'Checking…';
      try { await uc.call('uiable:alerts', s.id, 'token', { token: m.querySelector('#uiaT').value, port: port(s) }); toast('Uiable token saved'); await done(true); }
      catch (e) { m.querySelector('#uiaE').textContent = e.message; b.disabled = false; b.textContent = 'Check and save'; } };
    const rm = m.querySelector('#rm'); if (rm) rm.onclick = async () => { await uc.call('uiable:alerts', s.id, 'token', { token: null }); toast('Uiable token removed'); await done(false); };
  }
  return { render, load, tokenDialog };
})();
if (typeof window !== 'undefined') window.UIA = UIA;
