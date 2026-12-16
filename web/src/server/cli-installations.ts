import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { CLI_NAMES, type CliInstallation, type CliName, type CliUpgrade, type CliUse, type UpgradePreview } from '../contracts/cli-defaults.ts';
import { AppError, messageOf } from '../core/errors.ts';
import { terminalFields } from '../core/terminal-validation.ts';
import { requestId } from '../core/validation.ts';
import { VERIFIED_CLAUDE_VERSIONS } from '../../scripts/background-native.mjs';
import { markSource, noting } from './attention/sources.ts';
import { backgroundAuthorization } from './background/action-context.ts';
import { redactActionText } from './background/actions.ts';
import { CliDefaults, cliName, executableFile } from './cli-defaults.ts';
import type { Config } from './config.ts';
import { hash } from './global-ai/reads.ts';
import { launchEnvironment } from './launches.ts';
import { processGeneration } from './provider-checkpoint.ts';
import { resolveWorktree } from './worktree.ts';

export interface InstallationUse extends CliUse { tool: string }
interface Layout {
  layout: UpgradePreview['layout']; version: string; argv: string[]; identity: unknown;
}
const now = () => new Date().toISOString();
const readOperation = (row: unknown): CliUpgrade | null => row ? JSON.parse((row as {value: string}).value) : null;
const supportedPrefixes = ['/opt/homebrew', '/usr/local', '/home/linuxbrew/.linuxbrew'];
function follows(entry: string, managed: string): boolean {
  let path = entry;
  for (let i = 0; i < 40; i++) {
    path = join(realpathSync(dirname(path)), basename(path));
    if (path === managed) return true;
    if (!lstatSync(path).isSymbolicLink()) return false;
    path = resolve(dirname(path), readlinkSync(path));
  }
  return false;
}
/** Filesystem inspection only. File layout identifies a version for display. Upgrade additionally requires a managed entry. */
export function installationLayout(cli: CliName, launcher: string, target: string, home = homedir(), prefixes = supportedPrefixes): Layout | null {
  try {
    if (cli === 'claude') {
      const managed = join(realpathSync(join(home, '.local/bin')), 'claude');
      const versions = realpathSync(join(home, '.local/share/claude/versions'));
      if (dirname(target) !== versions || !/^\d+\.\d+\.\d+$/.test(basename(target)) || !lstatSync(managed).isSymbolicLink()
          || !follows(launcher, managed) || realpathSync(managed) !== target) return null;
      return { layout: 'claude-native', version: basename(target), argv: [managed, 'update'], identity: executableFile(target) };
    }
    const cask = cli === 'agy' ? 'antigravity-cli' : 'codex';
    for (const prefix of prefixes) {
      const root = join(prefix, 'Caskroom', cask) + '/';
      if (!target.startsWith(root)) continue;
      const version = target.slice(root.length).split('/')[0]!;
      const managed = join(prefix, 'bin', cli);
      if (!follows(launcher, managed) || realpathSync(managed) !== target) return null;
      const receipt = join(root, '.metadata/INSTALL_RECEIPT.json');
      const stat = lstatSync(receipt);
      if (!stat.isFile() || stat.size > 1024 * 1024) return null;
      const {source, uninstall_artifacts: artifacts} = JSON.parse(readFileSync(receipt, 'utf8'));
      if (source?.tap !== 'homebrew/cask' || source.version !== version || !Array.isArray(artifacts)) return null;
      const versionDir = join(root, version);
      const files = [executableFile(target)];
      if (cli === 'agy' && target === join(versionDir, '.homebrew-command-wrappers', cli)) {
        const wrapper = artifacts.find(a => Array.isArray(a.command_wrapper) && a.command_wrapper[0] === cli)?.command_wrapper;
        const executable = wrapper?.[1]?.executable;
        if (typeof executable !== 'string' || !executable.startsWith(versionDir + '/')) return null;
        const payload = executableFile(executable);
        if (payload.realpath === target || !payload.realpath.startsWith(versionDir + '/')) return null;
        files.push(payload);
      } else {
        const ownsTarget = artifacts.some(({binary}) => {
          if (!Array.isArray(binary) || typeof binary[0] !== 'string') return false;
          return (binary[1]?.target ?? basename(binary[0])) === cli && realpathSync(join(versionDir,binary[0])) === target;
        });
        if (!ownsTarget) return null;
      }
      const brew = executableFile(join(prefix, 'bin/brew'));
      return { layout: 'homebrew-cask', version, argv: [brew.realpath, 'upgrade', '--cask', cask],
        identity: [brew, ...files, source, stat.mtimeMs] };
    }
  } catch { /* Unknown or incomplete installation. Path selection is still available. */ }
  return null;
}
function groupAlive(pid: number): boolean {
  try { process.kill(-pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
}
export class CliInstallations {
  private readonly previews = new Map<string, UpgradePreview>();
  private readonly admitting = new Set<InstallationUse>();
  private readonly config: Config;
  private readonly defaults: CliDefaults;
  private readonly uses: () => InstallationUse[];
  private readonly detect: typeof installationLayout;
  attentionSignal?: () => void;
  /** Fixtures shorten the updater deadline. */
  upgradeDeadlineMs = 600000;
  constructor(config: Config, defaults: CliDefaults, uses: () => InstallationUse[], detect = installationLayout) {
    this.config = config; this.defaults = defaults; this.uses = uses; this.detect = detect;
    for (const row of this.defaults.db.prepare("SELECT value FROM cli_upgrades WHERE status='applying'").all()) {
      const op = readOperation(row)!; op.status = 'uncertain'; op.message = 'Host restarted during upgrade. Inspect the installation.'; this.write(op);
    }
  }
  private enabled() {
    if (!this.config.launchEnabled || !this.config.inputEnabled || backgroundAuthorization())
      throw new AppError('OWNER_REQUIRED', 'CLI installation changes require owner access and enabled input and agent launch.', 403);
  }
  held(): CliUpgrade | null {
    return readOperation(this.defaults.db.prepare("SELECT value FROM cli_upgrades WHERE status IN ('applying','uncertain') LIMIT 1").get());
  }
  private affects(preview: Pick<UpgradePreview,'cli'|'target'|'layout'>, tool: string, executable: string) {
    if (!isAbsolute(executable)) return tool === preview.cli;
    if (executable === preview.target) return true;
    if (this.config.mode === 'mock') return false;
    if (preview.layout === 'claude-native') return dirname(executable) === dirname(preview.target);
    const cask = preview.cli === 'agy' ? 'antigravity-cli' : 'codex';
    const marker = '/Caskroom/'+cask+'/', index = preview.target.indexOf(marker);
    return index >= 0 && executable.startsWith(preview.target.slice(0,index+marker.length));
  }
  private qualifying(tool: string, executable: string, upgrade?: Pick<UpgradePreview,'cli'|'target'|'layout'>) {
    const active = this.defaults.db.prepare(`SELECT json_extract(value,'$.preview.realpath') AS file,
      coalesce(json_extract(value,'$.preview.cli'),'claude') AS cli FROM background_qualifications
      WHERE status IN ('running','interrupted')`).get() as { file: string; cli: string } | undefined;
    if (!active) return false;
    if (upgrade) return this.affects(upgrade,active.cli,active.file);
    return executable ? active.file === executable : !tool || tool === active.cli;
  }
  assertQualificationAvailable(target: string) {
    if (this.qualifying('','')) throw new AppError('QUALIFICATION_ACTIVE','Settle the active Background qualification first.',409);
    this.assertAvailable('',target);
    if (this.held() || [...this.admitting,...this.uses()].some(u=>u.busy && u.recorded===target))
      throw new AppError('CLI_BUSY','Settle active work and upgrades before qualification.',409);
  }
  /** Upgrades alone gate agent input and launches. A qualification holds upgrades, never use of the installation. */
  assertAvailable(tool: string, executable = '') {
    const held = this.held();
    if (held && this.affects(held.preview,tool,executable))
      throw new AppError('CLI_UPGRADE_ACTIVE', `The ${held.preview.cli} installation has an unresolved upgrade.`, 409);
  }
  busy(tool: string, executable='') { const held=this.held(); return this.qualifying(tool,executable) || (!!held && this.affects(held.preview,tool,executable)); }
  async admit<T>(tool: string, target: string, work: () => Promise<T>): Promise<T> {
    this.assertAvailable(tool, target);
    const claim = {id: randomUUID(), tool, recorded: target, next: target, name: 'Agent startup', busy: true};
    this.admitting.add(claim);
    try { return await work(); } finally { this.admitting.delete(claim); }
  }
  save(tool: string, value: unknown) {
    this.enabled(); const b = terminalFields(value, ['executable', 'expectedRevision']);
    return this.defaults.save(cliName(tool), b.executable, b.expectedRevision);
  }
  private layout(cli: CliName, launcher: string, target: string): Layout | null {
    if (this.config.mode === 'mock') return { layout: cli === 'claude' ? 'claude-native' : 'homebrew-cask', version: 'simulated',
      argv: cli === 'claude' ? [launcher, 'update'] : ['/mock/bin/brew','upgrade','--cask',cli === 'agy' ? 'antigravity-cli' : cli], identity: target };
    return this.detect(cli, launcher, target);
  }
  private sessions(missing?: ReadonlySet<string>) {
    return this.uses().filter(u => u.busy || !missing?.has(u.id));
  }
  list(missing?: ReadonlySet<string>): CliInstallation[] {
    const uses = this.sessions(missing), env = launchEnvironment();
    return CLI_NAMES.map(cli => {
      const setting = this.defaults.read(cli);
      let launcher = null, resolved = null, problem = null, layout = null;
      try {
        const selection = this.defaults.resolve(cli, env); launcher = selection.launcher; resolved = selection.realpath;
        layout = this.layout(cli, launcher, resolved);
      } catch (error) { problem = messageOf(error); }
      return { cli, default: setting, effective: setting.path ?? cli, source: setting.path ? 'default' : 'path',
        launcher, resolved, problem, layout: layout?.layout ?? 'unknown', version: layout?.version ?? (cli === 'claude' && resolved && dirname(resolved) === join(homedir(),'.local/share/claude/versions') && /^\d+\.\d+\.\d+$/.test(basename(resolved)) ? basename(resolved) : null),
        upgrade: {available:!!layout, reason:layout ? null : 'Update this installation manually, then Recheck.'},
        drift: uses.filter(u => u.tool === cli && u.destination && u.recorded !== u.next).map(({tool: _, ...use}) => use),
        currentSessions: uses.filter(u => u.tool === cli && u.relaunch && u.recorded === u.next).map(({tool: _, ...use}) => use),
        qualified: {resume: null, background: cli === 'claude' ? [...VERIFIED_CLAUDE_VERSIONS] : null},
        latest: readOperation(this.defaults.db.prepare('SELECT value FROM cli_upgrades WHERE cli=? ORDER BY rowid DESC LIMIT 1').get(cli)) };
    });
  }
  private previewAt(cli: CliName, id: string, expiresAt: string, missing?: ReadonlySet<string>): UpgradePreview {
    const { launcher, realpath: target, source } = this.defaults.resolve(cli, launchEnvironment());
    const layout = this.layout(cli, launcher, target);
    if (!layout) throw new AppError('CLI_INSTALLATION', 'This installation requires a manual upgrade.', 409);
    const sessions = [...this.sessions(missing), ...this.admitting].filter(u => this.affects({cli,target,layout:layout.layout},u.tool,u.recorded))
      .sort((a,b) => a.id.localeCompare(b.id)).map(({tool: _, ...use}) => use);
    const blockers = sessions.filter(s => s.busy).map(s => s.name + ' has active or unresolved work.');
    if (this.qualifying(cli,target,{cli,target,layout:layout.layout})) blockers.push('A Background qualification is running or needs inspection.');
    if (this.held()) blockers.push('Another upgrade is active or needs inspection.');
    const preview = {requestId: id, cli, launcher, target, version: layout.version, layout: layout.layout, argv: layout.argv, sessions, blockers, expiresAt};
    return {...preview, digest: hash([preview, source, layout.identity])};
  }
  preview(tool: string, missing?: ReadonlySet<string>) {
    this.enabled(); const cli = cliName(tool);
    for (const [id,p] of this.previews) if (Date.parse(p.expiresAt) <= Date.now()) this.previews.delete(id);
    if (this.previews.size >= 64) throw new AppError('PREVIEW_LIMIT', 'Let older upgrade previews expire.', 409);
    const p = this.previewAt(cli, randomUUID(), new Date(Date.now()+120000).toISOString(), missing);
    this.previews.set(p.requestId,p); return p;
  }
  private write(op: CliUpgrade) {
    this.defaults.db.prepare('INSERT INTO cli_upgrades(id,cli,status,value) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,value=excluded.value')
      .run(op.preview.requestId, op.preview.cli, op.status, JSON.stringify(op));
    noting(() => markSource(this.defaults.db, 'upgrade:'+op.preview.requestId, op.status === 'uncertain' ? hash([op.status,op.message]) : ''), this.attentionSignal ?? null);
  }
  get(tool: string, id: string) {
    const op = readOperation(this.defaults.db.prepare('SELECT value FROM cli_upgrades WHERE id=? AND cli=?').get(requestId(id),cliName(tool)));
    if (!op) throw new AppError('CLI_UPGRADE_UNKNOWN', 'Unknown installation upgrade.',404);
    return op;
  }
  async confirm(tool: string, value: unknown, missing?: ReadonlySet<string>) {
    this.enabled(); const cli = cliName(tool), b = terminalFields(value,['requestId','digest','confirm']);
    const id = requestId(b.requestId);
    if (b.confirm !== true) throw new AppError('CONFIRM_REQUIRED','Confirm the previewed installation upgrade.');
    const recorded = () => {
      const op = readOperation(this.defaults.db.prepare('SELECT value FROM cli_upgrades WHERE id=?').get(id));
      if (op && (op.preview.cli !== cli || op.preview.digest !== b.digest)) throw new AppError('ID_CONFLICT','Request ID belongs to different consent.',409);
      return op;
    };
    const prior = recorded(); if (prior) return prior;
    const cwd = realpathSync(this.config.dataDir);
    if (this.config.mode !== 'mock' && await resolveWorktree(cwd)) throw new AppError('CLI_DIRECTORY','Upgrade requires a data directory outside a checkout.',409);
    const duplicate = recorded(); if (duplicate) return duplicate;
    const held = this.previews.get(id);
    if (!held || held.cli !== cli || held.digest !== b.digest || Date.parse(held.expiresAt) <= Date.now())
      throw new AppError('PREVIEW_CHANGED','Preview the installation again.',409);
    // One backend per store. No await between final native inspection, admission against other work, claim and spawn.
    const op = this.defaults.db.transaction(() => {
      this.enabled(); const p = this.previewAt(cli,id,held.expiresAt,missing);
      if (p.digest !== held.digest || p.blockers.length) throw new AppError('PREVIEW_CHANGED','The installation or active work changed. Preview again.',409);
      const record: CliUpgrade = {preview: p, status:'applying', pid:null, processStart:null, startedAt:now(), endedAt:null, exitCode:null,
        signal:null, outputTail:'', message:'Confirmed upgrade reserved.', after:null};
      this.write(record); return record;
    }).immediate();
    this.previews.delete(id);
    if (this.config.mode === 'mock') {
      op.status='done'; op.message='Simulated upgrade. No program executed.'; op.endedAt=now();
      op.after={target:op.preview.target,version:op.preview.version}; this.write(op);
    } else this.run(op,cwd);
    return op;
  }
  private run(op: CliUpgrade, cwd: string) {
    const p = op.preview, env = launchEnvironment();
    delete env.ALTCLI_ENV; delete env.ALTCLI_URL;
    if (p.layout === 'homebrew-cask') { env.HOMEBREW_NO_INSTALL_CLEANUP='1'; env.HOMEBREW_NO_INSTALLED_DEPENDENTS_CHECK='1'; }
    let child;
    try { child = spawn(p.argv[0]!,p.argv.slice(1),{cwd,env:env as NodeJS.ProcessEnv,detached:true,shell:false,stdio:['ignore','pipe','pipe']}); }
    catch (error) { op.status='failed'; op.endedAt=now(); op.message=messageOf(error); this.write(op); return; }
    let output = Buffer.alloc(0), timedOut = false, ended = false;
    const capture = (chunk: Buffer) => { output = Buffer.concat([output,chunk]).subarray(-65536); };
    child.stdout.on('data',capture); child.stderr.on('data',capture);
    op.pid = child.pid ?? null; this.write(op);
    if (op.pid) void processGeneration(String(op.pid)).then(start => { if (op.status === 'applying') { op.processStart=start; this.write(op); } });
    const deadline = Date.now() + this.upgradeDeadlineMs;
    const expire = () => {
      if (timedOut) return;
      timedOut=true; clearTimeout(timer);
      if (op.pid) try { process.kill(-op.pid,'SIGKILL'); } catch { /* Inspect the recorded group. */ }
    };
    const timer = setTimeout(() => { expire(); void finish(null,null); },this.upgradeDeadlineMs);
    const finish = async (code: number|null, signal: string|null, error?: Error) => {
      if (ended || op.status !== 'applying') return;
      ended = true;
      // Short-lived helpers can outlive the updater in its group, such as Homebrew's analytics curl (at most 3 s). Let them exit
      // first, within the original deadline. It stays armed: a group still alive when it expires is killed and stays uncertain.
      const settleBy = Math.min(deadline, Date.now() + 5000);
      while (!timedOut && op.pid !== null && groupAlive(op.pid) && Date.now() < settleBy) await delay(Math.min(100, settleBy - Date.now()));
      if (Date.now() >= deadline && op.pid !== null && groupAlive(op.pid)) expire();
      clearTimeout(timer);
      op.endedAt=now(); op.exitCode=code; op.signal=signal;
      op.outputTail=redactActionText(output.toString('utf8'),this.config.token);
      try {
        const path = executableFile(p.launcher).realpath;
        const layout = this.detect(p.cli,p.launcher,path);
        op.after={target:path,version:layout?.version ?? null};
        if (!layout) throw new Error('The managed launcher could not be verified.');
        const unsettled = timedOut || (op.pid !== null && groupAlive(op.pid));
        op.status = unsettled ? 'uncertain' : code === 0 ? 'done' : error && !op.pid ? 'failed' : 'uncertain';
        op.message = op.status === 'done' ? 'Upgrade command completed and launcher verified.' : error?.message ?? 'Inspect the installation and any surviving updater processes.';
      } catch (issue) { op.status='uncertain'; op.message='Post-upgrade verification failed. '+messageOf(issue); }
      this.write(op);
    };
    child.once('error',error => void finish(null,null,error));
    child.once('close',(code,signal) => void finish(code,signal));
  }
  async inspect(tool: string, id: string) {
    const op = this.get(tool,id);
    const generation = op.pid ? await processGeneration(String(op.pid)) : null;
    let target = null; try { target = executableFile(op.preview.launcher).realpath; } catch { /* Missing launcher. */ }
    const facts = { operation: this.get(tool,id), groupAlive: op.pid ? groupAlive(op.pid) : null,
      matchingProcess: generation && op.processStart ? generation === op.processStart : null, target };
    return {...facts, digest:hash(facts)};
  }
  async reconcile(tool: string, id: string, value: unknown) {
    this.enabled(); const b = terminalFields(value,['confirm','digest']);
    const facts = await this.inspect(tool,id), op = facts.operation;
    if (op.status !== 'uncertain' || b.confirm !== true || b.digest !== facts.digest || facts.groupAlive)
      throw new AppError('CLI_RECONCILE','Inspect the recorded operation and confirm settlement after the updater exits.',409);
    op.status='reconciled'; op.endedAt=now(); op.message='Owner inspected and reconciled the installation.'; this.write(op); return op;
  }
}
