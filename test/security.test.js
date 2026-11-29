'use strict';
// C3: Electron hardening helpers + wiring in main.js / preload.js / index.html.
const test = require('node:test'), assert = require('node:assert');
const fs = require('fs'), path = require('path'), { EventEmitter } = require('events');
const { safeExternalUrl, openExternalSafe, hardenWebviewPrefs, hardenWindow, isHttpUrl } = require('../lib/security');
const rd = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

test('openExternal scheme filter: only http, https and mailto leave the app', () => {
  for (const u of ['https://github.com/x', 'http://127.0.0.1:8080/', 'mailto:a@b.c']) assert.ok(safeExternalUrl(u), u);
  for (const u of ['file:///etc/passwd', 'javascript:alert(1)', 'smb://host/share', 'ms-msdt:/id', 'vbscript:x', 'data:text/html,hi', '\\\\host\\share', 'C:\\Windows\\calc.exe', '', null, 'http://'])
    assert.strictEqual(safeExternalUrl(u), null, String(u));
  const opened = []; const shell = { openExternal: u => opened.push(u) };
  assert.strictEqual(openExternalSafe(shell, 'file:///x'), false); assert.strictEqual(openExternalSafe(shell, 'https://a.b/'), true);
  assert.deepStrictEqual(opened, ['https://a.b/']);
});

test('will-attach-webview strips the preload, forces isolation and only allows http(s) src', () => {
  const wp = { preload: '/evil.js', preloadURL: 'file:///evil.js', nodeIntegration: true, contextIsolation: false, sandbox: false };
  assert.strictEqual(hardenWebviewPrefs(wp, { src: 'http://127.0.0.1:8080/', preload: 'x' }), true);
  assert.ok(!('preload' in wp) && !('preloadURL' in wp)); assert.strictEqual(wp.nodeIntegration, false); assert.strictEqual(wp.contextIsolation, true); assert.strictEqual(wp.sandbox, true);
  assert.strictEqual(hardenWebviewPrefs({}, { src: 'file:///etc/passwd' }), false);
  assert.strictEqual(hardenWebviewPrefs({}, { src: 'javascript:1' }), false);
});

test('hardenWindow wires window.open, will-attach-webview and guest navigation guards', () => {
  const wc = new EventEmitter(); let openH; wc.setWindowOpenHandler = f => { openH = f; };
  const opened = []; hardenWindow(wc, { openExternal: u => opened.push(u) });
  assert.deepStrictEqual(openH({ url: 'file:///x' }), { action: 'deny' }); assert.deepStrictEqual(openH({ url: 'https://ok.example/' }), { action: 'deny' });
  assert.deepStrictEqual(opened, ['https://ok.example/']);
  let prevented = false; wc.emit('will-attach-webview', { preventDefault: () => { prevented = true; } }, {}, { src: 'file:///x' }); assert.ok(prevented);
  const guest = new EventEmitter(); guest.setWindowOpenHandler = () => {}; wc.emit('did-attach-webview', {}, guest);
  let blocked = false; guest.emit('will-navigate', { url: 'file:///c:/x', preventDefault: () => { blocked = true; } }); assert.ok(blocked);
  let allowed = true; guest.emit('will-navigate', { url: 'http://127.0.0.1:8080/x', preventDefault: () => { allowed = false; } }); assert.ok(allowed);
  assert.ok(isHttpUrl('https://a') && !isHttpUrl('ftp://a'));
});

test('main window is sandboxed; preload only uses sandbox-safe modules; CSP present', () => {
  const m = rd('main.js'), p = rd('preload.js'), h = rd('src/index.html');
  assert.match(m, /sandbox: true/); assert.doesNotMatch(m, /sandbox: false/); assert.match(m, /hardenWindow\(win\.webContents, shell\)/);
  assert.doesNotMatch(m.replace(/openExternalSafe\(shell/g, ''), /shell\.openExternal\(/, 'every openExternal goes through the scheme filter');
  assert.doesNotMatch(p, /clipboard/); assert.match(p, /clip:read/);
  assert.match(h, /Content-Security-Policy/); assert.match(h, /object-src 'none'/); assert.match(h, /script-src 'self'/);
});
