import { execFileSync } from 'node:child_process';
import { closeSync, constants, fsyncSync, lstatSync, openSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { providerForVersion } from './background-native.mjs';
import type { ProbeKind } from '../src/contracts/qualifications.ts';
import { AssessmentError } from '../src/server/attention/assessment.ts';

/** The wrapper owns stdout. Never send assertion details, stacks, provider text or evidence to the host. */
export function reportProbeFailure(error: unknown, diagnostics: object, calls: number) {
  const validation = error instanceof AssessmentError
    ? { validation: error.code, field: error.message.match(/^(summary|likelyCause|nextSteps|uncertainties|evidence)\b/)?.[1] }
    : {};
  process.exitCode = 1;
  console.log(JSON.stringify({ failure: { ...diagnostics, ...validation, calls } }));
}

export interface Group { pid: number; started: string }
export const marker = (id: string, step: ProbeKind) => '--altcli-qualification='+id+':'+step;
export const children = ['provider','fixture'] as const;
type Role = typeof children[number];
function ps(args: string[]) {
  return execFileSync('/bin/ps',args,{encoding:'utf8',timeout:3000,maxBuffer:32*1024*1024,env:{LC_ALL:'C',PATH:'/bin:/usr/bin',NODE_ENV:'production'},stdio:['ignore','pipe','pipe']});
}
export function generation(pid: number): Group {
  if (!Number.isSafeInteger(pid) || pid<=1) throw new Error('Missing group.');
  const fields = ps(['-p',String(pid),'-o','pgid=,lstart=']).trim().split(/\s+/);
  if (Number(fields.shift())!==pid || fields.length!==5) throw new Error('Missing process start.');
  return {pid,started:fields.join(' ')};
}
export function listing() {
  const raw = ps(['-Aww','-o','pid=,pgid=,lstart=,command=']);
  if (!raw.endsWith('\n')) throw new Error('Incomplete process list.');
  const rows = raw.trimEnd().split('\n').map(line=>{
    const match = /^\s*(\d+)\s+(\d+)\s+(\w+\s+\w+\s+\d+\s+\d\d:\d\d:\d\d\s+\d{4})\s+(.*)$/.exec(line);
    if (!match) throw new Error('Unreadable process row.');
    return {pid:Number(match[1]),group:Number(match[2]),started:match[3]!.replace(/\s+/g,' '),args:match[4]!};
  });
  if (!rows.some(r=>r.pid===process.pid)) throw new Error('Incomplete process list.');
  return rows;
}
export function groupGone(rows: ReturnType<typeof listing>, group: Group) {
  if (!Number.isSafeInteger(group.pid) || group.pid<=1 || !group.started) return false;
  const leader = rows.find(r=>r.pid===group.pid);
  if (leader && leader.started===group.started) return false;
  // A surviving member pins the old group even after the leader exits. A new leader must have a proven new start.
  if (leader && leader.group===group.pid && leader.started!==group.started) return true;
  if (rows.some(r=>r.group===group.pid)) return false;
  try { process.kill(-group.pid,0); return false; }
  catch (e) { return (e as NodeJS.ErrnoException).code==='ESRCH'; }
}

function record(root: string,name: string,value: object) {
  const fd = openSync(join(root,name),constants.O_CREAT|constants.O_EXCL|constants.O_WRONLY|constants.O_NOFOLLOW,0o600);
  try { writeFileSync(fd,JSON.stringify(value)); fsyncSync(fd); } finally { closeSync(fd); }
  const dir = openSync(root,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
  try { fsyncSync(dir); } finally { closeSync(dir); }
}
function read(root: string,name: string) {
  const path = join(root,name);
  const st = lstatSync(path,{throwIfNoEntry:false});
  if (!st) return;
  if (!st.isFile() || st.nlink!==1 || st.uid!==process.getuid?.() || st.mode & 0o077 || st.size>4096) throw new Error('Unsafe process receipt.');
  return JSON.parse(readFileSync(path,'utf8'));
}
export function childGroups(root:string, tag:string): Group[] {
  const stat = lstatSync(root);
  if (realpathSync(root)!==root || !stat.isDirectory() || stat.uid!==process.getuid?.() || stat.mode & 0o077) throw new Error('Unsafe probe directory.');
  const groups: Group[] = [];
  for (const role of children) {
    const intent = read(root,role+'.intent'), child = read(root,role+'.started');
    if (intent===undefined && child===undefined) continue;
    if (intent?.tag!==tag || child?.tag!==tag || !child.group?.started || !Number.isSafeInteger(child.group.pid)) throw new Error('Unresolved child spawn.');
    groups.push(child.group);
  }
  return groups;
}

/** No provider work before the controller durably records the wrapper and acknowledges its generation over stdin. */
export async function probeInput(step: ProbeKind) {
  const tag = process.argv[2];
  const manual = {provider:'claude',executable:'claude',version:null as string|null,intent:(_role:Role)=>{},started:(_role:Role,_pid:number)=>{}};
  if (!tag) return manual;
  if (!/^--altcli-qualification=[a-f0-9-]{36}:(native|action)$/.test(tag) || !tag.endsWith(':'+step)) throw new Error('Unexpected probe input.');
  let data='';
  for await (const part of process.stdin) {data+=part; if (data.length>8192) throw new Error('Invalid acknowledgement.');}
  const input = JSON.parse(data);
  if (input.tag!==tag || input.pid!==process.pid || input.started!==generation(process.pid).started ||
      !input.executable?.startsWith('/') || typeof input.version!=='string' || providerForVersion(input.version)!==input.provider) throw new Error('Invalid acknowledgement.');
  const root = process.cwd();
  return {provider:providerForVersion(input.version),executable:String(input.executable),version:String(input.version),
    intent:(role:Role)=>record(root,role+'.intent',{tag}),
    started:(role:Role,pid:number)=>record(root,role+'.started',{tag,group:generation(pid)})};
}
