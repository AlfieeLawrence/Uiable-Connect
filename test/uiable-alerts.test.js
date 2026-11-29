'use strict';
const test = require('node:test'), assert = require('node:assert'), http = require('http'), { spawnSync } = require('child_process');
const UA = require('../lib/uiable-alerts');

// A tiny stand-in for Uiable's alerts API, with the same routes and token rules as /workspace/uiable-link server/alerts.js
function fakeUiable({ old = false } = {}) {
  const hist = [{ id: 'alrt_1', t: '2026-11-28T10:00:00Z', key: 'disk:/', title: 'Disk / at 93%', body: 'over 90%', acked: false },
    { id: 'alrt_2', t: '2026-11-28T11:00:00Z', key: 'svc:nginx', title: 'nginx stopped', acked: false },
    { id: 'alrt_3', t: '2026-11-28T09:00:00Z', key: 'test:all', title: 'Uiable test alert', test: true, acked: true, ackedBy: 'alfie' }];
  const srv = http.createServer((req, res) => { let b = ''; req.on('data', d => b += d).on('end', () => {
    const send = (c, j) => { res.writeHead(c, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(j)); };
    const tok = (req.headers.authorization || '').replace(/^Bearer /, '');
    if (tok !== 'uk_admin' && tok !== 'uk_read') return send(401, { error: 'Not signed in' });
    if (tok === 'uk_read' && req.method !== 'GET') return send(403, { error: 'This API token is read-scoped (GET only)' });
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/api/alerts/history') return send(200, { events: hist.map(({ id, acked, ...e }) => old ? e : { id, acked, ...e }) });
    if (old) return send(404, { error: 'Not found' }); // Uiable's catch-all for /api
    if (u.pathname === '/api/alerts/events') return send(200, { events: hist.slice().reverse(), unacked: hist.filter(e => !e.acked).length });
    if (u.pathname === '/api/alerts/events/ack' && req.method === 'POST') { const j = JSON.parse(b || '{}'); let n = 0, ids = [];
      for (const e of hist) if (!e.acked && (j.all || (j.ids || []).includes(e.id))) { e.acked = true; e.ackedBy = 'token'; n++; ids.push(e.id); } return send(200, { ok: true, acked: n, ids }); }
    send(404, {});
  }); });
  return new Promise(r => srv.listen(0, '127.0.0.1', () => r({ srv, port: srv.address().port, hist })));
}
// run remoteCmd() locally with the config on stdin: the same path the SSH exec takes on the server
const hasCurl = spawnSync('sh', ['-c', 'command -v curl']).status === 0;
const local = cfg => new Promise(r => { const p = require('child_process').spawn('sh', ['-c', UA.remoteCmd()]); let out = '', err = ''; p.stdout.on('data', d => out += d); p.stderr.on('data', d => err += d); p.on('close', code => r({ code, out, err })); p.stdin.end(cfg); });

test('curl config escapes and keeps the token off the command line', () => {
  const c = UA.curlConfig({ url: 'http://127.0.0.1:8080/x', method: 'POST', token: 'uk_"x\\y', body: { ids: ['a"b'] } });
  assert.match(c, /header = "Authorization: Bearer uk_\\"x\\\\y"/); assert.match(c, /data-binary = "\{\\"ids\\":\[\\"a\\\\\\"b\\"\]\}"/);
  assert.doesNotMatch(UA.remoteCmd(), /Bearer|uk_/);
  assert.deepStrictEqual(UA.parseResult('{"a":1}\n@@200'), { status: 200, text: '{"a":1}', json: { a: 1 } });
  assert.strictEqual(UA.parseResult('curl: (7) refused\n@@000').status, 0);
});
test('list + acknowledge against a Uiable with the events API', { skip: !hasCurl && 'curl not installed' }, async () => {
  const { srv, port } = await fakeUiable();
  try {
    assert.deepStrictEqual(await UA.list(local, { port, token: null }), { needToken: true, events: [] });
    const r = await UA.list(local, { port, token: 'uk_admin' });
    assert.strictEqual(r.canAck, true); assert.strictEqual(r.unacked, 2); assert.strictEqual(r.events[0].id, 'alrt_3');
    assert.deepStrictEqual(await UA.ack(local, { port, token: 'uk_admin', ids: ['alrt_2'] }), { acked: 1, ids: ['alrt_2'] });
    await assert.rejects(UA.ack(local, { port, token: 'uk_read', all: true }), /read-scoped/);
    await assert.rejects(UA.list(local, { port, token: 'uk_wrong' }), /rejected the API token/);
    assert.deepStrictEqual(await UA.ack(local, { port, token: 'uk_admin', all: true }), { acked: 1, ids: ['alrt_1'] });
    assert.strictEqual((await UA.list(local, { port, token: 'uk_admin' })).unacked, 0);
  } finally { srv.close(); }
});
test('older Uiable without the events API falls back to read-only history', { skip: !hasCurl && 'curl not installed' }, async () => {
  const { srv, port } = await fakeUiable({ old: true });
  try {
    const r = await UA.list(local, { port, token: 'uk_admin' });
    assert.strictEqual(r.canAck, false); assert.strictEqual(r.old, true); assert.strictEqual(r.events.length, 3); assert.strictEqual(r.events[0].id, null);
    await assert.rejects(UA.ack(local, { port, token: 'uk_admin', all: true }), /too old/);
  } finally { srv.close(); }
});
test('unreachable Uiable gives a clear error', { skip: !hasCurl && 'curl not installed' }, async () => {
  await assert.rejects(UA.list(local, { port: 1, token: 'uk_admin' }), /Couldn't reach Uiable/);
});
test('channel: token is validated, checked against Uiable and stored via upsert', async () => {
  const saved = []; const ctx = { store: { full: () => ({ uiableToken: null }), upsert: x => saved.push(x) }, session: () => ({ exec: () => Promise.resolve({ code: 0, out: '{"events":[],"unacked":0}\n@@200' }) }) };
  const ch = UA.channels(ctx)['uiable:alerts'];
  assert.deepStrictEqual(await ch('s1', 'list'), { needToken: true, events: [] });
  await assert.rejects(ch('s1', 'token', { token: 'bad token; rm' }), /doesn't look like/);
  assert.deepStrictEqual(await ch('s1', 'token', { token: 'uk_abcdef123456' }), { ok: true, saved: true });
  assert.deepStrictEqual(saved, [{ id: 's1', uiableToken: 'uk_abcdef123456' }]);
  await ch('s1', 'token', { token: null }); assert.deepStrictEqual(saved[1], { id: 's1', uiableToken: null });
});
test('node fallback (inside the uiable container) speaks the same config', async () => {
  const { srv, port } = await fakeUiable();
  try {
    const run = cfg => new Promise(r => { const p = require('child_process').spawn(process.execPath, ['-e', UA.NODE_FALLBACK]); let out = ''; p.stdout.on('data', d => out += d); p.on('close', code => r({ code, out, err: '' })); p.stdin.end(cfg); });
    const r = await UA.list(run, { port, token: 'uk_admin' }); assert.strictEqual(r.unacked, 2);
    assert.deepStrictEqual(await UA.ack(run, { port, token: 'uk_admin', ids: ['alrt_1'] }), { acked: 1, ids: ['alrt_1'] });
  } finally { srv.close(); }
});
