import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:https';
import { once } from 'node:events';
import { chmodSync, mkdtempSync, readFileSync, realpathSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { AttentionService } from '../src/server/attention/service.ts';
import { Store } from '../src/server/store.ts';
import { WorkflowStore } from '../src/server/workflow-store.ts';
import { NoticeService } from '../src/server/notices.ts';
import { publish } from '../src/server/notice-publish.ts';
import { loadConfig } from '../src/server/config.ts';
import { withBackgroundAuthorization } from '../src/server/background/action-context.ts';
import { operation } from '../src/server/background/actions.ts';
import type { BackgroundAuthorization } from '../src/contracts/background-actions.ts';
import type { WorktreeUpdate } from '../src/contracts/projects.ts';

const cleanup: (()=>void)[]=[];
afterEach(()=>{for (const fn of cleanup.splice(0)) fn();});
function fixture() {
  const root=realpathSync(mkdtempSync(join(tmpdir(),'notice-test-')));
  const config=loadConfig({ALTCLI_DATA_DIR:root,ALTCLI_TOKEN:'a'.repeat(64),ALTCLI_ADAPTER:'mock'});
  const store=new Store(config.dataDir), db=store.db;
  cleanup.push(()=>{if (db.open) store.close();rmSync(root,{recursive:true,force:true});});
  new WorkflowStore(store);
  let clock=Date.now();
  const now=()=>clock, attention=new AttentionService(db,()=>new Date(clock));
  const sent: {title:string;message:string;click:string}[]=[];
  const post:typeof publish=async(_,body)=>{sent.push(JSON.parse(body));return {status:'sent',messageId:'fixture',code:'accepted'};};
  const service=new NoticeService(attention,config,now,post);
  const settings={enabled:true,details:false,consoleOrigin:config.allowedOrigins[0]!,server:'https://notice.test',topic:'fixture',expectedRevision:0,credential:'keep'};
  function recovery(state:string,id='r',detail='private evidence') {
    db.prepare('INSERT OR IGNORE INTO workflow_owners VALUES(?,?)').run(id,id);
    const run={id,repository:'/home/秘密',participants:[],status:state==='resolved'?'running':'paused',currentCommandId:id,
      ...(state==='resolved'?{}:{recovery:{state,detail,next:'Next',result:'Result',writers:[]}})};
    db.prepare('INSERT OR REPLACE INTO workflow_runs VALUES(?,?,?)').run(id,id,JSON.stringify(run));
    attention.reconcile(true);
  }
  return {root,config,db,settings,attention,service,recovery,sent,post,now,advance:(ms:number)=>{clock+=ms;}};
}

test('pending, inspection, confirmation, change of mind and recurrence follow trigger revisions, independently of seen',async()=>{
  const f=fixture(), {service,attention,recovery,sent,db}=f;
  service.save(f.settings);
  recovery('pending'); recovery('resolved'); await service.drain(); assert.equal(sent.length,0);
  recovery('pending'); recovery('inspect');
  const first=attention.feed().items[0]!;
  recovery('pending'); await service.drain(); assert.equal(sent.length,0);
  recovery('inspect'); recovery('inspect','r','changed detail');
  assert.throws(()=>attention.markSeen({action:'mark-seen',itemId:first.id,revision:first.revision}),{code:'ATTENTION_CHANGED'});
  attention.markSeen({action:'mark-seen',itemId:first.id,revision:attention.item(first.id)!.revision});
  await Promise.all([service.drain(),new NoticeService(attention,f.config,f.now,f.post).drain()]);
  assert.equal(sent.length,1);
  assert.ok(sent[0]!.click.endsWith('/?attention='+first.id));
  assert.doesNotMatch(JSON.stringify(sent),/秘密|evidence|changed detail/);
  recovery('pending'); recovery('inspect'); await service.drain(); assert.equal(sent.length,1);
  recovery('confirm'); recovery('inspect'); recovery('confirm'); await service.drain();
  assert.equal(sent.length,2); assert.match(sent[1]!.title,/Confirm/);
  recovery('resolved'); recovery('inspect'); await service.drain();
  assert.equal(sent.length,3); assert.notEqual(attention.feed().items[0]!.id,first.id);
  const writes = db.prepare('SELECT total_changes()').pluck().get();
  for(let i=0;i<3;i++) attention.reconcile(true);
  assert.equal(db.prepare('SELECT total_changes()').pluck().get(),writes);
});

test('ntfy sends an actionable issue immediately even with a fifteen-minute Background wait', async () => {
  const f = fixture();
  f.db.prepare('INSERT INTO background_state VALUES(1,?)').run(JSON.stringify({ enabled:true, settleMs:900000 }));
  f.service.save(f.settings); f.recovery('inspect'); await f.service.drain();
  assert.equal(f.sent.length, 1);
  assert.ok(f.sent[0]!.click.endsWith('/?attention='+f.attention.feed().items[0]!.id));
});

test('schema 28 adds tables without backfill. Repair missed state, hold unreadable rows, preserve ownership across two reopens',async()=>{
  const f=fixture();
  f.recovery('inspect');
  f.db.exec('DROP TABLE notice_settings; DROP TABLE notice_item_state; DROP TABLE notice_outbox; DROP TABLE background_qualifications');
  for (let i=0;i<2;i++) {
    const store=new Store(f.config.dataDir);
    assert.equal(store.db.pragma('user_version',{simple:true}),28);
    const attention=new AttentionService(store.db); attention.reconcile(true);
    assert.equal(attention.feed().open,1); store.close();
  }
  f.service.save(f.settings); await f.service.drain(); assert.equal(f.sent.length,0);
  f.db.exec('DELETE FROM notice_item_state');
  f.attention.reconcile(true); f.attention.reconcile(true);
  const original=f.db.prepare('SELECT value FROM workflow_runs').pluck().get();
  f.db.exec("UPDATE workflow_runs SET value='?'");
  f.attention.reconcile(true); assert.equal(f.attention.feed().items[0]!.stale,true);
  f.recovery('confirm','second'); await f.service.drain(); assert.equal(f.sent.length,1);
  f.db.prepare("UPDATE workflow_runs SET value=? WHERE id='r'").run(original);
  f.attention.reconcile(true); await f.service.drain(); assert.equal(f.sent.length,2);
  f.db.exec("UPDATE attention_items SET status='resolved'; DELETE FROM workflow_owners");
  f.attention.reconcile(true);
  assert.equal(f.db.prepare('SELECT count(*) FROM notice_item_state').pluck().get(),0);
});

test('settings bind private credentials, skip obsolete destinations, reject races, redirects and delegated changes',async()=>{
  const f=fixture(), token=randomUUID();
  for (const server of ['http://notice.test','https://user@notice.test','https://notice.test/x','https://notice.test?x','https://notice.test#x'])
    assert.throws(()=>f.service.save({...f.settings,server}));
  assert.throws(()=>f.service.save({...f.settings,consoleOrigin:'https://unlisted.test'}));
  assert.throws(()=>f.service.save({...f.settings,credential:'replace',token:f.config.token}));
  f.service.save({...f.settings,credential:'replace',token});
  f.recovery('inspect');
  assert.throws(()=>f.service.save(f.settings),{code:'NOTICE_CHANGED'});
  assert.throws(()=>f.service.save({...f.settings,expectedRevision:1,server:'https://other.test'}),{code:'NOTICE_ORIGIN'});
  f.service.save({...f.settings,details:true,expectedRevision:1});
  await f.service.drain(); assert.equal(f.sent.length,0);
  f.recovery('confirm'); await f.service.drain(); assert.equal(f.sent[0]!.message,'秘密');
  const dir=join(f.config.dataDir,'notice-credentials'), names=readdirSync(dir);
  assert.equal(names.length,1);
  const file=join(dir,names[0]!);
  for (const unsafe of [()=>chmodSync(file,0o644),()=>{chmodSync(file,0o600);writeFileSync(file,JSON.stringify({id:'other',token}));},
    ()=>unlinkSync(file),()=>symlinkSync(join(f.root,'missing'),file)]) {
    unsafe();
    const receipt=await f.service.test({requestId:randomUUID(),expectedRevision:2});
    assert.equal(receipt.status,'failed'); assert.equal(f.sent.length,1);
  }
  const outputs=[f.service.view(),...['notice_settings','notice_outbox','notice_item_state'].map(t=>f.db.prepare('SELECT * FROM '+t).all())];
  assert.ok(!JSON.stringify(outputs).includes(token));
  const {buildKnowledgeBase}=await import('./build-kb.mjs');
  assert.ok(!JSON.stringify(await buildKnowledgeBase(realpathSync(join(import.meta.dirname,'../..')))).includes(token));
  assert.throws(()=>withBackgroundAuthorization({decision:'policy'} as BackgroundAuthorization,()=>f.service.view()),{code:'OWNER_REQUIRED'});
  for (const path of ['/api/v1/notices','/api/v1/notices/test','/api/v1/cli-installations/claude/qualifications','/api/v1/cli-installations/codex/qualifications'])
    assert.throws(()=>operation({kind:'app',method:'POST',path}),{code:'ACTION_PATH'});
  f.config.inputEnabled=false; assert.throws(()=>f.service.save(f.settings),{code:'INPUT_DISABLED'});
  await assert.rejects(f.service.test({requestId:randomUUID(),expectedRevision:2}),{code:'INPUT_DISABLED'});
});

test('deduplicated tests, expiry and late competing settlement never resend',async()=>{
  const f=fixture(); f.service.save(f.settings);
  const b={requestId:randomUUID(),expectedRevision:1};
  const reply=await f.service.test(b);
  assert.deepEqual(await f.service.test(b),reply);
  await assert.rejects(f.service.test({...b,expectedRevision:2}),{code:'NOTICE_CHANGED'});
  let finish!:()=>void;
  const suspended=new NoticeService(f.attention,f.config,f.now,async()=>{
    await new Promise<void>(r=>{finish=r;});return {status:'sent',messageId:'late',code:'accepted'};});
  f.recovery('inspect');
  const promise=suspended.drain();
  await f.service.drain(); assert.equal(f.service.view().recent[0]!.status,'claimed');
  f.advance(20001); await f.service.drain(); finish(); await promise;
  assert.equal(f.service.view().recent[0]!.status,'uncertain'); assert.equal(f.sent.length,1);
  f.advance(8*24*3600000); await f.service.drain(); assert.deepEqual(f.service.view().recent,[]);
  assert.deepEqual(await f.service.test(b),reply); assert.equal(f.sent.length,1);
});

test('rolling limit groups only current overflow and disallows excess test requests',async()=>{
  const f=fixture(); f.service.save(f.settings);
  for(let n=0;n<25;n++) f.recovery('inspect',String(n));
  await Promise.all([f.service.drain(),new NoticeService(f.attention,f.config,f.now,f.post).drain()]);
  assert.equal(f.sent.length,20); assert.equal(f.service.view().used,20);
  await assert.rejects(f.service.test({expectedRevision:1,requestId:randomUUID()}),{code:'NOTICE_LIMIT'});
  f.recovery('resolved','21'); f.advance(3600001);
  await f.service.drain(); await f.service.drain();
  assert.equal(f.sent.length,21); assert.match(f.sent.at(-1)!.message,/4 more/);
});

test('real HTTPS to a disposable receiver counts one POST, refuses redirects, limits bytes, rejects unverifiable receipts',async()=>{
  const f=fixture(), cert=join(f.root,'public.crt'), key=join(f.root,'private.key');
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=localhost',
    '-addext','subjectAltName=IP:127.0.0.1','-keyout',key,'-out',cert],{stdio:'ignore'});
  const ca=readFileSync(cert), secret=randomUUID();
  let mode='ok', count=0, received='', bearer='';
  const server=createServer({cert:ca,key:readFileSync(key)},async(req,res)=>{
    count++; let data=''; for await(const c of req) data+=c; received=data; bearer=req.headers.authorization ?? '';
    if(mode==='timeout') return;
    if(mode==='disconnect') {req.socket.destroy();return;}
    if(Number(mode)) {res.writeHead(Number(mode),{Location:'/redirect'});res.end();return;}
    res.end(mode==='ok'?'{"id":"accepted123"}':mode==='echo'?JSON.stringify({id:secret}):mode);
  });
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  try {
    const address=server.address(); assert.ok(address && typeof address!=='string');
    const url='https://127.0.0.1:'+address.port;
    const service=new NoticeService(f.attention,f.config,f.now,(origin,body,token)=>publish(origin,body,token,mode==='timeout'?250:3000,ca));
    service.save({...f.settings,server:url,credential:'replace',token:secret,details:true});
    const input={requestId:randomUUID(),projectId:'p',worktreeId:'w',worktree:{root:'/test'},branch:'分支'};
    const op={input,status:'uncertain',message:'sensitive evidence'} as WorktreeUpdate;
    assert.throws(()=>f.db.transaction(()=>{f.db.prepare('INSERT INTO worktree_updates VALUES(?,?)').run(input.requestId,JSON.stringify(op));f.attention.reconcile(true);throw new Error('rollback');})());
    assert.equal(f.attention.feed().open,0);
    f.db.prepare('INSERT INTO worktree_updates VALUES(?,?)').run(input.requestId,JSON.stringify(op));
    f.attention.reconcile(true); await service.drain();
    assert.equal(count,1); assert.equal(JSON.parse(received).message,'分支'); assert.equal(bearer==='Bearer '+secret,true);
    assert.equal(JSON.parse(received).click,f.settings.consoleOrigin+'/?attention='+f.attention.feed().items[0]!.id);
    assert.ok(!received.includes('sensitive') && !received.includes(secret));
    const reopened=new Store(f.config.dataDir), again=new AttentionService(reopened.db);
    again.reconcile(true); await new NoticeService(again,f.config,f.now,f.post).drain(); reopened.close();
    assert.equal(f.sent.length,0);
    for(const [input,expected] of [['ok','sent'],['429','failed'],['403','failed'],['302','uncertain'],['500','uncertain'],
      ['{}','uncertain'],['garbage','uncertain'],['echo','uncertain'],['x'.repeat(65537),'uncertain'],['disconnect','uncertain'],['timeout','uncertain']] as const) {
      mode=input; const before:number=count;
      assert.equal((await service.test({expectedRevision:1,requestId:randomUUID()})).status,expected); assert.equal(count,before+1);
    }
    assert.equal((await publish(url,'{}')).status,'failed');
    assert.equal((await publish(url,'x'.repeat(4097))).code,'request-size');
  } finally { server.closeAllConnections(); server.close(); await once(server,'close'); }
});
