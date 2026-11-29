'use strict';
// Uiable dashboard proxy helpers (web build): which Connect origins may frame the dashboard, and the header rewrite
// that relaxes X-Frame-Options / frame-ancestors to exactly those origins.
const cleanHost = h => { h = String(h || '').trim(); return /^[a-z0-9.\-]+(:\d+)?$|^\[[0-9a-f:.]+\](:\d+)?$/i.test(h) ? h : ''; };
function connectOrigins(req) { const out = new Set(); if (!req) return out;
  try { const o = req.headers.origin && new URL(req.headers.origin); if (o && /^https?:$/.test(o.protocol)) out.add(o.origin); } catch {}
  const h = cleanHost(req.headers.host); if (h) { out.add('http://' + h); out.add('https://' + h); }
  return out; }
const HOP = ['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'te', 'trailer'];
function frameHeaders(h, anc) { const o = { ...h }; for (const k of HOP) delete o[k]; delete o['x-frame-options'];
  const fa = 'frame-ancestors ' + ["'self'", ...anc].join(' ');
  if (o['content-security-policy']) o['content-security-policy'] = [].concat(o['content-security-policy']).map(v => /frame-ancestors/i.test(v) ? v.replace(/frame-ancestors[^;]*/i, fa) : v + '; ' + fa);
  return o; }
module.exports = { cleanHost, connectOrigins, frameHeaders, HOP };
