import { createHash, randomUUID } from 'node:crypto';
import { backgroundAuthorization, decisionActor } from './background/action-context.ts';
import { accessSync, constants, existsSync, realpathSync, statSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { FileReadDiagnostic, LaunchBatch, LaunchCleanupPreview, LaunchInstance, LaunchItem, LaunchPreview, LaunchProfile } from '../contracts/launches.ts';
import type { WorktreeIdentity } from '../contracts/workflow.ts';
import type { SessionRegistration } from '../contracts/api.ts';
import { AppError, messageOf } from '../core/errors.ts';
import { requestId } from '../core/validation.ts';
import { terminalFields, terminalNumber, terminalText } from '../core/terminal-validation.ts';
import { classifyAgent } from '../core/workspaces.ts';
import { isDirectCodexProfile, isGlobalAIProfileLabel, usesCodexCodeModeHost } from '../core/policy.ts';
import { checkCodexFileRead } from './codex-file-read.ts';
import { backgroundProfileArgs, helperProfileArgs } from './global-ai/service.ts';
import { isTmuxAgentName, SESSION_NAME_LIMIT, TMUX_AGENT_NAME_HINT, uniqueSessionName } from '../core/session-names.ts';
import { resolveExecutable, type Config } from './config.ts';
import type { Store } from './store.ts';
import type { ProjectCatalog } from './projects.ts';
import type { InputAuthority } from './input-authority.ts';
import { scopesFor } from '../core/input-scope.ts';
import { terminalEnvironment, terminalRunner, tmuxLiteral } from './terminal-environment.ts';
import { inspectPane } from './adapters/tmux.ts';
import { inspectAttach, type AttachTarget } from './tmux-attach.ts';
import { launchCleanupHost, type LaunchCleanupHost } from './launch-cleanup-host.ts';
import { noteLaunch, noting } from './attention/sources.ts';
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
/** A profile saved before purposes existed is an agent profile, except the one the earlier Settings → Helper saved: named Helper or
 * Global AI, with arguments Helper can launch. */
function purposed(profile: LaunchProfile): LaunchProfile {
  if (profile.purpose) return profile;
  let helper = isGlobalAIProfileLabel(profile.label);
  if (helper) try { helperProfileArgs(profile); } catch { helper = false; }
  return { ...profile, purpose: helper ? 'helper' : 'agent' };
}
const slug = (v: string) => v.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 24) || 'agent';
const SETTLED = new Set(['running','reconciled','failed']);
/** Recorded launches whose session may exist without being visible as running yet: their names stay reserved. */
const NAME_HELD = new Set(['applying','starting','exited','uncertain']);
const codeModeHost = (executable: string) => join(dirname(executable), 'codex-code-mode-host');

function assertComponents(item: LaunchItem, label: string) {
  for (const path of [item.executable, ...(usesCodexCodeModeHost(item) ? [codeModeHost(item.executable)] : [])]) {
    try {
      if (!statSync(path).isFile()) throw new Error('Expected a regular file.');
      if (path === item.executable && realpathSync(path) !== path) throw new Error('The recorded path now points to another executable.');
      accessSync(path, constants.X_OK);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const reason = code === 'ENOENT' || code === 'ENOTDIR' ? 'File missing.' : code === 'EACCES' ? 'Execute access denied.' : messageOf(error);
      const component = path === item.executable ? 'executable' : 'code-mode helper';
      throw new AppError('LAUNCH_COMPONENT', `${label} (${item.sessionName}) cannot use its ${component} at ${path}. ${reason} In Projects → Agents, use Launch agents… to preview and launch a working installation, then select the replacement for new work.`, 409);
    }
  }
}
/** Only nonsecret settings: tmux retains the env argv in pane_start_command. CLIs use credential stores. */
export function launchEnvironment(source: Record<string,string|undefined> = process.env): Record<string,string> {
  const cleaned = terminalEnvironment(source), result: Record<string,string> = {};
  for (const key of ['HOME','USER','LOGNAME','SHELL','PATH','LANG','LC_ALL','LC_CTYPE','TZ','TERM','COLORTERM','SSH_AUTH_SOCK','CODEX_HOME','CLAUDE_CONFIG_DIR']) if(cleaned[key] !== undefined) result[key] = cleaned[key];
  if (source.ALTCLI_ENV) { if(!isAbsolute(source.ALTCLI_ENV) || /[\x00-\x1f\x7f]/.test(source.ALTCLI_ENV)) throw new AppError('LAUNCH_ENV', 'ALTCLI_ENV must be an absolute hook configuration path.'); result.ALTCLI_ENV=source.ALTCLI_ENV; }
  if (source.ALTCLI_URL) { const u = new URL(source.ALTCLI_URL); if(u.protocol!=='http:' || !['localhost','127.0.0.1','[::1]'].includes(u.hostname) || u.username || u.password || u.search || u.hash || u.pathname!=='/') throw new AppError('LAUNCH_ENV','ALTCLI_URL must be a loopback HTTP origin.');result.ALTCLI_URL=u.origin; }
  return result;
}
/** Existing tmux servers contribute environment too. Remove every old name except fresh tmux identity, then provide the reviewed host values. */
export function childEnvironmentArgs(global: string, session: string, env: Record<string,string>): string[] {
  const keys = new Set((global+'\n'+session).split('\n').filter(Boolean).map(line => line.replace(/^-/, '').split('=')[0]!));
  if([...keys].some(k=>!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k))) throw new AppError('LAUNCH_ENV','Ambiguous tmux environment names. Inspect the host.',409);
  return [...[...keys].filter(k=>!['TMUX','TMUX_PANE'].includes(k)).sort().flatMap(k=>['-u',k]), ...Object.entries(env).sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>`${k}=${v}`)];
}
export class LaunchService {
  private fileReads = new Map<string, Promise<FileReadDiagnostic>>();
  private previews = new Map<string, LaunchPreview>();
  private cleanupPreviews = new Map<string, { preview: LaunchCleanupPreview; evidence: string }>();
  readonly cleanupHost: LaunchCleanupHost;
  readonly config: Config; readonly store: Store; readonly projects: ProjectCatalog; readonly authority: InputAuthority;
  readonly guard: (tree: WorktreeIdentity) => void;
  /** Wakes attention after a launch's uncertainty changed; the marker is written with the launch record. */
  attentionSignal: (() => void) | null = null;
  /** Session names live on the configured tmux server (none when no server runs). */
  readonly sessionNames: () => Promise<Set<string>>;
  constructor(config: Config, store: Store, projects: ProjectCatalog, authority: InputAuthority, guard: (tree: WorktreeIdentity) => void, sessionNames: () => Promise<Set<string>>, cleanupHost = launchCleanupHost(config)) {
    this.config=config;this.store=store;this.projects=projects;this.authority=authority;this.guard=guard;this.sessionNames=sessionNames;
    this.cleanupHost=cleanupHost;
    for(const batch of this.batches()) {
      let changed=false;
      for(const item of batch.items) if(item.cleanup?.status==='applying') {item.cleanup.status='uncertain';item.status='uncertain';item.message='Host restarted during cleanup. Inspect the result; nothing will be retried.';changed=true;}
      for(const item of batch.items) if(['applying','starting'].includes(item.status)) {item.status='uncertain';item.message='Host restarted during startup. Inspect the original instance; nothing was retried.';changed=true;}
      if(changed) this.save(batch);
    }
  }
  private enabled() { if(!this.config.launchEnabled || !this.config.inputEnabled) throw new AppError('LAUNCH_DISABLED','Agent launching is disabled on this host.',403); }
  profiles(): LaunchProfile[] { return (this.store.db.prepare('SELECT value FROM launch_profiles ORDER BY rowid').all() as {value:string}[]).map(r=>purposed(JSON.parse(r.value))); }
  async profile(value: unknown, id?: string, remove=false): Promise<LaunchProfile|null> {
    this.enabled();
    const b=terminalFields(value, remove?['expectedRevision']:['expectedRevision','label','executable','args','adapterHint','enabled','purpose']);
    const before=id?this.profiles().find(p=>p.id===id):undefined;
    if(id && (!before || before.revision!==terminalNumber(b.expectedRevision,1,Number.MAX_SAFE_INTEGER))) throw new AppError('PROFILE_CHANGED','The profile changed. Reload before saving.',409);
    if(remove){this.store.db.prepare('DELETE FROM launch_profiles WHERE id=?').run(id!);return null;}
    const label=terminalText(b.label,100), executable=terminalText(b.executable,4096);
    if(!isAbsolute(executable) && !/^[A-Za-z0-9._+-]+$/.test(executable)) throw new AppError('PROFILE_EXECUTABLE','Use an executable name or an absolute path.');
    if(!Array.isArray(b.args) || b.args.length>32 || b.args.some(a=>typeof a!=='string'||Buffer.byteLength(a)>1024||/[\x00-\x1f\x7f]/.test(a)) || Buffer.byteLength(b.args.join(''))>4096) throw new AppError('PROFILE_ARGS','Use at most 32 literal arguments, 1 KiB each and 4 KiB total.');
    if(!['codex','claude','manual'].includes(String(b.adapterHint)) || typeof b.enabled!=='boolean') throw new AppError('PROFILE_INPUT','Choose a display hint and enabled state.');
    const purpose=b.purpose??before?.purpose??'agent';
    if(purpose!=='agent'&&purpose!=='helper'&&purpose!=='background') throw new AppError('PROFILE_INPUT','A profile is for agent launches, Helper or the Background assistant.');
    if(before&&purpose!==before.purpose) throw new AppError('PROFILE_PURPOSE','A profile keeps the purpose it was created with.',409);
    if(this.config.mode!=='mock' && !resolveExecutable(executable, launchEnvironment())) throw new AppError('PROFILE_EXECUTABLE','Executable is unavailable on the host.',409);
    const result:LaunchProfile={id:id??randomUUID(),revision:(before?.revision??0)+1,label,executable,args:b.args as string[],adapterHint:b.adapterHint as LaunchProfile['adapterHint'],enabled:b.enabled,purpose};
    // A Helper profile is always one Helper can launch, so its settings never silently drop an argument.
    if(purpose==='helper') try{helperProfileArgs(result);}catch(e){throw new AppError('PROFILE_ARGS',messageOf(e));}
    if(purpose==='background') try{backgroundProfileArgs(result);}catch(e){throw new AppError('PROFILE_ARGS',messageOf(e));}
    this.store.db.prepare('INSERT INTO launch_profiles(id,value) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value').run(result.id,JSON.stringify(result));return result;
  }
  batches(): LaunchBatch[] {return (this.store.db.prepare('SELECT value FROM launches ORDER BY rowid').all() as {value:string}[]).map(r=>JSON.parse(r.value));}
  assertDispatchComponents(recipient: SessionRegistration): void {
    if (this.config.mode === 'mock' || recipient.agentType !== 'codex') return;
    for (const batch of this.batches()) {
      const item = batch.items.find(i => !i.closed && isDeepStrictEqual(i.identity, recipient.identity));
      if (item) { assertComponents(item, recipient.label); return; }
    }
  }
  async checkFileRead(id: string) {
    this.enabled();
    if (backgroundAuthorization()?.decision === 'policy') throw new AppError('CONFIRM_REQUIRED', 'The operator must request this file-read check.', 403);
    const { item } = this.lookup(id);
    if (this.config.mode === 'mock' || item.closed || !usesCodexCodeModeHost(item)) {
      throw new AppError('DIAGNOSTIC_UNAVAILABLE', 'Choose a managed launch with a recorded Codex code-mode installation.', 409);
    }
    assertComponents(item, item.profile.label);
    const active = this.fileReads.get(item.executable);
    if (active) return active;
    const check = checkCodexFileRead(item.executable);
    this.fileReads.set(item.executable, check);
    try { return await check; } finally { this.fileReads.delete(item.executable); }
  }
  private save(batch:LaunchBatch) {this.store.db.prepare('INSERT INTO launches(id,value) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value').run(batch.requestId,JSON.stringify(batch));
    for(const item of batch.items) noting(()=>noteLaunch(this.store.db,item),this.attentionSignal);}
  private lookup(id:string): {batch:LaunchBatch;item:LaunchInstance} {for(const batch of this.batches()){const item=batch.items.find(i=>i.id===id);if(item)return {batch,item};}throw new AppError('LAUNCH_CHANGED','Launch instance is unavailable.',409);}
  private update(batch:LaunchBatch,item:LaunchInstance,changes:Partial<LaunchInstance>) {
    Object.assign(item,changes,{updatedAt:new Date().toISOString()});this.save(batch);
    if(batch.items.filter(i=>i.worktree.indexPath===item.worktree.indexPath).every(i=>i.closed||SETTLED.has(i.status))) this.store.db.prepare('DELETE FROM launch_reservations WHERE index_path=? AND launch_id=?').run(item.worktree.indexPath,batch.requestId);
  }
  private async resolved(profile:LaunchProfile): Promise<string> {
    if(this.config.mode==='mock') return `/mock/bin/${slug(profile.executable)}`;
    const path=resolveExecutable(profile.executable,launchEnvironment());if(!path)throw new AppError('LAUNCH_EXECUTABLE','The executable is unavailable.',409);
    const resolved=await realpath(path);if(!(await stat(resolved)).isFile())throw new AppError('LAUNCH_EXECUTABLE','Executable must resolve to a file.',409);return resolved;
  }
  /** Names recorded launches still hold, server-wide: different worktrees can produce the same profile/branch name. A batch reserved
   * at or after `since` holds every name, whatever its status: its session may have appeared after that live listing was read. */
  private heldNames(except?:string,since?:string):Set<string> {return new Set(this.batches().filter(b=>b.requestId!==except).flatMap(b=>b.items.filter(i=>!i.closed&&(NAME_HELD.has(i.status)||(since!==undefined&&b.createdAt>=since)))).map(i=>i.sessionName));}
  /** The active recorded task workspace a launch into this checkout joins (ADR-0024), or null for any other checkout. */
  private workspaceFor(projectId:string,worktreeId:string,tree:WorktreeIdentity):string|null {
    return this.store.managedWorkspaces().find(w=>w.status==='active'&&w.projectId===projectId&&w.worktreeId===worktreeId&&!!w.identity&&isDeepStrictEqual(w.identity,tree))?.id??null;
  }
  private assertAvailable(tree:WorktreeIdentity) {if(this.store.worktreeCreations().some(op=>op.input.source.root===tree.root && ['applying','uncertain'].includes(op.status)))throw new AppError('LAUNCH_BUSY','Source worktree setup is unresolved.',409);this.projects.assertWorktreeReady(tree.root);this.guard(tree);if(this.store.db.prepare('SELECT 1 FROM launch_reservations WHERE index_path=?').get(tree.indexPath))throw new AppError('LAUNCH_BUSY','An earlier launch owns this checkout. Inspect it first.',409);}
  private async missing(item:LaunchInstance):Promise<boolean> {
    if(item.closed||item.cleanup||!item.identity||!item.sessionId||item.phase!=='observed')return false;
    return await this.cleanupHost.absent({sessionId:item.sessionId,serverPid:item.identity.serverPid,serverStarted:item.identity.serverStarted}).catch(()=>null)===true;
  }
  /** Read-only observation. A failed listing is never an empty server; records alone never prove absence. */
  async missingSessions():Promise<string[]> {
    if(this.config.mode==='mock')return [];
    await this.sessionNames();
    const missing:string[]=[];
    for(const item of this.batches().flatMap(b=>b.items))if(await this.missing(item))missing.push(item.id);
    return missing;
  }
  private recreation(item:LaunchItem):LaunchInstance|null {
    if(!item.recreates)return null;
    const original=this.lookup(item.recreates.launchId).item;
    if(digest(original)!==item.recreates.digest||original.projectId!==item.projectId||original.worktreeId!==item.worktreeId||!isDeepStrictEqual(original.worktree,item.worktree))
      throw new AppError('LAUNCH_PREVIEW_CHANGED','The original launch or checkout changed. Preview recreation again.',409);
    return original;
  }
  async preview(value:unknown):Promise<LaunchPreview> {
    this.enabled();const b=terminalFields(value,['projectId','items','recreateLaunchIds']);const projectId=terminalText(b.projectId);
    const originals:LaunchInstance[]=[];
    let rows=b.items;
    if(b.recreateLaunchIds!==undefined){
      if(rows!==undefined||!Array.isArray(b.recreateLaunchIds)||!b.recreateLaunchIds.length||b.recreateLaunchIds.length>6||new Set(b.recreateLaunchIds).size!==b.recreateLaunchIds.length)
        throw new AppError('LAUNCH_ITEMS','Choose one to six distinct missing launches, without new launch items.');
      for(const id of b.recreateLaunchIds){const original=this.lookup(requestId(id)).item;
        if(original.projectId!==projectId||!await this.missing(original))throw new AppError('LAUNCH_NOT_MISSING','The original session is not verified missing. Recheck before recreating it.',409);
        originals.push(original);
      }
      if(new Set(originals.map(i=>i.worktreeId)).size!==1)throw new AppError('LAUNCH_ITEMS','Recreate sessions for one worktree at a time.');
      rows=originals.map(i=>({worktreeId:i.worktreeId,profileId:i.profile.id,count:1}));
    }
    if(!Array.isArray(rows)||!rows.length||rows.length>6)throw new AppError('LAUNCH_ITEMS','Choose one to six instances.');
    const items:LaunchItem[]=[], blockers:string[]=[];
    // Short names: profile and branch only, numbered when taken. Confirmation rechecks them before anything is reserved.
    const taken=this.heldNames();
    try{for(const name of await this.sessionNames())taken.add(name);}catch{blockers.push('Cannot list tmux sessions to choose unique names. Recheck, then preview again.');}
    for(const [rowIndex,row] of rows.entries()){const i=terminalFields(row,['worktreeId','profileId','count']), count=terminalNumber(i.count,1,6);
      const tree=await this.projects.launchWorktree(projectId,terminalText(i.worktreeId));const profile=this.profiles().find(p=>p.id===i.profileId);
      const original=originals[rowIndex];
      if(original&&!isDeepStrictEqual(original.worktree,tree.identity))throw new AppError('WORKTREE_CHANGED','The recorded checkout changed. Nothing will be recreated.',409);
      if(profile&&profile.purpose!=='agent')throw new AppError('PROFILE_PURPOSE',`A ${profile.purpose==='helper'?'Helper':'Background assistant'} profile cannot launch a worktree agent. Choose an agent profile.`,409);
      if(!profile?.enabled)throw new AppError('PROFILE_CHANGED','Choose an enabled profile.',409);
      try{this.authority.assertAutomated(scopesFor(tree.identity));this.assertAvailable(tree.identity!);}catch(e){blockers.push(messageOf(e));}
      const executable=await this.resolved(profile);const project=this.projects.record(projectId);
      const sibling = this.config.mode !== 'mock' && isDirectCodexProfile({ executable }) && existsSync(codeModeHost(executable));
      for(let n=0;n<count;n++){const id=randomUUID(),sessionName=uniqueSessionName(`${slug(profile.label)}-${slug(tree.branch??'detached')}`,taken);taken.add(sessionName);
        items.push({id,projectId,worktreeId:tree.id,worktree:tree.identity!,commonDir:project.commonDir,branch:tree.branch,head:tree.head!,profile,executable,sessionName,environmentDigest:digest(launchEnvironment()),
          ...(sibling ? {codeModeHost:true as const} : {}),role:'workspace-agent',workspaceId:this.workspaceFor(projectId,tree.id,tree.identity!),...(original?{recreates:{launchId:original.id,digest:digest(original)}}:{})});}
    }
    if(items.length>6)throw new AppError('LAUNCH_ITEMS','At most six instances may be launched together.');
    if(this.batches().flatMap(b=>b.items).filter(i=>!i.closed&&!SETTLED.has(i.status)).length+items.length>8)blockers.push('At most eight launched sessions may await attention.');
    const id=randomUUID(), expiresAt=new Date(Date.now()+120000).toISOString();const result={requestId:id,digest:digest({id,items,expiresAt}),expiresAt,items,blockers:[...new Set(blockers)]};
    for(const [id,p] of this.previews)if(Date.parse(p.expiresAt)<Date.now())this.previews.delete(id);
    if(this.previews.size>=32)throw new AppError('LAUNCH_PREVIEW_LIMIT','Too many launch previews. Wait for older previews to expire.',409);
    this.previews.set(id,result);return result;
  }
  async confirm(value:unknown):Promise<LaunchBatch> {
    const b=terminalFields(value,['requestId','previewDigest','confirm']);const id=requestId(b.requestId), previewDigest=terminalText(b.previewDigest);
    if(b.confirm!==true)throw new AppError('CONFIRM_REQUIRED','Confirm the captured launch preview.');
    const prior=this.batches().find(x=>x.requestId===id);if(prior){if(prior.previewDigest!==previewDigest)throw new AppError('ID_CONFLICT','Launch confirmation changed.',409);return prior;}
    this.enabled();const scopes=this.previews.get(id)?.items.map(i=>i.worktree.indexPath)??null;return this.authority.automated(async()=>{
      const preview=this.previews.get(id);if(!preview || preview.digest!==previewDigest || Date.parse(preview.expiresAt)<Date.now() || preview.blockers.length)throw new AppError('LAUNCH_PREVIEW_CHANGED','Preview again before launching.',409);
      for(const item of preview.items){const tree=await this.projects.launchWorktree(item.projectId,item.worktreeId);this.assertAvailable(tree.identity!);
        if(!isDeepStrictEqual(tree.identity,item.worktree)||tree.branch!==item.branch||tree.head!==item.head||!isDeepStrictEqual(this.profiles().find(p=>p.id===item.profile.id),item.profile)||await this.resolved(item.profile)!==item.executable||digest(launchEnvironment())!==item.environmentDigest)throw new AppError('LAUNCH_PREVIEW_CHANGED','A checkout, profile, executable or environment changed. Preview again.',409);
      }
      // A previewed name taken since is refused, never silently renamed after the user saw it.
      const listedAt=new Date().toISOString();let live:Set<string>;try{live=await this.sessionNames();}catch{throw new AppError('LAUNCH_PREVIEW_CHANGED','Cannot list tmux sessions to confirm the previewed names. Recheck, then preview again.',409);}
      if(preview.items.some(i=>live.has(i.sessionName)))throw new AppError('LAUNCH_PREVIEW_CHANGED','A previewed session name is now in use. Preview again.',409);
      for(const item of preview.items){const original=this.recreation(item);if(original&&!await this.missing(original))throw new AppError('LAUNCH_NOT_MISSING','The original session is no longer verified missing. Preview again.',409);}
      let claimed=false;
      const batch=this.store.db.transaction(()=>{
        const duplicate=this.batches().find(x=>x.requestId===id);if(duplicate)return duplicate;
        this.enabled();this.authority.assertAutomated(scopes);
        // Launches for other worktrees can reserve the same short name between preview and this transaction.
        const held=this.heldNames(id,listedAt);if(preview.items.some(i=>held.has(i.sessionName)))throw new AppError('LAUNCH_PREVIEW_CHANGED','Another launch reserved a previewed session name. Preview again.',409);
        for(const i of preview.items){this.recreation(i);this.assertAvailable(i.worktree);if(!isDeepStrictEqual(this.profiles().find(p=>p.id===i.profile.id),i.profile)||digest(launchEnvironment())!==i.environmentDigest)throw new AppError('LAUNCH_PREVIEW_CHANGED','Profile or environment changed before reservation.',409);
          if(this.workspaceFor(i.projectId,i.worktreeId,i.worktree)!==i.workspaceId)throw new AppError('LAUNCH_PREVIEW_CHANGED','The checkout\'s recorded task workspace changed. Preview again.',409);}
        const now=new Date().toISOString();const result:LaunchBatch={requestId:id,previewDigest,createdAt:now,items:preview.items.map(i=>({...i,status:'applying',phase:'reserved',message:'Launch reserved; no program started.',identity:null,placeholder:null,sessionId:null,windowId:null,updatedAt:now}))};
        this.projects.persist(preview.items[0]!.projectId);
        // Retire only the verified missing records, atomically with the fresh launch reservation. No session is killed and no owner is cleared.
        for(const i of preview.items)if(i.recreates){const original=this.lookup(i.recreates.launchId);this.update(original.batch,original.item,{closed:{recoveryId:id,at:now}});}
        this.save(result);for(const index of new Set(preview.items.map(i=>i.worktree.indexPath)))this.store.db.prepare('INSERT INTO launch_reservations(index_path,launch_id) VALUES(?,?)').run(index,id);claimed=true;return result;
      }).immediate();
      if(!claimed)return batch;
      for(const item of batch.items)await this.start(batch,item);
      return batch;
    },scopes);
  }
  private async start(batch:LaunchBatch,item:LaunchInstance) {
    const run=terminalRunner(this.config);
    try{
      this.enabled();this.guard(item.worktree);
      if(this.config.mode==='mock'){
        this.update(batch,item,{phase:'observed',status:'running',identity:{paneId:`%mock-${item.id}`,panePid:'10',serverPid:'20',serverStarted:'100',socketPath:'/tmp/altcli-mock'},sessionId:`$mock-${item.id}`,windowId:`@mock-${item.id}`,message:'Simulated launch; no program executed.'});return;
      }
      this.update(batch,item,{phase:'creating',message:'Creating inert placeholder; result must be observed.'});
      const created=(await run(['new-session','-d','-P','-F','#{session_id}\t#{window_id}\t#{pane_id}','-s',item.sessionName,'-c',tmuxLiteral(item.worktree.root),'/usr/bin/env','/bin/sleep','86400'])).trimEnd().split('\t');
      if(created.length!==3||!/^\$\d+$/.test(created[0]!)||!/^@\d+$/.test(created[1]!)||!/^%\d+$/.test(created[2]!))throw new Error('Invalid creation identity');
      const placeholder=(await inspectPane(run,created[2]!)).identity;
      this.update(batch,item,{phase:'created',sessionId:created[0]!,windowId:created[1]!,placeholder,message:'Placeholder created; configuring safe lifetime.'});
      await run(['set-option','-t',item.sessionId!,'destroy-unattached','off']);
      await run(['set-option','-t',item.sessionId!,'update-environment','']);
      await run(['set-option','-t',item.sessionId!,'mouse','on']);
      await run(['set-option','-w','-t',item.windowId!,'remain-on-exit','on']);
      const safe=(await run(['display-message','-p','-t',placeholder.paneId,'#{destroy-unattached}\t#{remain-on-exit}'])).trim();
      if(safe!=='off\ton')throw new Error('Unsafe session lifetime');
      this.update(batch,item,{phase:'configured'});
      await run(['set-option','-t',item.sessionId!,'@altcli_launch',item.id]);
      await this.verify(item,placeholder);
      const environment=childEnvironmentArgs(await run(['show-environment','-g']),await run(['show-environment','-t',item.sessionId!]),launchEnvironment());
      this.update(batch,item,{phase:'marked'});
      // Final asynchronous checks precede the single respawn. Persist possible execution before sending it.
      const tree=await this.projects.launchWorktree(item.projectId,item.worktreeId);
      if(!isDeepStrictEqual(tree.identity,item.worktree)||tree.head!==item.head||tree.branch!==item.branch)throw new Error('Checkout changed');
      this.enabled();this.guard(item.worktree);await this.verify(item,placeholder);
      this.update(batch,item,{phase:'executing',message:'Program execution may occur. Never replay this launch.'});
      await run(['respawn-pane','-k','-t',placeholder.paneId,'-c',tmuxLiteral(item.worktree.root),'/usr/bin/env',...environment.map(tmuxLiteral),tmuxLiteral(item.executable),...item.profile.args.map(tmuxLiteral)]);
      const pane=await inspectPane(run,placeholder.paneId);
      // The respawn changes pane_pid; exact server/session/window/pane identity still comes from creation.
      if(pane.identity.serverPid!==placeholder.serverPid||pane.identity.serverStarted!==placeholder.serverStarted||pane.identity.socketPath!==placeholder.socketPath)throw new Error('Server changed');
      await this.verify(item,pane.identity);
      this.update(batch,item,{phase:'observed',identity:pane.identity,status:'starting',message:'Program started; verifying its current instance does not claim readiness.'});
      await this.inspect(item.id);
      Object.assign(item,this.lookup(item.id).item);
    }catch(e){this.update(batch,item,{status:item.phase==='reserved'?'failed':'uncertain',message:`${messageOf(e)} Inspect the original launch; no automatic retry or cleanup.`});}
  }
  private async verify(item:LaunchInstance, identity=item.identity) {
    if(!identity||!item.sessionId||!item.windowId)throw new AppError('LAUNCH_UNCERTAIN','Creation identity was not durably observed. Inspect manually.',409);
    const run=terminalRunner(this.config);const pane=await inspectPane(run,identity.paneId);
    const ids=(await run(['display-message','-p','-t',identity.paneId,'#{session_id}\t#{window_id}\t#{@altcli_launch}'])).trimEnd().split('\t');
    if(!isDeepStrictEqual(pane.identity,identity)||ids.join('\t')!==[item.sessionId,item.windowId,item.id].join('\t')||pane.cwd!==item.worktree.root)throw new AppError('LAUNCH_CHANGED','The recorded launch identity, marker or directory changed. Nothing was adopted.',409);
    return pane;
  }
  private branchRenameCandidates(worktreeId: string): LaunchInstance[] {
    return this.batches().flatMap(batch => batch.items).filter(item => item.worktreeId === worktreeId &&
      !item.closed && !item.cleanup && !item.agentNamed && item.sessionId && item.identity);
  }
  /** Read-only: open sessions this app launched in a worktree, whatever branch their current name recalls, with the name each takes for `newBranch`.
   * A session already named for `newBranch`, matched to its agent's name, renamed by hand, gone or being cleaned up keeps its name. A confirmed branch rename lists these as its tmux commands. */
  async plannedRenames(worktreeId:string,newBranch:string):Promise<{from:string;to:string}[]> {
    const items=this.branchRenameCandidates(worktreeId);
    if(!items.length)return [];
    const live=await this.sessionNames(),taken=new Set([...live,...this.heldNames()]),planned:{from:string;to:string}[]=[];
    for(const item of items){
      const base=`${slug(item.profile.label)}-${slug(newBranch)}`;
      const suffix=Number(item.sessionName.match(new RegExp(`^${base}-([1-9]\\d*)$`))?.[1]);
      if(!live.has(item.sessionName)||item.sessionName===base||(suffix>=2&&suffix<=SESSION_NAME_LIMIT))continue;
      const to=uniqueSessionName(base,taken);taken.add(to);planned.push({from:item.sessionName,to});
    }
    return planned;
  }
  /** Renames each confirmed session only while it is still this worktree's verified launched session under the confirmed name. Never retried. */
  async renameSessions(worktreeId:string,confirmed:{from:string;to:string}[]):Promise<{renamed:{from:string;to:string;identity:NonNullable<LaunchInstance['identity']>}[];failed:string[]}> {
    const renamed:{from:string;to:string;identity:NonNullable<LaunchInstance['identity']>}[]=[],failed:string[]=[];
    for(const r of confirmed){
      try{
        const item = this.branchRenameCandidates(worktreeId).find(candidate => candidate.sessionName === r.from);
        if (!item) throw new Error('its launch record changed');
        await this.renameRecordedSession(item, r.from, r.to);
        renamed.push({ ...r, identity: item.identity! });
      }catch(e){failed.push(`${r.from} (${messageOf(e)})`);}
    }
    return {renamed,failed};
  }
  async renameToAgent(id: string, value: unknown): Promise<LaunchInstance> {
    if (!this.config.inputEnabled) throw new AppError('READ_ONLY', 'The host has disabled input.', 403);
    const body = terminalFields(value, ['expectedSessionName', 'label']);
    const from = terminalText(body.expectedSessionName), to = terminalText(body.label, 40);
    const { item } = this.lookup(id);
    const guard = () => {
      this.assertAvailable(item.worktree);
      const agent = this.store.sessions().find(s => s.repository === item.worktree.root && isDeepStrictEqual(s.identity, item.identity));
      if (agent?.label !== to) throw new AppError('TARGET_CHANGED', 'The saved agent name changed. Recheck before renaming tmux.', 409);
    };
    return this.authority.automated(async () => {
      guard();
      return this.renameRecordedSession(item, from, to, guard);
    }, scopesFor(item.worktree));
  }
  /** `guard` is given only when matching the agent's name; it rechecks that name just before tmux renames the session. */
  private async renameRecordedSession(item: LaunchInstance, from: string, to: string, guard?: () => void): Promise<LaunchInstance> {
    if (!isTmuxAgentName(to)) throw new AppError('INVALID_SESSION_NAME', TMUX_AGENT_NAME_HINT);
    if (item.closed || item.cleanup || !item.identity || !item.sessionId || !item.windowId)
      throw new AppError('LAUNCH_CHANGED', 'The recorded launch is unavailable for renaming.', 409);
    const live = await this.sessionNames();
    const run = terminalRunner(this.config);
    if (this.config.mode !== 'mock') await this.verify(item);
    const latest = this.lookup(item.id).item;
    if (latest.closed || latest.cleanup || latest.agentNamed !== item.agentNamed || latest.sessionName !== item.sessionName || (this.config.mode === 'mock' && latest.sessionName !== from))
      throw new AppError('LAUNCH_CHANGED', 'The launch changed. Recheck before renaming tmux.', 409);
    if (from !== to && (live.has(to) || this.heldNames().has(to)))
      throw new AppError('SESSION_NAME_TAKEN', `The tmux name “${to}” is already in use or reserved.`, 409);
    guard?.();
    if (this.config.mode !== 'mock') {
      // tmux checks the name, process and launch marker in the same command queue as the rename.
      const identity = item.identity;
      const fields = { session_name: from, session_id: item.sessionId, window_id: item.windowId, pane_id: identity.paneId, pane_pid: identity.panePid,
        pid: identity.serverPid, start_time: identity.serverStarted, '@altcli_launch': item.id };
      const matches = Object.entries(fields)
        .map(([key, val]) => `#{==:#{${key}},${val.replace(/[#},]/g, '#$&')}}`)
        .reduce((a, b) => `#{&&:${a},${b}}`);
      // Targets come from verified tmux IDs. Both rename paths produce literal letter/number/space/_/- names.
      const response = await run(['if-shell', '-F', '-t', identity.paneId, matches,
        `rename-session -t ${item.sessionId} -- '${to}' ; display-message -p -t ${item.sessionId} '#{session_name}'`]);
      if (response !== to + '\n') throw new AppError('LAUNCH_CHANGED', 'The tmux session name or identity changed. Recheck before renaming it.', 409);
    }
    const current = this.lookup(item.id);
    // A name matched to the agent is the user's choice, so later branch renames leave it.
    this.update(current.batch, current.item, guard ? { sessionName: to, agentNamed: true } : { sessionName: to });
    return current.item;
  }
  /** Records that a confirmed Finish branch closed this launch's session. History is kept; the launch is never a target again. */
  retire(id:string,finishId:string):void {const {batch,item}=this.lookup(id);if(!item.closed)this.update(batch,item,{closed:{finishId,at:new Date().toISOString()}});}
  private cleanupGate(item: LaunchInstance) {
    if(!this.config.inputEnabled)throw new AppError('READ_ONLY','The host has disabled input.',403);
    this.guard(item.worktree);this.projects.assertWorktreeReady(item.worktree.root,true);
    if(item.status==='applying'||this.authority.busyFor(scopesFor(item.worktree)))throw new AppError('LAUNCH_BUSY','Wait for the in-flight operation to settle.',409);
    const identity=item.identity??item.placeholder;
    const targetsPane=this.authority.pending().some(m=>m.targets.some(target=>{
      if('launchId' in target)return target.launchId===item.id;
      const agentId=target.agentId;
      return this.store.sessions().some(s=>s.id===agentId&&s.identity.paneId===identity?.paneId&&s.identity.socketPath===identity.socketPath);
    }));
    if(targetsPane)
      throw new AppError('LAUNCH_BUSY','Release and reconcile the keyboard record involving this pane first.',409);
    const reservation=this.store.db.prepare('SELECT launch_id FROM launch_reservations WHERE index_path=?').get(item.worktree.indexPath) as {launch_id:string}|undefined;
    if(reservation&&reservation.launch_id!==this.lookup(item.id).batch.requestId)throw new AppError('LAUNCH_BUSY','Another launch owns this checkout. Inspect it first.',409);
  }
  private async cleanupEvidence(item: LaunchInstance): Promise<{state:LaunchCleanupPreview['state'];panes:unknown;blockers:string[]}> {
    const identity=item.identity??item.placeholder, blockers:string[]=[];
    try{this.cleanupGate(item);}catch(e){blockers.push(messageOf(e));}
    if(item.closed||item.cleanup)blockers.push('This launch already has a cleanup or close record. Inspect its result.');
    if(!identity||!item.sessionId||!item.windowId)return {state:'blocked',panes:null,blockers:[...blockers,'The original session identity is unavailable. Inspect the host manually.']};
    if(this.config.mode==='mock')return {state:'blocked',panes:null,blockers:[...blockers,'This is a simulated running session; no host session can be cleaned up.']};
    try{
      const absent=await this.cleanupHost.absent({sessionId:item.sessionId,serverPid:identity.serverPid,serverStarted:identity.serverStarted});
      if(absent===true)return {state:'missing',panes:null,blockers};
      const panes=await this.cleanupHost.sessionPanes(item.sessionId);
      if(!panes?.length||absent===null)blockers.push('The original session could not be verified as present or absent. Inspect again.');
      else if(panes.some(p=>p.sessionId!==item.sessionId||p.marker!==item.id||p.serverPid!==identity.serverPid||p.serverStarted!==identity.serverStarted||p.socketPath!==identity.socketPath))blockers.push('The tmux server, session or launch marker changed. Nothing will be removed.');
      else if(panes.length!==1||panes[0]!.paneId!==identity.paneId||panes[0]!.windowId!==item.windowId||panes[0]!.linked)blockers.push('This session has changed panes or shared windows. Inspect it with Finish branch or on the host.');
      else if(!panes[0]!.dead&&(!item.identity||panes[0]!.panePid!==item.identity.panePid))blockers.push('The original running process could not be verified. Inspect it on the host before closing it.');
      return {state:blockers.length?'blocked':panes![0]!.dead?'dead':'live',panes,blockers};
    }catch(e){return {state:'blocked',panes:null,blockers:[...blockers,messageOf(e)]};}
  }
  async previewCleanup(id:string):Promise<LaunchCleanupPreview> {
    const {item}=this.lookup(id), evidence=await this.cleanupEvidence(item), request=randomUUID(), expiresAt=new Date(Date.now()+120000).toISOString();
    const captured=digest({item,evidence});
    const preview:LaunchCleanupPreview={requestId:request,digest:digest({request,captured,expiresAt}),expiresAt,launchId:id,sessionName:item.sessionName,state:evidence.state,blockers:evidence.blockers};
    for(const [key,p] of this.cleanupPreviews)if(Date.parse(p.preview.expiresAt)<Date.now())this.cleanupPreviews.delete(key);
    if(this.cleanupPreviews.size>=32)throw new AppError('LAUNCH_PREVIEW_LIMIT','Too many cleanup previews. Wait for older previews to expire.',409);
    this.cleanupPreviews.set(request,{preview,evidence:captured});return preview;
  }
  async confirmCleanup(id:string,value:unknown):Promise<LaunchInstance> {
    const b=terminalFields(value,['requestId','digest','confirmInspected','confirmStop']), request=requestId(b.requestId), hash=terminalText(b.digest);
    if(b.confirmInspected!==true)throw new AppError('CONFIRM_REQUIRED','Confirm inspection of possible background processes before cleanup.');
    if(b.confirmStop!==undefined&&b.confirmStop!==true)throw new AppError('CONFIRM_REQUIRED','Confirm stopping this live agent.');
    let {batch,item}=this.lookup(id);
    if(item.cleanup){if(item.cleanup.requestId!==request||item.cleanup.digest!==hash||item.cleanup.confirmStop!==b.confirmStop)throw new AppError('LAUNCH_CHANGED','Cleanup was already requested. Inspect its result.',409);return item;}
    const held=this.cleanupPreviews.get(request);
    if(!held||held.preview.launchId!==id||held.preview.digest!==hash||Date.parse(held.preview.expiresAt)<Date.now()||held.preview.blockers.length)throw new AppError('LAUNCH_CHANGED','Cleanup preview changed or is blocked. Preview again.',409);
    const stopLive=held.preview.state==='live';
    if(stopLive!==(b.confirmStop===true))throw new AppError('CONFIRM_REQUIRED',stopLive?'Confirm stopping this live agent, including possible unfinished work.':'This preview does not authorize closing a live agent.');
    const evidence=await this.cleanupEvidence(item);
    if(digest({item,evidence})!==held.evidence||evidence.blockers.length)throw new AppError('LAUNCH_CHANGED','The launch or session changed. Preview cleanup again.',409);
    // Claim before the only possible kill; concurrent confirmations return this record and never execute it again.
    ({batch,item}=this.lookup(id));
    if(item.cleanup)return this.confirmCleanup(id,value);
    if(digest({item,evidence})!==held.evidence)throw new AppError('LAUNCH_CHANGED','The launch changed. Preview cleanup again.',409);
    this.store.db.transaction(()=>{
      this.cleanupGate(item);
      this.update(batch,item,{status:'uncertain',cleanup:{requestId:request,digest:hash,status:'applying',acknowledgedAt:new Date().toISOString(),...(stopLive?{confirmStop:true as const}:{})},message:stopLive?'Closing the confirmed running session.':'Cleaning up the confirmed dead or missing session.'});
      this.store.db.prepare('INSERT OR IGNORE INTO launch_reservations(index_path,launch_id) VALUES(?,?)').run(item.worktree.indexPath,batch.requestId);
    }).immediate();
    this.cleanupPreviews.delete(request);
    try{if(evidence.state==='dead'||stopLive)await this.cleanupHost.kill(item);}catch{/* Only verified absence can finish cleanup. Never retry a kill. */}
    return this.inspectCleanup(id);
  }
  private async inspectCleanup(id:string):Promise<LaunchInstance> {
    const before=this.lookup(id).item, identity=before.identity??before.placeholder;
    const gone=identity&&before.sessionId?await this.cleanupHost.absent({sessionId:before.sessionId,serverPid:identity.serverPid,serverStarted:identity.serverStarted}).catch(()=>null):null;
    const {batch,item}=this.lookup(id);if(item.closed)return item;
    this.update(batch,item,gone===true?{status:'reconciled',cleanup:{...item.cleanup!,status:'done'},closed:{cleanupId:item.cleanup!.requestId,at:new Date().toISOString()},message:'Session cleaned up after your acknowledgement. Launch history retained.'}
      :{status:'uncertain',cleanup:{...item.cleanup!,status:'uncertain'},message:'Cleanup could not be verified. Inspect the original session on the host, then Inspect again. Nothing will be retried.'});
    return item;
  }
  async inspect(id:string):Promise<LaunchInstance> {
    const {item}=this.lookup(id);
    if(item.cleanup&&!item.closed)return this.inspectCleanup(id);
    if(item.status==='reconciled'||item.status==='failed'||item.closed||this.config.mode==='mock')return item;
    let changes:Partial<LaunchInstance>;
    try{const pane=await this.verify(item);
      const eligible=classifyAgent({...pane,location:`${item.sessionName}:0.0`},[]).eligible;
      changes={status:pane.dead?'exited':eligible?'running':'starting',message:pane.dead?'Exited; inspect possible background effects before releasing the reservation.':eligible?`Running ${pane.command}; readiness still requires normal discovery and confirmation.`:`Needs attention: ${pane.command} is not yet an eligible coding CLI.`};
    }catch(e){changes={status:'uncertain',message:messageOf(e)};}
    // A recreation, cleanup or another inspection may have settled this record while tmux was being read.
    // Read the batch again too: a sibling's retirement must not be overwritten by this observation.
    const current=this.lookup(id);if(!isDeepStrictEqual(current.item,item))return current.item;
    this.update(current.batch,current.item,changes);return current.item;
  }
  async reconcile(id:string,value:unknown):Promise<LaunchInstance> {
    const b=terminalFields(value,['requestId','confirmInspected','note']);requestId(b.requestId);if(b.confirmInspected!==true)throw new AppError('CONFIRM_REQUIRED','Inspect the host, including possible prior and background effects.');
    const note=terminalText(b.note,1000);const {batch,item}=this.lookup(id);
    if(item.cleanup&&!item.closed)throw new AppError('LAUNCH_BUSY','Inspect the pending cleanup; reconciliation cannot discard its ownership.',409);
    const prior=item.humanDecision??item.backgroundDecision;
    if(prior){if(prior.requestId!==b.requestId||prior.note!==note)throw new AppError('LAUNCH_CHANGED','This instance was already reconciled.',409);return item;}
    if(item.status==='applying'||this.authority.busyFor(scopesFor(item.worktree)))throw new AppError('LAUNCH_BUSY','Wait for the in-flight operation to settle.',409);
    const delegated=backgroundAuthorization(),decision={requestId:b.requestId as string,note,at:new Date().toISOString()};
    this.update(batch,item,{status:'reconciled',message:`${decisionActor()} acknowledged possible prior effects. History retained; a new launch needs new consent.`,
      ...(delegated?.decision==='policy'?{backgroundDecision:{...decision,authorization:delegated}}:{humanDecision:decision})});return item;
  }
  async capture(id: string): Promise<{text: string}> {
    const {item} = this.lookup(id);
    if (item.closed) return {text: 'finishId' in item.closed?'This session was closed by Finish branch.':'recoveryId' in item.closed?'This missing session was replaced by a confirmed fresh launch. Its history is retained.':'This session was closed by cleanup. Its launch history is retained.'};
    if (this.config.mode === 'mock') return {text: `Simulated launch ${item.sessionName}; no host process.`};
    const pane = await this.verify(item);
    return {text: await terminalRunner(this.config)(['capture-pane', '-p', '-J', '-S', '-250', '-t', pane.identity.paneId])};
  }
  async target(id:string):Promise<AttachTarget> {
    const {item}=this.lookup(id);if(item.closed)throw new AppError('LAUNCH_CHANGED','finishId' in item.closed?'This session was closed by Finish branch.':'recoveryId' in item.closed?'This missing session was replaced by a fresh launch.':'This session was closed by cleanup.',409);
    if(item.cleanup)throw new AppError('LAUNCH_CHANGED','This session has a pending cleanup.',409);if(this.config.mode==='mock' && item.identity && item.sessionId)return {identity:item.identity,sessionId:item.sessionId,label:item.sessionName};
    const pane=await this.verify(item);return inspectAttach(this.config,pane.identity);
  }
}
