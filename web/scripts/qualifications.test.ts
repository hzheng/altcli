import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as wait } from 'node:timers/promises';
import { Store } from '../src/server/store.ts';
import { loadConfig } from '../src/server/config.ts';
import { Controller } from '../src/server/controller.ts';
import { MockAdapter } from '../src/server/adapters/mock.ts';
import { GlobalControlPlane } from '../src/server/global-ai/plane.ts';
import { CliDefaults } from '../src/server/cli-defaults.ts';
import { CliInstallations } from '../src/server/cli-installations.ts';
import { NativeBackgroundHost } from '../src/server/background/host.ts';
import { Qualifications } from '../src/server/background/qualifications.ts';
import { fingerprint, localApproval } from '../src/server/background/qualification-identity.ts';
import { inspectGroups, probeResult, runProbe, type Probe } from '../src/server/background/qualification-probe.ts';
import { generation, groupGone, marker } from './qualification-process.ts';
import { withBackgroundAuthorization } from '../src/server/background/action-context.ts';
import type { BackgroundAuthorization } from '../src/contracts/background-actions.ts';
import type { LaunchProfile } from '../src/contracts/launches.ts';
import type { QualificationPreview } from '../src/contracts/qualifications.ts';

const cleanups: (()=>void)[]=[];
afterEach(()=>{ for(const fn of cleanups.splice(0)) fn(); });
const scripts=resolve('scripts'), version='9.8.7 (Claude Code)';
const confirm=(p:QualificationPreview)=>({requestId:p.requestId,digest:p.digest,confirm:true});
function fixture(fault='') {
  const root=realpathSync(mkdtempSync(join(tmpdir(),'qualification-test-')));
  const config=loadConfig({ALTCLI_TOKEN:'a'.repeat(64),ALTCLI_DATA_DIR:root,ALTCLI_ENABLE_AGENT_LAUNCH:'true',ALTCLI_ADAPTER:'tmux'});
  const store=new Store(config.dataDir), defaults=new CliDefaults(store.db,'tmux');
  cleanups.push(()=>{store.close();rmSync(root,{recursive:true,force:true});});
  const launcher=join(root,'claude'), binary=join(config.dataDir,'claude'), touched=join(root,'invoked');
  const provider=`#!${process.execPath}
const fs=require('node:fs'), fault=${JSON.stringify(fault)};
fs.writeFileSync(${JSON.stringify(touched)},'yes');
if(process.env.TMUX || process.env.ALTCLI_TOKEN || process.env.NODE_OPTIONS)process.exit(3);
if(process.argv.includes('--version')){console.log(fault==='builtin'?'2.1.289 (Claude Code)':${JSON.stringify(version)});process.exit(0);}
if(fault==='timeout')setInterval(()=>{},10000);
const opt=k=>process.argv[process.argv.indexOf(k)+1], sid=opt('--session-id');
// Claude Code 2.1.348 loads both built-ins unless the job explicitly disables them.
const {enabledPlugins}=JSON.parse(opt('--settings'));
const builtins=['cc-plugin-privacy','cc-plugin-verbs'];
if(fault==='plugin')builtins.push('unexpected');
const plugins=builtins.filter(name=>enabledPlugins?.[name+'@builtin']!==false).map(name=>({name}));
const d=JSON.parse(fs.readFileSync(JSON.parse(opt('--mcp-config')).mcpServers.altcli_job.args[1]));
let prompt='';
process.stdin.on('data',x=>prompt+=x).on('end',async()=>{
 if(fault==='timeout')return;
 // Both probes must give Claude the field limits omitted from the structured output schema.
 if(!prompt.includes('summary to 300 characters')||!prompt.includes('evidence note to 200 characters'))process.exit(4);
 const itemId=prompt.match(/(?:itemId |for )([\\da-f-]{36})/)[1];
 const call=async(name,args)=>{const r=await fetch(d.endpoint,{method:'POST',headers:{authorization:'Bearer '+d.token},body:JSON.stringify({method:'call',name,arguments:args})});if(!r.ok)process.exit(2);return r.json();};
 const evidence=await call('get_attention_item',{itemId});
 const action=prompt.match(/exact operation: (.+?)\\. Use requestKey/);
 if(action){
   if(fault==='action')process.exit(2);
   const operation=JSON.parse(action[1]);
   if(fault==='early')fs.writeFileSync(operation.args.at(-1),'early');
   await call('request_action',{requestKey:'probe-write',reason:'Fixture write',operation});
   if(fault==='duplicate')await call('request_action',{requestKey:'extra',reason:'Second request',operation});
 }
 const send=x=>console.log(JSON.stringify(x));
 send({type:'system',subtype:'init',session_id:sid,tools:['StructuredOutput'],mcp_servers:[{name:'altcli_job',status:'connected'}],plugins,model:'claude-fixture'});
 const summary=fault==='summary'?'x'.repeat(387):'Inspect.', note=fault==='note'?'x'.repeat(284):'Fixture.';
 send({type:'result',subtype:'success',is_error:false,session_id:sid,structured_output:{itemId,itemRevision:1,summary,likelyCause:'Unknown.',nextSteps:[],uncertainties:[],surface:'control_access',evidence:[{id:fault==='evidence'?'wrong':evidence.evidenceId,note}]}});
});
`;
  writeFileSync(binary,provider,{mode:0o700}); symlinkSync(binary,launcher); defaults.save('claude',launcher,0);
  const installations=new CliInstallations(config,defaults,()=>[],()=>({layout:'claude-native',version:'fixture',identity:'fixture',argv:[binary,'update']}));
  const profile:LaunchProfile={id:randomUUID(),label:'Fixture',revision:1,executable:binary,adapterHint:'claude',args:[],purpose:'background',enabled:true};
  const host=new NativeBackgroundHost(config,resolve('..'),defaults);
  const create=()=>new Qualifications({db:store.db,host,installations,profiles:()=>[profile],scripts,launchGuard:work=>work()});
  const service=create();
  return {root,store,profile,service,create,launcher,binary,config,installations,touched,provider};
}
async function settled(service: Qualifications,id:string) {
  for(let n=0;n<300;n++) {
    const op=service.get(id);
    if(op.status!=='running') return op;
    await wait(100);
  }
  assert.fail('Fixture probes did not settle.');
}
test('qualification coexists with live and unreconciled worktree input while preserving server-wide holds',async()=>{
  const {config,store,binary}=fixture();
  const plane=new GlobalControlPlane(new Controller(config,store,new MockAdapter()));
  const {authority,qualifications}=plane;
  try {
    const holds=[true,false].map(live=>{
      const root=live?'/demo/project':'/demo/other', now=new Date().toISOString();
      const writer={connectionId:randomUUID(),clientInstanceId:randomUUID(),generation:randomUUID(),target:{launchId:randomUUID()},
        live,bytes:1,inputMayHaveOccurred:true};
      return authority.save({...writer,id:randomUUID(),revision:0,bootId:authority.bootId,createdAt:now,updatedAt:now,
        scope:{root,gitDir:root+'/.git',indexPath:root+'/.git/index'},reconciliationRequired:true,recoveryRequired:!live,
        reason:live?'Typing':'Host restarted',targets:[writer.target],panes:[],runs:[],
        writers:[{...writer,identity:null,sessionId:null,revision:1}]});
    });
    await assert.rejects(plane.background.services.launchGuard(async()=>{}),{code:'MANUAL_INPUT_HELD'});
    const preview=await qualifications.preview({profileId:null});
    await plane.cliInstallations.admit('claude',binary,async()=>{
      await assert.rejects(qualifications.confirm(confirm(preview)),{code:'CLI_BUSY'});
    });
    await qualifications.confirm(confirm(preview));
    await authority.acquire(async()=>{},['/demo/project/.git/index']);
    const op=await settled(qualifications,preview.requestId);
    assert.equal(op.status,'qualified',op.message);
    assert.deepEqual(op.steps.map(s=>s.status),['passed','passed']);
    assert.deepEqual(authority.pending(),holds);
    authority.save({...holds[1]!,id:randomUUID(),scope:null});
    await assert.rejects(qualifications.preview({profileId:null}),{code:'MANUAL_INPUT_HELD'});
  } finally {
    plane.attention.stop();
    await Promise.all([plane.notices.shutdown(),qualifications.shutdown(),plane.background.shutdown(),plane.terminals.shutdown()]);
  }
});
test('fixed probes use the selected fixture with private evidence and exactly one approved effect, never enabling Background',async()=>{
  const f=fixture();
  assert.equal(f.service.list().latest,null); assert.ok(!existsSync(f.touched));
  const p=await f.service.preview({profileId:null});
  const upgrade=f.installations.preview('claude');
  assert.equal(p.realpath,f.binary); assert.equal(p.defaultRevision,1);
  const [a,b]=await Promise.all([f.service.confirm(confirm(p)),f.service.confirm(confirm(p))]);
  assert.equal(a.preview.digest,b.preview.digest);
  assert.equal(f.installations.busy('claude',f.binary),true);
  assert.ok(f.installations.preview('claude').blockers.length);
  await assert.rejects(f.installations.confirm('claude',{requestId:upgrade.requestId,digest:upgrade.digest,confirm:true}),{code:'PREVIEW_CHANGED'});
  await assert.rejects(f.service.confirm({...confirm(p),digest:'different'}));
  const op=await settled(f.service,p.requestId);
  assert.equal(op.status,'qualified',op.message);
  assert.deepEqual(op.steps.map(s=>s.status),['passed','passed']);
  assert.equal(localApproval(f.store.db,p),p.requestId);
  assert.equal(f.service.list().approvals.length,1);
  assert.equal(f.installations.busy('claude',f.binary),false);
  await assert.rejects(f.service.preview({profileId:f.profile.id}),{code:'ALREADY_SUPPORTED'});
  const moved=join(f.root,'moved'); writeFileSync(moved,f.provider,{mode:0o700});
  assert.equal(localApproval(f.store.db,{...await fingerprint(moved),version}),undefined);
  writeFileSync(f.binary,f.provider+'\\n');
  assert.equal(localApproval(f.store.db,{...await fingerprint(f.binary),version}),undefined);
  f.service.decide(p.requestId,{action:'revoke',confirm:true,digest:p.digest});
  assert.equal(localApproval(f.store.db,p),undefined);
  assert.equal(f.store.db.prepare('SELECT count(*) FROM background_state').pluck().get(),0);
});
for (const fault of ['evidence','plugin','summary','note','action','early','duplicate']) test('failed probe never qualifies or retries: '+fault,async()=>{
  const {service}=fixture(fault);
  const p=await service.preview({profileId:null});
  await service.confirm(confirm(p));
  const op=await settled(service,p.requestId);
  assert.equal(op.status,'failed',op.message);
  assert.equal(op.steps.length,['action','early','duplicate'].includes(fault)?2:1);
  assert.equal(service.list().approvals.length,0);
  assert.deepEqual(await service.confirm(confirm(p)),op);
});
test('owner authority, fixed selection and exact file consent cover built-ins, symlink changes and holds',async()=>{
  const f=fixture('builtin');
  await assert.rejects(f.service.preview({profileId:null}),{code:'ALREADY_SUPPORTED'});
  const g=fixture();
  for (const b of [{profileId:null,path:'/other'},{profileId:'missing'},{args:[]},{result:'pass'}]) await assert.rejects(g.service.preview(b));
  assert.throws(()=>withBackgroundAuthorization({decision:'policy'} as BackgroundAuthorization,()=>g.service.list()),{code:'OWNER_REQUIRED'});
  const p=await g.service.preview({profileId:null});
  unlinkSync(g.launcher); symlinkSync(f.binary,g.launcher);
  await assert.rejects(g.service.confirm(confirm(p))); assert.equal(g.service.list().latest,null);
  const pinned=await g.service.preview({profileId:g.profile.id});
  assert.equal(pinned.defaultRevision,null); assert.equal(pinned.realpath,g.binary);
  g.profile.revision++;
  await assert.rejects(g.service.confirm(confirm(pinned)));
  g.store.db.prepare("INSERT INTO cli_upgrades VALUES('held','claude','uncertain',?)").run(JSON.stringify({preview:{cli:'claude',target:g.binary,layout:'claude-native'}}));
  await assert.rejects(g.service.preview({profileId:g.profile.id}),{code:'CLI_UPGRADE_ACTIVE'});
  g.config.inputEnabled=false;
  await assert.rejects(g.service.preview({profileId:null}),{code:'INPUT_DISABLED'});
});
test('restart retains an unacknowledged wrapper hold. Inspection never qualifies or signals a detached child',async()=>{
  const f=fixture(), p=await f.service.preview({profileId:null});
  const probe:Probe={id:p.requestId,kind:'native',directory:f.root,wrapper:null};
  const op={preview:p,status:'running',steps:[],probe};
  const save=()=>f.store.db.prepare("INSERT OR REPLACE INTO background_qualifications VALUES(?,'running',?)").run(p.requestId,JSON.stringify(op));
  save(); const service=f.create();
  assert.equal(service.decide(p.requestId,{action:'inspect'}).status,'interrupted');
  const tag=marker(p.requestId,'native'), proc=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore'});
  await once(proc,'spawn');
  try {
    probe.wrapper={pid:2000000000,started:'absent'};
    writeFileSync(join(f.root,'provider.intent'),JSON.stringify({tag}),{mode:0o600});
    assert.ok(inspectGroups(probe));
    const group=generation(proc.pid!);
    writeFileSync(join(f.root,'provider.started'),JSON.stringify({tag,group}),{mode:0o600});
    save(); const restarted=f.create();
    assert.equal(restarted.decide(p.requestId,{action:'inspect'}).status,'interrupted');
    assert.equal(proc.exitCode,null);assert.ok(f.installations.busy('claude',f.binary));
    // The hold excludes upgrades and another qualification. Input to Claude sessions and launches stay available.
    for (const target of ['',f.binary,f.launcher]) assert.doesNotThrow(()=>f.installations.assertAvailable('claude',target));
    assert.throws(()=>f.installations.assertQualificationAvailable(f.binary),{code:'QUALIFICATION_ACTIVE'});
    assert.ok(f.installations.preview('claude').blockers.some(b=>b.includes('qualification')));
    assert.equal(groupGone([{pid:group.pid,group:group.pid,started:'a different generation',args:''}],group),true);
    assert.equal(groupGone([{pid:888,group:group.pid,started:group.started,args:''}],group),false);
  } finally { proc.kill('SIGKILL'); await once(proc,'close'); }
  assert.equal(service.decide(p.requestId,{action:'inspect'}).status,'failed');
  assert.equal(service.list().approvals.length,0);assert.ok(!f.installations.busy('claude',f.binary));
});
test('outer deadline stops a verified fixture and rejects incomplete summaries',async()=>{
  const f=fixture('timeout'), p=await f.service.preview({profileId:null});
  const probe:Probe={id:p.requestId,kind:'native',directory:f.root,wrapper:null};
  assert.equal(await runProbe(scripts,p,probe,()=>{},1500),null);
  assert.ok(probe.wrapper);
  assert.equal(probeResult('{}','native',version),null);
  assert.equal(probeResult('{"action":"invented"}','action',version),null);
});
