import type { ManagedSession, ProcessRecord } from './workflow.ts';

/** A separate prompt in the assigned CLI session. It can receive text but cannot complete the assignment. */
export interface TerminalTurn { sourceTurnId: string; startedAt: string }

export interface InteractionInput {
  requestId: string; runId: string; commandId: string; agentId: string; registrationId: string;
  sessionId: string; sourceTurnId: string; expectedRevision: number; confirmPresent: true;
  /** Detail only. Keep the original command and source turn above for the paused owner. */
  terminalTurn?: TerminalTurn;
  purpose: 'detail' | 'answer' | 'key'; text?: string; key?: 'Enter' | 'Escape'; confirmInterrupt?: true;
}
export interface InteractionRecord {
  /** Receipt arrived after the source turn had already reported completion. */
  overlappedCompletion?: true;
  input: InteractionInput; repository: string; status: 'recorded' | 'sending' | 'delivered' | 'rejected' | 'uncertain';
  createdAt: string; updatedAt: string; error: string | null;
}
/** A hold belongs to the entire run/index, never only to the next recipient pane. */
export interface InteractionHold {
  revision: number; active: boolean; fault: boolean;
  origin?: 'keyboard';
  /** Only these exact, delivered answer reservations can settle without inspection. */
  requests?: string[];
  keyboardIds?: string[];
  priorReason?: string;
  disposition?: 'complete' | 'automatic' | 'waiting' | 'plan';
}
export interface CheckpointInput {
  requestId: string; runId: string; commandId: string; expectedRevision: number;
  action: 'review_input' | 'restore'; confirmReady: true;
}
export interface Checkpoint {
  runId: string; commandId: string; revision: number; kind: 'interaction' | 'waiting';
  capturedAt: string;
  fingerprint: string; branch: string | null; result: string; sessions: ManagedSession[];
  processes: Record<string, ProcessRecord[]>; external: Record<string, ExternalActivity>;
  fault: boolean; reason: string | null;
}
/** Native observation only; never substitutes for the assigned command's result. */
export interface ExternalActivity {
  agentId: string; sessionId: string; sourceTurnId: string; cliPid: string; startedAt: string;
  state: 'working' | 'clear' | 'unknown';
  startEvidence: string; finishEvidence?: string;
}
