'use strict';
// Electron hardening helpers (pure functions so they can be unit tested without Electron).

// Only these schemes may leave the app through shell.openExternal (window.open, target=_blank, links).
const EXTERNAL_SCHEMES = new Set(['http:', 'https:', 'mailto:']);
function safeExternalUrl(url) {
  let u; try { u = new URL(String(url || '')); } catch { return null; }
  if (!EXTERNAL_SCHEMES.has(u.protocol)) return null;
  if ((u.protocol === 'http:' || u.protocol === 'https:') && !u.hostname) return null;
  return u.href;
}
// Open a URL outside the app only when its scheme is allowed. Returns true when it was handed to the OS.
function openExternalSafe(shell, url) { const ok = safeExternalUrl(url); if (!ok) return false; shell.openExternal(ok); return true; }

// <webview> guests (the Uiable tab) may only show http(s) pages, never get a preload or Node.
const isHttpUrl = url => { try { const u = new URL(String(url || '')); return (u.protocol === 'http:' || u.protocol === 'https:') && !!u.hostname; } catch { return false; } };
function hardenWebviewPrefs(webPreferences, params) {
  delete webPreferences.preload; delete webPreferences.preloadURL;
  webPreferences.nodeIntegration = false; webPreferences.nodeIntegrationInSubFrames = false; webPreferences.nodeIntegrationInWorker = false;
  webPreferences.contextIsolation = true; webPreferences.sandbox = true; webPreferences.webSecurity = true; webPreferences.allowRunningInsecureContent = false;
  webPreferences.webviewTag = false;
  if (params) { delete params.preload; }
  return !params || !params.src || isHttpUrl(params.src); // false -> caller must preventDefault()
}
// Wire everything onto the app's main window webContents (Electron objects are passed in).
function hardenWindow(wc, shell, { isAppUrl } = {}) {
  wc.setWindowOpenHandler(({ url }) => { openExternalSafe(shell, url); return { action: 'deny' }; });
  wc.on('will-attach-webview', (e, webPreferences, params) => { if (!hardenWebviewPrefs(webPreferences, params)) e.preventDefault(); });
  wc.on('did-attach-webview', (_e, guest) => {
    guest.setWindowOpenHandler(({ url }) => { openExternalSafe(shell, url); return { action: 'deny' }; });
    const block = e => { if (!isHttpUrl(e.url)) e.preventDefault(); };
    guest.on('will-navigate', block); guest.on('will-redirect', block); guest.on('will-frame-navigate', block);
  });
  if (isAppUrl) wc.on('will-navigate', e => { if (!isAppUrl(e.url)) e.preventDefault(); });
}
module.exports = { safeExternalUrl, openExternalSafe, isHttpUrl, hardenWebviewPrefs, hardenWindow, EXTERNAL_SCHEMES };
