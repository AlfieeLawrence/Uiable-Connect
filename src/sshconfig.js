'use strict';
// Parse an OpenSSH client config into saveable connections. Shared by desktop (reads ~/.ssh/config and key files),
// the Docker/web app (uploaded file) and mobile (pasted text) — the last two can't read IdentityFile paths.
(function (root) {
  function parseSshConfig(text, readKey) {
    const out = []; let cur = null; const push = () => { if (cur) out.push(cur); };
    for (const raw of String(text || '').split(/\r?\n/)) {
      const line = raw.replace(/^\s+/, ''); if (!line || line.startsWith('#')) continue;
      const m = line.match(/^(\S+?)(?:\s*=\s*|\s+)(.+?)\s*(?:\s#.*)?$/); if (!m) continue;
      const k = m[1].toLowerCase(), v = m[2].replace(/^"(.*)"$/, '$1');
      if (k === 'match') { push(); cur = null; continue; }
      if (k === 'host') { push(); const name = v.split(/\s+/).find(x => !/[*?!]/.test(x)); cur = name ? { name, host: name, port: 22, username: '', privateKey: '', keyName: '', identityFile: '', jump: '' } : null; continue; }
      if (!cur) continue;
      if (k === 'hostname') cur.host = v; else if (k === 'user') cur.username = v; else if (k === 'port') cur.port = Number(v) || 22;
      else if (k === 'proxyjump') cur.jump = v.split(',')[0];
      else if (k === 'identityfile' && !cur.identityFile) { cur.identityFile = v; cur.keyName = v.split(/[\\/]/).pop();
        if (readKey) { try { const t = readKey(v); if (t && /PRIVATE KEY/.test(t)) cur.privateKey = t; } catch {} } }
    }
    push(); return out;
  }
  const api = { parseSshConfig };
  if (typeof module === 'object' && module.exports) module.exports = api; else root.SSHCONFIG = api;
})(typeof window !== 'undefined' ? window : globalThis);
