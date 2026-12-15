import type { SetupOperation } from '../../contracts/attention.ts';
import type { TaskFinish, WorktreeCreation, WorktreeIntegration, WorktreeUpdate, WorktreeRename, WorktreeRemoval, WorktreeDiscard } from '../../contracts/projects.ts';
import { createHash } from 'node:crypto';
import type { AttentionDestination, AttentionKind, AttentionSubject, PlanNeed, RunBlocker } from '../../contracts/attention.ts';
import type { GlobalAIInstance } from '../../contracts/global-ai.ts';
import type { Checkpoint } from '../../contracts/interactions.ts';
import type { AgentRecovery, LaunchInstance } from '../../contracts/launches.ts';
import type { Execution, RelayRun } from '../../contracts/workflow.ts';
import { planAgreed } from '../planning-state.ts';

/** A source's current issue. Pure functions of recorded state: no terminal text, model or live observation is consulted. */
export interface Derived {
  key: string; kind: AttentionKind; facets: string[]; subject: AttentionSubject;
  title: string; detail: string; destination: AttentionDestination;
  /** Digest of the fields that define the condition. Observation times and updatedAt-only saves never change it. */
  fingerprint: string;
  recovery?: 'confirm' | 'pending' | 'inspect';
}
export const runKey = (id: string): string => `run:${id}`;
export const launchKey = (id: string): string => `launch:${id}`;
export const helperKey = (id: string): string => `helper:${id}`;

/** Recorded text flattened and bounded for display. It is evidence, never a classifier. */
export function flatten(text: string | null | undefined, limit = 600): string {
  const flat = (text ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim();
  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat;
}
const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical)
  : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, canonical(v)])) : value;
const digest = (value: unknown): string => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');

const BLOCKERS: Record<RunBlocker, string> = {
  delivery_uncertain: 'Delivery uncertain', interrupted: 'Turn interrupted', completion_gate: 'Completion evidence holds the handoff',
  input_review: 'Terminal input needs review', restart: 'Backend restarted', paused: 'Paused run needs inspection',
};
const NEEDS: Record<PlanNeed, string> = {
  approval: 'Plan ready for your approval', disagreement: 'Plan disagreement needs your decision',
  relay: 'Plan agreed. Confirm its handoff', branch: 'Plan agreed; choose its implementation branch', continuation: 'Plan agreed; continue to Implementation yourself',
};
type Phase = Extract<AttentionSubject, { type: 'run' }>['phase'];
const PHASES: Record<Phase, string> = { implementation: 'Implementation', plan: 'Plan', discuss: 'Discuss', standalone: 'Send', stage: 'Stage relay', legacy: 'Pre-upgrade relay' };
const phaseOf = (run: RelayRun): Phase => run.discussion ? 'discuss' : run.implementation ? 'implementation' : run.planning && !run.stage ? 'plan' : run.standalone ? 'standalone' : run.stage ? 'stage' : 'legacy';
/** The run's kind as Attention names it, for messages that point the owner to it. */
export const runPhaseName = (run: RelayRun): string => PHASES[phaseOf(run)];

/** An owned run that cannot progress without the human, or a Plan checkpoint awaiting the human's decision. A routine manual wait,
 * the owner's own Pause and an authorized automatic transition are not alerts. */
export function runAttention(run: RelayRun, execution: Execution | undefined, checkpoint: Checkpoint | undefined): Derived | null {
  const current = execution?.commandId === run.currentCommandId ? execution : undefined;
  const subject: AttentionSubject = { type: 'run', runId: run.id, repository: run.repository, phase: phaseOf(run),
    participants: run.participants.map((p) => p.label), commandId: run.currentCommandId };
  const destination: AttentionDestination = { surface: 'control-access', repository: run.repository, runId: run.id };
  const point = checkpoint?.commandId === run.currentCommandId ? { revision: checkpoint.revision, fault: checkpoint.fault } : null;
  if (run.recovery && run.pauseCause !== 'user') {
    const { state, detail, next, result, writers } = run.recovery;
    const facets: RunBlocker[] = [state === 'confirm' ? 'input_review' : 'completion_gate'];
    const title = state === 'confirm' ? 'Confirm the next step' : state === 'pending' ? 'Handoff pending' : 'Inspect the handoff';
    return { key: runKey(run.id), kind: 'run', facets, subject, recovery: state, title: `${title} · ${PHASES[phaseOf(run)]}`,
      detail: flatten([result, detail, next, ...writers].join(' ')), destination,
      fingerprint: digest([subject, state, detail, next, result, writers.map(w => w.replace(/ · \d+ writes$/, ''))]) };
  }
  if (run.status === 'paused') {
    const facets: RunBlocker[] = [];
    if (current?.status === 'uncertain') facets.push('delivery_uncertain');
    if (current?.status === 'interrupted') facets.push('interrupted');
    if (run.blockedHandoff) facets.push('completion_gate');
    if (run.interaction?.active) facets.push('input_review');
    if (run.pauseCause === 'restart') facets.push('restart');
    if (!facets.length) {
      if (run.pauseCause === 'user') return null;
      facets.push('paused');
    }
    const h = run.blockedHandoff, hold = run.interaction;
    const condition = { kind: 'run', facets, commandId: run.currentCommandId, execution: current?.status ?? null, checkpoint: point, pauseCause: run.pauseCause ?? null,
      handoff: h ? { revision: h.revision, gate: h.gate, background: h.backgroundState, publicationError: h.publicationError } : null,
      hold: hold ? { active: hold.active, fault: hold.fault, disposition: hold.disposition ?? null, revision: hold.revision } : null,
      // A generic pause has no typed equivalent, so its normalized recorded reason defines it; typed facets never depend on prose.
      reason: facets[0] === 'paused' ? flatten(run.reason) : null };
    return { key: runKey(run.id), kind: 'run', facets, subject, title: `${BLOCKERS[facets[0]!]} · ${PHASES[phaseOf(run)]}`,
      detail: flatten(run.reason), destination, fingerprint: digest(condition) };
  }
  const plan = run.planning;
  if (run.status === 'waiting' && plan && !run.implementation && plan.step === 'checkpoint' && !plan.next) {
    const need: PlanNeed | null = !planAgreed(plan) ? 'disagreement' : plan.request.requireApproval ? 'approval'
      : !plan.request.implementation.relay ? 'relay' : !plan.request.implementation.branch ? 'branch' : !run.autoContinue ? 'continuation' : null;
    if (!need) return null;
    const condition = { kind: 'plan', need, commandId: run.currentCommandId, epoch: plan.epoch, briefRevision: plan.briefRevision,
      policyRevision: plan.policyRevision, roster: plan.required, revision: plan.current?.revision ?? null, hash: plan.current?.hash ?? null,
      endorsements: plan.endorsements, objections: Object.keys(plan.objections).sort(), checkpoint: point };
    return { key: runKey(run.id), kind: 'plan', facets: [need], subject, title: NEEDS[need], detail: flatten(run.reason), destination, fingerprint: digest(condition) };
  }
  return null;
}
/** A recorded workspace launch or cleanup whose outcome is uncertain. Missing pane evidence never settles it; only inspection does. */
export function launchAttention(item: LaunchInstance, agent?:AgentRecovery): Derived | null {
  if(item.closed)return null;
  // A pending replacement always holds its checkout; a current launch needs a recorded session for recovery to act on.
  const target=agent?.pendingLaunchId??(item.sessionId?agent?.launchId:null);
  const recovery=agent?.intent==='running' && target===item.id &&
    ['needs-inspection','awaiting-provider','conversation-mismatch'].includes(agent.status);
  if (item.status !== 'uncertain' && !recovery) return null;
  const detail=flatten(recovery?agent!.detail:item.message);
  const facet = recovery?'agent_recovery':item.cleanup && item.cleanup.status !== 'done' ? 'cleanup_uncertain' : 'start_uncertain';
  return { key: launchKey(item.id), kind: 'launch', facets: [facet],
    subject: { type: 'launch', launchId: item.id, projectId: item.projectId, worktreeId: item.worktreeId, repository: item.worktree.root,
      sessionName: item.sessionName, profileLabel: item.profile.label },
    title: `${recovery?'Agent recovery needs inspection':facet === 'cleanup_uncertain' ? 'Cleanup needs inspection' : 'Launch needs inspection'} · ${item.sessionName}`, detail,
    destination: { surface: 'launch', projectId: item.projectId, worktreeId: item.worktreeId, repository: item.worktree.root, launchId: item.id },
    fingerprint: digest({ kind: 'launch', facet, status: item.status, phase: item.phase, cleanup: item.cleanup?.status ?? null, message:detail }) };
}
/** An app-instance (Helper) start whose outcome is uncertain. */
export function helperAttention(instance: GlobalAIInstance): Derived | null {
  if (instance.status !== 'uncertain') return null;
  return { key: helperKey(instance.id), kind: 'launch', facets: ['start_uncertain'],
    subject: { type: 'helper', instanceId: instance.id, sessionName: instance.sessionName, profileLabel: instance.profile.label },
    title: 'Helper start needs inspection', detail: flatten(instance.message), destination: { surface: 'helper-session', instanceId: instance.id },
    fingerprint: digest({ kind: 'helper', status: instance.status, phase: instance.phase, message: flatten(instance.message) }) };
}
/** Why a resolved item no longer needs attention, read from the current record. Describes controller state, not task success. */
export function runResolution(run: RelayRun): string {
  if (run.status === 'completed') return 'The run completed. Final task-level verification remains yours.';
  if (run.status === 'stopped') return 'Control returned to you. Taking control neither stops an agent nor proves its work settled.';
  if (run.status === 'running') return 'The controller is progressing this run again.';
  if (run.status === 'waiting') return 'The run now waits for a routine manual step in Control access.';
  return 'The run was explicitly paused. It stays in Control access.';
}
export const launchResolution = (item: LaunchInstance): string =>
  item.closed ? 'The launch was closed.' : `Inspection recorded this launch as ${item.status}.`;
export const helperResolution = (instance: GlobalAIInstance): string => `The Helper start is now recorded as ${instance.status}.`;

/** Only compiler-owned titles enter the outgoing message. Session labels and source text never do. */
export function noticeSignature(issue: Derived): string | null {
  const facet = issue.facets[0]!;
  if (issue.recovery === 'pending') return null;
  let title: string | undefined;
  switch (issue.kind) {
    case 'run': title = issue.recovery === 'confirm' ? 'Confirm the next step' : issue.recovery === 'inspect'
      ? 'Inspect the handoff' : BLOCKERS[facet as RunBlocker]; break;
    case 'plan': title = NEEDS[facet as PlanNeed]; break;
    case 'launch': title = issue.subject.type === 'helper' ? 'Inspect Helper start' :
      facet === 'agent_recovery' ? 'Inspect agent recovery' : facet === 'cleanup_uncertain' ? 'Inspect cleanup' : 'Inspect agent launch'; break;
    case 'setup': title = issue.title; break;
    case 'upgrade': title = 'Inspect the CLI upgrade'; break;
  }
  return title ? JSON.stringify([issue.subject.type, issue.recovery ?? facet, title]) : null;
}

const dispositions = { creation:'ready', integration:'integrated', update:'updated', rename:'renamed', removal:'removed', discard:'discarded' };
export type SetupRecord = TaskFinish | WorktreeCreation | WorktreeIntegration | WorktreeUpdate | WorktreeRename | WorktreeRemoval | WorktreeDiscard;
export const setupKey = (kind: SetupOperation,id: string) => `setup:${kind}:${id}`;
export function setupAttention(operation: SetupOperation, requestId: string, op: SetupRecord) {
  const finish = 'preview' in op ? op : undefined;
  const input = 'preview' in op ? op.preview : op.input;
  const {projectId,branch} = input;
  const repository = 'path' in input ? input.path : input.worktree.root;
  const worktreeId = 'worktreeId' in input ? input.worktreeId : null;
  const statuses = operation === 'finish' ? ['applying','uncertain','attention','awaiting_git','git_applying','git_uncertain','done','failed']
    : ['applying','uncertain','failed',dispositions[operation]];
  if (!requestId || input.requestId !== requestId || (operation === 'finish') !== !!finish ||
      (operation === 'creation') !== ('path' in input) || !statuses.includes(op.status) || typeof op.message !== 'string' ||
      ![projectId,branch,repository,...(operation==='creation' ? [] : [worktreeId])].every(x=>typeof x==='string' && x) ||
      (finish && (finish.requestId !== requestId || finish.input.requestId !== requestId || !['sessions','git'].includes(finish.step) ||
        !Array.isArray(finish.sessions) || !Number.isSafeInteger(finish.revision)))) throw new Error('Unverified setup record.');
  const resolution = `Recorded ${operation} state is ${op.status.replaceAll('_',' ')}.`;
  const target = {operation,requestId,projectId,worktreeId};
  const subject: AttentionSubject = {...target,type:'setup',repository,branch};
  if (!['attention','uncertain','git_uncertain'].includes(op.status)) return {derived:null,resolution,subject};
  const label = operation === 'update' && 'mode' in input && (input.mode === 'rebase' || input.mode === 'reset') ? input.mode : operation;
  const title = operation === 'finish' ? (op.status === 'attention' ? 'Review Finish branch' :
    op.status === 'git_uncertain' ? 'Inspect Finish branch Git step' : 'Inspect Finish branch sessions') : `Inspect worktree ${label}`;
  const detail = flatten(op.message), facets = [operation+'_'+op.status];
  const steps = finish && [finish.step,finish.child,finish.sessions.map(s=>[s.launchId,s.status,s.evidence])];
  const derived: Derived = { key:setupKey(operation,requestId),kind:'setup',facets,subject,title,detail,
    destination:{surface:'project-operation',...target},
    fingerprint:digest([subject,facets,title,detail,'branchRemains' in op && op.branchRemains,steps]) };
  return {derived,resolution,subject};
}
