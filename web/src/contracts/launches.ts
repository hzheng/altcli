import type { PaneIdentity } from './api.ts';
import type { WorktreeIdentity } from './workflow.ts';
/** purpose: worktree agent launches, Helper or the Background assistant; each lists and uses only its own profiles. Copies recorded before
 * purposes existed lack it; the host reports every saved profile with one. */
export interface LaunchProfile { id: string; revision: number; label: string; executable: string; args: string[]; adapterHint: 'codex'|'claude'|'manual'; enabled: boolean; purpose?: 'agent'|'helper'|'background' }
export interface LaunchItem {
  executableSource?: import('./cli-defaults.ts').ExecutableSource;
  agentId?: string; generation?: number;
  resume?: { conversationId: string; args: string[]; environment: 'recorded'|'current' };
  /** Owner-confirmed replacement of one live managed CLI in its original pane. */
  relaunch?: { paneId: string; guard: string; installedDefault?: true; exitShell?: true;
    /** The owner accepted relaunching without a native idle report. Observed work and background processes still block. */
    unverifiedActivity?: true };
  recovery?: { attemptId: string };
  id: string; projectId: string; worktreeId: string; worktree: WorktreeIdentity; commonDir: string; branch: string|null; head: string;
  profile: LaunchProfile; executable: string; sessionName: string; environmentDigest: string;
  /** A sibling code-mode host was present beside the resolved Codex executable at preview. */
  codeModeHost?: true;
  /** ADR-0024: a launched coding agent's role, and the recorded task workspace it was launched into (null when its checkout is not
   * one, such as a base checkout or a launch made before workspaces were recorded). Absent on schema-19 records until migration. */
  role?: 'workspace-agent'; workspaceId?: string | null;
  /** The digest pins the missing, stopped or explicitly relaunched predecessor. */
  recreates?: { launchId: string; digest: string };
}
export interface LaunchPreview { requestId: string; digest: string; expiresAt: string; items: LaunchItem[]; blockers: string[] }
/** Eligible saved profiles for this installation. An ambiguous match needs an owner selection. */
export interface RecoveryProfileChoices { profiles: LaunchProfile[]; preferredId: string|null }
export interface RelaunchOptions {
  profileChoices?: RecoveryProfileChoices;
  current: string|null;
  conversations: { id: string; at: string }[];
}
/** A coding CLI outside the checkout roster. Only an explicitly managed instance has a management ID. */
export interface DirectoryAgent {
  directory: string; identity: PaneIdentity; cliPid: string|null; provider: 'codex'|'claude'; location: string;
  /** Git-resolved containing checkout, including for a CLI in a subdirectory. */
  worktreeRoot?: string;
  reason: string|null; managementId?: string; projectId?: string; worktreeId?: string;
}
export interface PaneAdoptionPreview {
  requestId: string; projectId: string|null; worktreeId: string|null; identity: PaneIdentity; cliPid: string;
  sessionName: string; checkout: string; provider: 'codex'|'claude'; conversationId: string|null;
  recoveryProfile: LaunchProfile|null; profileChoices?: RecoveryProfileChoices; recoveryReady: boolean; digest: string;
}
export interface LaunchInstance extends LaunchItem {
  /** External pane explicitly enrolled by the owner. The shell PID can differ from its foreground CLI. */
  adopted?: { cliPid: string; start: string };
  status: 'applying'|'starting'|'running'|'exited'|'uncertain'|'reconciled'|'failed';
  phase: 'reserved'|'creating'|'created'|'configured'|'marked'|'executing'|'observed';
  message: string; identity: PaneIdentity|null; sessionId: string|null; windowId: string|null;
  placeholder: PaneIdentity|null; updatedAt: string; humanDecision?: { requestId: string; note: string; at: string };
  backgroundDecision?: { requestId: string; note: string; at: string; authorization: import('./background-actions.ts').BackgroundAuthorization };
  /** Explicitly closed, cleaned up or replaced after verified absence: no longer a terminal or discovery target; history is kept. */
  closed?: ({ finishId: string } | { cleanupId: string } | { recoveryId: string } | { unmanageId: string }) & { at: string };
  cleanup?: { requestId: string; digest: string; status: 'applying'|'uncertain'|'done'; restore?: true; deadSession?: DeadSessionAction; acknowledgedAt: string; confirmStop?: true };
  /** The session was renamed on request to its agent's name; a branch rename keeps that name. */
  agentNamed?: true;
}
export interface LaunchBatch { requestId: string; previewDigest: string; items: LaunchInstance[]; createdAt: string }
/** Match one observed tmux session to the agent label shown to the operator. */
export interface LaunchSessionRename { expectedSessionName: string; label: string }
export type FileReadDiagnostic =
  | { status: 'verified'; executable: string; digest: string }
  | { status: 'timeout' | 'error'; executable: string; detail: string };
export interface LaunchCleanupPreview {
  restore?: true; deadSession?: DeadSessionAction;
  requestId: string; digest: string; expiresAt: string; launchId: string; sessionName: string;
  state: 'dead'|'missing'|'live'|'blocked'; blockers: string[];
}
export interface DeadSessionAction { name: string; action: 'delete'|'recreate' }

export interface AgentRecovery {
  stateDigest?: string; worktreeId: string; pendingLaunchId: string|null;
  agentId: string; generation: number; launchId: string; label: string; provider: 'codex'|'claude';
  sessionName: string; nameSource: 'recorded'|'renamed'|'hook-observed'|'verified-live'; nameAt: string;
  intent: 'running'|'stopped';
  stoppedBy: { kind: 'close'|'cleanup'|'finish'|'removal'|'discard'|'unmanage'; id: string; at: string }|null;
  status: 'checking'|'reused'|'restored'|'stopped'|'needs-inspection'|'awaiting-provider'|'conversation-mismatch';
  code: string; detail: string;
  lastExit: {status: number|null; signal: number|null; at: string|null}|null;
  conversation: 'unknown'|'ambiguous'|'verified'; conversationId: string|null;
  history: { id: string; at: string }[];
  lastActivity: {state: import('./workflow.ts').AgentActivity['state']; at: string}|null;
  attemptStep: string|null;
}
