'use strict';
// Stopped containers (1.4.13): the Containers tab and the Terminal Docker control must show stopped containers
// (docker ps -a) so they can be started or restarted, add pause/resume, and use sudo when the terminal's Use sudo is on.
const test = require('node:test'), assert = require('node:assert');
const fs = require('fs'), path = require('path'), vm = require('vm');
const rd = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const { listDockerPs, parseDockerPs } = require('../lib/core.js');

// Load the renderer's CT module with a fake uc.call that records docker commands.
function loadCT(reply) {
  const calls = [], st = {};
  const uc = { call: async (ch, id, cmd) => { calls.push([ch, cmd]); return reply(ch, cmd); } };
  const ctx = vm.createContext({ S: id => st[id] ||= {}, uc, console });
  vm.runInContext(rd('src/containers.js') + '\nthis.CT = CT;', ctx);
  return { CT: ctx.CT, calls, st };
}
const PSA = [
  { ID: 'a'.repeat(64), Names: 'web', Image: 'nginx', State: 'running', Status: 'Up 3 hours' },
  { ID: 'b'.repeat(64), Names: 'worker', Image: 'w', State: 'exited', Status: 'Exited (1) 5 minutes ago' },
  { ID: 'c'.repeat(64), Names: 'cache', Image: 'redis', State: 'paused', Status: 'Up 2 hours (Paused)' },
  { ID: 'd'.repeat(64), Names: 'api', Image: 'api', State: 'running', Status: 'Up 1 hour' },
  { ID: 'e'.repeat(64), Names: 'grafana', Image: 'g', State: 'created', Status: 'Created' },
].map(r => JSON.stringify(r)).join('\n');

test('Containers tab lists running first, then paused, then stopped, keeping the full Docker status', async () => {
  const { CT } = loadCT(() => ({ code: 0, out: PSA }));
  const cs = await CT.list({ id: 'x' });
  assert.deepStrictEqual([...cs.map(c => c.name)], ['api', 'web', 'cache', 'grafana', 'worker']);
  assert.strictEqual(cs.find(c => c.name === 'worker').status, 'Exited (1) 5 minutes ago');
  assert.strictEqual(CT.countText(cs), '2 running · 1 paused · 2 stopped · 5 total');
});

test('stopped containers can be started and restarted; running can pause; paused can resume', () => {
  const { CT } = loadCT(() => ({ code: 0, out: '' }));
  for (const st of ['exited', 'created', 'dead']) { const a = CT.actionsFor(st); assert.ok(a.start && a.restart, st); assert.ok(!a.pause && !a.shell && !a.stop, st); }
  const r = CT.actionsFor('running'); assert.ok(r.stop && r.restart && r.pause && r.shell && !r.start && !r.resume);
  const p = CT.actionsFor('paused'); assert.ok(p.resume && p.stop && !p.pause && !p.start && !p.shell);
  const view = rd('src/containers.js');
  assert.match(view, /id="ctPause"/); assert.match(view, /act\('pause'/); assert.match(view, /act\('unpause'/);
  assert.doesNotMatch(view, /id="ctRestart" \$\{c\.state !== 'running'/, 'Restart must not be disabled for stopped containers');
});

test('Use sudo: docker goes through sudo first and does not change the remembered mode', async () => {
  const { CT, calls, st } = loadCT((ch, cmd) => ({ code: 0, out: PSA }));
  await CT.list({ id: 'x' }, { sudo: true });
  assert.strictEqual(calls[0][1].startsWith('sudo -n docker ps -a'), true, calls[0][1]);
  assert.strictEqual(st.x.dkMode, undefined);
  await CT.list({ id: 'x' }); assert.ok(calls[1][1].startsWith('docker ps -a'), calls[1][1]); assert.strictEqual(st.x.dkMode, 'plain');
  await CT.run({ id: 'x' }, 'start ' + 'b'.repeat(64), { sudo: true }); assert.ok(calls[2][1].startsWith('sudo -n docker start'));
});

test('Use sudo falls back to the saved password when sudo -n is refused', async () => {
  const { CT, calls } = loadCT((ch, cmd) => ch === 'sudo:exec' ? { code: 0, out: PSA } : { code: 1, err: 'sudo: a password is required' });
  const cs = await CT.list({ id: 'x', has_sudoPassword: true }, { sudo: true });
  assert.strictEqual(cs.length, 5); assert.deepStrictEqual(calls.map(c => c[0]), ['exec', 'sudo:exec']);
});

test('picker actions: running gets Stop+Restart, stopped gets Start+Restart, paused gets Resume+Stop', () => {
  const { CT } = loadCT(() => ({ code: 0, out: '' }));
  const same = (a, b) => assert.strictEqual(JSON.stringify(a), JSON.stringify(b));
  same(CT.pickerActions('running'), [['stop', 'Stop'], ['restart', 'Restart']]);
  same(CT.pickerActions('restarting'), [['stop', 'Stop'], ['restart', 'Restart']]);
  same(CT.pickerActions('exited'), [['start', 'Start'], ['restart', 'Restart']]);
  same(CT.pickerActions('created'), [['start', 'Start'], ['restart', 'Restart']]);
  same(CT.pickerActions('dead'), [['start', 'Start'], ['restart', 'Restart']]);
  same(CT.pickerActions('paused'), [['unpause', 'Resume'], ['stop', 'Stop']]);
});

test('Terminal Docker picker lists stopped containers and can start, stop or restart in place', () => {
  const app = rd('src/app.js');
  const a = app.indexOf('function pickDocker('); assert.ok(a >= 0, 'pickDocker missing');
  const blk = app.slice(a, app.indexOf('\n\n/** New folder', a));
  const dock = app.slice(app.indexOf("const dk = $('#dockT', v)"), app.indexOf("$('#snipB', v)"));
  assert.match(dock, /sudo = !!g\.termUseSudo/); assert.match(dock, /pickDocker\(s, o\)/);
  assert.match(blk, /CT\.list\(s, o\)/);
  assert.match(blk, /Stopped/); assert.match(blk, /Running/);
  assert.match(blk, /CT\.pickerActions/);
  assert.match(blk, /class="sm pip-act"/);
  assert.match(blk, /verb === 'stop' \|\| verb === 'restart'/);
  assert.match(blk, /UX\.confirm/);
  assert.match(blk, /CT\.run\(s, `\$\{verb\} \$\{c\.id\}`/);
  assert.match(blk, /timeout: 60000, sudo/);
  assert.match(blk, /pip-busy/);
  assert.match(blk, /Couldn't \$\{/);
  assert.match(blk, /toast\(/);
  // refresh in place: action must not close the dialog
  assert.match(blk, /await load\(\{ focusName:/);
  assert.doesNotMatch(blk.split('const act =')[1].split('const onKey')[0], /\bdone\(/, 'actions must not close the picker');
  // keyboard: numbers, arrows, escape; ignore keys while a confirm is on top
  assert.match(blk, /\^\[1-9\]\$/);
  assert.match(blk, /ArrowDown/);
  assert.match(blk, /Escape/);
  assert.match(blk, /modal-bg.*pop\(\) !== m/);
  // shell flow still starts a stopped container after the row is picked
  assert.match(dock, /inspect -f '\{\{\.State\.Status\}\}'/);
  assert.doesNotMatch(dock, /No running containers/);
});

test('pickList still supports number shortcuts 1-9', () => {
  const app = rd('src/app.js'); const a = app.indexOf('function pickList('); const blk = app.slice(a, app.indexOf('function pickDocker(', a));
  assert.match(blk, /\^\[1-9\]\$/); assert.match(blk, /Escape/);
});

test('backend docker:ps can list stopped containers with state and prefer sudo', async () => {
  assert.deepStrictEqual(parseDockerPs('web|nginx|running|Up 3 hours\nworker|w|exited|Exited (1) 5 minutes ago\nold|x'), [
    { name: 'web', image: 'nginx', state: 'running', status: 'Up 3 hours' },
    { name: 'worker', image: 'w', state: 'exited', status: 'Exited (1) 5 minutes ago' },
    { name: 'old', image: 'x', state: 'running', status: '' }]);
  const seen = []; const sess = { exec: async cmd => { seen.push(cmd); return /^sudo -n docker ps -a/.test(cmd) ? { code: 0, out: 'w|i|exited|Exited (0) 1 day ago\n' } : { code: 1, err: 'permission denied' }; } };
  const r = await listDockerPs(sess, { all: true, preferSudo: true });
  assert.strictEqual(seen.length, 1); assert.deepStrictEqual(r, [{ name: 'w', image: 'i', state: 'exited', status: 'Exited (0) 1 day ago' }]);
  seen.length = 0; await listDockerPs({ exec: async cmd => { seen.push(cmd); return { code: 0, out: 'a|b\n' }; } });
  assert.strictEqual(seen[0], "docker ps --format '{{.Names}}|{{.Image}}'", 'default call unchanged');
  for (const f of ['main.js', 'server/server.js']) assert.match(rd(f), /all: !!\(o && o\.all\), preferSudo: !!\(o && o\.sudo\)/, f);
  assert.match(rd('mobile/web/bridge.js'), /'docker:ps': async \(id, o\)/);
});

test('docs no longer say the Docker control is running-only', () => {
  const d = rd('docs/docker.md');
  assert.doesNotMatch(d, /lists \*\*running\*\* containers/); assert.match(d, /docker ps -a/); assert.match(d, /Pause/);
});
