import { agentFor, agentRecords, attempt, bootGeneration, claimAttempt, coveredActivity, currentJournal, importAgentJournal, managedJournalRoot, newAgent, recoveryView, rememberConversation, savedConversation, saveAgent, stepAttempt, stopIntent, type ActivityBoundary, type AgentRecord } from './agent-records.ts';
import { foregroundCheckpoint, launchProcess, observePaneConversation, observedConversation, processGeneration, removedCodexCask, sameAdoptedProgram, savedTranscript } from './provider-checkpoint.ts';
import { inspectExternalPane } from './pane-adoption.ts';
import { conflictingWriters } from './codex-conversation.ts';
import { journalEntries, streamKey } from './observation-spool.mjs';
import { idOf } from './ids.ts';
import { resolveWorktree, sameWorktree } from './worktree.ts';
import { qualifiesForResume, resumeArguments } from '../core/policy.ts';
import { createHash, randomUUID } from 'node:crypto';
import { backgroundAuthorization, decisionActor } from './background/action-context.ts';
import { accessSync, closeSync, constants, existsSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { AgentRecovery, DeadSessionAction, FileReadDiagnostic, LaunchBatch, LaunchCleanupPreview, LaunchInstance, LaunchItem, LaunchPreview, LaunchProfile, PaneAdoptionPreview, RecoveryProfileChoices } from '../contracts/launches.ts';
import type { HookEvent, ManagedSession, WorktreeIdentity } from '../contracts/workflow.ts';
import type { PaneIdentity, SessionRegistration, Snapshot } from '../contracts/api.ts';
import { AppError, messageOf } from '../core/errors.ts';
import { requestId } from '../core/validation.ts';
import { terminalFields, terminalNumber, terminalText } from '../core/terminal-validation.ts';
import { classifyAgent } from '../core/workspaces.ts';
import { isDirectCodexProfile, isGlobalAIProfileLabel, usesCodexCodeModeHost } from '../core/policy.ts';
import { checkCodexFileRead } from './codex-file-read.ts';
import { backgroundProfileArgs, helperProfileArgs } from './global-ai/service.ts';
import { isTmuxAgentName, removedSessionName, resumableAfterStop, SESSION_NAME_LIMIT, TMUX_AGENT_NAME_HINT, uniqueSessionName } from '../core/session-names.ts';
import { CliDefaults } from './cli-defaults.ts';
import type { Config } from './config.ts';
import type { Store } from './store.ts';
import type { ProjectCatalog } from './projects.ts';
import type { InputAuthority } from './input-authority.ts';
import { scopesFor } from '../core/input-scope.ts';
import { backendPort, hookPort } from './backend-ports.ts';
import { terminalEnvironment, terminalRunner, tmuxLiteral } from './terminal-environment.ts';
import { inspectPane } from './adapters/tmux.ts';
import { inspectAttach, type AttachTarget } from './tmux-attach.ts';
import { launchCleanupHost, type LaunchCleanupHost } from './launch-cleanup-host.ts';
import { relaunchPane } from './relaunch-pane.ts';
import { foregroundPid, isCodexHelper, paneProcesses, paneShell } from './processes.ts';
import { noteLaunch, noting } from './attention/sources.ts';
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
/** An adoption records a future launch environment. Only a matching managed launch establishes the hook destination. */
export function recordedHookPort(item: LaunchInstance, record: AgentRecord | null): number | null {
  return !item.adopted && record?.launchId === item.id && record.environment && digest(record.environment) === item.environmentDigest
    ? hookPort(record.environment) : null;
}
/** Read-only navigation from a failed capture. A pending replacement owns its own cleanup. */
export function unavailableLaunchSnapshot(session: SessionRegistration, launches: LaunchInstance[], recoveries: AgentRecovery[]): Pick<Snapshot, 'launch' | 'error'> {
  const matches = launches.filter(i => !i.closed && i.worktree.root === session.repository && isDeepStrictEqual(i.identity, session.identity));
  if (matches.length !== 1) return {};
  const original = matches[0]!;
  const recovery = recoveries.find(r => r.launchId === original.id || r.pendingLaunchId === original.id);
  const target = recovery?.pendingLaunchId ? launches.find(i => i.id === recovery.pendingLaunchId && !i.closed && i.recreates?.launchId === recovery.launchId) : original;
  if (!target) return {};
  return { launch: { projectId: target.projectId, worktreeId: target.worktreeId, launchId: target.id },
    ...(recovery?.pendingLaunchId && recovery.code === 'replacement-exited' ? { error: recovery.detail } : {}) };
}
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
const RESUME_CONFIRMATION_MS = 90_000;
/** Recorded launches whose session may exist without being visible as running yet: their names stay reserved. */
const NAME_HELD = new Set(['applying','starting','exited','uncertain']);
// An unlinked adoption carries a disabled snapshot with the adoption ID, never a saved profile ID.
export function usesInstalledDefault(item:Pick<LaunchInstance,'id'|'profile'|'adopted'|'relaunch'>) {
  return !!item.relaunch?.installedDefault || (!!item.adopted && !item.profile.enabled && item.profile.id===item.id);
}
const codeModeHost = (executable: string) => join(dirname(executable), 'codex-code-mode-host');

const LAUNCH_REPLACEMENT = 'In Projects → Agents, use Launch agents… to preview and launch a working installation, then select the replacement for new work.';
function assertComponents(item: LaunchItem, label: string, next = LAUNCH_REPLACEMENT) {
  for (const path of [item.executable, ...(usesCodexCodeModeHost(item) ? [codeModeHost(item.executable)] : [])]) {
    try {
      if (!statSync(path).isFile()) throw new Error('Expected a regular file.');
      if (path === item.executable && realpathSync(path) !== path) throw new Error('The recorded path now points to another executable.');
      accessSync(path, constants.X_OK);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const reason = code === 'ENOENT' || code === 'ENOTDIR' ? 'File missing.' : code === 'EACCES' ? 'Execute access denied.' : messageOf(error);
      const component = path === item.executable ? 'executable' : 'code-mode helper';
      if(removedCodexCask(item.executable))
        throw new AppError('LAUNCH_COMPONENT',`${label} is missing its original Codex installation after a Homebrew update. Use Relaunch in Projects → Agents when the session is idle.`,409);
      throw new AppError('LAUNCH_COMPONENT', `${label} (${item.sessionName}) cannot use its ${component} at ${path}. ${reason} ${next}`, 409);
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
// Revalidate the exact saved observation before claiming a replacement and again before executing it.
type SavedSelection=NonNullable<ReturnType<typeof savedConversation>>;
type QualifiedAgent={item:LaunchInstance;proof:SavedSelection};
export interface RecoveryEvidence {
  /** Both methods require evidence from the exact foreground process. The activity boundary covers disabled or failed hooks. */
  current?(item:LaunchInstance,record:AgentRecord):Promise<{id:string;pid:string;start:string}|null>;
  activityBoundary?(item:LaunchInstance,record:AgentRecord):Promise<ActivityBoundary|null>;
  /** Whether the CLI saved a resumable transcript for the conversation. Mock mode reads no provider files unless a test supplies this. */
  saved?(provider:string,id:string,environment:Record<string,string>,cwd:string):boolean|null;
}
// Neither the Codex writer lock nor Claude's session registry identifies skipped turns. See TESTING.md.
const installedEvidence:RecoveryEvidence={};
interface DirectoryAdoption {
  id:string; directory:string; identity:PaneIdentity; adopted:{cliPid:string;start:string}; provider:'claude'|'codex';
  sessionId:string; windowId:string; sessionName:string; executable:string; conversationId:string|null; digest:string;
  worktree:WorktreeIdentity|null; boot:string|null;
}
const directoryResult = ({id,sessionId,directory}: DirectoryAdoption) => ({id,sessionId,directory});
export class LaunchService {
  readonly defaults: CliDefaults;
  assertUpgradeAvailable: (item: LaunchItem) => void = () => {};
  /** unverified: the owner accepts relaunching without a native idle report; observed work still blocks. */
  relaunchActivity?: (identity:PaneIdentity,provider:AgentRecord['provider'],tree:WorktreeIdentity,cliPid:string,hookPort:number|null,unverified:boolean)=>number;
  detachObservers?: (paneId:string)=>Promise<void>;
  private resumePreviews=new Map<string,string>();
  private automatic=new Map<string,Map<string,SavedSelection>>();
  private observationOffset=0;
  private captureOffset=0;
  private readonly starting=new Set<string>();
  private pass: Promise<void>|null=null;
  private pause=(ms:number)=>new Promise<void>(resolve=>setTimeout(resolve,ms));
  private readonly boot=bootGeneration();
  private fileReads = new Map<string, Promise<FileReadDiagnostic>>();
  private previews = new Map<string, LaunchPreview>();
  private adoptionPreviews = new Map<string, { preview: PaneAdoptionPreview; expires: number }>();
  private cleanupPreviews = new Map<string, { preview: LaunchCleanupPreview; evidence: string }>();
  readonly cleanupHost: LaunchCleanupHost;
  readonly evidence:RecoveryEvidence;
  readonly config: Config; readonly store: Store; readonly projects: ProjectCatalog; readonly authority: InputAuthority;
  readonly guard: (tree: WorktreeIdentity) => void;
  /** Wakes attention after a launch's uncertainty changed; the marker is written with the launch record. */
  attentionSignal: (() => void) | null = null;
  /** Session names live on the configured tmux server (none when no server runs). */
  readonly sessionNames: () => Promise<Set<string>>;
  constructor(config: Config, store: Store, projects: ProjectCatalog, authority: InputAuthority, guard: (tree: WorktreeIdentity) => void, sessionNames: () => Promise<Set<string>>, cleanupHost = launchCleanupHost(config), evidence:RecoveryEvidence=installedEvidence) {
    this.defaults = new CliDefaults(store.db, config.mode);
    this.evidence=evidence;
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
    try { this.defaults.resolve(executable, launchEnvironment()); }
    catch (error) { throw new AppError('PROFILE_EXECUTABLE', messageOf(error), 409); }
    const result:LaunchProfile={id:id??randomUUID(),revision:(before?.revision??0)+1,label,executable,args:b.args as string[],adapterHint:b.adapterHint as LaunchProfile['adapterHint'],enabled:b.enabled,purpose};
    // A Helper profile is always one Helper can launch, so its settings never silently drop an argument.
    if(purpose==='helper') try{helperProfileArgs(result);}catch(e){throw new AppError('PROFILE_ARGS',messageOf(e));}
    if(purpose==='background') try{backgroundProfileArgs(result);}catch(e){throw new AppError('PROFILE_ARGS',messageOf(e));}
    this.store.db.prepare('INSERT INTO launch_profiles(id,value) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value').run(result.id,JSON.stringify(result));return result;
  }
  batches(): LaunchBatch[] {return this.store.launchBatches();}
  assertDispatchComponents(recipient: SessionRegistration): void {
    if (this.config.mode === 'mock' || recipient.agentType !== 'codex') return;
    for (const batch of this.batches()) {
      const item = batch.items.find(i => !i.closed && isDeepStrictEqual(i.identity, recipient.identity));
      // The running agent lost its installation: restarting it in place is the direct fix.
      if (item) { assertComponents(item, recipient.label, 'Once the session is idle, use Relaunch in Agents → CLI installations or Projects → Agents. If Relaunch is not offered, use Launch agents… in Projects → Agents to launch a working installation, then select the replacement for new work.'); return; }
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
  private assertAdoptionAllowed(tree: WorktreeIdentity|null, identity: PaneIdentity) {
    this.enabled();
    if (backgroundAuthorization()) throw new AppError('OWNER_REQUIRED','Only the owner can manage an external pane.',403);
    this.authority.assertAutomated(scopesFor(tree));
    if(tree)this.assertAvailable(tree);
    if (this.directoryAdoptions().some(r=>isDeepStrictEqual(r.identity,identity)) || this.batches().some(b => b.items.some(i => !i.closed && isDeepStrictEqual(i.identity,identity))))
      throw new AppError('ALREADY_MANAGED','AltCLI already has a management record for this pane.',409);
  }

  /** Match only saved workspace argv that can resume one exact conversation on this executable. */
  private recoveryProfiles(projectId:string,provider:'codex'|'claude',executable:string,id:string):RecoveryProfileChoices|undefined {
    if(!this.directProvider(executable,{adapterHint:provider}))return;
    const env=launchEnvironment();
    const profiles=this.profiles().filter(p=>{
      if(!p.enabled || p.purpose!=='agent' || p.adapterHint!==provider || !resumeArguments(p,id))return false;
      try{return this.defaults.resolve(p.executable,env).realpath===executable;}catch{return false;}
    });
    if(!profiles.length || (provider==='claude' && profiles.length!==1))return;
    if(profiles.length===1)return {profiles,preferredId:profiles[0]!.id};
    const settings=this.store.projects().find(p=>p.id===projectId)?.settings;
    const defaults=settings?.confirmation==='confirmed' ? settings.launchDefaults : [];
    const preferred=profiles.filter(p=>defaults.some(d=>d.profileId===p.id));
    return {profiles,preferredId:preferred.length===1?preferred[0]!.id:null};
  }
  private selectedProfile(choices:RecoveryProfileChoices|undefined,profileId?:string) {
    const selected=choices?.profiles.find(p=>p.id===(profileId??choices.preferredId));
    if(profileId && !selected)throw new AppError('PROFILE_CHANGED','The matching launch profiles changed. Choose a profile again.',409);
    return selected;
  }
  private async inspectAdoption(id: string, projectId: string, worktreeId: string, identity: PaneIdentity, cliPid: string, profileId?:string) {
    const tree = await this.projects.launchWorktree(projectId,worktreeId);
    const worktree = tree.identity!;
    this.assertAdoptionAllowed(worktree,identity);
    if (this.config.mode !== 'tmux') throw new AppError('NO_TMUX','Managing an existing pane requires a tmux host.',409);
    const host = await inspectExternalPane(terminalRunner(this.config),identity,cliPid,worktree.root);
    const { provider, program, sessionName, sessionId, windowId } = host;
    const environment = launchEnvironment();
    const nameClaimed=agentRecords(this.store.db).some(r=>r.intent==='running' && r.sessionName===sessionName);
    const choices=!nameClaimed && host.singlePane && isTmuxAgentName(sessionName)
      ? this.recoveryProfiles(projectId,provider,program.executable,id) : undefined;
    const recoveryProfile=this.selectedProfile(choices,profileId)??null;
    const profile = recoveryProfile ?? {id,revision:1,label:sessionName,adapterHint:provider,executable:program.executable,args:[],enabled:false,purpose:'agent' as const};
    const at = new Date().toISOString();
    const item: LaunchInstance = {id,agentId:id,generation:1,adopted:{cliPid,start:program.start},projectId,worktreeId,worktree,
      workspaceId:this.workspaceFor(projectId,worktreeId,worktree),commonDir:this.projects.record(projectId).commonDir,branch:tree.branch,
      head:tree.head!,role:'workspace-agent',profile,executable:program.executable,sessionName,environmentDigest:digest(environment),
      identity,sessionId,windowId,placeholder:null,status:'running',phase:'observed',updatedAt:at,message:'Managing the existing foreground CLI.'};
    const record = newAgent(item,at)!;
    Object.assign(record,{environment,boot:this.boot,endpoint:this.config.tmuxSocket??'default',cliStart:program.start,
      serverStart:await processGeneration(identity.serverPid)??undefined,status:'reused',code:'live',nameSource:'verified-live'});
    const observed=await this.adoptedSelection(item,record,sessionName,host.singlePane);
    const { conversationId, canResumeLastConversation: recoveryReady }=observed;
    const preview: PaneAdoptionPreview = {requestId:id,projectId,worktreeId,identity,cliPid,sessionName,checkout:worktree.root,provider,
      conversationId,recoveryProfile,recoveryReady,...(choices && choices.profiles.length>1?{profileChoices:choices}:{}),
      digest:digest([id,projectId,worktreeId,worktree,item.workspaceId,tree.branch,tree.head,
        sessionId,windowId,sessionName,identity,program,record.serverStart,record.boot,item.environmentDigest,conversationId,recoveryReady,recoveryProfile,choices])};
    return {preview,record:observed,item};
  }

  directoryAdoptions(): DirectoryAdoption[] {
    return (this.store.db.prepare('SELECT value FROM directory_adoptions').all() as {value:string}[]).map(row=>JSON.parse(row.value));
  }
  private async inspectDirectoryAdoption(id:string,directory:string,identity:PaneIdentity,cliPid:string) {
    this.enabled();
    if(this.config.mode!=='tmux')throw new AppError('NO_TMUX','Managing an existing pane requires a tmux host.',409);
    const host=await inspectExternalPane(terminalRunner(this.config),identity,cliPid,directory);
    const worktree=await resolveWorktree(directory);
    this.assertAdoptionAllowed(worktree,identity);
    const item={id,directory,identity,adopted:{cliPid,start:host.program.start},provider:host.provider,sessionId:host.sessionId,
      windowId:host.windowId,sessionName:host.sessionName,executable:host.program.executable,boot:this.boot,worktree};
    const observed=await observePaneConversation(item,directory,item.provider,launchEnvironment(),host.program,null);
    const conversationId=typeof observed==='string'?observed:null;
    const record:DirectoryAdoption={...item,conversationId,digest:digest([item,conversationId])};
    const preview:PaneAdoptionPreview={requestId:id,projectId:null,worktreeId:null,identity,cliPid,provider:item.provider,
      sessionName:item.sessionName,checkout:directory,conversationId,recoveryProfile:null,recoveryReady:false,digest:record.digest};
    return {preview,record};
  }
  private async verifyDirectoryPane(record:DirectoryAdoption) {
    const host=await inspectExternalPane(terminalRunner(this.config),record.identity,record.adopted.cliPid,record.directory,false);
    if(record.boot!==this.boot || !sameAdoptedProgram(record,host.program) ||
      host.sessionId!==record.sessionId || host.windowId!==record.windowId ||
      !this.directoryAdoptions().some(current=>current.id===record.id))
      throw new AppError('TARGET_CHANGED','The managed pane or foreground CLI changed. Recheck the directory.',409);
  }
  async previewPaneAdoption(value: unknown) {
    const b=terminalFields(value,['projectId','worktreeId','directory','identity','cliPid','profileId']);
    const fields=terminalFields(b.identity,['paneId','panePid','serverPid','serverStarted','socketPath']);
    const identity:PaneIdentity={paneId:terminalText(fields.paneId),panePid:terminalText(fields.panePid),serverPid:terminalText(fields.serverPid),
      serverStarted:terminalText(fields.serverStarted),socketPath:terminalText(fields.socketPath,4096)};
    if(b.directory!==undefined && (b.projectId!==undefined || b.worktreeId!==undefined || b.profileId!==undefined))throw new AppError('INVALID_SCOPE','Choose one pane directory or checkout.');
    const {preview}=b.directory===undefined
      ? await this.inspectAdoption(randomUUID(),terminalText(b.projectId),terminalText(b.worktreeId),identity,terminalText(b.cliPid),b.profileId===undefined?undefined:requestId(b.profileId))
      : await this.inspectDirectoryAdoption(randomUUID(),terminalText(b.directory,4096),identity,terminalText(b.cliPid));
    for(const [id,p] of this.adoptionPreviews)if(p.expires<=Date.now())this.adoptionPreviews.delete(id);
    if(this.adoptionPreviews.size>=64)throw new AppError('LAUNCH_PREVIEW_LIMIT','Too many open previews. Try again in two minutes.',409);
    this.adoptionPreviews.set(preview.requestId,{preview,expires:Date.now()+120000});
    return preview;
  }

  async confirmPaneAdoption(value: unknown) {
    this.enabled();
    if(backgroundAuthorization())throw new AppError('OWNER_REQUIRED','Only the owner can manage an external pane.',403);
    const b=terminalFields(value,['requestId','digest','confirm']);
    const id=requestId(b.requestId), hash=terminalText(b.digest);
    if(b.confirm!==true)throw new AppError('CONFIRM_REQUIRED','Confirm the displayed pane before managing it.');
    const previous=()=>this.batches().find(batch=>batch.requestId===id && batch.previewDigest===hash && batch.items[0]?.adopted)?.items[0];
    const done=previous();if(done)return done;
    const directory=this.directoryAdoptions().find(r=>r.id===id && r.digest===hash);if(directory)return directoryResult(directory);
    const saved=this.adoptionPreviews.get(id);
    if(!saved || saved.expires<=Date.now() || saved.preview.digest!==hash)throw new AppError('PREVIEW_CHANGED','Preview this pane again.',409);
    const {projectId,worktreeId,identity,cliPid}=saved.preview;
    if(projectId===null || worktreeId===null){
      const {record}=await this.inspectDirectoryAdoption(id,saved.preview.checkout,identity,cliPid);
      if(record.digest!==hash || saved.expires<=Date.now() || !await launchProcess(record))throw new AppError('TARGET_CHANGED','The directory or CLI changed. Preview again.',409);
      return this.store.db.transaction(()=>{
        const existing=this.directoryAdoptions().find(r=>r.id===id && r.digest===hash);
        if(existing)return directoryResult(existing);
        this.assertAdoptionAllowed(record.worktree,identity);
        this.store.db.prepare('INSERT INTO directory_adoptions(id,value) VALUES(?,?)').run(id,JSON.stringify(record));
        this.adoptionPreviews.delete(id);return directoryResult(record);
      }).immediate();
    }
    if(saved.preview.profileChoices && !saved.preview.recoveryProfile)throw new AppError('PROFILE_REQUIRED','Choose a matching launch profile before adding this agent.',409);
    const {preview,item,record}=await this.inspectAdoption(id,projectId,worktreeId,identity,cliPid,saved.preview.recoveryProfile?.id);
    if(preview.digest!==hash || saved.expires<=Date.now())throw new AppError('TARGET_CHANGED','The pane, conversation or recovery profile changed. Preview it again.',409);
    const currentTree=await this.projects.launchWorktree(projectId,worktreeId);
    const live=await inspectExternalPane(terminalRunner(this.config),identity,cliPid,item.worktree.root);
    if(!sameWorktree(currentTree.identity,item.worktree) || currentTree.head!==item.head || currentTree.branch!==item.branch ||
      live.program.start!==item.adopted!.start || live.program.executable!==item.executable || live.sessionId!==item.sessionId ||
      live.windowId!==item.windowId || live.sessionName!==item.sessionName || (preview.recoveryProfile && !live.singlePane))
      throw new AppError('TARGET_CHANGED','The selected checkout or CLI changed. Preview it again.',409);
    return this.store.db.transaction(()=>{
      const existing=previous();if(existing)return existing;
      this.assertAdoptionAllowed(item.worktree,identity);
      if(preview.recoveryProfile && (!this.profiles().some(p=>isDeepStrictEqual(p,preview.recoveryProfile)) || this.defaults.resolve(preview.recoveryProfile.executable,launchEnvironment()).realpath !== item.executable))throw new AppError('PROFILE_CHANGED','Preview the current recovery profile again.',409);
      this.projects.persist(projectId);
      this.save({requestId:id,previewDigest:hash,createdAt:item.updatedAt,items:[item]});
      saveAgent(this.store.db,record);
      this.adoptionPreviews.delete(id);
      return item;
    }).immediate();
  }

  stopManagingPane(id:string,value:unknown) {
    this.enabled();
    if(backgroundAuthorization())throw new AppError('OWNER_REQUIRED','Only the owner can stop managing a pane.',403);
    if(terminalFields(value,['confirm']).confirm!==true)throw new AppError('CONFIRM_REQUIRED','Confirm stopping management of this pane.');
    return this.store.db.transaction(()=>{
      const directory=this.directoryAdoptions().find(record=>record.id===requestId(id));
      if(directory){
        this.authority.assertAutomated(scopesFor(directory.worktree));
        if(directory.worktree)this.assertAvailable(directory.worktree);
        this.store.db.prepare('DELETE FROM directory_adoptions WHERE id=?').run(id);
        return directoryResult(directory);
      }
      const {batch,item}=this.lookup(requestId(id));
      if(item.adopted && item.closed && 'unmanageId' in item.closed)return item;
      const record=agentFor(this.store.db,item);
      if(!item.adopted || item.closed || !record || record.pendingLaunchId)throw new AppError('TARGET_CHANGED','This pane is no longer an active adoption.',409);
      this.assertAvailable(item.worktree);this.authority.assertAutomated(scopesFor(item.worktree));
      const at=new Date().toISOString();
      stopIntent(record,'unmanage',id,at);saveAgent(this.store.db,record);
      this.update(batch,item,{closed:{unmanageId:id,at},message:'Management ended. The external pane was left open.'});
      return item;
    }).immediate();
  }

  private save(batch:LaunchBatch) {this.store.db.prepare('INSERT INTO launches(id,value) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value').run(batch.requestId,JSON.stringify(batch));
    for(const item of batch.items) noting(()=>noteLaunch(this.store.db,item),this.attentionSignal);}
  private lookup(id:string): {batch:LaunchBatch;item:LaunchInstance} {for(const batch of this.batches()){const item=batch.items.find(i=>i.id===id);if(item)return {batch,item};}throw new AppError('LAUNCH_CHANGED','Launch instance is unavailable.',409);}
  private update(batch:LaunchBatch,item:LaunchInstance,changes:Partial<LaunchInstance>) {
    this.store.db.transaction(()=>{
      const current=this.lookup(item.id);
      Object.assign(current.item,changes,{updatedAt:new Date().toISOString()});
      Object.assign(item,current.item);
      this.save(current.batch);
      const settled=current.batch.items.filter(i=>i.worktree.indexPath===item.worktree.indexPath).every(i=>i.closed ||
        (SETTLED.has(i.status) && !this.waitingForHandshake(i) && !(i.cleanup?.restore && agentFor(this.store.db,i)?.attemptStep==='cleanup-done')));
      if(settled)this.store.db.prepare('DELETE FROM launch_reservations WHERE index_path=? AND launch_id=?').run(item.worktree.indexPath,batch.requestId);
    }).immediate();
  }
  recoveryViews(launches=this.batches().flatMap(b=>b.items)) {
    const items=new Map(launches.map(i=>[i.id,i]));
    // A settled launch that never recorded a session is reported by its launch status, not as an expected agent.
    const ended=(record:AgentRecord)=>{const item=items.get(record.launchId);return !record.pendingLaunchId&&!!item&&!item.sessionId&&SETTLED.has(item.status);};
    return agentRecords(this.store.db).filter(record=>!ended(record)).map(record=>({...recoveryView(record),stateDigest:digest(record)}));
  }
  onRestoredActivity?: (item:LaunchInstance,state:NonNullable<AgentRecord['lastActivity']>['state'],at:string,detail:string,busy:boolean)=>void;
  onRestoredBoundaryLost?:(item:LaunchInstance)=>void;
  onCoverageLoss?: (item:LaunchInstance,detail:string)=>void;
  importObservations(paneId?:string,limit=Infinity) {
    const items=this.batches().flatMap(b=>b.items).filter(i=>!i.closed&&i.identity&&(!paneId||i.identity.paneId===paneId));
    const start=Number.isFinite(limit)?this.observationOffset:0;
    const count=Math.min(limit,items.length);
    for(let n=0;n<count;n++){
      const item=items[(start+n)%items.length]!;
      const loss=importAgentJournal(this.store.db,item);
      if(loss)this.onCoverageLoss?.(item,loss);
    }
    if(Number.isFinite(limit)&&items.length)this.observationOffset=(start+count)%items.length;
  }
  /** A periodic sweep observes claimed handshakes. Only startup or an explicit pass can initiate recovery. */
  async observePending(startup=false) {
    this.importObservations(undefined,startup?Infinity:32);
    const records=agentRecords(this.store.db);
    for(const record of records)if(record.pendingLaunchId)await this.checkHandshake(record.pendingLaunchId);
    if(startup||this.config.mode!=='tmux')return;
    // Providers may publish their first ID after launch returns. A bounded, rotating sweep also catches quiet switches.
    const candidates=records.filter(r=>r.intent==='running'&&!r.pendingLaunchId&&(r.status==='checking'||r.status==='reused'||r.status==='restored'||r.code==='unbound'||
      (r.code==='external-changed' && removedCodexCask(this.lookup(r.launchId).item.executable))));
    for(let n=0;n<Math.min(4,candidates.length);n++){
      const record=candidates[(this.captureOffset+n)%candidates.length]!;
      await this.captureLiveConversation(this.lookup(record.launchId).item,record);
    }
    if(candidates.length)this.captureOffset=(this.captureOffset+4)%candidates.length;
  }
  private async adoptedSelection(item:LaunchInstance,record:AgentRecord,name:string,singlePane:boolean) {
    const removed=removedCodexCask(item.executable);
    const proof=removed?null:await foregroundCheckpoint(item,record);
    const selected=proof?.id ?? await observedConversation(item,record,{pid:item.adopted!.cliPid,start:item.adopted!.start},removed?'confirmation':'observation');
    const sameConversation=removed && typeof selected==='string' && selected===record.conversationId;
    const profile=this.profiles().find(p=>p.id===item.profile.id);
    const ready=!!(proof && singlePane && isTmuxAgentName(name) && isDeepStrictEqual(profile,item.profile) && item.profile.enabled &&
      savedTranscript(record.provider,proof.id,record.environment!,item.worktree.root)===true);
    const next={...record,status:'reused' as const,code:'live',canResumeLastConversation:ready,
      detail:sameConversation?'Homebrew removed the old Codex installation. The original process is still running. Relaunch when idle to use the current installation.':
        removed?'Homebrew removed the old Codex installation. Inspect this pane because the original conversation could not be verified.':
        ready?'Recovery ready.':'Managing the live pane. Reboot recovery is unverified.'};
    next.conversation=proof||sameConversation?'verified':selected===conflictingWriters?'ambiguous':'unknown';
    const at=new Date().toISOString();
    if(!removed && typeof selected==='string' && selected!==record.conversationId)rememberConversation(next,selected,at);
    next.canResumeLastConversation=ready;
    if(name!==record.sessionName){next.sessionName=name;next.nameAt=at;next.nameSource='verified-live';}
    return next;
  }
  private async refreshAdoptedSelection(item:LaunchInstance,record:AgentRecord) {
    const host=await inspectExternalPane(terminalRunner(this.config),item.identity!,item.adopted!.cliPid,item.worktree.root,false);
    if(!sameAdoptedProgram(item,host.program) ||
      host.sessionId!==item.sessionId || host.windowId!==item.windowId)throw new AppError('TARGET_CHANGED','The adopted CLI instance changed.',409);
    const next=await this.adoptedSelection(item,record,host.sessionName,host.singlePane);
    const repair=item.status==='uncertain' && removedCodexCask(item.executable) && next.conversation==='verified' &&
      !record.pendingLaunchId && !host.pane.inMode && !host.pane.synchronized;
    if(!repair && isDeepStrictEqual(next,record))return;
    await this.verify(item);
    const current=this.lookup(item.id);
    if(!isDeepStrictEqual(current.item,item)||!isDeepStrictEqual(agentFor(this.store.db,item),record))return;
    if(repair)this.update(current.batch,current.item,{status:'running',message:'Managing the original Codex process after a Homebrew upgrade.'});
    saveAgent(this.store.db,next);
  }
  private async captureLiveConversation(item:LaunchInstance,record:AgentRecord) {
    if(item.closed||item.cleanup||item.phase!=='observed'||!record.environment||record.pendingLaunchId||record.intent!=='running')return;
    try {
      if(item.adopted){await this.refreshAdoptedSelection(item,record);return;}
      const foreground=await launchProcess(item);
      if(!foreground||record.cliStart && record.cliStart!==foreground.start)return;
      const observed=await observedConversation(item,record,foreground);
      if(observed===null || observed===conflictingWriters&&record.canResumeLastConversation===false ||
        typeof observed==='string'&&savedConversation(record)?.id===observed)return;
      const pane=await this.verify(item);
      if(pane.dead||classifyAgent({...pane,location:''},[]).kind!==record.provider||
        !isDeepStrictEqual(this.lookup(item.id).item,item)||!isDeepStrictEqual(agentFor(this.store.db,item),record))return;
      if(observed===conflictingWriters){
        record.canResumeLastConversation=false;record.conversation='ambiguous';
      }else{
        rememberConversation(record,observed,new Date().toISOString());record.conversation='unknown';
      }
      record.cliStart??=foreground.start;saveAgent(this.store.db,record);
    }catch(error){
      if(!item.adopted || !(error instanceof AppError) || error.code!=='TARGET_CHANGED')return;
      if(isDeepStrictEqual(agentFor(this.store.db,item),record)){
        Object.assign(record,{status:'needs-inspection',code:'external-changed',conversation:'unknown',canResumeLastConversation:false,
          detail:'The adopted CLI or its checkout changed. Stop managing the previous instance before selecting a new one.'});
        saveAgent(this.store.db,record);
      }
    }
  }
  /** Recheck recorded generations even for a surviving worker reporting directly to this backend. */
  async verifyRestartWriter(session: ManagedSession) {
    const matches = this.batches().flatMap(b => b.items).filter(i => !i.closed && isDeepStrictEqual(i.identity, session.identity));
    if (!matches.length) return;
    const item = matches[0]!;
    const record = agentFor(this.store.db, item);
    if (matches.length !== 1 || item.phase !== 'observed' || item.status !== 'running' || item.cleanup ||
        !record || record.intent !== 'running' || record.pendingLaunchId || record.launchId !== item.id ||
        record.provider !== session.agentType || record.generation !== item.generation || !sameWorktree(item.worktree, session.worktree) ||
        !this.boot || record.boot !== this.boot || record.endpoint !== (this.config.tmuxSocket ?? 'default') ||
        !record.serverStart || record.serverStart !== await processGeneration(session.identity.serverPid))
      throw new AppError('OFFLINE_ACTIVITY', `The original launch or tmux server for ${session.label} cannot be verified. Inspect this checkout.`, 409);
    const pane = await this.verify(item).catch(() => null);
    const foreground = pane && !pane.dead && await launchProcess(item);
    if (!foreground || foreground.pid !== session.cliPid || foreground.start !== record.cliStart)
      throw new AppError('OFFLINE_ACTIVITY', `The original foreground process for ${session.label} cannot be verified. Inspect this pane.`, 409);
    if (item.adopted) return item;
    this.importObservations(session.identity.paneId);
    const key = streamKey(item.id, item.identity, item.sessionId, item.windowId);
    if (!key) throw new AppError('OFFLINE_ACTIVITY', `Cannot identify ${session.label}’s hook journal. Inspect this pane.`, 409);
    const cursor = this.store.db.prepare('SELECT gap FROM hook_spool_cursors WHERE stream=?').get(key) as {gap:string|null}|undefined;
    if (cursor?.gap) throw new AppError('OFFLINE_ACTIVITY', `${session.label} has a gap in its hook journal. ${cursor.gap}. Inspect this pane.`, 409);
    return item;
  }
  /** A journal can invalidate a direct report or provider proof, never supply one. */
  assertRestartJournal(session: ManagedSession, item: LaunchInstance, seq: number | undefined, completion?: HookEvent) {
    const record = agentFor(this.store.db, item);
    const journal = record?.intent === 'running' && !record.pendingLaunchId && record.generation === item.generation
      ? currentJournal(this.store.db, item, record) : null;
    // Live reports can arrive without a spool hint. Any available journal must still agree.
    if (journal === undefined && completion && !completion.spool) return;
    const saved = journal?.saved;
    // Non-turn callbacks can advance the cursor without changing the last native observation.
    if (!saved || (seq !== undefined && saved.seq !== seq) || saved.origin?.pid !== session.cliPid || !['idle', 'ready'].includes(saved.state) ||
        (completion && ((completion.spool && completion.spool.key !== journal.key) || saved.state !== 'idle' ||
          saved.session !== completion.sessionId || saved.turn !== completion.sourceTurnId ||
          saved.startedAt !== completion.startedAt || saved.completionSequence !== (completion.completionSequence ?? 0))))
      throw new AppError('OFFLINE_ACTIVITY', `${session.label}’s hook journal changed or is incomplete. Inspect its current turn. The run still owns this checkout.`, 409);
  }
  /** Only an independent provider boundary can establish activity for a quiet agent. */
  async recoveryActivity(session: ManagedSession, completion: HookEvent | undefined, item: LaunchInstance | undefined) {
    if (!item) return { blocker: 'There is no launch journal for this pane.' };
    if (item.adopted) return { blocker: 'This adopted agent has no launch journal covering the outage.' };
    const record = agentFor(this.store.db, item);
    if (!record?.cliStart || !record.journalRoot || record.intent !== 'running' || record.pendingLaunchId ||
        record.launchId !== item.id || !isDeepStrictEqual(item.identity, session.identity))
      return { blocker: 'The original process or hook journal is unavailable.' };
    const port = backendPort(), target = recordedHookPort(item, record);
    if (port && target && port !== target) return { blocker: `Its hooks report to port ${target}. This server on port ${port} requires direct reports.` };
    const key = streamKey(item.id, item.identity, item.sessionId, item.windowId);
    if (!key || !this.store.db.prepare('SELECT 1 FROM hook_spool_cursors WHERE stream=?').get(key))
      return { blocker: 'No hook journal was recorded. Check that the hooks are enabled.' };
    if (!this.evidence.activityBoundary) return { blocker: record.provider === 'codex'
      ? 'The Codex thread lock cannot verify turns missed by the hooks.'
      : 'The Claude Code session registry cannot verify turns missed by the hooks.' };
    const boundary = await this.evidence.activityBoundary(item, record).catch(() => null);
    if (!boundary || boundary.pid !== session.cliPid || digest(record) !== digest(agentFor(this.store.db, item)) ||
        !isDeepStrictEqual(item, this.lookup(item.id).item)) return null;
    const native = coveredActivity(this.store.db, item, record, boundary, true);
    if (!native || (native.state !== 'idle' && native.state !== 'ready')) return null;
    if (completion && (completion.spool?.key !== key || completion.spool.seq !== native.seq ||
        (completion.completionSequence ?? 0) !== native.completionSequence))
      return { blocker: 'The journal does not match the saved completion receipt.' };
    return native;
  }
  private restoreActivity(item:LaunchInstance,record:AgentRecord,boundary:ActivityBoundary) {
    const snapshot=coveredActivity(this.store.db,item,record,boundary);
    // A readiness acknowledgement can change the badge without changing the native report.
    if(snapshot)this.onRestoredActivity?.(item,snapshot.state,snapshot.at,snapshot.detail,
      boundary.state==='working'||snapshot.background==='active');
  }
  /** Read-side catch-up never initiates recovery effects. A changed or unavailable boundary drops the restored badge. */
  async refreshDisplay(identities:SessionRegistration['identity'][]) {
    if(!this.evidence.activityBoundary)return;
    for(const batch of this.batches())for(const item of batch.items){
      if(item.closed||item.phase!=='observed'||!identities.some(i=>isDeepStrictEqual(i,item.identity)))continue;
      this.onRestoredBoundaryLost?.(item);
      const loss=importAgentJournal(this.store.db,item);
      if(loss)this.onCoverageLoss?.(item,loss);
      const record=agentFor(this.store.db,item);
      if(!record||record.intent!=='running'||record.pendingLaunchId)continue;
      const boundary=await this.evidence.activityBoundary(item,record).catch(()=>null);
      if(!boundary||digest(record)!==digest(agentFor(this.store.db,item)))continue;
      this.restoreActivity(item,record,boundary);
    }
  }
  runRecovery() {
    this.pass??=this.recover().finally(()=>{this.pass=null;});
    return this.pass;
  }
  private async recover() {
    for(const batch of this.batches())for(const item of batch.items)if(item.cleanup?.restore && item.cleanup.status!=='done'&&!item.closed)await this.inspectCleanup(item.id);
    await this.observePending(true);
    if(this.config.mode==='mock' && this.evidence===installedEvidence)return;
    const qualified=new Map<string,QualifiedAgent[]>();
    let endpoint=true;try{await this.sessionNames();}catch{endpoint=false;}
    for(const before of agentRecords(this.store.db)){
      if(before.intent==='stopped'||before.pendingLaunchId)continue;
      const {batch:owner,item}=this.lookup(before.launchId);
      // A launch that never recorded a session left nothing to reuse, remove or replace; its launch status owns that outcome.
      if(item.closed||!item.sessionId||this.repairEndedCheckout(item,owner.createdAt)||before.code==='conflict')continue;
      if(before.attemptStep==='replacement-reconciled'||before.code==='replacement-reconciled')continue;
      const baseDigest=digest(before);
      let currentId:string|undefined,observedId:Awaited<ReturnType<typeof observedConversation>>=null,serverStart:string|null=null,cliStart:string|undefined;
      let code='identity-unverified', detail='The original launch identity is unavailable.', liveName:string|undefined, lastExit=before.lastExit;
      let status:AgentRecord['status']='needs-inspection';
      const identity=item.identity;
      if(!endpoint){code='endpoint-unreadable';detail='The configured tmux endpoint could not be inspected.';}
      else if(identity&&item.sessionId)try{
        const panes=await this.cleanupHost.sessionPanes(item.sessionId);
        const pane=panes?.find(p=>p.marker===(item.adopted?'':item.id)&&p.sessionId===item.sessionId&&p.socketPath===identity.socketPath&&p.serverPid===identity.serverPid&&p.serverStarted===identity.serverStarted&&p.windowId===item.windowId&&p.paneId===identity.paneId);
        if(pane&&pane.panePid===identity.panePid&&(item.adopted || panes?.length===1)&&!pane.linked){
          liveName=pane.sessionName;
          if(pane.dead){
            code='generation-unverifiable';detail='tmux cannot prove which execution exited. Inspect the retained pane before cleanup.';lastExit=pane.exit??null;
            if(this.config.autoRecovery&&this.config.inputEnabled&&this.config.launchEnabled&&before.executionGeneration&&this.cleanupHost.executionGeneration){
              const observed=await this.cleanupHost.executionGeneration(item);
              if(isDeepStrictEqual(observed,before.executionGeneration)){
                const preview=await this.previewCleanup(item.id,true,observed!);
                const removed=await this.confirmCleanup(item.id,{requestId:preview.requestId,digest:preview.digest,confirmInspected:true,restore:true},observed!);
                if(removed.cleanup?.status==='done')await this.restoreAfterRemoval(removed);
                continue;
              }
              if(observed){code='execution-changed';detail='The retained pane belongs to a different execution.';}
            }
          }else if(pane.cwd===item.worktree.root&&classifyAgent({...pane,identity,inMode:false,synchronized:false,location:''},[]).kind===before.provider){
            if(item.adopted){await this.refreshAdoptedSelection(item,before);continue;}
            const processIdentity=await launchProcess(item);
            if(!processIdentity || before.cliStart && before.cliStart!==processIdentity.start)throw new AppError('PROCESS_CHANGED','The foreground process generation could not be verified.',409);
            cliStart=processIdentity.start;serverStart=before.serverStart??await processGeneration(identity.serverPid);
            if(!before.environment){
              const env=launchEnvironment();if(digest(env)===item.environmentDigest)before.environment=env;
            }
            currentId=(await this.currentConversation(item,before))?.id;
            if(!currentId&&item.phase==='observed'){
              const id=await observedConversation(item,before,processIdentity);
              if(id){
                if((await this.verify(item)).dead)throw new AppError('PROCESS_CHANGED','The original agent exited during inspection.',409);
                observedId=id;
              }
            }
            status='reused';code='live';detail='Original agent is running. Offline hook coverage is unverified.';
            if(!currentId&&!observedId&&!before.history.length)detail='Original agent is running. No conversation ID could be established.';
          }else{code='target-changed';detail='The command or checkout changed. Inspect this pane.';}
        }else if(await this.missing(item)){
          code=this.config.autoRecovery&&this.config.inputEnabled&&this.config.launchEnabled?'selection-unavailable':'recovery-disabled';
          detail=code==='selection-unavailable'?'No unambiguous saved conversation is available for automatic resume. Inspect the saved history.':'Automatic recovery is disabled on this host.';
          try{
            this.authority.assertAutomated(scopesFor(item.worktree));this.assertAvailable(item.worktree,item);
            if(code==='selection-unavailable'){
              const proof=savedConversation(before);
              if(proof){
                const group=qualified.get(item.worktree.indexPath)??[];
                group.push({item,proof});qualified.set(item.worktree.indexPath,group);
                continue;
              }
            }
          }catch(e){code=e instanceof AppError?e.code:'recovery-blocked';detail=messageOf(e);}
        }else{code='target-changed';detail='The original session is unverified or its pane layout changed.';}
      }catch(e){code=e instanceof AppError?e.code:'endpoint-unreadable';detail=e instanceof AppError?e.message:'The original session could not be inspected.';}
      const current=agentFor(this.store.db,item);
      if(!current||digest(current)!==baseDigest)continue;
      if(current.code==='observation-gap'&&code==='selection-unavailable'){code=current.code;detail=current.detail;}
      // Preserve a legacy record's selection status when updating its display after session loss.
      current.canResumeLastConversation??=!!savedConversation(current);
      Object.assign(current,{status,code,detail,lastExit});
      if(item.adopted && (code==='TARGET_CHANGED' || code==='target-changed'))current.canResumeLastConversation=false;
      if(liveName){current.sessionName=liveName;current.nameAt=new Date().toISOString();current.nameSource='verified-live';}
      const id=currentId??observedId;
      if(id===conflictingWriters)current.canResumeLastConversation=false;
      if(typeof id==='string'&&(currentId||!current.canResumeLastConversation||id!==current.conversationId||!current.history.some(h=>h.id===id))){
        rememberConversation(current,id,new Date().toISOString());
      }
      current.conversation=currentId?'verified':id===conflictingWriters||current.history.length>1||!id&&current.conversation==='ambiguous'?'ambiguous':'unknown';
      if(status==='reused' && this.evidence.activityBoundary){
        const boundary=await this.evidence.activityBoundary(item,current);
        if(digest(agentFor(this.store.db,item))!==baseDigest)continue;
        if(boundary)this.restoreActivity(item,current,boundary);
      }
      if(status==='reused'){
        current.cliStart??=cliStart;if(serverStart)current.serverStart??=serverStart;
        current.boot??=this.boot;current.endpoint??=this.config.tmuxSocket??'default';
        current.environment??=before.environment;
      }
      if(digest(agentFor(this.store.db,item))===baseDigest){
        saveAgent(this.store.db,current);noting(()=>noteLaunch(this.store.db,item),this.attentionSignal);
      }
    }
    for(const group of qualified.values())for(let offset=0;offset<group.length;offset+=6){
      const chunk=group.slice(offset,offset+6);
      await this.waitForRecoveryRoom(chunk);
      await this.launchQualified(chunk);
    }
  }
  private async waitForRecoveryRoom(group:QualifiedAgent[]) {
    const indexPath=group[0]!.item.worktree.indexPath;
    const stopAt=Date.now()+RESUME_CONFIRMATION_MS;
    for(;;){
      const full=this.awaitingAttention()+group.length>8;
      let deadline=0;
      for(const record of agentRecords(this.store.db)){
        if(!record.pendingLaunchId || record.intent!=='running' || (!full && record.worktree.indexPath!==indexPath))continue;
        const {item,batch}=this.lookup(record.pendingLaunchId);
        // Only a live handshake or an unacknowledged exec can free a slot without operator intervention.
        if(!item.closed && !item.cleanup && (record.attemptStep==='verifying' || (record.attemptStep==='uncertain' && item.phase==='executing'))){
          deadline=Math.max(deadline,Date.parse(batch.createdAt)+RESUME_CONFIRMATION_MS);
        }
      }
      const remaining=Math.min(deadline,stopAt)-Date.now();
      if(!(remaining>0))return;
      await this.pause(Math.min(2000,remaining));
      await this.observePending(true);
    }
  }
  private awaitingAttention() {
    return this.batches().flatMap(b=>b.items).filter(i=>!i.closed&&(!SETTLED.has(i.status)||this.waitingForHandshake(i))).length;
  }

  /** A later checkout may reuse the same path and Git metadata. Compare the launch time as well. */
  checkoutEndLookup() {
    const ended=[...this.store.worktreeRemovals().filter(op=>op.status==='removed').map(op=>({op,kind:'removal' as const})),
      ...this.store.worktreeDiscards().filter(op=>op.status==='discarded').map(op=>({op,kind:'discard' as const}))];
    return (tree:WorktreeIdentity, launchedAt:string) => ended.find(({op})=>sameWorktree(op.input.worktree,tree)&&op.updatedAt>launchedAt);
  }
  /** Removal and discard now stop their checkout's agents when they complete. This repairs records from before that rule.
   * A close-only Finish keeps its checkout and stops only the agents its own confirmation covered. */
  private repairEndedCheckout(item:LaunchInstance,launchedAt:string) {
    const checkoutEnd=this.checkoutEndLookup();
    const ended=checkoutEnd(item.worktree,launchedAt);
    if(!ended)return false;
    this.store.db.transaction(()=>{
      const current=agentFor(this.store.db,item);
      if(current?.intent==='running'&&!current.pendingLaunchId){stopIntent(current,ended.kind,ended.op.input.requestId,ended.op.updatedAt);saveAgent(this.store.db,current);}
    }).immediate();
    noting(()=>noteLaunch(this.store.db,item),this.attentionSignal);
    return true;
  }
  private async launchQualified(group:QualifiedAgent[]) {
    const proofs=new Map(group.map(({item,proof})=>[item.id,proof]));
    let preview:LaunchPreview|undefined;
    try {
      preview=await this.preview({projectId:group[0]!.item.projectId,recreateLaunchIds:[...proofs.keys()],resume:true,
        conversationIds:Object.fromEntries(group.map(({item,proof})=>[item.id,proof.id]))},proofs);
      if(preview.blockers.length)throw new AppError('RECOVERY_BLOCKED',preview.blockers.join(' '),409);
      this.automatic.set(preview.requestId,proofs);
      await this.confirm({requestId:preview.requestId,previewDigest:preview.digest,confirm:true,resume:true});
      for(const pending of this.batches().find(b=>b.requestId===preview!.requestId)?.items??[])await this.checkHandshake(pending.id);
    }catch(error){
      // A recorded batch owns its possible effects. Only an unclaimed group can be split after a stale precondition.
      if(preview&&this.batches().some(b=>b.requestId===preview!.requestId))return;
      if(group.length>1){for(const candidate of group)await this.launchQualified([candidate]);return;}
      const record=agentFor(this.store.db,group[0]!.item);
      if(record?.intent==='running'&&!record.pendingLaunchId){
        record.status='needs-inspection';record.code=error instanceof AppError?error.code:'recovery-blocked';record.detail=messageOf(error);saveAgent(this.store.db,record);
      }
    }finally{if(preview)this.automatic.delete(preview.requestId);}
  }
  private async restoreAfterRemoval(item:LaunchInstance) {
    const record=agentFor(this.store.db,item);if(!record||record.intent!=='running'||record.pendingLaunchId||!this.config.autoRecovery||!this.config.launchEnabled||!this.config.inputEnabled)return;
    const proof=savedConversation(record);if(!proof)return;
    await this.launchQualified([{item,proof}]);
  }
  /** A lost exec reply may leave only the inert placeholder identity. Inspect the one marked pane and
   * its independent resume evidence before recording the new PID. This read never reissues a command. */
  private async observeExecuted(item:LaunchInstance,record:AgentRecord) {
    const placeholder=item.placeholder;
    if(item.phase!=='executing'||!placeholder||!item.sessionId||!item.windowId)return null;
    const panes=await this.cleanupHost.sessionPanes(item.sessionId).catch(()=>null);
    const pane=panes?.[0];
    if(panes?.length!==1||!pane||pane.dead||pane.linked||pane.marker!==item.id||pane.sessionId!==item.sessionId||
      pane.windowId!==item.windowId||pane.paneId!==placeholder.paneId||pane.socketPath!==placeholder.socketPath||
      pane.serverPid!==placeholder.serverPid||pane.serverStarted!==placeholder.serverStarted||pane.panePid===placeholder.panePid||
      pane.cwd!==item.worktree.root)return null;
    const candidate:LaunchInstance={...item,phase:'observed',identity:{...placeholder,panePid:pane.panePid}};
    const proof=await this.currentConversation(candidate,record);
    if(!proof||!isDeepStrictEqual(this.lookup(item.id).item,item)||digest(agentFor(this.store.db,item))!==digest(record))return null;
    importAgentJournal(this.store.db,candidate);
    if(!this.resumeEvidence(candidate,proof))return null;
    const current=agentFor(this.store.db,item);
    if(current?.pendingLaunchId!==item.id||current.intent!=='running')return null;
    const {batch}=this.lookup(item.id);
    this.store.db.transaction(()=>{
      current.pendingCliStart=proof.start;saveAgent(this.store.db,current);
      this.update(batch,item,{phase:'observed',identity:candidate.identity,status:'starting',message:'Observed the marked replacement and its native resume evidence after restart.'});
    }).immediate();
    return current;
  }
  private async checkHandshake(id:string) {
    const {item}=this.lookup(id),db=this.store.db;
    if(this.starting.has(id))return;
    let record=agentFor(db,item);
    if(!record||record.pendingLaunchId!==id||record.intent!=='running'||!item.resume||!item.recovery||item.closed||item.cleanup)return;
    if(item.phase==='executing')record=await this.observeExecuted(item,record)??agentFor(db,item);
    if(!record||record.pendingLaunchId!==id||record.intent!=='running')return;
    // A confirmed exit remains evidence for this attempt even if tmux later removes the pane.
    const recordedExit=record.attemptStep==='replacement-exited'?record.lastExit:null;
    if(recordedExit&&record.code==='replacement-exited'&&record.status==='needs-inspection')return;
    const proof=recordedExit?null:await this.currentConversation(item,record);
    const exit=recordedExit??(proof?null:await this.replacementExit(item));
    const current=agentFor(db,item);
    if(!current||current.pendingLaunchId!==id||current.intent!=='running'||digest(current)!==digest(record)||!isDeepStrictEqual(this.lookup(id).item,item))return;
    db.transaction(()=>{
      const claimed=attempt(db,current.agentId,current.launchId);
      if(claimed?.id!==item.recovery!.attemptId||claimed.status==='done')return;
      if(proof && proof.id===item.resume!.conversationId && this.resumeEvidence(item,proof)) {
        this.bindReplacement(item,current,proof.id,'restored');
      }else {
        const mismatch=proof&&proof.id!==item.resume!.conversationId;
        const expired=Date.now()-Date.parse(this.lookup(id).batch.createdAt)>=RESUME_CONFIRMATION_MS;
        const step=mismatch?'conversation-mismatch':item.phase!=='observed'?'uncertain':exit?'replacement-exited':expired?'awaiting-provider':'verifying';
        current.status=exit?'needs-inspection':mismatch?'conversation-mismatch':'awaiting-provider';current.code=current.attemptStep=step;
        current.detail=mismatch?'The foreground conversation differs from the requested ID. Inspect before adopting or closing.':
          step==='uncertain'?'Replacement startup is unverified. Inspect the host for the original agent, any replacement and background work. The checkout remains reserved.':
          exit?`The resumed ${current.provider==='codex'?'Codex':'Claude'} process exited${exit.status===null?'':` with status ${exit.status}`} before AltCLI confirmed its conversation. Inspect its pane. The checkout remains reserved.`:
          expired?(current.provider==='codex'?'AltCLI could not verify the selected Codex thread. Inspect its pane. The checkout remains reserved.':
            'No verified resume handshake. Inspect login, hook trust and the selected conversation. The checkout remains reserved.'):
          'Waiting for native resume evidence and a matching foreground conversation. The checkout remains reserved.';
        if(proof){current.conversationId=proof.id;current.conversation='verified';}
        if(exit)current.lastExit=exit;
        stepAttempt(db,claimed.id,step);saveAgent(db,current);noting(()=>noteLaunch(db,item),this.attentionSignal);
      }
    }).immediate();
  }
  /** The exit of the exact observed replacement pane, retained by remain-on-exit. Any other pane or an unreadable session proves nothing. */
  private async replacementExit(item:LaunchInstance):Promise<AgentRecord['lastExit']> {
    const identity=item.identity;
    if(item.phase!=='observed'||!identity||!item.sessionId)return null;
    const panes=await this.cleanupHost.sessionPanes(item.sessionId).catch(()=>null);
    const pane=panes?.length===1?panes[0]:undefined;
    if(!pane?.dead||pane.linked||pane.marker!==item.id||pane.sessionId!==item.sessionId||pane.windowId!==item.windowId||pane.paneId!==identity.paneId||pane.panePid!==identity.panePid||
      pane.socketPath!==identity.socketPath||pane.serverPid!==identity.serverPid||pane.serverStarted!==identity.serverStarted)return null;
    return pane.exit??{status:null,signal:null,at:null};
  }
  private resumeEvidence(item:LaunchInstance,proof:{id:string;start:string;pid:string}) {
    // Codex sends no resume callback. Its checkpoint is the requested thread held open by the exact replacement process.
    if(item.profile.adapterHint==='codex')return proof.id===item.resume?.conversationId;
    const key=streamKey(item.id,item.identity,item.sessionId,item.windowId);
    if(!key)return false;
    const row=this.store.db.prepare('SELECT a.value,c.gap,c.seq FROM agent_activity a JOIN hook_spool_cursors c ON c.stream=a.stream WHERE a.stream=?').get(key) as {value:string;gap:string|null;seq:number}|undefined;
    if(!row||row.gap)return false;
    const snapshot=JSON.parse(row.value);
    if(snapshot?.resumeId!==proof.id||snapshot.origin?.pid!==proof.pid||snapshot.origin?.start!==proof.start)return false;
    try{
      const tail=journalEntries(managedJournalRoot(this.config.dataDir),key,row.seq,1);
      return !tail.gap&&!tail.entries.length;
    }catch{return false;}
  }
  private async currentConversation(item:LaunchInstance,record:AgentRecord) {
    if(item.phase!=='observed'||!item.identity)return null;
    try{
      const pane=await this.verify(item);if(pane.dead)return null;
      const proof=await (this.evidence.current??foregroundCheckpoint)(item,record);
      const expected=record.pendingLaunchId===item.id?record.pendingCliStart:record.cliStart;
      return proof && (!expected||expected===proof.start)?proof:null;
    }catch{return null;}
  }
  private bindReplacement(item:LaunchInstance,record:AgentRecord,conversation:string|null,status:'restored'|'needs-inspection') {
    const db=this.store.db, original=this.lookup(record.launchId), current=this.lookup(item.id), now=new Date().toISOString();
    if(!item.recovery || record.pendingLaunchId!==item.id || record.intent!=='running')throw new AppError('RECOVERY_CHANGED','The replacement changed.',409);
    this.update(original.batch,original.item,{closed:{recoveryId:current.batch.requestId,at:now}});
    record.launchId=item.id;record.serverStart=record.pendingServerStart;delete record.pendingServerStart;record.cliStart=record.pendingCliStart;delete record.pendingCliStart;record.pendingLaunchId=null;record.generation=item.generation!;record.status=status;
    record.code=conversation?'confirmed':'unbound';record.detail=conversation?'Provider conversation confirmed.':'Retained unbound after inspection.';
    record.conversation=conversation?'verified':'unknown';record.conversationId=conversation;
    if(conversation)rememberConversation(record,conversation,now);else record.canResumeLastConversation=false;
    record.attemptStep='done';record.boot=this.boot;stepAttempt(db,item.recovery.attemptId,'done');saveAgent(db,record);
    this.update(current.batch,current.item,{status:conversation?'running':'reconciled',message:record.detail});
    if(conversation)this.carryMembership(original.item,item);
  }
  private carryMembership(from:LaunchInstance,to:LaunchInstance) {
    if(!from.identity||!to.identity)return;
    const before=this.store.sessions().find(s=>isDeepStrictEqual(s.identity,from.identity));
    const oldId=before?.id??idOf('agent',[from.identity,from.worktree.root]);
    const newId=idOf('agent',[to.identity,to.worktree.root]);
    for(const group of this.store.groups())if(group.repository===to.worktree.root&&group.members.includes(oldId)){
      this.store.removeGroup(group.id);
      this.store.saveGroup({...group,members:[...new Set(group.members.map(id=>id===oldId?newId:id))],revision:group.revision+1,legacyPairId:null});
    }
    const record=agentFor(this.store.db,to);if(record&&before){record.label=before.label;saveAgent(this.store.db,record);}
  }
  async adopt(agentId:string,value:unknown) {
    this.enabled();
    const b=terminalFields(value,['expectedDigest','conversationId','confirm']);
    const record=agentRecords(this.store.db).find(r=>r.agentId===agentId);
    if(b.confirm!==true||!record?.pendingLaunchId||record.status!=='conversation-mismatch'||digest(record)!==b.expectedDigest)
      throw new AppError('RECOVERY_CHANGED','Inspect the current conversation mismatch before adopting.',409);
    const {item}=this.lookup(record.pendingLaunchId);
    return this.authority.automated(async()=>{
      this.guard(item.worktree);this.cleanupGate(item,true);
      const tree=await this.projects.launchWorktree(item.projectId,item.worktreeId);
      if(!isDeepStrictEqual(tree.identity,record.worktree)||tree.branch!==record.branch||this.workspaceFor(item.projectId,item.worktreeId,record.worktree)!==record.workspaceId)
        throw new AppError('WORKTREE_CHANGED','The checkout lifetime changed before adoption.',409);
      const proof=await this.currentConversation(item,record);
      if(!proof||proof.id!==b.conversationId||proof.id!==record.conversationId)throw new AppError('RECOVERY_CHANGED','Current conversation could not be verified.',409);
      this.store.db.transaction(()=>{
        const current=agentFor(this.store.db,item);this.guard(item.worktree);this.cleanupGate(item,true);
        if(!current||digest(current)!==b.expectedDigest||!isDeepStrictEqual(this.lookup(item.id).item,item))throw new AppError('RECOVERY_CHANGED','Inspect the changed recovery attempt.',409);
        this.bindReplacement(item,current,proof.id,'restored');
      }).immediate();
      return this.recoveryViews().find(r=>r.agentId===agentId);
    },scopesFor(item.worktree));
  }
  followBranch(worktreeId:string,oldBranch:string,newBranch:string) {
    for(const record of agentRecords(this.store.db))if(record.worktreeId===worktreeId&&record.intent==='running'&&record.branch===oldBranch){
      record.branch=newBranch;saveAgent(this.store.db,record);
    }
  }
  async observeNames(panes:{identity:SessionRegistration['identity'];location:string;command:string}[]) {
    const observations=panes.map(p=>({...p,name:p.location.slice(0,p.location.lastIndexOf(':'))}));
    for(const batch of this.batches())for(const item of batch.items){
      if(!item.identity||!item.sessionId||item.closed||!item.agentId)continue;
      const live=observations.find(p=>isDeepStrictEqual(p.identity,item.identity));
      const record=live&&agentFor(this.store.db,item);
      if(!record||record.intent!=='running'||record.sessionName===live!.name||!live!.name)continue;
      const exact=(await this.cleanupHost.sessionPanes(item.sessionId).catch(()=>null))?.find(p=>p.marker===item.id&&p.windowId===item.windowId&&
        p.sessionId===item.sessionId&&p.paneId===item.identity!.paneId&&p.panePid===item.identity!.panePid&&p.socketPath===item.identity!.socketPath&&
        p.serverPid===item.identity!.serverPid&&p.serverStarted===item.identity!.serverStarted&&p.sessionName===live!.name&&!p.dead);
      if(!exact||digest(agentFor(this.store.db,item))!==digest(record))continue;
      record.sessionName=exact.sessionName;record.nameSource='verified-live';record.nameAt=new Date().toISOString();saveAgent(this.store.db,record);
    }
  }
  observeLabel(session:SessionRegistration) {
    const item=this.batches().flatMap(b=>b.items).find(i=>!i.closed&&isDeepStrictEqual(i.identity,session.identity));
    const record=item&&agentFor(this.store.db,item);
    if(record && record.label!==session.label){record.label=session.label;saveAgent(this.store.db,record);}
  }
  replacementLabel(identity:SessionRegistration['identity']) {
    const item=this.batches().flatMap(b=>b.items).find(i=>i.recreates&&!i.closed&&isDeepStrictEqual(i.identity,identity));
    const record=item&&agentFor(this.store.db,item);
    return record?.launchId===item?.id?record?.label:null;
  }
  private directProvider(executable:string,profile:Pick<LaunchProfile,'adapterHint'>) {
    if(this.config.mode==='mock')return true;
    if(!qualifiesForResume(executable,profile.adapterHint))return false;
    // A script at an installation path can reinterpret the UUID as prompt text.
    const fd=openSync(executable,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    try{
      const header=Buffer.alloc(4);
      return readSync(fd,header,0,4,0)===4&&['cffaedfe','feedfacf','cafebabe','cafebabf','7f454c46'].includes(header.toString('hex'));
    }finally{closeSync(fd);}
  }
  private environment(record:AgentRecord|null) {
    const current=launchEnvironment();if(!record?.environment)return current;
    const stored=record.environment;
    for(const key of ['HOME','USER','LOGNAME','ALTCLI_ENV','ALTCLI_URL'])if(stored[key]!==current[key])throw new AppError('LAUNCH_ENV','The user or hook endpoint changed.',409);
    for(const key of ['CLAUDE_CONFIG_DIR','CODEX_HOME'])if(stored[key]&&!statSync(stored[key]).isDirectory())throw new AppError('LAUNCH_ENV','The recorded provider directory is unavailable.',409);
    const result={...stored};for(const key of ['TERM','COLORTERM','SSH_AUTH_SOCK']){delete result[key];if(current[key]!==undefined)result[key]=current[key];}
    return result;
  }
  private assertAutomatic(original:LaunchInstance,item:LaunchItem,proof:SavedSelection) {
    const record=agentFor(this.store.db,original),current=this.profiles().find(p=>p.id===original.profile.id);
    const execution=(p:LaunchProfile)=>[p.id,p.executable,p.args,p.adapterHint,p.purpose??'agent',p.enabled];
    if(!this.config.autoRecovery||!this.config.launchEnabled||!this.config.inputEnabled||record?.intent!=='running'||!record.environment||
      record.attemptStep==='replacement-reconciled'||record.code==='replacement-reconciled'||
      item.resume?.environment!=='recorded'||record.sessionName!==item.sessionName||!current||!isDeepStrictEqual(execution(current),execution(original.profile))||original.executable!==item.executable||
      !isDeepStrictEqual(savedConversation(record),proof)||item.resume?.conversationId!==proof.id)
      throw new AppError('RECOVERY_CHANGED','Automatic recovery consent, profile or saved conversation changed.',409);
    this.authority.assertAutomated(scopesFor(item.worktree));this.guard(item.worktree);this.projects.assertWorktreeReady(item.worktree.root,true);
  }
  private itemEnvironment(item:LaunchItem) {
    return this.environment(item.resume?.environment==='recorded' && item.recreates ? agentFor(this.store.db,this.lookup(item.recreates.launchId).item):null);
  }
  private assertSavedTranscript(item:LaunchItem) {
    if(!item.resume)return;
    const probe=this.evidence.saved??(this.config.mode==='mock'?undefined:savedTranscript);
    const id=item.resume.conversationId,provider=item.profile.adapterHint;
    const saved=probe?.(provider,id,this.itemEnvironment(item),item.worktree.root);
    if(item.relaunch && saved!==true && probe)
      throw new AppError('CONVERSATION_UNSAVED','Cannot verify this saved conversation in the current profile environment. Choose another conversation.',409);
    if(saved===false)
      throw new AppError('CONVERSATION_UNSAVED',`${provider==='codex'?'Codex':'Claude'} has no saved transcript for conversation ${id}, so it cannot resume it. It may have exited before its first turn. Launch a new agent instead.`,409);
  }
  /** An owner-confirmed resume of a stopped agent's saved conversation. Automatic recovery never reopens a stop. */
  private reopening(request:string,item:LaunchItem,original:LaunchInstance) {
    return !!item.resume&&!this.automatic.get(request)?.has(original.id)&&resumableAfterStop(original,agentFor(this.store.db,original));
  }
  private waitingForHandshake(item:LaunchInstance) {
    return !!item.resume && agentFor(this.store.db,item)?.pendingLaunchId===item.id;
  }
  /** Records stopped intent and reports whether this call recorded it. The first explicit stop is the one recorded. */
  stopAgent(id:string,kind:'close'|'cleanup'|'finish',request:string):boolean {
    const {item}=this.lookup(id),record=agentFor(this.store.db,item);
    if(record?.intent!=='running')return false;
    stopIntent(record,kind,request);saveAgent(this.store.db,record);return true;
  }
  private executableCurrent(item:LaunchItem): boolean {
    try {
      const current = this.defaults.resolve(item.profile.executable, this.itemEnvironment(item));
      return current.realpath === item.executable && (!item.executableSource || isDeepStrictEqual(item.executableSource, current.source));
    } catch { return false; }
  }
  /** Names recorded launches still hold, server-wide: different worktrees can produce the same profile/branch name. A batch reserved
   * at or after `since` holds every name, whatever its status: its session may have appeared after that live listing was read. */
  private heldNames(except?:string,since?:string,replacing=new Set<string>()):Set<string> {return new Set(this.batches().filter(b=>b.requestId!==except).flatMap(b=>b.items.filter(i=>!replacing.has(i.id)&&!i.closed&&(NAME_HELD.has(i.status)||(since!==undefined&&b.createdAt>=since)))).map(i=>i.sessionName));}
  /** The active recorded task workspace a launch into this checkout joins (ADR-0024), or null for any other checkout. */
  private workspaceFor(projectId:string,worktreeId:string,tree:WorktreeIdentity):string|null {
    return this.store.managedWorkspaces().find(w=>w.status==='active'&&w.projectId===projectId&&w.worktreeId===worktreeId&&!!w.identity&&isDeepStrictEqual(w.identity,tree))?.id??null;
  }
  private assertAvailable(tree:WorktreeIdentity,original?:LaunchInstance) {
    // A completed, inspected removal may transfer only its own reservation to its one unused launch step.
    const self=original?.cleanup?.restore && original.cleanup.status==='done'?this.lookup(original.id).batch.requestId:null;
    const held=this.store.db.prepare('SELECT launch_id FROM launch_reservations WHERE index_path=?').get(tree.indexPath) as {launch_id:string}|undefined;
    if(held&&held.launch_id!==self){
      const waiting=this.batches().find(b=>b.requestId===held.launch_id)?.items.filter(i=>i.worktree.indexPath===tree.indexPath && !i.closed && (!SETTLED.has(i.status)||this.waitingForHandshake(i)));
      throw new AppError('LAUNCH_BUSY',waiting?.length?`Inspect the launch holding this checkout: ${waiting.map(i=>i.sessionName).join(', ')}.`:'An earlier launch owns this checkout. Inspect it first.',409);
    }
    if(this.store.worktreeCreations().some(op=>op.input.source.root===tree.root && ['applying','uncertain'].includes(op.status)))throw new AppError('LAUNCH_BUSY','Source worktree setup is unresolved.',409);this.projects.assertWorktreeReady(tree.root,!!self);this.guard(tree);}
  private async missing(item:LaunchInstance):Promise<boolean> {
    if(item.adopted && !item.profile.enabled)return false;
    if (removedSessionName(item)) return await this.sessionAbsence(item) === true;
    const record=agentFor(this.store.db,item);
    if(record && (record.intent==='stopped' || record.code==='conflict' || record.pendingLaunchId))return false;
    if(item.closed||(item.cleanup && !(item.cleanup.restore && item.cleanup.status==='done'))||!item.identity||!item.sessionId||item.phase!=='observed')return false;
    return await this.sessionAbsence(item)===true;
  }
  /** Whether this launch's session is gone from its recorded tmux server: true verified, false present, null unknown. Session IDs and
   * server PIDs are local to a server and a boot, so the recorded endpoint, boot and server process generation decide before
   * the host's own check. Recovery and Finish branch share this; each passes its own tmux access. */
  async sessionAbsence(item:LaunchInstance,host:Pick<LaunchCleanupHost,'absent'|'sessionPanes'>=this.cleanupHost):Promise<boolean|null> {
    if(!item.identity||!item.sessionId)return null;
    const record=agentFor(this.store.db,item);
    if(record?.endpoint && (record.endpoint==='default')!==!this.config.tmuxSocket)return null;
    if(this.config.mode==='tmux'&&(this.config.tmuxSocket||record?.endpoint)){
      const socket=this.config.tmuxSocket??join(process.env.TMUX_TMPDIR||'/tmp','tmux-'+process.getuid!(),'default');
      const canonical=(p:string):string=>{try{return realpathSync(p);}catch{return p==='/'?p:join(canonical(dirname(p)),p.slice(dirname(p).length));}};
      if(!isAbsolute(socket)||!isAbsolute(item.identity.socketPath)||canonical(socket)!==canonical(item.identity.socketPath))return null;
    }
    const changedBoot=!!record?.boot&&!!this.boot&&record.boot!==this.boot;
    const birth=!changedBoot&&record?.boot===this.boot&&this.boot&&record.serverStart?await processGeneration(item.identity.serverPid):null;
    if(changedBoot || birth&&birth!==record?.serverStart) {
      await this.sessionNames();
      const panes=await host.sessionPanes(item.sessionId);
      if (!panes?.some(p=>p.marker===item.id))return true;
    }
    return await host.absent({sessionId:item.sessionId,serverPid:item.identity.serverPid,serverStarted:item.identity.serverStarted}).catch(()=>null);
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
  currentProfile(item:Pick<LaunchInstance,'id'|'profile'|'adopted'|'relaunch'>):LaunchProfile|undefined {
    if(!usesInstalledDefault(item))return this.profiles().find(p=>p.id===item.profile.id);
    const provider=item.profile.adapterHint;
    if(provider==='manual')return;
    return {id:item.profile.id,revision:0,label:provider==='codex'?'Codex':'Claude Code',executable:provider,
      adapterHint:provider,args:provider==='codex'?['--no-daemon']:[],purpose:'agent',enabled:true};
  }
  /** A previous relaunch with the installation default can still be linked. Never replace a saved link. */
  private relaunchProfiles(item:LaunchInstance) {
    if(!usesInstalledDefault(item) || item.profile.adapterHint!=='codex')return;
    const target=this.defaults.resolve('codex',launchEnvironment());
    return this.recoveryProfiles(item.projectId,'codex',target.realpath,item.id);
  }
  private relaunchReadiness(item:LaunchInstance,pending:string|null=null,unverified=false) {
    const record=agentFor(this.store.db,item);
    if(item.closed||item.cleanup||item.phase!=='observed'||item.status!=='running'||!item.identity||
      !item.windowId||!item.sessionId||!record||record.launchId!==item.id||record.intent!=='running'||record.code==='conflict'||
      record.pendingLaunchId!==pending||record.provider!==item.profile.adapterHint||!isTmuxAgentName(record.sessionName)||
      (record.boot && this.boot && record.boot!==this.boot))
      throw new AppError('RELAUNCH_TARGET','Choose a running AltCLI launch with no pending recovery or cleanup.',409);
    this.enabled();this.guard(item.worktree);this.assertUpgradeAvailable(item);
    // Surface independent activity blockers while the dialog is still showing its keyboard review.
    const port=recordedHookPort(item,record);
    const revision=this.relaunchActivity?.(item.identity,record.provider,item.worktree,item.adopted?.cliPid??item.identity.panePid,port,unverified);
    if(revision===undefined)throw new AppError('UNKNOWN_ACTIVITY','Cannot verify that this agent is idle.',409);
    const scopes=scopesFor(item.worktree);
    this.authority.assertAutomated(scopes);
    return {record,activity:[revision,this.authority.revisionFor(scopes)]};
  }
  private async relaunchConversation(item:LaunchInstance,record:AgentRecord) {
    if(this.config.mode==='mock')return null;
    const foreground=await launchProcess(item);
    if(!foreground || (record.cliStart && record.cliStart!==foreground.start))
      throw new AppError('RELAUNCH_CHANGED','The foreground process changed. Inspect this pane.',409);
    const live=await observedConversation(item,record,foreground,'confirmation');
    if(item.adopted && removedCodexCask(item.executable) && (typeof live!=='string'||live!==record.conversationId))
      throw new AppError('RELAUNCH_CHANGED','Cannot verify the original conversation after the Homebrew upgrade. Inspect this pane.',409);
    return typeof live==='string'?live:null;
  }
  async relaunchOptions(id:string,unverified=false):Promise<import('../contracts/launches.ts').RelaunchOptions> {
    const {item}=this.lookup(requestId(id)),{record}=this.relaunchReadiness(item,null,unverified);
    this.assertAvailable(item.worktree,item);
    const env=launchEnvironment(),probe=this.evidence.saved??(this.config.mode==='mock'?undefined:savedTranscript);
    const conversations=record.history.filter(h=>!probe||probe(record.provider,h.id,env,item.worktree.root)===true);
    const live=await this.relaunchConversation(item,record);
    const profileChoices=this.relaunchProfiles(item);
    return {conversations,current:conversations.some(h=>h.id===live)?live:null,...(profileChoices?{profileChoices}:{})};
  }
  /** Observe the original foreground process and bracket the inspection with the keyboard and native activity revisions. */
  private async relaunchTarget(item:LaunchInstance,choices:RecoveryProfileChoices|undefined,pending:string|null=null,unverified=false) {
    const before=this.relaunchReadiness(item,pending,unverified),{record,activity}=before,identity=item.identity!;
    const cliPid=item.adopted?.cliPid??identity.panePid,shellBacked=cliPid!==identity.panePid;
    let start=record.cliStart,shell:string|undefined;
    if(this.config.mode!=='mock'){
      const run=terminalRunner(this.config);
      if(item.adopted){
        const host=await inspectExternalPane(run,identity,cliPid,item.worktree.root);
        if(!host.singlePane||host.provider!==record.provider||host.sessionId!==item.sessionId||host.windowId!==item.windowId||
          host.sessionName!==record.sessionName||!sameAdoptedProgram(item,host.program))
          throw new AppError('RELAUNCH_CHANGED','The adopted pane, CLI or checkout changed. Inspect the session.',409);
        start=host.program.start;
        if(shellBacked)shell=await paneShell(identity.panePid,cliPid);
      }else{
        const pane=await this.verify(item),agent=classifyAgent({...pane,location:''},[]);
        if(!agent.eligible||agent.kind!==record.provider)throw new AppError('RELAUNCH_CHANGED','The CLI is no longer eligible. Inspect the session.',409);
        start=(await launchProcess(item))?.start;
      }
      if(!start||record.cliStart&&start!==record.cliStart||record.serverStart&&record.serverStart!==await processGeneration(identity.serverPid))
        throw new AppError('RELAUNCH_CHANGED','The foreground CLI or tmux instance changed. Refresh its status.',409);
      await relaunchPane(run,item,record.sessionName,'inspect');
      const processes=await paneProcesses(identity.panePid);
      if((shellBacked&&!processes.some(p=>p.pid===cliPid))||
        processes.some(p=>p.pid!==cliPid && (record.provider!=='codex'||!isCodexHelper(p.command))))
        throw new AppError('AGENT_BUSY','This pane still has background work. Wait for it to finish.',409);
    }
    const current=await this.relaunchConversation(item,record);
    if(!isDeepStrictEqual(before,this.relaunchReadiness(item,pending,unverified))||
       !isDeepStrictEqual(this.lookup(item.id).item,item))
      throw new AppError('RELAUNCH_CHANGED','The session changed during inspection. Preview again.',409);
    return {paneId:identity.paneId,guard:digest({activity,start,current,shell,choices}),
      ...(shellBacked?{exitShell:true as const}:{}),...(usesInstalledDefault(item)&&!choices?{installedDefault:true as const}:{}),
      ...(unverified?{unverifiedActivity:true as const}:{})};
  }
  private async checkRelaunch(original:LaunchInstance,item:LaunchItem,pending:string|null=null) {
    if(!isDeepStrictEqual(item.relaunch,await this.relaunchTarget(original,this.relaunchProfiles(original),pending,item.relaunch?.unverifiedActivity===true)))
      throw new AppError('RELAUNCH_CHANGED','Activity or the running CLI changed. Preview again.',409);
    this.assertUpgradeAvailable(item);
    if(this.config.mode!=='mock')assertComponents(item,item.profile.label);
  }
  async preview(value:unknown,proofs?:Map<string,SavedSelection>):Promise<LaunchPreview> {
    this.enabled();const b=terminalFields(value,['projectId','items','recreateLaunchIds','resume','conversationIds','relaunch','profileId','unverifiedActivity']);const projectId=terminalText(b.projectId);
    if(b.profileId!==undefined && !b.relaunch)throw new AppError('RELAUNCH_TARGET','Choose a profile only when relaunching an unlinked agent.');
    if(b.unverifiedActivity!==undefined && (b.unverifiedActivity!==true||!b.relaunch))
      throw new AppError('RELAUNCH_TARGET','Accept unverified activity only when relaunching a running agent.');
    const unverified=b.unverifiedActivity===true;
    if(b.relaunch!==undefined && (b.relaunch!==true||b.resume!==true||proofs||!Array.isArray(b.recreateLaunchIds)||b.recreateLaunchIds.length!==1))
      throw new AppError('RELAUNCH_TARGET','Relaunch requires one running agent and an exact conversation.');
    if(b.resume!==undefined && (b.resume!==true||!Array.isArray(b.recreateLaunchIds)))throw new AppError('LAUNCH_RESUME','Resume requires a missing recorded launch.');
    if(b.resume && backgroundAuthorization())throw new AppError('OWNER_REQUIRED','A saved conversation requires owner confirmation.',403);
    const selections=b.conversationIds===undefined?{}:terminalFields(b.conversationIds,Array.isArray(b.recreateLaunchIds)?b.recreateLaunchIds.map(String):[]);
    if(!b.resume && Object.keys(selections).length)throw new AppError('LAUNCH_RESUME','Select resume to use a saved conversation.');
    const originals:LaunchInstance[]=[];
    let rows=b.items;
    if(b.recreateLaunchIds!==undefined){
      if(rows!==undefined||!Array.isArray(b.recreateLaunchIds)||!b.recreateLaunchIds.length||b.recreateLaunchIds.length>6||new Set(b.recreateLaunchIds).size!==b.recreateLaunchIds.length)
        throw new AppError('LAUNCH_ITEMS','Choose one to six distinct missing launches, without new launch items.');
      for(const id of b.recreateLaunchIds){const original=this.lookup(requestId(id)).item;
        if(original.projectId!==projectId||(!b.relaunch&&!(await this.missing(original)||b.resume===true&&!proofs&&resumableAfterStop(original,agentFor(this.store.db,original)))))
          throw new AppError('LAUNCH_NOT_MISSING','The original session is not verified missing. Recheck before recreating it.',409);
        if(b.relaunch)this.relaunchReadiness(original,null,unverified);
        originals.push(original);
      }
      if(new Set(originals.map(i=>i.worktreeId)).size!==1)throw new AppError('LAUNCH_ITEMS','Recreate sessions for one worktree at a time.');
      rows=originals.map(i=>({worktreeId:i.worktreeId,profileId:i.profile.id,count:1}));
    }
    if(!Array.isArray(rows)||!rows.length||rows.length>6)throw new AppError('LAUNCH_ITEMS','Choose one to six instances.');
    const items:LaunchItem[]=[], blockers:string[]=[];
    // Short names: profile and branch only, numbered when taken. Confirmation rechecks them before anything is reserved.
    const taken=this.heldNames(undefined,undefined,new Set(originals.map(i=>i.id)));
    const retained=b.relaunch?agentFor(this.store.db,originals[0]!)?.sessionName:undefined;
    try{for(const name of await this.sessionNames())if(name!==retained)taken.add(name);}catch{blockers.push('Cannot list tmux sessions to choose unique names. Recheck, then preview again.');}
    for(const [rowIndex,row] of rows.entries()){const i=terminalFields(row,['worktreeId','profileId','count']), count=terminalNumber(i.count,1,6);
      const tree=await this.projects.launchWorktree(projectId,terminalText(i.worktreeId));
      const original=originals[rowIndex];
      const choices=b.relaunch&&original?this.relaunchProfiles(original):undefined;
      const selectedProfile=this.selectedProfile(choices,b.profileId===undefined?undefined:requestId(b.profileId));
      if(choices && !selectedProfile)throw new AppError('PROFILE_REQUIRED','Choose a matching Codex launch profile before relaunching.',409);
      const profile=b.relaunch&&original?selectedProfile??this.currentProfile(original):this.profiles().find(p=>p.id===i.profileId);
      if(original&&!isDeepStrictEqual(original.worktree,tree.identity))throw new AppError('WORKTREE_CHANGED','The recorded checkout changed. Nothing will be recreated.',409);
      if(profile&&profile.purpose!=='agent')throw new AppError('PROFILE_PURPOSE',`A ${profile.purpose==='helper'?'Helper':'Background assistant'} profile cannot launch a worktree agent. Choose an agent profile.`,409);
      if(!profile?.enabled)throw new AppError('PROFILE_CHANGED','Choose an enabled profile.',409);
      try{this.authority.assertAutomated(scopesFor(tree.identity));this.assertAvailable(tree.identity!,original);}catch(e){blockers.push(messageOf(e));}
      const project=this.projects.record(projectId);
      const removedName=original && removedSessionName(original);
      const record=original && !removedName?agentFor(this.store.db,original):null;
      const proof=original&&proofs?.get(original.id);
      const selected=original && record && b.resume===true ? selections[original.id]??proof?.id:null;
      let resume:LaunchItem['resume'];
      let environment:'current'|'recorded'=b.resume&&!b.relaunch&&record?.environment?'recorded':'current';
      if(environment==='recorded')try{this.environment(record);}catch(e){if(proof)throw e;environment='current';}
      const {realpath: executable, source: executableSource}=this.defaults.resolve(profile.executable,this.environment(environment==='recorded'?record:null));
      const sibling=this.config.mode!=='mock'&&isDirectCodexProfile({executable})&&existsSync(codeModeHost(executable));
      if(b.resume) {
        if(!record || typeof selected!=='string'|| !record.history.some(h=>h.id===selected))throw new AppError('LAUNCH_RESUME','Choose the exact historical conversation after inspecting its age and coverage.',409);
        const args=resumeArguments(profile,selected);
        if(profile.adapterHint!==record.provider||!args || !this.directProvider(executable,profile))throw new AppError('LAUNCH_RESUME','This executable or its arguments cannot be verified for exact-ID resume.',409);
        if(record.workspaceId!==this.workspaceFor(projectId,tree.id,tree.identity!)||record.branch!==tree.branch||record.commonDir!==project.commonDir)throw new AppError('WORKTREE_CHANGED','The recorded branch or checkout lifetime changed.',409);
        resume={conversationId:selected,args,environment};
      }
      const exactName=original ? removedName ?? record?.sessionName ?? original.sessionName : undefined;
      const relaunch=b.relaunch?await this.relaunchTarget(original!,choices,null,unverified):undefined;
      if(exactName!==undefined && (!isTmuxAgentName(exactName)||taken.has(exactName)))blockers.push(`The last verified session name is unavailable: ${exactName}.`);
      for(let n=0;n<count;n++){const id=randomUUID(),sessionName=exactName??uniqueSessionName(`${slug(profile.label)}-${slug(tree.branch??'detached')}`,taken);taken.add(sessionName);
        items.push({id,...(profile.adapterHint!=='manual'?{agentId:record?.agentId??id,generation:(record?.generation??0)+1}:{}),
          ...(resume?{resume,recovery:{attemptId:original?.cleanup?.restore?original.cleanup.requestId:randomUUID()}}:{}),projectId,worktreeId:tree.id,worktree:tree.identity!,commonDir:project.commonDir,branch:tree.branch,head:tree.head!,profile,executable,...(executableSource?{executableSource}:{}),sessionName,environmentDigest:digest(this.environment(resume?.environment==='recorded'?record:null)),
          ...(relaunch?{relaunch}:{}),...(sibling ? {codeModeHost:true as const} : {}),role:'workspace-agent',workspaceId:this.workspaceFor(projectId,tree.id,tree.identity!),...(original?{recreates:{launchId:original.id,digest:digest(original)}}:{})});}
    }
    for(const item of items)this.assertSavedTranscript(item);
    if(items.length>6)throw new AppError('LAUNCH_ITEMS','At most six instances may be launched together.');
    if(this.awaitingAttention()+items.length>8)blockers.push('At most eight launched sessions may await attention.');
    const id=randomUUID(), expiresAt=new Date(Date.now()+120000).toISOString();
    const result={requestId:id,digest:digest({id,items,expiresAt}),expiresAt,items,blockers:[...new Set(blockers)]};
    for(const [id,p] of this.previews)if(Date.parse(p.expiresAt)<Date.now()){this.previews.delete(id);for(const i of p.items)this.resumePreviews.delete(i.id);}
    if(this.previews.size>=32)throw new AppError('LAUNCH_PREVIEW_LIMIT','Too many launch previews. Wait for older previews to expire.',409);
    for(const i of items)if(i.resume&&i.recreates)this.resumePreviews.set(i.id,digest(agentFor(this.store.db,this.lookup(i.recreates.launchId).item)));
    this.previews.set(id,result);return result;
  }
  async confirm(value:unknown):Promise<LaunchBatch> {
    const b=terminalFields(value,['requestId','previewDigest','confirm','resume','relaunch']);const id=requestId(b.requestId), previewDigest=terminalText(b.previewDigest);
    if(b.relaunch!==undefined && (b.relaunch!==true||b.resume!==true))throw new AppError('RELAUNCH_TARGET','Explicitly confirm this relaunch and conversation.');
    const matches=(items:LaunchItem[])=>items.some(i=>!!i.resume)===(b.resume===true)&&items.some(i=>!!i.relaunch)===(b.relaunch===true);
    if(b.resume && backgroundAuthorization())throw new AppError('OWNER_REQUIRED','A saved conversation requires owner confirmation.',403);
    if(b.resume!==undefined && b.resume!==true)throw new AppError('LAUNCH_RESUME','Invalid resume confirmation.');
    if(b.confirm!==true)throw new AppError('CONFIRM_REQUIRED','Confirm the captured launch preview.');
    const prior=this.batches().find(x=>x.requestId===id);if(prior){if(prior.previewDigest!==previewDigest || !matches(prior.items))throw new AppError('ID_CONFLICT','Launch confirmation changed.',409);return prior;}
    this.enabled();const scopes=this.previews.get(id)?.items.map(i=>i.worktree.indexPath)??null;return this.authority.automated(async()=>{
      const preview=this.previews.get(id);if(!preview || preview.digest!==previewDigest || Date.parse(preview.expiresAt)<Date.now() || preview.blockers.length || !matches(preview.items))throw new AppError('LAUNCH_PREVIEW_CHANGED','Preview again before launching.',409);
      for(const item of preview.items){const tree=await this.projects.launchWorktree(item.projectId,item.worktreeId);this.assertAvailable(tree.identity!,this.recreation(item)??undefined);
        if(!isDeepStrictEqual(tree.identity,item.worktree)||tree.branch!==item.branch||tree.head!==item.head||!isDeepStrictEqual(this.currentProfile(item),item.profile)||!this.executableCurrent(item)||digest(this.itemEnvironment(item))!==item.environmentDigest)throw new AppError('LAUNCH_PREVIEW_CHANGED','A checkout, profile, executable or environment changed. Preview again.',409);
      }
      // A previewed name taken since is refused, never silently renamed after the user saw it.
      const listedAt=new Date().toISOString();let live:Set<string>;try{live=await this.sessionNames();}catch{throw new AppError('LAUNCH_PREVIEW_CHANGED','Cannot list tmux sessions to confirm the previewed names. Recheck, then preview again.',409);}
      if(new Set(preview.items.map(i=>i.sessionName)).size!==preview.items.length || preview.items.some(i=>!i.relaunch&&live.has(i.sessionName)))throw new AppError('LAUNCH_PREVIEW_CHANGED','A previewed session name is now in use. Preview again.',409);
      if(preview.items.some(i=>i.relaunch&&!live.has(i.sessionName)))throw new AppError('RELAUNCH_CHANGED','The session selected for relaunch is missing or renamed.',409);
      for(const item of preview.items){
        const original=this.recreation(item);
        if(original&&item.relaunch)await this.checkRelaunch(original,item);
        else if(original&&!await this.missing(original)&&!this.reopening(id,item,original))throw new AppError('LAUNCH_NOT_MISSING','The original session is no longer verified missing. Preview again.',409);
      }
      let claimed=false;
      for(const item of preview.items)this.assertSavedTranscript(item);
      const batch=this.store.db.transaction(()=>{
        const duplicate=this.batches().find(x=>x.requestId===id);if(duplicate)return duplicate;
        this.enabled();this.authority.assertAutomated(scopes);
        if(this.awaitingAttention()+preview.items.length>8)
          throw new AppError('LAUNCH_BUSY','At most eight launched sessions may await attention.',409);
        // Launches for other worktrees can reserve the same short name between preview and this transaction.
        const held=this.heldNames(id,listedAt,new Set(preview.items.flatMap(i=>i.recreates?[i.recreates.launchId]:[])));if(preview.items.some(i=>held.has(i.sessionName)))throw new AppError('LAUNCH_PREVIEW_CHANGED','Another launch reserved a previewed session name. Preview again.',409);
        for(const i of preview.items){const original=this.recreation(i);this.assertAvailable(i.worktree,original??undefined);
          this.assertUpgradeAvailable(i);
          if(i.executableSource && !this.executableCurrent(i))throw new AppError('LAUNCH_PREVIEW_CHANGED','The CLI installation changed before reservation. Preview again.',409);
          const proof=original&&this.automatic.get(id)?.get(original.id);if(proof&&original)this.assertAutomatic(original,i,proof);if(!isDeepStrictEqual(this.currentProfile(i),i.profile)||digest(this.itemEnvironment(i))!==i.environmentDigest)throw new AppError('LAUNCH_PREVIEW_CHANGED','Profile or environment changed before reservation.',409);
          if(this.workspaceFor(i.projectId,i.worktreeId,i.worktree)!==i.workspaceId)throw new AppError('LAUNCH_PREVIEW_CHANGED','The checkout\'s recorded task workspace changed. Preview again.',409);}
        const now=new Date().toISOString();const result:LaunchBatch={requestId:id,previewDigest,createdAt:now,items:preview.items.map(i=>({...i,status:'applying',phase:'reserved',message:'Launch reserved; no program started.',identity:null,placeholder:null,sessionId:null,windowId:null,updatedAt:now}))};
        this.projects.persist(preview.items[0]!.projectId);
        // Retire only the verified missing records, atomically with the fresh launch reservation. No session is killed and no owner is cleared.
        for(const i of preview.items){
          const original=i.recreates?this.lookup(i.recreates.launchId):null;
          const prior=original && !removedSessionName(original.item)?agentFor(this.store.db,original.item):null;
          const record=newAgent(i,now);
          if(prior){
            if(i.resume && digest(prior)!==this.resumePreviews.get(i.id))throw new AppError('RECOVERY_CHANGED','The saved conversation or agent changed. Preview again.',409);
            const reopen=this.reopening(id,i,original!.item);
            if((prior.intent!=='running'&&!reopen)||prior.pendingLaunchId||prior.code==='conflict')throw new AppError('RECOVERY_CHANGED','The agent changed. Preview again.',409);
            const claimed=attempt(this.store.db,prior.agentId,prior.launchId);
            const attemptId=i.recovery?.attemptId??claimed?.id??i.id;
            if(claimed){
              if(claimed.status!=='cleanup-done'||!original?.item.cleanup?.restore||claimed.id!==original.item.cleanup.requestId)throw new AppError('RECOVERY_BUSY','An existing replacement needs inspection.',409);
              this.store.db.prepare('DELETE FROM launch_reservations WHERE index_path=? AND launch_id=?').run(i.worktree.indexPath,original.batch.requestId);
              stepAttempt(this.store.db,claimed.id,i.resume?'launch-reserved':'done');
            } else claimAttempt(this.store.db,prior,attemptId,i.resume?'launch-reserved':'done',i.id);
            if(i.resume){
              if(reopen){prior.intent='running';prior.stoppedBy=null;}
              prior.pendingLaunchId=i.id;prior.attemptStep='launch-reserved';prior.status='awaiting-provider';
              prior.code='launch-reserved';prior.detail='Reserved until the provider confirms the selected conversation.';
              if(i.resume.environment==='current')prior.environment=launchEnvironment();
              prior.journalRoot=managedJournalRoot(this.config.dataDir);saveAgent(this.store.db,prior);
            }
          }
          if(original&&!i.resume)this.update(original.batch,original.item,{closed:{recoveryId:id,at:now}});
          if(record&&!i.resume){
            record.environment=launchEnvironment();record.boot=this.boot;record.endpoint=this.config.tmuxSocket??'default';record.journalRoot=managedJournalRoot(this.config.dataDir);
            if(prior)record.label=prior.label;saveAgent(this.store.db,record);
          }
        }
        this.save(result);for(const index of new Set(preview.items.map(i=>i.worktree.indexPath)))this.store.db.prepare('INSERT INTO launch_reservations(index_path,launch_id) VALUES(?,?)').run(index,id);claimed=true;return result;
      }).immediate();
      if(!claimed)return batch;
      for(const item of batch.items){
        this.starting.add(item.id);
        try{await this.start(batch,item);}finally{this.starting.delete(item.id);}
        if(item.recreates&&!item.resume&&item.identity&&item.status==='running')this.carryMembership(this.lookup(item.recreates.launchId).item,item);
      }
      return batch;
    },scopes);
  }
  private async createPlaceholder(batch:LaunchBatch,item:LaunchInstance,run:ReturnType<typeof terminalRunner>) {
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
    return placeholder;
  }
  private async exitForRelaunch(batch:LaunchBatch,item:LaunchInstance,original:LaunchInstance,run:ReturnType<typeof terminalRunner>) {
    const identity=original.identity!;
    await this.detachObservers?.(identity.paneId);
    const tree=await this.projects.launchWorktree(item.projectId,item.worktreeId);
    if(!isDeepStrictEqual(tree.identity,item.worktree)||tree.head!==item.head||tree.branch!==item.branch)throw new Error('Checkout changed before exit.');
    if(original.adopted){
      await this.checkRelaunch(original,item,item.id);
      this.update(batch,item,{phase:'creating',sessionId:original.sessionId,windowId:original.windowId,placeholder:identity,
        message:'Retaining the adopted pane for the confirmed relaunch.'});
      await relaunchPane(run,original,item.sessionName,'retain');
    }
    await this.checkRelaunch(original,item,item.id);
    const record=agentFor(this.store.db,original);
    if(!record||record.sessionName!==item.sessionName||record.pendingLaunchId!==item.id||
      !isDeepStrictEqual(this.currentProfile(item),item.profile)||!this.executableCurrent(item)||
      digest(this.itemEnvironment(item))!==item.environmentDigest)throw new Error('Session or current profile changed before exit.');
    this.assertSavedTranscript(item);
    this.update(batch,item,{phase:'creating',sessionId:original.sessionId,windowId:original.windowId,placeholder:identity,
      ...(original.agentNamed?{agentNamed:true}:{}),message:'Requesting CLI exit. The original pane remains reserved.'});
    await relaunchPane(run,original,item.sessionName,'exit');
    const deadline=Date.now()+8000;
    let shellExitSent=false;
    do {
      await this.pause(150);
      // The adopted CLI may have returned to the pane shell. Its absence is expected
      // here only. Keep checking the exact retained pane and the original marker.
      const pane=await inspectPane(run,identity.paneId);
      if(!isDeepStrictEqual(pane.identity,identity)||pane.synchronized||pane.inMode||await realpath(pane.cwd)!==item.worktree.root)
        throw new Error('The retained pane changed during exit.');
      if(pane.dead){
        await relaunchPane(run,original,item.sessionName,'mark',item.id);
        return identity;
      }
      if(item.relaunch?.exitShell && !shellExitSent && await foregroundPid(identity.panePid)===identity.panePid){
        const shell=await paneShell(identity.panePid);
        // tmux may still have reported the exiting CLI immediately before the foreground changed.
        if(pane.command!==shell)continue;
        if(await foregroundPid(identity.panePid)!==identity.panePid)
          throw new Error('The pane did not return to its original shell.');
        shellExitSent=true;
        await relaunchPane(run,original,item.sessionName,'shell',shell);
      }
    } while(Date.now()<deadline);
    throw new Error('Could not confirm CLI exit. No replacement was started. Inspect this pane.');
  }
  private async start(batch:LaunchBatch,item:LaunchInstance) {
    const run=terminalRunner(this.config);
    try{
      this.enabled();this.guard(item.worktree);
      const original=item.resume?this.recreation(item):null, proof=original&&this.automatic.get(batch.requestId)?.get(original.id);
      if(proof && original)this.assertAutomatic(original,item,proof);
      if(this.config.mode==='mock'){
        if(item.relaunch&&original?.identity){
          this.update(batch,item,{phase:'observed',status:'running',identity:{...original.identity,panePid:String(Number(original.identity.panePid)+1)},
            placeholder:original.identity,sessionId:original.sessionId,windowId:original.windowId,message:'Simulated relaunch in the original pane.'});
          return;
        }
        this.update(batch,item,{phase:'observed',status:'running',identity:{paneId:`%mock-${item.id}`,panePid:'10',serverPid:'20',serverStarted:'100',socketPath:'/tmp/altcli-mock'},sessionId:`$mock-${item.id}`,windowId:`@mock-${item.id}`,message:'Simulated launch; no program executed.'});return;
      }
      const placeholder=item.relaunch ? await this.exitForRelaunch(batch,item,original!,run) : await this.createPlaceholder(batch,item,run);
      const environment=childEnvironmentArgs(await run(['show-environment','-g']),await run(['show-environment','-t',item.sessionId!]),{...this.itemEnvironment(item),...(item.agentId?{ALTCLI_HOOK_EVENTS:managedJournalRoot(this.config.dataDir)}:{})});
      this.update(batch,item,{phase:'marked'});
      // Final asynchronous checks precede the single respawn. Persist possible execution before sending it.
      const tree=await this.projects.launchWorktree(item.projectId,item.worktreeId);
      if(!isDeepStrictEqual(tree.identity,item.worktree)||tree.head!==item.head||tree.branch!==item.branch)throw new Error('Checkout changed');
      this.enabled();this.guard(item.worktree);
      const target=await this.verify(item,placeholder);
      if(item.relaunch&&(!target.dead||target.inMode||target.synchronized))throw new Error('The retained pane is no longer safe to restart.');
      if(item.resume) {
        const original=this.recreation(item), record=original&&agentFor(this.store.db,original);
        if(!record||record.pendingLaunchId!==item.id||record.intent!=='running'||digest(this.itemEnvironment(item))!==item.environmentDigest||
            !isDeepStrictEqual(this.currentProfile(item),item.profile)||!this.executableCurrent(item))
          throw new AppError('RECOVERY_CHANGED','The recovery claim, environment or profile changed.',409);
        if(proof&&original)this.assertAutomatic(original,item,proof);
        this.assertSavedTranscript(item);
        assertComponents(item,item.profile.label);
      }
      this.assertUpgradeAvailable(item);
      if(item.executableSource && !this.executableCurrent(item))throw new AppError('LAUNCH_PREVIEW_CHANGED','The CLI installation changed before startup. Inspect this placeholder.',409);
      this.update(batch,item,{phase:'executing',message:'Program execution may occur. Never replay this launch.'});
      await run(['respawn-pane',...(item.relaunch?[]:['-k']),'-t',placeholder.paneId,'-c',tmuxLiteral(item.worktree.root),'/usr/bin/env',...environment.map(tmuxLiteral),tmuxLiteral(item.executable),...(item.resume?.args??item.profile.args).map(tmuxLiteral)]);
      const pane=await inspectPane(run,placeholder.paneId);
      // The respawn changes pane_pid; exact server/session/window/pane identity still comes from creation.
      if(item.relaunch&&pane.identity.panePid===placeholder.panePid)throw new Error('Cannot identify the replacement process.');
      if(pane.identity.serverPid!==placeholder.serverPid||pane.identity.serverStarted!==placeholder.serverStarted||pane.identity.socketPath!==placeholder.socketPath)throw new Error('Server changed');
      await this.verify(item,pane.identity);
      this.update(batch,item,{phase:'observed',identity:pane.identity,status:'starting',message:'Program started; verifying its current instance does not claim readiness.'});
      if(item.agentId){
        const processIdentity=await launchProcess(item),serverStart=await processGeneration(pane.identity.serverPid),record=agentFor(this.store.db,item);
        if(record&&processIdentity){
          if(record.pendingLaunchId===item.id){record.pendingCliStart=processIdentity.start;if(serverStart)record.pendingServerStart=serverStart;}
          else{record.cliStart=processIdentity.start;if(serverStart)record.serverStart=serverStart;}
          saveAgent(this.store.db,record);
        }
      }
      if(this.cleanupHost.executionGeneration){
        const observed=await this.cleanupHost.executionGeneration(item),record=agentFor(this.store.db,item);
        if(record&&observed){record.executionGeneration=observed;saveAgent(this.store.db,record);}
      }
      await this.inspect(item.id);
      const observedItem=this.lookup(item.id).item;
      Object.assign(item,observedItem);
      const launched=agentFor(this.store.db,observedItem);
      if(launched && !item.resume)await this.captureLiveConversation(observedItem,launched);
    }catch(e){
      if(!item.relaunch&&e instanceof AppError&&e.code==='TMUX_RESPAWN_FORK_FAILED'&&item.phase==='executing'&&
          await this.cleanupHost.removeUnstarted?.(item).catch(()=>false)){this.unstarted(batch,item);return;}
      this.update(batch,item,{status:item.phase==='reserved'?'failed':'uncertain',message:`${messageOf(e)} Inspect the original launch; no automatic retry or cleanup.`});
    }
  }
  /** tmux proved the respawn's fork failed and removed the marked placeholder: no program ran, so nothing remains uncertain. */
  private unstarted(batch:LaunchBatch,item:LaunchInstance) {
    this.store.db.transaction(()=>{
      const record=agentFor(this.store.db,item);
      if(item.resume&&record?.pendingLaunchId===item.id)this.releaseReplacement(item,record,'replacement-not-started',
        `tmux could not start the resumed ${record.provider==='codex'?'Codex':'Claude'} process, so nothing ran. Resume its saved conversation again.`);
      this.update(batch,item,{status:'failed',sessionId:null,windowId:null,message:'tmux could not start the program because its fork failed, so nothing ran. AltCLI removed the empty session. Launch again.'});
    }).immediate();
  }
  /** Return the claim to the original launch and retain a human reconciliation as a manual-only recovery step. */
  private releaseReplacement(item:LaunchInstance,record:AgentRecord,code:'replacement-not-started'|'replacement-reconciled',detail:string) {
    this.store.db.prepare('DELETE FROM recovery_attempts WHERE id=?').run(item.recovery!.attemptId);
    record.pendingLaunchId=null;delete record.pendingServerStart;delete record.pendingCliStart;
    const cleanup=this.lookup(record.launchId).item.cleanup;
    if(cleanup?.status==='done'&&!cleanup.restore&&!cleanup.deadSession)
      stopIntent(record,cleanup.confirmStop?'close':'cleanup',cleanup.requestId,cleanup.acknowledgedAt);
    else record.status='needs-inspection';
    record.code=code;record.detail=detail;record.attemptStep=code==='replacement-reconciled'?code:null;saveAgent(this.store.db,record);
  }
  private async verify(item:LaunchInstance, identity=item.identity) {
    if(!identity||!item.sessionId||!item.windowId)throw new AppError('LAUNCH_UNCERTAIN','Creation identity was not durably observed. Inspect manually.',409);
    const run=terminalRunner(this.config);const pane=await inspectPane(run,identity.paneId);
    const ids=(await run(['display-message','-p','-t',identity.paneId,'#{session_id}\t#{window_id}\t#{@altcli_launch}'])).replace(/\n$/,'').split('\t');
    const cwd=item.adopted?await realpath(pane.cwd):pane.cwd;
    if(!isDeepStrictEqual(pane.identity,identity)||ids.join('\t')!==[item.sessionId,item.windowId,item.adopted?'':item.id].join('\t')||cwd!==item.worktree.root)throw new AppError('LAUNCH_CHANGED','The recorded launch identity, marker or directory changed. Nothing was adopted.',409);
    if(item.adopted && (pane.dead || !await launchProcess(item)))throw new AppError('TARGET_CHANGED','The adopted foreground CLI changed. Inspect this pane.',409);
    return pane;
  }
  private branchRenameCandidates(worktreeId: string): LaunchInstance[] {
    return this.batches().flatMap(batch => batch.items).filter(item => item.worktreeId === worktreeId &&
      !item.closed && !item.cleanup && !item.adopted && !item.agentNamed && item.sessionId && item.identity);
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
    if (item.adopted) throw new AppError('EXTERNAL_SESSION','Manage this external session name in tmux.',409);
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
    const record=agentFor(this.store.db,current.item);
    if(record){record.sessionName=to;record.nameSource='renamed';record.nameAt=new Date().toISOString();saveAgent(this.store.db,record);}
    this.update(current.batch, current.item, guard ? { sessionName: to, agentNamed: true } : { sessionName: to });
    return current.item;
  }
  /** Records that a confirmed Finish branch closed this launch's session. History is kept; the launch is never a target again. */
  retire(id:string,finishId:string):void {const {batch,item}=this.lookup(id);if(!item.closed)this.update(batch,item,{closed:{finishId,at:new Date().toISOString()}});}
  private cleanupGate(item: LaunchInstance, admitted=false) {
    if(!this.config.inputEnabled)throw new AppError('READ_ONLY','The host has disabled input.',403);
    this.guard(item.worktree);this.projects.assertWorktreeReady(item.worktree.root,true);
    if(item.status==='applying'||!admitted&&this.authority.busyFor(scopesFor(item.worktree)))throw new AppError('LAUNCH_BUSY','Wait for the in-flight operation to settle.',409);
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
    const removed=item.cleanup?.restore&&item.cleanup.status==='done';
    if(item.closed||item.cleanup&&!removed)blockers.push('This launch already has a cleanup or close record. Inspect its result.');
    if(!identity||!item.sessionId||!item.windowId)return {state:'blocked',panes:null,blockers:[...blockers,'The original session identity is unavailable. Inspect the host manually.']};
    if(this.config.mode==='mock')return {state:'blocked',panes:null,blockers:[...blockers,'This is a simulated running session; no host session can be cleaned up.']};
    try{
      const absent=await this.cleanupHost.absent({sessionId:item.sessionId,serverPid:identity.serverPid,serverStarted:identity.serverStarted});
      if(absent===true)return {state:'missing',panes:null,blockers};
      if(removed)return {state:'blocked',panes:null,blockers:[...blockers,'A previously removed session can no longer be verified absent.']};
      const panes=await this.cleanupHost.sessionPanes(item.sessionId);
      if(!panes?.length||absent===null)blockers.push('The original session could not be verified as present or absent. Inspect again.');
      else if(panes.some(p=>p.sessionId!==item.sessionId||p.marker!==item.id||p.serverPid!==identity.serverPid||p.serverStarted!==identity.serverStarted||p.socketPath!==identity.socketPath))blockers.push('The tmux server, session or launch marker changed. Nothing will be removed.');
      else if(panes.length!==1||panes[0]!.paneId!==identity.paneId||panes[0]!.windowId!==item.windowId||panes[0]!.linked)blockers.push('This session has changed panes or shared windows. Inspect it with Finish branch or on the host.');
      else if(!panes[0]!.dead&&(!item.identity||panes[0]!.panePid!==item.identity.panePid))blockers.push('The original running process could not be verified. Inspect it on the host before closing it.');
      return {state:blockers.length?'blocked':panes![0]!.dead?'dead':'live',panes,blockers};
    }catch(e){return {state:'blocked',panes:null,blockers:[...blockers,messageOf(e)]};}
  }
  async previewCleanup(id:string,restore=false,generation?:{field:string;value:string},deadSession?:DeadSessionAction):Promise<LaunchCleanupPreview> {
    const {item}=this.lookup(id);
    if(item.adopted)throw new AppError('EXTERNAL_SESSION','Close an externally created session in tmux.',409);
    const evidence=await this.cleanupEvidence(item), request=randomUUID(), expiresAt=new Date(Date.now()+120000).toISOString();
    const record=agentFor(this.store.db,item);
    if(deadSession){
      if(deadSession.action==='recreate')this.enabled();
      const pane=(evidence.panes as {sessionName:string;panePid:string}[]|null)?.[0];
      if(restore || !isTmuxAgentName(deadSession.name) || evidence.state!=='dead' || pane?.sessionName!==deadSession.name || pane.panePid!==item.identity?.panePid)
        throw new AppError('LAUNCH_CHANGED',evidence.blockers.join(' ') || 'The selected dead session changed. Refresh the pane list.',409);
      if(deadSession.action==='recreate'&&!this.profiles().some(p=>p.id===item.profile.id && p.enabled && p.purpose==='agent'))
        throw new AppError('PROFILE_CHANGED','Enable the launch profile before recreating this session.',409);
    }
    if(restore&&(record?.intent!=='running'||(!generation && record.code!=='generation-unverifiable')||evidence.state!=='dead'||record.pendingLaunchId))
      throw new AppError('RECOVERY_CHANGED','Recheck the retained dead generation before restoring.',409);
    if(restore && (evidence.panes as {panePid:string}[]|null)?.[0]?.panePid!==item.identity?.panePid)throw new AppError('RECOVERY_CHANGED','The retained process changed.',409);
    const captured=this.cleanupDigest(item,evidence,restore,generation);
    const preview:LaunchCleanupPreview={requestId:request,digest:digest({request,captured,deadSession,expiresAt}),expiresAt,launchId:id,sessionName:deadSession?.name??item.sessionName,state:evidence.state,blockers:evidence.blockers,...(deadSession?{deadSession}:{}),...(restore?{restore:true as const}:{})};
    for(const [key,p] of this.cleanupPreviews)if(Date.parse(p.preview.expiresAt)<Date.now())this.cleanupPreviews.delete(key);
    if(this.cleanupPreviews.size>=32)throw new AppError('LAUNCH_PREVIEW_LIMIT','Too many cleanup previews. Wait for older previews to expire.',409);
    this.cleanupPreviews.set(request,{preview,evidence:captured});return preview;
  }
  private cleanupDigest(item:LaunchInstance,evidence:unknown,restore:boolean,generation?:{field:string;value:string}) {
    const record=agentFor(this.store.db,item);
    return digest({item,evidence,restore,generation,agent:restore||record?.pendingLaunchId?record:null});
  }
  async confirmCleanup(id:string,value:unknown,generation?:{field:string;value:string}):Promise<LaunchInstance> {
    const b=terminalFields(value,['requestId','digest','confirmInspected','confirmStop','restore']), request=requestId(b.requestId), hash=terminalText(b.digest);
    if(b.confirmInspected!==true)throw new AppError('CONFIRM_REQUIRED','Confirm inspection of possible background processes before cleanup.');
    if(b.restore!==undefined&&b.restore!==true)throw new AppError('CONFIRM_REQUIRED','Confirm the previewed restore choice.');
    const restore=b.restore===true;
    if(restore && backgroundAuthorization())throw new AppError('OWNER_REQUIRED','The owner must inspect the retained generation.',403);
    if(b.confirmStop!==undefined&&b.confirmStop!==true)throw new AppError('CONFIRM_REQUIRED','Confirm stopping this live agent.');
    let {batch,item}=this.lookup(id);
    const retireRemoval=(i:LaunchInstance)=>!restore&&i.cleanup?.restore&&i.cleanup.status==='done'&&i.cleanup.requestId!==request;
    if(item.cleanup&&!retireRemoval(item)){if(item.cleanup.requestId!==request||item.cleanup.digest!==hash||item.cleanup.confirmStop!==b.confirmStop||item.cleanup.restore!==b.restore)throw new AppError('LAUNCH_CHANGED','Cleanup was already requested. Inspect its result.',409);return item;}
    const held=this.cleanupPreviews.get(request);
    if(!held||held.preview.launchId!==id||held.preview.digest!==hash||held.preview.restore!==b.restore||Date.parse(held.preview.expiresAt)<Date.now()||held.preview.blockers.length)throw new AppError('LAUNCH_CHANGED','Cleanup preview changed or is blocked. Preview again.',409);
    const stopLive=held.preview.state==='live';
    const deadSession=held.preview.deadSession;
    if(deadSession?.action==='recreate')this.enabled();
    if(stopLive!==(b.confirmStop===true))throw new AppError('CONFIRM_REQUIRED',stopLive?'Confirm stopping this live agent, including possible unfinished work.':'This preview does not authorize closing a live agent.');
    if(restore){
      const record=agentFor(this.store.db,item);
      const tree=await this.projects.launchWorktree(item.projectId,item.worktreeId);
      if(!record||!isDeepStrictEqual(tree.identity,record.worktree)||tree.branch!==record.branch||
        this.projects.record(item.projectId).commonDir!==record.commonDir||this.workspaceFor(item.projectId,item.worktreeId,record.worktree)!==record.workspaceId)
        throw new AppError('WORKTREE_CHANGED','The checkout lifetime or branch changed. Inspect the retained session on the host.',409);
    }
    const evidence=await this.cleanupEvidence(item);
    if(this.cleanupDigest(item,evidence,restore,generation)!==held.evidence||evidence.blockers.length)throw new AppError('LAUNCH_CHANGED','The launch or session changed. Preview cleanup again.',409);
    // Claim before the only possible kill; concurrent confirmations return this record and never execute it again.
    ({batch,item}=this.lookup(id));
    if(item.cleanup&&!retireRemoval(item))return this.confirmCleanup(id,value,generation);
    if(this.cleanupDigest(item,evidence,restore,generation)!==held.evidence)throw new AppError('LAUNCH_CHANGED','The launch changed. Preview cleanup again.',409);
    this.store.db.transaction(()=>{
      this.cleanupGate(item);
      const agent=agentFor(this.store.db,item);
      if(restore){
        this.assertUpgradeAvailable(item);
        this.authority.assertAutomated(scopesFor(item.worktree));
        if(generation&&(!this.config.launchEnabled||!this.config.autoRecovery||!isDeepStrictEqual(agent?.executionGeneration,generation)))throw new AppError('RECOVERY_CHANGED','Automatic cleanup consent changed.',409);
        if(agent?.intent!=='running'||(!generation&&agent.code!=='generation-unverifiable')||agent.pendingLaunchId||attempt(this.store.db,agent.agentId,item.id))
          throw new AppError('RECOVERY_CHANGED','The recovery attempt changed.',409);
        const exits=evidence.panes as {exit?:AgentRecord['lastExit']}[]|null;
        if(exits?.[0]?.exit)agent.lastExit=exits[0].exit;
        claimAttempt(this.store.db,agent,request,'cleanup-applying',null);saveAgent(this.store.db,agent);
      }else if(agent?.pendingLaunchId && agent.pendingLaunchId!==item.id)throw new AppError('RECOVERY_BUSY','Inspect the pending replacement.',409);
      else {
        if(retireRemoval(item)&&agent){stepAttempt(this.store.db,item.cleanup!.requestId,'done');agent.attemptStep='done';saveAgent(this.store.db,agent);}
        this.stopAgent(item.id,stopLive?'close':'cleanup',request);
      }
      this.update(batch,item,{status:'uncertain',cleanup:{requestId:request,digest:hash,status:'applying',...(restore?{restore:true as const}:{}),...(deadSession?{deadSession}:{}),acknowledgedAt:new Date().toISOString(),...(stopLive?{confirmStop:true as const}:{})},message:stopLive?'Closing the confirmed running session.':'Cleaning up the confirmed dead or missing session.'});
      this.store.db.prepare('INSERT OR IGNORE INTO launch_reservations(index_path,launch_id) VALUES(?,?)').run(item.worktree.indexPath,batch.requestId);
    }).immediate();
    this.cleanupPreviews.delete(request);
    try{if(evidence.state==='dead'||stopLive)await this.cleanupHost.kill(item,generation);}catch{/* Only verified absence can finish cleanup. Never retry a kill. */}
    const result=await this.inspectCleanup(id);
    if(result.cleanup?.restore&&result.cleanup.status==='done'&&!generation)await this.restoreAfterRemoval(result);
    return result;
  }
  private async inspectCleanup(id:string):Promise<LaunchInstance> {
    const before=this.lookup(id).item, identity=before.identity??before.placeholder;
    let gone:boolean|null=null;
    try{
      if(before.cleanup?.restore||before.recovery)await this.sessionNames();
      if(identity&&before.sessionId)gone=await this.cleanupHost.absent({sessionId:before.sessionId,serverPid:identity.serverPid,serverStarted:identity.serverStarted});
    }catch{/* Unknown results keep their reservation. */}
    const {batch,item}=this.lookup(id);if(item.closed)return item;
    const record=agentFor(this.store.db,item);
    if(record&&item.cleanup?.restore) {
      this.store.db.transaction(()=>{
        const step=gone===true?'cleanup-done':'uncertain';
        record.attemptStep=step;record.code=step;record.status='needs-inspection';record.detail=gone===true
          ?'Retained pane removed. Select the exact saved conversation if automatic recovery lacks coverage.':'Removal is unverified. Inspect again.';
        stepAttempt(this.store.db,item.cleanup!.requestId,step);saveAgent(this.store.db,record);
        this.update(batch,item,{status:gone===true?'reconciled':'uncertain',cleanup:{...item.cleanup!,status:gone===true?'done':'uncertain'},message:record.detail});
      }).immediate();
      return item;
    }
    if(gone===true && item.recovery && record?.pendingLaunchId===item.id){
      this.store.db.transaction(()=>{
        stepAttempt(this.store.db,item.recovery!.attemptId,'done');record.attemptStep='done';record.pendingLaunchId=null;saveAgent(this.store.db,record);
        this.update(batch,item,{status:'reconciled',closed:{cleanupId:item.cleanup!.requestId,at:new Date().toISOString()},cleanup:{...item.cleanup!,status:'done'}});
      }).immediate();return item;
    }
    this.update(batch,item,gone===true?{status:'reconciled',cleanup:{...item.cleanup!,status:'done'},closed:{cleanupId:item.cleanup!.requestId,at:new Date().toISOString()},message:'Session cleaned up after your acknowledgement. Launch history retained.'}
      :{status:'uncertain',cleanup:{...item.cleanup!,status:'uncertain'},message:'Cleanup could not be verified. Inspect the original session on the host, then Inspect again. Nothing will be retried.'});
    return item;
  }
  async inspect(id:string):Promise<LaunchInstance> {
    const {item}=this.lookup(id);
    if(item.cleanup&&!item.closed)return item.cleanup.status==='done'?item:this.inspectCleanup(id);
    if(item.status==='reconciled'||item.status==='failed'||item.closed||this.config.mode==='mock')return item;
    let changes:Partial<LaunchInstance>;
    try{const pane=await this.verify(item);
      const eligible=classifyAgent({...pane,location:`${item.sessionName}:0.0`},[]).eligible;
      changes={status:pane.dead?'exited':eligible?'running':'starting',message:pane.dead?'Exited; inspect possible background effects before releasing the reservation.':eligible?`Running ${pane.command}; readiness still requires normal discovery and confirmation.`:`Needs attention: ${pane.command} is not yet an eligible coding CLI.`};
    }catch(e){changes={status:'uncertain',message:messageOf(e)};}
    // A recreation, cleanup or another inspection may have settled this record while tmux was being read.
    // Read the batch again too: a sibling's retirement must not be overwritten by this observation.
    const current=this.lookup(id);if(!isDeepStrictEqual(current.item,item))return current.item;
    this.update(current.batch,current.item,changes);
    if(item.adopted && changes.status==='running'){
      const record=agentFor(this.store.db,current.item);
      if(record)await this.captureLiveConversation(current.item,record);
    }
    return current.item;
  }
  async reconcile(id:string,value:unknown):Promise<LaunchInstance> {
    const b=terminalFields(value,['requestId','confirmInspected','note','expectedDigest']);requestId(b.requestId);if(b.confirmInspected!==true)throw new AppError('CONFIRM_REQUIRED','Inspect the host, including possible prior and background effects.');
    const note=terminalText(b.note,1000);const {batch,item}=this.lookup(id);
    if(item.cleanup&&!item.closed)throw new AppError('LAUNCH_BUSY','Inspect the pending cleanup; reconciliation cannot discard its ownership.',409);
    const prior=item.humanDecision??item.backgroundDecision;
    if(prior){if(prior.requestId!==b.requestId||prior.note!==note)throw new AppError('LAUNCH_CHANGED','This instance was already reconciled.',409);return item;}
    if(item.status==='applying'||this.authority.busyFor(scopesFor(item.worktree)))throw new AppError('LAUNCH_BUSY','Wait for the in-flight operation to settle.',409);
    if(this.waitingForHandshake(item)){
      const record=agentFor(this.store.db,item)!;
      if(backgroundAuthorization() || digest(record)!==b.expectedDigest)throw new AppError('RECOVERY_CHANGED','Inspect the current replacement before keeping it unbound.',409);
      this.cleanupGate(item);
      this.store.db.transaction(()=>{
        if(item.identity)this.bindReplacement(item,record,null,'needs-inspection');
        else{
          this.releaseReplacement(item,record,'replacement-reconciled','A person reconciled a replacement that never reached an observed pane. After checking that no copy of it is running, resume the saved conversation by hand.');
          const released=this.lookup(id);
          this.update(released.batch,released.item,{status:'reconciled',message:'Reconciled without an observed pane. The agent keeps its original launch; resume its saved conversation by hand.'});
        }
        const current=this.lookup(id);
        this.update(current.batch,current.item,{humanDecision:{requestId:b.requestId as string,note,at:new Date().toISOString()}});
      }).immediate();return this.lookup(id).item;
    }
    if(b.expectedDigest!==undefined || (item.resume && item.status==='running'))
      throw new AppError('RECOVERY_CHANGED','This replacement no longer awaits reconciliation.',409);
    const delegated=backgroundAuthorization(),decision={requestId:b.requestId as string,note,at:new Date().toISOString()};
    this.update(batch,item,{status:'reconciled',message:`${decisionActor()} acknowledged possible prior effects. History retained; a new launch needs new consent.`,
      ...(delegated?.decision==='policy'?{backgroundDecision:{...decision,authorization:delegated}}:{humanDecision:decision})});return item;
  }
  async capture(id: string): Promise<{text: string}> {
    const directory=this.directoryAdoptions().find(record=>record.id===id);
    if(directory){
      await this.verifyDirectoryPane(directory);
      return {text:await terminalRunner(this.config)(['capture-pane','-p','-J','-S','-250','-t',directory.identity.paneId])};
    }
    const {item} = this.lookup(id);
    if (item.closed) return {text: 'finishId' in item.closed?'This session was closed by Finish branch.':'recoveryId' in item.closed?'This missing session was replaced by a confirmed fresh launch. Its history is retained.':'This session was closed by cleanup. Its launch history is retained.'};
    if (this.config.mode === 'mock') return {text: `Simulated launch ${item.sessionName}; no host process.`};
    const pane = await this.verify(item);
    return {text: await terminalRunner(this.config)(['capture-pane', '-p', '-J', '-S', '-250', '-t', pane.identity.paneId])};
  }
  async target(id:string):Promise<AttachTarget> {
    const directory=this.directoryAdoptions().find(record=>record.id===id);
    if(directory){
      await this.verifyDirectoryPane(directory);
      return inspectAttach(this.config,directory.identity);
    }
    const {item}=this.lookup(id);if(item.closed)throw new AppError('LAUNCH_CHANGED','finishId' in item.closed?'This session was closed by Finish branch.':'recoveryId' in item.closed?'This missing session was replaced by a fresh launch.':'This session was closed by cleanup.',409);
    if(item.cleanup)throw new AppError('LAUNCH_CHANGED','This session has a pending cleanup.',409);if(this.config.mode==='mock' && item.identity && item.sessionId)return {identity:item.identity,sessionId:item.sessionId,label:item.sessionName};
    const pane=await this.verify(item);return inspectAttach(this.config,pane.identity);
  }
}
