'use client';
import { CommandButton } from './CommandActivity';
import { useEffect, useState } from 'react';
import type { RelayRun } from '../contracts/workflow';
import type { WorkspaceGit } from '../contracts/implementation';
import { api } from '../client/api';
import { useTildify } from '../client/home';

export function PlanningProgress({ token, run, disabled, refresh, onMessage, onPause, git, stageEnabled, viewEpoch = 0 }: {
  token: string; run: RelayRun; disabled: boolean; refresh: () => Promise<void>; onMessage: (text: string) => void; onPause: () => Promise<void> | void;
  /** The workspace's current Git reading, used only while it still matches the planning baseline. */
  git?: WorkspaceGit; stageEnabled?: boolean;
  /** Increases whenever the view changes; a confirmation given in an earlier view never counts again. */
  viewEpoch?: number;
}) {
  const tilde = useTildify();
  const plan = run.planning!; const current = plan.current;
  const [confirmed, setConfirmed] = useState(''); const [busy, setBusy] = useState(false); const [refusal, setRefusal] = useState('');
  const [changes, setChanges] = useState(''); const [planner, setPlanner] = useState(plan.required[0]!);
  const [override, setOverride] = useState(''); const [branchChoice, setBranchChoice] = useState(''); const [branchName, setBranchName] = useState(''); const [baseline, setBaseline] = useState<string | null>(null);
  // The same integration-branch policy as at Start: no continuing on an integration branch, and an existing task branch keeps a confirmed baseline.
  const live = git && git.branch === plan.request.baseline.branch && git.head === plan.request.baseline.head ? git : undefined;
  const integration = live?.integration ?? false;
  const needsBaseline = branchChoice === 'stay' && !!live && !integration && live.taskBase !== live.head;
  const taskBase = baseline ?? live?.taskBase ?? '';
  const agreed = !!current && current.briefRevision === plan.briefRevision && !Object.keys(plan.objections).length && plan.required.every((id) => plan.endorsements[id] === current.revision);
  const settled = run.status === 'waiting' && !plan.frozen && !!current;
  const settings = plan.request.implementation;
  const [selection, setSelection] = useState<'stage' | 'commit' | ''>('');
  const relay = plan.frozen?.implementation.relay ?? settings.relay ?? selection;
  const stage = relay === 'stage';
  const canStage = !!(stageEnabled && live?.stageRelay?.eligible && live.branch && settings.policy === 'peer' && settings.handoff &&
    plan.implementationParticipants.length === 2 && !run.attachments?.length && !settings.logPath && !settings.branch?.newBranch && !settings.branch?.taskBase);
  const key = JSON.stringify([viewEpoch, relay, canStage, live?.head, live?.clean, run.currentCommandId, run.status, current?.hash, current?.revision, plan.briefRevision, plan.policyRevision, changes, planner, override, branchChoice, branchName, taskBase]);
  const ready = confirmed === key;
  useEffect(() => { if (confirmed && !ready) setConfirmed(''); }, [confirmed, ready]);
  const needsBranch = !settings.branch;
  const branchValid = live?.clean && (stage ? canStage : relay === 'commit' && (!needsBranch || (branchChoice === 'stay' && !!plan.request.baseline.branch && !integration && (!needsBaseline || /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(taskBase.trim()))) || (branchChoice === 'new' && !!branchName.trim())));
  const label = (id: string) => plan.participants.find((p) => p.id === id)?.label ?? id;
  async function decide(action: 'approve' | 'changes') {
    if (!settled || disabled || busy || !ready || !current || (action === 'approve' && !branchValid)) return;
    setBusy(true); setConfirmed(''); setRefusal('');
    try {
      await api(token, 'planning/decision', { body: { runId: run.id, expectedCommandId: run.currentCommandId, expectedRevision: current.revision, expectedHash: current.hash,
        expectedBriefRevision: plan.briefRevision, expectedPolicyRevision: plan.policyRevision, action, confirmReady: true,
        ...(action === 'changes' ? { text: changes.trim(), agentId: planner } : { relay, ...(!agreed ? { overrideReason: override.trim() } : {}),
          ...(needsBranch ? { branch: stage ? plan.request.baseline : { ...plan.request.baseline, ...(branchChoice === 'new' ? { newBranch: branchName.trim() } : needsBaseline ? { taskBase: taskBase.trim() } : {}) } } : {}) }) } });
      onMessage(action === 'changes' ? 'Requested changes create a new task brief revision. Earlier endorsements no longer authorize Implementation.' : 'The exact plan was authorized. Inspect the server-owned Implementation status.');
      setChanges('');
    } catch (error) {
      // Shown here as well: a refused approval names the decision that won, which this view then displays after the refresh.
      const message = error instanceof Error ? error.message : 'Plan action failed. Inspect the run before retrying.'; setRefusal(message); onMessage(message);
    }
    finally { await refresh(); setBusy(false); }
  }
  const frozen = plan.frozen; const chosen = frozen?.implementation.branch ?? null; const setup = run.implementation?.setup;
  // The decision that won: the branch it authorized (not proof the branch exists yet), who authorized it and any override.
  const consentText = (b: NonNullable<typeof chosen>) => b.newBranch ? `new branch ${b.newBranch} from ${b.branch ?? 'detached HEAD'} @ ${b.head.slice(0, 7)}`
    : `continue on ${b.branch ?? 'detached HEAD'} @ ${b.head.slice(0, 7)}${b.taskBase ? `, task baseline ${b.taskBase.slice(0, 7)}` : ''}`;
  const authority = frozen ? frozen.authority === 'human' ? 'human approval' : frozen.authority === 'background' ? 'Background under your saved permission' : 'the prior automatic policy' : '';
  const brief = frozen ? { text: frozen.brief, revision: frozen.briefRevision } : { text: plan.brief, revision: plan.briefRevision };
  return <section className="planning-progress" aria-label="Plan progress">
    <div className="section-heading"><h3 title={`Brief v${plan.briefRevision} · roster v${plan.group.revision} · epoch ${plan.epoch}`}>{frozen ? 'Frozen plan for implementation' : `Plan · ${plan.step}`}</h3><span className="badge">{plan.required.length === 1 ? 'SOLO PLAN' : `${Object.values(plan.drafts).filter((d) => d.status === 'finalized').length}/${plan.required.length} DRAFTS`}</span></div>
    <p className="fine">{plan.request.requireApproval ? 'Human approval required.' : 'Approval checkpoint waived by Start authorization.'} {plan.required.length === 1 && 'Solo readiness is not independent consensus.'}</p>
    <ul className="planner-chips" aria-label="Planners">{plan.required.map((id) => <li key={id}>{label(id)} · {plan.drafts[id]!.status} · {current && plan.endorsements[id] === current.revision ? `endorses v${current.revision}` : 'no current endorsement'}{plan.drafts[id]!.briefRevision !== plan.briefRevision ? ' · initial draft belongs to an earlier brief' : ''}
      {plan.objections[id] && <p className="notice">{plan.objections[id]}</p>}</li>)}</ul>
    {/* The scope agents receive: the shared brief with every requested change, frozen at approval. */}
    <h4>Task brief · v{brief.revision}{frozen ? ' (frozen)' : ''}</h4><pre className="plan-document plan-brief" aria-label="Task brief">{brief.text}</pre>
    {current && <><h3>{agreed ? plan.required.length === 1 ? 'Plan ready (solo)' : 'Plan agreed' : 'Plan under review'} · v{current.revision}</h3>
      <p className="mono fine">SHA-256 {current.hash}</p><pre className="plan-document" aria-label="Captured shared plan">{current.text}</pre></>}
    <p>Implementation: {plan.implementationParticipants.map((p) => p.label).join(' ⇄ ')} · {settings.policy} · {label(settings.agentId)} first · {relay || 'handoff required'} · {chosen ? consentText(chosen) : plan.request.implementation.branch ? consentText(plan.request.implementation.branch) : 'branch consent still required'}</p>
    {frozen && <p className="notice recorded-result">Frozen v{frozen.plan.revision} · authorized by {authority} at {new Date(frozen.authorizedAt).toLocaleString()}.{chosen && <> Branch: {consentText(chosen)}{setup && setup !== 'ready' ? ` · authorized; setup ${setup}` : ''}.</>}{frozen.overrideReason && ` Explicit override: ${frozen.overrideReason}`}</p>}
    {frozen && refusal && <p className="notice error" role="alert">{refusal}</p>}
    {settled && <div className="decision" role="group" aria-label="Plan decision">
      {!settings.relay && <label>Implementation handoff<select value={selection} disabled={disabled || busy}
        onChange={e => { setConfirmed(''); setSelection(e.target.value as typeof selection); }}>
        <option value="">Choose a handoff…</option>
        {canStage && <option value="stage">Stage relay</option>}
        <option value="commit">Commit</option></select></label>}
      {stage && <p className={canStage ? 'fine' : 'notice'}>{canStage
        ? `Stage on ${live!.branch} @ ${live!.head.slice(0, 7)}. Accepted work is staged for you to commit.`
        : 'Stage relay is no longer available for the confirmed group, checkout or inputs. No handoff will start.'}</p>}
      {needsBranch && relay === 'commit' && <div className="register-grid"><label>Implementation branch consent<select aria-label="Implementation branch consent" value={branchChoice} disabled={disabled || busy} onChange={(e) => setBranchChoice(e.target.value)}>
        <option value="">Choose…</option>{plan.request.baseline.branch && !integration && <option value="stay">Continue on {plan.request.baseline.branch}</option>}<option value="new">Create a new branch after approval</option></select>
        {integration && <small>{plan.request.baseline.branch} is an integration branch: implementation needs a new task branch created from it.</small>}</label>
        {branchChoice === 'new' && <label>New implementation branch<input aria-label="New implementation branch" value={branchName} disabled={disabled || busy} onChange={(e) => setBranchName(e.target.value)} /></label>}
        {needsBaseline && <label>Task baseline commit<input aria-label="Task baseline commit" value={taskBase} disabled={disabled || busy} placeholder="Full commit ID where this task began" onChange={(e) => setBaseline(e.target.value)} /><small>{live?.taskBase ? 'Inferred from the nearest integration branch; confirm or correct it.' : 'Not inferable from the integration branches; enter it.'}</small></label>}</div>}
      {!agreed && <label>Override reason — missing endorsements or objections<input aria-label="Plan override reason" maxLength={1900} value={override} disabled={disabled || busy} onChange={(e) => setOverride(e.target.value)} /><small>This overrides plan judgment, never active writers or safety checks.</small></label>}
      <details><summary>Request changes to the plan</summary>
        <label>Planner for changes<select aria-label="Planner for changes" value={planner} disabled={disabled || busy} onChange={(e) => setPlanner(e.target.value)}>{plan.required.map((id) => <option key={id} value={id}>{label(id)}</option>)}</select></label>
        <label>Requested changes<textarea aria-label="Requested plan changes" rows={3} maxLength={1900} value={changes} disabled={disabled || busy} onChange={(e) => setChanges(e.target.value)} /></label>
      </details>
      <label className="readiness"><input type="checkbox" aria-label="Ready for plan decision" checked={ready} disabled={disabled || busy} onChange={(e) => setConfirmed(e.target.checked ? key : '')} />I reviewed this exact captured version and checked every planner and other checkout writer is settled. Only approval confirms the displayed implementation handoff and branch. Request changes sends a revision to the chosen planner. Handoffs replace the recipient’s unsent prompt text.</label>
      <div className="register-actions"><CommandButton className="primary" disabled={disabled || busy || !ready || !branchValid || (!agreed && !override.trim())} onClick={() => decide('approve')}>{!agreed ? 'Override & implement' : plan.request.requireApproval ? 'Approve & implement' : 'Continue to Implementation'}</CommandButton>
        <CommandButton disabled={disabled || busy || !ready || !changes.trim()} onClick={() => decide('changes')}>Request changes</CommandButton></div>
      <div className="decision-pause">
        <p className="fine">To decide later, leave this plan waiting. Pausing keeps the worktree reserved and blocks approval, changes and further turns. Any active worker can continue. Inspect the worktree and use Take control to end the paused run.</p>
        <CommandButton className="quiet" disabled={disabled || busy} onClick={onPause}>Pause controller</CommandButton>
      </div>
      {refusal && <p className="notice error" role="alert">{refusal}</p>}
    </div>}
    <details><summary>Captured initial drafts</summary><p className="fine">Do not share peer drafts with an unfinished planner. Independence is cooperative, not filesystem isolation.</p>
      {plan.required.map((id) => <article key={id}><h4>{label(id)}</h4><p className="mono fine">{tilde(plan.drafts[id]!.path)}</p><pre className="plan-document">{plan.drafts[id]!.document?.text ?? 'No finalized draft yet.'}</pre></article>)}</details>
    {current && <details><summary>Version-specific endorsement history</summary><ul>{plan.endorsementHistory.map((entry, i) => <li key={i}>{label(entry.agentId)} · plan v{entry.revision}, brief v{entry.briefRevision}{entry.revision === current.revision && entry.briefRevision === plan.briefRevision ? ' · current' : ' · historical'}</li>)}</ul></details>}
    <details><summary>Run identity</summary><p className="fine">Brief v{plan.briefRevision} · roster v{plan.group.revision} · epoch {plan.epoch}.</p></details>
  </section>;
}
