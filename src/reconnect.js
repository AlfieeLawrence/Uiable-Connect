'use strict';
// C1: auto-reconnect. A pure state machine (testable in Node) plus the renderer glue: banner with
// Reconnect now / Cancel, shells reopened in the same tabs with a note line, running forwards restarted.
(function (root) {
  const DELAYS = [1000, 2000, 5000, 10000, 30000];
  // errors that retrying can't fix: stop and show them
  const FATAL = /authentication|auth fail|all configured authentication|host key|fingerprint|permission denied|server not found|cancelled|no saved password|unknown host/i;
  function createReconnector({ connect, onState = () => {}, delays = DELAYS, maxMs = 10 * 60 * 1000, timers = { set: (f, d) => setTimeout(f, d), clear: t => clearTimeout(t) }, now = Date.now, fatal = e => FATAL.test(String(e && e.message || e)) } = {}) {
    const st = new Map();
    const pub = x => ({ id: x.id, status: x.status, attempt: x.attempt, nextAt: x.nextAt, error: x.error });
    const tell = x => onState(x.id, pub(x));
    const schedule = x => { const d = delays[Math.min(x.attempt, delays.length - 1)]; x.status = 'waiting'; x.nextAt = now() + d; x.t = timers.set(() => run(x), d); tell(x); };
    async function run(x) {
      if (st.get(x.id) !== x || x.status === 'connecting') return;
      timers.clear(x.t); x.status = 'connecting'; x.nextAt = null; tell(x);
      try { await connect(x.id, x.attempt + 1); if (st.get(x.id) !== x) return; st.delete(x.id); x.status = 'connected'; tell(x); }
      catch (e) { if (st.get(x.id) !== x) return; x.attempt++; x.error = String(e && e.message || e);
        if (fatal(e) || now() - x.started > maxMs) { x.status = 'failed'; tell(x); } else schedule(x); }
    }
    return {
      start(id) { if (st.has(id)) return false; const x = { id, attempt: 0, started: now(), status: 'waiting', error: null }; st.set(id, x); schedule(x); return true; },
      now(id) { const x = st.get(id); if (!x) return false; if (x.status === 'failed') { x.started = now(); } run(x); return true; },
      cancel(id) { const x = st.get(id); if (!x) return false; timers.clear(x.t); st.delete(id); x.status = 'cancelled'; tell(x); return true; },
      state(id) { const x = st.get(id); return x ? pub(x) : null; },
      active() { return [...st.keys()]; },
    };
  }
  const api = { createReconnector, DELAYS, FATAL };
  if (typeof module === 'object' && module.exports) { module.exports = api; return; }

  // ---------------- renderer glue (desktop, web and mobile share it) ----------------
  const R = createReconnector({ connect: (id, n) => reconnect(id, n), onState: (id, s) => banner(id, s) });
  const saved = new Map(); // id -> { fwds: [forward ids running before the drop] }
  const name = id => { const s = servers.find(x => x.id === id); return s ? (s.name || s.host) : 'server'; };
  const stamp = () => new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const note = (t, msg, colour = 33) => { try { t.term.write(`\r\n\x1b[${colour}m── ${msg} ──\x1b[0m\r\n`); } catch {} };
  // called by app.js on an unexpected 'closed' event; true = keep the tabs, we're reconnecting
  function lost(s, u, d) {
    if (!s || s.quick || d.manual || u.userClosed || s.autoReconnect === false || (s.connType && s.connType !== 'ssh')) return false;
    if (R.state(s.id)) return true;
    saved.set(s.id, { fwds: (s.fwdStatus || []).filter(f => f.active).map(f => f.id) });
    for (const g of termGroups(u)) { g.termUseSudo = false; for (const t of g.terms) { t.dead = true; note(t, `Connection lost at ${stamp()} — reconnecting…`); } }
    R.start(s.id); return true;
  }
  async function reconnect(id, n) {
    await uc.call('conn:connect', id);
    const u = S(id), s0 = servers.find(x => x.id === id) || {}, sv = saved.get(id) || { fwds: [] };
    for (const g of termGroups(u)) for (const t of g.terms) {
      try { await uc.call('shell:open', id, t.sid, t.term.cols, t.term.rows); t.dead = false;
        note(t, `Reconnected at ${stamp()} — this is a new shell; the old session${t.sudo ? ' (sudo is off now)' : ''} ended`, 32); t.sudo = false; }
      catch (e) { note(t, `Couldn't reopen this tab: ${e.message}`, 31); } }
    const fl = await uc.call('servers:list').catch(() => []); const cur = fl.find(x => x.id === id) || s0;
    let restarted = 0; for (const fid of sv.fwds) { const f = (cur.forwards || []).find(x => x.id === fid); if (!f || f.auto) continue;
      if ((cur.fwdStatus || []).find(x => x.id === fid)?.active) continue;
      try { await uc.call('fwd:start', id, f); restarted++; } catch (e) { toast(`Forward ${f.name || f.localPort}: ${e.message}`, true); } }
    saved.delete(id); toast(`Reconnected to ${name(id)}${restarted ? ` · ${restarted} forward${restarted > 1 ? 's' : ''} restarted` : ''}`);
    if (typeof refresh === 'function') refresh();
  }
  function bar() { let b = document.getElementById('reconBar'); if (!b) { b = document.createElement('div'); b.id = 'reconBar'; b.setAttribute('role', 'status'); b.setAttribute('aria-live', 'polite'); document.body.append(b); } return b; }
  const rows = new Map(); let tick = null;
  function draw() { const b = bar(); b.innerHTML = '';
    for (const [id, s] of rows) { const secs = s.nextAt ? Math.max(0, Math.ceil((s.nextAt - Date.now()) / 1000)) : 0;
      const msg = s.status === 'connecting' ? `Reconnecting to <b>${esc(name(id))}</b>…${s.attempt ? ` (attempt ${s.attempt + 1})` : ''}`
        : s.status === 'failed' ? `Couldn't reconnect to <b>${esc(name(id))}</b>: ${esc(s.error || '')}`
        : `Connection to <b>${esc(name(id))}</b> lost — reconnecting in ${secs}s${s.attempt ? ` (attempt ${s.attempt + 1})` : ''}${s.error ? `<span class="muted"> · ${esc(s.error)}</span>` : ''}`;
      const r = el(`<div class="recon-row ${s.status}"><span class="grow">${msg}</span><button class="sm" data-a="now">Reconnect now</button><button class="sm" data-a="x">${s.status === 'failed' ? 'Close' : 'Cancel'}</button></div>`);
      r.querySelector('[data-a=now]').disabled = s.status === 'connecting';
      r.querySelector('[data-a=now]').onclick = () => R.now(id);
      r.querySelector('[data-a=x]').onclick = () => { R.cancel(id); giveUp(id); };
      b.append(r); }
    b.classList.toggle('hidden', !rows.size); }
  function giveUp(id) { rows.delete(id); saved.delete(id); const u = S(id);
    for (const g of termGroups(u)) { for (const t of g.terms) { try { t.term.dispose(); t.node.remove(); } catch {} } g.terms = []; }
    draw(); if (typeof refresh === 'function') refresh(); }
  function banner(id, s) {
    if (s.status === 'connected') rows.delete(id); else if (s.status === 'cancelled') rows.delete(id); else rows.set(id, s);
    clearInterval(tick); if ([...rows.values()].some(x => x.status === 'waiting')) tick = setInterval(draw, 1000); draw(); }
  root.RECON = { lost, R, cancel: id => { if (R.cancel(id)) giveUp(id); }, active: id => !!R.state(id) };
})(typeof window !== 'undefined' ? window : globalThis);
