'use strict';
// P1: recreate any container (compose services via compose, others by rebuilding `docker run` from inspect),
// image management, and compose stacks. Sits beside the Containers tab (containers.js) and reuses CT.run.
(function (root) {
  const shq = s => "'" + String(s).replace(/'/g, "'\\''") + "'";
  const shellJoin = a => a.map(x => /^[A-Za-z0-9_\/.:=@%+,-]+$/.test(x) ? x : shq(x)).join(' ');
  const sameArr = (a, b) => JSON.stringify(a || null) === JSON.stringify(b || null);
  // inspect (container) + image inspect -> `docker run` argv that recreates it with the same settings
  function runArgsFromInspect(info, img = {}) {
    const C = info.Config || {}, H = info.HostConfig || {}, IC = img.Config || {}, a = ['run', '-d'];
    const name = String(info.Name || '').replace(/^\//, ''); if (name) a.push('--name', name);
    const rp = H.RestartPolicy || {}; if (rp.Name && rp.Name !== 'no') a.push('--restart', rp.Name + (rp.Name === 'on-failure' && rp.MaximumRetryCount ? ':' + rp.MaximumRetryCount : ''));
    const nm = H.NetworkMode; if (nm && !['default', 'bridge'].includes(nm)) a.push('--network', nm);
    if (C.Hostname && !(info.Id || '').startsWith(C.Hostname) && !(nm || '').startsWith('container:') && nm !== 'host') a.push('--hostname', C.Hostname);
    if (C.User && C.User !== (IC.User || '')) a.push('--user', C.User);
    if (C.WorkingDir && C.WorkingDir !== (IC.WorkingDir || '')) a.push('--workdir', C.WorkingDir);
    for (const [cp, binds] of Object.entries(H.PortBindings || {})) { const port = cp.replace(/\/tcp$/, '');
      for (const b of binds && binds.length ? binds : [{}]) a.push('-p', b.HostIp && !['0.0.0.0', '::'].includes(b.HostIp) ? `${b.HostIp}:${b.HostPort || ''}:${port}` : b.HostPort ? `${b.HostPort}:${port}` : port); }
    if (H.PublishAllPorts) a.push('-P');
    for (const m of info.Mounts || []) { const ro = m.RW === false ? ':ro' : '';
      if (m.Type === 'bind') a.push('-v', `${m.Source}:${m.Destination}${ro}`); else if (m.Type === 'volume' && m.Name) a.push('-v', `${m.Name}:${m.Destination}${ro}`); else if (m.Type === 'tmpfs') a.push('--tmpfs', m.Destination); }
    const imgEnv = new Set(IC.Env || []); for (const e of C.Env || []) if (!imgEnv.has(e)) a.push('-e', e);
    const imgLab = IC.Labels || {}; for (const [k, v] of Object.entries(C.Labels || {})) if (imgLab[k] !== v && !k.startsWith('com.docker.compose.')) a.push('--label', `${k}=${v}`);
    if (H.Privileged) a.push('--privileged');
    for (const c of H.CapAdd || []) a.push('--cap-add', c); for (const c of H.CapDrop || []) a.push('--cap-drop', c);
    for (const d of H.Devices || []) a.push('--device', `${d.PathOnHost}:${d.PathInContainer}${d.CgroupPermissions && d.CgroupPermissions !== 'rwm' ? ':' + d.CgroupPermissions : ''}`);
    for (const h of H.ExtraHosts || []) a.push('--add-host', h); for (const d of H.Dns || []) a.push('--dns', d);
    if (H.Memory) a.push('--memory', String(H.Memory)); if (H.NanoCpus) a.push('--cpus', String(H.NanoCpus / 1e9));
    if (H.ShmSize && H.ShmSize !== 67108864) a.push('--shm-size', String(H.ShmSize));
    if (H.LogConfig && H.LogConfig.Type && H.LogConfig.Type !== 'json-file') { a.push('--log-driver', H.LogConfig.Type); for (const [k, v] of Object.entries(H.LogConfig.Config || {})) a.push('--log-opt', `${k}=${v}`); }
    if (H.Init) a.push('--init'); if (C.Tty) a.push('-t'); if (C.OpenStdin) a.push('-i');
    const ep = C.Entrypoint, cmd = C.Cmd, epChanged = !sameArr(ep, IC.Entrypoint);
    if (epChanged && Array.isArray(ep) && ep.length) a.push('--entrypoint', ep[0]);
    a.push(C.Image || img.RepoTags?.[0] || info.Image);
    if (epChanged && Array.isArray(ep) && ep.length > 1) a.push(...ep.slice(1));
    if (epChanged || !sameArr(cmd, IC.Cmd)) a.push(...(cmd || []));
    return a;
  }
  // `compose ls --format json` (array) and `image ls --format '{{json .}}'` (lines)
  const parseStacks = out => { try { const j = JSON.parse(String(out).trim() || '[]'); return (Array.isArray(j) ? j : []).map(x => ({ name: x.Name, status: x.Status || '', files: String(x.ConfigFiles || '').split(',').filter(Boolean) })); } catch { return []; } };
  const parseImages = out => String(out).split('\n').map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean)
    .map(x => ({ repo: x.Repository, tag: x.Tag, id: String(x.ID || '').replace(/^sha256:/, ''), size: x.Size || '', created: x.CreatedSince || x.CreatedAt || '', ref: x.Repository && x.Repository !== '<none>' ? `${x.Repository}${x.Tag && x.Tag !== '<none>' ? ':' + x.Tag : ''}` : String(x.ID || '').replace(/^sha256:/, '').slice(0, 12) }));
  const imageInUse = (img, cs) => cs.some(c => c.image === img.ref || (img.tag === 'latest' && c.image === img.repo) || (img.id && (c.image.replace(/^sha256:/, '').startsWith(img.id.slice(0, 12)))));
  const stackCmd = (st, verb) => `compose -p ${shq(st.name)} ${st.files.map(f => '-f ' + shq(f)).join(' ')} ${verb}`.replace(/\s+/g, ' ').trim();
  const api = { runArgsFromInspect, shellJoin, parseStacks, parseImages, imageInUse, stackCmd };
  if (typeof module === 'object' && module.exports) { module.exports = api; return; }

  // ---------------- UI ----------------
  const run = (s, args, o) => CT.run(s, args, o);
  const logModal = title => { const o = el(`<div class="modal-bg"><div class="modal" style="width:min(720px,100%)"><header><h3 class="grow">${esc(title)}</h3><span class="muted small" id="lgS" aria-live="polite">Working…</span></header><div class="body"><pre class="mono small dk-log" id="lgO"></pre></div><footer><span class="spacer"></span><button id="c">Close</button></footer></div></div>`);
    document.body.append(o); o.querySelector('#c').onclick = () => o.remove(); const O = o.querySelector('#lgO');
    return { add: t => { O.textContent += (O.textContent ? '\n' : '') + String(t).trim(); O.scrollTop = 1e9; }, status: t => { o.querySelector('#lgS').textContent = t; } }; }
  async function recreate(s, c, after) {
    let info, img = {}; try { info = JSON.parse(await run(s, 'inspect ' + c.id))[0]; } catch (e) { return toast(e.message, true); }
    try { img = JSON.parse(await run(s, 'image inspect ' + shq(info.Config.Image)))[0] || {}; } catch {}
    const argv = runArgsFromInspect(info, img), name = String(info.Name).replace(/^\//, ''), wasRunning = info.State && info.State.Running;
    const m = el(`<div class="modal-bg"><div class="modal" style="width:min(760px,100%)"><header><h3 class="grow">Recreate ${esc(name)}</h3></header><div class="body">
      <p class="small">Connect pulls <span class="mono">${esc(info.Config.Image)}</span>, renames the current container, and starts a new one with the same settings. Check the command; edit it if something's missing. If the new container fails to start, the old one is put back.</p>
      <label class="field"><span>docker</span><textarea id="rcA" rows="6" class="mono small" spellcheck="false">${esc(shellJoin(argv))}</textarea></label>
      <label class="row small" style="gap:8px"><input type="checkbox" id="rcP" ${/^sha256:/.test(info.Config.Image) ? 'disabled' : 'checked'}> Pull the image first</label>
      <label class="row small" style="gap:8px"><input type="checkbox" id="rcK"> Keep the old container (renamed and stopped) instead of removing it</label></div>
      <footer><button id="c">Cancel</button><span class="spacer"></span><button class="primary" id="ok">Recreate</button></footer></div></div>`);
    m.classList.add('dk-rc'); document.body.append(m); m.querySelector('#c').onclick = () => m.remove();
    m.querySelector('#ok').onclick = async () => { const args = m.querySelector('#rcA').value.trim().replace(/^docker\s+/, '').replace(/\s*\n\s*/g, ' '), pull = m.querySelector('#rcP').checked, keep = m.querySelector('#rcK').checked;
      if (!/^run\s/.test(args) || !/--name\s/.test(args)) return toast('The command must be a docker run with --name', true); m.remove();
      const L = logModal(`Recreating ${name}`), old = `${name}-old-${Date.now().toString(36)}`; let renamed = false;
      try { if (pull) { L.status('Pulling…'); L.add(await run(s, `pull ${shq(info.Config.Image)} 2>&1`, { timeout: 600000 })); }
        L.status('Replacing…'); await run(s, `rename ${shq(name)} ${shq(old)}`); renamed = true; L.add(`Renamed ${name} → ${old}`);
        if (wasRunning) { await run(s, `stop ${shq(old)}`, { timeout: 120000 }); L.add(`Stopped ${old}`); }
        const id = (await run(s, args + ' 2>&1', { timeout: 300000 })).trim(); L.add(`Started ${name} ${id.slice(0, 12)}`);
        if (!keep) { await run(s, `rm ${shq(old)}`); L.add(`Removed ${old}`); }
        L.status('Done'); UX.notify({ kind: 'action', title: `Recreated ${name}`, srv: s.id, tab: 'containers' }); }
      catch (e) { L.add('Error: ' + e.message); L.status('Failed — restoring');
        if (renamed) { try { await run(s, `rm -f ${shq(name)} 2>/dev/null; true`).catch(() => {}); await run(s, `rename ${shq(old)} ${shq(name)}`); if (wasRunning) await run(s, `start ${shq(name)}`); L.add(`Restored the original ${name}`); L.status('Failed — original restored'); } catch (e2) { L.add('Restore failed: ' + e2.message + ` — the old container is ${old}`); } }
        toast(`Recreate failed: ${e.message}`, true); }
      after && after(); };
  }
  async function imagesView(s, u, P, redraw) {
    P.innerHTML = UX.skel.lines(5); let imgs;
    try { imgs = parseImages(await run(s, "image ls --format '{{json .}}'")); if (!u.containers) await CT.list(s); } catch (e) { P.innerHTML = `<p class="pill err">${esc(e.message)}</p>`; return; }
    const cs = u.containers || [];
    P.innerHTML = `<div class="dk-bar"><input id="dkPull" class="mono" placeholder="image to pull, e.g. nginx:1.27" aria-label="Image to pull"><button class="sm primary" id="dkPullB">Pull</button><span class="spacer"></span><span class="muted small">${imgs.length} image${imgs.length === 1 ? '' : 's'}</span><button class="sm danger" id="dkPrune">Prune unused…</button></div>
      <table class="list dk-tbl"><thead><tr><th scope="col">Image</th><th scope="col">ID</th><th scope="col">Size</th><th scope="col">Created</th><th scope="col">Used by</th><th scope="col"><span class="sr-only">Actions</span></th></tr></thead><tbody>${imgs.map((im, i) => { const users = cs.filter(c => imageInUse(im, [c]));
        return `<tr><td class="mono">${esc(im.ref)}</td><td class="mono muted">${esc(im.id.slice(0, 12))}</td><td>${esc(im.size)}</td><td class="muted">${esc(im.created)}</td><td>${users.length ? users.map(c => `<span class="pill small">${esc(c.name)}</span>`).join(' ') : '<span class="muted">unused</span>'}</td>
        <td class="dk-acts">${im.repo !== '<none>' ? `<button class="sm" data-pull="${i}">Pull</button>` : ''}<button class="sm danger" data-rm="${i}" ${users.length ? 'disabled title="In use by a container"' : ''}>Remove</button></td></tr>`; }).join('')}</tbody></table>`;
    const pull = async ref => { const L = logModal(`Pulling ${ref}`); try { L.add(await run(s, `pull ${shq(ref)} 2>&1`, { timeout: 600000 })); L.status('Done'); } catch (e) { L.add(e.message); L.status('Failed'); } redraw(); };
    P.querySelector('#dkPullB').onclick = () => { const r = P.querySelector('#dkPull').value.trim(); if (!/^[\w.\/:@-]+$/.test(r)) return toast('Enter an image name like nginx:1.27', true); pull(r); };
    P.querySelectorAll('[data-pull]').forEach(b => b.onclick = () => pull(imgs[+b.dataset.pull].ref));
    P.querySelectorAll('[data-rm]').forEach(b => b.onclick = async () => { const im = imgs[+b.dataset.rm]; if (!await UX.confirm({ title: `Remove ${im.ref}?`, danger: true, ok: 'Remove image', body: `<p>Runs <span class="mono">docker image rm ${esc(im.ref)}</span>.</p>` })) return;
      try { await run(s, `image rm ${shq(im.repo !== '<none>' ? im.ref : im.id)}`); toast(`Removed ${im.ref}`); } catch (e) { toast(e.message, true); } redraw(); });
    P.querySelector('#dkPrune').onclick = async () => { const n = imgs.filter(im => !imageInUse(im, cs)).length; if (!n) return toast('Every image is in use');
      if (!await UX.confirm({ title: 'Prune unused images?', danger: true, ok: `Remove unused images`, typed: 'prune', body: `<p>Removes images no container uses (<span class="mono">docker image prune -a -f</span>) — about <b>${n}</b>. They'll be downloaded again if you need them.</p>` })) return;
      try { const out = await run(s, 'image prune -a -f', { timeout: 300000 }); const m = /Total reclaimed space:\s*(.+)/.exec(out); toast('Pruned images' + (m ? ' · ' + m[1] : '')); } catch (e) { toast(e.message, true); } redraw(); };
  }
  async function stacksView(s, u, P, redraw) {
    P.innerHTML = UX.skel.lines(4); let st;
    try { st = parseStacks(await run(s, 'compose ls -a --format json')); if (!u.containers) await CT.list(s); } catch (e) { P.innerHTML = `<p class="pill err">${esc(/unknown|not a docker command|compose/i.test(e.message) ? 'Docker Compose v2 isn\'t available on this server (docker compose ls failed): ' + e.message : e.message)}</p>`; return; }
    const cs = u.containers || [], svc = n => cs.filter(c => /(^|,)com\.docker\.compose\.project=([^,]*)/.exec(c.labels || '')?.[2] === n);
    if (!st.length) { P.innerHTML = ''; P.append(UX.empty({ ico: 'box', title: 'No compose stacks', text: 'Projects started with docker compose show up here.' })); return; }
    P.innerHTML = `<div class="dk-stacks">${st.map((x, i) => `<div class="dk-stack"><div class="row"><b class="grow">${esc(x.name)}</b><span class="pill small ${/running/.test(x.status) ? 'ok' : ''}">${esc(x.status)}</span></div>
      <div class="muted small mono ellipsis">${esc(x.files.join(', ') || '(no compose file recorded)')}</div>
      <div class="dk-svcs">${svc(x.name).map(c => `<span class="pill small"><span class="ct-dot st-${esc(c.state)}"></span> ${esc(c.name)}</span>`).join(' ') || '<span class="muted small">no containers</span>'}</div>
      <div class="row dk-acts"><button class="sm primary" data-v="up -d" data-i="${i}">▶ Up</button><button class="sm" data-v="stop" data-i="${i}">■ Stop</button><button class="sm" data-v="restart" data-i="${i}">⟳ Restart</button><button class="sm" data-v="pull" data-i="${i}">Pull &amp; redeploy</button><span class="spacer"></span><button class="sm danger" data-v="down" data-i="${i}">Down…</button></div></div>`).join('')}</div>`;
    P.querySelectorAll('[data-v]').forEach(b => b.onclick = async () => { const x = st[+b.dataset.i], v = b.dataset.v;
      if (v === 'down' && !await UX.confirm({ title: `Take ${x.name} down?`, danger: true, ok: 'Down', body: `<p>Stops and removes the stack's containers and networks (<span class="mono">docker compose down</span>). Volumes are kept.</p>` })) return;
      if (!x.files.length && v !== 'stop' && v !== 'down' && v !== 'restart') return toast('This stack has no compose file recorded, so it can only be stopped, restarted or taken down', true);
      const L = logModal(`${x.name}: ${v === 'pull' ? 'pull & redeploy' : v}`);
      try { if (v === 'pull') { L.add(await run(s, stackCmd(x, 'pull') + ' 2>&1', { timeout: 600000 })); L.add(await run(s, stackCmd(x, 'up -d') + ' 2>&1', { timeout: 300000 })); }
        else L.add(await run(s, stackCmd(x, v) + ' 2>&1', { timeout: 300000 })); L.status('Done'); UX.notify({ kind: 'action', title: `${x.name}: ${v}`, srv: s.id, tab: 'containers' }); }
      catch (e) { L.add(e.message); L.status('Failed'); }
      u.ctAt = 0; await CT.list(s).catch(() => {}); redraw(); });
  }
  // mode bar for the Containers tab: Containers | Images | Stacks
  function modeBar(u) { return `<div class="seg dk-mode" role="tablist" aria-label="Docker">${[['containers', 'Containers'], ['images', 'Images'], ['stacks', 'Stacks']].map(([k, l]) => `<button type="button" role="tab" data-dkm="${k}" aria-selected="${u.ctMode === k}" class="${u.ctMode === k ? 'active' : ''}">${l}</button>`).join('')}</div>`; }
  function view(s, u, v, rerender) {
    v.innerHTML = `<div class="ct-wrap"><div class="ct-bar">${modeBar(u)}<span class="spacer"></span><button type="button" class="sm" id="dkRef">⟳ Refresh</button></div><div class="dk-body" id="dkP"></div></div>`;
    v.querySelectorAll('[data-dkm]').forEach(b => b.onclick = () => { u.ctMode = b.dataset.dkm; rerender(); });
    const P = v.querySelector('#dkP'), draw = () => (u.ctMode === 'images' ? imagesView : stacksView)(s, u, P, draw);
    v.querySelector('#dkRef').onclick = draw; draw();
  }
  root.DKX = { ...api, recreate, view, modeBar };
})(typeof window !== 'undefined' ? window : globalThis);
