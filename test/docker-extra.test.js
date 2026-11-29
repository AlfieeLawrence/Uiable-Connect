'use strict';
const test = require('node:test'), assert = require('node:assert');
const D = require('../src/docker-extra.js');

const info = {
  Id: 'c3d4e5f60718aaaa', Name: '/redis-cache',
  Config: { Image: 'redis:7-alpine', Hostname: 'c3d4e5f60718', Env: ['PATH=/usr/bin', 'REDIS_PASSWORD=it\'s secret'], Cmd: ['redis-server', '--maxmemory', '256mb'], Entrypoint: ['docker-entrypoint.sh'], Labels: { 'com.docker.compose.project': 'x', team: 'ops', 'img.label': 'same' }, User: '', WorkingDir: '/data' },
  HostConfig: { NetworkMode: 'appnet', RestartPolicy: { Name: 'on-failure', MaximumRetryCount: 3 }, PortBindings: { '6379/tcp': [{ HostIp: '127.0.0.1', HostPort: '6379' }], '8080/tcp': [{ HostIp: '', HostPort: '8080' }], '9000/udp': [{ HostPort: '9000' }] }, CapAdd: ['NET_ADMIN'], Memory: 268435456, NanoCpus: 1500000000, ExtraHosts: ['host.docker.internal:host-gateway'], LogConfig: { Type: 'json-file', Config: {} } },
  Mounts: [{ Type: 'bind', Source: '/srv/redis', Destination: '/data', RW: true }, { Type: 'volume', Name: 'redis_conf', Destination: '/conf', RW: false }],
  State: { Running: true },
};
const img = { Config: { Env: ['PATH=/usr/bin'], Cmd: ['redis-server'], Entrypoint: ['docker-entrypoint.sh'], Labels: { 'img.label': 'same' }, WorkingDir: '/data' } };

test('runArgsFromInspect rebuilds the run command, skipping image defaults', () => {
  const a = D.runArgsFromInspect(info, img), j = a.join(' ');
  assert.deepStrictEqual(a.slice(0, 4), ['run', '-d', '--name', 'redis-cache']);
  assert.match(j, /--restart on-failure:3/); assert.match(j, /--network appnet/);
  assert.match(j, /-p 127\.0\.0\.1:6379:6379/); assert.match(j, /-p 8080:8080/); assert.match(j, /-p 9000:9000\/udp/);
  assert.match(j, /-v \/srv\/redis:\/data /); assert.match(j, /-v redis_conf:\/conf:ro/);
  assert.ok(a.includes("REDIS_PASSWORD=it's secret")); assert.ok(!a.includes('PATH=/usr/bin'), 'image env is not repeated');
  assert.match(j, /--label team=ops/); assert.doesNotMatch(j, /compose|img\.label/);
  assert.doesNotMatch(j, /--hostname|--workdir|--entrypoint/);
  assert.match(j, /--cap-add NET_ADMIN/); assert.match(j, /--memory 268435456/); assert.match(j, /--cpus 1\.5/);
  assert.match(j, /--add-host host\.docker\.internal:host-gateway/); assert.doesNotMatch(j, /--log-driver/);
  assert.deepStrictEqual(a.slice(-4), ['redis:7-alpine', 'redis-server', '--maxmemory', '256mb']);
});
test('runArgsFromInspect keeps a changed entrypoint and the default when nothing differs', () => {
  const a = D.runArgsFromInspect({ ...info, Config: { ...info.Config, Entrypoint: ['/bin/sh', '-c'], Cmd: ['echo hi'] } }, img);
  const i = a.indexOf('--entrypoint'); assert.strictEqual(a[i + 1], '/bin/sh'); assert.deepStrictEqual(a.slice(-3), ['redis:7-alpine', '-c', 'echo hi']);
  const b = D.runArgsFromInspect({ Name: '/x', Config: { Image: 'nginx', Cmd: ['nginx'] }, HostConfig: { NetworkMode: 'bridge', RestartPolicy: { Name: 'no' } } }, { Config: { Cmd: ['nginx'] } });
  assert.deepStrictEqual(b, ['run', '-d', '--name', 'x', 'nginx']);
});
test('shellJoin quotes safely', () => {
  assert.strictEqual(D.shellJoin(['run', '-e', "A=it's; rm -rf /", 'nginx:1']), "run -e 'A=it'\\''s; rm -rf /' nginx:1");
});
test('parse compose ls and image ls output', () => {
  const st = D.parseStacks('[{"Name":"site","Status":"running(2)","ConfigFiles":"/a/compose.yml,/a/override.yml"}]');
  assert.deepStrictEqual(st, [{ name: 'site', status: 'running(2)', files: ['/a/compose.yml', '/a/override.yml'] }]);
  assert.deepStrictEqual(D.parseStacks('garbage'), []);
  assert.strictEqual(D.stackCmd(st[0], 'up -d'), "compose -p 'site' -f '/a/compose.yml' -f '/a/override.yml' up -d");
  const im = D.parseImages('{"Repository":"nginx","Tag":"1.27","ID":"sha256:9bea9f2796e2","Size":"192MB"}\n{"Repository":"<none>","Tag":"<none>","ID":"e1e2e3e4e5e6"}\nnot json');
  assert.strictEqual(im.length, 2); assert.strictEqual(im[0].ref, 'nginx:1.27'); assert.strictEqual(im[1].ref, 'e1e2e3e4e5e6');
  assert.ok(D.imageInUse(im[0], [{ image: 'nginx:1.27' }])); assert.ok(!D.imageInUse(im[1], [{ image: 'nginx:1.27' }]));
  assert.ok(D.imageInUse({ repo: 'redis', tag: 'latest', ref: 'redis:latest', id: 'abc' }, [{ image: 'redis' }]));
});
