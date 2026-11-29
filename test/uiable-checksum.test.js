'use strict';
// U4: Install Uiable verifies the release zip against checksums.txt and refuses on mismatch / missing digest.
const test = require('node:test'), assert = require('node:assert');
const { latestUiable, parseChecksums } = require('../lib/uiable-release');
const { UI_JOB } = require('../src/uiable-install.js');
const SHA = 'c3bc795c184d534e9a9f9d63887c612c73854d63b22fa14cfd0b3817e95bd092', OTHER = 'a'.repeat(64);
const rel = (assets, ck) => async url => url.includes('api.github.com') ? { ok: true, json: async () => ({ tag_name: 'v1.2.8', html_url: 'h', assets }) } : { ok: true, text: async () => ck };
const A = d => [{ name: 'uiable.zip', browser_download_url: 'https://x/uiable.zip', ...(d ? { digest: 'sha256:' + d } : {}) }, { name: 'checksums.txt', browser_download_url: 'https://x/checksums.txt' }];

test('checksums.txt parsing', () => {
  assert.strictEqual(parseChecksums(`${OTHER}  uiable.tar.gz\n${SHA}  uiable.zip\n`, 'uiable.zip'), SHA);
  assert.strictEqual(parseChecksums(`${SHA} *uiable.zip`, 'uiable.zip'), SHA); assert.strictEqual(parseChecksums('junk', 'uiable.zip'), null);
});
test('latest release: digest from checksums.txt, must agree with GitHub, none -> refuse', async () => {
  assert.strictEqual((await latestUiable(rel(A(SHA), `${SHA}  uiable.zip`))).sha256, SHA);
  const bad = await latestUiable(rel(A(OTHER), `${SHA}  uiable.zip`)); assert.strictEqual(bad.sha256, null); assert.match(bad.checksumError, /disagree/);
  const none = await latestUiable(rel([{ name: 'uiable.zip', browser_download_url: 'u' }], '')); assert.strictEqual(none.sha256, null); assert.match(none.checksumError, /no checksum/);
});
test('install job verifies the download and exits on mismatch; no checksum -> no job', () => {
  const job = UI_JOB('https://x/uiable.zip', '1.2.8', 'box', { port: 8080, bind: '127.0.0.1', sha256: SHA });
  assert.match(job, new RegExp(`SHA256='${SHA}'`)); assert.match(job, /sha256sum "\$T\/u\.zip"/); assert.match(job, /checksum mismatch.*exit 16/s);
  assert.ok(job.indexOf('Verifying SHA-256') < job.indexOf('unzip -q'), 'verified before unpacking');
  assert.throws(() => UI_JOB('u', '1', 'box', { port: 8080 }), /No verified checksum/);
});
test('live shell: a tampered zip is refused by the generated script', { skip: process.platform === 'win32' ? 'needs sh' : false }, () => {
  const { execFileSync } = require('child_process'); const fs = require('fs'), os = require('os'), path = require('path');
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ucsum-')); fs.writeFileSync(path.join(d, 'u.zip'), 'tampered');
  const job = UI_JOB('u', '1', 'box', { port: 8080, sha256: SHA }); const i = job.indexOf('echo "==> Verifying'), j = job.indexOf('echo "==> Checksum OK');
  const snippet = `set -eu\nT='${d}'\nSHA256='${SHA}'\n` + job.slice(i, job.indexOf('\n', j) + 1);
  let code = 0, out = ''; try { out = execFileSync('sh', ['-c', snippet], { encoding: 'utf8' }); } catch (e) { code = e.status; out = String(e.stdout); }
  fs.rmSync(d, { recursive: true, force: true });
  assert.strictEqual(code, 16, out); assert.match(out, /checksum mismatch/);
});
