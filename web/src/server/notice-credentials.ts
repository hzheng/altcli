import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { validNoticeToken } from '../core/notices.ts';
import { AppError } from '../core/errors.ts';
import type { Destination } from './attention/notices.ts';

const invalid = () => new AppError('NOTICE_SECRET', 'Check the private notice credential or replace it in Settings.', 409);
const namePattern = /^[a-f0-9-]{36}$/;
function checkDir(path: string) {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o7777) !== 0o700) throw invalid();
}
function directory(root: string, create = false) {
  checkDir(root);
  const dir = join(root,'notice-credentials');
  if (create) {
    try { mkdirSync(dir,{mode:0o700}); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw invalid(); }
  }
  checkDir(dir);
  return dir;
}
export function credential(root: string, config: Destination, replacement?: string): string | undefined {
  if (!config.hasToken) return;
  try {
    if (!namePattern.test(config.id)) throw invalid();
    const dir = directory(root, !!replacement);
    const fd = openSync(join(dir,config.id),constants.O_NOFOLLOW | constants.O_NONBLOCK |
      (replacement ? constants.O_WRONLY | constants.O_EXCL | constants.O_CREAT : constants.O_RDONLY),0o600);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.nlink !== 1 || (stat.mode & 0o7777) !== 0o600 || stat.size > 4096) throw invalid();
      if (replacement) {
        writeFileSync(fd,JSON.stringify({id:config.id, server:config.server, token:replacement}));
        fsyncSync(fd);
        const parent = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        try { fsyncSync(parent); } finally { closeSync(parent); }
        return replacement;
      }
      const saved = JSON.parse(readFileSync(fd,'utf8'));
      if (saved.id !== config.id || saved.server !== config.server || !validNoticeToken(saved.token)) throw invalid();
      return saved.token;
    } finally { closeSync(fd); }
  } catch { throw invalid(); }
}
// Called under the settings write lock. A writer stages its file under that same lock before switching the reference.
export function retireCredentials(root: string, current?: string) {
  try {
    const dir = directory(root);
    for (const name of readdirSync(dir)) if (name !== current && namePattern.test(name)) {
      const file = join(dir,name), stat = lstatSync(file);
      if (stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid?.()) unlinkSync(file);
    }
  } catch { /* Missing or unsafe storage is left alone. Recheck before any future send. */ }
}
