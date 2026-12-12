import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { hookPort, otherServers, sharedDatabaseWarning } from './backend-ports';
import { terminalHost } from './terminal-gateway';

test('hook destinations follow the installed default and explicit loopback URLs', () => {
  expect(hookPort({})).toBe(8787);
  expect(hookPort({ ALTCLI_URL: 'http://localhost:9012' })).toBe(9012);
  expect(hookPort({ ALTCLI_URL: 'http://[::1]:8788' })).toBe(8788);
  expect(hookPort({ ALTCLI_URL: 'bad url' })).toBeNull();
  expect(hookPort({ ALTCLI_URL: 'http://example.com:8787' })).toBeNull();
});

test('only other custom server processes supply candidate ports', () => {
  const commands = new Map([
    ['100001', 'node --experimental-strip-types server.ts'],
    ['100002', '/usr/bin/node --experimental-strip-types server.ts --dev --port 9021'],
    ['100003', 'npm run dev -- --port 9021'],
    ['100004', 'node scripts/run-server.mjs --port 9021'],
    ['100005', 'node server.ts --port invalid'],
    [String(process.pid), 'node server.ts --port 8788'],
  ]);
  expect([...otherServers(commands)]).toEqual([['100001', 8787], ['100002', 9021]]);
});

test('a server must hold the same file open and closing it clears the warning', async () => {
  const root = mkdtempSync(join(tmpdir(), 'altcli-ports-'));
  const bridge = terminalHost(), previous = bridge.loopbackOrigin;
  const file = join(root, 'altcli.sqlite3'), other = join(root, 'other.sqlite3');
  writeFileSync(file, ''); writeFileSync(other, '');
  // A real child holds a fixture descriptor. No SQLite server, listener or tmux session is started.
  writeFileSync(join(root, 'server.ts'), "import {openSync} from 'node:fs'; openSync('altcli.sqlite3','r'); process.stdin.resume(); console.log('open');");
  const child = spawn(process.execPath, ['--experimental-strip-types', 'server.ts', '--dev', '--port', '9021'], { cwd: root });
  const closed = once(child, 'close');
  try {
    bridge.loopbackOrigin = 'http://127.0.0.1:8788';
    await Promise.race([once(child.stdout, 'data'), closed.then(() => { throw Error('Fixture exited before opening its file.'); })]);
    expect(await sharedDatabaseWarning(other)).toBeUndefined();
    expect(await sharedDatabaseWarning(file)).toMatch(/port 8788.*port 9021/);
    child.stdin.end(); await closed;
    expect(await sharedDatabaseWarning(file)).toBeUndefined();
  } finally {
    bridge.loopbackOrigin = previous;
    if (!child.stdin.writableEnded) child.stdin.end();
    await closed;
    rmSync(root, { recursive: true, force: true });
  }
}, 15000);
