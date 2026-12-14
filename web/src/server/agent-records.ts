import type Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { join } from 'node:path';
import type { AgentRecovery, LaunchBatch, LaunchInstance, LaunchItem } from '../contracts/launches.ts';
import { acknowledge, defaultRoot, journalEntries, streamKey, uuid } from './observation-spool.mjs';
import { sameWorktree } from './worktree.ts';

export interface AgentRecord extends AgentRecovery {
  pendingLaunchId: string|null; projectId: string; worktreeId: string; worktree: LaunchItem['worktree'];
  commonDir: string; workspaceId: string|null; branch: string|null;
  serverStart?:string; pendingServerStart?:string; cliStart?:string; pendingCliStart?:string; endpoint?:string;
  /** Whether the last observed ID is usable for automatic resume. Older records use their saved ambiguity state. */
  canResumeLastConversation?:boolean;
  executionGeneration?: {field:string;value:string};
  environment: Record<string,string>|null; boot: string|null; journalRoot: string|null;
}
export function recoveryView(record:AgentRecord):AgentRecovery {
  const {agentId,generation,launchId,label,provider,sessionName,nameSource,nameAt,intent,stoppedBy,status,code,detail,lastExit,conversation,conversationId,history,lastActivity,attemptStep}=record;
  return {worktreeId:record.worktreeId,pendingLaunchId:record.pendingLaunchId,agentId,generation,launchId,label,provider,sessionName,nameSource,nameAt,intent,stoppedBy,status,code,detail,lastExit,conversation,conversationId,history,lastActivity,attemptStep};
}
const now=()=>new Date().toISOString();
export function bootGeneration():string|null {
  try {
    const value=(process.platform==='darwin'?execFileSync('/usr/sbin/sysctl',['-n','kern.bootsessionuuid'],{encoding:'utf8',timeout:1000}):readFileSync('/proc/sys/kernel/random/boot_id','utf8')).trim();
    return uuid(value)?value.toLowerCase():null;
  } catch {return null;}
}
export function newAgent(item:LaunchItem, at:string):AgentRecord|null {
  if(item.profile.adapterHint==='manual'||item.profile.purpose && item.profile.purpose!=='agent')return null;
  return {agentId:item.agentId??item.id,generation:item.generation??1,launchId:item.id,pendingLaunchId:null,projectId:item.projectId,worktreeId:item.worktreeId,
    worktree:item.worktree,branch:item.branch,commonDir:item.commonDir,workspaceId:item.workspaceId??null,provider:item.profile.adapterHint,
    label:item.sessionName,sessionName:item.sessionName,nameAt:at,nameSource:'recorded',environment:null,boot:null,journalRoot:null,
    intent:'running',stoppedBy:null,status:'checking',code:'unobserved',detail:'Waiting for verified evidence from this launch.',
    conversation:'unknown',conversationId:null,history:[],lastExit:null,lastActivity:null,attemptStep:null};
}
export function saveAgent(db:Database.Database, record:AgentRecord) {
  db.prepare('INSERT INTO agent_records(id,value) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value').run(record.agentId,JSON.stringify(record));
}
export function agentRecords(db:Database.Database):AgentRecord[] {
  return (db.prepare('SELECT value FROM agent_records ORDER BY rowid').all() as {value:string}[]).map(row=>JSON.parse(row.value));
}
export function agentFor(db:Database.Database,item:LaunchItem):AgentRecord|null {
  const row=db.prepare('SELECT value FROM agent_records WHERE id=?').get(item.agentId??item.id) as {value:string}|undefined;
  const record:AgentRecord|undefined=row&&JSON.parse(row.value);
  return record&&(record.launchId===item.id||record.pendingLaunchId===item.id)?record:null;
}
// Follow only a unique, explicitly retired predecessor in the same checkout lifetime.
export function migrateAgents(db:Database.Database) {
  const batches=(db.prepare('SELECT value FROM launches ORDER BY rowid').all() as {value:string}[]).map(r=>JSON.parse(r.value) as LaunchBatch);
  const all=batches.flatMap(b=>b.items);
  for(const batch of batches)for(const tip of batch.items.filter(i=>!i.closed)){
    let root=tip; const seen=new Set([tip.id]); let conflict=false;
    while(root.recreates){
      const parent=all.find(i=>i.id===root.recreates!.launchId);
      const owner=batches.find(b=>b.items.includes(root));
      if(!parent||seen.has(parent.id)||!parent.closed||!('recoveryId' in parent.closed)||parent.closed.recoveryId!==owner?.requestId||
        all.filter(i=>i.recreates?.launchId===parent.id).length!==1||parent.projectId!==tip.projectId||parent.workspaceId!==tip.workspaceId||
        !isDeepStrictEqual(parent.worktree,tip.worktree)){conflict=true;break;}
      seen.add(parent.id);root=parent;
    }
    const record=newAgent(tip,batch.createdAt);if(!record)continue;
    record.agentId=conflict?tip.id:root.id;record.generation=seen.size;
    tip.agentId=record.agentId;tip.generation=record.generation;
    if(conflict){record.status='needs-inspection';record.code='conflict';record.detail='The recorded launch chain has conflicting lifetimes.';}
    const registration=(db.prepare('SELECT value FROM sessions').all() as {value:string}[]).map(r=>JSON.parse(r.value))
      .find(r=>r.repository===tip.worktree.root&&tip.identity&&isDeepStrictEqual(r.identity,tip.identity));
    if(registration)record.label=registration.label;
    if(tip.cleanup){stopIntent(record,tip.cleanup.confirmStop?'close':'cleanup',tip.cleanup.requestId,tip.cleanup.acknowledgedAt);}
    saveAgent(db,record);
  }
  for(const {value} of db.prepare('SELECT value FROM task_finishes').all() as {value:string}[]){
    const finish=JSON.parse(value);
    if(!Array.isArray(finish.sessions))continue;
    for(const target of finish.sessions){
      const item=all.find(i=>i.id===target.launchId);const record=item&&agentFor(db,item);
      if(record && !['failed','canceled'].includes(finish.status)){
        stopIntent(record,'finish',finish.requestId,finish.updatedAt);saveAgent(db,record);
      }
    }
  }
  for(const batch of batches)db.prepare('UPDATE launches SET value=? WHERE id=?').run(JSON.stringify(batch),batch.requestId);
}
export function stopIntent(record:AgentRecord,kind:NonNullable<AgentRecord['stoppedBy']>['kind'],id:string,at=now()) {
  record.intent='stopped';record.stoppedBy={kind,id,at};record.status='stopped';record.code=kind;record.detail='Stopped by the confirmed '+kind+' action.';
}
/** A verified removal or discard ends the checkout itself, so no agent recorded there can be restored. The caller's transaction
 * also records the operation's result. A pending replacement keeps its own claim. */
export function retireCheckout(db:Database.Database,worktree:LaunchItem['worktree'],kind:'removal'|'discard',id:string,at:string) {
  for(const record of agentRecords(db))if(record.intent==='running'&&!record.pendingLaunchId&&sameWorktree(record.worktree,worktree)){
    stopIntent(record,kind,id,at);saveAgent(db,record);
  }
}

interface Observation { event:string; provider:string; session:string|null; origin?:{pid:string;start:string}; name:string; at:string;
  startSource?:string; turn?:string; startedAt?:string; settled?:boolean; background?:string; completionSequence?:number; seq:number }
interface Snapshot { resumeId:string|null; origin:Observation['origin']; session:string; turn:string|null; startedAt:string|null; state:NonNullable<AgentRecovery['lastActivity']>['state']; seq:number; at:string; completionSequence:number; background?:string }
/** Independent foreground evidence covering the interval through this exact launch journal position. */
export interface ActivityBoundary {
  id: string; pid: string; start: string; key: string; seq: number;
  turn: string | null; state: Snapshot['state'];
}
const isTime=(s:unknown)=>typeof s==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(s)&&Number.isFinite(Date.parse(s));
export function savedConversation(record:AgentRecord) {
  const latest=record.history[0];
  if(!(record.canResumeLastConversation??(record.conversation!=='ambiguous'))||
    !latest||latest.id!==record.conversationId||!uuid(latest.id)||!isTime(latest.at))return null;
  return latest;
}
export function rememberConversation(record:AgentRecord,id:string,at:string) {
  record.conversationId=id;record.canResumeLastConversation=true;
  record.history=[{id,at},...record.history.filter(h=>h.id!==id)].slice(0,5);
}
function fold(record:AgentRecord,item:LaunchInstance,raw:Observation,prior:Snapshot|null):Snapshot|null {
  if(raw.turn!=null && (typeof raw.turn!=='string'||!/^[A-Za-z0-9:_-]{1,200}$/.test(raw.turn)) ||
      raw.settled!==undefined && typeof raw.settled!=='boolean' ||
      raw.background!==undefined && !['active','clear','unknown'].includes(raw.background) ||
      raw.completionSequence!==undefined && (!Number.isSafeInteger(raw.completionSequence)||raw.completionSequence<1) ||
      !isTime(raw.at)||!['none','session_ended','session_started','turn_started','turn_complete','turn_interrupted'].includes(raw.event))throw Error('Invalid journal metadata');
  if(typeof raw.name==='string'&&raw.name.length<=256&&!/[\x00-\x1f\x7f]/.test(raw.name)&&raw.at>=record.nameAt){
    record.sessionName=raw.name;record.nameAt=raw.at;record.nameSource='hook-observed';
  }
  if(raw.event==='none')return prior;
  const expectedStart=record.pendingLaunchId===item.id?record.pendingCliStart:record.cliStart;
  if(raw.provider!==record.provider || !uuid(raw.session)||!raw.origin||raw.origin.pid!==item.identity?.panePid||
    expectedStart&&expectedStart!==raw.origin.start||typeof raw.origin.start!=='string'||!/^\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4}$/.test(raw.origin.start)||Object.keys(raw.origin).some(k=>k!=='pid'&&k!=='start')){
    record.canResumeLastConversation??=!!savedConversation(record);record.conversation='unknown';return null;
  }
  const selected=raw.session!;
  if(raw.startSource==='fork'||raw.event==='session_ended'){
    if(raw.startSource==='fork'||selected!==record.conversationId)record.canResumeLastConversation=false;
    else record.canResumeLastConversation=!!savedConversation(record);
    record.conversation='ambiguous';return null;
  }
  const boundary=raw.event==='turn_started'||raw.event==='session_started'&&['startup','resume','clear'].includes(raw.startSource??'');
  if(boundary){
    // A delayed callback may still describe activity, but cannot supersede a newer observation.
    if(!record.history[0] || raw.at>=record.history[0].at){
      rememberConversation(record,selected,raw.at);
      record.conversation=record.history.length>1?'ambiguous':'unknown';
    }else if(selected!==record.conversationId)return prior;
  }
  const matching=prior&&prior.session===selected&&isDeepStrictEqual(prior.origin,raw.origin);
  if(raw.event==='session_started'&&(raw.startSource==='compact'||(matching&&prior.turn)))return matching?prior:null;
  if(raw.event==='turn_started'&&(!raw.turn||!isTime(raw.startedAt)))return null;
  if(!boundary&&(!matching||!prior.turn||prior.turn!==raw.turn||prior.startedAt!==raw.startedAt))return prior;
  if(raw.event==='turn_started'&&matching&&prior.startedAt&&raw.startedAt!<=prior.startedAt)return prior;
  if(raw.event==='turn_complete'&&matching&&(prior.state==='idle'||raw.completionSequence&&raw.completionSequence<=prior.completionSequence))return prior;
  const state=raw.event==='turn_started'?'working':raw.event==='session_started'?'ready':raw.event==='turn_interrupted'?'interrupted':
    record.provider==='claude'&&raw.background==='active'?'working':raw.settled&&(record.provider==='codex'||raw.background==='clear')?'idle':'unknown';
  return {resumeId:raw.startSource==='resume'?selected:matching?prior.resumeId:null,origin:raw.origin,session:selected,turn:raw.turn??null,startedAt:raw.startedAt??null,state,seq:raw.seq,at:raw.at,completionSequence:raw.completionSequence??0,background:raw.background};
}
// Only a recorded full tmux identity chooses the stream. No path, pointer or event from this importer enters workflow delivery.
export function importAgentJournal(db:Database.Database,item:LaunchInstance) {
  const record=agentFor(db,item);
  if(!record||record.intent==='stopped'||(record.pendingLaunchId&&record.pendingLaunchId!==item.id)||!item.identity)return;
  const key=streamKey(item.id,item.identity,item.sessionId,item.windowId);if(!key)return;
  const root=record.journalRoot??defaultRoot();
  const cursor=db.prepare('SELECT seq,gap FROM hook_spool_cursors WHERE stream=?').get(key) as {seq:number;gap:string|null}|undefined;
  let seq=cursor?.seq??0;
  let batch;
  try{batch=journalEntries(root,key,seq);}catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT'&&!cursor)return;batch={entries:[],gap:'Unreadable observation journal'};}
  if(!batch.entries.length && (batch.gap??null)===(cursor?.gap??null))return;
  const saved=db.prepare('SELECT value FROM agent_activity WHERE stream=?').get(key) as {value:string}|undefined;
  let observation:Snapshot|null=saved?JSON.parse(saved.value):null;
  let gap=batch.gap;
  let switchObserved=false;
  db.transaction(()=>{
    for(const raw of batch.entries) {
      try{
        if(raw.event==='session_ended' || raw.event==='session_started'&&(['clear','fork'].includes(raw.startSource)||raw.startSource==='resume'&&observation&&raw.session!==observation.session)||
          raw.event==='turn_started'&&observation&&raw.session!==observation.session)switchObserved=true;
        observation=fold(record,item,raw,observation);seq=raw.seq;
      }catch{gap='Invalid observation at '+raw.seq;break;}
    }
    if(gap){record.canResumeLastConversation??=!!savedConversation(record);record.conversation='unknown';record.code='observation-gap';record.detail=gap;}
    else if(record.code==='observation-gap'){record.code='coverage-unverified';record.detail='The available journal was imported. Offline provider coverage is unverified.';}
    record.lastActivity=!gap&&observation?{state:observation.state,at:observation.at}:null;
    db.prepare('INSERT OR REPLACE INTO agent_activity(stream,value) VALUES(?,?)').run(key,JSON.stringify(observation));
    db.prepare('INSERT OR REPLACE INTO hook_spool_cursors(stream,seq,gap) VALUES(?,?,?)').run(key,seq,gap);
    saveAgent(db,record);
  }).immediate();
  if(seq>0)try{acknowledge(root,key,seq);}catch{/* SQLite owns the committed cursor; pruning can resume after another import. */}
  if(!gap&&!switchObserved&&JSON.stringify(observation)!==(saved?.value??'null'))return 'New native activity was journaled. Waiting for current foreground evidence.';
  return gap??(switchObserved?'The selected conversation changed. Waiting for current native turn evidence.':null);
}
export const managedJournalRoot=(dataDir:string)=>join(dataDir,'hook-events');

export function attempt(db:Database.Database, agentId:string, predecessor:string) {
  return db.prepare('SELECT id,status,value FROM recovery_attempts WHERE agent_id=? AND predecessor_launch_id=?').get(agentId,predecessor) as {id:string;status:string;value:string}|undefined;
}
export function claimAttempt(db:Database.Database,record:AgentRecord,id:string,step:string,pending:string|null) {
  db.prepare('INSERT INTO recovery_attempts(id,agent_id,predecessor_launch_id,status,value) VALUES(?,?,?,?,?)')
    .run(id,record.agentId,record.launchId,step,JSON.stringify({pending,at:now()}));
  record.attemptStep=step;
}
export function stepAttempt(db:Database.Database,id:string,step:string) {
  db.prepare('UPDATE recovery_attempts SET status=? WHERE id=?').run(step,id);
}

/** A second listener may already have imported a newer observation. Also check reservations still on disk.
 * Only an absent journal returns undefined. An incomplete or unreadable journal returns null. */
export function currentJournal(db:Database.Database,item:LaunchInstance,record:AgentRecord) {
  const key=streamKey(item.id,item.identity,item.sessionId,item.windowId);
  if(!key)return null;
  const row=db.prepare('SELECT c.seq,c.gap,a.value FROM hook_spool_cursors c LEFT JOIN agent_activity a ON a.stream=c.stream WHERE c.stream=?').get(key) as {seq:number;gap:string|null;value:string|null}|undefined;
  if(row?.gap)return null;
  try {
    const tail=journalEntries(record.journalRoot??defaultRoot(),key,row?.seq??0,1);
    if(tail.gap||tail.entries.length)return null;
    if(!row)return undefined;
    if(!row.value)return null;
    const saved:Snapshot|null=JSON.parse(row.value);
    if(!saved||saved.seq>row.seq||!saved.origin||saved.origin.pid!==item.identity?.panePid||saved.origin.start!==record.cliStart)return null;
    return {key,seq:row.seq,saved};
  }catch(error){return !row&&(error as NodeJS.ErrnoException).code==='ENOENT'?undefined:null;}
}

/** Re-read the disk tail after reading the provider boundary. A cursor by itself can never prove coverage. */
export function coveredActivity(db:Database.Database,item:LaunchInstance,record:AgentRecord,boundary:ActivityBoundary,nativeOnly=false) {
  const journal=currentJournal(db,item,record);
  if(!journal||journal.key!==boundary.key||journal.seq!==boundary.seq||item.identity?.panePid!==boundary.pid||record.cliStart!==boundary.start)return null;
  const {key,seq,saved}=journal;
  if(saved.session!==boundary.id||saved.turn!==boundary.turn||saved.state!==boundary.state)return null;
  if(nativeOnly && saved.state==='idle' && (!saved.turn||!saved.startedAt||
    !(saved.background==='clear'||record.provider==='codex'&&saved.background==='unknown')))return null;
  try {
    const i=item.identity!;
    const liveKey=JSON.stringify([record.provider,i.socketPath,i.serverPid,i.serverStarted,i.paneId,i.panePid,boundary.pid]);
    const live=db.prepare('SELECT value FROM agent_activity WHERE stream=?').get('live:'+liveKey) as {value:string}|undefined;
    const acknowledged=live&&JSON.parse(live.value);
    if(!nativeOnly&&acknowledged?.humanConfirmed&&acknowledged.spool?.key===key&&acknowledged.spool.seq===seq&&
      acknowledged.cliStart===boundary.start&&isTime(acknowledged.updatedAt)&&acknowledged.updatedAt>=saved.at){
      return {...saved,state:'ready' as const,at:acknowledged.updatedAt,detail:acknowledged.provenance==='delegated'
        ?'Readiness was acknowledged under your saved risk permission.':'Readiness was confirmed by you after inspecting the terminal.'};
    }
    return {...saved,detail:'Restored from the current provider process and verified journal boundary.'};
  }catch{return null;}
}
