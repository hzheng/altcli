import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, renameSync, unlinkSync, readFileSync, existsSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { CliDefaults } from '../src/server/cli-defaults.ts';
import { CliInstallations, installationLayout, type InstallationUse } from '../src/server/cli-installations.ts';
import { loadConfig } from '../src/server/config.ts';
import { WorkflowStore } from '../src/server/workflow-store.ts';
import { Store } from '../src/server/store.ts';
import { inspectUpgrade } from '../src/server/upgrade.ts';
import { AttentionService } from '../src/server/attention/service.ts';
import { withBackgroundAuthorization } from '../src/server/background/action-context.ts';

test('host defaults and managed upgrade consent use the selected installation throughout', async () => {
  const root=realpathSync(mkdtempSync(join(tmpdir(),'altcli-installations-')));
  const config=loadConfig({ALTCLI_DATA_DIR:root,ALTCLI_ENABLE_AGENT_LAUNCH:'true',ALTCLI_TOKEN:'a'.repeat(64)});
  const store=new Store(config.dataDir), defaults=new CliDefaults(store.db,'tmux'), home=join(root,'home'), prefix=join(root,'brew prefix');
  let uses: InstallationUse[]=[];
  const service=new CliInstallations(config,defaults,()=>uses,(cli,launcher,target)=>installationLayout(cli,launcher,target,home,[prefix]));
  const file=(p:string,s:string)=>{mkdirSync(dirname(p),{recursive:true}); writeFileSync(p,s,{mode:0o700});};
  const bin=join(prefix,'bin'), log=join(root,'called'), release=join(root,'release');
  try {
    // Like Homebrew's analytics curl, a short-lived helper outlives the updater in its process group.
    file(join(bin,'brew'),`#!/bin/sh\nprintf '%s\\n' "$@" "$HOMEBREW_NO_INSTALL_CLEANUP" "$HOMEBREW_NO_INSTALLED_DEPENDENTS_CHECK" >> "${log}"\nwhile [ ! -f "${release}" ]; do sleep .05; done\nsleep 0.5 >/dev/null 2>&1 &\n`);
    for(const [cli,cask,artifact] of [['codex','codex','bin/codex'],['agy','antigravity-cli','antigravity']] as const) {
      const caskDir=join(prefix,'Caskroom',cask), exe=join(caskDir,'1.0.0',artifact), launcher=join(bin,cli);
      file(exe,'#!/bin/sh\nexit 1\n');symlinkSync(exe,launcher);
      const receipt=join(caskDir,'.metadata/INSTALL_RECEIPT.json');
      file(receipt,JSON.stringify({source:{tap:'homebrew/cask',version:'0'}}));
      const initial=defaults.resolve(cli,{PATH:bin});assert.equal(initial.source?.revision,0);
      service.save(cli,{expectedRevision:0,executable:launcher});
      assert.throws(()=>service.preview(cli),/manual upgrade/);
      file(receipt,JSON.stringify({source:{tap:'homebrew/cask',version:'1.0.0'},uninstall_artifacts:[{binary:[artifact,{target:cli}]}]}));
      const preview=service.preview(cli);assert.deepEqual(preview.argv,[join(bin,'brew'),'upgrade','--cask',cask]);
      assert.equal(installationLayout(cli,exe,exe,home,[prefix]),null);
      assert.equal(defaults.resolve(cli,{PATH:'/missing'}).realpath,exe);
      assert.equal(defaults.resolve(launcher,{}).source,undefined);
      assert.throws(()=>service.save(cli,{expectedRevision:0,executable:null}),/Another edit/);
      defaults.save(cli,null,1);assert.equal(defaults.resolve(cli,{PATH:bin}).source?.revision,2);
      defaults.save(cli,launcher,2);
      await assert.rejects(service.confirm(cli,{requestId:preview.requestId,digest:preview.digest,confirm:true}),/Preview again/);
    }
    const native=join(home,'.local/bin/claude'), version=join(home,'.local/share/claude/versions/2.1.337');
    file(version,'#!/bin/sh\nexit 0\n');mkdirSync(dirname(native),{recursive:true});symlinkSync(version,native);
    assert.throws(()=>defaults.save('codex',version,3),{code:'CLI_PATH'});
    assert.equal(installationLayout('claude',version,version,home,[prefix]),null);
    const otherHome=join(root,'unrelated-home'), lookalike=join(otherHome,'.local/bin/claude');
    mkdirSync(dirname(lookalike),{recursive:true});symlinkSync(version,lookalike);
    assert.equal(installationLayout('claude',lookalike,version,home,[prefix]),null);
    defaults.save('claude',native,0);assert.deepEqual(service.preview('claude').argv,[native,'update']);
    const claude=service.list().find(row=>row.cli==='claude')!;
    assert.equal(claude.qualified.resume,null);
    assert.equal(service.list().find(row=>row.cli==='codex')!.qualified.resume,null);
    assert.ok(claude.qualified.background?.length);
    assert.equal(existsSync(log),false);
    const initial=defaults.resolve('claude',{}).source;
    const replacement=version.replace('337','338'); file(replacement,'#!/bin/sh\nexit 0\n');
    symlinkSync(replacement,native+'.new');renameSync(native+'.new',native);
    assert.notDeepEqual(defaults.resolve('claude',{}).source,initial);
    assert.equal(defaults.resolve(version,{}).realpath,version);
    unlinkSync(native);assert.throws(()=>defaults.resolve('claude',{PATH:bin}),/unavailable/);
    for(const path of [root, native, 'relative/claude',root+'/\nclaude']) assert.throws(()=>defaults.save('claude',path,1));
    const preview=service.preview('codex'), consent={requestId:preview.requestId,digest:preview.digest,confirm:true};
    const missing=new Set(['old','held']);
    uses=['old','new','held'].map(id=>({id,name:'CX-core',tool:'codex',recorded:preview.target,next:'/new/codex',busy:id==='held',
      destination:{surface:'launch',projectId:'project',worktreeId:'core',launchId:id,repository:'/repo'}}));
    assert.deepEqual(service.list(missing).find(s=>s.cli==='codex')!.drift.map(s=>s.id),['new','held']);
    const affected=service.preview('codex',missing);
    assert.deepEqual(affected.sessions.map(s=>s.id),['held','new']);
    assert.ok(affected.blockers.length);
    uses=[];
    await withBackgroundAuthorization({actionId:'fixture',decision:'policy',policyRevision:1,at:new Date().toISOString()},async()=>{
      assert.throws(()=>service.save('codex',{executable:null,expectedRevision:3}),{code:'OWNER_REQUIRED'});
      await assert.rejects(service.confirm('codex',consent),{code:'OWNER_REQUIRED'});
    });
    await service.admit('codex',preview.target,async()=>{
      await assert.rejects(service.confirm('codex',consent),{code:'PREVIEW_CHANGED'});
    });
    uses=[{id:'peer',name:'Working peer',tool:'codex',recorded:preview.target,next:preview.target,busy:true}];
    await assert.rejects(service.confirm('codex',consent),/Preview again/); uses=[];
    const [first,duplicate]=await Promise.all([service.confirm('codex',consent),service.confirm('codex',consent)]);
    assert.equal(first.preview.requestId,duplicate.preview.requestId);
    assert.throws(()=>service.assertAvailable('codex'),/unresolved upgrade/);service.assertAvailable('claude');
    service.assertAvailable('codex',join(root,'independent','codex'));
    await assert.rejects(service.admit('codex',preview.target,async()=>assert.fail('affected startup entered')),{code:'CLI_UPGRADE_ACTIVE'});
    await assert.rejects(service.confirm('codex',{...consent,digest:'other'}),/different consent/);
    assert.equal(inspectUpgrade(join(config.dataDir,'altcli.sqlite3')).blockers[0]?.kind,'cli-upgrade');
    service.save('codex',{executable:null,expectedRevision:3});
    unlinkSync(preview.launcher);writeFileSync(release,'go');
    for(let i=0;i<200 && service.get('codex',preview.requestId).status==='applying';i++) await delay(20);
    assert.equal(service.get('codex',preview.requestId).status,'uncertain');
    assert.equal(readFileSync(log,'utf8'),'upgrade\n--cask\ncodex\n1\n1\n');
    new WorkflowStore(store,join(root,'assignments'));
    const attention=new AttentionService(store.db);attention.reconcile(true);
    assert.equal(attention.feed().items[0]?.subject.type,'upgrade');
    const observed=await service.inspect('codex',preview.requestId);
    await service.reconcile('codex',preview.requestId,{digest:observed.digest,confirm:true});
    attention.reconcile();assert.equal(attention.feed().open,0);
    assert.equal((await service.confirm('codex',consent)).status,'reconciled');
    const nativeLog = join(root,'native-arguments');
    file(replacement,'#!/bin/sh\nprintf "%s\\n" "$@" > "'+nativeLog+'"\n');
    symlinkSync(replacement,native);
    const agyCask = join(prefix, 'Caskroom', 'antigravity-cli');
    const agyVersion = '1.5.29,4984632496750592';
    const payload = join(agyCask, agyVersion, 'antigravity');
    const wrapper = join(agyCask, agyVersion, '.homebrew-command-wrappers', 'agy');
    const wrapperReceipt = (name: string, executable: string) => file(join(agyCask, '.metadata/INSTALL_RECEIPT.json'),
      JSON.stringify({source: {tap: 'homebrew/cask', version: agyVersion}, uninstall_artifacts: [
        {command_wrapper: [name, {executable, env: {AGY_CLI_DISABLE_AUTO_UPDATE: 'true'}}]},
      ]}));
    for (const cli of ['agy','claude'] as const) {
      const p = service.preview(cli);
      if (cli === 'agy') unlinkSync(release);
      await service.confirm(cli,{requestId:p.requestId,digest:p.digest,confirm:true});
      if (cli === 'agy') {
        // The confirmed upgrade replaces the binary link with Homebrew's generated wrapper.
        file(payload, '#!/bin/sh\nexit 0\n');
        file(wrapper, '#!/bin/sh\nAGY_CLI_DISABLE_AUTO_UPDATE=true exec "'+payload+'" "$@"\n');
        wrapperReceipt('agy', payload);
        symlinkSync(wrapper, p.launcher+'.next'); renameSync(p.launcher+'.next', p.launcher);
        writeFileSync(release, 'go');
      }
      for (let i=0; i<200 && service.get(cli,p.requestId).status==='applying'; i++) await delay(20);
      const completed = service.get(cli,p.requestId);
      assert.equal(completed.status,'done');
      assert.deepEqual(completed.after, cli === 'agy' ? {target:wrapper, version:agyVersion} : {target:p.target, version:p.version});
    }
    const nextUpgrade = service.preview('agy');
    assert.deepEqual(nextUpgrade.argv, [join(bin,'brew'),'upgrade','--cask','antigravity-cli']);
    assert.equal(installationLayout('agy', wrapper, wrapper, home, [prefix]), null);
    file(payload, '#!/bin/sh\nexit 42\n');
    await assert.rejects(service.confirm('agy',{requestId:nextUpgrade.requestId,digest:nextUpgrade.digest,confirm:true}),/Preview again/);
    wrapperReceipt('unrelated', payload);
    assert.throws(()=>service.preview('agy'),/manual upgrade/);
    wrapperReceipt('agy', payload);
    unlinkSync(payload); symlinkSync(version, payload);
    assert.throws(()=>service.preview('agy'),/manual upgrade/);
    unlinkSync(payload); file(payload, '#!/bin/sh\nexit 0\n');
    assert.equal(readFileSync(nativeLog,'utf8'),'update\n');
    assert.ok(readFileSync(log,'utf8').endsWith('upgrade\n--cask\nantigravity-cli\n1\n1\n'));
    // The updater exits before its deadline and its helper outlives it: the deadline still kills the group and keeps it uncertain.
    service.upgradeDeadlineMs = 300;
    const late = service.preview('agy');
    await service.confirm('agy',{requestId:late.requestId,digest:late.digest,confirm:true});
    for (let i=0; i<200 && service.get('agy',late.requestId).status==='applying'; i++) await delay(20);
    const expired = service.get('agy',late.requestId);
    assert.deepEqual([expired.status,expired.exitCode],['uncertain',0]);
    let facts = await service.inspect('agy',late.requestId);
    for (let i=0; i<100 && facts.groupAlive; i++) { await delay(20); facts = await service.inspect('agy',late.requestId); }
    assert.equal(facts.groupAlive,false);
    await service.reconcile('agy',late.requestId,{digest:facts.digest,confirm:true});
    service.upgradeDeadlineMs = 600000;
    // A crash after reservation and before recording a PID is ambiguous across a backend restart.
    const op={...service.get('codex',preview.requestId),pid:null,status:'applying'};
    store.db.prepare("UPDATE cli_upgrades SET value=?,status='applying' WHERE id=?").run(JSON.stringify(op),preview.requestId);
    const restarted=new CliInstallations(config,defaults,()=>[]);
    assert.equal(restarted.get('codex',preview.requestId).status,'uncertain');assert.throws(()=>restarted.assertAvailable('codex'));
    config.inputEnabled=false;assert.throws(()=>restarted.save('agy',{executable:null,expectedRevision:3}),/owner access/);
    assert.equal(restarted.list().find(s=>s.cli==='agy')?.default.revision,3);
  } finally {writeFileSync(release,'go');store.close();rmSync(root,{recursive:true,force:true});}
});
