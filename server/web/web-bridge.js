'use strict';
// Docker/web replacement for the Electron preload (window.uc): calls go to the container over HTTP, events over SSE.
(function () {
  const listeners = [], emit = d => listeners.forEach(fn => { try { fn(d); } catch (e) { console.error(e); } });
  const post = (url, o) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(o), credentials: 'same-origin' });
  const BACKOFF = [250, 500, 1000, 2000, 5000, 10000];
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  // ---- link state: a small "Reconnecting…" pill while sends or the event stream are failing
  const link = { send: true, events: true, attempt: 0 };
  const pill = () => { const bad = !link.send || !link.events; let el = document.getElementById('ucLink');
    if (!bad) { if (el) el.remove(); return; }
    if (!el) { el = document.createElement('div'); el.id = 'ucLink'; el.setAttribute('role', 'status'); el.setAttribute('aria-live', 'polite'); (document.body || document.documentElement).append(el); }
    el.textContent = `Reconnecting to Uiable Connect${link.attempt > 1 ? ` (attempt ${link.attempt})` : ''}… Typing is kept and sent in order.`; };
  const setLink = (k, v) => { if (link[k] === v) return; link[k] = v; if (v && link.send && link.events) link.attempt = 0; pill(); emit({ ev: 'web-link', ok: link.send && link.events }); };
  // ---- events: Server-Sent Events with sequence numbers. The browser reconnects by itself and sends Last-Event-ID,
  // so the server replays what was missed from its ring buffer; duplicates are dropped here by sequence number.
  let lastQ = 0, boot = null;
  const es = new EventSource('api/events');
  es.onopen = () => setLink('events', true);
  es.onerror = () => { link.attempt++; setLink('events', false); pill(); };
  es.onmessage = e => { let d; try { d = JSON.parse(e.data); } catch { return; }
    if (d.b && boot && d.b !== boot) { lastQ = 0; } if (d.b) boot = d.b;
    if (d.ev === 'resync') { lastQ = d.q || 0; emit({ ev: 'resync' }); return; } // too far behind / server restarted: the UI refreshes
    if (d.q) { if (d.q <= lastQ) return; lastQ = d.q; }
    delete d.q; delete d.b; emit(d); };
  // ---- keystrokes etc.: queued and sent in order. A batch stays at the head of the queue until the server accepts it
  // (r.ok); failures retry with backoff. Each batch has a number so a retry after a lost response isn't typed twice.
  const cid = (crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2) + Date.now());
  let q = [], busy = false, n = 0, inflight = null;
  const flush = async () => { if (busy) return; busy = true; let tries = 0;
    try {
      while (q.length || inflight) {
        if (!inflight) { inflight = { n: ++n, b: q.splice(0, 2000) }; }
        let ok = false;
        try { const r = await post('api/send', { c: cid, n: inflight.n, b: inflight.b });
          if (r.status === 401) { location.href = 'login'; return; }
          ok = r.ok; } catch { ok = false; }
        if (ok) { inflight = null; tries = 0; setLink('send', true); continue; }
        link.attempt = Math.max(link.attempt, ++tries); setLink('send', false); pill();
        await sleep(BACKOFF[Math.min(tries - 1, BACKOFF.length - 1)]);
      }
    } finally { busy = false; } };
  window.UC_WEB_LINK = { link, flush, get queued() { return q.length + (inflight ? inflight.b.length : 0); } };
  // ---- C8 transfer helpers
  const xfers = new Map(); // cx -> { ac: AbortController, keep }
  async function tailMatches(f, pc) { if (!(crypto && crypto.subtle)) return false; // needs a secure context (localhost / HTTPS)
    const b = await f.slice(pc.size - pc.tail, pc.size).arrayBuffer(); const h = [...new Uint8Array(await crypto.subtle.digest('SHA-256', b))].map(x => x.toString(16).padStart(2, '0')).join(''); return h === pc.sha256; }
  const BIG = 1.5 * 1024 ** 3; // above this, let the browser's own download manager handle it (no in-memory buffer)
  async function streamDownload(id, p, sudo) {
    const url = `api/download?id=${encodeURIComponent(id)}&path=${encodeURIComponent(p)}${sudo ? '&sudo=1' : ''}`, cx = 'd' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const ac = new AbortController(); xfers.set(cx, { ac, keep: false }); const name0 = p.split('/').filter(Boolean).pop() || 'download';
    try { const r = await fetch(url, { credentials: 'same-origin', signal: ac.signal });
      if (r.status === 401) { location.href = 'login'; throw new Error('Signed out'); } if (!r.ok) throw new Error((await r.text()) || 'Download failed');
      const tot = Number(r.headers.get('content-length')) || 0, cd = r.headers.get('content-disposition') || '';
      const name = decodeURIComponent((/filename\*=UTF-8''([^;]+)/.exec(cd) || /filename="([^"]+)"/.exec(cd) || [])[1] || name0);
      if (tot > BIG || !r.body || !r.body.getReader) { ac.abort(); const a = document.createElement('a'); a.href = url; a.download = ''; document.body.append(a); a.click(); a.remove(); return; }
      const rd = r.body.getReader(), parts = []; let t = 0, last = 0;
      for (;;) { const { done, value } = await rd.read(); if (done) break; parts.push(value); t += value.length;
        if (Date.now() - last > 200) { last = Date.now(); emit({ id, ev: 'progress', name, t, tot, cx }); } }
      emit({ id, ev: 'progress', name, t, tot: tot || t, cx });
      const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob(parts)); a.download = name; document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 10000); }
    catch (e) { if (ac.signal.aborted && xfers.has(cx)) throw new Error('Cancelled'); throw e; }
    finally { xfers.delete(cx); } }
  const L = {
    'key:pick': () => new Promise(res => { const i = document.createElement('input'); i.type = 'file';
      i.onchange = async () => { const f = i.files[0]; res(f ? { name: f.name, text: await f.text() } : null); }; i.click(); }),
    // C8: uploads resume from a kept partial (checked by size + SHA-256 of its tail), downloads stream with progress;
    // both cancel through fs:cancel(cx, keep) like the desktop app.
    'fs:upload': async (id, files, dir, sudo) => { for (const f of files) { if (!(f instanceof File)) continue;
      const dest = (dir.endsWith('/') ? dir : dir + '/') + f.name, cx = 'w' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      let off = 0; if (!sudo) { try { const pc = await remote('fs:partCheck', [id, dest]); if (pc.size && pc.size < f.size && await tailMatches(f, pc)) off = pc.size; } catch {} }
      const ac = new AbortController(); xfers.set(cx, { ac, id, dest, keep: false });
      emit({ id, ev: 'progress', name: f.name, t: off, tot: f.size, from: off, cx, rz: sudo ? 0 : 1 });
      try { const r = await fetch(`api/upload?id=${encodeURIComponent(id)}&path=${encodeURIComponent(dest)}${sudo ? '&sudo=1' : ''}&cx=${cx}${off ? '&offset=' + off : ''}`, { method: 'POST', body: off ? f.slice(off) : f, credentials: 'same-origin', signal: ac.signal });
        const j = await r.json(); if (!j.ok) throw new Error(j.error); }
      catch (e) { const x = xfers.get(cx); if (ac.signal.aborted) { if (!x || !x.keep) await remote('fs:dropPart', [id, dest]).catch(() => {}); throw new Error(x && x.keep ? 'Cancelled — the partial file was kept; upload it again to resume' : 'Cancelled'); } throw e; }
      finally { xfers.delete(cx); } } return true; },
    'fs:download': async (id, remotes, sudo) => { for (const p of remotes) await streamDownload(id, p, sudo); return null; },
    'fs:cancel': async (cx, keep) => { const x = xfers.get(cx); if (x) { x.keep = !!keep; x.ac.abort(); return true; } return remote('fs:cancel', [cx, keep]); },
    'file:save': async (name, text) => { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], { type: 'application/octet-stream' })); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000); return name; },
    'notify:permission': async () => 'Notification' in window && (Notification.permission === 'granted' || (await Notification.requestPermission()) === 'granted'),
    'notify': async ({ title, body }) => { if (!('Notification' in window) || Notification.permission !== 'granted') return false; const n = new Notification(title, { body, icon: 'favicon.svg' }); n.onclick = () => { window.focus(); n.close(); }; return true; },
    'app:open': async url => { if (/^https:\/\/github\.com\//.test(url)) window.open(url, '_blank', 'noopener'); },
    // The tunnel is the Connect server's Uiable proxy on a published port of this same host. For a new tab, open the
    // window synchronously (still inside the click) so popup blockers allow it, then point it at the dashboard.
    'uiable:open': async (id, mode, port) => { const tab = mode === 'browser' || mode === 'window';
      const w = tab ? window.open('', '_blank') : null; if (w) { try { w.opener = null; w.document.title = 'Uiable…'; } catch {} }
      let r; try { r = await remote('uiable:open', [id, mode, port]); } catch (e) { if (w) w.close(); throw e; }
      const host = location.hostname.includes(':') && !location.hostname.startsWith('[') ? `[${location.hostname}]` : location.hostname;
      const url = `http://${host}:${r.port}/`; // the proxy speaks plain HTTP (put your own TLS proxy in front for HTTPS)
      if (tab) { if (w) w.location.replace(url); else window.open(url, '_blank', 'noopener'); }
      return url; },
  };
  async function remote(ch, a) { const r = await post('api/call', { ch, a }); if (r.status === 401) { location.href = 'login'; throw new Error('Signed out'); }
    const j = await r.json(); if (!j.ok) throw new Error(j.error); return j.data; }
  window.UC_WEB = true;
  window.uc = { call: (ch, ...a) => L[ch] ? L[ch](...a) : remote(ch, a), send: (ch, ...a) => { q.push([ch, ...a]); flush(); }, on: fn => listeners.push(fn), pathFor: f => f };
})();
