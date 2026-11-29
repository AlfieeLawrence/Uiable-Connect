'use strict';
// Latest Uiable release + the SHA-256 the install must match (U4). The digest comes from the release's checksums.txt;
// GitHub's own asset digest (when present) must agree with it. No digest -> no install.
const API = 'https://api.github.com/repos/AlfieeLawrence/uiable/releases/latest';
const parseChecksums = (txt, name) => { for (const l of String(txt || '').split(/\r?\n/)) { const m = /^([a-f0-9]{64})\s+\*?(.+?)\s*$/i.exec(l.trim()); if (m && m[2] === name) return m[1].toLowerCase(); } return null; };
const assetDigest = a => { const m = /^sha256:([a-f0-9]{64})$/i.exec(String(a && a.digest || '')); return m ? m[1].toLowerCase() : null; };
async function latestUiable(fetchImpl = fetch, { name = 'uiable.zip', timeout = 8000 } = {}) {
  const H = { Accept: 'application/vnd.github+json', 'User-Agent': 'Uiable-Connect' };
  const r = await fetchImpl(API, { headers: H, signal: AbortSignal.timeout(timeout) }); if (!r.ok) return null;
  const j = await r.json(); const assets = j.assets || []; const a = assets.find(x => x.name === name), ck = assets.find(x => x.name === 'checksums.txt');
  let fromFile = null, error = null;
  if (ck) { try { const c = await fetchImpl(ck.browser_download_url, { headers: { 'User-Agent': 'Uiable-Connect' }, signal: AbortSignal.timeout(timeout) }); if (c.ok) fromFile = parseChecksums(await c.text(), name); } catch {} }
  const fromApi = assetDigest(a);
  if (fromFile && fromApi && fromFile !== fromApi) error = `checksums.txt and GitHub disagree about ${name}'s SHA-256`;
  const sha256 = error ? null : (fromFile || fromApi);
  if (!error && a && !sha256) error = `The release has no checksum for ${name}, so it can't be verified`;
  return { version: String(j.tag_name || '').replace(/^v/, ''), url: a ? a.browser_download_url : null, page: j.html_url, sha256, checksumError: error, checksumSource: fromFile ? 'checksums.txt' : fromApi ? 'github-digest' : null };
}
module.exports = { latestUiable, parseChecksums, assetDigest };
