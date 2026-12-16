'use client';
import { createContext, useCallback, useContext, useState, type ComponentProps, type MouseEvent } from 'react';
import type { WorkflowState, WorkspaceDiscovery } from '../contracts/workflow';

type Track = <T>(label: string, work: Promise<T>) => Promise<T>;
export const CommandActivityContext = createContext<{ track: Track; reportWorkStarted: () => void }>({
  track: (_label, work) => work, reportWorkStarted: () => {},
});
export const useTrackCommand = () => useContext(CommandActivityContext).track;
export const useReportWorkStarted = () => useContext(CommandActivityContext).reportWorkStarted;

/** Track just the field that triggered a request, even when its siblings are also disabled. */
export function useCommandField(label: string) {
  const track = useTrackCommand();
  const [pending, setPending] = useState(false);
  function run(work: Promise<unknown>) {
    setPending(true);
    return track(label, work).finally(() => setPending(false));
  }
  return { pending, run };
}

/** A request belongs to the unlocked console even if the control that started it unmounts. */
export function useCommandList() {
  const [pending, setPending] = useState<{ label: string }[]>([]);
  const track: Track = useCallback(async (label, work) => {
    const entry = { label };
    setPending(previous => [...previous, entry]);
    try { return await work; }
    finally { setPending(previous => previous.filter(item => item !== entry)); }
  }, []);
  return { pending, track, clear: () => setPending([]) };
}

export function CommandButton({ onClick, activityLabel, ...props }: Omit<ComponentProps<'button'>, 'onClick'> & {
  onClick: (event: MouseEvent<HTMLButtonElement>) => Promise<unknown> | void;
  activityLabel?: string;
}) {
  const track = useTrackCommand();
  const [pending, setPending] = useState(false);
  // Keep focus during asynchronous controls such as clipboard paste, which verifies its original focus before inserting.
  return <button {...props} aria-busy={pending || props['aria-busy']} aria-disabled={pending || props['aria-disabled']} onClick={async event => {
    if (pending) return;
    const label = activityLabel || props['aria-label'] || event.currentTarget.textContent?.trim() || 'Command';
    const work = onClick(event);
    if (!work) return;
    setPending(true);
    try { await track(label, work); } finally { setPending(false); }
  }} />;
}

/** Native form submission also covers Enter and browser validation. */
export function CommandForm({ onSubmit, activityLabel, ...props }: Omit<ComponentProps<'form'>, 'onSubmit'> & {
  onSubmit: () => Promise<unknown> | undefined; activityLabel: string;
}) {
  const track = useTrackCommand();
  const [pending, setPending] = useState(false);
  return <form {...props} aria-busy={pending || undefined} onSubmit={async event => {
    event.preventDefault();
    if (pending) return;
    const work = onSubmit();
    if (!work) return;
    setPending(true);
    try { await track(activityLabel, work); } finally { setPending(false); }
  }} />;
}

/** The state and discovery polls cover every checkout independently of the selected tab. */
export function CommandStatus({ pending, state, discovery, stale, discoveryStale, awaitingStatus, upgrade }: {
  pending: { label: string }[]; state: WorkflowState | null; discovery: WorkspaceDiscovery | null; stale: boolean; discoveryStale: boolean;
  awaitingStatus: boolean;
  upgrade: { name: string; stale: boolean } | null;
}) {
  const labels: string[] = [];
  const runs = state?.runs.filter(run => run.status !== 'completed' && run.status !== 'stopped') ?? [];
  const treeName = (path: string) => path.split('/').pop() || path;
  const byTree = new Map<string, string[]>();
  const waiting: string[] = [];
  if (awaitingStatus) waiting.push('Waiting for updated host status');
  const observed = (label: string, old = stale) => old ? waiting.push(`Last reported · ${label}`) : labels.push(label);
  if (!state && !stale) labels.push('Opening console…');
  const assigned = new Set<string>();
  for (const run of runs) {
    const phase = run.discussion ? 'Discuss' : run.implementation ? 'Implementation' : run.planning && !run.stage ? 'Plan' : run.standalone ? 'Instruction' : 'Stage relay';
    const checkout = runs.some(other => other.repository !== run.repository && treeName(other.repository) === treeName(run.repository))
      ? run.repository : treeName(run.repository);
    const report = (activity: string) => byTree.set(checkout, [...(byTree.get(checkout) ?? []), activity]);
    if (run.status !== 'running' && run.blockedHandoff?.backgroundState !== 'active') {
      waiting.push(`${stale ? 'Last reported · ' : ''}${phase} ${run.status === 'waiting' ? 'waiting for input' : 'paused'} · ${checkout}`);
      continue;
    }
    if (run.discussion?.turns) {
      const { answers, turns } = run.discussion;
      for (const turn of turns) {
        if (turn.error || answers.some(a => a.commandId === turn.commandId)) continue;
        assigned.add(turn.agentId);
        report(`Discuss in progress · ${run.participants.find(p => p.id === turn.agentId)!.label}`);
      }
      continue;
    }
    const turn = state?.executions.find(e => e.runId === run.id && e.commandId === run.currentCommandId);
    if (turn) assigned.add(turn.agentId);
    const name = run.participants.find(p => p.id === turn?.agentId)?.label;
    report([run.status === 'paused' ? 'Handoff waiting for background work' : `${phase} in progress`, name].filter(Boolean).join(' · '));
  }
  for (const [checkout, activities] of byTree) observed(`${activities.join(' / ')} · ${checkout}`);
  for (const agent of state?.activities ?? []) {
    if (agent.state === 'working' && !assigned.has(agent.agentId) && state?.instances.some(i => i.agentId === agent.agentId && i.status === 'current')) {
      observed(`${state.sessions.find(s => s.id === agent.agentId)?.label ?? agent.agentId} is working`);
    }
  }
  for (const agent of state?.recoveries ?? []) {
    if (agent.intent === 'running' && agent.pendingLaunchId && agent.status === 'awaiting-provider' &&
        (agent.attemptStep === 'launch-reserved' || agent.attemptStep === 'verifying')) {
      observed(`Awaiting provider confirmation · ${agent.label}`);
    }
  }
  for (const project of discovery?.projects ?? []) {
    const applying = (operation: string, branch: string) => observed(`${operation} · ${branch} (${project.name})`, discoveryStale);
    for (const op of project.creations) if (op.status === 'applying') applying('Creating worktree', op.input.branch);
    for (const op of project.integrations ?? []) if (op.status === 'applying') applying('Squashing branch', op.input.branch);
    for (const op of project.updates ?? []) if (op.status === 'applying') applying(`Worktree ${op.input.mode ?? 'update'} in progress`, op.input.branch);
    for (const op of project.renames ?? []) if (op.status === 'applying') applying('Renaming branch', op.input.branch);
    for (const op of project.discards ?? []) if (op.status === 'applying') applying('Discarding worktree', op.input.branch);
    for (const op of project.removals ?? []) if (op.status === 'applying') applying('Removing worktree', op.input.branch);
    for (const op of project.finishes ?? []) if (op.status === 'applying' || op.status === 'git_applying') applying('Finishing branch', op.preview.branch);
  }
  const diagnosis = state?.backgroundActivity?.diagnosis;
  if (diagnosis === 'active') observed('Background diagnosis in progress');
  if (diagnosis === 'queued' || diagnosis === 'uncertain') {
    waiting.push(`${stale ? 'Last reported · ' : ''}${diagnosis === 'queued' ? 'Background diagnosis queued' : 'Background diagnosis needs inspection'}`);
  }
  if (state?.backgroundActivity?.executing) observed('Background action in progress');
  if (upgrade) observed(`Upgrading ${upgrade.name}`, upgrade.stale);
  // Keep the owner's requests and holds in view. Only collapse additional live observations.
  return <div className="command-status" role="status" aria-label="Command activity" aria-atomic="false">
    {state?.mode === 'mock' && <span className="badge" title="Simulated panes. No commands reach real terminals.">MOCK MODE</span>}
    {(pending.length > 0 || labels.length > 0) && <span className="command-spinner" aria-hidden="true" />}
    {pending.map((entry, index) => <span key={index}>In progress · {entry.label}</span>)}
    {waiting.map((detail, index) => <span key={index} className="command-hold">{detail}</span>)}
    {labels.length > 0 && <span>{labels[0]}</span>}
    {labels.length > 1 && <details><summary>+{labels.length - 1} more</summary>
      {labels.slice(1).map((label, index) => <div key={index}>{label}</div>)}</details>}
    {!pending.length && !waiting.length && !labels.length &&
      <span className="muted">{stale || discoveryStale ? 'Waiting for current host data' : 'Host status current'}</span>}
  </div>;
}
