// The hook and backend share this format. The caller supplies an enrolled launch, never a path from HTTP.
import { constants as C, closeSync, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { spawnSync } from 'node:child_process';

export const defaultRoot = () => join(homedir(), '.local', 'share', 'altcli', 'hook-events');
export const uuid = value => typeof value === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value);
const numeric = /^\d{1,16}$/;
const sequenceName = /^[1-9]\d{0,15}$/;
export function streamKey(marker, identity, session, window) {
  if (!uuid(marker) || !identity || !/^\$\d+$/.test(session) || !/^@\d+$/.test(window) ||
      !/^%\d+$/.test(identity.paneId) || ![identity.serverPid,identity.serverStarted,identity.panePid].every(x => numeric.test(x)) ||
      !isAbsolute(identity.socketPath)) return null;
  return createHash('sha256').update(JSON.stringify([marker,identity.socketPath,identity.serverPid,identity.serverStarted,session,window,identity.paneId,identity.panePid])).digest('hex');
}
function safe(stat, dir) {
  if (!(dir ? stat.isDirectory() : stat.isFile() && stat.nlink === 1 && stat.size <= 4096) ||
      stat.uid !== process.getuid() || stat.mode & 0o077) throw Error('Unsafe journal entry');
}
function directory(path, create) {
  if (create && !existsSync(path)) {
    try { mkdirSync(path,{mode:0o700}); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    flush(dirname(path));
  }
  safe(lstatSync(path),true);
}
function flush(path) {
  const fd = openSync(path,C.O_RDONLY|C.O_DIRECTORY|C.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}
function exclusive(path, value) {
  const fd = openSync(path,C.O_CREAT|C.O_EXCL|C.O_WRONLY|C.O_NOFOLLOW,0o600);
  try { writeFileSync(fd,value); fsyncSync(fd); } finally { closeSync(fd); }
}
function replace(path,value) {
  const temp = join(dirname(path),'.'+randomUUID());
  exclusive(temp,value);
  try { renameSync(temp,path); flush(dirname(path)); } finally { if (existsSync(temp)) unlinkSync(temp); }
}
function read(path) {
  const fd=openSync(path,C.O_RDONLY|C.O_NOFOLLOW|C.O_NONBLOCK);
  try {
    safe(fstatSync(fd),false);
    const bytes=Buffer.alloc(4097);let used=0;
    while(used<bytes.length){const n=readSync(fd,bytes,used,bytes.length-used,null);if(!n)break;used+=n;}
    if(used>4096)throw Error('Oversize observation');
    return bytes.toString('utf8',0,used);
  } finally { closeSync(fd); }
}
export function streamDir(root,key,create=false) {
  if (!isAbsolute(root) || root.split('/').includes('..') || !/^[a-f\d]{64}$/.test(key)) throw Error('Invalid journal location');
  for(let path=dirname(root);path!=='/';path=dirname(path)){
    let st;try{st=lstatSync(path);}catch(e){if(e.code==='ENOENT')continue;throw e;}
    if(st.isSymbolicLink() && process.platform==='darwin' && ['/var','/tmp'].includes(path) && st.uid===0)continue;
    if(!st.isDirectory() || (st.mode&0o002 && !(st.mode&0o1000)))throw Error('Unsafe journal parent');
  }
  if (create && root === defaultRoot()) mkdirSync(dirname(root),{recursive:true,mode:0o700});
  directory(root,create);
  const dir=join(root,key); directory(dir,create); return dir;
}
function acknowledged(dir) {
  try { const value=read(join(dir,'ack')); if(!sequenceName.test(value)||!Number.isSafeInteger(Number(value))) throw Error('Invalid cursor');return Number(value); }
  catch(e) { if(e.code==='ENOENT')return 0; throw e; }
}
export function reserve(root,key) {
  const dir=streamDir(root,key,true);
  for (;;) {
    const names=readdirSync(dir); const ack=acknowledged(dir);
    const seq=names.reduce((hi,name)=>sequenceName.test(name)?Math.max(hi,Number(name)):hi,ack)+1;
    if (!Number.isSafeInteger(seq) || seq-ack>4096 || names.includes('overflow')) {
      try { exclusive(join(dir,'overflow'),'1'); flush(dir); } catch(e){if(e.code!=='EEXIST')throw e;}
      return null;
    }
    const path=join(dir,String(seq));
    try { exclusive(path,''); } catch(e){if(e.code==='EEXIST')continue;throw e;}
    flush(dir);
    if (seq<=acknowledged(dir)) { unlinkSync(path);continue; }
    return {dir,key,seq};
  }
}
export function finish(slot,record) {
  const value=JSON.stringify({v:1,key:slot.key,seq:slot.seq,...record});
  if(Buffer.byteLength(value)>4096)throw Error('Oversize observation');
  replace(join(slot.dir,String(slot.seq)),value); return {key:slot.key,seq:slot.seq};
}
export function journalEntries(root,key,after,limit=64) {
  const dir=streamDir(root,key), names=readdirSync(dir);
  const ack=acknowledged(dir);
  const high=names.reduce((hi,n)=>sequenceName.test(n)?Math.max(hi,Number(n)):hi,ack);
  if(ack>after||high<after)return {entries:[],gap:'Observation cursor and journal disagree'};
  const entries=[];let gap=null;
  for(let seq=after+1; seq<=high && entries.length<limit; seq++) {
    try {
      const r=JSON.parse(read(join(dir,String(seq))));
      if(r.v!==1||r.key!==key||r.seq!==seq)throw Error();
      entries.push(r);
    } catch { gap='Incomplete journal sequence '+seq;break; }
  }
  if(names.includes('overflow'))gap='Observation journal overflow';
  return {entries,gap};
}
export function acknowledge(root,key,seq) {
  const dir=streamDir(root,key);
  if(seq>acknowledged(dir))replace(join(dir,'ack'),String(seq));
  for(const name of readdirSync(dir))if(sequenceName.test(name)&&Number(name)<=seq)unlinkSync(join(dir,name));
  flush(dir);
}
// Only a hook descending from the foreground provider process of this launch may identify a root conversation.
// A nested provider or a daemon outside the pane ancestry has no authority here.
export function foregroundOrigin(panePid,provider) {
  const get=(pid)=>{
    if(!numeric.test(pid))return null;
    const result=spawnSync('/bin/ps',['-p',pid,'-o','ppid=,tpgid=,lstart=,comm='],{encoding:'utf8',env:{TZ:'UTC',LC_ALL:'C',PATH:'/usr/bin:/bin'},timeout:600,maxBuffer:4096});
    const m=result.stdout?.trim().match(/^(\d+)\s+(-?\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+(.+)$/);
    return m ? {parent:m[1],fg:m[2],start:m[3],command:m[4].split('/').pop(),path:m[4]} : null;
  };
  const pane=get(panePid);if(!pane||pane.fg!==panePid)return null;
  let pid=String(process.ppid);
  for(let depth=0;depth<16;depth++){
    const row=get(pid);if(!row)return null;
    const isProvider=row.command===provider || (provider==='claude' && /\/claude\/versions\/[^/]+$/.test(row.path));
    if(isProvider)return pid===panePid?{pid,start:row.start}:null;
    if(pid===panePid||row.parent===pid)break;
    pid=row.parent;
  }
  return null;
}
