import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, linkSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { acknowledge, finish, journalEntries, reserve, streamDir, streamKey } from '../web/src/server/observation-spool.mjs';

const identity={paneId:'%1',panePid:'12',serverPid:'19',serverStarted:'300',socketPath:'/tmux/test'};
const key=streamKey(randomUUID(),identity,'$0','@0');
function fixture(t) {
  const temp=mkdtempSync(join(tmpdir(),'altcli-journal-'));t.after(()=>rmSync(temp,{recursive:true,force:true}));
  return {temp,root:join(temp,'events')};
}
test('concurrent hooks reserve unique sequence numbers and pruning preserves their high water mark',async t=>{
  const {root}=fixture(t);
  const worker=`import {workerData} from 'node:worker_threads'; import {reserve,finish} from ${JSON.stringify(new URL('../web/src/server/observation-spool.mjs',import.meta.url).href)};
    for(let i=0;i<4;i++)finish(reserve(workerData.root,workerData.key),{event:'none'});`;
  await Promise.all(Array.from({length:4},()=>new Promise((resolve,reject)=>{
    const thread=new Worker(new URL('data:text/javascript,'+encodeURIComponent(worker)),{workerData:{root,key}});
    thread.on('error',reject);thread.on('exit',c=>c?reject(Error('Worker exited '+c)):resolve());
  })));
  const {entries,gap}=journalEntries(root,key,0);
  assert.equal(gap,null);assert.deepEqual(entries.map(e=>e.seq),Array.from({length:16},(_,i)=>i+1));
  acknowledge(root,key,16);assert.equal(reserve(root,key).seq,17);
  assert.match(journalEntries(root,key,16).gap,/17/);
});
test('incomplete records, corruption and overflow remain visible, while a shared root is pruned by stream',t=>{
  const {root}=fixture(t);const slot=reserve(root,key);
  assert.throws(()=>finish(slot,{event:'x'.repeat(4100)}));assert.match(journalEntries(root,key,0).gap,/1/);
  finish(slot,{event:'none'});const other=reserve(root,'b'.repeat(64));acknowledge(root,key,1);assert.ok(existsSync(join(other.dir,'1')));
  const dir=streamDir(root,key);
  writeFileSync(join(dir,'4097'),'',{mode:0o600});assert.equal(reserve(root,key),null);assert.equal(reserve(root,key),null);
  assert.equal(journalEntries(root,key,1).gap,'Observation journal overflow');assert.equal(readdirSync(dir).filter(n=>n==='overflow').length,1);
});
test('unsafe directories, links and oversized records never become observations',t=>{
  const {temp,root}=fixture(t);const slot=reserve(root,key);finish(slot,{event:'none'});
  chmodSync(root,0o755);assert.throws(()=>reserve(root,key));chmodSync(root,0o700);
  symlinkSync(root,join(temp,'alias'));assert.throws(()=>reserve(join(temp,'alias'),key));
  linkSync(join(slot.dir,'1'),join(temp,'other'));assert.match(journalEntries(root,key,0).gap,/1/);
  assert.throws(()=>streamDir('relative',key));assert.equal(streamKey('short',identity,'$1','@2'),null);
  assert.ok(!readFileSync(join(slot.dir,'1'),'utf8').includes('prompt'));
});
