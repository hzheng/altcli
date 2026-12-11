import { spawn } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs, parseEnv } from 'node:util';
import { installRoot } from './lib/install-root.mjs';

const root = realpathSync(fileURLToPath(new URL('..', import.meta.url)));
const children = [];
let stopping = false;
function signal(child, name, group = child.group) {
  if (!child.process.pid || (!group && child.exited)) return false;
  try { process.kill(group ? -child.process.pid : child.process.pid, name); return true; }
  catch (error) { if (error.code !== 'ESRCH') throw error; return false; }
}
function running(child) {
  if (!child.process.pid || (!child.group && child.exited)) return false;
  return signal(child, 0);
}
async function stop(code) {
  if (stopping) return;
  stopping = true;
  process.exitCode = code;
  if (children.length) console.log('Stopping the server and any SSH tunnel…');
  // npm forwards TERM to the server; signalling its group too can deliver TERM twice.
  // If npm already exited, signal any descendants left in its group directly.
  for (const child of children) signal(child, 'SIGTERM', child.group && child.exited);
  // The host allows 30 seconds to close terminals and background work.
  const deadline = Date.now() + 35_000;
  while (children.some(running) && Date.now() < deadline) await delay(100);
  for (const child of children.filter(running)) signal(child, 'SIGKILL');
  await Promise.all(children.map(child => child.closed));
}
function start(command, args, group, env, onSuccess) {
  const child = { group, exited: false, process: spawn(command, args, {
    cwd: root, env, detached: group,
    // Keep SSH attached to the terminal for authentication prompts.
    stdio: group ? ['ignore', 'inherit', 'inherit'] : 'inherit',
  }) };
  children.push(child);
  child.closed = new Promise(resolve => child.process.once('close', resolve));
  child.process.once('error', error => { child.exited = true; console.error(error.message); void stop(1); });
  child.process.once('exit', (code, name) => {
    child.exited = true;
    if (stopping) return;
    if (code === 0 && onSuccess) {
      children.splice(children.indexOf(child), 1);
      onSuccess();
    } else void stop(code ?? (name === 'SIGINT' ? 130 : 1));
  });
}

try {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    port: { type: 'string', short: 'p' }, production: { type: 'boolean', short: 'P' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) {
    console.log(`Usage: scripts/run-server.sh [CLIENT] [options]

Run this checkout on the server host: development on port 8788 by default.
  -p, --port PORT   Override the port in either mode.
  -P, --production Build first, then start production (default port: 8787).
  -h, --help       Show this help.
Short and long options can be mixed.

Optional CLIENT is an SSH alias or user@host for a reverse tunnel.
Open the printed localhost URL on CLIENT using the server's token.
Ctrl+C closes SSH and stops the server, allowing up to 35 seconds for shutdown.
Stop any other backend using the same database before starting this one.`);
  } else {
    const [client] = positionals;
    if (positionals.length > 1 || (client !== undefined && (!client || client.startsWith('-')))) throw new Error('Specify at most one SSH client host or user@host.');
    const portText = values.port ?? (values.production ? '8787' : '8788');
    const port = Number(portText);
    if (!/^\d+$/.test(portText) || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Port must be an integer from 1 to 65535.');
    const localEnv = join(root, 'web', '.env.local'); const mainEnv = join(realpathSync(installRoot(root).root), 'web', '.env.local');
    const envFile = existsSync(localEnv) ? localEnv : mainEnv;
    // A linked worktree can borrow the main checkout's settings, but never its dependencies.
    if (!existsSync(envFile) || !existsSync(join(root, 'web', 'node_modules'))) throw new Error(`Run node scripts/setup.mjs in ${root} once before starting the server.`);
    const settings = parseEnv(readFileSync(envFile, 'utf8'));
    const origin = `http://127.0.0.1:${port}`;
    const env = { ...settings, ...process.env, NODE_ENV: values.production ? 'production' : 'development', ALTCLI_TOKEN: settings.ALTCLI_TOKEN };
    // Launched agents record these, and recovery requires them unchanged. Pass only what differs from the installed hook's
    // defaults, so agents saved by a backend started with npm on port 8787 still match.
    for (const [name, value, hookDefault] of [['ALTCLI_ENV', envFile, mainEnv], ['ALTCLI_URL', origin, 'http://127.0.0.1:8787']]) {
      if (value === hookDefault) delete env[name]; else env[name] = value;
    }
    // Preserve production HTTPS access while allowing the selected loopback port.
    env.ALTCLI_ALLOWED_ORIGINS = [...new Set([
      ...(values.production ? (env.ALTCLI_ALLOWED_ORIGINS ?? '').split(',').map(value => value.trim()).filter(Boolean) : []),
      origin, `http://localhost:${port}`,
    ])].join(',');
    for (const [name, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) process.on(name, () => { void stop(code); });
    console.log(`${values.production ? 'Production' : 'Development'} checkout: ${root}\nToken file: ${envFile}`);
    console.log(`Once ready, open ${origin}/${client ? ` on ${client}` : ''}.\nKeep this command running; Ctrl+C stops the server and any SSH tunnel.`);
    function serve() {
      start('npm', ['--prefix', 'web', ...(values.production ? ['start'] : ['run', 'dev']), '--', '--port', String(port)], true, env);
      if (client) start('ssh', ['-N', '-T', '-S', 'none', '-o', 'ForkAfterAuthentication=no', '-o', 'ExitOnForwardFailure=yes',
        '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3',
        '-R', `127.0.0.1:${port}:127.0.0.1:${port}`, client], false, process.env);
    }
    if (values.production) start('npm', ['--prefix', 'web', 'run', 'build'], true, env, serve);
    else serve();
  }
} catch (error) {
  console.error(error.message);
  await stop(1);
}
