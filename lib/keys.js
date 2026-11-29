'use strict';
// C9: SSH key vault helpers — ed25519 generation (OpenSSH format, optional passphrase), import, public key /
// fingerprint, and the ssh-copy-id style install command.
const crypto = require('crypto');
const { utils } = require('ssh2');
function fingerprint(pub) { const b64 = String(pub).trim().split(/\s+/)[1] || ''; return 'SHA256:' + crypto.createHash('sha256').update(Buffer.from(b64, 'base64')).digest('base64').replace(/=+$/, ''); }
function generateKey({ name, comment, passphrase } = {}) {
  const opts = { comment: String(comment || name || 'uiable-connect') }; if (passphrase) Object.assign(opts, { passphrase, cipher: 'aes256-ctr', rounds: 16 });
  const k = utils.generateKeyPairSync('ed25519', opts);
  return { name: String(name || opts.comment), type: 'ssh-ed25519', publicKey: k.public.trim(), privateKey: k.private, passphrase: passphrase || '', fingerprint: fingerprint(k.public), created: Date.now() };
}
function importKey({ name, privateKey, passphrase } = {}) {
  const p = utils.parseKey(String(privateKey || ''), passphrase || undefined);
  if (p instanceof Error) throw new Error(/passphrase|encrypted/i.test(p.message) ? 'This key is encrypted — enter its passphrase' : 'Not a private key Connect can read: ' + p.message);
  const k = Array.isArray(p) ? p[0] : p; if (!k.isPrivateKey()) throw new Error('That is a public key — paste the private key');
  const pub = `${k.type} ${k.getPublicSSH().toString('base64')}${k.comment ? ' ' + k.comment : ''}`;
  return { name: String(name || k.comment || k.type), type: k.type, publicKey: pub, privateKey: String(privateKey), passphrase: passphrase || '', fingerprint: fingerprint(pub), created: Date.now() };
}
const validPub = pub => /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521)|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com) [A-Za-z0-9+/]+=*( [^\r\n']*)?$/.test(String(pub).trim());
// idempotent: creates ~/.ssh (700) and authorized_keys (600), appends the key once
function installCommand(pub) {
  pub = String(pub).trim(); if (!validPub(pub)) throw new Error('Not a valid public key');
  const q = "'" + pub.replace(/'/g, "'\\''") + "'";
  return `umask 077; mkdir -p ~/.ssh && touch ~/.ssh/authorized_keys && chmod 700 ~/.ssh && chmod 600 ~/.ssh/authorized_keys && (grep -qxF ${q} ~/.ssh/authorized_keys || printf '%s\\n' ${q} >> ~/.ssh/authorized_keys) && echo UC_KEY_OK`;
}
// which agent to use: SSH_AUTH_SOCK, else on Windows the OpenSSH agent pipe if running, else Pageant
function agentPath(env = process.env, platform = process.platform, exists = p => require('fs').existsSync(p)) {
  if (env.SSH_AUTH_SOCK) return env.SSH_AUTH_SOCK;
  if (platform === 'win32') return exists('\\\\.\\pipe\\openssh-ssh-agent') ? '\\\\.\\pipe\\openssh-ssh-agent' : 'pageant';
  return null;
}
// IPC/HTTP channels shared by desktop (main.js) and Docker (server.js)
function keyChannels(ctx) { // ctx.store is read lazily (desktop creates the store once the app is ready)
  const log = (...a) => (ctx.log || (() => {}))(...a), withJump = x => (ctx.withJump ? ctx.withJump(x) : x), unJump = x => ctx.unJump && ctx.unJump(x);
  return {
    'keys:list': () => ctx.store.keys(),
    'keys:generate': o => { const k = generateKey(o || {}); const id = ctx.store.addKey(k); log(null, 'key-generate', `${k.name} ${k.fingerprint}`); return { id, publicKey: k.publicKey, fingerprint: k.fingerprint }; },
    'keys:import': o => { const k = importKey(o || {}); if (ctx.store.keys().some(x => x.fingerprint === k.fingerprint)) throw new Error('That key is already in your vault');
      const id = ctx.store.addKey(k); log(null, 'key-import', `${k.name} ${k.fingerprint}`); return { id, publicKey: k.publicKey, fingerprint: k.fingerprint }; },
    'keys:delete': id => { const k = ctx.store.keys().find(x => x.id === id); ctx.store.removeKey(id); if (k) log(null, 'key-delete', k.fingerprint); return true; },
    'keys:public': id => { const k = ctx.store.keys().find(x => x.id === id); if (!k) throw new Error('Key not found'); return k.publicKey; },
    // ssh-copy-id: append to ~/.ssh/authorized_keys over the open connection; optionally prove key sign-in works and switch to it
    'keys:install': async (serverId, keyId, switchAuth) => {
      const k = ctx.store.keyFull(keyId); const r = await ctx.S(serverId).exec(installCommand(k.publicKey), { timeout: 30000 });
      if (r.code || !/UC_KEY_OK/.test(r.out)) throw new Error('Could not add the key: ' + ((r.err || r.out || '').trim().split('\n').pop() || 'exit ' + r.code));
      log(serverId, 'key-install', k.fingerprint); let switched = false;
      if (switchAuth) { const srv = ctx.store.full(serverId); const t = { ...srv, auth: 'key', privateKey: k.privateKey, passphrase: k.passphrase, password: undefined };
        try { await withJump(t); await ctx.testConnection(t); } catch (e) { throw new Error(`The key was added, but signing in with it failed (${e.message}) — the connection still uses its password`); } finally { unJump(t); }
        ctx.store.upsert({ id: serverId, auth: 'key', keyId }); switched = true; log(serverId, 'auth-switch', 'key ' + k.fingerprint); }
      return { installed: true, switched };
    },
  };
}
module.exports = { keyChannels, generateKey, importKey, fingerprint, installCommand, validPub, agentPath };
