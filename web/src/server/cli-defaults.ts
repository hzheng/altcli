import type Database from 'better-sqlite3';
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { basename, isAbsolute } from 'node:path';
import { CLI_NAMES, type CliDefault, type CliName, type ExecutableSource } from '../contracts/cli-defaults.ts';
import { AppError } from '../core/errors.ts';
import { resolveExecutable, type Config } from './config.ts';

export function cliName(value: unknown): CliName {
  if (!CLI_NAMES.some(name => name === value)) throw new AppError('CLI_NAME', 'Choose Codex, Claude Code or Antigravity CLI.');
  return value as CliName;
}
export function executableFile(path: string) {
  const realpath = realpathSync(path);
  const file = statSync(realpath);
  const { dev, ino, size, mtimeMs } = file;
  if (!file.isFile()) throw new Error('Expected a regular file.');
  accessSync(realpath, constants.X_OK);
  return { realpath, fileId: { dev, ino, size, mtimeMs } };
}

/** Bare provider names follow a live host default. Literal paths, other tools and saved launch snapshots stay independent. */
export class CliDefaults {
  readonly db: Database.Database;
  readonly mode: Config['mode'];
  constructor(db: Database.Database, mode: Config['mode']) { this.db = db; this.mode = mode; }
  read(cli: CliName): CliDefault {
    const row = this.db.prepare('SELECT * FROM cli_defaults WHERE cli=?').get(cli) as CliDefault | undefined;
    return row ?? { cli, revision: 0, path: null, updatedAt: null };
  }
  resolve(name: string, env: Record<string,string | undefined>): { launcher: string; realpath: string; source?: ExecutableSource } {
    const selection = CLI_NAMES.some(cli => cli === name) ? this.read(name as CliName) : null;
    const effective = selection?.path ?? name;
    const launcher = this.mode === 'mock' ? (isAbsolute(effective) ? effective : '/mock/bin/' + effective) : resolveExecutable(effective, env);
    try {
      if (!launcher) throw new Error('Missing launcher.');
      const file = this.mode === 'mock' ? {realpath: launcher, fileId: {dev: 0, ino: 0, size: 0, mtimeMs: 0}} : executableFile(launcher);
      return { launcher, realpath: file.realpath, ...(selection ? {source: {cli: selection.cli, revision: selection.revision, path: selection.path, ...file}} : {}) };
    } catch {
      throw new AppError('LAUNCH_EXECUTABLE', `Executable ${effective} is unavailable. ${selection ? 'Check Agents → CLI installations.' : 'Check the profile path.'}`, 409);
    }
  }
  save(cli: CliName, path: unknown, revision: unknown): CliDefault {
    if (path !== null) {
      if (typeof path !== 'string' || !isAbsolute(path) || Buffer.byteLength(path) > 4096 || /[\x00-\x1f\x7f-\x9f]/.test(path))
        throw new AppError('CLI_PATH', 'Use an absolute executable path or choose Use PATH.');
      if (cli !== 'agy' && basename(path) !== cli && !(cli === 'claude' && /\/claude\/versions\/\d+\.\d+\.\d+$/.test(path)))
        throw new AppError('CLI_PATH', `Choose the ${cli} launcher${cli === 'claude' ? ' or a native Claude version file' : ''}.`);
      if (this.mode !== 'mock') try { executableFile(path); } catch { throw new AppError('CLI_PATH', 'The path must resolve to an executable regular file.'); }
    }
    return this.db.transaction(() => {
      const prior = this.read(cli);
      if (revision !== prior.revision) throw new AppError('CLI_DEFAULT_CHANGED', 'Another edit changed this default. Recheck before saving.', 409);
      this.db.prepare('INSERT INTO cli_defaults(cli,path,revision,updatedAt) VALUES(?,?,?,?) ON CONFLICT(cli) DO UPDATE SET path=excluded.path,revision=excluded.revision,updatedAt=excluded.updatedAt')
        .run(cli, path, prior.revision + 1, new Date().toISOString());
      return this.read(cli);
    }).immediate();
  }
}
