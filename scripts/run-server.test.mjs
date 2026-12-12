import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const source = fileURLToPath(new URL('..', import.meta.url));
async function until(check, timeout = 10_000) {
  const deadline = Date.now() + timeout;
  while (!check()) { assert.ok(Date.now() < deadline, 'Timed out waiting for fixture'); await delay(25); }
}
function alive(pid) { try { process.kill(pid, 0); return true; } catch { return false; } }
async function availablePort() {
  const server = createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}
async function reachable(port) {
  return new Promise(resolve => {
    const socket = connect(port, '127.0.0.1');
    socket.once('connect', () => { socket.end(); socket.resume(); resolve(true); });
    socket.once('error', () => resolve(false));
  });
}
async function fixture(t, mode = '', { production = false, tunnel = true } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'altcli-server-')));
  for (const directory of ['scripts/lib', 'web/node_modules', 'bin', 'home']) mkdirSync(join(root, directory), { recursive: true });
  for (const file of ['run-server.sh', 'run-server.mjs', 'lib/install-root.mjs']) cpSync(join(source, 'scripts', file), join(root, 'scripts', file));
  writeFileSync(join(root, 'web/.env.local'), `ALTCLI_TOKEN=${'a'.repeat(64)}\n`);
  writeFileSync(join(root, 'web/package.json'), JSON.stringify({ private: true, type: 'module', scripts: {
    predev: 'node prepare.mjs', dev: 'node server.ts', build: 'node build.mjs', start: 'node server.ts',
  } }));
  // File existence signals readiness to the parent. Publish each PID record only once its JSON is complete.
  writeFileSync(join(root, 'record.cjs'), `const {renameSync, writeFileSync} = require('node:fs');
module.exports = (file, value) => {
  writeFileSync(file + '.tmp', JSON.stringify(value));
  renameSync(file + '.tmp', file);
};
`);
  writeFileSync(join(root, 'web/build.mjs'), `import { writeFileSync } from 'node:fs';
import record from '../record.cjs';
import { spawnSync } from 'node:child_process';
record('../build.json', {pid:process.pid,group:Number(spawnSync('ps', ['-o', 'pgid=', '-p', String(process.pid)], {encoding:'utf8'}).stdout)});
if (process.env.REMOTE_FIXTURE_MODE === 'build-wait') setInterval(() => {}, 1000);
else if (process.env.REMOTE_FIXTURE_MODE === 'build-failure') process.exit(23);
else writeFileSync('../built', 'yes');
`);
  writeFileSync(join(root, 'web/prepare.mjs'), "import {writeFileSync} from 'node:fs'; writeFileSync('../prepared', 'yes');");
  writeFileSync(join(root, 'web/worker.mjs'), `import { writeFileSync } from 'node:fs';
import record from '../record.cjs';
setInterval(() => {}, 1000);
process.on('SIGTERM', () => { if (process.env.REMOTE_FIXTURE_MODE !== 'stuck') setTimeout(() => { writeFileSync('../worker-stopped', 'yes'); process.exit(0); }, 150); });
record('../worker.json', {pid: process.pid});
`);
  writeFileSync(join(root, 'web/server.ts'), `import { spawn, spawnSync } from 'node:child_process';
import { writeFileSync, existsSync } from 'node:fs';
import record from '../record.cjs';
import { createServer } from 'node:net';
const worker = spawn(process.execPath, ['worker.mjs'], {stdio: 'ignore'});
const server = createServer(socket => { socket.on('error', () => {}); socket.end('fixture\\n'); });
server.listen(Number(process.argv.at(-1)), '127.0.0.1', () => record('../backend.json', {pid:process.pid, group:Number(spawnSync('ps', ['-o', 'pgid=', '-p', String(process.pid)], {encoding:'utf8'}).stdout), built:existsSync('../built'), nodeEnv:process.env.NODE_ENV}));
process.once('SIGTERM', () => {
  worker.kill('SIGTERM');
  if (process.env.REMOTE_FIXTURE_MODE !== 'stuck') server.close(() => setTimeout(() => { writeFileSync('../backend-stopped', 'yes'); process.exit(0); }, 150));
});
setInterval(() => { if (existsSync('../exit-backend')) process.exit(19); }, 25);
`);
  // SSH is simulated, but the launcher, npm, backend, descendants and listening sockets are real.
  writeFileSync(join(root, 'bin/ssh'), `#!/usr/bin/env node
const record = require('../record.cjs');
const {createServer} = require('node:net');
record('ssh-args.json', process.argv.slice(2));
if (process.env.REMOTE_FIXTURE_MODE === 'ssh-failure') process.exit(17);
const server = createServer(socket => { socket.on('error', () => {}); socket.end(); });
server.listen(0, '127.0.0.1', () => record('ssh.json', {pid:process.pid,port:server.address().port}));
`, { mode: 0o755 });
  if (mode === 'missing-ssh') {
    rmSync(join(root, 'bin/ssh'));
    symlinkSync(process.execPath, join(root, 'bin/node'));
    symlinkSync('/bin/bash', join(root, 'bin/bash'));
    symlinkSync(spawnSync('which', ['npm'], { encoding: 'utf8' }).stdout.trim(), join(root, 'bin/npm'));
  }
  const port = await availablePort();
  const child = spawn(join(root, 'scripts/run-server.sh'), [...(tunnel ? ['user@client.invalid'] : []), ...(production ? ['--production'] : []), '--port', String(port)], {
    cwd: tmpdir(), env: { ...process.env, HOME: join(root, 'home'), PATH: mode === 'missing-ssh' ? join(root, 'bin') : `${join(root, 'bin')}:${process.env.PATH}`, REMOTE_FIXTURE_MODE: mode },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = ''; let exited = false;
  child.stdout.on('data', chunk => { output += chunk; }); child.stderr.on('data', chunk => { output += chunk; });
  child.once('exit', () => { exited = true; });
  const json = name => JSON.parse(readFileSync(join(root, `${name}.json`), 'utf8'));
  t.after(async () => {
    if (!exited) child.kill('SIGTERM');
    for (const name of ['build', 'backend', 'ssh', 'worker']) if (existsSync(join(root, `${name}.json`))) {
      const record = json(name); const pid = record.group ? -record.group : record.pid;
      if (Number.isInteger(pid) && Math.abs(pid) > 1) {
        try { process.kill(pid, 'SIGKILL'); } catch { /* Already stopped. */ }
      }
    }
    await until(() => exited);
    rmSync(root, { recursive: true, force: true });
  });
  return { root, child, port, json, output: () => output,
    ready: () => until(() => ['backend', 'worker', ...(tunnel ? ['ssh'] : [])].every(name => existsSync(join(root, `${name}.json`)))),
    stopped: async (timeout) => { try { await until(() => exited, timeout); } catch (error) { error.message += `\n${output}`; throw error; } },
  };
}

for (const [signal, code, production = false] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129], ['SIGINT', 130, true]]) {
  test(`${production ? 'production ' : ''}${signal} closes SSH and the backend process group`, { timeout: 20_000 }, async t => {
    const f = await fixture(t, '', { production }); await f.ready();
    assert.ok(existsSync(join(f.root, production ? 'built' : 'prepared')), 'Build or prepare before starting the host.');
    const backend = f.json('backend'), ssh = f.json('ssh'), worker = f.json('worker');
    assert.equal(backend.built, production); assert.equal(backend.nodeEnv, production ? 'production' : 'development');
    assert.equal(await reachable(f.port), true); assert.equal(await reachable(ssh.port), true);
    const args = f.json('ssh-args');
    assert.deepEqual(args, ['-N', '-T', '-S', 'none', '-o', 'ForkAfterAuthentication=no', '-o', 'ExitOnForwardFailure=yes',
      '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', '-R', `127.0.0.1:${f.port}:127.0.0.1:${f.port}`, 'user@client.invalid']);
    f.child.kill(signal); await f.stopped();
    assert.equal(f.child.exitCode, code, f.output());
    assert.equal(alive(-backend.group), false); assert.equal(alive(ssh.pid), false); assert.equal(alive(worker.pid), false);
    assert.equal(await reachable(f.port), false); assert.equal(await reachable(ssh.port), false);
    assert.ok(existsSync(join(f.root, 'backend-stopped')), `Backend received time for graceful shutdown\n${f.output()}`);
    assert.ok(existsSync(join(f.root, 'worker-stopped')), 'Backend descendants received time for graceful shutdown');
  });
}
for (const production of [false, true]) test(`${production ? 'production' : 'development'} works without an SSH client`, { timeout: 20_000 }, async t => {
  const f = await fixture(t, '', { production, tunnel: false }); await f.ready();
  const backend = f.json('backend');
  assert.equal(backend.built, production); assert.equal(existsSync(join(f.root, 'ssh-args.json')), false);
  assert.equal(await reachable(f.port), true);
  f.child.kill('SIGINT'); await f.stopped();
  assert.equal(f.child.exitCode, 130, f.output()); assert.equal(alive(-backend.group), false);
  assert.equal(await reachable(f.port), false);
});
test('a failed production build starts neither the server nor SSH', { timeout: 20_000 }, async t => {
  const f = await fixture(t, 'build-failure', { production: true }); await f.stopped();
  assert.equal(f.child.exitCode, 23, f.output()); assert.equal(alive(-f.json('build').group), false);
  assert.equal(existsSync(join(f.root, 'backend.json')), false); assert.equal(existsSync(join(f.root, 'ssh-args.json')), false);
});
test('Ctrl+C during a production build cancels startup', { timeout: 20_000 }, async t => {
  const f = await fixture(t, 'build-wait', { production: true });
  await until(() => existsSync(join(f.root, 'build.json')));
  f.child.kill('SIGINT'); await f.stopped();
  assert.equal(f.child.exitCode, 130, f.output()); assert.equal(alive(-f.json('build').group), false);
  assert.equal(existsSync(join(f.root, 'backend.json')), false); assert.equal(existsSync(join(f.root, 'ssh-args.json')), false);
});
test('a backend exit also closes SSH and remaining backend descendants', { timeout: 20_000 }, async t => {
  const f = await fixture(t); await f.ready();
  const backend = f.json('backend'), ssh = f.json('ssh'), worker = f.json('worker');
  writeFileSync(join(f.root, 'exit-backend'), 'yes'); await f.stopped();
  assert.equal(f.child.exitCode, 19, f.output());
  assert.equal(alive(-backend.group), false); assert.equal(alive(ssh.pid), false); assert.equal(alive(worker.pid), false);
});
test('an SSH disconnect stops the backend', { timeout: 20_000 }, async t => {
  const f = await fixture(t); await f.ready();
  const backend = f.json('backend'); process.kill(f.json('ssh').pid, 'SIGTERM'); await f.stopped();
  assert.notEqual(f.child.exitCode, 0); assert.equal(alive(-backend.group), false);
  assert.equal(await reachable(f.port), false);
});
test('Ctrl+C closes SSH immediately and eventually kills a stuck backend group', { timeout: 45_000 }, async t => {
  const f = await fixture(t, 'stuck'); await f.ready();
  const backend = f.json('backend'), ssh = f.json('ssh'), worker = f.json('worker');
  f.child.kill('SIGINT'); await until(() => !alive(ssh.pid));
  assert.equal(await reachable(ssh.port), false);
  assert.equal(alive(worker.pid), true, 'Allow the backend time to shut down before forcing it.');
  await f.stopped(40_000);
  assert.equal(f.child.exitCode, 130, f.output());
  await until(() => !alive(-backend.group) && !alive(worker.pid));
  assert.equal(await reachable(f.port), false);
});
for (const [mode, code] of [['ssh-failure', 17], ['missing-ssh', 1]]) test(`${mode} cleans up startup`, { timeout: 20_000 }, async t => {
  const f = await fixture(t, mode); await f.stopped();
  assert.equal(f.child.exitCode, code, f.output());
  assert.equal(await reachable(f.port), false);
});
test('help and invalid arguments never start a session', () => {
  const script = join(source, 'scripts/run-server.sh');
  const help = spawnSync(script, ['--help'], { encoding: 'utf8' }); assert.equal(help.status, 0); assert.match(help.stdout, /8788/);
  for (const args of [['host', '--port', '0'], ['host', '--port', '65536'], ['host', '--port', 'abc'], ['host', '--port'], ['host', 'another'], ['--', '-bad'], [''], ['--unknown']]) {
    const result = spawnSync(script, args, { encoding: 'utf8' }); assert.equal(result.status, 1, JSON.stringify(args));
    assert.ok(!result.stdout.includes('Once ready'));
  }
});
