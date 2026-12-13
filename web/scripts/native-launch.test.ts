import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, realpath, readFile, writeFile, chmod, rm, copyFile, rename } from 'node:fs/promises';
import { constants } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { Store } from '../src/server/store.ts';
import { foregroundPid } from '../src/server/processes.ts';
import { InputAuthority } from '../src/server/input-authority.ts';
import { ProjectCatalog } from '../src/server/projects.ts';
import { LaunchService, launchEnvironment, childEnvironmentArgs } from '../src/server/launches.ts';
import { loadConfig, resolveExecutable } from '../src/server/config.ts';
import { Controller } from '../src/server/controller.ts';
import { ControlPlane } from '../src/server/control-plane.ts';
import { createRunner, listPanes, TmuxAdapter } from '../src/server/adapters/tmux.ts';
import { sessionNamesOf } from '../src/core/session-names.ts';
import type { LaunchInstance } from '../src/contracts/launches.ts';
const wait=(ms:number)=>new Promise(r=>setTimeout(r,ms));
for(const existing of [false,true])test(`private tmux service launch: ${existing?'existing contaminated':'fresh absent'} server, argv, environment, instant exit and durable reservation`,async()=>{
  const directory=await realpath(await mkdtemp(join(tmpdir(),'altcli-launch-'))),root=join(directory,'repo');await mkdir(root);
  const git=(...args:string[])=>execFileSync('git',['-C',root,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid','-c','commit.gpgsign=false','-c','core.hooksPath=/dev/null',...args],{encoding:'utf8',stdio:['ignore','pipe','pipe']});
  git('init','-b','main');await writeFile(join(root,'base'),'fixture');git('add','base');git('commit','-m','fixture');
  const tmux=resolveExecutable('tmux')!, wrapper=join(directory,'tmux-audit.mjs'), argvLog=join(directory,'launch-argv.jsonl');
  await writeFile(wrapper,`#!${process.execPath}\nimport{appendFileSync}from'node:fs';import{spawnSync}from'node:child_process';const args=process.argv.slice(2);appendFileSync(${JSON.stringify(argvLog)},JSON.stringify(args)+'\\n',{mode:0o600});const r=spawnSync(${JSON.stringify(tmux)},args,{encoding:'utf8'});process.stdout.write(r.stdout??'');process.stderr.write(r.stderr??'');process.exit(r.status??1);\n`);await chmod(wrapper,0o700);
  const credentials={OPENAI_API_KEY:'dummy-openai-credential',ANTHROPIC_API_KEY:'dummy-anthropic-credential',CLAUDE_CODE_OAUTH_TOKEN:'dummy-oauth-credential',HTTPS_PROXY:'http://dummy-user:dummy-proxy-password@example.invalid',HTTP_PROXY:'http://dummy-user:dummy-proxy-password@example.invalid',ALL_PROXY:'http://dummy-user:dummy-proxy-password@example.invalid'};
  const original=Object.fromEntries(Object.keys(credentials).map(k=>[k,process.env[k]]));Object.assign(process.env,credentials);
  const config={...loadConfig({ALTCLI_TMUX_BIN:wrapper,ALTCLI_TOKEN:'a'.repeat(64),ALTCLI_DATA_DIR:join(directory,'metadata'),ALTCLI_TMUX_SOCKET:join(directory,'t.sock'),ALTCLI_ENABLE_AGENT_LAUNCH:'true'}),worktreeDir:join(directory,'tasks')};
  const run=createRunner('tmux',config.tmuxSocket),store=new Store(config.dataDir),authority=new InputAuthority(store),catalog=new ProjectCatalog(store,config);
  try{
    if(existing){await run(['-f','/dev/null','new-session','-d','-s','fixture','-c',directory,'/bin/sleep','300']);
      for(const [key,value] of Object.entries({ALTCLI_TOKEN:'fixture-secret',NEXT_FAKE_SECRET:'fixture-secret',UNRELATED_SERVICE_SECRET:'fixture-secret',GIT_INDEX_FILE:'/dummy/custom-index',PATH:'/stale/path',TMUX:'stale',TMUX_PANE:'%999',...credentials}))await run(['set-environment','-g',key,value]);
    }else assert.deepEqual(await listPanes(run),[]);
    const project=await catalog.add({path:root});const tree=(await catalog.discover([],[]))[0]!.worktrees[0]!;
    const launches=new LaunchService(config,store,catalog,authority,()=>{},async()=>sessionNamesOf(await listPanes(run)));
    const file=join(directory,'fixture.mjs'),result=join(directory,'result.json');
    await writeFile(file,"import{writeFileSync}from'node:fs';import{spawnSync}from'node:child_process';writeFileSync(process.argv[2],JSON.stringify({args:process.argv.slice(3),cwd:process.cwd(),keys:Object.keys(process.env),tmux:process.env.TMUX,pane:process.env.TMUX_PANE,git:spawnSync('git',['--version']).status}));\n");
    const args=['','space value','é次','quote\"','$(no-shell)',';',String.raw`\;`,'--flag=value'];
    const profile=(await launches.profile({label:'Literal fixture',executable:process.execPath,args:[file,result,...args],adapterHint:'manual',enabled:true}))!;
    const preview=await launches.preview({projectId:project.id,items:[{worktreeId:tree.id,profileId:profile.id,count:1}]});
    const input={requestId:preview.requestId,previewDigest:preview.digest,confirm:true};const batch=await launches.confirm(input);const item=batch.items[0]!;
    assert.equal(item.sessionName,'Literal-fixture-main','the default name is profile and branch, without a random suffix');
    for(let n=0;n<100;n++){try{await readFile(result);break;}catch{}await wait(20);}
    const output=JSON.parse(await readFile(result,'utf8'));
    assert.deepEqual(output.args,args);assert.equal(output.cwd,root);assert.ok(output.tmux && output.tmux!=='stale');assert.equal(output.pane,item.placeholder?.paneId);assert.equal(output.git,0);
    for(const key of ['ALTCLI_TOKEN','NEXT_FAKE_SECRET','UNRELATED_SERVICE_SECRET','GIT_INDEX_FILE','NODE_OPTIONS','npm_lifecycle_script',...Object.keys(credentials)])assert.ok(!output.keys.includes(key),`child leaked ${key}`);
    const retained=await run(['display-message','-p','-t',item.placeholder!.paneId,'#{pane_start_command}']);
    const clients=await readFile(argvLog,'utf8');
    for(const value of [...Object.values(credentials),'dummy-proxy-password']){assert.equal(retained.includes(value),false,'pane_start_command retained a dummy credential');assert.equal(clients.includes(value),false,'launch tmux client argv contained a dummy credential');}
    assert.ok(item.identity,item.message);assert.equal((await launches.inspect(item.id)).status,'exited');
    assert.equal((await run(['show-options','-v','-t',item.sessionId!,'mouse'])).trim(),'on');
    assert.ok(store.db.prepare('SELECT 1 FROM launch_reservations').get());assert.throws(()=>catalog.assertWorktreeReady(root),/launch/);
    const before=(await run(['list-sessions','-F','#{session_id}']));await launches.confirm(input);assert.equal(await run(['list-sessions','-F','#{session_id}']),before);
    await launches.reconcile(item.id,{requestId:randomUUID(),confirmInspected:true,note:'Fixture exited; inspected private server and child process result.'});assert.equal(store.db.prepare('SELECT 1 FROM launch_reservations').get(),undefined);
    assert.equal((await launches.previewCleanup(item.id)).state,'dead');
    // Revive it after a dead preview. The final tmux-side condition must refuse to kill the now-live pane.
    await run(['respawn-pane','-k','-t',item.identity!.paneId,'/bin/sleep','300']);
    await launches.cleanupHost.kill(item);
    assert.equal((await run(['display-message','-p','-t',item.identity!.paneId,'#{pane_dead}'])).trim(),'0');
    // A confirmed live close binds the recorded pane process; the respawned replacement must survive it.
    await launches.cleanupHost.kill({...item,cleanup:{requestId:randomUUID(),digest:'fixture',status:'applying',acknowledgedAt:new Date().toISOString(),confirmStop:true}});
    assert.equal((await run(['display-message','-p','-t',item.identity!.paneId,'#{pane_dead}'])).trim(),'0');
    await run(['respawn-pane','-k','-t',item.identity!.paneId,'/usr/bin/true']);
    for(let n=0;n<100;n++){if((await run(['display-message','-p','-t',item.identity!.paneId,'#{pane_dead}'])).trim()==='1')break;await wait(20);}
    const cleanup=await launches.previewCleanup(item.id);
    const cleaned=await launches.confirmCleanup(item.id,{requestId:cleanup.requestId,digest:cleanup.digest,confirmInspected:true});
    assert.ok(cleaned.closed,cleaned.message);await assert.rejects(launches.target(item.id),/closed/);
    const next=await launches.preview({projectId:project.id,items:[{worktreeId:tree.id,profileId:profile.id,count:1}]});
    const missing=(await launches.confirm({requestId:next.requestId,previewDigest:next.digest,confirm:true})).items[0]!;
    await run(['kill-session','-t',missing.sessionId!]);await run(['new-session','-d','-s',missing.sessionName,'/bin/sleep','300']);
    const forget=await launches.previewCleanup(missing.id);assert.equal(forget.state,'missing');
    assert.ok((await launches.confirmCleanup(missing.id,{requestId:forget.requestId,digest:forget.digest,confirmInspected:true})).closed);
    assert.ok((await run(['list-sessions','-F','#{session_name}'])).includes(missing.sessionName),'the reused name belongs to another live session');
    // A running original process is closed only with explicit stop consent, once, by its recorded identity.
    const sleeper=(await launches.profile({label:'Live fixture',executable:'/bin/sleep',args:['300'],adapterHint:'manual',enabled:true}))!;
    const third=await launches.preview({projectId:project.id,items:[{worktreeId:tree.id,profileId:sleeper.id,count:1}]});
    const live=(await launches.confirm({requestId:third.requestId,previewDigest:third.digest,confirm:true})).items[0]!;
    const close=await launches.previewCleanup(live.id);assert.equal(close.state,'live',close.blockers.join(' '));
    const consent={requestId:close.requestId,digest:close.digest,confirmInspected:true};
    await assert.rejects(launches.confirmCleanup(live.id,consent),/Confirm stopping/);
    assert.ok((await run(['list-sessions','-F','#{session_id}'])).split('\n').includes(live.sessionId!),'refused consent leaves the agent running');
    const closed=await launches.confirmCleanup(live.id,{...consent,confirmStop:true});
    assert.ok(closed.closed,closed.message);assert.equal(closed.cleanup?.confirmStop,true);
    assert.equal((await run(['list-sessions','-F','#{session_id}'])).split('\n').includes(live.sessionId!),false);
    assert.ok((await run(['list-sessions','-F','#{session_name}'])).includes(missing.sessionName),'closing never targets another session');
  }finally{for(const [key,value] of Object.entries(original)){if(value===undefined)delete process.env[key];else process.env[key]=value;}await run(['kill-server']).catch(()=>{});store.close();await rm(directory,{recursive:true,force:true});}
});
test('child environment policy retains explicit nonsecret hook references and rejects process injection names',()=>{
  const env=launchEnvironment({PATH:'/usr/bin:/bin',ALTCLI_ENV:'/tmp/fixture.env',ALTCLI_URL:'http://127.0.0.1:8787',ALTCLI_TOKEN:'dummy',NODE_OPTIONS:'--require=bad',GIT_DIR:'/bad',UNRELATED_SECRET:'dummy'});
  assert.equal(env.ALTCLI_ENV,'/tmp/fixture.env');assert.equal(env.ALTCLI_URL,'http://127.0.0.1:8787');assert.equal(env.ALTCLI_TOKEN,undefined);assert.equal(env.NODE_OPTIONS,undefined);
  assert.ok(childEnvironmentArgs('UNRELATED_SECRET=dummy\nTMUX=stale\n','PATH=old\n',env).includes('UNRELATED_SECRET'));
  assert.throws(()=>launchEnvironment({ALTCLI_URL:'https://example.invalid'}),/loopback/);
});
test('private tmux: an exited launcher with a surviving detached child retains its reservation',async()=>{
  const directory=await realpath(await mkdtemp(join(tmpdir(),'altcli-launch-child-'))),root=join(directory,'repo');await mkdir(root);
  const git=(...args:string[])=>execFileSync('git',['-C',root,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid','-c','commit.gpgsign=false','-c','core.hooksPath=/dev/null',...args],{stdio:'ignore'});
  git('init','-b','main');await writeFile(join(root,'base'),'fixture');git('add','base');git('commit','-m','fixture');
  const config=loadConfig({ALTCLI_TOKEN:'a'.repeat(64),ALTCLI_DATA_DIR:join(directory,'data'),ALTCLI_TMUX_SOCKET:join(directory,'t.sock'),ALTCLI_ENABLE_AGENT_LAUNCH:'true'});
  const store=new Store(config.dataDir),catalog=new ProjectCatalog(store,config),launches=new LaunchService(config,store,catalog,new InputAuthority(store),()=>{},async()=>sessionNamesOf(await listPanes(run))),run=createRunner('tmux',config.tmuxSocket);
  let childPid:number|undefined;
  try{
    const program=join(directory,'background.mjs'),result=join(directory,'child-pid');
    await writeFile(program,"import{spawn}from'node:child_process';import{writeFileSync}from'node:fs';const child=spawn(process.execPath,['-e','setTimeout(()=>{},300000)'],{detached:true,stdio:'ignore'});writeFileSync(process.argv[2],String(child.pid));child.unref();\n");
    const project=await catalog.add({path:root}),tree=(await catalog.discover([],[]))[0]!.worktrees[0]!;
    const profile=(await launches.profile({label:'Background fixture',executable:process.execPath,args:[program,result],adapterHint:'manual',enabled:true}))!;
    const preview=await launches.preview({projectId:project.id,items:[{worktreeId:tree.id,profileId:profile.id,count:1}]});
    const batch=await launches.confirm({requestId:preview.requestId,previewDigest:preview.digest,confirm:true});
    for(let n=0;n<100;n++){const value=await readFile(result,'utf8').catch(()=>'');if(value){childPid=Number(value);break;}await wait(20);}
    assert.ok(childPid);process.kill(childPid,0);
    for(let n=0;n<100;n++){if((await launches.inspect(batch.items[0]!.id)).status==='exited')break;await wait(20);}
    assert.equal((await launches.inspect(batch.items[0]!.id)).status,'exited');
    assert.ok(store.db.prepare('SELECT 1 FROM launch_reservations').get(),'exit cannot certify absence of background effects');
    process.kill(childPid,0);assert.throws(()=>catalog.assertWorktreeReady(root),/launch/);
  }finally{if(childPid)try{process.kill(childPid,'SIGKILL');}catch{}await run(['kill-server']).catch(()=>{});store.close();await rm(directory,{recursive:true,force:true});}
});
test('private tmux: failures at every startup boundary retain ownership and never repeat execution',async()=>{
  const directory=await realpath(await mkdtemp(join(tmpdir(),'altcli-launch-fault-'))),root=join(directory,'repo');await mkdir(root);
  const git=(...args:string[])=>execFileSync('git',['-C',root,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid','-c','commit.gpgsign=false','-c','core.hooksPath=/dev/null',...args],{encoding:'utf8',stdio:['ignore','pipe','pipe']});
  git('init','-b','main');await writeFile(join(root,'base'),'fixture');git('add','base');git('commit','-m','fixture');
  const {resolveExecutable}=await import('../src/server/config.ts');const {chmod}=await import('node:fs/promises');
  const tmux=resolveExecutable('tmux')!,fault=join(directory,'fault.json'),wrapper=join(directory,'tmux-fixture.mjs'),program=join(directory,'effect.mjs'),effect=join(directory,'effects');
  await writeFile(program,"import{appendFileSync}from'node:fs';appendFileSync(process.argv[2],'executed\\n');\n");
  await writeFile(wrapper,`#!${process.execPath}\nimport{readFileSync}from'node:fs';import{spawnSync}from'node:child_process';const f=JSON.parse(readFileSync(${JSON.stringify(fault)},'utf8'));const args=process.argv.slice(2);const hit=args.includes(f.step);if(hit&&!f.after)process.exit(1);const r=spawnSync(${JSON.stringify(tmux)},args,{encoding:'utf8'});if(hit&&f.after)process.exit(1);process.stdout.write(r.stdout??'');process.stderr.write(r.stderr??'');process.exit(r.status??1);\n`);await chmod(wrapper,0o700);
  const config={...loadConfig({ALTCLI_TOKEN:'a'.repeat(64),ALTCLI_DATA_DIR:join(directory,'metadata'),ALTCLI_TMUX_SOCKET:join(directory,'t.sock'),ALTCLI_ENABLE_AGENT_LAUNCH:'true',ALTCLI_TMUX_BIN:wrapper}),worktreeDir:join(directory,'tasks')};
  const run=createRunner(tmux,config.tmuxSocket),store=new Store(config.dataDir),authority=new InputAuthority(store),catalog=new ProjectCatalog(store,config);
  try{
    const project=await catalog.add({path:root}),tree=(await catalog.discover([],[]))[0]!.worktrees[0]!;
    const names=async()=>sessionNamesOf(await listPanes(run));
    let launches=new LaunchService(config,store,catalog,authority,()=>{},names);
    const profile=(await launches.profile({label:'Fault fixture',executable:process.execPath,args:[program,effect],adapterHint:'manual',enabled:true}))!;
    for(const [step,after] of [['new-session',true],['destroy-unattached',true],['update-environment',true],['mouse',true],['remain-on-exit',true],['@altcli_launch',true],['respawn-pane',false],['respawn-pane',true]] as const){
      await writeFile(fault,JSON.stringify({step,after}));
      const preview=await launches.preview({projectId:project.id,items:[{worktreeId:tree.id,profileId:profile.id,count:1}]});
      const confirm={requestId:preview.requestId,previewDigest:preview.digest,confirm:true},batch=await launches.confirm(confirm),item=batch.items[0]!;
      assert.equal(item.status,'uncertain',`${step}: ${item.message}`);assert.ok(store.db.prepare('SELECT 1 FROM launch_reservations').get());
      await launches.confirm(confirm);launches=new LaunchService(config,store,catalog,authority,()=>{},names);await launches.confirm(confirm);
      assert.equal((await launches.inspect(item.id)).status,'uncertain','missing post-execution identity must not be adopted');
      const phases:Record<string,string>={'new-session':'creating','destroy-unattached':'created','update-environment':'created','mouse':'created','remain-on-exit':'created','@altcli_launch':'configured','respawn-pane':'executing'};
      assert.equal(item.phase,phases[step],`${step}: ${item.message}`);
      if(step==='respawn-pane'&&after)for(let n=0;n<100;n++){if(await readFile(effect,'utf8').catch(()=>''))break;await wait(20);}
      const effects=await readFile(effect,'utf8').catch(()=>'');assert.equal(effects,step==='respawn-pane'&&after?'executed\n':'');
      await launches.reconcile(item.id,{requestId:randomUUID(),confirmInspected:true,note:'Private fixture inspected at injected fault; no retry.'});
    }
    assert.equal((await run(['list-sessions','-F','#{session_id}'])).trim().split('\n').length,8,'one retained session per confirmation, including the lost creation response');
    // Each retained session keeps its name, so later launches of the same profile and branch take the next free number.
    assert.deepEqual((await run(['list-sessions','-F','#{session_name}'])).trim().split('\n').sort(),['Fault-fixture-main',...[2,3,4,5,6,7,8].map(n=>`Fault-fixture-main-${n}`)].sort());
  }finally{await run(['kill-server']).catch(()=>{});store.close();await rm(directory,{recursive:true,force:true});}
});
for(const lostReply of [false,true])test(`private tmux: dead respawn placeholder after ${lostReply?'a lost reply':'a confirmed fork failure'}`,async()=>{
  const directory=await realpath(await mkdtemp(join(tmpdir(),'altcli-launch-fork-'))),root=join(directory,'repo');await mkdir(root);
  const git=(...args:string[])=>execFileSync('git',['-C',root,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid','-c','commit.gpgsign=false','-c','core.hooksPath=/dev/null',...args],{encoding:'utf8',stdio:['ignore','pipe','pipe']});
  git('init','-b','main');await writeFile(join(root,'base'),'fixture');git('add','base');git('commit','-m','fixture');
  const tmux=resolveExecutable('tmux')!,fault=join(directory,'fault'),failed=join(directory,'failed'),wrapper=join(directory,'tmux-fork.mjs'),program=join(directory,'effect.mjs'),effect=join(directory,'effects');
  await writeFile(program,"import{appendFileSync}from'node:fs';appendFileSync(process.argv[2],'executed\\n');setTimeout(()=>{},300000);\n");
  // Both faults leave the same dead-pane metadata. Only a lost reply actually runs the program.
  await writeFile(wrapper,`#!${process.execPath}
import{existsSync,writeFileSync}from'node:fs';import{spawnSync}from'node:child_process';import{setTimeout as wait}from'node:timers/promises';
const real=a=>spawnSync(${JSON.stringify(tmux)},a,{encoding:'utf8'});let args=process.argv.slice(2);const prefix=args.slice(0,2);
if(existsSync(${JSON.stringify(fault)})&&args.includes('respawn-pane')){
  const deadline=Date.now()+3000;
  if(${lostReply}){
    if(real(args).status!==0)process.exit(2);
    while(!existsSync(${JSON.stringify(effect)})&&Date.now()<deadline)await wait(10);
    if(!existsSync(${JSON.stringify(effect)}))process.exit(2);
  }
  const pane=args[args.indexOf('-t')+1],pid=Number(real([...prefix,'display-message','-p','-t',pane,'#{pane_pid}']).stdout.trim());
  if(!Number.isSafeInteger(pid)||pid<=1)process.exit(2);
  process.kill(pid,'SIGKILL');
  while(real([...prefix,'display-message','-p','-t',pane,'#{pane_dead}']).stdout.trim()!=='1'){
    if(Date.now()>=deadline)process.exit(2);
    await wait(10);
  }
  writeFileSync(${JSON.stringify(failed)},'');process.stderr.write(${lostReply}?'lost reply\\n':'respawn pane failed: fork failed: Device not configured\\n');process.exit(1);
}
if(existsSync(${JSON.stringify(failed)}))args=args.map(a=>a.replaceAll('#{pane_pid}','-1'));
const r=real(args);process.stdout.write(r.stdout??'');process.stderr.write(r.stderr??'');process.exit(r.status??1);
`);
  await chmod(wrapper,0o700);
  const config={...loadConfig({ALTCLI_TOKEN:'a'.repeat(64),ALTCLI_DATA_DIR:join(directory,'metadata'),ALTCLI_TMUX_SOCKET:join(directory,'t.sock'),ALTCLI_ENABLE_AGENT_LAUNCH:'true',ALTCLI_TMUX_BIN:wrapper}),worktreeDir:join(directory,'tasks')};
  const run=createRunner(tmux,config.tmuxSocket),store=new Store(config.dataDir),authority=new InputAuthority(store),catalog=new ProjectCatalog(store,config);
  try{
    const project=await catalog.add({path:root}),tree=(await catalog.discover([],[]))[0]!.worktrees[0]!;
    const launches=new LaunchService(config,store,catalog,authority,()=>{},async()=>sessionNamesOf(await listPanes(run)));
    const profile=(await launches.profile({label:'Fork fixture',executable:process.execPath,args:[program,effect],adapterHint:'manual',enabled:true}))!;
    const launch=async()=>{const p=await launches.preview({projectId:project.id,items:[{worktreeId:tree.id,profileId:profile.id,count:1}]});
      assert.deepEqual(p.blockers,[]);return (await launches.confirm({requestId:p.requestId,previewDigest:p.digest,confirm:true})).items[0]!;};
    await writeFile(fault,'');
    const item=await launch();
    if(lostReply){
      assert.equal(await readFile(effect,'utf8'),'executed\n');
      assert.equal(item.status,'uncertain',item.message);
      assert.ok(store.db.prepare('SELECT 1 FROM launch_reservations').get());
      assert.equal((await run(['list-sessions','-F','#{session_name}'])).trim(),item.sessionName);
      return;
    }
    assert.equal(item.status,'failed',item.message);assert.match(item.message,/fork failed, so nothing ran/);assert.equal(item.sessionId,null);
    assert.equal(store.db.prepare('SELECT 1 FROM launch_reservations').get(),undefined);
    assert.equal(await readFile(effect,'utf8').catch(()=>''),'');
    assert.equal((await run(['list-sessions','-F','#{session_name}']).catch(()=>'')).trim(),'','the empty placeholder session was removed');
    await rm(fault);await rm(failed);
    const next=await launch();
    assert.equal(next.sessionName,item.sessionName);assert.equal(next.phase,'observed',next.message);
    for(let n=0;n<100&&!await readFile(effect,'utf8').catch(()=>'');n++)await wait(20);
    assert.equal(await readFile(effect,'utf8'),'executed\n');
  }finally{await run(['kill-server']).catch(()=>{});store.close();await rm(directory,{recursive:true,force:true});}
});
test('private tmux: Finish branch closes only the proven launched session by ID and reports a detached survivor', async () => {
  const { FinishCoordinator, tmuxFinishHost } = await import('../src/server/finish.ts');
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'altcli-finish-'))), root = join(directory, 'repo'), task = join(directory, 'task'); await mkdir(root);
  const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { stdio: 'ignore' });
  git('init', '-b', 'main'); await writeFile(join(root, 'base'), 'fixture'); git('add', 'base'); git('commit', '-m', 'fixture'); git('worktree', 'add', '-b', 'feature/finished', task);
  const config = loadConfig({ ALTCLI_TOKEN: 'a'.repeat(64), ALTCLI_DATA_DIR: join(directory, 'data'), ALTCLI_TMUX_SOCKET: join(directory, 't.sock'), ALTCLI_ENABLE_AGENT_LAUNCH: 'true' });
  const run = createRunner('tmux', config.tmuxSocket), store = new Store(config.dataDir), authority = new InputAuthority(store), catalog = new ProjectCatalog(store, config);
  const launches = new LaunchService(config, store, catalog, authority, () => {}, async () => sessionNamesOf(await listPanes(run)));
  let childPid: number | undefined; const children = new Set<number>();
  try {
    // A user's own session in the worktree, which Finish branch must never close.
    await run(['-f', '/dev/null', 'new-session', '-d', '-s', 'mine', '-c', task, '/bin/sleep', '300']);
    const program = join(directory, 'worker.mjs'), pidFile = join(directory, 'child-pid');
    await writeFile(program, "import{spawn}from'node:child_process';import{writeFileSync}from'node:fs';const child=spawn(process.execPath,['-e','setTimeout(()=>{},300000)'],{detached:true,stdio:'ignore'});writeFileSync(process.argv[2]+'-'+process.env.TMUX_PANE,String(child.pid));child.unref();setTimeout(()=>{},300000);\n");
    const project = await catalog.add({ path: root }), tree = (await catalog.discover([], []))[0]!.worktrees.find((w) => w.path === task)!;
    const profile = (await launches.profile({ label: 'Worker', executable: process.execPath, args: [program, pidFile], adapterHint: 'manual', enabled: true }))!;
    const preview = await launches.preview({ projectId: project.id, items: [{ worktreeId: tree.id, profileId: profile.id, count: 2 }] });
    const batch = await launches.confirm({ requestId: preview.requestId, previewDigest: preview.digest, confirm: true });
    const [first, second] = batch.items as [typeof batch.items[0], typeof batch.items[0]];
    assert.deepEqual([first.sessionName, second.sessionName], ['Worker-feature-finished', 'Worker-feature-finished-2']);
    // Each instance owns its child's evidence; the second launch must not overwrite the first one's PID.
    for (const item of batch.items) {
      let pid: number | undefined;
      for (let n = 0; n < 100; n++) { const value = await readFile(`${pidFile}-${item.identity!.paneId}`, 'utf8').catch(() => ''); if (value) { pid = Number(value); break; } await wait(20); }
      assert.ok(pid); children.add(pid); if (item.id === first.id) childPid = pid;
    }
    assert.ok(childPid);
    // A non-CLI program keeps its launch reservation until inspected; an unresolved launch refuses Finish branch.
    for (const item of batch.items) await launches.reconcile(item.id, { requestId: randomUUID(), confirmInspected: true, note: 'Fixture worker inspected on the private server.' });
    // A split inside the worktree stays in scope; a window linked into the user's session takes the second launch out of scope.
    await run(['split-window', '-d', '-t', first.sessionId!, '-c', task, '/bin/sleep', '300']);
    await run(['link-window', '-d', '-s', `${second.windowId}`, '-t', 'mine:']);
    const finish = new FinishCoordinator({ config, store, projects: catalog, launches, authority, host: tmuxFinishHost(config, () => listPanes(run)),
      owner: () => null, delivery: () => false, agents: async () => [], closeTerminals: async () => {},
      remove: (input, parent) => catalog.remove(input, async () => {}, async () => 0, parent), discard: (input, parent) => catalog.discard(input, async () => {}, async () => 0, parent),
      reconcileChild: (kind, id) => kind === 'removal' ? catalog.reconcileRemoval(id) : catalog.reconcileDiscard(id) });
    const shown = await finish.preview({ projectId: project.id, worktreeId: tree.id });
    const scoped = shown.sessions.find((s) => s.sessionId === first.sessionId)!, linked = shown.sessions.find((s) => s.sessionId === second.sessionId)!;
    assert.equal(scoped.closable, true, scoped.reason ?? ''); assert.equal(scoped.panes.length, 2);
    assert.ok(scoped.panes.some((p) => p.processes.some((q) => q.pid === String(childPid))), 'the detached child is retained evidence while it is a descendant');
    assert.equal(linked.closable, false); assert.match(linked.reason!, /shared with another session/);
    assert.ok(shown.others.some((o) => o.location.startsWith('mine:')), 'the user session is occupancy, never a target');
    assert.equal(shown.active, true);
    const done = await finish.confirm({ requestId: shown.requestId, digest: shown.digest, outcome: 'close', stopActive: true, confirm: true });
    const sessions = (await run(['list-sessions', '-F', '#{session_id}'])).trim().split('\n');
    assert.ok(!sessions.includes(first.sessionId!), 'the proven session is gone'); assert.ok(sessions.includes(second.sessionId!), 'the out-of-scope launch is untouched');
    assert.ok((await run(['list-sessions', '-F', '#{session_name}'])).includes('mine'));
    assert.equal(done.status, 'attention', done.message); assert.deepEqual(done.sessions[0]!.survivors.map((p) => p.pid), [String(childPid)]);
    assert.ok(launches.batches().flatMap((b) => b.items).find((i) => i.id === first.id)!.closed);
    process.kill(childPid!, 'SIGKILL'); children.delete(childPid!); childPid = undefined; await wait(100);
    const cleared = await finish.reconcile({ requestId: done.requestId, revision: done.revision, action: 'inspect' });
    assert.equal(cleared.status, 'done', cleared.message);
  } finally { for (const pid of children) try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } await run(['kill-server']).catch(() => {}); store.close(); await rm(directory, { recursive: true, force: true }); }
});
test('private tmux: branch and agent renames preserve the launch identity and other sessions', async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'altcli-rename-'))), root = join(directory, 'repo'), task = join(directory, 'ui1'); await mkdir(root);
  const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { stdio: 'ignore' });
  git('init', '-b', 'main'); await writeFile(join(root, 'base'), 'fixture'); git('add', 'base'); git('commit', '-m', 'fixture'); git('worktree', 'add', '-b', 'feature/ui1', task);
  const config = loadConfig({ ALTCLI_TOKEN: 'a'.repeat(64), ALTCLI_DATA_DIR: join(directory, 'data'), ALTCLI_TMUX_SOCKET: join(directory, 't.sock'), ALTCLI_ENABLE_AGENT_LAUNCH: 'true' });
  const run = createRunner('tmux', config.tmuxSocket), store = new Store(config.dataDir), authority = new InputAuthority(store), catalog = new ProjectCatalog(store, config);
  const launches = new LaunchService(config, store, catalog, authority, () => {}, async () => sessionNamesOf(await listPanes(run)));
  const planner = (id: string, next: string) => launches.plannedRenames(id, next);
  const follow = async (input: { worktreeId: string }, renames: { from: string; to: string }[]) => { const outcome = await launches.renameSessions(input.worktreeId, renames); return ` ${outcome.renamed.map((r) => r.to).join(',')}|${outcome.failed.join(';')}`; };
  try {
    await run(['-f', '/dev/null', 'new-session', '-d', '-s', 'mine-feature-ui1', '-c', task, '/bin/sleep', '300']);
    const project = await catalog.add({ path: root }), tree = (await catalog.discover([], []))[0]!.worktrees.find((w) => w.path === task)!;
    const profile = (await launches.profile({ label: 'CC', executable: process.execPath, args: ['-e', 'setTimeout(()=>{},300000)'], adapterHint: 'manual', enabled: true }))!;
    const preview = await launches.preview({ projectId: project.id, items: [{ worktreeId: tree.id, profileId: profile.id, count: 1 }] });
    const item = (await launches.confirm({ requestId: preview.requestId, previewDigest: preview.digest, confirm: true })).items[0]!;
    assert.equal(item.sessionName, 'CC-feature-ui1');
    await launches.reconcile(item.id, { requestId: randomUUID(), confirmInspected: true, note: 'Fixture program inspected on the private server.' });
    const rename = await catalog.previewRename({ projectId: project.id, worktreeId: tree.id, newBranch: 'feature/ui2' }, planner);
    assert.deepEqual(rename.commands, [`git -C ${task} branch -m feature/ui1 feature/ui2`, 'tmux rename-session -t CC-feature-ui1 CC-feature-ui2']);
    const result = await catalog.rename({ ...rename, confirm: true }, async () => {}, planner, follow);
    assert.equal(result.status, 'renamed', result.message); assert.match(result.message, / CC-feature-ui2\|$/);
    assert.deepEqual((await run(['list-sessions', '-F', '#{session_name}'])).trim().split('\n').sort(), ['CC-feature-ui2', 'mine-feature-ui1']);
    assert.equal(launches.batches()[0]!.items[0]!.sessionName, 'CC-feature-ui2');
    // A branch renamed without its session leaves an older branch's name; the next confirmed rename still takes the session along.
    git('branch', '-m', 'feature/ui2', 'feature/ui3');
    const again = await catalog.previewRename({ projectId: project.id, worktreeId: tree.id, newBranch: 'feature/ui4' }, planner);
    assert.deepEqual(again.commands, [`git -C ${task} branch -m feature/ui3 feature/ui4`, 'tmux rename-session -t CC-feature-ui2 CC-feature-ui4']);
    const next = await catalog.rename({ ...again, confirm: true }, async () => {}, planner, follow);
    assert.equal(next.status, 'renamed', next.message); assert.match(next.message, / CC-feature-ui4\|$/);
    assert.deepEqual((await run(['list-sessions', '-F', '#{session_name}'])).trim().split('\n').sort(), ['CC-feature-ui4', 'mine-feature-ui1']);
    // A session already named for the new branch keeps its name instead of taking a numbered one.
    assert.deepEqual(await planner(tree.id, 'feature/ui4'), []);
    // Numeric branch endings are not duplicate-session numbers unless the launcher can allocate that suffix.
    for (const suffix of ['1', '01', '100', '2', '99']) {
      const numbered = await catalog.previewRename({ projectId: project.id, worktreeId: tree.id, newBranch: `feature/ui-${suffix}` }, planner);
      const renamed = await catalog.rename({ ...numbered, confirm: true }, async () => {}, planner, follow);
      assert.equal(renamed.status, 'renamed', renamed.message);
      assert.equal(launches.batches()[0]!.items[0]!.sessionName, `CC-feature-ui-${suffix}`);
      assert.deepEqual(await planner(tree.id, 'feature/ui'), ['2', '99'].includes(suffix) ? [] : [{ from: `CC-feature-ui-${suffix}`, to: 'CC-feature-ui' }]);
    }
    const agent = { id: 'worker', agentType: 'claude' as const, label: 'mine-feature-ui1', identity: item.identity!,
      expectedCommand: 'node', relayPrompt: 'relay', repository: task, registeredAt: new Date().toISOString() };
    store.saveSession(agent);
    const sync = (label: string, expectedSessionName = 'CC-feature-ui-99') => launches.renameToAgent(item.id, { label, expectedSessionName });
    await assert.rejects(sync(agent.label), /already in use/); // another session owns that exact name
    agent.label = 'Quantlab.CC'; store.saveSession(agent);
    await assert.rejects(sync(agent.label), /Use letters/);
    agent.label = 'Quantlab CC'; store.saveSession(agent);
    await assert.rejects(sync('Outdated label'), /saved agent name changed/);
    await assert.rejects(sync(agent.label, 'obsolete'), /name or identity changed/);
    await run(['set-option', '-t', item.sessionId!, '@altcli_launch', randomUUID()]);
    await assert.rejects(sync(agent.label), /identity, marker or directory changed/);
    await run(['set-option', '-t', item.sessionId!, '@altcli_launch', item.id]);
    assert.equal((await run(['display-message', '-p', '-t', item.sessionId!, '#{session_name}'])).trim(), 'CC-feature-ui-99');
    const matched = await sync(agent.label);
    assert.equal(matched.sessionName, agent.label); assert.deepEqual(matched.identity, item.identity);
    assert.equal((await run(['display-message', '-p', '-t', item.identity!.paneId, '#{session_id}:#{session_name}'])).trim(), `${item.sessionId}:${agent.label}`);
    assert.deepEqual(store.sessions(), [agent]);
    // The matched name is the user's choice: a later branch rename keeps it, so the agent's name has nothing to follow.
    assert.equal(matched.agentNamed, true);
    const kept = await catalog.previewRename({ projectId: project.id, worktreeId: tree.id, newBranch: 'feature/ui5' }, planner);
    assert.deepEqual(kept.commands, [`git -C ${task} branch -m feature/ui-99 feature/ui5`]);
    const keptResult = await catalog.rename({ ...kept, confirm: true }, async () => {}, planner, follow);
    assert.equal(keptResult.status, 'renamed', keptResult.message);
    assert.equal((await run(['display-message', '-p', '-t', item.identity!.paneId, '#{session_id}:#{session_name}'])).trim(), `${item.sessionId}:${agent.label}`);
    assert.equal(launches.batches()[0]!.items[0]!.sessionName, agent.label); assert.deepEqual(store.sessions(), [agent]);
    // A user can free the matched name in tmux. A later launch that reuses it still follows its branch.
    agent.label = 'CC-feature-ui5'; store.saveSession(agent);
    await sync(agent.label, matched.sessionName);
    await run(['rename-session', '-t', item.sessionId!, 'operator-selected']);
    const fresh = await launches.preview({ projectId: project.id, items: [{ worktreeId: tree.id, profileId: profile.id, count: 1 }] });
    const second = (await launches.confirm({ requestId: fresh.requestId, previewDigest: fresh.digest, confirm: true })).items[0]!;
    assert.equal(second.sessionName, agent.label);
    await launches.reconcile(second.id, { requestId: randomUUID(), confirmInspected: true, note: 'Second fixture process inspected.' });
    const reused = await catalog.previewRename({ projectId: project.id, worktreeId: tree.id, newBranch: 'feature/ui6' }, planner);
    assert.deepEqual(reused.commands.slice(1), ['tmux rename-session -t CC-feature-ui5 CC-feature-ui6']);
    const resultWithReuse = await catalog.rename({ ...reused, confirm: true }, async () => {}, planner, follow);
    assert.equal((await run(['display-message', '-p', '-t', second.sessionId!, '#{session_name}'])).trim(), 'CC-feature-ui6', resultWithReuse.message);
    assert.equal((await run(['display-message', '-p', '-t', item.sessionId!, '#{session_name}'])).trim(), 'operator-selected');
  } finally { await run(['kill-server']).catch(() => {}); store.close(); await rm(directory, { recursive: true, force: true }); }
});

test('an exited Projects row deletes or recreates exactly its observed tmux name after restart',async()=>{
  const directory=await realpath(await mkdtemp(join(tmpdir(),'altcli-dead-row-'))),root=join(directory,'repo');
  await mkdir(root);
  const git=(...args:string[])=>execFileSync('git',['-C',root,'-c','user.name=Fixture','-c','user.email=test@example.invalid','-c','commit.gpgsign=false','-c','core.hooksPath=/dev/null',...args],{stdio:'ignore'});
  git('init','-b','main');git('commit','--allow-empty','-m','fixture');
  const config=loadConfig({ALTCLI_TOKEN:'a'.repeat(64),ALTCLI_DATA_DIR:join(directory,'data'),ALTCLI_TMUX_SOCKET:join(directory,'socket'),ALTCLI_ENABLE_AGENT_LAUNCH:'true'});
  const store=new Store(config.dataDir),catalog=new ProjectCatalog(store,config),run=createRunner('tmux',config.tmuxSocket);
  const make=()=>new LaunchService(config,store,catalog,new InputAuthority(store),()=>{},async()=>sessionNamesOf(await listPanes(run)));
  let service=make();
  const waitDead=async(item:LaunchInstance)=>{for(let n=0;n<100;n++){if((await run(['display-message','-p','-t',item.identity!.paneId,'#{pane_dead}'])).trim()==='1')return;await wait(30);}assert.fail('expected retained dead pane');};
  const name='ql-CC-main';
  try {
    await run(['-f','/dev/null','new-session','-d','-s','keeper','/bin/sleep','300']);
    const project=await catalog.add({path:root}),tree=(await catalog.discover([],[]))[0]!.worktrees[0]!;
    const profile=(await service.profile({label:'Different profile',executable:'/bin/sleep',args:['1'],adapterHint:'claude',enabled:true}))!;
    const p=await service.preview({projectId:project.id,items:[{worktreeId:tree.id,profileId:profile.id,count:1}]});
    const original=(await service.confirm({requestId:p.requestId,previewDigest:p.digest,confirm:true})).items[0]!;
    await run(['rename-session','-t',original.sessionId!,name]);await waitDead(original);
    const cleanup=()=>service.previewCleanup(original.id,false,undefined,{name,action:'recreate'});
    const consent=(p:{requestId:string;digest:string})=>({requestId:p.requestId,digest:p.digest,confirmInspected:true});
    const stale=await cleanup();await run(['rename-session','-t',original.sessionId!,'moved']);
    await assert.rejects(service.confirmCleanup(original.id,consent(stale)),{code:'LAUNCH_CHANGED'});
    await assert.rejects(cleanup(),{code:'LAUNCH_CHANGED'});await run(['rename-session','-t',original.sessionId!,name]);
    const removed=await service.confirmCleanup(original.id,consent(await cleanup()));
    assert.equal(removed.cleanup?.status,'done');assert.equal(removed.cleanup?.deadSession?.name,name);
    service=make();
    assert.ok((await service.missingSessions()).includes(original.id));
    const recreate=()=>service.preview({projectId:project.id,recreateLaunchIds:[original.id]});
    const ready=await recreate(); assert.deepEqual(ready.blockers,[]);assert.equal(ready.items[0]!.sessionName,name);
    const occupied=(await run(['new-session','-d','-P','-F','#{session_id}','-s',name,'/bin/sleep','300'])).trim();
    await assert.rejects(service.confirm({requestId:ready.requestId,previewDigest:ready.digest,confirm:true}),{code:'LAUNCH_PREVIEW_CHANGED'});
    assert.ok((await recreate()).blockers.length);await run(['kill-session','-t',occupied]);
    const fresh=await recreate(),confirm={requestId:fresh.requestId,previewDigest:fresh.digest,confirm:true};
    const agent=(await service.confirm(confirm)).items[0]!;
    assert.notEqual(agent.sessionId,original.sessionId);assert.notEqual(agent.identity!.paneId,original.identity!.paneId);
    assert.equal((await run(['display-message','-p','-t',agent.identity!.paneId,'#{session_name}'])).trim(),name);
    assert.equal((await service.confirm(confirm)).items[0]!.id,agent.id);
    await assert.rejects(recreate(),{code:'LAUNCH_NOT_MISSING'});
    await waitDead(agent);
    const del=await service.previewCleanup(agent.id,false,undefined,{name,action:'delete'});
    assert.ok((await service.confirmCleanup(agent.id,consent(del))).closed);
    assert.deepEqual(await service.missingSessions(),[]);
    assert.deepEqual((await run(['list-sessions','-F','#{session_name}'])).trim(), 'keeper');
  } finally {await run(['kill-server']).catch(()=>{});store.close();await rm(directory,{recursive:true,force:true});}
});

test('private tmux: main and linked worktree sessions can be recreated after their server disappears',async()=>{
  const directory=await realpath(await mkdtemp(join(tmpdir(),'altcli-recreate-'))),root=join(directory,'repo'),linked=join(directory,'task');await mkdir(root);
  const git=(...args:string[])=>execFileSync('git',['-C',root,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid','-c','commit.gpgsign=false','-c','core.hooksPath=/dev/null',...args],{stdio:'ignore'});
  git('init','-b','main');await writeFile(join(root,'base'),'fixture');git('add','base');git('commit','-m','fixture');git('worktree','add','-b','task',linked);
  const config=loadConfig({ALTCLI_TOKEN:'a'.repeat(64),ALTCLI_DATA_DIR:join(directory,'data'),ALTCLI_TMUX_SOCKET:join(directory,'t.sock'),ALTCLI_ENABLE_AGENT_LAUNCH:'true'});
  const store=new Store(config.dataDir),catalog=new ProjectCatalog(store,config),run=createRunner('tmux',config.tmuxSocket);
  const make=()=>new LaunchService(config,store,catalog,new InputAuthority(store),()=>{},async()=>sessionNamesOf(await listPanes(run)));
  let launches=make();
  try{
    const project=await catalog.add({path:root}),trees=(await catalog.discover([],[]))[0]!.worktrees;
    const profile=(await launches.profile({label:'Recovery',executable:'/bin/sleep',args:['300'],adapterHint:'manual',enabled:true}))!;
    const originals=[];
    for(const tree of trees){
      const p=await launches.preview({projectId:project.id,items:[{worktreeId:tree.id,profileId:profile.id,count:1}]});
      const item=(await launches.confirm({requestId:p.requestId,previewDigest:p.digest,confirm:true})).items[0]!;
      assert.ok(item.identity,item.message);
      // This fixture runs sleep, not a recognized coding CLI. Settle its startup reservation explicitly.
      await launches.reconcile(item.id,{requestId:randomUUID(),confirmInspected:true,note:'Known private sleep fixture; no task or background work.'});originals.push(item);
    }
    assert.deepEqual(await launches.missingSessions(),[]);
    await run(['kill-server']);
    for(let n=0;n<100&&(await launches.missingSessions()).length!==2;n++)await wait(20);
    assert.equal((await launches.missingSessions()).length,2);
    launches=make(); // New service after reboot; durable predecessor records remain available.
    for(const old of originals){
      const p=await launches.preview({projectId:project.id,recreateLaunchIds:[old.id]});assert.deepEqual(p.blockers,[]);
      const consent={requestId:p.requestId,previewDigest:p.digest,confirm:true};
      const result=(await launches.confirm(consent)).items[0]!;assert.ok(result.identity,result.message);
      assert.equal(result.worktree.root,old.worktree.root);assert.equal(result.recreates?.launchId,old.id);
      assert.notEqual(result.identity!.serverPid,old.identity!.serverPid);
      assert.equal((await launches.confirm(consent)).items[0]!.id,result.id);
      assert.ok(launches.batches().flatMap(b=>b.items).find(i=>i.id===old.id)!.closed);
    }
    assert.deepEqual(await launches.missingSessions(),[]);
    assert.equal((await run(['list-sessions','-F','#{session_name}'])).trim().split('\n').length,2);
  }finally{await run(['kill-server']).catch(()=>{});store.close();await rm(directory,{recursive:true,force:true});}
});
test('private tmux: recovery and Finish branch agree that a prior-boot session is gone after its server PID was reused', async () => {
  const { FinishCoordinator, tmuxFinishHost } = await import('../src/server/finish.ts');
  const { agentFor, newAgent, saveAgent } = await import('../src/server/agent-records.ts');
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'altcli-reuse-'))), root = join(directory, 'repo'), task = join(directory, 'task'); await mkdir(root);
  const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { stdio: 'ignore' });
  git('init', '-b', 'main'); await writeFile(join(root, 'base'), 'fixture'); git('add', 'base'); git('commit', '-m', 'fixture'); git('worktree', 'add', '-b', 'feature/reused', task);
  const config = loadConfig({ ALTCLI_TOKEN: 'a'.repeat(64), ALTCLI_DATA_DIR: join(directory, 'data'), ALTCLI_TMUX_SOCKET: join(directory, 't.sock'), ALTCLI_ENABLE_AGENT_LAUNCH: 'true' });
  const run = createRunner('tmux', config.tmuxSocket), store = new Store(config.dataDir), authority = new InputAuthority(store), catalog = new ProjectCatalog(store, config);
  const launches = new LaunchService(config, store, catalog, authority, () => {}, async () => sessionNamesOf(await listPanes(run)));
  try {
    // This boot's private server reuses session ID $0 for an unrelated session outside the worktree.
    await run(['-f', '/dev/null', 'new-session', '-d', '-s', 'unrelated', '-c', directory, '/bin/sleep', '300']);
    const project = await catalog.add({ path: root }), tree = (await catalog.discover([], []))[0]!.worktrees.find((w) => w.path === task)!;
    // A launch recorded in an earlier boot. Its saved server PID now belongs to this live test process.
    const item = { id: randomUUID(), projectId: project.id, worktreeId: tree.id, worktree: tree.identity!, commonDir: join(root, '.git'), branch: 'feature/reused', head: tree.head!,
      profile: { id: 'profile', revision: 1, label: 'CX', executable: 'codex', args: [], adapterHint: 'codex' as const, enabled: true }, executable: '/usr/bin/codex', sessionName: 'CX-feature-reused',
      environmentDigest: 'x', status: 'running' as const, phase: 'observed' as const, message: 'fixture', sessionId: '$0', windowId: '@0', placeholder: null, updatedAt: new Date().toISOString(),
      identity: { paneId: '%0', panePid: '1', serverPid: String(process.pid), serverStarted: '1', socketPath: config.tmuxSocket! } };
    store.db.prepare('INSERT INTO launches(id,value) VALUES(?,?)').run(randomUUID(), JSON.stringify({ requestId: randomUUID(), previewDigest: 'x', items: [item], createdAt: item.updatedAt }));
    const record = newAgent(item, item.updatedAt)!; record.boot = randomUUID(); record.endpoint = config.tmuxSocket!; saveAgent(store.db, record);
    const host = tmuxFinishHost(config, () => listPanes(run));
    assert.equal(await host.absent({ sessionId: '$0', serverPid: String(process.pid), serverStarted: '1' }), null, 'the host alone cannot tell');
    assert.deepEqual(await launches.missingSessions(), [item.id]);
    const finish = new FinishCoordinator({ config, store, projects: catalog, launches, authority, host,
      owner: () => null, delivery: () => false, agents: async () => [], closeTerminals: async () => {},
      remove: (input, parent) => catalog.remove(input, async () => {}, async () => 0, parent), discard: (input, parent) => catalog.discard(input, async () => {}, async () => 0, parent),
      reconcileChild: (kind, id) => kind === 'removal' ? catalog.reconcileRemoval(id) : catalog.reconcileDiscard(id) });
    const preview = await finish.preview({ projectId: project.id, worktreeId: tree.id });
    assert.deepEqual(preview.sessions, []); assert.deepEqual(preview.missing, [{ launchId: item.id, sessionName: item.sessionName }]); assert.deepEqual(preview.blockers, []);
    const done = await finish.confirm({ requestId: preview.requestId, digest: preview.digest, outcome: 'close', stopActive: false, confirm: true });
    assert.equal(done.status, 'done', done.message); assert.deepEqual(done.retired, [item.id]);
    assert.equal(agentFor(store.db, item)?.stoppedBy?.kind, 'finish'); assert.deepEqual(await launches.missingSessions(), []);
    assert.ok((await run(['list-sessions', '-F', '#{session_name}'])).includes('unrelated'), 'the unrelated occupant is untouched');
  } finally { await run(['kill-server']).catch(() => {}); store.close(); await rm(directory, { recursive: true, force: true }); }
});
test('private tmux: a running agent keeps its process generation after an update deletes its executable', async () => {
  const { launchProcess } = await import('../src/server/provider-checkpoint.ts');
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'altcli-deleted-')));
  // A literal suffix in the name must survive normalization of Linux's separate deletion marker.
  const executable = join(directory, 'versions', '1.0.0 (deleted)');
  const run = createRunner('tmux', join(directory, 't.sock'));
  try {
    await mkdir(dirname(executable)); await copyFile(process.execPath, executable, constants.COPYFILE_FICLONE);
    const ready = join(directory, 'ready');
    await run(['-f', '/dev/null', 'new-session', '-d', '-s', 'fixture', '-c', directory, executable, '-e', "require('node:fs').writeFileSync(process.argv[1],String(process.pid));setTimeout(()=>{},300000)", ready]);
    const panePid = (await run(['display-message', '-p', '-t', 'fixture', '#{pane_pid}'])).trim();
    for (let n = 0; n < 100 && !(await readFile(ready, 'utf8').catch(() => '')); n++) await wait(20);
    assert.equal(await readFile(ready, 'utf8'), panePid, 'the foreground fixture finished starting');
    const item = (path: string) => ({ identity: { panePid }, executable: path }) as unknown as LaunchInstance;
    const before = await launchProcess(item(executable)); assert.ok(before, 'the installed executable matches');
    assert.equal(await launchProcess(item(join(directory, 'versions', '1.0.0'))), null, 'a literal suffix belongs to the filename');
    await rm(dirname(executable), { recursive: true });
    assert.deepEqual(await launchProcess(item(executable)), before, 'the deleted path still names the same process generation');
    assert.equal(await launchProcess(item(executable + ' (deleted)')), null, 'the operating system marker is not a filename');
    assert.equal(await launchProcess(item(join(directory, 'versions', '2.0.0'))), null, 'another path is another program');
  } finally { await run(['kill-server']).catch(() => {}); await rm(directory, { recursive: true, force: true }); }
});

const savedCodexArgs=['--sandbox','danger-full-access','--ask-for-approval','never','--no-daemon'];
test('private tmux: relaunch an adopted shell child after Homebrew renames and removes its Cask',async()=>{
  const dir=await realpath(await mkdtemp(join(tmpdir(),'ac-upgrade-'))),repo=join(dir,'repo'),home=join(dir,'home');
  const old=join(dir,'Caskroom/codex/0.175.0'),binary=join(old,'bin/codex'),target=join(dir,'Caskroom/codex/0.177.3/bin/codex');
  const thread=randomUUID(),lock=join(home,'thread-writer-locks',thread+'.lock'),rollout=join(home,'sessions/2026/12/12','rollout-fixture-'+thread+'.jsonl');
  const config=loadConfig({ALTCLI_TOKEN:'a'.repeat(64),ALTCLI_ENABLE_AGENT_LAUNCH:'true',ALTCLI_DATA_DIR:join(dir,'data'),ALTCLI_TMUX_SOCKET:join(dir,'t.sock')});
  const run=createRunner('tmux',config.tmuxSocket),store=new Store(config.dataDir),catalog=new ProjectCatalog(store,config);
  const service=new LaunchService(config,store,catalog,new InputAuthority(store),()=>{},async()=>sessionNamesOf(await listPanes(run)));
  const priorHome=process.env.CODEX_HOME;process.env.CODEX_HOME=home;
  try{
    for(const path of [repo,dirname(binary),dirname(target),dirname(lock),dirname(rollout)])await mkdir(path,{recursive:true});
    execFileSync('git',['-C',repo,'init','-q','-b','main']);
    execFileSync('git',['-C',repo,'-c','user.name=Fixture','-c','user.email=test@example.invalid','-c','commit.gpgsign=false','-c','core.hooksPath=/dev/null','commit','-q','--allow-empty','-m','fixture']);
    // Real foreground PIDs and writer descriptors. The fixture reports argv without simulating provider confirmation.
    execFileSync('cc',['-x','c','-o',binary,'-'],{input:'#include <stdio.h>\n#include <unistd.h>\nint main(int n,char **a){if(n>1){for(int i=1;i<n;i++)puts(a[i]);fflush(stdout);sleep(300);}else getchar();return 0;}\n'});
    await copyFile(binary,target);await copyFile(binary,target+'-code-mode-host');
    await writeFile(lock,'');await writeFile(rollout,JSON.stringify({type:'session_meta',payload:{id:thread,cwd:repo,source:'cli',originator:'codex-tui'}})+'\n');
    const project=await catalog.add({path:repo}),tree=(await catalog.discover([],[]))[0]!.worktrees[0]!;
    service.defaults.save('codex',target,0);
    const paneId=(await run(['-f','/dev/null','new-session','-d','-P','-F','#{pane_id}','-s','external','-c',repo,'/bin/bash','--noprofile','--norc','-i'])).trim();
    const identity=(await listPanes(run))[0]!.identity;
    await run(['send-keys','-t',paneId,'-l',"'"+binary+"' 3<>'"+lock+"' 4<>'"+rollout+"'"]);
    await run(['send-keys','-t',paneId,'Enter']);
    for(let i=0;i<80 && (await listPanes(run))[0]?.command!=='codex';i++)await wait(25);
    const cliPid=(await foregroundPid(identity.panePid))!;
    const proposal=await service.previewPaneAdoption({projectId:project.id,worktreeId:tree.id,identity,cliPid});
    assert.equal(proposal.recoveryProfile,null);
    const adopted=await service.confirmPaneAdoption({requestId:proposal.requestId,digest:proposal.digest,confirm:true});
    const profile=await service.profile({label:'CX',executable:'codex',args:savedCodexArgs,adapterHint:'codex',enabled:true});
    await rename(old,old+'.upgrading');await rm(old+'.upgrading',{recursive:true});
    await service.runRecovery();
    assert.match(service.recoveryViews()[0]!.detail,/Homebrew/);
    assert.equal((await service.inspect(adopted.id)).status,'running');
    service.relaunchActivity=(_pane,_kind,_tree,pid)=>{assert.equal(pid,cliPid);return 1;};
    assert.equal((await service.relaunchOptions(adopted.id)).current,thread);
    const p=await service.preview({projectId:project.id,recreateLaunchIds:[adopted.id],relaunch:true,resume:true,conversationIds:{[adopted.id]:thread}});
    assert.deepEqual(p.items[0]?.profile,profile);
    assert.deepEqual(p.items[0]?.resume?.args,[...savedCodexArgs,'resume',thread]);
    assert.equal(p.items[0]?.relaunch?.exitShell,true);assert.equal(await foregroundPid(identity.panePid),cliPid);
    const result=await service.confirm({requestId:p.requestId,previewDigest:p.digest,confirm:true,resume:true,relaunch:true});
    const replacement=result.items[0]!;
    assert.equal(replacement.identity?.paneId,paneId,replacement.message);
    assert.notEqual(replacement.identity?.panePid,identity.panePid);
    assert.equal((await run(['display-message','-p','-t',paneId,'#{@altcli_launch}'])).trim(),replacement.id);
    // Confirmation returns once the respawned process is observed, which can precede its first output.
    const resumed=async()=>(await run(['capture-pane','-p','-t',paneId])).includes([...savedCodexArgs,'resume',thread].join('\n'));
    for(let i=0;i<80 && !await resumed();i++)await wait(25);
    assert.ok(await resumed());
    assert.equal(service.recoveryViews()[0]!.pendingLaunchId,replacement.id);
  }finally{
    await run(['kill-server']).catch(()=>{});store.close();
    if(priorHome===undefined)delete process.env.CODEX_HOME;else process.env.CODEX_HOME=priorHome;
    await rm(dir,{recursive:true,force:true});
  }
});

test('external pane adoption binds the selected foreground CLI and verifies its recovery recipe',async()=>{
  const dir=await realpath(await mkdtemp(join(tmpdir(),'ac-adopt-'))),repo=join(dir,'repo');
  const binary=join(dir,'Caskroom/codex/0.177.3/bin/codex'),home=join(dir,'provider'),thread=randomUUID();
  const lock=join(home,'thread-writer-locks',thread+'.lock'),rollout=join(home,'sessions/2026/12/09','rollout-fixture-'+thread+'.jsonl');
  const priorHome=process.env.CODEX_HOME;process.env.CODEX_HOME=home;
  const config=loadConfig({ALTCLI_TOKEN:'a'.repeat(64),ALTCLI_ENABLE_AGENT_LAUNCH:'true',ALTCLI_DATA_DIR:join(dir,'data'),ALTCLI_TMUX_SOCKET:join(dir,'t.sock')});
  const run=createRunner('tmux',config.tmuxSocket),store=new Store(config.dataDir),catalog=new ProjectCatalog(store,config);
  const service=()=>new LaunchService(config,store,catalog,new InputAuthority(store),()=>{},async()=>sessionNamesOf(await listPanes(run)));
  try {
    for(const path of [repo,dirname(binary),dirname(lock),dirname(rollout)])await mkdir(path,{recursive:true});
    execFileSync('git',['-C',repo,'init','-q','-b','main']);
    execFileSync('git',['-C',repo,'-c','user.name=Fixture','-c','user.email=test@example.invalid','-c','commit.gpgsign=false','-c','core.hooksPath=/dev/null','commit','-q','--allow-empty','-m','fixture']);
    execFileSync('cc',['-x','c','-o',binary,'-'],{input:'#include <unistd.h>\nint main(void) { sleep(300); return 0; }\n'});
    await writeFile(lock,'');await writeFile(rollout,JSON.stringify({type:'session_meta',payload:{id:thread,cwd:repo,source:'cli',originator:'codex-tui'}})+'\n');
    const project=await catalog.add({path:repo}),tree=(await catalog.discover([],[]))[0]!.worktrees[0]!;
    const launches=service();
    const profile=await launches.profile({label:'CX',executable:binary,args:savedCodexArgs,adapterHint:'codex',purpose:'agent',enabled:true});
    const paneId=(await run(['-f','/dev/null','new-session','-d','-P','-F','#{pane_id}','-s','external','-c',repo,'/bin/bash','--noprofile','--norc','-i'])).trim();
    const identity=(await listPanes(run))[0]!.identity;
    const target={projectId:project.id,worktreeId:tree.id,identity,cliPid:identity.panePid};
    await assert.rejects(launches.previewPaneAdoption(target),/foreground coding CLI/);
    await run(['send-keys','-t',paneId,'-l',"'"+binary+"' 300 3<>'"+lock+"' 4<>'"+rollout+"'"]);
    await run(['send-keys','-t',paneId,'Enter']);
    for(let i=0;i<80 && (await listPanes(run))[0]?.command!=='codex';i++)await wait(25);
    target.cliPid=(await foregroundPid(identity.panePid))!;
    assert.notEqual(target.cliPid,identity.panePid,await run(['capture-pane','-p','-t',paneId]));
    const preview=await launches.previewPaneAdoption(target);
    assert.deepEqual(preview.recoveryProfile,profile);
    assert.equal(preview.conversationId,thread);assert.equal(preview.recoveryReady,true);assert.equal(launches.batches().length,0);
    const confirm=()=>launches.confirmPaneAdoption({requestId:preview.requestId,digest:preview.digest,confirm:true});
    const sibling=(await run(['split-window','-d','-P','-F','#{pane_id}','-t',paneId,'-c',repo,'/bin/sleep','300'])).trim();
    await assert.rejects(confirm(),/changed/);
    const shared=await launches.previewPaneAdoption(target);
    assert.equal(shared.recoveryReady,false);assert.equal(shared.conversationId,thread);
    await run(['kill-pane','-t',sibling]);
    const adopted=await confirm();assert.equal((await confirm()).id,adopted.id);
    await assert.rejects(launches.previewPaneAdoption(target),/already has/);
    await assert.rejects(launches.previewCleanup(adopted.id),/external/);
    const restarted=service();await restarted.runRecovery();
    assert.equal(restarted.recoveryViews()[0]?.detail,'Recovery ready.');
    assert.equal(restarted.recoveryViews()[0]?.conversationId,thread);
    assert.equal((await run(['display-message','-p','-t',paneId,'#{@altcli_launch}'])).trim(),'');
    restarted.stopManagingPane(adopted.id,{confirm:true});
    assert.equal(restarted.recoveryViews()[0]?.intent,'stopped');
    assert.equal((await listPanes(run))[0]?.command,'codex');
    await restarted.profile({label:'Another',executable:binary,args:['--no-daemon'],adapterHint:'codex',enabled:true});
    const ambiguous=await restarted.previewPaneAdoption(target);
    assert.equal(ambiguous.profileChoices?.preferredId,null);
    await assert.rejects(restarted.confirmPaneAdoption({requestId:ambiguous.requestId,digest:ambiguous.digest,confirm:true}),{code:'PROFILE_REQUIRED'});
    const fresh=await restarted.previewPaneAdoption({...target,profileId:profile!.id});
    await restarted.confirmPaneAdoption({requestId:fresh.requestId,digest:fresh.digest,confirm:true});
    await run(['kill-session','-t',adopted.sessionId!]);
    const afterLoss=service();await afterLoss.runRecovery();
    const replacement=afterLoss.batches().flatMap(b=>b.items).find(i=>i.recreates?.launchId===fresh.requestId);
    assert.equal(replacement?.sessionName,'external');assert.equal(replacement.resume?.conversationId,thread);
    assert.deepEqual(replacement.resume?.args,[...savedCodexArgs,'resume',thread]);
    assert.equal(replacement.adopted,undefined);
  } finally {
    await run(['kill-server']).catch(()=>{});store.db.close();
    if(priorHome===undefined)delete process.env.CODEX_HOME;else process.env.CODEX_HOME=priorHome;
    await rm(dir,{recursive:true,force:true});
  }
});

test('host-wide external agents require adoption in checkout roots, subdirectories and non-Git directories', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'ac-ext-')));
  const repo = join(dir, 'main'), linked = join(dir, 'task'), sub = join(linked, 'src'), plain = join(dir, 'plain');
  const binary = join(dir, 'codex');
  const config = loadConfig({ ALTCLI_TOKEN: 'a'.repeat(64), ALTCLI_ENABLE_AGENT_LAUNCH: 'true', ALTCLI_ENABLE_INPUT: 'true',
    ALTCLI_DATA_DIR: join(dir, 'data'), ALTCLI_TMUX_SOCKET: join(dir, 't.sock') });
  const run = createRunner('tmux', config.tmuxSocket), store = new Store(config.dataDir);
  const plane = new ControlPlane(new Controller(config, store, new TmuxAdapter(run)));
  try {
    await mkdir(repo); await mkdir(plain);
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid',
      '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { stdio: 'pipe' });
    git('init', '-b', 'main'); git('commit', '--allow-empty', '-m', 'fixture'); git('worktree', 'add', '-b', 'task', linked);
    await mkdir(sub);
    execFileSync('cc', ['-x', 'c', '-o', binary, '-'], { input: '#include <unistd.h>\nint main(void){write(1,"fixture ready",13);sleep(300);}\n' });
    await run(['-f', '/dev/null', 'new-session', '-d', '-s', 'nested', '-c', sub, binary]);
    const nestedOnly = await plane.workspaces();
    assert.equal(nestedOnly.directoryAgents![0]!.worktreeRoot, linked);
    assert.ok(nestedOnly.projects?.some(p => p.worktrees.some(t => t.path === linked)));
    for (const [name, cwd] of [['root', repo], ['linked', linked], ['plain', plain]] as const)
      await run(['-f', '/dev/null', 'new-session', '-d', '-s', name, '-c', cwd, binary]);
    await run(['new-session', '-d', '-s', 'other', '-c', plain, '/bin/sleep', '300']);
    const before = await plane.workspaces(), candidates = before.directoryAgents!;
    assert.deepEqual(candidates.map(a => a.directory).sort(), [repo, linked, sub, plain].sort());
    assert.ok(candidates.every(a => !a.managementId && a.cliPid && !a.reason));
    assert.deepEqual(Object.fromEntries(candidates.map(a => [a.directory, a.worktreeRoot])),
      { [repo]: repo, [linked]: linked, [sub]: linked, [plain]: undefined });
    assert.ok(before.workspaces.every(w => w.group === null));
    const candidate = candidates.find(a => a.directory === linked)!;
    const group = (await plane.state()).groups.find(g => g.repository === linked)!;
    assert.deepEqual(group.members, []);
    const proposal = before.workspaces.find(w => w.cwd === linked)!.agents[0]!.session!;
    await assert.rejects(plane.selectGroup(group.id, { members: [proposal.id], expectedRevision: group.revision,
      registrations: { [proposal.id]: proposal.registrationId } }), /changed|Add this agent/);
    for (const a of [candidate, candidates.find(a => a.directory === plain)!, candidates.find(a => a.directory === sub)!]) {
      const scope = a.projectId ? { projectId: a.projectId, worktreeId: a.worktreeId } : { directory: a.directory };
      const preview = await plane.launches.previewPaneAdoption({ ...scope, identity: a.identity, cliPid: a.cliPid });
      const confirm = { requestId: preview.requestId, digest: preview.digest, confirm: true };
      const managed = await plane.launches.confirmPaneAdoption(confirm);
      assert.equal((await plane.launches.confirmPaneAdoption(confirm)).id, managed.id);
      const after = await plane.workspaces();
      if (a === candidate) {
        assert.deepEqual(after.workspaces.find(w => w.cwd === linked)!.group, [a.identity.paneId]);
        assert.ok(!after.directoryAgents!.some(r => r.directory === linked));
        assert.ok(store.projects().some(p => p.id === a.projectId));
      } else {
        assert.equal(after.directoryAgents!.find(r => r.directory === a.directory)?.managementId, managed.id);
        assert.match((await plane.launches.capture(managed.id)).text, /fixture ready/);
        assert.equal((await plane.launches.target(managed.id)).identity.paneId, a.identity.paneId);
      }
      plane.launches.stopManagingPane(managed.id, { confirm: true });
      assert.ok((await plane.workspaces()).directoryAgents!.some(r => r.directory === a.directory && !r.managementId));
    }
  } finally {
    await run(['kill-server']).catch(() => {}); store.db.close(); await rm(dir, { recursive: true, force: true });
  }
});
