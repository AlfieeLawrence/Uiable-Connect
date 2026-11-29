'use strict';
// P3: Uiable's fired alerts in Connect, with acknowledge. Talks to Uiable's HTTP API on the server's loopback
// over SSH (curl on the host, or node inside the uiable container when curl is missing). The API token goes in
// on stdin as a curl config, so it never appears on a command line (ps) or in Connect's command log.
//   GET  /api/alerts/events?limit=N   -> { events:[{id,t,key,title,body,acked,ackedAt,ackedBy,test}], unacked }   (Uiable 1.2.9+)
//   POST /api/alerts/events/ack       { ids:[...] } | { all:true } -> { ok, acked, ids }
//   GET  /api/alerts/history?limit=N  -> { events:[...] }  older Uiable: read-only, no ids / acked
const q = s => '"' + String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r?\n/g, ' ') + '"';
function curlConfig({ url, method = 'GET', token, body }) {
  const l = [`url = ${q(url)}`, `request = ${q(method)}`, `header = ${q('Accept: application/json')}`];
  if (token) l.push(`header = ${q('Authorization: Bearer ' + token)}`);
  if (body != null) { l.push(`header = ${q('Content-Type: application/json')}`); l.push(`data-binary = ${q(JSON.stringify(body))}`); }
  return l.join('\n') + '\n';
}
// Inside the uiable container (node 18+, host network): read the same config from stdin and use fetch.
const NODE_FALLBACK = `let s='';process.stdin.on('data',d=>s+=d).on('end',async()=>{const c={h:{}};for(const l of s.split('\\n')){const m=/^([\\w-]+) = "((?:[^"\\\\]|\\\\.)*)"$/.exec(l);if(!m)continue;const v=m[2].replace(/\\\\(.)/g,'$1');if(m[1]==='header'){const i=v.indexOf(':');c.h[v.slice(0,i)]=v.slice(i+1).trim()}else c[m[1]]=v}
try{const r=await fetch(c.url,{method:c.request||'GET',headers:c.h,body:c['data-binary'],signal:AbortSignal.timeout(10000)});process.stdout.write((await r.text())+'\\n@@'+r.status)}catch(e){process.stdout.write('\\n@@000 '+e.message)}})`;
const shq = s => "'" + String(s).replace(/'/g, "'\\''") + "'";
const remoteCmd = () => `if command -v curl >/dev/null 2>&1; then curl -sS -m 10 -K - -w '\\n@@%{http_code}'; else docker exec -i uiable node -e ${shq(NODE_FALLBACK)} 2>&1 || sudo -n docker exec -i uiable node -e ${shq(NODE_FALLBACK)}; fi`;
function parseResult(out) {
  const s = String(out || ''), i = s.lastIndexOf('\n@@'); if (i < 0) return { status: 0, text: s.trim(), json: null };
  const status = Number(s.slice(i + 3, i + 6)) || 0, text = s.slice(0, i); let json = null; try { json = JSON.parse(text); } catch {}
  return { status, text: text.trim(), json };
}
const viewEvent = e => ({ id: e.id || null, t: e.t || null, key: e.key || '', title: e.title || e.key || 'Alert', body: e.body || '', acked: !!e.acked, ackedAt: e.ackedAt || null, ackedBy: e.ackedBy || null, test: !!e.test });
// old history format is oldest-first JSONL objects (from the data dir) or {events}
function normalize(json) { const ev = Array.isArray(json) ? json : (json && (json.events || json.alerts)) || []; return ev.filter(e => e && typeof e === 'object').map(viewEvent); }
function errText(r) {
  if (r.status === 401) return 'Uiable rejected the API token (revoked or expired). Add a new one.';
  if (r.status === 403) return (r.json && r.json.error) || 'This token can\'t do that. Alerts need an admin token, and acknowledging needs one that isn\'t read-only.';
  if (r.status === 0) return 'Couldn\'t reach Uiable on the server' + (r.text ? ': ' + r.text.split('\n').pop() : '');
  return (r.json && r.json.error) || `Uiable answered HTTP ${r.status}`;
}
// call(cfgText) runs remoteCmd() on the server with cfgText on stdin and resolves { code, out, err }
async function api(call, { port, token, method = 'GET', path, body }) {
  const r = await call(curlConfig({ url: `http://127.0.0.1:${Number(port) || 8080}${path}`, method, token, body }));
  return parseResult((r.out || '') + (r.code && !/@@\d{3}/.test(r.out || '') ? '\n@@000 ' + (r.err || '') : ''));
}
async function list(call, { port, token, limit = 50 }) {
  if (!token) return { needToken: true, events: [] };
  let r = await api(call, { port, token, path: `/api/alerts/events?limit=${limit}` });
  if (r.status === 200 && r.json) return { events: normalize(r.json), unacked: Number(r.json.unacked) || 0, canAck: true };
  if (r.status === 404) { r = await api(call, { port, token, path: `/api/alerts/history?limit=${limit}` });
    if (r.status === 200 && r.json) { const ev = normalize(r.json); return { events: ev, unacked: null, canAck: false, old: true }; } }
  const e = new Error(errText(r)); e.status = r.status; throw e;
}
async function ack(call, { port, token, ids, all }) {
  if (!token) throw new Error('Add a Uiable API token first');
  const r = await api(call, { port, token, method: 'POST', path: '/api/alerts/events/ack', body: all ? { all: true } : { ids: (ids || []).map(String) } });
  if (r.status === 200 && r.json) return { acked: Number(r.json.acked) || 0, ids: r.json.ids || [] };
  if (r.status === 404 && !/event/i.test((r.json && r.json.error) || '')) throw new Error('This Uiable is too old to acknowledge alerts from Connect. Update Uiable to 1.2.9 or later.');
  const e = new Error(errText(r)); e.status = r.status; throw e;
}
// IPC channel: needs ctx.store (lazy) and ctx.session(id) -> live Session with exec(cmd, {input})
function channels(ctx) {
  const runner = id => cfg => ctx.session(id).exec(remoteCmd(), { timeout: 20000, input: cfg });
  const info = id => { const s = ctx.store.full(id) || {}; return { token: s.uiableToken || null, port: Number(s.uiablePort) || Number(ctx.port && ctx.port(id)) || 8080 }; };
  return {
    'uiable:alerts': async (id, op = 'list', arg = {}) => {
      const { token, port } = info(id);
      if (op === 'list') return list(runner(id), { port: arg.port || port, token, limit: Math.min(200, Number(arg.limit) || 50) });
      if (op === 'ack') return ack(runner(id), { port: arg.port || port, token, ids: arg.ids, all: !!arg.all });
      if (op === 'token') { const t = arg.token == null ? null : String(arg.token).trim(); if (t !== null && !/^[\w.~+\/=-]{8,512}$/.test(t)) throw new Error('That doesn\'t look like a Uiable API token');
        if (t) { const r = await list(runner(id), { port: arg.port || port, token: t, limit: 1 }); if (r.needToken) throw new Error('Token missing'); }
        ctx.store.upsert({ id, uiableToken: t }); return { ok: true, saved: !!t }; }
      throw new Error('Unknown alerts op');
    },
  };
}
module.exports = { curlConfig, remoteCmd, parseResult, normalize, list, ack, channels, NODE_FALLBACK, errText };
