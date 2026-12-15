import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LaunchBatch, LaunchInstance } from '../src/contracts/launches.ts';
import type { WorktreeRenameConfirm } from '../src/contracts/projects.ts';
import { MockAdapter, mockSessions } from '../src/server/adapters/mock.ts';
import { AgentActivityTracker } from '../src/server/agent-activity.ts';
import { ControlPlane } from '../src/server/control-plane.ts';
import { Controller } from '../src/server/controller.ts';
import { Store } from '../src/server/store.ts';
import { InputAuthority } from '../src/server/input-authority.ts';
import { ProjectCatalog } from '../src/server/projects.ts';
import { LaunchService } from '../src/server/launches.ts';
import { sameAdoptedProgram } from '../src/server/provider-checkpoint.ts';
import { loadConfig } from '../src/server/config.ts';

// Real SQLite; simulated launch execution and explicitly controlled tmux absence evidence.
let directory:string, store:Store, service:LaunchService, original:LaunchBatch;
let absent:boolean|null, listingError:boolean, live:Set<string>, guard:()=>void;
const read=()=>service.batches().find(b=>b.requestId===original.requestId)!;
const input=()=>({projectId:original.items[0]!.projectId,recreateLaunchIds:original.items.map(i=>i.id)});
const confirm=(p:Awaited<ReturnType<LaunchService['preview']>>)=>service.confirm({requestId:p.requestId,previewDigest:p.digest,confirm:true});
const change=(fn:(i:LaunchInstance)=>void)=>{const batch=read();fn(batch.items[0]!);store.db.prepare('UPDATE launches SET value=? WHERE id=?').run(JSON.stringify(batch),batch.requestId);};
beforeEach(async()=>{
  directory=mkdtempSync(join(tmpdir(),'altcli-recovery-'));store=new Store(directory);
  const config=loadConfig({ALTCLI_TOKEN:'a'.repeat(64),ALTCLI_DATA_DIR:directory,ALTCLI_ADAPTER:'mock',ALTCLI_ENABLE_AGENT_LAUNCH:'true'});
  const catalog=new ProjectCatalog(store,config),authority=new InputAuthority(store);
  const project=await catalog.add({path:'/demo/recovery'}),tree=(await catalog.discover([],[]))[0]!.worktrees[0]!;
  absent=true;listingError=false;live=new Set();guard=()=>{};
  service=new LaunchService(config,store,catalog,authority,()=>guard(),async()=>{if(listingError)throw Error('tmux unreadable');return live;},
    {absent:async()=>absent,sessionPanes:async()=>null,kill:async()=>{throw Error('Recovery must never kill a session');}});
  const profile=(await service.profile({label:'CX',executable:'codex',args:['--no-daemon'],adapterHint:'codex',enabled:true}))!;
  original=await confirm(await service.preview({projectId:project.id,items:[{worktreeId:tree.id,profileId:profile.id,count:2}]}));
});
afterEach(()=>{store.close();rmSync(directory,{recursive:true,force:true});});

test('only an unlinked Homebrew upgrade image with the original PID and birth stamp matches an adoption',()=>{
  const root=join(directory,'Caskroom/codex');
  const executable=join(root,'0.175.0/bin/codex'),moved=join(root,'0.175.0.upgrading/bin/codex');
  const item={executable,adopted:{cliPid:'91',start:'original'}};
  const program={pid:'91',start:'original',executable:moved};
  assert.ok(sameAdoptedProgram(item,program));
  assert.ok(!sameAdoptedProgram(item,{...program,pid:'92'}));
  assert.ok(!sameAdoptedProgram(item,{...program,start:'replacement'}));
  assert.ok(!sameAdoptedProgram(item,{...program,executable:join(root,'0.177.3/bin/codex')}));
  assert.ok(!sameAdoptedProgram(item,{...program,executable:moved.replace('0.175','0.176')}));
  mkdirSync(join(moved,'..'),{recursive:true});writeFileSync(moved,'another executable');
  assert.ok(!sameAdoptedProgram(item,program));
  rmSync(moved);
  mkdirSync(join(executable,'..'),{recursive:true});writeFileSync(executable,'restored');
  assert.ok(!sameAdoptedProgram(item,program));
});

for(const provider of ['codex','claude'] as const)test(`unlinked adopted ${provider} without a matching profile uses the installation default only on explicit relaunch`,async()=>{
  const {agentFor,saveAgent}=await import('../src/server/agent-records.ts');
  const saved=service.profiles()[0]!;
  await service.profile({expectedRevision:saved.revision,label:saved.label,executable:saved.executable,args:saved.args,adapterHint:saved.adapterHint,enabled:false},saved.id);
  change(i=>{
    i.adopted={cliPid:'91',start:'original'};
    i.profile={...i.profile,id:i.id,adapterHint:provider,enabled:false,executable:'/old/'+provider,args:[]};
  });
  const source=read().items[0]!,record=agentFor(store.db,source)!,id=crypto.randomUUID();
  record.provider=provider;record.cliStart='original';record.history=[{id,at:source.updatedAt}];saveAgent(store.db,record);
  live.add(source.sessionName);absent=false;
  const body={projectId:source.projectId,recreateLaunchIds:[source.id],relaunch:true,resume:true,conversationIds:{[source.id]:id}};
  await assert.rejects(service.preview(body),{code:'UNKNOWN_ACTIVITY'});
  service.relaunchActivity=(_pane,kind,_tree,pid,port)=>{assert.equal(kind,provider);assert.equal(pid,'91');assert.equal(port,null,'the adoption environment cannot identify the live hook port');return 1;};
  const p=await service.preview(body),item=p.items[0]!;
  assert.equal(item.relaunch?.installedDefault,true);assert.equal(item.relaunch?.exitShell,true);
  assert.equal(item.executable,'/mock/bin/'+provider);
  assert.deepEqual(item.resume?.args,provider==='codex'?['--no-daemon','resume',id]:['--resume',id]);
  service.defaults.save(provider,'/changed/'+provider,0);
  const consent={requestId:p.requestId,previewDigest:p.digest,confirm:true,resume:true,relaunch:true};
  await assert.rejects(service.confirm(consent),{code:'LAUNCH_PREVIEW_CHANGED'});
  assert.equal(service.batches().length,1);
  const fresh=await service.preview(body);
  const result=await service.confirm({...consent,requestId:fresh.requestId,previewDigest:fresh.digest});
  const replacement=result.items[0]!;
  assert.equal(replacement.executable,'/changed/'+provider);
  assert.equal(replacement.identity?.paneId,source.identity?.paneId);
  assert.equal(replacement.adopted,undefined);
  assert.deepEqual(service.currentProfile(replacement),replacement.profile);
  assert.equal(service.profiles().length,1);
});

const codexArgs=['--sandbox','danger-full-access','--ask-for-approval','never','--no-daemon'];
async function unlinkedCodex(previousDefault=false) {
  const {agentFor,saveAgent}=await import('../src/server/agent-records.ts');
  change(i=>{
    if(previousDefault)i.relaunch={paneId:i.identity!.paneId,guard:'previous',installedDefault:true};
    else i.adopted={cliPid:'91',start:'original'};
    i.profile={...i.profile,id:i.id,revision:previousDefault?0:1,enabled:previousDefault,args:previousDefault?['--no-daemon']:[]};
  });
  const source=read().items[0]!,record=agentFor(store.db,source)!,id=crypto.randomUUID();
  record.history=[{id,at:source.updatedAt}];saveAgent(store.db,record);
  live.add(source.sessionName);absent=false;service.relaunchActivity=()=>1;
  const body={projectId:source.projectId,recreateLaunchIds:[source.id],relaunch:true,resume:true,conversationIds:{[source.id]:id}};
  return {source,id,body};
}
for(const previousDefault of [false,true])test(`confirmed Codex relaunch links the matching saved profile and preserves argv (previous default: ${previousDefault})`,async()=>{
  const {source,id,body}=await unlinkedCodex(previousDefault);
  const base=service.profiles()[0]!;
  const fields={label:'CX',executable:'codex',args:codexArgs,adapterHint:'codex',enabled:true};
  const profile=await service.profile({...fields,expectedRevision:base.revision},base.id);
  await service.profile({...fields,label:'Other executable',executable:'/different/bin/codex'});
  await service.profile({...fields,label:'Wrong arguments',args:['--no-daemon','resume','--last']});
  await service.profile({...fields,label:'Shared server',args:[]});
  await service.profile({...fields,label:'Disabled',enabled:false});
  await service.profile({...fields,label:'Helper',purpose:'helper',args:['--no-daemon']});
  const choices=(await service.relaunchOptions(source.id)).profileChoices;
  assert.deepEqual(choices,{profiles:[profile],preferredId:base.id});
  const preview=await service.preview(body),item=preview.items[0]!;
  assert.deepEqual(item.profile,profile);
  assert.deepEqual(item.resume?.args,[...codexArgs,'resume',id]);
  assert.equal(item.relaunch?.installedDefault,undefined);
  assert.deepEqual(read().items[0]!.profile,source.profile);
  const consent={requestId:preview.requestId,previewDigest:preview.digest,confirm:true,resume:true,relaunch:true};
  const replacement=(await service.confirm(consent)).items[0]!;
  assert.equal(service.batches().find(b=>b.requestId===preview.requestId)!.items[0]!.profile.id,base.id);
  assert.deepEqual(service.currentProfile(replacement),profile);
  assert.deepEqual((await service.confirm(consent)).items[0]!.resume?.args,[...codexArgs,'resume',id]);
});
test('multiple Codex profiles require a choice unless exactly one is a confirmed repository default',async()=>{
  const {source,body}=await unlinkedCodex();
  const fields={label:'Second',executable:'codex',args:codexArgs,adapterHint:'codex',enabled:true};
  const second=(await service.profile(fields))!;
  assert.equal((await service.relaunchOptions(source.id)).profileChoices?.preferredId,null);
  await assert.rejects(service.preview(body),{code:'PROFILE_REQUIRED'});
  await assert.rejects(service.preview({...body,profileId:crypto.randomUUID()}),{code:'PROFILE_CHANGED'});
  const explicit=await service.preview({...body,profileId:second.id});
  assert.deepEqual(explicit.items[0]!.profile,second);
  await service.projects.configure({projectId:source.projectId,expectedRevision:1,basePath:source.worktree.root,
    integrationBranch:'main',launchDefaults:[{profileId:second.id,count:1}]});
  assert.equal((await service.relaunchOptions(source.id)).profileChoices?.preferredId,second.id);
  const preview=await service.preview(body);
  assert.deepEqual(preview.items[0]!.profile,second);
  await service.profile({...fields,expectedRevision:second.revision,args:['--no-daemon']},second.id);
  await assert.rejects(service.confirm({requestId:preview.requestId,previewDigest:preview.digest,confirm:true,resume:true,relaunch:true}),{code:'LAUNCH_PREVIEW_CHANGED'});
  assert.equal(service.batches().length,1);
  assert.equal(store.db.prepare('SELECT 1 FROM launch_reservations').get(),undefined);
});

test('same-pane relaunch requires fresh idle evidence, a saved ID and separate consent',async()=>{
  const {agentFor,saveAgent}=await import('../src/server/agent-records.ts');
  const source=original.items[0]!,record=agentFor(store.db,source)!;
  const id=crypto.randomUUID(),unknown=crypto.randomUUID(),at=source.updatedAt;
  record.history=[{id:unknown,at},{id,at}];saveAgent(store.db,record);
  absent=false;live.add(source.sessionName);
  let revision=1,saved=true;
  service=new LaunchService(service.config,store,service.projects,service.authority,service.guard,service.sessionNames,service.cleanupHost,{
    saved:(_provider,target)=>target===id&&saved?true:null,
  });
  const body={projectId:source.projectId,recreateLaunchIds:[source.id],relaunch:true,resume:true,conversationIds:{[source.id]:id}};
  await assert.rejects(service.preview(body),{code:'UNKNOWN_ACTIVITY'});
  await service.authority.acquire(async()=>{
    await assert.rejects(service.relaunchOptions(source.id),{code:'UNKNOWN_ACTIVITY'});
    service.relaunchActivity=()=>revision;
    await assert.rejects(service.relaunchOptions(source.id),{code:'MANUAL_INPUT_HELD'});
    await assert.rejects(service.preview(body),{code:'MANUAL_INPUT_HELD'});
  },[source.worktree.indexPath]);
  assert.deepEqual(await service.relaunchOptions(source.id),{current:null,conversations:[{id,at}]});
  await assert.rejects(service.preview({...body,conversationIds:{[source.id]:unknown}}),{code:'CONVERSATION_UNSAVED'});
  await assert.rejects(service.preview({...body,recreateLaunchIds:original.items.map(i=>i.id)}),{code:'RELAUNCH_TARGET'});
  const p=await service.preview(body),consent={requestId:p.requestId,previewDigest:p.digest,confirm:true,resume:true,relaunch:true};
  assert.deepEqual(p.items[0]!.resume,{conversationId:id,args:['--no-daemon','resume',id],environment:'current'});
  await assert.rejects(service.confirm({...consent,relaunch:undefined}),{code:'LAUNCH_PREVIEW_CHANGED'});
  revision++;
  await assert.rejects(service.confirm(consent),{code:'RELAUNCH_CHANGED'});
  const second=await service.preview(body),confirmed={...consent,requestId:second.requestId,previewDigest:second.digest};
  saved=false;await assert.rejects(service.confirm(confirmed),{code:'CONVERSATION_UNSAVED'});
  assert.equal(service.batches().length,1);
  saved=true;
  const batch=await service.confirm(confirmed),replacement=batch.items[0]!;
  assert.equal(replacement.sessionId,source.sessionId);assert.equal(replacement.windowId,source.windowId);
  assert.equal(replacement.identity!.paneId,source.identity!.paneId);
  assert.notEqual(replacement.identity!.panePid,source.identity!.panePid);
  assert.equal((await service.confirm(confirmed)).requestId,batch.requestId);
  assert.equal(service.batches().length,2);assert.ok(!read().items[0]!.closed);
  assert.equal(agentFor(store.db,source)!.pendingLaunchId,replacement.id);
  assert.ok(store.db.prepare('SELECT 1 FROM launch_reservations').get());
  service.evidence.current=async i=>({id,pid:i.identity!.panePid,start:'Mon Dec  7 12:15:01 2026'});
  Object.defineProperty(service,'verify',{value:async()=>({dead:false})});
  await service.observePending();
  assert.ok(read().items[0]!.closed);assert.equal(agentFor(store.db,replacement)!.conversationId,id);
  assert.equal(store.db.prepare('SELECT 1 FROM launch_reservations').get(),undefined);
});

test('same-pane relaunch accepts unverified activity only on explicit request and rechecks it at confirmation',async()=>{
  const {agentFor,saveAgent}=await import('../src/server/agent-records.ts');
  const {AppError}=await import('../src/core/errors.ts');
  const source=original.items[0]!,record=agentFor(store.db,source)!;
  const id=crypto.randomUUID(),at=source.updatedAt;
  record.history=[{id,at}];saveAgent(store.db,record);
  absent=false;live.add(source.sessionName);
  service=new LaunchService(service.config,store,service.projects,service.authority,service.guard,service.sessionNames,service.cleanupHost,{
    saved:(_provider,target)=>target===id?true:null,
  });
  let working=false;const accepted:boolean[]=[];
  service.relaunchActivity=(_pane,_kind,_tree,_pid,_port,unverified)=>{
    accepted.push(unverified);
    if(working)throw new AppError('AGENT_BUSY','The agent is still working.',409);
    if(!unverified)throw new AppError('UNKNOWN_ACTIVITY','AltCLI cannot verify that Codex is idle.',409);
    return 1;
  };
  const body={projectId:source.projectId,recreateLaunchIds:[source.id],relaunch:true,resume:true,conversationIds:{[source.id]:id}};
  await assert.rejects(service.relaunchOptions(source.id),{code:'UNKNOWN_ACTIVITY'});
  await assert.rejects(service.preview(body),{code:'UNKNOWN_ACTIVITY'});
  await assert.rejects(service.preview({...body,unverifiedActivity:false}),{code:'RELAUNCH_TARGET'});
  await assert.rejects(service.preview({...body,relaunch:undefined,unverifiedActivity:true}),{code:'RELAUNCH_TARGET'});
  assert.deepEqual(await service.relaunchOptions(source.id,true),{current:null,conversations:[{id,at}]});
  const p=await service.preview({...body,unverifiedActivity:true});
  assert.equal(p.items[0]!.relaunch?.unverifiedActivity,true);
  const consent={requestId:p.requestId,previewDigest:p.digest,confirm:true,resume:true,relaunch:true};
  // Acceptance never covers a reported working turn, even after the preview.
  working=true;accepted.length=0;
  await assert.rejects(service.confirm(consent),{code:'AGENT_BUSY'});
  assert.deepEqual(accepted,[true]);
  assert.equal(service.batches().length,1);
  working=false;accepted.length=0;
  const batch=await service.confirm(consent),replacement=batch.items[0]!;
  assert.equal(replacement.relaunch?.unverifiedActivity,true);
  assert.ok(accepted.length>0 && accepted.every(Boolean),'every recheck keeps the accepted scope');
  assert.equal(replacement.identity!.paneId,source.identity!.paneId);
  assert.equal(agentFor(store.db,source)!.pendingLaunchId,replacement.id);
});

for(const scenario of ['managed','adopted','repeated'])test(`plain Send binds a relaunched agent in its original pane (${scenario})`,async()=>{
  const {agentFor,saveAgent}=await import('../src/server/agent-records.ts');
  if(scenario==='adopted')change(i=>{i.adopted={cliPid:'91',start:'original'};});
  const source=read().items[0]!,record=agentFor(store.db,source)!,id=crypto.randomUUID();
  record.history=[{id,at:source.updatedAt}];saveAgent(store.db,record);
  const adapter=new MockAdapter(),plane=new ControlPlane(new Controller(service.config,store,adapter));
  adapter.foreground=async s=>s.identity.panePid;
  const groupState=async()=>{
    const {groups,sessions}=await plane.state(),group=groups.find(g=>g.repository===source.worktree.root)!;
    const members=sessions.filter(s=>group.members.includes(s.id));
    return {group,members,registrations:Object.fromEntries(members.map(s=>[s.id,s.registrationId]))};
  };
  const before=await groupState(),old=before.members.find(s=>s.identity.paneId===source.identity!.paneId)!;
  const other=before.members.find(s=>s.id!==old.id)!;
  await plane.selectGroup(before.group.id,{expectedRevision:before.group.revision,members:before.group.members,registrations:before.registrations});
  live.add(source.sessionName);absent=false;
  service=new LaunchService(service.config,store,service.projects,service.authority,service.guard,service.sessionNames,service.cleanupHost,{
    current:async i=>({id,pid:i.identity!.panePid,start:'Mon Dec  7 12:15:01 2026'}),
  });
  service.relaunchActivity=()=>1;
  Object.defineProperty(service,'verify',{value:async()=>({dead:false})});
  let current=source;
  for(let n=0;n<(scenario==='repeated'?2:1);n++){
    const preview=await service.preview({projectId:source.projectId,recreateLaunchIds:[current.id],relaunch:true,resume:true,conversationIds:{[current.id]:id}});
    const batch=await service.confirm({requestId:preview.requestId,previewDigest:preview.digest,confirm:true,resume:true,relaunch:true});
    current=batch.items[0]!;
    assert.throws(()=>store.saveSession({...old,id:'pending',identity:current.identity!}),{code:'DUPLICATE_PANE'});
    await service.observePending();
  }
  const identity=current.identity!;
  assert.throws(()=>store.saveSession({...old,id:'other',identity:{...identity,panePid:'999'}}),{code:'DUPLICATE_PANE'});
  const {group,members,registrations}=await groupState();
  const peer=members.find(s=>s.id!==other.id);
  assert.ok(peer);
  assert.deepEqual(peer.identity,identity);
  const recipient=scenario==='repeated'?peer:other;
  const sent=await plane.submitStandalone({requestId:crypto.randomUUID(),agentId:recipient.id,groupId:group.id,
    groupRevision:group.revision,registrations,policy:'peer',text:'Review the plan',confirmReady:true});
  assert.equal(sent.status,'delivered');
  assert.deepEqual([...adapter.output.keys()],[recipient.id]);
  assert.deepEqual(store.sessions().find(s=>s.id===old.id),old);
  assert.deepEqual(store.sessions().find(s=>s.id===peer.id),peer);
  assert.equal((await plane.state()).panes.find(p=>p.identity.paneId===identity.paneId)?.registeredAs,peer.id);
  assert.throws(()=>store.saveSession({...peer,id:'duplicate'}),{code:'DUPLICATE_PANE'});
  if(recipient===peer){
    const turn=plane.workflow.execution(sent.id)!;
    const hook={source:'codex' as const,commandId:sent.id,prompt:turn.wireText,sessionId:id,sourceTurnId:crypto.randomUUID(),
      identity,paneId:identity.paneId,socketPath:identity.socketPath,cliPid:identity.panePid,startedAt:new Date().toISOString()};
    await plane.recordEvent({...hook,event:'turn_started'});
    await plane.recordEvent({...hook,event:'turn_interrupted',settled:false,backgroundState:'unknown'});
    assert.equal(plane.workflow.execution(sent.id)!.status,'interrupted');
  }
});

test('main recovery is explicit, retires only the missing records, and duplicate confirmations cannot launch twice',async()=>{
  const p=await service.preview(input());assert.deepEqual(p.blockers,[]);assert.equal(p.items[0]!.branch,'main');
  assert.ok(read().items.every(i=>!i.closed));assert.equal(service.batches().length,1);
  const [a,b]=await Promise.all([confirm(p),confirm(p)]);
  assert.equal(a.requestId,b.requestId);assert.equal(service.batches().length,2);
  assert.ok(read().items.every(i=>i.closed&&'recoveryId' in i.closed&&i.closed.recoveryId===a.requestId));
  assert.ok(a.items.every(i=>i.id!==i.recreates!.launchId&&i.status==='running'));
  assert.equal(store.db.prepare('SELECT 1 FROM launch_reservations').get(),undefined);
  await assert.rejects(service.preview(input()),/not verified missing/);
});
test('a branch rename cannot take a label inherited by a replacement before registration',async()=>{
  const plane=new ControlPlane(new Controller(service.config,store,new MockAdapter()));
  const source=original.items[0]!,other=original.items[1]!,from=other.sessionName,to='CX-next';
  const {sessions}=await plane.state();
  const retired=sessions.find(s=>s.identity.paneId===source.identity!.paneId)!;
  const survivor=sessions.find(s=>s.identity.paneId===other.identity!.paneId)!;
  await plane.rename(retired.id,{label:to,expectedLabel:retired.label,expectedRegistrationId:retired.registrationId});
  store.saveSession(survivor);
  const replacement=(await confirm(await service.preview({projectId:source.projectId,recreateLaunchIds:[source.id]}))).items[0]!;
  assert.equal((await plane.state()).sessions.find(s=>s.identity.paneId===replacement.identity!.paneId)?.label,to);
  assert.ok(!store.sessions().some(s=>s.identity.paneId===replacement.identity!.paneId));
  const renames=await plane.launches.plannedRenames(other.worktreeId,'next');
  await plane['followBranchRename']({worktreeId:other.worktreeId,worktree:other.worktree,branch:'main',newBranch:'next'} as WorktreeRenameConfirm,renames);
  assert.equal(read().items[1]!.sessionName,to);
  const after=(await plane.state()).sessions;
  assert.equal(after.find(s=>s.id===survivor.id)?.label,from);
  assert.equal(after.find(s=>s.identity.paneId===replacement.identity!.paneId)?.label,to);
});
for(const evidence of [false,null])test(`present or unknown sessions cannot be recreated (${evidence})`,async()=>{
  absent=evidence;await assert.rejects(service.preview(input()),/not verified missing/);
  assert.equal(service.batches().length,1);assert.ok(read().items.every(i=>!i.closed));
});
test('absence is rechecked at confirmation; no partial retirement when one session changes',async()=>{
  const p=await service.preview(input());absent=null;
  await assert.rejects(confirm(p),/no longer verified missing/);assert.ok(read().items.every(i=>!i.closed));
});
test('read-only missing inspection fails closed when tmux cannot be listed',async()=>{
  const {agentFor,saveAgent}=await import('../src/server/agent-records.ts');
  service.config.mode='tmux';service.config.tmuxSocket=original.items[0]!.identity!.socketPath;
  for(const item of original.items){const record=agentFor(store.db,item)!;record.endpoint=service.config.tmuxSocket;saveAgent(store.db,record);}
  assert.deepEqual(await service.missingSessions(),original.items.map(i=>i.id));
  listingError=true;await assert.rejects(service.missingSessions(),/unreadable/);
  service.config.mode='mock';
  const p=await service.preview(input());assert.ok(p.blockers.length);await assert.rejects(confirm(p));
  assert.ok(read().items.every(i=>!i.closed));
});
test('a live name taken after preview refuses recreation',async()=>{
  const p=await service.preview(input());live.add(p.items[0]!.sessionName);
  await assert.rejects(confirm(p),/name is now in use/);assert.equal(service.batches().length,1);
});
test('a changed historical record, profile or checkout invalidates recreation consent',async()=>{
  const p=await service.preview(input());change(i=>{i.message='Inspected by another client';});
  await assert.rejects(confirm(p),/original launch/);
  const q=await service.preview(input()),profile=original.items[0]!.profile;
  await service.profile({expectedRevision:profile.revision,label:'Updated',executable:'codex',args:['--no-daemon'],adapterHint:'codex',enabled:true},profile.id);
  await assert.rejects(confirm(q),/profile/);
  change(i=>{i.worktree={...i.worktree,indexPath:'/changed/index'};});
  await assert.rejects(service.preview(input()),/checkout changed/);
});
test('unresolved reservations and run ownership are preserved',async()=>{
  guard=()=>{throw Error('A run owns this checkout');};
  assert.match((await service.preview(input())).blockers.join(' '),/run owns/);guard=()=>{};
  const p=await service.preview(input());
  store.db.prepare('INSERT INTO launch_reservations(index_path,launch_id) VALUES(?,?)').run(original.items[0]!.worktree.indexPath,original.requestId);
  await assert.rejects(confirm(p),/launch/i);
  assert.ok(read().items.every(i=>!i.closed));assert.ok(store.db.prepare('SELECT 1 FROM launch_reservations').get());
});
test('different previews cannot recreate the same sessions twice',async()=>{
  const [a,b]=await Promise.all([service.preview(input()),service.preview(input())]);
  const results=await Promise.allSettled([confirm(a),confirm(b)]);
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);assert.equal(service.batches().length,2);
});
test('missing profiles and duplicate launch IDs refuse without changing history',async()=>{
  await assert.rejects(service.preview({...input(),recreateLaunchIds:[original.items[0]!.id,original.items[0]!.id]}),/distinct/);
  const profile=original.items[0]!.profile;await service.profile({expectedRevision:profile.revision},profile.id,true);
  await assert.rejects(service.preview(input()),/enabled profile/);assert.equal(service.batches().length,1);
});

for(const siblingOnly of [false,true])test(`an in-flight inspection preserves recreation, siblingOnly=${siblingOnly}`,async()=>{
  let finish!:()=>void;
  Object.defineProperty(service,'verify',{value:()=>new Promise((_resolve,reject)=>{finish=()=>reject(Error('Original session disappeared'));})});
  service.config.mode='tmux';
  const inspecting=service.inspect(original.items[0]!.id);
  service.config.mode='mock';
  const ids=siblingOnly?[original.items[1]!.id]:original.items.map(i=>i.id);
  const replacement=await confirm(await service.preview({...input(),recreateLaunchIds:ids}));
  finish();const observed=await inspecting;
  assert.equal(!!observed.closed,!siblingOnly,'inspection must return the current record');
  assert.ok(read().items.filter(i=>ids.includes(i.id)).every(i=>i.closed&&'recoveryId' in i.closed&&i.closed.recoveryId===replacement.requestId));
});

for(const observed of [true,false])test(`historical Codex resume requires an explicit UUID and retains ownership after restart (launch observed: ${observed})`,async()=>{
  const {agentFor,saveAgent}=await import('../src/server/agent-records.ts');
  const source=original.items[0]!, id='00000000-0000-4000-8000-000000000001';
  const record=agentFor(store.db,source)!;record.conversationId=id;record.history=[{id,at:new Date().toISOString()}];saveAgent(store.db,record);
  const request={projectId:source.projectId,recreateLaunchIds:[source.id],resume:true};
  await assert.rejects(service.preview(request),/exact historical/);
  const preview=await service.preview({...request,conversationIds:{[source.id]:id}});
  assert.deepEqual(preview.items[0]!.resume!.args,['--no-daemon','resume',id]);
  assert.equal(preview.items[0]!.sessionName,source.sessionName);
  await assert.rejects(confirm(preview),/Preview again/);
  const batch=await service.confirm({requestId:preview.requestId,previewDigest:preview.digest,confirm:true,resume:true}),replacement=batch.items[0]!;
  assert.equal(replacement.agentId,source.agentId);assert.equal(replacement.generation,2);
  assert.ok(!read().items[0]!.closed);assert.ok(store.db.prepare('SELECT 1 FROM launch_reservations').get());
  if(!observed){
    // Only the placeholder identity survived a lost respawn reply.
    replacement.placeholder={...replacement.identity!,panePid:'9'};replacement.identity=null;
    replacement.phase='executing';replacement.status='uncertain';
    store.db.prepare('UPDATE launches SET value=? WHERE id=?').run(JSON.stringify(batch),batch.requestId);
  }
  const revived=new LaunchService(service.config,store,service.projects,service.authority,service.guard,service.sessionNames,service.cleanupHost);
  const inspect=async()=>{await revived.observePending();return revived.recoveryViews().find(r=>r.agentId===record.agentId)!;};
  const early=await inspect();
  assert.equal(early.code,observed?'verifying':'uncertain');
  assert.match(early.detail,observed?/Waiting for native resume evidence/:/Replacement startup is unverified/);
  store.db.prepare("UPDATE launches SET value=json_set(value,'$.createdAt',?) WHERE id=?").run(new Date(Date.now()-91000).toISOString(),batch.requestId);
  const state=await inspect();
  assert.equal(state.code,observed?'awaiting-provider':'uncertain');
  assert.match(state.detail,observed?/could not verify the selected Codex thread/:/Replacement startup is unverified/);
  assert.equal(state.pendingLaunchId,replacement.id);assert.equal(state.status,'awaiting-provider');
  assert.ok(store.db.prepare('SELECT 1 FROM launch_reservations').get());
  await assert.rejects(revived.reconcile(replacement.id,{requestId:crypto.randomUUID(),note:'Inspected',confirmInspected:true,expectedDigest:'changed'}));
  await revived.reconcile(replacement.id,{requestId:crypto.randomUUID(),note:'Inspected original and replacement',confirmInspected:true,expectedDigest:state.stateDigest});
  assert.equal(store.db.prepare('SELECT 1 FROM launch_reservations').get(),undefined);
  assert.equal(revived.recoveryViews().find(r=>r.agentId===record.agentId)!.conversation,'unknown');
  if(observed)return;
  // The replacement never reached a pane: the agent keeps its verified-missing original, resumable by hand only.
  const kept=revived.recoveryViews().find(r=>r.agentId===record.agentId)!;
  assert.equal(kept.launchId,source.id);assert.equal(kept.pendingLaunchId,null);assert.equal(kept.code,'replacement-reconciled');
  assert.ok(!read().items[0]!.closed);
  const host=new LaunchService(service.config,store,service.projects,service.authority,service.guard,service.sessionNames,service.cleanupHost,{});
  host.config.autoRecovery=false;await host.runRecovery();
  host.config.autoRecovery=true;await host.runRecovery();
  assert.equal(host.batches().length,2,'automatic recovery never retries a reconciled replacement');
  assert.equal(host.recoveryViews().find(r=>r.agentId===record.agentId)!.code,'replacement-reconciled');
  const again=await host.preview({...request,conversationIds:{[source.id]:id}});
  const resumed=(await host.confirm({requestId:again.requestId,previewDigest:again.digest,confirm:true,resume:true})).items[0]!;
  assert.equal(resumed.recreates!.launchId,source.id);assert.equal(agentFor(store.db,source)!.pendingLaunchId,resumed.id);
});
test('a stopped agent resumes a saved conversation only by an explicit owner confirmation',async()=>{
  const {agentFor,saveAgent,stopIntent}=await import('../src/server/agent-records.ts');
  const source=original.items[0]!,id=crypto.randomUUID(),cleanup=crypto.randomUUID();
  const record=agentFor(store.db,source)!;record.history=[{id,at:new Date().toISOString()}];stopIntent(record,'cleanup',cleanup);saveAgent(store.db,record);
  const done=()=>change(i=>{i.cleanup={requestId:cleanup,digest:'0'.repeat(64),status:'done',acknowledgedAt:new Date().toISOString()};i.status='reconciled';i.closed={cleanupId:cleanup,at:new Date().toISOString()};});
  done();change(i=>{i.closed={recoveryId:crypto.randomUUID(),at:new Date().toISOString()};});
  await assert.rejects(service.preview({projectId:source.projectId,recreateLaunchIds:[source.id],resume:true,conversationIds:{[source.id]:id}}),/not verified missing/,'a replaced launch is not reopened');
  done();
  const host=new LaunchService(service.config,store,service.projects,service.authority,service.guard,service.sessionNames,service.cleanupHost,{});
  host.config.autoRecovery=true;await host.runRecovery();
  assert.equal(host.batches().length,1,'automatic recovery never reopens a stop');
  await assert.rejects(host.preview({projectId:source.projectId,recreateLaunchIds:[source.id]}),/not verified missing/);
  const preview=await host.preview({projectId:source.projectId,recreateLaunchIds:[source.id],resume:true,conversationIds:{[source.id]:id}});
  assert.deepEqual(preview.blockers,[]);assert.equal(preview.items[0]!.sessionName,source.sessionName);
  const batch=await host.confirm({requestId:preview.requestId,previewDigest:preview.digest,confirm:true,resume:true}),resumed=batch.items[0]!;
  const reopened=agentFor(store.db,source)!;
  assert.equal(reopened.intent,'running');assert.equal(reopened.stoppedBy,null);assert.equal(reopened.pendingLaunchId,resumed.id);
  assert.equal(resumed.recreates!.launchId,source.id);
  resumed.placeholder=resumed.identity;resumed.identity=null;resumed.phase='executing';resumed.status='uncertain';
  store.db.prepare('UPDATE launches SET value=? WHERE id=?').run(JSON.stringify(batch),batch.requestId);
  await host.observePending();
  const pending=host.recoveryViews().find(r=>r.agentId===record.agentId)!;
  await host.reconcile(resumed.id,{requestId:crypto.randomUUID(),note:'Checked the host',confirmInspected:true,expectedDigest:pending.stateDigest});
  const stopped=agentFor(store.db,source)!;
  assert.equal(stopped.intent,'stopped');assert.equal(stopped.stoppedBy?.id,cleanup);
  await host.runRecovery();assert.equal(host.batches().length,2);
  const retry=await host.preview({projectId:source.projectId,recreateLaunchIds:[source.id],resume:true,conversationIds:{[source.id]:id}});
  assert.deepEqual(retry.blockers,[]);assert.equal(retry.items[0]!.sessionName,source.sessionName);
});

test('the saved conversation restores once under its last name, with missing IDs left for inspection',async()=>{
  const {agentFor,saveAgent}=await import('../src/server/agent-records.ts');
  const first=original.items[0]!, id=crypto.randomUUID(), older=crypto.randomUUID();
  const record=agentFor(store.db,first)!;
  record.conversationId=id;record.history=[{id,at:original.createdAt},{id:older,at:new Date(0).toISOString()}];
  record.sessionName='review-desk';saveAgent(store.db,record);
  const restarted=()=>new LaunchService(service.config,store,service.projects,service.authority,service.guard,service.sessionNames,service.cleanupHost,{});
  const host=restarted();
  host.config.autoRecovery=false;await host.runRecovery();
  assert.equal(host.batches().length,1);
  assert.equal(host.recoveryViews().find(r=>r.launchId===first.id)?.code,'recovery-disabled');
  host.config.autoRecovery=true;
  await Promise.all([host.runRecovery(),host.runRecovery()]);
  assert.equal(host.batches().length,2);
  const replacement=host.batches()[1]!.items[0]!;
  assert.deepEqual(replacement.resume?.args,['--no-daemon','resume',id]);
  assert.equal(replacement.sessionName,'review-desk');assert.deepEqual(replacement.worktree,first.worktree);
  assert.equal(host.recoveryViews().find(r=>r.launchId===original.items[1]!.id)?.code,'selection-unavailable');
  await restarted().runRecovery();assert.equal(host.batches().length,2);
  assert.equal(agentFor(store.db,first)!.pendingLaunchId,replacement.id);
  assert.ok(store.db.prepare('SELECT 1 FROM launch_reservations').get());
});

test('the Claude transcript check allows a saved conversation from another project and an unreadable store',async()=>{
  const {savedTranscript}=await import('../src/server/provider-checkpoint.ts');
  const id=crypto.randomUUID(),environment={HOME:directory},projects=join(directory,'.claude','projects');
  const current=join(projects,'-repo'),other=join(projects,'-other-repo'),file=id+'.jsonl';
  mkdirSync(current,{recursive:true});mkdirSync(other);
  const saved=()=>savedTranscript('claude',id,environment,'/repo');
  assert.equal(saved(),false);
  writeFileSync(join(current,file),'{}');assert.equal(saved(),true);rmSync(join(current,file));
  writeFileSync(join(other,file),'{}');assert.notEqual(saved(),false,'Claude can resolve a previously opened UUID across projects');
  rmSync(projects,{recursive:true});symlinkSync('projects',projects);
  assert.equal(saved(),null,'an unreadable directory cannot establish absence');
});

test('the Codex transcript check requires a regular rollout file in active or archived history',async()=>{
  const {savedTranscript}=await import('../src/server/provider-checkpoint.ts');
  const id=crypto.randomUUID(),home=join(directory,'codex'),name='rollout-2026-12-09T00-00-00-'+id+'.jsonl';
  const saved=()=>savedTranscript('codex',id,{HOME:directory,CODEX_HOME:home},'/repo');
  for(const folder of [join(home,'sessions','2026','12','09'),join(home,'archived_sessions')]){
    mkdirSync(folder,{recursive:true});const file=join(folder,name);
    mkdirSync(file);assert.equal(saved(),false);rmSync(file,{recursive:true});
    writeFileSync(file,'{}');assert.equal(saved(),true);rmSync(file);
  }
});

test('a saved conversation the CLI never wrote is not resumed, automatically or by hand',async()=>{
  const {agentFor,saveAgent}=await import('../src/server/agent-records.ts');
  const [unsaved,saved]=original.items;assert.ok(unsaved&&saved);
  const ids=new Map<string,string>(),asked:string[]=[];
  for(const item of original.items){
    const record=agentFor(store.db,item)!,id=crypto.randomUUID();ids.set(item.id,id);
    record.conversationId=id;record.history=[{id,at:original.createdAt}];saveAgent(store.db,record);
  }
  service.config.autoRecovery=true;
  // Neither CLI writes a transcript before the first turn, so a live-observed ID can have nothing to resume.
  const missing=new Set([ids.get(unsaved.id)]);
  const host=new LaunchService(service.config,store,service.projects,service.authority,service.guard,service.sessionNames,service.cleanupHost,{
    saved:(provider,id,_environment,cwd)=>{asked.push(`${provider} ${id} ${cwd}`);return !missing.has(id);}});
  await assert.rejects(host.preview({projectId:unsaved.projectId,recreateLaunchIds:[unsaved.id],resume:true,conversationIds:{[unsaved.id]:ids.get(unsaved.id)!}}),
    {code:'CONVERSATION_UNSAVED',message:/no saved transcript/});
  const request={projectId:saved.projectId,recreateLaunchIds:[saved.id],resume:true,conversationIds:{[saved.id]:ids.get(saved.id)!}};
  const preview=await host.preview(request);missing.add(ids.get(saved.id));
  await assert.rejects(host.confirm({requestId:preview.requestId,previewDigest:preview.digest,confirm:true,resume:true}),{code:'CONVERSATION_UNSAVED'});
  assert.equal(host.batches().length,1);assert.equal(store.db.prepare('SELECT 1 FROM launch_reservations').get(),undefined);
  missing.delete(ids.get(saved.id));await host.runRecovery();
  assert.deepEqual(host.batches().slice(1).flatMap(b=>b.items).map(i=>i.recreates?.launchId),[saved.id]);
  const record=agentFor(store.db,unsaved)!;
  assert.equal(record.pendingLaunchId,null);assert.equal(record.status,'needs-inspection');assert.equal(record.code,'CONVERSATION_UNSAVED');
  assert.ok(asked.includes(`codex ${ids.get(unsaved.id)} ${unsaved.worktree.root}`));
});

test('occupied names, stopped intent and conflicting selections survive repeated recovery checks',async()=>{
  const {agentFor,saveAgent}=await import('../src/server/agent-records.ts');
  const [conflict,occupied]=original.items;
  assert.ok(conflict&&occupied);
  for(const item of original.items){
    const record=agentFor(store.db,item)!,id=crypto.randomUUID();
    record.conversationId=id;record.history=[{id,at:original.createdAt}];
    if(item.id===conflict.id)record.conversation='ambiguous';
    saveAgent(store.db,record);
  }
  live.add(occupied.sessionName);service.config.autoRecovery=true;
  const host=new LaunchService(service.config,store,service.projects,service.authority,service.guard,service.sessionNames,service.cleanupHost,{});
  await host.runRecovery();await host.runRecovery();
  assert.equal(host.batches().length,1);
  assert.match(agentFor(store.db,occupied)!.detail,/name/i);
  assert.equal(agentFor(store.db,conflict)!.code,'selection-unavailable');
  host.stopAgent(occupied.id,'close',crypto.randomUUID());live.clear();
  await host.runRecovery();assert.equal(host.batches().length,1);
});

test('resume argument tables reject selectors, positional prompts and ambiguous values',async()=>{
  const {resumeArguments}=await import('../src/core/policy.ts');const id=crypto.randomUUID();
  for(const args of [['--no-daemon','prompt'],['--no-daemon','resume'],['--no-daemon','--last'],['--no-daemon','-m','--last'],['-m','model']])
    assert.equal(resumeArguments({adapterHint:'codex',executable:'codex',args},id),null);
  for(const arg of ['-r','--resume','-c','--continue','--session-id','--fork-session','-p','--print','--bg','prompt'])
    assert.equal(resumeArguments({adapterHint:'claude',executable:'claude',args:[arg]},id),null);
  assert.deepEqual(resumeArguments({adapterHint:'claude',executable:'claude',args:['--effort','high']},id),['--effort','high','--resume',id]);
});

test('two agents with one profile and checkout reserve one batch and keep distinct UUIDs',async()=>{
  const ids=new Map(original.items.map(item=>[item.id,crypto.randomUUID()]));
  const {agentFor,saveAgent}=await import('../src/server/agent-records.ts');
  for(const item of original.items){
    const record=agentFor(store.db,item)!, id=ids.get(item.id)!;
    record.conversationId=id;record.history=[{id,at:original.createdAt}];saveAgent(store.db,record);
  }
  service.config.autoRecovery=true;
  const adapter=new LaunchService(service.config,store,service.projects,service.authority,service.guard,service.sessionNames,service.cleanupHost,{});
  await adapter.runRecovery();
  const batch=adapter.batches()[1]!;
  assert.deepEqual(batch.items.map(i=>[i.recreates!.launchId,i.resume!.conversationId,i.sessionName]),
    original.items.map(i=>[i.id,ids.get(i.id),i.sessionName]));
  assert.equal(adapter.recoveryViews().filter(r=>r.pendingLaunchId).length,2);
  await adapter.runRecovery();
  assert.equal(adapter.batches().length,2);
  assert.deepEqual(store.db.prepare('SELECT launch_id FROM launch_reservations').get(),{launch_id:batch.requestId});
});

// These agents have saved conversations and independently confirmed missing tmux sessions.
async function recoverableAgents(extraCheckouts:string[],count:number) {
  const {agentFor,saveAgent}=await import('../src/server/agent-records.ts');
  const profile=service.profiles()[0]!,sources=[...original.items];
  for(const item of sources)live.add(item.sessionName);
  for(const path of extraCheckouts){
    const project=await service.projects.add({path});
    const tree=(await service.projects.discover([],[])).find(p=>p.id===project.id)!.worktrees[0]!;
    const preview=await service.preview({projectId:project.id,items:[{worktreeId:tree.id,profileId:profile.id,count}]});
    const batch=await confirm(preview);sources.push(...batch.items);
    for(const item of batch.items)live.add(item.sessionName);
  }
  live.clear();
  for(const item of sources){
    const record=agentFor(store.db,item)!,id=crypto.randomUUID();
    record.conversationId=id;record.history=[{id,at:original.createdAt}];saveAgent(store.db,record);
  }
  service.config.autoRecovery=true;
  return sources;
}

const extraCheckouts=['/demo/two','/demo/three','/demo/four','/demo/five'];
for(const scenario of [
  {name:'earlier replacements to confirm instead of blocking agents past the launch limit',paths:extraCheckouts,count:2,lastBatch:2},
  {name:'the first batch on the same checkout even with a free global slot',paths:['/demo/recovery'],count:5,lastBatch:1},
])test('startup recovery waits for '+scenario.name,async()=>{
  const sources=await recoverableAgents(scenario.paths,scenario.count);
  let confirmed=false,pauses=0;
  const host=new LaunchService(service.config,store,service.projects,service.authority,service.guard,service.sessionNames,service.cleanupHost,{
    current:async(i,record)=>confirmed&&record.pendingLaunchId===i.id?{id:i.resume!.conversationId,pid:i.identity!.panePid,start:'Wed Dec  9 19:12:49 2026'}:null});
  Object.defineProperty(host,'verify',{value:async()=>({dead:false})});
  Object.defineProperty(host,'pause',{value:async()=>{pauses++;confirmed=true;}});
  await host.runRecovery();
  const records=host.recoveryViews();
  assert.deepEqual(records.map(r=>r.agentId).sort(),sources.map(i=>i.agentId??i.id).sort());
  assert.deepEqual(records.filter(r=>r.status!=='restored').map(r=>[r.sessionName,r.code,r.detail]),[]);
  assert.ok(pauses>0);
  const last=sources.slice(-scenario.lastBatch).map(i=>i.id);
  assert.ok(host.batches().some(b=>b.items.length===last.length&&b.items.every(i=>i.recreates&&last.includes(i.recreates.launchId))),'the last agents launch as one batch');
});

test('startup recovery stops waiting when no earlier replacement can confirm',async t=>{
  const {agentFor}=await import('../src/server/agent-records.ts');
  const sources=await recoverableAgents([...extraCheckouts,'/demo/six'],2);
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  let waited=0;
  const host=new LaunchService(service.config,store,service.projects,service.authority,service.guard,service.sessionNames,service.cleanupHost,{current:async()=>null});
  Object.defineProperty(host,'verify',{value:async()=>({dead:false})});
  Object.defineProperty(host,'pause',{value:async(ms:number)=>{waited+=ms;t.mock.timers.tick(ms);}});
  await host.runRecovery();
  const records=sources.map(item=>agentFor(store.db,item)!);
  assert.equal(records.filter(r=>r.pendingLaunchId).length,8);
  assert.deepEqual(records.filter(r=>!r.pendingLaunchId).map(r=>r.code),Array(4).fill('RECOVERY_BLOCKED'));
  assert.equal(waited,90_000,'later checkouts share the original replacements’ confirmation window');
});

test('schema 24 migration preserves a unique predecessor and fails closed on a fork in copied launch data',async()=>{
  const replacement=await confirm(await service.preview(input()));
  const copy=mkdtempSync(join(tmpdir(),'altcli-migrate-'));
  try{
    await store.db.backup(join(copy,'altcli.sqlite3'));
    const {default:Database}=await import('better-sqlite3');
    const db=new Database(join(copy,'altcli.sqlite3'));
    try{
      const batch=structuredClone(replacement);
      for(const item of batch.items){delete item.agentId;delete item.generation;}
      batch.items.push({...batch.items[1]!,id:crypto.randomUUID()});
      db.prepare('UPDATE launches SET value=? WHERE id=?').run(JSON.stringify(batch),batch.requestId);
      db.exec('DELETE FROM agent_records; PRAGMA user_version=24');
      db.prepare('INSERT INTO launch_reservations(index_path,launch_id) VALUES(?,?)').run(batch.items[0]!.worktree.indexPath,batch.requestId);
    }finally{db.close();}
    const migrated=new Store(copy);
    try{
      const {agentRecords}=await import('../src/server/agent-records.ts');
      const records=agentRecords(migrated.db);
      assert.equal(records.find(r=>r.launchId===replacement.items[0]!.id)?.agentId,original.items[0]!.id);
      assert.equal(records.filter(r=>r.code==='conflict').length,2);
      assert.ok(migrated.db.prepare('SELECT 1 FROM launch_reservations').get());
    }finally{migrated.close();}
  }finally{rmSync(copy,{recursive:true,force:true});}
});

for(const background of ['clear','active'] as const)test(`listeners share activity without granting idle, including after restart (background ${background})`, async t => {
  const {agentFor,importAgentJournal,saveAgent}=await import('../src/server/agent-records.ts');
  const {finish,reserve,streamKey}=await import('../src/server/observation-spool.mjs');
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const adapter=new MockAdapter(), session={...mockSessions()[0]!,cliPid:'10',registrationId:crypto.randomUUID(),worktree:null};
  adapter.foregrounds.set(session.id,session.cliPid);
  change(i=>{i.identity=session.identity;i.sessionId='$5';i.windowId='@3';});
  const item=read().items[0]!,agent=agentFor(store.db,item)!,origin={pid:session.cliPid,start:'Mon Dec  7 12:15:01 2026'};
  agent.cliStart=origin.start;agent.journalRoot=join(directory,'hook-events');saveAgent(store.db,agent);
  const key=streamKey(item.id,item.identity,item.sessionId,item.windowId)!;
  const listener=()=>new AgentActivityTracker(adapter,undefined,store.db);
  const sender=listener(),viewer=listener(),quiet=listener();
  const plane=new ControlPlane(new Controller(service.config,store,adapter));
  assert.equal(viewer.read(session,true).lastReported,null);
  t.mock.timers.tick(1);
  viewer.confirmReady(session,null);
  assert.equal(sender.read(session,true).state,'ready');
  assert.equal(sender.read(session).state,'unknown');
  t.mock.timers.tick(1);
  assert.equal(listener().read(session,true).lastReported,'ready');
  const startedAt=new Date().toISOString(),sessionId=crypto.randomUUID();
  for(const event of ['turn_started','turn_complete'] as const){
    const settled=event==='turn_complete',at=new Date().toISOString();
    const backgroundState=settled?background:undefined;
    const spool=finish(reserve(agent.journalRoot,key),{event,origin,provider:'codex',session:sessionId,turn:'one',startedAt,settled,at,background:backgroundState});
    importAgentJournal(store.db,item);
    const offline=listener().read(session,true);
    assert.equal(offline.state,'unknown');
    assert.equal(offline.lastReported,settled?'idle':'working');
    assert.equal(quiet.reportedBusy(session),false,'an older live receipt cannot override a newer journal entry');
    await sender.record({source:'codex',event,sessionId,sourceTurnId:'one',startedAt,settled,spool,backgroundState,
      identity:session.identity,cliPid:session.cliPid,paneId:session.identity.paneId,socketPath:session.identity.socketPath},session);
    assert.equal(viewer.read(session,true).state,settled?'idle':'working');
    // A finished turn can have active background work even while the display reads idle.
    if(!settled||background==='active')await assert.rejects(plane.launches.relaunchOptions(item.id,true),{code:'AGENT_BUSY'});
    else {
      await assert.rejects(plane.launches.relaunchOptions(item.id),{code:'UNKNOWN_ACTIVITY'});
      await plane.launches.relaunchOptions(item.id,true);
    }
    assert.equal(viewer.settledTurn(session),false);
    assert.equal(viewer.settledForGit(session),false);
    assert.equal(quiet.hasSharedReport(session),true);
    assert.equal(quiet.settledTurn(session),false);
    t.mock.timers.tick(1);
  }
  const restarted=listener(),history=restarted.read(session,true);
  assert.equal(restarted.hasSharedReport(session),false);
  assert.equal(history.state,'unknown');
  assert.equal(history.lastReported,'idle');
  assert.equal(restarted.read(session).state,'unknown');
  assert.throws(()=>restarted.confirmReady(session,null),/Activity changed/);
  assert.equal(restarted.read({...session,cliPid:'11'},true).lastReported,undefined);
  const afterRestart=new ControlPlane(new Controller(service.config,store,adapter));
  await afterRestart.launches.relaunchOptions(item.id,true); // Dated history alone is not a current report.
  const boundary={id:sessionId,...origin,key,seq:2,state:'idle',turn:'one'};
  Object.defineProperty(afterRestart.launches,'evidence',{value:{activityBoundary:async()=>boundary}});
  await afterRestart.launches.refreshDisplay([session.identity]);
  if(background==='active')await assert.rejects(afterRestart.launches.relaunchOptions(item.id,true),{code:'AGENT_BUSY'});
  else await assert.rejects(afterRestart.launches.relaunchOptions(item.id),{code:'UNKNOWN_ACTIVITY'});
  reserve(agent.journalRoot,key); // An unfinished journal entry invalidates the restored boundary.
  await afterRestart.launches.refreshDisplay([session.identity]);
  assert.equal(agentFor(store.db,item)?.code,'observation-gap');
  assert.equal(restarted.read(session,true).lastReported,undefined);
  await afterRestart.launches.relaunchOptions(item.id,true);
  const pending=agentFor(store.db,item)!;
  pending.pendingLaunchId=crypto.randomUUID();saveAgent(store.db,pending);
  assert.equal(quiet.reportedBusy(session),background==='active','the original CLI remains protected until exit');
  pending.cliStart='Mon Dec  7 12:15:02 2026';saveAgent(store.db,pending);
  assert.equal(quiet.reportedBusy(session),false,'a report for a prior process cannot block a replacement');
});

test('a ready mark cannot erase reported background work on an unsettled Codex turn',async()=>{
  const adapter=new MockAdapter(),session={...mockSessions()[0]!,cliPid:'10',registrationId:crypto.randomUUID(),worktree:null};
  adapter.foregrounds.set(session.id,session.cliPid);
  const tracker=new AgentActivityTracker(adapter),{identity,cliPid}=session;
  const hook={source:'codex' as const,identity,cliPid,paneId:identity.paneId,socketPath:identity.socketPath,
    sessionId:crypto.randomUUID(),sourceTurnId:'one',startedAt:new Date().toISOString()};
  await tracker.record({...hook,event:'turn_started'},session);
  await tracker.record({...hook,event:'turn_complete',settled:false,backgroundState:'active'},session);
  const activity=tracker.read(session,true);
  assert.equal(activity.state,'unknown');
  assert.throws(()=>tracker.confirmReady(session,activity.updatedAt),{code:'AGENT_BUSY'});
  assert.equal(tracker.reportedBusy(session),true);
});

test('a quiet writer needs independent coverage through the exact native completion in its launch journal',async()=>{
  const {agentFor,importAgentJournal,saveAgent}=await import('../src/server/agent-records.ts');
  const {finish,reserve,streamKey}=await import('../src/server/observation-spool.mjs');
  const session={...mockSessions()[0]!,cliPid:'10',registrationId:crypto.randomUUID(),worktree:original.items[0]!.worktree};
  change(i=>{i.identity=session.identity;i.sessionId='$5';i.windowId='@3';});
  const item=read().items[0]!,agent=agentFor(store.db,item)!,origin={pid:session.cliPid,start:'Mon Dec  7 12:15:01 2026'};
  const root=join(directory,'hook-events'),key=streamKey(item.id,item.identity,item.sessionId,item.windowId)!;
  agent.cliStart=origin.start;agent.journalRoot=root;saveAgent(store.db,agent);
  const id=crypto.randomUUID(),at=new Date().toISOString(),turn='source-turn';
  const event={at,provider:'codex',origin,session:id,turn,startedAt:at};
  const completion={event:'turn_complete' as const,source:'codex' as const,sessionId:id,sourceTurnId:turn,startedAt:at,
    paneId:session.identity.paneId,socketPath:session.identity.socketPath,identity:session.identity,cliPid:session.cliPid,spool:{key,seq:2}};
  assert.deepEqual(await service.recoveryActivity(session,completion,item),{blocker:'No hook journal was recorded. Check that the hooks are enabled.'});
  finish(reserve(root,key),{...event,event:'turn_started'});
  finish(reserve(root,key),{...event,event:'turn_complete',settled:true,background:'unknown'});
  importAgentJournal(store.db,item);
  const unsupported=await service.recoveryActivity(session,completion,item);
  assert.ok(unsupported && 'blocker' in unsupported && unsupported.blocker.includes('Codex thread lock'));
  const boundary={...origin,id,key,seq:2,turn,state:'idle' as const};
  const qualified=new LaunchService(service.config,store,service.projects,service.authority,guard,service.sessionNames,
    service.cleanupHost,{activityBoundary:async()=>boundary});
  const proof=await qualified.recoveryActivity(session,completion,item);
  assert.ok(proof && 'state' in proof && proof.state==='idle');
  assert.deepEqual(await qualified.recoveryActivity(session,{...completion,spool:{key,seq:1}},item),
    {blocker:'The journal does not match the saved completion receipt.'});
  assert.deepEqual(await qualified.recoveryActivity(session,{...completion,completionSequence:1},item),
    {blocker:'The journal does not match the saved completion receipt.'});
  assert.equal(await qualified.recoveryActivity({...session,cliPid:'11'},completion,item),null);
  const pending=reserve(root,key);
  assert.equal(await qualified.recoveryActivity(session,completion,item),null,'a new reservation invalidates the proof before import');
  importAgentJournal(store.db,item);
  assert.equal(await qualified.recoveryActivity(session,completion,item),null,'a journal gap blocks even matching provider data');
  finish(pending,{...event,event:'turn_complete',turn:'other',settled:true,background:'clear'});
  importAgentJournal(store.db,item);
  assert.equal(await qualified.recoveryActivity(session,completion,item),null,'a stale provider boundary cannot cover a later event');
  change(i=>{i.adopted={cliPid:'10',start:origin.start};});
  const adopted=await qualified.recoveryActivity(session,completion,read().items[0]);
  assert.ok(adopted && 'blocker' in adopted && adopted.blocker.includes('adopted'));
});

test('only a contiguous journal and exact provider boundary publish activity, including a human acknowledgement',async()=>{
  const {agentFor,coveredActivity,importAgentJournal,savedConversation,saveAgent}=await import('../src/server/agent-records.ts');
  const {finish,reserve,streamKey}=await import('../src/server/observation-spool.mjs');
  const item=original.items[0]!;
  item.sessionId='$5';item.windowId='@3';item.identity={paneId:'%8',panePid:'41',serverPid:'42',serverStarted:'55',socketPath:'/tmux/test'};
  store.db.prepare('UPDATE launches SET value=? WHERE id=?').run(JSON.stringify(original),original.requestId);
  const agent=agentFor(store.db,item)!, origin={pid:'41',start:'Mon Dec  7 12:15:01 2026'};
  agent.cliStart=origin.start;agent.journalRoot=join(directory,'hook-events');saveAgent(store.db,agent);
  const root=agent.journalRoot!,key=streamKey(item.id,item.identity,item.sessionId,item.windowId)!;
  const id=crypto.randomUUID(),b=crypto.randomUUID(),at=new Date().toISOString();
  const event={at,name:'saved-name',provider:'codex',origin,session:id};
  const boundary={id,...origin,key,seq:1,state:'ready' as const,turn:null};
  finish(reserve(root,key),{...event,event:'session_started',startSource:'resume'});
  importAgentJournal(store.db,item);
  assert.equal(coveredActivity(store.db,item,agent,boundary)?.state,'ready');
  const liveKey=JSON.stringify(['codex','/tmux/test','42','55','%8','41','41']);
  store.db.prepare('INSERT INTO agent_activity(stream,value) VALUES(?,?)').run('live:'+liveKey,
    JSON.stringify({humanConfirmed:true,provenance:'human',cliStart:origin.start,updatedAt:at,spool:{key,seq:1}}));
  assert.match(coveredActivity(store.db,item,agent,boundary)!.detail,/confirmed by you/);
  const pending=reserve(root,key);
  assert.equal(coveredActivity(store.db,item,agent,boundary),null);
  importAgentJournal(store.db,item);assert.equal(agentFor(store.db,item)?.code,'observation-gap');
  finish(pending,{...event,event:'turn_started',turn:'native-1',startedAt:at});
  importAgentJournal(store.db,item);
  const working={...boundary,seq:2,state:'working' as const,turn:'native-1'};
  assert.equal(coveredActivity(store.db,item,agent,working)?.state,'working');
  store.db.prepare("UPDATE agent_activity SET value=json_set(value,'$.spool.seq',2) WHERE stream=?").run('live:'+liveKey);
  assert.equal(coveredActivity(store.db,item,agent,working)?.state,'ready');
  assert.equal(coveredActivity(store.db,item,agent,working,true)?.state,'working');
  const plane=new ControlPlane(new Controller(service.config,store,new MockAdapter()));
  Object.defineProperty(plane.launches,'evidence',{value:{activityBoundary:async()=>working}});
  await plane.launches.refreshDisplay([item.identity]);
  await assert.rejects(plane.launches.relaunchOptions(item.id,true),{code:'AGENT_BUSY'});
  assert.equal(coveredActivity(store.db,item,agent,{...working,start:'different'}),null);
  assert.equal(coveredActivity(store.db,item,agent,{...working,turn:'missed'}),null);
  assert.equal(coveredActivity(store.db,item,agent,{...working,state:'idle'}),null);
  assert.equal(coveredActivity(store.db,item,agent,{...working,key:'another-stream'}),null);
  finish(reserve(root,key),{...event,event:'session_started',session:b,startSource:'clear'});
  finish(reserve(root,key),{...event,event:'turn_complete',turn:'native-1',startedAt:at,settled:true});
  importAgentJournal(store.db,item);
  assert.deepEqual(agentFor(store.db,item)?.history.map(h=>h.id),[b,id]);
  assert.equal(agentFor(store.db,item)?.conversation,'ambiguous');
  assert.equal(coveredActivity(store.db,item,agent,{...boundary,seq:4}),null);
  assert.equal(coveredActivity(store.db,item,agent,{...boundary,id:b,seq:4})?.state,'ready');
  const selection=()=>savedConversation(agentFor(store.db,item)!);
  assert.equal(selection()?.id,b,'a confirmed switch supersedes older history');
  finish(reserve(root,key),{...event,at:new Date(0).toISOString(),event:'session_started',startSource:'resume'});
  importAgentJournal(store.db,item);assert.equal(selection()?.id,b,'a delayed older callback cannot select a different ID');
  finish(reserve(root,key),{...event,event:'session_started',startSource:'fork'});
  importAgentJournal(store.db,item);assert.equal(selection(),null,'an explicit unresolved fork blocks automatic resume');
  finish(reserve(root,key),{...event,event:'turn_started',session:b,turn:'native-2',startedAt:at});
  finish(reserve(root,key),{...event,event:'session_ended',session:b});
  importAgentJournal(store.db,item);assert.equal(selection()?.id,b,'ending the last observed session keeps its saved restore target');
  assert.deepEqual(store.db.prepare('SELECT count(*) AS n FROM events').get(),{n:0});
});

for(const lostReply of [false,true])test(`Codex resume confirms the requested foreground thread and keeps its group (lost reply: ${lostReply})`,async()=>{
  const {agentFor,saveAgent}=await import('../src/server/agent-records.ts');
  const {idOf}=await import('../src/server/ids.ts');
  const source=original.items[0]!,requestId=crypto.randomUUID();
  const record=agentFor(store.db,source)!;
  record.history=[{id:requestId,at:new Date().toISOString()}];saveAgent(store.db,record);
  const key=(i:LaunchInstance)=>idOf('agent',[i.identity,i.worktree.root]);
  store.saveGroup({id:'fixture',name:'Reviewers',repository:source.worktree.root,cwd:source.worktree.root,members:[key(source)],revision:1,createdAt:source.updatedAt,legacyPairId:null});
  // The replacement's foreground process holds the requested thread. Codex records no resume callback in the journal.
  let foregroundId=requestId;
  const adapter=new LaunchService(service.config,store,service.projects,service.authority,service.guard,service.sessionNames,service.cleanupHost,{
    current:async i=>({id:foregroundId,pid:i.identity!.panePid,start:'Mon Dec  7 12:15:01 2026'}),
  });
  Object.defineProperty(adapter,'verify',{value:async()=>({dead:false})});
  const preview=await adapter.preview({projectId:source.projectId,recreateLaunchIds:[source.id],resume:true,conversationIds:{[source.id]:requestId}});
  const batch=await adapter.confirm({requestId:preview.requestId,previewDigest:preview.digest,confirm:true,resume:true});
  const pending=batch.items[0]!,expectedMember=key(pending);
  if(lostReply){
    const identity=pending.identity!;
    adapter.cleanupHost.sessionPanes=async()=>[{...identity,sessionId:pending.sessionId!,sessionName:pending.sessionName,windowId:pending.windowId!,
      marker:pending.id,command:'codex',cwd:pending.worktree.root,dead:false,linked:false}];
    pending.placeholder={...identity,panePid:'9'};pending.identity=null;pending.phase='executing';
    store.db.prepare('UPDATE launches SET value=? WHERE id=?').run(JSON.stringify(batch),batch.requestId);
    foregroundId=crypto.randomUUID();
    await adapter.observePending();
    assert.equal(adapter.batches().find(b=>b.requestId===batch.requestId)!.items[0]!.identity,null,'a different thread cannot identify an unobserved replacement');
    assert.ok(store.db.prepare('SELECT 1 FROM launch_reservations').get());
    assert.deepEqual(store.groups()[0]!.members,[key(source)]);
    foregroundId=requestId;
  }
  await adapter.observePending();
  const view=adapter.recoveryViews().find(r=>r.agentId===record.agentId)!;
  assert.equal(view.status,'restored');assert.equal(view.conversationId,requestId);assert.equal(view.conversation,'verified');
  assert.equal(store.db.prepare('SELECT 1 FROM launch_reservations').get(),undefined);
  assert.deepEqual(store.groups()[0]!.members,[expectedMember]);
});

test('a resumed CLI that exits is reported with its exit status at once and keeps the checkout reserved',async()=>{
  const {agentFor,saveAgent}=await import('../src/server/agent-records.ts');
  const source=original.items[0]!,id=crypto.randomUUID();
  const record=agentFor(store.db,source)!;record.history=[{id,at:new Date().toISOString()}];saveAgent(store.db,record);
  const adapter=new LaunchService(service.config,store,service.projects,service.authority,service.guard,service.sessionNames,service.cleanupHost,{current:async()=>null});
  Object.defineProperty(adapter,'verify',{value:async()=>({dead:true})});
  const preview=await adapter.preview({projectId:source.projectId,recreateLaunchIds:[source.id],resume:true,conversationIds:{[source.id]:id}});
  const pending=(await adapter.confirm({requestId:preview.requestId,previewDigest:preview.digest,confirm:true,resume:true})).items[0]!;
  const identity=pending.identity!,exit={status:1,signal:null,at:new Date().toISOString()};
  const pane={...identity,sessionId:pending.sessionId!,sessionName:pending.sessionName,windowId:pending.windowId!,
    marker:pending.id,command:'exited',cwd:pending.worktree.root,dead:true,linked:false,exit};
  adapter.cleanupHost.sessionPanes=async()=>[{...pane,sessionId:'$other'}];
  await adapter.observePending();
  assert.equal(agentFor(store.db,pending)!.lastExit,null);
  adapter.cleanupHost.sessionPanes=async()=>[pane];
  await adapter.observePending();
  const exited=agentFor(store.db,pending)!;
  assert.equal(exited.status,'needs-inspection');assert.deepEqual(exited.lastExit,exit);
  // A later journal import may replace the display code after tmux removes the pane.
  exited.code='observation-gap';saveAgent(store.db,exited);
  adapter.cleanupHost.sessionPanes=async()=>null;
  await adapter.observePending();
  const view=adapter.recoveryViews().find(r=>r.agentId===record.agentId)!;
  assert.equal(view.status,'needs-inspection');assert.equal(view.code,'replacement-exited');
  assert.match(view.detail,/Codex process exited with status 1/);assert.deepEqual(view.lastExit,exit);
  assert.equal(view.pendingLaunchId,pending.id);assert.ok(store.db.prepare('SELECT 1 FROM launch_reservations').get());
});

test('a mismatched foreground conversation holds its owner until a fresh adoption carries the group membership',async()=>{
  const {agentFor,saveAgent}=await import('../src/server/agent-records.ts');
  const {idOf}=await import('../src/server/ids.ts');
  const source=original.items[0]!,requestId=crypto.randomUUID(),observedId=crypto.randomUUID();
  const record=agentFor(store.db,source)!;
  record.history=[{id:requestId,at:new Date().toISOString()}];saveAgent(store.db,record);
  const key=(i:LaunchInstance)=>idOf('agent',[i.identity,i.worktree.root]);
  store.saveGroup({id:'fixture',name:'Reviewers',repository:source.worktree.root,cwd:source.worktree.root,members:[key(source)],revision:1,createdAt:source.updatedAt,legacyPairId:null});
  const adapter=new LaunchService(service.config,store,service.projects,service.authority,service.guard,service.sessionNames,service.cleanupHost,{
    current:async i=>({id:observedId,pid:i.identity!.panePid,start:'Mon Dec  7 12:15:01 2026'}),
  });
  Object.defineProperty(adapter,'verify',{value:async()=>({dead:false})});
  const preview=await adapter.preview({projectId:source.projectId,recreateLaunchIds:[source.id],resume:true,conversationIds:{[source.id]:requestId}});
  const pending=(await adapter.confirm({requestId:preview.requestId,previewDigest:preview.digest,confirm:true,resume:true})).items[0]!;
  await adapter.observePending();
  const view=adapter.recoveryViews().find(r=>r.agentId===record.agentId)!;
  assert.equal(view.status,'conversation-mismatch');
  assert.ok(store.db.prepare('SELECT 1 FROM launch_reservations').get());
  await assert.rejects(adapter.adopt(record.agentId,{expectedDigest:view.stateDigest,conversationId:requestId,confirm:true}),/verified/);
  assert.deepEqual(store.groups()[0]!.members,[key(source)]);
  await adapter.adopt(record.agentId,{expectedDigest:view.stateDigest,conversationId:observedId,confirm:true});
  const restoredBatch=adapter.batches().find(batch=>batch.items.some(item=>item.id===pending.id))!;
  for(const expectedDigest of [view.stateDigest,undefined]){
    await assert.rejects(adapter.reconcile(pending.id,{requestId:crypto.randomUUID(),confirmInspected:true,note:'Examined the replacement',expectedDigest}),{code:'RECOVERY_CHANGED'});
  }
  assert.deepEqual(adapter.batches().find(batch=>batch.requestId===restoredBatch.requestId),restoredBatch);
  assert.deepEqual(store.groups()[0]!.members,[key(pending)]);
  assert.equal(adapter.recoveryViews().find(r=>r.agentId===record.agentId)?.conversationId,observedId);
  assert.equal(store.db.prepare('SELECT 1 FROM launch_reservations').get(),undefined);
});

test('a settled launch that never recorded a session is not reclassified, alerted or reported as an expected agent',async()=>{
  const {agentFor,saveAgent}=await import('../src/server/agent-records.ts');
  const {deriveLaunch}=await import('../src/server/attention/sources.ts');
  change(i=>Object.assign(i,{status:'failed',phase:'reserved',identity:null,placeholder:null,sessionId:null,windowId:null}));
  const [never,missing]=read().items as [LaunchInstance,LaunchInstance];
  const adapter=new LaunchService(service.config,store,service.projects,service.authority,service.guard,service.sessionNames,service.cleanupHost,{});
  await adapter.runRecovery();
  assert.equal(agentFor(store.db,never)?.status,'checking');assert.equal(deriveLaunch(store.db,never),null);
  assert.equal(agentFor(store.db,missing)?.status,'needs-inspection');assert.ok(deriveLaunch(store.db,missing));
  // A status recorded before this rule cannot keep an alert that no cleanup or reconciliation can settle.
  const stale=agentFor(store.db,never)!;stale.status='needs-inspection';saveAgent(store.db,stale);
  assert.equal(deriveLaunch(store.db,never),null);
  assert.deepEqual(adapter.recoveryViews().map(r=>r.launchId),[missing.id]);
  // An uncertain creation is still reported until its launch is inspected.
  change(i=>Object.assign(i,{status:'uncertain',phase:'creating'}));
  assert.deepEqual(adapter.recoveryViews().map(r=>r.launchId).sort(),[never.id,missing.id].sort());
});

test('a historical removal repairs agents launched before it, and a later launch keeps running',async()=>{
  const {agentFor}=await import('../src/server/agent-records.ts');
  const {deriveLaunch}=await import('../src/server/attention/sources.ts');
  const source=original.items[0]!,requestId=crypto.randomUUID(),at=new Date(Date.parse(original.createdAt)+1).toISOString();
  store.saveWorktreeRemoval({input:{projectId:source.projectId,worktreeId:source.worktreeId,requestId,worktree:source.worktree,branch:'task',head:source.head,
    targetRef:'refs/heads/main',targetHead:source.head,integratedBy:'ancestry',integratedCommit:source.head,confirm:true},status:'removed',message:'Removed.',updatedAt:at});
  await new Promise(resolve=>setTimeout(resolve,5));
  const later=(await service.confirm(await service.preview({projectId:source.projectId,items:[{worktreeId:source.worktreeId,profileId:source.profile.id,count:1}]}).then(p=>({requestId:p.requestId,previewDigest:p.digest,confirm:true})))).items[0]!;
  const adapter=new LaunchService(service.config,store,service.projects,service.authority,service.guard,service.sessionNames,service.cleanupHost,{});
  await adapter.runRecovery();
  for(const item of original.items){
    const record=agentFor(store.db,item)!;
    assert.equal(record.intent,'stopped');assert.deepEqual(record.stoppedBy,{kind:'removal',id:requestId,at});assert.equal(deriveLaunch(store.db,item),null);
  }
  assert.equal(agentFor(store.db,later)?.intent,'running');
});
