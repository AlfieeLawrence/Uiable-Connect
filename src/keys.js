'use strict';
// C9: SSH key vault UI — generate ed25519 keys, import, copy/save the public key, install on a server
// (like ssh-copy-id, optionally switching it to key sign-in), and ssh config import on web (file) / mobile (paste).
const KEYS = (() => {
  const e = s => esc(String(s ?? ''));
  const has = () => typeof APP !== 'undefined' && APP.platform !== 'mobile'; // the vault lives in the desktop app / Docker server
  const modal = (html, w = 560) => { const m = el(`<div class="modal-bg"><div class="modal" style="width:min(${w}px,100%)">${html}</div></div>`); document.body.append(m); return m; };
  const copy = async t => { try { await navigator.clipboard.writeText(t); toast('Public key copied'); } catch { try { await uc.call('clip:write', t); toast('Public key copied'); } catch { toast('Copy failed', true); } } };
  const when = t => t ? new Date(t).toLocaleDateString('en-GB') : '';
  async function dialog() {
    let list = []; try { list = await uc.call('keys:list'); } catch (er) { return toast(er.message, true); }
    const conn = (typeof servers !== 'undefined' ? servers : []).filter(s => s.connected && (!s.connType || s.connType === 'ssh'));
    const m = modal(`<header><h3 class="grow">SSH keys</h3></header><div class="body">
      <p class="small muted">Keys are stored encrypted with your other secrets. Generate one per device, add it to your servers, and stop using passwords.</p>
      <div class="kv-list">${list.map(k => `<div class="kv-row" data-id="${e(k.id)}"><div class="grow" style="min-width:0"><b>${e(k.name)}</b> <span class="pill small">${e(k.type.replace('ssh-', ''))}</span>${k.has_passphrase ? ' <span class="pill small">passphrase</span>' : ''}
        <div class="muted small mono ellipsis">${e(k.fingerprint)} · added ${e(when(k.created))}</div></div>
        <button class="sm" data-a="copy">Copy public key</button><button class="sm" data-a="save">Save .pub</button><button class="sm" data-a="inst" ${conn.length ? '' : 'disabled title="Connect to a server first"'}>Install on server…</button><button class="sm danger" data-a="del" aria-label="Delete key">✕</button></div>`).join('') || '<p class="muted">No keys yet.</p>'}</div>
      <div class="msec">Generate a new key</div>
      <div class="row"><label class="field grow"><span>Name</span><input id="kgN" placeholder="e.g. laptop-2026" value="${e(`connect-${(APP.platform || 'app')}-${new Date().toISOString().slice(0, 10)}`)}"></label>
        <label class="field grow"><span>Passphrase (optional)</span><input id="kgP" type="password" autocomplete="new-password"></label></div>
      <div class="row" style="margin-bottom:10px"><button class="primary sm" id="kgGo">Generate ed25519 key</button><span class="spacer"></span><button class="sm" id="kiGo">Import a private key…</button></div>
    </div><footer><span class="spacer"></span><button id="c">Close</button></footer>`);
    m.classList.add('kv-modal'); m.querySelector('#c').onclick = () => m.remove();
    m.querySelector('#kgGo').onclick = async () => { const b = m.querySelector('#kgGo'); b.disabled = true;
      try { const r = await uc.call('keys:generate', { name: m.querySelector('#kgN').value.trim(), passphrase: m.querySelector('#kgP').value }); toast('Key generated · ' + r.fingerprint); m.remove(); dialog(); } catch (er) { toast(er.message, true); b.disabled = false; } };
    m.querySelector('#kiGo').onclick = () => { m.remove(); importDialog(); };
    m.querySelectorAll('.kv-row').forEach(r => { const k = list.find(x => x.id === r.dataset.id);
      r.querySelector('[data-a=copy]').onclick = () => copy(k.publicKey);
      r.querySelector('[data-a=save]').onclick = () => uc.call('file:save', (k.name || 'key').replace(/[^\w.-]+/g, '_') + '.pub', k.publicKey + '\n').catch(er => toast(er.message, true));
      r.querySelector('[data-a=inst]').onclick = () => { m.remove(); installDialog(k, conn); };
      r.querySelector('[data-a=del]').onclick = async () => { if (!await UX.confirm({ title: `Delete the key "${k.name}"?`, danger: true, ok: 'Delete key', body: '<p>Connections that already copied it keep working. Servers that have it in authorized_keys keep it until you remove it there.</p>' })) return; await uc.call('keys:delete', k.id); m.remove(); dialog(); }; });
  }
  function importDialog() {
    const m = modal(`<header><h3 class="grow">Import a private key</h3></header><div class="body">
      <label class="field"><span>Name</span><input id="kiN" placeholder="e.g. work laptop"></label>
      <label class="field"><span>Private key</span><textarea id="kiK" rows="6" class="mono" placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"></textarea></label>
      <div class="row" style="margin:-4px 0 10px"><button class="sm" id="kiF">Choose key file…</button></div>
      <label class="field"><span>Passphrase (if the key has one)</span><input id="kiP" type="password"></label></div>
      <footer><button id="c">Cancel</button><span class="spacer"></span><button class="primary" id="ok">Import</button></footer>`, 520);
    m.querySelector('#c').onclick = () => { m.remove(); dialog(); };
    m.querySelector('#kiF').onclick = async () => { const k = await uc.call('key:pick').catch(() => null); if (k) { m.querySelector('#kiK').value = k.text; if (!m.querySelector('#kiN').value) m.querySelector('#kiN').value = k.name; } };
    m.querySelector('#ok').onclick = async () => { try { const r = await uc.call('keys:import', { name: m.querySelector('#kiN').value.trim(), privateKey: m.querySelector('#kiK').value.trim() + '\n', passphrase: m.querySelector('#kiP').value });
      toast('Key imported · ' + r.fingerprint); m.remove(); dialog(); } catch (er) { toast(er.message, true); } };
  }
  function installDialog(k, conn) {
    const m = modal(`<header><h3 class="grow">Install key on a server</h3></header><div class="body">
      <p class="small">Adds <b>${e(k.name)}</b> (<span class="mono">${e(k.fingerprint)}</span>) to <code>~/.ssh/authorized_keys</code> for the signed-in user, like <code>ssh-copy-id</code>. Nothing is added twice.</p>
      <label class="field"><span>Server</span><select id="kiS">${conn.map(s => `<option value="${e(s.id)}">${e(s.name || s.host)} · ${e(s.username || '')}@${e(s.host)}</option>`).join('')}</select></label>
      <label class="row small" style="gap:8px;margin:8px 0"><input type="checkbox" id="kiSw" checked> Then test signing in with the key and switch this connection to key sign-in (the saved password is removed)</label>
      <p class="small muted" id="kiR" aria-live="polite"></p></div>
      <footer><button id="c">Cancel</button><span class="spacer"></span><button class="primary" id="ok">Install key</button></footer>`, 540);
    m.classList.add('kv-inst');
    m.querySelector('#c').onclick = () => m.remove();
    m.querySelector('#ok').onclick = async () => { const b = m.querySelector('#ok'), out = m.querySelector('#kiR'); b.disabled = true; out.textContent = 'Installing…';
      try { const r = await uc.call('keys:install', m.querySelector('#kiS').value, k.id, m.querySelector('#kiSw').checked);
        out.innerHTML = r.switched ? '<span class="ok-t">✓ Key installed, key sign-in tested, and the connection now uses the key.</span>' : '<span class="ok-t">✓ Key installed.</span>';
        b.textContent = 'Done'; b.disabled = false; b.onclick = () => m.remove(); if (typeof refresh === 'function') refresh(); }
      catch (er) { out.innerHTML = `<span class="err-t">${e(er.message)}</span>`; b.disabled = false; } };
  }
  // editServer: "use a saved key" picker inside the key section
  async function editServer(m, s) { const box = m.querySelector('#kv'); if (!box || !has()) return;
    let list = []; try { list = await uc.call('keys:list'); } catch { return; } if (!list.length) return;
    box.innerHTML = `<label class="field"><span>Saved key</span><select id="kvs"><option value="">Paste or choose a key file below</option>${list.map(k => `<option value="${e(k.id)}">${e(k.name)} · ${e(k.fingerprint.slice(7, 19))}…</option>`).join('')}</select></label>`;
    box.querySelector('#kvs').onchange = ev => { const on = !!ev.target.value; m.querySelector('#key').closest('.field').classList.toggle('hidden', on); m.querySelector('#pick').closest('.row').classList.toggle('hidden', on); m.querySelector('#pp').closest('.field').classList.toggle('hidden', on); }; }
  // web: pick a file; mobile: paste. Resolves to the text, or null if cancelled.
  function configText() {
    if (APP.platform === 'web') return new Promise(res => { const i = document.createElement('input'); i.type = 'file'; i.onchange = async () => res(i.files[0] ? await i.files[0].text() : null); i.oncancel = () => res(null); i.click(); });
    return new Promise(res => { const m = modal(`<header><h3 class="grow">Paste your ssh config</h3></header><div class="body"><p class="small muted">Paste the contents of <code>~/.ssh/config</code>. Host, HostName, User and Port are imported; keys have to be added separately.</p>
      <textarea id="scT" rows="10" class="mono" placeholder="Host web-01&#10;  HostName 192.168.1.20&#10;  User alfie"></textarea></div><footer><button id="c">Cancel</button><span class="spacer"></span><button class="primary" id="ok">Import</button></footer>`, 520);
      m.querySelector('#c').onclick = () => { m.remove(); res(null); }; m.querySelector('#ok').onclick = () => { const t = m.querySelector('#scT').value; m.remove(); res(t); }; }); }
  function settings(m) { const body = m.querySelector('.body'); if (!body || !has()) return;
    body.insertAdjacentHTML('beforeend', `<div class="set-sec"><h4>SSH keys</h4><p class="small muted">Generate, import and install SSH keys.</p><div class="row set-btns"><button type="button" class="sm" id="kvB">SSH keys…</button></div></div>`);
    m.querySelector('#kvB').onclick = () => { m.remove(); dialog(); }; }
  return { dialog, importDialog, installDialog, editServer, configText, settings };
})();
