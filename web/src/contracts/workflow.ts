import type { ManualSession } from './terminals.ts';
import type { AttachmentDescriptor } from './attachments.ts';
import type { AgentId, AgentType, CommandInput, CommandRecord, ConsoleState, HostPreferences, EventInput, PaneIdentity, SessionRegistration, TurnEvent } from './api.ts';
import type { Group, ImplementationRun, ImplementationTurn, JournalRecord, StandaloneStart, WorkspaceGit } from './implementation.ts';
import type { PlanningRun, PlanTurn } from './planning.ts';
import type { Project } from './projects.ts';
import type { Checkpoint, InteractionHold, InteractionRecord, TerminalTurn } from './interactions.ts';
import type { AttentionFeed } from './attention.ts';

export interface WorktreeIdentity { root: string; gitDir: string; indexPath: string }
export interface ManagedSession extends SessionRegistration {
  /** A new registration is a new instance, even when the human label is reused. */
  registrationId: string;
  worktree: WorktreeIdentity | null;
  /** Pid of the CLI in the pane's foreground when registered; a different pid later means the CLI exited or restarted. */
  cliPid?: string | null;
  cwd?: string;
}
/** Whether the registered CLI instance is still the one in the pane. */
export interface InstanceState {
  agentId: string; status: 'current' | 'replaced' | 'unknown';
  /** A verified launch reports to another listener. Absence does not establish readiness. */
  hookPortMismatch?: string;
}
/** CLI activity from native events or explicit human-ready confirmation, never transcript inference.
 * Independent of background-process quiescence and permission to continue a run. */
export interface AgentActivity {
  agentId: string; state: 'ready' | 'working' | 'idle' | 'interrupted' | 'unknown'; updatedAt: string | null; detail: string;
  /** Display history for a current CLI with unknown activity. Null means this process has yet to report. */
  lastReported?: 'ready' | 'working' | 'idle' | 'interrupted' | null;
}
/** Explicit human recovery of missing display evidence; never releases execution ownership. */
export interface ActivityReset { agentId: string; registrationId: string; expectedUpdatedAt: string | null; confirmReady: true }
/** The branch and commit a Stage relay start was confirmed on. The run is bound to them and stops, never switches, when they change. */
export interface StageBinding { branch: string; head: string }
/** `turnLimit` is the run's maximum number of automatic turns, frozen at start; the server default is 20. `stage` is required for a new Stage relay start.
 * `registrations` names the exact instances the human confirmed; a start that binds a discovered or renewed agent requires it. */
export interface StartInput extends CommandInput { pairId?: string; groupRevision?: number; autoContinue?: boolean; turnLimit?: number; pauseOnObjection?: boolean; stage?: StageBinding; registrations?: Record<string, string> }
export type RunStatus = 'running' | 'waiting' | 'paused' | 'completed' | 'stopped';
/** Bounded registry diagnostics; arbitrary task text never enters this contract. */
export interface BackgroundSummary {
  tasks: number | null;
  crons: number | null;
  taskTypes: ('local_bash' | 'local_agent' | 'remote_agent' | 'in_process_teammate' | 'unknown')[];
}
export interface BlockedHandoff {
  commandId: string;
  revision: string;
  backgroundState: 'clear' | 'active' | 'unknown';
  backgroundSummary?: BackgroundSummary;
  publishedSha: string | null;
  publicationError: string | null;
  gate: string;
}
export interface DiscussionStart {
  requestId: string;
  groupId: string;
  groupRevision: number;
  registrations: Record<string, string>;
  text: string;
  baseline: { branch: string | null; head: string };
  confirmReady: true;
}
export interface AnswerIdentity {
  runId: string;
  commandId: string;
  agentId: string;
  registrationId: string;
  briefHash: string;
}
export interface DiscussionRun {
  request: DiscussionStart;
  group: Group;
  fingerprint: string;
  /** One immutable command per selected agent. Absent on older, sequential discussions. */
  turns?: { agentId: string; commandId: string; error?: string }[];
  answers: (AnswerIdentity & { sessionId: string; sourceTurnId: string; text: string })[];
}
export interface RunRecovery {
  state: 'pending' | 'inspect' | 'confirm';
  revision: string;
  evidence: string;
  detail: string;
  next: string;
  result: string;
  recipient?: string;
  writers: string[];
}
export interface RelayRun {
  recovery?: RunRecovery;
  id: string;
  repository: string;
  lockKey: string;
  pairId: string | null;
  participants: ManagedSession[];
  autoContinue: boolean;
  /** Agreement frozen with the run and changeable at a settled boundary: objections pause instead of routing to the author. */
  pauseOnObjection: boolean;
  pauseRequested: boolean;
  status: RunStatus;
  reason: string;
  currentCommandId: string;
  automaticTurns: number;
  turnLimit: number;
  createdAt: string;
  updatedAt: string;
  implementation?: ImplementationRun;
  planning?: PlanningRun;
  standalone?: StandaloneStart;
  discussion?: DiscussionRun;
  /** Immutable images frozen and pinned at admission for plain Send, committed work and Plan; every later assignment of the run carries them. */
  attachments?: AttachmentDescriptor[];
  /** Stage relay binding. A staging run without it predates branch-scoped Stage relay and never dispatches another turn. */
  stage?: StageBinding;
  /** Original text of a direct Stage instruction or existing-change review. */
  stageBrief?: string;
  interaction?: InteractionHold;
  /** Restoring a checkpoint never automatically starts a successor or a phase. */
  restoredCheckpoint?: boolean;
  /** Only an unresolved completion gate may be explicitly rechecked; other pauses revoke it. */
  blockedHandoff?: BlockedHandoff;
  /** An explicit owner-authorized pause (including saved Background permission) or backend restart. Reason and action audit identify
   * the actor. Absent for other pauses; cleared when no longer paused. Attention keeps an explicitly authorized pause quiet. */
  pauseCause?: 'user' | 'restart';
}
/** A live process under a registered pane, as the host reported it. */
export interface ProcessRecord { pid: string; command: string }
/** Server-side background-work evidence for a completion whose hook payload cannot report it (Codex notify). */
export interface BackgroundEvidence { state: 'clear' | 'active'; detail: string }
export interface Execution {
  commandId: string;
  runId: string;
  agentId: string;
  input: CommandInput;
  wireText: string;
  status: 'planned' | 'dispatching' | 'delivered' | 'finished' | 'interrupted' | 'uncertain' | 'rejected';
  sessionId: string | null;
  sourceTurnId: string | null;
  continuation: boolean;
  /** Processes under the pane just before delivery; a completion is clear only when nothing newer survives. */
  baselineProcesses: ProcessRecord[] | null;
  /** Read-only worktree digest just before delivery, for a handoff instruction; a review is scheduled only when the completion digest differs. */
  baselineWorktree: string | null;
  /** Durable link to the grant's predecessor, independent of recent history. */
  previousCommandId?: string;
  /** Input of an unsent Stage assignment. */
  stageFingerprint?: string;
  /** Result observed while waiting for the provider to settle. */
  pendingResult?: string;
  nativeStart?: string;
  implementation?: ImplementationTurn;
  planning?: PlanTurn;
  /** Latest ordered, correlated completion. Retained independently of the bounded event history. */
  completion?: HookEvent;
}
export interface HookEvent extends Omit<EventInput, 'event'> {
  spool?: { key: string; seq: number };
  endReason?: 'clear'|'resume'|'logout'|'prompt_input_exit'|'other'|'unknown';
  startSource?: 'startup'|'resume'|'clear'|'compact'|'fork';
  event: 'session_started' | 'session_ended' | 'turn_started' | 'turn_complete' | 'turn_interrupted' | 'outcome';
  commandId?: string;
  sourceTurnId?: string;
  identity?: PaneIdentity;
  /** Missing lifecycle evidence stays unknown; it is not converted into idle. */
  backgroundState?: 'clear' | 'active' | 'unknown';
  backgroundSummary?: BackgroundSummary;
  /** Monotonically increasing Stop observation within this exact native turn. */
  completionSequence?: number;
  /** The hook process posting this event. It runs under the pane while reporting, so process evidence must not count it. */
  reporterPid?: string;
  /** CLI process and timestamp captured at the native start, retained unchanged by its matching completion. */
  cliPid?: string;
  startedAt?: string;
}
/** A recent command with the run and pair it belonged to, for history filtering. Null when it predates the run ledger. */
export interface HistoryCommand extends CommandRecord { runId: string | null; pairId: string | null; groupId: string | null;
  /** The worktree root its run executed in, so the console shows one checkout's history. */
  repository: string | null }
export interface WorkflowState extends ConsoleState, HostPreferences {
  /** Display warning while another AltCLI server has this database open. */
  sharedDatabaseWarning?: string;
  /** Registration IDs of live workspace agents launched or explicitly adopted in their recorded checkout. */
  liveLaunchSessionIds: string[];
  recoveries?: import('./launches.ts').AgentRecovery[];
  manualSessions?: ManualSession[];
  groups: Group[];
  sessions: ManagedSession[];
  commands: HistoryCommand[];
  runs: RelayRun[];
  /** Operational state is not truncated with the recent-history view. */
  executions: (Execution & { terminalTurn?: TerminalTurn })[];
  instances: InstanceState[];
  activities?: AgentActivity[];
  interactions?: InteractionRecord[];
  checkpoints?: Checkpoint[];
  /** Current attention items for the whole host, independent of the selected checkout. */
  attention?: AttentionFeed;
  /** Work currently executing in the Background assistant, independent of the selected tab. */
  backgroundActivity?: { diagnosis: 'queued' | 'active' | 'uncertain' | null; executing: boolean };
}
export interface HookReceipt { accepted: boolean; reason: string; event: TurnEvent | null; completion?: 'pending' | 'finished' }
/** Continue, recheck, resume and inspect require the displayed command. Recheck, resume and inspect also require its displayed revision. */
export interface RunAction { runId: string; action: 'pause' | 'takeover' | 'continue' | 'recheck' | 'resume' | 'inspect'; confirmReady?: true; expectedCommandId?: string; expectedRevision?: string }

/** How discovery classified a pane's foreground process. Only codex and claude can be group members. */
export type DiscoveredKind = AgentType | 'shell';
/** One live pane inside a discovered workspace: read-only inventory, not a registration, lifecycle or readiness signal. */
export interface WorkspaceAgent {
  /** A discovered host CLI that must be explicitly managed before it can join a group. */
  external?: true;
  /** tmux has retained this pane after its process exited. */
  dead?: true;
  identity: PaneIdentity;
  /** Current tmux location as session:window.pane; informational and may change. */
  location: string;
  command: string;
  kind: DiscoveredKind;
  /** A known coding CLI in a safe pane. Shells, unidentified processes and dead, copy-mode or synchronized panes are not. */
  eligible: boolean;
  /** A live known coding CLI can remain visible in its group while copy mode or synchronized input blocks automation. */
  observable?: boolean;
  reason: string | null;
  /** The saved label when registered; coding CLIs otherwise use the tmux session name, separate from pane identity. */
  label: string;
  registeredAs: AgentId | null;
  /** Read-only identity proposal for an observable pane. Persisted only by an explicit edit or Start. */
  session?: ManagedSession;
}
/** A canonical current working directory inside a Git worktree, with the live panes found there on one tmux server. */
export interface Workspace {
  cwd: string;
  socketPath: string;
  worktree: WorktreeIdentity;
  /** The checked-out branch, or null on a detached HEAD. */
  branch: string | null;
  agents: WorkspaceAgent[];
  /** Pane IDs included by default; users can exclude any eligible member. */
  group: string[] | null;
  git?: WorkspaceGit;
  gitError?: string;
  /** Other workspace directories that resolve to this worktree and index; they cannot run conflicting work. */
  sharesIndexWith: string[];
}
export interface SkippedDirectory { cwd: string; panes: number; reason: string }
export interface WorkspaceDiscovery {
  directoryAgents?: import("./launches.ts").DirectoryAgent[];
  /** Project-centered inventory; workspaces below retain the exact-directory collaboration contract. */
  projects?: Project[];
  workspaces: Workspace[];
  /** Directories with live panes that are not inside a Git worktree or could not be inspected. */
  skipped: SkippedDirectory[];
  /** Set when the pane listing itself failed, e.g. no tmux server. */
  error: string | null;
  discoveredAt: string;
}
/** Forget every registration and group on one checkout so the user can name and group from scratch. */
export interface WorkspaceReset { repository: string; confirmReady: true }
export interface WorkspaceResetResult { sessions: AgentId[]; pairs: string[]; groups: string[] }
/** Backup of AltCLI's own history, which cloning a repository cannot recover: runs, their turns (captured plan results and
 * publications included) and the handoff journal. Optionally limited to one worktree root. */
export interface HistoryExport {
  schema: 1;
  exportedAt: string;
  repository: string | null;
  runs: RelayRun[];
  turns: Execution[];
  journal: JournalRecord[];
  interactions?: InteractionRecord[];
}
