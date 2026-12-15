import { isDeepStrictEqual } from 'node:util';
import { readFile, lstat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { LaunchInstance } from '../contracts/launches.ts';
import { streamKey } from './observation-spool.mjs';
import type { SessionRegistration } from '../contracts/api.ts';
import type { AgentActivity, HookEvent, ManagedSession } from '../contracts/workflow.ts';
import type { TerminalTurn } from '../contracts/interactions.ts';
import type { TerminalAdapter } from './adapters/terminal.ts';
import { classifyAgent } from '../core/workspaces.ts';
import { AppError } from '../core/errors.ts';
import { backgroundAuthorization } from './background/action-context.ts';

interface Observation {
  sessionId: string; sourceTurnId: string | null; startedAt: string;
  commandId?: string;
  state: AgentActivity['state']; updatedAt: string; detail: string;
  finished: boolean;
  /** Legacy flag for a non-native acknowledgement, including an explicitly delegated risk decision. */
  humanConfirmed?: true;
  completionSequence?: number;
  backgroundState?: HookEvent['backgroundState'];
}
interface SavedObservation extends Observation {
  provenance: 'native' | 'human' | 'delegated'; cliStart: string | null; spool: HookEvent['spool'] | null;
}
/** Check the exact pairing slot for a fresh completion or an unassigned terminal follow-up. Never scan history. */
export async function hasCurrentNativeBinding(input: HookEvent, directory = join(homedir(), '.local', 'share', 'altcli', 'hook-turns')): Promise<boolean> {
  if (!input.identity || !input.sessionId || !input.sourceTurnId || !input.cliPid || !input.startedAt) return false;
  try {
    // Same private slot key as hooks/protocol.mjs; no directory scan or prompt lookup.
    const key = createHash('sha256').update(JSON.stringify([input.identity, input.sessionId])).digest('hex');
    const path = join(directory, `${key}${input.source === 'codex' ? '.codex' : ''}.json`);
    const stat = await lstat(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 65536) return false;
    const saved = JSON.parse(await readFile(path, 'utf8')); const c = saved.context;
    if (c?.source !== input.source || c.sessionId !== input.sessionId || c.sourceTurnId !== input.sourceTurnId ||
        c.cliPid !== input.cliPid || c.startedAt !== input.startedAt || c.commandId !== input.commandId || !isDeepStrictEqual(c.identity, input.identity)) return false;
    if (input.event === 'turn_started') return saved.phase === 'active' && c.commandId === undefined &&
      saved.completionSequence === undefined && (input.source === 'codex' || saved.pairing === 'native');
    return input.source === 'codex' ? saved.phase === (input.event === 'turn_interrupted' ? 'interrupted' : 'active')
      : (saved.phase === 'finished' || (saved.phase === 'active' && input.completionSequence !== undefined)) && saved.completionSequence === input.completionSequence;
  } catch { return false; }
}
/** Native turn activity, independent of background processes and workflow ownership.
 * Only an exact, settled completion makes a turn idle; process liveness cannot prove the CLI is still answering. */
export class AgentActivityTracker {
  private readonly observations = new Map<string, Observation>();
  private readonly boot = new Date().toISOString();
  private readonly adapter: TerminalAdapter;
  private readonly currentBinding: typeof hasCurrentNativeBinding;
  private readonly db?:Database.Database;
  constructor(adapter: TerminalAdapter, currentBinding = hasCurrentNativeBinding,db?:Database.Database) {
    this.adapter=adapter;this.currentBinding=currentBinding;this.db=db;
  }
  private launch(key: string) {
    if(!this.db)return;
    const [provider,socket,server,started,pane,panePid]=JSON.parse(key) as string[];
    const owned=this.db.prepare(`SELECT i.value AS item,a.value->>'$.cliStart' AS start,a.value->>'$.pendingCliStart' AS pendingStart,
      (a.value->>'$.intent'='running' AND a.value->>'$.pendingLaunchId' IS NULL) AS isCurrent
      FROM launches b,json_each(b.value,'$.items') i JOIN agent_records a
      ON a.id=coalesce(i.value->>'$.agentId',i.value->>'$.id') AND (a.value->>'$.launchId'=i.value->>'$.id' OR a.value->>'$.pendingLaunchId'=i.value->>'$.id')
      WHERE i.value->>'$.closed' IS NULL AND i.value->>'$.profile.adapterHint'=? AND i.value->>'$.identity.socketPath'=?
      AND i.value->>'$.identity.serverPid'=? AND i.value->>'$.identity.serverStarted'=? AND i.value->>'$.identity.paneId'=? AND i.value->>'$.identity.panePid'=? LIMIT 1`)
      .get(provider,socket,server,started,pane,panePid) as {item:string;start:string|null;pendingStart:string|null;isCurrent:number}|undefined;
    if(!owned)return;
    const item:LaunchInstance=JSON.parse(owned.item);
    const stream=streamKey(item.id,item.identity,item.sessionId,item.windowId);
    return { item, stream, current: owned.isCurrent, start: owned.pendingStart ?? owned.start };
  }
  private remember(key:string,observation:Observation,spool?:HookEvent['spool']) {
    this.restored.delete(key);this.observations.set(key,observation);
    if(!this.db)return;
    const owned = this.launch(key);
    if (!owned) return;
    const { stream } = owned;
    const cursor=stream&&this.db.prepare('SELECT seq,gap FROM hook_spool_cursors WHERE stream=?').get(stream) as {seq:number;gap:string|null}|undefined;
    const anchor=spool??(cursor&&!cursor.gap?{key:stream,seq:cursor.seq}:null);
    this.db.prepare('INSERT OR REPLACE INTO agent_activity(stream,value) VALUES(?,?)').run('live:'+key,JSON.stringify({
      ...observation,provenance:observation.humanConfirmed?(backgroundAuthorization()?.decision==='policy'?'delegated':'human'):'native',cliStart:owned.start,spool:anchor,
    }));
  }
  invalidate(identity:SessionRegistration['identity'],provider:SessionRegistration['agentType'],detail:string) {
    const key=this.key({identity,agentType:provider},identity.panePid),prior=this.observations.get(key);
    this.restored.delete(key);if(prior)this.observations.delete(key);this.gaps.set(key,detail);
  }
  private readonly restored=new Map<string,{state:AgentActivity['state'];at:string;detail:string;busy:boolean}>();
  restore(identity:SessionRegistration['identity'],provider:SessionRegistration['agentType'],state:AgentActivity['state'],at:string,detail:string,busy:boolean) {
    this.restored.set(this.key({identity,agentType:provider},identity.panePid),{state,at,detail,busy});
  }
  clearRestored(identity:SessionRegistration['identity'],provider:SessionRegistration['agentType']) {
    this.restored.delete(this.key({identity,agentType:provider},identity.panePid));
  }
  private readonly gaps=new Map<string,string>();
  private key(session: Pick<SessionRegistration,'identity'|'agentType'>, cliPid: string): string {
    const i = session.identity;
    return JSON.stringify([session.agentType, i.socketPath, i.serverPid, i.serverStarted, i.paneId, i.panePid, cliPid]);
  }
  private saved(key: string): SavedObservation | undefined {
    const row = this.db?.prepare('SELECT value FROM agent_activity WHERE stream=?').get('live:' + key) as {value:string}|undefined;
    return row && JSON.parse(row.value);
  }
  /** A second listener can display the same report. Never install it in the observations used for execution. */
  private sharedDisplay(key: string, agentId: string, pid: string, saved?: SavedObservation): AgentActivity | undefined {
    const launch = this.launch(key);
    if (!this.db || !launch?.current || !launch.start || !launch.stream || launch.item.phase !== 'observed' ||
        (launch.item.adopted?.cliPid ?? launch.item.identity?.panePid) !== pid) return;
    const cursor = this.db.prepare(`SELECT c.seq,c.gap,a.value FROM hook_spool_cursors c
      LEFT JOIN agent_activity a ON a.stream=c.stream WHERE c.stream=?`).get(launch.stream) as {seq:number;gap:string|null;value:string|null}|undefined;
    if (!saved && !cursor && !this.gaps.has(key)) return { agentId, state: 'unknown', updatedAt: null, lastReported: null,
      detail: 'The CLI is connected. This process has not reported activity yet. Inspect its terminal before sending.' };
    const entry = cursor?.value ? JSON.parse(cursor.value) : null;
    if (cursor && (cursor.gap || entry?.origin?.pid !== pid || entry.origin.start !== launch.start || entry.seq > cursor.seq)) return;
    if (saved && (saved.cliStart !== launch.start || (saved.spool && saved.spool.key !== launch.stream))) return;
    // The journal is written before HTTP delivery. An offline server may never receive that event.
    if (entry && (!saved || (saved.spool ? entry.seq > saved.spool.seq : entry.at > saved.updatedAt))) {
      if (entry.state === 'unknown') return;
      return { agentId, state: 'unknown', updatedAt: entry.at, lastReported: entry.state,
        detail: 'Last report from the CLI journal. Inspect the terminal for current activity.' };
    }
    if (!saved) return;
    const { state, updatedAt, detail } = saved;
    if (state === 'unknown' || !Number.isFinite(Date.parse(updatedAt))) return;
    if (saved.humanConfirmed ? state !== 'ready' || !['human', 'delegated'].includes(saved.provenance) : saved.provenance !== 'native') return;
    if (saved.spool) {
      if (!cursor || cursor.seq < saved.spool.seq) return;
      if (saved.provenance === 'native' && (entry.state !== saved.state || entry.session !== saved.sessionId ||
          entry.turn !== saved.sourceTurnId || (entry.turn && entry.startedAt !== saved.startedAt))) return;
    } else if (cursor || !saved.humanConfirmed) return;
    if (updatedAt > this.boot) return { agentId, state, updatedAt, detail: `Reported through another AltCLI server. ${detail}` };
    return { agentId, state: 'unknown', lastReported: state, updatedAt,
      detail: `Last report before this server started. ${detail} Inspect the terminal for current activity.` };
  }
  read(session: Pick<ManagedSession,'identity'|'agentType'|'cliPid'|'id'>,display=false): AgentActivity {
    const key=session.cliPid?this.key(session,session.cliPid):null;
    const observation = key ? this.observations.get(key) : undefined;
    const restored=key&&this.restored.get(key);
    if(display&&!observation&&restored)return {agentId:session.id,state:restored.state,updatedAt:restored.at,detail:restored.detail};
    const saved = key && (display || !observation) ? this.saved(key) : undefined;
    if (display && key && session.cliPid && (!observation || (saved && saved.updatedAt > observation.updatedAt))) {
      const report = this.sharedDisplay(key, session.id, session.cliPid, saved);
      if (report) return report;
      if (saved) return { agentId: session.id, state: 'unknown', updatedAt: saved.updatedAt,
        detail: this.gaps.get(key) ?? 'The latest report could not be verified. Inspect the terminal.' };
    }
    const missing=key&&this.gaps.get(key) || (saved?'Offline hook coverage for this process is unverified. Inspect the terminal.':'No current lifecycle evidence. Inspect the terminal; missing evidence does not mean idle.');
    return { agentId: session.id, state: observation?.state ?? 'unknown', updatedAt: observation?.updatedAt ?? null,
      detail: observation?.detail ?? missing };
  }
  /** Only for an inspected text update. Never use a display badge or this observation to advance a run. */
  terminalTurn(session: ManagedSession, sessionId: string): TerminalTurn | undefined {
    if (!session.cliPid) return;
    const key = this.key(session, session.cliPid);
    let current = this.observations.get(key);
    // A different listener may have received the live hook. Require its post-boot observation and the
    // same turn in the gap-free journal. ControlPlane also checks the live pairing slot before typing.
    const live = this.saved(key);
    if (live && this.db) {
      if (!current || current.updatedAt < live.updatedAt) {
        if (live.provenance !== 'native' || !(live.updatedAt >= this.boot) || !live.spool || !live.sourceTurnId ||
            !this.db.prepare(`SELECT 1 FROM hook_spool_cursors c JOIN agent_activity a ON a.stream=c.stream
              WHERE c.stream=? AND c.seq>=? AND c.gap IS NULL AND a.value->>'$.state'='working'
              AND a.value->>'$.session'=? AND a.value->>'$.turn'=? AND a.value->>'$.startedAt'=? AND a.value->>'$.origin.pid'=?`)
              .get(live.spool.key, live.spool.seq, sessionId, live.sourceTurnId, live.startedAt, session.cliPid)) return;
        current = live;
      }
    }
    if (!current || current.state !== 'working' || current.finished !== false || current.commandId || current.humanConfirmed ||
        current.completionSequence !== undefined || current.backgroundState !== undefined || current.sessionId !== sessionId || !current.sourceTurnId) return;
    return { sourceTurnId: current.sourceTurnId, startedAt: current.startedAt };
  }
  settledTurn(session: ManagedSession, completion?: HookEvent) {
    const observed = session.cliPid ? this.observations.get(this.key(session, session.cliPid)) : undefined;
    return !!observed && !observed.humanConfirmed && ['idle', 'ready'].includes(observed.state) &&
      (!completion || (observed.state === 'idle' && observed.sessionId === completion.sessionId &&
        observed.commandId === completion.commandId && observed.completionSequence === completion.completionSequence &&
        observed.sourceTurnId === completion.sourceTurnId && observed.startedAt === completion.startedAt));
  }
  /** Diagnostic only. A shared report never fills a missing local observation. */
  hasSharedReport(session: ManagedSession) {
    if (!session.cliPid) return false;
    const key = this.key(session, session.cliPid), saved = this.saved(key);
    return saved?.provenance === 'native' && saved.updatedAt > this.boot && !this.observations.has(key);
  }
  /** A current report on another listener can veto an exit or reset. Only direct evidence can establish idle. */
  reportedBusy(session: Pick<ManagedSession,'identity'|'agentType'|'cliPid'>) {
    if (!session.cliPid) return false;
    const key = this.key(session, session.cliPid), observed = this.observations.get(key);
    if (observed?.state === 'working' || observed?.backgroundState === 'active' || this.restored.get(key)?.busy) return true;
    // The display can show an idle turn with active background work, and hides the original
    // launch after reservation. Keep checking live reports for that exact CLI until exit.
    const live = this.saved(key);
    if (live?.provenance !== 'native' || !(live.updatedAt > this.boot) || (observed && live.updatedAt < observed.updatedAt) ||
        (live.state !== 'working' && live.backgroundState !== 'active')) return false;
    const launch = this.launch(key);
    if (!launch?.start || launch.start !== live.cliStart || (launch.item.adopted?.cliPid ?? launch.item.identity?.panePid) !== session.cliPid) return false;
    // Another listener may already have imported a later turn or completion without a live receipt.
    return !live.spool || (live.spool.key === launch.stream && !this.db?.prepare(
      "SELECT 1 FROM agent_activity WHERE stream=? AND value->>'$.seq'>?"
    ).get(launch.stream,live.spool.seq));
  }
  /** Native evidence for a Git mutation, never a display acknowledgement. The caller must also inspect all live pane
   * processes: Codex cannot report in-process background state, whereas Claude must explicitly report clear. */
  settledForGit(session: Pick<ManagedSession,'identity'|'agentType'|'cliPid'>): boolean {
    const observed = session.cliPid ? this.observations.get(this.key(session, session.cliPid)) : undefined;
    return !!observed && !observed.humanConfirmed && ['idle', 'ready'].includes(observed.state)
      && (session.agentType === 'codex' ? observed.backgroundState !== 'active' : observed.backgroundState === 'clear');
  }
  /** Caller verifies the current registration/process and absence of execution ownership. */
  confirmReady(session: ManagedSession, expectedUpdatedAt: string | null): AgentActivity {
    const current = this.read(session, true);
    if (!session.cliPid || current.state !== 'unknown' || current.updatedAt !== expectedUpdatedAt) throw new AppError('ACTIVITY_CHANGED', 'Activity changed or the CLI is unverified. Refresh and inspect the terminal again.', 409);
    // An unsettled completion can leave the turn unknown while explicitly reporting active work.
    if (this.reportedBusy(session)) throw new AppError('AGENT_BUSY', 'The agent reported active work. Wait for it to finish before marking it ready.', 409);
    const now = new Date().toISOString();
    this.remember(this.key(session, session.cliPid), { sessionId: '', sourceTurnId: null, startedAt: now,
      state: 'ready', updatedAt: now, detail: backgroundAuthorization()?.decision === 'policy'
        ? 'Background acknowledged readiness under your saved risk permission. This is not native process evidence; activity will update on the next turn.'
        : 'Ready confirmed by you after inspecting the terminal. Native activity will update on the next turn.', finished: false, humanConfirmed: true });
    return this.read(session);
  }
  async record(input: HookEvent, observed?: ManagedSession): Promise<void> {
    if (!input.identity || !input.cliPid || !input.startedAt || !input.sessionId || input.event === 'outcome' ||
      (input.event !== 'session_started' && !input.sourceTurnId)) return;
    let session: SessionRegistration;
    try {
      const pane = await this.adapter.inspect(input.paneId);
      // Copy mode and synchronized input forbid delivery, not observing a real CLI's lifecycle.
      const agent = classifyAgent({ ...pane, inMode: false, synchronized: false, location: '' }, []);
      if (!agent.eligible || agent.kind !== input.source || !isDeepStrictEqual(pane.identity, input.identity)) return;
      // Hooks may arrive before the browser discovers/registers the pane. This ephemeral descriptor
      // is only for process inspection; it never registers a session or binds workflow ownership.
      session = observed && observed.cliPid === input.cliPid && observed.expectedCommand === pane.command && observed.agentType === input.source && isDeepStrictEqual(observed.identity, input.identity) ? observed : {
        id: input.paneId, label: agent.label, identity: pane.identity, agentType: input.source,
        expectedCommand: pane.command, repository: pane.cwd, relayPrompt: '', registeredAt: input.startedAt,
      };
      if (await this.adapter.foreground(session) !== input.cliPid) return;
    } catch { return; }
    const key = this.key(session, input.cliPid); const prior = this.observations.get(key);
    if (input.event === 'session_started') {
      // Startup hooks can run asynchronously. Never let a late startup overwrite a prompt or finish.
      if (prior) return;
      this.remember(key, { sessionId: input.sessionId, sourceTurnId: null, startedAt: input.startedAt,
        state: 'ready', updatedAt: new Date().toISOString(), detail: 'The CLI reported session startup. No turn has been observed for this process.', finished: false },input.spool);
      return;
    }
    const matches = prior?.sessionId === input.sessionId && prior.sourceTurnId === input.sourceTurnId && prior.startedAt === input.startedAt;
    // Recovery is a deliberate observation boundary. Delayed pre-reset callbacks cannot undo it.
    if (prior?.humanConfirmed && input.startedAt <= prior.startedAt) return;
    if (input.event === 'turn_started') {
      // A duplicate start cannot resurrect a finished turn; delayed earlier starts cannot replace a newer one.
      if (matches || (prior?.sourceTurnId && input.startedAt <= prior.startedAt)) return;
      const next: Observation = { sessionId: input.sessionId, sourceTurnId: input.sourceTurnId!, startedAt: input.startedAt, commandId: input.commandId,
        state: 'working', updatedAt: new Date().toISOString(), detail: 'The CLI reported a turn started; no matching finish has arrived.', finished: false };
      this.remember(key,next,input.spool);
      return;
    }
    // After restart, only a live finish matching the hook's current, exact native binding can
    // recover display activity. This cannot advance a run or accept an older turn's finish.
    let completion = prior;
    if (!matches) {
      if (prior?.sourceTurnId || (prior?.sessionId && prior.sessionId !== input.sessionId) || !await this.currentBinding(input)) return;
      completion = { sessionId: input.sessionId, sourceTurnId: input.sourceTurnId!, startedAt: input.startedAt, commandId: input.commandId,
        state: 'unknown', updatedAt: '', detail: '', finished: false };
    }
    if (!completion || completion.finished || completion.commandId !== input.commandId) return;
    if (input.completionSequence !== undefined && input.completionSequence <= (completion.completionSequence ?? 0)) return;
    if (this.observations.get(key) !== prior) return;
    completion.finished = true; completion.updatedAt = new Date().toISOString();
    completion.backgroundState = input.backgroundState;
    if (input.event === 'turn_interrupted') {
      completion.state = 'interrupted';
      completion.detail = 'The CLI reported this turn was interrupted. Work may be unfinished; background processes and relay ownership require separate reconciliation.';
      this.remember(key,completion,input.spool); return;
    }
    // Codex notify runs after Stop hooks and certifies the response ended. Servers/watchers can
    // outlive it indefinitely; they still gate continuation in ControlPlane/WorkflowStore.
    // Claude Stop can continue the agent, so retain its source-specific background evidence guard.
    completion.state = input.source === 'claude' && input.backgroundState === 'active' ? 'working'
      : input.settled === true && (input.source === 'codex' || input.backgroundState === 'clear') ? 'idle' : 'unknown';
    completion.finished = completion.state === 'idle';
    completion.completionSequence = input.completionSequence;
    completion.detail = completion.state === 'idle'
      ? 'The matching CLI turn finished. Background work and handoff readiness are checked separately.'
      : completion.state === 'working' ? 'Claude reported a Stop with continued or background work active.'
        : 'The matching CLI completion lacked settled-turn evidence.';
    this.remember(key,completion,input.spool);
  }
}
