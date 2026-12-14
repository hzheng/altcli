import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Execution, ManagedSession, RelayRun, RunRecovery } from '../contracts/workflow.ts';
import type { ManualSession } from '../contracts/terminals.ts';
import type { InteractionRecord } from '../contracts/interactions.ts';
import { AppError } from '../core/errors.ts';
import { readPublication } from './commit-handoff.ts';
import { assertPlanArtifacts, assertPlanBaseline, planHash } from './planning-documents.ts';
import { planAgreed } from './planning-state.ts';
import { readBounded } from './bounded-read.ts';
import type { WorkflowStore } from './workflow-store.ts';

export const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const flat = (s?: string | null) => (s ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim();
function conflict(detail: string): never { throw new AppError('HANDOFF_CHANGED', detail, 409); }

/** A completion is usable only on the execution it closed. Browser history is bounded and has no role here. */
export function exactCompletion(turn: Execution, member: ManagedSession) {
  const c = turn.completion;
  if (!c || c.event !== 'turn_complete' || c.commandId !== turn.commandId || turn.agentId !== member.id ||
      !c.sourceTurnId || c.sourceTurnId !== turn.sourceTurnId || !c.sessionId || c.sessionId !== turn.sessionId ||
      !c.cliPid || c.cliPid !== member.cliPid || !c.startedAt || (turn.nativeStart && turn.nativeStart !== c.startedAt) ||
      c.source !== member.agentType || !isDeepStrictEqual(c.identity, member.identity) || c.paneId !== member.identity.paneId ||
      c.socketPath !== member.identity.socketPath || !turn.wireText || flat(c.prompt) !== flat(turn.wireText))
    conflict(`Missing or conflicting native completion evidence for ${member.label}. Inspect this assignment.`);
  if (c.settled !== true || !(c.backgroundState === 'clear' || (c.source === 'codex' && c.backgroundState === 'unknown')))
    throw new AppError('BACKGROUND_PENDING', `Waiting for a current, correlated clear completion from ${member.label}.`, 409);
  return c;
}

export function verifiedAnswer(run: RelayRun, turns: Execution[], record: InteractionRecord) {
  const i = record.input;
  const t = turns.find(t => t.commandId === i.commandId);
  const member = run.participants.find(p => p.id === i.agentId);
  if (record.status !== 'delivered' || record.overlappedCompletion || i.purpose !== 'answer' || i.runId !== run.id || record.repository !== run.repository ||
      !member || member.registrationId !== i.registrationId || t?.status !== 'finished' ||
      i.sessionId !== t.sessionId || i.sourceTurnId !== t.sourceTurnId ||
      (!t.planning?.captured && !t.implementation?.published && !run.standalone)) return false;
  exactCompletion(t, member);
  return true;
}

export function recoveryDescription(run: RelayRun, current: Execution, periods: ManualSession[]): Pick<RunRecovery, 'next' | 'result' | 'recipient' | 'writers'> {
  const plan = run.planning;
  const label = (id: string) => run.participants.find(p => p.id === id)?.label ?? id;
  const ready = plan && !plan.frozen && planAgreed(plan) && !plan.request.requireApproval && plan.request.implementation.relay && plan.request.implementation.branch;
  const queued = run.implementation?.next ?? plan?.next;
  const next = current.status === 'planned' ? { agentId: current.agentId, action: current.planning?.identity.action ?? current.implementation?.identity.action ?? current.input.kind }
    : run.interaction?.disposition === 'automatic' || (run.autoContinue && run.interaction?.disposition !== 'waiting') ?
      queued ?? (ready ? { agentId: plan.request.implementation.agentId, action: `begin ${plan.request.implementation.relay} implementation` } : null) : null;
  const recipient = next && (current.status === 'planned' || run.automaticTurns < run.turnLimit) ? label(next.agentId) : undefined;
  const result = run.implementation?.latestPublication ? `Verified publication ${run.implementation.latestPublication.sha.slice(0, 12)}`
    : plan?.current ? `Verified plan v${plan.current.revision} · ${plan.current.hash.slice(0, 12)}`
    : plan?.required.every(id => plan.drafts[id]?.status === 'finalized') ? 'Both drafts are saved.'
    : current.status === 'finished' ? `Verified result from ${label(current.agentId)}` : 'No final result yet.';
  const writers = periods.flatMap(s => s.writers.map(w => {
    const agent = run.participants.find(p => isDeepStrictEqual(p.identity, w.identity));
    return `${agent?.label ?? 'Terminal'} · pane ${w.identity?.paneId ?? 'unknown'} · ${w.clientInstanceId.slice(0, 8)} · ${w.live ? 'will stop' : 'stopped'} · ${w.frames?.confirmed ?? '?'} writes`;
  }));
  return { result, writers, ...(recipient ? { recipient } : {}),
    next: recipient && next ? next.action === 'synthesize' ? `Send ${recipient} the synthesis assignment. No implementation will start from this confirmation.`
      : `Ask ${recipient} to ${next.action.replaceAll('_', ' ')}.` : run.interaction?.disposition === 'complete' ? 'Close this completed run.'
      : current.status === 'delivered' ? `Wait for ${label(current.agentId)} to finish this assignment.` : 'Restore the saved decision without sending a command.' };
}

/** Check finalized drafts individually, including the peer no longer current. Unified-plan revisions can share one path. */
export async function verifyPlan(workflow: WorkflowStore, run: RelayRun, turns: Execution[], allowedOutputs: string[] = []) {
  const plan = run.planning!;
  if (!plan.frozen) await assertPlanBaseline(plan);
  await assertPlanArtifacts(plan, ...allowedOutputs);
  if (plan.request.requestId !== run.id || plan.request.groupRevision !== plan.group.revision ||
      !isDeepStrictEqual(plan.required, plan.participants.map(p => p.id)) ||
      plan.participants.some(p => plan.request.registrations[p.id] !== p.registrationId) ||
      !isDeepStrictEqual(run.participants, plan.frozen ? plan.implementationParticipants : plan.participants) ||
      (plan.request.firstPlannerId && plan.required[0] !== plan.request.firstPlannerId) ||
      plan.request.turnLimit !== run.turnLimit ||
      (plan.briefRevision === 1 && plan.brief !== plan.request.text)) conflict('The original Plan roster, brief or policy changed.');
  for (const id of plan.required) {
    const draft = plan.drafts[id]!;
    if (draft.status !== 'finalized') {
      if (plan.step !== 'drafts') conflict('A required draft is missing.');
      continue;
    }
    const t = turns.find(t => t.commandId === draft.commandId);
    const captured = t?.planning?.captured;
    const identity = t?.planning?.identity;
    const member = plan.participants.find(p => p.id === id)!;
    if (!t || !captured || !identity || t.status !== 'finished' || t.runId !== run.id || identity.runId !== run.id ||
        identity.action !== 'draft' || identity.commandId !== t.commandId || identity.agentId !== id || identity.registrationId !== member.registrationId ||
        identity.epoch !== plan.epoch || identity.rosterRevision !== plan.group.revision || identity.policyRevision !== plan.policyRevision ||
        identity.briefRevision !== draft.briefRevision || identity.baseline !== plan.request.baseline.head || identity.outputPath !== draft.path ||
        captured.result.outcome !== 'complete' || !isDeepStrictEqual(captured.result.identity, identity) ||
        !isDeepStrictEqual(captured.document, draft.document) || !draft.document || draft.document.hash !== planHash(draft.document.text) ||
        captured.result.outputHash !== draft.document.hash) conflict(`The captured draft for ${member.label} changed.`);
    if (!workflow.isCorrelated(t)) conflict(`Missing draft lifecycle receipt for ${member.label}.`);
    exactCompletion(t, member);
    const raw = await readBounded(t.planning!.resultPath, 32768, conflict, 'Planning result');
    if (!raw || !isDeepStrictEqual(JSON.parse(raw), captured.result)) conflict(`The draft receipt for ${member.label} changed.`);
  }
  // Several authors can endorse or edit the same file. Check their private receipts against
  // the captured versions, never against a later author's replacement of the shared document.
  const current = plan.current;
  if (current) {
    const author = turns.find(t => t.commandId === current.commandId);
    const original = author?.planning?.captured?.document;
    if (original?.hash !== current.hash || original.text !== current.text || current.hash !== planHash(current.text) ||
        author?.agentId !== current.author || author.planning?.identity.briefRevision !== current.briefRevision)
      conflict('The captured plan or its author changed.');
    for (const t of turns) {
      const assignment = t.planning;
      if (!assignment || assignment.identity.action === 'draft' || t.status !== 'finished') continue;
      const { identity, captured } = assignment;
      const member = plan.participants.find(p => p.id === t.agentId);
      if (!member || identity.registrationId !== member.registrationId || identity.agentId !== t.agentId ||
          identity.runId !== run.id || identity.commandId !== t.commandId || identity.epoch !== plan.epoch ||
          identity.rosterRevision !== plan.group.revision || identity.policyRevision !== plan.policyRevision ||
          identity.baseline !== plan.request.baseline.head || !workflow.isCorrelated(t) || !captured ||
          !isDeepStrictEqual(captured.result.identity, identity) ||
          (captured.document && (captured.document.hash !== planHash(captured.document.text) || captured.document.hash !== captured.result.outputHash)))
        conflict('The captured planning decision or its assignment changed.');
      exactCompletion(t, member);
      const raw = await readBounded(assignment.resultPath, 32768, conflict, 'Planning result');
      if (!raw || !isDeepStrictEqual(JSON.parse(raw), captured.result)) conflict(`The planning receipt for ${member.label} changed.`);
    }
  }
  const frozen = plan.frozen;
  if (frozen && (!isDeepStrictEqual(frozen.plan, plan.current) || frozen.brief !== plan.brief || frozen.briefRevision !== plan.briefRevision ||
      frozen.epoch !== plan.epoch || frozen.policyRevision !== plan.policyRevision || frozen.rosterRevision !== plan.group.revision ||
      !isDeepStrictEqual(frozen.endorsements, plan.endorsements) || !isDeepStrictEqual(frozen.planners, plan.participants) ||
      frozen.implementation.relay !== (run.stage ? 'stage' : 'commit') || !frozen.implementation.branch ||
      frozen.baseline !== plan.request.baseline.head || !isDeepStrictEqual(frozen.planningGroup, plan.group) ||
      !isDeepStrictEqual(frozen.objections, plan.objections) || !isDeepStrictEqual(frozen.attachments, run.attachments) ||
      !isDeepStrictEqual(frozen.implementation.branch, run.stage ?? run.implementation?.consent) ||
      frozen.implementation.agentId !== plan.request.implementation.agentId || (frozen.authority === 'automatic' && !planAgreed(plan))))
    conflict('The frozen plan, first actor or confirmed handoff changed.');
}

export async function verifyPublication(workflow: WorkflowStore, run: RelayRun, t: Execution) {
  const impl = run.implementation!;
  const published = t.implementation?.published;
  const journal = workflow.publicationRecord(t.commandId);
  const checked = t.implementation && await readPublication(impl, t.implementation, t.completion?.outcome);
  if (!published || !journal || journal.runId !== run.id || journal.agentId !== t.agentId || journal.branch !== impl.branch ||
      journal.sha !== published.sha || journal.parent !== published.entry.parent || journal.projectChanged !== published.projectChanged ||
      !isDeepStrictEqual(journal.entry, published.entry) || !isDeepStrictEqual(impl.latestPublication, published) ||
      journal.repository !== run.repository || journal.turn !== published.entry.turn || journal.action !== published.entry.action ||
      !isDeepStrictEqual(checked?.archive, journal.archive) || !isDeepStrictEqual(checked?.publication, published))
    conflict('The publication, handoff journal or review target changed. Inspect the original commit.');
}
