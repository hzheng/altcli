'use client';
import type { KeyboardEvent } from 'react';
import type { BranchConsent, CollaborationPolicy, WorkspaceGit } from '../contracts/implementation';
import type { PhasePreferences } from '../contracts/projects';
import type { ManagedSession } from '../contracts/workflow';
import { useRemembered, type PageMemory } from '../client/memory';
import { HelpTip } from './Hint';

export type Phase = 'plan' | 'implementation';
export const MANUAL_STAGE_HELP = 'With automatic continuation off, Stage relay stops after one review. If the reviewer leaves improvements or objects, the run pauses. Inspect the result and use Take control before starting another review.';
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
export const isSha = (value: string) => SHA.test(value);
/** A project's Collaboration settings before its first save. */
/** A conflict means another window saved first; its values are shown again. */
export type SaveResult = 'saved' | 'conflict' | 'failed';
export const DEFAULT_PREFERENCES: PhasePreferences = { automatic: true, turnLimit: 20, pauseOnObjection: false, trackLog: false, logPath: 'RELAY-LOG.jsonl' };
// The server's tracked-log rule, so an invalid path stays a draft instead of a refused save.
const validLog = (value: string) => value.length <= 200 && /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/.test(value)
  && !value.split('/').some((part) => part === '.' || part === '..' || part.toLowerCase() === '.git');

/** Settings for the next run of one workspace group and phase. The Collaboration settings section (automatic continuation, turn limit,
 * objection handling, tracked journal) is saved per project on the host; the rest stays in page memory. Every committed card action,
 * Stage relay start and Start Plan reads them; plain Send uses only the policy and fixed worker. Stage relay uses peer review,
 * automatic continuation and the turn limit on main/default or when two task peers explicitly select it. */
export function useRunSettings(memory: PageMemory, prefix: string, git: WorkspaceGit | undefined, members: string[], phase: Phase,
  saved: { value: PhasePreferences; save: (next: PhasePreferences) => Promise<SaveResult> }, stageRequested = false) {
  const at = (field: string) => `${prefix}:${phase}:${field}`;
  const [policy, setPolicy] = useRemembered<CollaborationPolicy>(at('policy'), 'peer', memory);
  const stage = stageRequested && (git?.integration === true || policy === 'peer');
  const [worker, setWorker] = useRemembered(at('worker'), '', memory);
  const [actor, setActor] = useRemembered(at('actor'), '', memory);
  const [choice, setChoice] = useRemembered<string | null>(at('branch'), null, memory);
  const [branchName, setBranchName] = useRemembered(at('newBranch'), '', memory);
  const [baseline, setBaseline] = useRemembered<string | null>(at('taskBase'), null, memory);
  const [requireApproval, setRequireApproval] = useRemembered(at('requireApproval'), true, memory);
  const [open, setOpen] = useRemembered(at('open'), false, memory);
  // Typed values not yet saved. What is displayed is what a start sends, so an unsaved draft still applies to the next start.
  const [limitDraft, setLimit] = useRemembered<string | null>(at('limitDraft'), null, memory);
  const [logDraft, setLog] = useRemembered<string | null>(at('logDraft'), null, memory);
  const prefs = saved.value;
  const { automatic, pauseOnObjection, trackLog } = prefs;
  const limitText = limitDraft ?? String(prefs.turnLimit);
  const limit = /^\d+$/.test(limitText.trim()) ? Number(limitText.trim()) : NaN;
  const log = logDraft ?? prefs.logPath;
  const planning = phase === 'plan';
  const solo = members.length === 1;
  const selectedPolicy: CollaborationPolicy = solo ? 'solo' : stage ? 'peer' : policy;
  const workerId = members.includes(worker) ? worker : members[0];
  // The journal lives in AltCLI; mirroring it into a tracked file is an explicit project preference, off by default.
  const logPath = trackLog && log.trim() ? log.trim() : undefined;
  // An integration branch is a starting point only: the picker never offers to continue on it, and the server refuses it too.
  const branchChoice = choice ?? (git?.branch && !git.integration ? 'stay' : '');
  // Staying on an existing task branch keeps its permanent baseline; when it cannot be inferred, the user confirms it.
  const needsBaseline = branchChoice === 'stay' && !!git && !git.integration && git.taskBase !== git.head;
  const taskBase = baseline ?? git?.taskBase ?? '';
  const limitValid = Number.isInteger(limit) && limit >= 1 && limit <= 200;
  // A new branch begins at the displayed head; an existing task branch reviews back to its confirmed baseline.
  const reviewTaskBase = branchChoice === 'new' ? git?.head ?? '' : taskBase.trim();
  const limitReason = 'Set the maximum automatic turns to a whole number from 1 to 200.';
  /** Why a committed action, Stage relay start or Start Plan cannot use these settings; empty when they are complete. */
  const branchReason = !git ? 'Recheck the workspace Git state.'
    : stage ? !limitValid ? limitReason : ''
    : !planning && !branchChoice ? 'Choose the implementation branch in settings.'
    : branchChoice === 'stay' && (!git.branch || git.integration) ? 'Choose a task branch in settings.'
    : branchChoice === 'new' && !branchName.trim() ? 'Enter the new branch name in settings.'
    : needsBaseline && !isSha(taskBase.trim()) ? 'Enter the full task baseline commit in settings.'
    : !limitValid ? limitReason : '';
  const branch = (): BranchConsent => ({ branch: git!.branch, head: git!.head, ...(branchChoice === 'new' ? { newBranch: branchName.trim() } : needsBaseline ? { taskBase: taskBase.trim() } : {}) });
  /** Every displayed value a confirmation depends on; a change, including one saved in another window, revokes readiness. */
  const consent = [phase, stage, selectedPolicy, workerId, planning ? actor : null, branchChoice, branchName, taskBase, automatic, requireApproval, limit, pauseOnObjection, logPath ?? null];
  const update = (change: Partial<PhasePreferences>) => saved.save({ ...prefs, ...change });
  const setAutomatic = (value: boolean) => { void update({ automatic: value }); };
  const setPauseOnObjection = (value: boolean) => { void update({ pauseOnObjection: value }); };
  const setTrackLog = (value: boolean) => { void update({ trackLog: value }); };
  /** Saves a typed turn limit once it is valid and different. A conflict shows the saved value again; another refusal keeps the draft. */
  const commitLimit = () => {
    if (limitDraft === null || !limitValid) return;
    if (limit === prefs.turnLimit) { setLimit(null); return; }
    void update({ turnLimit: limit }).then((result) => {
      if (result !== 'failed') setLimit((current) => current === limitDraft ? null : current);
    });
  };
  const commitLog = () => {
    if (logDraft === null) return;
    const next = logDraft.trim();
    if (next === prefs.logPath) { setLog(null); return; }
    if (validLog(next)) void update({ logPath: next }).then((result) => {
      if (result !== 'failed') setLog((current) => current === logDraft ? null : current);
    });
  };
  return { phase, planning, stage, policy, setPolicy, worker, setWorker, actor, setActor, choice, setChoice, branchName, setBranchName, baseline, setBaseline,
    trackLog, setTrackLog, log, setLog, commitLog, automatic, setAutomatic, limit, limitText, setLimit, commitLimit, pauseOnObjection, setPauseOnObjection,
    requireApproval, setRequireApproval, open, setOpen, solo, selectedPolicy, workerId, logPath, branchChoice, needsBaseline, taskBase, limitValid, reviewTaskBase, branchReason, branch, consent };
}
export type RunSettings = ReturnType<typeof useRunSettings>;

const policyName = (policy: CollaborationPolicy) => policy === 'solo' ? 'Solo work' : policy === 'peer' ? 'Peer relay' : 'Worker + reviewer';
const commitOnEnter = (commit: () => void) => (e: KeyboardEvent<HTMLInputElement>) => { if (e.key === 'Enter') { e.preventDefault(); commit(); } };

/** The workbench toolbar's settings group: the phase switch and a one-line summary of the next run while nothing owns this checkout,
 * then the Agents and Settings toggles. Who controls the checkout is shown by the run status and the Control access entry instead. */
export function RunSettingsRow({ settings, git, sessions, notice, owned, agentsOpen, onAgentsToggle, onPhase }: {
  settings: RunSettings; git?: WorkspaceGit; sessions: ManagedSession[];
  /** Replaces the summary and editor when the group cannot run (none selected, or more members than execution supports). */
  notice?: string;
  /** A run owns this checkout: its status replaces the phase switch and next-run summary. */
  owned: boolean;
  agentsOpen: boolean;
  onAgentsToggle: () => void;
  onPhase: (phase: Phase) => void;
}) {
  const s = settings; const planning = s.planning;
  const label = (id?: string) => sessions.find((session) => session.id === id)?.label ?? id ?? 'agent';
  // Manual Stage relay schedules no further turn after its first review.
  const automation = s.automatic ? planning ? 'Automatic across both phases' : 'Automatic after the initial review' : s.stage ? 'One review, then stop' : 'Manual Next turn';
  const branchSummary = s.branchChoice === 'stay' ? `Continue on ${git?.branch}` : s.branchChoice === 'new' ? `New branch ${s.branchName.trim() || '…'}` : planning ? 'Branch at the plan checkpoint' : 'No branch chosen';
  const summary = s.stage ? [`Stage relay on ${git?.branch}`, automation, `${s.limitText} turns`] : [
    `${planning ? 'After planning: ' : ''}${policyName(s.selectedPolicy)}${s.selectedPolicy === 'worker_reviewer' ? ` (worker ${label(s.workerId)})` : ''}`,
    branchSummary,
    ...(s.solo && !planning ? [] : [automation]),
    `${s.limitText} turns`,
    ...(s.solo ? [] : [s.pauseOnObjection ? 'Objections pause' : 'Objections → author']),
    ...(planning ? [s.requireApproval ? 'Approval required' : 'Approval waived'] : []),
    ...(s.logPath ? [`Tracked log ${s.logPath}`] : []),
  ];
  const warning = planning ? (s.branchReason && s.branchChoice ? s.branchReason : '') : s.branchReason;
  return <section className="run-settings" id="run-settings" aria-label={planning ? 'Plan settings' : 'Implementation settings'}>
    {!owned && <>
      <div className="segmented" role="group" aria-label="Phase">
        <button type="button" className={planning ? 'selected' : 'quiet'} aria-pressed={planning} onClick={() => onPhase('plan')}>Plan</button>
        <button type="button" className={!planning ? 'selected' : 'quiet'} aria-pressed={!planning} onClick={() => onPhase('implementation')}>Implementation</button></div>
      <HelpTip label="About Phase" help="Prepares the next run when nothing owns this checkout; an active run's phase is set by the server." />
      {notice ? <span className="summary-text">{notice}</span> : <span className="summary-text" title={summary.join(' · ')}>{summary.join(' · ')}</span>}
      {!notice && warning && <span className="badge warning" title={warning}>{warning}</span>}</>}
    <span className="row-toggles">
      <button type="button" className="quiet settings-toggle" aria-expanded={agentsOpen} aria-controls="checkout-agents" onClick={onAgentsToggle}><span aria-hidden="true">{agentsOpen ? '▾' : '▸'}</span> Agents</button>
      <button type="button" className="quiet settings-toggle" disabled={!!notice} title={notice || undefined} aria-expanded={!notice && s.open} aria-controls={`${s.phase}-settings-editor`} onClick={() => s.setOpen(!s.open)}><span aria-hidden="true">{!notice && s.open ? '▾' : '▸'}</span> Settings</button></span>
  </section>;
}

/** The next run's settings, opened from the toolbar's Settings toggle. */
export function RunSettingsEditor({ settings, git, members, sessions, displayed, disabled, notice, projectName }: {
  settings: RunSettings; git?: WorkspaceGit; members: string[]; sessions: ManagedSession[];
  /** The displayed pane's agent, the default first implementer. */
  displayed?: string;
  disabled: boolean;
  notice?: string;
  /** Where the Collaboration settings section is saved. */
  projectName?: string;
}) {
  const s = settings; const planning = s.planning;
  const label = (id?: string) => sessions.find((session) => session.id === id)?.label ?? id ?? 'agent';
  const off = disabled;
  if (notice) return null;
  return <div className="settings-editor" id={`${s.phase}-settings-editor`} hidden={!s.open}>
    {git?.integration && !s.stage && <p className="fine">{git.branch} is an integration branch: a starting point, not an implementation branch.</p>}
    <div className="register-grid">
      {planning && <p className="muted field-wide">Workspace group: {members.map(label).join(' ⇄ ')}. Every planner is required; the same group continues into Implementation.</p>}
      <div className="field"><label htmlFor={`${s.phase}-collaboration`}>{planning ? 'After planning: collaboration' : 'Collaboration'}</label><select id={`${s.phase}-collaboration`} disabled={off || s.solo || s.stage} value={s.stage ? 'stage' : s.selectedPolicy} onChange={(e) => s.setPolicy(e.target.value as CollaborationPolicy)}>
        {s.stage ? <option value="stage">Stage relay</option> : s.solo ? <option value="solo">Solo work</option> : <><option value="peer">Peer relay</option><option value="worker_reviewer">Worker + reviewer</option></>}</select>
        {s.stage && <small>On {git?.branch}: peer review of uncommitted changes. Accepted changes are staged and you make the final commit. {git?.integration ? 'For committed relays, open a task worktree in Projects or start Plan.' : 'Choose Commit relay to work with committed changes.'}</small>}</div>
      {!s.stage && s.selectedPolicy === 'worker_reviewer' && <div className="field"><label htmlFor={`${s.phase}-worker`}>Worker</label><select id={`${s.phase}-worker`} value={s.workerId} disabled={off} onChange={(e) => s.setWorker(e.target.value)}>
        {members.map((id) => <option key={id} value={id}>{label(id)}</option>)}</select><small>The other member reviews without editing project files.</small></div>}
      {planning && s.selectedPolicy === 'peer' && <div className="field"><label htmlFor="first-implementer">First implementer</label><select id="first-implementer" value={members.includes(s.actor) ? s.actor : members.includes(displayed ?? '') ? displayed : members[0]} disabled={off} onChange={(e) => s.setActor(e.target.value)}>{members.map((id) => <option key={id} value={id}>{label(id)}</option>)}</select></div>}
      {!s.stage && <div className="field"><label htmlFor={`${s.phase}-branch-choice`}>Implementation branch</label><select id={`${s.phase}-branch-choice`} value={s.branchChoice} disabled={off} onChange={(e) => s.setChoice(e.target.value)}>
        <option value="">{planning ? 'Decide at the plan checkpoint' : 'Choose…'}</option>{git?.branch && !git.integration && <option value="stay">Continue on {git.branch}</option>}<option value="new">Create and check out a new branch</option></select>
        {git?.integration && <small>{git.branch} stays clean: task work and review commits go to a task branch, created here or as a task worktree in Projects. Integrate the accepted result afterwards with a separate squash merge or pull request.</small>}</div>}
      {!s.stage && s.branchChoice === 'new' && <div className="field"><label htmlFor={`${s.phase}-new-branch`}>New branch name</label><input id={`${s.phase}-new-branch`} value={s.branchName} disabled={off} placeholder="task/my-change" onChange={(e) => s.setBranchName(e.target.value)} /></div>}
      {!s.stage && s.needsBaseline && <div className="field"><label htmlFor={`${s.phase}-task-baseline`}>Task baseline commit</label><input id={`${s.phase}-task-baseline`} value={s.taskBase} disabled={off} placeholder="Full commit ID where this task began" onChange={(e) => s.setBaseline(e.target.value)} />
        <small>{git?.taskBase ? 'Inferred from the nearest integration branch; confirm or correct it. It is recorded permanently for this task.' : 'Where this task began cannot be inferred unambiguously from the integration branches (diverged tips or criss-cross history). Enter the commit; it is recorded permanently for this task.'}</small></div>}
    </div>
    <section className="agreement" aria-labelledby={`${s.phase}-collaboration-settings`}><h3 id={`${s.phase}-collaboration-settings`}>Collaboration settings</h3>
      <p className="fine saved-scope">Saved on this host for every worktree of {projectName ?? 'this project'}. A run keeps the values it started with.</p>
      {!s.stage && <><label className="readiness"><input type="checkbox" checked={s.trackLog} disabled={off} onChange={(e) => s.setTrackLog(e.target.checked)} />Also track the journal in the repository</label>
        {s.trackLog ? <><label>Tracked relay log<input aria-label="Tracked relay log" value={s.log} disabled={off} onChange={(e) => s.setLog(e.target.value)} onBlur={s.commitLog} onKeyDown={commitOnEnter(s.commitLog)} /></label>
          <p className="fine">A nonignored JSON-lines file mirroring every journal entry inside its handoff commit, so report-only turns also commit. The agent creates it in its first handoff commit; existing entries must use the same schema.</p></>
          : <p className="fine">The handoff journal stays in AltCLI’s history: turns, reviewed ranges, findings and reported checks. Report-only turns publish no commit. Export it from Command history; promote enduring knowledge into the repository’s documents when finishing the task.</p>}</>}
      {(planning || !s.solo) && <><label className="readiness"><input type="checkbox" checked={s.automatic} disabled={off} onChange={(e) => s.setAutomatic(e.target.checked)} />{planning ? 'Automatic collaboration across both phases' : 'Automatic collaboration after the initial review'}</label>
      {s.stage && <p className="fine">{s.automatic ? 'An accepted review with improvements goes to the peer for another review, and an actionable objection goes back to the author, within the turn limit.'
        : MANUAL_STAGE_HELP}</p>}
      <label className="readiness turn-limit">{planning ? 'Maximum automatic turns across both phases' : 'Maximum automatic implementation turns'}<input type="number" aria-label={planning ? 'Maximum automatic turns across both phases' : 'Maximum automatic implementation turns'} min={1} max={200} value={s.limitText} disabled={off} aria-invalid={!s.limitValid}
        onChange={(e) => s.setLimit(e.target.value)} onBlur={s.commitLimit} onKeyDown={commitOnEnter(s.commitLimit)} /></label>
      {!s.stage && <><label className="readiness"><input type="checkbox" checked={s.pauseOnObjection} disabled={off} onChange={(e) => s.setPauseOnObjection(e.target.checked)} />Pause on a reviewer objection</label>
      <p className="fine">{s.pauseOnObjection ? 'An objection waits for you; Next turn sends the findings to the author.' : 'An objection is sent straight back to the author as the next automatic turn, within the turn budget. A finding that needs a human decision still pauses.'}</p></>}
      {planning && <><label className="readiness"><input type="checkbox" checked={s.requireApproval} disabled={off} onChange={(e) => s.setRequireApproval(e.target.checked)} />Require my approval before implementation</label>
        <p className="fine">{s.requireApproval ? 'Agreement always waits for your approval.' : s.automatic ? 'You preauthorize Implementation after agreement, subject to branch consent and all safety checks.' : 'Approval is waived, but Implementation still waits for your explicit continuation.'} This choice is not saved.</p></>}</>}
    </section>
  </div>;
}
