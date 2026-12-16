'use client';
import { CommandActivityContext, CommandButton, CommandStatus, useCommandList } from './CommandActivity';
import { RecoveryDialog } from './RecoveryDialog';
import { BlockedHandoff } from './BlockedHandoff';
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { CommandRecord, HostConfig, HostPreferenceUpdate, SessionRegistration } from '../contracts/api';
import type { AgentActivity, HistoryExport, ManagedSession, RelayRun, Workspace, WorkspaceDiscovery, WorkspaceResetResult, WorkflowState } from '../contracts/workflow';
import type { CollaborationPreferences, PhasePreferences, ProjectWorktree } from '../contracts/projects';
import { TERMINAL_LIMITS, type InterruptInput, type InterruptReceipt } from '../contracts/terminals';
import { api, HttpError } from '../client/api';
import { revokePreviews } from '../client/attachments';
import { abortUploads } from './AttachmentTray';
import { MemoryContext, useRemembered, type PageMemory } from '../client/memory';
import { HomeContext, tildify } from '../client/home';
import { nameOf, workspaceKey, Workspaces, type ConsoleAgentLink, type ProjectReveal } from './Workspaces';
import { HandoffProgress, RunPolicy } from './Implementation';
import { PlanningProgress } from './PlanningProgress';
import { PaneActions } from './PaneActions';
import { ClearContext } from './ClearContext';
import { CliInstallations, cliNames } from './CliInstallations';
import type { CliInstallation, CliName, CliUpgrade } from '../contracts/cli-defaults';
import { LaunchProfiles } from './LaunchProfiles';
import { GlobalAISettings } from './GlobalAISettings';
import { GlobalAI, type HelperSection } from './GlobalAI';
import { BackgroundAssistant } from './BackgroundAssistant';
import type { AttentionDestination } from '../contracts/attention';
import { syncBrowserTheme } from '../client/theme-choice';
import { ThemePicker } from './ThemePicker';
import { NativeTerminal, type NativeTerminalHandle } from './NativeTerminal';
import { keyboardOwnerOf } from './KeyboardSelector';
import { Acknowledgement, clearHolds, holdConsequences, holdKey, overrideKey, TakeControlHere, type Holds, type Override } from './Holds';
import { manualInputSummary } from '../core/input-scope';
import { Glyph, HelpTip, IconButton, StatusIcon } from './Hint';
import { PlanSetup } from './PlanSetup';
import { CheckpointControls, InteractionComposer } from './InteractionControls';
import { DEFAULT_PREFERENCES, RunSettingsEditor, RunSettingsRow, useRunSettings, type Phase, type SaveResult } from './RunSettings';
import { runStatus } from '../core/run-status';
import { MANUAL_ACKNOWLEDGEMENT, TakeControl } from './ControlAccess';
import { controlItems, reviewOnNextAction } from '../core/control-items';
import { PhoneNotices } from './PhoneNotices';
import { worktreeHolds } from '../core/worktree-holds';
const LAYOUT = 'altcli.paneLayout';
const ACTIVITY_PLACEMENT = 'altcli.activityPlacement';
const CONTROL_PLACEMENT = 'altcli.controlPlacement';
const CONTROL_COLLAPSED = 'altcli.controlCollapsed';
type ControlPlacement = 'above' | 'below' | 'left' | 'right';
type ActivityPlacement = 'above' | 'between' | 'below';
type PanelName = 'Activity' | 'Agents' | 'Control';
type PaneLayout = 'focus' | 'parallel' | 'stacked';

function PaneLayoutIcon({ layout }: { layout: PaneLayout }) {
  const width = layout === 'parallel' ? 9 : 22;
  const height = layout === 'stacked' ? 7 : 18;
  return <svg aria-hidden="true" width="22" height="18" viewBox="0 0 26 22" fill="none" stroke="currentColor" strokeWidth="2">
    <rect x="2" y="2" width={width} height={height} rx="1.5" />
    {layout !== 'focus' && <rect x={24 - width} y={20 - height} width={width} height={height} rx="1.5" />}
  </svg>;
}

const WORKSPACE = 'altcli.workspace';
/** Off by default: with the preference on, the token is kept in this browser so reopening the page unlocks without typing it. */
const STAY_UNLOCKED = 'altcli.stayUnlocked';
const SAVED_TOKEN = 'altcli.token';
const timeOf = (iso: string) => new Date(iso).toLocaleTimeString();
type ConsolePanel = 'agents' | 'settings' | 'access' | null;
type Tab = 'console' | 'workspaces' | 'agents' | 'settings';
/** Agents holds three kinds, each with its own profiles: workspace agents, the one global Helper and the one global Background assistant. */
export type AgentKind = 'workspace' | 'helper' | 'background' | 'installations';
const AGENT_KINDS: [AgentKind, string][] = [['workspace', 'Workspace agents'], ['helper', 'Helper'], ['background', 'Background assistant'], ['installations','CLI installations']];
type WorkspaceSection = 'inventory' | 'profiles';
const WORKSPACE_SECTIONS: [WorkspaceSection, string][] = [['inventory', 'Inventory'], ['profiles', 'Profiles']];
const HELPER_SECTIONS: [HelperSection, string][] = [['chat', 'Chat'], ['session', 'Session'], ['profiles', 'Profiles'], ['evidence', 'Evidence'], ['guide', 'Guide']];
type BackgroundSection = 'attention' | 'activity' | 'log' | 'profiles' | 'settings';
const BACKGROUND_SECTIONS: [BackgroundSection, string][] = [['attention', 'Attention'], ['activity', 'Activity'], ['log', 'Log'], ['profiles', 'Profiles'], ['settings', 'Settings']];
/** The selected workspace card and the checkout it belongs to; the console shows the agents registered on that checkout. */
interface WorkspaceChoice { key: string; root: string; projectId?: string }
/** What one Take control confirmation clears, with the identities its requests are checked against. */
interface TakePlan { request: string | null; runs: { id: string; commandId: string; status: string; label: string }[]; delivery: string | null; manual: { id: string; revision: number }[] }
interface AgentStatus { badge: AgentActivity['state'] | 'sending' | 'pending' | 'waiting' | 'attention' | 'connected' | `last-${NonNullable<AgentActivity['lastReported']>}`; detail: string; when: string | null }
/** Native activity stays visible; an inactive peer may wait on another participant's current relay turn. */
function statusOf(agent: SessionRegistration, run: RelayRun | undefined, state: WorkflowState): AgentStatus {
  const controller = controllerStatusOf(agent, run, state);
  const activity = state.activities?.find((a) => a.agentId === agent.id);
  if (activity && activity.state !== 'unknown') {
    if (controller.badge === 'pending' && (activity.state === 'idle' || activity.state === 'ready')) {
      return { ...controller, detail: `${controller.detail} ${activity.detail}` };
    }
    // A settled terminal does not show that its relay is paused; a working one keeps its native state, since pause does not interrupt it.
    if (run?.status === 'paused' && run.participants.some((p) => p.id === agent.id) && (activity.state === 'idle' || activity.state === 'ready')) {
      return { ...controller, detail: `${controller.detail} ${activity.detail}` };
    }
    const independent = activity.state === 'working' && !(run && ['running', 'paused', 'waiting'].includes(run.status) && run.participants.some(p => p.id === agent.id));
    return { badge: activity.state, detail: independent ? `${activity.detail} Taking control stops automation. The CLI can still be working. Inspect its terminal before starting another request.` : activity.detail, when: activity.updatedAt };
  }
  if (controller.badge === 'unknown' && activity?.state === 'unknown' && state.instances.find((i) => i.agentId === agent.id)?.status === 'current') {
    const role = run?.status === 'running' && run.participants.some(p => p.id === agent.id) ? `${controller.detail} ` : '';
    if (activity.lastReported !== undefined) return {
      badge: activity.lastReported ? `last-${activity.lastReported}` : 'connected',
      detail: role + activity.detail, when: activity.updatedAt,
    };
    return { ...controller, detail: `${role}${activity.detail} Inspect this terminal before marking the agent ready.` };
  }
  return controller;
}
/** Agent-written text may already end its sentence; never add a second period. */
const sentence = (text: string) => /[.!?]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`;
function controllerStatusOf(agent: SessionRegistration, run: RelayRun | undefined, state: WorkflowState): AgentStatus {
  if (state.instances.find((i) => i.agentId === agent.id)?.status === 'replaced') {
    return { badge: 'attention', detail: 'The CLI process changed. Inspect and reconcile any owned run. Once ownership is released, a supported CLI in the same pane and directory is rediscovered automatically. Open Control access if its identity still cannot be refreshed.', when: null };
  }
  const active = run && ['running','waiting','paused'].includes(run.status) && run.participants.some((p) => p.id === agent.id);
  if (active && run.status === 'waiting') return { badge: 'waiting', detail: run.planning && !run.planning.frozen ? run.reason : 'Publication validated. Waiting for a deliberate Next turn.', when: run.updatedAt };
  const execution = state.executions.find((e) => e.agentId === agent.id);
  const command = state.commands.find((c) => c.id === execution?.commandId);
  if (active && execution) {
    const task = execution.input.kind === 'relay' ? 'a review of the partner\'s work' : `"${execution.input.text}"`;
    const error = run.discussion?.turns?.find(t => t.agentId === agent.id)?.error;
    if (error) return { badge: 'attention', detail: error, when: run.updatedAt };
    if (run.discussion && run.status === 'running' && execution.status === 'finished')
      return { badge: 'waiting', detail: 'Answer collected. Waiting for the other agent.', when: run.updatedAt };
    if (run.planning?.step === 'drafts' && run.status === 'running' && run.planning.drafts[agent.id]?.status === 'finalized')
      return { badge: 'waiting', detail: 'Draft collected. Waiting for the other planner.', when: run.updatedAt };
    if (execution.status === 'interrupted') return { badge: 'interrupted', detail: run.reason, when: run.updatedAt };
    if (execution.terminalTurn) return { badge: 'working', detail: 'A follow-up is running in this terminal. Send an update in Control while the controller stays paused.', when: execution.terminalTurn.startedAt };
    if (run.status === 'paused') return { badge: 'attention', detail: `Controller paused. Any active worker can continue. Assigned task: ${task}. ${run.reason}`, when: run.updatedAt };
    if (execution.status === 'delivered') return { badge: 'waiting', detail: `Delivered ${task}; waiting for CLI lifecycle evidence of activity.`, when: command?.createdAt ?? null };
    if (execution.status === 'uncertain') return { badge: 'attention', detail: 'Delivery uncertain; inspect the terminal before doing anything else.', when: run.updatedAt };
    return { badge: 'sending', detail: `Being sent ${task}`, when: null };
  }
  if (active) {
    if (run.status === 'paused') return { badge: 'attention', detail: `Controller paused; nothing is being sent to this agent. ${run.reason}`, when: run.updatedAt };
    const current = state.executions.find((e) => e.runId === run.id && e.commandId === run.currentCommandId);
    const busy = run.participants.find((p) => p.id === current?.agentId);
    const peerBadge = busy && current && ['planned', 'dispatching', 'delivered'].includes(current.status) ? 'pending' : 'waiting';
    if (run.planning && !run.planning.frozen) return { badge: peerBadge, detail: `Plan: ${busy?.label ?? 'another planner'} has the only active document grant.`, when: run.updatedAt };
    // A plain Send never routes to the partner; that says nothing about its activity outside this run.
    if (current?.input.kind === 'instruction' && current.input.handoff !== true) return { badge: 'unknown', detail: `Not part of this turn. ${busy?.label ?? 'The partner'} is on a plain Send.`, when: null };
    return { badge: peerBadge, detail: `Waiting for ${busy?.label ?? 'the partner'} to finish`, when: null };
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
const badgeText = (badge: AgentStatus['badge']) => badge === 'unknown' ? 'activity unknown' : badge.replace(/^last-/, 'last seen ');
const markReadyHelp = (label: string) => `Confirm that ${label}’s terminal shows an empty prompt with no background writers.`;
const Icon = ({ badge }: { badge: AgentStatus['badge'] }) => <span className={`state-icon ${badge}`} title={badgeText(badge)} aria-hidden="true" />;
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
  return <pre ref={ref} className="terminal-capture" tabIndex={0} aria-label={label} onScroll={(e) => { const el = e.currentTarget; if (!el.clientHeight) return;
    place.current = { top: el.scrollTop, stick: el.scrollHeight - el.scrollTop - el.clientHeight < 8 }; memory.set(memoryKey, place.current); }}>{text}</pre>;
}
function DiscussionAnswers({ run, onInclude }: { run: RelayRun; onInclude: (text: string) => void }) {
  const [selected, setSelected] = useState<string[]>([]);
  const [expanded, setExpanded] = useRemembered(`answers:${run.id}`, true);
  const { answers, request } = run.discussion!;
  const settled = run.status === 'completed';
  const author = (id: string) => run.participants.find(p => p.id === id)!.label;
  return <section className="discussion-answers" aria-label="Discussion answers">
    <div className="section-heading"><h3><button type="button" className="quiet" aria-expanded={expanded} aria-controls={`answers-${run.id}`} onClick={() => setExpanded(!expanded)}>
      <span aria-hidden="true">{expanded ? '▾' : '▸'}</span> Independent answers</button></h3><span className="badge">{answers.length} / {run.participants.length}</span></div>
    <div id={`answers-${run.id}`} hidden={!expanded}>
    <p className="command-text">{request.text}</p>
    {run.participants.map(p => {
      const answer = answers.find(a => a.agentId === p.id);
      const error = run.discussion!.turns?.find(t => t.agentId === p.id)?.error;
      if (error || !answer) return <p key={p.id}>{p.label} · {error ?? 'No settled answer yet'}</p>;
      return <article key={p.id}>
        <label className="readiness"><input type="checkbox" disabled={!settled} checked={selected.includes(p.id)}
          onChange={e => setSelected(e.target.checked ? [...selected, p.id] : selected.filter(id => id !== p.id))} />Include {p.label}’s answer</label>
        <pre className="plan-document">{answer.text}</pre>
      </article>;
    })}
    {settled ? <>
      <button type="button" disabled={!selected.length} onClick={() => {
        onInclude(answers.filter(a => selected.includes(a.agentId)).map(a => `Reference from ${author(a.agentId)}:\n${a.text}`).join('\n\n'));
        setSelected([]);
      }}>Add selected answers to request</button>
      <p className="fine">Edit the request below, then choose Discuss, Plan or Implement. Adding answers sends nothing.</p>
    </> : <p role="status">{run.reason}</p>}
    </div>
  </section>;
}
/** A view and command client. There is intentionally no effect that sends another turn. */
/** `initialTab` opens a section directly; /global-ai opens Agents on Helper (`initialKind`). Otherwise Console or Projects is chosen
 * from the registered agents. */
export function Console({ initialTab, initialKind }: { initialTab?: Tab; initialKind?: AgentKind } = {}) {
  useEffect(syncBrowserTheme, []);
  // Page memory for drafts and choices. Lock replaces it: hooks that stay mounted above the unlock form must not keep old values.
  const [memory, setMemory] = useState<PageMemory>(() => new Map());
  const commands = useCommandList();
  const [awaitingStatus, setAwaitingStatus] = useState(false);
  const [clientInstanceId] = useState(() => crypto.randomUUID());
  const [token, setToken] = useState(''); const [draftToken, setDraftToken] = useState('');
  const [stayUnlocked, setStayUnlocked] = useState(false);
  const [state, setState] = useState<WorkflowState | null>(null);
  const [discovery, setDiscovery] = useState<WorkspaceDiscovery | null>(null); const [discoveryError, setDiscoveryError] = useState('');
  const [tab, setTab] = useState<Tab | null>(null); const [workspace, setWorkspace] = useState<WorkspaceChoice | null>(null);
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false); const [checking, setChecking] = useState(false);
  const [notices, setNotices] = useState<Record<string, string>>({});
  const [refused, setRefused] = useState(false);
  const [error, setError] = useState(''); const [updated, setUpdated] = useState(0);
  const [clock, setClock] = useState(Date.now());
  const [requestIssue, setRequestIssue] = useState<{ id: string; detail: string } | null>(null);
  const unknownRequest = requestIssue?.id ?? null;
  const checkoutWarning = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (unknownRequest && checkoutWarning.current?.getClientRects().length) checkoutWarning.current.scrollIntoView({ block: 'nearest' });
  }, [unknownRequest]);
  const reportUncertain = (id: string, detail: string) => setRequestIssue({ id, detail });
  const [resetFor, setResetFor] = useState<string | null>(null);
  const [preferredLayout, setLayout] = useState<PaneLayout>('stacked');
  const [activityPlacement, setActivityPlacement] = useState<ActivityPlacement>('above');
  const [narrow, setNarrow] = useState(false);
  const layout = narrow && preferredLayout === 'parallel' ? 'stacked' : preferredLayout;
  const [controlPlacement, setControlPlacement] = useState<ControlPlacement>('below');
  const [collapsed, setCollapsed] = useState(false);
  const [drawerFor, setDrawerFor] = useState<string | null>(null);
  const [canPlaceBeside, setCanPlaceBeside] = useState(false);
  useEffect(() => {
    const wide = window.matchMedia('(min-width: 1280px)');
    const phone = window.matchMedia('(max-width: 760px)');
    const sync = () => setCanPlaceBeside(wide.matches);
    const syncPhone = () => { setNarrow(phone.matches); setDrawerFor(null); };
    sync(); wide.addEventListener('change', sync);
    syncPhone(); phone.addEventListener('change', syncPhone);
    return () => { wide.removeEventListener('change', sync); phone.removeEventListener('change', syncPhone); };
  }, []);
  const placement = !canPlaceBeside && (controlPlacement === 'left' || controlPlacement === 'right') ? 'below' : controlPlacement;
  const beside = placement === 'left' || placement === 'right';
  const panelOrder: PanelName[] = placement === 'above' || placement === 'left' ? ['Control', 'Agents'] : ['Agents', 'Control'];
  panelOrder.splice(activityPlacement === 'above' ? 0 : activityPlacement === 'between' ? 1 : 2, 0, 'Activity');
  const controlPane = useRef<HTMLElement>(null); const drawerToggle = useRef<HTMLButtonElement>(null);
  // The one Control access panel and its entry: a reference for why something is held. Readiness is checked next to each action.
  const accessPanel = useRef<HTMLElement>(null); const accessEntry = useRef<HTMLButtonElement>(null); const stage = useRef<HTMLDivElement>(null);
  const terminals = useRef(new Map<string, NativeTerminalHandle>());
  // One readiness slot for the whole console: the exact displayed state a confirmation was given for, so at most one card is ready.
  const [consent, setConsent] = useState('');
  const [recheckRevision, setRecheckRevision] = useState(0); const [viewEpoch, setViewEpoch] = useState(0);
  const [historyOrder, setHistoryOrder] = useState<'desc' | 'asc'>('desc');
  // Deployment values are read once per unlock. The state poll keeps both host preferences current across browsers.
  const [config, setConfig] = useState<HostConfig | null>(null); const [configError, setConfigError] = useState('');
  const [savingPreference, setSavingPreference] = useState<HostPreferenceUpdate | null>(null);
  const [preferenceError, setPreferenceError] = useState('');
  const submission = useRef(false); const generation = useRef(0); const readNumber = useRef(0); const discoveryRead = useRef(0);
  const scrolls = useRef<Partial<Record<Tab, number>>>({});
  useEffect(() => { try {
    const savedLayout = localStorage.getItem(LAYOUT);
    if (savedLayout === 'focus' || savedLayout === 'parallel' || savedLayout === 'stacked') setLayout(savedLayout);
    const position = localStorage.getItem(CONTROL_PLACEMENT);
    const activity = localStorage.getItem(ACTIVITY_PLACEMENT);
    if (activity === 'below' || activity === 'between') setActivityPlacement(activity);
    if (position === 'side') setControlPlacement('right'); // The former Beside layout was on the right.
    else if (position === 'hidden') setControlPlacement('above');
    else if (position === 'above' || position === 'left' || position === 'right') setControlPlacement(position);
    setCollapsed(position === 'hidden' || localStorage.getItem(CONTROL_COLLAPSED) === 'true');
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
      if (version === generation.current && read === readNumber.current) { setState(next); setRefused(false); setAwaitingStatus(false); setUpdated(Date.now()); setError(''); }
    } catch (caught) { if (!signal?.aborted && version === generation.current && read === readNumber.current) {
      setError(caught instanceof Error ? caught.message : 'Connection failed.');
      // A token the host refuses must not keep unlocking this device.
      if (caught instanceof HttpError && caught.status === 401) { setRefused(true); try { localStorage.removeItem(SAVED_TOKEN); } catch { /* preference only */ } }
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
  async function saveHostPreference(change: HostPreferenceUpdate) {
    const version = generation.current;
    setSavingPreference(change); setPreferenceError('');
    try {
      const saved = await api<HostConfig>(token, 'config', { method: 'PATCH', body: change });
      if (generation.current !== version) return;
      setConfig(saved);
      ++readNumber.current;
      setState(previous => previous && { ...previous, autoRecovery: saved.autoRecovery, legacyEnabled: saved.legacyEnabled });
    } catch (caught) {
      if (generation.current === version) setPreferenceError(caught instanceof Error ? caught.message : 'Could not save the host preference.');
    } finally {
      if (generation.current === version) setSavingPreference(null);
    }
  }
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
  const [linkedIssue,setLinkedIssue] = useState<string>();
  useEffect(() => {
    if (!state || !token) return;
    const url = new URL(window.location.href);
    if (!url.searchParams.has('attention')) return;
    const id = url.searchParams.get('attention')!;
    const valid = url.searchParams.getAll('attention').length === 1 && (!id || /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id));
    url.searchParams.delete('attention');
    window.history.replaceState(window.history.state,'',url);
    if (valid) {
      setLinkedIssue(id || undefined); setAgentKind('background'); setBackgroundSection('attention'); setTab('agents');
    }
  },[state,token]);
  useEffect(() => {
    if (tab && (tab !== 'agents' || agentKind !== 'background' || backgroundSection !== 'attention')) setLinkedIssue(undefined);
  },[tab,agentKind,backgroundSection]);
  const [profileOrigin, setProfileOrigin] = useState<{projectId: string; worktreeId: string; path: string} | null>(null);
  const [reveal, setReveal] = useState<ProjectReveal | null>(null);
  const [consoleTarget, setConsoleTarget] = useState<ManagedSession | null>(null);
  // Both sections stay mounted; each keeps its own page scroll across switches.
  useEffect(() => { if (tab) window.scrollTo(0, scrolls.current[tab] ?? 0); }, [tab]);
  const showTab = (next: Tab) => { if (tab) scrolls.current[tab] = window.scrollY; setTab(next); };
  const sessions = state?.sessions ?? [];
  // Recovery remains reachable when the last agent disappears and no workspace was explicitly selected.
  const [firstCheckout, setFirstCheckout] = useRemembered<string | null>('initialCheckout', null, memory);
  const initialCheckout = sessions[0]?.repository ?? state?.runs.find(run => ['running', 'waiting', 'paused'].includes(run.status))?.repository
    ?? state?.manualSessions?.find(m => m.scope)?.scope?.root;
  useEffect(() => { if (!workspace && !firstCheckout && initialCheckout) setFirstCheckout(initialCheckout); }, [workspace, firstCheckout, initialCheckout, setFirstCheckout]);
  const project = workspace?.root ?? firstCheckout ?? initialCheckout;
  const liveLaunchIds = new Set(state?.liveLaunchSessionIds);
  const projectSessions = sessions.filter((s) => s.repository === project);
  const checkoutAgents = projectSessions.filter(s => liveLaunchIds.has(s.id));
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
  const agentRoots = new Set((discovery?.workspaces ?? []).filter((w) => w.agents.some((a) => !a.external && (a.eligible || a.observable))).map((w) => w.worktree.root));
  const treeGroups = (discovery?.projects ?? []).map((p) => ({ project: p, trees: [...p.worktrees].sort((a, b) => Number(b.main) - Number(a.main)) }));
  const treeLabel = (tree: ProjectWorktree) => `${tree.branch ?? `detached · ${nameOf(tree.path)}`}${tree.main ? ' · main checkout' : ''}${agentRoots.has(tree.path) ? '' : ' — no agents'}`;
  const setupHolds = worktreeHolds(discovery?.projects ?? []);
  const setupHold = project ? setupHolds.find((hold) => hold.root === project) : undefined;
  const setupHeld = !!setupHold;
  const groups = state?.groups ?? [];
  const pairs = groups.map((g) => ({ ...g, sessions: g.members }));
  const groupFor = (root?: string, cwd?: string) => pairs.find(p => p.repository === root && p.cwd === cwd && p.members.length > 0);
  const pair = groupFor(project, card?.cwd);
  const orderKey = `altcli.paneOrder:${project}`;
  const savedOrder = useMemo(() => {
    try {
      const order: unknown = JSON.parse(localStorage.getItem(orderKey) ?? '[]');
      if (Array.isArray(order) && order.every(id => typeof id === 'string')) return order as string[];
    } catch { /* preference only */ }
    return [];
  }, [orderKey]);
  const [order, setOrder] = useRemembered(orderKey, savedOrder, memory);
  const roster = pair?.members ?? projectSessions.map(s => s.id);
  const paneIds = [...new Set([...order.filter(id => roster.includes(id)), ...roster])];
  const members = pair ? paneIds : [];
  const dragging = useRef<string | null>(null);
  const git = card?.git;
  const gitStatus = git && (git.clean ? 'clean' : `${git.changeCount} uncommitted`);
  // Git status and the project worktree list are read separately. Keep the inspected branch with its commit if the checkout moved.
  const inspectedBranch = git ? git.branch : card?.branch;
  const showInspectedBranch = inspectedBranch !== undefined && inspectedBranch !== selectedTree?.branch;
  // Drafts, settings and the displayed pane are remembered per workspace and group, never carried into another workspace.
  const ws = card ? workspaceKey(card) : project ?? '';
  const scope = `${ws}\0${pair?.id ?? ''}`;
  const draftKey = `request:${ws}`;
  const [text, setText] = useRemembered(`${draftKey}:text`, '', memory);
  const controlDrawer = drawerFor === ws;
  const canCollapse = !controlDrawer && !beside;
  const controlHidden = canCollapse && collapsed;
  const [activityCollapsed, setActivityCollapsed] = useRemembered(`activityCollapsed:${ws}`, true, memory);
  const [agentsCollapsed, setAgentsCollapsed] = useRemembered(`agentsCollapsed:${ws}`, false, memory);
  const [panel, setPanel] = useRemembered<ConsolePanel>(`panel:${ws}`, null, memory);
  const agentsOpen = panel === 'agents', accessOpen = panel === 'access';
  const agentDetailTrigger = useRef<HTMLElement | null>(null);
  const accessTrigger = useRef<HTMLButtonElement | null>(null);
  const [savedPreferences, setSavedPreferences] = useState<CollaborationPreferences | null>(null);
  const [pendingPreferences, setPendingPreferences] = useState<{ projectId: string; plan: PhasePreferences; implementation: PhasePreferences } | null>(null);
  // Saves run one at a time; each resolves to the revision it produced (null when refused or unresolved).
  const preferenceChain = useRef<Promise<{ projectId: string; revision: number } | null>>(Promise.resolve(null));
  // Collaboration settings are saved per project: the newest of the discovery poll and this page's last save, shown with any save in flight.
  const knownPreferences = [selectedProject?.preferences, savedPreferences?.projectId === selectedProjectId ? savedPreferences : undefined]
    .filter((p): p is CollaborationPreferences => !!p).sort((a, b) => b.revision - a.revision)[0];
  const shownPreferences = pendingPreferences && pendingPreferences.projectId === selectedProjectId ? pendingPreferences : knownPreferences ?? { plan: DEFAULT_PREFERENCES, implementation: DEFAULT_PREFERENCES };
  // A draft selects recipients for this start only. Pane order and saved membership stay independent of the selection.
  const [phase, setPhase] = useRemembered<Phase | 'discuss'>(`phase:${ws}`, 'implementation', memory);
  const [unchecked, setUnchecked] = useRemembered<string[]>(`${draftKey}:${phase}:${pair?.id}:${pair?.revision}`, [], memory);
  const recipients = members.filter(id => !unchecked.includes(id));
  const implementers = phase === 'implementation' ? recipients : members;
  const planners = phase === 'plan' ? recipients : members;
  const [reviewOnly, setReviewOnly] = useRemembered(`reviewOnly:${scope}`, false, memory);
  const implementationSettings = useRunSettings(memory, `run:${scope}`, git, implementers, 'implementation', { value: shownPreferences.implementation, save: (next) => savePreferences('implementation', next) });
  const planSettings = useRunSettings(memory, `run:${scope}`, git, planners, 'plan', { value: shownPreferences.plan, save: (next) => savePreferences('plan', next) });
  const [historyOpen, setHistoryOpen] = useRemembered(`history:${ws}`, false, memory);
  const [paneChoice, setPaneChoice] = useRemembered<string | null>(`pane:${ws}`, null, memory);
  const [latestOpen, setLatestOpen] = useRemembered(`latest:${ws}`, false, memory);
  const [runEpoch, setRunEpoch] = useState(0); const runPanel = useRef<HTMLDivElement>(null);
  // The run/transition whose phase this workspace last followed: each transition is applied once, so a later click is never overridden.
  const [followedPhase, setFollowedPhase] = useRemembered<string | null>(`phaseFollowed:${ws}`, null, memory);
  const [settingsTab, setSettingsTab] = useRemembered<'preferences' | 'host'>('settingsTab', 'preferences', memory);
  // A Global AI save remounts Launch profiles so its list shows that profile.
  const [installations,setInstallations] = useState<CliInstallation[]>([]);
  const [installationError,setInstallationError] = useState('');
  const [cliTab,setCliTab] = useRemembered<CliName>('cliInstallationTab','codex',memory);
  /** Opens CLI installations, on one tool's tab when a caller names it. View state only. */
  const openInstallations = (cli?: CliName) => {if (cli) setCliTab(cli);setAgentKind('installations');showTab('agents');};
  const installationRead = useRef(0);
  const unlockedGeneration = generation.current;
  // Async callbacks retain their originating checkout even if the user has switched views.
  const consoleKey = `console:${project ?? ''}`;
  function notify(key: string, text: string) {
    if (generation.current === unlockedGeneration) setNotices(previous => ({ ...previous, [key]: text }));
  }
  const setMessage = (text: string) => notify(consoleKey, text);
  const activeUpgrade = installations.find(row => row.latest?.status === 'applying');
  function recordUpgrade(op: CliUpgrade) {
    if (generation.current !== unlockedGeneration) return;
    // Show the confirmation receipt immediately. A read started before confirmation cannot replace it.
    installationRead.current++;
    setInstallations(rows => rows.map(row => row.cli === op.preview.cli ? {...row, latest:op} : row));
    setInstallationError('');
  }
  const reloadInstallations = useCallback(async (signal?: AbortSignal) => {
    if (generation.current !== unlockedGeneration) return;
    const read = ++installationRead.current;
    try {
      const rows = await api<CliInstallation[]>(token,'cli-installations',{signal});
      if (signal?.aborted || read !== installationRead.current) return;
      setInstallations(rows); setInstallationError('');
    } catch (error) {
      if (signal?.aborted || read !== installationRead.current) return;
      if (!signal) throw error;
      setInstallationError(error instanceof Error ? error.message : 'Recheck the installation.');
    }
  },[token,unlockedGeneration]);
  useEffect(() => {
    if (!token || tab !== 'agents') return;
    const abort = new AbortController();
    void reloadInstallations(abort.signal);
    return () => abort.abort();
  },[token,tab,agentKind,reloadInstallations]);
  // An upgrade outlives the installations panel. Follow it until the host reports a result.
  useEffect(() => {
    if (!token || !activeUpgrade) return;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      await reloadInstallations(abort.signal);
      if (!abort.signal.aborted) timer = setTimeout(poll, 2500);
    };
    timer = setTimeout(poll, 2500);
    return () => { abort.abort(); clearTimeout(timer); };
  },[token,activeUpgrade?.latest?.preview.requestId,reloadInstallations]);
  const [profilesVersion, setProfilesVersion] = useState(0);
  const visible = paneIds.flatMap(id => projectSessions.filter(s => s.id === id));
  const movePane = (agentId: string, targetId: string) => {
    const from = paneIds.indexOf(agentId), to = paneIds.indexOf(targetId);
    if (from < 0 || to < 0 || from === to) return;
    const next = [...paneIds];
    next.splice(from, 1); next.splice(to, 0, agentId);
    for (const settings of [implementationSettings, planSettings]) {
      if (settings.selectedPolicy === 'worker_reviewer') settings.setWorker(settings.workerId!);
      settings.setActor('');
    }
    setConsent(''); setReady(false); setOrder(next);
    try { localStorage.setItem(orderKey, JSON.stringify(next)); } catch { /* preference only */ }
  };
  const inputBlocks = new Map(projectSessions.flatMap(s => {
    // By pane identity: discovered agents without a saved registration have no registeredAs.
    const pane = state?.panes.find(p => p.identity.socketPath === s.identity.socketPath && p.identity.paneId === s.identity.paneId);
    const reason = pane?.inMode ? 'Tmux copy mode. Automated input is blocked; exit copy mode in the terminal to resume.'
      : pane?.synchronized ? 'Tmux synchronized input is enabled. Disable it before using automated input.' : null;
    return reason ? [[s.id, reason] as const] : [];
  }));
  const groupInputBlock = visible.find(s => recipients.includes(s.id) && inputBlocks.has(s.id));
  const owned = (state?.runs ?? []).filter((r) => r.repository === project && ['running','waiting','paused'].includes(r.status));
  const transportHold = state?.reservations.find((r) => r.repository === project);
  // A finished run is current status only while its frozen participants are the agents shown here; a run of removed or
  // renamed-away agents is history and stays reachable under Command history.
  const latestRun = owned[0] ?? state?.runs.find((r) => r.repository === project && r.participants.every((p) => projectSessions.some((s) => s.id === p.id)));
  // The owned run's actual phase: a Plan run gains `implementation` in place when its frozen transition begins (planning data remains).
  // Only this worktree's owned run counts, never a completed run or another worktree.
  const phaseRun = owned[0];
  const runPhase = phaseRun?.discussion ? 'discuss' : phaseRun?.implementation || phaseRun?.stage ? 'implementation' : phaseRun?.planning ? 'plan' : null;
  const runPhaseKey = phaseRun && runPhase ? `${phaseRun.id}:${runPhase === 'plan' ? 'plan' : phaseRun.planning?.frozen?.transitionId ?? 'implementation'}` : null;
  // View state only: this never sends, continues or decides anything. A plan key never rolls back a run already followed into Implementation.
  useEffect(() => {
    if (!runPhase || !runPhaseKey || runPhaseKey === followedPhase) return;
    if (runPhase === 'plan' && followedPhase?.startsWith(`${phaseRun!.id}:`)) return;
    setFollowedPhase(runPhaseKey); setPhase(runPhase);
  }, [runPhase, runPhaseKey, followedPhase, phaseRun, setFollowedPhase, setPhase]);
  const newest = state?.runs.find((r) => r.repository === project);
  const runMark = JSON.stringify(newest ? [newest.id, newest.status] : null);
  const statuses = new Map(state ? projectSessions.map((s) => [s.id, statusOf(s, latestRun, state)] as const) : []);
  const needsAttention = (agent: ManagedSession) => ['attention', 'interrupted'].includes(statuses.get(agent.id)!.badge);
  const activityAlert = visible.some(needsAttention);
  const working = visible.filter((s) => ['working', 'sending'].includes(statuses.get(s.id)?.badge ?? '')).map((s) => s.id);
  const lastActive = [...projectSessions].sort((a, b) => (statuses.get(b.id)?.when ?? '').localeCompare(statuses.get(a.id)?.when ?? ''))[0]?.id ?? null;
  // Focus follows activity. The first panel sets the default actor independently of focus.
  const current = visible.find((s) => s.id === paneChoice) ?? visible.find((s) => s.id === working[0]) ?? visible.find((s) => s.id === lastActive) ?? visible[0];
  const displayed = current?.id;
  const terminalTabs = layout === 'focus' && visible.length > 1 && !agentsCollapsed;
  useEffect(() => { if (displayed && displayed !== paneChoice) setPaneChoice(displayed); }, [displayed, paneChoice, setPaneChoice]);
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
  const viewKey = JSON.stringify([tab, tab === 'agents' && agentKind, phase, layout, activityPlacement, activityCollapsed, agentsCollapsed, displayed, paneIds, implementationSettings.stage]);
  useEffect(() => { setConsent(''); setReady(false); setResetFor(null); setViewEpoch((epoch) => epoch + 1); }, [viewKey, controlHidden]);
  const chooseLayout = (next: PaneLayout) => {
    setAgentsCollapsed(false); setLayout(next);
    try { localStorage.setItem(LAYOUT, next); } catch { /* preference only */ }
  };
  const setPanelLayout = (next: ControlPlacement, activity: ActivityPlacement, collapse: boolean) => {
    setDrawerFor(null); setControlPlacement(next); setActivityPlacement(activity); setCollapsed(collapse);
    try {
      localStorage.setItem(CONTROL_PLACEMENT, next);
      localStorage.setItem(ACTIVITY_PLACEMENT, activity);
      localStorage.setItem(CONTROL_COLLAPSED, String(collapse));
    } catch { /* preference only */ }
  };
  const showControl = (drawer = false) => {
    if (controlHidden) setPanelLayout(controlPlacement, activityPlacement, false);
    setDrawerFor(drawer ? ws : null);
    requestAnimationFrame(() => {
      controlPane.current?.focus({ preventScroll: true });
      const target = accessOpen && !drawer ? document.getElementById('altcli-control') : controlPane.current;
      target?.scrollIntoView({ block: 'nearest' });
    });
  };
  // Opening moves focus into the drawer; closing returns it to the toggle so the keyboard destination stays clear.
  const closeDrawer = () => { setDrawerFor(null); requestAnimationFrame(() => drawerToggle.current?.focus()); };
  const stale = !!error || clock - updated > 10000;
  const inputRun = owned[0] && (owned[0].stage ? owned[0].status === 'running' : owned[0].discussion || owned[0].implementation || owned[0].planning || owned[0].standalone) ? owned[0] : null;
  const sharedInput = inputRun && (inputRun.discussion || inputRun.stage || (inputRun.status === 'running' && inputRun.planning?.step === 'drafts'));
  const controlTurn = inputRun && !sharedInput ? state?.executions.find(t => t.commandId === inputRun.currentCommandId) : undefined;
  // Follow a newly assigned worker once. Inspecting a peer's tab never changes the assignment.
  useEffect(() => {
    if (controlTurn?.status === 'delivered') setPaneChoice(controlTurn.agentId);
  }, [controlTurn?.commandId, controlTurn?.agentId, controlTurn?.status, setPaneChoice]);
  const terminalFollowUp = inputRun && state?.executions.find(t => t.runId === inputRun.id && t.terminalTurn);
  // A reading that is not current cannot back a confirmation; readiness must be given again once it is.
  useEffect(() => { if (stale) { setConsent(''); setReady(false); } }, [stale]);
  // Every selected collaborator is validated by the server, including a peer that is not the command target.
  const resetAgents = visible.filter((s) => !s.registrationId || state?.instances.find((i) => i.agentId === s.id)?.status === 'replaced');
  const unknownAgents = state?.mode === 'tmux' ? visible.filter((s) => !resetAgents.includes(s) && state.instances.find((i) => i.agentId === s.id)?.status !== 'current') : [];
  const identityReason = (reset: ManagedSession[], unknown: ManagedSession[]) => reset.length ? `CLI identity changed for ${reset.map(s => s.label).join(', ')}. Recheck agents before sending.`
    : unknown.length ? `The host cannot confirm the CLI process for ${unknown.map(s => s.label).join(', ')}. Recheck before sending.` : '';
  const manualForRoot = (root: string | null | undefined) => (state?.manualSessions ?? []).filter(m => !m.scope || m.scope.root === root);
  const manualHere = manualForRoot(project);
  // A stopped keyboard can wait for the next action's readiness check. Keep the full
  // record in every acknowledgement, including its revision and any legacy uncertainty.
  const reviewOnAction = !!manualHere.length && !!projectSessions.length && !owned.length && !transportHold &&
    !unknownRequest && !setupHeld && !resetAgents.length && manualHere.every(reviewOnNextAction);
  const manualHeld = !!manualHere.length && !reviewOnAction;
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
    return lines.length ? { lines, key: holdKey(h), clear: () => clearHolds(token, h, writerHandle, () => setRequestIssue(null)) } : null; };
  const override = overrideOf(holds);
  // Input into a running turn keeps that run: only manual input and the request warning are overridden there.
  const inputOverride = overrideOf({ ...holds, runs: [], delivery: null });
  const checkpointOverride = overrideOf({ request: null, runs: [], delivery: null, manual: manualHere });
  // A changed set of holds needs a fresh acknowledgement, even when it reads the same (the composers' consent keys include the same key).
  const holdsKey = JSON.stringify(overrideKey(override));
  useEffect(() => { setReady(false); }, [holdsKey]);
  /** Projects: a worktree operation also ends that worktree's own controller run or delivery hold; a launch only needs manual input cleared. */
  const worktreeOverride = (root: string, scope: 'worktree' | 'launch', otherRoot?: string) => {
    if (scope === 'launch') {
      const manual = manualForRoot(root);
      const input = overrideOf({ request: null, runs: [], delivery: null, manual });
      return input && { ...input, manualNotice: tilde(manualInputSummary(manual)), clear: () => input.clear().finally(() => refresh()) };
    }
    const runs = (state?.runs ?? []).filter((r) => r.repository === root && ['running','waiting','paused'].includes(r.status));
    const delivery = state?.reservations.find((r) => r.repository === root);
    return overrideOf({ request: null, runs: runs.map((r) => ({ id: r.id, commandId: r.currentCommandId, status: r.status, label: r.participants.map((p) => p.label).join(' ⇄ ') })),
      delivery: !runs.length && delivery ? delivery.activeCommandId : null, manual: (state?.manualSessions ?? []).filter(m => !m.scope || m.scope.root === root || m.scope.root === otherRoot) });
  };
  // Manual-input periods covering the selected checkout, including global fallbacks.
  const keyboardOwner = keyboardOwnerOf(manualHere, clientInstanceId, target => 'agentId' in target && visible.some(s => s.id === target.agentId)
    ? { key: target.agentId, label: describeTerminal(target) } : undefined, describeTerminal);
  const inputReason = (stale ? 'The console is not current. Wait for it to reconnect.' : '')
    || (setupHold?.reason ?? '')
    || (!state?.inputEnabled ? 'Read-only console: the host has disabled input.' : '')
    || (checking ? 'Wait for Recheck to finish.' : '');
  const liveInputReason = inputReason || (busy ? 'Wait for the current request to finish.' : '');
  // Controller runs, delivery holds, uncertain requests and manual input are not blockers here: each action lists them in its
  // acknowledgement and clears them when it runs. Only what no acknowledgement can clear blocks.
  const selected = (session: ManagedSession) => recipients.includes(session.id);
  const sharedReason = identityReason(resetAgents.filter(selected), unknownAgents.filter(selected)) || (groupInputBlock ? `${groupInputBlock.label}: ${inputBlocks.get(groupInputBlock.id)}` : '') || inputReason;
  const cardReason = (s?: ManagedSession) => !s ? 'Choose an agent first.' : !s.registrationId ? `Recheck ${s.label} before sending: its identity is not registered.`
    : state?.snapshots.find((snapshot) => snapshot.agentId === s.id)?.status !== 'available' ? `${s.label}'s pane cannot be captured right now. Recheck before sending.` : '';
  const resetKey = JSON.stringify([project, readinessKey]);
  const resetBlocked = busy || stale || setupHeld || owned.length > 0 || !!transportHold || !!unknownRequest || !project || !!discoveryError || !!discovery?.error;
  const workspaceError = discoveryError || discovery?.error || '';
  const checkoutAlert = workspaceError || card?.gitError || showInspectedBranch || git?.branch === null;
  const select = (id: string) => { setPaneChoice(id); setConsent(''); setReady(false); };
  function choosePanel(next: ConsolePanel) {
    // Opening another panel clears pending run confirmations without closing Activity.
    if (!activityCollapsed && owned.length && next && next !== panel) setRunEpoch(epoch => epoch + 1);
    if (accessOpen && next !== 'access') setResetFor(null);
    setPanel(next);
  }
  function openAgentDetails(agentId: string, trigger: HTMLElement) {
    if (!liveLaunchIds.has(agentId)) {
      const agent = projectSessions.find(s => s.id === agentId);
      if (agent) setMessage([agent.label, statuses.get(agentId)?.detail, outcomes.get(agentId)?.reason].filter(Boolean).join(' · '));
      return;
    }
    agentDetailTrigger.current = trigger;
    choosePanel('agents');
    requestAnimationFrame(() => document.getElementById(`agent-detail-${agentId}`)?.focus());
  }
  function closeAgents() {
    choosePanel(null);
    requestAnimationFrame(() => {
      const trigger = agentDetailTrigger.current;
      (trigger?.getClientRects().length ? trigger : document.getElementById('checkout-agents-entry'))?.focus();
    });
  }
  function closeRunSettings() {
    choosePanel(null);
    requestAnimationFrame(() => document.getElementById('run-settings-entry')?.focus());
  }
  const openAccess = (itemId: string | null = null, workspaceScope = ws, trigger: HTMLButtonElement | null = null) => {
    accessTrigger.current = trigger;
    if (tab !== 'console') showTab('console');
    setDrawerFor(null);
    if (workspaceScope === ws) choosePanel('access');
    else memory.set(`panel:${workspaceScope}`, 'access');
    requestAnimationFrame(() => {
      const target = (itemId && document.getElementById(`access-item-${itemId}`)) || accessPanel.current;
      target?.focus(); target?.scrollIntoView({ block: 'nearest' });
    });
  };
  const closeAccess = () => {
    const trigger = accessTrigger.current;
    choosePanel(null);
    requestAnimationFrame(() => {
      (trigger?.getClientRects().length ? trigger : accessEntry.current)?.focus();
    });
  };
  function toggleAccess(trigger: HTMLButtonElement, itemId: string | null = null) {
    if (!accessOpen) { openAccess(itemId, ws, trigger); return; }
    accessTrigger.current = trigger;
    closeAccess();
  }
  const runViewEpoch = viewEpoch + runEpoch;
  const focusRun = () => {
    setActivityCollapsed(false);
    setDrawerFor(null);
    requestAnimationFrame(() => {
      runPanel.current?.focus({ preventScroll: true });
      runPanel.current?.scrollIntoView({ block: 'start' });
    });
  };
  /** Inspection only: shows an agent's terminal and leaves Control access open. Changing the view clears earlier confirmations; nothing is sent. */
  const showAgentTerminal = (id: string) => { if (tab !== 'console') showTab('console'); select(id); setDrawerFor(null); setAgentsCollapsed(false);
    requestAnimationFrame(() => document.getElementById(`agent-pane-${id}`)?.focus()); };
  // Wait for the destination workspace's pane selection and surface preferences to be in scope.
  useEffect(() => {
    if (!consoleTarget) return;
    setConsoleTarget(null);
    const { id, registrationId } = consoleTarget;
    if (tab !== 'console') return;
    if (!projectSessions.some(s => s.id === id && s.registrationId === registrationId)) {
      setMessage('This registration is no longer available. Recheck the worktree.');
      return;
    }
    if (visible.some(s => s.id === id)) {
      showAgentTerminal(id);
    } else if (liveLaunchIds.has(id)) {
      agentDetailTrigger.current = null; choosePanel('agents');
      requestAnimationFrame(() => document.getElementById(`agent-detail-${id}`)?.focus());
    } else setMessage('This agent is no longer available. Recheck the worktree.');
  }, [consoleTarget]);
  const showActiveTerminal = (id = displayed) => {
    if (layout === 'focus' && id && visible.some(s => s.id === id)) setPaneChoice(id);
    setDrawerFor(null);
    requestAnimationFrame(() => (document.getElementById(`agent-pane-${id}`) ?? stage.current)?.scrollIntoView({ block: 'nearest' }));
  };
  const unknownActivity = projectSessions.filter((s) => state?.activities?.some(a => a.agentId === s.id && a.state === 'unknown' && a.lastReported === undefined));
  const otherWorktrees = [...new Set((manualHere).flatMap((m) => m.runs)
    .map((r) => state?.runs.find((run) => run.id === r.id)?.repository).filter((repo): repo is string => !!repo && repo !== project))];
  const ownedRun = owned[0];
  const status = ownedRun && state ? runStatus(ownedRun, state.checkpoints ?? []) : null;
  const access = controlItems({ reviewOnAction, keyboard: keyboardOwner && { kind: keyboardOwner.kind, label: keyboardOwner.label },
    manual: (manualHere).map((m) => ({ live: m.live, runs: m.runs.length, scope: m.scope?.root })), run: ownedRun ? { status: ownedRun.status, step: status?.step } : null, otherWorktrees,
    unknownRequest: !!unknownRequest, transportHold: !!transportHold && !owned.length, resetAgents: resetAgents.map((s) => s.label), unknownAgents: unknownAgents.map((s) => s.label),
    unknownActivity: unknownActivity.map((s) => s.label), inputBlocks: visible.filter((s) => inputBlocks.has(s.id)).map((s) => ({ agentId: s.id, label: s.label, reason: inputBlocks.get(s.id)! })),
    agentReason: current && state && current.registrationId ? cardReason(current) : '', setupReason: setupHold?.reason ?? '', stale: !!state && stale, checking, inputEnabled: state?.inputEnabled !== false });
  const urgentItems = access.items.filter(item => item.attention || ['setup', 'process', 'agent'].includes(item.id) || item.id.startsWith('input:'));
  const otherNotes = access.items.filter(item => !urgentItems.includes(item));
  const hasControl = projectSessions.length > 0;
  const accessLabel = `${hasControl ? 'Access' : 'Control access'} · ${access.summary}`;
  // Activity shows run status and Access names the terminals receiving input.
  const checkoutIssues = urgentItems.filter(item => item.id !== 'workflow' && item.id !== 'keyboard');
  const leadingIssue = checkoutIssues.find(item => item.id === 'request') ?? checkoutIssues.find(item => item.id === 'delivery') ?? checkoutIssues[0];
  const issueHasDetails = !!leadingIssue && (checkoutIssues.length > 1 || leadingIssue.id !== 'setup');
  // Keep a way into recovery at the top when neither the Access button nor an issue link is in reach.
  const watchAccess = tab === 'console' && hasControl && access.attention && !issueHasDetails;
  const [accessInView, setAccessInView] = useState(true);
  useEffect(() => {
    if (!watchAccess || !accessEntry.current) return;
    const observer = new IntersectionObserver(entries => setAccessInView(entries.at(-1)!.isIntersecting));
    observer.observe(accessEntry.current);
    return () => observer.disconnect();
  }, [watchAccess, ws]);
  function chooseWorkspace(chosen: Workspace) {
    const choice = { key: workspaceKey(chosen), root: chosen.worktree.root,
      projectId: discovery?.projects?.find(p => p.worktrees.some(w => w.path === chosen.worktree.root))?.id };
    setWorkspace(choice); try { localStorage.setItem(WORKSPACE, JSON.stringify(choice)); } catch { /* preference only */ }
    setReady(false); scrolls.current.console = 0; showTab('console');
  }
  const consoleLink: ConsoleAgentLink = (tree, target) => {
    const id = 'launchId' in target
      ? state?.snapshots.find(p => p.launch?.worktreeId === tree.id && p.launch.launchId === target.launchId)?.agentId : target.id;
    const agent = sessions.find(s => s.repository === tree.path && s.id === id && ('launchId' in target || s.registrationId === target.registrationId));
    if (!agent) return null;
    const chosen = discovery?.workspaces.find(w => w.worktree.root === tree.path);
    const group = groupFor(tree.path, chosen?.cwd);
    if (group && !group.members.includes(agent.id) && !liveLaunchIds.has(agent.id)) return null;
    return <IconButton icon={<Glyph name="screen" />} label={`Show ${agent.label} in Console`}
      help={group && !group.members.includes(agent.id) ? `Open ${agent.label}’s status in Console.` : `Open ${agent.label}’s terminal in Console.`}
      onClick={() => { switchWorktree(tree); setConsoleTarget(agent); }} />;
  };
  function editGroup() {
    if (selectedProject && selectedTree)
      setReveal({ projectId: selectedProject.id, worktreeId: selectedTree.id, section: 'group', nonce: Date.now() });
    showTab('workspaces');
  }
  function projectLink(agent: ManagedSession) {
    const discovered = (card ?? discovery?.workspaces.find(w => w.worktree.root === project))?.agents.some(a =>
      !a.dead && !a.external && a.session?.id === agent.id && a.session.registrationId === agent.registrationId);
    const target = state?.snapshots.find(s => s.agentId === agent.id)?.launch ?? (discovered && selectedProject && selectedTree
      ? { projectId: selectedProject.id, worktreeId: selectedTree.id, agentId: agent.id } : undefined);
    return target && <IconButton icon={<Glyph name="settings" />} label={`Agent settings for ${agent.label}`}
      help={`Open ${agent.label}’s settings in Projects → Worktree → Agents.`}
      onClick={() => { setReveal({ ...target, nonce: Date.now() }); showTab('workspaces'); }} />;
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
    generation.current++; readNumber.current++; discoveryRead.current++; setToken(''); setDraftToken(''); setState(null); setDiscovery(null); setTab(null); setGlobalOpened(false); setLinkedIssue(undefined); setReveal(null); setReady(false);
    installationRead.current++; setInstallations([]); setInstallationError('');
    setNotices({}); setProfileOrigin(null); setRefused(false); setError(''); setDiscoveryError(''); setRequestIssue(null); setResetFor(null); setConsent(''); setConfig(null); setConfigError(''); setSavingPreference(null); setPreferenceError('');
    setSavedPreferences(null); setPendingPreferences(null); preferenceChain.current = Promise.resolve(null);
    // Lock forgets drafts and form state, including image previews; server-owned runs and any image already in use continue.
    commands.clear(); setAwaitingStatus(false); setMemory(new Map()); scrolls.current = {}; revokePreviews(); abortUploads();
  }
  /** Runs one request under the console-wide submission guard, so two rapid clicks cannot create competing starts. */
  async function guarded(work: () => Promise<void>) {
    if (submission.current) return;
    submission.current = true; setBusy(true);
    try { await work(); } finally { submission.current = false; setBusy(false); }
  }
  function interrupt(agent: ManagedSession, activity?: AgentActivity) {
    const turn = state?.executions.find(t => t.agentId === agent.id && t.status === 'delivered' && !t.completion);
    const body: InterruptInput = { requestId: crypto.randomUUID(), agentId: agent.id, registrationId: agent.registrationId, clientInstanceId,
      expectedCommandId: turn?.commandId ?? null, expectedActivityUpdatedAt: activity?.updatedAt ?? null, confirmInterrupt: true };
    return guarded(async () => {
      try {
        const result = await api<InterruptReceipt>(token, 'sessions/interrupt', { body });
        setMessage(result.status === 'delivered' ? `Ctrl+C sent to ${agent.label}. Check the terminal before resuming work.`
          : `Ctrl+C delivery to ${agent.label} is uncertain. Inspect the terminal. Nothing was retried.`);
      } catch (error) {
        setMessage(error instanceof HttpError && error.status < 500 ? error.message : `Ctrl+C delivery to ${agent.label} is unknown. Inspect the terminal. Nothing was retried.`);
      } finally { await refresh(); }
    });
  }
  const recheckAll = () => Promise.all([refresh(), recheck()]).then(() => {});
  function recheckNow() {
    setConsent(''); setChecking(true);
    return recheckAll().finally(() => { setRecheckRevision((revision) => revision + 1); setChecking(false); });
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
    return commands.track('Saving collaboration settings', outcome.then(({ result }) => result));
  }
  /** Pause and the controller's own continuations; taking control is `takeControl` below. */
  async function action(run: RelayRun, operation: 'pause' | 'continue' | 'recheck' | 'resume' | 'inspect') {
    if (submission.current) return;
    submission.current = true; setBusy(true);
    try {
      await api(token, 'runs', { body: { runId: run.id, action: operation, ...(operation !== 'pause' ? { confirmReady: true, expectedCommandId: run.currentCommandId } : {}), ...(operation === 'recheck' ? { expectedRevision: run.blockedHandoff?.revision } : ['resume','inspect'].includes(operation) ? { expectedRevision: run.recovery?.revision } : {}) } });
      setMessage(operation === 'resume' || operation === 'inspect' ? 'Handoff checked. See Activity for the current step.' : operation === 'recheck' ? 'Handoff rechecked; the frozen continuation policy was applied.' : operation === 'continue' ? 'Next turn requested.' : 'Controller paused. The worktree stays reserved. Pause leaves any active worker uninterrupted.');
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
  const canResetStatus = (s: ManagedSession) => !owned.length && !transportHold && !!s.cliPid
    && state?.instances.find(i => i.agentId === s.id)?.status === 'current' && state.activities?.some(a => a.agentId === s.id && a.state === 'unknown');
  /** One click, after the notes said what to check: marks a quiet agent Ready based on the user's own inspection of its terminal. */
  async function markReady(s: ManagedSession) {
    const activity = state?.activities?.find((a) => a.agentId === s.id);
    if (!activity || !canResetStatus(s) || busy || submission.current) return;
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
      if (plan.request) { setRequestIssue(null); done.push('cleared the uncertain-request warning'); }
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
    <section className="unlock-card"><h1>Unlock AltCLI</h1>
      <form onSubmit={(e) => { e.preventDefault(); unlock(draftToken.trim()); }}>
        <label htmlFor="token">Host access token</label><input id="token" type="password" autoComplete="off" value={draftToken} onChange={(e) => setDraftToken(e.target.value)} required />
        <button className="primary">Open console</button>
      </form><p className="fine">{stayUnlocked ? 'This device stays unlocked until you press Lock (a Settings preference); the token is kept in this browser.' : 'The token stays in page memory.'} Locking or closing this page does not pause a server-owned run.</p>
    </section></main>;
  const home = config?.homeDir ?? ''; const tilde = (text: string) => tildify(text, home);
  function feedback(key: string) {
    return notices[key] && <p className="feedback" role="status">{tilde(notices[key])}
      <button className="quiet" aria-label="Dismiss feedback" onClick={() => notify(key, '')}>×</button></p>;
  }
  // Connection to this host only; it says nothing about agent activity or readiness. The last update moves into the help text.
  const lastUpdate = updated ? new Date(updated).toLocaleTimeString() : 'never';
  const connection = <div className="connection">{!updated && !error
    ? <StatusIcon icon={<Glyph name="refresh" />} label="Connecting" align="end" help="Connecting to the host. Actions stay disabled until the first update arrives." />
    : stale ? <StatusIcon icon={<Glyph name="offline" />} label="Not current" align="end" help={`Not current: ${error || 'no update for more than 10 seconds'}. Last update ${lastUpdate}. Actions that depend on current state stay disabled until the console reconnects.`} />
    : <StatusIcon icon={<Glyph name="connected" />} label="Connected" align="end" help={`Connected to the host. Last update ${lastUpdate}; the console refreshes every 2 seconds.`} />}</div>;
  // Several terminals can type at once: this names every active input connection, never one keyboard owner.
  const inputLabel = !keyboardOwner || keyboardOwner.kind === 'unresolved' ? 'none active' : keyboardOwner.kind === 'this-browser' ? `${keyboardOwner.label} (this browser)` : keyboardOwner.label;
  // Host-wide attention, input and connection status.
  const manualHolds = [...new Map((state?.manualSessions ?? []).map(m => [m.scope?.root ?? null, m.scope ? tilde(m.scope.root) : 'Every worktree (server-wide)'])).entries()]
    .map(([root, label]) => ({ root, label }));
  const scopeLabels = manualHolds.map(h => h.label);
  const unseenAttention = state?.attention?.unseen ?? 0;
  /** Navigation only: shows the Attention list. Nothing is marked seen or acted on. */
  const openAttention = () => { setAgentKind('background'); setBackgroundSection('attention'); showTab('agents'); };
  function inspectAgentAttention(agent: ManagedSession, trigger: HTMLElement, keyboard = false) {
    const run = owned.find(run => run.participants.some(member => member.id === agent.id));
    const item = state?.attention?.items.find(item => item.subject.type === 'run' && item.subject.runId === run?.id);
    if (item) {
      openAttention();
      requestAnimationFrame(() => document.getElementById(`attention-item-${item.id}`)?.focus());
    } else if (keyboard) openAccess(keyboardHolder === 'unresolved' ? 'manual' : null);
    else openAgentDetails(agent.id, trigger);
  }
  const attentionEntry = state?.attention && <button type="button" className={`quiet access-entry inbox${unseenAttention ? ' attention' : ''}`} onClick={openAttention}
    aria-label={`Attention · ${state.attention.open} open · ${unseenAttention} unseen`}
    title={`Attention for all projects · ${state.attention.open} open · ${unseenAttention} unseen`}>
    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7"><path d="M4 18V3c4-3 8 3 13 0v9c-5 3-9-3-13 0" /></svg>
    <span>Attention · </span>{state.attention.open}<span> open · {unseenAttention} unseen</span></button>;

  /** Navigation only. Opening an item never acknowledges it or acts on the run. */
  const openDestination = (destination: AttentionDestination) => {
    if (destination.surface === 'project-operation') {
      const {projectId,operation,requestId,worktreeId} = destination;
      const project = discovery?.projects?.find(p => p.id === projectId);
      const records = project && (operation === 'finish' ? project.finishes : project[(operation+'s') as 'creations'|'integrations'|'updates'|'renames'|'removals'|'discards']);
      const exact = records?.find(op => {
        const input = 'preview' in op ? op.preview : op.input;
        return input.projectId === projectId && input.requestId === requestId && ('worktreeId' in input ? input.worktreeId : null) === worktreeId &&
          ['attention','uncertain','git_uncertain'].includes(op.status);
      });
      const hold = setupHolds.find(h => h.destination.projectId===projectId && h.destination.requestId===requestId);
      if (!exact || !hold || workspaceError || stale) {
        notify('projects', 'The exact setup control is unavailable. Refresh Projects to check the recorded operation.');
        setReveal(null);
      } else {
        notify('projects', '');
        setReveal({...hold.destination, operation,nonce:Date.now()});
      }
      showTab('workspaces'); return;
    }
    if (destination.surface === 'cli-installations') {openInstallations(destination.cli);return;}
    if (destination.surface === 'helper-session') { setAgentKind('helper'); setHelperSection('session'); showTab('agents'); return; }
    if (destination.surface === 'launch') { setReveal({ ...destination, nonce: Date.now() }); showTab('workspaces'); return; }
    const target = state?.runs.find(run => run.id === destination.runId && run.repository === destination.repository);
    if (!target || !['running', 'waiting', 'paused'].includes(target.status)) {
      notify('attention', 'This run no longer owns the worktree. Refresh Attention and inspect the current record.');
      return;
    }
    notify('attention', '');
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
    {state && (config?.terminalEnabled || scopeLabels.length) && <StatusIcon icon={<Glyph name="keyboard" />} label={`Input: ${writers.length} active${manualHeld ? ' · automation held' : ''}`} align="end"
      help={`Holds: ${scopeLabels.join('; ') || 'none'}. Typing here: ${inputLabel}. ${stale ? 'This is the last reported state; the console is not current. ' : ''}Use a terminal's Terminal toggle to type. An action's acknowledgement stops typing and records manual input before it runs.`} />}
    {connection}
  </div>;
  const actionable = !!pair && recipients.length <= 2 && recipients.length >= (phase === 'plan' ? 2 : 1);
  // What one Take control confirmation would clear, as observed now; each step carries the identity its request is checked against.
  const unresolvedManual = (manualHere).filter((m) => !m.live);
  const hasControlAccess = !!project || !!manualHere.length;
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
  const composer = hasControl && (inputRun || actionable);
  const settings = phase === 'plan' ? planSettings : implementationSettings;
  const fixed = phase !== 'discuss' && settings.selectedPolicy === 'worker_reviewer';
  const firstId = fixed ? settings.workerId : recipients.includes(settings.actor) ? settings.actor : recipients[0];
  const first = visible.find(s => s.id === firstId);
  const second = visible.find(s => recipients.includes(s.id) && s.id !== firstId);
  const recipient = fixed && phase === 'implementation' && git?.clean && reviewOnly ? second : first;
  const controlReason = sharedReason || recipients.map(id => cardReason(visible.find(s => s.id === id))).find(Boolean) || '';
  const settingsNotice = !pair ? 'Select at least one agent in Projects to start.' : '';
  // Discovery and the saved session share a full pane identity: pane, socket and tmux server.
  const locationOf = (s: ManagedSession) => card?.agents.find((a) => a.identity.paneId === s.identity.paneId && a.identity.socketPath === s.identity.socketPath
    && a.identity.serverPid === s.identity.serverPid && a.identity.serverStarted === s.identity.serverStarted)?.location;
  // A newer command hides an older outcome on that pane. A reviewer’s objection remains visible while the peer corrects it.
  const outcomes = new Map(projectSessions.map(agent => {
    const turn = state?.turns.find(t => t.agentId === agent.id && t.receivedAt >= agent.registeredAt);
    const execution = state?.executions.find(e => e.agentId === agent.id);
    return [agent.id, !execution || execution.commandId === turn?.commandId ? turn : undefined] as const;
  }));
  function agentTabs(kind: 'terminal' | 'control') {
    const terminal = kind === 'terminal';
    return <div key={kind} role="tablist" aria-label={terminal ? 'Agent terminals' : 'Agent controls'} className={terminal ? 'pane-tabs' : undefined}>
      {visible.map((agent, index) => <button key={agent.id} type="button" role="tab" id={`${kind}-tab-${agent.id}`}
        aria-selected={agent.id === displayed} aria-controls={`${kind}-panel-${agent.id}`} tabIndex={agent.id === displayed ? 0 : -1}
        aria-describedby={terminal ? `agent-state-${agent.id}` : undefined} title={terminal ? agent.label : undefined}
        onClick={() => { if (!terminal || agent.id !== displayed) select(agent.id); }} onKeyDown={event => {
          const step = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
          const next = event.key === 'Home' ? 0 : event.key === 'End' ? visible.length - 1 : step ? (index + step + visible.length) % visible.length : null;
          if (next === null) return;
          event.preventDefault();
          const id = visible[next]!.id;
          select(id); document.getElementById(`${kind}-tab-${id}`)?.focus();
        }}><Icon badge={statuses.get(agent.id)!.badge} />{terminal ? <span>{agent.label}</span> : agent.label}</button>)}
    </div>;
  }
  function activityButton(agent: ManagedSession, badge: AgentStatus['badge'], id?: string) {
    const canMarkReady = badge === 'unknown' && canResetStatus(agent);
    return <CommandButton type="button" id={id} disabled={canMarkReady && busy} className={`${id ? 'state ' : ''}activity-word ${badge}`}
      title={canMarkReady ? markReadyHelp(agent.label) : badge === 'working' || badge === 'last-working' ? statuses.get(agent.id)?.detail : `Activity details for ${agent.label}`}
      aria-label={canMarkReady ? `Mark ${agent.label} ready` : id ? undefined : `${agent.label} activity: ${badgeText(badge)}`}
      onClick={e => canMarkReady ? markReady(agent) : openAgentDetails(agent.id, e.currentTarget)}>
      {badgeText(badge)}{canMarkReady && ' · Mark ready'}</CommandButton>;
  }
  function activityDetails(agent: ManagedSession) {
    const status = statuses.get(agent.id)!;
    const activity = state?.activities?.find(activity => activity.agentId === agent.id);
    const owner = owned.find(run => run.participants.some(member => member.id === agent.id));
    const outcome = outcomes.get(agent.id);
    const execution = state?.executions.find(e => e.agentId === agent.id);
    return <>{activity?.lastReported && activity.updatedAt && <time dateTime={activity.updatedAt}>{new Date(activity.updatedAt).toLocaleString()} · </time>}{status.detail} {activity?.detail && !status.detail.includes(activity.detail) && <>{activity.detail} </>}{owner ? `Controller ${owner.status}${owner.status === 'paused' ? ' but still holds this agent’s turns' : ''}.` : 'Not driven by the controller.'}
      {outcome?.outcome && <p className={`outcome ${outcome.outcome}`}>{outcome.outcome} · {outcome.reason}</p>}
      {execution && <span className="badge">{execution.status.toUpperCase()}</span>}</>;
  }
  function inspectSetup() {
    if (!setupHold) return;
    setReveal({ ...setupHold.destination, nonce: Date.now() }); showTab('workspaces');
  }
  function issueAction(item: typeof access.items[number]) {
    if (['identity', 'process', 'agent'].includes(item.id)) return <CommandButton type="button" className="inline-link" disabled={busy || checking} onClick={recheckNow}>{checking ? 'Checking…' : 'Recheck agents'}</CommandButton>;
    if (item.id === 'workflow' && status && status.step !== 'take_control' && status.step !== 'pause')
      return <button type="button" className="inline-link" onClick={focusRun}>Show in Activity</button>;
    if (item.id === 'setup') return <button type="button" className="inline-link" onClick={inspectSetup}>Inspect in Projects</button>;
    if (item.id.startsWith('input:')) {
      const agentId = item.id.slice('input:'.length);
      return <button type="button" className="inline-link" onClick={() => showAgentTerminal(agentId)}>Show terminal</button>;
    }
  }
  function renderItem(item: typeof access.items[number]) {
    const records = item.id === 'manual' ? unresolvedManual : item.id === 'keyboard' ? manualHere.filter(m => m.live && m.recoveryRequired) : [];
    return <li key={item.id} id={`access-item-${item.id}`} tabIndex={-1}>
      {item.scope === 'server' && <span className="badge">Server-wide</span>} {item.text}{' '}
      {item.id === 'request' && requestIssue && <details><summary>Request details</summary>
        <p>{tilde(requestIssue.detail)}</p><code>{requestIssue.id}</code></details>}
      {!!records.length && <details><summary>Input details</summary>{records.map(m =>
        <p key={m.id}>{m.reason} · {m.bytes} input bytes · {m.runs.length} affected runs</p>)}</details>}
      {item.id === 'identity' && <div className="access-item" role="group" aria-label="Workspace reset">
          <span>{owned.length ? 'Inspect the participants before taking control. Once released, a supported CLI in the same pane and directory can be rediscovered.' : 'Inspect the terminal before resetting the workspace.'}</span>
          <div className="pane-buttons">{issueAction(item)}
            {resetFor !== resetKey && <button type="button" className="danger" disabled={resetBlocked} onClick={() => setResetFor(resetKey)}>Reset workspace…</button>}</div>
          {resetFor === resetKey && <><p>Reset saved names and group selection for every agent on <span className="mono" title={project}>{project && tilde(project)}</span>? Live agents will appear with their default names. Files, commits, running CLIs and command history are kept.</p>
            <div className="pane-buttons"><CommandButton type="button" disabled={resetBlocked} onClick={() => resetWorkspace()}>Confirm workspace reset</CommandButton>
            <button type="button" disabled={busy} onClick={() => setResetFor(null)}>Keep configuration</button></div></>}</div>}
      {item.id !== 'identity' && issueAction(item)}
      {item.id === 'activity' && !owned.length && unknownActivity.map(s => <div key={s.id} className="pane-buttons access-agent" role="group" aria-label={`Status of ${s.label}`}>
        {visible.some(v => v.id === s.id) && <button type="button" className="quiet" onClick={() => showAgentTerminal(s.id)}>Show {s.label} terminal</button>}
        {canResetStatus(s) && <CommandButton type="button" disabled={busy} title={markReadyHelp(s.label)} onClick={() => markReady(s)}>Mark {s.label} ready</CommandButton>}
      </div>)}
    </li>;
  }
  const common = { token, state: state!, git, draftKey, text, setText, viewEpoch, blockedReason: controlReason, workspaceError, agentsKey: JSON.stringify([card?.agents ?? null, [...inputBlocks]]), busy, submit: guarded, consent, setConsent, runMark,
    recheck: recheckRevision, refresh, onRecheck: recheckAll, onMessage: setMessage, onUncertain: reportUncertain, onSent: showActiveTerminal, override, onOpenAccess: () => openAccess() };
  const agentControl = (agent: ManagedSession) => {
    if (!state) return null;
    const active = agent.id === displayed;
    return <section key={agent.id} id={`control-panel-${agent.id}`} className="control-agent" hidden={!active}
      role={visible.length > 1 ? 'tabpanel' : undefined} aria-labelledby={visible.length > 1 ? `control-tab-${agent.id}` : undefined}>
      {inputRun && <InteractionComposer token={token} state={state} run={inputRun} step={status?.step} agent={agent} draftKey={`draft:${scope}:${agent.id}`} blockedReason={liveInputReason || identityReason(resetAgents, unknownAgents) || cardReason(agent)} viewEpoch={viewEpoch} refresh={refresh} onSent={() => showActiveTerminal(agent.id)} active={active} override={inputOverride} />}
      {inputRun && active && override && <TakeControlHere key={viewEpoch} override={override} open={inputRun.status !== 'running' && !terminalFollowUp} disabled={busy || stale || !state.inputEnabled} submit={guarded} onMessage={setMessage} onDone={recheckAll} />}
    </section>;
  };
  // Access already handles takeover.
  const runStep = ownedRun && status && status.step !== 'take_control' && (status.step === 'pause'
    ? <CommandButton type="button" className="quiet" disabled={busy} title="Stops further turns and keeps the run. The agent is not interrupted." onClick={() => action(ownedRun, 'pause')}>Pause controller</CommandButton>
    : status.step === 'next_turn' ? <CommandButton type="button" disabled={busy || stale || !state?.inputEnabled} onClick={() => action(ownedRun, 'continue')}>{ownedRun.planning && !ownedRun.implementation ? 'I checked readiness — Next planning turn' : 'I checked readiness — Next turn'}</CommandButton>
    : <button type="button" onClick={focusRun}>{status.step === 'inspect_handoff' ? 'Inspect queued handoff' : status.step === 'review_plan' ? 'Review plan' : 'Inspect checkpoint'}</button>);
  const runStatusBar = ownedRun && status && <div className="run-status" role="group" aria-label="Controller run">
    <span className="badge">{ownedRun.discussion ? 'DISCUSS' : ownedRun.stage ? 'STAGE RELAY' : ownedRun.implementation ? 'IMPLEMENTATION' : ownedRun.planning ? 'PLAN' : ownedRun.standalone ? 'STANDALONE' : 'STAGE RELAY (PRE-UPGRADE)'}</span>
    {ownedRun.status === 'running' && <span className="command-spinner" aria-hidden="true" />}
    <h2>{status.phrase}</h2>
    <span className="badge">{ownedRun.automaticTurns}/{ownedRun.turnLimit} automatic turns</span>
    {runStep}
  </div>;
  // The Activity heading keeps the run summary visible when details are collapsed.
  const runCards = !state ? [] : owned.map((run) => <section key={run.id} className="run-card" aria-label="Who controls the agents">
            <div className="section-heading"><h3>{run.participants.map(p => p.label).join(' ⇄ ')}</h3>
              <HelpTip label="About the controller" help={`The controller is this server: while it drives this checkout it decides what these agents are sent next and judges their completions. Pausing it never interrupts an agent; taking control is in Control access.${run.status === 'paused' ? ' The controller is paused, not the agents.' : ''}`} />
            </div>
            {(() => { // Which command this run owns: the current turn's target and its text, so a paused run is recognisable.
              const turn = state.executions.find((e) => e.commandId === run.currentCommandId);
              const text = run.standalone?.text ?? turn?.input.text ?? '';
              const target = run.participants.find((p) => p.id === turn?.agentId)?.label;
              return text || target ? <p className="run-command">{target ? <>{turn?.status === 'delivered' || turn?.status === 'finished' ? 'Sent to' : 'For'} <strong>{target}</strong>{text ? ': ' : ''}</> : ''}{text && <span className="command-text" title={text}>“{text.length > 160 ? `${text.slice(0, 160)}…` : text}”</span>}</p> : null;
            })()}
            <p>{run.reason}</p>
            <HandoffProgress run={run} />
            {!run.recovery && run.status === 'paused' && run.blockedHandoff && <BlockedHandoff key={`${run.blockedHandoff.revision}:${runViewEpoch}`} handoff={run.blockedHandoff}
              disabled={busy || stale || !state.inputEnabled || manualHere.some(s => s.live || s.reconciliationRequired)} onRecheck={() => action(run, 'recheck')} />}
            {run.implementation && <p className="mono">{run.implementation.policy} · {run.implementation.branch} · turn {run.implementation.turn} · accepted {run.implementation.acceptedSha.slice(0, 12)}{run.implementation.candidateSha ? ` · candidate ${run.implementation.candidateSha.slice(0, 12)}` : ''}</p>}
            {run.planning && <PlanningProgress token={token} run={run} git={card?.git} stageEnabled={state.legacyEnabled} disabled={busy || stale || !!run.recovery || !state.inputEnabled} refresh={refresh} onMessage={setMessage} onPause={() => action(run, 'pause')} viewEpoch={runViewEpoch} />}
            {!run.recovery && run.status === 'waiting' && run.implementation && <RunPolicy key={`${run.id}:${run.implementation.revision}`} token={token} run={run} disabled={busy || stale} onChanged={refresh} onMessage={setMessage} />}
            {/* Letting the controller continue is the alternative to taking control in Control access. */}
            {!run.recovery && run.status === 'paused' && state.checkpoints?.filter((cp) => cp.runId === run.id && cp.commandId === run.currentCommandId).map((cp) => <CheckpointControls key={`${cp.runId}:${cp.revision}`} token={token} checkpoint={cp} disabled={busy || stale || !state.inputEnabled} refresh={refresh} override={checkpointOverride} viewEpoch={runViewEpoch} />)}
            {!run.recovery && run.status === 'paused' && run.interaction?.active && !run.interaction.fault && run.interaction.disposition && !state.checkpoints?.some((cp) => cp.runId === run.id && cp.commandId === run.currentCommandId) && (() => {
              const unsettled = run.participants.filter((p) => !['idle', 'ready'].includes(state.activities?.find((a) => a.agentId === p.id)?.state ?? 'unknown')).map((p) => p.label);
              return <p className="notice" role="status">No input checkpoint to review yet. It is saved once every agent in this checkout reports settled activity{unsettled.length ? ` (not yet: ${unsettled.join(', ')})` : ''}. Status reset is unavailable while the controller holds this checkout, so if an agent's activity stays unknown, take control in Control access.</p>;
            })()}
          </section>);
  const focusPlacement = (button: HTMLButtonElement) => requestAnimationFrame(() => {
    // A move to the end disables its own button. Keep keyboard focus on the reverse move.
    const target = button.disabled
      ? button.closest('[role="group"]')?.querySelector<HTMLButtonElement>(`[data-axis="${button.dataset.axis}"]:enabled`)
      : button;
    target?.focus({ preventScroll: true });
    target?.scrollIntoView({ block: 'center' });
  });
  const moveButton = (name: 'Activity' | 'Control', direction: 'up' | 'down') => {
    const up = direction === 'up';
    const position = up ? 'above' : 'below';
    const index = panelOrder.indexOf(name);
    const target = index + (up ? -1 : 1);
    // Control can leave a shared row in either direction. Activity moves past the whole row.
    const neighbor = beside && name === 'Control' ? 'Agents' : panelOrder[target];
    const help = !hasControl ? 'There are no other panels to move past.'
      : name === 'Control' && controlDrawer ? 'Close the drawer to move Control.'
      : !neighbor ? `Already at the ${up ? 'top' : 'bottom'}.`
      : `Move ${name} ${position} ${beside && name === 'Activity' ? 'Agents and Control' : neighbor}.`;
    return <IconButton data-axis="vertical" icon={<Glyph name={direction} />} align="end" label={`Move ${name} ${direction}`}
      disabled={!hasControl || !neighbor || (name === 'Control' && controlDrawer)} help={help} onClick={e => {
        if (beside) {
          if (name === 'Control') setPanelLayout(position, activityPlacement, false);
          else setPanelLayout(placement, position, collapsed);
        } else {
          const next = [...panelOrder];
          next.splice(index, 1);
          next.splice(target, 0, name);
          const activity = next[0] === 'Activity' ? 'above' : next.at(-1) === 'Activity' ? 'below' : 'between';
          setPanelLayout(next.indexOf('Control') < next.indexOf('Agents') ? 'above' : 'below', activity, collapsed);
        }
        focusPlacement(e.currentTarget);
      }} />;
  };
  const activityPanel = state && (hasControl || ownedRun) && <section key="activity" className="activity-panel" aria-label="Activity">
    <div className="control-heading">
      <h2 aria-label="Activity"><button type="button" className="control-handle" aria-expanded={!activityCollapsed}
        title={activityAlert ? 'One or more agents need attention.' : undefined}
        aria-controls="activity-details" aria-label={activityCollapsed ? 'Expand Activity' : 'Collapse Activity'} onClick={() => setActivityCollapsed(!activityCollapsed)}>
        Activity {activityAlert && <span className="panel-alert" aria-hidden="true">!</span>} <span aria-hidden="true">{activityCollapsed ? '▸' : '▾'}</span>
      </button></h2>
      {runStatusBar}
      <div className="segmented panel-placement" role="group" aria-label="Activity placement">
        {moveButton('Activity', 'up')}
        {moveButton('Activity', 'down')}
      </div>
    </div>
    <div id="activity-details" hidden={activityCollapsed}>
      {ownedRun && <div id="run-panel" ref={runPanel} tabIndex={-1} className="run-panel">{runCards}</div>}
      {visible.map(agent => {
        const { badge } = statuses.get(agent.id)!;
        return <div key={agent.id} className={needsAttention(agent) ? 'notice' : 'activity-row'}>
          <strong><Icon badge={badge} />{agent.label} · {badgeText(badge)}</strong>
          <div role="group" aria-label={`Activity details for ${agent.label}`}>{activityDetails(agent)}</div>
        </div>;
      })}
      {hasControl && <details className="checkout-disclosure history" open={historyOpen} onToggle={(e) => setHistoryOpen(e.currentTarget.open)}>
        <summary aria-label="Command history" aria-controls="command-history-entries">Command history <span className="details-label">Details</span></summary>
        <div id="command-history-entries" className="history-body" role="region" aria-label="Command history entries" tabIndex={0}>
          <div className="history-tools">
            <span className="muted">Commands on <span className="mono">{project ? nameOf(project) : 'this checkout'}</span></span>
            <button type="button" className="quiet" aria-label="Toggle history order" onClick={() => setHistoryOrder((o) => o === 'desc' ? 'asc' : 'desc')}>{historyOrder === 'desc' ? 'Newest first ↓' : 'Oldest first ↑'}</button>
            <CommandButton type="button" className="quiet" disabled={busy || !project} title="Download this worktree’s runs, turns and handoff journal (reviewed ranges, findings, plans, reported checks, archived handoff patches) as JSON. Cloning the repository does not recover it." onClick={() => exportHistory()}>Export history</CommandButton>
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
        </div>
      </details>}
    </div>
  </section>;
  const positionButton = (position: 'left' | 'right') => {
    const selected = placement === position;
    const help = selected ? `Control is already to the ${position} of Agents.`
      : `Place Control to the ${position} of the Agents panel.${canPlaceBeside ? '' : ' Requires a window at least 1280 pixels wide.'}`;
    return <IconButton data-axis="horizontal" icon={<Glyph name={position} />} label={`Control ${position}`} align="end"
      aria-controls="altcli-control" aria-pressed={selected} disabled={selected || !canPlaceBeside} help={help}
      onClick={e => {
        // Join the Agents row without moving Agents past Activity.
        const activity = activityPlacement === 'between' ? (placement === 'above' ? 'above' : 'below') : activityPlacement;
        setPanelLayout(position, activity, false);
        focusPlacement(e.currentTarget);
      }} />;
  };
  const accessButton = hasControlAccess && <span className="hint access-hint">
    <button type="button" id="control-access-entry" ref={accessEntry} className={`quiet access-entry${access.attention ? ' attention' : ''}`}
      aria-expanded={accessOpen} aria-controls="control-access" onClick={e => toggleAccess(e.currentTarget)}>
      {accessLabel}{access.attention && <span className="sr-only"> (action needed)</span>}
    </button>
    {keyboardOwner && <span role="tooltip" className="hint-bubble">{accessLabel}</span>}
  </span>;
  const accessDetails = hasControlAccess && <section id="control-access" ref={accessPanel} tabIndex={-1} className="panel control-access" aria-label="Control access" hidden={!accessOpen}>
      <div className="section-heading"><h2>Control access</h2>{composer && <button className="quiet" onClick={() => showControl()}>Back to action</button>}<button type="button" className="quiet" onClick={closeAccess}>Close</button></div>
      <p className="fine access-scope">{project ? <>Checkout <span className="mono" title={project}>{tilde(project)}</span></> : 'Server-wide manual input'}{current ? <> · selected agent <strong>{current.label}</strong></> : ''}
        {' · '}workflow held by {owned[0] ? `system (${owned[0].status})` : 'you'}
        {' · '}input: {inputLabel}</p>
      {!!urgentItems.length && <><h3>Needs you</h3><ul className="access-items" aria-label="What to notice">{urgentItems.map(renderItem)}</ul></>}
      {!!takeSteps.length && <TakeControl key={JSON.stringify([project, takePlan, viewEpoch, accessOpen])} worktree={project ? tilde(project) : 'server-wide manual input'} steps={takeSteps} disabled={busy} onConfirm={() => takeControl(takePlan)}
        onPause={owned.some((r) => r.status !== 'paused') ? () => Promise.all(owned.filter(r => r.status !== 'paused').map(run => action(run, 'pause'))) : undefined} />}
      {!!otherNotes.length && <div className="access-section"><h3 id="other-notes">Other notes</h3>
        <ul className="access-items" aria-labelledby="other-notes">{otherNotes.map(renderItem)}</ul></div>}
      {project && latestRun && !owned.some(r => r.id === latestRun.id) && <details className="panel latest-run" open={latestOpen} onToggle={(e) => setLatestOpen(e.currentTarget.open)}>
          <summary><h2>Last command the controller drove</h2><span className={`badge ${latestRun.status === 'stopped' ? 'warning' : ''}`}>{latestRun.status === 'stopped' ? 'CONTROL RETURNED TO YOU' : latestRun.status.toUpperCase()} · {latestRun.automaticTurns}/{latestRun.turnLimit} automatic turns</span></summary>
          <p className="muted">{latestRun.participants.map((p) => p.label).join(' ⇄ ')}{latestRun.discussion ? ' (discussion)' : latestRun.implementation ? ` (group "${latestRun.implementation.group.name}")` : latestRun.planning ? ` (planning group "${latestRun.planning.group.name}")` : latestRun.pairId ? ` (group "${latestRun.pairId}")` : ' (single-agent turn)'} · {latestRun.reason} · {timeOf(latestRun.updatedAt)}</p>
          <HandoffProgress run={latestRun} />
          {latestRun.planning && <details><summary>Retained plan and authorization</summary>
            <PlanningProgress token={token} run={latestRun} disabled refresh={refresh} onMessage={setMessage} onPause={() => {}} /></details>}
        </details>}
    </section>;
  const controlTitle = <>Control{access.attention && <span className="panel-alert" aria-hidden="true">!</span>}</>;
  // Move the same keyed pane so keyboard order follows placement without remounting the draft or terminals.
  const control = state && <section key="control" ref={controlPane} tabIndex={-1}
      className={`control-pane${controlDrawer ? ' drawer' : ''}`} aria-label="Control"
      onKeyDown={(e) => { if (controlDrawer && e.key === 'Escape') { e.stopPropagation(); closeDrawer(); } }}>
      <div className="control-heading">
        <h2 aria-label="Control" title={access.attention ? 'Access needs attention.' : undefined}>{canCollapse ? <button type="button" className="control-handle" aria-expanded={!controlHidden} aria-controls="altcli-control"
          aria-label={controlHidden ? 'Expand Control' : 'Collapse Control'} onClick={e => {
            setPanelLayout(controlPlacement, activityPlacement, !controlHidden);
            focusPlacement(e.currentTarget);
          }}>
          {controlTitle} <span aria-hidden="true">{controlHidden ? '▸' : '▾'}</span>
        </button> : controlTitle}</h2>
        {accessButton}
        <RunSettingsRow settings={settings} notice={settingsNotice} owned={!!ownedRun} settingsOpen={panel === 'settings'}
          onSettingsToggle={() => choosePanel(panel === 'settings' ? null : 'settings')}
          onProjects={editGroup} discuss={phase === 'discuss'} />
        {controlDrawer && <button type="button" className="quiet drawer-close" onClick={closeDrawer}>Close drawer</button>}
        <div className="segmented panel-placement" role="group" aria-label="Control pane placement">
          {positionButton('left')}
          {positionButton('right')}
          {moveButton('Control', 'up')}
          {moveButton('Control', 'down')}</div>
      </div>
      {accessDetails}
      <RunSettingsEditor open={phase !== 'discuss' && panel === 'settings'} onClose={closeRunSettings}
        saving={pendingPreferences?.projectId === selectedProjectId && !!pendingPreferences} groupName={pair?.name} settings={settings} git={git} members={recipients} sessions={sessions} disabled={busy || !!sharedReason} notice={settingsNotice} projectName={selectedProject?.name} />
      <div className="control-body" id="altcli-control" hidden={controlHidden}>
        {inputRun && sharedInput && <InteractionComposer key={`update:${inputRun.id}`} token={token} state={state} run={inputRun} step={status?.step}
          draftKey={`update:${inputRun.id}`} blockedReason={liveInputReason} viewEpoch={viewEpoch}
          refresh={refresh} onSent={showActiveTerminal} active override={inputOverride} />}
        {latestRun?.discussion && <DiscussionAnswers key={latestRun.id} run={latestRun} onInclude={references => {
          setConsent(''); setText(current => [current, references].filter(Boolean).join('\n\n'));
          requestAnimationFrame(() => controlPane.current?.querySelector<HTMLTextAreaElement>('textarea')?.focus());
        }} />}
        {(!inputRun || inputRun.stage) && <>
          <div className="control-choices request-controls">
            {!ownedRun && <div className="segmented" role="group" aria-label="Phase">
              {(['discuss','plan','implementation'] as const).map(mode => <button key={mode} type="button" className={phase === mode ? 'selected' : 'quiet'}
                aria-pressed={phase === mode} onClick={() => { setConsent(''); setPhase(mode); setReviewOnly(false); }}>
                {mode === 'plan' ? 'Plan & Implement' : mode === 'discuss' ? 'Discuss' : 'Implement'}
              </button>)}
            </div>}
            {pair && <div className="ask-agents" role="group" aria-label={phase === 'discuss' ? 'Agents to ask' : phase === 'plan' ? 'Planners' : 'Agents to implement'}>
              <span>{phase === 'plan' ? 'For this request · select two' : 'For this request'}</span>
              {members.map(id => <label key={id}><input type="checkbox" checked={recipients.includes(id)} disabled={busy} onChange={() => {
                setConsent(''); setReviewOnly(false); setUnchecked(unchecked.includes(id) ? unchecked.filter(other => other !== id) : [...unchecked, id]);
              }} />{visible.find(agent => agent.id === id)?.label ?? id}</label>)}
              <button type="button" className="inline-link" onClick={editGroup}>Edit saved group</button>
            </div>}
            {actionable && first && (fixed || second) && phase !== 'discuss' && <div className="control-choices actor">
              {fixed ? <><span>{first.label} works · {second?.label} reviews</span>
                {phase === 'implementation' && git?.clean && <button className="quiet" aria-pressed={reviewOnly} onClick={() => { setConsent(''); setReviewOnly(!reviewOnly); }}>
                  {reviewOnly ? `Work with ${first.label}` : `Review existing changes with ${second?.label}`}</button>}</>
                : second && <label>First {phase === 'plan' ? 'implementer' : 'agent'}<select value={first.id} disabled={busy} onChange={e => { setConsent(''); settings.setActor(e.target.value); }}>
                  {recipients.map(id => <option key={id} value={id}>{visible.find(s => s.id === id)?.label}</option>)}</select></label>}
            </div>}
          </div>
          {phase === 'implementation' && actionable && recipient && <PaneActions {...common} group={{ ...pair, members: recipients }} agent={recipient} settings={settings}
            onOpenSettings={() => choosePanel('settings')} onSent={() => { setUnchecked([]); setReviewOnly(false); showActiveTerminal(recipient.id); }} />}
          {phase === 'implementation' && pair && !actionable && <p className="notice" role="status">Select one or two agents for this request. Larger runs are not supported yet.</p>}
          {phase !== 'implementation' && <PlanSetup {...common} group={pair && { ...pair, members: recipients }} settings={settings} target={firstId}
            discuss={phase === 'discuss'} onSent={id => { setUnchecked([]); showActiveTerminal(id); }} />}
        </>}
        {inputRun && !sharedInput && current && <div className="control-agents">
          <div className="control-agent-heading">
            {visible.length > 1 ? agentTabs('control') : <strong>{current.label}</strong>}
            {activityButton(current, statuses.get(current.id)!.badge)}
          </div>
          {visible.map(agentControl)}
        </div>}
      </div>
    </section>;
  function reportWorkStarted() {
    if (generation.current !== unlockedGeneration) return;
    // Only a state read begun after the receipt can say whether the work is still active.
    readNumber.current++; setAwaitingStatus(true);
  }
  return <CommandActivityContext.Provider value={{ track: commands.track, reportWorkStarted }}><MemoryContext.Provider value={memory}><HomeContext.Provider value={home}><main className="console-shell">
    <header className="topbar"><div className="wordmark"><span className="brand-mark">A</span> AltCLI</div>
      <nav className="section-tabs" aria-label="Sections">
        <button type="button" className={tab === 'console' ? 'selected' : ''} aria-pressed={tab === 'console'} onClick={() => showTab('console')}>Console</button>
        <button type="button" className={tab === 'workspaces' ? 'selected' : ''} aria-pressed={tab === 'workspaces'} onClick={() => showTab('workspaces')}>Projects</button>
        <button type="button" className={tab === 'agents' ? 'selected' : ''} aria-pressed={tab === 'agents'} onClick={() => showTab('agents')}>Agents</button>
        <button type="button" className={tab === 'settings' ? 'selected' : ''} aria-pressed={tab === 'settings'} onClick={() => showTab('settings')}>Settings</button></nav>
      <div className="toolbar">
        {/* Host status on every tab. Helper's terminal holds nothing, so outside Guide it shows attention and connection only. */}
        {tab === 'agents' && agentKind === 'helper' && helperSection !== 'guide' ? <div className="heading-status">{attentionEntry}{connection}</div> : headingStatus}
        <button className="quiet" onClick={lock} disabled={busy}>Lock</button></div></header>
    <CommandStatus pending={commands.pending} state={state} discovery={discovery} stale={state ? stale : !!error} discoveryStale={!!discoveryError}
      upgrade={activeUpgrade ? {name:cliNames[activeUpgrade.cli], stale:!!installationError} : null}
      awaitingStatus={awaitingStatus} />
    {/* The selected section tab names the page; the heading stays for assistive technology. */}
    <h1 className="sr-only">{tab === 'workspaces' ? 'Projects and agents' : tab === 'settings' ? 'Settings' : tab === 'agents' ? 'Agents' : 'Agent console'}</h1>
    {state?.sharedDatabaseWarning && <div className="notice" role="alert">{state.sharedDatabaseWarning}</div>}
    {error && <div className="notice error" role="alert">{tilde(error)} {refused ? <button type="button" onClick={lock}>Enter another token</button>
      : <CommandButton onClick={() => refresh()}>Refresh</CommandButton>}</div>}
    {state && <>
    {tab === 'agents' && agentKind === 'background' && backgroundSection === 'attention' && feedback('attention')}
    <div className="section-panel" hidden={tab !== 'workspaces'}>
      {feedback('projects')}
      <Workspaces onProfiles={(projectId, tree) => {
        setProfileOrigin({ projectId, worktreeId: tree.id, path: tree.path });
        setAgentKind('workspace'); setWorkspaceSection('profiles'); showTab('agents');
      }} token={token} manualSessions={state.manualSessions ?? []} tmuxHost={state.mode==='tmux'} clientInstanceId={clientInstanceId} terminalEnabled={!!config?.terminalEnabled} disabled={busy} discovery={discovery} discoveryError={discoveryError} onRecheck={() => recheck()}
        inputEnabled={state.inputEnabled} runs={state.runs} selectedRoot={project ?? null} onSelectWorktree={chooseWorktree}
        launchEnabled={config?.launchEnabled === true} overrideFor={worktreeOverride} sessions={sessions} pairs={groups} lockedRepositories={[...setupHolds.map((hold) => hold.root), ...state.runs.filter((run) => ['running','waiting','paused'].includes(run.status)).map((run) => run.repository)]}
        onSelectWorkspace={chooseWorkspace} consoleLink={consoleLink} viewEpoch={viewEpoch} reveal={reveal}
        onChanged={async () => { await Promise.all([refresh(), recheck()]); }} />
    </div>
    <div className="section-panel" hidden={tab !== 'console'}>
      {tab === 'console' && ownedRun?.recovery && <RecoveryDialog key={ownedRun.currentCommandId} run={ownedRun}
        disabled={busy || stale || !state.inputEnabled} onAction={operation => action(ownedRun, operation)} inspect={focusRun} />}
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
        <span className="context-actions">
          <span className="hint worktree-facts">
            <span role="status" tabIndex={0} aria-label="Worktree details" aria-describedby="worktree-state">
              {git ? `${git.head.slice(0, 7)} · ${gitStatus}` : 'Worktree details'}
            </span>
            <span id="worktree-state" role="tooltip" className="hint-bubble">
              {project && <><span className="path mono" title={project}>{tilde(project)}</span><br /></>}
              {git ? <>{git.branch ?? 'Detached HEAD'}{git.integration && ' · integration branch'} · {gitStatus}<br />
                <span className="mono">{git.head}</span></> : 'Git status unavailable'}
            </span>
          </span>
          <CommandButton className="quiet settings-toggle" aria-describedby={checkoutAlert ? 'checkout-report' : undefined}
            disabled={busy || checking} onClick={recheckNow}>Recheck</CommandButton>
          {!hasControl && accessButton}
          {watchAccess && !accessInView && <button type="button" className="quiet access-entry attention" title={accessLabel}
            aria-controls="control-access" onClick={() => openAccess()}>Review access</button>}
        </span>
        {hasControl && <button type="button" ref={drawerToggle} className="quiet drawer-toggle" aria-expanded={controlDrawer} aria-controls="altcli-control"
            onClick={() => controlDrawer ? closeDrawer() : showControl(true)}>{controlDrawer ? 'Close control drawer' : 'Open control drawer'}</button>}
      </div>
      {/* Keep warnings and their recovery actions available even when Activity is collapsed. */}
      <div className="checkout-alerts">
        {checkoutAlert && <p id="checkout-report" className="notice" role={workspaceError || card?.gitError ? 'alert' : 'status'}>
          {workspaceError || card?.gitError ? tilde(workspaceError || card?.gitError || '') : <>Inspected branch {inspectedBranch ?? 'detached HEAD'} {git && `@ ${git.head.slice(0, 7)}`}</>}
        </p>}
        {visible.filter(agent => outcomes.get(agent.id)?.outcome === 'strong_objection').map(agent => <p className="notice" role="status" key={agent.id}>
          {agent.label} · reviewer objection <button className="inline-link" onClick={e => openAgentDetails(agent.id, e.currentTarget)}>Review details</button></p>)}
        {(ownedRun?.implementation ? ownedRun.implementation.latestPublication?.entry.decision === 'object'
          : !!Object.keys(ownedRun?.planning?.objections ?? {}).length) && <p className="notice" role="status">
          Reviewer objection <button className="inline-link" onClick={focusRun}>Inspect objection</button></p>}
        {leadingIssue && <div ref={checkoutWarning} className="notice" role={leadingIssue.id === 'request' || leadingIssue.id === 'delivery' ? 'alert' : 'status'}>
          {leadingIssue.short}{(leadingIssue.id === 'request' || leadingIssue.id === 'delivery') && ' · Inspect the terminal before sending again.'}{' '}
          {!accessOpen && issueAction(leadingIssue)}
          {issueHasDetails && <button type="button" className="details-label"
            aria-label={checkoutIssues.length > 1 ? `Review ${checkoutIssues.length} issues` : `Details: ${leadingIssue.short}`}
            aria-expanded={accessOpen} aria-controls="control-access" onClick={e => toggleAccess(e.currentTarget, leadingIssue.id)}>
            {checkoutIssues.length > 1 ? `Review ${checkoutIssues.length} issues` : 'Details'}</button>}
        </div>}
      </div>
      {/* Recovery stays available after the last agent leaves the worktree. */}
      {!hasControl && accessDetails}
      {feedback(consoleKey)}
      {!hasControl && activityPanel}
      {!hasControl && <section className="panel empty-console"><h2>No eligible agents here yet</h2>
        <p className="muted">{missingTree ? <>This worktree is no longer available. Choose another worktree in {selectedProject.name}.</> : selectedProject?.error ?? selectedTree?.error ?? card?.agents.find((agent) => !agent.external && agent.reason && (agent.kind === 'codex' || agent.kind === 'claude'))?.reason ?? (project ? <>Start coding CLIs in <span className="mono" title={project}>{tilde(project)}</span>, then Recheck in Projects and choose Add agent… under External agents.</> : 'Choose a project and worktree with running coding agents. Nothing is sent until you explicitly start work.')}</p>
        <button type="button" className="primary" onClick={editGroup}>Open Projects</button></section>}
      {hasControl && <div className={`workbench ${placement}${controlHidden ? ' collapsed' : ''}`}>
        {panelOrder.map(name => name === 'Activity' ? activityPanel : name === 'Control' ? control :
        <div key="agents" className="terminal-stage" ref={stage}>
        <div className="control-heading">
          <h2 aria-label="Agents"><button type="button" className="control-handle" aria-expanded={!agentsCollapsed} aria-controls="altcli-agents"
            aria-label={agentsCollapsed ? 'Expand Agents' : 'Collapse Agents'} onClick={() => setAgentsCollapsed(!agentsCollapsed)}>
            Agents <span aria-hidden="true">{agentsCollapsed ? '▸' : '▾'}</span>
          </button></h2>
          <button id="checkout-agents-entry" type="button" className="quiet settings-toggle" aria-expanded={agentsOpen} aria-controls="checkout-agents"
            onClick={() => { agentDetailTrigger.current = null; if (agentsOpen) closeAgents(); else choosePanel('agents'); }}>Status ({checkoutAgents.length})</button>
          {terminalTabs && !narrow && agentTabs('terminal')}
          {visible.length > 1 && <div className="pane-layout" role="group" aria-label="Pane layout">
            <span className="segmented">
              <IconButton icon={<PaneLayoutIcon layout="focus" />} label="Focus mode" align="end" aria-pressed={layout === 'focus'}
                help="Show one agent at a time. Switch tabs or follow the next agent that starts working." onClick={() => chooseLayout('focus')} />
              <IconButton icon={<PaneLayoutIcon layout="parallel" />} label="Side by side" align="end" aria-pressed={layout === 'parallel'} disabled={narrow}
                help={narrow ? 'Side by side needs a wider window.' : 'Show agent panes side by side.'} onClick={() => chooseLayout('parallel')} />
              <IconButton icon={<PaneLayoutIcon layout="stacked" />} label="Stacked" align="end" aria-pressed={layout === 'stacked'}
                help="Stack agent panes vertically." onClick={() => chooseLayout('stacked')} />
            </span>
            {visible.length === 2 && <IconButton icon={<Glyph name="swap" />} label="Swap agents" align="end" disabled={busy}
              help="Swap the two agent panes. Their order sets the default first agent for new requests."
              onClick={() => movePane(visible[1]!.id, visible[0]!.id)} />}
          </div>}
          {terminalTabs && narrow && agentTabs('terminal')}
        </div>
        {/* The selected checkout's agents, including those outside the group. */}
        <section id="checkout-agents" className="panel status" aria-labelledby="agents-heading" hidden={!agentsOpen}>
          <div className="section-heading"><h2 id="agents-heading">Agents in this checkout</h2>
            <span className="muted">{project ? <span className="mono" title={project}>{tilde(project)}</span> : 'No checkout selected'} · {checkoutAgents.length}</span><button className="quiet" onClick={closeAgents}>Close</button></div>
          {pair && members.every(id => liveLaunchIds.has(id)) && <p className="fine">Group {pair.name} · {members.map(id => sessions.find(agent => agent.id === id)?.label ?? id).join(' ⇄ ')}</p>}
          {checkoutAgents.length ? <div className="table-scroll"><table><thead><tr><th>Agent</th><th>State</th><th>Detail</th><th>When</th></tr></thead>
            <tbody>{checkoutAgents.map((s) => { const status = statuses.get(s.id)!;
              const observedAt = state.activities?.find(activity => activity.agentId === s.id)?.updatedAt ?? status.when;
              return <tr key={s.id} id={`agent-detail-${s.id}`} tabIndex={-1}><td>{s.label} <small className="mono muted">{s.agentType} · {locationOf(s)} {s.identity.paneId}</small>
                {!members.includes(s.id) && ' · not in group'} {projectLink(s)}</td>
                <td><span className="state"><Icon badge={status.badge} />{badgeText(status.badge)}</span></td>
                <td className="command-text">{activityDetails(s)}
                  {canResetStatus(s) && <div><CommandButton type="button" className="inline-link" disabled={busy} title={markReadyHelp(s.label)}
                    onClick={() => markReady(s)}>Mark {s.label} ready</CommandButton></div>}</td>
                <td className="mono muted">{observedAt ? timeOf(observedAt) : ''}</td></tr>; })}</tbody></table></div>
            : <p className="muted">No live AltCLI-launched agents found in this checkout.</p>}
        </section>
        <section id="altcli-agents" className={`panes ${layout}`} aria-label="Agent output" hidden={agentsCollapsed}>{visible.map((s) => {
          const snapshot = state.snapshots.find((p) => p.agentId === s.id);
          const visibleOutcome = outcomes.get(s.id);
          const status = statuses.get(s.id)!; const activity = state.activities?.find((a) => a.agentId === s.id);
          const attention = status.badge === 'attention';
          const cliChanged = state.instances.some(instance => instance.agentId === s.id && instance.status === 'replaced');
          const stateIcon = !attention && <Icon badge={status.badge} />;
          const reorder = layout !== 'focus' && visible.length > 2;
          const heading = <div className="pane-heading">
            {reorder && <button type="button" className="quiet pane-grip" draggable disabled={busy}
              aria-label={`Reorder ${s.label}`} title="Drag to another panel or use the arrow keys. Click to move first."
              onDragStart={e => { dragging.current = s.id; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('application/x-altcli-pane', s.id); }}
              onDragEnd={() => { dragging.current = null; }}
              onClick={() => movePane(s.id, visible[0]!.id)}
              onKeyDown={e => {
                const step = ['ArrowLeft', 'ArrowUp'].includes(e.key) ? -1 : ['ArrowRight', 'ArrowDown'].includes(e.key) ? 1 : 0;
                if (step) { e.preventDefault(); movePane(s.id, visible[visible.indexOf(s) + step]?.id ?? s.id); }
              }}>⠿</button>}
            {terminalTabs ? <h2>{s.label}</h2> : <h2><button type="button" className="pane-name" aria-pressed={s.id === displayed}
              aria-describedby={`agent-state-${s.id}`} onClick={() => select(s.id)}>{stateIcon}{s.label}</button></h2>}
            {attention ? <IconButton id={`agent-state-${s.id}`} icon={<Glyph name="alert" />} label={`Attention for ${s.label}`}
              help={`Attention for ${s.label}. ${cliChanged ? 'The registered CLI was replaced. ' : ''}${manualHeld ? 'Manual input also holds this checkout. ' : ''}Open details.`}
              onClick={e => inspectAgentAttention(s, e.currentTarget)} /> : activityButton(s, status.badge, `agent-state-${s.id}`)}
          </div>;
          const target = snapshot?.launch;
          const unavailable = snapshot?.status === 'unavailable';
          const output = !unavailable && <Output label={`${s.label} output`} memoryKey={`scroll:${ws}:${s.id}`}
            text={snapshot?.text || 'Waiting for a capture'} />;
          const recoveryNotice = unavailable && <div className="notice" role="group" aria-label={`${s.label} output`}>
            <p>{snapshot.error || 'Terminal capture is unavailable.'}</p>{target
              ? <button type="button" onClick={() => openDestination({ surface: 'launch', ...target, repository: s.repository })}>Close or recreate tmux session…</button>
              : <details><summary>Close or recreate in tmux…</summary>
                <p>Use <code>tmux -S SOCKET list-sessions</code> with the recorded socket <code>{s.identity.socketPath}</code>. Attach to the intended session and inspect it before running <code>kill-session</code> in its tmux command prompt.
                  To create a fresh session, open the checkout in a host shell and run <code>tmux -S SOCKET new-session</code> with the same socket.</p>
              </details>}</div>;
          return <article key={s.id} id={`agent-pane-${s.id}`} tabIndex={-1} aria-label={`${s.label} pane`} hidden={layout === 'focus' && s.id !== displayed} className={`pane ${s.id === displayed ? 'active' : ''}`}
            onDragOver={e => { if (reorder && dragging.current) e.preventDefault(); }}
            onDrop={e => {
              if (!reorder || !dragging.current) return;
              e.preventDefault(); movePane(dragging.current, s.id); dragging.current = null;
            }}>
            <div role={terminalTabs ? 'tabpanel' : undefined} id={`terminal-panel-${s.id}`} aria-labelledby={terminalTabs ? `terminal-tab-${s.id}` : undefined}>
            <ClearContext token={token} agent={s} activity={activity} busy={busy} viewKey={viewKey} override={checkpointOverride} submit={guarded} refresh={refresh} onUncertain={reportUncertain}
                blocked={!state.inputEnabled ? 'Read-only console: input is disabled.' : stale || checking ? 'Wait for the console to refresh.'
                  : setupHold?.reason || inputBlocks.get(s.id) || cardReason(s) || (owned.length ? 'Let the run finish or take control in Control access before clearing context.'
                  : transportHold || unknownRequest ? 'Inspect and reconcile the uncertain delivery in Control access first.' : '')}>
              {(clearContext, confirmation) => {
                const interruptBlock = liveInputReason || inputBlocks.get(s.id) || cardReason(s);
                const tools = <><IconButton icon="■" label={`Send Ctrl+C to ${s.label}`} disabled={!!interruptBlock}
                  help={interruptBlock || 'Send Ctrl+C once to interrupt this terminal. Automation stays held for inspection.'}
                  onClick={() => interrupt(s, activity)} />{clearContext}{projectLink(s)}</>;
                const notices = <>{confirmation}{recoveryNotice}
                  {inputBlocks.has(s.id) && <p className="notice" role="status">{inputBlocks.get(s.id)}</p>}
                  {visibleOutcome?.outcome && <div className={`outcome ${visibleOutcome.outcome}`}>{visibleOutcome.outcome}: {visibleOutcome.reason}</div>}</>;
                return config?.terminalEnabled && s.registrationId ? <NativeTerminal ref={handle => {if(handle)terminals.current.set(s.id,handle);else terminals.current.delete(s.id);}} token={token} target={{agentId:s.id,registrationId:s.registrationId}} clientInstanceId={clientInstanceId} viewEpoch={viewKey} label={s.label} capturedAt={snapshot?.capturedAt} inputEnabled={state.inputEnabled}
              workspace={s.worktree?.root ?? s.repository} imagesSupported={s.agentType === 'claude' || s.agentType === 'codex'}
              holder={keyboardHolder} cliChanged={cliChanged} held={manualHeld} refresh={refresh} fallback={output} pane={{ heading, attention, onWarning: (trigger, keyboard) => inspectAgentAttention(s, trigger, keyboard), tools, feedback: notices, id: s.identity.paneId }} /> : <>
                  <div className="terminal-tools pane-header">{heading}<div className="terminal-tool-buttons">
                    {tools}{snapshot && <small className="muted">Captured {timeOf(snapshot.capturedAt)}</small>}</div></div>
                  <div>{notices}{output}<div className="pane-footer">{s.identity.paneId}</div></div></>;
              }}
            </ClearContext>
            </div>
          </article>;
        })}</section>
        </div>)}
      </div>}
    </div>
    <div className="section-panel" hidden={tab !== 'settings'}>
      {/* Both sections stay mounted, so switching keeps unsaved profile edits. */}
      <nav className="section-tabs settings-tabs" aria-label="Settings sections">
        <button type="button" className={settingsTab === 'preferences' ? 'selected' : ''} aria-pressed={settingsTab === 'preferences'} onClick={() => setSettingsTab('preferences')}>Console preferences</button>
        <button type="button" className={settingsTab === 'host' ? 'selected' : ''} aria-pressed={settingsTab === 'host'} onClick={() => setSettingsTab('host')}>Host configuration</button></nav>
      {state && <section aria-label="Console preferences" hidden={settingsTab !== 'preferences'}>
        <div className="panel"><ThemePicker /></div>
        <section className="panel" aria-labelledby="browser-access-heading">
          <h2 id="browser-access-heading">Browser access</h2>
          <label className="readiness"><input type="checkbox" checked={stayUnlocked} onChange={(e) => rememberToken(e.target.checked)} aria-describedby="stay-unlocked-help" />
            Stay unlocked on this device</label>
          <p className="fine" id="stay-unlocked-help">Keep the host access token in this browser so reopening the console does not ask for it. Anyone who can use this browser profile can then open the console; the host still checks the token on every request. <strong>Lock</strong> always forgets the token.</p>
        </section>
        <button type="button" onClick={() => openInstallations()}>Agents → CLI installations</button>
        <nav className="panel" aria-labelledby="launch-profile-links-heading">
          <h2 id="launch-profile-links-heading">Launch profiles</h2><p className="fine">Shortcuts to the separate profile editors in Agents.</p>
          <div className="profile-shortcuts">
            <button type="button" onClick={() => { setAgentKind('workspace'); setWorkspaceSection('profiles'); showTab('agents'); }}>Agents → Workspace agents → Profiles</button>
            <button type="button" onClick={() => { setAgentKind('helper'); setHelperSection('profiles'); showTab('agents'); }}>Agents → Helper → Profiles</button>
            <button type="button" onClick={() => { setAgentKind('background'); setBackgroundSection('profiles'); showTab('agents'); }}>Agents → Background assistant → Profiles</button>
          </div>
        </nav>
      </section>}
      <section className="panel settings-panel" aria-label="Host configuration" hidden={settingsTab !== 'host'}>
        <h2>Host configuration</h2>
        {config && <>
          <p className="muted">{config.inputEnabled ? 'Recovery and Stage relay changes save immediately for everyone using this host.' : 'Host input is disabled. These preferences are read-only.'}</p>
          <label className="readiness"><input type="checkbox" aria-busy={savingPreference?.setting === 'autoRecovery' || undefined} checked={savingPreference?.setting === 'autoRecovery' ? savingPreference.enabled : state?.autoRecovery ?? config.autoRecovery} disabled={!!savingPreference || !state || !config.inputEnabled}
            onChange={e => void commands.track('Saving host preference', saveHostPreference({ setting: 'autoRecovery', enabled: e.target.checked }))} />Automatic agent recovery</label>
          <p className="fine">Reopen missing AltCLI agents under their last tmux names using the last saved conversation. A switch just before shutdown may have gone unrecorded.</p>
          <label className="readiness"><input type="checkbox" aria-busy={savingPreference?.setting === 'legacyEnabled' || undefined} checked={savingPreference?.setting === 'legacyEnabled' ? savingPreference.enabled : state?.legacyEnabled ?? config.legacyEnabled} disabled={!!savingPreference || !state || !config.inputEnabled}
            onChange={e => void commands.track('Saving host preference', saveHostPreference({ setting: 'legacyEnabled', enabled: e.target.checked }))} />Stage relay availability</label>
          <p className="fine">Allow new Stage relay runs on eligible branches. Active runs keep their original policy.</p>
          {savingPreference && <p role="status">Saving preference…</p>}
          {preferenceError && <p className="notice error" role="alert">{preferenceError}</p>}
          {tab === 'settings' && settingsTab === 'host' && <PhoneNotices token={token} origins={config.allowedOrigins} enabled={!!state?.inputEnabled && !stale} />}
        </>}
        {configError && <p className="notice error" role="alert">{configError}</p>}
        {config && <details className="deployment"><summary>Deployment settings · read only</summary>
          <p className="muted">Edit the host environment or <span className="mono">web/.env.local</span> and restart the host to change these values.</p>
          <div className="table-scroll"><table><thead><tr><th>Setting</th><th>Value</th><th>Variable</th></tr></thead><tbody>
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
            ['Allowed origins', config.allowedOrigins.join(', '), 'ALTCLI_ALLOWED_ORIGINS', 'http://127.0.0.1:8787, http://localhost:8787'],
            ['Claude config', config.claudeConfigDir, 'CLAUDE_CONFIG_DIR', '~/.claude'],
            ['Codex home', config.codexHome, 'CODEX_HOME', '~/.codex'],
          ] as [string, string, string, string][]).map(([name, value, variable, fallback]) => <tr key={name}><td>{name}</td><td className="mono command-text">{tilde(value)}</td>
            <td className="muted">{variable ? <><span className="mono">{variable}</span>{config.environment.includes(variable) ? ' (set)' : <> · default {fallback}</>}</> : `built in · ${fallback}`}</td></tr>)}
        </tbody></table></div></details>}
        {!config && !configError && <p className="muted">Reading the host configuration…</p>}
      </section>
    </div>
    <div className="section-panel" hidden={tab !== 'agents'}>
      <nav className="section-tabs settings-tabs agent-kinds" aria-label="Agent kinds">
        {AGENT_KINDS.map(([id, name]) => <button type="button" key={id} className={agentKind === id ? 'selected' : ''} aria-pressed={agentKind === id} onClick={() => setAgentKind(id)}>
          {name}{id === 'background' && !!unseenAttention && <> <span className="badge warning">{unseenAttention}</span><span className="sr-only"> not seen</span></>}</button>)}</nav>
      {tab==='agents' && agentKind==='installations' && <>{installationError && <p role="alert">{installationError}</p>}<CliInstallations token={token} rows={installations} recoveries={state?.recoveries ?? []} projects={discovery?.projects ?? []} selected={cliTab} onSelect={setCliTab} enabled={!!config?.launchEnabled && !!state?.inputEnabled} overrideFor={root=>worktreeOverride(root,'launch')} reload={reloadInstallations} onUpgrade={recordUpgrade} open={dest=>{if(dest.surface==='background-settings'){setAgentKind('background');setBackgroundSection('settings');} else openDestination(dest);}}/></>}
      <div hidden={agentKind !== 'workspace'}>
        <nav className="section-tabs settings-tabs" aria-label="Workspace agent sections">
          {WORKSPACE_SECTIONS.map(([id, name]) => <button type="button" key={id} className={workspaceSection === id ? 'selected' : ''} aria-pressed={workspaceSection === id} onClick={() => setWorkspaceSection(id)}>{name}</button>)}</nav>
        {/* Rendered only while shown: it repeats Console's agent status text, which must not exist twice in the page. */}
        {tab === 'agents' && agentKind === 'workspace' && workspaceSection === 'inventory' && <section className="panel" aria-label="Workspace agent inventory">
          <div className="section-heading"><h2>Agents in the selected checkout</h2></div>
          {project && <p className="mono" title={project}>{tilde(project)}</p>}
          {!project ? <p>No checkout is selected. Choose a worktree in Projects.</p>
            : !checkoutAgents.length ? <p>No live managed agents in this checkout. Launch or manage an agent in Projects.</p>
            : <ul className="agent-inventory" aria-label="Agents in the selected checkout">{checkoutAgents.map((s) => { const status = statuses.get(s.id); return <li key={s.id}>
              <div><Icon badge={status?.badge ?? 'unknown'} /> <strong>{s.label}</strong> <span className="muted">{s.agentType} · {badgeText(status?.badge ?? 'unknown')}</span></div>
              {status?.detail && <p className="fine">{status.detail}</p>}
              <button type="button" className="quiet" onClick={() => { showTab('console'); setConsoleTarget(s); }}>Show {s.label} in Console</button></li>; })}</ul>}
          <div className="pane-buttons"><button type="button" className="quiet" onClick={() => showTab('workspaces')}>Choose another worktree in Projects</button></div>
          <p className="fine">Viewing this list changes nothing. Names, membership and launches stay in Projects; instructions stay in Console.</p>
        </section>}
        {/* Stays mounted, so switching keeps unsaved profile edits. */}
        <div hidden={workspaceSection !== 'profiles'}>
          {profileOrigin && (discovery?.projects?.some(p => p.id === profileOrigin.projectId &&
            p.worktrees.some(w => w.id === profileOrigin.worktreeId && w.path === profileOrigin.path))
            ? <button type="button" className="quiet" onClick={() => {
              setReveal({ ...profileOrigin, section: 'launch', nonce: Date.now() });
              setProfileOrigin(null); showTab('workspaces');
            }}>Return to launch in {tilde(profileOrigin.path)}</button>
            : <p role="status">The original worktree is unavailable. Recheck Projects.</p>)}
          {state && <LaunchProfiles installations={installations} onInstallations={openInstallations} key={profilesVersion} token={token} enabled={config?.launchEnabled === true && state.inputEnabled === true} />}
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
        {state && helperSection === 'profiles' && <GlobalAISettings installations={installations} onInstallations={openInstallations} token={token} config={config} enabled={config?.launchEnabled === true && state.inputEnabled === true}
          onSaved={() => setProfilesVersion(v => v + 1)} />}
      </div>
      <section className="panel about" aria-label="How this works" hidden={helperSection !== 'guide'}>
        <div className="section-heading"><h2>How this works</h2></div>
        <p><button className="inline-link" onClick={editGroup}>Choose a worktree and group in Projects</button>, then open <button className="inline-link" onClick={() => showTab('console')}>Console</button>.
          {' '}<strong>Discuss</strong> collects independent answers. <strong>Plan &amp; Implement</strong> prepares a shared plan before coding. <strong>Implement</strong> sends instructions or requests a review.</p>
        <p>Helper’s app tools read recorded information. Its separate terminal accepts typing directly and can share context with the chosen provider.</p>
        <p>On main or the default branch, <strong>Stage-relay review</strong> reviews uncommitted changes. You make the final commit. On a task branch, two peers can choose Stage relay or review a handoff commit.</p>
        <p>Switching views never sends a command. If a run pauses, inspect the agents in <strong>Control access</strong> before continuing or taking control. Closing the browser leaves the workers running.</p>
      </section>
      </div>
      <div hidden={agentKind !== 'background'}>
        <nav className="section-tabs settings-tabs" aria-label="Background assistant sections">
          {BACKGROUND_SECTIONS.map(([id, name]) => <button type="button" key={id} className={backgroundSection === id ? 'selected' : ''} aria-pressed={backgroundSection === id} onClick={() => setBackgroundSection(id)}>{name}</button>)}</nav>
        {tab === 'agents' && agentKind === 'background' && backgroundSection !== 'profiles'
          && <BackgroundAssistant onInstallations={openInstallations} linkedIssue={linkedIssue} token={token} section={backgroundSection} feed={state.attention} stale={stale} onOpen={openDestination} onChanged={refresh} />}
        {backgroundSection === 'profiles' && <GlobalAISettings installations={installations} onInstallations={openInstallations} purpose="background" token={token} config={config} enabled={config?.launchEnabled === true && state.inputEnabled === true}
          onSaved={() => {}} />}
      </div>
    </div>
    </>}
  </main></HomeContext.Provider></MemoryContext.Provider></CommandActivityContext.Provider>;
}
