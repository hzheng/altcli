import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { BranchConsent, Group } from '../contracts/implementation.ts';
import type { CapturedPlanResult, FrozenPlan, PlanAction, PlanDecision, PlannedImplementation, PlanningRun, PlanStart } from '../contracts/planning.ts';
import type { ManagedSession } from '../contracts/workflow.ts';

/** N-shaped state; the API's separate rollout guard limits selected groups to two. `plans` is the canonical plan-document
 * directory in AltCLI's data directory, so planning never writes into the checkout. */
export function newPlanning(input: PlanStart, group: Group, participants: ManagedSession[], implementationParticipants: ManagedSession[], cwd: string, plans: string): PlanningRun {
  const directory = join(plans, input.requestId);
  const required = participants.map(p => p.id);
  return { phase: 'plan', group: { ...group, cwd }, participants, implementationParticipants, cwd, worktree: participants[0]!.worktree!,
    epoch: 1, brief: input.text, briefRevision: 1, policyRevision: 1, directory, planPath: join(directory, 'plan.md'), required,
    drafts: Object.fromEntries(required.map((id, index) => [id, { agentId: id, commandId: index === 0 ? input.requestId : randomUUID(), path: join(directory, `draft-${id}.md`), status: 'queued', document: null, briefRevision: 1 }])),
    step: 'drafts', current: null, endorsements: {}, endorsementHistory: [], objections: {}, next: { agentId: required[0]!, action: 'draft' }, frozen: null, request: input };
}
export function planAgreed(plan: PlanningRun): boolean {
  return !!plan.current && plan.current.briefRevision === plan.briefRevision && Object.keys(plan.objections).length === 0 && plan.required.every((id) => plan.endorsements[id] === plan.current!.revision);
}
export const sameConsent = (a: BranchConsent, b: BranchConsent) =>
  a.branch === b.branch && a.head === b.head && (a.newBranch ?? null) === (b.newBranch ?? null) && (a.taskBase ?? null) === (b.taskBase ?? null);
/** Whether an approval names exactly the decision that already froze this plan: its checkpoint, captured version, branch consent,
 * override reason and authority. Omitted branch input means the consent recorded at Start. A record without its checkpoint cannot
 * prove a repeat. */
export function repeatsApproval(frozen: FrozenPlan, input: PlanDecision, start: PlannedImplementation, authority: FrozenPlan['authority']): boolean {
  const branch = input.branch ?? start.branch;
  return input.action === 'approve' && !!frozen.checkpointCommandId && frozen.checkpointCommandId === input.expectedCommandId
    && frozen.plan.revision === input.expectedRevision && frozen.plan.hash === input.expectedHash
    && frozen.briefRevision === input.expectedBriefRevision && frozen.policyRevision === input.expectedPolicyRevision
    && !!frozen.implementation.relay && (input.relay ?? start.relay) === frozen.implementation.relay
    && !!branch && !!frozen.implementation.branch && sameConsent(branch, frozen.implementation.branch)
    && (input.overrideReason?.trim() || null) === (frozen.overrideReason?.trim() || null) && authority === frozen.authority;
}
/** Called only inside the workflow's correlated completion transaction. */
export function consumePlan(plan: PlanningRun, captured: CapturedPlanResult): void {
  const { result, document } = captured; const { agentId, action, commandId, outputPath } = result.identity;
  plan.next = null;
  if (result.outcome === 'blocked') return;
  if (action === 'draft') {
    Object.assign(plan.drafts[agentId]!, { status: 'finalized', document });
    const pending = plan.required.find((id) => plan.drafts[id]!.status !== 'finalized');
    if (pending) {
      if (plan.drafts[pending]!.status === 'queued') plan.next = { agentId: pending, action: 'draft' };
      return;
    }
    if (plan.required.length > 1) { plan.step = 'synthesis'; plan.next = { agentId: plan.required[0]!, action: 'synthesize' }; return; }
    // Solo promotes the captured draft in storage; no extra model call or controller project write.
  }
  if (result.outcome === 'object') {
    plan.objections[agentId] = result.reason!; delete plan.endorsements[agentId]; plan.step = 'checkpoint'; return;
  }
  if (!plan.current || plan.current.hash !== document!.hash || plan.current.briefRevision !== plan.briefRevision) {
    plan.current = { ...document!, path: outputPath, revision: (plan.current?.revision ?? 0) + 1, briefRevision: plan.briefRevision, author: agentId, commandId };
    plan.endorsements = {};
  } else if (outputPath === plan.planPath) plan.current.path = outputPath;
  plan.endorsements[agentId] = plan.current.revision;
  plan.endorsementHistory.push({ agentId, revision: plan.current.revision, briefRevision: plan.briefRevision });
  delete plan.objections[agentId];
  const next = plan.required.find((id) => plan.endorsements[id] !== plan.current!.revision);
  plan.step = next ? 'refinement' : 'checkpoint';
  if (next) plan.next = { agentId: next, action: 'review' as PlanAction };
}
