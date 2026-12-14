import { execFile } from 'node:child_process';
import { readdir, stat } from 'node:fs/promises';
import { observationProcess } from './observation.ts';
import { processArguments } from './processes.ts';
import { terminalHost } from './terminal-gateway.ts';

/** Use the custom server's actual listener, independent of the browser's tunnel or Host header. */
export function backendPort(): number | null {
  const origin = terminalHost().loopbackOrigin;
  return origin ? Number(new URL(origin).port || 80) : null;
}

/** The installed hooks default to 8787 only when the launch environment is known. */
export function hookPort(environment: Record<string, string>): number | null {
  if (environment.ALTCLI_URL === undefined) return 8787;
  try {
    const url = new URL(environment.ALTCLI_URL);
    if (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) && !url.username && !url.password)
      return Number(url.port || 80);
  } catch { /* An invalid historical setting cannot identify the destination. */ }
  return null;
}

/** Match the custom Node host, excluding npm, the SSH tunnel, SQLite viewers and this process. */
export function otherServers(commands: Map<string, string>) {
  const ports = new Map<string, number>();
  for (const [pid, command] of commands) {
    if (pid === String(process.pid) || !/^(?:\S*\/)?node(?:js)? (?:--experimental-strip-types )?(?:\S*\/)?server\.ts(?: |$)/.test(command)) continue;
    const args = command.split(/\s+/), flag = args.indexOf('--port');
    const port = flag < 0 ? 8787 : Number(args[flag + 1]);
    if (Number.isInteger(port) && port > 0 && port <= 65535) ports.set(pid, port);
  }
  return ports;
}

/** Check the open file itself, including servers started from other checkouts or older builds. */
async function databaseUsers(database: string, pids: string[]): Promise<string[]> {
  if (process.platform === 'linux') {
    const file = await stat(database, { bigint: true });
    const owners: string[] = [];
    for (const pid of pids) {
      const dir = `/proc/${pid}/fd`;
      for (const fd of await readdir(dir).catch(() => [])) {
        const open = await stat(`${dir}/${fd}`, { bigint: true }).catch(() => null);
        if (open && open.dev === file.dev && open.ino === file.ino) { owners.push(pid); break; }
      }
    }
    return owners;
  }
  return observationProcess(() => new Promise<string[]>(resolve => {
    execFile('/usr/sbin/lsof', ['-anP', '-p', pids.join(','), '-Fp', '--', database],
      { encoding: 'utf8', timeout: 2000 }, (error, stdout) => {
        // lsof can report some matching PIDs and exit 1 if another candidate disappeared.
        if (error && error.code !== 1) return resolve([]);
        resolve(stdout.split('\n').filter(line => /^p\d+$/.test(line)).map(line => line.slice(1)));
      });
  }));
}

export async function sharedDatabaseWarning(database: string): Promise<string | undefined> {
  const current = backendPort();
  if (!current) return;
  try {
    const candidates = otherServers(await observationProcess(processArguments));
    if (!candidates.size) return;
    const owners = await databaseUsers(database, [...candidates.keys()]);
    const others = [...new Set(owners.flatMap(pid => candidates.get(pid) ?? []))].filter(port => port !== current);
    if (others.length) return `AltCLI on port ${current} shares this database with AltCLI on ${others.length === 1 ? 'port' : 'ports'} ${others.join(', ')}. The Console can show shared activity reports. Automatic handoffs still need direct reports. Once active work finishes, keep one server running on the port your agents use.`;
  } catch { /* A failed process inspection must not block the console or imply a conflict. */ }
}
