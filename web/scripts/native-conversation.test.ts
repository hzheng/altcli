// Installed-provider probe. The model, settings, user home, hook endpoint and tmux server are disposable.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdtemp, mkdir, open, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { LaunchService, type RecoveryEvidence } from '../src/server/launches.ts';
import { loadConfig,resolveExecutable } from '../src/server/config.ts';
import { Store } from '../src/server/store.ts';
import { ProjectCatalog } from '../src/server/projects.ts';
import { InputAuthority } from '../src/server/input-authority.ts';
import { createRunner,listPanes } from '../src/server/adapters/tmux.ts';
import { agentFor, saveAgent } from '../src/server/agent-records.ts';
import { finish, reserve, streamKey } from '../src/server/observation-spool.mjs';
import { foregroundCheckpoint, launchProcess } from '../src/server/provider-checkpoint.ts';
import { codexConversation, conflictingWriters } from '../src/server/codex-conversation.ts';
import { sessionNamesOf } from '../src/core/session-names.ts';
import { claudeReleaseVersion } from '../src/core/policy.ts';

test('installed Claude automatically resumes saved conversations after tmux loss and retains ownership through its native handshake',async t=>{
  const launcher=resolveExecutable('claude');
  const cli=launcher && await realpath(launcher);
  if(!cli||!claudeReleaseVersion(cli)){t.skip('Requires a native Claude installation');return;}
  const dir=await realpath(await mkdtemp(join(tmpdir(),'ac-restore-'))),repo=join(dir,'repo'),provider=join(dir,'claude');
  await mkdir(repo);await mkdir(provider);
  const envBefore={...process.env};
  let modelRequests=0;
  const mock=createServer(async(req,res)=>{
    for await(const chunk of req)void chunk;
    if(!req.url?.includes('/messages')){res.writeHead(404).end();return;}
    modelRequests++;
    const events=[{type:'message_start',message:{type:'message',role:'assistant',model:'haiku',id:'msg_probe',content:[],usage:{input_tokens:1,output_tokens:0}}},
      {type:'content_block_start',index:0,content_block:{type:'text',text:''}},{type:'content_block_delta',index:0,delta:{type:'text_delta',text:'Finished.'}},
      {type:'content_block_stop',index:0},{type:'message_delta',delta:{stop_reason:'end_turn'},usage:{output_tokens:2}},{type:'message_stop'}];
    res.writeHead(200,{'Content-Type':'text/event-stream'}).end(events.map(e=>'event: '+e.type+'\ndata: '+JSON.stringify(e)+'\n\n').join(''));
  });
  mock.listen(0,'127.0.0.1');await once(mock,'listening');
  const base='http://127.0.0.1:'+(mock.address() as {port:number}).port;
  Object.assign(process.env,{PATH:[dirname(process.execPath),'/opt/homebrew/bin','/usr/bin','/bin'].join(':'),HOME:dir,CLAUDE_CONFIG_DIR:provider,CODEX_HOME:dir,ALTCLI_ENV:join(dir,'hook.env'),ALTCLI_URL:base});
  await writeFile(join(dir,'.gitconfig'),'[protocol]\n allow = never\n');
  await writeFile(process.env.ALTCLI_ENV!,'ALTCLI_TOKEN='+'a'.repeat(64)+'\n',{mode:0o600});
  const hook=fileURLToPath(new URL('../../hooks/altcli-turn-complete.sh',import.meta.url));
  const groups=[{hooks:[{type:'command',command:"'"+hook.replaceAll("'","'\\''")+"' claude",timeout:10}]}];
  await writeFile(join(provider,'settings.json'),JSON.stringify({env:{ANTHROPIC_BASE_URL:base,ANTHROPIC_API_KEY:'disposable-probe',CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1'},
    hooks:{SessionStart:groups,UserPromptSubmit:groups,Stop:groups,SessionEnd:groups}}));
  await writeFile(join(provider,'.claude.json'),JSON.stringify({hasCompletedOnboarding:true,customApiKeyResponses:{approved:['disposable-probe'],rejected:[]},projects:{[repo]:{hasTrustDialogAccepted:true}}}));
  const config=loadConfig({ALTCLI_TOKEN:'a'.repeat(64),ALTCLI_DATA_DIR:join(dir,'db'),ALTCLI_TMUX_SOCKET:join(dir,'t.sock'),ALTCLI_ENABLE_AGENT_LAUNCH:'true',ALTCLI_ENABLE_AUTO_RECOVERY:'true'});
  const run=createRunner('tmux',config.tmuxSocket),store=new Store(config.dataDir),projects=new ProjectCatalog(store,config);
  const service=(evidence?:RecoveryEvidence)=>new LaunchService(config,store,projects,new InputAuthority(store),()=>{},async()=>sessionNamesOf(await listPanes(run)),undefined,evidence);
  async function until(check:()=>Promise<boolean>,detail:()=>string){
    for(let i=0;i<120;i++){if(await check())return;await wait(125);}assert.fail(detail());
  }
  try {
    const git=(...args:string[])=>execFileSync('git',['-C',repo,'-c','user.name=Test','-c','user.email=test@example.invalid','-c','commit.gpgsign=false','-c','core.hooksPath=/dev/null',...args],{stdio:'ignore'});
    git('init','-b','main');git('commit','--allow-empty','-m','Fixture');
    const project=await projects.add({path:repo}),tree=(await projects.discover([],[]))[0]!.worktrees[0]!;
    const original=service(),profile=(await original.profile({label:'Claude',executable:cli,args:['--model','haiku'],adapterHint:'claude',enabled:true}))!;
    const preview=await original.preview({projectId:project.id,items:[{profileId:profile.id,worktreeId:tree.id,count:2}]});
    const launched=await original.confirm({requestId:preview.requestId,previewDigest:preview.digest,confirm:true});
    const item=launched.items[0]!;
    const views=()=>JSON.stringify(original.recoveryViews().map(r=>[r.status,r.code,r.detail,r.history.length,r.lastActivity]));
    await until(async()=>{original.importObservations();return !!original.recoveryViews()[0]!.history.length;},views);
    const id=original.recoveryViews()[0]!.history[0]!.id;
    for(const agent of launched.items){
      await run(['send-keys','-t',agent.identity!.paneId,'-l','hello']);await wait(350);await run(['send-keys','-t',agent.identity!.paneId,'Enter']);
    }
    await until(async()=>{original.importObservations();return original.recoveryViews().every(r=>r.lastActivity?.state==='idle');},views);
    await until(async()=>{original.importObservations();return original.recoveryViews().every(r=>r.history.length>0);},views);
    const record=agentFor(store.db,item)!;
    const current=await foregroundCheckpoint(item,record);
    assert.equal(current?.id,id);
    // A registry entry for this PID and conversation still cannot confirm a different executable version.
    const other=join(dir,'other','sessions');
    await mkdir(other,{recursive:true});
    await writeFile(join(other,item.identity!.panePid+'.json'),JSON.stringify({
      version:'0.0.0',pid:Number(item.identity!.panePid),procStart:current!.start,cwd:repo,
      tmux:item.sessionName+':'+item.windowId+'.'+item.identity!.paneId,kind:'interactive',entrypoint:'cli',sessionId:id,
    }),{mode:0o600});
    assert.equal(await foregroundCheckpoint(item,{...record,environment:{...record.environment,CLAUDE_CONFIG_DIR:dirname(other)}}),null);
    const namesAndPids=()=>run(['list-panes','-a','-F','#{session_name} #{pane_id} #{pane_pid}']);
    const inventory=await namesAndPids(),requests=modelRequests;
    const quiet=service();await quiet.runRecovery();
    assert.equal(await namesAndPids(),inventory);
    assert.equal(modelRequests,requests);
    assert.equal(quiet.batches().length,1);
    assert.deepEqual(quiet.recoveryViews().map(r=>r.status),['reused','reused']);
    assert.equal(new Set(quiet.recoveryViews().map(r=>r.conversationId)).size,2);
    const writer={id:item.id,label:'Claude',agentType:'claude' as const,identity:item.identity!,cliPid:current!.pid,
      worktree:item.worktree,repository:repo,expectedCommand:'claude',relayPrompt:'relay',registrationId:crypto.randomUUID(),registeredAt:new Date().toISOString()};
    const launch=await quiet.verifyRestartWriter(writer);
    const proof=await quiet.recoveryActivity(writer,undefined,launch);
    assert.ok(proof && 'blocker' in proof && proof.blocker.includes('Claude Code session registry'));
    await assert.rejects(quiet.verifyRestartWriter({...writer,cliPid:'1'}),/foreground process.*Claude/);
    const reservation=reserve(record.journalRoot!,streamKey(item.id,item.identity,item.sessionId,item.windowId)!);
    await assert.rejects(quiet.verifyRestartWriter(writer),/Claude.*gap in its hook journal/);
    finish(reservation,{event:'none',at:new Date().toISOString()});
    await quiet.verifyRestartWriter(writer);
    const savedIds=quiet.recoveryViews().map(r=>r.conversationId);
    await run(['kill-server']);
    // Lose confirmation evidence until the next backend starts. Recovery still executes the real CLI once per agent.
    const restarted=service({current:async()=>null});await restarted.runRecovery();
    assert.equal(restarted.batches().length,2,views());
    const again=restarted.batches()[1]!, replacement=again.items[0]!;
    assert.deepEqual(again.items.map(i=>i.resume?.conversationId),savedIds);
    assert.equal(replacement.sessionName,item.sessionName);assert.notEqual(replacement.id,item.id);
    assert.ok(store.db.prepare('SELECT 1 FROM launch_reservations').get());
    // Simulate losing the exec reply before the new PID is saved. The real provider and journal stay live.
    const interrupted=restarted.batches().find(b=>b.requestId===again.requestId)!;
    const pending=interrupted.items[0]!;
    pending.phase='executing';pending.identity=null;pending.status='applying';
    store.db.prepare('UPDATE launches SET value=? WHERE id=?').run(JSON.stringify(interrupted),again.requestId);
    const afterCrash=service();
    await until(async()=>{await afterCrash.observePending();return afterCrash.recoveryViews().every(r=>r.status==='restored');},views);
    assert.equal(afterCrash.batches().length,2);
    assert.equal(modelRequests,requests,'reopening the conversations did not submit another turn');
    assert.deepEqual(afterCrash.batches()[1]!.items[0]!.identity,replacement.identity);
    assert.equal(afterCrash.recoveryViews()[0]!.conversationId,id);
    assert.equal(store.db.prepare('SELECT 1 FROM launch_reservations').get(),undefined);
    // A direct exit preserves the pane. A subsequent hook-issued respawn of the original
    // command can leave another dead execution with exactly the same marker and pane ID.
    let target=replacement.identity!.paneId;
    const dead=async()=> (await run(['display-message','-p','-t',target,'#{pane_dead}'])).trim()==='1';
    process.kill(Number(replacement.identity!.panePid),'SIGTERM');
    await until(dead,views);
    await afterCrash.runRecovery();
    assert.equal(afterCrash.recoveryViews()[0]!.code,'generation-unverifiable');

    const qualified=service();
    const removal=await qualified.previewCleanup(replacement.id,true);
    await qualified.confirmCleanup(replacement.id,{requestId:removal.requestId,digest:removal.digest,confirmInspected:true,restore:true});
    await until(async()=>{await qualified.observePending();return qualified.recoveryViews()[0]!.status==='restored';},views);
    const restored=qualified.batches()[2]!.items[0]!;
    assert.equal(restored.recovery!.attemptId,removal.requestId);
    assert.equal(restored.resume!.conversationId,id);
    assert.equal(qualified.recoveryViews()[0]!.intent,'running');
    assert.equal(store.db.prepare('SELECT 1 FROM launch_reservations').get(),undefined);
    target=restored.identity!.paneId;
    process.kill(Number(restored.identity!.panePid),'SIGTERM');
    await until(dead,views);await afterCrash.runRecovery();
    const oldPreview=await afterCrash.previewCleanup(restored.id,true);
    await run(['set-hook','-t',restored.sessionId!,'after-rename-session','respawn-pane -t '+target]);
    await run(['rename-session','-t',restored.sessionId!,'renamed-by-operator']);
    const pid=async()=>(await run(['display-message','-p','-t',target,'#{pane_pid}'])).trim();
    await until(async()=>await pid()!==restored.identity!.panePid,views);
    process.kill(Number(await pid()),'SIGTERM');
    await until(dead,views);
    await assert.rejects(afterCrash.confirmCleanup(restored.id,{requestId:oldPreview.requestId,digest:oldPreview.digest,confirmInspected:true,restore:true}));
    await afterCrash.runRecovery();
    assert.ok(await dead());
    assert.equal(afterCrash.batches().length,3);
    assert.equal(afterCrash.recoveryViews()[0]!.intent,'running');
  }finally{
    await run(['kill-server']).catch(()=>{});store.close();mock.closeAllConnections();await new Promise<void>(done=>mock.close(()=>done()));
    for(const key of Object.keys(process.env))if(!(key in envBefore))delete process.env[key];Object.assign(process.env,envBefore);
    await rm(dir,{recursive:true,force:true,maxRetries:12,retryDelay:200});
  }
});

test('startup backfills empty records in SQLite from surviving foreground agents with no hooks', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'ac-backfill-')));
  const repo = join(dir, 'repo'), locks = join(dir, 'thread-writer-locks'), registry = join(dir, 'sessions');
  const codexId = crypto.randomUUID(), claudeId = crypto.randomUUID();
  const original = { CODEX_HOME: process.env.CODEX_HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
  const config = loadConfig({ ALTCLI_TMUX_SOCKET: join(dir, 't.sock'), ALTCLI_DATA_DIR: join(dir, 'db'),
    ALTCLI_ENABLE_AGENT_LAUNCH: 'true', ALTCLI_TOKEN: 'a'.repeat(64) });
  const tmux = createRunner('tmux', config.tmuxSocket);
  let store = new Store(config.dataDir);
  function backend(evidence?: RecoveryEvidence) {
    return new LaunchService(config, store, new ProjectCatalog(store, config), new InputAuthority(store), () => {},
      async () => sessionNamesOf(await listPanes(tmux)), undefined, evidence);
  }
  try {
    Object.assign(process.env, { CODEX_HOME: dir, CLAUDE_CONFIG_DIR: dir });
    await mkdir(repo); await mkdir(locks); await mkdir(registry);
    execFileSync('git', ['-C', repo, 'init', '-b', 'main'], {stdio: 'ignore'});
    execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false',
      '-c', 'core.hooksPath=/dev/null', 'commit', '--allow-empty', '-m', 'Fixture'], {stdio: 'ignore'});
    // Fixture binaries keep real foreground processes and writable descriptors on a private tmux server.
    await writeFile(join(dir, 'writer.c'), `#include <fcntl.h>
#include <unistd.h>
int main(int argc, char **argv) {
  if (argc > 1 && open(argv[argc-1], O_CREAT | O_RDWR, 0600) < 0) return 1;
  for (;;) pause();
}`);
    execFileSync('cc', [join(dir, 'writer.c'), '-o', join(dir, 'writer')]);
    const service = backend(), project = await service.projects.add({path: repo});
    const tree = (await service.projects.discover([], []))[0]!.worktrees[0]!;
    const items = [];
    for (const provider of ['codex', 'claude'] as const) {
      const executable = join(dir, provider);
      await copyFile(join(dir, 'writer'), executable);
      const args = provider === 'codex' ? ['--no-daemon', join(locks, codexId + '.lock')] : [];
      const profile = await service.profile({label: provider, executable, args, adapterHint: provider, enabled: true});
      items.push({worktreeId: tree.id, profileId: profile!.id, count: 1});
    }
    const preview = await service.preview({projectId: project.id, items});
    const batch = await service.confirm({requestId: preview.requestId, previewDigest: preview.digest, confirm: true});
    const [cx, cc] = batch.items;
    assert.ok(cx && cc);
    const foreground = await launchProcess(cc);
    assert.ok(foreground, cc.message);
    const metadata = { version: '2.1.332', pid: Number(foreground.pid), procStart: foreground.start, cwd: repo,
      tmux: cc.sessionName + ':' + cc.windowId + '.' + cc.identity!.paneId, kind: 'interactive', entrypoint: 'cli', sessionId: claudeId };
    const file = join(registry, foreground.pid + '.json');
    await writeFile(file, JSON.stringify(metadata), {mode: 0o600});
    const record = agentFor(store.db, cc)!;
    assert.equal(await foregroundCheckpoint(cc, record), null);
    assert.equal(record.conversationId,null,'the Claude registry appeared after launch');
    await service.observePending();
    assert.equal(agentFor(store.db,cx)!.conversationId,codexId,'a new hookless agent is captured before restart');
    assert.equal(agentFor(store.db,cc)!.conversationId,claudeId,'periodic observation captures a delayed ID before restart');
    record.environment = null; saveAgent(store.db, record); // Pre-migration launch with no saved ID and a matching environment digest.
    const externalLock = join(locks, crypto.randomUUID() + '.lock');
    await tmux(['new-session', '-d', '-s', 'external', '-c', repo, join(dir, 'codex'), externalLock]);
    const external = (await listPanes(tmux)).find(p => p.location.startsWith('external:'))!;
    const registration = {id: 'external', label: 'External', agentType: 'codex' as const, identity: external.identity,
      repository: repo, expectedCommand: 'codex', registeredAt: new Date().toISOString(), relayPrompt: 'relay',
      cliPid: external.identity.panePid, registrationId: crypto.randomUUID()};
    store.saveSession(registration);
    config.inputEnabled = false; config.autoRecovery = false;
    const restart = async () => {
      store.close(); store = new Store(config.dataDir);
      const next = backend(); await next.runRecovery();
      assert.equal(next.batches().length, 1); assert.equal(next.recoveryViews().length, 2);
      assert.deepEqual(store.sessions(), [registration]);
      return [agentFor(store.db, cx)!, agentFor(store.db, cc)!];
    };
    const first = await restart();
    assert.deepEqual(first.map(r => r.conversationId), [codexId, claudeId]);
    assert.ok(first.every(r => r.status === 'reused' && r.conversation === 'unknown' && r.history.length === 1));
    const second = await restart();
    assert.deepEqual(second.map(r => r.history), first.map(r => r.history));
    await writeFile(file, JSON.stringify({...metadata, procStart: 'stale', sessionId: crypto.randomUUID()}));
    assert.equal((await restart())[1]!.conversationId, claudeId);
    const switchedId = crypto.randomUUID();
    await writeFile(file, JSON.stringify({...metadata, sessionId: switchedId}));
    const switched = (await restart())[1]!;
    assert.equal(switched.conversationId, switchedId);
    assert.deepEqual(switched.history.map(h => h.id), [switchedId, claudeId]);
    const hookId = crypto.randomUUID();
    const racing = backend({current: async item => {
      if (item.id === cc.id) {
        const latest = agentFor(store.db, cc)!;
        latest.conversationId = hookId; latest.history.unshift({id: hookId, at: new Date().toISOString()});
        saveAgent(store.db, latest);
      }
      return null;
    }});
    await racing.runRecovery();
    assert.equal(agentFor(store.db, cc)!.conversationId, hookId, 'a newer observation wins during the startup check');
    await tmux(['kill-server']);
    assert.deepEqual((await restart()).map(r => r.conversationId), [codexId, hookId]);
  } finally {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await tmux(['kill-server']).catch(() => {}); store.close(); await rm(dir, {recursive: true, force: true});
  }
});

test('Codex selects only a process-owned writer with unambiguous root thread metadata', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'ac-writers-'))), locks = join(home, 'thread-writer-locks');
  const sessions = join(home, 'sessions', '2026', '12', '08'), id = crypto.randomUUID(), other = crypto.randomUUID();
  const handles = [];
  const observe = (saved: string|null = null, purpose: 'observation'|'confirmation' = 'observation') =>
    codexConversation(String(process.pid), home, home, saved, purpose);
  try {
    await mkdir(locks); await mkdir(sessions, {recursive: true});
    const path = join(locks, id + '.lock'); await writeFile(path, '');
    handles.push(await open(path, 'r'));
    assert.equal(await observe(), null, 'a retained lock and a read-only descriptor do not identify a writer');
    handles.push(await open(path, 'r+')); assert.equal(await observe(), id);
    handles.push(await open(join(locks, other + '.lock'), 'a+')); assert.equal(await observe(), conflictingWriters);
    const rollout = async (thread: string, cwd: string, source: unknown) => {
      const file = join(sessions, 'rollout-2026-12-08T10-00-00-' + thread + '.jsonl');
      await writeFile(file, JSON.stringify({type: 'session_meta', payload: {id: thread, cwd, source, originator: 'codex-tui'}}) + '\n');
      handles.push(await open(file, 'r+'));
    };
    await rollout(id, '/another/checkout', 'cli'); assert.equal(await observe(), conflictingWriters);
    await rollout(id, home, 'cli'); assert.equal(await observe(), id);
    assert.equal(await observe(id,'confirmation'), conflictingWriters, 'a second writer without a rollout may be another foreground thread');
    assert.equal(await observe(other), conflictingWriters, 'a concurrent rollout cannot replace a still-open saved thread');
    await rollout(other, home, {subagent: 'review'}); assert.equal(await observe(), id);
    assert.equal(await observe(id,'confirmation'), id, 'an identified subagent can share the foreground process');
    await rollout(other, home, 'cli'); assert.equal(await observe(), conflictingWriters);
  } finally {
    for (const handle of handles) await handle.close();
    await rm(home, {recursive: true, force: true});
  }
});
