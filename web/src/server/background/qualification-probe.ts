import { spawn } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { childGroups, generation, groupGone, listing, marker, type Group } from '../../../scripts/qualification-process.ts';
import { jobEnvironment } from '../../../scripts/background-native.mjs';
import type { ProbeKind, QualificationPreview } from '../../contracts/qualifications.ts';

export interface Probe { id:string; kind: ProbeKind; directory: string; wrapper: Group | null; completed?: boolean }
export interface ProbeResult { model:string|null; calls:number }
export function inspectGroups(probe: Probe): string | null {
  if (!probe.wrapper) return 'Missing wrapper start evidence. Keep the hold.';
  try {
    const rows = listing(), tag = marker(probe.id,probe.kind);
    if (rows.some(row=>row.args.split(/\s+/).includes(tag)) || !groupGone(rows,probe.wrapper)) return 'The probe group may still be active.';
    const groups = childGroups(probe.directory,tag);
    if (probe.completed && groups.length!==(probe.kind==='action' ? 2 : 1)) return 'Missing child process receipts.';
    if (!groups.every(group=>groupGone(rows,group))) return 'A detached child group may still be active.';
    return null;
  } catch { return 'Incomplete process list or child start evidence. Keep the hold.'; }
}
function stop(group: Group) {
  try {
    if (generation(group.pid).started===group.started) process.kill(-group.pid,'SIGKILL');
  } catch { /* Never signal an unknown process. Inspect the whole group before settlement. */ }
}
export function probeResult(output:string, kind: ProbeKind, version:string): ProbeResult | null {
  try {
    const r = JSON.parse(output);
    if (r.provider!==version || !Number.isSafeInteger(r.toolCalls) || r.toolCalls<1 || r.toolCalls>12 ||
      r.evidence!=='synthetic only') return null;
    if (kind==='native' ? r.structuredAssessment!=='validated' || r.processGroup!=='settled' ||
        r.inheritedToolsAndPlugins!=='absent' || r.hookEvents!=='absent' :
        r.proposal!=='pending until explicit fixture-owner decision' || r.action!=='exact temporary file write executed once' ||
        r.audit!=='SQLite proposed, authorized and completed records' || r.nativeInvocation!=='settled') return null;
    return {calls:r.toolCalls,model:typeof r.model==='string' && /^claude-[a-zA-Z0-9._-]{1,80}$/.test(r.model) ? r.model : null};
  } catch { return null; }
}

export function verifyProbes(scripts: string, kind: ProbeKind) {
  const script = join(scripts,`background-${kind}-probe.ts`);
  for (const file of [script,join(scripts,'background-native.mjs'),join(scripts,'global-ai-mcp.mjs'),join(scripts,'qualification-process.ts'),join(scripts,'probe-request.ts')]) {
    if (realpathSync(file)!==file || !lstatSync(file).isFile()) throw new Error('Missing installed probe script.');
  }
  return script;
}
export function runProbe(scripts: string, preview: QualificationPreview, probe: Probe, save: () => void,
    deadline=180000): Promise<ProbeResult|null> {
  const script=verifyProbes(scripts,probe.kind), tag=marker(probe.id,probe.kind);
  return new Promise(resolve => {
    const child = spawn(process.execPath,['--experimental-strip-types',script,tag],{
      cwd:probe.directory,env:{...jobEnvironment(),TMPDIR:probe.directory,NODE_ENV:'production'},
      detached:true,shell:false,stdio:['pipe','pipe','pipe']});
    const chunks: Buffer[] = [];
    let done=false, canceled=false, bytes=0;
    const timer = setTimeout(cancel,deadline);
    function settle(result: ProbeResult|null) {
      if (done) return;
      done=true; clearTimeout(timer);
      child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy();
      resolve(result);
    }
    function cancel() {
      if (done || canceled) return;
      canceled=true;
      if (probe.wrapper) stop(probe.wrapper);
      try { for (const group of childGroups(probe.directory,tag)) stop(group); } catch { /* Inspection retains uncertainty. */ }
      const wait = setTimeout(()=>settle(null),1500);
      child.once('close',()=>clearTimeout(wait));
    }
    child.stdin.on('error',()=>{});
    child.once('error',()=>settle(null));
    child.once('spawn',()=>{
      try {
        probe.wrapper=generation(child.pid!); save();
        child.stdin.end(JSON.stringify({tag,...probe.wrapper,executable:preview.realpath,version:preview.version}));
      } catch { child.stdin.end(); cancel(); }
    });
    function count(chunk:Buffer) {
      bytes+=chunk.length;
      if (bytes>1048576) { cancel(); return false; }
      return true;
    }
    child.stdout.on('data',(b:Buffer)=>{if (count(b)) chunks.push(b);});
    child.stderr.on('data',count);
    child.once('close',code=>settle(!canceled && code===0 && bytes<=1048576 ? probeResult(Buffer.concat(chunks).toString('utf8'),probe.kind,preview.version) : null));
  });
}
