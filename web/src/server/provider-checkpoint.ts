// A live Claude session registry can corroborate the new foreground launch. It is updated independently
// of hook delivery, but its write is not a power-loss barrier for selecting a conversation.
import { constants, openSync, fstatSync, closeSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isAbsolute, join } from 'node:path';
import { foregroundPid } from './processes.ts';
import { codexConversation } from './codex-conversation.ts';
import { claudeReleaseVersion, qualifiesForResume } from '../core/policy.ts';
import { uuid } from './observation-spool.mjs';
import type { LaunchInstance } from '../contracts/launches.ts';
import type { AgentRecord } from './agent-records.ts';
const exec=promisify(execFile);
/** A host process birth stamp is compared only to a stamp captured for the exact tmux server in the same boot. */
export async function processGeneration(pid:string) {
  if(!/^\d{1,16}$/.test(pid))return null;
  try{
    const {stdout}=await exec('/bin/ps',['-p',pid,'-o','lstart='],{encoding:'utf8',env:{TZ:'UTC',LC_ALL:'C',PATH:'/usr/bin:/bin'} as unknown as NodeJS.ProcessEnv,timeout:1000});
    const start=stdout.trim();
    return /^\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4}$/.test(start)?start:null;
  }catch{return null;}
}
function executablePath(pid: string, reported: string): string {
  if (process.platform === 'linux') {
    // procps appends this suffix to an unlinked executable. A real filename can also end in it.
    const suffix = ' (deleted)';
    if (!reported.endsWith(suffix)) return reported;
    const literal = lstatSync(reported, { throwIfNoEntry: false });
    if (literal?.isFile()) {
      const running = statSync(`/proc/${pid}/exe`);
      if (literal.dev === running.dev && literal.ino === running.ino) return reported;
    }
    return reported.slice(0, -suffix.length);
  }
  try { return realpathSync(reported); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return reported;
    throw error;
  }
}
/** Inspect the group leader in the foreground of the pane's tty. A manually started CLI can be a child of a shell. */
export async function foregroundProgram(pid:string) {
  if(!/^\d+$/.test(pid))return null;
  try {
    const pathField = process.platform === 'linux' ? 'exe' : 'comm';
    const {stdout}=await exec('/bin/ps',['-p',pid,'-o',`tpgid=,lstart=,${pathField}=`],{encoding:'utf8',
      env:{TZ:'UTC',LC_ALL:'C',PATH:'/usr/bin:/bin'} as unknown as NodeJS.ProcessEnv,timeout:1000});
    const m=stdout.trim().match(/^(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+(.+)$/);
    if(!m || m[1]!==pid)return null;
    let path=m[3]!;
    // Darwin may report just the process title. lsof's first text vnode is the executable.
    if(process.platform==='darwin' && !isAbsolute(path)) {
      const files=await exec('/usr/sbin/lsof',['-anP','-p',pid,'-d','txt','-Fn'],{timeout:1500});
      path=files.stdout.split('\n').find(line=>line.startsWith('n/'))?.slice(1)??'';
    }
    return isAbsolute(path)?{pid,start:m[2]!,executable:executablePath(pid,path)}:null;
  }catch{return null;}
}
/** tmux may report the pane shell's cwd. Enrollment must also match the running CLI itself. */
export async function foregroundDirectory(pid:string) {
  if(!/^\d+$/.test(pid))return null;
  try {
    if(process.platform==='linux')return realpathSync('/proc/'+pid+'/cwd');
    const files=await exec('/usr/sbin/lsof',['-anP','-p',pid,'-d','cwd','-F0n'],{timeout:1500});
    const path=files.stdout.split('\0').find(field=>field.startsWith('n/'))?.slice(1);
    return path?realpathSync(path):null;
  }catch{return null;}
}
function missingPath(path:string) {
  try{return !lstatSync(path,{throwIfNoEntry:false});}catch{return false;}
}
/** Homebrew renames the old Cask directory before unlinking it. Darwin can still
 * report this name for the running image. Never accept an existing alternative binary. */
export function removedCodexCask(path:string) {
  return /\/Caskroom\/codex\/\d+\.\d+\.\d+\/bin\/codex$/.test(path) && missingPath(path);
}
export function sameAdoptedProgram(item:Pick<LaunchInstance,'adopted'|'executable'>,program:{pid:string;start:string;executable:string}) {
  if(item.adopted?.cliPid!==program.pid || item.adopted.start!==program.start)return false;
  return item.executable===program.executable ||
    (program.executable===item.executable.replace(/\/bin\/codex$/,'.upgrading/bin/codex') &&
      removedCodexCask(item.executable) && missingPath(program.executable));
}
export async function launchProcess(item:Pick<LaunchInstance,'identity'|'adopted'|'executable'>) {
  const panePid=item.identity?.panePid;
  if(!panePid)return null;
  const pid=item.adopted?.cliPid??panePid;
  if(item.adopted && await foregroundPid(panePid)!==pid)return null;
  const program=await foregroundProgram(pid);
  return program && (item.adopted ? sameAdoptedProgram(item,program) : program.executable===item.executable)
    ? {pid,start:program.start}:null;
}
type Foreground = {pid:string;start:string};
function claudeRegistry(item:Pick<LaunchInstance,'windowId'|'identity'>,cwd:string,environment:AgentRecord['environment'],{pid,start}:Foreground) {
  if(!item.windowId||!item.identity||!environment?.HOME)return null;
  const directory=environment.CLAUDE_CONFIG_DIR??join(environment.HOME,'.claude');
  if(!isAbsolute(directory))return null;
  try{
    const fd=openSync(join(directory,'sessions',pid+'.json'),constants.O_RDONLY|constants.O_NONBLOCK|constants.O_NOFOLLOW);
    try {
      const stat=fstatSync(fd);if(!stat.isFile()||stat.nlink!==1||stat.uid!==process.getuid!()||stat.size>16384||stat.mode&0o022)return null;
      const row=JSON.parse(readFileSync(fd,'utf8'));
      if(typeof row.version!=='string'||!/^\d+\.\d+\.\d+$/.test(row.version)||row.kind!=='interactive'||row.entrypoint!=='cli'||row.pid!==Number(pid)||row.procStart!==start||
        row.cwd!==cwd||typeof row.tmux!=='string'||!row.tmux.endsWith(':'+item.windowId+'.'+item.identity.paneId)||
        !uuid(row.sessionId))return null;
      return {id:row.sessionId as string,start,pid,revision:row.updatedAt as number,version:row.version as string};
    } finally {closeSync(fd);}
  }catch{return null;}
}
/** A qualified CLI's live selection: Claude's registry, or the root thread Codex holds open. Either can corroborate a replacement. */
export async function foregroundCheckpoint(item:LaunchInstance,record:AgentRecord) {
  if(record.provider!=='claude'&&record.provider!=='codex')return null;
  const foreground=await launchProcess(item);
  if(!foreground)return null;
  if(record.provider==='claude'){
    const row=claudeRegistry(item,item.worktree.root,record.environment,foreground);
    return row?.version===claudeReleaseVersion(item.executable)?row:null;
  }
  const relaunch=!!item.relaunch&&record.pendingLaunchId===item.id;
  if(!qualifiesForResume(item.executable,'codex',relaunch)||!record.environment?.HOME)return null;
  const id=await codexConversation(foreground.pid,record.environment.CODEX_HOME??join(record.environment.HOME,'.codex'),item.worktree.root,record.conversationId,'confirmation');
  return typeof id==='string'&&(await launchProcess(item))?.start===foreground.start?{id,pid:foreground.pid,start:foreground.start}:null;
}

const absent=(error:unknown)=>['ENOENT','ENOTDIR'].includes((error as NodeJS.ErrnoException).code??'');
const transcriptFile=(path:string)=>{try{return statSync(path).isFile();}catch(error){if(absent(error))return false;throw error;}};
const entries=(directory:string)=>{try{return readdirSync(directory);}catch(error){if(absent(error))return [];throw error;}};
/** Whether the CLI wrote a transcript it can resume; null when that cannot be read. Neither CLI writes one before the
 * conversation's first turn, so an ID observed only in Claude's registry or a Codex thread lock may have nothing to resume. */
export function savedTranscript(provider:string,id:string,environment:Record<string,string>,cwd:string):boolean|null {
  if(!uuid(id)||!environment.HOME)return null;
  try{
    if(provider==='claude'){
      const projects=join(environment.CLAUDE_CONFIG_DIR??join(environment.HOME,'.claude'),'projects');
      if(!isAbsolute(projects))return null;
      // Claude can also resolve a previously opened UUID across project directories.
      const name=cwd.replace(/[^a-zA-Z0-9]/g,'-');
      const contains=(folder:string)=>transcriptFile(join(projects,folder,id+'.jsonl'));
      if(name.length<=200&&contains(name))return true;
      const folders=entries(projects);
      if(name.length>200&&folders.some(folder=>folder.startsWith(name.slice(0,200))&&contains(folder)))return true;
      return folders.some(folder=>folder!==name&&contains(folder))?null:false;
    }
    if(provider!=='codex')return null;
    const home=environment.CODEX_HOME??join(environment.HOME,'.codex'),sessions=join(home,'sessions');
    if(!isAbsolute(home))return null;
    const hasRollout=(folder:string)=>entries(folder).some(file=>file.startsWith('rollout-')&&file.endsWith(`-${id}.jsonl`)&&transcriptFile(join(folder,file)));
    if(hasRollout(join(home,'archived_sessions')))return true;
    for(const year of entries(sessions).filter(f=>/^\d{4}$/.test(f)))for(const month of entries(join(sessions,year)).filter(f=>/^\d{2}$/.test(f)))
      for(const day of entries(join(sessions,year,month)).filter(f=>/^\d{2}$/.test(f)))if(hasRollout(join(sessions,year,month,day)))return true;
    return false;
  }catch(error){return absent(error)?false:null;}
}

/** Evidence for saving a resume target. Only the qualified checkpoint above can corroborate a replacement. */
export async function observedConversation(item:LaunchInstance,record:AgentRecord,foreground:Foreground,purpose:'observation'|'confirmation'='observation') {
  if (!record.environment) return null;
  return observePaneConversation(item,item.worktree.root,record.provider,record.environment,foreground,record.conversationId,purpose);
}
export async function observePaneConversation(item:Pick<LaunchInstance,'identity'|'adopted'|'executable'|'windowId'>,cwd:string,
  provider:'claude'|'codex',environment:Record<string,string>,foreground:Foreground,previous:string|null,purpose:'observation'|'confirmation'='observation') {
  if (!environment.HOME || (item.adopted?.cliPid ?? item.identity?.panePid) !== foreground.pid) return null;
  const id=provider==='claude'?claudeRegistry(item,cwd,environment,foreground)?.id:
    await codexConversation(foreground.pid,environment.CODEX_HOME??join(environment.HOME,'.codex'),cwd,previous,purpose);
  if(!id)return null;
  return (await launchProcess(item))?.start===foreground.start?id:null;
}
