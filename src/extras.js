'use strict';
// 1.4.13 additions that sit on top of app.js: keyboard-interactive prompts (OTP / Duo), secure secret storage
// (desktop without a keyring), web sign-in sessions, and the web link state. Loaded after app.js.
const EXTRAS = (() => {
  const e = s => (typeof esc === 'function' ? esc(s) : String(s ?? ''));
  const modal = (html, w = 460) => { const m = el(`<div class="modal-bg"><div class="modal" style="width:min(${w}px,100%)">${html}</div></div>`); document.body.append(m); return m; };
  const srvName = id => { const s = (typeof servers !== 'undefined' ? servers : []).find(x => x.id === id); return s ? (s.name || s.host) : ''; };

  // ---------- keyboard-interactive (C5): the server asked something that isn't a password (OTP, Duo, code)
  const kbdOpen = new Map(); // reqId -> close()
  function kbdPrompt(d) {
    const ps = Array.isArray(d.prompts) ? d.prompts : [];
    const left = Math.max(5, Math.round((Number(d.timeoutMs) || 120000) / 1000));
    const m = modal(`<header><h3 class="grow">${e(d.name || 'The server is asking for more')}</h3></header><form class="body" id="kbdF" autocomplete="off">
      <p class="small muted">${e(srvName(d.id) || d.host || 'Server')}${d.username ? ' · ' + e(d.username) : ''} — answer to finish signing in.</p>
      ${d.instructions ? `<p class="small kbd-ins">${e(d.instructions)}</p>` : ''}
      ${ps.map((p, i) => `<label class="field"><span>${e(String(p.prompt || '').trim() || 'Response')}</span><input id="kbd${i}" ${p.echo ? 'type="text"' : 'type="password"'} autocomplete="one-time-code" ${/code|otp|token|verification/i.test(p.prompt) ? 'inputmode="numeric"' : ''} spellcheck="false"></label>`).join('')}
      <p class="small muted" id="kbdT" aria-live="polite">Times out in ${left}s</p></form>
      <footer><button type="button" id="c">Cancel</button><span class="spacer"></span><button type="submit" form="kbdF" class="primary" id="ok">Continue</button></footer>`, 440);
    m.classList.add('kbd-modal');
    let t = left; const tick = setInterval(() => { t--; const x = m.querySelector('#kbdT'); if (x) x.textContent = `Times out in ${t}s`; if (t <= 0) done(null); }, 1000);
    const done = ans => { if (!kbdOpen.has(d.reqId)) return; kbdOpen.delete(d.reqId); clearInterval(tick); m.remove(); uc.call('kbd:answer', d.reqId, ans).catch(() => {}); };
    kbdOpen.set(d.reqId, () => { kbdOpen.delete(d.reqId); clearInterval(tick); m.remove(); });
    m.querySelector('#kbdF').onsubmit = ev => { ev.preventDefault(); done(ps.map((_, i) => m.querySelector('#kbd' + i).value)); };
    m.querySelector('#c').onclick = () => done(null);
    m.addEventListener('keydown', ev => { if (ev.key === 'Escape') done(null); });
    requestAnimationFrame(() => m.querySelector('input')?.focus());
  }

  // ---------- secure storage (C4, desktop): no keyring -> master password or don't save; never silent plaintext
  async function securityDialog(reason) {
    let st; try { st = await uc.call('secrets:status'); } catch { return; }
    if (st.keyring) { toast('Saved secrets are encrypted with your system keyring'); return; }
    const m = modal(`<header><h3 class="grow">Passwords can't be stored securely</h3></header><div class="body small">
      <p class="sec-warn">Your system keyring (Windows DPAPI, macOS Keychain or the Linux secret service) isn't available, so Connect can't encrypt saved passwords, keys and passphrases with it.</p>
      ${reason ? `<p>${e(reason)}</p>` : ''}
      ${st.plaintext ? `<p><b>${st.plaintext} saved secret${st.plaintext > 1 ? 's are' : ' is'} only base64-encoded on disk</b> (written by an older version). Choose an option to encrypt ${st.plaintext > 1 ? 'them' : 'it'} or remove ${st.plaintext > 1 ? 'them' : 'it'} from disk.</p>` : ''}
      ${st.policy === 'master' ? `<p>A master password is set${st.locked ? ' but locked — unlock it to use and save secrets' : ' and unlocked'}.</p>` : ''}
      <div class="sec-opt"><b>Use a master password</b><span class="muted">Secrets are encrypted with AES-256-GCM using a key derived from it (scrypt). You type it once each time Connect starts. If you forget it, the saved secrets can't be recovered.</span>
        <label class="field"><span>${st.masterSet ? 'Master password' : 'New master password (8+ characters)'}</span><input type="password" id="mp1" autocomplete="${st.masterSet ? 'current-password' : 'new-password'}"></label>
        ${st.masterSet ? '' : '<label class="field"><span>Repeat it</span><input type="password" id="mp2" autocomplete="new-password"></label>'}
        <button class="primary sm" id="mpGo">${st.masterSet ? 'Unlock' : 'Set master password'}</button></div>
      <div class="sec-opt"><b>Don't save passwords</b><span class="muted">Passwords you type are kept in memory until Connect closes and are never written to disk${st.plaintext ? '; the base64 copies above are removed from disk' : ''}.</span>
        <button class="sm" id="nsGo">Don't save passwords</button></div>
      <p class="muted">When a keyring becomes available, saved secrets move to it automatically.</p></div>
      <footer><span class="spacer"></span><button id="c">Close</button></footer>`, 520);
    m.classList.add('sec-modal');
    m.querySelector('#c').onclick = () => m.remove();
    m.querySelector('#mpGo').onclick = async () => { const a = m.querySelector('#mp1').value, b = m.querySelector('#mp2');
      if (b && a !== b.value) return toast("The two passwords don't match", true);
      try { const r = await uc.call(st.masterSet ? 'secrets:unlock' : 'secrets:setMaster', a); toast(st.masterSet ? 'Unlocked' : 'Master password set — saved secrets are encrypted'); m.remove(); if (r.plaintext) securityDialog(); refresh(); }
      catch (x) { toast(x.message, true); } };
    m.querySelector('#nsGo').onclick = async () => { try { await uc.call('secrets:nosave'); toast("Passwords won't be saved to disk"); m.remove(); refresh(); } catch (x) { toast(x.message, true); } };
  }
  async function securityBoot() {
    if (typeof APP === 'undefined' || APP.platform !== 'desktop') return;
    let st; try { st = await uc.call('secrets:status'); } catch { return; }
    if (st.keyring) return;
    if (st.policy === 'master' && st.locked) return unlockPrompt();
    if (st.policy === 'none' || st.plaintext) securityDialog();
  }
  function unlockPrompt() {
    const m = modal(`<header><h3 class="grow">Unlock saved passwords</h3></header><form class="body" id="ulF"><p class="small muted">There's no system keyring, so your saved secrets are protected by your master password.</p>
      <label class="field"><span>Master password</span><input type="password" id="ul1" autocomplete="current-password"></label></form>
      <footer><button type="button" id="c">Not now</button><span class="spacer"></span><button class="primary" type="submit" form="ulF">Unlock</button></footer>`, 420);
    m.querySelector('#c').onclick = () => m.remove();
    m.querySelector('#ulF').onsubmit = async ev => { ev.preventDefault(); try { await uc.call('secrets:unlock', m.querySelector('#ul1').value); m.remove(); toast('Unlocked'); refresh(); } catch (x) { toast(x.message, true); } };
    requestAnimationFrame(() => m.querySelector('#ul1').focus());
  }
  const isSecretsErr = msg => /keyring isn't available|master password|SECRETS_LOCKED|Unlock with your master password/i.test(String(msg || ''));

  // ---------- web sign-in sessions (C6)
  const ago = t => { const s = Math.max(0, Math.round((Date.now() - t) / 1000)); return s < 60 ? 'just now' : s < 3600 ? Math.round(s / 60) + ' min ago' : s < 86400 ? Math.round(s / 3600) + ' h ago' : Math.round(s / 86400) + ' days ago'; };
  const uaShort = ua => { ua = String(ua || ''); const b = /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
    const o = /Windows/.test(ua) ? 'Windows' : /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Mac OS/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : ''; return b + (o ? ' on ' + o : ''); };
  async function sessionsDialog() {
    let r; try { r = await uc.call('auth:sessions'); } catch (x) { return toast(x.message, true); }
    const m = modal(`<header><h3 class="grow">Signed-in browsers</h3></header><div class="body small" id="wsB"></div>
      <footer><button id="all" class="danger">Sign out everywhere else</button><button id="out">Sign out</button><span class="spacer"></span><button class="primary" id="c">Done</button></footer>`, 560);
    m.classList.add('ws-modal');
    const draw = r => { const b = m.querySelector('#wsB');
      if (!r.enabled) { b.innerHTML = '<p>Sign-in is off (UC_PASSWORD isn\'t set), so there are no sessions to manage. Set UC_PASSWORD to require a password.</p>'; m.querySelector('#all').disabled = true; m.querySelector('#out').disabled = true; return; }
      b.innerHTML = `<p class="muted">Each sign-in has its own token. Tokens rotate daily and expire after 7 days unused (30 days at most).${r.totp ? ' Two-factor sign-in is on.' : ''}</p>
        <div class="ws-list">${r.list.map(x => `<div class="ws-row"><div class="grow"><b>${e(uaShort(x.ua))}</b>${x.current ? ' <span class="pill ok small">this browser</span>' : ''}<div class="muted">${e(x.ip || '')} · signed in ${e(ago(x.created))} · last active ${e(ago(x.last))}</div></div>${x.current ? '' : `<button class="sm" data-rv="${e(x.id)}">Sign out</button>`}</div>`).join('') || '<p class="muted">No sessions</p>'}</div>`;
      b.querySelectorAll('[data-rv]').forEach(btn => btn.onclick = async () => { await uc.call('auth:revoke', btn.dataset.rv).catch(x => toast(x.message, true)); draw(await uc.call('auth:sessions')); toast('Signed out that browser'); }); };
    draw(r);
    m.querySelector('#c').onclick = () => m.remove();
    m.querySelector('#all').onclick = async () => { const n = await uc.call('auth:revokeAll').catch(x => (toast(x.message, true), null)); if (n != null) { toast(`Signed out ${n} other session${n === 1 ? '' : 's'}`); draw(await uc.call('auth:sessions')); } };
    m.querySelector('#out').onclick = () => signOut();
  }
  function signOut() { const f = document.createElement('form'); f.method = 'post'; f.action = 'logout'; document.body.append(f); f.submit(); }

  // ---------- settings entries
  function settings(m) {
    const body = m.querySelector('.body'); if (!body || typeof APP === 'undefined') return;
    if (APP.platform === 'desktop') { body.insertAdjacentHTML('beforeend', `<div class="set-sec"><h4>Security</h4><p class="small muted" id="secSt">Checking how saved passwords are stored…</p><div class="row set-btns"><button type="button" class="sm" id="secB">Password storage…</button></div></div>`);
      uc.call('secrets:status').then(st => { const p = m.querySelector('#secSt'); if (p) p.textContent = st.keyring ? 'Saved passwords and keys are encrypted with your system keyring.' : st.policy === 'master' ? `No system keyring: secrets are encrypted with your master password${st.locked ? ' (locked)' : ''}.` : st.policy === 'nosave' ? 'No system keyring: passwords are kept in memory only and never saved.' : 'No system keyring: choose how to protect saved passwords.'; }).catch(() => {});
      m.querySelector('#secB').onclick = () => { m.remove(); securityDialog(); }; }
    if (APP.platform === 'web' && APP.auth) { body.insertAdjacentHTML('beforeend', `<div class="set-sec"><h4>Sign-in</h4><div class="row set-btns"><button type="button" class="sm" id="wsB1">Signed-in browsers…</button><button type="button" class="sm" id="wsOut">Sign out</button></div></div>`);
      m.querySelector('#wsB1').onclick = () => { m.remove(); sessionsDialog(); }; m.querySelector('#wsOut').onclick = () => signOut(); }
  }

  // ---------- events
  if (window.uc && uc.on) uc.on(d => {
    if (!d) return;
    if (d.ev === 'kbd-prompt') kbdPrompt(d);
    else if (d.ev === 'kbd-cancel') { const c = kbdOpen.get(d.reqId); if (c) { c(); toast('The sign-in question timed out', true); } }
    else if (d.ev === 'resync') { try { refresh(); } catch {} }
  });
  setTimeout(securityBoot, 1500);
  return { kbdPrompt, securityDialog, unlockPrompt, isSecretsErr, sessionsDialog, settings, signOut, _uaShort: uaShort };
})();
if (typeof module !== 'undefined') module.exports = { EXTRAS };
