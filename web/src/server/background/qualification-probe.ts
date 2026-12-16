import { spawn } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { childGroups, generation, groupGone, listing, marker, type Group } from '../../../scripts/qualification-process.ts';
import { EVENT_TYPES, ITEM_TYPES, MESSAGE_PHASES, jobEnvironment, providerForVersion } from '../../../scripts/background-native.mjs';
import type { ProbeKind, QualificationPreview } from '../../contracts/qualifications.ts';

interface Failure { message: string; calls?: number }
export interface Probe { id:string; kind: ProbeKind; directory: string; wrapper: Group | null; completed?: boolean; failure?: Failure }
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
    const codex = providerForVersion(version) === 'codex';
    if (kind==='native' ? r.structuredAssessment!=='validated' || r.processGroup!=='settled' ||
        (codex ? r.scopedToolCall!=='verified' : r.inheritedToolsAndPlugins!=='absent' || r.hookEvents!=='absent') :
        r.proposal!=='pending until explicit fixture-owner decision' || r.action!=='exact temporary file write executed once' ||
        r.audit!=='SQLite proposed, authorized and completed records' || r.nativeInvocation!=='settled') return null;
    return {calls:r.toolCalls,model:typeof r.model==='string' && !codex && /^claude-[a-zA-Z0-9._-]{1,80}$/.test(r.model) ? r.model : null};
  } catch { return null; }
}

const reasons = new Map([
  ['spawn-failed','The provider could not start.'], ['deadline','The provider exceeded its deadline.'],
  ['output-limit','Provider output exceeded 1 MiB.'], ['assessment-size','The assessment exceeded 8 KiB.'],
  ['adapter-hooks','The provider ran a hook.'], ['adapter-restrictions','The provider event failed the adapter checks.'],
  ['duplicate-result','The provider returned multiple results.'], ['invalid-output','Expected valid JSON from the provider.'],
  ['provider-result','The provider did not return a successful structured result.'],
  ['process-unsettled','Provider exit could not be verified.'],
  ['no-turn','The turn never started.'], ['no-completion','The turn ended without a completion event.'],
  ['no-tool','No successful scoped tool call was observed.'], ['unfinished-tool','A tool call was still open.'],
  ['no-answer','The turn ended without an assessment.'],
  ['ASSESSMENT_SHAPE','The assessment had an invalid structure.'], ['ASSESSMENT_SIZE','The assessment exceeded 8 KiB.'],
  ['ASSESSMENT_FIELD','An assessment field failed its format or length check.'],
  ['ASSESSMENT_BINDING','The assessment referenced the wrong issue or revision.'],
  ['ASSESSMENT_SURFACE','The assessment suggested an invalid destination.'],
  ['ASSESSMENT_EVIDENCE','The assessment cited unknown or duplicate evidence.'],
]);
const issues = new Map([
  ['login','authentication'], ['allowance','quota or rate limit'], ['access','access denied'],
  ['model','model unavailable'], ['schema','response schema'], ['config','configuration or arguments'],
  ['request','invalid request'], ['server','provider service unavailable'],
  ['mcp','MCP connection'], ['connection','provider connection'],
]);

/** A failed wrapper may supply diagnostic codes only. Never persist its output or any provider-supplied strings. */
function probeFailure(output: string, kind: ProbeKind, code: number|null, signal: string|null): Failure {
  const fallback = {message: signal ? `Probe stopped by ${signal}.` : `Probe exited with code ${code} before reporting a result.`};
  if (code !== 1) return fallback;
  try {
    const d = JSON.parse(output).failure;
    if (!d || !Number.isInteger(d.calls) || d.calls < 0 || d.calls > 20) return fallback;
    const issue = issues.get(d.issue);
    const detail = reasons.get(d.validation) ?? reasons.get(d.missing) ?? reasons.get(d.category) ??
      (d.category !== 'completed' ? 'Probe setup failed.' : kind === 'action' ?
        'The temporary action failed its approval or execution checks.' : 'The scoped read failed verification.');
    const parts = [detail];
    if (d.validation && ['summary','likelyCause','nextSteps','uncertainties','evidence'].includes(d.field))
      parts.push(`Check the ${d.field} field.`);
    if (issue) parts.push(`Provider error (${issue}).`);
    if (d.event) {
      const event = EVENT_TYPES.includes(d.event) ? d.event : 'unknown';
      parts.push(`Rejected event ${event}${ITEM_TYPES.includes(d.item) ? ' ('+d.item+')' : ''}.`);
      if (d.item==='agent_message') parts.push(`Message phase was ${[...MESSAGE_PHASES,'unmarked'].includes(d.phase) ? d.phase : 'unknown'}.`);
    }
    if (Number.isInteger(d.exitCode) && d.exitCode >= 0 && d.exitCode <= 255) parts.push(`Provider exit code ${d.exitCode}.`);
    else if (['SIGTERM','SIGKILL','SIGABRT','SIGSEGV','SIGINT','SIGPIPE'].includes(d.signal)) parts.push(`Provider stopped by ${d.signal}.`);
    parts.push(`The probe recorded ${d.calls} tool call${d.calls===1?'':'s'}.`);
    return {message:parts.join(' '),calls:d.calls};
  } catch { return fallback; }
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
      cwd:probe.directory,env:{...jobEnvironment(process.env,preview.cli),TMPDIR:probe.directory,NODE_ENV:'production'},
      detached:true,shell:false,stdio:['pipe','pipe','pipe']});
    const chunks: Buffer[] = [];
    let done=false, canceled=false, bytes=0;
    const timer = setTimeout(()=>cancel('The probe exceeded its deadline.'),deadline);
    function settle(result: ProbeResult|null) {
      if (done) return;
      done=true; clearTimeout(timer);
      child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy();
      resolve(result);
    }
    function cancel(message: string) {
      if (done || canceled) return;
      canceled=true;
      probe.failure={message};
      if (probe.wrapper) stop(probe.wrapper);
      try { for (const group of childGroups(probe.directory,tag)) stop(group); } catch { /* Inspection retains uncertainty. */ }
      const wait = setTimeout(()=>settle(null),1500);
      child.once('close',()=>clearTimeout(wait));
    }
    child.stdin.on('error',()=>{});
    child.once('error',()=>{ probe.failure={message:'The probe could not start.'}; settle(null); });
    child.once('spawn',()=>{
      try {
        probe.wrapper=generation(child.pid!); save();
        child.stdin.end(JSON.stringify({tag,...probe.wrapper,provider:preview.cli,executable:preview.realpath,version:preview.version}));
      } catch { child.stdin.end(); cancel('The probe start could not be recorded.'); }
    });
    function count(chunk:Buffer) {
      bytes+=chunk.length;
      if (bytes>1048576) { cancel('Probe output exceeded 1 MiB.'); return false; }
      return true;
    }
    child.stdout.on('data',(b:Buffer)=>{if (count(b)) chunks.push(b);});
    child.stderr.on('data',count);
    child.once('close',(code,signal)=>{
      if (done || canceled) return settle(null);
      const output=Buffer.concat(chunks).toString('utf8');
      const result=code===0 ? probeResult(output,probe.kind,preview.version) : null;
      if (!result) probe.failure=code===0 ? {message:'The probe returned an invalid result.'} : probeFailure(output,probe.kind,code,signal);
      settle(result);
    });
  });
}
