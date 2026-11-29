'use strict';
// C2: the web bridge keeps keystrokes on failed sends (retry with backoff, r.ok checked, order kept, numbered batches)
// and drops duplicate / replayed events by sequence number.
const test = require('node:test'), assert = require('node:assert');
const fs = require('fs'), path = require('path'), vm = require('vm');
const SRC = fs.readFileSync(path.join(__dirname, '..', 'server', 'web', 'web-bridge.js'), 'utf8');
function load(fetchImpl) {
  const es = {}; const body = { children: [], append(x) { this.children.push(x); } };
  const doc = { body, documentElement: body, getElementById: id => body.children.find(c => c.id === id && !c.removed) || null,
    createElement: () => ({ setAttribute() {}, remove() { this.removed = true; }, set textContent(v) { this._t = v; }, get textContent() { return this._t; } }) };
  const ctx = vm.createContext({ fetch: fetchImpl, EventSource: function (u) { Object.assign(this, { url: u }); Object.assign(es, { inst: this }); }, document: doc, location: { href: '' },
    crypto: { randomUUID: () => 'cid-1' }, setTimeout: (f, ms) => setTimeout(f, Math.min(ms, 5)), console, window: {} });
  ctx.window = ctx; vm.runInContext(SRC, ctx); return { uc: ctx.uc, es: es.inst, doc, ctx };
}
const tick = (ms = 30) => new Promise(r => setTimeout(r, ms));

test('failed and non-ok sends are retried in order; nothing is lost; reconnecting pill shows', async () => {
  const got = []; let fail = 3;
  const { uc, doc, ctx } = load(async (url, o) => { const m = JSON.parse(o.body); if (fail-- > 0) { if (fail % 2) throw new Error('net'); return { ok: false, status: 502 }; } got.push(m); return { ok: true, status: 204 }; });
  uc.send('shell:write', 's', 't', 'a'); uc.send('shell:write', 's', 't', 'b'); await tick(5); uc.send('shell:write', 's', 't', 'c');
  await tick(10); assert.ok(doc.getElementById('ucLink'), 'reconnecting state visible while failing');
  for (let i = 0; i < 40 && ctx.UC_WEB_LINK.queued; i++) await tick(10);
  const typed = got.flatMap(m => m.b.map(x => x[3])).join(''); assert.strictEqual(typed, 'abc', 'all keys, in order');
  assert.ok(got.every(m => m.c === 'cid-1') && got.map(m => m.n).every((n, i, a) => !i || n > a[i - 1]), 'numbered batches');
  assert.ok(!doc.getElementById('ucLink'), 'pill cleared after recovery');
});

test('a retried batch keeps its number so the server can drop the duplicate', async () => {
  const seen = []; let first = true;
  const { uc, ctx } = load(async (url, o) => { const m = JSON.parse(o.body); seen.push(m.n); if (first) { first = false; throw new Error('response lost'); } return { ok: true, status: 204 }; });
  uc.send('shell:write', 's', 't', 'x'); for (let i = 0; i < 20 && ctx.UC_WEB_LINK.queued; i++) await tick(10);
  assert.deepStrictEqual(seen, [1, 1]);
});

test('401 sends you to the login page', async () => {
  const { uc, ctx } = load(async () => ({ ok: false, status: 401 })); uc.send('shell:write', 's', 't', 'x'); await tick(20);
  assert.strictEqual(ctx.location.href, 'login');
});

test('events: duplicates/replays dropped by seq, resync passed to the UI, new boot resets', () => {
  const { uc, es } = load(async () => ({ ok: true, status: 204 })); const out = []; uc.on(d => out.push(d));
  const msg = d => es.onmessage({ data: JSON.stringify(d) });
  msg({ ev: 'shell-data', data: 'a', q: 1, b: 'B1' }); msg({ ev: 'shell-data', data: 'b', q: 2, b: 'B1' }); msg({ ev: 'shell-data', data: 'b', q: 2, b: 'B1' }); msg({ ev: 'shell-data', data: 'a', q: 1, b: 'B1' });
  msg({ ev: 'resync', q: 10, b: 'B1' }); msg({ ev: 'shell-data', data: 'old', q: 9, b: 'B1' }); msg({ ev: 'shell-data', data: 'c', q: 11, b: 'B1' });
  msg({ ev: 'shell-data', data: 'd', q: 1, b: 'B2' }); // server restarted: seq starts again
  assert.deepStrictEqual(out.map(d => d.ev === 'resync' ? 'R' : d.data), ['a', 'b', 'R', 'c', 'd']);
  assert.ok(out.every(d => !('q' in d) && !('b' in d)), 'transport fields stripped');
});
