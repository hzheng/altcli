'use client';
import { CommandButton, useTrackCommand } from './CommandActivity';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import type { SessionRegistration } from '../contracts/api';
import type { Group } from '../contracts/implementation';
import type { ManagedSession, RelayRun, Workspace, WorkspaceAgent, WorkspaceDiscovery, WorkspaceResetResult } from '../contracts/workflow';
import type { ProjectWorktree } from '../contracts/projects';
import type { WorktreeHold } from '../core/worktree-holds';
import { api } from '../client/api';
import { useTildify } from '../client/home';
import { LifecycleResults, WorktreeActions } from './RemoveWorktree';
import type { DirectoryAgent } from '../contracts/launches';
import { DirectoryAgents } from './DirectoryAgents';
import { LaunchAgents } from './LaunchAgents';
import { CreateWorktree } from './CreateWorktree';
import { AddProject } from './DirectoryPicker';
import type { Override } from './Holds';
export const nameOf = (path: string) => path.split('/').filter(Boolean).pop() ?? path;
export const workspaceKey = (w: Workspace) => `${w.socketPath}\0${w.cwd}`;
type WorktreeTab = 'agents' | 'branch';
export type ProjectReveal = { nonce: number; operation?: import('../contracts/attention').SetupOperation } & (
  { projectId: string; worktreeId: string; section: 'group' | 'launch' } |
  { projectId: string; worktreeId: string; launchId: string } | { projectId: string; worktreeId: string; agentId: string } | WorktreeHold['destination']
);
export type ConsoleAgentLink = (tree: ProjectWorktree, target: ManagedSession | { launchId: string }) => ReactNode;
interface Props {
  token: string; disabled: boolean;
  manualSessions: import('../contracts/terminals').ManualSession[];
  launchEnabled?: boolean; tmuxHost: boolean; clientInstanceId: string; terminalEnabled: boolean;
  /** What an acknowledgement clears before a worktree action or launch (controller runs and deliveries on that worktree, manual input),
   * or null when nothing holds it. */
  overrideFor?: (root: string, scope: 'worktree' | 'launch', otherRoot?: string) => Override | null;
  discovery: WorkspaceDiscovery | null; discoveryError: string; onRecheck: () => Promise<void>;
  sessions: SessionRegistration[]; pairs: Group[]; lockedRepositories: string[];
  onSelectWorkspace: (workspace: Workspace) => void;
  consoleLink: ConsoleAgentLink;
  onProfiles: (projectId: string, tree: ProjectWorktree) => void;
  selectedRoot: string | null; onSelectWorktree: (worktree: ProjectWorktree) => void;
  inputEnabled: boolean; runs: RelayRun[];
  /** Something changed on the server: show the notice and refresh. */
  onChanged: () => Promise<void>;
  /** Increases whenever the view changes; confirmations in this section are revoked when it is hidden. */
  viewEpoch?: number;
  /** Reveal the agent or recovery notice. Navigation only. */
  reveal?: ProjectReveal | null;
}
/** Read-only workspace navigation; only explicit name/membership edits persist configuration. */
export function Workspaces(props: Props) {
  const { discovery, discoveryError, onRecheck, selectedRoot, onSelectWorkspace, onSelectWorktree } = props;
  const [adoptionRevision,setAdoptionRevision]=useState(0);
  const [receipts, setReceipts] = useState<Record<string, { projectId?: string; text: string }>>({});
  const [checking, setChecking] = useState(false);
  const [projectId, setProjectId] = useState<string | null>(null);
  const [launchRequest, setLaunchRequest] = useState<{treeId:string; nonce:number}|null>(null);
  const [directoryRoot, setDirectoryRoot] = useState<string | null>(null);
  const [expandedWorktrees, setExpandedWorktrees] = useState<Record<string, boolean>>({});
  const [worktreeTabs, setWorktreeTabs] = useState<Record<string, { tab: WorktreeTab; revision: number }>>({});
  const selectTab = (id: string, tab: WorktreeTab) => setWorktreeTabs(previous => (previous[id]?.tab ?? 'agents') === tab ? previous
    : { ...previous, [id]: { tab, revision: (previous[id]?.revision ?? 0) + 1 } });
  const tilde = useTildify();
  const revealed = props.reveal;
  const [unavailable,setUnavailable] = useState(false);
  useEffect(() => {
    setUnavailable(false);
    if (!revealed) return;
    if ('section' in revealed) {
      const tree = discovery?.projects?.find(p => p.id === revealed.projectId)?.worktrees.find(w => w.id === revealed.worktreeId);
      if (!tree) { setUnavailable(true); return; }
      if (revealed.section === 'launch') setLaunchRequest({ treeId: tree.id, nonce: revealed.nonce });
    }
    setProjectId(revealed.projectId); setDirectoryRoot(null);
    const treeId = revealed.worktreeId;
    if (treeId) {
      setExpandedWorktrees(previous => ({ ...previous, [treeId]: true }));
      selectTab(treeId, 'requestId' in revealed ? 'branch' : 'agents');
    }
    const frame = requestAnimationFrame(() => {
      const entry = 'section' in revealed ? document.getElementById(`worktree-${treeId}`)?.querySelector<HTMLElement>('.workspace-card')
        : revealed.operation && 'requestId' in revealed
        ? [...document.querySelectorAll<HTMLElement>('[data-operation]')].find(e=>e.dataset.operation===revealed.operation && e.id==='operation-'+revealed.requestId)
        : document.getElementById('requestId' in revealed ? `operation-${revealed.requestId}`
        : 'agentId' in revealed ? `project-agent-${revealed.worktreeId}-${revealed.agentId}` : `launch-card-${revealed.launchId}`);
      if ((revealed.operation || 'section' in revealed) && !entry) { setUnavailable(true); return; }
      if ('section' in revealed && revealed.section === 'launch' && entry) return;
      if (entry && !('launchId' in revealed)) entry.focus();
      (entry ?? document.getElementById(`worktree-${revealed.worktreeId}`))?.scrollIntoView({ block: 'nearest' });
    });
    return () => cancelAnimationFrame(frame);
  // Each request is its nonce: rerenders of the same request never reveal again.
  }, [revealed?.nonce]);
  const workspaces = discovery?.workspaces ?? [];
  const projects = discovery?.projects ?? [];
  const project = projects.find((p) => p.id === projectId) ?? projects.find((p) => p.worktrees.some((w) => w.path === selectedRoot)) ?? projects[0];
  // Capture the origin before a request can change the selection or remove its own card.
  const changed = (projectId?: string, path?: string) => async (notice: string) => {
    const key = JSON.stringify([projectId, path]);
    if (notice) setReceipts(previous => ({ ...previous, [key]: { projectId, text: path ? path + ' · ' + notice : notice } }));
    await props.onChanged();
  };
  const roots = new Set(projects.flatMap(p => p.worktrees.map(t => t.path)));
  const byWorktree = new Map<string | null, DirectoryAgent[]>();
  for (const agent of discovery?.directoryAgents ?? []) {
    const root = agent.worktreeRoot ?? agent.directory;
    const key = roots.has(root) ? root : null;
    const group = byWorktree.get(key);
    if (group) group.push(agent); else byWorktree.set(key, [agent]);
  }
  const directoryRoster = (agents: DirectoryAgent[], viewEpoch = props.viewEpoch, onChanged = changed()) => <DirectoryAgents agents={agents}
    token={props.token} enabled={!!props.launchEnabled && props.inputEnabled} disabled={props.disabled}
    manualSessions={props.manualSessions} terminalEnabled={props.terminalEnabled} clientInstanceId={props.clientInstanceId}
    viewEpoch={viewEpoch} onChanged={async notice => { setAdoptionRevision(r => r + 1); await onChanged(notice); }}/>;
  const otherDirectories = byWorktree.get(null);
  return <>
    {Object.entries(receipts).map(([key, receipt]) => (!receipt.projectId || receipt.projectId === project?.id) &&
      <p className="feedback" role="status" key={key}>{tilde(receipt.text)}
        <button className="quiet" aria-label="Dismiss feedback" onClick={() => setReceipts(previous => {
          const next = { ...previous }; delete next[key]; return next;
        })}>×</button></p>)}
    {unavailable && <p role="alert">{revealed && 'section' in revealed ? 'The requested worktree is unavailable.' : 'The requested operation is unavailable.'}</p>}
    <section className="panel workspaces" aria-labelledby="workspaces-heading">
      <div className="section-heading"><div><p className="eyebrow">LOCAL REPOSITORIES</p><h2 id="workspaces-heading">Projects</h2></div>
        <div className="row-tools"><span className="muted">{discovery ? `Checked ${new Date(discovery.discoveredAt).toLocaleTimeString()}` : 'Checking…'}</span>
          <CommandButton type="button" className="quiet" disabled={checking} onClick={() => { setChecking(true); return onRecheck().finally(() => setChecking(false)); }}>Recheck</CommandButton></div></div>
      <p className="muted">Choose a worktree to open its console or manage its agents. Opening a console never starts work.</p>
      <AddProject compact={projects.length > 0} token={props.token} onAdded={onRecheck} />
      {discoveryError && <p className="notice error" role="alert">{tilde(discoveryError)}</p>}
      {discovery?.error && <p className="notice error" role="alert">{tilde(discovery.error)}</p>}
      {discovery && !projects.length && <p>No known Git project. Start a coding CLI in tmux inside a repository, then Recheck.</p>}
      <ul className="workspace-cards" aria-label="Available projects">{projects.map((p) => <li key={p.id} className={p.id === project?.id ? 'selected' : ''}>
        <button type="button" className="workspace-card" aria-pressed={p.id === project?.id} aria-label={`Project ${p.name}`} onClick={() => { setProjectId(p.id); setDirectoryRoot(null); }}>
          <div className="workspace-title"><strong>{p.name}</strong><span className="badge">{p.worktrees.length} WORKTREES</span></div>
          <span className="mono cwd" title={p.commonDir}>{tilde(p.commonDir)}</span>
          <span className="muted">{p.error ? tilde(p.error) : `${workspaces.filter((w) => p.worktrees.some((tree) => tree.path === w.worktree.root)).reduce((n, w) => n + w.agents.filter((a) => a.eligible && !a.external).length, 0)} eligible agents`}</span>
        </button></li>)}</ul>
      {!!discovery?.skipped.length && <details className="skipped"><summary>{discovery.skipped.reduce((n, s) => n + s.panes, 0)} pane(s) not in a discovered workspace</summary>
        <ul>{discovery.skipped.map((s) => <li key={s.cwd}><span className="mono" title={s.cwd}>{tilde(s.cwd)}</span> · {s.panes} pane(s) · {tilde(s.reason)}</li>)}</ul></details>}
    </section>
    {project && <section className="panel workspaces" aria-label={`Project worktrees ${project.name}`}>
      <div className="section-heading worktrees-heading"><div><p className="eyebrow">{project.name}</p><h2>Worktrees</h2></div>
      <CreateWorktree onLaunch={props.launchEnabled ? path => {const tree=project.worktrees.find(t=>t.path===path);if(tree){setDirectoryRoot(path);setExpandedWorktrees(previous=>({...previous,[tree.id]:true}));selectTab(tree.id,'agents');setLaunchRequest({treeId:tree.id,nonce:Date.now()});}} : undefined} key={project.id} project={project} token={props.token} disabled={props.disabled || !props.inputEnabled || !!discoveryError || !!project.error} onChanged={changed(project.id)} viewEpoch={props.viewEpoch} />
      </div>
      <p className="muted">Each worktree has an independent execution lock. Its workspace group uses agents running at the checkout root.</p>
      {project.error && <p className="notice error" role="alert">{tilde(project.error)}</p>}
      <ul className="workspace-cards worktree-cards" aria-label="Available worktrees">{[...project.worktrees].sort((a, b) => Number(b.main) - Number(a.main)).map((tree) => {
        // Discovery offers only a worktree's root directory, so one tmux server yields at most one workspace per worktree.
        const workspace = workspaces.find((w) => w.worktree.root === tree.path); const agents = workspace?.agents ?? [];
        const onChanged = changed(project.id, tree.path);
        const directoryAgents = byWorktree.get(tree.path) ?? [];
        const externalCount = directoryAgents.filter(a => !a.managementId).length;
        const run = props.runs.find((r) => r.repository === tree.path && ['running', 'waiting', 'paused'].includes(r.status));
        // Hard blocks make a click pointless; everything else is left to the server's preview, whose exact refusal is shown on click.
        const hardReason = !props.inputEnabled ? 'The host is read-only. Enable input before changing worktrees.'
          : props.disabled ? 'Another request is in progress. Wait for it to finish.'
          : discoveryError || discovery?.error || tree.error || project.error || '';
        // A controller run or unresolved delivery on this worktree is not a blocker: the actions' acknowledgement lists and ends it.
        const detachedReason = !tree.branch ? 'The task worktree has detached HEAD. Check out its task branch, then Recheck.' : '';
        const squashReason = hardReason || detachedReason;
        const occupied = agents.length ? `${agents.map((a) => a.label).join(', ')} ${agents.length === 1 ? 'is' : 'are'} still in this worktree; the server refuses removal while a pane is inside it. Finish branch closes sessions AltCLI launched; close or move other panes yourself, then Recheck.` : '';
        const selected = (directoryRoot ?? selectedRoot) === tree.path;
        const name = !tree.main && tree.branch ? tree.branch : nameOf(tree.path);
        const title = tree.branch ?? `${name} · detached HEAD`;
        // An unresolved squash of this task branch is shown and inspected in this card, which starts open until toggled.
        const squash = project.integrations?.find((op) => op.input.worktree.root === tree.path && ['applying', 'uncertain'].includes(op.status));
        const expanded = expandedWorktrees[tree.id] ?? !!squash;
        const tab = worktreeTabs[tree.id]?.tab ?? 'agents';
        const viewEpoch = adoptionRevision + (props.viewEpoch ?? 0) + (worktreeTabs[tree.id]?.revision ?? 0);
        const setExpanded = (next: boolean) => setExpandedWorktrees(previous => previous[tree.id] === next ? previous : { ...previous, [tree.id]: next });
        return <WorktreeCard key={tree.id} domId={`worktree-${tree.id}`} name={name} selected={selected} expanded={expanded} onToggle={setExpanded}
          tab={tab} onTab={next => selectTab(tree.id, next)}
          title={<span className="workspace-title"><strong><span aria-hidden="true">{expanded ? '▾' : '▸'} </span>{tree.main ? `Main checkout · ${title}` : title}</strong><span className="badge">{agents.filter((a) => a.eligible && !a.external).length} AGENTS</span>{externalCount > 0 && <span className="badge">{externalCount} EXTERNAL</span>}</span>}
          metadata={<>
          <span className="mono cwd" title={tree.path}>{tilde(tree.path)}</span>
          {(tree.error || run || (!agents.length && !directoryAgents.length)) && <span className="muted">{tree.error ? tilde(tree.error) : (run ? `${run.discussion ? 'Discuss' : run.implementation ? 'Implementation' : run.planning && !run.stage ? 'Plan' : run.standalone ? 'Send' : 'Stage relay'} · ${run.status}` : 'No agents · start coding CLIs here, then Recheck')}</span>}
          {squash && <span>Squash into {squash.input.targetRef.replace('refs/heads/', '')} {squash.status}</span>}
          </>}
          results={squash && <LifecycleResults project={project} tree={tree} token={props.token} onChanged={onChanged} viewEpoch={viewEpoch} />}
          openConsole={<button type="button" className="quiet" aria-pressed={selected} aria-label={`Open ${name}`} onClick={() => {
            setDirectoryRoot(tree.path);
            if (workspace) onSelectWorkspace(workspace); else onSelectWorktree(tree);
          }}>Open console</button>}
          agents={<section className="workspace-detail" aria-label={`Workspace ${nameOf(workspace?.cwd ?? tree.path)}`}>
            <LaunchAgents onProfiles={() => props.onProfiles(project.id, tree)} reveal={expanded && tab === 'agents' && revealed?.worktreeId === tree.id && 'launchId' in revealed ? revealed : undefined} consoleLink={props.consoleLink} requested={launchRequest?.treeId === tree.id ? launchRequest.nonce : 0} token={props.token} projectId={project.id} tree={tree} workspace={workspace} sessions={props.sessions} enabled={props.launchEnabled === true && props.inputEnabled} inputEnabled={props.inputEnabled} override={props.overrideFor?.(tree.path, 'launch') ?? null} onChanged={onChanged} viewEpoch={viewEpoch} busy={props.disabled}>
              {rowActions => <WorkspaceDetail workspace={workspace} tree={tree} {...props} onChanged={onChanged} rowActions={rowActions}/>}
            </LaunchAgents>
            {props.tmuxHost && expanded && tab === 'agents' && directoryAgents.length > 0 && directoryRoster(directoryAgents, viewEpoch, onChanged)}
          </section>}
          branch={tree.main ? <p className="muted">This is the main checkout. Manage and integrate task branches from their worktrees.</p> : <WorktreeActions project={project} tree={tree} token={props.token}
          disabled={!!squashReason} disabledReason={squashReason} deletionReason={hardReason} deletionHint={detachedReason || occupied} override={props.overrideFor?.(tree.path, 'worktree') ?? null} integrationOverride={(target) => props.overrideFor?.(tree.path, 'worktree', target) ?? null}
          onChanged={onChanged} viewEpoch={viewEpoch} />} />;
      })}</ul>
      <LifecycleResults project={project} token={props.token} onChanged={changed(project.id)} viewEpoch={props.viewEpoch} />
    </section>}
    {props.tmuxHost && otherDirectories && <section className="panel" aria-label="Other directories">
      <h2>Other directories</h2>{directoryRoster(otherDirectories)}
    </section>}
  </>;
}
/** Panels stay mounted so drafts and uncertain requests survive tab changes. */
function WorktreeCard({ domId, name, selected, expanded, onToggle, title, metadata, results, tab, onTab, openConsole, agents, branch }: {
  domId: string;
  name: string; selected: boolean; expanded: boolean; onToggle: (open: boolean) => void;
  title: ReactNode; metadata: ReactNode; tab: WorktreeTab; onTab: (tab: WorktreeTab) => void;
  /** Unresolved operations of this worktree, shown above both tabs. */
  results?: ReactNode;
  openConsole: ReactNode; agents: ReactNode; branch: ReactNode;
}) {
  const id = useId();
  return <li id={domId} className={selected ? 'selected' : ''}><details open={expanded} onToggle={event => onToggle(event.currentTarget.open)}>
    <summary className="workspace-card" aria-label={`Worktree ${name}`}>
      {title}{metadata}
    </summary>
    {results && <div className="worktree-results">{results}</div>}
    <div className="worktree-tab-bar">
      <div role="tablist" aria-label={`Worktree ${name} sections`}>
        {(['agents', 'branch'] as const).map(value => <button key={value} type="button" role="tab" id={`${id}-${value}-tab`}
          aria-selected={tab === value} aria-controls={`${id}-${value}-panel`} tabIndex={tab === value ? 0 : -1}
          onClick={() => onTab(value)} onKeyDown={event => {
            if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
            event.preventDefault();
            const next = event.key === 'Home' ? 'agents' : event.key === 'End' ? 'branch' : value === 'agents' ? 'branch' : 'agents';
            onTab(next); document.getElementById(`${id}-${next}-tab`)?.focus();
          }}>{value === 'agents' ? 'Agents' : 'Branch'}</button>)}
      </div>
      {expanded && openConsole}
    </div>
    <div className="worktree-tab-panel" role="tabpanel" id={`${id}-agents-panel`} aria-labelledby={`${id}-agents-tab`} hidden={tab !== 'agents'}>{agents}</div>
    <div className="worktree-tab-panel" role="tabpanel" id={`${id}-branch-panel`} aria-labelledby={`${id}-branch-tab`} hidden={tab !== 'branch'}>{branch}</div>
  </details>{!expanded && openConsole}</li>;
}
/** Agents and groups of one workspace. Keyed by workspace so form drafts never carry over to another card. */
function WorkspaceDetail({ workspace, tree, rowActions, consoleLink, token, disabled, sessions, pairs, lockedRepositories, onChanged }: Omit<Props, 'onChanged'> & { onChanged: (notice: string) => Promise<void>; workspace?: Workspace; tree: ProjectWorktree; rowActions: (agent: WorkspaceAgent) => ReactNode }) {
  const track = useTrackCommand();
  const [resetting, setResetting] = useState(false);
  const [savingName, setSavingName] = useState<string | null>(null);
  const [pendingMembers, setPendingMembers] = useState<{ id: string; members: string[] } | null>(null);
  const [busy, setBusy] = useState(false); const [error, setError] = useState('');
  const root = tree.path; const cwd = workspace?.cwd ?? root;
  const locked = disabled || busy || lockedRepositories.includes(root);
  const groups = pairs.filter((p) => p.repository === root && (!p.cwd || p.cwd === cwd));
  const group = groups[0];
  // Reset covers the whole checkout, including agents named from another directory of it.
  const named = sessions.filter((s) => s.repository === root);
  const labelOf = (id: string) => sessions.find((s) => s.id === id)?.label ?? id;
  const selected = pendingMembers?.members ?? group?.members ?? [];
  const agentRows = (workspace?.agents ?? []).flatMap(agent => {
    const liveCodingCli = !agent.dead && !agent.external && (agent.kind === 'codex' || agent.kind === 'claude');
    const actions = agent.dead || liveCodingCli ? rowActions(agent) : null;
    return liveCodingCli || actions ? [{ agent, actions }] : [];
  });
  async function act(work: () => Promise<string>) {
    if (busy) return; setBusy(true); setError('');
    try { await onChanged(await work()); } catch (caught) { setError(caught instanceof Error ? caught.message : 'Request failed.'); } finally { setBusy(false); }
  }
  const saveSelection = (id: string, members: string[]) => {
    setPendingMembers({ id, members });
    return act(async () => {
      await api<Group>(token, `groups/${encodeURIComponent(group!.id)}`, { method: 'PATCH', body: { members, expectedRevision: group!.revision,
        registrations: Object.fromEntries(members.map((id) => [id, (sessions.find((session) => session.id === id) as ManagedSession).registrationId])) } });
      return 'Workspace group updated. Nothing was sent.';
    }).finally(() => setPendingMembers(null));
  };
  const rename = (session: ManagedSession, label: string) => {
    setSavingName(session.id);
    return track('Saving agent name', act(async () => {
      await api(token, `sessions/${encodeURIComponent(session.id)}`, { method: 'PATCH', body: { label, expectedLabel: session.label, expectedRegistrationId: session.registrationId } });
      return `Renamed "${session.label}" to "${label.trim()}".`;
    })).finally(() => setSavingName(null));
  };
  const reset = () => act(async () => {
    const result = await api<WorkspaceResetResult>(token, 'workspaces/reset', { body: { repository: root, confirmReady: true } });
    setResetting(false);
    return `Reset ${nameOf(cwd)}: cleared ${result.sessions.length} saved name(s) and ${result.groups.length} group setting(s). Live agents are rediscovered; history is kept.`;
  });
  // Every worktree card carries its own editor, whether or not Console currently shows that worktree.
  return workspace && <>
    {lockedRepositories.includes(root) && <p className="notice">A run or setup operation owns this worktree. Reconcile it before changing agents or groups.</p>}
    <h3>Workspace group</h3>
    <p className="muted">{selected.length === 1 ? 'Solo · 1 agent' : selected.length === 2 ? 'Pair · 2 agents' : `Group · ${selected.length} agents`}. Membership changes save immediately. Excluded agents must remain settled.</p>
    <p aria-label="Workspace group members">{selected.length ? selected.map(labelOf).join(' ⇄ ') : 'Select at least one agent before starting.'}</p>
    {agentRows.length ? <><div className="table-scroll"><table className="member-table"><thead><tr><th>In group</th><th>Name</th><th>Process</th><th>Pane</th><th>Eligibility</th></tr></thead>
      <tbody>{agentRows.map(({ agent: a, actions }) => {
        const session = a.session ?? sessions.find((candidate) => candidate.id === a.registeredAs) as ManagedSession | undefined;
        const savingMember = !!session && pendingMembers?.id === session.id;
        const renaming = savingName === session?.id;
        const agent = `${a.kind === 'codex' ? 'Codex' : a.kind === 'claude' ? 'Claude' : a.command} ${a.identity.paneId}`;
        return <tr key={a.identity.paneId} id={a.session && `project-agent-${tree.id}-${a.session.id}`} tabIndex={a.session ? -1 : undefined}><td data-field="In group"><label className="agent-choice"><input type="checkbox" aria-label={`Include ${a.label}`} aria-busy={savingMember || undefined} checked={!!session && selected.includes(session.id)}
          disabled={locked || !a.eligible || !session || !group} onChange={(event) => void track('Saving workspace group', saveSelection(session!.id, event.target.checked ? [...selected, session!.id] : selected.filter((id) => id !== session!.id)))} />{agent}</label>{savingMember && <small>Saving…</small>}
          {a.session && consoleLink(tree, a.session)}</td>
        <td data-field="Name">{session ? <AgentName key={`${session.id}:${session.registrationId}:${session.label}`} session={session} agent={agent} disabled={locked || !a.eligible} saving={renaming} onSave={rename} /> : a.label}{renaming && <small><span className="command-spinner" aria-hidden="true" /> Saving…</small>}</td>
        <td data-field="Process" className="mono">{a.command}</td><td data-field="Pane" className="mono muted">{a.location} · {a.identity.paneId}</td>
        <td data-field="Eligibility">{a.eligible ? <span className="badge">{a.kind}</span> : <span className="muted">{a.reason}</span>}{actions}</td>
        </tr>;
      })}</tbody></table></div>
    <p className="fine">Press Enter or leave the field to save a name. Escape cancels. For agents launched by AltCLI, Agent status also offers to rename the tmux session to match.</p></> : <p className="muted">No managed coding agents in this checkout.</p>}
    {error && <p className="notice error" role="alert">{error}</p>}
    {resetting ? <div className="notice">Reset saved names and group selection on this checkout? Live agents will appear with their default names. Running CLIs and command history are not touched.
      <CommandButton type="button" className="danger" disabled={locked} aria-label={`Confirm reset ${nameOf(cwd)}`} onClick={() => reset()}>Reset</CommandButton><button type="button" onClick={() => setResetting(false)}>Keep</button></div>
      : <button type="button" className="quiet" disabled={locked || !named.length} aria-label={`Reset ${nameOf(cwd)}`} onClick={() => setResetting(true)}>Reset…</button>}
    </>;
}
function AgentName({ session, agent, disabled, saving, onSave }: { session: ManagedSession; agent: string; disabled: boolean; saving: boolean; onSave: (session: ManagedSession, label: string) => Promise<void> }) {
  const [name, setName] = useState(session.label); const cancel = useRef(false);
  return <input className="agent-name" aria-label={`Name for ${agent}`} aria-busy={saving || undefined} value={name} maxLength={40} disabled={disabled}
    onChange={(event) => setName(event.target.value)} onBlur={() => { if (cancel.current) { cancel.current = false; return; } if (name.trim() !== session.label) void onSave(session, name); }}
    onKeyDown={(event) => { if (event.key === 'Enter' || event.key === 'Escape') { event.preventDefault(); if (event.key === 'Escape') { cancel.current = true; setName(session.label); } event.currentTarget.blur(); } }} />;
}
