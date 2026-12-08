import { execFile } from 'node:child_process';
import { constants, closeSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { promisify } from 'node:util';
import { uuid } from './observation-spool.mjs';

const exec = promisify(execFile);
export const conflictingWriters = Symbol('conflicting Codex writers');
type OpenFile = { path: string; inode: string };

// Only writable, regular descriptors of this process can identify a thread it is writing.
async function writerFiles(pid: string, home: string): Promise<OpenFile[]> {
  const files: OpenFile[] = [];
  if (process.platform === 'linux') {
    const proc = `/proc/${pid}`;
    for (const fd of readdirSync(join(proc, 'fd'))) {
      try {
        const descriptor = join(proc, 'fd', fd), path = readlinkSync(descriptor);
        if (!path.startsWith(home + '/')) continue;
        const flags = readFileSync(join(proc, 'fdinfo', fd), 'utf8').match(/^flags:\s+([0-7]+)$/m);
        if (!flags || !(parseInt(flags[1]!, 8) & 3)) continue;
        const stat = statSync(descriptor, { bigint: true });
        if (stat.isFile()) files.push({ path, inode: String(stat.ino) });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
  } else if (process.platform === 'darwin') {
    const { stdout } = await exec('/usr/sbin/lsof', ['-nP', '-a', '-p', pid, '-F0pftani'], {timeout: 2000});
    for (const row of stdout.split('\0\n')) {
      const fields = Object.fromEntries(row.split('\0').map(field => [field[0], field.slice(1)]));
      if (/^\d+$/.test(fields.f ?? '') && fields.t === 'REG' && ['w','u'].includes(fields.a!) && fields.n && fields.i)
        files.push({ path: fields.n, inode: fields.i });
    }
  }
  return files;
}

function rolloutKind(file: OpenFile, id: string, cwd: string) {
  const fd = openSync(file.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.uid !== BigInt(process.getuid!()) || String(stat.ino) !== file.inode) return null;
    const header = Buffer.alloc(256 * 1024);
    const bytes = readSync(fd, header, 0, header.length, 0);
    const end = header.subarray(0, bytes).indexOf(10);
    if (end < 0) return null;
    const row = JSON.parse(header.toString('utf8', 0, end));
    if (row.type !== 'session_meta' || row.payload?.id !== id) return null;
    const { source, originator } = row.payload;
    if (source === 'cli' && originator === 'codex-tui' && row.payload.cwd === cwd) return 'root';
    return source && typeof source === 'object' && Object.hasOwn(source, 'subagent') ? 'subagent' : null;
  } finally { closeSync(fd); }
}

/** Inspect the foreground CLI's open files, including a new thread that has no rollout until its first turn. */
export async function codexConversation(pid: string, directory: string, cwd: string, lastObserved: string|null,
  purpose: 'observation'|'confirmation' = 'observation'): Promise<string|typeof conflictingWriters|null> {
  if (!/^\d+$/.test(pid) || !isAbsolute(directory)) return null;
  try {
    const home = realpathSync(directory), locks = new Set<string>(), roots = new Set<string>();
    const files = await writerFiles(pid, home);
    for (const file of files) {
      if (dirname(file.path) !== join(home, 'thread-writer-locks') || !file.path.endsWith('.lock')) continue;
      const id = basename(file.path, '.lock');
      if (!uuid(id)) continue;
      const stat = lstatSync(file.path, { bigint: true });
      if (!stat.isFile() || String(stat.ino) !== file.inode || stat.uid !== BigInt(process.getuid!())) return null;
      locks.add(id);
    }
    if (!locks.size) return null;
    const sessions = join(home, 'sessions'), classified = new Set<string>();
    let hasRollout = false;
    for (const file of files) {
      const match = relative(sessions, file.path).match(/^\d{4}\/\d{2}\/\d{2}\/rollout-[^/]+-([a-f\d-]{36})\.jsonl$/i);
      if (!match) continue;
      hasRollout = true;
      const id = match[1]!;
      if (!locks.has(id)) continue;
      const kind = rolloutKind(file, id, cwd);
      if (kind) classified.add(id);
      if (kind === 'root') roots.add(id);
    }
    // A second lock without identifiable metadata may belong to a newly selected root thread.
    if (purpose === 'confirmation' && locks.size > 1 && classified.size !== locks.size) return conflictingWriters;
    // A still-open thread may be waiting for its first rollout. Another writer's rollout cannot supersede its saved ID.
    if (locks.size > 1 && lastObserved && locks.has(lastObserved) && !roots.has(lastObserved)) return conflictingWriters;
    const candidates = hasRollout ? roots : locks;
    if (candidates.size > 1 || !candidates.size && (locks.size > 1 || lastObserved && !locks.has(lastObserved)))
      return conflictingWriters;
    return candidates.values().next().value ?? null;
  } catch { return null; }
}
