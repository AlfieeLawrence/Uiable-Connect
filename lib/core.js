'use strict';
// Pure Node SSH core (no Electron) so it can be tested headless.
const { Client } = require('ssh2');
const net = require('net');
const fs = require('fs');
const path = require('path');
const { putFile, getFile } = require('./transfer');
const { agentPath } = require('./keys');
const posix = path.posix;
const crypto = require('crypto');
const os = require('os');
const { spawn } = require('child_process');
// OpenSSH-style fingerprint of the raw host key blob: SHA256:base64 (no padding)
const fingerprint = blob => 'SHA256:' + crypto.createHash('sha256').update(blob).digest('base64').replace(/=+$/, '');

function connectOpts(s) {
  const o = { host: s.host, port: Number(s.port) || 22, username: s.username, readyTimeout: Number(s.readyTimeout) || 15000, keepaliveInterval: 20000, keepaliveCountMax: 3 };
  // 'keypass' = key first, password fallback (ssh2 tries every method it has credentials for)
  if (s.auth === 'key' || s.auth === 'keypass') { o.privateKey = s.privateKey; if (s.passphrase) o.passphrase = s.passphrase; }
  if (s.auth === 'password' || s.auth === 'keypass') { o.password = s.password; o.tryKeyboard = true; }
  if (s.auth === 'agent') { o.agent = agentPath(); if (!o.agent) throw new Error('No SSH agent found — start ssh-agent so SSH_AUTH_SOCK is set (or Pageant on Windows)'); }
  if (typeof s.onPrompt === 'function') o.tryKeyboard = true; // key + OTP (e.g. Duo) servers need keyboard-interactive too
  return o;
}

// Every ssh2 Client keeps an 'error' listener for its whole life. ssh2 can emit more than one error for a
// single failed attempt (e.g. "Timed out while waiting for handshake" and then, when the socket closes,
// "Connection lost before handshake"); with a once() listener the second one had no listener and crashed
// the Electron main process. Failures before 'ready' reject the promise (once) and the client is destroyed.
const sshErrLog = (where, e) => { if (process.env.UC_SSH_DEBUG) console.warn('[ssh] ' + where + ': ' + (e && e.message || e)); };
// Safety net for process-level 'uncaughtException' handlers: true only for the network/SSH errors that a
// dropped or refused connection produces (ssh2 levels, socket error codes, frames inside ssh2). Anything else
// is a real bug and must still be surfaced.
const NET_CODES = new Set(['ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'EPIPE', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'EHOSTDOWN', 'ENETDOWN', 'ENOTFOUND', 'EAI_AGAIN', 'ERR_STREAM_DESTROYED', 'ERR_STREAM_WRITE_AFTER_END']);
function isNetworkError(e) {
  if (!e || typeof e !== 'object') return false;
  if (e instanceof TypeError || e instanceof ReferenceError || e instanceof SyntaxError || e instanceof RangeError) return false; // our bugs, even when called from ssh2
  if (e.level && /^(client-socket|client-timeout|client-authentication|protocol|handshake|client-dns)$/.test(e.level)) return true;
  if (e.code && NET_CODES.has(e.code)) return true;
  if (/Connection lost before handshake|Timed out while waiting for handshake|Keepalive timeout|No response from server|Unable to exec|Channel open failure/i.test(e.message || '')) return true;
  return /[\\/]node_modules[\\/]ssh2[\\/]/.test(e.stack || '');
}
// keyboard-interactive (C5): only prompts that look like a password prompt (no echo, mentions password/passphrase)
// get the saved password. Anything else (OTP, Duo, "Verification code") goes to s.onPrompt (a dialog in the UI);
// with no handler, or no answer within KBD_TIMEOUT, the round is answered empty and the server rejects it.
const KBD_TIMEOUT = 120000;
const isPwPrompt = p => !!p && !p.echo && /pass(word|phrase|code)?\b|password/i.test(String(p.prompt || '')) && !/verification|one[- ]time|otp|token|duo|2fa|two[- ]factor|authenticator|code:/i.test(String(p.prompt || ''));
function routeKbd(prompts, password) { // -> answers array when we can answer ourselves, else null
  if (!prompts.length) return [];
  if (password && prompts.every(isPwPrompt)) return prompts.map(() => password);
  return null;
}
function answerKbd(s, info, finish) {
  const prompts = (info.prompts || []).map(p => ({ prompt: String(p.prompt || ''), echo: !!p.echo }));
  const auto = routeKbd(prompts, s.password); if (auto) return finish(auto);
  // mixed rounds (password + code): fill password prompts with the saved password, ask only for the rest
  const ask = prompts.map((p, i) => i).filter(i => !(s.password && isPwPrompt(prompts[i])));
  const merge = a => prompts.map((p, i) => { const k = ask.indexOf(i); return k < 0 ? s.password : (a ? String(a[k] ?? '') : ''); });
  if (typeof s.onPrompt !== 'function') return finish(merge(null));
  let done = false; const end = a => { if (done) return; done = true; clearTimeout(t); finish(merge(Array.isArray(a) && a.length === ask.length ? a : null)); };
  const t = setTimeout(() => end(null), Number(s.promptTimeout) || KBD_TIMEOUT);
  Promise.resolve().then(() => s.onPrompt({ name: String(info.name || ''), instructions: String(info.instructions || ''), prompts: ask.map(i => prompts[i]), timeoutMs: Number(s.promptTimeout) || KBD_TIMEOUT, host: s.host, username: s.username }))
    .then(end, () => end(null));
}
function openClient(s) {
  return new Promise((resolve, reject) => {
    const c = new Client();
    let done = false, hk = null;
    const fail = e => { if (done) return; done = true; try { c.destroy ? c.destroy() : c.end(); } catch {} reject(hk ? new Error(hk) : e); };
    c.on('keyboard-interactive', (name, instructions, _l, prompts, finish) => answerKbd(s, { name, instructions, prompts }, finish));
    c.once('ready', () => { if (done) return; done = true; resolve(c); });
    c.on('error', (e) => { if (!done) fail(e); else sshErrLog('client', e); }); // never removed
    c.on('close', () => fail(new Error('Connection closed before the SSH handshake finished')));
    // Trust on first use: no saved key -> HOSTKEY_UNKNOWN, different key -> HOSTKEY_CHANGED. Checked before any auth is sent.
    const hostVerifier = key => { const fp = fingerprint(key); if (s.hostKey && s.hostKey === fp) return true; hk = (s.hostKey ? 'HOSTKEY_CHANGED ' : 'HOSTKEY_UNKNOWN ') + fp; return false; };
    const opts = { ...connectOpts(s), hostVerifier }; if (s._sock) opts.sock = s._sock; // jump host channel
    try { c.connect(opts); } catch (e) { fail(e); }
  });
}

function exec(c, cmd, { timeout = 20000, input = null } = {}) {
  return new Promise((resolve, reject) => {
    c.exec(cmd, (err, st) => {
      if (err) return reject(err);
      if (input != null) { try { st.end(input); } catch {} } // stdin (secrets that must not go on the command line)
      let out = '', errOut = '', t = setTimeout(() => { st.close(); reject(new Error('Command timed out')); }, timeout);
      st.on('data', d => out += d).stderr.on('data', d => errOut += d);
      st.on('close', (code) => { clearTimeout(t); resolve({ code, out, err: errOut }); });
      st.on('error', e => { clearTimeout(t); reject(e); }); if (st.stderr && st.stderr.on) st.stderr.on('error', () => {});
    });
  });
}

const STATS_CMD = `head -1 /proc/stat; grep -E '^(MemTotal|MemAvailable|SwapTotal|SwapFree):' /proc/meminfo; cat /proc/uptime; cat /proc/loadavg; nproc 2>/dev/null; echo ---DF; df -PkT -x tmpfs -x devtmpfs -x squashfs -x overlay 2>/dev/null | tail -n +2; echo ---HN; hostname; . /etc/os-release 2>/dev/null; echo "$PRETTY_NAME"; echo ---GPU; command -v nvidia-smi >/dev/null 2>&1 && nvidia-smi --query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu --format=csv,noheader,nounits 2>/dev/null || true; echo ---NET; cat /proc/net/dev 2>/dev/null || true; echo ---DISKIO; cat /proc/diskstats 2>/dev/null || true; echo ---TEMP; for z in /sys/class/thermal/thermal_zone*/temp; do [ -r "$z" ] || continue; t=$(cat "\${z%/temp}/type" 2>/dev/null); v=$(cat "$z" 2>/dev/null); echo "$t $v"; done 2>/dev/null || true`;

function parseGpu(txt) {
  const lines = (txt || '').trim().split('\n').map(l => l.trim()).filter(l => l && !/^---/.test(l) && !/NVIDIA-SMI|failed|not found/i.test(l));
  if (!lines.length) return null;
  const gpus = [];
  for (const l of lines) {
    const p = l.split(',').map(s => s.trim());
    if (p.length < 2 || !p[0]) continue;
    const num = (i) => (p[i] === '' || p[i] == null || /\[N\/A\]/i.test(p[i]) ? null : Number(p[i]));
    const util = num(1), mu = num(2), mt = num(3), temp = num(4);
    gpus.push({
      name: p[0],
      util: util == null || isNaN(util) ? null : util,
      memUsed: mu == null || isNaN(mu) ? null : mu * 1024 * 1024,
      memTotal: mt == null || isNaN(mt) ? null : mt * 1024 * 1024,
      temp: temp == null || isNaN(temp) ? null : temp,
    });
  }
  if (!gpus.length) return null;
  const utils = gpus.map(g => g.util).filter(v => v != null);
  return {
    name: gpus[0].name + (gpus.length > 1 ? ` +${gpus.length - 1}` : ''),
    util: utils.length ? utils.reduce((a, b) => a + b, 0) / utils.length : null,
    memUsed: gpus.reduce((a, g) => a + (g.memUsed || 0), 0) || null,
    memTotal: gpus.reduce((a, g) => a + (g.memTotal || 0), 0) || null,
    temp: gpus[0].temp,
    count: gpus.length,
  };
}

function parseNetCounters(txt) {
  let rx = 0, tx = 0; const ifaces = [];
  for (const l of (txt || '').split('\n')) {
    const m = l.match(/^\s*([A-Za-z0-9._-]+):\s*(.*)$/);
    if (!m || m[1] === 'lo') continue;
    const f = m[2].trim().split(/\s+/).map(Number);
    if (f.length < 9 || isNaN(f[0]) || isNaN(f[8])) continue;
    rx += f[0]; tx += f[8]; ifaces.push(m[1]);
  }
  return { rx, tx, ifaces };
}

function parseDiskCounters(txt) {
  let read = 0, write = 0; const disks = [];
  const whole = /^(sd[a-z]+|vd[a-z]+|hd[a-z]+|xvd[a-z]+|nvme\d+n\d+|mmcblk\d+)$/;
  for (const l of (txt || '').split('\n')) {
    const p = l.trim().split(/\s+/);
    if (p.length < 14) continue;
    const name = p[2];
    if (!whole.test(name)) continue;
    const sr = Number(p[5]), sw = Number(p[9]);
    if (isNaN(sr) || isNaN(sw)) continue;
    read += sr * 512; write += sw * 512; disks.push(name);
  }
  return { read, write, disks };
}

function parseTemp(txt) {
  const rows = [];
  for (const l of (txt || '').split('\n')) {
    const m = l.trim().match(/^(\S+)\s+(\d+)$/);
    if (!m) continue;
    const c = Number(m[2]) / 1000;
    if (!isFinite(c) || c <= 0 || c > 150) continue;
    rows.push({ type: m[1], c });
  }
  if (!rows.length) return null;
  const pref = /x86_pkg|cpu-thermal|cpu_thermal|soc_thermal|cpu|pkg/i;
  const hit = rows.find(r => pref.test(r.type)) || rows[0];
  return { c: hit.c, type: hit.type };
}

function ratePair(cur, prev, dt, a, b) {
  if (!prev || !(dt > 0.4)) return null;
  const da = cur[a] - prev[a], db = cur[b] - prev[b];
  if (da < 0 || db < 0) return null; // counter reset
  return { [a]: da / dt, [b]: db / dt };
}

function parseStats(txt, prev) {
  const [a, b] = txt.split('---DF\n');
  const [dfTxt, hnPart] = (b || '').split('---HN\n');
  const [hn, gpuPart] = (hnPart || '').split('---GPU\n');
  const [gpuTxt, netPart] = (gpuPart || '').split('---NET\n');
  const [netTxt, dioPart] = (netPart || '').split('---DISKIO\n');
  const [diskioTxt, tempTxt] = (dioPart || '').split('---TEMP\n');
  const L = a.trim().split('\n');
  const cpuF = L[0].split(/\s+/).slice(1).map(Number);
  const idle = cpuF[3] + (cpuF[4] || 0), total = cpuF.reduce((x, y) => x + y, 0);
  let cpu = null;
  if (prev && total > prev.total) cpu = Math.max(0, Math.min(100, 100 * (1 - (idle - prev.idle) / (total - prev.total))));
  const mem = {}; L.forEach(l => { const m = l.match(/^(\w+):\s+(\d+)/); if (m) mem[m[1]] = Number(m[2]) * 1024; });
  const up = L.find(l => /^\d+\.\d+ \d+\.\d+$/.test(l)); const load = L.find(l => /^\d+\.\d+ \d+\.\d+ \d+\.\d+ /.test(l));
  const cores = Number(L[L.length - 1]) || null;
  const disks = (dfTxt || '').trim().split('\n').filter(Boolean).map(l => { const p = l.split(/\s+/); return { fs: p[0], type: p[1], size: p[2] * 1024, used: p[3] * 1024, mount: p.slice(6).join(' ') }; })
    .filter(d => d.size > 0 && !/^\/(run|boot\/efi|snap)/.test(d.mount));
  const [hostname, os] = (hn || '').trim().split('\n');
  const gpu = parseGpu(gpuTxt);
  const netC = parseNetCounters(netTxt);
  const dioC = parseDiskCounters(diskioTxt);
  const tempInfo = parseTemp(tempTxt);
  const now = Date.now();
  const dt = prev && prev.t ? (now - prev.t) / 1000 : 0;
  const netR = ratePair(netC, prev && prev.net, dt, 'rx', 'tx');
  const dioR = ratePair(dioC, prev && prev.disk, dt, 'read', 'write');
  const net = netR ? { rx: netR.rx, tx: netR.tx, ifaces: netC.ifaces } : { rx: null, tx: null, ifaces: netC.ifaces };
  const diskIO = dioR ? { read: dioR.read, write: dioR.write, disks: dioC.disks } : { read: null, write: null, disks: dioC.disks };
  const temp = tempInfo ? tempInfo.c : null;
  return {
    cpu, cores, raw: { idle, total, t: now, net: { rx: netC.rx, tx: netC.tx }, disk: { read: dioC.read, write: dioC.write } },
    memTotal: mem.MemTotal, memUsed: mem.MemTotal - mem.MemAvailable, swapTotal: mem.SwapTotal, swapUsed: mem.SwapTotal - mem.SwapFree,
    uptime: up ? Number(up.split(' ')[0]) : null, load: load ? load.split(' ').slice(0, 3).map(Number) : null,
    disks, hostname, os, gpu, net, diskIO, temp, tempType: tempInfo ? tempInfo.type : null,
  };
}

class Session {
  constructor(server, emit) { this.server = server; this.emit = emit || (() => {}); this.forwards = new Map(); this.shells = new Map(); this._sftp = null; this.prevCpu = null;
    this._jumpClient = server._sock && server._sock._jumpClient || null; }
  async connect() {
    this.client = await openClient(this.server);
    this.client.on('close', () => { this.closed = true; for (const f of this.forwards.values()) this._killForward(f); this.forwards.clear(); try { this._jumpClient && this._jumpClient.end(); } catch {} this.emit('closed', {}); });
    this.client.on('error', e => this.emit('error', { message: e.message }));
    return this;
  }
  _killForward(f) { if (f.remote) { try { this.client.unforwardIn(f.def.remoteHost || '127.0.0.1', Number(f.def.remotePort), () => {}); this.client.removeListener('tcp connection', f.onConn); } catch {} return; }
    f.server.close(); for (const sock of f.st.socks) sock.destroy(); f.st.socks.clear(); }
  end() { this.manual = true; for (const f of this.forwards.values()) this._killForward(f); this.forwards.clear(); try { this.client.end(); } catch {} try { this._jumpClient && this._jumpClient.end(); } catch {} }
  exec(cmd, o) { return exec(this.client, cmd, o); }
  sftp() { if (this._sftp) return Promise.resolve(this._sftp);
    return new Promise((res, rej) => this.client.sftp((e, s) => { if (e) return rej(e); this._sftp = s; s.on('close', () => this._sftp = null); s.on('error', e => { this._sftp = null; sshErrLog('sftp', e); }); res(s); })); }

  async stats() { const r = await this.exec(STATS_CMD, { timeout: 10000 }); const s = parseStats(r.out, this.prevCpu); this.prevCpu = s.raw; delete s.raw; return s; }

  // Uiable is identified by its /api/state JSON, not just "something listens on 8080" — any other web
  // app on that port won't answer it. Every listening TCP port is probed, plus the port in
  // /opt/uiable/.env, so a Uiable on a custom port is still found.
  async detectUiable(port) {
    const extra = Number(port) > 0 ? Number(port) : '';
    const r = await this.exec(String.raw`
probe() { (curl -fs -m 2 "http://$1/api/state" 2>/dev/null || wget -qO- -T 2 "http://$1/api/state" 2>/dev/null) | head -c 1500 | tr '\n' ' '; }
EP=$(sed -n 's/^UIABLE_PORT=//p' /opt/uiable/.env 2>/dev/null | tail -1)
EB=$(sed -n 's/^UIABLE_BIND=//p' /opt/uiable/.env 2>/dev/null | tail -1)
case "$EB" in 0.0.0.0|::|'') EB=127.0.0.1;; esac
# the install's own bind+port is authoritative: probe it first, scan only if it misses
O=""
for HP in $EB:$EP 127.0.0.1:$EP 127.0.0.1:${extra}; do O=$(probe $HP); [ -n "$O" ] && break; done
if [ -z "$O" ]; then
  if command -v ss >/dev/null 2>&1; then L=$(ss -tlnH 2>/dev/null | awk '{print $4}' | sed 's/.*://' | sort -un)
  elif command -v netstat >/dev/null 2>&1; then L=$(netstat -tln 2>/dev/null | awk 'NR>2{print $4}' | sed 's/.*://' | sort -un); fi
  for P in $(echo 8080 $L | tr ' ' '\n' | sort -un | head -14); do
    ( Q=$(probe 127.0.0.1:$P); [ -n "$Q" ] && echo "@@127.0.0.1:$P $Q" ) &
  done; wait
else echo "@@$EB:$EP $O"; fi
FV=$(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' /opt/uiable/package.json 2>/dev/null | head -1)
echo "files=$FV"
echo "envport=$EP"`, { timeout: 15000 }).catch(() => ({ out: '' }));
    let found = null;
    for (const l of (r.out || '').split('\n')) {
      const m = l.match(/^@@(\S+)\s+(\{.*)/); if (!m || found) continue;
      // /api/state returns JSON containing "version" (and usually "uiable"); either marker is enough
      if (!/"version"\s*:/.test(m[2]) && !/uiable/i.test(m[2])) continue;
      const v = m[2].match(/"version"\s*:\s*"([^"]+)"/);
      found = { port: Number(m[1].split(':').pop()), version: v ? v[1] : null };
    }
    let filesVer = null, envPort = '';
      for (const l of (r.out || '').split('\n')) {
        const fm = l.match(/^files=(.*)$/); if (fm && fm[1]) filesVer = fm[1].trim() || null;
        const pm = l.match(/^envport=(.*)$/); if (pm && pm[1]) envPort = pm[1].trim();
      }
      const installed = !!(found || filesVer);
      return {
        reachable: !!found,
        running: !!found,
        isUiable: installed,
        installed,
        version: (found && found.version) || filesVer || null,
        filesVersion: filesVer,
        port: found ? found.port : (Number(envPort) || extra || 8080)
      };
  }

  // ---- port forwarding: local listener -> forwardOut over SSH
  checkLocalPort(port, bind = '127.0.0.1') {
    return new Promise(res => { const s = net.createServer(); s.once('error', e => res({ free: false, error: e.code })); s.listen(port, bind, () => s.close(() => res({ free: true }))); });
  }
  startForward(f) {
    return new Promise((resolve, reject) => {
      // Same id but different definition (e.g. the Uiable port changed) -> restart so nothing stays stale.
      const ex = this.forwards.get(f.id);
      if (ex) { if (ex.def.remoteHost === (f.remoteHost || '127.0.0.1') && +ex.def.remotePort === +f.remotePort && +ex.def.localPort === +f.localPort) return resolve(this.forwardStatus(f.id));
        this.stopForward(f.id); }
      const bind = f.bind || '127.0.0.1';
      const st = { id: f.id, conns: 0, bytes: 0, error: null, socks: new Set() };
      const srv = net.createServer(sock => {
        st.conns++; st.socks.add(sock); sock.on('close', () => st.socks.delete(sock)); sock.on('error', () => {}); // a reset local socket must not throw
        this.client.forwardOut(sock.remoteAddress || '127.0.0.1', sock.remotePort || 0, f.remoteHost || '127.0.0.1', Number(f.remotePort), (err, ch) => {
          if (err) { st.error = err.message; this.emit('forward', { ...st }); sock.destroy(); st.conns--; return; }
          sock.pipe(ch).pipe(sock);
          const fin = () => { st.conns = Math.max(0, st.conns - 1); };
          ch.on('close', () => { sock.destroy(); }); ch.on('error', () => sock.destroy()); sock.on('close', fin); sock.on('error', () => { try { ch.close(); } catch {} });
        });
      });
      srv.once('error', e => { this.forwards.delete(f.id); reject(new Error(e.code === 'EADDRINUSE' ? `Local port ${f.localPort} is already in use on this PC` : e.message)); });
      srv.listen(Number(f.localPort), bind, () => { this.forwards.set(f.id, { server: srv, st, def: f }); resolve(this.forwardStatus(f.id)); });
    });
  }
  stopForward(id) { const f = this.forwards.get(id); if (f) { this._killForward(f); this.forwards.delete(id); } return { id, active: false }; }
  forwardStatus(id) { const f = this.forwards.get(id); return f ? { id, active: true, conns: f.st.conns, error: f.st.error } : { id, active: false }; }

  // Remote (-R) forward: the SERVER listens on remoteHost:remotePort; each connection is piped to
  // localHost:localPort on the machine running this app.
  startRemote(f) {
    return new Promise((resolve, reject) => {
      const remoteHost = f.remoteHost || '127.0.0.1';
      const ex = this.forwards.get(f.id); if (ex) this._killForward(ex), this.forwards.delete(f.id);
      const onConn = (info, accept) => { if (info.destPort !== Number(f.remotePort) || info.destIP !== remoteHost) return;
        const ch = accept(); const l = net.connect(Number(f.localPort), f.localHost || '127.0.0.1');
        ch.pipe(l).pipe(ch); ch.on('error', () => l.destroy()); l.on('error', () => ch.destroy()); };
      this.client.forwardIn(remoteHost, Number(f.remotePort), e => {
        if (e) return reject(new Error(`Server refused to listen on ${remoteHost}:${f.remotePort} — ${e.message}. Check AllowTcpForwarding/GatewayPorts in sshd_config`));
        this.client.on('tcp connection', onConn);
        this.forwards.set(f.id, { remote: true, st: { id: f.id, conns: 0, bytes: 0, error: null, socks: new Set() }, def: f, onConn });
        resolve(this.forwardStatus(f.id)); });
    });
  }

  // ---- interactive shells (opts.sudo -> root login shell via sudo -S/-n on this PTY)
  openShell(id, cols, rows, opts = {}) {
    const wantSudo = !!(opts && opts.sudo);
    // Two elevated modes. root: a full root login (`sudo -i`: root's HOME, PATH, cwd and profile).
    // sudo (default): a root shell that keeps your environment (`sudo -E -s`: your HOME, cwd and variables);
    // falls back to `sudo -s` where the policy refuses -E. Both use the hidden-password step below.
    const sudoCmd = opts && opts.root ? 'sudo -i' : 'sudo -E -s';
    const sudoN = opts && opts.root ? 'sudo -n -i' : 'sudo -n -E -s';
    const pw = opts && opts.password;
    const pty = { term: 'xterm-256color', cols, rows };
    const wire = (st) => {
      this.shells.set(id, st);
      st.on('error', e => sshErrLog('shell', e)); if (st.stderr && st.stderr.on) st.stderr.on('error', () => {});
      st.on('data', d => this.emit('shell-data', { sid: id, data: d.toString('utf8') }));
      if (st.stderr && typeof st.stderr.on === 'function') st.stderr.on('data', d => this.emit('shell-data', { sid: id, data: d.toString('utf8') }));
      // when the whole connection drops, mark the exit 'lost' so the app can keep the tab for auto-reconnect
      st.on('close', () => { this.shells.delete(id); setTimeout(() => this.emit('shell-exit', { sid: id, ...(this.closed && !this.manual ? { lost: true } : {}) }), this.closed ? 0 : 150); });
    };
    return new Promise((res, rej) => {
      if (!wantSudo) {
        return this.client.shell(pty, (e, st) => { if (e) return rej(e); wire(st); res(id); });
      }
      // Root shell: the password never goes through the PTY (it would echo before sudo turns echo off).
      // It is written to a 0700-dir file, opened on fd 3 and deleted, then `sudo -S -v` reads it from fd 3
      // to cache the credential for this tty, and the root shell then starts without prompting.
      // (With timestamp_timeout=0, sudo just shows its own no-echo prompt.)
      const hasPw = pw != null && String(pw) !== '';
      // Everything the PTY prints before the ready marker (the setup step) is dropped, and the tab only counts
      // as open once the marker arrives, so nothing from the credential step can ever reach the terminal.
      const MARK = 'UC-SUDO-READY-' + crypto.randomBytes(6).toString('hex');
      // -E needs SETENV in sudoers (implied by `ALL`); probe it with the cached credential and fall back to -s.
      // Root's history goes to root's own file, never a root-owned ~/.bash_history in your home.
      const execSudo = c => /-E -s$/.test(c) ? `RH=$(getent passwd root 2>/dev/null | cut -d: -f6); if ${c.replace(/-E -s$/, '-E')} -n true 2>/dev/null; then HISTFILE="\${RH:-/root}/.bash_history" exec ${c}; else exec ${c.replace(' -E', '')}; fi` : `exec ${c}`;
      const start = (setup, cmd, pf) => this.client.exec(`${setup}printf '\\033]9;%s\\007' ${MARK}; ${execSudo(cmd)}`, { pty }, (e, st) => {
        if (e) { if (pf) this.exec(`rm -f ${shq(pf)}`, { timeout: 10000 }).catch(() => {}); return rej(new Error(e.message || 'sudo shell failed')); }
        if (pf) setTimeout(() => this.exec(`rm -f ${shq(pf)}`, { timeout: 10000 }).catch(() => {}), 15000); // safety net
        const gate = `\x1b]9;${MARK}\x07`; let buf = '', open = false;
        const done = rest => { if (open) return; open = true; clearTimeout(t); st.removeListener('data', pre); if (st.stderr) st.stderr.removeListener('data', pre);
          wire(st); if (rest) this.emit('shell-data', { sid: id, data: rest }); res(id); };
        const pre = d => { buf += d.toString('utf8'); const i = buf.indexOf(gate); if (i >= 0) done(buf.slice(i + gate.length)); else if (buf.length > 65536) buf = buf.slice(-4096); };
        const t = setTimeout(() => done(''), 20000); // never hang a tab; the pre-marker output is still dropped
        st.on('error', e => { if (!open) { clearTimeout(t); open = true; rej(new Error(e.message || 'sudo shell failed')); } });
        st.on('data', pre); if (st.stderr) st.stderr.on('data', pre);
        st.once('close', () => { if (!open) { clearTimeout(t); open = true; rej(new Error('sudo shell closed before it started')); } });
      });
      // Prefer passwordless sudo (NOPASSWD / cached timestamp) even when a password is saved.
      (async () => {
        if (!hasPw || await sudoCanNopass(this, { timeout: 15000 })) return start('', sudoN);
        const dir = (await this.home()) + '/.uiable-connect', pf = dir + '/.s' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
        await this.exec(`mkdir -p -m 700 ${shq(dir)}`, { timeout: 15000 });
        await this.writeText(pf, String(pw) + '\n');
        // Echo is off while the credential is cached, so nothing typed or sent early (e.g. the Docker/tmux
        // command) is echoed by the tty; it's back on before the root shell starts (which echoes input itself).
        start(`stty -echo 2>/dev/null; exec 3< ${shq(pf)}; rm -f ${shq(pf)}; sudo -S -p '' -v <&3 >/dev/null 2>&1; exec 3<&-; stty echo 2>/dev/null; `, sudoCmd, pf);
      })().catch(e => rej(new Error(e.message || 'sudo shell failed')));
    });
  }
  shellWrite(id, d) { const s = this.shells.get(id); if (s) s.write(d); }
  shellResize(id, cols, rows) { const s = this.shells.get(id); if (s) s.setWindow(rows, cols, 0, 0); }
  shellClose(id) { const s = this.shells.get(id); if (s) s.close(); }

  // ---- SFTP
  async home() { const s = await this.sftp(); return new Promise((r) => s.realpath('.', (e, p) => r(e ? '/' : p))); }
  async list(dir) {
    const s = await this.sftp();
    const items = await new Promise((r, j) => s.readdir(dir, (e, l) => e ? j(e) : r(l)));
    return items.map(i => ({ name: i.filename, size: i.attrs.size, mtime: i.attrs.mtime * 1000, mode: i.attrs.mode,
      dir: (i.attrs.mode & 0o170000) === 0o040000, link: (i.attrs.mode & 0o170000) === 0o120000 }))
      .sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name));
  }
  async isDir(p) { const s = await this.sftp(); return new Promise(r => s.stat(p, (e, st) => r(!e && st.isDirectory()))); }
  async mkdir(p) { const s = await this.sftp(); return new Promise((r, j) => s.mkdir(p, e => e ? j(e) : r(true))); }
  async rename(a, b) { const s = await this.sftp(); return new Promise((r, j) => s.rename(a, b, e => e ? j(e) : r(true))); }
  async remove(p) {
    // recursive delete; use rm -rf via exec for dirs (much faster than walking SFTP)
    if (await this.isDir(p)) { const q = p.replace(/'/g, `'\\''`); const r = await this.exec(`rm -rf -- '${q}'`); if (r.code) throw new Error(r.err || 'rm failed'); return true; }
    const s = await this.sftp(); return new Promise((r, j) => s.unlink(p, e => e ? j(e) : r(true)));
  }
  async readText(p, max = 2 * 1024 * 1024) {
    const s = await this.sftp();
    const st = await new Promise((r, j) => s.stat(p, (e, x) => e ? j(e) : r(x)));
    if (st.size > max) throw new Error('File is larger than 2 MB, download it instead');
    const buf = await new Promise((r, j) => s.readFile(p, (e, b) => e ? j(e) : r(b)));
    if (buf.includes(0)) throw new Error('This looks like a binary file');
    return buf.toString('utf8');
  }
  async writeText(p, txt) { const s = await this.sftp(); return new Promise((r, j) => s.writeFile(p, txt, e => e ? j(e) : r(true))); }
  // opts: { isDead() -> cancel, resume (default true) }. Cancelling throws code CANCELLED with err.part (the partial file).
  async upload(local, remoteDir, onProg, opts = {}) {
    const s = await this.sftp(); const name = path.basename(local); const dest = posix.join(remoteDir, name);
    const st = fs.statSync(local);
    if (st.isDirectory()) { await this.mkdir(dest).catch(() => {}); for (const n of fs.readdirSync(local)) await this.upload(path.join(local, n), dest, onProg, opts); return dest; }
    await putFile(s, local, dest, { onProg, isDead: opts.isDead, resume: opts.resume !== false, name });
    return dest;
  }
  async download(remote, localDir, onProg, opts = {}) {
    const s = await this.sftp(); const name = posix.basename(remote); const dest = path.join(localDir, name);
    if (await this.isDir(remote)) { fs.mkdirSync(dest, { recursive: true }); for (const i of await this.list(remote)) await this.download(posix.join(remote, i.name), dest, onProg, opts); return dest; }
    await getFile(s, remote, dest, { onProg, isDead: opts.isDead, resume: opts.resume !== false, name });
    return dest;
  }

  // Server -> server copy, relayed through this app (never on disk). isDead() cancels mid-stream.
  async copyTo(dstSession, remote, dstDir, onProg, isDead) {
    const name = posix.basename(remote.replace(/\/+$/, '')); const dest = posix.join(dstDir, name);
    if (await this.isDir(remote)) { await dstSession.mkdir(dest).catch(() => {}); for (const i of await this.list(remote)) { if (isDead && isDead()) throw new Error('Cancelled'); await this.copyTo(dstSession, posix.join(remote, i.name), dest, onProg, isDead); } return dest; }
    const s = await this.sftp(), d = await dstSession.sftp();
    const st0 = await new Promise(r => s.stat(remote, (e, x) => r(e ? null : x)));
    const rd = s.createReadStream(remote), wr = d.createWriteStream(dest);
    let t = 0; rd.on('data', c => { t += c.length; if (isDead && isDead()) { rd.destroy(); wr.destroy(); } onProg && onProg({ name, t, tot: st0 ? st0.size : 0 }); });
    await new Promise((r, j) => { rd.on('error', j); wr.on('error', j); wr.on('close', r); rd.pipe(wr); });
    if (isDead && isDead()) throw new Error('Cancelled');
    return dest;
  }
}

// sudo for things that need a password: the password goes to sudo's stdin through a file descriptor,
// never on a command line (it would show in `ps`) and never into a log. The password file lives in a
// 0700 dir, is opened by the shell, deleted immediately, and sudo reads it from the still-open fd.
const shq = x => "'" + String(x).replace(/'/g, `'\\''`) + "'";
// sudo -n true: only the exit code matters. sudo-rs (Ubuntu 26.04) wording differs from classic sudo, so
// never decide from the message. 0 = no password needed (NOPASSWD or a cached timestamp).
const sudoNopassOk = r => !!(r && r.code === 0);
async function sudoCanNopass(sess, opts) {
  const r = await sess.exec('sudo -n true', { timeout: Math.min(Number(opts && opts.timeout) || 15000, 30000) });
  return sudoNopassOk(r);
}
// In-flight connect: concurrent conn:connect calls for the same server share one promise so a second
// attempt cannot replace a live session (which would drop an upload already in progress).
function inflightConnect(map, id, run) {
  if (map.has(id)) return map.get(id);
  const p = Promise.resolve().then(run);
  map.set(id, p);
  p.finally(() => { if (map.get(id) === p) map.delete(id); });
  return p;
}
const isIpcDropped = e => /reply was never sent?/i.test(String((e && e.message) || e || ''));

async function sudoExec(sess, cmd, pw, opts) {
  if (await sudoCanNopass(sess, opts)) return sess.exec(`sudo -n sh -c ${shq(cmd)}`, opts);
  if (pw == null || String(pw) === '') throw new Error('sudo password required');
  // unique per call: concurrent sudo ops (stats + files + docker) must not delete each other's file
  const dir = (await sess.home()) + '/.uiable-connect', pf = dir + '/.p' + Date.now().toString(36) + crypto.randomBytes(4).toString('hex');
  try {
    await sess.exec(`mkdir -p -m 700 ${shq(dir)}`, { timeout: 15000 });
    await sess.writeText(pf, pw + '\n');
    const r = await sess.exec(`exec 3< ${shq(pf)}; rm -f ${shq(pf)}; sudo -S -p '' sh -c ${shq(cmd)} <&3`, opts);
    if (r.code && /incorrect|try again|Sorry/i.test(r.err || '')) throw new Error('Wrong sudo password');
    return r;
  } finally { sess.exec(`rm -f ${shq(pf)}`, { timeout: 10000 }).catch(() => {}); }
}

// ---- telnet: one TCP socket per shell tab, minimal IAC negotiation (refuse all options).
// connType 'raw' skips all negotiation — a plain TCP pipe for serial-over-IP consoles, debug ports etc.
class TelnetSession {
  constructor(server, emit) { this.server = server; this.emit = emit || (() => {}); this.shells = new Map(); this.raw = server.connType === 'raw'; }
  connect() { this.closed = false; return Promise.resolve(this); }
  end() { this.manual = true; this.closed = true; for (const s of this.shells.values()) s.destroy(); this.shells.clear(); }
  _socket(sid) {
    const s = net.connect({ host: this.server.host, port: Number(this.server.port) || 23 });
    if (this.raw) { s.on('data', d => this.emit('shell-data', { sid, data: d.toString('utf8') }));
      s.on('close', () => { this.shells.delete(sid); this.emit('shell-exit', { sid }); if (!this.shells.size) { this.closed = true; this.emit('closed', {}); } });
      s.on('error', e => this.emit('error', { message: e.message })); return s; }
    // tiny telnet state machine: refuse every option negotiation, skip sub-negotiations, unescape IAC IAC
    let iac = 0, verb = 0; // 0 data, 1 got IAC, 2 got IAC+verb (option byte next), 3 in sub-negotiation, 4 SB+got IAC
    s.on('data', d => { const out = []; const rep = [];
      for (const b of d) {
        if (iac === 1) {
          if (b === 255) { out.push(b); iac = 0; } else if (b === 250) iac = 3;
          else if (b === 240 || b === 241 || b === 249) iac = 0; else { verb = b; iac = 2; } continue; }
        if (iac === 2) { // refuse every option: DO->WONT, WILL->DONT; DONT/WONT need no reply
          if (verb === 253) rep.push(255, 252, b); else if (verb === 251) rep.push(255, 254, b); iac = 0; continue; }
        if (iac === 3) { if (b === 255) iac = 4; continue; }
        if (iac === 4) { iac = b === 240 ? 0 : 3; continue; }
        if (b === 255) { iac = 1; continue; }
        out.push(b);
      }
      if (rep.length) s.write(Buffer.from(rep));
      if (out.length) this.emit('shell-data', { sid, data: Buffer.from(out).toString('utf8') }); });
    s.on('close', () => { this.shells.delete(sid); this.emit('shell-exit', { sid }); if (!this.shells.size) { this.closed = true; this.emit('closed', {}); } });
    s.on('error', e => this.emit('error', { message: e.message }));
    return s;
  }
  openShell(sid) { const s = this._socket(sid); this.shells.set(sid, s); return new Promise((res, rej) => { s.once('connect', () => res(sid)); s.once('error', rej); }); }
  shellWrite(sid, d) { const s = this.shells.get(sid); if (s) s.write(d); }
  shellResize() {}
  shellClose(sid) { const s = this.shells.get(sid); if (s) s.destroy(); }
}

// ---- serial (USB and Bluetooth SPP — a paired Bluetooth device shows up as a COM port).
// Desktop only: the optional `serialport` package is lazy-required so Docker/mobile builds don't need it.
function serialLib() { try { return require('serialport'); } catch { return null; } }
async function listSerial() { const L = serialLib(); if (!L) throw new Error('Serial support is not available in this build');
  return (await L.SerialPort.list()).map(p => ({ path: p.path, name: p.friendlyName || p.description || p.path })); }
class SerialSession {
  constructor(server, emit) { this.server = server; this.emit = emit || (() => {}); this.shells = new Map(); this.port = null; }
  connect() {
    const L = serialLib(); if (!L) return Promise.reject(new Error('Serial support is not available in this build'));
    return new Promise((res, rej) => {
      this.port = new L.SerialPort({ path: this.server.serialPath, baudRate: Number(this.server.baudRate) || 115200, autoOpen: false });
      this.port.open(e => { if (e) return rej(new Error(e.message));
        this.port.on('data', d => { const t = d.toString('utf8'); for (const sid of this.shells.keys()) this.emit('shell-data', { sid, data: t }); });
        this.port.on('close', () => { this.closed = true; this.emit('closed', {}); for (const sid of this.shells.keys()) this.emit('shell-exit', { sid }); this.shells.clear(); });
        this.port.on('error', e => this.emit('error', { message: e.message }));
        this.closed = false; res(this); });
    });
  }
  end() { this.manual = true; this.closed = true; try { this.port && this.port.isOpen && this.port.close(); } catch {} this.shells.clear(); }
  openShell(sid) { this.shells.set(sid, true); return Promise.resolve(sid); }
  shellWrite(sid, d) { if (this.shells.has(sid) && this.port && this.port.isOpen) this.port.write(d); }
  shellResize() {}
  shellClose(sid) { this.shells.delete(sid); }
}

// ---- local shell: a terminal on the machine running the app (powershell/bash; in Docker, the
// container's own shell). No PTY so TUIs like vim won't work — fine for commands.
class LocalSession {
  constructor(server, emit) { this.server = server; this.emit = emit || (() => {}); this.shells = new Map(); }
  connect() { this.closed = false; return Promise.resolve(this); }
  end() { this.manual = true; this.closed = true; for (const s of this.shells.values()) { try { s.kill(); } catch {} } this.shells.clear(); this.emit('closed', {}); }
  openShell(sid) {
    return new Promise((res, rej) => {
      const sh = spawn(process.platform === 'win32' ? 'powershell.exe' : (process.env.SHELL || '/bin/sh'), process.platform === 'win32' ? ['-NoLogo'] : ['-i'], { env: process.env, cwd: os.homedir(), stdio: ['pipe', 'pipe', 'pipe'] });
      sh.on('error', rej);
      sh.stdout.on('data', d => this.emit('shell-data', { sid, data: d.toString('utf8') }));
      sh.stderr.on('data', d => this.emit('shell-data', { sid, data: d.toString('utf8') }));
      sh.on('exit', () => { this.shells.delete(sid); this.emit('shell-exit', { sid }); });
      this.shells.set(sid, sh); res(sid);
    });
  }
  shellWrite(sid, d) { const s = this.shells.get(sid); if (s) { try { s.stdin.write(d); } catch {} } }
  shellResize() {}
  shellClose(sid) { const s = this.shells.get(sid); if (s) { try { s.kill(); } catch {} } }
}

function makeSession(server, emit) {
  if (server.connType === 'telnet' || server.connType === 'raw') return new TelnetSession(server, emit);
  if (server.connType === 'serial') return new SerialSession(server, emit);
  if (server.connType === 'local') return new LocalSession(server, emit);
  return new Session(server, emit);
}

// Jump host: SSH to the jump server, then open a channel through it to the real target.
// The jump client is attached to the socket so the session can close it afterwards.
async function jumpSock(jump, host, port) {
  const jc = await openClient(jump);
  const sock = await new Promise((res, rej) => jc.forwardOut('127.0.0.1', 0, host, Number(port) || 22, (e, s) => { if (e) { jc.end(); rej(e); } else res(s); }));
  sock.on('error', e => sshErrLog('jump channel', e)); // the target client adds its own; this one stays after it is gone
  sock._jumpClient = jc; return sock;
}

// Test sudo on a throwaway connection: opens SSH, runs `id -u` through sudoExec (pw order:
// one-off pw -> saved sudo pw -> login pw -> sudo -n) and reports whether it got root.
async function testSudo(server, pw) {
  const sess = new Session(server, () => {}); sess.client = await openClient(server);
  try {
    if (await sudoCanNopass(sess, { timeout: 25000 })) {
      const r = await sudoExec(sess, 'id -u', null, { timeout: 25000 });
      return r.out.trim() === '0' ? { ok: true, info: 'sudo works without a password' }
        : { ok: false, info: ((r.err || r.out || 'sudo failed').trim().split('\n').pop()) };
    }
    const r = await sudoExec(sess, 'id -u', pw || server.sudoPassword || server.password || null, { timeout: 25000 });
    return r.out.trim() === '0' ? { ok: true, info: 'sudo works — root access confirmed' }
      : { ok: false, info: ((r.err || r.out || 'sudo failed').trim().split('\n').pop()) };
  } finally { sess.client.end(); }
}

async function testConnection(server) {
  if (server.connType === 'local') {
    return { ok: true, info: 'Local shell (no network test needed)' };
  }
  if (server.connType === 'telnet' || server.connType === 'raw') {
    const label = server.connType === 'raw' ? 'Raw TCP' : 'Telnet';
    return new Promise((res, rej) => { const s = net.connect({ host: server.host, port: Number(server.port) || (server.connType === 'raw' ? 23 : 23) });
      const t = setTimeout(() => { s.destroy(); rej(new Error('Connection timed out')); }, 10000);
      s.once('connect', () => { clearTimeout(t); s.end(); res({ ok: true, info: label + ' port reachable' }); });
      s.once('error', e => { clearTimeout(t); rej(e); }); });
  }
  if (server.connType === 'serial') {
    const L = serialLib();
    if (!L || !L.SerialPort) throw new Error('Serial support is not available in this build (install optional dependency "serialport" and restart the app)');
    const path = String(server.serialPath || '').trim();
    if (!path) throw new Error('Pick a serial port first');
    const baud = Number(server.baudRate) || 115200;
    return new Promise((res, rej) => {
      let p;
      try { p = new L.SerialPort({ path, baudRate: baud, autoOpen: false }); }
      catch (e) { return rej(new Error(e.message || String(e))); }
      p.open(e => {
        if (e) {
          const msg = e.message || String(e);
          if (/cannot find|no such file|ENOENT|Access denied|EACCES|busy|in use|EBUSY|denied/i.test(msg))
            return rej(new Error(msg + ' — close other apps using ' + path + ' (Arduino IDE, PuTTY, etc.), then retry'));
          return rej(new Error(msg));
        }
        const done = () => res({ ok: true, info: 'Serial port opened · ' + path + ' @ ' + baud });
        try { p.close(err => { if (err) { try { p.destroy && p.destroy(); } catch {} } done(); }); }
        catch { done(); }
      });
    });
  }
  const c = await openClient(server);
  try { const r = await exec(c, 'uname -sr; hostname'); return { ok: true, info: r.out.trim().replace('\n', ' · ') }; }
  finally { c.end(); }
}


/** List running Docker containers on a remote Session (same idea as health.js).
 *  Tries docker ? sudo -n docker ? sudo -S docker (if pw given).
 *  Non-interactive SSH often lacks docker group / PATH that an interactive shell has.
 */
// all: include stopped containers (docker ps -a) with state/status. preferSudo: the terminal's Use sudo is on, so try
// sudo first (nopass, then the saved password). Rows: { name, image, state, status }.
function parseDockerPs(out) {
  return String(out || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean).map(l => {
    const [name, image = '', state = '', ...st] = l.split('|');
    const status = st.join('|').trim();
    const s0 = state.trim().toLowerCase() || (/^up/i.test(status) ? 'running' : status ? 'exited' : 'running');
    return { name: name.trim(), image: image.trim(), state: s0, status };
  }).filter(x => x.name && !/^Error|permission denied|Cannot connect/i.test(x.name));
}
async function listDockerPs(sess, { sudoPw = null, timeout = 15000, all = false, preferSudo = false } = {}) {
  const parse = parseDockerPs;
  const a = all ? 'ps -a' : 'ps', fmt = all ? "'{{.Names}}|{{.Image}}|{{.State}}|{{.Status}}'" : "'{{.Names}}|{{.Image}}'";
  // Prefer Go-template format; fall back to plain names if the engine rejects --format (or {{.State}} on old engines).
  const cmds = [
    `docker ${a} --format ${fmt}`,
    ...(all ? [`docker ${a} --format '{{.Names}}|{{.Image}}||{{.Status}}'`] : []),
    `docker ${a} --format '{{.Names}}'`,
    `bash -lc "docker ${a} --format ${fmt}"`,
  ];
  const sudoN = [
    `sudo -n docker ${a} --format ${fmt}`,
    `sudo -n docker ${a} --format '{{.Names}}'`,
  ];

  let lastErr = '';
  const tryAll = async list => {
    for (const cmd of list) {
      try {
        const r = await sess.exec(cmd, { timeout });
        if (r.code === 0) return parse(r.out);
        lastErr = (r.err || r.out || '').trim();
      } catch (e) { lastErr = e.message || String(e); }
    }
    return null;
  };
  const viaPw = async () => {
    if (sudoPw == null || sudoPw === '') return null;
    try {
      const r = await sudoExec(sess, `docker ${a} --format ${fmt}`, sudoPw, { timeout });
      if (r.code === 0) return parse(r.out);
      lastErr = (r.err || r.out || '').trim();
    } catch (e) { lastErr = e.message || String(e); }
    return null;
  };
  const order = preferSudo ? [() => tryAll(sudoN), viaPw, () => tryAll(cmds)] : [() => tryAll(cmds), () => tryAll(sudoN), viaPw];
  for (const step of order) { const r = await step(); if (r) return r; }
  // Distinguish permission vs truly empty: if we never got code 0, surface a marker the UI can toast.
  const perm = /permission denied|dial unix|connect:|not in the.*docker.*group|sudo:|a password is required/i.test(lastErr);
  const err = new Error(perm
    ? 'Docker is installed but this user cannot list containers (add the user to the docker group, or save a sudo password)'
    : (lastErr.split('\n').pop() || 'docker ps failed'));
  err.code = perm ? 'NOACCESS' : 'FAIL';
  throw err;
}

// ---- sudo-backed file ops (for paths the SSH user cannot touch)
async function sudoReadText(sess, p, pw, max = 2 * 1024 * 1024) {
  const q = shq(p);
  const st = await sudoExec(sess, 'stat -c %s -- ' + q, pw, { timeout: 30000 });
  if (st.code) throw new Error(((st.err || st.out || 'stat failed').trim().split('\n').pop()) || 'stat failed');
  const size = Number(String(st.out).trim());
  if (!(size >= 0)) throw new Error('Could not read file size');
  if (size > max) throw new Error('File is larger than 2 MB, download it instead');
  const r = await sudoExec(sess, 'cat -- ' + q, pw, { timeout: 120000 });
  if (r.code) throw new Error(((r.err || r.out || 'read failed').trim().split('\n').pop()) || 'read failed');
  if (Buffer.from(r.out, 'utf8').includes(0)) throw new Error('This looks like a binary file');
  return r.out;
}
async function sudoWriteText(sess, p, txt, pw) {
  const home = await sess.home();
  const dir = home + '/.uiable-connect';
  const tmp = dir + '/.w' + Date.now() + '-' + process.pid;
  await sess.exec('mkdir -p -m 700 ' + shq(dir), { timeout: 15000 });
  try {
    await sess.writeText(tmp, txt);
    const r = await sudoExec(sess, 'cp -f -- ' + shq(tmp) + ' ' + shq(p), pw, { timeout: 120000 });
    if (r.code) throw new Error(((r.err || r.out || 'sudo write failed').trim().split('\n').pop()) || 'sudo write failed');
  } finally { sess.exec('rm -f -- ' + shq(tmp), { timeout: 10000 }).catch(() => {}); }
  return true;
}
async function sudoList(sess, dir, pw) {
  const fmt = '%f\t%y\t%s\t%T@\t%#m\n';
  const r = await sudoExec(sess, 'find ' + shq(dir) + ' -maxdepth 1 -mindepth 1 -printf ' + shq(fmt), pw, { timeout: 60000 });
  if (r.code) throw new Error(((r.err || r.out || 'list failed').trim().split('\n').pop()) || 'list failed');
  return String(r.out || '').trim().split('\n').filter(Boolean).map(line => {
    const [name, y, size, mtime, mode] = line.split('\t');
    return { name, size: Number(size) || 0, mtime: Math.floor(Number(mtime) * 1000) || 0, mode: parseInt(mode, 8) || 0, dir: y === 'd', link: y === 'l' };
  }).sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name));
}
const lastLine = (r, d) => ((r.err || r.out || d).trim().split('\n').pop()) || d;
async function sudoOk(sess, cmd, pw, what, timeout = 300000) {
  const r = await sudoExec(sess, cmd, pw, { timeout });
  if (r.code) throw new Error(lastLine(r, what + ' failed'));
  return r;
}
// Private per-op staging dir under ~/.uiable-connect (0700, owned by the SSH user).
async function stageDir(sess, kind) {
  const d = (await sess.home()) + '/.uiable-connect/.' + kind + '/' + Date.now().toString(36) + crypto.randomBytes(4).toString('hex');
  const r = await sess.exec('mkdir -p -m 700 ' + shq(d), { timeout: 15000 });
  if (r.code) throw new Error(lastLine(r, 'could not create staging dir'));
  return d;
}
// Move a user-owned staged path into dstDir as root (replaces an existing item of the same name).
async function sudoPlace(sess, staged, dstDir, pw, name) {
  const dest = posix.join(dstDir, name || posix.basename(staged));
  try { await sudoOk(sess, 'rm -rf -- ' + shq(dest) + ' && cp -a -- ' + shq(staged) + ' ' + shq(dest), pw, 'sudo copy'); }
  finally { sess.exec('rm -rf -- ' + shq(staged), { timeout: 15000 }).catch(() => {}); }
  return dest;
}
async function sudoUploadPath(sess, local, remoteDir, pw, onProg) {
  const stage = await stageDir(sess, 'up');
  try { const staged = await sess.upload(local, stage, onProg); return await sudoPlace(sess, staged, remoteDir, pw); }
  finally { sess.exec('rm -rf -- ' + shq(stage), { timeout: 15000 }).catch(() => {}); }
}
// Copy a root-only path to a staging dir the SSH user owns, so SFTP can read it. Caller must cleanup().
async function sudoStageOut(sess, remote, pw) {
  const stage = await stageDir(sess, 'dl');
  const cleanup = () => sess.exec('rm -rf -- ' + shq(stage), { timeout: 30000 }).catch(() => {});
  try {
    const ids = await sess.exec('echo "$(id -u):$(id -g)"', { timeout: 15000 });
    const own = String(ids.out || '').trim(); if (!/^\d+:\d+$/.test(own)) throw new Error('could not read SSH user id');
    const name = posix.basename(String(remote).replace(/\/+$/, '')) || 'root';
    const dst = stage + '/' + name;
    await sudoOk(sess, 'cp -RLp -- ' + shq(remote) + ' ' + shq(dst) + ' && chown -R ' + own + ' ' + shq(dst) + ' && chmod -R u+rwX ' + shq(dst), pw, 'sudo read');
    return { path: dst, cleanup };
  } catch (e) { cleanup(); throw e; }
}
async function sudoDownload(sess, remote, localDir, pw, onProg) {
  const st = await sudoStageOut(sess, remote, pw);
  try { return await sess.download(st.path, localDir, onProg); } finally { st.cleanup(); }
}
async function sudoMkdir(sess, p, pw) { await sudoOk(sess, 'mkdir -p -- ' + shq(p), pw, 'sudo mkdir', 60000); return true; }
async function sudoRename(sess, a, b, pw) { await sudoOk(sess, 'mv -- ' + shq(a) + ' ' + shq(b), pw, 'sudo rename', 120000); return true; }
// Server -> server copy where either side may need root. Source is staged out as root when srcPw
// is set (not undefined); destination is staged in the user's home then placed as root.
async function copyAcross(srcSess, src, dstSess, dstDir, { srcSudo, srcPw, dstSudo, dstPw } = {}, onProg, isDead) {
  let out = null, inDir = null;
  try {
    let from = String(src);
    if (srcSudo) { out = await sudoStageOut(srcSess, from, srcPw); from = out.path; }
    if (!dstSudo) return await srcSess.copyTo(dstSess, from, dstDir, onProg, isDead);
    inDir = await stageDir(dstSess, 'up');
    const staged = await srcSess.copyTo(dstSess, from, inDir, onProg, isDead);
    return await sudoPlace(dstSess, staged, dstDir, dstPw, posix.basename(String(src).replace(/\/+$/, '')));
  } finally {
    if (out) out.cleanup();
    if (inDir) dstSess.exec('rm -rf -- ' + shq(inDir), { timeout: 30000 }).catch(() => {});
  }
}
// Raw SFTP/rm "permission denied" -> a message that says what to do.
const PERM_RE = /SSH_FX_PERMISSION_DENIED|permission denied|operation not permitted/i;
function isPermDenied(e) { return !!e && (e.code === 3 || PERM_RE.test(String(e.message || e))); }
function friendlyFsError(e) {
  if (!isPermDenied(e)) return e instanceof Error ? e : new Error(String(e));
  const n = new Error('Permission denied — this SSH user can\'t access that path. Tick “Use sudo” in Files (needs a sudo password on the connection) and try again.');
  n.code = 'EPERM_SUDO'; return n;
}
async function sudoCopySame(sess, src, dstDir, pw) {
  const r = await sudoExec(sess, 'cp -a -- ' + shq(src) + ' ' + shq(dstDir), pw, { timeout: 300000 });
  if (r.code) throw new Error(((r.err || r.out || 'sudo copy failed').trim().split('\n').pop()) || 'sudo copy failed');
  return true;
}


async function sudoRemove(sess, p, pw) {
  const r = await sudoExec(sess, 'rm -rf -- ' + shq(p), pw, { timeout: 180000 });
  if (r.code) throw new Error(((r.err || r.out || 'sudo delete failed').trim().split('\n').pop()) || 'sudo delete failed');
  return true;
}

module.exports = { routeKbd, isPwPrompt, answerKbd, KBD_TIMEOUT, isNetworkError, sudoMkdir, sudoRename, sudoDownload, sudoStageOut, sudoPlace, copyAcross, friendlyFsError, isPermDenied, Session, TelnetSession, SerialSession, LocalSession, makeSession, testConnection, testSudo, parseStats, openClient, fingerprint, sudoExec, sudoCanNopass, sudoNopassOk, inflightConnect, isIpcDropped, shq, listSerial, jumpSock, listDockerPs, parseDockerPs, sudoReadText, sudoWriteText, sudoList, sudoUploadPath, sudoCopySame, sudoRemove };
