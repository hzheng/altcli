// Claude: UserPromptSubmit + Stop on stdin. Codex: notify JSON is the last argument.
// Source-specific hooks normalize evidence. They never derive completion from terminal text or stale transcripts.
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { claudeCompletion, claudeContinuation, claudeStartState, claudeStopContext, codexCompletion, codexInterruption, codexStartState, contextKey, isTaskNotification, usageResumeSubmit } from './protocol.mjs';
import { transcriptCursor, verifyUsageResume } from './claude-usage-resume.mjs';
import { defaultRoot, streamKey, reserve, finish, foregroundOrigin, uuid } from '../web/src/server/observation-spool.mjs';
let reservation, frame, origin, journalSession, journalProvider;
function observe(event, facts = {}) {
  if (!reservation) return;
  const slot=reservation; reservation=null;
  try { return finish(slot,{event,provider:journalProvider,session:journalSession,origin,name:frame.name,at:frame.at,...facts}); }
  catch { /* The empty reservation remains a visible gap. Live delivery is independent. */ }
}
const [source, ...args] = process.argv.slice(2);
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const directory = join(homedir(), '.local', 'share', 'altcli', 'hook-turns');
function diagnostic(path, paneId) {
  return (status, details = {}) => {
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const temporary = `${path}.${randomUUID()}.tmp`;
      writeFileSync(temporary, JSON.stringify({ source, paneId, status, at: new Date().toISOString(), ...details }), { mode: 0o600, flag: 'wx' });
      renameSync(temporary, path);
    } catch { /* Diagnostics must not block the CLI either. */ }
  };
}
const pane = /^%\d+$/.test(process.env.TMUX_PANE ?? '') ? process.env.TMUX_PANE : null;
let report = ['claude', 'codex', 'codex-start'].includes(source)
  ? diagnostic(join(directory, `${contextKey({ paneId: pane, socket: (process.env.TMUX ?? '').split(',')[0] }, source)}.entry.status`), pane) : () => {};
async function post(body) {
  const spool = observe(body.event,{turn: /^[A-Za-z0-9:_-]{1,200}$/.test(body.sourceTurnId ?? '') ? body.sourceTurnId : null,
    startSource:body.startSource, startedAt:body.startedAt, settled:body.settled, background:body.backgroundState, completionSequence:body.completionSequence, reason:body.endReason});
  if (spool) body = {...body,spool};
  const env = readFileSync(process.env.ALTCLI_ENV ?? join(root, 'web', '.env.local'), 'utf8');
  const token = env.split('\n').map((l) => /^ALTCLI_TOKEN=([0-9a-f]{64})\s*$/i.exec(l)?.[1]).find(Boolean);
  if (!token) { report('missing_token'); return; }
  const base = new URL(process.env.ALTCLI_URL ?? 'http://127.0.0.1:8787');
  if (!['http:', 'https:'].includes(base.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname) || base.username || base.password) { report('invalid_endpoint'); return; }
  report('posting', { event: body.event, paired: Boolean(body.sourceTurnId), cliPid: body.cliPid ?? null });
  const response = await fetch(new URL('/api/v1/events', base), { method: 'POST', signal: AbortSignal.timeout(body.event === 'turn_interrupted' ? 1500 : 3000),
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ ...body, reporterPid: String(process.pid) }) });
  report(response.ok ? 'posted' : 'rejected', { event: body.event, paired: Boolean(body.sourceTurnId), cliPid: body.cliPid ?? null, httpStatus: response.status });
  return response.ok ? await response.json() : null;
}
function identity() {
  const paneId = process.env.TMUX_PANE; const socket = (process.env.TMUX ?? '').split(',')[0];
  if (!paneId || !/^%\d+$/.test(paneId) || !socket) return null;
  const names = ['paneId', 'panePid', 'serverPid', 'serverStarted', 'socketPath'];
  const format = '#{pane_id}\t#{pane_pid}\t#{pid}\t#{start_time}\t#{socket_path}\t#{session_id}\t#{window_id}\t#{@altcli_launch}\t#{session_name}';
  const result = spawnSync('tmux', ['-S', socket, 'display-message', '-p', '-t', paneId, format], { encoding: 'utf8', timeout: 1500, maxBuffer: 8192, shell: false });
  if (result.status !== 0) return null;
  const fields = result.stdout.trimEnd().split('\t');
  if ((fields.length !== 5 && fields.length !== 9) || fields[0] !== paneId || !fields[4]) return null;
  const target=Object.fromEntries(names.map((name, index) => [name, fields[index]]));
  const key=streamKey(fields[7],target,fields[5],fields[6]);
  if (key) {
    frame={name:fields[8].slice(0,256),at:new Date().toISOString()};
    try {
      const root=process.env.ALTCLI_HOOK_EVENTS??defaultRoot();
      if(basename(root)==='hook-events')reservation=reserve(root,key);
    } catch { /* Independent live path. */ }
  }
  return target;
}
async function main() {
  report('received');
  const target = identity(); if (!target) { report('identity_unavailable'); return; }
  const payload = JSON.parse(source === 'claude' || source === 'codex-start' ? readFileSync(0, 'utf8') : args.at(-1) ?? '{}');
  const codex = source === 'codex' || source === 'codex-start';
  const sessionId = source === 'codex' ? payload['thread-id'] ?? payload.thread_id : payload.session_id;
  if ((!codex && source !== 'claude') || typeof sessionId !== 'string' || !sessionId || payload.agent_id) return;
  if(reservation) {
    journalProvider=codex?'codex':'claude'; journalSession=uuid(sessionId)?sessionId:null;
    origin=payload.subagent ? null : foregroundOrigin(target.panePid,journalProvider);
  }
  if(payload.hook_event_name === 'SessionEnd'){
    if(reservation && origin)await post({source:journalProvider,event:'session_ended',sessionId,endReason:['clear','resume','logout','prompt_input_exit','other'].includes(payload.reason)?payload.reason:'unknown',
      cliPid:origin.pid,startedAt:new Date().toISOString(),paneId:target.paneId,socketPath:target.socketPath,identity:target});
    else observe('session_ended');
    return;
  }
  const path = join(directory, `${contextKey(target, sessionId)}${codex ? '.codex' : ''}.json`);
  // Bounded metadata only: never persist payloads, prompts, responses, tokens or arbitrary error messages here.
  // A separate file avoids an asynchronous notify overwriting a newer turn's pairing slot.
  report = diagnostic(`${path}.status`, target.paneId);
  report('received');
  const load = () => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; } };
  const save = (value) => {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const temporary = `${path}.${randomUUID()}.tmp`;
    writeFileSync(temporary, JSON.stringify(value), { mode: 0o600, flag: 'wx' }); renameSync(temporary, path);
  };
  const foreground = () => {
    const result = spawnSync('ps', ['-o', 'tpgid=', '-p', target.panePid], { encoding: 'utf8', timeout: 1500, shell: false });
    const pid = result.stdout?.trim(); return result.status === 0 && /^\d{1,10}$/.test(pid) ? pid : null;
  };
  const activity = (saved, pid) => pid ? { ...saved, context: { ...saved.context, cliPid: pid, startedAt: saved.context.cliPid === pid && saved.context.startedAt ? saved.context.startedAt : new Date().toISOString() } } : saved;
  if (payload.hook_event_name === 'SessionStart') {
    if (payload.subagent || !['startup','resume','clear','compact','fork'].includes(payload.source)) return;
    if (!['startup','resume'].includes(payload.source) && (!reservation || !origin)) { observe('session_started',{startSource:payload.source});return; }
    const cliPid = foreground(); if (!cliPid) return;
    await post({ source: codex ? 'codex' : 'claude', event: 'session_started', startSource:payload.source, sessionId, cliPid, startedAt: new Date().toISOString(),
      paneId: target.paneId, socketPath: target.socketPath, identity: target });
    return;
  }
  if (source === 'codex-start') {
    const pid = foreground(); const previous = load();
    if (payload.hook_event_name === 'Interrupt') {
      const event = codexInterruption(payload, target, previous, pid); if (!event) return;
      save({ ...previous, phase: 'interrupted' });
      await post(event); return;
    }
    const binding = codexStartState(payload, target, previous?.context?.cliPid && previous.context.cliPid !== pid ? null : previous); if (!binding) return;
    const saved = activity(binding, pid);
    save(saved); await post({ ...saved.context, event: 'turn_started' }); return;
  }
  // Notify runs after native Stop hooks finish; Stop itself can still block or continue the turn.
  if (source === 'codex') {
    const event = codexCompletion(payload, target, load());
    if (event) await post({ ...event, reporterPid: String(process.pid) }); return;
  }
  let previous = load();
  // A fast Stop or another submit can arrive while Claude flushes the current user record.
  const deadline = Date.now() + 2500;
  while (previous?.phase === 'checking_resume' && Date.now() < deadline) {
    await delay(40); previous = load();
  }
  if (payload.hook_event_name === 'StopFailure') {
    const context = claudeStopContext(payload, target, previous);
    if (payload.error === 'rate_limit' && previous?.pairing === 'native' && previous.completionSequence === undefined &&
      context?.commandId && context.cliPid && context.cliPid === foreground()) {
      save({ ...previous, phase: 'rate_limited', failureCursor: transcriptCursor(payload.transcript_path) });
    }
    return;
  }
  if (isTaskNotification(payload)) {
    // Only a mid-turn re-entry is the harness's: a human prompt typed during a turn is queued behind the Stop, so an
    // active slot means nobody typed this. Post nothing and let the closing Stop complete the active command.
    const saved = claudeContinuation(payload, target, previous); if (saved) { save(saved); return; }
    // Nothing is in progress: treat it as the ordinary prompt it is, with normal lifecycle pairing.
  }
  if (payload.hook_event_name === 'UserPromptSubmit') {
    const pid = foreground();
    const resume = usageResumeSubmit(payload, target, previous, pid);
    if (resume === 'duplicate') return;
    if (resume === 'verify') {
      const pending = { ...previous, phase: 'checking_resume', checkingPromptId: payload.prompt_id };
      save(pending);
      const verified = await verifyUsageResume(payload, previous.failureCursor);
      if (JSON.stringify(load()) !== JSON.stringify(pending)) return;
      if (verified && pid === foreground()) {
        // A delayed Stop from before the limit cannot close the resumed command.
        const { failureCursor, ...active } = previous;
        save({ ...active, phase: 'active', usageResume: { id: payload.prompt_id, prompt: payload.prompt }, continuations: [payload.prompt_id] });
        return;
      }
    }
    const saved = activity(claudeStartState(payload, target, previous), pid);
    save(saved);
    await post({ ...saved.context, event: 'turn_started' });
  } else if (payload.hook_event_name === 'Stop') {
    const saved = previous; const context = claudeStopContext(payload, target, saved);
    if (!context || (saved.usageResume && foreground() !== context.cliPid)) return;
    const completion = claudeCompletion(payload, context);
    const completionDigest = createHash('sha256').update(JSON.stringify(completion)).digest('hex');
    const pending = { ...saved, completionDigest, completionSequence: saved.completionDigest === completionDigest ? saved.completionSequence : (saved.completionSequence ?? 0) + 1 };
    save(pending);
    const event = { ...completion, completionSequence: pending.completionSequence };
    const receipt = await post(event);
    // A failed/unknown delivery or an active registry keeps the exact binding for a later Stop.
    // Never overwrite a new prompt or a newer Stop that arrived while HTTP was in flight.
    if (receipt && event.settled && event.backgroundState === 'clear' &&
      (!context.commandId || (receipt.accepted === true && receipt.completion === 'finished')) && JSON.stringify(load()) === JSON.stringify(pending)) {
      save({ ...pending, phase: 'finished' });
    }
  }
}
try { await main(); } catch { reservation=null; report('failed'); /* Missing evidence pauses the server run; never block or clutter the worker CLI. */ }
if (reservation) observe('none');
if (source === 'codex' && args[0] === '--then' && args.length > 2) {
  // Preserve a foreign notifier, but do not let it hang this hook forever.
  spawnSync(args[1], args.slice(2), { stdio: 'ignore', timeout: 3000, shell: false });
}
process.exit(0);
