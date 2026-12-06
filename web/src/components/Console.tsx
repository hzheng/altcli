'use client';
import { BlockedHandoff } from './BlockedHandoff';
import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import type { CommandRecord, HostConfig, SessionRegistration } from '../contracts/api';
import type { HistoryExport, ManagedSession, RelayRun, Workspace, WorkspaceDiscovery, WorkspaceResetResult, WorkflowState } from '../contracts/workflow';
import type { CollaborationPreferences, PhasePreferences, ProjectWorktree } from '../contracts/projects';
import { TERMINAL_LIMITS } from '../contracts/terminals';
import { api, HttpError } from '../client/api';
import { revokePreviews } from '../client/attachments';
import { abortUploads } from './AttachmentTray';
import { MemoryContext, useRemembered, type PageMemory } from '../client/memory';
import { HomeContext, tildify } from '../client/home';
import { nameOf, workspaceKey, Workspaces } from './Workspaces';
import { HandoffProgress, RunPolicy } from './Implementation';
import { PlanningProgress } from './PlanningProgress';
import { PaneActions } from './PaneActions';
import { ClearContext } from './ClearContext';
import { LaunchProfiles } from './LaunchProfiles';
import { GlobalAISettings } from './GlobalAISettings';
import { GlobalAI, type HelperSection } from './GlobalAI';
import { BackgroundAssistant } from './BackgroundAssistant';
import type { AttentionDestination } from '../contracts/attention';
import { NativeTerminal, type NativeTerminalHandle } from './NativeTerminal';
import { keyboardOwnerOf } from './KeyboardSelector';
import { Acknowledgement, clearHolds, holdConsequences, holdKey, overrideKey, TakeControlHere, type Holds, type Override } from './Holds';
import { HelpTip, StatusIcon } from './Hint';
import { PlanSetup } from './PlanSetup';
import { CheckpointControls, InteractionComposer } from './InteractionControls';
import { DEFAULT_PREFERENCES, RunSettingsEditor, RunSettingsRow, useRunSettings, type Phase, type SaveResult } from './RunSettings';
import { runStatus } from '../core/run-status';
import { MANUAL_ACKNOWLEDGEMENT, TakeControl } from './ControlAccess';
import { controlItems } from '../core/control-items';
import { worktreeHolds } from '../core/worktree-holds';
const LAYOUT = 'altcli.paneLayout';
const CONTROL_PLACEMENT = 'altcli.controlPlacement';
const WORKSPACE = 'altcli.workspace';
/** Off by default: with the preference on, the token is kept in this browser so reopening the page unlocks without typing it. */
const STAY_UNLOCKED = 'altcli.stayUnlocked';
const SAVED_TOKEN = 'altcli.token';
const timeOf = (iso: string) => new Date(iso).toLocaleTimeString();
type Tab = 'console' | 'workspaces' | 'agents' | 'settings';
/** Agents holds three kinds, each with its own profiles: workspace agents, the one global Helper and the one global Background assistant. */
export type AgentKind = 'workspace' | 'helper' | 'background';
const AGENT_KINDS: [AgentKind, string][] = [['workspace', 'Workspace agents'], ['helper', 'Helper'], ['background', 'Background assistant']];
type WorkspaceSection = 'inventory' | 'profiles';
const WORKSPACE_SECTIONS: [WorkspaceSection, string][] = [['inventory', 'Inventory'], ['profiles', 'Profiles']];
const HELPER_SECTIONS: [HelperSection, string][] = [['chat', 'Chat'], ['session', 'Session'], ['profiles', 'Profiles'], ['evidence', 'Evidence'], ['guide', 'Guide']];
type BackgroundSection = 'attention' | 'activity' | 'log' | 'profiles' | 'settings';
const BACKGROUND_SECTIONS: [BackgroundSection, string][] = [['attention', 'Attention'], ['activity', 'Activity'], ['log', 'Log'], ['profiles', 'Profiles'], ['settings', 'Settings']];
/** The selected workspace card and the checkout it belongs to; the console shows the agents registered on that checkout. */
interface WorkspaceChoice { key: string; root: string; projectId?: string }
/** What one Take control confirmation clears, with the identities its requests are checked against. */
interface TakePlan { request: string | null; runs: { id: string; commandId: string; status: string; label: string }[]; delivery: string | null; manual: { id: string; revision: number }[] }
interface AgentStatus { badge: 'ready' | 'working' | 'sending' | 'waiting' | 'attention' | 'unknown' | 'idle' | 'interrupted'; detail: string; when: string | null }
/** Native activity stays visible; an inactive peer may wait on another participant's current relay turn. */
function statusOf(agent: SessionRegistration, run: RelayRun | undefined, state: WorkflowState): AgentStatus {
  const controller = controllerStatusOf(agent, run, state);
  const activity = state.activities?.find((a) => a.agentId === agent.id);
  if (activity && activity.state !== 'unknown') {
    const waitingOnPeer = run?.status === 'running' && state.executions.some((execution) =>
      execution.runId === run.id && execution.commandId === run.currentCommandId && execution.agentId !== agent.id &&
      ['planned', 'dispatching', 'delivered'].includes(execution.status));
    if (controller.badge === 'waiting' && waitingOnPeer && (activity.state === 'idle' || activity.state === 'ready')) {
      return { ...controller, detail: `${controller.detail} ${activity.detail}` };
    }
    // A settled terminal does not show that its relay is paused; a working one keeps its native state, since pause does not interrupt it.
    if (run?.status === 'paused' && run.participants.some((p) => p.id === agent.id) && (activity.state === 'idle' || activity.state === 'ready')) {
      return { ...controller, detail: `${controller.detail} ${activity.detail}` };
    }
    const ownership = run?.participants.some((p) => p.id === agent.id) && ['running', 'paused', 'waiting'].includes(run.status)
      ? `The controller is ${run.status === 'paused' ? 'paused but still holds' : run.status === 'waiting' ? 'waiting for you and still holds' : 'driving'} this agent's turns.${run.status === 'paused' ? ' Pause does not interrupt the worker.' : ''}` : 'Not driven by the controller.';
    return { badge: activity.state, detail: `${activity.detail} ${ownership}`, when: activity.updatedAt };
  }
  if (controller.badge === 'unknown' && activity?.state === 'unknown' && state.instances.find((i) => i.agentId === agent.id)?.status === 'current') {
    return { ...controller, detail: `A backend restart can clear activity evidence. Inspect this terminal before using Reset status. ${controller.detail}` };
  }
  return controller;
}
/** Agent-written text may already end its sentence; never add a second period. */
const sentence = (text: string) => /[.!?]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`;
function controllerStatusOf(agent: SessionRegistration, run: RelayRun | undefined, state: WorkflowState): AgentStatus {
  if (state.instances.find((i) => i.agentId === agent.id)?.status === 'replaced') {
    return { badge: 'attention', detail: 'The CLI process changed. Inspect and reconcile any owned run. Once ownership is released, a supported CLI in the same pane and directory is rediscovered automatically. See recovery below if its identity still cannot be refreshed.', when: null };
  }
  const active = run && ['running','waiting','paused'].includes(run.status) && run.participants.some((p) => p.id === agent.id);
  if (active && run.status === 'waiting') return { badge: 'waiting', detail: run.planning && !run.implementation ? run.reason : 'Publication validated. Waiting for a deliberate Next turn.', when: run.updatedAt };
  const execution = state.executions.find((e) => e.agentId === agent.id);
  const command = state.commands.find((c) => c.id === execution?.commandId);
  if (active && execution) {
    const task = execution.input.kind === 'relay' ? 'a review of the partner\'s work' : `"${execution.input.text}"`;
    if (execution.status === 'interrupted') return { badge: 'interrupted', detail: run.reason, when: run.updatedAt };
    if (run.status === 'paused') return { badge: 'attention', detail: `Controller paused; the worker was not interrupted. Assigned task: ${task}. ${run.reason}`, when: run.updatedAt };
    if (execution.status === 'delivered') return { badge: 'waiting', detail: `Delivered ${task}; waiting for CLI lifecycle evidence of activity.`, when: command?.createdAt ?? null };
    if (execution.status === 'uncertain') return { badge: 'attention', detail: 'Delivery uncertain; inspect the terminal before doing anything else.', when: run.updatedAt };
    return { badge: 'sending', detail: `Being sent ${task}`, when: null };
  }
  if (active) {
    if (run.status === 'paused') return { badge: 'attention', detail: `Controller paused; nothing is being sent to this agent. ${run.reason}`, when: run.updatedAt };
    const current = state.executions.find((e) => e.commandId === run.currentCommandId);
    const busy = run.participants.find((p) => p.id === current?.agentId);
    if (run.planning && !run.implementation) return { badge: 'waiting', detail: `Plan: ${busy?.label ?? 'another planner'} has the only active document grant.`, when: run.updatedAt };
    // A plain Send never routes to the partner; that says nothing about its activity outside this run.
    if (current?.input.kind === 'instruction' && current.input.handoff !== true) return { badge: 'unknown', detail: `Not part of this turn; ${busy?.label ?? 'the partner'} is on a plain Send. No current lifecycle evidence for this agent.`, when: null };
    return { badge: 'waiting', detail: `Waiting for ${busy?.label ?? 'the partner'} to finish`, when: null };
  }
  if (run?.status === 'stopped' && run.participants.some((p) => p.id === agent.id)) return { badge: 'unknown', detail: 'You took control back from the controller. This agent may still be working; taking over does not stop it. Inspect its terminal for current activity.', when: run.updatedAt };
  const report = run?.implementation?.latestPublication;
  if (report?.entry.agentId === agent.id && run!.updatedAt >= agent.registeredAt) return { badge: 'unknown', detail: `Last ${report.entry.decision ?? 'proposal'}: ${sentence(report.entry.summary)} Current agent activity is unknown.`, when: run!.updatedAt };
  // A turn recorded before this registration belongs to an earlier CLI instance and says nothing about this one.
  const last = state.turns.find((t) => t.agentId === agent.id && t.receivedAt >= agent.registeredAt);
  if (!last) return { badge: 'unknown', detail: 'No current lifecycle evidence. Agent activity is unknown; inspect the terminal before sending.', when: null };
  const result = last.outcome ? `${last.outcome}${last.reason ? ` — ${last.reason}` : ''}` : 'finished; no RELAY-OUTCOME line';
  return { badge: 'unknown', detail: `Last recorded turn: ${sentence(result)} Current agent activity is unknown.`, when: last.receivedAt };
}
/** Every unknown badge is about the agent's activity, so it says so. */
const badgeText = (badge: AgentStatus['badge']) => badge === 'unknown' ? 'activity unknown' : badge;
const Icon = ({ badge }: { badge: AgentStatus['badge'] }) => <span className={`state-icon ${badge}`} title={badgeText(badge)} aria-hidden="true" />;
function ActivitySummary({ status, canReset }: { status: AgentStatus; canReset: boolean }) {
  const hint = canReset && 'Reset status in Control access.';
  return <>
    {status.badge === 'unknown'
      ? <details className="status-why" onClick={event => event.stopPropagation()}>
          <summary><span className="state">{badgeText(status.badge)}</span></summary>
          <span className="pane-detail">{status.detail}{hint && ` ${hint}`}</span>
        </details>
      : <><span className="state">{status.badge}</span><span className="pane-detail" title={status.detail}>{status.detail}</span>
          {hint && <span className="muted">{hint}</span>}</>}
    {status.when && <span className="mono muted">{timeOf(status.when)}</span>}
  </>;
}
/** Follows new output while the reader is at the bottom; a reader who scrolled up keeps their place. A hidden pane (Focus, the narrow
 * layout or a hidden section) has no layout, so polling never overwrites its saved place; it is restored when the pane is shown again. */
function Output({ text, label, memoryKey }: { text: string; label: string; memoryKey: string }) {
  const memory = useContext(MemoryContext);
  const ref = useRef<HTMLPreElement>(null);
  const place = useRef((memory.get(memoryKey) as { top: number; stick: boolean } | undefined) ?? { top: 0, stick: true });
  const restore = useCallback(() => { const el = ref.current; if (!el || !el.clientHeight) return; el.scrollTop = place.current.stick ? el.scrollHeight : place.current.top; }, []);
  useEffect(restore, [text, restore]);
  useEffect(() => {
    const el = ref.current; if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(restore); observer.observe(el); return () => observer.disconnect();
  }, [restore]);
  return <pre ref={ref} tabIndex={0} aria-label={label} onScroll={(e) => { const el = e.currentTarget; if (!el.clientHeight) return;
    place.current = { top: el.scrollTop, stick: el.scrollHeight - el.scrollTop - el.clientHeight < 8 }; memory.set(memoryKey, place.current); }}>{text}</pre>;
}
/** A view and command client. There is intentionally no effect that sends another turn. */
/** `initialTab` opens a section directly; /global-ai opens Agents on Helper (`initialKind`). Otherwise Console or Projects is chosen
 * from the registered agents. */
export function Console({ initialTab, initialKind }: { initialTab?: Tab; initialKind?: AgentKind } = {}) {
  // Page memory for drafts and choices. Lock replaces it: hooks that stay mounted above the unlock form must not keep old values.
  const [memory, setMemory] = useState<PageMemory>(() => new Map());
  const [clientInstanceId] = useState(() => crypto.randomUUID());
  const [token, setToken] = useState(''); const [draftToken, setDraftToken] = useState('');
  const [stayUnlocked, setStayUnlocked] = useState(false);
  const [state, setState] = useState<WorkflowState | null>(null);
  const [discovery, setDiscovery] = useState<WorkspaceDiscovery | null>(null); const [discoveryError, setDiscoveryError] = useState('');
  const [tab, setTab] = useState<Tab | null>(null); const [workspace, setWorkspace] = useState<WorkspaceChoice | null>(null);
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false); const [checking, setChecking] = useState(false);
  const [message, setMessage] = useState(''); const [error, setError] = useState(''); const [updated, setUpdated] = useState(0);
  const [clock, setClock] = useState(Date.now()); const [unknownRequest, setUnknownRequest] = useState<string | null>(null);
  const [resetFor, setResetFor] = useState<string | null>(null);
  const [layout, setLayout] = useState<'parallel' | 'focus'>('parallel');
  // Alternate placements of the one control pane: beside the stage on wide screens, or a drawer on phones. Never a second composer.
  const [controlPlacement, setControlPlacement] = useState<'below' | 'side'>('below');
  const [controlDrawer, setControlDrawer] = useState(false);
  const controlPane = useRef<HTMLElement>(null); const drawerToggle = useRef<HTMLButtonElement>(null);
  // The one Control access panel and its entry: a reference for why something is held. Readiness is checked next to each action.
  const accessPanel = useRef<HTMLElement>(null); const accessEntry = useRef<HTMLButtonElement>(null); const stage = useRef<HTMLDivElement>(null);
  const terminals = useRef(new Map<string, NativeTerminalHandle>());
  // One readiness slot for the whole console: the exact displayed state a confirmation was given for, so at most one card is ready.
  const [consent, setConsent] = useState('');
  const [recheckRevision, setRecheckRevision] = useState(0); const [viewEpoch, setViewEpoch] = useState(0);
  const [historyOrder, setHistoryOrder] = useState<'desc' | 'asc'>('desc');
  // The host's effective configuration, read once per unlock for the Settings tab.
  const [config, setConfig] = useState<HostConfig | null>(null); const [configError, setConfigError] = useState('');
  const submission = useRef(false); const generation = useRef(0); const readNumber = useRef(0); const discoveryRead = useRef(0);
  const scrolls = useRef<Partial<Record<Tab, number>>>({});
  useEffect(() => { try { if (localStorage.getItem(LAYOUT) === 'focus') setLayout('focus'); if (localStorage.getItem(CONTROL_PLACEMENT) === 'side') setControlPlacement('side');
    // A remembered token unlocks on load; the server still checks it on every request, and a refused one is forgotten.
    if (localStorage.getItem(STAY_UNLOCKED) === 'true') { setStayUnlocked(true); const saved = localStorage.getItem(SAVED_TOKEN); if (saved && /^[0-9a-f]{64}$/i.test(saved)) setToken(saved); }
    // Remembered selections initialize the view only; the server validates every group at start.
    const saved = JSON.parse(localStorage.getItem(WORKSPACE) ?? 'null') as Partial<WorkspaceChoice> | null;
    if (typeof saved?.key === 'string' && typeof saved.root === 'string') setWorkspace({ key: saved.key, root: saved.root,
      ...(typeof saved.projectId === 'string' ? { projectId: saved.projectId } : {}) }); } catch { /* preference only */ } }, []);
  useEffect(() => { const timer = setInterval(() => setClock(Date.now()), 1000); return () => clearInterval(timer); }, []);
  const refresh = useCallback(async (signal?: AbortSignal) => {
    const read = ++readNumber.current; const version = generation.current;
    try { const next = await api<WorkflowState>(token, 'state', { signal });
      if (version === generation.current && read === readNumber.current) { setState(next); setUpdated(Date.now()); setError(''); }
    } catch (caught) { if (!signal?.aborted && version === generation.current && read === readNumber.current) {
      setError(caught instanceof Error ? caught.message : 'Connection failed.');
      // A token the host refuses must not keep unlocking this device.
      if (caught instanceof HttpError && caught.status === 401) { try { localStorage.removeItem(SAVED_TOKEN); } catch { /* preference only */ } }
    } }
  }, [token]);
  const recheck = useCallback(async (signal?: AbortSignal) => {
    const read = ++discoveryRead.current; const version = generation.current;
    try { const next = await api<WorkspaceDiscovery>(token, 'workspaces', { signal });
      if (version === generation.current && read === discoveryRead.current) { setDiscovery(next); setDiscoveryError(''); }
    } catch (caught) { if (!signal?.aborted && version === generation.current && read === discoveryRead.current) setDiscoveryError(caught instanceof Error ? caught.message : 'Discovery failed.'); }
  }, [token]);
  useEffect(() => {
    if (!token) return;
    const abort = new AbortController(); let timer: ReturnType<typeof setTimeout>;
    const poll = async () => { await refresh(abort.signal); if (!abort.signal.aborted) timer = setTimeout(poll, 2000); };
    void poll(); return () => { abort.abort(); clearTimeout(timer); };
  }, [token, refresh]);
  useEffect(() => {
    if (!token) return;
    const abort = new AbortController(); let timer: ReturnType<typeof setTimeout>;
    const poll = async () => { await recheck(abort.signal); if (!abort.signal.aborted) timer = setTimeout(poll, 5000); };
    void poll(); return () => { abort.abort(); clearTimeout(timer); };
  }, [token, recheck]);
  useEffect(() => {
    if (!token) return;
    const version = generation.current; const abort = new AbortController();
    api<HostConfig>(token, 'config', { signal: abort.signal }).then((next) => { if (version === generation.current) { setConfig(next); setConfigError(''); } })
      .catch((caught) => { if (!abort.signal.aborted && version === generation.current) setConfigError(caught instanceof Error ? caught.message : 'Could not read the host configuration.'); });
    return () => abort.abort();
  }, [token]);
  // First view: the console when agents are already named, otherwise setup. Later switches are the user's.
  useEffect(() => { if (state && tab === null) setTab(initialTab ?? (state.sessions.length ? 'console' : 'workspaces')); }, [state, tab, initialTab]);
  // Agents opens on the kind chosen earlier on this page; each kind keeps its own section. Helper opens on Chat.
  const [agentKind, setAgentKind] = useRemembered<AgentKind>('agentKind', initialKind ?? 'workspace', memory);
  const [workspaceSection, setWorkspaceSection] = useRemembered<WorkspaceSection>('workspaceAgentsSection', 'inventory', memory);
  const [helperSection, setHelperSection] = useRemembered<HelperSection>('helperSection', 'chat', memory);
  const [backgroundSection, setBackgroundSection] = useRemembered<BackgroundSection>('backgroundSection', 'attention', memory);
  // Helper's conversation mounts on the first visit to one of its sections and then stays mounted, so its terminal and typing survive
  // switching tabs and kinds.
  const [globalOpened, setGlobalOpened] = useState(false);
  useEffect(() => { if (tab === 'agents' && agentKind === 'helper' && helperSection !== 'guide') setGlobalOpened(true); }, [tab, agentKind, helperSection]);
  // A launch item opens its worktree's card in Projects; the nonce lets the same card be revealed again.
  const [reveal, setReveal] = useState<{ projectId: string; worktreeId: string; nonce: number } | null>(null);
  // Both sections stay mounted; each keeps its own page scroll across switches.
  useEffect(() => { if (tab) window.scrollTo(0, scrolls.current[tab] ?? 0); }, [tab]);
  const showTab = (next: Tab) => { if (tab) scrolls.current[tab] = window.scrollY; setTab(next); };
  const sessions = state?.sessions ?? [];
  // Recovery remains reachable when the last agent disappears and no workspace was explicitly selected.
  const project = workspace?.root ?? sessions[0]?.repository ?? state?.manualSessions?.find(m => m.scope)?.scope?.root;
  const projectSessions = sessions.filter((s) => s.repository === project);
  const card = discovery?.workspaces.find((w) => workspace ? workspaceKey(w) === workspace.key : w.worktree.root === project);
  // Older preferences have only a path, which may already have been discarded. The retained operation still identifies its project.
  const previousProjects = discovery?.projects?.filter(p => [...(p.removals ?? []), ...(p.discards ?? [])].some(op => op.input.worktree.root === project)) ?? [];
  const selectedProject = workspace?.projectId ? discovery?.projects?.find(p => p.id === workspace.projectId)
    : discovery?.projects?.find(p => p.worktrees.some(w => w.path === project)) ?? (previousProjects.length === 1 ? previousProjects[0] : undefined);
  const selectedProjectId = selectedProject?.id;
  useEffect(() => {
    if (!workspace || workspace.projectId || !selectedProjectId) return;
    const choice = { ...workspace, projectId: selectedProjectId };
    setWorkspace(choice); try { localStorage.setItem(WORKSPACE, JSON.stringify(choice)); } catch { /* preference only */ }
  }, [workspace, selectedProjectId]);
  const selectedTree = selectedProject?.worktrees.find((w) => w.path === project);
  const missingTree = !!selectedProject && !selectedProject.error && !selectedTree && !discoveryError && !discovery?.error;
  // One worktree selector: each project's worktrees under its name, main checkout first. A worktree without agents stays selectable.
  const agentRoots = new Set((discovery?.workspaces ?? []).filter((w) => w.agents.some((a) => a.eligible || a.observable)).map((w) => w.worktree.root));
  const treeGroups = (discovery?.projects ?? []).map((p) => ({ project: p, trees: [...p.worktrees].sort((a, b) => Number(b.main) - Number(a.main)) }));
  const treeLabel = (tree: ProjectWorktree) => `${tree.branch ?? `detached · ${nameOf(tree.path)}`}${tree.main ? ' · main checkout' : ''}${agentRoots.has(tree.path) ? '' : ' — no agents'}`;
  const setupHolds = worktreeHolds(discovery?.projects ?? []);
  const setupHold = project ? setupHolds.find((hold) => hold.root === project) : undefined;
  const setupHeld = !!setupHold;
  const groups = state?.groups ?? [];
  const pairs = groups.map((g) => ({ ...g, sessions: g.members }));
  const pair = pairs.find((p) => p.repository === project && p.cwd === card?.cwd && p.members.length > 0);
  const members = pair?.members ?? [];
  const git = card?.git;
  // Git status and the project worktree list are read separately. Keep the inspected branch with its commit if the checkout moved.
  const inspectedBranch = git ? git.branch : card?.branch;
  const showInspectedBranch = inspectedBranch !== undefined && inspectedBranch !== selectedTree?.branch;
  // Drafts, settings and the displayed pane are remembered per workspace and group, never carried into another workspace.
  const ws = card ? workspaceKey(card) : project ?? '';
  const scope = `${ws}\0${pair?.id ?? ''}`;
  const [agentsOpen, setAgentsOpen] = useRemembered(`agents:${scope}`, false, memory);
  const [savedPreferences, setSavedPreferences] = useState<CollaborationPreferences | null>(null);
  const [pendingPreferences, setPendingPreferences] = useState<{ projectId: string; plan: PhasePreferences; implementation: PhasePreferences } | null>(null);
  // Saves run one at a time; each resolves to the revision it produced (null when refused or unresolved).
  const preferenceChain = useRef<Promise<{ projectId: string; revision: number } | null>>(Promise.resolve(null));
  // Collaboration settings are saved per project: the newest of the discovery poll and this page's last save, shown with any save in flight.
  const knownPreferences = [selectedProject?.preferences, savedPreferences?.projectId === selectedProjectId ? savedPreferences : undefined]
    .filter((p): p is CollaborationPreferences => !!p).sort((a, b) => b.revision - a.revision)[0];
  const shownPreferences = pendingPreferences && pendingPreferences.projectId === selectedProjectId ? pendingPreferences : knownPreferences ?? { plan: DEFAULT_PREFERENCES, implementation: DEFAULT_PREFERENCES };
  // Task peers opt into Stage for one run. Main/default uses the Stage controls directly.
  const [taskStage, setTaskStage] = useRemembered(`taskStage:${scope}:${git?.branch ?? ''}`, false, memory);
  const stageEligible = !!git?.stageRelay?.eligible;
  const stagePeers = stageEligible && !!state?.legacyEnabled && members.length === 2;
  const stageRequested = stagePeers && (git?.integration === true || taskStage);
  const implementationSettings = useRunSettings(memory, `run:${scope}`, git, members, 'implementation', { value: shownPreferences.implementation, save: (next) => savePreferences('implementation', next) }, stageRequested);
  const planSettings = useRunSettings(memory, `run:${scope}`, git, members, 'plan', { value: shownPreferences.plan, save: (next) => savePreferences('plan', next) });
  const [historyOpen, setHistoryOpen] = useRemembered(`history:${ws}`, false, memory);
  const [paneChoice, setPaneChoice] = useRemembered<string | null>(`pane:${ws}`, null, memory);
  const [latestOpen, setLatestOpen] = useRemembered(`latest:${ws}`, false, memory);
  // Recovery belongs to this worktree console; opening or closing never changes a run or a confirmation.
  const [accessOpen, setAccessOpen] = useRemembered(`controlAccess:${ws}`, false, memory);
  // The owned run's details under the toolbar. Opening never changes the run; closing clears any confirmation given inside it.
  const [runOpen, setRunOpen] = useRemembered(`runPanel:${ws}`, false, memory);
  const [runEpoch, setRunEpoch] = useState(0); const runPanel = useRef<HTMLDivElement>(null);
  // The phase shown for the next run is remembered per workspace, like its drafts, so returning to a workspace shows its own choice.
  const [phase, setPhase] = useRemembered<Phase>(`phase:${ws}`, 'implementation', memory);
  // The run/transition whose phase this workspace last followed: each transition is applied once, so a later click is never overridden.
  const [followedPhase, setFollowedPhase] = useRemembered<string | null>(`phaseFollowed:${ws}`, null, memory);
  const [settingsTab, setSettingsTab] = useRemembered<'preferences' | 'host'>('settingsTab', 'preferences', memory);
  // A Global AI save remounts Launch profiles so its list shows that profile.
  const [profilesVersion, setProfilesVersion] = useState(0);
  // Stage relay is uncommitted review on main or the default branch; committed relays need a task branch.
  const stageAvailable = stagePeers && (git?.integration || implementationSettings.policy === 'peer');
  const visible = pair ? projectSessions.filter((s) => pair.sessions.includes(s.id)) : projectSessions;
  const inputBlocks = new Map(projectSessions.flatMap(s => {
    // By pane identity: discovered agents without a saved registration have no registeredAs.
    const pane = state?.panes.find(p => p.identity.socketPath === s.identity.socketPath && p.identity.paneId === s.identity.paneId);
    const reason = pane?.inMode ? 'Tmux copy mode. Automated input is blocked; exit copy mode in the terminal to resume.'
      : pane?.synchronized ? 'Tmux synchronized input is enabled. Disable it before using automated input.' : null;
    return reason ? [[s.id, reason] as const] : [];
  }));
  const groupInputBlock = visible.find(s => inputBlocks.has(s.id));
  const owned = (state?.runs ?? []).filter((r) => r.repository === project && ['running','waiting','paused'].includes(r.status));
  const transportHold = state?.reservations.find((r) => r.repository === project);
  // A finished run is current status only while its frozen participants are the agents shown here; a run of removed or
  // renamed-away agents is history and stays reachable under Command history.
  const latestRun = owned[0] ?? state?.runs.find((r) => r.repository === project && r.participants.every((p) => projectSessions.some((s) => s.id === p.id)));
  // The owned run's actual phase: a Plan run gains `implementation` in place when its frozen transition begins (planning data remains).
  // Only this worktree's owned run counts, never a completed run or another worktree.
  const phaseRun = owned[0];
  const runPhase: Phase | null = phaseRun?.implementation ? 'implementation' : phaseRun?.planning ? 'plan' : null;
  const runPhaseKey = phaseRun && runPhase ? `${phaseRun.id}:${runPhase === 'plan' ? 'plan' : phaseRun.planning?.frozen?.transitionId ?? 'implementation'}` : null;
  // Outside Plan, the terminals and Control share one frame behind a Terminal/Control switch. An owned run's actual phase decides, so
  // choosing the next run's phase never re-lays out an active Plan. The switch is view state only and is never changed by an effect.
  const layoutPhase = runPhase ?? phase; const merged = layoutPhase === 'implementation';
  const [surface, setSurface] = useRemembered<'terminal' | 'control'>(`surface:${ws}`, 'terminal', memory);
  const showTerminals = !merged || surface === 'terminal'; const showControl = !merged || surface === 'control';
  // View state only: this never sends, continues or decides anything. A plan key never rolls back a run already followed into Implementation.
  useEffect(() => {
    if (!runPhase || !runPhaseKey || runPhaseKey === followedPhase) return;
    if (runPhase === 'plan' && followedPhase?.startsWith(`${phaseRun!.id}:`)) return;
    setFollowedPhase(runPhaseKey); setPhase(runPhase);
  }, [runPhase, runPhaseKey, followedPhase, phaseRun, setFollowedPhase, setPhase]);
  const newest = state?.runs.find((r) => r.repository === project);
  const runMark = JSON.stringify(newest ? [newest.id, newest.status] : null);
  const statuses = new Map(state ? projectSessions.map((s) => [s.id, statusOf(s, latestRun, state)] as const) : []);
  const working = visible.filter((s) => ['working', 'sending'].includes(statuses.get(s.id)?.badge ?? '')).map((s) => s.id);
  const lastActive = [...projectSessions].sort((a, b) => (statuses.get(b.id)?.when ?? '').localeCompare(statuses.get(a.id)?.when ?? ''))[0]?.id ?? null;
  // One selected agent is both the displayed pane (Focus, narrow layout) and the active Control recipient. It starts on a working agent. In
  // Parallel it is then held, so a later working agent never retargets Control; only a click, or that agent leaving the view, changes it.
  const current = visible.find((s) => s.id === paneChoice) ?? visible.find((s) => s.id === working[0]) ?? visible.find((s) => s.id === lastActive) ?? visible[0];
  const displayed = current?.id;
  const currentStatus = current && statuses.get(current.id);
  useEffect(() => { if (displayed && displayed !== paneChoice) setPaneChoice(displayed); }, [displayed, paneChoice, setPaneChoice]);
  // In Focus the selection, and with it Control, follows the agent that starts working in this workspace; a click holds until the next
  // change. View state only: it sends nothing, and the view switch revokes readiness.
  const followed = useRef({ ws, working });
  useEffect(() => {
    const previous = followed.current; followed.current = { ws, working };
    // Compare all visible workers: a busy peer must not hide a new start, and a completion is not a new start.
    const started = working.find((id) => !previous.working.includes(id));
    if (layout === 'focus' && previous.ws === ws && started) setPaneChoice(started);
  }, [ws, working, layout, setPaneChoice]);
  const groupInstances = visible.map((s) => [s.id, state?.instances.find((i) => i.agentId === s.id)?.status]);
  const readinessKey = JSON.stringify([pair, card?.agents, current?.id, current?.registrationId, groupInstances, [...inputBlocks], git?.branch, git?.head]);
  useEffect(() => { setConsent(''); setReady(false); setResetFor(null); }, [readinessKey, project]);
  // Readiness and confirmations attest to what was on screen, so any view switch revokes them. Drafts and choices stay.
  const viewKey = JSON.stringify([tab, tab === 'agents' && agentKind, phase, layout, displayed, merged && surface, implementationSettings.stage]);
  useEffect(() => { setConsent(''); setReady(false); setResetFor(null); setViewEpoch((epoch) => epoch + 1); }, [viewKey]);
  const chooseLayout = (next: 'parallel' | 'focus') => { setLayout(next); try { localStorage.setItem(LAYOUT, next); } catch { /* preference only */ } };
  const chooseControlPlacement = (next: 'below' | 'side') => { setControlPlacement(next); try { localStorage.setItem(CONTROL_PLACEMENT, next); } catch { /* preference only */ } };
  const focusControlPane = () => controlPane.current?.focus();
  // Opening moves focus into the drawer; closing returns it to the toggle so the keyboard destination stays clear.
  const toggleDrawer = (open: boolean) => { setControlDrawer(open); requestAnimationFrame(() => open ? focusControlPane() : drawerToggle.current?.focus()); };
  const stale = !!error || clock - updated > 10000;
  const inputRun = owned[0] && (owned[0].implementation || owned[0].planning || owned[0].standalone) ? owned[0] : null;
  // A reading that is not current cannot back a confirmation; readiness must be given again once it is.
  useEffect(() => { if (stale) { setConsent(''); setReady(false); } }, [stale]);
  // Every selected collaborator is validated by the server, including a peer that is not the command target.
  const resetAgents = visible.filter((s) => !s.registrationId || state?.instances.find((i) => i.agentId === s.id)?.status === 'replaced');
  const unknownAgents = state?.mode === 'tmux' ? visible.filter((s) => !resetAgents.includes(s) && state.instances.find((i) => i.agentId === s.id)?.status !== 'current') : [];
  const identityBlockedReason = resetAgents.length ? `Reset workspace required for ${resetAgents.map((s) => s.label).join(', ')}. Inspect the panes and use Reset workspace above before sending.`
    : unknownAgents.length ? `The host cannot confirm the CLI process for ${unknownAgents.map((s) => s.label).join(', ')}. Recheck before sending.` : '';
  const manualForRoot = (root: string | null | undefined) => (state?.manualSessions ?? []).filter(m => !m.scope || m.scope.root === root);
  const manualHere = manualForRoot(project);
  // Gates shared by every card of this checkout, then each card's own agent.
  const manualHeld = !!manualHere.length;
  // Distinguishes a live keyboard elsewhere from an unresolved record for the terminal badges.
  const liveManual = manualHere.find((m) => m.live);
  const keyboardHolder = !liveManual && manualHeld ? 'unresolved' as const : null;
  const writers = (manualHere).flatMap(m => m.writers.filter(w => w.live));
  const describeTerminal = (target: import('../contracts/terminals').TerminalTarget) => 'agentId' in target
    ? state?.sessions.find(s => s.id === target.agentId && s.registrationId === target.registrationId)?.label ?? 'terminal' : 'launched terminal';
  const writerHandle = (writer: import('../contracts/terminals').ManualWriter) => [...terminals.current.values()].find(h => h.matches(writer));
  // What an action's acknowledgement clears before the action runs, as observed now: this checkout's controller runs, an older delivery
  // hold, the uncertain-request warning and manual-input records covering this checkout. Each step keeps its own request and server checks.
  const holds: Holds = { request: unknownRequest, runs: owned.map((r) => ({ id: r.id, commandId: r.currentCommandId, status: r.status, label: r.participants.map((p) => p.label).join(' ⇄ ') })),
    delivery: !owned.length && transportHold ? transportHold.activeCommandId : null, manual: manualHere };
  const overrideOf = (h: Holds): Override | null => { const lines = holdConsequences(h, describeTerminal, clientInstanceId);
    return lines.length ? { lines, key: holdKey(h), clear: () => clearHolds(token, h, writerHandle, () => setUnknownRequest(null)) } : null; };
  const override = overrideOf(holds);
  // Input into a running turn keeps that run: only manual input and the request warning are overridden there.
  const inputOverride = overrideOf({ ...holds, runs: [], delivery: null });
  const checkpointOverride = overrideOf({ request: null, runs: [], delivery: null, manual: manualHere });
  // A changed set of holds needs a fresh acknowledgement, even when it reads the same (the composers' consent keys include the same key).
  const holdsKey = JSON.stringify(overrideKey(override));
  useEffect(() => { setReady(false); }, [holdsKey]);
  /** Projects: a worktree operation also ends that worktree's own controller run or delivery hold; a launch only needs manual input cleared. */
  const worktreeOverride = (root: string, scope: 'worktree' | 'launch', otherRoot?: string) => {
    const runs = scope === 'launch' ? [] : (state?.runs ?? []).filter((r) => r.repository === root && ['running','waiting','paused'].includes(r.status));
    const delivery = scope === 'launch' ? undefined : state?.reservations.find((r) => r.repository === root);
    return overrideOf({ request: null, runs: runs.map((r) => ({ id: r.id, commandId: r.currentCommandId, status: r.status, label: r.participants.map((p) => p.label).join(' ⇄ ') })),
      delivery: !runs.length && delivery ? delivery.activeCommandId : null, manual: (state?.manualSessions ?? []).filter(m => !m.scope || m.scope.root === root || m.scope.root === otherRoot) });
  };
  // Manual-input periods covering the selected checkout, including global fallbacks.
  const keyboardOwner = keyboardOwnerOf(manualHere, clientInstanceId, target => 'agentId' in target && visible.some(s => s.id === target.agentId)
    ? { key: target.agentId, label: describeTerminal(target) } : undefined, describeTerminal);
  const dispatchReason = identityBlockedReason
    || (groupInputBlock ? `${groupInputBlock.label}: ${inputBlocks.get(groupInputBlock.id)}` : '') || (stale ? 'The console is not current. Wait for it to reconnect.' : '')
    || (setupHold?.reason ?? '')
    || (!state?.inputEnabled ? 'Read-only console: the host has disabled input.' : '')
    || (checking ? 'Wait for Recheck to finish.' : '');
  // Controller runs, delivery holds, uncertain requests and manual input are not blockers here: each action lists them in its
  // acknowledgement and clears them when it runs. Only what no acknowledgement can clear blocks.
  const sharedReason = dispatchReason;
  const implementationReason = dispatchReason;
  const cardReason = (s?: ManagedSession) => !s ? 'Choose an agent first.' : !s.registrationId ? `Recheck ${s.label} before sending: its identity is not registered.`
    : state?.snapshots.find((snapshot) => snapshot.agentId === s.id)?.status !== 'available' ? `${s.label}'s pane cannot be captured right now. Recheck before sending.` : '';
  const blocked = busy || !!sharedReason || !!cardReason(current);
  const resetKey = JSON.stringify([project, readinessKey]);
  const resetBlocked = busy || stale || setupHeld || owned.length > 0 || !!transportHold || !!unknownRequest || !project || !!discoveryError || !!discovery?.error;
  const workspaceError = discoveryError || discovery?.error || '';
  const select = (id: string) => { setPaneChoice(id); setConsent(''); setReady(false); };
  const openAccess = (target: HTMLElement | null = null, workspaceScope = ws) => {
    if (tab !== 'console') showTab('console'); setControlDrawer(false);
    // Attention may switch workspaces in this event; write the destination's view state before that render.
    if (workspaceScope === ws) setAccessOpen(true); else memory.set(`controlAccess:${workspaceScope}`, true);
    requestAnimationFrame(() => { const destination = target ?? accessPanel.current; destination?.focus(); destination?.scrollIntoView({ block: target ? 'nearest' : 'start' }); });
  };
  const closeAccess = () => { setAccessOpen(false); requestAnimationFrame(() => accessEntry.current?.focus()); };
  const runViewEpoch = viewEpoch + runEpoch;
  const toggleRun = (open: boolean) => { setRunOpen(open); if (!open) setRunEpoch((epoch) => epoch + 1); };
  /** Navigation only: shows the owned run's details. */
  const openRun = () => { if (tab !== 'console') showTab('console'); setRunOpen(true); requestAnimationFrame(() => runPanel.current?.scrollIntoView({ block: 'nearest' })); };
  /** Inspection only: shows an agent's terminal and leaves Control access open. Changing the view clears earlier confirmations; nothing is sent. */
  const showAgentTerminal = (id: string) => { if (tab !== 'console') showTab('console'); select(id); if (merged) setSurface('terminal');
    requestAnimationFrame(() => stage.current?.scrollIntoView({ block: 'nearest' })); };
  const showControlSurface = () => { if (tab !== 'console') showTab('console'); if (merged) setSurface('control'); requestAnimationFrame(() => controlPane.current?.scrollIntoView({ block: 'nearest' })); };
  /** After Control's command is accepted: show the terminals, where the recipient now works. View state only; nothing is sent. */
  const showActiveTerminal = () => { setControlDrawer(false); if (merged) setSurface('terminal'); requestAnimationFrame(() => stage.current?.scrollIntoView({ block: 'nearest' })); };
  /** Moves focus to the already visible action; a still-current confirmation is kept. */
  const returnToAction = () => { controlPane.current?.focus(); (controlPane.current?.querySelector('.control-agent.active') ?? controlPane.current)?.scrollIntoView({ block: 'nearest' }); };
  const unknownActivity = projectSessions.filter((s) => state?.activities?.find((a) => a.agentId === s.id)?.state === 'unknown');
  const otherWorktrees = [...new Set((manualHere).flatMap((m) => m.runs)
    .map((r) => state?.runs.find((run) => run.id === r.id)?.repository).filter((repo): repo is string => !!repo && repo !== project))];
  const access = controlItems({ keyboard: keyboardOwner && { kind: keyboardOwner.kind, label: keyboardOwner.label },
    manual: (manualHere).map((m) => ({ live: m.live, runs: m.runs.length, scope: m.scope?.root })), run: owned[0] ? { status: owned[0].status } : null, otherWorktrees,
    unknownRequest: !!unknownRequest, transportHold: !!transportHold && !owned.length, resetAgents: resetAgents.map((s) => s.label), unknownAgents: unknownAgents.map((s) => s.label),
    unknownActivity: unknownActivity.map((s) => s.label), inputBlocks: visible.filter((s) => inputBlocks.has(s.id)).map((s) => ({ label: s.label, reason: inputBlocks.get(s.id)! })),
    agentReason: current && state ? cardReason(current) : '', setupHeld, stale: !!state && stale, checking, inputEnabled: state?.inputEnabled !== false });
  function chooseWorkspace(chosen: Workspace) {
    const choice = { key: workspaceKey(chosen), root: chosen.worktree.root,
      projectId: discovery?.projects?.find(p => p.worktrees.some(w => w.path === chosen.worktree.root))?.id };
    setWorkspace(choice); try { localStorage.setItem(WORKSPACE, JSON.stringify(choice)); } catch { /* preference only */ }
    setReady(false); scrolls.current.console = 0; showTab('console');
  }
  function chooseWorktree(chosen: ProjectWorktree) {
    const choice = { key: `worktree:${chosen.id}`, root: chosen.path,
      projectId: discovery?.projects?.find(p => p.worktrees.some(w => w.id === chosen.id))?.id };
    setWorkspace(choice); try { localStorage.setItem(WORKSPACE, JSON.stringify(choice)); } catch { /* preference only */ }
    setReady(false); scrolls.current.console = 0; showTab('console');
  }
  function switchWorktree(chosen: ProjectWorktree) {
    const directories = discovery?.workspaces.filter(w => w.worktree.root === chosen.path) ?? [];
    if (directories.length === 1) { chooseWorkspace(directories[0]!); return workspaceKey(directories[0]!); }
    chooseWorktree(chosen); return chosen.path;
  }
  /** Keeps or drops the token in this browser according to the preference. Lock always drops it. */
  function rememberToken(next: boolean, current = token) {
    setStayUnlocked(next);
    try { localStorage.setItem(STAY_UNLOCKED, String(next)); if (next && current) localStorage.setItem(SAVED_TOKEN, current); else localStorage.removeItem(SAVED_TOKEN); } catch { /* preference only */ }
  }
  function unlock(entered: string) {
    setToken(entered); setDraftToken('');
    if (stayUnlocked) try { localStorage.setItem(SAVED_TOKEN, entered); } catch { /* preference only */ }
  }
  function lock() {
    void api(token, 'terminals/revoke', {body:{clientInstanceId}}).catch(() => {});
    try { localStorage.removeItem(SAVED_TOKEN); } catch { /* preference only */ }
    generation.current++; readNumber.current++; discoveryRead.current++; setToken(''); setDraftToken(''); setState(null); setDiscovery(null); setTab(null); setGlobalOpened(false); setReveal(null); setReady(false);
    setMessage(''); setError(''); setDiscoveryError(''); setUnknownRequest(null); setResetFor(null); setConsent(''); setConfig(null); setConfigError('');
    setSavedPreferences(null); setPendingPreferences(null); preferenceChain.current = Promise.resolve(null);
    // Lock forgets drafts and form state, including image previews; server-owned runs and any image already in use continue.
    setMemory(new Map()); scrolls.current = {}; revokePreviews(); abortUploads();
  }
  /** Runs one request under the console-wide submission guard, so two rapid clicks cannot create competing starts. */
  async function guarded(work: () => Promise<void>) {
    if (submission.current) return;
    submission.current = true; setBusy(true);
    try { await work(); } finally { submission.current = false; setBusy(false); }
  }
  const recheckAll = () => Promise.all([refresh(), recheck()]).then(() => {});
  function recheckNow() {
    setConsent(''); setChecking(true);
    void recheckAll().finally(() => { setRecheckRevision((revision) => revision + 1); setChecking(false); });
  }
  async function resetWorkspace() {
    if (resetBlocked || resetFor !== resetKey || submission.current || !project) return;
    submission.current = true; setBusy(true); setReady(false);
    try {
      const result = await api<WorkspaceResetResult>(token, 'workspaces/reset', { body: { repository: project, confirmReady: true } });
      setResetFor(null);
      setMessage(`Reset ${nameOf(project)}: cleared ${result.sessions.length} saved name(s) and ${result.groups.length} group setting(s). Live agents are rediscovered; history is kept.`);
    } catch (caught) { setMessage(caught instanceof Error ? caught.message : 'Workspace reset failed.'); }
    finally { await Promise.all([refresh(), recheck()]); submission.current = false; setBusy(false); }
  }
  /** An explicit Collaboration settings edit, saved for the selected project. Each edit is checked against the revision it was made
   * from: the one on screen, or the result of the earlier unsaved edit it builds on. A queued edit therefore never overwrites a save
   * made meanwhile in another window, and an edit built on a refused one is not sent. A conflict or refusal shows the saved values
   * again. Saving never changes a run. */
  function savePreferences(phase: Phase, next: PhasePreferences): Promise<SaveResult> {
    const projectId = selectedProjectId;
    if (!projectId) return Promise.resolve('failed');
    const builtOnPending = !!pendingPreferences && pendingPreferences.projectId === projectId, shownRevision = knownPreferences?.revision ?? 0;
    const value = { projectId, plan: phase === 'plan' ? next : shownPreferences.plan, implementation: phase === 'implementation' ? next : shownPreferences.implementation };
    setPendingPreferences(value);
    const version = generation.current;
    const outcome = preferenceChain.current.then(async (previous): Promise<{ result: SaveResult; revision: number | null }> => {
      if (version !== generation.current) return { result: 'failed', revision: null };
      const expectedRevision = !builtOnPending ? shownRevision : previous?.projectId === projectId ? previous.revision : null;
      if (expectedRevision === null) { setPendingPreferences((current) => current === value ? null : current); return { result: 'conflict', revision: null }; }
      try {
        const saved = await api<CollaborationPreferences>(token, 'projects/preferences', { body: { projectId, expectedRevision, plan: value.plan, implementation: value.implementation } });
        if (version !== generation.current) return { result: 'failed', revision: null };
        setSavedPreferences(saved); setPendingPreferences((current) => current === value ? null : current);
        return { result: 'saved', revision: saved.revision };
      } catch (caught) {
        if (version !== generation.current) return { result: 'failed', revision: null };
        setPendingPreferences((current) => current === value ? null : current);
        setMessage(caught instanceof Error ? caught.message : 'Collaboration settings could not be saved.');
        if (caught instanceof HttpError && caught.status === 409) { void recheck(); return { result: 'conflict', revision: null }; }
        return { result: 'failed', revision: null };
      }
    });
    preferenceChain.current = outcome.then(({ revision }) => revision === null ? null : { projectId, revision });
    return outcome.then(({ result }) => result);
  }
  /** Pause and the controller's own continuations; taking control is `takeControl` below. */
  async function action(run: RelayRun, operation: 'pause' | 'continue' | 'recheck') {
    if (submission.current) return;
    submission.current = true; setBusy(true);
    try {
      await api(token, 'runs', { body: { runId: run.id, action: operation, ...(operation !== 'pause' ? { confirmReady: true } : {}), ...(['continue', 'recheck'].includes(operation) ? { expectedCommandId: run.currentCommandId } : {}), ...(operation === 'recheck' ? { expectedRevision: run.blockedHandoff?.revision } : {}) } });
      setMessage(operation === 'recheck' ? 'Handoff rechecked; the frozen continuation policy was applied.' : operation === 'continue' ? 'Next turn requested.' : 'Controller paused. The current agent was not interrupted.');
      if (operation !== 'pause') setReady(false);
    } catch (caught) { setMessage(caught instanceof Error ? caught.message : 'Action failed.'); }
    finally { await refresh(); submission.current = false; setBusy(false); }
  }
  // The journal is app data: a repository clone cannot recover it, so the console offers it as a downloadable backup.
  async function exportHistory() {
    if (!project || submission.current) return;
    submission.current = true; setBusy(true);
    try {
      const history = await api<HistoryExport>(token, `history/export?repository=${encodeURIComponent(project)}`);
      const url = URL.createObjectURL(new Blob([JSON.stringify(history, null, 2)], { type: 'application/json' }));
      const anchor = document.createElement('a'); anchor.href = url; anchor.download = `altcli-history-${nameOf(project)}-${history.exportedAt.replace(/[:.]/g, '-')}.json`;
      anchor.click(); URL.revokeObjectURL(url);
      setMessage(`Exported ${history.runs.length} run${history.runs.length === 1 ? '' : 's'} and ${history.journal.length} journal entr${history.journal.length === 1 ? 'y' : 'ies'} for ${project}.`);
    } catch (caught) { setMessage(caught instanceof Error ? caught.message : 'History export failed.'); }
    finally { submission.current = false; setBusy(false); }
  }
  /** Why an agent's unknown status cannot be reset right now, or empty. Shown beside the button, not only on hover. */
  const resetStatusReason = (s: ManagedSession) => owned.length ? 'Take control first: a status reset cannot resolve a command the controller still holds.'
    : transportHold ? 'Take control first: an older delivery still holds this checkout.'
    : !s.cliPid || state?.instances.find((i) => i.agentId === s.id)?.status !== 'current' ? 'Recover the CLI identity first: this pane cannot be matched to its saved instance.'
    : busy ? 'Wait for the current request to finish.' : '';
  const canResetStatus = (s: ManagedSession) => unknownActivity.some(a => a.id === s.id) && !resetStatusReason(s);
  /** One click, after the notes said what to check: marks a quiet agent Ready based on the user's own inspection of its terminal. */
  async function markReady(s: ManagedSession) {
    const activity = state?.activities?.find((a) => a.agentId === s.id);
    if (!activity || submission.current) return;
    submission.current = true; setBusy(true);
    try {
      await api(token, 'activities/reset', { body: { agentId: s.id, registrationId: s.registrationId, expectedUpdatedAt: activity.updatedAt, confirmReady: true } });
      setMessage(`Status reset to Ready for ${s.label} based on your terminal inspection. Workspace configuration is preserved.`);
    } catch (caught) { setMessage(caught instanceof Error ? caught.message : 'Status recovery failed.'); }
    finally { await refresh(); submission.current = false; setBusy(false); }
  }
  /** One confirmation, then the existing requests in order: clear the uncertain-request warning, end this checkout's controller runs,
   * release an older delivery hold, and record the decision on earlier manual input. Each request keeps its server checks and expected
   * identity; the first refusal or unknown response stops the rest and says what already happened. Nothing is retried. */
  async function takeControl(plan: TakePlan) {
    if (submission.current) return;
    submission.current = true; setBusy(true); setConsent(''); setReady(false);
    const done: string[] = [];
    try {
      if (plan.request) { setUnknownRequest(null); done.push('cleared the uncertain-request warning'); }
      for (const run of plan.runs) {
        await api(token, 'runs', { body: { runId: run.id, action: 'takeover', confirmReady: true, expectedCommandId: run.commandId } });
        done.push(`ended the controller's run for ${run.label}`);
      }
      if (plan.delivery) {
        await api(token, 'control/release', { body: { expectedCommandId: plan.delivery, confirmReady: true } }); done.push('released the older delivery hold');
      }
      for (const manual of plan.manual) {
        await api(token, 'terminals/reconcile', { body: { requestId: crypto.randomUUID(), manualSessionId: manual.id, expectedRevision: manual.revision, confirmInspected: true, note: MANUAL_ACKNOWLEDGEMENT } });
        done.push('recorded your decision on earlier manual input');
      }
      setMessage(`You have control: ${done.join('; ')}. Nothing was replayed, interrupted or marked successful.`);
    } catch (caught) {
      const unknown = !(caught instanceof HttpError) || caught.status >= 500;
      setMessage(`${unknown ? 'The last step’s result is unknown' : 'Stopped'}: ${caught instanceof Error ? caught.message : 'Taking control failed.'} ${done.length ? `Already done: ${done.join('; ')}.` : 'No steps were confirmed complete.'} ${unknown ? 'The last step may have completed; later steps were not sent. ' : ''}Nothing was retried; check the current state before trying again.`);
    } finally { await refresh(); submission.current = false; setBusy(false); }
  }
  if (!token) return <main className="unlock-shell">
    <div className="wordmark"><span className="brand-mark">A</span> AltCLI</div>
    <section className="unlock-card"><p className="eyebrow">YOUR AGENTS. ONE CONSOLE.</p><h1>Stay in control.</h1>
      <form onSubmit={(e) => { e.preventDefault(); unlock(draftToken.trim()); }}>
        <label htmlFor="token">Host access token</label><input id="token" type="password" autoComplete="off" value={draftToken} onChange={(e) => setDraftToken(e.target.value)} required />
        <button className="primary">Open console</button>
      </form><p className="fine">{stayUnlocked ? 'This device stays unlocked until you press Lock (a Settings preference); the token is kept in this browser.' : 'The token stays in page memory.'} Locking or closing this page does not pause a server-owned run.</p>
    </section></main>;
  const home = config?.homeDir ?? ''; const tilde = (text: string) => tildify(text, home);
  const feedback = message && <p className="feedback" role="status">{tilde(message)}</p>;
  // Connection to this host only; it says nothing about agent activity or readiness. The last update moves into the help text.
  const lastUpdate = updated ? new Date(updated).toLocaleTimeString() : 'never';
  const connection = <div className="connection">{!updated && !error
    ? <StatusIcon icon="⏳" label="Connecting" align="end" help="Connecting to the host. Actions stay disabled until the first update arrives." />
    : stale ? <StatusIcon icon="🔴" label="Not current" align="end" help={`Not current: ${error || 'no update for more than 10 seconds'}. Last update ${lastUpdate}. Actions that depend on current state stay disabled until the console reconnects.`} />
    : <StatusIcon icon="🟢" label="Connected" align="end" help={`Connected to the host. Last update ${lastUpdate}; the console refreshes every 2 seconds.`} />}</div>;
  // Several terminals can type at once: this names every active input connection, never one keyboard owner.
  const inputLabel = !keyboardOwner || keyboardOwner.kind === 'unresolved' ? 'none active' : keyboardOwner.kind === 'this-browser' ? `${keyboardOwner.label} (this browser)` : keyboardOwner.label;
  // Host-wide attention, input and connection status; worktree recovery lives beside the worktree selector.
  const manualHolds = [...new Map((state?.manualSessions ?? []).map(m => [m.scope?.root ?? null, m.scope ? tilde(m.scope.root) : 'Every worktree (server-wide)'])).entries()]
    .map(([root, label]) => ({ root, label }));
  const scopeLabels = manualHolds.map(h => h.label);
  const unseenAttention = state?.attention?.unseen ?? 0;
  /** Navigation only: shows the Attention list. Nothing is marked seen or acted on. */
  const openAttention = () => { setAgentKind('background'); setBackgroundSection('attention'); showTab('agents'); };
  const attentionEntry = state?.attention && <button type="button" className={`quiet access-entry${unseenAttention ? ' attention' : ''}`} onClick={openAttention}
    title={`${state.attention.open} open attention item${state.attention.open === 1 ? '' : 's'} for every project on this host; ${unseenAttention} not marked seen.`}>
    {!!unseenAttention && <span aria-hidden="true">⚑ </span>}Attention · {unseenAttention}{!!unseenAttention && <span className="sr-only"> not seen</span>}</button>;
  /** Opens the existing surface an attention item names. View state only: it sends, approves, resumes and reconciles nothing. */
  const openDestination = (destination: AttentionDestination) => {
    if (destination.surface === 'helper-session') { setAgentKind('helper'); setHelperSection('session'); showTab('agents'); return; }
    if (destination.surface === 'launch') { setReveal({ projectId: destination.projectId, worktreeId: destination.worktreeId, nonce: Date.now() }); showTab('workspaces'); return; }
    openWorktreeAccess(destination.repository);
  };
  /** Shows a worktree's Control access, where its manual input is released and reconciled. View state only. */
  const openWorktreeAccess = (repository: string) => {
    const tree = discovery?.projects?.flatMap(p => p.worktrees).find(w => w.path === repository);
    let destinationScope = repository;
    if (tree) destinationScope = switchWorktree(tree);
    else { setWorkspace({ key: repository, root: repository }); setReady(false); showTab('console'); }
    openAccess(null, destinationScope);
  };
  const headingStatus = <div className="heading-status">
    {attentionEntry}
    {state && (config?.terminalEnabled || scopeLabels.length) && <StatusIcon icon="⌨️" label={`Input: ${writers.length} active${manualHeld ? ' · automation held' : ''}`} align="end"
      help={`Holds: ${scopeLabels.join('; ') || 'none'}. Typing here: ${inputLabel}. ${stale ? 'This is the last reported state; the console is not current. ' : ''}Use a terminal's Terminal toggle to type. An action's acknowledgement stops typing and records manual input before it runs.`} />}
    {connection}
  </div>;
  const actionable = !!pair && members.length <= 2;
  // What one Take control confirmation would clear, as observed now; each step carries the identity its request is checked against.
  const unresolvedManual = (manualHere).filter((m) => !m.live);
  const hasControlAccess = !!project || manualHeld;
  const takePlan: TakePlan = { request: unknownRequest, runs: owned.map((r) => ({ id: r.id, commandId: r.currentCommandId, status: r.status, label: r.participants.map((p) => p.label).join(' ⇄ ') })),
    delivery: !owned.length && transportHold ? transportHold.activeCommandId : null, manual: unresolvedManual.map((m) => ({ id: m.id, revision: m.revision })) };
  const takeSteps = [
    ...(takePlan.request ? [`Clear the warning for request ${takePlan.request}; nothing is resent.`] : []),
    ...takePlan.runs.map((r) => `End the controller’s ${r.status} run for ${r.label}; it stops sending and judging turns.`),
    ...(takePlan.delivery ? ['Release the older delivery hold; nothing is replayed.'] : []),
    ...(takePlan.manual.length ? [`Record that you accept possible effects of earlier manual input (${takePlan.manual.length === 1 ? 'one record' : `${takePlan.manual.length} records`}), lifting the listed manual-input holds. Runs in other worktrees keep their own holds.`] : []),
  ];
  // The composer on screen in Control, mirroring its render conditions below. Its readiness check sits beside its action and only the
  // shown composer can be confirmed, so a confirmation always attests to the action on screen.
  const composer = !projectSessions.length ? null : inputRun ? current ? 'input' : null
    : phase === 'plan' ? 'plan' : current && actionable && phase === 'implementation' ? 'implementation' : null;
  const readinessHere = !!composer && tab === 'console' && showControl;
  const settings = phase === 'plan' ? planSettings : implementationSettings;
  const settingsNotice = !pair ? 'Select at least one agent in Projects to start.' : members.length > 2
    ? `Your group has ${members.length} agents. Plan and Implementation currently execute with one or two agents; larger-group execution is not enabled yet. Your selection is saved. Choose one or two members to start a run.` : '';
  // Discovery and the saved session share a full pane identity: pane, socket and tmux server.
  const locationOf = (s: ManagedSession) => card?.agents.find((a) => a.identity.paneId === s.identity.paneId && a.identity.socketPath === s.identity.socketPath
    && a.identity.serverPid === s.identity.serverPid && a.identity.serverStarted === s.identity.serverStarted)?.location;
  const common = { token, state: state!, git, workspaceError, agentsKey: JSON.stringify([card?.agents ?? null, [...inputBlocks]]), busy, submit: guarded, consent, setConsent, runMark,
    recheck: recheckRevision, refresh, onRecheck: recheckAll, onMessage: setMessage, onUncertain: setUnknownRequest, onSent: showActiveTerminal, override, onOpenAccess: () => openAccess() };
  // While a run owns this checkout, the toolbar shows what it is doing and its one next step in place of the next-run settings.
  const ownedRun = owned[0];
  const status = ownedRun && state ? runStatus(ownedRun, state.checkpoints ?? []) : null;
  const runStep = ownedRun && status && (status.step === 'pause'
    ? <button type="button" className="quiet" disabled={busy} title="Stops further turns and keeps the run. The agent is not interrupted." onClick={() => void action(ownedRun, 'pause')}>Pause controller</button>
    : status.step === 'next_turn' ? <button type="button" disabled={busy || stale || !state?.inputEnabled} onClick={() => void action(ownedRun, 'continue')}>{ownedRun.planning && !ownedRun.implementation ? 'I checked readiness — Next planning turn' : 'I checked readiness — Next turn'}</button>
    : status.step === 'take_control' ? <button type="button" className="quiet" onClick={() => openAccess()}>Inspect in Control access</button>
    : <button type="button" onClick={openRun}>{status.step === 'inspect_handoff' ? 'Inspect queued handoff' : status.step === 'review_plan' ? 'Review plan' : 'Inspect checkpoint'}</button>);
  const runStatusBar = ownedRun && status && <div className="run-status" role="group" aria-label="Controller run">
    <span className="badge">{ownedRun.implementation ? 'IMPLEMENTATION' : ownedRun.planning ? 'PLAN' : ownedRun.standalone ? 'STANDALONE' : ownedRun.stage ? 'STAGE RELAY' : 'STAGE RELAY (PRE-UPGRADE)'}</span>
    <span className="muted run-participants">{ownedRun.participants.map((p) => p.label).join(' ⇄ ')}</span>
    <h2>{status.phrase}</h2>
    <span className="badge">{ownedRun.automaticTurns}/{ownedRun.turnLimit} automatic turns</span>
    <HelpTip label="About the controller" help={`The controller is this server: while it drives this checkout it decides what these agents are sent next and judges their completions. Pausing it never interrupts an agent; taking control is in Control access.${ownedRun.status === 'paused' ? ' The controller is paused, not the agents.' : ''}`} />
    {runStep}
    <button type="button" className="quiet settings-toggle" aria-expanded={runOpen} aria-controls="run-panel" onClick={() => toggleRun(!runOpen)}><span aria-hidden="true">{runOpen ? '▾' : '▸'}</span> Run details</button>
  </div>;
  // The owned run's details, shown in the Run panel under the toolbar. Its status and next step are in the toolbar.
  const runCards = !state ? [] : owned.map((run) => <section key={run.id} className="run-card" aria-label="Who controls the agents">
            {(() => { // Which command this run owns: the current turn's target and its text, so a paused run is recognisable.
              const turn = state.executions.find((e) => e.commandId === run.currentCommandId);
              const text = run.standalone?.text ?? turn?.input.text ?? '';
              const target = run.participants.find((p) => p.id === turn?.agentId)?.label;
              return text || target ? <p className="run-command">{target ? <>{turn?.status === 'delivered' || turn?.status === 'finished' ? 'Sent to' : 'For'} <strong>{target}</strong>{text ? ': ' : ''}</> : ''}{text && <span className="command-text" title={text}>“{text.length > 160 ? `${text.slice(0, 160)}…` : text}”</span>}</p> : null;
            })()}
            <p>{run.reason}</p>
            <HandoffProgress run={run} />
            {run.status === 'paused' && run.blockedHandoff && <BlockedHandoff key={`${run.blockedHandoff.revision}:${runViewEpoch}`} handoff={run.blockedHandoff}
              disabled={busy || stale || !state.inputEnabled || manualHere.some(s => s.live || s.reconciliationRequired)} onRecheck={() => void action(run, 'recheck')} />}
            {run.implementation && <p className="mono">{run.implementation.policy} · {run.implementation.branch} · turn {run.implementation.turn} · accepted {run.implementation.acceptedSha.slice(0, 12)}{run.implementation.candidateSha ? ` · candidate ${run.implementation.candidateSha.slice(0, 12)}` : ''}</p>}
            {run.planning && <PlanningProgress token={token} run={run} git={card?.git} disabled={busy || stale || !state.inputEnabled} refresh={refresh} onMessage={setMessage} onStop={() => void action(run, 'pause')} viewEpoch={runViewEpoch} />}
            {run.status === 'waiting' && run.implementation && <RunPolicy key={`${run.id}:${run.implementation.revision}`} token={token} run={run} disabled={busy || stale} onChanged={refresh} onMessage={setMessage} />}
            {/* Letting the controller continue is the alternative to taking control in Control access. */}
            {run.status === 'paused' && state.checkpoints?.filter((cp) => cp.runId === run.id && cp.commandId === run.currentCommandId).map((cp) => <CheckpointControls key={`${cp.runId}:${cp.revision}`} token={token} checkpoint={cp} disabled={busy || stale || !state.inputEnabled} refresh={refresh} override={checkpointOverride} viewEpoch={runViewEpoch} />)}
            {run.status === 'paused' && run.interaction?.active && !run.interaction.fault && run.interaction.disposition && !state.checkpoints?.some((cp) => cp.runId === run.id && cp.commandId === run.currentCommandId) && (() => {
              const unsettled = run.participants.filter((p) => !['idle', 'ready'].includes(state.activities?.find((a) => a.agentId === p.id)?.state ?? 'unknown')).map((p) => p.label);
              return <p className="notice" role="status">No input checkpoint to review yet. It is saved once every agent in this checkout reports settled activity{unsettled.length ? ` (not yet: ${unsettled.join(', ')})` : ''}. Status reset is unavailable while the controller holds this checkout, so if an agent's activity stays unknown, take control in Control access.</p>;
            })()}
          </section>);
  return <MemoryContext.Provider value={memory}><HomeContext.Provider value={home}><main className="console-shell">
    <header className="topbar"><div className="wordmark"><span className="brand-mark">A</span> AltCLI</div>
      <nav className="section-tabs" aria-label="Sections">
        <button type="button" className={tab === 'console' ? 'selected' : ''} aria-pressed={tab === 'console'} onClick={() => showTab('console')}>Console</button>
        <button type="button" className={tab === 'workspaces' ? 'selected' : ''} aria-pressed={tab === 'workspaces'} onClick={() => showTab('workspaces')}>Projects</button>
        <button type="button" className={tab === 'agents' ? 'selected' : ''} aria-pressed={tab === 'agents'} onClick={() => showTab('agents')}>Agents</button>
        <button type="button" className={tab === 'settings' ? 'selected' : ''} aria-pressed={tab === 'settings'} onClick={() => showTab('settings')}>Settings</button></nav>
      <div className="toolbar">{state?.mode === 'mock' && <><span className="muted toolbar-note">Simulated panes. No commands reach real terminals.</span><span className="badge">MOCK MODE</span></>}
        {/* Host status on every tab. Helper's terminal holds nothing, so outside Guide it shows attention and connection only. */}
        {tab === 'agents' && agentKind === 'helper' && helperSection !== 'guide' ? <div className="heading-status">{attentionEntry}{connection}</div> : headingStatus}
        <button className="quiet" onClick={lock} disabled={busy}>Lock</button></div></header>
    {/* The selected section tab names the page; the heading stays for assistive technology. */}
    <h1 className="sr-only">{tab === 'workspaces' ? 'Projects and agents' : tab === 'settings' ? 'Settings' : tab === 'agents' ? 'Agents' : 'Agent console'}</h1>
    {error && <div className="notice error" role="alert">{tilde(error)} <button onClick={() => void refresh()}>Refresh</button></div>}
    {state && <>
    <div className="section-panel" hidden={tab !== 'workspaces'}>
      {feedback}
      <Workspaces token={token} disabled={busy} discovery={discovery} discoveryError={discoveryError} onRecheck={() => recheck()}
        inputEnabled={state.inputEnabled} runs={state.runs} selectedRoot={project ?? null} onSelectWorktree={chooseWorktree}
        launchEnabled={config?.launchEnabled === true} overrideFor={worktreeOverride} sessions={sessions} pairs={groups} lockedRepositories={[...setupHolds.map((hold) => hold.root), ...state.runs.filter((run) => ['running','waiting','paused'].includes(run.status)).map((run) => run.repository)]}
        onSelectWorkspace={chooseWorkspace} viewEpoch={viewEpoch} reveal={reveal}
        onChanged={async (notice) => { setMessage(notice); await Promise.all([refresh(), recheck()]); }} />
    </div>
    <div className="section-panel" hidden={tab !== 'console'}>
      <div className="context-bar">
        {/* One selector: projects with their worktrees. The project name keeps showing when its selected worktree is gone. */}
        <label className="tree-select" title={project}>
          <span className="tree-project">{selectedProject?.name ?? 'Project'}</span><span className="tree-separator" aria-hidden="true">/</span>
          <select aria-label="Switch worktree" value={selectedTree?.id ?? ''} disabled={!treeGroups.length} onChange={event => {
            const tree = treeGroups.flatMap(group => group.trees).find(t => t.id === event.target.value); if (tree) switchWorktree(tree);
          }}>
            {!selectedTree && <option value="" disabled>Choose a worktree</option>}
            {treeGroups.map(({ project: p, trees }) => <optgroup key={p.id} label={p.name}>
              {trees.length ? trees.map(tree => <option key={tree.id} value={tree.id} title={tilde(tree.path)}>{treeLabel(tree)}</option>)
                : <option value="" disabled>{p.error ? tilde(p.error) : 'No worktrees'}</option>}
            </optgroup>)}
          </select></label>
        {project && <span className="context-line">
          <span className="path mono" title={project}>{tilde(project)}</span>
          {(showInspectedBranch || git) && <span className="context-branch">
            {showInspectedBranch && <><span aria-hidden="true">· </span>{selectedTree ? 'Inspected branch' : 'Branch'} <span className="mono">{inspectedBranch ?? 'detached HEAD'}</span> </>}
            {git && <span className="mono muted">@ {git.head.slice(0, 7)} · {git.clean ? 'clean' : `${git.changeCount} uncommitted`}{git.integration ? ' · integration branch' : ''}</span>}
          </span>}
        </span>}
        <span className="context-actions">
          <button type="button" className="quiet context-recheck" disabled={busy || checking} onClick={recheckNow}>{checking ? 'Checking…' : 'Recheck'}</button>
          {hasControlAccess && <button type="button" ref={accessEntry} className={`quiet access-entry${access.attention ? ' attention' : ''}`} aria-expanded={accessOpen} aria-controls="control-access"
            onClick={() => accessOpen ? closeAccess() : openAccess()}>{access.attention && <span aria-hidden="true">⚠ </span>}Control access · {access.summary}{access.attention && <span className="sr-only"> (action needed)</span>}</button>}
        </span>
      </div>
      {hasControlAccess && <>
      {/* Recovery for the selected worktree, including when its agents disappear. Viewing never changes ownership. */}
      <section id="control-access" ref={accessPanel} tabIndex={-1} className="panel control-access" aria-label="Control access" hidden={!accessOpen}>
        <div className="section-heading"><h2>Control access</h2><button type="button" className="quiet" onClick={closeAccess}>Close</button></div>
        <p className="fine access-scope">{project ? <>Checkout <span className="mono" title={project}>{tilde(project)}</span></> : 'Server-wide manual input'}{current ? <> · selected agent <strong>{current.label}</strong></> : ''}
          {' · '}workflow held by {owned[0] ? `system (${owned[0].status})` : 'you'}
          {' · '}input: {inputLabel}</p>
        {!!access.items.length && <><h3>Before you take control</h3>
        <ul className="access-items" aria-label="What to notice">{access.items.map((item) => <li key={item.id} className={item.attention ? 'attention' : undefined}>
          <span className="badge">{item.scope === 'server' ? 'Server-wide' : 'This checkout'}</span> <span>{item.text}</span>
          {item.id === 'setup' && <button type="button" className="quiet inline-link" onClick={() => showTab('workspaces')}>Open Projects</button>}
          {(item.id === 'process' || item.id === 'agent') && <button type="button" className="quiet inline-link" disabled={busy || checking} onClick={recheckNow}>Recheck agents</button>}</li>)}
          {unresolvedManual.map((m) => <li key={m.id} className="muted">Earlier manual input: {m.reason} {m.bytes} input bytes · {m.runs.length} affected runs.</li>)}
          {(manualHere).filter((m) => m.live && m.recoveryRequired).map((m) => <li key={m.id} className="muted">Input needs inspection: {m.reason}</li>)}</ul></>}
        {/* Optional, one click each, once nothing holds this checkout: the notes above say what to look at first. */}
        {!owned.length && unknownActivity.map((s) => { const block = resetStatusReason(s);
          return <div key={s.id} className="pane-buttons access-agent" role="group" aria-label={`Status of ${s.label}`}>
            {visible.some((v) => v.id === s.id) && <button type="button" className="quiet" onClick={() => showAgentTerminal(s.id)}>Show {s.label} terminal</button>}
            <button type="button" disabled={!!block} title={block || `Once ${s.label}'s terminal shows an empty prompt with no background writers. This does not restart the CLI or certify a turn.`} onClick={() => void markReady(s)}>Mark {s.label} Ready</button>
            {block && <span className="reset-reason">{block}</span>}</div>; })}
        {!!resetAgents.length && <div className="access-item" role="group" aria-label="Workspace reset">
          <div className="pane-buttons"><button type="button" className="quiet" disabled={busy || checking} onClick={recheckNow}>{checking ? 'Checking…' : 'Recheck agents'}</button>
            {resetFor !== resetKey && <button type="button" disabled={resetBlocked} onClick={() => setResetFor(resetKey)}>Reset workspace…</button>}</div>
          {resetFor === resetKey && <><p>Reset saved names and group selection for every agent on <span className="mono" title={project}>{project && tilde(project)}</span>? Live agents will appear with their default names. Files, commits, running CLIs and command history are kept.</p>
            <div className="pane-buttons"><button type="button" disabled={resetBlocked} onClick={() => void resetWorkspace()}>Confirm workspace reset</button>
            <button type="button" disabled={busy} onClick={() => setResetFor(null)}>Keep configuration</button></div></>}</div>}
        {takeSteps.length ? <TakeControl key={JSON.stringify([project, takePlan, viewEpoch])} worktree={project ? tilde(project) : 'server-wide manual input'} steps={takeSteps} disabled={busy} onConfirm={() => void takeControl(takePlan)}
          onPause={owned.some((r) => r.status !== 'paused') ? () => { for (const run of owned.filter((r) => r.status !== 'paused')) void action(run, 'pause'); } : undefined} />
          : <p className="fine">No controller run, uncertain delivery or earlier manual input needs takeover.
            {liveManual && ' Active typing still holds automation; an action’s acknowledgement stops and records it.'}</p>}
        {project && <><section className="access-section" aria-label="Workflow"><h3>Controller <span className="muted">· this checkout</span></h3>
          {/* The run's status and next step are in the workbench toolbar; its details are in the Run panel. */}
          {owned[0] && <p className="fine">The controller holds this checkout ({owned[0].status}). <button type="button" className="quiet inline-link" onClick={() => openRun()}>Show run details</button></p>}
          {latestRun && !owned.some((r) => r.id === latestRun.id) && <details className="panel latest-run" open={latestOpen} onToggle={(e) => setLatestOpen(e.currentTarget.open)}>
            <summary><h2>Last command the controller drove</h2><span className={`badge ${latestRun.status === 'stopped' ? 'warning' : ''}`}>{latestRun.status === 'stopped' ? 'CONTROL RETURNED TO YOU' : latestRun.status.toUpperCase()} · {latestRun.automaticTurns}/{latestRun.turnLimit} automatic turns</span></summary>
            <p className="muted">{latestRun.participants.map((p) => p.label).join(' ⇄ ')}{latestRun.implementation ? ` (group "${latestRun.implementation.group.name}")` : latestRun.planning ? ` (planning group "${latestRun.planning.group.name}")` : latestRun.pairId ? ` (group "${latestRun.pairId}")` : ' (single-agent turn)'} · {latestRun.reason} · {timeOf(latestRun.updatedAt)}</p>
            <HandoffProgress run={latestRun} />
            {latestRun.planning && <details><summary>Retained plan and authorization</summary>
              <PlanningProgress token={token} run={latestRun} disabled refresh={refresh} onMessage={setMessage} onStop={() => {}} /></details>}
          </details>}
          {!owned.length && !latestRun && <p className="fine">The controller is not driving this checkout: no command is in flight, and nothing it drove earlier involves the agents shown here.</p>}
        </section>
        <section className="access-section" aria-label="Action readiness"><h3>Action readiness</h3>
          <p className="fine">{!composer ? 'No action is available for this checkout.' : 'Readiness is checked next to each action, in one acknowledgement that also lists everything proceeding would override. Nothing here is required first; this panel explains why something is held.'}</p>
          {composer && <button type="button" className="quiet" onClick={readinessHere ? returnToAction : showControlSurface}>{readinessHere ? 'Return to action' : tab !== 'console' ? 'Go to Console' : 'Show Control'}</button>}
        </section></>}
      </section>
      </>}
      {(workspaceError || card?.gitError) && <p className="notice error" role="alert">{tilde(workspaceError || card?.gitError || '')} Recheck before starting.</p>}
      {setupHold && <p className="notice">{setupHold.reason}</p>}
      {unknownRequest && <div className="notice error" role="alert">Request {unknownRequest} has an uncertain HTTP result. Inspect its server run and the terminal; do not resend it.
        Check the terminal; the next action’s acknowledgement, or Take control in Control access, clears this warning.</div>}
      {!!resetAgents.length && <section className="notice" aria-label="Agent identity changed">
        <p>{owned.length ? 'CLI identity changed for' : 'Workspace reset required for'} {resetAgents.map((s) => s.label).join(', ')}. A saved CLI identity is outdated. Inspect these panes and confirm the intended CLIs are running.</p>
        {owned.length ? <p>The controller is still driving the agents in this checkout. Pause it in Control access, inspect every participant, then take control. A restarted CLI in the same pane and directory will then be rediscovered automatically, keeping names and group settings.</p>
          : <p>The controller is not driving this checkout, so there is nothing to pause or take over. This pane still cannot be matched to its saved identity. Inspect it before resetting the workspace configuration, then confirm readiness before sending again.</p>}
        {setupHeld && <p>A setup operation still owns this checkout. Reconcile it in Projects before resetting.</p>}
        <p>Recheck, or reset the workspace, in Control access.</p>
      </section>}
      {!!unknownAgents.length && <div className="notice">The host cannot confirm the CLI process for {unknownAgents.map((s) => s.label).join(', ')}. Recheck before sending.</div>}
      {transportHold && !owned.length && <div className="notice">An older uncertain delivery holds this workspace. Inspect its terminals and any partially typed input; the next action’s acknowledgement, or Take control in Control access, releases it. Nothing is replayed.</div>}
      {feedback}
      {!projectSessions.length && <section className="panel empty-console"><h2>No eligible agents here yet</h2>
        <p className="muted">{missingTree ? <>This worktree is no longer available. Choose another worktree in {selectedProject.name}.</> : selectedProject?.error ?? selectedTree?.error ?? card?.agents.find((agent) => agent.reason && (agent.kind === 'codex' || agent.kind === 'claude'))?.reason ?? (project ? <>Start coding CLIs in <span className="mono" title={project}>{tilde(project)}</span>, then Recheck in Projects. Collaborators need the same directory. No registration is needed.</> : 'Choose a project and worktree with running coding agents. Nothing is sent until you explicitly start work.')}</p>
        <button type="button" className="primary" onClick={() => showTab('workspaces')}>Open Projects</button></section>}
      {!!projectSessions.length && <>
        {/* One toolbar: the next run's settings (or the owned run's status and next step), then the agent selector and view switches. */}
        <div className="workbench-toolbar">
          <div className="toolbar-group">
            {runStatusBar}
            <RunSettingsRow settings={settings} git={git} sessions={sessions} notice={settingsNotice} owned={!!ownedRun} agentsOpen={agentsOpen} onAgentsToggle={() => setAgentsOpen(!agentsOpen)} onPhase={setPhase} />
          </div>
          {/* The one agent selector: the shown terminal and the Control recipient together. It never selects the keyboard writer. */}
          <div className="toolbar-group stage-target"><span className="agent-group" title={pair ? pair.sessions.map((id) => sessions.find((s) => s.id === id)?.label ?? id).join(' ⇄ ') : undefined}>{pair ? `${pair.name}:` : 'No group'}</span>
          <nav className="agent-tabs" aria-label="Agent">{visible.map((s) => <button key={s.id} className={s.id === displayed ? 'selected' : ''} aria-pressed={s.id === displayed} onClick={() => select(s.id)}>
            <Icon badge={statuses.get(s.id)?.badge ?? 'unknown'} />{s.label}</button>)}</nav>
          <div className="row-tools">
            {/* Outside Plan: which surface the frame shows. Switching is view state only; it clears confirmations and sends nothing. */}
            {merged && <div className="segmented surface-switch" role="group" aria-label="Terminal or Control">
              <button type="button" className={surface === 'terminal' ? 'selected' : 'quiet'} aria-pressed={surface === 'terminal'} onClick={() => setSurface('terminal')}>Terminal</button>
              <button type="button" className={surface === 'control' ? 'selected' : 'quiet'} aria-pressed={surface === 'control'} onClick={() => setSurface('control')}>Control</button></div>}
            {/* Parallel/Focus applies to both surfaces: Focus shows one terminal and follows the working agent with Control too. */}
            <div className="segmented" role="group" aria-label="Pane layout">
              <button className={layout === 'parallel' ? 'selected' : 'quiet'} aria-pressed={layout === 'parallel'} onClick={() => chooseLayout('parallel')}>Parallel</button>
              <button className={layout === 'focus' ? 'selected' : 'quiet'} aria-pressed={layout === 'focus'} onClick={() => chooseLayout('focus')}>Focus</button></div>
            {/* Plan only. Wide screens (CSS): where the one control pane sits. */}
            {!merged && <div className="segmented control-placement" role="group" aria-label="Control pane placement">
              <button className={controlPlacement === 'below' ? 'selected' : 'quiet'} aria-pressed={controlPlacement === 'below'} onClick={() => chooseControlPlacement('below')}>Control below</button>
              <button className={controlPlacement === 'side' ? 'selected' : 'quiet'} aria-pressed={controlPlacement === 'side'} onClick={() => chooseControlPlacement('side')}>Control beside</button></div>}
            {/* Plan only. Phones (CSS): the same control pane as a bottom drawer. */}
            {!merged && <button type="button" ref={drawerToggle} className="quiet drawer-toggle" aria-expanded={controlDrawer} aria-controls="altcli-control"
              onClick={() => toggleDrawer(!controlDrawer)}>{controlDrawer ? 'Close control drawer' : 'Open control drawer'}</button>}</div>
          </div>
        </div>
        <RunSettingsEditor settings={settings} git={git} members={members} sessions={sessions} displayed={current?.id} disabled={busy || !!sharedReason} notice={settingsNotice} projectName={selectedProject?.name} />
        {ownedRun && <div id="run-panel" ref={runPanel} className="panel run-panel" hidden={!runOpen}>{runCards}</div>}
        {/* The selected checkout's agents, the same checkout the Console shows. Each control exists once: status resets are confirmed in Control access. */}
        <section id="checkout-agents" className="panel status" aria-labelledby="agents-heading" hidden={!agentsOpen}>
          <div className="section-heading"><h2 id="agents-heading">Agents in this checkout</h2>
            <span className="muted">{project ? <span className="mono" title={project}>{tilde(project)}</span> : 'No checkout selected'} · {projectSessions.length}</span></div>
          {projectSessions.length ? <div className="table-scroll"><table><thead><tr><th>Agent</th><th>State</th><th>Detail</th><th>When</th></tr></thead>
            <tbody>{projectSessions.map((s) => { const status = statuses.get(s.id)!;
              return <tr key={s.id}><td>{s.label} <small className="mono muted">{s.agentType}</small></td>
                <td><span className="state"><Icon badge={status.badge} />{badgeText(status.badge)}</span></td>
                <td className="command-text">{status.detail}
                  {canResetStatus(s) && <div className="muted">Reset status in Control access.</div>}
                </td><td className="mono muted">{status.when ? timeOf(status.when) : ''}</td></tr>; })}</tbody></table></div>
            : <p className="muted">No eligible agents in this checkout yet. Coding CLIs running in its directory appear here after a Recheck.</p>}
        </section>
        {/* Watch zone: a recessed stage of terminal captures. Commands sit under each capture or below the stage, never over it. */}
        {/* Outside Plan this is one frame: the switch shows the terminals or Control, and the hidden surface stays mounted. */}
        <div className={`workbench${merged ? ` merged ${surface}` : controlPlacement === 'side' ? ' side' : ''}`}>
        <div className="terminal-stage" ref={stage}>
        <h2 className="sr-only">Terminals</h2>
        {/* With Control shown, the selected agent's status stays on screen. */}
        {merged && surface === 'control' && current && currentStatus && <div key={current.id} className={`stage-status ${currentStatus.badge}`} role="group" aria-label={`${current.label} status`}>
          <ActivitySummary status={currentStatus} canReset={canResetStatus(current)} />
          <button type="button" className="quiet inline-link" onClick={() => showAgentTerminal(current.id)}>Show {current.label} terminal</button></div>}
        <section className={`panes ${layout}`} aria-label="Agent output" hidden={!showTerminals}>{visible.map((s) => {
          const snapshot = state.snapshots.find((p) => p.agentId === s.id);
          const execution = state.executions.find((e) => e.agentId === s.id);
          const ended = state.turns.find((t) => t.agentId === s.id && t.receivedAt >= s.registeredAt);
          // While this pane has a command in flight, an older accepted outcome must not look like that command's result. A
          // participant whose turn is over keeps its label (an objection reason stays readable while the partner corrects).
          const visibleOutcome = !execution || ended?.commandId === execution.commandId ? ended : undefined;
          const status = statuses.get(s.id)!; const activity = state.activities?.find((a) => a.agentId === s.id);
          const location = locationOf(s);
          return <article key={s.id} aria-label={`${s.label} pane`} hidden={layout === 'focus' && s.id !== displayed} className={`pane ${s.id === displayed ? 'active' : ''}`}>
            {/* One header row: name, status and the execution in flight, with Clear context at its end. */}
            <div className="pane-header">
              {/* A pointer shortcut for the Agent selector above, for Parallel where every card is visible. */}
              <div className="pane-heading" onClick={() => { if (s.id !== displayed) select(s.id); }}><h2><Icon badge={status.badge} />{s.label}</h2><span className="mono muted pane-meta">{s.agentType}{location ? ` · ${location}` : ''}</span>
                <div className={`pane-status${['attention', 'interrupted', 'unknown'].includes(status.badge) ? ' wrap' : ''}`}>
                  <ActivitySummary status={status} canReset={canResetStatus(s)} />
                </div>
                {execution && <span className="badge">{execution.status.toUpperCase()}</span>}</div>
              <ClearContext token={token} agent={s} activity={activity} reasonShown={inputBlocks.has(s.id)} busy={busy} viewKey={viewKey} override={checkpointOverride} submit={guarded} refresh={refresh} onUncertain={setUnknownRequest}
                blocked={!state.inputEnabled ? 'Read-only console: input is disabled.' : stale || checking ? 'Wait for the console to refresh.'
                  : setupHold?.reason || inputBlocks.get(s.id) || cardReason(s) || (owned.length ? 'Let the run finish or take control in Control access before clearing context.'
                  : transportHold || unknownRequest ? 'Inspect and reconcile the uncertain delivery in Control access first.' : '')} /></div>
            {inputBlocks.has(s.id) && <p className="notice" role="status">{inputBlocks.get(s.id)}</p>}
            {visibleOutcome?.outcome && <div className={`outcome ${visibleOutcome.outcome}`}>{visibleOutcome.outcome}: {visibleOutcome.reason}</div>}
            {config?.terminalEnabled && s.registrationId ? <NativeTerminal ref={handle => {if(handle)terminals.current.set(s.id,handle);else terminals.current.delete(s.id);}} token={token} target={{agentId:s.id,registrationId:s.registrationId}} clientInstanceId={clientInstanceId} viewEpoch={viewKey} label={s.label} capturedAt={snapshot?.capturedAt} inputEnabled={state.inputEnabled}
              workspace={s.worktree?.root ?? s.repository} imagesSupported={s.agentType === 'claude' || s.agentType === 'codex'}
              holder={keyboardHolder} cliChanged={state.instances.find((i) => i.agentId === s.id)?.status === 'replaced'} held={manualHeld} refresh={refresh} fallback={<Output label={`${s.label} output`} memoryKey={`scroll:${ws}:${s.id}`} text={(snapshot?.status === 'unavailable' ? snapshot.error : snapshot?.text) || 'Waiting for a capture'} />} /> : <Output label={`${s.label} output`} memoryKey={`scroll:${ws}:${s.id}`} text={(snapshot?.status === 'unavailable' ? snapshot.error : snapshot?.text) || 'Waiting for a capture'} />}
            {/* A tmux-style status line: the boundary between the capture above and any command section below. */}
            <div className="pane-footer"><span className="mono">{s.identity.paneId}</span><span>{(!config?.terminalEnabled || !s.registrationId) && snapshot ? `Captured ${new Date(snapshot.capturedAt).toLocaleTimeString()}` : ''}</span></div>
          </article>;
        })}</section>
        </div>
        <section ref={controlPane} id="altcli-control" tabIndex={-1} className={`control-pane${controlDrawer && !merged ? ' drawer' : ''}`} aria-label="Control" hidden={!showControl}
          onKeyDown={(e) => { if (controlDrawer && !merged && e.key === 'Escape') { e.stopPropagation(); toggleDrawer(false); } }}>
          {/* Parallel shows every agent's controls; Focus shows the selected recipient. Plan setup addresses the whole group. */}
          <div className="control-heading"><h2>Control{(phase === 'plan' && !inputRun) || layout === 'parallel' ? <span className="control-recipient"> · All agents</span> : current && <span className="control-recipient"> · {current.label}</span>}</h2>{controlDrawer && !merged && <button type="button" className="quiet drawer-close" onClick={() => toggleDrawer(false)}>Close drawer</button>}</div>
          <div className="control-body">
          {stageAvailable && !git?.integration && phase === 'implementation' && !inputRun && <div className="segmented" role="group" aria-label="Relay mode">
            <button type="button" className={taskStage ? 'quiet' : 'selected'} aria-pressed={!taskStage} onClick={() => setTaskStage(false)}>Commit relay</button>
            <button type="button" className={taskStage ? 'selected' : 'quiet'} aria-pressed={taskStage} onClick={() => setTaskStage(true)}>Stage relay</button>
          </div>}
          {stageEligible && !stageAvailable && phase === 'implementation' && !inputRun && !!members.length && (git?.integration || members.length === 2) && <p className="fine">{!state.legacyEnabled
            ? <>Stage relay is disabled on this host (<span className="mono">ALTCLI_ENABLE_LEGACY_RELAY=false</span>). Remove that line or set it to true, then restart the host.</>
            : pair?.sessions.length === 2 ? <>Choose Peer relay in Settings to use Stage relay.</>
            : <>Stage relay on <span className="mono">{git?.branch}</span> needs a two-member group. Select two agents in Projects.</>}</p>}
        {phase === 'plan' && !inputRun && <PlanSetup {...common} viewEpoch={viewEpoch} group={pair && members.length ? pair : undefined} settings={planSettings} displayed={current?.id}
          blockedReason={sharedReason || cardReason(current)} draftKey={`plan:${scope}`} />}
        {(inputRun || (phase === 'implementation' && actionable)) && <section>
          <div className={`control-agents ${layout}`}>{visible.map((agent) => {
            const active = agent.id === displayed, status = statuses.get(agent.id)!;
            const activate = () => { if (!active) select(agent.id); };
            return <section key={agent.id} className={`control-agent${active ? ' active' : ''}`} hidden={layout === 'focus' && !active}
              onFocusCapture={activate} onPointerDownCapture={activate}>
              <div className="control-agent-heading"><button type="button" className="quiet" aria-label={`Select ${agent.label} controls`} aria-pressed={active} onClick={activate}><Icon badge={status.badge} />{agent.label}</button>{(!active || !merged) && <span className="muted">{badgeText(status.badge)}</span>}</div>
              {inputRun && <InteractionComposer token={token} state={state} run={inputRun} agent={agent} draftKey={`draft:${scope}:${agent.id}`} disabled={busy || stale || setupHeld || !state.inputEnabled || !!identityBlockedReason || !!cardReason(agent)} viewEpoch={viewEpoch} refresh={refresh} onSent={showActiveTerminal} active={active} override={inputOverride} />}
              {inputRun && active && override && <TakeControlHere key={viewEpoch} override={override} open={inputRun.status !== 'running'} disabled={busy || stale || !state.inputEnabled} submit={guarded} onMessage={setMessage} onDone={recheckAll} />}
              {actionable && !inputRun && <PaneActions {...common} onSent={() => { if (taskStage) setTaskStage(false); showActiveTerminal(); }} group={pair} agent={agent} settings={implementationSettings} blockedReason={implementationReason || cardReason(agent)} viewEpoch={viewEpoch} draftKey={`draft:${scope}:${agent.id}`} consent={active ? consent : ''} active={active} />}
            </section>;
          })}</div>
        </section>}
          </div>
        </section>
        </div>
        <details className="history" open={historyOpen} onToggle={(e) => setHistoryOpen(e.currentTarget.open)}><summary>Command history</summary>
          <div className="history-tools">
            <span className="muted">Commands on <span className="mono">{project ? nameOf(project) : 'this checkout'}</span></span>
            <button type="button" className="quiet" aria-label="Toggle history order" onClick={() => setHistoryOrder((o) => o === 'desc' ? 'asc' : 'desc')}>{historyOrder === 'desc' ? 'Newest first ↓' : 'Oldest first ↑'}</button>
            <button type="button" className="quiet" disabled={busy || !project} title="Download this worktree’s runs, turns and handoff journal (reviewed ranges, findings, plans, reported checks, archived handoff patches) as JSON. Cloning the repository does not recover it." onClick={() => void exportHistory()}>Export history</button>
          </div>
          {(() => {
            // Only this checkout's commands: by the run's worktree root, or by the agent's checkout for a command older than the run ledger.
            const rows = (state?.commands ?? []).filter((c) => (c.repository ?? sessions.find((s) => s.id === c.agentId)?.repository) === project);
            if (historyOrder === 'asc') rows.reverse(); // The server supplies stable newest-first append order; reversing preserves timestamp ties.
            return rows.length ? <table><thead><tr><th>Time</th><th>Agent</th><th>Group</th><th>Command</th><th>Delivery</th></tr></thead>
              <tbody>{rows.map((c) => <tr key={c.id}><td className="mono muted">{new Date(c.createdAt).toLocaleString()}</td><td>{sessions.find((s) => s.id === c.agentId)?.label ?? c.agentId}</td>
                <td className="muted">{c.groupId ? groups.find((p) => p.id === c.groupId)?.name ?? c.groupId : ''}</td><td className="command-text">{c.text}</td><td>{c.status}</td></tr>)}</tbody></table>
              : <p className="empty-history">No commands on this checkout yet.</p>;
          })()}
          {!!state.interactions?.some((r) => r.repository === project) && <details><summary>Terminal input history</summary><ul>{state.interactions.filter((r) => r.repository === project).map((r) => <li key={r.input.requestId}>{r.input.agentId} · {r.input.purpose} · {r.status}: <span className="command-text">{r.input.text ?? r.input.key}</span>{r.error && ` — ${r.error}`}</li>)}</ul></details>}
          </details>
      </>}
    </div>
    <div className="section-panel" hidden={tab !== 'settings'}>
      {/* Both sections stay mounted, so switching keeps unsaved profile edits. */}
      <nav className="section-tabs settings-tabs" aria-label="Settings sections">
        <button type="button" className={settingsTab === 'preferences' ? 'selected' : ''} aria-pressed={settingsTab === 'preferences'} onClick={() => setSettingsTab('preferences')}>Console preferences</button>
        <button type="button" className={settingsTab === 'host' ? 'selected' : ''} aria-pressed={settingsTab === 'host'} onClick={() => setSettingsTab('host')}>Host configuration</button></nav>
      {state && <section className="panel" aria-label="Console preferences" hidden={settingsTab !== 'preferences'}>
        <div className="section-heading"><h2>Console preferences</h2><span className="badge">THIS PAGE</span></div>
        <p className="muted">Preferences for this browser page. They never start work on their own.</p>
        <p className="fine">Launch profiles live with their agents: worktree agents&apos; in{' '}
          <button type="button" className="inline-link" onClick={() => { setAgentKind('workspace'); setWorkspaceSection('profiles'); showTab('agents'); }}>Agents → Workspace agents → Profiles</button>,
          Helper&apos;s in{' '}<button type="button" className="inline-link" onClick={() => { setAgentKind('helper'); setHelperSection('profiles'); showTab('agents'); }}>Agents → Helper → Profiles</button>{' '}
          and the Background assistant&apos;s in{' '}
          <button type="button" className="inline-link" onClick={() => { setAgentKind('background'); setBackgroundSection('profiles'); showTab('agents'); }}>Agents → Background assistant → Profiles</button>.</p>
        <label className="readiness"><input type="checkbox" aria-label="Stay unlocked on this device" checked={stayUnlocked} onChange={(e) => rememberToken(e.target.checked)} />
          Stay unlocked on this device: keep the host access token in this browser so reopening the page does not ask for it. Anyone who can use this browser profile can then open the console; the host still checks the token on every request. <strong>Lock</strong> always forgets the token.</label>
      </section>}
      <section className="panel settings-panel" aria-label="Host configuration" hidden={settingsTab !== 'host'}>
        <div className="section-heading"><h2>Host configuration</h2><span className="badge">READ AT START</span></div>
        <p className="muted">These values come from environment variables when the host starts (<span className="mono">web/.env.local</span> written by <span className="mono">node scripts/setup.mjs</span>, or the shell). Change one there and restart the host; this page shows what is in effect now. Each row names its variable.</p>
        {configError && <p className="notice error" role="alert">{configError}</p>}
        {config && <div className="table-scroll"><table><thead><tr><th>Setting</th><th>Value</th><th>Variable</th></tr></thead><tbody>
          {([
            ['tmux binary', config.tmuxPath ? config.tmuxBin === config.tmuxPath ? config.tmuxPath : `${config.tmuxBin} → ${config.tmuxPath}` : `${config.tmuxBin} (not found on PATH)`, 'ALTCLI_TMUX_BIN', 'tmux from PATH'],
            ['tmux socket', config.tmuxSocket ?? 'tmux default', 'ALTCLI_TMUX_SOCKET', `tmux's default socket`],
            ['Data store', config.dataDir, 'ALTCLI_DATA_DIR', '~/.local/share/altcli/<mode>'],
            ['Task worktrees', config.worktreeDir, '', '~/.altcli/<repo>/<branch>'],
            ['Integration branches', `${[...new Set([...config.integrationBranches, 'main'])].join(', ')} + each project's default branch`, 'ALTCLI_INTEGRATION_BRANCHES', 'main, master'],
            ['Adapter', config.mode === 'mock' ? 'mock (simulated panes)' : 'tmux', 'ALTCLI_ADAPTER', 'tmux'],
            ['Native terminals', config.terminalEnabled ? 'enabled' : 'disabled', 'ALTCLI_ENABLE_TERMINAL', 'false'],
            ['Agent launch', config.launchEnabled ? 'enabled' : 'disabled', 'ALTCLI_ENABLE_AGENT_LAUNCH', 'false'],
            ...(config.terminalEnabled ? [
              ['Keyboard scope', 'Input stays on the original pane. Its verified worktree stays held until stop and reconciliation; unverified and older periods hold every worktree', '', 'worktree; global fallback'],
              ['Terminal limits', `${TERMINAL_LIMITS.hostConnections} connections per host, ${TERMINAL_LIMITS.sessionConnections} per session; ${TERMINAL_LIMITS.inputFrame / 1024} KiB input frames, 256 KiB paste; ${TERMINAL_LIMITS.outputHigh / 1024 / 1024} MiB output credit; ${TERMINAL_LIMITS.ticketMs / 1000} s ticket, ${TERMINAL_LIMITS.leaseMs / 1000} s heartbeat lease`, '', 'fixed'],
            ] : []),
            ['Console input', config.inputEnabled ? 'enabled' : 'read-only', 'ALTCLI_ENABLE_INPUT', 'true'],
            ['Stage relay', config.legacyEnabled ? 'enabled on task branches, main and the recorded default' : 'disabled', 'ALTCLI_ENABLE_LEGACY_RELAY', 'true'],
            ['Allowed origins', config.allowedOrigins.join(', '), 'ALTCLI_ALLOWED_ORIGINS', 'http://127.0.0.1:8787, http://localhost:8787'],
            ['Claude config', config.claudeConfigDir, 'CLAUDE_CONFIG_DIR', '~/.claude'],
            ['Codex home', config.codexHome, 'CODEX_HOME', '~/.codex'],
          ] as [string, string, string, string][]).map(([name, value, variable, fallback]) => <tr key={name}><td>{name}</td><td className="mono command-text">{tilde(value)}</td>
            <td className="muted">{variable ? <><span className="mono">{variable}</span>{config.environment.includes(variable) ? ' (set)' : <> · default {fallback}</>}</> : `built in · ${fallback}`}</td></tr>)}
        </tbody></table></div>}
        {!config && !configError && <p className="muted">Reading the host configuration…</p>}
      </section>
    </div>
    <div className="section-panel" hidden={tab !== 'agents'}>
      <nav className="section-tabs settings-tabs agent-kinds" aria-label="Agent kinds">
        {AGENT_KINDS.map(([id, name]) => <button type="button" key={id} className={agentKind === id ? 'selected' : ''} aria-pressed={agentKind === id} onClick={() => setAgentKind(id)}>
          {name}{id === 'background' && !!unseenAttention && <> <span className="badge warning">{unseenAttention}</span><span className="sr-only"> not seen</span></>}</button>)}</nav>
      <div hidden={agentKind !== 'workspace'}>
        <nav className="section-tabs settings-tabs" aria-label="Workspace agent sections">
          {WORKSPACE_SECTIONS.map(([id, name]) => <button type="button" key={id} className={workspaceSection === id ? 'selected' : ''} aria-pressed={workspaceSection === id} onClick={() => setWorkspaceSection(id)}>{name}</button>)}</nav>
        {/* Rendered only while shown: it repeats Console's agent status text, which must not exist twice in the page. */}
        {tab === 'agents' && agentKind === 'workspace' && workspaceSection === 'inventory' && <section className="panel" aria-label="Workspace agent inventory">
          <div className="section-heading"><h2>Agents in the selected checkout</h2></div>
          {project && <p className="mono" title={project}>{tilde(project)}</p>}
          {!project ? <p>No checkout is selected. Choose a worktree in Projects.</p>
            : !projectSessions.length ? <p>No agents are in this checkout. Launch agents or start coding CLIs there from Projects, then Recheck.</p>
            : <ul className="agent-inventory" aria-label="Agents in the selected checkout">{projectSessions.map((s) => { const status = statuses.get(s.id); return <li key={s.id}>
              <div><Icon badge={status?.badge ?? 'unknown'} /> <strong>{s.label}</strong> <span className="muted">{s.agentType} · {badgeText(status?.badge ?? 'unknown')}</span></div>
              {status?.detail && <p className="fine">{status.detail}</p>}
              <button type="button" className="quiet" onClick={() => showAgentTerminal(s.id)}>Show {s.label} in Console</button></li>; })}</ul>}
          <div className="pane-buttons"><button type="button" className="quiet" onClick={() => showTab('workspaces')}>Choose another worktree in Projects</button></div>
          <p className="fine">Viewing this list changes nothing. Names, membership and launches stay in Projects; instructions stay in Console.</p>
        </section>}
        {/* Stays mounted, so switching keeps unsaved profile edits. */}
        <div hidden={workspaceSection !== 'profiles'}>
          {state && <LaunchProfiles key={profilesVersion} token={token} enabled={config?.launchEnabled === true && state.inputEnabled === true} />}
          <p className="fine">These profiles launch worktree agents from Projects. Helper and the Background assistant keep their own profiles.</p>
        </div>
      </div>
      <div hidden={agentKind !== 'helper'}>
      <nav className="section-tabs settings-tabs" aria-label="Helper sections">
        {HELPER_SECTIONS.map(([id, name]) => <button type="button" key={id} className={helperSection === id ? 'selected' : ''} aria-pressed={helperSection === id} onClick={() => setHelperSection(id)}>{name}</button>)}</nav>
      <div hidden={helperSection === 'guide'}>
        {globalOpened && <GlobalAI token={token} clientInstanceId={clientInstanceId} section={helperSection} onSection={setHelperSection}
          profilesVersion={profilesVersion} holds={manualHolds} onOpenHold={root => root ? openWorktreeAccess(root) : openAccess()} />}
        {/* Keep this editor's draft across tabs and kinds; reentering Helper's Profiles section reads saved profiles again. */}
        {state && helperSection === 'profiles' && <GlobalAISettings token={token} config={config} enabled={config?.launchEnabled === true && state.inputEnabled === true}
          onSaved={() => setProfilesVersion(v => v + 1)} />}
      </div>
      <section className="panel about" aria-label="How this works" hidden={helperSection !== 'guide'}>
        <div className="section-heading"><h2>How this works</h2></div>
        <p>Choose a worktree and agent in Console. <strong>Plan</strong> prepares a document for approval. In <strong>Implementation</strong>, confirm readiness and send an instruction or request a review.</p>
        <p>On main or the default branch, <strong>Stage-relay review</strong> reviews uncommitted changes. You make the final commit. On a task branch, two peers can choose Stage relay or review a handoff commit.</p>
        <p>Switching views never sends a command. If a run pauses, inspect the agents in <strong>Control access</strong> before continuing or taking control. Closing the browser leaves the workers running.</p>
      </section>
      </div>
      <div hidden={agentKind !== 'background'}>
        <nav className="section-tabs settings-tabs" aria-label="Background assistant sections">
          {BACKGROUND_SECTIONS.map(([id, name]) => <button type="button" key={id} className={backgroundSection === id ? 'selected' : ''} aria-pressed={backgroundSection === id} onClick={() => setBackgroundSection(id)}>{name}</button>)}</nav>
        {tab === 'agents' && agentKind === 'background' && backgroundSection !== 'profiles'
          && <BackgroundAssistant token={token} section={backgroundSection} feed={state.attention} stale={stale} onOpen={openDestination} onChanged={refresh} />}
        {backgroundSection === 'profiles' && <GlobalAISettings purpose="background" token={token} config={config} enabled={config?.launchEnabled === true && state.inputEnabled === true}
          onSaved={() => {}} />}
      </div>
    </div>
    </>}
  </main></HomeContext.Provider></MemoryContext.Provider>;
}
