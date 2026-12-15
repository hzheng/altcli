import type { BranchConsent, CollaborationPolicy, ImplementationStart, StandaloneStart } from "../contracts/implementation.ts";
import type { StartInput } from "../contracts/workflow.ts";
import { normalizeDraft } from "./validation.ts";

/** One click in an agent card. The card names the action explicitly instead of inferring it from kind and handoff. */
export type PaneAction = "send" | "send_stage_relay" | "stage_review" | "send_commit" | "send_commit_relay" | "commit" | "commit_relay" | "relay";
/** What happens after the card's agent finishes a sent instruction. */
export type AfterSend = { action: "nothing" | "commit"; relay: boolean } | { action: "squash"; head: string; relay: boolean };
export function sendAction(after: AfterSend): PaneAction {
  if (after.action === "nothing") return after.relay ? "send_stage_relay" : "send";
  return after.relay ? "send_commit_relay" : "send_commit";
}

export interface PaneRequestInput {
  action: PaneAction;
  requestId: string;
  groupId: string;
  groupRevision: number;
  registrations: Record<string, string>;
  /** The card's own agent: the first recipient of every action in that card. */
  agentId: string;
  policy: CollaborationPolicy;
  workerId?: string;
  /** The instruction for a Send, or the review context for a review; empty for a snapshot. */
  text: string;
  /** The human's note for the peer when a relay is involved; delivered with the peer's review assignment. */
  reviewNote?: string;
  branch: BranchConsent;
  automatic: boolean;
  turnLimit: number;
  pauseOnObjection: boolean;
  logPath?: string;
  /** Only snapshot relay and existing-commit review carry a baseline; new work never does. */
  reviewBase?: string;
  squashLast?: ImplementationStart['squashLast'];
  /** Fingerprint of the displayed uncommitted changes the human confirmed; absent for a displayed clean checkout. */
  existingChanges?: string;
  /** Uploaded image IDs, in order. Only plain Send and new committed work carry images. */
  attachments?: string[];
}
/** The card actions whose first request may carry images. */
export const IMAGE_ACTIONS: readonly PaneAction[] = ["send", "send_commit", "send_commit_relay"];
export type PaneRequest = { path: "instructions"; body: StandaloneStart } | { path: "commands"; body: StartInput } | { path: "implementation"; body: ImplementationStart };

/** The single initial request for a card action. Plain Send, Stage relay and committed work keep their own contracts;
 * the server schedules any later turns. */
export function paneRequest(input: PaneRequestInput): PaneRequest {
  const { action, requestId, groupId, groupRevision, registrations, agentId, policy } = input;
  const text = normalizeDraft(input.text.trim()); const worker = policy === "worker_reviewer" ? { workerId: input.workerId! } : {};
  const attachments = IMAGE_ACTIONS.includes(action) && input.attachments?.length ? { attachments: input.attachments } : {};
  if (action === "send") return { path: "instructions", body: { requestId, groupId, groupRevision, registrations, agentId, text, policy, ...worker, ...attachments, replaceDraft: true, confirmReady: true } };
  if (action === "send_stage_relay") return { path: "commands", body: { requestId, agentId, pairId: groupId, groupRevision, kind: "instruction", text, handoff: true,
    stage: { branch: input.branch.branch!, head: input.branch.head }, autoContinue: input.automatic, turnLimit: input.turnLimit,
    registrations, replaceDraft: true, confirmReady: true } };
  // A Stage relay review of this checkout's uncommitted changes, with optional context: the same branch-bound staging contract.
  if (action === "stage_review") return { path: "commands", body: { requestId, agentId, pairId: groupId, groupRevision, kind: "relay", ...(text ? { text } : {}), handoff: false,
    stage: { branch: input.branch.branch!, head: input.branch.head }, autoContinue: input.automatic, turnLimit: input.turnLimit,
    registrations, replaceDraft: true, confirmReady: true } };
  const kind = action === "send_commit" || action === "send_commit_relay" ? "work" : action === "relay" ? "review" : "commit";
  const handoff = action === "send_commit_relay" || action === "commit_relay" || action === "relay";
  const solo = policy === "solo";
  return { path: "implementation", body: { requestId, groupId, groupRevision, registrations, agentId, kind, ...(text ? { text } : {}), handoff, policy, ...worker,
    autoContinue: !solo && handoff && input.automatic, turnLimit: input.turnLimit, pauseOnObjection: !solo && input.pauseOnObjection,
    ...(input.logPath ? { logPath: input.logPath } : {}), branch: input.branch,
    ...(kind !== "review" && input.existingChanges ? { existingChanges: input.existingChanges } : {}),
    ...(kind !== "review" && input.squashLast ? { squashLast: input.squashLast }
      : kind !== "work" && handoff && input.reviewBase ? { reviewBase: input.reviewBase } : {}),
    ...(kind !== "review" && handoff && input.reviewNote?.trim() ? { reviewNote: normalizeDraft(input.reviewNote.trim()) } : {}), ...(kind === "work" ? attachments : {}), replaceDraft: true, confirmReady: true } };
}
