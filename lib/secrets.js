'use strict';
// How the desktop app stores saved secrets (passwords, keys, passphrases).
//   e:  OS keyring via Electron safeStorage (DPAPI / Keychain / libsecret)            — preferred
//   m:  AES-256-GCM with a key derived (scrypt) from an app master password            — when no keyring
//   p:  legacy base64 (≤1.4.12 wrote this silently when no keyring) — read only, migrated on sight
// When there's no keyring and the user hasn't chosen, saving a secret throws NO_SECURE_STORAGE so the UI can ask;
// with the "don't save passwords" choice secrets are kept in memory for this run only (enc returns null).
const crypto = require('crypto');
const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 96 * 1024 * 1024 };
const CHECK = 'uiable-connect-master-v1';
const gcm = (key, text) => { const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([c.update(String(text), 'utf8'), c.final()]); return Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64'); };
const ungcm = (key, b64) => { const b = Buffer.from(b64, 'base64'); const d = crypto.createDecipheriv('aes-256-gcm', key, b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28)); return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8'); };
const derive = (pw, salt) => crypto.scryptSync(String(pw), Buffer.from(salt, 'base64'), 32, SCRYPT);
const err = (code, msg) => Object.assign(new Error(msg), { code });
const NO_SECURE_MSG = "Your system keyring isn't available, so Connect can't store passwords securely. Set a master password, or choose not to save passwords (Settings → Security).";

// safe: { isEncryptionAvailable(), encryptString(s) -> Buffer, decryptString(Buffer) -> string } (Electron safeStorage)
// settings: { get(k, d), set(k, v) } — persisted with the store (no secrets in it: only salt + an encrypted check value)
function makeSecretCodec(safe, settings) {
  let key = null; // master key while unlocked (memory only)
  const keyring = () => { try { return !!(safe && safe.isEncryptionAvailable()); } catch { return false; } };
  const master = () => settings.get('secretsMaster', null); // { salt, check }
  const policy = () => settings.get('secretsPolicy', null);   // null | 'master' | 'nosave'
  const enc = s => {
    if (keyring()) return 'e:' + safe.encryptString(String(s)).toString('base64');
    if (policy() === 'master' || master()) { if (!key) throw err('SECRETS_LOCKED', 'Unlock with your master password to save secrets'); return 'm:' + gcm(key, s); }
    if (policy() === 'nosave') return null;
    throw err('NO_SECURE_STORAGE', NO_SECURE_MSG);
  };
  const dec = s => {
    s = String(s || '');
    if (s.startsWith('e:')) { if (!keyring()) throw err('KEYRING_UNAVAILABLE', 'The system keyring is unavailable, so this saved secret can\'t be read'); return safe.decryptString(Buffer.from(s.slice(2), 'base64')); }
    if (s.startsWith('m:')) { if (!key) throw err('SECRETS_LOCKED', 'Unlock with your master password to use saved secrets'); return ungcm(key, s.slice(2)); }
    if (s.startsWith('p:')) return Buffer.from(s.slice(2), 'base64').toString(); // legacy, migrated by Store.migrateSecrets
    throw err('BAD_SECRET', 'Unknown secret format');
  };
  // Is this stored value in a weaker form than we can now produce? (p: always; m: once a keyring exists)
  const needsMigration = s => { s = String(s || ''); if (s.startsWith('p:')) return keyring() || !!key; if (s.startsWith('m:')) return keyring() && !!key; return false; };
  const setMaster = pw => { if (String(pw || '').length < 8) throw err('WEAK', 'Use at least 8 characters');
    const salt = crypto.randomBytes(16).toString('base64'); const k = derive(pw, salt);
    settings.set('secretsMaster', { salt, check: gcm(k, CHECK) }); settings.set('secretsPolicy', 'master'); key = k; return true; };
  const unlock = pw => { const m = master(); if (!m) throw err('NO_MASTER', 'No master password is set');
    const k = derive(pw, m.salt); let ok = false; try { ok = ungcm(k, m.check) === CHECK; } catch {} if (!ok) throw err('BAD_MASTER', 'Wrong master password'); key = k; return true; };
  const lock = () => { key = null; };
  const setNoSave = () => { settings.set('secretsPolicy', 'nosave'); return true; };
  const status = () => ({ keyring: keyring(), policy: keyring() ? 'keyring' : (policy() || (master() ? 'master' : 'none')), masterSet: !!master(), locked: !!master() && !key });
  return { enc, dec, needsMigration, setMaster, unlock, lock, setNoSave, status, keyring };
}
module.exports = { makeSecretCodec, NO_SECURE_MSG, _gcm: gcm, _ungcm: ungcm };
