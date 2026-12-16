import { randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import type { BackgroundProvider } from '../../contracts/background.ts';
import type { LaunchProfile } from '../../contracts/launches.ts';
import type { Qualification, QualificationIdentity, QualificationList, QualificationPreview, QualificationStep } from '../../contracts/qualifications.ts';
import { AppError } from '../../core/errors.ts';
import { requestId } from '../../core/validation.ts';
import { terminalFields } from '../../core/terminal-validation.ts';
import type { CliInstallations } from '../cli-installations.ts';
import { GlobalAIError, hash } from '../global-ai/reads.ts';
import { privateDirectory } from '../global-ai/host.ts';
import { resolveWorktree } from '../worktree.ts';
import { requireOwner } from './action-context.ts';
import type { NativeBackgroundHost } from './host.ts';
import { builtin, fingerprint, localApproval, verifyFile } from './qualification-identity.ts';
import { inspectGroups, runProbe, verifyProbes, type Probe } from './qualification-probe.ts';

interface Services {
  db: Database.Database; host: NativeBackgroundHost; installations: CliInstallations;
  profiles(): LaunchProfile[]; scripts: string;
  launchGuard<T>(work:()=>Promise<T>):Promise<T>;
}
type Attempt = Qualification & { probe: Probe|null };
const visible = ({probe:_,...record}: Attempt): Qualification => structuredClone(record);
const stale = () => new AppError('QUALIFICATION_CHANGED','The executable, profile or confirmation changed. Preview again.',409);
const now = () => new Date().toISOString();
export function qualificationCli(cli: string): BackgroundProvider {
  if (cli !== 'claude' && cli !== 'codex') throw new AppError('CLI_NAME','Choose Claude Code or Codex for local qualification.',404);
  return cli;
}
function disclosure(cli: BackgroundProvider) {
  const provider = cli === 'codex' ? 'Codex' : 'Claude Code';
  const context = cli === 'codex' ? ' Codex skips user config.toml but can include global AGENTS.md instructions.' : '';
  return `Run two local ${provider} checks with your configured login and allowance.${context} The first reads synthetic evidence. The second proposes one temporary file write and tests fixture approval twice. No workspace inputs, Background enablement or restart approval.`;
}
const providerFilter = "coalesce(json_extract(value,'$.preview.cli'),'claude')=?";
export class Qualifications {
  private readonly services: Services;
  private readonly root: string;
  private readonly previews = new Map<string,QualificationPreview>();
  private current?: Promise<void>;
  private closing = false;
  constructor(services: Services) {
    this.services=services;
    this.root=join(realpathSync(services.host.config.dataDir),'qualification-probes');
    this.db.transaction(()=>{
      const op = this.query("WHERE status='running'");
      if (op) this.interrupt(op,'Host restarted. Inspect all probe groups before releasing the installation.');
    }).immediate();
  }
  private get db() { return this.services.db; }
  private enabled() {
    const {config}=this.services.host;
    requireOwner(config.inputEnabled && !!config.launchEnabled);
    if (this.closing || config.mode!=='tmux') throw new AppError('QUALIFICATION_DISABLED','Local qualification requires a running native host.',409);
  }
  private profiles(cli: BackgroundProvider) { return this.services.profiles().filter(p=>p.enabled && p.purpose==='background' && p.adapterHint===cli); }
  private query(clause: string,...args: string[]): Attempt | undefined {
    const row = this.db.prepare('SELECT value FROM background_qualifications '+clause+' ORDER BY rowid DESC LIMIT 1').pluck().get(...args);
    return typeof row==='string' ? JSON.parse(row) : undefined;
  }
  private read(id: string, cli: BackgroundProvider) {
    const op=this.query('WHERE id=? AND '+providerFilter,requestId(id),cli);
    if (!op) throw new AppError('QUALIFICATION_UNKNOWN','Unknown qualification attempt.',404);
    return op;
  }
  private save(op: Attempt, expected: Qualification['status']) {
    if (!this.db.prepare('UPDATE background_qualifications SET status=?,value=? WHERE id=? AND status=?')
      .run(op.status,JSON.stringify(op),op.preview.requestId,expected).changes) throw stale();
  }
  get(id:string,cli:BackgroundProvider='claude') { requireOwner(); return visible(this.read(id,cli)); }
  list(cli:BackgroundProvider='claude'): QualificationList {
    requireOwner();
    const latest = this.query('WHERE '+providerFilter,cli);
    const rows = this.db.prepare(`SELECT value FROM background_qualifications WHERE status='qualified' AND ${providerFilter} ORDER BY rowid DESC`).pluck().all(cli) as string[];
    return {latest:latest ? visible(latest) : null,approvals:rows.map(row=>visible(JSON.parse(row))),profiles:this.profiles(cli).map(({id,label})=>({id,label}))};
  }
  private select(profileId: string|null, cli: BackgroundProvider) {
    const profile = profileId===null ? null : this.profiles(cli).find(p=>p.id===profileId);
    if (profileId!==null && !profile) throw new AppError('PROFILE_UNKNOWN','Select a current Background profile for this CLI.');
    if (profile) this.services.host.args(profile);
    const {launcher,realpath,source}=this.services.host.selection(profile?.executable ?? cli);
    return {cli,profileId,profileRevision:profile?.revision ?? null,defaultRevision:source?.revision ?? null,launcher,realpath};
  }
  private check(p: QualificationIdentity) {
    const current=this.select(p.profileId,p.cli ?? 'claude');
    if (Object.keys(current).some(k=>current[k as keyof typeof current]!==p[k as keyof typeof current])) throw stale();
    verifyFile(p.realpath,p.fileId);
  }
  private async identity(profileId:string|null, cli:BackgroundProvider, reserved=false) {
    const selection=this.select(profileId,cli);
    if (!reserved) this.services.installations.assertQualificationAvailable(selection.realpath);
    const file = await fingerprint(selection.realpath);
    const version = await this.services.host.version(selection.realpath,cli);
    const identity = {...selection,...file,version};
    this.check(identity);
    return identity;
  }
  private async revalidate(p:QualificationPreview,reserved=false) {
    const identity=await this.identity(p.profileId,p.cli ?? 'claude',reserved);
    if (hash({...identity,requestId:p.requestId,expiresAt:p.expiresAt,disclosure:disclosure(identity.cli)})!==p.digest) throw stale();
    this.check(p);
  }
  async preview(input: unknown,cli:BackgroundProvider='claude') {
    this.enabled();
    const b=terminalFields(input,['profileId']);
    if (b.profileId!==null && (typeof b.profileId!=='string' || !b.profileId)) throw new AppError('INVALID_INPUT','Choose the default or a profile.');
    for (const [id,p] of this.previews) if (Date.parse(p.expiresAt)<=Date.now()) this.previews.delete(id);
    if (this.previews.size>=32) throw new AppError('PREVIEW_LIMIT','Let previous previews expire.',409);
    const profileId=b.profileId;
    let identity:QualificationIdentity;
    try { identity=await this.services.launchGuard(()=>this.identity(profileId,cli)); }
    catch (error) {
      if (error instanceof GlobalAIError) throw new AppError(error.code,error.message,error.status);
      if (error instanceof AppError) throw error;
      throw stale();
    }
    this.services.installations.assertQualificationAvailable(identity.realpath);
    if (builtin(identity.version) || localApproval(this.db,identity))
      throw new AppError('ALREADY_SUPPORTED',builtin(identity.version) ? 'This release has built-in support.' : 'This executable already has local approval.',409);
    const value={...identity,requestId:randomUUID(),expiresAt:new Date(Date.now()+120000).toISOString(),disclosure:disclosure(cli)};
    const p={...value,digest:hash(value)};
    this.previews.set(p.requestId,p);
    return structuredClone(p);
  }
  async confirm(input: unknown,cli:BackgroundProvider='claude') {
    this.enabled();
    const b=terminalFields(input,['requestId','digest','confirm']), id=requestId(b.requestId);
    if (b.confirm!==true) throw stale();
    const existing = () => {
      const op=this.query('WHERE id=?',id);
      if (op && ((op.preview.cli ?? 'claude')!==cli || op.preview.digest!==b.digest)) throw stale();
      return op;
    };
    const prior=existing();
    if (prior) return visible(prior);
    const p=this.previews.get(id);
    if (!p || p.cli!==cli || p.digest!==b.digest || Date.parse(p.expiresAt)<=Date.now()) throw stale();
    await privateDirectory(this.root);
    if (await resolveWorktree(this.root)) throw new AppError('APP_DIRECTORY','Qualification must run outside Git.',409);
    try { await this.services.launchGuard(()=>this.revalidate(p)); }
    catch (error) {
      const other=existing(); if (other) return visible(other);
      if (error instanceof AppError) throw error;
      throw stale();
    }
    return this.services.launchGuard(async()=>{
      const duplicate=existing(); if (duplicate) return visible(duplicate);
      this.enabled();
      const op:Attempt={preview:p,startedAt:now(),endedAt:null,status:'running',steps:[],probe:null,message:'Reserved for local checks.'};
      this.db.transaction(()=>{
        this.check(p);
        this.services.installations.assertQualificationAvailable(p.realpath);
        if (Date.parse(p.expiresAt)<=Date.now() || localApproval(this.db,p) || this.query("WHERE status IN ('running','interrupted')")) throw stale();
        this.db.prepare("INSERT INTO background_qualifications(id,status,value) VALUES(?,'running',?)").run(id,JSON.stringify(op));
      }).immediate();
      this.previews.delete(id);
      this.current=this.run(op).catch(()=>{ /* A failed durable write retains the reservation for startup inspection. */ });
      return visible(op);
    });
  }
  private interrupt(op:Attempt, message:string) {
    op.status='interrupted'; op.message=message; this.save(op,'running');
  }
  private remove(op:Attempt) {
    try {
      const path=join(this.root,requestId(op.preview.requestId));
      if (realpathSync(path)===path) rmSync(path,{recursive:true,force:true});
    } catch { /* Never broaden cleanup. */ }
  }
  private async run(op:Attempt) {
    const p=op.preview, dir=join(this.root,p.requestId);
    try {
      mkdirSync(dir,{mode:0o700});
      for (const kind of ['native','action'] as const) {
        const directory=join(dir,kind);
        mkdirSync(directory,{mode:0o700});
        const step:QualificationStep={kind,startedAt:now(),endedAt:null,status:'running',model:null,calls:null};
        op.steps.push(step);
        const {result,probe}=await this.services.launchGuard(async()=>{
          await this.revalidate(p,true);
          if (this.closing) throw stale();
          verifyProbes(this.services.scripts,kind);
          const probe:Probe={id:p.requestId,kind,directory,wrapper:null};
          op.probe=probe;
          op.message=kind==='native' ? 'Checking scoped assessment.' : 'Checking temporary action approval.';
          this.save(op,'running');
          const result=await runProbe(this.services.scripts,p,probe,()=>this.save(op,'running'));
          probe.completed=!!result;
          return {result,probe};
        });
        if (!result) throw new Error('Probe failed.');
        const issue=inspectGroups(probe);
        if (issue) return this.interrupt(op,issue);
        op.probe=null;
        Object.assign(step,result,{status:'passed',endedAt:now()});
        this.save(op,'running');
      }
      await this.services.launchGuard(()=>this.revalidate(p,true));
      this.db.transaction(()=>{
        this.check(p);
        if (this.services.installations.held() || this.closing) throw stale();
        op.status='qualified'; op.endedAt=now(); op.message='Both checks passed. Local approval applies only to these bytes, path and version.';
        this.save(op,'running');
      }).immediate();
    } catch (error) {
      const issue=op.probe && inspectGroups(op.probe);
      if (issue) return this.interrupt(op,issue);
      this.fail(op,'running',error);
    }
    this.remove(op);
  }
  private fail(op:Attempt,expected:'running'|'interrupted',error?:unknown) {
    const failure=op.probe?.failure;
    const step=op.steps.at(-1);
    if (step?.status==='running') { step.status='failed'; step.endedAt=now(); step.calls=failure?.calls ?? null; }
    const changed=(error instanceof AppError && error.code==='QUALIFICATION_CHANGED') ||
      (error instanceof GlobalAIError && error.code==='PROFILE_CHANGED');
    const reason=failure?.message ?? (expected==='interrupted' ? 'The interrupted check was released after inspection.' :
      changed ? 'The installation or profile changed. Preview it again.' : 'Qualification setup or verification failed.');
    op.status='failed'; op.endedAt=now(); op.message=reason+' No approval granted.';
    op.probe=null; this.save(op,expected);
  }
  decide(id:string,input:unknown,cli:BackgroundProvider='claude') {
    this.enabled();
    const b=terminalFields(input,['action','confirm','digest']);
    const op=this.read(id,cli);
    if (b.action==='inspect' && Object.keys(b).length===1 && op.status==='interrupted') {
      const issue=op.probe && inspectGroups(op.probe);
      if (issue) { op.message=issue; this.save(op,'interrupted'); }
      else { this.fail(op,'interrupted'); this.remove(op); }
    } else if (b.action==='revoke' && b.confirm===true && b.digest===op.preview.digest && op.status==='qualified') {
      op.status='revoked'; op.message='Revoked for future Background work.'; this.save(op,'qualified');
    } else throw stale();
    return visible(op);
  }
  async shutdown() { this.closing=true; await this.current; }
}
